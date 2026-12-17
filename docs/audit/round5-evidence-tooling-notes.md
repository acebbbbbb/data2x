# Round5 EVIDENCE-01 工具链设计、用法与迁移说明

状态：工具已实现并通过自测（尚未生成最终 round5 manifest/report/checker 输出——等最终 evidence 文件齐/lead 最终清单）；Round4 证据与脚本保持静态/兼容。Round4 基线 main=`fe1e2949e40b7ddd7957102d33f605cb7c7306aa`；**最终 code_head=`06d2cee78a2141832fa5028ef75a3fa773f8b1a6`**（main；dist `index-DCm04X3e.js`；此前 3b9ae1c→8f7add8→7f55307 均为中间 commit，旧 after 一律作废）。最终证据必须在 clean `06d2cee` 上产生（git_head=06d2cee、worktree_clean=true、source_stable=true、served index-DCm04X3e.js）。

## 0. 相对 Round4 的根因修复（任务书 §8 / §11.3 / §12）

| Round4 缺口 | Round5 修复 |
|---|---|
| producer 与 validator 混在一个 `run` 记录：`runs[].exit_code` 是**只读校验器**的 exit 0，不是 producer 的；`runs_virtual_after` 等 JSON 缺 `exit_code`/顶层 `source_fingerprint` | **producer / validator 分离**：`round5_run_evidence.mjs --phase=producer` 真实 spawn producer，记录真实 `exit_code/started_at/finished_at/command` 并把统一 producer 字段写入 evidence JSON 顶层（只增补元数据，payload 投影哈希不变）；`--phase=validate` 独立运行只读 validator，写 runlog.validator_runs 与 manifest 的 validator 字段。**validator exit 0 绝不再填 producer 结果**。 |
| `head_at_generation` 只输出 info，旧 SHA 无法解析（本地被重写/未 push 的孤立 commit） | builder 写前 `git cat-file -e <sha>^{commit}` + ancestry/branch 校验；checker 硬性校验 commit existence、`code_head → evidence_head → head_at_generation → HEAD`、`refs/heads/<branch>` 包含；`--require-remote` / `ROUND5_REQUIRE_REMOTE=1` 还要求远端 `<remote>/<branch>` 包含（最终 push 后复核）。 |
| 报告没有“report commit”；报告自引用 commit 的固定点问题 | 定义 `report_commit` = **首次交付报告/manifest 的 commit C**；manifest `--report-commit=C` 回填并要求 C 的 tree 包含报告、C 为 evidence_head 后代且在 HEAD 历史内；报告正文包含 C。采用两次交付（C → 用 C 重建 report/manifest → D）。 |
| `data_source=mixed` 缺 mock/real 组成、mock 信号不分类 | evidence JSON 必须含 `mock_signals`（categories + real_components + note）；自动扫描 raw + `spec.evidence[].mock_composition` 声明合并；validator/checker 核对 real 无 mock、mock/mixed 有分类、mixed 有 real 组成、auto 信号必须记录；缺/mismatch **FAIL**。 |
| 缺 runlog 时 builder 直接 fatal 或无法表达 blocked | builder：缺 producer runlog → 所有 evidence 诚实 `blocked / exit_code=null / producer=null`（不猜 0/passed）；缺 producer record → blocked；缺 validator record → blocked；producer failed/validator failed → failed；producer passed+validator passed/exit0 才 passed。 |
| strict checker 缺 §8.4 12 类负向自测 | `scripts/__tests__/round5-evidence-selftest.mjs` 覆盖 1..12 + missing-runlog + direct mock/fields unit；结果见 §6。 |

## 1. 新增/修改文件

