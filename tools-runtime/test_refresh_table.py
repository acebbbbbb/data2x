# -*- coding: utf-8 -*-
"""refresh_table.py 的全内存 stub 单测（0 网络 / 0 真实 SQL）。

覆盖审计报告 DB-01 / DB-02 / DB-05(window_mode 快照与补偿) / DB-06(wait_run 超时)：
  - /api/connections 裸数组与 {"items":[...]} 两种契约 → MySQL 源用反引号 SQL
  - 拿不到源端计数 → 0 次 DELETE/INSERT/ALTER REPLACE，非零退出
  - truncate_before=1 的过滤任务不进 repair_filtered、不发单表 run、不发 TRUNCATE
  - window_mode 的探针条件、计数条件、线上 DELETE 条件同一份快照（跨午夜不漂移）
  - wait_run 超时主动 stop 并让 main() 非零退出
  - 删写失败：不重试 DELETE、对 INSERT 做一次补偿，仍失败则告警并返回非零

运行：python -m unittest discover -s tools-runtime -p "test_*.py" -v
"""
import contextlib
import datetime as _dt
import importlib.util
import io
import json
import os
import sys
import time
import unittest
import urllib.error
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

os.environ.setdefault("DATA2X_DORIS_DSN", "mysql://mock_user:mock_pass@127.0.0.1:9030/mock_db")

_spec = importlib.util.spec_from_file_location(
    "refresh_table_under_test", os.path.join(HERE, "refresh_table.py")
)
m = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(m)


def mysql_job(job_id=201, table_id=501, **overrides):
    job = {
        "id": job_id,
        "name": "SRM同步",
        "source_conn_id": 7,
        "target_conn_id": 9,
        "target_db": "SRMDATA",
        "truncate_before": False,
        "tables": [{
            "id": table_id,
            "source_schema": "SRM",
            "source_table": "ZT_ORDER",
            "target_table": "SRM_ORDER",
            "where_condition": None,
            "load_mode": "full",
            "delete_before": False,
        }],
    }
    job.update(overrides)
    return job


def filtered_job(job_id=203, table_id=503, **overrides):
    job = {
        "id": job_id,
        "name": "过滤但开了truncate_before",
        "source_conn_id": 7,
        "target_conn_id": 9,
        "target_db": "SAPDATA",
        "truncate_before": True,
        "tables": [{
            "id": table_id,
            "source_schema": "SAP",
            "source_table": "ACDOCA",
            "target_table": "ACDOCA_T",
            "where_condition": "BUDAT >= '20260101'",
            "load_mode": "full",
            "delete_before": False,
        }],
    }
    job.update(overrides)
    return job


