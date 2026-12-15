#!/usr/bin/env bash
# Worker isolation, protocol 3 — attended maintenance-window installer
# (docs/design/seed-helper.md §9).
#
#   sudo deploy/linux/install-worker-uid.sh --dry-run          validate only, change nothing
#   sudo deploy/linux/install-worker-uid.sh --confirm-bridge-v3 install (bridge package already v3)
#   sudo deploy/linux/install-worker-uid.sh --downgrade-check   may the old version be reinstalled yet?
#
# Order: validate everything (release, accounts, groups, the bridge unit's
# isolation environment) -> fence (stop the bridge, move both sudoers fragments
# aside) -> drain -> install -> clear older state -> initialize -> re-enable
# (sudoers checked with `sudo -l -U orca`) -> start the bridge.
# From the install step to the end (bridge start included), every failure or
# trappable signal leaves BOTH sudoers fragments disabled. One boundary: a
# SIGKILL between the two activation renames leaves the seed grant enabled but
# not the launcher grant (no worker can start) and the bridge stopped.
#
# Accounts are a fixed contract and are never created here:
#   orca         uid 997 (bridge)        orca-worker  uid 994, gid 994, home /home/orca-worker
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB_DIR=/usr/local/lib/orca-mcp
VAR_DIR=/var/lib/orca-mcp
HOLD_DIR="${VAR_DIR}/sudoers-hold"
UPGRADE_FILE="${VAR_DIR}/upgrade.json"
SUDOERS_WORKERS=/etc/sudoers.d/orca-mcp-workers
SUDOERS_SEED=/etc/sudoers.d/orca-mcp-seed-creds
TMPFILES_DST=/etc/tmpfiles.d/orca-mcp-worker-caps.conf
BRIDGE_UNIT=orca-bridge.service
BRIDGE_USER=orca BRIDGE_UID=997
WORKER_USER=orca-worker WORKER_UID=994 WORKER_GID=994 WORKER_HOME=/home/orca-worker
DOWNGRADE_AFTER_SEC=$(( 24 * 3600 + 600 ))   # v1 token lifetime + margin
DRAIN_SEC=60

MODE=""
NO_START=0
usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
  echo "Options: --dry-run | --confirm-bridge-v3 [--no-start] | --downgrade-check"
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) MODE=dry-run ;;
    --confirm-bridge-v3) MODE=install ;;
    --downgrade-check) MODE=downgrade-check ;;
    --no-start) NO_START=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 64 ;;
  esac
  shift
done
[[ -n "${MODE}" ]] || { usage; exit 64; }

say() { echo "install-worker-uid: $*"; }
die() { echo "install-worker-uid: ERROR $1" >&2; exit "${2:-1}"; }

[[ "$(id -u)" -eq 0 ]] || die "must run as root (attended)" 77

# The recorded cutover time: protocol exactly 3 and a positive integer epoch
# (never a boolean or a string). Fails on anything else.
upgrade_cutover() {
  /usr/bin/python3 -I - "${UPGRADE_FILE}" <<'PY'
import json, sys
try:
    with open(sys.argv[1]) as f:
        u = json.load(f)
except (OSError, ValueError):
    sys.exit(1)
ok = lambda v: isinstance(v, int) and not isinstance(v, bool)
if not isinstance(u, dict) or not ok(u.get("protocol")) or u["protocol"] != 3 \
        or not ok(u.get("cutoverAt")) or u["cutoverAt"] <= 0:
    sys.exit(1)
print(u["cutoverAt"])
PY
}

# --- downgrade check -------------------------------------------------------
if [[ "${MODE}" == downgrade-check ]]; then
  [[ -f "${UPGRADE_FILE}" ]] || die "no ${UPGRADE_FILE}: no protocol-3 cutover recorded" 66
  cutover="$(upgrade_cutover)" || die "${UPGRADE_FILE} is not a valid protocol-3 cutover record; downgrade refused" 73
  now="$(date +%s)"
  allowed=$(( cutover + DOWNGRADE_AFTER_SEC ))
  if (( now < allowed )); then
    die "downgrade refused until $(date -d "@${allowed}" 2>/dev/null || echo "epoch ${allowed}"): pre-upgrade v1 tokens may still be valid ($(( allowed - now )) s left)" 73
  fi
  say "downgrade allowed: every pre-upgrade v1 token has expired"
  exit 0
fi

# --- 1. validate the whole release before any change -----------------------
FILES=(orca-seed-worker-creds orca_seed.py orca-worker-exec orca-omp-as-worker.sh orca-worker-orch.sh
       orca-as-worker orca-mcp-workers.sudoers orca-mcp-seed-creds.sudoers tmpfiles-orca-mcp-worker-caps.conf)
for f in "${FILES[@]}"; do
  [[ -f "${SCRIPT_DIR}/${f}" && ! -L "${SCRIPT_DIR}/${f}" ]] || die "release file missing or a symlink: ${f}" 66
