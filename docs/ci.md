# DATA2X CI 门禁说明（P3-02）

> 入口：`.github/workflows/ci.yml`（GitHub Actions）。本文档说明门禁内容、分支保护配置步骤、本地等价命令、
> secret scan 策略与当前限制。**分支保护无法由仓库内代码自动生效，必须由仓库管理员在 GitHub 设置**；
> 本仓库内的配置只提供 workflow，不修改、也不会尝试修改 GitHub 仓库设置。

## 1. 触发、权限与并发

| 项 | 配置 | 说明 |
| --- | --- | --- |
| 触发 | `push` 到 `main`、`pull_request` 到 `main`、`workflow_dispatch` | PR 与主干都跑；可手工重跑 |
| 权限 | `permissions: contents: read` | 最小只读；不写 PR 评论、不推提交、不上传 artifact |
| checkout | 每个 job `persist-credentials: false` | 不把 token 留在 `.git/config` |
| 并发 | `concurrency.group = ci-${{ github.workflow }}-${{ github.ref }}`；`cancel-in-progress` 仅 PR | 同一 PR 的新提交取消旧运行；`main` 上的运行不取消，避免丢主干失败信号 |
| 超时 | rust 45 / web 15 / docker 60 / secret-scan 15 / compose-config 10 / e2e-selftest 10（分钟） | 防止挂死占满额度 |
| 全局 env | `CARGO_TERM_COLOR=always`、`CARGO_NET_OFFLINE=false`、`RUST_BACKTRACE=1`、`CARGO_INCREMENTAL=0` | 仓库 `.cargo/config.toml` 为离线本机开发设了 `[net] offline = true`；CI runner 无本地 registry 缓存，必须覆盖为 `false` 才能拉 crates.io |
| 缓存 | Rust：`Swatinem/rust-cache@v2`（`workspaces: ". -> target"`、`shared-key: rust-stable`、`save-if` 仅 `refs/heads/main`）；Node：`actions/setup-node@v4` 的 npm 缓存，key 文件 `web/package-lock.json` | PR 可读主干缓存但不回写；Docker 层不做持久化缓存——「干净 Docker build」就是要求无旧层 |

workflow 内不包含任何真实内网地址或口令；所有 token/口令均为明显的 CI 占位值（`ci-placeholder-*`）。

## 2. 门禁 jobs

| Job id | Check 名称（分支保护用） | 超时 | 做了什么 | 关键说明 |
| --- | --- | --- | --- | --- |
| `rust` | `Rust (fmt / check / clippy / test)` | 45m | stable 工具链 + rustfmt/clippy：<br>`cargo fmt --all --check`<br>`cargo check --workspace --all-targets --locked`<br>`cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`<br>`cargo test --workspace --locked` | 仓库是 Cargo workspace（多 crate），按 workspace 全量跑；`--locked` 要求 `Cargo.lock` 与 `Cargo.toml` 一致；clippy 全 target/全 feature 且 `-D warnings` 即 0 警告门禁 |
| `web` | `Web (npm ci + build)` | 15m | Node 22；`web/` 下 `npm ci --no-audit --no-fund`、`npm run build`、`test -f dist/index.html` | `web/` 有 `package-lock.json`，用 `npm ci`（不要与本目录的 `pnpm-lock.yaml` 混用）；`dist/` 不入库，CI 每次重建 |
| `docker` | `Docker clean build` | 60m | `docker version && docker buildx version`；`docker build -t data2x:ci .`；`bash docker/scan-image-secrets.sh data2x:ci`（P1-10 镜像 secret/敏感文件门禁）；`docker image inspect` 确认镜像存在并打印大小/架构 | 前端由 Dockerfile 的 `web-builder` stage（`node:22-bookworm-slim`，`npm ci && npm run build`）在镜像内自建，runtime 用 `COPY --from=web-builder /web/dist ./web/dist`；因此**本 job 不装 Node、不预生成 `web/dist`**，干净 checkout 直接 build 即验证 Dockerfile 能从零产出前端；构建后对**真正打进镜像的内容**做 secret 门禁（见 §5.1）；`docker build -t data2x:ci .` 是任务书指定命令；该 job 不推镜像 |
| `secret-scan` | `Secret scan (gitleaks)` | 15m | `actions/checkout@v4` `fetch-depth: 0`；用固定版本官方 CLI 镜像 `ghcr.io/gitleaks/gitleaks:v8.28.0` 扫全历史（`git /repo --all`），内联配置 `useDefault = true` + 公开占位值 allowlist；`--redact --no-banner --exit-code 1` | 不用 `gitleaks-action`：其组织/私有仓需要 `GITLEAKS_LICENSE` secret，fork PR 拿不到；本 job 不依赖任何 Secret、不评论、不上传、不写回，fork PR 与内部 PR 行为一致。详见 §5 |
| `compose-config` | `Compose config validation` | 10m | 用公开占位 env 做变量插值，校验 5 份 compose 可解析：根 `docker-compose.yml`、+`docker-compose.dev.yml`、`docker-compose.split.yml`、+`docker-compose.split.dev.yml`、`scripts/e2e/docker-compose.e2e.yml` | 不启动容器、不连接任何服务、不构建镜像；仅 `docker compose config --quiet` |
| `e2e-selftest` | `E2E harness offline selftest` | 10m | Python 3.12 + PyYAML；`py_compile` 四个 E2E 脚本；`run_e2e.py --selftest`（guard/db_checks 纯函数）；`run_e2e.py --dry-run`（只打印计划）；`ci_selfcheck.py`（workflow/compose YAML + 必需命令/占位符自检） | **不启动容器、不连任何数据库、不访问网络**（pip 安装 PyYAML 除外）；真实 DB E2E 仍需运维按 `docs/E2E.md` 在隔离环境执行 |

