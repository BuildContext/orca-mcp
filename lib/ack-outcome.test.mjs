import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ackFailed, ackOutcomeOf } from './ack-outcome.mjs';

describe('ack outcome (review 4, replay false success)', () => {
  it('a launch failure (ENOENT) with no ok field is a failed ack and keeps its message', () => {
    const fresh = { exitCode: null, spawnError: 'ENOENT', error: 'orca CLI not found (binary: /x/orca)' };
    assert.equal(ackFailed(fresh), true);
    assert.deepEqual(ackOutcomeOf(fresh), {
      ok: false,
      spawn_error: 'ENOENT',
      error: { message: 'orca CLI not found (binary: /x/orca)' },
    });
  });
  it('explicit ok wins; plain results are successes', () => {
    assert.equal(ackFailed({ ok: false }), true);
    assert.equal(ackFailed({ ok: true, error: 'ignored detail' }), false);
    assert.equal(ackFailed({ messages: [] }), false);
    assert.deepEqual(ackOutcomeOf({ ok: true, ack_dropped: 'd1' }), { ok: true, ack_dropped: 'd1' });
    assert.equal(ackOutcomeOf(null), undefined);
  });
});
