#!/usr/bin/python3 -IS
"""orca-mcp worker capability helper, protocol 3.

One module, four entry points (see docs/design/seed-helper.md):

  seed | purge   root, via deploy/linux/orca-seed-worker-creds (sudoers target)
  launch         uid 994, via deploy/linux/orca-worker-exec (the only sudoers
                 command the bridge account may run as the worker)
  resolve        uid 994, worker-side capability lookup (orca-worker-orch.sh,
                 orca-as-worker)
  wrapper        uid 997, the launch wrapper's wait/cancel logic
                 (orca-omp-as-worker.sh)

Every path, uid, chown and probe is held in Config so tests can run the real
logic under a temporary directory as an unprivileged user.
"""

import base64
import errno
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import time

PROTOCOL = 3
ID_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
HEX32_RE = re.compile(r"\A[0-9a-f]{32}\Z")
SAFE_ENV_RE = re.compile(r"\A[A-Za-z0-9._:@/+=-]{1,64}\Z")
MAX_REQUEST = 64 * 1024
MAX_CREDENTIAL = 1024 * 1024
MAX_STATE = 256 * 1024
RECEIPT_TTL_SEC = 24 * 3600
MAX_RECORDED_REQUESTS = 64  # per launch; receipts keep older decisions for RECEIPT_TTL_SEC

EXIT_OK = 0
EXIT_FAILURES = 1
EXIT_USAGE = 64
EXIT_PROTOCOL = 66
EXIT_NOT_COMMITTED = 67
EXIT_UNSAFE = 70
EXIT_PURGE_REFUSED = 73
EXIT_LOCK = 75
EXIT_UID = 77
EXIT_NO_CAPABILITY = 78

AGENT_FLAGS = {
    "omp": ["--auto-approve"],
    "grok": ["--permission-mode", "bypassPermissions"],
}

O_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
O_READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
O_CREATE = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)


class Unsafe(Exception):
    """A path, owner or mode is not what the protocol requires (exit 70)."""


