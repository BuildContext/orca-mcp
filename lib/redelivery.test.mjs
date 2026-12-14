import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRedeliveryStash, mailboxKey, hasMailboxDelivery } from './redelivery.mjs';

describe('redelivery stash', () => {
  it('keys only consuming await/check calls', () => {
    assert.equal(mailboxKey('await', 'c', { runId: 'r1' }), 'await|c|r1|*default*');
    assert.equal(mailboxKey('await', 'c', { runId: 'r1', peek: true }), null);
    assert.equal(mailboxKey('await', 'c', {}), null);
    assert.equal(mailboxKey('check', 'c', { runId: 'r1' }), 'check|c|r1||*default*');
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

  it('a different type filter or terminal is a different mailbox', () => {
    const k = (a) => mailboxKey('check', 'c', { runId: 'r1', ...a });
    assert.notEqual(k({ types: 'worker_done' }), k({ types: 'question' }));
    assert.equal(k({ types: 'question,worker_done' }), k({ types: 'worker_done, question' }));
    assert.notEqual(k({ terminal: 't1' }), k({ terminal: 't2' }));
    assert.notEqual(mailboxKey('await', 'c', { runId: 'r1', types: 'question' }),
      mailboxKey('await', 'c', { runId: 'r1', types: 'worker_done' }));
  });

  it('file-backed: survives a new stash instance (restart) and keeps order', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-redeliver-'));
    const file = path.join(dir, 'stash.json');
    const a = createRedeliveryStash({ filePath: file });
    a.put('k', { n: 1 });
    a.put('k', { n: 2 });
    const b = createRedeliveryStash({ filePath: file });
    assert.equal(b.has('k'), true);
    assert.deepEqual(b.take('k'), { n: 1 });
    b.unshift('k', { n: 1 });
    assert.deepEqual(a.take('k'), { n: 1 });
    assert.deepEqual(a.take('k'), { n: 2 });
    assert.equal(fs.existsSync(file), false, 'empty stash leaves no file');
    a.put('k', { n: 3 });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports evictions', () => {
    const evicted = [];
    const s = createRedeliveryStash({ maxPerKey: 1, onEvict: (k) => evicted.push(k) });
    s.put('k', 1); s.put('k', 2);
    assert.deepEqual(evicted, ['k']);
    assert.equal(s.take('k'), 2);
  });
});
