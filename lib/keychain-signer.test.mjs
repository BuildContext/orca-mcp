import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readKeychainKey,
  initKeychainKey,
  createKeychainSigner,
  createPersistentSeqStore,
  resolveBridgeStoreSigner,
} from './keychain-signer.mjs';
import { writeSignedJsonFile, readSignedJsonFile, SIGNED_STORE_STALE } from './store-signer.mjs';

/** In-memory stand-in for /usr/bin/security generic-password items. */
function fakeSecurity() {
  const items = new Map();
  const calls = [];
  const exec = (file, args) => {
    calls.push([file, ...args]);
    assert.equal(file, '/usr/bin/security');
    const get = (flag) => args[args.indexOf(flag) + 1];
    const k = `${get('-s')}|${get('-a')}`;
    if (args[0] === 'find-generic-password') {
      if (!items.has(k)) throw new Error('The specified item could not be found in the keychain.');
      return `${items.get(k)}\n`;
    }
    if (args[0] === 'add-generic-password') {
      if (items.has(k) && !args.includes('-U')) throw new Error('already exists');
      items.set(k, get('-w'));
      return '';
    }
    throw new Error(`unexpected ${args[0]}`);
  };
  return { exec, items, calls };
}

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kc-'));
const ENV = { ORCA_BRIDGE_KEYCHAIN_ACCOUNT: 'tester' };

describe('keychain key', () => {
  it('init creates once, is idempotent, force replaces', () => {
    const sec = fakeSecurity();
    const coords = { service: 'svc', account: 'tester', exec: sec.exec };
    assert.equal(readKeychainKey(coords), null);
    assert.deepEqual(initKeychainKey(coords), { ok: true, created: true, service: 'svc', account: 'tester' });
    const first = sec.items.get('svc|tester');
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(initKeychainKey(coords).created, false);
    assert.equal(sec.items.get('svc|tester'), first);
    assert.equal(initKeychainKey({ ...coords, force: true }).created, true);
    assert.notEqual(sec.items.get('svc|tester'), first);
  });

  it('missing item → signer null with an actionable error', () => {
    const sec = fakeSecurity();
    const r = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath: path.join(tmpdir(), 's.json') });
    assert.equal(r.signer, null);
    assert.match(r.error, /--init-keychain/);
  });
});

describe('keychain signer', () => {
  it('signed stores survive a "restart" (new signer instance, same keychain + seq file)', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'pins.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const a = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    assert.equal(a.kind, 'keychain');
    assert.ok((await writeSignedJsonFile(store, { pins: { c: 'h1' } }, a)).ok);
    const b = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(store, b);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.deepEqual(read.payload ?? read.value ?? read.data, { pins: { c: 'h1' } });
    assert.equal(fs.statSync(seqPath).mode & 0o777, 0o600);
  });

  it('rollback to an older signed file is rejected as stale', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'own.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    await writeSignedJsonFile(store, { v: 1 }, s);
    const old = fs.readFileSync(store, 'utf8');
    await writeSignedJsonFile(store, { v: 2 }, s);
    fs.writeFileSync(store, old);
    const fresh = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(store, fresh);
    assert.equal(read.ok, false);
    assert.equal(read.reason, SIGNED_STORE_STALE);
  });

  it('two bridge processes sharing the seq file do not mark each other stale', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'pins.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const desktop = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const code = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    await writeSignedJsonFile(store, { by: 'desktop', i: 1 }, desktop);
    await writeSignedJsonFile(store, { by: 'code', i: 2 }, code); // code never read first
    const r = await readSignedJsonFile(store, desktop);
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  it('persistent seq store merges by max n', () => {
    const dir = tmpdir();
    const p = path.join(dir, 'seq.json');
    const s1 = createPersistentSeqStore(p);
    const s2 = createPersistentSeqStore(p);
    assert.equal(s1.bump('x', { a: 1 }).n, 1);
    assert.equal(s2.bump('x', { a: 2 }).n, 2);
    assert.equal(s1.peek('x').n, 2);
  });
});

describe('resolveBridgeStoreSigner', () => {
  it('precedence and errors', () => {
    const sec = fakeSecurity();
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const keychainOpts = { platform: 'darwin', keychain: { exec: sec.exec, seqPath: path.join(tmpdir(), 's.json') } };

    const sock = resolveBridgeStoreSigner({ ORCA_BRIDGE_STORE_SIGNER_SOCKET: '/tmp/x.sock', ORCA_BRIDGE_STORE_SIGNER: 'keychain' }, keychainOpts);
    assert.equal(sock.mode, 'socket');

    const kc = resolveBridgeStoreSigner({ ...ENV, ORCA_BRIDGE_STORE_SIGNER: 'keychain', ORCA_BRIDGE_STORE_SIGNER_KEY: 'aa' }, keychainOpts);
    assert.equal(kc.mode, 'keychain');
    assert.equal(kc.signer.kind, 'keychain');

    const linux = resolveBridgeStoreSigner({ ORCA_BRIDGE_STORE_SIGNER: 'keychain' }, { platform: 'linux' });
    assert.equal(linux.signer, null);
    assert.match(linux.error, /macOS-only/);

    const bogus = resolveBridgeStoreSigner({ ORCA_BRIDGE_STORE_SIGNER: 'vault' });
    assert.equal(bogus.signer, null);
    assert.match(bogus.error, /unknown/);

    assert.equal(resolveBridgeStoreSigner({ ORCA_BRIDGE_STORE_SIGNER_KEY: 'aabb' }).mode, 'local-key');
    assert.deepEqual(resolveBridgeStoreSigner({}), { signer: null, mode: 'none' });
  });

  it('never puts the key in a find call and only in add-generic-password -w', () => {
    const sec = fakeSecurity();
    initKeychainKey({ service: 's', account: 'a', exec: sec.exec });
    const key = sec.items.get('s|a');
    const withKey = sec.calls.filter((c) => c.includes(key));
    assert.equal(withKey.length, 1);
    assert.equal(withKey[0][1], 'add-generic-password');
  });
});
