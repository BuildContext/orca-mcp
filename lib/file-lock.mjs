/**
 * Cross-process advisory lock files (zero-dependency).
 *
 * Why: on a macOS desktop two bridge processes (Claude Desktop + Claude Code)
 * can share the signed pin/ownership stores and the keychain signer's seq
 * file. Each store write is read → merge → sign → write → commit; without a
 * lock two writers can allocate the same seq `n` or drop each other's rows.
 *
 * Protocol:
 *  - Acquire: write `{pid, host, boot, token}` to a private temp file, then
 *    hard-link it to the lock path. link(2) is atomic and fails with EEXIST,
 *    so the lock file never appears half-written.
 *  - A lock is reclaimable ONLY when its owner is provably gone: same host and
 *    (a different boot, or the pid no longer exists). Age never makes a lock
 *    stale, so a live owner — including one whose laptop slept mid-write — is
 *    never robbed. Waiters time out instead and the write fails closed.
 *  - Reclaim runs under a second lock (`<lock>.reclaim`) and unlinks the lock
 *    only if it still holds the exact token that was judged dead, so two
 *    reclaimers can never unlink a successor's lock.
 *  - Release unlinks only a lock that still carries our own token.
 *
 * A lock file that cannot be parsed (manual edits, corruption) or that comes
 * from another host is never reclaimed automatically: waiters time out with
 * an error naming the file. Locks protect against cooperating bridge
 * processes, not against a hostile same-uid process (docs/threat-model.md).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const POLL_MS = 20;
/** Two boot-time estimates closer than this are the same boot. */
const BOOT_TOLERANCE_MS = 120_000;

export class FileLockTimeoutError extends Error {
  constructor(lockPath, timeoutMs) {
    super(`lock busy: ${path.basename(lockPath)} (waited ${timeoutMs}ms; held by a live process, ` +
      'or remove the file if no bridge is running)');
    this.name = 'FileLockTimeoutError';
    this.code = 'ELOCKTIMEOUT';
  }
}

/** Wall-clock time of the last boot; stable for the life of the host boot. */
export function currentBootTime() {
  return Date.now() - os.uptime() * 1000;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM'; // exists, owned by someone else
  }
}

/**
 * True only when the holder is provably gone. Unknown → false (keep waiting).
 * @param {object|null} holder
 * @param {{ host?: string, boot?: number, alive?: (pid:number) => boolean }} [env]
 */
export function holderIsDead(holder, env = {}) {
  if (!holder || typeof holder !== 'object') return false;
  if (!Number.isInteger(holder.pid) || typeof holder.token !== 'string') return false;
  const host = env.host ?? os.hostname();
  if (holder.host !== host) return false;
  const boot = env.boot ?? currentBootTime();
  if (Number.isFinite(holder.boot) && Math.abs(holder.boot - boot) > BOOT_TOLERANCE_MS) return true;
  const alive = env.alive || pidAlive;
  return !alive(holder.pid);
}

function readHolder(lockPath, fsImpl) {
  try {
    return JSON.parse(fsImpl.readFileSync(lockPath, 'utf8'));
  } catch (e) {
    if (e?.code === 'ENOENT') return undefined; // gone
    return null; // unreadable / unparsable: never reclaimed automatically
  }
}

function newRecord() {
  return {
    pid: process.pid,
    host: os.hostname(),
    boot: currentBootTime(),
    token: randomBytes(16).toString('hex'),
    at: Date.now(),
  };
}

/**
 * Atomically create `lockPath` holding `record`. true = created, false = exists.
 * Throws on unexpected fs errors so callers fail closed.
 */
function createExclusive(lockPath, record, fsImpl) {
  const tmp = `${lockPath}.${record.token}.tmp`;
  fsImpl.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  try {
    fsImpl.linkSync(tmp, lockPath);
    return true;
  } catch (e) {
    if (e?.code === 'EEXIST') return false;
    throw e;
  } finally {
    try { fsImpl.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

function unlinkIfToken(lockPath, token, fsImpl) {
  const holder = readHolder(lockPath, fsImpl);
  if (!holder || holder.token !== token) return false;
  try {
    fsImpl.unlinkSync(lockPath);
    return true;
  } catch (e) {
    if (e?.code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * Remove a dead holder's lock, guarded so a successor's lock is never removed.
 * The reclaim guard itself is held for a few syscalls; a dead guard is
 * removed by the same dead-owner rule.
 */
function reclaim(lockPath, deadToken, fsImpl, env) {
  const guardPath = `${lockPath}.reclaim`;
  const guard = newRecord();
  if (!createExclusive(guardPath, guard, fsImpl)) {
    const other = readHolder(guardPath, fsImpl);
    if (other && holderIsDead(other, env)) unlinkIfToken(guardPath, other.token, fsImpl);
    return; // someone else is reclaiming; retry on the next poll
  }
  try {
    unlinkIfToken(lockPath, deadToken, fsImpl);
  } finally {
    unlinkIfToken(guardPath, guard.token, fsImpl);
  }
}

/**
 * One attempt. Returns our token when acquired, null when busy.
 */
function tryAcquire(lockPath, fsImpl, env) {
  const record = newRecord();
  if (createExclusive(lockPath, record, fsImpl)) return record.token;
  const holder = readHolder(lockPath, fsImpl);
  if (holder && holderIsDead(holder, env)) reclaim(lockPath, holder.token, fsImpl, env);
  return null;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run async `fn` while holding `lockPath`.
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T>} fn
 * @param {{ fsImpl?: typeof fs, timeoutMs?: number, env?: object }} [opts]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, {
  fsImpl = fs,
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  env = {},
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let token;
  while (!(token = tryAcquire(lockPath, fsImpl, env))) {
    if (Date.now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    return await fn();
  } finally {
    unlinkIfToken(lockPath, token, fsImpl);
  }
}

/**
 * Synchronous variant for short critical sections (seq file read-modify-write).
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @returns {T}
 */
export function withFileLockSync(lockPath, fn, {
  fsImpl = fs,
  timeoutMs = 2_000,
  env = {},
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let token;
  while (!(token = tryAcquire(lockPath, fsImpl, env))) {
    if (Date.now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs);
    sleepSync(POLL_MS);
  }
  try {
    return fn();
  } finally {
    unlinkIfToken(lockPath, token, fsImpl);
  }
}
