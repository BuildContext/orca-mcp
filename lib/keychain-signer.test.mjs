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
} from './keychain-signer.mjs';
import {
  writeSignedJsonFile,
  readSignedJsonFile,
  updateSignedJsonFile,
  createMemorySeqStore,
  SIGNED_STORE_STALE,
  SIGNED_STORE_MISSING,
} from './store-signer.mjs';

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
    assert.equal(res.ok, true);
    assert.match(res.commitError, /crash/);
    const fresh = createKeychainSigner({ env: ENV, exec: sec.exec, seqPath }).signer;
    const read = await readSignedJsonFile(store, fresh);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.deepEqual(read.payload, { v: 2 });
    assert.equal(loadSeqFileStrict(seqPath).own.n, 2);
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
    assert.equal(loadSeqFileStrict(seqPath).pins.n, 4);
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
