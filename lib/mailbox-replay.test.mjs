/**
 * End-to-end mailbox and ownership behaviour across bridge restarts, against
 * a generation-aware fake `orca`:
 *  - a worker_done whose response never reached the caller is re-delivered by
 *    the next bridge process (it was never only in the lost response);
 *  - a typed check that carries an ack after a restart does not run-use first
 *    (run-use bumps the consumer generation and would make the ack stale);
 *  - an owner-checked release reaches the durable store, so a restart does
 *    not restore the worker as running.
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
const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

let tmp;
let fakeOrca;

// Fake orca: run-use bumps a persisted consumer generation; check returns one
// worker_done per generation until it is acked with that generation's
// delivery id; an ack from an older generation is stale_delivery.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
fs.appendFileSync(dir + '/argv.log', JSON.stringify(args) + '\\n');
const read = (f, d) => { try { return fs.readFileSync(dir + '/' + f, 'utf8'); } catch { return d; } };
let gen = Number(read('gen', '1')) || 1;
const out = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); process.exit(0); };
const j = args.join(' ');
if (args[0] === 'status') out({ ok: true, result: { runtime: 'running', version: '1.4.310' } });
if (j.startsWith('terminal show')) out({ ok: true, result: { terminal: { handle: 'term_coord', title: 'coord', connected: true } } });
if (j.startsWith('terminal close')) out({ ok: true, result: { closed: true } });
if (j.startsWith('orchestration run-use')) { fs.writeFileSync(dir + '/gen', String(gen + 1)); out({ ok: true, result: { run: { id: 'run_1' } } }); }
if (j.startsWith('orchestration check')) {
  const i = args.indexOf('--ack');
  if (i >= 0) {
    if (args[i + 1] !== 'del_' + gen) out({ ok: false, error: { code: 'stale_delivery', message: 'delivery is from an older consumer generation' } });
    fs.writeFileSync(dir + '/acked', 'del_' + gen);
    out({ ok: true, result: { count: 0, messages: [] } });
  }
  const sleep = Number(process.env.FAKE_CHECK_SLEEP_MS || 0);
  const done = read('acked', '') === 'del_' + gen;
  const body = done ? { count: 0, messages: [] }
    : { deliveryId: 'del_' + gen, count: 1, messages: [{ id: 'msg_1', type: 'worker_done', delivery_id: 'del_' + gen }] };
  setTimeout(() => out({ ok: true, result: body }), sleep);
  return;
}
out({ ok: true, result: {} });
`;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-replay-'));
  fakeOrca = path.join(tmp, 'orca');
  fs.writeFileSync(fakeOrca, FAKE, { mode: 0o755 });
});
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function startBridge(home, fakeDir, envExtra = {}) {
  const child = spawn(process.execPath, [SERVER, '--stdio'], {
    env: {
      ...hermeticEnv(),
      HOME: home,
      FAKE_DIR: fakeDir,
      ORCA_BRIDGE_TOKEN: TOKEN,
      ORCA_BRIDGE_DEBUG: '0',
      ORCA_BRIDGE_STORE_SIGNER_KEY: KEY,
      ORCA_BRIDGE_STORE_SIGNER_SOCKET: '',
      ORCA_BRIDGE_STORE_SIGNER: '',
      ORCA_BRIDGE_SENDER_TERMINAL: 'term_coord',
      ORCA_CLI_COMMAND: fakeOrca,
      ...envExtra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const got = new Map();
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  createInterface({ input: child.stdout }).on('line', (l) => {
    try { const m = JSON.parse(l); got.set(m.id, m); } catch { /* ignore */ }
  });
  child.stdout.on('error', () => {});
  const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  const wait = async (id, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (got.has(id)) return got.get(id);
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timeout waiting for ${id}; stderr: ${stderr.slice(-600)}`);
  };
  const exited = new Promise((r) => child.on('exit', r));
  return {
    child,
    send,
    wait,
    stderr: () => stderr,
    async init() {
      send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
      await wait('init');
      send({ method: 'notifications/initialized', params: {} });
    },
    async call(id, args, name = 'orca') {
      send({ id, method: 'tools/call', params: { name, arguments: args } });
      const r = await wait(id, 20_000);
      const text = r.result?.content?.[0]?.text;
      return text && text.startsWith('{') ? JSON.parse(text) : r;
    },
    async close() {
      child.stdin.end();
      const t = setTimeout(() => child.kill('SIGKILL'), 15_000);
      const code = await exited;
      clearTimeout(t);
      return code;
    },
    exited,
  };
}

function freshEnv() {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const fakeDir = fs.mkdtempSync(path.join(tmp, 'fake-'));
  return { home, fakeDir, argv: () => fs.readFileSync(path.join(fakeDir, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

const isRunUse = (a) => a[0] === 'orchestration' && a[1] === 'run-use';

describe('mailbox replay across restarts', () => {
  it('a worker_done whose response was never delivered is re-delivered by the next bridge', async () => {
    const env = freshEnv();
    const a = startBridge(env.home, env.fakeDir, { FAKE_CHECK_SLEEP_MS: '600' });
    await a.init();
    a.send({ id: 1, method: 'tools/call', params: { name: 'orca', arguments: { action: 'check', runId: 'run_1', waitMs: 0 } } });
    await new Promise((r) => setTimeout(r, 300)); // check is running in orca
    a.child.stdout.destroy(); // the relay closed its read end: the response cannot be written
    await a.exited;

    const b = startBridge(env.home, env.fakeDir);
    await b.init();
    const res = await b.call(2, { action: 'check', runId: 'run_1', waitMs: 0 });
    assert.equal(res.redelivered, true, 'the batch came from the stash');
    assert.equal(res.envelope?.result?.messages?.[0]?.type, 'worker_done');
    assert.equal(await b.close(), 0);
  });

  for (const mode of ['unified', 'split']) {
    it(`a ${mode} check can ack a unified delivery after restart without run-use`, async () => {
      const env = freshEnv();
      const a = startBridge(env.home, env.fakeDir);
      await a.init();
      const first = await a.call(1, { action: 'check', runId: 'run_1', waitMs: 0 });
      const delivery = first.envelope.result.deliveryId;
      assert.ok(delivery);
      assert.equal(await a.close(), 0);

      const b = startBridge(env.home, env.fakeDir, { ORCA_BRIDGE_TOOL_MODE: mode });
      await b.init();
      const args = { runId: 'run_1', waitMs: 0, ack: delivery };
      const acked = mode === 'split'
        ? await b.call(2, args, 'orca_check')
        : await b.call(2, { ...args, action: 'check' });
      assert.notEqual(acked.ok, false, JSON.stringify(acked));
      assert.equal(acked.ack_dropped, undefined, 'ack applied, not dropped as stale');
      assert.equal(fs.readFileSync(path.join(env.fakeDir, 'acked'), 'utf8'), delivery);
      const runUses = env.argv().filter(isRunUse).length;
      assert.equal(runUses, 1, 'only the first, unacked check bound the run');
      assert.equal(await b.close(), 0);
    });
  }
});
