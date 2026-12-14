/**
 * `orca-mcp --doctor` — preflight for desktop stdio hosts.
 *
 * Run it with the exact command/env the MCP host will use (e.g. copy the
 * Claude Desktop config entry into a terminal under `env -i`). Prints a JSON
 * report on stdout and a short human summary on stderr; exit 0 only when every
 * required check passes. Never prints secrets (token length only) and never
 * copies child output: the orca probe is reported as an allowlisted category,
 * exit status and error code. The signer probe uses a memory seq store, so a
 * doctor run leaves nothing on disk.
 *
 * All I/O is injected so the checks are unit-testable.
 */

export const DOCTOR_MIN_NODE_MAJOR = 18;

function check(name, ok, detail, { required = true } = {}) {
  return { name, ok: Boolean(ok), required, detail };
}

const CATEGORY_HINTS = {
  launch_failed: 'could not start the orca executable — check ORCA_CLI_COMMAND',
  timeout: 'orca status did not answer in time — is the Orca app running?',
  output_too_large: 'orca status output exceeded the bridge buffer',
  runtime_unhealthy: 'orca answered but reports the runtime is not ready — is the Orca app running? (run `orca status --json` for Orca\'s own message)',
  exit_nonzero: 'orca status exited with an error — is the Orca app running and its CLI installed?',
  spawn_error: 'orca status could not run',
  cancelled: 'orca status was cancelled',
};

function describeStatus(c) {
  const parts = [c.category];
  if (c.errorCode) parts.push(`code ${c.errorCode}`);
  if (c.exitCode !== undefined) parts.push(`exit ${c.exitCode}`);
  return `orca status --json failed (${parts.join(', ')}): ${CATEGORY_HINTS[c.category] || 'unknown failure'}`;
}

/**
 * @param {object} deps
 * @param {string} deps.nodeVersion        process.version
 * @param {string} deps.platform           process.platform
 * @param {number} deps.tokenLength        ORCA_BRIDGE_TOKEN length
 * @param {{command:string, source:string, checked:string[]}} deps.orca
 * @param {() => Promise<{code:number|null, stdout:string, stderr:string, spawnError?:string, timedOut?:boolean}>} deps.runStatus
 *   Runs `orca status --json` with the live bridge's launch options (cwd, env,
 *   buffer, timeout). Child stderr is never copied into the report.
 * @param {(run:object) => {ok:boolean, launched:boolean, category:string, exitCode?:number, errorCode?:string, envelope?:boolean}} deps.classify
 *   Shared envelope interpretation (lib/envelope.mjs classifyStatusRun).
 * @param {object} [deps.childEnv]
 * @param {{signer:object|null, mode:string, error?:string}} deps.signerResolution
 *   Must not persist anything (the server passes a memory seq store).
 * @param {() => {ok:boolean, error?:string}} [deps.seqState]   read-only check of the live seq file
 * @param {() => Promise<{ok:boolean, code?:string}>} [deps.socketReachable]  socket mode: daemon ping only (never signs)
 * @param {string[]} deps.toolsets
 * @param {string} [deps.pathEnv]
 */
export async function runDoctor(deps) {
  const checks = [];
  const major = Number(String(deps.nodeVersion || '').replace(/^v/, '').split('.')[0]);
  checks.push(check('node', major >= DOCTOR_MIN_NODE_MAJOR,
    `${deps.nodeVersion} (need >= ${DOCTOR_MIN_NODE_MAJOR})`));

  checks.push(check('token', deps.tokenLength >= 16,
    deps.tokenLength >= 16 ? `ORCA_BRIDGE_TOKEN set (${deps.tokenLength} chars)` : 'ORCA_BRIDGE_TOKEN missing or < 16 chars'));

  const orca = deps.orca || { command: 'orca', source: 'fallback', checked: [] };

  let status;
  try {
    status = deps.classify(await deps.runStatus());
  } catch {
    status = { ok: false, launched: false, category: 'spawn_error' };
  }

  // The binary check is about whether the executable starts, judged by the
  // same probe as the runtime check, so the two never contradict each other
  // (a PATH-only `orca` on Windows that runs is fine).
  checks.push(check('orca_binary', status.launched,
    status.launched
      ? `${orca.command} (source: ${orca.source === 'fallback' ? 'PATH' : orca.source})`
      : `${orca.command} could not be started (${status.errorCode || status.category}); set ORCA_CLI_COMMAND to an absolute path (checked: ${orca.checked.join(', ') || 'PATH'})`));

  checks.push(check('orca_runtime', status.ok,
    status.ok
      ? (status.envelope ? 'orca status --json ok' : 'orca status ran (no JSON envelope, exit 0)')
      : describeStatus(status)));

  const sr = deps.signerResolution || { signer: null, mode: 'none' };
  let signerOk = false;
  let signerDetail;
  if (!sr.signer) {
    signerDetail = sr.error
      ? `${sr.mode}: ${sr.error}`
      : 'no store signer — pins/ownership will not survive restarts (macOS: ORCA_BRIDGE_STORE_SIGNER=keychain)';
  } else if (sr.mode === 'socket') {
    // The daemon persists a counter for every sign, so doctor only checks
    // that it accepts a connection.
    let r;
    try { r = deps.socketReachable ? await deps.socketReachable() : { ok: false, code: 'unchecked' }; } catch { r = { ok: false, code: 'error' }; }
    signerOk = Boolean(r?.ok);
    signerDetail = signerOk
      ? 'socket: signer daemon answered ping (sign/verify not probed: the daemon persists counters)'
      : `socket: unreachable (${/^[A-Za-z_]{1,32}$/.test(String(r?.code)) ? r.code : 'error'})`;
  } else {
    // The live seq state must be usable (read-only check), and the sign/verify
    // probe runs on an in-memory counter, so doctor never changes the stores.
    let seqOk = true;
    if (deps.seqState) {
      let st;
      try { st = deps.seqState(); } catch { st = { ok: false, error: 'seq state check failed' }; }
      if (!st?.ok) {
        seqOk = false;
        signerDetail = `${sr.mode}: ${st?.error || 'seq state invalid'} — runtime signing would fail`;
      }
    }
    if (seqOk) {
      try {
        const payload = { probe: 'doctor' };
        const signed = await sr.signer.sign(payload, { storeId: 'doctor-probe' });
        const verified = await sr.signer.verify(payload, signed.sig, { n: signed.n, ts: signed.ts, storeId: 'doctor-probe' });
        signerOk = Boolean(signed.ok && verified.ok && verified.valid);
        signerDetail = signerOk ? `${sr.mode}: sign/verify ok` : `${sr.mode}: sign/verify failed`;
      } catch {
        signerDetail = `${sr.mode}: sign/verify threw`;
      }
    }
  }
  checks.push(check('store_signer', signerOk, signerDetail));

  checks.push(check('toolsets', true, (deps.toolsets || []).join(',') || '(none)', { required: false }));
  if (deps.platform === 'darwin') {
    checks.push(check('path', true, `child PATH: ${deps.childEnv?.PATH || deps.pathEnv || ''}`, { required: false }));
  }

  const ok = checks.every((c) => c.ok || !c.required);
  return { ok, checks };
}

export function formatDoctorSummary(report) {
  const lines = report.checks.map((c) => `${c.ok ? 'ok  ' : (c.required ? 'FAIL' : 'warn')} ${c.name}: ${c.detail}`);
  lines.push(report.ok ? 'doctor: all required checks passed' : 'doctor: FAILED');
  return lines.join('\n');
}
