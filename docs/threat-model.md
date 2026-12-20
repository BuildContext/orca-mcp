# Threat model

[Report a vulnerability](../SECURITY.md) · [Security warning](../README.md#security-warning) · [Bridge design](./design.md)

Authenticated callers can start agents, create worktrees and interact with terminals under the bridge account. Only give access to clients you trust with that account.

## Trust boundaries

### HTTP (Streamable HTTP, default)

| Boundary | Reality in code |
| --- | --- |
| Network reachability | Server **`listen`s on `127.0.0.1` only**. Exposure is entirely the operator's reverse proxy / Tailscale Funnel / SSH tunnel. Raw internet bind is not offered. |
| Unauthenticated Internet | OAuth discovery + DCR + authorize endpoints are reachable without the master token (they *are* the auth mechanism). Protected MCP routes require auth. |
| Authenticated caller | Bearer master token, issued OAuth access token, path prefix `/t/<master-token>/…`, or a live `Mcp-Session-Id` after `initialize` (`authenticateRequest` in `lib/security-core.mjs`). |
| OAuth client vs master | OAuth access tokens are distinct, revocable (delete `~/.orca-bridge-tokens.json` + restart). Master token is the root secret (env + optional path-token URLs). |
| Multi-coordinator | Per-OAuth-client sender pins and mailbox partitioning (`lib/orch-isolation.mjs`). **Not** full IAM: same master path-token or shared OAuth token ⇒ shared power. `ORCA_BRIDGE_SENDER_SHARED=1` forces one sender pin (single-tenant). |

### stdio (`--stdio`)

| Boundary | Reality in code |
| --- | --- |
| Who can speak protocol | The **parent process** that spawned the bridge (desktop host, IDE, agent runtime). There is no browser OAuth on this path. |
| Auth | `ORCA_BRIDGE_TOKEN` must be present in the **process environment** at startup (≥16 chars) or the process exits before speaking on stdout. The local host is trusted to inject that env (MCP client config). |
| Inheritance | Full parent env, cwd conventions, and the same host user. A malicious or compromised MCP host that can launch the binary already has whatever it put in `env`. |
| stdout | JSON-RPC only; logs go to **stderr** (avoids desktop-host protocol corruption). |

### Retained workers

A retained session can accept new instructions with all the privileges of
the original agent. Only use it with trusted coordinators. The bridge binds the
client, sender, Run, Task, Dispatch, local terminal, workspace, pane, process
incarnation and Orca session. It rechecks the live identity before delivery.
A status read returns selected fields and a bounded worker-supplied progress
note. Treat notes, messages and reports as untrusted text that can contain
sensitive information. Keep secrets out of briefs and progress notes.

There is no atomic compare-and-send across the desktop and CLI. A person
can type, change the session or close the pane between the final check and
delivery. TUI idle is a runtime signal and cannot prove an empty draft.
Coordinate manual handoff explicitly. The bridge does not restore closed
sessions. The raw CLI policy is unchanged except that retained handles
require explicit release by latest dispatch ID. Admin callers and people
with host access can still control the underlying worker.

Signed reservations coordinate processes sharing one ownership store.
A lost response or a crash may leave a request unresolved. Reconcile it in
Orca before starting new work. No automatic retry is made. Request hashes
and receipts persist with ownership data, with no automatic expiry.
Deleting or rolling back state loses replay protection. Run the same bridge
version across processes sharing the store. Older binaries lack these guards.

### What sits outside the bridge

- The Orca binary and its own authz to the user's projects
- The MCP client / model (prompt injection against the *coordinator* is a client-side concern unless it produces a bridge control bypass)
- TLS, reverse-proxy auth, and network policy in front of loopback HTTP

## Assets

| Asset | Why it matters | Where it lives |
| --- | --- | --- |
| **Master token** (`ORCA_BRIDGE_TOKEN`) | Root credential for HTTP path-token + OAuth “password” + stdio startup gate | Process env; sometimes MCP client config files; path URLs if used |
| **Issued OAuth access tokens** | Equivalent to an authenticated HTTP caller until revoked | `~/.orca-bridge-tokens.json` (mode `600`) |
| **Sender pins** | Bind orchestration identity per client | `~/.orca-bridge-sender-pins.json` |
| **Audit log** | Forensics; must not re-emit secrets | `ORCA_BRIDGE_AUDIT_DIR` or `~/.orca-bridge` NDJSON (+ rotation) |
| **Worker transcripts / terminal output** | May contain source, secrets pasted into TUIs, prod data | Orca terminal buffers; tool results (truncated); in-memory dispatch registry for MCP resources |
| **Host filesystem & credentials** | Ultimate blast radius | Anything the bridge OS user can read/write, via agents or CLI |
| **Other users' terminals** | Cross-tab interference / injection | Orca terminal handles; especially dangerous with `terminal send` |

## Threats

### T1 — Token theft

**Vector:** Token in shell history, world-readable env files, screenshots, CI logs, MCP client config synced to a third party, path-token URL in proxy logs.  
**Impact:** Full bridge power as that principal.  
**Mitigations today:** Timing-safe compare (`tokenMatches`: SHA-256 digests + `timingSafeEqual`); OAuth so the master token need not live in remote client settings; token file mode `600`; audit redaction of token-like fields.  
**Not mitigated:** Endpoint compromise, malicious local reader of env, operator pasting path-token URLs into tickets.

### T2 — Authenticated but hostile coordinator

**Vector:** Stolen OAuth token, malicious remote agent, insider.  
**Impact:** Under **default** config: `dispatch` agents, raw `cli`, worktree create/rm, `terminal send` — i.e. intentional product capabilities → host-level impact.  
**Mitigations today:** Opt-in `ORCA_BRIDGE_TOOLSETS` / `--read-only`; default-on exact-form CLI allowlist (`ORCA_BRIDGE_CLI_HARDENING`, off only via `0`/`false`/`off`); always-on forbidden handoff on raw CLI; per-client sender isolation for separate OAuth clients; audit log.  
**Not mitigated:** “Auth means trusted.” There is **no** per-caller authorization beyond possessing a valid token/session. Hostile-but-authenticated is a deploy problem (don't hand tokens to untrusted parties; restrict toolsets).

### T3 — Prompt injection → `cli` argv

**Vector:** Untrusted content in a worker or coordinator context eventually causes `action=cli` with dangerous argv (or tricks a model into calling admin surfaces).  
**Impact:** Depends on toolsets + CLI hardening. Defaults enforce exact command forms; admin forms still require the admin toolset.  
**Mitigations today:** Always-on reject of unsupervised `worktree create --agent/--prompt` handoff (`isForbiddenHandoffArgv`); default-on exact-form allowlist; tool annotations mark `cli`/`dispatch` destructive.
**Not mitigated:** Model obedience. Injection that stays within allowlisted exact forms still runs those forms.

### T4 — Malicious MCP client / confused deputy

**Vector:** User attaches a hostile MCP client config; or a page/tool drives a local client; historical ecosystem failures (see below).  
**Impact:** Whatever the client can invoke after auth — on stdio, launching the host with the token in env is already game over for that user.  
**Mitigations today:** Explicit token requirement; HTTP loopback default; destructive tool annotations; stdio stdout discipline.  
**Not mitigated:** Running the bridge under a highly privileged account; placing the master token in every untrusted client.

### T5 — Log / resource exfiltration

**Vector:** Reader with host FS access or MCP `resources/read` on audit URIs pulls sensitive tool arguments.  
**Impact:** Spec/prompt/token leakage.  
**Mitigations today:** Append-only NDJSON audit with key/argv redaction (`lib/audit.mjs`); sensitive key regex; length-preserving `[REDACTED len=N]` forms.  
**Not mitigated:** Redaction is heuristic (false negatives possible on novel secret shapes). Terminal transcripts and live tool responses may still carry secrets the model or CLI printed.

### T6 — `terminal send` cross-tab risk

**Vector:** Authenticated caller (or inject-recovery path) sends keystrokes to a terminal handle that is not the intended worker — another user's tab, the coordinator tab, a production shell.  
**Impact:** Command injection into an interactive session.  
**Mitigations today:** `terminal send` is an **admin**-tier CLI prefix; release refuses coordinator handles (`releaseRefusesCoordinator`); multi-coord mailbox partitioning; doctrine tells coordinators to use worker handles from dispatch.  
**Not mitigated:** The default toolsets include admin. Even an owned terminal can run sensitive commands under the host account.

### Optional host commands

Enabling `orch` or `memory` lets callers invoke an operator-selected executable. Review the program, its configuration and its working directory before enabling it. The bridge filters environment variables and validates arguments. The program still runs with the bridge account's privileges. Even the `status` tier can invoke `memory sync-run` when enabled.

## Mitigated today (code-backed)

| Control | Default | Module / behavior |
| --- | --- | --- |
| Forbidden unsupervised handoff | **Always on** | `isForbiddenHandoffArgv` / cli-policy deny `forbidden_handoff` |
| CLI execution | Direct argument array to Orca | Optional host tools use their own command lists in `lib/hs-orch.mjs` |
| HTTP bind | **Always** `127.0.0.1` | `server.listen(PORT, '127.0.0.1')` |
| Master token compare | **Always** timing-safe | `tokenMatches` |
| Audit log | **On** (dir configurable) | Redacted append-only NDJSON + MCP resources |
| OAuth + PKCE (HTTP) | Available | Master token stays out of remote client settings when OAuth is used |
| Per-OAuth-client sender isolation | On (unless shared pin) | `lib/orch-isolation.mjs` |
| Dedicated worker uid | **Opt-in** | `ORCA_BRIDGE_WORKER_ISOLATION=1` + `lib/worker-isolation.mjs` + deploy/linux wrappers; FS 0600 bridge-owned secrets |
| Per-worktree ACL | **On isolated dispatch** | Named + default `u:orca-worker:rwx` on that checkout only; parent `workspaces/` is never granted |
| Gitdir pointer protection | **On isolated dispatch** | `.git` must stay a regular `gitdir:` file; sticky 1775 + 0444 pointer so the worker cannot replace it |
| Signed-store freshness | **With signer** | Envelope v2 `{n,ts}`; signer-held monotonic `n`; stale MAC replay rejected |
| Keychain signer on macOS | **Opt-in** | Uses a Keychain HMAC key and per-directory sequence counters. See [signed state](./operations.md#signed-state). |
| stdio cancellation and concurrency | **On** | Bounds active and queued calls, cancels read-only probes and lets started mutations finish. |
| CLI exact-form allowlist | **On** by default. `0`/`false`/`off` = warn-only | `ORCA_BRIDGE_CLI_HARDENING` |
| Capability toolsets | **All enabled** | `ORCA_BRIDGE_TOOLSETS`, `--read-only` |

### State and delivery guarantees

- A Keychain signer commits its sequence counter after writing the signed envelope. Failed commits report `commit-incomplete`. Malformed counters and invalid signatures prevent writes. Concurrent writers merge changed rows under a file lock and preserve existing ownership on conflict.
- A consuming `await` or `check` finishes once started. The bridge can replay a cancelled delivery on the next identical call, including after a failed stdio write. Mail is keyed by client, sender, run and message types. The store has expiry and size limits and falls back to memory when the directory is unsafe.
- A cancelled `health` or non-consuming peek can stop its Orca process. Started mutations continue. Check the result before retrying a dispatch.

## Limits

- **No OS sandbox** (no container, seccomp, or FS jail imposed by the bridge)
- **Shared worker account.** [Linux isolation](./runbooks/nas-255-worker-uid.md) separates workers from the bridge. Workers share one UID and can read each other's capability files and any accessible checkout. Review file contents before committing named paths.
- **Keychain signer vs. same-uid processes** — `ORCA_BRIDGE_STORE_SIGNER=keychain` is not a separate-uid boundary. Any process running as the same macOS user can read the Keychain item with `security find-generic-password` (or rewrite the seq file) and forge or roll back pin/ownership stores. It only stops blind edits/rollback by tools that do not know about the item. Workers that run as the desktop user are therefore trusted at the store layer; use the socket signer under a dedicated uid where that matters. `--init-keychain` passes the new key on `security`'s argv for that one short process (visible to same-uid `ps`).
- **Socket signer seq ordering** — the socket (daemon) signer advances its counter before the store file is written, and its seq ids are not scoped by directory (kept for compatibility with existing daemon state). A crash between the two can leave a store one step behind the daemon, which then reads as stale and is left untouched until it is re-signed.
- **Shared worker credentials outlive the last worker** — with worker isolation, a `release` that closes the worker's tab only requests removal of that dispatch's capability file, and a token the worker already read stays valid until it expires. A released dispatch leaves a tombstone in `/run/orca-mcp/worker-caps/released/`, so a staged leftover of it is never installed again (tombstones are cleared on reboot, like the capabilities). The removal follows the close attempt: if the close fails, release returns `ok: false` and records `release_failed` while the tab may still be open, so the caller should retry the close. The shared provider credential seeded for the worker uid stays until an operator runs the seed helper's `purge` with no workers running. A release cannot prove that all other workers are done.
- **Raw `cli orchestration check` is not stashed** — only the `await` and `check` ops keep mail. A raw `action=cli` `orchestration check` that consumes mail runs to completion after a cancel, but its result is dropped and the mail is not redelivered. Use the `check` op when a cancel is possible.
- **HTTP has no write receipt** — over HTTP a batch is kept only when the request was cancelled; a response lost in transit after that is not redelivered.
- **Locks on platforms without a boot id** (Windows) — a lock is reclaimed by pid only, so a pid reused after a reboot can keep a stale lock until it is removed by hand.
- **Redelivery stash is same-uid data** — `mailbox-redelivery.json` holds worker messages at rest (0600). A same-uid process can read or edit it.
- **Signer-uid compromise** — a principal who also holds the store-signer uid can reset the monotonic `n` counter. That is the trust root; it is not a worker escape.
- **Permissive toolset defaults** — admin toolset on; CLI exact-form hardening on
- **No per-caller authorization** beyond “has a valid token/session”
- **No guarantee** that agent-driven file writes, network calls, or git pushes are blocked
- **No multi-tenant hard isolation** on shared master path-token or `ORCA_BRIDGE_SENDER_SHARED=1`
- **No formal verification** that redaction catches every secret shape

## Recommended posture by deploy

| Deploy | Posture |
| --- | --- |
| Single operator, local stdio, trusted desktop host | Defaults acceptable; still use a long random `ORCA_BRIDGE_TOKEN`; don't reuse production tokens in throwaway configs |
| Remote HTTP, trusted coordinators only | Funnel/proxy to loopback; OAuth; `ORCA_BRIDGE_TOOLSETS=status,dispatch`; `ORCA_BRIDGE_CLI_HARDENING=1`; separate OAuth client per coordinator |
| Shared host / semi-trusted callers | Above + consider `--read-only` observers on a second process; never share master path-token URLs; monitor audit log; run as a dedicated low-privilege OS user if operationally possible |
| Untrusted callers | **Do not deploy.** This is the wrong tool. |

## Related code map

| Path | Role |
| --- | --- |
| `lib/security-core.mjs` | Handoff gate, `tokenMatches`, `authenticateRequest`, argv builders |
| `lib/cli-policy.mjs` | Default allowlist and ownership checks |
| `lib/toolsets.mjs` | status / dispatch / admin tiers |
| `lib/audit.mjs` | Redaction + append-only log + annotations |
| `lib/orch-isolation.mjs` | Multi-coordinator pins, mailbox partition, release guard |
| `server.mjs` | Transports, `execFile`, listen address, wiring |

## Document maintenance

When changing auth, toolsets, CLI policy, audit redaction, or bind/spawn behavior, update this file in the **same PR** and add/adjust tests under `lib/*.test.mjs`. Security claims in README / SECURITY.md must remain true of the code — if the code is weaker, fix the claim, not the other way around.
