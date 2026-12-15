/**
 * stdio scheduling: ping/cancel are never stuck behind a long tools/call,
 * cancelled requests get no response and their orca child is killed, and
 * progress notifications flow when the client sends a progressToken.
 *
 * Uses a fake `orca` shell script whose `status` subcommand sleeps; the
 * `health` action calls `orca status --json`, so it is a convenient slow call.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticEnv } from './test-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '../server.mjs');
const TOKEN = 'stdio-test-token-0123456789abcdef';
const PROTOCOL = '2025-11-25';
const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

let tmp;
let fakeOrca;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-stdio-conc-'));
  fakeOrca = path.join(tmp, 'orca');
  fs.writeFileSync(fakeOrca, [
    '#!/bin/sh',
    'if [ "$1" = "status" ]; then',
    '  echo $$ > "$FAKE_ORCA_PID_FILE"',
    '  exec sleep "${FAKE_ORCA_SLEEP:-0}"',
    'fi',
    'echo \'{"ok":false,"error":{"code":"fake","message":"fake orca"}}\'',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function startClient(envExtra = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const child = spawn(process.execPath, [SERVER, '--stdio'], {
    env: {
      ...hermeticEnv(),
      HOME: home,
      ORCA_BRIDGE_TOKEN: TOKEN,
      ORCA_BRIDGE_DEBUG: '0',
      ORCA_BRIDGE_STORE_SIGNER_KEY: KEY,
      ORCA_BRIDGE_STORE_SIGNER_SOCKET: '',
      ORCA_BRIDGE_STORE_SIGNER: '',
      ORCA_CLI_COMMAND: fakeOrca,
      FAKE_ORCA_PID_FILE: path.join(home, 'orca.pid'),
      ...envExtra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const waiters = [];
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line); // throws → test fails on non-protocol stdout
    messages.push({ msg, at: Date.now() });
    for (const w of [...waiters]) {
      if (w.pred(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));

  const send = (obj) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  const waitFor = (pred, timeoutMs = 5_000, label = 'message') => {
    const hit = messages.find((m) => pred(m.msg));
    if (hit) return Promise.resolve(hit.msg);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.splice(waiters.findIndex((w) => w.timer === timer), 1);
        reject(new Error(`timeout waiting for ${label}; stderr tail: ${stderr.slice(-400)}`));
      }, timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };
  async function init() {
    send({ id: 'init', method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    await waitFor((m) => m.id === 'init', 5_000, 'initialize');
    send({ method: 'notifications/initialized', params: {} });
  }
  async function close() {
    child.stdin.end();
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    const code = await exited;
    clearTimeout(killer);
    return code;
  }
  return { child, home, send, waitFor, init, close, messages, stderr: () => stderr };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  // A killed child whose parent already exited can linger as a zombie where
  // PID 1 does not reap (some containers). A zombie is not running.
  try {
    const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    if (/^State:\s+Z/m.test(st)) return false;
  } catch { /* no procfs (macOS): kill(0) is the answer */ }
  return true;
}

async function waitForPid(file, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      if (pid > 0) return pid;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('fake orca never started');
}

