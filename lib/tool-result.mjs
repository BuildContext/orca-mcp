/**
 * MCP `tools/call` result for a value the bridge returned (not thrown).
 *
 * Actions report failures as `{ ok: false, … }` objects (dispatch stage
 * failures, ownership denials, runtime_unavailable, toolset_denied). MCP
 * clients decide success from `isError`, so such a payload must carry
 * `isError: true`; otherwise a failed dispatch looks like a started worker.
 *
 * Pure.
 */

/** True when the action's own payload says it failed. */
export function isFailedToolResult(result) {
  return Boolean(result) && typeof result === 'object' && !Array.isArray(result) && result.ok === false;
}

/**
 * @param {unknown} result value returned by the action
 * @param {{ structured?: boolean }} [opts] attach structuredContent (health/await)
 */
export function toolCallPayload(result, { structured = false } = {}) {
  const payload = {
    // Back-compat: existing coordinators parse content[0].text JSON.
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    isError: isFailedToolResult(result),
  };
  if (structured && result && typeof result === 'object') payload.structuredContent = result;
  return payload;
}
