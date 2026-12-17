# Round4 EVID-01 严格证据闭环 — 工具链说明、用法与自测

状态：工具与自测已落地；**round4 最终 manifest / checker 输出 / 报告尚未生成** —— 等 lead 给出最终 `code_head`、evidence 列表与命令后，按 §5 流程执行。
基线 HEAD：`973f62af65d48f2de958cab7008fb17bbdf7ffd2`（round4 开始）。未改产品代码/他人脚本/`.github`；未 commit/push。

## 1. 新增/升级文件

| 文件 | 作用 |
|---|---|
| `scripts/round4_lib.mjs` | round4 strict 常量/工具：schema 识别、`docs/audit` 全目录源码排除、命令脱敏、环境标识 `env-<sha256 前12>`、stale 判定 `computeStaleState`、claims sidecar 读取 |
| `scripts/round4_run_evidence.mjs` | **统一 runner**：按 spec 执行每项 evidence 命令，记录真实 `exit_code` / `started_at` / `finished_at` / `duration_ms` / `command(argv, 脱敏)` / stdout+stderr tail / status(passed/failed/blocked/skipped) / data_source；执行前后采集 clean 源码 state（`docs/audit` 整体排除），写 `docs/audit/frontend-evidence-runlog-round4.json` |
| `scripts/round4_manifest_impl.mjs` | round4 strict manifest 生成实现（由 `build_frontend_evidence_manifest.mjs` 在 round4 spec 时调用）：从 runlog 取真实执行状态与源码 state；生成 manifest v2、`declared_only`、`baseline_line_counts`、`test_files` sha、report/claims 绑定、evidence 绑定与 `build_warnings` |
| `scripts/round4_check_impl.mjs` | round4 strict consistency checker 实现（由 `frontend_evidence_consistency.mjs` 对 v2 manifest 时调用）：evidence_head/exit/status/时间/command/runlog 一致性、summary 重算 + declared_only、stale、report+claims、test_files、baseline、environment、mock 信号、CI 语义、`evidence_all_exit_zero` 由 checker 计算 |
| `scripts/build_round4_report.mjs` | **自动报告生成器**：从 manifest + evidence + 可选 comparison JSON + spec.report_sections 生成 `docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md` 与 `docs/audit/frontend-round4-report-claims.json`；自动区块含 SHA、状态表、命令、行数/字节、前后规模、测试计数、warning/blocked、截图数、性能前后绝对值（median/P95/max + 指标）、Mock/real、Doris 状态、环境、CI、test_files SHA |
| `scripts/__tests__/round4-evidence-selftest.mjs` | 自测：临时 mini git 仓库完整走 runner→evidence commit B→builder→report→builder→delivery commit C→strict checker，再跑负向 fixtures；另回归 round3/round2 legacy |
| `scripts/lib/evidence-common.mjs`（升级） | 新增/修正：`review_checks` 别名、`pagination`/`jobs_cursor`、`jobs_perf`/`jobform_perf`、`runs_virtual`、`doris` 适配器；`audit/behavior/capture/audit_selftest` 等补 `ok` 派生；`perf_trace` exit_code 缺失不再被当 failure；git 只读缓存（`clearGitTryCache`）；`finalizeExit` 支持 `result.exit_code`；**round2/3 legacy 行为保持** |
| `scripts/build_frontend_evidence_manifest.mjs`（升级） | 增加 round4 strict 分派（`spec_schema=v2` / `round=round4` / `strict=true` / `--round4`）；legacy round3 路径未改 |
| `scripts/frontend_evidence_consistency.mjs`（升级） | 增加 round4 strict 分派（检测 manifest_schema v2 / strict）；legacy round2/3 路径未改 |
| `docs/audit/round4-evidence-spec.template.json` | 可直接复制修改的 round4 spec 模板（含新脚本示例命令、baseline、test_files_from_git_diff、report_sections、verification/open_items/ci） |

## 2. Round4 strict 规则（manifest_schema = `data2x.frontend-evidence-manifest/v2`）

