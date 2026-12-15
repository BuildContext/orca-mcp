/**
 * Re-delivery of mailbox batches whose response never reached the caller.
 *
 * Newer Orca runtimes mark a consumed `orchestration check` batch as handled
 * when it is returned (no replay until --ack). When a caller cancels an
 * `await`/`check`, or the response write fails (the stdio reader went away),
 * that batch — possibly a worker_done — would be lost. The bridge keeps such a
 * result and hands it to the same client's next call for the same mailbox
 * (client, resolved sender terminal, run and message types).
 *
 * Every delivered batch is recorded as a *claim* before it is written to the
 * caller. The claim is retired once the transport reports the write
 * succeeded, and released back to the queue when it failed or the caller was
 * cancelled. A claim whose process died (or that is older than claimTtlMs) is
 * claimable again. So a batch has a stored copy until its response is out.
 *
 * With `filePath` the stash is a 0600 JSON file read-modify-written under a
 * cross-process lock, so it survives a restart and is shared by the user's
 * bridge processes. The directory must be owned by this user and not
 * group/world writable; otherwise (or when the file cannot be written) the
 * stash keeps batches in this process's memory and reports `onDegraded`, so
 * a storage failure never loses a batch the live process still holds.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withFileLockSync } from './file-lock.mjs';

export const REDELIVERY_MAX_ENTRIES = 64;
export const REDELIVERY_MAX_PER_KEY = 16;
export const REDELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const REDELIVERY_CLAIM_TTL_MS = 5 * 60 * 1000;
export const REDELIVERY_MAX_BYTES = 4 * 1024 * 1024;

/** Mark for "no --types flag at all" (the CLI's own default selection). */
const CLI_DEFAULT_TYPES_MARK = '*cli-default*';

/** Sorted, de-duplicated type list; null/empty → `fallback`. */
export function normalizeTypes(types, fallback = CLI_DEFAULT_TYPES_MARK) {
  const list = types == null ? [] : String(types).split(',').map((t) => t.trim()).filter(Boolean);
  if (!list.length) return fallback;
  return [...new Set(list)].sort().join(',');
}

/**
 * Mailbox key for `await` / `check`; null when the call does not consume.
 * Built from what the call actually polls: the resolved sender terminal (the
 * CLI's --terminal), the run, and the effective type list (`defaultTypes` is
 * the list the bridge sends when the caller gives none), so a stashed batch is
 * only handed to a call that would have received it.
 *
 * @param {'await'|'check'} op
 * @param {string} clientKey
 * @param {object} a                       tool arguments
 * @param {{ sender?: string|null, defaultTypes?: string }} [scope]
 */
export function mailboxKey(op, clientKey, a = {}, { sender = null, defaultTypes = '' } = {}) {
  if (a.peek === true || a.peek === 'true') return null;
  const senderPart = sender ? String(sender) : '';
  if (op === 'await') {
    const runId = String(a.runId || '').trim();
    if (!runId) return null;
    // await falls back to the default list for missing *or* empty types.
    const types = normalizeTypes(a.types, normalizeTypes(defaultTypes));
    return `await|${clientKey}|${senderPart}|${runId}|${types}`;
  }
  if (op === 'check') {
    if (a.all) return null;
    // check: missing → default list; explicit empty → no --types (CLI default).
    const types = a.types == null
      ? normalizeTypes(defaultTypes)
      : normalizeTypes(a.types, CLI_DEFAULT_TYPES_MARK);
    return `check|${clientKey}|${senderPart}|${String(a.runId || '')}|${types}`;
  }
  return null;
}

/** True when an await/check tool result carries at least one message. */
export function hasMailboxDelivery(result) {
  if (!result || typeof result !== 'object') return false;
  if (Array.isArray(result.messages) && result.messages.length > 0) return true;
  if (Array.isArray(result.foreign_messages) && result.foreign_messages.length > 0) return true;
  if (typeof result.count === 'number' && result.count > 0) return true;
  const inner = result.envelope?.result;
  return Boolean(inner && ((Array.isArray(inner.messages) && inner.messages.length > 0)
    || (typeof inner.count === 'number' && inner.count > 0)));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function memoryBackend() {
  let state = {};
  return { load: () => state, save: (next) => { state = next; }, locked: (fn) => fn() };
}

/** Throws unless dir is a directory owned by us and not group/world writable. */
function assertPrivateDir(dir) {
  const st = fs.statSync(dir);
  if (!st.isDirectory()) throw new Error(`redelivery dir is not a directory: ${dir}`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`redelivery dir is not owned by this user: ${dir}`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o022) !== 0) {
    throw new Error(`redelivery dir is group/world writable: ${dir}`);
  }
}

