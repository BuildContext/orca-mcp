#!/usr/bin/env node
// orca-mcp — external MCP server for Orca CLI (+ optional Hindsight proxy).
//
// What this is: a minimal MCP server (Streamable HTTP, JSON-RPC 2.0) with zero
// external dependencies. Runs next to Orca on the host; publish outward via
// Tailscale Funnel. Hyperagent registers it as a custom MCP.
//
// Design decisions (see docs/design.md):
//  - Zero npm deps: `node server.mjs`.
//  - Spawns ONLY the orca binary (execFile, no shell).
//  - Parses orca --json envelope from stdout lines (banner may precede it;
//    envelope beats exit code; unreadable envelope + exit 0 trusts exit code).
//  - Auth: Bearer token OR path prefix /t/<token>/…
//  - Listens on 127.0.0.1 only; publish via funnel/proxy, not raw port forward.
//
// Launch:
//   ORCA_BRIDGE_TOKEN=<hex> node server.mjs [--port 8787]          # Streamable HTTP (default)
//   ORCA_BRIDGE_TOKEN=<hex> node server.mjs --stdio               # local MCP hosts (Claude Desktop / Cursor / VS Code)
// Env:
//   ORCA_BRIDGE_TOKEN  — required; refuse to start if missing/short
//   ORCA_CLI_COMMAND   — override orca binary (see Orca docs / docs/design.md#orca-binary-resolution)
//   ORCA_BRIDGE_DEFAULT_REPO — default --repo for dispatch (path:/… or name:…)
//   ORCA_BRIDGE_SENDER_TERMINAL / ORCA_BRIDGE_FROM — pin headless orchestration sender
//   ORCA_BRIDGE_SENDER_TITLE — title for auto-created coordinator tab (default orca-bridge-coordinator)
//   ORCA_BRIDGE_SENDER_SHARED=1 — force all clients onto the env pin (single-tenant; multi-coord OFF)
//   ORCA_BRIDGE_STORE_SIGNER_SOCKET — unix socket of the separate-uid store signer (NAS-249/253)
//   ORCA_BRIDGE_STORE_SIGNER_KEY    — in-process HMAC key for tests/isolated HOME only (never production)
//   HINDSIGHT_URL      — proxy target (default http://127.0.0.1:8888; HTTP mode)
//   PORT               — listen port (default 8787; --port wins; HTTP mode only)
//
// 0.2.11+: each OAuth client / MCP session gets its own durable sender
// terminal; orchestration mutations for one client are serialized.
// See docs/design.md#sender-pinning.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, createHash } from 'node:crypto';
import { URL, fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createInterface } from 'node:readline';
import {
  deriveClientKey,
  senderTitleForClient,
  shouldUseSharedSenderPin,
  partitionMailbox,
  releaseRefusesCoordinator,
  senderPinPlan,
  createSerialLockMap,
} from './lib/orch-isolation.mjs';
import {
  ORCH_FROM_CMDS,
  CHECK_WAIT_DEFAULT_MS,
  CHECK_WAIT_MAX_MS,
  DEFAULT_WAIT_TYPES,
  b64url,
  pkceOk,
  tokenMatches as tokenMatchesCore,
  extractBearer,
  injectSenderArgv,
  buildTerminalSendArgv,
  parseOrchestrationReplyArgv,
  resolveWorkerDispatchId,
  buildEscalationReplyFollowupSendArgv,
  replyEnvelopeIsQuestionAnswer,
  isStaleDeliveryError,
  explainStaleDeliveryError,
} from './lib/security-core.mjs';
import {
  createCliPolicy,
  resolveCliPolicyConfig,
} from './lib/cli-policy.mjs';
import { createToolsetGate } from './lib/toolsets.mjs';
import {
  createRedeliveryStash,
  mailboxKey,
  hasMailboxDelivery,
  createInflightConsumers,
  raceAbort,
  waitSettledWithin,
} from './lib/redelivery.mjs';
import { withFileLock, withFileLockSync } from './lib/file-lock.mjs';
import { resolveOrcaBinary, buildChildPath } from './lib/host-paths.mjs';
import { resolveAwaitWindow, resolveMaxOutputChars } from './lib/limits.mjs';
import {
  resolveBridgeStoreSigner,
  initKeychainKey,
  keychainCoords,
  keychainSeqPath,
  loadSeqFileStrict,
  SeqStateError,
} from './lib/keychain-signer.mjs';
import { runDoctor, formatDoctorSummary } from './lib/doctor.mjs';
import { findEnvelopeBody, classifyStatusRun } from './lib/envelope.mjs';
import {
  classifyStdioMessage,
  requestKey,
  progressTokenFor,
  progressNotification,
  resolveStdioProgressMs,
  resolveStdioConcurrency,
  createConcurrencyLimiter,
  StdioBusyError,
  responseDelivered,
} from './lib/stdio-session.mjs';
import {
  buildCoordinatorGuide,
  buildToolDescription,
  buildActionPropertyDescription,
  buildArgsPropertyDescription,
  buildWaitMsPropertyDescription,
} from './lib/coordinator-doctrine.mjs';
import {
  versionGte,
  RuntimeGuardError,
  createRuntimeProbeCache,
  assertRuntimeReady,
  compactHealthPayload,
  computeLiveness,
  nextStepForLiveness,
  pickLastActivityAt,
  isDeadRuntimeSignal,
  deadRuntimeFailure,
  HEALTH_DIAGNOSTICS_HINT,
} from './lib/runtime-guard.mjs';

import {
  ORCA_TOOL_ANNOTATIONS,
  ACTION_ANNOTATIONS,
  ORCA_OUTPUT_SCHEMA,
  STRUCTURED_OUTPUT_ACTIONS,
  createAuditLog,
  createDispatchRegistry,
  rowsForAwaitRun,
  listMcpResources,
  readMcpResource,
  resolveOrcaAction,
  redactValue,
} from './lib/audit.mjs';
import {
  STATE_FILE_MODE,
  stateOwnershipWarnings,
  writeFilePreservingOwner,
  resolveTerminalHandleOwnership,
  resolveDispatchOwnership,
  resolveWorktreeOwnership,
  resolveTaskOwnership,
  resolveRunOwnership,
  resolveGenericIdOwnership,
  resolvePageOwnership,
  resolveRepoOwnership,
  listOwnedTerminalHandles,
  applyOwnershipListRedaction,
  mergeOwnershipBindings,
} from './lib/state-ownership.mjs';
import {
  readSignedJsonFile,
  updateSignedJsonFile,
  SIGNED_STORE_MISSING,
  createMemorySeqStore,
  storeIdFor,
  inferStoreId,
  adoptLegacySeqFloors,
} from './lib/store-signer.mjs';
import {
  executeReleaseWorker,
  preflightCloseHandle,
  extractCloseCode,
  isAlreadyGoneClose,
} from './lib/release-worker.mjs';
import { createIsolatedLauncher } from './lib/isolated-launch.mjs';
import {
  awaitLivenessFromViews,
  isLiveLifecycleRow,
  briefAckInstruction,
  briefAckMatches,
  parseBriefAck,
} from './lib/launch-lifecycle.mjs';
import { ackOutcomeOf, ackFailed } from './lib/ack-outcome.mjs';
import { createOwnershipPersister } from './lib/ownership-persist.mjs';
import {
  resolveWorkerIsolationConfig,
  planIsolatedAgentPlacement,
  isolatedDispatchPreflight,
  shouldWrapAgentLaunch,
  buildIsolatedTerminalCreateArgv,
  mintWorkerCapability,
  verifyWorkerCapability,
  workerCapabilityEnv,
  workerIsolationHealth,
} from './lib/worker-isolation.mjs';
import {
  capFilePath,
  newLaunchId,
  isSafeCapId,
  sha256Hex,
  launchAdmitted,
  SEED_HELPER,
  DEFAULT_BRIDGE_ORIGIN,
} from './lib/worker-cap-file.mjs';
import {
  parseWorkerOrchArgv,
  authorizeWorkerOrch,
  getArgFlag,
} from './lib/worker-orch-relay.mjs';
import { looksLikeAgentTui } from './lib/agent-tui.mjs';
import { summarizeMessages, nextStepForAwait, REJECTED_WORKER_DONE } from './lib/await-summary.mjs';
import {
  planAwaitBindAndAck,
  decideStaleAckAction,
  bindHttpRequestAbort,
  createSettlingGate,
} from './lib/await-lifecycle.mjs';
import { hardenIsolatedWorktree, inferExpectedGitdir } from './lib/worktree-acl.mjs';
import { toolCallPayload, isFailedToolResult } from './lib/tool-result.mjs';
import {
  AGENT_SURFACE_ARGS,
  worktreeCreateAgentHandle,
  worktreeCreateLaunchKind,
  worktreeCreateLocation,
  isUnknownFlagRejection,
  coordinatorWorktreeSelector,
  hintNeedsRepoList,
} from './lib/orca-placement.mjs';

const execFile = promisify(execFileCb);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'),
).version;
/** `--stdio` → NDJSON on stdin/stdout; default remains Streamable HTTP. */
const STDIO_MODE = process.argv.includes('--stdio');

/** Coordinators must refuse work if bridge reports version below this. */
const MIN_BRIDGE_VERSION = '0.2.0';
/** Protocol target for this bridge (stdio + HTTP). Roadmap: 2026-07-28 stateless HTTP. */
const PROTOCOL_TARGET = '2025-11-25';
const PROTOCOL_FALLBACK = PROTOCOL_TARGET;
const KNOWN_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_OUTPUT_CHARS = resolveMaxOutputChars(process.env); // tail of stdout/stderr in tool results (≤30k)
const MAX_BUFFER = 16 * 1024 * 1024;  // execFile maxBuffer
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 570_000;       // under typical tunnel/platform minute caps
const WORKER_START_TIMEOUT_MS = 180_000; // agent TUI ready + inject
const SESSION_TTL_MS = 24 * 60 * 60_000;
const SSE_KEEPALIVE_MS = 15_000;
// Default repo for Hyperagent dispatches (optional). Example: path:/home/USER/repo
const DEFAULT_REPO = (process.env.ORCA_BRIDGE_DEFAULT_REPO || '').trim();
const DEFAULT_AGENT = (process.env.ORCA_BRIDGE_DEFAULT_AGENT || 'omp').trim() || 'omp';
// ORCA_BRIDGE_DEBUG=0 mutes the verbose access log (on by default).
const DEBUG_REQ = process.env.ORCA_BRIDGE_DEBUG !== '0';
// macOS GUI hosts (Claude Desktop) launch with launchd's minimal PATH: resolve
// an absolute orca path once at boot and give orca children a sane PATH.
// Linux/Windows behaviour is unchanged. See lib/host-paths.mjs.
const ORCA_BINARY = resolveOrcaBinary();
// stdio: emit notifications/progress every N ms for tools/call that carry a
// progressToken (keeps desktop/cloud hosts from timing out long calls). 0 = off.
const STDIO_PROGRESS_MS = resolveStdioProgressMs(process.env);
// await/check long-poll window, optionally capped by ORCA_BRIDGE_AWAIT_MAX_MS.
const AWAIT_WINDOW = resolveAwaitWindow(process.env, {
  builtinDefaultMs: CHECK_WAIT_DEFAULT_MS,
  builtinMaxMs: CHECK_WAIT_MAX_MS,
});
const ORCA_CHILD_ENV = process.platform === 'darwin'
  ? { ...process.env, PATH: buildChildPath({ orcaCommand: ORCA_BINARY.command }) }
  : undefined; // undefined = inherit process.env (previous behaviour)
// Headless bridge has no ORCA_TERMINAL_HANDLE. Orca ≤1.4.173 requires an explicit
// sender terminal (--from / check --terminal) for orchestration mutations.
// Prefer a per-client durable coordinator tab (pin-by-handle); optional env pin.
const SENDER_ENV = (
  process.env.ORCA_BRIDGE_SENDER_TERMINAL ||
  process.env.ORCA_BRIDGE_FROM ||
  ''
).trim();
const SENDER_TERMINAL_TITLE = (
  process.env.ORCA_BRIDGE_SENDER_TITLE || 'orca-bridge-coordinator'
).trim() || 'orca-bridge-coordinator';
/** When true, every client reuses ORCA_BRIDGE_SENDER_TERMINAL (single-tenant). */
const SENDER_SHARED = process.env.ORCA_BRIDGE_SENDER_SHARED === '1';
// Capability toolsets. Default = all tiers enabled (owner decision).
// ORCA_BRIDGE_TOOLSETS=status,dispatch  → restrict; --read-only → status only.
// Precedence: --read-only > ORCA_BRIDGE_TOOLSETS > default-all.
// ORCA_BRIDGE_CLI_ADMIN=1 unions admin into the enabled set (ignored under --read-only).
const TOOLSET_GATE = createToolsetGate({ env: process.env, argv: process.argv });
// NAS-255: dedicated worker uid (opt-in). Off by default — same-uid legacy.
const WORKER_ISOLATION = resolveWorkerIsolationConfig(process.env);
// CLI exact-form allowlist. Default ON (NAS-227).
// ORCA_BRIDGE_CLI_HARDENING=0|false|off restores warn-only migration posture.
// Admin unlock follows the effective toolset admin bit (toolset collapse).
// ownershipCheck / dispatchOwnershipCheck close over live maps (resolved at
// call time). client_key comes from requestContext via currentClientKey().
// NAS-248: ownership is a system invariant independent of the hardening flag.
// Hardening governs allowlisting only. action=release gates via requireOwned*.
const CLI_POLICY = createCliPolicy({
  ...resolveCliPolicyConfig(process.env),
  admin: TOOLSET_GATE.admin,
  onWarning: (warning) => {
    console.error(JSON.stringify({
      ts: new Date().toISOString(),
      component: 'orca-bridge',
      event: 'cli_policy_warning',
      ...warning,
    }));
  },
  ownershipCheck: (ctx) => resolveTerminalHandleOwnership(
    ctx.handle,
    currentClientKey(),
    {
      dispatchRegistry,
      clientOwnership,
      senderCaches,
      coordinatorHandles,
    },
  ),
  dispatchOwnershipCheck: (ctx) => resolveDispatchOwnership(
    ctx.dispatchId,
    currentClientKey(),
    {
      dispatchRegistry,
      clientOwnership,
    },
  ),
  worktreeOwnershipCheck: (ctx) => resolveWorktreeOwnership(
    ctx.worktree,
    currentClientKey(),
    {
      dispatchRegistry,
      clientOwnership,
      allowSyntheticCreate: ctx.allowSyntheticCreate === true,
    },
  ),
  taskOwnershipCheck: (ctx) => resolveTaskOwnership(
    ctx.taskId,
    currentClientKey(),
    {
      dispatchRegistry,
      clientOwnership,
    },
  ),
  runOwnershipCheck: (ctx) => resolveRunOwnership(
    ctx.runId,
    currentClientKey(),
    {
      dispatchRegistry,
      clientOwnership,
    },
  ),
  idOwnershipCheck: (ctx) => resolveGenericIdOwnership(
    ctx.id,
    currentClientKey(),
    {
      dispatchRegistry,
      clientOwnership,
    },
  ),
  pageOwnershipCheck: (ctx) => resolvePageOwnership(
    ctx.pageId,
    currentClientKey(),
    {},
  ),
  repoOwnershipCheck: (ctx) => resolveRepoOwnership(
    ctx.repo,
    currentClientKey(),
    {},
  ),
  parentWorktreeOwnershipCheck: (ctx) => resolveWorktreeOwnership(
    ctx.worktree,
    currentClientKey(),
    {
      dispatchRegistry,
      clientOwnership,
      allowSyntheticCreate: false,
    },
  ),
});
const SENDER_CACHE_TTL_MS = 15_000;
// ORCH_FROM_CMDS, CHECK_WAIT_*, DEFAULT_WAIT_TYPES imported from security-core.mjs

/** Request-scoped client identity (OAuth / session) for sender + orch lock. */
const requestContext = new AsyncLocalStorage();
function currentClientKey() {
  return requestContext.getStore()?.clientKey || 'default';
}

function currentRequestSignal() {
  return requestContext.getStore()?.signal;
}

/** @type {Map<string, { handle: string, at: number, source: string, title?: string }>} */
const senderCaches = new Map();
/** Handles of bridge-owned coordinator sender tabs — never release/close these. */
const coordinatorHandles = new Set();
/**
 * Per-client ownership for mailbox filtering + run binding.
 * boundRunId/boundSender: last successful run-use for this client pin.
 * Skipping redundant run-use preserves consumer_generation so ack works (0.2.13).
 *
 * NAS-248 P0 #4: dispatch/terminal ownership is established only at dispatch
 * (or hydrate from durable store). await/check must never claim a dispatchId.
 * @type {Map<string, { runs: Set<string>, dispatches: Set<string>, workerHandles: Set<string>, boundRunId: string|null, boundSender: string|null }>}
 */
const clientOwnership = new Map();
const withClientOrchLock = createSerialLockMap();

function ownershipFor(clientKey) {
  const k = clientKey || currentClientKey();
  let reg = clientOwnership.get(k);
  if (!reg) {
    reg = {
      runs: new Set(),
      dispatches: new Set(),
      workerHandles: new Set(),
      tasks: new Set(),
      boundRunId: null,
      boundSender: null,
    };
    clientOwnership.set(k, reg);
  }
  return reg;
}

/**
 * Record in-memory ownership bits for a client.
 * When `clientKey` is omitted, uses the active request client.
 * runId-only calls (await/check rebind) do NOT claim dispatch ownership.
 */
function registerOwnedDispatch({ runId, dispatchId, terminalHandle, taskId, clientKey } = {}) {
  const reg = ownershipFor(clientKey || currentClientKey());
  if (runId) reg.runs.add(String(runId));
  if (dispatchId) reg.dispatches.add(String(dispatchId));
  if (terminalHandle) reg.workerHandles.add(String(terminalHandle));
  if (taskId) {
    if (!reg.tasks) reg.tasks = new Set();
    reg.tasks.add(String(taskId));
  }
}

function rememberCoordinatorHandle(handle) {
  if (handle) coordinatorHandles.add(String(handle));
}

/** run-use calls still landing in Orca, per client (review 5, B4). */
const bindingGate = createSettlingGate();

/**
 * run-use for this client, tracked until it settles: a cancel releases the
 * client lock, but the next call waits for this binding before its own.
 */
function trackedRunUse(runId, senderHandle) {
  return bindingGate.track(currentClientKey(), (async () => {
    const res = await runJson(['orchestration', 'run-use', '--id', runId, '--json'], { timeoutMs: 30_000 });
    const ok = envOk(res) || res.envelope?.error?.code === 'already_bound';
    if (ok) markRunBound(runId, senderHandle);
    return { res, ok };
  })());
}

function markRunBound(runId, senderHandle) {
  const reg = ownershipFor(currentClientKey());
  reg.boundRunId = runId ? String(runId) : null;
  reg.boundSender = senderHandle ? String(senderHandle) : null;
}

function isRunBound(runId, senderHandle) {
  const reg = ownershipFor(currentClientKey());
  return (
    Boolean(runId) &&
    Boolean(senderHandle) &&
    reg.boundRunId === String(runId) &&
    reg.boundSender === String(senderHandle)
  );
}

/** Persist pin handles across bridge restarts. */
const SENDER_PIN_STORE = path.join(os.homedir(), '.orca-bridge-sender-pins.json');

// Append-only audit log + in-memory dispatch/transcript registry for MCP resources.
// Override dir with ORCA_BRIDGE_AUDIT_DIR; default ~/.orca-bridge/audit.ndjson
const AUDIT_DIR = (process.env.ORCA_BRIDGE_AUDIT_DIR || '').trim()
  || path.join(os.homedir(), '.orca-bridge');
// Allow `orca-mcp --version` / `-V` without requiring auth (install smoke checks).
if (process.argv.includes('--version') || process.argv.includes('-V')) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

// `--init-keychain [--force]`: create the macOS Keychain HMAC key used by
// ORCA_BRIDGE_STORE_SIGNER=keychain. Never prints the key. No token needed.
if (process.argv.includes('--init-keychain')) {
  if (process.platform !== 'darwin') {
    console.error('--init-keychain is macOS-only');
    process.exit(1);
  }
  const res = initKeychainKey({ ...keychainCoords(), force: process.argv.includes('--force') });
  console.error(res.ok
    ? `keychain item "${res.service}" (account ${res.account}) ${res.created ? 'created' : 'already present'}`
    : `keychain init failed: ${res.error}`);
  process.exit(res.ok ? 0 : 1);
}

// `--doctor`: preflight with the same env the desktop host uses. JSON on stdout,
// summary on stderr, exit 0 only when required checks pass. Runs before the
// token gate (a missing token is reported instead of a bare FATAL) and before
// the runtime signer is built and the stores are hydrated, so it never
// changes persisted state. --version and --init-keychain likewise.
if (process.argv.includes('--doctor')) {
  const doctorSigner = resolveBridgeStoreSigner(process.env, { keychain: { seq: createMemorySeqStore() } });
  const report = await runDoctor({
    nodeVersion: process.version,
    platform: process.platform,
    tokenLength: (process.env.ORCA_BRIDGE_TOKEN || '').length,
    orca: ORCA_BINARY,
    // Same launch options (cwd, env, buffer) and envelope rule as the live bridge.
    runStatus: () => runOrca(['status', '--json'], { timeoutMs: 15_000, signal: null }),
    classify: classifyStatusRun,
    childEnv: ORCA_CHILD_ENV,
    pathEnv: process.env.PATH,
    // A memory seq store: the probe must not leave a doctor entry in the seq file.
    signerResolution: doctorSigner,
    seqState: doctorSigner.mode === 'keychain'
      ? () => {
        try {
          loadSeqFileStrict(keychainSeqPath(process.env));
          return { ok: true };
        } catch (e) {
          return { ok: false, error: e instanceof SeqStateError ? e.message : 'seq file check failed' };
        }
      }
      : undefined,
    socketReachable: doctorSigner.mode === 'socket'
      // The daemon's own ping: proves the listener speaks the signer
      // protocol, and neither signs nor persists anything.
      ? () => new Promise((resolve) => {
        const sock = net.createConnection(process.env.ORCA_BRIDGE_STORE_SIGNER_SOCKET.trim());
        let buf = '';
        let settled = false;
        const done = (r) => { if (settled) return; settled = true; sock.destroy(); resolve(r); };
        sock.setEncoding('utf8');
        sock.setTimeout(3_000, () => done({ ok: false, code: 'timeout' }));
        sock.once('connect', () => sock.write(JSON.stringify({ op: 'ping', id: 1 }) + '\n'));
        sock.on('data', (chunk) => {
          buf += chunk;
          if (buf.length > 4096) return done({ ok: false, code: 'not_signer' });
          const nl = buf.indexOf('\n');
          if (nl < 0) return undefined;
          let msg = null;
          try { msg = JSON.parse(buf.slice(0, nl)); } catch { /* not ours */ }
          return done(msg && msg.ok === true && msg.pong === true ? { ok: true } : { ok: false, code: 'not_signer' });
        });
        sock.once('end', () => done({ ok: false, code: 'not_signer' }));
        sock.once('error', (e) => done({ ok: false, code: e?.code || 'error' }));
      })
      : undefined,
    toolsets: TOOLSET_GATE.enabledList,
  });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  console.error(formatDoctorSummary(report));
  process.exit(report.ok ? 0 : 1);
}

/**
 * Separate-uid store signer (NAS-249 / NAS-253).
 * Socket path in production; ORCA_BRIDGE_STORE_SIGNER_KEY only for tests/isolated HOME.
 * Not keyed on runtimeId — bindings survive bridge and runtime restarts.
 */
const STORE_SIGNER_RESOLUTION = resolveBridgeStoreSigner();
const storeSigner = STORE_SIGNER_RESOLUTION.signer;
if (!storeSigner) {
  console.error(
    STORE_SIGNER_RESOLUTION.error
      ? `WARN: store signer unavailable: ${STORE_SIGNER_RESOLUTION.error}; ` +
        'pin/ownership store writes will fail closed'
      : 'WARN: no store signer configured (set ORCA_BRIDGE_STORE_SIGNER_SOCKET, ' +
        'ORCA_BRIDGE_STORE_SIGNER=keychain on macOS, or ORCA_BRIDGE_STORE_SIGNER_KEY); ' +
        'pin/ownership store writes will fail closed',
  );
}

/**
 * Load sender pins. File must be signed by the store signer (NAS-253).
 * Unsigned / foreign-key / corrupt → reject entire file (empty pins), not warn-and-accept.
 */
async function loadPersistedPins() {
  try {
    const signer = signerFor(SENDER_PIN_STORE);
    if (!signer) {
      if (fs.existsSync(SENDER_PIN_STORE)) {
        console.error('WARN: sender pins rejected: store signer unavailable');
      }
      return 0;
    }
    const res = await readSignedJsonFile(SENDER_PIN_STORE, signer);
    if (!res.ok) {
      if (res.reason === SIGNED_STORE_MISSING) return 0;
      console.error(
        `WARN: sender pins rejected (${res.reason}${res.error ? `: ${res.error}` : ''}); ` +
          'unsigned/corrupt/foreign-key store is not loaded',
      );
      return 0;
    }
    const raw = res.payload;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      console.error('WARN: sender pins rejected: malformed payload');
      return 0;
    }
    let n = 0;
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v.handle === 'string' && v.handle) {
        senderCaches.set(k, {
          handle: v.handle,
          at: 0,
          source: 'persisted',
          title: v.title || undefined,
        });
        rememberCoordinatorHandle(v.handle);
        n += 1;
      }
    }
    return n;
  } catch (e) {
    console.error('WARN: sender pins rejected:', e.message);
    return 0;
  }
}

async function persistSenderPin(clientKey, { handle, title, source } = {}) {
  if (!clientKey || !handle) return;
  const signer = signerFor(SENDER_PIN_STORE);
  if (!signer) {
    console.error('WARN: cannot persist sender pin: store signer unavailable');
    return;
  }
  // Read-merge-write under the store lock (other bridge processes share it);
  // reject unsigned so a forged base cannot be extended.
  const pin = {
    handle: String(handle),
    title: title || null,
    source: source || null,
    at: new Date().toISOString(),
  };
  try {
    const res = await updateSignedJsonFile(SENDER_PIN_STORE, signer, (existing) => {
      // Called only for a verified or absent store: an unreadable one is
      // left untouched by updateSignedJsonFile instead of being replaced.
      const all = existing.ok && existing.payload && typeof existing.payload === 'object' && !Array.isArray(existing.payload)
        ? { ...existing.payload }
        : {};
      all[clientKey] = pin;
      return all;
    });
    if (!res.ok) {
      console.error(
        `WARN: cannot persist sender pin (${res.reason}${res.error ? `: ${res.error}` : ''})` +
          (res.untouched ? '; store left untouched' : ''),
      );
      return;
    }
    if (res.write && res.write.chownError) {
      console.error(`WARN: sender pin store owner not restored (${res.write.chownError}); ` +
        `chown it back to the service user or the bridge loses its pins after restart`);
    }
  } catch (e) {
    console.error('WARN: cannot persist sender pin:', e.message);
  }
}

const auditLog = createAuditLog({ dir: AUDIT_DIR });
const dispatchRegistry = createDispatchRegistry();

/**
 * Durable dispatch ownership bindings (NAS-248 P0 #4 + NAS-249).
 * Survives bridge process restart so coordinators can still release workers they
 * legitimately dispatched. Never written from await/check claim paths — only from
 * dispatch-time bindOwner / hydrate. Not keyed on runtimeId. HMAC-signed via the
 * separate-uid store signer — unsigned/forged files are rejected on load.
 */
const OWNERSHIP_STORE = path.join(AUDIT_DIR, 'dispatch-ownership.json');

/**
 * Persist the rows this process just changed (a new binding, or an
 * owner-checked release), plus any earlier rows that failed to persist. Queue
 * and conflict rules live in lib/ownership-persist.mjs; durable rows always win
 * (see mergeOwnershipBindings), and after a conflict the live registry adopts
 * the durable row.
 */
const ownershipPersister = createOwnershipPersister({
  signerAvailable: () => Boolean(signerFor(OWNERSHIP_STORE)),
  merge: mergeOwnershipBindings,
  reconcile: (id, row) => reconcileOwnershipConflict(id, row),
  update: async (mutate) => {
    if (!fs.existsSync(AUDIT_DIR)) {
      fs.mkdirSync(AUDIT_DIR, { recursive: true, mode: 0o700 });
    }
    return updateSignedJsonFile(OWNERSHIP_STORE, signerFor(OWNERSHIP_STORE), mutate);
  },
});

