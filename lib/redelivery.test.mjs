import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRedeliveryStash, mailboxKey, hasMailboxDelivery } from './redelivery.mjs';

describe('redelivery stash', () => {
  it('keys only consuming await/check calls', () => {
    assert.equal(mailboxKey('await', 'c', { runId: 'r1' }), 'await|c|r1');
    assert.equal(mailboxKey('await', 'c', { runId: 'r1', peek: true }), null);
    assert.equal(mailboxKey('await', 'c', {}), null);
    assert.equal(mailboxKey('check', 'c', { runId: 'r1' }), 'check|c|r1|');
    assert.equal(mailboxKey('check', 'c', { all: true }), null);
    assert.equal(mailboxKey('dispatch', 'c', { runId: 'r1' }), null);
  });

  it('detects deliveries in await and raw check results', () => {
    assert.equal(hasMailboxDelivery({ count: 0, messages: [] }), false);
    assert.equal(hasMailboxDelivery({ count: 1, messages: [{ type: 'worker_done' }] }), true);
    assert.equal(hasMailboxDelivery({ envelope: { result: { messages: [{}] } } }), true);
    assert.equal(hasMailboxDelivery({ envelope: { result: { messages: [] } } }), false);
  });

  it('returns stashed results once, oldest first, per key', () => {
    const s = createRedeliveryStash();
    s.put('k', { n: 1 });
    s.put('k', { n: 2 });
    assert.deepEqual(s.take('other'), null);
    assert.deepEqual(s.take('k'), { n: 1 });
    assert.deepEqual(s.take('k'), { n: 2 });
    assert.equal(s.take('k'), null);
  });

  it('is bounded and expires', () => {
    let t = 0;
    const s = createRedeliveryStash({ maxEntries: 2, ttlMs: 10, now: () => t });
    s.put('a', 1); s.put('b', 2); s.put('c', 3);
    assert.equal(s.take('a'), null);
    t = 20;
    assert.equal(s.take('b'), null);
  });
});
