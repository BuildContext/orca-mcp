/**
 * action=release ownership + effect orchestration (NAS-248 / NAS-202).
 *
 * Invariant: no runJson / CLI effect of any kind runs until ownership of the
 * supplied dispatch id AND/OR terminal handle has been judged owned.
 * requireOwnedDispatch / requireOwnedHandle are the only gates; they reuse
 * resolveDispatchOwnership / resolveTerminalHandleOwnership (no third extractor).
 */

import {
  requireOwnedDispatch,
  requireOwnedHandle,
} from './state-ownership.mjs';

/**
 * Fail-closed preflight. Call before any effect (lookup, worker-release, close).
 *
 * @param {{ dispatchId?: string|null, handle?: string|null }} ids
 * @param {string} clientKey
 * @param {object} ownershipDeps
 * @returns {{
 *   ok: true,
 *   dispatchId: string|null,
 *   handle: string|null,
 * } | {
 *   ok: false,
 *   kind: 'dispatch'|'handle'|'missing',
 *   dispatchId: string|null,
 *   handle: string|null,
 *   ownership: object|null,
 * }}
 */
export function preflightReleaseOwnership(ids, clientKey, ownershipDeps = {}) {
  const dispatchId =
    ids?.dispatchId == null || ids.dispatchId === ''
      ? null
      : String(ids.dispatchId).trim() || null;
  const handle =
    ids?.handle == null || ids.handle === ''
      ? null
      : String(ids.handle).trim() || null;

  if (!dispatchId && !handle) {
    return {
      ok: false,
      kind: 'missing',
      dispatchId: null,
      handle: null,
      ownership: null,
    };
  }

  if (dispatchId) {
    const gate = requireOwnedDispatch(dispatchId, clientKey, ownershipDeps);
    if (!gate.ok) {
      return {
        ok: false,
        kind: 'dispatch',
        dispatchId,
        handle,
        ownership: gate.ownership,
      };
    }
  }

  if (handle) {
    const gate = requireOwnedHandle(handle, clientKey, ownershipDeps);
    if (!gate.ok) {
      return {
        ok: false,
        kind: 'handle',
        dispatchId,
        handle,
        ownership: gate.ownership,
      };
    }
  }

  return { ok: true, dispatchId, handle };
}

/**
 * Build the standard ownership_denied envelope for action=release.
 * @param {ReturnType<typeof preflightReleaseOwnership>} pre
 */
export function releaseOwnershipDenial(pre) {
  if (!pre || pre.ok) {
    throw new Error('releaseOwnershipDenial expects a failed preflight');
  }
  if (pre.kind === 'missing') {
    return {
      ok: false,
      mode: 'ownership_denied',
      error: 'handle_not_owned',
      code: 'handle_not_owned',
      ownership_kind: 'missing',
      dispatch_id: null,
      terminal_handle: null,
      ownership_status: 'unknown',
      reason: 'missing_dispatch_and_handle',
      owned_handles: [],
      owned_dispatches: [],
      detail:
        'Blocked: release requires a dispatch id or terminal handle this client owns.',
      next: {
        action: 'release_owned_handle',
        detail:
          "Pass dispatchId / terminalHandle from this client's action=dispatch response.",
      },
    };
  }

  const own = pre.ownership || {};
  const statusLabel = own.status === 'not-owned' ? 'not-owned' : 'unknown';
  const isDispatch = pre.kind === 'dispatch';
  const ownedHandles = own.owned_handles || own.ownedHandles || [];
  const ownedDispatches = own.owned_dispatches || own.ownedDispatches || [];

  if (isDispatch) {
    const idLabel = pre.dispatchId || '(missing)';
    return {
      ok: false,
      mode: 'ownership_denied',
      error: 'handle_not_owned',
      code: 'handle_not_owned',
      ownership_kind: 'dispatch',
      dispatch_id: pre.dispatchId,
      terminal_handle: pre.handle,
      ownership_status: statusLabel,
      reason: own.reason || undefined,
      owned_handles: ownedHandles,
      owned_dispatches: ownedDispatches,
      detail:
        `Blocked: dispatch id "${idLabel}" is ${statusLabel} for this client.` +
        ` Owned dispatches: ${ownedDispatches.join(', ') || '(none)'}.` +
        (own.reason ? ` reason=${own.reason}.` : '') +
        ` Release only tears down dispatches this client owns.`,
      next: {
        action: 'release_owned_dispatch',
        detail:
          "Pass dispatchId from this client's action=dispatch response. " +
          'Foreign and unknown dispatch ids are refused before any worker-release/close.',
      },
    };
  }

  const handleLabel = pre.handle || '(missing)';
  return {
    ok: false,
    mode: 'ownership_denied',
    error: 'handle_not_owned',
    code: 'handle_not_owned',
    ownership_kind: 'handle',
    dispatch_id: pre.dispatchId,
    terminal_handle: pre.handle,
    ownership_status: statusLabel,
    reason: own.reason || undefined,
    owned_handles: ownedHandles,
    owned_dispatches: ownedDispatches,
    detail:
      `Blocked: terminal handle "${handleLabel}" is ${statusLabel} for this client.` +
      ` Owned handles: ${ownedHandles.join(', ') || '(none)'}.` +
      (own.reason ? ` reason=${own.reason}.` : '') +
      ` Release only closes handles this client owns (dispatch worker or pin).`,
    next: {
      action: 'release_owned_handle',
      detail:
        "Pass terminal_handle from this client's action=dispatch response. " +
        'Foreign handles and unknown handles (e.g. after bridge restart wiped workerHandles) are refused.',
    },
  };
}

