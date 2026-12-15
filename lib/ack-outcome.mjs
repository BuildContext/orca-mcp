/**
 * Outcome of the live ack call that accompanies a replayed mailbox batch.
 *
 * Fail closed: a result is a success only when it does not say otherwise. A
 * result with `ok:false`, a spawn error (the orca CLI could not be launched),
 * or an error and no explicit `ok:true` is a failed ack.
 */

/** @param {any} fresh */
export function ackFailed(fresh) {
  if (!fresh || typeof fresh !== 'object') return false;
  if (fresh.ok === false) return true;
  if (fresh.ok === true) return false;
  return Boolean(fresh.spawnError || fresh.error);
}

/** Ack outcome attached to a replayed batch (`ack_result`). */
export function ackOutcomeOf(fresh) {
  if (!fresh || typeof fresh !== 'object') return undefined;
  return {
    ok: !ackFailed(fresh),
    ...(fresh.ack_dropped ? { ack_dropped: fresh.ack_dropped } : {}),
    ...(fresh.error_detail ? { error_detail: fresh.error_detail } : {}),
    ...(fresh.spawnError ? { spawn_error: String(fresh.spawnError) } : {}),
    ...(fresh.error && typeof fresh.error === 'object' ? { error: fresh.error } : {}),
    ...(typeof fresh.error === 'string' ? { error: { message: fresh.error } } : {}),
  };
}