/** @returns {Promise<{ ok: boolean, reason?: string, error?: string, conflicts: string[], durable: string[] }>} */
function persistOwnershipBindings(changedRows) {
  return ownershipPersister.persist(changedRows);
}

/** Live registry and ownership sets follow the durable row after a conflict. */
function reconcileOwnershipConflict(dispatchId, durableRow) {
  const id = String(dispatchId);
  const local = dispatchRegistry.get(id);
  if (local?.clientKey) {
    const reg = ownershipFor(local.clientKey);
    reg.dispatches.delete(id);
    const stillUses = (field, value) => value && dispatchRegistry.list().some(
      (r) => r.dispatchId !== id && r.clientKey === local.clientKey && String(r[field] || '') === String(value),
    );
    if (local.terminalHandle && !stillUses('terminalHandle', local.terminalHandle)) {
      reg.workerHandles.delete(String(local.terminalHandle));
    }
    if (local.taskId && reg.tasks && !stillUses('taskId', local.taskId)) reg.tasks.delete(String(local.taskId));
  }
  if (durableRow?.clientKey) {
    dispatchRegistry.adoptDurableOwner(id, durableRow);
    registerOwnedDispatch({
      runId: durableRow.runId || null,
      dispatchId: id,
      terminalHandle: durableRow.terminalHandle || null,
      taskId: durableRow.taskId || null,
      clientKey: durableRow.clientKey,
    });
  }
}

/**
 * Hydrate registry + clientOwnership from durable bindings after process restart.
 * bindOwner refuses reassignment — first writer wins.
 * File must verify under the store signer (NAS-249); forge → zero bindings.
 */
async function loadPersistedOwnership() {
  try {
    const signer = signerFor(OWNERSHIP_STORE);
    if (!signer) {
      if (fs.existsSync(OWNERSHIP_STORE)) {
        console.error('WARN: dispatch ownership rejected: store signer unavailable');
      }
      return 0;
    }
    const res = await readSignedJsonFile(OWNERSHIP_STORE, signer);
    if (!res.ok) {
      if (res.reason === SIGNED_STORE_MISSING) return 0;
      console.error(
        `WARN: dispatch ownership rejected (${res.reason}${res.error ? `: ${res.error}` : ''}); ` +
          'unsigned/corrupt/foreign-key store is not loaded',
      );
      return 0;
    }
    const raw = res.payload;
    const bindings = Array.isArray(raw?.bindings)
      ? raw.bindings
      : Array.isArray(raw)
        ? raw
        : [];
    let n = 0;
    for (const b of bindings) {
      if (!b || typeof b !== 'object') continue;
      const dispatchId = b.dispatchId != null ? String(b.dispatchId).trim() : '';
      const clientKey = b.clientKey != null ? String(b.clientKey).trim() : '';
      if (!dispatchId || !clientKey) continue;
      const bound = dispatchRegistry.bindOwner(dispatchId, {
        status: b.status || 'running',
        runId: b.runId || null,
        taskId: b.taskId || null,
        terminalHandle: b.terminalHandle || null,
        clientKey,
        agent: b.agent || null,
        worktree: b.worktree || null,
        name: b.name || null,
        dispatchedAt: b.dispatchedAt || null,
        lastActivityAt: b.lastActivityAt || b.dispatchedAt || null,
        source: 'persisted',
        ...(b.workerIsolation === true || b.workerIsolation === false
          ? { workerIsolation: b.workerIsolation }
          : {}),
        ...(b.workerCapabilityMinted === true || b.workerCapabilityMinted === false
          ? { workerCapabilityMinted: b.workerCapabilityMinted }
          : {}),
        ...(b.launchId ? { launchId: String(b.launchId) } : {}),
        ...(b.launchGen ? { launchGen: String(b.launchGen) } : {}),
        ...(b.briefNonceDigest ? { briefNonceDigest: String(b.briefNonceDigest) } : {}),
        ...(b.lifecycle ? { lifecycle: b.lifecycle } : {}),
        ...(b.stop && typeof b.stop === 'object' ? { stop: b.stop } : {}),
      });
      if (!bound.ok) continue;
      registerOwnedDispatch({
        runId: b.runId || null,
        dispatchId,
        terminalHandle: b.terminalHandle || null,
        taskId: b.taskId || null,
        clientKey,
      });
      n += 1;
    }
    return n;
  } catch (e) {
    console.error('WARN: dispatch ownership rejected:', e.message);
    return 0;
  }
}

/**
 * Authoritative dispatch-time ownership bind + durable persist.
 * The only path that may create a clientKey binding for a dispatch id.
 */
async function bindOwnedDispatch({
  runId,
  dispatchId,
  terminalHandle,
  taskId,
  status = 'running',
  agent = null,
  worktree = null,
  name = null,
  clientKey,
  extra = {},
} = {}) {
  const ck = clientKey || currentClientKey();
  const id = dispatchId != null ? String(dispatchId).trim() : '';
  if (!id) {
    // No dispatch id yet — track run/handle/task only (not a claimable ownership row).
    registerOwnedDispatch({ runId, terminalHandle, taskId, clientKey: ck });
    return { ok: true, claimed: false };
  }
  const bound = dispatchRegistry.bindOwner(id, {
    status,
    runId: runId || null,
    taskId: taskId || null,
    terminalHandle: terminalHandle || null,
    clientKey: ck,
    agent,
    worktree,
    name,
    dispatchedAt: extra.dispatchedAt || new Date().toISOString(),
    lastActivityAt: extra.lastActivityAt || new Date().toISOString(),
    emptyWindowsConsecutive: 0,
    ...extra,
  });
  if (!bound.ok) {
    // Refused locally: nothing reached the durable store either.
    return { ...bound, durable: false, conflict: false };
  }
  registerOwnedDispatch({
    runId,
    dispatchId: id,
    terminalHandle,
    taskId,
    clientKey: ck,
  });
  const row = dispatchRegistry.listOwnershipBindings().find((b) => b.dispatchId === id);
  const persisted = row ? await persistOwnershipBindings([row]) : { ok: false, conflicts: [], durable: [] };
  const conflict = persisted.conflicts.includes(id);
  return {
    ...bound,
    durable: persisted.ok === true && persisted.durable.includes(id),
    conflict,
    // The merged durable row as the signed-store transaction accepted it.
    durableRow: persisted.merged?.[id] || null,
  };
}

/** Persist an owner-checked release so a restart never restores it as running. */
async function persistReleaseTransition(dispatchId) {
  const id = dispatchId != null ? String(dispatchId).trim() : '';
  if (!id) return null;
  const row = dispatchRegistry.listOwnershipBindings().find((b) => b.dispatchId === id);
  if (!row || row.status !== 'released') return null;
  return persistOwnershipBindings([{ ...row, releasedAt: row.releasedAt || new Date().toISOString() }]);
}

/**
 * Keychain counters became per-directory in this release. On the first start
 * after upgrading a checkout that already used the Keychain signer, carry the
 * old unscoped floor over to the bridge's own live stores (only these two
 * paths, never a --home backup) so an older correctly signed copy cannot be
 * accepted as fresh. A store whose floor could not be carried over is blocked
 * for this process: not loaded, not written (fail closed).
 */
const legacyFloorBlocked = adoptLegacySeqFloors(storeSigner, [SENDER_PIN_STORE, OWNERSHIP_STORE], {
  log,
  warn: (m) => console.error(m),
});

/** The store signer, unless this store is blocked; null means fail closed. */
function signerFor(file) {
  return legacyFloorBlocked.has(file) ? null : storeSigner;
}

/** Protocol-3 helper conversations (design §§4–6). */
const isolatedLauncher = createIsolatedLauncher({ runSeed: sudoSeedWorkerCreds });

// Top-level await is valid in this ESM module; hydrate before accepting traffic.
await loadPersistedPins();
const _ownershipHydrated = await loadPersistedOwnership();
if (_ownershipHydrated > 0) {
  console.error(`orca-bridge: restored ${_ownershipHydrated} durable dispatch ownership binding(s)`);
}

/**
 * Reconcile protocol-3 rows with helper state (design §5 "Launch view"). The
 * only write is provisioning/running -> release_pending, and only on a terminal
 * helper decision or a confirmed generation change, never on `none`.
 * @returns {Promise<Map<string, string>>} dispatchId -> view
 */
async function reconcileLaunchViews(rows) {
  const views = new Map();
  const toPersist = [];
  for (const row of rows) {
    if (!row || !row.launchGen || !row.launchId) continue;
    const v = isolatedLauncher.view(row);
    views.set(String(row.dispatchId), v.view);
    if (v.persist) {
      const next = dispatchRegistry.upsert(row.dispatchId, { lifecycle: v.persist });
      if (next) toPersist.push(String(row.dispatchId));
    }
  }
  if (toPersist.length) {
    const changed = dispatchRegistry.listOwnershipBindings().filter((b) => toPersist.includes(b.dispatchId));
    try {
      await persistOwnershipBindings(changed);
    } catch { /* retried with the next ownership write */ }
  }
  return views;
}

if (_ownershipHydrated > 0) {
  try {
    await reconcileLaunchViews(dispatchRegistry.listOwnershipBindings());
  } catch (e) {
    console.error('WARN: launch reconciliation failed:', e.message);
  }
}

/** Marker so we do not double-append the worker_done contract to specs. */
const WORKER_CONTRACT_MARKER = '<!-- orca-bridge-worker-contract -->';
const WORKER_CONTRACT_BLOCK =
  `${WORKER_CONTRACT_MARKER}\n` +
  'On completion: emit exactly one worker_done with --outcome succeeded|failed and a concise 3-sentence body. ' +
  'Do not close the terminal yourself — the coordinator releases it.\n' +
  'For a blocking coordinator answer use orchestration ask (not send --type escalation + check). ' +
  'Escalation notifies the coordinator; a bridge dual-routes reply onto dispatch:<id> so worker check can see it.\n';

/**
 * Append the supervised completion contract unless already present.
 * Coordinator briefs can omit the boilerplate; bridge enforces it.
 */
function withWorkerContract(spec) {
  const s = String(spec || '').trim();
  if (!s) return s;
  if (s.includes(WORKER_CONTRACT_MARKER)) return s;
  return `${s}\n\n${WORKER_CONTRACT_BLOCK}`;
}


// versionGte / parseSemver live in lib/runtime-guard.mjs (unit-tested).


/** Long discipline docs for coordinators (also generated into COORDINATOR.md). */
function coordinatorGuide() {
  return buildCoordinatorGuide({ version: VERSION, minVersion: MIN_BRIDGE_VERSION });
}

const TOKEN = process.env.ORCA_BRIDGE_TOKEN || '';
if (!TOKEN || TOKEN.length < 16) {
  console.error('FATAL: set ORCA_BRIDGE_TOKEN (>=16 chars), e.g. `openssl rand -hex 32`');
  process.exit(1);
}
const HINDSIGHT_URL = new URL(process.env.HINDSIGHT_URL || 'http://127.0.0.1:8888');
const startedAt = Date.now();
/** Lazy runtime probe cache (NAS-246) — TTL'd status for dispatch/await/release. */
const runtimeProbeCache = createRuntimeProbeCache();


// Public origin for OAuth discovery/endpoints. Set to the Funnel host.
// When unset, endpoints are built from the request Host header.
// See docs/design.md#public-origin-and-open-redirect.
const PUBLIC_ORIGIN = (process.env.ORCA_BRIDGE_PUBLIC_ORIGIN || '').replace(/\/$/, '');
// Allowed post-authorize redirect prefixes (open-redirect protection).
const REDIRECT_ALLOW = (process.env.ORCA_BRIDGE_REDIRECT_ALLOW || 'https://hyperagent.com/')
  .split(',').map((s) => s.trim()).filter(Boolean);

// --- OAuth 2.0 (PKCE) state -------------------------------------------------
// Bridge is its own authorization server + resource server. A human enters the
// master token on /authorize (browser, not the MCP client settings form).
// Hyperagent gets a separate revocable access token. Issued tokens persist so
// a bridge restart does not force re-pairing. See docs/design.md#oauth-and-session-auth.
const TOKEN_STORE = path.join(os.homedir(), '.orca-bridge-tokens.json');
const AUTH_CODE_TTL_MS = 5 * 60_000;
const authCodes = new Map(); // code -> {codeChallenge, method, redirectUri, clientId, expiresAt}
let issuedTokens = new Set();
// Streamable HTTP sessions (Mcp-Session-Id). After initialize the client sends
// the id on every request; some clients omit Authorization on GET SSE — a
// valid session alone is enough for auth (see authenticate / docs/design.md#sessions).
const sessions = new Map(); // id -> { createdAt, lastSeen, authKind }
try {
  if (fs.existsSync(TOKEN_STORE)) issuedTokens = new Set(JSON.parse(fs.readFileSync(TOKEN_STORE, 'utf8')));
} catch { /* empty / unreadable store */ }
function persistTokens() {
  try {
    // Ownership-preserving write: if this process is root (upgrade script,
    // migration) the store must stay owned by the service user, otherwise the
    // unit silently loses read+write on its own tokens (NAS-241).
    const res = writeFilePreservingOwner(TOKEN_STORE, JSON.stringify([...issuedTokens]), {
      mode: STATE_FILE_MODE,
    });
    if (res.chownError) {
      console.error(`WARN: token store owner not restored (${res.chownError}); ` +
        `run \`chown\` back to the service user or clients will need to re-authorize`);
    }
  } catch (e) { console.error('WARN: cannot persist tokens:', e.message); }
}
function pruneCodes() {
  const now = Date.now();
  for (const [c, v] of authCodes) if (v.expiresAt < now) authCodes.delete(c);
}
function newSessionId() {
  return b64url(randomBytes(18));
}
function touchSession(id) {
  const s = sessions.get(id);
  if (!s) return null;
  if (Date.now() - s.createdAt > SESSION_TTL_MS) {
    sessions.delete(id);
    return null;
  }
  s.lastSeen = Date.now();
  return s;
}
function pruneSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.createdAt > SESSION_TTL_MS || now - s.lastSeen > SESSION_TTL_MS) sessions.delete(id);
  }
}
function sessionIdFrom(req) {
  const h = req.headers['mcp-session-id'];
  if (typeof h === 'string' && h) return h.trim();
  if (Array.isArray(h) && h[0]) return String(h[0]).trim();
  return '';
}
function headerHas(req, name) {
  const v = req.headers[name];
  if (v == null) return false;
  if (Array.isArray(v)) return v.some((x) => String(x).trim() !== '');
  return String(v).trim() !== '';
}
/** Access log without secrets: method, path (token redacted), auth/accept/session flags. */
function logRequest(req, extra = '') {
  if (!DEBUG_REQ) return;
  const raw = (req.url || '/').split('?')[0];
  const pathLog = raw.replace(/^\/t\/[^/]+/, '/t/<token>');
  const accept = String(req.headers['accept'] || '');
  const acceptShort = accept
    ? accept.split(',').map((s) => s.trim().split(';')[0]).filter(Boolean).slice(0, 4).join(',')
    : '-';
  const sid = sessionIdFrom(req);
  const bits = [
    req.method || '?',
    pathLog,
    `auth=${headerHas(req, 'authorization') ? '1' : '0'}`,
    `sid=${sid ? '1' : '0'}`,
    `accept=${acceptShort}`,
  ];
  if (extra) bits.push(extra);
  log(bits.join(' '));
}
function redirectAllowed(uri) {
  try { return REDIRECT_ALLOW.some((p) => uri.startsWith(p)); } catch { return false; }
}
function originFor(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  return `${proto}://${host}`;
}

// --- Resolve orca binary (Orca docs rule) -----------------------------------
// ORCA_CLI_COMMAND if set; else on Linux outside an Orca terminal → orca-ide
// (bare `orca` on Linux is the GNOME screen reader); else → orca.
// See docs/design.md#orca-binary-resolution.
function orcaBinary() {
  return ORCA_BINARY.command;
}

// --- CLI transport: runOrcaCli contract from orca_terminal.mjs --------------
// Never throws on non-zero exit; failed spawn is spawnError (error.code string),
// CLI exit is a number. See docs/design.md#envelope-parsing-quirks.
async function runOrca(args, { timeoutMs = DEFAULT_TIMEOUT_MS, cwd, signal = currentRequestSignal() } = {}) {
  try {
    const { stdout, stderr } = await execFile(orcaBinary(), args, {
      timeout: Math.min(timeoutMs, MAX_TIMEOUT_MS),
      maxBuffer: MAX_BUFFER,
      cwd: cwd || process.env.HOME,
      ...(signal ? { signal } : {}),
      ...(ORCA_CHILD_ENV ? { env: ORCA_CHILD_ENV } : {}),
    });
    return { code: 0, stdout: stdout || '', stderr: stderr || '' };
  } catch (error) {
    if (typeof error?.code === 'string') {
      return { code: null, stdout: error.stdout || '', stderr: error.stderr || '', spawnError: error.code };
    }
    return {
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: error?.stdout || '',
      stderr: error?.stderr || '',
      timedOut: error?.killed === true || undefined,
    };
  }
}

// --- Parse --json envelope: lib/envelope.mjs (shared with --doctor) ---------

function tail(s) {
  const str = String(s || '');
  return str.length > MAX_OUTPUT_CHARS ? `…[truncated ${str.length - MAX_OUTPUT_CHARS} chars]…` + str.slice(-MAX_OUTPUT_CHARS) : str;
}

function describeRun(run, wantJson) {
  const out = {
    exitCode: run.code,
    spawnError: run.spawnError,
    timedOut: run.timedOut,
  };
  if (run.spawnError === 'ENOENT') {
    out.ok = false; // never read a launch failure as success
    out.error = `orca CLI not found (binary: ${orcaBinary()})`;
    return out;
  }
  // One health decision, shared with --doctor (lib/envelope.mjs).
  const verdict = classifyStatusRun(run, { wantJson });
  if (wantJson) {
    const body = findEnvelopeBody(run.stdout);
    if (body) {
      // Envelope is authoritative over the process exit code.
      out.envelope = body;
      out.ok = verdict.ok;
      if (run.stderr) out.stderrTail = tail(run.stderr);
      return out;
    }
    out.envelopeMissing = true; // broken transport or a command without envelopes
  }
  out.ok = verdict.ok;
  out.stdout = tail(run.stdout);
  out.stderr = tail(run.stderr);
  return out;
}

/** True when argv requests JSON (`--json`, `--json=true`, `--json=`). */
function argvWantsJson(args) {
  if (!Array.isArray(args)) return false;
  for (const a of args) {
    const tok = String(a);
    if (tok === '--json') return true;
    if (tok.startsWith('--json=')) return true;
  }
  return false;
}

/**
 * NAS-252 output parity: human stdout cannot be structurally walked.
 * Inject --json on spawn for commands whose responses may carry foreign content
 * so applyOwnershipListRedaction always sees an envelope/JSON body.
 */
function ensureWalkableCliArgv(args) {
  if (!Array.isArray(args)) return args;
  if (argvWantsJson(args)) return args;
  return [...args, '--json'];
}


/**
 * NAS-248/250: strip foreign PTY content from action=cli responses.
 * Recursive content-key redaction (preview/scrollback/…) on any node whose
 * terminal handle is not proven owned. Mutates `described` in place.
 * Never call from runJson internals (resolveSenderTerminal needs full inventory).
 *
 * @param {object} described
 * @param {string[]} [_args] retained for call-site compatibility; ignored
 * @param {Iterable<string>|Set<string>} [ownedHandles]
 */
function applyCliOwnershipRedaction(described, _args, ownedHandles) {
  if (!described || typeof described !== 'object') return described;
  const owned =
    ownedHandles ??
    listOwnedTerminalHandles(currentClientKey(), {
      dispatchRegistry,
      clientOwnership,
      senderCaches,
      coordinatorHandles,
    });
  return applyOwnershipListRedaction(described, owned);
}



/**
 * Lazy runtime/version gate for dispatch/await/release (NAS-246).
 * Uses TTL cache so waves do not re-probe every call.
 * Throws RuntimeGuardError with code/reason/recovery.
 */
/** True when a runOrca result ended because the request signal aborted it. */
function probeWasCancelled(run) {
  return run?.spawnError === 'ABORT_ERR' || currentRequestSignal()?.aborted === true;
}

async function ensureRuntimeReady({ force = false } = {}) {
  // Bridge process version is local — always check, no I/O.
  assertRuntimeReady({ version: VERSION, minVersion: MIN_BRIDGE_VERSION });

  if (!force) {
    const cached = runtimeProbeCache.get();
    if (cached) {
      assertRuntimeReady({ version: VERSION, minVersion: MIN_BRIDGE_VERSION, probe: cached });
      return cached;
    }
  }

  const run = await runOrca(['status', '--json'], { timeoutMs: 15_000 });
  if (probeWasCancelled(run)) {
    // The caller went away: this says nothing about the runtime. Never cache it.
    const err = new Error('request cancelled');
    err.name = 'AbortError';
    throw err;
  }
  const probe = describeRun(run, true);
  // Cache both success and failure briefly so a dead runtime does not stampede.
  runtimeProbeCache.set(probe);
  assertRuntimeReady({ version: VERSION, minVersion: MIN_BRIDGE_VERSION, probe });
  return probe;
}

/** Best-effort map RuntimeGuardError (or unknown) to a structured tool result. */
function runtimeGuardRejection(err) {
  if (err instanceof RuntimeGuardError) return err.toJSON();
  return {
    ok: false,
    error: {
      code: 'runtime_unavailable',
      message: String(err?.message || err),
      reason: String(err?.message || err),
      recovery: `Retry once; if it persists, ${HEALTH_DIAGNOSTICS_HINT}`,
    },
    next: { action: 'diagnose', detail: 'Unexpected runtime error before supervised action.' },
  };
}

/** Prefer structured runtime_unavailable when a step shows a dead CLI/runtime. */
function maybeDeadRuntime(described, ctx = {}) {
  if (!isDeadRuntimeSignal(described)) return null;
  return deadRuntimeFailure(described, ctx);
}


// --- Helpers: orchestration envelopes ---------------------------------------
function envOk(described) {
  return described && described.ok === true && described.envelope;
}
function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] != null && obj[k] !== '') return obj[k];
  }
  return undefined;
}
function msgType(m) {
  return String(pick(m, 'type', 'messageType', 'kind') || '').toLowerCase();
}

/**
 * NAS-239: after a successful non-question orchestration reply, dual-route the
 * body onto dispatch:<id>. Orca's native reply targets the worker terminal
 * handle with type=status; workers with an active Dispatch read dispatch:<id>.
 * Question answers already land on dispatch via question_threads — skip those.
 */
async function dualRouteNonQuestionReply(argv, replyDescribed) {
  const parsed = parseOrchestrationReplyArgv(argv);
  if (!parsed || !parsed.ok) return null;
  if (!replyDescribed || replyDescribed.ok === false) return null;
  const env = replyDescribed.envelope || {};
  if (env.ok === false) return null;
  if (replyEnvelopeIsQuestionAnswer(env)) {
    return { skipped: true, reason: 'question_answer_already_on_dispatch' };
  }

  const result = env.result && typeof env.result === 'object' ? env.result : env;
  const replyMessage = result.message || result;

  // Prefer payload/dispatch on the original escalation (inbox / worker-show).
  let originalMessage = null;
  try {
    const inbox = await runJson(
      ['orchestration', 'inbox', '--full', '--limit', '100', '--json'],
      { timeoutMs: 20_000 },
    );
    const messages =
      inbox.envelope?.result?.messages ||
      inbox.envelope?.messages ||
      inbox.envelope?.result ||
      [];
    if (Array.isArray(messages)) {
      originalMessage =
        messages.find((m) => pick(m, 'id', 'messageId', 'message_id') === parsed.id) || null;
    }
  } catch {
    /* best-effort */
  }

  let workers = [];
  try {
    const listed = await runJson(['orchestration', 'worker-list', '--json'], { timeoutMs: 20_000 });
    workers =
      listed.envelope?.result?.workers ||
      listed.envelope?.workers ||
      [];
    if (!Array.isArray(workers)) workers = [];
  } catch {
    workers = [];
  }

  const dispatchId = resolveWorkerDispatchId({
    originalMessage,
    replyMessage,
    workers,
  });
  if (!dispatchId) {
    return {
      skipped: true,
      reason: 'dispatch_id_unresolved',
      reply_to: pick(replyMessage, 'to_handle', 'to') || null,
      original_id: parsed.id,
    };
  }

  // If native reply already targeted dispatch:<id>, do not double-send.
  const nativeTo = String(pick(replyMessage, 'to_handle', 'to') || '');
  if (nativeTo === `dispatch:${dispatchId}` || nativeTo === dispatchId) {
    return { skipped: true, reason: 'native_reply_already_on_dispatch', dispatchId };
  }

  const subject =
    pick(replyMessage, 'subject', 'title') ||
    (originalMessage
      ? `Re: ${pick(originalMessage, 'subject', 'title') || 'escalation'}`
      : 'Re: escalation');
  const threadId =
    pick(replyMessage, 'thread_id', 'threadId') ||
    pick(originalMessage || {}, 'thread_id', 'threadId', 'id') ||
    parsed.id;
  const body =
    parsed.body != null
      ? parsed.body
      : pick(replyMessage, 'body', 'text', 'content') || '';
  const runId =
    parsed.run ||
    pick(replyMessage, 'run_id', 'runId') ||
    pick(originalMessage || {}, 'run_id', 'runId') ||
    null;
  const from =
    parsed.from ||
    pick(replyMessage, 'from_handle', 'from') ||
    null;

  const sendArgv = buildEscalationReplyFollowupSendArgv({
    dispatchId,
    body,
    subject,
    threadId,
    runId,
    from: from && String(from).startsWith('run:') ? null : from,
  });
  const sendDescribed = await runJson(sendArgv, { timeoutMs: 30_000 });
  return {
    dual_routed: sendDescribed.ok !== false && sendDescribed.envelope?.ok !== false,
    dispatchId,
    send: sendDescribed.envelope || sendDescribed,
    reason: 'worker_dispatch_mailbox',
  };
}

function staleFromDescribed(described, ackId) {
  const env = described?.envelope || {};
  const err = env.error || {};
  return explainStaleDeliveryError({
    ackId,
    errorCode: err.code,
    errorMessage: err.message || err.code,
  });
}



/**
 * Resolve a live terminal handle the headless bridge can use as orchestration
 * sender/consumer. Orca 1.4.173 rejects run-create/task-create/dispatch/run-use
 * without ORCA_TERMINAL_HANDLE or --from; check needs --terminal.
 *
 * Per-client durable sender pin (handle is identity, not tab title).
 * Shell TUIs rewrite --title to "user@host: path", so title re-discovery would
 * create a second tab mid-wave and fence task-create (regression on 0.2.11).
 * Order: trust pin → revalidate pin → env → title best-effort → create once.
 */
const withSenderResolveLock = createSerialLockMap();

/**
 * Sender resolution can create a coordinator tab and persist its pin, and it
 * is reached from health (no orch lock) as well as from orch actions. One
 * resolution per client at a time, detached from the caller's cancel, so two
 * cold calls never create two tabs and a cancel never strands a half-made one.
 */
async function resolveSenderTerminal(opts = {}) {
  const clientKey = currentClientKey();
  // A mailbox request resolved its sender once; every later lookup in it
  // (run-use, the check's --terminal) uses that same one (review 5, B5).
  const pinned = requestContext.getStore()?.mailboxSender;
  if (pinned && opts.force !== true) return { handle: pinned, source: 'request', clientKey };
  const signal = currentRequestSignal();
  return withSenderResolveLock(clientKey, () => {
    // A caller cancelled while queued never starts discovery (it could
    // create a coordinator tab nobody asked for any more). Once started, it
    // runs to completion so a created tab is always pinned.
    if (signal?.aborted) throw requestCancelledError();
    const plan = senderPinPlan(senderCaches.get(clientKey), {
      force: opts.force === true,
      now: Date.now(),
      ttlMs: SENDER_CACHE_TTL_MS,
    });
    const run = () => resolveSenderTerminalUnshared(opts);
    if (plan.mode === 'trust_cache') return runDetachedFromCancel(run);
    // Discovery may create a tab: serialize it across bridge processes of
    // this user too, so two cold processes never both create one. Waiting for
    // that lock stays cancellable; once it is held, a cancelled caller never
    // starts discovery, and the pin another process just wrote is reloaded
    // first so this one reuses its tab instead of creating another.
    return withFileLock(senderLockPath(clientKey), async () => {
      if (signal?.aborted) throw requestCancelledError();
      await reloadPersistedPin(clientKey);
      return runDetachedFromCancel(run);
    }, { timeoutMs: 90_000, signal });
  });
}