| 文件 | 作用 |
|---|---|
| `scripts/round5_lib.mjs` | v3 常量（spec/manifest/runlog/consistency/evidence/blocked schema）、`PRODUCER_FIELDS`、payload 投影哈希、`analyzeHeadFix`（existence/ancestry/branch/remote）、`validateProducerFieldsInJson`、`round5Paths` |
| `scripts/round5_mock_signals.mjs` | `detectAutoMockSignals`（page_route/fixture_response/synthetic_db/mock_delay/mocked_data + real hints）、`buildMockSignals`、`validateMockSignals` |
| `scripts/round5_run_evidence.mjs` | **统一 producer/validator runner**（`--phase=producer|validate|all`；`--only`、`--force`、`--dry-run`、`--allow-dirty`（仅调试））；真实 spawn 捕获；producer wrapper 写入标准字段 + payload 投影校验；validator 单独运行记录；写 `docs/audit/frontend-evidence-runlog-round5.json` |
| `scripts/round5_validate_evidence.mjs` | 只读 validator：evidence JSON ↔ producer runlog 逐字段（status/exit/time/command/code_head/fp/data_source/environment_id）、sha/bytes、payload 投影、raw fp 核对、summary/明细、mock、environment_id、code_head 存在性；producer failed 但 JSON 可读仍可 exit0（整体由 producer 状态决定）；**validator exit 0 ≠ passed** |
| `scripts/round5_manifest_impl.mjs` | v3 builder（`buildRound5Manifest`）；producer/validator 分开；overall status 合成；head_at_generation/report_commit 校验；mock 核对；缺 runlog → all blocked helper |
| `scripts/round5_check_impl.mjs` | v3 checker（`runRound5Check`）；在 Round4 全量检查基础上加：producer/validator 分离、payload 投影、overall 状态推导、head_at_generation/report_commit、mock 严格核对；output `consistency_schema=data2x.frontend-evidence-consistency/v3` |
| `scripts/build_round5_report.mjs` | Round5 自动报告（§12.2 15 节）+ claims sidecar（`data2x.round5-report-claims/v1`） |
| `scripts/build_frontend_evidence_manifest.mjs` / `scripts/frontend_evidence_consistency.mjs` | 入口新增 round5（spec v3 / manifest v3）分派；round4/legacy 路径保留 |
| `scripts/lib/evidence-common.mjs` | 新增 `runs_inp` 适配器（`data2x.frontend-runs-inp-round5/v1`）；其余 round4 适配器不变（round5 perf jobs/runs schema 可走 `jobs_perf` 适配：summary.scenarios/expected_scenarios/failures/warnings + scenarios[].measured_runs_*；`data2x.frontend-perf-round5-jobs|runs`） |
| `scripts/__tests__/round5-evidence-selftest.mjs` | 自测（mini repo + bare remote；§8.4 1..12、missing runlog、direct units） |
| `docs/audit/round5-evidence-tooling-notes.md` / `round5-evidence-spec.template.json` | 本说明 + spec 模板（待最终确认，不生成最终 manifest） |

## 2. Round5 schema（v3）

