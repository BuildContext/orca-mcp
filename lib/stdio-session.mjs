/**
 * Pure helpers for the stdio transport's request scheduling.
 *
 * The stdio loop used to run every JSON-RPC line strictly in sequence. Behind a
 * desktop host that relays tools to cloud chats, a 3-minute `dispatch` then
 * blocked `ping` and `notifications/cancelled`, which looks like a hung server.
 * server.mjs now answers ping inline, aborts on cancel, and runs other requests
 * concurrently (after `initialize`). These helpers keep that logic testable.
 */

export const STDIO_PROGRESS_DEFAULT_MS = 10_000;
export const STDIO_PROGRESS_MIN_MS = 1_000;
/** Node turns timer delays above 2^31-1 ms into 1 ms; stay far below. */
export const STDIO_PROGRESS_MAX_MS = 3_600_000;
export const STDIO_MAX_ACTIVE_DEFAULT = 8;
export const STDIO_MAX_QUEUED_DEFAULT = 64;

/**
 * 'invalid' = a request-only method (tools/call, initialize, …) sent without
 * an id. It is ignored: running it as a notification would bypass the
 * concurrency limit and nobody could cancel or receive it.
 * @returns {'response'|'ping'|'cancel'|'notification'|'request'|'invalid'}
 */
export function classifyStdioMessage(msg) {
  const hasId = msg.id !== undefined && msg.id !== null;
  if (typeof msg.method !== 'string') return 'response';
  if (msg.method === 'ping' && hasId) return 'ping';
  if (msg.method === 'notifications/cancelled') return 'cancel';
  if (hasId) return 'request';
  return msg.method.startsWith('notifications/') ? 'notification' : 'invalid';
}

/** Stable map key for a JSON-RPC id (number 1 and string "1" stay distinct). */
export function requestKey(id) {
  if (id === undefined || id === null) return null;
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  return `${typeof id}:${id}`;
}

/** progressToken from a tools/call request, or null. */
export function progressTokenFor(msg) {
  if (msg?.method !== 'tools/call') return null;
  const token = msg.params?._meta?.progressToken;
  return typeof token === 'string' || typeof token === 'number' ? token : null;
}

export function progressNotification(progressToken, progress, elapsedMs, msg) {
  const action = msg?.params?.arguments?.action;
  const label = typeof action === 'string' && /^[a-z_]{1,32}$/.test(action) ? action : 'call';
  return {
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: {
      progressToken,
      progress,
      message: `orca ${label} running ${Math.round(elapsedMs / 1000)}s`,
    },
  };
}

/** ORCA_BRIDGE_PROGRESS_MS: unset → default; 0 → off; else clamped to 1s..1h. */
export function resolveStdioProgressMs(env = process.env) {
  const raw = (env.ORCA_BRIDGE_PROGRESS_MS ?? '').toString().trim();
  if (raw === '') return STDIO_PROGRESS_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return STDIO_PROGRESS_DEFAULT_MS;
  if (n === 0) return 0;
  return Math.min(STDIO_PROGRESS_MAX_MS, Math.max(STDIO_PROGRESS_MIN_MS, Math.floor(n)));
}

function boundedInt(raw, fallback, min, max) {
  const s = (raw ?? '').toString().trim();
  if (s === '') return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * ORCA_BRIDGE_STDIO_MAX_ACTIVE (1..64, default 8) requests run at once;
 * ORCA_BRIDGE_STDIO_MAX_QUEUED (0..1024, default 64) wait; beyond that a
 * request is refused as busy. ping and cancellation never count.
 */
export function resolveStdioConcurrency(env = process.env) {
  return {
    maxActive: boundedInt(env.ORCA_BRIDGE_STDIO_MAX_ACTIVE, STDIO_MAX_ACTIVE_DEFAULT, 1, 64),
    maxQueued: boundedInt(env.ORCA_BRIDGE_STDIO_MAX_QUEUED, STDIO_MAX_QUEUED_DEFAULT, 0, 1024),
  };
}

export class StdioBusyError extends Error {
  constructor(maxActive, maxQueued) {
    super(`server busy: ${maxActive} requests running and ${maxQueued} queued; retry shortly`);
    this.name = 'StdioBusyError';
    this.code = 'busy';
  }
}

/**
 * Bound concurrent work. `run(fn, signal)` starts fn when a slot is free; a
 * request cancelled while still queued never starts (its promise rejects with
 * the signal's reason). A full queue rejects at once with StdioBusyError.
 */
export function createConcurrencyLimiter({ maxActive, maxQueued }) {
  let active = 0;
  /** @type {{ start: () => void, signal?: AbortSignal, onAbort?: () => void }[]} */
  const queue = [];
  function next() {
    while (active < maxActive && queue.length) {
      const job = queue.shift();
      if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
      job.start();
    }
  }
  return {
    get active() { return active; },
    get queued() { return queue.length; },
    run(fn, signal) {
      return new Promise((resolve, reject) => {
        // Already cancelled (request and cancel read in one chunk): never
        // take a slot, never queue, never answer busy.
        if (signal?.aborted) {
          reject(signal.reason ?? new Error('cancelled'));
          return;
        }
        const start = () => {
          if (signal?.aborted) {
            reject(signal.reason ?? new Error('cancelled'));
            next();
            return;
          }
          active += 1;
          Promise.resolve().then(fn).then(resolve, reject).finally(() => {
            active -= 1;
            next();
          });
        };
        if (active < maxActive) {
          start();
          return;
        }
        if (queue.length >= maxQueued) {
          reject(new StdioBusyError(maxActive, maxQueued));
          return;
        }
        const job = { start, signal };
        if (signal) {
          job.onAbort = () => {
            const i = queue.indexOf(job);
            if (i >= 0) queue.splice(i, 1);
            reject(signal.reason ?? new Error('cancelled'));
          };
          signal.addEventListener('abort', job.onAbort, { once: true });
        }
        queue.push(job);
      });
    },
  };
}

/**
 * Whether a response counts as delivered for mailbox bookkeeping: the write
 * succeeded AND the request was not cancelled by the time it settled. A
 * client that sent notifications/cancelled while the line was still pending
 * discards it, so its batch must stay queued for the next call.
 *
 * @param {boolean} writeOk
 * @param {AbortSignal|null|undefined} signal the request's signal, read at settlement
 */
export function responseDelivered(writeOk, signal) {
  return writeOk === true && signal?.aborted !== true;
}
