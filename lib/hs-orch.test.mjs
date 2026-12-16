import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  HS_ORCH_COMMANDS,
  HS_ORCH_FORBIDDEN,
  HsOrchInputError,
  resolveHsOrchConfig,
  buildHsOrchInvocation,
  resolveHsOrchRequest,
  senderRepoHintForOrch,
  buildHsOrchSpawn,
  childEnv,
  parseOrchStartJson,
  clipOutput,
  hsOrchHealth,
} from './hs-orch.mjs';

const RUN = '2000-01-01-demo.md';

const cfg = resolveHsOrchConfig(
  {
    ORCA_BRIDGE_ORCH_CMD: '/opt/toolkit/bin/orch',
    ORCA_BRIDGE_MEMORY_CMD: '/opt/toolkit/bin/memory',
    ORCA_BRIDGE_ORCH_DIR: '/srv/toolkit/orchestration',
    ORCA_BRIDGE_ORCH_RUNS_DIR: '/srv/toolkit-runlog/runs',
    ORCA_BRIDGE_ORCH_COORDINATOR: 'orca_session_id:abc123',
    ORCA_BRIDGE_ORCH_GH_OWNERS: 'example-org, Other-Org',
  },
  { stateDir: '/state' },
);

function build(tool, command, params, c = cfg) {
  const staged = [];
  const stage = (kind, text) => {
    const f = `/state/hs-orch/${staged.length}-${kind}.md`;
    staged.push({ f, kind, text });
    return f;
  };
  const inv = buildHsOrchInvocation(tool, command, params, { stage, cfg: c });
  return { inv, staged };
}

function rejects(tool, command, params, re, c = cfg) {
  assert.throws(() => build(tool, command, params, c), (e) => e instanceof HsOrchInputError && (!re || re.test(e.message)));
}

describe('hs-orch config', () => {
  it('is off without ORCA_BRIDGE_ORCH_CMD and ORCA_BRIDGE_MEMORY_CMD', () => {
    assert.equal(resolveHsOrchConfig({}, { stateDir: '/s' }), null);
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_DIR: '/x' }, { stateDir: '/s' }), null);
    assert.equal(hsOrchHealth(null).enabled, false);
    assert.match(hsOrchHealth(null).note, /ORCA_BRIDGE_ORCH_CMD/);
  });
  it('rejects relative paths, a bad coordinator and a bad owner', () => {
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: 'bin/orch' }, {}).enabled, false);
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_MEMORY_CMD: 'memory' }, {}).enabled, false);
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/x', ORCA_BRIDGE_ORCH_DIR: 'rel' }, {}).enabled, false);
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/x', ORCA_BRIDGE_ORCH_RUNS_DIR: 'rel' }, {}).enabled, false);
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/x', ORCA_BRIDGE_ORCH_COORDINATOR: 'term_1' }, {}).enabled, false);
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/x', ORCA_BRIDGE_ORCH_GH_OWNERS: 'ok,-bad' }, {}).enabled, false);
  });
  it('reads paths and owners', () => {
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.orchCmd, '/opt/toolkit/bin/orch');
    assert.equal(cfg.memoryCmd, '/opt/toolkit/bin/memory');
    assert.equal(cfg.runsDir, '/srv/toolkit-runlog/runs');
    assert.deepEqual(cfg.ghOwners, ['example-org', 'Other-Org']);
    assert.equal(cfg.stageDir, '/state/hs-orch');
    assert.equal(cfg.cwd, '/srv/toolkit/orchestration');
    const h = hsOrchHealth(cfg);
    assert.equal(h.coordinator, 'orca_session_id:abc123');
    assert.deepEqual(Object.keys(h.commands), ['orch', 'hs']);
  });
  it('enables each action on its own', () => {
    const orchOnly = resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/bin/orch' }, { stateDir: '/s' });
    const h = hsOrchHealth(orchOnly);
    assert.equal(h.orch, true);
    assert.equal(h.memory, false);
    assert.deepEqual(Object.keys(h.commands), ['orch']);
    assert.ok(!h.commands.orch.includes('pr-loop'), 'pr-loop hidden without an owner allowlist');
    assert.equal(orchOnly.cwd, '/s');
    const memOnly = resolveHsOrchConfig({ ORCA_BRIDGE_MEMORY_CMD: '/bin/memory' }, { stateDir: '/s' });
    assert.deepEqual(Object.keys(hsOrchHealth(memOnly).commands), ['hs']);
  });
});

