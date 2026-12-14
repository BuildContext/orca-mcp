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
/**
 * Node's own error codes (never child-controlled text). Anything Orca puts in
 * its envelope is NOT reported: an error.code is upstream data and could
 * carry a secret-shaped value, and there is no published list of Orca codes
 * to map to fixed labels.
 */
const NODE_ERROR_CODE = /^(E[A-Z]{2,15}|ERR_[A-Z0-9_]{2,60})$/;

/**
 * The bridge's one health decision for an `orca … --json` run
 * ({code, stdout, stderr, spawnError, timedOut}), used by describeRun (live
 * bridge) and by --doctor:
 *   - executable not found → failure;
 *   - with a JSON envelope, the envelope is authoritative over exit code,
 *     timeout and other spawn errors;
 *   - without one, success means exit 0 with no spawn error or timeout.
 *
 * The result carries only fixed categories, Node error codes and the numeric
 * exit status — never stdout/stderr or envelope text — so it is safe to print
 * in a report an operator may share.
 *
 * @param {object} run
 * @param {{ wantJson?: boolean }} [opts]
 * @returns {{ ok: boolean, launched: boolean, category: string, exitCode?: number, errorCode?: string, envelope?: boolean }}
 */
export function classifyStatusRun(run, { wantJson = true } = {}) {
  const spawnError = typeof run?.spawnError === 'string' ? run.spawnError : undefined;
  const safeCode = spawnError && NODE_ERROR_CODE.test(spawnError) ? { errorCode: spawnError } : {};
  if (spawnError === 'ENOENT') {
    return { ok: false, launched: false, category: 'launch_failed', errorCode: 'ENOENT' };
  }
  const exitCode = typeof run?.code === 'number' ? run.code : undefined;
  const body = wantJson ? findEnvelopeBody(run?.stdout) : null;
  if (body) {
    if (body.ok === true) return { ok: true, launched: true, category: 'healthy', envelope: true };
    return {
      ok: false,
      launched: true,
      category: 'runtime_unhealthy',
      envelope: true,
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }
  if (spawnError && LAUNCH_ERROR_CODES.has(spawnError)) {
    return { ok: false, launched: false, category: 'launch_failed', ...safeCode };
  }
  if (spawnError === 'ABORT_ERR') return { ok: false, launched: true, category: 'cancelled' };
  if (run?.timedOut || spawnError === 'ETIMEDOUT') return { ok: false, launched: true, category: 'timeout' };
  if (spawnError === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { ok: false, launched: true, category: 'output_too_large' };
  }
  if (spawnError) return { ok: false, launched: true, category: 'spawn_error', ...safeCode };
  if (exitCode === 0) return { ok: true, launched: true, category: 'healthy', envelope: false };
  return { ok: false, launched: true, category: 'exit_nonzero', ...(exitCode !== undefined ? { exitCode } : {}) };
}
