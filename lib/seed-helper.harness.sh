# Test harness for deploy/linux/orca-seed-worker-creds (lib/seed-helper.test.mjs).
# Usage: bash -c '. lib/seed-helper.harness.sh; <body>' harness <tmp root>
set -euo pipefail
T="$1"
id() { if [[ "${1:-}" == -u ]]; then echo "${FAKE_UID:-501}"; else command id "$@"; fi; }
# shellcheck source=/dev/null
source "$HELPER"
CAP_ROOT="$T/run"; CAPS="$CAP_ROOT/worker-caps"; STAGE="$CAP_ROOT/cap-stage"
HOME_CAP_DIR="$T/home/.orca-worker"; BRIDGE_UID=501
# Every path the helper touches points into the temp root.
BRIDGE_HOME="$T/bridge"; WORKER_HOME="$T/home"; SRC_AUTH="$T/bridge/.grok/auth.json"
DEST_DIR="$T/home/.grok"; DEST_AUTH="$DEST_DIR/auth.json"
chown() { :; }
install() { local last; for last in "$@"; do :; done; mkdir -p "$last"; }
stat() {
  case "$2" in
    %u) echo 501 ;;
    %a) echo 600 ;;
    %s) wc -c < "$3" | tr -d ' ' ;;
  esac
}
cap() { printf '{"v":1,"dispatchId":"%s","taskId":"%s","capability":"%s","bridgeOrigin":"http://127.0.0.1:8787","orchHelper":"/x"}\n' "$1" "$2" "$3"; }
ensure_dirs
