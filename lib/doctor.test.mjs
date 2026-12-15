import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runDoctor, formatDoctorSummary } from './doctor.mjs';
import { classifyStatusRun, findEnvelopeBody } from './envelope.mjs';
import { createLocalHmacSigner } from './store-signer.mjs';

const okRun = (stdout = '{"ok":true}') => async () => ({ code: 0, stdout, stderr: '' });

const base = () => ({
  nodeVersion: 'v22.1.0',
  platform: 'darwin',
  tokenLength: 64,
  orca: { command: '/usr/local/bin/orca', source: 'candidate', checked: [] },
  runStatus: okRun(),
  classify: classifyStatusRun,
  childEnv: { PATH: '/usr/local/bin:/usr/bin' },
  signerResolution: { signer: createLocalHmacSigner('00112233445566778899aabbccddeeff'), mode: 'keychain' },
  toolsets: ['status', 'dispatch'],
});

const byName = (r, n) => r.checks.find((c) => c.name === n);

describe('runDoctor', () => {
  it('all good', async () => {
    const r = await runDoctor(base());
    assert.equal(r.ok, true);
    assert.match(formatDoctorSummary(r), /all required checks passed/);
  });

  it('old node, no token, orca missing, no signer → each fails', async () => {
    const r = await runDoctor({
      ...base(),
      nodeVersion: 'v16.20.0',
      tokenLength: 3,
      orca: { command: 'orca', source: 'fallback', checked: ['/usr/local/bin/orca'] },
      runStatus: async () => ({ code: null, stdout: '', stderr: '', spawnError: 'ENOENT' }),
      signerResolution: { signer: null, mode: 'keychain', error: 'not found — run: orca-mcp --init-keychain' },
    });
    assert.equal(r.ok, false);
    const failed = r.checks.filter((c) => !c.ok).map((c) => c.name).sort();
    assert.deepEqual(failed, ['node', 'orca_binary', 'orca_runtime', 'store_signer', 'token']);
    assert.match(byName(r, 'orca_binary').detail, /ORCA_CLI_COMMAND/);
    assert.match(byName(r, 'orca_runtime').detail, /launch_failed/);
    assert.match(byName(r, 'store_signer').detail, /--init-keychain/);
  });

  it('exit 0 with {"ok":false} is an unhealthy runtime, not a pass (banner before envelope too)', async () => {
    const r = await runDoctor({
      ...base(),
      runStatus: okRun('Orca CLI v1.4\n{"ok":false,"error":{"code":"runtime_not_running","message":"x"}}'),
    });
    assert.equal(r.ok, false);
    assert.equal(byName(r, 'orca_binary').ok, true, 'the executable did start');
    const rt = byName(r, 'orca_runtime');
    assert.equal(rt.ok, false);
    assert.match(rt.detail, /runtime_unhealthy/);
    assert.doesNotMatch(rt.detail, /runtime_not_running/, 'upstream codes are never echoed');
  });

  it('a PATH-only orca that runs (e.g. Windows) passes both binary and runtime', async () => {
    const r = await runDoctor({
      ...base(),
      platform: 'win32',
      orca: { command: 'orca', source: 'fallback', checked: [] },
    });
    assert.equal(byName(r, 'orca_binary').ok, true);
    assert.equal(byName(r, 'orca_runtime').ok, true);
    assert.equal(r.ok, true);
  });

  it('never copies child stderr or stdout into the report', async () => {
    const secret = 'synthetic_secret_value_7f3a9c';
    const r = await runDoctor({
      ...base(),
      runStatus: async () => ({ code: 3, stdout: `token=${secret}`, stderr: `auth failed for ${secret}\nmore` }),
    });
    const text = JSON.stringify(r) + formatDoctorSummary(r);
    assert.equal(text.includes(secret), false);
    assert.match(byName(r, 'orca_runtime').detail, /exit_nonzero, exit 3/);
  });

  it('never reports Orca\'s envelope error.code, even an identifier-shaped secret', async () => {
    const token = 'ghp' + '_' + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8';
    const hex = 'f'.repeat(64);
    for (const code of [token, hex, 'runtime_not_running']) {
      const r = await runDoctor({ ...base(), runStatus: okRun(JSON.stringify({ ok: false, error: { code } })) });
      const text = JSON.stringify(r) + formatDoctorSummary(r);
      assert.equal(text.includes(code), false, code);
      assert.match(byName(r, 'orca_runtime').detail, /runtime_unhealthy/);
    }
  });

  it('socket mode: connects only, never signs (the daemon persists counters)', async () => {
    let signed = false;
    const signer = { sign: async () => { signed = true; return {}; }, verify: async () => ({}) };
    const ok = await runDoctor({ ...base(), signerResolution: { signer, mode: 'socket' }, socketReachable: async () => ({ ok: true }) });
    assert.equal(byName(ok, 'store_signer').ok, true);
    const down = await runDoctor({ ...base(), signerResolution: { signer, mode: 'socket' }, socketReachable: async () => ({ ok: false, code: 'ECONNREFUSED' }) });
    assert.match(byName(down, 'store_signer').detail, /unreachable \(ECONNREFUSED\)/);
    assert.equal(signed, false);
  });

  it('keychain mode: a damaged live seq file fails even though the memory probe would pass', async () => {
    const r = await runDoctor({ ...base(), seqState: () => ({ ok: false, error: 'seq file is not valid JSON' }) });
    assert.equal(byName(r, 'store_signer').ok, false);
    assert.match(byName(r, 'store_signer').detail, /not valid JSON/);
  });

  it('timeout is a launched-but-unhealthy probe', async () => {
    const r = await runDoctor({ ...base(), runStatus: async () => ({ code: null, stdout: '', stderr: '', timedOut: true }) });
    assert.equal(byName(r, 'orca_binary').ok, true);
    assert.match(byName(r, 'orca_runtime').detail, /timeout/);
  });

  it('a throwing runStatus fails closed without leaking its message', async () => {
    const r = await runDoctor({ ...base(), runStatus: async () => { throw new Error('boom SECRET'); } });
    assert.equal(r.ok, false);
    assert.equal(JSON.stringify(r).includes('SECRET'), false);
  });

  it('a throwing signer does not leak its message', async () => {
    const r = await runDoctor({
      ...base(),
      signerResolution: { signer: { sign: async () => { throw new Error('key=abcdef'); } }, mode: 'keychain' },
    });
    assert.equal(byName(r, 'store_signer').ok, false);
    assert.equal(JSON.stringify(r).includes('abcdef'), false);
  });
});

