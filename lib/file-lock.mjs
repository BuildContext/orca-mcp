/**
 * Cross-process advisory lock files (zero-dependency).
 *
 * Why: on a macOS desktop two bridge processes (Claude Desktop + Claude Code)
 * can share the signed pin/ownership stores and the keychain signer's seq
 * file. Each store write is read → merge → sign → write → commit; without a
 * lock two writers can allocate the same seq `n` or drop each other's rows.
 *
 * The lock is a file created with O_EXCL (`wx`) holding `{pid, at}`. A lock
 * whose pid no longer exists on this host, or that is older than `staleMs`,
 * is stolen. Locks protect against cooperating bridge processes, not against
 * a hostile same-uid process (see docs/threat-model.md).
 */

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_STALE_MS = 30_000;
const POLL_MS = 20;

export class FileLockTimeoutError extends Error {
  constructor(lockPath, timeoutMs) {
    super(`lock busy: ${path.basename(lockPath)} (waited ${timeoutMs}ms)`);
    this.name = 'FileLockTimeoutError';
    this.code = 'ELOCKTIMEOUT';
  }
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
 * One attempt. true = acquired; false = held by a live owner.
 * Throws on unexpected fs errors (EACCES, EROFS, …) so callers fail closed.
 */
function tryAcquire(lockPath, { fsImpl, staleMs, now }) {
  try {
    const fd = fsImpl.openSync(lockPath, 'wx', 0o600);
    try {
      fsImpl.writeSync(fd, JSON.stringify({ pid: process.pid, at: now() }));
    } finally {
      fsImpl.closeSync(fd);
    }
    return true;
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
  }
  let holder = null;
  let mtimeMs = 0;
  try {
    mtimeMs = fsImpl.statSync(lockPath).mtimeMs;
    holder = JSON.parse(fsImpl.readFileSync(lockPath, 'utf8'));
  } catch {
    // Vanished between open and read, or half-written: treat by age only.
  }
  const age = now() - (Number(holder?.at) || mtimeMs || now());
  const stale = age > staleMs || (holder && Number.isInteger(holder.pid) && !pidAlive(holder.pid));
  if (!stale) return false;
  try {
    fsImpl.unlinkSync(lockPath);
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  return false; // retry on the next poll; another waiter may win the steal
}

function release(lockPath, fsImpl) {
  try {
    const holder = JSON.parse(fsImpl.readFileSync(lockPath, 'utf8'));
    if (holder?.pid !== process.pid) return; // stolen as stale; not ours anymore
  } catch {
    return;
  }
  try {
    fsImpl.unlinkSync(lockPath);
  } catch {
    // already gone
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run async `fn` while holding `lockPath`.
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, {
  fsImpl = fs,
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  staleMs = DEFAULT_LOCK_STALE_MS,
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutMs;
  while (!tryAcquire(lockPath, { fsImpl, staleMs, now })) {
    if (now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    return await fn();
  } finally {
    release(lockPath, fsImpl);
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
  staleMs = DEFAULT_LOCK_STALE_MS,
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutMs;
  while (!tryAcquire(lockPath, { fsImpl, staleMs, now })) {
    if (now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs);
    sleepSync(POLL_MS);
  }
  try {
    return fn();
  } finally {
    release(lockPath, fsImpl);
  }
}
