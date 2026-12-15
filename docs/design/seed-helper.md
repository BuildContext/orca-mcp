# Seed helper redesign (worker isolation on Linux)

Status: design v11, for review before implementation. v2 was reviewed in `omp-review12`, v3–v10 in `review13`–`review20` (all: blockers yes). v3–v11 follow the **narrow** scope the owner approved on 2026-12-15. The sections "Review 20 findings", "Review 19 findings", "Review 18 findings", "Review 17 findings", "Review 16 findings", "Review 15 findings", "Review 14 findings", "Review 13 findings" and "Review 12 findings" map every finding to its answer or mark it out of scope.

## Scope

In scope:

1. **Per-launch identity** through a new root-owned launcher, the only thing the bridge account may run as the worker account.
2. **One authoritative commit per launch**, decided by the seed helper under one lock, with a request-id transition and recovery table.
3. **Revocation that cannot be undone**, enforced by the helper, the launcher, the worker-side resolver and the bridge relay.
4. **The bridge either installs the capability or cancels the dispatch.** A mint, bind or install failure fails the dispatch.
5. A **maintenance-window upgrade** with a fence, and a `/run` generation.

Out of scope (later PR): automatic removal of the shared provider credential (`/home/orca-worker/.grok/auth.json`). As in PR 12 it is copied by `seed` and never removed by a release. Only an operator's `purge` removes it, and `purge` refuses while any launch is live (§8). v2's launch reservations are dropped.

Non-goal: isolation between workers. All workers share uid 994; a worker that deliberately reads another worker's capability can. Routing must be correct for cooperative workers; it is not authentication.

Trust model: **uid 997 (the bridge account `orca`) is the trusted producer.** It already holds the HMAC secret, the source credential and the Orca runtime token. Every process running as 997 (the bridge, Orca, the terminals Orca starts, the launch wrapper) may submit requests. The design protects against concurrency, crashes and lost replies among honest producers, and against uid 994. It does not defend against a malicious 997 process.

Account contract: `orca` = uid 997; `orca-worker` = uid 994, gid 994, HOME `/home/orca-worker`. Constants in the helper and launcher, verified by the installer and by the helper on every run (exit 70 on mismatch).

Invariant. A dispatch id `D` is bound to at most one launch `(G, L)` for the lifetime of the host (§3, durable dispatch records). For each launch there is at most one committed tuple `(G, L, D, T, tokenDigest)`. A capability is usable (launcher exec, resolver lookup, bridge relay) only while `launch/<L>` in the **current** generation says `committed` and the presented token's digest equals the recorded one. Every admission, cleanup and recovery rule below preserves this.

## 0. Ids, files and implementation shape

Ids `dispatchId`, `taskId`, `requestId` match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`; `launchId` (`L`) and generation (`G`) are 32 lowercase hex. One grammar for file names, payloads and argv, in Python, bash and JS.

`orca-seed-worker-creds` stays the sudoers target (bash): `id -u == 0`, exactly one argument `seed|purge`, then `exec /usr/bin/python3 -IS /usr/local/lib/orca-mcp/orca_seed.py <verb>`. `orca_seed.py` also provides the launcher entry and the worker-side `resolve` entry; each entry checks its own uid. Paths, uids, chown, boot id, and the process probe are injectable for tests.

Privileged file operations go through directory descriptors opened `O_DIRECTORY|O_NOFOLLOW` and checked with `fstat` (owner, mode, type) before use (`dir_fd=` variants of open, rename, link, unlink). **No-replace publish:** unique temp name with `O_CREAT|O_EXCL|O_NOFOLLOW`, `fsync`, `os.link(temp, final)` (fails `EEXIST`, never replaces), unlink temp. **Replace publish** (root-only state the helper alone writes): temp + `rename`.

**Lock:** `/var/lib/orca-mcp/lock/seed.lock` (directory root 0700, file root 0600, never unlinked), `flock` with a 30 s timeout (exit 75). It lives outside `/run`, so resetting `/run/orca-mcp` cannot split it, and no other uid can open it.

## 1. Launch admission and the command boundary

### 1.1 Bridge: before any effect

At the start of `dispatchWorker`, before `run-create`, when `ORCA_BRIDGE_WORKER_ISOLATION=1`:

- the placement must be isolated. If `planIsolatedAgentPlacement` would choose the legacy path (for example `shouldWrapAgentLaunch` returns false because `sameUid`, or no wrapper is configured) the dispatch is refused with `worker_isolation_misconfigured`. Isolation never falls through to the legacy `--agent` path;
- the configured wrapper must be exactly the installed `/usr/local/lib/orca-mcp/orca-omp-as-worker.sh`, a regular file owned by root and not group/other writable (checked with `lstat`/`stat`);
- `agent` must be in the allowlist `omp`, `grok`;
- the HMAC secret must be set;
- run `sudo -n … seed` (initializes the layout) and read `/run/orca-mcp/state/current.json`: `protocol` must be 3 and `bootId` must equal `/proc/sys/kernel/random/boot_id`. This pins the generation **`G` for the whole dispatch**;
- generate `L` (`crypto.randomBytes(16)`, hex).

Any failure → `ok: false` with no run, task, worktree or terminal created.

`buildWorkerLaunchCommand` builds the `terminal create --command` string only from validated tokens, each single-quoted:
`'<wrapper>' '--gen' '<G>' '--launch-id' '<L>' '--task-id' '<T>' '--' '<agent>'`
The wrapper path must match `^/[A-Za-z0-9._/-]+$`. Any invalid token throws before the terminal exists.

### 1.2 Wrapper `orca-omp-as-worker.sh` (runs as 997)

Exact grammar `--gen <G> --launch-id <L> --task-id <T> -- <omp|grok>`, else exit 64. Refuses unless `id -u` is 997 (the root/`setpriv` branch is removed).

1. Read `state/current.json`; if `protocol ≠ 3` or its generation ≠ `G` → exit 67 (expired).
2. Poll `state/g-<G>/launch/<L>.json` (root 0644) for up to `ORCA_WORKER_CAP_WAIT_SEC` (default 180, above the bridge's worst case before a commit; max 300):
   - `committed`, and `worker-caps/<L>.json` exists (stat of a known name in a 0711 directory) → step 4;
   - `revoked`, `cancelled`, `failed`, or the generation changed → exit 67.
3. On timeout: write a `cancel` request `{gen: G, launchId: L}`, run `sudo -n … seed`, read the state once more: committed and published → step 4; anything else (including unreadable) → exit 67. The exit status of `seed` decides nothing.
4. Drop bridge secrets from the environment and `exec sudo -n -u orca-worker -- /usr/local/lib/orca-mcp/orca-worker-exec --gen <G> --launch-id <L> -- <agent>`.

### 1.3 Launcher `orca-worker-exec` (runs as 994)

Root-owned 0755 Python (`#!/usr/bin/python3 -IS`), importing `orca_seed.py` from `/usr/local/lib/orca-mcp` (checked root-owned, not group/other writable).

1. Real and effective uid 994 and gid 994, else exit 77.
2. argv exactly `--gen <G> --launch-id <L> -- <omp|grok>`, else exit 64.
3. **Admission check:** through directory descriptors, `state/current.json` names `G`, `state/g-<G>/launch/<L>.json` says `committed`, and `worker-caps/<L>.json` is a regular 994 0600 file whose token digest equals the state's `tokenDigest`. Else exit 67.
4. Agent from a fixed table: `omp` → first of `/usr/local/bin/omp`, `/usr/bin/omp`; `grok` → first of `/usr/local/bin/grok`, `/usr/bin/grok`. The path and its `realpath` must be root-owned, not group/other writable, regular, executable. No `PATH` lookup.
5. Fresh environment only: `HOME=/home/orca-worker`, `USER=LOGNAME=orca-worker`, `PATH=/usr/local/bin:/usr/bin:/bin`, `TERM` and `LANG` if they match a safe pattern, `ORCA_WORKER_UID_ISOLATION=1`, `ORCA_WORKER_GEN=G`, `ORCA_WORKER_LAUNCH_ID=L`, `ORCA_WORKER_DISPATCH_ID=D`, `ORCA_WORKER_TASK_ID=T`, `ORCA_WORKER_CAP_FILE=/run/orca-mcp/worker-caps/<L>.json`.
6. Fixed flags (moved from the wrapper): `grok --permission-mode bypassPermissions`, `omp --auto-approve`. `os.execve`.