describe('stdio concurrency', () => {
  it('answers ping while a long tools/call is in flight', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '4' });
    try {
      await c.init();
      c.send({ id: 10, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      await waitForPid(path.join(c.home, 'orca.pid'));
      const t0 = Date.now();
      c.send({ id: 11, method: 'ping' });
      const pong = await c.waitFor((m) => m.id === 11, 2_000, 'ping');
      assert.deepEqual(pong.result, {});
      assert.ok(Date.now() - t0 < 1_500, 'ping not queued behind health');
      assert.equal(c.messages.some((m) => m.msg.id === 10), false, 'health still running');
      c.send({ id: 12, method: 'tools/list' });
      const listed = await c.waitFor((m) => m.id === 12, 2_000, 'tools/list');
      assert.equal(listed.result.tools[0].name, 'orca');
    } finally {
      assert.equal(await c.close(), 0);
    }
  });

  it('notifications/cancelled kills the orca child and suppresses the response', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '30' });
    try {
      await c.init();
      c.send({ id: 'slow', method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      const pid = await waitForPid(path.join(c.home, 'orca.pid'));
      assert.ok(pidAlive(pid));
      c.send({ method: 'notifications/cancelled', params: { requestId: 'slow', reason: 'test' } });
      const end = Date.now() + 3_000;
      while (pidAlive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      assert.equal(pidAlive(pid), false, 'orca child killed on cancel');
      c.send({ id: 'after', method: 'ping' });
      await c.waitFor((m) => m.id === 'after', 2_000, 'ping after cancel');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(c.messages.some((m) => m.msg.id === 'slow'), false, 'no response for cancelled request');
    } finally {
      assert.equal(await c.close(), 0);
    }
  });

  it('emits notifications/progress for a progressToken and still returns the result', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '2.5', ORCA_BRIDGE_PROGRESS_MS: '1000' });
    try {
      await c.init();
      c.send({ id: 20, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' }, _meta: { progressToken: 'p-1' } } });
      const result = await c.waitFor((m) => m.id === 20, 20_000, 'health result');
      assert.ok(result.result, 'tools/call result present');
      const progress = c.messages
        .map((m) => m.msg)
        .filter((m) => m.method === 'notifications/progress');
      assert.ok(progress.length >= 1, 'at least one progress notification');
      assert.ok(progress.every((p) => p.params.progressToken === 'p-1'));
      const seq = progress.map((p) => p.params.progress);
      assert.deepEqual(seq, [...seq].sort((a, b) => a - b), 'progress increases');
      assert.match(progress[0].params.message, /^orca health running \d+s$/);
    } finally {
      assert.equal(await c.close(), 0);
    }
  });

  it('no progress notifications without a progressToken', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '1.5', ORCA_BRIDGE_PROGRESS_MS: '1000' });
    try {
      await c.init();
      c.send({ id: 30, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      await c.waitFor((m) => m.id === 30, 20_000, 'health result');
      assert.equal(c.messages.some((m) => m.msg.method === 'notifications/progress'), false);
    } finally {
      assert.equal(await c.close(), 0);
    }
  });
});

