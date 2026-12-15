"""可在本机离线验证的断言语义：授权只读、TLS 状态、拒绝判定、SQLite 完整性。

这些函数不访问网络/数据库；E2E 脚本与 --selftest 共用同一套判定，避免
"看起来跑了" 的模糊输出：无法判定的 TLS 状态返回 unknown，由调用方记为
SKIP（而不是 PASS）。
"""
from __future__ import annotations

import os
import re
import sqlite3
import urllib.parse

# ---------------------------------------------------------------------------
# SHOW GRANTS → 只读断言
# ---------------------------------------------------------------------------
# MySQL: GRANT SELECT, SHOW VIEW ON `db`.* TO `ro`@`%`
# Doris: GRANT SELECT_PRIV ON db.* TO 'ro'@'%'
_ALLOWED_READ_PRIVS = {
    "SELECT",
    "SELECT_PRIV",
    "USAGE",
    "USAGE_PRIV",
    "SHOW VIEW",
    "SHOW_VIEW",
    "SHOW",
}
_GRANT_PREFIX_RE = re.compile(r"^\s*GRANT\s+(.+?)\s+ON\s+(.+?)\s+TO\s+", re.IGNORECASE | re.DOTALL)
_DENIAL_RE = re.compile(
    r"(access denied|permission denied|command denied|not allowed|not permitted|"
    r"insufficient privilege|no privilege|read[- ]only|readonly|"
    r"unauthori[sz]ed|forbidden|没有权限|无权限|权限不足|拒绝访问|只读|无权)",
    re.IGNORECASE,
)


def parse_grant_lines(show_grants_output: str) -> list[str]:
    """提取 SHOW GRANTS 输出中以 GRANT 开头的语句；忽略空行与告警行。"""
    lines: list[str] = []
    for raw in (show_grants_output or "").splitlines():
        line = " ".join(raw.strip().split())
        if not line:
            continue
        if re.match(r"^GRANT\b", line, re.IGNORECASE):
            lines.append(line)
    return lines


def readonly_grant_violations(show_grants_output: str) -> tuple[list[str], list[str]]:
    """返回 (grant 语句列表, 违规原因列表)。空违规 = 该账号只有只读权限。

    采用白名单：只接受 SELECT / SELECT_PRIV / USAGE / USAGE_PRIV / SHOW [VIEW]。
    任何写权限（INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/ALL/LOAD/ADMIN/GRANT OPTION/
    FILE/SUPER…）或无法解析的 GRANT 语句都算违规。至少要有 1 条 SELECT/SELECT_PRIV。
    """
    grants = parse_grant_lines(show_grants_output)
    violations: list[str] = []
    if not grants:
        return grants, ["SHOW GRANTS 输出中没有可解析的 GRANT 语句（输出为空或不是授权结果）"]
    has_select = False
    for g in grants:
        m = _GRANT_PREFIX_RE.match(g)
        if not m:
            violations.append(f"无法解析的授权语句（不能证明只读）: {g[:160]}")
            continue
        priv_part = re.sub(r"\s+", " ", m.group(1)).strip()
        parts = [p.strip().upper() for p in priv_part.split(",") if p.strip()]
        for part in parts:
            if part in _ALLOWED_READ_PRIVS:
                if part in {"SELECT", "SELECT_PRIV"}:
                    has_select = True
            else:
                violations.append(f"发现非只读/未知权限 {part!r}: {g[:160]}")
    if not has_select:
        violations.append("该账号没有任何 SELECT / SELECT_PRIV 授权（无法执行只读查询）")
    return grants, violations


# ---------------------------------------------------------------------------
# TLS 状态判定
# ---------------------------------------------------------------------------
_TLS_KEY_RE = re.compile(r"(tls|ssl|cert|verify|encrypt)", re.IGNORECASE)
_INSECURE_TEXT_RE = re.compile(
    r"(未启用|未使用|未开启|未校验|不校验|未验证|跳过.{0,4}校验|降级|明文传输|明文连接|"
    r"insecure|disabled|not enabled|not used|not verified|verification skipped|"
    r"skip(?:ped)? (?:tls|ssl|cert|verify)|plaintext|plain text|verify\s*=\s*false|tls\s*=\s*false)",
    re.IGNORECASE,
)
_VERIFIED_TEXT_RE = re.compile(
    r"(已启用|已开启|已校验|校验通过|验证通过|证书校验通过|加密连接|"
    r"tls\s*(?:enabled|active|on|ok|verified)|ssl\s*(?:enabled|active|on|ok|verified)|"
    r"verified|encrypted|in use|enabled)",
    re.IGNORECASE,
)


