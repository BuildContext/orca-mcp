/**
 * Re-delivery of mailbox batches whose response never reached the caller.
 *
 * Newer Orca runtimes mark a consumed `orchestration check` batch as handled
 * when it is returned (no replay until --ack). When a caller cancels an
 * `await`/`check` (stdio notifications/cancelled, or an HTTP client that went
 * away) after the CLI already returned a batch, the response is suppressed and
 * that batch — possibly a worker_done — would be lost. The bridge keeps such a
 * result and hands it to the same client's next call for the same mailbox.
 *
 * Older runtimes replay until --ack, so re-delivering from here is equivalent
 * to the replay they would have done; the ack sent with the cancelled call was
 * already applied by the CLI.
 */

export const REDELIVERY_MAX_ENTRIES = 64;
export const REDELIVERY_TTL_MS = 24 * 60 * 60 * 1000;

/** Mailbox key for `await` / `check`; null when the call does not consume. */
export function mailboxKey(op, clientKey, a = {}) {
  if (a.peek === true) return null;
  if (op === 'await') {
    const runId = String(a.runId || '').trim();
    return runId ? `await|${clientKey}|${runId}` : null;
  }
  if (op === 'check') {
    if (a.peek || a.all) return null;
    return `check|${clientKey}|${String(a.runId || '')}|${String(a.terminal || '')}`;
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

export function createRedeliveryStash({ maxEntries = REDELIVERY_MAX_ENTRIES, ttlMs = REDELIVERY_TTL_MS, now = () => Date.now() } = {}) {
  /** @type {Map<string, { result: object, at: number }>} */
  const entries = new Map();
  return {
    /** Keep a result the caller never saw. A second one for the same key queues behind it. */
    put(key, result) {
      if (!key) return;
      const list = entries.get(key)?.results || [];
      list.push(result);
      entries.delete(key);
      entries.set(key, { results: list, at: now() });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    /** Oldest undelivered result for key, removed; null when none. */
    take(key) {
      if (!key) return null;
      const e = entries.get(key);
      if (!e) return null;
      if (now() - e.at > ttlMs) {
        entries.delete(key);
        return null;
      }
      const result = e.results.shift();
      if (!e.results.length) entries.delete(key);
      return result || null;
    },
    size() {
      return entries.size;
    },
  };
}