class Refused(Exception):
    """An operation is refused; .code is the exit status."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class StepFailed(Exception):
    """A commit prerequisite failed; .reason goes into failed(reason)."""

    def __init__(self, reason, detail=""):
        super().__init__(detail or reason)
        self.reason = reason


def _read_boot_id():
    with open("/proc/sys/kernel/random/boot_id", "r", encoding="ascii") as f:
        return f.read().strip()


class Config:
    """Every host-specific value. Production uses the defaults."""

    def __init__(self, **overrides):
        self.run_root = "/run/orca-mcp"
        self.var_root = "/var/lib/orca-mcp"
        self.bridge_home = "/home/orca"
        self.worker_home = "/home/orca-worker"
        self.lib_dir = "/usr/local/lib/orca-mcp"
        self.helper_path = "/usr/local/lib/orca-mcp/orca-seed-worker-creds"
        self.launcher_path = "/usr/local/lib/orca-mcp/orca-worker-exec"
        self.sudo_path = "/usr/bin/sudo"
        self.root_uid = 0
        self.bridge_uid = 997
        self.bridge_gid = 997
        self.worker_uid = 994
        self.worker_gid = 994
        self.bridge_user = "orca"
        self.worker_user = "orca-worker"
        self.agent_paths = {
            "omp": ["/usr/local/bin/omp", "/usr/bin/omp"],
            "grok": ["/usr/local/bin/grok", "/usr/bin/grok"],
        }
        self.proc_root = "/proc"
        self.lock_timeout = 30.0
        self.check_accounts = True
        self.chown = os.fchown
        self.boot_id = _read_boot_id
        self.now = time.time
        self.sleep = time.sleep
        self.log = lambda msg: print("orca-seed: " + msg, file=sys.stderr)
        for key, value in overrides.items():
            if not hasattr(self, key):
                raise TypeError("unknown Config field: " + key)
            setattr(self, key, value)


# ---------------------------------------------------------------------------
# Descriptor-anchored file primitives
# ---------------------------------------------------------------------------


def _close(fd):
    try:
        os.close(fd)
    except OSError:
        pass


def check_fd(fd, uid, mode=None, kind="dir", no_group_other_write=False, max_size=None):
    st = os.fstat(fd)
    if kind == "dir" and not stat.S_ISDIR(st.st_mode):
        raise Unsafe("not a directory")
    if kind == "file" and not stat.S_ISREG(st.st_mode):
        raise Unsafe("not a regular file")
    if uid is not None and st.st_uid != uid:
        raise Unsafe("owner %d, expected %d" % (st.st_uid, uid))
    if mode is not None and stat.S_IMODE(st.st_mode) != mode:
        raise Unsafe("mode %o, expected %o" % (stat.S_IMODE(st.st_mode), mode))
    if no_group_other_write and st.st_mode & 0o022:
        raise Unsafe("group/other writable")
    if max_size is not None and st.st_size > max_size:
        raise Unsafe("too large")
    return st


def open_dir_path(path, uid, mode=None, no_group_other_write=False):
    """Open an absolute directory (last component not followed) and check it."""
    fd = os.open(path, O_DIR)
    try:
        check_fd(fd, uid, mode, "dir", no_group_other_write)
    except BaseException:
        _close(fd)
        raise
    return fd


class as_owner:
    """Run a creation step with effective ids (uid, gid) when root creates for
    another account; a no-op when already running as that uid."""

    def __init__(self, uid, gid):
        self.uid = uid
        self.gid = gid
        self.switched = False

    def __enter__(self):
        if os.geteuid() == 0 and self.uid != 0:
            os.setegid(self.gid if self.gid is not None else self.uid)
            try:
                os.seteuid(self.uid)
            except BaseException:
                os.setegid(0)
                raise
            self.switched = True
        return self

    def __exit__(self, *exc):
        if self.switched:
            os.seteuid(0)
            os.setegid(0)
        return False


def open_dir_at(cfg, parent_fd, name, uid, mode, create=False, gid=None, exact_mode=True):
    try:
        fd = os.open(name, O_DIR, dir_fd=parent_fd)
    except FileNotFoundError:
        if not create:
            raise
        # In a parent only we can write (root-owned, no group/other write)
        # nothing can be substituted: create, then set owner and mode. In any
        # other parent (a worker-owned home) the directory is created by its
        # intended owner itself (effective ids switched for the mkdir), so it is
        # never chowned: whatever is found there afterwards is only checked.
        pst = os.fstat(parent_fd)
        private_parent = pst.st_uid == os.geteuid() and not (stat.S_IMODE(pst.st_mode) & 0o022)
        created = False
        try:
            if private_parent:
                os.mkdir(name, 0o700, dir_fd=parent_fd)
            else:
                with as_owner(uid, gid):
                    os.mkdir(name, 0o700, dir_fd=parent_fd)
            created = True
        except FileExistsError:
            pass
        fd = os.open(name, O_DIR, dir_fd=parent_fd)
        try:
            st = os.fstat(fd)
            if created and private_parent and st.st_uid == os.geteuid():
                if st.st_uid != uid or (gid is not None and st.st_gid != gid):
                    cfg.chown(fd, uid, gid if gid is not None else -1)
                if mode is not None:
                    os.fchmod(fd, mode)
        except BaseException:
            _close(fd)
            raise
    try:
        if exact_mode:
            check_fd(fd, uid, mode, "dir")
        else:
            check_fd(fd, uid, None, "dir", no_group_other_write=True)
    except BaseException:
        _close(fd)
        raise
    return fd


def read_file_at(dir_fd, name, uid=None, mode=None, max_size=MAX_STATE):
    """Read a regular file through a directory descriptor. None if missing."""
    try:
        fd = os.open(name, O_READ, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    try:
        # State with an owner but no exact mode must still be writable by that
        # owner only: its contents decide admission and revocation.
        check_fd(fd, uid, mode, "file", no_group_other_write=(uid is not None and mode is None), max_size=max_size)
        return _read_all(fd, max_size)
    finally:
        _close(fd)


def _read_all(fd, max_size):
    chunks = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_size:
            raise Unsafe("file grew past limit")
        chunks.append(chunk)
    return b"".join(chunks)


def read_json_at(dir_fd, name, uid=None, mode=None):
    raw = read_file_at(dir_fd, name, uid, mode)
    if raw is None:
        return None
    obj = loads_json(raw)
    if not isinstance(obj, dict):
        raise ValueError("not an object")
    return obj


def loads_json(raw):
    """json.loads with every decoder failure as ValueError (deep nesting included)."""
    try:
        return json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw)
    except RecursionError:
        raise ValueError("json nested too deeply")


def _write_temp(cfg, dir_fd, name, data, uid, gid, mode):
    tmp = ".%s.%s.tmp" % (name, secrets.token_hex(8))
    fd = os.open(tmp, O_CREATE, 0o600, dir_fd=dir_fd)
    try:
        view = memoryview(data)
        while view:
            n = os.write(fd, view)
            view = view[n:]
        st = os.fstat(fd)
        if st.st_uid != uid or st.st_gid != gid:
            cfg.chown(fd, uid, gid)
        os.fchmod(fd, mode)
        os.fsync(fd)
    except BaseException:
        _close(fd)
        _unlink_quiet(dir_fd, tmp)
        raise
    _close(fd)
    return tmp


def _fsync_dir(dir_fd, strict=False):
    try:
        os.fsync(dir_fd)
    except OSError as e:
        if strict or e.errno not in (errno.EINVAL, errno.EBADF, errno.ENOTSUP):
            raise


def publish_replace(cfg, dir_fd, name, data, uid, gid, mode):
    tmp = _write_temp(cfg, dir_fd, name, data, uid, gid, mode)
    try:
        os.rename(tmp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except BaseException:
        _unlink_quiet(dir_fd, tmp)
        raise
    _fsync_dir(dir_fd)


def publish_noreplace(cfg, dir_fd, name, data, uid, gid, mode, durable=False):
    """True if created; False if the name already existed (nothing replaced)."""
    tmp = _write_temp(cfg, dir_fd, name, data, uid, gid, mode)
    try:
        os.link(tmp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        created = True
    except FileExistsError:
        created = False
    finally:
        _unlink_quiet(dir_fd, tmp)
    if created and durable:
        fd = os.open(name, O_READ, dir_fd=dir_fd)
        try:
            os.fsync(fd)
        finally:
            _close(fd)
        _fsync_dir(dir_fd, strict=True)  # a permanent entry needs a real barrier
    return created


def _unlink_quiet(dir_fd, name):
    try:
        os.unlink(name, dir_fd=dir_fd)
    except FileNotFoundError:
        pass
    except OSError:
        pass


def unlink_at(dir_fd, name):
    """True when the name is gone afterwards."""
    try:
        os.unlink(name, dir_fd=dir_fd)
        return True
    except FileNotFoundError:
        return True
    except OSError:
        return False


def fsync_at(dir_fd, name):
    fd = os.open(name, O_READ, dir_fd=dir_fd)
    try:
        os.fsync(fd)
    finally:
        _close(fd)
    _fsync_dir(dir_fd, strict=True)


def exists_at(dir_fd, name):
    try:
        os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False


def rmtree_at(dir_fd, name):
    try:
        fd = os.open(name, O_DIR, dir_fd=dir_fd)
    except FileNotFoundError:
        return
    except OSError as e:
        if e.errno == errno.ELOOP or e.errno == errno.ENOTDIR:
            unlink_at(dir_fd, name)
            return
        raise
    try:
        for entry in os.listdir(fd):
            st = os.stat(entry, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                rmtree_at(fd, entry)
            else:
                os.unlink(entry, dir_fd=fd)
    finally:
        _close(fd)
    os.rmdir(name, dir_fd=dir_fd)


def canonical(obj):
    return (json.dumps(obj, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def sha256(data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def token_claims(token):
    """Signed claims of a v3 capability token, unverified (the helper has no key)."""
    if not isinstance(token, str):
        raise ValueError("token not a string")
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != "v3":
        raise ValueError("not a v3 token")
    body = parts[1]
    body += "=" * (-len(body) % 4)
    try:
        decoded = base64.urlsafe_b64decode(body.encode("ascii"))
    except (ValueError, UnicodeEncodeError) as e:
        raise ValueError("token body: %s" % e)
    claims = loads_json(decoded)
    if not isinstance(claims, dict):
        raise ValueError("claims not an object")
    return claims


# ---------------------------------------------------------------------------
# Layout (root side)
# ---------------------------------------------------------------------------


class Layout:
    """Open descriptors for every protocol directory. Root only."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.fds = []

    def _keep(self, fd):
        self.fds.append(fd)
        return fd

    def open(self):
        return self.open_var().open_run()

    def open_var(self):
        """The persistent part: lock and dispatch records (never under /run)."""
        cfg = self.cfg
        r = cfg.root_uid
        self.var = self._keep(_ensure_abs_dir(cfg, cfg.var_root, r, 0o755))
        self.lock_dir = self._keep(open_dir_at(cfg, self.var, "lock", r, 0o700, create=True, gid=r))
        self.dispatch = self._keep(open_dir_at(cfg, self.var, "dispatch", r, 0o755, create=True, gid=r))
        return self

    def open_run(self):
        """The /run part. Opened only after the lock is held, so a run that
        waited for the lock never acts on a tree that was replaced meanwhile."""
        cfg = self.cfg
        r = cfg.root_uid
        self.run = self._keep(_ensure_abs_dir(cfg, cfg.run_root, r, 0o755))
        self.stage = self._keep(open_dir_at(cfg, self.run, "cap-stage", cfg.bridge_uid, 0o700, create=True, gid=cfg.bridge_gid))
        self.state = self._keep(open_dir_at(cfg, self.run, "state", r, 0o755, create=True, gid=r))
        self.receipts = self._keep(open_dir_at(cfg, self.run, "receipts", r, 0o755, create=True, gid=r))
        self.caps = self._keep(open_dir_at(cfg, self.run, "worker-caps", r, 0o711, create=True, gid=r))
        return self

    def open_generation(self, gen, need_pending=True):
        """Open generation G. Its directories are created only by rotate():
        a missing one means its state was lost (raises FileNotFoundError), and
        the caller retires G instead of recreating it empty."""
        cfg = self.cfg
        r = cfg.root_uid
        self.gen = gen
        self.gen_dir = self._keep(open_dir_at(cfg, self.state, "g-" + gen, r, 0o755))
        self.launch = self._keep(open_dir_at(cfg, self.gen_dir, "launch", r, 0o755))
        if need_pending:
            self.pending = self._keep(open_dir_at(cfg, self.gen_dir, "pending", r, 0o700))

    def close(self):
        for fd in reversed(self.fds):
            _close(fd)
        self.fds = []


def _ensure_abs_dir(cfg, path, uid, mode):
    try:
        return open_dir_path(path, uid, mode)
    except FileNotFoundError:
        parent, name = os.path.split(path.rstrip("/"))
        pfd = os.open(parent, O_DIR)
        try:
            return open_dir_at(cfg, pfd, name, uid, mode, create=True, gid=uid)
        finally:
            _close(pfd)


