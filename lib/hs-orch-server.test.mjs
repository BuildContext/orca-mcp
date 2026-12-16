/**
 * action=orch / action=hs through the real server over stdio: disabled by
 * default, runs the scheme script from ORCA_BRIDGE_HS_DIR with a scrubbed env,
 * and refuses owner/coordinator commands before anything is spawned.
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
let hsDir;
let fakeOrca;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-hs-orch-'));
  fakeOrca = path.join(tmp, 'orca');
  fs.writeFileSync(fakeOrca, '#!/bin/sh\necho \'{"ok":false,"error":{"code":"fake","message":"fake orca"}}\'\nexit 1\n', { mode: 0o755 });
  hsDir = path.join(tmp, 'dev-tools');
  const scripts = path.join(hsDir, 'orchestration-hindsight', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, 'orch.mjs'), [
    "const secretLeak = Object.keys(process.env).filter((k) => /TOKEN|ORCA_BRIDGE_/.test(k));",
    "console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), hsDir: process.env.RHNK_HS_DIR, coord: process.env.RHNK_ORCH_COORDINATOR || null, secretLeak }));",
    '',
  ].join('\n'));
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

describe('action=orch/hs over stdio', () => {
  it('is off unless ORCA_BRIDGE_HS_DIR is set', async () => {
    const c = client({});
    await c.init();
    const r = await c.call({ action: 'orch', command: 'preflight' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'hs_orch_disabled');
    await c.close();
  });

  it('lists command/params in the tool schema', async () => {
    const c = client({});
    await c.init();
    const m = await c.rpc('tools/list', {});
    const props = m.result.tools[0].inputSchema.properties;
    assert.ok(props.command && props.params);
    assert.match(props.action.description, /orch \| hs/);
    await c.close();
  });

  it('runs orch preflight from the clone with a scrubbed env', async () => {
    const c = client({ ORCA_BRIDGE_HS_DIR: hsDir, ORCA_BRIDGE_HS_COORDINATOR: 'orca_session_id:coord1' });
    await c.init();
    const r = await c.call({ action: 'orch', command: 'preflight', params: { preset: 'std' } });
    assert.equal(r.ok, true, JSON.stringify(r));
    const out = JSON.parse(r.stdout.trim());
    assert.deepEqual(out.argv, ['preflight', '--preset', 'std']);
    assert.equal(fs.realpathSync(out.cwd), fs.realpathSync(hsDir));
    assert.equal(out.coord, 'orca_session_id:coord1');
    assert.deepEqual(out.secretLeak, []);
    await c.close();
  });

  it('refuses owner commands and bad params without spawning', async () => {
    const c = client({ ORCA_BRIDGE_HS_DIR: hsDir });
    await c.init();
    for (const [action, command] of [['orch', 'launch'], ['orch', 'handoff'], ['orch', 'owner-run'], ['hs', 'note'], ['hs', 'apply']]) {
      const r = await c.call({ action, command });
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'hs_orch_bad_input', `${action} ${command}`);
    }
    const bad = await c.call({ action: 'orch', command: 'preflight', params: { preset: '--x' } });
    assert.equal(bad.error.code, 'hs_orch_bad_input');
    await c.close();
  });
});