describe('classifyStatusRun', () => {
  it('matches the bridge rule: envelope wins over exit code and timeout', () => {
    assert.equal(classifyStatusRun({ code: 1, stdout: '{"ok":true}' }).ok, true);
    assert.equal(classifyStatusRun({ code: null, stdout: '{"ok":true}', timedOut: true }).ok, true);
    assert.equal(classifyStatusRun({ code: 0, stdout: '{"ok":false}' }).ok, false);
    assert.equal(classifyStatusRun({ code: 0, stdout: 'plain text' }).ok, true);
    assert.equal(classifyStatusRun({ code: 0, stdout: '{"ok":false}' }, { wantJson: false }).ok, true);
    assert.equal(classifyStatusRun({ code: 2, stdout: 'plain text' }).category, 'exit_nonzero');
    assert.equal(classifyStatusRun({ code: null, spawnError: 'EACCES' }).launched, false);
    assert.equal(classifyStatusRun({ code: null, spawnError: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }).category, 'output_too_large');
    assert.equal(classifyStatusRun({ code: null, spawnError: 'ABORT_ERR' }).category, 'cancelled');
  });

  it('findEnvelopeBody skips a banner line', () => {
    assert.deepEqual(findEnvelopeBody('hello\n{"ok":true}'), { ok: true });
    assert.equal(findEnvelopeBody(''), null);
  });
});
