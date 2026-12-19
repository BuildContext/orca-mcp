/**
 * Retry queue for durable dispatch-ownership rows.
 *
 * Rows this process bound or released that are not durable yet stay queued and
 * are retried with the next ownership write. Only the changed rows are merged
 * into the latest verified durable state; durable rows always win, and a
 * verified conflict makes the live registry follow the durable owner.
 *
 * Kept free of server state so the queue rules can be tested directly:
 *  - a verified conflict is reconciled even when the write of other rows fails;
 *  - a successful write retires only the row version it submitted, so a newer
 *    pending version of the same dispatch (a release queued meanwhile) is kept.
 */

import { SIGNED_STORE_MISSING } from './store-signer.mjs';
import { OWNERSHIP_IDENTITY_FIELDS } from './state-ownership.mjs';

const DAY_MS = 86_400_000;

function retentionMs(days = 30) {
  const n = Number(days);
  return /^\d+$/.test(String(days)) && Number.isSafeInteger(n * DAY_MS) ? n * DAY_MS : 0;
}

// Run after conflict detection, under the same lock as the signed write.
// Never infer a release from completion, absence or the age of a dispatch.
function compact(bindings, now, ttl) {
  let changed = false;
  let pruned = false;
  const kept = [];
  for (const row of bindings) {
    const at = row.status === 'released' ? Date.parse(row.releasedAt) : NaN;
    if (!Number.isFinite(at) || new Date(at).toISOString() !== row.releasedAt) {
      kept.push(row);
      continue;
    }
    if (ttl && now - at >= ttl) {
      pruned = true;
      continue;
    }
    const { dispatchId, clientKey, terminalHandle, runId, taskId, status, releasedAt } = row;
    const tombstone = { dispatchId, clientKey, terminalHandle, runId, taskId, status, releasedAt };
    if (Object.keys(row).some(k => !Object.hasOwn(tombstone, k))) changed = true;
    kept.push(tombstone);
  }
  return { kept, changed, pruned };
}

/**
 * @param {{
 *   update: (mutate: (existing: { ok: boolean, payload?: any }) => any) => Promise<object>,
 *   merge: typeof import('./state-ownership.mjs').mergeOwnershipBindings,
 *   reconcile: (dispatchId: string, durableRow: object|null) => void,
 *   signerAvailable: () => boolean,
 *   read: () => Promise<object>,
 *   retentionDays?: string,
 *   warn?: (msg: string) => void,
 *   now?: () => string,
 * }} deps
 */