/**
 * Gate a handle discovered after ownership-cleared lookup, before terminal close.
 * @param {string} handle
 * @param {string|null} dispatchId
 * @param {string} clientKey
 * @param {object} ownershipDeps
 */
export function preflightCloseHandle(handle, dispatchId, clientKey, ownershipDeps) {
  const gate = requireOwnedHandle(handle, clientKey, ownershipDeps);
  if (gate.ok) return { ok: true, handle, dispatchId: dispatchId || null };
  return {
    ok: false,
    kind: 'handle',
    dispatchId: dispatchId || null,
    handle,
    ownership: gate.ownership,
  };
}

/**
 * This dispatch's worker capability is revoked only when it was provisioned.
 * Unknown (missing row/flags) fail-closed to purge so isolation-ON is not weakened.
 * Isolation explicitly off and not minted → skip (NAS-271).
 *
 * @param {object|null|undefined} row
 * @returns {boolean}
 */
export function shouldPurgeWorkerCreds(row) {
  if (!row) return true;
  if (row.workerCapabilityMinted === true || row.workerIsolation === true) return true;
  if (row.workerIsolation === false) return false;
  return true;
}

/**
 * What release must revoke (design §10), decided before any effect.
 *  - { kind: 'launch', gen, launchId }: revoke this launch first
 *  - { kind: 'skip', outcome }: nothing to revoke (unprovisioned, or no v3 capability)
 *  - { kind: 'unknown' }: handle-only with neither dispatch row nor provisional launch
 *
 * A row without launchGen never received a protocol-3 capability: the bridge
 * mints only after a durable bind that carries it, older capability files were
 * deleted at cutover, and v1 tokens are rejected by the relay.
 */
export function releaseRevokePlan(row, provisional) {
  // A recorded v3 launch is always revoked, whatever the flags say.
  if (row && row.launchGen && row.launchId) {
    return { kind: 'launch', gen: String(row.launchGen), launchId: String(row.launchId) };
  }
  if (row && row.workerIsolation === false && row.workerCapabilityMinted !== true) {
    return { kind: 'skip', outcome: 'not_provisioned' };
  }
  if (!row && provisional && provisional.gen && provisional.launchId) {
    return { kind: 'launch', gen: String(provisional.gen), launchId: String(provisional.launchId) };
  }
  if (row) return { kind: 'skip', outcome: 'no_v3_capability' };
  return { kind: 'unknown' };
}

function registryRows(ownershipDeps) {
  const reg = ownershipDeps?.dispatchRegistry;
  const list = reg && typeof reg.list === 'function' ? reg.list() : [];
  return Array.isArray(list) ? list.filter((r) => r && typeof r === 'object') : [];
}

/**
 * A dispatch and a terminal handle passed together must name the SAME worker.
 * Ownership of each alone is not enough: a coordinator that owns workers A
 * and B could otherwise release dispatch A while closing B's tab.
 *
 * @returns {{ ok: true, boundHandle: string|null } | { ok: false, reason: string, boundHandle?: string|null, boundDispatch?: string|null }}
 */