### 2.1 spec（`spec_schema: data2x.frontend-evidence-spec/v3`, `round: round5`, `strict: true`）
```jsonc
{
  "spec_schema": "data2x.frontend-evidence-spec/v3", "strict": true, "round": "round5",
  "branch": "main", "baseline_head": "<40hex>", "baseline_files": [...],
  "evidence": [{
    "key": "runs_virtual_after", "file": "docs/audit/frontend-runs-virtual-round5-after.json",
    "kind": "runs_virtual_round5 | runs_inp | jobs_virtual | jobs_perf | audit | behavior | ...",
    "data_source": "real | mock | mixed",
    "data_source_note": "…",
    "mock_composition": {                       // mixed/mock 建议显式；wrapper 还会自动扫描 raw
      "categories": [{"category": "page_route|fixture_response|synthetic_db|mock_delay|mocked_data", "detail": "…"}],
      "real": [{"component": "真实 QA 页面/build", "detail": "…"}], "note": "…"
    },
    "producer": { "argv": ["node", "scripts/<producer>.mjs", "..."], "timeout_ms": 3600000, "env": {} },
    // 或 producer:{blocked:{reason,next_action}} / {skipped:{...}}
    "validator": { "argv": [...] }             // 可省略：默认 node scripts/round5_validate_evidence.mjs --key=... --kind=... --file=... --runlog=...
  }],
  "screenshots": [...], "source_files": [...], "test_files": [...] / "test_files_from_git_diff": {"baseline_head":"..."},
  "extra_artifacts": [...], "perf_comparison_file": "docs/audit/frontend-perf-round5-comparison.json",
  "report": {"file": "...ROUND5_FINAL_REPORT.md", "claims": [], "claims_file": "docs/audit/frontend-round5-report-claims.json"},
  "report_sections": { "modified_files":"…","jobs_virtual":"…","jobs_append":"…","jobs_scale":"…","runs_sticky":"…","runs_cache":"…","runs_inp":"…","fairness":"…","audit":"…","test_details":"…","incomplete":"…","risks":"…","next_round":"…" },
  "round5_report": {                           // §12.2 结构化数据（数字由 lead/证据提供；builder/report 不编造）
    "modified_files":[{"file":"…","problem_id":"JOBS-VIRTUAL-01","change":"…"}],
    "jobs_virtual_points":["…"], "jobs_append_rows":[…],
    "jobs_scale_rows":[{"loaded":100,"rendered_entries":…,"dom_nodes":…,"heap_mb":…,"inp_median_ms":…,"inp_p95_ms":…,"long_task_max_ms":…}],
    "runs_sticky_rows":[{"records":1000,"groups":…,"lookups":…,"max_comparisons":…}],
    "runs_cache_rows":[{"stage":"…","measured_keys":…,"heap_mb":…,"append":"…"}],
    "runs_inp_rows":[{"scenario":"…","n":20,"inp_median_ms":…,"inp_p95_ms":…,"inp_max_ms":…,"debounce_ms":240,"long_task_max_ms":…}],
    "runs_inp_segments":[{"segment":"API+parse","median_ms":…,"p95_ms":…,"max_ms":…}],
    "fairness_rows":[{"scenario":"…","baseline":"…","after":"…","comparable":true,"note":"…"}],
    "audit_before_after_rows":[{"metric":"…","before":"…","after":"…"}],
    "audit_negative_rows":[{"case":"…","expected":"…","result":"…","pass":true}],
    "test_results":[{"suite":"…","result":"…","exit_code":0,"log":"…"}],
    "unfinished":["…"], "external_limits":["…"], "not_verified":["…"], "notes":"…"
  },
  "ci": {…}, "verification": {…}, "open_items": […]
}
```

### 2.2 evidence JSON（producer 实际运行；wrapper 写入顶层）
必需字段（`PRODUCER_FIELDS`）：`status`, `exit_code`, `started_at`, `finished_at`, `command`（脱敏 argv 数组）, `code_head`, `source_fingerprint_sha256`, `data_source`, `environment_id`；另需 `mock_signals`（见 §2.4）与 `evidence_schema: "data2x.round5-evidence/v1"`（wrapper 写入）。
- `status` = **producer 实际** `passed|failed|blocked|skipped`；`exit_code` = 真实 producer 进程退出码（未执行/缺输出可为 null；blocked raw-declared 可保留真实 0）。
- 保留 raw 测量字段（results/scenarios/summary/…）不改；`raw_evidence_sha256`、`payload_projection_sha256` 记在 producer runlog；wrapper 仅增补元数据（不含测量字段），并断言投影哈希一致。
- `environment_id` 由 raw `environment`（或 runlog runner_environment 回退）经 `round4_lib.environmentIdentity` 计算 `env-<sha12>`；validator/checker 重算。
- `data_source` 必须与 spec 一致（wrapper 写 spec 值）；`mock_signals` 必须与 `data_source`/raw 自动信号一致。