## 3. 分支保护（required checks）配置——需仓库管理员在 GitHub 操作

> **本地代码无法自动完成这一步。** 不要擅自用 `gh api` 改仓库设置；以下命令/步骤仅供管理员在获得授权后执行。
> 前提：仓库已推送到 GitHub；`main` 分支上已有 `.github/workflows/ci.yml` 且至少成功/失败跑过一次，
> 这样状态检查名称才会出现在 GitHub 的可选列表中。若默认分支不叫 `main`，同步调整触发器与保护规则。

### 3.1 GitHub 网页步骤（经典 Branch protection rule）

1. 打开仓库 **Settings → Branches**（或 **Rules → Rulesets**，二选一；下面按经典规则写）。
2. **Add branch protection rule**（或编辑已有 `main` 规则）：
   - Branch name pattern：`main`（或 `main*` 按团队约定）。
   - 勾选 **Require a pull request before merging**（按团队要求设 approvals 数；建议勾选 Dismiss stale pull request approvals when new commits are pushed）。
   - 勾选 **Require status checks to pass before merging** → **Require branches to be up to date before merging**。
   - 在 status checks 搜索框逐个添加以下 6 个（名称必须与上表完全一致；若仓库已有同名 check 需核对）：
     - `Rust (fmt / check / clippy / test)`
     - `Web (npm ci + build)`
     - `Docker clean build`
     - `Secret scan (gitleaks)`
     - `Compose config validation`
     - `E2E harness offline selftest`
   - 勾选 **Require conversation resolution before merging**（建议）、**Do not allow bypassing the above settings**（含管理员也遵守，按团队实际决定）。
   - 取消 **Allow force pushes**、**Allow deletions**。
3. **Create / Save changes**；用 `gh api repos/<owner>/<repo>/branches/main/protection` 或页面确认 required checks 已列全。

### 3.2 管理员 `gh api` 等价命令（**需仓库管理员显式授权后执行，本任务未执行**）

```bash
OWNER=<org-or-user>; REPO=<repo>
gh api -X PUT "repos/$OWNER/$REPO/branches/main/protection" \
  -H "Accept: application/vnd.github+json" \
  --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "checks": [
      {"context": "Rust (fmt / check / clippy / test)"},
      {"context": "Web (npm ci + build)"},
      {"context": "Docker clean build"},
      {"context": "Secret scan (gitleaks)"},
      {"context": "Compose config validation"},
      {"context": "E2E harness offline selftest"}
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "required_approving_review_count": 1,
    "dismiss_stale_reviews": true
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON
# 核对（只读）：
gh api "repos/$OWNER/$REPO/branches/main/protection" --jq '.required_status_checks.checks[].context'
```

`required_pull_request_reviews`/`enforce_admins`/`required_linear_history` 等按团队策略取舍；若使用 **Rulesets**，
在 Rules → New ruleset → Target branches `main` → Require status checks to pass，然后逐项添加同一组 check 名称。
修改保护规则属于仓库治理动作，需管理员确认；**本仓库的 CI 交付不包含已配置分支保护的声明**。

## 4. 本地等价命令