class Lock:
    def __init__(self, cfg, layout):
        self.cfg = cfg
        self.layout = layout
        self.fd = None

    def acquire(self):
        cfg = self.cfg
        fd = os.open("seed.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), 0o600,
                     dir_fd=self.layout.lock_dir)
        try:
            check_fd(fd, cfg.root_uid, 0o600, "file")
        except BaseException:
            _close(fd)
            raise
        deadline = cfg.now() + cfg.lock_timeout
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.fd = fd
                return
            except OSError as e:
                if e.errno not in (errno.EWOULDBLOCK, errno.EAGAIN):
                    _close(fd)
                    raise
            if cfg.now() >= deadline:
                _close(fd)
                raise Refused(EXIT_LOCK, "lock timeout")
            cfg.sleep(0.05)

    def release(self):
        if self.fd is not None:
            _close(self.fd)
            self.fd = None


def check_accounts(cfg):
    if not cfg.check_accounts:
        return
    import pwd
    try:
        b = pwd.getpwnam(cfg.bridge_user)
        w = pwd.getpwnam(cfg.worker_user)
    except KeyError as e:
        raise Unsafe("account missing: %s" % e)
    if b.pw_uid != cfg.bridge_uid:
        raise Unsafe("%s is uid %d, expected %d" % (cfg.bridge_user, b.pw_uid, cfg.bridge_uid))
    cfg.bridge_gid = b.pw_gid  # the contract fixes the uid only
    if w.pw_uid != cfg.worker_uid or w.pw_gid != cfg.worker_gid:
        raise Unsafe("%s is %d:%d, expected %d:%d" % (cfg.worker_user, w.pw_uid, w.pw_gid, cfg.worker_uid, cfg.worker_gid))
    if os.path.normpath(w.pw_dir) != os.path.normpath(cfg.worker_home):
        raise Unsafe("%s home is %s, expected %s" % (cfg.worker_user, w.pw_dir, cfg.worker_home))