### 2.3 runlog（`docs/audit/frontend-evidence-runlog-round5.json`, `runlog_schema: data2x.round5-runlog/v1`）
- 顶层同 round4：`spec{path,sha256}`、`code_head`、`branch`、`source_fingerprint_sha256`、`worktree_clean`、`source_state`、`source_stable`、`source` / `source_end`、`git_diff_binary_sha256`、`untracked_manifest_sha256`、`excluded_from_source_hash`、`started_at/finished_at`、`runner_environment`；
- **`producer_runs[]`**（真实 producer 进程）：`key,evidence_file,kind,status,exit_code,started_at,finished_at,duration_ms,command_argv,command_display,cwd,code_head,source_fingerprint_sha256,data_source,environment_id,evidence_sha256,evidence_bytes,raw_evidence_sha256,payload_projection_sha256,payload_unchanged,raw_* (raw command/status/exit/times/fp),attempt_exit_code,error,reason,next_action,stdout_tail,stderr_tail,artifact_schema`。
- **`validator_runs[]`**（独立 validator 进程）：`key,evidence_file,evidence_sha256,evidence_bytes,validator_status,validator_exit_code,validator_started_at,validator_finished_at,validator_duration_ms,validator_command,validator_command_display,cwd,error,reason,stdout_tail,stderr_tail`。
- 两数组分开；validator phase 不修改 producer_runs。

### 2.4 mock_signals 分类
`mock_signals = { data_source, categories:[{category,detail,evidence:'auto'|'spec'}], real_components:[{component,detail,evidence}], composition_note, auto_detected_categories, source }`
- 分类：`page_route`（page.route/route.fulfill/route mock）、`fixture_response`（fixture response/server）、`synthetic_db`（synthetic DB/SQLite）、`mock_delay`（mock/artificial delay）、`mocked_data`（其他 mocked/mock_checks/mock_data_source/method.mock 等）。
- real：categories 必须为 [] 且 auto 无 mock；mock：categories 非空；mixed：categories 非空且 real_components 非空；raw auto 检出的 category 必须在 evidence.mock_signals.categories 中出现；否则 FAIL（`mock-signals:<key>:*` / `data-source:<key>:real-with-mock`）。
- wrapper 合并顺序：`detectAutoMockSignals(raw)` ∪ `spec.mock_composition.categories`；real_components = spec.real ∪ auto real hints。`spec.mock_composition` 是 producer 配置声明；raw 自动信号仍需一致。

## 3. Manifest v3 / strict checker 语义

- `manifest_schema: data2x.frontend-evidence-manifest/v3`，`evidence_mode:'round5-strict'`，`producer_validator_separation:true`。
- 每项 `evidence[]`：顶层 `status` = **overall**；`producer_status/producer_exit_code`、`validator_status/validator_exit_code/validator_started_at/validator_finished_at/validator_command`、嵌套 `producer{...}`（= evidence JSON 字段）、`validator{...}`（= validator runlog 记录）；`started_at/finished_at/command/exit_code` = **producer** 的真实值（不是 validator）。
- overall 推导：producer passed + validator passed/exit0 → `passed`；producer passed + validator failed → `failed`；producer failed → `failed`；producer blocked/skipped → 同名；缺 validator → `blocked`；缺 producer runlog → `blocked`（`exit_code=null`, reason）。**最终交付要求所有 entry `passed`（或明确 blocked 带 reason+next_action）；failed 出现即 checker fail。**
- `evidence_all_exit_zero` 由 checker 按 `status ∈ {passed,failed}` 的 producer `exit_code` 计算；blocked/skipped 不参与；manifest 不得自证。
- `head_at_generation`：builder 写入前必须 `git cat-file -e <sha>^{commit}` 且 `code_head`/`evidence_head` 是其后代/相等、当前分支一致；checker 校验 existence、`code_head→evidence_head→head_at_generation→HEAD`、`refs/heads/<branch>` 包含；`--require-remote`/`ROUND5_REQUIRE_REMOTE=1` 要求远端 `<remote>/<branch>` 包含（并且 code_head/evidence_head 也在其中）。`head_at_generation_role` 记录 `code_head|evidence_head|post_evidence_generation_head|draft_generation_head`；manifest 同时记录 `head_at_generation_ref`、`head_at_generation_ancestry`、`generation`。
- `report_commit`：首次交付 report/manifest 的 commit C；builder 要求 C 存在、`evidence_head→C`、C 在 HEAD 历史、C 的 tree 含 report；`report_commit_info.report_sha256_at_commit` 记录 C 中报告 blob hash；报告正文必须含 C；checker 校验这些 + `manifest.report` live hash/bytes。
- 保留 Round4 全部检查：report hash、claims（value=total_lines、text 含 value）、screenshots 逐文件 sha/tree、source_line_counts、baseline、test_files、extra artifacts、CI 语义、verification、open_items、stale（code_head 后 docs/audit 之外任何变更/未跟踪/工作树 dirty → fail）、evidence_head content（evidence/runlog/extra/截图在 B 中；报告在后续 commit 允许）。
- 输出 `frontend-evidence-consistency-round5-final.json`：`consistency_schema: data2x.frontend-evidence-consistency/v3`、`round5:true`、`producer_validator_separation:true`、`head_at_generation`、`head_at_generation_role`、`report_commit`、`require_remote`、`evidence_all_exit_zero`、`evidence_exit_summary`、`status_counts`、`summary`、`checks/failures/warnings`。

