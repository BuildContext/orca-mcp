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

/**
 * @returns {'response'|'ping'|'cancel'|'notification'|'request'}
 */
export function classifyStdioMessage(msg) {
  const hasId = msg.id !== undefined && msg.id !== null;
  if (typeof msg.method !== 'string') return 'response';
  if (msg.method === 'ping' && hasId) return 'ping';
  if (msg.method === 'notifications/cancelled') return 'cancel';
  return hasId ? 'request' : 'notification';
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

/** ORCA_BRIDGE_PROGRESS_MS: unset → default; 0 → off; else clamped ≥ 1s. */
export function resolveStdioProgressMs(env = process.env) {
  const raw = (env.ORCA_BRIDGE_PROGRESS_MS ?? '').toString().trim();
  if (raw === '') return STDIO_PROGRESS_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return STDIO_PROGRESS_DEFAULT_MS;
  if (n === 0) return 0;
  return Math.max(STDIO_PROGRESS_MIN_MS, Math.floor(n));
}
