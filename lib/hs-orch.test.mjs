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

const cfg = resolveHsOrchConfig(
  { ORCA_BRIDGE_HS_DIR: '/srv/dev-tools', ORCA_BRIDGE_HS_COORDINATOR: 'orca_session_id:abc123' },
  { stateDir: '/state', platform: 'darwin' },
);

function build(tool, command, params) {
  const staged = [];
  const stage = (kind, text) => {
    const f = `/state/hs-orch/${staged.length}-${kind}.md`;
    staged.push({ f, kind, text });
    return f;
  };
  const inv = buildHsOrchInvocation(tool, command, params, { stage, cfg });
  return { inv, staged };
}

function rejects(tool, command, params, re) {
  assert.throws(() => build(tool, command, params), (e) => e instanceof HsOrchInputError && (!re || re.test(e.message)));
}

describe('hs-orch config', () => {
  it('is off without ORCA_BRIDGE_HS_DIR', () => {
    assert.equal(resolveHsOrchConfig({}, { stateDir: '/s' }), null);
    assert.equal(hsOrchHealth(null).enabled, false);
  });
  it('rejects a relative dir and a bad coordinator', () => {
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_HS_DIR: 'dev-tools' }, {}).enabled, false);
    assert.equal(resolveHsOrchConfig({ ORCA_BRIDGE_HS_DIR: '/x', ORCA_BRIDGE_HS_COORDINATOR: 'term_1' }, {}).enabled, false);
  });
  it('derives paths', () => {
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.runlogDir, '/srv/dev-tools-runlog');
    assert.equal(cfg.orchScript, '/srv/dev-tools/orchestration-hindsight/scripts/orch.mjs');
    assert.equal(cfg.akv, 'akv');
    assert.equal(cfg.stageDir, '/state/hs-orch');
    assert.equal(hsOrchHealth(cfg).coordinator, 'orca_session_id:abc123');
  });
});

describe('hs-orch allowlist', () => {
  it('never exposes owner/coordinator commands', () => {
    for (const t of Object.keys(HS_ORCH_COMMANDS)) {
      for (const c of HS_ORCH_COMMANDS[t]) assert.ok(!HS_ORCH_FORBIDDEN.includes(c), `${t} ${c}`);
    }
    for (const c of ['launch', 'handoff', 'owner-run']) rejects('orch', c, {}, /owner\/coordinator only/);
    for (const c of ['note', 'digest', 'apply', 'audit']) rejects('hs', c, {}, /owner\/coordinator only/);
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
    rejects('orch', 'pr-loop', { repo: 'evil/x', pr: '1', sha: 'abcdef1', run: '2026-12-16-a.md' });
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
      role: 'worker', brief: '--rm -rf\nline 2', name: 'w1', repo: 'name:dev-tools', title: 'тест волна',
    });
    assert.deepEqual(inv.argv, [
      'start', '--role', 'worker', '--name', 'w1', '--repo', 'name:dev-tools', '--title=тест волна',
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
    const { inv, staged } = build('orch', 'run-init', { name: '2026-12-16-test.md', body: 'Система: hindsight' });
    assert.deepEqual(inv.argv, ['run-init', '--name', '2026-12-16-test.md', '--file', '/state/hs-orch/0-run.md']);
    assert.equal(staged[0].kind, 'run');
  });
  it('log takes exactly one operation', () => {
    rejects('orch', 'log', { run: '2026-12-16-a.md' }, /exactly one/);
    rejects('orch', 'log', { run: '2026-12-16-a.md', line: 'a', row: 'b' }, /exactly one/);
    const { inv } = build('orch', 'log', { run: '2026-12-16-a.md', line: 'старт\nвторая' });
    assert.deepEqual(inv.argv, ['log', '--run', '2026-12-16-a.md', '--line=старт вторая']);
  });
  it('ask puts the text after --', () => {
    const { inv } = build('orch', 'ask', { run: '2026-12-16-a.md', text: '--to evil' });
    // The run file lives in the runlog tree (where run-init and log keep it), not in orchDir.
    assert.deepEqual(inv.argv, ['ask', '--run', '/srv/dev-tools-runlog/orchestration/runs/2026-12-16-a.md', '--', '--to evil']);
    rejects('orch', 'ask', { run: '2026-12-16-a.md', to: 'orca_session_id:x', text: 't' }, /not both/);
  });
  it('pr-loop is always detached', () => {
    const { inv } = build('orch', 'pr-loop', { repo: 'rhnk-to/dev-tools', pr: '12', sha: 'abcdef1', run: '2026-12-16-a.md' });
    assert.equal(inv.argv.at(-1), '--detach');
    assert.ok(inv.argv.includes('squash'));
    rejects('orch', 'pr-loop', { repo: 'rhnk-to/dev-tools', pr: '12', sha: 'abcdef1', run: '2026-12-16-a.md', nextDispatch: 'ctx_a' }, /go together/);
  });
  it('hs commands', () => {
    assert.deepEqual(build('hs', 'recall', { query: 'x --y', repo: 'dev-tools' }).inv.argv,
      ['recall', '--repo', 'dev-tools', '--max-tokens', '1500', '--', 'x --y']);
    assert.deepEqual(build('hs', 'sync-run', { run: '2026-12-16-a.md' }).inv.argv,
      ['sync-run', '--detach', '/srv/dev-tools-runlog/orchestration/runs/2026-12-16-a.md']);
  });
});

