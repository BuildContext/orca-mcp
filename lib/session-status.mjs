import { redactValue } from './audit.mjs';

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function text(value) {
  return typeof value === 'string' ? value : null;
}

function timestamp(value) {
  return Number.isFinite(value) ? value : text(value);
}

// Orca's reason codes are short identifiers such as stale_status. Drop anything else.
function reasonCode(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
}

function progressNote(value) {
  if (typeof value !== 'string') return null;
  // Free-form notes can embed secret assignments. Redact before cutting a token in half.
  const sensitive = /(?:token|secret|password|passwd|authorization|api[_-]?key|cookie|credential|private[_-]?key)["']?\s*[:=]|\bbearer\s+\S+/i;
  return redactValue(value, sensitive.test(value) ? 'secret' : '').slice(0, 500);
}

/** Only project status for the exact live worker identified by the signed binding. */
export function snapshot(row, result) {
  const { dispatch, observation, projection, terminal } = result ?? {};
  if (!validId(dispatch?.id) || dispatch.id !== row?.dispatchId ||
      !validId(dispatch.runId) || dispatch.runId !== row.runId ||
      !validId(dispatch.taskId) || dispatch.taskId !== row.taskId ||
      observation?.exactWorker !== true || observation.status !== 'live') {
    throw new Error('session_unavailable');
  }
  const wait = observation.agentWait;
  return {
    dispatch_id: dispatch.id,
    run_id: dispatch.runId,
    task_id: dispatch.taskId,
    stage: text(projection?.stage?.worker) ?? text(dispatch.status),
    activity: text(projection?.stage?.activity),
    progress_note: progressNote(dispatch.progressNote),
    progress_updated_at: timestamp(dispatch.progressUpdatedAt),
    last_activity_at: timestamp(terminal?.lastOutputAt),
    liveness: text(projection?.liveness?.verdict) ?? 'unknown',
    liveness_reason: reasonCode(projection?.liveness?.reason),
    human_input: wait === undefined ? 'unknown' : wait === null ? 'clear' : 'waiting',
    outcome: text(projection?.outcome),
  };
}

function validKind(kind) {
  return kind === 'question' || kind === 'guidance';
}

export function messageArgs(dispatchId, kind) {
  if (!validId(dispatchId) || !validKind(kind)) throw new Error('invalid_message');
  return [
    'orchestration', 'send', '--environment', 'local', '--to', 'dispatch:' + dispatchId,
    '--type', kind === 'question' ? 'question' : 'handoff',
    '--subject', 'Coordinator ' + kind,
    '--delivery', 'immediate', '--body-file', '-', '--json', '--full',
  ];
}

export function parseTurnRequest(a) {
  const message = a?.action === 'message';
  if (!message && a?.action !== 'follow_up') throw new Error('invalid_turn_request');
  const fields = message
    ? ['action', 'dispatchId', 'requestId', 'kind', 'body']
    : ['action', 'dispatchId', 'requestId', 'spec'];
  const value = message ? a.body : a.spec;
  if (Reflect.ownKeys(a).length !== fields.length || fields.some(key => !Object.hasOwn(a, key)) ||
      !validId(a.dispatchId) || typeof a.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(a.requestId) ||
      (message && !validKind(a.kind)) || typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(message ? 'invalid_message' : 'invalid_follow_up');
  }
  return message ? { ...a, body: value.trim() } : { ...a, spec: value.trim() };
}
