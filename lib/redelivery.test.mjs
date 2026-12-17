import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  createRedeliveryStash,
  mailboxKey,
  hasMailboxDelivery,
  normalizeTypes,
  createInflightConsumers,
  raceAbort,
  waitSettledWithin,
} from './redelivery.mjs';

const DEF = 'worker_done,escalation,question';
const scope = { sender: 'term_a', defaultTypes: DEF };

/** take = claim + retire (a delivered response). */
function take(s, key) {
  const c = s.claim(key);
  if (!c) return null;
  s.retire(key, c.id);
  return c.result;
}

function deadPid() {
  return Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString());
}

function privateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-redeliver-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

describe('redelivery keys', () => {
  it('keys only consuming await/check calls, by sender, run and effective types', () => {
    assert.equal(mailboxKey('await', 'c', { runId: 'r1' }, scope), `await|c|term_a|r1|${normalizeTypes(DEF)}`);
    assert.equal(mailboxKey('await', 'c', { runId: 'r1', peek: true }, scope), null);
    assert.equal(mailboxKey('await', 'c', {}, scope), null);
    assert.equal(mailboxKey('check', 'c', { runId: 'r1' }, scope), `check|c|term_a|r1|${normalizeTypes(DEF)}`);
    assert.equal(mailboxKey('check', 'c', { all: true }, scope), null);
    assert.equal(mailboxKey('dispatch', 'c', { runId: 'r1' }, scope), null);
  });

  it('omitting types and spelling the default list are the same mailbox', () => {
    assert.equal(mailboxKey('await', 'c', { runId: 'r' }, scope),
      mailboxKey('await', 'c', { runId: 'r', types: 'question, worker_done,escalation' }, scope));
    assert.equal(mailboxKey('check', 'c', { runId: 'r' }, scope),
      mailboxKey('check', 'c', { runId: 'r', types: DEF }, scope));
    // await treats empty types as the default; check sends no --types at all.
    assert.equal(mailboxKey('await', 'c', { runId: 'r', types: '' }, scope), mailboxKey('await', 'c', { runId: 'r' }, scope));
    assert.notEqual(mailboxKey('check', 'c', { runId: 'r', types: '' }, scope), mailboxKey('check', 'c', { runId: 'r' }, scope));
    assert.notEqual(mailboxKey('check', 'c', { runId: 'r', types: 'worker_done' }, scope),
      mailboxKey('check', 'c', { runId: 'r' }, scope));
  });

  it('a different resolved sender is a different mailbox', () => {
    assert.notEqual(mailboxKey('check', 'c', { runId: 'r' }, scope),
      mailboxKey('check', 'c', { runId: 'r' }, { ...scope, sender: 'term_b' }));
  });

  it('detects deliveries in await and raw check results', () => {
    assert.equal(hasMailboxDelivery({ count: 0, messages: [] }), false);
    assert.equal(hasMailboxDelivery({ count: 1, messages: [{ type: 'worker_done' }] }), true);
    assert.equal(hasMailboxDelivery({ envelope: { result: { messages: [{}] } } }), true);
    assert.equal(hasMailboxDelivery({ envelope: { result: { messages: [] } } }), false);
  });
});

