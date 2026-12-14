/**
 * `orca-mcp --doctor` — preflight for desktop stdio hosts.
 *
 * Run it with the exact command/env the MCP host will use (e.g. copy the
 * Claude Desktop config entry into a terminal under `env -i`). Prints a JSON
 * report on stdout and a short human summary on stderr; exit 0 only when every
 * required check passes. Never prints secrets (token length only).
 *
 * All I/O is injected so the checks are unit-testable.
 */

export const DOCTOR_MIN_NODE_MAJOR = 18;

function check(name, ok, detail, { required = true } = {}) {
  return { name, ok: Boolean(ok), required, detail };
}

/**
 * @param {object} deps
 * @param {string} deps.nodeVersion        process.version
 * @param {string} deps.platform           process.platform
 * @param {number} deps.tokenLength        ORCA_BRIDGE_TOKEN length
 * @param {{command:string, source:string, checked:string[]}} deps.orca
 * @param {(file:string, args:string[], opts:object) => Promise<{stdout:string}>} deps.execFile
 * @param {object} [deps.childEnv]
 * @param {{signer:object|null, mode:string, error?:string}} deps.signerResolution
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
  checks.push(check('orca_binary', orca.source !== 'fallback' || orca.command !== 'orca',
    orca.source === 'fallback'
      ? `orca not found; set ORCA_CLI_COMMAND to an absolute path (checked: ${orca.checked.join(', ') || 'PATH'})`
      : `${orca.command} (source: ${orca.source})`));

  let statusDetail;
  let statusOk = false;
  try {
    const { stdout } = await deps.execFile(orca.command, ['status', '--json'], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      ...(deps.childEnv ? { env: deps.childEnv } : {}),
    });
    statusOk = true;
    let parsed = null;
    try { parsed = JSON.parse(stdout); } catch { /* non-JSON is still a live CLI */ }
    statusDetail = parsed ? 'orca status --json ok' : 'orca status ran (non-JSON output)';
  } catch (e) {
    const code = e?.code ?? 'error';
    statusDetail = `orca status --json failed (${code}): ${String(e?.stderr || e?.message || '').trim().split('\n')[0]} — is the Orca app running and its CLI installed?`;
  }
  checks.push(check('orca_runtime', statusOk, statusDetail));

  const sr = deps.signerResolution || { signer: null, mode: 'none' };
  let signerOk = false;
  let signerDetail;
  if (!sr.signer) {
    signerDetail = sr.error
      ? `${sr.mode}: ${sr.error}`
      : 'no store signer — pins/ownership will not survive restarts (macOS: ORCA_BRIDGE_STORE_SIGNER=keychain)';
  } else {
    try {
      const payload = { probe: 'doctor' };
      const signed = await sr.signer.sign(payload, { storeId: 'doctor-probe' });
      const verified = await sr.signer.verify(payload, signed.sig, { n: signed.n, ts: signed.ts, storeId: 'doctor-probe' });
      signerOk = Boolean(signed.ok && verified.ok && verified.valid);
      signerDetail = signerOk ? `${sr.mode}: sign/verify ok` : `${sr.mode}: sign/verify failed`;
    } catch (e) {
      signerDetail = `${sr.mode}: ${e?.message || e}`;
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