工具版本：Rust stable（含 rustfmt、clippy，`rustup component add rustfmt clippy`）；Node.js 22 + npm（用 `web/package-lock.json`）；
Docker Engine + Compose v2；Python ≥3.10（E2E 脚本本体仅标准库，`ci_selfcheck.py`/YAML 校验需 PyYAML）。
Windows 上 POSIX 片段在 Git Bash 执行；PowerShell 用下方等价写法。

```bash
# 0) 与 CI 一致：覆盖仓库离线配置（Linux/macOS/Git Bash）
export CARGO_NET_OFFLINE=false
export CARGO_INCREMENTAL=0

# 1) Rust 门禁（与 rust job 同序）
cargo fmt --all --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo test --workspace --locked

# 2) 前端（Web job）
(cd web && npm ci --no-audit --no-fund && npm run build && test -f dist/index.html)

# 3) 干净 Docker build（Docker job；无需预生成 web/dist，Dockerfile 的 web-builder stage 自建前端）
docker version && docker buildx version
docker build -t data2x:ci .
bash docker/scan-image-secrets.sh data2x:ci   # P1-10 镜像 secret/敏感文件门禁（失败即非零退出）
docker image inspect data2x:ci --format 'image={{.Id}} size={{.Size}} arch={{.Architecture}}'

# 4) Compose 配置校验（用公开占位值，不启动容器）
export DATA2X_INTERNAL_TOKEN=ci-placeholder-token-not-a-real-secret-0123456789
export DATA2X_ADMIN_PASSWORD=ci-placeholder-admin-passphrase-not-real
export DATA2X_COOKIE_SECURE=off
export D2X_E2E_INTERNAL_TOKEN=ci-placeholder-e2e-internal-token-0123456789abcdef
export D2X_E2E_ADMIN_PASSWORD=ci-placeholder-e2e-admin-passphrase-not-real
export D2X_E2E_IMAGE=data2x:ci
docker compose -f docker-compose.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.dev.yml config --quiet
docker compose -f docker-compose.split.yml config --quiet
docker compose -f docker-compose.split.yml -f docker-compose.split.dev.yml config --quiet
docker compose -f scripts/e2e/docker-compose.e2e.yml config --quiet

# 5) E2E 离线自检（不启动容器/不连库）
python3 -m py_compile scripts/e2e/run_e2e.py scripts/e2e/guard.py scripts/e2e/db_checks.py scripts/e2e/ci_selfcheck.py
python3 scripts/e2e/run_e2e.py --selftest
python3 scripts/e2e/run_e2e.py --dry-run
python3 scripts/e2e/ci_selfcheck.py
```

PowerShell 关键差异：

```powershell
$env:CARGO_NET_OFFLINE = "false"; $env:CARGO_INCREMENTAL = "0"
cargo fmt --all --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo test --workspace --locked
Push-Location web; npm ci --no-audit --no-fund; npm run build; Test-Path dist/index.html; Pop-Location
docker build -t data2x:ci .
# ci_selfcheck 需要 PyYAML；本机无 PyYAML 时会 SKIP（不计失败），装了 PyYAML 的 Python 才会真正解析 YAML
C:\Python313\python.exe scripts\e2e\run_e2e.py --selftest
C:\Python313\python.exe scripts\e2e\run_e2e.py --dry-run
```

**本地快速门禁（提交前）**：Rust 四连 + `web` build + `ci_selfcheck.py`；改了 Dockerfile 再跑 `docker build -t data2x:ci .`。
完整 E2E 不在 CI 里跑（需要真实 DB/TLS 与隔离环境，见 `docs/E2E.md`）。

## 5. Secret scan 策略

- **工具与版本**：gitleaks 官方 CLI 容器镜像 `ghcr.io/gitleaks/gitleaks:v8.28.0`（固定版本，避免 latest 漂移）；
  每次运行内联生成只读临时配置 `gitleaks-ci.toml`：
  - `[extend] useDefault = true`：启用 gitleaks 默认规则集；
  - 追加 `data2x-ci-placeholder-values` 规则并仅 allowlist 公开占位格式：`ci-placeholder-*`、`d2x_e2e_*_fixture_only`、
    `D2X-E2e-*`、`DryRun-Placeholder-*`。这保证 compose fixtures/CI 占位值不误报，同时**不放行**真实密钥格式。
- **扫描范围与方式**：`checkout` `fetch-depth: 0` 拉全历史；`gitleaks git /repo --all` 对全部提交做检测（不只当前 diff），
  因此历史提交里的真实凭据也会被拦下。仓库以 `:ro` 只读挂载，配置 `:ro` 挂载。
