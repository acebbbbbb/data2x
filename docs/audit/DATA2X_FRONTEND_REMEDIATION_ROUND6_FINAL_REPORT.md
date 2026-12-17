# DATA2X 前端第六轮整改最终报告（Round 6）

> 本报告由 `scripts/build_round6_report.mjs` 根据 round6 strict manifest（producer/validator 分离）、各 evidence JSON、runlog 与 spec.round6_report 自动生成；
> SHA、producer/validator 命令/exit/时间、证据状态、行数/字节、测试计数、截图数、性能前后值、Mock/real、Doris/audit 状态、环境、CI 等自动区块不得人工改写。
> 叙述性章节来自 spec.report_sections；本轮结构化数据来自 spec.round6_report。修改报告后必须重新运行生成器与 manifest（report hash 绑定）。

- manifest：`docs/audit/frontend-remediation-round6-final.json`（schema `data2x.frontend-evidence-manifest/v3`，mode `round6-strict`）
- code_head `04e9ced8732a3021e335dc699f6bfc4dcf0b3769`；evidence_head `d1d7f05f3d256edfefbc9e02befe8449d87cc52e`；report_commit `—`；branch `main`
- runlog：`docs/audit/frontend-evidence-runlog-round6.json`（sha256 `a51710060d45dd4fe2cb8f7c96e0294508b0976f943111656081f5e54b8bdb23`；producer_runs=17，validator_runs=17）

## 1. 本轮 code_head / evidence_head / report_commit / branch / source fingerprint（自动）

| 项 | 值 |
|---|---|
| code_head（被测源码 commit） | `04e9ced8732a3021e335dc699f6bfc4dcf0b3769` |
| evidence_head（证据 commit；含 evidence/runlog/截图/extra） | `d1d7f05f3d256edfefbc9e02befe8449d87cc52e` |
| report_commit（首次交付报告/manifest 的 commit） | `—` |
| head_at_generation（manifest 生成时 HEAD） | `d1d7f05f3d256edfefbc9e02befe8449d87cc52e`（role=evidence_head） |
| branch | `main` |
| source_fingerprint_sha256 | `330aa70d7a529e5e472694760cc47dde8631ea0cc888c5086816f7b680ca628c` |
| worktree_clean / source_stable | true / true |
| git_diff_binary_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| untracked_manifest_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| baseline_head（同工作量/文件规模基线） | `06d2cee78a2141832fa5028ef75a3fa773f8b1a6` |
| report sha256（本报告） | 见 manifest.report（提交后由 checker 校验；报告不自引用自身 hash） |

链关系（strict checker 硬校验）：`code_head → evidence_head → head_at_generation → 当前 HEAD`；`evidence_head → report_commit → 当前 HEAD`（report_commit 的 tree 必须包含本报告）。`head_at_generation` 存在性用 `git cat-file -e <sha>^{commit}`，并要求被 `refs/heads/<branch>` 包含；`--require-remote` 时还要求远端 main 已包含（push 后复核）。证据 commit 之后只允许 `docs/audit/` 变更，否则 stale。

源码绑定说明：worktree_clean/source_fingerprint 来自 producer runlog 在**证据执行时**（`code_head`）采集的 clean state；`docs/audit` 与 `data/_testtmp` 从源码指纹排除（避免证据/报告自指），不得排除源码/测试/配置/生产脚本。

## 2. 修改文件清单与对应问题 ID（自动表 + 叙述）

| 文件 | 问题 ID | 修改说明 |
|---|---|---|
| scripts/__tests__/round6-audit-records-selftest.mjs | EVIDENCE-QUALITY-06 / REPORT-CONSISTENCY-05 | — |
| scripts/__tests__/round6-mock-composition-selftest.mjs | EVIDENCE-QUALITY-06 / REPORT-CONSISTENCY-05 | — |
| scripts/__tests__/round6-report-claims-selftest.mjs | REPORT-CONSISTENCY-05 | — |
| scripts/__tests__/round6-revision-context-selftest.mjs | EVIDENCE-QUALITY-06 / REPORT-CONSISTENCY-05 | — |
| scripts/build_frontend_evidence_manifest.mjs | EVIDENCE-QUALITY-06 | — |
| scripts/build_round6_report.mjs | REPORT-CONSISTENCY-05 | — |
| scripts/frontend_audit.mjs | AUDIT-RECORDS-06 / EVIDENCE-QUALITY-06 | — |
| scripts/frontend_audit_selftest.mjs | AUDIT-RECORDS-06 | — |
| scripts/frontend_capture.mjs | CAPTURE-FORMAL-04 | — |
| scripts/frontend_capture_selftest.mjs | CAPTURE-FORMAL-04 | — |
| scripts/frontend_evidence_consistency.mjs | EVIDENCE-QUALITY-06 | — |
| scripts/frontend_jobs_inp_round6.mjs | JOBS-INP-03 | — |
| scripts/frontend_perf_round6_compare.mjs | PERF-FAIR-07 | — |
| scripts/frontend_perf_round6_jobs.mjs | PERF-FAIR-07 | — |
| scripts/frontend_perf_round6_runs.mjs | PERF-FAIR-07 | — |
| scripts/frontend_runs_pipeline_round6.mjs | RUNS-PIPELINE-01 | — |
| scripts/lib/audit-records.mjs | AUDIT-RECORDS-06 / EVIDENCE-QUALITY-06 | — |
| scripts/lib/evidence-common.mjs | EVIDENCE-QUALITY-06 / AUDIT-RECORDS-06 | — |
| scripts/lib/perf-round6-lib.mjs | PERF-FAIR-07 | — |
| scripts/round5_check_impl.mjs | REPORT-CONSISTENCY-05 | — |
| scripts/round5_manifest_impl.mjs | REPORT-CONSISTENCY-05 | — |
| scripts/round6_check_impl.mjs | EVIDENCE-QUALITY-06 | — |
| scripts/round6_lib.mjs | EVIDENCE-QUALITY-06 | — |
| scripts/round6_manifest_impl.mjs | EVIDENCE-QUALITY-06 | — |
| scripts/round6_mock_signals.mjs | EVIDENCE-QUALITY-06 | — |
| scripts/round6_report_claims.mjs | REPORT-CONSISTENCY-05 | — |
| scripts/round6_revision_context.mjs | REPORT-CONSISTENCY-05 / EVIDENCE-QUALITY-06 | — |
| scripts/round6_run_evidence.mjs | EVIDENCE-QUALITY-06 | — |
| scripts/round6_validate_evidence.mjs | EVIDENCE-QUALITY-06 | — |
| web/src/components/jobs/JobsSearchBox.vue | JOBS-INP-03 | — |
| web/src/components/jobs/JobsVirtualList.vue | JOBS-INP-03 | — |
| web/src/components/jobs/JobsVirtualRow.vue | JOBS-INP-03 | — |
| web/src/components/jobs/__tests__/JobsSearchBox.test.ts | JOBS-INP-03 | — |
| web/src/components/jobs/jobsRowContext.ts | JOBS-INP-03 | — |
| web/src/components/runs/RunsHistoryVirtualList.vue | RUNS-PIPELINE-01 / RUNS-SCROLL-02 | — |
| web/src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts | RUNS-PIPELINE-01 / RUNS-SCROLL-02 | — |
| web/src/lib/__tests__/runsPipeline.test.ts | RUNS-PIPELINE-01 | — |
| web/src/lib/__tests__/virtualListR6.test.ts | RUNS-PIPELINE-01 / RUNS-SCROLL-02 | — |
| web/src/lib/runsPipeline.ts | RUNS-PIPELINE-01 | — |
| web/src/lib/virtualList.ts | RUNS-PIPELINE-01 / RUNS-SCROLL-02 | — |
| web/src/views/Jobs.vue | JOBS-INP-03 | — |
| web/src/views/Runs.vue | RUNS-PIPELINE-01 / RUNS-SCROLL-02 | — |
| web/src/views/__tests__/useRunsHistory.test.ts | RUNS-PIPELINE-01 | — |
| web/src/views/useRunsHistory.ts | RUNS-PIPELINE-01 / RUNS-SCROLL-02 | — |

修改文件清单由 `git diff 06d2cee..04e9ced` 自动列出（44 个非 docs/audit 文件：Web Runs/Jobs 产品与单测、R6 harness/perf/audit/capture/evidence 工具与负向自测）；逐文件问题 ID / 动机见表。Problem IDs 为 Round6 任务域标识（RUNS-PIPELINE-01 / RUNS-SCROLL-02 / JOBS-INP-03 / CAPTURE-FORMAL-04 / AUDIT-RECORDS-06 / EVIDENCE-QUALITY-06 / REPORT-CONSISTENCY-05 / PERF-FAIR-07），不是 Round5 旧 ID。

## 3. Jobs 虚拟 entry 结构、窗口范围算法、动态行高与键盘焦点策略

Round6 保留 Round5 Jobs 虚拟化/accumulator（未改 debounce 240ms、数据量、URL/cursor/Abort/失败保留/锚点/父子组语义），针对 Jobs B INP 的根因做了输入路径隔离：旧实现 `v-model="qInput"` 直接绑定在 Jobs.vue，每敲一个键会让整个 Jobs 页面（含虚拟列表 slot）重渲染，拖长 Event Timing 的 processing/presentation；Round6 新增 `JobsSearchBox.vue`，输入文本只保存在组件本地 `text` ref，每次 input 只更新本地输入框并 emit raw 给父级（父级只写模型 `qInput` 供既有 240ms debounce 使用，不再因每个键重渲染整页)。只有“已应用的查询值 `filters.q`”变化（debounce 应用 / 重置 / URL 回填 / 清空）才回填输入框，保留 IME composition 处理与 pending 静态图标/sr-only 状态；`JobsVirtualRow` / `jobsRowContext` 解耦行上下文，保持相同 DOM/class/ARIA/data-* 语义。
实测（Jobs B INP after，quiet，n=20/interaction 独立 context，真实 pointer/keyboard；exit 0 / measured；code_head=04e9ced8，source_stable=true）：**0/5 interactions PASS；targets.JOBS-B-INP=NOT_MET**。逐交互结果见 §7 表；load-more 有效样本 n_valid=19（<20，故 n_valid≥20 也未满足）；所有交互仍有有效 interactionId 样本，不是 NOT_MEASURED。
本轮未将 INP 达标写成通过：headless Edge + SwiftShader 软件呈现/环境压力下 processing/presentation 仍高；详细环境/load/分段与原始 samples/traces 见 `frontend-jobs-inp-round6-after.json`、`frontend-jobs-inp-round6-notes.md` 与 `frontend-jobs-inp-round6-traces/`。

Jobs 相关证据（自动）：

| key | kind | producer status/exit | validator status/exit | total/passed/failed | warnings |
|---|---|---|---|---|---|
| jobs_cursor | jobs_cursor | passed/0 | passed/0 | 16/16/0 | 0 |
| jobs_virtual | jobs_virtual | passed/0 | passed/0 | 25/25/0 | 0 |
| pagination_regression | pagination | passed/0 | passed/0 | 20/20/0 | 0 |

## 4. Runs history append 架构、显式 append 契约、fallback 条件与复杂度说明

Runs history append 采用 `web/src/lib/runsPipeline.ts` 的 `RunsHistorySession` 会话级增量管线（cursor 模式 groups/virtual entries 唯一来源）：reset（新查询/筛选/legacy 过滤/fallback）一次 O(N) 构建 groups + stable row/group entries；正常 cursor append 只处理 incoming page（O(page)）：已有 key 的重复 item 直接跳过（不改旧 entry key/ordinal/顺序）；页内重复 key、乱序/逆序跨日、appendFrom/rowCount/resetToken/generation 不符 → 安全 full rebuild 并记录原因；日期延续只 push 最后一个 group.items 并原位更新 count（旧 group/row entry 不复建）；新日期只 push 新 group entry + row entries；旧 row view 对象保持同一引用，index/ordinal 创建时定值，total/ariaLabel 为 getter 读 session.rowTotal；entries/items/rowKeys 稳定数组 append 只 push。expanded toggle 才 splice（允许 O(N) 索引重建），reset/fallback 清理失效 expanded；诊断字段（existing*=0 只在真实未触碰旧数据时出现，fallback 如实非零）由 `frontend_runs_pipeline_round6_after` 的 checks 逐批验证。
Runs pipeline after（7 combos：1000/5000/10000/25000 × 50/100；**覆盖缺口：25k@50 仅 browser unit-only，未跑完整 pipeline，25k@100 已测**）：summary={"scenarios_total":7,"scenarios_ok":7,"scenarios_with_failed_checks":0,"checks_total":84,"checks_passed":84,"failures":0}；exit_code=0，status=ok，failures=0，warnings=0。逐批 diagnostics 保留在 frontend-runs-pipeline-round6-after.json scenarios[].batches；下表为每 combo 聚合 + 1000@50 前 20 批代表（完整逐批见 JSON）。
注意：Runs pipeline 证据是 mock cursor 数据（1000/5000/10000/25000 × 50/100；全部 `/api/runs/all` page.route mock，`/api/runs`→[]，shell APIs mock；非真实 Doris/生产/RUM），仅用于 append 复杂度/正确性诊断，不代表真实后端延迟。after 旧 baseline 无 R6 session 诊断字段（null 不当 0）。

