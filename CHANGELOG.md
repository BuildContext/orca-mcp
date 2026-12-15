# Changelog

## Unreleased

### Changed — worker isolation protocol 3 (maintenance-window upgrade)

Design: `docs/design/seed-helper.md` (v11). Requires running `deploy/linux/install-worker-uid.sh --confirm-bridge-v3` as root during a maintenance window; a bridge and helper of different protocols fail closed.

- **One identity per launch.** Each isolated dispatch pins the helper generation `G` and a fresh launch id `L` before anything is created, and carries both everywhere: the terminal command, the capability token (`v3.`, key derived from the HMAC secret, claims `gen`/`launchId`), the capability file (`/run/orca-mcp/worker-caps/<L>.json`) and the ownership row (`launchId`, `launchGen`, set only when the row is created). The shared `~/.orca-worker/current-cap.json` and the `by-task` pointers are gone; they are deleted at the upgrade.
- **Only the new launcher can start a worker.** sudoers now lets `orca` run exactly `/usr/local/lib/orca-mcp/orca-worker-exec` as `orca-worker` (plus `seed`/`purge` as root). The launcher accepts only `--gen G --launch-id L -- omp|grok`, starts the agent only when `L` is committed in the current generation, and builds a fresh environment; the agent rules and the root wrapper rule are removed.
- **One atomic commit per request.** The root helper (`orca_seed.py`, behind `orca-seed-worker-creds`) processes `install`/`cancel`/`revoke` requests under one lock with one authoritative launch-state write each, and answers with a receipt for exactly that request. Revocation is a sink: nothing makes a revoked launch valid again, and a revoke that arrives before the install leaves a tombstone.
- **The bridge installs the capability or stops the dispatch.** Admission (isolation must place the agent as the worker, allowlisted agent, installed root-owned wrapper, HMAC secret, protocol-3 state from this boot) runs before any run, task or terminal is created. The worker tab is owned from the moment it exists; the dispatch is bound durably before the capability is minted; any failure revokes `L`, closes the tab and reports `launch_outcome` (`not_started` / `possibly_started` / `unknown`) with the exact cleanup step. Every send into the worker tab is gated on the launch still being committed and owned.
- **Delivery is confirmed by the worker, not assumed.** The brief carries a one-time nonce; the dispatch is `ready` (lifecycle `running`) only after the worker echoes it in a `brief-ack` heartbeat. Otherwise the reply is `stage: "started_unconfirmed"`.
- **Release revokes first.** `release` revokes the dispatch's launch before any teardown; an unconfirmed revoke fails the release with `retry_release` and tears nothing down. A worker-release reply without a recognized released shape no longer counts as teardown for isolated rows. A revoked worker whose tab could not be closed stays `release_pending`. Legacy isolated rows are never released by dispatch id; only their recorded tab is closed.
- **`await` reports isolated launches honestly.** Liveness counts a protocol-3 worker only when its launch is committed and its brief acknowledged; otherwise `liveness` is `cleanup_unconfirmed`, `release_pending`, `possibly_started`, `state_unknown`, `installing` or `no_live_worker`, with matching advice.
- **The relay checks the commit.** `/worker/orch` serves only an isolated Linux bridge, and only tokens whose launch is committed in the current generation with the same token digest.
- **Shared credential policy unchanged from 0.3.6's release change:** `release` never removes the shared worker credential; only an operator `purge` does, and `purge` now refuses while any launch is committed or a worker-uid process exists, rotates the generation first, and refuses when invoked through sudo by the bridge.
- **Downgrade** is refused until 24 h 10 min after the cutover (`--downgrade-check`), when every pre-upgrade `v1` token has expired.

### Known issues

- Automatic removal of the shared worker credential when the last worker ends is not implemented (operator `purge` only); planned separately.

### Added

