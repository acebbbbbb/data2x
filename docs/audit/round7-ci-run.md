# Round 7 R7-08 — CI 运行记录（blocked: workflow_scope_missing）

- 日期：2026-12-17（记录时间 2026-12-17T15:52:13Z）
- 状态：**blocked / not_run**；`ci_passed=false`；**不能写成 CI 通过**
- Round7 基线：`e0afd83db2980688ce4e7a524e732b10e809a9d0`
- Round7 code_head（已 push）：`197e9bfbe02e089e33b3834373063e7da1e5751a`；remote main 同此 SHA
- 结构化记录：[round7-ci-run.json](round7-ci-run.json)

## 1. 结论

CI workflow 已写好并本地 YAML 校验通过，但**未能进入 GitHub**：`git push origin main` 被 GitHub 以缺少 `workflow` OAuth scope 拒绝：

```
refusing to allow an OAuth App to create or update workflow '.github/workflows/ci.yml' without 'workflow' scope
```

lead 已撤回包含 workflow 的未推送 commit（`b1dca836210a56107ee74dc51d8070e7acf104af`，reflog 可见），将 workflow 内容原样保留为 `docs/audit/round7-ci-workflow-pending.yml`（5330 bytes，sha256 `A2FBE422A894559A8D16C3AB76E4BDF3854465F0251061CA6C21C651BB458E03`，git blob `a4107059d8a00a130db620447cc3e38c5cec1e79`），并推送代码提交 `197e9bf…`。`.github/` 已从工作树移除以免后续 push 被拒。

因此：**没有 run id、没有 run URL、没有 job/step、没有 Actions 日志、没有 CI 结果**；`gh run list` 与 `gh workflow list` 均为空。Workflow 本身未被 GitHub 接受/运行；runner/额度问题也未实际测试（Actions API 显示已 enabled，`allowed_actions=all`，仓库 public、main 未保护）。

## 2. 预检（实际命令/结果）

| 检查 | 结果 |
|---|---|
| 仓库 | `acebbbbbb/data2x`，public，default branch `main`（`gh repo view --json ...`） |
| `.github` | 基线不存在（`Test-Path .github` false）；历史无 workflow/run |
| 分支保护 | `gh api repos/acebbbbbb/data2x/branches/main/protection` → HTTP 404 `Branch not protected` |
| Actions 配置 | `gh api repos/acebbbbbb/data2x/actions/permissions` → `{"enabled":true,"allowed_actions":"all","sha_pinning_required":false}` |
| gh 登录 | account `acebbbbbb`；token `gho_…`（keyring）；scopes **`gist`, `read:org`, `repo`** — **无 `workflow`** |
| 历史 | `gh workflow list` 空；`gh run list -L 5` 空（Round6 CI 未运行，符合任务书） |
| workflow 文件 | `.github/workflows/ci.yml` 写好后 `git status` 为 `?? .github/`；sha256 `A2FBE422…`、size 5330；PyYAML 结构解析通过（jobs=`web,rust,scripts-selftest`；on=`push,pull_request,workflow_dispatch`；steps 7/6/9）；无 actionlint |
| 本地旧分支 | `ci-workflow-pending` 仅本地（含旧 Round3 workflow），未在 origin、未合入 main，未采用 |

授权尝试：lead 执行 `gh auth refresh -h github.com -s workflow` 得到 device code 并打开 `https://github.com/login/device`，但默认 Chrome 是 GitHub 未登录状态，无可用 GitHub 登录凭据，无法完成授权；token 仍只有 `gist/read:org/repo`。

## 3. Workflow 设计（保留在 pending 文件）

路径：`docs/audit/round7-ci-workflow-pending.yml`（与作者版 `.github/workflows/ci.yml` 完全一致，sha256 同上）。

触发：`push` main（`paths-ignore: docs/**, **/*.md`）、`pull_request` main、`workflow_dispatch`；`permissions: contents: read`；无 secrets。

三个并行 job（no QA/Doris）：

1. **web**（ubuntu-latest，Node 22，timeout 30m）
   `actions/checkout@v4` → `actions/setup-node@v4`（npm cache）→ `npm ci --no-audit --no-fund` → `npm run check`（typecheck+eslint）→ `npm test`（Vitest）→ `npm run build` → `test -s dist/index.html`。
2. **rust**（ubuntu-latest，timeout 60m）
   `dtolnay/rust-toolchain@stable`（rustfmt+clippy）+ `Swatinem/rust-cache@v2` → `cargo fmt --all -- --check` → `cargo clippy --workspace --locked -- -D warnings` → `cargo test --workspace --locked --lib --no-fail-fast`。`CARGO_NET_OFFLINE=false` 覆盖仓库本地 offline 配置。
