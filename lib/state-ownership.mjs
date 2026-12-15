/**
 * State-file ownership guards for the bridge (NAS-242, incident NAS-241).
 *
 * The bridge keeps its durable state in the HOME of the account it runs as:
 *   ~/.orca-bridge-tokens.json      issued OAuth access tokens
 *   ~/.orca-bridge-sender-pins.json per-client sender terminal pins
 *   ~/.orca-bridge/                 audit log
 *
 * Failure mode this module exists for: something privileged (a global
 * `npm i -g` postinstall, an upgrade script, a one-off migration) rewrites one
 * of those files **as root**. An atomic `rename()`/`os.replace()` swaps in a
 * fresh inode owned by `root`, mode 600. The unit runs as the service user, so
 * the bridge silently loses both read and write on its own state: tokens issued
 * after that point live only in memory and the next restart drops every MCP
 * client back to a fresh OAuth flow. Nothing crashes — the bridge answers
 * normally — so the breakage is only visible if you look at the file mode.
 *
 * Two narrow guards, both no-ops in the normal (non-root) case:
 *   1. writeFilePreservingOwner — when running as root, restore the previous
 *      owner after replacing an existing state file.
 *   2. inspectStateFile / stateOwnershipWarnings — at boot, say loudly when a
 *      state file exists but the current process cannot read or write it.
 *
 * Pure logic is separated from fs so it stays testable without root.
 */

import { advanceLifecycle } from './launch-lifecycle.mjs';
import fs from 'node:fs';
import path from 'node:path';

/** Mode every bridge state file is written with. */
export const STATE_FILE_MODE = 0o600;

/** Verdict codes from {@link classifyStateFile}. */
export const STATE_OK = 'ok';
export const STATE_MISSING = 'missing';
export const STATE_FOREIGN_OWNER = 'foreign-owner';
export const STATE_UNREADABLE = 'unreadable';
export const STATE_UNWRITABLE = 'unwritable';
export const STATE_LOOSE_MODE = 'loose-mode';

/**
 * Pure classification of one state file. No fs access — callers pass the facts.
 *
 * @param {object} facts
 * @param {string} facts.path
 * @param {boolean} facts.exists
 * @param {number} [facts.uid] owner uid of the file
 * @param {number} [facts.gid] owner gid of the file
 * @param {number} [facts.mode] st_mode (permission bits are masked here)
 * @param {boolean} [facts.isDirectory] true for the audit dir (mode target 700, not 600)
 * @param {boolean} [facts.readable] result of an access(R_OK) probe
 * @param {boolean} [facts.writable] result of an access(W_OK) probe
 * @param {number} [facts.runningUid] uid of this process
 * @returns {{ path: string, code: string, ok: boolean, message: string|null }}
 */
export function classifyStateFile(facts) {
  const {
    path: filePath,
    exists,
    uid,
    gid,
    mode,
    readable = true,
    writable = true,
    runningUid,
  } = facts || {};

  if (!exists) {
    return { path: filePath, code: STATE_MISSING, ok: true, message: null };
  }

  const owner = typeof uid === 'number' ? uid : null;
  const running = typeof runningUid === 'number' ? runningUid : null;
  const foreign = owner !== null && running !== null && owner !== running && running !== 0;

  if (!readable) {
    return {
      path: filePath,
      code: STATE_UNREADABLE,
      ok: false,
      message:
        `${filePath} is not readable by uid=${running} (owner uid=${owner} gid=${gid}). ` +
        'The bridge starts with EMPTY state — every MCP client will have to re-authorize. ' +
        `Fix: chown the file to the service account, e.g. \`sudo chown $(id -un):$(id -gn) ${filePath}\`.`,
    };
  }

  if (!writable) {
    return {
      path: filePath,
      code: STATE_UNWRITABLE,
      ok: false,
      message:
        `${filePath} is not writable by uid=${running} (owner uid=${owner} gid=${gid}). ` +
        'Newly issued tokens/pins will live in memory only and vanish on restart. ' +
        `Fix: \`sudo chown $(id -un):$(id -gn) ${filePath}\`.`,
    };
  }

  if (foreign) {
    return {
      path: filePath,
      code: STATE_FOREIGN_OWNER,
      ok: false,
      message:
        `${filePath} is owned by uid=${owner} gid=${gid}, but this process runs as uid=${running}. ` +
        'It is readable today, but a privileged rewrite will lock the bridge out of its own state. ' +
        `Fix: \`sudo chown $(id -un):$(id -gn) ${filePath}\`.`,
    };
  }

  if (typeof mode === 'number' && (mode & 0o077) !== 0) {
    const want = facts.isDirectory ? '700' : '600';
    const kind = facts.isDirectory ? 'state directory' : 'secret file';
    return {
      path: filePath,
      code: STATE_LOOSE_MODE,
      ok: false,
      message:
        `${filePath} has mode ${(mode & 0o777).toString(8)}; this ${kind} should be ${want}. ` +
        `Fix: \`chmod ${want} ${filePath}\`.`,
    };
  }

  return { path: filePath, code: STATE_OK, ok: true, message: null };
}

/**
 * Stat + access-probe one path, then classify it.
 *
 * @param {string} filePath
 * @param {object} [deps] injectable for tests
 * @returns {{ path: string, code: string, ok: boolean, message: string|null }}
 */
export function inspectStateFile(filePath, deps = {}) {
  const {
    fsImpl = fs,
    getuid = typeof process.getuid === 'function' ? () => process.getuid() : () => null,
  } = deps;

  let st;
  try {
    st = fsImpl.statSync(filePath);
  } catch {
    return { path: filePath, code: STATE_MISSING, ok: true, message: null };
  }

  const probe = (bits) => {
    try {
      fsImpl.accessSync(filePath, bits);
      return true;
    } catch {
      return false;
    }
  };

  const runningUid = getuid();
  return classifyStateFile({
    path: filePath,
    exists: true,
    uid: st.uid,
    gid: st.gid,
    mode: st.mode,
    isDirectory: typeof st.isDirectory === 'function' ? st.isDirectory() : false,
    readable: probe(fs.constants.R_OK),
    writable: probe(fs.constants.W_OK),
    runningUid: typeof runningUid === 'number' ? runningUid : undefined,
  });
}

/**
 * Boot-time check over every durable state path. Returns human-readable
 * warnings (empty array = healthy). Callers decide where to log them.
 *
 * @param {string[]} paths
 * @param {object} [deps]
 * @returns {string[]}
 */
export function stateOwnershipWarnings(paths, deps = {}) {
  const out = [];
  for (const p of paths || []) {
    if (!p) continue;
    const verdict = inspectStateFile(p, deps);
    if (!verdict.ok && verdict.message) out.push(verdict.message);
  }
  return out;
}

/**
 * Write a state file, keeping it owned by the account that owns the state.
 *
 * Normal (non-root) case: a plain `writeFileSync` with the given mode — same
 * behaviour as before this module existed, and no chown is attempted.
 *
 * When the process IS root, the file is handed to the account that should own
 * the state:
 *   - the file exists and belongs to a normal account: keep that owner (the
 *     plain "root rewrote it" case);
 *   - the file is missing, or is already root-owned inside someone else's home
 *     (what a root migration's `os.replace()` leaves behind): fall back to the
 *     owner of the containing directory, i.e. the service account's HOME. That
 *     repairs the NAS-241 damage on the next write instead of cementing it.
 *
 * Never throws on the chown step alone: a failed ownership restore is reported
 * through the return value, the data is already on disk.
 *
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {object} [opts]
 * @param {number} [opts.mode] default 0600
 * @param {object} [opts.fsImpl] injectable for tests
 * @param {() => number|null} [opts.getuid]
 * @returns {{ ownerRestored: boolean, previousOwner: {uid:number,gid:number,from:string}|null, chownError: string|null }}
 */
export function writeFilePreservingOwner(filePath, data, opts = {}) {
  const {
    mode = STATE_FILE_MODE,
    fsImpl = fs,
    getuid = typeof process.getuid === 'function' ? () => process.getuid() : () => null,
    // Derive the owner from another path (atomic writes: tmp file → rename).
    ownerPath = filePath,
  } = opts;

  const statOrNull = (p) => {
    try {
      return fsImpl.statSync(p);
    } catch {
      return null;
    }
  };

  // Who should own this file? Its current owner, unless that is root — a
  // root-owned state file inside someone else's home is the NAS-241 damage,
  // not an intentional state, so the directory owner wins in that case.
  const fileStat = statOrNull(ownerPath);
  let previousOwner = fileStat && fileStat.uid !== 0
    ? { uid: fileStat.uid, gid: fileStat.gid, from: 'file' }
    : null;
  if (!previousOwner) {
    const dirStat = statOrNull(path.dirname(ownerPath));
    if (dirStat) {
      previousOwner = {
        uid: dirStat.uid,
        gid: dirStat.gid,
        from: fileStat ? 'directory (file was root-owned)' : 'directory',
      };
    }
  }

  fsImpl.writeFileSync(filePath, data, { mode });

  const runningUid = getuid();
  const isRoot = runningUid === 0;
  if (!isRoot || !previousOwner || previousOwner.uid === 0) {
    return { ownerRestored: false, previousOwner, chownError: null };
  }

  try {
    fsImpl.chownSync(filePath, previousOwner.uid, previousOwner.gid);
    return { ownerRestored: true, previousOwner, chownError: null };
  } catch (e) {
    return {
      ownerRestored: false,
      previousOwner,
      chownError: e && e.message ? e.message : String(e),
    };
  }
}

