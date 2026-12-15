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

/**
 * @param {{
 *   update: (mutate: (existing: { ok: boolean, payload?: any }) => any) => Promise<object>,
 *   merge: (durablePayload: any, rows: object[]) => { bindings: object[], added: string[], updated: string[], unchanged: string[], conflicts: string[], conflictRows: Record<string, object> },
 *   reconcile: (dispatchId: string, durableRow: object) => void,
 *   signerAvailable: () => boolean,
 *   warn?: (msg: string) => void,
 *   now?: () => string,
 * }} deps
 */
export function createOwnershipPersister(deps) {
  const warn = deps.warn || ((m) => console.error(m));
  const now = deps.now || (() => new Date().toISOString());
  /** @type {Map<string, object>} */
  const pending = new Map();
  /**
   * Binds their dispatch abandoned: a submission already in flight is
   * filtered again inside the store transaction, so it can never land after
   * the abandonment was decided.
   * @type {Map<string, (row: object) => boolean>}
   */
  const abandoned = new Map();
  const isAbandoned = (row) => {
    const pred = abandoned.get(String(row?.dispatchId));
    return Boolean(pred && pred(row));
  };

  /**
   * @param {object[]} changedRows
   * @returns {Promise<{ ok: boolean, reason?: string, error?: string, conflicts: string[], durable: string[] }>}
   */
  async function persist(changedRows) {
    for (const row of changedRows || []) {
      if (row?.dispatchId) pending.set(String(row.dispatchId), { ...row });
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
        const live = rows.filter((r) => !isAbandoned(r));
        for (const r of rows) if (isAbandoned(r)) retire(String(r.dispatchId));
        merge = deps.merge(existing.ok ? existing.payload : null, live);
        if (!merge.added.length && !merge.updated.length) return undefined; // nothing new to write
        return { version: 1, updatedAt: now(), bindings: merge.bindings };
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
          'the durable store binds that dispatch to a different owner or terminal; ' +
          'this process now follows the durable binding',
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
    // The merged durable row per id, as the signed-store transaction accepted it:
    // callers confirm exact identity and lifecycle from this, not from `durable`.
    const merged = {};
    if (merge) {
      const ids = new Set(durable);
      for (const row of merge.bindings) {
        if (row && ids.has(String(row.dispatchId))) merged[String(row.dispatchId)] = { ...row };
      }
    }
    if (res.write && res.write.chownError) {
      warn(
        `WARN: ownership store owner not restored (${res.write.chownError}); ` +
          'chown it back to the service user or release-after-restart will fail closed',
      );
    }
    return { ...res, conflicts, durable, merged };
  }

  /** Drop a queued row that must never be written (a bind its dispatch abandoned). */
  function forget(dispatchId, predicate = () => true) {
    const id = String(dispatchId);
    const row = pending.get(id);
    if (row && predicate(row)) pending.delete(id);
    abandoned.set(id, predicate);
    if (abandoned.size > 1000) abandoned.delete(abandoned.keys().next().value);
  }

  /**
   * Conditional write: update the durable row of the dispatch only when one
   * exists and `matches(existing)` holds, decided inside the store transaction.
   * Never creates a row and never queues for retry.
   * @returns {Promise<{ ok: boolean, reason?: string, row?: object }>}
   */
  async function updateExisting(row, matches, dispatchId = null) {
    if (!deps.signerAvailable()) return { ok: false, reason: 'signer-unavailable' };
    // `row` may be a function of the current durable row (built inside the transaction).
    const id = String(dispatchId ?? row.dispatchId);
    let outcome = { ok: false, reason: 'not_present' };
    let res;
    try {
      res = await deps.update((existing) => {
        if (!existing.ok) return undefined;
        const bindings = Array.isArray(existing.payload?.bindings) ? existing.payload.bindings : [];
        const cur = bindings.find((b) => b && String(b.dispatchId) === id);
        if (!cur || !matches(cur)) return undefined;
        const next = typeof row === 'function' ? row({ ...cur }) : row;
        const merge = deps.merge(existing.payload, [{ ...next, dispatchId: id }]);
        if (merge.conflicts.length) {
          outcome = { ok: false, reason: 'conflict' };
          return undefined;
        }
        const written = merge.bindings.find((b) => b && String(b.dispatchId) === id);
        outcome = { ok: true, row: written ? { ...written } : null };
        return { version: 1, updatedAt: now(), bindings: merge.bindings };
      });
    } catch (e) {
      return { ok: false, reason: 'error', error: e?.message || String(e) };
    }
    if (!res?.ok) return { ok: false, reason: res?.reason || 'write_failed', error: res?.error };
    return outcome;
  }

  return { persist, pending, forget, updateExisting };
}