done
for f in orca-seed-worker-creds orca-omp-as-worker.sh orca-worker-orch.sh orca-as-worker; do
  bash -n "${SCRIPT_DIR}/${f}" || die "bash -n failed: ${f}" 65
done
pyc="$(mktemp -d)"
trap 'rm -rf "${pyc}"' EXIT
for f in orca_seed.py orca-worker-exec; do
  /usr/bin/python3 -IS -c 'import py_compile,sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)' \
    "${SCRIPT_DIR}/${f}" "${pyc}/${f}.pyc" || die "python compile failed: ${f}" 65
done
for f in orca-mcp-workers.sudoers orca-mcp-seed-creds.sudoers; do
  visudo -cqf "${SCRIPT_DIR}/${f}" || die "visudo rejected ${f}" 65
done
command -v cvtsudoers >/dev/null || die "cvtsudoers (sudo >= 1.8.23) is required to check group grants" 69
command -v busctl >/dev/null || die "busctl (systemd >= 240) is required to read the unit's typed ExecStart" 69

pw_field() { getent passwd "$1" | cut -d: -f"$2"; }
[[ "$(pw_field "${BRIDGE_USER}" 3)" == "${BRIDGE_UID}" ]] || die "account ${BRIDGE_USER} must exist with uid ${BRIDGE_UID}" 70
[[ "$(pw_field "${WORKER_USER}" 3)" == "${WORKER_UID}" ]] || die "account ${WORKER_USER} must exist with uid ${WORKER_UID} (this installer never creates it)" 70
[[ "$(pw_field "${WORKER_USER}" 4)" == "${WORKER_GID}" ]] || die "account ${WORKER_USER} must have primary gid ${WORKER_GID}" 70
[[ "$(pw_field "${WORKER_USER}" 6)" == "${WORKER_HOME}" ]] || die "account ${WORKER_USER} must have home ${WORKER_HOME}" 70
[[ "$(getent group "${WORKER_GID}" | cut -d: -f1)" == "${WORKER_USER}" ]] || die "gid ${WORKER_GID} must be the group ${WORKER_USER}" 70
# Groups the bridge really runs with: the account's (primary included) plus
# the unit's Group= and SupplementaryGroups= (orca-bridge-signer). The worker
# may share none of them, and never the signer group.
# Every inventory query must succeed: a failed one is never an empty list.
gid_of() { getent group "$1" | cut -d: -f3; }
systemctl cat "${BRIDGE_UNIT}" >/dev/null 2>&1 || die "unit ${BRIDGE_UNIT} not found" 70
ids_bridge="$(id -G "${BRIDGE_USER}")" || die "cannot list the groups of ${BRIDGE_USER}" 70
ids_worker="$(id -G "${WORKER_USER}")" || die "cannot list the groups of ${WORKER_USER}" 70
unit_group="$(systemctl show -p Group --value "${BRIDGE_UNIT}")" || die "cannot read Group= of ${BRIDGE_UNIT}" 70
unit_supp="$(systemctl show -p SupplementaryGroups --value "${BRIDGE_UNIT}")" || die "cannot read SupplementaryGroups= of ${BRIDGE_UNIT}" 70
bridge_gids=" ${ids_bridge} "
for gname in ${unit_group} ${unit_supp}; do
  gid="$(gid_of "${gname}")"
  [[ -n "${gid}" ]] || die "bridge unit names unknown group ${gname}" 70
  bridge_gids+="${gid} "
done
signer_gid="$(gid_of orca-bridge-signer || true)"
[[ -n "${signer_gid}" ]] && bridge_gids+="${signer_gid} "
worker_gids=" ${ids_worker} "
for g in ${worker_gids}; do
  [[ "${bridge_gids}" == *" ${g} "* ]] && die "${WORKER_USER} shares group ${g} with the bridge (account or unit groups)" 70
done
say "release, accounts and groups validated"

