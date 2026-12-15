"""Unit tests for orca_seed.py (protocol 3).

Runs the real helper logic under a temporary directory as the current user:
every uid in Config is the test user, chown is a no-op, nothing is root.
Run: python3 -m unittest deploy/linux/test_orca_seed.py
"""

import base64
import fcntl
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import orca_seed as S  # noqa: E402

UID = os.getuid()
GID = os.getgid()


def token(gen, lid, did, tid):
    claims = {"v": 3, "gen": gen, "launchId": lid, "dispatchId": did, "taskId": tid}
    body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return "v3.%s.sig-%s" % (body, lid[:6])


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orca-seed-test-")
        self.logs = []
        t = self.tmp
        for d in ("run", "var", "home/orca/.grok", "home/orca-worker", "proc", "bin"):
            os.makedirs(os.path.join(t, d), exist_ok=True)
        os.chmod(os.path.join(t, "home/orca/.grok"), 0o700)
        self.auth = os.path.join(t, "home/orca/.grok/auth.json")
        with open(self.auth, "w") as f:
            f.write('{"token":"provider-secret"}')
        os.chmod(self.auth, 0o600)
        self.cfg = S.Config(
            run_root=os.path.join(t, "run", "orca-mcp"),
            var_root=os.path.join(t, "var", "orca-mcp"),
            bridge_home=os.path.join(t, "home/orca"),
            worker_home=os.path.join(t, "home/orca-worker"),
            proc_root=os.path.join(t, "proc"),
            root_uid=UID, bridge_uid=UID, bridge_gid=GID, worker_uid=UID, worker_gid=GID,
            check_accounts=False,
            chown=lambda fd, u, g: None,
            boot_id=lambda: "boot-1",
            log=self.logs.append,
            lock_timeout=0.3,
            agent_paths={"omp": [os.path.join(t, "bin", "omp")], "grok": [os.path.join(t, "bin", "grok")]},
        )
        self.assertEqual(S.seed(self.cfg), 0)  # initialize layout and generation
        self.gen = self.current()["gen"]
        self.n = 0

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # helpers
    def p(self, *parts):
        return os.path.join(self.cfg.run_root, *parts)

    def current(self):
        with open(self.p("state", "current.json")) as f:
            return json.load(f)

    def launch_state(self, lid, gen=None):
        path = self.p("state", "g-" + (gen or self.gen), "launch", lid + ".json")
        if not os.path.exists(path):
            return None
        with open(path) as f:
            return json.load(f)

    def receipt(self, rid):
        path = self.p("receipts", rid + ".json")
        if not os.path.exists(path):
            return None
        with open(path) as f:
            return json.load(f)

    def lid(self):
        self.n += 1
        return "%032x" % (0xABC000 + self.n)

    def req(self, kind, lid, rid=None, gen=None, **extra):
        self.r = getattr(self, "r", 0) + 1
        rid = rid or "%s-%s-%d" % (kind, lid[-6:], self.r)
        obj = {"v": 3, "kind": kind, "requestId": rid, "gen": gen or self.gen, "launchId": lid}
        obj.update(extra)
        S.write_request(self.cfg, obj)
        return rid

    def install(self, lid, did="disp-1", tid="task-1", rid=None, gen=None, tok=None):
        g = gen or self.gen
        record = {
            "v": 1, "dispatchId": did, "taskId": tid,
            "capability": tok or token(g, lid, did, tid),
            "bridgeOrigin": "http://127.0.0.1:8787", "orchHelper": "/usr/local/lib/orca-mcp/orca-worker-orch.sh",
            "terminalHandle": "term-1",
        }
        return self.req("install", lid, rid=rid, gen=g, dispatchId=did, taskId=tid, record=record)

    def seed(self):
        return S.seed(self.cfg)

    def cap_exists(self, lid):
        return os.path.exists(self.p("worker-caps", lid + ".json"))

    def admitted(self, lid, gen=None):
        try:
            S.admission_check(self.cfg, gen or self.gen, lid)
            return True
        except S.NotCommitted:
            return False