class Harness(object):
    """替换 api / sql / _d2x_auth.urlopen，驱动真实的 main() / wait_run / repair_filtered。"""

    def __init__(self, job, connections=(200, [{"id": 7, "kind": "mysql", "name": "MockMySQL"}]),
                 source_count=1000, source_count_fn=None, probe_count=1000, target_count=1000,
                 run_status="SUCCEEDED", run_always_running=False, sql_fail=None,
                 created_job_id=9002, run_id=9001, run_conflicts=None, existing_run_states=None,
                 reject_double_quotes=True):
        self.job = job
        self.connections = connections
        self.source_count = source_count
        self.source_count_fn = source_count_fn
        self.probe_count = probe_count
        self.target_count = target_count
        self.run_status = run_status
        self.run_always_running = run_always_running
        self.sql_fail = sql_fail or (lambda stmt: False)
        self.created_job_id = created_job_id
        self.run_id = run_id
        self.run_conflicts = list(run_conflicts or [])
        self.existing_run_states = list(existing_run_states or [])
        self.existing_run_polls = []
        self.reject_double_quotes = reject_double_quotes
        self.events = {"doris_sql": [], "probe_sql": [], "api_calls": [], "created_jobs": [],
                       "stdout": "", "stderr": ""}
        self.stop_calls = []

    def fake_api(self, path, method="GET", body=None):
        self.events["api_calls"].append((method, path, body))
        if path == "/api/connections":
            return self.connections
        if path.startswith("/api/jobs/") and path.endswith("/run") and method == "POST":
            if self.run_conflicts:
                return self.run_conflicts.pop(0)
            return 200, {"run_id": self.run_id}
        if path.startswith("/api/runs/") and path.endswith("/stop") and method == "POST":
            self.stop_calls.append(path)
            return 200, {"ok": True, "stopped_jobs": 1}
        if path.startswith("/api/runs/") and method == "GET":
            rid = int(path.rsplit("/", 1)[-1])
            if rid == self.run_id:
                if self.run_always_running:
                    return 200, {"run": {"id": self.run_id, "status": "RUNNING"}, "tables": []}
                return 200, {"run": {"id": self.run_id, "status": self.run_status}, "tables": []}
            # 旧 run 的状态序列：最后一个状态重复（模拟一直 RUNNING 直到超时）
            status = "SUCCEEDED"
            if self.existing_run_states:
                status = (self.existing_run_states.pop(0)
                          if len(self.existing_run_states) > 1 else self.existing_run_states[0])
            self.existing_run_polls.append((rid, status))
            return 200, {"run": {"id": rid, "status": status}, "tables": []}
        if path == "/api/jobs" and method == "GET":
            return 200, []
        if path == "/api/jobs" and method == "POST":
            self.events["created_jobs"].append(body)
            return 200, {"id": self.created_job_id}
        if path.startswith("/api/jobs/") and path.endswith("/ddl"):
            return 200, []
        if path.startswith("/api/jobs/") and method == "DELETE":
            return 200, {}
        if path.startswith("/api/jobs/"):
            return 200, self.job
        return 200, {}

    def fake_sql(self, statement):
        self.events["doris_sql"].append(statement)
        low = statement.lower()
        if low.startswith("select count(*)"):
            if "__probe" in low:
                return True, ["[1] ok", str(self.probe_count)]
            if " where " in low:
                return True, ["[1] ok", str(self.probe_count)]
            return True, ["[1] ok", str(self.target_count)]
        if self.sql_fail(statement):
            return False, ["mock sql failure"]
        return True, ["[1] ok"]

    def fake_urlopen(self, url, timeout=None, **kw):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        sql_text = (q.get("sql") or [""])[0]
        self.events["probe_sql"].append(sql_text)
        if self.source_count_fn is not None:
            val = self.source_count_fn(sql_text, len(self.events["probe_sql"]))
        else:
            val = self.source_count
        if val is None:
            raise RuntimeError("mock source probe failed")
        if self.reject_double_quotes and '"' in sql_text and "`" not in sql_text:
            # 模拟 MySQL：双引号标识符报语法错误
            raise RuntimeError("Mock MySQL syntax error: double-quoted identifier rejected")
        return io.BytesIO(json.dumps({"rows": [[val]]}).encode("utf-8"))

    def run(self, argv):
        old_argv = sys.argv
        old_api, old_sql, old_urlopen = m.api, m.sql, m._d2x_auth.urlopen
        old_kind = m.SRC_KIND
        out_buf, err_buf = io.StringIO(), io.StringIO()
        m.SRC_KIND = "hana"
        try:
            m.api = self.fake_api
            m.sql = self.fake_sql
            m._d2x_auth.urlopen = self.fake_urlopen
            sys.argv = argv
            with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                rc = m.main()
        finally:
            sys.argv = old_argv
            m.api, m.sql, m._d2x_auth.urlopen = old_api, old_sql, old_urlopen
            self.events["SRC_KIND_after"] = m.SRC_KIND
            m.SRC_KIND = old_kind
        self.events["stdout"] = out_buf.getvalue()
        self.events["stderr"] = err_buf.getvalue()
        return rc

    # 便于断言：破坏性 Doris SQL（换表/删写/清空）
    def destructive_sql(self):
        return [
            s for s in self.events["doris_sql"]
            if any(k in s.upper() for k in ("ALTER TABLE", "DELETE FROM", "INSERT INTO", "TRUNCATE"))
        ]

    def run_posts(self):
        return [(path, body) for (method, path, body) in self.events["api_calls"]
                if method == "POST" and path.endswith("/run")]


class TempEnv(object):
    def __init__(self, **env):
        self.env = env
        self.old = {}

    def __enter__(self):
        for k, v in self.env.items():
            self.old[k] = os.environ.get(k)
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = str(v)

    def __exit__(self, *exc):
        for k, v in self.old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


