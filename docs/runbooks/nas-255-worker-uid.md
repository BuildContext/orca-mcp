# Linux worker isolation

Use this after setting up the [Linux service and store signer](../operations.md#linux). By default, dispatched agents run as the bridge user. Enabling isolation moves them to a dedicated account so the bridge can keep credentials and signed state private.

**All isolated workers share one account.** Worktree ACLs limit where this account can write. Concurrent workers can still reach one another's accessible checkouts. See the [threat model](../threat-model.md).

## Enable isolation

1. Finish active work and stop the bridge. Review the [installer](../../deploy/linux/install-worker-uid.sh), its wrappers and sudoers files, then run it from the checkout.

   ```bash
   sudo systemctl stop orca-bridge.service
   sudo ./deploy/linux/install-worker-uid.sh
   ```

2. Merge `/etc/orca-mcp/worker-isolation.env` into `/etc/orca-mcp/env` (mode `600`). Generate a separate secret with `openssl rand -hex 32` and set `ORCA_BRIDGE_WORKER_HMAC_SECRET`. Keep it distinct from the bridge token.

3. Check that `orca-worker` belongs to neither `orca` nor `orca-bridge-signer`. Review any inherited ACLs on the workspace parent and remove old blanket grants to the worker. Dispatch grants access on each checkout. Avoid recursive ACLs on the shared Git directory.

4. Verify the following files exist under the bridge account before testing permissions. Each check must return a nonzero exit code. Test readability without printing secrets.

   ```bash
   sudo -u orca-worker test -r /home/orca/.orca-bridge-tokens.json
   sudo -u orca-worker test -r /home/orca/.orca-bridge-sender-pins.json
   sudo -u orca-worker test -r /home/orca/.config/orca/orca-runtime.json
   ```

5. Start the bridge with `sudo systemctl start orca-bridge.service`. Call `health` with `verbose: true`. Verify `isolation.workerUid.enabled` is true and `perDispatchUid` is false. Dispatch a test worker, confirm the agent process runs as `orca-worker`, then await `worker_done` and release the worker.

## Worktree permissions

The bridge creates a worktree and launches the agent through the [worker wrapper](../../deploy/linux/orca-omp-as-worker.sh). The bridge retains access to the Orca runtime and handles dispatch, coordination and cleanup. The worker uses a per-dispatch capability file in `/run/orca-mcp/worker-caps/`.

The worker edits checkout files. The bridge account commits reviewed paths. The checkout's `.git` pointer must be a regular file pointing to the expected Git worktree directory. The bridge removes worker permissions from the pointer and uses mode `0444` on the file and sticky mode `1775` on the checkout. See [gitdir checks](../../lib/gitdir-guard.mjs) and [named-path commits](../../lib/isolated-git.mjs).

## Release and rollback

When release closes a worker terminal, it requests removal of that dispatch's capability file. A copied token remains valid until expiration. If the close fails, check for `release_failed` and retry the close. Shared provider credentials remain on the worker account. Only when all workers have stopped, an operator can remove them with `sudo /usr/local/lib/orca-mcp/orca-seed-worker-creds purge`.

To disable isolation, finish active work, set `ORCA_BRIDGE_WORKER_ISOLATION=0` in the service environment and restart the bridge. New workers then run as the bridge user. Leave the worker account in place until you have reviewed its files and permissions.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `ORCA_BRIDGE_WORKER_ISOLATION=1` | Opt-in |
| `ORCA_BRIDGE_WORKER_USER` | Default `orca-worker` |
| `ORCA_BRIDGE_WORKER_UID` | Numeric uid (health + tests) |
| `ORCA_BRIDGE_WORKER_LAUNCH_WRAPPER` | Default `/usr/local/lib/orca-mcp/orca-omp-as-worker.sh` |
| `ORCA_BRIDGE_WORKER_HMAC_SECRET` | Independent HMAC secret for worker capabilities |
| `ORCA_BRIDGE_WORKER_REAL_AGENT` | Default real binary name (`omp`) |
