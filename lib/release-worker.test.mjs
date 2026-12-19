import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  preflightReleaseOwnership,
  releaseOwnershipDenial,
  executeReleaseWorker,
  workerReleaseTookEffect,
  checkDispatchHandlePair,
  dispatchIdForHandle,
  shouldPurgeWorkerCreds,
} from './release-worker.mjs';
import { releaseRefusesCoordinator } from './orch-isolation.mjs';

const OWN_D = 'disp_own';
const FOREIGN_D = 'disp_foreign';
const OWN_H = 'term_own_aaaaaaaa';
const FOREIGN_H = 'term_foreign_bbbbbbbb';
const SENDER = 'term_sender_cccccccc';

function ownershipDeps() {
  return {
    senderCaches: new Map([['alice', { handle: SENDER, at: 1 }]]),
    clientOwnership: new Map([
      [
        'alice',
        {
          dispatches: new Set([OWN_D]),
          workerHandles: new Set([OWN_H]),
          boundSender: SENDER,
        },
      ],
      [
        'bob',
        {
          dispatches: new Set([FOREIGN_D]),
          workerHandles: new Set([FOREIGN_H]),
        },
      ],
    ]),
    dispatchRegistry: {
      list() {
        return [
          { dispatchId: OWN_D, clientKey: 'alice', terminalHandle: OWN_H },
          { dispatchId: FOREIGN_D, clientKey: 'bob', terminalHandle: FOREIGN_H },
        ];
      },
      upsert() {},
    },
    coordinatorHandles: new Set([SENDER]),
  };
}

function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] != null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function envOk(described) {
  return described && described.ok === true && described.envelope;
}

describe('preflightReleaseOwnership', () => {
  it('denies foreign dispatch before any effect', () => {
    const pre = preflightReleaseOwnership(
      { dispatchId: FOREIGN_D, handle: null },
      'alice',
      ownershipDeps(),
    );
    assert.equal(pre.ok, false);
    assert.equal(pre.kind, 'dispatch');
    const denial = releaseOwnershipDenial(pre);
    assert.equal(denial.ok, false);
    assert.equal(denial.code, 'handle_not_owned');
    assert.equal(denial.ownership_kind, 'dispatch');
  });

  it('allows owned dispatch + handle', () => {
    const pre = preflightReleaseOwnership(
      { dispatchId: OWN_D, handle: OWN_H },
      'alice',
      ownershipDeps(),
    );
    assert.equal(pre.ok, true);
  });

  it('denies foreign handle even with owned dispatch', () => {
    const pre = preflightReleaseOwnership(
      { dispatchId: OWN_D, handle: FOREIGN_H },
      'alice',
      ownershipDeps(),
    );
    assert.equal(pre.ok, false);
    assert.equal(pre.kind, 'handle');
  });
});

