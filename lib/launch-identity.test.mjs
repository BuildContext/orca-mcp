// Protocol-3 launch identity on ownership rows (design §5 step 4, §10).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDispatchRegistry } from './audit.mjs';
import { mergeOwnershipBindings } from './state-ownership.mjs';
import { workerReleaseTookEffect, releaseRevokePlan } from './release-worker.mjs';

const G = 'a'.repeat(32);
const L = 'b'.repeat(32);
const L2 = 'c'.repeat(32);

describe('registry: launch identity is set only at creation', () => {
  it('a bind without the launch identity cannot rewrite a v3 row\'s worker', () => {
    const reg = createDispatchRegistry();
    reg.bindOwner('d8', { clientKey: 'alice', terminalHandle: 'term_1', launchId: L, launchGen: G, workerIsolation: true });
    const b = reg.bindOwner('d8', { clientKey: 'alice', terminalHandle: 'term_2', workerIsolation: false });
    assert.equal(b.reason, 'launch_identity_conflict');
    assert.equal(reg.get('d8').terminalHandle, 'term_1');
    assert.equal(reg.bindOwner('d8', { clientKey: 'alice', status: 'running' }).ok, true, 'non-identity updates still allowed');
    assert.equal(reg.bindOwner('d8', { clientKey: 'alice', launchId: null, launchGen: null }).reason, 'launch_identity_conflict', 'no clearing');
    assert.equal(reg.get('d8').launchId, L);
  });

  it('conflict adoption replaces launch fields as a unit, absence included', () => {
    const reg = createDispatchRegistry();
    reg.bindOwner('d9', { clientKey: 'bob', terminalHandle: 'term_b', launchId: L, launchGen: G,
      briefNonceDigest: 'f'.repeat(64), lifecycle: 'provisioning', workerIsolation: true });
    // The durable winner is a legacy row of another client: no launch identity.
    const adopted = reg.adoptDurableOwner('d9', { clientKey: 'alice', terminalHandle: 'term_a', runId: 'r1' });
    assert.equal(adopted.clientKey, 'alice');
    for (const f of ['launchId', 'launchGen', 'briefNonceDigest', 'lifecycle', 'workerIsolation']) {
      assert.equal(adopted[f], undefined, f);
    }
    const v3 = reg.adoptDurableOwner('d9', { clientKey: 'carol', terminalHandle: 'term_c', launchId: L2, launchGen: G, lifecycle: 'running' });
    assert.equal(v3.launchId, L2);
    assert.equal(v3.lifecycle, 'running');
  });

  it('a legacy row never becomes a v3 launch, by bind or by upsert', () => {
    const reg = createDispatchRegistry();
    assert.equal(reg.bindOwner('d1', { clientKey: 'alice', terminalHandle: 'term_1' }).ok, true);
    const b = reg.bindOwner('d1', { clientKey: 'alice', terminalHandle: 'term_1', launchId: L, launchGen: G });
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'launch_identity_conflict');
    reg.upsert('d1', { launchId: L, launchGen: G, lifecycle: 'running' });
    assert.equal(reg.get('d1').launchId, undefined);
    assert.equal(reg.get('d1').launchGen, undefined);
  });

  it('a v3 row keeps its launch; another launch is a conflict; lifecycle only moves forward', () => {
    const reg = createDispatchRegistry();
    assert.equal(reg.bindOwner('d2', { clientKey: 'alice', launchId: L, launchGen: G, lifecycle: 'provisioning' }).ok, true);
    assert.equal(reg.bindOwner('d2', { clientKey: 'alice', launchId: L2, launchGen: G }).reason, 'launch_identity_conflict');
    reg.upsert('d2', { lifecycle: 'running' });
    reg.upsert('d2', { lifecycle: 'provisioning' });
    assert.equal(reg.get('d2').lifecycle, 'running');
    assert.equal(reg.bindOwner('d2', { clientKey: 'alice', launchId: L, launchGen: G, lifecycle: 'provisioning' }).row.lifecycle, 'running');
    const listed = reg.listOwnershipBindings().find((r) => r.dispatchId === 'd2');
    assert.equal(listed.launchId, L);
    assert.equal(listed.launchGen, G);
    assert.equal(listed.lifecycle, 'running');
  });
});