describe('redelivery stash', () => {
  it('returns stashed results once, oldest first, per key', () => {
    const s = createRedeliveryStash();
    s.put('k', { n: 1 });
    s.put('k', { n: 2 });
    assert.equal(take(s, 'other'), null);
    assert.deepEqual(take(s, 'k'), { n: 1 });
    assert.equal(s.has('k'), true);
    assert.deepEqual(take(s, 'k'), { n: 2 });
    assert.equal(s.has('k'), false);
    assert.equal(take(s, 'k'), null);
  });

  it('a claimed batch stays stored until its write is confirmed; a failed write releases it', () => {
    const s = createRedeliveryStash();
    const id = s.putClaimed('k', { n: 1 });
    assert.equal(s.has('k'), false, 'claimed by a live write: not handed out twice');
    assert.equal(s.claim('k'), null);
    s.release('k', id); // the response write failed
    assert.equal(s.has('k'), true);
    const c = s.claim('k');
    assert.deepEqual(c.result, { n: 1 });
    s.retire('k', c.id); // delivered
    assert.equal(s.has('k'), false);
  });

  it('a claim held by a dead process or past its ttl is claimable again', () => {
    let t = 1_000;
    const dir = privateDir();
    const file = path.join(dir, 'stash.json');
    const s = createRedeliveryStash({ filePath: file, now: () => t, claimTtlMs: 100 });
    s.putClaimed('k', { n: 1 });
    // Another process's claim on disk whose pid is gone:
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.k.results[0].claim.pid = deadPid();
    fs.writeFileSync(file, JSON.stringify(state));
    assert.equal(s.has('k'), true);
    // Our own live claim expires only by ttl:
    const s2 = createRedeliveryStash({ now: () => t, claimTtlMs: 100 });
    s2.putClaimed('k', { n: 2 });
    assert.equal(s2.has('k'), false);
    t += 101;
    assert.equal(s2.has('k'), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is bounded by count, bytes and ttl, and persists pruning', () => {
    let t = 0;
    const evicted = [];
    const s = createRedeliveryStash({ maxEntries: 2, maxPerKey: 2, ttlMs: 100, now: () => t, onEvict: (k) => evicted.push(k) });
    s.put('a', 1); s.put('a', 2); s.put('a', 3);
    assert.deepEqual(take(s, 'a'), 2);
    s.put('b', 1); t += 1; s.put('c', 1);
    assert.equal(s.size(), 2);
    t += 1_000;
    assert.equal(s.has('c'), false);
    assert.equal(s.size(), 0);
    assert.ok(evicted.length >= 3);

    const dir = privateDir();
    const file = path.join(dir, 'stash.json');
    let t2 = 0;
    const f = createRedeliveryStash({ filePath: file, ttlMs: 100, now: () => t2, maxBytes: 600 });
    for (let i = 0; i < 10; i += 1) f.put(`k${i}`, { body: 'x'.repeat(100) });
    assert.ok(fs.statSync(file).size <= 600, 'byte budget enforced on disk');
    // Multi-byte text: the budget counts UTF-8 bytes, not JS characters.
    const g = createRedeliveryStash({ filePath: path.join(dir, 'utf8.json'), ttlMs: 100_000, now: () => 0, maxBytes: 600 });
    for (let i = 0; i < 4; i += 1) g.put(`u${i}`, { body: 'é'.repeat(100) });
    assert.ok(fs.statSync(path.join(dir, 'utf8.json')).size <= 600, 'UTF-8 byte budget enforced on disk');
    t2 += 1_000;
    f.has('k9'); // an ordinary poll after expiry
    assert.equal(fs.existsSync(file), false, 'expired batches are removed from disk, not just hidden');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('file-backed: survives a new stash instance (restart), 0600, keeps order', () => {
    const dir = privateDir();
    const file = path.join(dir, 'audit', 'mailbox-redelivery.json');
    const a = createRedeliveryStash({ filePath: file });
    a.put('k', { n: 1 });
    a.put('k', { n: 2 });
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const b = createRedeliveryStash({ filePath: file });
    assert.deepEqual(take(b, 'k'), { n: 1 });
    assert.deepEqual(take(createRedeliveryStash({ filePath: file }), 'k'), { n: 2 });
    assert.equal(fs.existsSync(file), false, 'empty stash leaves no file');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads stash files written by the previous format', () => {
    const dir = privateDir();
    const file = path.join(dir, 'stash.json');
    fs.writeFileSync(file, JSON.stringify({ k: { results: [{ n: 1 }], at: Date.now() } }), { mode: 0o600 });
    assert.deepEqual(take(createRedeliveryStash({ filePath: file }), 'k'), { n: 1 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a loose or unwritable directory degrades to memory without losing the batch', () => {
    if (process.platform === 'win32') return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-redeliver-loose-'));
    fs.chmodSync(dir, 0o777);
    const degraded = [];
    const s = createRedeliveryStash({ filePath: path.join(dir, 'stash.json'), onDegraded: (e) => degraded.push(e.message) });
    s.put('k', { n: 1 });
    assert.equal(fs.existsSync(path.join(dir, 'stash.json')), false, 'nothing written to a group/world-writable dir');
    assert.ok(degraded.some((m) => /writable/.test(m)));
    assert.deepEqual(take(s, 'k'), { n: 1 }, 'still delivered from memory');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports evictions', () => {
    const evicted = [];
    const s = createRedeliveryStash({ maxPerKey: 1, onEvict: (k) => evicted.push(k) });
    s.put('k', 1);
    s.put('k', 2);
    assert.deepEqual(evicted, ['k']);
  });
});

describe('cancelled consumers (live: a cancelled await held the next call for its window)', () => {
  it('raceAbort rejects at the abort while the work keeps running', async () => {
    const ac = new AbortController();
    let finished = false;
    const work = new Promise((r) => setTimeout(() => { finished = true; r('batch'); }, 80));
    const raced = raceAbort(work, ac.signal);
    ac.abort();
    await assert.rejects(raced, { name: 'AbortError' });
    assert.equal(finished, false);
    assert.equal(await work, 'batch');
    assert.equal(await raceAbort(Promise.resolve(1), undefined), 1);
    await assert.rejects(raceAbort(Promise.resolve(1), AbortSignal.abort()), { name: 'AbortError' });
  });

  it('waitSettledWithin: settled, timeout, abort', async () => {
    assert.equal(await waitSettledWithin(Promise.reject(new Error('x')), 1000), 'settled');
    assert.equal(await waitSettledWithin(new Promise(() => {}), 20), 'timeout');
    const ac = new AbortController();
    const p = waitSettledWithin(new Promise(() => {}), 10_000, ac.signal);
    ac.abort();
    await assert.rejects(p, { name: 'AbortError' });
  });

  it('createInflightConsumers tracks until settle, newest entry wins', async () => {
    const inflight = createInflightConsumers();
    let release;
    const work = new Promise((r) => { release = r; });
    inflight.track('k', work);
    assert.ok(inflight.get('k'));
    assert.equal(inflight.size, 1);
    release('done');
    await inflight.settledAll();
    await new Promise((r) => setImmediate(r));
    assert.equal(inflight.get('k'), null);
    inflight.track('k', Promise.reject(new Error('boom')));
    await inflight.settledAll();
    await new Promise((r) => setImmediate(r));
    assert.equal(inflight.size, 0, 'a failed call is dropped too');
  });

  it('review 4 B3: shutdown waits for every started consumer, not the newest per mailbox', async () => {
    const inflight = createInflightConsumers();
    let releaseOld;
    let releaseNew;
    const older = inflight.start('k', new Promise((r) => { releaseOld = r; }));
    const newer = inflight.start('k', new Promise((r) => { releaseNew = r; }));
    const notCancelled = inflight.start('k', Promise.resolve());
    older.detach();
    newer.detach();
    assert.equal(inflight.detachedCount, 2);
    await notCancelled.settled;
    releaseNew();
    let drained = false;
    const drain = inflight.settledAll().then(() => { drained = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(drained, false, 'the older cancelled poll is still running');
    let joined = false;
    inflight.joinable('k').then(() => { joined = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(joined, false, 'a join waits for the older poll too');
    releaseOld();
    await drain;
    assert.equal(inflight.size, 0);
    assert.equal(inflight.detachedCount, 0);
  });
});