def _flatten(obj, prefix: str = "", key: str = ""):
    """(path, key, value) 扁平遍历；只用于读取响应中的 TLS 信号。"""
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from _flatten(v, f"{prefix}.{k}" if prefix else str(k), str(k))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from _flatten(v, f"{prefix}[{i}]", key)
    else:
        yield prefix, key, obj


def classify_tls(payload) -> tuple[str, list[str]]:
    """从 /api/connections/{id}/test 等响应里识别真实 TLS 状态。

    返回 (state, evidence)：
      verified — 响应明确表明连接用了 TLS 且（在要求校验时）校验通过；
      insecure — 响应明确表明未用 TLS / 未校验证书 / 被降级；
      unknown  — 响应里没有可判别信号，调用方必须记 SKIP 而不是 PASS。
    优先级：insecure > verified > unknown（出现任何降级信号即判 insecure）。
    """
    evidence: list[str] = []
    verified = False
    insecure = False
    for path, key, value in _flatten(payload):
        k = (key or "").lower()
        if isinstance(value, bool) and _TLS_KEY_RE.search(k):
            evidence.append(f"{path}={value}")
            if "verify" in k or k.endswith("verified"):
                if value is False:
                    insecure = True
                else:
                    verified = True
            elif any(w in k for w in ("tls", "ssl", "encrypt", "enabled", "used", "active")):
                if value is True:
                    verified = True
                else:
                    insecure = True
        elif isinstance(value, str) and len(value) <= 600 and ("tls" in value.lower() or "ssl" in value.lower() or "证书" in value or "加密" in value):
            if _INSECURE_TEXT_RE.search(value):
                insecure = True
                evidence.append(f"{path}={value[:120]!r}")
            elif _VERIFIED_TEXT_RE.search(value):
                verified = True
                evidence.append(f"{path}={value[:120]!r}")
    if insecure:
        return "insecure", evidence
    if verified:
        return "verified", evidence
    return "unknown", evidence


# ---------------------------------------------------------------------------
# 权限拒绝判定（REVOKE 后）
# ---------------------------------------------------------------------------
def is_denied(status: int, body_text: str) -> bool:
    """REVOKE 生效后，查询必须被拒绝：HTTP 401/403，或 4xx/5xx 且带权限拒绝语义。"""
    if status in (401, 403):
        return True
    if status >= 400 and _DENIAL_RE.search(body_text or ""):
        return True
    return False


def looks_like_connectivity_error(body_text: str) -> bool:
    return bool(
        re.search(
            r"(connection refused|connection reset|couldn't connect|timed out|timeout|"
            r"dns|unknown host|no route to host|连接被拒绝|连接超时|无法连接)",
            body_text or "",
            re.IGNORECASE,
        )
    )


# ---------------------------------------------------------------------------
# SQLite 完整性 / 迁移版本 / 行数
# ---------------------------------------------------------------------------
_KNOWN_TABLES = [
    "schema_migration",
    "resource_lease",
    "conn",
    "job",
    "job_table",
    "run",
    "run_table",
    "run_event",
    "app_user",
    "app_session",
    "api_key",
    "data_api",
    "backup_log",
]


def sqlite_inspect(path: str) -> dict:
    """只读打开 SQLite 文件，返回 integrity_check 结果与关键表行数。"""
    if not os.path.isfile(path):
        return {"ok": False, "integrity": f"file not found: {path}", "tables": [], "counts": {}}
    uri = "file:" + urllib.parse.quote(os.path.abspath(path), safe="/:") + "?mode=ro"
    try:
        con = sqlite3.connect(uri, uri=True, timeout=5)
    except sqlite3.Error as exc:
        return {"ok": False, "integrity": f"open failed: {exc}", "tables": [], "counts": {}}
    try:
        rows = [r[0] for r in con.execute("PRAGMA integrity_check").fetchall()]
        integrity = "ok" if rows == ["ok"] else "; ".join(str(r) for r in rows[:5])
        tables = [
            r[0]
            for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
        ]
        counts: dict[str, int] = {}
        for table in _KNOWN_TABLES:
            if table in tables:
                counts[table] = int(con.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0])
        return {"ok": integrity == "ok", "integrity": integrity, "tables": tables, "counts": counts}
    except sqlite3.Error as exc:
        return {"ok": False, "integrity": f"query failed: {exc}", "tables": [], "counts": {}}
    finally:
        con.close()


def table_exists(info: dict, table: str) -> bool:
    return table in set(info.get("tables", []))


def count_of(info: dict, table: str) -> int | None:
    return info.get("counts", {}).get(table)


