/**
 * Worker capability protocol 3 — the bridge side of the contract with the
 * root seed helper (deploy/linux/orca_seed.py). See docs/design/seed-helper.md.
 *
 * The bridge (uid 997) never writes capability files itself. It publishes a
 * request (install / revoke) into /run/orca-mcp/cap-stage, runs the exact
 * `seed` sudoers verb, and reads the helper's receipt and the root-owned
 * launch state. Capability files are keyed by the launch id, never by a
 * requested dispatch id.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PROTOCOL = 3;
export const RUN_ROOT = '/run/orca-mcp';
export const VAR_ROOT = '/var/lib/orca-mcp';
export const WORKER_CAP_ROOT = path.join(RUN_ROOT, 'worker-caps');
export const WORKER_CAP_STAGE = path.join(RUN_ROOT, 'cap-stage');
export const WORKER_RECEIPTS = path.join(RUN_ROOT, 'receipts');
export const WORKER_STATE = path.join(RUN_ROOT, 'state');
export const DEFAULT_BRIDGE_ORIGIN = 'http://127.0.0.1:8787';
export const SEED_HELPER = '/usr/local/lib/orca-mcp/orca-seed-worker-creds';
export const INSTALLED_LAUNCH_WRAPPER = '/usr/local/lib/orca-mcp/orca-omp-as-worker.sh';
export const ORCH_HELPER = '/usr/local/lib/orca-mcp/orca-worker-orch.sh';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX32 = /^[0-9a-f]{32}$/;

export function isSafeCapId(value) {
  return typeof value === 'string' && SAFE_ID.test(value);
}

export function isHex32(value) {
  return typeof value === 'string' && HEX32.test(value);
}

export function newLaunchId() {
  return randomBytes(16).toString('hex');
}

export function newRequestId(kind) {
  return `${kind}-${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`;
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Published capability of launch L (994:994 0600). */
export function capFilePath(launchId) {
  if (!isHex32(launchId)) throw new Error('capFilePath: invalid launchId');
  return path.join(WORKER_CAP_ROOT, `${launchId}.json`);
}

export function requestPath(requestId, root = RUN_ROOT) {
  if (!isSafeCapId(requestId)) throw new Error('requestPath: invalid requestId');
  return path.join(root, 'cap-stage', `${requestId}.req`);
}

export function receiptPath(requestId, root = RUN_ROOT) {
  if (!isSafeCapId(requestId)) throw new Error('receiptPath: invalid requestId');
  return path.join(root, 'receipts', `${requestId}.json`);
}

export function launchStatePath(gen, launchId, root = RUN_ROOT) {
  if (!isHex32(gen) || !isHex32(launchId)) throw new Error('launchStatePath: invalid id');
  return path.join(root, 'state', `g-${gen}`, 'launch', `${launchId}.json`);
}

/**
 * The capability record the worker reads (and the helper validates).
 * @param {{ capability: string, dispatchId: string, taskId: string, launchId: string, gen: string,
 *   bridgeOrigin?: string|null, orchHelper?: string|null, terminalHandle?: string|null }} p
 */
export function buildWorkerCapRecord(p) {
  if (!isSafeCapId(p.dispatchId)) throw new Error('buildWorkerCapRecord: invalid dispatchId');
  if (!isSafeCapId(p.taskId)) throw new Error('buildWorkerCapRecord: invalid taskId');
  if (!isHex32(p.launchId) || !isHex32(p.gen)) throw new Error('buildWorkerCapRecord: invalid launch identity');
  if (!p.capability || typeof p.capability !== 'string') {
    throw new Error('buildWorkerCapRecord: capability required');
  }
  return {
    v: 1,
    dispatchId: String(p.dispatchId),
    taskId: String(p.taskId),
    launchId: String(p.launchId),
    gen: String(p.gen),
    capability: String(p.capability),
    bridgeOrigin: String(p.bridgeOrigin || DEFAULT_BRIDGE_ORIGIN),
    orchHelper: String(p.orchHelper || ORCH_HELPER),
    terminalHandle: p.terminalHandle ? String(p.terminalHandle) : null,
  };
}

export function serializeWorkerCapFile(p) {
  return `${JSON.stringify(buildWorkerCapRecord(p))}\n`;
}