| loaded | batch | incoming | existing scanned | rowviews rebuilt | keys copied | prefix comparisons | row entries created | mode | fallback | duration ms | heap MB | DOM rows | 说明 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1000 | 19 batches × 50 | 950 | 0 | 0 | 0 | 0 | 950 | append | none | sum 22; median 1; p95 2.1; max 2.1 | 7.34 | 16 | loaded=1000/1000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 100 | #1 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 2.1 | 6.23 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2284 |
| 150 | #2 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.3 | 7.19 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1375 |
| 200 | #3 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1 | 6.95 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1152 |
| 250 | #4 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.7 | 7.18 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1210 |
| 300 | #5 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.8 | 7.96 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1465 |
| 350 | #6 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.9 | 7.24 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2333 |
| 400 | #7 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.9 | 7.54 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1711 |
| 450 | #8 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.2 | 7.65 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2138 |
| 500 | #9 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.9 | 7.81 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 3065 |
| 550 | #10 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.6 | 8.03 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2815 |
| 600 | #11 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.1 | 8.17 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1941 |
| 650 | #12 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.9 | 8.32 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1899 |
| 700 | #13 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.9 | 8.49 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1236 |
| 750 | #14 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.4 | 8.61 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1240 |
| 800 | #15 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1 | 6.59 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1197 |
| 850 | #16 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 0.9 | 7.18 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1211 |
| 900 | #17 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.4 | 7.42 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1655 |
| 950 | #18 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.3 | 7.21 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1797 |
| 1000 | #19 | 50 | 0 | 0 | 0 | 0 | 50 | append | none | 1.2 | 7.34 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1193 |
| 1000 | 9 batches × 100 | 900 | 0 | 0 | 0 | 0 | 900 | append | none | sum 31; median 2.8; p95 7.9; max 7.9 | 8.99 | 16 | loaded=1000/1000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 5000 | 99 batches × 50 | 4950 | 0 | 0 | 0 | 0 | 4950 | append | none | sum 98; median 0.9; p95 1.9; max 3.6 | 15.83 | 16 | loaded=5000/5000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 5000 | 49 batches × 100 | 4900 | 0 | 0 | 0 | 0 | 4900 | append | none | sum 99; median 1.7; p95 4.6; max 5.5 | 15.86 | 16 | loaded=5000/5000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 10000 | 199 batches × 50 | 9950 | 0 | 0 | 0 | 0 | 9950 | append | none | sum 200; median 0.8; p95 2; max 6.4 | 25.73 | 16 | loaded=10000/10000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 10000 | 99 batches × 100 | 9900 | 0 | 0 | 0 | 0 | 9900 | append | none | sum 172; median 1.5; p95 3.1; max 4.2 | 25.61 | 16 | loaded=10000/10000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 25000 | 249 batches × 100 | 24900 | 0 | 0 | 0 | 0 | 24900 | append | none | sum 1230; median 1.5; p95 3.7; max 410.7 | 54.44 | 16 | loaded=25000/25000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |

## 5. Runs append pipeline scale report（1000 / 5000 / 10000 / 25000）

Runs append pipeline scale 结果（after 最终 build；mock cursor 数据；baseline R6 session 诊断在旧 dist 为 null，不以 null 冒充 0）。目标口径：每一批 append 的 `existingHistoryItemsScanned / existingEntriesScanned / existingRowViewsRebuilt / existingKeysCopied / prefixComparisons` 应为 0，`incomingRowsAdded=pageSize`，`transitionKind=append` 且 `fallbackReason=null`，row/group entries 线性新增；完整 checks 与逐批 counts 见 `frontend-runs-pipeline-round6-after.json`。
来自 frontend-runs-pipeline-round6-after.json；8 combos（7 rows）。
（逐 combo 聚合及 1000@50 前 20 批明细见 §5 表；完整原始批次在 JSON。）

| loaded | batch/pages | incoming | existing scanned | existing rowviews rebuilt | existing keys copied | prefix comparisons | row entries created | groups touched/created | offsets computed | mode | fallback | duration ms | heap MB | DOM rows/nodes | 说明 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1000 | 19 batches × 50 | 950 | 0 | 0 | 0 | 0 | 950 | 21/2 | 952 | append | none | sum 22; median 1; p95 2.1; max 2.1 | 7.34 | 16 | loaded=1000/1000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 100 | #1 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 2.1 | 6.23 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2284 |
| 150 | #2 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1.3 | 7.19 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1375 |
| 200 | #3 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1 | 6.95 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1152 |
| 250 | #4 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 0.7 | 7.18 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1210 |
| 300 | #5 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 0.8 | 7.96 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1465 |
| 350 | #6 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 0.9 | 7.24 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2333 |
| 400 | #7 | 50 | 0 | 0 | 0 | 0 | 50 | 2/1 | 51 | append | none | 0.9 | 7.54 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1711 |
| 450 | #8 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1.2 | 7.65 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2138 |
| 500 | #9 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 0.9 | 7.81 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 3065 |
| 550 | #10 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1.6 | 8.03 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 2815 |
| 600 | #11 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1.1 | 8.17 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1941 |
| 650 | #12 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 0.9 | 8.32 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1899 |
| 700 | #13 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 0.9 | 8.49 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1236 |
| 750 | #14 | 50 | 0 | 0 | 0 | 0 | 50 | 2/1 | 51 | append | none | 1.4 | 8.61 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1240 |
| 800 | #15 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1 | 6.59 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1197 |
| 850 | #16 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 0.9 | 7.18 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1211 |
| 900 | #17 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1.4 | 7.42 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1655 |
| 950 | #18 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1.3 | 7.21 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1797 |
| 1000 | #19 | 50 | 0 | 0 | 0 | 0 | 50 | 1/0 | 50 | append | none | 1.2 | 7.34 | 16 | 逐批（1000@50 前20批代表）：incoming 50、existing scanned 0、rowviews rebuilt 0、keys copied 0、prefix 0、rowEntriesCreated 50、appendWallMs 1193 |
| 1000 | 9 batches × 100 | 900 | 0 | 0 | 0 | 0 | 900 | 11/2 | 902 | append | none | sum 31; median 2.8; p95 7.9; max 7.9 | 8.99 | 16 | loaded=1000/1000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 5000 | 99 batches × 50 | 4950 | 0 | 0 | 0 | 0 | 4950 | 110/13 | 4963 | append | none | sum 98; median 0.9; p95 1.9; max 3.6 | 15.83 | 16 | loaded=5000/5000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 5000 | 49 batches × 100 | 4900 | 0 | 0 | 0 | 0 | 4900 | 60/13 | 4913 | append | none | sum 99; median 1.7; p95 4.6; max 5.5 | 15.86 | 16 | loaded=5000/5000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 10000 | 199 batches × 50 | 9950 | 0 | 0 | 0 | 0 | 9950 | 221/27 | 9977 | append | none | sum 200; median 0.8; p95 2; max 6.4 | 25.73 | 16 | loaded=10000/10000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 10000 | 99 batches × 100 | 9900 | 0 | 0 | 0 | 0 | 9900 | 121/27 | 9927 | append | none | sum 172; median 1.5; p95 3.1; max 4.2 | 25.61 | 16 | loaded=10000/10000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |
| 25000 | 249 batches × 100 | 24900 | 0 | 0 | 0 | 0 | 24900 | 305/69 | 24969 | append | none | sum 1230; median 1.5; p95 3.7; max 410.7 | 54.44 | 16 | loaded=25000/25000; diagnosticsSupported=true; checks=12/12; 逐批原始数据在 frontend-runs-pipeline-round6-after.json scenarios[].batches |


## 6. Runs sticky / measured cache 诊断（回归保护）与 scroll report

Runs sticky binary search / measured cache 回归保护：Round6 Runs 虚拟化保留 sticky 定位与 cache 清理逻辑；R6 runs virtual/list 单测覆盖（`RunsHistoryVirtualListR6` / `useRunsHistory` / `virtualListR6`）。Runs scroll 主报告使用 perf round6 after 的**真实 Playwright pointer wheel + 键盘**轨迹（desktop 1440×900 n≥10；mobile 390×844 n=5；baseline=R5 final dist 静态快照；after=R6 final build；同法同工作量），不以旧 rAF probe 单一口径替代。
已提取 10 个 Runs scroll 场景（after）；逐场景 blank frames / blank ratio / frame gap / LongTask / script self / trace 见 §6 表；targets 与 Round5 regressions disposition 见 §9 与 frontend-perf-round6-comparison.json。
scroll 对比限制：headless Edge + SwiftShader 软件渲染（real_gpu=false）；baseline/after 同法；A loaded-state 使用 oversized single-response 非契约夹具（仅同工作量 UI/scroll 对比，不代表真实 cursor 分页加载性能）；手机 n=5 为实验室参考；P95 nearest-rank；非真实用户/RUM。

> spec.round6_report.runs_sticky_rows 未提供（需给出 1000/5000/10000 时 lower/upper-bound 比较次数与 O(log G) 证据）。

#### Runs scroll report（真实 Playwright wheel / pointer click / 键盘；n≥10 独立 context；1440×900 + 390×844）

| 场景 | 视口 | loaded | n | blank frames | blank ratio | frame gap median | frame gap P95 | frame gap max | LongTask max | script self ms | trace | 说明 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| runs-a-loaded-1000-desktop | desktop | 1000 | 10 | 0 | 0 | 51.05 | 201.3 | 265.55 | 323.84 | 140.67 | 10 | 真实 wheel/pointer+键盘 n=10；baseline 同场景 blank median=0、frame gap median=52.97、LT max=463.09；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=10；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-a-loaded-5000-desktop | desktop | 5000 | 10 | 0 | 0 | 51 | 237.6 | 316.15 | 491.44 | 153.16 | 10 | 真实 wheel/pointer+键盘 n=10；baseline 同场景 blank median=0、frame gap median=55.9、LT max=457.22；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=10；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-a-loaded-10000-desktop | desktop | 10000 | 10 | 0 | 0 | 53.72 | 235.4 | 260.75 | 347.94 | 113.49 | 10 | 真实 wheel/pointer+键盘 n=10；baseline 同场景 blank median=0、frame gap median=49.03、LT max=291.27；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=10；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-a-loaded-1000-mobile | mobile | 1000 | 5 | 0 | 0 | 16.65 | 109.2 | 153.8 | 215.08 | 55.98 | 5 | 真实 wheel/pointer+键盘 n=5；baseline 同场景 blank median=0、frame gap median=16.7、LT max=442.3；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=5；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-a-loaded-5000-mobile | mobile | 5000 | 5 | 0 | 0 | 16.65 | 18 | 26.8 | 66.19 | 50.58 | 5 | 真实 wheel/pointer+键盘 n=5；baseline 同场景 blank median=0、frame gap median=16.55、LT max=0；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=5；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-a-loaded-10000-mobile | mobile | 10000 | 5 | 0 | 0 | 16.7 | 25.5 | 53.9 | 0 | 53.34 | 5 | 真实 wheel/pointer+键盘 n=5；baseline 同场景 blank median=0、frame gap median=16.75、LT max=204.3；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=5；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-b-multibatch-1000-desktop | desktop | 1000 | 10 | 0 | 0 | 51.15 | 243 | 293.65 | 312.63 | 86.22 | 10 | 真实 wheel/pointer+键盘 n=10；baseline 同场景 blank median=0、frame gap median=50.05、LT max=444.2；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=10；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-b-multibatch-1000-mobile | mobile | 1000 | 5 | 0 | 0 | 16.7 | 26.7 | 29.2 | 74.4 | 78.79 | 5 | 真实 wheel/pointer+键盘 n=5；baseline 同场景 blank median=0、frame gap median=17.05、LT max=241.72；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=5；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-b-100-flow | desktop | 100 | 5 | 0 | 0 | 50.25 | 108.8 | 190.5 | 117.18 | 74.17 | 5 | 真实 wheel/pointer+键盘 n=5；baseline 同场景 blank median=0、frame gap median=50.45、LT max=202.7；after blank frames median=0（P95=0/max=0），blank ratio median=0；trace=5；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |
| runs-b-real | desktop | — | 0 | — | — | — | — | — | 889 | 444.32 | 5 | 真实 wheel/pointer+键盘 n=5；baseline 同场景 blank median=—、frame gap median=—、LT max=687；after blank frames median=—（P95=—/max=—），blank ratio median=—；trace=5；原始 samples/trace 见 frontend-perf-round6-runs-after.json + traces |

## 7. Jobs B INP 各交互 report（load-more / search / status / reset / rapid repeated input；n≥20）

Jobs B INP after 逐交互（n=20 measured/interaction + 1 warmup；独立 browser context；真实 pointer/keyboard；2000 mock-flow 全 API mock；after=QA 18877 最终 build；quiet label；非真实 QA/Doris/RUM）。判定：每 interaction 独立 n_valid≥20 且全部有效有 interactionId、INP proxy median≤200ms、P95≤500ms、LongTask max≤200ms（有 onINP 值同样按 200/500 判）；5 个 interaction 全 PASS 才 targets.JOBS-B-INP=PASS。
**结果：0/5 PASS；targets.JOBS-B-INP=NOT_MET；verdict={"status":"NOT_MET","interactions_total":5,"interactions_passed":0,"not_met":["load-more","search","status-filter","reset","rapid-repeated-input"],"not_measured":[],"all_pass":false}**。五个交互均 NOT_MET（load-more, search, status-filter, reset, rapid-repeated-input）；none NOT_MEASURED；load-more n_valid=19/20，其余 n_valid=20/20；有效 interactionId 覆盖 load-more:19/19, search:20/20, status-filter:20/20, reset:20/20, rapid-repeated-input:20/20。
逐交互表（after）见 §7；INP proxy 为 action 窗口内 interactionId>0 EventTiming 最大 duration；web-vitals onINP 单独报告；e2e wall 包含 Playwright 传输/debounce/API/Vue/paint，不是 INP；LongTask 为该 action 窗口最大。原始 EventTiming entries/samples/traces 在 `frontend-jobs-inp-round6-after.json` 与 `frontend-jobs-inp-round6-traces/after/`。
**必须如实保留**：Jobs B INP 未达标，不是“测试通过”；本报告不把 targets.JOBS-B-INP 写成 PASS，也不以 Round5/其它指标替代。