**What revocation guarantees** (here and in §§2, 6): the admission check is the ordering point. After the revocation point (§4), no new admission succeeds: no launcher check, resolver lookup or relay call. A launcher that passed its check before the revocation point may still exec, and a relay call admitted before it may still complete. That is exactly what `launch_outcome: possibly_started` reports (§5). Exec is not synchronized with revocation.

### 1.4 sudoers

`orca-mcp-workers.sudoers` becomes exactly:

```
Defaults:orca !requiretty
Defaults:orca secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
orca ALL=(orca-worker) NOPASSWD: /usr/local/lib/orca-mcp/orca-worker-exec
```

The root wrapper rule (root with any arguments) and the direct agent rules (`omp`, `grok`, `node` as `orca-worker`) are deleted. The launcher rule deliberately has no argument pattern: sudoers wildcards match across words, so argv is validated by the launcher, not by sudoers. No `SETENV`, no `env_keep`. `orca-mcp-seed-creds.sudoers` is unchanged (exactly `seed` and `purge`). The installer verifies the effective grants with `sudo -l -U orca` (§9).

## 2. Worker-side lookup (one resolver)

`orca-worker-orch.sh` and `orca-as-worker` call `python3 -IS /usr/local/lib/orca-mcp/orca_seed.py resolve -- "$@"`, which prints the capability path or exits 78.