describe('hs-orch spawn', () => {
  const base = {
    PATH: '/usr/bin', HOME: '/h', ORCA_BRIDGE_TOKEN: 's', GH_TOKEN: 's', MY_SECRET: 's',
    ORCH_FROM: 'term_evil', HINDSIGHT_URL: 'http://x',
  };
  it('strips bridge secrets and pins the sender', () => {
    const { inv } = build('orch', 'preflight', {});
    const spec = buildHsOrchSpawn(inv, cfg, { baseEnv: base, nodePath: '/node', senderHandle: 'term_abc' });
    assert.equal(spec.file, '/node');
    assert.equal(spec.args[0], cfg.orchScript);
    assert.equal(spec.env.ORCA_BRIDGE_TOKEN, undefined);
    assert.equal(spec.env.GH_TOKEN, undefined);
    assert.equal(spec.env.MY_SECRET, undefined);
    assert.equal(spec.env.ORCH_FROM, 'term_abc');
    assert.equal(spec.env.ORCH_REPLY_TO, 'term_abc');
    assert.equal(spec.env.RHNK_ORCH_COORDINATOR, 'orca_session_id:abc123');
    assert.equal(spec.env.PATH, '/usr/bin');
  });
  it('drops a sender override from the parent env when no sender is given', () => {
    assert.equal(childEnv(base).ORCH_FROM, undefined);
    const { inv } = build('orch', 'preflight', {});
    assert.equal(buildHsOrchSpawn(inv, cfg, { baseEnv: base, nodePath: '/n', senderHandle: 'bad' }).env.ORCH_FROM, undefined);
  });
  it('hs goes through akv on the public endpoint', () => {
    const { inv } = build('hs', 'brief', {});
    const spec = buildHsOrchSpawn(inv, cfg, { baseEnv: base, nodePath: '/node' });
    assert.equal(spec.file, 'akv');
    assert.equal(spec.env.HINDSIGHT_ENDPOINT, 'public');
    assert.equal(spec.env.HINDSIGHT_URL, undefined);
    assert.deepEqual(spec.args.slice(-3), ['/node', cfg.hsScript, 'brief']);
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
    assert.deepEqual(viaArgs('orch', { args: ['preflight', '{"preset":"hs"}'] }).argv, ['preflight', '--preset', 'hs']);
    const hs = viaArgs('hs', { args: ['brief', '{"repos":"builds,dev-tools"}'] });
    assert.deepEqual(hs.argv, ['brief', '--repos', 'builds,dev-tools']);
  });

  it('gives the same invocation as command/params', () => {
    const params = { role: 'worker', brief: 'add a line', name: 'readme-line', repo: 'name:dev-tools' };
    const a = viaArgs('orch', { args: ['start', JSON.stringify(params)] });
    const b = build('orch', 'start', params).inv;
    assert.deepEqual(a.argv.map((x) => x.replace(/\/state\/hs-orch\/\d+-/, '')), b.argv.map((x) => x.replace(/\/state\/hs-orch\/\d+-/, '')));
  });

  it('explicit command and params win over args', () => {
    assert.deepEqual(resolveHsOrchRequest({ command: 'preflight', params: { preset: 'hs' }, args: ['start', '{}'] }),
      { command: 'preflight', params: { preset: 'hs' } });
    assert.deepEqual(resolveHsOrchRequest({ args: ['preflight', '{"preset":"x"}'], params: { preset: 'hs' } }),
      { command: 'preflight', params: { preset: 'hs' } });
  });

  it('without args keeps command/params as given', () => {
    assert.deepEqual(resolveHsOrchRequest({ command: 'preflight' }), { command: 'preflight', params: undefined });
    assert.deepEqual(resolveHsOrchRequest({ args: [] }), { command: undefined, params: undefined });
  });

  it('rejects bad JSON, non-object params, extra items and non-string args', () => {
    bad({ args: ['preflight', '{preset:hs}'] }, /not valid JSON/);
    bad({ args: ['preflight', '["hs"]'] }, /JSON object/);
    bad({ args: ['preflight', '"hs"'] }, /JSON object/);
    bad({ args: ['preflight', 'null'] }, /JSON object/);
    bad({ args: ['preflight', '{}', 'extra'] }, /at most 2/);
    bad({ args: ['preflight', 1] }, /array of strings/);
    bad({ args: 'preflight' }, /array of strings/);
  });

  it('does not loosen the allowlist or field validation', () => {
    assert.throws(() => viaArgs('orch', { args: ['launch'] }), HsOrchInputError);
    assert.throws(() => viaArgs('orch', { args: ['--help'] }), HsOrchInputError);
    assert.throws(() => viaArgs('hs', { args: ['note', '{}'] }), HsOrchInputError);
    assert.throws(() => viaArgs('orch', { args: ['preflight', '{"preset":"-x"}'] }), HsOrchInputError);
    assert.throws(() => viaArgs('orch', { args: ['preflight', '{"unknown":"1"}'] }), HsOrchInputError);
  });
});

describe('hs-orch sender repo hint', () => {
  it('takes the repo selector from orch start params', () => {
    assert.equal(senderRepoHintForOrch('start', { role: 'worker', repo: 'name:orca-mcp' }), 'name:orca-mcp');
    assert.equal(senderRepoHintForOrch('start', { repo: '  name:dev-tools ' }), 'name:dev-tools');
  });
  it('works on params parsed from args[1]', () => {
    const req = resolveHsOrchRequest({ args: ['start', '{"role":"worker","brief":"b","repo":"name:orca-mcp"}'] });
    assert.equal(senderRepoHintForOrch(req.command, req.params), 'name:orca-mcp');
  });
  it('gives no hint for other commands, missing or invalid repo', () => {
    assert.equal(senderRepoHintForOrch('ask', { repo: 'name:x' }), null);
    assert.equal(senderRepoHintForOrch('pr-loop', { repo: 'rhnk-to/x' }), null);
    assert.equal(senderRepoHintForOrch('start', { role: 'worker' }), null);
    assert.equal(senderRepoHintForOrch('start', { repo: '/etc' }), null);
    assert.equal(senderRepoHintForOrch('start', { repo: 'name:-x y' }), null);
    assert.equal(senderRepoHintForOrch('start', null), null);
  });
});
