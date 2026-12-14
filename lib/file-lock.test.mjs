/**
 * Cross-process lock: never stolen from a live (even suspended) owner, dead
 * owners are reclaimed, and competing real processes never overlap.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withFileLock, withFileLockSync, holderIsDead, currentBootId } from './file-lock.mjs';

const LOCK_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'file-lock.mjs')).href;
let tmp;

before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-lock-')); });
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function writeHolder(lockPath, rec) {
  fs.writeFileSync(lockPath, JSON.stringify({
    host: os.hostname(), bootId: currentBootId(), token: 'x'.repeat(32), at: 0, ...rec,
  }));
}

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(r.stdout.toString());
}

describe('file lock', () => {
  it('never steals from a live owner, however old the lock', async () => {
    const lock = path.join(tmp, 'live.lock');
    const holder = spawn('sleep', ['10']);
    try {
      writeHolder(lock, { pid: holder.pid, at: 1 }); // "acquired" in 1970
      await assert.rejects(withFileLock(lock, async () => 'x', { timeoutMs: 300 }), { code: 'ELOCKTIMEOUT' });
      assert.ok(fs.existsSync(lock), 'live lock left in place');
    } finally {
      holder.kill('SIGKILL');
    }
  });

  it('reclaims a lock whose owner is dead or from an earlier boot', async () => {
    const a = path.join(tmp, 'dead.lock');
    writeHolder(a, { pid: deadPid() });
    assert.equal(await withFileLock(a, async () => 'got', { timeoutMs: 2_000 }), 'got');
    assert.equal(fs.existsSync(a), false);

    // An earlier boot (by the kernel's boot id) is dead even if its pid is
    // live again now.
    const b = path.join(tmp, 'oldboot.lock');
    writeHolder(b, { pid: process.pid, bootId: 'an-earlier-boot' });
    assert.equal(withFileLockSync(b, () => 'got', { timeoutMs: 2_000, env: { bootId: 'this-boot' } }), 'got');
  });

  it('a wall-clock change never makes a live holder dead; no boot id → pid decides', () => {
    const alive = () => true;
    // Old 08d0cf3 records carried a wall-clock estimate; it is ignored now.
    assert.equal(holderIsDead({ pid: 7, token: 't', host: 'h', boot: 0 }, { host: 'h', bootId: 'b', alive }), false);
    assert.equal(holderIsDead({ pid: 7, token: 't', host: 'h', bootId: 'b' }, { host: 'h', bootId: 'b', alive }), false);
    assert.equal(holderIsDead({ pid: 7, token: 't', host: 'h', bootId: null }, { host: 'h', bootId: null, alive }), false);
    assert.equal(holderIsDead({ pid: 7, token: 't', host: 'h', bootId: 'a' }, { host: 'h', bootId: null, alive }), false);
    assert.equal(holderIsDead({ pid: 7, token: 't', host: 'h', bootId: null }, { host: 'h', bootId: null, alive: () => false }), true);
    if (process.platform === 'linux') assert.match(String(currentBootId()), /^[0-9a-f-]{36}$/);
  });

  it('an abandoned reclaim guard is never removed automatically (fail closed, named)', async () => {
    const lock = path.join(tmp, 'guarded.lock');
    writeHolder(lock, { pid: deadPid() });
    writeHolder(`${lock}.reclaim`, { pid: deadPid(), token: 'g'.repeat(32) });
    await assert.rejects(withFileLock(lock, async () => 1, { timeoutMs: 200 }),
      (e) => e.code === 'ELOCKTIMEOUT' && /guarded\.lock\.reclaim/.test(e.message));
    assert.ok(fs.existsSync(`${lock}.reclaim`), 'guard left in place');
    fs.unlinkSync(`${lock}.reclaim`); // the operator removes it, as the error says
    assert.equal(await withFileLock(lock, async () => 'got', { timeoutMs: 2_000 }), 'got');
  });

  it('waiting for a lock is cancellable', async () => {
    const lock = path.join(tmp, 'cancel.lock');
    const holder = spawn('sleep', ['10']);
    try {
      writeHolder(lock, { pid: holder.pid });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      let ran = false;
      await assert.rejects(withFileLock(lock, async () => { ran = true; }, { timeoutMs: 5_000, signal: ac.signal }),
        { name: 'AbortError' });
      assert.equal(ran, false);
    } finally {
      holder.kill('SIGKILL');
    }
  });

  it('never reclaims an unparsable lock or one from another host', async () => {
    const a = path.join(tmp, 'garbage.lock');
    fs.writeFileSync(a, '{not json');
    await assert.rejects(withFileLock(a, async () => 1, { timeoutMs: 200 }), { code: 'ELOCKTIMEOUT' });
    const b = path.join(tmp, 'otherhost.lock');
    writeHolder(b, { pid: deadPid(), host: 'some-other-host' });
    await assert.rejects(withFileLock(b, async () => 1, { timeoutMs: 200 }), { code: 'ELOCKTIMEOUT' });
    assert.equal(holderIsDead({ pid: 1, token: 't', host: 'h' }, { host: 'h', alive: () => true }), false);
  });

  it('a suspended owner keeps the lock until it resumes and releases', async () => {
    const lock = path.join(tmp, 'suspended.lock');
    const script = `import { withFileLock } from ${JSON.stringify(LOCK_URL)};
      await withFileLock(${JSON.stringify(lock)}, async () => {
        process.stdout.write('held\\n');
        await new Promise((r) => setTimeout(r, 400));
      });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => child.stdout.once('data', r));
    child.kill('SIGSTOP');
    try {
      await assert.rejects(withFileLock(lock, async () => 1, { timeoutMs: 600 }), { code: 'ELOCKTIMEOUT' });
    } finally {
      child.kill('SIGCONT');
    }
    assert.equal(await withFileLock(lock, async () => 'after', { timeoutMs: 5_000 }), 'after');
    await new Promise((r) => (child.exitCode !== null ? r() : child.on('exit', r)));
  });

  it('competing processes (with a dead lock to reclaim first) never overlap', async () => {
    const lock = path.join(tmp, 'race.lock');
    const counter = path.join(tmp, 'counter');
    const crit = path.join(tmp, 'crit');
    const violation = path.join(tmp, 'violation');
    fs.writeFileSync(counter, '0');
    writeHolder(lock, { pid: deadPid() });
    const script = `import fs from 'node:fs';
      import { withFileLock } from ${JSON.stringify(LOCK_URL)};
      for (let i = 0; i < 25; i++) {
        await withFileLock(${JSON.stringify(lock)}, async () => {
          try { fs.writeFileSync(${JSON.stringify(crit)}, '', { flag: 'wx' }); }
          catch { fs.appendFileSync(${JSON.stringify(violation)}, 'x'); }
          const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
          await new Promise((r) => setImmediate(r));
          fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
          fs.unlinkSync(${JSON.stringify(crit)});
        }, { timeoutMs: 30_000 });
      }`;
    const kids = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'inherit'] }));
    const codes = await Promise.all(kids.map((k) => new Promise((r) => k.on('exit', r))));
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
    assert.equal(fs.existsSync(violation), false, 'two holders at once');
    assert.equal(fs.readFileSync(counter, 'utf8'), '150');
  });
});
