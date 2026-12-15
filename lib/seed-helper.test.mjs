// deploy/linux/orca-seed-worker-creds, run unprivileged in its test mode
// (ORCA_SEED_TEST_ROOT, honored only when not root). Covers the three
// guarantees of the seed fix: one capability file per worker (no shared
// default), seed/purge serialized by one lock, and no reinstall after release.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hermeticEnv } from './test-env.mjs';

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'linux', 'orca-seed-worker-creds');

function which(cmd) {
  const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * On Linux the helper's own tools are used. Elsewhere (macOS dev machines),
 * shims stand in for GNU `stat -c` (gstat) and `flock` (Python fcntl.flock on
 * the inherited fd, which locks the same open file description).
 */
function toolPath(dir) {
  if (process.platform === 'linux') return which('flock') ? process.env.PATH : null;
  const gstat = which('gstat');
  if (!gstat || !which('python3')) return null;
  fs.writeFileSync(path.join(dir, 'stat'), `#!/bin/sh\nexec ${gstat} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'flock'), `#!/usr/bin/env python3
import fcntl, sys, time
args = sys.argv[1:]
wait = None
if args[0] == '-w':
    wait = float(args[1]); args = args[2:]
fd = int(args[0])
deadline = None if wait is None else time.time() + wait
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.exit(0)
    except BlockingIOError:
        if deadline is not None and time.time() >= deadline:
            sys.exit(1)
        time.sleep(0.05)
`, { mode: 0o755 });
  return `${dir}:${process.env.PATH}`;
}

const TOOLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-tools-'));
const PATH_ENV = toolPath(TOOLS_DIR);
const skip = process.getuid?.() === 0 ? 'must not run as root' : (PATH_ENV ? false : 'needs flock (Linux) or gstat + python3');

describe('orca-seed-worker-creds (unprivileged test mode)', { skip }, () => {
  let root;
  const run = (verb, extra = {}) => spawnSync('bash', [HELPER, verb], {
    env: hermeticEnv({ PATH: PATH_ENV, ORCA_SEED_TEST_ROOT: root, ...extra }),
    encoding: 'utf8',
  });
  const p = (...parts) => path.join(root, ...parts);
  const stage = (dispatchId, taskId) => {
    fs.mkdirSync(p('run', 'cap-stage'), { recursive: true, mode: 0o700 });
    const f = p('run', 'cap-stage', `${dispatchId}.json`);
    fs.writeFileSync(f, JSON.stringify({ v: 1, dispatchId, taskId, capability: `v1.cap-of-${dispatchId}` }), { mode: 0o600 });
    fs.chmodSync(f, 0o600);
    return f;
  };
  const release = (dispatchId) => {
    fs.mkdirSync(p('run', 'cap-stage'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p('run', 'cap-stage', `${dispatchId}.purge`), `${dispatchId}\n`, { mode: 0o600 });
  };
  const cap = (dispatchId) => p('run', 'worker-caps', `${dispatchId}.json`);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-helper-'));
    fs.mkdirSync(p('bridge', '.grok'), { recursive: true });
    fs.writeFileSync(p('bridge', '.grok', 'auth.json'), '{"token":"t"}', { mode: 0o600 });
    fs.chmodSync(p('bridge', '.grok', 'auth.json'), 0o600);
    fs.mkdirSync(p('worker'), { recursive: true });
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('each worker gets its own capability file; the shared default is removed', () => {
    fs.mkdirSync(p('worker', '.orca-worker'), { recursive: true });
    fs.writeFileSync(p('worker', '.orca-worker', 'current-cap.json'), '{"dispatchId":"old"}');
    stage('ctx_a', 'task_a');
    stage('ctx_b', 'task_b');
    const r = run('seed');
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(cap('ctx_a'), 'utf8'), /cap-of-ctx_a/);
    assert.match(fs.readFileSync(cap('ctx_b'), 'utf8'), /cap-of-ctx_b/);
    assert.equal(fs.readFileSync(p('run', 'worker-caps', 'by-task', 'task_a'), 'utf8').trim(), 'ctx_a');
    assert.equal(fs.readFileSync(p('run', 'worker-caps', 'by-task', 'task_b'), 'utf8').trim(), 'ctx_b');
    assert.equal(fs.existsSync(p('worker', '.orca-worker', 'current-cap.json')), false);
    assert.equal(fs.statSync(cap('ctx_a')).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(p('run', 'cap-stage', 'ctx_a.json')), false);
  });

  it('a run waits for the host-wide lock and touches nothing while another run holds it', async () => {
    stage('ctx_l', 'task_l');
    fs.mkdirSync(p('run'), { recursive: true });
    const holder = spawn('python3', ['-c', `
import fcntl, sys, time
f = open(sys.argv[1], 'a')
fcntl.flock(f, fcntl.LOCK_EX)
print('locked', flush=True)
time.sleep(30)
`, p('run', 'seed.lock')], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise((resolve) => holder.stdout.once('data', resolve));
      const r = run('seed', { ORCA_SEED_LOCK_WAIT_SEC: '1' });
      assert.equal(r.status, 75, r.stderr);
      assert.equal(fs.existsSync(cap('ctx_l')), false);
      assert.equal(fs.existsSync(p('run', 'cap-stage', 'ctx_l.json')), true);
      const purge = run('purge', { ORCA_SEED_LOCK_WAIT_SEC: '1' });
      assert.equal(purge.status, 75, purge.stderr);
      assert.equal(fs.existsSync(p('run', 'cap-stage', 'ctx_l.json')), true);
    } finally {
      holder.kill();
    }
  });

  it('concurrent seed runs never leave an empty or missing capability', async () => {
    const ids = ['ctx_c1', 'ctx_c2', 'ctx_c3', 'ctx_c4'];
    ids.forEach((id, i) => stage(id, `task_c${i}`));
    const runs = Array.from({ length: 4 }, () => new Promise((resolve) => {
      const c = spawn('bash', [HELPER, 'seed'], { env: hermeticEnv({ PATH: PATH_ENV, ORCA_SEED_TEST_ROOT: root }) });
      c.on('exit', resolve);
    }));
    const codes = await Promise.all(runs);
    assert.deepEqual(codes, [0, 0, 0, 0]);
    for (const id of ids) {
      const body = fs.readFileSync(cap(id), 'utf8');
      assert.ok(body.length > 0 && body.includes(`cap-of-${id}`), `${id}: ${body}`);
    }
  });

  it('after release a dispatch is never installed again with its old capability', () => {
    stage('ctx_r', 'task_r');
    assert.equal(run('seed').status, 0);
    assert.ok(fs.existsSync(cap('ctx_r')));
    release('ctx_r');
    let r = run('seed');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(cap('ctx_r')), false);
    assert.equal(fs.existsSync(p('run', 'worker-caps', 'by-task', 'task_r')), false);
    // A leftover staged copy of the released dispatch (a retried install, a
    // late write) is dropped, not installed.
    stage('ctx_r', 'task_r');
    r = run('seed');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(cap('ctx_r')), false);
    assert.equal(fs.existsSync(p('run', 'cap-stage', 'ctx_r.json')), false);
    // Operator purge clears capabilities but keeps the release tombstone.
    stage('ctx_r', 'task_r');
    assert.equal(run('purge').status, 0);
    stage('ctx_r', 'task_r');
    assert.equal(run('seed').status, 0);
    assert.equal(fs.existsSync(cap('ctx_r')), false);
  });

  it('a release staged in the same run as its install wins', () => {
    stage('ctx_s', 'task_s');
    release('ctx_s');
    const r = run('seed');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(cap('ctx_s')), false);
    assert.equal(fs.existsSync(p('run', 'cap-stage', 'ctx_s.json')), false);
  });

  it('other dispatches are unaffected by a release', () => {
    stage('ctx_k', 'task_k');
    stage('ctx_x', 'task_x');
    assert.equal(run('seed').status, 0);
    release('ctx_x');
    assert.equal(run('seed').status, 0);
    assert.ok(fs.existsSync(cap('ctx_k')));
    assert.equal(fs.existsSync(cap('ctx_x')), false);
  });
});
