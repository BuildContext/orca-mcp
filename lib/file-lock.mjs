/**
 * Cross-process advisory lock files (zero-dependency).
 *
 * Why: on a macOS desktop two bridge processes (Claude Desktop + Claude Code)
 * can share the signed pin/ownership stores and the keychain signer's seq
 * file. Each store write is read → merge → sign → write → commit; without a
 * lock two writers can allocate the same seq `n` or drop each other's rows.
 *
 * Protocol:
 *  - Acquire: write `{pid, host, bootId, token}` to a private temp file, then
 *    hard-link it to the lock path. link(2) is atomic and fails with EEXIST,
 *    so the lock file never appears half-written.
 *  - A lock is reclaimable ONLY when its owner is provably gone: same host and
 *    (an OS boot id that differs from ours, or the pid no longer exists). The
 *    boot id is the kernel's own (Linux `/proc/sys/kernel/random/boot_id`,
 *    macOS `kern.bootsessionuuid`), never an estimate from the wall clock, so
 *    a clock step cannot make a live holder look dead. Where no boot id
 *    exists only the pid decides, and a live pid always keeps its lock. Age
 *    never makes a lock stale, so a live owner — including one whose laptop
 *    slept mid-write — is never robbed. Waiters time out and fail closed.
 *  - Reclaim runs under a second lock (`<lock>.reclaim`) and unlinks the lock
 *    only if it still holds the exact token that was judged dead, so two
 *    reclaimers can never unlink a successor's lock.
 *  - A reclaim guard left by a process that died inside those few syscalls is
 *    NOT removed automatically (removing it would need the same unguarded
 *    read-then-unlink); waiters time out with an error naming that file.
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
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const POLL_MS = 20;

export class FileLockTimeoutError extends Error {
  constructor(lockPath, timeoutMs, stuckGuard = null) {
    super(stuckGuard
      ? `lock busy: ${path.basename(lockPath)} (waited ${timeoutMs}ms; its holder is gone but a reclaim ` +
        `was interrupted: remove ${path.basename(stuckGuard)} and ${path.basename(lockPath)} if no bridge is running)`
      : `lock busy: ${path.basename(lockPath)} (waited ${timeoutMs}ms; held by a live process, ` +
        'or remove the file if no bridge is running)');
    this.name = 'FileLockTimeoutError';
    this.code = 'ELOCKTIMEOUT';
  }
}

let cachedBootId;
/**
 * The kernel's identifier of the current boot, or null where none is known.
 * Read once per process; it cannot change while the process lives.
 */
export function currentBootId() {
  if (cachedBootId !== undefined) return cachedBootId;
  cachedBootId = null;
  try {
    if (process.platform === 'linux') {
      cachedBootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    } else if (process.platform === 'darwin') {
      cachedBootId = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
    }
  } catch {
    cachedBootId = null;
  }
  return cachedBootId;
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
 * @param {{ host?: string, bootId?: string|null, alive?: (pid:number) => boolean }} [env]
 */
export function holderIsDead(holder, env = {}) {
  if (!holder || typeof holder !== 'object') return false;
  if (!Number.isInteger(holder.pid) || typeof holder.token !== 'string') return false;
  const host = env.host ?? os.hostname();
  if (holder.host !== host) return false;
  const bootId = 'bootId' in env ? env.bootId : currentBootId();
  if (typeof holder.bootId === 'string' && holder.bootId && typeof bootId === 'string' && bootId
    && holder.bootId !== bootId) {
    return true; // written during an earlier boot: no process from then is alive
  }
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
    bootId: currentBootId(),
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
 * Returns the guard path when a dead process left the guard behind (never
 * removed automatically: fail closed), else null.
 */
function reclaim(lockPath, deadToken, fsImpl, env) {
  const guardPath = `${lockPath}.reclaim`;
  const guard = newRecord();
  if (!createExclusive(guardPath, guard, fsImpl)) {
    const other = readHolder(guardPath, fsImpl);
    return other !== undefined && (other === null || holderIsDead(other, env)) ? guardPath : null;
  }
  try {
    unlinkIfToken(lockPath, deadToken, fsImpl);
  } finally {
    unlinkIfToken(guardPath, guard.token, fsImpl);
  }
  return null;
}

/**
 * One attempt: { token } when acquired, { token: null, stuckGuard } when busy.
 */
function tryAcquire(lockPath, fsImpl, env) {
  const record = newRecord();
  if (createExclusive(lockPath, record, fsImpl)) return { token: record.token, stuckGuard: null };
  const holder = readHolder(lockPath, fsImpl);
  const stuckGuard = holder && holderIsDead(holder, env) ? reclaim(lockPath, holder.token, fsImpl, env) : null;
  return { token: null, stuckGuard };
}

function abortError() {
  const err = new Error('lock wait cancelled');
  err.name = 'AbortError';
  return err;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run async `fn` while holding `lockPath`. With `signal`, waiting for the
 * lock stops (AbortError) once the signal fires; `fn` itself is not aborted.
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T>} fn
 * @param {{ fsImpl?: typeof fs, timeoutMs?: number, env?: object, signal?: AbortSignal|null }} [opts]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, {
  fsImpl = fs,
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  env = {},
  signal = null,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let token;
  for (;;) {
    if (signal?.aborted) throw abortError();
    const attempt = tryAcquire(lockPath, fsImpl, env);
    if ((token = attempt.token)) break;
    if (Date.now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs, attempt.stuckGuard);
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
  for (;;) {
    const attempt = tryAcquire(lockPath, fsImpl, env);
    if ((token = attempt.token)) break;
    if (Date.now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs, attempt.stuckGuard);
    sleepSync(POLL_MS);
  }
  try {
    return fn();
  } finally {
    unlinkIfToken(lockPath, token, fsImpl);
  }
}