describe('hs-orch allowlist', () => {
  it('never exposes owner/coordinator commands', () => {
    for (const t of Object.keys(HS_ORCH_COMMANDS)) {
      for (const c of HS_ORCH_COMMANDS[t]) assert.ok(!HS_ORCH_FORBIDDEN.includes(c), `${t} ${c}`);
    }
    for (const c of ['launch', 'handoff', 'owner-run']) rejects('orch', c, {}, /owner\/coordinator only/);
    for (const c of ['note', 'digest', 'apply', 'audit']) rejects('hs', c, {}, /owner\/coordinator only/);
    for (const c of ['note', 'digest']) rejects('memory', c, {}, /^memory (note|digest) .*owner\/coordinator only/);
    rejects('orch', 'merge', {}, /unknown orch command/);
    rejects('cli', 'start', {}, /unknown tool/);
  });
  it('rejects unknown params and values that look like flags', () => {
    rejects('orch', 'preflight', { preset: 'x', extra: 1 }, /unknown params extra/);
    rejects('orch', 'preflight', { preset: '--all' });
    rejects('orch', 'start', { role: 'worker', brief: 'b', name: '-x' });
    rejects('orch', 'start', { role: 'owner', brief: 'b' });
    rejects('orch', 'start', { role: 'worker', brief: 'b', repo: '/etc' });
    rejects('orch', 'run-init', { name: '../x.md', body: 'b' });
    rejects('orch', 'pr-loop', { repo: 'evil/x', pr: '1', sha: 'abcdef1', run: RUN }, /owner "evil" is not allowed/);
    rejects('orch', 'pr-loop', { repo: '-x/y', pr: '1', sha: 'abcdef1', run: RUN });
  });
  it('refuses pr-loop when no GitHub owner is allowed', () => {
    const noOwners = resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/bin/orch' }, { stateDir: '/s' });
    rejects('orch', 'pr-loop', { repo: 'example-org/app', pr: '1', sha: 'abcdef1', run: RUN }, /ORCA_BRIDGE_ORCH_GH_OWNERS/, noOwners);
  });
});