// ---------------------------------------------------------------------------
// Terminal / dispatch ownership (NAS-247, NAS-248)
//
// Source of truth is what the bridge already tracks per OAuth client:
//   - senderCaches / pinned sender handle
//   - clientOwnership.workerHandles (registerOwnedDispatch on dispatch)
//   - clientOwnership.dispatches (same registration; dispatch-id paths)
//   - dispatchRegistry entries (terminalHandle + clientKey + dispatchId)
// Do not invent a parallel store — callers pass those structures in.
//
// NAS-248: ownership is a system invariant. Every handle- or dispatch-id
// accepting effect must go through resolveTerminalHandleOwnership /
// resolveDispatchOwnership (or the pure gates below). CLI policy is one
// consumer; action=release and response redaction are others. Never reimplement
// argv extraction outside collectTerminalHandlesFromArgv /
// collectDispatchIdsFromArgv / collectWorktreeSelectorsFromArgv.
// ---------------------------------------------------------------------------

/** Verdicts from {@link resolveTerminalHandleOwnership}. */
export const HANDLE_OWNED = 'owned';
export const HANDLE_NOT_OWNED = 'not-owned';
export const HANDLE_UNKNOWN = 'unknown';

/**
 * Normalize a terminal handle string. Empty / whitespace-only / multi-token
 * values are malformed → null (caller treats as unknown, fail-closed).
 * @param {unknown} handle
 * @returns {string|null}
 */
export function normalizeTerminalHandle(handle) {
  if (handle == null) return null;
  const s = String(handle).trim();
  if (!s) return null;
  // Handles are single tokens (term_…); reject embedded whitespace.
  if (/\s/.test(s)) return null;
  return s;
}

/**
 * Collect every `--terminal <handle>` / `--terminal=<handle>` occurrence
 * left-to-right (raw strings, not normalized).
 *
 * Spaced form with a missing or flag-shaped value records `null` for that
 * occurrence and continues — callers deny-any on multi-value argv.
 *
 * Shared by cli-policy and getTerminalHandle so first/last semantics cannot
 * drift (NAS-247 duplicate-flag bypass).
 *
 * @param {unknown} argv
 * @returns {Array<string|null>}
 */
export function collectTerminalHandlesFromArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const t = String(argv[i]);
    if (t === '--terminal') {
      if (i + 1 >= argv.length) {
        out.push(null);
        continue;
      }
      const next = String(argv[i + 1]);
      if (next.startsWith('-')) {
        out.push(null);
        continue;
      }
      // Spaced form keeps raw value (including '' / whitespace) so callers can
      // distinguish malformed empty from missing.
      out.push(next);
      i += 1;
      continue;
    }
    if (t.startsWith('--terminal=')) {
      const v = t.slice('--terminal='.length);
      // Empty `=` form is missing — same as historical extractTerminalHandleFromArgv.
      // Distinct from spaced `--terminal ''` which stays ''.
      out.push(v === '' ? null : v);
    }
  }
  return out;
}

/**
 * Pull the CLI-effective terminal handle from argv.
 * Orca CLI parseArgs last-wins for non-repeatable flags, so this returns the
 * last `--terminal` / `--terminal=` value (normalized). Multi-value ownership
 * checks must use {@link collectTerminalHandlesFromArgv} and deny-any.
 *
 * @param {unknown} argv
 * @returns {string|null}
 */
export function getTerminalHandle(argv) {
  const all = collectTerminalHandlesFromArgv(argv);
  if (!all.length) return null;
  return normalizeTerminalHandle(all[all.length - 1]);
}

function mapGet(mapOrObj, key) {
  if (!mapOrObj) return undefined;
  if (typeof mapOrObj.get === 'function') return mapOrObj.get(key);
  return mapOrObj[key];
}

function mapValues(mapOrObj) {
  if (!mapOrObj) return [];
  if (typeof mapOrObj.values === 'function') return [...mapOrObj.values()];
  return Object.values(mapOrObj);
}

function mapEntries(mapOrObj) {
  if (!mapOrObj) return [];
  if (typeof mapOrObj.entries === 'function') return [...mapOrObj.entries()];
  return Object.entries(mapOrObj);
}

/**
 * Handles this client already owns, from existing bridge structures.
 *
 * @param {string} clientKey
 * @param {object} [deps]
 * @param {{ list?: (q?: object) => object[] }} [deps.dispatchRegistry]
 * @param {Map|Record<string, object>} [deps.clientOwnership]
 * @param {Map|Record<string, { handle?: string }>} [deps.senderCaches]
 * @param {string|null} [deps.senderHandle] explicit pin for this call
 * @param {Iterable<string>} [deps.ownedHandles] extra owned inject (tests)
 * @param {Iterable<string>} [deps.knownHandles] extra known inject (tests)
 * @param {Set|Iterable<string>} [deps.coordinatorHandles]
 * @returns {{ owned: Set<string>, known: Set<string> }}
 */
export function collectTerminalHandleSets(clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const owned = new Set();
  const known = new Set();
  const addKnown = (h) => {
    const n = normalizeTerminalHandle(h);
    if (n) known.add(n);
  };
  const addOwned = (h) => {
    const n = normalizeTerminalHandle(h);
    if (n) {
      owned.add(n);
      known.add(n);
    }
  };

  if (deps.senderHandle) addOwned(deps.senderHandle);

  if (deps.ownedHandles) {
    for (const h of deps.ownedHandles) addOwned(h);
  }
  if (deps.knownHandles) {
    for (const h of deps.knownHandles) addKnown(h);
  }

  // Sender pins: every pin is known; this client's pin is owned.
  for (const [k, v] of mapEntries(deps.senderCaches)) {
    const hv = v && v.handle != null ? v.handle : null;
    if (!hv) continue;
    addKnown(hv);
    if (String(k) === ck) addOwned(hv);
  }

  // Per-client ownership registry (workerHandles + boundSender).
  for (const [k, reg] of mapEntries(deps.clientOwnership)) {
    if (!reg) continue;
    const isSelf = String(k) === ck;
    if (reg.boundSender) {
      if (isSelf) addOwned(reg.boundSender);
      else addKnown(reg.boundSender);
    }
    if (reg.workerHandles) {
      for (const h of reg.workerHandles) {
        if (isSelf) addOwned(h);
        else addKnown(h);
      }
    }
  }

  // Dispatch registry rows carry terminalHandle + clientKey.
  const registry = deps.dispatchRegistry;
  if (registry && typeof registry.list === 'function') {
    try {
      for (const d of registry.list() || []) {
        if (!d || d.terminalHandle == null) continue;
        const rowKey = d.clientKey != null ? String(d.clientKey) : '';
        if (rowKey && rowKey === ck) addOwned(d.terminalHandle);
        else addKnown(d.terminalHandle);
      }
    } catch {
      // registry read must not throw into the policy funnel
    }
  }

  // Coordinator sender handles known to the bridge (may include other clients).
  if (deps.coordinatorHandles) {
    const iter =
      typeof deps.coordinatorHandles[Symbol.iterator] === 'function'
        ? deps.coordinatorHandles
        : [];
    for (const h of iter) addKnown(h);
  }

  return { owned, known };
}

/**
 * List owned handle strings for a client (sorted).
 * @param {string} clientKey
 * @param {object} [deps]
 * @returns {string[]}
 */
export function listOwnedTerminalHandles(clientKey, deps = {}) {
  return [...collectTerminalHandleSets(clientKey, deps).owned].sort();
}

/**
 * Resolve whether `clientKey` owns `handle`.
 *
 *   owned     — handle is this client's sender pin and/or a worker it dispatched
 *   not-owned — handle is tracked under a different client (or known but not ours)
 *   unknown   — malformed / missing handle, or handle not present in any store
 *               (fail-closed: treat like not-owned at the policy layer)
 *
 * Return shape uses both `status` and `verdict` (same value) plus
 * `owned_handles` / `ownedHandles` for callers that prefer either style.
 *
 * @param {unknown} handle
 * @param {string} clientKey
 * @param {object} [deps]
 * @returns {{
 *   status: 'owned'|'not-owned'|'unknown',
 *   verdict: 'owned'|'not-owned'|'unknown',
 *   handle: string|null,
 *   clientKey: string,
 *   owned_handles: string[],
 *   ownedHandles: string[],
 *   reason?: string,
 * }}
 */