3. **scripts-selftest**（ubuntu-latest，timeout 45m）
   `checkout` **fetch-depth: 0**（report-claims 链需要 commit 历史）→ Node 22 `npm ci` → bash 循环 `scripts/__tests__/round6-*selftest*.mjs` 与 `round7-*selftest*.mjs` → `npx playwright install --with-deps chromium`（仅本地 fixture 用）→ `frontend_capture_selftest`、`frontend_visual_metrics_selftest`、`frontend_audit_selftest`（默认 26/27 127/127 版），所有输出 `--json=data/_testtmp/ci/*.json`（不写 docs）。**不连 QA 18877、不连 HANA/Doris、不跑真实后端 E2E。**

本地预验证（非 CI 结果）：Round7 最终 head `197e9bf` 上四个纯 Node selftest 已跑：claims 11/0、audit-records 21/0、mock-composition 15/0、revision-context 16/0（全部 exit 0）。Round6 clean 上 fixture 浏览器 selftest 结果：capture 9/9、visual 5/5（21/21）、audit 26/27（127/127）；**本轮 blocked 未把这些填成 CI pass**。

## 4. Push attempt 与结果

- lead 在 `197e9bf` 上创建 workflow commit `b1dca83`（subject `ci(round7): add GitHub Actions workflow (web, rust, scripts selftests)`），执行 `git push origin main`。
- GitHub 拒绝（原文见 §1）；证据还可在 local `.git/logs/HEAD` 看到 `b1dca83` 后 `reset: moving to HEAD~1`。
- 之后 lead reset 到 `197e9bf`，`git push origin main` 成功：`git ls-remote origin refs/heads/main` = `197e9bfbe02e089e33b3834373063e7da1e5751a`；worktree 无 `.github`；`gh run list`/`gh workflow list` 仍为空。

**未发生的事项**：没有 GitHub Actions run（run_id/run_url/jobs/steps 均 null/[]），没有 runner 分配，也没有任何 CI 日志；不能写成 external_blocked 以外任何“已执行/通过”。

## 5. 恢复步骤（拿到 workflow scope 后）

1. 用有 GitHub 登录的浏览器完成 `gh auth refresh -h github.com -s workflow` 的 device flow，或换用带 workflow 权限的 PAT/GitHub App 凭据；`gh auth status` 必须显示 `workflow` scope。
2. 还原：`cp docs/audit/round7-ci-workflow-pending.yml .github/workflows/ci.yml`（校验 sha256 = `A2FBE422A894559A8D16C3AB76E4BDF3854465F0251061CA6C21C651BB458E03`）。
3. 在 main 之上 commit 仅 workflow 文件并 `git push origin main`（push 自动触发）；或 Actions → CI → Run workflow（`workflow_dispatch`）。
4. 观察并记录：`gh run list --workflow=ci.yml`；`gh run watch <run-id>`；`gh run view <run-id> --json status,conclusion,jobs,url`；失败看 `gh run view <run-id> --log-failed`。
5. 把真实 run id/URL/status/conclusion/jobs/steps/日志摘录回填 `round7-ci-run.json` 与本文；若真实失败，按日志修真实问题（scripts 冻结需 lead 批准；不得删断言/伪称通过）。首次真正运行可能暴露 action/step 问题，需要以真实日志为准。

## 6. 相关文档（本轮已完成）

- 待纳入 workflow：`docs/audit/round7-ci-workflow-pending.yml`
- staging/真实后端评估：`docs/audit/round7-staging-backend-assessment.md`
- 真实环境验证计划：`docs/audit/round7-env-verification-plan.md`
- warnings 分类（他人产出，仅引用）：`docs/audit/round7-warnings-disposition.md`
- 真实后端 cursor：pagination-rust `docs/audit/frontend-real-cursor-round7.json`（最终版；interim `data/_testtmp/r7-http-only.json`）

## 7. 未验证/限制

- **CI：blocked / not_run**（workflow_scope_missing）；无 CI 通过、无 run id、无 job logs。runner/quota 未实际验证。
- Workflow 仅有本地 PyYAML 结构校验；actionlint 不可用；未在 GitHub 上解析/执行过。
- 真实环境（GPU/IME/读屏/Safari/Firefox/真机）全部 `not_verified`，见 `round7-env-verification-plan.md`。
- staging：QA 18877 real local backend + QA SQLite 已作候选；Runs view/all 因 Doris 503 blocked/not_verified；生产 HANA/Doris/新 dist 未验证，见 `round7-staging-backend-assessment.md`。