/** Adopt the durable pin for clientKey if another process wrote a newer one. */
async function reloadPersistedPin(clientKey) {
  const signer = signerFor(SENDER_PIN_STORE);
  if (!signer) return;
  try {
    const res = await readSignedJsonFile(SENDER_PIN_STORE, signer);
    if (!res.ok) return;
    const v = res.payload && typeof res.payload === 'object' ? res.payload[clientKey] : null;
    if (!v || typeof v.handle !== 'string' || !v.handle) return;
    const cached = senderCaches.get(clientKey);
    if (cached?.handle === v.handle) return;
    senderCaches.set(clientKey, { handle: v.handle, at: 0, source: 'persisted', title: v.title || undefined });
    rememberCoordinatorHandle(v.handle);
  } catch {
    /* keep the in-memory view; discovery revalidates it */
  }
}

function senderLockPath(clientKey) {
  const h = createHash('sha256').update(String(clientKey), 'utf8').digest('hex').slice(0, 16);
  return path.join(os.homedir(), `.orca-bridge-sender-${h}.lock`);
}

function requestCancelledError() {
  const err = new Error('request cancelled');
  err.name = 'AbortError';
  return err;
}

/**
 * Repo the client last dispatched into, per client. A coordinator tab created
 * later goes there (after ORCA_BRIDGE_DEFAULT_REPO), never into whatever
 * project `worktree list` happens to show first.
 */
const senderRepoHints = new Map();

function noteSenderRepoHint(clientKey, repo, kind = 'repo') {
  const r = String(repo || '').trim();
  if (r) senderRepoHints.set(clientKey, { selector: r, kind });
}

/** Worktree selector for a new coordinator tab, or null (with the reason). */
async function coordinatorPlacement(clientKey) {
  const hint = senderRepoHints.get(clientKey) || { selector: '', kind: 'repo' };
  let repos = [];
  if (!DEFAULT_REPO && hintNeedsRepoList(hint.selector, hint.kind)) {
    const rl = await runJson(['repo', 'list', '--json'], { timeoutMs: 20_000, injectSender: false });
    repos = envOk(rl) ? (rl.envelope?.result?.repos || []) : [];
  }
  return coordinatorWorktreeSelector({ defaultRepo: DEFAULT_REPO, hintRepo: hint.selector, hintKind: hint.kind, repos });
}

async function resolveSenderTerminalUnshared({ force = false, create = true } = {}) {
  const clientKey = currentClientKey();
  const clientTitle = senderTitleForClient(SENDER_TERMINAL_TITLE, clientKey);
  const cached = senderCaches.get(clientKey);
  const plan = senderPinPlan(cached, {
    force,
    now: Date.now(),
    ttlMs: SENDER_CACHE_TTL_MS,
  });

  if (plan.mode === 'trust_cache') {
    return {
      handle: plan.handle,
      source: `${plan.source || cached?.source || 'cache'}+cache`,
      clientKey,
      title: cached?.title || clientTitle,
    };
  }

  async function accept(handle, source) {
    if (!handle) return null;
    const show = await runJson(
      ['terminal', 'show', '--terminal', handle, '--json'],
      { timeoutMs: 15_000, injectSender: false },
    );
    if (!envOk(show)) return null;
    const term = show.envelope?.result?.terminal || show.envelope?.result || {};
    if (term.connected === false || term.orphaned === true) return null;
    if (term.writable === false) return null;
    rememberCoordinatorHandle(handle);
    const title = term.title || clientTitle;
    senderCaches.set(clientKey, {
      handle,
      at: Date.now(),
      source,
      title,
    });
    // Persist so bridge restart reuses the same handle (keeps run binding).
    if (source === 'created' || source === 'pinned' || source === 'persisted' || source === 'title' || source === 'env' || source === 'env-shared' || source === 'title-suffix') {
      await persistSenderPin(clientKey, { handle, title, source });
    }
    return {
      handle,
      source,
      title,
      clientKey,
    };
  }

  // Durable pin: re-show the same handle after TTL. Never create a sibling while pin lives.
  if (plan.mode === 'revalidate_pin' && plan.handle) {
    const hit = await accept(plan.handle, 'pinned');
    if (hit) return hit;
    // Pin dead (closed/orphaned) — drop and resolve fresh.
    senderCaches.delete(clientKey);
  }

  if (shouldUseSharedSenderPin(clientKey, { senderEnv: SENDER_ENV, senderShared: SENDER_SHARED })) {
    const hit = await accept(SENDER_ENV, SENDER_SHARED ? 'env-shared' : 'env');
    if (hit) return hit;
  }

  const list = await runJson(['terminal', 'list', '--json'], {
    timeoutMs: 20_000,
    injectSender: false,
  });
  const terminals = envOk(list)
    ? (list.envelope?.result?.terminals || []).filter(
      (t) => t?.handle && t.connected !== false && t.writable !== false && !t.orphaned,
    )
    : [];

  // Best-effort title match only when we have no live pin (titles are often rewritten).
  const byExactTitle = terminals.find((t) => String(t.title || '') === clientTitle);
  if (byExactTitle) {
    const hit = await accept(byExactTitle.handle, 'title');
    if (hit) return hit;
  }
  // Suffix match: oauth/sid short id still visible in title if Orca preserved any of it.
  const short = clientKey.replace(/^(oauth|sid):/, '').slice(0, 10);
  if (short && clientTitle !== SENDER_TERMINAL_TITLE) {
    const bySuffix = terminals.find((t) => String(t.title || '').includes(short));
    if (bySuffix) {
      const hit = await accept(bySuffix.handle, 'title-suffix');
      if (hit) return hit;
    }
  }
  if (clientTitle === SENDER_TERMINAL_TITLE) {
    const byBase = terminals.find((t) => String(t.title || '').includes(SENDER_TERMINAL_TITLE));
    if (byBase) {
      const hit = await accept(byBase.handle, 'title');
      if (hit) return hit;
    }
  }

  // A read-only caller (health) only discovers; the coordinator tab is made
  // by the first orchestration call, which knows the repository in play.
  if (!create) return null;

  // No discovery of random live terminals (mechanism A root cause: mid-wave recreate).
  // Create a durable coordinator shell tab dedicated to this client — once, then pin.
  // Placement: ORCA_BRIDGE_DEFAULT_REPO, else the repo this client dispatches
  // into. Never the first worktree Orca lists (an unrelated project).
  const placement = await coordinatorPlacement(clientKey);
  if (!placement) {
    throw new Error(
      'no_sender_terminal: no coordinator tab yet and no repository to create it in. ' +
      'Dispatch with repo (it is created there), set ORCA_BRIDGE_DEFAULT_REPO, ' +
      `or set ORCA_BRIDGE_SENDER_TERMINAL=term_… (title ${clientTitle}).`,
    );
  }
  const worktreeSel = placement.selector;
  log(`creating coordinator tab ${clientTitle} in ${worktreeSel} (${placement.source})`);

  const created = await runJson(
    [
      'terminal', 'create',
      '--worktree', worktreeSel,
      '--title', clientTitle,
      '--json',
    ],
    { timeoutMs: 60_000, injectSender: false },
  );
  if (!envOk(created)) {
    throw new Error(
      `no_sender_terminal: create ${clientTitle} failed: ` +
      JSON.stringify(created.envelope?.error || created.error || created),
    );
  }
  const cr = created.envelope?.result || {};
  const handle =
    pick(cr, 'handle') ||
    pick(cr.terminal, 'handle') ||
    pick(cr, 'agentTerminalHandle') ||
    '';
  if (!handle) {
    throw new Error('no_sender_terminal: terminal create returned no handle');
  }
  rememberCoordinatorHandle(handle);
  senderCaches.set(clientKey, {
    handle,
    at: Date.now(),
    source: 'created',
    title: clientTitle,
  });
  await persistSenderPin(clientKey, { handle, title: clientTitle, source: 'created' });
  return { handle, source: 'created', clientKey, title: clientTitle };
}

/**
 * Inject sender identity for headless orchestration argv.
 * - mutations: --from <handle>
 * - check: --terminal <handle> (consumer identity; --from is invalid)
 */
async function withSender(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return argv;
  if (argv[0] !== 'orchestration') return argv;
  const sub = argv[1];
  const needsFrom = ORCH_FROM_CMDS.has(sub);
  // NAS-252 r7 P0: inbox must hit the same pin path as check (spawn path, not just helper).
  const needsTerminal = sub === 'check' || sub === 'inbox';
  if (!needsFrom && !needsTerminal) return argv;

  const sender = await resolveSenderTerminal();
  return injectSenderArgv(argv, sender.handle);
}

async function runJson(argv, { timeoutMs, cwd, injectSender = true } = {}) {
  let finalArgv = argv;
  if (injectSender && Array.isArray(argv) && argv[0] === 'orchestration') {
    try {
      finalArgv = await withSender(argv);
    } catch (e) {
      const sub = argv[1];
      if (ORCH_FROM_CMDS.has(sub) || sub === 'check' || sub === 'inbox') {
        return {
          ok: false,
          envelope: {
            ok: false,
            error: {
              code: 'no_sender_terminal',
              message: String(e?.message || e),
            },
          },
          error: String(e?.message || e),
        };
      }
    }
  }
  const run = await runOrca(finalArgv, { timeoutMs, cwd });
  return describeRun(run, true);
}

function autoName(prefix = 'ha') {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Snapshot terminal preview/tail for inject liveness. */
async function terminalSnapshot(handle) {
  const show = await runJson(['terminal', 'show', '--terminal', handle, '--json'], { timeoutMs: 20_000 });
  const read = await runJson(
    ['terminal', 'read', '--terminal', handle, '--limit', '80', '--json'],
    { timeoutMs: 20_000 },
  );
  const term = show.envelope?.result?.terminal || show.envelope?.result || {};
  const readTerm = read.envelope?.result?.terminal || read.envelope?.result || {};
  const preview = String(term.preview || '');
  const tail = Array.isArray(readTerm.tail) ? readTerm.tail.join('\n') : String(readTerm.text || '');
  const blob = `${preview}\n${tail}`;
  const turnsMatch = blob.match(/Turns:\s*(\d+)/i);
  const toolsMatch = blob.match(/Tool calls:\s*(\d+)/i);
  const turns = turnsMatch ? Number(turnsMatch[1]) : null;
  const toolCalls = toolsMatch ? Number(toolsMatch[1]) : null;
  const busyHint =
    /Waiting for response|Run Web search|Run tool|thinking|Compacting|Working|tool-call|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/i.test(blob);
  const idlePrompt =
    /Enter:send/i.test(blob) &&
    !busyHint &&
    (turns === 0 || turns === null) &&
    (toolCalls === 0 || toolCalls === null);
  const lastOutputAt = term.lastOutputAt || null;
  const title = String(term.title || term.name || readTerm.title || readTerm.name || '');
  return {
    ok: envOk(show),
    title,
    preview: preview.slice(-800),
    tailTail: tail.slice(-1200),
    turns,
    toolCalls,
    busyHint,
    idlePrompt,
    lastOutputAt,
    connected: term.connected === true,
    writable: term.writable === true,
  };
}

function looksWorking(snap) {
  if (!snap) return false;
  if (snap.busyHint) return true;
  if (typeof snap.turns === 'number' && snap.turns > 0) return true;
  if (typeof snap.toolCalls === 'number' && snap.toolCalls > 0) return true;
  return false;
}

/**
 * If inject did not land in TUI (common for grok: accepted but Turns:0 idle),
 * push the task text via terminal send + Enter, with worker_done recovery trailer.
 * There is no `--submit` flag. A shell target submits on the first `--enter`;
 * a Grok TUI draft buffer needs a following empty-text `--enter` (see below).
 */
async function ensureInjectLanded({ handle, taskId, dispatchId, spec, agent, workerCapability = null, gate = null, launchId = null, briefAck = null }) {
  // Isolated dispatch: ONE gate read decides each send (design §5 step 7):
  // exact provisioning -> send, exact running (brief-ack recorded) -> skip,
  // anything else -> stop.
  const decide = async () => {
    if (typeof gate !== 'function') return { send: true };
    const g = await gate();
    if (!g || !g.ok) return { stop: g?.reason || 'gate_failed' };
    return g.row && g.row.lifecycle === 'running' ? { skip: true } : { send: true };
  };
  const settleMs = Number(process.env.ORCA_BRIDGE_INJECT_SETTLE_MS || 10_000);
  const probes = [];
  await sleep(Math.min(Math.max(settleMs, 3_000), 25_000));
  let snap = await terminalSnapshot(handle);
  probes.push({ phase: 'post-inject', ...snap, working: looksWorking(snap) });

  if (looksWorking(snap)) {
    return { recovered: false, landed: true, probes };
  }

  // Still idle — send recovery prompt (spec + ids + worker_done contract)
  const capLine = workerCapability
    ? `Worker capability file is at /run/orca-mcp/worker-caps/${launchId || '<launchId>'}.json (uid 994, 0600). Use orca orchestration send as documented.\n`
    : '';
  const recovery =
    `${spec}\n\n` +
    `[coordinator inject-recovery] Dispatch inject may not have landed in this TUI (idle Turns:0). ` +
    `Treat this message as live task input.\n` +
    `task_id: ${taskId}\n` +
    `dispatch_id: ${dispatchId || '(unknown)'}\n` +
    `agent: ${agent}\n` +
    capLine +
    `When finished, send exactly one worker_done (do not paste a shell one-liner).\n` +
    `# example: orca orchestration send --from ${handle} --type worker_done --subject "done" --body "three sentences" ` +
    `--task-id ${taskId}` +
    (dispatchId ? ` --dispatch-id ${dispatchId}` : '') +
    ` --outcome succeeded --json\n` +
    `On failure use --outcome failed. Do not close the terminal.` +
    (briefAck ? `\n${briefAck}` : '');

  // Wait for idle readiness before send
  const idleWait = await runJson(
    ['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '30000', '--json'],
    { timeoutMs: 45_000 },
  );

  let d = await decide();
  if (d.skip) return { recovered: false, landed: true, probes, alreadyDelivered: true };
  if (d.stop) return { recovered: false, landed: false, probes, gateFailed: d.stop };
  const sendRes = await runJson(
    buildTerminalSendArgv({ handle, text: recovery, enter: true }),
    { timeoutMs: 30_000 },
  );
  // Grok TUI draft buffer needs a second empty --enter (verified live
  // 2026-08-15); harmless when the first already submitted.
  await sleep(800);
  d = await decide();
  if (d.skip) return { recovered: true, landed: true, probes, alreadyDelivered: true };
  if (d.stop) return { recovered: true, landed: false, probes, gateFailed: d.stop };
  const enterRes = await runJson(
    buildTerminalSendArgv({ handle, text: '', enter: true }),
    { timeoutMs: 15_000 },
  );

  await sleep(5_000);
  snap = await terminalSnapshot(handle);
  probes.push({
    phase: 'post-recovery',
    ...snap,
    working: looksWorking(snap),
    idleWaitOk: envOk(idleWait),
    sendOk: envOk(sendRes),
    enterOk: envOk(enterRes),
    send: sendRes.envelope?.result || null,
  });

  return {
    recovered: true,
    landed: looksWorking(snap) || envOk(sendRes),
    probes,
  };
}

/**
 * The HTTP listen port, resolved once with the server's own precedence
 * (--port, then PORT, then 8787): the listener and the worker relay address
 * always agree (the installer reads the unit the same way).
 */
function resolveListenPort(argv = process.argv, env = process.env) {
  const i = argv.indexOf('--port');
  return i > -1 ? Number(argv[i + 1]) : Number(env.PORT || 8787);
}
const LISTEN_PORT = resolveListenPort();
/** The port the HTTP listener actually bound (set once listening; port 0 = ephemeral). */
let BOUND_PORT = null;

function workerBridgeOrigin() {
  // HTTP mode: this process is the relay, at the port it actually bound.
  // stdio mode: the relay is the separate HTTP bridge (ORCA_BRIDGE_PORT, PORT, 8787).
  const port = STDIO_MODE
    ? Number(process.env.ORCA_BRIDGE_PORT || process.env.PORT || 8787)
    : (BOUND_PORT || LISTEN_PORT);
  if (Number.isInteger(port) && port > 0 && port < 65536) {
    return `http://127.0.0.1:${port}`;
  }
  return DEFAULT_BRIDGE_ORIGIN;
}

async function sudoSeedWorkerCreds() {
  await execFile('sudo', ['-n', SEED_HELPER, 'seed']);
}


/**
 * Provisional launches by worker terminal handle (design §5 step 2): kept
 * apart from the ownership sets, so conflict adoption never drops them.
 * @type {Map<string, { gen: string, launchId: string, clientKey: string }>}
 */
const provisionalLaunches = new Map();

/**
 * Completed handle-only releases of provisional launches, per client: the
 * launch identity is dropped on success, so a retry after a lost reply is
 * answered from here instead of "not owned" (design §10).
 * @type {Map<string, { at: number, result: object }>}
 */
const completedProvisionalReleases = new Map();
const COMPLETED_PROVISIONAL_TTL_MS = 24 * 3600 * 1000;
const COMPLETED_PROVISIONAL_MAX = 256;

function provisionalReleaseKey(clientKey, handle) {
  return `${clientKey}\u0000${handle}`;
}

const PROVISIONAL_RELEASES_FILE = path.join(AUDIT_DIR, 'provisional-releases.json');

/** Shared with other bridge processes and restarts (bridge-owned, 0600). */
function loadProvisionalReleases() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROVISIONAL_RELEASES_FILE, 'utf8'));
    for (const [k, v] of Object.entries(raw || {})) {
      if (v && Number.isFinite(v.at) && v.result && typeof v.result === 'object' && !completedProvisionalReleases.has(k)) {
        completedProvisionalReleases.set(k, { at: v.at, result: v.result });
      }
    }
  } catch { /* missing or unreadable: nothing remembered */ }
}

/**
 * Read, prune, merge and write in one transaction under the repo's
 * holder-aware lock (lib/file-lock.mjs: reclaimed only when its holder is
 * provably dead, never by age). Returns false when the record was not saved.
 */