export function resolveTerminalHandleOwnership(handle, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const h = normalizeTerminalHandle(handle);
  const { owned, known } = collectTerminalHandleSets(ck, deps);
  const ownedHandles = [...owned].sort();

  const pack = (status, reason) => ({
    status,
    verdict: status,
    handle: h,
    clientKey: ck,
    owned_handles: ownedHandles,
    ownedHandles,
    reason,
  });

  if (!h) {
    return pack(HANDLE_UNKNOWN, 'missing_or_malformed_handle');
  }

  if (owned.has(h)) {
    return pack(HANDLE_OWNED, 'client_owned');
  }

  // No ownership structures provided at all → unknown (missing registry).
  const hasAnySource = Boolean(
    deps.dispatchRegistry ||
      deps.clientOwnership ||
      deps.senderCaches ||
      deps.senderHandle ||
      deps.ownedHandles ||
      deps.knownHandles ||
      deps.coordinatorHandles,
  );
  if (!hasAnySource) {
    return pack(HANDLE_UNKNOWN, 'missing_registry');
  }

  if (known.has(h)) {
    return pack(HANDLE_NOT_OWNED, 'foreign_handle');
  }

  return pack(HANDLE_UNKNOWN, 'handle_not_in_registry');
}

// ---------------------------------------------------------------------------
// Dispatch-id ownership (NAS-248) — worker-read / worker-show / release-by-id
// ---------------------------------------------------------------------------

/**
 * Normalize a dispatch id. Empty / whitespace-only / multi-token → null.
 * @param {unknown} id
 * @returns {string|null}
 */
export function normalizeDispatchId(id) {
  if (id == null) return null;
  const s = String(id).trim();
  if (!s) return null;
  if (/\s/.test(s)) return null;
  return s;
}

/**
 * Collect every `--dispatch <id>` / `--dispatch=<id>` occurrence left-to-right
 * (raw strings, not normalized). Same rules as collectTerminalHandlesFromArgv:
 * spaced missing/flag-shaped → null; empty `=` → null; spaced '' stays ''.
 *
 * @param {unknown} argv
 * @returns {Array<string|null>}
 */
export function collectDispatchIdsFromArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const t = String(argv[i]);
    if (t === '--dispatch') {
      if (i + 1 >= argv.length) {
        out.push(null);
        continue;
      }
      const next = String(argv[i + 1]);
      if (next.startsWith('-')) {
        out.push(null);
        continue;
      }
      out.push(next);
      i += 1;
      continue;
    }
    if (t.startsWith('--dispatch=')) {
      const v = t.slice('--dispatch='.length);
      out.push(v === '' ? null : v);
    }
  }
  return out;
}

/**
 * Collect every `--dispatch-id <id>` / `--dispatch-id=<id>` occurrence.
 * Live CLI send payload uses --dispatch-id; worker-* use --dispatch.
 * Same null rules as collectDispatchIdsFromArgv.
 * @param {unknown} argv
 * @returns {Array<string|null>}
 */
export function collectDispatchIdFlagFromArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const t = String(argv[i]);
    if (t === '--dispatch-id') {
      if (i + 1 >= argv.length) {
        out.push(null);
        continue;
      }
      const next = String(argv[i + 1]);
      if (next.startsWith('-')) {
        out.push(null);
        continue;
      }
      out.push(next);
      i += 1;
      continue;
    }
    if (t.startsWith('--dispatch-id=')) {
      const v = t.slice('--dispatch-id='.length);
      out.push(v === '' ? null : v);
    }
  }
  return out;
}

/**
 * Union of --dispatch and --dispatch-id values (ownership deny-any).
 * @param {unknown} argv
 * @returns {Array<string|null>}
 */
export function collectAllDispatchTargetIdsFromArgv(argv) {
  return [
    ...collectDispatchIdsFromArgv(argv),
    ...collectDispatchIdFlagFromArgv(argv),
  ];
}

/**
 * Collect every `--worktree <selector>` / `--worktree=<selector>` occurrence.
 * @param {unknown} argv
 * @returns {Array<string|null>}
 */
export function collectWorktreeSelectorsFromArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const t = String(argv[i]);
    if (t === '--worktree') {
      if (i + 1 >= argv.length) {
        out.push(null);
        continue;
      }
      const next = String(argv[i + 1]);
      if (next.startsWith('-')) {
        out.push(null);
        continue;
      }
      out.push(next);
      i += 1;
      continue;
    }
    if (t.startsWith('--worktree=')) {
      const v = t.slice('--worktree='.length);
      out.push(v === '' ? null : v);
    }
  }
  return out;
}


/**
 * Generic long-flag collector: `--name <v>` / `--name=<v>` left-to-right.
 * Bare / flag-shaped values → null (fail-closed presence).
 * @param {unknown} argv
 * @param {string} name without dashes
 * @returns {Array<string|null>}
 */
export function collectFlagValuesFromArgv(argv, name) {
  if (!Array.isArray(argv)) return [];
  const spaced = `--${name}`;
  const eq = `--${name}=`;
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const t = String(argv[i]);
    if (t === spaced) {
      if (i + 1 >= argv.length) {
        out.push(null);
        continue;
      }
      const next = String(argv[i + 1]);
      if (next.startsWith('-')) {
        out.push(null);
        continue;
      }
      out.push(next);
      i += 1;
      continue;
    }
    if (t.startsWith(eq)) {
      const v = t.slice(eq.length);
      out.push(v === '' ? null : v);
    }
  }
  return out;
}

/** @param {unknown} argv */
export function collectTaskIdsFromArgv(argv) {
  return collectFlagValuesFromArgv(argv, 'task');
}

/** @param {unknown} argv */
export function collectRunIdsFromArgv(argv) {
  return collectFlagValuesFromArgv(argv, 'run');
}

/** @param {unknown} argv */
export function collectGenericIdsFromArgv(argv) {
  return collectFlagValuesFromArgv(argv, 'id');
}

/** @param {unknown} argv */
export function collectPageIdsFromArgv(argv) {
  return collectFlagValuesFromArgv(argv, 'page');
}

/** @param {unknown} argv */
export function collectParentWorktreeSelectorsFromArgv(argv) {
  return collectFlagValuesFromArgv(argv, 'parent-worktree');
}

/** @param {unknown} argv */
export function collectRepoSelectorsFromArgv(argv) {
  return collectFlagValuesFromArgv(argv, 'repo');
}


/**
 * Normalize a worktree selector for ownership compare.
 * Accepts path:/abs, id:wt_…, name:…, bare paths, bare ids.
 * Synthetic tokens (active/current/new-*) stay as lowercase tokens.
 * @param {unknown} sel
 * @returns {string|null}
 */
function collapsePathDots(rawPath) {
  // POSIX-ish collapse of '.' / '..' and trailing slashes for ownership compare.
  // Does not resolve symlinks; only token-level normalisation so path:/a/ and
  // path:/a/. and path:/a/b/../a compare as the same selector family.
  if (rawPath == null) return null;
  let s = String(rawPath);
  if (!s) return null;
  const abs = s.startsWith('/');
  const parts = s.split('/');
  const out = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!abs) out.push('..');
      continue;
    }
    out.push(part);
  }
  if (!out.length) return abs ? '/' : '';
  return (abs ? '/' : '') + out.join('/');
}

export function normalizeWorktreeSelector(sel) {
  if (sel == null) return null;
  const s = String(sel).trim();
  if (!s) return null;
  if (/\s/.test(s)) return null;
  const lower = s.toLowerCase();
  if (
    lower === 'active' ||
    lower === 'current' ||
    lower === 'new-child' ||
    lower === 'new-top-level'
  ) {
    return lower;
  }
  if (lower.startsWith('path:')) {
    const p = collapsePathDots(s.slice(5));
    return p ? `path:${p}` : null;
  }
  if (lower.startsWith('id:')) {
    const id = s.slice(3);
    return id ? `id:${id}` : null;
  }
  if (lower.startsWith('name:')) {
    const n = s.slice(5);
    return n ? `name:${n}` : null;
  }
  if (lower.startsWith('branch:')) {
    const b = s.slice(7);
    return b ? `branch:${b}` : null;
  }
  if (lower.startsWith('issue:')) {
    const iss = s.slice(6);
    return iss ? `issue:${iss}` : null;
  }
  if (s.startsWith('/')) {
    const p = collapsePathDots(s);
    return p ? `path:${p}` : null;
  }
  // bare token — keep as-is (may match id or name in registry)
  return s;
}

/**
 * Collect owned/known worktree selector strings for a client.
 * Sources: dispatchRegistry rows (worktree / worktreeId / path) for owned clientKey.
 * @param {string} clientKey
 * @param {object} [deps]
 * @returns {{ owned: Set<string>, known: Set<string> }}
 */