export function parseWorkerCapFile(raw) {
  const text = typeof raw === 'string' ? raw : String(raw || '');
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error('parseWorkerCapFile: invalid JSON');
  }
  if (!obj || typeof obj !== 'object' || obj.v !== 1) {
    throw new Error('parseWorkerCapFile: unsupported version');
  }
  if (!isSafeCapId(obj.dispatchId)) throw new Error('parseWorkerCapFile: invalid dispatchId');
  if (!isSafeCapId(obj.taskId)) throw new Error('parseWorkerCapFile: invalid taskId');
  if (!obj.capability || typeof obj.capability !== 'string' || obj.capability.length < 8) {
    throw new Error('parseWorkerCapFile: capability missing');
  }
  if (!obj.bridgeOrigin || typeof obj.bridgeOrigin !== 'string') {
    throw new Error('parseWorkerCapFile: bridgeOrigin missing');
  }
  if (!obj.orchHelper || typeof obj.orchHelper !== 'string') {
    throw new Error('parseWorkerCapFile: orchHelper missing');
  }
  return {
    v: 1,
    dispatchId: obj.dispatchId,
    taskId: obj.taskId,
    launchId: obj.launchId || null,
    gen: obj.gen || null,
    capability: obj.capability,
    bridgeOrigin: obj.bridgeOrigin,
    orchHelper: obj.orchHelper,
    terminalHandle: obj.terminalHandle ? String(obj.terminalHandle) : null,
  };
}

/** Request JSON exactly as published (the digest is over these bytes). */
export function serializeRequest(obj) {
  return Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
}

/**
 * Publish a request no-replace: unique temp, link to the final name.
 * Returns { requestId, digest }.
 */
