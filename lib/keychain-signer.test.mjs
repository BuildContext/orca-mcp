import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readKeychainKey,
  lookupKeychainKey,
  initKeychainKey,
  createKeychainSigner,
  createPersistentSeqStore,
  resolveBridgeStoreSigner,
  loadSeqFileStrict,
  SeqStateError,
  seqSnapshotForDisk,
} from './keychain-signer.mjs';
import {
  writeSignedJsonFile,
  readSignedJsonFile,
  updateSignedJsonFile,
  createMemorySeqStore,
  SIGNED_STORE_STALE,
  SIGNED_STORE_MISSING,
  storeIdFor,
  createLocalHmacSigner,
  inferStoreId,
  fsyncPath,
  adoptLegacySeqFloors,
} from './store-signer.mjs';
import { migrateOneStoreFile } from './store-signature-migrate.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** In-memory stand-in for /usr/bin/security generic-password items. */
/**
 * In-memory stand-in for /usr/bin/security generic-password items. Failures
 * mimic execFileSync: Error#message holds the whole command line (key
 * included) and Error#status the exit code (44 = item not found).
 */
function securityError(args, status) {
  const e = new Error(`Command failed: /usr/bin/security ${args.join(' ')}`);
  e.status = status;
  return e;
}
function fakeSecurity({ failAdd = false, findStatus = null } = {}) {
  const items = new Map();
  const calls = [];
  const exec = (file, args) => {
    calls.push([file, ...args]);
    assert.equal(file, '/usr/bin/security');
    const get = (flag) => args[args.indexOf(flag) + 1];
    const k = `${get('-s')}|${get('-a')}`;
    if (args[0] === 'find-generic-password') {
      if (findStatus != null) throw securityError(args, findStatus);
      if (!items.has(k)) throw securityError(args, 44);
      return `${items.get(k)}\n`;
    }
    if (args[0] === 'add-generic-password') {
      if (failAdd) throw securityError(args, 45);
      if (items.has(k) && !args.includes('-U')) throw securityError(args, 45);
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

  it('a failed add never reveals the key (execFileSync puts argv in the message)', () => {
    const sec = fakeSecurity({ failAdd: true });
    const res = initKeychainKey({ service: 'svc', account: 'tester', exec: sec.exec });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'security add-generic-password failed (exit 45)');
    const add = sec.calls.find((c) => c[1] === 'add-generic-password');
    const key = add[add.indexOf('-w') + 1];
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(res).includes(key));
  });

  it('a locked or denied Keychain is an error, not "missing", and init adds nothing', () => {
    const sec = fakeSecurity({ findStatus: 51 });
    assert.deepEqual(lookupKeychainKey({ service: 's', account: 'a', exec: sec.exec }),
      { status: 'error', error: 'security find-generic-password failed (exit 51)' });
    assert.throws(() => readKeychainKey({ service: 's', account: 'a', exec: sec.exec }), /exit 51/);
    const res = initKeychainKey({ service: 's', account: 'a', exec: sec.exec });
    assert.equal(res.ok, false);
    assert.equal(sec.calls.filter((c) => c[1] === 'add-generic-password').length, 0);
    const r = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath: path.join(tmpdir(), 's.json') });
    assert.equal(r.signer, null);
    assert.match(r.error, /unavailable: security find-generic-password failed \(exit 51\)/);
  });

  it('find and add name the same explicit Keychain', () => {
    const sec = fakeSecurity();
    const keychain = '/Users/t/Library/Keychains/login.keychain-db';
    initKeychainKey({ service: 's', account: 'a', keychain, exec: sec.exec });
    for (const c of sec.calls) assert.equal(c.at(-1), keychain, c.join(' '));
    sec.calls.length = 0;
    createKeychainSigner({
      env: { ...ENV, ORCA_BRIDGE_KEYCHAIN_SERVICE: 's', ORCA_BRIDGE_KEYCHAIN_PATH: keychain },
      exec: sec.exec,
      seqPath: path.join(tmpdir(), 's.json'),
    });
    assert.equal(sec.calls[0].at(-1), keychain);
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

  it('persistent seq store: bump reserves, commit persists, check advances', () => {
    const dir = tmpdir();
    const p = path.join(dir, 'seq.json');
    const s1 = createPersistentSeqStore(p);
    const s2 = createPersistentSeqStore(p);
    assert.equal(s1.bump('x', { a: 1 }).n, 1);
    assert.equal(s1.peek('x').n, 0, 'bump alone must not persist');
    s1.commit('x', 1, { a: 1 });
    assert.equal(s2.peek('x').n, 1);
    assert.equal(s2.bump('x', { a: 2 }).n, 2);
    s2.commit('x', 2, { a: 2 });
    s1.commit('x', 1, { a: 1 }); // late, lower commit never lowers the counter
    assert.equal(s1.peek('x').n, 2);
    assert.equal(s1.check('x', 1, { a: 1 }).ok, false);
    assert.equal(s1.check('x', 3, { a: 3 }).advanced, true);
    assert.equal(s2.peek('x').n, 3);
  });

  it('a failed envelope write leaves the previous envelope valid', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'own.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    assert.ok((await writeSignedJsonFile(store, { v: 1 }, s)).ok);
    const failed = await writeSignedJsonFile(store, { v: 2 }, s, {
      writeFile: () => { throw new Error('ENOSPC: no space left on device'); },
    });
    assert.equal(failed.ok, false);
    const fresh = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(store, fresh);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.deepEqual(read.payload, { v: 1 });
  });

  it('a lost commit is recovered: the newer envelope is accepted and advances', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'own.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    await writeSignedJsonFile(store, { v: 1 }, s);
    const noCommit = { ...s, commit: async () => { throw new Error('crash before commit'); } };
    const res = await writeSignedJsonFile(store, { v: 2 }, noCommit);
    assert.equal(res.ok, false, 'an unpersisted counter is not reported as durable');
    assert.equal(res.reason, 'commit-incomplete');
    assert.equal(res.written, true);
    assert.match(res.error, /crash/);
    const fresh = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(store, fresh);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.deepEqual(read.payload, { v: 2 });
    assert.equal(loadSeqFileStrict(seqPath)[storeIdFor(store, s)].n, 2);
  });

  it('overlapping writers from two processes keep both rows and a valid envelope', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'pins.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const desktop = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const code = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const add = (signer, k) => updateSignedJsonFile(store, signer, (cur) => ({
      ...(cur.ok ? cur.payload : {}),
      [k]: true,
    }));
    const results = await Promise.all([
      add(desktop, 'd1'), add(code, 'c1'), add(desktop, 'd2'), add(code, 'c2'),
    ]);
    for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
    const fresh = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(store, fresh);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.deepEqual(Object.keys(read.payload).sort(), ['c1', 'c2', 'd1', 'd2']);
    assert.equal(loadSeqFileStrict(seqPath)[storeIdFor(store, desktop)].n, 4);
  });

  it('a damaged seq file fails closed and is left untouched', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'own.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    await writeSignedJsonFile(store, { v: 1 }, s);
    const old = fs.readFileSync(store, 'utf8');
    await writeSignedJsonFile(store, { v: 2 }, s);
    fs.writeFileSync(store, old); // rollback attempt…
    fs.writeFileSync(seqPath, '{ truncated'); // …plus a damaged counter file
    const fresh = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(store, fresh);
    assert.equal(read.ok, false, 'the rolled-back envelope must not load');
    assert.match(read.error, /seq file is not valid JSON/);
    assert.equal(fs.readFileSync(seqPath, 'utf8'), '{ truncated');
    const write = await writeSignedJsonFile(store, { v: 3 }, fresh);
    assert.equal(write.ok, false);
    assert.throws(() => loadSeqFileStrict(seqPath), SeqStateError);
    fs.writeFileSync(seqPath, JSON.stringify({ own: { n: -1, digest: null } }));
    assert.throws(() => loadSeqFileStrict(seqPath), /malformed/);
    fs.rmSync(seqPath);
    assert.deepEqual(loadSeqFileStrict(seqPath), {});
  });

  it('updateSignedJsonFile reports a missing store and can leave it unchanged', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath: path.join(dir, 'seq.json') }).signer;
    let seen;
    const r = await updateSignedJsonFile(path.join(dir, 'x.json'), s, (cur) => { seen = cur; return undefined; });
    assert.equal(seen.reason, SIGNED_STORE_MISSING);
    assert.equal(r.unchanged, true);
    assert.equal(fs.existsSync(path.join(dir, 'x.json')), false);
  });

  it('a memory seq override (doctor probe) never writes the shared seq file', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath, seq: createMemorySeqStore() }).signer;
    const signed = await s.sign({ probe: 1 }, { storeId: 'doctor-probe' });
    const v = await s.verify({ probe: 1 }, signed.sig, { n: signed.n, ts: signed.ts, storeId: 'doctor-probe' });
    assert.equal(v.valid, true);
    assert.equal(fs.existsSync(seqPath), false);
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

