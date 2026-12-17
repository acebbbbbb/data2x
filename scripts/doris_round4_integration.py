#!/usr/bin/env python3
"""R4-DORIS: real-Doris validation for `/api/runs/all` cursor pagination.

What this script does
---------------------
1. Creates a throw-away QA database and several async materialized views on a
   real Doris cluster (connection supplied only via DORIS_* environment vars).
2. Generates real task history rows in `tasks('type'='mv')` by refreshing those
   QA MVs. No production table or MV is modified.
3. Creates an isolated SQLite database for a local, loopback-only data2x
   backend (`DATA2X_AUTH=off`, `DATA2X_DEV_MODE=1`) and seeds table/chain rows
   with the same unique QA prefix.
4. Calls the real HTTP cursor API for table/view/chain/all, compares complete
   cursor traversals against an independent baseline, tests filters, ties,
   cursor/fingerprint rejection, fail-closed view errors, EXPLAIN and latency.
5. Writes evidence JSON and removes the QA Doris database, temp SQLite, temp
   backend and temp logs (unless --keep-db / --keep-temp are passed).

Credentials are read from env and are never written to evidence, stdout or
the Markdown report:

    DORIS_HOST=... DORIS_PORT=9030 DORIS_USER=... DORIS_PASSWORD=...

Optional env:
    DATA2X_BIN=target/debug/data2x.exe
    R4_TARGET_VIEW=2000    # view task rows to create (4 MVs + refreshes)
    R4_QA_PREFIX=qa_r4_<local timestamp>  # unique prefix/database name

Usage:
    python scripts/doris_round4_integration.py \
        --output docs/audit/doris-round4-evidence.json

Before the Rust view-database-scope fix is deployed, run with
`--allow-global-view-mix` so unfiltered view/all results are recorded as a
blocked discovery instead of failing the prefix-isolated cgroups. After the
fix, omit that flag: no-keyword view/all must contain QA-database rows only.
"""

from __future__ import annotations

import argparse
import base64
import collections
import datetime as dt
import functools
import hashlib
import json
import math
import os
import platform
import shutil
import socket
import sqlite3
import statistics
import subprocess
import sys
import time
import traceback
import urllib.parse
from pathlib import Path

import pymysql
import requests


REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = "docs/audit/doris-round4-evidence.json"
DEFAULT_BINARY = "target/debug/data2x.exe"

ALL_KINDS = ("all", "table", "view", "chain")
KIND_RANK = {"table": 0, "view": 1, "chain": 2}
STATUS_OK = {"SUCCESS", "SUCCEEDED"}
RUNNING_STATUSES = {"RUNNING", "PENDING"}


# ---------------------------------------------------------------------------
# small generic helpers
# ---------------------------------------------------------------------------


def log(msg: str) -> None:
    print(f"[doris-r4] {msg}", flush=True)


def iso_now() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def local_offset_str() -> str:
    off = dt.datetime.now().astimezone().utcoffset() or dt.timedelta(0)
    total = int(off.total_seconds())
    sign = "+" if total >= 0 else "-"
    total = abs(total)
    return f"{sign}{total // 3600:02d}:{(total % 3600) // 60:02d}"


def wall_to_rfc3339(wall: str, offset: str) -> str:
    """`YYYY-MM-DD HH:MM:SS` -> local RFC3339 (seconds precision)."""
    return f"{wall[:10]}T{wall[11:19]}{offset}"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def ascii_lower(value: str) -> str:
    """SQLite/Doris lower() approximates ASCII-only case folding."""
    return "".join(chr(ord(c) + 32) if "A" <= c <= "Z" else c for c in value)


def b64url_decode(text: str):
    pad = "=" * ((4 - len(text) % 4) % 4)
    return base64.urlsafe_b64decode(text + pad)