| 交互 | n_valid | INP median ms | INP P75 ms | INP P95 ms | INP max ms | LongTask max ms | 有效 interaction 数 | wall median ms | wall P95 ms | valid interactionId | verdict | 说明 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| load-more (after) | 19 | 608 | 1024 | 1392 | 1392 | 364 | 19 | 1368.86 | 2359.81 | 19 | NOT_MET | n_valid=19/20; invalid=1; onINP median=608 p95=1392; debounce median=—; API wait median=119.7; interactionId coverage=19/19; trace samples=5 |
| search (after) | 20 | 360 | 448 | 1056 | 1480 | 396 | 20 | 1125.97 | 2153.52 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=324 p95=1056; debounce median=242.55; API wait median=22.65; interactionId coverage=20/20; trace samples=5 |
| status-filter (after) | 20 | 648 | 888 | 1184 | 1288 | 389 | 20 | 1367.23 | 2181.23 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=648 p95=1288; debounce median=—; API wait median=199.35; interactionId coverage=20/20; trace samples=5 |
| reset (after) | 20 | 720 | 952 | 1088 | 1376 | 284 | 20 | 1232.22 | 1565.08 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=720 p95=1088; debounce median=—; API wait median=114.3; interactionId coverage=20/20; trace samples=5 |
| rapid-repeated-input (after) | 20 | 424 | 536 | 912 | 1264 | 415 | 20 | 1071.97 | 1718.56 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=424 p95=912; debounce median=243; API wait median=24.05; interactionId coverage=20/20; trace samples=5 |
| load-more (baseline) (baseline-ref) (baseline-ref) | 19 | 616 | 1008 | 1456 | 1456 | 207 | 19 | 1327.64 | 2371.5 | 19 | NOT_MET | n_valid=19/20; invalid=1; onINP median=576 p95=1456; debounce median=—; API wait median=103.7; interactionId coverage=19/19; trace samples=5 |
| search (baseline) (baseline-ref) (baseline-ref) | 20 | 572 | 624 | 936 | 1616 | 325 | 20 | 1235.28 | 1986.92 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=408 p95=936; debounce median=252; API wait median=52; interactionId coverage=20/20; trace samples=5 |
| status-filter (baseline) (baseline-ref) (baseline-ref) | 20 | 588 | 752 | 1216 | 1240 | 393 | 20 | 1234.02 | 2165.19 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=552 p95=1240; debounce median=—; API wait median=150.55; interactionId coverage=20/20; trace samples=5 |
| reset (baseline) (baseline-ref) (baseline-ref) | 20 | 460 | 760 | 864 | 984 | 255 | 20 | 864.19 | 1784.31 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=448 p95=984; debounce median=—; API wait median=143.45; interactionId coverage=20/20; trace samples=5 |
| rapid-repeated-input (baseline) (baseline-ref) (baseline-ref) | 20 | 536 | 752 | 1608 | 1672 | 474 | 20 | 1164.03 | 2087.13 | 20 | NOT_MET | n_valid=20/20; invalid=0; onINP median=448 p95=1392; debounce median=259.05; API wait median=24.45; interactionId coverage=20/20; trace samples=5 |

> spec.round6_report.runs_cache_rows 未提供（需给出 reset 前/后、同查询加载更多保留、跨多次查询 key 数有界与内存数据）。

## 8. Runs 搜索/筛选完整 INP、Event Timing、trace、API、render、layout 分段结果

Round6 **未新采 Runs INP n=20**（perf-trace 本轮 Runs 重点为 append pipeline / scroll profiling；如最终清单含 `frontend-runs-inp-round6-after.json` 则由该文件补充）。因此 §8 不声称 Round6 Runs INP 达标；Round5 的 Runs INP `targets.verdict=met`（quiet final 64/176/240ms；contended attempt 另存不作 target）仅作为 **Round5 历史证据**引用，不作为 Round6 新复测结论。Round6 compare 的 RUNS-INP target 若为 PENDING_OWNER/SEE_OWNER 则按 compare 原文列出（见 §9）。

## 9. baseline/after 同工作量说明、不可比较场景说明与性能前后对比

Runs/Jobs 公平基准由 `frontend-perf-round6-compare.mjs` 独立读取 R6 baseline/after 与 Round5 comparison 生成；A 类同工作量 loaded-state、B 类真实/模拟流程、C 类分段；不可比/不可测场景逐项列出，不强行比较。**Round5 所列 12 条 regressions 逐项 disposition 见 §9 表**（每项含 R5 before/after/Δ 与 R6 baseline/after 绝对值/Δ；未解决/回退/重复证据如实标注）；R6 targets 见 perf comparison JSON（自动表格与原文均保留）。baseline=R5 final dist 静态快照（index-DCm04X3e.js），after=R6 final build（index-BDKH8P8M.js）；headless SwiftShader，无真实 GPU/生产/RUM。

| 场景 | baseline 工作量 | after 工作量 | 是否同工作量可比 | 说明 |
|---|---|---|---|---|
| A: Runs loaded-state 1000/5000/10000 desktop(1440×900, n=10) + mobile(390×844, n=5) | R5 final dist 静态快照 index-DCm04X3e.js；A oversized single-response loaded-state（同 N 行） | R6 final build index-BDKH8P8M.js；同 N 行 loaded-state；同法真实 wheel/keyboard scroll | 是 | 同工作量 UI/scroll 对比；oversized 非契约夹具，不代表真实 cursor 分页加载性能；SwiftShader 软件渲染 |
| A: Jobs loaded-state 50/100/500/1000/2500 loose + 500-child | R5 final dist 静态快照（已虚拟化）；/api mock oversized 夹具 | R6 build（保持虚拟化/JobsSearchBox）；同夹具 | 是 | 同工作量 loaded-state；500-child 大组夹具仅压力；mock 非真实数据 |
| B: Runs runs-b-multibatch-1000-desktop(n=10)/mobile(n=5) + runs-b-100-flow(n=5) | R5 final dist；mock cursor 100/批×10 真实 locator 点击 + 真实 wheel/keyboard；real flow 真实 QA 只读（若可用） | R6 build；同数据、同 harness、同 settle；真实 append session 诊断 | 是 | baseline 旧 dist 无 R6 session/append 诊断字段（null 不当 0）；mock flow 非真实 Doris |
| B: Jobs jobs-b-real-flow / jobs-b-mock-flow-2000 (n=5) | R5 final dist；QA 18877 真实只读（real）或 mock 2000（mock） | R6 build；同 QA/同 mock；JobsSearchBox 输入隔离 | 是 | Jobs B INP n=20 由 pagination-web 单独 harness（jobs_inp_after）；本 perf harness n=5 的 INP 仅作端到端/分段参考，不作 n=20 INP 证据 |
| C: phase segments（Runs/Jobs typing→debounce→fetch→parse→DOM→settle；trace 归因） | R5 final dist；CDP trace / profiler 分段（代表样本） | R6 build；同法；trace 代表样本不混入 n 统计 | 否（不可比） | 诊断性分段，非 A/B 直接性能对比；主线程归因有误差；原始 trace 保留在 frontend-perf-round6-traces/ |

#### Round5 所列 regressions 逐项 disposition（自动表；须保留未解决/回退项）

| regression/指标 | scenario | before | after | Δ% | disposition | 说明 |
|---|---|---|---|---|---|---|
| heap_mb | jobs-a-loose-50 | R5 6.27→7.24 (Δ15.5%) | jobs-a-loose-50:heap_mb [primary] 6.96→6.95 (Δ-0.1%) | 15.5 | 环境噪声（重复证据） | R5: 6.27→7.24MB (+15.5%, n=5)。R6 baseline（同一 R5 final dist 独立重测）6.96MB，R6 after 6.95MB（-0.1%, n=5）；R5 after 的 7.24 未复现（-3.9%），R6 前后无可测差异。小样本 JS heap/GC 波动（±0.3–1MB）可解释；不构成稳定回归。 attempts: R5: n=5；R6: baseline n=5 / after n=5（单次安静窗口 attempt；无 contended）；同 Edge 159 headless + --disable-gpu SwiftShader + 1440×900；R6 baseline=r6-baseline-dist (DCm04X3e)，after=04e9ced (BDKH8P8M)。 |
| load_ms | runs-a-loaded-1000 | R5 2329→2678 (Δ15%) | runs-a-loaded-1000-desktop:load_ms [primary] 1766.5→1852 (Δ4.8%) | 15 | 环境噪声（重复证据） | R5: 2329→2678ms (+15%, n=5)。R6 baseline（同旧 dist）1766.5ms→after 1852ms (+4.8%, n=10)，低于 10% 回退阈值；R5 after 的 2678ms 未复现（R6 baseline 更低 34%），load 受页面/资源/调度波动影响大。不作为真实回归。 attempts: R5: n=5；R6: baseline n=10 / after n=10（desktop loaded 1000，+warmup 1 each；单次安静 attempt）；同环境（1440×900、SwiftShader、headless Edge 159）。 |
| long_task_total_ms | runs-a-loaded-1000 | R5 1617→2125 (Δ31.4%) | runs-a-loaded-1000-desktop:long_task_total_ms [primary] 2050→1727.5 (Δ-15.7%) | 31.4 | 已解决 | R5: 1617→2125ms (+31.4%, n=5)。R6 baseline 2050ms→after 1727.5ms (-15.7%, n=10)；after 已低于 R5 baseline 1617 之上约 6.8% 但较 R6 baseline 明确改善。LongTask total 回退消除（R6 真实 wheel+keyboard scroll 全页长任务）。 attempts: R5: n=5；R6: baseline n=10 / after n=10；单次安静 attempt；R6 baseline=R5 final dist，after=04e9ced；相同 desktop 1440×900 + real wheel/keyboard。 |
| scroll_frame_gap_max_ms | runs-a-loaded-1000 | R5 158→276 (Δ74.7%) | runs-a-loaded-1000-desktop:scroll_frame_gap_max_ms [real-wheel (new method)] 333.05→265.55 (Δ-20.3%) ; runs-a-loaded-1000-desktop:scroll_probe_frame_gap_max_ms [R5-same-method probe] 312→315.5 (Δ1.1%) | 74.7 | 已解决 | R5: 158→276ms (+74.7%, R5 旧 JS probe, n=5)。R6 real-wheel（主验收）max frame gap 333.05→265.55ms (-20.3%)；R6 同款 probe 312→315.5ms (+1.1%，非显著)。R5 的 +74.7% 未复现（R5 after 276 vs R6 baseline probe 312）；real-wheel 改善成立。绝对值仍高（约 266–316ms max），不能当 RUM/生产帧间隔。 attempts: R5: n=5 (JS rAF probe)；R6: baseline n=10 / after n=10（desktop，real wheel 4 步 + 键盘 End/Home/PageDown + 回滚；每样本另附 R5 同款 probe 对照）；单次安静 attempt。 |
| trace_script_self_ms | runs-a-loaded-1000 | R5 626.21→1006.6 (Δ60.7%) | runs-a-loaded-1000-desktop:trace_script_self_ms [whole trace (contains real+probe)] 828.28→771.96 (Δ-6.8%) ; runs-a-loaded-1000-desktop:scroll_phase_script_self_ms [scroll phase only (real)] 117.38→140.67 (Δ19.8%) | 60.7 | 已解决（总 trace script self）；残余 scroll-phase +19.8% 记风险 | R5: 626.21→1006.6ms (+60.7%, n=5)。R6 全 trace script self 828.28→771.96ms (-6.8%, n=10)，R5 回退未复现（R6 baseline 828 已低于 R5 after 1006.6）；但 scroll phase only script self 117.38→140.67ms (+19.8%) 略升（绝对值小），列为残余风险需后续观察；不构成长任务/帧间隔回退。 attempts: R5: n=5；R6: baseline n=10 / after n=10（desktop loaded 1000；每样本 real-wheel scroll phase + R5 probe phase；trace gzip 全保留）；单次安静 attempt。 |
| scroll_blank_frames | runs-a-loaded-5000 | R5 9→16 (Δ77.8%) | runs-a-loaded-5000-desktop:scroll_blank_frames [real-wheel] 0→0 (Δ—%) ; runs-a-loaded-5000-desktop:scroll_probe_blank_frames [R5-same-method probe] 13→16 (Δ23.1%) | 77.8 | 数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余 +23.1% 未解决） | R5: scroll_blank_frames 9→16 (+77.8%, n=5, 旧 JS rAF scroll probe). R6 真实 Playwright mouse.wheel+keyboard：baseline 0→after 0（maxConsec 0, n=10）；R6 同款旧 probe：13→16 (+23.1%)，仍未回 0（旧 probe 口径下未解决、且略升）。真实输入 E2E 无可见空白为负向证据；R5 该回归实为 JS 跳跃 probe 轨迹伪影/口径不等价，不能当作真实用户空白。 attempts: R5: n=5 (probe)；R6: baseline n=10 / after n=10（real wheel 主指标；desktop 每样本另跑 R5 同款 probe）；单次安静 attempt；mobile 未跑 probe，real wheel blank 0（n=5）。 |
| heap_mb | runs-a-loaded-10000 | R5 21.93→26.52 (Δ20.9%) | runs-a-loaded-10000-desktop:heap_mb [primary] 22.3→30.6 (Δ37.2%) | 20.9 | 真实回归（未解决；较 R5 after 进一步加重） | R5: JS heap used 21.93→26.52MB (+20.9%, n=5)。R6 baseline 22.3→after 30.6MB (+37.2%, n=10)；after 比 R5 after 26.52 高 15.4%，且 5000=16.93→24.26 (+43.3%)、mobile 10000 22.23→27.41 (+23.3%) 也回退。R6 新增 session/entries/rowViews 保留结构的真实内存成本；不能归为噪声（多场景同向、幅度大）。列为真实回归/未解决，需 owner follow-up（减少 retained entries/row views 或 release）。 attempts: R5: n=5；R6: baseline n=10 / after n=10（desktop 10000；desktop 5000、mobile 1000/5000/10000 同向）；after clean 04e9ced；单次安静 attempt；heap 由 performance.memory.usedJSHeapSize 采，含会话/缓存/渲染器状态。 |
| scroll_blank_frames | runs-a-loaded-10000 | R5 9→18 (Δ100%) | runs-a-loaded-10000-desktop:scroll_blank_frames [real-wheel] 0→0 (Δ—%) ; runs-a-loaded-10000-desktop:scroll_probe_blank_frames [R5-same-method probe] 17→18 (Δ5.9%) | 100 | 数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余 +5.9% 未解决） | R5: 9→18 (+100%, n=5, 旧 probe)。R6 真实 wheel：0→0（maxConsec 0, n=10）；R6 同款旧 probe 17→18 (+5.9%)，未回 0。真实输入无空白为负向证据；旧 probe 口径下仍有残余 blank（未解决），但 R5 +100% 未复现（R6 baseline probe 17 vs R5 after 18）。 attempts: R5: n=5 (probe)；R6: baseline n=10 / after n=10（real wheel 主指标 + 每样本 R5 同款 probe）；单次安静 attempt。 |
| load_ms | jobs-b-real-flow | R5 1514→1806 (Δ19.3%) | jobs-b-real-flow:load_ms [primary] 2072→2261 (Δ9.1%) | 19.3 | 环境噪声（需重复证据） | R5: 1514→1806ms (+19.3%, n=5, 真实 QA Jobs flow)。R6 baseline 2072→after 2261ms (+9.1%, n=5, 低于 10% 阈值)；但 R6 baseline（同一 R5 final dist）已 2072，比 R5 after 1806 高 14.7% → 真实 QA 数据/网络/并行环境波动大；after 绝对值偏高，不能断言已解决，也未能独立复现显著回退，标环境噪声需更多重复证据。另 R6 该 flow status/event_timing/LT 也有回退（见 compare 自动 regressions），非仅 load。 attempts: R5: n=5；R6: baseline n=5 / after n=5（真实 QA 只读，旧 dist+proxy vs 新 build QA 18877）；单次安静 attempt；n=5 的 P95≈max；QA 数据/后端状态非确定性。 |
| scroll_frame_gap_max_ms | jobs-b-real-flow | R5 254→348 (Δ37%) | jobs-b-real-flow:scroll_frame_gap_max_ms [primary] 357→368 (Δ3.1%) | 37 | 已解决（回归未复现；绝对值仍高） | R5: 254→348ms (+37%, n=5, Jobs B real-flow JS probe)。R6 baseline 357→after 368ms (+3.1%, n=5)；R6 baseline（同旧 dist）已 357（与 R5 after 348 同量级，+2.6%），after 仅 +3.1% 非显著；R5 +37% 未复现。绝对值 357–368ms 仍高（真实 QA/软件渲染），需 context；不把 +3.1% 称改善。 attempts: R5: n=5；R6: baseline n=5 / after n=5（jobs-b-real-flow，50/页真实 QA 只读 + JS scroll probe）；单次安静 attempt。 |
| scroll_blank_frames | runs-b-100-flow | R5 8→11 (Δ37.5%) | runs-b-100-flow:scroll_blank_frames [real-wheel] 0→0 (Δ—%) ; runs-b-100-flow:scroll_probe_blank_frames [R5-same-method probe] 10→14 (Δ40%) | 37.5 | 数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余/扩大 +40% 未解决） | R5: 8→11 (+37.5%, n=5, 旧 probe)。R6 real-wheel：0→0（n=5）；R6 同款旧 probe 10→14 (+40%)，旧 probe 口径下仍回退（未解决）。真实输入 E2E 无空白为负向证据；R5 regression 来自 probe 轨迹/口径，不作为真实用户空白。 attempts: R5: n=5；R6: baseline n=5 / after n=5（runs-b-100-flow；真实 wheel+keyboard 滚动 + R5 同款 probe 对照）；单次安静 attempt；runs real QA 503 不参与。 |
| scroll_blank_frames | runs-b-1000-multibatch | R5 16→19 (Δ18.8%) | runs-b-multibatch-1000-desktop:scroll_blank_frames [real-wheel] 0→0 (Δ—%) ; runs-b-multibatch-1000-desktop:scroll_probe_blank_frames [R5-same-method probe] 12.5→18 (Δ44%) | 18.8 | 数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余/扩大 +44% 未解决） | R5: 16→19 (+18.8%, n=5, 旧 probe)。R6 real-wheel：0→0（n=10 desktop multibatch 1000）；R6 同款旧 probe 12.5→18 (+44%)，旧 probe 口径下仍回退（未解决）。真实输入 E2E 无空白为负向证据；R5 regression 来自 probe 轨迹/口径，不作为真实用户空白。 attempts: R5: n=5；R6: baseline n=10 / after n=10（runs-b-multibatch-1000-desktop：mock cursor 100/批×10 真实 click load-more，随后 real wheel+keyboard 滚动 + R5 同款 probe）；mobile n=5 real-wheel blank 0（无 probe）；单次安静 attempt。 |

