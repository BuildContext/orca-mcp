// refreshDetachedOrchDir against real git repos in a temp dir: a detached,
// clean tree is moved to origin/main; anything else is left alone.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshDetachedOrchDir } from './hs-orch.mjs';
import { hermeticEnv } from './test-env.mjs';

const gitEnv = hermeticEnv({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
});
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
const gitRun = (args) => new Promise((resolve) => {
  execFile('git', args, { env: gitEnv, encoding: 'utf8' }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

describe('refreshDetachedOrchDir', () => {
  let tmp; let remote; let author; let clone; let tree; let orchDir;

  const pushCommit = (msg) => {
    fs.writeFileSync(path.join(author, 'orchestration', 'config.yaml'), `v: ${msg}\n`);
    sh(author, 'commit', '-qam', msg);
    sh(author, 'push', '-q', 'origin', 'HEAD:main');
    return sh(author, 'rev-parse', 'HEAD');
  };

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-refresh-'));
    remote = path.join(tmp, 'remote.git');
    author = path.join(tmp, 'author');
    clone = path.join(tmp, 'clone');
    tree = path.join(tmp, 'clone-orch-main');
    sh(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
    sh(tmp, 'clone', '-q', remote, author);
    fs.mkdirSync(path.join(author, 'orchestration'));
    fs.writeFileSync(path.join(author, 'orchestration', 'config.yaml'), 'v: 0\n');
    sh(author, 'add', '.');
    sh(author, 'commit', '-qm', 'init');
    sh(author, 'push', '-q', 'origin', 'HEAD:main');
    sh(tmp, 'clone', '-q', remote, clone);
    sh(clone, 'worktree', 'add', '-q', '--detach', tree, 'origin/main');
    orchDir = path.join(tree, 'orchestration');
  });

  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('reports up_to_date when HEAD already equals origin/main', async () => {
    const r = await refreshDetachedOrchDir(orchDir, gitRun);
    assert.equal(r.refreshed, false);
    assert.equal(r.reason, 'up_to_date');
  });

  it('moves a clean detached tree to the new origin/main', async () => {
    const tip = pushCommit('one');
    const r = await refreshDetachedOrchDir(orchDir, gitRun);
    assert.equal(r.refreshed, true, JSON.stringify(r));
    assert.equal(sh(tree, 'rev-parse', 'HEAD'), tip);
    assert.equal(sh(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  });

  it('leaves a dirty tree alone', async () => {
    const head = sh(tree, 'rev-parse', 'HEAD');
    pushCommit('two');
    fs.writeFileSync(path.join(orchDir, 'local.txt'), 'x');
    const r = await refreshDetachedOrchDir(orchDir, gitRun);
    assert.deepEqual(r, { refreshed: false, reason: 'dirty' });
    assert.equal(sh(tree, 'rev-parse', 'HEAD'), head);
    fs.rmSync(path.join(orchDir, 'local.txt'));
  });

  it('leaves a tree on a branch alone', async () => {
    sh(tree, 'checkout', '-q', '-b', 'work');
    const head = sh(tree, 'rev-parse', 'HEAD');
    pushCommit('three');
    const r = await refreshDetachedOrchDir(orchDir, gitRun);
    assert.deepEqual(r, { refreshed: false, reason: 'on_branch' });
    assert.equal(sh(tree, 'rev-parse', 'HEAD'), head);
    assert.equal(sh(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'work');
  });

  it('reports a directory that is not a git tree', async () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    const r = await refreshDetachedOrchDir(plain, gitRun);
    assert.deepEqual(r, { refreshed: false, reason: 'not_a_git_tree' });
  });
});
