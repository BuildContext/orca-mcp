import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createIsolatedLauncher } from './isolated-launch.mjs';
import {
  advanceLifecycle,
  launchView,
  awaitLivenessFromViews,
  isLiveLifecycleRow,
  briefAckInstruction,
  parseBriefAck,
  briefAckMatches,
} from './launch-lifecycle.mjs';

const G = 'a'.repeat(32);
const G2 = 'c'.repeat(32);
const L = 'b'.repeat(32);
const sha = (s) => createHash('sha256').update(s).digest('hex');

/**
 * A minimal stand-in for the root helper's `seed` (the real one is tested in
 * deploy/linux/test_orca_seed.py): decides each request with the §4 table.
 */
function fakeHelper(root, { decide = null } = {}) {
  const stage = path.join(root, 'cap-stage');
  return async () => {
    const cur = JSON.parse(fs.readFileSync(path.join(root, 'state', 'current.json'), 'utf8'));
    for (const name of fs.readdirSync(stage)) {
      if (!name.endsWith('.req')) continue;
      const raw = fs.readFileSync(path.join(stage, name));
      const req = JSON.parse(raw);
      const digest = sha(raw);
      const lfile = path.join(root, 'state', `g-${cur.gen}`, 'launch', `${req.launchId}.json`);
      let st = fs.existsSync(lfile) ? JSON.parse(fs.readFileSync(lfile, 'utf8')) : null;
      let outcome;
      if (req.gen !== cur.gen) outcome = 'expired';
      else if (decide) outcome = decide(req, st);
      else if (req.kind === 'install') outcome = st ? (st.state === 'committed' ? 'conflict' : st.state) : 'committed';
      else if (req.kind === 'revoke') outcome = 'revoked';
      else outcome = st && st.state === 'committed' ? 'committed' : 'cancelled';
      if (req.gen === cur.gen && ['committed', 'revoked', 'cancelled', 'failed'].includes(outcome)) {
        const was = Boolean(st?.wasCommitted) || st?.state === 'committed' || outcome === 'committed';
        if (!(req.kind === 'cancel' && st?.state === 'committed')) {
          st = {
            v: 3, gen: cur.gen, launchId: req.launchId, state: outcome, wasCommitted: was,
            ownsDispatch: was, dispatchId: req.dispatchId || st?.dispatchId || 'ctx_1',
            taskId: req.taskId || st?.taskId || 'task_1', tokenDigest: 'd'.repeat(64), requests: {},
          };
          fs.mkdirSync(path.dirname(lfile), { recursive: true });
          fs.writeFileSync(lfile, JSON.stringify(st));
        }
        if (outcome === 'committed') fs.writeFileSync(path.join(root, 'worker-caps', `${req.launchId}.json`), '{}');
        if (outcome === 'revoked') fs.rmSync(path.join(root, 'worker-caps', `${req.launchId}.json`), { force: true });
      }
      fs.writeFileSync(path.join(root, 'receipts', `${req.requestId}.json`), JSON.stringify({
        requestId: req.requestId, digest, launchId: req.launchId, outcome,
        launchState: st?.state ?? null, wasCommitted: Boolean(st?.wasCommitted), cleanup: 'complete',
      }));
      fs.unlinkSync(path.join(stage, name));
    }
  };
}

function setup(gen = G) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-launch-'));
  for (const d of ['state', 'receipts', 'worker-caps', 'cap-stage']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'current.json'), JSON.stringify({ protocol: 3, gen, bootId: 'boot' }));
  return root;
}

const installArgs = {
  gen: G, launchId: L, dispatchId: 'ctx_1', taskId: 'task_1', capability: 'v3.payload.sig', terminalHandle: 'term_1',
};