性能对比原始文件：`docs/audit/frontend-perf-round6-comparison-rows.json`（自动渲染；绝对值与变化率同时给出，不以百分比替代绝对值）。

对比环境标志：`{"code_head":"04e9ced8732a3021e335dc699f6bfc4dcf0b3769","baseline":"R5 final dist index-DCm04X3e.js (static snapshot)","after":"R6 build index-BDKH8P8M.js (QA 18877)","browser":"headless Edge + SwiftShader (real_gpu=false)"}`

#### 阶段耗时（baseline → after；median / P95 / max，单位 ms）

| 场景 | 视口 | 数据源 | 阶段 | baseline median | baseline p95 | baseline max | after median | after p95 | after max | median Δ% |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| — | — | — | — | — | — | — | — | — | — | — |

#### 其它指标（baseline → after；自动）

| 场景 | 视口 | 指标 | baseline | after | Δ% |
|---|---|---|---:|---:|---:|
| jobs-a-loose-50 | 1440x900 (desktop) | load_ms | 2058 | 2680 | +30.2% |
| jobs-a-loose-50 | 1440x900 (desktop) | long_task_max_ms | 548 | 634 | +15.7% |
| jobs-a-loose-50 | 1440x900 (desktop) | long_task_total_ms | 1248 | 1581 | +26.7% |
| jobs-a-loose-50 | 1440x900 (desktop) | scroll_frame_gap_max_ms | 253 | 405 | +60.1% |
| jobs-a-loose-100 | 1440x900 (desktop) | heap_mb | 7.52 | 8.75 | +16.4% |
| jobs-a-loose-500 | 1440x900 (desktop) | scroll_frame_gap_max_ms | 282 | 487 | +72.7% |
| jobs-a-loose-1000 | 1440x900 (desktop) | scroll_frame_gap_max_ms | 240 | 279 | +16.3% |
| jobs-a-loose-2500 | 1440x900 (desktop) | long_task_max_ms | 411 | 568 | +38.2% |
| jobs-a-group500 | 1440x900 (desktop) | heap_mb | 9.8 | 10.93 | +11.5% |
| runs-a-loaded-1000-desktop | 1440x900 (desktop) | long_task_max_ms | 428.5 | 586 | +36.8% |
| runs-a-loaded-5000-desktop | 1440x900 (desktop) | heap_mb | 16.93 | 24.26 | +43.3% |
| runs-a-loaded-5000-desktop | 1440x900 (desktop) | scroll_probe_frame_gap_max_ms | 273.5 | 317 | +15.9% |
| runs-a-loaded-10000-desktop | 1440x900 (desktop) | load_ms | 1903.5 | 2449 | +28.7% |
| runs-a-loaded-10000-desktop | 1440x900 (desktop) | heap_mb | 22.3 | 30.6 | +37.2% |
| runs-a-loaded-10000-desktop | 1440x900 (desktop) | loaf_max_ms | 715.05 | 805.9 | +12.7% |
| runs-a-loaded-10000-desktop | 1440x900 (desktop) | scroll_frame_gap_p95_ms | 188.25 | 235.4 | +25% |
| runs-a-loaded-10000-desktop | 1440x900 (desktop) | scroll_frame_gap_max_ms | 226.95 | 260.75 | +14.9% |
| runs-a-loaded-10000-desktop | 1440x900 (desktop) | scroll_phase_long_task_total_ms | 259.92 | 347.65 | +33.8% |
| runs-a-loaded-1000-mobile | 390x844 (mobile) | load_ms | 823 | 1473 | +79% |
| runs-a-loaded-1000-mobile | 390x844 (mobile) | heap_mb | 8.72 | 10.03 | +15% |
| runs-a-loaded-1000-mobile | 390x844 (mobile) | long_task_total_ms | 487 | 1084 | +122.6% |
| runs-a-loaded-1000-mobile | 390x844 (mobile) | loaf_max_ms | 310.3 | 423.1 | +36.4% |
| runs-a-loaded-1000-mobile | 390x844 (mobile) | scroll_frame_gap_p95_ms | 42.9 | 109.2 | +154.5% |
| runs-a-loaded-5000-mobile | 390x844 (mobile) | heap_mb | 17.66 | 21.95 | +24.3% |
| runs-a-loaded-10000-mobile | 390x844 (mobile) | load_ms | 1006 | 1551 | +54.2% |
| runs-a-loaded-10000-mobile | 390x844 (mobile) | heap_mb | 22.23 | 27.41 | +23.3% |
| runs-a-loaded-10000-mobile | 390x844 (mobile) | long_task_total_ms | 945 | 1349 | +42.8% |
| runs-a-loaded-10000-mobile | 390x844 (mobile) | loaf_max_ms | 481 | 632.9 | +31.6% |
| jobs-b-real-flow | 1440x900 (desktop) | status_filter_ms | 287 | 440 | +53.3% |
| jobs-b-real-flow | 1440x900 (desktop) | event_timing_max_ms | 512 | 1064 | +107.8% |
| jobs-b-real-flow | 1440x900 (desktop) | inp_ms | 496 | 744 | +50% |
| jobs-b-real-flow | 1440x900 (desktop) | long_task_max_ms | 570 | 780 | +36.8% |
| jobs-b-mock-flow-2000 | 1440x900 (desktop) | heap_mb | 10.73 | 13.56 | +26.4% |
| runs-b-100-flow | 1440x900 (desktop) | date_filter_ms | 387 | 428 | +10.6% |
| runs-b-100-flow | 1440x900 (desktop) | inp_ms | 528 | 760 | +43.9% |
| runs-b-100-flow | 1440x900 (desktop) | event_timing_max_ms | 128 | 152 | +18.8% |
| runs-b-real | 1440x900 (desktop) | load_ms | 1759 | 1989 | +13.1% |

> A 类同工作量 loaded-state（R6 baseline=R5 final 已虚拟化；after=R6 build；oversized 非契约夹具仅 UI/scroll 对比）；B 类真实/mock flow 按各自同数据、同 harness 比较；跨类不可直接比较。

对比限制：
- headless Edge + --disable-gpu（SwiftShader 软件渲染，real_gpu=false）；实验室单机 n=5/10/20，不是 RUM/生产 P75/P95。
- A loaded-state 使用 oversized single-response 非契约夹具，不代表真实 cursor 分页加载性能。
- B real QA 数据规模小且可能随 QA 状态变化；B mock 为确定性数据，非真实 Doris/HANA。
- P95 nearest-rank；n=5 时 P95=max；环境/负载波动见各 evidence load 与原始 samples。


公平基准与 12 条 Round5 regressions disposition 见 §9 自动表（12 条）与 frontend-perf-round6-comparison.json；A/B 同工作量说明与不可比项见上表；所有绝对值/Δ 均来自 compare JSON 原始 rows。

## 10. Legacy audit records/误报修复前后、负向测试结果、capture 18/18

Round6 audit producer 输出逐条 `assertion_records`（schema `data2x.assertion-records/v1`；id=`scenario|viewport|route|check`，稳定派生；`ok` boolean；`observed`/`expected` 必有；fail `message` 与 `failures[]` 一致；`assertion_summary` 含 total/passed/failed/ok/unique_ids/duplicate_ids/by_scenario/by_viewport）。`evidence-common` 在 manifest/checker 中**独立从 records 重算** total/passed/failed/unique/duplicate/by_scenario/by_viewport 并逐项核对 top/summary/assertion_summary/failures/exit_code（不信任运行时计数器）；Round6 新 evidence 不再有 `total-not-derivable` warning；Round5 旧 evidence 仍保留历史 4 warnings。
Round5→Round6 audit 对比：assertions passed/total: 805/805 → 805/805；failed assertions: 0 → 0；assertion_records: —（R5 无 records） → 805；warnings: 77 → 76；exit_code: 0 → 0；git_head / source_stable: 06d2cee7/true → 04e9ced8/true；screenshots: 75 → 75。Round6 audit 记录/负向测试见 §10 与 frontend-audit-round6-final.json；records 明细完整保留。
负向自测：`scripts/__tests__/round6-audit-records-selftest.mjs` 21/0（翻转 ok/删 observed/expected/重复 id/非派生 id/ok 非 bool/failures↔message 不一致/计数与 exit 矛盾/schema 缺失/assertion_summary 缺失等均 FAIL；无 records 旧 audit 保留 warning 兼容）；audit producer selftest 另含 assertion-records-schema/tamper-detection 场景（见 `audit_negative_rows` 与 selftest JSON）。
Capture（正式 scripts/frontend_capture.mjs；双视口 overlay 18/18）：提取 18 行，见 §10 表；任何 FAILED/失败路径保留在 evidence JSON，不改写为通过。

