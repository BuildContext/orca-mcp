#!/usr/bin/env node
/**
 * `npm test` (and prepack): run lib/*.test.mjs under a hermetic environment so
 * no test, and no child it spawns, can inherit the developer's bridge or
 * signer configuration (ORCA_BRIDGE_STORE_SIGNER=keychain, a seq file, …) and
 * reach the real Keychain or real stores. See lib/test-env.mjs.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeTestEnv } from '../lib/test-env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const libDir = path.join(root, 'lib');
const files = fs.readdirSync(libDir)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => path.join('lib', f));
const env = sanitizeTestEnv(process.env);
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], {
  cwd: root,
  env,
  stdio: 'inherit',
});
try { fs.rmSync(env.HOME, { recursive: true, force: true }); } catch { /* best effort */ }
process.exit(r.status ?? 1);