export function createOwnershipPersister(deps) {
  const warn = deps.warn || ((m) => console.error(m));
  const now = deps.now || (() => new Date().toISOString());
  const ttl = retentionMs(deps.retentionDays);
  if (!ttl && deps.retentionDays != null && !/^0+$/.test(deps.retentionDays)) {
    warn('WARN: invalid ORCA_BRIDGE_TOMBSTONE_DAYS; expiry disabled');
  }
  // Keep each original observation through retries, even across overlapping writes.
  const observed = new WeakMap();
  async function generation() {
    if (!deps.signerAvailable()) return 0;
    const current = await deps.read();
    return current.ok ? current.payload?.pruneGeneration ?? 0 : 0;
  }
  /** @type {Map<string, object>} */
  const pending = new Map();

  // A peer may have released or pruned a binding since we hydrated it.
  async function canRelease(local) {
    if (!deps.signerAvailable()) return true;
    const state = await deps.read();
    if (!state.ok && state.reason !== SIGNED_STORE_MISSING) return false;
    const rows = Array.isArray(state.payload) ? state.payload : state.payload?.bindings ?? [];
    const id = local.dispatchId;
    if (local.terminalHandle && rows.some(b => b.dispatchId !== id &&
        b.status !== 'released' && b.terminalHandle === local.terminalHandle)) return false;
    const row = rows.find(b => b.dispatchId === id);
    if (!row) return observed.get(pending.get(id)) === (state.payload?.pruneGeneration ?? 0);
    return row.status !== 'released' && OWNERSHIP_IDENTITY_FIELDS.every(
      k => (row[k] ?? null) === (local[k] ?? null),
    );
  }

  /**
   * @param {object[]} changedRows
   * @param {number} generation observed before a new ownership claim
   * @returns {Promise<{ ok: boolean, reason?: string, error?: string, conflicts: string[], durable: string[] }>}
   */
  async function persist(changedRows, generation = 0) {
    for (const row of changedRows || []) {
      if (!row?.dispatchId) continue;
      const id = String(row.dispatchId);
      const queued = { ...row };
      observed.set(queued, observed.get(pending.get(id)) ?? generation);
      pending.set(id, queued);
    }
    const rows = [...pending.values()];
    if (!rows.length) return { ok: true, conflicts: [], durable: [] };
    if (!deps.signerAvailable()) {
      warn('WARN: cannot persist dispatch ownership: store signer unavailable');
      return { ok: false, reason: 'signer-unavailable', conflicts: [], durable: [] };
    }
    const submitted = new Map(rows.map((r) => [String(r.dispatchId), r]));
    const retire = (id) => {
      if (pending.get(id) === submitted.get(id)) pending.delete(id);
    };
    let merge = null;
    let res;
    try {
      res = await deps.update((existing) => {
        // Only called for a verified or absent store.
        const raw = existing.ok ? existing.payload : null;
        const data = Array.isArray(raw) ? { bindings: raw } : raw ?? {};
        const epoch = data.pruneGeneration ?? 0;
        if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch === Number.MAX_SAFE_INTEGER) {
          throw new Error('invalid ownership prune generation');
        }
        // The merge indexes rows by ID. Never let it collapse ambiguous history.
        if (raw != null && (!Array.isArray(data.bindings) ||
            data.bindings.some(b => !b?.dispatchId || !b.clientKey) ||
            new Set(data.bindings.map(b => String(b.dispatchId))).size !== data.bindings.length)) {
          throw new Error('ambiguous ownership bindings');
        }
        merge = deps.merge(data, rows, row => observed.get(row) === epoch);
        const updatedAt = now();
        const { kept, changed, pruned } = compact(merge.bindings, Date.parse(updatedAt), ttl);
        if (!merge.added.length && !merge.updated.length && !changed && !pruned) return undefined;
        return { version: 1, ...data, updatedAt, bindings: kept,
          ...(pruned ? { pruneGeneration: epoch + 1 } : {}) };
      });
    } catch (e) {
      res = { ok: false, reason: 'error', error: e?.message || String(e) };
    }
    // A conflict was verified against the durable store when the merge ran,
    // whether or not writing the other rows then succeeded.
    const conflicts = merge ? merge.conflicts : [];
    for (const id of conflicts) {
      retire(id);
      deps.reconcile(id, merge.conflictRows[id]);
    }
    if (conflicts.length) {
      warn(
        `WARN: dispatch ownership not persisted for ${conflicts.join(', ')}: ` +
          'binding conflict, prior release or concurrent prune',
      );
    }
    if (!res?.ok) {
      warn(
        `WARN: cannot persist dispatch ownership (${res?.reason}${res?.error ? `: ${res.error}` : ''})` +
          (res?.untouched ? '; store left untouched' : '') +
          `; ${pending.size} row(s) kept for retry`,
      );
      return { ...res, ok: false, conflicts, durable: [] };
    }
    const durable = merge ? [...merge.added, ...merge.updated, ...merge.unchanged] : [];
    for (const id of durable) retire(id);
    if (res.write && res.write.chownError) {
      warn(
        `WARN: ownership store owner not restored (${res.write.chownError}); ` +
          'chown it back to the service user or release-after-restart will fail closed',
      );
    }
    return { ...res, conflicts, durable };
  }

  return { persist, pending, generation, canRelease };
}