Audit / audit-selftest 严格证据（自动，producer/validator 分离）：

| key | kind | producer status/exit | validator status/exit | total/passed/failed | warnings |
|---|---|---|---|---|---|
| audit_regression | audit | passed/0 | passed/0 | 805/805/0 | 76 |
| audit_selftest | audit_selftest | passed/0 | passed/0 | 134/134/0 | 0 |
| behavior_regression | behavior | passed/0 | passed/0 | 72/72/0 | 2 |
| capture | capture | passed/0 | passed/0 | 18/18/0 | 0 |
| draft_concurrency | draft_concurrency | passed/0 | passed/0 | 14/14/0 | 0 |
| draft_recovery | draft_recovery | passed/0 | passed/0 | 16/16/0 | 0 |
| job_safety | job_safety | passed/0 | passed/0 | 19/19/0 | 0 |
| jobs_cursor | jobs_cursor | passed/0 | passed/0 | 16/16/0 | 0 |
| jobs_virtual | jobs_virtual | passed/0 | passed/0 | 25/25/0 | 0 |
| pagination_regression | pagination | passed/0 | passed/0 | 20/20/0 | 0 |
| perf_jobs_after | jobs_perf | passed/0 | passed/0 | 8/8/0 | 0 |
| perf_runs_after | jobs_perf | passed/0 | passed/0 | 10/10/0 | 0 |
| review | review | passed/0 | passed/0 | 80/80/0 | 0 |
| runs_pipeline_after | runs_pipeline | passed/0 | passed/0 | 7/7/0 | 0 |
| runs_virtual_after | runs_virtual | passed/0 | passed/0 | 27/27/0 | 0 |
| visual_metrics | visual_metrics | passed/0 | passed/0 | 70/70/0 | 0 |
| visual_metrics_selftest | visual_metrics_selftest | passed/0 | passed/0 | 21/21/0 | 0 |

修复前后（自动表）：

| 指标/阶段 | 修复前（Round4 clean audit） | 修复后（Round6 audit） | 说明 |
|---|---|---|---|
| assertions passed/total | 805/805 | 805/805 | Round5 audit=805/805；Round6 audit=805/805；Round4 旧 730/735（5 个 .stat.err 误报）已由 Round5 修复；Round6 assertion_records 逐条独立重算（records 长度=805） |
| failed assertions | 0 | 0 | Round6 failed 由 assertion_records 独立重算 |
| assertion_records | —（R5 无 records） | 805 | Round6 assertion_records_schema=data2x.assertion-records/v1；top/summary/assertion_summary/failures/exit 均由 records 重算核对 |
| warnings | 77 | 76 |  |
| exit_code | 0 | 0 |  |
| git_head / source_stable | 06d2cee7/true | 04e9ced8/true |  |
| screenshots | 75 | 75 |  |

负向测试（自动表）：

| 负向用例 | 期望 | 实际结果 | 通过 |
|---|---|---|---|
| 普通 API 500 必须失败（exitCode=1 / failures>0），且按 route/page 归属 | 6 项语义断言均符合预期 | 符合预期（6/6 checks） | PASS |
| AUTH=off 时仅精确白名单 GET /api/auth/me 401 通过（命中明细可审计） | 5 项语义断言均符合预期 | 符合预期（5/5 checks） | PASS |
| 其它 401 不自动放行：GET /api/other-401 → 失败 | 3 项语义断言均符合预期 | 符合预期（3/3 checks） | PASS |
| 白名单精确匹配：POST /api/auth/me 401、GET /api/auth/me?x=1 401 均失败；AUTH=on 不自动放行 | 2 项语义断言均符合预期 | 符合预期（2/2 checks） | PASS |
| AUTH=on 环境不自动放行 /api/auth/me 401（未登录态需显式 fixture 规则） | 2 项语义断言均符合预期 | 符合预期（2/2 checks） | PASS |
| API 404 被识别为 api_404 并指明 endpoint（GET /api/missing） | 2 项语义断言均符合预期 | 符合预期（2/2 checks） | PASS |
| 404 分类区分：SPA 文档 fallback 200 不算错；静态资源 404=asset_404；文档 404=spa_fallback_missing | 4 项语义断言均符合预期 | 符合预期（4/4 checks） | PASS |
| 真实连接拒绝（关闭端口）被记录为 requestfailed 失败，不当作取消 | 5 项语义断言均符合预期 | 符合预期（5/5 checks） | PASS |
| route.abort('failed') 注入真实网络失败：记录并失败（不得被 ERR_ABORTED 逻辑吞掉） | 2 项语义断言均符合预期 | 符合预期（2/2 checks） | PASS |
| 显式 AbortController 取消记录为 canceled（explicit_abort），不误报失败 | 4 项语义断言均符合预期 | 符合预期（4/4 checks） | PASS |
| console.error 与 HTTP 分别输出：仅 console.error 时 HTTP 无失败、console 单独失败 | 5 项语义断言均符合预期 | 符合预期（5/5 checks） | PASS |
| QA Doris 白名单仅显式 flag 生效；精确匹配 method+path+query+status+body 原因；命中可审计 | 5 项语义断言均符合预期 | 符合预期（5/5 checks） | PASS |
| 未传 --qa-allow-unreachable-doris 时，同样的 Doris 500 全部失败 | 3 项语义断言均符合预期 | 符合预期（3/3 checks） | PASS |
| 测试 fixture 白名单带 expected_hits：命中 1 次通过；命中次数不符即失败（防白名单吞掉更多错误） | 2 项语义断言均符合预期 | 符合预期（2/2 checks） | PASS |
| pageerror 独立记录（http.page_errors），不被当作 HTTP/console 失败重复计 | 2 项语义断言均符合预期 | 符合预期（2/2 checks） | PASS |
| 裁切 fixture：装饰溢出不计文字裁切；硬裁切/ellipsis/boxOverflow/tableHScroll 正确分类 | 11 项语义断言均符合预期 | 符合预期（11/11 checks） | PASS |
| 正向 fixture：.stat.err 半透明 inline 徽标不误报；不透明 card/panel/modal/section/list card/content stat 全通过；非卡元素不触发 card 规则 | 8 项语义断言均符合预期 | 符合预期（8/8 checks） | PASS |
| 负向：透明 .card 仍被 transparentCards 捕获；glassy .card 仍被 glassyCards 捕获 → 原有不透明/无 backdrop-filter 断言仍 fail | 4 项语义断言均符合预期 | 符合预期（4/4 checks） | PASS |
| 负向：card 内嵌 badge 不覆盖父 card 判定（opaque 父通过；transparent 父仍被标；badge 自身不进 content surfaces） | 4 项语义断言均符合预期 | 符合预期（4/4 checks） | PASS |
| 负向：透明/玻璃 pill、tag、toast、tooltip、chrome sheet 不触发 card 规则（不在 content / transparent / glassy 列表） | 4 项语义断言均符合预期 | 符合预期（4/4 checks） | PASS |
| 负向：透明 .panel/.subpanel/.content-section/.modal/.modal-content/.jobcard/.gcard/非 inline div.stat 仍进 transparentCards → 真实内容面断言仍 fail | 10 项语义断言均符合预期 | 符合预期（10/10 checks） | PASS |
| 负向：inline badge 低对比度 / 低 opacity / 被裁切 / 越界 → inlineBadgeIssues 非空并使新增 inline badge 断言 fail | 9 项语义断言均符合预期 | 符合预期（9/9 checks） | PASS |
| 动态 DOM：opaque .card 改 transparent 后重判被捕获；.stat.err 改低对比色后被 inline badge 对比度检查捕获（实时 computed style，不缓存） | 2 项语义断言均符合预期 | 符合预期（2/2 checks） | PASS |
| assertion records：稳定 id、必填字段、falsy observed/expected 保留、summary 由 records 重算、occurrence 后缀唯一 | 10 项语义断言均符合预期 | 符合预期（10/10 checks） | PASS |
| assertion records 篡改检测：翻转 ok / 删 record / 重复 id / 缺 observed/expected / failures 与 message 不一致 / ok 非 boolean / 非派生 id / exit_code 矛盾 均被 validate 检出 | 10 项语义断言均符合预期 | 符合预期（10/10 checks） | PASS |
| 真实 audit 输出 assertion records 独立校验（frontend-audit-round6-final.json） | 7 项语义断言均符合预期 | 符合预期（7/7 checks） | PASS |

#### Capture 结果（正式 scripts/frontend_capture.mjs；双视口 overlay 18/18）

| 视口 | overlay | 截图 | 结果 | 说明 |
|---|---|---|---|---|
| 1440x900 | job-modal-new | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-job-modal-new.png | PASS | label=任务新建 modal；ms=13739；error=null；screenshots=1 |
| 1440x900 | job-modal-edit | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-job-modal-edit.png | PASS | label=任务编辑 modal；ms=17838；error=null；screenshots=1 |
| 1440x900 | target-table-picker | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-target-table-picker.png | PASS | label=目标表 picker；ms=17374；error=null；screenshots=1 |
| 1440x900 | run-detail | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-run-detail.png | PASS | label=运行详情；ms=11517；error=null；screenshots=1 |
| 1440x900 | history-detail | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-history-detail.png | PASS | label=HistoryDetail；ms=10418；error=null；screenshots=1 |
| 1440x900 | sql-editor | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-sql-editor.png | PASS | label=SQL 编辑器（Modeling）；ms=12719；error=null；screenshots=1 |
| 1440x900 | modeling-delete-menu | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-modeling-delete-menu.png | PASS | label=Modeling 删除菜单；ms=7500；error=null；screenshots=1 |
| 1440x900 | confirm-model-delete | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-confirm-model-delete.png | PASS | label=Confirm（建模删除确认）；ms=9791；error=null；screenshots=1 |
| 1440x900 | datahealth-contract-editor | docs/audit/frontend-screenshots-round6-final/overlays/1440x900-datahealth-contract-editor.png | PASS | label=DataHealth 契约编辑器；ms=9211；error=null；screenshots=1 |
| 390x844 | job-modal-new | docs/audit/frontend-screenshots-round6-final/overlays/390x844-job-modal-new.png | PASS | label=任务新建 modal；ms=8677；error=null；screenshots=1 |
| 390x844 | job-modal-edit | docs/audit/frontend-screenshots-round6-final/overlays/390x844-job-modal-edit.png | PASS | label=任务编辑 modal；ms=14845；error=null；screenshots=1 |
| 390x844 | target-table-picker | docs/audit/frontend-screenshots-round6-final/overlays/390x844-target-table-picker.png | PASS | label=目标表 picker；ms=14527；error=null；screenshots=1 |
| 390x844 | run-detail | docs/audit/frontend-screenshots-round6-final/overlays/390x844-run-detail.png | PASS | label=运行详情；ms=9172；error=null；screenshots=1 |
| 390x844 | history-detail | docs/audit/frontend-screenshots-round6-final/overlays/390x844-history-detail.png | PASS | label=HistoryDetail；ms=8346；error=null；screenshots=1 |
| 390x844 | sql-editor | docs/audit/frontend-screenshots-round6-final/overlays/390x844-sql-editor.png | PASS | label=SQL 编辑器（Modeling）；ms=8636；error=null；screenshots=1 |
| 390x844 | modeling-delete-menu | docs/audit/frontend-screenshots-round6-final/overlays/390x844-modeling-delete-menu.png | PASS | label=Modeling 删除菜单；ms=5360；error=null；screenshots=1 |
| 390x844 | confirm-model-delete | docs/audit/frontend-screenshots-round6-final/overlays/390x844-confirm-model-delete.png | PASS | label=Confirm（建模删除确认）；ms=5634；error=null；screenshots=1 |
| 390x844 | datahealth-contract-editor | docs/audit/frontend-screenshots-round6-final/overlays/390x844-datahealth-contract-editor.png | PASS | label=DataHealth 契约编辑器；ms=6166；error=null；screenshots=1 |

## 11. strict evidence 每项 producer 与 validator 的实际 command / exit code / 时间（自动）

每项证据的 producer 字段来自实际 producer 运行（写入 evidence JSON 顶层并经 producer runlog 校验）；validator 运行单独记录在 runlog.validator_runs 与 manifest.validator*；**不得用 validator exit 0 填 producer 结果**。producer passed + validator failed → 整体 failed；缺 producer/validator runlog → blocked/failed，不猜 passed。