function rememberProvisionalRelease(clientKey, handle, result) {
  try {
    fs.mkdirSync(AUDIT_DIR, { recursive: true, mode: 0o700 });
    return withFileLockSync(`${PROVISIONAL_RELEASES_FILE}.lock`, () => {
      // A fresh snapshot of the file itself: only a missing file is empty; any
      // other read or parse error fails the save (never erase others' answers).
      let saved = {};
      try {
        saved = JSON.parse(fs.readFileSync(PROVISIONAL_RELEASES_FILE, 'utf8'));
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e;
      }
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('provisional release record is not an object');
      const now = Date.now();
      const entries = Object.entries(saved).filter(([, v]) =>
        v && Number.isFinite(v.at) && now - v.at <= COMPLETED_PROVISIONAL_TTL_MS && v.result && typeof v.result === 'object');
      const key = provisionalReleaseKey(clientKey, handle);
      const kept = entries.filter(([k]) => k !== key).slice(-(COMPLETED_PROVISIONAL_MAX - 1));
      kept.push([key, { at: now, result }]);
      const tmp = `${PROVISIONAL_RELEASES_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(Object.fromEntries(kept)));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, PROVISIONAL_RELEASES_FILE);
      const dfd = fs.openSync(AUDIT_DIR, 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      completedProvisionalReleases.clear();
      for (const [k, v] of kept) completedProvisionalReleases.set(k, v);
      return true;
    });
  } catch (e) {
    console.error(`WARN: provisional release record not saved (${e?.code || e?.message || e})`);
    return false;
  }
}

function completedProvisionalRelease(clientKey, handle) {
  loadProvisionalReleases();
  const v = completedProvisionalReleases.get(provisionalReleaseKey(clientKey, handle));
  if (!v || Date.now() - v.at > COMPLETED_PROVISIONAL_TTL_MS) return null;
  return v.result;
}

function provisionalLaunchFor(handle, clientKey = currentClientKey()) {
  const p = handle ? provisionalLaunches.get(String(handle)) : null;
  return p && p.clientKey === clientKey ? p : null;
}

function provisionalHandlesFor(clientKey = currentClientKey()) {
  const out = [];
  for (const [h, p] of provisionalLaunches) if (p.clientKey === clientKey) out.push(h);
  return out;
}

/**
 * Written by deploy/linux/install-worker-uid.sh at the protocol-3 cutover;
 * only an operator removes it (to run deliberately without isolation).
 */
const UPGRADE_MARKER = '/var/lib/orca-mcp/isolation-required';

/** True on a Linux host whose installer recorded a protocol-3 cutover. */
function hostRequiresIsolation() {
  if (process.platform !== 'linux') return false;
  try {
    fs.lstatSync(UPGRADE_MARKER);
    return true;
  } catch (e) {
    return e?.code !== 'ENOENT'; // only a confirmed absence allows it
  }
}

function readBootId() {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Pre-effect admission for an isolated dispatch (design §1.1): nothing is
 * created unless this passes. Pins generation G for the whole dispatch.
 */
async function isolatedDispatchAdmission(agent) {
  const plannedMode = shouldWrapAgentLaunch(agent, WORKER_ISOLATION) ? 'isolated-command' : 'legacy-agent';
  let wrapperStat = null;
  try {
    const st = fs.lstatSync(WORKER_ISOLATION.launchWrapper);
    wrapperStat = { uid: st.uid, mode: st.mode, isFile: st.isFile() };
  } catch {
    wrapperStat = null;
  }
  const base = { agent, cfg: WORKER_ISOLATION, plannedMode, wrapperStat };
  const fixed = isolatedDispatchPreflight({ ...base, staticOnly: true });
  if (!fixed.ok) return fixed;
  try {
    await sudoSeedWorkerCreds();
  } catch {
    /* not a decision: current.json decides */
  }
  const current = isolatedLauncher.currentGeneration();
  const res = isolatedDispatchPreflight({ ...base, current, bootId: readBootId() });
  if (!res.ok) return res;
  return { ok: true, gen: current.gen };
}

/** The live ownership row of D is still exactly this launch's binding. */
function isolatedBindingIntact(dispatchId, { handle, clientKey, gen, launchId }) {
  const row = dispatchRegistry.get?.(dispatchId) ??
    dispatchRegistry.listOwnershipBindings().find((b) => b.dispatchId === dispatchId);
  return Boolean(row &&
    row.clientKey === clientKey &&
    String(row.terminalHandle || '') === String(handle) &&
    String(row.launchId || '') === launchId &&
    String(row.launchGen || '') === gen);
}

/**
 * All verified durable ownership rows by dispatch id; null when the store is
 * unreadable or unverifiable (a missing store is an empty map).
 * @returns {Promise<Map<string, object>|null>}
 */
async function readDurableOwnershipRows() {
  const signer = signerFor(OWNERSHIP_STORE);
  if (!signer) return null;
  try {
    const res = await readSignedJsonFile(OWNERSHIP_STORE, signer);
    if (!res.ok) return res.reason === SIGNED_STORE_MISSING ? new Map() : null;
    const rows = Array.isArray(res.payload?.bindings) ? res.payload.bindings : (Array.isArray(res.payload) ? res.payload : []);
    const out = new Map();
    for (const b of rows) if (b && b.dispatchId != null) out.set(String(b.dispatchId), b);
    return out;
  } catch {
    return null;
  }
}

/** The durable ownership row of D (signed store), or null. */
async function readDurableOwnershipRow(dispatchId) {
  const rows = await readDurableOwnershipRows();
  return rows ? rows.get(String(dispatchId)) || null : null;
}

/** Launch-identity fields that must all match for a durable row to be this launch. */
function sameLaunchIdentity(row, { clientKey, handle, taskId, gen, launchId }) {
  return Boolean(row &&
    row.clientKey === clientKey &&
    String(row.terminalHandle || '') === String(handle) &&
    String(row.taskId || '') === String(taskId) &&
    String(row.launchGen || '') === String(gen) &&
    String(row.launchId || '') === String(launchId));
}

/**
 * The durable row of D checked against the launch this bridge holds (design
 * §5 gate). state: ok | missing | mismatch | lifecycle | unknown. Only ok
 * permits a send or a success reply; unknown (store unreadable) never does.
 */
async function durableLaunchBinding(dispatchId, expect, lifecycles = ['provisioning', 'running']) {
  const rows = await readDurableOwnershipRows();
  if (!rows) return { state: 'unknown', row: null };
  const row = rows.get(String(dispatchId)) || null;
  if (!row) return { state: 'missing', row: null };
  if (!sameLaunchIdentity(row, expect)) return { state: 'mismatch', row };
  if (!lifecycles.includes(row.lifecycle)) return { state: 'lifecycle', row };
  return { state: 'ok', row };
}

/** Identity of a durable row, in durableLaunchBinding's terms. */
function launchIdentityOf(row) {
  return { clientKey: row.clientKey, handle: row.terminalHandle, taskId: row.taskId, gen: row.launchGen, launchId: row.launchId };
}

/**
 * A brief-ack arrived for D (design §5 step 8): move a committed,
 * provisioning launch to running, through the durable store. Works in any
 * bridge process (the relay may not be the dispatching bridge). The local
 * registry follows only after the durable row reads back as running.
 * @returns {Promise<{ matched: boolean, retry?: boolean, reason?: string, lifecycle?: string }>}
 *   matched: the ack carries this launch's nonce; retry: it did, but running
 *   could not be recorded (the caller answers retryable, not success).
 */
/** The signed claims name exactly this durable binding (launch, client, tab, task, dispatch). */
function claimsMatchRow(claims, row, id) {
  const same = (a, b) => a != null && b != null && String(a) === String(b);
  return Boolean(row) && same(claims.launchId, row.launchId) && same(claims.gen, row.launchGen) &&
    same(claims.clientKey, row.clientKey) && same(claims.terminalHandle, row.terminalHandle) &&
    same(claims.taskId, row.taskId) && same(claims.dispatchId, id);
}

/**
 * Before a relayed brief-ack is forwarded to the mailbox: the binding must be
 * verified exactly, or the ack is never forwarded (so no other reader can
 * take a rejected ack as delivery evidence).
 * @returns {Promise<{ forward: boolean, status?: number, error?: string }>}
 */
async function briefAckPrecheck(claims, body) {
  if (parseBriefAck(body) == null) return { forward: true }; // not an ack: an ordinary heartbeat
  const rows = await readDurableOwnershipRows();
  if (!rows) return { forward: false, status: 503, error: 'brief_ack_not_recorded' };
  const id = String(claims.dispatchId || '');
  const row = rows.get(id);
  if (!row || !claimsMatchRow(claims, row, id)) return { forward: false, status: 503, error: 'brief_ack_not_recorded' };
  if (typeof row.briefNonceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(row.briefNonceDigest)) {
    return { forward: false, status: 503, error: 'brief_ack_not_recorded' };
  }
  if (!briefAckMatches(body, row.briefNonceDigest, sha256Hex)) return { forward: false, status: 409, error: 'brief_ack_mismatch' };
  return { forward: true };
}

async function confirmBriefDelivery(dispatchId, body, claims = null) {
  const id = String(dispatchId || '');
  if (!id) return { matched: false };
  const rows = await readDurableOwnershipRows();
  if (!rows) {
    // Unverifiable store: whether the nonce matches is unknown too, so only a
    // well-formed ack is answered as retryable.
    return parseBriefAck(body) ? { matched: true, retry: true, reason: 'store_unavailable' } : { matched: false };
  }
  const row = rows.get(id);
  const wellFormed = parseBriefAck(body) != null;
  // From the relay (claims of an admitted launch): a well-formed ack whose
  // binding cannot be verified is retryable, never an ordinary heartbeat.
  if (!row || !row.launchGen || !row.launchId || !row.clientKey) {
    return claims && wellFormed ? { matched: true, retry: true, reason: 'binding_missing' } : { matched: false };
  }
  if (claims) {
    // The signed claims must name exactly this durable binding: launch,
    // client, worker tab and task (dispatch id is the lookup key).
    if (!claimsMatchRow(claims, row, id)) return wellFormed ? { matched: true, retry: true, reason: 'binding_other_launch' } : { matched: false };
    if (wellFormed && (typeof row.briefNonceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(row.briefNonceDigest))) {
      return { matched: true, retry: true, reason: 'nonce_digest_unverifiable' };
    }
    // A well-formed ack for another nonce is not delivery evidence; it is
    // never answered as success.
    if (wellFormed && !briefAckMatches(body, row.briefNonceDigest, sha256Hex)) {
      return { matched: true, mismatch: true, reason: 'nonce_mismatch' };
    }
  }
  if (!briefAckMatches(body, row.briefNonceDigest, sha256Hex)) return { matched: false };
  const identity = launchIdentityOf(row);
  const syncLocal = () => {
    const local = dispatchRegistry.get(id);
    if (local && sameLaunchIdentity(local, identity) && local.lifecycle === 'provisioning') {
      dispatchRegistry.upsert(id, { lifecycle: 'running' });
    }
  };
  if (row.lifecycle === 'running') {
    syncLocal();
    return { matched: true, lifecycle: 'running' };
  }
  if (row.lifecycle !== 'provisioning') return { matched: true, ended: true, lifecycle: row.lifecycle };
  const v = isolatedLauncher.view(row).view;
  if (v === 'state_unknown') return { matched: true, retry: true, reason: 'helper_state_unknown' };
  // Not committed (revoked, failed, expired): this launch can no longer run.
  if (v !== 'possibly_started') return { matched: true, ended: true, lifecycle: row.lifecycle, view: v };
  let persisted = null;
  try {
    persisted = await persistOwnershipBindings([{ ...row, lifecycle: 'running' }]);
  } catch (e) {
    persisted = { ok: false, error: String(e?.message || e) };
  }
  const after = await durableLaunchBinding(id, identity, ['running']);
  if (after.state === 'lifecycle' && after.row && after.row.lifecycle !== 'provisioning') {
    return { matched: true, ended: true, lifecycle: after.row.lifecycle };
  }
  if (after.state !== 'ok') {
    return { matched: true, retry: true, reason: persisted?.ok ? `readback_${after.state}` : (persisted?.reason || persisted?.error || 'write_failed') };
  }
  syncLocal();
  return { matched: true, lifecycle: 'running' };
}

/**
 * Stop an isolated dispatch (design §5 "Stop"): revoke (G, L), close the tab
 * independently, record the failure on a row this dispatch bound, and say
 * exactly what is known.
 */
async function stopIsolatedDispatch({
  stage, error, gen, launchId, handle, dispatchId = null, rowBound = false, sawCommitted = false,
  runId, taskId, worktreePath = null, steps, extra = {},
}) {
  const clientKey = currentClientKey();
  const revoke = await isolatedLauncher.revoke({ gen, launchId, sawCommitted });
  steps.push({ step: 'worker-capability-revoke', ok: revoke.ok, outcome: revoke.outcome, cleanup: revoke.cleanup });

  let close = { ok: false, code: 'no_handle' };
  if (handle) {
    const deps = {
      dispatchRegistry, clientOwnership, senderCaches, coordinatorHandles,
      ownedHandles: provisionalLaunchFor(handle, clientKey) ? [handle] : [],
    };
    const pre = preflightCloseHandle(handle, rowBound ? dispatchId : null, clientKey, deps);
    if (!pre.ok) {
      close = { ok: false, code: 'not_owned' };
    } else {
      const closeRes = await runJson(['terminal', 'close', '--terminal', handle, '--json'], { timeoutMs: 30_000 });
      const code = extractCloseCode(closeRes);
      const gone = isAlreadyGoneClose(code, closeRes);
      close = { ok: Boolean(envOk(closeRes) || closeRes?.ok === true || gone), code: code || null, already_gone: gone };
    }
    steps.push({ step: 'worker-terminal-close', ...close });
  }

  const launchOutcome = revoke.launch_outcome;
  // Record the failure only on the row this dispatch bound, and only while it
  // is still exactly that binding (conflict adoption may have replaced it).
  if (rowBound && dispatchId && isolatedBindingIntact(dispatchId, { handle, clientKey, gen, launchId })) {
    dispatchRegistry.upsert(dispatchId, {
      // Revoked and closed is a completed teardown; anything less needs a release.
      lifecycle: revoke.ok && close.ok ? 'released' : 'failed',
      stop: { launch_outcome: launchOutcome, revoked: revoke.ok, closed: close.ok },
    });
    const row = dispatchRegistry.listOwnershipBindings().find((b) => b.dispatchId === dispatchId);
    if (row) {
      try {
        await persistOwnershipBindings([row]);
      } catch { /* retried with the next ownership write */ }
    }
  }

  // An abandoned bind may still have landed (an in-flight or ambiguous
  // write). If the durable store holds exactly this launch's tuple, record the
  // teardown on it; a different winner is never touched.
  if (!rowBound && dispatchId) {
    try {
      const identity = { clientKey, handle, taskId, gen, launchId };
      // Submitted unconditionally and decided inside the store transaction: a
      // write of this bind still being signed is either already durable (and
      // gets the teardown) or filtered as abandoned when it runs. Written only
      // over the exact tuple of this launch, never creating or replacing a row.
      const teardown = {
        lifecycle: revoke.ok && close.ok ? 'released' : 'failed',
        stop: { launch_outcome: launchOutcome, revoked: revoke.ok, closed: close.ok },
      };
      await ownershipPersister.updateExisting(
        (cur) => ({ ...cur, ...teardown }),
        (cur) => sameLaunchIdentity(cur, identity) && cur.lifecycle !== 'released',
        dispatchId,
      );
      // The local copy of the abandoned bind follows: never live, never owned
      // for release advice (the provisional handle stays for cleanup retries).
      const local = dispatchRegistry.get(String(dispatchId));
      if (local && sameLaunchIdentity(local, identity)) dispatchRegistry.upsert(String(dispatchId), teardown);
    } catch { /* the launch view (revoked helper state) still shows release_pending */ }
  }

  let next;
  if (launchOutcome === 'not_started' && close.ok) {
    next = { action: 'safe_to_redispatch', detail: 'The worker never started and its terminal is closed. Dispatch again.' };
  } else if (!revoke.ok || !close.ok) {
    const selector = rowBound && dispatchId ? { dispatch_id: dispatchId } : (provisionalLaunchFor(handle, clientKey) ? { terminal_handle: handle } : null);
    next = selector
      ? {
          action: 'release_to_retry_cleanup',
          ...selector,
          detail: `Cleanup is incomplete (revoke: ${revoke.outcome}, close: ${close.ok ? 'ok' : close.code}). ` +
            `Call orca { action:"release", ${rowBound ? `dispatchId:"${dispatchId}"` : `terminalHandle:"${handle}"`} } to retry. ` +
            (launchOutcome === 'possibly_started' ? 'The worker may have started. ' : '') + 'Do not dispatch this task again until cleanup succeeds.',
        }
      : {
          action: 'manual_close',
          terminal_handle: handle || null,
          detail: 'Automated cleanup is unavailable (no binding for this launch survives). Close the worker terminal by hand.',
        };
  } else {
    next = {
      action: 'report',
      detail: 'The capability is revoked and the terminal is closed, but the worker possibly started before that. ' +
        'Check the task for partial effects before dispatching it again.',
    };
  }

  return {
    ok: false,
    stage,
    error,
    run_id: runId,
    task_id: taskId,
    launch_id: launchId,
    dispatch_id: dispatchId || null,
    terminal_handle: handle || null,
    worktree: worktreePath,
    launch_outcome: launchOutcome,
    revoke: { ok: revoke.ok, outcome: revoke.outcome, cleanup: revoke.cleanup ?? null },
    close: { ok: close.ok, code: close.code ?? null },
    orca_dispatch: dispatchId ? 'left_open' : 'none',
    worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
    ...extra,
    steps,
    next,
  };
}

/**
 * Isolated dispatch after the worker tab exists (design §5 steps 3–8): bind,
 * install the capability or stop, inject only through the gate, then mark the
 * launch running. Every failure goes through stopIsolatedDispatch.
 */
async function dispatchIsolatedWorker({
  launch, handle, runId, taskId, spec, agent, worktree, name, repo, worktreePath, worktreeId,
  workerLaunchCommand, steps,
}) {
  const { gen, launchId, clientKey } = launch;
  // The brief nonce: only in brief text sent below; the row keeps its digest.
  const briefNonce = randomBytes(16).toString('hex');
  let briefAck = '';
  let dispatchId = null;
  let rowBound = false;
  let sawCommitted = false;
  const stop = (stage, error, extra = {}) => stopIsolatedDispatch({
    stage, error, gen, launchId, handle, dispatchId, rowBound, sawCommitted,
    runId, taskId, worktreePath, steps, extra,
  });

  // 3) Orca dispatch, bound before the agent starts; the preamble is delivered later.
  const dispRes = await runJson(
    ['orchestration', 'dispatch', '--task', taskId, '--to', handle, '--return-preamble', '--json'],
    { timeoutMs: 60_000 },
  );
  steps.push({ step: 'dispatch-bind', isolated: true, ...dispRes });
  const dr = dispRes.envelope?.result || {};
  dispatchId = envOk(dispRes) ? (pick(dr.dispatch, 'id') || pick(dr, 'dispatchId', 'dispatch_id') || null) : null;
  const dispatchPreamble = pick(dr, 'preamble') || '';
  if (!dispatchId) return stop('dispatch-bind', 'dispatch (pre-inject bind) failed');
  if (!isSafeCapId(String(dispatchId)) || !isSafeCapId(String(taskId))) {
    dispatchId = String(dispatchId);
    return stop('dispatch-bind', 'dispatch or task id has an unsupported format');
  }
  dispatchId = String(dispatchId);
  briefAck = briefAckInstruction(briefNonce, dispatchId);

  // 4) Durable ownership bind carrying the launch identity; confirm the merged row.
  const bind = await bindOwnedDispatch({
    runId,
    dispatchId,
    terminalHandle: handle,
    taskId,
    status: 'running',
    agent,
    worktree: worktreePath || null,
    name: name || null,
    clientKey,
    extra: {
      workerIsolation: true,
      workerCapabilityMinted: false,
      lifecycle: 'provisioning',
      launchId,
      launchGen: gen,
      briefNonceDigest: sha256Hex(briefNonce),
    },
  });
  const durableRow = bind.durableRow;
  const confirmed = Boolean(bind.ok && bind.created && !bind.conflict && durableRow &&
    durableRow.clientKey === clientKey &&
    String(durableRow.terminalHandle || '') === String(handle) &&
    String(durableRow.taskId || '') === String(taskId) &&
    String(durableRow.launchId || '') === launchId &&
    String(durableRow.launchGen || '') === gen &&
    durableRow.lifecycle === 'provisioning');
  steps.push({ step: 'ownership-bind', ok: confirmed, created: bind.created ?? null, conflict: bind.conflict ?? null, durable: bind.durable ?? null });
  if (!confirmed) {
    // Never write to a row this bind did not create, and never let a queued
    // copy of this abandoned bind reach the store later.
    ownershipPersister.forget(dispatchId, (r) => String(r.launchId || '') === launchId && String(r.launchGen || '') === gen);
    rowBound = false;
    return stop('ownership-bind', bind.ok === false ? `ownership bind refused (${bind.reason || 'unknown'})` : 'durable ownership bind not confirmed');
  }
  rowBound = true;

  // 5–6) Mint, install, read the outcome.
  let capability;
  try {
    capability = mintWorkerCapability({
      dispatchId, taskId, terminalHandle: handle, clientKey, gen, launchId,
    }, WORKER_ISOLATION.hmacSecret);
  } catch (e) {
    return stop('worker-capability', `mint failed: ${String(e?.message || e)}`);
  }
  const envBlock = workerCapabilityEnv({ capability, bridgeOrigin: workerBridgeOrigin() });
  const inst = await isolatedLauncher.install({
    gen, launchId, dispatchId, taskId, capability,
    bridgeOrigin: envBlock.ORCA_WORKER_BRIDGE_ORIGIN,
    orchHelper: envBlock.ORCA_WORKER_ORCH_HELPER,
    terminalHandle: handle,
  });
  steps.push({ step: 'worker-capability-install', ok: inst.ok, outcome: inst.outcome, detail: inst.receipt?.detail ?? inst.detail ?? null });
  if (!inst.ok) return stop('worker-capability', `capability not installed (${inst.outcome})`, { install: { outcome: inst.outcome } });
  sawCommitted = true;
  dispatchRegistry.upsert(dispatchId, { workerCapabilityMinted: true });
  // Durable provenance that the helper bound D to this launch (release by D
  // relies on it). A failed write only means release closes the tab instead.
  {
    const mintedRow = dispatchRegistry.listOwnershipBindings().find((b) => b.dispatchId === dispatchId);
    if (mintedRow) {
      try {
        await persistOwnershipBindings([mintedRow]);
      } catch { /* retried with the next ownership write */ }
    }
  }

  const identity = { clientKey, handle, taskId, gen, launchId };
  // Admitted by the helper, still this binding locally, and exactly this
  // launch in the durable store. Unknown is a closed gate.
  const gate = async () => {
    const a = isolatedLauncher.admitted(gen, launchId);
    if (!a.ok) return a;
    if (!isolatedBindingIntact(dispatchId, { handle, clientKey, gen, launchId })) return { ok: false, reason: 'binding_changed' };
    const d = await durableLaunchBinding(dispatchId, identity);
    if (d.state !== 'ok') return { ok: false, reason: `durable_${d.state}`, row: d.row };
    return { ok: true, row: d.row };
  };

  // Agent TUI up?
  const waitRes = await runJson(
    ['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '60000', '--json'],
    { timeoutMs: 90_000 },
  );
  steps.push({ step: 'tui-idle', ...waitRes });
  const tuiSnap = await terminalSnapshot(handle);
  const tui = looksLikeAgentTui(tuiSnap);
  steps.push({ step: 'agent-tui', ok: tui.ok, reason: tui.reason || null, title: tuiSnap.title || '' });
  if (!tui.ok) return stop('agent-tui', `isolated agent TUI did not come up (${tui.reason || 'not_agent'})`, { agent_tui: tui });

  // 7) Brief (preamble, or the spec when Orca returned none) + brief-ack
  // line: gated before each of its two sends.
  {
    const briefText = `${dispatchPreamble || spec}\n\n${briefAck}`;
    let g = await gate();
    if (!g.ok) return stop('injection-gate', `injection gate closed (${g.reason})`);
    if (g.row.lifecycle !== 'provisioning') return stop('injection-gate', `unexpected lifecycle before the brief (${g.row.lifecycle})`);
    const preSend = await runJson(
      buildTerminalSendArgv({ handle, text: briefText, enter: true }),
      { timeoutMs: 30_000 },
    );
    // Same two-send rule as inject recovery (Grok TUI draft buffer).
    await sleep(800);
    g = await gate();
    if (!g.ok) return stop('injection-gate', `injection gate closed (${g.reason})`);
    // Already acknowledged: the brief was submitted, no extra Enter.
    const preEnter = g.row.lifecycle === 'running' ? { ok: true, skipped: true } : await runJson(
      buildTerminalSendArgv({ handle, text: '', enter: true }),
      { timeoutMs: 15_000 },
    );
    steps.push({ step: 'dispatch-preamble-send', ok: envOk(preSend), enterOk: envOk(preEnter), preamble_len: dispatchPreamble.length });
  }

  let injectRecovery = { recovered: false, landed: true, probes: [], skipped: false };
  if (process.env.ORCA_BRIDGE_INJECT_RECOVERY === '0') {
    injectRecovery = { recovered: false, landed: null, probes: [], skipped: true };
  } else {
    try {
      injectRecovery = await ensureInjectLanded({
        handle, taskId, dispatchId, spec, agent, workerCapability: capability, gate, launchId, briefAck,
      });
      steps.push({ step: 'inject-liveness', recovered: injectRecovery.recovered, landed: injectRecovery.landed, gate: injectRecovery.gateFailed || null });
    } catch (e) {
      steps.push({ step: 'inject-liveness', error: String(e?.message || e) });
      injectRecovery = { recovered: false, landed: false, probes: [], error: String(e?.message || e) };
    }
    if (injectRecovery.gateFailed) return stop('injection-gate', `injection gate closed (${injectRecovery.gateFailed})`);
  }

  // 8) Delivery evidence = a brief-ack with this launch's nonce, recorded by
  // the relay (possibly another bridge process) in the durable store.
  const ackDeadline = Date.now() + Number(process.env.ORCA_BRIDGE_BRIEF_ACK_WAIT_MS || 30_000);
  let durable = await durableLaunchBinding(dispatchId, identity);
  while (durable.state === 'ok' && durable.row.lifecycle === 'provisioning' && Date.now() < ackDeadline) {
    await sleep(1_000);
    durable = await durableLaunchBinding(dispatchId, identity);
  }
  steps.push({ step: 'brief-ack', ok: durable.state === 'ok' && durable.row.lifecycle === 'running', durable: durable.state, lifecycle: durable.row?.lifecycle || null });

  // Both success replies are derived from the current launch and the exact
  // durable binding; anything else (missing, changed, unreadable) stops.
  const gFinal = await gate();
  if (!gFinal.ok) return stop('injection-gate', `launch no longer admitted (${gFinal.reason})`);
  const delivered = gFinal.row.lifecycle === 'running';
  if (delivered) dispatchRegistry.upsert(dispatchId, { lifecycle: 'running' });

  if (!delivered) {
    return {
      ok: true,
      stage: 'started_unconfirmed',
      run_id: runId,
      task_id: taskId,
      dispatch_id: dispatchId,
      launch_id: launchId,
      agent,
      terminal_handle: handle,
      worktree: worktreePath,
      worktree_id: worktreeId,
      client_key: clientKey,
      launch_outcome: 'possibly_started',
      worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
      worker_launch_command: workerLaunchCommand,
      worker_capability_minted: true,
      worker_capability_file: capFilePath(launchId),
      steps,
      next: {
        action: 'inspect_terminal',
        detail:
          'The worker is admitted and the brief was sent, but the worker has not acknowledged it (brief-ack). ' +
          'Look at the worker terminal: if the brief is sitting in the compose box, submit it there. ' +
          'Do not dispatch again and do not resend the brief. Delivery stays unconfirmed until the brief-ack arrives; ' +
          'release this dispatchId to stop the worker.',
        run_id: runId,
        dispatch_id: dispatchId,
        terminal_handle: handle,
      },
    };
  }

  return {
    ok: true,
    stage: 'ready',
    run_id: runId,
    task_id: taskId,
    dispatch_id: dispatchId,
    launch_id: launchId,
    agent,
    worktree_mode: worktree,
    name: name || null,
    repo: repo || null,
    terminal_handle: handle,
    worktree: worktreePath,
    worktree_id: worktreeId,
    injected: false,
    inject_recovered: injectRecovery.recovered === true,
    inject_landed: injectRecovery.landed,
    client_key: clientKey,
    worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
    worker_launch_command: workerLaunchCommand,
    worker_capability_minted: true,
    // The capability is a 994:994 0600 file; never echoed to coordinators.
    worker_capability_len: capability.length,
    worker_capability_file: capFilePath(launchId),
    next: {
      action: 'await',
      detail:
        `Poll: orca { action:"await", runId, waitMs:${AWAIT_WINDOW.maxMs} }. Empty/timeout = continue. ` +
        'worker_done -> orca { action:"release", dispatchId, terminalHandle }. ' +
        'Stuck TUI: terminal send --interrupt on the worker handle.',
      run_id: runId,
      dispatch_id: dispatchId,
      terminal_handle: handle,
    },
  };
}

/**
 * Supervised start for bridge/Hyperagent (CLI outside agent terminal).
 *
 * `orchestration worker-start` returns selector_not_found from bare shell cwd
 * (e.g. $HOME). Working path verified on this host:
 *   run-create → task-create → worktree create --agent → terminal wait tui-idle
 *   → orchestration dispatch --inject → terminal send --enter → liveness probe
 *   → optional send --text … --enter + empty --enter recovery (TUI draft buffer)
 */
async function dispatchWorker(args = {}) {

  try {
    await ensureRuntimeReady();
  } catch (e) {
    return runtimeGuardRejection(e);
  }
  const rawSpec = String(args.spec || '').trim();
  if (!rawSpec) throw new Error('spec is required (worker brief)');
  // Bridge enforces worker_done contract so system prompts need not repeat it.
  const spec = withWorkerContract(rawSpec);

  const agent = String(args.agent || DEFAULT_AGENT).trim() || DEFAULT_AGENT;
  const worktree = String(args.worktree || 'new-top-level').trim();
  const allowedWt = new Set(['new-top-level', 'new-child', 'current']);
  if (!allowedWt.has(worktree)) {
    throw new Error(`worktree must be one of ${[...allowedWt].join('|')}`);
  }
  const name = String(args.name || '').trim() || (worktree === 'current' ? undefined : autoName('ha'));
  const repo = String(args.repo || DEFAULT_REPO || '').trim();
  const setup = String(args.setup || 'run').trim();
  const objective = String(args.objective || '').trim() || rawSpec.slice(0, 200);
  const baseBranch = args.base_branch != null ? String(args.base_branch).trim() : '';
  const runIdProvided = args.run_id != null && String(args.run_id).trim() !== '';
  let runId = runIdProvided ? String(args.run_id).trim() : '';
  // Worker isolation: admission before ANY effect (design §1.1). Pins the
  // helper generation G and the launch id L for the whole dispatch.
  let launch = null;
  // A host cut over to protocol 3 never dispatches with isolation off: the
  // bridge refuses on the environment it actually received (design §9).
  if (!WORKER_ISOLATION.enabled && hostRequiresIsolation()) {
    return {
      ok: false,
      stage: 'worker-isolation-preflight',
      error: 'worker_isolation_required',
      detail: `${UPGRADE_MARKER} exists (protocol-3 cutover), but this bridge runs with ORCA_BRIDGE_WORKER_ISOLATION off.`,
      worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
      next: {
        action: 'fix',
        detail: 'Set the worker isolation environment in /etc/orca-mcp/env and restart the bridge. Nothing was created.',
      },
    };
  }
  if (WORKER_ISOLATION.enabled) {
    const adm = await isolatedDispatchAdmission(agent);
    if (!adm.ok) {
      return {
        ok: false,
        stage: 'worker-isolation-preflight',
        error: adm.code,
        detail: adm.error,
        worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
        next: {
          action: 'fix',
          detail: 'Worker isolation is on but this host cannot start an isolated worker. No run, task, worktree or terminal was created.',
        },
      };
    }
    launch = { gen: adm.gen, launchId: newLaunchId(), clientKey: currentClientKey() };
  }

  // A coordinator tab this dispatch has to create goes into this repo.
  noteSenderRepoHint(currentClientKey(), repo, worktree === 'current' ? 'worktree' : 'repo');

  const steps = [];

  // 1) Run
  if (!runId) {
    const created = await runJson(
      ['orchestration', 'run-create', '--objective', objective, '--json'],
      { timeoutMs: 60_000 },
    );
    steps.push({ step: 'run-create', ...created });
    if (!envOk(created)) {
      const dead = maybeDeadRuntime(created, { stage: 'run-create' });
      if (dead) return { ...dead, steps };
      return {
        ok: false,
        stage: 'run-create',
        error: 'run-create failed',
        steps,
        next: {
          action: 'fix',
          detail: `Check Orca runtime / orchestration experimental. ${HEALTH_DIAGNOSTICS_HINT}`,
        },
      };
    }
    runId = pick(created.envelope?.result?.run, 'id') || pick(created.envelope?.result, 'runId', 'id');
    if (!runId) {
      return { ok: false, stage: 'run-create', error: 'run id missing in envelope', steps };
    }
    // run-create already injects --from our pin; remember bind for await/ack.
    try {
      const s = await resolveSenderTerminal();
      markRunBound(runId, s.handle);
    } catch { /* pin resolve failed later stages will surface */ }
  } else {
    // Wave continuation: rebind THIS client's durable sender to the existing run
    // before task-create. Without run-use, a re-resolved --from that is not bound
    // to the run fails with consumer_fenced (mid-wave recreate regression).
    const useRes = await runJson(
      ['orchestration', 'run-use', '--id', runId, '--json'],
      { timeoutMs: 30_000 },
    );
    steps.push({ step: 'run-use', ...useRes });
    if (!envOk(useRes) && useRes.envelope?.error?.code !== 'already_bound') {
      const code = useRes.envelope?.error?.code || useRes.error || 'run-use failed';
      return {
        ok: false,
        stage: 'run-use',
        run_id: runId,
        error: code,
        steps,
        next: {
          action: 'retry_or_new_wave',
          detail:
            'Could not bind this client sender to the wave runId. Retry dispatch once; ' +
            'if sender was recreated (bridge <0.2.12), restart bridge 0.2.12+ and keep the same runId.',
        },
      };
    }
    try {
      const s = await resolveSenderTerminal();
      markRunBound(runId, s.handle);
    } catch { /* ignore */ }
  }

  // 2) Task (spec includes auto-appended worker_done contract)
  const taskRes = await runJson(
    ['orchestration', 'task-create', '--spec', spec, '--run', runId, '--json'],
    { timeoutMs: 60_000 },
  );
  steps.push({ step: 'task-create', ...taskRes });
  if (!envOk(taskRes)) {
    return {
      ok: false,
      stage: 'task-create',
      run_id: runId,
      error: 'task-create failed',
      steps,
    };
  }
  const taskId =
    pick(taskRes.envelope?.result?.task, 'id') ||
    pick(taskRes.envelope?.result, 'taskId', 'id');
  if (!taskId) {
    return { ok: false, stage: 'task-create', run_id: runId, error: 'task id missing', steps };
  }

  // 3) Place agent terminal
  // NAS-255: when worker isolation is active, never pass --agent to worktree
  // create (Orca would spawn as the bridge uid). Create the worktree bare, then
  // terminal create --command <wrapper agent> so the agent runs as orca-worker.
  let handle = '';
  let worktreePath = null;
  let worktreeId = null;
  let workerLaunchCommand = null;
  let launchKind = null;

  let isolationPlan;
  try {
    isolationPlan = planIsolatedAgentPlacement(
      {
        worktree,
        agent,
        name: name || autoName('ha'),
        repo: repo || '',
        setup,
        baseBranch,
        taskId,
        gen: launch?.gen,
        launchId: launch?.launchId,
      },
      WORKER_ISOLATION,
    );
  } catch (e) {
    return { ok: false, stage: 'place-agent', run_id: runId, task_id: taskId, error: String(e?.message || e), steps };
  }
  // Isolation never falls through to the bridge-uid placement (design §1.1).
  if (launch && isolationPlan.mode !== 'isolated-command') {
    return {
      ok: false,
      stage: 'place-agent',
      run_id: runId,
      task_id: taskId,
      error: 'worker_isolation_misconfigured',
      worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
      steps,
    };
  }

  if (isolationPlan.mode === 'isolated-command') {
    workerLaunchCommand = isolationPlan.launchCommand;
    if (worktree === 'current') {
      const termArgv = isolationPlan.terminalArgv;
      const termRes = await runJson(termArgv, { timeoutMs: WORKER_START_TIMEOUT_MS });
      steps.push({ step: 'terminal-create-isolated', launchCommand: workerLaunchCommand, ...termRes });
      if (!envOk(termRes)) {
        return {
          ok: false,
          stage: 'terminal-create',
          run_id: runId,
          task_id: taskId,
          error: 'terminal create (worker-uid wrapper) failed',
          worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
          steps,
        };
      }
      const tr = termRes.envelope?.result || {};
      handle =
        pick(tr, 'handle') ||
        pick(tr.terminal, 'handle') ||
        pick(tr, 'agentTerminalHandle') ||
        '';
    } else {
      if (!repo) {
        return {
          ok: false,
          stage: 'worktree-create',
          run_id: runId,
          task_id: taskId,
          error: 'repo is required for new worktree (pass repo or set ORCA_BRIDGE_DEFAULT_REPO)',
          steps,
        };
      }
      const wtArgv = isolationPlan.worktreeArgv;
      const wtRes = await runJson(wtArgv, { timeoutMs: WORKER_START_TIMEOUT_MS });
      steps.push({ step: 'worktree-create-isolated', ...wtRes });
      if (!envOk(wtRes)) {
        return {
          ok: false,
          stage: 'worktree-create',
          run_id: runId,
          task_id: taskId,
          error: 'worktree create (no --agent; worker-uid path) failed',
          steps,
        };
      }
      const wr = wtRes.envelope?.result || {};
      worktreePath = pick(wr, 'path') || pick(wr.worktree, 'path') || null;
      worktreeId = pick(wr, 'id') || null;
      const wtSel = worktreePath
        ? (String(worktreePath).startsWith('path:') ? String(worktreePath) : `path:${worktreePath}`)
        : (worktreeId ? String(worktreeId) : null);
      if (!wtSel) {
        return {
          ok: false,
          stage: 'place-agent',
          run_id: runId,
          task_id: taskId,
          error: 'isolated worktree create returned no path/id for terminal create',
          steps,
        };
      }
      if (worktreePath) {
        const expectedGitdir = inferExpectedGitdir(worktreePath);
        const harden = hardenIsolatedWorktree(worktreePath, expectedGitdir, {
          workerUser: WORKER_ISOLATION.workerUser,
          setfacl: (args) => {
            execFileSync('setfacl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
          },
        });
        steps.push({
          step: 'worktree-harden',
          ok: harden.ok,
          git: harden.git && { ok: harden.git.ok, code: harden.git.code },
          acl: harden.acl && {
            ok: harden.acl.ok,
            skipped: harden.acl.skipped,
            parentGranted: harden.acl.parentGranted,
            gitGranted: harden.acl.gitGranted,
          },
        });
        if (harden.git && harden.git.ok === false) {
          return {
            ok: false,
            stage: 'worktree-harden',
            run_id: runId,
            task_id: taskId,
            worktree: worktreePath,
            error: harden.git.message || 'isolated worktree gitdir pointer is unsafe',
            steps,
          };
        }
      }
      const termArgv = buildIsolatedTerminalCreateArgv({
        worktreeSelector: wtSel,
        name: name || autoName('ha'),
        launchCommand: workerLaunchCommand,
      });
      const termRes = await runJson(termArgv, { timeoutMs: WORKER_START_TIMEOUT_MS });
      steps.push({ step: 'terminal-create-isolated', launchCommand: workerLaunchCommand, ...termRes });
      if (!envOk(termRes)) {
        return {
          ok: false,
          stage: 'terminal-create',
          run_id: runId,
          task_id: taskId,
          error: 'terminal create (worker-uid wrapper) failed after isolated worktree',
          worktree: worktreePath,
          steps,
        };
      }
      const tr = termRes.envelope?.result || {};
      handle =
        pick(tr, 'handle') ||
        pick(tr.terminal, 'handle') ||
        pick(tr, 'agentTerminalHandle') ||
        '';
    }
  } else if (worktree === 'current') {
    if (!repo) {
      return {
        ok: false,
        stage: 'terminal-create',
        run_id: runId,
        task_id: taskId,
        error: 'worktree=current requires repo selector (or ORCA_BRIDGE_DEFAULT_REPO)',
        steps,
      };
    }
    const termArgv = [
      'terminal', 'create',
      '--worktree', repo.startsWith('path:') || repo.startsWith('id:') || repo.startsWith('name:')
        ? (repo.startsWith('path:') ? repo : repo)
        : `path:${repo}`,
      '--title', name || autoName('ha'),
      '--command', agent,
      '--json',
    ];
    // Prefer path: for bare absolute paths
    if (!repo.includes(':') && repo.startsWith('/')) {
      termArgv[termArgv.indexOf('--worktree') + 1] = `path:${repo}`;
    }
    const termRes = await runJson(termArgv, { timeoutMs: WORKER_START_TIMEOUT_MS });
    steps.push({ step: 'terminal-create', ...termRes });
    if (!envOk(termRes)) {
      return {
        ok: false,
        stage: 'terminal-create',
        run_id: runId,
        task_id: taskId,
        error: 'terminal create failed',
        steps,
      };
    }
    const tr = termRes.envelope?.result || {};
    handle =
      pick(tr, 'handle') ||
      pick(tr.terminal, 'handle') ||
      pick(tr, 'agentTerminalHandle') ||
      '';
  } else {
    if (!repo) {
      return {
        ok: false,
        stage: 'worktree-create',
        run_id: runId,
        task_id: taskId,
        error: 'repo is required for new worktree (pass repo or set ORCA_BRIDGE_DEFAULT_REPO)',
        steps,
      };
    }
    const wtArgv = [
      'worktree', 'create',
      '--name', name || autoName('ha'),
      '--agent', agent,
      '--repo', repo.includes(':') ? repo : (repo.startsWith('/') ? `path:${repo}` : repo),
      '--json',
    ];
    if (worktree === 'new-top-level') wtArgv.push('--no-parent');
    if (setup) wtArgv.push('--setup', setup);
    if (baseBranch) wtArgv.push('--base-branch', baseBranch);

    // Orca ≥1.4 starts `--agent` per the user's Chat | CLI setting; a chat
    // has no terminal to inject into, so ask for a terminal explicitly. An
    // Orca without --surface refuses it while parsing (nothing created yet):
    // retry once without it.
    let wtRes = await runJson([...wtArgv, ...AGENT_SURFACE_ARGS], { timeoutMs: WORKER_START_TIMEOUT_MS });
    if (isUnknownFlagRejection(wtRes, AGENT_SURFACE_ARGS[0])) {
      steps.push({ step: 'worktree-create', note: 'orca has no --surface; retrying without it', ok: false });
      wtRes = await runJson(wtArgv, { timeoutMs: WORKER_START_TIMEOUT_MS });
    }
    steps.push({ step: 'worktree-create', ...wtRes });
    if (!envOk(wtRes)) {
      return {
        ok: false,
        stage: 'worktree-create',
        run_id: runId,
        task_id: taskId,
        error: 'worktree create --agent failed',
        steps,
      };
    }
    const wr = wtRes.envelope?.result || {};
    handle = worktreeCreateAgentHandle(wr);
    launchKind = worktreeCreateLaunchKind(wr);
    const loc = worktreeCreateLocation(wr);
    worktreePath = loc.path;
    worktreeId = loc.id;
  }

  if (!handle) {
    return {
      ok: false,
      stage: 'place-agent',
      run_id: runId,
      task_id: taskId,
      worktree: worktreePath,
      error: launchKind && launchKind !== 'terminal'
        ? `no agent terminal handle after create: Orca started the agent as "${launchKind}", not in a terminal`
        : 'no agent terminal handle after create',
      ...(launchKind ? { launch_kind: launchKind } : {}),
      steps,
      next: {
        action: 'fix',
        detail: 'The worktree was created but no worker terminal is attached. Retry with worktree:"current" and repo:"path:<that worktree>", ' +
          'or set Orca to start agents in a terminal. Do not dispatch into a new worktree again until this is fixed.',
      },
    };
  }

  const isolated = isolationPlan.mode === 'isolated-command';

  if (isolated) {
    // Provisional ownership of the tab, from the moment it exists (design §5 step 2).
    registerOwnedDispatch({ runId, terminalHandle: handle, taskId, clientKey: launch.clientKey });
    provisionalLaunches.set(String(handle), { gen: launch.gen, launchId: launch.launchId, clientKey: launch.clientKey });
    return dispatchIsolatedWorker({
      launch, handle, runId, taskId, spec, agent, worktree, name, repo, worktreePath, worktreeId,
      workerLaunchCommand, steps,
    });
  }

  // Legacy: wait for TUI, then dispatch --inject.
  let waitRes = null;
  let dispRes;
  waitRes = await runJson(
    ['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '60000', '--json'],
    { timeoutMs: 90_000 },
  );
  steps.push({ step: 'tui-idle', ...waitRes });
  dispRes = await runJson(
    ['orchestration', 'dispatch', '--task', taskId, '--to', handle, '--inject', '--json'],
    { timeoutMs: 60_000 },
  );
  steps.push({ step: 'dispatch-inject', ...dispRes });
  // Runtime `--inject` types the brief into the compose box and has no
  // Enter flag. Submit it with `terminal send --enter` (not `--submit`).
  if (envOk(dispRes)) {
    await sleep(800);
    const injectEnter = await runJson(
      buildTerminalSendArgv({ handle, enter: true }),
      { timeoutMs: 15_000 },
    );
    steps.push({ step: 'dispatch-inject-enter', ok: envOk(injectEnter) });
  }
  if (!envOk(dispRes)) {
    return {
      ok: false,
      stage: 'dispatch-inject',
      run_id: runId,
      task_id: taskId,
      terminal_handle: handle,
      worktree: worktreePath,
      error: 'dispatch --inject failed',
      steps,
    };
  }

  const dr = dispRes.envelope?.result || {};
  const dispatchId = pick(dr.dispatch, 'id') || pick(dr, 'dispatchId', 'dispatch_id');
  const workerCapability = null;
  const workerCapFile = null;

  // Skip only if ORCA_BRIDGE_INJECT_RECOVERY=0
  let injectRecovery = { recovered: false, landed: true, probes: [], skipped: false };
  if (process.env.ORCA_BRIDGE_INJECT_RECOVERY === '0') {
    injectRecovery = { recovered: false, landed: null, probes: [], skipped: true };
  } else {
    try {
      injectRecovery = await ensureInjectLanded({
        handle,
        taskId,
        dispatchId,
        spec,
        agent,
        workerCapability,
      });
      steps.push({
        step: 'inject-liveness',
        recovered: injectRecovery.recovered,
        landed: injectRecovery.landed,
        probes: injectRecovery.probes?.map((p) => ({
          phase: p.phase,
          turns: p.turns,
          toolCalls: p.toolCalls,
          busyHint: p.busyHint,
          idlePrompt: p.idlePrompt,
          working: p.working,
          sendOk: p.sendOk,
        })),
      });
    } catch (e) {
      steps.push({ step: 'inject-liveness', error: String(e?.message || e) });
      injectRecovery = { recovered: false, landed: false, probes: [], error: String(e?.message || e) };
    }
  }

  // Authoritative ownership bind at dispatch-time only (NAS-248 P0 #4).
  // await/check must never create or reassign clientKey bindings.
  const ownershipBind = await bindOwnedDispatch({
    runId,
    dispatchId: dispatchId || null,
    terminalHandle: handle,
    taskId,
    status: 'running',
    agent,
    worktree: worktreePath || null,
    name: name || null,
    extra: {
      workerIsolation: isolationPlan.mode === 'isolated-command',
      workerCapabilityMinted: Boolean(workerCapability),
    },
  });


    return {
    ok: true,
    stage: 'ready',
    run_id: runId,
    task_id: taskId,
    dispatch_id: dispatchId || null,
    agent,
    worktree_mode: worktree,
    name: name || null,
    repo: repo || null,
    terminal_handle: handle,
    worktree: worktreePath,
    worktree_id: worktreeId,
    injected: dr.injected === true,
    inject_recovered: injectRecovery.recovered === true,
    inject_landed: injectRecovery.landed,
    client_key: currentClientKey(),
    // The worker is running either way; say so when its ownership did not
    // reach the durable store, so the caller does not dispatch it again.
    ...(dispatchId && ownershipBind && ownershipBind.durable === false
      ? {
          ownership_durable: false,
          ownership_warning: ownershipBind.conflict
            ? 'worker started, but the durable ownership store binds this dispatch to a different owner or terminal; this bridge follows that binding. Do not dispatch again.'
            : (ownershipBind.ok === false
              ? 'worker started, but the ownership bind was refused; release may need the dispatching client. Do not dispatch again.'
              : 'worker started; ownership is not durable yet (retried on the next ownership write). Release still works until this bridge restarts. Do not dispatch again.'),
        }
      : {}),
    worker_isolation: workerIsolationHealth(WORKER_ISOLATION),
    worker_launch_command: workerLaunchCommand,
    worker_capability_minted: Boolean(workerCapability),
    // Capability is a 994:994 0600 file; never echoed in full to coordinators.
    worker_capability_len: workerCapability ? workerCapability.length : 0,
    worker_capability_file: workerCapFile,
    next: {
      action: 'await',
      detail:
        `Poll: orca { action:"await", runId, waitMs:${AWAIT_WINDOW.maxMs} }. Empty/timeout = continue. ` +
        'worker_done -> orca { action:"release", dispatchId, terminalHandle }. ' +
        'If inject_recovered=true, prompt was re-sent via terminal send --text … --enter plus a following empty --enter (Grok TUI draft buffer). ' +
        'Stuck TUI: terminal send --interrupt on the worker handle.',
      run_id: runId,
      dispatch_id: dispatchId || null,
      terminal_handle: handle,
    },
  };
}

/**
 * Import this client's verified bindings for the run that another bridge
 * process created after this one started (design §5). Runs before the
 * mailbox batch is partitioned, so a worker_done from such a launch is
 * classified as owned in the same call. Returns the verified durable rows, or
 * null when the store is unreadable (or not consulted: isolation off and no
 * v3 row cached).
 * @returns {Promise<Map<string, object>|null>}
 */
async function importDurableOwnership(ck, runId) {
  const durableRows = await readDurableOwnershipRows();
  if (!durableRows) return null;
  // A local v3 binding another process won: the durable row decides first,
  // so the loser never classifies the winner's messages as its own.
  for (const id of [...ownershipFor(ck).dispatches]) {
    const local = dispatchRegistry.get(id);
    const dr = durableRows.get(String(id));
    if (!local || !dr) continue;
    const otherOwner = dr.clientKey !== ck;
    const otherLaunch = (local.launchGen || dr.launchGen)
      ? !sameLaunchIdentity(dr, launchIdentityOf(local))
      // Legacy rows: a different run or tab is a different binding.
      : (String(dr.runId || '') !== String(local.runId || '') ||
        String(dr.terminalHandle || '') !== String(local.terminalHandle || ''));
    // Legacy cache entries too: a stale local row never shadows the winner.
    if (otherOwner || otherLaunch) reconcileOwnershipConflict(id, dr);
  }
  for (const dr of durableRows.values()) {
    if (!dr || dr.clientKey !== ck || !dr.launchGen || !dr.launchId) continue;
    if (String(dr.runId || '') !== String(runId)) continue;
    const local = dispatchRegistry.get(String(dr.dispatchId));
    if (local) {
      // A local row of another client or launch (this client's own index
      // never listed it): the durable winner still decides.
      if (local.clientKey !== ck || !sameLaunchIdentity(dr, launchIdentityOf(local))) {
        reconcileOwnershipConflict(String(dr.dispatchId), dr);
      }
      continue;
    }
    const bound = dispatchRegistry.bindOwner(String(dr.dispatchId), { ...dr, source: 'persisted' });
    if (bound.ok) {
      registerOwnedDispatch({ runId: dr.runId, dispatchId: String(dr.dispatchId), terminalHandle: dr.terminalHandle || null, taskId: dr.taskId || null, clientKey: ck });
    }
  }
  return durableRows;
}

/**
 * Launch state for an await of (client, run) (design §5): every v3 decision
 * uses complete, identity-verified durable rows combined with current helper
 * state. A v3 row whose durable copy is missing, belongs to another launch,
 * or cannot be read is state_unknown. With isolation on, a run with no row at
 * all has no live worker: nothing is inferred from counters or probes.
 */
/** Pre-v3 row: a failed release blocks until retried; a confirmed one is dead. */
function legacyView(d) {
  if (d.lifecycle === 'release_pending') return 'release_pending';
  if (d.lifecycle === 'released' || d.status === 'released') return 'dead';
  return isLiveLifecycleRow(d) ? 'legacy' : 'dead';
}

async function awaitLaunchState(ck, runId, owned, durableRows) {
  const allOwnedEntries = rowsForAwaitRun(dispatchRegistry.list({ clientKey: ck }), runId, owned);
  const v3Entries = allOwnedEntries.filter((d) => d.launchGen && d.launchId);
  const unverified = new Set();
  for (const d of v3Entries) {
    const id = String(d.dispatchId);
    const dr = durableRows ? durableRows.get(id) : null;
    if (!dr || !sameLaunchIdentity(dr, launchIdentityOf(d))) {
      unverified.add(id);
      continue;
    }
    // Copy the teardown evidence with the lifecycle, never one without the other.
    const next = dispatchRegistry.upsert(id, {
      ...(dr.lifecycle ? { lifecycle: dr.lifecycle } : {}),
      ...(dr.stop !== undefined ? { stop: dr.stop } : {}),
    });
    if (next) Object.assign(d, { lifecycle: next.lifecycle, stop: next.stop });
  }
  // Legacy rows: refresh the teardown evidence from a durable row of the same
  // client and tab (another process may have released it).
  for (const d of allOwnedEntries) {
    if (d.launchGen && d.launchId) continue;
    const dr = durableRows ? durableRows.get(String(d.dispatchId)) : null;
    if (!dr || dr.clientKey !== ck || String(dr.terminalHandle || '') !== String(d.terminalHandle || '')) continue;
    const next = dispatchRegistry.upsert(String(d.dispatchId), {
      ...(dr.lifecycle ? { lifecycle: dr.lifecycle } : {}),
      ...(dr.stop !== undefined ? { stop: dr.stop } : {}),
      ...(dr.status === 'released' || dr.releasedAt ? { status: 'released' } : {}),
    });
    if (next) Object.assign(d, { lifecycle: next.lifecycle, stop: next.stop, status: next.status });
  }
  const verifiedV3 = v3Entries.filter((d) => !unverified.has(String(d.dispatchId)));
  const launchViews = verifiedV3.length ? await reconcileLaunchViews(verifiedV3) : new Map();
  for (const id of unverified) launchViews.set(id, 'state_unknown');
  const viewOf = (d) => (d.launchGen && d.launchId
    ? (launchViews.get(String(d.dispatchId)) || 'state_unknown')
    : legacyView(d));
  // Every row counts (pre-v3 included): when all are dead, nothing is live.
  let blockingView = allOwnedEntries.length ? awaitLivenessFromViews(allOwnedEntries.map(viewOf)) : null;
  if (!blockingView && WORKER_ISOLATION.enabled && !allOwnedEntries.length) {
    // Isolated run with zero rows: unknown when the store is unreadable, else nothing live.
    blockingView = durableRows ? 'no_live_worker' : 'state_unknown';
  }
  const ownedEntries = blockingView
    ? []
    : allOwnedEntries.filter((d) => ['running', 'legacy'].includes(viewOf(d)));
  return { allOwnedEntries, ownedEntries, blockingView, viewOf };
}

/**
 * This client's v3 dispatch ids whose ownership cannot be verified now: the
 * store is unreadable, or the durable copy is missing or another launch.
 * Their messages are still delivered, but never turned into release advice.
 */
function unverifiedOwnedV3(ck, owned, durableRows) {
  const out = new Set();
  for (const id of owned) {
    const local = dispatchRegistry.get(id);
    if (!local || !local.launchGen) continue;
    const dr = durableRows ? durableRows.get(String(id)) : null;
    if (!dr || dr.clientKey !== ck || !sameLaunchIdentity(dr, launchIdentityOf(local))) out.add(String(id));
  }
  return out;
}

/**
 * Liveness and the advice derived from it for one await batch (NAS-240,
 * design §5). Shared by a fresh await and a redelivered batch, so every
 * liveness-derived field is recomputed together; message-derived advice
 * (worker_done, foreign-only) comes from the batch summary unchanged.
 */
async function awaitLivenessAndAdvice({
  ck, runId, owned, durableRows, summary, empty, deliveryId, effectiveTimedOut, filtered, countWindow = true,
  messageAt = new Date().toISOString(),
}) {
  // Only this run's rows: liveness and counters never move onto another run's worker.
  const { allOwnedEntries, ownedEntries, blockingView, viewOf } = await awaitLaunchState(ck, runId, owned, durableRows);
  // Prefer entries still running / recently updated for this run.
  let primaryEntry =
    ownedEntries.find((d) => d.status === 'running') ||
    ownedEntries.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] ||
    null;

  let terminalLastOutputAt = null;
  let terminalProbe = null;
  if (empty && !blockingView && primaryEntry?.terminalHandle) {
    try {
      const snap = await terminalSnapshot(primaryEntry.terminalHandle);
      terminalProbe = {
        ok: snap.ok === true,
        turns: snap.turns,
        toolCalls: snap.toolCalls,
        busyHint: snap.busyHint === true,
        connected: snap.connected === true,
        lastOutputAt: snap.lastOutputAt || null,
      };
      terminalLastOutputAt = snap.lastOutputAt || null;
      // Treat busy / turns growth as activity even without lastOutputAt.
      if (looksWorking(snap) && !terminalLastOutputAt) {
        terminalLastOutputAt = new Date().toISOString();
      }
    } catch {
      terminalProbe = { ok: false };
    }
  }

  const prevEmpty = primaryEntry?.emptyWindowsConsecutive || 0;
  // A redelivered batch was already counted when it was first read.
  const emptyWindowsConsecutive = empty ? prevEmpty + (countWindow ? 1 : 0) : 0;
  const lastActivityAt = pickLastActivityAt({
    registryUpdatedAt: primaryEntry?.lastActivityAt || primaryEntry?.updatedAt || null,
    terminalLastOutputAt,
    lastMessageAt: empty ? null : messageAt,
  });
  const livenessInfo = blockingView
    ? {
        liveness: blockingView,
        msSinceDispatch: null,
        msSinceActivity: null,
        emptyWindowsConsecutive: 0,
        reason: blockingView === 'no_live_worker'
          ? 'no owned worker of this run is running'
          : `an owned isolated launch is ${blockingView}`,
      }
    : computeLiveness({
        now: Date.now(),
        dispatchedAt: primaryEntry?.dispatchedAt || primaryEntry?.createdAt || null,
        lastActivityAt,
        emptyWindowsConsecutive,
        hasDispatch: Boolean(primaryEntry) || owned.size > 0,
      });

  let next = nextStepForAwait(summary, {
    timedOut: effectiveTimedOut,
    deliveryId,
    livenessInfo: empty && !blockingView ? livenessInfo : null,
  });
  if (blockingView && empty) {
    const pending = allOwnedEntries.filter((d) => viewOf(d) === blockingView).map((d) => d.dispatchId);
    const manualIds = allOwnedEntries.filter((d) => viewOf(d) === blockingView && d.manualTeardown).map((d) => d.dispatchId);
    next = blockingView === 'no_live_worker'
      ? {
          action: 'report',
          detail: 'No owned worker of this run is running. Mailbox messages are still delivered; nothing to wait for.',
          deliveryId: deliveryId || null,
          liveness: blockingView,
        }
      : (blockingView === 'cleanup_unconfirmed' || blockingView === 'release_pending')
        ? {
            action: 'retry_release',
            detail:
              `Isolated launch cleanup is not confirmed (${blockingView}; dispatch ${pending.join(', ')}). ` +
              'Release that dispatchId again; revocation is idempotent. Do not redispatch the task until it succeeds.' +
              (manualIds.length ? ` Dispatch ${manualIds.join(', ')} has no recorded worker terminal: close its tab by hand.` : ''),
            dispatchIds: pending,
            deliveryId: deliveryId || null,
            liveness: blockingView,
          }
        : {
            action: 'release_to_retry_cleanup',
            detail:
              `Isolated launch state: ${blockingView} (dispatch ${pending.join(', ')}). ` +
              'Do not redispatch and do not resend the brief. Release that dispatchId to clean up, ' +
              'or inspect its terminal; re-await only if you know the worker is working.',
            dispatchIds: pending,
            deliveryId: deliveryId || null,
            liveness: blockingView,
          };
  }
  if (summary.status === 'foreign_only' || (filtered && summary.status === 'empty')) {
    next = {
      action: 'await',
      detail:
        'Mailbox had only foreign deliveries (other coordinator). Re-call await; do NOT release foreign dispatch_id. ' +
        'Prefer summary.status; foreign_messages is informational.',
      deliveryId: deliveryId || null,
      note: 'Foreign worker_done never yields next.action=release.',
      liveness: livenessInfo.liveness,
    };
  }
  const unverified = unverifiedOwnedV3(ck, owned, durableRows);
  const releaseOwned = (id) => {
    const row = dispatchRegistry.get(String(id));
    // Positive agreement only: a row with no recorded run is never released by advice.
    return Boolean(owned.has(String(id)) && row && row.clientKey === ck && row.runId && String(row.runId) === String(runId));
  };
  // Every release selector, lists included, names only dispatches this client
  // and run positively own and whose ownership is verified now.
  if (Array.isArray(next.dispatchIds)) {
    const keep = next.dispatchIds.filter((id) => releaseOwned(id) && !unverified.has(String(id)));
    if (keep.length !== next.dispatchIds.length) {
      // Selector and text both come from the verified set only.
      next = keep.length
        ? {
            ...next,
            dispatchIds: keep,
            detail: `Isolated launch state: ${next.liveness} (dispatch ${keep.join(', ')}). ` +
              'Release those dispatchIds; revocation is idempotent. Do not redispatch the task until it succeeds. ' +
              'Other blocking dispatches of this run cannot be verified now; await again for them.',
          }
        : {
            action: 'await',
            detail: 'Ownership of the blocking dispatch cannot be verified right now. Do not release it on this reply; await again.',
            deliveryId: deliveryId || null,
            liveness: 'state_unknown',
          };
    }
  }
  if (next.action === 'release' && !next.dispatchId) {
    next = {
      action: 'await',
      detail: 'No verified dispatch to release in this batch; await again.',
      deliveryId: deliveryId || null,
    };
  }
  if (next.action === 'release' && next.dispatchId && unverified.has(String(next.dispatchId))) {
    next = {
      action: 'await',
      detail: 'Ownership of this dispatch cannot be verified right now (durable store unreadable or changed). ' +
        'Do not release it on this reply; await again.',
      deliveryId: deliveryId || null,
      unverifiedDispatchId: next.dispatchId,
    };
  }
  if (next.action === 'release' && next.dispatchId && !releaseOwned(next.dispatchId)) {
    next = {
      action: 'await',
      detail: 'Suppressed release of foreign dispatch_id. Re-await for your own worker_done.',
      deliveryId: deliveryId || null,
      foreignDispatchId: next.dispatchId,
      note: 'next.action never releases another coordinator\'s worker.',
    };
  }

  return {
    allOwnedEntries, blockingView, primaryEntry, terminalProbe, emptyWindowsConsecutive, lastActivityAt, livenessInfo, next,
  };
}

async function awaitDispatch(args = {}) {
  try {
    await ensureRuntimeReady();
  } catch (e) {
    return runtimeGuardRejection(e);
  }
  const runId = String(args.run_id || '').trim();
  if (!runId) throw new Error('run_id is required');
  const waitMs = Math.min(Math.max(args.wait_ms ?? AWAIT_WINDOW.defaultMs, 0), AWAIT_WINDOW.maxMs);
  const types = String(args.types || DEFAULT_WAIT_TYPES).trim() || DEFAULT_WAIT_TYPES;

  // Pin first — check --terminal and run-use --from must be the same durable handle.
  // NAS-248 P0 #4: do NOT registerOwnedDispatch on await — reads never claim ownership.
  const sender = await resolveSenderTerminal();

  /**
   * run-use bumps consumer_generation. Do not call it while consuming a
   * delivery ack: that reopens the unacked batch under a new delivery id.
   */
  let useRes = null;
  let runUseSkipped = false;
  let ack = args.ack != null && String(args.ack).trim() !== '' ? String(args.ack).trim() : null;
  let ackDropped = null;

  async function bindRun() {
    const { res, ok } = await trackedRunUse(runId, sender.handle);
    useRes = res;
    return ok;
  }

  const bindPlan = planAwaitBindAndAck({
    bound: isRunBound(runId, sender.handle),
    ack,
  });
  ack = bindPlan.ack;
  // A caller that cancelled before its read started gets nothing started:
  // no run-use (it would move the binding), no consuming read.
  if (currentCallerCancelled()) throw requestCancelledError();
  if (!bindPlan.runUse) {
    runUseSkipped = true;
  } else {
    await bindRun();
  }
  if (currentCallerCancelled()) throw requestCancelledError();

  function buildCheckArgv(ackId) {
    const argv = ['orchestration', 'check', '--run', runId, '--json'];
    if (ackId) argv.push('--ack', String(ackId));
    if (args.peek) argv.push('--peek');
    if (types) argv.push('--types', types);
    if (waitMs > 0) argv.push('--wait', '--timeout-ms', String(waitMs));
    return argv;
  }

  let described = await runJson(buildCheckArgv(ack), { timeoutMs: waitMs + 30_000 });
  let env = described.envelope || {};
  let fence =
    env.error?.code === 'consumer_fenced' ||
    /consumer_fenced|not run_|fenced consumer|no longer bound/i.test(
      String(env.error?.message || env.error?.code || ''),
    );
  let staleInfo = ack ? staleFromDescribed(described, ack) : null;

  // A cancelled caller's read finishes (its batch is stashed by the caller
  // side), but it never rebinds or retries: by now the coordinator may have
  // moved to another run, and run-use for this one would fence that.
  const callerGone = currentCallerCancelled();
  if (callerGone && (fence || (staleInfo && ack))) {
    log(`await for ${runId}: caller cancelled; not rebinding or retrying (${fence ? 'consumer_fenced' : 'stale ack'})`);
  }
  // Stale in-memory bind (stolen by another client, or process disagreed with runtime):
  // rebind once; drop ack if any.
  if (fence && !callerGone) {
    const ok = await bindRun();
    if (ack) {
      ackDropped = {
        deliveryId: ack,
        reason: 'rebinding_after_consumer_fenced',
      };
      ack = null;
    }
    if (currentCallerCancelled()) {
      // Cancelled while the rebind ran: it settles (the next call waited for
      // it), but no second consuming read starts for a caller who is gone.
      log(`await for ${runId}: caller cancelled during the rebind; not retrying the read`);
    } else {
      // Retry check without the fenced ack (and after rebind).
      described = await runJson(buildCheckArgv(null), { timeoutMs: waitMs + 30_000 });
      env = described.envelope || {};
      fence =
        env.error?.code === 'consumer_fenced' ||
        /consumer_fenced|not run_|fenced consumer|no longer bound/i.test(
          String(env.error?.message || env.error?.code || ''),
        );
    }
    staleInfo = null;
  } else if (staleInfo && ack && !callerGone) {
    const staleAction = decideStaleAckAction({
      ackId: ack,
      staleHint: staleInfo.hint,
    });
    if (staleAction === 'idempotent') {
      // A prior successful ack can be retried after a client-side response
      // loss. It has already consumed the batch; do not reopen it.
      described = {
        ok: true,
        envelope: {
          ok: true,
          result: { runId, count: 0, messages: [], deliveryId: null, timedOut: false },
        },
      };
      env = described.envelope;
      staleInfo = null;
    } else {
      // A msg_ token is not a delivery ack; retry once without it.
      ackDropped = {
        deliveryId: ack,
        reason: staleInfo.hint || 'stale_delivery',
        detail: staleInfo.message,
      };
      ack = null;
      described = await runJson(buildCheckArgv(null), { timeoutMs: waitMs + 30_000 });
      env = described.envelope || {};
      staleInfo = null;
    }
  }

  if ((!described.envelope && described.ok === false) || fence || (env.error && isStaleDeliveryError(env.error?.code, env.error?.message))) {
    const stillStale = staleFromDescribed(described, ackDropped?.deliveryId || args.ack);
    if (!fence && !stillStale) {
      const dead = maybeDeadRuntime(described, { stage: 'await-check', runId });
      if (dead) {
        return {
          ...dead,
          window_ms: waitMs,
          client_key: currentClientKey(),
          sender_handle: sender.handle,
          run_use: useRes?.envelope || useRes || null,
          run_use_skipped: runUseSkipped || undefined,
          ack_dropped: ackDropped || undefined,
          raw: described,
        };
      }
    }
    return {
      ok: false,
      run_id: runId,
      window_ms: waitMs,
      error: fence
        ? 'consumer_fenced'
        : stillStale
          ? 'stale_delivery'
          : 'check failed',
      errorCode: fence
        ? 'consumer_fenced'
        : stillStale
          ? 'stale_delivery'
          : 'check_failed',
      error_detail: stillStale || undefined,
      client_key: currentClientKey(),
      sender_handle: sender.handle,
      run_use: useRes?.envelope || useRes || null,
      run_use_skipped: runUseSkipped || undefined,
      ack_dropped: ackDropped || undefined,
      raw: described,
      next: {
        action: 'retry_await_without_ack_once',
        detail: stillStale
          ? stillStale.message
          : fence
            ? 'Mailbox check failed (consumer_fenced). Bridge skips run-use when already bound (0.2.13+). ' +
              'If another session shares this OAuth token it can steal the bind — use a separate OAuth token. ' +
              'Retry await without ack once (bridge already dropped invalid ack on rebind). ' +
              'Or worker-show --dispatch for inject-path status.'
            : `Mailbox check failed. ${HEALTH_DIAGNOSTICS_HINT}`,
      },
    };
  }

  const res = env.result || env;
  const rawMessages = res.messages || [];
  const deliveryId = pick(res, 'deliveryId', 'delivery_id');
  const ck = currentClientKey();
  // Verified ownership first, then partition this same batch (never consume twice).
  const durableRows = await importDurableOwnership(ck, runId);
  const owned = ownershipFor(ck).dispatches;
  const { own: messages, foreign: foreignMessages, filtered } = partitionMailbox(
    rawMessages,
    owned,
    pick,
  );
  const summary = summarizeMessages(messages);
  if (summary.status === 'worker_done' && summary.worker_done && !summary.worker_done.outcome) {
    try {
      const rawPayload = messages.find((m) => msgType(m) === 'worker_done')?.payload;
      const p = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
      if (p && typeof p === 'object') {
        summary.worker_done.outcome = p.outcome || summary.worker_done.outcome;
        summary.worker_done.dispatchId = summary.worker_done.dispatchId || p.dispatchId || p.dispatch_id;
        summary.worker_done.taskId = summary.worker_done.taskId || p.taskId || p.task_id;
      }
    } catch { /* ignore */ }
  }
  if (summary.worker_done?.dispatchId && owned.size > 0 && !owned.has(String(summary.worker_done.dispatchId))) {
    summary.worker_done = null;
    summary.status = foreignMessages.length && !messages.length ? 'foreign_only' : summary.status;
  }
  const empty = summary.status === 'empty' || summary.status === 'foreign_only';
  const effectiveTimedOut = res.timedOut === true || (empty && !deliveryId && !filtered);

  // Brief-ack evidence first (design §5 step 8): the advice below must see a
  // launch this batch just confirmed.
  const promotedIds = new Set();
  const briefAckUnrecorded = new Set();
  for (const m of messages) {
    if (msgType(m) !== 'heartbeat') continue;
    const did = pick(m, 'dispatchId', 'dispatch_id') || pick(m?.payload || {}, 'dispatchId', 'dispatch_id');
    if (!did || !owned.has(String(did))) continue;
    const existing = dispatchRegistry.get(String(did));
    if (!existing?.launchGen || String(existing.clientKey) !== ck || existing.lifecycle !== 'provisioning') continue;
    let p = m?.payload;
    if (typeof p === 'string') {
      try { p = JSON.parse(p); } catch { /* plain text payload */ }
    }
    const bodyText = typeof p === 'string' ? p : String(p?.body ?? m?.body ?? '');
    // Only an ack sent from the bound worker tab counts (the relay forces
    // --from to the capability's signed tab and forwards only verified acks).
    const fromHandle = pick(m, 'from_handle', 'from') || pick(m?.payload || {}, 'from_handle', 'from');
    if (!fromHandle || String(fromHandle) !== String(existing.terminalHandle || '')) continue;
    // Durable first: the local row moves only after running reads back.
    const ackRes = await confirmBriefDelivery(String(did), bodyText);
    if (ackRes.matched && ackRes.lifecycle === 'running' && !ackRes.retry) promotedIds.add(String(did));
    else if (ackRes.matched && ackRes.retry) briefAckUnrecorded.add(String(did));
  }

  // --- NAS-240: liveness from dispatch registry + optional terminal activity ---
  const {
    blockingView, primaryEntry, terminalProbe, emptyWindowsConsecutive, lastActivityAt, livenessInfo, next,
  } = await awaitLivenessAndAdvice({
    ck, runId, owned, durableRows, summary, empty, deliveryId, effectiveTimedOut, filtered,
  });

  // Surface dispatch status + redacted transcript snippets via resources.
  // NAS-248 P0 #4: never bind/claim clientKey here. Only update rows already
  // owned by this client (partitionMailbox is fail-closed; this is defense in depth).
  for (const m of messages) {
    const did =
      pick(m, 'dispatchId', 'dispatch_id') ||
      pick(m?.payload || {}, 'dispatchId', 'dispatch_id') ||
      summary.worker_done?.dispatchId ||
      null;
    if (!did) continue;
    const didStr = String(did);
    if (!owned.has(didStr)) continue;
    const existing = dispatchRegistry.get(didStr);
    // No claim-on-read for unbound or foreign ids.
    if (!existing?.clientKey || String(existing.clientKey) !== ck) continue;
    const t = msgType(m);
    dispatchRegistry.upsert(didStr, {
      status:
        t === 'worker_done' && (summary.status === 'fake_worker_done' || summary.status === REJECTED_WORKER_DONE)
          ? summary.status
          : t === 'worker_done'
            ? 'worker_done'
            : (t || 'message'),
      runId,
      lastDeliveryId: deliveryId || null,
      lastMessageType: t || null,
      lastActivityAt: new Date().toISOString(),
      emptyWindowsConsecutive: 0,
    });
    let body = '';
    try {
      const p = m?.payload;
      body = typeof p === 'string' ? p : JSON.stringify(p ?? m);
    } catch {
      body = String(m?.body || '');
    }
    dispatchRegistry.appendTranscript(didStr, {
      type: t || 'message',
      body: String(redactValue(body, 'body')).slice(0, 4000),
      deliveryId: deliveryId || pick(m, 'deliveryId', 'delivery_id') || null,
    });
  }
  if (summary.status === 'worker_done' && summary.worker_done?.dispatchId) {
    const didStr = String(summary.worker_done.dispatchId);
    if (owned.has(didStr)) {
      const existing = dispatchRegistry.get(didStr);
      if (existing?.clientKey && String(existing.clientKey) === ck) {
        dispatchRegistry.upsert(didStr, {
          status: 'worker_done',
          runId,
          outcome: summary.worker_done.outcome || null,
          taskId: summary.worker_done.taskId || null,
          lastActivityAt: new Date().toISOString(),
          emptyWindowsConsecutive: 0,
        });
      }
    }
  } else if (!blockingView && primaryEntry?.dispatchId && empty) {
    // Advance empty-window counter + activity on the tracked worker.
    const didStr = String(primaryEntry.dispatchId);
    if (owned.has(didStr) && primaryEntry.clientKey && String(primaryEntry.clientKey) === ck) {
      dispatchRegistry.upsert(didStr, {
        emptyWindowsConsecutive,
        lastActivityAt: lastActivityAt || primaryEntry.lastActivityAt || null,
        liveness: livenessInfo.liveness,
        runId,
      });
    }
  }


  return {
    ok: described.ok !== false && !env.error,
    run_id: pick(res, 'runId', 'run_id') || runId,
    window_ms: waitMs,
    timedOut: effectiveTimedOut,
    deliveryId: deliveryId || null,
    count: typeof res.count === 'number' ? res.count : messages.length,
    summary,
    next,
    // NAS-240 liveness signal (always present so clients need not special-case).
    liveness: livenessInfo.liveness,
    msSinceDispatch: livenessInfo.msSinceDispatch,
    msSinceActivity: livenessInfo.msSinceActivity,
    emptyWindowsConsecutive: livenessInfo.emptyWindowsConsecutive,
    livenessReason: livenessInfo.reason,
    terminalProbe: terminalProbe || undefined,
    messages,
    foreign_messages: foreignMessages.length ? foreignMessages : undefined,
    foreign_filtered: filtered || undefined,
    client_key: currentClientKey(),
    sender_handle: sender.handle,
    run_use_skipped: runUseSkipped || undefined,
    ack_dropped: ackDropped || undefined,
    brief_ack_confirmed: promotedIds.size ? [...promotedIds] : undefined,
    brief_ack_unrecorded: briefAckUnrecorded.size ? [...briefAckUnrecorded] : undefined,
  };
}


async function releaseWorker(args = {}) {
  // A handle-only retry of a provisional release that already completed
  // (possibly in another bridge process): replaying the answer needs no
  // runtime, so it comes before the readiness check.
  {
    const ck0 = currentClientKey();
    const hintHandle = String(args.terminal_handle || args.handle || '').trim();
    if (hintHandle && !String(args.dispatch_id || '').trim() && !provisionalLaunchFor(hintHandle, ck0)) {
      const done = completedProvisionalRelease(ck0, hintHandle);
      if (done) return { ...done, replayed: true };
    }
  }
  try {
    await ensureRuntimeReady();
  } catch (e) {
    return runtimeGuardRejection(e);
  }
  // NAS-248 / NAS-202: ownership of dispatchId AND handle is judged BEFORE any
  // effect (lookup, worker-release, close). executeReleaseWorker enforces that
  // ordering; this wrapper only supplies live deps + I/O.
  const clientKey = currentClientKey();
  const ownershipDeps = {
    dispatchRegistry,
    clientOwnership,
    senderCaches,
    coordinatorHandles,
    // Provisional worker tabs of this client (design §10): conflict adoption
    // may have dropped them from the ordinary sets.
    ownedHandles: provisionalHandlesFor(clientKey),
  };
  const releasedIds = new Set();
  const lifecycleIds = new Set();
  const result = await executeReleaseWorker(args, {
    clientKey,
    ownershipDeps,
    runJson,
    envOk,
    pick,
    releaseRefusesCoordinator,
    coordinatorHandles,
    upsertDispatch: (id, row) => {
      const next = dispatchRegistry.upsert(id, row);
      if (next?.status === 'released') releasedIds.add(String(next.dispatchId));
      if (row && row.lifecycle) lifecycleIds.add(String(id));
      return next;
    },
    isolationEnabled: WORKER_ISOLATION.enabled === true,
    revokeLaunch: ({ gen, launchId }) => isolatedLauncher.revoke({ gen, launchId }),
    provisionalLaunchFor: (handle) => provisionalLaunchFor(handle, clientKey),
  });
  // release_pending / released lifecycle writes are persisted even when the
  // release is not (yet) clean, so a restart never shows the worker running.
  for (const id of lifecycleIds) {
    if (releasedIds.has(id)) continue;
    const row = dispatchRegistry.listOwnershipBindings().find((b) => b.dispatchId === id);
    if (row) {
      try {
        await persistOwnershipBindings([row]);
      } catch { /* retried with the next ownership write */ }
    }
  }
  if (result && result.ok === true && result.terminal_handle) {
    const h = String(result.terminal_handle);
    // The launch identity is dropped only once the completion is recorded;
    // otherwise a retry repeats the (idempotent) revoke and close.
    if (!provisionalLaunchFor(h, clientKey)) {
      // nothing provisional to retire
    } else if (rememberProvisionalRelease(clientKey, h, result)) {
      provisionalLaunches.delete(h);
    } else {
      // Cleanup succeeded, but a retry after a lost reply could not be
      // answered from the record: say so, and keep the launch identity so a
      // retry repeats the idempotent revoke and close.
      result.teardown = 'complete';
      result.record_persisted = false;
      result.retryable = true;
      result.next = {
        action: 'retry_release',
        terminal_handle: h,
        detail: 'Cleanup succeeded, but its completion record was not saved. Call release again with the same ' +
          'terminalHandle (safe: revoke and close are idempotent) until record_persisted is not false; do not finish yet.',
      };
    }
  }
  // Persist the owner-checked release itself: the merge only ever moves a
  // durable row forward to `released`, so a restart cannot restore it as
  // running.
  for (const id of releasedIds) {
    const persisted = await persistReleaseTransition(id);
    if (!persisted || !result || typeof result !== 'object') continue;
    // The file transaction can succeed while THIS release did not land (a
    // conflicting durable row was kept): confirm the specific row.
    if (persisted.conflicts?.includes(id)) {
      result.ownership_durable = false;
      result.ownership_warning = 'released here, but the durable store binds this dispatch differently; a restarted bridge may still list it';
    } else if (!(persisted.ok === true && persisted.durable?.includes(id))) {
      result.ownership_durable = false;
      result.ownership_warning = 'released, but the release is not durable yet (retried on the next ownership write)';
    }
  }
  return result;
}


// --- MCP tools ---------------------------------------------------------------
// Hyperagent custom MCP currently exports only ONE action from this server
// (always mcp-orca__orca). So the entire control plane is multiplexed into the
// single tool `orca` via `action`. Multi-name tools/list is useless for HA.
//
// action:
//   health   — bridge version + orca status + version gate
//   dispatch — supervised worker start (worker_done path; auto worker_done contract)
//   await    — one check window (poll until worker_done); empty/timeout = re-call
//   release  — worker-release OR terminal close (inject path; dispatch_not_found is OK)
//   guide    — coordinator discipline (waves, brief, devices) — replaces long system prompts
//   check    — raw orchestration check
//   cli      — raw orca argv (handoff worktree create --agent --prompt REJECTED)
const TOOLS = [
  {
    name: 'orca',
    description: buildToolDescription({ minVersion: MIN_BRIDGE_VERSION }),
    annotations: { ...ORCA_TOOL_ANNOTATIONS },
    outputSchema: ORCA_OUTPUT_SCHEMA,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          description: buildActionPropertyDescription(),
        },
        // cli
        args: {
          type: 'array',
          items: { type: 'string' },
          description: buildArgsPropertyDescription(),
        },
        timeoutMs: { type: 'number', description: 'CLI exec timeout ms' },
        cwd: { type: 'string', description: 'CLI working directory' },
        // dispatch
        spec: {
          type: 'string',
          description:
            'For dispatch: full worker brief (goal, DoD, non-goals, issue id). ' +
            'worker_done contract is auto-appended by the bridge.',
        },
        objective: { type: 'string', description: 'For dispatch: short run objective (defaults to spec head)' },
        agent: { type: 'string', description: `For dispatch: TUI agent (omp|grok|…); default ${DEFAULT_AGENT}` },
        worktree: {
          type: 'string',
          description: 'For dispatch: new-top-level | new-child | current (default new-top-level)',
        },
        name: { type: 'string', description: 'For dispatch: short worktree slug (auto if omitted)' },
        repo: {
          type: 'string',
          description: 'For dispatch: repo selector path:… / name:… (or ORCA_BRIDGE_DEFAULT_REPO on host)',
        },
        setup: { type: 'string', description: 'For dispatch: run | skip | inherit' },
        baseBranch: { type: 'string', description: 'For dispatch: git base ref' },
        // shared ids
        runId: {
          type: 'string',
          description: 'Run id: omit on first dispatch of a wave; pass same runId for more workers / await / check',
        },
        dispatchId: { type: 'string', description: 'For release: dispatch id from dispatch or worker_done' },
        terminalHandle: {
          type: 'string',
          description:
            'For release (inject path): terminal_handle from dispatch. Preferred cleanup = terminal close --terminal <handle> --json (no --tab).',
        },
        taskId: { type: 'string', description: 'Optional task id for dispatch-show lookup on release' },
        // await / check
        waitMs: {
          type: 'number',
          description: buildWaitMsPropertyDescription(),
        },
        ack: { type: 'string', description: 'Prior deliveryId to ack on next await/check' },
        types: { type: 'string', description: `Message types; default ${DEFAULT_WAIT_TYPES}` },
        peek: { type: 'boolean', description: 'Peek without consuming' },
        all: { type: 'boolean', description: 'For check: all messages' },
        verbose: {
          type: 'boolean',
          description:
            'For health: when true, return full statusProbe/actionAnnotations/coordinator dump. ' +
            'Default false = compact (version, versionOk, statusProbe.ok, defaultRepo, next).',
        },
      },
      required: [],
    },

  },
];

// Legacy multi-tool names still route if a non-HA client calls them.
const TOOL_ALIASES = {
  orca: 'orca',
  dispatch: 'dispatch',
  dispatch_worker: 'dispatch',
  awaitDispatch: 'await',
  await_dispatch: 'await',
  await: 'await',
  release: 'release',
  release_worker: 'release',
  health: 'health',
  bridge_health: 'health',
  guide: 'guide',
  coordinator: 'guide',
  check: 'check',
  orca_check: 'check',
};

function pickArgs(args = {}) {
  const a = { ...args };
  if (a.run_id != null && a.runId == null) a.runId = a.run_id;
  if (a.wait_ms != null && a.waitMs == null) a.waitMs = a.wait_ms;
  if (a.dispatch_id != null && a.dispatchId == null) a.dispatchId = a.dispatch_id;
  if (a.timeout_ms != null && a.timeoutMs == null) a.timeoutMs = a.timeout_ms;
  if (a.base_branch != null && a.baseBranch == null) a.baseBranch = a.base_branch;
  return a;
}

async function healthPayload({ verbose = false } = {}) {
  const probeRun = await runOrca(['status', '--json'], { timeoutMs: 15_000 });
  const probe = describeRun(probeRun, true);
  // Keep lazy gate warm so the next dispatch/await skips a probe within TTL —
  // unless the probe was cut short by a cancel, which says nothing about Orca.
  if (!probeWasCancelled(probeRun)) runtimeProbeCache.set(probe);
  if (currentRequestSignal()?.aborted) throw requestCancelledError();
  const versionOk = versionGte(VERSION, MIN_BRIDGE_VERSION);
  let sender = null;
  try {
    // Health is observational: find the coordinator tab, never create one.
    sender = await resolveSenderTerminal({ create: false });
    if (!sender) {
      sender = {
        ok: false,
        pending: true,
        note: 'no coordinator tab yet; the first dispatch creates it in its repository (or ORCA_BRIDGE_DEFAULT_REPO)',
      };
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    sender = { ok: false, error: String(e?.message || e) };
  }
  const full = {
    bridge: {
      version: VERSION,
      minVersion: MIN_BRIDGE_VERSION,
      versionOk,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      node: process.version,
      platform: process.platform,
      transport: STDIO_MODE ? 'stdio' : 'streamable-http',
      protocolTarget: PROTOCOL_TARGET,
    },
    orcaBinary: orcaBinary(),
    orcaBinarySource: ORCA_BINARY.source,
    defaultAgent: DEFAULT_AGENT,
    defaultRepo: DEFAULT_REPO || null,
    senderTerminal: sender && sender.handle
      ? {
          ok: true,
          handle: sender.handle,
          source: sender.source,
          clientKey: sender.clientKey || currentClientKey(),
          title: sender.title || null,
        }
      : { ok: false, ...(sender || {}), clientKey: currentClientKey() },
    isolation: {
      perClientSender: !SENDER_SHARED,
      senderShared: SENDER_SHARED,
      clientKey: currentClientKey(),
      note:
        '0.2.13+: pin-by-handle + persist; await skips run-use when already bound (ack-safe); ' +
        'two coordinators need two OAuth tokens. ORCA_BRIDGE_SENDER_SHARED=1 = single-tenant only.',
      workerUid: workerIsolationHealth(WORKER_ISOLATION),
    },
    hindsightTarget: HINDSIGHT_URL.href,
    actions: ['health', 'dispatch', 'await', 'release', 'guide', 'check', 'cli'],
    toolsets: TOOLSET_GATE.snapshot(),
    actionAnnotations: ACTION_ANNOTATIONS,
    audit: {
      path: auditLog.path,
      ...auditLog.stat(),
    },
    resources: [
      'orca-bridge://audit/log',
      'orca-bridge://audit/tail',
      'orca-bridge://dispatches',
      'orca-bridge://dispatches/{id}',
      'orca-bridge://transcripts/{id}',
    ],
    statusProbe: probe,
    coordinator: {
      stop_if_version_below: MIN_BRIDGE_VERSION,
      versionOk,
      flow: 'dispatch → await(≤45s)×N [honor liveness] → worker_done → release(+terminalHandle) → read-only',
      on_question:
        'orca{action:"cli",args:["orchestration","reply","--id","<id>","--body","<answer>","--json"]} then await+ack',
      prefer_status_over_next: true,
      liveness_on_empty: true,
      guide: 'orca{action:"guide"} for waves / brief / devices / stop-conditions',
      handoff_blocked: true,
      worker_contract_auto_appended: true,
      health_optional:
        'health is diagnostics (compact default; verbose:true for full dump). ' +
        'dispatch/await/release self-check runtime/version — no pre-wave health ritual.',
      sender_auto_injected:
        'Headless orchestration gets --from / check --terminal from bridge (0.2.10+). ' +
        '0.2.11+: per-OAuth-client sender. 0.2.12+: pin-by-handle (shell rewrites titles; no mid-wave recreate). ' +
        'Pin with ORCA_BRIDGE_SENDER_TERMINAL only for master/single-tenant; multi-coord needs separate OAuth tokens.',
    },
    next: versionOk
      ? (sender && sender.handle
        ? {
            action: 'dispatch_or_guide',
            detail:
              'Bridge ready. Start workers with action=dispatch. Call action=guide once if you need waves/brief/devices discipline. ' +
              'health is optional diagnostics — not required before each wave.',
          }
        : {
            action: 'fix_sender',
            detail:
              'statusProbe may be ok, but no sender terminal for orchestration. ' +
              'Open an Orca terminal, set ORCA_BRIDGE_SENDER_TERMINAL, or ORCA_BRIDGE_DEFAULT_REPO.',
          })
      : {
          action: 'stop',
          detail:
            `bridge.version ${VERSION} < min ${MIN_BRIDGE_VERSION}. Ask owner to restart/upgrade bridge. ` +
            'Do NOT fall back to worktree create --agent --prompt.',
        },
  };

  if (verbose) {
    return { ...full, verbose: true, ok: versionOk && full.statusProbe?.ok !== false };
  }
  return compactHealthPayload(full);
}


/** Wait (cancellably) for run-use calls a cancelled request left landing. */
async function settleBindings(clientKey, signal) {
  if (!bindingGate.size(clientKey)) return;
  try {
    await bindingGate.settled(clientKey, signal);
  } catch (e) {
    if (e?.name === 'AbortError') throw requestCancelledError();
    throw e;
  }
}

async function callTool(name, args = {}) {
  const a = pickArgs(args);
  let op = TOOL_ALIASES[name] || name;

  // Single-tool multiplex: tool name is always `orca` for Hyperagent.
  if (op === 'orca') {
    const action = String(a.action || '').trim().toLowerCase();
    if (action === 'health' || action === 'bridge_health') op = 'health';
    else if (action === 'dispatch' || action === 'dispatch_worker') op = 'dispatch';
    else if (action === 'await' || action === 'awaitdispatch' || action === 'await_dispatch') op = 'await';
    else if (action === 'release' || action === 'release_worker') op = 'release';
    else if (action === 'guide' || action === 'coordinator') op = 'guide';
    else if (action === 'check' || action === 'orca_check') op = 'check';
    else if (action === 'cli' || action === '') {
      // default: raw CLI if args present, else health (so empty call still useful)
      if (Array.isArray(a.args) && a.args.length) op = 'cli';
      else if (!action) op = 'health';
      else op = 'cli';
    } else {
      throw new Error(`unknown action "${a.action}". Use health|dispatch|await|release|guide|check|cli`);
    }
  }
  // Capability toolset gate (after action resolve, before orch lock).
  // Default-all is a no-op; restricted configs return structured toolset_denied.
  const toolsetDecision = TOOLSET_GATE.evaluate(
    op,
    op === 'cli' ? a.args : undefined,
  );
  if (!toolsetDecision.ok) {
    return toolsetDecision.rejection;
  }

  // Serialize orch mutations per client so parallel dispatch/await of the same
  // coordinator cannot rebind its own sender mid-flight (mechanism A′).
  const needsOrchLock = op === 'dispatch' || op === 'await' || op === 'release' || op === 'check'
    || (op === 'cli' && Array.isArray(a.args) && a.args[0] === 'orchestration');
  if (needsOrchLock) {
    const clientKey = currentClientKey();
    const signal = currentRequestSignal();
    if (op === 'await' || op === 'check') {
      // A consuming call that has started runs to completion (its CLI child is
      // not killed: newer Orca marks a returned batch handled), and a batch
      // whose caller went away is kept for this client's next matching call.
      return withClientOrchLock(clientKey, async () => {
        if (signal?.aborted) throw requestCancelledError(); // never started: nothing consumed
        await settleBindings(clientKey, signal);
        return mailboxCallWithRedelivery(op, a, clientKey, signal);
      });
    }
    // dispatch / release / orchestration cli are mutations: a cancel must not
    // stop them half way (a created terminal without its ownership bind, or
    // bookkeeping racing the next mutation). Once started they run to
    // completion under the lock, detached from the request signal; only the
    // response is dropped. One cancelled while still waiting for the lock
    // never starts.
    return withClientOrchLock(clientKey, async () => {
      if (signal?.aborted) throw requestCancelledError();
      await settleBindings(clientKey, signal);
      return runDetachedFromCancel(() => callToolUnlocked(op, a));
    });
  }
  return callToolUnlocked(op, a);
}

const mailboxRedelivery = createRedeliveryStash({
  // Persisted (0600, under the audit dir) so a batch survives a bridge
  // restart and is visible to the user's other bridge process.
  filePath: path.join(AUDIT_DIR, 'mailbox-redelivery.json'),
  onEvict: (key) => console.error(`WARN: dropped an undelivered mailbox batch (${key}): stash full or expired`),
  onDegraded: (e) => console.error(
    `WARN: mailbox redelivery file unavailable (${e?.code || e?.message || e}); ` +
      'keeping undelivered batches in this process only',
  ),
});

/**
 * Register a callback for the fate of this request's response:
 * fn(true) once the transport reported the write succeeded, fn(false) when the
 * response was not written (cancelled, write error, reader gone). Returns
 * false when the transport gives no such report (HTTP): the caller must then
 * treat returning the result as delivery.
 */
function onResponseOutcome(fn) {
  const hooks = requestContext.getStore()?.responseHooks;
  if (!Array.isArray(hooks)) return false;
  hooks.push(fn);
  return true;
}

/** Keep a claimed batch until its response is out; release it otherwise. */
function settleClaimOnResponse(key, id, op) {
  const tracked = onResponseOutcome((delivered) => {
    try {
      if (delivered) mailboxRedelivery.retire(key, id);
      else {
        mailboxRedelivery.release(key, id);
        log(`kept a ${op} batch whose response was not delivered, for re-delivery (${key})`);
      }
    } catch (e) {
      console.error(`WARN: mailbox redelivery bookkeeping failed (${key}): ${e?.message || e}`);
    }
  });
  if (!tracked) mailboxRedelivery.retire(key, id);
}


/**
 * Mailbox key from what the call will actually poll (resolved sender, run,
 * types). The sender is resolved ONCE and pinned for the rest of the request
 * (binding, the consuming read, replay), so the batch is always filed under
 * the mailbox it came from. A keyable read whose sender cannot be resolved
 * returns `error` instead: a consuming read without a replay address could
 * take a batch nobody can get back.
 * @returns {Promise<{ key: string|null, sender?: string, error?: object }>}
 */
async function resolveMailboxKey(op, clientKey, a) {
  if (!mailboxKey(op, clientKey, a)) return { key: null }; // not keyable: no sender lookup
  let sender;
  try {
    sender = await resolveSenderTerminal();
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    return { key: null, error: await noSenderForMailbox(op, e) };
  }
  if (!sender?.handle) return { key: null, error: await noSenderForMailbox(op, null) };
  return {
    key: mailboxKey(op, clientKey, a, { sender: sender.handle, defaultTypes: DEFAULT_WAIT_TYPES }),
    sender: sender.handle,
  };
}

async function noSenderForMailbox(op, e) {
  // A sender lookup also fails when Orca itself is not reachable: report that
  // (the runtime guard's actionable error), not "retry sender discovery".
  try {
    await ensureRuntimeReady();
  } catch (re) {
    return runtimeGuardRejection(re);
  }
  return {
    ok: false,
    error: {
      code: 'no_sender_terminal',
      message: `coordinator terminal not resolved${e ? `: ${String(e?.message || e)}` : ''}; nothing was read from the mailbox`,
    },
    next: { action: op, detail: `Re-call ${op}; no message was consumed.` },
  };
}

/**
 * await / consuming check with re-delivery.
 *  - A started consuming call is detached from cancel, so the CLI is never
 *    killed after Orca may already have marked the batch handled. A peek
 *    consumes nothing and stays cancellable.
 *  - Every delivered batch is stored as a claim until the transport reports
 *    its response written; if the write fails or the caller cancelled, it
 *    goes back to the queue for the next identical call (`redelivered: true`).
 *  - A call carrying an ack still runs against Orca exactly once so the ack
 *    is applied; its outcome is attached to a replayed batch (`ack_result`),
 *    and anything new it returns is queued behind the stashed batch.
 */
/**
 * Consuming calls whose caller cancelled while they still run. The client's
 * orch lock is released at the cancel (the call itself goes on, detached), so
 * the next call never queues behind the rest of a dead caller's window.
 */
const inflightConsumers = createInflightConsumers();
/** Cancelled mailbox reads allowed to keep running at once (outside the stdio limiter). */
const MAX_DETACHED_CONSUMERS = 8;

/** The wait window a mailbox call asks for, clamped like await/check do. */
function mailboxWindowMs(a) {
  const n = Number(a.waitMs ?? AWAIT_WINDOW.defaultMs);
  return Math.min(Math.max(Number.isFinite(n) ? n : AWAIT_WINDOW.defaultMs, 0), AWAIT_WINDOW.maxMs);
}

async function mailboxCallWithRedelivery(op, a, clientKey, signal) {
  const consuming = mailboxKey(op, clientKey, a) != null || (op === 'check' && a.all && !a.peek);
  if (!consuming) return callToolUnlocked(op, a); // peek: cancellable, nothing to keep
  const startedAt = Date.now();
  const resolved = await resolveMailboxKey(op, clientKey, a);
  if (resolved.error) return resolved.error; // nothing started, nothing consumed
  const key = resolved.key;
  const store = requestContext.getStore();
  if (resolved.sender && store) store.mailboxSender = resolved.sender;
  let callArgs = a;
  // A cancelled call on this same mailbox may still be polling Orca. Join it
  // (within our own window): a batch it gets is stashed and handed to us
  // below. Running a second consumer beside it would only race it.
  const running = key ? inflightConsumers.joinable(key) : null;
  if (running) {
    const windowMs = mailboxWindowMs(a);
    const outcome = await waitSettledWithin(running, windowMs, signal);
    log(`${op} joined a cancelled ${op} still polling this mailbox (${outcome}) (${key})`);
    if (!mailboxRedelivery.has(key) && windowMs > 0) {
      // Poll for what is left of our window; when it is spent, one immediate
      // (no --wait) read so the call still ends within its window.
      const left = windowMs - (Date.now() - startedAt);
      callArgs = { ...a, waitMs: left >= 1_000 ? left : 0 };
    }
  }
  const hasAck = a.ack != null && String(a.ack).trim() !== '';
  if (key && mailboxRedelivery.has(key)) {
    let fresh = null;
    if (hasAck) {
      // A batch is ready to hand back: apply the ack without waiting for
      // another one (no --wait), whatever window the call asked for.
      fresh = await runDetachedFromCancel(() => callToolUnlocked(op, { ...a, waitMs: 0 }));
      if (ackFailed(fresh) && !hasMailboxDelivery(fresh)) return fresh; // ack rejected: say so
      if (hasMailboxDelivery(fresh)) mailboxRedelivery.put(key, fresh);
    }
    if (signal?.aborted) throw requestCancelledError(); // leave it stashed
    const claimed = mailboxRedelivery.claim(key);
    if (claimed) {
      log(`redelivering a ${op} batch the caller never received (${key})`);
      settleClaimOnResponse(key, claimed.id, op);
      // Keep the batch, delivery id, ack result and message-derived advice;
      // recompute every liveness-derived field together, since the launch
      // state may have changed since the batch was stashed (design §5).
      let refreshed = {};
      const r = claimed.result;
      if (op === 'await' && r && typeof r === 'object' && r.summary) {
        try {
          const rid = r.run_id || a.run_id || a.runId;
          if (rid) {
            const durableRows = await importDurableOwnership(clientKey, rid);
            const empty = r.summary.status === 'empty' || r.summary.status === 'foreign_only';
            const fresh2 = await awaitLivenessAndAdvice({
              ck: clientKey, runId: rid, owned: ownershipFor(clientKey).dispatches, durableRows,
              summary: r.summary, empty, deliveryId: r.deliveryId || null,
              effectiveTimedOut: r.timedOut === true, filtered: Boolean(r.foreign_filtered), countWindow: false,
              // The messages are as old as the read that consumed them.
              messageAt: new Date(Number.isFinite(claimed.at) ? claimed.at : Date.now()).toISOString(),
            });
            const li = fresh2.livenessInfo;
            refreshed = {
              next: fresh2.next,
              liveness: li.liveness,
              msSinceDispatch: li.msSinceDispatch,
              msSinceActivity: li.msSinceActivity,
              emptyWindowsConsecutive: li.emptyWindowsConsecutive,
              livenessReason: li.reason,
              terminalProbe: fresh2.terminalProbe || undefined,
            };
          }
        } catch {
          // Liveness could not be recomputed: say so rather than replay stale advice.
          // Every liveness-derived field is cleared together; none is replayed stale.
          const cleared = {
            liveness: 'unknown',
            livenessReason: 'launch state could not be re-read; await again for liveness',
            msSinceDispatch: null,
            msSinceActivity: null,
            emptyWindowsConsecutive: null,
            terminalProbe: undefined,
          };
          refreshed = r.summary && (r.summary.status === 'empty' || r.summary.status === 'foreign_only')
            ? { ...cleared, next: { action: 'await', detail: 'Launch state could not be re-read for this redelivered batch. Await again.', deliveryId: r.deliveryId || null } }
            : cleared;
        }
      }
      return {
        ...claimed.result,
        ...refreshed,
        redelivered: true,
        ...(fresh ? { ack_result: ackOutcomeOf(fresh) } : {}),
      };
    }
    // Another process drained it meanwhile: never run the ack a second time.
    if (fresh) return fresh;
  }
  // The CLI call runs to completion even if the caller cancels (Orca may
  // already have marked the batch handled); the caller's wait does not.
  let stashed = false;
  const stashForCancelledCaller = (result) => {
    if (stashed || !key || !hasMailboxDelivery(result)) return;
    stashed = true;
    mailboxRedelivery.put(key, result);
    log(`kept a ${op} batch whose caller cancelled, for re-delivery (${key})`);
  };
  // Cancelled during sender discovery or the join: nothing started, nothing
  // consumed. Checked right before the read so no started read goes untracked.
  if (signal?.aborted) throw requestCancelledError();
  // Cancelled reads keep running outside the stdio limiter; bound them.
  if (inflightConsumers.detachedCount >= MAX_DETACHED_CONSUMERS) {
    return {
      ok: false,
      error: { code: 'mailbox_busy', message: `${inflightConsumers.detachedCount} cancelled mailbox reads are still finishing` },
      next: { action: op, detail: `Re-call ${op} in a few seconds; earlier cancelled reads keep their batches for it.` },
    };
  }
  const work = (async () => {
    const result = await runDetachedFromCancel(() => callToolUnlocked(op, callArgs));
    if (signal?.aborted) stashForCancelledCaller(result);
    return result;
  })();
  // Every started consumer is tracked until it settles (shutdown drains all
  // of them); a cancelled one becomes joinable for the next identical call.
  const tracked = inflightConsumers.start(key || `${op}|${clientKey}|unkeyed`, work);
  if (signal) {
    const onAbort = () => tracked.detach();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(() => signal.removeEventListener('abort', onAbort), () => signal.removeEventListener('abort', onAbort));
  }
  // On cancel this rejects at once: the lock is released while `work` goes on.
  const result = await raceAbort(work, signal);
  if (key && hasMailboxDelivery(result)) {
    if (signal?.aborted) {
      stashForCancelledCaller(result);
    } else if (Array.isArray(requestContext.getStore()?.responseHooks)) {
      // The transport reports the write: keep a copy until it is out.
      const id = mailboxRedelivery.putClaimed(key, result);
      settleClaimOnResponse(key, id, op);
    }
  }
  return result;
}

function runDetachedFromCancel(fn) {
  const store = requestContext.getStore();
  if (!store?.signal) return fn();
  // The work is no longer killed by the caller's cancel, but it can still ask
  // whether that caller went away (currentCallerCancelled) before starting
  // anything new, such as a rebind or a retry.
  return requestContext.run({ ...store, signal: undefined, callerSignal: store.signal }, fn);
}

/** True inside detached work whose caller has since cancelled. */
function currentCallerCancelled() {
  return requestContext.getStore()?.callerSignal?.aborted === true;
}

async function callToolUnlocked(op, a) {
  if (op === 'health') return healthPayload({ verbose: a.verbose === true });


  if (op === 'guide') return coordinatorGuide();

  if (op === 'dispatch') {
    return dispatchWorker({
      spec: a.spec,
      objective: a.objective,
      agent: a.agent,
      worktree: a.worktree,
      name: a.name,
      repo: a.repo,
      run_id: a.runId,
      setup: a.setup,
      base_branch: a.baseBranch,
    });
  }

  if (op === 'await') {
    return awaitDispatch({
      run_id: a.runId,
      wait_ms: a.waitMs,
      ack: a.ack,
      types: a.types,
      peek: a.peek,
    });
  }

  if (op === 'release') {
    return releaseWorker({
      dispatch_id: a.dispatchId,
      terminal_handle: a.terminalHandle || a.terminal_handle || a.handle,
      task_id: a.taskId || a.task_id,
    });
  }

  if (op === 'check') {
    const waitMs = Math.min(Math.max(a.waitMs ?? AWAIT_WINDOW.defaultMs, 0), AWAIT_WINDOW.maxMs);
    const types = a.types != null ? String(a.types) : DEFAULT_WAIT_TYPES;
    let ack = a.ack != null && String(a.ack).trim() !== '' ? String(a.ack).trim() : null;
    let ackDropped = null;
    let argv = ['orchestration', 'check'];
    if (a.runId) argv.push('--run', String(a.runId));
    if (ack) argv.push('--ack', ack);
    if (a.peek) argv.push('--peek');
    if (a.all) argv.push('--all');
    if (types) argv.push('--types', types);
    if (waitMs > 0) argv.push('--wait', '--timeout-ms', String(waitMs));
    argv.push('--json');
    // Same bind rule as await (planAwaitBindAndAck): never run-use while
    // consuming an ack, even when this process has no binding yet (e.g. after
    // a restart that replayed a stashed batch). run-use bumps the consumer
    // generation, which would make the ack the caller holds stale.
    // NAS-248 P0 #4: check must not registerOwnedDispatch / claim ownership.
    if (a.runId) {
      const rid = String(a.runId);
      const sender = await resolveSenderTerminal();
      const bindPlan = planAwaitBindAndAck({ bound: isRunBound(rid, sender.handle), ack });
      if (currentCallerCancelled()) throw requestCancelledError();
      if (bindPlan.runUse) await trackedRunUse(rid, sender.handle);
    }
    try {
      argv = await withSender(argv);
    } catch (e) {
      return {
        ok: false,
        window_ms: waitMs,
        error: {
          code: 'no_sender_terminal',
          message: String(e?.message || e),
        },
      };
    }
    if (currentCallerCancelled()) throw requestCancelledError();
    let run = await runOrca(argv, { timeoutMs: waitMs + 30_000 });
    let described = describeRun(run, true);
    let staleInfo = ack ? staleFromDescribed(described, ack) : null;
    if (staleInfo && ack && !currentCallerCancelled()) {
      // Drop bad ack (often messages[].id) and retry once without it.
      ackDropped = {
        deliveryId: ack,
        reason: staleInfo.hint || 'stale_delivery',
        detail: staleInfo.message,
      };
      const retryArgv = argv.filter((t, i, arr) => {
        if (t === '--ack') return false;
        if (i > 0 && arr[i - 1] === '--ack') return false;
        return true;
      });
      run = await runOrca(retryArgv, { timeoutMs: waitMs + 30_000 });
      described = describeRun(run, true);
      staleInfo = staleFromDescribed(described, ackDropped.deliveryId);
      // Successful retry clears stale; if still stale without ack, keep envelope.
      if (described.ok !== false && !described.envelope?.error) staleInfo = null;
    }
    return {
      window_ms: waitMs,
      client_key: currentClientKey(),
      ...described,
      ack_dropped: ackDropped || undefined,
      error_detail: staleInfo || undefined,
      next: staleInfo
        ? {
            action: 'retry_check_without_ack',
            detail: staleInfo.message,
          }
        : undefined,
    };
  }

  if (op === 'cli') {
    if (!Array.isArray(a.args) || a.args.length === 0 || !a.args.every((x) => typeof x === 'string')) {
      throw new Error('action=cli requires args: non-empty string array');
    }
    const policyResult = CLI_POLICY.evaluate(a.args);
    if (!policyResult.ok) {
      return policyResult.rejection;
    }
    let argv = a.args;
    try {
      argv = await withSender(a.args);
    } catch (e) {
      const sub = a.args[0] === 'orchestration' ? a.args[1] : null;
      if (ORCH_FROM_CMDS.has(sub) || sub === 'check' || sub === 'inbox') {
        return {
          ok: false,
          error: 'no_sender_terminal',
          message: String(e?.message || e),
          rejected_argv: a.args,
        };
      }
    }
    // Output parity: always spawn walkable JSON so redaction is never a no-op.
    argv = ensureWalkableCliArgv(argv);
    const run = await runOrca(argv, { timeoutMs: a.timeoutMs, cwd: a.cwd });
    const described = describeRun(run, true);
    // NAS-248: redact foreign scrollback by RESPONSE SHAPE, not argv spelling.
    // Internal runJson (resolveSenderTerminal) is unredacted on purpose.
    applyCliOwnershipRedaction(described, a.args);
    // NAS-239 dual-route: non-question reply → also send to dispatch:<id>.
    if (
      a.args[0] === 'orchestration' &&
      String(a.args[1] || '').toLowerCase() === 'reply' &&
      described.ok !== false
    ) {
      try {
        const dual = await dualRouteNonQuestionReply(a.args, described);
        if (dual) described.escalation_reply_route = dual;
      } catch (e) {
        described.escalation_reply_route = {
          dual_routed: false,
          error: String(e?.message || e),
        };
      }
    }
    return described;
  }

  throw new Error(`unknown tool: ${op}`);
}

// --- JSON-RPC / MCP ----------------------------------------------------------
function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

async function handleRpc(msg, { sessionId } = {}) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      // Fresh MCP session on every initialize (client may omit the old id).
      const sid = sessionId && touchSession(sessionId) ? sessionId : newSessionId();
      const clientKey = currentClientKey();
      if (!sessions.has(sid)) {
        sessions.set(sid, {
          createdAt: Date.now(),
          lastSeen: Date.now(),
          authKind: 'init',
          clientKey,
        });
      } else {
        const s = touchSession(sid);
        if (s) s.clientKey = clientKey || s.clientKey;
      }
      return {
        response: rpcResult(id, {
          protocolVersion: KNOWN_PROTOCOLS.has(requested) ? requested : PROTOCOL_FALLBACK,
          capabilities: {
            tools: { listChanged: true },
            resources: { listChanged: true, subscribe: false },
          },
          serverInfo: { name: 'orca-bridge', version: VERSION },
          instructions:
            'orca-bridge v' + VERSION + ' (min ' + MIN_BRIDGE_VERSION + '). Single tool `orca` + action. ' +
            `Workers: dispatch → await(waitMs:${AWAIT_WINDOW.maxMs})×N → worker_done → release(dispatchId,terminalHandle). ` +
            'Runtime/version self-checked lazily on dispatch/await/release (errors include code+recovery). ' +
            'Empty await carries liveness active|idle|stalled|unknown — re-call while active/idle; stalled → diagnose (peek/ping/release+report). ' +
            'question → cli orchestration reply then await+ack. Prefer summary.status over next.action; honor liveness on empty. ' +
            'health = optional compact diagnostics (verbose:true for full dump). guide = waves/brief/devices/stop-conditions. ' +
            'worker_done contract auto-appended on dispatch. ' +
            'Per-OAuth-client sender pin-by-handle (0.2.12+) — no mid-wave recreate; multi-coord safe. ' +
            'worktree create --agent --prompt rejected on cli.',
        }),
        sessionId: sid,
        isInitialize: true,
      };

    }
    if (method === 'notifications/initialized' || method?.startsWith('notifications/')) {
      return { response: null, sessionId };
    }
    if (method === 'ping') return { response: rpcResult(id, {}), sessionId };
    if (method === 'tools/list') return { response: rpcResult(id, { tools: TOOLS }), sessionId };
    if (method === 'resources/list') {
      const listed = listMcpResources({
        audit: auditLog,
        registry: dispatchRegistry,
        clientKey: currentClientKey(),
      });
      return { response: rpcResult(id, listed), sessionId };
    }
    if (method === 'resources/templates/list') {
      return {
        response: rpcResult(id, {
          resourceTemplates: [
            {
              uriTemplate: 'orca-bridge://dispatches/{dispatchId}',
              name: 'dispatch-status',
              title: 'Dispatch status by id',
              description: 'In-memory status for a single dispatch_id',
              mimeType: 'application/json',
            },
            {
              uriTemplate: 'orca-bridge://transcripts/{dispatchId}',
              name: 'dispatch-transcript',
              title: 'Redacted await transcript by dispatch id',
              description: 'Mailbox excerpts captured during await (bodies redacted)',
              mimeType: 'application/json',
            },
          ],
        }),
        sessionId,
      };
    }
    if (method === 'resources/read') {
      const uri = params?.uri;
      const read = readMcpResource(uri, {
        audit: auditLog,
        registry: dispatchRegistry,
        clientKey: currentClientKey(),
      });
      if (read.error) {
        return { response: rpcError(id, -32002, read.error), sessionId };
      }
      return { response: rpcResult(id, read), sessionId };
    }
    if (method === 'tools/call') {
      const started = Date.now();
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const action = resolveOrcaAction(toolName, toolArgs);
      try {
        const result = await callTool(toolName, toolArgs);
        const durationMs = Date.now() - started;
        const failedCode = isFailedToolResult(result)
          ? String(result.error?.code || result.code || result.stage || result.mode || 'ok:false')
          : null;
        log(`tool ${toolName} action=${action} ${failedCode ? `FAILED ${failedCode}` : 'ok'} ${durationMs}ms`);
        try {
          auditLog.appendEvent({
            tool: toolName || 'orca',
            action,
            args: toolArgs,
            clientKey: currentClientKey(),
            outcome: 'ok',
            durationMs,
          });
        } catch (ae) {
          log(`audit append WARN ${ae.message || ae}`);
        }
        // structuredContent for health + await (outputSchema on tool); a
        // payload with ok:false is a tool error (isError) for MCP clients.
        const payload = toolCallPayload(result, { structured: STRUCTURED_OUTPUT_ACTIONS.has(action) });
        return {
          response: rpcResult(id, payload),
          sessionId,
        };
      } catch (e) {
        const durationMs = Date.now() - started;
        log(`tool ${toolName} action=${action} ERROR ${e.message}`);
        try {
          auditLog.appendEvent({
            tool: toolName || 'orca',
            action,
            args: toolArgs,
            clientKey: currentClientKey(),
            outcome: 'error',
            error: e.message,
            durationMs,
          });
        } catch (ae) {
          log(`audit append WARN ${ae.message || ae}`);
        }
        return {
          response: rpcResult(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true }),
          sessionId,
        };
      }
    }
    if (isNotification) return { response: null, sessionId };
    return { response: rpcError(id, -32601, `method not found: ${method}`), sessionId };
  } catch (e) {
    return { response: isNotification ? null : rpcError(id, -32603, e.message), sessionId };
  }
}

// --- Auth ---------------------------------------------------------------------
function tokenMatches(candidate) {
  return tokenMatchesCore(candidate, TOKEN);
}
// extractBearer imported from security-core.mjs

/**
 * Auth for protected paths.
 * Accepts (in order):
 *  1) Bearer master token or issued OAuth access token
 *  2) path prefix /t/<master-token>/…
 *  3) valid Mcp-Session-Id (session created after a successful initialize) —
 *     needed because Streamable HTTP clients on GET SSE often send only the sid.
 * @returns {{ path: string, sessionId: string, authKind: string, clientKey: string, bearer: string } | null}
 * See docs/design.md#auth-order-for-protected-paths.
 */
function authenticate(req) {
  pruneSessions();
  const rawPath = req.url || '/';
  const bearer = extractBearer(req);
  let authKind = '';
  if (bearer) {
    if (tokenMatches(bearer)) authKind = 'bearer-master';
    else if (issuedTokens.has(bearer)) authKind = 'bearer-oauth';
  }
  let pathOut = null;
  if (authKind) {
    pathOut = rawPath;
  } else {
    const m = rawPath.match(/^\/t\/([^/]+)(\/.*)?$/);
    if (m && tokenMatches(decodeURIComponent(m[1]))) {
      authKind = 'path-token';
      pathOut = m[2] || '/';
    }
  }
  const sid = sessionIdFrom(req);
  let sessionRec = null;
  if (!authKind && sid) {
    sessionRec = touchSession(sid);
    if (sessionRec) {
      authKind = 'session';
      pathOut = rawPath.replace(/^\/t\/[^/]+/, '') || '/';
      // path-token prefix already stripped only in branch above; for session-only
      // the URL is normally /mcp without /t/.
      if (rawPath.startsWith('/t/')) {
        // session alone must not unlock arbitrary /t/<wrong>/ — keep raw if no path auth
        pathOut = rawPath;
      } else {
        pathOut = rawPath;
      }
    }
  } else if (authKind && sid) {
    sessionRec = touchSession(sid);
  }
  if (!authKind || pathOut == null) return null;

  const clientKey = deriveClientKey({
    authKind,
    bearer: authKind === 'bearer-oauth' ? bearer : '',
    sessionId: sid,
    sessionClientKey: sessionRec?.clientKey || null,
  });
  // Persist identity on the MCP session so SSE / sid-only requests keep the same sender.
  if (sid && sessionRec) {
    sessionRec.clientKey = clientKey;
    sessionRec.authKind = authKind || sessionRec.authKind;
  }

  return {
    path: pathOut,
    sessionId: sid,
    authKind,
    clientKey,
    bearer: authKind === 'bearer-oauth' ? bearer : '',
  };
}

function wantsEventStream(req) {
  const accept = String(req.headers['accept'] || '');
  return accept.split(',').some((part) => part.trim().toLowerCase().startsWith('text/event-stream'));
}

/** CORS for browser-based MCP clients (Hyperagent OAuth UI / fetch). Bearer, not cookies. */
function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers':
      'Authorization, Content-Type, Accept, Mcp-Session-Id, Last-Event-ID, MCP-Protocol-Version',
    'access-control-expose-headers':
      'Mcp-Session-Id, mcp-session-id, WWW-Authenticate, www-authenticate',
    'access-control-max-age': '86400',
  };
}

/**
 * Streamable HTTP POST response.
 * When Accept includes text/event-stream, many clients (incl. strict Streamable HTTP)
 * only parse SSE `event: message` frames — plain application/json → empty tool list.
 */
function sendRpc(req, res, reply, { sessionId, status = 200 } = {}) {
  const headers = { ...corsHeaders() };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (reply === null) {
    res.writeHead(202, headers);
    return res.end();
  }
  const body = JSON.stringify(reply);
  if (wantsEventStream(req)) {
    res.writeHead(status, {
      ...headers,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    // Single-message SSE stream; final response ends the stream (spec OK).
    res.write(`event: message\ndata: ${body}\n\n`);
    return res.end();
  }
  res.writeHead(status, { ...headers, 'content-type': 'application/json' });
  return res.end(body);
}

/** Open SSE stream for GET (server→client). Keepalive comment every SSE_KEEPALIVE_MS. */
function openSse(req, res, { sessionId } = {}) {
  const headers = {
    ...corsHeaders(),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  res.writeHead(200, headers);
  // First bytes: padding/comment so proxies commit response headers.
  res.write(': connected\n\n');
  const timer = setInterval(() => {
    if (res.writableEnded) return;
    try { res.write(`: keepalive ${Date.now()}\n\n`); }
    catch { /* closed */ }
  }, SSE_KEEPALIVE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  const cleanup = () => clearInterval(timer);
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

// --- hindsight proxy ------------------------------------------------------------
function proxyHindsight(req, res, subPath) {
  const target = new URL(subPath + (req.url.includes('?') ? '?' + req.url.split('?').slice(1).join('?') : ''), HINDSIGHT_URL);
  const headers = { ...req.headers, host: HINDSIGHT_URL.host };
  delete headers['authorization'];
  const upstream = http.request(target, { method: req.method, headers }, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res); // SSE passes through unchanged
  });
  upstream.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'hindsight upstream unreachable', detail: e.message }));
  });
  req.pipe(upstream);
}

// --- HTTP server ---------------------------------------------------------------
// In --stdio mode stdout is the JSON-RPC stream only — all logs go to stderr.
function log(...a) {
  const sink = STDIO_MODE ? console.error : console.log;
  sink(new Date().toISOString(), ...a);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

// --- OAuth endpoints (open: they are the auth mechanism) --------------------
// See docs/design.md#path-inserted-well-known-rfc-8414--9728.
async function handleOAuth(req, res, cleanPath, origin) {
  // Discovery: authorization server metadata (RFC 8414).
  // Prefix match: RFC 8414/9728 allow path-inserted well-known
  // (/.well-known/oauth-authorization-server/<resource-path>) — clients hit both
  // forms. Exact equality broke registration of path-scoped resources
  // (e.g. /hindsight/mcp/omp/).
  if (cleanPath.startsWith('/.well-known/oauth-authorization-server') || cleanPath.startsWith('/.well-known/openid-configuration')) {
    return sendJson(res, 200, {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256', 'plain'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: ['orca'],
    }, { 'access-control-allow-origin': '*' });
  }
  // Discovery: protected resource metadata (RFC 9728), path-inserted form:
  // /.well-known/oauth-protected-resource/<resource-path>. `resource` in the
  // response must match the URL the client registers (/mcp,
  // /hindsight/mcp/omp/, …) or a strict client rejects the metadata.
  if (cleanPath.startsWith('/.well-known/oauth-protected-resource')) {
    const suffix = cleanPath.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
    return sendJson(res, 200, {
      resource: `${origin}${suffix}`,
      authorization_servers: [origin],
      scopes_supported: ['orca'],
    }, { 'access-control-allow-origin': '*' });
  }
  // Dynamic Client Registration (RFC 7591) — accept any public client.
  if (cleanPath === '/register' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* empty body */ }
    const clientId = 'orca-bridge-' + b64url(randomBytes(9));
    return sendJson(res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: body.redirect_uris || [],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    });
  }
  // Authorization endpoint — GET shows the form; POST checks the master token.
  if (cleanPath === '/authorize') {
    const u = new URL(req.url, origin);
    const q = u.searchParams;
    if (req.method === 'GET') {
      const redirectUri = q.get('redirect_uri') || '';
      if (!redirectAllowed(redirectUri)) {
        return sendJson(res, 400, { error: 'invalid redirect_uri', allowed_prefixes: REDIRECT_ALLOW });
      }
      const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'response_type']
        .map((k) => `<input type="hidden" name="${k}" value="${(q.get(k) || '').replace(/"/g, '&quot;')}">`).join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset="utf-8"><title>orca-bridge · authorize</title>
<style>body{font:15px/1.5 system-ui;max-width:420px;margin:12vh auto;padding:0 20px}
h1{font-size:19px}input[type=password]{width:100%;padding:10px;font-size:15px;box-sizing:border-box}
button{margin-top:14px;padding:10px 18px;font-size:15px;cursor:pointer}small{color:#666}</style>
<h1>orca-bridge → Hyperagent</h1>
<p>Paste the bridge master token to grant Hyperagent access.</p>
<form method="POST" action="/authorize">${hidden}
<input type="password" name="master_token" placeholder="ORCA_BRIDGE_TOKEN" autofocus>
<button type="submit">Authorize</button></form>
<p><small>The token is not stored in Hyperagent settings — only here, once.</small></p>`);
    }
    if (req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      if (!tokenMatches(form.get('master_token') || '')) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<meta charset="utf-8"><p>Invalid token. <a href="javascript:history.back()">Back</a></p>');
      }
      const redirectUri = form.get('redirect_uri') || '';
      if (!redirectAllowed(redirectUri)) return sendJson(res, 400, { error: 'invalid redirect_uri' });
      pruneCodes();
      const code = b64url(randomBytes(24));
      authCodes.set(code, {
        codeChallenge: form.get('code_challenge') || '',
        method: form.get('code_challenge_method') || 'plain',
        redirectUri,
        clientId: form.get('client_id') || '',
        expiresAt: Date.now() + AUTH_CODE_TTL_MS,
      });
      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      if (form.get('state')) back.searchParams.set('state', form.get('state'));
      log('oauth: authorization code issued');
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    res.writeHead(405); return res.end();
  }
  // Token endpoint — exchange code (with PKCE check) for an access token.
  if (cleanPath === '/token' && req.method === 'POST') {
    const form = new URLSearchParams(await readBody(req));
    if (form.get('grant_type') !== 'authorization_code') {
      return sendJson(res, 400, { error: 'unsupported_grant_type' });
    }
    pruneCodes();
    const code = form.get('code') || '';
    const entry = authCodes.get(code);
    if (!entry) return sendJson(res, 400, { error: 'invalid_grant' });
    authCodes.delete(code);
    if (form.get('redirect_uri') && form.get('redirect_uri') !== entry.redirectUri) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    }
    if (!pkceOk(form.get('code_verifier') || '', entry.codeChallenge, entry.method)) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE failed' });
    }
    const accessToken = 'obt_' + b64url(randomBytes(32));
    issuedTokens.add(accessToken);
    persistTokens();
    log('oauth: access token issued');
    return sendJson(res, 200, { access_token: accessToken, token_type: 'Bearer', scope: 'orca' },
      { 'cache-control': 'no-store' });
  }
  return false; // not an OAuth path
}

/**
 * Unauthenticated (HMAC capability) worker orch relay.
 * Lives before the bearer gate so uid 994 never needs ORCA_BRIDGE_TOKEN.
 */
async function handleWorkerOrchHttp(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' });
  }
  // Only an isolated Linux bridge serves workers (design §6).
  if (!WORKER_ISOLATION.enabled || process.platform !== 'linux') {
    return sendJson(res, 503, { ok: false, error: 'worker_relay_disabled', message: 'worker isolation not enabled' });
  }
  if (!WORKER_ISOLATION.hmacSecret) {
    return sendJson(res, 503, { ok: false, error: 'worker hmac not configured' });
  }
  let body;
  try {
    body = JSON.parse(await readBody(req, 256 * 1024));
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: 'invalid json: ' + (e?.message || e) });
  }
  const token = typeof body?.capability === 'string' ? body.capability : '';
  const argv = Array.isArray(body?.argv) ? body.argv.map(String) : [];
  const verified = verifyWorkerCapability(token, WORKER_ISOLATION.hmacSecret, {});
  if (!verified.ok) {
    log(`worker-orch deny code=${verified.code}`);
    return sendJson(res, 401, { ok: false, error: verified.code, message: verified.message });
  }
  // The capability counts only while its launch is committed in the current
  // generation and this exact token is the one that was committed (design §6).
  const claims = verified.payload;
  const admit = launchAdmitted(String(claims.gen), String(claims.launchId));
  const st = admit.state || null;
  if (!admit.ok || !st ||
      String(st.dispatchId || '') !== String(claims.dispatchId || '') ||
      String(st.taskId || '') !== String(claims.taskId || '') ||
      String(st.tokenDigest || '') !== sha256Hex(token)) {
    const code = admit.ok ? 'capability_not_committed' : (admit.reason || 'capability_not_committed');
    log(`worker-orch deny code=${code}`);
    return sendJson(res, 403, { ok: false, error: 'capability_not_committed', message: `capability not admitted (${code})` });
  }
  const parsed = parseWorkerOrchArgv(argv);
  const authz = authorizeWorkerOrch({ parsed, payload: verified.payload });
  if (!authz.ok) {
    log(`worker-orch deny code=${authz.code}`);
    return sendJson(res, 403, { ok: false, error: authz.code, message: authz.message });
  }

  const relayArgv = [...parsed.relayArgv];
  if (!relayArgv.includes('--json')) relayArgv.push('--json');
  const expectedDispatch = verified.payload.dispatchId;
  const expectedTask = verified.payload.taskId;
  if (expectedDispatch && !relayArgv.includes('--dispatch-id')) {
    relayArgv.push('--dispatch-id', String(expectedDispatch));
  }
  if (expectedTask && !relayArgv.includes('--task-id')) {
    relayArgv.push('--task-id', String(expectedTask));
  }
  // Do NOT inject the coordinator pin. Worker lifecycle signals must come
  // from the dispatched pane; --from is the worker terminal handle.
  // The sender is always the capability's signed worker tab.
  const signedFrom = verified.payload.terminalHandle;
  const givenFrom = getArgFlag(relayArgv, '--from');
  if (givenFrom && (!signedFrom || String(givenFrom) !== String(signedFrom))) {
    log('worker-orch deny code=from_mismatch');
    return sendJson(res, 403, { ok: false, error: 'from_mismatch', message: '--from must be the worker tab this capability was minted for' });
  }
  if (signedFrom && !givenFrom) relayArgv.push('--from', String(signedFrom));

  // A brief-ack is forwarded only once its binding verifies exactly.
  if (parsed.type === 'heartbeat' && parsed.body) {
    let pre;
    try {
      pre = await briefAckPrecheck(claims, parsed.body);
    } catch {
      pre = { forward: false, status: 503, error: 'brief_ack_not_recorded' };
    }
    if (!pre.forward) {
      log(`worker-orch brief-ack not forwarded dispatch=${verified.payload.dispatchId || '-'} (${pre.error})`);
      return sendJson(res, pre.status, {
        ok: false,
        exitCode: 1,
        error: pre.error,
        retryable: pre.status === 503,
        message: pre.status === 503
          ? 'the brief-ack could not be verified; send the same brief-ack again'
          : 'this brief-ack does not match the brief of this launch; re-read the brief and send its exact brief-ack line',
      });
    }
  }

  const timeoutMs = parsed.verb === 'ask' ? 620_000 : 60_000;
  log(`worker-orch relay op=${authz.op} dispatch=${expectedDispatch || '-'} verb=${parsed.verb}`);
  const described = await runJson(relayArgv, { timeoutMs, injectSender: false });
  const lifecycle = described?.envelope?.result?.lifecycle;
  const rejected = lifecycle && lifecycle.action === 'rejected';
  const ok = !rejected && (envOk(described) || described?.ok === true);
  // A relayed brief-ack is the delivery evidence (design §5 step 8). It is
  // answered as success only once the durable row says running; otherwise the
  // worker is told to send the ack again.
  if (ok && parsed.type === 'heartbeat' && parsed.body) {
    let ack;
    try {
      ack = await confirmBriefDelivery(String(claims.dispatchId), parsed.body, claims);
    } catch (e) {
      ack = { matched: true, retry: true, reason: String(e?.message || e) };
    }
    // Success only for the exact durable `running` row of this launch.
    if (ack.matched && ack.mismatch) {
      log(`worker-orch brief-ack with a wrong nonce dispatch=${expectedDispatch || '-'}`);
      return sendJson(res, 409, {
        ok: false,
        exitCode: 1,
        error: 'brief_ack_mismatch',
        retryable: false,
        message: 'this brief-ack does not match the brief of this launch; re-read the brief and send its exact brief-ack line',
      });
    }
    if (ack.matched && ack.ended) {
      log(`worker-orch brief-ack for an ended launch dispatch=${expectedDispatch || '-'} (${ack.view || ack.lifecycle})`);
      return sendJson(res, 409, {
        ok: false,
        exitCode: 1,
        error: 'launch_ended',
        retryable: false,
        message: 'this launch was stopped; do not start the task',
      });
    }
    if (ack.matched && (ack.retry || ack.lifecycle !== 'running')) {
      log(`worker-orch brief-ack not recorded dispatch=${expectedDispatch || '-'} (${ack.reason || 'unknown'})`);
      return sendJson(res, 503, {
        ok: false,
        exitCode: 1,
        error: 'brief_ack_not_recorded',
        retryable: true,
        message: 'the brief-ack was relayed but not recorded; send the same brief-ack again',
      });
    }
  }
  return sendJson(res, ok ? 200 : 502, {
    ok,
    exitCode: ok ? 0 : 1,
    stdout: described?.stdout || '',
    result: described?.envelope?.result ?? described?.envelope ?? null,
    error: ok
      ? undefined
      : (lifecycle?.reason
        || described?.envelope?.error
        || described?.error
        || 'relay failed'),
  });
}

const server = http.createServer(async (req, res) => {
  const origin = originFor(req);
  const requestAbort = bindHttpRequestAbort(req, res);
  const preAuthPath = (req.url || '/').split('?')[0];
  logRequest(req);

  // CORS preflight — must not require auth (browser OAuth / MCP fetch).
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    return res.end();
  }

  // NAS-258: HMAC-gated worker orch relay — before bearer token gate.
  if (preAuthPath === '/worker/orch') {
    return handleWorkerOrchHttp(req, res);
  }

  // OAuth endpoints and discovery are handled BEFORE the token gate.
  if (preAuthPath.startsWith('/.well-known/') || preAuthPath === '/authorize'
      || preAuthPath === '/token' || preAuthPath === '/register') {
    const handled = await handleOAuth(req, res, preAuthPath, origin);
    if (handled !== false) return;
  }

  const auth = authenticate(req);
  if (auth === null) {
    log(`401 ${req.method} <redacted-path> auth=0 sid=${sessionIdFrom(req) ? '1' : '0'}`);
    res.writeHead(401, {
      ...corsHeaders(),
      'content-type': 'application/json',
      // MCP clients use this header to find protected-resource metadata → OAuth.
      // Path-inserted (RFC 9728): metadata for the specific requested resource.
      'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${preAuthPath === '/' ? '/mcp' : preAuthPath}"`,
    });
    return res.end(JSON.stringify({ error: 'unauthorized' }));
  }
  const cleanPath = auth.path.split('?')[0];
  let sessionId = (auth.sessionId && touchSession(auth.sessionId)) ? auth.sessionId : '';
  const clientKey = auth.clientKey || 'default';

  return requestContext.run({ clientKey, sessionId, authKind: auth.authKind, signal: requestAbort.signal }, async () => {
  if (cleanPath.startsWith('/hindsight/') || cleanPath === '/hindsight') {
    const sub = cleanPath.replace(/^\/hindsight/, '') || '/';
    log(`${req.method} hindsight${sub}`);
    return proxyHindsight(req, res, sub);
  }

  if (cleanPath === '/mcp' || cleanPath === '/') {
    // --- Streamable HTTP: GET opens optional server→client SSE ---
    if (req.method === 'GET') {
      if (!wantsEventStream(req)) {
        res.writeHead(405, {
          ...corsHeaders(),
          'content-type': 'application/json',
          allow: 'GET, POST, DELETE, OPTIONS',
        });
        return res.end(JSON.stringify({
          error: 'method not allowed without Accept: text/event-stream; use POST for JSON-RPC or GET with SSE Accept',
        }));
      }
      // Session optional on GET: if the client arrived with only Bearer, mint a sid
      // so later POSTs with Mcp-Session-Id are recognized.
      if (!sessionId || !touchSession(sessionId)) {
        sessionId = newSessionId();
        sessions.set(sessionId, {
          createdAt: Date.now(),
          lastSeen: Date.now(),
          authKind: auth.authKind,
          clientKey,
        });
      } else {
        const s = sessions.get(sessionId);
        if (s) s.clientKey = clientKey;
      }
      log(`sse open sid=${sessionId.slice(0, 6)}… auth=${auth.authKind} client=${clientKey.slice(0, 18)}`);
      return openSse(req, res, { sessionId });
    }

    if (req.method === 'DELETE') {
      if (sessionId && sessions.has(sessionId)) {
        sessions.delete(sessionId);
        log(`session deleted ${sessionId.slice(0, 6)}…`);
      }
      res.writeHead(200, {
        ...corsHeaders(),
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      });
      return res.end();
    }

    if (req.method !== 'POST') {
      res.writeHead(405, {
        ...corsHeaders(),
        'content-type': 'application/json',
        allow: 'GET, POST, DELETE, OPTIONS',
      });
      return res.end(JSON.stringify({ error: 'method not allowed' }));
    }

    let msg;
    try { msg = JSON.parse(await readBody(req)); }
    catch (e) {
      return sendRpc(req, res, rpcError(null, -32700, 'parse error: ' + e.message), { status: 400 });
    }
    if (Array.isArray(msg)) {
      return sendRpc(req, res, rpcError(null, -32600, 'batching not supported'), { status: 400 });
    }

    log(`rpc ${msg.method} auth=${auth.authKind} client=${clientKey.slice(0, 18)}`);
    const handled = await handleRpc(msg, { sessionId });
    const reply = handled.response;
    sessionId = handled.sessionId || sessionId;
    // Keep session identity aligned after initialize issues a new sid.
    if (sessionId) {
      const s = sessions.get(sessionId);
      if (s) s.clientKey = clientKey;
      else {
        sessions.set(sessionId, {
          createdAt: Date.now(),
          lastSeen: Date.now(),
          authKind: auth.authKind,
          clientKey,
        });
      }
    }
    return sendRpc(req, res, reply, { sessionId });
  }

  res.writeHead(404, { ...corsHeaders(), 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
  }); // requestContext.run
});

