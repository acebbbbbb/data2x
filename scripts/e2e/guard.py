"""E2E 安全护栏：隔离环境判定 + 日志脱敏。

设计约束（P3-03 / 任务书 §8）：
* 默认只允许访问 loopback（127.0.0.1 / ::1 / localhost）上的 DATA2X；
* 非 loopback 目标必须同时满足：
    D2X_E2E_ALLOW_REMOTE=1
    D2X_E2E_ALLOWED_HOSTS 明确列出该主机名/IP（逗号分隔）
    D2X_E2E_CONFIRM=ISOLATED
    D2X_E2E_ENV 不是 prod/production/prd
  且主机名不得带 prod/prd/production/live 段；
* 任何真实口令/Token 只能来自环境变量；日志统一走 redact()；
* 本模块只依赖标准库，可直接 `python scripts/e2e/guard.py` 做自检。
"""
from __future__ import annotations

import ipaddress
import os
import re
import urllib.parse

PROD_ENVS = {"prod", "production", "prd"}
CONFIRM_VALUE = "ISOLATED"

# 主机名中出现这些"段"即拒绝，即使运维把它写进了 allowlist。
PROD_NAME_RE = re.compile(r"(^|[.\-_])(prod|production|prd|live)([.\-_]|$)", re.IGNORECASE)

# 日志脱敏：URL userinfo、Bearer、会话 cookie、敏感键值。
_URL_USERINFO_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.\-]*://[^/\s:@]+:)([^@\s/]+)(@)")
_BEARER_RE = re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=\-]{8,}")
_COOKIE_RE = re.compile(r"(?i)(d2x_session=)[^;\s]+")
_KV_SECRET_RE = re.compile(
    r'(?i)("?(?:password|passwd|pwd|secret|token|authorization|api[_-]?key|internal[_-]?token|'
    r'admin[_-]?password|data_ro_password|d2x_session|cookie)"?\s*[:=]\s*"?)([^"\s,;}&]+)'
)
_LONG_HEX_RE = re.compile(r"\b[0-9a-fA-F]{32,}\b")  # 长十六进制串（token/密钥）一律打码


class UnsafeTarget(RuntimeError):
    """目标未被证明是隔离测试环境时抛出；异常文本本身不包含任何凭据。"""


def _truthy(env: dict, name: str) -> bool:
    return str(env.get(name, "")).strip().lower() in {"1", "true", "yes", "on"}


def _env(env: dict | None) -> dict:
    return os.environ if env is None else env


def is_loopback(host: str) -> bool:
    h = (host or "").strip().lower().strip("[]")
    if h in {"localhost", "127.0.0.1", "::1"}:
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _deny_reason(env: dict, host: str) -> str | None:
    name = str(env.get("D2X_E2E_ENV", "")).strip().lower()
    if name in PROD_ENVS:
        return f"D2X_E2E_ENV={name!r} 是生产标识，E2E 拒绝运行"
    if PROD_NAME_RE.search(host):
        return f"主机名 {host!r} 含 prod/prd/production/live 段，E2E 拒绝访问（即使已加入 allowlist）"
    return None


def _require_remote_optin(env: dict, host: str, what: str) -> str:
    """非 loopback 目标的三重显式 opt-in。返回规范化主机名。"""
    reason = _deny_reason(env, host)
    if reason:
        raise UnsafeTarget(reason)
    if not _truthy(env, "D2X_E2E_ALLOW_REMOTE"):
        raise UnsafeTarget(
            f"{what} 目标 {host!r} 不是 loopback；默认只允许本机隔离环境。"
            " 若运维确认这是隔离测试环境，请显式设置 D2X_E2E_ALLOW_REMOTE=1、"
            "D2X_E2E_ALLOWED_HOSTS=<主机>、D2X_E2E_CONFIRM=ISOLATED 后重试。"
        )
    allowed = {h.strip().lower() for h in str(env.get("D2X_E2E_ALLOWED_HOSTS", "")).split(",") if h.strip()}
    if host.lower() not in allowed:
        raise UnsafeTarget(
            f"{what} 目标 {host!r} 不在 D2X_E2E_ALLOWED_HOSTS 白名单内；"
            " 请由运维逐个列明隔离测试环境主机（不要使用网段/通配符）。"
        )
    if str(env.get("D2X_E2E_CONFIRM", "")).strip().upper() != CONFIRM_VALUE:
        raise UnsafeTarget(
            f"访问非 loopback {what} 目标 {host!r} 需要 D2X_E2E_CONFIRM=ISOLATED 明确确认；"
            " 该变量表示操作者已核对目标为隔离测试环境、不含生产数据。"
        )
    return host.lower()


