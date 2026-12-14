import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyStdioMessage,
  requestKey,
  progressTokenFor,
  progressNotification,
  resolveStdioProgressMs,
  STDIO_PROGRESS_DEFAULT_MS,
} from './stdio-session.mjs';
import { resolveAwaitWindow, resolveMaxOutputChars } from './limits.mjs';

describe('classifyStdioMessage', () => {
  it('classifies', () => {
    assert.equal(classifyStdioMessage({ id: 1, result: {} }), 'response');
    assert.equal(classifyStdioMessage({ id: 1, method: 'ping' }), 'ping');
    assert.equal(classifyStdioMessage({ method: 'ping' }), 'notification');
    assert.equal(classifyStdioMessage({ method: 'notifications/cancelled', params: { requestId: 1 } }), 'cancel');
    assert.equal(classifyStdioMessage({ method: 'notifications/initialized' }), 'notification');
    assert.equal(classifyStdioMessage({ id: 0, method: 'tools/call' }), 'request');
  });
});

describe('requestKey', () => {
  it('distinguishes number and string ids', () => {
    assert.notEqual(requestKey(1), requestKey('1'));
    assert.equal(requestKey(null), null);
    assert.equal(requestKey({}), null);
    assert.equal(requestKey(0), 'number:0');
  });
});

describe('progress', () => {
  it('token only for tools/call with string/number token', () => {
    assert.equal(progressTokenFor({ method: 'tools/call', params: { _meta: { progressToken: 'a' } } }), 'a');
    assert.equal(progressTokenFor({ method: 'tools/call', params: { _meta: { progressToken: 7 } } }), 7);
    assert.equal(progressTokenFor({ method: 'tools/call', params: {} }), null);
    assert.equal(progressTokenFor({ method: 'tools/list', params: { _meta: { progressToken: 'a' } } }), null);
    assert.equal(progressTokenFor({ method: 'tools/call', params: { _meta: { progressToken: {} } } }), null);
  });

  it('notification shape; action label sanitized', () => {
    const n = progressNotification('t', 3, 12_400, { params: { arguments: { action: 'await' } } });
    assert.deepEqual(n, { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 't', progress: 3, message: 'orca await running 12s' } });
    const evil = progressNotification('t', 1, 0, { params: { arguments: { action: 'x\n"; rm' } } });
    assert.equal(evil.params.message, 'orca call running 0s');
  });

  it('ORCA_BRIDGE_PROGRESS_MS', () => {
    assert.equal(resolveStdioProgressMs({}), STDIO_PROGRESS_DEFAULT_MS);
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: '0' }), 0);
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: '10' }), 1_000);
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: 'abc' }), STDIO_PROGRESS_DEFAULT_MS);
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: '-5' }), STDIO_PROGRESS_DEFAULT_MS);
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: '5000' }), 5_000);
  });
});

describe('limits', () => {
  const builtin = { builtinDefaultMs: 45_000, builtinMaxMs: 45_000 };
  it('await window: unset keeps builtin; env can only shorten', () => {
    assert.deepEqual(resolveAwaitWindow({}, builtin), { maxMs: 45_000, defaultMs: 45_000 });
    assert.deepEqual(resolveAwaitWindow({ ORCA_BRIDGE_AWAIT_MAX_MS: '25000' }, builtin), { maxMs: 25_000, defaultMs: 25_000 });
    assert.deepEqual(resolveAwaitWindow({ ORCA_BRIDGE_AWAIT_MAX_MS: '999999' }, builtin), { maxMs: 45_000, defaultMs: 45_000 });
    assert.deepEqual(resolveAwaitWindow({ ORCA_BRIDGE_AWAIT_MAX_MS: '5' }, builtin), { maxMs: 1_000, defaultMs: 1_000 });
    assert.deepEqual(resolveAwaitWindow({ ORCA_BRIDGE_AWAIT_MAX_MS: 'x' }, builtin), { maxMs: 45_000, defaultMs: 45_000 });
  });
  it('max output chars clamp', () => {
    assert.equal(resolveMaxOutputChars({}), 30_000);
    assert.equal(resolveMaxOutputChars({ ORCA_BRIDGE_MAX_OUTPUT_CHARS: '12000' }), 12_000);
    assert.equal(resolveMaxOutputChars({ ORCA_BRIDGE_MAX_OUTPUT_CHARS: '100' }), 2_000);
    assert.equal(resolveMaxOutputChars({ ORCA_BRIDGE_MAX_OUTPUT_CHARS: '1000000' }), 30_000);
  });
});
