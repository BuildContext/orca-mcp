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
        merge = deps.merge(existing.ok ? existing.payload : null, rows);
        if (!merge.added.length && !merge.updated.length) return undefined; // nothing new to write
        return { version: 1, updatedAt: now(), bindings: merge.bindings,
          ...(existing.payload?.launchRequests ? { launchRequests: existing.payload.launchRequests } : {}) };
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
    if (res.write && res.write.chownError) {
      warn(
        `WARN: ownership store owner not restored (${res.write.chownError}); ` +
          'chown it back to the service user or release-after-restart will fail closed',
      );
    }
    return { ...res, conflicts, durable };
  }

  return { persist, pending };
}
