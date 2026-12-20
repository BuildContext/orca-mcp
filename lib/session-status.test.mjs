import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshot, messageArgs, parseTurnRequest } from './session-status.mjs';

const row = { dispatchId: 'ctx_b', runId: 'run_2', taskId: 'task_2' };
const dispatch = { id: 'ctx_b', runId: 'run_2', taskId: 'task_2', status: 'running' };
const observation = { exactWorker: true, status: 'live' };

test('snapshot separates worker progress, terminal activity and outcome without returning previews', () => {
  const result = {
    dispatch: { ...dispatch, progressNote: 'Checking streaming input.', progressUpdatedAt: 200 },
    observation,
    projection: { stage: { worker: 'active', activity: 'working' }, liveness: { verdict: 'live' } },
    terminal: { preview: 'omitted', lastOutputAt: 210 },
  };
  assert.deepEqual(snapshot(row, result), {
    dispatch_id: 'ctx_b', run_id: 'run_2', task_id: 'task_2',
    stage: 'active', activity: 'working', progress_note: 'Checking streaming input.',
    progress_updated_at: 200, last_activity_at: 210, liveness: 'live', liveness_reason: null,
    human_input: 'unknown', outcome: null,
  });
});

test('snapshot reports a live settled worker and preserves a stale timestamp without inferring progress', () => {
  const result = {
    dispatch: { ...dispatch, status: 'settled', progressUpdatedAt: 0 },
    observation: { ...observation, agentWait: null },
    projection: { outcome: 'failed' },
    terminal: { lastOutputAt: 999999 },
  };
  assert.deepEqual(snapshot(row, result), {
    dispatch_id: 'ctx_b', run_id: 'run_2', task_id: 'task_2',
    stage: 'settled', activity: null, progress_note: null,
    progress_updated_at: 0, last_activity_at: 999999, liveness: 'unknown', liveness_reason: null,
    human_input: 'clear', outcome: 'failed',
  });
});

test('snapshot explains an unverifiable liveness, such as a settled worker that went quiet', () => {
  const settled = {
    dispatch: { ...dispatch, status: 'completed' },
    observation: { ...observation, agentWait: null },
    projection: { stage: { worker: 'succeeded', activity: 'unknown' }, outcome: 'succeeded',
      liveness: { verdict: 'unverifiable', reason: 'stale_status', observedAt: 1 } },
  };
  const status = snapshot(row, settled);
  assert.equal(status.liveness, 'unverifiable');
  assert.equal(status.liveness_reason, 'stale_status');
  for (const reason of ['Stale status', 'x'.repeat(65), { code: 'stale_status' }, 7, '']) {
    const odd = { ...settled, projection: { ...settled.projection, liveness: { verdict: 'unverifiable', reason } } };
    assert.equal(snapshot(row, odd).liveness_reason, null, JSON.stringify(reason));
  }
});

test('snapshot reports waiting without disclosing a prompt or nested records', () => {
  const raw = { preview: 'omitted' };
  const status = snapshot(row, {
    dispatch: { ...dispatch, progressNote: raw, progressUpdatedAt: raw },
    observation: { ...observation, agentWait: raw },
    projection: { stage: { worker: raw, activity: raw }, liveness: { verdict: raw }, outcome: raw },
    terminal: { lastOutputAt: raw },
  });
  assert.equal(status.human_input, 'waiting');
  assert.doesNotMatch(JSON.stringify(status), /omitted/);
});

test('snapshot rejects missing or mismatched identities and uncertain observations', () => {
  for (const [name, key] of [['dispatchId', 'id'], ['runId', 'runId'], ['taskId', 'taskId']]) {
    const missing = { ...dispatch, [key]: undefined };
    assert.throws(() => snapshot(row, { dispatch: { ...dispatch, [key]: 'other' }, observation }), /session_unavailable/);
    assert.throws(() => snapshot({ ...row, [name]: undefined }, { dispatch: missing, observation }), /session_unavailable/);
  }
  for (const probe of [null, {}, { ...observation, exactWorker: 'true' }, { ...observation, status: 'stale' }]) {
    assert.throws(() => snapshot(row, { dispatch, observation: probe }), /session_unavailable/);
  }
});

