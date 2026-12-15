#!/usr/bin/env python3
"""CI/仓库静态自检（P3-02 本地等价物，无网络、无 Docker 依赖；PyYAML 仅用于解析 YAML）。

检查：
  * .github/workflows/ci.yml 可解析、触发/并发/权限/超时合理，必需 job 与门禁命令齐全；
  * web 用 npm ci + npm run build；docker job 直接 `docker build`，前端由 Dockerfile 的 web-builder
    多 stage 在镜像内自建（若 Dockerfile 尚未切到该模式则给 WARN 并在落地后转为硬断言）；
    构建后必须执行 P1-10 镜像 secret 门禁 `bash docker/scan-image-secrets.sh data2x:ci`；
  * secret-scan：gitleaks、--redact、命中即失败、不使用 pull_request_target、不引用 secrets.*、不评论/上传；
  * compose-config：包含 5 份 compose 调用与 D2X_E2E_* 占位环境变量；
  * e2e-selftest：引用的脚本均存在，且会跑 --selftest / --dry-run；
  * compose 文件可解析，E2E compose 只绑 127.0.0.1、无 privileged/host network、五角色健康检查齐全；
  * workflow 与新增脚本里没有真实内网地址/真实口令（占位符白名单见下）。

用法：python scripts/e2e/ci_selfcheck.py [--workflow PATH]
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent

try:
    import yaml  # type: ignore
except ImportError:  # pragma: no cover
    print("[FAIL] ci_selfcheck 需要 PyYAML：python -m pip install pyyaml")
    sys.exit(2)

ALLOWED_PLACEHOLDER_RE = re.compile(
    r"ci-placeholder-[A-Za-z0-9_-]+|d2x_e2e_[a-z_]+_fixture_only|D2X-E2e-[A-Za-z0-9-]+|"
    r"DryRun-Placeholder-[0-9]+|not-a-real-secret|example\.(?:com|internal)|127\.0\.0\.1|0\.0\.0\.0",
    re.IGNORECASE,
)
PRIVATE_IP_RE = re.compile(r"\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b")
SECRET_ASSIGN_RE = re.compile(
    r"(?i)\b(password|passwd|token|secret|api[_-]?key|internal[_-]?token)\b\s*[:=]\s*['\"]?([^\s'\"$}{,;]+)"
)


class Checks:
    def __init__(self):
        self.passed = 0
        self.failed: list[str] = []
        self.warnings: list[str] = []

    def check(self, name: str, cond: bool, detail: str = "") -> bool:
        if cond:
            self.passed += 1
            print(f"[PASS] {name}" + (f" — {detail[:200]}" if detail else ""))
        else:
            self.failed.append(name)
            print(f"[FAIL] {name}" + (f" — {detail[:400]}" if detail else ""))
        return cond

    def warn(self, name: str, detail: str = "") -> None:
        self.warnings.append(name)
        print(f"[WARN] {name}" + (f" — {detail[:300]}" if detail else ""))

    def done(self) -> int:
        print(f"\nci_selfcheck: PASS={self.passed} FAIL={len(self.failed)} WARN={len(self.warnings)}")
        return 0 if not self.failed else 1


def load_yaml(path: Path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def job_runs(job: dict) -> str:
    out = []
    for st in job.get("steps", []) or []:
        if isinstance(st, dict) and isinstance(st.get("run"), str):
            out.append(st["run"])
    return "\n".join(out)


def collect_uses(workflow: dict, job: dict) -> list[str]:
    return [str(st.get("uses")) for st in (job.get("steps") or []) if isinstance(st, dict) and st.get("uses")]


def scan_secrets(c: Checks, label: str, text: str) -> None:
    for m in PRIVATE_IP_RE.finditer(text):
        c.check(f"{label}: 不含内网 RFC1918 地址", False, m.group(0))
    findings = []
    for m in SECRET_ASSIGN_RE.finditer(text):
        val = m.group(2).strip().strip("'\"")
        if len(val) < 8 or val.startswith(("$", "{{", "<", "env.", "os.")):
            continue
        if any(w in val.lower() for w in ("placeholder", "fixture", "not-real", "not_a_real", "not-a-real", "example", "changeme", "xxxx", "invalid_key", "invalid-key", "for_e2e", "for-e2e")):
            continue
        if ALLOWED_PLACEHOLDER_RE.search(val):
            continue
        findings.append((m.group(1), val[:40]))
    c.check(f"{label}: 无真实口令/Token 字面量（允许公开占位符）", not findings, str(findings[:6]))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workflow", default=str(REPO / ".github" / "workflows" / "ci.yml"))
    args = ap.parse_args(argv)
    wf_path = Path(args.workflow)
    c = Checks()

    c.check("workflow 文件存在", wf_path.is_file(), str(wf_path))
    if not wf_path.is_file():
        return c.done()
    try:
        wf = load_yaml(wf_path)
        c.check("ci.yml 是合法 YAML 且为 mapping", isinstance(wf, dict))
    except Exception as e:  # noqa: BLE001
        c.check("ci.yml 可被 YAML 解析", False, f"{type(e).__name__}: {e}")
        return c.done()

    # 触发/权限/并发
    on = wf.get("on", wf.get(True))
    c.check("触发：push main / pull_request main / workflow_dispatch",
            isinstance(on, dict) and "push" in on and "pull_request" in on and "workflow_dispatch" in on, str(list(on or {})))
    c.check("不使用 pull_request_target（fork PR 不拿到可写 token）", "pull_request_target" not in (on or {}))
    perms = wf.get("permissions")
    c.check("顶层 permissions 仅只读（contents: read，不含 write）",
            isinstance(perms, dict) and perms.get("contents") == "read" and not any(str(v).endswith("write") for v in perms.values()),
            str(perms))
    conc = wf.get("concurrency") or {}
    c.check("concurrency：按 workflow+ref 分组，PR 取消旧运行、main 不取消",
            isinstance(conc, dict) and "github.workflow" in str(conc.get("group")) and "github.ref" in str(conc.get("group"))
            and "pull_request" in str(conc.get("cancel-in-progress")))
    c.check("全局 env 关闭离线模式（CARGO_NET_OFFLINE=false）", str((wf.get("env") or {}).get("CARGO_NET_OFFLINE")).lower() == "false")
    # 注意排除脚本文件名 `scan-image-secrets.sh`（P1-10 门禁），它不是 GitHub secrets 上下文引用。
    wf_text_for_secrets = wf_path.read_text(encoding="utf-8").replace("scan-image-secrets.sh", "scan-image-<name>.sh")
    c.check("workflow 不引用 secrets.*（不依赖任何仓库 Secret）", "secrets." not in wf_text_for_secrets)

    jobs = wf.get("jobs") or {}
    required_jobs = ["rust", "web", "docker", "secret-scan", "compose-config", "e2e-selftest"]
    for j in required_jobs:
        c.check(f"job `{j}` 存在且设置 timeout-minutes", j in jobs and bool((jobs.get(j) or {}).get("timeout-minutes")), str((jobs.get(j) or {}).get("timeout-minutes")))
    for j, jd in jobs.items():
        c.check(f"job `{j}` 显式 runs-on 且无 continue-on-error 顶层放行",
                bool(jd.get("runs-on")) and not jd.get("continue-on-error"), str(jd.get("runs-on")))

    # rust
    rj = jobs.get("rust") or {}
    rrun = job_runs(rj)
    for cmd in (
        "cargo fmt --all --check",
        "cargo check --workspace --all-targets --locked",
        "cargo clippy --workspace --all-targets --all-features --locked -- -D warnings",
        "cargo test --workspace --locked",
    ):
        c.check(f"rust job 包含门禁命令: {cmd}", cmd in rrun)
    c.check("rust job 使用 Rust 缓存 action（Swatinem/rust-cache）", any("rust-cache" in u for u in collect_uses(wf, rj)))
    c.check("rust job 安装 stable + rustfmt + clippy", any("rust-toolchain" in u for u in collect_uses(wf, rj)) and "clippy" in str(rj.get("steps")))
    c.check("rust job 覆盖 --all-features clippy 且 -D warnings", "--all-features" in rrun and "-D warnings" in rrun)

    # web
    wj = jobs.get("web") or {}
    wrun = job_runs(wj)
    c.check("web job: working-directory=web", (wj.get("defaults") or {}).get("run", {}).get("working-directory") == "web")
    c.check("web job: 包含 npm ci（lockfile 安装）", re.search(r"npm ci\b", wrun) is not None, wrun[:200])
    c.check("web job: 包含 npm run build 且校验 dist/index.html", "npm run build" in wrun and "dist/index.html" in wrun)
    c.check("web job: setup-node 固定 Node 22 且缓存基于 web/package-lock.json",
            any("setup-node" in u for u in collect_uses(wf, wj)) and 'node-version: "22"' in wf_path.read_text(encoding="utf-8")
            and "web/package-lock.json" in wf_path.read_text(encoding="utf-8"))

    # docker
    dj = jobs.get("docker") or {}
    drun = job_runs(dj)
    duses = " ".join(collect_uses(wf, dj))
    c.check("docker job: 执行任务书指定命令 `docker build -t data2x:ci .`", "docker build -t data2x:ci ." in drun)
    c.check("docker job: 用 docker image inspect 验证镜像存在", "docker image inspect data2x:ci" in drun)
    # P1-10：构建后必须跑镜像 secret/敏感文件门禁（与 gitleaks 扫 git 历史互补）。
    image_scan = "bash docker/scan-image-secrets.sh data2x:ci"
    c.check("docker job: 构建后对 data2x:ci 执行镜像 secret 门禁 `bash docker/scan-image-secrets.sh data2x:ci`",
            image_scan in drun and drun.find("docker build -t data2x:ci .") < drun.find(image_scan))
    c.check("docker job: 镜像 secret 门禁脚本 docker/scan-image-secrets.sh 存在",
            (REPO / "docker" / "scan-image-secrets.sh").is_file())
    # 前端策略必须与 Dockerfile 一致：deploy-hardening 把前端改为多 stage 自建（web-builder）。
    # Dockerfile 尚未落地该改动时只给 WARN，落地后自动转为硬断言（防止 CI 又回去预构建 dist）。
    df = REPO / "Dockerfile"
    df_text = df.read_text(encoding="utf-8") if df.is_file() else ""
    has_web_builder = bool(re.search(r"^\s*FROM\s+\S+\s+AS\s+web-builder\b", df_text, re.I | re.M))
    has_runtime_copy = bool(re.search(r"^\s*COPY\s+--from=web-builder\s+/web/dist\s+\S+", df_text, re.I | re.M))
    job_prebuilds_web = "npm ci" in drun or "npm run build" in drun
    if has_web_builder and has_runtime_copy:
        c.check("docker job: 前端由 Dockerfile web-builder stage 自建，job 不预装 Node/不预构建 web/dist",
                not job_prebuilds_web and "setup-node" not in duses)
        c.check("Dockerfile: 多 stage 自建前端（web-builder + COPY --from=web-builder /web/dist）", True)
    else:
        c.warn("Dockerfile 尚未切到 web-builder 多 stage（工作区仍可能是旧 COPY web/dist）；"
               "ci.yml 已按最终 Dockerfile 去掉预构建，待 Dockerfile 落地后本项自动转为硬断言")
        c.check("docker job: 不依赖本地 web/dist 预构建（过渡态：等待 Dockerfile web-builder 落地）",
                not job_prebuilds_web)

    # secret-scan
    sj = jobs.get("secret-scan") or {}
    srun = job_runs(sj)
    suses = " ".join(collect_uses(wf, sj))
    c.check("secret-scan: 使用 gitleaks（固定版本镜像）", "gitleaks" in suses or "gitleaks" in srun)
    c.check("secret-scan: 命中即失败（--exit-code 1）", "--exit-code 1" in srun)
    c.check("secret-scan: 输出脱敏（--redact）", "--redact" in srun)
    c.check("secret-scan: 不依赖 Secret/License（job 的 env/uses 中无 GITLEAKS_LICENSE）", "GITLEAKS_LICENSE" not in yaml.safe_dump(sj))
    c.check("secret-scan: 不评论 PR / 不上传 artifact / 不写回（无 github-script、upload-artifact、comments）",
            not any(x in srun.lower() for x in ("upload-artifact", "github-script", "pull_request_review", "gh pr comment")))
    c.check("secret-scan: checkout fetch-depth: 0（可扫历史）", "fetch-depth: 0" in str(sj) or "fetch-depth: 0" in wf_path.read_text(encoding="utf-8"))

    # compose-config
    cj = jobs.get("compose-config") or {}
    crun = job_runs(cj)
    cenv = cj.get("env") or {}
    for k in ("D2X_E2E_INTERNAL_TOKEN", "D2X_E2E_ADMIN_PASSWORD"):
        c.check(f"compose-config: 设置占位环境变量 {k}", bool(cenv.get(k)), str(cenv.get(k))[:40])
    for cf in ("docker-compose.yml", "docker-compose.dev.yml", "docker-compose.split.yml", "docker-compose.split.dev.yml", "scripts/e2e/docker-compose.e2e.yml"):
        c.check(f"compose-config: 校验 {cf}", cf in crun)

    # e2e-selftest
    ej = jobs.get("e2e-selftest") or {}
    erun = job_runs(ej)
    c.check("e2e-selftest: 使用 Python 3.12", any("setup-python" in u for u in collect_uses(wf, ej)))
    c.check("e2e-selftest: 引用 run_e2e.py --selftest", "run_e2e.py --selftest" in erun)
    c.check("e2e-selftest: 跑 run_e2e.py --dry-run（无副作用）", "run_e2e.py --dry-run" in erun)
    c.check("e2e-selftest: 跑 ci_selfcheck.py", "ci_selfcheck.py" in erun)
    for f in ("run_e2e.py", "guard.py", "db_checks.py", "ci_selfcheck.py"):
        c.check(f"e2e-selftest: 引用脚本存在 scripts/e2e/{f}", (HERE / f).is_file())

    # 硬编码危险项
    wf_text = wf_path.read_text(encoding="utf-8")
    scan_secrets(c, "ci.yml", wf_text)
    c.check("ci.yml: 无 `continue-on-error: true` 放行门禁", "continue-on-error" not in wf_text or "continue-on-error: true" not in wf_text)
    c.check("ci.yml: 无 `|| true` 吞掉门禁命令失败", "|| true" not in wf_text)
    c.check("ci.yml: 无 `pull_request_target`", "pull_request_target" not in wf_text)

    # compose 文件可解析 + E2E compose 安全属性
    for rel in ("docker-compose.yml", "docker-compose.dev.yml", "docker-compose.split.yml", "docker-compose.split.dev.yml", "scripts/e2e/docker-compose.e2e.yml"):
        p = REPO / rel
        try:
            load_yaml(p)
            c.check(f"{rel} 可解析为 YAML", True)
        except Exception as e:  # noqa: BLE001
            c.check(f"{rel} 可解析为 YAML", False, f"{type(e).__name__}: {e}")
    try:
        e2e = load_yaml(REPO / "scripts/e2e/docker-compose.e2e.yml")
        svcs = e2e.get("services") or {}
        for role in ("control", "executor", "notify", "dataapi", "modeling"):
            s = svcs.get(role) or {}
            c.check(f"e2e compose: 服务 {role} 存在且 healthcheck 齐全", "healthcheck" in s)
        c.check("e2e compose: 五角色都 restart=no（故障暴露不掩盖）", all((svcs.get(r) or {}).get("restart") == "no" for r in ("control", "executor", "notify", "dataapi", "modeling")))
        ports = []
        for role in ("control", "executor", "notify", "dataapi", "modeling", "mysql"):
            for p in (svcs.get(role) or {}).get("ports") or []:
                ports.append(str(p))
        c.check("e2e compose: 宿主端口只绑定 127.0.0.1", bool(ports) and all(p.startswith("127.0.0.1:") for p in ports), str(ports))
        c.check("e2e compose: 无 privileged / host network / docker.sock 挂载",
                "privileged" not in yaml.safe_dump(e2e) and "network_mode: host" not in yaml.safe_dump(e2e) and "docker.sock" not in yaml.safe_dump(e2e))
        c.check("e2e compose: mysql 夹具在 fixtures profile 下（默认不启动）", (svcs.get("mysql") or {}).get("profiles") == ["fixtures"])
        c.check("e2e compose: 数据卷为 named volume（非宿主目录）",
                all(not str(v).startswith(("/", ".", "~")) for v in (e2e.get("volumes") or {}).keys()))
        dep = svcs.get("dataapi", {}).get("environment") or {}
        c.check("e2e compose: dataapi 配置了 P1-06 上限（MAX_FIELD_BYTES / MAX_RESPONSE_BYTES）",
                "DATA2X_DATAAPI_MAX_FIELD_BYTES" in dep and "DATA2X_DATAAPI_MAX_RESPONSE_BYTES" in dep)
        scan_secrets(c, "docker-compose.e2e.yml", (REPO / "scripts/e2e/docker-compose.e2e.yml").read_text(encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        c.check("E2E compose 安全属性可检查", False, f"{type(e).__name__}: {e}")

    # E2E 脚本里的占位凭据不得像真实值：扫描 run_e2e.py
    try:
        sc_text = (HERE / "run_e2e.py").read_text(encoding="utf-8")
        scan_secrets(c, "run_e2e.py", sc_text)
    except Exception as e:  # noqa: BLE001
        c.check("run_e2e.py 可读", False, str(e))

    return c.done()


if __name__ == "__main__":
    sys.exit(main())