// --- Transport selection: --stdio (local hosts) or Streamable HTTP (default) ---

/**
 * Boot check: the bridge must own the state it persists.
 *
 * A privileged install/upgrade/migration can replace ~/.orca-bridge-tokens.json
 * with a root-owned inode. Nothing then fails loudly — the bridge just starts
 * with an empty token set and every client silently re-authorizes, so this is
 * worth one noisy line at boot. See docs/design.md#state-file-ownership.
 */
function logStateOwnershipWarnings() {
  const warnings = stateOwnershipWarnings([TOKEN_STORE, SENDER_PIN_STORE, OWNERSHIP_STORE, AUDIT_DIR]);
  for (const w of warnings) log(`WARN: ${w}`);
  return warnings.length;
}

/**
 * stdio transport (MCP 2025-11-25): newline-delimited JSON-RPC on stdin/stdout.
 * Auth is env-only (ORCA_BRIDGE_TOKEN already required at boot). No OAuth browser flow.
 * Shared handleRpc / callTool — identical tool surface to HTTP mode.
 */
let stdoutClosed = false;
let stdoutPendingWrites = 0;
/**
 * Output backpressure: past STDOUT_HIGH_WATER unflushed messages the stdio
 * loop stops reading input (no new requests, pings or cancels produce more
 * output) until the reader drains to STDOUT_LOW_WATER. Progress heartbeats are
 * skipped while anything above the low-water mark is pending.
 */
