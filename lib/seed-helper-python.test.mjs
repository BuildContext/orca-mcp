// Runs the root seed helper's own unit tests (deploy/linux/test_orca_seed.py)
// as the current user: every path, uid and chown is injected; nothing is
// privileged. Skipped when python3 is unavailable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'linux');
const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const havePython = probe.status === 0;

describe('seed helper (python)', () => {
  it('python unit tests pass', { skip: havePython ? false : 'python3 not available' }, () => {
    const r = spawnSync('python3', ['-B', '-m', 'unittest', '-q', 'test_orca_seed'], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PYTHONDONTWRITEBYTECODE: '1' },
      timeout: 120_000,
    });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  });
});
