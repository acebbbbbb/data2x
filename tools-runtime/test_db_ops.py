# -*- coding: utf-8 -*-
"""DB-04 / DB-06 部署脚本单测：crontab / compose 默认值、cron-run.sh 锁忙告警、verify_sync 超时、scheduler 超时回收。

运行：python -m unittest discover -s tools-runtime -p "test_*.py" -v
"""
import ast
import importlib.util
import io
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)  # data2x/
if HERE not in sys.path:
    sys.path.insert(0, HERE)

os.environ.setdefault("DATA2X_DORIS_DSN", "mysql://mock_user:mock_pass@127.0.0.1:9030/mock_db")


def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _git_bash():
    """Windows 上优先用 Git for Windows 的 bash（WSL 的 bash 在本机不可用）。"""
    if os.name == "nt":
        for cand in (
            r"C:\Program Files\Git\bin\bash.exe",
            r"C:\Program Files\Git\usr\bin\bash.exe",
        ):
            if os.path.isfile(cand):
                return cand
        return None
    return shutil.which("bash")


class DeployDefaultsTests(unittest.TestCase):
    def test_crontab_defaults_to_all(self):
        with open(os.path.join(REPO, "docker", "crontab"), "r", encoding="utf-8") as f:
            text = f.read()
        self.assertIn('--jobs "${DATA2X_VERIFY_JOBS:-all}"', text)
        self.assertNotIn("179,180,181", text)

    def test_compose_verify_jobs_default_is_all_not_old_ids(self):
        with open(os.path.join(REPO, "docker-compose.split.yml"), "r", encoding="utf-8") as f:
            text = f.read()
        self.assertIn('DATA2X_VERIFY_JOBS: "${DATA2X_VERIFY_JOBS:-all}"', text)
        self.assertNotIn("179,180,181,182,183,184,185,186,187,188,189,190,193,201,382,383,384,392", text)

    def test_cronrun_has_stale_lock_alert(self):
        with open(os.path.join(REPO, "docker", "cron-run.sh"), "r", encoding="utf-8") as f:
            text = f.read()
        self.assertIn("DATA2X_LOCK_STALE_SECONDS", text)
        self.assertIn("[cron][ALERT]", text)
        self.assertIn("stale-lock", text)
        self.assertIn("exec 9>>", text, "锁忙时不能截断持锁者锁文件")


