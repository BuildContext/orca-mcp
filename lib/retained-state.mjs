import { createHash } from 'node:crypto';
import { SIGNED_STORE_MISSING } from './store-signer.mjs';

const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailable = () => { throw new Error('session_unavailable'); };

function owned(rows, clientKey, id) {
  const row = rows.find(r => r.dispatchId === id);
  if (!clientKey || !row || row.clientKey !== clientKey || row.keepOpen !== true ||
      !row.conversationId || row.workerIsolation || row.workerCapabilityMinted ||
      row.status === 'released' || row.releasedAt) unavailable();
  return row;
}

// Only follow signed parent links. An observed terminal or inbox message never grants ownership.
function chain(rows, clientKey, rootId) {
  const root = owned(rows, clientKey, rootId);
  if (root.parentDispatchId || root.conversationId !== rootId) unavailable();
  const children = new Map();
  for (const row of rows) {
    if (row.conversationId !== rootId || row === root) continue;
    if (children.has(row.parentDispatchId) || row.clientKey !== clientKey ||
        row.terminalHandle !== root.terminalHandle || row.senderHandle !== root.senderHandle ||
        row.orcaSessionId !== root.orcaSessionId || row.paneKey !== root.paneKey ||
        row.worktreeId !== root.worktreeId || row.processIncarnation !== root.processIncarnation) unavailable();
    children.set(row.parentDispatchId, row);
  }
  let latest = root;
  while (children.has(latest.dispatchId)) {
    const child = children.get(latest.dispatchId);
    if (latest.pendingTurn?.action !== 'follow_up' || latest.pendingTurn.digest !== child.requestDigest) unavailable();
    children.delete(latest.dispatchId);
    latest = owned(rows, clientKey, child.dispatchId);
    if (latest !== child) unavailable();
  }
  if (children.size) unavailable();
  return latest;
}

/**
 * update is the same signed read/merge/write transaction as the ownership persister.
 * Never hold its lock across a CLI call. A crash leaves the claim behind. A bound
 * child is itself the durable receipt, so there is no post-bind commit window.
 */
export function createTurnStore(update) {
  // An optional launch key makes at-least-once delivery safe for external callers.
  // Reserve before run-create. Even a crash before binding leaves the key spent.
  async function dispatch(clientKey, requestId, args, launch) {
    if (requestId === undefined) return launch(args);
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
        typeof args.spec !== 'string' || !args.spec.trim()) return { ok: false, error: 'invalid_request' };
    const key = digestOf([clientKey, requestId]);
    const digest = digestOf(args);
    let previous;
    let reserved = false;
    const res = await update(current => {
      if (!current.ok && current.reason !== SIGNED_STORE_MISSING) return;
      const raw = current.ok ? current.payload : { version: 1, bindings: [] };
      const data = Array.isArray(raw) ? { version: 1, bindings: raw } : raw;
      if (!Array.isArray(data?.bindings)) return;
      if (data.launchRequests?.[key]) {
        const row = data.bindings.find(r => r.clientKey === clientKey && r.launchKey === key);
        if (data.launchRequests[key] !== digest) previous = { ok: false, error: 'request_conflict' };
        else if (!row) previous = { ok: false, error: 'delivery_uncertain' };
        else previous = {
          ok: true, replayed: true, stage: 'already_dispatched', run_id: row.runId, task_id: row.taskId,
          dispatch_id: row.dispatchId, terminal_handle: row.terminalHandle, worktree: row.worktree,
          agent: row.agent, name: row.name,
          // This is the original receipt. Only session_status can describe the latest worker.
          ...(row.keepOpen ? { conversation_id: row.conversationId ?? null } : {}),
        };
        return;
      }
      reserved = true;
      return { ...data, launchRequests: { ...data.launchRequests, [key]: digest } };
    });
    if (!res?.ok) return { ok: false, error: 'ownership_unavailable' };
    if (!reserved) return previous ?? { ok: false, error: 'ownership_unavailable' };
    return launch({ ...args, launchKey: key });
  }

  async function transaction(fn) {
    let value;
    let error;
    const result = await update(({ ok, payload }) => {
      if (!ok || !Array.isArray(payload?.bindings)) return;
      try {
        const change = fn(payload.bindings);
        value = change.value;
        if (change.write) return { ...payload, updatedAt: new Date().toISOString() };
      } catch (e) {
        error = e;
      }
    });
    if (error) throw error;
    if (!result?.ok || value === undefined) unavailable();
    return value;
  }

  function latest(clientKey, rootId) {
    return transaction(rows => ({ value: chain(rows, clientKey, rootId) }));
  }

  function reserve(clientKey, request) {
    const { action, dispatchId, requestId, kind, spec, body } = request;
    const key = digestOf([clientKey, dispatchId, action, requestId]);
    const digest = digestOf([key, kind, body ?? spec]);
    return transaction(rows => {
      const row = owned(rows, clientKey, dispatchId);
      const head = chain(rows, clientKey, row.conversationId);
      const receipt = row.messageReceipts?.[key];
      if (receipt && receipt.digest === digest) return { value: { messageId: receipt.messageId, row } };
      if (row !== head && action === 'follow_up' && row.pendingTurn?.digest === digest) {
        const replay = rows.find(r => r.parentDispatchId === dispatchId && r.requestDigest === digest);
        if (replay && replay.clientKey === clientKey) return { value: { replay } };
      }
      if (receipt || row !== head) throw new Error('stale_dispatch');
      // Release is idempotent and owner-checked, so an identical release may retry its own claim.
      if (row.pendingTurn && !(action === 'release' && row.pendingTurn.action === 'release' &&
          row.pendingTurn.digest === digest)) throw new Error('delivery_uncertain');
      if (row.pendingTurn) return { value: { row, digest } };
      row.pendingTurn = { action, key, digest };
      return { value: { row, digest }, write: true };
    });
  }

  // Clear only a proven no-effect attempt or commit a scoped message receipt.
  function finish(clientKey, dispatchId, digest, messageId = null) {
    return transaction(rows => {
      const row = owned(rows, clientKey, dispatchId);
      if (!digest || row.pendingTurn?.digest !== digest) unavailable();
      if (messageId) {
        row.messageReceipts ??= {};
        row.messageReceipts[row.pendingTurn.key] = { digest, messageId };
      }
      delete row.pendingTurn;
      return { value: true, write: true };
    });
  }

  // Record only a matching non-template completion already verified by the mailbox path.
  function accept(clientKey, id, taskId, outcome) {
    return transaction(rows => {
      const row = owned(rows, clientKey, id);
      if (row.taskId !== taskId || !['succeeded', 'failed'].includes(outcome)) unavailable();
      if (row.acceptedOutcome) return { value: row.acceptedOutcome === outcome };
      row.acceptedOutcome = outcome;
      return { write: true, value: true };
    });
  }

  return { dispatch, latest, reserve, finish, accept };
}