### 2.1 code_head / evidence_head 分离（自引用问题的处理）
- `code_head`：被测试源码 commit。由 runner 在**证据执行时**记录到 runlog；manifest 的 `source_fingerprint_sha256`、`worktree_clean`、`source_stable`、diff/untracked、`source` 全部取自 runlog 执行时的 clean state（不是生成 manifest 时的 HEAD）。因此可在证据 commit 之后重建 manifest，而源码绑定仍指向 `code_head`。
- `evidence_head`：包含全部证据的 commit。最终交付**必须非空、40 位小写 SHA、仓库可解析、是 code_head 的后代**；`null/pending` 在 strict checker 直接 **FAIL**（不是 warning）。
- 自引用处理：manifest 无法包含自身所在 commit 的 SHA。约定流程是 **code commit A → 证据(+runlog) commit B → 用 `--evidence-head=B` 生成 manifest/报告 → 交付 commit C（manifest+报告+claims+consistency 输出）**。`evidence_head=B` 必须包含 evidence JSON / runlog / 截图 / extra artifacts（sha256 逐个核对）；report 若在 B 中则核对 sha，若在 C 中则标 info（report hash 由 live + manifest 绑定校验）。`manifest` 自身不要求出现在 B（它记录 B）；checker 在 HEAD=C 时要求 `B` 是 HEAD 祖先且 `A→C` 之间**除 `docs/audit/` 外无任何变更**。
- 若 `evidence_head == code_head` → warning（应分两次提交）；`code_head`/`evidence_head` 不存在或非祖先 → FAIL。

### 2.2 每项 evidence 必备字段（manifest.evidence[]，来自 runlog）
`status` ∈ `passed|failed|blocked|skipped`；`exit_code`（整数；blocked/skipped 固定 `null`；无法取得时 null 必须带 error/reason，且不能 status=passed）；`started_at`/`finished_at`（ISO，finished≥started）；`duration_ms`；`command`（argv 数组或字符串；passed/failed 必填；检查器校验）；`code_head`；`source_fingerprint_sha256`；`data_source` ∈ `real|mock|mixed`（spec 必填）；`environment_id`（`env-<sha256(...)前12>`，由 evidence.environment 自动重算；blocked 最小证据回退 runlog.runner_environment）；`summary`（派生/声明）；`declared_only`；`binding`；`mock_signals`；`derive` 明细。

status 语义（checker 强制）：
- `passed`：`exit_code===0`；派生 summary `failed===0`/`failures===0`；无派生 fail issue；JSON 不得声称 blocked/failed/ok=false。
- `failed`：**最终交付不允许存在 failed 证据** → 直接 failure（`status:<key>:failed`）；仍允许 `exit_code=0`（带 error/reason 的脚本错误）或 null（带 error）。
- `blocked`：`exit_code===null`；必须有非空 `reason` 与 `next_action`；不计入 passed、不参与 `evidence_all_exit_zero`；若 JSON 声称 passed/ok → FAIL（blocked 伪装 passed）。尝试命令的真实退出码记 `attempt_exit_code`（可为 0/1/2…），不冒充通过。
- `skipped`：`exit_code===null` + `reason`；不计入 passed/exit-zero。
- runner 自动识别 evidence JSON 的 `result.status`/`status`/`summary.blocked>0`：如 Doris Python 脚本在阻塞时仍 `exit 0` 但 `result.status=blocked`，runner 会把 manifest status 记 `blocked`、`exit_code=null`、`attempt_exit_code=0`，`next_action` 取 evidence 顶层 `next_action` 或 spec.evidence[].next_action；不会因进程 exit 0 就记 passed。