describe('executeReleaseWorker effect ordering (NAS-248 F1 / NAS-202)', () => {
  it('foreign dispatchId never reaches worker-release or close', async () => {
    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: FOREIGN_D },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          calls.push([...argv]);
          return {
            ok: true,
            envelope: { ok: true, result: { released: true } },
          };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {
          throw new Error('upsert must not run on deny');
        },
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'ownership_denied');
    assert.equal(result.code, 'handle_not_owned');
    assert.equal(result.dispatch_id, FOREIGN_D);
    assert.deepEqual(calls, [], 'no runJson effects before/without gate');
  });

  it('foreign handleHint never reaches close', async () => {
    const calls = [];
    const result = await executeReleaseWorker(
      { terminal_handle: FOREIGN_H },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          calls.push([...argv]);
          return { ok: true, envelope: { ok: true, result: {} } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'ownership_denied');
    assert.equal(result.terminal_handle, FOREIGN_H);
    assert.deepEqual(calls, []);
  });

  it('owned dispatch may call worker-release after gate', async () => {
    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          calls.push(argv.join(' '));
          if (argv[1] === 'worker-release') {
            return {
              ok: true,
              envelope: { ok: true, result: { released: true } },
            };
          }
          return { ok: false, envelope: { ok: false } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {},
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'worker-release');
    assert.ok(calls[0].includes('worker-release'));
    assert.ok(calls[0].includes(OWN_D));
    assert.equal(calls.length, 1, 'no lookup/close when worker-release succeeds');
  });

  it('live Orca 1.4.308: worker-release "retained / no_owned_resource" still closes the worker tab', async () => {
    // Verbatim result Orca 1.4.308 returned for an inject-path dispatch.
    const retained = { dispatchId: OWN_D, state: 'retained', reason: 'no_owned_resource', processAction: 'none' };
    const calls = [];
    const upserts = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          calls.push(argv.join(' '));
          if (argv[1] === 'worker-release') return { ok: true, envelope: { ok: true, result: retained } };
          if (argv[0] === 'terminal' && argv[1] === 'close') {
            return { ok: true, envelope: { ok: true, result: { closed: true } } };
          }
          return { ok: false, envelope: { ok: false } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: (id, row) => upserts.push({ id, ...row }),
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'terminal-close');
    assert.deepEqual(calls, [
      `orchestration worker-release --dispatch ${OWN_D} --json`,
      `terminal close --terminal ${OWN_H} --json`,
    ]);
    assert.match(result.note, /retained/);
    assert.deepEqual(result.worker_release.result, retained);
    assert.equal(upserts.at(-1).status, 'released');
  });

  it('a retained worker-release never closes a foreign or coordinator handle', async () => {
    const retained = { state: 'retained', reason: 'no_owned_resource', processAction: 'none' };
    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: SENDER },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          calls.push(argv.join(' '));
          if (argv[1] === 'worker-release') return { ok: true, envelope: { ok: true, result: retained } };
          return { ok: true, envelope: { ok: true, result: {} } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {},
      },
    );
    assert.equal(result.ok, false);
    assert.equal(calls.some((c) => c.startsWith('terminal close')), false);
  });

  it('workerReleaseTookEffect', () => {
    assert.equal(workerReleaseTookEffect({ state: 'retained', reason: 'no_owned_resource', processAction: 'none' }), false);
    assert.equal(workerReleaseTookEffect({ reason: 'no_owned_resource' }), false);
    assert.equal(workerReleaseTookEffect({ processAction: 'none' }), false);
    assert.equal(workerReleaseTookEffect({ state: 'released', processAction: 'terminated' }), true);
    assert.equal(workerReleaseTookEffect({ released: true }), true);
    assert.equal(workerReleaseTookEffect(null), true);
  });

  it('owned handle close-fallback after worker-release miss still works', async () => {
    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          calls.push(argv.join(' '));
          if (argv[1] === 'worker-release') {
            return {
              ok: false,
              envelope: {
                ok: false,
                error: { code: 'dispatch_not_found' },
              },
            };
          }
          if (argv[0] === 'terminal' && argv[1] === 'close') {
            return { ok: true, envelope: { ok: true, result: { closed: true } } };
          }
          return { ok: false, envelope: { ok: false } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {},
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'terminal-close');
    assert.ok(calls.some((c) => c.includes('worker-release')));
    assert.ok(calls.some((c) => c.includes('terminal close')));
    assert.ok(
      calls.some((c) => c.includes('terminal close') && !c.includes('--tab')),
      'bridge release close must not pass --tab',
    );
  });

  it('NAS-261: tab_not_found on close is already_gone success; purge still runs', async () => {
    const purges = [];
    const closeArgv = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          if (argv[1] === 'worker-release') {
            return { ok: false, envelope: { ok: false, error: { code: 'dispatch_not_found' } } };
          }
          if (argv[0] === 'terminal' && argv[1] === 'close') {
            closeArgv.push(argv.slice());
            return {
              ok: false,
              envelope: { ok: false, error: { code: 'tab_not_found', message: 'tab_not_found' } },
            };
          }
          return { ok: false, envelope: { ok: false } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {},
        purgeWorkerCreds: async (opts = {}) => {
          purges.push(opts);
          return { ok: true, cap: { ok: true } };
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'terminal-close');
    assert.equal(result.already_gone, true);
    assert.equal(result.close_code, 'tab_not_found');
    assert.equal(purges.length, 1);
    assert.ok(!closeArgv[0].includes('--tab'));
  });

  it('NAS-261: workspace_session_unavailable is already gone', async () => {
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) =>
          argv[1] === 'worker-release'
            ? { ok: false, envelope: { ok: false, error: { code: 'dispatch_not_found' } } }
            : {
                ok: false,
                envelope: { ok: false, error: { code: 'workspace_session_unavailable' } },
              },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {},
        purgeWorkerCreds: async () => ({ ok: true }),
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.already_gone, true);
    assert.equal(result.close_code, 'workspace_session_unavailable');
  });

  it('purges only after close when no other isolated dispatch is running', async () => {
    const calls = [];
    const purges = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: ownershipDeps(),
        runJson: async (argv) => {
          calls.push(argv.join(' '));
          if (argv[1] === 'worker-release') {
            return { ok: false, envelope: { ok: false, error: { code: 'dispatch_not_found' } } };
          }
          return { ok: true, envelope: { ok: true, result: { closed: true } } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {},
        purgeWorkerCreds: async (opts = {}) => {
          purges.push(opts);
          return { ok: true, cap: { ok: true, dispatchId: opts.dispatchId } };
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.credential_purge.cap.ok, true);
    assert.equal(result.credential_purge.cap.dispatchId, OWN_D);
    assert.equal(purges.length, 1);
    assert.ok(calls.some((call) => call.includes('terminal close')));
  });

  it('never asks for the host-wide credential purge, even with a running isolated sibling', async () => {
    const deps = ownershipDeps();
    deps.dispatchRegistry.list = () => [
      { dispatchId: OWN_D, clientKey: 'alice', terminalHandle: OWN_H },
      { dispatchId: 'disp_other', status: 'running', workerIsolation: true },
    ];
    let lastPurge = null;
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: deps,
        runJson: async (argv) =>
          argv[1] === 'worker-release'
            ? { ok: false, envelope: { ok: false, error: { code: 'dispatch_not_found' } } }
            : { ok: true, envelope: { ok: true, result: { closed: true } } },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: () => {},
        purgeWorkerCreds: async (opts = {}) => {
          lastPurge = opts;
          return { ok: true, cap: { ok: true }, creds: { skipped: 'shared_credentials_kept_on_release' } };
        },
      },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(lastPurge, { dispatchId: OWN_D }, 'only this dispatch\'s capability; no shared-credential request');
  });

  const workerReleaseCtx = (purgeWorkerCreds, upserts = []) => ({
    clientKey: 'alice',
    ownershipDeps: ownershipDeps(),
    runJson: async (argv) => {
      if (argv[1] === 'worker-release') {
        return { ok: true, envelope: { ok: true, result: { released: true } } };
      }
      return { ok: false, envelope: { ok: false } };
    },
    envOk,
    pick,
    releaseRefusesCoordinator,
    coordinatorHandles: new Set([SENDER]),
    upsertDispatch: (id, row) => upserts.push([id, row.status]),
    purgeWorkerCreds,
  });

  it('successful worker-release also releases this dispatch\'s capability (tombstone), never shared creds', async () => {
    const purges = [];
    const upserts = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      workerReleaseCtx(async (opts) => {
        purges.push(opts.dispatchId);
        return { ok: true, cap: { ok: true }, creds: { skipped: 'shared_credentials_kept_on_release' } };
      }, upserts),
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'worker-release');
    assert.deepEqual(purges, [OWN_D]);
    assert.equal(result.credential_purge.creds.skipped, 'shared_credentials_kept_on_release');
    assert.deepEqual(upserts, [[OWN_D, 'released']]);
  });

  it('a worker-release whose capability release fails is not reported as released', async () => {
    const upserts = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      workerReleaseCtx(async () => ({ ok: false, cap: { ok: false, error: 'seed exit 74' } }), upserts),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error, 'credential_purge_failed');
    assert.equal(result.next.action, 'retry_release');
    assert.deepEqual(upserts, [[OWN_D, 'release_failed']]);
  });

  function closePathCtx(overrides = {}) {
    return {
      clientKey: 'alice',
      ownershipDeps: ownershipDeps(),
      runJson: async (argv) =>
        argv[1] === 'worker-release'
          ? { ok: false, envelope: { ok: false, error: { code: 'dispatch_not_found' } } }
          : { ok: true, envelope: { ok: true, result: { closed: true } } },
      envOk,
      pick,
      releaseRefusesCoordinator,
      coordinatorHandles: new Set([SENDER]),
      upsertDispatch: () => {},
      ...overrides,
    };
  }

  it('NAS-271: skips credential purge when isolation is off and nothing was minted', async () => {
    const deps = ownershipDeps();
    deps.dispatchRegistry.list = () => [
      {
        dispatchId: OWN_D,
        clientKey: 'alice',
        terminalHandle: OWN_H,
        workerIsolation: false,
        workerCapabilityMinted: false,
      },
    ];
    const purges = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      closePathCtx({
        ownershipDeps: deps,
        purgeWorkerCreds: async (opts = {}) => {
          purges.push(opts);
          return { ok: false, error: 'privileged purge must not run' };
        },
      }),
    );
    assert.equal(result.ok, true);
    assert.deepEqual(purges, []);
    assert.equal(result.credential_purge?.skipped, 'not_provisioned');
    assert.notEqual(result.error, 'credential_purge_failed');
  });

  it('NAS-271: failed purge still fails release when a capability was minted', async () => {
    const deps = ownershipDeps();
    deps.dispatchRegistry.list = () => [
      {
        dispatchId: OWN_D,
        clientKey: 'alice',
        terminalHandle: OWN_H,
        workerIsolation: true,
        workerCapabilityMinted: true,
      },
    ];
    const purges = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      closePathCtx({
        ownershipDeps: deps,
        purgeWorkerCreds: async (opts = {}) => {
          purges.push(opts);
          return {
            ok: false,
            cap: { ok: false, error: 'sudo: a password is required' },
            creds: { ok: false, error: 'sudo: a password is required' },
          };
        },
      }),
    );
    assert.equal(purges.length, 1);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'credential_purge_failed');
    assert.equal(result.credential_purge.ok, false);
  });

  it('unknown dispatch after bridge wipe fails closed with zero effects', async () => {
    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D },
      {
        clientKey: 'alice',
        ownershipDeps: {
          // wiped maps — unknown
          senderCaches: new Map([['alice', { handle: SENDER, at: 1 }]]),
        },
        runJson: async (argv) => {
          calls.push([...argv]);
          return { ok: true, envelope: { ok: true, result: {} } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'ownership_denied');
    assert.deepEqual(calls, []);
  });
});