const STDOUT_HIGH_WATER = 256;
const STDOUT_LOW_WATER = 64;
/** @type {(paused: boolean) => void} */
let onStdoutPressure = () => {};
/** @type {(() => void)[]} */
let stdoutDrainWaiters = [];

/**
 * Resolves once this message has been handed to the OS: true when the write
 * succeeded, false when it failed or stdout was already closed. A successful
 * OS write is not proof that the client processed the message, but a failed
 * one is proof that it did not.
 */
function writeStdioMessage(msg) {
  if (stdoutClosed) return Promise.resolve(false);
  // Compact single-line JSON; embedded newlines in string values are escaped.
  stdoutPendingWrites += 1;
  if (stdoutPendingWrites === STDOUT_HIGH_WATER) onStdoutPressure(true);
  return new Promise((resolve) => {
    let line;
    try {
      line = JSON.stringify(msg) + '\n';
    } catch {
      line = JSON.stringify(rpcError(msg?.id ?? null, -32603, 'response not serializable')) + '\n';
    }
    process.stdout.write(line, (err) => {
      stdoutPendingWrites -= 1;
      if (stdoutPendingWrites === STDOUT_LOW_WATER) onStdoutPressure(false);
      if (stdoutPendingWrites === 0) {
        const waiters = stdoutDrainWaiters;
        stdoutDrainWaiters = [];
        for (const w of waiters) w();
      }
      resolve(!err && !stdoutClosed);
    });
  });
}

