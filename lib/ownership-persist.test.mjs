import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOwnershipPersister } from './ownership-persist.mjs';
import { mergeOwnershipBindings } from './state-ownership.mjs';

function harness({ durable = [], failWrite = () => false } = {}) {
  const store = { bindings: durable.map((r) => ({ ...r })) };
  const reconciled = [];
  const warnings = [];
  let gate = null;
  const persister = createOwnershipPersister({
    signerAvailable: () => true,
    merge: mergeOwnershipBindings,
    reconcile: (id, row) => reconciled.push([id, row.clientKey]),
    warn: (m) => warnings.push(m),
    update: async (mutate) => {
      const next = mutate({ ok: true, payload: { bindings: store.bindings.map((r) => ({ ...r })) } });
      const willFail = next !== undefined && failWrite(next);
      if (gate) await gate;
      if (next === undefined) return { ok: true };
      if (willFail) return { ok: false, reason: 'write-failed', error: 'EIO' };
      store.bindings = next.bindings;
      return { ok: true };
    },
  });
  return { persister, store, reconciled, warnings, hold: () => { let open; gate = new Promise((r) => { open = r; }); return () => { gate = null; open(); }; } };
}

const row = (id, extra = {}) => ({ dispatchId: id, clientKey: 'alice', runId: 'run_a', terminalHandle: `term_${id}`, status: 'running', ...extra });

describe('ownership persister (review 4, P3)', () => {
  it('reconciles a verified conflict even when writing another row fails', async () => {
    const h = harness({
      durable: [row('ctx_x', { clientKey: 'bob' })],
      failWrite: () => true,
    });
    const res = await h.persister.persist([row('ctx_x'), row('ctx_y')]);
    assert.equal(res.ok, false);
    assert.deepEqual(res.conflicts, ['ctx_x']);
    assert.deepEqual(h.reconciled, [['ctx_x', 'bob']]);
    // The conflicting row is not retried; the failed one is.
    assert.deepEqual([...h.persister.pending.keys()], ['ctx_y']);
  });

  it('keeps a newer pending version queued when an older write of the same dispatch succeeds', async () => {
    let fail = false;
    const h = harness({ failWrite: () => fail });
    const open = h.hold();
    const first = h.persister.persist([row('ctx_a')]); // running, write in flight
    await new Promise((r) => setImmediate(r));
    fail = true;
    const second = h.persister.persist([row('ctx_a', { status: 'released', releasedAt: 't' })]);
    open();
    assert.equal((await first).ok, true);
    const res2 = await second;
    assert.equal(res2.ok, false);
    // The released version must still be queued for the next write.
    assert.equal(h.persister.pending.get('ctx_a')?.status, 'released');
    fail = false;
    const res3 = await h.persister.persist([]);
    assert.equal(res3.ok, true);
    assert.equal(h.store.bindings.find((b) => b.dispatchId === 'ctx_a').status, 'released');
    assert.equal(h.persister.pending.size, 0);
  });

  it('retires the submitted rows after a successful write', async () => {
    const h = harness();
    const res = await h.persister.persist([row('ctx_a'), row('ctx_b')]);
    assert.equal(res.ok, true);
    assert.deepEqual(res.durable.sort(), ['ctx_a', 'ctx_b']);
    assert.equal(h.persister.pending.size, 0);
  });

  it('keeps rows and reports not durable when the signer is unavailable', async () => {
    const persister = createOwnershipPersister({
      signerAvailable: () => false,
      merge: mergeOwnershipBindings,
      reconcile: () => {},
      warn: () => {},
      update: async () => { throw new Error('unreachable'); },
    });
    const res = await persister.persist([row('ctx_a')]);
    assert.equal(res.ok, false);
    assert.equal(persister.pending.size, 1);
  });

  it('a thrown update keeps rows for retry', async () => {
    const persister = createOwnershipPersister({
      signerAvailable: () => true,
      merge: mergeOwnershipBindings,
      reconcile: () => {},
      warn: () => {},
      update: async () => { throw new Error('boom'); },
    });
    const res = await persister.persist([row('ctx_a')]);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'boom');
    assert.equal(persister.pending.size, 1);
  });
});

