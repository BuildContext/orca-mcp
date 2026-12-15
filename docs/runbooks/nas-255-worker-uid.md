# NAS-255 — dedicated worker uid (bridge ↔ worker trust)

**Status:** code + unit files + installer prepared. **Live cutover is OWNER-attended** — this runbook does not restart the bridge for you.

## What “done” means (and does not)

| Done | Not done |
| --- | --- |
| ONE system user for all dispatched workers (`orca-worker` by default) | Per-dispatch uid |
| Worker cannot read/write bridge secrets (tokens, sender-pins, audit, ownership store) or the Orca runtime/daemon token | Per-dispatch uid |
| With argv gate disabled, catalogue attacks that need same-uid trust do not pass **as the worker** | Replacing the argv/ownership gate (it becomes second echelon) |
| Per-worktree ACL + immutable gitdir pointer; 997 commits named paths | Recursive default ACL on all `workspaces/` |
| Coordinator paths (dispatch inject, await, release, terminal read/close/send via bridge) stay on the bridge uid | Automatic Mac cutover |

**Submit input with `--enter`. There is no `--submit` flag.**
A **shell** target submits on one
`orca-ide terminal send --terminal <owned> --text '…' --enter`.
A **TUI compose box** (Grok draft buffer) needs that text send plus a
following empty `--enter` (verified live 2026-08-15; the extra send is
harmless on a shell). Stuck TUI: `--interrupt` on the same command.
`orchestration dispatch --inject` types the brief only; the bridge follows
with `terminal send --enter` to submit it.

State this plainly in tickets and reports: **per-dispatch uid is NOT shipped.** Worker-to-worker isolation is **ACL-narrowed** (one checkout at a time), not uid-split.

## Why

Every finding in the NAS-248 line reduces to single-uid trust: the worker *is* the bridge user, so it can open `~/.orca-bridge*` (mode 0600 but same uid) and forge coordinator identity. A separate uid closes that class at the FS/process boundary.

## Architecture

```text
  MCP coordinator
        │
        ▼
  orca-mcp (User=orca)  ──execFile(orca)──►  Orca runtime (uid orca)
        │                                         │
        │  dispatch places agent via              │ terminal PTY
        │  terminal create --command              ▼
        │  /usr/local/lib/orca-mcp/         agent process
        │    orca-omp-as-worker.sh omp      (uid orca-worker)
        │                                         │
        │  secrets 0600 bridge-owned              ├─ cannot read ~/.orca-bridge*
        │  HMAC capability minted                 ├─ cannot read runtime token
        │  into worker env (optional)             └─ worker_done via capability / bridge
```

- **Bridge process** stays `User=orca` / `Group=orca`. State stays under that HOME.
- **Agent launch** no longer uses `worktree create --agent` when isolation is on (that would spawn as orca). Flow: bare `worktree create` → `terminal create --command <wrapper> <agent>`.
- **Wrapper** (`deploy/linux/orca-omp-as-worker.sh`) strips bridge secrets from env and `sudo -n -u orca-worker` (or root `setpriv`) execs the real agent.
- **No shared unix group** between bridge and worker for secret paths. Repo/worktree access via **per-checkout ACL at dispatch**, not a default ACL on `workspaces/` and not a shared group. Never add `orca-worker` to group `orca`. Never `setfacl -R` on `.git`.
- **Runtime token** (`~/.config/orca/orca-runtime.json`, daemon token) stays 0600 bridge-owned. Workers do not get it. Coordinator inject/release/terminal ops run inside the bridge (bridge uid) and keep working. Worker→mailbox signals use a bridge-minted **HMAC capability** (`ORCA_WORKER_CAPABILITY`); full capability→runtime relay is part of attended cutover.

## Linux VM cutover (attended) — 0.3.3 full order

This is the **owner-attended** path from a live 0.3.0 host (unsigned pin /
ownership stores) onto the merged 0.3.3 tree (signed stores + optional worker
uid). Do **not** weaken runtime load: unsigned stays rejected until the
migrator runs.

