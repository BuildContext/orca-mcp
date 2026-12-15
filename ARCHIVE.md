# ARCHIVE: full seed-helper isolation (protocol 3). Do not merge

**Status: archived. Do not merge.** This branch is kept in case the work is
useful later. It is not going into the repository in this form.

- Branch: `archive/seed-helper-full` (was `fix/seed-helper`)
- Implementation commit: `21056f4`, based on `941f877`
- Tag: `archive/seed-helper-full-v1` (on the commit that adds this file)
- Design note: `docs/design/seed-helper.md` (design v11 plus follow-up
  sections for implementation reviews 1–4)

## What this is

A full implementation of worker-credential isolation for Linux workers. It
fixes the seed race and the shared `current-cap.json`. It went through 21
design-review rounds and 5 implementation-review rounds with Astra.

## What it contains

- **Per-launch worker access.** Each launch gets its own capability, tied to
  (generation, launch id) through a new root helper (`deploy/linux/orca_seed.py`).
  The launcher (`orca-worker-exec`) is the only path in the sudoers rules that
  can start a worker.
- **Serialized seed and purge.** One lock and one atomic commit per request.
  Each request's outcome can be answered again after a lost reply (receipts,
  plus a bounded history in the launch record). There is a new generation on
  every boot.
- **Final release.** Revocation can't be undone. The bridge either installs
  the capability or cancels the dispatch. Release and `await` advice is given
  only for dispatches the client and run verifiably own.
- **Safe cleanup of the shared credentials.** Operator `purge` refuses while
  any launch in the current generation is live, or while the state can't be
  verified.
- **Protection against untrusted local processes.** The worker uid can't
  write the bridge's state. The bridge and the launcher trust helper state only
  from root-owned paths, checked without following symlinks. The installer
  fences the bridge, drains workers, publishes an isolation marker, records a
  downgrade deadline, and turns sudoers back on only after it has checked the
  bridge's effective grants, including its groups. Rollback turns the grants
  off without needing `/var`. Locks between cooperating bridge processes are
  not a defence against a hostile process running as the same uid (see
  `docs/threat-model.md`).

## What is NOT verified

- **No real Linux host.** The installer, sudoers activation, the `cvtsudoers`
  group-policy check and the typed `busctl` read of `ExecStartEx` were tested
  only on fake data. The helper's tests run unprivileged with injected paths.
- **Round-5 fixes were not reviewed.** Astra did not review the fixes for
  implementation review 5.
- **No HTTP-level bridge tests (R4-17).** Missing: the relay's 503 on a failed
  readback, an ack arriving between the recovery text and Enter, and
  redelivery after ownership is lost. `server.mjs` does not expose these paths
  to tests.
- **Accepted trade-off.** A SIGKILL between the two sudoers renames can leave
  only the seed grant on, with the bridge stopped.

## Host requirements

- `cvtsudoers` (sudo ≥ 1.8.23) and `busctl` (systemd ≥ 240). The installer
  refuses to run without them.
- Fixed accounts: `orca` uid 997 (bridge), and `orca-worker` uid 994 / gid 994
  with home `/home/orca-worker`.
- A fixed bridge listen port (1–65535) and the isolation lines in
  `/etc/orca-mcp/env` (see `docs/runbooks/nas-255-worker-uid.md`).

## Why it was set aside

The change grew far too large for a narrow task: about 7.3k lines added
across 34 files, with a new root helper and an installer rework. Each review
round kept finding new edge cases. A separate, minimal PR will fix the seed
race instead. This branch stays as a reference for that PR and for any later
full isolation work.
