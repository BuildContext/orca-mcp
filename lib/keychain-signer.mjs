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
  createMemorySeqStore,
  generateSignerKeyHex,
  loadSeqFile,
  parseSignerKey,
  persistSeqFile,
  resolveStoreSigner,
} from './store-signer.mjs';

export const KEYCHAIN_SIGNER_MODE = 'keychain';
export const DEFAULT_KEYCHAIN_SERVICE = 'orca-mcp-store-signer';
const SECURITY_BIN = '/usr/bin/security';

export function defaultKeychainSeqPath(homedir = os.homedir()) {
  return path.join(homedir, 'Library', 'Application Support', 'orca-mcp', 'store-seq.json');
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
  };
}

/**
 * Read the HMAC key from the Keychain. Missing item → null (never throws).
 * @returns {Buffer|null}
 */
export function readKeychainKey({ service, account, exec = defaultExec }) {
  try {
    const out = exec(SECURITY_BIN, ['find-generic-password', '-s', service, '-a', account, '-w']);
    const raw = String(out || '').trim();
    return raw ? parseSignerKey(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Create the Keychain item if absent (or replace with force). Never returns
 * or logs the key. NOTE: `security add-generic-password -w <hex>` puts the key
 * on argv for the lifetime of that one short process (visible to same-uid
 * `ps`) — acceptable for this same-uid threat model; run it once by hand.
 *
 * @returns {{ ok: boolean, created: boolean, service: string, account: string, error?: string }}
 */
export function initKeychainKey({ service, account, exec = defaultExec, force = false }) {
  const existing = readKeychainKey({ service, account, exec });
  if (existing && !force) return { ok: true, created: false, service, account };
  try {
    const args = ['add-generic-password', '-s', service, '-a', account,
      '-l', 'orca-mcp store signer (HMAC key)'];
    if (force) args.push('-U');
    args.push('-w', generateSignerKeyHex());
    exec(SECURITY_BIN, args);
  } catch (e) {
    return { ok: false, created: false, service, account, error: String(e?.message || e).split('\n')[0] };
  }
  const check = readKeychainKey({ service, account, exec });
  return check
    ? { ok: true, created: true, service, account }
    : { ok: false, created: false, service, account, error: 'item not readable after create' };
}

/**
 * Seq store persisted to disk. Every op reloads the file and merges by max n
 * (so concurrent bridge processes converge), applies the op, and persists.
 */
export function createPersistentSeqStore(seqPath, fsImpl = fs) {
  function load() {
    const mem = createMemorySeqStore(loadSeqFile(seqPath, fsImpl));
    return mem;
  }
  function mergeAndPersist(mem) {
    const disk = loadSeqFile(seqPath, fsImpl);
    const snap = mem.snapshot();
    for (const [id, rec] of Object.entries(disk)) {
      const n = typeof rec === 'number' ? rec : Number(rec?.n) || 0;
      if (!snap[id] || snap[id].n < n) {
        snap[id] = { n, digest: typeof rec === 'object' && rec?.digest ? String(rec.digest) : null };
      }
    }
    persistSeqFile(seqPath, snap, fsImpl);
  }
  return {
    snapshot() { return load().snapshot(); },
    peek(storeId) { return load().peek(storeId); },
    bump(storeId, payload) {
      const mem = load();
      const out = mem.bump(storeId, payload);
      mergeAndPersist(mem);
      return out;
    },
    check(storeId, n, payload) {
      const mem = load();
      const out = mem.check(storeId, n, payload);
      if (out.ok && out.advanced) mergeAndPersist(mem);
      return out;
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
  seqPath = (env.ORCA_BRIDGE_STORE_SIGNER_SEQ || '').trim() || defaultKeychainSeqPath(),
} = {}) {
  const { service, account } = keychainCoords(env);
  const key = readKeychainKey({ service, account, exec });
  if (!key) {
    return {
      signer: null,
      error: `keychain item "${service}" (account ${account}) not found — run: orca-mcp --init-keychain`,
    };
  }
  const signer = createLocalHmacSigner(key, { seq: createPersistentSeqStore(seqPath, fsImpl) });
  signer.kind = 'keychain';
  return { signer };
}

/**
 * Bridge-level signer resolution.
 *   1. ORCA_BRIDGE_STORE_SIGNER_SOCKET   — separate-uid daemon (unchanged)
 *   2. ORCA_BRIDGE_STORE_SIGNER=keychain — macOS Keychain (this module)
 *   3. ORCA_BRIDGE_STORE_SIGNER_KEY      — in-process key (tests only, unchanged)
 *   4. null → stores fail closed (unchanged)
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
