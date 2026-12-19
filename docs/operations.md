# Configuration and deployment

[Quick start](../README.md#quick-start) · [Desktop clients](#desktop-clients) · [Variables](#environment-variables) · [Host commands](#host-commands) · [macOS](#macos) · [Linux](#linux) · [Signed state](#signed-state)

## Desktop clients

Use the [stdio example](../README.md#quick-start) in your client's private settings. Claude Desktop uses `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS and `%APPDATA%\Claude\claude_desktop_config.json` on Windows. For VS Code, use the user-level `mcp.json` and the `servers` key.

**If it works in a shell but fails in the app**, the app may have a shorter `PATH`. Use `command -v node` and `command -v orca` to find the binaries on macOS. For a checkout, use an absolute path to Node as `command` and `["/absolute/path/to/orca-mcp/server.mjs", "--stdio"]` as `args`. Set `ORCA_CLI_COMMAND` to the absolute Orca path. Keep stdout free of banners and logs.

Run `npx -y orca-mcp@0.3.8 --doctor` with the same environment as the client. It checks Node, the token, the Orca executable, the runtime and the store signer. A missing signer fails this check even though the bridge can start and answer `health`. [Configure signing](#signed-state) before relying on restarts.

**If the client times out**, try `ORCA_BRIDGE_AWAIT_MAX_MS=25000` and `ORCA_BRIDGE_MAX_OUTPUT_CHARS=12000`. A cancelled mutation may still finish. Check the worker before dispatching again. Repeat an interrupted `await` or `check` with the same arguments to retrieve a saved delivery (`redelivered: true`). Raw `cli` inbox reads lack this recovery path.

## Environment variables

Keep settings in the client environment or a private service file. [The example environment](../.env.example) lists common options. Only `ORCA_BRIDGE_TOKEN` is required to start. Set `ORCA_BRIDGE_PUBLIC_ORIGIN` for remote OAuth.

| Variable | Transport | Purpose |
| --- | --- | --- |
| `ORCA_BRIDGE_TOKEN` | both | **Required.** Master token, ≥ 16 chars. Authenticates stdio through the environment. In HTTP it is the path token and the OAuth "password" |
| `ORCA_CLI_COMMAND` | both | Orca binary (Linux headless is often `orca-ide`) |
| `ORCA_BRIDGE_DEFAULT_REPO` | both | Default `--repo` for `dispatch` (`path:…` / `name:…`). Also where the coordinator tab is created |
| `ORCA_BRIDGE_DEFAULT_AGENT` | both | Default agent for `dispatch` (default `omp`) |
| `ORCA_BRIDGE_TOOLSETS` | both | Enables `status`, `dispatch` and `admin` by default |
| `ORCA_BRIDGE_CLI_HARDENING` | both | Exact-form allowlist on `action=cli`, on by default. `0`/`false`/`off` = warn only |
| `ORCA_BRIDGE_CLI_ADMIN` | both | `1` adds `admin` to the enabled toolsets (ignored with `--read-only`) |
| `ORCA_BRIDGE_SENDER_TERMINAL` / `ORCA_BRIDGE_FROM` | both | Pin a live terminal as the orchestration sender |
| `ORCA_BRIDGE_SENDER_TITLE` | both | Title for auto-created coordinator tabs |
| `ORCA_BRIDGE_SENDER_SHARED` | both | `1` puts every client on the env pin (turns off multi-coordinator isolation) |
| `ORCA_BRIDGE_AWAIT_MAX_MS` | both | Cap for `await`/`check` windows. Can only shorten the built-in 45 s (min 1 s) |
| `ORCA_BRIDGE_MAX_OUTPUT_CHARS` | both | Tail of CLI output kept in results (2000–30000, default 30000) |
| `ORCA_BRIDGE_DEBUG` | both | `0` mutes the access log (stderr in stdio, stdout in HTTP) |
| `ORCA_BRIDGE_AUDIT_DIR` | both | Audit log directory (default `~/.orca-bridge/`) |
| `ORCA_BRIDGE_TOMBSTONE_DAYS` | both | [Released dispatch retention](#released-dispatch-retention) in whole days (default 30, 0 keeps tombstones indefinitely) |
| `ORCA_BRIDGE_STORE_SIGNER` | both | `keychain` (macOS) signs pin/ownership stores with an HMAC key in the Keychain. Run `--init-keychain` once. A socket signer (`ORCA_BRIDGE_STORE_SIGNER_SOCKET`) wins if both are set |
| `ORCA_BRIDGE_KEYCHAIN_PATH` / `_SERVICE` / `_ACCOUNT` | both | Defaults to the login Keychain, `orca-mcp-store-signer` and the current user |
| `ORCA_BRIDGE_STORE_SIGNER_SEQ` | both | Sequence counter file for the Keychain signer (default `~/Library/Application Support/orca-mcp/store-seq.json`) |
| `ORCA_BRIDGE_PROGRESS_MS` | stdio | `notifications/progress` interval (default `10000`, `0` = off, clamped to 1 s – 1 h) |
| `ORCA_BRIDGE_STDIO_MAX_ACTIVE` | stdio | Max tool calls running at once (default `8`, 1–64) |
| `ORCA_BRIDGE_STDIO_MAX_QUEUED` | stdio | Max tool calls waiting. More are rejected as busy (default `64`, 0–1024) |
| `ORCA_BRIDGE_PUBLIC_ORIGIN` | HTTP | Public origin for OAuth URLs (Funnel / proxy host) |
| `ORCA_BRIDGE_REDIRECT_ALLOW` | HTTP | Comma-separated allowed `redirect_uri` prefixes (default `https://hyperagent.com/`) |
| `PORT` | HTTP | Listen port. Defaults to `8787` unless you pass `--port` |
| `HINDSIGHT_URL` | HTTP | Hindsight proxy target for `/hindsight/*` (default `http://127.0.0.1:8888`) |
| `ORCA_BRIDGE_ORCH_CMD` | both | Absolute path of the host command for `action=orch`. Unset = off |
| `ORCA_BRIDGE_MEMORY_CMD` | both | Absolute path of the host command for `action=memory` (alias `hs`). Unset = off |
| `ORCA_BRIDGE_ORCH_DIR` | both | Working directory for host commands. A detached, clean tree is moved to `origin/main` before `orch preflight` |
| `ORCA_BRIDGE_ORCH_RUNS_DIR` | both | Directory of run files used by `orch ask` and `memory sync-run` (unset = bare name) |
| `ORCA_BRIDGE_ORCH_COORDINATOR` | both | `orca_session_id:<id>` passed to the commands as `ORCA_ORCH_COORDINATOR` |
| `ORCA_BRIDGE_ORCH_GH_OWNERS` | both | Comma-separated GitHub owners `orch pr-loop` may target. Unset = `pr-loop` refused |

`--stdio` selects local transport. HTTP is the default. `--version` prints the installed version. `--read-only` takes precedence over both toolset variables. An action outside the enabled set returns `toolset_denied`. Check `toolsets.enabled` in verbose health.

## Host commands

Set the absolute path of a trusted wrapper to enable each integration. The bridge checks the command and parameters against [the schema](../lib/hs-orch.mjs) and passes them to that program directly.

| Action | Setting | Commands |
| --- | --- | --- |
| `orch` | `ORCA_BRIDGE_ORCH_CMD` | `preflight`, `plan-section`, `run-init`, `start`, `log`, `ask`, `pr-loop` |
| `memory` or `hs` | `ORCA_BRIDGE_MEMORY_CMD` | `brief`, `recall`, `sync-run` |

```json
{
  "action": "orch",
  "command": "start",
  "params": { "role": "worker", "brief": "Review the tests", "repo": "name:my-app" }
}
```

- Inspect `hsOrch` in verbose health. `hs_orch_disabled` indicates a missing integration and `hs_orch_bad_input` indicates an invalid call. Clients with an older schema can use `args: ["<command>", "<params JSON>"]`.
- `start` binds the worker to the caller for `await` and `release`. `pr-loop` runs detached and requires an explicit GitHub owner list.
- The child receives `ORCA_NODE`, the configured `ORCA_ORCH_DIR`, `ORCA_ORCH_RUNS_DIR` and `ORCA_ORCH_COORDINATOR`, plus `ORCH_FROM` and `ORCH_REPLY_TO` for commands that need a sender. The bridge strips `ORCA_BRIDGE_*` and common secret variable names. Supply toolkit-specific credentials in the wrapper.

## macOS

From a persistent checkout, export the token and public origin described in [remote access](../README.md#remote-access). Install the user LaunchAgent in two steps so you can review settings before startup.

```bash
export ORCA_BRIDGE_DURABLE_CHECKOUT="$(pwd)"
export ORCA_BRIDGE_NODE_BIN="$(command -v node)"
./deploy/macos/install-mac.sh --no-bootstrap
```

Edit `~/.orca-bridge/env` (mode `600`). Add `ORCA_BRIDGE_TOOLSETS=status,dispatch`, the redirect prefix and any [signer settings](#signed-state). Then run `./deploy/macos/install-mac.sh`. The agent `com.orca-mcp.bridge` leaves an existing listener on port 8787 running.

## Linux

The [systemd units](../deploy/linux/) use separate bridge and signer accounts. Install Node at `/usr/bin/node` or adjust both units. Install Orca and configure its runtime for the bridge user. Skip account creation for existing accounts.

```bash
sudo useradd --system --create-home --user-group --home-dir /home/orca --shell /usr/sbin/nologin orca
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin orca-bridge-signer
sudo git clone --branch v0.3.8 https://github.com/BuildContext/orca-mcp.git /opt/orca-mcp
cd /opt/orca-mcp
sudo install -m 644 deploy/linux/orca-bridge{,-store-signer}.service /etc/systemd/system/
sudo install -d -m 700 /etc/orca-mcp
```

Keep the code outside `/home` because the signer uses `ProtectHome=true`. Create `/etc/orca-mcp/env` with mode `600`. Use a fresh token from `openssl rand -hex 32` and replace both example URLs.

```dotenv
ORCA_BRIDGE_TOKEN=<token>
ORCA_BRIDGE_PUBLIC_ORIGIN=https://orca.example.com
ORCA_BRIDGE_REDIRECT_ALLOW=https://client.example.com/oauth/callback
ORCA_BRIDGE_TOOLSETS=status,dispatch
ORCA_CLI_COMMAND=orca-ide
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now orca-bridge-store-signer.service
sudo ls -l /run/orca-bridge/store-signer.sock
```

Verify the socket is owned by `orca-bridge-signer` with mode `660`. On an upgrade, check [store migration](#signed-state) before starting the bridge. For optional worker separation, follow the [worker account runbook](./runbooks/nas-255-worker-uid.md).

```bash
sudo systemctl enable --now orca-bridge.service
sudo journalctl -u orca-bridge.service -n 50
```

**Upgrades.** Update the checkout and units, reload systemd and restart the updated services. Keep `User`, `Group` and `HOME` consistent. Run the bridge and migrations under the service account. A global npm install can supply the bridge executable, but the signer unit still needs its own script and working directory.

**Repeated OAuth prompts after restart.** Check the journal for `EACCES` or ownership warnings. The bridge user must own `~/.orca-bridge-tokens.json`, `~/.orca-bridge-sender-pins.json` (mode `600`) and `~/.orca-bridge/` (mode `700`). Correct the affected paths before restarting. A root-owned token store can leave new tokens in memory only.

## Released dispatch retention

After a successful release, the signed `dispatch-ownership.json` file keeps a
tombstone with the dispatch, owner, terminal, run and task IDs, release status
and original `releasedAt`. The next ownership write at or after 30 days
removes it. An idle bridge does no scheduled cleanup. The same policy covers
older releases. Completion alone, a failed release or a missing or unrecognized
release time never triggers expiry.

Set `ORCA_BRIDGE_TOMBSTONE_DAYS` to a whole number of 24-hour days.
Zero keeps compact records indefinitely. An invalid value logs a warning
and disables expiry. This setting does not close workers or prune audit logs.

**Upgrade all processes sharing the file together.** Drain pending writes
and stop old versions first. Use the same setting everywhere. Older writers
can discard the counter that prevents delayed writes from restoring expired
records. Never roll back the signed file. If a concurrent prune invalidates
a new binding, inspect the running worker before taking further action.
Do not dispatch the same job again.

## Signed state

Sender pins and dispatch ownership need a signer to survive restarts. OAuth tokens use a separate store. To revoke all issued OAuth tokens, stop the bridge, remove `~/.orca-bridge-tokens.json` from the service account's home and restart. Rotate `ORCA_BRIDGE_TOKEN` separately.

**macOS** · Run `npx -y orca-mcp@0.3.8 --init-keychain` once as the bridge user. Add `ORCA_BRIDGE_STORE_SIGNER=keychain` to the client or service environment. Replacing the key with `--force` invalidates signatures made with the old key.

**Linux** · The supplied unit sets `ORCA_BRIDGE_STORE_SIGNER_SOCKET` and joins the signer group. Keep worker accounts out of this group.

**Legacy stores** · A fresh install needs no migration. For unsigned or v1 stores, start the signer and stop the bridge. Verify the original data before signing. The migrator trusts unsigned input. Run this dry run with the service account's actual home and add `--audit-dir` for a custom audit path.

```bash
sudo systemctl stop orca-bridge.service
sudo setpriv --reuid=orca --regid=orca --groups orca-bridge-signer \
  env HOME=/home/orca ORCA_BRIDGE_STORE_SIGNER_SOCKET=/run/orca-bridge/store-signer.sock \
  node /opt/orca-mcp/scripts/migrate-store-signatures.mjs --dry-run
```

Review the results, then repeat the `setpriv` command without `--dry-run` while the bridge stays stopped. The migrator backs up originals next to the files and refuses invalid signatures. Start the bridge and check verbose health.

## Container image

The `ghcr.io/buildcontext/orca-mcp:0.3.8` image runs as UID 1001. It packages the bridge. Provide a compatible Orca CLI and runtime connection inside the container. For stdio, keep stdin open with `docker run -i`. For HTTP, the listener is on the container's loopback interface, so a proxy needs access to that network namespace. See [release digests](https://github.com/BuildContext/orca-mcp/releases) for version pinning.
