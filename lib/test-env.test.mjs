/**
 * Review 4 (#7): tests and prepack must never inherit the developer's signer
 * configuration and reach the real Keychain or real stores.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sanitizeTestEnv, hermeticEnv, isBridgeConfigVar } from './test-env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const POLLUTED = {
  PATH: '/usr/bin:/bin',
  HOME: '/Users/someone',
  ORCA_BRIDGE_STORE_SIGNER: 'keychain',
  ORCA_BRIDGE_KEYCHAIN_PATH: '/Users/someone/Library/Keychains/login.keychain-db',
  ORCA_BRIDGE_STORE_SIGNER_SEQ: '/Users/someone/Library/Application Support/orca-mcp/store-seq.json',
  ORCA_BRIDGE_STORE_SIGNER_SOCKET: '/run/orca/signer.sock',
  ORCA_BRIDGE_STORE_SIGNER_KEY: 'ab'.repeat(32),
  ORCA_BRIDGE_AUDIT_DIR: '/Users/someone/.orca-bridge',
  ORCA_BRIDGE_TOKEN: 'real-token-0123456789',
  ORCA_CLI_COMMAND: '/opt/homebrew/bin/orca',
  HINDSIGHT_URL: 'https://example.invalid',
};

describe('hermetic test environment', () => {
  it('sanitizeTestEnv keeps only the allowlist and a throwaway HOME', () => {
    const env = sanitizeTestEnv(POLLUTED);
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
    assert.notEqual(env.HOME, POLLUTED.HOME);
    assert.ok(env.HOME.startsWith(os.tmpdir()) || env.HOME.includes('orca-test-home-'));
    assert.equal(Object.keys(env).some(isBridgeConfigVar), false);
    fs.rmSync(env.HOME, { recursive: true, force: true });
  });

  it('hermeticEnv drops a signer configured in this very process', () => {
    const saved = Object.assign({}, process.env);
    try {
      Object.assign(process.env, POLLUTED);
      const env = hermeticEnv({ ORCA_BRIDGE_TOKEN: 'test-token-0123456789' });
      for (const k of Object.keys(POLLUTED)) {
        if (k === 'PATH' || k === 'HOME' || k === 'ORCA_BRIDGE_TOKEN') continue;
        assert.equal(k in env, false, `${k} leaked into a test child`);
      }
      assert.notEqual(env.HOME, POLLUTED.HOME);
      assert.equal(env.ORCA_BRIDGE_TOKEN, 'test-token-0123456789', 'explicit test settings still apply');
      fs.rmSync(env.HOME, { recursive: true, force: true });
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  it('a child started by the test runner sees no bridge config', () => {
    const probe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-env-probe-')), 'probe.test.mjs');
    fs.writeFileSync(probe, `
      import { it } from 'node:test';
      import assert from 'node:assert/strict';
      it('env', () => {
        const leaked = Object.keys(process.env).filter((k) => /^ORCA_/.test(k));
        assert.deepEqual(leaked, []);
        assert.notEqual(process.env.HOME, ${JSON.stringify(POLLUTED.HOME)});
      });`);
    // Run the real runner logic on a polluted parent env.
    const runner = `
      import { spawnSync } from 'node:child_process';
      import { sanitizeTestEnv } from ${JSON.stringify(path.join(ROOT, 'lib/test-env.mjs'))};
      const r = spawnSync(process.execPath, ['--test', ${JSON.stringify(probe)}], { env: sanitizeTestEnv(process.env), stdio: 'inherit' });
      process.exit(r.status ?? 1);`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', runner], { env: { ...POLLUTED, PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it('npm test goes through the hermetic runner', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
    assert.match(pkg.scripts.prepack, /npm test/);
    const runner = fs.readFileSync(path.join(ROOT, 'scripts/run-tests.mjs'), 'utf8');
    assert.match(runner, /env,\s*\n?\s*stdio/);
    assert.match(runner, /sanitizeTestEnv\(process\.env\)/);
  });

  it('no test spreads process.env into a child', () => {
    for (const f of fs.readdirSync(HERE).filter((x) => x.endsWith('.test.mjs'))) {
      const src = fs.readFileSync(path.join(HERE, f), 'utf8');
      assert.equal(/\.\.\.process\.env\b/.test(src), false, `${f} spreads the parent env into a child`);
    }
  });
});