- **Claude Desktop / cloud-relay hardening for `--stdio`.**
  - `--doctor` preflight: node, token, resolved orca binary, `orca status`,
    store-signer sign/verify. JSON on stdout, exit 0 only when ready.
  - macOS orca resolution for GUI hosts with launchd's minimal `PATH`: PATH
    (absolute entries only), then `~/.local/bin`, `/opt/homebrew/bin`,
    `/usr/local/bin`, the Orca app bundle. Orca children get a `PATH` with the
    orca and node directories. Linux/Windows rules unchanged.
  - `ORCA_BRIDGE_STORE_SIGNER=keychain` (macOS): HMAC key in the login
    Keychain (`--init-keychain`), persisted seq counters re-read on every
    operation. Same-uid boundary only — see docs/threat-model.md.
  - stdio requests now run concurrently after `initialize`; `ping` is answered
    inline; `notifications/cancelled` aborts the request (kills the orca
    child) and suppresses its response. Orch mutations stay serialized by the
    per-client orch lock.
  - `notifications/progress` every `ORCA_BRIDGE_PROGRESS_MS` for `tools/call`
    with a `progressToken`.
  - `ORCA_BRIDGE_AWAIT_MAX_MS` and `ORCA_BRIDGE_MAX_OUTPUT_CHARS` (can only
    shorten/shrink the built-in limits).
  - `health` reports `orcaBinarySource`.

### Fixed (fifth review)

- A signed store that cannot be read because of permissions (`EACCES`) is reported as unreadable; only `ENOENT` means missing.
- `release` with a dispatch and a handle that no recorded binding links refuses (`dispatch_handle_mismatch`, reason `pair_unproven`) unless Orca confirms the handle is that dispatch's worker. A lookup by task counts only if Orca's answer names the requested dispatch. The binding authorized at the start, taken before anything is awaited, is checked again before `worker-release`, the close, the capability revocation and the record; if it changed (including a handle that was empty and is now another one), nothing more is done and nothing is marked released (`binding_changed`).
- A cancel that arrives while a fenced `await` is rebinding no longer lets a newer call bind first: the client's next orchestration call waits until that `run-use` settles. The cancelled await starts no retry read.
- A consuming `await`/`check` resolves the coordinator terminal once and uses it for binding, the read and the replay key. If that lookup fails, it reads nothing and returns `no_sender_terminal`, or `runtime_unavailable` when Orca itself cannot be reached, instead of consuming a batch it could not replay.

### Fixed (fourth review)

- `release` with a dispatch id and a terminal handle of two different workers is refused (`dispatch_handle_mismatch`) before anything runs; it no longer closes worker B and records worker A as released. A dispatch-only release closes the dispatch's own bound tab. A `retained` answer with no tab to close is reported as `worker_retained_no_handle` instead of success.
- A handle-only release is persisted against the dispatch bound to that tab. Release reports `ownership_durable:false` unless that specific dispatch reached the durable store as released.
- An await on one run no longer moves its liveness counters onto, or writes its run id into, another run's dispatch. A dispatch's `runId`, `taskId` and `terminalHandle` cannot be changed once set.
- Ownership writes: a conflict verified against the durable store is followed even when writing another row fails, a successful write no longer drops a newer queued version of the same dispatch (a release queued meanwhile), and a locally refused bind is reported as not durable.
- A cancelled await or check no longer rebinds the coordinator (`run-use`) or retries after `consumer_fenced` or a stale ack. A request cancelled before its mailbox read starts no read at all.
- Shutdown waits for every cancelled mailbox read still running, not just the newest one per mailbox; at most 8 cancelled reads may run at once (`mailbox_busy` after that).
- A cancel that arrives while the response is still being written to stdout keeps the batch for the next call instead of retiring it.
- If the old unscoped Keychain counter cannot be carried over at startup, the affected store is neither loaded nor written by that process (it was only logged). A scoped counter that is lower than the old floor is raised to it.
- `worktree:"current"` places a new coordinator tab by that worktree selector instead of looking it up as a repository.
- A replayed batch whose ack call could not launch the orca CLI reports `ack_result.ok:false` with the error; the CLI-not-found result now carries `ok:false`.
- The replay stash byte budget counts UTF-8 bytes.
- `npm test` (and so `prepack`) runs the tests with an allowlisted environment and a temporary `HOME`: no `ORCA_*` or `HINDSIGHT_*` variable, including `ORCA_BRIDGE_STORE_SIGNER`, reaches a test or the bridges it starts, so tests cannot use the developer's Keychain or signer.

### Fixed (live check against Orca 1.4.308)

- `dispatch` into a new worktree failed with "no agent terminal handle after
  create": Orca 1.4 reports the agent in `result.launch.outcome.handle` and
  starts `--agent` per the user's Chat | CLI setting. The bridge now asks for
  `--surface terminal` (retrying once without it on an Orca that does not
  know the flag) and reads the new field; a chat launch is reported as such.
