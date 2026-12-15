/**
 * macOS Keychain-backed store signer (single-user laptop mode).
 *
 * Why: the signed pin/ownership stores (NAS-249/253) need a signer, and the
 * shipped signer is a Linux separate-uid daemon. A desktop stdio host (Claude
 * Desktop) restarts the bridge on every launch, so without a signer every
 * sender pin and dispatch ownership is lost and release-after-restart fails
 * closed.
 *
 * What it is: the HMAC key lives in the login Keychain (generic password,
 * service `orca-mcp-store-signer` by default) instead of a plain file; signing
 * is in-process via createLocalHmacSigner. The monotonic seq counters are
 * persisted to a 0600 file and re-read on every operation, so two bridge
 * processes (e.g. Claude Desktop + Claude Code) do not mark each other stale.
 *
 * HONEST LIMITS (see docs/threat-model.md): this is NOT a separate-uid
 * boundary. Any process running as the same macOS user can call
 * `security find-generic-password` for this item and forge signatures. It
 * protects against blind file edits/rollback by tools that do not know about
 * the Keychain item; it does not protect against a same-uid attacker who does.
 * Use the socket signer under a dedicated uid where that matters.
 *
 * Pure-ish: `exec` and `fsImpl` are injected; nothing runs at import time.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createLocalHmacSigner,
  generateSignerKeyHex,
  parseSignerKey,
  payloadDigest,
  persistSeqFile,
  resolveStoreSigner,
  SIGNED_STORE_STALE,
} from './store-signer.mjs';
import { withFileLockSync } from './file-lock.mjs';

export const KEYCHAIN_SIGNER_MODE = 'keychain';
export const DEFAULT_KEYCHAIN_SERVICE = 'orca-mcp-store-signer';
const SECURITY_BIN = '/usr/bin/security';
/** `security` exits 44 (errSecItemNotFound) when the item does not exist. */
export const SECURITY_ITEM_NOT_FOUND_EXIT = 44;

/** The seq file the keychain signer uses for this environment. */
export function keychainSeqPath(env = process.env) {
  return (env.ORCA_BRIDGE_STORE_SIGNER_SEQ || '').trim() || defaultKeychainSeqPath();
}

export function defaultKeychainSeqPath(homedir = os.homedir()) {
  return path.join(homedir, 'Library', 'Application Support', 'orca-mcp', 'store-seq.json');
}

/**
 * The login Keychain, named explicitly: an unqualified add goes to the user's
 * *default* Keychain, which need not be the login one (security(1)).
 */
export function defaultLoginKeychainPath(homedir = os.homedir()) {
  return path.join(homedir, 'Library', 'Keychains', 'login.keychain-db');
}