describe('ownership persister: abandoned binds and conditional teardown (impl review 4)', () => {
  function lockedHarness(durable = []) {
    const store = { bindings: durable.map((r) => ({ ...r })) };
    let gate = null;
    const persister = createOwnershipPersister({
      signerAvailable: () => true,
      merge: mergeOwnershipBindings,
      reconcile: () => {},
      warn: () => {},
      update: async (mutate) => {
        if (gate) await gate; // the store lock is taken later than the submission
        const next = mutate({ ok: true, payload: { bindings: store.bindings.map((r) => ({ ...r })) } });
        if (next !== undefined) store.bindings = next.bindings;
        return { ok: true };
      },
    });
    const hold = () => { let open; gate = new Promise((r) => { open = r; }); return () => { gate = null; open(); }; };
    return { persister, store, hold };
  }
  const v3 = (id, extra = {}) => row(id, { launchGen: '1', launchId: 'L1', taskId: 't', lifecycle: 'provisioning', ...extra });

  it('a submission in flight when its bind is abandoned never lands', async () => {
    const h = lockedHarness();
    const open = h.hold();
    const inFlight = h.persister.persist([v3('ctx_a')]);
    h.persister.forget('ctx_a', (r) => r.launchId === 'L1');
    open();
    await inFlight;
    assert.equal(h.store.bindings.find((b) => b.dispatchId === 'ctx_a'), undefined);
    assert.equal(h.persister.pending.has('ctx_a'), false);
  });

  it('updateExisting writes only over an existing matching row and never creates one', async () => {
    const h = lockedHarness();
    const miss = await h.persister.updateExisting(v3('ctx_b', { lifecycle: 'released' }), () => true);
    assert.equal(miss.ok, false);
    assert.equal(miss.reason, 'not_present');
    assert.equal(h.store.bindings.length, 0);

    const h2 = lockedHarness([v3('ctx_c')]);
    const other = await h2.persister.updateExisting(v3('ctx_c', { lifecycle: 'released' }), (cur) => cur.launchId === 'L2');
    assert.equal(other.ok, false);
    assert.equal(h2.store.bindings[0].lifecycle, 'provisioning');
    const hit = await h2.persister.updateExisting(v3('ctx_c', { lifecycle: 'released' }), (cur) => cur.launchId === 'L1');
    assert.equal(hit.ok, true);
    assert.equal(h2.store.bindings[0].lifecycle, 'released');
  });
});

describe('ownership persister: abandonment during signing (impl review 5)', () => {
  it('a bind already past the filter and being signed gets the teardown that was submitted after it', async () => {
    const store = { bindings: [] };
    let chain = Promise.resolve();
    let signing = null;
    const persister = createOwnershipPersister({
      signerAvailable: () => true,
      merge: mergeOwnershipBindings,
      reconcile: () => {},
      warn: () => {},
      // Serialized like the real store lock: read, mutate, sign, write.
      update: (mutate) => {
        const run = chain.then(async () => {
          const next = mutate({ ok: true, payload: { bindings: store.bindings.map((r) => ({ ...r })) } });
          if (signing) await signing; // the signer is slow
          if (next !== undefined) store.bindings = next.bindings;
          return { ok: true };
        });
        chain = run.catch(() => {});
        return run;
      },
    });
    const bind = row('ctx_s', { launchGen: '1', launchId: 'L1', taskId: 't', lifecycle: 'provisioning' });
    let release;
    signing = new Promise((r) => { release = r; });
    const inFlight = persister.persist([bind]);
    await new Promise((r) => setImmediate(r)); // the bind passed the filter and is being signed
    signing = null;
    persister.forget('ctx_s', (r) => r.launchId === 'L1');
    const teardown = persister.updateExisting(
      (cur) => ({ ...cur, lifecycle: 'failed', stop: { revoked: true, closed: true } }),
      (cur) => cur.launchId === 'L1',
      'ctx_s',
    );
    release();
    await inFlight;
    const res = await teardown;
    assert.equal(res.ok, true);
    assert.equal(store.bindings.find((b) => b.dispatchId === 'ctx_s').lifecycle, 'failed');
  });
});
