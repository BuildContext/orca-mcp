<div align="center">

# orca-mcp

**Drive [Orca](https://github.com/stablyai/orca) from any MCP client.**<br>
Dispatch coding agents into worktrees, wait for their results and release them. Works from Claude Desktop, Claude Code, Cursor, VS Code or a remote coordinator.

[![CI](https://github.com/BuildContext/orca-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/BuildContext/orca-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/orca-mcp)](https://www.npmjs.com/package/orca-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[Quick start](#quick-start) · [Install](#install) · [Tools](#tools) · [Configuration](#configuration) · [Security](#security-warning) · [Deploy](#deploy) · [Development](#development)

</div>

---

## What it is

Orca is driven by its CLI. `orca-mcp` is a small Node.js bridge with no runtime dependencies. It runs **next to Orca** on the same host and exposes Orca to MCP clients:

- **Two transports, one tool surface.** It speaks **stdio** (newline-delimited JSON-RPC, for local desktop hosts) and **Streamable HTTP** (for remote coordinators, with OAuth 2.0 + PKCE). The protocol target is MCP **2025-11-25**.
- **One tool, `orca`.** It covers a supervised **dispatch → await → release** workflow for multi-agent orchestration, plus guarded access to the Orca CLI.
- **It only runs the Orca binary.** It starts nothing else, uses `execFile` and never a shell.
- **Optional Hindsight proxy.** In HTTP mode, `/hindsight/*` is forwarded to a local Hindsight MCP (`HINDSIGHT_URL`).

```text
  Claude Desktop / Claude Code / Cursor / VS Code
        │  stdio (orca-mcp --stdio)
        ▼
  orca-mcp ──execFile──► orca CLI ──► Orca runtime
        ▲
        │  Streamable HTTP on 127.0.0.1:8787
  Remote MCP client ──HTTPS──► Tailscale Funnel / reverse proxy
```

### Why

MCP clients can't control Orca on their own. Shelling out to the CLI only works when the agent already has a shell on the Orca host. Local desktop hosts need a stdio subprocess they can start. Remote coordinators (cloud agents, another laptop) need a network endpoint with auth. `orca-mcp` covers both.

> This is a community stopgap for [stablyai/orca#13079](https://github.com/stablyai/orca/issues/13079) ("Expose Orca as an MCP server for session and workspace control"). If Orca ships a first-party `orca mcp`, this bridge stays useful as a remote, multi-tenant edge with OAuth. See [Relation to upstream Orca](#relation-to-upstream-orca).

**Tested on**

| Host | Orca surface | Notes |
| --- | --- | --- |
| macOS | GUI app + CLI | Worktrees, LaunchAgent install, Keychain store signer |
| Linux | CLI only (`orca-ide` / headless) | systemd unit; orchestration sender pinned automatically; optional worker isolation |

---

## Security warning

**This server is not a sandbox and not a security boundary.**

`orca-mcp` runs **with your OS user's privileges**. Anyone who can authenticate to it can:

- start coding agents and supervised workers on your machine;
- drive Orca terminals (including raw `terminal send` under the default config);
- reach the host filesystem and network indirectly, through those agents and the Orca CLI.

The always-on guardrails are narrow:
- HTTP binds to `127.0.0.1` only.
- The bridge runs only the Orca binary.
- Unsupervised `worktree create --agent --prompt` is rejected.
- Token comparison is timing-safe.
- The audit log redacts common secrets.

None of that makes it safe for untrusted users. **Don't expose this bridge to callers you don't trust.** On shared hosts, restrict toolsets (`ORCA_BRIDGE_TOOLSETS=status,dispatch`; see [Tools](#tools)).

Summary of the security model: [Security model](#security-model). Full threat model: [`docs/threat-model.md`](./docs/threat-model.md). Reporting vulnerabilities: [`SECURITY.md`](./SECURITY.md).

---

## Quick start

You need Node.js **≥ 18** and a working Orca CLI (`orca`, or `orca-ide` on headless Linux) on the same machine.

```bash
git clone https://github.com/BuildContext/orca-mcp.git
cd orca-mcp                     # no npm install needed: zero runtime dependencies
export ORCA_BRIDGE_TOKEN="$(openssl rand -hex 32)"

# stdio smoke test: two JSON-RPC lines on stdout, logs on stderr
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node server.mjs --stdio
```

From there, add it to your MCP host ([Install](#install)) and call the `orca` tool with `{"action":"health"}`.

The published package is also available: `npx -y orca-mcp@0.3.6 --stdio`. Pin the version.

> **Checkout only for now.** `--doctor`, `--init-keychain`, the Keychain store signer (`ORCA_BRIDGE_STORE_SIGNER=keychain`) and the stdio hardening (progress, cancellation, concurrency limits) are **not** in the published `orca-mcp@0.3.6`. Use a checkout of `main` until the next release ships them.

---

## Install

### Claude Desktop (stdio)

Claude Desktop starts the bridge as a subprocess. Edit its config and restart the app:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Claude Desktop starts servers with launchd's minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) and restarts them on every launch. On macOS, use **absolute paths** and the **Keychain store signer**, so sender pins and dispatch ownership survive restarts:

```bash
# once, in Terminal: creates the HMAC key in the login Keychain (never printed)
node /absolute/path/to/orca-mcp/server.mjs --init-keychain
```

```json
{
  "mcpServers": {
    "orca": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/absolute/path/to/orca-mcp/server.mjs", "--stdio"],
      "env": {
        "ORCA_BRIDGE_TOKEN": "<openssl rand -hex 32>",
        "ORCA_CLI_COMMAND": "/absolute/path/to/orca",
        "ORCA_BRIDGE_STORE_SIGNER": "keychain",
        "ORCA_BRIDGE_TOOLSETS": "status,dispatch",
        "ORCA_BRIDGE_AWAIT_MAX_MS": "25000",
        "ORCA_BRIDGE_MAX_OUTPUT_CHARS": "12000"
      }
    }
  }
}
```

`which node` and `which orca` give the two paths. If `ORCA_CLI_COMMAND` is unset, the bridge searches `PATH`, then `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and the Orca app bundle.

Run a preflight with **the same** environment the app will use (exit 0 means ready):

```bash
env -i HOME="$HOME" PATH=/usr/bin:/bin \
  ORCA_BRIDGE_TOKEN=… ORCA_CLI_COMMAND=/absolute/path/to/orca ORCA_BRIDGE_STORE_SIGNER=keychain \
  /opt/homebrew/bin/node /absolute/path/to/orca-mcp/server.mjs --doctor
```

On Windows, use the generic config below with absolute paths; the Keychain signer is macOS-only.

<details>
<summary><b>Cloud chats through the desktop app</b></summary>

When a claude.ai conversation is linked to the computer through the Claude desktop app, local stdio servers from this config are relayed to that conversation, so a cloud Claude can act as the coordinator. Keep each call short:

- `ORCA_BRIDGE_AWAIT_MAX_MS` caps every `await`/`check` window.
- If the host passes a `progressToken`, `notifications/progress` is sent every `ORCA_BRIDGE_PROGRESS_MS` (default 10 s).
- `ping` and `notifications/cancelled` are handled immediately, even while a long `dispatch` runs.
- Cancelling `health` or a non-consuming peek kills its orca child.
- A consuming `await` or `check` that has started finishes. Mail it took after a cancel, or whose response could not be written, comes back on the next identical call with `redelivered: true`. A raw `cli orchestration check` isn't redelivered, so use the `check` action.
- Mutations (`dispatch`, `release`, orchestration `cli`) aren't killed mid-flight: they finish and their result is dropped.

Concurrency is bounded by `ORCA_BRIDGE_STDIO_MAX_ACTIVE` (default 8) and `ORCA_BRIDGE_STDIO_MAX_QUEUED` (default 64); `ping` and cancellation are outside the limit.

</details>

### Other stdio hosts

Generic config (checkout):

```json
{
  "mcpServers": {
    "orca": {
      "command": "node",
      "args": ["/absolute/path/to/orca-mcp/server.mjs", "--stdio"],
      "env": {
        "ORCA_BRIDGE_TOKEN": "<openssl rand -hex 32>",
        "ORCA_CLI_COMMAND": "orca"
      }
    }
  }
}
```

To use the published package, replace `command`/`args` with `"npx"` and `["-y", "orca-mcp@0.3.6", "--stdio"]`.

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add orca --env ORCA_BRIDGE_TOKEN=… -- node /absolute/path/to/orca-mcp/server.mjs --stdio
# published package:
claude mcp add orca --env ORCA_BRIDGE_TOKEN=… -- npx -y orca-mcp@0.3.6 --stdio
```

</details>

<details>
<summary><b>Cursor</b></summary>

**Cursor Settings → MCP → Add new MCP Server**, command type:

- Command: `node`
- Args: `/absolute/path/to/orca-mcp/server.mjs --stdio`
- Env: `ORCA_BRIDGE_TOKEN`, optionally `ORCA_CLI_COMMAND`

Or merge the generic config into Cursor's MCP JSON.

</details>

<details>
<summary><b>VS Code</b></summary>

```bash
code --add-mcp '{"name":"orca","command":"node","args":["/absolute/path/to/orca-mcp/server.mjs","--stdio"],"env":{"ORCA_BRIDGE_TOKEN":"<token>"}}'
```

Or add the same server object to your VS Code MCP config (`.vscode/mcp.json` or user settings); check the current VS Code MCP docs for the exact key.

</details>

<details>
<summary><b>Windsurf</b></summary>

Cascade → MCP servers → add a stdio server with the generic config's `command` / `args` / `env`.

</details>

**stdout is protocol-only.** In `--stdio` mode all logs go to stderr. Don't wrap the process with anything that prints banners on stdout.

### Container (GHCR)

The image runs as non-root UID 1001, contains no secrets, and the same entrypoint supports HTTP and stdio.

```bash
docker pull ghcr.io/buildcontext/orca-mcp:0.3.6

# stdio (the MCP host starts the container)
docker run --rm -i -e ORCA_BRIDGE_TOKEN -e ORCA_CLI_COMMAND=orca \
  ghcr.io/buildcontext/orca-mcp:0.3.6 --stdio

# HTTP on loopback (publish it yourself via Funnel / reverse proxy)
docker run --rm -e ORCA_BRIDGE_TOKEN \
  -e ORCA_BRIDGE_PUBLIC_ORIGIN=https://your-host.example.ts.net \
  -p 127.0.0.1:8787:8787 ghcr.io/buildcontext/orca-mcp:0.3.6
```

Each GitHub Release lists the image digest; prefer pinning by digest in production. MCP Registry metadata is in [`server.json`](./server.json) (`io.github.buildcontext/orca-mcp`).

### Remote / web (Streamable HTTP)

```bash
export ORCA_BRIDGE_TOKEN="$(openssl rand -hex 32)"                    # save it somewhere safe
export ORCA_BRIDGE_PUBLIC_ORIGIN="https://your-host.example.ts.net"   # needed for OAuth URLs
node server.mjs --port 8787          # or: npx -y orca-mcp@0.3.6 --port 8787
```

The server binds **127.0.0.1 only**. Publish it yourself and terminate TLS there, for example:

```bash
tailscale funnel --bg 8787
```

Register it in the MCP client in one of two ways:

- **OAuth (recommended): the URL only, no token in client settings.**
  ```text
  https://your-host.example.ts.net/mcp
  ```
  The client discovers OAuth metadata, registers itself (Dynamic Client Registration) and opens a browser, where you enter the master token once. Issued access tokens are stored in `~/.orca-bridge-tokens.json`. The `https://hyperagent.com/` redirect prefix is allowed by default. For other clients, set `ORCA_BRIDGE_REDIRECT_ALLOW="https://your-client.example/,…"`.
- **Path token (debug / curl).**
  ```text
  https://your-host.example.ts.net/t/<ORCA_BRIDGE_TOKEN>/mcp
  ```

Smoke test:

```bash
curl -sS -X POST "https://your-host.example.ts.net/t/$ORCA_BRIDGE_TOKEN/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"orca","arguments":{"action":"health"}}}'
# expect statusProbe.ok: true and a bridge.version
```

Use a separate OAuth client per coordinator: each one gets its own sender pin, so several coordinators can share one bridge without fencing each other.

---

## Tools

The bridge exposes a single MCP tool, `orca`, selected by `action`:

| Action | Tier | What it does |
| --- | --- | --- |
| `health` | `status` | Orca reachability, bridge version, active toolsets (`verbose:true` for the full dump) |
| `guide` | `status` | Coordinator discipline (same as [`COORDINATOR.md`](./COORDINATOR.md)) |
| `check` | `status` | Lower-level orchestration inbox read |
| `dispatch` | `dispatch` | Create or reuse a worktree, start a worker agent, attach the `worker_done` contract |
| `await` | `dispatch` | Long-poll the inbox (≤ 45 s); an empty result or timeout means call again, not failure |
| `release` | `dispatch` | Settle a worker (refuses coordinator handles and mismatched dispatch/handle pairs) |
| `cli` | per argv | Guarded Orca CLI: read-only forms are `status`, `orchestration reply` and owned `terminal close` are `dispatch`, everything else is `admin` |
| `orch` | `dispatch` | Opt-in: orchestrator commands of a host-side toolkit (`ORCA_BRIDGE_ORCH_CMD`), see [Remote orchestrator actions](#remote-orchestrator-actions-opt-in) |
| `memory` (alias `hs`) | `status` | Opt-in: memory commands of a host-side toolkit (`ORCA_BRIDGE_MEMORY_CMD`) |

### Capability toolsets

All three tiers are **on by default**, so trusted coordinators need no config. Restrict them on any bridge reachable by more than one trusted coordinator:

```bash
export ORCA_BRIDGE_TOOLSETS=status,dispatch   # supervised coordinators: no admin-tier cli forms
node server.mjs --port 8787 --read-only       # observer: same as ORCA_BRIDGE_TOOLSETS=status
```

Settings are applied in this order: `--read-only` → `ORCA_BRIDGE_TOOLSETS` → default (all tiers). `ORCA_BRIDGE_CLI_ADMIN=1` adds `admin` unless `--read-only` is set. Separately, `action=cli` only accepts the exact argv forms on an allowlist (`ORCA_BRIDGE_CLI_HARDENING`, on by default); the `admin` tier unlocks the admin forms. A disabled tier returns a structured `toolset_denied` error that names the tier and how to enable it. The mapping is in [`lib/toolsets.mjs`](./lib/toolsets.mjs).

### Remote orchestrator actions (opt-in)

A coordinator that is not an Orca session (for example a cloud agent connected to this bridge) can drive an orchestration toolkit that lives on the bridge host. The bridge runs two executables you configure, with a fixed command set and a validated parameter grammar; it never turns these calls into `orca` argv.

| Action | Command (env) | Commands exposed |
| --- | --- | --- |
| `orch` | `ORCA_BRIDGE_ORCH_CMD` | `preflight`, `plan-section`, `run-init`, `start`, `log`, `ask`, `pr-loop` |
| `memory` (alias `hs`) | `ORCA_BRIDGE_MEMORY_CMD` | `brief`, `recall`, `sync-run` |

Call shape: `{action:"orch", command:"start", params:{role:"worker", brief:"…", repo:"name:<repo>"}}`; clients with an old cached schema can send `args:["<command>", "<params JSON>"]`. The `params` grammar is in the tool schema; unknown keys are rejected, no value may start with `-`, free text is passed after `--` or through a `0600` file under `ORCA_BRIDGE_AUDIT_DIR/hs-orch/` that is removed after the call. Commands reserved for the owner or coordinator (`launch`, `handoff`, `owner-run`, `note`, `digest`, `apply`, `audit`, `eval`) are refused. Errors use the codes `hs_orch_disabled` and `hs_orch_bad_input`; `health.hsOrch` shows what is enabled.

The child process gets the bridge environment without `ORCA_BRIDGE_*` settings and secret-looking names (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`, …), plus:

| Variable | Value |
| --- | --- |
| `ORCH_FROM`, `ORCH_REPLY_TO` | Bridge sender tab (`term_…`) for `start`, `ask`, `pr-loop`, so `worker_done` and replies land in the bridge mailbox |
| `ORCA_ORCH_DIR` | `ORCA_BRIDGE_ORCH_DIR`, when set |
| `ORCA_ORCH_RUNS_DIR` | `ORCA_BRIDGE_ORCH_RUNS_DIR`, when set |
| `ORCA_ORCH_COORDINATOR` | `ORCA_BRIDGE_ORCH_COORDINATOR`, when set |
| `ORCA_NODE` | The bridge's node binary (useful for a wrapper that starts a node script) |

Anything else the toolkit needs (its install path, secrets, endpoints) belongs in the configured command, typically a short wrapper script outside this repo. The commands run without a shell, with `ORCA_BRIDGE_ORCH_DIR` (or the bridge state dir) as the working directory. `orch start` is bound to the caller like `dispatch`, so `await`/`release` work on it. `pr-loop` always runs detached and is refused until `ORCA_BRIDGE_ORCH_GH_OWNERS` lists the GitHub owners it may target.


<!-- BEGIN GENERATED: coordinator-discipline -->
## Supervised orchestration (for coordinators)

> **Generated** from `lib/coordinator-doctrine.mjs`. Edit the doctrine module, then run `npm run docs:build`.

Raw `worktree create --agent --prompt` is **rejected** (`forbidden_handoff`). Use the action API:

```text
dispatch → await(≤45s)×N [honor liveness] → worker_done → release(dispatchId, terminalHandle) → read-only
```

Runtime/version gates run **lazily** inside `dispatch` / `await` / `release` (self-diagnosing errors). `health` is optional compact diagnostics (`verbose:true` for the full dump).

| `await` summary.status | Meaning |
| --- | --- |
| empty / timeout (active\|idle) | Re-call `await` — normal early; watch `liveness` |
| empty + liveness=stalled | Stop-condition: peek → ping → release + report |
| question | Reply via `cli` → `orchestration reply`, then await + ack |
| escalation | Reply via `cli` → `orchestration reply` (dual-routes onto `dispatch:<id>`), then await + ack; prefer `ask` for back-and-forth |
| worker_done | `release` with `dispatchId` + worker `terminalHandle` |
| fake_worker_done | Template `worker_done` rejected — diagnose, do not release as success |
| rejected_worker_done | Runtime rejected `worker_done` — not success; original body remains recoverable |

Full discipline: tool description, `action=guide`, and [`COORDINATOR.md`](./COORDINATOR.md).

Example wave:

```jsonc
// 1. start work
{ "action": "dispatch", "spec": "…", "repo": "path:/path/to/repo", "agent": "omp" }

// 2. poll until worker_done (repeat; honor liveness on empty)
{ "action": "await", "runId": "<from dispatch>", "waitMs": 45000 }

// 3. cleanup
{ "action": "release", "dispatchId": "<…>", "terminalHandle": "<worker handle from dispatch>" }
```
<!-- END GENERATED: coordinator-discipline -->

<details>
<summary><b>Terminal send: submitting with <code>--enter</code></b></summary>

The signature is `terminal send [--terminal <handle>] [--text <text>] [--enter] [--interrupt] [--json]`. `--enter` appends Enter after the text. No Orca command has a `--submit` flag: passing it fails as `invalid_argument` from the CLI, and the bridge reports `cli_policy_denied` or an unclassified error. How to submit depends on the target:

- **Shell:** one `terminal send --terminal <owned> --text '…' --enter --json` submits.
- **TUI compose box** (Grok draft buffer): that send, then an empty `terminal send --terminal <owned> --text '' --enter --json`. Verified live on 2026-08-15: a single `--text … --enter` left the brief in the box, and only the extra empty `--enter` submitted it. The extra send is harmless on a shell.
- **Compose box already filled by `dispatch --inject`:** `terminal send --terminal <owned> --enter --json`.
- **Stuck TUI worker:** `terminal send --terminal <owned> --interrupt --json`.

Ownership is enforced: a foreign handle fails with `handle_not_owned`.

</details>

---

## Configuration

`ORCA_BRIDGE_TOKEN` is the only required setting. The rest are optional.

| Variable | Transport | Purpose |
| --- | --- | --- |
| `ORCA_BRIDGE_TOKEN` | both | **Required.** Master token, ≥ 16 chars. Authenticates stdio through the environment; in HTTP it is the path token and the OAuth "password" |
| `ORCA_CLI_COMMAND` | both | Orca binary (Linux headless is often `orca-ide`) |
| `ORCA_BRIDGE_DEFAULT_REPO` | both | Default `--repo` for `dispatch` (`path:…` / `name:…`); also where the coordinator tab is created |
| `ORCA_BRIDGE_DEFAULT_AGENT` | both | Default agent for `dispatch` (default `omp`) |
| `ORCA_BRIDGE_TOOLSETS` | both | Enabled tiers: `status`, `dispatch`, `admin` (default: all three) |
| `ORCA_BRIDGE_CLI_HARDENING` | both | Exact-form allowlist on `action=cli`, on by default; `0`/`false`/`off` = warn only |
| `ORCA_BRIDGE_CLI_ADMIN` | both | `1` adds `admin` to the enabled toolsets (ignored with `--read-only`) |
| `ORCA_BRIDGE_SENDER_TERMINAL` / `ORCA_BRIDGE_FROM` | both | Pin a live terminal as the orchestration sender |
| `ORCA_BRIDGE_SENDER_TITLE` | both | Title for auto-created coordinator tabs |
| `ORCA_BRIDGE_SENDER_SHARED` | both | `1` puts every client on the env pin (turns off multi-coordinator isolation) |
| `ORCA_BRIDGE_AWAIT_MAX_MS` | both | Cap for `await`/`check` windows; can only shorten the built-in 45 s (min 1 s) |
| `ORCA_BRIDGE_MAX_OUTPUT_CHARS` | both | Tail of CLI output kept in results (2000–30000, default 30000) |
| `ORCA_BRIDGE_DEBUG` | both | `0` mutes the access log (stderr in stdio, stdout in HTTP) |
| `ORCA_BRIDGE_AUDIT_DIR` | both | Audit log directory (default `~/.orca-bridge/`) |
| `ORCA_BRIDGE_STORE_SIGNER` | both | `keychain` (macOS) signs pin/ownership stores with an HMAC key in the Keychain; run `--init-keychain` once. A socket signer (`ORCA_BRIDGE_STORE_SIGNER_SOCKET`) wins if both are set |
| `ORCA_BRIDGE_KEYCHAIN_PATH` / `_SERVICE` / `_ACCOUNT` | both | Keychain file and item (defaults: login Keychain, `orca-mcp-store-signer`, current user) |
| `ORCA_BRIDGE_STORE_SIGNER_SEQ` | both | Seq-counter file for the Keychain signer (default `~/Library/Application Support/orca-mcp/store-seq.json`) |
| `ORCA_BRIDGE_PROGRESS_MS` | stdio | `notifications/progress` interval (default `10000`, `0` = off, clamped to 1 s – 1 h) |
| `ORCA_BRIDGE_STDIO_MAX_ACTIVE` | stdio | Max tool calls running at once (default `8`, 1–64) |
| `ORCA_BRIDGE_STDIO_MAX_QUEUED` | stdio | Max tool calls waiting; more are rejected as busy (default `64`, 0–1024) |
| `ORCA_BRIDGE_PUBLIC_ORIGIN` | HTTP | Public origin for OAuth URLs (Funnel / proxy host) |
| `ORCA_BRIDGE_REDIRECT_ALLOW` | HTTP | Comma-separated allowed `redirect_uri` prefixes |
| `PORT` | HTTP | Listen port (default `8787`; `--port` wins) |
| `HINDSIGHT_URL` | HTTP | Hindsight proxy target (default `http://127.0.0.1:8888`) |
| `ORCA_BRIDGE_ORCH_CMD` | both | Absolute path of the host command for `action=orch`; unset = off |
| `ORCA_BRIDGE_MEMORY_CMD` | both | Absolute path of the host command for `action=memory` (alias `hs`); unset = off |
| `ORCA_BRIDGE_ORCH_DIR` | both | Orchestration config tree: working dir of the commands; a detached, clean tree is moved to `origin/main` before `orch preflight` |
| `ORCA_BRIDGE_ORCH_RUNS_DIR` | both | Directory of run files: `run` names resolve here for `orch ask` and `memory sync-run` (unset = bare name) |
| `ORCA_BRIDGE_ORCH_COORDINATOR` | both | `orca_session_id:<id>` passed to the commands as `ORCA_ORCH_COORDINATOR` |
| `ORCA_BRIDGE_ORCH_GH_OWNERS` | both | Comma-separated GitHub owners `orch pr-loop` may target; unset = `pr-loop` refused |

Worker isolation on Linux (`ORCA_BRIDGE_WORKER_*`) is opt-in and set up by the installer; see the [worker uid runbook](./docs/runbooks/nas-255-worker-uid.md).

**Command-line flags**

| Flag | Purpose |
| --- | --- |
| `--stdio` | Use the stdio transport instead of Streamable HTTP |
| `--port <n>` | HTTP listen port |
| `--read-only` | Same as `ORCA_BRIDGE_TOOLSETS=status` (wins over the env var) |
| `--version`, `-V` | Print the bridge version |
| `--doctor` | Preflight (node, token, orca binary + `orca status`, store signer); JSON on stdout, exit 0 when ready |
| `--init-keychain [--force]` | macOS: create (or replace) the Keychain HMAC key; never prints it |

**State files** are kept in the `HOME` of the account the bridge runs as. They must be owned by that account and use mode `600` (`700` for the directory):

- `~/.orca-bridge-tokens.json`: issued OAuth access tokens
- `~/.orca-bridge-sender-pins.json`: durable per-client sender pins
- `~/.orca-bridge/`: audit log and mailbox redelivery stash

The bridge writes these files without changing their owner, and at boot logs a `WARN:` for any state file it can't read or write, or that belongs to another account.

---

## Security model

Read the [Security warning](#security-warning) first. In short:

- **Auth.** stdio is authenticated by `ORCA_BRIDGE_TOKEN` in the host's environment. HTTP accepts OAuth 2.0 + PKCE access tokens or the path token. Tokens are compared in constant time. To revoke issued tokens, delete `~/.orca-bridge-tokens.json` and restart. To rotate the master token, set a new `ORCA_BRIDGE_TOKEN`, restart and re-pair clients.
- **Network.** HTTP listens on `127.0.0.1` only. Never open the port to the internet directly; terminate TLS at a Funnel or reverse proxy.
- **Process.** The bridge runs only the Orca binary, never a shell.
- **Surface.** All toolsets are on by default. Restrict them with `ORCA_BRIDGE_TOOLSETS` / `--read-only`. `cli` accepts only allowlisted argv forms.
- **Multi-coordinator.** Each OAuth client gets its own sender pin and mailbox partition. `release` refuses coordinator handles and dispatch/handle pairs it can't prove belong together.
- **Signed state (opt-in).** Pin and ownership stores can be HMAC-signed (Keychain on macOS, signer socket on Linux). This only defends against tampering by another uid; see the threat model.
- **Worker credentials (Linux worker isolation).** When a `release` ends by closing the worker's tab, it requests removal of that dispatch's capability file. A token the worker already read stays valid until it expires. Shared worker credentials are not removed on release; an operator removes them with the seed helper's `purge`, with no workers running. Leftovers from earlier failed installs may also need operator cleanup. If the tab close fails, release returns `ok: false` and records `release_failed`, so retry closing the tab.
- **Audit.** Tool calls are appended to a redacted NDJSON log under `ORCA_BRIDGE_AUDIT_DIR` or `~/.orca-bridge/`. It is for forensics, not access control.

Full trust boundaries, threats and non-goals: [`docs/threat-model.md`](./docs/threat-model.md). Report vulnerabilities privately: [`SECURITY.md`](./SECURITY.md).

## Known issues

Open issues are tracked in the [CHANGELOG](./CHANGELOG.md), under **Unreleased → Known issues**. The [threat model](./docs/threat-model.md) lists what is deliberately not mitigated.

---

## Deploy

### macOS (GUI Orca, HTTP mode)

```bash
export ORCA_BRIDGE_TOKEN=…                       # or --seed-env-from-pid
export ORCA_BRIDGE_PUBLIC_ORIGIN=https://your-host.ts.net
export ORCA_BRIDGE_DURABLE_CHECKOUT="$(pwd)"     # where server.mjs lives
export ORCA_BRIDGE_NODE_BIN="$(command -v node)"
./deploy/macos/install-mac.sh
```

This installs a user LaunchAgent (`com.orca-mcp.bridge`), with the runtime dir `~/.orca-bridge/` and secrets in `~/.orca-bridge/env` (mode 600). It does **not** kill a process already holding `:8787`; cutover is a separate step.

### Linux (CLI-only / headless)

**The one rule:** root may install the *code*, but the **service account owns the *state***. The bridge keeps its OAuth tokens, sender pins and audit log in the `HOME` of the account the unit runs as. Anything that writes those files as root (`sudo node server.mjs`, a root-run upgrade or migration script) replaces them with `root:0600` files, and the service account loses access to its own state. Nothing crashes: the bridge still answers, but tokens issued afterwards live in memory only, and the next restart sends every MCP client back through OAuth. See [Troubleshooting: tokens do not survive restart](#troubleshooting-tokens-do-not-survive-restart).

Below, `orca` is the dedicated service account; substitute your own.

<details>
<summary><b>Step-by-step systemd setup, upgrades and troubleshooting</b></summary>

#### 1. Service account

```bash
# Skip if the account already exists.
sudo useradd --system --create-home --shell /usr/sbin/nologin orca
```

#### 2. Install the code

Pick one. Both are fine; they differ only in *who owns the files on disk*.

**A. Checkout owned by the service account** (no registry, no root in the install step):

```bash
sudo install -d -o orca -g orca /opt/orca-mcp
sudo -u orca git clone https://github.com/BuildContext/orca-mcp.git /opt/orca-mcp
# zero runtime dependencies — nothing to npm install
```

The shipped signer unit (`deploy/linux/orca-bridge-store-signer.service`) has
`WorkingDirectory=/opt/orca-mcp` and `ProtectHome=true`. **Install root must
stay outside `/home`** — a checkout under `/home/...` fails with
`status=200/CHDIR`. Do not weaken `ProtectHome` to work around that.

`ExecStart=/usr/bin/node /opt/orca-mcp/server.mjs --port 8787`

**B. Global npm install** (root-owned binary, shared across accounts):

```bash
sudo npm i -g orca-mcp@0.3.6     # → /usr/lib/node_modules/orca-mcp, root:root
sudo -u orca orca-mcp --version  # prove the service account can execute it
```

`ExecStart=/usr/bin/orca-mcp --port 8787`

Root owning the *binary* is correct here — it is read-only, executable by everyone,
and no state lives next to it. What must **never** happen is running the bridge itself
(or a migration touching `~/.orca-bridge-*`) as root. `npm i -g` under `sudo` does not
create bridge state, so it is safe; `sudo orca-mcp --port 8787` is not.

> Do **not** `sudo npm i -g` into the *service account's* npm prefix, and do not run
> `npm i -g` as `orca` into a root-owned prefix. Either mixes owners inside one tree.

#### 3. Unit file

Copy `deploy/linux/orca-bridge.service` → `/etc/systemd/system/`, then edit:

| field | value |
|-------|-------|
| `User` / `Group` | the service account (`orca`) |
| `Environment=HOME=` | **that account's home** (`/home/orca`) — this is where state lands |
| `WorkingDirectory` | any directory the account can read |
| `EnvironmentFile` | the env file from step 4 |
| `ExecStart` | from step 2 (A or B) |

`HOME` must match `User`. If they disagree, the bridge writes its state into a home
directory belonging to someone else, and you get the same lockout by a different route.

#### 4. Secrets

Env file, mode `600`, owned by root or by the service account (systemd reads it before
dropping privileges; the bridge never writes to it):

```bash
ORCA_BRIDGE_TOKEN=…
ORCA_BRIDGE_PUBLIC_ORIGIN=https://your-host.ts.net
ORCA_CLI_COMMAND=orca-ide   # if that is your binary name
# recommended on shared hosts:
# ORCA_BRIDGE_TOOLSETS=status,dispatch
# CLI hardening is ON by default (NAS-227); set ORCA_BRIDGE_CLI_HARDENING=0 only for migration
```

#### 5. Start and verify ownership

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now orca-bridge.service
journalctl -u orca-bridge.service -n 50
```

After the first OAuth pairing, confirm the invariant — every path must be owned by the
service account, mode `600` (dir `700`):

```bash
sudo ls -l  /home/orca/.orca-bridge-tokens.json /home/orca/.orca-bridge-sender-pins.json
sudo ls -ld /home/orca/.orca-bridge
sudo find /home/orca -user root        # must print nothing
```

The bridge itself checks this at boot and logs a `WARN:` line per bad path, so
`journalctl -u orca-bridge.service | grep WARN` is the short version.

#### Upgrades

Upgrade the code however you installed it (`sudo -u orca git pull`, or
`sudo npm i -g orca-mcp@<version>`), then `sudo systemctl restart orca-bridge.service`.
Never point a root shell at `~/.orca-bridge-*`. If some script must, it has to restore
the previous owner afterwards (`chown --reference=` or a stat/chown pair) — the bridge
does this for its own writes, but it cannot fix a rewrite done behind its back.

Pairing survives a restart: `~/.orca-bridge-tokens.json` is re-read at boot, so no
client should have to re-authorize after an upgrade. If one does, the state files
changed owner — see the troubleshooting entry below.

`deploy/linux/run.sh` is an optional manual/watchdog launcher (systemd is the production
path); set `ORCA_BRIDGE_SERVER` to your `server.mjs`. Run it **as the service account** —
under `sudo` it produces exactly the root-owned state this section is about.

#### Troubleshooting: tokens do not survive restart

Symptom: the bridge is up and answering, but an MCP client that was already paired has
to run the OAuth flow again — and after the *next* restart, again. Journal shows
`WARN: cannot persist tokens: EACCES` or a boot `WARN:` about
`~/.orca-bridge-tokens.json`.

Cause: the token store is owned by another account (almost always `root`, from an
install/migration step run under `sudo`). Diagnose and fix:

```bash
sudo ls -l /home/orca/.orca-bridge-tokens.json     # owner is root → this is it
sudo chown orca:orca /home/orca/.orca-bridge-tokens.json
sudo chmod 600 /home/orca/.orca-bridge-tokens.json
sudo systemctl restart orca-bridge.service
```

Also check the sibling paths (`~/.orca-bridge-sender-pins.json`, `~/.orca-bridge/`);
the same step usually touched all of them. Ownership and mode are the only fix needed —
the file contents stay valid, so already-issued tokens keep working and clients paired
before the incident do not need to re-pair.

</details>

---

## Development

```bash
npm test             # unit + integration tests (node --test; no running Orca needed)
npm run lint         # syntax check of every .mjs
npm run docs:check   # generated doc regions match lib/coordinator-doctrine.mjs
npm run docs:build   # regenerate them after editing the doctrine
```

CI runs the tests on Node 18, 20 and 22 for every pull request. The orchestration section above and [`COORDINATOR.md`](./COORDINATOR.md) are generated: edit `lib/coordinator-doctrine.mjs`, not the Markdown. Setup and conventions: [`CONTRIBUTING.md`](./CONTRIBUTING.md). Design rationale (sender pinning, inject recovery, envelope quirks, OAuth): [`docs/design.md`](./docs/design.md).

<details>
<summary><b>Project layout</b></summary>

```text
server.mjs                     # MCP server: shared handlers + HTTP/stdio transports (zero deps)
server.json                    # MCP Registry metadata (io.github.buildcontext/orca-mcp)
Dockerfile                     # non-root image for GHCR (HTTP + --stdio)
lib/coordinator-doctrine.mjs   # canonical coordinator discipline (guide + docs)
lib/toolsets.mjs               # capability tiers + gate
lib/cli-policy.mjs             # action=cli allowlist policy
lib/release-worker.mjs         # release ownership gate and close/revoke sequence
lib/store-signer.mjs           # signed pin/ownership stores (Keychain / socket)
lib/state-ownership.mjs        # state-file ownership guards
lib/orch-isolation.mjs         # multi-coordinator isolation helpers
scripts/                       # test runner, lint, docs generator, release preflight
docs/design.md                 # why the bridge is shaped this way
docs/threat-model.md           # trust boundaries, threats, mitigations
docs/runbooks/                 # operator runbooks (worker uid isolation)
deploy/macos/                  # LaunchAgent installer (HTTP mode)
deploy/linux/                  # systemd units, worker isolation and seed helpers
.github/workflows/             # ci.yml (Node 18/20/22), release.yml (npm provenance + GHCR on v* tags)
```

</details>

---

## Relation to upstream Orca

| | This project | Hoped-for first-party `orca mcp` |
| --- | --- | --- |
| Transport | stdio (local) + Streamable HTTP with OAuth (remote) | Likely stdio for local agents |
| Protocol | MCP 2025-11-25 (roadmap: 2026-07-28 stateless HTTP) | TBD |
| Placement | External process next to Orca | Inside Orca / its CLI |
| Scope today | Supervised orchestration + guarded CLI passthrough | Session / workspace tools per #13079 |

If you maintain Orca: this repo is a working reference for tool shapes, headless sender pinning on CLI-only hosts and multi-client isolation. A link from #13079 is welcome.

## License

MIT, see [LICENSE](./LICENSE).

Orca is a product of [Stably](https://github.com/stablyai/orca). This project is an independent community bridge, not affiliated with or endorsed by Stably.