class CommitTests(Base):
    def test_install_commits_publishes_and_copies_credential(self):
        lid = self.lid()
        rid = self.install(lid)
        self.assertEqual(self.seed(), 0)
        st = self.launch_state(lid)
        self.assertEqual(st["state"], "committed")
        self.assertTrue(st["wasCommitted"])
        self.assertEqual(self.receipt(rid)["outcome"], "committed")
        self.assertTrue(self.cap_exists(lid))
        self.assertEqual(stat.S_IMODE(os.stat(self.p("worker-caps", lid + ".json")).st_mode), 0o600)
        self.assertFalse(os.path.exists(self.p("state", "g-" + self.gen, "pending", lid + ".json")))
        with open(os.path.join(self.cfg.var_root, "dispatch", "disp-1.json")) as f:
            self.assertEqual(json.load(f), {"gen": self.gen, "launchId": lid})
        with open(os.path.join(self.cfg.worker_home, ".grok", "auth.json")) as f:
            self.assertIn("provider-secret", f.read())
        self.assertTrue(self.admitted(lid))
        self.assertEqual(os.listdir(self.p("cap-stage")), [])

    def test_replay_is_idempotent_and_reuse_keeps_first_decision(self):
        lid = self.lid()
        rid = self.install(lid)
        self.seed()
        first = self.receipt(rid)
        # identical replay
        self.install(lid, rid=rid)
        self.assertEqual(self.seed(), 0)
        self.assertEqual(self.receipt(rid), first)
        # same id, different content: logged, decision stands, launch untouched
        self.req("revoke", lid, rid=rid)
        self.seed()
        self.assertEqual(self.receipt(rid), first)
        self.assertEqual(self.launch_state(lid)["state"], "committed")
        self.assertTrue(any("request_id_reused" in m for m in self.logs))

    def test_second_install_for_committed_launch_is_conflict(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        rid2 = self.install(lid, did="disp-2")
        self.assertEqual(self.seed(), 1)
        self.assertEqual(self.receipt(rid2)["outcome"], "conflict")
        self.assertEqual(self.launch_state(lid)["dispatchId"], "disp-1")

    def test_invalid_token_claims_fail_without_publishing(self):
        lid = self.lid()
        rid = self.install(lid, tok=token(self.gen, "f" * 32, "disp-1", "task-1"))
        self.assertEqual(self.seed(), 1)
        self.assertEqual(self.receipt(rid)["outcome"], "failed")
        self.assertEqual(self.launch_state(lid)["reason"], "invalid_record")
        self.assertFalse(self.cap_exists(lid))

    def test_credential_failure_fails_launch_and_keeps_dispatch_bound(self):
        os.chmod(self.auth, 0o644)
        lid = self.lid()
        rid = self.install(lid)
        self.assertEqual(self.seed(), 1)
        st = self.launch_state(lid)
        self.assertEqual((st["state"], st["reason"], st["ownsDispatch"]), ("failed", "credential", True))
        self.assertEqual(self.receipt(rid)["outcome"], "failed")
        self.assertFalse(self.cap_exists(lid))
        # D stays bound to the failed launch: never bindable again
        lid2 = self.lid()
        os.chmod(self.auth, 0o600)
        rid2 = self.install(lid2)
        self.seed()
        self.assertEqual(self.launch_state(lid2)["reason"], "conflict_dispatch")
        self.assertEqual(self.receipt(rid2)["outcome"], "failed")

    def test_unsafe_existing_destination_is_replaced(self):
        lid = self.lid()
        dst = os.path.join(self.cfg.worker_home, ".grok")
        os.makedirs(dst, mode=0o700)
        with open(os.path.join(dst, "auth.json"), "w") as f:
            f.write('{"token":"provider-secret"}')
        os.chmod(os.path.join(dst, "auth.json"), 0o644)  # same bytes, unsafe mode
        self.install(lid)
        self.seed()
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(dst, "auth.json")).st_mode), 0o600)

    def test_v1_staging_files_are_rejected(self):
        stage = self.p("cap-stage")
        for name in ("disp-9.json", "disp-9.purge"):
            with open(os.path.join(stage, name), "w") as f:
                f.write("{}")
            os.chmod(os.path.join(stage, name), 0o600)
        self.assertEqual(self.seed(), 0)
        self.assertEqual(os.listdir(stage), [])
        self.assertFalse(os.path.exists(self.p("worker-caps", "disp-9.json")))

    def test_bad_request_mode_gets_invalid_receipt(self):
        lid = self.lid()
        rid = self.install(lid)
        os.chmod(self.p("cap-stage", rid + ".req"), 0o644)
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "invalid")
        self.assertIsNone(self.launch_state(lid))