def assert_isolated_target(url: str, env: dict | None = None) -> str:
    """校验 DATA2X / Data API 访问地址；返回规范化主机名。不发起任何网络请求。"""
    env = _env(env)
    try:
        parsed = urllib.parse.urlparse(url or "")
    except ValueError as exc:  # 不把原始 URL（可能含凭据）写进异常
        raise UnsafeTarget("URL 格式非法") from exc
    scheme = (parsed.scheme or "").lower()
    host = parsed.hostname or ""
    if scheme not in {"http", "https"} or not host:
        raise UnsafeTarget("只接受 http(s)://host[:port] 形式的 DATA2X 地址")
    if is_loopback(host):
        return host.lower()
    return _require_remote_optin(env, host, "DATA2X")


def assert_db_host(host: str, env: dict | None = None) -> str:
    """校验 E2E 要直连的数据库主机；语义与 assert_isolated_target 相同。"""
    env = _env(env)
    h = (host or "").strip()
    if not h:
        raise UnsafeTarget("数据库主机为空")
    if is_loopback(h):
        return "127.0.0.1"
    if h.lower() in {"mysql", "doris-fe", "doris-be"}:
        # E2E docker compose 内部服务名：只能由容器内解析，脚本外部连接不使用。
        return h.lower()
    return _require_remote_optin(env, h, "数据库")


def collect_secrets(env: dict | None = None) -> list[str]:
    """从环境变量收集需要脱敏的值（仅内存使用，永不打印）。"""
    env = _env(env)
    secrets: set[str] = set()
    markers = ("PASSWORD", "PASSWD", "TOKEN", "SECRET", "API_KEY", "APIKEY", "PWD")
    for key, value in env.items():
        upper = key.upper()
        if any(m in upper for m in markers) and value and len(value) >= 4:
            secrets.add(value)
    # 连同其 URL 编码形式一起脱敏（口令可能含 @ : / 等）
    expanded: set[str] = set()
    for s in secrets:
        expanded.add(s)
        expanded.add(urllib.parse.quote(s, safe=""))
        expanded.add(urllib.parse.quote_plus(s))
    return sorted(expanded, key=len, reverse=True)


def redact(text: object, secrets: list[str] | tuple[str, ...] = ()) -> str:
    """把日志/报告中可能出现的口令、Token、Cookie、URL userinfo 全部打码。"""
    out = str(text)
    for secret in sorted((s for s in secrets if s and len(s) >= 4), key=len, reverse=True):
        out = out.replace(secret, "***")
    out = _URL_USERINFO_RE.sub(r"\1***\3", out)
    out = _BEARER_RE.sub(r"\1***", out)
    out = _COOKIE_RE.sub(r"\1***", out)
    out = _KV_SECRET_RE.sub(r"\1***", out)
    out = _LONG_HEX_RE.sub("***", out)
    return out