/** Resolves once every response handed to stdout has been flushed (or stdout closed). */
function stdoutFlushed() {
  if (stdoutPendingWrites === 0 || stdoutClosed) return Promise.resolve();
  return new Promise((resolve) => stdoutDrainWaiters.push(resolve));
}

function startStdioServer() {
  const clientKey = 'master'; // env master token; same identity as bearer-master over HTTP
  let sessionId = '';
  let shuttingDown = false;
  // `initialize` runs exclusively; every later request waits for it to settle.
  // Everything else runs concurrently (orch mutations are still serialized per
  // client by withClientOrchLock), so ping / cancel / a second call are never
  // stuck behind a long dispatch or await. See lib/stdio-session.mjs.
  let initGate = Promise.resolve();
  /** @type {Map<string, { controller: AbortController, promise: Promise<void> }>} */
  const inflight = new Map();

  const concurrency = resolveStdioConcurrency(process.env);
  const limiter = createConcurrencyLimiter(concurrency);
  let aborting = false;

  const abortInflight = (reason) => {
    if (aborting) return;
    aborting = true;
    for (const { controller } of inflight.values()) controller.abort(new Error(`shutdown: ${reason}`));
  };

  // EOF drains gracefully; the first SIGINT/SIGTERM escalates the same drain
  // to an abort (reads are killed; started mutations, which ignore cancel,
  // still finish and persist). Only a SECOND termination signal forces exit.
  // A closed output pipe (EPIPE) joins the drain like an abort but never
  // counts as a signal, so it cannot cut a mutation's cleanup short.
  let terminationSignals = 0;
  const onSignal = (sig) => {
    terminationSignals += 1;
    if (terminationSignals >= 2) {
      log(`stdio forced exit (${sig}) inflight=${inflight.size}`);
      const timer = setTimeout(() => process.exit(1), 1_000);
      timer.unref?.();
      stdoutFlushed().finally(() => process.exit(1));
      return;
    }
    shutdown(sig, { abort: true });
  };
  const shutdown = (reason, { abort = false } = {}) => {
    if (abort) abortInflight(reason);
    if (shuttingDown) {
      if (abort) log(`stdio shutdown escalated (${reason}) inflight=${inflight.size}`);
      return;
    }
    shuttingDown = true;
    log(`stdio shutdown (${reason}) inflight=${inflight.size}`);
    try { rl.close(); } catch { /* already closed */ }
    // Drain in-flight RPC and flush their responses before exit, so a client
    // that closed stdin after its last request still gets whole NDJSON lines.
    // Cancelled consuming calls still polling Orca finish too, so a batch
    // they take is stashed for re-delivery instead of lost with the process.
    Promise.allSettled([...inflight.values()].map((x) => x.promise))
      .then(() => inflightConsumers.settledAll())
      .then(() => stdoutFlushed())
      .finally(() => process.exit(0));
  };

  process.stdout.on('error', (e) => {
    // Reader went away (EPIPE): nothing can be delivered any more.
    stdoutClosed = true;
    const waiters = stdoutDrainWaiters;
    stdoutDrainWaiters = [];
    for (const w of waiters) w();
    log(`stdio stdout error (${e?.code || e?.message || e}); stopping`);
    shutdown('stdout-closed', { abort: true });
  });

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });
  onStdoutPressure = (paused) => {
    if (shuttingDown) return;
    if (paused) {
      log(`stdio output backlog (${stdoutPendingWrites} unflushed); pausing input`);
      rl.pause();
    } else {
      rl.resume();
    }
  };

  /** Progress heartbeats from acceptance (also while queued) until settle. */
  function startProgress(msg, controller) {
    const progressToken = progressTokenFor(msg);
    if (progressToken == null || STDIO_PROGRESS_MS <= 0) return () => {};
    const startedMs = Date.now();
    let n = 0;
    const timer = setInterval(() => {
      if (controller.signal.aborted) return;
      if (stdoutPendingWrites > STDOUT_LOW_WATER) return; // reader is behind: skip a heartbeat
      n += 1;
      writeStdioMessage(progressNotification(progressToken, n, Date.now() - startedMs, msg));
    }, STDIO_PROGRESS_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  // Resolves only after the response has been handed to stdout, so a
  // concurrency slot also bounds output still buffered for a slow reader.
  function runRequest(msg, controller) {
    /** @type {((delivered: boolean) => void)[]} */
    const responseHooks = [];
    const settle = (delivered) => {
      for (const fn of responseHooks.splice(0)) {
        try { fn(delivered); } catch (e) { log(`stdio response hook ERROR ${e?.message || e}`); }
      }
      return undefined;
    };
    return requestContext.run(
      { clientKey, sessionId, authKind: 'stdio-env', signal: controller.signal, responseHooks },
      () => handleRpc(msg, { sessionId }),
    ).then((handled) => {
      if (handled.sessionId) sessionId = handled.sessionId;
      // MCP: after notifications/cancelled the receiver SHOULD NOT respond.
      if (controller.signal.aborted) return settle(false);
      // Delivered = written AND not cancelled meanwhile: a client that sent
      // notifications/cancelled during a pending write discards the line, so
      // the batch stays queued for its next call.
      if (handled.response != null) {
        return writeStdioMessage(handled.response).then((ok) => settle(responseDelivered(ok, controller.signal)));
      }
      return settle(false);
    }, (e) => {
      if (controller.signal.aborted) {
        log(`stdio rpc cancelled ${msg.method} id=${msg.id}`);
        return settle(false);
      }
      log(`stdio rpc ERROR ${e?.message || e}`);
      settle(false);
      if (msg.id !== undefined && msg.id !== null) {
        return writeStdioMessage(rpcError(msg.id, -32603, e?.message || String(e)));
      }
      return undefined;
    });
  }

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed || shuttingDown) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (e) {
      writeStdioMessage(rpcError(null, -32700, 'parse error: ' + e.message));
      return;
    }
    if (Array.isArray(msg)) {
      writeStdioMessage(rpcError(null, -32600, 'batching not supported'));
      return;
    }
    if (!msg || typeof msg !== 'object') {
      writeStdioMessage(rpcError(null, -32600, 'invalid request'));
      return;
    }
    const kind = classifyStdioMessage(msg);
    log(`stdio rpc ${msg.method || '(response)'} client=${clientKey}`);

    if (kind === 'response') return; // we never send server→client requests
    if (kind === 'invalid') {
      log(`WARN: ignored id-less ${msg.method} (requests need an id)`);
      return;
    }
    if ((kind === 'ping' || kind === 'request') && inflight.has(requestKey(msg.id))) {
      // JSON-RPC ids must be unique while in flight. Keep tracking (and the
      // cancel target) on the original; answer with id null so the client
      // cannot mistake this error for the original request's response.
      log(`WARN: rejected duplicate in-flight request id ${msg.id}`);
      writeStdioMessage(rpcError(null, -32600, `duplicate in-flight request id ${JSON.stringify(msg.id)}`));
      return;
    }
    if (kind === 'ping') {
      writeStdioMessage(rpcResult(msg.id, {}));
      return;
    }
    if (kind === 'cancel') {
      const key = requestKey(msg.params?.requestId);
      const entry = key && inflight.get(key);
      if (entry) entry.controller.abort(new Error(`cancelled: ${msg.params?.reason || 'client request'}`));
      return;
    }

    const controller = new AbortController();
    const key = kind === 'request' ? requestKey(msg.id) : null;
    // A request cancelled while waiting for initialize or a free slot never
    // starts (mutations would otherwise run detached from that cancel).
    const startRequest = () => (controller.signal.aborted
      ? Promise.resolve()
      : runRequest(msg, controller));
    let promise;
    if (msg.method === 'initialize') {
      promise = initGate.then(startRequest);
      initGate = promise.catch(() => {});
    } else if (kind === 'request') {
      const stopProgress = startProgress(msg, controller);
      promise = initGate.then(() => limiter.run(startRequest, controller.signal)).catch((e) => {
        if (controller.signal.aborted) return undefined;
        if (e instanceof StdioBusyError) return writeStdioMessage(rpcError(msg.id, -32000, e.message));
        throw e;
      }).finally(stopProgress);
    } else {
      promise = initGate.then(startRequest);
    }
    const settled = promise.catch((e) => log(`stdio chain ERROR ${e?.message || e}`));
    const entryKey = key || `notification:${Math.random()}`;
    inflight.set(entryKey, { controller, promise: settled });
    settled.finally(() => {
      if (inflight.get(entryKey)?.promise === settled) inflight.delete(entryKey);
    });
  });

  rl.on('close', () => shutdown('stdin-eof'));
  process.stdin.on('end', () => shutdown('stdin-end'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  log(`orca-bridge v${VERSION} stdio mode (protocol ${PROTOCOL_TARGET})`);
  log(`orca binary: ${orcaBinary()} (${ORCA_BINARY.source}) | auth=ORCA_BRIDGE_TOKEN (env)`);
  log(`store signer: ${STORE_SIGNER_RESOLUTION.mode}${storeSigner ? '' : ' (unavailable)'}`);
  log(`stdio concurrency: ${concurrency.maxActive} active, ${concurrency.maxQueued} queued`);
  log(`toolsets: [${TOOLSET_GATE.enabledList.join(',')}] source=${TOOLSET_GATE.source}` +
    (TOOLSET_GATE.readOnly ? ' read-only' : ''));
  logStateOwnershipWarnings();
}

function startHttpServer() {
  const PORT = LISTEN_PORT;
  server.listen(PORT, '127.0.0.1', () => {
    BOUND_PORT = server.address()?.port || PORT;
    log(`orca-bridge v${VERSION} listening on 127.0.0.1:${BOUND_PORT}`);
    log(`orca binary: ${orcaBinary()} | hindsight proxy → ${HINDSIGHT_URL.href}`);
    log(`toolsets: [${TOOLSET_GATE.enabledList.join(',')}] source=${TOOLSET_GATE.source}` +
      (TOOLSET_GATE.readOnly ? ' read-only' : ''));
    log('expose via: tailscale funnel --bg ' + PORT);
    logStateOwnershipWarnings();
  });
}

if (STDIO_MODE) {
  startStdioServer();
} else {
  startHttpServer();
}