describe('hs-orch invocations', () => {
  it('preflight', () => {
    const { inv } = build('orch', 'preflight', { preset: 'std' });
    assert.deepEqual(inv.argv, ['preflight', '--preset', 'std']);
    assert.equal(inv.mutating, false);
  });
  it('start stages the brief and always asks for JSON', () => {
    const { inv, staged } = build('orch', 'start', {
      role: 'worker', brief: '--rm -rf\nline 2', name: 'w1', repo: 'name:example-repo', title: 'test wave ü',
    });
    assert.deepEqual(inv.argv, [
      'start', '--role', 'worker', '--name', 'w1', '--repo', 'name:example-repo', '--title=test wave ü',
      '--brief', '/state/hs-orch/0-brief.md', '--json',
    ]);
    assert.equal(staged[0].text, '--rm -rf\nline 2');
    assert.equal(inv.json, true);
  });
  it('start needs a brief unless it is a retry', () => {
    rejects('orch', 'start', { role: 'worker' }, /brief is required/);
    const { inv } = build('orch', 'start', { role: 'worker', retryOf: 'ctx_abc', task: 'task_1' });
    assert.ok(inv.argv.includes('--retry-of'));
  });
  it('run-init stages the body', () => {
    const { inv, staged } = build('orch', 'run-init', { name: RUN, body: 'Run: demo' });
    assert.deepEqual(inv.argv, ['run-init', '--name', RUN, '--file', '/state/hs-orch/0-run.md']);
    assert.equal(staged[0].kind, 'run');
  });
  it('log takes exactly one operation', () => {
    rejects('orch', 'log', { run: RUN }, /exactly one/);
    rejects('orch', 'log', { run: RUN, line: 'a', row: 'b' }, /exactly one/);
    const { inv } = build('orch', 'log', { run: RUN, line: 'start\nsecond' });
    assert.deepEqual(inv.argv, ['log', '--run', RUN, '--line=start second']);
  });
  it('log summary is staged', () => {
    const { inv, staged } = build('orch', 'log', { run: RUN, summary: 'all done\n- PR merged' });
    assert.deepEqual(inv.argv, ['log', '--run', RUN, '--summary-file', '/state/hs-orch/0-summary.md']);
    assert.equal(staged[0].text, 'all done\n- PR merged');
  });
  it('ask puts the text after -- and passes the run file from runsDir', () => {
    const { inv } = build('orch', 'ask', { run: RUN, text: '--to evil' });
    assert.deepEqual(inv.argv, ['ask', '--run', `/srv/toolkit-runlog/runs/${RUN}`, '--', '--to evil']);
    rejects('orch', 'ask', { run: RUN, to: 'orca_session_id:x', text: 't' }, /not both/);
  });
  it('ask passes the bare run name without runsDir', () => {
    const bare = resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/bin/orch' }, { stateDir: '/s' });
    const { inv } = build('orch', 'ask', { run: RUN, text: 'q' }, bare);
    assert.deepEqual(inv.argv, ['ask', '--run', RUN, '--', 'q']);
  });
  it('pr-loop is always detached and owner-checked case-insensitively', () => {
    const { inv } = build('orch', 'pr-loop', { repo: 'Example-Org/app', pr: '12', sha: 'abcdef1', run: RUN });
    assert.equal(inv.argv.at(-1), '--detach');
    assert.ok(inv.argv.includes('squash'));
    assert.deepEqual(inv.argv.slice(0, 3), ['pr-loop', '--repo', 'Example-Org/app']);
    rejects('orch', 'pr-loop', { repo: 'example-org/app', pr: '12', sha: 'abcdef1', run: RUN, nextDispatch: 'ctx_a' }, /go together/);
  });
  it('memory commands (action=memory and its alias hs)', () => {
    for (const tool of ['memory', 'hs']) {
      assert.deepEqual(build(tool, 'recall', { query: 'x --y', repo: 'example-repo' }).inv.argv,
        ['recall', '--repo', 'example-repo', '--max-tokens', '1500', '--', 'x --y']);
      assert.deepEqual(build(tool, 'sync-run', { run: RUN }).inv.argv,
        ['sync-run', '--detach', `/srv/toolkit-runlog/runs/${RUN}`]);
      assert.equal(build(tool, 'brief', {}).inv.tool, 'hs');
    }
  });
});