export function collectWorktreeSelectorSets(clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const owned = new Set();
  const known = new Set();
  const add = (set, raw) => {
    const n = normalizeWorktreeSelector(raw);
    if (!n) return;
    // Skip pure synthetic create modes — not claimable inventory.
    if (n === 'new-child' || n === 'new-top-level') return;
    set.add(n);
    // Also index bare path/id variants for matching.
    if (n.startsWith('path:')) set.add(n.slice(5));
    if (n.startsWith('id:')) set.add(n.slice(3));
    if (n.startsWith('name:')) set.add(n.slice(5));
  };
  const addOwned = (raw) => {
    add(owned, raw);
    add(known, raw);
  };
  const addKnown = (raw) => add(known, raw);

  if (deps.ownedWorktrees) {
    for (const w of deps.ownedWorktrees) addOwned(w);
  }
  if (deps.knownWorktrees) {
    for (const w of deps.knownWorktrees) addKnown(w);
  }

  const registry = deps.dispatchRegistry;
  if (registry && typeof registry.list === 'function') {
    try {
      for (const d of registry.list() || []) {
        if (!d) continue;
        const rowKey = d.clientKey != null ? String(d.clientKey) : '';
        const candidates = [
          d.worktree,
          d.worktreePath,
          d.worktreeId,
          d.worktree && d.worktree.path,
          d.worktree && d.worktree.id,
        ];
        for (const c of candidates) {
          if (c == null || c === '') continue;
          if (rowKey && rowKey === ck) addOwned(c);
          else addKnown(c);
        }
      }
    } catch {
      // registry read must not throw into the policy funnel
    }
  }

  return { owned, known };
}

/**
 * Resolve whether clientKey owns a worktree selector.
 * Fail-closed: missing/malformed/synthetic-unresolved/unknown → unknown.
 * @param {unknown} selector
 * @param {string} clientKey
 * @param {object} [deps]
 */
export function resolveWorktreeOwnership(selector, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const n = normalizeWorktreeSelector(selector);
  const { owned, known } = collectWorktreeSelectorSets(ck, deps);
  const ownedList = [...owned].filter((x) => x.includes('/') || x.startsWith('path:') || x.startsWith('id:') || x.startsWith('name:')).sort();

  const pack = (status, reason) => ({
    status,
    verdict: status,
    worktree: n,
    handle: null,
    dispatchId: null,
    clientKey: ck,
    owned_handles: listOwnedTerminalHandles(ck, deps),
    ownedHandles: listOwnedTerminalHandles(ck, deps),
    owned_worktrees: ownedList,
    ownedWorktrees: ownedList,
    reason,
  });

  if (!n) {
    return pack(HANDLE_UNKNOWN, 'missing_or_malformed_worktree');
  }
  // active/current cannot be proven owned without a live resolver — fail closed.
  if (n === 'active' || n === 'current') {
    return pack(HANDLE_UNKNOWN, 'unresolved_worktree_selector');
  }
  if (n === 'new-child' || n === 'new-top-level') {
    // Create-mode tokens are only legitimate on create/start paths. Teardown
    // (terminal stop, worktree rm) must NOT treat them as owned — pass
    // deps.allowSyntheticCreate=true only for create/start.
    if (deps.allowSyntheticCreate === true) {
      return pack(HANDLE_OWNED, 'synthetic_create_selector');
    }
    return pack(HANDLE_UNKNOWN, 'synthetic_create_not_claimable');
  }

  // Match normalized form and bare variants.
  const candidates = new Set([n]);
  if (n.startsWith('path:')) candidates.add(n.slice(5));
  if (n.startsWith('id:')) candidates.add(n.slice(3));
  if (n.startsWith('name:')) candidates.add(n.slice(5));
  if (n.startsWith('/')) candidates.add(`path:${n}`);

  for (const c of candidates) {
    if (owned.has(c)) return pack(HANDLE_OWNED, 'client_owned');
  }

  const hasAnySource = Boolean(
    deps.dispatchRegistry || deps.ownedWorktrees || deps.knownWorktrees,
  );
  if (!hasAnySource) {
    return pack(HANDLE_UNKNOWN, 'missing_registry');
  }

  for (const c of candidates) {
    if (known.has(c)) return pack(HANDLE_NOT_OWNED, 'foreign_worktree');
  }
  return pack(HANDLE_UNKNOWN, 'worktree_not_in_registry');
}

/**
 * Imperative worktree ownership gate.
 */
export function requireOwnedWorktree(selector, clientKey, deps = {}) {
  const ownership = resolveWorktreeOwnership(selector, clientKey, deps);
  return {
    ok: ownership.status === HANDLE_OWNED,
    ownership,
  };
}

/**
 * Collect owned/known dispatch ids for a client from the same stores as handles.
 *
 * @param {string} clientKey
 * @param {object} [deps]
 * @returns {{ owned: Set<string>, known: Set<string> }}
 */
export function collectDispatchIdSets(clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const owned = new Set();
  const known = new Set();
  const addKnown = (id) => {
    const n = normalizeDispatchId(id);
    if (n) known.add(n);
  };
  const addOwned = (id) => {
    const n = normalizeDispatchId(id);
    if (n) {
      owned.add(n);
      known.add(n);
    }
  };

  if (deps.ownedDispatchIds) {
    for (const id of deps.ownedDispatchIds) addOwned(id);
  }
  if (deps.knownDispatchIds) {
    for (const id of deps.knownDispatchIds) addKnown(id);
  }

  for (const [k, reg] of mapEntries(deps.clientOwnership)) {
    if (!reg || !reg.dispatches) continue;
    const isSelf = String(k) === ck;
    for (const id of reg.dispatches) {
      if (isSelf) addOwned(id);
      else addKnown(id);
    }
  }

  const registry = deps.dispatchRegistry;
  if (registry && typeof registry.list === 'function') {
    try {
      for (const d of registry.list() || []) {
        if (!d) continue;
        const id = d.dispatchId != null ? d.dispatchId : d.id;
        if (id == null) continue;
        const rowKey = d.clientKey != null ? String(d.clientKey) : '';
        if (rowKey && rowKey === ck) addOwned(id);
        else addKnown(id);
      }
    } catch {
      // registry read must not throw into the policy funnel
    }
  }

  return { owned, known };
}

/**
 * Resolve whether `clientKey` owns `dispatchId`.
 *
 * Same status model as resolveTerminalHandleOwnership. Keyed on clientKey only
 * — never runtimeId.
 *
 * @param {unknown} dispatchId
 * @param {string} clientKey
 * @param {object} [deps]
 * @returns {{
 *   status: 'owned'|'not-owned'|'unknown',
 *   verdict: 'owned'|'not-owned'|'unknown',
 *   dispatchId: string|null,
 *   handle: null,
 *   clientKey: string,
 *   owned_handles: string[],
 *   ownedHandles: string[],
 *   owned_dispatches: string[],
 *   ownedDispatches: string[],
 *   reason?: string,
 * }}
 */
export function resolveDispatchOwnership(dispatchId, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const id = normalizeDispatchId(dispatchId);
  const { owned, known } = collectDispatchIdSets(ck, deps);
  const ownedDispatches = [...owned].sort();
  // Also surface handle owned set so policy error payloads stay uniform.
  const ownedHandles = listOwnedTerminalHandles(ck, deps);

  const pack = (status, reason) => ({
    status,
    verdict: status,
    dispatchId: id,
    // handle stays null — this is a dispatch-id judgement
    handle: null,
    clientKey: ck,
    owned_handles: ownedHandles,
    ownedHandles,
    owned_dispatches: ownedDispatches,
    ownedDispatches,
    reason,
  });

  if (!id) {
    return pack(HANDLE_UNKNOWN, 'missing_or_malformed_dispatch');
  }

  if (owned.has(id)) {
    return pack(HANDLE_OWNED, 'client_owned');
  }

  const hasAnySource = Boolean(
    deps.dispatchRegistry ||
      deps.clientOwnership ||
      deps.ownedDispatchIds ||
      deps.knownDispatchIds,
  );
  if (!hasAnySource) {
    return pack(HANDLE_UNKNOWN, 'missing_registry');
  }

  if (known.has(id)) {
    return pack(HANDLE_NOT_OWNED, 'foreign_dispatch');
  }

  return pack(HANDLE_UNKNOWN, 'dispatch_not_in_registry');
}

/**
 * Imperative handle ownership gate for non-cli effect paths (action=release).
 * Pure: no I/O. Callers map the result onto their rejection envelope.
 *
 * Always fail-closed on not-owned / unknown — release is destructive (NAS-202).
 * Soft/warn mode is a cli-policy migration knob only.
 *
 * @param {unknown} handle
 * @param {string} clientKey
 * @param {object} [deps]
 * @returns {{
 *   ok: boolean,
 *   ownership: ReturnType<typeof resolveTerminalHandleOwnership>,
 * }}
 */