## 4. 标准执行流程（等 lead 最终输入后）

> 前提：所有功能/工具/新 producer 脚本已提交为最终 **code_head A**，clean worktree（仅 docs/audit 证据未跟踪/排除）；最终 producer 必须真实运行（不得用 validator 冒充）。

```powershell
# 0) 写 spec（data/_testtmp/round5-evidence-spec.json，gitignored；或 docs/audit，排除）
# 1) PRODUCER 真实运行：逐项真实 spawn producer；日志 docs/audit/frontend-evidence-runlog-round5.json
node scripts/round5_run_evidence.mjs --spec=data/_testtmp/round5-evidence-spec.json --phase=producer
# 2) VALIDATOR 独立运行（只读；写 runlog.validator_runs；不影响 producer）
node scripts/round5_run_evidence.mjs --spec=data/_testtmp/round5-evidence-spec.json --phase=validate
# 3) 提交证据（docs/audit 全部：evidence+runlog+截图+extra+spec?）→ evidence commit B
git add -A docs/audit && git commit -m "docs(audit): round-5 evidence, producer/validator runlog"
# 4) manifest draft --evidence-head=B → report → manifest final（仍 --evidence-head=B）
node scripts/build_frontend_evidence_manifest.mjs --spec=<spec> --out=docs/audit/frontend-remediation-round5-final.json --evidence-head=<B>
node scripts/build_round5_report.mjs --manifest=docs/audit/frontend-remediation-round5-final.json --spec=<spec>
node scripts/build_frontend_evidence_manifest.mjs --spec=<spec> --out=docs/audit/frontend-remediation-round5-final.json --evidence-head=<B>
# 5) 提交 manifest+report+claims → report commit C
git add docs/audit && git commit -m "docs(audit): round-5 manifest, report, claims (report commit C)"
# 6) 回填 report_commit=C：重建 manifest → 重建 report（正文含 C）→ 重建 manifest（report hash/claims）
node scripts/build_frontend_evidence_manifest.mjs --spec=<spec> --out=docs/audit/frontend-remediation-round5-final.json --evidence-head=<B> --report-commit=<C>
node scripts/build_round5_report.mjs --manifest=docs/audit/frontend-remediation-round5-final.json --spec=<spec>
node scripts/build_frontend_evidence_manifest.mjs --spec=<spec> --out=docs/audit/frontend-remediation-round5-final.json --evidence-head=<B> --report-commit=<C>
# 7) 提交 → delivery commit D（只 docs/audit）
git add docs/audit && git commit -m "docs(audit): round-5 final report_commit backfill (delivery D)"
# 8) strict checker（D 后；写出 consistency JSON）；可先本地，push 后 --require-remote 复核
node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round5-final.json --json=docs/audit/frontend-evidence-consistency-round5-final.json
# 9) 提交 consistency（可选 E）→ push main → 复核：
node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round5-final.json --json=docs/audit/frontend-evidence-consistency-round5-final.json --require-remote
```
- `head_at_generation`：步骤 4 生成时 HEAD=B（role=evidence_head）；步骤 6 生成时 HEAD=C（role=post_evidence_generation_head）。两者均真实 commit 且 ancestry 合法；最终 manifest 记录 C（report commit），C→D→HEAD 均合法。
- 若 lead 选择更简单的交付节奏（只 C 一次提交），可把 `report_commit` 留待后续附注，但 strict checker 会因 `report_commit` 缺失/报告不含 SHA 而 fail；请提前确认采用上述两次交付（C、D）。
- 可只对部分项重跑：`--only=k1,k2`（producer 合并要求同 code_head/fp；validator 同）。`--force` 重跑全部并丢弃旧 runlog。