### 2.3 摘要派生 / declared_only
- checker 对每份 evidence 用独立适配器从明细重算 canonical summary；manifest.evidence[].summary 必须与重算一致（缺字段/不一致 → FAIL）。
- 无法独立重算的字段必须出现在 `declared_only`（`[{field,value,reason}]`）：
  - 例：`audit` 的 `total`/`passed`（运行时断言计数器，无逐条断言明细；只核对 `total=passed+failed`、`failed=failures.length` 等代数关系）；`audit.summary.ok` 等；`behavior` 的 `legacy_total/...` 分类子计数（核对两类和 === total/passed）；`jobs_perf` 的 `expected_scenarios`、`valid_measured_samples`、`anomalies`、`rows`、`trace_files` 等脚本统计字段。
  - builder 自动把「`derivation` 为 declared」以及「summary 中存在但派生未覆盖」的字段放入 `declared_only`；checker 重新计算期望集合并要求 `declared_only` 恰好覆盖：缺 → FAIL；把可重算字段错标 declared_only → FAIL。
- `warnings`、`failures`、`blocked`、`skipped` 分开统计：checker 输出 `summary.evidence_status = {passed,failed,blocked,skipped}`、`status_counts`、`evidence_exit_summary{applicable,exit_zero,nonzero,missing_exit,blocked,skipped}`。warning 不是 failure，但不隐藏（保留明细/报告列出）。
- **`evidence_all_exit_zero`**：manifest 不得自证（builder 不写该字段，写 `exit_zero_policy: 'computed_by_checker_only'`）。checker 按 **applicable = status ∈ {passed, failed}** 计算：`all(exit_code===0)` 且无 missing_exit 且 `applicable.length>0`；blocked/skipped 不参与。若 manifest 自己带 `evidence_all_exit_zero` 且与 checker 计算不符 → FAIL（负向用例覆盖）。

### 2.4 源码绑定 / stale
- runner 在 clean worktree（`docs/audit` 整体排除）的 `code_head` 上运行；`worktree_clean!==true` 或 `source_stable!==true` → checker FAIL；`git_diff_binary_sha256`/`untracked_manifest_sha256` 必须为空 sha (`e3b0c442…`)，`untracked_files`/`tracked_changed_files` 为空。
- **报告/证据/输出不自指**：严格模式把 `docs/audit` 整个目录从源码 state 排除（另有 `spec.exclude`/EVIDENCE_OUTPUT_EXCLUDES）；manifest/consistency/report 输出都在 docs/audit。报告 hash 只进 manifest.report（不进 source fingerprint）。
- **测试文件 SHA256**：`manifest.test_files[] = {file,sha256,bytes,total_lines}`；来源 = `spec.test_files` ∪ `spec.test_files_from_git_diff`（baseline_head..code_head 中匹配 `*.test.*`/`__tests__`/`*selftest*.mjs` 的文件）；checker 逐个重算（live 或 code_head blob）比对；为空 → FAIL。
- **stale 判定**（checker，实时 git）：
  1. `code_head` 必须是 `evidence_head` 祖先；`evidence_head` 必须是当前 HEAD 祖先（或相同）；
  2. `git diff --name-only code_head HEAD` 中除 `docs/audit/**`（及 manifest/runlog/report/claims/screenshots/extra/evidence_paths 的精确路径）外不得有任何文件；
  3. 工作树相对 `code_head` 的非证据改动、非证据未跟踪文件必须为空（`collectSourceState` 以 docs/audit 等排除后 `worktree_clean===true`）；
  4. `HEAD` 仍等于 code_head 时还要求 live fingerprint === manifest。
  任一不满足 → `stale=true` + failures（`stale:reason`/`stale:summary`），exit 1。提交源码变更后（即使已 commit）证据即 stale。**证据 commit 之后只能再提交 `docs/audit/` 下的 manifest/报告/claims/consistency 输出**（证据 commit B 已包含 evidence/runlog/截图；交付 commit C 只放交付物）。