describe('NAS-248 P0 #4 claim-path: empty ownership + await-shaped upsert', () => {
  it('empty owned set + claim upsert does not make requireOwnedDispatch owned; release refused', async () => {
    // Drive the real path the second review reproduced:
    // 1. bob owns disp_bob in the registry
    // 2. alice has empty clientOwnership.dispatches (restart / first await)
    // 3. partitionMailbox must fail-closed (no "own" foreign worker_done)
    // 4. even if an await-shaped upsert tries clientKey:alice, registry refuses
    // 5. requireOwnedDispatch still not-owned
    // 6. executeReleaseWorker never calls worker-release
    const { createDispatchRegistry } = await import('./audit.mjs');
    const { partitionMailbox } = await import('./orch-isolation.mjs');
    const { requireOwnedDispatch } = await import('./state-ownership.mjs');

    const registry = createDispatchRegistry();
    assert.equal(
      registry.bindOwner('disp_bob', {
        clientKey: 'bob',
        terminalHandle: 'term_foreign_bbbbbbbb',
        status: 'running',
        runId: 'run_shared',
      }).ok,
      true,
    );

    const aliceOwned = new Set(); // empty — restart posture
    const mailbox = [
      {
        type: 'worker_done',
        dispatchId: 'disp_bob',
        payload: { dispatchId: 'disp_bob', outcome: 'succeeded' },
      },
    ];
    const part = partitionMailbox(mailbox, aliceOwned, pick);
    assert.equal(part.own.length, 0, 'empty owned must not treat foreign as own');
    assert.equal(part.foreign.length, 1);
    assert.equal(part.filtered, true);

    // Simulate the old await claim write against the registry.
    for (const m of part.own) {
      registry.upsert(m.dispatchId, {
        status: 'worker_done',
        clientKey: 'alice',
        runId: 'run_shared',
      });
    }
    // Defense in depth: even a direct claim upsert must not stick.
    registry.upsert('disp_bob', {
      status: 'worker_done',
      clientKey: 'alice',
      runId: 'run_shared',
    });

    assert.equal(registry.get('disp_bob').clientKey, 'bob', 'owner unchanged');

    const deps = {
      dispatchRegistry: registry,
      clientOwnership: new Map([
        // alice empty dispatches — the fail-open precondition
        ['alice', { dispatches: new Set(), workerHandles: new Set(), runs: new Set() }],
        [
          'bob',
          {
            dispatches: new Set(['disp_bob']),
            workerHandles: new Set(['term_foreign_bbbbbbbb']),
            runs: new Set(['run_shared']),
          },
        ],
      ]),
      senderCaches: new Map([
        ['alice', { handle: SENDER, at: 1 }],
        ['bob', { handle: 'term_bob_sender', at: 1 }],
      ]),
    };

    const gate = requireOwnedDispatch('disp_bob', 'alice', deps);
    assert.equal(gate.ok, false);
    assert.ok(
      gate.ownership.status === 'not-owned' || gate.ownership.status === 'unknown',
      `expected not-owned/unknown, got ${gate.ownership.status}`,
    );

    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: 'disp_bob' },
      {
        clientKey: 'alice',
        ownershipDeps: deps,
        runJson: async (argv) => {
          calls.push([...argv]);
          return { ok: true, envelope: { ok: true, result: { released: true } } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: (id, row) => registry.upsert(id, row),
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'ownership_denied');
    assert.deepEqual(calls, [], 'release must not fire after failed claim');
    assert.equal(registry.get('disp_bob').clientKey, 'bob');
  });

  it('legitimate owner can still release after durable hydrate (restart)', async () => {
    // Simulate: dispatch bound + persisted, process "restarts" into fresh maps
    // hydrated only from listOwnershipBindings snapshot (no runtimeId).
    const { createDispatchRegistry } = await import('./audit.mjs');
    const { requireOwnedDispatch } = await import('./state-ownership.mjs');

    const live = createDispatchRegistry();
    assert.equal(
      live.bindOwner(OWN_D, {
        clientKey: 'alice',
        terminalHandle: OWN_H,
        status: 'worker_done',
        runId: 'run_1',
      }).ok,
      true,
    );
    const snapshot = live.listOwnershipBindings();
    assert.equal(snapshot.length, 1);

    // Fresh process maps.
    const restored = createDispatchRegistry();
    const clientOwnership = new Map();
    for (const b of snapshot) {
      const r = restored.bindOwner(b.dispatchId, { ...b });
      assert.equal(r.ok, true);
      let reg = clientOwnership.get(b.clientKey);
      if (!reg) {
        reg = { dispatches: new Set(), workerHandles: new Set(), runs: new Set() };
        clientOwnership.set(b.clientKey, reg);
      }
      reg.dispatches.add(b.dispatchId);
      if (b.terminalHandle) reg.workerHandles.add(b.terminalHandle);
      if (b.runId) reg.runs.add(b.runId);
    }

    const deps = {
      dispatchRegistry: restored,
      clientOwnership,
      senderCaches: new Map([['alice', { handle: SENDER, at: 1, source: 'persisted' }]]),
      // runtimeId deliberately absent / noise — must not be required
      runtimeId: 'runtime_after_restart_zzzz',
    };

    const gate = requireOwnedDispatch(OWN_D, 'alice', deps);
    assert.equal(gate.ok, true, 'hydrated owner must still own');

    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D, terminal_handle: OWN_H },
      {
        clientKey: 'alice',
        ownershipDeps: deps,
        runJson: async (argv) => {
          calls.push(argv.join(' '));
          if (argv[1] === 'worker-release') {
            return { ok: true, envelope: { ok: true, result: { released: true } } };
          }
          return { ok: false, envelope: { ok: false } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
        upsertDispatch: (id, row) => restored.upsert(id, row),
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'worker-release');
    assert.ok(calls.some((c) => c.includes('worker-release') && c.includes(OWN_D)));
    // Status write must not clear owner.
    assert.equal(restored.get(OWN_D).clientKey, 'alice');
  });

  it('empty store with no hydrate still fail-closes release (availability tradeoff if persist missing)', async () => {
    const calls = [];
    const result = await executeReleaseWorker(
      { dispatch_id: OWN_D },
      {
        clientKey: 'alice',
        ownershipDeps: {
          senderCaches: new Map([['alice', { handle: SENDER, at: 1 }]]),
          clientOwnership: new Map(),
          dispatchRegistry: {
            list() {
              return [];
            },
          },
        },
        runJson: async (argv) => {
          calls.push([...argv]);
          return { ok: true, envelope: { ok: true, result: {} } };
        },
        envOk,
        pick,
        releaseRefusesCoordinator,
        coordinatorHandles: new Set([SENDER]),
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'ownership_denied');
    assert.deepEqual(calls, []);
  });
});


describe('review 4: release identity and shared credentials', () => {
  const A = 'disp_a', B = 'disp_b', HA = 'term_a_11111111', HB = 'term_b_22222222';
  function twoWorkers({ bStatus = 'running', isolation = true } = {}) {
    const rows = [
      { dispatchId: A, clientKey: 'alice', terminalHandle: HA, status: 'running', workerIsolation: isolation },
      { dispatchId: B, clientKey: 'alice', terminalHandle: HB, status: bStatus, workerIsolation: isolation },
    ];
    return {
      rows,
      deps: {
        senderCaches: new Map([['alice', { handle: SENDER, at: 1 }]]),
        clientOwnership: new Map([['alice', { dispatches: new Set([A, B]), workerHandles: new Set([HA, HB]), boundSender: SENDER }]]),
        dispatchRegistry: { list: () => rows, get: (id) => rows.find((r) => r.dispatchId === id), upsert() {} },
        coordinatorHandles: new Set([SENDER]),
      },
    };
  }
  const RETAINED = { state: 'retained', reason: 'no_owned_resource', processAction: 'none' };
  function ctxFor(deps, calls, extra = {}) {
    return {
      clientKey: 'alice',
      ownershipDeps: deps,
      runJson: async (argv) => {
        calls.push(argv.join(' '));
        if (argv[1] === 'worker-release') return { ok: true, envelope: { ok: true, result: RETAINED } };
        if (argv[0] === 'terminal' && argv[1] === 'close') return { ok: true, envelope: { ok: true, result: { closed: true } } };
        if (argv[1] === 'worker-show' || argv[1] === 'dispatch-show') return { ok: false, envelope: { ok: false } };
        return { ok: false, envelope: { ok: false } };
      },
      envOk,
      pick,
      releaseRefusesCoordinator,
      coordinatorHandles: new Set([SENDER]),
      upsertDispatch: (id, row) => calls.push(`upsert ${id} ${row.status}`),
      ...extra,
    };
  }

  it('dispatch A + handle B (both owned) is refused before any effect', async () => {
    const { deps } = twoWorkers();
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HB }, ctxFor(deps, calls));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'dispatch_handle_mismatch');
    assert.equal(r.bound_terminal_handle, HA);
    assert.deepEqual(calls, [], 'no worker-release, no close, no upsert');
  });

  it('a handle bound to another dispatch is refused even if the dispatch row has no handle', async () => {
    const { deps, rows } = twoWorkers();
    rows[0].terminalHandle = null;
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HB }, ctxFor(deps, calls));
    assert.equal(r.code, 'dispatch_handle_mismatch');
    assert.equal(r.bound_dispatch_id, B);
    assert.deepEqual(calls, []);
  });

  it('refuses a dispatch-only release when another dispatch owns the same terminal', async () => {
    const { deps, rows } = twoWorkers();
    rows[1].terminalHandle = HA;
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A }, ctxFor(deps, calls));
    assert.equal(r.code, 'dispatch_handle_mismatch');
    assert.deepEqual(calls, []);
  });

  it('dispatch only: closes its own bound terminal, not a looked-up one', async () => {
    const { deps } = twoWorkers({ isolation: false });
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A }, ctxFor(deps, calls));
    assert.equal(r.ok, true);
    assert.ok(calls.includes(`terminal close --terminal ${HA} --json`));
    assert.equal(calls.some((c) => c.includes(HB)), false);
  });

  it('retained with no known handle is not reported as a release', async () => {
    const { deps, rows } = twoWorkers();
    rows[0].terminalHandle = null;
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A }, ctxFor(deps, calls));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'worker_retained_no_handle');
    assert.equal(calls.some((c) => c.startsWith('upsert')), false, 'not marked released');
    assert.equal(calls.some((c) => c.startsWith('terminal close')), false);
  });

  it('release revokes only its own capability, whatever state other workers are in', async () => {
    for (const status of ['question', 'worker_done', 'running', 'released']) {
      const { deps } = twoWorkers({ bStatus: status });
      const purges = [];
      const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HA }, ctxFor(deps, [], {
        purgeWorkerCreds: async (o) => { purges.push(o); return { ok: true }; },
      }));
      assert.equal(r.ok, true);
      assert.deepEqual(purges, [{ dispatchId: A }], `sibling ${status}`);
    }
  });

  it('handle-only close records the release on the dispatch bound to that tab', async () => {
    const { deps } = twoWorkers({ isolation: false });
    const calls = [];
    const r = await executeReleaseWorker({ terminal_handle: HB }, ctxFor(deps, calls));
    assert.equal(r.ok, true);
    assert.ok(calls.includes(`upsert ${B} released`));
    assert.equal(r.dispatch_id, B, 'the response names the dispatch it released');
  });

  it('checkDispatchHandlePair / dispatchIdForHandle', () => {
    const { deps, rows } = twoWorkers();
    assert.equal(checkDispatchHandlePair(A, HA, deps).ok, true);
    assert.equal(checkDispatchHandlePair(A, HB, deps).ok, false);
    assert.equal(checkDispatchHandlePair(A, null, deps).boundHandle, HA);
    assert.equal(dispatchIdForHandle(HB, deps), B);
    assert.equal(dispatchIdForHandle('term_unknown', deps), null);
    void rows;
  });
});

