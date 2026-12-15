#!/usr/bin/env python3
"""DATA2X 隔离环境 E2E 编排器（P3-03）。

默认只做两件事之一：
  * `--dry-run`：只做本地守卫/工具自检，打印将执行的步骤，不连任何网络、不启容器；
  * 默认：构建/启动 `scripts/e2e/docker-compose.e2e.yml` 的一次性栈（随机项目名、
    随机端口、随机口令、随机容器内 token、独立 named volume），跑场景，结束后
    `docker compose down -v` 清掉。

安全边界：
  * 自动化场景只在 127.0.0.1 的本脚本所建 compose 栈上运行；`--base-url` 只允许
    回环地址（或显式 `D2X_E2E_ALLOW_REMOTE=1` + 白名单 + 确认词，见 guard.py），
    且外部模式下会跳过一切会改动对端状态/备份目录的场景。
  * 本文件不保存任何真实凭据；测试栈口令是运行时 `secrets.token_hex` 生成的，
    只在进程内传给 docker compose 的环境变量，结束后随容器卷一起删除。
  * 真实 HANA / 生产 MySQL / 生产 Doris 4.0.8 的 TLS、SHOW GRANTS、REVOKE、
    Stream Load 等**不在本脚本自动化范围内**，见 docs/E2E.md 的“未执行清单”。

用法：
  python scripts/e2e/run_e2e.py --list
  python scripts/e2e/run_e2e.py --dry-run
  python scripts/e2e/run_e2e.py --scenarios five-roles,auth,restart,backup-restore
  python scripts/e2e/run_e2e.py --no-build --keep-up --restore-drill
  python scripts/e2e/run_e2e.py --selftest
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
COMPOSE_FILE = HERE / "docker-compose.e2e.yml"
DOCKERFILE = REPO / "Dockerfile"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import db_checks  # noqa: E402
import guard  # noqa: E402

DEFAULT_SCENARIOS = [
    "five-roles",
    "auth",
    "restart",
    "schema-migration",
    "large-lob",
    "backup-restore",
]

ROLE_PORTS = {"control": 8787, "executor": 8791, "notify": 8792, "dataapi": 8793, "modeling": 8794}
ALL_ROLES = ["control", "executor", "notify", "dataapi", "modeling"]
MYSQL_FIXTURE = {
    "host": "mysql",
    "port": 3306,
    "database": "e2e",
    "sync_user": "d2x_sync",
    "sync_password": "d2x_e2e_sync_fixture_only",  # 公开占位值，仅 compose 内网
    "ro_user": "d2x_ro",
    "ro_password": "d2x_e2e_ro_fixture_only",  # 公开占位值，仅 compose 内网
}

_UNSET = object()


# --------------------------------------------------------------------------- #
# Evidence / report
# --------------------------------------------------------------------------- #
class Evidence:
    def __init__(self, scenario: str, redactor=None):
        self.scenario = scenario
        self._redact = redactor or (lambda s: s)
        self.checks: list[dict] = []
        self.t0 = time.time()

    def _add(self, status: str, name: str, detail: str = "") -> bool:
        detail = self._redact(str(detail or ""))
        self.checks.append({"scenario": self.scenario, "status": status, "name": name, "detail": detail})
        line = f"[{status}] {self.scenario} :: {name}"
        if detail and status != "PASS":
            line += f" — {detail[:600]}"
        print(line, flush=True)
        return status == "PASS"

    def check(self, name: str, cond: bool, detail: str = "") -> bool:
        return self._add("PASS" if cond else "FAIL", name, detail)

    def fail(self, name: str, detail: str = "") -> bool:
        return self._add("FAIL", name, detail)

    def skip(self, name: str, reason: str = "") -> bool:
        return self._add("SKIP", name, reason)

    def counts(self) -> dict:
        c = {"PASS": 0, "FAIL": 0, "SKIP": 0}
        for x in self.checks:
            c[x["status"]] = c.get(x["status"], 0) + 1
        return c

    def merge(self, other: "Evidence") -> None:
        self.checks.extend(other.checks)


# --------------------------------------------------------------------------- #
# HTTP (stdlib only) — never raises on connection errors; Resp.status == 0
# --------------------------------------------------------------------------- #
class Resp:
    def __init__(self, status: int = 0, headers: dict | None = None, body: bytes = b"",
                 error: str = "", elapsed_ms: float = 0.0, sha256: str = "", bytes_read: int = 0):
        self.status = status
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}
        self.body = body
        self.error = error
        self.elapsed_ms = elapsed_ms
        self.sha256 = sha256
        self.bytes_read = bytes_read if bytes_read else len(body)

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")

    def json(self):
        try:
            return json.loads(self.body.decode("utf-8"))
        except Exception:
            return None


def http_request(method: str, url: str, *, headers: dict | None = None, body: bytes | None = None,
                 timeout: float = 30.0, stream_to: Path | None = None, chunk: int = 64 * 1024) -> Resp:
    """发一个 HTTP 请求。连接级失败不抛异常：返回 status=0、error=...。"""
    import http.client
    import urllib.parse

    t0 = time.time()
    try:
        u = urllib.parse.urlsplit(url)
        if u.scheme not in ("http", "https"):
            return Resp(error=f"unsupported scheme: {u.scheme}", elapsed_ms=(time.time() - t0) * 1000)
        cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        conn = cls(u.hostname, u.port or (443 if u.scheme == "https" else 80), timeout=timeout)
        path = u.path or "/"
        if u.query:
            path += "?" + u.query
        hdrs = {"Accept": "application/json, */*", "Connection": "close"}
        hdrs.update(headers or {})
        conn.request(method, path, body=body, headers=hdrs)
        r = conn.getresponse()
        rh = {k: v for k, v in r.getheaders()}
        if stream_to is not None:
            h = hashlib.sha256()
            n = 0
            with open(stream_to, "wb") as f:
                while True:
                    b = r.read(chunk)
                    if not b:
                        break
                    f.write(b)
                    h.update(b)
                    n += len(b)
            conn.close()
            return Resp(r.status, rh, b"", elapsed_ms=(time.time() - t0) * 1000, sha256=h.hexdigest(), bytes_read=n)
        data = r.read()
        conn.close()
        return Resp(r.status, rh, data, elapsed_ms=(time.time() - t0) * 1000)
    except Exception as e:  # noqa: BLE001 - connection errors are evidence, not crashes
        return Resp(error=f"{type(e).__name__}: {e}", elapsed_ms=(time.time() - t0) * 1000)


def api_call(base: str, method: str, path: str, *, token: str | None = None, json_body=None,
             headers: dict | None = None, timeout: float = 30.0, stream_to: Path | None = None) -> Resp:
    h = {"Accept": "application/json"}
    if token:
        h["Authorization"] = f"Bearer {token}"
    data = None
    if json_body is not None:
        data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    return http_request(method, base.rstrip("/") + path, headers=h, body=data, timeout=timeout, stream_to=stream_to)


def short_json(resp: Resp, limit: int = 400) -> str:
    try:
        j = resp.json()
        return json.dumps(j, ensure_ascii=False)[:limit]
    except Exception:
        return resp.text()[:limit]


def items_of(payload) -> list:
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for k in ("items", "backups", "list", "data", "users", "keys"):
            v = payload.get(k)
            if isinstance(v, list):
                return v
    return []


def dig(obj, keys, default=None):
    """在嵌套 JSON 里找第一个出现的 key。"""
    if isinstance(obj, dict):
        for k in keys:
            if k in obj:
                return obj[k]
        for v in obj.values():
            r = dig(v, keys, _UNSET)
            if r is not _UNSET:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = dig(v, keys, _UNSET)
            if r is not _UNSET:
                return r
    return default


def has_key(obj, key: str) -> bool:
    return dig(obj, [key], _UNSET) is not _UNSET


# --------------------------------------------------------------------------- #
# docker compose with explicit project isolation
# --------------------------------------------------------------------------- #
class E2EError(RuntimeError):
    pass


class Stack:
    def __init__(self, project: str, env: dict, redactor):
        self.project = project
        self.env = env
        self.redact = redactor

    def _cmd(self, args: list[str], profile: bool = False) -> list[str]:
        cmd = ["docker", "compose", "-p", self.project, "-f", str(COMPOSE_FILE)]
        if profile:
            cmd += ["--profile", "fixtures"]
        return cmd + args

    def run(self, args: list[str], *, timeout: int = 300, profile: bool = False,
            check: bool = True) -> subprocess.CompletedProcess:
        cmd = self._cmd(args, profile=profile)
        cp = subprocess.run(cmd, cwd=str(REPO), env=self.env, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=timeout)
        out = self.redact((cp.stdout or "") + "\n" + (cp.stderr or ""))
        if check and cp.returncode != 0:
            raise E2EError(f"命令失败({cp.returncode}): {' '.join(cmd[:7])} ...\n{out[-2000:]}")
        return subprocess.CompletedProcess(cp.args, cp.returncode, out, "")

    def up(self, services: list[str] | None = None, *, fixtures: bool = False,
           no_deps: bool = False, timeout: int = 300) -> None:
        args = ["up", "-d"]
        if no_deps:
            args.append("--no-deps")
        args += services or []
        self.run(args, timeout=timeout, profile=fixtures)

    def down(self, volumes: bool = True) -> None:
        args = ["down", "--remove-orphans"]
        if volumes:
            args.append("-v")
        self.run(args, timeout=240, profile=True, check=False)

    def restart(self, service: str) -> None:
        self.run(["restart", service], timeout=180)

    def stop(self, service: str) -> None:
        self.run(["stop", service], timeout=120, check=False)

    def container_id(self, service: str) -> str:
        cp = self.run(["ps", "-q", service], timeout=30, check=False)
        lines = [x.strip() for x in cp.stdout.splitlines() if x.strip()]
        return lines[0] if lines else ""

    def health(self, service: str) -> str:
        cid = self.container_id(service)
        if not cid:
            return "missing"
        cp = subprocess.run(
            ["docker", "inspect", "-f",
             "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", cid],
            capture_output=True, text=True, timeout=30,
        )
        return (cp.stdout or "").strip() or "unknown"

    def wait_healthy(self, services: list[str], *, timeout: int = 240) -> None:
        deadline = time.time() + timeout
        pending = list(services)
        states: dict = {}
        while time.time() < deadline:
            states = {s: self.health(s) for s in pending}
            pending = [s for s in pending if states[s] != "healthy"]
            if not pending:
                return
            time.sleep(1.5)
        raise E2EError(f"等待服务 healthy 超时({timeout}s): {states}")

    def exec(self, service: str, argv: list[str], *, timeout: int = 60,
             check: bool = True) -> str:
        cp = self.run(["exec", "-T", service] + argv, timeout=timeout, check=check)
        return cp.stdout

    def logs(self, service: str, tail: int = 500) -> str:
        cp = self.run(["logs", "--no-color", "--tail", str(tail), service], timeout=60, check=False)
        return cp.stdout or ""

    def cp_from(self, service: str, src: str, dest: Path) -> None:
        cid = self.container_id(service)
        if not cid:
            raise E2EError(f"取不到容器 id: {service}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        cp = subprocess.run(["docker", "cp", f"{cid}:{src}", str(dest)], capture_output=True,
                            text=True, encoding="utf-8", errors="replace", timeout=120)
        if cp.returncode != 0:
            raise E2EError(self.redact(f"docker cp 失败: {cp.stderr[-800:]}"))

    def cp_to(self, service: str, src: Path, dest: str) -> None:
        cid = self.container_id(service)
        if not cid:
            raise E2EError(f"取不到容器 id: {service}")
        cp = subprocess.run(["docker", "cp", str(src), f"{cid}:{dest}"], capture_output=True,
                            text=True, encoding="utf-8", errors="replace", timeout=120)
        if cp.returncode != 0:
            raise E2EError(self.redact(f"docker cp 失败: {cp.stderr[-800:]}"))

    def list_backups(self) -> list[str]:
        txt = self.exec("control", ["bash", "-c", "ls -1 /data/backups 2>/dev/null || true"], check=False)
        return [x.strip() for x in txt.splitlines() if x.strip()]

    def snapshot_db(self, local: Path) -> str:
        """把 control 的 SQLite 在线备份到宿主本地文件（优先用容器内 python sqlite3 backup）。"""
        remote_tmp = f"/tmp/e2e-snapshot-{secrets.token_hex(4)}.db"
        py = "/app/venv/bin/python"
        code = ("import sqlite3,sys;"
                "s=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True);"
                "d=sqlite3.connect(sys.argv[2]);s.backup(d);d.close();s.close()")
        last = ""
        for exe in (py, "python3", "python"):
            try:
                self.exec("control", [exe, "-c", code, "/data/data2x.db", remote_tmp], timeout=60)
                break
            except Exception as e:  # noqa: BLE001
                last = str(e)
                continue
        # 检查远端快照是否生成，否则退回直接 cp（可能漏 WAL，只作降级证据）
        chk = self.exec("control", ["bash", "-c", f"test -s {shlex.quote(remote_tmp)} && echo yes || true"],
                        check=False).strip()
        if chk != "yes":
            self.cp_from("control", "/data/data2x.db", local)
            return f"direct-cp (sqlite backup 不可用: {last[:160]})"
        self.cp_from("control", remote_tmp, local)
        self.exec("control", ["bash", "-c", f"rm -f {shlex.quote(remote_tmp)}"], check=False)
        return "sqlite3-backup"


# --------------------------------------------------------------------------- #
# Ctx
# --------------------------------------------------------------------------- #
class Ctx:
    def __init__(self, args, env: dict):
        self.args = args
        self.env = env
        self.base_url: str = args.base_url.rstrip("/") if args.base_url else ""
        self.dataapi_url: str = (args.dataapi_url.rstrip("/") if args.dataapi_url else "")
        self.stack: Stack | None = None
        self.tmp: Path = Path(tempfile.mkdtemp(prefix="d2x-e2e-"))
        self.run_id = secrets.token_hex(4)
        self.secrets: list[str] = guard.collect_secrets(env)
        for k in ("D2X_E2E_ADMIN_PASSWORD",):
            v = env.get(k)
            if v and v not in self.secrets:
                self.secrets.append(v)
        # 额外把显式凭据也纳入脱敏
        for k, v in env.items():
            if v and ("PASSWORD" in k or "TOKEN" in k or "SECRET" in k) and v not in self.secrets:
                self.secrets.append(v)

    def redact(self, text) -> str:
        return guard.redact(str(text), self.secrets)

    def admin_token(self, ev: Evidence, *, base: str | None = None) -> str | None:
        base = base or self.base_url
        user = self.args.admin_user or self.env.get("D2X_E2E_ADMIN_USER") or "admin"
        pw = self.env.get("D2X_E2E_ADMIN_PASSWORD") or ""
        if not pw:
            ev.fail("管理员登录", "没有 D2X_E2E_ADMIN_PASSWORD（拒绝对真实环境使用默认口令）")
            return None
        r = api_call(base, "POST", "/api/auth/login", json_body={"username": user, "password": pw},
                     timeout=self.args.http_timeout)
        j = r.json() if r.status == 200 else None
        tok = None
        if isinstance(j, dict):
            tok = j.get("token") or j.get("access_token")
        if not tok:
            ev.fail("管理员登录", f"HTTP {r.status} {short_json(r)}")
            return None
        return tok


# --------------------------------------------------------------------------- #
# Scenarios
# --------------------------------------------------------------------------- #
def sc_five_roles(ctx: Ctx) -> Evidence:
    ev = Evidence("five-roles", ctx.redact)
    if ctx.stack is not None:
        try:
            ctx.stack.wait_healthy(ALL_ROLES, timeout=ctx.args.wait_timeout)
        except E2EError as e:
            ev.fail("五角色全部 healthy", str(e)[:800])
            return ev
        ev.check("五角色全部处于 running/healthy", True, ",".join(ALL_ROLES))
        # 通过容器内 health 端点确认每个进程的实际角色（不只看端口通）
        for role in ("control", "executor", "notify", "dataapi", "modeling"):
            if role == "control":
                r = api_call(ctx.base_url, "GET", "/api/health", timeout=10)
            elif role == "dataapi" and ctx.dataapi_url:
                r = api_call(ctx.dataapi_url, "GET", "/api/health", timeout=10)
            else:
                port = ROLE_PORTS[role]
                cmd = (f'exec 3<>/dev/tcp/127.0.0.1/{port}; '
                       f'printf "GET /api/health HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n" >&3; cat <&3')
                txt = ctx.stack.exec(role, ["bash", "-c", cmd], check=False)
                body = txt.split("\r\n\r\n", 1)[-1].strip() if "\r\n\r\n" in txt else ""
                r = Resp(200 if '"ok":true' in body.replace(" ", "") else 0, body=body.encode())
            j = r.json() if r.status == 200 else None
            ok = isinstance(j, dict) and j.get("role") == role
            ev.check(f"角色自证 {role} 的 /api/health.role == {role}", ok,
                     f"HTTP {r.status} body={short_json(r, 200)}")
        # 控制面与数据面端口都可从宿主访问
        for label, base, expected in (("control", ctx.base_url, "control"), ("dataapi", ctx.dataapi_url, "dataapi")):
            if not base:
                ev.skip(f"{label} 宿主端口健康", "未配置 --dataapi-url")
                continue
            r = api_call(base, "GET", "/api/health", timeout=10)
            j = r.json() if r.status == 200 else None
            ev.check(f"宿主端口 {label} 健康且角色正确", isinstance(j, dict) and j.get("role") == expected,
                     f"HTTP {r.status} {short_json(r, 160)}")
    else:
        r = api_call(ctx.base_url, "GET", "/api/health", timeout=10)
        j = r.json() if r.status == 200 else None
        ev.check("外部目标 /api/health 200", r.status == 200, f"HTTP {r.status} {short_json(r, 160)}")
        if isinstance(j, dict) and j.get("role"):
            ev.check("外部目标角色为 control/all", j.get("role") in ("control", "all"), f"role={j.get('role')}")

    tok = ctx.admin_token(ev)
    if not tok:
        return ev
    r = api_call(ctx.base_url, "GET", "/api/auth/me", token=tok)
    me = r.json() if r.status == 200 else None
    ev.check("管理员 Bearer 会话可访问 /api/auth/me", r.status == 200 and isinstance(me, dict),
             f"HTTP {r.status} {short_json(r, 200)}")
    if isinstance(me, dict):
        user = me.get("user") if isinstance(me.get("user"), dict) else me
        ev.check("管理员角色为 admin", user.get("role") == "admin", f"user={json.dumps(user, ensure_ascii=False)[:200]}")

    # 未认证必须被拒
    r = api_call(ctx.base_url, "GET", "/api/connections")
    ev.check("未认证访问 /api/connections 被拒(401)", r.status == 401, f"HTTP {r.status} {short_json(r, 160)}")
    r = api_call(ctx.base_url, "GET", "/api/auth/me")
    ev.check("未认证访问 /api/auth/me 被拒(401)", r.status == 401, f"HTTP {r.status} {short_json(r, 160)}")

    # 拆分部署：dataapi 只暴露自己的管理面与 /open/*；executor 不暴露 /api/*
    if ctx.dataapi_url:
        r = api_call(ctx.dataapi_url, "GET", "/api/dataapis", token=tok)
        ev.check("dataapi 角色挂载管理面 /api/dataapis（管理员 200）", r.status == 200, f"HTTP {r.status} {short_json(r, 160)}")
        r = api_call(ctx.dataapi_url, "GET", "/api/dataapis")
        ev.check("dataapi /api/dataapis 未认证 401", r.status == 401, f"HTTP {r.status} {short_json(r, 160)}")
        r = api_call(ctx.dataapi_url, "GET", "/open")
        ev.check("dataapi 对外目录 /open 可访问（200）", r.status == 200, f"HTTP {r.status} {short_json(r, 160)}")
        r = api_call(ctx.dataapi_url, "GET", "/api/jobs", token=tok)
        ev.check("dataapi 角色不挂载 /api/jobs（404）", r.status == 404, f"HTTP {r.status}")
    if ctx.stack is not None:
        # executor 只有 internal + health：无 token 的 /api/jobs 应 404
        for role in ("executor", "notify", "modeling"):
            port = ROLE_PORTS[role]
            cmd = (f'exec 3<>/dev/tcp/127.0.0.1/{port}; '
                   f'printf "GET /api/jobs HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n" >&3; head -1 <&3')
            txt = ctx.stack.exec(role, ["bash", "-c", cmd], check=False).strip()
            ev.check(f"{role} 角色不挂载 /api/jobs（404）", " 404" in txt or txt.endswith("404"),
                     f"status_line={txt[:120]}")
        # executor 的 internal 端点无 token 必须 401/403
        cmd = ('exec 3<>/dev/tcp/127.0.0.1/8791; '
               'printf "POST /internal/notify/run HTTP/1.0\\r\\nHost: localhost\\r\\nContent-Length: 2\\r\\n\\r\\n{}" >&3; head -1 <&3')
        txt = ctx.stack.exec("executor", ["bash", "-c", cmd], check=False).strip()
        ev.check("executor /internal/* 未认证被拒(401/403)", (" 401" in txt) or (" 403" in txt),
                 f"status_line={txt[:120]}")
        # cron 唯一性：只认实现留下且可判定的启动日志；没有日志证据就 SKIP，不猜 PASS。
        markers = ("cron leader", "cron: leader", "cron 租约", "取得 cron", "cron 启动", "cron started",
                   "cron scheduler started", "cron tick", "cron 唯一")
        hits = {}
        for role in ALL_ROLES:
            logs = ctx.stack.logs(role, tail=400).lower()
            hits[role] = [m for m in markers if m in logs]
        controllers = [r for r in ALL_ROLES if r != "control" and hits[r]]
        if hits.get("control") and not controllers:
            ev.check("cron 启动/租约日志只出现在 control，其它角色无 (P1-02 弱证据)",
                     True, f"control markers={hits['control']}")
        elif not any(hits.values()):
            ev.skip("cron 唯一性（自动判定）",
                    "未捕获到约定的 cron 行使者日志；按 docs/E2E.md §P3-03 的 SQL/日志人工判据复核（不伪装 PASS）")
        else:
            ev.check("cron 启动/租约日志仅 control 角色出现", False,
                     f"hits={ {k: v for k, v in hits.items() if v} }")
    return ev


def sc_auth(ctx: Ctx) -> Evidence:
    ev = Evidence("auth", ctx.redact)
    user = "e2e_viewer_" + ctx.run_id
    pw = "D2x-E2e-Pw-" + secrets.token_hex(8)
    # 错误口令 → 401
    r = api_call(ctx.base_url, "POST", "/api/auth/login", json_body={"username": "admin", "password": "wrong-" + secrets.token_hex(6)})
    ev.check("错误口令登录被拒(401)", r.status == 401, f"HTTP {r.status} {short_json(r, 120)}")
    tok = ctx.admin_token(ev)
    if not tok:
        return ev
    r = api_call(ctx.base_url, "GET", "/api/users", token=tok)
    users = items_of(r.json()) if r.status == 200 else []
    if not users:
        r2 = api_call(ctx.base_url, "GET", "/api/users", token=tok)
        users = items_of(r2.json())
    ev.check("管理员可列出用户", r.status == 200 and len(users) >= 1, f"HTTP {r.status} count={len(users)}")

    r = api_call(ctx.base_url, "POST", "/api/users", token=tok,
                 json_body={"username": user, "password": pw, "role": "viewer", "enabled": True})
    ev.check("管理员创建 viewer 账号", r.status == 200, f"HTTP {r.status} {short_json(r, 200)}")
    r = api_call(ctx.base_url, "POST", "/api/auth/login", json_body={"username": user, "password": pw})
    j = r.json() if r.status == 200 else None
    vtok = j.get("token") if isinstance(j, dict) else None
    ev.check("viewer 登录成功并拿到会话", bool(vtok), f"HTTP {r.status} {short_json(r, 160)}")
    if vtok:
        r = api_call(ctx.base_url, "GET", "/api/auth/me", token=vtok)
        me = r.json() if r.status == 200 else {}
        u = me.get("user") if isinstance(me, dict) and isinstance(me.get("user"), dict) else me
        ev.check("viewer /api/auth/me 角色为 viewer", r.status == 200 and isinstance(u, dict) and u.get("role") == "viewer",
                 f"HTTP {r.status} {short_json(r, 200)}")
        r = api_call(ctx.base_url, "GET", "/api/users", token=vtok)
        ev.check("viewer 访问用户管理被拒(403)", r.status == 403, f"HTTP {r.status} {short_json(r, 160)}")
        r = api_call(ctx.base_url, "POST", "/api/users", token=vtok,
                     json_body={"username": user + "_x", "password": pw, "role": "viewer"})
        ev.check("viewer 创建用户被拒(403)", r.status == 403, f"HTTP {r.status} {short_json(r, 160)}")
        r = api_call(ctx.base_url, "POST", "/api/auth/logout", token=vtok, json_body={})
        ev.check("viewer 登出成功", r.status in (200, 204), f"HTTP {r.status} {short_json(r, 120)}")
        r = api_call(ctx.base_url, "GET", "/api/auth/me", token=vtok)
        ev.check("登出后旧会话 token 失效(401)", r.status == 401, f"HTTP {r.status} {short_json(r, 120)}")
    # 清理 viewer 账号
    for u in users:
        if isinstance(u, dict) and u.get("username") == user:
            rid = api_call(ctx.base_url, "DELETE", f"/api/users/{u.get('id')}", token=tok)
            ev.check("管理员删除 viewer 账号", rid.status in (200, 204), f"HTTP {rid.status} {short_json(rid, 120)}")
    return ev


class Activity:
    """后台持续打请求的探针：统计活动期间成功/失败/首错，用于“活动中重启”。"""

    def __init__(self, name: str, fn, interval: float = 0.06):
        self.name = name
        self.fn = fn
        self.interval = interval
        self.stop_evt = threading.Event()
        self.thread: threading.Thread | None = None
        self.attempts = 0
        self.failures = 0
        self.last_error = ""

    def _loop(self):
        while not self.stop_evt.is_set():
            self.attempts += 1
            try:
                ok, err = self.fn()
            except Exception as e:  # noqa: BLE001
                ok, err = False, f"{type(e).__name__}: {e}"
            if not ok:
                self.failures += 1
                self.last_error = err or self.last_error
            self.stop_evt.wait(self.interval)

    def start(self):
        self.thread = threading.Thread(target=self._loop, name=self.name, daemon=True)
        self.thread.start()

    def stop(self) -> dict:
        self.stop_evt.set()
        if self.thread:
            self.thread.join(timeout=10)
        return {"attempts": self.attempts, "failures": self.failures, "last_error": self.last_error[:200]}


def sc_restart(ctx: Ctx) -> Evidence:
    ev = Evidence("restart", ctx.redact)
    if ctx.stack is None:
        ev.skip("单角色/活动中重启", "外部 --base-url 模式不重启对端服务；仅 managed compose 栈可执行")
        return ev
    tok = ctx.admin_token(ev)
    if not tok:
        return ev
    marker = f"e2e-restart-marker-{ctx.run_id}"
    r = api_call(ctx.base_url, "POST", "/api/connections", token=tok, json_body={
        "name": marker, "kind": "mysql", "host": "127.0.0.1", "port": 1,
        "database": "e2e", "username": "e2e_marker", "password": "not-a-real-secret",
        "remark": "e2e restart marker",
    })
    ev.check("建立重启前状态（conn 标记行）", r.status == 200, f"HTTP {r.status} {short_json(r, 200)}")
    if r.status != 200:
        return ev

    def conn_has_marker() -> bool:
        rr = api_call(ctx.base_url, "GET", "/api/connections", token=tok, timeout=5)
        j = rr.json() if rr.status == 200 else None
        return isinstance(j, list) and any(isinstance(x, dict) and x.get("name") == marker for x in j)

    def wait_health(base: str, timeout: float = 90.0) -> bool:
        end = time.time() + timeout
        while time.time() < end:
            rr = api_call(base, "GET", "/api/health", timeout=3)
            if rr.status == 200:
                return True
            time.sleep(0.5)
        return False

    for role in ALL_ROLES:
        # 活动探针：control 业务读 + dataapi 健康；都不改数据，可重复打。
        ctl = Activity("ctl", lambda: (lambda x: (x.status == 200, f"HTTP {x.status} {x.error}"))(
            api_call(ctx.base_url, "GET", "/api/connections", token=tok, timeout=4)))
        da = Activity("da", lambda: (lambda x: (x.status == 200, f"HTTP {x.status} {x.error}"))(
            api_call(ctx.dataapi_url or ctx.base_url, "GET", "/api/health", timeout=4)))
        ctl.start()
        da.start()
        time.sleep(0.4)  # 让探针先有基线请求
        t0 = time.time()
        try:
            ctx.stack.restart(role)
            ctx.stack.wait_healthy([role], timeout=ctx.args.wait_timeout)
            ctl_ok = wait_health(ctx.base_url)
            da_ok = wait_health(ctx.dataapi_url or ctx.base_url)
            rec = time.time() - t0
            cs, ds = ctl.stop(), da.stop()
            ev.check(f"restart {role}: 服务恢复 healthy", True, f"recovery≈{rec:.1f}s")
            ev.check(f"restart {role}: control 恢复 200", ctl_ok, f"ctl_attempts={cs['attempts']} failures={cs['failures']}")
            ev.check(f"restart {role}: dataapi 恢复 200", da_ok, f"da_attempts={ds['attempts']} failures={ds['failures']}")
            detail = f"ctl={cs} data={ds} recovery≈{rec:.1f}s"
            if role == "control":
                ev.check(f"restart {role}: 活动期间 control 探针观察到连接中断（证明确实经过重启）",
                         cs["failures"] >= 1, detail)
            else:
                ev.check(f"restart {role}: 未重启的 control 读接口全程零失败", cs["failures"] == 0, detail)
            if role != "dataapi":
                ev.check(f"restart {role}: 未重启的 dataapi 健康探针全程零失败", ds["failures"] == 0, detail)
            else:
                ev.check(f"restart {role}: 活动期间 dataapi 探针观察到中断（证明确实经过重启）",
                         ds["failures"] >= 1, detail)
            ev.check(f"restart {role}: 重启后 conn 标记仍在（持久化未丢）", conn_has_marker())
            rr = api_call(ctx.base_url, "GET", "/api/auth/me", token=tok)
            ev.check(f"restart {role}: 重启后管理员会话仍有效（会话持久化）", rr.status == 200, f"HTTP {rr.status}")
        except Exception as e:  # noqa: BLE001
            ctl.stop()
            da.stop()
            ev.fail(f"restart {role}", f"{type(e).__name__}: {e}")
        time.sleep(0.5)

    # 依赖汇总：全部恢复后 /api/health/deps 必须为 200 且 ok=true
    end = time.time() + 45
    last = None
    while time.time() < end:
        rr = api_call(ctx.base_url, "GET", "/api/health/deps", token=tok, timeout=10)
        last = rr
        j = rr.json() if rr.status == 200 else None
        if rr.status == 200 and isinstance(j, dict) and j.get("ok") is True:
            break
        time.sleep(1.0)
    j = last.json() if last and last.status == 200 else None
    ev.check("全部角色重启后 /api/health/deps 为 200 且 ok=true",
             bool(last and last.status == 200 and isinstance(j, dict) and j.get("ok") is True),
             f"HTTP {last.status if last else '-'} {short_json(last, 300) if last else ''}")
    return ev


def _schema_summary(db_path: Path) -> dict:
    out: dict = {"ok": False, "error": ""}
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            integ = con.execute("PRAGMA integrity_check").fetchone()[0]
            out["integrity"] = integ
            out["migrations"] = [list(x) for x in con.execute(
                "SELECT version, name FROM schema_migration ORDER BY version").fetchall()]
            out["tables"] = sorted(r[0] for r in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall())
            out["run_cols"] = [r[1] for r in con.execute("PRAGMA table_info('run')").fetchall()]
            out["lease_cols"] = [r[1] for r in con.execute("PRAGMA table_info('resource_lease')").fetchall()]
            out["users"] = con.execute("SELECT COUNT(*) FROM app_user").fetchone()[0]
            out["ok"] = True
        finally:
            con.close()
    except Exception as e:  # noqa: BLE001
        out["error"] = f"{type(e).__name__}: {e}"
    return out


def sc_schema_migration(ctx: Ctx) -> Evidence:
    ev = Evidence("schema-migration", ctx.redact)
    if ctx.stack is None:
        ev.skip("五角色同时首次启动 / schema migration 竞争", "需要 managed compose 栈（fresh volume）才能验证")
        return ev
    rounds = max(1, int(ctx.env.get("D2X_E2E_MIGRATION_ROUNDS", "2") or 2))
    for i in range(1, rounds + 1):
        try:
            ctx.stack.down(volumes=True)
            # 清空卷后五角色同时起（--no-deps：不等 depends_on，制造真实并发迁移）
            ctx.stack.run(["up", "-d", "--no-deps"] + ALL_ROLES, timeout=300)
            ctx.stack.wait_healthy(ALL_ROLES, timeout=ctx.args.wait_timeout)
            ev.check(f"第 {i} 轮：fresh volume 上五角色同时启动全部 healthy", True)
            local = ctx.tmp / f"migration-round{i}.db"
            how = ctx.stack.snapshot_db(local)
            info = _schema_summary(local)
            ev.check(f"第 {i} 轮：SQLite integrity_check == ok", info.get("integrity") == "ok",
                     f"snapshot={how} integrity={info.get('integrity')} err={info.get('error')}")
            migs = info.get("migrations") or []
            versions = [m[0] for m in migs]
            ev.check(f"第 {i} 轮：schema_migration 无重复版本", len(versions) == len(set(versions)) and len(versions) >= 2,
                     f"versions={versions}")
            ev.check(f"第 {i} 轮：schema_migration 版本连续 1..N", versions == list(range(1, len(versions) + 1)),
                     f"versions={versions}")
            ev.check(f"第 {i} 轮：migration 名称无重复", len({m[1] for m in migs}) == len(migs),
                     f"names={[m[1] for m in migs]}")
            for t in ("app_user", "conn", "job", "run", "run_table", "resource_lease", "backup_log"):
                ev.check(f"第 {i} 轮：表 {t} 存在", t in (info.get("tables") or []))
            ev.check(f"第 {i} 轮：run 租约列齐全(owner/heartbeat_at/lease_until)",
                     all(c in (info.get("run_cols") or []) for c in ("owner", "heartbeat_at", "lease_until")),
                     f"run_cols={info.get('run_cols')}")
            ev.check(f"第 {i} 轮：resource_lease 列齐全(res_key/run_id/owner/lease_until/acquired_at)",
                     all(c in (info.get("lease_cols") or []) for c in ("res_key", "run_id", "owner", "lease_until", "acquired_at")),
                     f"lease_cols={info.get('lease_cols')}")
            ev.check(f"第 {i} 轮：初始管理员账号存在", (info.get("users") or 0) >= 1, f"app_user.count={info.get('users')}")
            # 新库管理员可登录
            sub_ev = Evidence(f"schema-migration/r{i}", ctx.redact)
            tok = ctx.admin_token(sub_ev)
            ev.checks.extend(sub_ev.checks)
            if not tok:
                ev.fail(f"第 {i} 轮：fresh volume 上管理员可登录", "登录失败（见上一行）")
            else:
                ev.check(f"第 {i} 轮：fresh volume 上管理员可登录", True)
        except Exception as e:  # noqa: BLE001
            ev.fail(f"第 {i} 轮：同时首次启动/迁移失败", f"{type(e).__name__}: {e}")
    return ev


def sc_large_lob(ctx: Ctx) -> Evidence:
    ev = Evidence("large-lob", ctx.redact)
    if ctx.stack is None:
        ev.skip("大 LOB/大数据响应（MySQL 夹具 + Data API 隔离环境）", "需要 managed compose 栈与 fixtures MySQL 才能执行")
        return ev
    try:
        ctx.stack.up(["mysql"], fixtures=True, timeout=300)
        ctx.stack.wait_healthy(["mysql"], timeout=ctx.args.wait_timeout)
        ev.check("fixtures MySQL 8.0 启动 healthy", True)
    except Exception as e:  # noqa: BLE001
        ev.fail("启动 fixtures MySQL", f"{type(e).__name__}: {e}")
        return ev
    tok = ctx.admin_token(ev)
    if not tok:
        return ev
    conn_name = f"e2e-mysql-fixture-{ctx.run_id}"
    r = api_call(ctx.base_url, "POST", "/api/connections", token=tok, json_body={
        "name": conn_name, "kind": "mysql", "host": MYSQL_FIXTURE["host"], "port": MYSQL_FIXTURE["port"],
        "database": MYSQL_FIXTURE["database"], "username": MYSQL_FIXTURE["sync_user"],
        "password": MYSQL_FIXTURE["sync_password"],
        "data_readonly": True, "data_ro_username": MYSQL_FIXTURE["ro_user"],
        "data_ro_password": MYSQL_FIXTURE["ro_password"],
        "remark": "E2E fixture only (public placeholder credentials)",
    })
    cj = r.json() if r.status == 200 else None
    conn_id = cj.get("id") if isinstance(cj, dict) else None
    ev.check("创建指向 fixtures MySQL 的连接（含 Data API 专属只读账号）", bool(conn_id), f"HTTP {r.status} {short_json(r, 240)}")
    if not conn_id:
        return ev
    r = api_call(ctx.base_url, "POST", f"/api/connections/{conn_id}/test", token=tok, json_body={}, timeout=60)
    tj = r.json() if r.status == 200 else None
    ev.check("连接测试通过（MySQL）", isinstance(tj, dict) and tj.get("ok") is True,
             f"HTTP {r.status} {short_json(r, 240)}")

    api_name = "e2e_lob_" + ctx.run_id
    payloads = [
        ("lob-one", "SELECT id, payload FROM e2e_lob WHERE id = 1", 8 * 1024 * 1024, 60),
        ("lob-multi", "SELECT id, payload FROM e2e_lob WHERE id IN (1, 4) ORDER BY id", 16 * 1024 * 1024, 120),
    ]
    created = []
    for suffix, sql, max_rows_bytes, tmo in payloads:
        name = api_name + "_" + suffix.replace("-", "_")
        r = api_call(ctx.base_url, "POST", "/api/dataapis", token=tok, json_body={
            "name": name, "title": f"E2E {suffix}", "sql": sql, "method": "GET", "conn_id": conn_id,
            "max_rows": 10, "timeout_secs": tmo, "cache_secs": 0, "enabled": True,
        })
        j = r.json() if r.status == 200 else None
        did = j.get("id") if isinstance(j, dict) else None
        ev.check(f"创建 Data API 定义 {name}（{suffix}）", bool(did), f"HTTP {r.status} {short_json(r, 240)}")
        if did:
            created.append((did, name, max_rows_bytes))
    # 超单字段上限：id=3 是 9 MiB，应被 P1-06 预算拒绝 413（不能把整行/整个响应读进内存后再拒）
    big_name = api_name + "_lob_too_big"
    r = api_call(ctx.base_url, "POST", "/api/dataapis", token=tok, json_body={
        "name": big_name, "title": "E2E over field budget", "sql": "SELECT id, payload FROM e2e_lob WHERE id = 3",
        "method": "GET", "conn_id": conn_id, "max_rows": 10, "timeout_secs": 120, "cache_secs": 0, "enabled": True,
    })
    j = r.json() if r.status == 200 else None
    if isinstance(j, dict) and j.get("id"):
        created.append((j["id"], big_name, 1024))
    else:
        ev.fail("创建超限 Data API 定义", f"HTTP {r.status} {short_json(r, 240)}")

    r = api_call(ctx.base_url, "POST", "/api/keys", token=tok,
                 json_body={"name": "e2e-lob-key-" + ctx.run_id, "apis": "*", "per_minute": 100000, "qps": 1000})
    kj = r.json() if r.status == 200 else None
    key = kj.get("key") if isinstance(kj, dict) else None
    ev.check("签发 Data API 密钥（明文只返回一次）", bool(key), f"HTTP {r.status} {short_json(r, 160)}")
    if not key:
        return ev
    # 错误密钥 401
    r = api_call(ctx.dataapi_url, "GET", f"/open/{created[0][1]}" if created else "/open", token="d2x_invalid_key_for_e2e", timeout=30)
    ev.check("Data API 使用无效密钥被拒(401)", r.status == 401, f"HTTP {r.status} {short_json(r, 160)}")
    for did, name, _ in created:
        if name.endswith("lob_one"):
            r = api_call(ctx.dataapi_url, "GET", f"/open/{name}", token=key, timeout=120)
            ev.check("4 MiB 单字段 LOB 经 Data API 返回 200", r.status == 200,
                     f"HTTP {r.status} bytes={len(r.body)} elapsed={r.elapsed_ms:.0f}ms {short_json(r, 200) if r.status != 200 else ''}")
            ev.check("4 MiB LOB 响应内容完整（含 4096 个连续 x）且未截断",
                     r.status == 200 and (b"x" * 4096) in r.body and len(r.body) >= 4 * 1024 * 1024,
                     f"bytes={len(r.body)}")
        elif name.endswith("lob_multi"):
            r = api_call(ctx.dataapi_url, "GET", f"/open/{name}", token=key, timeout=180)
            ev.check("多行大数据响应（~8 MiB，2×4 MiB）经 Data API 返回 200", r.status == 200,
                     f"HTTP {r.status} bytes={len(r.body)} elapsed={r.elapsed_ms:.0f}ms {short_json(r, 200) if r.status != 200 else ''}")
            ev.check("多行大数据响应大于 8 MiB 且两行都在", r.status == 200 and len(r.body) > 8 * 1024 * 1024
                     and r.body.count(b"x" * 64) >= 1 and r.body.count(b"w" * 64) >= 1,
                     f"bytes={len(r.body)}")
        elif name.endswith("lob_too_big"):
            r = api_call(ctx.dataapi_url, "GET", f"/open/{name}", token=key, timeout=120)
            txt = r.text()
            ev.check("超过单字段上限的大 LOB 被 413 拒绝（P1-06 预算生效）",
                     r.status == 413 and ("单字段上限" in txt or "过大" in txt or "too large" in txt.lower()),
                     f"HTTP {r.status} bytes={len(r.body)} {txt[:220]}")
    # 清理（保持栈可复用）；失败不影响结论
    for did, _, _ in created:
        api_call(ctx.base_url, "DELETE", f"/api/dataapis/{did}", token=tok)
    api_call(ctx.base_url, "DELETE", f"/api/connections/{conn_id}", token=tok)
    return ev


def _backup_entry_ok(entry):
    if not isinstance(entry, dict):
        return None
    if "ok" in entry:
        return bool(entry["ok"])
    if isinstance(entry.get("integrity"), str):
        return entry["integrity"] == "ok"
    if isinstance(entry.get("recovery_integrity"), str):
        return entry["recovery_integrity"] == "ok"
    return None


def _find_backup_entry(items: list, stem: str):
    for it in items:
        if not isinstance(it, dict):
            continue
        vals = [v for v in it.values() if isinstance(v, str)]
        if any(stem == v or stem in v or v.endswith(stem + ".db") for v in vals):
            return it
    return None


def _find_json_with_key(text: str, key: str):
    dec = json.JSONDecoder()
    found = []
    i = 0
    while True:
        j = text.find("{", i)
        if j < 0:
            break
        try:
            obj, end = dec.raw_decode(text, j)
            if isinstance(obj, dict) and key in obj:
                found.append(obj)
            i = end
        except Exception:  # noqa: BLE001
            i = j + 1
    return found


def sc_backup_restore(ctx: Ctx) -> Evidence:
    ev = Evidence("backup-restore", ctx.redact)
    if ctx.stack is None:
        ev.skip("备份/完整校验/下载/篡改拒绝/恢复演练", "外部 --base-url 模式会改动对端备份目录，整场景只允许脚本自管 compose 栈")
        return ev
    tok = ctx.admin_token(ev)
    if not tok:
        return ev
    marker = f"e2e-backup-marker-{ctx.run_id}"
    r = api_call(ctx.base_url, "POST", "/api/connections", token=tok, json_body={
        "name": marker, "kind": "mysql", "host": "127.0.0.1", "port": 1, "database": "e2e",
        "username": "e2e_backup", "password": "e2e-backup-placeholder",
        "data_readonly": True, "data_ro_username": "e2e_backup_ro", "data_ro_password": "e2e-ro-placeholder",
    })
    ev.check("建立含加密凭据的备份前状态（conn 标记 + data_ro_password）", r.status == 200,
             f"HTTP {r.status} {short_json(r, 200)}")
    if r.status != 200:
        return ev

    before = set(ctx.stack.list_backups())
    r = api_call(ctx.base_url, "POST", "/api/system/backup", token=tok, json_body={}, timeout=300)
    bj = r.json() if r.status == 200 else None
    ev.check("POST /api/system/backup 成功(200)", r.status == 200 and isinstance(bj, dict),
             f"HTTP {r.status} {short_json(r, 400)}")
    if r.status != 200 or not isinstance(bj, dict):
        return ev
    after = set(ctx.stack.list_backups())
    candidate = bj.get("file") or bj.get("name") or bj.get("backup")
    new_dbs = [x for x in sorted(after - before) if x.endswith(".db")]
    if isinstance(candidate, str):
        cand = candidate if candidate.endswith(".db") else candidate + ".db"
        if cand in after:
            db_name = cand
        elif new_dbs:
            db_name = new_dbs[0]
        else:
            db_name = cand
    else:
        db_name = new_dbs[0] if new_dbs else ""
    ev.check("备份在 /data/backups 生成新的 .db", bool(db_name), f"new={sorted(after - before)} file={candidate}")
    if not db_name:
        return ev
    stem = db_name[:-3] if db_name.endswith(".db") else db_name
    # 新备份响应字段：ok/recoverable/integrity（契约见 docs/E2E.md）
    ev.check("备份响应 ok=true", bj.get("ok") is True, short_json(r, 400))
    if "recoverable" in bj:
        ev.check("备份响应 recoverable=true", bj.get("recoverable") is True, short_json(r, 400))
    if "integrity" in bj:
        ev.check("备份响应 integrity == ok", bj.get("integrity") == "ok", short_json(r, 400))
    if "problems" in bj:
        ev.check("备份响应 problems 为空", not bj.get("problems"), short_json(r, 400))

    local_dir = ctx.tmp / ("backup-" + ctx.run_id)
    local_dir.mkdir(parents=True, exist_ok=True)
    files = {}
    for suffix in (".db", ".key", ".manifest.json", ".manifest.sha256"):
        dest = local_dir / (stem + suffix)
        try:
            ctx.stack.cp_from("control", f"/data/backups/{stem}{suffix}", dest)
            files[suffix] = dest
            ev.check(f"备份产物 {stem}{suffix} 存在", dest.stat().st_size > 0, f"bytes={dest.stat().st_size}")
        except Exception as e:  # noqa: BLE001
            ev.check(f"备份产物 {stem}{suffix} 存在", False, str(e)[:300])
    manifest_file = files.get(".manifest.json")
    sha_file = files.get(".manifest.sha256")
    if sha_file and manifest_file:
        txt = sha_file.read_text(encoding="utf-8", errors="replace").strip()
        m = re.match(r"^([0-9a-fA-F]{64})\s+\*?(.+)$", txt)
        actual = hashlib.sha256(manifest_file.read_bytes()).hexdigest()
        ev.check("manifest.sha256 覆盖 manifest.json（sha256sum 格式且摘要一致）",
                 bool(m) and m.group(1).lower() == actual and m.group(2).strip() in (manifest_file.name, f"./{manifest_file.name}"),
                 f"file={txt[:120]} actual={actual}")
    if manifest_file:
        try:
            mj = json.loads(manifest_file.read_text(encoding="utf-8"))
            mtxt = json.dumps(mj, ensure_ascii=False)
            db_sha = hashlib.sha256(files[".db"].read_bytes()).hexdigest() if ".db" in files else ""
            ev.check("manifest.json 记录 db 摘要（sha256 出现于 manifest）", bool(db_sha) and db_sha in mtxt,
                     f"db_sha={db_sha[:16]}... manifest_keys={list(mj)[:12] if isinstance(mj, dict) else type(mj).__name__}")
        except Exception as e:  # noqa: BLE001
            ev.fail("manifest.json 可解析", str(e)[:200])

    def verify_list():
        rr = api_call(ctx.base_url, "GET", "/api/system/backups?verify=1", token=tok, timeout=300)
        jj = rr.json() if rr.status == 200 else None
        return rr, items_of(jj), jj

    r, items, payload = verify_list()
    entry = _find_backup_entry(items, stem)
    ev.check("GET /api/system/backups?verify=1 返回该备份且完整校验 ok",
             r.status == 200 and _backup_entry_ok(entry) is True,
             f"HTTP {r.status} entry={json.dumps(entry, ensure_ascii=False)[:400] if entry else 'not-found'} payload_head={short_json(r, 200)}")

    # 下载：headers + Content-Length + 逐字节 sha256
    dl = local_dir / ("download-" + db_name)
    r = api_call(ctx.base_url, "GET", f"/api/system/backup/{db_name}", token=tok, timeout=300, stream_to=dl)
    if r.status == 200 and dl.exists():
        local_db = files.get(".db")
        exp_sha = hashlib.sha256(local_db.read_bytes()).hexdigest() if local_db and local_db.exists() else ""
        ctype = r.headers.get("content-type", "")
        cdisp = r.headers.get("content-disposition", "")
        clen = r.headers.get("content-length", "")
        ev.check("下载响应 200 且 Content-Type 为 application/octet-stream", r.status == 200 and ctype.startswith("application/octet-stream"),
                 f"HTTP {r.status} content-type={ctype}")
        ev.check("下载响应 Content-Disposition 为 attachment 且带文件名",
                 cdisp.startswith("attachment") and db_name in cdisp, cdisp[:200])
        ev.check("下载响应 Content-Length 与实际字节数一致", clen.isdigit() and int(clen) == dl.stat().st_size,
                 f"header={clen} actual={dl.stat().st_size}")
        ev.check("下载响应含 X-Content-Type-Options: nosniff 与 Cache-Control: no-store",
                 r.headers.get("x-content-type-options") == "nosniff" and "no-store" in r.headers.get("cache-control", ""),
                 f"nosniff={r.headers.get('x-content-type-options')} cache-control={r.headers.get('cache-control')}")
        ev.check("下载内容 sha256 与容器内备份 .db 逐字节一致", bool(exp_sha) and r.sha256 == exp_sha,
                 f"http={r.sha256[:16]}... local={exp_sha[:16]}... bytes={dl.stat().st_size} elapsed={r.elapsed_ms:.0f}ms")
    else:
        ev.fail("下载备份 .db", f"HTTP {r.status} bytes={r.bytes_read} {r.error} {short_json(r, 200)}")

    # 篡改 .db / .key / .manifest.json：完整校验必须变 fail；还原后必须恢复 ok
    for suffix in (".db", ".key", ".manifest.json"):
        if suffix not in files or not files[suffix].exists():
            ev.skip(f"篡改 {suffix} 后完整校验拒绝", "该产物缺失，无法做篡改演练")
            continue
        remote = f"/data/backups/{stem}{suffix}"
        try:
            ctx.stack.exec("control", ["bash", "-c", f"printf '\\nE2E-TAMPER' >> {shlex.quote(remote)}"], check=True)
            r, items, _ = verify_list()
            entry = _find_backup_entry(items, stem)
            ok = _backup_entry_ok(entry) if r.status == 200 else None
            txt = json.dumps(entry, ensure_ascii=False) if entry else ""
            ev.check(f"篡改 {suffix} 后完整校验判失败（ok=false / fail:*）",
                     r.status == 200 and ok is False and ("fail" in txt.lower() or "mismatch" in txt.lower() or "corrupt" in txt.lower()),
                     f"HTTP {r.status} entry={txt[:360]} payload={short_json(r, 160) if r.status != 200 else ''}")
        finally:
            try:
                ctx.stack.cp_to("control", files[suffix], remote)
            except Exception as e:  # noqa: BLE001
                ev.fail(f"还原 {suffix}", str(e)[:300])
        r, items, _ = verify_list()
        entry = _find_backup_entry(items, stem)
        ev.check(f"还原 {suffix} 后完整校验恢复 ok", r.status == 200 and _backup_entry_ok(entry) is True,
                 f"HTTP {r.status} entry={json.dumps(entry, ensure_ascii=False)[:280] if entry else 'not-found'}")

    # 恢复演练（默认不自动跑 host cargo test；--restore-drill 或 D2X_E2E_RESTORE_DRILL=1 才执行）
    want_drill = bool(ctx.args.restore_drill) or guard._truthy(ctx.env, "D2X_E2E_RESTORE_DRILL")
    if not want_drill:
        ev.skip("备份恢复演练（restore_drill）",
                "默认不自动跑宿主 cargo test（耗时/依赖 Rust 工具链）；加 --restore-drill 或 D2X_E2E_RESTORE_DRILL=1，"
                "或按 docs/E2E.md 人工执行：cargo test -p data2x-server engine::backup::tests::restore_drill_cli -- --ignored --nocapture")
    else:
        cargo = shutil.which("cargo")
        if not cargo:
            ev.skip("备份恢复演练（restore_drill）", "PATH 上未找到 cargo；请在具备 Rust 工具链的机器上按 docs/E2E.md 手工执行")
        else:
            try:
                copy_dir = ctx.tmp / ("backups-copy-" + ctx.run_id)
                if copy_dir.exists():
                    shutil.rmtree(copy_dir)
                ctx.stack.cp_from("control", "/data/backups", copy_dir)
                matches = list(copy_dir.rglob(stem + ".db"))
                if not matches:
                    raise E2EError(f"复制到本地的备份目录里找不到 {stem}.db: {copy_dir}")
                backups_dir = matches[0].parent
                target_dir = ctx.tmp / ("restore-target-" + ctx.run_id)
                if target_dir.exists():
                    shutil.rmtree(target_dir)
                env = dict(os.environ)
                env.update({
                    "D2X_RESTORE_BACKUP_DIR": str(backups_dir),
                    "D2X_RESTORE_BACKUP_NAME": db_name,
                    "D2X_RESTORE_TARGET_DIR": str(target_dir),
                })
                cmd = [cargo, "test", "-p", "data2x-server",
                       "engine::backup::tests::restore_drill_cli", "--", "--ignored", "--nocapture"]
                cp = subprocess.run(cmd, cwd=str(REPO), env=env, capture_output=True, text=True,
                                    encoding="utf-8", errors="replace", timeout=1800)
                out = ctx.redact((cp.stdout or "") + "\n" + (cp.stderr or ""))
                objs = _find_json_with_key(out, "verdict")
                if not objs:
                    ev.fail("备份恢复演练（restore_drill）输出可解析的 JSON", f"rc={cp.returncode} tail={out[-700:]}")
                else:
                    res = objs[-1]
                    restored = res.get("restored") or []
                    ev.check("restore_drill verdict == ok 且 ok=true",
                             res.get("verdict") == "ok" and res.get("ok") is True,
                             f"verdict={res.get('verdict')} problems={res.get('problems')}")
                    ev.check("restore_drill restored_db_integrity == ok",
                             res.get("restored_db_integrity") == "ok", str(res.get("restored_db_integrity")))
                    ev.check("restore_drill 恢复的每个产物 ok",
                             bool(restored) and all(isinstance(x, dict) and x.get("ok") is True for x in restored),
                             f"restored={[(x.get('role'), x.get('ok'), x.get('bytes')) for x in restored if isinstance(x, dict)]}")
                    ev.check("restore_drill 加密凭据已恢复且可解密（>=1 条 enc:v1:）",
                             (res.get("restored_encrypted_credentials") or 0) >= 1 and (res.get("restored_decrypted_credentials") or 0) >= 1,
                             f"encrypted={res.get('restored_encrypted_credentials')} decrypted={res.get('restored_decrypted_credentials')}")
                    ev.check("restore_drill problems 为空", not res.get("problems"), str(res.get("problems"))[:300])
            except Exception as e:  # noqa: BLE001
                ev.fail("备份恢复演练（restore_drill）", f"{type(e).__name__}: {e}")

    # 删除备份并确认下载 404（放在恢复演练之后）
    r = api_call(ctx.base_url, "DELETE", f"/api/system/backup/{db_name}", token=tok, timeout=120)
    dj = r.json() if r.status == 200 else None
    ev.check("DELETE 备份成功", r.status == 200 and isinstance(dj, dict) and dj.get("ok") is True,
             f"HTTP {r.status} {short_json(r, 200)}")
    r = api_call(ctx.base_url, "GET", f"/api/system/backup/{db_name}", token=tok, timeout=30)
    ev.check("删除后下载同备份返回 404", r.status == 404, f"HTTP {r.status} {short_json(r, 160)}")
    return ev


SCENARIOS = {
    "five-roles": ("五角色同时首次启动、角色边界、健康与 cron 证据", sc_five_roles),
    "auth": ("登录/会话/角色权限拒绝/登出失效", sc_auth),
    "restart": ("单角色逐一重启 + 活动中重启（control/dataapi 探针）", sc_restart),
    "schema-migration": ("fresh volume 五角色同时启动，并发 schema 迁移幂等/无重复", sc_schema_migration),
    "large-lob": ("MySQL 8.0 fixtures：4 MiB/8 MiB 大 LOB 响应与超限 413", sc_large_lob),
    "backup-restore": ("备份/verify=1/流式下载/篡改拒绝/可选 restore_drill/删除", sc_backup_restore),
}


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #
def _free_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def run_selftest() -> int:
    bad = 0
    for label, fn in (("guard", guard.selftest), ("db_checks", db_checks.selftest)):
        for name, ok, detail in fn():
            print(f"[{'PASS' if ok else 'FAIL'}] {label} :: {name} — {detail}")
            if not ok:
                bad += 1
    # yaml 仅用于语法自检（缺包不算失败）
    try:
        import yaml  # type: ignore
        yaml.safe_load((HERE / "docker-compose.e2e.yml").read_text(encoding="utf-8"))
        print("[PASS] yaml :: scripts/e2e/docker-compose.e2e.yml 可解析")
    except ImportError:
        print("[SKIP] yaml :: 未安装 PyYAML，跳过 compose YAML 解析")
    except Exception as e:  # noqa: BLE001
        print(f"[FAIL] yaml :: compose 解析失败: {e}")
        bad += 1
    print(f"\nselftest: {'ALL PASS' if bad == 0 else f'{bad} FAIL'}")
    return 0 if bad == 0 else 1


def build_image(image: str, env: dict, redactor) -> None:
    print(f"[build] docker build -t {image} .", flush=True)
    cp = subprocess.run(["docker", "build", "-t", image, "."], cwd=str(REPO), env=env,
                        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3600)
    if cp.returncode != 0:
        tail = redactor((cp.stdout or "") + "\n" + (cp.stderr or ""))[-2500:]
        raise E2EError(f"docker build 失败(exit {cp.returncode}):\n{tail}")


def image_exists(image: str) -> bool:
    cp = subprocess.run(["docker", "image", "inspect", image], capture_output=True, timeout=30)
    return cp.returncode == 0


def dry_run(args, env: dict) -> int:
    print("== DATA2X E2E dry-run（不会连接网络/DB、不会 docker build/up） ==")
    print(f"repo:          {REPO}")
    print(f"compose file:  {COMPOSE_FILE} (exists={COMPOSE_FILE.exists()})")
    print(f"Dockerfile:    {DOCKERFILE} (exists={DOCKERFILE.exists()})")
    print(f"scenarios:     {', '.join(args.scenarios or DEFAULT_SCENARIOS)}")
    if args.base_url:
        try:
            host = guard.assert_isolated_target(args.base_url, env)
        except guard.UnsafeTarget as e:
            print(f"[FAIL] 目标守卫拒绝: {e}")
            return 2
        print(f"mode:          external base-url={args.base_url} (host={host})")
        print("plan:          仅只读/认证类场景；restart/schema-migration/large-lob/backup-restore 将 SKIP")
    else:
        print(f"mode:          managed compose（project=data2x-e2e-<random>，端口=127.0.0.1:<random>）")
        print(f"image:         {args.image}（将执行: docker build -t {args.image} .）")
        print(f"control port:  {args.control_port or '<自动挑空闲端口>'}")
        print(f"dataapi port:  {args.dataapi_port or '<自动挑空闲端口>'}")
        print("env:           D2X_E2E_INTERNAL_TOKEN / D2X_E2E_ADMIN_PASSWORD 运行时随机生成，不落盘")
        print("commands:      docker build -t <image> .")
        print("               docker compose -p <project> -f <compose> up -d")
        print("               docker compose ... restart <role> / exec / cp / logs")
        print("               docker compose -p <project> --profile fixtures -f <compose> down -v")
        docker = shutil.which("docker")
        if docker:
            cp = subprocess.run([docker, "compose", "version"], capture_output=True, text=True, timeout=30)
            print(f"tooling:       docker={docker} compose={((cp.stdout or cp.stderr or '').strip().splitlines() or ['?'])[0]}")
        else:
            print("tooling:       未找到 docker（dry-run 不需要；真正执行请在具备 Docker Compose v2 的隔离主机上）")
        for lbl, fn in (("guard", guard.selftest), ("db_checks", db_checks.selftest)):
            res = fn()
            failed = [x for x in res if not x[1]]
            print(f"selftest {lbl}: {len(res) - len(failed)}/{len(res)} PASS" + (f" failed={[x[0] for x in failed]}" if failed else ""))
        print("注意:          真实 HANA / 生产 MySQL / Doris 4.0.8 TLS·SHOW GRANTS·REVOKE·Stream Load 不在自动化范围，见 docs/E2E.md")
        return 0
    print("dry-run OK（未执行任何场景）")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="DATA2X 隔离 E2E 编排器（P3-03）")
    ap.add_argument("--list", action="store_true", help="列出场景后退出")
    ap.add_argument("--selftest", action="store_true", help="只跑本地守卫/检查器自检")
    ap.add_argument("--dry-run", action="store_true", help="只打印计划与自检，不连网络/不启容器")
    ap.add_argument("--scenarios", default=None, help="逗号分隔场景名；默认 all（见 --list）")
    ap.add_argument("--base-url", default=os.environ.get("D2X_E2E_BASE_URL"), help="已有隔离环境 URL（仅回环，除非显式远程 opt-in）")
    ap.add_argument("--dataapi-url", default=os.environ.get("D2X_E2E_DATAAPI_URL"), help="外部目标 dataapi 地址（可选）")
    ap.add_argument("--admin-user", default=None, help="管理员用户名（默认 admin；口令只从环境变量 D2X_E2E_ADMIN_PASSWORD 读）")
    ap.add_argument("--image", default=os.environ.get("D2X_E2E_IMAGE", "data2x:e2e"))
    ap.add_argument("--control-port", type=int, default=int(os.environ.get("D2X_E2E_CONTROL_PORT", "0")) or 0)
    ap.add_argument("--dataapi-port", type=int, default=int(os.environ.get("D2X_E2E_DATAAPI_PORT", "0")) or 0)
    ap.add_argument("--no-build", action="store_true", help="跳过 docker build，直接用已有 --image")
    ap.add_argument("--keep-up", action="store_true", help="结束后保留栈（调试用；需自己 down -v）")
    ap.add_argument("--restore-drill", action="store_true", help="备份场景额外运行宿主 cargo 的 restore_drill_cli（慢）")
    ap.add_argument("--report-dir", default=str(HERE / ".artifacts"))
    ap.add_argument("--http-timeout", type=float, default=float(os.environ.get("D2X_E2E_HTTP_TIMEOUT", "60")))
    ap.add_argument("--wait-timeout", type=int, default=int(os.environ.get("D2X_E2E_WAIT_TIMEOUT", "300")))
    args = ap.parse_args(argv)

    if args.list:
        for k, (desc, _) in SCENARIOS.items():
            print(f"{k:18s} {desc}")
        return 0
    if args.selftest:
        return run_selftest()

    # 场景选择
    if args.scenarios in (None, "", "all"):
        selected = list(DEFAULT_SCENARIOS)
    else:
        selected = [x.strip() for x in args.scenarios.split(",") if x.strip()]
        unknown = [x for x in selected if x not in SCENARIOS]
        if unknown:
            print(f"未知场景: {unknown}; 可选: {list(SCENARIOS)}", file=sys.stderr)
            return 2

    # 构造运行环境（随机值只在内存/子进程环境里）
    env = dict(os.environ)
    base_url = args.base_url.rstrip("/") if args.base_url else ""
    if base_url:
        try:
            guard.assert_isolated_target(base_url, env)
        except guard.UnsafeTarget as e:
            print(f"[guard] 拒绝 --base-url: {e}", file=sys.stderr)
            return 2
        if args.dataapi_url:
            try:
                guard.assert_isolated_target(args.dataapi_url, env)
            except guard.UnsafeTarget as e:
                print(f"[guard] 拒绝 --dataapi-url: {e}", file=sys.stderr)
                return 2
        else:
            args.dataapi_url = ""
        if not env.get("D2X_E2E_ADMIN_PASSWORD"):
            print("[guard] 外部模式必须通过环境变量 D2X_E2E_ADMIN_PASSWORD 提供一次性测试管理员口令（不接受命令行/默认口令）", file=sys.stderr)
            return 2
    else:
        if args.dry_run:
            env.setdefault("D2X_E2E_INTERNAL_TOKEN", "x" * 64)
            env.setdefault("D2X_E2E_ADMIN_PASSWORD", "DryRun-Placeholder-0123456789")
        else:
            cport = args.control_port or _free_port()
            dport = args.dataapi_port or _free_port()
            args.control_port, args.dataapi_port = cport, dport
            env["D2X_E2E_CONTROL_PORT"] = str(cport)
            env["D2X_E2E_DATAAPI_PORT"] = str(dport)
            env["D2X_E2E_IMAGE"] = args.image
            env["D2X_E2E_INTERNAL_TOKEN"] = secrets.token_hex(32)  # 64 hex chars = 32 bytes >= 32
            env["D2X_E2E_ADMIN_PASSWORD"] = "D2x-E2e-Root-" + secrets.token_hex(12)
            args.base_url = f"http://127.0.0.1:{cport}"
            args.dataapi_url = f"http://127.0.0.1:{dport}"
            try:
                guard.assert_isolated_target(args.base_url, env)
            except guard.UnsafeTarget as e:
                print(f"[guard] 拒绝自动生成的地址: {e}", file=sys.stderr)
                return 2

    if args.dry_run:
        return dry_run(args, env)

    # 本地守卫自检
    bad = [x for x in guard.selftest() + db_checks.selftest() if not x[1]]
    if bad:
        print(f"[selftest] 本地守卫/检查器自检失败: {[x[0] for x in bad]}", file=sys.stderr)
        return 2

    ctx = Ctx(args, env)
    # 说明：managed 模式下 args.base_url 也被填入自动生成地址；用 base_url 局部量（用户显式输入）区分
    managed = not bool(base_url)
    if not managed:
        ctx.stack = None
    else:
        docker = shutil.which("docker")
        if not docker:
            print("[preflight] 未找到 docker；managed 模式需要 Docker + Compose v2（或改用 --base-url 指向已有隔离环境）", file=sys.stderr)
            return 2
        cv = subprocess.run(["docker", "compose", "version"], capture_output=True, text=True, timeout=30)
        if cv.returncode != 0:
            print("[preflight] docker compose v2 不可用；请安装 Docker Compose 插件", file=sys.stderr)
            return 2
        if not COMPOSE_FILE.exists():
            print(f"[preflight] 缺少 {COMPOSE_FILE}", file=sys.stderr)
            return 2
        if not DOCKERFILE.exists():
            print(f"[preflight] 缺少 {DOCKERFILE}（需要最终 Dockerfile 才能构建镜像）", file=sys.stderr)
            return 2
        project = "d2x-e2e-" + ctx.run_id
        ctx.stack = Stack(project, env, ctx.redact)
        print(f"[run] project={project} control={ctx.base_url} dataapi={ctx.dataapi_url} image={args.image} scenarios={selected}", flush=True)

    results: list[Evidence] = []
    exit_code = 0
    stop_reason = ""
    try:
        if ctx.stack is not None:
            fresh = not args.no_build
            if fresh or not image_exists(args.image):
                build_image(args.image, env, ctx.redact)
            else:
                print(f"[build] --no-build：复用已有镜像 {args.image}", flush=True)
            print("[up] 启动五角色（首次）...", flush=True)
            ctx.stack.up(ALL_ROLES, timeout=300)
            try:
                ctx.stack.wait_healthy(ALL_ROLES, timeout=args.wait_timeout)
            except E2EError as e:
                # 启动失败也要留下证据与日志尾部
                ev = Evidence("startup", ctx.redact)
                ev.fail("五角色首次启动 healthy", str(e)[:900])
                for r in ALL_ROLES:
                    tail = ctx.stack.logs(r, tail=40)
                    if tail.strip():
                        ev.fail(f"{r} 日志尾部", tail[-1200:])
                results.append(ev)
                exit_code = 1
                stop_reason = "startup failed"
        if not stop_reason:
            for name in selected:
                desc, fn = SCENARIOS[name]
                print(f"\n===== scenario: {name} — {desc} =====", flush=True)
                t0 = time.time()
                try:
                    ev = fn(ctx)
                except Exception as e:  # noqa: BLE001
                    ev = Evidence(name, ctx.redact)
                    ev.fail(f"{name} 场景异常", f"{type(e).__name__}: {e}\n{traceback.format_exc()[-900:]}")
                ev.checks.append({"scenario": name, "status": "INFO", "name": "elapsed", "detail": f"{time.time() - t0:.1f}s"})
                results.append(ev)
                c = ev.counts()
                print(f"---- {name}: PASS={c['PASS']} FAIL={c['FAIL']} SKIP={c['SKIP']} ({time.time() - t0:.1f}s) ----", flush=True)
    except KeyboardInterrupt:
        exit_code = 130
        stop_reason = "interrupted"
        print("[run] 被中断；将尝试清理隔离栈 ...", file=sys.stderr)
    finally:
        if ctx.stack is not None:
            if args.keep_up:
                print(f"[keep] 栈保留: project={ctx.stack.project}；结束后请手动：docker compose -p {ctx.stack.project} -f \"{COMPOSE_FILE}\" --profile fixtures down -v", flush=True)
            else:
                print("[down] 清理隔离栈与卷 ...", flush=True)
                try:
                    ctx.stack.down(volumes=True)
                except Exception as e:  # noqa: BLE001
                    print(f"[down] 清理失败（请手动 docker compose -p {ctx.stack.project} down -v）: {ctx.redact(str(e))[:400]}", file=sys.stderr)

    # 汇总
    total = {"PASS": 0, "FAIL": 0, "SKIP": 0}
    for ev in results:
        for k, v in ev.counts().items():
            total[k] = total.get(k, 0) + v
    if stop_reason and exit_code == 0:
        exit_code = 1
    if total.get("FAIL", 0) > 0:
        exit_code = 1

    print("\n================ E2E SUMMARY ================")
    print(f"scenarios: {selected}")
    print(f"PASS={total['PASS']} FAIL={total['FAIL']} SKIP={total['SKIP']}")
    for ev in results:
        c = ev.counts()
        print(f"  {ev.scenario:18s} PASS={c['PASS']:3d} FAIL={c['FAIL']:2d} SKIP={c['SKIP']:2d}")
    skips = [c for ev in results for c in ev.checks if c["status"] == "SKIP"]
    if skips:
        print("\n未执行/需人工或真实环境（SKIP，不算通过）：")
        for c in skips:
            print(f"  - {c['scenario']} :: {c['name']} — {c['detail'][:220]}")
    fails = [c for ev in results for c in ev.checks if c["status"] == "FAIL"]
    if fails:
        print("\n失败项：")
        for c in fails:
            print(f"  - {c['scenario']} :: {c['name']} — {c['detail'][:300]}")
    print(f"结论: {'FAILED' if exit_code else 'PASS（仅代表已执行的自动检查；SKIP 项未验证）'}")
    if not managed:
        print("注意: 外部 --base-url 模式仅执行只读/认证类检查，不代表真实 HANA/Doris/备份/重启已验证。")

    # 报告（已脱敏）
    try:
        report_dir = Path(args.report_dir)
        report_dir.mkdir(parents=True, exist_ok=True)
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        report = {
            "generated_at": ts,
            "mode": "managed-compose" if managed else "external-base-url",
            "image": args.image,
            "scenarios": selected,
            "exit_code": exit_code,
            "stop_reason": stop_reason,
            "summary": total,
            "checks": [c for ev in results for c in ev.checks],
            "environment": {
                "control": ctx.base_url,
                "dataapi": ctx.dataapi_url,
                "project": ctx.stack.project if ctx.stack else None,
                "restore_drill": bool(args.restore_drill),
            },
        }
        rp = report_dir / f"e2e-report-{ts}.json"
        rp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"报告（已脱敏）: {rp}")
    except Exception as e:  # noqa: BLE001
        print(f"[report] 写报告失败: {e}", file=sys.stderr)
    finally:
        shutil.rmtree(ctx.tmp, ignore_errors=True)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