# Facts about the unit as systemd will run it, read by one validator that
# queries systemctl itself (environment values never appear in any argv):
#   USER <User=>  SERVER <resolved server.mjs>  PORT <listen port>  ENV <missing line>
unit_facts() {
  /usr/bin/python3 -I - "${BRIDGE_UNIT}" "${WORKER_USER}" "${WORKER_UID}" "${LIB_DIR}/orca-omp-as-worker.sh" <<'PY'
import json, os, re, shlex, subprocess, sys
unit, user, uid, wrapper = sys.argv[1:]
def show(prop):
    r = subprocess.run(["systemctl", "show", "-p", prop, "--value", unit], capture_output=True, text=True)
    if r.returncode != 0:
        print("FAIL cannot read %s= of %s" % (prop, unit)); sys.exit(0)
    return r.stdout.strip()
print("USER %s" % (show("User") or "root"))
# "+", "!" and "!!" make systemd ignore User= (or its setuid) for that command:
# the server must run with exactly the unit's credentials, from one ExecStart.
# Read the typed D-Bus value (path, argv, flags), never systemctl's text form.
def bus(*args):
    r = subprocess.run(["busctl", "--json=short", *args], capture_output=True, text=True)
    if r.returncode != 0:
        print("FAIL busctl %s failed: %s" % (args[0], r.stderr.strip())); sys.exit(0)
    try:
        return json.loads(r.stdout)
    except ValueError:
        print("FAIL busctl %s gave no JSON" % args[0]); sys.exit(0)
obj = bus("call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager", "LoadUnit", "s", unit)
if obj.get("type") != "o" or not isinstance(obj.get("data"), list) or len(obj["data"]) != 1 \
        or not isinstance(obj["data"][0], str):
    print("FAIL cannot resolve the D-Bus object of %s" % unit); sys.exit(0)
ex = bus("get-property", "org.freedesktop.systemd1", obj["data"][0], "org.freedesktop.systemd1.Service", "ExecStartEx")
data = ex.get("data")
if not str(ex.get("type", "")).startswith("a(sasas") or not isinstance(data, list):
    print("FAIL ExecStartEx of %s has an unexpected type" % unit); sys.exit(0)
if len(data) != 1:
    print("FAIL %s must have exactly one ExecStart= (found %d)" % (unit, len(data))); sys.exit(0)
entry = data[0]
if not (isinstance(entry, list) and len(entry) >= 3 and isinstance(entry[0], str)
        and isinstance(entry[1], list) and all(isinstance(a, str) for a in entry[1])
        and isinstance(entry[2], list) and all(isinstance(f, str) for f in entry[2])):
    print("FAIL cannot parse ExecStartEx of %s" % unit); sys.exit(0)
flags = set(entry[2])
bad = flags - {"ignore-failure", "no-env-expand"}
if bad:
    print("FAIL ExecStart= of %s uses a privilege or unknown prefix (%s); remove +, ! or !! so User= applies"
          % (unit, " ".join(sorted(bad)))); sys.exit(0)
argv = [entry[0]] + list(entry[1])
server = ""
for tok in argv:
    if tok.startswith("/"):
        real = os.path.realpath(tok)
        if os.path.basename(real) == "server.mjs":
            server = real
            break
print("SERVER %s" % server)
# systemd order: Environment=, then EnvironmentFile= (overrides it), then UnsetEnvironment=.
env = {}
for item in shlex.split(show("Environment")):
    if "=" in item:
        k, v = item.split("=", 1); env[k] = v
for path in re.findall(r"(\S+) \(ignore_errors=(?:yes|no)\)", show("EnvironmentFiles")):
    try:
        with open(path.lstrip("-")) as f:
            for line in f:
                line = line.strip()
                if not line or line[0] in "#;" or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                v = v.strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                    v = v[1:-1]
                env[k.strip()] = v
    except OSError as e:
        print("ENV <cannot read %s: %s>" % (path, e.strerror))
for item in shlex.split(show("UnsetEnvironment")):
    k = item.split("=", 1)[0]
    if "=" not in item or env.get(k) == item.split("=", 1)[1]:
        env.pop(k, None)
# Port with the server's precedence: --port, then PORT, then 8787.
port = "8787"
if "--port" in argv and argv.index("--port") + 1 < len(argv):
    port = argv[argv.index("--port") + 1]
elif env.get("PORT"):
    port = env["PORT"]
print("PORT %s" % port)
want = {"ORCA_BRIDGE_WORKER_ISOLATION": "1", "ORCA_BRIDGE_WORKER_USER": user,
        "ORCA_BRIDGE_WORKER_UID": uid, "ORCA_BRIDGE_WORKER_LAUNCH_WRAPPER": wrapper}
for k, v in want.items():
    if env.get(k) != v:
        print("ENV %s=%s" % (k, v))
secret = env.get("ORCA_BRIDGE_WORKER_HMAC_SECRET", "")
if len(secret) < 32 or secret == env.get("ORCA_BRIDGE_TOKEN"):
    print("ENV ORCA_BRIDGE_WORKER_HMAC_SECRET=<openssl rand -hex 32; never ORCA_BRIDGE_TOKEN>")
PY
}
facts="$(unit_facts)" || die "cannot read the facts of ${BRIDGE_UNIT}" 70
fail="$(sed -n 's/^FAIL //p' <<<"${facts}")"
[[ -z "${fail}" ]] || die "${fail}" 70
unit_user="$(sed -n 's/^USER //p' <<<"${facts}")"
[[ "${unit_user}" == "${BRIDGE_USER}" || "${unit_user}" == "${BRIDGE_UID}" ]] ||
  die "${BRIDGE_UNIT} runs as User=${unit_user}; it must run as ${BRIDGE_USER} (uid ${BRIDGE_UID})" 70
