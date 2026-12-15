/**
 * Bridge side of the protocol-3 seed helper (docs/design/seed-helper.md §§4–6, 10).
 *
 * Every helper conversation is: publish one request (no-replace), run `seed`,
 * read the receipt for exactly that request. A non-zero `seed` exit is never a
 * decision; only a receipt (or a confirmed generation change) is.
 */
import fs from 'node:fs';
import {
  RUN_ROOT,
  PROTOCOL,
  isHex32,
  isSafeCapId,
  newRequestId,
  writeRequest,
  readOutcome,
  readCurrentGeneration,
  readLaunchState,
  launchAdmitted,
  launchOutcomeAfterRevoke,
  REVOKED_OUTCOMES,
  validLaunchState,
  buildWorkerCapRecord,
} from './worker-cap-file.mjs';
import { launchView } from './launch-lifecycle.mjs';

export const DEFAULT_OUTCOME_DEADLINE_MS = 60_000;

/**
 * @param {{
 *   runSeed: () => Promise<unknown>,
 *   root?: string,
 *   fsImpl?: typeof fs,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   pollMs?: number,
 * }} deps
 */
export function createIsolatedLauncher(deps) {
  const root = deps.root || RUN_ROOT;
  const fsImpl = deps.fsImpl || fs;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());
  const pollMs = deps.pollMs ?? 500;
  const opts = { root, fsImpl };

  /** Publish `body` and wait for its outcome. Returns { outcome, receipt?, seedErrors }. */
  async function submit(body, { deadlineMs = DEFAULT_OUTCOME_DEADLINE_MS } = {}) {
    const requestId = newRequestId(body.kind);
    const req = { v: PROTOCOL, requestId, ...body };
    let sent;
    try {
      sent = writeRequest(req, opts);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      // /run/orca-mcp was reset (reboot, tmpfiles): the helper recreates the
      // layout (a lost current.json also ends every pinned generation, which
      // the receipt then reports). Retry the publication once.
      try {
        await deps.runSeed();
      } catch { /* the retry below decides */ }
      sent = writeRequest(req, opts);
    }
    const target = { requestId, digest: sent.digest, gen: body.gen, launchId: body.launchId };
    const until = now() + deadlineMs;
    const seedErrors = [];
    for (;;) {
      try {
        await deps.runSeed();
      } catch (e) {
        seedErrors.push(String(e?.code ?? e?.message ?? e));
      }
      const r = readOutcome(target, opts);
      if (r.outcome !== 'pending') return { ...r, requestId, seedErrors };
      if (now() >= until) return { outcome: 'unknown', requestId, seedErrors };
      await sleep(pollMs);
    }
  }

  /** Current helper generation, or null (not initialized / unreadable). */
  function currentGeneration() {
    try {
      return readCurrentGeneration(opts);
    } catch {
      return null;
    }
  }

  /**
   * Install the capability of launch (G, L) (design §5 steps 5–6).
   * @returns {Promise<{ ok: boolean, outcome: string, requestId?: string, receipt?: object, detail?: string }>}
   */
  async function install({ gen, launchId, dispatchId, taskId, capability, bridgeOrigin, orchHelper, terminalHandle, deadlineMs }) {
    if (!isHex32(gen) || !isHex32(launchId) || !isSafeCapId(dispatchId) || !isSafeCapId(taskId)) {
      return { ok: false, outcome: 'invalid', detail: 'invalid launch identity' };
    }
    const record = buildWorkerCapRecord({
      capability, dispatchId, taskId, launchId, gen, bridgeOrigin, orchHelper, terminalHandle,
    });
    let r;
    try {
      r = await submit({ kind: 'install', gen, launchId, dispatchId, taskId, record }, { deadlineMs });
    } catch (e) {
      return { ok: false, outcome: 'request_failed', detail: String(e?.message || e) };
    }
    return { ok: r.outcome === 'committed', outcome: r.outcome, requestId: r.requestId, receipt: r.receipt, seedErrors: r.seedErrors };
  }

  /**
   * Revoke launch (G, L) (design §§5 stop, 10). Idempotent.
   * @returns {Promise<{ ok: boolean, outcome: string, cleanup?: string, launch_outcome: string, requestId?: string }>}
   */
  async function revoke({ gen, launchId, sawCommitted = false, deadlineMs }) {
    if (!isHex32(gen) || !isHex32(launchId)) {
      return { ok: false, outcome: 'invalid', launch_outcome: 'unknown' };
    }
    let r;
    try {
      r = await submit({ kind: 'revoke', gen, launchId }, { deadlineMs });
    } catch (e) {
      return { ok: false, outcome: 'request_failed', detail: String(e?.message || e), launch_outcome: sawCommitted ? 'possibly_started' : 'unknown' };
    }
    let state = null;
    if (r.outcome === 'revoked') {
      // Absent, unreadable and contradictory are different: only a record
      // that is truly absent may fall back to the receipt, and any conflict
      // between the two never certifies that the worker did not start.
      let read;
      try {
        read = readLaunchState(gen, launchId, opts);
      } catch {
        read = undefined; // present but unreadable
      }
      const fromReceipt = r.receipt && r.receipt.launchState === 'revoked' && typeof r.receipt.wasCommitted === 'boolean'
        ? { state: 'revoked', wasCommitted: r.receipt.wasCommitted }
        : null;
      if (read === null) {
        state = fromReceipt;
      } else if (read !== undefined && validLaunchState(read, gen, launchId)) {
        state = read;
        if (fromReceipt && fromReceipt.wasCommitted !== read.wasCommitted) state = { state: 'revoked', wasCommitted: true };
      } else {
        state = { state: 'revoked', wasCommitted: true }; // unreadable or invalid: assume it may have run
      }
    }
    return {
      ok: REVOKED_OUTCOMES.has(r.outcome),
      outcome: r.outcome,
      cleanup: r.receipt?.cleanup ?? null,
      launch_outcome: launchOutcomeAfterRevoke(r.outcome, state, sawCommitted),
      requestId: r.requestId,
      seedErrors: r.seedErrors,
    };
  }

  /** Injection gate (design §5 step 7). */
  function admitted(gen, launchId) {
    return launchAdmitted(gen, launchId, opts);
  }

  /** Launch view of an ownership row (design §5 "Launch view"). */
  function view(row) {
    if (!row || !row.launchGen || !row.launchId) return launchView(row, null);
    const cur = currentGeneration();
    if (!cur) return launchView(row, { currentGen: null, state: null });
    let state = null;
    if (cur.gen === String(row.launchGen)) {
      try {
        const g = String(row.launchGen);
        const l = String(row.launchId);
        const st = readLaunchState(g, l, opts);
        // Present but invalid is unknown, never absent or terminal.
        state = !st ? 'none' : (validLaunchState(st, g, l) ? st.state : null);
      } catch {
        state = null;
      }
    }
    return launchView(row, { currentGen: cur.gen, state });
  }

  return { submit, install, revoke, admitted, view, currentGeneration };
}