export function requireOwnedHandle(handle, clientKey, deps = {}) {
  const ownership = resolveTerminalHandleOwnership(handle, clientKey, deps);
  return {
    ok: ownership.status === HANDLE_OWNED,
    ownership,
  };
}

/**
 * Imperative dispatch-id ownership gate (release-by-id, worker-read preflight).
 * @param {unknown} dispatchId
 * @param {string} clientKey
 * @param {object} [deps]
 * @returns {{
 *   ok: boolean,
 *   ownership: ReturnType<typeof resolveDispatchOwnership>,
 * }}
 */
export function requireOwnedDispatch(dispatchId, clientKey, deps = {}) {
  const ownership = resolveDispatchOwnership(dispatchId, clientKey, deps);
  return {
    ok: ownership.status === HANDLE_OWNED,
    ownership,
  };
}


// ---------------------------------------------------------------------------
// Task / run / page / repo ownership (NAS-252 real inversion)
// ---------------------------------------------------------------------------

/** Normalize opaque id tokens (task_/run_/msg_/page_/gate_…). */
export function normalizeOpaqueId(id) {
  if (id == null) return null;
  const s = String(id).trim();
  if (!s || /\s/.test(s)) return null;
  return s;
}

/**
 * Collect owned/known task ids from dispatch registry + clientOwnership.
 * @param {string} clientKey
 * @param {object} [deps]
 */
export function collectTaskIdSets(clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const owned = new Set();
  const known = new Set();
  const add = (set, raw) => {
    const n = normalizeOpaqueId(raw);
    if (n) set.add(n);
  };
  if (deps.ownedTaskIds) for (const t of deps.ownedTaskIds) { add(owned, t); add(known, t); }
  if (deps.knownTaskIds) for (const t of deps.knownTaskIds) add(known, t);

  for (const [k, reg] of mapEntries(deps.clientOwnership)) {
    if (!reg) continue;
    const isSelf = String(k) === ck;
    if (reg.tasks) {
      for (const t of reg.tasks) {
        if (isSelf) { add(owned, t); add(known, t); }
        else add(known, t);
      }
    }
  }

  const registry = deps.dispatchRegistry;
  if (registry && typeof registry.list === 'function') {
    try {
      for (const d of registry.list() || []) {
        if (!d) continue;
        const tid = d.taskId != null ? d.taskId : d.task_id;
        if (tid == null || tid === '') continue;
        const rowKey = d.clientKey != null ? String(d.clientKey) : '';
        if (rowKey && rowKey === ck) { add(owned, tid); add(known, tid); }
        else add(known, tid);
      }
    } catch { /* ignore */ }
  }
  return { owned, known };
}

/**
 * Collect owned/known run ids.
 * @param {string} clientKey
 * @param {object} [deps]
 */
export function collectRunIdSets(clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const owned = new Set();
  const known = new Set();
  const add = (set, raw) => {
    const n = normalizeOpaqueId(raw);
    if (n) set.add(n);
  };
  if (deps.ownedRunIds) for (const t of deps.ownedRunIds) { add(owned, t); add(known, t); }
  if (deps.knownRunIds) for (const t of deps.knownRunIds) add(known, t);

  for (const [k, reg] of mapEntries(deps.clientOwnership)) {
    if (!reg) continue;
    const isSelf = String(k) === ck;
    if (reg.runs) {
      for (const r of reg.runs) {
        if (isSelf) { add(owned, r); add(known, r); }
        else add(known, r);
      }
    }
    if (reg.boundRunId) {
      if (isSelf) { add(owned, reg.boundRunId); add(known, reg.boundRunId); }
      else add(known, reg.boundRunId);
    }
  }

  const registry = deps.dispatchRegistry;
  if (registry && typeof registry.list === 'function') {
    try {
      for (const d of registry.list() || []) {
        if (!d) continue;
        const rid = d.runId != null ? d.runId : d.run_id;
        if (rid == null || rid === '') continue;
        const rowKey = d.clientKey != null ? String(d.clientKey) : '';
        if (rowKey && rowKey === ck) { add(owned, rid); add(known, rid); }
        else add(known, rid);
      }
    } catch { /* ignore */ }
  }
  return { owned, known };
}

export function listOwnedTaskIds(clientKey, deps = {}) {
  return [...collectTaskIdSets(clientKey, deps).owned].sort();
}

export function listOwnedRunIds(clientKey, deps = {}) {
  return [...collectRunIdSets(clientKey, deps).owned].sort();
}

export function resolveTaskOwnership(taskId, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const id = normalizeOpaqueId(taskId);
  const { owned, known } = collectTaskIdSets(ck, deps);
  const pack = (status, reason) => ({
    status,
    verdict: status,
    taskId: id,
    handle: null,
    clientKey: ck,
    owned_handles: listOwnedTerminalHandles(ck, deps),
    ownedHandles: listOwnedTerminalHandles(ck, deps),
    owned_tasks: [...owned].sort(),
    ownedTasks: [...owned].sort(),
    reason,
  });
  if (!id) return pack(HANDLE_UNKNOWN, 'missing_or_malformed_task');
  if (owned.has(id)) return pack(HANDLE_OWNED, 'client_owned');
  const hasAny = Boolean(
    deps.dispatchRegistry || deps.clientOwnership || deps.ownedTaskIds || deps.knownTaskIds,
  );
  if (!hasAny) return pack(HANDLE_UNKNOWN, 'missing_registry');
  if (known.has(id)) return pack(HANDLE_NOT_OWNED, 'foreign_task');
  return pack(HANDLE_UNKNOWN, 'task_not_in_registry');
}

export function resolveRunOwnership(runId, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const id = normalizeOpaqueId(runId);
  const { owned, known } = collectRunIdSets(ck, deps);
  const pack = (status, reason) => ({
    status,
    verdict: status,
    runId: id,
    handle: null,
    clientKey: ck,
    owned_handles: listOwnedTerminalHandles(ck, deps),
    ownedHandles: listOwnedTerminalHandles(ck, deps),
    owned_runs: [...owned].sort(),
    ownedRuns: [...owned].sort(),
    reason,
  });
  if (!id) return pack(HANDLE_UNKNOWN, 'missing_or_malformed_run');
  if (owned.has(id)) return pack(HANDLE_OWNED, 'client_owned');
  const hasAny = Boolean(
    deps.dispatchRegistry || deps.clientOwnership || deps.ownedRunIds || deps.knownRunIds,
  );
  if (!hasAny) return pack(HANDLE_UNKNOWN, 'missing_registry');
  if (known.has(id)) return pack(HANDLE_NOT_OWNED, 'foreign_run');
  return pack(HANDLE_UNKNOWN, 'run_not_in_registry');
}


/**
 * Value-typed ownership kind from the REFERENT grammar, not the flag name.
 * Returns a resolver kind or null when the value is not an ownership referent.
 * @param {unknown} raw
 * @returns {'handle'|'dispatch'|'worktree'|'task'|'run'|'id'|null}
 */
export function classifyValueOwnershipKind(raw) {
  if (raw == null) return null;
  const v = String(raw).trim();
  if (!v) return null;
  // @worktree:<sel> is a documented --to group address; strip handled by stripAddressPrefix.
  // Other @-forms are not ownership kinds — policy denies them on ADDRESS flags.
  if (/^@worktree:/i.test(v)) return 'worktree';
  // Compound address forms used by --to
  if (/^run:/i.test(v)) return 'run';
  if (/^dispatch:/i.test(v)) return 'dispatch';
  if (/^task:/i.test(v)) return 'task';
  if (/^term_[A-Za-z0-9_-]+$/.test(v)) return 'handle';
  if (/^(ctx|disp)_[A-Za-z0-9_-]+$/.test(v)) return 'dispatch';
  if (/^task_[A-Za-z0-9_-]+$/.test(v)) return 'task';
  if (/^run_[A-Za-z0-9_-]+$/.test(v)) return 'run';
  if (/^msg_[A-Za-z0-9_-]+$/.test(v)) return 'id';
  if (/^delivery_[A-Za-z0-9_-]+$/.test(v)) return 'id';
  if (/^page_[A-Za-z0-9_-]+$/.test(v)) return 'page';
  // Absolute paths / path: selectors — worktree-class
  if (v.startsWith('path:')) return 'worktree';
  if (v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v)) return 'worktree';
  if (/^(name|branch|issue|id):/.test(v)) return 'worktree';
  // Underscore orch-id tokens (auto_*, art_*, gate_*, …). Bare words
  // (permission names) and Linear keys (NAS-252) stay null.
  // Only consulted on ADDRESS flags — content flags are not value-scanned.
  if (/^[a-z][a-z0-9]*_[A-Za-z0-9_-]+$/i.test(v)) return 'id';
  return null;
}