describe('keychain seq hardening (second review)', () => {
  it('an empty or non-hex digest is damage, not "no digest"', () => {
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    fs.writeFileSync(seqPath, JSON.stringify({ own: { n: 3, digest: '' } }));
    assert.throws(() => loadSeqFileStrict(seqPath), /malformed/);
    fs.writeFileSync(seqPath, JSON.stringify({ own: { n: 3 } }));
    assert.throws(() => loadSeqFileStrict(seqPath), /malformed/);
    fs.writeFileSync(seqPath, JSON.stringify({ own: 3, pins: { n: 1, digest: 'a'.repeat(64) } }));
    assert.deepEqual(loadSeqFileStrict(seqPath), { own: { n: 3, digest: null }, pins: { n: 1, digest: 'a'.repeat(64) } });
  });

  it('stores in different directories get independent counters', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const a = path.join(dir, 'home-a', 'dispatch-ownership.json');
    const b = path.join(dir, 'home-b', 'dispatch-ownership.json');
    assert.notEqual(storeIdFor(a, s), storeIdFor(b, s));
    assert.ok((await writeSignedJsonFile(a, { v: 'a' }, s)).ok);
    for (let i = 0; i < 3; i++) assert.ok((await writeSignedJsonFile(b, { v: i }, s)).ok);
    const fresh = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(a, fresh);
    assert.equal(read.ok, true, 'writing store B never makes store A stale');
  });

  it('update leaves an unverifiable store untouched and never calls mutate', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'own.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    await writeSignedJsonFile(store, { rows: ['a', 'b'] }, s);
    const before = fs.readFileSync(store, 'utf8');
    const flaky = { ...s, verify: async () => { throw new Error('signer timeout'); } };
    let called = false;
    const res = await updateSignedJsonFile(store, flaky, () => { called = true; return { rows: ['local'] }; });
    assert.equal(res.ok, false);
    assert.equal(res.untouched, true);
    assert.equal(called, false);
    assert.equal(fs.readFileSync(store, 'utf8'), before);
  });

  it('real child processes writing one store keep every row and one counter', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'sender-pins.json');
    const key = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
    const here = path.dirname(fileURLToPath(import.meta.url));
    const url = (f) => JSON.stringify(pathToFileURL(path.join(here, f)).href);
    const script = (tag) => `
      import { createPersistentSeqStore } from ${url('keychain-signer.mjs')};
      import { createLocalHmacSigner, updateSignedJsonFile } from ${url('store-signer.mjs')};
      const s = createLocalHmacSigner(${JSON.stringify(key)}, { seq: createPersistentSeqStore(${JSON.stringify(seqPath)}) });
      s.scopeSeqByPath = true;
      for (let i = 0; i < 5; i++) {
        const r = await updateSignedJsonFile(${JSON.stringify(store)}, s, (cur) => ({ ...(cur.ok ? cur.payload : {}), ['${tag}' + i]: true }), { lockTimeoutMs: 30000 });
        if (!r.ok) { console.error(JSON.stringify(r)); process.exit(1); }
      }`;
    const kids = ['p', 'q', 'r', 's'].map((t) => spawn(process.execPath, ['--input-type=module', '-e', script(t)], { stdio: ['ignore', 'ignore', 'inherit'] }));
    const codes = await Promise.all(kids.map((k) => new Promise((r) => k.on('exit', r))));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    const reader = createLocalHmacSignerForTest(key, seqPath);
    const read = await readSignedJsonFile(store, reader);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(Object.keys(read.payload).length, 20);
    assert.equal(loadSeqFileStrict(seqPath)[storeIdFor(store, reader)].n, 20);
    void sec;
  });
});

