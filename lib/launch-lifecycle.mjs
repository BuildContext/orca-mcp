/**
 * Lifecycle of an isolated (protocol 3) dispatch, persisted with its ownership
 * binding and kept separate from `status` (which mailbox handling overwrites
 * with message types). It only moves forward (design §5):
 *   provisioning → running → failed → release_pending → released
 * Any later stage may follow any earlier one; nothing moves back.
 */
export const LIFECYCLE_STAGES = Object.freeze(['provisioning', 'running', 'failed', 'release_pending', 'released']);

const RANK = new Map(LIFECYCLE_STAGES.map((s, i) => [s, i]));

export function isLifecycle(value) {
  return typeof value === 'string' && RANK.has(value);
}

/** The lifecycle after applying `next` to `prev` (unknown values are ignored). */
export function advanceLifecycle(prev, next) {
  if (!isLifecycle(next)) return isLifecycle(prev) ? prev : null;
  if (!isLifecycle(prev)) return next;
  return RANK.get(next) > RANK.get(prev) ? next : prev;
}

/** A row that can be advertised as a live worker (await liveness, probes, advice). */
export function isLiveLifecycleRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (!isLifecycle(row.lifecycle)) return row.status !== 'released'; // pre-v3 rows: live unless a release was confirmed
  return row.lifecycle === 'running';
}

/**
 * The launch view of a protocol-3 row (design §5 "Launch view"): the persisted
 * lifecycle combined with the helper's state of `launch/<L>`.
 *
 * @param {object} row ownership row (with `launchGen`, `launchId`, `lifecycle`)
 * @param {{ currentGen: string|null, state: string|null }|null} helper
 *   `state` is the launch file's state, `'none'` when absent, `null` when unreadable;
 *   `currentGen` null when `current.json` is unreadable.
 * @returns {{ view: 'running'|'installing'|'possibly_started'|'cleanup_unconfirmed'|'release_pending'|'dead'|'state_unknown'|'legacy', persist: string|null }}
 */
export function launchView(row, helper) {
  if (!row || !row.launchGen || !row.launchId) return { view: 'legacy', persist: null };
  if (!helper || helper.currentGen == null) return { view: 'state_unknown', persist: null };
  const lc = isLifecycle(row.lifecycle) ? row.lifecycle : 'provisioning';
  const current = String(helper.currentGen) === String(row.launchGen);
  if (current && helper.state == null) return { view: 'state_unknown', persist: null };
  const state = current ? String(helper.state) : 'expired';
  if (!['committed', 'none', 'revoked', 'failed', 'cancelled', 'expired'].includes(state)) {
    return { view: 'state_unknown', persist: null };
  }
  if (state === 'committed') {
    if (lc === 'running') return { view: 'running', persist: null };
    if (lc === 'provisioning') return { view: 'possibly_started', persist: null };
    return { view: 'cleanup_unconfirmed', persist: null };
  }
  if (state === 'none') {
    if (lc === 'provisioning') return { view: 'installing', persist: null };
    if (lc === 'running') return { view: 'state_unknown', persist: null }; // a running row always had a commit
    // A confirmed revoke always leaves a launch file: `none` means a staged
    // install may still commit.
    return { view: 'cleanup_unconfirmed', persist: null };
  }
  // revoked, failed, cancelled, or the generation is no longer current.
  if (lc === 'provisioning' || lc === 'running') return { view: 'release_pending', persist: 'release_pending' };
  if (lc === 'release_pending') return { view: 'release_pending', persist: null };
  // A stop that could not close the tab still needs a release.
  if (lc === 'failed' && row.stop && row.stop.closed === false) return { view: 'release_pending', persist: null };
  return { view: 'dead', persist: null };
}

const BLOCKING_VIEWS = ['cleanup_unconfirmed', 'release_pending', 'possibly_started', 'state_unknown', 'installing'];

/**
 * Await liveness over launch views (design §5): `null` when at least one row
 * counts as running (normal liveness applies), otherwise the highest-priority
 * non-dead view, or `no_live_worker` when every row is dead.
 *
 * @param {string[]} views one per owned row; `'legacy'` rows count as running
 */
export function awaitLivenessFromViews(views) {
  if (views.some((v) => v === 'running' || v === 'legacy')) return null;
  for (const v of BLOCKING_VIEWS) if (views.includes(v)) return v;
  return 'no_live_worker';
}

/**
 * Brief nonce (design §5 step 8): the only evidence that the brief itself was
 * received. The nonce appears only in brief text the bridge sends; the row
 * stores its sha256.
 */
const BRIEF_ACK_RE = /^brief-ack ([0-9a-f]{32})$/;

export function briefAckInstruction(nonce, dispatchId) {
  if (!/^[0-9a-f]{32}$/.test(String(nonce))) throw new Error('briefAckInstruction: invalid nonce');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(String(dispatchId || ''))) {
    throw new Error('briefAckInstruction: invalid dispatch id');
  }
  return 'First, before anything else, run: ' +
    `orca orchestration send --type heartbeat --dispatch-id ${dispatchId} --subject brief-ack --body 'brief-ack ${nonce}'`;
}

/** The nonce in an exact `brief-ack <nonce>` body, or null. */
export function parseBriefAck(body) {
  // Literal match: no trimming, so only the exact instructed body counts.
  const m = typeof body === 'string' ? BRIEF_ACK_RE.exec(body) : null;
  return m ? m[1] : null;
}

/**
 * @param {string} body message body
 * @param {string} digest the row's briefNonceDigest
 * @param {(s: string) => string} sha256Hex
 */
export function briefAckMatches(body, digest, sha256Hex) {
  const nonce = parseBriefAck(body);
  if (!nonce || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return false;
  return sha256Hex(nonce) === digest;
}