function defaultExec(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function keychainCoords(env = process.env) {
  return {
    service: (env.ORCA_BRIDGE_KEYCHAIN_SERVICE || '').trim() || DEFAULT_KEYCHAIN_SERVICE,
    account: (env.ORCA_BRIDGE_KEYCHAIN_ACCOUNT || '').trim() || os.userInfo().username,
    keychain: (env.ORCA_BRIDGE_KEYCHAIN_PATH || '').trim() || defaultLoginKeychainPath(),
  };
}

/**
 * Describe a failed `security` call WITHOUT its message: execFileSync puts the
 * full argv (including `-w <key>` on add) into Error#message, so only the
 * operation name and exit status / signal ever leave this module.
 */
export function safeSecurityError(op, e) {
  if (e?.code === 'ETIMEDOUT' || e?.signal === 'SIGTERM') return `security ${op} timed out`;
  if (typeof e?.status === 'number') return `security ${op} failed (exit ${e.status})`;
  if (e?.signal) return `security ${op} failed (signal ${e.signal})`;
  if (typeof e?.code === 'string' && /^E[A-Z]+$/.test(e.code)) return `security ${op} failed (${e.code})`;
  return `security ${op} failed`;
}

function keychainArgs(keychain) {
  return keychain ? [keychain] : [];
}

/**
 * Look the key up. Only "item not found" counts as absent; a locked Keychain,
 * denied access or a timeout is an error, so init never adds a second item
 * on top of one it merely could not read.
 *
 * @returns {{ status: 'ok', key: Buffer } | { status: 'missing' } | { status: 'error', error: string }}
 */
export function lookupKeychainKey({ service, account, keychain, exec = defaultExec }) {
  let out;
  try {
    out = exec(SECURITY_BIN, ['find-generic-password', '-s', service, '-a', account, '-w', ...keychainArgs(keychain)]);
  } catch (e) {
    if (e?.status === SECURITY_ITEM_NOT_FOUND_EXIT) return { status: 'missing' };
    return { status: 'error', error: safeSecurityError('find-generic-password', e) };
  }
  const raw = String(out || '').trim();
  if (!raw) return { status: 'error', error: 'keychain item is empty' };
  try {
    return { status: 'ok', key: parseSignerKey(raw) };
  } catch {
    return { status: 'error', error: 'keychain item is not a valid signer key' };
  }
}

/**
 * Read the HMAC key. Missing item → null. Any other failure throws with a
 * secret-free message.
 * @returns {Buffer|null}
 */
export function readKeychainKey(coords) {
  const r = lookupKeychainKey(coords);
  if (r.status === 'ok') return r.key;
  if (r.status === 'missing') return null;
  throw new Error(r.error);
}

/**
 * Create the Keychain item if absent (or replace with force). Never returns
 * or logs the key, also not on failure. NOTE: `security add-generic-password
 * -w <hex>` puts the key on argv for the lifetime of that one short process
 * (visible to same-uid `ps`) — acceptable for this same-uid threat model;
 * run it once by hand.
 *
 * @returns {{ ok: boolean, created: boolean, service: string, account: string, error?: string }}
 */
export function initKeychainKey({ service, account, keychain, exec = defaultExec, force = false }) {
  const existing = lookupKeychainKey({ service, account, keychain, exec });
  if (existing.status === 'error') {
    return { ok: false, created: false, service, account, error: existing.error };
  }
  if (existing.status === 'ok' && !force) return { ok: true, created: false, service, account };
  try {
    const args = ['add-generic-password', '-s', service, '-a', account,
      '-l', 'orca-mcp store signer (HMAC key)'];
    if (force) args.push('-U');
    args.push('-w', generateSignerKeyHex(), ...keychainArgs(keychain));
    exec(SECURITY_BIN, args);
  } catch (e) {
    return { ok: false, created: false, service, account, error: safeSecurityError('add-generic-password', e) };
  }
  const check = lookupKeychainKey({ service, account, keychain, exec });
  return check.status === 'ok'
    ? { ok: true, created: true, service, account }
    : { ok: false, created: false, service, account, error: check.error || 'item not readable after create' };
}

export class SeqStateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SeqStateError';
    this.code = 'SEQ_STATE_INVALID';
  }
}