describe('review 5: release identity, sibling inventory, provisioning window', () => {
  const A = 'disp_a', B = 'disp_b', HA = 'term_a_11111111', HB = 'term_b_22222222';
  function deps(rows, { dispatches = [A, B], handles = [HA, HB] } = {}) {
    return {
      senderCaches: new Map([['alice', { handle: SENDER, at: 1 }]]),
      clientOwnership: new Map([['alice', { dispatches: new Set(dispatches), workerHandles: new Set(handles), boundSender: SENDER }]]),
      dispatchRegistry: { list: () => rows, get: (id) => rows.find((r) => r.dispatchId === id), upsert() {} },
      coordinatorHandles: new Set([SENDER]),
    };
  }
  const RETAINED = { state: 'retained', reason: 'no_owned_resource', processAction: 'none' };
  function ctx(d, calls, extra = {}) {
    return {
      clientKey: 'alice',
      ownershipDeps: d,
      runJson: async (argv) => {
        calls.push(argv.join(' '));
        if (argv[1] === 'worker-release') return { ok: true, envelope: { ok: true, result: RETAINED } };
        if (argv[0] === 'terminal' && argv[1] === 'close') return { ok: true, envelope: { ok: true, result: { closed: true } } };
        return { ok: false, envelope: { ok: false } };
      },
      envOk,
      pick,
      releaseRefusesCoordinator,
      coordinatorHandles: new Set([SENDER]),
      upsertDispatch: (id, row) => calls.push(`upsert ${id} ${row.status}`),
      ...extra,
    };
  }

  it('B3. a pair with no recorded link on either side is refused when Orca cannot confirm it', async () => {
    // A was hydrated without a handle; HB is owned but has no dispatch row.
    const rows = [{ dispatchId: A, clientKey: 'alice', terminalHandle: null, status: 'running', workerIsolation: false }];
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HB }, ctx(deps(rows), calls));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'dispatch_handle_mismatch');
    assert.equal(r.reason, 'pair_unproven');
    assert.equal(calls.some((c) => c.startsWith('terminal close')), false, 'nothing closed');
    assert.equal(calls.some((c) => c.includes('worker-release')), false, 'nothing released');
    assert.equal(calls.some((c) => c.startsWith('upsert')), false);
  });

  it('B3. the same pair goes through when Orca confirms the handle is that dispatch’s worker', async () => {
    const rows = [{ dispatchId: A, clientKey: 'alice', terminalHandle: null, status: 'running', workerIsolation: false }];
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HB }, ctx(deps(rows), calls, {
      runJson: async (argv) => {
        calls.push(argv.join(' '));
        if (argv[1] === 'worker-show') return { ok: true, envelope: { ok: true, result: { worker: { agentTerminalHandle: HB } } } };
        if (argv[1] === 'worker-release') return { ok: true, envelope: { ok: true, result: RETAINED } };
        if (argv[0] === 'terminal' && argv[1] === 'close') return { ok: true, envelope: { ok: true, result: { closed: true } } };
        return { ok: false, envelope: { ok: false } };
      },
    }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(calls.includes(`terminal close --terminal ${HB} --json`));
  });

  it('B3. a binding replaced while close was in flight is not marked released', async () => {
    const rows = [
      { dispatchId: A, clientKey: 'alice', terminalHandle: HA, runId: 'run_1', status: 'running', workerIsolation: false },
    ];
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HA }, ctx(deps(rows), calls, {
      runJson: async (argv) => {
        calls.push(argv.join(' '));
        if (argv[1] === 'worker-release') return { ok: true, envelope: { ok: true, result: RETAINED } };
        if (argv[0] === 'terminal' && argv[1] === 'close') {
          // An ownership conflict reconciles A to another binding meanwhile.
          rows[0] = { ...rows[0], terminalHandle: 'term_other_33333333', clientKey: 'bob' };
          return { ok: true, envelope: { ok: true, result: { closed: true } } };
        }
        return { ok: false, envelope: { ok: false } };
      },
    }));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'binding_changed');
    assert.equal(calls.some((c) => c.startsWith('upsert')), false, 'the replacement row is not marked released');
  });

  it('B3. a task lookup only proves the pair if it names the requested dispatch', async () => {
    const rows = [{ dispatchId: A, clientKey: 'alice', terminalHandle: null, status: 'running', workerIsolation: false }];
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HB, task_id: 'task_stale' }, ctx(deps(rows), calls, {
      runJson: async (argv) => {
        calls.push(argv.join(' '));
        // The (stale) task belongs to dispatch B, whose worker is HB.
        if (argv[1] === 'dispatch-show') return { ok: true, envelope: { ok: true, result: { dispatch: { id: B, assignee_handle: HB } } } };
        return { ok: false, envelope: { ok: false } };
      },
    }));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'pair_unproven');
    assert.equal(calls.some((c) => c.startsWith('terminal close')), false);
  });

  it('B3. a handle empty at the start and filled with another one meanwhile is a changed binding', async () => {
    const rows = [{ dispatchId: A, clientKey: 'alice', terminalHandle: null, status: 'running', workerIsolation: false }];
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HB }, ctx(deps(rows), calls, {
      runJson: async (argv) => {
        calls.push(argv.join(' '));
        if (argv[1] === 'worker-show') return { ok: true, envelope: { ok: true, result: { worker: { agentTerminalHandle: HB } } } };
        if (argv[1] === 'worker-release') return { ok: true, envelope: { ok: true, result: RETAINED } };
        if (argv[0] === 'terminal' && argv[1] === 'close') {
          rows[0] = { ...rows[0], terminalHandle: 'term_other_33333333' };
          return { ok: true, envelope: { ok: true, result: { closed: true } } };
        }
        return { ok: false, envelope: { ok: false } };
      },
    }));
    assert.equal(r.error, 'binding_changed');
    assert.equal(calls.some((c) => c.startsWith('upsert')), false);
  });

  it('B3. a binding replaced during the proof lookup is caught before any effect', async () => {
    const rows = [{ dispatchId: A, clientKey: 'alice', terminalHandle: null, runId: 'run_1', status: 'running', workerIsolation: false }];
    const calls = [];
    const r = await executeReleaseWorker({ dispatch_id: A, terminal_handle: HB }, ctx(deps(rows), calls, {
      runJson: async (argv) => {
        calls.push(argv.join(' '));
        if (argv[1] === 'worker-show') {
          rows[0] = { ...rows[0], clientKey: 'bob', runId: 'run_2' }; // reconciled meanwhile
          return { ok: true, envelope: { ok: true, result: { worker: { agentTerminalHandle: HB } } } };
        }
        return { ok: true, envelope: { ok: true, result: RETAINED } };
      },
    }));
    assert.equal(r.error, 'binding_changed');
    assert.deepEqual(calls.filter((c) => !c.includes('worker-show')), [], 'no worker-release, close or upsert');
  });
});

describe('shouldPurgeWorkerCreds: orch start rows', () => {
  it('skips the purge for a dispatch the bridge bound from orch start (no capability minted)', () => {
    assert.equal(shouldPurgeWorkerCreds({ dispatchId: 'ctx_a', workerIsolation: false, workerCapabilityMinted: false }), false);
  });
  it('still purges an unknown or flagless row and an isolated one (fail closed)', () => {
    assert.equal(shouldPurgeWorkerCreds(null), true);
    assert.equal(shouldPurgeWorkerCreds({ dispatchId: 'ctx_b' }), true);
    assert.equal(shouldPurgeWorkerCreds({ dispatchId: 'ctx_c', workerIsolation: true }), true);
    assert.equal(shouldPurgeWorkerCreds({ dispatchId: 'ctx_d', workerIsolation: false, workerCapabilityMinted: true }), true);
  });
});
