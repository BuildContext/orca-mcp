import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeAgentTui, isTemplateWorkerDone } from './agent-tui.mjs';

describe('looksLikeAgentTui', () => {
  it('accepts a known agent title even when idle', () => {
    const r = looksLikeAgentTui({ title: 'Grok', preview: 'Turns: 0', turns: 0, toolCalls: 0 });
    assert.equal(r.ok, true);
  });

  it('accepts omp / Claude / Codex titles', () => {
    assert.equal(looksLikeAgentTui({ title: 'omp', busyHint: true }).ok, true);
    assert.equal(looksLikeAgentTui({ title: 'Claude', turns: 1 }).ok, true);
    assert.equal(looksLikeAgentTui({ title: 'Codex', toolCalls: 2 }).ok, true);
  });

  it('rejects a shell title', () => {
    assert.equal(looksLikeAgentTui({ title: 'bash', preview: '$ ' }).ok, false);
    assert.equal(looksLikeAgentTui({ title: 'zsh', preview: '% ' }).ok, false);
    assert.equal(looksLikeAgentTui({ title: 'sh' }).reason, 'shell_title');
  });

  it('rejects command-not-found for === / worker_done', () => {
    const r = looksLikeAgentTui({
      title: 'bash',
      preview: 'bash: ===: command not found\nbash: worker_done: command not found',
    });
    assert.equal(r.ok, false);
  });

  it('rejects wrapper seed-only screen that is not an agent', () => {
    const r = looksLikeAgentTui({
      title: 'orca-omp-as-worker.sh omp',
      preview: 'orca-omp-as-worker: capability pointer present for task task_1\n',
      turns: 0,
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'wrapper_seed_only');
  });

  it('rejects idle unknown title', () => {
    const r = looksLikeAgentTui({ title: 'term', preview: '', turns: 0 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'not_agent');
  });
});

describe('isTemplateWorkerDone', () => {
  it('hits the live template subject/body/filesModified', () => {
    assert.equal(
      isTemplateWorkerDone({
        subject: '<short status>',
        body: '<3-sentence summary: what you did, what you found, what\'s left>',
        payload: { outcome: 'succeeded', filesModified: ['path/a', 'path/b'] },
      }),
      true,
    );
  });

  it('hits dummy filesModified even with a real subject', () => {
    assert.equal(
      isTemplateWorkerDone({
        subject: 'done',
        body: 'I really did the work and found nothing left.',
        filesModified: ['path/a', 'path/b'],
      }),
      true,
    );
  });

  it('hits empty or placeholder body even when outcome succeeded', () => {
    assert.equal(
      isTemplateWorkerDone({ subject: 'ok', body: '', payload: { outcome: 'succeeded' } }),
      true,
    );
    assert.equal(
      isTemplateWorkerDone({ subject: 'ok', body: 'TODO', payload: { outcome: 'succeeded' } }),
      true,
    );
  });

  it('accepts a real worker_done', () => {
    assert.equal(
      isTemplateWorkerDone({
        subject: 'isolation harden landed',
        body: 'Wrote gitdir guard and per-tree ACL. Tests pass. Ready to tag.',
        payload: { outcome: 'succeeded', filesModified: ['lib/gitdir-guard.mjs'] },
      }),
      false,
    );
  });
});

describe('isTemplateWorkerDone: quoted markup is not a placeholder', () => {
  // Real worker_done of ctx_bb1c31c26e52 (cloud-orch test wave, 2026-12-16): it quotes the
  // HTML comment it appended to README.md; the old "<anything>" rule flagged it as a template.
  const realRu = 'Создал ветку test/cloud-orch от origin/main 6566aa3dcbaa6d25a664afa656b52da96cf29aa8, '
    + 'дописал в конец README.md строку <!-- cloud-orch test 2026-12-16 --> и сделал один коммит '
    + 'e7e0c716da85b0010f8793bd8a8bea84dfcd05e6. Push создал новую ветку origin/test/cloud-orch и '
    + 'настроил upstream. git status: On branch test/cloud-orch, Your branch is up to date with '
    + 'origin/test/cloud-orch, nothing to commit, working tree clean; PR не открыт.';

  it('accepts the real Russian report that quotes an HTML comment', () => {
    assert.equal(isTemplateWorkerDone({
      subject: 'test/cloud-orch pushed e7e0c71',
      body: realRu,
      payload: { taskId: 'task_76e79fc4e2e6', dispatchId: 'ctx_bb1c31c26e52', outcome: 'succeeded' },
    }), false);
  });

  it('accepts code and markup quoted in a report', () => {
    for (const body of [
      'Changed the signature to Map<K, V> and fixed the callers. Tests pass.',
      'Replaced <br /> with CSS margin in index.html; commit 1a2b3c4.',
      'Added <a href="/docs">docs</a> link. Pushed abc1234.',
      'Wrote the value into <sha> slot of the config, commit 9f8e7d6.',
      'Используется Array<string> вместо any[]; коммит 0123abc.',
    ]) {
      assert.equal(isTemplateWorkerDone({ subject: 'done', body }), false, body);
    }
  });

  it('still catches unfilled placeholders in any language', () => {
    for (const body of [
      '<what you did and what is left>',
      'Done. <short summary here>',
      '<что сделал, что осталось>',
      'Итог: <краткий статус>',
    ]) {
      assert.equal(isTemplateWorkerDone({ subject: 'done', body }), true, body);
    }
  });
});