export function checkDispatchHandlePair(dispatchId, handle, ownershipDeps) {
  const rows = registryRows(ownershipDeps);
  const row = dispatchId ? rows.find((r) => String(r.dispatchId) === String(dispatchId)) : null;
  const boundHandle = row?.terminalHandle ? String(row.terminalHandle) : null;
  if (!dispatchId || !handle) return { ok: true, boundHandle };
  if (boundHandle && boundHandle !== String(handle)) {
    return { ok: false, reason: 'handle_bound_to_other_terminal', boundHandle };
  }
  const other = rows.find(
    (r) => r.terminalHandle && String(r.terminalHandle) === String(handle) && String(r.dispatchId) !== String(dispatchId),
  );
  if (other) return { ok: false, reason: 'handle_bound_to_other_dispatch', boundHandle, boundDispatch: String(other.dispatchId) };
  return { ok: true, boundHandle };
}

/** The dispatch bound to `handle` in the registry (for a handle-only release). */
export function dispatchIdForHandle(handle, ownershipDeps) {
  if (!handle) return null;
  const hits = registryRows(ownershipDeps).filter((r) => r.dispatchId && String(r.terminalHandle || '') === String(handle));
  return hits.length === 1 ? String(hits[0].dispatchId) : null;
}

function dispatchHandleMismatch(dispatchId, handle, pair) {
  return {
    ok: false,
    mode: 'ownership_denied',
    error: 'dispatch_handle_mismatch',
    code: 'dispatch_handle_mismatch',
    dispatch_id: dispatchId,
    terminal_handle: handle,
    bound_terminal_handle: pair.boundHandle || null,
    bound_dispatch_id: pair.boundDispatch || null,
    reason: pair.reason,
    detail:
      (pair.reason === 'pair_unproven'
        ? `Blocked: nothing links terminal handle "${handle}" to dispatch "${dispatchId}" ` +
          '(no recorded binding, and Orca did not confirm it)'
        : `Blocked: terminal handle "${handle}" is not the worker of dispatch "${dispatchId}"`) +
      (pair.boundHandle ? ` (that dispatch runs in ${pair.boundHandle})` : '') +
      (pair.boundDispatch ? ` (that handle belongs to dispatch ${pair.boundDispatch})` : '') +
      '. Nothing was released or closed.',
    next: {
      action: 'release_matching_pair',
      detail: 'Pass the dispatchId and terminal_handle from the SAME dispatch response, or only the dispatchId.',
    },
  };
}

/** The worker terminal Orca reports for a dispatch, or null. */
async function liveWorkerHandle(dispatchId, taskId, { runJson, envOk, pick }) {
  for (const argv of [
    ['orchestration', 'dispatch-show', '--task', String(taskId || ''), '--json'],
    ['orchestration', 'worker-show', '--dispatch', dispatchId, '--json'],
  ]) {
    if (argv.includes('--task') && !taskId) continue;
    const show = await runJson(argv, { timeoutMs: 30_000 });
    if (!envOk(show)) continue;
    const r = show.envelope?.result || {};
    if (argv[1] === 'dispatch-show') {
      // Looked up by task: only proof if it names THIS dispatch (a stale or
      // wrong task hint must not vouch for another worker's tab).
      const shown = pick(r.dispatch, 'id', 'dispatchId', 'dispatch_id') || pick(r, 'dispatchId', 'dispatch_id');
      if (!shown || String(shown) !== String(dispatchId)) continue;
    }
    const h =
      pick(r.dispatch, 'assignee_handle') ||
      pick(r.worker, 'agent_terminal_handle', 'agentTerminalHandle') ||
      pick(r, 'assignee_handle', 'handle') ||
      '';
    if (h) return String(h);
  }
  return null;
}

const BINDING_FIELDS = ['clientKey', 'terminalHandle', 'runId', 'taskId', 'launchId', 'launchGen'];
/** Launch identity: any change, appearance or disappearance included, is a different launch. */
const LAUNCH_FIELDS = ['launchId', 'launchGen'];

/** The identity a release was authorized against. */
function bindingSnapshot(row) {
  if (!row) return null;
  return Object.fromEntries(BINDING_FIELDS.map((f) => [f, row[f] != null && row[f] !== '' ? String(row[f]) : null]));
}

/**
 * True when the row now names a different worker than the one authorized:
 * a populated field changed, or a handle that was empty at the start is now
 * filled with something other than the handle this release proved.
 */