### 2.5 报告一致性
- `manifest.report = {path,sha256,bytes}` 必须存在且 live 匹配；缺失/被改 → FAIL。`--report=<md>` 可覆盖 claims 文本检索目标。
- 报告必须包含完整 `code_head`、完整 `evidence_head`、全部 evidence key；blocked 的 reason 片段缺失 → warning。
- `report_claims` 必须非空（由 report builder 自动生成）；每条 `{file,text,value}`：`value === source_line_counts[file].total_lines`；`text` 逐字出现在报告且必须包含 `value`（否则 FAIL：防止 value 对但正文仍写旧数字）。
- report builder 自动生成 `docs/audit/frontend-round4-report-claims.json`（`claims` + 报告 sha/bytes）；manifest builder 读取 `spec.report.claims_file` 或 `spec.report_claims_file` 自动嵌入。报告 hash 绑定 + claims 校验 + SHA/evidence key 存在性共同保证报告数字不是人工抄写。
- 报告按任务书 §8 结构自动生成 12 节 + 附录（证据执行状态/命令、源码行数/字节、截图、环境、CI、build_warnings、复核命令）；叙述来自 `spec.report_sections`（键：completed/incomplete/jobs/runs/jobform/doris/perf/test_details/data_sources/risks/next_round）。
- 性能对比自动读取 comparison JSON（`spec.perf_comparison_file` / `extra_artifacts` key 含 perf_compar* / `docs/audit/*perf*compar*.json`），渲染 baseline/after 的 median/P95/max + 其它指标（绝对值与变化率同时给出），并列出 comparison limitations/notes。
- 文件行数/字节统一 `total_lines` 口径（含空行；LF 字节数；末尾无换行补计）；`non_empty_lines` 仅参考。`baseline_line_counts` 从 `spec.baseline_head`（默认 973f62a，可改）的 git blob 自动计算，checker 重算核对。
- `declared_only` 明细在报告 §9.1 与风险提示中自动列出；warning 合计自动统计并说明非 failure。

### 2.6 CI / 数据来源
- CI：与 round3 同语义（严格模式也沿用）：`status=external_blocked` + `workflow_in_main:false` + `actions_run:null` 合法；`actions_run:true` 必须有 `workflow_in_main:true` + 合法 GitHub Actions run URL；`workflow_in_main:true` 必须能在 `code_head` 的 `.github/workflows` 读到 workflow；`status=verified` 但 run 非 true 或不在 main → FAIL；pending yml 存在只记录 info，不推断已运行。
- `data_source`（证据级）必须 `real|mock|mixed`：`real` 但 evidence 有 mock 信号（`mocked_responses>0`、`scenarios[].mocked=true`、`data_source.kind=mocked|mixed`、顶层 `mocked:true` 等）→ FAIL；`mock|mixed` 无记录信号 → warning；缺失 → FAIL。
- `verification.classifications` 由 builder 按 data_source 自动生成（也可 spec 显式覆盖）：`real` 与 mock 信号冲突、`mocked:false` 与 mock/非 real data_source 冲突、`mocked:true` 与 data_source=real 冲突 → FAIL。`real_environment_verified:true` 必须给 `external_evidence[{what,file}]` 且文件存在；否则 `not_verified[]` 应列出未验证真实环境（为空 warning）。
- 环境：manifest.environment 自动来自 evidence.environment（node/npm/playwright/browsers/edge/os/timezone/locale + per_evidence environment_id/source）或 runlog runner_environment（blocked 最小证据）；每个 evidence 的 `environment_id` 由 checker 重算核对（不匹配 → FAIL）。