## 5. Round4 / legacy 兼容性

- Round4 的 `round4_check_impl.mjs`、`round4_manifest_impl.mjs`、`round4_run_evidence.mjs`、`build_round4_report.mjs`、round4 selftest **未改**；入口按 manifest/spec schema 分派：v2 → round4；v3 → round5；round2/3 → legacy 路径。
- Round4 证据/报告/consistency 保持静态（不覆盖 round4 文件）；Round5 使用 `*-round5-final` 命名。
- 全局 `evidence-common.mjs` 仅新增 `runs_inp` 适配器（独立 case；不影响既有 kind）；round4 selftest 未改，建议窗口后跑一次回归确认（待做）。
- 不在 scope：产品/Jobs/Runs/audit/调度器脚本；只改 evidence 脚本与 docs/audit round5 产物。

## 6. 自测（`scripts/__tests__/round5-evidence-selftest.mjs`）

**最新结果：`round5-evidence-selftest: passed=84 failed=0`，exit 0**（`data/_testtmp/round5-evidence-selftest.log`；2026-12-17）。覆盖：
- 正向 mini repo：baseline→code A→真实 producer runner（2 passed + 1 blocked）→独立 validator runner→B→draft/report/final manifest→C（report commit）→回填 report_commit→D→checker（local + push 后 `--require-remote`）。
- §8.4 负向 1..12 全部（详见 selftest 输出）：合法 head、不存在 commit、foreign commit（不在对象库）、ancestry 非法、branch 不符、远端未 push（`--require-remote`）、producer exit0+validator exit1、producer exit1+validator 可读、producer 缺字段、fingerprint vs runlog、mock 声明 vs signal、report hash/claims/evidence_head/screenshot tree、dirty/untracked/committed source change、blocked 伪装 passed（blocked 不计 passed/away from applicable）。
- 缺 producer runlog → builder 全 blocked/null；direct `validateProducerFieldsInJson`/`validateMockSignals` 用例。

## 7. 需要 lead 的最终输入 / 风险

1. 最终 code_head、evidence 清单（key/file/kind/data_source）+ 每项 **producer 真实 argv**；validator 默认通用 `round5_validate_evidence.mjs`（无需单独给；专用 validator 可另给）。
2. 每项 mock 组成（尤其 mixed：`mock_composition` + raw mock 标记）；新 round5 harness schema/样例路径 → 补齐 `evidence-common.mjs` 对应 kind 适配（jobs_virtual/runs_virtual_r5/perf_round5 等）。目前已知：`data2x.frontend-perf-round5-jobs|runs` 可走 `jobs_perf`（summary 字段匹配）；`data2x.frontend-runs-inp-round5` 已加 `runs_inp` 适配；`data2x.frontend-runs-virtual-round5`/`frontend-jobs-virtual-round5` 待见实际 JSON。
3. `spec.round5_report` 结构化数据 + `report_sections` 叙述 + 性能 comparison 路径（§12.2 全表）。
4. `baseline_head` / baseline_files、test_files 或 test_files_from_git_diff、screenshots dirs、extra artifacts、ci/verification/open_items。
5. 接受两次交付（C report commit → D 回填）与最终 push 后 `--require-remote` 复核；或告知偏好。
6. 风险：`report_commit` 若不做 D 两次交付 strict checker 会 fail；`head_at_generation` 必须是真实 commit 且不能被后续 amend/reset 重写（否则 checker 的 ancestry/existence 失败——这是有意防止 Round4 的孤立 SHA 问题）；Round5 perf/audit harness 若输出 schema 与现有适配器不同，需在最终运行前补齐适配，否则 summary 派生会 fail（不静默通过）。
