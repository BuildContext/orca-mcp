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
      // The complete staged bytes, not a prefix.
      assert.equal(fs.readFileSync(cap(id), 'utf8'), JSON.stringify({ v: 1, dispatchId: id, taskId: `task_c${ids.indexOf(id)}`, capability: `v1.cap-of-${id}` }));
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

  it('a failed copy leaves the installed capability unchanged and the staged file for retry', () => {
    stage('ctx_f', 'task_f');
    assert.equal(run('seed').status, 0);
    const before = fs.readFileSync(cap('ctx_f'), 'utf8');
    // A `cat` that fails partway through copying this staged file.
    const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-cat-'));
    const realCat = which('cat');
    fs.writeFileSync(path.join(shim, 'cat'), `#!/bin/sh
case "$*" in *cap-stage/ctx_f.json*) printf '{"v":1,"disp'; exit 1;; esac
exec ${realCat} "$@"
`, { mode: 0o755 });
    try {
      fs.writeFileSync(p('run', 'cap-stage', 'ctx_f.json'), JSON.stringify({ v: 1, dispatchId: 'ctx_f', taskId: 'task_f', capability: 'v1.newer' }), { mode: 0o600 });
      const r = run('seed', { PATH: `${shim}:${PATH_ENV}` });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(fs.readFileSync(cap('ctx_f'), 'utf8'), before);
      assert.ok(fs.existsSync(p('run', 'cap-stage', 'ctx_f.json')));
      assert.deepEqual(fs.readdirSync(p('run', 'worker-caps')).filter((n) => n.startsWith('.')), [], 'no temp left behind');
    } finally {
      fs.rmSync(shim, { recursive: true, force: true });
    }
  });

  it('a rejected staged file never stops the other dispatches or the credential seed', () => {
    stage('ctx_a1', 'task_a1');
    const bad = stage('zz_bad', 'task_bad');
    fs.chmodSync(bad, 0o644); // rejected: not 0600
    const r = run('seed');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(cap('ctx_a1')));
    assert.equal(fs.existsSync(cap('zz_bad')), false);
    assert.ok(fs.existsSync(bad));
    assert.ok(fs.existsSync(p('worker', '.grok', 'auth.json')));
  });

  it('a release whose tombstone cannot be written is not confirmed, and purge keeps its marker', () => {
    stage('ctx_t', 'task_t');
    assert.equal(run('seed').status, 0);
    // The tombstone path is occupied: it cannot be written.
    const tomb = p('run', 'worker-caps', 'released', 'ctx_t');
    fs.mkdirSync(tomb, { recursive: true });
    try {
      release('ctx_t');
      let r = run('seed');
      assert.equal(r.status, 74, r.stderr);
      assert.ok(fs.existsSync(cap('ctx_t')), 'nothing removed without the tombstone');
      assert.ok(fs.existsSync(p('run', 'cap-stage', 'ctx_t.purge')));
      r = run('purge');
      assert.equal(r.status, 74, r.stderr);
      assert.ok(fs.existsSync(p('run', 'cap-stage', 'ctx_t.purge')), 'operator purge never deletes a release marker');
    } finally {
      fs.rmSync(tomb, { recursive: true, force: true });
    }
    assert.equal(run('seed').status, 0);
    assert.equal(fs.existsSync(p('run', 'cap-stage', 'ctx_t.purge')), false);
    stage('ctx_t', 'task_t');
    assert.equal(run('seed').status, 0);
    assert.equal(fs.existsSync(cap('ctx_t')), false);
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

const WORKER_SCRIPTS = ['orca-as-worker', 'orca-worker-orch.sh'];

describe('worker-side capability lookup (no shared default)', { skip: process.getuid?.() === 0 ? 'must not run as root' : false }, () => {
  let root;
  const caps = () => path.join(root, 'caps');
  const proc = () => path.join(root, 'proc');
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-lookup-'));
    fs.mkdirSync(path.join(caps(), 'by-task'), { recursive: true });
    for (const [d, t] of [['ctx_q', 'task_q'], ['ctx_other', 'task_other']]) {
      fs.writeFileSync(path.join(caps(), `${d}.json`), JSON.stringify({ v: 1, dispatchId: d, taskId: t, capability: 'x'.repeat(16) }));
      fs.writeFileSync(path.join(caps(), 'by-task', t), `${d}\n`);
    }
    // The launch wrapper is an ancestor of the worker's processes: this test
    // process -> wrapper (pid 4242) -> init.
    const mk = (pid, cmdline, ppid) => {
      fs.mkdirSync(path.join(proc(), String(pid)), { recursive: true });
      if (cmdline) fs.writeFileSync(path.join(proc(), String(pid), 'cmdline'), cmdline.join('\0') + '\0');
      fs.writeFileSync(path.join(proc(), String(pid), 'status'), `Name:\tx\nPPid:\t${ppid}\n`);
    };
    mk(process.pid, ['node'], 4242);
    mk(4242, ['bash', '/usr/local/lib/orca-mcp/orca-omp-as-worker.sh', '--task-id', 'task_q', 'omp'], 1);
    fs.writeFileSync(path.join(root, 'helper'), '#!/bin/sh\necho "CAP=$ORCA_WORKER_CAP_FILE"\n', { mode: 0o755 });
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  // A scrubbed environment, as after `sudo -u orca-worker` (env_reset).
  const lookup = (args, extra = {}) => spawnSync('bash', [path.resolve(path.dirname(HELPER), 'orca-as-worker'), ...args], {
    env: hermeticEnv({ ORCA_WORKER_CAP_ROOT: caps(), ORCA_WORKER_PROC_ROOT: proc(), ORCA_WORKER_ORCH_HELPER: path.join(root, 'helper'), ...extra }),
    encoding: 'utf8',
  });

  it('finds its own capability through the launch wrapper, with no environment', () => {
    const r = lookup(['orchestration', 'check']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `CAP=${path.join(caps(), 'ctx_q.json')}`);
  });

  it('an explicit --task-id or --dispatch-id selects that capability', () => {
    assert.equal(lookup(['orchestration', 'check', '--task-id', 'task_other']).stdout.trim(), `CAP=${path.join(caps(), 'ctx_other.json')}`);
    assert.equal(lookup(['orchestration', 'send', '--dispatch-id', 'ctx_other']).stdout.trim(), `CAP=${path.join(caps(), 'ctx_other.json')}`);
  });

  it('never falls back to a shared ~/.orca-worker/current-cap.json', () => {
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.orca-worker'), { recursive: true });
    fs.writeFileSync(path.join(home, '.orca-worker', 'current-cap.json'), '{"dispatchId":"shared"}');
    fs.rmSync(proc(), { recursive: true, force: true }); // no wrapper ancestor
    const r = lookup(['orchestration', 'check'], { HOME: home, ORCA_REAL_CLI: '/nonexistent' });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /current-cap/);
  });

  it('both worker scripts share the same lookup', () => {
    const fn = (f) => {
      const src = fs.readFileSync(path.resolve(path.dirname(HELPER), f), 'utf8');
      return src.slice(src.indexOf('find_cap_file() {'), src.indexOf('\n}\n', src.indexOf('find_cap_file() {')));
    };
    assert.equal(fn(WORKER_SCRIPTS[0]), fn(WORKER_SCRIPTS[1]));
  });
});