server_js="$(sed -n 's/^SERVER //p' <<<"${facts}")"
[[ -n "${server_js}" && -f "${server_js}" ]] || die "cannot identify the server.mjs that ${BRIDGE_UNIT} starts" 70
server_dir="$(dirname "${server_js}")"
if [[ ! -f "${server_dir}/lib/isolated-launch.mjs" ]] || ! grep -q "createIsolatedLauncher" "${server_js}"; then
  die "${server_js} is not a protocol-3 bridge; deploy the v3 bridge package first" 70
fi
say "bridge package at ${server_dir} is protocol-3 aware; unit runs as ${unit_user}"
BRIDGE_PORT="$(sed -n 's/^PORT //p' <<<"${facts}")"
if ! [[ "${BRIDGE_PORT}" =~ ^[0-9]+$ ]] || (( BRIDGE_PORT < 1 || BRIDGE_PORT > 65535 )); then
  die "the bridge listen port must be 1-65535 (got '${BRIDGE_PORT}'); workers need a fixed relay address" 70
fi

# The bridge must come up with isolation on, or workers would run as the bridge account.
ENV_OK=0
if [[ "${MODE}" != downgrade-check ]]; then
  missing="$(sed -n 's/^ENV //p' <<<"${facts}")"
  if [[ -z "${missing}" ]]; then
    ENV_OK=1
  else
    say "the ${BRIDGE_UNIT} environment (/etc/orca-mcp/env) does not enable isolation; it needs:"
    # shellcheck disable=SC2001
    echo "${missing}" | sed 's/^/    /'
    if [[ "${MODE}" == install && "${NO_START}" -eq 0 ]]; then
      die "nothing changed: add these lines, then run again (or use --no-start and fix it before starting the bridge)" 78
    fi
  fi
fi

# A process whose status cannot be read while its /proc entry still exists is
# reported (and so blocks): a scan we cannot complete never counts as empty.
proc_uids() { awk '/^Uid:/ {print $2, $3, $4, $5; f=1} END {exit !f}' "$1/status" 2>/dev/null; }
# Exempt only this installer's own process chain (by pid, never by name).
SELF_PIDS=" "
_p=$$
while [[ "${_p}" =~ ^[0-9]+$ && "${_p}" -gt 1 ]]; do
  SELF_PIDS+="${_p} "
  _p="$(awk '{print $4}' "/proc/${_p}/stat" 2>/dev/null || echo 0)"
done
is_self() { [[ "${SELF_PIDS}" == *" $1 "* || "$1" == "${BASHPID}" ]]; }
# cmdline of a live pid, or failure (an unreadable live entry blocks).
proc_cmd() {
  local c
  if ! c="$(tr '\0' ' ' < "$1/cmdline" 2>/dev/null)"; then
    [[ -d "$1" ]] && return 1
  fi
  printf '%s' "${c}"
}
# The store signer (another account) runs from the same package: exempt only
# its exact main process.
SIGNER_PID="$(systemctl show -p MainPID --value orca-bridge-store-signer.service 2>/dev/null || echo 0)"

bridge_procs() {
  local p cmd uids
  [[ -r /proc/self/status ]] || { echo "/proc unreadable"; return; }
  for p in /proc/[0-9]*; do
    is_self "${p#/proc/}" && continue
    if ! uids="$(proc_uids "${p}")"; then
      [[ -d "${p}" ]] && echo "${p#/proc/} status unreadable"
      continue
    fi
    if ! cmd="$(proc_cmd "${p}")"; then
      echo "${p#/proc/} cmdline unreadable"
      continue
    fi
    # Anything running as the bridge account, any server.mjs, or any process
    # naming the bridge package (package-bin starts under another account).
    if [[ " ${uids} " == *" ${BRIDGE_UID} "* ]] || [[ "${cmd}" == *server.mjs* ]] ||
       [[ "${cmd}" == *"${server_dir}/"* || "${cmd}" == *"/orca-mcp "* || "${cmd}" == *"/orca-mcp" ]]; then
      if [[ "${p#/proc/}" == "${SIGNER_PID}" && " ${uids} " != *" ${BRIDGE_UID} "* ]]; then
        continue  # the store signer's own main process, not a bridge
      fi
      echo "${p#/proc/} uids=[${uids}] ${cmd}"
    fi
  done
  # Whatever the process looks like, nothing may listen on the bridge port.
  if command -v ss >/dev/null 2>&1; then
    local l
    l="$(ss -Hltn "sport = :${BRIDGE_PORT}" 2>/dev/null)" || { echo "cannot list listeners"; return; }
    [[ -z "${l}" ]] || echo "listener on :${BRIDGE_PORT}: ${l}"
  else
    echo "ss not available: cannot prove nothing listens on :${BRIDGE_PORT}"
  fi
}