class TransitionTests(Base):
    def test_cancel_before_install_blocks_install(self):
        lid = self.lid()
        c = self.req("cancel", lid)
        self.seed()
        i = self.install(lid)
        self.seed()
        self.assertEqual(self.receipt(c)["outcome"], "cancelled")
        self.assertEqual(self.receipt(i)["outcome"], "cancelled")
        self.assertFalse(self.cap_exists(lid))

    def test_cancel_and_install_same_run_in_name_order(self):
        lid = self.lid()
        self.req("cancel", lid, rid="a-cancel")
        self.install(lid, rid="b-install")
        self.seed()
        self.assertEqual(self.launch_state(lid)["state"], "cancelled")
        self.assertEqual(self.receipt("b-install")["outcome"], "cancelled")

    def test_revoke_before_install_is_permanent(self):
        lid = self.lid()
        r = self.req("revoke", lid)
        self.seed()
        i = self.install(lid)
        self.seed()
        st = self.launch_state(lid)
        self.assertEqual((st["state"], st["wasCommitted"]), ("revoked", False))
        self.assertEqual(self.receipt(r)["outcome"], "revoked")
        self.assertEqual(self.receipt(i)["outcome"], "revoked")
        self.assertFalse(self.cap_exists(lid))

    def test_cancel_after_commit_changes_nothing(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        c = self.req("cancel", lid)
        self.seed()
        self.assertEqual(self.receipt(c)["outcome"], "committed")
        self.assertTrue(self.admitted(lid))

    def test_revoke_after_commit_is_final(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        r = self.req("revoke", lid)
        self.seed()
        st = self.launch_state(lid)
        self.assertEqual((st["state"], st["wasCommitted"]), ("revoked", True))
        self.assertEqual(self.receipt(r)["cleanup"], "complete")
        self.assertFalse(self.cap_exists(lid))
        self.assertFalse(self.admitted(lid))
        again = self.install(lid, rid="install-again")
        self.seed()
        self.assertEqual(self.receipt(again)["outcome"], "revoked")
        self.assertEqual(self.launch_state(lid)["state"], "revoked")

    def test_conflict_loser_never_touches_winner(self):
        a, b = self.lid(), self.lid()
        self.install(a, did="disp-x")
        self.seed()
        rb = self.install(b, did="disp-x", tid="task-2")
        self.seed()
        self.assertEqual(self.launch_state(b)["reason"], "conflict_dispatch")
        self.assertFalse(self.launch_state(b)["ownsDispatch"])
        self.assertEqual(self.receipt(rb)["outcome"], "failed")
        self.req("revoke", b)
        self.seed()
        self.seed()  # and a reconcile pass
        self.assertTrue(self.cap_exists(a))
        self.assertTrue(self.admitted(a))

    def test_expired_generation_changes_nothing(self):
        lid = self.lid()
        rid = self.install(lid, gen="e" * 32)
        self.assertEqual(self.seed(), 1)
        self.assertEqual(self.receipt(rid)["outcome"], "expired")
        self.assertIsNone(self.launch_state(lid))


class CrashTests(Base):
    def test_crash_between_commit_and_publish_is_finished(self):
        lid = self.lid()
        rid = self.install(lid)
        orig = S.Run.publish
        S.Run.publish = lambda self_, l: False
        try:
            self.seed()
        finally:
            S.Run.publish = orig
        self.assertEqual(self.launch_state(lid)["state"], "committed")
        self.assertFalse(self.cap_exists(lid))
        self.assertFalse(self.admitted(lid))  # committed but not published: no exec
        self.assertIsNone(self.receipt(rid))  # no success answer before publication
        self.assertTrue(os.path.exists(self.p("cap-stage", rid + ".req")))
        self.seed()
        self.assertTrue(self.cap_exists(lid))
        self.assertTrue(self.admitted(lid))
        self.assertEqual(self.receipt(rid)["outcome"], "committed")

    def test_crash_before_receipt_is_rebuilt_before_newer_requests(self):
        lid = self.lid()
        rid = self.install(lid, rid="z-install")
        orig = S.Run.receipt

        def boom(self_, req, *a, **k):
            raise RuntimeError("crash")
        S.Run.receipt = boom
        try:
            with self.assertRaises(RuntimeError):
                self.seed()
        finally:
            S.Run.receipt = orig
        self.assertEqual(self.launch_state(lid)["state"], "committed")
        self.assertIsNone(self.receipt(rid))
        # A newer, earlier-sorting revoke arrives before the restart
        r = self.req("revoke", lid, rid="a-revoke")
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "committed")
        self.assertEqual(self.receipt(r)["outcome"], "revoked")
        self.assertEqual(self.launch_state(lid)["state"], "revoked")

    def test_crash_after_revocation_point_cleanup_retried(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        orig = S.Run.cleanup_files
        S.Run.cleanup_files = lambda self_, l, keep_published=False: "incomplete"
        try:
            r = self.req("revoke", lid)
            self.seed()
        finally:
            S.Run.cleanup_files = orig
        self.assertEqual(self.receipt(r)["outcome"], "revoked")
        self.assertEqual(self.receipt(r)["cleanup"], "incomplete")
        self.assertTrue(self.cap_exists(lid))
        self.assertFalse(self.admitted(lid))  # revoked state wins even with the file present
        self.seed()
        self.assertFalse(self.cap_exists(lid))

    def test_stray_pending_and_caps_are_cleaned(self):
        g = self.p("state", "g-" + self.gen, "pending")
        with open(os.path.join(g, "f" * 32 + ".json"), "w") as f:
            f.write("{}")
        with open(self.p("worker-caps", "disp-old.json"), "w") as f:
            f.write("{}")
        os.makedirs(self.p("worker-caps", "by-task"))
        self.seed()
        self.assertEqual(os.listdir(g), [])
        self.assertEqual(os.listdir(self.p("worker-caps")), [])

    def test_old_generation_trees_and_old_receipts_are_removed(self):
        os.makedirs(self.p("state", "g-" + "1" * 32, "launch"))
        with open(self.p("receipts", "old.json"), "w") as f:
            f.write("{}")
        os.utime(self.p("receipts", "old.json"), (1, 1))
        self.seed()
        self.assertFalse(os.path.exists(self.p("state", "g-" + "1" * 32)))
        self.assertFalse(os.path.exists(self.p("receipts", "old.json")))

    def test_missing_current_rotates_and_kills_old_launches(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        os.unlink(self.p("state", "current.json"))  # /run reset without reboot
        self.seed()
        new = self.current()["gen"]
        self.assertNotEqual(new, self.gen)
        self.assertFalse(self.admitted(lid, self.gen))
        self.assertFalse(self.cap_exists(lid))
        # The old dispatch id cannot be bound in the new generation
        self.gen = new
        lid2 = self.lid()
        self.install(lid2)
        self.seed()
        self.assertEqual(self.launch_state(lid2)["reason"], "conflict_dispatch")

    def test_lock_timeout(self):
        fd = os.open(os.path.join(self.cfg.var_root, "lock", "seed.lock"), os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            with self.assertRaises(S.Refused) as cm:
                self.seed()
            self.assertEqual(cm.exception.code, S.EXIT_LOCK)
        finally:
            os.close(fd)

    def test_unsafe_stage_mode_refuses(self):
        os.chmod(self.p("cap-stage"), 0o755)
        with self.assertRaises(S.Unsafe):
            self.seed()



class RobustnessTests(Base):
    def launch_path(self, lid):
        return self.p("state", "g-" + self.gen, "launch", lid + ".json")

    def test_invalid_launch_record_is_not_absent(self):
        lid = self.lid()
        os.makedirs(os.path.dirname(self.launch_path(lid)), exist_ok=True)
        with open(self.launch_path(lid), "w") as f:
            f.write("{not json")
        rid = self.install(lid)
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "state_invalid")
        self.assertFalse(self.cap_exists(lid))
        with open(self.launch_path(lid)) as f:
            self.assertEqual(f.read(), "{not json")  # kept for the operator

    def test_purge_refuses_with_invalid_launch_record(self):
        lid = self.lid()
        os.makedirs(os.path.dirname(self.launch_path(lid)), exist_ok=True)
        with open(self.launch_path(lid), "w") as f:
            json.dump({"launchId": "f" * 32, "gen": self.gen, "state": "committed"}, f)
        with self.assertRaises(S.Refused) as cm:
            S.purge(self.cfg, {})
        self.assertIn("unreadable", str(cm.exception))

    def test_numeric_ids_are_invalid_not_a_crash(self):
        lid = self.lid()
        rid = self.req("install", lid, dispatchId=7, taskId="task-1", record={})
        rid2 = self.req("revoke", lid)
        self.assertEqual(self.seed(), 1)
        self.assertTrue(self.receipt(rid)["outcome"].startswith("invalid"))
        self.assertIsNotNone(self.receipt(rid2))

    def test_io_error_in_one_request_does_not_stop_later_ones(self):
        a, b = self.lid(), self.lid()
        r1 = self.install(a, rid="a-install")
        r2 = self.req("revoke", b, rid="b-revoke")
        orig = S.copy_credential

        def boom(cfg):
            raise OSError(5, "EIO")
        S.copy_credential = boom
        try:
            self.seed()
        finally:
            S.copy_credential = orig
        self.assertEqual(self.receipt(r1)["outcome"], "failed")
        self.assertEqual(self.receipt(r2)["outcome"], "revoked")

    def test_unexpected_error_in_decide_is_isolated(self):
        a, b = self.lid(), self.lid()
        self.install(a, rid="a-install")
        r2 = self.req("revoke", b, rid="b-revoke")
        orig = S.Run.commit

        def boom(self_, req):
            raise OSError(5, "EIO")
        S.Run.commit = boom
        try:
            self.assertEqual(self.seed(), 1)
        finally:
            S.Run.commit = orig
        self.assertEqual(self.receipt(r2)["outcome"], "revoked")
        self.assertTrue(os.path.exists(self.p("cap-stage", "a-install.req")))

    def test_request_history_is_bounded(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        for i in range(S.MAX_RECORDED_REQUESTS + 10):
            self.req("cancel", lid, rid="c-%03d" % i)
        self.seed()
        self.assertLessEqual(len(self.launch_state(lid)["requests"]), S.MAX_RECORDED_REQUESTS)

    def test_purge_removes_credential_temporaries(self):
        g = os.path.join(self.cfg.worker_home, ".grok")
        os.makedirs(g, exist_ok=True)
        strays = [os.path.join(g, n) for n in (".auth.json.0123456789abcdef.tmp", ".auth.json.seed.4242")]
        unrelated = os.path.join(g, ".auth.json.notes.tmp")
        for path in strays + [unrelated]:
            with open(path, "w") as f:
                f.write("secret")
        self.assertEqual(S.purge(self.cfg, {"SUDO_UID": str(UID)}), 0)
        for path in strays:
            self.assertFalse(os.path.exists(path))
        self.assertTrue(os.path.exists(unrelated))  # not a name this helper writes

    def test_lost_launch_directory_retires_the_generation(self):
        lid = self.lid()
        self.req("revoke", lid)  # pre-install tombstone
        self.seed()
        shutil.rmtree(self.p("state", "g-" + self.gen, "launch"))
        rid = self.install(lid)  # delayed install pinned to the old generation
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "expired")
        self.assertNotEqual(self.current()["gen"], self.gen)
        self.assertFalse(self.cap_exists(lid))

    def test_unreadable_boot_id_refuses(self):
        def boom():
            raise OSError(5, "EIO")
        self.cfg.boot_id = boom
        with self.assertRaises(S.Unsafe):
            self.seed()

    def test_generation_from_another_boot_is_retired(self):
        self.cfg.boot_id = lambda: "boot-2"
        self.seed()
        self.assertNotEqual(self.current()["gen"], self.gen)
        self.assertEqual(self.current()["bootId"], "boot-2")

    def test_deeply_nested_request_is_invalid_and_others_run(self):
        lid = self.lid()
        deep = "[" * 100000 + "]" * 100000
        path = self.p("cap-stage", "a-deep.req")
        with open(path, "w") as f:
            f.write('{"v":3,"requestId":"a-deep","x":%s}' % deep[:60000])
        os.chmod(path, 0o600)
        r2 = self.req("revoke", lid, rid="b-revoke")
        self.seed()
        self.assertEqual(self.receipt("a-deep")["outcome"], "invalid")
        self.assertEqual(self.receipt(r2)["outcome"], "revoked")

    def test_launch_record_missing_history_flag_is_invalid(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        path = self.launch_path(lid)
        with open(path) as f:
            st = json.load(f)
        del st["wasCommitted"]
        with open(path, "w") as f:
            json.dump(st, f)
        rid = self.req("revoke", lid)
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "state_invalid")

    def test_failed_write_quarantines_that_launch_for_the_rest_of_the_run(self):
        lid = self.lid()
        r1 = self.req("revoke", lid, rid="a-revoke")
        r2 = self.install(lid, rid="b-install")
        orig = S.Run.write_launch
        calls = []

        def flaky(self_, st):
            orig(self_, st)  # the write lands...
            calls.append(st["launchId"])
            if len(calls) == 1:
                raise OSError(5, "EIO")  # ...but its fsync reports an error
        S.Run.write_launch = flaky
        try:
            self.seed()
        finally:
            S.Run.write_launch = orig
        self.assertEqual(self.receipt(r2)["outcome"], "state_invalid")
        self.assertFalse(self.cap_exists(lid))
        self.seed()  # next run reloads the tombstone and answers the revoke
        self.assertEqual(self.launch_state(lid)["state"], "revoked")
        self.assertIsNotNone(self.receipt(r1))

    def test_unpublished_commit_then_revoke_is_not_reported_as_success(self):
        lid = self.lid()
        rid = self.install(lid)
        orig = S.Run.publish
        S.Run.publish = lambda self_, l: False
        try:
            self.seed()
            for i in range(S.MAX_RECORDED_REQUESTS + 5):
                self.req("cancel", lid, rid="c-%03d" % i)
            self.seed()
            self.assertIsNone(self.receipt(rid))  # still unanswered; its decision was not evicted
            self.req("revoke", lid)
            self.seed()  # revoked while the install is still unpublished
        finally:
            S.Run.publish = orig
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "revoked")
        self.assertIn("before publication", self.receipt(rid)["detail"])

    def test_lock_is_taken_before_run_is_opened(self):
        fd = os.open(os.path.join(self.cfg.var_root, "lock", "seed.lock"), os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_EX)
        shutil.rmtree(self.cfg.run_root)
        try:
            with self.assertRaises(S.Refused):
                self.seed()
            self.assertFalse(os.path.exists(self.cfg.run_root))
        finally:
            os.close(fd)


class ContradictionTests(unittest.TestCase):
    def rec(self, **kw):
        st = {"v": S.PROTOCOL, "gen": "1", "launchId": "a" * 32, "state": "failed",
              "wasCommitted": False, "ownsDispatch": False, "requests": {}}
        st.update(kw)
        return st

    def test_baseline_is_valid(self):
        self.assertTrue(S.valid_launch_record(self.rec(), "1", "a" * 32))

    def test_successful_revoke_on_unrevoked_record_is_invalid(self):
        st = self.rec(requests={"r1": {"kind": "revoke", "digest": "d", "outcome": "revoked"}})
        self.assertFalse(S.valid_launch_record(st, "1", "a" * 32))
        st["state"] = "revoked"
        self.assertTrue(S.valid_launch_record(st, "1", "a" * 32))

    def test_any_revoked_answer_on_unrevoked_record_is_invalid(self):
        for kind in ("install", "cancel"):
            st = self.rec(requests={"r1": {"kind": kind, "digest": "d", "outcome": "revoked"}})
            self.assertFalse(S.valid_launch_record(st, "1", "a" * 32), kind)

    def test_published_without_commit_is_invalid(self):
        self.assertFalse(S.valid_launch_record(self.rec(published=True), "1", "a" * 32))
        self.assertTrue(S.valid_launch_record(self.rec(published=False), "1", "a" * 32))


class Round3Tests(Base):
    def launch_path(self, lid):
        return self.p("state", "g-" + self.gen, "launch", lid + ".json")

    def committed(self):
        lid = self.lid()
        rid = self.install(lid)
        self.seed()
        return lid, rid

    def test_purge_refuses_live_launch_when_pending_dir_is_missing(self):
        lid, _ = self.committed()
        shutil.rmtree(self.p("state", "g-" + self.gen, "pending"))
        with self.assertRaises(S.Refused) as cm:
            S.purge(self.cfg, {})
        self.assertIn(lid, str(cm.exception))

    def test_purge_refuses_when_launch_dir_is_missing(self):
        self.committed()
        shutil.rmtree(self.p("state", "g-" + self.gen, "launch"))
        with self.assertRaises(S.Refused):
            S.purge(self.cfg, {})

    def test_group_writable_launch_record_is_not_trusted(self):
        lid, _ = self.committed()
        os.chmod(self.launch_path(lid), 0o664)
        self.assertFalse(self.admitted(lid))
        rid = self.req("revoke", lid)
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "state_invalid")

    def test_launcher_rejects_a_record_the_seed_rejects(self):
        lid, _ = self.committed()
        with open(self.launch_path(lid)) as f:
            st = json.load(f)
        del st["wasCommitted"]
        with open(self.launch_path(lid), "w") as f:
            json.dump(st, f)
        self.assertFalse(self.admitted(lid))

    def test_genuine_crash_between_commit_and_publication(self):
        lid = self.lid()
        rid = self.install(lid)
        orig = S.Run.publish

        def crash(self_, l):
            raise RuntimeError("power loss")
        S.Run.publish = crash
        try:
            with self.assertRaises(RuntimeError):
                self.seed()
        finally:
            S.Run.publish = orig
        self.assertEqual(self.launch_state(lid)["state"], "committed")
        self.assertIsNone(self.receipt(rid))
        self.assertFalse(self.admitted(lid))
        self.seed()
        self.assertTrue(self.admitted(lid))
        self.assertEqual(self.receipt(rid)["outcome"], "committed")

    def test_undecodable_token_claims_get_an_invalid_receipt(self):
        lid = self.lid()
        rid = self.install(lid, tok="v3.%s.sig" % ("[" * 50000))
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "invalid")

    def test_published_then_revoked_install_replays_as_committed(self):
        lid, rid = self.committed()
        self.req("revoke", lid)
        self.seed()
        os.unlink(self.p("receipts", rid + ".json"))  # receipt expired
        self.install(lid, rid=rid)  # the bridge retries the same request
        self.seed()
        self.assertEqual(self.receipt(rid)["outcome"], "committed")

    def test_purge_removes_legacy_capability_temp(self):
        d = os.path.join(self.cfg.worker_home, ".orca-worker")
        os.makedirs(d, exist_ok=True)
        stray = os.path.join(d, ".current-cap.seed.77")
        with open(stray, "w") as f:
            f.write("x")
        self.assertEqual(S.purge(self.cfg, {"SUDO_UID": str(UID)}), 0)
        self.assertFalse(os.path.exists(stray))