function bindingChanged(before, row, provenHandle = null) {
  if (!before) return Boolean(row); // a row appeared for an unrecorded dispatch
  const now = bindingSnapshot(row);
  if (!now) return true; // the row went away
  if (before.terminalHandle === null && now.terminalHandle !== null
    && now.terminalHandle !== (provenHandle ? String(provenHandle) : null)) {
    return true;
  }
  if (LAUNCH_FIELDS.some((f) => now[f] !== before[f])) return true;
  return BINDING_FIELDS.some((f) => before[f] !== null && now[f] !== before[f]);
}

function bindingChangedResult(recordId, handle, extra = {}) {
  return {
    ok: false,
    mode: 'binding_changed',
    error: 'binding_changed',
    code: 'binding_changed',
    dispatch_id: recordId,
    terminal_handle: handle || null,
    detail:
      `The ownership record of dispatch "${recordId}" changed while it was being released ` +
      '(another bridge process recorded a different binding). It is NOT marked released here.',
    next: {
      action: 'inspect_then_release',
      detail: 'Check the dispatch with worker-list / health, then release it again with its current dispatchId and terminalHandle.',
    },
    ...extra,
  };
}

function lookupDispatchRow(ownershipDeps, dispatchId) {
  if (!dispatchId) return null;
  const reg = ownershipDeps?.dispatchRegistry;
  if (!reg) return null;
  if (typeof reg.get === 'function') {
    const got = reg.get(dispatchId);
    if (got) return got;
  }
  const list = typeof reg.list === 'function' ? reg.list() : [];
  return (Array.isArray(list) ? list : []).find((r) => r && r.dispatchId === dispatchId) || null;
}

/**
 * Full release orchestration with injected effects — testable without the server.
 *
 * Ordering invariant (enforced):
 *   1. preflightReleaseOwnership
 *   2. optional handle lookup (runJson) — only after dispatch ownership
 *   3. optional worker-release (runJson)
 *   4. coordinator refuse
 *   5. preflightCloseHandle (if closing)
 *   6. terminal close (runJson)
 *
 * @param {object} args
 * @param {string} [args.dispatch_id]
 * @param {string} [args.terminal_handle]
 * @param {string} [args.handle]
 * @param {string} [args.task_id]
 * @param {object} ctx
 * @param {string} ctx.clientKey
 * @param {object} ctx.ownershipDeps
 * @param {(argv: string[], opts?: object) => Promise<object>} ctx.runJson
 * @param {(env: object) => boolean} ctx.envOk
 * @param {(obj: object, ...keys: string[]) => string} ctx.pick
 * @param {(handle: string, set: Set<string>) => boolean} ctx.releaseRefusesCoordinator
 * @param {Set<string>} ctx.coordinatorHandles
 * @param {(id: string, row: object) => void} [ctx.upsertDispatch]
 * @param {boolean} [ctx.isolationEnabled] this bridge runs with worker isolation
 * @param {(l: {gen: string, launchId: string}) => Promise<object>} [ctx.revokeLaunch]
 * @param {(handle: string) => ({gen: string, launchId: string}|null)} [ctx.provisionalLaunchFor]
 */
