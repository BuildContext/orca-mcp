#!/usr/bin/env bash
# Launch wrapper for an isolated TUI agent (runs as the bridge account).
#
# Installed root:root 0755 at /usr/local/lib/orca-mcp/orca-omp-as-worker.sh.
# The bridge builds exactly:
#   orca-omp-as-worker.sh --gen <G> --launch-id <L> --task-id <T> -- omp|grok
#
# It waits until the seed helper has committed launch L (receipt-free: it reads
# the root-owned launch state), cancels the launch if the commit does not come
# in time, and only then execs
#   sudo -n -u orca-worker -- /usr/local/lib/orca-mcp/orca-worker-exec ...
# which re-checks the commit as uid 994 before starting the agent. It never
# runs the agent itself and never runs as root. Logic: orca_seed.py `wrapper`.
set -euo pipefail
if [[ "$(id -u)" -eq 0 ]]; then
  echo "orca-omp-as-worker: refusing to run as root" >&2
  exit 77
fi
exec /usr/bin/python3 -IS /usr/local/lib/orca-mcp/orca_seed.py wrapper "$@"