- **失败与输出**：`--redact` 命中值在日志中打码；`--exit-code 1` 命中即 job 失败；`--no-banner`。
  **不输出/不上传/不评论**：不写 PR 评论、不上传 artifact、不回写仓库；结果只在 job log（脱敏后）。
- **fork PR 行为**：`pull_request` 事件对 fork 只给只读 `GITHUB_TOKEN`，本 workflow 已最小化为 `contents: read`，
  且 secret-scan **不引用任何 `secrets.*`**、不需要 `GITLEAKS_LICENSE`（这正是放弃 `gitleaks-action` 的原因）；
  不执行 push 操作；因此 fork PR 上仍可运行，行为与内部 PR 一致（私有仓 fork PR 仍受 GitHub 是否允许 Actions 的仓库策略约束）。
- **误报处理**：先确认是否为真实/近似凭据；确属公开测试占位值才在 PR 中**精确**扩展 allowlist（只加最小正则/路径），
  禁止 `gitleaks:allow` 滥用、禁止全局关闭规则或用 `--exit-code 0` 绕过。该配置变更本身走 PR 评审。
- **命中真实凭据的响应**：视为安全事件——立即轮换/吊销对应凭据（仅改写历史不够），按 `docs/security-auth-hardening.md`
  与团队事故流程处理；不要在 PR/issue/日志中复述明文。
- **本地复现**（有 Docker 时；等价 workflow 命令，需自行准备同款临时配置，或直接跑 `ci_selfcheck.py` 校验命令一致）：
  ```bash
  docker run --rm -v "$PWD:/repo:ro" -v "$PWD/gitleaks-ci.toml:/tmp/gitleaks.toml:ro" \
    ghcr.io/gitleaks/gitleaks:v8.28.0 git /repo --config /tmp/gitleaks.toml --redact --no-banner --exit-code 1 --log-opts="--all"
  ```
- **不切换 trufflehog**：默认 gitleaks 已覆盖常见密钥模式且无需额外服务；若未来引入，须保持「fork 无 secret 依赖、只读、脱敏、不上传」。

### 5.1 镜像 secret / 敏感文件门禁（P1-10，docker job 内）

- **为什么有两道**：gitleaks 扫的是 git 全历史（源码/历史提交里的密钥）；`docker/scan-image-secrets.sh`
  扫的是**最终镜像**（真正会运行的内容：Config.User/Env、rootfs 白名单、禁用文件、内网地址/密文/inline 凭据、`/data` 属主）。
  两者互补，任何一道失败都不能合并。
- **调用**：ci.yml 在 `docker build -t data2x:ci .` 之后执行 `bash docker/scan-image-secrets.sh data2x:ci`；
  脚本由 deploy-hardening 提供（`docker/scan-image-secrets.sh`），只用 docker CLI + 标准 coreutils，`ubuntu-latest` 原生 bash 可跑，
  不联网。退出码 `0` 通过 / `1` 发现风险 / `2` 无法检查（docker 或镜像不存在）；CI 中任何非 0 都使 `Docker clean build` job 失败。
- **检查内容**：镜像 `Config.User` 必须为 `10001:10001`；`Config.Env` 不得固化 `DATA2X_INTERNAL_TOKEN` /
  `DATA2X_ADMIN_PASSWORD` / `DATA2X_DORIS_*` 等凭据或内网主机；容器内（仅扫描用临时 `--user 0`，非运行身份）不得有
  `/app/tools`、`/app/docker`、cron/crond 守护进程；`/app/tools-runtime` 仅白名单运行脚本；不得有 `.env`/`.d2xkey`/数据库/
  私有证书/`*14059*`/`deploy_*.py` 等禁用文件；文本不得命中私钥头、`enc:v1:` 密文、内网地址、Cloud token、内联凭据；
  `/data` 属主 `10001:10001` 且镜像内不预置种子文件。发现项只打印文件名/模式，不打印匹配明文。
- **本机证据（非 GitHub Actions 运行）**：
  - 最终 clean-context 镜像 `data2x:latest`：ID `sha256:941eba659e06c7e0e8c4e7a33f5ce9409c8e262aaaa1976046e0acf473d75d9a`，
    Created `2026-12-15T20:33:36Z`（北京时间 04:33:36），size 920,357,285，`Config.User=10001:10001`；
    构建 04:06:32→04:34:02（1650s）。
  - 最终镜像上执行 `bash docker/scan-image-secrets.sh data2x:latest` → **rc=0、31 PASS / 0 FAIL**；
    `bash docker/selftest_seed.sh` → **rc=0、124 通过 / 0 失败**。
  - 上述 04:04 在较早镜像 `04d701…5583` 上的扫描复验结果已被最终镜像取代；最终镜像扫描是 deploy-hardening 在 04:34 重建完成后直接跑的，
    未再改 tag 为 `data2x:ci`；CI 中 docker job 执行的仍是 `docker build -t data2x:ci .` + `scan-image-secrets.sh data2x:ci`。
  - 注：最终镜像 04:06:32 开始构建；之后仅做 clippy 清理（无行为变化）与文档修订，镜像 digest 不对应最终提交的逐字节重建。
  - **GitHub Actions 上这一步尚未真实运行过**，首次 CI 以 runner 日志为准。
