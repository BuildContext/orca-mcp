/**
 * Orca `--json` envelope parsing, shared by the live bridge and `--doctor` so
 * both judge an `orca status --json` run the same way.
 * See docs/design.md#envelope-parsing-quirks.
 */

/**
 * Find the JSON envelope in CLI stdout. Tries the whole output first, then
 * each line from the end, so a banner printed before the envelope is skipped.
 * @param {string} stdout
 * @returns {object|null}
 */
export function findEnvelopeBody(stdout) {
  const whole = String(stdout ?? '').trim();
  if (!whole) return null;
  const candidates = [whole, ...whole.split('\n').map((l) => l.trim()).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* not an envelope — try previous candidate */ }
  }
  return null;
}

/** spawn error codes that mean "the executable could not be started". */
const LAUNCH_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ENOEXEC', 'ELOOP', 'ENAMETOOLONG']);
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Classify a runOrca-shaped result ({code, stdout, stderr, spawnError, timedOut})
 * of `orca status --json`. `ok` follows the bridge's own rule: the envelope is
 * authoritative over the exit code; without one, exit 0 counts as healthy.
 *
 * The result carries only allowlisted fields — never stdout/stderr text — so it
 * is safe to print in a report an operator may share.
 *
 * @returns {{ ok: boolean, launched: boolean, category: string, exitCode?: number, errorCode?: string, envelope?: boolean }}
 */
export function classifyStatusRun(run) {
  const spawnError = typeof run?.spawnError === 'string' ? run.spawnError : undefined;
  if (spawnError && LAUNCH_ERROR_CODES.has(spawnError)) {
    return { ok: false, launched: false, category: 'launch_failed', errorCode: spawnError };
  }
  if (spawnError === 'ABORT_ERR') {
    return { ok: false, launched: true, category: 'cancelled' };
  }
  if (run?.timedOut || spawnError === 'ETIMEDOUT') {
    return { ok: false, launched: true, category: 'timeout' };
  }
  if (spawnError === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { ok: false, launched: true, category: 'output_too_large' };
  }
  if (spawnError) {
    return {
      ok: false,
      launched: true,
      category: 'spawn_error',
      ...(SAFE_ERROR_CODE.test(spawnError) ? { errorCode: spawnError } : {}),
    };
  }
  const exitCode = typeof run?.code === 'number' ? run.code : undefined;
  const body = findEnvelopeBody(run?.stdout);
  if (body) {
    if (body.ok === true) return { ok: true, launched: true, category: 'healthy', envelope: true };
    const raw = body?.error?.code ?? body?.code;
    return {
      ok: false,
      launched: true,
      category: 'runtime_unhealthy',
      envelope: true,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(typeof raw === 'string' && SAFE_ERROR_CODE.test(raw) ? { errorCode: raw } : {}),
    };
  }
  if (exitCode === 0) return { ok: true, launched: true, category: 'healthy', envelope: false };
  return {
    ok: false,
    launched: true,
    category: 'exit_nonzero',
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}