# ---------------------------------------------------------------------------
# 自检
# ---------------------------------------------------------------------------
def selftest() -> list[tuple[str, bool, str]]:
    results: list[tuple[str, bool, str]] = []

    def check(name: str, fn) -> None:
        try:
            fn()
            results.append((name, True, "ok"))
        except AssertionError as exc:
            results.append((name, False, f"AssertionError: {exc}"))
        except Exception as exc:  # noqa: BLE001
            results.append((name, False, f"{type(exc).__name__}: {exc}"))

    def t_mysql_ro() -> None:
        out = (
            "GRANT USAGE ON *.* TO `ro`@`%`\n"
            "GRANT SELECT, SHOW VIEW ON `e2e`.* TO `ro`@`%`\n"
        )
        grants, bad = readonly_grant_violations(out)
        assert len(grants) == 2 and not bad, bad

    def t_mysql_rw_flagged() -> None:
        out = "GRANT SELECT, INSERT, UPDATE, DELETE ON `e2e`.* TO `rw`@`%`"
        _, bad = readonly_grant_violations(out)
        assert any("INSERT" in b for b in bad) and any("UPDATE" in b for b in bad), bad

    def t_doris_ro() -> None:
        out = "GRANT SELECT_PRIV ON e2e.* TO 'ro'@'%'"
        _, bad = readonly_grant_violations(out)
        assert not bad, bad

    def t_doris_admin_flagged() -> None:
        out = "GRANT ALL ON *.* TO 'admin'@'%'\nGRANT SELECT_PRIV ON e2e.* TO 'admin'@'%'"
        _, bad = readonly_grant_violations(out)
        assert bad, "ALL 必须被判违规"

    def t_empty_or_unparsable() -> None:
        _, bad = readonly_grant_violations("")
        assert bad
        _, bad = readonly_grant_violations("GRANT `r1` TO `u1`")
        assert bad

    def t_tls_verified() -> None:
        state, ev = classify_tls({"ok": True, "message": "连接成功（TLS 已启用，证书校验通过）", "tls": {"enabled": True, "verified": True}})
        assert state == "verified", (state, ev)

    def t_tls_downgrade() -> None:
        for payload in (
            {"ok": True, "message": "连接成功（TLS 未启用，明文连接）", "tls": False},
            {"tls": {"enabled": True, "verify": False}},
            {"ok": True, "message": "TLS 已启用但跳过证书校验"},
        ):
            state, ev = classify_tls(payload)
            assert state == "insecure", (payload, state, ev)

    def t_tls_unknown() -> None:
        state, ev = classify_tls({"ok": True, "message": "连接成功", "server": "8.0.36"})
        assert state == "unknown", (state, ev)

    def t_denied() -> None:
        assert is_denied(403, "forbidden")
        assert is_denied(500, "SELECT command denied to user 'ro'@'%'")
        assert is_denied(400, "没有权限执行该查询")
        assert not is_denied(200, "SELECT command denied to user")
        assert not is_denied(500, "connection refused")
        assert looks_like_connectivity_error("dial tcp: connection refused")
        assert not is_denied(500, "connection refused")

    def t_sqlite() -> None:
        import tempfile

        fd, path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        try:
            con = sqlite3.connect(path)
            con.execute("CREATE TABLE schema_migration(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)")
            con.execute("INSERT INTO schema_migration VALUES (1,'baseline','t'),(2,'run-and-resource-lease','t')")
            con.execute("CREATE TABLE resource_lease(res_key TEXT PRIMARY KEY)")
            con.commit()
            con.close()
            info = sqlite_inspect(path)
            assert info["ok"] and info["integrity"] == "ok", info
            assert table_exists(info, "schema_migration") and table_exists(info, "resource_lease")
            assert count_of(info, "schema_migration") == 2
            with open(path, "wb") as fh:
                fh.write(b"not a sqlite file")
            bad = sqlite_inspect(path)
            assert not bad["ok"], bad
        finally:
            for suffix in ("", "-wal", "-shm"):
                try:
                    os.remove(path + suffix)
                except OSError:
                    pass

    check("MySQL 只读授权通过", t_mysql_ro)
    check("MySQL 写权限被判违规", t_mysql_rw_flagged)
    check("Doris SELECT_PRIV 只读通过", t_doris_ro)
    check("Doris ALL/admin 被判违规", t_doris_admin_flagged)
    check("空输出/角色授权不可证明只读", t_empty_or_unparsable)
    check("TLS 明确启用且校验通过 → verified", t_tls_verified)
    check("TLS 未启用/跳过校验 → insecure", t_tls_downgrade)
    check("无 TLS 信号 → unknown（不得 PASS）", t_tls_unknown)
    check("拒绝判定区分权限拒绝与连接失败", t_denied)
    check("SQLite 完整性/版本计数", t_sqlite)
    return results


if __name__ == "__main__":
    failures = 0
    for name, ok, detail in selftest():
        print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}")
        failures += 0 if ok else 1
    raise SystemExit(1 if failures else 0)
