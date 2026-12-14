/**
 * Operator-tunable per-call limits (env), clamped so a bad value can only make
 * calls shorter/smaller than the built-in defaults, never longer.
 *
 *   ORCA_BRIDGE_AWAIT_MAX_MS     cap for await/check long-poll windows
 *                                (default = CHECK_WAIT_MAX_MS; min 1000).
 *                                Desktop hosts that relay to cloud chats: ~25000.
 *   ORCA_BRIDGE_MAX_OUTPUT_CHARS tail kept from CLI stdout/stderr in results
 *                                (default 30000; range 2000..30000).
 */

export const DEFAULT_MAX_OUTPUT_CHARS = 30_000;
export const MIN_MAX_OUTPUT_CHARS = 2_000;
export const MIN_AWAIT_MAX_MS = 1_000;

function intFromEnv(raw) {
  const s = (raw ?? '').toString().trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

/** @returns {{ maxMs: number, defaultMs: number }} */
export function resolveAwaitWindow(env, { builtinDefaultMs, builtinMaxMs }) {
  const n = intFromEnv(env.ORCA_BRIDGE_AWAIT_MAX_MS);
  const maxMs = n == null ? builtinMaxMs : Math.min(builtinMaxMs, Math.max(MIN_AWAIT_MAX_MS, n));
  return { maxMs, defaultMs: Math.min(builtinDefaultMs, maxMs) };
}

export function resolveMaxOutputChars(env) {
  const n = intFromEnv(env.ORCA_BRIDGE_MAX_OUTPUT_CHARS);
  if (n == null) return DEFAULT_MAX_OUTPUT_CHARS;
  return Math.min(DEFAULT_MAX_OUTPUT_CHARS, Math.max(MIN_MAX_OUTPUT_CHARS, n));
}