- A tool result with `ok: false` (failed dispatch, ownership denial,
  runtime_unavailable, …) is now an MCP tool error (`isError: true`); the
  stderr log says `FAILED <code>` instead of `ok`.
- `release` closes the worker tab when `worker-release` answers
  `retained` / `no_owned_resource` (inject path: Orca owns no process),
  instead of reporting success and leaving the tab open.
- A cancelled consuming `await`/`check` no longer holds the client's orch
  lock for the rest of its window: the lock is released at the cancel while
  the CLI read finishes detached; the next identical call joins it (within
  its own window) and gets its batch (`redelivered: true`). EOF still drains it.
- The coordinator tab is created in `ORCA_BRIDGE_DEFAULT_REPO`, else in the
  repository being dispatched into — never in the first project Orca lists.
  `health` only discovers it and never creates one.

### Fixed (review of the stdio hardening)

- npm package: `lib/await-summary.mjs` was missing from `files`, so a
  published tarball could not start. A test now walks the import graph from
  `server.mjs` and the shipped scripts, and `preflight-release.sh` starts
  `--version` from the packed tarball.
- Signed stores: the seq counter is committed only after the envelope is
  written (atomically), writers across processes are serialized with lock
  files, and ownership/pin writes merge the latest verified store instead of
  overwriting another process's bindings.
- Keychain signer: errors never include `security` argv (the key); only
  "item not found" counts as missing; lookup and `--init-keychain` name the
  same Keychain (`ORCA_BRIDGE_KEYCHAIN_PATH`); a damaged seq file fails closed.
  `migrate-store-signatures` resolves the signer exactly like the runtime.
- stdio cancel: mutations are no longer killed mid-flight; mail taken by a
  cancelled `await`/`check` is returned on the next identical call
  (`redelivered: true`); a cancelled runtime probe is not cached; sender
  resolution is serialized.
- stdio loop: bounded concurrency (`ORCA_BRIDGE_STDIO_MAX_ACTIVE`,
  `ORCA_BRIDGE_STDIO_MAX_QUEUED`), duplicate in-flight ids rejected, stdout
  flushed before exit, EPIPE handled, a second SIGINT/SIGTERM escalates a
  drain, progress interval clamped to 1 h.
- `--doctor`: uses the bridge's own launch options and envelope rule
  (exit 0 with `{"ok":false}` fails), tells a launch failure from an unhealthy
  runtime, prints only allowlisted categories/codes (never child output), and
  probes the signer with an in-memory counter so nothing is written.
- macOS: only absolute `PATH` entries are used to find `orca` and in the
  child `PATH`.
- README: `status,dispatch` means no admin-tier CLI forms (not "no `cli`");
  version pins updated to 0.3.6.

### Fixed (third review of the stdio hardening)

- stdio mailbox: a `worker_done` batch is no longer lost when the response
  could not be written (stdout closed or the bridge exited). The stash entry is
  claimed while the line is written, retired on success and released for the
  next identical call otherwise.
- `check` with an ack after a restart no longer runs `orchestration run-use`
  first, which made the replayed delivery's ack stale.
- Redelivery with an ack runs the ack once and returns `ack_result`; the key
  uses the resolved sender and the effective `types`; entries expire, the file
  has a byte budget and lives only in a private directory.
- Ownership: a failed or conflicting durable write no longer leaves the running
  bridge believing something else. Rows from a failed write are retried, the
  durable owner is adopted on conflict, releases are persisted, and the
  dispatch result says when ownership could not be stored.
- Keychain signer: a seq file with counters written before directory scoping
  stays readable after the next write, and the old floor is carried over to the
  scoped counter, so an older signed copy stays stale after an upgrade.
  `migrate-store-signatures --dry-run` no longer advances counters.
- File locks: a holder is dead only when its pid is gone or it recorded an
  earlier boot id; the wall clock no longer counts. An abandoned reclaim guard
  is reported instead of removed. Lock waits for sender discovery are
  cancellable.
- File fsync errors are reported (directory fsync is skipped only where the
  platform does not support it); `--doctor` checks the socket signer with a
  ping; stdio pauses input while too many responses wait to be written.

### Fixed (second review of the stdio hardening)