**Install root must be outside `/home`.** The signer unit ships
`WorkingDirectory=/opt/orca-mcp` and `ProtectHome=true`. Pointing the unit at a
checkout under `/home/...` fails with `status=200/CHDIR`. Do not weaken
`ProtectHome` to paper over that — install under `/opt/orca-mcp`.

**After deploying 0.3.3:** remove the live NAS-257 workaround drop-in (if
present) and reload:

```bash
sudo rm -f /etc/systemd/system/orca-bridge-store-signer.service.d/10-fix-startpost.conf
sudo rmdir /etc/systemd/system/orca-bridge-store-signer.service.d 2>/dev/null || true
sudo systemctl daemon-reload
```

The shipped unit no longer has `ExecStartPost=` (it raced `Type=simple` async
`listen()`). The daemon `chmodSync(0o660)`s the socket itself.

### Order (do not reorder past the stop/migrate fence)

| Step | Action | Bridge must be stopped? |
| --- | --- | --- |
| 1 | Install + start **store-signer** unit | No |
| 2 | **Stop** old bridge (`orca-bridge.service`) | **Yes — stay stopped through step 5** |
| 3 | Migrator **dry-run** (bridge uid) | **Yes** |
| 4 | Migrator **apply** (bridge uid) | **Yes** |
| 5 | Install 0.3.3 tree / unit files | **Yes** |
| 6 | Optional: set `ORCA_BRIDGE_WORKER_ISOLATION=1` (+ worker install) | **Yes** |
| 7 | Start bridge | starting here |
| 8 | Verify health | No (running) |

`ORCA_BRIDGE_CLI_HARDENING` needs **no** explicit setting: NAS-227 made exact-form
allowlist **default-on in code** (`0`/`false`/`off` only to disable).

### Why stop before migrate (C5)

Bare unsigned 0.3.0 JSON has **no MAC**. The migrator will sign whatever bare
payload is on disk. Already-signed envelopes with a bad/foreign signature are
**refused** (not overwritten). Residual risk is a concurrent same-uid write
racing read→sign→write — so migration runs only with the **bridge stopped**.

### Commands

1. **Install and start the signer unit** (bridge may still be the old process):
   ```bash
   cd /path/to/orca-mcp   # this release / checkout
   # ensure orca-bridge-signer user + group exist; install unit from deploy/linux/
   sudo install -m 644 deploy/linux/orca-bridge-store-signer.service \
     /etc/systemd/system/orca-bridge-store-signer.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now orca-bridge-store-signer.service
   sudo systemctl status orca-bridge-store-signer.service --no-pager
   # socket should exist and be 0660, group orca-bridge-signer:
   sudo ls -l /run/orca-bridge/store-signer.sock
   ```

2. **Stop the old bridge** (required before migrate; control plane is down):
   ```bash
   sudo systemctl stop orca-bridge.service
   ```

3. **Migrator dry-run** as the **bridge uid** (reads only; must see would-sign or already-signed/missing).
   `sudo -u orca` does **not** attach supplementary group `orca-bridge-signer`,
   so `connect(2)` on the 0660 socket always returns `EACCES`. Use `setpriv`:
   ```bash
   setpriv --reuid=orca --regid=orca --groups orca-bridge-signer \
     env HOME=/home/orca \
         ORCA_BRIDGE_STORE_SIGNER_SOCKET=/run/orca-bridge/store-signer.sock \
     node /opt/orca-mcp/scripts/migrate-store-signatures.mjs --dry-run
   ```

4. **Migrator apply** (backs up each original to `*.pre-sign-<stamp>.bak`, then signs):
   ```bash
   setpriv --reuid=orca --regid=orca --groups orca-bridge-signer \
     env HOME=/home/orca \
         ORCA_BRIDGE_STORE_SIGNER_SOCKET=/run/orca-bridge/store-signer.sock \
     node /opt/orca-mcp/scripts/migrate-store-signatures.mjs
   # safe to re-run: second pass is already-signed no-op
   ```
   If the signer socket is down the CLI exits **non-zero** with a clear message
   (never silent no-op).

