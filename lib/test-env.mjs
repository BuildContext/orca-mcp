/**
 * Hermetic environment for tests and their child processes.
 *
 * A developer machine may have the bridge configured for real use
 * (ORCA_BRIDGE_STORE_SIGNER=keychain, a socket, a seq file, an audit dir,
 * ORCA_CLI_COMMAND…). Tests must never inherit any of that: a child given
 * `...process.env` would sign with the real Keychain item or advance real
 * counters. Only an allowlist of neutral variables passes through, and HOME
 * always points at a throwaway directory.
 *
 * Used by scripts/run-tests.mjs (npm test / prepack) and by every test that
 * spawns the server or a script. Not shipped in the npm package.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Variables a test child may inherit. Nothing ORCA_*, HOME or signer-related. */
export const TEST_ENV_ALLOWLIST = Object.freeze([
  'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', // Windows process basics
  'NODE_TEST_CONTEXT', // node --test child protocol
]);

/** True for names that configure the bridge or its signer. */
export function isBridgeConfigVar(name) {
  return /^ORCA_/i.test(name) || /^HINDSIGHT_/i.test(name);
}

/**
 * Allowlisted copy of `source` with a throwaway HOME.
 * @param {Record<string,string|undefined>} [source]
 * @param {{ home?: string }} [opts]
 */
export function sanitizeTestEnv(source = process.env, { home } = {}) {
  const out = {};
  for (const name of TEST_ENV_ALLOWLIST) {
    if (source[name] != null && !isBridgeConfigVar(name)) out[name] = String(source[name]);
  }
  out.HOME = home || fs.mkdtempSync(path.join(os.tmpdir(), 'orca-test-home-'));
  return out;
}

/** Env for a spawned test child: hermetic base plus the test's own settings. */
export function hermeticEnv(extra = {}, opts = {}) {
  return { ...sanitizeTestEnv(process.env, opts), ...extra };
}