| key | producer status/exit | producer started → finished (UTC) | producer command | validator status/exit | validator started → finished (UTC) | validator command | overall |
|---|---|---|---|---|---|---|---|
| audit_regression | passed / 0 | 2026-12-17 12:11:52Z → 2026-12-17 12:18:09Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_audit.mjs --base=http://127.0.0.1:18877 --auth-base=http://127.0.0.1:18888 --user=admin --pass=*** --qa-allow-unreachable-doris --out=d… | passed / 0 | 2026-12-17 12:58:45Z → 2026-12-17 12:58:45Z | node scripts/round6_validate_evidence.mjs --key=audit_regression --kind=audit --file=docs/audit/frontend-audit-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| audit_selftest | passed / 0 | 2026-12-17 12:24:32Z → 2026-12-17 12:27:49Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_audit_selftest.mjs --json=data/_testtmp/r6-selftest-with-audit-v1.json --audit-json=docs/audit/frontend-audit-round6-final.json | passed / 0 | 2026-12-17 12:58:45Z → 2026-12-17 12:58:45Z | node scripts/round6_validate_evidence.mjs --key=audit_selftest --kind=audit_selftest --file=docs/audit/frontend-audit-selftest-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| behavior_regression | passed / 0 | 2026-12-17 12:16:19Z → 2026-12-17 12:20:07Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_behavior.mjs --base=http://127.0.0.1:18877 --qa-allow-unreachable-doris=1 --json=docs/audit/frontend-behavior-round6-final.json | passed / 0 | 2026-12-17 12:58:38Z → 2026-12-17 12:58:39Z | node scripts/round6_validate_evidence.mjs --key=behavior_regression --kind=behavior --file=docs/audit/frontend-behavior-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| capture | passed / 0 | 2026-12-17 12:11:04Z → 2026-12-17 12:14:42Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_capture.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-capture-round6-final.json --out=docs/audit/frontend-screenshots-ro… | passed / 0 | 2026-12-17 12:58:44Z → 2026-12-17 12:58:45Z | node scripts/round6_validate_evidence.mjs --key=capture --kind=capture --file=docs/audit/frontend-capture-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| draft_concurrency | passed / 0 | 2026-12-17 12:23:13Z → 2026-12-17 12:31:50Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_draft_concurrency.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-draft-concurrency-round6-final.json | passed / 0 | 2026-12-17 12:58:43Z → 2026-12-17 12:58:43Z | node scripts/round6_validate_evidence.mjs --key=draft_concurrency --kind=draft_concurrency --file=docs/audit/frontend-draft-concurrency-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| draft_recovery | passed / 0 | 2026-12-17 12:18:04Z → 2026-12-17 12:22:35Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_draft_recovery.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-draft-recovery-round6-final.json | passed / 0 | 2026-12-17 12:58:41Z → 2026-12-17 12:58:43Z | node scripts/round6_validate_evidence.mjs --key=draft_recovery --kind=draft_recovery --file=docs/audit/frontend-draft-recovery-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| job_safety | passed / 0 | 2026-12-17 12:13:22Z → 2026-12-17 12:17:26Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_job_safety.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-job-safety-round6-final.json | passed / 0 | 2026-12-17 12:58:40Z → 2026-12-17 12:58:41Z | node scripts/round6_validate_evidence.mjs --key=job_safety --kind=job_safety --file=docs/audit/frontend-job-safety-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| jobs_cursor | passed / 0 | 2026-12-17 12:13:12Z → 2026-12-17 12:14:28Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_cursor_round4.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-jobs-cursor-round6-final.json | passed / 0 | 2026-12-17 12:58:38Z → 2026-12-17 12:58:38Z | node scripts/round6_validate_evidence.mjs --key=jobs_cursor --kind=jobs_cursor --file=docs/audit/frontend-jobs-cursor-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| jobs_virtual | passed / 0 | 2026-12-17 12:11:57Z → 2026-12-17 12:19:32Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_virtual_round5.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-jobs-virtual-round6-final.json | passed / 0 | 2026-12-17 12:58:37Z → 2026-12-17 12:58:38Z | node scripts/round6_validate_evidence.mjs --key=jobs_virtual --kind=jobs_virtual --file=docs/audit/frontend-jobs-virtual-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| pagination_regression | passed / 0 | 2026-12-17 12:11:27Z → 2026-12-17 12:12:47Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_pagination_round3.mjs --base=http://127.0.0.1:18877 --real-cursor=1 --json=docs/audit/frontend-pagination-round6-final.json | passed / 0 | 2026-12-17 12:58:39Z → 2026-12-17 12:58:40Z | node scripts/round6_validate_evidence.mjs --key=pagination_regression --kind=pagination --file=docs/audit/frontend-pagination-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| perf_jobs_after | passed / 0 | 2026-12-17 11:43:29Z → 2026-12-17 11:51:26Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_perf_round6_jobs.mjs --phase=after --runs=5 --warmup=1 --out=docs/audit/frontend-perf-round6-jobs-after.json --traces=docs/audit/fronte… | passed / 0 | 2026-12-17 12:58:46Z → 2026-12-17 12:58:47Z | node scripts/round6_validate_evidence.mjs --key=perf_jobs_after --kind=jobs_perf --file=docs/audit/frontend-perf-round6-jobs-after.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| perf_runs_after | passed / 0 | 2026-12-17 11:51:55Z → 2026-12-17 12:09:37Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_perf_round6_runs.mjs --phase=after --out=docs/audit/frontend-perf-round6-runs-after.json --traces=docs/audit/frontend-perf-round6-trace… | passed / 0 | 2026-12-17 12:58:48Z → 2026-12-17 12:58:54Z | node scripts/round6_validate_evidence.mjs --key=perf_runs_after --kind=jobs_perf --file=docs/audit/frontend-perf-round6-runs-after.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| review | passed / 0 | 2026-12-17 12:29:34Z → 2026-12-17 12:31:43Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_review_checks.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-review-round6-final.json --shots=docs/audit/frontend-review-… | passed / 0 | 2026-12-17 12:58:44Z → 2026-12-17 12:58:44Z | node scripts/round6_validate_evidence.mjs --key=review --kind=review --file=docs/audit/frontend-review-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| runs_pipeline_after | passed / 0 | 2026-12-17 12:15:09Z → 2026-12-17 12:32:32Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_runs_pipeline_round6.mjs --phase=after --base=http://127.0.0.1:18885 --combos=1000:50,1000:100,5000:50,5000:100,10000:100 --out=C:\User… | passed / 0 | 2026-12-17 12:58:46Z → 2026-12-17 12:58:46Z | node scripts/round6_validate_evidence.mjs --key=runs_pipeline_after --kind=runs_pipeline --file=docs/audit/frontend-runs-pipeline-round6-after.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| runs_virtual_after | passed / 0 | 2026-12-17 12:26:19Z → 2026-12-17 12:30:14Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_runs_virtual_round5.mjs --phase=after --base=http://127.0.0.1:18885 --sizes=100,1000,5000,10000 --out=docs/audit/frontend-runs-virtual-… | passed / 0 | 2026-12-17 12:58:45Z → 2026-12-17 12:58:46Z | node scripts/round6_validate_evidence.mjs --key=runs_virtual_after --kind=runs_virtual --file=docs/audit/frontend-runs-virtual-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| visual_metrics | passed / 0 | 2026-12-17 12:16:11Z → 2026-12-17 12:19:11Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_visual_metrics.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-visual-metrics-round6-final.json | passed / 0 | 2026-12-17 12:58:43Z → 2026-12-17 12:58:43Z | node scripts/round6_validate_evidence.mjs --key=visual_metrics --kind=visual_metrics --file=docs/audit/frontend-visual-metrics-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-round6.json | passed |
| visual_metrics_selftest | passed / 0 | 2026-12-17 12:20:01Z → 2026-12-17 12:28:06Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_visual_metrics_selftest.mjs --json=docs/audit/frontend-visual-metrics-selftest-round6-final.json | passed / 0 | 2026-12-17 12:58:43Z → 2026-12-17 12:58:44Z | node scripts/round6_validate_evidence.mjs --key=visual_metrics_selftest --kind=visual_metrics_selftest --file=docs/audit/frontend-visual-metrics-selftest-round6-final.json --runlog=docs/audit/frontend-evidence-runlog-rou… | passed |

自动汇总：evidence 17 项 —— **passed 17 / failed 0 / blocked 0 / skipped 0**；测试断言合计 1362/1362（failed 断言 0）；warning 对象合计 78；failure 对象合计 0。 `evidence_all_exit_zero` 由 strict checker 按 producer 真实 exit_code 计算（blocked/skipped 不参与；manifest 不自证）。

#### 全部 evidence 明细摘要（自动）

| key | kind | status | exit_code | total/passed/failed/warnings/failures | data_source | declared_only |
|---|---|---|---|---|---|---|
| audit_regression | audit | passed | 0 | 805/805/0/76/0 | real | http, allowlist_hits, requestfailed_failed, requestfailed_canceled, source_stable, served_stable |
| audit_selftest | audit_selftest | passed | 0 | 134/134/0/0/0 | mock | — |
| behavior_regression | behavior | passed | 0 | 72/72/0/2/0 | mixed | legacy_total, legacy_passed, audit_checks_total, audit_checks_passed, source_stable, served_stable, http, allowlist_hits |
| capture | capture | passed | 0 | 18/18/0/0/0 | real | cleanup_errors, page_errors, console_errors |
| draft_concurrency | draft_concurrency | passed | 0 | 14/14/0/0/— | mixed | — |
| draft_recovery | draft_recovery | passed | 0 | 16/16/0/0/— | real | — |
| job_safety | job_safety | passed | 0 | 19/19/0/0/— | real | — |
| jobs_cursor | jobs_cursor | passed | 0 | 16/16/0/0/0 | mixed | status, data_source, mode, source_stable, served_stable, mock_checks, real_qa_checks, mock_data_source, real_qa_data_source |
| jobs_virtual | jobs_virtual | passed | 0 | 25/25/0/0/0 | mixed | status, data_source, mode, source_stable, served_stable, mock_checks, real_checks, append_pages, virtualized_rows_max, big_group_kids |
| pagination_regression | pagination | passed | 0 | 20/20/0/0/0 | mixed | mode, source_stable, served_stable, mocked_history_checks, real_legacy_checks, real_cursor_checks, real_cursor_all_503_expected_qa, jobs_parallel_check |
| perf_jobs_after | jobs_perf | passed | 0 | 8/8/0/0/0 | mixed | expected_scenarios, scenarios, measured_runs_planned, warmup_runs, valid_measured_samples, trace_files, anomalies |
| perf_runs_after | jobs_perf | passed | 0 | 10/10/0/0/0 | mixed | expected_scenarios, scenarios, measured_runs_planned_total, warmup_runs, valid_measured_samples, trace_files, anomalies |
| review | review | passed | 0 | 80/80/0/0/0 | real | — |
| runs_pipeline_after | runs_pipeline | passed | 0 | 7/7/0/0/0 | mock | scenarios_total, scenarios_ok, scenarios_with_failed_checks |
| runs_virtual_after | runs_virtual | passed | 0 | 27/27/0/0/— | mixed | — |
| visual_metrics | visual_metrics | passed | 0 | 70/70/0/0/0 | real | route_checks_expected, routeChecks, contrastBadTotal, touchBadTotal, desktopCompactControls, h1Missing, h1Duplicate, alignMismatch, overflow, touchBadMobile, contrastTop |
| visual_metrics_selftest | visual_metrics_selftest | passed | 0 | 21/21/0/0/— | mock | — |

> `declared_only` 字段无法由 checker 从逐条明细独立重算，已在 manifest 中显式标注；其余可由明细重算的字段均由 checker 重算。

## 12. 前端/后端测试明细与测试文件 SHA256

测试明细来自 `docs/audit/round6-test-results.json`（lead/各 owner 实测；日志见 docs/audit/web-*-round6-final.log、rust-round6-final-*.log、frontend-audit-selftest-round6-final.log、capture selftest、round6-prep-selftests.log）。Round6 无后端 Rust 源码变更（`crates/data2x-server/src` 在 06d2cee..04e9ced 无 diff）；Rust attempt2 final 407 pass/0 fail/1 ignored（exit0），attempt1 405 pass/2 timing flake（exit101，保留）；sec01 integration 4 pass → 合计 411 pass/0 fail/1 ignored。fmt/clippy exit0；isolated mcp QPS pass，isolated dataapi deadline 在残余负载下 0/1（1.707s>1.6s，保留不改写）。
Web：Vitest 555/555；`npm run check` exit0（0 errors / 203 warnings，warnings 保留）；build exit0，dist index-BDKH8P8M.js（195176B，sha E08DCDEB…）。Round6 selftests：report-claims 11/0、audit-records 21/0、mock-composition 15/0、revision-context 16/0；audit producer selftest 27/27 scenarios、134/134 checks（含 live records 7/7；standalone 26/27 scenarios、127/127 checks）；capture selftest 9/9（mock + mock_composition）。
未运行/失败项如实保留：Rust attempt1 2 timing flakes、isolated dataapi deadline retry 失败（负载敏感）、Web 203 lint warnings、audit warnings 76；不得把“最终 attempt2 pass”写成 attempt1 也 pass。

| 套件/命令 | 结果 | 退出码 | 日志/证据 |
|---|---|---|---|
| Web Vitest（npm test） | 555/555 tests passed | 0 | docs/audit/web-vitest-round6-final.log |
| Web check（npm run check；vue-tsc + eslint） | exit 0；0 errors / 203 warnings | 0 | docs/audit/web-check-round6-final.log |
| Web build（npm run build） | exit 0；index-BDKH8P8M.js 195176B（sha E08DCDEB…） | 0 | docs/audit/web-build-round6-final.log |
| Rust cargo test --workspace --locked --lib --no-fail-fast（attempt2 final） | 407 passed / 0 failed / 1 ignored | 0 | docs/audit/rust-round6-final-lib-test2.log |
| Rust attempt1（保留的 timing flakes） | 405 passed / 2 failed / 1 ignored（dataapi deadline / mcp QPS under heavy parallel load） | 101 | docs/audit/rust-round6-final-lib-test1-flake.log |
| Rust fmt / clippy | fmt exit 0；clippy exit 0 | 0 | docs/audit/rust-round6-final-clippy.log |
| Rust isolated retries（mcp batch QPS passed；dataapi deadline still failed under residual load） | mcp QPS 1/1 pass；dataapi deadline 0/1（1.707s>1.6s）；保留不改写 | 101 | docs/audit/rust-round6-final-isolated-dataapi-deadline.log |
| Rust integration sec01 startup prebuilt | 4 passed / 0 failed | 0 | docs/audit/rust-round6-final-result.json |
| Round6 prep selftests（report-claims/audit-records/mock-composition/revision-context） | 11/0、21/0、15/0、16/0 passed（exit 0） | 0 | docs/audit/round6-prep-selftests.log |
| Audit producer selftest（with live audit records） | 27/27 scenarios、134/134 checks（含 assertion-records-live-audit 7/7、schema/tamper 20 项） | 0 | docs/audit/frontend-audit-selftest-round6-final.log |
| Audit producer standalone selftest | 26/27 scenarios、127/127 checks（不含 live audit 场景） | 0 | docs/audit/frontend-audit-selftest-round6-standalone-final.log |
| Capture selftest | 9/9 passed（local-deterministic-fixtures + formal-producer-empty-list-negative + mock_composition） | 0 | docs/audit/frontend-capture-round6-selftest.json |