class PurgeTests(Base):
    def write_proc(self, pid, uid):
        d = os.path.join(self.cfg.proc_root, str(pid))
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "status"), "w") as f:
            f.write("Name:\tx\nUid:\t%d\t%d\t%d\t%d\n" % (uid, uid, uid, uid))

    def test_operator_only(self):
        with self.assertRaises(S.Refused) as cm:
            S.purge(self.cfg, {"SUDO_UID": "997"})
        self.assertEqual(cm.exception.code, S.EXIT_PURGE_REFUSED)

    def test_refuses_with_live_launch(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        with self.assertRaises(S.Refused) as cm:
            S.purge(self.cfg, {})
        self.assertIn(lid, str(cm.exception))
        self.assertTrue(os.path.exists(os.path.join(self.cfg.worker_home, ".grok", "auth.json")))

    def test_refuses_with_worker_process(self):
        self.write_proc(4242, UID)
        with self.assertRaises(S.Refused):
            S.purge(self.cfg, {})

    def test_purge_after_release_removes_everything_and_expires_old_work(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        self.req("revoke", lid)
        self.seed()
        delayed = self.install(self.lid(), did="disp-late")  # pinned to the old generation
        self.write_proc(5, UID + 1)
        self.assertEqual(S.purge(self.cfg, {"SUDO_UID": str(UID)}), 0)
        self.assertNotEqual(self.current()["gen"], self.gen)
        self.assertFalse(os.path.exists(os.path.join(self.cfg.worker_home, ".grok", "auth.json")))
        self.assertEqual(os.listdir(self.p("worker-caps")), [])
        self.seed()
        self.assertEqual(self.receipt(delayed)["outcome"], "expired")
        # dispatch records survive purge
        self.assertTrue(os.path.exists(os.path.join(self.cfg.var_root, "dispatch", "disp-1.json")))


class ReaderTests(Base):
    def committed(self, did="disp-1", tid="task-1"):
        lid = self.lid()
        self.install(lid, did=did, tid=tid)
        self.seed()
        return lid

    def env(self, lid, **extra):
        e = {"ORCA_WORKER_LAUNCH_ID": lid, "ORCA_WORKER_GEN": self.gen}
        e.update(extra)
        return e

    def test_resolve_by_environment(self):
        lid = self.committed()
        path = S.resolve_main(["--", "orchestration", "send", "--dispatch-id", "disp-1"], self.cfg, self.env(lid))
        self.assertEqual(path, self.p("worker-caps", lid + ".json"))

    def test_resolve_rejects_disagreeing_argv_or_env_file(self):
        lid = self.committed()
        for argv, env in (
            (["--dispatch-id", "disp-2"], self.env(lid)),
            (["--task-id", "task-9"], self.env(lid)),
            ([], self.env(lid, ORCA_WORKER_CAP_FILE="/tmp/other.json")),
        ):
            with self.assertRaises(S.Refused) as cm:
                S.resolve_main(argv, self.cfg, env)
            self.assertEqual(cm.exception.code, S.EXIT_NO_CAPABILITY)

    def test_resolve_by_dispatch_after_environment_loss(self):
        lid = self.committed()
        path = S.resolve_main(["send", "--dispatch-id", "disp-1"], self.cfg, {})
        self.assertEqual(path, self.p("worker-caps", lid + ".json"))

    def test_no_task_only_fallback(self):
        self.committed()
        with self.assertRaises(S.Refused):
            S.resolve_main(["send", "--task-id", "task-1"], self.cfg, {})

    def test_revoked_worker_child_is_not_routed(self):
        lid = self.committed()
        self.req("revoke", lid)
        self.seed()
        for env, argv in ((self.env(lid), []), ({}, ["--dispatch-id", "disp-1"])):
            with self.assertRaises(S.Refused):
                S.resolve_main(argv, self.cfg, env)

    def test_launch_main_grammar_and_gate(self):
        agent = os.path.join(self.tmp, "bin", "omp")
        with open(agent, "w") as f:
            f.write("#!/bin/sh\n")
        os.chmod(agent, 0o755)
        lid = self.committed()
        path, args, env = S.launch_main(["--gen", self.gen, "--launch-id", lid, "--", "omp"], self.cfg,
                                        {"TERM": "xterm-256color", "ORCA_BRIDGE_TOKEN": "leak", "LD_PRELOAD": "x"})
        self.assertEqual(path, os.path.realpath(agent))
        self.assertEqual(args[1:], ["--auto-approve"])
        self.assertEqual(env["ORCA_WORKER_LAUNCH_ID"], lid)
        self.assertEqual(env["ORCA_WORKER_DISPATCH_ID"], "disp-1")
        self.assertEqual(env["HOME"], self.cfg.worker_home)
        self.assertEqual(env["TERM"], "xterm-256color")
        self.assertNotIn("ORCA_BRIDGE_TOKEN", env)
        self.assertNotIn("LD_PRELOAD", env)
        for bad in (["--gen", self.gen, "--launch-id", lid, "--", "node"],
                    ["--gen", self.gen, "--launch-id", lid, "omp"],
                    ["--launch-id", lid, "--gen", self.gen, "--", "omp"],
                    ["--gen", self.gen, "--launch-id", lid, "--", "omp", "--extra"]):
            with self.assertRaises(S.Refused) as cm:
                S.launch_main(bad, self.cfg, {})
            self.assertEqual(cm.exception.code, S.EXIT_USAGE)
        self.req("revoke", lid)
        self.seed()
        with self.assertRaises(S.Refused) as cm:
            S.launch_main(["--gen", self.gen, "--launch-id", lid, "--", "omp"], self.cfg, {})
        self.assertEqual(cm.exception.code, S.EXIT_NOT_COMMITTED)

    def test_launch_refuses_writable_agent(self):
        agent = os.path.join(self.tmp, "bin", "grok")
        with open(agent, "w") as f:
            f.write("#!/bin/sh\n")
        os.chmod(agent, 0o777)
        lid = self.committed()
        with self.assertRaises(S.Unsafe):
            S.launch_main(["--gen", self.gen, "--launch-id", lid, "--", "grok"], self.cfg, {})

    def test_tampered_capability_file_is_refused(self):
        lid = self.committed()
        cap = self.p("worker-caps", lid + ".json")
        with open(cap) as f:
            rec = json.load(f)
        rec["capability"] = token(self.gen, lid, "disp-1", "task-1") + "x"
        with open(cap, "w") as f:
            json.dump(rec, f)
        self.assertFalse(self.admitted(lid))


class WrapperTests(Base):
    def argv(self, lid, agent="omp"):
        return ["--gen", self.gen, "--launch-id", lid, "--task-id", "task-1", "--", agent]

    def test_committed_launch_execs_launcher_via_sudo(self):
        lid = self.lid()
        self.install(lid)
        self.seed()
        exec_argv, env = S.wrapper_main(self.argv(lid), self.cfg, {"ORCA_BRIDGE_TOKEN": "x", "TERM": "xterm"})
        self.assertEqual(exec_argv[:6], [self.cfg.sudo_path, "-n", "-u", "orca-worker", "--", self.cfg.launcher_path])
        self.assertEqual(exec_argv[6:], ["--gen", self.gen, "--launch-id", lid, "--", "omp"])
        self.assertNotIn("ORCA_BRIDGE_TOKEN", env)

    def test_timeout_cancels_and_never_execs(self):
        lid = self.lid()
        clock = [1000.0]
        self.cfg.now = lambda: clock[0]
        self.cfg.sleep = lambda s: clock.__setitem__(0, clock[0] + 50)
        with self.assertRaises(S.Refused) as cm:
            S.wrapper_main(self.argv(lid), self.cfg, {"ORCA_WORKER_CAP_WAIT_SEC": "5"}, run_seed=lambda: S.seed(self.cfg))
        self.assertEqual(cm.exception.code, S.EXIT_NOT_COMMITTED)
        self.assertEqual(self.launch_state(lid)["state"], "cancelled")
        # a late install is refused
        i = self.install(lid)
        self.seed()
        self.assertEqual(self.receipt(i)["outcome"], "cancelled")

    def test_timeout_but_commit_won_execs(self):
        lid = self.lid()
        self.install(lid, rid="a-install")  # sorts before the wrapper's cancel
        clock = [0.0]
        self.cfg.now = lambda: clock[0]
        self.cfg.sleep = lambda s: clock.__setitem__(0, clock[0] + 50)
        exec_argv, _ = S.wrapper_main(self.argv(lid), self.cfg, {"ORCA_WORKER_CAP_WAIT_SEC": "5"},
                                      run_seed=lambda: S.seed(self.cfg))
        self.assertIn(lid, exec_argv)

    def test_revoked_or_other_generation_stops(self):
        lid = self.lid()
        self.req("revoke", lid)
        self.seed()
        with self.assertRaises(S.Refused):
            S.wrapper_main(self.argv(lid), self.cfg, {}, run_seed=lambda: None)
        lid2 = self.lid()
        argv = self.argv(lid2)
        argv[1] = "d" * 32
        with self.assertRaises(S.Refused):
            S.wrapper_main(argv, self.cfg, {}, run_seed=lambda: None)

    def test_grammar(self):
        with self.assertRaises(S.Refused) as cm:
            S.wrapper_main(["--launch-id", "x", "omp"], self.cfg, {})
        self.assertEqual(cm.exception.code, S.EXIT_USAGE)


if __name__ == "__main__":
    unittest.main()
