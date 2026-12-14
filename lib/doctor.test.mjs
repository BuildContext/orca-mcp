import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runDoctor, formatDoctorSummary } from './doctor.mjs';
import { createLocalHmacSigner } from './store-signer.mjs';

const base = () => ({
  nodeVersion: 'v22.1.0',
  platform: 'darwin',
  tokenLength: 64,
  orca: { command: '/usr/local/bin/orca', source: 'candidate', checked: [] },
  execFile: async () => ({ stdout: '{"ok":true}' }),
  childEnv: { PATH: '/usr/local/bin:/usr/bin' },
  signerResolution: { signer: createLocalHmacSigner('00112233445566778899aabbccddeeff'), mode: 'keychain' },
  toolsets: ['status', 'dispatch'],
});

describe('runDoctor', () => {
  it('all good', async () => {
    const r = await runDoctor(base());
    assert.equal(r.ok, true);
    assert.match(formatDoctorSummary(r), /all required checks passed/);
  });

  it('old node, no token, orca down, no signer → each fails', async () => {
    const r = await runDoctor({
      ...base(),
      nodeVersion: 'v16.20.0',
      tokenLength: 3,
      orca: { command: 'orca', source: 'fallback', checked: ['/usr/local/bin/orca'] },
      execFile: async () => { throw Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' }); },
      signerResolution: { signer: null, mode: 'keychain', error: 'not found — run: orca-mcp --init-keychain' },
    });
    assert.equal(r.ok, false);
    const failed = r.checks.filter((c) => !c.ok).map((c) => c.name).sort();
    assert.deepEqual(failed, ['node', 'orca_binary', 'orca_runtime', 'store_signer', 'token']);
    assert.match(r.checks.find((c) => c.name === 'orca_binary').detail, /ORCA_CLI_COMMAND/);
    assert.match(r.checks.find((c) => c.name === 'store_signer').detail, /--init-keychain/);
  });

  it('passes childEnv to the probe', async () => {
    let seen;
    await runDoctor({ ...base(), execFile: async (f, a, o) => { seen = { f, a, o }; return { stdout: '' }; } });
    assert.equal(seen.f, '/usr/local/bin/orca');
    assert.deepEqual(seen.a, ['status', '--json']);
    assert.equal(seen.o.env.PATH, '/usr/local/bin:/usr/bin');
  });
});