- Lock files: a lock is taken atomically (write a private temp file, then
  hard-link it into place) and records pid, host and boot time. A lock is
  reclaimed only when its holder is provably dead on this host (dead pid or
  an earlier boot); age alone never makes a lock stale. Reclaim and release
  remove a lock only if it still holds the token that was checked.
- Signed stores: a store that exists but fails to verify is left untouched;
  `updateSignedJsonFile` no longer calls the mutator or writes over it.
  A failed seq commit after the envelope write is reported as
  `commit-incomplete`, not success. The temp file and directory are fsynced.
- Ownership merge: only the rows a call changed are merged. A durable row
  always wins; a row with a different identity (client, terminal, run, task)
  is logged as a conflict, and a released row never turns back into running.
- Keychain seq counters are scoped by store directory, so migrating one
  `--home` cannot invalidate another home's envelopes. Seq digests must be
  64 hex characters.
- Sender pins: no "sole pin" fallback; sender resolution is serialized across
  processes with a per-client lock file in `HOME`.
- stdio cancel: a request cancelled while queued or waiting for a lock does
  not start its mutation or sender discovery. Mailbox calls run detached from
  cancel; a cancelled caller's batch is kept in
  `<audit dir>/mailbox-redelivery.json` (0600, shared across processes) and
  the redelivery key includes the `types` filter. A call that carries an ack
  is never answered from the stash.
- stdio loop: an id-less `tools/call` (or any id-less non-notification) is
  ignored instead of running outside the limit; a pre-cancelled request never
  takes a slot; progress starts while queued; a slot is held until the
  response is flushed; `ping` with an in-flight id is rejected; EPIPE drains
  without counting as a second signal.
- `--doctor`: runs before any store is read or written; never reports
  Orca's own `error.code` (only Node launch codes); in socket mode it only
  connects and never signs; in keychain mode it checks the live seq file
  read-only. The bridge and `--doctor` share one health decision.
- A relative `ORCA_CLI_COMMAND` with a directory part is resolved against the
  start directory once at startup.
- README: `--doctor`, `--init-keychain`, the Keychain signer and the stdio
  hardening are marked checkout-only until the release after 0.3.6.


## 0.3.6 — 2026-08-15

### Added

- **Per-worktree ACL (NAS-259 variant 2).** Isolated `worktree create` now
  grants `u:orca-worker:rwx` (named + default) on that checkout only.
  The parent `workspaces/` directory is never granted. The installer no
  longer prints a recursive+default ACL on all workspaces; it prints the
  one-shot strip (`setfacl -R -x` + `setfacl -k`) and the per-tree recipe.
  `perDispatchUid` stays `false`. Worker-to-worker isolation is
  ACL-narrowed, not uid-split.

- **Gitdir pointer guard (NAS-266).** `assertSafeGitdir` requires
  checkout `.git` to be a regular file whose contents are exactly
  `gitdir: <abs-expected>`. Directories, symlinks, extra lines,
  `includeIf`, and relative gitdirs are rejected. Harden strips the
  worker named ACL from `.git`, `chmod 0444`s the pointer, and
  `chmod 1775` (sticky) the checkout so uid 994 cannot unlink a
  bridge-owned pointer.

- **997 commit helper (NAS-262).** `commitNamedPaths` asserts the gitdir,
  `git add --` named paths only, returns `git diff --cached`, then
  commits as the bridge uid. Empty lists, `.git`, checkout escapes, and
  `git add -A` / `.` / `*` are refused. Hostile file *content* that 997
  then commits is an accepted residual.

- **Agent TUI gate + template `worker_done` reject (NAS-267).** Isolated
  dispatch snapshots after `tui-idle` and fails `stage: agent-tui` when
  the pane is a shell or the wrapper seed log. `summarizeMessages` sets
  `status: fake_worker_done` (never `next.action=release`) when the
  contract template is still in the message. `/worker/orch` rejects with
  `template_worker_done`. The recovery prompt example is commented so a
  shell cannot execute it. omp launch now passes `--auto-approve`.

- **Signed envelope v2 freshness (NAS-268).** Envelopes are
  `{ v:2, alg, n, ts, payload, sig }`. The MAC covers
  `{ n, ts, payload }`. The signer holds a monotonic `n` per store id
  (`store-seq.json`, 0600). `n < last` is `stale`. Runtime verify
  fail-closes on v1 and on missing `n`/`ts`. The migrator re-signs a
  valid v1 envelope as v2 with the bridge stopped; boot does not
  auto-migrate.

