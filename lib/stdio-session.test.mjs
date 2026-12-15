import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyStdioMessage,
  requestKey,
  progressTokenFor,
  progressNotification,
  resolveStdioProgressMs,
  STDIO_PROGRESS_DEFAULT_MS,
  STDIO_PROGRESS_MIN_MS,
  STDIO_PROGRESS_MAX_MS,
  STDIO_MAX_ACTIVE_DEFAULT,
  STDIO_MAX_QUEUED_DEFAULT,
  resolveStdioConcurrency,
  createConcurrencyLimiter,
  StdioBusyError,
  responseDelivered,
} from './stdio-session.mjs';
import { resolveAwaitWindow, resolveMaxOutputChars } from './limits.mjs';

describe('classifyStdioMessage', () => {
  it('classifies', () => {
    assert.equal(classifyStdioMessage({ id: 1, result: {} }), 'response');
    assert.equal(classifyStdioMessage({ id: 1, method: 'ping' }), 'ping');
    // An id-less method that is not a notifications/* name is invalid (ignored),
    // so an id-less tools/call can never run outside the concurrency limit.
    assert.equal(classifyStdioMessage({ method: 'ping' }), 'invalid');
    assert.equal(classifyStdioMessage({ method: 'tools/call', params: {} }), 'invalid');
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

describe('stdio limits', () => {
  it('clamps the progress interval to 1 s – 1 h', () => {
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: '10' }), STDIO_PROGRESS_MIN_MS);
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: '99999999999' }), STDIO_PROGRESS_MAX_MS);
    assert.equal(resolveStdioProgressMs({ ORCA_BRIDGE_PROGRESS_MS: '0' }), 0);
  });

  it('resolves concurrency with defaults and bounds', () => {
    assert.deepEqual(resolveStdioConcurrency({}), { maxActive: STDIO_MAX_ACTIVE_DEFAULT, maxQueued: STDIO_MAX_QUEUED_DEFAULT });
    const r = resolveStdioConcurrency({ ORCA_BRIDGE_STDIO_MAX_ACTIVE: '1000', ORCA_BRIDGE_STDIO_MAX_QUEUED: '-5' });
    assert.ok(r.maxActive <= 64 && r.maxActive >= 1);
    assert.ok(r.maxQueued >= 0 && r.maxQueued <= 1024);
  });

  it('limiter: never more than maxActive at once, rejects past the queue, skips cancelled waiters', async () => {
    const lim = createConcurrencyLimiter({ maxActive: 2, maxQueued: 2 });
    let active = 0;
    let peak = 0;
    const job = () => async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 30));
      active -= 1;
      return 'done';
    };
    const ctl = new AbortController();
    let cancelledStarted = false;
    const runs = [
      lim.run(job()), lim.run(job()),
      lim.run(job()),
      lim.run(async () => { cancelledStarted = true; }, ctl.signal),
    ];
    await assert.rejects(lim.run(job()), (e) => e instanceof StdioBusyError);
    ctl.abort();
    const settled = await Promise.allSettled(runs);
    assert.equal(peak, 2);
    assert.equal(cancelledStarted, false);
    assert.equal(settled.slice(0, 3).every((x) => x.status === 'fulfilled'), true);
  });
});

describe('responseDelivered (review 4: cancel during a pending stdout write)', () => {
  it('only a successful write of a request that is still wanted counts', () => {
    const live = new AbortController();
    const cancelled = new AbortController();
    cancelled.abort();
    assert.equal(responseDelivered(true, live.signal), true);
    assert.equal(responseDelivered(true, cancelled.signal), false, 'cancelled while the write was pending');
    assert.equal(responseDelivered(false, live.signal), false);
    assert.equal(responseDelivered(true, undefined), true);
  });
});
