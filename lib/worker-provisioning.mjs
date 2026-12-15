/**
 * Review 5 (B1, B2): the inventory a release consults before it purges the
 * shared worker credentials.
 *
 * A dispatch installs its worker capability before it can record ownership
 * (the TUI wait sits in between). Without a record of that window another
 * bridge's release could see no live sibling and run the global purge. So a
 * dispatch writes a provisioning marker under the credential lock before it
 * mints, and removes it once the durable ownership row exists; a release
 * inspects markers, the store and the local registry, and purges, under the
 * same lock. A marker whose process is provably gone (dead pid, earlier boot)
 * is ignored, so a crashed dispatch cannot pin the credentials forever.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentBootId, holderIsDead, withFileLock } from './file-lock.mjs';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Rows of the dispatch-ownership store, in either form hydration accepts.
 * @returns {object[]|null} null when the payload is not a known form
 */
export function ownershipRowsFromPayload(raw) {
  if (Array.isArray(raw?.bindings)) return raw.bindings;
  if (Array.isArray(raw)) return raw;
  return null;
}

/**
 * @param {{ dir: string, fsImpl?: typeof fs, env?: { host?: string, bootId?: string|null, alive?: (pid:number)=>boolean } }} opts
 */
export function createProvisioningLedger({ dir, fsImpl = fs, env = {} }) {
  const fileFor = (id) => {
    const s = String(id || '');
    if (!SAFE_ID.test(s)) throw new Error('provisioning ledger: invalid dispatch id');
    return path.join(dir, `${s}.json`);
  };
  return {
    /** Record that `dispatchId` is being provisioned by this process. */
    begin(dispatchId) {
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dest = fileFor(dispatchId);
      const tmp = `${dest}.tmp.${process.pid}`;
      fsImpl.writeFileSync(tmp, JSON.stringify({
        dispatchId: String(dispatchId),
        pid: process.pid,
        host: os.hostname(),
        bootId: currentBootId(),
        at: new Date().toISOString(),
      }), { mode: 0o600 });
      fsImpl.renameSync(tmp, dest);
    },
    /** The durable ownership row now covers it. */
    end(dispatchId) {
      try {
        fsImpl.unlinkSync(fileFor(dispatchId));
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e;
      }
    },
    /**
     * Dispatches still being provisioned, other than `excludeId`.
     * @returns {{ known: boolean, ids: string[] }}
     */
    live(excludeId) {
      let names;
      try {
        names = fsImpl.readdirSync(dir);
      } catch (e) {
        if (e?.code === 'ENOENT') return { known: true, ids: [] };
        return { known: false, ids: [] };
      }
      const ids = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        let rec;
        try {
          rec = JSON.parse(fsImpl.readFileSync(path.join(dir, name), 'utf8'));
        } catch (e) {
          if (e?.code === 'ENOENT') continue; // ended meanwhile
          return { known: false, ids: [] };
        }
        if (!rec || typeof rec.dispatchId !== 'string') return { known: false, ids: [] };
        if (rec.dispatchId === String(excludeId || '')) continue;
        // holderIsDead wants a lock-holder shape; a marker has no token.
        if (holderIsDead({ ...rec, token: 'marker' }, env)) continue;
        ids.push(rec.dispatchId);
      }
      return { known: true, ids: ids.sort() };
    },
  };
}

/** Serialize provisioning and last-worker cleanup across bridge processes. */
export function withCredentialLock(lockPath, fn, { timeoutMs = 60_000, fsImpl = fs } = {}) {
  return withFileLock(lockPath, fn, { timeoutMs, fsImpl });
}
