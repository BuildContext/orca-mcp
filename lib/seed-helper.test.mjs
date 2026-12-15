/**
 * Review 7: deploy/linux/orca-seed-worker-creds must never publish an empty
 * capability over a live one, and seed/purge must run one at a time.
 *
 * Sources the helper in bash (its main runs only when executed) inside a
 * temporary root, with the root-only commands (chown, install -o, GNU stat,
 * flock, id) stubbed. Needs bash and python3.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../deploy/linux/orca-seed-worker-creds');
const haveTools = ['bash', 'python3'].every((t) => spawnSync('sh', ['-c', `command -v ${t}`]).status === 0);

const HARNESS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'seed-helper.harness.sh');

function runHarness(body, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-seed-'));
  try {
    const r = spawnSync('bash', ['-c', `. "$HARNESS"\n${body}`, 'harness', root], {
      env: { PATH: process.env.PATH, HELPER, HARNESS, ...env },
      encoding: 'utf8',
    });
    const read = (p) => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return null; } };
    const list = (p) => { try { return fs.readdirSync(path.join(root, p)); } catch { return []; } };
    return { ...r, read, list };
  } finally {
    // read() is called synchronously before return in each test
    process.nextTick(() => fs.rmSync(root, { recursive: true, force: true }));
  }
}

describe('seed helper (review 7)', { skip: !haveTools && 'bash/python3 not available' }, () => {
  it('a staged capability that vanishes before it is copied never replaces the live one', () => {
    const r = runHarness(String.raw`
      cap disp_b task_b LIVECAPABILITY_b > "$CAPS/disp_b.json"
      cap disp_b task_b NEWCAPABILITY_b > "$STAGE/disp_b.json"
      # Another seed run consumes the staged file between parse and copy.
      cat() { if [[ $# -ge 2 && "$1" == -- && "$2" == "$STAGE/"* ]]; then rm -f -- "$2"; return 1; fi; command cat "$@"; }
      install_staged_caps
    `);
    assert.equal(r.status, 0, r.stderr);
    const live = r.read('run/worker-caps/disp_b.json');
    assert.ok(live && live.includes('LIVECAPABILITY_b'), `live capability kept, got ${JSON.stringify(live)}`);
    assert.deepEqual(r.list('run/worker-caps').filter((f) => f.startsWith('.')), [], 'no temp file left');
  });

  it('a valid staged capability is installed with its by-task pointer', () => {
    const r = runHarness(String.raw`
      cap disp_c task_c CAPABILITY_c > "$STAGE/disp_c.json"
      install_staged_caps
    `);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.read('run/worker-caps/disp_c.json') || '', /CAPABILITY_c/);
    assert.equal((r.read('run/worker-caps/by-task/task_c') || '').trim(), 'disp_c');
    assert.match(r.read('home/.orca-worker/current-cap.json') || '', /CAPABILITY_c/);
    assert.deepEqual(r.list('run/cap-stage'), [], 'staged file consumed');
  });

  it('seed and purge each run under an exclusive lock on the capability root', () => {
    const r = runHarness(String.raw`
      flock() { echo "flock $*" >> "$T/log"; }
      seed_auth() { echo "seed_auth" >> "$T/log"; }
      purge_all_caps() { echo "purge_all_caps" >> "$T/log"; }
      main seed
      main purge
    `, { FAKE_UID: '0' });
    assert.equal(r.status, 0, r.stderr);
    const lines = (r.read('log') || '').trim().split('\n');
    assert.match(lines[0], /^flock .*-x/, 'seed takes the lock first');
    assert.equal(lines[1], 'seed_auth');
    assert.match(lines[2], /^flock .*-x/, 'purge takes the lock first');
    assert.equal(lines[3], 'purge_all_caps');
  });

  it('an install that fails at current-cap.json leaves nothing live, and a purge marker then keeps it gone', () => {
    const r = runHarness(String.raw`
      cap disp_d task_d CAPABILITY_d > "$STAGE/disp_d.json"
      mv() { if [[ "$*" == *current-cap.json ]]; then return 1; fi; command mv "$@"; }
      install_staged_caps
      unset -f mv
      : > "$T/after-install"
      [[ -e "$CAPS/disp_d.json" ]] && echo cap-live >> "$T/after-install"
      [[ -e "$CAPS/by-task/task_d" ]] && echo pointer-live >> "$T/after-install"
      [[ -e "$STAGE/disp_d.json" ]] && echo staged-kept >> "$T/after-install"
      # The release of disp_d: its purge marker, then the next seed.
      printf 'disp_d\n' > "$STAGE/disp_d.purge"
      process_purge_markers
      install_staged_caps
    `);
    assert.equal(r.status, 0, r.stderr);
    assert.equal((r.read('after-install') || '').trim(), 'staged-kept', 'the failed install left nothing live and kept the staged file for a retry');
    assert.equal(r.read('run/worker-caps/by-task/task_d'), null, 'no readiness pointer for an incomplete install');
    assert.equal(r.read('run/worker-caps/disp_d.json'), null, 'the released capability stays gone');
    assert.equal(r.read('home/.orca-worker/current-cap.json'), null);
    assert.equal(r.read('run/cap-stage/disp_d.json'), null, 'the pending install was discarded with the purge marker');
  });

  it('the by-task readiness pointer is written last', () => {
    const r = runHarness(String.raw`
      cap disp_e task_e CAPABILITY_e > "$STAGE/disp_e.json"
      mv() { echo "mv $4" >> "$T/order"; command mv "$@"; }
      install_staged_caps
    `);
    assert.equal(r.status, 0, r.stderr);
    const order = (r.read('order') || '').trim().split('\n');
    assert.match(order[order.length - 1], /by-task\/task_e$/, order.join(' | '));
  });
});
