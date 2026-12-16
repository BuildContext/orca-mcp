/**
 * action=orch / action=memory through the real server over stdio: disabled by
 * default, runs the configured host command with a scrubbed env, and refuses
 * owner/coordinator commands before anything is spawned.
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
const TOKEN = 'hs-orch-test-token-0123456789abcdef';
const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

let tmp;
let orchDir;
let orchCmd;
let memoryCmd;
let fakeOrca;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-hs-orch-'));
  fakeOrca = path.join(tmp, 'orca');
  fs.writeFileSync(fakeOrca, '#!/bin/sh\necho \'{"ok":false,"error":{"code":"fake","message":"fake orca"}}\'\nexit 1\n', { mode: 0o755 });
  orchDir = path.join(tmp, 'orchestration');
  fs.mkdirSync(orchDir);
  // The fake toolkit: a node script started through ORCA_NODE by a shell wrapper,
  // the way an operator's wrapper would run a node-based toolkit.
  const report = path.join(tmp, 'report.mjs');
  fs.writeFileSync(report, [
    "const secretLeak = Object.keys(process.env).filter((k) => /TOKEN|ORCA_BRIDGE_/.test(k));",
    'console.log(JSON.stringify({',
    "  tool: process.env.FAKE_TOOL, argv: process.argv.slice(2), cwd: process.cwd(),",
    "  orchDir: process.env.ORCA_ORCH_DIR || null, coord: process.env.ORCA_ORCH_COORDINATOR || null,",
    "  node: process.env.ORCA_NODE || null, secretLeak,",
    '}));',
    '',
  ].join('\n'));
  orchCmd = path.join(tmp, 'orch-cmd');
  memoryCmd = path.join(tmp, 'memory-cmd');
  for (const [file, tool] of [[orchCmd, 'orch'], [memoryCmd, 'memory']]) {
    fs.writeFileSync(file, `#!/bin/sh\nFAKE_TOOL=${tool} exec "$ORCA_NODE" "${report}" "$@"\n`, { mode: 0o755 });
  }
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function client(envExtra) {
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
      GH_TOKEN: 'should-not-leak',
      ...envExtra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = `r${++n}`;
    const timer = setTimeout(() => reject(new Error(`timeout ${method}; stderr: ${stderr.slice(-400)}`)), 15_000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (args) => {
    const m = await rpc('tools/call', { name: 'orca', arguments: args });
    const text = m.result?.content?.[0]?.text ?? JSON.stringify(m.error);
    return JSON.parse(text);
  };
  return {
    async init() {
      await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    },
    rpc,
    call,
    async close() {
      child.stdin.end();
      const t = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await new Promise((r) => child.on('exit', r));
      clearTimeout(t);
    },
  };
}

describe('action=orch/memory over stdio', () => {
  it('is off unless the commands are set', async () => {
    const c = client({});
    await c.init();
    const r = await c.call({ action: 'orch', command: 'preflight' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'hs_orch_disabled');
    assert.match(r.error.message, /ORCA_BRIDGE_ORCH_CMD/);
    await c.close();
  });

  it('keeps memory off when only the orch command is set', async () => {
    const c = client({ ORCA_BRIDGE_ORCH_CMD: orchCmd });
    await c.init();
    const r = await c.call({ action: 'memory', command: 'brief' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'hs_orch_disabled');
    assert.match(r.error.message, /ORCA_BRIDGE_MEMORY_CMD/);
    await c.close();
  });

  it('lists command/params in the tool schema', async () => {
    const c = client({});
    await c.init();
    const m = await c.rpc('tools/list', {});
    const props = m.result.tools[0].inputSchema.properties;
    assert.ok(props.command && props.params);
    assert.match(props.action.description, /orch \| memory/);
    await c.close();
  });

  it('runs orch preflight with a scrubbed env in the orchestration dir', async () => {
    const c = client({
      ORCA_BRIDGE_ORCH_CMD: orchCmd,
      ORCA_BRIDGE_ORCH_DIR: orchDir,
      ORCA_BRIDGE_ORCH_COORDINATOR: 'orca_session_id:coord1',
    });
    await c.init();
    const r = await c.call({ action: 'orch', command: 'preflight', params: { preset: 'std' } });
    assert.equal(r.ok, true, JSON.stringify(r));
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.tool, 'orch');
    assert.deepEqual(out.argv, ['preflight', '--preset', 'std']);
    assert.equal(fs.realpathSync(out.cwd), fs.realpathSync(orchDir));
    assert.equal(out.orchDir, orchDir);
    assert.equal(out.coord, 'orca_session_id:coord1');
    assert.equal(out.node, process.execPath);
    assert.deepEqual(out.secretLeak, []);
    // orchDir is not a git tree: the refresh is reported and skipped.
    assert.equal(r.orchDirRefresh.reason, 'not_a_git_tree');
    await c.close();
  });

  it('runs memory brief through action=memory and its alias hs', async () => {
    const c = client({ ORCA_BRIDGE_MEMORY_CMD: memoryCmd });
    await c.init();
    for (const action of ['memory', 'hs']) {
      const r = await c.call({ action, command: 'brief', params: { repos: 'alpha,beta' } });
      assert.equal(r.ok, true, JSON.stringify(r));
      const out = JSON.parse(r.stdout.trim());
      assert.equal(out.tool, 'memory');
      assert.deepEqual(out.argv, ['brief', '--repos', 'alpha,beta']);
      assert.deepEqual(out.secretLeak, []);
    }
    const h = await c.call({ action: 'health', verbose: true });
    assert.equal(h.hsOrch.enabled, true);
    assert.deepEqual(Object.keys(h.hsOrch.commands), ['hs']);
    await c.close();
  });

  it('refuses owner commands and bad params without spawning', async () => {
    const c = client({ ORCA_BRIDGE_ORCH_CMD: orchCmd, ORCA_BRIDGE_MEMORY_CMD: memoryCmd });
    await c.init();
    for (const [action, command] of [['orch', 'launch'], ['orch', 'handoff'], ['orch', 'owner-run'], ['memory', 'note'], ['hs', 'apply']]) {
      const r = await c.call({ action, command });
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'hs_orch_bad_input', `${action} ${command}`);
    }
    const bad = await c.call({ action: 'orch', command: 'preflight', params: { preset: '--x' } });
    assert.equal(bad.error.code, 'hs_orch_bad_input');
    const pr = await c.call({ action: 'orch', command: 'pr-loop', params: { repo: 'example-org/app', pr: '1', sha: 'abcdef1', run: '2000-01-01-demo.md' } });
    assert.equal(pr.error.code, 'hs_orch_bad_input');
    assert.match(pr.error.message, /ORCA_BRIDGE_ORCH_GH_OWNERS/);
    await c.close();
  });
});