## 3. 新 round4 evidence 类型适配（`evidence-common.mjs`）
| kind（spec 可写；schema 自动推断） | 识别 schema | 派生/核对 |
|---|---|---|
| `jobs_cursor` | `data2x.frontend-jobs-cursor-round4/v1` | results[] 的 total/passed/failed；顶层 total/passed/failed；summary total/passed/failed/warnings/ok/…；其余 summary 字段（mode/mock_checks…）→ declared_only |
| `runs_virtual` | `data2x.frontend-runs-virtual-round4/v1`（`json.schema`） | canonical total/passed/failed = measured samples total/ok；`scenario_count`；`checks_total/passed/failed`（checks[] `pass` 布尔）；summary.source_stable/served_assets_stable；无 JSON exit_code 时由 runlog 进程码承担 |
| `jobs_perf` / `jobform_perf` | `data2x.frontend-jobs-perf-round4/v1` / `...jobform-perf...` | canonical total=scenarios.length；failed=unique(failures[].scenario)；passed=total-failed；summary.scenarios/expected_scenarios；warnings/failures；expected_scenarios/valid_measured_samples/anomalies/rows/trace_files → declared_only |
| `doris` | `data2x.doris-round4-evidence/v1`（`json.schema`） | cases[].status → total/passed/failed/blocked/skipped；summary total_cases/passed/failed/blocked/skipped/ids；result.status 一致性；顶层 `code_head`/`worktree_clean` 作 JSON 绑定；`data_source=real`；无 source_fingerprint 时只 warning（runlog 权威绑定） |
| `review_checks` / `pagination` | 原 round3 schema | 已补显式适配（round3 遗留 warning 消除） |
| `audit` / `audit_selftest` / `behavior` / `job_safety` / `draft_recovery` / `draft_concurrency` / `performance` / `perf_trace` / `visual_metrics` / `visual_metrics_selftest` / `review` / `capture` | 原 schema | 保留 round3 适配器（在 round4 中同样可用；`audit.total/passed` 等进 declared_only） |
未知 kind：generic（results/checks/scenarios）；要求 `declared_only` 覆盖未派生字段；会有 `generic-kind` warning，不假装全验证。

## 4. 命令与 spec schema
```powershell
cd "E:\SW Upload\DATA2X Project\data2x"
# 0) 先提交功能代码 + 本轮工具（clean worktree；docs/audit 输出可未跟踪，会被排除）
# 1) spec：复制模板，按 lead 最终 evidence 列表/命令填写（data/_testtmp 已 gitignore；也可放 docs/audit）
Copy-Item docs\audit\round4-evidence-spec.template.json data\_testtmp\round4-evidence-spec.json
# 2) 运行证据（真实 exit_code/时间/命令/源码 state → runlog；可 --dry-run 先看命令；--only=key 部分重跑合并；--force 覆盖）
node scripts/round4_run_evidence.mjs --spec=data/_testtmp/round4-evidence-spec.json
# 3) 提交证据 + runlog + 截图 → evidence commit B；记录 B 的 SHA
git add docs/audit && git commit -m "docs(audit): round-4 evidence"    # 例；由 lead 执行
# 4) manifest draft（报告缺省 report=null；--evidence-head=B 记录证据 commit）
node scripts/build_frontend_evidence_manifest.mjs --spec=data/_testtmp/round4-evidence-spec.json `
  --out=docs/audit/frontend-remediation-round4-final.json `
  --evidence-head=<B_SHA>
# 5) 自动报告 + claims sidecar（从 manifest/evidence/comparison/spec.report_sections）
node scripts/build_round4_report.mjs --manifest=docs/audit/frontend-remediation-round4-final.json `
  --spec=data/_testtmp/round4-evidence-spec.json
# 6) 重新生成 manifest（纳入 report sha256/bytes + report_claims）；新文件只写入 docs/audit
node scripts/build_frontend_evidence_manifest.mjs --spec=data/_testtmp/round4-evidence-spec.json `
  --out=docs/audit/frontend-remediation-round4-final.json `
  --evidence-head=<B_SHA>
# 7) 提交 manifest + report + claims（+ consistency 输出）→ delivery commit C；记录 C
git add docs/audit && git commit -m "docs(audit): round-4 manifest, report, consistency"
# 8) strict checker（在 C 之后运行；输出 docs/audit/frontend-evidence-consistency-round4-final.json）
node scripts/frontend_evidence_consistency.mjs `
  --manifest=docs/audit/frontend-remediation-round4-final.json `
  --json=docs/audit/frontend-evidence-consistency-round4-final.json