### Fixed

- **Release close without `--tab` (NAS-261).** The bridge `release`
  fallback is `terminal close --terminal <handle> --json`.
  `tab_not_found` and `workspace_session_unavailable` are treated as
  already gone (`ok: true`, `already_gone: true`); credential purge
  still runs. Coordinators may still pass `--tab` on `action=cli`.

## 0.3.5 — 2026-08-15

### Fixed

- **`--submit` never existed.** Orca's CLI has no `--submit` flag on any
  command (`grep -c submit` on shipped `args.js` is 0). Passing it is
  `invalid_argument` from the CLI. The real `terminal send` submit
  affordance is **`--enter`** ("Append Enter after sending text");
  `--interrupt` breaks a stuck TUI. `--enter` was already classified
  (`FLAG_TABLE` / `NON_TARGET_FLAGS`, `BOOLEAN_FLAGS`, and the
  `terminal send` exact-form allowlist) and needs no policy carve-out.
- Remove the 0.3.3 `POLICY_SCOPED_BOOLEAN_FLAGS` hook that whitelisted a
  phantom `--submit` on `terminal send`. Unknown flags stay fail-closed.
- Bridge dispatch no longer types-without-submit. Runtime
  `orchestration dispatch --inject` cannot express Enter; after it types
  the brief the bridge sends `terminal send --enter` (`dispatch-inject-enter`).
  Submit is target-dependent: a **shell** target submits on the first
  `--enter`; a **Grok TUI compose box** needs the text send plus a
  following empty `--enter` (verified live 2026-08-15 — a single
  `--text … --enter` left the brief in the draft buffer). Inject
  recovery and isolated preamble therefore emit that two-send sequence.
  The extra empty `--enter` is harmless on a shell that already submitted.
  `injected:true` is still whatever the runtime envelope reports — do
  not force it. There is no `--submit`.

## 0.3.4 — 2026-08-15

### Added

- **NAS-258:** mint a per-dispatch worker capability as a file, not env.
  Isolated dispatch returns `worker_capability_minted: true` and
  `worker_capability_file: /run/orca-mcp/worker-caps/<dispatchId>.json`.
  The privileged seed helper materializes that file as uid 994 / mode 0600.
  `action=release` writes a per-dispatch purge marker and reports
  `credential_purge.cap.ok`. The HMAC-gated `POST /worker/orch` relay lets
  uid 994 send `worker_done` / ask / check / heartbeat / escalation without
  the bridge bearer token. Capability bytes are never echoed to coordinators.


### Fixed

- **NAS-257:** `deploy/linux/orca-bridge-store-signer.service` no longer uses
  `ExecStartPost=chmod/chgrp`. With `Type=simple` those lines ran before the
  daemon's async `listen()` created the unix socket, so `chmod` got ENOENT,
  systemd killed `node`, and the unit restart-looped on a clean host. The
  daemon already `chmodSync(0o660)`s the socket after `listen()`
  (`scripts/store-signer-daemon.mjs`). Hardening (`ProtectHome=true`,
  `NoNewPrivileges`, `ProtectSystem=strict`, …) is unchanged.
  **After deploy:** delete the live workaround drop-in
  `/etc/systemd/system/orca-bridge-store-signer.service.d/10-fix-startpost.conf`
  and run `systemctl daemon-reload`.
  Install root must be outside `/home` (`WorkingDirectory=/opt/orca-mcp`);
  `ProtectHome=true` makes a `/home/...` working directory fail with
  `status=200/CHDIR`.
  The store-signature migrator must join the signer group:
  `setpriv --reuid=orca --regid=orca --groups orca-bridge-signer`.
  `sudo -u orca` does not attach `orca-bridge-signer` and always gets
  `EACCES` on the 0660 socket.

- **NAS-260:** classify `--submit` as a policy-scoped boolean on
  `terminal send` for caller-owned handles only. The ownership preflight is
  not weakened (a foreign handle is still denied, same as a send without
  `--submit`). Unclassified flags stay fail-closed — there is no global
  `FLAG_TABLE` grant for `--submit` or any other unknown flag. Denial is a
  loud `cli_policy_denied`; the bridge does not silently type-without-submit.
  `lib/cli-argv-normalize.mjs` (pinned v1.4.180 snapshot) is unchanged.