/**
 * Strict seq-file load: only a genuinely absent file is a fresh store. An
 * unreadable, unparsable or wrongly shaped file throws, and is never
 * rewritten, so damage cannot reset the freshness baseline (rollback).
 */
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function loadSeqFileStrict(seqPath, fsImpl = fs) {
  let text;
  try {
    text = fsImpl.readFileSync(seqPath, 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return {};
    throw new SeqStateError(`seq file unreadable (${e?.code || 'error'})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SeqStateError('seq file is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SeqStateError('seq file is not an object');
  }
  // Two record shapes only: the legacy counter-only number (no digest yet;
  // the first payload checked at that n becomes its digest), or
  // { n, digest } with a SHA-256 hex digest. Anything else — including an
  // empty or non-hex digest, which check() would otherwise treat as "no
  // digest" and let any payload replace — is damage and fails closed.
  const out = {};
  for (const [id, rec] of Object.entries(parsed)) {
    if (typeof rec === 'number') {
      if (!Number.isSafeInteger(rec) || rec < 0) throw new SeqStateError(`seq file entry "${id}" is malformed`);
      out[id] = { n: rec, digest: null };
      continue;
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)
      || !Number.isSafeInteger(rec.n) || rec.n < 0
      || typeof rec.digest !== 'string' || !SHA256_HEX.test(rec.digest)) {
      throw new SeqStateError(`seq file entry "${id}" is malformed`);
    }
    out[id] = { n: rec.n, digest: rec.digest };
  }
  return out;
}

/**
 * Seq store persisted to disk, shared by bridge processes of one user.
 *
 * Two-phase so a failed envelope write never strands the previous envelope:
 *   bump()   reserves the next n (disk max + 1, and above any n this process
 *            reserved) WITHOUT persisting it;
 *   commit() persists that n once the envelope is safely on disk.
 * If commit is lost (crash), the new envelope carries n > disk and check()
 * accepts it and advances (crash recovery, same as the memory store).
 * Every read-modify-write of the file runs under `<seqPath>.lock`. Writers of
 * the same store must also hold the store's own lock (server.mjs) so two
 * processes cannot reserve the same n for different payloads.
 */
/**
 * On-disk form of a loaded snapshot: a counter whose digest is not known yet
 * stays a bare number (the legacy shape loadSeqFileStrict accepts), so writing
 * another store's counter never turns it into an unreadable {digest:null}.
 */
export function seqSnapshotForDisk(snapshot) {
  const out = {};
  for (const [id, rec] of Object.entries(snapshot || {})) {
    out[id] = rec && typeof rec === 'object' && !rec.digest ? rec.n : rec;
  }
  return out;
}

export function createPersistentSeqStore(seqPath, fsImpl = fs) {
  const lockPath = `${seqPath}.lock`;
  /** @type {Map<string, number>} highest n reserved by this process */
  const reserved = new Map();
  const digestOf = (p) => payloadDigest(p);

  function ensureDir() {
    fsImpl.mkdirSync(path.dirname(seqPath), { recursive: true, mode: 0o700 });
  }
  function locked(fn) {
    ensureDir();
    return withFileLockSync(lockPath, fn, { fsImpl });
  }
  function advanceTo(id, n, digest) {
    locked(() => {
      const disk = loadSeqFileStrict(seqPath, fsImpl);
      const prev = disk[id];
      if (prev && prev.n > n) return;
      if (prev && prev.n === n && prev.digest) return;
      disk[id] = { n, digest };
      persistSeqFile(seqPath, seqSnapshotForDisk(disk), fsImpl);
    });
  }
  function judge(prev, n, digest) {
    if (n < prev.n) return { ok: false, reason: SIGNED_STORE_STALE };
    if (n === prev.n && prev.digest && prev.digest !== digest) return { ok: false, reason: SIGNED_STORE_STALE };
    return { ok: true, digest, advance: n > prev.n || !prev.digest };
  }

  return {
    snapshot() {
      return loadSeqFileStrict(seqPath, fsImpl);
    },
    peek(storeId) {
      const rec = loadSeqFileStrict(seqPath, fsImpl)[String(storeId)];
      return rec ? { ...rec } : { n: 0, digest: null };
    },
    bump(storeId, payload) {
      const id = String(storeId);
      const disk = loadSeqFileStrict(seqPath, fsImpl);
      const n = Math.max(disk[id]?.n || 0, reserved.get(id) || 0) + 1;
      reserved.set(id, n);
      return { n, digest: digestOf(payload) };
    },
    commit(storeId, n, payload) {
      advanceTo(String(storeId), n, digestOf(payload));
    },
    check(storeId, n, payload) {
      const id = String(storeId);
      const digest = digestOf(payload);
      const prev = loadSeqFileStrict(seqPath, fsImpl)[id] || { n: 0, digest: null };
      const verdict = judge(prev, n, digest);
      if (!verdict.ok) return verdict;
      if (verdict.advance) advanceTo(id, n, digest);
      return { ok: true, digest, ...(n > prev.n ? { advanced: true } : {}) };
    },
    /** Same freshness verdict as check(), without recording anything (dry runs). */
    checkOnly(storeId, n, payload) {
      const prev = loadSeqFileStrict(seqPath, fsImpl)[String(storeId)] || { n: 0, digest: null };
      const verdict = judge(prev, n, digestOf(payload));
      return verdict.ok ? { ok: true, digest: verdict.digest } : verdict;
    },
    /**
     * Upgrade from a checkout whose counters were not scoped by directory:
     * give the live store's scoped id the old unscoped floor (or raise a lower
     * scoped counter to it) under the seq lock, so an upgraded read cannot
     * accept an older backup.
     * Only for the bridge's own live store paths (never a --home migration).
     * @returns {boolean} true when the floor was carried over
     */
    adoptLegacyFloor(scopedId, legacyId) {
      const sid = String(scopedId);
      const lid = String(legacyId);
      if (sid === lid) return false;
      return locked(() => {
        const disk = loadSeqFileStrict(seqPath, fsImpl);
        // A scoped counter already at or above the old floor wins; a lower one
        // (written before the floor was adopted) is raised to it.
        if (!disk[lid] || (disk[sid] && disk[sid].n >= disk[lid].n)) return false;
        disk[sid] = { ...disk[lid] };
        persistSeqFile(seqPath, seqSnapshotForDisk(disk), fsImpl);
        return true;
      });
    },
  };
}

/**
 * @returns {{ signer: object|null, error?: string }}
 */
export function createKeychainSigner({
  env = process.env,
  exec = defaultExec,
  fsImpl = fs,
  seqPath = keychainSeqPath(env),
  seq = null,
} = {}) {
  const { service, account, keychain } = keychainCoords(env);
  const found = lookupKeychainKey({ service, account, keychain, exec });
  if (found.status === 'missing') {
    return {
      signer: null,
      error: `keychain item "${service}" (account ${account}) not found — run: orca-mcp --init-keychain`,
    };
  }
  if (found.status === 'error') {
    return { signer: null, error: `keychain item "${service}" unavailable: ${found.error}` };
  }
  // `seq` lets --doctor probe sign/verify without touching the shared seq file.
  const seqStore = seq || createPersistentSeqStore(seqPath, fsImpl);
  const signer = createLocalHmacSigner(found.key, { seq: seqStore });
  signer.kind = 'keychain';
  /** See createPersistentSeqStore().adoptLegacyFloor. */
  signer.adoptLegacySeqFloor = (scopedId, legacyId) => (typeof seqStore.adoptLegacyFloor === 'function'
    ? seqStore.adoptLegacyFloor(scopedId, legacyId)
    : false);
  // Freshness is per store file: stores in different directories (a --home
  // backup, a second audit dir) get independent counters in the shared seq file.
  signer.scopeSeqByPath = true;
  return { signer };
}

/**
 * Bridge-level signer resolution.
 *   1. ORCA_BRIDGE_STORE_SIGNER_SOCKET   — separate-uid daemon (unchanged)
 *   2. ORCA_BRIDGE_STORE_SIGNER=keychain — macOS Keychain (this module)
 *   3. ORCA_BRIDGE_STORE_SIGNER_KEY      — in-process key (tests only, unchanged)
 *   4. null → stores fail closed (unchanged)
 * The runtime, --doctor and scripts/migrate-store-signatures.mjs all resolve
 * through here so they never disagree about which key signs the stores.
 *
 * @returns {{ signer: object|null, mode: string, error?: string }}
 */
export function resolveBridgeStoreSigner(env = process.env, opts = {}) {
  if ((env.ORCA_BRIDGE_STORE_SIGNER_SOCKET || '').trim()) {
    return { signer: resolveStoreSigner(env, opts), mode: 'socket' };
  }
  const mode = (env.ORCA_BRIDGE_STORE_SIGNER || '').trim().toLowerCase();
  if (mode === KEYCHAIN_SIGNER_MODE) {
    const platform = opts.platform || process.platform;
    if (platform !== 'darwin') {
      return { signer: null, mode, error: 'ORCA_BRIDGE_STORE_SIGNER=keychain is macOS-only' };
    }
    const { signer, error } = createKeychainSigner({ env, ...(opts.keychain || {}) });
    return { signer, mode, ...(error ? { error } : {}) };
  }
  if (mode && mode !== KEYCHAIN_SIGNER_MODE) {
    return { signer: null, mode, error: `unknown ORCA_BRIDGE_STORE_SIGNER="${mode}" (supported: keychain)` };
  }
  const signer = resolveStoreSigner(env, opts);
  return { signer, mode: signer ? 'local-key' : 'none' };
}

export { keychainCoords };