describe('hs-orch spawn', () => {
  const base = {
    PATH: '/usr/bin', HOME: '/h', ORCA_BRIDGE_TOKEN: 's', GH_TOKEN: 's', MY_SECRET: 's',
    ORCA_BRIDGE_ORCH_CMD: '/opt/toolkit/bin/orch',
    ORCH_FROM: 'term_evil', ORCH_RUN: 'x', ORCA_ORCH_DIR: '/stale', ORCA_NODE: '/stale/node',
  };
  it('runs the configured command, strips bridge secrets and pins the sender', () => {
    const { inv } = build('orch', 'preflight', {});
    const spec = buildHsOrchSpawn(inv, cfg, { baseEnv: base, nodePath: '/node', senderHandle: 'term_abc' });
    assert.equal(spec.file, '/opt/toolkit/bin/orch');
    assert.deepEqual(spec.args, ['preflight']);
    assert.equal(spec.env.ORCA_BRIDGE_TOKEN, undefined);
    assert.equal(spec.env.ORCA_BRIDGE_ORCH_CMD, undefined);
    assert.equal(spec.env.GH_TOKEN, undefined);
    assert.equal(spec.env.MY_SECRET, undefined);
    assert.equal(spec.env.ORCH_RUN, undefined);
    assert.equal(spec.env.ORCH_FROM, 'term_abc');
    assert.equal(spec.env.ORCH_REPLY_TO, 'term_abc');
    assert.equal(spec.env.ORCA_ORCH_DIR, '/srv/toolkit/orchestration');
    assert.equal(spec.env.ORCA_ORCH_RUNS_DIR, '/srv/toolkit-runlog/runs');
    assert.equal(spec.env.ORCA_ORCH_COORDINATOR, 'orca_session_id:abc123');
    assert.equal(spec.env.ORCA_NODE, '/node');
    assert.equal(spec.env.PATH, '/usr/bin');
  });
  it('drops sender and ORCA_ORCH_* overrides from the parent env', () => {
    const env = childEnv(base);
    assert.equal(env.ORCH_FROM, undefined);
    assert.equal(env.ORCA_ORCH_DIR, undefined);
    assert.equal(env.ORCA_NODE, undefined);
    const bare = resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/bin/orch' }, { stateDir: '/s' });
    const { inv } = build('orch', 'preflight', {}, bare);
    const spec = buildHsOrchSpawn(inv, bare, { baseEnv: base, nodePath: '/n', senderHandle: 'bad' });
    assert.equal(spec.env.ORCH_FROM, undefined);
    assert.equal(spec.env.ORCA_ORCH_DIR, undefined);
    assert.equal(spec.env.ORCA_ORCH_COORDINATOR, undefined);
  });
  it('memory runs the memory command with the same env', () => {
    const { inv } = build('memory', 'brief', {});
    const spec = buildHsOrchSpawn(inv, cfg, { baseEnv: base, nodePath: '/node' });
    assert.equal(spec.file, '/opt/toolkit/bin/memory');
    assert.deepEqual(spec.args, ['brief']);
    assert.equal(spec.env.GH_TOKEN, undefined);
  });
  it('refuses to spawn an unconfigured command', () => {
    const orchOnly = resolveHsOrchConfig({ ORCA_BRIDGE_ORCH_CMD: '/bin/orch' }, { stateDir: '/s' });
    const { inv } = build('memory', 'brief', {}, orchOnly);
    assert.throws(() => buildHsOrchSpawn(inv, orchOnly, { baseEnv: base }), /not configured/);
  });
});

describe('hs-orch output', () => {
  it('parses the last start JSON line', () => {
    const out = 'log\n{"x":1}\n{"runId":"run_1","dispatchId":"ctx_ab","terminalHandle":"term_9"}\n';
    assert.equal(parseOrchStartJson(out).terminalHandle, 'term_9');
    assert.equal(parseOrchStartJson('{"dispatchId":"nope"}'), null);
  });
  it('scrubs tokens and caps length', () => {
    const s = clipOutput('Authorization: Bearer abcdefghijklmnop ghp_' + 'a'.repeat(30) + ' token=supersecretvalue');
    assert.ok(!s.includes('abcdefghijklmnop'));
    assert.ok(!s.includes('ghp_'));
    assert.ok(!s.includes('supersecretvalue'));
    assert.ok(clipOutput('x'.repeat(100), 10).includes('truncated 90'));
  });
});