describe('isolated launcher (bridge side of protocol 3)', () => {
  let root;
  beforeEach(() => { root = setup(); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('a reset /run layout is recreated by seed and the request is published again', async () => {
    fs.rmSync(root, { recursive: true, force: true });
    const helper = fakeHelper(root);
    let seeds = 0;
    const runSeed = async () => {
      seeds += 1;
      if (!fs.existsSync(path.join(root, 'cap-stage'))) {
        // The real helper recreates the layout and a new generation.
        for (const d of ['state', 'receipts', 'worker-caps', 'cap-stage']) fs.mkdirSync(path.join(root, d), { recursive: true });
        fs.writeFileSync(path.join(root, 'state', 'current.json'), JSON.stringify({ protocol: 3, gen: G2, bootId: 'boot' }));
        return;
      }
      await helper();
    };
    const l = createIsolatedLauncher({ root, runSeed, sleep: async () => {} });
    const r = await l.revoke({ gen: G, launchId: L });
    assert.ok(seeds >= 2);
    assert.equal(r.outcome, 'expired');
  });

  it('install commits only on a committed receipt for this request', async () => {
    const l = createIsolatedLauncher({ root, runSeed: fakeHelper(root), sleep: async () => {} });
    const r = await l.install(installArgs);
    assert.equal(r.ok, true);
    assert.equal(r.outcome, 'committed');
    assert.equal(l.admitted(G, L).ok, true);
  });

  it('a failing seed run is not a decision: no receipt by the deadline is unknown', async () => {
    let t = 0;
    const l = createIsolatedLauncher({
      root,
      runSeed: async () => { throw Object.assign(new Error('sudo: a password is required'), { code: 1 }); },
      sleep: async () => { t += 1000; },
      now: () => t,
      pollMs: 1000,
    });
    const r = await l.install({ ...installArgs, deadlineMs: 3000 });
    assert.equal(r.ok, false);
    assert.equal(r.outcome, 'unknown');
    assert.ok(r.seedErrors.length >= 3);
  });

  it('a failed install is reported, never treated as committed', async () => {
    const l = createIsolatedLauncher({ root, runSeed: fakeHelper(root, { decide: () => 'failed' }), sleep: async () => {} });
    const r = await l.install(installArgs);
    assert.equal(r.ok, false);
    assert.equal(r.outcome, 'failed');
    assert.equal(l.admitted(G, L).ok, false);
  });

  it('revoke after commit reports possibly_started; before install it leaves a tombstone and not_started', async () => {
    const l = createIsolatedLauncher({ root, runSeed: fakeHelper(root), sleep: async () => {} });
    const pre = await l.revoke({ gen: G, launchId: L });
    assert.equal(pre.ok, true);
    assert.equal(pre.launch_outcome, 'not_started');
    // The tombstone makes a late install a no-op.
    const late = await l.install(installArgs);
    assert.equal(late.ok, false);
    assert.equal(late.outcome, 'revoked');

    const L2 = 'd'.repeat(32);
    await l.install({ ...installArgs, launchId: L2, dispatchId: 'ctx_2' });
    const post = await l.revoke({ gen: G, launchId: L2, sawCommitted: true });
    assert.equal(post.ok, true);
    assert.equal(post.launch_outcome, 'possibly_started');
    assert.equal(l.admitted(G, L2).ok, false);
  });

  it('an invalid launch record after revoke never certifies not_started from the receipt', async () => {
    const helper = fakeHelper(root);
    const corrupt = async () => {
      await helper();
      // The record is present but contradictory (published without a commit).
      const lfile = path.join(root, 'state', `g-${G}`, 'launch', `${L}.json`);
      const st = JSON.parse(fs.readFileSync(lfile, 'utf8'));
      fs.writeFileSync(lfile, JSON.stringify({ ...st, published: true, wasCommitted: false }));
    };
    const l = createIsolatedLauncher({ root, runSeed: corrupt, sleep: async () => {} });
    const res = await l.revoke({ gen: G, launchId: L });
    assert.equal(res.ok, true);
    assert.notEqual(res.launch_outcome, 'not_started');
  });

  it('a request pinned to a rotated generation is expired and counts as revoked', async () => {
    const l = createIsolatedLauncher({ root, runSeed: fakeHelper(root), sleep: async () => {} });
    fs.writeFileSync(path.join(root, 'state', 'current.json'), JSON.stringify({ protocol: 3, gen: G2, bootId: 'boot' }));
    const r = await l.revoke({ gen: G, launchId: L, sawCommitted: true });
    assert.equal(r.ok, true);
    assert.equal(r.outcome, 'expired');
    assert.equal(r.launch_outcome, 'possibly_started');
  });

  it('invalid identities are refused before any request is written', async () => {
    const l = createIsolatedLauncher({ root, runSeed: fakeHelper(root), sleep: async () => {} });
    assert.equal((await l.install({ ...installArgs, launchId: 'nope' })).outcome, 'invalid');
    assert.equal((await l.revoke({ gen: 'x', launchId: L })).ok, false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'cap-stage')), []);
  });

  it('view() combines the row lifecycle with live helper state', async () => {
    const l = createIsolatedLauncher({ root, runSeed: fakeHelper(root), sleep: async () => {} });
    const row = { dispatchId: 'ctx_1', launchId: L, launchGen: G, lifecycle: 'provisioning' };
    assert.equal(l.view(row).view, 'installing');
    await l.install(installArgs);
    assert.equal(l.view(row).view, 'possibly_started');
    assert.equal(l.view({ ...row, lifecycle: 'running' }).view, 'running');
    await l.revoke({ gen: G, launchId: L });
    assert.deepEqual(l.view({ ...row, lifecycle: 'running' }), { view: 'release_pending', persist: 'release_pending' });
    assert.equal(l.view({ dispatchId: 'old' }).view, 'legacy');
  });

  it('view() treats a present but invalid launch record as state_unknown', () => {
    const l = createIsolatedLauncher({ root, runSeed: fakeHelper(root), sleep: async () => {} });
    const file = path.join(root, 'state', `g-${G}`, 'launch', `${L}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = { dispatchId: 'ctx_1', launchId: L, launchGen: G, lifecycle: 'provisioning' };
    fs.writeFileSync(file, JSON.stringify({ v: 3, gen: G, launchId: 'f'.repeat(32), state: 'revoked', wasCommitted: false, ownsDispatch: false, requests: {} }));
    assert.equal(l.view(row).view, 'state_unknown', 'identity mismatch');
    fs.writeFileSync(file, JSON.stringify({ v: 3, gen: G, launchId: L, state: 'paused', wasCommitted: false, ownsDispatch: false, requests: {} }));
    assert.equal(l.view(row).view, 'state_unknown', 'unknown state');
  });
});

describe('launch lifecycle and view (design §5)', () => {
  it('lifecycle moves only forward', () => {
    assert.equal(advanceLifecycle(null, 'provisioning'), 'provisioning');
    assert.equal(advanceLifecycle('provisioning', 'running'), 'running');
    assert.equal(advanceLifecycle('running', 'provisioning'), 'running');
    assert.equal(advanceLifecycle('released', 'running'), 'released');
    assert.equal(advanceLifecycle('failed', 'release_pending'), 'release_pending');
    assert.equal(advanceLifecycle('running', 'bogus'), 'running');
  });

  const row = (lifecycle, extra = {}) => ({ dispatchId: 'd', launchId: L, launchGen: G, lifecycle, ...extra });
  const h = (state, currentGen = G) => ({ currentGen, state });

  it('none is never revocation: provisioning + none stays installing, no write', () => {
    assert.deepEqual(launchView(row('provisioning'), h('none')), { view: 'installing', persist: null });
  });

  it('a commit alone does not prove delivery: provisioning + committed is possibly_started, not running', () => {
    assert.deepEqual(launchView(row('provisioning'), h('committed')), { view: 'possibly_started', persist: null });
    assert.equal(launchView(row('running'), h('committed')).view, 'running');
  });

  it('failed with a live commit or an unprocessed revoke is cleanup_unconfirmed', () => {
    assert.equal(launchView(row('failed'), h('committed')).view, 'cleanup_unconfirmed');
    assert.equal(launchView(row('failed'), h('none')).view, 'cleanup_unconfirmed');
    assert.equal(launchView(row('release_pending'), h('none')).view, 'cleanup_unconfirmed');
    assert.equal(launchView(row('released'), h('committed')).view, 'cleanup_unconfirmed');
  });

  it('terminal helper decisions or a rotated generation persist release_pending for live rows only', () => {
    assert.deepEqual(launchView(row('running'), h('revoked')), { view: 'release_pending', persist: 'release_pending' });
    assert.deepEqual(launchView(row('provisioning'), h('cancelled')), { view: 'release_pending', persist: 'release_pending' });
    assert.deepEqual(launchView(row('running'), h(null, G2)), { view: 'release_pending', persist: 'release_pending' });
    assert.deepEqual(launchView(row('release_pending'), h('revoked')), { view: 'release_pending', persist: null });
    assert.deepEqual(launchView(row('released'), h('revoked')), { view: 'dead', persist: null });
    assert.deepEqual(launchView(row('failed'), h('revoked')), { view: 'dead', persist: null });
    assert.deepEqual(launchView(row('failed', { stop: { closed: false } }), h('revoked')), { view: 'release_pending', persist: null });
  });

  it('unreadable state is state_unknown', () => {
    assert.equal(launchView(row('running'), h(null)).view, 'state_unknown');
    assert.equal(launchView(row('running'), null).view, 'state_unknown');
    assert.equal(launchView(row('running'), { currentGen: null, state: null }).view, 'state_unknown');
  });

  it('await liveness: no_live_worker only when every row is dead', () => {
    assert.equal(awaitLivenessFromViews(['running', 'dead']), null);
    assert.equal(awaitLivenessFromViews(['legacy']), null);
    assert.equal(awaitLivenessFromViews(['dead', 'dead']), 'no_live_worker');
    assert.equal(awaitLivenessFromViews(['dead', 'installing']), 'installing');
    assert.equal(awaitLivenessFromViews(['possibly_started', 'cleanup_unconfirmed']), 'cleanup_unconfirmed');
    assert.equal(awaitLivenessFromViews(['installing', 'release_pending']), 'release_pending');
  });

  it('non-isolated rows keep today\'s liveness unless their lifecycle says otherwise', () => {
    assert.equal(isLiveLifecycleRow({ status: 'running' }), true);
    assert.equal(isLiveLifecycleRow({ lifecycle: 'released' }), false);
  });
});

describe('brief nonce (design §5 step 8)', () => {
  const nonce = '0123456789abcdef0123456789abcdef';

  it('the instruction names the dispatch and the exact ack body', () => {
    const line = briefAckInstruction(nonce, 'ctx_1');
    assert.match(line, /--type heartbeat --dispatch-id ctx_1 /);
    assert.match(line, /--body 'brief-ack 0123456789abcdef0123456789abcdef'/);
    assert.throws(() => briefAckInstruction('short', 'ctx_1'), /nonce/);
    assert.throws(() => briefAckInstruction(nonce, 'ctx 1; rm -rf'), /dispatch id/);
  });

  it('only an exact ack whose nonce hashes to the stored digest matches', () => {
    const digest = sha(nonce);
    assert.equal(parseBriefAck(`brief-ack ${nonce}`), nonce);
    assert.equal(briefAckMatches(`brief-ack ${nonce}`, digest, sha), true);
    assert.equal(briefAckMatches(` brief-ack ${nonce}\n`, digest, sha), false);
    assert.equal(briefAckMatches(`brief-ack ${nonce}\n`, digest, sha), false);
    assert.equal(briefAckMatches(`brief-ack ${'f'.repeat(32)}`, digest, sha), false);
    assert.equal(briefAckMatches(`heartbeat from ctx_1`, digest, sha), false);
    assert.equal(briefAckMatches(`brief-ack ${nonce} extra`, digest, sha), false);
    assert.equal(briefAckMatches(`brief-ack ${nonce}`, undefined, sha), false);
  });
});
