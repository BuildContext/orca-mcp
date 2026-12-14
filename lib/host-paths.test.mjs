import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOrcaBinary, buildChildPath, darwinOrcaCandidates } from './host-paths.mjs';

function fakeFs(executables) {
  const set = new Set(executables);
  return {
    statSync(p) {
      if (!set.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    accessSync(p) {
      if (!set.has(p)) throw new Error('EACCES');
    },
  };
}

describe('resolveOrcaBinary', () => {
  it('ORCA_CLI_COMMAND wins on every platform', () => {
    for (const platform of ['darwin', 'linux', 'win32']) {
      const r = resolveOrcaBinary({ env: { ORCA_CLI_COMMAND: '/x/orca' }, platform, fsImpl: fakeFs([]) });
      assert.deepEqual([r.command, r.source], ['/x/orca', 'env']);
    }
  });

  it('linux and win32 keep the previous rules', () => {
    assert.equal(resolveOrcaBinary({ env: {}, platform: 'linux' }).command, 'orca-ide');
    assert.equal(resolveOrcaBinary({ env: {}, platform: 'win32' }).command, 'orca');
  });

  it('darwin: absolute PATH entry first, relative entries ignored', () => {
    const r = resolveOrcaBinary({
      env: { PATH: `rel/bin${path.delimiter}/opt/tools/bin${path.delimiter}/usr/bin` },
      platform: 'darwin',
      homedir: '/Users/u',
      fsImpl: fakeFs(['rel/bin/orca', '/opt/tools/bin/orca', '/usr/local/bin/orca']),
    });
    assert.deepEqual([r.command, r.source], ['/opt/tools/bin/orca', 'path']);
    assert.ok(!r.checked.includes('rel/bin/orca'));
  });

  it('darwin GUI PATH: falls back to fixed candidates', () => {
    const r = resolveOrcaBinary({
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      platform: 'darwin',
      homedir: '/Users/u',
      fsImpl: fakeFs(['/usr/local/bin/orca']),
    });
    assert.deepEqual([r.command, r.source], ['/usr/local/bin/orca', 'candidate']);
  });

  it('darwin: nothing found → bare orca (spawn error surfaces as before)', () => {
    const r = resolveOrcaBinary({ env: { PATH: '/usr/bin' }, platform: 'darwin', homedir: '/Users/u', fsImpl: fakeFs([]) });
    assert.deepEqual([r.command, r.source], ['orca', 'fallback']);
    for (const c of darwinOrcaCandidates('/Users/u')) assert.ok(r.checked.includes(c));
  });

  it('non-executable file is skipped (real fs)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-'));
    try {
      fs.writeFileSync(path.join(dir, 'orca'), '#!/bin/sh\n', { mode: 0o644 });
      const r = resolveOrcaBinary({ env: { PATH: dir }, platform: 'darwin', homedir: dir });
      assert.notEqual(r.command, path.join(dir, 'orca'));
      fs.chmodSync(path.join(dir, 'orca'), 0o755);
      assert.equal(resolveOrcaBinary({ env: { PATH: dir }, platform: 'darwin', homedir: dir }).command, path.join(dir, 'orca'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildChildPath', () => {
  it('non-darwin: unchanged', () => {
    assert.equal(buildChildPath({ env: { PATH: '/a:/b' }, platform: 'linux', orcaCommand: '/x/orca' }), '/a:/b');
  });

  it('darwin: orca dir + node dir first, std dirs appended, no duplicates', () => {
    const p = buildChildPath({
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      orcaCommand: '/Applications/Orca.app/Contents/Resources/bin/orca',
      nodeExecPath: '/opt/homebrew/bin/node',
    }).split(':');
    assert.equal(p[0], '/Applications/Orca.app/Contents/Resources/bin');
    assert.equal(p[1], '/opt/homebrew/bin');
    assert.equal(new Set(p).size, p.length);
    for (const d of ['/usr/local/bin', '/usr/sbin', '/sbin']) assert.ok(p.includes(d));
  });

  it('darwin: bare orca command adds no relative dir', () => {
    const p = buildChildPath({ env: { PATH: '' }, platform: 'darwin', orcaCommand: 'orca', nodeExecPath: '/n/bin/node' }).split(':');
    assert.ok(p.every((d) => d.startsWith('/')));
  });
});

describe('host-paths: cwd never selects an executable on darwin', async () => {
  const { resolveOrcaBinary, buildChildPath } = await import('./host-paths.mjs');
  const fsWith = (exe) => ({
    statSync: (p) => {
      if (exe.includes(p)) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    accessSync: (p) => {
      if (!exe.includes(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  });

  it('child PATH drops relative and empty entries', () => {
    const out = buildChildPath({
      env: { PATH: '.:bin:/usr/bin::./node_modules/.bin:/opt/x' },
      platform: 'darwin',
      orcaCommand: '/opt/homebrew/bin/orca',
      nodeExecPath: '/usr/local/bin/node',
    });
    for (const d of out.split(':')) assert.ok(d.startsWith('/'), `relative entry kept: ${d}`);
    assert.ok(out.split(':').includes('/opt/x'));
  });

  it('a bare ORCA_CLI_COMMAND is resolved against absolute PATH entries only', () => {
    const r = resolveOrcaBinary({
      env: { ORCA_CLI_COMMAND: 'orca', PATH: 'bin:/opt/orca/bin' },
      platform: 'darwin',
      homedir: '/Users/t',
      fsImpl: fsWith(['/opt/orca/bin/orca', 'bin/orca']),
    });
    assert.equal(r.command, '/opt/orca/bin/orca');
    assert.equal(r.source, 'env');
  });

  it('an absolute ORCA_CLI_COMMAND is used verbatim', () => {
    const r = resolveOrcaBinary({ env: { ORCA_CLI_COMMAND: '/x/orca' }, platform: 'darwin', fsImpl: fsWith([]) });
    assert.deepEqual(r, { command: '/x/orca', source: 'env', checked: [] });
  });
});

describe('relative ORCA_CLI_COMMAND', () => {
  it('is resolved once against the startup directory, never left to the request cwd', () => {
    for (const platform of ['darwin', 'linux']) {
      const r = resolveOrcaBinary({ env: { ORCA_CLI_COMMAND: './bin/orca' }, platform, cwd: '/opt/bridge' });
      assert.equal(r.command, '/opt/bridge/bin/orca');
      assert.equal(r.source, 'env');
    }
    const w = resolveOrcaBinary({ env: { ORCA_CLI_COMMAND: '.\\tools\\orca.cmd' }, platform: 'win32', cwd: 'C:\\bridge' });
    assert.equal(w.command, 'C:\\bridge\\tools\\orca.cmd');
    assert.equal(resolveOrcaBinary({ env: { ORCA_CLI_COMMAND: '/usr/bin/orca' }, platform: 'linux' }).command, '/usr/bin/orca');
    assert.equal(resolveOrcaBinary({ env: { ORCA_CLI_COMMAND: 'orca-ide' }, platform: 'linux' }).command, 'orca-ide');
  });
});
