![orca-mcp — Run coding agents in Orca over MCP](https://raw.githubusercontent.com/BuildContext/orca-mcp/main/docs/assets/orca-mcp.svg)

<div align="center">

[![npm version](https://img.shields.io/npm/v/orca-mcp?color=087f75&label=npm)](https://www.npmjs.com/package/orca-mcp)
[![Node.js 18 or later](https://img.shields.io/node/v/orca-mcp?color=087f75&label=Node.js)](https://github.com/BuildContext/orca-mcp/blob/main/package.json)
[![CI](https://github.com/BuildContext/orca-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/BuildContext/orca-mcp/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue?color=41649a)](https://github.com/BuildContext/orca-mcp/blob/main/LICENSE)

[Quick start](#quick-start) · [Run a worker](#run-a-worker) · [Tools](#tools) · [Remote access](#remote-access) · [Configuration](https://github.com/BuildContext/orca-mcp/blob/main/docs/operations.md) · [Security](#security-warning)

</div>

**`orca-mcp`** gives your MCP client one tool to run coding agents in separate [Orca](https://github.com/stablyai/orca) worktrees, answer questions and collect results. It runs alongside Orca over stdio or Streamable HTTP with zero runtime npm dependencies.

> “Use Orca to run the tests in my-app and review the login changes in parallel. Give each agent its own worktree, summarize both reports and release the workers.”

## Quick start

On the Orca host, install **Node.js 18+** with `npx`. Start Orca and verify that `orca status --json` works (`orca-ide status --json` on Linux).

> **Use trusted clients only.** Agents run with your account's privileges. These examples restrict access to `status,dispatch`. The [default settings](#security-warning) also enable `admin`.

### 1. Connect your client

**Claude Code** · Run this once in your project to register a local stdio server with a random token.

```bash
claude mcp add --env ORCA_BRIDGE_TOKEN="$(openssl rand -hex 32)" \
  ORCA_BRIDGE_TOOLSETS=status,dispatch \
  --transport stdio orca -- npx -y orca-mcp@0.3.8 --stdio
```

**Claude Desktop, Cursor or Windsurf** · Run `openssl rand -hex 32` and replace `<token>` with the output. Merge this entry into your private MCP settings and restart the client. Keep the token out of version control.

```json
{
  "mcpServers": {
    "orca": {
      "command": "npx",
      "args": ["-y", "orca-mcp@0.3.8", "--stdio"],
      "env": {
        "ORCA_BRIDGE_TOKEN": "<token>",
        "ORCA_BRIDGE_TOOLSETS": "status,dispatch"
      }
    }
  }
}
```

**VS Code** · In your user `mcp.json`, change the outer key to `servers` and add `"type": "stdio"` alongside `command`. See [desktop setup](https://github.com/BuildContext/orca-mcp/blob/main/docs/operations.md#desktop-clients) for absolute paths and macOS Keychain support.

### 2. Check the connection

Ask your client to call the `orca` tool with these arguments.

```json
{ "action": "health" }
```

Look for `versionOk: true` and `statusProbe.ok: true`. These confirm a compatible bridge and a reachable Orca runtime. Add `"verbose": true` to inspect enabled toolsets, the coordinator terminal and optional integrations.

<!-- BEGIN GENERATED: coordinator-discipline -->
## Run a worker

Pass these arguments to the `orca` tool one call at a time. Replace `name:my-app` with a repository in Orca. The default agent is `omp`. Set `agent` to another installed agent if needed.

**1. Start a task in a new worktree.** Give the worker a goal and a stopping point. The bridge adds instructions for reporting completion.

```json
{
  "action": "dispatch",
  "repo": "name:my-app",
  "spec": "Run npm test and explain the first failure. Leave all files unchanged."
}
```

**2. Wait for a message.** Copy `run_id` from the result into `runId`. To add another worker to this run, use the same `runId` in its `dispatch` call.

```json
{ "action": "await", "runId": "<run_id>", "waitMs": 45000 }
```

Use `summary.status` to decide what to do next. Each call waits up to 45 seconds.

| Result | Next step |
| --- | --- |
| Empty or timed out, worker active or idle | Call `await` again with the same `runId`. |
| `liveness` is `stalled` | Peek with `check`, ping if needed, then release and report the stall. |
| `question` or `escalation` | Answer via `cli` → `orchestration reply`. Pass the delivery ID as `ack` on the next `await`. |
| `fake_worker_done` or `rejected_worker_done` | Inspect the worker. Neither message confirms completion. |
| `worker_done` | Read the report and check the outcome, then release unless retained. |

**3. Release an ordinary worker.** For a retained conversation skip this step. Otherwise use the matching `dispatch_id` and `terminal_handle` from the original dispatch. The coordinator has its own terminal. Keep it open.

```json
{
  "action": "release",
  "dispatchId": "<dispatch_id>",
  "terminalHandle": "<terminal_handle>"
}
```

For an ongoing conversation, opt into [retention](#retained-conversations) when dispatching and skip automatic release. The [coordinator guide](https://github.com/BuildContext/orca-mcp/blob/main/COORDINATOR.md) covers parallel runs, replies and recovery.
<!-- END GENERATED: coordinator-discipline -->

## Tools

Choose an `action` on the `orca` tool. Both transports use the same arguments.

| Action | What it does | Toolset |
| --- | --- | --- |
| `health` | Check the bridge version and Orca connection | `status` |
| `guide` | Read the coordinator instructions | `status` |
| `check` | Read the inbox or preview messages with `peek: true` | `status` |
| `dispatch` | Start a worker in a new or existing worktree | `dispatch` |
| `session_status` | Inspect the latest retained assignment without consuming messages | `status` |
| `message` | Send a question or guidance to an active, receptive worker | `dispatch` |
| `follow_up` | Start another assignment in the same open conversation | `dispatch` |
| `await` | Wait for a question, escalation or completion report | `dispatch` |
| `release` | Settle a dispatch and clean up its worker terminal | `dispatch` |
| `cli` | Run an allowed Orca CLI command | Depends on command |
| `orch` | Start or manage runs with a configured host tool | `dispatch` |
| `memory` (alias `hs`) | Query or sync memory with a configured host tool | `status` |

`orch` and `memory` are off until you [configure their executables](https://github.com/BuildContext/orca-mcp/blob/main/docs/operations.md#host-commands). For `cli`, reads such as `worktree list` use `status`, replies and closing an owned terminal use `dispatch`, and `terminal send` requires `admin`. The bridge blocks unsupervised `worktree create --agent --prompt` calls.

## Retained conversations

Add `"keepOpen": true` to a new `dispatch` and check for `follow_up_capable: true`.
Save the first `conversation_id`. Each accepted turn has a new `task_id` and
`dispatch_id`. Keep the latest IDs for instructions and use the returned
`run_id` for `await`. Omit `keepOpen` to keep the ordinary workflow.

```json
{"action":"session_status","conversationId":"ctx_first"}
```

The snapshot shows activity, liveness, human input, outcome and the worker's
latest progress note. `liveness_reason` gives Orca's reason when liveness is
not `live`. For example, `stale_status` means a worker went quiet after it
finished, which is normal for an idle retained worker. `follow_up` checks
readiness itself and refuses without effect if the worker is not ready. To observe checkpoints, ask the worker to post
`orca orchestration task-update --note "Checking the parser" --json` at
meaningful boundaries. Notes can be overwritten. For a required checkpoint,
finish one assignment and start the next with `follow_up`.

```json
{"action":"message","dispatchId":"ctx_first","requestId":"question-1","kind":"question","body":"Which input reproduced this?"}
```

Use `question` or `guidance` at a receptive checkpoint, such as when the worker
is waiting for mail with its scoped `check --wait`. Delivery is immediate.
A busy worker can refuse with `recipient_busy`. No queue or interrupt is requested. Match replies by
`thread_id` against the accepted `message_id`. Answer a worker's own pending
question through the usual orchestration reply path.

```json
{"action":"await","runId":"run_example","types":"worker_done,escalation,question,status","waitMs":15000}
```

Read the whole `messages` batch, including any replies accompanying a report.
To recover a recent report after losing a response, use `await` with the
same `runId` and `all: true` alone. This reads bounded history without
consuming mail. Match the latest Task and Dispatch IDs in the batch.
After a matching accepted `worker_done` and an idle agent, send the next brief.

```json
{"action":"follow_up","dispatchId":"ctx_first","requestId":"turn-2","spec":"Check the same failure with streaming input."}
```

Repeat with the latest dispatch ID as often as needed. Leave the terminal
open between turns. Explicit `release` requires the latest settled dispatch.
Stop sending when someone takes over the terminal. A closed or reset
conversation cannot be resumed through this workflow.

### Retrying calls

Set an optional `requestId` on initial `dispatch` for callers such as scheduled
jobs. Assign one stable ID per work item. The caller selects the work and
controls timing. The bridge runs no scheduler. `message` and `follow_up` require
a request ID. Use 1–128 letters, digits, underscores or hyphens. Retry the same
payload with the same key. A replay identifies the original assignment.
Use `session_status` to check the current one. A dispatch key is reserved
before launch, so even an unsuccessful launch can leave it spent. If delivery is uncertain,
inspect Orca before taking further action. A new key can duplicate the work.

These extensions require a [signed store](docs/operations.md#signed-state).
Retention targets local terminal workers with a per-client sender, a verifiable
Orca session and live status hooks. Isolated-command workers and shared senders
cannot continue remotely. A launch can succeed with `follow_up_capable: false`.
Keep that worker open for manual use. See [limitations](docs/threat-model.md#retained-workers).

## Remote access

Run the bridge on the **Orca host**. Export `ORCA_BRIDGE_TOKEN` using a saved secret from `openssl rand -hex 32` (minimum 16 characters). Replace both example URLs with your public HTTPS origin and your client's allowed OAuth redirect prefix.

```bash
export ORCA_BRIDGE_PUBLIC_ORIGIN=https://orca.example.com
export ORCA_BRIDGE_REDIRECT_ALLOW=https://client.example.com/oauth/callback
export ORCA_BRIDGE_TOOLSETS=status,dispatch
npx -y orca-mcp@0.3.8 --port 8787
```

1. Forward HTTPS traffic to `127.0.0.1:8787` through a TLS reverse proxy or Tailscale Funnel. Include the OAuth discovery routes.
2. Add `https://orca.example.com/mcp` to your remote client. Complete the OAuth flow with PKCE and enter the master token on the bridge's authorization page.
3. Register a separate OAuth client for each coordinator so they get separate inboxes and terminal bindings.

For a persistent service, follow the [macOS LaunchAgent](https://github.com/BuildContext/orca-mcp/blob/main/docs/operations.md#macos) or [Linux systemd](https://github.com/BuildContext/orca-mcp/blob/main/docs/operations.md#linux) instructions.

## Security warning

**This bridge is not a sandbox.** A trusted caller can launch agents with access to the host filesystem and network. Worktrees separate changes to files. They do not isolate processes or credentials.

- Use `ORCA_BRIDGE_TOOLSETS=status,dispatch` for supervised work. `--read-only` forces the `status` tier. Review any optional `memory` commands even in that mode.
- Keep the CLI allowlist enabled. Restrict access to the bridge account, its configuration and its state directory.
- Retained workers keep the original account privileges and conversation context. Coordinate access with anyone using the same terminal.
- Configure a [store signer](https://github.com/BuildContext/orca-mcp/blob/main/docs/operations.md#signed-state) to preserve sender and dispatch ownership across restarts.

[Threat model](https://github.com/BuildContext/orca-mcp/blob/main/docs/threat-model.md) · [Linux worker isolation](https://github.com/BuildContext/orca-mcp/blob/main/docs/runbooks/nas-255-worker-uid.md) · [Report a vulnerability](https://github.com/BuildContext/orca-mcp/blob/main/SECURITY.md)

## Development

```bash
git clone https://github.com/BuildContext/orca-mcp.git
cd orca-mcp
npm test
npm run lint
npm run docs:check
```

Tests run without a live Orca instance. To change the worker walkthrough, edit [the generator](https://github.com/BuildContext/orca-mcp/blob/main/lib/coordinator-doctrine.mjs) and run `npm run docs:build`.

[Contributing](https://github.com/BuildContext/orca-mcp/blob/main/CONTRIBUTING.md) · [Bridge design](https://github.com/BuildContext/orca-mcp/blob/main/docs/design.md) · [Changelog](https://github.com/BuildContext/orca-mcp/blob/main/CHANGELOG.md) · [MCP manifest](https://github.com/BuildContext/orca-mcp/blob/main/server.json)

---

[MIT](https://github.com/BuildContext/orca-mcp/blob/main/LICENSE) · Independent community project for [Orca](https://github.com/stablyai/orca). Stably does not maintain or endorse this bridge.
