/**
 * Regressions found by the live check against Orca 1.4.308 (PR #12):
 *   1. default dispatch: the agent handle is in result.launch.outcome, and the
 *      agent must be asked for in a terminal (--surface terminal);
 *   2. a dispatch that fails (ok:false) must be an MCP tool error (isError);
 *   3. release must close the worker tab when worker-release says "retained";
 *   4. a cancelled consuming await must not hold the next call for its window;
 *   5. the coordinator tab goes into the dispatch repo, not the first project
 *      Orca lists, and health never creates it.
 *
 * Spawns the real server over stdio with a scriptable fake `orca` (Node) that
 * answers in Orca 1.4.308's shapes and logs every argv.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalHmacSigner, updateSignedJsonFile } from './store-signer.mjs';
import { hermeticEnv } from './test-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '../server.mjs');
const TOKEN = 'live-regress-token-0123456789abcdef';
const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const FAKE_ORCA = String.raw`
const fs = require('fs');
const path = require('path');
const dir = process.env.FAKE_DIR;
const argv = process.argv.slice(2);
const statePath = path.join(dir, 'state.json');
const load = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const save = (s) => { const t = statePath + '.' + process.pid; fs.writeFileSync(t, JSON.stringify(s)); fs.renameSync(t, statePath); };
fs.appendFileSync(path.join(dir, 'calls.ndjson'), JSON.stringify(argv) + '\n');
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const has = (name) => argv.includes(name);
const out = (result) => { process.stdout.write(JSON.stringify({ id: 'fake', ok: true, result }) + '\n'); process.exit(0); };
const fail = (code, message) => { process.stdout.write(JSON.stringify({ id: 'fake', ok: false, error: { code, message } }) + '\n'); process.exit(1); };
const [a, b] = argv;
const s = load();
const retained = process.env.FAKE_RETAIN === '1';
const active = () => s.active === true;
const agentHandle = () => s.terminals.find(t => t.title === 'agent')?.handle;
const report = (n) => ({ from_handle: agentHandle(), id: 'msg_' + n, type: 'worker_done', dispatchId: 'ctx_fake' + n,
  taskId: 'task_fake' + n, outcome: 'succeeded', body: 'Checked the mapping against two sample inputs.' });
const newTerm = (title, worktree) => { s.seq += 1; const h = 'term_fake' + s.seq; s.terminals.push({ handle: h, title, worktree, connected: true, writable: true }); save(s); return h; };
if (a === 'status') out({ target: { kind: 'local' }, app: { running: true, pid: 1, desktopWindowStatus: 'available' }, runtime: { state: 'ready', reachable: true, connectionState: 'connected', runtimeId: 'rt', appVersion: '1.4.308' }, graph: { state: 'ready' } });
if (a === 'repo' && b === 'list') out({ repos: s.repos });
if (a === 'worktree' && b === 'list') out({ worktrees: s.repos.map((r) => ({ path: r.path, isMainWorktree: true, repoId: r.id })) });
if (a === 'worktree' && b === 'create') {
  if (has('--surface') && process.env.FAKE_NO_SURFACE === '1') fail('invalid_argument', 'Unknown flag --surface for command: worktree create');
  const p = '/fake/workspaces/' + flag('--name');
  const surface = flag('--surface') || process.env.FAKE_DEFAULT_SURFACE || 'chat';
  const result = { worktree: { id: 'r::' + p, path: p, createdWithAgent: flag('--agent') }, lineage: null };
  if (process.env.FAKE_LEGACY === '1') { result.agentTerminalHandle = newTerm('agent', p); out(result); }
  if (surface === 'terminal') result.launch = { outcome: { kind: 'terminal', handle: newTerm('agent', p), paneKey: 'x' }, receipt: { mode: 'terminal' } };
  else result.launch = { outcome: { kind: 'chat', sessionId: 'chat1' }, receipt: { mode: 'chat' } };
  out(result);
}
if (a === 'agent' && b === 'list' && retained) {
  const agents = [{ orcaSessionId: s.session || 'session1', worktreeId: 'r::/fake/workspaces/wt1',
    kind: 'terminal', paneKey: 't:l', state: s.agentState || (active() ? 'working' : 'done') }];
  out({ agents: s.ambiguous ? agents.concat(agents) : agents });
}
if (a === 'terminal') {
  if (retained && b === 'wait') out({ wait: { satisfied: !s.busy, handle: flag('--terminal') } });
  if (b === 'list') out({ terminals: s.terminals });
  if (b === 'show') {
    const h = flag('--terminal');
    if (s.failShow && s.failShow[h] > 0) { s.failShow[h] -= 1; save(s); fail('terminal_not_found', 'gone'); }
    const t = s.terminals.find((x) => x.handle === h); if (!t) fail('terminal_not_found', 'gone'); out({ terminal: t });
  }
  if (b === 'create') out({ terminal: { handle: newTerm(flag('--title') || 'shell', flag('--worktree')) } });
  if (b === 'close') { const h = flag('--terminal'); const n = s.terminals.length; s.terminals = s.terminals.filter((x) => x.handle !== h); save(s); if (n === s.terminals.length) fail('tab_not_found', 'tab_not_found'); out({ closed: true }); }
  out({ ok: true });
}
if (a === 'orchestration') {
  if (b === 'run-create') out({ runId: 'run_fake1' });
  if (b === 'run-use') {
    const ev = (e) => fs.appendFileSync(path.join(dir, 'events.ndjson'), JSON.stringify({ ev: e, id: flag('--id'), t: Date.now() }) + '\n');
    ev('run-use-start');
    if (s.runUseDelayMs) { setTimeout(() => { ev('run-use-end'); out({ ok: true }); }, s.runUseDelayMs); return; }
    ev('run-use-end');
    out({ ok: true });
  }
  if (b === 'task-create') out({ taskId: 'task_fake1', status: 'ready' });
  if (retained && b === 'dispatch') {
    s.turn = 1;
    if (!active()) s.mail.push(report(1));
    save(s);
  }
  if (retained && b === 'worker-show') {
    const id = flag('--dispatch');
    const n = Number(id.slice('ctx_fake'.length));
    const h = agentHandle();
    const status = active() ? 'dispatched' : 'completed';
    out({
      dispatch: { id, runId: 'run_fake1', taskId: 'task_fake' + n, status,
        assigneeHandle: h, assigneePaneKey: 't:l', processIncarnation: 'p:i',
        progressNote: 'Checking the input shape', progressUpdatedAt: 12 },
      projection: { outcome: active() ? 'in_progress' : 'succeeded', stage: { worker: status } },
      terminal: { handle: h, ptyId: 'p', incarnationId: s.incarnation || 'i', tabId: 't', leafId: 'l',
        worktreeId: 'r::/fake/workspaces/wt1', worktreePath: '/fake/workspaces/wt1', agentWait: null,
        executionHostId: 'local', connected: true, writable: true, orphaned: false, preview: 'PRIVATE' },
      observation: { status: 'live', exactWorker: true, agentWait: s.permission ? {} : null },
      terminalResource: n === 1 ? null : { releaseState: 'retained', retainedReason: 'user_requested', autoReleaseAt: null },
    });
  }
  if (retained && (b === 'worker-start' || b === 'send')) {
    const body = fs.readFileSync(0, 'utf8');
    if (!body || !flag('--from')) fail('bad_input', 'empty stdin or missing coordinator');
    if (s.lost) process.exit(1);
    if (b === 'send') out({ message: { id: 'msg_reply' } });
    s.turn++;
    s.mail.push(report(s.turn));
    save(s);
    out({ runId: 'run_fake1', dispatchId: 'ctx_fake' + s.turn, taskId: 'task_fake' + s.turn,
      state: s.deferred ? 'pending' : 'ready', stage: 'input_accepted', keptOpen: !s.deferred });
  }
  if (b === 'dispatch') out({ dispatch: { id: 'ctx_fake1' }, injected: true });
  if (b === 'worker-release' && s.releaseFails) fail('consumer_fenced', 'no effect');
  if (b === 'worker-release' && s.resetOnRelease) { s.session = 'changed'; save(s); }
  // Live Orca: a follow-up started with --keep-open is kept at the user's request.
  if (b === 'worker-release' && retained && Number(flag('--dispatch').slice('ctx_fake'.length)) > 1) {
    out({ dispatchId: flag('--dispatch'), state: 'retained', reason: 'user_requested', processAction: 'none' });
  }
  if (b === 'worker-release') out({ dispatchId: flag('--dispatch'), state: 'retained', reason: 'no_owned_resource', processAction: 'none' });
  if (b === 'check') {
    if (retained && has('--all')) out({ messages: s.history || [], runId: 'run_fake1' });
    if (has('--peek')) out({ messages: s.mail, timedOut: s.mail.length === 0 });
    fs.writeFileSync(path.join(dir, 'check-' + process.pid), String(Date.now()));
    if (s.fenceAfterMs) { setTimeout(() => fail('consumer_fenced', 'consumer_fenced: consumer no longer bound'), s.fenceAfterMs); return; }
    const deadline = Date.now() + Number(flag('--timeout-ms') || 0);
    const tick = () => {
      const st = load();
      if (st.mail.length) { const mail = st.mail; st.mail = []; save(st); out({ messages: mail, timedOut: false }); }
      if (!has('--wait') || Date.now() >= deadline) out({ messages: [], timedOut: true });
      setTimeout(tick, 50);
    };
    tick();
    return;
  }
  out({ ok: true });
}
out({ ok: true });
`;

let tmp;
let fakeOrca;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-live-regress-'));
  const js = path.join(tmp, 'fake-orca.cjs');
  fs.writeFileSync(js, `(function(){${FAKE_ORCA}\n})();\n`);
  fakeOrca = path.join(tmp, 'orca');
  fs.writeFileSync(fakeOrca, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function startBridge(envExtra = {}, previous) {
  const home = previous?.home || fs.mkdtempSync(path.join(tmp, 'home-'));
  const fakeDir = previous?.fakeDir || fs.mkdtempSync(path.join(tmp, 'orca-'));
  if (!previous) fs.writeFileSync(path.join(fakeDir, 'state.json'), JSON.stringify({
    seq: 0,
    mail: [],
    terminals: [],
    // Orca's own order: an unrelated project sorts first.
    repos: [
      { id: 'r-other', displayName: 'other-project', path: '/fake/repos/other-project' },
      { id: 'r-app', displayName: 'app', path: '/fake/repos/app' },
    ],
  }));
  const child = spawn(process.execPath, [SERVER, '--stdio'], {
    env: {
      ...hermeticEnv(),
      HOME: home,
      ORCA_BRIDGE_TOKEN: TOKEN,
      ORCA_BRIDGE_DEBUG: '1',
      ORCA_BRIDGE_STORE_SIGNER_KEY: KEY,
      ORCA_BRIDGE_STORE_SIGNER_SOCKET: '',
      ORCA_BRIDGE_STORE_SIGNER: '',
      ORCA_BRIDGE_DEFAULT_REPO: '',
      ORCA_BRIDGE_SENDER_TERMINAL: '',
      ORCA_BRIDGE_INJECT_RECOVERY: '0',
      ORCA_CLI_COMMAND: fakeOrca,
      FAKE_DIR: fakeDir,
      ...envExtra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(msg); }
    }
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const exited = new Promise((r) => child.on('exit', r));
  const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  const waitFor = (pred, ms = 10_000, label = 'message') => {
    const hit = messages.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}; stderr: ${stderr.slice(-600)}`)), ms);
      waiters.push({ pred, resolve, timer });
    });
  };
  let n = 0;
  const call = async (args, { id = `c${++n}`, ms = 20_000 } = {}) => {
    send({ id, method: 'tools/call', params: { name: 'orca', arguments: args } });
    const res = await waitFor((m) => m.id === id, ms, `${args.action} ${id}`);
    const text = res.result.content[0].text;
    return { raw: res, isError: res.result?.isError, body: text.startsWith('Error: ') ? { thrown: text } : JSON.parse(text) };
  };
  return {
    home, fakeDir, child,
    send,
    waitFor,
    call,
    messages,
    stderr: () => stderr,
    calls: () => fs.readFileSync(path.join(fakeDir, 'calls.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    state: () => JSON.parse(fs.readFileSync(path.join(fakeDir, 'state.json'), 'utf8')),
    setState: (fn) => {
      const p = path.join(fakeDir, 'state.json');
      const st = JSON.parse(fs.readFileSync(p, 'utf8'));
      fn(st);
      fs.writeFileSync(`${p}.t`, JSON.stringify(st));
      fs.renameSync(`${p}.t`, p);
    },
    events: () => { try { return fs.readFileSync(path.join(fakeDir, 'events.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
    checkPids: () => fs.readdirSync(fakeDir).filter((f) => f.startsWith('check-')).map((f) => Number(f.slice(6))),
    async init() {
      send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
      await waitFor((m) => m.id === 'init');
      send({ method: 'notifications/initialized', params: {} });
    },
    async close() {
      child.stdin.end();
      const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      const code = await exited;
      clearTimeout(killer);
      return code;
    },
  };
}

const SPEC = 'regression test brief';
const dispatchArgs = (extra = {}) => ({ action: 'dispatch', agent: 'claude', repo: 'name:app', setup: 'skip', name: 'wt1', spec: SPEC, ...extra });
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('live Orca 1.4.308 regressions', () => {
  it('1. default dispatch asks for a terminal agent and reads launch.outcome.handle', async () => {
    const b = startBridge();
    try {
      await b.init();
      const r = await b.call(dispatchArgs());
      assert.equal(r.isError, false, JSON.stringify(r.body).slice(0, 400));
      assert.equal(r.body.ok, true);
      assert.equal(r.body.stage, 'ready');
      assert.match(r.body.terminal_handle, /^term_fake\d+$/);
      assert.equal(r.body.worktree, '/fake/workspaces/wt1');
      const create = b.calls().find((c) => c[0] === 'worktree' && c[1] === 'create');
      assert.deepEqual(create.slice(-2), ['--surface', 'terminal']);
      const inject = b.calls().find((c) => c[1] === 'dispatch');
      assert.equal(inject[inject.indexOf('--to') + 1], r.body.terminal_handle);
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('1. an Orca without --surface: one retry without it, legacy handle field still read', async () => {
    const b = startBridge({ FAKE_NO_SURFACE: '1', FAKE_LEGACY: '1' });
    try {
      await b.init();
      const r = await b.call(dispatchArgs());
      assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 400));
      const creates = b.calls().filter((c) => c[0] === 'worktree' && c[1] === 'create');
      assert.equal(creates.length, 2);
      assert.equal(creates[0].includes('--surface'), true);
      assert.equal(creates[1].includes('--surface'), false);
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('2. a failed dispatch (chat launch, ok:false) is an MCP tool error', async () => {
    const b = startBridge({ FAKE_NO_SURFACE: '1' }); // old flag set, user's setting = chat
    try {
      await b.init();
      const r = await b.call(dispatchArgs());
      assert.equal(r.body.ok, false);
      assert.equal(r.body.stage, 'place-agent');
      assert.equal(r.body.launch_kind, 'chat');
      assert.match(r.body.error, /as "chat"/);
      assert.equal(r.isError, true, 'ok:false must set isError');
      assert.match(b.stderr(), /action=dispatch FAILED place-agent/);
      const health = await b.call({ action: 'health' });
      assert.equal(health.isError, false);
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('3. release closes the worker tab when worker-release answers "retained"', async () => {
    const b = startBridge({ FAKE_DEFAULT_SURFACE: 'terminal' });
    try {
      await b.init();
      const d = await b.call(dispatchArgs());
      assert.equal(d.body.ok, true);
      assert.ok(b.state().terminals.some((t) => t.handle === d.body.terminal_handle));
      const r = await b.call({ action: 'release', dispatchId: d.body.dispatch_id, terminalHandle: d.body.terminal_handle });
      assert.equal(r.isError, false, JSON.stringify(r.body).slice(0, 400));
      assert.equal(r.body.ok, true);
      assert.equal(r.body.mode, 'terminal-close');
      assert.equal(r.body.worker_release.result.state, 'retained');
      assert.ok(b.calls().some((c) => c.join(' ') === `terminal close --terminal ${d.body.terminal_handle} --json`));
      assert.equal(b.state().terminals.some((t) => t.handle === d.body.terminal_handle), false, 'worker tab closed');
      assert.equal(b.state().terminals.some((t) => /orca-bridge-coordinator/.test(t.title)), true, 'coordinator tab kept');
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('5. health never creates a coordinator; dispatch creates it in the dispatch repo', async () => {
    const b = startBridge();
    try {
      await b.init();
      const h = await b.call({ action: 'health', verbose: true });
      assert.equal(h.isError, false);
      assert.equal(h.body.senderTerminal.ok, false);
      assert.equal(h.body.senderTerminal.pending, true);
      assert.equal(b.calls().some((c) => c[0] === 'terminal' && c[1] === 'create'), false, 'health created no tab');
      await b.call(dispatchArgs());
      const create = b.calls().find((c) => c[0] === 'terminal' && c[1] === 'create');
      assert.ok(create, 'coordinator created on dispatch');
      assert.equal(create[create.indexOf('--worktree') + 1], 'path:/fake/repos/app');
      assert.match(create[create.indexOf('--title') + 1], /orca-bridge-coordinator/);
      assert.equal(b.calls().some((c) => c[0] === 'worktree' && c[1] === 'list'), false, 'no first-project fallback');
      const h2 = await b.call({ action: 'health', verbose: true });
      assert.equal(h2.body.senderTerminal.ok, true, 'health now finds it');
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('4. a cancelled consuming await frees the client at once; the next await joins it', async () => {
    const b = startBridge({ FAKE_DEFAULT_SURFACE: 'terminal' });
    try {
      await b.init();
      const d = await b.call(dispatchArgs());
      const runId = d.body.run_id;
      // A1: consuming await with a long window, then cancelled.
      b.send({ id: 'a1', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 8000 } } });
      const t0 = Date.now();
      while (b.checkPids().length === 0 && Date.now() - t0 < 5000) await sleep(50);
      const [a1Pid] = b.checkPids();
      assert.ok(a1Pid, 'A1 is polling');
      b.send({ method: 'notifications/cancelled', params: { requestId: 'a1', reason: 'test' } });
      await sleep(200);

      // A peek is not queued behind the cancelled call's window.
      const p0 = Date.now();
      const peek = await b.call({ action: 'await', runId, waitMs: 0, peek: true });
      assert.equal(peek.body.ok, true);
      assert.ok(Date.now() - p0 < 2500, `peek took ${Date.now() - p0}ms`);
      assert.ok(pidAlive(a1Pid), 'A1 keeps polling (a batch is never cut off mid-read)');

      // A2 joins A1: a worker_done that lands now reaches A2 promptly.
      b.send({ id: 'a2', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 6000 } } });
      await sleep(300);
      b.setState((st) => {
        st.mail.push({ id: 'msg_1', type: 'worker_done', subject: 'done', body: 'done', taskId: 'task_fake1', dispatchId: 'ctx_fake1', outcome: 'succeeded' });
      });
      const m0 = Date.now();
      const a2 = await b.waitFor((m) => m.id === 'a2', 4000, 'A2');
      const body = JSON.parse(a2.result.content[0].text);
      assert.equal(body.summary.status, 'worker_done');
      assert.equal(body.redelivered, true, 'batch taken by the cancelled A1 is handed to A2');
      assert.ok(Date.now() - m0 < 2500);
      assert.equal(b.messages.some((m) => m.id === 'a1'), false, 'A1 never answered');

      // Without mail, the next await is bounded by its own window, not A1's.
      b.send({ id: 'a3', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 6000 } } });
      while (b.checkPids().length < 2 && Date.now() - m0 < 5000) await sleep(50);
      b.send({ method: 'notifications/cancelled', params: { requestId: 'a3', reason: 'test' } });
      await sleep(200);
      const w0 = Date.now();
      const a4 = await b.call({ action: 'await', runId, waitMs: 1500 }, { id: 'a4', ms: 10_000 });
      const took = Date.now() - w0;
      assert.equal(a4.body.summary.status, 'empty');
      assert.ok(took < 4000, `await bounded by its own 1.5 s window, took ${took}ms`);
    } finally {
      assert.equal(await b.close(), 0);
    }
  });
});

describe('review 4: cancelled mailbox reads', () => {
  it('B4. a cancelled await that comes back consumer_fenced never runs run-use or a retry', async () => {
    const b = startBridge({ FAKE_DEFAULT_SURFACE: 'terminal' });
    try {
      await b.init();
      const d = await b.call(dispatchArgs());
      const runId = d.body.run_id;
      b.setState((st) => { st.fenceAfterMs = 1500; });
      b.send({ id: 'f1', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 5000 } } });
      const t0 = Date.now();
      while (b.checkPids().length === 0 && Date.now() - t0 < 5000) await sleep(50);
      b.send({ method: 'notifications/cancelled', params: { requestId: 'f1', reason: 'test' } });
      const before = b.calls().length;
      await sleep(2500); // the fenced answer lands ~1.5 s after start
      const after = b.calls().slice(before);
      assert.deepEqual(after.filter((c) => c[1] === 'run-use'), [], 'no rebind for a cancelled caller');
      assert.deepEqual(after.filter((c) => c[1] === 'check'), [], 'no retry read for a cancelled caller');
      assert.match(b.stderr(), /caller cancelled; not rebinding or retrying \(consumer_fenced\)/);
      assert.equal(b.messages.some((m) => m.id === 'f1'), false);
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('B3. a request cancelled before its read starts starts no read', async () => {
    const b = startBridge({ FAKE_DEFAULT_SURFACE: 'terminal' });
    try {
      await b.init();
      const d = await b.call(dispatchArgs());
      const runId = d.body.run_id;
      const pids = b.checkPids().length;
      // Request and cancel in one write: the cancel lands during sender lookup.
      b.child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 'c0', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 5000 } } }) + '\n' +
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'c0' } }) + '\n',
      );
      await sleep(1000);
      assert.equal(b.checkPids().length, pids, 'no orca check started for a request cancelled before it began');
      const peek = await b.call({ action: 'await', runId, waitMs: 0, peek: true });
      assert.equal(peek.body.ok, true);
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('B3. EOF waits for every cancelled read, and a batch one of them takes is kept', async () => {
    const b = startBridge({ FAKE_DEFAULT_SURFACE: 'terminal' });
    const home = b.child.spawnargs ? null : null;
    try {
      await b.init();
      const d = await b.call(dispatchArgs());
      const runId = d.body.run_id;
      b.send({ id: 'e1', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 4000 } } });
      const t0 = Date.now();
      while (b.checkPids().length === 0 && Date.now() - t0 < 5000) await sleep(50);
      b.send({ method: 'notifications/cancelled', params: { requestId: 'e1' } });
      await sleep(200);
      b.child.stdin.end();
      await sleep(500);
      assert.equal(b.child.exitCode, null, 'still draining the cancelled read');
      b.setState((st) => { st.mail.push({ id: 'msg_e', type: 'worker_done', subject: 's', body: 'b', taskId: 'task_fake1', dispatchId: 'ctx_fake1', outcome: 'succeeded' }); });
      const code = await new Promise((r) => (b.child.exitCode !== null ? r(b.child.exitCode) : b.child.on('exit', r)));
      assert.equal(code, 0);
      assert.match(b.stderr(), /kept a await batch whose caller cancelled/);
      void home;
    } finally {
      if (b.child.exitCode === null) b.child.kill('SIGKILL');
    }
  });

  it('B5. a cancel received while the response is still being written keeps the batch', { skip: process.platform !== 'darwin' && 'stdout pipe writes are synchronous on this platform, so a cancel cannot arrive mid-write (decision is unit-tested in stdio-session)' }, async () => {
    // Slots are held until a response is flushed: allow enough for the fillers.
    const b = startBridge({ FAKE_DEFAULT_SURFACE: 'terminal', ORCA_BRIDGE_STDIO_MAX_ACTIVE: '64' });
    try {
      await b.init();
      const d = await b.call(dispatchArgs());
      const runId = d.body.run_id;
      b.setState((st) => { st.mail.push({ id: 'msg_big', type: 'worker_done', subject: 'big', body: 'x'.repeat(5_000), taskId: 'task_fake1', dispatchId: 'ctx_fake1', outcome: 'succeeded' }); });
      b.child.stdout.pause(); // the reader stalls…
      // …and the pipe fills with earlier responses, so w1's line stays pending
      // (a few large lines, well under the bridge's input-pause threshold).
      for (let i = 0; i < 40; i++) b.send({ id: `fill${i}`, method: 'tools/list' });
      await sleep(800);
      b.send({ id: 'w1', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 3000 } } });
      const t0 = Date.now();
      while (b.state().mail.length && Date.now() - t0 < 5000) await sleep(50);
      await sleep(800);
      b.send({ method: 'notifications/cancelled', params: { requestId: 'w1' } });
      await sleep(300);
      assert.equal(b.messages.some((m) => m.id === 'w1'), false, 'w1 still unwritten when the cancel arrived');
      b.child.stdout.resume();
      // The OS write of w1 completes now; the bridge must still keep the batch.
      await b.waitFor((m) => m.id === 'w1', 10_000, 'w1 line flushed');
      await sleep(200);
      const again = await b.call({ action: 'await', runId, waitMs: 2000 }, { id: 'w2', ms: 15_000 });
      assert.equal(again.body.summary.status, 'worker_done');
      assert.equal(again.body.redelivered, true, 'the cancelled response did not retire the batch');
    } finally {
      assert.equal(await b.close(), 0);
    }
  });
});

describe('review 5: cancelled rebind and the replay address', () => {
  it('B4. a cancel during the fenced rebind holds the next mutation until it settles, and starts no retry read', async () => {
    const b = startBridge({ FAKE_DEFAULT_SURFACE: 'terminal' });
    try {
      await b.init();
      const d = await b.call(dispatchArgs());
      const runId = d.body.run_id;
      b.setState((st) => { st.fenceAfterMs = 300; st.runUseDelayMs = 1500; });
      b.send({ id: 'r1', method: 'tools/call', params: { name: 'orca', arguments: { action: 'await', runId, waitMs: 5000 } } });
      const t0 = Date.now();
      while (!b.events().some((e) => e.ev === 'run-use-start' && e.t >= t0) && Date.now() - t0 < 8000) await sleep(25);
      assert.ok(b.events().some((e) => e.ev === 'run-use-start' && e.t >= t0), 'fenced await started its rebind');
      b.send({ method: 'notifications/cancelled', params: { requestId: 'r1', reason: 'test' } });
      await sleep(100);
      const checksBefore = b.checkPids().length;
      // A newer binding mutation of this client.
      const other = await b.call({ action: 'cli', args: ['orchestration', 'run-use', '--id', runId, '--json'] }, { id: 'r2', ms: 15_000 });
      assert.notEqual(other.isError, true, JSON.stringify(other.body).slice(0, 300));
      const ev = b.events().filter((e) => e.t >= t0).map((e) => e.ev);
      assert.deepEqual(ev, ['run-use-start', 'run-use-end', 'run-use-start', 'run-use-end'],
        'the newer run-use started only after the cancelled rebind settled');
      await sleep(500);
      assert.equal(b.checkPids().length, checksBefore, 'no retry read after a cancelled rebind');
      assert.equal(b.messages.some((m) => m.id === 'r1'), false);
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('B5. a consuming read whose sender lookup fails takes nothing from the mailbox', async () => {
    const b = startBridge({ ORCA_BRIDGE_SENDER_TERMINAL: 'term_coord', ORCA_BRIDGE_SENDER_SHARED: '1' });
    try {
      b.setState((st) => {
        st.terminals.push({ handle: 'term_coord', title: 'coord', worktree: '/fake/repos/app', connected: true, writable: true });
        st.failShow = { term_coord: 1 }; // the first lookup fails, the next one succeeds
        st.mail.push({ id: 'msg_k', type: 'worker_done', subject: 's', body: 'b', taskId: 'task_fake1', dispatchId: 'ctx_fake1', outcome: 'succeeded' });
      });
      await b.init();
      const r = await b.call({ action: 'await', runId: 'run_fake1', waitMs: 0 });
      assert.equal(b.calls().some((c) => c[0] === 'orchestration' && c[1] === 'check'), false, 'no consuming read without a replay key');
      assert.equal(b.state().mail.length, 1, 'the message is still in the mailbox');
      assert.equal(r.body.ok, false);
      assert.equal(r.body.error?.code, 'no_sender_terminal');
    } finally {
      assert.equal(await b.close(), 0);
    }
  });

  it('B5. with Orca unreachable, a mailbox read reports runtime_unavailable, not a sender retry', async () => {
    const b = startBridge({ ORCA_CLI_COMMAND: path.join(tmp, 'no-such-orca') });
    try {
      await b.init();
      const r = await b.call({ action: 'await', runId: 'run_fake1', waitMs: 0 });
      assert.equal(r.body.ok, false);
      assert.equal(r.body.error?.code, 'runtime_unavailable', JSON.stringify(r.body).slice(0, 300));
    } finally {
      assert.equal(await b.close(), 0);
    }
  });
});

describe('retained worker conversations', () => {
  const env = { FAKE_RETAIN: '1', ORCA_BRIDGE_TOOLSETS: 'status,dispatch' };
  const ask = (dispatchId, requestId = 'req') => ({
    action: 'follow_up', dispatchId, requestId, spec: 'Explain the input shape again.',
  });
  const wait = { action: 'await', runId: 'run_fake1', waitMs: 1000 };
  const inspect = { action: 'session_status', conversationId: 'ctx_fake1' };
  const starts = b => b.calls().filter(a => a[1] === 'worker-start');
  const launch = async b => {
    await b.init();
    const first = await b.call(dispatchArgs({ keepOpen: true }));
    assert.equal(first.body.follow_up_capable, true);
    assert.equal(first.body.conversation_id, 'ctx_fake1');
    return first.body;
  };

  it('retains one conversation across three successive turns and a bridge restart', async () => {
    let b = startBridge(env);
    try {
      const first = await launch(b);
      let current = first.dispatch_id;
      for (let n = 2; n <= 4; n++) {
        const done = (await b.call(wait)).body;
        assert.equal(done.summary.worker_done.dispatchId, current);
        assert.equal(done.next.action, 'report');
        const req = ask(current, 'turn-' + n);
        const next = (await b.call(req)).body;
        assert.equal(next.ok, true, JSON.stringify(next));
        assert.equal(next.dispatch_id, 'ctx_fake' + n);
        assert.equal(next.task_id, 'task_fake' + n);
        assert.equal(next.parent_dispatch_id, current);
        assert.equal(next.conversation_id, first.dispatch_id);
        if (n === 2) {
          await b.close();
          b = startBridge(env, b);
          await b.init();
        }
        assert.equal((await b.call(req)).body.dispatch_id, next.dispatch_id);
        assert.equal((await b.call({ ...req, spec: 'A changed request' })).isError, true);
        assert.equal((await b.call(inspect)).body.dispatch_id, next.dispatch_id);
        current = next.dispatch_id;
      }
      assert.equal(starts(b).length, 3);
      const original = b.calls().find(a => a[1] === 'dispatch');
      for (const argv of starts(b)) {
        assert.equal(argv[argv.indexOf('--terminal') + 1], first.terminal_handle);
        assert.equal(argv[argv.indexOf('--from') + 1], original[original.indexOf('--from') + 1]);
        assert.ok(argv.includes('--keep-open') && argv.includes('--spec-file'));
        assert.ok(!argv.some(x => ['--agent', '--worktree', '--setup', '--spec'].includes(x)));
        assert.ok(!argv.join(' ').includes(ask(current).spec));
      }
      for (const args of [
        { action: 'release', dispatchId: first.dispatch_id },
        { action: 'release', terminalHandle: first.terminal_handle },
        { action: 'cli', args: ['terminal', 'close', '--terminal', first.terminal_handle, '--json'] },
        { action: 'cli', args: ['terminal', 'close', '--terminal=' + first.terminal_handle, '--json'] },
      ]) assert.equal((await b.call(args)).isError, true, JSON.stringify(args));
      assert.ok(!b.calls().some(a => a[1] === 'worker-release' || a[1] === 'close'));
      await b.call(wait);
      const close = await b.call({ action: 'release', dispatchId: current, terminalHandle: first.terminal_handle });
      assert.equal(close.body.ok, true, JSON.stringify(close.body));
      assert.match(close.body.note, /kept open for follow-ups/);
      assert.equal((await b.call(ask(current))).isError, true);
    } finally { await b.close(); }
  });

  for (const failure of ['releaseFails', 'resetOnRelease']) {
    it('never closes a retained terminal after ' + failure, async () => {
      const b = startBridge(env);
      try {
        const first = await launch(b);
        await b.call(wait);
        b.setState(s => { s[failure] = true; });
        assert.equal((await b.call({ action: 'release', dispatchId: first.dispatch_id })).isError, true);
        assert.ok(!b.calls().some(a => a[1] === 'close'));
        if (failure === 'releaseFails') {
          // A refused release had no effect, so the owner can release again.
          b.setState(s => { s.releaseFails = false; });
          const again = await b.call({ action: 'release', dispatchId: first.dispatch_id });
          assert.equal(again.body.ok, true, JSON.stringify(again.body));
        }
      } finally { await b.close(); }
    });
  }

  it('preserves ordinary in-process mailbox access if the signed store becomes unreadable', async () => {
    const b = startBridge();
    try {
      await b.init();
      const first = (await b.call(dispatchArgs())).body;
      fs.writeFileSync(path.join(b.home, '.orca-bridge', 'dispatch-ownership.json'), '{}');
      const result = await b.call({ action: 'await', runId: first.run_id, waitMs: 0 });
      assert.equal(result.body.ok, true);
      assert.equal((await b.call({ action: 'check', runId: 'unknown', waitMs: 0 })).isError, true);
    } finally { await b.close(); }
  });

  it('rejects a foreign retained Run before sender creation, binding or inbox reads', async () => {
    let b = startBridge(env);
    try {
      const first = await launch(b);
      assert.equal((await b.call({ ...wait, action: 'check' })).body.error, 'use_await');
      await b.close();
      const file = path.join(b.home, '.orca-bridge', 'dispatch-ownership.json');
      const result = await updateSignedJsonFile(file, createLocalHmacSigner(KEY), ({ payload }) => ({
        ...payload, bindings: payload.bindings.map(row => ({ ...row, clientKey: 'other' })),
      }));
      assert.equal(result.ok, true);
      b = startBridge(env, b);
      await b.init();
      const n = b.calls().length;
      for (const args of [inspect, ask(first.dispatch_id), wait, { ...wait, action: 'check' },
        dispatchArgs({ runId: first.run_id }), { action: 'release', dispatchId: first.dispatch_id }]) {
        assert.equal((await b.call(args)).isError, true, args.action);
      }
      assert.deepEqual(b.calls().slice(n), []);
    } finally { await b.close(); }
  });

  it('recovers a lost completion without consuming newer mail or rebinding', async () => {
    const b = startBridge(env);
    try {
      const first = await launch(b);
      b.setState(s => {
        s.history = s.mail;
        s.mail = [{ id: 'msg_next', type: 'status', from_handle: first.terminal_handle, body: 'Later' }];
      });
      const n = b.calls().length;
      const recovered = (await b.call({ ...wait, all: true })).body;
      assert.equal(recovered.summary.worker_done.dispatchId, first.dispatch_id);
      assert.equal(b.state().mail.length, 1);
      assert.ok(!b.calls().slice(n).some(argv => argv.includes('run-use')));
      assert.equal((await b.call(ask(first.dispatch_id))).body.ok, true);
    } finally { await b.close(); }
  });

  it('delivers retained events in order, requires a report, and refuses deferred starts', async () => {
    const b = startBridge(env);
    try {
      const first = await launch(b);
      const req = ask(first.dispatch_id);
      assert.equal((await b.call(req)).body.error, 'report_required');
      b.setState(s => {
        const [done] = s.mail;
        const note = { id: 'msg_s', type: 'status', from_handle: first.terminal_handle,
          thread_id: 'msg_q', body: 'Checkpoint' };
        s.mail = [note, { ...note, id: 'msg_q', type: 'question' },
          { ...done, id: 'msg_f', from_handle: 'foreign', body: 'hidden-1' },
          { ...done, id: 'msg_z', dispatchId: 'ctx_foreign', body: 'hidden-2' },
          { ...note, id: 'msg_s2' }, done];
        s.deferred = true;
      });
      const result = (await b.call(wait)).body;
      assert.deepEqual(result.messages.map(m => m.id), ['msg_s', 'msg_q', 'msg_s2', 'msg_1']);
      assert.equal(result.messages[0].thread_id, 'msg_q');
      assert.doesNotMatch(JSON.stringify(result), /hidden-/);
      assert.equal((await b.call(req)).body.error, 'delivery_uncertain');
      assert.equal((await b.call(inspect)).body.dispatch_id, first.dispatch_id);
    } finally { await b.close(); }
  });

  it('reads progress without draining mail and scopes each active message', async () => {
    const b = startBridge(env);
    try {
      b.setState(s => { s.active = true; });
      const first = await launch(b);
      const msg = { action: 'message', dispatchId: first.dispatch_id, requestId: 'm1',
        kind: 'question', body: 'Which case failed?' };
      const state = (await b.call(inspect)).body;
      assert.equal(state.progress_note, 'Checking the input shape');
      assert.ok(!JSON.stringify(state).includes('PRIVATE'));
      assert.ok(!b.calls().some(a => a[1] === 'check'));
      assert.equal((await b.call(ask(first.dispatch_id))).isError, true);
      b.setState(s => { s.agentState = 'unknown'; });
      assert.equal((await b.call(msg)).isError, true);
      b.setState(s => { delete s.agentState; });
      for (const m of [msg, msg, { ...msg, requestId: 'm2', kind: 'guidance' }]) {
        assert.equal((await b.call(m)).body.message_id, 'msg_reply');
      }
      assert.equal((await b.call({ ...msg, body: 'Different text' })).isError, true);
      assert.equal((await b.call({ ...msg, args: ['status'] })).isError, true);
      const sent = b.calls().filter(a => a[0] === 'orchestration' && a[1] === 'send');
      assert.equal(sent.length, 2);
      assert.ok(sent.every(a => a.includes('dispatch:ctx_fake1') && a.includes('immediate') && !a.includes(msg.body)));
      assert.equal(starts(b).length, 0);
    } finally { await b.close(); }
  });

  it('rejects stale identities, ambiguous sessions, wait prompts and duplicate uncertain starts', async () => {
    const b = startBridge(env);
    try {
      const first = await launch(b);
      const req = ask(first.dispatch_id);
      await b.call(wait);
      for (const [key, value] of Object.entries({ session: 'reset', incarnation: 'new', ambiguous: true,
        permission: true, agentState: 'working', busy: true })) {
        b.setState(s => { s[key] = value; });
        assert.equal((await b.call(req)).isError, true, key);
        b.setState(s => { delete s[key]; });
      }
      assert.equal((await b.call({ ...req, terminalHandle: first.terminal_handle })).isError, true);
      assert.equal(starts(b).length, 0);
      b.setState(s => { s.lost = true; });
      const results = await Promise.all([b.call(req), b.call(req)]);
      assert.ok(results.every(r => r.body.error === 'delivery_uncertain'));
      assert.equal(starts(b).length, 1);
    } finally { await b.close(); }
  });
});

it('deduplicates an opt-in launch after restart without persisting the brief', async () => {
  const args = dispatchArgs({ requestId: 'event-123', keepOpen: true, spec: 'Look at sample input' });
  const env = { FAKE_RETAIN: '1' };
  let b = startBridge(env);
  try {
    await b.init();
    assert.equal((await b.call({ ...args, requestId: ' ' })).isError, true);
    const first = await b.call(args);
    assert.equal(first.body.ok, true);
    await b.close();
    b = startBridge(env, b);
    await b.init();
    const again = await b.call(args);
    assert.equal(again.body.replayed, true);
    assert.equal(again.body.follow_up_capable, undefined);
    assert.equal(again.body.dispatch_id, first.body.dispatch_id);
    assert.equal(again.body.conversation_id, first.body.conversation_id);
    assert.equal((await b.call({ ...args, spec: 'Other work' })).body.error, 'request_conflict');
    assert.equal(b.calls().filter(a => a[1] === 'run-create').length, 1);
  } finally { await b.close(); }
});