export async function executeReleaseWorker(args = {}, ctx) {
  const dispatchId = String(args.dispatch_id || '').trim();
  const handleHint = String(args.terminal_handle || args.handle || '').trim();
  if (!dispatchId && !handleHint) {
    throw new Error('dispatch_id (or terminal handle) is required');
  }

  const {
    clientKey,
    ownershipDeps,
    runJson,
    envOk,
    pick,
    releaseRefusesCoordinator,
    coordinatorHandles,
    upsertDispatch,
  } = ctx;

  // --- GATE FIRST. Zero effects above this line. ---
  const pre = preflightReleaseOwnership(
    { dispatchId: dispatchId || null, handle: handleHint || null },
    clientKey,
    ownershipDeps,
  );
  if (!pre.ok) {
    return releaseOwnershipDenial(pre);
  }
  // Both ids given: they must be the same worker, before any effect.
  const pair = checkDispatchHandlePair(dispatchId || null, handleHint || null, ownershipDeps);
  if (!pair.ok) return dispatchHandleMismatch(dispatchId, handleHint, pair);

  // Handle-only release: persist it against the dispatch bound to that tab.
  const recordId = dispatchId || dispatchIdForHandle(handleHint, ownershipDeps);
  // The identity authorized above, taken before anything is awaited, and
  // checked again before every effect: the row acted on must still be this one.
  const authorized = bindingSnapshot(lookupDispatchRow(ownershipDeps, recordId));
  const stillAuthorized = (provenHandle) =>
    !recordId || !bindingChanged(authorized, lookupDispatchRow(ownershipDeps, recordId), provenHandle);

  // A legacy isolated row (no protocol-3 launch identity): its dispatch id is
  // ambiguous (Orca may have reused it for a later launch), so it is used for
  // nothing but the ownership lookup: no native release by id and no handle
  // discovery through it (design §10). Only the row's recorded tab is closed.
  const earlyRow = lookupDispatchRow(ownershipDeps, recordId);
  // A row is treated as isolated when it says so, or when its flag is missing
  // on a bridge that runs with isolation (only then can a v3 launch reuse D).
  const rowIsolated = (r) => Boolean(r && (r.workerIsolation === true ||
    (ctx.isolationEnabled === true && r.workerIsolation !== false)));
  const legacyIsolatedRow = Boolean(earlyRow && !earlyRow.launchGen && rowIsolated(earlyRow));
  // D may be used to reach Orca (native release, handle discovery, pair
  // proof) only with positive provenance that it names this worker alone: a
  // row explicitly not isolated, or a v3 launch whose install committed (the
  // helper bound D to it). Anything else is "ambiguous D": only the row's
  // recorded tab is closed (design §10).
  // A row carrying a v3 tuple needs commit evidence, whatever its flags say.
  const provenD = Boolean(earlyRow && !legacyIsolatedRow && (
    (earlyRow.launchGen || earlyRow.launchId)
      ? (earlyRow.launchGen && earlyRow.launchId && earlyRow.workerCapabilityMinted === true)
      : earlyRow.workerIsolation === false));
  const ambiguousD = Boolean(recordId) && !provenD;
  if (ambiguousD && dispatchId && handleHint && !pair.boundHandle) {
    return dispatchHandleMismatch(dispatchId, handleHint, { reason: 'pair_unproven', boundHandle: null });
  }

  // Both ids, but neither side records the link (a hydrated dispatch without
  // a handle, a handle without a dispatch row): only Orca can prove it.
  if (dispatchId && handleHint && !pair.boundHandle && provenD) {
    const live = await liveWorkerHandle(dispatchId, args.task_id, { runJson, envOk, pick });
    if (live !== handleHint) {
      return dispatchHandleMismatch(dispatchId, handleHint, {
        reason: live ? 'handle_bound_to_other_terminal' : 'pair_unproven',
        boundHandle: live || null,
      });
    }
  }

  // The dispatch's own bound terminal beats a live lookup.
  let handle = handleHint || pair.boundHandle || '';
  if (ambiguousD && earlyRow) handle = earlyRow.terminalHandle ? String(earlyRow.terminalHandle) : '';
  if (!handle && dispatchId && provenD) {
    handle = (await liveWorkerHandle(dispatchId, args.task_id, { runJson, envOk, pick })) || '';
    if (handle) {
      // A looked-up handle that belongs to another dispatch is not ours to close.
      const looked = checkDispatchHandlePair(dispatchId, handle, ownershipDeps);
      if (!looked.ok) return dispatchHandleMismatch(dispatchId, handle, looked);
    }
  }

  // Revoke first (design §10): before any teardown, so a lost receipt stops
  // the release and a retry repeats the whole thing.
  if (!stillAuthorized(handle)) return bindingChangedResult(recordId, handle);
  const row = lookupDispatchRow(ownershipDeps, recordId);
  const provisional = !row && handle && typeof ctx.provisionalLaunchFor === 'function'
    ? ctx.provisionalLaunchFor(handle)
    : null;
  const plan = releaseRevokePlan(row, provisional);
  const v3Launch = plan.kind === 'launch';
  // Strict teardown evidence for every isolated row, v3 or legacy (design §10).
  const strictTeardown = plan.kind === 'launch' || rowIsolated(row) || ambiguousD ||
    (plan.kind === 'unknown' && ctx.isolationEnabled === true);
  // Native release by D needs positive provenance that D names this worker:
  // a row explicitly not isolated, or a v3 launch whose install committed (so
  // the helper bound D to it; an install that lost conflict_dispatch never
  // sets workerCapabilityMinted). Anything else closes only the recorded tab.
  const nativeReleaseAllowed = Boolean(dispatchId && row && provenD);
  let credentialPurge = null;
  if (plan.kind === 'skip') {
    credentialPurge = { skipped: plan.outcome };
  } else if (plan.kind === 'launch') {
    credentialPurge = typeof ctx.revokeLaunch === 'function'
      ? await ctx.revokeLaunch({ gen: plan.gen, launchId: plan.launchId })
      : { ok: false, outcome: 'unknown', error: 'revoke unavailable' };
    if (!credentialPurge || credentialPurge.ok !== true) {
      return {
        ok: false,
        error: 'credential_purge_failed',
        mode: 'revoke-first',
        dispatch_id: dispatchId || recordId || null,
        terminal_handle: handle || null,
        credential_purge: credentialPurge,
        next: {
          action: 'retry_release',
          detail:
            'The worker capability could not be confirmed revoked, so nothing was torn down. ' +
            'Release again; revocation is idempotent.',
        },
      };
    }
    // Re-validated before the lifecycle write: never mark a replacement row.
    if (!stillAuthorized(handle)) {
      return bindingChangedResult(recordId, handle, { credential_purge: credentialPurge });
    }
    if (recordId && typeof upsertDispatch === 'function') {
      upsertDispatch(recordId, { lifecycle: 'release_pending' });
    }
  }

  let releaseRes = null;
  let releaseNote = null;
  if (dispatchId && !nativeReleaseAllowed) {
    releaseNote = legacyIsolatedRow
      ? 'worker-release skipped: a legacy isolated dispatch id is ambiguous — closing only the terminal recorded for it'
      : 'worker-release skipped: no proof that this dispatch id names only this worker — closing only its terminal';
  }
  if (dispatchId && nativeReleaseAllowed) {
    releaseRes = await runJson(
      ['orchestration', 'worker-release', '--dispatch', dispatchId, '--json'],
      { timeoutMs: 60_000 },
    );
    const releaseOk = envOk(releaseRes) || releaseRes?.ok === true;
    const releaseResult = releaseRes?.envelope?.result ?? null;
    const tookEffect = workerReleaseTookEffect(releaseResult, { strict: strictTeardown });
    if (releaseOk && !tookEffect && handle) {
      // Inject path: Orca owns no process for this dispatch ("retained",
      // "no_owned_resource"), so worker-release changed nothing and the
      // worker tab is still open. Fall through to the owner-checked close.
      releaseNote = 'worker-release: retained (Orca owns no process for this inject-path dispatch) — closing the worker terminal';
    } else if (releaseOk && !tookEffect) {
      // Orca released nothing and there is no tab to close: not a release.
      return {
        ok: false,
        mode: 'worker-release-retained',
        error: 'worker_retained_no_handle',
        dispatch_id: dispatchId,
        terminal_handle: null,
        result: releaseResult,
        credential_purge: credentialPurge,
        detail:
          'worker-release retained the worker (Orca owns no process for it) and no terminal handle is known, ' +
          'so nothing was closed. The dispatch is NOT marked released.',
        next: {
          action: 'release_with_worker_handle',
          detail: 'Release again with terminalHandle from the dispatch response.',
        },
      };
    } else if (releaseOk) {
      if (!stillAuthorized(handle)) {
        return bindingChangedResult(dispatchId, handle, { worker_release: releaseRes?.envelope || releaseRes || null });
      }
      if (typeof upsertDispatch === 'function') {
        // Status-only write. clientKey is authoritative at dispatch-time bind;
        // release must not re-claim or forge ownership (NAS-248 P0 #4).
        upsertDispatch(dispatchId, {
          status: 'released',
          mode: 'worker-release',
          terminalHandle: handle || null,
          // Every confirmed teardown advances the lifecycle (legacy rows too,
          // so an earlier release_pending never outlives the release).
          lifecycle: 'released',
        });
      }
      return {
        ok: true,
        mode: 'worker-release',
        dispatch_id: dispatchId,
        terminal_handle: handle || null,
        result: releaseRes.envelope?.result ?? releaseRes,
        credential_purge: credentialPurge,
        next: {
          action: 'ack_and_finish',
          detail:
            'worker-release ok (supervised worker-start path). Ack delivery if needed.',
        },
      };
    }
    if (!releaseOk) {
      const code =
        releaseRes?.envelope?.error?.code || releaseRes?.error?.code || '';
      releaseNote =
        code === 'dispatch_not_found'
          ? 'worker-release: dispatch_not_found (normal for inject-path after worker_done)'
          : `worker-release failed: ${code || 'unknown'} — falling back to terminal close`;
    }
  }

  if (!handle) {
    if (ambiguousD && recordId && typeof upsertDispatch === 'function') {
      // No safe selector exists: persist the manual-teardown disposition so
      // await reports cleanup as pending instead of a live worker.
      upsertDispatch(recordId, { lifecycle: 'release_pending', manualTeardown: true });
    }
    return {
      ok: false,
      mode: 'none',
      dispatch_id: dispatchId || null,
      worker_release: releaseRes?.envelope || releaseRes,
      credential_purge: credentialPurge,
      error:
        'no terminal handle to close; pass terminalHandle from dispatch response',
      note: releaseNote,
      next: ambiguousD
        ? {
            action: 'manual_teardown',
            detail:
              'This dispatch has no recorded worker terminal, and its dispatch id cannot safely ' +
              'locate one. Close the worker tab by hand; a retry cannot discover it.',
          }
        : {
            action: 'manual',
            detail:
              'Pass terminalHandle from dispatch.terminal_handle, then release again.',
          },
    };
  }

  if (releaseRefusesCoordinator(handle, coordinatorHandles)) {
    return {
      ok: false,
      mode: 'refused_coordinator_terminal',
      dispatch_id: dispatchId || null,
      terminal_handle: handle,
      error:
        'terminalHandle is a bridge coordinator sender — will not close (would fence the run). ' +
        'Pass the worker terminal_handle from the dispatch response, not the sender from health.',
      note: releaseNote,
      worker_release: releaseRes?.envelope || releaseRes || null,
      next: {
        action: 'release_with_worker_handle',
        detail:
          'Use terminal_handle from action=dispatch (worker tab). Coordinator tabs stay open for run-use/await/ack.',
      },
    };
  }

  // Handle may have been discovered post-gate via lookup — re-check before close.
  if (!handleHint || handle !== handleHint) {
    const closePre = preflightCloseHandle(
      handle,
      dispatchId || null,
      clientKey,
      ownershipDeps,
    );
    if (!closePre.ok) {
      const denial = releaseOwnershipDenial(closePre);
      denial.note = releaseNote;
      denial.worker_release = releaseRes?.envelope || releaseRes || null;
      return denial;
    }
  } else {
    // handleHint already cleared preflight; still re-assert before destructive close
    const closePre = preflightCloseHandle(
      handle,
      dispatchId || null,
      clientKey,
      ownershipDeps,
    );
    if (!closePre.ok) {
      const denial = releaseOwnershipDenial(closePre);
      denial.note = releaseNote;
      denial.worker_release = releaseRes?.envelope || releaseRes || null;
      return denial;
    }
  }

  if (!stillAuthorized(handle)) {
    return bindingChangedResult(recordId, handle, { note: releaseNote, worker_release: releaseRes?.envelope || releaseRes || null });
  }
  const closeRes = await runJson(
    ['terminal', 'close', '--terminal', handle, '--json'],
    { timeoutMs: 30_000 },
  );
  const closeCode = extractCloseCode(closeRes);
  const alreadyGone = isAlreadyGoneClose(closeCode, closeRes);
  const closed = Boolean(envOk(closeRes) || closeRes?.ok === true || alreadyGone);

  // A binding replaced while the close ran: revoke and record nothing for it.
  if (!stillAuthorized(handle)) {
    return bindingChangedResult(recordId, handle, { closed, note: releaseNote });
  }
  // The capability was revoked before teardown (above). Release never removes
  // the shared worker credential (only an operator purge does).
  if (plan.kind === 'unknown') {
    credentialPurge = { ok: false, reason: 'no_dispatch_or_launch' };
  }
  const purgeFailed = Boolean(credentialPurge && credentialPurge.ok === false);
  if (!stillAuthorized(handle)) {
    return bindingChangedResult(recordId, handle, {
      closed,
      credential_purge: credentialPurge,
      note: releaseNote,
    });
  }
  if (recordId && typeof upsertDispatch === 'function') {
    // Status-only — do not pass clientKey (not claimable from release either).
    upsertDispatch(recordId, {
      status: closed && !purgeFailed ? 'released' : 'release_failed',
      mode: 'terminal-close',
      terminalHandle: handle,
      // Legacy rows too: a failed release is persisted as release_pending, so
      // a restart never shows the worker as running and await says to retry.
      lifecycle: closed && (v3Launch || !purgeFailed) ? 'released' : 'release_pending',
    });
  }

  if (purgeFailed) {
    return {
      ok: false,
      error: 'credential_purge_failed',
      mode: 'terminal-close',
      expected_for_inject_path: true,
      already_gone: alreadyGone,
      close_code: closeCode || null,
      dispatch_id: dispatchId || recordId || null,
      terminal_handle: handle,
      note: releaseNote,
      worker_release: releaseRes?.envelope || releaseRes || null,
      result: closeRes.envelope?.result ?? closeRes,
      credential_purge: credentialPurge,
      next: {
        action: 'diagnose_credential_purge',
        detail:
          'A worker capability was provisioned for this dispatch; revoking it failed. ' +
          'Release is not clean — do not ignore credential_purge_failed.',
      },
    };
  }

  return {
    ok: closed,
    mode: 'terminal-close',
    ...(v3Launch ? { lifecycle: closed ? 'released' : 'release_pending' } : {}),
    expected_for_inject_path: true,
    already_gone: alreadyGone,
    close_code: closeCode || null,
    dispatch_id: dispatchId || recordId || null,
    terminal_handle: handle,
    note: releaseNote,
    worker_release: releaseRes?.envelope || releaseRes || null,
    result: closeRes.envelope?.result ?? closeRes,
    credential_purge: credentialPurge,
    next: !closed && (v3Launch || strictTeardown) ? {
      action: 'retry_release',
      detail:
        'The worker capability is revoked, but the worker terminal could not be confirmed closed. ' +
        'Release again: revocation is idempotent and the close is retried.',
    } : {
      action: 'ack_and_finish',
      detail:
        'Inject-path cleanup = terminal close --terminal <handle> --json (no --tab). ' +
        'tab_not_found / workspace_session_unavailable means the tab is already gone. ' +
        'Ack mailbox if needed, then report. Not a failure when mode=terminal-close and ok=true.',
    },
  };
}