/**
 * Normalize compound --to values (run:ID / dispatch:ID / @worktree:SEL) to the bare id.
 * @param {unknown} raw
 */
export function stripAddressPrefix(raw) {
  const v = raw == null ? '' : String(raw).trim();
  const groupWt = /^@worktree:(.+)$/i.exec(v);
  if (groupWt) return groupWt[1];
  const m = /^(run|dispatch|task|term):(.+)$/i.exec(v);
  if (m) return m[2];
  return v;
}

/**
 * Generic id ownership: try task → run → dispatch in that order.
 * Used for --id which is overloaded (run-show, task-update, reply, gate-resolve).
 */
export function resolveGenericIdOwnership(id, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const n = normalizeOpaqueId(id);
  const pack = (status, reason, extra = {}) => ({
    status,
    verdict: status,
    id: n,
    handle: null,
    clientKey: ck,
    owned_handles: listOwnedTerminalHandles(ck, deps),
    ownedHandles: listOwnedTerminalHandles(ck, deps),
    reason,
    ...extra,
  });
  if (!n) return pack(HANDLE_UNKNOWN, 'missing_or_malformed_id');

  if (n.startsWith('task_')) {
    const t = resolveTaskOwnership(n, ck, deps);
    return pack(t.status, t.reason, { kind_hint: 'task', taskId: n });
  }
  if (n.startsWith('run_')) {
    const r = resolveRunOwnership(n, ck, deps);
    return pack(r.status, r.reason, { kind_hint: 'run', runId: n });
  }
  if (n.startsWith('disp_') || n.startsWith('ctx_')) {
    const d = resolveDispatchOwnership(n, ck, deps);
    return pack(d.status, d.reason, { kind_hint: 'dispatch', dispatchId: n });
  }
  // msg_* / delivery_*: NOT blanket-owned. Prior code claimed a compensating
  // --from pin; that pin was skippable. Fail closed unless explicitly listed in
  // deps.ownedMessageIds / deps.ownedDeliveryIds (tests or future mailbox index).
  if (n.startsWith('msg_')) {
    const ownedMsgs = deps.ownedMessageIds
      ? new Set([...deps.ownedMessageIds].map((x) => normalizeOpaqueId(x)).filter(Boolean))
      : null;
    if (ownedMsgs && ownedMsgs.has(n)) {
      return pack(HANDLE_OWNED, 'client_owned_message', { kind_hint: 'message' });
    }
    return pack(HANDLE_UNKNOWN, 'message_id_not_in_registry', { kind_hint: 'message' });
  }
  if (n.startsWith('delivery_')) {
    const ownedDel = deps.ownedDeliveryIds
      ? new Set([...deps.ownedDeliveryIds].map((x) => normalizeOpaqueId(x)).filter(Boolean))
      : null;
    if (ownedDel && ownedDel.has(n)) {
      return pack(HANDLE_OWNED, 'client_owned_delivery', { kind_hint: 'delivery' });
    }
    return pack(HANDLE_UNKNOWN, 'delivery_id_not_in_registry', { kind_hint: 'delivery' });
  }

  const task = resolveTaskOwnership(n, ck, deps);
  if (task.status === HANDLE_OWNED) return pack(HANDLE_OWNED, task.reason, { kind_hint: 'task' });
  const run = resolveRunOwnership(n, ck, deps);
  if (run.status === HANDLE_OWNED) return pack(HANDLE_OWNED, run.reason, { kind_hint: 'run' });
  const disp = resolveDispatchOwnership(n, ck, deps);
  if (disp.status === HANDLE_OWNED) return pack(HANDLE_OWNED, disp.reason, { kind_hint: 'dispatch' });

  if (
    task.status === HANDLE_NOT_OWNED ||
    run.status === HANDLE_NOT_OWNED ||
    disp.status === HANDLE_NOT_OWNED
  ) {
    return pack(HANDLE_NOT_OWNED, 'foreign_id');
  }
  return pack(HANDLE_UNKNOWN, 'id_not_in_registry');
}

/**
 * Page ids are not tracked in bridge ownership stores — fail closed always
 * unless explicitly listed in deps.ownedPageIds (tests).
 */
export function resolvePageOwnership(pageId, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const id = normalizeOpaqueId(pageId);
  if (deps.ownedPageIds) {
    const owned = new Set(
      [...deps.ownedPageIds].map((p) => normalizeOpaqueId(p)).filter(Boolean),
    );
    if (id && owned.has(id)) {
      return {
        status: HANDLE_OWNED,
        verdict: HANDLE_OWNED,
        pageId: id,
        handle: null,
        clientKey: ck,
        reason: 'client_owned',
      };
    }
  }
  return {
    status: HANDLE_UNKNOWN,
    verdict: HANDLE_UNKNOWN,
    pageId: id,
    handle: null,
    clientKey: ck,
    reason: id ? 'page_not_in_registry' : 'missing_or_malformed_page',
  };
}

/**
 * Repo selectors fail closed unless listed in deps.ownedRepos.
 */
export function resolveRepoOwnership(repo, clientKey, deps = {}) {
  const ck = clientKey == null ? '' : String(clientKey);
  const id = normalizeOpaqueId(repo);
  if (deps.ownedRepos) {
    const owned = new Set(
      [...deps.ownedRepos].map((p) => normalizeOpaqueId(p)).filter(Boolean),
    );
    if (id && owned.has(id)) {
      return {
        status: HANDLE_OWNED,
        verdict: HANDLE_OWNED,
        repo: id,
        handle: null,
        clientKey: ck,
        reason: 'client_owned',
      };
    }
  }
  return {
    status: HANDLE_UNKNOWN,
    verdict: HANDLE_UNKNOWN,
    repo: id,
    handle: null,
    clientKey: ck,
    reason: id ? 'repo_not_in_registry' : 'missing_or_malformed_repo',
  };
}

/**
 * LEGACY name kept for importers/tests. Content-key blocklists are no longer
 * the redaction strategy (NAS-252 inversion B). Prefer INVENTORY_ALLOWLIST_KEYS
 * + isInventoryAllowlistKey. This array remains only so older effect helpers
 * that scan for known PTY field names still compile; redaction does not use it
 * as a deny list.
 */
export const TERMINAL_CONTENT_KEYS = Object.freeze([
  'preview',
  'scrollback',
  'buffer',
  'buffers',
  'buffersByLeafId',
  'scrollbackRefsByLeafId',
  'output',
  'lines',
  'tail',
  'snapshot',
  'text',
  'content',
  'body',
  'chunk',
  'chunks',
  'data',
  // retained for findTerminalContentKeys effect helpers / older tests
  'preamble',
  'spec',
  'objective',
  'payload',
  'stdout',
  'stderr',
  'prompt',
]);

const TERMINAL_CONTENT_KEY_SET = new Set(
  TERMINAL_CONTENT_KEYS.map((k) => String(k).toLowerCase()),
);

/**
 * Inventory-only keys allowed through on nodes that are NOT positively owned.
 * Everything else is stripped (NAS-252 inversion B — allowlist, not blocklist).
 * Identifiers, handles, ids, states, booleans, counts, timestamps, branch.
 * Deliberately excludes title/worktreePath/path on non-owned rows (P1-4).
 */
export const INVENTORY_ALLOWLIST_KEYS = Object.freeze([
  // handles / identity
  'handle',
  'terminalhandle',
  'terminal_handle',
  'assignee_handle',
  'assigneehandle',
  'from_handle',
  'fromhandle',
  'to_handle',
  'tohandle',
  'coordinator_handle',
  'coordinatorhandle',
  'created_by_terminal_handle',
  'sender_handle',
  'senderhandle',
  'worker_handle',
  'workerhandle',
  // ids
  'id',
  'ids',
  'dispatchid',
  'dispatch_id',
  'taskid',
  'task_id',
  'runid',
  'run_id',
  'pageid',
  'page_id',
  'tabid',
  'tab_id',
  'leafid',
  'leaf_id',
  'ptyid',
  'pty_id',
  'worktreeid',
  'worktree_id',
  'incarnationid',
  'incarnation_id',
  'paneruntimeid',
  'pane_runtime_id',
  'messageid',
  'message_id',
  'deliveryid',
  'delivery_id',
  'gateid',
  'gate_id',
  'clientkey',
  'client_key',
  'sessionid',
  'session_id',
  // state / status / booleans
  'state',
  'status',
  'connected',
  'writable',
  'orphaned',
  'ok',
  'error',
  'code',
  'ready',
  'active',
  'enabled',
  'disabled',
  'success',
  'failed',
  'pending',
  'terminalstate',
  'terminal_state',
  // counts / numbers
  'count',
  'counts',
  'total',
  'limit',
  'offset',
  'index',
  'cursor',
  'length',
  'size',
  'generation',
  'epoch',
  'renderergraphepoch',
  'renderer_graph_epoch',
  // timestamps
  'at',
  'ts',
  'time',
  'timestamp',
  'createdat',
  'created_at',
  'updatedat',
  'updated_at',
  'lastoutputat',
  'last_output_at',
  'lastactivityat',
  'last_activity_at',
  'dispatchedat',
  'dispatched_at',
  'startedat',
  'started_at',
  'endedat',
  'ended_at',
  // branch/name/source/agent: recon on foreign nodes — NOT inventory by default.
  // structural envelope keys that are not content bodies
  'result',
  'results',
  'terminals',
  'terminal',
  'worktrees',
  'worktree',
  'dispatches',
  'dispatch',
  'tasks',
  'task',
  'runs',
  'run',
  'messages',
  'message',
  'workers',
  'worker',
  'items',
  'rows',
  'list',
  'data', // only kept as structural when parent is owned? NO — data is content.
  // wait — 'data' removed below
  'envelope',
  'meta',
  'pagination',
  'pageinfo',
  'page_info',
  'nextcursor',
  'next_cursor',
  'hasmore',
  'has_more',
  'type',
  'kind',
  // name/agent/model/source/branch stripped on non-owned (recon). Not listed.
  'role',
  'priority',
  'phase',
  'outcome',
  'version',
  'schema',
  'assignee_pane_key',
  'assigneepanekey',
  'coordinator_pane_key',
  'coordinatorpanekey',
  'pane_key',
  'panekey',
]);