function createLocalHmacSignerForTest(key, seqPath) {
  const s = createLocalHmacSigner(key, { seq: createPersistentSeqStore(seqPath) });
  s.scopeSeqByPath = true;
  return s;
}

describe('keychain seq upgrades (third review)', () => {
  it('a legacy numeric counter survives a write to another store and a fresh load', () => {
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    fs.writeFileSync(seqPath, JSON.stringify({ legacy: 5 }));
    const store = createPersistentSeqStore(seqPath);
    const { n } = store.bump('other', { x: 1 });
    store.commit('other', n, { x: 1 });
    const disk = JSON.parse(fs.readFileSync(seqPath, 'utf8'));
    assert.equal(disk.legacy, 5, 'still the legacy number on disk');
    assert.deepEqual(loadSeqFileStrict(seqPath).legacy, { n: 5, digest: null });
    assert.equal(loadSeqFileStrict(seqPath).other.n, 1);
    assert.deepEqual(seqSnapshotForDisk({ a: { n: 2, digest: null }, b: { n: 1, digest: 'f'.repeat(64) } }),
      { a: 2, b: { n: 1, digest: 'f'.repeat(64) } });
  });

  it('the unscoped floor carries over to the live store, so an older copy is stale after upgrade', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const store = path.join(dir, 'audit', 'dispatch-ownership.json');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    // Pre-upgrade: an unscoped signer wrote n=1 (the backup) then n=2 (live).
    const old = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const legacyId = inferStoreId(store);
    await writeSignedJsonFile(store, { v: 'old' }, old, { storeId: legacyId });
    const backup = fs.readFileSync(store, 'utf8');
    await writeSignedJsonFile(store, { v: 'live' }, old, { storeId: legacyId });
    // Upgrade: the scoped id has no counter yet; carry the floor over once.
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const scoped = storeIdFor(store, s);
    assert.equal(s.adoptLegacySeqFloor(scoped, legacyId), true);
    assert.equal(s.adoptLegacySeqFloor(scoped, legacyId), false, 'only once');
    fs.writeFileSync(store, backup); // an older correctly signed copy put back
    const read = await readSignedJsonFile(store, s);
    assert.equal(read.ok, false);
    assert.equal(read.reason, SIGNED_STORE_STALE);
  });

  it('migration --dry-run judges freshness without writing the seq file', async () => {
    const sec = fakeSecurity();
    const dir = tmpdir();
    const seqPath = path.join(dir, 'seq.json');
    const backupDir = path.join(dir, 'backup');
    fs.mkdirSync(backupDir);
    const store = path.join(backupDir, 'dispatch-ownership.json');
    initKeychainKey({ service: 'orca-mcp-store-signer', account: 'tester', exec: sec.exec });
    const s = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    await writeSignedJsonFile(store, { v: 1 }, createLocalHmacSigner(Buffer.alloc(32, 1)), { storeId: 'x' });
    // Signed by the keychain key elsewhere and copied here: no counter for this dir yet.
    const other = path.join(dir, 'elsewhere', 'dispatch-ownership.json');
    fs.mkdirSync(path.dirname(other));
    await writeSignedJsonFile(other, { v: 2 }, s);
    fs.copyFileSync(other, store);
    const before = fs.readFileSync(seqPath, 'utf8');
    const res = await migrateOneStoreFile(store, s, { dryRun: true });
    assert.equal(res.action, 'already-signed');
    assert.equal(fs.readFileSync(seqPath, 'utf8'), before, 'dry run wrote nothing');
  });

  it('a regular-file fsync error is thrown; an unsupported directory fsync is not', () => {
    const fake = (code) => ({
      openSync: () => 3,
      fsyncSync: () => { const e = new Error(code); e.code = code; throw e; },
      closeSync: () => {},
    });
    assert.throws(() => fsyncPath('/x', fake('EIO')), { code: 'EIO' });
    assert.throws(() => fsyncPath('/x', fake('ENOSPC')), { code: 'ENOSPC' });
    assert.doesNotThrow(() => fsyncPath('/d', fake('EINVAL'), { directory: true }));
    assert.throws(() => fsyncPath('/d', fake('EIO'), { directory: true }), { code: 'EIO' });
  });
});