class CronRunShellTests(unittest.TestCase):
    """用导出函数 stub 掉 flock，验证 cron-run.sh 的锁忙分支逻辑（Git Bash / Linux bash 均可）。"""

    def setUp(self):
        self.bash = _git_bash()
        if not self.bash:
            self.skipTest("本机没有可用的 bash")
        self.script = os.path.join(REPO, "docker", "cron-run.sh")
        self.tmp = tempfile.mkdtemp(prefix="d2x-cronrun-")
        self.lockdir = os.path.join(self.tmp, "locks")
        os.makedirs(self.lockdir)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _posix(self, p):
        return p.replace("\\", "/")

    def _run(self, args, env_extra, fake_busy=False, busy=0):
        script = self._posix(self.script)
        lockdir = self._posix(self.lockdir)
        cmd = [
            self.bash, "-c",
            'flock() { if [ "${FAKE_FLOCK_BUSY:-0}" = "1" ]; then return 1; fi; return 0; }; '
            'export -f flock; exec bash "$1" verify -- "${@:2}"',
            "arg0", script,
        ] + args
        env = dict(os.environ)
        env.update(env_extra)
        env["DATA2X_LOCK_DIR"] = lockdir
        env["FAKE_FLOCK_BUSY"] = "1" if fake_busy else "0"
        return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", env=env, timeout=30)

    def _write_lock(self, started):
        with open(os.path.join(self.lockdir, "verify.lock"), "w", encoding="utf-8") as f:
            f.write("pid=4242 started=%s name=verify\n" % started)

    def test_busy_below_threshold_skips_with_exit_zero(self):
        now = int(time.time())
        self._write_lock(now)
        p = self._run(["true"], {"DATA2X_LOCK_STALE_SECONDS": "60"}, fake_busy=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("skip", p.stdout)
        self.assertNotIn("ALERT", p.stderr)

    def test_busy_above_threshold_alerts_and_exits_nonzero(self):
        old = int(time.time()) - 100
        self._write_lock(old)
        p = self._run(["true"], {"DATA2X_LOCK_STALE_SECONDS": "10"}, fake_busy=True)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("[cron][ALERT]", p.stderr)
        self.assertIn("stale-lock", p.stderr)
        self.assertIn("holder_pid=4242", p.stderr)

    def test_busy_uses_lockfile_mtime_when_metadata_missing(self):
        path = os.path.join(self.lockdir, "verify.lock")
        with open(path, "w", encoding="utf-8") as f:
            f.write("garbage\n")
        old = time.time() - 200
        os.utime(path, (old, old))
        p = self._run(["true"], {"DATA2X_LOCK_STALE_SECONDS": "10"}, fake_busy=True)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("[cron][ALERT]", p.stderr)

    def test_acquire_records_holder_and_propagates_child_exit_code(self):
        p = self._run(["bash", "-c", "exit 7"], {"DATA2X_LOCK_STALE_SECONDS": "60"})
        self.assertEqual(p.returncode, 7, p.stderr)
        self.assertIn("run name=verify", p.stdout)
        self.assertIn("done name=verify exit=7", p.stdout)
        with open(os.path.join(self.lockdir, "verify.lock"), "r", encoding="utf-8") as f:
            content = f.read()
        self.assertIn("pid=", content)
        self.assertIn("started=", content)

    def test_dash_n_static(self):
        p = subprocess.run([self.bash, "-n", self._posix(self.script)], capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)


class VerifySyncTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.vs = _load_module("verify_sync_under_test", os.path.join(HERE, "verify_sync.py"))

    def test_load_conn_kinds_accepts_list_and_items(self):
        old = self.vs.api
        try:
            self.vs.api = lambda path: [{"id": 7, "kind": "mysql"}]
            self.assertEqual(self.vs.load_conn_kinds(), {7: "mysql"})
            self.vs.api = lambda path: {"items": [{"id": 7, "kind": "MySQL"}]}
            self.assertEqual(self.vs.load_conn_kinds(), {7: "mysql"})
            self.vs.api = lambda path: {"items": [{"id": 7}]}
            with self.assertRaises(RuntimeError):
                self.vs.load_conn_kinds()
            self.vs.api = lambda path: [{"kind": "mysql"}]
            with self.assertRaises(RuntimeError):
                self.vs.load_conn_kinds()
            self.vs.api = lambda path: "not-a-list"
            with self.assertRaises(RuntimeError):
                self.vs.load_conn_kinds()
        finally:
            self.vs.api = old

    def test_collect_refuses_missing_kind_instead_of_defaulting_hana(self):
        old = self.vs.api
        try:
            self.vs.api = lambda path: {
                "id": 1, "source_conn_id": 7,
                "tables": [{"source_table": "T", "target_table": "T", "source_schema": "S"}],
            }
            with self.assertRaises(RuntimeError):
                self.vs.collect([1], set(), {})
            rows = self.vs.collect([1], set(), {7: "mysql"})
            self.assertEqual(rows[0]["kind"], "mysql")
        finally:
            self.vs.api = old

    def test_source_count_rejects_missing_kind(self):
        with self.assertRaises(RuntimeError):
            self.vs.source_count({"kind": "", "src": "T", "conn": 7})

    def test_source_count_mysql_uses_backticks(self):
        seen = {}

        class FakeResp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        def fake_urlopen(url, timeout=None, **kw):
            seen["url"] = url
            return FakeResp(b'{"rows": [[5]]}')

        old = self.vs._d2x_auth.urlopen
        try:
            self.vs._d2x_auth.urlopen = fake_urlopen
            n = self.vs.source_count({"kind": "mysql", "src": "T", "schema": "S", "conn": 7, "where": ""})
        finally:
            self.vs._d2x_auth.urlopen = old
        self.assertEqual(n, 5)
        self.assertIn("%60S%60.%60T%60", seen["url"], "MySQL 源计数必须用反引号库表")

    def test_doris_count_translates_only_hana_source(self):
        """CR-007：verify_sync 的 Doris 计数也按源连接类型分流（MySQL 源不翻译 ||）。"""
        class FakeCursor:
            def __init__(self):
                self.sql = None

            def execute(self, q):
                self.sql = q

            def fetchone(self):
                return (7,)

        class FakeConn:
            def __init__(self):
                self.cur = FakeCursor()
                self.closed = False

            def cursor(self):
                return self.cur

            def close(self):
                self.closed = True

        conns = []

        def fake_connect(timeout=30):
            c = FakeConn()
            conns.append(c)
            return c

        old = self.vs._d2x_doris.connect
        self.vs._d2x_doris.connect = fake_connect
        try:
            n_mysql = self.vs.doris_count("T", "A || B", "SAPDATA", "mysql")
            n_hana = self.vs.doris_count("T", "A || B", "SAPDATA", "hana")
        finally:
            self.vs._d2x_doris.connect = old
        self.assertEqual((n_mysql, n_hana), (7, 7))
        mysql_sql, hana_sql = conns[0].cur.sql, conns[1].cur.sql
        self.assertTrue(mysql_sql.endswith("where A || B"), mysql_sql)
        self.assertNotIn("CONCAT", mysql_sql)
        self.assertIn("CONCAT(A,B)", hana_sql)
        self.assertTrue(all(c.closed for c in conns))

    def test_sync_one_timeout_kills_child_and_returns_nonzero(self):
        tmp = tempfile.mkdtemp(prefix="d2x-synctimeout-")
        try:
            script = os.path.join(tmp, "slow_refresh.py")
            with open(script, "w", encoding="utf-8") as f:
                f.write("import time\ntime.sleep(60)\n")
            old_env = {k: os.environ.get(k) for k in ("DATA2X_REFRESH_TABLE", "DATA2X_SYNC_TIMEOUT_SECONDS")}
            os.environ["DATA2X_REFRESH_TABLE"] = script
            os.environ["DATA2X_SYNC_TIMEOUT_SECONDS"] = "0.8"
            try:
                t0 = time.time()
                ok, note = self.vs.sync_one({"dst": "T", "job": 1})
                elapsed = time.time() - t0
            finally:
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            self.assertFalse(ok)
            self.assertIn("超时", note)
            self.assertLess(elapsed, 15.0, "超时后必须终止子进程并按时返回")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_sync_one_normal_exit_code(self):
        tmp = tempfile.mkdtemp(prefix="d2x-syncok-")
        try:
            script = os.path.join(tmp, "ok_refresh.py")
            with open(script, "w", encoding="utf-8") as f:
                f.write("print('ok done')\n")
            old = os.environ.get("DATA2X_REFRESH_TABLE")
            os.environ["DATA2X_REFRESH_TABLE"] = script
            try:
                ok, note = self.vs.sync_one({"dst": "T", "job": 1})
            finally:
                if old is None:
                    os.environ.pop("DATA2X_REFRESH_TABLE", None)
                else:
                    os.environ["DATA2X_REFRESH_TABLE"] = old
            self.assertTrue(ok)
            self.assertIn("ok done", note)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.path = os.path.join(REPO, "docker", "scheduler.py")
        with open(self.path, "r", encoding="utf-8") as f:
            self.text = f.read()

    def test_scheduler_parses_and_has_timeout_recycle(self):
        ast.parse(self.text)
        self.assertIn("DATA2X_CRON_TASK_TIMEOUT_SECONDS", self.text)
        self.assertIn("start_new_session", self.text)
        self.assertIn("SIGTERM", self.text)
        self.assertIn("SIGKILL", self.text)
        self.assertIn("p.wait(timeout=5)", self.text)
        self.assertIn("os.killpg", self.text)

    def test_task_timeout_parser_static(self):
        tree = ast.parse(self.text)
        funcs = {n.name for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)}
        self.assertIn("_task_timeout_seconds", funcs)
        self.assertIn("_signal_tree", funcs)

    def _load_scheduler(self):
        """Windows 没有 fcntl：注入最小 stub 后加载，仅用于测试超时回收状态机。"""
        injected = False
        if "fcntl" not in sys.modules:
            import types
            fake = types.ModuleType("fcntl")
            fake.flock = lambda *a, **k: None
            fake.LOCK_EX = 1
            fake.LOCK_NB = 2
            sys.modules["fcntl"] = fake
            injected = True
        mod = _load_module("scheduler_under_test_%d" % (len(sys.modules) + 1), self.path)
        if injected:
            sys.modules.pop("fcntl", None)
        return mod

    def test_task_timeout_env_override(self):
        mod = self._load_scheduler()
        old = os.environ.pop("DATA2X_CRON_TASK_TIMEOUT_SECONDS", None)
        try:
            self.assertEqual(mod._task_timeout_seconds({}), 21600.0)
            self.assertEqual(mod._task_timeout_seconds({"DATA2X_CRON_TASK_TIMEOUT_SECONDS": "12"}), 12.0)
            self.assertEqual(mod._task_timeout_seconds({"DATA2X_CRON_TASK_TIMEOUT_SECONDS": "bad"}), 21600.0)
            self.assertEqual(mod._task_timeout_seconds({"DATA2X_CRON_TASK_TIMEOUT_SECONDS": "0"}), 21600.0)
        finally:
            if old is not None:
                os.environ["DATA2X_CRON_TASK_TIMEOUT_SECONDS"] = old

    def test_reap_children_sigterm_then_sigkill_then_reap(self):
        mod = self._load_scheduler()
        signals = []
        old = mod._signal_tree
        mod._signal_tree = lambda p, sig: signals.append((p, sig))

        class FakeProc:
            def __init__(self):
                self.pid = 4321
                self.rc = None

            def poll(self):
                return self.rc

        try:
            proc = FakeProc()
            children = {4321: [proc, "2026-12-31 04:00", 25, 100.0, None]}
            # 未到超时：不动
            mod._reap_children(children, 10.0, 105.0)
            self.assertEqual(signals, [])
            self.assertIsNone(children[4321][4])
            # 到超时：SIGTERM，记录 5s 后 SIGKILL 时刻
            mod._reap_children(children, 10.0, 110.5)
            self.assertEqual(signals, [(proc, signal.SIGTERM)])
            self.assertAlmostEqual(children[4321][4], 115.5)
            # 5s 宽限后仍存活：SIGKILL
            mod._reap_children(children, 10.0, 115.6)
            self.assertEqual(signals[-1], (proc, mod._SIGKILL))
            self.assertEqual(len(signals), 2)
            # 进程退出：下一 tick 回收并从 children 移除
            proc.rc = -9
            mod._reap_children(children, 10.0, 116.0)
            self.assertEqual(children, {})
        finally:
            mod._signal_tree = old

    def test_reap_children_reaps_normal_exit(self):
        mod = self._load_scheduler()

        class FakeProc:
            def __init__(self):
                self.rc = 0

            def poll(self):
                return self.rc

        children = {99: [FakeProc(), "k", 7, 100.0, None]}
        mod._reap_children(children, 10.0, 100.1)
        self.assertEqual(children, {})

    @unittest.skipIf(os.name == "nt", "Windows 无进程组信号；仅 POSIX 验证")
    def test_signal_tree_kills_process_group(self):
        mod = self._load_scheduler()
        p = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(60)"],
            start_new_session=True,
        )
        try:
            mod._signal_tree(p, mod._SIGKILL)
            rc = p.wait(timeout=10)
            self.assertIsNotNone(rc)
        finally:
            if p.poll() is None:
                p.kill()


if __name__ == "__main__":
    unittest.main()