- **限制**：启发式门禁，不替代对构建上下文的 `git grep`/gitleaks，也不能证明镜像绝对无秘密；脚本白名单变更须同步评审。

## 6. 当前状态、限制与待办（如实）

本次交付（2026-12-16，本机）：

- 已编写 `.github/workflows/ci.yml`，并用本地 `scripts/e2e/ci_selfcheck.py` 做静态自检：**PASS=80 FAIL=0 WARN=0**
  （解析 YAML、核对 6 个 job 与必需命令、占位符/内网地址/真实口令粗筛、校验 5 份 compose 可解析）。
  `Dockerfile` 多 stage `web-builder` 已由 deploy-hardening 落地并 clean-context 重建成功（`data2x:latest`，User
  `10001:10001`）；`ci_selfcheck.py` 对真 Dockerfile 复跑为 `PASS=80 FAIL=0 WARN=0`（过渡期曾为 `PASS=77 WARN=1`，
  现已转硬断言：Dockerfile 缺 `web-builder`/`COPY --from=web-builder`，或 docker job 又回去预构建、缺镜像 secret 门禁，都会 FAIL）。
  docker job 现包含 `bash docker/scan-image-secrets.sh data2x:ci`（P1-10 门禁，见 §5.1）。
  `run_e2e.py --selftest` ALL PASS、`--dry-run` 退出 0。
- **未在 GitHub Actions 上实际运行过**：YAML 可解析 ≠ runner 上通过。首次 push/PR 后以 Actions 真实结果为准；
  可能需要修正依赖版本、`Cargo.lock`/`--locked` 一致性、clippy 新告警、Dockerfile 构建时长/网络等。
- **本机已执行的验证（2026-12-16 05:00 前后，lead）**：全量 `cargo test --workspace --offline` → **385 passed / 0 failed / 1 ignored**
  （lib 381 + 启动集成 4；`restore_drill_cli` 由 backup-dev 手工执行 exit 0/`ok=true`）；`cargo fmt --all -- --check`、`cargo check --workspace --all-targets --offline`、
  `cargo clippy --workspace --all-targets --all-features --offline -- -D warnings`、`npm run build`（`web/`）均 exit 0。
  Docker 由 deploy-hardening 完成 clean-context 构建、最终镜像 secret scan（31/0）与 selftest（124/0）；GitHub Actions 的完整 docker job 仍未实际运行。
  Docker job 依赖最终 Dockerfile（多 stage `web-builder`、非 root、无 cron 包）与上述扫描脚本；当前均已落地，若后续改动破坏它们，该 job 会失败而非假通过。
- **分支保护未配置**：需要仓库管理员按 §3 在 GitHub 设置 required checks；本地代码不会、也不能自动开启。
- **E2E 不在 CI 中执行**：CI 只跑 harness 离线自检；真实 HANA/MySQL/Doris 4.0.8、多 executor lease、managed 五角色 6 场景
  需按 `docs/E2E.md` 在隔离环境执行，当前均未执行。备份恢复的函数级 `restore_drill_cli` 已由 backup-dev 手工执行通过（exit 0、`ok=true`、4 文件 sha256 一致），
  但 managed 栈内 `--restore-drill` 尚未跑。
- **缓存与成本**：rust-cache 仅在 main 回写（节省 PR 缓存/防投毒），首次 PR 会冷编译；Docker job 每次无层缓存
  （干净构建耗时可达分钟级，超时设为 60 分钟）。
- **依赖安全**：本 workflow 未引入 `cargo audit`/`npm audit` 门禁（`npm ci --no-audit` 仅为降噪）；如需要另立任务接入，
  不要在本文件里默认打开会因上游漏洞公告随机失败的检查。
- 首次启用若 `secret-scan` 因**历史提交**失败：先 triage 是否真实凭据；真实凭据按 §5 轮换并清理历史，
  公开占位值才允许精确 allowlist；不得直接删除该 job 或放宽 `--exit-code`。