def selftest() -> list[tuple[str, bool, str]]:
    """纯函数自检；不访问网络、不启容器。"""
    results: list[tuple[str, bool, str]] = []

    def check(name: str, fn) -> None:
        try:
            fn()
            results.append((name, True, "ok"))
        except Exception as exc:  # noqa: BLE001 - 自检需要把失败报告出来
            results.append((name, False, f"{type(exc).__name__}: {exc}"))

    def expect_unsafe(fn, needle: str) -> None:
        try:
            fn()
        except UnsafeTarget as exc:
            assert needle in str(exc), f"异常提示缺少 {needle!r}: {exc}"
            return
        raise AssertionError(f"预期 UnsafeTarget({needle!r})，实际通过")

    def t_loopback() -> None:
        for url in ("http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787"):
            assert is_loopback(assert_isolated_target(url, {}))
        assert assert_isolated_target("https://127.0.0.2/x", {})

    def t_remote_default_denied() -> None:
        expect_unsafe(lambda: assert_isolated_target("http://10.20.30.40:8787", {}), "loopback")

    def t_remote_needs_allowlist() -> None:
        env = {"D2X_E2E_ALLOW_REMOTE": "1", "D2X_E2E_CONFIRM": "ISOLATED", "D2X_E2E_ALLOWED_HOSTS": "10.20.30.41"}
        expect_unsafe(lambda: assert_isolated_target("http://10.20.30.40:8787", env), "白名单")

    def t_remote_needs_confirm() -> None:
        env = {"D2X_E2E_ALLOW_REMOTE": "1", "D2X_E2E_ALLOWED_HOSTS": "e2e-host.internal"}
        expect_unsafe(lambda: assert_isolated_target("http://e2e-host.internal:8787", env), "D2X_E2E_CONFIRM")

    def t_prod_env_denied() -> None:
        env = {
            "D2X_E2E_ENV": "prod",
            "D2X_E2E_ALLOW_REMOTE": "1",
            "D2X_E2E_CONFIRM": "ISOLATED",
            "D2X_E2E_ALLOWED_HOSTS": "e2e-host.internal",
        }
        expect_unsafe(lambda: assert_isolated_target("http://e2e-host.internal:8787", env), "生产标识")

    def t_prod_name_denied() -> None:
        env = {
            "D2X_E2E_ENV": "test",
            "D2X_E2E_ALLOW_REMOTE": "1",
            "D2X_E2E_CONFIRM": "ISOLATED",
            "D2X_E2E_ALLOWED_HOSTS": "hana-prod.internal",
        }
        expect_unsafe(lambda: assert_isolated_target("http://hana-prod.internal:8787", env), "prod")

    def t_remote_allowed() -> None:
        env = {
            "D2X_E2E_ENV": "test",
            "D2X_E2E_ALLOW_REMOTE": "1",
            "D2X_E2E_CONFIRM": "ISOLATED",
            "D2X_E2E_ALLOWED_HOSTS": "e2e-host.internal, 10.20.30.40",
        }
        assert assert_isolated_target("http://e2e-host.internal:8787", env) == "e2e-host.internal"
        assert assert_db_host("10.20.30.40", env) == "10.20.30.40"
        assert assert_db_host("127.0.0.1", {}) == "127.0.0.1"

    def t_db_default_denied() -> None:
        expect_unsafe(lambda: assert_db_host("10.20.30.40", {}), "loopback")

    def t_redact() -> None:
        raw = (
            "login password=hunter2-SECRET token=eyJhbGciOiJIUzI1NiJ9.abc.def "
            "Authorization: Bearer abcdefghijklmnop api_key=sk-live-123456 "
            "d2x_session=deadbeefcafebabe; url=mysql://root:url-Pass!@db:3306/e2e "
            "hex=0123456789abcdef0123456789abcdef0123456789abcdef"
        )
        secrets = ["hunter2-SECRET", "url-Pass!"]
        red = redact(raw, secrets)
        for leaked in ("hunter2-SECRET", "eyJhbGciOiJIUzI1NiJ9.abc.def", "abcdefghijklmnop",
                       "sk-live-123456", "deadbeefcafebabe", "url-Pass!", "0123456789abcdef0123456789abcdef"):
            assert leaked not in red, f"脱敏后仍出现 {leaked!r}: {red}"
        assert "password=***" in red and "root:***@" in red
        assert redact("stream: Bearer abcdefghijklmnop") == "stream: Bearer ***"
        assert redact("plain text, nothing secret") == "plain text, nothing secret"

    def t_collect_secrets() -> None:
        env = {
            "D2X_E2E_ADMIN_PASSWORD": "p@ss:word/123",
            "DATA2X_INTERNAL_TOKEN": "0123456789abcdef0123456789abcdef",
            "D2X_E2E_UNRELATED": "visible",
        }
        got = collect_secrets(env)
        assert "p@ss:word/123" in got and "p%40ss%3Aword%2F123" in got
        assert "visible" not in got

    check("loopback 默认放行", t_loopback)
    check("非 loopback 默认拒绝", t_remote_default_denied)
    check("非 loopback 必须显式 allowlist", t_remote_needs_allowlist)
    check("非 loopback 必须 CONFIRM=ISOLATED", t_remote_needs_confirm)
    check("D2X_E2E_ENV=prod 永远拒绝", t_prod_env_denied)
    check("生产风格主机名永远拒绝", t_prod_name_denied)
    check("显式隔离测试环境放行", t_remote_allowed)
    check("数据库主机默认拒绝非 loopback", t_db_default_denied)
    check("日志脱敏覆盖口令/Token/Cookie/URL/长十六进制", t_redact)
    check("凭据收集不误伤普通变量", t_collect_secrets)
    return results


if __name__ == "__main__":
    failures = 0
    for name, ok, detail in selftest():
        print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}")
        failures += 0 if ok else 1
    raise SystemExit(1 if failures else 0)