/**
 * Whether a successful `orchestration worker-release` actually tore something
 * down. Orca answers an inject-path dispatch (no worker-start process) with
 * `{ state: "retained", reason: "no_owned_resource", processAction: "none" }`:
 * the call succeeded but nothing was released, so the tab must still be
 * closed. An unknown result shape counts as effective (previous behaviour)
 * unless `strict` is set (isolated rows, design §10): then only a recognized
 * released shape is evidence.
 *
 * @param {object|null|undefined} result envelope.result of worker-release
 * @param {{strict?: boolean}} [opts]
 */
export function workerReleaseTookEffect(result, { strict = false } = {}) {
  if (!result || typeof result !== 'object') return !strict;
  const state = String(result.state || '').toLowerCase();
  const reason = String(result.reason || '').toLowerCase();
  const action = String(result.processAction || result.process_action || '').toLowerCase();
  if (state === 'retained') return false;
  if (reason === 'no_owned_resource') return false;
  if (action === 'none' && state !== 'released') return false;
  // Strict (protocol-3 rows): only a recognized released shape is evidence.
  if (strict) return state === 'released' || action === 'terminated' || action === 'killed' || action === 'stopped';
  return true;
}

/**
 * Runtime / envelope error code for a terminal close attempt.
 * @param {object|null} closeRes
 */
export function extractCloseCode(closeRes) {
  const env = closeRes?.envelope || closeRes || {};
  const err = env.error || closeRes?.error || {};
  const code = err.code || err.name || (typeof err === 'string' ? err : '') || '';
  const message = String(err.message || env.message || closeRes?.message || '');
  return String(code || message || '').trim();
}

/**
 * uid 997 cannot kill a 994 pty group; the pty master can. A missing tab after
 * that close is success, not a leftover worker.
 */
export function isAlreadyGoneClose(code, closeRes) {
  const blob = `${code || ''} ${JSON.stringify(closeRes?.envelope || closeRes || {})}`;
  return /tab_not_found|workspace_session_unavailable/i.test(blob);
}
