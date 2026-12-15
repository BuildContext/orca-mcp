import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProvisioningLedger, ownershipRowsFromPayload } from './worker-provisioning.mjs';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orca-prov-'));
}

describe('review 5 B1: provisioning ledger', () => {
  it('a worker being provisioned is live until its ownership is recorded', () => {
    const dir = tmpdir();
    try {
      const ledger = createProvisioningLedger({ dir });
      assert.deepEqual(ledger.live('disp_a'), { known: true, ids: [] });
      ledger.begin('disp_b');
      assert.deepEqual(ledger.live('disp_a'), { known: true, ids: ['disp_b'] });
      assert.deepEqual(ledger.live('disp_b'), { known: true, ids: [] }, 'the released dispatch itself is excluded');
      ledger.end('disp_b');
      assert.deepEqual(ledger.live('disp_a'), { known: true, ids: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a marker left by a dead process does not keep credentials forever', () => {
    const dir = tmpdir();
    try {
      const ledger = createProvisioningLedger({ dir, env: { alive: () => false } });
      ledger.begin('disp_b');
      assert.deepEqual(ledger.live('disp_a'), { known: true, ids: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unreadable marker or directory makes the view unknown, not empty', () => {
    const dir = tmpdir();
    try {
      fs.writeFileSync(path.join(dir, 'disp_x.json'), '{not json');
      assert.equal(createProvisioningLedger({ dir }).live('disp_a').known, false);
      const denied = createProvisioningLedger({
        dir,
        fsImpl: { ...fs, readdirSync: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } },
      });
      assert.equal(denied.live('disp_a').known, false);
      const missing = createProvisioningLedger({ dir: path.join(dir, 'nope') });
      assert.deepEqual(missing.live('disp_a'), { known: true, ids: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('review 5 B2: one decoder for the ownership store', () => {
  it('reads the {bindings} form and the bare-list form; anything else is unknown', () => {
    assert.deepEqual(ownershipRowsFromPayload({ bindings: [{ dispatchId: 'a' }] }), [{ dispatchId: 'a' }]);
    assert.deepEqual(ownershipRowsFromPayload([{ dispatchId: 'b' }]), [{ dispatchId: 'b' }]);
    assert.equal(ownershipRowsFromPayload({ rows: [] }), null);
    assert.equal(ownershipRowsFromPayload(null), null);
  });
});
