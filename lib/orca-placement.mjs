/**
 * Where Orca puts things the bridge needs to find: the worker's agent
 * terminal after `worktree create --agent`, and the worktree the bridge's
 * own coordinator tab should live in.
 *
 * Pure: no I/O, no Orca calls. server.mjs supplies the envelopes.
 */

/** `--surface terminal`: start the agent in a terminal, not as a chat (Orca ≥1.4). */
export const AGENT_SURFACE_ARGS = Object.freeze(['--surface', 'terminal']);

function str(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

/**
 * The agent terminal handle from a `worktree create --agent … --json` result.
 *
 * Orca 1.4.x reports the launch as `result.launch.outcome` ({ kind, handle });
 * older builds used `agentTerminalHandle` or `startupTerminal.handle`. A chat
 * launch (`kind: "chat"`) has no terminal, so it yields no handle.
 *
 * @param {object} result envelope.result of worktree create
 * @returns {string}
 */
export function worktreeCreateAgentHandle(result) {
  const r = result && typeof result === 'object' ? result : {};
  const outcome = r.launch && typeof r.launch === 'object' ? r.launch.outcome : null;
  if (outcome && typeof outcome === 'object') {
    const kind = str(outcome.kind);
    if (!kind || kind === 'terminal') {
      const h = str(outcome.handle) || str(outcome.terminalHandle);
      if (h) return h;
    }
  }
  return (
    str(r.agentTerminalHandle) ||
    str(r.startupTerminal?.handle) ||
    str(r.handle) ||
    ''
  );
}

/**
 * How Orca launched the agent ("terminal", "chat", …) or null when it does not say.
 * @param {object} result
 */
export function worktreeCreateLaunchKind(result) {
  const kind = str(result?.launch?.outcome?.kind) || str(result?.launch?.receipt?.mode);
  return kind || null;
}

/** Worktree path/id from a worktree create result (1.4.x nests them under `worktree`). */
export function worktreeCreateLocation(result) {
  const r = result && typeof result === 'object' ? result : {};
  return {
    path: str(r.path) || str(r.worktree?.path) || null,
    id: str(r.id) || str(r.worktree?.id) || null,
  };
}

/**
 * True when Orca refused the command only because it does not know `flag`
 * (an older Orca). Such a refusal happens while parsing argv, before anything
 * is created, so retrying without the flag is safe.
 *
 * @param {object} described runJson result
 * @param {string} flag e.g. "--surface"
 */
export function isUnknownFlagRejection(described, flag) {
  const err = described?.envelope?.error;
  if (!err || typeof err !== 'object') return false;
  if (err.code !== 'invalid_argument') return false;
  const msg = String(err.message || '');
  const escaped = flag.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  return new RegExp(`unknown (flag|option)\\s+${escaped}(?![\\w-])`, 'i').test(msg);
}

/** Repo / worktree selector → `path:` selector for an absolute path, else null. */
function pathSelector(sel) {
  const s = str(sel);
  if (!s) return null;
  if (s.startsWith('path:')) return s.length > 5 ? s : null;
  if (s.startsWith('/')) return `path:${s}`;
  return null;
}

/**
 * Find a repo from `orca repo list` by a dispatch repo selector
 * (`name:<displayName>`, `id:<repoId>`, or a bare name / id).
 *
 * @param {string} selector
 * @param {Array<{id?:string, path?:string, displayName?:string}>} repos
 */
export function findRepo(selector, repos) {
  const s = str(selector);
  if (!s || !Array.isArray(repos)) return null;
  let want = s;
  let field = null;
  const m = /^(name|id|repo):(.+)$/.exec(s);
  if (m) {
    field = m[1] === 'id' ? 'id' : (m[1] === 'name' ? 'displayName' : null);
    want = m[2].trim();
  }
  const match = (r) => {
    if (!r || typeof r !== 'object') return false;
    if (field) return str(r[field]) === want;
    return str(r.displayName) === want || str(r.id) === want;
  };
  return repos.find(match) || null;
}

/**
 * Worktree selector for a new coordinator tab.
 *
 * Order: ORCA_BRIDGE_DEFAULT_REPO (operator choice) → the repo the caller is
 * dispatching into → nothing. Never "the first worktree Orca lists": that is
 * whatever project happens to sort first (an unrelated repository).
 *
 * @param {{ defaultRepo?: string, hintRepo?: string, hintKind?: 'repo'|'worktree', repos?: Array<object> }} input
 * @returns {{ selector: string, source: 'default_repo'|'dispatch_repo'|'dispatch_worktree' } | null}
 */
export function coordinatorWorktreeSelector({ defaultRepo, hintRepo, hintKind = 'repo', repos } = {}) {
  const dflt = str(defaultRepo);
  if (dflt) {
    const sel = pathSelector(dflt)
      || (dflt.includes(':') ? dflt : null)
      || (() => { const r = findRepo(dflt, repos); return r?.path ? `path:${r.path}` : dflt; })();
    return { selector: sel, source: 'default_repo' };
  }
  const hint = str(hintRepo);
  if (hint && hintKind === 'worktree') {
    // worktree:"current" names a worktree, not a repo: use it the way the
    // worker's own terminal create does, never look it up in the repo list.
    return { selector: currentWorktreeSelector(hint), source: 'dispatch_worktree' };
  }
  if (hint) {
    const direct = pathSelector(hint);
    if (direct) return { selector: direct, source: 'dispatch_repo' };
    const r = findRepo(hint, repos);
    if (r?.path) return { selector: `path:${r.path}`, source: 'dispatch_repo' };
  }
  return null;
}

/**
 * `--worktree` selector for a worktree:"current" dispatch: a typed selector
 * (path:/id:/name:) as given, anything else as a path.
 */
export function currentWorktreeSelector(sel) {
  const s = str(sel);
  if (!s) return null;
  return /^(path|id|name):/.test(s) ? s : `path:${s}`;
}

/** Whether resolving the hint needs `orca repo list` (a repo that is not already a path). */
export function hintNeedsRepoList(hintRepo, hintKind = 'repo') {
  const h = str(hintRepo);
  return hintKind !== 'worktree' && Boolean(h) && !pathSelector(h);
}