// Remove structural 'data' — treat as content on non-owned nodes.
const _inv = INVENTORY_ALLOWLIST_KEYS.filter((k) => k !== 'data');
const INVENTORY_ALLOWLIST_KEY_SET = new Set(_inv);

/**
 * True when a property name may pass on a non-owned node (case-insensitive).
 * @param {unknown} key
 */
export function isInventoryAllowlistKey(key) {
  return INVENTORY_ALLOWLIST_KEY_SET.has(String(key || '').toLowerCase());
}

/**
 * Legacy helper: true when key is in the old content-key list.
 * Prefer !isInventoryAllowlistKey for new code.
 * @param {unknown} key
 */
export function isTerminalContentKey(key) {
  return TERMINAL_CONTENT_KEY_SET.has(String(key || '').toLowerCase());
}

/**
 * Deep-scan for keys that would be stripped on a non-owned node
 * (i.e. not inventory-allowlisted). Effect assertion helper.
 * @param {unknown} value
 * @param {string[]} [found]
 * @param {WeakSet<object>} [seen]
 * @returns {string[]} lowercased keys found
 */
export function findNonInventoryKeys(value, found = [], seen = new WeakSet()) {
  if (value == null) return found;
  if (typeof value === 'string') return found;
  if (typeof value !== 'object') return found;
  if (seen.has(value)) return found;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const v of value) findNonInventoryKeys(v, found, seen);
    return found;
  }
  for (const [k, v] of Object.entries(value)) {
    if (!isInventoryAllowlistKey(k)) found.push(String(k).toLowerCase());
    // still recurse into allowlisted structural containers
    findNonInventoryKeys(v, found, seen);
  }
  return found;
}

/**
 * Deep-scan a value for any legacy content-bearing own-key (effect assertion).
 * Also flags known secret-class fields even under the new allowlist model.
 * @param {unknown} value
 * @param {string[]} [found]
 * @param {WeakSet<object>} [seen]
 * @returns {string[]} lowercased keys found
 */
export function findTerminalContentKeys(value, found = [], seen = new WeakSet()) {
  if (value == null) return found;
  if (typeof value === 'string') return found;
  if (typeof value !== 'object') return found;
  if (seen.has(value)) return found;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const v of value) findTerminalContentKeys(v, found, seen);
    return found;
  }
  for (const [k, v] of Object.entries(value)) {
    const lk = String(k).toLowerCase();
    if (isTerminalContentKey(k) || !isInventoryAllowlistKey(k)) {
      // Only report as content-key hit when it is a known secret class OR
      // non-inventory. For HELD item 7 compatibility, report legacy content keys
      // and also non-inventory keys that look like bodies.
      if (isTerminalContentKey(k)) found.push(lk);
      else if (
        lk === 'preamble' ||
        lk === 'spec' ||
        lk === 'objective' ||
        lk === 'payload' ||
        lk === 'title' ||
        lk === 'worktreepath' ||
        lk === 'worktree_path' ||
        lk === 'path' ||
        lk === 'stdout' ||
        lk === 'stderr' ||
        lk === 'prompt' ||
        lk === 'input' ||
        lk === 'blocks'
      ) {
        found.push(lk);
      }
    }
    findTerminalContentKeys(v, found, seen);
  }
  return found;
}

function buildOwnedHandleSet(ownedHandles) {
  const owned = new Set();
  for (const h of ownedHandles || []) {
    const n = normalizeTerminalHandle(h);
    if (n) owned.add(n);
  }
  return owned;
}

/**
 * Extract any terminal-handle-shaped identity from a node.
 * Looks at handle / terminalHandle / assignee_handle / from_handle / to_handle /
 * coordinator_handle / created_by_terminal_handle / nested terminal.handle.
 * @param {object} node
 * @returns {string|null}
 */
function nodeTerminalHandle(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  const keys = [
    'handle',
    'terminalHandle',
    'terminal_handle',
    'assignee_handle',
    'assigneeHandle',
    'from_handle',
    'fromHandle',
    'to_handle',
    'toHandle',
    'coordinator_handle',
    'coordinatorHandle',
    'created_by_terminal_handle',
    'createdByTerminalHandle',
    'sender_handle',
    'senderHandle',
    'worker_handle',
    'workerHandle',
  ];
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(node, k)) {
      const n = normalizeTerminalHandle(node[k]);
      if (n) return n;
    }
  }
  if (
    node.terminal &&
    typeof node.terminal === 'object' &&
    !Array.isArray(node.terminal) &&
    Object.prototype.hasOwnProperty.call(node.terminal, 'handle')
  ) {
    return normalizeTerminalHandle(node.terminal.handle);
  }
  return null;
}

/**
 * Keys that are content-ish path/title metadata stripped on non-owned inventory
 * rows (P1-4) while HELD item 7 still keeps them on owned rows.
 */
const NON_OWNED_STRIP_EXTRA = new Set([
  'title',
  'worktreepath',
  'worktree_path',
  'path',
  'cwd',
  'directory',
  'display_name',
  'displayname',
  'displayname',
  'branch',
  'name',
  'source',
  'agent',
  'model',
  'message', // error.message recon/stack-adjacent
  'stack',
].map((k) => k.toLowerCase()));

/**
 * Recursive ownership content redaction (NAS-252 inversion B).
 *
 * Walk the ENTIRE value. On every object node:
 *   - decide ownership from any handle-shaped field on the node
 *   - if positively owned → keep all keys, recurse (children re-decide)
 *   - otherwise → keep ONLY inventory-allowlist keys (and recurse into them);
 *     strip title/path on non-owned rows; inherit parent decision when the
 *     node itself carries no resolvable handle (default strip)
 *
 * @param {unknown} payload
 * @param {Iterable<string>|Set<string>} ownedHandles
 * @param {WeakMap<object, unknown>} [memo]
 * @param {boolean} [parentOwned=false]
 * @returns {unknown}
 */
export function redactOwnershipContent(
  payload,
  ownedHandles,
  memo = new WeakMap(),
  parentOwned = false,
) {
  if (payload == null || typeof payload !== 'object') return payload;
  if (memo.has(payload)) return memo.get(payload);

  const owned = ownedHandles instanceof Set
    ? ownedHandles
    : buildOwnedHandleSet(ownedHandles);

  if (Array.isArray(payload)) {
    const arr = [];
    memo.set(payload, arr);
    for (const item of payload) {
      // Bare strings under a non-owned parent are content, not inventory.
      if (typeof item === 'string' && parentOwned !== true) {
        continue; // strip
      }
      arr.push(redactOwnershipContent(item, owned, memo, parentOwned));
    }
    return arr;
  }

  const handle = nodeTerminalHandle(payload);
  let keepContent;
  if (handle) {
    keepContent = owned.has(handle);
  } else {
    // No resolvable handle on this node → inherit parent; default strip.
    keepContent = parentOwned === true;
  }

  /** @type {Record<string, unknown>} */
  const out = {};
  memo.set(payload, out);

  for (const [k, v] of Object.entries(payload)) {
    const lk = String(k).toLowerCase();
    if (keepContent) {
      out[k] = redactOwnershipContent(v, owned, memo, true);
      continue;
    }
    // Non-owned: inventory allowlist only. Title/path stripped even if listed.
    if (NON_OWNED_STRIP_EXTRA.has(lk)) continue;
    if (!isInventoryAllowlistKey(k)) continue;
    out[k] = redactOwnershipContent(v, owned, memo, false);
  }
  return out;
}

/**
 * @deprecated shape-specific path — thin wrapper over redactOwnershipContent
 * kept so existing imports keep working. Prefer redactOwnershipContent.
 */