5. **Install the bridge tree** + bridge unit (still stopped). This section is
   the NAS-255 history for 0.3.3; for worker isolation protocol 3 (step 6) the
   tree must be a protocol-3 release: the installer refuses a `server.mjs`
   without `lib/isolated-launch.mjs`.
   ```bash
   # copy/checkout 0.3.3 into /opt/orca-mcp (MUST be outside /home)
   sudo install -m 644 deploy/linux/orca-bridge.service /etc/systemd/system/orca-bridge.service
   # EnvironmentFile=/etc/orca-mcp/env must include:
   #   ORCA_BRIDGE_STORE_SIGNER_SOCKET=/run/orca-bridge/store-signer.sock
   # Bridge unit SupplementaryGroups=orca-bridge-signer (shipped in unit file).
   sudo systemctl daemon-reload
   ```

6. **Optional worker isolation (NAS-255)** — still stopped:
   ```bash
   # The orca (997) and orca-worker (994:994, home /home/orca-worker) accounts
   # must already exist: the installer checks them and never creates accounts.
   openssl rand -hex 32
   # add to /etc/orca-mcp/env (mode 600) BEFORE installing; the installer reads
   # the unit's environment and lists any missing line:
   #   ORCA_BRIDGE_WORKER_ISOLATION=1
   #   ORCA_BRIDGE_WORKER_USER=orca-worker
   #   ORCA_BRIDGE_WORKER_UID=994
   #   ORCA_BRIDGE_WORKER_LAUNCH_WRAPPER=/usr/local/lib/orca-mcp/orca-omp-as-worker.sh
   #   ORCA_BRIDGE_WORKER_HMAC_SECRET=<hex>   (never ORCA_BRIDGE_TOKEN)
   sudo ./deploy/linux/install-worker-uid.sh --dry-run
   sudo ./deploy/linux/install-worker-uid.sh --confirm-bridge-v3 --no-start
   # protocol 3: fences the bridge and sudoers, drains, installs helper + launcher,
   # re-enables sudoers after `sudo -l -U orca` matches exactly and no sudoers
   # rule names a group the bridge runs with (needs cvtsudoers, sudo >= 1.8.23;
   # ExecStart= must not use the +, ! or !! prefixes)
   # (see docs/design/seed-helper.md §9)
   # exit 78: partial install, both fragments disabled (verified); fix and re-run
   # exit 79: partial install AND a grant may remain: remove
   #          /etc/sudoers.d/orca-mcp-workers and orca-mcp-seed-creds by hand
   setfacl -R -x u:orca-worker /home/orca/orca/workspaces
   setfacl -k /home/orca/orca/workspaces
   # per-tree grants happen at isolated dispatch (do not re-apply a default ACL here)
   # Prove FS denial before enabling:
   sudo -u orca-worker cat /home/orca/.orca-bridge-tokens.json          # must fail
   sudo -u orca-worker cat /home/orca/.orca-bridge-sender-pins.json      # must fail
   sudo -u orca-worker cat /home/orca/.config/orca/orca-runtime.json     # must fail
   ```
   Skip this whole step if you are not enabling worker isolation on this cutover.

7. **Start bridge**:
   ```bash
   sudo systemctl start orca-bridge.service
   sudo systemctl status orca-bridge.service --no-pager
   ```

8. **Verify health** (coordinator / `action=health` verbose):
   - `versionOk` — bridge reports the installed 0.3.3 tree
   - `statusProbe.ok`
   - `senderTerminal.ok` — **proves pins survived**; if this is false after cutover,
     the migrator did not run or the wrong HOME was migrated
   - When worker isolation enabled: `isolation.workerUid.enabled === true`,
     `perDispatchUid === false`

### Migrator invocation (reference)

```bash
# Working invocation — join orca-bridge-signer so the 0660 socket is writable.
setpriv --reuid=orca --regid=orca --groups orca-bridge-signer \
  env HOME=/home/orca \
      ORCA_BRIDGE_STORE_SIGNER_SOCKET=/run/orca-bridge/store-signer.sock \
  node /opt/orca-mcp/scripts/migrate-store-signatures.mjs [--dry-run] [--home DIR] [--audit-dir DIR]
```

