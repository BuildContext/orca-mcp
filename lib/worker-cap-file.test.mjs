import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isSafeCapId,
  isHex32,
  newLaunchId,
  capFilePath,
  requestPath,
  receiptPath,
  launchStatePath,
  buildWorkerCapRecord,
  serializeWorkerCapFile,
  parseWorkerCapFile,
  serializeRequest,
  writeRequest,
  readOutcome,
  launchAdmitted,
  validLaunchState,
  launchOutcomeAfterRevoke,
  sha256Hex,
  DEFAULT_BRIDGE_ORIGIN,
  ORCH_HELPER,
} from './worker-cap-file.mjs';
import { mintWorkerCapability, workerCapabilityEnv } from './worker-isolation.mjs';

const G = 'a'.repeat(32);
const L = 'b'.repeat(32);
const SECRET = 'unit-test-secret-not-for-production-use-32b';

function mkProtocolRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-p3-'));
  for (const d of ['state', 'receipts', 'worker-caps', 'cap-stage', `state/g-${G}/launch`]) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  return root;
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(obj)}\n`);
}

describe('worker-cap-file: ids and paths (protocol 3)', () => {
  it('accepts the id alphabet and rejects traversal and leading dots', () => {
    assert.equal(isSafeCapId('ctx_ea312e430e96'), true);
    assert.equal(isSafeCapId('task_582ffae59441'), true);
    assert.equal(isSafeCapId('../etc/passwd'), false);
    assert.equal(isSafeCapId('.hidden'), false);
    assert.equal(isSafeCapId('a/b'), false);
    assert.equal(isSafeCapId(''), false);
  });

  it('launch ids are 32 lowercase hex', () => {
    const l = newLaunchId();
    assert.equal(isHex32(l), true);
    assert.notEqual(newLaunchId(), l);
    assert.equal(isHex32('A'.repeat(32)), false);
    assert.equal(isHex32('a'.repeat(31)), false);
  });

  it('capability files are keyed by launch id, never by dispatch or task', () => {
    assert.equal(capFilePath(L), `/run/orca-mcp/worker-caps/${L}.json`);
    assert.throws(() => capFilePath('ctx_abc'), /invalid/);
    assert.throws(() => capFilePath('../x'), /invalid/);
  });

  it('requests, receipts and launch state live where the helper expects them', () => {
    assert.equal(requestPath('install-x'), '/run/orca-mcp/cap-stage/install-x.req');
    assert.equal(receiptPath('install-x'), '/run/orca-mcp/receipts/install-x.json');
    assert.equal(launchStatePath(G, L), `/run/orca-mcp/state/g-${G}/launch/${L}.json`);
    assert.throws(() => launchStatePath('x', L), /invalid/);
  });
});

describe('worker-cap-file: capability record', () => {
  it('serializes the workerCapabilityEnv field map with the launch identity', () => {
    const token = mintWorkerCapability(
      { dispatchId: 'ctx_abc', taskId: 'task_1', gen: G, launchId: L, nowMs: 1_700_000_000_000 },
      SECRET,
    );
    const env = workerCapabilityEnv({ capability: token, bridgeOrigin: 'http://127.0.0.1:8787' });
    const raw = serializeWorkerCapFile({
      capability: env.ORCA_WORKER_CAPABILITY,
      dispatchId: 'ctx_abc',
      taskId: 'task_1',
      launchId: L,
      gen: G,
      bridgeOrigin: env.ORCA_WORKER_BRIDGE_ORIGIN,
      orchHelper: env.ORCA_WORKER_ORCH_HELPER,
      terminalHandle: 'term_w',
    });
    const rec = parseWorkerCapFile(raw);
    assert.equal(rec.v, 1);
    assert.equal(rec.launchId, L);
    assert.equal(rec.gen, G);
    assert.equal(rec.capability, token);
    assert.equal(rec.bridgeOrigin, DEFAULT_BRIDGE_ORIGIN);
    assert.equal(rec.orchHelper, ORCH_HELPER);
    assert.equal(raw.includes('ORCA_BRIDGE_TOKEN'), false);
  });

  it('refuses records without a launch identity or with unsafe ids', () => {
    assert.throws(() => buildWorkerCapRecord({ capability: 'v3.x.y', dispatchId: 'ctx_a', taskId: 't' }), /launch identity/);
    assert.throws(() => buildWorkerCapRecord({ capability: 'v3.x.y', dispatchId: '../x', taskId: 't', launchId: L, gen: G }), /invalid dispatchId/);
    assert.throws(() => parseWorkerCapFile('{"v":2}'), /unsupported version/);
  });
});

describe('worker-cap-file: requests and outcomes', () => {
  let root;
  beforeEach(() => { root = mkProtocolRoot(); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('writeRequest publishes no-replace, owner-only, and returns the digest of the published bytes', () => {
    const req = { v: 3, requestId: 'revoke-1', kind: 'revoke', gen: G, launchId: L };
    const sent = writeRequest(req, { root });
    const file = path.join(root, 'cap-stage', 'revoke-1.req');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(sent.digest, sha256Hex(serializeRequest(req)));
    assert.equal(sha256Hex(fs.readFileSync(file)), sent.digest);
    assert.throws(() => writeRequest(req, { root }), /EEXIST/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'cap-stage')), ['revoke-1.req']);
  });

  it('readOutcome accepts only the receipt for exactly the request sent', () => {
    writeJson(path.join(root, 'state', 'current.json'), { protocol: 3, gen: G, bootId: 'b' });
    const sent = { requestId: 'r1', digest: 'd1', gen: G, launchId: L };
    assert.equal(readOutcome(sent, { root }).outcome, 'pending');
    writeJson(path.join(root, 'receipts', 'r1.json'), { requestId: 'r1', digest: 'other', launchId: L, outcome: 'committed' });
    assert.equal(readOutcome(sent, { root }).outcome, 'foreign_receipt');
    writeJson(path.join(root, 'receipts', 'r1.json'), { requestId: 'r1', digest: 'd1', launchId: L, outcome: 'committed' });
    assert.equal(readOutcome(sent, { root }).outcome, 'committed');
  });

  it('a rotated generation without a receipt is generation_expired', () => {
    writeJson(path.join(root, 'state', 'current.json'), { protocol: 3, gen: 'c'.repeat(32), bootId: 'b' });
    assert.equal(readOutcome({ requestId: 'r2', digest: 'd', gen: G, launchId: L }, { root }).outcome, 'generation_expired');
  });

  it('validLaunchState rejects contradictory history', () => {
    const base = { v: 3, gen: '1', launchId: 'L', state: 'failed', wasCommitted: false, ownsDispatch: false, requests: {} };
    assert.equal(validLaunchState(base, '1', 'L'), true);
    const revoked = { ...base, requests: { r: { kind: 'revoke', digest: 'd', outcome: 'revoked' } } };
    assert.equal(validLaunchState(revoked, '1', 'L'), false);
    assert.equal(validLaunchState({ ...revoked, state: 'revoked' }, '1', 'L'), true);
    assert.equal(validLaunchState({ ...base, published: true }, '1', 'L'), false);
    const refused = { ...base, state: 'committed', wasCommitted: true, ownsDispatch: true, tokenDigest: 'x', dispatchId: 'd', taskId: 't',
      requests: { r: { kind: 'install', digest: 'd', outcome: 'revoked' } } };
    assert.equal(validLaunchState(refused, '1', 'L'), false);
  });

  it('launchAdmitted requires the current generation, a committed launch and a published file', () => {
    writeJson(path.join(root, 'state', 'current.json'), { protocol: 3, gen: G, bootId: 'b' });
    assert.equal(launchAdmitted(G, L, { root }).reason, 'launch_none');
    writeJson(path.join(root, `state/g-${G}/launch/${L}.json`), {
      v: 3, gen: G, launchId: L, state: 'committed', wasCommitted: true, ownsDispatch: true,
      dispatchId: 'ctx_1', taskId: 'task_1', tokenDigest: 'd'.repeat(64), requests: {},
    });
    assert.equal(launchAdmitted(G, L, { root }).reason, 'not_published');
    writeJson(path.join(root, 'worker-caps', `${L}.json`), {});
    assert.equal(launchAdmitted(G, L, { root }).ok, true);
    writeJson(path.join(root, `state/g-${G}/launch/${L}.json`), { gen: G, launchId: L, state: 'revoked' });
    assert.equal(launchAdmitted(G, L, { root }).reason, 'state_invalid', 'incomplete record is never trusted');
    writeJson(path.join(root, `state/g-${G}/launch/${L}.json`), {
      v: 3, gen: G, launchId: L, state: 'revoked', wasCommitted: true, ownsDispatch: true, requests: {},
    });
    assert.equal(launchAdmitted(G, L, { root }).reason, 'launch_revoked');
    writeJson(path.join(root, 'state', 'current.json'), { protocol: 3, gen: 'c'.repeat(32), bootId: 'b' });
    assert.equal(launchAdmitted(G, L, { root }).reason, 'generation_expired');
  });

  it('authoritative state that others can write, or that is not an object, is never trusted', () => {
    writeJson(path.join(root, 'state', 'current.json'), { protocol: 3, gen: G, bootId: 'b' });
    const file = path.join(root, `state/g-${G}/launch/${L}.json`);
    writeJson(file, {
      v: 3, gen: G, launchId: L, state: 'committed', wasCommitted: true, ownsDispatch: true,
      dispatchId: 'ctx_1', taskId: 'task_1', tokenDigest: 'd'.repeat(64), requests: {},
    });
    writeJson(path.join(root, 'worker-caps', `${L}.json`), {});
    assert.equal(launchAdmitted(G, L, { root }).ok, true);
    fs.chmodSync(file, 0o666);
    assert.equal(launchAdmitted(G, L, { root }).reason, 'state_unreadable');
    fs.chmodSync(file, 0o644);
    fs.writeFileSync(file, 'null');
    assert.equal(launchAdmitted(G, L, { root }).reason, 'state_unreadable', 'JSON null is not "absent"');
    writeJson(file, {
      v: 3, gen: G, launchId: L, state: 'revoked', wasCommitted: false, ownsDispatch: true,
      requests: { r1: { kind: 'install', outcome: 'committed', digest: 'x' } },
    });
    assert.equal(launchAdmitted(G, L, { root }).reason, 'state_invalid', 'a committed install cannot be forgotten');
  });

  it('launchOutcomeAfterRevoke never claims not_started for a launch that committed', () => {
    assert.equal(launchOutcomeAfterRevoke('revoked', { state: 'revoked', wasCommitted: false }, false), 'not_started');
    assert.equal(launchOutcomeAfterRevoke('revoked', { state: 'revoked', wasCommitted: true }, false), 'possibly_started');
    assert.equal(launchOutcomeAfterRevoke('revoked', { state: 'revoked' }, false), 'possibly_started', 'missing history is not evidence');
    assert.equal(launchOutcomeAfterRevoke('revoked', { state: 'revoked', wasCommitted: false }, true), 'possibly_started');
    assert.equal(launchOutcomeAfterRevoke('generation_expired', null, true), 'possibly_started');
    assert.equal(launchOutcomeAfterRevoke('generation_expired', null, false), 'unknown');
    assert.equal(launchOutcomeAfterRevoke('unknown', null, false), 'unknown');
  });
});