class RefreshTableTests(unittest.TestCase):
    def setUp(self):
        self.env = TempEnv(
            DATA2X_DORIS_DSN="mysql://mock_user:mock_pass@127.0.0.1:9030/mock_db",
            DATA2X_WAIT_RUN_POLL_SECONDS="0.01",
            DATA2X_WAIT_RUN_TIMEOUT_SECONDS="5",
            DATA2X_QUEUE_WAIT_SECS="5",
            DATA2X_QUEUE_POLL_SECS="0.02",
        )
        self.env.__enter__()

    def tearDown(self):
        self.env.__exit__(None, None, None)

    # ---- DB-01: 连接列表解包 -------------------------------------------------
    def _assert_mysql_swap(self, connections):
        h = Harness(mysql_job(), connections=connections)
        rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--swap-only", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        self.assertEqual(h.events["SRC_KIND_after"], "mysql")
        self.assertTrue(h.events["probe_sql"], "必须查询源端计数")
        for q in h.events["probe_sql"]:
            self.assertIn("`SRM`.`ZT_ORDER`", q, q)
            self.assertNotIn('"', q)
        self.assertTrue(any("ALTER TABLE" in s for s in h.events["doris_sql"]))
        return h

    def test_mysql_kind_with_list_contract_uses_backtick_probe(self):
        self._assert_mysql_swap((200, [{"id": 7, "kind": "mysql", "name": "MockMySQL"}]))

    def test_mysql_kind_with_items_contract_uses_backtick_probe(self):
        self._assert_mysql_swap((200, {"items": [{"id": 7, "kind": "mysql", "name": "MockMySQL"}]}))

    def test_unknown_connection_kind_fails_closed_before_any_sql(self):
        for conns in (
            (200, [{"id": 8, "kind": "hana"}]),               # 源连接不在列表
            (200, {"items": [{"id": 7}]}),                     # 缺 kind
            (200, {"items": [{"kind": "mysql"}]}),             # 缺 id
            (200, "not-a-list"),                               # 结构无法识别
            (500, {"error": "boom"}),                          # HTTP 失败
        ):
            with self.subTest(conns=conns):
                h = Harness(mysql_job(), connections=conns)
                rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--swap-only", "--replace"])
                self.assertNotEqual(rc, 0)
                self.assertEqual(h.events["probe_sql"], [])
                self.assertEqual(h.destructive_sql(), [])
                self.assertEqual(h.events["doris_sql"], [])

    # ---- DB-01: 源端计数 None 时 fail-closed ----------------------------------
    def test_source_count_none_blocks_window_delete_and_insert(self):
        job = filtered_job(
            truncate_before=False,
            tables=[{
                "id": 502, "source_schema": "SRM", "source_table": "ZT_FILTER",
                "target_table": "SRM_FILTER", "where_condition": "BUDAT >= '20260101'",
                "load_mode": "full", "delete_before": False,
            }],
        )
        h = Harness(job, source_count=None)
        rc = h.run(["refresh_table.py", "SRM_FILTER", "--job", "203", "--swap-only", "--replace"])
        self.assertNotEqual(rc, 0)
        self.assertEqual(h.destructive_sql(), [])
        self.assertEqual(h.events["doris_sql"], [], "拿不到开跑前计数时连探针清理都不应发")

    def test_source_count_none_blocks_swap_alter(self):
        h = Harness(mysql_job(), source_count=None)
        rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--swap-only", "--replace"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(any("ALTER TABLE" in s for s in h.events["doris_sql"]))
        self.assertEqual(h.destructive_sql(), [])

    def test_source_count_none_during_probe_run_blocks_alter(self):
        # 开跑前计数成功（第 1 次），校验/复查计数返回 None（第 2 次）
        job = mysql_job()
        h = Harness(job, source_count_fn=lambda sql, n: 1000 if n == 1 else None)
        rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--replace"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(any("ALTER TABLE" in s for s in h.events["doris_sql"]))
        self.assertEqual(h.destructive_sql(), [])
        self.assertEqual(len(h.events["probe_sql"]), 2, "开跑前 + 校验两次源端计数")

    def test_mysql_source_count_none_with_mock_double_quote_reject_still_fails_closed(self):
        # 模拟报告场景 A：MySQL 源探针报错 → 绝不能无校验 REPLACE
        h = Harness(mysql_job(), source_count=None)
        rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--swap-only", "--replace"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(any("ALTER TABLE" in s for s in h.events["doris_sql"]))

    # ---- DB-02: truncate_before 的过滤任务 ------------------------------------
    def test_filtered_truncate_before_never_routes_to_repair_filtered(self):
        h = Harness(filtered_job())
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203"])
        self.assertIn(rc, (0, 2, 3), h.events["stdout"] + h.events["stderr"])
        # 不允许向后端发 {"tables":[503]} 的单表 run
        for path, body in h.run_posts():
            self.assertFalse(isinstance(body, dict) and body.get("tables") == [503], (path, body))
        # 不允许 TRUNCATE
        self.assertFalse(any("TRUNCATE" in s.upper() for s in h.events["doris_sql"]))
        # 走的是 window_mode：创建了诊断探针任务（target=ACDOCA_T__probe）
        self.assertTrue(h.events["created_jobs"], "应进入 window_mode 创建探针任务")
        body = h.events["created_jobs"][0]
        self.assertEqual(body["tables"][0]["target_table"], "ACDOCA_T__probe")
        self.assertFalse(any("repair_filtered" in s for s in h.events["stdout"]))
        self.assertNotIn("按原任务口径原位重灌", h.events["stdout"])

    def test_filtered_truncate_before_with_replace_uses_window_delete_insert(self):
        h = Harness(filtered_job(), source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        dels = [s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]
        ins = [s for s in h.events["doris_sql"] if s.startswith("INSERT INTO")]
        self.assertEqual(len(dels), 1)
        self.assertEqual(len(ins), 1)
        self.assertIn("BUDAT >= '20260101'", dels[0])
        self.assertFalse(any("TRUNCATE" in s.upper() for s in h.events["doris_sql"]))
        self.assertFalse(any("ALTER TABLE" in s.upper() for s in h.events["doris_sql"]))
        for path, body in h.run_posts():
            self.assertNotEqual(body.get("tables") if isinstance(body, dict) else None, [503])

    def test_repair_filtered_refuses_truncate_before_job_directly(self):
        job = filtered_job()
        h = Harness(job)
        old_argv = sys.argv
        old_api, old_sql = m.api, m.sql
        try:
            m.api = h.fake_api
            m.sql = h.fake_sql
            sys.argv = ["refresh_table.py", "ACDOCA_T", "--job", "203"]
            class A:
                job = 203
                swap_only = False
            with contextlib.redirect_stdout(io.StringIO()) as buf:
                rc = m.repair_filtered(A(), job, job["tables"][0], "ACDOCA_T")
        finally:
            sys.argv = old_argv
            m.api, m.sql = old_api, old_sql
        self.assertEqual(rc, 2)
        self.assertEqual(h.run_posts(), [], "repair_filtered 不得对 truncate_before 任务发单表 run")
        self.assertIn("拒绝自动补数", buf.getvalue())

    def test_repair_filtered_refuses_row_without_delete_before(self):
        job = filtered_job(truncate_before=False)
        h = Harness(job)
        old_argv = sys.argv
        old_api, old_sql = m.api, m.sql
        try:
            m.api = h.fake_api
            m.sql = h.fake_sql
            sys.argv = ["refresh_table.py", "ACDOCA_T", "--job", "203"]
            class A:
                job = 203
                swap_only = False
            with contextlib.redirect_stdout(io.StringIO()):
                rc = m.repair_filtered(A(), job, job["tables"][0], "ACDOCA_T")
        finally:
            sys.argv = old_argv
            m.api, m.sql = old_api, old_sql
        self.assertEqual(rc, 2)
        self.assertEqual(h.run_posts(), [])

    # ---- DB-05: window_mode 条件快照跨午夜不漂移 ------------------------------
    def test_window_mode_pins_single_where_snapshot_across_midnight(self):
        job = filtered_job(
            truncate_before=False,
            tables=[{
                "id": 504, "source_schema": "SAP", "source_table": "ACDOCA",
                "target_table": "ACDOCA_T",
                "where_condition": "BUDAT >= :yesterday",
                "load_mode": "full", "delete_before": False,
            }],
        )
        t1 = _dt.datetime(2026, 12, 31, 23, 59, 0)
        t2 = _dt.datetime(2027, 1, 1, 0, 1, 0)
        calls = {"n": 0}

        class FakeDatetime(_dt.datetime):
            @classmethod
            def now(cls, tz=None):
                calls["n"] += 1
                return t1 if calls["n"] == 1 else t2

        h = Harness(job, source_count=1000, probe_count=1000)
        old_dt = m.datetime
        m.datetime = FakeDatetime
        try:
            rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        finally:
            m.datetime = old_dt
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        self.assertEqual(calls["n"], 1, "窗口条件只允许在 t1 固化一次，不得在 t2 重算")
        body_where = h.events["created_jobs"][0]["tables"][0]["where_condition"]
        self.assertEqual(body_where, "(BUDAT >= '20261230')")
        for q in h.events["probe_sql"]:
            self.assertIn("BUDAT >= '20261230'", q)
            self.assertNotIn("20261231", q)
        dels = [s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]
        self.assertEqual(len(dels), 1)
        self.assertIn("BUDAT >= '20261230'", dels[0])
        self.assertNotIn("20261231", dels[0])
        # 诊断任务在 window_mode 下被强制 full，避免服务端重算切片
        t = h.events["created_jobs"][0]["tables"][0]
        self.assertEqual(t["load_mode"], "full")
        self.assertIsNone(t["slice_column"])

    def test_window_mode_slice_predicate_pinned_for_date_column(self):
        job = filtered_job(
            truncate_before=False,
            tables=[{
                "id": 505, "source_schema": "SAP", "source_table": "ACDOCA",
                "target_table": "ACDOCA_T",
                "where_condition": "MANDT = '800'",
                "load_mode": "slice", "slice_column": "BUDAT", "slice_days": 2,
                "columns": [{"src": "BUDAT", "dst": "BUDAT", "data_type": "DATE"}],
                "delete_before": False,
            }],
        )
        t1 = _dt.datetime(2026, 12, 31, 23, 59, 0)
        t2 = _dt.datetime(2027, 1, 1, 0, 1, 0)
        calls = {"n": 0}

        class FakeDatetime(_dt.datetime):
            @classmethod
            def now(cls, tz=None):
                calls["n"] += 1
                return t1 if calls["n"] == 1 else t2

        h = Harness(job, source_count=1000, probe_count=1000)
        old_dt = m.datetime
        m.datetime = FakeDatetime
        try:
            rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        finally:
            m.datetime = old_dt
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        expected = "(MANDT = '800') AND `BUDAT` >= '2026-12-29'"
        body_where = h.events["created_jobs"][0]["tables"][0]["where_condition"]
        self.assertEqual(body_where, expected)
        dels = [s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]
        self.assertEqual(dels, ["DELETE FROM `SAPDATA`.`ACDOCA_T` WHERE " + expected])

    def test_window_mode_untranslatable_where_refuses_before_delete(self):
        conns = (200, [{"id": 7, "kind": "mysql"}, {"id": 8, "kind": "hana"}])
        job = filtered_job(
            truncate_before=False,
            source_conn_id=8,
            tables=[{
                "id": 506, "source_schema": "SAP", "source_table": "ACDOCA",
                "target_table": "ACDOCA_T", "where_condition": "A || -1",
                "load_mode": "full", "delete_before": False,
            }],
        )
        h = Harness(job, connections=conns, source_count=1000, probe_count=1000,
                    reject_double_quotes=False)
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(any(s.startswith("DELETE FROM") for s in h.events["doris_sql"]))
        self.assertFalse(any(s.startswith("INSERT INTO") for s in h.events["doris_sql"]))

    def test_window_mode_insert_failure_does_single_compensation_then_alerts(self):
        job = filtered_job(truncate_before=False)
        h = Harness(
            job, source_count=1000, probe_count=1000,
            sql_fail=lambda stmt: stmt.startswith("INSERT INTO"),
        )
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        self.assertEqual(rc, 4)
        dels = [s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]
        ins = [s for s in h.events["doris_sql"] if s.startswith("INSERT INTO")]
        self.assertEqual(len(dels), 1, "失败后不得重试破坏性的 DELETE")
        self.assertEqual(len(ins), 2, "INSERT 失败只做一次非破坏性补偿重灌")
        self.assertIn("告警", h.events["stderr"])
        self.assertIn("同窗口重灌", h.events["stderr"])

    def test_window_mode_delete_failure_stops_before_insert(self):
        job = filtered_job(truncate_before=False)
        h = Harness(
            job, source_count=1000, probe_count=1000,
            sql_fail=lambda stmt: stmt.startswith("DELETE FROM"),
        )
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        self.assertEqual(rc, 4)
        self.assertFalse(any(s.startswith("INSERT INTO") for s in h.events["doris_sql"]))

    # ---- DB-06: wait_run 超时 ------------------------------------------------
    def test_wait_run_timeout_stops_run_and_returns_none(self):
        h = Harness(mysql_job(), run_always_running=True)
        old_api, old_urlopen = m.api, m._d2x_auth.urlopen
        try:
            m.api = h.fake_api
            m._d2x_auth.urlopen = h.fake_urlopen
            import contextlib as _c
            buf = io.StringIO()
            with TempEnv(DATA2X_WAIT_RUN_TIMEOUT_SECONDS="0.3", DATA2X_WAIT_RUN_POLL_SECONDS="0.05"), \
                    _c.redirect_stdout(buf):
                t0 = time.time()
                d = m.wait_run(9001)
                elapsed = time.time() - t0
        finally:
            m.api, m._d2x_auth.urlopen = old_api, old_urlopen
        self.assertIsNone(d)
        self.assertLess(elapsed, 3.0, "超时后必须按时退出，不能无限 while True")
        self.assertEqual(h.stop_calls, ["/api/runs/9001/stop"])
        self.assertIn("超时", buf.getvalue())

    def test_main_exits_nonzero_when_run_never_finishes(self):
        h = Harness(mysql_job(), run_always_running=True)
        with TempEnv(DATA2X_WAIT_RUN_TIMEOUT_SECONDS="0.3", DATA2X_WAIT_RUN_POLL_SECONDS="0.05"):
            t0 = time.time()
            rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--replace"])
            elapsed = time.time() - t0
        self.assertNotEqual(rc, 0)
        self.assertLess(elapsed, 5.0)
        self.assertEqual(h.stop_calls, ["/api/runs/9001/stop"])
        self.assertFalse(any("ALTER TABLE" in s for s in h.events["doris_sql"]))

    # ---- 正常路径不回退 ------------------------------------------------------
    def test_non_filtered_swap_happy_path_still_replaces(self):
        h = Harness(mysql_job(), source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--swap-only", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        self.assertTrue(any("ALTER TABLE `SRMDATA`.`SRM_ORDER` REPLACE WITH TABLE `SRMDATA`.`SRM_ORDER__probe`" == s
                            for s in h.events["doris_sql"]), h.events["doris_sql"])
        self.assertEqual(h.events["SRC_KIND_after"], "mysql")

    def test_non_filtered_run_without_replace_leaves_online_untouched(self):
        h = Harness(mysql_job(), source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        self.assertFalse(any("ALTER TABLE" in s for s in h.events["doris_sql"]))
        self.assertFalse(h.destructive_sql())

    # ---- 队列冲突：409 job_active（结构化）与旧 400 中文文案 -------------------
    def _trigger(self, h, job_id=203, body=None, wait="5", poll="0.02"):
        old_api = m.api
        m.api = h.fake_api
        try:
            with TempEnv(DATA2X_QUEUE_WAIT_SECS=wait, DATA2X_QUEUE_POLL_SECS=poll), \
                    contextlib.redirect_stdout(io.StringIO()) as buf:
                res = m.trigger_run(job_id, body if body is not None else {"priority": 100})
        finally:
            m.api = old_api
        return res, buf.getvalue()

    def _run_posts(self, h):
        return [(p, b) for (meth, p, b) in h.events["api_calls"]
                if meth == "POST" and p.endswith("/run")]

    def test_trigger_run_409_job_active_waits_existing_run_then_retries(self):
        conflict = (409, {
            "error": "任务已有未结束的运行（run #123 RUNNING），本次跳过",
            "code": "job_active",
            "existing_run_id": 123,
        })
        h = Harness(mysql_job(), run_conflicts=[conflict],
                    existing_run_states=["RUNNING", "PENDING", "SUCCEEDED"])
        t0 = time.time()
        (run_id, err), out = self._trigger(h)
        elapsed = time.time() - t0
        self.assertEqual((run_id, err), (9001, ""))
        self.assertLess(elapsed, 3.0)
        posts = self._run_posts(h)
        self.assertEqual(len(posts), 2, "旧 run 终态后应重新提交本次触发")
        self.assertEqual(posts[0][1], {"priority": 100})
        self.assertEqual(posts[1][1], {"priority": 100}, "不得抬高旧 run 优先级或改写 tables")
        self.assertEqual([(rid, st) for (rid, st) in h.existing_run_polls],
                         [(123, "RUNNING"), (123, "PENDING"), (123, "SUCCEEDED")])
        self.assertIn("等待其结束再重试", out)

    def test_trigger_run_409_with_400_status_and_code_job_active_waits_existing_run(self):
        conflict = (400, {
            "error": "任务已有未结束的运行（run #123 RUNNING），本次跳过",
            "code": "job_active",
            "existing_run_id": 123,
        })
        h = Harness(mysql_job(), run_conflicts=[conflict],
                    existing_run_states=["RUNNING", "SUCCEEDED"])
        (run_id, err), out = self._trigger(h)
        self.assertEqual((run_id, err), (9001, ""))
        self.assertEqual([(rid, st) for (rid, st) in h.existing_run_polls],
                         [(123, "RUNNING"), (123, "SUCCEEDED")])
        self.assertEqual(len(self._run_posts(h)), 2)

    def test_trigger_run_409_timeout_returns_failure(self):
        conflict = (409, {
            "error": "任务已有未结束的运行（run #123 RUNNING），本次跳过",
            "code": "job_active",
            "existing_run_id": 123,
        })
        h = Harness(mysql_job(), run_conflicts=[conflict], existing_run_states=["RUNNING"])
        t0 = time.time()
        (run_id, err), out = self._trigger(h, wait="0.25", poll="0.05")
        elapsed = time.time() - t0
        self.assertIsNone(run_id)
        self.assertIn("触发失败 409", err)
        self.assertIn("job_active", err)
        self.assertLess(elapsed, 2.0, "轮询间隔必须用 min(poll, 剩余时间)，超时后不能睡满")
        self.assertGreaterEqual(len(h.existing_run_polls), 1)
        self.assertEqual(len(self._run_posts(h)), 1, "截止后不得再发新的 POST")
        self.assertIn("job_active", err)

    def test_trigger_run_409_without_existing_run_id_sleeps_then_retries(self):
        conflict = (409, {"error": "任务已有未结束的运行，本次跳过", "code": "job_active"})
        h = Harness(mysql_job(), run_conflicts=[conflict])
        t0 = time.time()
        (run_id, err), out = self._trigger(h, wait="2", poll="0.05")
        elapsed = time.time() - t0
        self.assertEqual((run_id, err), (9001, ""))
        self.assertGreaterEqual(elapsed, 0.04)
        self.assertEqual(h.existing_run_polls, [], "无 existing_run_id 时不轮询旧 run")
        self.assertEqual(len(self._run_posts(h)), 2)
        self.assertIn("正在运行/排队中", out)

    def test_trigger_run_409_without_existing_run_id_timeout_returns_failure(self):
        conflict = (409, {"error": "任务已有未结束的运行，本次跳过", "code": "job_active"})
        h = Harness(mysql_job(), run_conflicts=[conflict] * 10)
        t0 = time.time()
        (run_id, err), out = self._trigger(h, wait="0.15", poll="0.05")
        elapsed = time.time() - t0
        self.assertIsNone(run_id)
        self.assertIn("触发失败 409", err)
        self.assertLess(elapsed, 1.5)
        self.assertGreaterEqual(len(self._run_posts(h)), 1)

    def test_trigger_run_legacy_400_chinese_text_still_waits(self):
        h = Harness(mysql_job(), run_conflicts=[(400, "任务 203 正在运行中，请稍后重试")])
        (run_id, err), out = self._trigger(h, wait="2", poll="0.02")
        self.assertEqual((run_id, err), (9001, ""))
        self.assertEqual(len(self._run_posts(h)), 2)
        self.assertIn("正在运行/排队中", out)

    def test_trigger_run_non_conflict_400_fails_immediately(self):
        h = Harness(mysql_job(), run_conflicts=[(400, {"error": "参数非法", "code": "invalid"})])
        (run_id, err), out = self._trigger(h, wait="2", poll="0.02")
        self.assertIsNone(run_id)
        self.assertIn("触发失败 400", err)
        self.assertEqual(len(self._run_posts(h)), 1, "非冲突错误不得重试")

    def test_trigger_run_existing_run_read_failure_fails_bounded(self):
        conflict = (409, {"error": "任务已有未结束的运行", "code": "job_active", "existing_run_id": 123})
        h = Harness(mysql_job(), run_conflicts=[conflict])
        # 模拟 GET /api/runs/123 返回 404：不等待到 deadline 才失败，立即返回原错误
        old_fake = h.fake_api

        def fake_api(path, method="GET", body=None):
            if path == "/api/runs/123" and method == "GET":
                h.events["api_calls"].append((method, path, body))
                return 404, {"error": "not found"}
            return old_fake(path, method, body)

        h.fake_api = fake_api
        t0 = time.time()
        (run_id, err), out = self._trigger(h, wait="5", poll="0.02")
        self.assertIsNone(run_id)
        self.assertIn("触发失败 409", err)
        self.assertLess(time.time() - t0, 1.0)

    def test_main_retries_after_409_job_active_existing_run(self):
        conflict = (409, {
            "error": "任务已有未结束的运行（run #123 RUNNING），本次跳过",
            "code": "job_active",
            "existing_run_id": 123,
        })
        h = Harness(mysql_job(), run_conflicts=[conflict],
                    existing_run_states=["RUNNING", "SUCCEEDED"],
                    source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "SRM_ORDER", "--job", "201", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        self.assertEqual(h.events["SRC_KIND_after"], "mysql")
        self.assertTrue(any("ALTER TABLE" in s for s in h.events["doris_sql"]))
        self.assertEqual([(rid, st) for (rid, st) in h.existing_run_polls],
                         [(123, "RUNNING"), (123, "SUCCEEDED")])
        self.assertEqual(len(self._run_posts(h)), 2, "诊断任务被触发两次：冲突一次 + 重试成功一次")

    # ---- CR-001: api() HTTPError JSON 错误体解析（真实 409 路径）----------------
    def test_api_http_error_json_body_returns_dict(self):
        conflict_body = {
            "error": "任务已有未结束的运行（run #123 RUNNING），本次跳过",
            "code": "job_active",
            "existing_run_id": 123,
        }
        old = m._d2x_auth.urlopen

        def raise_http(req, timeout=None, **kw):
            raise urllib.error.HTTPError(
                req.full_url, 409, "Conflict", {},
                io.BytesIO(json.dumps(conflict_body, ensure_ascii=False).encode("utf-8")),
            )

        m._d2x_auth.urlopen = raise_http
        try:
            st, out = m.api("/api/jobs/203/run", "POST", {"priority": 100})
        finally:
            m._d2x_auth.urlopen = old
        self.assertEqual(st, 409)
        self.assertIsInstance(out, dict)
        self.assertEqual(out.get("code"), "job_active")
        self.assertEqual(out.get("existing_run_id"), 123)

    def test_api_http_error_non_json_body_stays_string(self):
        old = m._d2x_auth.urlopen

        def raise_http(req, timeout=None, **kw):
            raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, io.BytesIO(b"bad gateway"))

        m._d2x_auth.urlopen = raise_http
        try:
            st, out = m.api("/api/jobs/203/run", "POST", {})
        finally:
            m._d2x_auth.urlopen = old
        self.assertEqual(st, 502)
        self.assertEqual(out, "bad gateway")

    def test_trigger_run_real_http_error_409_json_waits_existing_run(self):
        body = {
            "error": "任务已有未结束的运行（run #123 RUNNING），本次跳过",
            "code": "job_active",
            "existing_run_id": 123,
        }
        state = {"posts": 0, "states": ["RUNNING", "SUCCEEDED"], "polls": []}

        class FakeResp(io.BytesIO):
            def __init__(self, payload, status=200):
                super().__init__(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
                self.status = status

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        def fake_urlopen(req, timeout=None, **kw):
            url = req.full_url
            if url.endswith("/api/jobs/203/run") and req.get_method() == "POST":
                state["posts"] += 1
                if state["posts"] == 1:
                    raise urllib.error.HTTPError(
                        url, 409, "Conflict", {},
                        io.BytesIO(json.dumps(body, ensure_ascii=False).encode("utf-8")),
                    )
                return FakeResp({"ok": True, "run_id": 9001})
            if "/api/runs/123" in url:
                st = (state["states"].pop(0) if len(state["states"]) > 1 else state["states"][0])
                state["polls"].append(st)
                return FakeResp({"run": {"id": 123, "status": st}, "tables": []})
            raise AssertionError("unexpected url: " + url)

        old = m._d2x_auth.urlopen
        m._d2x_auth.urlopen = fake_urlopen
        try:
            with TempEnv(DATA2X_QUEUE_WAIT_SECS="3", DATA2X_QUEUE_POLL_SECS="0.02"), \
                    contextlib.redirect_stdout(io.StringIO()) as buf:
                run_id, err = m.trigger_run(203, {"priority": 100})
        finally:
            m._d2x_auth.urlopen = old
        self.assertEqual((run_id, err), (9001, ""))
        self.assertEqual(state["posts"], 2)
        self.assertEqual(state["polls"], ["RUNNING", "SUCCEEDED"])
        self.assertIn("等待其结束再重试", buf.getvalue())

    def test_trigger_run_json_string_409_waits_existing_run(self):
        """api() 若把 JSON 错误体当字符串返回（旧行为/外部注入），也要解析出 existing_run_id。"""
        conflict_body = {
            "error": "任务已有未结束的运行（run #123 RUNNING），本次跳过",
            "code": "job_active",
            "existing_run_id": 123,
        }
        h = Harness(mysql_job(), existing_run_states=["RUNNING", "SUCCEEDED"])
        sent = {"n": 0}
        orig_fake_api = h.fake_api

        def fake_api(path, method="GET", body=None):
            if path.endswith("/run") and method == "POST" and sent["n"] == 0:
                sent["n"] += 1
                h.events["api_calls"].append((method, path, body))
                return 409, json.dumps(conflict_body, ensure_ascii=False)  # 字符串，不是 dict
            return orig_fake_api(path, method, body)

        h.fake_api = fake_api
        (run_id, err), out = self._trigger(h)
        self.assertEqual((run_id, err), (9001, ""))
        self.assertEqual(len(self._run_posts(h)), 2)
        self.assertEqual([s for _, s in h.existing_run_polls], ["RUNNING", "SUCCEEDED"])

    # ---- CR-009: delete_before + job.truncate_before 的过滤任务走 window_mode ----
    def test_filtered_delete_before_with_truncate_before_routes_window_mode(self):
        job = filtered_job()
        job["tables"][0]["delete_before"] = True
        h = Harness(job, source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        for path, body in h.run_posts():
            self.assertFalse(isinstance(body, dict) and body.get("tables") == [503],
                             "不得走 repair_filtered 单表重灌: %r" % ((path, body),))
        self.assertFalse(any("TRUNCATE" in s.upper() or "ALTER TABLE" in s.upper()
                             for s in h.events["doris_sql"]), h.events["doris_sql"])
        self.assertEqual(len([s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]), 1)
        self.assertEqual(len([s for s in h.events["doris_sql"] if s.startswith("INSERT INTO")]), 1)
        self.assertTrue(h.events["created_jobs"], "应进入 window_mode 创建探针任务")
        self.assertEqual(h.events["created_jobs"][0]["tables"][0]["target_table"], "ACDOCA_T__probe")
        self.assertNotIn("按原任务口径原位重灌", h.events["stdout"])

    def test_filtered_delete_before_without_truncate_before_still_repairs(self):
        job = filtered_job(truncate_before=False)
        job["tables"][0]["delete_before"] = True
        h = Harness(job, source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        self.assertTrue(any(isinstance(b, dict) and b.get("tables") == [503]
                            for _, b in h.run_posts()), h.run_posts())

    # ---- CR-007: window_mode 按源类型分流 to_doris ---------------------------
    def test_window_mode_mysql_source_or_keeps_logical_or(self):
        job = filtered_job(
            truncate_before=False,
            tables=[{
                "id": 507, "source_schema": "SRM", "source_table": "ZT_FILTER",
                "target_table": "SRM_FILTER", "where_condition": "A || B",
                "load_mode": "full", "delete_before": False,
            }],
        )
        h = Harness(job, source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "SRM_FILTER", "--job", "203", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        dels = [s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]
        self.assertEqual(len(dels), 1)
        self.assertIn("A || B", dels[0])
        self.assertNotIn("CONCAT", dels[0], "MySQL 源的 || 是逻辑 OR，绝不能改写成 CONCAT")
        self.assertEqual(h.events["created_jobs"][0]["tables"][0]["where_condition"], "(A || B)")

    def test_window_mode_mysql_source_double_quoted_literal_untouched(self):
        job = filtered_job(
            truncate_before=False,
            tables=[{
                "id": 508, "source_schema": "SRM", "source_table": "ZT_FILTER",
                "target_table": "SRM_FILTER", "where_condition": 'X = "abc"',
                "load_mode": "full", "delete_before": False,
            }],
        )
        h = Harness(job, source_count=1000, probe_count=1000)
        rc = h.run(["refresh_table.py", "SRM_FILTER", "--job", "203", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        dels = [s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]
        self.assertEqual(len(dels), 1)
        self.assertIn('X = "abc"', dels[0])
        self.assertNotIn("`abc`", dels[0], "MySQL 源双引号字符串不能改成反引号标识符")

    def test_window_mode_hana_source_or_translated_to_concat(self):
        conns = (200, [{"id": 7, "kind": "mysql"}, {"id": 8, "kind": "hana"}])
        job = filtered_job(
            truncate_before=False,
            source_conn_id=8,
            tables=[{
                "id": 509, "source_schema": "SAP", "source_table": "ACDOCA",
                "target_table": "ACDOCA_T", "where_condition": "A || B",
                "load_mode": "full", "delete_before": False,
            }],
        )
        h = Harness(job, connections=conns, source_count=1000, probe_count=1000,
                    reject_double_quotes=False)
        rc = h.run(["refresh_table.py", "ACDOCA_T", "--job", "203", "--replace"])
        self.assertEqual(rc, 0, h.events["stdout"] + h.events["stderr"])
        self.assertEqual(h.events["SRC_KIND_after"], "hana")
        dels = [s for s in h.events["doris_sql"] if s.startswith("DELETE FROM")]
        self.assertEqual(len(dels), 1)
        self.assertIn("CONCAT(A,B)", dels[0])
        self.assertTrue(any('"SAP"."ACDOCA"' in q for q in h.events["probe_sql"]),
                        h.events["probe_sql"])


if __name__ == "__main__":
    unittest.main()