# 期望 exit 0，ok=true，stale=false，failures=[]；报告/证据/runlog 均通过绑定
```
- 也可先试：`node scripts/round4_run_evidence.mjs --spec=... --dry-run`；`--only=key1,key2` 合并重跑（要求 code_head/fingerprint 未变）；`--force` 覆盖；`--allow-dirty` 仅诊断（最终 checker 会失败）。
- builder 额外参数：`--runlog=<path>`、`--evidence-head=<sha>`、`--out=<path>`、`--claims-out=<path>`、`--strict`（legacy 用；round4 恒严格）；`--round4`（强制 round4 spec 需 `round4` 标志位，实际 spec 里 v2 自动识别）。
- `DATA2X_EVIDENCE_ROOT=<checkout>` 仍可用于隔离/历史复核（所有脚本共同读取）。
- runner 退出码：0=runlog 已写且无 failed（blocked/skipped 允许）；1=有 failed；2=spec/源码 state 错误（如 worktree dirty、code_head 不匹配、runlog 合并基线不一致）。
- strict checker 退出码：0=无 failure；1=有 failure（含 missing evidence_head、stale、exit/status/summary/report/runlog 等）。

### spec 字段速查（v2）
- 顶层：`spec_schema:"data2x.frontend-evidence-spec/v2"`、`strict:true`、`round:"round4"`、`task/repo/branch`、`code_head:null`（runner 记录当前 HEAD；若显式给出必须等于 HEAD）、`evidence_head:null`（最终由 `--evidence-head` 或此字段给 B；最终不得 null）、`baseline_head`、`baseline_files[]`、`evidence[]`、`screenshots[]`、`source_files[]`、`test_files[]`、`test_files_from_git_diff:{baseline_head}`、`extra_artifacts[{key,file}]`、`perf_comparison_file`、`evidence_paths[]`（允许 stale 的额外证据路径）、`report:{file,claims:[],claims_file}`、`report_sections{}`、`ci{}`、`environment{}`、`verification{classifications{},real_environment_verified,not_verified[],external_evidence[]}`、`open_items[]`、`exclude[]`、`generatedAt?`。
- `evidence[]`：`{key,file,kind,data_source:'real'|'mock'|'mixed',data_source_note?,next_action?,claims?,declared_only?:[field],run:{argv:[...],timeout_ms?,cwd?,env?} | {blocked:{reason,next_action,argv?}} | {skipped:{reason,argv?}}}`。`run.argv` 为真实命令（node/python 等）；Windows 下 `npm*.cmd` 会 shell 执行；敏感参数会在 runlog 里脱敏。
- `screenshots[]`：`{key,dir,recursive?(默认 true),note?}`；builder 递归/单层遍历写逐文件 `{path,bytes,sha256}`、count/images/bytes_total/tree_sha256；checker 重算。
- `report_sections`：见 §2.5；字符串或字符串数组（数组按行拼接）。

## 5. 自测结果（`scripts/__tests__/round4-evidence-selftest.mjs`）
最近一次运行（2026-12-17，基线 HEAD 973f62a + 工作区 round4 工具；包含 JSON 级 fingerprint 宽容降级最终版）：**`round4-evidence-selftest: passed=73 failed=0`，exit 0**（本次耗时约 374s；机器负载高时 git/node 启动慢，历次 160–375s）；日志：`data/_testtmp/round4-evidence-selftest.log`。覆盖：
- **正向 mini repo 全链路**（独立临时 git 仓库）：runner 真实运行 2 个 node evidence + 1 个 blocked Doris（无命令 → runner 写最小 blocked 证据），记录真实 exit/时间/命令/源码 state；`evidence commit B`；builder draft（report=null）；report builder（自动报告+3 条 claims sidecar）；builder final（报告 hash/claims 绑定）；`delivery commit C`；strict checker exit 0：`ok=true, strict=true, stale=false, evidence_all_exit_zero=true, status={passed:2,blocked:1,failed:0,skipped:0}`；evidence_head 内容/runlog/declared_only/test_files/baseline/report/claims 全部 pass。
- **负向（均 exit 1 / ok=false，期望 failure id 命中）**：evidence_head 缺失/pending；exit_code 缺失；summary 与明细不一致；data_source 缺失；blocked 伪装 passed；evidence_all_exit_zero 自称 false/true 与真实不符；declared_only 缺失；report hash 篡改；report claim value 篡改；runlog hash 篡改；environment_id 不一致；test_files 缺失；未提交源码变更 stale；提交源码变更后 stale（CLI）；reset 后正向复测仍 OK。
- **legacy 回归**：round3 旧 manifest（在独立 worktree @HEAD 上、避免并行改动行数漂移）→ OK 0 failures；round2 旧 manifest → 仍只检出已知 `summary:performance:performance:summary-warnings-count`（1 failure）。
> 精确通过数见日志末行（`round4-evidence-selftest: passed=… failed=0`）。

## 6. 遗留风险 / 限制（需 lead 最终确认）
1. **本笔记撰写时最终 round4 manifest/报告/checker 尚未生成**；`docs/audit` 中已有的是队友进行中的 baseline/draft 文件，不是最终证据。最终需按 §4 在最终 `code_head` 的 clean worktree 上重跑 runner（不要复用 code_head 不同的 runlog；runner 会拒绝合并）。
2. **证据脚本的排除列表**：runner/builder/checker 在 round4 把 `docs/audit` 整体排除；但各 evidence 脚本自己的 `source_fingerprint_sha256` 取决于它们自己的 excludes。若某脚本只排除部分 `docs/audit` 文件而遗漏新输出（如 traces 目录、spec、comparison），它计算的 fingerprint 会与 runlog/其它证据不同 → strict checker 会报 `binding:<key>:json-fingerprint`。解决：让脚本排除整个 `docs/audit`（或补齐 `audit-meta.mjs` 的 `EVIDENCE_OUTPUT_EXCLUDES` 清单：round4 新文件、`frontend-perf-round4-traces`、round4 jobs/jobform/runs/doris 输出等）。**这是最终运行前最可能需要协作修复的点。**
   - 已实现的宽容/诚实降级：若 evidence JSON 的 `git_head/code_head === code_head`、`source_stable!==false`、且 `worktree_clean===true` 或 dirty 清单全部在 `docs/audit/` 下（脚本 excludes 未覆盖其它证据输出），则 JSON 级 `worktree_clean=false` / `source_fingerprint` 与 runlog 不一致只记 **warning**（`json-worktree-evidence-only` / `json-fingerprint-scope`），不 fail；runlog 的 clean source state + evidence sha256 仍为权威绑定。若 dirty 含任何 `docs/audit` 之外的源码/未跟踪文件，仍 fail。**建议仍让脚本显式排除 `docs/audit`**（当前 `audit-meta.mjs#EVIDENCE_OUTPUT_EXCLUDES` 尚未含任何 round4 文件；`frontend_jobs_perf_round4.mjs` / `frontend_jobform_perf_round4.mjs` 的 `excludes=[OUT,traceRel,NOTES]` 也未含 docs/audit；`frontend_jobs_cursor_round4.mjs` 用 `EVIDENCE_OUTPUT_EXCLUDES+OUT`）。最终若只有这些 warning，checker exit 0，但报告/notes 会保留这些 warning 供 lead 决定是否重跑消除。