`sudo -u orca …` is **not** a working path (always `EACCES` on the signer socket).

Touches **only**:

- `$HOME/.orca-bridge-sender-pins.json`
- `$ORCA_BRIDGE_AUDIT_DIR/dispatch-ownership.json` (default `$HOME/.orca-bridge/…`)

### Rollback notes

- Store files: restore the `*.pre-sign-*.bak` next to each store, then start the
  previous bridge build (unsigned load path).
- Worker isolation alone: after a protocol-3 install the bridge refuses to
  dispatch with isolation off while `/var/lib/orca-mcp/isolation-required`
  exists. To run deliberately without isolation, remove that file as root,
  set `ORCA_BRIDGE_WORKER_ISOLATION=0`, and restart the bridge; leave the
  `orca-worker` account in place. To go back to the pre-v3 release, follow the
  downgrade procedure in `docs/design/seed-helper.md` §9 (`--downgrade-check`).

## Linux VM — worker-uid-only fragment (bridge already on signed stores)

Use this shorter path only when pins/ownership are **already** signed (migrator
already applied) and you are enabling NAS-255 later.

1. **Prep (no restart yet)**
   ```bash
   cd /path/to/orca-mcp   # this release / checkout
   openssl rand -hex 32
   # add to /etc/orca-mcp/env (mode 600, owned by root:orca or root:root):
   # one assignment per line, exactly:
   #   ORCA_BRIDGE_WORKER_ISOLATION=1
   #   ORCA_BRIDGE_WORKER_USER=orca-worker
   #   ORCA_BRIDGE_WORKER_UID=994
   #   ORCA_BRIDGE_WORKER_LAUNCH_WRAPPER=/usr/local/lib/orca-mcp/orca-omp-as-worker.sh
   #   ORCA_BRIDGE_WORKER_HMAC_SECRET=<hex>
   ```
2. **Install**
   ```bash
   sudo ./deploy/linux/install-worker-uid.sh --dry-run   # lists any missing env line
   sudo ./deploy/linux/install-worker-uid.sh --confirm-bridge-v3 --no-start
   # accounts must already exist; installs helper, launcher and sudoers (protocol 3)
   ```
3. **Repo/worktree ACLs** — strip the old recursive+default grant, then let dispatch grant per tree:
   ```bash
   setfacl -R -x u:orca-worker /home/orca/orca/workspaces
   setfacl -k /home/orca/orca/workspaces
   # dispatch applies: setfacl -m u:orca-worker:rwx <checkout>
   #                  setfacl -d -m u:orca-worker:rwx <checkout>
   #                  (never on parent workspaces/; never recursive on .git)
   ```
4. **Prove FS denial before enabling**
   ```bash
   sudo -u orca-worker cat /home/orca/.orca-bridge-tokens.json          # must fail
   sudo -u orca-worker cat /home/orca/.orca-bridge-sender-pins.json      # must fail
   sudo -u orca-worker cat /home/orca/.config/orca/orca-runtime.json     # must fail
   ```
5. **Enable + restart (owner window)**
   ```bash
   # /etc/orca-mcp/env contains ORCA_BRIDGE_WORKER_ISOLATION=1 and friends
   sudo systemctl daemon-reload
   sudo systemctl restart orca-bridge.service   # OWNER only
   ```
6. **Smoke**
   - `action=health` verbose → `isolation.workerUid.enabled === true`, `perDispatchUid === false`
   - Dispatch a throwaway worker; on the host: `ps -o user,pid,cmd -C grok` (or omp) shows `orca-worker`
   - From that worker uid: secret cats still fail
   - Coordinator path: **dispatch → worker_done → release** (not only "secrets unreadable")
   - Isolated `agent: omp` that lands in bash must return `stage: agent-tui` / `fake_worker_done`, never a successful template `worker_done`
   - Release close is `terminal close --terminal <handle> --json` (no `--tab`); `tab_not_found` is already gone

## Commit model (994 write / 997 commit)

