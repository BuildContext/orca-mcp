/**
 * Remote orchestrator adapter (opt-in): lets a coordinator that is NOT an Orca
 * session (e.g. a cloud Claude talking to this bridge over MCP) act as the
 * orchestrator of the rhnk-to `orchestration-hindsight` scheme.
 *
 * The bridge never builds `orca` argv here. It runs the scheme's own scripts
 * on this host with a fixed, structured surface:
 *
 *   action=orch → node <hsDir>/orchestration-hindsight/scripts/orch.mjs <command> …
 *   action=hs   → <akv> run --env-file … -- node <hsDir>/hindsight-tools/hs.mjs <command> …
 *
 * Only orchestrator commands are exposed (preflight, plan-section, run-init,
 * start, log, ask, pr-loop; hs brief, recall, sync-run). Owner/coordinator
 * commands stay out on purpose: launch, handoff, owner-run, hs note, digest,
 * apply, audit. Every value is validated against a per-field grammar, no value
 * may start with "-" and free text never becomes a flag. Long text (brief,
 * plan, run file, itog) is staged into 0600 files under the bridge state dir
 * and removed after the call.
 *
 * Disabled unless ORCA_BRIDGE_HS_DIR points at a dev-tools clone on main.
 * Pure helpers only (no process I/O at import time) so they stay testable.
 */

import path from 'node:path';

export const HS_ORCH_COMMANDS = Object.freeze({
  orch: Object.freeze(['preflight', 'plan-section', 'run-init', 'start', 'log', 'ask', 'pr-loop']),
  hs: Object.freeze(['brief', 'recall', 'sync-run']),
});

/** Never exposed, even if someone adds a command name above by mistake. */
export const HS_ORCH_FORBIDDEN = Object.freeze([
  'launch', 'handoff', 'owner-run', 'note', 'digest', 'apply', 'audit', 'eval',
]);

const TEXT_MAX = 200_000;
const LINE_MAX = 2_000;

const RE = Object.freeze({
  preset: /^[a-z0-9_-]{1,40}$/,
  role: /^(worker|reviewer)$/,
  wtName: /^[A-Za-z0-9._-]{1,80}$/,
  repoSelector: /^name:[A-Za-z0-9._-]{1,100}$/,
  gitRef: /^[A-Za-z0-9._/-]{1,200}$/,
  effort: /^[a-z]{2,12}$/,
  fallback: /^[1-9]$/,
  host: /^[A-Za-z0-9._-]{1,64}$/,
  worktree: /^(branch|id|path):[^\s]{1,300}$/,
  dispatch: /^ctx_[A-Za-z0-9_-]{1,80}$/,
  task: /^task_[A-Za-z0-9_-]{1,80}$/,
  runFile: /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9.-]{0,120}\.md$/,
  session: /^orca_session_id:[A-Za-z0-9._-]{1,100}$/,
  term: /^term_[A-Za-z0-9._-]{1,120}$/,
  planId: /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,30}$/u,
  status: /^[^=\s|]{1,60}=[^\n|]{1,120}$/u,
  ghRepo: /^rhnk-to\/[A-Za-z0-9._-]{1,100}$/,
  pr: /^[1-9][0-9]{0,6}$/,
  sha: /^[0-9a-f]{7,40}$/,
  method: /^(squash|merge)$/,
  item: /^[^=\s|]{1,60}$/u,
  repoName: /^[A-Za-z0-9._-]{1,100}$/,
  repoList: /^[A-Za-z0-9._-]{1,100}(,[A-Za-z0-9._-]{1,100}){0,9}$/,
});

export class HsOrchInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HsOrchInputError';
    this.code = 'hs_orch_bad_input';
  }
}

function bad(msg) {
  throw new HsOrchInputError(msg);
}

/**
 * Bridge config from env. null = adapter disabled.
 * @param {Record<string,string|undefined>} env
 * @param {{ stateDir: string, platform?: string }} opts
 */