- uid ≠ 994: `orca-as-worker` keeps its host-CLI fallback; `orca-worker-orch.sh` refuses.
- uid 994 with `ORCA_WORKER_LAUNCH_ID` and `ORCA_WORKER_GEN`: the same admission check as the launcher (§1.3 step 3). `ORCA_WORKER_CAP_FILE`, if set, must equal `worker-caps/<L>.json`; an argv `--dispatch-id`/`--task-id` that disagrees with the state's `D`/`T` is rejected.
- uid 994 without those variables (an agent that scrubbed its children's environment): only argv `--dispatch-id D` is accepted. The durable dispatch record `/var/lib/orca-mcp/dispatch/<D>.json` gives the original `(G, L)`; `G` must be the current generation, then the same check. A dispatch id is bound at most once for the life of the host (§3), so a child of a revoked or older-generation worker naming its own `D` is refused rather than routed to a successor. **There is no task-id fallback** (a task can be redispatched, so `T` does not identify one launch).
- Otherwise exit 78. No default file, no `current-cap.json`, no ancestry.

## 3. State on disk

| Path | Owner / mode | Content |
| --- | --- | --- |
| `/var/lib/orca-mcp/` | root 0755 | — (persistent, survives reboot and `/run` reset) |
| `/var/lib/orca-mcp/lock/` | root 0700 | `seed.lock` |
| `/var/lib/orca-mcp/dispatch/` | root 0755 | `<D>.json` (0644): `{gen, launchId}`; published no-replace with file and directory `fsync`, **never removed or replaced** |
| `/run/orca-mcp/` | root 0755 | — |
| `/run/orca-mcp/cap-stage/` | 997 0700 | requests `<requestId>.req` (997 0600) |
| `/run/orca-mcp/state/` | root 0755 | `current.json` (0644): `{protocol: 3, gen, bootId, createdAt}` |
| `state/g-<G>/` | root 0755 | everything for generation `G`: |
| `  launch/` | root 0755 | `<L>.json` (0644): **the authoritative record of a launch** |
| `  pending/` | root 0700 | `<L>.json`: validated capability record before publication |
| `/run/orca-mcp/receipts/` | root 0755 | `<requestId>.json` (0644), **not** generation-scoped, so an `expired` answer is found after rotation; removed by reconcile after 24 h |
| `/run/orca-mcp/worker-caps/` | root 0711 | `<L>.json` (994 0600): published capability |

Capability files are keyed by `L`, never by a requested `D`, so a losing request can never name the winner's file. Nothing under `state/` except `pending/` holds a secret. The durable dispatch records are the only persistent state; they hold no secret and give every `D` its original generation and launch (one empty-ish file per dispatch, kept forever; a few KB per thousand dispatches). `by-task/` and `~/.orca-worker/current-cap.json` are gone.

Generation rotation (first `seed` after boot or reset, and `purge`): create `g-<new>/` and its subdirectories, then replace `current.json`. All readers resolve the generation through `current.json`; a launch in another generation is dead. Reconcile deletes non-current `g-*` trees and every `worker-caps/<L>.json` not owned by a committed launch of the current generation. A change of generation by itself proves that every capability of the older generation is dead (every admission requires the current one); it does not prove that their processes exited.

Launch state: `{v: 3, gen, launchId, state, dispatchId, taskId, ownsDispatch, tokenDigest, wasCommitted, requests: {<requestId>: {kind, digest, outcome}}, updatedAt}`. `state ∈ {committed, failed, cancelled, revoked}`; no file = `none`. `requests` records every request that decided or touched this launch, so its receipt can be rebuilt (§4). The file is only ever replaced under the lock with temp + `rename`.

## 4. Requests and the transition table

Producers (997) publish `cap-stage/<requestId>.req` no-replace (unique dot-prefixed temp, then `link`). The bridge's `writeAtomic0600` (PID-only temp + `rename`) is replaced. Request JSON `{v: 3, kind, requestId, gen, launchId?, dispatchId?, ...}`, ≤ 64 KiB.

- `install` (bridge): `{gen, launchId, dispatchId, taskId, record}`. `record` is the capability record the worker reads; its token's signed claims include `gen` and `launchId` (§6).
- `cancel` (wrapper on timeout): `{gen, launchId}`. Withdraws a launch only if it is not committed.
- `revoke` (bridge): `{gen, launchId}`. Ends a launch in any state. There is no revoke by dispatch id: every v3 capability is minted only after the bridge has durably recorded `(G, L)` for its dispatch (§5 step 4), so every release knows `L` (§10).

**Claim.** Open by name through the stage descriptor with `O_NOFOLLOW`; `fstat`: regular, owner 997, mode 0600, ≤ 64 KiB; read bytes; `digest = sha256(bytes)`; parse. The name must equal `requestId + ".req"`. Bad owner/mode/JSON/version/ids → receipt `invalid` (if the name gives a valid id) and unlink. Dot-prefixed temps are ignored.

**Generation.** A request whose `gen` is not current gets receipt `expired` and changes nothing. Delayed work is never re-stamped: every request carries the `G` pinned in §1.1.

**Run order.** Under the lock: (1) account and path checks; (2) rotate if `current.json` is missing; (3) **reconcile** (below): first finish publication and cleanup, then rebuild any missing receipt from launch records (so a rebuilt receipt is never visible before the effects it reports); (4) process the remaining requests in name order; (5) exit.

**Replay and reuse.** Before deciding a request, if `receipts/<requestId>.json` exists or `requestId` is recorded in some launch's `requests`: same digest → replay, write the receipt from the record if it is missing, unlink, done; different digest → `request_id_reused` logged, unlink, the recorded outcome stands (the producer sees a digest that is not its own). Because every decision is recorded in the launch state in the same `rename` that applies it, a crash between the decision and its receipt is repaired in step 3 before any newer request is processed.

Transition table for launch `L` (rows: current state; columns: request):

| current | `install` | `cancel` | `revoke` |
| --- | --- | --- | --- |
| none | commit procedure → `committed`, or `failed(reason)` | → `cancelled` | → `revoked`, `wasCommitted=false` |
| `committed` | outcome `conflict` (unchanged) | outcome `committed` (unchanged; the wrapper may exec) | → `revoked`, `wasCommitted=true` |
| `failed(r)` | outcome `conflict` | unchanged, outcome `failed(r)` | → `revoked` |
| `cancelled` | outcome `cancelled`, nothing installed | unchanged | → `revoked`, `wasCommitted=false` |
| `revoked` | outcome `revoked`, nothing installed | unchanged, outcome `revoked` | unchanged, outcome `revoked` |

(A replay of a recorded request is handled before the table and always returns the recorded outcome.) `revoked` is the sink. `committed` is left only by `revoke`. A commit is never rolled back.

A `revoke` or `cancel` that arrives before any `install` for `L` leaves `launch/<L>.json` as `revoked`/`cancelled`: that file is the tombstone, and the table refuses any later `install` for `L`.

**Commit procedure** (`install` on `none`):

1. Bind `D`: publish `/var/lib/orca-mcp/dispatch/<D>.json = {gen: G, launchId: L}` no-replace, then `fsync` the file and the directory (the record must survive a reboot before anything relies on it). If it exists and names this `(G, L)` (a replay after a crash) it is ours; otherwise (another launch or another generation) → `failed(conflict_dispatch)` with `ownsDispatch=false`; nothing else is touched.
2. Copy the shared credential if needed (§7). Failure → `failed(credential)`.
3. Validate the record (`v: 1`; `dispatchId`, `taskId` equal to the request's; token claims `gen`, `launchId`, `dispatchId`, `taskId` equal to the request's; origin and helper present). Write **that validated copy** to `pending/<L>.json`, `fchown 994:994`, 0600, `fsync`. `tokenDigest = sha256(token)`.
4. **Commit point:** replace `launch/<L>.json` with `committed`, `ownsDispatch=true`, `tokenDigest`, `wasCommitted=true`, and the request recorded.
5. **Publish:** `link` `pending/<L>.json` → `worker-caps/<L>.json` (no-replace), unlink pending. Until this completes the wrapper and the launcher refuse to exec (they need the published file), so a crash delays the launch, never starts one without its capability.
6. Receipt, unlink the request.

A failure in steps 1–3 replaces `launch/<L>.json` with `failed(reason)` (request recorded, `ownsDispatch` saying whether step 1 bound `D`), then removes only `pending/<L>.json`. A dispatch record, once published, is never removed: a failed or revoked launch keeps `D` bound to itself, so `D` can never be bound again. Removal failures → `cleanup: incomplete`.

**Revocation:** replace `launch/<L>.json` with `revoked` (request recorded) — this is the revocation point. Then unlink `worker-caps/<L>.json` and `pending/<L>.json`. Removal failures → `cleanup: incomplete`; the outcome is still `revoked` and reconcile retries.

**Ownership rule for every cleanup** (failure, revocation, reconcile, rotation): a file is removed only if it is keyed by the launch being cleaned (`<L>.json`). Nothing is removed by a requested `D`; dispatch records are never removed.

**Reconcile** (every `seed` run, before new requests):

Effects first:

| Found | Action |
| --- | --- |
| `launch/<L>` `committed`, `pending/<L>` present, `worker-caps/<L>` missing | publish (step 5) |
| `launch/<L>` `committed`, both present | unlink pending |
| `launch/<L>` not `committed`, `worker-caps/<L>` or `pending/<L>` present | unlink them |
| `pending/<L>` with no state file (crash in steps 2–3) | unlink (the launch is `none`; a replayed `install` finds its own dispatch record and redoes the procedure) |
| `worker-caps/<L>` with no committed launch in the current generation | unlink |
| `g-<X>` tree, `X` ≠ current | delete |
| receipt older than 24 h | delete |

Then receipts:

| Found | Action |
| --- | --- |
| pending request whose `requestId` is recorded in a launch state but has no receipt | write the receipt from the record, with `cleanup` computed from the files now present; unlink the request |

Receipt: `{v: 3, requestId, kind, digest, gen, launchId, dispatchId, outcome, launchState, wasCommitted, cleanup, detail}`, published no-replace in `/run/orca-mcp/receipts/`. It reports the decision for this request; the current truth is always `launch/<L>.json`.

**Reading an outcome** (one reader for the bridge's install, stop and release, and the wrapper's cancel): read `receipts/<requestId>.json` and check `requestId`, digest and target equal what was sent. If there is none and `current.json` names a generation other than the request's pinned `gen`, the answer is `generation_expired` (the capability is dead; nothing about the process is implied). Otherwise re-run `seed` until the deadline; still nothing → `unknown`.

## 5. The bridge: install or cancel

After §1.1 (generation `G` and `L` pinned):

1. `run-create`, `task-create`, worktree as today.
2. Create the terminal with the §1.1 command. **Immediately** register provisional ownership of the handle for this client (in-memory `registerOwnedDispatch({runId, taskId, terminalHandle})`) and remember `(G, L)` for that handle. Every later failure can close the terminal through the normal `requireOwnedHandle` gate.
3. `orchestration dispatch --task T --to <handle> --return-preamble` → `D`. No `D` → stop.
4. Bind ownership durably now (`bindOwnedDispatch`, `lifecycle: provisioning`, `launchId: L`, `launchGen: G`, `workerIsolation: true`). `launchId` and `launchGen` become **identity fields** (added to `OWNERSHIP_IDENTITY_FIELDS`): the registry bind, the durable merge, conflict adoption, hydration and release snapshots compare them, so a row carrying another launch is a conflict, never `unchanged`. Unlike the other identity fields, `launchId` and `launchGen` can never be **filled in** on an existing row: a bind that would add them to a row without them (a legacy row, or one written by a pre-v3 bridge) is a conflict. A legacy dispatch therefore never becomes a v3 launch, and a reused `D` with a legacy row fails the bind (→ stop, before any mint). The persister returns the **merged durable row** for `D` as accepted by the signed-store transaction; the bridge requires that row to carry exactly this client, handle, task, `L`, `G` and `lifecycle: provisioning`. Anything else → stop, and the stop never writes to a row this bind did not create.
5. Mint the token (§6) with claims `{gen: G, launchId: L, dispatchId, taskId, terminalHandle, clientKey}`, write the `install` request with `gen: G`, run `seed`. A mint or write failure → stop. A non-zero exit is not a decision.
6. Read the outcome (§4, "Reading an outcome"), deadline 60 s: `committed` → continue; anything else → stop.
7. **Injection gate**, checked immediately before **each** terminal send of the dispatch (the preamble text, the preamble's extra Enter, the recovery brief and its extra Enter in `ensureInjectLanded`) and before returning `ready`: `current.json` names `G`, `launch/<L>` is `committed`, `worker-caps/<L>.json` exists, and the ownership row is still exactly this binding. Failing it → stop. A historical `committed` receipt alone is never permission to inject. (A send already admitted when a revocation lands may still arrive: §1.3.)
8. **Delivery evidence: the brief nonce.** Neither permission to send, a successful `terminal send`, terminal activity (`looksWorking` also matches the draft text) nor a worker message naming `D` (the launcher exports `D`; the relay fills it in) proves that the brief was submitted. The bridge therefore generates a fresh 128-bit `briefNonce` per launch, stores only `briefNonceDigest = sha256(briefNonce)` on the ownership row (a create-time field written by the step 4 bind), and appends one line to every brief text it sends (the preamble and the recovery brief): "First, before anything else, run: `orca orchestration send --type heartbeat --dispatch-id <D> --subject brief-ack --body 'brief-ack <briefNonce>'`" (`D` validated, literal). The nonce appears nowhere else: not in the task spec, the environment, the capability or the capability file. **Delivery is confirmed** only when the relay (§6) admits a `heartbeat` from this launch whose body is exactly `brief-ack <x>` with `sha256(x) == briefNonceDigest` of the launch's row; the relay then moves the lifecycle `provisioning` → `running` through the signed durable store (forward-only merge; the relay reads the row from the store when its own registry lacks it, since the relay and the dispatching bridge may be different processes). The relay answers success only after the durable row reads back as `running` with the same launch identity; the local registry follows only then. A failed or unverifiable write answers `503 brief_ack_not_recorded` (`retryable: true`) so the worker sends the same ack again. The same check and ordering apply to a mailbox message read by `await` (any bridge process). **Gate, exactly:** before every send, before skipping a recovery send, and before either success reply, the durable row of `D` must read back with this launch's client, handle, task, `launchGen`, `launchId` and lifecycle `provisioning` or `running`. Missing, different or unreadable (signer outage) is a closed gate → stop; it is never permission to resend or to report success. Before the recovery brief and its extra Enter, the send gate also reads the durable row: `running` means the brief was already acknowledged, so the recovery sends are skipped (no duplicate brief). The sending bridge waits up to 30 s after the last send for the **durable** row to reach `running`. Before **either** success reply it re-reads the launch view and the binding: the same launch must still be `committed` with this binding intact and the lifecycle `provisioning` or `running`; anything else → stop (which revokes idempotently and reports the current outcome). `running` → `ok: true, stage: "ready"`. Still `provisioning` → `ok: true, stage: "started_unconfirmed"` (view `possibly_started`), `next`: inspect the terminal (submit a brief left in the compose box by hand), do not redispatch, do not resend; delivery stays unconfirmed until a brief-ack arrives (no other event confirms it, hydration included); release the dispatch to stop it. `running` therefore means "committed **and** brief-ack received"; nothing else ever writes `running`.

**Stop:**

1. Write `revoke {gen: G, launchId: L}`, run `seed`, read the receipt and `launch/<L>`: `revoked` with `wasCommitted=false` → `launch_outcome: not_started`; `wasCommitted=true` → `possibly_started`; receipt `expired` (the generation was rotated) → `possibly_started` if this dispatch had seen `committed`, else `unknown`; nothing readable → `unknown`.
2. Independently, close the terminal after `requireOwnedHandle`.
3. If step 4 bound the row: persist `lifecycle: failed` with `stop: {launch_outcome, revoked, closed}`; release still accepts it (revoke is idempotent, close is retried). `failed` is the **dispatch** outcome only; whether cleanup is done is never inferred from it but read from helper state (below).
4. The Orca dispatch created in step 3 is not cancelled by any of this (Orca has no cancel for an inject-path dispatch); the result says `orca_dispatch: "left_open"`.
5. Return `ok: false, stage: "worker-capability"` (or `agent-tui`), `launch_id`, `dispatch_id`, `terminal_handle`, `launch_outcome`, `revoke: {ok, outcome, cleanup}`, `close: {ok, code}`, `orca_dispatch`, and `next`: `safe_to_redispatch` when `not_started` and closed; when the close failed or the revoke is `unknown`, `release_to_retry_cleanup` naming the **selector that targets this launch**: `dispatch_id` only if step 4 bound it to this launch; otherwise `terminal_handle`, which release resolves through the provisional entry `(handle → G, L, client)` kept in a separate in-memory map that conflict adoption does not touch. If neither is available (bridge restarted before step 4), `next` says automated retry is unavailable and names the handle for manual close. `possibly_started` is stated explicitly. Never inject, never `ready`.

**Lifecycle field.** The launch lifecycle is a new persisted field `lifecycle`, separate from today's `status` (which mailbox handling overwrites with message types such as `worker_done`). It moves only forward: `provisioning → running | failed | release_pending | released`; `running → failed | release_pending | released`; `failed → release_pending | released`; `release_pending → released`. `mergeOwnershipBindings` gains this forward-only rule (today it only advances `status` to `released`). `release_pending` means "capability dead, teardown not confirmed".

**Launch view (v3 rows).** Advice never comes from the persisted lifecycle alone. For a row with `launchGen`, the bridge combines it with the helper state of `launch/<L>` (read without the lock; `current.json` decides whether `launchGen` is current):

| Lifecycle | Helper state | View | Persisted change |
| --- | --- | --- | --- |
| `provisioning` | `none`, generation current | `installing` (an install may still be in flight in another bridge; the wrapper's admission timeout ends it with `cancel`) | none |
| `provisioning` | `committed` | `possibly_started`: delivery of the brief unconfirmed | none (never promoted to `running`) |
| `running` | `committed` | `running` | none |
| `provisioning` / `running` / `failed` | `revoked`, `failed`, `cancelled`, or generation not current | `dead` (`provisioning`/`running` rows become `release_pending` and are shown as such from then on) | `provisioning`/`running` → `release_pending` (a terminal helper decision or a confirmed expiry, never `none`) |
| `failed` | `committed` | `cleanup_unconfirmed`: possibly started, capability live | none |
| `failed` / `release_pending` / `released` | `none`, generation current | `cleanup_unconfirmed`: a confirmed revoke always leaves a file, so `none` means the revoke was not processed and a staged `install` may still commit | none |
| `release_pending` | `revoked`, `failed`, `cancelled`, or generation not current | `release_pending`: capability dead, teardown not confirmed | none |
| `released` | `revoked`, `failed`, `cancelled`, or generation not current | `dead` | none |
| `failed` with `stop.closed: false` | `revoked`, `failed`, `cancelled`, or generation not current | `release_pending` (the stop could not close the tab) | none |
| `released` / `release_pending` | `committed` | `cleanup_unconfirmed` | none |
| any | unreadable | `state_unknown` | none |

`awaitDispatch` liveness, the empty-window probe, the `owned.size` fallback and "keep waiting / do not restart" advice count only rows whose view is `running` (or non-isolated rows with no lifecycle). If none counts: when any row is `cleanup_unconfirmed`, `release_pending`, `possibly_started`, `state_unknown` or `installing`, `liveness` is that view (priority in this order) with `next` naming the release selector (`dispatch_id`): `retry_release` for `cleanup_unconfirmed` and `release_pending`, otherwise "release to clean up or inspect the terminal; do not redispatch, do not resend the brief"; only when every row is `dead` is `liveness: "no_live_worker"`. In both cases the empty-window counter and probe are skipped; mailbox delivery and acknowledgement are unchanged. The bridge never resends the brief automatically. Hydration builds the same view; its only write is the `→ release_pending` row above. **Source of truth for every v3 `await` decision:** the lifecycle is read from the verified durable store on every call (another bridge's relay may have recorded `running`), merged forward into the local row, then combined with current helper state; the local cache is never used alone. An unreadable or unverifiable store makes every v3 row `state_unknown`. The import of this client's verified bindings for the run happens **before** the consumed mailbox batch is partitioned into own and foreign (the batch is never read twice). Rows are copied whole (lifecycle together with `stop`), and only when client, handle, task, `launchGen` and `launchId` all match; a v3 row whose durable copy is missing or different is `state_unknown`. With isolation on, a run with no row at all is `no_live_worker` (store readable) or `state_unknown`, decided before counters, probes or `owned.size`. A redelivered batch recomputes every liveness-derived field (`liveness`, its reason and timings, the probe, liveness-derived `next`) together, without counting the window again; messages, delivery id, ack result and message-derived advice are kept. Conflict adoption replaces the launch-specific fields (`launchId`, `launchGen`, `briefNonceDigest`, `lifecycle`, `stop`, isolation flags) as a unit, absence included.

## 6. Bridge relay checks the commit

Tokens change format: prefix `v3.` and an HMAC key derived from the configured secret, `K3 = HMAC-SHA256(secret, "orca-worker-capability-v3")` (also when the secret falls back to the master token). An older bridge (prefix check `v1`, raw-secret key) therefore rejects every v3 token, so a downgrade cannot revive a revoked capability, and the new bridge rejects every `v1` token.

`handleWorkerOrchHttp` serves only when isolation is enabled on Linux; otherwise `503 worker_relay_disabled` (capabilities are only minted under isolation, so no supported caller is lost). After verifying the v3 HMAC it requires: the token's signed `gen` equals `current.json`'s generation; `state/g-<gen>/launch/<launchId>.json` is `committed`; its `dispatchId`/`taskId` equal the token's; and `sha256(token)` equals `tokenDigest`. Any mismatch, missing or unreadable state → `403 capability_not_committed`. A token from an older generation, a revoked launch, or a different install for the same `D` is refused. The worker-writable cap file is never consulted.

## 7. The shared credential (unchanged policy)

`seed` copies `/home/orca/.grok/auth.json` to `/home/orca-worker/.grok/auth.json` during a commit unless the destination already holds identical bytes **and** is a safe file. Source: opened `O_NOFOLLOW` from a descriptor of `/home/orca/.grok`; `fstat` regular, owner 997, mode 0600, 1 byte – 1 MiB. Destination directory: opened `O_DIRECTORY|O_NOFOLLOW` from a descriptor of `/home/orca-worker` (owner 994); created 0700 994:994 if missing. Existing destination: opened `O_NOFOLLOW` through that descriptor, must be regular, owner 994, mode 0600, ≤ 1 MiB, with equal bytes, to skip the copy; otherwise copy. Copy: temp `O_EXCL`, write, `fchown 994:994`, `fsync`, `rename` within the directory descriptor, re-read through the descriptor and compare digests. No release removes it; only `purge` does (§8).

## 8. Operator `purge`

`purge` is operator-only: the helper refuses (exit 73) when `SUDO_UID` is set to a uid other than 0 (sudo sets it; a 997 caller cannot forge it). The sudoers line stays, so the fragment is unchanged, but the bridge cannot use it.

Under the lock, in order:

1. Refuse (73) if any launch in the current generation is `committed`.
2. Refuse (73) if a scan of `/proc` sees any process with real, effective, saved or fs uid 994, or cannot read `/proc` or a `status` file for a reason other than the process having exited.
3. Rotate the generation (§3).
4. Delete the old generation trees, `worker-caps/*`, the shared credential and any legacy `~/.orca-worker/current-cap.json`, through directory descriptors. Dispatch records and receipts stay.

**Safety argument.** The property "purge never removes the credential under a live launch" rests on state, not on the scan. A live launch is a committed launch of the current generation (the approved definition). Step 1 sees none, and none can commit while purge holds the lock. Rotation (step 3) happens before any deletion, so after it no launcher, resolver or relay admits anything from the old generation; a launcher that starts afterwards finds no committed launch and refuses. Any uid-994 process that still exists belongs to a launch that is revoked, failed, cancelled or of a dead generation: its capability is already refused everywhere, and removing the shared credential from it is exactly the cleanup the operator asked for. The `/proc` scan (step 2) is a courtesy that refuses in the common case of a leftover worker the operator forgot; it is not a proof and is not needed for the property. The credential a process already read cannot be recalled by any design; purge removes the file.

A crashed purge leaves either the old generation (nothing deleted) or the new one with some files left (the PR 12 default). The operator re-runs `purge`; reconcile removes the old trees.

## 9. Upgrade (maintenance window), downgrade and reboot

`install-worker-uid.sh`, run as root, attended:

1. **Validate the whole release before any change:** all files present (`orca-seed-worker-creds`, `orca_seed.py`, `orca-worker-exec`, `orca-omp-as-worker.sh`, `orca-worker-orch.sh`, `orca-as-worker` for `/usr/local/bin/orca`, both sudoers, tmpfiles); `bash -n`; `python3 -IS -m py_compile`; `visudo -cf` on rendered copies; accounts match the contract (no free-uid `useradd`; refuse if missing or different); the worker shares no group with the bridge, counting the account's primary and supplementary groups and the unit's `Group=`/`SupplementaryGroups=` (`orca-bridge-signer`); the unit's environment enables isolation (`ORCA_BRIDGE_WORKER_ISOLATION=1`, worker user/uid, installed wrapper, a dedicated HMAC secret), otherwise nothing changes unless `--no-start`. The fence counts every process running as uid 997 and any `node … server.mjs`; a `/proc` entry that cannot be read blocks; a failed `systemctl stop` stops the install. The bridge package being deployed is v3-aware (`orca-mcp` version printed and confirmed by the operator; the installer does not deploy the server).
2. **Fence:** stop `orca-bridge.service`; refuse if any other bridge process remains (any process whose `/proc/<pid>/cmdline` runs the orca-mcp `server.mjs`, e.g. started by `deploy/linux/run.sh`), printing it. Move both sudoers fragments into a root 0700 holding directory. From here no new sudo authorization exists for `seed`, `purge`, or starting a worker.
3. **Drain:** wait up to 60 s until a `/proc` scan sees no process with any uid 994, and no process whose cmdline names the old or new helper, the wrapper, the launcher, or `-u orca-worker` (this includes a `sudo` already authorized but not yet exec'd: its argv names the command). If anything remains: print it; **restore the sudoers fragments and the bridge** (nothing was installed yet); exit 75. The drain protects honest workers from a mid-flight swap; safety does not depend on it, because a worker that survives the cutover cannot pass the new admission checks (it has no v3 launch state and no v3 token) and fails closed.
4. **Install** each file to a temp name and `rename` it into place: library files in `/usr/local/lib/orca-mcp` (root 0755), `/usr/local/bin/orca`, tmpfiles for `/run/orca-mcp`, `state/`, `cap-stage/`, `worker-caps/`, and `/var/lib/orca-mcp` (root 0755; `lock/` root 0700; `dispatch/` root 0755).
5. **Clear older state:** `/run/orca-mcp/cap-stage/*`, `/run/orca-mcp/worker-caps/` contents including `by-task/`, `/home/orca-worker/.orca-worker/current-cap.json`. The shared credential stays. Record the cutover time (see Downgrade).
6. **Initialize:** run the new `orca-seed-worker-creds seed` directly (root, no sudo); verify `current.json` says `protocol: 3`.
7. **Re-enable:** check again that no bridge process runs (a `run.sh` watchdog may have restarted one; the operator disables watchdogs for the window, and the installer refuses while one runs). Install the new sudoers fragments (validated); `sudo -l -U orca` must list exactly the launcher as `(orca-worker)` and exactly `seed`/`purge` as `(root)`; otherwise move **both** fragments back to the holding directory and exit 78. **From step 4 on, every failure leaves both fragments disabled**; the operator fixes and re-runs.
8. Start the bridge and check it is active. A failure here also leaves both fragments disabled.

Mixed versions fail closed: an old bridge's v1 staging files are rejected and logged; its wrapper cannot start an agent (no agent sudoers rules); its `v1` tokens fail the new relay. A new bridge with an old helper never sees `current.json` and refuses isolated dispatch. An old bridge (started by a watchdog) cannot verify `v3` tokens (§6).

**Downgrade:** same fence and drain, `purge` (operator), install the old files and sudoers, remove `/run/orca-mcp/state/` and `/run/orca-mcp/receipts/`, restart. `/var/lib/orca-mcp/dispatch/` is **kept** (harmless to the old version; a later re-upgrade still knows every `D` ever bound). The old relay rejects every `v3` token (prefix and key), so no capability revoked under v3 becomes valid again. It would still accept a pre-upgrade `v1` token. Every `v1` token was minted before the cutover with the fixed 24 h lifetime (`DEFAULT_CAPABILITY_TTL_SEC`; the bridge's only mint call uses the default), so all of them are expired 24 h after the cutover. The installer records the cutover time in `/var/lib/orca-mcp/upgrade.json` and refuses a downgrade earlier than cutover + 24 h + 10 min. There is no early exception: a restart of the old bridge with a changed environment cannot be fenced by the installer.

**Reboot:** `/run` is tmpfs; generation, launches and receipts vanish with the processes they described. The bridge's startup `seed` rotates to a new generation; work pinned to the old one gets `expired`. **`/run/orca-mcp` reset without a reboot** is not treated as a reboot: the lock is unaffected (`/var/lib`); the next `seed` rotates; running workers from the old generation are refused by the launcher, the resolver and the relay; their releases send `revoke` with the old `G` and get `expired` or, if the receipt is gone, `generation_expired` (§4 reader); both count as revoked, because nothing of that generation is accepted anywhere. The shared credential is kept; `purge` refuses while their processes exist.

## 10. Release

Release (`lib/release-worker.mjs`, ownership gates unchanged) **revokes first**: after the ownership gate and the dispatch/handle pairing check, and before `worker-release` or `terminal close`, it sends `revoke` by the `{G, L}` recorded on the binding. The generation is never guessed from the current one. Then teardown proceeds as today.

| Situation | Capability |
| --- | --- |
| row with `launchGen` and `launchId` | revoke `{G, L}` first; teardown afterwards |
| handle-only, provisional `(G, L)` known (passed as an extra owned handle to both ownership gates, since conflict adoption may have removed it from `workerHandles`) | revoke `{G, L}` first; a completed release is remembered per client and handle (24 h, bounded) so a retry after a lost reply gets the same answer |
| isolated row (`workerIsolation: true` or unknown) **without** `launchGen` | no revoke: `revoke: {outcome: "no_v3_capability"}`, counts as revoked. For such a row `D` is ambiguous (Orca may have reused it for a later launch before the helper indexed it), so `D` is used for **nothing** but the ownership lookup: no native `worker-release --dispatch D`, and no handle discovery through `worker-show --dispatch D` (neither for the fallback close nor to prove a dispatch/handle pair). The only tab release closes is the `terminalHandle` recorded on that row (the caller's handle must equal it). No recorded handle → release `ok: false` with `next: manual_teardown` (a retry cannot discover a handle; the operator closes the tab). Positive reason: a v3 bridge mints only after a durable bind that carries `launchGen` (§5 steps 4–5), so a row without it never received a v3 capability; any older capability file was deleted at cutover (§9 step 5) and every `v1` token is rejected by the v3 relay (§6). No timestamp is consulted |
| handle-only, neither `D` nor `L` known | close the tab; `credential_purge: {ok: false, reason: "no_dispatch_or_launch"}`; release `ok: false` |
| unprovisioned (`workerIsolation: false`) | skipped |

**Teardown evidence (isolated rows, v3 or legacy).** Teardown is confirmed only by (a) a native `worker-release` result with a recognized released shape (`workerReleaseTookEffect` gains a strict mode in which an unknown or empty result is **not** evidence; only non-isolated rows keep today's lenient behaviour), or (b) an ownership-checked `terminal close` that succeeded or reported the tab already gone. A native reply without evidence falls through to the tab close when a handle is known. **Native release by `D` needs positive provenance** that `D` names only this worker: a row explicitly `workerIsolation: false`, or a v3 row whose install committed (`workerCapabilityMinted: true`; an install that lost `conflict_dispatch` never sets it). Any other row (flag missing, whatever the reading bridge's isolation setting) closes only its recorded tab. A failed close of any isolated row (v3 or legacy) returns `next: retry_release`, never `ack_and_finish`. Release snapshots the binding including `launchId`/`launchGen` and re-validates it before **every** lifecycle write and teardown step; a changed, appeared or vanished launch identity is `binding_changed`.

Lifecycle after release: revoked and teardown confirmed → `released`, `next: ack_and_finish`. Revoked but teardown failed or unconfirmed → `release_pending` (persisted, so a restart never shows the worker as `running`), release `ok: false`, `next: retry_release`; a retry revokes again (idempotent) and retries teardown.

Revocation counts only with an outcome (§4 reader) for **this** request: `revoked`, `expired` or `generation_expired`; or `no_v3_capability` as above. `cleanup: incomplete` is a warning. Missing receipt or any other outcome → `credential_purge_failed`, release `ok: false`, **before** any teardown, so a retry repeats the whole release. A retry after a successful revoke gets `revoked` again (idempotent), then retries the teardown. "Retained with no handle" now also leaves the dispatch revoked (reported; still not a release).

## Exit codes

| Exit | Who | Meaning |
| --- | --- | --- |
| 0 | helper | every request got a receipt (read them) |
| 1 | helper | at least one receipt is a failure (informational) |
| 64 | all | usage |
| 66 | wrapper | helper protocol missing |
| 67 | wrapper, launcher | not committed / not published / revoked / generation expired |
| 70 | helper, launcher | unsafe path or account contract mismatch |
| 73 | helper | `purge` refused (not operator, live launch, uid-994 process, unknown) |
| 75 | helper, installer | lock timeout / drain incomplete |
| 77 | all | wrong uid |
| 78 | resolver, installer | no committed capability / unexpected sudoers grant |

## Implementation reviews 1–2: rules made explicit

These restate, as rules, what the implementation reviews required; each is in the code and tested.

| Area | Rule |
|---|---|
| Helper generation (§3) | Generation directories are created only by rotation. A `current.json` whose `launch/` or `pending/` is missing, whose `bootId` differs from this boot, or whose boot id cannot be read is never reused: the generation is retired (rotated) or the run refuses (unreadable boot id). A lost tombstone can therefore never be recreated empty under the same `G`. |
| Helper records (§4) | A launch record is trusted only with `v`, matching `gen`/`launchId`, a known state, boolean `wasCommitted`/`ownsDispatch`, well-formed request entries, and (committed) token digest and ids. Anything else is `state_invalid` for that launch, and `purge` refuses. A request whose handling raised after a write may have landed quarantines its launch for the rest of the run; the next run reloads it. Every JSON decode failure (deep nesting included) is an `invalid` receipt for that request only. |
| Helper commit (§4) | The validated pending record must be written (unlink and no-replace both checked). The commit request id is kept in the launch record and never evicted from the bounded history; a committed install that is revoked before its publication is answered with the launch's state (`revoked`, detail "before publication"), never success. |
| Helper directories (§3, §7) | In a root-only parent, root creates and then sets owner and mode. In any other parent (the worker home) the directory is created by its intended owner (effective ids switched for the `mkdir`) and is never chowned. Requests are written as the calling bridge account with its own group. |
| JS state readers (§5) | The bridge applies the same record validation; a present but invalid record is `state_unknown` (never absent or terminal), and `not_started` needs an explicit `wasCommitted: false` and no commit seen. |
| Installer (§9) | The bridge unit's environment is read in systemd order (`Environment=`, then `EnvironmentFile=`, then `UnsetEnvironment=`). The server started by `ExecStart=` must be protocol-3 aware. Every group/unit inventory query must succeed. After the fence, `sudo -l -U orca` must answer and show no root, `ALL` or `orca-worker` grant left. The process scan blocks on any unreadable live entry, matches the bridge account, any `server.mjs`, the package path and any listener on the bridge port, and exempts only its own process chain by pid. Signals run the same fail-closed path as errors; activation renames the seed fragment first and the workers fragment last (the deciding step). A re-run on a protocol-3 host keeps the current generation's requests and capabilities and the first cutover time. The installer writes `/var/lib/orca-mcp/isolation-required`; while it exists the bridge refuses to dispatch with isolation off (only an operator removes it). |
| Bridge gate (§5) | One gate read decides each send: exact durable `provisioning` → send; exact `running` → skip (brief already acknowledged), including the extra Enter; anything else → stop. |
| Relay ack (§6) | `200` only for the exact durable `running` row; `503 brief_ack_not_recorded` (retryable) when it could not be recorded or helper state is unknown; `409 launch_ended` when the launch was stopped. |
| Await (§5) | A local v3 binding that another process won is reconciled before the batch is partitioned; messages of an unverifiable v3 dispatch are delivered but never turned into release advice. Brief-ack evidence in a batch is applied before advice is derived. A redelivered batch keeps the original message time. A confirmed-released pre-v3 row is not live. |
| Ownership store (§5, §10) | `workerCapabilityMinted` is persisted after a committed install and, like `stop.revoked`/`stop.closed`, only becomes true in the merge. A bind the dispatch abandoned is dropped from the retry queue. A stop that revoked and closed records `released`. A bind without the launch identity cannot rewrite a v3 row's handle, task or flags. |
| Release (§10) | `D` is used to reach Orca (native release, handle discovery, pair proof) only with positive provenance; otherwise only the recorded tab is closed, `manual_teardown` without one, `retry_release` on a failed close. A recorded v3 tuple is always revoked, whatever the flags. A completed handle-only release of a provisional launch is remembered per client and handle in the bridge's audit directory (24 h, bounded) and replayed before any runtime check. |

**Implementation review 3 additions.**
- Helper: purge reads `launch/` even when `pending/` is missing and refuses when `launch/` itself is gone. Every authoritative file (current, launch records, dispatch bindings) must be owned as expected and writable by its owner only, in the helper, the launcher and the bridge; a JSON value that is not an object is invalid, never absent. One validator decides validity everywhere (a recorded committed install, or a commit request id, implies `wasCommitted: true`; committed implies `ownsDispatch`). A permanent `dispatch/<D>.json` needs a successful directory `fsync`; a filesystem without one fails the install. Token claims that cannot be decoded are an `invalid` receipt. The launch record keeps `published`, so a later replay of the commit request rebuilds its original decision.
- Installer: one validator queries systemd itself (no environment value in any argv) for `User=` (must be the bridge account), the real `server.mjs` behind `ExecStart=` (symlinks resolved), the listen port (`--port`, then `PORT`, then 8787) and the environment. Fencing arms its restore trap before the first move, and the bridge account may have **no** sudo grant left after the fence. The `isolation-required` marker is written and synced before the first file is replaced. Repair vs. migration is decided positively (unreadable state stops the install); every legacy-to-v3 transition starts a new downgrade waiting period. The legacy `.orca-worker` directory is unlinked from only if it and the home are worker-owned and private. The store signer is exempted from the fence by its main pid only. Activation boundary: a SIGKILL between the two renames leaves the seed grant without the launcher grant.
- Bridge: dispatch without isolation is allowed only on a confirmed absent marker. A well-formed brief-ack from an admitted launch whose binding cannot be verified gets `503`; a launch found terminal on readback gets `409`. Release hints (fresh or redelivered) need current client-and-run ownership; stale legacy cache rows are reconciled against the durable winner. A stop whose bind was abandoned records its teardown on the durable row if exactly that tuple landed. A v3 tuple needs commit evidence before `D` reaches Orca, whatever its flags; an established launch identity cannot be cleared by an explicit null. Await aggregates every row's view, so a run whose rows are all dead is `no_live_worker`. The provisional-release record is written under a lock file (read–merge–write) and the launch identity is dropped only after it is saved.

## Implementation review 4 additions

- **Installer, group policy.** `sudo -l -U orca` sees only the account's groups from the group database. The fence and the post-check also read the whole policy with `cvtsudoers -f json`, with includes and aliases resolved. They refuse any rule that names a group the bridge runs with: account groups, the unit's `Group=` and `SupplementaryGroups=`, and `orca-bridge-signer`. A rule that names a member type the check doesn't recognise counts as a grant. `cvtsudoers` is required.
- **Installer, privilege prefixes.** The unit must have exactly one `ExecStart=`. Its `ExecStartEx` flags must not include `privileged`, `no-setuid` or `ambient` (the `+`, `!` and `!!` prefixes), so `User=` always applies.
- **Installer, fence and rollback without `/var`.** Fencing and rollback rename the fragments inside `/etc/sudoers.d` to dotted names, which `#includedir` ignores. Archiving to `sudoers-hold` is best effort only. Rollback tries each fragment on its own, then checks with `sudo -l -U` that no grant is left. If one may be left, it exits 79 and names the files to remove by hand.
- **Installer, marker.** A valid `isolation-required` marker (root-owned, regular, not group- or world-writable) is left untouched. A missing one is published atomically: temp file, fsync, rename, fsync of the directory. Anything else stops the install, with both fragments disabled.
- **Installer, downgrade deadline.** `upgrade.json` gets its new `cutoverAt` before the first file is replaced, with the file and its directory synced. Only a repair of a running v3 deployment keeps the recorded value.
- **Validators.** Both the helper and the bridge reject contradictory history: a recorded successful revoke on a record that is not `revoked`, and `published: true` without `wasCommitted`.
- **Helper.** An invalid `current.json` is not absence: `purge` refuses. Reconcile records publication when it creates or sees the capability file. A committed launch whose pending file is still there reports its cleanup as incomplete. A failure to remove an obsolete `g-*` tree is logged and counted, and the current generation's requests still run. Purge removes the PR 12 temp names only in their own directory.
- **Relay brief-ack.** The signed claims must match the durable row exactly: launch, generation, client, worker tab, task and dispatch. Otherwise the reply is 503 retry. An unusable `briefNonceDigest` also gets 503. A well-formed ack for another nonce gets 409 `brief_ack_mismatch` and is never answered as success.
- **Ownership.** The `await` import reconciles from the durable winner even when the local row belongs to another client. Every release selector is filtered to dispatches the client and run positively own and can verify now. That includes the `dispatchIds` lists of `retry_release` and `release_to_retry_cleanup`, and redelivery, which goes through the same function.
- **Abandoned bind.** `forget` marks the launch as abandoned. A submission already in flight is filtered again inside the store transaction. The teardown write is `updateExisting`: it is applied inside the transaction, and only over an existing row with the exact launch tuple. It never creates a row.
- **Provisional-release record.** The record is read, pruned, merged and written under `lib/file-lock.mjs` (holder-aware; never reclaimed by age). If saving fails, the release result says `record_persisted: false, retryable: true`, and the launch identity is kept for the retry.
- **Legacy teardown.** A `released` status is final in the registry. A failed legacy release is persisted as `release_pending` and blocks `await` with retry advice. `await` refreshes a legacy row's teardown evidence from a durable row with the same client and tab.
- **Relay address.** The listen port is resolved once (`--port`, then `PORT`, then 8787). The worker relay address uses the same value, matching how the installer reads the unit.

## Review 20 findings

| Finding | v11 answer |
| --- | --- |
| Blocker: `await` used a cached lifecycle | Every v3 `await` reads the verified durable lifecycle, merges it forward, then combines it with helper state; unreadable store → `state_unknown` (§5) |
| Minor: ack command without `--dispatch-id` | Literal validated `--dispatch-id <D>` in the instruction (§5 step 8) |
| Minor: recovery after a confirmed ack | Recovery gate reads the durable row; `running` → skip recovery sends (§5 step 8) |

## Review 19 findings

| Finding | v10 answer |
| --- | --- |
| Blocker: snapshot is not evidence of the send | Snapshots are diagnostic only; delivery = brief-ack with the per-launch nonce (§5 step 8) |
| Blocker: worker message naming `D` is not brief receipt | Only a heartbeat echoing the nonce that exists only in the sent brief text; checked against `briefNonceDigest` by the relay and by `await` (§5 step 8) |
| Blocker: `started_unconfirmed` ignored current state | Both success replies re-read launch view and binding first; anything but the same committed launch → stop (§5 step 8) |
| Minor: promises without an operation | "Unconfirmed until a brief-ack"; legacy release without a recorded handle → `manual_teardown` (§§5, 10) |

## Review 18 findings

| Finding | v9 answer |
| --- | --- |
| Blocker: `failed` + `none` reported `dead` | `failed`/`release_pending`/`released` + `none` = `cleanup_unconfirmed` (a confirmed revoke always leaves a file) (§5) |
| Blocker: send permission is not submission | `running`/`ready` only on positive evidence (post-send `looksWorking` snapshot, or a worker message for `D`); otherwise `started_unconfirmed`, lifecycle stays `provisioning` (§5 step 8) |
| Blocker: reused `D` in legacy teardown | Legacy isolated rows: `D` never used for native release or handle discovery; only the row's recorded handle is closed (§10) |
| Minor: `release_pending` grouped with `released` | Own view `release_pending` with `retry_release` (§5) |

## Review 17 findings

| Finding | v8 answer |
| --- | --- |
| Blocker: `none` is not revocation | `provisioning` + `none` (current generation) = `installing`, no write; terminal persistence only from a terminal helper decision or confirmed expiry (§5 launch view) |
| Blocker: commit does not prove delivery | `running` is written only after the gated sends; `provisioning` + `committed` = `possibly_started`, never promoted, no running advice, no automatic resend (§5) |
| Blocker: failed dispatch with a live commit | `failed` is the dispatch outcome; cleanup is read from helper state; `failed` + `committed` = `cleanup_unconfirmed`, which blocks `no_live_worker` and names the selector (§5) |
| Blocker: legacy row upgraded by a reused `D` | `launchId`/`launchGen` can never be filled into an existing row (conflict); native release by `D` skipped when `dispatch/<D>.json` exists; strict teardown evidence for every isolated row (§§5, 10) |
| Blocker: early downgrade exception | Removed; downgrade only after cutover + 24 h + 10 min (§9) |

## Review 16 findings

| Finding | v7 answer |
| --- | --- |
| Blocker: timestamp selects the revoke protocol | No dispatch-id revoke at all; a row without `launchGen` provably never got a v3 capability (`no_v3_capability`); no timestamp (§§4, 10) |
| Blocker: tombstones lost on reboot | Dispatch tombstones removed; pre-install revoke/cancel tombstone is the launch file in `/run` (same lifetime as the generation); dispatch records `fsync` file and directory (§§3, 4) |
| Blocker: retired-key check | Replaced by time: downgrade only after every `v1` token expired, or with the old relay keyless (§9) |
| Blocker: revocation vs lifecycle write | Hydration and pre-advice reconciliation against `launch/<L>`; terminal lifecycle at step 8 → stop (§5) |
| Blocker: zero eligible rows → `active` | `no_live_worker`, no counter, no advice (§5) |
| Blocker: teardown confirmation | Strict evidence for v3 rows; otherwise `release_pending`, `retry_release` (§10) |
| Note: provisional handle in both gates; search-only cap directory descriptor | §10; implementation |

## Review 15 findings

| Finding | v6 answer |
| --- | --- |
| Blocker: missing `gen` is not expiry | Inference only for a pinned `gen`; a generation-less request needs its own receipt, else `unknown` and no teardown (§4) |
| Blocker: provenance across migration | Rows without `launchGen` never send a revoke (v7: `no_v3_capability`); dispatch records kept on downgrade and `fsync`ed (§§4, 9, 10) |
| Blocker: rollback re-enables the `v1` key | v7: downgrade only after the 24 h `v1` lifetime, or with a keyless old relay (§9) |
| Blocker: missing lifecycle transitions | Separate persisted `lifecycle` with forward-only merge incl. `provisioning → released` and `release_pending`; merged durable row confirmed; liveness counts only `running` (§§5, 10) |
| Blocker: cleanup selector can hit the winner | `dispatch_id` offered only when this launch bound it; else the provisional handle entry, untouched by conflict adoption; else "automated retry unavailable" (§5) |
| Major: preamble is two sends | Gate before each send (§5) |
| Minor: `/var/lib/orca-mcp` permissions | 0755 with private `lock/` (§9) |

## Review 14 findings

| Finding | v5 answer |
| --- | --- |
| Blocker: `kill(-1, 0)` counts `EPERM` targets; pid namespace | Probe dropped. Purge safety rests on state (no committed launch under the lock, rotation before deletion); the `/proc` scan is a courtesy refusal, not a proof (§8) |
| Blocker: current-generation lookup can select a different launch | Durable dispatch records in `/var/lib/orca-mcp/dispatch/` bind each `D` once for the host's life with its `(G, L)`; resolver and revoke use them; generation never guessed (§§2, 3, 4, 10) |
| Blocker: downgrade revives revoked tokens | `v3.` prefix and derived key; the old relay rejects them (§§6, 9) |
| Blocker: persisting `G, L` is not comparing them | `launchId`/`launchGen` are identity fields everywhere; exact read-back after bind (§5) |
| Blocker: failed dispatch hydrates as `running` | Durable `provisioning`/`running`/`failed`/`released` with forward-only merge; stop outcome persisted; `terminal_handle` returned; Orca dispatch reported `left_open` (§5) |
| Blocker: reader cannot find `expired` | Receipts not generation-scoped; one reader; generation change ⇒ `generation_expired` (§§3, 4) |
| Major: receipt before recoverable effects | Reconcile finishes effects first, then rebuilds receipts with actual cleanup (§4) |
| Major: recovery send bypasses the gate | Injection gate before every `ensureInjectLanded` send (§5) |
| Partial: index "removed vs stays" | Dispatch records are never removed (§4) |
| Partial: wrapper path trusted | Must be the installed root-owned wrapper (§1.1) |
| Partial: watchdog restart; both fragments | Bridge re-check before re-enable; both fragments stay disabled on failure (§9) |

## Review 13 findings

| Finding | v4 answer |
| --- | --- |
| Blocker: cleanup by requested `D` | Files keyed by `L`; cleanup removes only what the cleaned launch owns (`ownsDispatch`); a conflict loser touches nothing (§§3, 4) |
| Blocker: relay proves "some launch for `D`" | Token claims `gen`, `launchId`; state records `tokenDigest`; relay checks gen, launch, ids and digest; relay disabled without isolation (§6) |
| Blocker: generation read too late; tombstone cannot prove non-execution | `(G, L)` pinned before the terminal and carried everywhere; never re-stamped; generation-scoped trees; `expired` → `possibly_started`/`unknown`, never `not_started` (§§1.1, 3, 5) |
| Major: historical vs current decisions | Every decision recorded in the launch state; reconcile rebuilds missing receipts before newer requests; tombstone retry defined; injection needs receipt **and** current committed, published, owned state (§§4, 5) |
| Major: admission vs effect not atomic | Guarantee defined: no new admission after the revocation point; earlier admissions are `possibly_started` (§1.3) |
| Major: task-only fallback misroutes | Task fallback removed; only a never-rebound dispatch id (§2) |
| Blocker: isolation / durable ownership fall-through | Isolation without isolated placement is refused before effects; durable bind required before mint; stop never touches foreign rows; `launchId`/`launchGen` persisted and hydrated (§§1.1, 5) |
| Major: release retry | Revoke first, before teardown; failure stops the release so a retry repeats it (§10) |
| Blocker: PID scan not proof | Superseded in v5: purge safety rests on state; scan is a courtesy (§8) |
| Blocker: reset splits the lock; interrupted purge | Lock in `/var/lib/orca-mcp/lock`; generation-scoped launch state; crashed purge is safe and re-run (§§0, 3, 8) |
| Blocker: fence misses paths | All bridge processes fenced; drain by `/proc` scan and cmdline match incl. authorized-but-not-exec'd sudo; `/usr/local/bin/orca` installed; fence stays closed after partial install; effective grants verified (§9) |
| Minor: destination check before skip | §7 |

## Review 12 findings

| Finding | Answer |
| --- | --- |
| Request authority | 997 trusted producer; one `install` per `L`; `L` routing only; relay checks the commit (§§1, 4, 6) |
| Command and sudo boundary | §1 |
| Commit and recovery | One authoritative file per launch; publication after commit; reconcile finishes (§§3, 4) |
| Ordering and lost replies | §§4, 5 |
| Request persistence | §§0, 4 |
| Reservation lifetime | Out of scope; purge argument in §8 |
| Credential paths and accounts | §§0, 7, 9 |
| Ownership and public outcome | §§5, 10 |
| Admission fence | §9 |
| Reboot | §9 |

## What stays open

- Workers are not isolated from each other (shared uid).
- The shared credential outlives the last worker until an operator runs `purge`.
- Exec is not synchronized with revocation (§1.3); `possibly_started` reports it.

## Tests

Python `unittest` for `orca_seed.py` with a temp root, injected uids/chown, boot id and process probe (real `flock`, `link`, `rename`): every transition and reconcile row; crash injection between every step of commit and revocation; replay, request-id reuse and receipt rebuild; conflict loser never touching the winner; generation expiry and rotation; purge refusals and order. Bash tests for the wrapper (stubbed `sudo`, temp root) and launcher grammar. Bridge tests: isolation fall-through refusal, agent allowlist and quoting, pre-effect refusals, provisional ownership, durable-bind failure, each stop outcome with a fake helper, relay commit check, revoke-first release. Nothing runs as root, via sudo, or under the real `/run`, `/var/lib` or `/home`.