uid **994** may write checkout files. uid **997** commits. Do not add 994 to group `orca`. Do not run git hooks as 997 by letting 994 replace `.git`.

After isolated worktree create the bridge:

1. Asserts `checkout/.git` is a regular file whose contents are exactly `gitdir: <abs-repo>/.git/worktrees/<name>`
2. Strips the worker named ACL from `.git`, `chmod 0444` the pointer, `chmod 1775` (sticky) the checkout
3. Grants `u:orca-worker:rwx` (named + default) on that checkout only

Coordinator recipe (library: `lib/isolated-git.mjs` `commitNamedPaths`):

```text
assertSafeGitdir(checkout, expectedGitdir)
git -C checkout add -- <named paths only>
git -C checkout diff --cached          # returned to the caller
git -C checkout -c user.name=… -c user.email=… commit -m <msg>
```

Refuse an empty path list, `.git`, `..`, absolute paths outside the checkout, `git add -A` / `.` / `*`. Hostile *file content* that 997 then commits is an accepted residual.

## Signed stores (v2) on deploy

0.3.6 verifies **only** envelope `v: 2` with integer `n` / `ts`. A 997 principal who restores an older file with a still-valid MAC is rejected as `stale`.

**Before starting a 0.3.6 bridge** (bridge **stopped**): re-run the migrator so existing v1 envelopes are re-signed as v2. Runtime load does **not** auto-migrate.

```bash
sudo systemctl stop orca-bridge.service
setpriv --reuid=orca --regid=orca --groups orca-bridge-signer \
  env HOME=/home/orca \
      ORCA_BRIDGE_STORE_SIGNER_SOCKET=/run/orca-bridge/store-signer.sock \
  node /opt/orca-mcp/scripts/migrate-store-signatures.mjs
# then start 0.3.6
```

Do not run this on a live box from this closeout — it is a deploy step for the owner.

Rollback: set `ORCA_BRIDGE_WORKER_ISOLATION=0` (or remove), restart bridge; agents return to same-uid launch. Leave the `orca-worker` account in place.

## Mac (backup contour) — cost, not this PR’s apply

| Item | Cost |
| --- | --- |
| Separate user | Create `orca-worker` via Directory Utility / `sysadminctl` or a dedicated managed user |
| LaunchAgent | Bridge remains a **per-user** LaunchAgent under the bridge account; there is no system-wide setuid path as clean as Linux sudoers |
| Drop mechanism | Prefer a small `launchctl asuser` / `sudo -u` wrapper analogous to Linux; GUI/TUI agents often need the bridge user’s bootstrap namespace — **expect extra bring-up** |
| Secrets | Same 0600 files under the bridge HOME; ensure worker home ≠ bridge home |
| This PR | Ships Linux unit comments + installer. **Does not touch the backup Mac.** |

## Env reference

| Variable | Meaning |
| --- | --- |
| `ORCA_BRIDGE_WORKER_ISOLATION=1` | Opt-in |
| `ORCA_BRIDGE_WORKER_USER` | Default `orca-worker` |
| `ORCA_BRIDGE_WORKER_UID` | Numeric uid (health + tests) |
| `ORCA_BRIDGE_WORKER_LAUNCH_WRAPPER` | Default `/usr/local/lib/orca-mcp/orca-omp-as-worker.sh` |
| `ORCA_BRIDGE_WORKER_HMAC_SECRET` | Capability HMAC (do not reuse master token long-term) |
| `ORCA_BRIDGE_WORKER_REAL_AGENT` | Default real binary name (`omp`) |

## Tests

```bash
npm test   # includes lib/worker-isolation.test.mjs
```

- Hermetic FS classify + attack catalogue with argv gate treated as disabled  
- PRE-FIX baseline assertion: same uid ⇒ catalogue attacks still pass  
- Optional live disposable `useradd` + `setpriv` proof under an isolated HOME (never writes live `~/.orca-bridge*`)

## Follow-up (explicitly unshipped)

Per-dispatch / DynamicUser uids stay **unshipped**. NAS-259 closed as per-worktree ACL, not a uid pool. `perDispatchUid` remains `false`.