describe('durable merge: launch identity', () => {
  const legacy = { dispatchId: 'd1', clientKey: 'alice', terminalHandle: 'term_1', runId: 'r', taskId: 't' };

  it('filling a launch identity into an existing row is a conflict (reused D)', () => {
    const res = mergeOwnershipBindings({ bindings: [legacy] }, [{ ...legacy, launchId: L, launchGen: G, lifecycle: 'provisioning' }]);
    assert.deepEqual(res.conflicts, ['d1']);
    assert.equal(res.bindings[0].launchId, undefined);
  });

  it('a different launch on the same D is a conflict; the same launch advances lifecycle forward only', () => {
    const v3 = { ...legacy, launchId: L, launchGen: G, lifecycle: 'provisioning' };
    assert.deepEqual(mergeOwnershipBindings({ bindings: [v3] }, [{ ...v3, launchId: L2 }]).conflicts, ['d1']);
    const up = mergeOwnershipBindings({ bindings: [v3] }, [{ ...v3, lifecycle: 'running' }]);
    assert.equal(up.bindings[0].lifecycle, 'running');
    const back = mergeOwnershipBindings({ bindings: [{ ...v3, lifecycle: 'release_pending' }] }, [{ ...v3, lifecycle: 'running' }]);
    assert.equal(back.bindings[0].lifecycle, 'release_pending');
  });

  it('a status-only update without the launch fields is not a conflict', () => {
    const v3 = { ...legacy, launchId: L, launchGen: G, lifecycle: 'running' };
    const res = mergeOwnershipBindings({ bindings: [v3] }, [{ ...legacy, status: 'released' }]);
    assert.deepEqual(res.conflicts, []);
    assert.equal(res.bindings[0].launchId, L);
  });
});

describe('release plan and teardown evidence (design §10)', () => {
  it('revokes the pinned launch; a row without launchGen has no v3 capability', () => {
    assert.deepEqual(releaseRevokePlan({ launchGen: G, launchId: L }, null), { kind: 'launch', gen: G, launchId: L });
    assert.deepEqual(releaseRevokePlan({ workerIsolation: true }, null), { kind: 'skip', outcome: 'no_v3_capability' });
    assert.deepEqual(releaseRevokePlan({ workerIsolation: false }, null), { kind: 'skip', outcome: 'not_provisioned' });
    assert.deepEqual(releaseRevokePlan(null, { gen: G, launchId: L }), { kind: 'launch', gen: G, launchId: L });
    assert.deepEqual(releaseRevokePlan(null, null), { kind: 'unknown' });
  });

  it('strict mode accepts only a recognized released shape', () => {
    assert.equal(workerReleaseTookEffect(null), true);
    assert.equal(workerReleaseTookEffect(null, { strict: true }), false);
    assert.equal(workerReleaseTookEffect({}, { strict: true }), false);
    assert.equal(workerReleaseTookEffect({ released: true }, { strict: true }), false);
    assert.equal(workerReleaseTookEffect({ state: 'released' }, { strict: true }), true);
    assert.equal(workerReleaseTookEffect({ processAction: 'terminated' }, { strict: true }), true);
    assert.equal(workerReleaseTookEffect({ state: 'retained', reason: 'no_owned_resource' }, { strict: true }), false);
  });
});

describe('durable merge: monotonic evidence of the same launch', () => {
  it('a committed install and teardown facts only become true', () => {
    const base = { dispatchId: 'd1', clientKey: 'alice', terminalHandle: 't1', launchId: L, launchGen: G };
    const durable = { bindings: [{ ...base, workerCapabilityMinted: false, lifecycle: 'failed', stop: { revoked: true, closed: false } }] };
    const m = mergeOwnershipBindings(durable, [{ ...base, workerCapabilityMinted: true, stop: { revoked: true, closed: true } }]);
    const row = m.bindings[0];
    assert.equal(row.workerCapabilityMinted, true);
    assert.equal(row.stop.closed, true);
    const back = mergeOwnershipBindings({ bindings: [row] }, [{ ...base, workerCapabilityMinted: false, stop: { revoked: false, closed: false } }]);
    assert.equal(back.bindings[0].workerCapabilityMinted, true);
    assert.equal(back.bindings[0].stop.closed, true);
    assert.equal(back.bindings[0].stop.revoked, true);
  });
});

describe('released status is final (impl review 4)', () => {
  it('a later worker_done or running status never overwrites released', () => {
    const reg = createDispatchRegistry();
    reg.bindOwner('ctx_r', { clientKey: 'alice', terminalHandle: 'term_r', runId: 'run', taskId: 't', status: 'running' });
    reg.upsert('ctx_r', { status: 'released' });
    reg.upsert('ctx_r', { status: 'worker_done', outcome: 'done' });
    const row = reg.get('ctx_r');
    assert.equal(row.status, 'released');
    assert.equal(row.outcome, 'done');
  });
});