def current_present(cfg, state_fd):
    """True when a current.json entry exists (valid or not)."""
    try:
        os.stat("current.json", dir_fd=state_fd, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False


def read_current(cfg, state_fd):
    try:
        cur = read_json_at(state_fd, "current.json", cfg.root_uid)
    except (ValueError, UnicodeDecodeError):
        return None
    if not cur or cur.get("protocol") != PROTOCOL or not HEX32_RE.match(str(cur.get("gen") or "")):
        return None
    return cur


def verified_boot_id(cfg):
    try:
        boot = cfg.boot_id()
    except OSError as e:
        raise Unsafe("boot id unreadable: %s" % e)
    if not isinstance(boot, str) or not boot:
        raise Unsafe("boot id unreadable")
    return boot


def open_current_generation(cfg, layout):
    """The current generation, opened; rotated when absent, from another boot,
    or incomplete (a lost launch/ or pending/ directory never comes back empty
    under the same generation)."""
    current = read_current(cfg, layout.state)
    if current is not None and current.get("bootId") != verified_boot_id(cfg):
        cfg.log("generation %s is from another boot; retiring it" % current["gen"])
        current = None
    if current is not None:
        try:
            layout.open_generation(current["gen"])
            return current
        except FileNotFoundError:
            cfg.log("generation %s is incomplete; retiring it" % current["gen"])
    current = rotate(cfg, layout)
    layout.open_generation(current["gen"])
    return current


def rotate(cfg, layout):
    gen = secrets.token_hex(16)
    r = cfg.root_uid
    gfd = open_dir_at(cfg, layout.state, "g-" + gen, r, 0o755, create=True, gid=r)
    try:
        _close(open_dir_at(cfg, gfd, "launch", r, 0o755, create=True, gid=r))
        _close(open_dir_at(cfg, gfd, "pending", r, 0o700, create=True, gid=r))
    finally:
        _close(gfd)
    boot = verified_boot_id(cfg)
    cur = {"protocol": PROTOCOL, "gen": gen, "bootId": boot, "createdAt": int(cfg.now())}
    publish_replace(cfg, layout.state, "current.json", canonical(cur), r, r, 0o644)
    cfg.log("generation %s" % gen)
    return cur


# ---------------------------------------------------------------------------
# Requests
# ---------------------------------------------------------------------------


class Request:
    def __init__(self, request_id, digest, obj):
        self.id = request_id
        self.digest = digest
        self.obj = obj
        self.kind = obj.get("kind")
        self.gen = obj.get("gen")
        self.launch_id = obj.get("launchId")


def parse_request(cfg, stage_fd, name):
    """(request, None) or (None, reason). Reason 'junk' means no usable id."""
    if not name.endswith(".req") or not ID_RE.match(name[:-4]):
        return None, "junk"
    rid = name[:-4]
    try:
        raw = read_file_at(stage_fd, name, cfg.bridge_uid, 0o600, MAX_REQUEST)
    except (Unsafe, OSError) as e:
        return Request(rid, None, {}), "invalid: %s" % e
    if raw is None:
        return None, "vanished"
    digest = sha256(raw)
    try:
        obj = loads_json(raw)
    except (ValueError, UnicodeDecodeError):
        return Request(rid, digest, {}), "invalid: json"
    req = Request(rid, digest, obj if isinstance(obj, dict) else {})
    if not isinstance(obj, dict) or obj.get("v") != PROTOCOL or obj.get("requestId") != rid:
        return req, "invalid: version or id"
    if not isinstance(req.kind, str) or req.kind not in ("install", "cancel", "revoke"):
        return req, "invalid: kind"
    if not isinstance(req.gen, str) or not isinstance(req.launch_id, str) \
            or not HEX32_RE.match(req.gen) or not HEX32_RE.match(req.launch_id):
        return req, "invalid: gen or launchId"
    if req.kind == "install":
        did, tid = obj.get("dispatchId"), obj.get("taskId")
        if not isinstance(did, str) or not isinstance(tid, str) or not ID_RE.match(did) or not ID_RE.match(tid):
            return req, "invalid: dispatchId or taskId"
        if not isinstance(obj.get("record"), dict):
            return req, "invalid: record"
        try:
            token_claims(obj["record"].get("capability"))
        except (ValueError, UnicodeDecodeError) as e:
            return req, "invalid: token (%s)" % e
    return req, None


def valid_launch_record(st, gen, lid):
    """Every field a decision relies on is present and consistent."""
    if not isinstance(st, dict) or st.get("v") != PROTOCOL or st.get("launchId") != lid or st.get("gen") != gen:
        return False
    state = st.get("state")
    if state not in ("committed", "failed", "cancelled", "revoked"):
        return False
    if not isinstance(st.get("wasCommitted"), bool) or not isinstance(st.get("ownsDispatch"), bool):
        return False
    reqs = st.get("requests")
    if not isinstance(reqs, dict):
        return False
    for rid, rec in reqs.items():
        if not isinstance(rid, str) or not isinstance(rec, dict) or not isinstance(rec.get("outcome"), str) \
                or not isinstance(rec.get("digest"), str):
            return False
        # A recorded committed install is history: it can never be forgotten.
        if rec.get("kind") == "install" and rec.get("outcome") == "committed" and not st["wasCommitted"]:
            return False
        # Any recorded "revoked" answer (revoke, or an install/cancel refused
        # because the launch was revoked) means the launch is revoked for good.
        if rec.get("outcome") == "revoked" and state != "revoked":
            return False
    if st.get("commitRequestId") is not None and not st["wasCommitted"]:
        return False
    if state == "committed":
        if not st["wasCommitted"] or not st["ownsDispatch"] or not isinstance(st.get("tokenDigest"), str) \
                or not isinstance(st.get("dispatchId"), str) or not isinstance(st.get("taskId"), str):
            return False
    if st.get("commitRequestId") is not None and not isinstance(st.get("commitRequestId"), str):
        return False
    if st.get("published") is not None and not isinstance(st.get("published"), bool):
        return False
    if st.get("published") and not st["wasCommitted"]:
        return False
    return True


class Run:
    """One locked `seed` run."""

    def __init__(self, cfg, layout, current):
        self.cfg = cfg
        self.layout = layout
        self.gen = current["gen"]
        self.launches = {}
        self.invalid = set()  # launch ids whose state file exists but cannot be trusted
        self.recorded = {}
        self.failures = 0

    # -- launch state ------------------------------------------------------

    def quarantine(self, req):
        lid = getattr(req, "launch_id", None)
        if isinstance(lid, str) and HEX32_RE.match(lid):
            self.invalid.add(lid)
            self.launches.pop(lid, None)

    def load_launches(self):
        for name in os.listdir(self.layout.launch):
            if name.startswith(".") or not name.endswith(".json"):
                continue
            lid = name[:-5]
            if not HEX32_RE.match(lid):
                continue
            try:
                st = read_json_at(self.layout.launch, name, self.cfg.root_uid)
            except (ValueError, UnicodeDecodeError, Unsafe, OSError):
                st = None
            if not valid_launch_record(st, self.gen, lid):
                # Present but untrustworthy is NOT absent: it may be a tombstone
                # or a commit. Nothing is decided for this launch (design §4).
                self.cfg.log("launch state %s is invalid; refusing to decide it" % name)
                self.invalid.add(lid)
                continue
            self.launches[lid] = st
            for rid, rec in (st.get("requests") or {}).items():
                self.recorded[rid] = (lid, rec)

    def write_launch(self, st):
        st["updatedAt"] = int(self.cfg.now())
        r = self.cfg.root_uid
        publish_replace(self.cfg, self.layout.launch, st["launchId"] + ".json", canonical(st), r, r, 0o644)
        self.launches[st["launchId"]] = st
        for rid, rec in st["requests"].items():
            self.recorded[rid] = (st["launchId"], rec)

    def new_launch(self, lid, state, **fields):
        st = {
            "v": PROTOCOL,
            "gen": self.gen,
            "launchId": lid,
            "state": state,
            "dispatchId": None,
            "taskId": None,
            "ownsDispatch": False,
            "tokenDigest": None,
            "wasCommitted": False,
            "reason": None,
            "requests": {},
        }
        st.update(fields)
        return st

    # -- receipts ----------------------------------------------------------

    def receipt(self, req, outcome, launch=None, cleanup="complete", detail=None, kind=None, gen=None):
        obj = {
            "v": PROTOCOL,
            "requestId": req.id,
            "kind": kind or req.kind,
            "digest": req.digest,
            "gen": gen if gen is not None else req.gen,
            "launchId": req.launch_id,
            "dispatchId": (launch or {}).get("dispatchId") or req.obj.get("dispatchId"),
            "outcome": outcome,
            "launchState": (launch or {}).get("state"),
            "wasCommitted": bool((launch or {}).get("wasCommitted")),
            "cleanup": cleanup,
            "detail": detail,
            "decidedAt": int(self.cfg.now()),
        }
        r = self.cfg.root_uid
        publish_noreplace(self.cfg, self.layout.receipts, req.id + ".json", canonical(obj), r, r, 0o644)
        if outcome not in ("committed", "cancelled", "revoked"):
            self.failures += 1

    def existing_receipt(self, rid):
        try:
            return read_json_at(self.layout.receipts, rid + ".json", self.cfg.root_uid)
        except (ValueError, UnicodeDecodeError):
            return {"digest": None}

    # -- cleanup -----------------------------------------------------------

    def cleanup_files(self, lid, keep_published=False):
        ok = unlink_at(self.layout.pending, lid + ".json")
        if not keep_published:
            ok = unlink_at(self.layout.caps, lid + ".json") and ok
        return "complete" if ok else "incomplete"

    def files_cleanup_state(self, st):
        lid = st["launchId"]
        if st["state"] == "committed":
            return "incomplete" if exists_at(self.layout.pending, lid + ".json") else "complete"
        left = exists_at(self.layout.pending, lid + ".json") or exists_at(self.layout.caps, lid + ".json")
        return "incomplete" if left else "complete"

    # -- reconcile ---------------------------------------------------------

    def mark_published(self, st):
        """Publication evidence kept with the commit (the original decision of
        the commit request can be rebuilt after receipts expire)."""
        if not st.get("published"):
            st["published"] = True
            self.write_launch(st)

    def publish(self, lid):
        """Link pending/<L>.json to worker-caps/<L>.json. True if published."""
        L = self.layout
        name = lid + ".json"
        if exists_at(L.caps, name):
            unlink_at(L.pending, name)
            return True
        try:
            os.link(name, name, src_dir_fd=L.pending, dst_dir_fd=L.caps)
        except FileExistsError:
            pass
        except OSError as e:
            self.cfg.log("publish %s failed: %s" % (lid, e))
            return False
        unlink_at(L.pending, name)
        return True

    def reconcile_effects(self):
        L = self.layout
        for lid, st in list(self.launches.items()):
            # One launch's I/O failure never stops the others' recovery or the
            # current requests: it is quarantined for this pass and reported.
            try:
                if st["state"] == "committed":
                    if exists_at(L.pending, lid + ".json") or not exists_at(L.caps, lid + ".json"):
                        if exists_at(L.pending, lid + ".json"):
                            self.publish(lid)
                    if exists_at(L.caps, lid + ".json"):
                        self.mark_published(st)  # created now or observed: before any revoke runs
                else:
                    self.cleanup_files(lid)
            except (OSError, Unsafe) as e:
                self.cfg.log("recovery of launch %s failed: %s" % (lid, e))
                self.invalid.add(lid)
                self.failures += 1
        for name in os.listdir(L.pending):
            if name.startswith("."):
                unlink_at(L.pending, name)
                continue
            lid = name[:-5] if name.endswith(".json") else None
            if lid in self.invalid:
                continue
            if not lid or lid not in self.launches:
                unlink_at(L.pending, name)
        for name in os.listdir(L.caps):
            lid = name[:-5] if name.endswith(".json") else None
            st = self.launches.get(lid) if lid else None
            if (st and st["state"] == "committed") or lid in self.invalid:
                continue
            try:
                mode = os.stat(name, dir_fd=L.caps, follow_symlinks=False).st_mode
            except FileNotFoundError:
                continue
            if stat.S_ISDIR(mode):
                rmtree_at(L.caps, name)
            else:
                unlink_at(L.caps, name)
        for name in os.listdir(L.state):
            if name.startswith("g-") and name != "g-" + self.gen:
                # An obsolete tree is dead already; failing to remove it is
                # reported and retried, never a reason to skip current requests.
                try:
                    rmtree_at(L.state, name)
                except (OSError, Unsafe) as e:
                    self.cfg.log("obsolete generation %s not removed: %s" % (name, e))
                    self.failures += 1
            elif name.startswith(".") and name.endswith(".tmp"):
                unlink_at(L.state, name)
        cutoff = self.cfg.now() - RECEIPT_TTL_SEC
        for name in os.listdir(L.receipts):
            try:
                st = os.stat(name, dir_fd=L.receipts, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if name.startswith(".") or st.st_mtime < cutoff:
                unlink_at(L.receipts, name)

    # -- request handling --------------------------------------------------

    def collect(self):
        """Parse every request file; v1 staging and junk are rejected here."""
        stage = self.layout.stage
        reqs = []
        for name in sorted(os.listdir(stage)):
            if name.startswith("."):
                continue
            try:
                req, problem = parse_request(self.cfg, stage, name)
            except (ValueError, TypeError, RecursionError, UnicodeDecodeError) as e:
                req, problem = Request(name[:-4], None, {}), "invalid: %s" % e
            if problem == "vanished":
                continue
            if problem == "junk":
                self.cfg.log("rejected staging file %s (not a protocol-3 request)" % name)
                unlink_at(stage, name)
                continue
            reqs.append((name, req, problem))
        return reqs

    def replay(self, name, req):
        """Handle a request already decided. True if it was a replay or reuse."""
        rec = self.existing_receipt(req.id)
        if rec is not None:
            if rec.get("digest") != req.digest:
                self.cfg.log("request_id_reused %s: existing decision stands" % req.id)
            unlink_at(self.layout.stage, name)
            return True
        hit = self.recorded.get(req.id)
        if hit is None:
            return False
        lid, recorded = hit
        if recorded.get("digest") != req.digest:
            self.cfg.log("request_id_reused %s: existing decision stands" % req.id)
            unlink_at(self.layout.stage, name)
            return True
        st = self.launches.get(lid)
        if recorded.get("outcome") == "committed" and st and st["state"] == "committed" \
                and not exists_at(self.layout.caps, lid + ".json") and not self.publish(lid):
            # Committed (irrevocably) but not yet published: no success receipt
            # until the capability exists; the request stays for the next run.
            self.failures += 1
            return True
        if recorded.get("outcome") == "committed" and st and st["state"] == "committed":
            self.mark_published(st)
        outcome, detail = recorded.get("outcome"), recorded.get("detail")
        if outcome == "committed" and st and st["state"] != "committed" and st.get("commitRequestId") == req.id \
                and not st.get("published"):
            # Committed, then revoked before this install was ever answered:
            # say what the caller can act on, not a success.
            outcome, detail = st["state"], "committed, then %s before publication" % st["state"]
        self.receipt(req, outcome, st, self.files_cleanup_state(st), detail)
        unlink_at(self.layout.stage, name)
        return True

    def decide(self, name, req, problem):
        stage = self.layout.stage
        if problem:
            self.receipt(req, "invalid", detail=problem, kind=req.kind if isinstance(req.kind, str) else None,
                         gen=req.gen if isinstance(req.gen, str) else None)
            unlink_at(stage, name)
            return
        if req.gen != self.gen:
            self.receipt(req, "expired", detail="request generation is not current")
            unlink_at(stage, name)
            return
        if req.launch_id in self.invalid:
            self.receipt(req, "state_invalid", detail="launch state file is invalid; operator attention needed")
            unlink_at(stage, name)
            return
        handler = {"install": self.on_install, "cancel": self.on_cancel, "revoke": self.on_revoke}[req.kind]
        keep = handler(req)
        if not keep:
            unlink_at(stage, name)

    def record(self, st, req, outcome, detail=None):
        reqs = st["requests"]
        reqs[req.id] = {"kind": req.kind, "digest": req.digest, "outcome": outcome, "detail": detail}
        # Bounded history: the newest decisions stay replayable from the state
        # file; older ones remain answerable from their receipts.
        # The commit request is never evicted: it may still be unanswered
        # (committed, not yet published).
        keep = st.get("commitRequestId")
        while len(reqs) > MAX_RECORDED_REQUESTS:
            oldest = next(r for r in reqs if r != keep)
            del reqs[oldest]
            self.recorded.pop(oldest, None)

    def on_cancel(self, req):
        lid = req.launch_id
        st = self.launches.get(lid)
        if st is None:
            st = self.new_launch(lid, "cancelled")
            self.record(st, req, "cancelled")
            self.write_launch(st)
            self.receipt(req, "cancelled", st)
            return
        outcome = st["state"] if st["state"] != "failed" else "failed"
        self.record(st, req, outcome)
        self.write_launch(st)
        self.receipt(req, outcome, st, self.files_cleanup_state(st))

    def on_revoke(self, req):
        lid = req.launch_id
        st = self.launches.get(lid)
        if st is None:
            st = self.new_launch(lid, "revoked")
            self.record(st, req, "revoked")
            self.write_launch(st)
            self.receipt(req, "revoked", st)
            return
        if st["state"] == "revoked":
            self.record(st, req, "revoked")
            self.write_launch(st)
            self.receipt(req, "revoked", st, self.files_cleanup_state(st))
            return
        st["wasCommitted"] = bool(st.get("wasCommitted")) or st["state"] == "committed"
        st["state"] = "revoked"
        self.record(st, req, "revoked")
        self.write_launch(st)  # the revocation point
        cleanup = self.cleanup_files(lid)
        self.receipt(req, "revoked", st, cleanup)

    def on_install(self, req):
        lid = req.launch_id
        st = self.launches.get(lid)
        if st is not None:
            state = st["state"]
            outcome = "conflict" if state in ("committed", "failed") else state
            self.record(st, req, outcome)
            self.write_launch(st)
            self.receipt(req, outcome, st, self.files_cleanup_state(st))
            return False
        return self.commit(req)

    def commit(self, req):
        cfg = self.cfg
        L = self.layout
        lid = req.launch_id
        did = req.obj["dispatchId"]
        tid = req.obj["taskId"]
        owns = False
        try:
            # 1. bind D for the life of the host
            binding = canonical({"gen": self.gen, "launchId": lid})
            r = cfg.root_uid
            if publish_noreplace(cfg, L.dispatch, did + ".json", binding, r, r, 0o644, durable=True):
                owns = True
            else:
                try:
                    prev = read_json_at(L.dispatch, did + ".json", r)
                except (ValueError, UnicodeDecodeError):
                    prev = None
                if prev and prev.get("gen") == self.gen and prev.get("launchId") == lid:
                    # A replay after a crash between link and fsync: make the
                    # binding durable before relying on it.
                    fsync_at(L.dispatch, did + ".json")
                    owns = True
                else:
                    raise StepFailed("conflict_dispatch", "dispatch id already bound")
            # 2. shared credential
            try:
                copy_credential(cfg)
            except (Unsafe, OSError, StepFailed) as e:
                raise StepFailed("credential", str(e))
            # 3. validated copy of the record, root-only
            record, token = validate_record(req.obj["record"], self.gen, lid, did, tid)
            data = canonical(record)
            if not unlink_at(L.pending, lid + ".json") or \
                    not publish_noreplace(cfg, L.pending, lid + ".json", data, cfg.worker_uid, cfg.worker_gid, 0o600):
                raise StepFailed("io", "validated record could not be written")
        except (OSError, Unsafe) as e:
            # A prerequisite failed for this request only: record it as failed
            # so later requests (revokes) are still processed.
            e = StepFailed("io", str(e))
            return self._fail_install(req, lid, did, tid, owns, e)
        except StepFailed as e:
            return self._fail_install(req, lid, did, tid, owns, e)
        # 4. commit point
        st = self.new_launch(lid, "committed", dispatchId=did, taskId=tid, ownsDispatch=True,
                             tokenDigest=sha256(token), wasCommitted=True, commitRequestId=req.id)
        self.record(st, req, "committed")
        self.write_launch(st)
        # 5. publish. Not published -> no success receipt yet: the request stays
        # staged, and the next run publishes, then answers (replay()).
        if not self.publish(lid):
            self.failures += 1
            return True
        self.mark_published(st)
        self.receipt(req, "committed", st, "complete" if not exists_at(L.pending, lid + ".json") else "incomplete")
        return False

    def _fail_install(self, req, lid, did, tid, owns, e):
        L = self.layout
        st = self.new_launch(lid, "failed", dispatchId=did, taskId=tid, ownsDispatch=owns, reason=e.reason)
        self.record(st, req, "failed", e.reason)
        self.write_launch(st)
        cleanup = "complete" if unlink_at(L.pending, lid + ".json") else "incomplete"
        self.receipt(req, "failed", st, cleanup, e.reason)
        return False


def validate_record(record, gen, lid, did, tid):
    if record.get("v") != 1:
        raise StepFailed("invalid_record", "record version")
    if record.get("dispatchId") != did or record.get("taskId") != tid:
        raise StepFailed("invalid_record", "record ids differ from the request")
    token = record.get("capability")
    if not isinstance(token, str) or len(token) < 8:
        raise StepFailed("invalid_record", "capability missing")
    for key in ("bridgeOrigin", "orchHelper"):
        if not isinstance(record.get(key), str) or not record.get(key):
            raise StepFailed("invalid_record", key + " missing")
    try:
        claims = token_claims(token)
    except (ValueError, UnicodeDecodeError) as e:
        raise StepFailed("invalid_record", "token: %s" % e)
    if claims.get("gen") != gen or claims.get("launchId") != lid or claims.get("dispatchId") != did or claims.get("taskId") != tid:
        raise StepFailed("invalid_record", "token claims differ from the request")
    clean = {
        "v": 1,
        "dispatchId": did,
        "taskId": tid,
        "launchId": lid,
        "gen": gen,
        "capability": token,
        "bridgeOrigin": record["bridgeOrigin"],
        "orchHelper": record["orchHelper"],
        "terminalHandle": record.get("terminalHandle") if isinstance(record.get("terminalHandle"), str) else None,
    }
    return clean, token


# ---------------------------------------------------------------------------
# Shared credential (unchanged policy: copied on commit, removed only by purge)
# ---------------------------------------------------------------------------


def copy_credential(cfg):
    src_home = open_dir_path(cfg.bridge_home, cfg.bridge_uid)
    try:
        src_dir = open_dir_at(cfg, src_home, ".grok", cfg.bridge_uid, None, exact_mode=False)
    finally:
        _close(src_home)
    try:
        data = read_file_at(src_dir, "auth.json", cfg.bridge_uid, 0o600, MAX_CREDENTIAL)
    finally:
        _close(src_dir)
    if not data:
        raise StepFailed("credential", "source missing or empty")
    dst_home = open_dir_path(cfg.worker_home, cfg.worker_uid)
    try:
        dst_dir = open_dir_at(cfg, dst_home, ".grok", cfg.worker_uid, 0o700, create=True, gid=cfg.worker_gid,
                              exact_mode=False)
    finally:
        _close(dst_home)
    try:
        try:
            current = read_file_at(dst_dir, "auth.json", cfg.worker_uid, 0o600, MAX_CREDENTIAL)
        except (Unsafe, OSError):
            current = None
        if current == data:
            return "unchanged"
        publish_replace(cfg, dst_dir, "auth.json", data, cfg.worker_uid, cfg.worker_gid, 0o600)
        check = read_file_at(dst_dir, "auth.json", cfg.worker_uid, 0o600, MAX_CREDENTIAL)
        if check != data:
            raise StepFailed("credential", "copied bytes differ")
        return "copied"
    finally:
        _close(dst_dir)


def remove_credential(cfg):
    """Purge only. True when the credential and legacy current-cap are gone."""
    ok = True
    try:
        home = open_dir_path(cfg.worker_home, cfg.worker_uid)
    except FileNotFoundError:
        return True
    try:
        # Exactly the temp names a writer produces in each directory: the v3
        # credential writer only in .grok, the PR 12 writers in both.
        temps = {
            ".grok": r"^(?:\.auth\.json\.[0-9a-f]{16}\.tmp|\.auth\.json\.seed\.[0-9]+)$",
            ".orca-worker": r"^\.current-cap\.seed\.[0-9]+$",
        }
        for sub, name in ((".grok", "auth.json"), (".orca-worker", "current-cap.json")):
            try:
                d = open_dir_at(cfg, home, sub, cfg.worker_uid, None, exact_mode=False)
            except FileNotFoundError:
                continue
            try:
                ok = unlink_at(d, name) and ok
                temp = re.compile(temps[sub])
                for left in os.listdir(d):
                    if temp.match(left):
                        ok = unlink_at(d, left) and ok
            finally:
                _close(d)
    finally:
        _close(home)
    return ok


# ---------------------------------------------------------------------------
# seed / purge (root)
# ---------------------------------------------------------------------------


def _locked(cfg, fn):
    if os.geteuid() != cfg.root_uid:
        raise Refused(EXIT_UID, "must run as root")
    os.umask(0o077)
    check_accounts(cfg)
    layout = Layout(cfg).open_var()
    lock = Lock(cfg, layout)
    try:
        lock.acquire()
        layout.open_run()
        return fn(layout)
    finally:
        lock.release()
        layout.close()


def seed(cfg):
    def body(layout):
        current = open_current_generation(cfg, layout)
        run = Run(cfg, layout, current)
        run.load_launches()
        run.reconcile_effects()
        requests = run.collect()
        fresh = []
        for name, req, problem in requests:
            try:
                if req is not None and run.replay(name, req):
                    continue
            except (OSError, Unsafe, ValueError, TypeError, KeyError) as e:
                cfg.log("request %s could not be replayed: %s" % (name, e))
                run.failures += 1
                run.quarantine(req)
                continue
            fresh.append((name, req, problem))
        for name, req, problem in fresh:
            # One bad request never stops the others (later revokes still run).
            try:
                run.decide(name, req, problem)
            except (OSError, Unsafe, ValueError, TypeError, KeyError) as e:
                cfg.log("request %s not decided: %s" % (name, e))
                run.failures += 1
                # The launch's state on disk is unknown now (a write may have
                # landed): nothing more is decided for it in this run.
                run.quarantine(req)
        return EXIT_FAILURES if run.failures else EXIT_OK

    return _locked(cfg, body)


def scan_worker_processes(cfg):
    """Pids with any uid equal to the worker uid. Raises Refused on unknown."""
    found = []
    try:
        names = os.listdir(cfg.proc_root)
    except OSError as e:
        raise Refused(EXIT_PURGE_REFUSED, "cannot list %s: %s" % (cfg.proc_root, e))
    for name in names:
        if not name.isdigit():
            continue
        try:
            with open(os.path.join(cfg.proc_root, name, "status"), "r", encoding="utf-8", errors="replace") as f:
                text = f.read()
        except (FileNotFoundError, ProcessLookupError):
            continue
        except OSError as e:
            raise Refused(EXIT_PURGE_REFUSED, "cannot read process %s: %s" % (name, e))
        for line in text.splitlines():
            if line.startswith("Uid:"):
                uids = [int(x) for x in line.split()[1:5]]
                if cfg.worker_uid in uids:
                    found.append(int(name))
                break
    return found


def purge(cfg, environ):
    sudo_uid = environ.get("SUDO_UID")
    if sudo_uid is not None and sudo_uid != str(cfg.root_uid):
        raise Refused(EXIT_PURGE_REFUSED, "purge is operator-only (run it as root, not from the bridge account)")

    def body(layout):
        current = read_current(cfg, layout.state)
        if current is None and current_present(cfg, layout.state):
            raise Refused(EXIT_PURGE_REFUSED, "current.json is invalid: cannot tell which launches are live; "
                          "run seed first (it retires the generation), then purge")
        if current is not None:
            try:
                # launch/ decides liveness; a missing pending/ does not hide it.
                layout.open_generation(current["gen"], need_pending=False)
            except FileNotFoundError:
                # The generation directory or its launch/ is gone: no record can
                # prove that nothing is live. Refuse rather than guess.
                raise Refused(EXIT_PURGE_REFUSED, "generation %s is incomplete (launch state missing); "
                              "run seed first so it is retired, then purge" % current["gen"])
        if current is not None:
            run = Run(cfg, layout, current)
            run.load_launches()
            if run.invalid:
                raise Refused(EXIT_PURGE_REFUSED, "launch state unreadable for: %s (operator attention needed)" % ", ".join(sorted(run.invalid)))
            live = sorted(l for l, s in run.launches.items() if s["state"] == "committed")
            if live:
                raise Refused(EXIT_PURGE_REFUSED, "live launches: %s (release them first)" % ", ".join(live))
        procs = scan_worker_processes(cfg)
        if procs:
            raise Refused(EXIT_PURGE_REFUSED, "uid %d processes running: %s" % (cfg.worker_uid, procs[:20]))
        new = rotate(cfg, layout)
        for name in os.listdir(layout.state):
            if name.startswith("g-") and name != "g-" + new["gen"]:
                rmtree_at(layout.state, name)
        caps_ok = True
        for name in os.listdir(layout.caps):
            mode = os.stat(name, dir_fd=layout.caps, follow_symlinks=False).st_mode
            if stat.S_ISDIR(mode):
                rmtree_at(layout.caps, name)
            else:
                caps_ok = unlink_at(layout.caps, name) and caps_ok
        caps_ok = not os.listdir(layout.caps) and caps_ok
        if not remove_credential(cfg):
            raise Refused(EXIT_UNSAFE, "could not remove the shared credential; run purge again")
        if not caps_ok:
            raise Refused(EXIT_UNSAFE, "capability files left in worker-caps (tokens are invalid: generation rotated); run purge again")
        cfg.log("purged: capabilities and shared credential removed; generation %s" % new["gen"])
        return EXIT_OK

    return _locked(cfg, body)


# ---------------------------------------------------------------------------
# Reader side: admission check (launcher, resolver), wrapper
# ---------------------------------------------------------------------------


class NotCommitted(Exception):
    pass


def reader_state(cfg, gen, lid):
    """Read current.json and launch/<L>.json without privileges. Returns (current, launch)."""
    if not HEX32_RE.match(gen or "") or not HEX32_RE.match(lid or ""):
        raise NotCommitted("bad generation or launch id")
    state = open_dir_path(os.path.join(cfg.run_root, "state"), cfg.root_uid, no_group_other_write=True)
    try:
        cur = read_current(cfg, state)
        if cur is None:
            raise NotCommitted("helper protocol %d not initialized" % PROTOCOL)
        if cur["gen"] != gen:
            raise NotCommitted("generation expired")
        try:
            gdir = os.open("g-" + gen, O_DIR, dir_fd=state)
        except FileNotFoundError:
            raise NotCommitted("generation expired")
        try:
            check_fd(gdir, cfg.root_uid, None, "dir", no_group_other_write=True)
            ldir = os.open("launch", O_DIR, dir_fd=gdir)
            try:
                check_fd(ldir, cfg.root_uid, None, "dir", no_group_other_write=True)
                st = read_json_at(ldir, lid + ".json", cfg.root_uid)
            finally:
                _close(ldir)
        finally:
            _close(gdir)
    finally:
        _close(state)
    return cur, st


def admission_check(cfg, gen, lid):
    """The gate: committed in the current generation, published, token digest matches."""
    try:
        cur, st = reader_state(cfg, gen, lid)
    except (OSError, ValueError, Unsafe, UnicodeDecodeError) as e:
        raise NotCommitted("state unreadable: %s" % e)
    if st is not None and not valid_launch_record(st, gen, lid):
        raise NotCommitted("launch state invalid")
    if not st or st.get("state") != "committed":
        raise NotCommitted("launch not committed (%s)" % ((st or {}).get("state") or "none"))
    cap_path = os.path.join(cfg.run_root, "worker-caps", lid + ".json")
    try:
        fd = os.open(cap_path, O_READ)
    except OSError as e:
        raise NotCommitted("capability not published: %s" % e)
    try:
        check_fd(fd, cfg.worker_uid, 0o600, "file", max_size=MAX_REQUEST)
        record = json.loads(_read_all(fd, MAX_REQUEST).decode("utf-8"))
    except (Unsafe, ValueError, UnicodeDecodeError, OSError) as e:
        raise NotCommitted("capability unreadable: %s" % e)
    finally:
        _close(fd)
    if not isinstance(record, dict) or sha256(str(record.get("capability") or "")) != st.get("tokenDigest"):
        raise NotCommitted("capability does not match the commit")
    if record.get("dispatchId") != st.get("dispatchId") or record.get("taskId") != st.get("taskId"):
        raise NotCommitted("capability ids do not match the commit")
    return {"gen": gen, "launchId": lid, "dispatchId": st["dispatchId"], "taskId": st["taskId"], "capPath": cap_path}


def resolve_agent(cfg, agent):
    for path in cfg.agent_paths.get(agent, []):
        try:
            lst = os.lstat(path)
        except FileNotFoundError:
            continue
        real = os.path.realpath(path)
        st = os.stat(real)
        for s in (lst, st):
            if s.st_uid != cfg.root_uid or s.st_mode & 0o022:
                raise Unsafe("%s is not root-owned or is group/other writable" % path)
        if not stat.S_ISREG(st.st_mode) or not st.st_mode & 0o111:
            raise Unsafe("%s is not an executable file" % real)
        return real
    raise Unsafe("agent %s not installed" % agent)


def worker_env(environ, info):
    env = {
        "HOME": None,
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "ORCA_WORKER_UID_ISOLATION": "1",
        "ORCA_WORKER_GEN": info["gen"],
        "ORCA_WORKER_LAUNCH_ID": info["launchId"],
        "ORCA_WORKER_DISPATCH_ID": info["dispatchId"],
        "ORCA_WORKER_TASK_ID": info["taskId"],
        "ORCA_WORKER_CAP_FILE": info["capPath"],
    }
    for key in ("TERM", "LANG", "LC_ALL", "COLORTERM"):
        val = environ.get(key)
        if val and SAFE_ENV_RE.match(val):
            env[key] = val
    return env


def launch_main(argv, cfg, environ):
    if (os.getuid(), os.geteuid()) != (cfg.worker_uid, cfg.worker_uid) or \
            (os.getgid(), os.getegid()) != (cfg.worker_gid, cfg.worker_gid):
        raise Refused(EXIT_UID, "orca-worker-exec must run as %d:%d" % (cfg.worker_uid, cfg.worker_gid))
    if len(argv) != 6 or argv[0] != "--gen" or argv[2] != "--launch-id" or argv[4] != "--" \
            or not HEX32_RE.match(argv[1]) or not HEX32_RE.match(argv[3]) or argv[5] not in AGENT_FLAGS:
        raise Refused(EXIT_USAGE, "usage: orca-worker-exec --gen <hex32> --launch-id <hex32> -- omp|grok")
    gen, lid, agent = argv[1], argv[3], argv[5]
    try:
        info = admission_check(cfg, gen, lid)
    except NotCommitted as e:
        raise Refused(EXIT_NOT_COMMITTED, "launch %s refused: %s" % (lid, e))
    path = resolve_agent(cfg, agent)
    env = worker_env(environ, info)
    env["HOME"] = cfg.worker_home
    env["USER"] = env["LOGNAME"] = cfg.worker_user
    return path, [path] + AGENT_FLAGS[agent], env


def _argv_flag(argv, flag):
    for i, a in enumerate(argv[:-1]):
        if a == flag:
            return argv[i + 1]
    return None


def resolve_main(argv, cfg, environ):
    """Print the capability path for this worker, or raise Refused(78)."""
    if os.getuid() != cfg.worker_uid:
        raise Refused(EXIT_NO_CAPABILITY, "the worker resolver runs only as uid %d" % cfg.worker_uid)
    if argv and argv[0] == "--":
        argv = argv[1:]
    want_d = _argv_flag(argv, "--dispatch-id")
    want_t = _argv_flag(argv, "--task-id")
    lid = environ.get("ORCA_WORKER_LAUNCH_ID")
    gen = environ.get("ORCA_WORKER_GEN")
    try:
        if lid or gen:
            info = admission_check(cfg, gen or "", lid or "")
            env_cap = environ.get("ORCA_WORKER_CAP_FILE")
            if env_cap and env_cap != info["capPath"]:
                raise NotCommitted("ORCA_WORKER_CAP_FILE does not belong to this launch")
        elif want_d and ID_RE.match(want_d):
            path = os.path.join(cfg.var_root, "dispatch", want_d + ".json")
            try:
                fd = os.open(path, O_READ)
            except OSError:
                raise NotCommitted("no launch recorded for dispatch %s" % want_d)
            try:
                check_fd(fd, cfg.root_uid, None, "file", no_group_other_write=True, max_size=4096)
                rec = json.loads(_read_all(fd, 4096).decode("utf-8"))
            finally:
                _close(fd)
            info = admission_check(cfg, str(rec.get("gen") or ""), str(rec.get("launchId") or ""))
        else:
            raise NotCommitted("no launch identity in the environment and no --dispatch-id")
        if want_d and want_d != info["dispatchId"]:
            raise NotCommitted("--dispatch-id %s is not this worker's dispatch" % want_d)
        if want_t and want_t != info["taskId"]:
            raise NotCommitted("--task-id %s is not this worker's task" % want_t)
    except (NotCommitted, Unsafe, ValueError, UnicodeDecodeError) as e:
        raise Refused(EXIT_NO_CAPABILITY, "no committed capability for this worker: %s" % e)
    return info["capPath"]


def write_request(cfg, obj):
    """Producer side (uid 997): no-replace publish into cap-stage."""
    stage = open_dir_path(os.path.join(cfg.run_root, "cap-stage"), cfg.bridge_uid, 0o700)
    try:
        # Written as the caller (the bridge account), with its own group.
        if not publish_noreplace(cfg, stage, obj["requestId"] + ".req", canonical(obj), os.geteuid(),
                                 os.getegid(), 0o600):
            raise Refused(EXIT_UNSAFE, "request id already used")
    finally:
        _close(stage)


def read_receipt(cfg, rid):
    d = open_dir_path(os.path.join(cfg.run_root, "receipts"), cfg.root_uid, no_group_other_write=True)
    try:
        return read_json_at(d, rid + ".json", cfg.root_uid)
    finally:
        _close(d)


def wrapper_state(cfg, gen, lid):
    """'go' | 'stop' | 'wait'."""
    try:
        admission_check_published = wrapper_published(cfg, gen, lid)
    except NotCommitted:
        return "stop"
    return admission_check_published


def wrapper_published(cfg, gen, lid):
    try:
        cur, st = reader_state(cfg, gen, lid)
    except NotCommitted:
        raise
    except (OSError, ValueError, Unsafe, UnicodeDecodeError):
        return "wait"
    if not st:
        return "wait"
    if st.get("state") != "committed":
        return "stop"
    try:
        os.stat(os.path.join(cfg.run_root, "worker-caps", lid + ".json"))
    except FileNotFoundError:
        return "wait"
    return "go"


def wrapper_main(argv, cfg, environ, run_seed=None):
    """Returns the argv to exec (sudo … orca-worker-exec …) or raises Refused."""
    if os.getuid() != cfg.bridge_uid or os.geteuid() != cfg.bridge_uid:
        raise Refused(EXIT_UID, "the launch wrapper runs only as uid %d" % cfg.bridge_uid)
    if len(argv) != 8 or argv[0] != "--gen" or argv[2] != "--launch-id" or argv[4] != "--task-id" \
            or argv[6] != "--" or not HEX32_RE.match(argv[1]) or not HEX32_RE.match(argv[3]) \
            or not ID_RE.match(argv[5]) or argv[7] not in AGENT_FLAGS:
        raise Refused(EXIT_USAGE, "usage: orca-omp-as-worker.sh --gen <G> --launch-id <L> --task-id <T> -- omp|grok")
    gen, lid, agent = argv[1], argv[3], argv[7]
    try:
        # Above the bridge's worst case before a commit (dispatch call 60 s +
        # install deadline 60 s); a cancel only fails the dispatch safely.
        wait_sec = float(environ.get("ORCA_WORKER_CAP_WAIT_SEC") or 180)
    except ValueError:
        wait_sec = 180.0
    wait_sec = max(1.0, min(wait_sec, 300.0))
    deadline = cfg.now() + wait_sec
    verdict = "wait"
    while True:
        verdict = wrapper_state(cfg, gen, lid)
        if verdict != "wait" or cfg.now() >= deadline:
            break
        cfg.sleep(0.1)
    if verdict == "wait":
        rid = "cancel-" + lid + "-" + secrets.token_hex(6)
        write_request(cfg, {"v": PROTOCOL, "kind": "cancel", "requestId": rid, "gen": gen, "launchId": lid})
        (run_seed or (lambda: subprocess.call([cfg.sudo_path, "-n", cfg.helper_path, "seed"])))()
        verdict = wrapper_state(cfg, gen, lid)
    if verdict != "go":
        raise Refused(EXIT_NOT_COMMITTED, "launch %s was not committed; not starting the agent" % lid)
    exec_argv = [cfg.sudo_path, "-n", "-u", cfg.worker_user, "--", cfg.launcher_path,
                 "--gen", gen, "--launch-id", lid, "--", agent]
    env = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
    for key in ("TERM", "LANG", "LC_ALL", "COLORTERM"):
        val = environ.get(key)
        if val and SAFE_ENV_RE.match(val):
            env[key] = val
    return exec_argv, env


# ---------------------------------------------------------------------------
# Entry
# ---------------------------------------------------------------------------


def main(argv=None, cfg=None, environ=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    cfg = cfg or Config()
    environ = os.environ if environ is None else environ
    if not argv:
        print("usage: orca_seed.py seed|purge|launch|resolve|wrapper ...", file=sys.stderr)
        return EXIT_USAGE
    verb, rest = argv[0], argv[1:]
    try:
        if verb == "seed" and not rest:
            return seed(cfg)
        if verb == "purge" and not rest:
            return purge(cfg, environ)
        if verb == "launch":
            path, args, env = launch_main(rest, cfg, environ)
            os.execve(path, args, env)
        if verb == "resolve":
            print(resolve_main(rest, cfg, environ))
            return EXIT_OK
        if verb == "wrapper":
            exec_argv, env = wrapper_main(rest, cfg, environ)
            os.execve(exec_argv[0], exec_argv, env)
        print("usage: orca_seed.py seed|purge|launch|resolve|wrapper ...", file=sys.stderr)
        return EXIT_USAGE
    except Refused as e:
        cfg.log(str(e))
        return e.code
    except Unsafe as e:
        cfg.log("unsafe: %s" % e)
        return EXIT_UNSAFE


if __name__ == "__main__":
    sys.exit(main())
