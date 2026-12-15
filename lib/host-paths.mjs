/**
 * Host path resolution for GUI-launched stdio hosts (Claude Desktop & co).
 *
 * Desktop MCP hosts on macOS start the bridge with launchd's minimal PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`). A bare `orca` then fails with ENOENT even
 * though it works in the user's terminal, and the orca CLI's own children
 * (node, git) are missing too. This module keeps the old resolution rules for
 * Linux/Windows untouched and only adds a deterministic macOS fallback.
 *
 * Pure functions with injected fs/env — no process I/O at import time.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** Fixed, absolute macOS locations checked after PATH (in order). */
export function darwinOrcaCandidates(homedir) {
  return [
    path.join(homedir, '.local', 'bin', 'orca'),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca',
    '/Applications/Orca.app/Contents/Resources/bin/orca',
  ];
}

/** Standard macOS tool dirs appended to a child PATH when missing. */
export const DARWIN_STD_PATH_DIRS = Object.freeze([
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]);

function isExecutableFile(p, fsImpl) {
  try {
    const st = fsImpl.statSync(p);
    if (!st.isFile()) return false;
    fsImpl.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the orca CLI command.
 *
 * Precedence (unchanged for linux/win32):
 *   1. ORCA_CLI_COMMAND (verbatim if absolute; a relative path with a directory
 *      part is resolved once against the startup cwd; on darwin a bare name
 *      is resolved as in 3)
 *   2. linux → `orca-ide` (bare `orca` is the GNOME screen reader)
 *   3. darwin → first executable `orca` on PATH, then darwinOrcaCandidates()
 *   4. fallback bare `orca` (spawn error surfaces as before)
 *
 * @returns {{ command: string, source: 'env'|'platform'|'path'|'candidate'|'fallback', checked: string[] }}
 */
export function resolveOrcaBinary({
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  fsImpl = fs,
  cwd = process.cwd(),
} = {}) {
  const fromEnv = (env.ORCA_CLI_COMMAND || '').trim();
  // A relative override that names a directory (./bin/orca, ..\orca.cmd) is
  // resolved ONCE, here, against the bridge's startup directory. Otherwise the
  // OS would resolve it against each request's cwd, letting a caller-chosen
  // directory pick the executable.
  const p = platform === 'win32' ? path.win32 : path.posix;
  const hasDir = fromEnv.includes('/') || (platform === 'win32' && fromEnv.includes('\\'));
  if (fromEnv && hasDir && !p.isAbsolute(fromEnv)) {
    return { command: p.resolve(cwd, fromEnv), source: 'env', checked: [] };
  }
  if (fromEnv && (platform !== 'darwin' || hasDir)) {
    return { command: fromEnv, source: 'env', checked: [] };
  }
  if (!fromEnv && platform === 'linux') return { command: 'orca-ide', source: 'platform', checked: [] };
  if (platform !== 'darwin') return { command: 'orca', source: 'fallback', checked: [] };

  // darwin: a bare name (ORCA_CLI_COMMAND=orca or nothing) is resolved here to
  // an absolute path, against absolute PATH entries and then fixed locations.
  // If nothing matches, the bare name is kept and looked up by the OS in the
  // child PATH, which buildChildPath also limits to absolute directories, so
  // the request's cwd never takes part in executable selection.
  const name = fromEnv || 'orca';
  const checked = [];
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue; // never resolve relative PATH entries
    const p = path.join(dir, name);
    checked.push(p);
    if (isExecutableFile(p, fsImpl)) return { command: p, source: fromEnv ? 'env' : 'path', checked };
  }
  const candidates = name === 'orca' ? darwinOrcaCandidates(homedir) : [];
  for (const p of candidates) {
    if (checked.includes(p)) continue;
    checked.push(p);
    if (isExecutableFile(p, fsImpl)) return { command: p, source: fromEnv ? 'env' : 'candidate', checked };
  }
  return { command: name, source: fromEnv ? 'env' : 'fallback', checked };
}

/**
 * PATH for orca child processes. On darwin, prepend the directories of the
 * resolved orca binary and of the running node, then append standard tool dirs
 * that are missing. Other platforms: PATH returned unchanged.
 *
 * @returns {string}
 */
export function buildChildPath({
  env = process.env,
  platform = process.platform,
  orcaCommand = '',
  nodeExecPath = process.execPath,
} = {}) {
  const current = String(env.PATH || '');
  if (platform !== 'darwin') return current;
  // Absolute directories only: a relative or empty entry would make lookups by
  // orca (and by the tools it starts) depend on the working directory.
  const parts = current.split(':').filter((d) => d && path.isAbsolute(d));
  const front = [];
  if (orcaCommand && path.isAbsolute(orcaCommand)) front.push(path.dirname(orcaCommand));
  if (nodeExecPath && path.isAbsolute(nodeExecPath)) front.push(path.dirname(nodeExecPath));
  const out = [];
  for (const d of [...front, ...parts, ...DARWIN_STD_PATH_DIRS]) {
    if (!out.includes(d)) out.push(d);
  }
  return out.join(':');
}