测试文件 SHA256（自动，checker 会重算核对）：

| 测试文件 | total_lines | bytes | sha256 |
|---|---|---|---|
| `scripts/__tests__/round6-audit-records-selftest.mjs` | 109 | 9017 | `08cf040323e914a51f645b8414a7ce73221bef92c195d6a565d4be3dd6ccbb76` |
| `scripts/__tests__/round6-mock-composition-selftest.mjs` | 60 | 5525 | `d1c51759799a479a95b575e59aa7291696fb62208a68bc9405ac4393fac798ec` |
| `scripts/__tests__/round6-report-claims-selftest.mjs` | 109 | 9935 | `c3f61bb74ff673a8fcf842a1b6d4e8bfa428ebd8dfd72862d71ae0371282c9eb` |
| `scripts/__tests__/round6-revision-context-selftest.mjs` | 71 | 6817 | `808fce42e1b1c638870631fe53ff3c2dc881fc3d093915f380536390656281c0` |
| `scripts/frontend_audit_selftest.mjs` | 1139 | 82128 | `bc10561a8973aa890cacd1a10ec0a8536e7218e642f5a7a042da6df7548d71aa` |
| `scripts/frontend_capture_selftest.mjs` | 524 | 28586 | `03ae7e2055faaaee86209eaddbae22d7ae6a5ee2127d2bf3f03603bfc6416ec2` |
| `web/src/components/jobs/__tests__/JobsSearchBox.test.ts` | 52 | 2471 | `97f1cf583119522a58d625a3247ec44917361dc77c2840e5aa77c8ccb957d337` |
| `web/src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts` | 244 | 11348 | `af1fa11dd42a30a638ffd33d027a46ba0b6908e77bdcfe3a5074cf746fac7a48` |
| `web/src/lib/__tests__/runsPipeline.test.ts` | 491 | 26004 | `d7064408d33dd74dce0d081d10a7f6da5efb4bf567dd350df9f09406f3b48e9e` |
| `web/src/lib/__tests__/virtualListR6.test.ts` | 126 | 6437 | `419f45123b79662203f93de2cee76d2ea69260a20d2a01b278557fe22583b455` |
| `web/src/views/__tests__/useRunsHistory.test.ts` | 1054 | 43984 | `becff72b0f95563ba01a54887a82de4dbcc5449984464f71d84dd114e6d60aa3` |

## 13. 未完成项、blocked 项、warning、外部环境限制

**Jobs B INP（JOBS-INP-03）未达标**：targets.JOBS-B-INP=NOT_MET，after 0/5 interactions PASS；load-more median 608/P95 1392/max 1392ms、LongTask 364ms、n_valid 19/20；search median 360/P95 1056/max 1480ms、LongTask 396ms、n_valid 20/20；status-filter median 648/P95 1184/max 1288ms、LongTask 389ms、n_valid 20/20；reset median 720/P95 1088/max 1376ms、LongTask 284ms、n_valid 20/20；rapid-repeated-input median 424/P95 912/max 1264ms、LongTask 415ms、n_valid 20/20。load-more n_valid=19/20（n_valid≥20 也未满足）；所有交互均 NOT_MET、不是 NOT_MEASURED；headless SwiftShader 下 processing/presentation 仍高，不把目标写成通过。baseline（mock 2000 同一 harness）0/5 NOT_MET，仅作 extra 参考。
**Runs scroll mobile（RUNS-SCROLL-MOBILE）未达标**：NOT_MET (mobile regressions) —— 390×844 mobile n=5：blank frames/maxConsec 全 0，但 1000 LT total 487→1084ms (+122.6%)、whole-trace script 229.65→642.73 (+180.0%)、gap P95 42.9→109.2 (+154.5%)、load 823→1473 (+79%)、heap 8.72→10.03 (+15%) 等真实回归未解决（详见 comparison targets/dispositions）。
**Runs INP（RUNS-INP）Round6 未复测**：NOT_REMEASURED_R6；R6 未产出独立 Runs search INP n≥20 文件；R5 quiet 64/176/240ms 等仅作 Round5 历史参考，不作为 R6 已验证结论。
**Runs append pipeline scale 覆盖缺口**：PASS_WITH_COVERAGE_GAP —— 已测 7 combos（1000/5000/10000/25000 × 50/100；25k@50 仅 browser unit-only，未完整跑），25k@100 已测；summary 7/7 scenarios、84/84 checks；723 批 / 56,450 rows；existing scanned/copied/rebuilt/prefix/fallback 全 0（见 evidence JSON）。25k@50 覆盖率缺口保留，不写成 8/8 全测。
**Round5 12 条 regressions disposition（PERF-FAIR-07）**：已全部有最终 disposition（{"环境噪声（重复证据）":2,"已解决":2,"已解决（总 trace script self）；残余 scroll-phase +19.8% 记风险":1,"数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余 +23.1% 未解决）":1,"真实回归（未解决；较 R5 after 进一步加重）":1,"数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余 +5.9% 未解决）":1,"环境噪声（需重复证据）":1,"已解决（回归未复现；绝对值仍高）":1,"数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余/扩大 +40% 未解决）":1,"数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余/扩大 +44% 未解决）":1}）。未解决/残余项：5 条含未解决/不等价/风险；其中 probe 残余未解决 4 条（真实 wheel E2E blank=0，但旧 JS rAF probe blank 残余或扩大）；RUNS-SCROLL-MOBILE 真实回归未解决；逐项绝对值/Δ 见 §9 表与 frontend-perf-round6-comparison.json，不隐藏回退。
**Runs scroll 1000 desktop**：RUNS-SCROLL-1000-REGRESSIONS=PASS_WITH_RESIDUAL；LongTask total/script self/frame gap 有改善，但 probe 残余/滚动 phase 残余仍记风险（见 targets/disposition）。
**Audit/测试遗留**：audit warnings 76（805/805 records、0 failures；历史 warning 保留未删除）；Web check 203 warnings（0 errors）；Rust attempt1 2 timing flakes（405/2/1）+ isolated dataapi deadline retry 1.707s>1.6s 在残余负载下失败；attempt2 final 407/0/1 与 sec01 4 pass 合计 411/0/1；均为实测原样。
**Rust 源码未变**：Round6 无 Rust 后端改动；attempt2 测试的 Rust 源码与 Round5/04e9ced 相同（git diff crates/data2x-server/src 06d2cee..04e9ced 为空）。
**Jobs INP owner evidence 未纳入 strict manifest.evidence 的根因**：04e9ced 已冻结的 `evidence-common` jobs_inp adapter 把 `interactions[].verdict != PASS` 计入派生 `failed`，导致 `round6_validate_evidence` 对合法测量（producer exit0 / status=measured / targets.JOBS-B-INP=NOT_MET / 5 个 interaction 均 NOT_MET、无 NOT_MEASURED）报 `summary-failed: producer status=passed 但明细重算 failed=5`。**不修改 frozen scripts、不伪造证据**：`frontend-jobs-inp-round6-after.json` 与 baseline 作为 owner evidence / extra_artifacts + evidence_paths，§7 原始数字完整保留且明确 NOT_MET；其余 17 项 strict evidence 正常 validation。修复建议（下一轮）：jobs_inp adapter 的 `failed` 只计 producer/run errors（或 NOT_MEASURED），target NOT_MET 作为独立 target/verdict 字段；producer status=passed 与 target NOT_MET 不矛盾。

Open items（manifest.open_items）：
- GitHub Actions 未运行/未进 main（external_blocked）
- Jobs B INP targets.JOBS-B-INP=NOT_MET（0/5 PASS；load-more n_valid=19/20）；需继续降低 processing/presentation 与 LongTask
- Runs scroll mobile 真实回归未解决（LT total +122.6% / script +180% / gap P95 +154.5%）；旧 probe 残余未解决
- RUNS-SCROLL-1000-REGRESSIONS=PASS_WITH_RESIDUAL（probe/滚动 phase 残余记风险）
- RUNS-INP=NOT_REMEASURED_R6；pipeline 25k@50 仅 browser unit-only（PIPELINE-SCALE=PASS_WITH_COVERAGE_GAP 7 combos）
- 真实环境未验证（GPU/RUM/生产 DB/屏幕阅读器/IME/触屏/Safari/Firefox）
- Rust attempt1 2 timing flakes + isolated dataapi deadline retry 失败（保留）；Web 203 lint warnings；audit warnings 76（保留）

Manifest build_warnings：
- source_files 不存在: docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND6_FINAL_REPORT.md
- 报告尚不存在: docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND6_FINAL_REPORT.md；manifest.report=null（先 build manifest draft → build report → 重建 manifest → checker）
- report_commit 未回填：最终 round6 strict checker 要求 report_commit 为包含报告的真实 commit（先提交 delivery commit C=report commit，再用 --report-commit=C 重建 report/manifest → 后续 commit D 提交并运行 checker）

headless Edge + --disable-gpu（SwiftShader/ANGLE 软件渲染，real_gpu=false）；实验室单机 n=5/10/20，非真实 GPU、非真实用户 RUM/生产 P75/P95；mobile 为 390×844 视口 + 鼠标/键盘，不是物理触屏/真机。
Jobs B INP 为确定性 2000 mock-flow（所有 /api/jobs/groups 与 shell APIs page.route mock，50/页 cursor）；after 页面由 QA 18877 最终 build 提供，但业务/shell API 全 mock；非真实 QA/Doris/生产数据；baseline 用静态 stub r6-baseline-dist；baseline/after 同 harness 同数据。
Runs/Jobs perf A 使用 oversized single-response non-contract 夹具（仅同工作量 UI/scroll 对比，不代表真实 cursor 分页加载性能）；B real QA 数据量小、可能随 QA 状态变化；B mock 为确定性数据，非真实 Doris/HANA；C 分段为诊断性、非 A/B 直接对比；P95 nearest-rank，n=5 时 P95=max。
Runs pipeline after 为 mock cursor（/api/runs/all page.route mock；/api/runs→[]；shell APIs mock）；只用于 append 复杂度/正确性诊断，不代表真实后端延迟；baseline 旧 dist 无 R6 session/append 诊断字段（null 不当 0）。
Round6 evidence 采集时工作树中有两份 Round5 revision docs/audit 文件在途（仅 docs/audit；源码 clean/stable）；`collectSourceState` 的 git diff hash 包含它们，因此所有 after/E2E evidence 统一绑定 collection-time source_fingerprint=a9a303…（git_diff_binary=838f0a…，9245B；untracked=e3b0…；git_head=04e9ced）。Round5 revision 随后仅 docs/audit commits，不改变源码；Round6 manifest/runlog.source 显式记录该 collection-time 绑定及说明（不是 source code dirty）。
Round6 代码冻结后未再改 scripts；本轮只新增 docs/audit 与 data/_testtmp ignored 脚本。

## 14. 未执行/未验证事项（不得写成通过）与 CI 状态

- 未验证：真实生产 HANA/Doris/生产数据库（QA 18877 仅 SQLite 只读/测试；Doris 可能不可达；非生产）
- 未验证：真实硬件 GPU / 真实设备/物理触屏（headless Edge + SwiftShader；mobile 为 390×844 视口 + 鼠标/键盘）
- 未验证：真实用户 RUM / 生产 P75/P95（全部实验室 n=5/10/20；P95 nearest-rank）
- 未验证：真实屏幕阅读器/中文 IME/物理触屏/Safari/Firefox（仅 Chromium/Edge headless）
- 未验证：GitHub Actions 实际运行（workflow 未进 main；external_blocked）
- 未验证：Runs append pipeline 25k@50 完整 run（仅 browser unit-only；25k@100 已测）
- 未验证：Round6 独立 Runs search INP n≥20（RUNS-INP=NOT_REMEASURED_R6；R5 仅历史参考）
- 未验证：Rust isolated dataapi deadline retry 在残余负载下通过（1.707s>1.6s 失败；Round5 light-load 曾通过；attempt2 full lib 407/0/1 通过）


CI 状态（自动）：status=`external_blocked`，workflow_in_main=`false`，actions_run=`null`，actions_url=`—`；pending 文件=`—`（exists=null）；**pending 文件存在 ≠ 已进 main / 已运行**。
CI note：Round6 未运行 GitHub Actions（external_blocked）；本轮不得把未运行写成通过。

未验证真实环境/外部限制：生产数据库（HANA/Doris 生产）、真实 GPU、真实用户 RUM/P75、屏幕阅读器、IME、物理触屏、Safari/Firefox、GitHub Actions 实际运行等均未验证，不能描述为通过；mock/QA/headless 证据不得描述成生产/真实 GPU/RUM。

## 15. 下一轮建议

