/**
 * Re-delivery of mailbox batches whose response never reached the caller.
 *
 * Newer Orca runtimes mark a consumed `orchestration check` batch as handled
 * when it is returned (no replay until --ack). When a caller cancels an
 * `await`/`check` (stdio notifications/cancelled, or an HTTP client that went
 * away) after the CLI already returned a batch, the response is suppressed and
 * that batch — possibly a worker_done — would be lost. The bridge keeps such a
 * result and hands it to the same client's next call for the same mailbox
 * selection (run, terminal and message types).
 *
 * With `filePath` the stash is a 0600 JSON file read-modify-written under a
 * cross-process lock, so it survives a restart and is shared by the user's
 * bridge processes. Without it (tests) it lives in memory.
 */

import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from './file-lock.mjs';

export const REDELIVERY_MAX_ENTRIES = 64;
export const REDELIVERY_MAX_PER_KEY = 16;
export const REDELIVERY_TTL_MS = 24 * 60 * 60 * 1000;

/** Default `--types` when the caller gives none (kept in sync with server). */
const DEFAULT_TYPES_MARK = '*default*';

function normTypes(types) {
  if (types == null || String(types).trim() === '') return DEFAULT_TYPES_MARK;
  return String(types).split(',').map((t) => t.trim()).filter(Boolean).sort().join(',');
}

/**
 * Mailbox key for `await` / `check`; null when the call does not consume.
 * Includes everything that selects which messages a call may receive, so a
 * stashed batch is only ever handed to a call that would have received it.
 */
export function mailboxKey(op, clientKey, a = {}) {
  if (a.peek === true || a.peek === 'true') return null;
  const types = normTypes(a.types);
  if (op === 'await') {
    const runId = String(a.runId || '').trim();
    return runId ? `await|${clientKey}|${runId}|${types}` : null;
  }
  if (op === 'check') {
    if (a.all) return null;
    return `check|${clientKey}|${String(a.runId || '')}|${String(a.terminal || '')}|${types}`;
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

function memoryBackend() {
  let state = {};
  return { load: () => state, save: (next) => { state = next; }, locked: (fn) => fn() };
}

function fileBackend(filePath) {
  const lockPath = `${filePath}.lock`;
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
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      if (!Object.keys(next).length) {
        try { fs.unlinkSync(filePath); } catch { /* already gone */ }
        return;
      }
      const tmp = `${filePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    },
    locked(fn) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      return withFileLockSync(lockPath, fn);
    },
  };
}

export function createRedeliveryStash({
  filePath = null,
  maxEntries = REDELIVERY_MAX_ENTRIES,
  maxPerKey = REDELIVERY_MAX_PER_KEY,
  ttlMs = REDELIVERY_TTL_MS,
  now = () => Date.now(),
  onEvict = () => {},
} = {}) {
  const backend = filePath ? fileBackend(filePath) : memoryBackend();

  function prune(state) {
    const t = now();
    for (const [k, e] of Object.entries(state)) {
      if (!e || !Array.isArray(e.results) || !e.results.length || t - e.at > ttlMs) {
        if (e?.results?.length) onEvict(k);
        delete state[k];
      }
    }
    const keys = Object.keys(state).sort((x, y) => state[x].at - state[y].at);
    while (keys.length > maxEntries) {
      const k = keys.shift();
      onEvict(k);
      delete state[k];
    }
    return state;
  }

  function mutate(fn) {
    return backend.locked(() => {
      const state = prune({ ...backend.load() });
      const out = fn(state);
      backend.save(prune(state));
      return out;
    });
  }

  return {
    /** Keep a result the caller never saw; queues behind earlier ones for the key. */
    put(key, result) {
      if (!key) return;
      mutate((state) => {
        const list = state[key]?.results || [];
        list.push(result);
        while (list.length > maxPerKey) {
          list.shift();
          onEvict(key);
        }
        state[key] = { results: list, at: now() };
      });
    },
    /** Put a result back at the front (its caller turned out to be gone). */
    unshift(key, result) {
      if (!key) return;
      mutate((state) => {
        const list = state[key]?.results || [];
        list.unshift(result);
        state[key] = { results: list, at: now() };
      });
    },
    has(key) {
      if (!key) return false;
      return backend.locked(() => {
        const e = prune({ ...backend.load() })[key];
        return Boolean(e && e.results.length);
      });
    },
    /** Oldest undelivered result for key, removed; null when none. */
    take(key) {
      if (!key) return null;
      return mutate((state) => {
        const e = state[key];
        if (!e) return null;
        const result = e.results.shift() ?? null;
        if (!e.results.length) delete state[key];
        return result;
      });
    },
    size() {
      return backend.locked(() => Object.keys(prune({ ...backend.load() })).length);
    },
  };
}
