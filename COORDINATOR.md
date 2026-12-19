<!-- BEGIN GENERATED: coordinator-discipline -->
# Coordinator discipline (served by `orca{action:"guide"}`)

Long-form rules that **should not** live in the MCP client system prompt.
Bridge ≥ 0.2.9 returns the same structure via `action=guide`.

> **Generated** from `lib/coordinator-doctrine.mjs`. Edit the doctrine module, then run `npm run docs:build`.

## Supervised flow

```text
dispatch → await(≤45s)×N [honor liveness] → worker_done → report if retained, otherwise release(dispatchId, terminalHandle) → read-only
```

Optional diagnostics (compact default: version, versionOk, statusProbe.ok, defaultRepo, next). Pass verbose:true for full statusProbe/actionAnnotations. Not required before each wave — dispatch/await/release self-diagnose runtime/version failures.

### Retained conversations

- Opt in with keepOpen:true on dispatch. Save conversation_id and the latest run_id, task_id and dispatch_id.
- Use session_status {conversationId} for the latest progress note and activity. A snapshot cannot prove completion.
- To recover recent reports, use await with runId and all:true alone. Match the latest task and dispatch IDs.
- Use await {runId,types:"worker_done,escalation,question,status"} and process all messages in order.
- Use message {dispatchId,requestId,kind,body} for an active question or guidance. A busy worker can refuse.
- After an accepted worker_done and an idle agent, use follow_up {dispatchId,requestId,spec}. Repeat with the latest IDs.
- Keep requestId and content identical on retries. On delivery_uncertain reconcile in Orca. Never automatically redispatch.
- Leave retained terminals open on completion or stall. Only release the latest dispatch on explicit request.

### Ordinary worker lifecycle

| await `summary.status` | Action |
|------------------------|--------|
| empty / timeout (active|idle) | Call `await` again — **normal** early; watch `liveness` + `emptyWindowsConsecutive` |
| empty + liveness=stalled | `check --peek` → optional ping → `release` + report owner (**stop-condition**) |
| question | `cli` → `orchestration reply --id … --body … --json`, then `await` + `ack` |
| escalation | `cli` → `orchestration reply` (bridge dual-routes onto `dispatch:<id>`), then `await` + `ack`; prefer `orchestration ask` for back-and-forth |
| worker_done | Report the outcome, body and filesModified. Keep retained workers open. Otherwise use `release` with `dispatchId` and `terminalHandle`. |
| fake_worker_done | Template/placeholder `worker_done` rejected — do **not** release as success; diagnose the tab |
| rejected_worker_done | Runtime rejected `worker_done` (`_orcaLifecycleRejection`) — do **not** treat as success; original body stays on `summary.worker_done.body` |

next.action is a **hint**. Prefer summary.status when they disagree. On empty windows also honor liveness (stalled → diagnose, not blind re-await).

### Liveness stop-condition

- Escalate when `liveness=stalled` (default: ≥ **8** empty ~45s windows, or ~**8 min** without activity).
- Hard ceiling ~**15 min** without progress → release with diagnostics and report to owner.
- Protocol: `check`/`cli` peek → optional worker ping (`terminal send --enter`; `--interrupt` if stuck) → release + owner report. Do **not** infinite-loop `await` on empty.

## Waves

- One wave = one run_id (omit runId on first dispatch; pass same runId on later workers).
- Parallel: N dispatch then one await loop — bridge serializes dispatch/await per OAuth client (0.2.11+); safe to issue N in parallel.
- Each OAuth client gets a durable sender pin-by-handle (0.2.12+) — shell may rewrite tab title; bridge must not recreate mid-wave.
- Two coordinators on one bridge no longer fence each other when they use separate OAuth tokens.
- Keep-list (worktree path/id + dispatch_id + terminal_handle) is yours; do not copy foreign inventory into it.
- await may report foreign_messages — never release those; next.action never targets foreign dispatch_id.

## Brief template (`spec`)

The bridge **appends** a `worker_done` contract itself. Still spell out in the brief:

1. Goal + Definition of Done + explicit non-goals (no merge/main/eas without owner order).
2. Repo/worktree context; linked issue id if any.
3. worker_done contract is auto-appended by the bridge — you may still restate it.
4. Cleanup tasks: only touch keep-list objects; never foreign terminals in default-worktree.
5. UI tasks: devices/dev.mjs acquire → exec → release in finally; stable --owner; no positional UDID.

## Anti-patterns (“wait until ready”)

| Don't | Why |
| --- | --- |
| `worktree create --agent --prompt` | blocked on action=cli; no completion signal |
| `terminal wait --for tui-idle/exit as completion` | idle ≠ done; omp rarely exits |
| `single await waitMs > 45000 when client wrapper ~60s` | prefer 45000 and re-call; hard max 45000 |
| `success from terminal preview text` | only `worker_done` + outcome |
| `treat template worker_done` | subject <short status>, filesModified path/a path/b) as success |
| `treat runtime-rejected worker_done` | _orcaLifecycleRejection) as success |
| `release on timeout / empty while active|idle` | only after `worker_done` (or stalled diagnose) |
| `health before every wave as a ritual` | use on demand; runtime errors self-diagnose |
| `infinite await on empty when liveness=stalled` | diagnose / ping / release+report |

`terminal read --limit N` is for liveness/debug, not a substitute for `await`.

## Raw `cli` — when it is OK

- orchestration reply (questions)
- skills get, status, worktree show/list
- terminal list/read/close/send for YOUR keep-list handles only (shell: one `--text … --enter`; TUI compose box: that plus a following empty `--enter`; `--interrupt` to break a stuck TUI; no `--submit`)
- worker-show / worker-read on escalation

Not allowed:

- worktree create --agent --prompt as main work path (enforced reject)
- prefer action=await over raw orchestration check except debug / stalled diagnose

## Devices

- One UI slot; only one worker should hold devices at a time.
- iOS Simulator = Mac only; Android usually VM
- devices/dev.mjs acquire → exec → release; DEVICES_OWNER / --owner stable

## Release (inject path)

After inject-path worker_done, dispatch is already settled; worker-release often returns dispatch_not_found. release closes the worker with terminal close --terminal <handle> --json (no --tab). tab_not_found / workspace_session_unavailable means the tab is already gone.

Pass the **worker** `terminal_handle` from the `dispatch` response, never the
coordinator sender from `health`.

## Post-done read-only

After `worker_done` the coordinator may inspect: git status/diff/log, grep, files.
Further changes require an authorized new assignment. Use `follow_up` on a retained session or start another worker.
Close any raw terminals you opened immediately after reading.
<!-- END GENERATED: coordinator-discipline -->