worker_procs() {
  local p cmd uids
  [[ -r /proc/self/status ]] || { echo "/proc unreadable"; return; }
  for p in /proc/[0-9]*; do
    is_self "${p#/proc/}" && continue
    if ! uids="$(proc_uids "${p}")"; then
      [[ -d "${p}" ]] && echo "${p#/proc/} status unreadable"
      continue
    fi
    if ! cmd="$(proc_cmd "${p}")"; then
      echo "${p#/proc/} cmdline unreadable"
      continue
    fi
    if [[ " ${uids} " == *" ${WORKER_UID} "* ]] ||
       [[ "${cmd}" == *orca-seed-worker-creds* || "${cmd}" == *orca_seed.py* || "${cmd}" == *orca-worker-exec* ||
          "${cmd}" == *orca-omp-as-worker* || "${cmd}" == *"-u ${WORKER_USER}"* ]]; then
      echo "${p#/proc/} uids=[${uids}] ${cmd}"
    fi
  done
}

if [[ "${MODE}" == dry-run ]]; then
  say "dry run: would fence ${BRIDGE_UNIT} and ${SUDOERS_WORKERS} ${SUDOERS_SEED}, drain, install into ${LIB_DIR}, clear older state, run seed, re-enable sudoers"
  b="$(bridge_procs)"; [[ -z "${b}" ]] || { say "bridge processes now:"; echo "${b}"; }
  w="$(worker_procs)"; [[ -z "${w}" ]] || { say "worker processes now:"; echo "${w}"; }
  exit 0
fi

# --- 2. fence ----------------------------------------------------------------
STOPPED_UNIT=0
if systemctl is-active --quiet "${BRIDGE_UNIT}"; then
  STOPPED_UNIT=1
fi
if systemctl cat "${BRIDGE_UNIT}" >/dev/null 2>&1; then
  systemctl stop "${BRIDGE_UNIT}" || die "could not stop ${BRIDGE_UNIT}; nothing changed" 75
  if systemctl is-active --quiet "${BRIDGE_UNIT}"; then
    die "${BRIDGE_UNIT} is still active after stop; nothing changed" 75
  fi
fi
restart_bridge() { [[ "${STOPPED_UNIT}" -eq 1 && "${NO_START}" -eq 0 ]] && systemctl start "${BRIDGE_UNIT}" || true; }
others="$(bridge_procs)"
if [[ -n "${others}" ]]; then
  echo "${others}" >&2
  restart_bridge
  die "another bridge process is running (a run.sh watchdog?); stop it and run again" 75
fi
# Effective grants of the bridge account, one "(runas) TAGS: command" per line
# (sudo may merge commands with ", "). Fails unless sudo answered for the user.
bridge_grants() {
  local out
  out="$(sudo -l -U "${BRIDGE_USER}" 2>&1)" || true
  if [[ "${out}" != *"may run the following"* && "${out}" != *"not allowed to run sudo"* ]]; then
    echo "sudo -l -U ${BRIDGE_USER} gave no answer: ${out}" >&2
    return 1
  fi
  printf '%s\n' "${out}" | awk '/^[[:space:]]*\(/ {
    sub(/^[[:space:]]+/, ""); gsub(/[[:space:]]+/, " ");
    i = index($0, ": "); if (i == 0) { print; next }
    head = substr($0, 1, i + 1); n = split(substr($0, i + 2), cmds, /, /);
    for (k = 1; k <= n; k++) print head cmds[k] }' | sort
}

# Grants to any group the bridge runs with. "sudo -l -U" sees only the
# account's groups from the group database, not the unit's Group= or
# SupplementaryGroups= (orca-bridge-signer), so the whole policy, includes
# and aliases resolved, is read with cvtsudoers. Prints one line per rule
# that names one of the groups; fails unless the policy could be read.
group_grants() {
  local json
  json="$(cvtsudoers -f json /etc/sudoers 2>/dev/null)" || { echo "cvtsudoers could not read the sudo policy" >&2; return 1; }
  /usr/bin/python3 -I -c '
import json, sys
names = set()
for spec in sys.argv[1].split():
    name, gid = spec.split(":")
    name = name.lower()  # sudoers matches group names case-insensitively by default
    names |= {name, "%" + name, "#" + gid, "%#" + gid}
pol = json.loads(sys.stdin.read())
aliases = pol.get("User_Aliases", {}) or {}
def hit(entry, seen):
    if not isinstance(entry, dict):
        return True                     # unknown shape: never assume harmless
    for key, val in entry.items():
        if key == "negated":
            continue
        if key == "useralias":
            if val in seen:
                continue
            members = aliases.get(val)
            if members is None:
                return True
            if any(hit(m, seen | {val}) for m in members):
                return True
        elif key in ("usergroup", "nonunixgroup", "usergid", "nonunixgid"):
            v = str(val).lstrip("%").lower()
            if key.endswith("gid") and not v.startswith("#"):
                v = "#" + v
            if v in names:
                return True
        elif key != "username" or (isinstance(val, str) and val.startswith("%")):
            return True                 # unknown member type or a group spelled as a name
    return False
for spec in pol.get("User_Specs", []) or []:
    if any(hit(u, frozenset()) for u in spec.get("User_List", []) or []):
        print(json.dumps(spec, sort_keys=True))
' "${GROUP_SPECS}" <<<"${json}"
}
GROUP_SPECS=""
for g in ${bridge_gids}; do
  GROUP_SPECS+=" $(getent group "${g}" | cut -d: -f1):${g}"