export function redactTerminalListPayload(payload, ownedHandles) {
  return redactOwnershipContent(payload, ownedHandles);
}

/**
 * Worktree rows have no handle; strip to inventory on every node.
 */
export function redactWorktreeListPayload(payload) {
  return redactOwnershipContent(payload, []);
}

/** Diagnostic returned when stdout/stderr cannot be JSON-walked. */
export const UNWALKABLE_OUTPUT_NOTE =
  'output withheld: response was not structurally walkable (unparseable, truncated, binary, or non-JSON)';

/**
 * @deprecated Deleted fallback rewriter. Kept as a thin fail-closed stub so
 * older importers do not crash; always returns the withhold diagnostic.
 * Do not repair regex redaction — force---json + envelope walk is the path.
 */
export function redactTerminalListHumanStdout(_text, _ownedHandles) {
  return UNWALKABLE_OUTPUT_NOTE;
}

/**
 * Try to parse a CLI text field into a JSON value worth walking.
 * @param {unknown} raw
 * @returns {{ ok: true, value: unknown } | { ok: false }}
 */
function tryParseWalkableJson(raw) {
  if (typeof raw !== 'string' || !raw) return { ok: false };
  // Non-UTF8 replacement characters → treat as unwalkable binary-ish text.
  if (raw.includes('\uFFFD')) return { ok: false };
  // NULs / obvious binary
  if (raw.includes('\0')) return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // Truncated / partial JSON is not walkable.
    return { ok: false };
  }
}

/**
 * Content-based ownership redaction for action=cli responses (NAS-250/252).
 * Mutates `described` in place and returns it.
 *
 * Happy path: force---json envelope/JSON stdout → structural walk.
 * Fallback: if a field cannot be parsed and walked, WITHHOLD the body
 * (exit code preserved) rather than regex-rewrite human text.
 *
 * @param {object} described
 * @param {Iterable<string>|Set<string>} ownedHandles
 * @returns {object}
 */
function redactTextField(raw, ownedHandles) {
  if (typeof raw !== 'string' || !raw) return raw;
  const parsed = tryParseWalkableJson(raw);
  if (parsed.ok) {
    return JSON.stringify(redactOwnershipContent(parsed.value, ownedHandles));
  }
  return null; // signal withhold to caller
}

function withholdField(described, field) {
  const raw = described[field];
  if (typeof raw !== 'string' || !raw) return;
  described[field] = UNWALKABLE_OUTPUT_NOTE;
  if (described.output_withheld !== true) {
    described.output_withheld = true;
    described.output_withheld_reason = 'unwalkable';
  }
}

export function applyOwnershipListRedaction(described, ownedHandles) {
  if (!described || typeof described !== 'object') return described;

  if (described.envelope && typeof described.envelope === 'object') {
    described.envelope = redactOwnershipContent(described.envelope, ownedHandles);
  }

  // stderr never carries a trusted walkable inventory envelope for our purposes:
  // withhold rather than regex-rewrite (error: SECRET, banners, …).
  if (typeof described.stderr === 'string' && described.stderr) {
    const sp = tryParseWalkableJson(described.stderr);
    if (sp.ok) {
      described.stderr = JSON.stringify(redactOwnershipContent(sp.value, ownedHandles));
    } else {
      withholdField(described, 'stderr');
    }
  }
  if (typeof described.stderrTail === 'string' && described.stderrTail) {
    const sp = tryParseWalkableJson(described.stderrTail);
    if (sp.ok) {
      described.stderrTail = JSON.stringify(redactOwnershipContent(sp.value, ownedHandles));
    } else {
      withholdField(described, 'stderrTail');
    }
  }

  if (typeof described.stdout === 'string' && described.stdout) {
    const walked = redactTextField(described.stdout, ownedHandles);
    if (walked == null) {
      // Fail closed: unparseable/human/binary stdout is withheld.
      // Legitimate owned human output still works when force---json produced
      // a walkable envelope (envelope path above); only WITHHOLD when the
      // payload could carry foreign content and could not be walked.
      withholdField(described, 'stdout');
    } else {
      described.stdout = walked;
    }
  }

  return described;
}


/** Fields that identify who owns a dispatch and where it runs. */
export const OWNERSHIP_IDENTITY_FIELDS = Object.freeze(['clientKey', 'terminalHandle', 'runId', 'taskId', 'launchId', 'launchGen']);
/** Identity fields that can only be set when a row is created. */
export const LAUNCH_IDENTITY_FIELDS = Object.freeze(['launchId', 'launchGen']);

/**
 * Merge the dispatches this process just bound into the latest verified
 * durable ownership rows (read under the store lock).
 *
 * Only `changedRows` are merged — never the whole in-memory snapshot — so a
 * process cannot resubmit stale copies of rows another process has since
 * updated (e.g. turn a `released` row back into `running`).
 *
 * A durable row always wins. If a changed row names the same dispatchId with a
 * different identity (clientKey, terminalHandle, runId or taskId), it is a
 * conflict: the durable row is kept whole and the id is reported, so one
 * client can never be bound to another client's terminal. Same identity →
 * only fields the durable row lacks are filled in. Lifecycle only moves
 * forward: a changed row with status `released` releases the durable row
 * (a real, owner-checked release), and nothing ever turns `released` back
 * into another status.
 *
 * @param {object|Array|null} durablePayload  verified payload, or null when the store is absent
 * @param {object[]} changedRows               rows to add (normally one)
 * @returns {{ bindings: object[], added: string[], conflicts: string[], unchanged: string[],
 *   updated: string[], released: string[], conflictRows: Record<string, object> }}
 */
export function mergeOwnershipBindings(durablePayload, changedRows) {
  const durable = Array.isArray(durablePayload?.bindings)
    ? durablePayload.bindings
    : Array.isArray(durablePayload)
      ? durablePayload
      : [];
  const byId = new Map();
  for (const b of durable) {
    if (!b || typeof b !== 'object' || b.dispatchId == null || !b.clientKey) continue;
    byId.set(String(b.dispatchId), { ...b });
  }
  const added = [];
  const conflicts = [];
  const unchanged = [];
  const updated = [];
  const released = [];
  /** @type {Record<string, object>} */
  const conflictRows = {};
  const norm = (v) => (v == null || v === '' ? null : String(v));
  for (const b of changedRows || []) {
    if (!b || b.dispatchId == null || !b.clientKey) continue;
    const id = String(b.dispatchId);
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, { ...b, dispatchId: id });
      added.push(id);
      continue;
    }
    const clash = OWNERSHIP_IDENTITY_FIELDS.some((f) => {
      const p = norm(prev[f]);
      const n = norm(b[f]);
      return p !== null && n !== null && p !== n;
    }) || norm(prev.clientKey) !== norm(b.clientKey) ||
      // A launch identity is never filled into an existing row (design §5):
      // a legacy dispatch must not turn into a protocol-3 launch.
      LAUNCH_IDENTITY_FIELDS.some((f) => norm(prev[f]) === null && norm(b[f]) !== null);
    if (clash) {
      conflicts.push(id);
      conflictRows[id] = { ...prev };
      continue;
    }
    const filled = { ...prev };
    let changed = false;
    for (const [k, v] of Object.entries(b)) {
      if (k === 'status' || k === 'releasedAt' || k === 'lifecycle') continue;
      if ((filled[k] === undefined || filled[k] === null) && v !== undefined && v !== null) {
        filled[k] = v;
        changed = true;
      }
    }
    // Monotonic evidence of the same launch (identity clash excluded above):
    // a committed install, and teardown facts, only ever become true.
    if (b.workerCapabilityMinted === true && prev.workerCapabilityMinted !== true) {
      filled.workerCapabilityMinted = true;
      changed = true;
    }
    if (b.stop && typeof b.stop === 'object' && prev.stop && typeof prev.stop === 'object') {
      const stop = {
        ...prev.stop,
        revoked: prev.stop.revoked === true || b.stop.revoked === true,
        closed: prev.stop.closed === true || b.stop.closed === true,
      };
      if (stop.revoked !== prev.stop.revoked || stop.closed !== prev.stop.closed) {
        filled.stop = stop;
        changed = true;
      }
    }
    const nextLifecycle = advanceLifecycle(prev.lifecycle, b.lifecycle);
    if (nextLifecycle && nextLifecycle !== prev.lifecycle) {
      filled.lifecycle = nextLifecycle;
      changed = true;
    }
    if (b.status === 'released' && prev.status !== 'released') {
      filled.status = 'released';
      filled.releasedAt = b.releasedAt || new Date().toISOString();
      changed = true;
      released.push(id);
    }
    byId.set(id, filled);
    if (changed) updated.push(id);
    else unchanged.push(id);
  }
  return { bindings: [...byId.values()], added, conflicts, unchanged, updated, released, conflictRows };
}
