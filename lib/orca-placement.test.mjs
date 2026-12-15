import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_SURFACE_ARGS,
  worktreeCreateAgentHandle,
  worktreeCreateLaunchKind,
  worktreeCreateLocation,
  isUnknownFlagRejection,
  coordinatorWorktreeSelector,
  findRepo,
  hintNeedsRepoList,
  currentWorktreeSelector,
} from './orca-placement.mjs';

// Shape of `orca worktree create --agent claude --surface terminal --json`
// from Orca 1.4.308 (paths/ids anonymized).
const ORCA_1_4_308_RESULT = {
  worktree: {
    id: 'repo-1::/Users/dev/orca/workspaces/app/feature',
    path: '/Users/dev/orca/workspaces/app/feature',
    createdWithAgent: 'claude',
  },
  lineage: null,
  workspaceLineage: null,
  crossStoreLineage: null,
  launch: {
    outcome: { kind: 'terminal', handle: 'term_360eb7aa-303b-4857-8bf2-3317553bddef', paneKey: 'a:b' },
    worktreeId: 'repo-1::/Users/dev/orca/workspaces/app/feature',
    receipt: { mode: 'terminal', preferred: 'terminal', reason: 'requested', detail: 'Started a terminal agent, as requested.' },
    operationId: '1797285094242-4a6a',
  },
};

describe('worktreeCreateAgentHandle (live: "no agent terminal handle after create")', () => {
  it('reads launch.outcome.handle from Orca 1.4.308', () => {
    assert.equal(worktreeCreateAgentHandle(ORCA_1_4_308_RESULT), 'term_360eb7aa-303b-4857-8bf2-3317553bddef');
    assert.equal(worktreeCreateLaunchKind(ORCA_1_4_308_RESULT), 'terminal');
  });

  it('a chat launch has no terminal handle', () => {
    const chat = { ...ORCA_1_4_308_RESULT, launch: { outcome: { kind: 'chat', sessionId: 's1' }, receipt: { mode: 'chat' } } };
    assert.equal(worktreeCreateAgentHandle(chat), '');
    assert.equal(worktreeCreateLaunchKind(chat), 'chat');
  });

  it('keeps the older shapes', () => {
    assert.equal(worktreeCreateAgentHandle({ agentTerminalHandle: 'term_a' }), 'term_a');
    assert.equal(worktreeCreateAgentHandle({ startupTerminal: { handle: 'term_b' } }), 'term_b');
    assert.equal(worktreeCreateAgentHandle({ handle: 'term_c' }), 'term_c');
    assert.equal(worktreeCreateAgentHandle({}), '');
    assert.equal(worktreeCreateAgentHandle(null), '');
  });

  it('location comes from the nested worktree', () => {
    assert.deepEqual(worktreeCreateLocation(ORCA_1_4_308_RESULT), {
      path: '/Users/dev/orca/workspaces/app/feature',
      id: 'repo-1::/Users/dev/orca/workspaces/app/feature',
    });
    assert.deepEqual(worktreeCreateLocation({ path: '/p', id: 'i' }), { path: '/p', id: 'i' });
  });
});

describe('isUnknownFlagRejection', () => {
  const rejected = (message) => ({ ok: false, envelope: { ok: false, error: { code: 'invalid_argument', message } } });
  it('matches the Orca parse-time refusal for that flag only', () => {
    assert.equal(AGENT_SURFACE_ARGS[0], '--surface');
    assert.equal(isUnknownFlagRejection(rejected('Unknown flag --surface for command: worktree create'), '--surface'), true);
    assert.equal(isUnknownFlagRejection(rejected('Unknown flag --bogus for command: worktree create'), '--surface'), false);
    assert.equal(isUnknownFlagRejection(rejected('Unknown flag --surface-x for command: worktree create'), '--surface'), false);
    assert.equal(isUnknownFlagRejection({ ok: false, envelope: { ok: false, error: { code: 'repo_not_found', message: '--surface' } } }, '--surface'), false);
    assert.equal(isUnknownFlagRejection({ ok: true, envelope: { ok: true } }, '--surface'), false);
  });
});