function fileBackend(filePath) {
  const lockPath = `${filePath}.lock`;
  const dir = path.dirname(filePath);
  return {
    load() {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (e) {
        if (e?.code === 'ENOENT') return {};
        throw e; // unreadable: fail loudly rather than silently drop batches
      }
    },
    save(next) {
      if (!Object.keys(next).length) {
        try { fs.unlinkSync(filePath); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
        return;
      }
      const tmp = `${filePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    },
    locked(fn) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      assertPrivateDir(dir); // mkdir never repairs an existing loose directory
      return withFileLockSync(lockPath, fn);
    },
  };
}

function newId() {
  return randomBytes(9).toString('hex');
}

/** Entries written by 08d0cf3 were raw results; give them an id. */
function normalizeEntry(e) {
  if (!e || !Array.isArray(e.results)) return null;
  const results = e.results.map((r) => (r && typeof r === 'object' && typeof r.id === 'string' && 'result' in r
    ? r
    : { id: newId(), result: r, at: Number.isFinite(e.at) ? e.at : Date.now() }));
  return { at: Number.isFinite(e.at) ? e.at : Date.now(), results };
}

export function createRedeliveryStash({
  filePath = null,
  maxEntries = REDELIVERY_MAX_ENTRIES,
  maxPerKey = REDELIVERY_MAX_PER_KEY,
  maxBytes = REDELIVERY_MAX_BYTES,
  ttlMs = REDELIVERY_TTL_MS,
  claimTtlMs = REDELIVERY_CLAIM_TTL_MS,
  now = () => Date.now(),
  isAlive = pidAlive,
  onEvict = () => {},
  onDegraded = () => {},
} = {}) {
  const primary = filePath ? fileBackend(filePath) : memoryBackend();
  // Memory copy for batches the file could not take (degraded persistence).
  const fallback = filePath ? memoryBackend() : null;

  function claimIsLive(item) {
    const c = item.claim;
    if (!c) return false;
    if (now() - c.at > claimTtlMs) return false;
    if (c.pid === process.pid) return true;
    return isAlive(c.pid);
  }

  function prune(state) {
    const t = now();
    for (const k of Object.keys(state)) {
      const e = normalizeEntry(state[k]);
      if (!e) { delete state[k]; continue; }
      e.results = e.results.filter((r) => {
        const keep = t - (Number.isFinite(r.at) ? r.at : e.at) <= ttlMs || claimIsLive(r);
        if (!keep) onEvict(k);
        return keep;
      });
      if (!e.results.length) delete state[k];
      else state[k] = e;
    }
    const keys = Object.keys(state).sort((x, y) => state[x].at - state[y].at);
    while (keys.length > maxEntries) {
      const k = keys.shift();
      onEvict(k);
      delete state[k];
    }
    // Byte budget: drop the oldest unclaimed batches first.
    let size = Buffer.byteLength(JSON.stringify(state), 'utf8');
    while (size > maxBytes) {
      let oldest = null;
      for (const [k, e] of Object.entries(state)) {
        for (const r of e.results) {
          if (claimIsLive(r)) continue;
          if (!oldest || (r.at ?? 0) < (oldest.r.at ?? 0)) oldest = { k, r };
        }
      }
      if (!oldest) break;
      const e = state[oldest.k];
      e.results = e.results.filter((r) => r !== oldest.r);
      if (!e.results.length) delete state[oldest.k];
      onEvict(oldest.k);
      size = Buffer.byteLength(JSON.stringify(state), 'utf8');
    }
    return state;
  }

  /** Read-modify-write; saves only when the state actually changed. */
  function mutateOn(backend, fn) {
    return backend.locked(() => {
      const before = JSON.stringify(backend.load());
      const state = prune(JSON.parse(before));
      const out = fn(state);
      prune(state); // keep the budget after this change too
      if (JSON.stringify(state) !== before) backend.save(state);
      return out;
    });
  }

  /** Run on the file; on failure fall back to memory and report it. */
  function mutateWrite(fn) {
    try {
      return mutateOn(primary, fn);
    } catch (e) {
      if (!fallback) throw e;
      onDegraded(e);
      return mutateOn(fallback, fn);
    }
  }

  /** Try each backend in turn until fn returns non-null. */
  function mutateFind(fn) {
    let out = null;
    try {
      out = mutateOn(primary, fn);
    } catch (e) {
      if (!fallback) throw e;
      onDegraded(e);
    }
    if (out == null && fallback) out = mutateOn(fallback, fn);
    return out;
  }

  function mutateBoth(fn) {
    try { mutateOn(primary, fn); } catch (e) { if (!fallback) throw e; onDegraded(e); }
    if (fallback) mutateOn(fallback, fn);
  }

  function append(key, result, claimed) {
    const id = newId();
    mutateWrite((state) => {
      const e = state[key] || { at: now(), results: [] };
      const item = { id, result, at: now() };
      if (claimed) item.claim = { pid: process.pid, at: now() };
      e.results.push(item);
      while (e.results.length > maxPerKey) {
        const i = e.results.findIndex((r) => !claimIsLive(r));
        if (i < 0) break;
        e.results.splice(i, 1);
        onEvict(key);
      }
      e.at = now();
      state[key] = e;
    });
    return id;
  }

  return {
    /** Keep a result the caller never saw, behind earlier ones for the key. */
    put(key, result) {
      if (!key) return null;
      return append(key, result, false);
    },
    /** Record a result about to be written to its caller; returns the claim id. */
    putClaimed(key, result) {
      if (!key) return null;
      return append(key, result, true);
    },
    /** Any batch for key that is not claimed by a live write. */
    has(key) {
      if (!key) return false;
      return Boolean(mutateFind((state) => (state[key]?.results.some((r) => !claimIsLive(r)) ? true : null)));
    },
    /** Claim the oldest claimable batch for key: { id, result } or null. */
    claim(key) {
      if (!key) return null;
      return mutateFind((state) => {
        const item = state[key]?.results.find((r) => !claimIsLive(r));
        if (!item) return null;
        item.claim = { pid: process.pid, at: now() };
        return { id: item.id, result: item.result, at: item.at };
      });
    },
    /** The claimed batch reached its caller: forget it. */
    retire(key, id) {
      if (!key || !id) return;
      mutateBoth((state) => {
        const e = state[key];
        if (!e) return null;
        e.results = e.results.filter((r) => r.id !== id);
        if (!e.results.length) delete state[key];
        return null;
      });
    },
    /** The claimed batch did not reach its caller: make it claimable again. */
    release(key, id) {
      if (!key || !id) return;
      mutateBoth((state) => {
        const item = state[key]?.results.find((r) => r.id === id);
        if (item) delete item.claim;
        return null;
      });
    },
    size() {
      let n = 0;
      try { n += mutateOn(primary, (s) => Object.keys(s).length); } catch (e) { if (!fallback) throw e; onDegraded(e); }
      if (fallback) n += mutateOn(fallback, (s) => Object.keys(s).length);
      return n;
    },
  };
}

/**
 * Consuming mailbox calls whose caller cancelled but that still run (their
 * CLI child is never killed mid-batch). The per-client lock is released at
 * the cancel, so the next identical call joins the running one instead of
 * queueing behind its whole window.
 */
export function createInflightConsumers() {
  /** Every started consumer until it settles (what shutdown drains). */
  const all = new Set();
  /** Cancelled consumers still running (bounded by the caller). */
  const detached = new Set();
  /** key → cancelled consumers still running for that mailbox (join index). */
  const byKey = new Map();
  return {
    /**
     * Track a started consumer. Returns { settled, detach }: call detach()
     * when its caller cancels, which makes it joinable under `key`.
     */
    start(key, promise) {
      const settled = Promise.resolve(promise).then(() => undefined, () => undefined);
      const entry = { key, settled };
      all.add(entry);
      settled.finally(() => {
        all.delete(entry);
        detached.delete(entry);
        const list = byKey.get(key);
        if (list) {
          list.delete(entry);
          if (!list.size) byKey.delete(key);
        }
      });
      return {
        settled,
        detach() {
          if (!all.has(entry)) return;
          detached.add(entry);
          if (!byKey.has(key)) byKey.set(key, new Set());
          byKey.get(key).add(entry);
        },
      };
    },
    /** Back-compat: track and mark detached at once. */
    track(key, promise) {
      const t = this.start(key, promise);
      t.detach();
      return t.settled;
    },
    /** Settles when every cancelled consumer for `key` has settled, or null. */
    joinable(key) {
      const list = byKey.get(key);
      if (!list || !list.size) return null;
      return Promise.allSettled([...list].map((e) => e.settled)).then(() => undefined);
    },
    get(key) {
      return this.joinable(key);
    },
    get size() {
      return all.size;
    },
    get detachedCount() {
      return detached.size;
    },
    /** Settles once every started consumer has settled (shutdown drain). */
    settledAll() {
      return Promise.allSettled([...all].map((e) => e.settled));
    },
  };
}

function abortError() {
  const err = new Error('request cancelled');
  err.name = 'AbortError';
  return err;
}

/**
 * Resolve/reject with `promise`, or reject with AbortError as soon as
 * `signal` aborts (the promise keeps running). No signal: just the promise.
 */
export function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/**
 * Wait for `promise` to settle, at most `ms`: 'settled' or 'timeout'.
 * Rejects with AbortError when `signal` aborts first.
 */
export function waitSettledWithin(promise, ms, signal) {
  let timer;
  const settled = Promise.resolve(promise).then(() => 'settled', () => 'settled');
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, ms)); });
  return raceAbort(Promise.race([settled, timeout]), signal).finally(() => clearTimeout(timer));
}