describe('review 4 P6: legacy floor adoption fails closed', () => {
  it('a lower scoped counter is raised to the unscoped floor', () => {
    const seqPath = path.join(tmpdir(), 'seq.json');
    fs.writeFileSync(seqPath, JSON.stringify({ legacy: { n: 7, digest: '7'.repeat(64) }, scoped: { n: 2, digest: '2'.repeat(64) } }));
    const store = createPersistentSeqStore(seqPath);
    assert.equal(store.adoptLegacyFloor('scoped', 'legacy'), true);
    assert.deepEqual(store.peek('scoped'), { n: 7, digest: '7'.repeat(64) });
    assert.equal(store.adoptLegacyFloor('scoped', 'legacy'), false, 'no-op once at the floor');
  });

  it('a scoped counter above the floor is left alone', () => {
    const seqPath = path.join(tmpdir(), 'seq.json');
    fs.writeFileSync(seqPath, JSON.stringify({ legacy: { n: 3, digest: '3'.repeat(64) }, scoped: { n: 9, digest: '9'.repeat(64) } }));
    const store = createPersistentSeqStore(seqPath);
    assert.equal(store.adoptLegacyFloor('scoped', 'legacy'), false);
    assert.deepEqual(store.peek('scoped'), { n: 9, digest: '9'.repeat(64) });
  });

  it('a store whose floor cannot be carried over is reported blocked; the others are not', () => {
    const dir = tmpdir();
    const pins = path.join(dir, '.orca-bridge-sender-pins.json');
    const own = path.join(dir, 'audit', 'dispatch-ownership.json');
    const calls = [];
    const signer = {
      keyId: 'k',
      adoptLegacySeqFloor: (scoped, legacy) => {
        calls.push(legacy);
        if (legacy === inferStoreId(own)) throw new Error('seq file unreadable');
        return false;
      },
    };
    const warnings = [];
    const blocked = adoptLegacySeqFloors(signer, [pins, own], { warn: (m) => warnings.push(m) });
    assert.equal(calls.length, 2);
    assert.deepEqual([...blocked.keys()], [own]);
    assert.match(warnings[0], /neither loaded nor written/);
    assert.equal(adoptLegacySeqFloors(null, [pins, own]).size, 0);
  });
});