export function writeRequest(obj, { root = RUN_ROOT, fsImpl = fs } = {}) {
  if (!isSafeCapId(obj?.requestId)) throw new Error('writeRequest: invalid requestId');
  const final = requestPath(obj.requestId, root);
  const tmp = path.join(path.dirname(final), `.${obj.requestId}.${randomBytes(6).toString('hex')}.tmp`);
  const bytes = serializeRequest(obj);
  const fd = fsImpl.openSync(tmp, 'wx', 0o600);
  try {
    fsImpl.writeSync(fd, bytes);
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  try {
    fsImpl.linkSync(tmp, final);
  } finally {
    try { fsImpl.unlinkSync(tmp); } catch { /* gone */ }
  }
  return { requestId: obj.requestId, digest: sha256Hex(bytes) };
}

/**
 * Authoritative helper state: null only when the file does not exist. The
 * opened file must be a regular file nobody but its owner can write (owner
 * root under the real /run root); anything else, and any JSON value that is
 * not an object, throws (the caller treats it as unknown, never as absent).
 */
function readJsonOrNull(file, fsImpl, root) {
  // The directory chain from the root down to the file must be real
  // directories that only their owner (root, under the real /run root) can
  // change, as the launcher checks it: otherwise a restored or replaced
  // parent could point the reader at another tree.
  const rel = path.relative(root, path.dirname(file));
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${file}: outside ${root}`);
  let dir = root;
  for (const part of ['', ...rel.split(path.sep).filter(Boolean)]) {
    if (part) dir = path.join(dir, part);
    let st;
    try {
      st = fsImpl.lstatSync(dir);
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
    if (!st.isDirectory()) throw new Error(`${dir}: not a directory`);
    if (st.mode & 0o022) throw new Error(`${dir}: group/other writable`);
    if (root === RUN_ROOT && st.uid !== 0) throw new Error(`${dir}: not owned by root`);
  }
  let fd;
  try {
    // Non-blocking: a FIFO in place of the file cannot hang the bridge before fstat.
    fd = fsImpl.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  let raw;
  try {
    const st = fsImpl.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file}: not a regular file`);
    if (st.mode & 0o022) throw new Error(`${file}: group/other writable`);
    if (root === RUN_ROOT && st.uid !== 0) throw new Error(`${file}: not owned by root`);
    raw = fsImpl.readFileSync(fd, 'utf8');
  } finally {
    fsImpl.closeSync(fd);
  }
  const v = JSON.parse(raw);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${file}: not a JSON object`);
  return v;
}

/** current.json, or null when the protocol is not initialized. */
export function readCurrentGeneration({ root = RUN_ROOT, fsImpl = fs } = {}) {
  const cur = readJsonOrNull(path.join(root, 'state', 'current.json'), fsImpl, root);
  if (!cur || cur.protocol !== PROTOCOL || !isHex32(cur.gen)) return null;
  return cur;
}

export function readLaunchState(gen, launchId, { root = RUN_ROOT, fsImpl = fs } = {}) {
  return readJsonOrNull(launchStatePath(gen, launchId, root), fsImpl, root);
}

export function readReceipt(requestId, { root = RUN_ROOT, fsImpl = fs } = {}) {
  return readJsonOrNull(receiptPath(requestId, root), fsImpl, root);
}

export function capPublished(launchId, { root = RUN_ROOT, fsImpl = fs } = {}) {
  try {
    fsImpl.statSync(path.join(root, 'worker-caps', `${launchId}.json`));
    return true;
  } catch {
    return false;
  }
}

/**
 * One reader for an outcome (design §4 "Reading an outcome").
 * @returns {{ outcome: string, receipt?: object }}
 *   outcome = the receipt's outcome, `generation_expired`, `foreign_receipt`, or `pending`
 *   (`pending` = nothing yet: the caller re-runs seed until its deadline, then reports `unknown`).
 */
export function readOutcome(sent, opts = {}) {
  let receipt = null;
  try {
    receipt = readReceipt(sent.requestId, opts);
  } catch {
    receipt = null;
  }
  if (receipt) {
    if (receipt.requestId !== sent.requestId || receipt.digest !== sent.digest
        || (sent.launchId && receipt.launchId !== sent.launchId)) {
      return { outcome: 'foreign_receipt', receipt };
    }
    return { outcome: String(receipt.outcome || 'invalid'), receipt };
  }
  let cur = null;
  try {
    cur = readCurrentGeneration(opts);
  } catch {
    cur = null;
  }
  if (sent.gen && cur && cur.gen !== sent.gen) return { outcome: 'generation_expired' };
  return { outcome: 'pending' };
}

const LAUNCH_STATES = new Set(['committed', 'failed', 'cancelled', 'revoked']);

/**
 * A launch record every decision may rely on (mirrors the helper's
 * valid_launch_record): identity, a known state and boolean history.
 */
export function validLaunchState(st, gen, launchId) {
  if (!st || typeof st !== 'object' || st.v !== 3 || st.gen !== gen || st.launchId !== launchId) return false;
  if (!LAUNCH_STATES.has(st.state)) return false;
  if (typeof st.wasCommitted !== 'boolean' || typeof st.ownsDispatch !== 'boolean') return false;
  if (!st.requests || typeof st.requests !== 'object' || Array.isArray(st.requests)) return false;
  for (const rec of Object.values(st.requests)) {
    if (!rec || typeof rec !== 'object' || typeof rec.outcome !== 'string' || typeof rec.digest !== 'string') return false;
    // A recorded committed install is history that can never be forgotten.
    if (rec.kind === 'install' && rec.outcome === 'committed' && !st.wasCommitted) return false;
    // Any recorded "revoked" answer (revoke, or an install/cancel refused
    // because the launch was revoked) means the launch is revoked for good.
    if (rec.outcome === 'revoked' && st.state !== 'revoked') return false;
  }
  if (st.commitRequestId != null && (typeof st.commitRequestId !== 'string' || !st.wasCommitted)) return false;
  if (st.published != null && typeof st.published !== 'boolean') return false;
  if (st.published === true && !st.wasCommitted) return false;
  if (st.state === 'committed' && (!st.wasCommitted || !st.ownsDispatch || typeof st.tokenDigest !== 'string'
      || typeof st.dispatchId !== 'string' || typeof st.taskId !== 'string')) return false;
  return true;
}

/**
 * The injection gate (design §5 step 7) and the relay check (§6) share this:
 * launch L committed in the current generation and published.
 */
export function launchAdmitted(gen, launchId, opts = {}) {
  try {
    const cur = readCurrentGeneration(opts);
    if (!cur || cur.gen !== gen) return { ok: false, reason: 'generation_expired' };
    const st = readLaunchState(gen, launchId, opts);
    if (st && !validLaunchState(st, gen, launchId)) return { ok: false, reason: 'state_invalid' };
    if (!st || st.state !== 'committed') {
      return { ok: false, reason: `launch_${st?.state || 'none'}` };
    }
    if (!capPublished(launchId, opts)) return { ok: false, reason: 'not_published', state: st };
    return { ok: true, state: st };
  } catch (e) {
    return { ok: false, reason: 'state_unreadable', error: String(e?.message || e) };
  }
}

/** Stop path: what we can honestly say about whether the agent started. */
export function launchOutcomeAfterRevoke(revokeOutcome, launchState, sawCommitted) {
  if (revokeOutcome === 'generation_expired' || revokeOutcome === 'expired') {
    return sawCommitted ? 'possibly_started' : 'unknown';
  }
  if (launchState && launchState.state === 'revoked') {
    // not_started needs explicit evidence: a recorded false, and no commit seen.
    if (launchState.wasCommitted === false && !sawCommitted) return 'not_started';
    return 'possibly_started';
  }
  return sawCommitted ? 'possibly_started' : 'unknown';
}

/** Revoke outcomes that count as revoked for release (design §10). */
export const REVOKED_OUTCOMES = Object.freeze(new Set(['revoked', 'expired', 'generation_expired']));
