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

const day = 86_400_000;
const releasedAt = '2026-01-01T00:00:00.000Z';
const released = (id, extra) => row(id, { status: 'released', releasedAt, name: 'drop me', ...extra });

// Multiple writers with independent retry queues and one verified store.
function shared(payload, days) {
  let clock = Date.parse(releasedAt);
  let writes = 0;
  const read = async () => ({ ok: true, payload: structuredClone(payload) });
  const writer = () => createOwnershipPersister({
    signerAvailable: () => true,
    merge: mergeOwnershipBindings,
    reconcile: () => {},
    warn: () => {},
    now: () => new Date(clock).toISOString(),
    retentionDays: days,
    read,
    update: async (mutate) => {
      const next = mutate(await read());
      if (next === undefined) return { ok: true };
      if (store.fail) return { ok: false, reason: 'write-failed' };
      payload = next;
      writes++;
      return { ok: true };
    },
  });
  const store = {
    writer,
    at: (elapsed) => { clock = Date.parse(releasedAt) + elapsed; },
    get data() { return payload; },
    get writes() { return writes; },
  };
  return store;
}

describe('released ownership retention', () => {
  it('compacts an owner-checked release, preserving unrelated data and the original expiry', async () => {
    const s = shared({ version: 1, bindings: [row('a', { name: 'worker' })], extra: { keep: 1 } });
    const p = s.writer();
    await p.persist([released('a')]);
    const [dead] = s.data.bindings;
    assert.equal(dead.status, 'released');
    assert.equal(dead.releasedAt, releasedAt);
    assert.equal(dead.name, undefined);
    assert.deepEqual(s.data.extra, { keep: 1 });
    assert.deepEqual((await p.persist([row('a', { clientKey: 'other' })])).conflicts, ['a']);
    assert.deepEqual((await p.persist([row('a')])).conflicts, ['a']);
    s.at(30 * day - 1);
    await p.persist([released('a', { releasedAt: new Date(Date.parse(releasedAt) + day).toISOString() })]);
    assert.deepEqual(s.data.bindings, [dead]);
    assert.equal(s.writes, 1);
    s.at(30 * day);
    await s.writer().persist([row('b')]);
    assert.deepEqual(s.data.bindings, [row('b')]);
  });

  it('sweeps legacy arrays on a no-op write, keeping live, failed, and ambiguous releases intact', async () => {
    const keep = [
      row('live', { terminalHandle: 'term_old' }),
      row('done', { status: 'completed' }), row('failed', { status: 'release_failed' }),
      released('no-date', { releasedAt: null }), released('bad', { releasedAt: '2026-02-30T00:00:00.000Z' }),
    ];
    const s = shared([released('old'), ...keep], '2');
    s.at(90 * day);
    await s.writer().persist([row('done', { status: 'completed' })]);
    assert.deepEqual(s.data.bindings, keep);
  });

  it('uses whole days, with zero or invalid values disabling expiry', async () => {
    for (const days of ['2', '0', '-1', '0.5', '2x', 'Infinity']) {
      const s = shared({ bindings: [released('old')] }, days);
      s.at(3 * day);
      await s.writer().persist([row('b')]);
      assert.equal(s.data.bindings.some(r => r.dispatchId === 'old'), days !== '2', days);
      assert.equal(s.data.bindings[0].name, undefined);
    }
  });

  it('fences an old queued insert and late release after pruning while allowing fresh launches', async () => {
    const s = shared({ bindings: [] });
    const a = s.writer();
    const b = s.writer();
    s.fail = true;
    await a.persist([row('a', { clientKey: 'other' })], await a.generation());
    s.fail = false;
    await b.persist([row('a')]);
    await b.persist([released('a')]);
    s.at(31 * day);
    await b.persist([row('b')]);
    assert.deepEqual(s.data.bindings.map(r => r.dispatchId), ['b']);
    const fresh = s.writer();
    const res = await a.persist([row('c')], await a.generation());
    assert.deepEqual(res.conflicts, ['a']);
    assert.deepEqual(res.durable, ['c']);
    assert.equal(a.pending.size, 0);
    assert.deepEqual((await fresh.persist([released('a')])).conflicts, ['a']);
    assert.deepEqual(s.data.bindings.map(r => r.dispatchId), ['b', 'c']);
  });
});

it('does not compact ambiguous duplicate IDs or an invalid generation', async () => {
  for (const data of [
    { bindings: [row('a'), released('a')] },
    { bindings: [released('a')], pruneGeneration: false },
  ]) {
    const s = shared(data);
    s.at(40 * day);
    assert.equal((await s.writer().persist([row('b')])).ok, false);
    assert.equal(s.writes, 0);
  }
});

it('refuses stale terminal cleanup after expiry, including a queued claim', async () => {
  const s = shared({ bindings: [] });
  const peer = s.writer();
  const owner = s.writer();
  s.fail = true;
  await peer.persist([row('old')]);
  s.fail = false;
  await owner.persist([released('old')]);
  assert.equal(await peer.canRelease(row('old')), false);
  s.at(30 * day);
  await owner.persist([row('new')]);
  assert.equal(await peer.canRelease(row('old')), false);
  assert.equal(await peer.canRelease(row('new')), true);
});