describe('coordinatorWorktreeSelector (live: coordinator tab opened in an unrelated repo)', () => {
  // Orca lists projects in its own order; the unrelated one comes first.
  const repos = [
    { id: 'r-other', displayName: 'other-project', path: '/Users/dev/Documents/other-project' },
    { id: 'r-app', displayName: 'app', path: '/Users/dev/Documents/app' },
  ];

  it('uses the repo being dispatched into, resolved through repo list', () => {
    assert.deepEqual(coordinatorWorktreeSelector({ hintRepo: 'name:app', repos }), { selector: 'path:/Users/dev/Documents/app', source: 'dispatch_repo' });
    assert.deepEqual(coordinatorWorktreeSelector({ hintRepo: 'id:r-app', repos }), { selector: 'path:/Users/dev/Documents/app', source: 'dispatch_repo' });
    assert.deepEqual(coordinatorWorktreeSelector({ hintRepo: 'app', repos }), { selector: 'path:/Users/dev/Documents/app', source: 'dispatch_repo' });
  });

  it('a path hint is used as is', () => {
    assert.deepEqual(coordinatorWorktreeSelector({ hintRepo: 'path:/w/feature' }), { selector: 'path:/w/feature', source: 'dispatch_repo' });
    assert.deepEqual(coordinatorWorktreeSelector({ hintRepo: '/w/feature' }), { selector: 'path:/w/feature', source: 'dispatch_repo' });
    assert.equal(hintNeedsRepoList('path:/w'), false);
    assert.equal(hintNeedsRepoList('name:app'), true);
    assert.equal(hintNeedsRepoList(''), false);
  });

  it('ORCA_BRIDGE_DEFAULT_REPO wins', () => {
    assert.deepEqual(coordinatorWorktreeSelector({ defaultRepo: '/Users/dev/Documents/app', hintRepo: 'name:other-project', repos }), { selector: 'path:/Users/dev/Documents/app', source: 'default_repo' });
    assert.deepEqual(coordinatorWorktreeSelector({ defaultRepo: 'name:app' }), { selector: 'name:app', source: 'default_repo' });
  });

  it('never falls back to the first listed project', () => {
    assert.equal(coordinatorWorktreeSelector({ repos }), null);
    assert.equal(coordinatorWorktreeSelector({ hintRepo: 'name:missing', repos }), null);
  });

  it('findRepo matches by field', () => {
    assert.equal(findRepo('name:r-app', repos), null, 'name: matches displayName only');
    assert.equal(findRepo('id:r-app', repos).displayName, 'app');
    assert.equal(findRepo('', repos), null);
  });
});

describe('review 4: worktree:"current" placement keeps the selector kind', () => {
  const repos = [{ id: 'r-other', displayName: 'other', path: '/fake/repos/other' }];
  it('a current-worktree selector is used as a worktree, not looked up as a repo', () => {
    assert.deepEqual(
      coordinatorWorktreeSelector({ hintRepo: 'id:r-app::/fake/workspaces/child', hintKind: 'worktree', repos }),
      { selector: 'id:r-app::/fake/workspaces/child', source: 'dispatch_worktree' },
    );
    assert.deepEqual(
      coordinatorWorktreeSelector({ hintRepo: '/fake/workspaces/child', hintKind: 'worktree', repos: [] }),
      { selector: 'path:/fake/workspaces/child', source: 'dispatch_worktree' },
    );
    // As a repo hint the same child worktree id resolves to nothing.
    assert.equal(coordinatorWorktreeSelector({ hintRepo: 'id:r-app::/fake/workspaces/child', repos }), null);
  });
  it('a worktree hint never needs the repo list; a default repo still wins', () => {
    assert.equal(hintNeedsRepoList('name:child', 'worktree'), false);
    assert.equal(
      coordinatorWorktreeSelector({ defaultRepo: '/fake/repos/app', hintRepo: 'name:child', hintKind: 'worktree' }).source,
      'default_repo',
    );
    assert.equal(currentWorktreeSelector('name:child'), 'name:child');
    assert.equal(currentWorktreeSelector(''), null);
  });
});