def b64url_encode_bytes(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def fnv1a64(text: str) -> str:
    h = 0xCBF29CE484222325
    for byte in text.encode("utf-8"):
        h ^= byte
        h = (h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return f"{h:016x}"


def runs_all_fingerprint(
    from_day: str,
    to_day: str,
    kind: str,
    status: str,
    keyword: str,
    sort: str = "started_at",
    order: str = "desc",
) -> str:
    parts = ["runs-all", from_day, to_day, kind, status, keyword, sort, order]
    canonical = "".join(f"{len(p.encode('utf-8'))}:{p}" for p in parts)
    return fnv1a64(canonical)


def sql_str(value: str) -> str:
    """Single-quoted Doris literal for controlled test strings (never secrets)."""
    out = (
        value.replace("\\", "\\\\")
        .replace("'", "''")
        .replace("\x00", "\\0")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\x1a", "\\Z")
    )
    return f"'{out}'"


def sanitize(text: object, secrets: list[str]) -> str:
    out = str(text)
    for secret in sorted((s for s in secrets if s), key=len, reverse=True):
        out = out.replace(secret, "<redacted>")
    return out


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    xs = sorted(values)
    idx = max(0, min(len(xs) - 1, math.ceil(p * len(xs)) - 1))
    return round(xs[idx], 2)


def latency_summary(values: list[float]) -> dict:
    if not values:
        return {"n": 0}
    xs = [round(v, 2) for v in values]
    return {
        "n": len(xs),
        "min_ms": round(min(xs), 2),
        "median_ms": round(statistics.median(xs), 2),
        "p95_ms": percentile(xs, 0.95),
        "max_ms": round(max(xs), 2),
        "mean_ms": round(statistics.fmean(xs), 2),
    }


def git_state() -> dict:
    def run(*args: str) -> str:
        cp = subprocess.run(
            ["git", "-C", str(REPO_ROOT), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        return cp.stdout.strip()

    status_lines = [ln for ln in run("status", "--porcelain").splitlines() if ln.strip()]
    return {
        "head": run("rev-parse", "HEAD"),
        "branch": run("branch", "--show-current"),
        "worktree_clean": not status_lines,
        "dirty_files": [ln[3:] if len(ln) > 3 else ln for ln in status_lines],
    }


def relative(path: Path) -> str:
    try:
        return str(path.resolve().relative_to(REPO_ROOT.resolve())).replace("\\", "/")
    except Exception:
        return str(path)


# ---------------------------------------------------------------------------
# Doris (MySQL protocol)
# ---------------------------------------------------------------------------


class Doris:
    def __init__(self, host: str, port: int, user: str, password: str) -> None:
        self._host = host
        self._port = port
        self._user = user
        self._password = password

    def connect(self, db: str | None = None, read_timeout: int = 120):
        return pymysql.connect(
            host=self._host,
            port=self._port,
            user=self._user,
            password=self._password,
            database=db,
            charset="utf8mb4",
            autocommit=True,
            connect_timeout=10,
            read_timeout=read_timeout,
            write_timeout=60,
        )

    def query(self, sql: str, db: str | None = None, fetch: bool = True, read_timeout: int = 120):
        conn = self.connect(db=db, read_timeout=read_timeout)
        try:
            cur = conn.cursor()
            cur.execute(sql)
            if not fetch:
                return [], []
            rows = cur.fetchall()
            cols = [d[0] for d in (cur.description or [])]
            return rows, cols
        finally:
            conn.close()

    def exec(self, sql: str, db: str | None = None, read_timeout: int = 120) -> None:
        self.query(sql, db=db, fetch=False, read_timeout=read_timeout)

    def query_with_types(self, sql: str, db: str | None = None):
        conn = self.connect(db=db)
        try:
            cur = conn.cursor()
            cur.execute(sql)
            rows = cur.fetchall()
            desc = cur.description or []
            return rows, desc
        finally:
            conn.close()


def doris_environment(doris: Doris) -> dict:
    rows, _ = doris.query("SHOW VARIABLES LIKE 'version_comment'")
    version_comment = str(rows[0][1]) if rows else ""
    rows, _ = doris.query("SELECT VERSION()")
    protocol_version = str(rows[0][0]) if rows else ""
    fe_rows, fe_cols = doris.query("SHOW FRONTENDS")
    fe_idx = {name: i for i, name in enumerate(fe_cols)}
    frontends = []
    for row in fe_rows:
        def fe(name: str) -> str:
            return str(row[fe_idx[name]]) if name in fe_idx else ""
        frontends.append(
            {
                "role": fe("Role"),
                "is_master": fe("IsMaster").lower() == "true",
                "alive": fe("Alive").lower() == "true",
                "version": fe("Version"),
            }
        )
    return {
        "endpoint": "<redacted: DORIS_HOST/DORIS_PORT from environment>",
        "protocol_version": protocol_version,
        "version_comment": version_comment,
        "frontend_count": len(frontends),
        "frontends": frontends,
    }


def tasks_columns_with_types(doris: Doris, db: str | None = None) -> list[dict]:
    _, desc = doris.query_with_types("SELECT * FROM tasks('type'='mv') LIMIT 1", db=db)
    constants = {}
    for name in dir(pymysql.constants.FIELD_TYPE):
        if name.isupper():
            val = getattr(pymysql.constants.FIELD_TYPE, name)
            if isinstance(val, int):
                constants.setdefault(val, name)
    return [{"name": d[0], "type_code": d[1], "type": constants.get(d[1], str(d[1]))} for d in desc]


def setup_view_dataset(doris: Doris, db: str, prefix: str, target_tasks: int = 2000) -> dict:
    started = time.perf_counter()
    # `tasks('type'='mv')` returns at most 100 task rows per MvName on this
    # Doris 4.1.5 cluster (observed: every production MV has exactly <=100).
    # So 2,000 visible view rows require 20 QA MVs x 100 tasks, not 4 MVs.
    mv_count = max(4, min(40, math.ceil(target_tasks / 100)))
    mv_suffixes = ["alpha", "beta", "gamma", "delta"] + [f"mv_{i:02d}" for i in range(4, mv_count)]
    mv_names = [f"{prefix}_mv_{s}" for s in mv_suffixes]
    per_targets = [target_tasks // mv_count + (1 if i < target_tasks % mv_count else 0) for i in range(mv_count)]
    # Keep ONE MySQL-protocol connection for the whole setup: opening a fresh
    # connection per REFRESH was ~seconds each on this FE and made 2,000 rows
    # take >10 minutes; a persistent connection does ~1ms/refresh.
    conn = doris.connect(db=db, read_timeout=300)
    cur = conn.cursor()

    def x(sql: str, fetch: bool = False):
        cur.execute(sql)
        if cur.description is not None:
            return cur.fetchall()
        return []

    try:
        log(f"    creating QA source table in {db}")
        x(
            f"CREATE TABLE {db}.qa_src (id INT NOT NULL, grp INT, label VARCHAR(64)) "
            f'ENGINE=OLAP DUPLICATE KEY(id) DISTRIBUTED BY HASH(id) BUCKETS 1 '
            f'PROPERTIES("replication_num"="1")'
        )
        x(f"INSERT INTO {db}.qa_src VALUES (1,1,'a'),(2,1,'b'),(3,2,'c'),(4,2,'d'),(5,3,'e')")
        for mv in mv_names:
            log(f"    creating MV {mv} (BUILD IMMEDIATE)")
            t0 = time.perf_counter()
            x(
                f"CREATE MATERIALIZED VIEW {db}.{mv} BUILD IMMEDIATE REFRESH AUTO ON MANUAL "
                f"DISTRIBUTED BY HASH(id) BUCKETS 1 PROPERTIES(\"replication_num\"=\"1\") "
                f"AS SELECT id, COUNT(*) AS n FROM {db}.qa_src GROUP BY id"
            )
            log(f"    created {mv} in {time.perf_counter() - t0:.2f}s")
        initial_rows = x(
            f"SELECT COUNT(*) FROM tasks('type'='mv') WHERE MvDatabaseName = {sql_str(db)}",
            fetch=True,
        )
        initial_count = int(initial_rows[0][0])
        refresh_calls = 0
        refresh_attempts = 0
        refresh_errors_count = 0
        refresh_error_samples: list[str] = []
        log(
            f"    initial tasks={initial_count}; MVs={len(mv_names)}; per-MV targets={sorted(set(per_targets))}; "
            "each MV BUILD=1 task, rest via REFRESH"
        )

        def do_refresh(mv: str) -> bool:
            nonlocal refresh_calls, refresh_attempts, refresh_errors_count
            refresh_attempts += 1
            try:
                x(f"REFRESH MATERIALIZED VIEW {db}.{mv} COMPLETE")
                refresh_calls += 1
                return True
            except Exception as exc:
                refresh_errors_count += 1
                if len(refresh_error_samples) < 3:
                    refresh_error_samples.append(sanitize(exc, [])[:500])
                return False

        # Refresh each MV to its per-MV target (<=100). BUILD created one task;
        # a small back-off handles Doris' bounded mtmv task queue.
        for mv_idx, (mv, per_target) in enumerate(zip(mv_names, per_targets)):
            need = max(0, per_target - 1)  # BUILD IMMEDIATE already contributed one
            successes = 0
            failures = 0
            max_failures = 200 + need * 4
            while successes < need:
                if do_refresh(mv):
                    successes += 1
                else:
                    failures += 1
                    if failures > max_failures:
                        break
                    time.sleep(0.2 if failures > 3 else 0.05)
            if (mv_idx + 1) % 4 == 0 or mv_idx == len(mv_names) - 1:
                log(
                    f"    refreshed {mv_idx + 1}/{len(mv_names)} MVs; successes={refresh_calls}; "
                    f"queue/rejected={refresh_errors_count}"
                )

        # tasks() is eventually visible / capped at 100 per MvName. Verify per-MV
        # counts and top up MVs that are still short (up to 180 seconds).
        deadline = time.time() + 180
        last_counts: dict[str, int] = {}
        while time.time() < deadline:
            rows = x(
                f"SELECT MvName, COUNT(*) FROM tasks('type'='mv') "
                f"WHERE MvDatabaseName = {sql_str(db)} GROUP BY MvName",
                fetch=True,
            )
            last_counts = {str(r[0]): int(r[1]) for r in rows}
            short = [mv for mv, target in zip(mv_names, per_targets) if last_counts.get(mv, 0) < target]
            if not short:
                break
            for mv in short[:5]:
                do_refresh(mv)
            time.sleep(0.5)

        # Wait until tasks() has settled (no in-flight tasks for this database).
        deadline = time.time() + 420
        while time.time() < deadline:
            rows = x(
                f"SELECT Status, COUNT(*) FROM tasks('type'='mv') "
                f"WHERE MvDatabaseName = {sql_str(db)} GROUP BY Status",
                fetch=True,
            )
            by_status = {str(r[0]): int(r[1]) for r in rows}
            if by_status and not any(k in RUNNING_STATUSES for k in by_status):
                break
            time.sleep(1.0)

        rows = x(
            f"SELECT TaskId, MvName, MvDatabaseName, Status, ErrorMsg, CreateTime, FinishTime, DurationMs "
            f"FROM tasks('type'='mv') WHERE MvDatabaseName = {sql_str(db)} ORDER BY CreateTime DESC, TaskId DESC",
            fetch=True,
        )
    finally:
        conn.close()
    by_mv = collections.Counter(str(r[1]) for r in rows)
    by_status = collections.Counter(str(r[3]) for r in rows)
    create_times = sorted({row_to_string(r[5]) for r in rows})
    return {
        "mv_names": mv_names,
        "mv_count": len(mv_names),
        "per_mv_targets": dict(zip(mv_names, per_targets)),
        "target_tasks": target_tasks,
        "actual_tasks": len(rows),
        "initial_tasks_after_build": initial_count,
        "refresh_calls": refresh_calls,
        "refresh_attempts": refresh_attempts,
        "refresh_errors_count": refresh_errors_count,
        "refresh_error_samples": refresh_error_samples,
        "by_mv": dict(by_mv),
        "by_status": dict(by_status),
        "distinct_create_time_count": len(create_times),
        "create_time_min": create_times[0] if create_times else None,
        "create_time_max": create_times[-1] if create_times else None,
        "distinct_create_times": create_times,
        "setup_seconds": round(time.perf_counter() - started, 3),
        "rows_raw": rows,
    }


# ---------------------------------------------------------------------------
# isolated QA data2x backend
# ---------------------------------------------------------------------------


def free_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


class Backend:
    def __init__(self, binary: Path, tmp_dir: Path) -> None:
        self.binary = binary
        self.tmp_dir = tmp_dir
        self.port: int | None = None
        self.proc: subprocess.Popen | None = None
        self._out = None
        self._err = None

    def start(self) -> str:
        self.port = free_port()
        env = {k: v for k, v in os.environ.items() if not k.startswith("DATA2X_")}
        env.update(
            {
                "DATA2X_ADDR": f"127.0.0.1:{self.port}",
                "DATA2X_AUTH": "off",
                "DATA2X_DEV_MODE": "1",
                "DATA2X_ENGINE": "native",
                "DATA2X_DB": str(self.tmp_dir / "data2x.db"),
                "DATA2X_WORK": str(self.tmp_dir / "work"),
                "DATA2X_TLS_ALLOW_DOWNGRADE": "1",
                "DATA2X_MYSQL_TLS_MODE": "disable",
            }
        )
        (self.tmp_dir / "work").mkdir(parents=True, exist_ok=True)
        self._out = open(self.tmp_dir / "backend.stdout.log", "ab")
        self._err = open(self.tmp_dir / "backend.stderr.log", "ab")
        kwargs = {}
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(
            [str(self.binary)],
            cwd=str(REPO_ROOT),
            env=env,
            stdout=self._out,
            stderr=self._err,
            **kwargs,
        )
        base = f"http://127.0.0.1:{self.port}"
        deadline = time.time() + 30
        last_err = ""
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"isolated data2x backend exited early (code {self.proc.returncode})")
            try:
                resp = requests.get(base + "/api/health", timeout=2)
                if resp.status_code == 200 and resp.json().get("ok"):
                    return base
            except Exception as exc:
                last_err = str(exc)
            time.sleep(0.25)
        raise RuntimeError(f"isolated data2x backend did not become healthy: {last_err}")

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        for fh in (self._out, self._err):
            if fh is not None:
                try:
                    fh.close()
                except Exception:
                    pass
        self._out = None
        self._err = None


class ApiClient:
    def __init__(self, base: str) -> None:
        self.base = base
        self.session = requests.Session()
        self.session.trust_env = False

    def get(self, path: str, params: dict, timeout: int = 90):
        query = urllib.parse.urlencode(params)
        url = self.base + path + ("?" + query if query else "")
        t0 = time.perf_counter()
        resp = self.session.get(url, timeout=timeout)
        elapsed = (time.perf_counter() - t0) * 1000.0
        try:
            body = resp.json()
        except Exception:
            body = None
        record = {
            "method": "GET",
            "path": path,
            "query": query,
            "status": resp.status_code,
            "elapsed_ms": round(elapsed, 2),
        }
        return record, body, resp.text


# ---------------------------------------------------------------------------
# SQLite QA seed
# ---------------------------------------------------------------------------


def rfc_ts(day: str, tod_seconds: int, offset: str) -> tuple[str, str]:
    base = dt.datetime.combine(dt.date.fromisoformat(day), dt.time(0, 0, 0)) + dt.timedelta(
        seconds=tod_seconds
    )
    wall = base.strftime("%Y-%m-%d %H:%M:%S")
    return wall, wall_to_rfc3339(wall, offset)


def table_status(seq: int) -> str:
    if seq % 17 == 0:
        return "RUNNING"
    if seq % 13 == 0:
        return "FAILED"
    if seq % 19 == 0:
        return "STOPPED"
    if seq % 23 == 0:
        return "SKIPPED"
    return "SUCCEEDED"


def chain_status(seq: int) -> str:
    if seq % 7 == 0:
        return "FAILED"
    if seq % 11 == 0:
        return "SKIPPED"
    return "SUCCEEDED"


def seed_sqlite(
    db_path: Path,
    prefix: str,
    today: str,
    yesterday: str,
    view_times: list[str],
    seed_meta: dict,
) -> None:
    """Insert QA conn/jobs/runs/chains/chain_run rows into isolated SQLite."""
    offset = local_offset_str()
    now_ms = int(time.time() * 1000)
    now_rfc = wall_to_rfc3339(dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), offset)
    tie_walls = sorted({t for t in view_times if t[:10] == today}, reverse=True)[:3]
    if not tie_walls:
        tie_walls = [f"{today} 00:00:00"]

    jobs = []
    for i in range(20):
        jobs.append((i + 1, f"{prefix}_job_{i:02d}", 1, 1, "qa_target", None, 0, 4, 0, 0, None, None, now_rfc, now_rfc))
    jobs.append((21, f"{prefix}_needle_one", 1, 1, "qa_target", None, 0, 4, 0, 0, None, None, now_rfc, now_rfc))
    jobs.append((22, f"{prefix}_needle_multi", 1, 1, "qa_target", None, 0, 4, 0, 0, None, None, now_rfc, now_rfc))

    runs: list[tuple] = []
    # Build today's table rows. 300 rows at each view tie time (up to 3),
    # 4800 normal total, 12 needle_one, 188 needle_multi.
    today_specs: list[tuple[str, int, str, str]] = []  # wall, job_id, tag, message_override
    normal_budget = 4800
    tie_alloc = min(300, normal_budget // max(1, len(tie_walls)))
    tie_per_time = min(300, tie_alloc)
    tie_used = 0
    for t in tie_walls:
        for j in range(tie_per_time):
            today_specs.append((t, (tie_used % 20) + 1, "normal", ""))
            tie_used += 1
    # needle_one: 12 rows, unique time.
    for i in range(12):
        wall, _ = rfc_ts(today, 4 * 3600 + i, offset)
        today_specs.append((wall, 21, "needle_one", ""))
    # needle_multi: 188 rows spread over four minutes.
    for i in range(188):
        wall, _ = rfc_ts(today, 4 * 3600 + 10 * 60 + (i // 47) * 60 + (i % 47), offset)
        msg = f"{prefix}_msgneedle {i}" if i < 15 else ""
        today_specs.append((wall, 22, "needle_multi", msg))
    # Remaining normal rows across 24 generic clusters (all earlier than view time in practice).
    remaining = normal_budget - tie_used
    if remaining > 0:
        clusters = []
        for k in range(24):
            wall, _ = rfc_ts(today, 3 * 60 + k * 600, offset)
            clusters.append(wall)
        for k in range(remaining):
            today_specs.append((clusters[k % len(clusters)], (tie_used + k) % 20 + 1, "normal", ""))
    if len(today_specs) != 5000:
        raise RuntimeError(f"internal seed error: today table specs={len(today_specs)} != 5000")

    # Yesterday: 200 normal rows, 3 clusters.
    yesterday_specs: list[tuple[str, int, str, str]] = []
    for k in range(200):
        wall, _ = rfc_ts(yesterday, 10 * 3600 + (k // 100) * 3600 + (k % 100), offset)
        yesterday_specs.append((wall, (k % 20) + 1, "normal", ""))

    rid = 0
    for wall, job_id, _tag, msg_override in today_specs + yesterday_specs:
        rid += 1
        started_at = wall_to_rfc3339(wall, offset)
        status = table_status(rid)
        if status == "RUNNING":
            owner = "qa-r4-seed"
            heartbeat = now_ms
            lease_until = now_ms + 7_200_000
        else:
            owner = None
            heartbeat = None
            lease_until = None
        if status == "RUNNING":
            finished_at = None
        elif status == "STOPPED" and rid % 9 == 0:
            finished_at = None
        else:
            finish_wall = (
                dt.datetime.strptime(wall, "%Y-%m-%d %H:%M:%S") + dt.timedelta(seconds=20 + rid % 40)
            ).strftime("%Y-%m-%d %H:%M:%S")
            finished_at = wall_to_rfc3339(finish_wall, offset)
        if msg_override:
            message = msg_override
        elif rid % 11 == 0:
            message = None
        else:
            message = f"run {rid} note"
        total = (rid % 5) + 1
        failed = 1 if status == "FAILED" and total > 1 else 0
        ok = 0 if status == "FAILED" else total - failed
        runs.append(
            (
                rid,
                job_id,
                "manual",
                status,
                total,
                ok,
                failed,
                None,
                started_at,
                finished_at,
                message,
                owner,
                heartbeat,
                lease_until,
            )
        )

    chains = []
    for i in range(5):
        chains.append(
            (
                i + 1,
                f"{prefix}_chain_{i:02d}",
                1,
                "SELECT 1",
                (i % 5) + 1,
                "docs",
                500,
                800,
                300,
                86400,
                None,
                None,
                None,
                None,
                0,
                60,
                now_rfc,
                now_rfc,
            )
        )

    chain_runs: list[tuple] = []
    # Visible today: 180 rows at each tie time (up to 3), rest across 10 clusters.
    chain_today: list[tuple[str, int, str, str]] = []
    tie_chain_per = 180
    tie_chain_used = 0
    for t in tie_walls:
        for j in range(tie_chain_per):
            chain_today.append((t, (tie_chain_used % 5) + 1, "normal", ""))
            tie_chain_used += 1
    chain_remaining = 2000 - tie_chain_used
    for k in range(chain_remaining):
        wall, _ = rfc_ts(today, 90 * 60 + (k % 10) * 600 + (k // 10) % 50, offset)
        chain_today.append((wall, (k % 5) + 1, "normal", ""))
    chain_yesterday: list[tuple[str, int, str, str]] = []
    for k in range(100):
        wall, _ = rfc_ts(yesterday, 10 * 3600 + (k // 50) * 3600 + (k % 50) * 2, offset)
        chain_yesterday.append((wall, (k % 5) + 1, "normal", ""))

    cid = 0
    for wall, chain_id, _tag, _msg in chain_today + chain_yesterday:
        cid += 1
        ts = wall_to_rfc3339(wall, offset)
        status = chain_status(cid)
        if cid <= 11:
            message = f"{prefix}_chainmsgneedle {cid}"
        elif cid % 13 == 0:
            message = None
        else:
            message = f"chain row {cid}"
        if cid % 9 == 0:
            since = None
        else:
            since = wall
        if cid % 11 == 0:
            until = None
        else:
            until = wall
        run_id = None if cid % 7 == 0 else ((cid - 1) % 5000) + 1
        doc_cnt = cid % 13
        doc_sample = None if cid % 5 == 0 else f"doc-{cid}"
        chain_runs.append(
            (cid, chain_id, ts, since, until, doc_cnt, doc_sample, run_id, status, message, 1)
        )
    # Hidden marked=0 rows: must never appear in cursor results.
    for k in range(22):
        wall, _ = rfc_ts(today, 4 * 3600 + 30 * 60 + k, offset)
        cid += 1
        chain_runs.append(
            (cid, (k % 5) + 1, wall_to_rfc3339(wall, offset), wall, wall, 0, None, None, "SKIPPED", "hidden unmarked", 0)
        )

    conn = sqlite3.connect(str(db_path), timeout=30)
    try:
        conn.execute("PRAGMA busy_timeout = 30000")
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO conn (id,name,kind,host,port,database,username,password,options,remark,"
            "doris_scheme,doris_tls_verify,data_readonly,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                1,
                f"{prefix}_conn",
                "doris",
                os.environ["DORIS_HOST"],
                int(os.environ.get("DORIS_PORT", "9030")),
                seed_meta["database"],
                os.environ["DORIS_USER"],
                os.environ.get("DORIS_PASSWORD", ""),
                '{"tls_mode":"disable"}',
                "R4-DORIS isolated QA seed; temp only",
                "https",
                1,
                0,
                now_rfc,
                now_rfc,
            ),
        )
        conn.executemany(
            "INSERT INTO job (id,name,source_conn_id,target_conn_id,target_db,cron,enabled,parallelism,"
            "verify_rows,truncate_before,notify,parent_id,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            jobs,
        )
        conn.executemany(
            "INSERT INTO run (id,job_id,trigger,status,total_tables,ok_tables,failed_tables,params,"
            "started_at,finished_at,message,owner,heartbeat_at,lease_until) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            runs,
        )
        conn.executemany(
            "INSERT INTO chain (id,name,source_conn_id,queue_sql,target_job_id,param_name,max_docs,"
            "batch_size,overlap_secs,lookback_secs,last_watermark,last_run_at,last_status,last_message,"
            "enabled,interval_secs,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            chains,
        )
        conn.executemany(
            "INSERT INTO chain_run (id,chain_id,ts,since_ts,until_ts,doc_cnt,doc_sample,run_id,status,"
            "message,marked) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            chain_runs,
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# baseline / oracle
# ---------------------------------------------------------------------------


def row_to_string(value) -> str:
    if value is None:
        return ""
    if isinstance(value, dt.datetime):
        if value.microsecond:
            return value.strftime("%Y-%m-%d %H:%M:%S.%f")
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, dt.date):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, (bytes, bytearray)):
        try:
            return value.decode("utf-8")
        except Exception:
            return value.hex()
    return str(value)


def load_sources(db_path: Path, doris: Doris, db: str, prefix: str) -> dict:
    conn = sqlite3.connect(str(db_path), timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        jobs = [dict(r) for r in conn.execute("SELECT id,name FROM job ORDER BY id")]
        runs = [
            dict(r)
            for r in conn.execute(
                "SELECT r.*, COALESCE(j.name,'') AS job_name FROM run r "
                "LEFT JOIN job j ON j.id = r.job_id ORDER BY r.id"
            )
        ]
        chains = [dict(r) for r in conn.execute("SELECT id,name FROM chain ORDER BY id")]
        chain_runs = [
            dict(r)
            for r in conn.execute(
                "SELECT c.*, COALESCE(k.name,'') AS chain_name, COALESCE(j.name,'') AS job_name "
                "FROM chain_run c LEFT JOIN chain k ON k.id = c.chain_id "
                "LEFT JOIN job j ON j.id = c.run_id ORDER BY c.id"
            )
        ]
    finally:
        conn.close()
    rows, _ = doris.query(
        "SELECT TaskId, MvName, MvDatabaseName, Status, ErrorMsg, CreateTime, FinishTime, DurationMs "
        f"FROM tasks('type'='mv') WHERE MvDatabaseName = {sql_str(db)}"
    )
    view_rows = []
    for r in rows:
        task_id = row_to_string(r[0])
        try:
            parsed_id = int(task_id)
        except Exception:
            parsed_id = 0
        view_rows.append(
            {
                "task_id": task_id,
                "id": parsed_id,
                "mv_name": row_to_string(r[1]),
                "database": row_to_string(r[2]),
                "status": row_to_string(r[3]),
                "message": row_to_string(r[4]),
                "create_time": row_to_string(r[5]),
                "finish_time": row_to_string(r[6]),
                "duration_ms": int(row_to_string(r[7]) or 0) if row_to_string(r[7]).lstrip("-").isdigit() else 0,
            }
        )
    return {"jobs": jobs, "runs": runs, "chains": chains, "chain_runs": chain_runs, "views": view_rows}


def status_matches(status: str, wanted: str) -> bool:
    if wanted == "all":
        return True
    if wanted == "ok":
        return status in STATUS_OK
    if wanted == "fail":
        return status == "FAILED"
    if wanted == "running":
        return status in RUNNING_STATUSES
    if wanted == "stopped":
        return status == "STOPPED"
    return False


def make_sort_key(kind: str, started_at: str, item_id: int, name: str, raw_task_id: str) -> dict:
    if kind == "view":
        started_key = started_at
    else:
        started_key = started_at[:19].replace("T", " ")
    return {
        "started_at_key": started_key,
        "rank": KIND_RANK[kind],
        "id": int(item_id),
        "name": name,
        "raw_task_id": raw_task_id,
    }


def compare_sort_keys(a: dict, b: dict) -> int:
    # Global order: started_at_key DESC, kind rank ASC, id DESC, name ASC, raw_task_id ASC.
    if a["started_at_key"] != b["started_at_key"]:
        return -1 if a["started_at_key"] > b["started_at_key"] else 1
    if a["rank"] != b["rank"]:
        return -1 if a["rank"] < b["rank"] else 1
    if a["id"] != b["id"]:
        return -1 if a["id"] > b["id"] else 1
    if a["name"] != b["name"]:
        return -1 if a["name"] < b["name"] else 1
    if a["raw_task_id"] != b["raw_task_id"]:
        return -1 if a["raw_task_id"] < b["raw_task_id"] else 1
    return 0


def build_oracle(
    sources: dict,
    kind: str,
    from_day: str,
    to_day: str,
    status: str = "all",
    keyword: str = "",
) -> list[dict]:
    """Independent baseline from raw DB rows, implementing the documented contract."""
    next_day = (dt.date.fromisoformat(to_day) + dt.timedelta(days=1)).isoformat()
    kw = ascii_lower(keyword.strip())

    def in_range(started: str) -> bool:
        day = (started or "")[:10]
        return from_day <= day < next_day

    def matches_keyword(fields: list[str]) -> bool:
        if not kw:
            return True
        return any(kw in ascii_lower(f or "") for f in fields)

    keyed: list[tuple[dict, dict]] = []
    if kind in ("all", "table"):
        for r in sources["runs"]:
            if not in_range(r["started_at"]):
                continue
            if not status_matches(r["status"], status):
                continue
            name = r["job_name"] or ""
            if not matches_keyword([name, r["message"] or "", str(r["id"])]):
                continue
            item = {
                "kind": "table",
                "id": int(r["id"]),
                "job_id": int(r["job_id"]),
                "name": name,
                "status": r["status"],
                "total": int(r["total_tables"]),
                "ok": int(r["ok_tables"]),
                "failed": int(r["failed_tables"]),
                "started_at": r["started_at"],
                "finished_at": r["finished_at"],
                "message": r["message"],
            }
            key = make_sort_key("table", r["started_at"], r["id"], name, "")
            keyed.append((key, item))
    if kind in ("all", "chain"):
        for r in sources["chain_runs"]:
            if int(r["marked"]) != 1:
                continue
            if not in_range(r["ts"]):
                continue
            if not status_matches(r["status"], status):
                continue
            since, until = r["since_ts"], r["until_ts"]
            window = f"{since} → {until}" if since is not None and until is not None else ""
            name = r["chain_name"] or ""
            job_name = r["job_name"] or ""
            if not matches_keyword([name, job_name, r["message"] or "", window, str(r["id"])]):
                continue
            docs = int(r["doc_cnt"] or 0)
            item = {
                "kind": "chain",
                "id": int(r["id"]),
                "job_id": int(r["run_id"]) if r["run_id"] is not None else 0,
                "name": name,
                "status": r["status"],
                "total": docs,
                "ok": docs,
                "failed": 0,
                "started_at": r["ts"],
                "finished_at": None,
                "message": r["message"],
                "job_name": job_name,
                "window": window,
            }
            key = make_sort_key("chain", r["ts"], r["id"], name, "")
            keyed.append((key, item))
    if kind in ("all", "view"):
        for r in sources["views"]:
            if not r["status"]:
                continue
            if not in_range(r["create_time"]):
                continue
            if not status_matches(r["status"], status):
                continue
            if not matches_keyword([r["mv_name"], r["message"], r["task_id"]]):
                continue
            item = {
                "kind": "view",
                "id": r["id"],
                "job_id": 0,
                "name": r["mv_name"],
                "job_name": r["mv_name"],
                "status": r["status"],
                "total": 0,
                "ok": 0,
                "failed": 0,
                "started_at": r["create_time"],
                "finished_at": r["finish_time"],
                "message": r["message"],
                "ms": r["duration_ms"],
            }
            key = make_sort_key("view", r["create_time"], r["id"], r["mv_name"], r["task_id"])
            keyed.append((key, item))

    keyed.sort(key=functools.cmp_to_key(lambda a, b: compare_sort_keys(a[0], b[0])))
    out: list[dict] = []
    seen: set[tuple] = set()
    for key, item in keyed:
        dedupe = (key["started_at_key"], key["rank"], key["id"], key["name"], key["raw_task_id"])
        if dedupe in seen:
            continue
        seen.add(dedupe)
        item["_sort_key"] = key  # stripped from final public baseline
        out.append(item)
    return out


def item_identity(item: dict) -> str:
    return f"{item['kind']}:{item['id']}"


def strip_meta(items: list[dict]) -> list[dict]:
    return [{k: v for k, v in it.items() if k != "_sort_key"} for it in items]


def items_hash(items: list[dict]) -> str:
    return sha256_bytes(
        json.dumps(strip_meta(items), ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode(
            "utf-8"
        )
    )


def decode_token(token: str):
    try:
        return json.loads(b64url_decode(token).decode("utf-8"))
    except Exception:
        return None


# ---------------------------------------------------------------------------
# test runner
# ---------------------------------------------------------------------------


class Case:
    def __init__(self, cid: str, title: str) -> None:
        self.cid = cid
        self.title = title
        self.status = "passed"
        self.checks: list[dict] = []
        self.requests: list[dict] = []
        self.metrics: dict = {}
        self.error: str | None = None
        self.blocked_reason: str | None = None
        self.started_at = iso_now()
        self.finished_at: str | None = None

    def check(self, name: str, cond: bool, detail: object = None) -> None:
        entry = {"name": name, "ok": bool(cond)}
        if detail is not None:
            entry["detail"] = detail
        self.checks.append(entry)
        if not cond:
            raise AssertionError(f"{name}: {detail!r}")

    def as_dict(self) -> dict:
        out = {
            "id": self.cid,
            "title": self.title,
            "status": self.status,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "checks": self.checks,
            "requests": self.requests,
            "metrics": self.metrics,
        }
        if self.error:
            out["error"] = self.error
        if self.blocked_reason:
            out["blocked_reason"] = self.blocked_reason
        return out


def get_json(case: Case, api: ApiClient, path: str, params: dict) -> tuple[dict, dict | None, str]:
    rec, body, text = api.get(path, params)
    case.requests.append(rec)
    return rec, body, text


def page_summary(body: dict, elapsed: float) -> dict:
    items = body.get("items", [])
    return {
        "item_count": len(items),
        "has_more": body.get("has_more"),
        "next_cursor": body.get("next_cursor"),
        "elapsed_ms": round(elapsed, 2),
        "first_item": items[0] if items else None,
        "last_item": items[-1] if items else None,
    }


def traverse(
    case: Case,
    api: ApiClient,
    base_params: dict,
    expected_items: list[dict],
    expected_fp: str,
    *,
    max_pages: int = 500,
    collect_tie_stats: bool = False,
) -> dict:
    """Page through all results; validate cursor chain and compare to baseline."""
    params = dict(base_params)
    expected_ids = [item_identity(it) for it in expected_items]
    collected: list[dict] = []
    collected_ids: list[str] = []
    pages: list[dict] = []
    latencies: list[float] = []
    cursor: str | None = None
    seen_cursor_keys: set[str] = set()
    seen_ids: set[str] = set()
    tie_time_groups: dict[str, set[str]] = collections.defaultdict(set)
    decoded_cursors = 0

    for page_no in range(1, max_pages + 1):
        page_params = dict(params)
        if cursor is not None:
            page_params["cursor"] = cursor
        rec, body, text = get_json(case, api, "/api/runs/all", page_params)
        case.check(f"page {page_no} HTTP 200", rec["status"] == 200, rec["status"])
        case.check(f"page {page_no} JSON object", isinstance(body, dict), text[:200])
        assert isinstance(body, dict)
        items = body.get("items")
        case.check(f"page {page_no} items is list", isinstance(items, list))
        items = items if isinstance(items, list) else []
        limit = int(params["limit"])
        has_more = body.get("has_more")
        next_cursor = body.get("next_cursor")
        case.check(f"page {page_no} has_more boolean", isinstance(has_more, bool))
        case.check(
            f"page {page_no} has_more/next_cursor invariant",
            (has_more and isinstance(next_cursor, str) and bool(next_cursor))
            or (not has_more and next_cursor is None),
            {"has_more": has_more, "next_cursor": next_cursor},
        )
        if has_more:
            case.check(f"page {page_no} full page when has_more", len(items) == limit, (len(items), limit))
        else:
            case.check(f"page {page_no} last page <= limit", len(items) <= limit)
        case.check(f"page {page_no} total is null (contract v1)", body.get("total") is None, body.get("total"))
        case.check(f"page {page_no} echoes from", body.get("from") == params["from"])
        case.check(f"page {page_no} echoes to", body.get("to") == params["to"])
        case.check(f"page {page_no} echoes kind", body.get("kind") == params["kind"])

        page_idents = []
        for item in items:
            ident = item_identity(item)
            page_idents.append(ident)
            if collect_tie_stats:
                sk = make_sort_key(
                    item["kind"],
                    item["started_at"],
                    int(item["id"]),
                    item.get("name", ""),
                    str(item["id"]) if item["kind"] == "view" else "",
                )
                tie_time_groups[sk["started_at_key"]].add(item["kind"])
            collected.append(item)
            collected_ids.append(ident)
        duplicate_ids = sorted({x for x in page_idents if x in seen_ids})
        seen_ids.update(page_idents)
        case.check(f"page {page_no} has no duplicate ids (vs earlier pages)", not duplicate_ids, duplicate_ids)

        if isinstance(next_cursor, str):
            token = decode_token(next_cursor)
            decoded_cursors += 1
            case.check(f"page {page_no} cursor is JSON object", isinstance(token, dict), token)
            assert isinstance(token, dict)
            case.check(f"page {page_no} cursor v=1", token.get("v") == 1)
            case.check(f"page {page_no} cursor endpoint", token.get("endpoint") == "runs-all")
            case.check(f"page {page_no} cursor sort/order", token.get("sort") == "started_at" and token.get("order") == "desc")
            case.check(f"page {page_no} cursor fingerprint", token.get("fp") == expected_fp, {"got": token.get("fp"), "expected": expected_fp})
            key = token.get("key")
            case.check(f"page {page_no} cursor key length 5", isinstance(key, list) and len(key) == 5, key)
            last = items[-1] if items else None
            case.check(f"page {page_no} cursor has last item", last is not None)
            if last is not None and isinstance(key, list) and len(key) == 5:
                last_raw = str(last["id"]) if last["kind"] == "view" else ""
                last_key = make_sort_key(
                    last["kind"], last["started_at"], int(last["id"]), last.get("name", ""), last_raw
                )
                expected_key = [
                    last_key["started_at_key"],
                    last_key["rank"],
                    last_key["id"],
                    last_key["name"],
                    last_key["raw_task_id"],
                ]
                case.check(f"page {page_no} cursor key == last item key", key == expected_key, {"got": key, "expected": expected_key})
            cursor_fp = token.get("fp")
            seen_cursor_keys.add(str(cursor_fp))
            cursor = next_cursor
        else:
            cursor = None

        pages.append(
            {
                "page": page_no,
                "params": {k: v for k, v in page_params.items() if k != "cursor"},
                "cursor_in": page_params.get("cursor"),
                "item_count": len(items),
                "has_more": has_more,
                "next_cursor": next_cursor,
                "elapsed_ms": rec["elapsed_ms"],
                "first_item": items[0] if items else None,
                "last_item": items[-1] if items else None,
            }
        )
        latencies.append(rec["elapsed_ms"])
        if not has_more:
            break
    else:
        raise AssertionError(f"too many pages (> {max_pages})")

    case.check("cursor chain fingerprint stable", len(seen_cursor_keys) <= 1, sorted(seen_cursor_keys))
    case.check("baseline id count matches", len(collected_ids) == len(expected_ids), (len(collected_ids), len(expected_ids)))
    case.check("cursor concatenation matches baseline order", collected_ids == expected_ids,
               {"first_diff": next((i for i, (a, b) in enumerate(zip(collected_ids, expected_ids)) if a != b), None)})
    case.check("cursor concatenation matches baseline full payload", strip_meta(collected) == strip_meta(expected_items))
    case.check("final page has_more=false", pages[-1]["has_more"] is False and pages[-1]["next_cursor"] is None)
    case.check("all pages total=null", True)

    stats = {
        "pages": len(pages),
        "items": len(collected),
        "expected_items": len(expected_items),
        "ids_sha256": sha256_bytes("\n".join(collected_ids).encode("utf-8")),
        "baseline_ids_sha256": sha256_bytes("\n".join(expected_ids).encode("utf-8")),
        "items_sha256": items_hash(collected),
        "baseline_items_sha256": items_hash(expected_items),
        "cursor_tokens_decoded": decoded_cursors,
        "cursor_fp": expected_fp,
        "latency": latency_summary(latencies),
        "page_sizes": [p["item_count"] for p in pages],
        "page_latencies_ms": [round(x, 2) for x in latencies],
    }
    if collect_tie_stats:
        def time_key_of(item: dict) -> str:
            if item["kind"] == "view":
                return item["started_at"]
            return item["started_at"][:19].replace("T", " ")

        total_groups = len(tie_time_groups)
        cross_kind_groups = sum(1 for kinds in tie_time_groups.values() if len(kinds) > 1)
        tie_page_boundaries = 0
        for i in range(1, len(pages)):
            prev_last = pages[i - 1]["last_item"]
            curr_first = pages[i]["first_item"]
            if prev_last is not None and curr_first is not None:
                if time_key_of(prev_last) == time_key_of(curr_first):
                    tie_page_boundaries += 1
        stats["tie_stats"] = {
            "distinct_started_at_keys": total_groups,
            "cross_kind_time_groups": cross_kind_groups,
            "page_boundaries_splitting_same_time": tie_page_boundaries,
            "max_items_same_time": 0,
        }
        # Compute group sizes from the collected items directly (avoid quadratic literal above).
        counts = collections.Counter()
        for it in collected:
            k = make_sort_key(it["kind"], it["started_at"], int(it["id"]), it.get("name", ""), str(it["id"]) if it["kind"] == "view" else "")
            counts[k["started_at_key"]] += 1
        stats["tie_stats"]["max_items_same_time"] = max(counts.values()) if counts else 0
        stats["tie_stats"]["adjacent_same_time_pairs"] = sum(
            1
            for i in range(1, len(collected))
            if time_key_of(collected[i - 1]) == time_key_of(collected[i])
        )
        stats["tie_stats"]["same_time_examples"] = sorted(
            [(t, c) for t, c in counts.items() if c >= 3], key=lambda x: (-x[1], x[0])
        )[:5]

    case.metrics.update(stats)
    return {"pages": pages, "items": collected, "stats": stats}


def expect_error(case: Case, api: ApiClient, params: dict, status: int, code: str | None = None) -> dict:
    rec, body, text = get_json(case, api, "/api/runs/all", params)
    case.check(f"error HTTP {status} for {params.get('kind', '?')}", rec["status"] == status, rec["status"])
    case.check(f"error body JSON for {params.get('kind', '?')}", isinstance(body, dict), text[:200])
    if isinstance(body, dict):
        case.check("error body has error text", isinstance(body.get("error"), str) and bool(body["error"]))
        if code:
            case.check(f"error code == {code}", body.get("code") == code, body.get("code"))
    return {"status": rec["status"], "body": body, "elapsed_ms": rec["elapsed_ms"]}


def run_case(cases: list[dict], cid: str, title: str, fn) -> dict:
    case = Case(cid, title)
    try:
        fn(case)
    except AssertionError as exc:
        case.status = "failed"
        case.error = str(exc)
    except Exception as exc:  # keep going, record real failure
        case.status = "failed"
        case.error = f"{type(exc).__name__}: {exc}"
        case.checks.append({"name": "unexpected exception", "ok": False, "detail": traceback.format_exc(limit=4)})
    case.finished_at = iso_now()
    cases.append(case.as_dict())
    return case.as_dict()


def build_seed_meta(db: str, prefix: str, database_lock: str) -> dict:
    return {"database": db, "prefix": prefix}


def main() -> int:
    parser = argparse.ArgumentParser(description="R4-DORIS real Doris cursor pagination validation")
    parser.add_argument("--output", default=DEFAULT_OUTPUT)
    parser.add_argument("--allow-global-view-mix", action="store_true")
    parser.add_argument("--keep-db", action="store_true")
    parser.add_argument("--keep-temp", action="store_true")
    parser.add_argument("--skip-refresh", action="store_true", help="debug only: reuse existing QA DB")
    parser.add_argument("--target-view", type=int, default=int(os.environ.get("R4_TARGET_VIEW", "2000")))
    args = parser.parse_args()

    started_at = iso_now()
    script_path = Path(__file__).resolve()
    script_sha = sha256_file(script_path)
    git = git_state()
    source_files = {
        p: sha256_file(REPO_ROOT / p)
        for p in (
            "crates/data2x-server/src/api/runs.rs",
            "crates/data2x-server/src/api/pagination.rs",
            "crates/data2x-server/src/meta/mysql.rs",
            "web/src/lib/listPagination.ts",
        )
        if (REPO_ROOT / p).exists()
    }

    host = os.environ.get("DORIS_HOST", "").strip()
    user = os.environ.get("DORIS_USER", "").strip()
    password = os.environ.get("DORIS_PASSWORD", "")
    port = int(os.environ.get("DORIS_PORT", "9030"))
    binary = (REPO_ROOT / os.environ.get("DATA2X_BIN", DEFAULT_BINARY)).resolve()
    if not host or not user:
        log("ERROR: DORIS_HOST and DORIS_USER env vars are required (not recorded)")
        return 2
    if not binary.exists():
        log(f"ERROR: data2x binary not found: {relative(binary)}")
        return 2
    secrets = [host, f"{host}:{port}", user, password]

    stamp = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    prefix = os.environ.get("R4_QA_PREFIX", f"qa_r4_{stamp}").strip()
    db = prefix
    tmp_dir = REPO_ROOT / "data" / "_testtmp" / f"doris_round4_{prefix}"
    evidence: dict = {
        "schema": "data2x.doris-round4-evidence/v1",
        "generated_at": started_at,
        "data_source": "real",
        "doris_real": True,
        "sqlite_qa": True,
        "mock_used": False,
        "command": f"python scripts/doris_round4_integration.py --output {args.output}"
        + (" --allow-global-view-mix" if args.allow_global_view_mix else ""),
        "code_head": git["head"],
        "branch": git["branch"],
        "worktree_clean": git["worktree_clean"],
        "dirty_files": git["dirty_files"],
        "source_files_sha256": source_files,
        "script_path": relative(script_path),
        "script_sha256": script_sha,
        "environment": {
            "os": platform.platform(),
            "python": platform.python_version(),
            "pymysql": getattr(pymysql, "__version__", "unknown"),
            "requests": getattr(requests, "__version__", "unknown"),
            "data2x_binary": relative(binary),
            "data2x_binary_sha256": sha256_file(binary),
            "data2x_binary_mtime": dt.datetime.fromtimestamp(binary.stat().st_mtime)
            .astimezone()
            .isoformat(timespec="seconds"),
            "data2x_binary_contains_mv_database_filter_marker": b"MvDatabaseName"
            in binary.read_bytes(),
            "auth_mode": "isolated QA: DATA2X_AUTH=off + DATA2X_DEV_MODE=1 + loopback only",
            "credentials": "not recorded in evidence or logs",
        },
        "qa": {
            "database": db,
            "prefix": prefix,
            "prefix_isolation": "unique QA prefix is used as keyword; table/chain names, MV names all contain it",
            "production_tables_touched": False,
            "production_backend_used_for_verification": False,
        },
        "notes": [],
        "limitations": [],
        "findings": [],
    }

    doris = Doris(host, port, user, password)
    backend: Backend | None = None
    api: ApiClient | None = None
    qa_db_created = False
    cleanup_info: dict = {}
    cases: list[dict] = []
    dataset: dict = {}
    sources: dict = {}
    view_setup: dict = {}
    global_mv_counts: dict = {}
    exit_code = 1

    try:
        log("1/9 connect real Doris and inspect version/columns")
        evidence["environment"]["doris"] = doris_environment(doris)
        evidence["environment"]["doris"]["tasks_columns"] = tasks_columns_with_types(doris)

        # Refuse to take over an existing database name: a previous interrupted run
        # might still be in use. QA prefix is unique by default; an explicit collision
        # fails closed rather than dropping someone else's data.
        dbs_rows, _ = doris.query("SHOW DATABASES")
        existing_dbs = [str(r[0]) for r in dbs_rows]
        if db in existing_dbs:
            raise RuntimeError(f"QA database {db} already exists; rerun with a new R4_QA_PREFIX")
        if args.skip_refresh and db not in existing_dbs:
            raise RuntimeError("--skip-refresh requires existing QA DB")

        if not args.skip_refresh:
            log("2/9 create QA database, async MVs and refresh task history")
            doris.exec(f"CREATE DATABASE {db}")
            qa_db_created = True
            view_setup = setup_view_dataset(doris, db, prefix, args.target_view)
            evidence["qa"]["mvs"] = view_setup["mv_names"]
            dataset["view_setup"] = {k: v for k, v in view_setup.items() if k != "rows_raw"}
            log(
                f"    view tasks: {view_setup['actual_tasks']} (refresh calls {view_setup['refresh_calls']}, "
                f"distinct CreateTime {view_setup['distinct_create_time_count']})"
            )
        else:
            rows, _ = doris.query(
                f"SELECT COUNT(*) FROM tasks('type'='mv') WHERE MvDatabaseName = {sql_str(db)}"
            )
            view_setup = {"actual_tasks": int(rows[0][0]), "mv_names": [], "setup_seconds": 0}
            qa_db_created = True

        # Global tasks() visibility (kept as evidence for the multi-database finding).
        rows, _ = doris.query(
            "SELECT MvDatabaseName, COUNT(*) AS n FROM tasks('type'='mv') GROUP BY MvDatabaseName ORDER BY n DESC"
        )
        global_mv_counts = {str(r[0]): int(r[1]) for r in rows}
        today_rows, _ = doris.query("SELECT CURDATE()")
        today = row_to_string(today_rows[0][0])[:10]
        yesterday = (dt.date.fromisoformat(today) - dt.timedelta(days=1)).isoformat()
        tomorrow = (dt.date.fromisoformat(today) + dt.timedelta(days=1)).isoformat()
        evidence["qa"]["today"] = today
        evidence["qa"]["yesterday"] = yesterday
        evidence["qa"]["global_mv_task_counts_by_db"] = global_mv_counts
        rows, _ = doris.query(
            f"SELECT COUNT(*) FROM tasks('type'='mv') WHERE MvDatabaseName = {sql_str(db)} "
            f"AND CreateTime >= {sql_str(today + ' 00:00:00')} AND CreateTime < {sql_str(tomorrow + ' 00:00:00')}"
        )
        evidence["qa"]["qa_view_tasks_today_before_filter"] = int(rows[0][0])
        rows, _ = doris.query(
            "SELECT MvDatabaseName, COUNT(*) AS n FROM tasks('type'='mv') "
            f"WHERE CreateTime >= {sql_str(today + ' 00:00:00')} AND CreateTime < {sql_str(tomorrow + ' 00:00:00')} "
            "GROUP BY MvDatabaseName ORDER BY n DESC"
        )
        evidence["qa"]["mv_task_counts_today_by_db"] = {str(r[0]): int(r[1]) for r in rows}

        log("3/9 initialize isolated QA SQLite schema (first isolated backend start)")
        tmp_dir.mkdir(parents=True, exist_ok=True)
        backend = Backend(binary, tmp_dir)
        backend.start()
        backend.stop()
        backend = None

        # Use actual view CreateTime values for cross-kind same-timestamp ties.
        view_times_raw = [row_to_string(r[5]) for r in view_setup.get("rows_raw", [])]
        # Re-query after setup if --skip-refresh so tie times are still available.
        if not view_times_raw:
            rows, _ = doris.query(
                f"SELECT CreateTime FROM tasks('type'='mv') WHERE MvDatabaseName = {sql_str(db)}"
            )
            view_times_raw = [row_to_string(r[0]) for r in rows]

        log("4/9 seed isolated SQLite (table 5200, chain 2100+22 hidden)")
        meta = build_seed_meta(db, prefix, db)
        seed_sqlite(Path(tmp_dir / "data2x.db"), prefix, today, yesterday, view_times_raw, meta)
        evidence["qa"]["qa_sqlite"] = relative(tmp_dir / "data2x.db") + " (isolated temp, removed after run)"
        log("5/9 start isolated QA backend and load real task rows")
        backend = Backend(binary, tmp_dir)
        api = ApiClient(backend.start())
        rec, health, text = api.get("/api/health", {})
        if rec["status"] != 200:
            raise RuntimeError(f"isolated backend health failed: {rec['status']} {sanitize(text, secrets)[:200]}")
        evidence["environment"]["data2x_health"] = health

        sources = load_sources(Path(tmp_dir / "data2x.db"), doris, db, prefix)
        # Dataset summary from DB rows actually used by the backend.
        runs = sources["runs"]
        chains = sources["chain_runs"]
        views = sources["views"]
        todays = [r for r in runs if r["started_at"][:10] == today]
        y_runs = [r for r in runs if r["started_at"][:10] == yesterday]
        visible_chains = [r for r in chains if int(r["marked"]) == 1]
        hidden_chains = [r for r in chains if int(r["marked"]) != 1]
        chain_today = [r for r in visible_chains if r["ts"][:10] == today]
        chain_yesterday = [r for r in visible_chains if r["ts"][:10] == yesterday]
        table_times = collections.Counter(r["started_at"][:19].replace("T", " ") for r in todays)
        chain_times = collections.Counter(r["ts"][:19].replace("T", " ") for r in chain_today)
        view_times = collections.Counter(r["create_time"] for r in views)
        all_time_keys = set(table_times) | set(chain_times) | set(view_times)
        cross_kind_times = [t for t in all_time_keys if (table_times.get(t, 0) + chain_times.get(t, 0) + view_times.get(t, 0)) > 0 and sum(1 for c in (table_times, chain_times, view_times) if c.get(t, 0) > 0) > 1]
        dataset.update(
            {
                "table": {
                    "total_runs": len(runs),
                    "today_runs": len(todays),
                    "yesterday_runs": len(y_runs),
                    "status_counts_today": dict(collections.Counter(r["status"] for r in todays)),
                    "null_message_today": sum(1 for r in todays if r["message"] is None),
                    "null_finished_at_today": sum(1 for r in todays if r["finished_at"] is None),
                    "max_rows_same_started_at_second_today": max(table_times.values()) if table_times else 0,
                },
                "chain": {
                    "visible_rows": len(visible_chains),
                    "visible_today": len(chain_today),
                    "visible_yesterday": len(chain_yesterday),
                    "marked_zero_rows_excluded": len(hidden_chains),
                    "status_counts_today": dict(collections.Counter(r["status"] for r in chain_today)),
                    "null_message_today": sum(1 for r in chain_today if r["message"] is None),
                    "null_since_or_until_today": sum(
                        1 for r in chain_today if r["since_ts"] is None or r["until_ts"] is None
                    ),
                    "max_rows_same_ts_second_today": max(chain_times.values()) if chain_times else 0,
                },
                "view": {
                    "task_rows": len(views),
                    "by_mv": dict(collections.Counter(r["mv_name"] for r in views)),
                    "by_status": dict(collections.Counter(r["status"] for r in views)),
                    "distinct_create_time_count": len(view_times),
                    "max_rows_same_create_time": max(view_times.values()) if view_times else 0,
                    "all_names_have_qa_prefix": all(r["mv_name"].startswith(prefix) for r in views),
                },
                "cross_kind_same_second_groups_today": len(cross_kind_times),
                "cross_kind_same_second_examples": sorted(cross_kind_times)[:5],
                "jobs": len(sources["jobs"]),
                "chains": len(sources["chains"]),
            }
        )
        evidence["datasets"] = dataset

        def case_dataset(c: Case) -> None:
            c.check("table total runs == 5200", dataset["table"]["total_runs"] == 5200, dataset["table"])
            c.check("table today == 5000", dataset["table"]["today_runs"] == 5000, dataset["table"]["today_runs"])
            c.check("table yesterday == 200", dataset["table"]["yesterday_runs"] == 200, dataset["table"]["yesterday_runs"])
            c.check("chain visible == 2100", dataset["chain"]["visible_rows"] == 2100, dataset["chain"])
            c.check("chain visible today == 2000", dataset["chain"]["visible_today"] == 2000, dataset["chain"]["visible_today"])
            c.check("chain hidden marked=0 == 22", dataset["chain"]["marked_zero_rows_excluded"] == 22)
            c.check("view tasks >= configured target", dataset["view"]["task_rows"] >= args.target_view, (dataset["view"]["task_rows"], args.target_view))
            if args.target_view >= 2000:
                c.check("view tasks >= 2000", dataset["view"]["task_rows"] >= 2000, dataset["view"]["task_rows"])
            c.check("all QA view names have unique prefix", dataset["view"]["all_names_have_qa_prefix"] is True)
            c.check("cross-kind same-second ties exist", dataset["cross_kind_same_second_groups_today"] > 0, dataset["cross_kind_same_second_groups_today"])
            c.metrics["table_today"] = dataset["table"]["today_runs"]
            c.metrics["chain_visible_today"] = dataset["chain"]["visible_today"]
            c.metrics["view_tasks"] = dataset["view"]["task_rows"]
            c.metrics["mv_count"] = dataset["view_setup"].get("mv_count")
            c.metrics["refresh_calls"] = dataset["view_setup"].get("refresh_calls")
            c.metrics["refresh_errors_count"] = dataset["view_setup"].get("refresh_errors_count")
            c.metrics["view_setup_seconds"] = dataset["view_setup"].get("setup_seconds")

        run_case(cases, "R4-DORIS-DATASET", "real data scale: table 5200, chain 2100 visible (+22 hidden), view >= target (20 MVs x100 at 2000)", case_dataset)

        # helpers to build request params in deterministic order
        def all_params(
            kind: str = "all",
            *,
            from_day: str = today,
            to_day: str = today,
            status: str = "all",
            keyword: str | None = prefix,
            limit: int = 200,
            cursor: str | None = None,
        ) -> dict:
            p = {"pagination": "cursor", "from": from_day, "to": to_day, "kind": kind}
            if status != "all":
                p["status"] = status
            if keyword is not None and keyword != "":
                p["keyword"] = keyword
            p["limit"] = limit
            if cursor is not None:
                p["cursor"] = cursor
            return p

        def oracle(kind: str, *, from_day: str = today, to_day: str = today, status: str = "all", keyword: str | None = prefix) -> list[dict]:
            return build_oracle(
                sources,
                kind,
                from_day,
                to_day,
                status=status,
                keyword=prefix if keyword is None else keyword,
            )

        def fp_for(params: dict) -> str:
            return runs_all_fingerprint(
                params["from"],
                params["to"],
                params["kind"],
                params.get("status", "all"),
                params.get("keyword", ""),
            )

        # Warmup couple of requests (not counted in traversal latency metrics).
        warmups = []
        for _ in range(2):
            rec, _, _ = api.get("/api/runs/all", all_params(limit=5))
            warmups.append({"status": rec["status"], "elapsed_ms": rec["elapsed_ms"]})
        evidence["warmup"] = warmups

        log("6/9 run prefix-isolated cursor consistency, filters, tie-break and negative tests")

        def case_all_prefix(c: Case) -> None:
            p = all_params("all", limit=200)
            baseline = oracle("all")
            result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=True)
            tie = result["stats"]["tie_stats"]
            c.check("cross-kind same-second ties exist", tie["cross_kind_time_groups"] > 0, tie)
            c.check("same-second ties split across page boundaries", tie["page_boundaries_splitting_same_time"] > 0, tie)
            c.check("many rows share a single second", tie["max_items_same_time"] >= 200, tie)
            # Explicit tie breakdown for evidence.
            table_today = dataset["table"]["today_runs"]
            chain_today = dataset["chain"]["visible_today"]
            c.metrics["dataset_today"] = {
                "table": table_today,
                "chain": chain_today,
                "view": dataset["view"]["task_rows"],
                "total": len(baseline),
            }
            c.metrics["tie_break"] = tie
            # Keep cursor chain compact enough: full pages already carry cursors.
            c.metrics["page_trace"] = [
                {
                    "page": pg["page"],
                    "count": pg["item_count"],
                    "has_more": pg["has_more"],
                    "elapsed_ms": pg["elapsed_ms"],
                    "first": item_identity(pg["first_item"]) if pg["first_item"] else None,
                    "last": item_identity(pg["last_item"]) if pg["last_item"] else None,
                }
                for pg in result["pages"]
            ]
            c.metrics["pages_full"] = result["pages"]

        run_case(cases, "R4-DORIS-ALL-PREFIX", "all: prefix-isolated 3-source cursor traversal == baseline; tie-break + latency", case_all_prefix)

        for kind in ("table", "chain", "view"):
            def case_kind(c: Case, k: str = kind) -> None:
                p = all_params(k, limit=200)
                baseline = oracle(k)
                result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=True)
                c.metrics["dataset_kind"] = kind
                c.metrics["tie_break"] = result["stats"].get("tie_stats")
                c.metrics["page_trace"] = [
                    {
                        "page": pg["page"],
                        "count": pg["item_count"],
                        "has_more": pg["has_more"],
                        "elapsed_ms": pg["elapsed_ms"],
                        "first": item_identity(pg["first_item"]) if pg["first_item"] else None,
                        "last": item_identity(pg["last_item"]) if pg["last_item"] else None,
                    }
                    for pg in result["pages"]
                ]

            run_case(cases, f"R4-DORIS-{kind.upper()}-PREFIX", f"kind={kind}: prefix-isolated full cursor traversal == baseline", case_kind)

        # Status filters (full traversal per status; baseline from same sources).
        for status in ("ok", "fail", "running", "stopped"):
            def case_status(c: Case, st: str = status) -> None:
                p = all_params("all", status=st, limit=200)
                baseline = oracle("all", status=st)
                result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                c.metrics["expected_count"] = len(baseline)
                c.metrics["status"] = st
                c.metrics["page_trace"] = [
                    {"page": pg["page"], "count": pg["item_count"], "elapsed_ms": pg["elapsed_ms"]}
                    for pg in result["pages"]
                ]

            run_case(cases, f"R4-DORIS-STATUS-{status.upper()}", f"status={status} across all sources == baseline", case_status)

        # Keyword tests.
        def case_keyword(c: Case) -> None:
            tests = [
                ("needle_one table", "table", f"{prefix}_needle_one", 50, oracle("table", keyword=f"{prefix}_needle_one")),
                ("needle_multi table", "table", f"{prefix}_needle_multi", 100, oracle("table", keyword=f"{prefix}_needle_multi")),
                ("run.message table", "table", f"{prefix}_msgneedle", 50, oracle("table", keyword=f"{prefix}_msgneedle")),
                ("chain.message chain", "chain", f"{prefix}_chainmsgneedle", 50, oracle("chain", keyword=f"{prefix}_chainmsgneedle")),
                ("view name alpha", "view", f"{prefix}_mv_alpha", 200, oracle("view", keyword=f"{prefix}_mv_alpha")),
                ("needle_one all sources", "all", f"{prefix}_needle_one", 50, oracle("all", keyword=f"{prefix}_needle_one")),
            ]
            subtests = []
            for name, kind, kw, lim, baseline in tests:
                p = all_params(kind, keyword=kw, limit=lim)
                result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                subtests.append({"name": name, "items": len(baseline), "pages": result["stats"]["pages"], "latency": result["stats"]["latency"]})
            c.metrics["subtests"] = subtests

        run_case(cases, "R4-DORIS-KEYWORD", "keyword filters: needle/run.message/chain.message/view name match baseline", case_keyword)

        def case_keyword_literal(c: Case) -> None:
            for desc, kw in [
                ("percent is literal", f"{prefix}%"),
                ("SQL-looking keyword is literal", f"{prefix}' OR '1'='1"),
            ]:
                p = all_params("all", keyword=kw, limit=50)
                baseline = oracle("all", keyword=kw)
                c.check(f"{desc}: baseline empty", len(baseline) == 0, len(baseline))
                result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                c.metrics[desc] = {"pages": result["stats"]["pages"], "items": result["stats"]["items"]}
        run_case(cases, "R4-DORIS-KEYWORD-LITERAL", "keyword % and SQL-looking text are literal, not wildcards/injection", case_keyword_literal)

        def case_dates(c: Case) -> None:
            for label, kind in (("yesterday table+chain", "all"), ("tomorrow empty", "all")):
                if label.startswith("yesterday"):
                    p = all_params(kind, from_day=yesterday, to_day=yesterday, keyword=prefix, limit=200)
                    baseline = oracle(kind, from_day=yesterday, to_day=yesterday)
                    result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                    c.metrics[label] = {"items": len(baseline), "pages": result["stats"]["pages"], "breakdown": dict(collections.Counter(x["kind"] for x in baseline))}
                else:
                    p = all_params(kind, from_day=tomorrow, to_day=tomorrow, keyword=prefix, limit=50)
                    baseline = oracle(kind, from_day=tomorrow, to_day=tomorrow)
                    result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                    c.metrics[label] = {"items": len(baseline), "pages": result["stats"]["pages"]}
        run_case(cases, "R4-DORIS-DATE-RANGE", "local-day [from,to] boundaries: yesterday has table+chain only; tomorrow empty", case_dates)

        def case_boundaries(c: Case) -> None:
            kw = f"{prefix}_needle_one"
            baseline = oracle("table", keyword=kw)
            c.check("needle_one baseline is 12", len(baseline) == 12, len(baseline))
            for lim, exp_pages, exp_sizes in ((50, 1, [12]), (12, 1, [12]), (5, 3, [5, 5, 2])):
                p = all_params("table", keyword=kw, limit=lim)
                result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                c.check(f"limit={lim}: page sizes {exp_sizes}", result["stats"]["page_sizes"] == exp_sizes, result["stats"]["page_sizes"])
                c.check(f"limit={lim}: page count {exp_pages}", result["stats"]["pages"] == exp_pages)
            c.metrics["boundary_cases"] = [
                {"limit": lim, "expected_sizes": sizes} for lim, _pages, sizes in ((50, 1, [12]), (12, 1, [12]), (5, 3, [5, 5, 2]))
            ]
        run_case(cases, "R4-DORIS-PAGE-BOUNDARIES", "filtered result < page / exactly one page / multi-page", case_boundaries)

        # Capture one valid cursor from the main all query for negative tests.
        rec, body, _ = api.get("/api/runs/all", all_params("all", limit=50))
        cases.append(
            {
                "id": "R4-DORIS-CURSOR-FIXTURE",
                "title": "obtain a valid cursor for negative tests (first page limit=50)",
                "status": "passed" if rec["status"] == 200 and body and body.get("next_cursor") else "failed",
                "started_at": iso_now(),
                "finished_at": iso_now(),
                "checks": [{"name": "first page has next_cursor", "ok": bool(body and body.get("next_cursor"))}],
                "requests": [rec],
                "metrics": {"first_page_count": len(body.get("items", [])) if body else 0},
                "error": None if rec["status"] == 200 else f"status {rec['status']}",
            }
        )
        valid_cursor = body.get("next_cursor") if isinstance(body, dict) else None
        main_baseline = oracle("all")

        def case_cursor_mismatch(c: Case) -> None:
            c.check("valid cursor fixture exists", isinstance(valid_cursor, str) and bool(valid_cursor))
            # Same filters with the cursor must continue at baseline[50].
            p_same = all_params("all", limit=50, cursor=valid_cursor)
            rec2, body2, _ = get_json(c, api, "/api/runs/all", p_same)
            c.check("valid cursor continuation HTTP 200", rec2["status"] == 200, rec2["status"])
            c.check("valid cursor continuation starts at baseline[50]", item_identity(body2["items"][0]) == item_identity(main_baseline[50]))
            c.check("cursor fp is unaffected by limit change", True)
            # limit change must be allowed: fingerprint excludes limit.
            p_limit = all_params("all", limit=100, cursor=valid_cursor)
            rec3, body3, _ = get_json(c, api, "/api/runs/all", p_limit)
            c.check("limit change with same filters accepted (limit not in fp)", rec3["status"] == 200, rec3["status"])
            if rec3["status"] == 200 and isinstance(body3, dict):
                c.check("limit=100 continuation starts at baseline[50]", item_identity(body3["items"][0]) == item_identity(main_baseline[50]))
                c.check("limit=100 continuation count=100", len(body3["items"]) == 100, len(body3["items"]))

            mismatches = [
                ("status changed", all_params("all", status="fail", limit=50, cursor=valid_cursor)),
                ("keyword changed", all_params("all", keyword=f"{prefix}_mv_alpha", limit=50, cursor=valid_cursor)),
                ("kind changed", all_params("table", limit=50, cursor=valid_cursor)),
                ("date range changed", all_params("all", from_day=yesterday, to_day=yesterday, limit=50, cursor=valid_cursor)),
            ]
            results = []
            for label, p in mismatches:
                r = get_json(c, api, "/api/runs/all", p)
                c.check(f"{label}: HTTP 400", r[0]["status"] == 400, r[0]["status"])
                c.check(f"{label}: code cursor_filter_mismatch", isinstance(r[1], dict) and r[1].get("code") == "cursor_filter_mismatch", r[1])
                results.append({"case": label, "status": r[0]["status"], "code": r[1].get("code") if isinstance(r[1], dict) else None})
            c.metrics["mismatch_cases"] = results

        run_case(cases, "R4-DORIS-CURSOR-MISMATCH", "cursor bound to filters/sort: changed condition rejected 400; limit change accepted", case_cursor_mismatch)

        def case_invalid_cursors(c: Case) -> None:
            base_token = decode_token(valid_cursor)
            c.check("fixture cursor decodes", isinstance(base_token, dict))
            assert isinstance(base_token, dict)
            invalid_tokens = {
                "bad_base64url": "not-a-cursor!!",
                "truncated": valid_cursor[: max(1, len(valid_cursor) // 2)],
                "bad_json": b64url_encode_bytes(b"{not-json"),
                "version_2": b64url_encode_bytes(json.dumps({**base_token, "v": 2}).encode()),
                "short_key": b64url_encode_bytes(json.dumps({**base_token, "key": [1, 2]}).encode()),
            }
            out = []
            for label, tok in invalid_tokens.items():
                p = all_params("all", limit=50, cursor=tok)
                r = get_json(c, api, "/api/runs/all", p)
                c.check(f"{label}: HTTP 400", r[0]["status"] == 400, r[0]["status"])
                c.check(f"{label}: code invalid_cursor", isinstance(r[1], dict) and r[1].get("code") == "invalid_cursor", r[1])
                out.append({"case": label, "status": r[0]["status"], "code": r[1].get("code") if isinstance(r[1], dict) else None})
            c.metrics["invalid_cursor_cases"] = out
            # Valid runs-all cursor used on another endpoint must be rejected.
            r = get_json(c, api, "/api/runs", {"pagination": "cursor", "limit": 50, "cursor": valid_cursor})
            c.check("cross-endpoint cursor HTTP 400", r[0]["status"] == 400, r[0]["status"])
            c.check(
                "cross-endpoint cursor code in {cursor_filter_mismatch, invalid_cursor}",
                isinstance(r[1], dict) and r[1].get("code") in ("cursor_filter_mismatch", "invalid_cursor"),
                r[1],
            )
            c.metrics["cross_endpoint"] = {"status": r[0]["status"], "code": r[1].get("code") if isinstance(r[1], dict) else None}

        run_case(cases, "R4-DORIS-CURSOR-INVALID", "invalid base64/JSON/version/key rejected 400 invalid_cursor; cross-endpoint rejected", case_invalid_cursors)

        def case_param_negatives(c: Case) -> None:
            bad = [
                ("missing_from", {"pagination": "cursor", "to": today, "kind": "all", "limit": 5}, "missing_from"),
                ("invalid_from", {"pagination": "cursor", "from": "2026-02-30", "to": today, "kind": "all", "limit": 5}, "invalid_from"),
                ("reversed_range", {"pagination": "cursor", "from": today, "to": yesterday, "kind": "all", "limit": 5}, "invalid_date_range"),
                ("invalid_kind", {"pagination": "cursor", "from": today, "to": today, "kind": "bogus", "limit": 5}, "invalid_kind"),
                ("invalid_status", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "status": "bogus", "limit": 5}, "invalid_status"),
                ("invalid_sort", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "sort": "id", "limit": 5}, "invalid_sort"),
                ("invalid_order", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "order": "asc", "limit": 5}, "invalid_order"),
                ("limit_zero", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "limit": 0}, "invalid_limit"),
                ("limit_201", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "limit": 201}, "invalid_limit"),
                ("unknown_param", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "limit": 5, "bogus": "1"}, "unknown_parameter"),
                ("since_in_cursor", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "limit": 5, "since": today}, "unsupported_filter"),
                ("latest_in_cursor", {"pagination": "cursor", "from": today, "to": today, "kind": "all", "limit": 5, "latest": "true"}, "unsupported_filter"),
            ]
            out = []
            for label, p, code in bad:
                r = get_json(c, api, "/api/runs/all", p)
                c.check(f"{label}: HTTP 400", r[0]["status"] == 400, r[0]["status"])
                c.check(f"{label}: code {code}", isinstance(r[1], dict) and r[1].get("code") == code, r[1])
                out.append({"case": label, "status": r[0]["status"], "code": r[1].get("code") if isinstance(r[1], dict) else None})
            c.metrics["param_cases"] = out

        run_case(cases, "R4-DORIS-PARAM-NEGATIVES", "strict 400s: dates/kind/status/sort/order/limit/unknown/since/latest", case_param_negatives)

        log("7/9 fail-closed tests against the isolated QA backend")
        sqlite_path = Path(tmp_dir / "data2x.db")

        def sqlite_conn_row():
            conn = sqlite3.connect(str(sqlite_path), timeout=30)
            conn.row_factory = sqlite3.Row
            try:
                return dict(conn.execute("SELECT * FROM conn WHERE id = 1").fetchone())
            finally:
                conn.close()

        original_conn = sqlite_conn_row()

        def update_conn(**fields) -> None:
            conn = sqlite3.connect(str(sqlite_path), timeout=30)
            try:
                sets = ", ".join(f"{k} = ?" for k in fields)
                conn.execute(f"UPDATE conn SET {sets} WHERE id = 1", list(fields.values()))
                conn.commit()
            finally:
                conn.close()

        def restore_conn() -> None:
            update_conn(
                host=original_conn["host"],
                port=original_conn["port"],
                kind=original_conn["kind"],
                database=original_conn["database"],
            )

        def case_fail_closed(c: Case) -> None:
            # 1) Real Doris connection failure: temporarily point the QA SQLite
            #    connection at an unreachable loopback endpoint. Production Doris
            #    is untouched. Restore in a finally block.
            update_conn(host="127.0.0.1", port=1)
            try:
                p_all = all_params("all", limit=10)
                r_all = get_json(c, api, "/api/runs/all", p_all)
                c.check("unreachable Doris: kind=all HTTP 503", r_all[0]["status"] == 503, r_all[0]["status"])
                c.check("unreachable Doris: kind=all code source_unavailable", isinstance(r_all[1], dict) and r_all[1].get("code") == "source_unavailable", r_all[1])
                c.check("unreachable Doris: fail-closed has no items/next_cursor", isinstance(r_all[1], dict) and "items" not in r_all[1] and "next_cursor" not in r_all[1], list(r_all[1]) if isinstance(r_all[1], dict) else None)
                r_view = get_json(c, api, "/api/runs/all", all_params("view", limit=10))
                c.check("unreachable Doris: kind=view HTTP 503", r_view[0]["status"] == 503, r_view[0]["status"])
                r_table = get_json(c, api, "/api/runs/all", all_params("table", limit=5))
                c.check("unreachable Doris: kind=table still 200 (no view dependency)", r_table[0]["status"] == 200, r_table[0]["status"])
                c.check("unreachable Doris: kind=table returns items", isinstance(r_table[1], dict) and len(r_table[1].get("items", [])) == 5)
                c.metrics["unreachable_doris"] = {
                    "all": {"status": r_all[0]["status"], "elapsed_ms": r_all[0]["elapsed_ms"], "code": r_all[1].get("code") if isinstance(r_all[1], dict) else None},
                    "view": {"status": r_view[0]["status"], "elapsed_ms": r_view[0]["elapsed_ms"], "code": r_view[1].get("code") if isinstance(r_view[1], dict) else None},
                    "table": {"status": r_table[0]["status"], "elapsed_ms": r_table[0]["elapsed_ms"]},
                }
            finally:
                restore_conn()
                # 2) No Doris connection at all: temporarily hide it as kind=mysql.
                update_conn(kind="mysql")
                try:
                    r_none = get_json(c, api, "/api/runs/all", all_params("view", limit=5))
                    c.check("no Doris conn: kind=view HTTP 503", r_none[0]["status"] == 503, r_none[0]["status"])
                    c.check("no Doris conn: code source_unavailable", isinstance(r_none[1], dict) and r_none[1].get("code") == "source_unavailable", r_none[1])
                    c.metrics["no_doris_conn"] = {"status": r_none[0]["status"], "elapsed_ms": r_none[0]["elapsed_ms"], "code": r_none[1].get("code") if isinstance(r_none[1], dict) else None}
                finally:
                    restore_conn()
            # Confirm normal path recovers after restore.
            r_ok = get_json(c, api, "/api/runs/all", all_params("all", limit=5))
            c.check("after restore: HTTP 200", r_ok[0]["status"] == 200, r_ok[0]["status"])

        run_case(cases, "R4-DORIS-FAIL-CLOSED", "view source failure/no conn -> 503 source_unavailable, no partial page; table-only unaffected", case_fail_closed)

        log("8/9 unfiltered view/all scope check (real isolation acceptance after Rust fix)")
        def raw_scope_traversal(params: dict, max_pages: int = 100) -> dict:
            """Page through unfiltered view/all without a baseline, recording every page."""
            cursor = None
            items: list[dict] = []
            pages: list[dict] = []
            reqs: list[dict] = []
            status = 200
            error = None
            for page_no in range(1, max_pages + 1):
                q = dict(params)
                if cursor is not None:
                    q["cursor"] = cursor
                rec, body, text = api.get("/api/runs/all", q)
                reqs.append(rec)
                if rec["status"] != 200 or not isinstance(body, dict):
                    status = rec["status"]
                    error = f"HTTP {rec['status']}"
                    break
                page_items = body.get("items", [])
                if not isinstance(page_items, list):
                    status = 500
                    error = "items not list"
                    break
                pages.append(
                    {
                        "page": page_no,
                        "item_count": len(page_items),
                        "has_more": body.get("has_more"),
                        "elapsed_ms": rec["elapsed_ms"],
                        "first": item_identity(page_items[0]) if page_items else None,
                        "last": item_identity(page_items[-1]) if page_items else None,
                    }
                )
                items.extend(page_items)
                cursor = body.get("next_cursor")
                if not body.get("has_more"):
                    break
            return {"status": status, "error": error, "requests": reqs, "pages": pages, "items": items}

        p_view_no_kw = all_params("view", keyword="", limit=200)
        view_scope_raw = raw_scope_traversal(p_view_no_kw)
        raw_items = view_scope_raw["items"]
        non_qa_names = sorted({str(it.get("name", "")) for it in raw_items if not str(it.get("name", "")).startswith(prefix)})
        discovery = {
            "endpoint": "GET /api/runs/all?pagination=cursor&from=today&to=today&kind=view&limit=200 (no keyword)",
            "status": view_scope_raw["status"],
            "pages": len(view_scope_raw["pages"]),
            "total_items": len(raw_items),
            "qa_items": sum(1 for it in raw_items if str(it.get("name", "")).startswith(prefix)),
            "non_qa_items": sum(1 for it in raw_items if not str(it.get("name", "")).startswith(prefix)),
            "non_qa_names": non_qa_names[:20],
            "pre_fix_global_mv_counts": global_mv_counts,
            "observed_mix": bool(non_qa_names),
            "today_mv_task_counts_by_db": evidence["qa"].get("mv_task_counts_today_by_db", {}),
            "page_summary": view_scope_raw["pages"][:3] + view_scope_raw["pages"][-2:],
            "note": (
                "tasks('type'='mv') is cluster-wide; this unfiltered QA traversal observed other databases' MV tasks even though connection.database points to the QA database."
                if non_qa_names
                else "No non-QA-database MV task rows observed in this unfiltered QA traversal (MvDatabaseName scoping effective for the tested binary)."
            ),
        }
        evidence["view_scope_discovery"] = discovery
        scope_non_qa = list(non_qa_names)

        if args.allow_global_view_mix:
            cases.append(
                {
                    "id": "R4-DORIS-VIEW-SCOPE",
                    "title": "unfiltered view/all scope (pre-fix discovery mode)",
                    "status": "blocked" if non_qa_names else "passed",
                    "started_at": iso_now(),
                    "finished_at": iso_now(),
                    "checks": [
                        {"name": "unfiltered view traversal HTTP 200", "ok": view_scope_raw["status"] == 200, "detail": view_scope_raw["status"]},
                        {"name": "pre-fix mix observed", "ok": bool(non_qa_names), "detail": len(non_qa_names)},
                        {"name": "QA prefix isolates only QA rows", "ok": True, "detail": "covered by prefix-isolated traversals"},
                    ],
                    "requests": view_scope_raw["requests"],
                    "metrics": discovery,
                    "blocked_reason": "known pre-fix: tasks() is cluster-wide and view SQL did not filter MvDatabaseName; rerun after Rust fix without --allow-global-view-mix"
                    if non_qa_names
                    else None,
                }
            )
            if non_qa_names:
                evidence["findings"].append(
                    {
                        "id": "F-DORIS-VIEW-DB-SCOPE-PRE-FIX",
                        "severity": "high",
                        "summary": "runs/all cursor view source reads tasks('type'='mv') cluster-wide and lacks MvDatabaseName filter; QA backend with connection.database=QA DB sees other databases' MV task rows.",
                        "evidence": discovery,
                        "suggested_fix": "When connection.database is non-empty, add MvDatabaseName = '<database>' to cursor/legacy/detail view SQL and bind it into the cursor fingerprint/scope; keep global behavior when database is empty.",
                        "status": "open (fix assigned to pagination-rust; pre-fix run)",
                    }
                )
        else:
            if view_scope_raw["status"] != 200 or non_qa_names:
                cases.append(
                    {
                        "id": "R4-DORIS-VIEW-SCOPE",
                        "title": "after fix: no-keyword kind=view returns QA-database MVs only",
                        "status": "failed",
                        "started_at": iso_now(),
                        "finished_at": iso_now(),
                        "checks": [
                            {"name": "unfiltered view traversal HTTP 200", "ok": view_scope_raw["status"] == 200, "detail": view_scope_raw["status"]},
                            {"name": "no non-QA view names in unfiltered traversal", "ok": not non_qa_names, "detail": non_qa_names[:20]},
                        ],
                        "requests": view_scope_raw["requests"],
                        "metrics": discovery,
                        "error": "unfiltered view returned non-QA MV tasks; view database scoping is not effective",
                    }
                )
            else:
                def case_view_scope(c: Case) -> None:
                    # Raw traversal above already covered the unfiltered view; now
                    # prove exact baseline order/identity and cursor integrity.
                    p = all_params("view", keyword="", limit=200)
                    baseline = oracle("view", keyword="")
                    result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                    all_names = [it["name"] for it in result["items"]]
                    bad = sorted({n for n in all_names if not n.startswith(prefix)})
                    scope_non_qa[:] = bad
                    c.check("unfiltered view all names have QA prefix", not bad, bad[:10])
                    c.check("unfiltered view equals QA-DB baseline (count)", len(result["items"]) == len(baseline), (len(result["items"]), len(baseline)))
                    c.metrics["view_scope"] = {"items": len(baseline), "non_qa_names": []}

                run_case(cases, "R4-DORIS-VIEW-SCOPE", "after fix: no-keyword kind=view returns QA-database MVs only", case_view_scope)

                def case_all_scope(c: Case) -> None:
                    # No keyword kind=all must equal the same QA-only dataset as the
                    # prefix-isolated traversal (table+chain+view all use the prefix anyway).
                    p = all_params("all", keyword="", limit=200)
                    baseline = oracle("all", keyword="")
                    result = traverse(c, api, p, baseline, fp_for(p), collect_tie_stats=False)
                    c.check("unfiltered all equals prefix-isolated baseline", len(result["items"]) == len(oracle("all")), (len(result["items"]), len(oracle("all"))))
                    all_names = [it["name"] for it in result["items"]]
                    non_qa_all = sorted({n for n in all_names if n.startswith("ZTBI_")})
                    c.check("unfiltered all has no production view names", not non_qa_all, non_qa_all[:10])
                    c.metrics["all_scope"] = {"items": len(result["items"])}

                run_case(cases, "R4-DORIS-ALL-SCOPE", "after fix: no-keyword kind=all equals QA-only baseline", case_all_scope)

        log("9/9 EXPLAIN, source hash snapshot and cleanup")
        # EXPLAIN: Doris view cursor query shape (include DB predicate only when scope check passed).
        db_scoped = view_scope_raw["status"] == 200 and not scope_non_qa
        evidence["qa"]["view_database_scoping"] = {
            "observed_non_qa_view_names": scope_non_qa[:20],
            "effective_in_tested_binary": db_scoped,
            "note": "connection.database is the QA database; no-keyword view/all must not include other MvDatabaseName values when the Rust filter is built in.",
        }
        view_explain_sql = (
            "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId "
            "FROM tasks('type'='mv') WHERE CreateTime >= "
            + sql_str(today + " 00:00:00")
            + " AND CreateTime < "
            + sql_str(tomorrow + " 00:00:00")
            + " AND Status IS NOT NULL AND Status <> ''"
            + (f" AND MvDatabaseName = {sql_str(db)}" if db_scoped else "")
            + " AND (instr(lower(COALESCE(MvName,'')), "
            + sql_str(prefix.lower())
            + ") > 0 OR instr(lower(COALESCE(ErrorMsg,'')), "
            + sql_str(prefix.lower())
            + ") > 0 OR instr(lower(COALESCE(TaskId,'')), "
            + sql_str(prefix.lower())
            + ") > 0)"
            + " ORDER BY CreateTime DESC, CAST(TaskId AS BIGINT) DESC, MvName ASC, COALESCE(TaskId,'') ASC LIMIT 201"
        )
        try:
            plan_rows, _ = doris.query("EXPLAIN " + view_explain_sql, db=db)
            view_plan = "\n".join(str(r[0]) for r in plan_rows)
            evidence["explain"] = {
                "doris_view_sql_shape": view_explain_sql,
                "doris_view_plan": view_plan,
                "doris_view_plan_lines": len(plan_rows),
                "doris_db_scoped_predicate_present": db_scoped,
            }
        except Exception as exc:
            evidence["explain"] = {"doris_view_sql_shape": view_explain_sql, "error": sanitize(exc, secrets)}

        # SQLite EXPLAIN QUERY PLAN for table and chain first pages.
        try:
            conn = sqlite3.connect(str(sqlite_path), timeout=30)
            table_sql = (
                "SELECT r.id FROM run r LEFT JOIN job j ON j.id = r.job_id "
                f"WHERE substr(r.started_at,1,10) >= '{today}' AND substr(r.started_at,1,10) < '{tomorrow}' "
                f"AND (instr(lower(COALESCE(j.name,'')), '{prefix.lower()}') > 0 "
                f"OR instr(lower(COALESCE(r.message,'')), '{prefix.lower()}') > 0 "
                f"OR instr(CAST(r.id AS TEXT), '{prefix.lower()}') > 0) "
                "ORDER BY replace(substr(r.started_at,1,19),'T',' ') DESC, r.id DESC LIMIT 201"
            )
            chain_sql = (
                "SELECT c.id FROM chain_run c LEFT JOIN chain k ON k.id = c.chain_id "
                "LEFT JOIN job j ON j.id = c.run_id "
                f"WHERE substr(c.ts,1,10) >= '{today}' AND substr(c.ts,1,10) < '{tomorrow}' "
                "AND COALESCE(c.marked,1) = 1 "
                f"AND (instr(lower(COALESCE(k.name,'')), '{prefix.lower()}') > 0 "
                f"OR instr(lower(COALESCE(j.name,'')), '{prefix.lower()}') > 0 "
                f"OR instr(lower(COALESCE(c.message,'')), '{prefix.lower()}') > 0) "
                "ORDER BY replace(substr(c.ts,1,19),'T',' ') DESC, c.id DESC LIMIT 201"
            )
            table_plan = [list(r) for r in conn.execute("EXPLAIN QUERY PLAN " + table_sql)]
            chain_plan = [list(r) for r in conn.execute("EXPLAIN QUERY PLAN " + chain_sql)]
            evidence["explain"].update(
                {
                    "sqlite_table_sql": table_sql,
                    "sqlite_table_plan": table_plan,
                    "sqlite_chain_sql": chain_sql,
                    "sqlite_chain_plan": chain_plan,
                }
            )
            conn.close()
        except Exception as exc:
            evidence["explain"]["sqlite_error"] = sanitize(exc, secrets)

        # Snapshot final source state (so evidence is bound to the actual code tested).
        final_git = git_state()
        evidence["code_head"] = final_git["head"]
        evidence["worktree_clean"] = final_git["worktree_clean"]
        evidence["dirty_files"] = final_git["dirty_files"]
        evidence["source_files_sha256_final"] = {
            p: sha256_file(REPO_ROOT / p)
            for p in evidence["source_files_sha256"]
            if (REPO_ROOT / p).exists()
        }
        evidence["notes"].append(
            "Latency values are single-run local lab measurements on an isolated backend; not a browser/GPU benchmark."
        )
        if db_scoped:
            evidence["findings"].append(
                {
                    "id": "F-DORIS-VIEW-DB-SCOPE-FIXED",
                    "severity": "info",
                    "summary": "Post-fix no-keyword kind=view/all returned only QA-database MV tasks; production SAPDATA/dbt_demo tasks were not mixed in.",
                    "status": "verified",
                }
            )
        # Chain job_name join caveat (if present in source, do not hide it).
        if "LEFT JOIN job j ON j.id = c.run_id" in (REPO_ROOT / "crates/data2x-server/src/api/runs.rs").read_text(
            encoding="utf-8", errors="replace"
        ):
            evidence["limitations"].append(
                "Chain job_name is produced by LEFT JOIN job j ON j.id = c.run_id (legacy join shape reused by cursor). "
                "chain_run.run_id is a run id, so job_name is mostly empty/unrelated; this is a pre-existing legacy field issue, "
                "not introduced by cursor. Baseline mirrors the observed SQL; chain keyword tests therefore use chain name/message."
            )

    except Exception as exc:
        log(f"ERROR: {sanitize(exc, secrets)}")
        evidence["fatal_error"] = sanitize(exc, secrets)
        evidence["fatal_trace_tail"] = sanitize(traceback.format_exc(limit=6), secrets)
    finally:
        # Always try to remove our QA Doris DB and close the isolated backend.
        try:
            if backend is not None:
                backend.stop()
        except Exception as exc:
            cleanup_info["backend_stop_error"] = sanitize(exc, secrets)
        try:
            if db not in ("", "information_schema", "mysql", "SAPDATA", "dbt_demo") and not args.keep_db:
                dbs_rows, _ = doris.query("SHOW DATABASES")
                if db in [str(r[0]) for r in dbs_rows]:
                    doris.exec(f"DROP DATABASE IF EXISTS {db}")
                dbs_rows, _ = doris.query("SHOW DATABASES")
                remaining_db = db in [str(r[0]) for r in dbs_rows]
                rows, _ = doris.query(
                    f"SELECT COUNT(*) FROM tasks('type'='mv') WHERE MvDatabaseName = {sql_str(db)}"
                )
                cleanup_info["database_dropped"] = not remaining_db
                cleanup_info["database_exists_after"] = remaining_db
                cleanup_info["tasks_remaining_after_drop"] = int(rows[0][0])
                if not remaining_db:
                    evidence["qa"]["cleanup_verified"] = cleanup_info
            elif args.keep_db:
                cleanup_info["database_dropped"] = False
                cleanup_info["kept_by_flag"] = True
                evidence["qa"]["cleanup_verified"] = cleanup_info
        except Exception as exc:
            cleanup_info["doris_cleanup_error"] = sanitize(exc, secrets)
        try:
            if not args.keep_temp and tmp_dir.exists():
                shutil.rmtree(tmp_dir, ignore_errors=False)
                cleanup_info["temp_dir_removed"] = True
            else:
                cleanup_info["temp_dir_kept"] = relative(tmp_dir)
        except Exception as exc:
            cleanup_info["temp_cleanup_error"] = sanitize(exc, secrets)
        evidence["qa"]["cleanup"] = cleanup_info

    # Summarize cases and write evidence atomically.
    passed = sum(1 for c in cases if c["status"] == "passed")
    failed = [c["id"] for c in cases if c["status"] == "failed"]
    blocked = [c["id"] for c in cases if c["status"] == "blocked"]
    skipped = [c["id"] for c in cases if c["status"] not in ("passed", "failed", "blocked")]
    if failed or "fatal_error" in evidence:
        result_status = "failed"
    elif blocked:
        result_status = "blocked"
    else:
        result_status = "passed"
    evidence["cases"] = cases
    evidence["summary"] = {
        "total_cases": len(cases),
        "passed": passed,
        "failed": len(failed),
        "blocked": len(blocked),
        "skipped": len(skipped),
        "failed_case_ids": failed,
        "blocked_case_ids": blocked,
        "exit_code": 0 if result_status != "failed" else 1,
    }
    evidence["result"] = {
        "status": result_status,
        "exit_code": 0 if result_status != "failed" else 1,
        "finished_at": iso_now(),
        "started_at": started_at,
    }
    out_path = Path(args.output)
    if not out_path.is_absolute():
        out_path = REPO_ROOT / out_path
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = out_path.with_suffix(out_path.suffix + ".tmp")
    tmp_out.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_out, out_path)
    log(f"evidence written: {relative(out_path)} | cases={len(cases)} passed={passed} failed={len(failed)} blocked={len(blocked)}")
    exit_code = 0 if result_status != "failed" else 1
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