describe('stdio limits and shutdown', () => {
  it('rejects a duplicate in-flight id with id null and keeps the original', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '1.5' });
    try {
      await c.init();
      c.send({ id: 40, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      await waitForPid(path.join(c.home, 'orca.pid'));
      c.send({ id: 40, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      const dup = await c.waitFor((m) => m.id === null && m.error, 5_000, 'duplicate error');
      assert.equal(dup.error.code, -32600);
      assert.match(dup.error.message, /duplicate/);
      const res = await c.waitFor((m) => m.id === 40, 20_000, 'original result');
      assert.ok(res.result, 'original request still answered');
      assert.equal(c.messages.filter((m) => m.msg.id === 40).length, 1);
    } finally {
      assert.equal(await c.close(), 0);
    }
  });

  it('rejects a ping that reuses an in-flight id', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '1.5' });
    try {
      await c.init();
      c.send({ id: 45, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      await waitForPid(path.join(c.home, 'orca.pid'));
      c.send({ id: 45, method: 'ping' });
      const dup = await c.waitFor((m) => m.id === null && m.error, 5_000, 'duplicate ping error');
      assert.equal(dup.error.code, -32600);
      const res = await c.waitFor((m) => m.id === 45, 20_000, 'original result');
      assert.ok(res.result, 'original request answered, not replaced by a pong');
      assert.equal(c.messages.filter((m) => m.msg.id === 45).length, 1);
    } finally {
      assert.equal(await c.close(), 0);
    }
  });

  it('ignores an id-less tools/call (never runs it outside the limit)', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '0' });
    try {
      await c.init();
      c.send({ method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      c.send({ id: 46, method: 'ping' });
      await c.waitFor((m) => m.id === 46, 5_000, 'ping');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(fs.existsSync(path.join(c.home, 'orca.pid')), false, 'orca never started');
      assert.equal(c.messages.length, 2, 'only initialize and ping were answered');
      assert.match(c.stderr(), /ignor/i);
    } finally {
      assert.equal(await c.close(), 0);
    }
  });

  it('bounds concurrent calls: a full queue answers busy, ping still answers', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '1.5', ORCA_BRIDGE_STDIO_MAX_ACTIVE: '1', ORCA_BRIDGE_STDIO_MAX_QUEUED: '0' });
    try {
      await c.init();
      c.send({ id: 50, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      await waitForPid(path.join(c.home, 'orca.pid'));
      c.send({ id: 51, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
      const busy = await c.waitFor((m) => m.id === 51, 5_000, 'busy error');
      assert.equal(busy.error?.code, -32000);
      c.send({ id: 52, method: 'ping' });
      const pong = await c.waitFor((m) => m.id === 52, 2_000, 'ping');
      assert.deepEqual(pong.result, {});
      const res = await c.waitFor((m) => m.id === 50, 20_000, 'first result');
      assert.ok(res.result);
      assert.ok(pong && c.messages.findIndex((m) => m.msg.id === 52) < c.messages.findIndex((m) => m.msg.id === 50));
    } finally {
      assert.equal(await c.close(), 0);
    }
  });

  it('EOF drains; a later SIGTERM escalates and kills the orca child', async () => {
    const c = startClient({ FAKE_ORCA_SLEEP: '30' });
    await c.init();
    c.send({ id: 60, method: 'tools/call', params: { name: 'orca', arguments: { action: 'health' } } });
    const pid = await waitForPid(path.join(c.home, 'orca.pid'));
    c.child.stdin.end();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(c.child.exitCode, null, 'still draining after EOF');
    const t0 = Date.now();
    c.child.kill('SIGTERM');
    const code = await new Promise((r) => (c.child.exitCode !== null ? r(c.child.exitCode) : c.child.on('exit', r)));
    assert.ok(Date.now() - t0 < 5_000, 'exited promptly after SIGTERM');
    assert.equal(code, 0);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(pidAlive(pid), false, 'orca child killed');
  });
});

describe('--doctor', () => {
  function runDoctorCli(env) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [SERVER, '--doctor'], {
        env: { PATH: '/usr/bin:/bin', HOME: tmp, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => { out += c; });
      child.stderr.on('data', (c) => { err += c; });
      child.on('exit', (code) => resolve({ code, out, err }));
    });
  }

  it('passes with token, reachable orca and a signer (minimal env)', async () => {
    const r = await runDoctorCli({ ORCA_BRIDGE_TOKEN: TOKEN, ORCA_CLI_COMMAND: fakeOrca, ORCA_BRIDGE_STORE_SIGNER_KEY: KEY, FAKE_ORCA_PID_FILE: path.join(tmp, 'd.pid') });
    assert.equal(r.code, 0, r.err);
    const report = JSON.parse(r.out);
    assert.equal(report.ok, true);
    assert.match(r.err, /all required checks passed/);
    assert.doesNotMatch(r.out + r.err, new RegExp(TOKEN), 'token never printed');
  });

  it('fails and names the missing pieces', async () => {
    const r = await runDoctorCli({ ORCA_CLI_COMMAND: path.join(tmp, 'nope') });
    assert.equal(r.code, 1);
    const report = JSON.parse(r.out);
    const failed = report.checks.filter((x) => !x.ok).map((x) => x.name).sort();
    assert.deepEqual(failed, ['orca_binary', 'orca_runtime', 'store_signer', 'token']);
    assert.match(report.checks.find((x) => x.name === 'orca_runtime').detail, /launch_failed/);
  });
});
