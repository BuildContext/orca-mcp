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