export function resolveHsOrchConfig(env = {}, { stateDir, platform = process.platform } = {}) {
  const raw = String(env.ORCA_BRIDGE_HS_DIR || '').trim();
  if (!raw) return null;
  if (!path.isAbsolute(raw)) {
    return { enabled: false, error: `ORCA_BRIDGE_HS_DIR must be an absolute path, got "${raw}"` };
  }
  const hsDir = path.resolve(raw);
  const orchDir = path.resolve(String(env.ORCA_BRIDGE_HS_ORCH_DIR || '').trim() || path.join(hsDir, 'orchestration'));
  const logDir = String(env.ORCA_BRIDGE_HS_RUNLOG_DIR || '').trim();
  const coordinator = String(env.ORCA_BRIDGE_HS_COORDINATOR || '').trim();
  if (coordinator && !RE.session.test(coordinator)) {
    return { enabled: false, error: `ORCA_BRIDGE_HS_COORDINATOR must be orca_session_id:<id>, got "${coordinator}"` };
  }
  return {
    enabled: true,
    hsDir,
    orchDir,
    runlogDir: logDir ? path.resolve(logDir) : `${hsDir}-runlog`,
    orchScript: path.join(hsDir, 'orchestration-hindsight', 'scripts', 'orch.mjs'),
    hsScript: path.join(hsDir, 'hindsight-tools', 'hs.mjs'),
    refs: [
      path.join(hsDir, 'hindsight-tools', 'hindsight.refs'),
      path.join(hsDir, 'hindsight-tools', 'hindsight-access.refs'),
    ],
    akv: String(env.ORCA_BRIDGE_HS_AKV || '').trim() || (platform === 'linux' ? 'rhnk-akv' : 'akv'),
    coordinator: coordinator || null,
    stageDir: path.join(stateDir || '.', 'hs-orch'),
  };
}