done

FENCED=()
unfence() {
  local frag
  for frag in "${FENCED[@]}"; do
    [[ -e "${frag}.fenced" ]] && mv -f "${frag}.fenced" "${frag}"
  done
  return 0
}
# Fence phase: any failure or signal restores exactly what was moved.
fence_failed() {
  trap - ERR INT TERM HUP
  unfence; restart_bridge
  echo "install-worker-uid: ERROR while fencing; nothing was installed (fragments and bridge restored)" >&2
  exit 75
}
trap fence_failed ERR INT TERM HUP
for frag in "${SUDOERS_WORKERS}" "${SUDOERS_SEED}"; do
  if [[ -e "${frag}" ]]; then
    FENCED+=("${frag}")
    # Same directory, same filesystem: sudo ignores names that contain a dot.
    mv -f "${frag}" "${frag}.fenced"
  fi
done
# The fence holds only if nothing else still grants the bridge account a way
# to run as root or as the worker (a site fragment, an older file name).
if ! pre_grants="$(bridge_grants)" || ! pre_group="$(group_grants)"; then
  unfence; restart_bridge
  die "cannot verify that ${BRIDGE_USER} lost its sudo grants; nothing was installed (fragments restored)" 75
fi
if [[ -n "${pre_grants}" ]]; then
  echo "${pre_grants}" >&2
  unfence; restart_bridge
  die "${BRIDGE_USER} still has sudo grants outside ${SUDOERS_WORKERS} and ${SUDOERS_SEED}; the bridge account may have no other grant. Remove them and run again (fragments restored)" 75
fi
if [[ -n "${pre_group}" ]]; then
  echo "${pre_group}" >&2
  unfence; restart_bridge
  die "the sudo policy grants a group the bridge runs with (account, Group=, SupplementaryGroups= or orca-bridge-signer); remove those rules and run again (fragments restored)" 75
fi
say "fenced: bridge stopped, sudoers fragments disabled in place, no other grant for ${BRIDGE_USER} or its groups"

# --- 3. drain ----------------------------------------------------------------
left=""
for _ in $(seq 1 "${DRAIN_SEC}"); do
  left="$(worker_procs)"
  [[ -z "${left}" ]] && break
  sleep 1
done
if [[ -n "${left}" ]]; then
  echo "${left}" >&2
  unfence
  restart_bridge
  die "workers or helper calls still running after ${DRAIN_SEC}s; nothing was installed (fragments and bridge restored)" 75
fi
say "drained"

trap - ERR INT TERM HUP
# --- 4..7: from here every failure keeps both fragments disabled -------------
stay_fenced() {
  local rc=$? frag left
  trap - ERR INT TERM HUP
  # Disable on the sudoers filesystem itself (a dotted name is ignored), each
  # attempted independently; archiving to ${HOLD_DIR} is only best effort and
  # never decides whether the grant is gone (/var may be read-only or full).
  for frag in "${SUDOERS_WORKERS}" "${SUDOERS_SEED}"; do
    [[ -e "${frag}" ]] && { mv -f "${frag}" "${frag}.failed" || rm -f "${frag}" || true; }
  done
  for frag in "${SUDOERS_WORKERS}" "${SUDOERS_SEED}"; do
    [[ -e "${frag}.failed" ]] && { mv -f "${frag}.failed" "${HOLD_DIR}/$(basename "${frag}").failed" 2>/dev/null || true; }
  done
  left="$(bridge_grants 2>&1)" || left="sudo gave no answer"
  if ! gleft="$(group_grants 2>&1)"; then gleft="the sudo policy could not be read"; fi
  [[ -n "${gleft}" ]] && left+=$'\n'"group grants: ${gleft}"
  left="${left#$'\n'}"
  if [[ -e "${SUDOERS_WORKERS}" || -e "${SUDOERS_SEED}" || -n "${left}" ]]; then
    echo "install-worker-uid: ERROR partial install (exit ${rc}) AND the bridge account may still hold sudo grants:" >&2
    echo "${left}" >&2
    echo "install-worker-uid: remove ${SUDOERS_WORKERS} and ${SUDOERS_SEED} by hand before starting ${BRIDGE_UNIT}." >&2
    exit 79
  fi
  echo "install-worker-uid: ERROR partial install (exit ${rc}); both sudoers fragments are disabled (verified: ${BRIDGE_USER} and its groups have no grant). Fix the cause and run again." >&2
  exit 78
}
trap stay_fenced ERR
# An interruption is a failure too (SIGKILL cannot be trapped: see the
# activation order below for what that leaves).
trap 'false; stay_fenced' INT TERM HUP