Jobs B INP：继续降低 search/load-more/status/reset/rapid 的 processing/presentation 与 LongTask（当前 0/5 PASS；load-more n_valid 19<20）；在安静窗口重跑 n=20 per interaction，保留所有 samples/traces；达标前维持 JOBS-B-INP=NOT_MET。
Runs scroll mobile 真实回归（LT total +122.6% / script self +180% / gap P95 +154.5% / load +79%）：定位 R6 append/虚拟化在 390×844 的额外成本，包含桌面/移动同法复测；旧 JS rAF probe 残余与真实 wheel E2E 分开报告，不混口径。
补跑 Runs append pipeline 25k@50 覆盖率缺口（当前仅 browser unit-only + 25k@100）；补 Round6 Runs INP n≥20（当前 NOT_REMEASURED_R6）；如条件允许在真实 GPU/物理移动设备/真实用户 RUM 下复核。
Rust isolated dataapi deadline retry 在残余负载下 1.707s>1.6s：需安静窗口重跑确认并保留 attempt1 timing flakes；audit 76 warnings 与 Web 203 lint warnings 逐项清理/记录；保持 Round5 4 条历史 warnings 不改写。
Round6 audit records/selection/capture/selftest 已建立；下一轮可在真实 CI（GitHub Actions）运行同一 strict checker 并将 Round6 comparison/report 自动化纳入。

## 附录 A：源码/脚本/报告行数与字节（自动，total_lines 口径）

| 文件 | total_lines | non_empty_lines（参考） | bytes | sha256 |
|---|---|---|---|---|
| `scripts/__tests__/round6-audit-records-selftest.mjs` | 109 | 104 | 9017 | `08cf040323e914a51f645b8414a7ce73221bef92c195d6a565d4be3dd6ccbb76` |
| `scripts/__tests__/round6-mock-composition-selftest.mjs` | 60 | 57 | 5525 | `d1c51759799a479a95b575e59aa7291696fb62208a68bc9405ac4393fac798ec` |
| `scripts/__tests__/round6-report-claims-selftest.mjs` | 109 | 101 | 9935 | `c3f61bb74ff673a8fcf842a1b6d4e8bfa428ebd8dfd72862d71ae0371282c9eb` |
| `scripts/__tests__/round6-revision-context-selftest.mjs` | 71 | 68 | 6817 | `808fce42e1b1c638870631fe53ff3c2dc881fc3d093915f380536390656281c0` |
| `scripts/build_frontend_evidence_manifest.mjs` | 663 | 625 | 33313 | `200018956ed3333960aec30912a6128a1f7c03f6737bfde9f2a8975025187577` |
| `scripts/build_round6_report.mjs` | 597 | 559 | 42590 | `f3a8d05026c0722cd429e61344ef466b72c6a20d4d511581911d883233abd797` |
| `scripts/frontend_audit.mjs` | 1212 | 1186 | 65508 | `96f3f686b5d6de5714c57737dc5d6eb1b039d0a870338ed376aec65ad3e7f2c7` |
| `scripts/frontend_audit_selftest.mjs` | 1139 | 1091 | 82128 | `bc10561a8973aa890cacd1a10ec0a8536e7218e642f5a7a042da6df7548d71aa` |
| `scripts/frontend_capture.mjs` | 757 | 736 | 34189 | `cfb09d1004054c6919fd288287ed74c45a43bbd1eeca7748606899b40ee7d201` |
| `scripts/frontend_capture_selftest.mjs` | 524 | 491 | 28586 | `03ae7e2055faaaee86209eaddbae22d7ae6a5ee2127d2bf3f03603bfc6416ec2` |
| `scripts/frontend_evidence_consistency.mjs` | 1025 | 981 | 68549 | `9e05e6b6ec1a55b57ea3d28abb69a2080d5d698872eab6124b9806065f100073` |
| `scripts/frontend_jobs_inp_round6.mjs` | 774 | 764 | 56886 | `a91d1bcf41c966b39f57698f487db789573f62bd4763a5d99151ee2edb72828a` |
| `scripts/frontend_perf_round6_compare.mjs` | 347 | 335 | 42971 | `131c87df0fa4efe007013bdd45955f53fdb3c825536b8bcdb67f852d63ca9dfc` |
| `scripts/frontend_perf_round6_jobs.mjs` | 681 | 656 | 44665 | `3e82ffdefd3228e974a9a21303f2201a012834a2f1da3e5afe1c06fdf787a41a` |
| `scripts/frontend_perf_round6_runs.mjs` | 712 | 698 | 59135 | `74c485144b2cab83b0fb749903411be5b52f05c81aa05840ab5f9805aa7ec4dc` |
| `scripts/frontend_runs_pipeline_round6.mjs` | 353 | 349 | 26636 | `27c184660910f7801ca7be52892b0c40d42b127343599a45c824f2bde2a32d8d` |
| `scripts/lib/audit-records.mjs` | 225 | 214 | 10105 | `aea0826445b13477898e7377bdf32149eeb19540054a4f8f71c9dace56e775ea` |
| `scripts/lib/evidence-common.mjs` | 1245 | 1191 | 78375 | `73bc422173b3d64ba66cea41edee521b6b55f50501b36d04368fadcfa5c40c52` |
| `scripts/lib/perf-round6-lib.mjs` | 828 | 802 | 50902 | `332aa098451459c06b1291f1544c180d84d2fd0ed4306ebd69cb969e32552515` |
| `scripts/round5_check_impl.mjs` | 1044 | 1005 | 88994 | `f07c8086f914ba60602f8ed60be6548ae327f38c640a8dec5a8ac560bf59b996` |
| `scripts/round5_manifest_impl.mjs` | 836 | 811 | 51909 | `9ae71b8ad1a03eca3f74ac18a8e40ee62c6f639e99c9060e9734c7e942f149a8` |
| `scripts/round6_check_impl.mjs` | 1035 | 996 | 87935 | `4a99a8adbc603d01f701f82ac0c77b4af6e3cbefe60f6cf315663cf7988218d4` |
| `scripts/round6_lib.mjs` | 219 | 205 | 13657 | `c91993931fb52cf044431f48fc22abf8dd6037715066601eeaeda004e76dc66a` |
| `scripts/round6_manifest_impl.mjs` | 835 | 810 | 52128 | `a1b8f91cd5876075bdeabf702bd1f46ba5d04ee3349c1033ae4eae9edc597676` |
| `scripts/round6_mock_signals.mjs` | 294 | 286 | 18804 | `94ef6fb642bcc4b82014519357896e30873a9235ade923deec1fe55fab6a020a` |
| `scripts/round6_report_claims.mjs` | 244 | 232 | 17048 | `b7be355a1237d17d82bcd836bf1d6a098ca1bf64ff0ae86962798d0d95d9cbe1` |
| `scripts/round6_revision_context.mjs` | 84 | 80 | 6629 | `23eb12a49e5fded56fa56b8183d490c89264e53ad62002b9c141881c4386686b` |
| `scripts/round6_run_evidence.mjs` | 648 | 633 | 36107 | `030f42aae93394f088307a2ba9c929b663406ebff61dc63b1f96ef0915db2804` |
| `scripts/round6_validate_evidence.mjs` | 136 | 126 | 10927 | `5a6ccff0de705ee37a29e6afccd8a2553d5240b2b558a786b94c584d90e7fd43` |
| `web/src/components/jobs/JobsSearchBox.vue` | 146 | 142 | 3704 | `a1bac2b831416e083a3bc1172d1db9fb4c7105dcca30231b6f1de1e4c56d9d39` |
| `web/src/components/jobs/JobsVirtualList.vue` | 769 | 729 | 26720 | `011631c8664fd31bee69e12fae04bd5089c78a47c8e7f0d3fb53dfab3fbc9078` |
| `web/src/components/jobs/JobsVirtualRow.vue` | 226 | 221 | 6563 | `6a9deeca6274238b8d738fac5522f14fcdcef4fe422d02db7a0f5b5794a34e61` |
| `web/src/components/jobs/__tests__/JobsSearchBox.test.ts` | 52 | 46 | 2471 | `97f1cf583119522a58d625a3247ec44917361dc77c2840e5aa77c8ccb957d337` |
| `web/src/components/jobs/jobsRowContext.ts` | 30 | 29 | 1175 | `39066dbfa02b2dbe31908bc83c4cfc11902d70c39486ec742e190bb5d32a572e` |
| `web/src/components/runs/RunsHistoryVirtualList.vue` | 855 | 821 | 32344 | `87b07b8861a89facf9eeca5995faea6d6ea6842752275beae0cd30e5e7601404` |
| `web/src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts` | 244 | 234 | 11348 | `af1fa11dd42a30a638ffd33d027a46ba0b6908e77bdcfe3a5074cf746fac7a48` |
| `web/src/lib/__tests__/runsPipeline.test.ts` | 491 | 479 | 26004 | `d7064408d33dd74dce0d081d10a7f6da5efb4bf567dd350df9f09406f3b48e9e` |
| `web/src/lib/__tests__/virtualListR6.test.ts` | 126 | 119 | 6437 | `419f45123b79662203f93de2cee76d2ea69260a20d2a01b278557fe22583b455` |
| `web/src/lib/runsPipeline.ts` | 712 | 683 | 27091 | `4363e72e5bd86ec8a53575f82e31d995ec8cfce3ec7f7cfd3526aae613337c50` |
| `web/src/lib/virtualList.ts` | 711 | 673 | 26268 | `0846a201b2f2714f79bd1ec6cea44878c7f754ba1a11d4c1ed8ac95017e0f7e7` |
| `web/src/views/Jobs.vue` | 1887 | 1833 | 57371 | `76768d27b3c83abfa31f147c9d2242caea79d1ff46b34cba7dbcbc327c59f9bd` |
| `web/src/views/Runs.vue` | 1550 | 1479 | 80419 | `83386f51ec1f031a6f1b1d167312beeb6803820b8db798967f5a2b67f677079d` |
| `web/src/views/__tests__/useRunsHistory.test.ts` | 1054 | 993 | 43984 | `becff72b0f95563ba01a54887a82de4dbcc5449984464f71d84dd114e6d60aa3` |
| `web/src/views/useRunsHistory.ts` | 872 | 814 | 33312 | `5e94b488cf817de9ee92e0f7c7c1190b9bb15f510387724e86ecc62acfe2293c` |
| `docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND6_FINAL_REPORT.md`（本报告自身） | 见 manifest.source_line_counts | — | — | 由 checker 校验 live 值（不进入正文表，避免自指） |

## 附录 B：截图（自动遍历目录）

截图合计 **99** 个文件（其中图片 99 个），目录：

- `docs/audit/frontend-review-screenshots-round6-final`：6 个（图片 6；1904987 bytes；tree_sha256 `c85492585b38d4800ce0775f3ac92ef7390b97c4e1bd8da9f69843383757e22c`）
- `docs/audit/frontend-screenshots-round6-final`：93 个（图片 93；36465393 bytes；tree_sha256 `16b167ca704d8909faf69fe8f77277d24761240e7e9a480db72a2bdb3df12d4e`）

## 附录 C：环境与 CI（自动）

- node: `v26.12.1`；npm: `11.21.0`；playwright: `1.60.0-alpha-1774999321000`
- browsers: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`、`Microsoft Edge (Playwright Chromium, headless)`、`Microsoft Edge (Playwright Chromium, headless) 159.0.4402.55`、`chromium 159.0.4402.55`；edge: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`
- os: `{"platform":"win32","type":"Windows_NT","release":"10.0.26100","version":"Windows Server 2025 Datacenter","arch":"x64","cpus":16,"total_memory_mb":49152}`；timezone: `Asia/Shanghai`；locale: `zh-CN`
- per-evidence environment_id：audit_regression=`env-c040104a7915`(evidence)、audit_selftest=`env-c040104a7915`(evidence)、behavior_regression=`env-c040104a7915`(evidence)、capture=`env-c040104a7915`(evidence)、draft_concurrency=`env-f73bff572aae`(evidence)、draft_recovery=`env-f73bff572aae`(evidence)、job_safety=`env-f73bff572aae`(evidence)、jobs_cursor=`env-c040104a7915`(evidence)、jobs_virtual=`env-38ebfb8dfb7f`(evidence)、pagination_regression=`env-c040104a7915`(evidence)、perf_jobs_after=`env-046ff2ce34e4`(evidence)、perf_runs_after=`env-dedb21e1648f`(evidence)、review=`env-f73bff572aae`(evidence)、runs_pipeline_after=`env-41f76c785a0a`(evidence)、runs_virtual_after=`env-41f76c785a0a`(evidence)、visual_metrics=`env-f73bff572aae`(evidence)、visual_metrics_selftest=`env-d7db101b4a1a`(evidence)

## 附录 D：manifest 验证/一致性与复核命令

- producer/validator 分离：evidence JSON 顶层为 producer 实际运行字段；validator 运行单独记录于 runlog.validator_runs 与 manifest.evidence[].validator*；manifest 记录 head_at_generation/report_commit 的 ancestry 关系。
- strict checker：`node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round6-final.json --json=docs/audit/frontend-evidence-consistency-round6-final.json`（push 后追加 `--require-remote` 复核远端可达性）。
- 复核顺序：producer runner → validator runner → evidence commit B → manifest draft → report → manifest final → report commit C → 回填 report_commit 重建 report/manifest → 交付 commit D → consistency。

> 本报告自动数值区块未手工统计；均可由 `scripts/frontend_evidence_consistency.mjs` 对照 manifest/evidence/runlog/源码重算。叙述/结构化数据来自 spec.report_sections / spec.round6_report（lead 提供，报告生成器不编造未提供的实测值）。