function str(params, key, { re, required = false, max = LINE_MAX, multiline = false, label } = {}) {
  const v = params[key];
  const name = label || key;
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
    if (required) bad(`params.${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string' && typeof v !== 'number') bad(`params.${name} must be a string`);
  const s = String(v);
  if (s.length > max) bad(`params.${name} is longer than ${max} characters`);
  if (s.includes('\u0000')) bad(`params.${name} contains NUL`);
  if (!multiline && /[\r\n]/.test(s)) bad(`params.${name} must be one line`);
  if (/^\s*-/.test(s) && !multiline) bad(`params.${name} must not start with "-"`);
  if (re && !re.test(s)) bad(`params.${name} has an invalid value "${s.slice(0, 80)}"`);
  if (re && s.includes('..')) bad(`params.${name} must not contain ".."`);
  return s;
}

function onlyKeys(params, allowed, cmd) {
  const extra = Object.keys(params).filter((k) => !allowed.includes(k));
  if (extra.length) bad(`${cmd}: unknown params ${extra.join(', ')} (allowed: ${allowed.join(', ') || 'none'})`);
}

/** Free text placed after "--" so it can never be read as a flag. */
function textArg(s) {
  return ['--', s];
}

/**
 * Build the invocation for one call. Pure: returns argv for the script plus the
 * files to stage (absolute paths are filled in by the caller via `stage`).
 *
 * @param {'orch'|'hs'} tool
 * @param {string} command
 * @param {Record<string, unknown>} params
 * @param {{ stage: (kind: string, text: string) => string, cfg: object }} deps
 * @returns {{ tool: string, command: string, argv: string[], timeoutMs: number, json?: boolean, mutating: boolean }}
 */
/**
 * Command and params of an orch/hs call. Clients whose cached tool schema has
 * no `command`/`params` fields can send them positionally in `args`:
 * args = ["<command>"] or ["<command>", "<params as a JSON object>"].
 * Explicit `command` / `params` win. Validation is unchanged: the result goes
 * through buildHsOrchInvocation like any other call.
 * @returns {{ command: unknown, params: unknown }}
 */
export function resolveHsOrchRequest(a = {}) {
  const hasCommand = a.command != null && String(a.command).trim() !== '';
  const args = a.args;
  if (args == null) return { command: a.command, params: a.params };
  if (!Array.isArray(args) || !args.every((x) => typeof x === 'string')) {
    bad('args must be an array of strings: ["<command>"] or ["<command>", "<params JSON object>"]');
  }
  if (hasCommand) return { command: a.command, params: a.params };
  if (args.length === 0) return { command: a.command, params: a.params };
  if (args.length > 2) {
    bad(`args takes at most 2 items (command, params JSON); got ${args.length}`);
  }
  let params = a.params;
  if (params == null && args.length === 2) {
    let parsed;
    try {
      parsed = JSON.parse(args[1]);
    } catch {
      bad('args[1] must be the params as a JSON object, e.g. {"preset":"hs"}; it is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      bad('args[1] must be the params as a JSON object, e.g. {"preset":"hs"}');
    }
    params = parsed;
  }
  return { command: args[0], params };
}

/**
 * Before `orch preflight`: bring a detached, clean orchestration tree up to
 * origin/main. orch preflight accepts a detached tree only when HEAD equals
 * origin/main exactly, and every `orch log` pushes to origin/main, so such a
 * tree goes stale between preflights. A tree on a branch, with local changes,
 * or that is not a git tree is left alone (preflight reports it as before).
 * @param {string} dir orchestration dir (any path inside the tree)
 * @param {(args: string[], opts?: { timeoutMs?: number }) => Promise<{ code: number, stdout: string, stderr: string }>} git
 * @returns {Promise<{ refreshed: boolean, reason?: string, from?: string, to?: string, error?: string }>}
 */
export async function refreshDetachedOrchDir(dir, git) {
  const head = await git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD']);
  if (head.code !== 0) return { refreshed: false, reason: 'not_a_git_tree' };
  if (head.stdout.trim() !== 'HEAD') return { refreshed: false, reason: 'on_branch' };
  const status = await git(['-C', dir, 'status', '--porcelain']);
  if (status.code !== 0) return { refreshed: false, reason: 'status_failed', error: status.stderr.trim().split('\n')[0] };
  if (status.stdout.trim()) return { refreshed: false, reason: 'dirty' };
  const before = (await git(['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  const fetch = await git(['-C', dir, 'fetch', '-q', 'origin', 'main'], { timeoutMs: 60_000 });
  if (fetch.code !== 0) return { refreshed: false, reason: 'fetch_failed', error: fetch.stderr.trim().split('\n')[0] };
  const target = (await git(['-C', dir, 'rev-parse', 'origin/main'])).stdout.trim();
  if (!target) return { refreshed: false, reason: 'no_origin_main' };
  if (target === before) return { refreshed: false, reason: 'up_to_date', to: target.slice(0, 12) };
  const co = await git(['-C', dir, 'checkout', '-q', '--detach', 'origin/main']);
  if (co.code !== 0) return { refreshed: false, reason: 'checkout_failed', error: co.stderr.trim().split('\n')[0] };
  return { refreshed: true, from: before.slice(0, 12), to: target.slice(0, 12) };
}

/**
 * Repo hint for the bridge's sender tab from an `orch start` call: the
 * validated params.repo selector ("name:<repo>"), else null. dispatch gives
 * the same hint; without it a new OAuth client has no place to create its
 * coordinator tab unless ORCA_BRIDGE_DEFAULT_REPO is set.
 */
export function senderRepoHintForOrch(command, params) {
  if (command !== 'start' || !params || typeof params !== 'object') return null;
  const repo = typeof params.repo === 'string' ? params.repo.trim() : '';
  return RE.repoSelector.test(repo) ? repo : null;
}

export function buildHsOrchInvocation(tool, command, params, { stage, cfg }) {
  const t = String(tool || '');
  const cmd = String(command || '').trim();
  if (!HS_ORCH_COMMANDS[t]) bad(`unknown tool "${t}"`);
  if (HS_ORCH_FORBIDDEN.includes(cmd)) {
    bad(`${t} ${cmd} is not available to the remote orchestrator (owner/coordinator only)`);
  }
  if (!HS_ORCH_COMMANDS[t].includes(cmd)) {
    bad(`unknown ${t} command "${cmd}" (allowed: ${HS_ORCH_COMMANDS[t].join(', ')})`);
  }
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  if (params != null && p !== params) bad('params must be an object');
  return t === 'orch' ? buildOrch(cmd, p, stage, cfg) : buildHs(cmd, p, cfg);
}

function buildOrch(cmd, p, stage, cfg) {
  switch (cmd) {
    case 'preflight': {
      onlyKeys(p, ['preset'], cmd);
      const preset = str(p, 'preset', { re: RE.preset });
      return { tool: 'orch', command: cmd, argv: ['preflight', ...(preset ? ['--preset', preset] : [])], timeoutMs: 240_000, mutating: false };
    }
    case 'plan-section': {
      onlyKeys(p, ['plan', 'id'], cmd);
      const plan = str(p, 'plan', { required: true, max: TEXT_MAX, multiline: true });
      const id = str(p, 'id', { required: true, re: RE.planId });
      return { tool: 'orch', command: cmd, argv: ['plan-section', '--file', stage('plan', plan), '--id', id], timeoutMs: 30_000, mutating: false };
    }
    case 'run-init': {
      onlyKeys(p, ['name', 'body'], cmd);
      const name = str(p, 'name', { required: true, re: RE.runFile });
      const body = str(p, 'body', { required: true, max: TEXT_MAX, multiline: true });
      return { tool: 'orch', command: cmd, argv: ['run-init', '--name', name, '--file', stage('run', body)], timeoutMs: 300_000, mutating: true };
    }
    case 'start': {
      onlyKeys(p, ['role', 'brief', 'name', 'repo', 'base', 'preset', 'title', 'effort', 'fallback', 'host', 'worktree', 'retryOf', 'task'], cmd);
      const role = str(p, 'role', { required: true, re: RE.role });
      const brief = str(p, 'brief', { max: TEXT_MAX, multiline: true });
      const flags = [
        ['name', 'name', RE.wtName], ['repo', 'repo', RE.repoSelector], ['base', 'base', RE.gitRef],
        ['preset', 'preset', RE.preset], ['effort', 'effort', RE.effort], ['fallback', 'fallback', RE.fallback],
        ['host', 'host', RE.host], ['worktree', 'worktree', RE.worktree], ['retryOf', 'retry-of', RE.dispatch],
        ['task', 'task', RE.task],
      ];
      const argv = ['start', '--role', role];
      for (const [key, flag, re] of flags) {
        const v = str(p, key, { re });
        if (v !== undefined) argv.push(`--${flag}`, v);
      }
      const title = str(p, 'title', { max: 200 });
      if (title !== undefined) argv.push(`--title=${title}`);
      if (p.retryOf === undefined && brief === undefined) bad('start: params.brief is required (or retryOf + task)');
      if (brief !== undefined) argv.push('--brief', stage('brief', brief));
      argv.push('--json');
      return { tool: 'orch', command: cmd, argv, timeoutMs: 330_000, json: true, mutating: true };
    }
    case 'log': {
      onlyKeys(p, ['run', 'line', 'status', 'row', 'waiting', 'itog'], cmd);
      const run = str(p, 'run', { required: true, re: RE.runFile });
      const ops = ['line', 'status', 'row', 'waiting', 'itog'].filter((k) => p[k] !== undefined && p[k] !== null && p[k] !== '');
      if (ops.length !== 1) bad('log: exactly one of params.line | status | row | waiting | itog');
      const [op] = ops;
      const argv = ['log', '--run', run];
      if (op === 'line') argv.push(`--line=${str(p, 'line', { required: true, max: LINE_MAX, multiline: true }).replace(/\s*\r?\n\s*/g, ' ')}`);
      if (op === 'status') argv.push('--status', str(p, 'status', { required: true, re: RE.status }));
      if (op === 'row') argv.push(`--row=${str(p, 'row', { required: true, max: LINE_MAX })}`);
      if (op === 'waiting') argv.push(`--waiting=${str(p, 'waiting', { required: true, max: LINE_MAX })}`);
      if (op === 'itog') argv.push('--itog-file', stage('itog', str(p, 'itog', { required: true, max: TEXT_MAX, multiline: true })));
      return { tool: 'orch', command: cmd, argv, timeoutMs: 300_000, mutating: true };
    }
    case 'ask': {
      onlyKeys(p, ['run', 'to', 'text'], cmd);
      const run = str(p, 'run', { re: RE.runFile });
      const to = str(p, 'to', { re: RE.session });
      if (run && to) bad('ask: params.run or params.to, not both');
      const text = str(p, 'text', { required: true, max: 20_000, multiline: true });
      // orch ask reads the run file by path (cwd, then <orchDir>/runs), while run-init and log
      // keep it in the runlog tree: pass that file, as hs sync-run does.
      const runFile = run ? path.join(cfg.runlogDir, 'orchestration', 'runs', run) : null;
      const argv = ['ask', ...(runFile ? ['--run', runFile] : []), ...(to ? ['--to', to] : []), ...textArg(text)];
      return { tool: 'orch', command: cmd, argv, timeoutMs: 90_000, mutating: true };
    }
    case 'pr-loop': {
      onlyKeys(p, ['repo', 'pr', 'sha', 'method', 'run', 'nextDispatch', 'nextBody', 'item', 'timeoutMin'], cmd);
      const argv = [
        'pr-loop',
        '--repo', str(p, 'repo', { required: true, re: RE.ghRepo }),
        '--pr', str(p, 'pr', { required: true, re: RE.pr }),
        '--sha', str(p, 'sha', { required: true, re: RE.sha }),
        '--method', str(p, 'method', { re: RE.method }) || 'squash',
        '--run', str(p, 'run', { required: true, re: RE.runFile }),
      ];
      const nd = str(p, 'nextDispatch', { re: RE.dispatch });
      const nb = str(p, 'nextBody', { max: LINE_MAX });
      if (Boolean(nd) !== Boolean(nb)) bad('pr-loop: params.nextDispatch and params.nextBody go together');
      if (nd) argv.push('--next-dispatch', nd, `--next-body=${nb}`);
      const item = str(p, 'item', { re: RE.item });
      if (item) argv.push('--item', item);
      if (p.timeoutMin !== undefined) {
        const n = Number(p.timeoutMin);
        if (!Number.isInteger(n) || n < 5 || n > 240) bad('pr-loop: params.timeoutMin 5..240');
        argv.push('--timeout-min', String(n));
      }
      argv.push('--detach'); // always in the background: the scheme forbids polling CI by hand
      return { tool: 'orch', command: cmd, argv, timeoutMs: 60_000, mutating: true };
    }
    default:
      return bad(`unknown orch command "${cmd}"`);
  }
}

function buildHs(cmd, p, cfg) {
  switch (cmd) {
    case 'brief': {
      onlyKeys(p, ['query', 'repos'], cmd);
      const query = str(p, 'query', { max: 4_000 });
      const repos = str(p, 'repos', { re: RE.repoList });
      const argv = ['brief', ...(repos ? ['--repos', repos] : []), ...(query ? textArg(query) : [])];
      return { tool: 'hs', command: cmd, argv, timeoutMs: 90_000, mutating: false };
    }
    case 'recall': {
      onlyKeys(p, ['repo', 'query', 'maxTokens'], cmd);
      const repo = str(p, 'repo', { re: RE.repoName });
      const query = str(p, 'query', { required: true, max: 4_000 });
      let maxTokens = 1500;
      if (p.maxTokens !== undefined) {
        maxTokens = Number(p.maxTokens);
        if (!Number.isInteger(maxTokens) || maxTokens < 100 || maxTokens > 4000) bad('recall: params.maxTokens 100..4000');
      }
      const argv = ['recall', ...(repo ? ['--repo', repo] : []), '--max-tokens', String(maxTokens), ...textArg(query)];
      return { tool: 'hs', command: cmd, argv, timeoutMs: 90_000, mutating: false };
    }
    case 'sync-run': {
      onlyKeys(p, ['run'], cmd);
      const run = str(p, 'run', { required: true, re: RE.runFile });
      const file = path.join(cfg.runlogDir, 'orchestration', 'runs', run);
      return { tool: 'hs', command: cmd, argv: ['sync-run', '--detach', file], timeoutMs: 60_000, mutating: true };
    }
    default:
      return bad(`unknown hs command "${cmd}"`);
  }
}

/**
 * Executable + argv + env for one invocation.
 * @param {ReturnType<typeof buildHsOrchInvocation>} inv
 * @param {object} cfg resolveHsOrchConfig() result
 * @param {{ baseEnv: Record<string,string|undefined>, nodePath: string, senderHandle?: string|null }} o
 */
export function buildHsOrchSpawn(inv, cfg, { baseEnv = {}, nodePath = process.execPath, senderHandle = null } = {}) {
  const env = childEnv(baseEnv);
  env.RHNK_HS_DIR = cfg.hsDir;
  env.RHNK_ORCH_DIR = cfg.orchDir;
  env.RHNK_ORCH_LOG_DIR = cfg.runlogDir;
  env.RHNK_AKV = cfg.akv;
  if (cfg.coordinator) env.RHNK_ORCH_COORDINATOR = cfg.coordinator;
  if (senderHandle && RE.term.test(String(senderHandle))) {
    env.ORCH_FROM = String(senderHandle);
    env.ORCH_REPLY_TO = String(senderHandle);
  }
  if (inv.tool === 'orch') {
    return { file: nodePath, args: [cfg.orchScript, ...inv.argv], env };
  }
  // hs: same wrapper as the scheme's hs() shell function — always the public endpoint.
  env.HINDSIGHT_ENDPOINT = 'public';
  delete env.HINDSIGHT_URL;
  return {
    file: cfg.akv,
    args: ['run', '--env-file', cfg.refs[0], '--env-file', cfg.refs[1], '--', nodePath, cfg.hsScript, ...inv.argv],
    env,
  };
}

/** Bridge secrets and auth never reach the scheme scripts. */
export function childEnv(base = {}) {
  const out = {};
  for (const [k, v] of Object.entries(base || {})) {
    if (v === undefined) continue;
    if (/^ORCA_BRIDGE_/i.test(k)) continue;
    if (/(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CLIENT_SECRET)/i.test(k)) continue;
    if (/^(ORCH_FROM|ORCH_REPLY_TO|ORCH_RUN|ORCH_NO_DETACH|RHNK_ORCH_REMOTE)$/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Last JSON object line of `orch start --json`. */
export function parseOrchStartJson(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (o && typeof o.dispatchId === 'string' && RE.dispatch.test(o.dispatchId)) return o;
    } catch { /* next */ }
  }
  return null;
}

/** Cap and scrub child output before it goes back over MCP. */
export function clipOutput(text, max = 48_000) {
  let s = String(text || '');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[redacted]');
  s = s.replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted]');
  s = s.replace(/\b((?:api[_-]?key|token|secret|password)\s*[=:]\s*)\S{8,}/gi, '$1[redacted]');
  if (s.length > max) s = `${s.slice(0, max)}\n… [truncated ${s.length - max} chars]`;
  return s;
}

/** Short operator-facing description for health/guide. */
export function hsOrchHealth(cfg) {
  if (!cfg) return { enabled: false, note: 'set ORCA_BRIDGE_HS_DIR to a dev-tools clone on main to enable action=orch / action=hs' };
  if (cfg.enabled === false) return { enabled: false, error: cfg.error };
  return {
    enabled: true,
    hsDir: cfg.hsDir,
    orchDir: cfg.orchDir,
    runlogDir: cfg.runlogDir,
    coordinator: cfg.coordinator,
    commands: HS_ORCH_COMMANDS,
  };
}

export const HS_ORCH_RE = RE;