# Before anything is replaced: the bridge refuses to dispatch with isolation
# off from now on (also after an interrupted install).
install -d -m 0755 -o root -g root "${VAR_DIR}"
install -d -m 0700 -o root -g root "${HOLD_DIR}"
# A valid marker is left untouched (never unlinked, not even briefly); a
# missing one is published atomically (temp, fsync, rename, fsync dir).
/usr/bin/python3 -I - "${VAR_DIR}" isolation-required <<'PY'
import os, stat, sys
d = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
name = sys.argv[2]
try:
    st = os.stat(name, dir_fd=d, follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
        sys.exit("%s/%s exists but is not a root-owned regular file; remove it and run again" % (sys.argv[1], name))
    # Left in place, but made durable: an earlier run may have stopped
    # between its rename and the directory sync.
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d)
    os.fsync(fd); os.close(fd)
    os.fsync(d)
    sys.exit(0)
except FileNotFoundError:
    pass
tmp = ".%s.%d" % (name, os.getpid())
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=d)
os.fchmod(fd, 0o644); os.fsync(fd); os.close(fd)
os.rename(tmp, name, src_dir_fd=d, dst_dir_fd=d)
os.fsync(d)
PY

# Repair or migration, decided positively: 0 = protocol-3 state present
# (repair), 1 = positively legacy (no current.json, or another protocol),
# anything else = cannot tell -> stop without deleting anything. No pre-v3
# release ever wrote current.json, so only its absence is legacy.
probe=0
/usr/bin/python3 -I - /run/orca-mcp/state/current.json <<'PY' || probe=$?
import json, re, sys
try:
    with open(sys.argv[1]) as f:
        cur = json.load(f)
except FileNotFoundError:
    sys.exit(1)
except (OSError, ValueError):
    sys.exit(2)
def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)
if not isinstance(cur, dict) or not is_int(cur.get("protocol")):
    sys.exit(2)                                   # {} or a non-numeric protocol: not positively anything
if cur["protocol"] == 3:
    ok = isinstance(cur.get("gen"), str) and re.fullmatch(r"[0-9a-f]{32}", cur["gen"]) \
        and isinstance(cur.get("bootId"), str) and cur["bootId"]
    sys.exit(0 if ok else 2)                      # v3 only with an identified generation
sys.exit(2)                                       # no older release wrote this file
PY
case "${probe}" in
  0) REPAIR=1 ;;
  1) REPAIR=0 ;;
  *) echo "install-worker-uid: cannot tell whether /run/orca-mcp holds protocol-3 state" >&2; false ;;
esac
# Before the first replacement: every legacy-to-v3 transition records a new
# downgrade deadline, durably (file and directory synced), so an interrupted
# install still refuses an early downgrade. Only a repair of a running v3
# deployment keeps the recorded cutover time.
keep_cutover=1
if [[ "${REPAIR}" -eq 0 ]] || ! upgrade_cutover >/dev/null; then
  keep_cutover=0
fi
if [[ "${keep_cutover}" -eq 0 ]]; then
  /usr/bin/python3 -I - "${VAR_DIR}" "$(date +%s)" <<'PY'
import json, os, sys
d = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
tmp = ".upgrade.%d" % os.getpid()
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=d)
os.write(fd, (json.dumps({"protocol": 3, "cutoverAt": int(sys.argv[2])}) + "\n").encode())
os.fchmod(fd, 0o644); os.fsync(fd); os.close(fd)
os.rename(tmp, "upgrade.json", src_dir_fd=d, dst_dir_fd=d)
os.fsync(d)
PY
  say "cutover recorded in ${UPGRADE_FILE} (downgrade refused for 24 h 10 min)"
fi

put() { # src dst mode: temp name in the destination directory, then rename
  local tmp
  tmp="$(mktemp "$(dirname "$2")/.$(basename "$2").XXXXXX")"
  install -m "$3" -o root -g root "$1" "${tmp}"
  mv -f "${tmp}" "$2"
}

# 4. install
install -d -m 0755 -o root -g root "${LIB_DIR}"
put "${SCRIPT_DIR}/orca_seed.py" "${LIB_DIR}/orca_seed.py" 0644
put "${SCRIPT_DIR}/orca-seed-worker-creds" "${LIB_DIR}/orca-seed-worker-creds" 0755
put "${SCRIPT_DIR}/orca-worker-exec" "${LIB_DIR}/orca-worker-exec" 0755
put "${SCRIPT_DIR}/orca-omp-as-worker.sh" "${LIB_DIR}/orca-omp-as-worker.sh" 0755
put "${SCRIPT_DIR}/orca-worker-orch.sh" "${LIB_DIR}/orca-worker-orch.sh" 0755
put "${SCRIPT_DIR}/orca-as-worker" /usr/local/bin/orca 0755
put "${SCRIPT_DIR}/tmpfiles-orca-mcp-worker-caps.conf" "${TMPFILES_DST}" 0644
systemd-tmpfiles --create "${TMPFILES_DST}"
say "installed"

