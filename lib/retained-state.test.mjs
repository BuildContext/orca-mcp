import { it } from 'node:test';
import { createTurnStore } from './retained-state.mjs';
import { createLocalHmacSigner, updateSignedJsonFile, writeSignedJsonFile } from './store-signer.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createDispatchRegistry, ACTION_ANNOTATIONS, resolveOrcaAction, redactArgs } from './audit.mjs';
import { evaluateToolsetAccess } from './toolsets.mjs';
import { mergeOwnershipBindings } from './state-ownership.mjs';

const root = {
  dispatchId: 'ctx_a', clientKey: 'owner', runId: 'run_a', taskId: 'task_a', terminalHandle: 'term_a',
  keepOpen: true, conversationId: 'ctx_a', senderHandle: 'term_s', orcaSessionId: 's1',
  worktreeId: 'wt', paneKey: 'tab:leaf', processIncarnation: 'p:i',
};

it('preserves immutable session identity in signed rows and refuses a conflicting rebind', () => {
  const reg = createDispatchRegistry();
  reg.bindOwner(root.dispatchId, root);
  for (const key of ['senderHandle', 'worktreeId', 'paneKey', 'processIncarnation', 'orcaSessionId', 'conversationId']) {
    const changed = { ...root, [key]: 'elsewhere' };
    reg.upsert(root.dispatchId, changed);
    assert.equal(reg.bindOwner(root.dispatchId, changed).ok, false);
    assert.equal(reg.listOwnershipBindings()[0][key], root[key]);
    assert.deepEqual(mergeOwnershipBindings([root], [changed]).conflicts, [root.dispatchId]);
  }
  reg.upsert('legacy', root);
  assert.equal(reg.get('legacy').keepOpen, undefined);
});

it('classifies reads and writes and scrubs both instruction fields', () => {
  for (const action of ['session_status', 'follow_up', 'message']) {
    const read = action === 'session_status';
    assert.equal(resolveOrcaAction('orca', { action }), action);
    assert.equal(ACTION_ANNOTATIONS[action].readOnlyHint, read);
    assert.equal(evaluateToolsetAccess({ op: action, enabled: ['status'] }).ok, read);
    assert.equal(evaluateToolsetAccess({ op: action, enabled: ['status', 'dispatch'] }).ok, true);
    assert.ok(!JSON.stringify(redactArgs({ action, body: 'secret-message', spec: 'secret-spec' })).includes('secret-'));
  }
});

it('reserves once across processes, rejects foreign clients, and recovers a bound receipt', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'owners.json');
  const signer = createLocalHmacSigner(Buffer.alloc(32, 123));
  const update = fn => updateSignedJsonFile(file, signer, fn);
  const store = createTurnStore(update);
  const req = { action: 'follow_up', dispatchId: root.dispatchId, requestId: 'a', spec: 'private request' };
  await writeSignedJsonFile(file, { bindings: [root] }, signer);
  await assert.rejects(store.reserve('other', req), /session_unavailable/);
  await assert.rejects(store.latest('other', root.dispatchId), /session_unavailable/);
  const attempts = await Promise.allSettled([store.reserve('owner', req), createTurnStore(update).reserve('owner', req)]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  const { digest } = attempts.find(r => r.status === 'fulfilled').value;
  assert.ok(!fs.readFileSync(file, 'utf8').includes(req.spec));
  await assert.rejects(store.reserve('owner', req), /delivery_uncertain/);
  const child = { ...root, dispatchId: 'ctx_b', taskId: 'task_b', parentDispatchId: 'ctx_a', requestDigest: digest };
  await update(({ payload }) => ({ bindings: [...payload.bindings, child] }));
  assert.equal((await store.latest('owner', root.dispatchId)).dispatchId, child.dispatchId);
  assert.equal((await store.reserve('owner', req)).replay.dispatchId, child.dispatchId);
  await assert.rejects(store.reserve('owner', { ...req, spec: 'different' }), /stale/);
  await assert.rejects(store.reserve('owner', { action: 'release', dispatchId: 'ctx_a' }), /stale/);
  await update(({ payload }) => ({ bindings: [...payload.bindings, { ...child, dispatchId: 'fork' }] }));
  await assert.rejects(store.latest('owner', root.dispatchId), /session_unavailable/);
  fs.writeFileSync(file, '{}');
  await assert.rejects(store.latest('owner', root.dispatchId), /session_unavailable/);
});

it('lets only an identical release retry a pending release claim', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'owners.json');
  const signer = createLocalHmacSigner(Buffer.alloc(32, 7));
  const store = createTurnStore(fn => updateSignedJsonFile(file, signer, fn));
  await writeSignedJsonFile(file, { bindings: [root] }, signer);
  const release = { action: 'release', dispatchId: root.dispatchId };
  const first = await store.reserve('owner', release);
  assert.equal((await store.reserve('owner', release)).digest, first.digest);
  await assert.rejects(store.reserve('other', release), /session_unavailable/);
  for (const req of [{ action: 'follow_up', dispatchId: root.dispatchId, requestId: 'a', spec: 'next' },
    { action: 'message', dispatchId: root.dispatchId, requestId: 'b', kind: 'guidance', body: 'hi' }]) {
    await assert.rejects(store.reserve('owner', req), /delivery_uncertain/);
  }
  await store.finish('owner', root.dispatchId, first.digest);
  const follow = await store.reserve('owner', { action: 'follow_up', dispatchId: root.dispatchId, requestId: 'a', spec: 'next' });
  assert.ok(follow.digest);
  await assert.rejects(store.reserve('owner', release), /delivery_uncertain/);
});