describe('hs-orch positional args (clients without command/params in their schema)', () => {
  const viaArgs = (tool, a) => {
    const req = resolveHsOrchRequest(a);
    return build(tool, req.command, req.params).inv;
  };
  const bad = (a, re) => assert.throws(
    () => resolveHsOrchRequest(a),
    (e) => e instanceof HsOrchInputError && e.code === 'hs_orch_bad_input' && (!re || re.test(e.message)),
  );

  it('takes the command from args[0]', () => {
    assert.deepEqual(viaArgs('orch', { args: ['preflight'] }).argv, ['preflight']);
  });

  it('takes params from args[1] as a JSON object', () => {
    assert.deepEqual(viaArgs('orch', { args: ['preflight', '{"preset":"default"}'] }).argv, ['preflight', '--preset', 'default']);
    const mem = viaArgs('memory', { args: ['brief', '{"repos":"alpha,beta"}'] });
    assert.deepEqual(mem.argv, ['brief', '--repos', 'alpha,beta']);
  });

  it('gives the same invocation as command/params', () => {
    const params = { role: 'worker', brief: 'add a line', name: 'readme-line', repo: 'name:example-repo' };
    const a = viaArgs('orch', { args: ['start', JSON.stringify(params)] });
    const b = build('orch', 'start', params).inv;
    assert.deepEqual(a.argv.map((x) => x.replace(/\/state\/hs-orch\/\d+-/, '')), b.argv.map((x) => x.replace(/\/state\/hs-orch\/\d+-/, '')));
  });

  it('explicit command and params win over args', () => {
    assert.deepEqual(resolveHsOrchRequest({ command: 'preflight', params: { preset: 'default' }, args: ['start', '{}'] }),
      { command: 'preflight', params: { preset: 'default' } });
    assert.deepEqual(resolveHsOrchRequest({ args: ['preflight', '{"preset":"x"}'], params: { preset: 'default' } }),
      { command: 'preflight', params: { preset: 'default' } });
  });

  it('without args keeps command/params as given', () => {
    assert.deepEqual(resolveHsOrchRequest({ command: 'preflight' }), { command: 'preflight', params: undefined });
    assert.deepEqual(resolveHsOrchRequest({ args: [] }), { command: undefined, params: undefined });
  });

  it('rejects bad JSON, non-object params, extra items and non-string args', () => {
    bad({ args: ['preflight', '{preset:default}'] }, /not valid JSON/);
    bad({ args: ['preflight', '["default"]'] }, /JSON object/);
    bad({ args: ['preflight', '"default"'] }, /JSON object/);
    bad({ args: ['preflight', 'null'] }, /JSON object/);
    bad({ args: ['preflight', '{}', 'extra'] }, /at most 2/);
    bad({ args: ['preflight', 1] }, /array of strings/);
    bad({ args: 'preflight' }, /array of strings/);
  });

  it('does not loosen the allowlist or field validation', () => {
    assert.throws(() => viaArgs('orch', { args: ['launch'] }), HsOrchInputError);
    assert.throws(() => viaArgs('orch', { args: ['--help'] }), HsOrchInputError);
    assert.throws(() => viaArgs('memory', { args: ['note', '{}'] }), HsOrchInputError);
    assert.throws(() => viaArgs('orch', { args: ['preflight', '{"preset":"-x"}'] }), HsOrchInputError);
    assert.throws(() => viaArgs('orch', { args: ['preflight', '{"unknown":"1"}'] }), HsOrchInputError);
  });
});

describe('hs-orch sender repo hint', () => {
  it('takes the repo selector from orch start params', () => {
    assert.equal(senderRepoHintForOrch('start', { role: 'worker', repo: 'name:orca-mcp' }), 'name:orca-mcp');
    assert.equal(senderRepoHintForOrch('start', { repo: '  name:example-repo ' }), 'name:example-repo');
  });
  it('works on params parsed from args[1]', () => {
    const req = resolveHsOrchRequest({ args: ['start', '{"role":"worker","brief":"b","repo":"name:orca-mcp"}'] });
    assert.equal(senderRepoHintForOrch(req.command, req.params), 'name:orca-mcp');
  });
  it('gives no hint for other commands, missing or invalid repo', () => {
    assert.equal(senderRepoHintForOrch('ask', { repo: 'name:x' }), null);
    assert.equal(senderRepoHintForOrch('pr-loop', { repo: 'example-org/x' }), null);
    assert.equal(senderRepoHintForOrch('start', { role: 'worker' }), null);
    assert.equal(senderRepoHintForOrch('start', { repo: '/etc' }), null);
    assert.equal(senderRepoHintForOrch('start', { repo: 'name:-x y' }), null);
    assert.equal(senderRepoHintForOrch('start', null), null);
  });
});