# 5. clear older state (the shared credential stays; only operator purge removes it).
# A re-run on a host already at protocol 3 (repair) keeps the current
# generation's requests and capabilities: the helper owns them.
if [[ "${REPAIR}" -eq 1 ]]; then
  say "protocol-3 state present: repair run, current requests and capabilities kept"
else
  find /run/orca-mcp/cap-stage -mindepth 1 -maxdepth 1 -delete
  find /run/orca-mcp/worker-caps -mindepth 1 -delete
fi
# Never follow a link the worker could have planted: open each directory with
# O_NOFOLLOW and unlink relative to it.
/usr/bin/python3 -I - "${WORKER_HOME}" "${WORKER_UID}" <<'PY'
import os, sys
F = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
wuid = int(sys.argv[2])
home = os.open(sys.argv[1], F)
try:
    h = os.fstat(home)
    if h.st_uid != wuid or h.st_mode & 0o022:
        sys.exit("%s: unexpected owner or mode" % sys.argv[1])
    try:
        d = os.open(".orca-worker", F, dir_fd=home)
    except FileNotFoundError:
        sys.exit(0)
    try:
        st = os.fstat(d)
        # The old helper created it worker-owned, 0700.
        if st.st_uid != wuid or st.st_mode & 0o077:
            sys.exit("%s/.orca-worker has an unexpected owner or mode" % sys.argv[1])
        os.unlink("current-cap.json", dir_fd=d)
    except FileNotFoundError:
        pass
    finally:
        os.close(d)
finally:
    os.close(home)
PY
say "older state cleared"

# 6. initialize (root, directly; no sudo involved)
"${LIB_DIR}/orca-seed-worker-creds" seed
/usr/bin/python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1])); sys.exit(0 if c.get("protocol")==3 else 1)' \
  /run/orca-mcp/state/current.json
say "helper initialized (protocol 3)"

# 7. re-enable
others="$(bridge_procs)"
if [[ -n "${others}" ]]; then
  echo "${others}" >&2
  false # a watchdog restarted a bridge: stay fenced
fi
# Both fragments are staged and checked first. Activation is ordered so that
# its only deciding step is the last rename: the seed fragment first (it alone
# starts no worker: the launcher grant is missing), then the workers fragment.
# The bridge stays stopped throughout, so nothing runs sudo as orca in
# between; a mismatch below, a signal, or any failure disables both again. A
# SIGKILL between the renames leaves only the seed grant and a stopped bridge;
# the next run fences it again.
declare -A staged=()
for pair in "orca-mcp-seed-creds.sudoers:${SUDOERS_SEED}" "orca-mcp-workers.sudoers:${SUDOERS_WORKERS}"; do
  src="${SCRIPT_DIR}/${pair%%:*}"
  dst="${pair#*:}"
  tmp="$(mktemp "$(dirname "${dst}")/.orca-mcp-new.XXXXXX")"
  install -m 0440 -o root -g root "${src}" "${tmp}"
  visudo -cqf "${tmp}"
  staged["${dst}"]="${tmp}"
done
for dst in "${SUDOERS_SEED}" "${SUDOERS_WORKERS}"; do
  [[ -z "$(bridge_procs)" ]] || false
  mv -f "${staged[${dst}]}" "${dst}"
done
granted="$(bridge_grants)"
expected="$(printf '%s\n' \
  "(${WORKER_USER}) NOPASSWD: ${LIB_DIR}/orca-worker-exec" \
  "(root) NOPASSWD: ${LIB_DIR}/orca-seed-worker-creds purge" \
  "(root) NOPASSWD: ${LIB_DIR}/orca-seed-worker-creds seed" | sort)"
if [[ "${granted}" != "${expected}" ]]; then
  echo "unexpected sudo grants for ${BRIDGE_USER}:" >&2
  echo "${granted}" >&2
  false
fi
group_now="$(group_grants)"
if [[ -n "${group_now}" ]]; then
  echo "unexpected sudo grants for a group the bridge runs with:" >&2
  echo "${group_now}" >&2
  false
fi
for frag in "${FENCED[@]}"; do
  # Archive the pre-v3 fragment; if /var refuses, the dotted name stays
  # in place, ignored by sudo.
  mv -f "${frag}.fenced" "${HOLD_DIR}/$(basename "${frag}").pre-v3" 2>/dev/null || true
done
say "sudoers re-enabled: ${BRIDGE_USER} may run only the launcher as ${WORKER_USER} and seed/purge as root"

# 8. start the bridge
if [[ "${NO_START}" -eq 0 ]]; then
  [[ "${ENV_OK}" -eq 1 ]] || false
  systemctl start "${BRIDGE_UNIT}"
  systemctl is-active --quiet "${BRIDGE_UNIT}"
  say "bridge started"
else
  say "bridge left stopped (--no-start)"
  [[ "${ENV_OK}" -eq 1 ]] || say "WARNING: fix the isolation environment above before starting ${BRIDGE_UNIT}"
fi
trap - ERR INT TERM HUP
say "done. Downgrade is refused before cutover + 24 h 10 min (see --downgrade-check)."
