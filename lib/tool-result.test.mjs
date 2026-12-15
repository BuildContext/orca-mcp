import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toolCallPayload, isFailedToolResult } from './tool-result.mjs';

describe('toolCallPayload (live: dispatch ok:false came back without isError)', () => {
  it('a payload with ok:false is a tool error', () => {
    const failed = { ok: false, stage: 'place-agent', error: 'no agent terminal handle after create' };
    const p = toolCallPayload(failed);
    assert.equal(p.isError, true);
    assert.deepEqual(JSON.parse(p.content[0].text), failed, 'body unchanged for coordinators that parse it');
  });

  it('ok:true, or no ok field, is not an error', () => {
    assert.equal(toolCallPayload({ ok: true, stage: 'ready' }).isError, false);
    assert.equal(toolCallPayload({ version: '0.3.6' }).isError, false);
    assert.equal(toolCallPayload([{ ok: false }]).isError, false);
    assert.equal(toolCallPayload(null).isError, false);
  });

  it('structuredContent only when asked', () => {
    assert.equal('structuredContent' in toolCallPayload({ ok: true }), false);
    assert.deepEqual(toolCallPayload({ ok: false, x: 1 }, { structured: true }).structuredContent, { ok: false, x: 1 });
  });

  it('isFailedToolResult', () => {
    assert.equal(isFailedToolResult({ ok: false }), true);
    assert.equal(isFailedToolResult({ ok: 'false' }), false);
    assert.equal(isFailedToolResult(undefined), false);
  });
});