test('snapshot redacts sensitive notes before limiting them to 500 characters', () => {
  const note = progressNote => snapshot(row, { dispatch: { ...dispatch, progressNote }, observation }).progress_note;
  const text = 'Checking input. '.repeat(40);
  assert.equal(note(text), text.slice(0, 500));
  assert.doesNotMatch(note('Testing Bearer sample_value'), /sample_value/);
  assert.doesNotMatch(note('Testing token=sample_value'), /sample_value/);
  assert.doesNotMatch(note(text.slice(0, 490) + ' obt_sample_value'), /obt_sample/);
});

const message = { action: 'message', dispatchId: 'ctx_b', requestId: 'req-1', kind: 'question', body: 'Any findings?' };
const followUp = { action: 'follow_up', dispatchId: 'ctx_b', requestId: 'req-2', spec: 'Check again.' };

test('messageArgs pins delivery and recipient and reads the body from stdin', () => {
  for (const [kind, type] of [['question', 'question'], ['guidance', 'handoff']]) {
    assert.deepEqual(messageArgs('ctx_b', kind), [
      'orchestration', 'send', '--environment', 'local', '--to', 'dispatch:ctx_b',
      '--type', type, '--subject', 'Coordinator ' + kind,
      '--delivery', 'immediate', '--body-file', '-', '--json', '--full',
    ]);
  }
});

test('only question and guidance may be sent to a valid dispatch ID', () => {
  for (const kind of ['worker_done', 'handoff', '--interrupt', undefined, ['question']]) {
    assert.throws(() => messageArgs('ctx_b', kind), /invalid_message/);
    assert.throws(() => parseTurnRequest({ ...message, kind }), /invalid_message/);
  }
  assert.throws(() => messageArgs('ctx_b --interrupt', 'question'), /invalid_message/);
});

test('parseTurnRequest trims the message or brief and preserves its contents', () => {
  assert.deepEqual(parseTurnRequest({ ...message, body: ' Any findings?\n' }), message);
  assert.deepEqual(parseTurnRequest({ ...message, kind: 'guidance' }), { ...message, kind: 'guidance' });
  assert.deepEqual(parseTurnRequest({ ...followUp, spec: '\nCheck again. ' }), followUp);
});

test('parseTurnRequest rejects missing fields, overrides, invalid IDs and invalid text', () => {
  for (const request of [message, followUp]) {
    for (const field of Object.keys(request)) {
      const incomplete = { ...request };
      delete incomplete[field];
      assert.throws(() => parseTurnRequest(incomplete));
    }
    for (const key of ['args', 'runId', 'to', 'interrupt', 'agent', 'terminalHandle', 'worktree', 'setup']) {
      assert.throws(() => parseTurnRequest({ ...request, [key]: 'override' }));
    }
    for (const id of [null, 1, '', ' padded', 'a b', '../ctx', 'a\0b', 'a'.repeat(129)]) {
      assert.throws(() => parseTurnRequest({ ...request, dispatchId: id }));
      assert.throws(() => parseTurnRequest({ ...request, requestId: id }));
    }
    for (const value of ['', '  \n', 'before\0after', null, 1, {}]) {
      const field = request.action === 'message' ? 'body' : 'spec';
      assert.throws(() => parseTurnRequest({ ...request, [field]: value }));
    }
  }
  assert.throws(() => parseTurnRequest({ ...message, spec: 'extra' }));
  assert.throws(() => parseTurnRequest({ ...followUp, body: 'extra' }));
  assert.throws(() => parseTurnRequest({ ...message, action: 'other' }));
});
