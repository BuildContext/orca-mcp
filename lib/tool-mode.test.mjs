/** Exercise discovery and direct calls over both transports without a live Orca. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { hermeticEnv } from './test-env.mjs';
import { ACTION_ANNOTATIONS, ORCA_TOOL_ANNOTATIONS, ORCA_OUTPUT_SCHEMA } from './audit.mjs';

const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const token = 'tool-mode-test-token-01234567';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tools-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cli = path.join(home, 'orca');
  fs.writeFileSync(cli, `#!/bin/sh
echo "$@" >> "$HOME/calls"
echo '{"ok":true,"result":{"messages":[],"terminal":{"handle":"term_coord","connected":true}}}'
`, { mode: 0o755 });
  return hermeticEnv({
    ORCA_BRIDGE_TOKEN: token,
    ORCA_BRIDGE_STORE_SIGNER_KEY: 'a'.repeat(64),
    ORCA_BRIDGE_AUDIT_DIR: home,
    ORCA_BRIDGE_SENDER_TERMINAL: 'term_coord',
    ORCA_CLI_COMMAND: cli,
  }, { home });
}

async function bridge(t, transport, mode, extra = {}, flags = []) {
  const env = fixture(t);
  if (mode !== undefined) env.ORCA_BRIDGE_TOOL_MODE = mode;
  Object.assign(env, extra);
  let port;
  if (transport === 'http') {
    const socket = net.createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
  }
  const args = port ? ['--port', String(port)] : ['--stdio'];
  const child = spawn(process.execPath, [server, ...args, ...flags], { env });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  if (port) {
    while (true) {
      const line = await lines.next();
      assert.ok(!line.done, 'server exited before listening');
      if (line.value.includes('listening on')) break;
    }
  }
  let id = 0;
  async function rpc(method, params = {}) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    let response;
    if (port) {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST', body,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
      });
      assert.equal(res.status, 200);
      response = await res.json();
    } else {
      child.stdin.write(body + '\n');
      response = JSON.parse((await lines.next()).value);
    }
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }
  const init = await rpc('initialize', { protocolVersion: '2025-11-25' });
  const { tools } = await rpc('tools/list');
  return {
    tools, instructions: init.instructions,
    call: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    audit: () => fs.readFileSync(path.join(env.HOME, 'audit.ndjson'), 'utf8').trim().split('\n').map(JSON.parse),
    calls: () => fs.existsSync(path.join(env.HOME, 'calls')) ? fs.readFileSync(path.join(env.HOME, 'calls'), 'utf8') : '',
  };
}

const names = ['orca_health', 'orca_guide', 'orca_check', 'orca_dispatch', 'orca_await', 'orca_release', 'orca_cli'];
const text = result => result.content[0].text;

for (const transport of ['stdio', 'http']) {
  it(transport + ' preserves default discovery, aliases, implicit calls and errors', { timeout: 20000 }, async t => {
    const base = await bridge(t, transport);
    assert.deepEqual(base.tools.map(x => x.name), ['orca']);
    assert.deepEqual(base.tools[0].annotations, ORCA_TOOL_ANNOTATIONS);
    assert.deepEqual(base.tools[0].outputSchema, ORCA_OUTPUT_SCHEMA);
    assert.match(base.instructions, /Single tool/);
    const health = await base.call('orca');
    assert.equal(health.structuredContent.statusProbe.ok, true);
    assert.deepEqual(await base.call('bridge_health'), health);
    assert.equal((await base.call('orca', { args: ['status', '--json'] })).isError, false);
    assert.deepEqual(await base.call('coordinator'), await base.call('orca', { action: 'guide' }));
    assert.match(text(await base.call('orca', { action: 'bad' })), /^Error: unknown action "bad"/);
    assert.equal((await base.call('orca_health')).isError, true);
    const unified = await bridge(t, transport, 'unified');
    assert.deepEqual(unified.tools, base.tools);
    assert.equal(unified.instructions, base.instructions);

    const both = await bridge(t, transport, 'both');
    assert.deepEqual(both.tools[0], base.tools[0]);
    assert.deepEqual(both.tools.slice(1).map(x => x.name), names);
    assert.deepEqual(await both.call('orca_health'), await both.call('orca', { action: 'health' }));
    assert.deepEqual(await both.call('orca_guide'), await both.call('coordinator'));
    const wait = { runId: 'run_1', waitMs: 0, peek: true };
    const mail = await both.call('orca_await', wait);
    assert.equal(mail.isError, false);
    assert.equal(mail.structuredContent.run_id, wait.runId);
    assert.deepEqual(mail.structuredContent, JSON.parse(text(mail)));
    for (const action of ['dispatch', 'await', 'cli']) {
      const invalid = await both.call('orca_' + action);
      assert.equal(invalid.isError, true);
      assert.deepEqual(invalid, await both.call('orca', { action }));
    }
    assert.equal((await both.call('orca_health', { action: 'guide' })).isError, true);
    // The old direct alias ignores an action argument in compatibility modes.
    for (const client of [base, both]) {
      await client.call('orca_check', { action: 'guide', waitMs: 0 });
      assert.equal(client.audit().at(-1).action, 'check');
    }
  });

  it(transport + ' binds split calls to advertised operations and keeps the safety gates', { timeout: 20000 }, async t => {
    const b = await bridge(t, transport, 'split');
    assert.deepEqual(b.tools.map(x => x.name), names);
    assert.doesNotMatch(b.instructions, /Single tool/);
    for (const tool of b.tools) {
      const action = tool.name.slice(5);
      const { note, ...hints } = ACTION_ANNOTATIONS[action];
      assert.deepEqual(tool.annotations, hints);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.ok(!('action' in tool.inputSchema.properties));
      assert.equal(!!tool.outputSchema, ['health', 'await'].includes(action));
    }
    assert.deepEqual(Object.keys(b.tools[0].inputSchema.properties), ['verbose']);
    for (const name of ['orca', 'coordinator', 'check', 'dispatch_worker', 'cli', 'orca_memory', 'orca_orch', 'other']) {
      assert.equal((await b.call(name, { action: 'health' })).isError, true, name);
    }
    for (const name of names) {
      const denied = await b.call(name, { action: 'dispatch', spec: 'private brief' });
      assert.equal(denied.isError, true);
      assert.match(text(denied), /action/);
    }
    assert.equal((await b.call('orca_health', { args: ['status'] })).isError, true);
    assert.match(text(await b.call('orca_cli', { args: ['worktree', 'create', '--agent', 'x', '--prompt', 'x'] })), /forbidden_handoff/);
    assert.match(text(await b.call('orca_cli', { args: ['terminal', 'close', '--terminal', 'term_foreign', '--json'] })), /handle_not_owned/);
    assert.equal(b.calls(), '');
    const health = await b.call('orca_health', { verbose: true });
    assert.equal(health.structuredContent.verbose, true);
    assert.deepEqual(JSON.parse(text(health)), health.structuredContent);
    const before = b.calls();
    assert.match(text(await b.call('orca_release', { dispatchId: 'foreign' })), /ownership_denied/);
    assert.equal(b.calls(), before);
    const records = b.audit();
    assert.equal(records.at(-1).action, 'release');
    assert.equal(records.at(-2).action, 'health');
    assert.doesNotMatch(JSON.stringify(records), /private brief/);
  });
}

it('filters by tier and optional host commands, including CLI per-argv checks', { timeout: 15000 }, async t => {
  const b = await bridge(t, 'stdio', 'split', {
    ORCA_BRIDGE_ORCH_CMD: '/bin/false', ORCA_BRIDGE_MEMORY_CMD: '/bin/false',
    ORCA_BRIDGE_TOOLSETS: 'admin,dispatch',
  }, ['--read-only']);
  assert.deepEqual(b.tools.map(x => x.name), ['orca_health', 'orca_guide', 'orca_check', 'orca_cli', 'orca_memory']);
  for (const name of ['orca_orch', 'orca_dispatch', 'orca_await', 'orca_release']) {
    assert.equal((await b.call(name)).isError, true);
  }
  assert.match(text(await b.call('orca_health', { action: 'dispatch', spec: 'ignore' })), /selector/);
  assert.match(text(await b.call('orca_cli', { args: ['terminal', 'send', '--terminal', 'x'] })), /toolset_denied/);
  assert.equal(b.calls(), '');
  assert.equal((await b.call('orca_cli', { args: ['status', '--json'] })).isError, false);
  await b.call('orca_memory', { command: 'invalid' });
  assert.equal(b.audit().at(-1).action, 'hs');
  const d = await bridge(t, 'stdio', 'split', { ORCA_BRIDGE_TOOLSETS: 'dispatch', ORCA_BRIDGE_ORCH_CMD: '/bin/false' });
  assert.deepEqual(d.tools.map(x => x.name), ['orca_dispatch', 'orca_await', 'orca_release', 'orca_cli', 'orca_orch']);
  assert.equal((await d.call('orca_check')).isError, true);
  assert.equal(d.calls(), '');
});

it('rejects invalid explicit modes before serving', t => {
  for (const mode of ['', 'unknown']) {
    const result = spawnSync(process.execPath, [server, '--stdio'], {
      env: { ...fixture(t), ORCA_BRIDGE_TOOL_MODE: mode }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ORCA_BRIDGE_TOOL_MODE/);
    assert.equal(result.stdout, '');
  }
});