3. **Doris Python 证据**：其 JSON 没有 `git_head`/`source_fingerprint_sha256`（有 `code_head`、`worktree_clean`、`source_files_sha256`），checker 对 JSON 级 git 绑定用 `code_head` 并放宽 fingerprint 为 warning（runlog 仍是权威绑定，evidence sha256 + 源码 state + clean worktree）。若要求 JSON 内也带 source_fingerprint，需要 Doris 脚本 owner 补字段。Doris 脚本在 blocked 时退出 0；runner 已按 `result.status=blocked` 自动记 blocked + exit_code=null + attempt_exit_code=0 + next_action（从 spec.evidence[].next_action 或 evidence 顶层取）。若 lead 用 `run.blocked` 包裹 Doris 命令，也同样支持（`attempt_exit_code` 保留真实退出码）。注意 `doris-round4-prefix-discovery.json` 是探索/草稿证据，不是最终 `--output` 轮次证据。
4. **jobs/jobform perf 证据**没有顶层 total/passed/failed；适配器以场景为粒度（failed=失败场景去重数）；`expected_scenarios/rows/valid_measured_samples/anomalies/trace_files` 为 declared_only。若最终脚本 summary 字段改名/新增，需同步适配器，否则 checker 会报 declared_only 或 summary mismatch（不会静默通过）。
5. **runs_virtual 报告**没有顶层 exit_code（JSON）；由 runlog 进程退出码提供；若带 `--assert` 且 checks 失败，进程 exit 1 → runner 记 failed → strict checker 失败。`checks` 字段在未 `--assert` 时可能为 null；适配器兼容。
6. **audit 等旧适配器**：`audit.total/passed` 仍是 declared_only（运行时断言计数）；`behavior` 子计数只核对和；`performance.metrics`/`visual_metrics.summary` 为脚本逻辑镜像，上游改聚合规则需同步 `evidence-common.mjs`（否则 mismatch 报错）。
7. **evidence 文件在 runlog 后被改**：builder 直接 fatal（runlog sha 不符）；若改 manifest 副本测试，checker 报 hash 不一致。**不要手改 evidence/manifest 里的数字**；改 spec/脚本后重跑 runner/builder/report。
8. **stale 判定**把 `docs/audit/**` 全部视为证据输出（允许 code_head 后变化）；若后续提交修改了 `docs/audit` 之外的非源码文档/配置，也会被判 stale（需在 code_head 提交或放入证据路径声明）。
9. **报告自动生成**：`build_round4_report.mjs` 读取的 `report_sections` 叙述由 lead 填写；自动区块不可手改（改了 report → manifest.report.sha256 不匹配 → checker fail；须重跑 report→builder）。报告行数 claims 由 report builder 生成；**若在 report 生成后又跑了 builder 使 source_line_counts 变化**（如报告本身行数变化）需重跑 report→builder→report→builder 直至稳定；当前流程 report 一次→builder 一次已稳定（claims 覆盖非报告文件；报告自身行数变化只影响 manifest.source_line_counts，不影响 claims 文本；checker 行数校验用 live 报告匹配 builder 后值）。
10. **CI**：本轮用户明确不改 `.github`/CI；`ci.status=external_blocked` 是预期；若 lead 另有真实 Actions 运行，必须填 `workflow_in_main:true` + `actions_run:true` + Actions run URL，checker 不联网校验 URL 可访问性/内容真实性。
11. **性能/真实性**：证据中的 mock/混合数据由 `data_source` + verification + 报告 §10 显式声明；不代表真实 Doris/GPU/生产 P75。Doris 仅在 QA 隔离环境可用；真实生产未验证。
12. **工具在最终 code_head 上自身也要提交**：`scripts/round4_*.mjs`、`scripts/build_round4_report.mjs`、`scripts/__tests__/...`、修改后的 `build_frontend_evidence_manifest.mjs`/`frontend_evidence_consistency.mjs`/`lib/evidence-common.mjs` 必须包含在 evidence 执行的 clean code_head 中（否则 runner 会因 worktree dirty 拒绝，或 code_head 后变更被 stale 判失败）。
13. **legacy**：round2/round3 检查器行为保持；round3 旧 manifest 仍为 `evidence_head=null/pending`（legacy 仅 warning），不会因 round4 严格规则被误伤；新 round4 manifest 用 v2 schema 自动走 strict。
14. 自测为 temp mini repo + 合成 fixture；真实 round4 证据（真实 QA/Doris/性能数据）需以最终 runner/checker/report 输出为准。`data/_testtmp` fixtures/日志不提交（gitignored）。
