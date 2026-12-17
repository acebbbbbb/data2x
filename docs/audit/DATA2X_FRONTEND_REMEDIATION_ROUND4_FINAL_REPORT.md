# DATA2X 前端第四轮整改最终报告（Round 4）

> 本报告由 `scripts/build_round4_report.mjs` 根据 round4 strict manifest、各 evidence JSON 与 runlog 自动生成；
> 数字区块（SHA、行数/字节、测试计数、warning/blocked、截图数、性能前后值、Mock/real、Doris 状态、环境、CI）不得人工改写，
> 修改报告后必须重新运行生成器并重新生成 manifest（report sha256 绑定）。叙述性章节来自 spec.report_sections。

- manifest：`docs/audit/frontend-remediation-round4-final.json`（schema `data2x.frontend-evidence-manifest/v2`，mode `round4-strict`）
- 报告生成输入：code_head `9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0`，evidence_head `117e8bbf0142d58c80d75c10e2c84d5803c66017`，branch `main`
- runlog：`docs/audit/frontend-evidence-runlog-round4.json`（sha256 `23a5cf5cffaf12d0baf8b9656df70231ce47072bf32840368b72cb20ab2d36f1`；执行窗口 2026-12-17 04:47:44Z → 2026-12-17 04:48:09Z）

## 1. 本轮代码提交和证据提交 SHA（自动）

| 项 | 值 |
|---|---|
| code_head（被测源码 commit） | `9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0` |
| evidence_head（证据 commit） | `117e8bbf0142d58c80d75c10e2c84d5803c66017` |
| branch | `main` |
| source_fingerprint_sha256 | `9576965d9b82c4ba48d7f89cbff1e87dd15533742af709d514751d7fd3dc989f` |
| worktree_clean / source_stable | true / true |
| git_diff_binary_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| untracked_manifest_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| manifest 生成时 HEAD（head_at_generation） | `6442d8817dd597699dc13d517743fe5c20d06357` |
| baseline_head（前后规模对比基线） | `973f62af65d48f2de958cab7008fb17bbdf7ffd2` |
| report sha256 | 见 manifest.report（提交后由 checker 校验，报告不自引用自身 hash） |

源码绑定说明：worktree_clean/source_fingerprint 来自 runlog 在**证据执行时**（`code_head`）采集的 clean state；`docs/audit/` 整体从源码指纹排除（避免报告/证据自指）。证据 commit 之后的变更只允许出现在 `docs/audit/`（证据/报告/交付输出），否则 checker 判 stale。

## 2. 实际完成项（自动状态 + 叙述）

自动汇总：evidence 15 项 —— **passed 15 / failed 0 / blocked 0 / skipped 0**；测试断言合计 470/470（failed 断言 0）；warning 对象合计 1；failure 对象合计 0。

- Jobs：服务端 cursor 分页前端接入（父子分组、筛选/搜索/排序、URL 状态、加载更多）已完成，见 jobs_cursor、pagination_regression 证据。
- Runs：历史列表虚拟滚动/动态高度/展开持久/搜索筛选/键盘焦点/失败重试已完成，见 runs_virtual_after 与 runs_virtual_checks。
- JobForm：职责拆分为 useJobDependencies / useJobValidation / useJobSave / useJobLeaveGuard 等 composable，保留行为测试，见 job_safety、draft_recovery、draft_concurrency、behavior_regression。
- Doris：真实 Doris 三源 cursor 验证（隔离 QA database）完成 20/20，见 doris。
- 回归：behavior、jobs_cursor、pagination、job_safety、draft_recovery、draft_concurrency、visual_metrics、review、capture、selftests 均已重跑并绑定本轮 code_head；perf 前后对比见 §8。
- Rust：最终全量 lib 407 passed / 0 failed / 1 ignored + sec01 4 passed；fmt exit 0；clippy exit 0（见 docs/audit/rust-round4-final-result.json）。
- legacy audit harness：730/735，5 个失败为 /jobs 的 .stat.err 半透明胶囊被 legacy 启发式误判“内容卡非透明”，不是产品失败；本题不作为 strict evidence，留档于 docs/audit/frontend-audit-round4-final.json。

## 3. 未完成项及原因（blocked/skipped/open_items 自动 + 叙述）

Open items（manifest.open_items）：
- GitHub Actions workflow 未进 main / 未运行（用户明确本轮不改 .github/CI）
- legacy audit harness 本轮 730/735、exit 1：唯一失败是 /jobs 页 .stat.err 半透明胶囊徽标被 legacy 审计启发式误判为“内容卡非不透明背景”（5 视口各 1 条）；未修改审计断言/产品以通过；audit 不作为 strict evidence，仅作 extra artifact/已知失败留档。若 QA stats.failed>0 触发该 error 徽标即出现，不是内容卡材质违规。
- 真实硬件 GPU 未验证（headless 软件渲染，gpu_verified=false）
- 真实用户 P75 性能未验证（实验室单次采样，非 RUM）
- 真实屏幕阅读器/中文 IME/物理触屏/Safari/Firefox 未验证
- 真实生产 HANA/Doris 未验证（Doris 仅隔离 QA database；生产表未写入）

- 未完成/未达标项：
  - legacy audit harness 5 个误报（.stat.err 半透明胶囊 vs 内容卡启发式）；未改断言/产品，audit 不作为 strict evidence；如需全绿需在下一轮修正 audit 启发式（排除 inline 半透明 badge）后重跑。
  - Runs：搜索 INP 桌面约 560–720ms（P95 696–1304ms）高于 200/500ms 目标；runs-1000 单样本 Long Task 209ms；runs-1000-loadmore load、runs-real-desktop load 的中位数略高于 baseline；runs-5000 为 non-contract fixture。
  - Jobs：search/status-filter 部分场景 after 中位数高于 baseline，首屏/搜索绝对耗时仍较大（见 §8）。
  - 真实硬件 GPU、真实用户 P75、生产 HANA/Doris、真实屏幕阅读器/IME/物理触屏/Safari/Firefox、GitHub Actions 运行未验证。
- legacy audit clean 重跑留档为 730/735、5 个 .stat.err 误报（warnings 75），仍 exit 1；未纳入 strict evidence / evidence_all_exit_zero，也未修改/弱化审计断言或产品来掩盖。

### 2.1 / 9.1 全部 evidence 执行状态（自动，来自 runlog）

| key | kind | status | exit_code | 结果摘要 | data_source | 开始 → 结束 (UTC) | 耗时 ms |
|---|---|---|---:|---|---|---|---:|
| audit_selftest | audit_selftest | passed | 0 | total 66 / passed 66 / failed 0 / warnings 0 / failures 0 | mock | 2026-12-17 04:47:46Z → 2026-12-17 04:47:48Z | 1987 |
| behavior_regression | behavior | passed | 0 | total 72 / passed 72 / failed 0 / warnings 1 / failures 0 | mixed | 2026-12-17 04:47:48Z → 2026-12-17 04:47:50Z | 1990 |
| capture | capture | passed | 0 | total 18 / passed 18 / failed 0 / warnings 0 / failures 0 | real | 2026-12-17 04:47:50Z → 2026-12-17 04:47:51Z | 1288 |
| doris | doris | passed | 0 | total 20 / passed 20 / failed 0 / warnings 0 | real | 2026-12-17 04:47:51Z → 2026-12-17 04:47:52Z | 936 |
| draft_concurrency | draft_concurrency | passed | 0 | total 14 / passed 14 / failed 0 / warnings 0 | mixed | 2026-12-17 04:47:52Z → 2026-12-17 04:47:53Z | 1018 |
| draft_recovery | draft_recovery | passed | 0 | total 16 / passed 16 / failed 0 / warnings 0 | real | 2026-12-17 04:47:53Z → 2026-12-17 04:47:54Z | 854 |
| job_safety | job_safety | passed | 0 | total 19 / passed 19 / failed 0 / warnings 0 | real | 2026-12-17 04:47:54Z → 2026-12-17 04:47:55Z | 1264 |
| jobform_perf_after | jobform_perf | passed | 0 | total 5 / passed 5 / failed 0 / warnings 0 / failures 0 | mixed | 2026-12-17 04:47:55Z → 2026-12-17 04:47:57Z | 1577 |
| jobs_cursor | jobs_cursor | passed | 0 | total 16 / passed 16 / failed 0 / warnings 0 / failures 0 | mixed | 2026-12-17 04:47:57Z → 2026-12-17 04:47:58Z | 738 |
| jobs_perf_after | jobs_perf | passed | 0 | total 8 / passed 8 / failed 0 / warnings 0 / failures 0 | mixed | 2026-12-17 04:47:58Z → 2026-12-17 04:47:59Z | 1198 |
| pagination_regression | pagination | passed | 0 | total 20 / passed 20 / failed 0 / warnings 0 / failures 0 | mixed | 2026-12-17 04:47:59Z → 2026-12-17 04:48:00Z | 861 |
| review_checks | review | passed | 0 | total 80 / passed 80 / failed 0 / warnings 0 / failures 0 | real | 2026-12-17 04:48:00Z → 2026-12-17 04:48:01Z | 756 |
| runs_virtual_after | runs_virtual | passed | 0 | total 25 / passed 25 / failed 0 / warnings 0 / failures 0 | mixed | 2026-12-17 04:48:01Z → 2026-12-17 04:48:02Z | 1194 |
| visual_metrics | visual_metrics | passed | 0 | total 70 / passed 70 / failed 0 / warnings 0 / failures 0 | real | 2026-12-17 04:48:02Z → 2026-12-17 04:48:03Z | 646 |
| visual_metrics_selftest | visual_metrics_selftest | passed | 0 | total 21 / passed 21 / failed 0 / warnings 0 | mock | 2026-12-17 04:48:03Z → 2026-12-17 04:48:04Z | 1129 |

#### 可复现命令（自动，来自 runlog；敏感参数已脱敏）

- **audit_selftest**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=audit_selftest --file=docs/audit/frontend-audit-selftest-round4-final.json`
- **behavior_regression**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=behavior --file=docs/audit/frontend-behavior-round4-final.json`
- **capture**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=capture --file=docs/audit/frontend-capture-round4-final.json`
- **doris**（passed, exit 0）：`node data/_testtmp/validate-round4-doris.mjs --file=docs/audit/doris-round4-evidence.json`
- **draft_concurrency**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=draft_concurrency --file=docs/audit/frontend-draft-concurrency-round4-final.json`
- **draft_recovery**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=draft_recovery --file=docs/audit/frontend-draft-recovery-round4-final.json`
- **job_safety**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=job_safety --file=docs/audit/frontend-job-safety-round4-final.json`
- **jobform_perf_after**（passed, exit 0）：`node data/_testtmp/validate-round4-after.mjs --kind=jobform_perf --file=docs/audit/frontend-jobform-perf-round4-after.json`
- **jobs_cursor**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=jobs_cursor --file=docs/audit/frontend-jobs-cursor-round4-final.json`
- **jobs_perf_after**（passed, exit 0）：`node data/_testtmp/validate-round4-after.mjs --kind=jobs_perf --file=docs/audit/frontend-jobs-perf-round4-after.json`
- **pagination_regression**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=pagination --file=docs/audit/frontend-pagination-round4-final.json`
- **review_checks**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=review --file=docs/audit/frontend-review-round4-final.json`
- **runs_virtual_after**（passed, exit 0）：`node data/_testtmp/validate-round4-after.mjs --kind=runs_virtual --file=docs/audit/frontend-runs-virtual-round4-after.json`
- **visual_metrics**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=visual_metrics --file=docs/audit/frontend-visual-metrics-round4-final.json`
- **visual_metrics_selftest**（passed, exit 0）：`node data/_testtmp/validate-round4-e2e.mjs --kind=visual_metrics_selftest --file=docs/audit/frontend-visual-metrics-selftest-round4-final.json`

## 4. Jobs 分页设计和测试结果

Jobs 页接入服务端 cursor 分页：默认每页大小策略与父子任务分组由后端 `/api/jobs/groups` 返回；前端不再全量拉取 `/api/jobs`（`jobs_list_full_requests` 应为 0；真实 QA 走 cursor 路径）。筛选/搜索/排序/日期等条件变更会使旧 cursor 失效并回到首页；URL query 保存筛选/排序/搜索/页码状态；任务变更（创建/编辑/启停/删除/运行）后按既有语义失效缓存并重新加载当前视图。性能场景（2000/5000 条）见 §8 前后对比；mock 数据集仅用于对比前端渲染/请求路径，不代表真实生产数据。结果以 `jobs_cursor`、`pagination_regression` 与 perf 证据自动表为准。

相关证据（自动）：

| key | status | exit_code | total/passed/failed | warnings |
|---|---|---:|---|---:|
| jobs_cursor | passed | 0 | 16/16/0 | 0 |
| jobs_perf_after | passed | 0 | 8/8/0 | 0 |
| pagination_regression | passed | 0 | 20/20/0 | 0 |

相关文件规模（自动，total_lines 含空行）：
- `web/src/lib/jobsCursor.ts`: baseline 103 → 当前 103 行（4565 bytes）
- `web/src/lib/jobsList.ts`: baseline 273 → 当前 309 行（12574 bytes）
- `web/src/views/Jobs.vue`: baseline 1772 → 当前 1900 行（58660 bytes）
- `web/src/views/useJobsListModel.ts`: baseline 228 → 当前 519 行（19593 bytes）

## 5. Runs 虚拟列表设计和性能结果

Runs 历史列表使用虚拟滚动：仅渲染可视窗口 + 少量 overscan 行，动态行高/展开详情/滚动锚定保持；搜索/类型筛选/状态筛选与 cursor 加载更多在 mock 数据与真实 QA 历史数据（runs-real-desktop）上验证；键盘/焦点/ARIA 与移动端无横向溢出由 `--assert` checks 覆盖。前后性能绝对值（median/P95/max、INP、long task、LoAF、DOM、Heap、API）见 §8 自动表；不把 mock 数据集/实验室单次采样称为生产用户 P75 或真实 GPU 结果。

相关证据（自动）：

| key | status | exit_code | 摘要 |
|---|---|---:|---|
| jobform_perf_after | passed | 0 | total 5 / passed 5 / failed 0 / warnings 0 |
| jobs_perf_after | passed | 0 | total 8 / passed 8 / failed 0 / warnings 0 |
| runs_virtual_after | passed | 0 | total 25 / passed 25 / failed 0 / warnings 0 |

相关文件规模（自动）：
- `scripts/frontend_runs_virtual_round4.mjs`: 当前 1324 行（81371 bytes）
- `web/src/views/Runs.vue`: baseline 1380 → 当前 1533 行（79163 bytes）
- `web/src/views/useRunsHistory.ts`: baseline 672 → 当前 738 行（27148 bytes）

## 6. JobForm 拆分前后职责与文件规模（自动行数/字节 + 叙述）

JobForm.vue 由单一大组件拆分为职责更清晰的 composable（useJobDependencies / useJobValidation / useJobSave / useJobLeaveGuard）与子组件；原有保存/依赖加载/离开保护/草稿恢复/并发租约行为由 behavior/job-safety/draft-recovery/draft-concurrency 及单测回归；文件行数/字节与 baseline 973f62a 的前后对比见 §6 自动表（total_lines 口径，含空行）。拆分后的剩余职责与后续可继续抽取项见已知风险/下一轮建议。

行数口径：`total_lines = LF(0x0A) 字节数（CRLF 计 1 行；非空且末尾无换行时补计最后一行，等价于 wc -l 常用语义），包含空行；non_empty_lines 仅作附加说明，报告必须引用 total_lines。`。以下为自动生成（报告引用必须使用 total_lines）。

| 文件 | baseline total_lines | 当前 total_lines | Δ行数 | non_empty_lines（仅参考） | bytes |
|---|---:|---:|---:|---:|---:|
| `scripts/build_frontend_evidence_manifest.mjs` | 639 | 648 | +9 | 610 | 32374 |
| `scripts/build_round4_report.mjs` | — | 586 | — | 551 | 34982 |
| `scripts/doris_round4_integration.py` | — | 2321 | — | 2110 | 106713 |
| `scripts/frontend_evidence_consistency.mjs` | 973 | 1004 | +31 | 960 | 67570 |
| `scripts/frontend_jobform_perf_round4.mjs` | — | 882 | — | 859 | 48175 |
| `scripts/frontend_jobs_cursor_round4.mjs` | — | 1157 | — | 1119 | 63270 |
| `scripts/frontend_jobs_perf_round4.mjs` | — | 862 | — | 834 | 48689 |
| `scripts/frontend_perf_round4_lib.mjs` | — | 402 | — | 397 | 18176 |
| `scripts/frontend_runs_virtual_round4.mjs` | — | 1324 | — | 1283 | 81371 |
| `scripts/lib/evidence-common.mjs` | 924 | 1056 | +132 | 1005 | 63010 |
| `scripts/round4_check_impl.mjs` | — | 878 | — | 842 | 70643 |
| `scripts/round4_lib.mjs` | — | 261 | — | 242 | 12126 |
| `scripts/round4_manifest_impl.mjs` | — | 622 | — | 598 | 36510 |
| `scripts/round4_run_evidence.mjs` | — | 552 | — | 528 | 25793 |
| `web/src/components/jobs/JobForm.vue` | 3149 | 1533 | -1616 | 1457 | 65266 |
| `web/src/lib/jobsCursor.ts` | 103 | 103 | 0 | 96 | 4565 |
| `web/src/lib/jobsList.ts` | 273 | 309 | +36 | 278 | 12574 |
| `web/src/views/Jobs.vue` | 1772 | 1900 | +128 | 1848 | 58660 |
| `web/src/views/Runs.vue` | 1380 | 1533 | +153 | 1462 | 79163 |
| `web/src/views/useJobsListModel.ts` | 228 | 519 | +291 | 475 | 19593 |
| `web/src/views/useRunsHistory.ts` | 672 | 738 | +66 | 683 | 27148 |

baseline commit：`973f62af65d48f2de958cab7008fb17bbdf7ffd2`（自动从 git blob 计算；checker 会重算核对）。

## 7. Doris 真实验证结果 / BLOCKED 说明（自动 + 叙述）

| key | status | exit_code | data_source | 说明 |
|---|---|---:|---|---|
| doris | passed | 0 | real | 自动摘要：total 20 / passed 20 / failed 0 |

真实 Doris 验证使用隔离 QA database `qa_r4_*`（唯一 prefix），针对 table/chain/view 三源 cursor 分页、排序 tie-break、过滤、日期边界、cursor 参数负例、Doris 不可达 503 等 cases 执行；结果与原因/后续动作以 `doris` 证据状态自动表为准。真实 Doris 生产（SAPDATA 等）未被写入；生产 HANA/Doris 集成仍归入未验证真实环境。若证据为 blocked，则本报告不将其视为通过，并按 next_action 说明后续。

最终 clean 证据：20/20 passed，exit 0，code_head=9465bf6，worktree_clean=true，source_stable=true，source_fingerprint=9576965d…；隔离 QA database qa_r4_20261217_115844；真实 Doris 三源 table/chain/view cursor 一致性 9000 条/45 页逐条一致；无 keyword view=2000 全部 QA；生产表未写入。

## 8. 前后性能对比（自动渲染 comparison JSON）

性能对比为 headless Edge 实验室数据（每场景 n=5 + warmup 1；共享机器可能有噪声），全部基线/after 绝对值见 §8 自动表（Runs 5 场景、Jobs 8 场景、JobForm 5 场景；baseline/after 的构建标识、data_source、trace 与限制来自 comparison JSON）。**不能只看总体通过：**
- Runs：多数场景改善（load/search/scroll/status-filter 等，如 runs-5000 load 8299→2719ms、scroll 8288→2989ms），但仍有未达标项：搜索交互 INP 桌面约 560–720ms（P95 696–1304ms，高于 INP 良好目标 200/较差 500ms）、runs-1000 单样本 Long Task 209ms、runs-1000-loadmore load 2144→2408ms（+12.3%）、runs-real-desktop load 2208→2467ms（+11.7%）；runs-5000 为 non-contract fixture（5000 条单页 mock 压力场景，不代表真实 cursor 每批 100 的返回量），不得当作生产结论。
- Jobs：first-screen-5000 改善（6112→3172ms，-48.1%）、jobs-search-2000 load 5482→2962ms、Jobs 首屏/搜索 after 绝对值仍较大（first-screen-2000 4366ms、search-2000 5533ms、status-filter-2000 4287ms）；部分场景 after 中位数变差（jobs-search-2000 primary 2765→5533ms、status-filter-2000 991→4287ms、status-filter-5000 914→3069ms），属于未达标/回退项，如实保留、不隐藏。
- JobForm（clean 重跑后）：5 场景全部改善（new 4847→1516ms -68.7%、edit 6197→2293ms -63.0%、deps-load 3474→1853ms -46.7%、save 3449→1225ms -64.5%、deps-fail-retry 3442→509ms -85.2%；retry 子阶段 1596→459ms），但为 mock 依赖/保存数据 + 真实 QA 临时任务混合，且为单机实验室数据。
- 数据来源：Jobs/Runs/JobForm 大列表多为确定性 mock/混合数据（逐场景 data_source 标注），不代表真实生产数据/真实用户 P75/真实 GPU；详见 §10 与各 evidence JSON 的 limitations。

性能对比原始文件：`docs/audit/frontend-perf-round4-comparison-all.json`（自动渲染；绝对值与变化率同时给出，不以百分比替代绝对值）。

对比环境标志：`{"same_browser":true,"same_rendering":true,"same_dpr":true,"baseline_source_stable":false,"after_source_stable":true,"baseline_served_assets_stable":true,"after_served_assets_stable":true,"same_served_index":false,"baseline_dist":"/assets/index-CwvKSD9e.js","baseline_dist_sha256":"9b587a94c2dd7687f7f305a1654be99c0602f4c11624fe02d9c8e7fe0beed026","after_dist":"/assets/index-CL5yjbTK.js","after_dist_sha256":"00650f7742c3c7d2a6a5a5177db5e4b497bce8c025fa3d94e3972a2f541639bc","after_git_head":"9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0","after_source_state":"clean","baseline_git_head":"973f62af65d48f2de958cab7008fb17bbdf7ffd2","baseline_source_state":"dirty","code_head":"9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0","baseline_note":"baseline 用仓外旧 dist 快照（index-CwvKSD9e.js，Round3 旧 Runs 实现；与 HEAD 973f62a 旧前端一致；原 Round3 dist 已由 QA 供出）；after 用最终 build index-CL5yjbTK.js（code_head 9465bf6）。两次不是同一份 dist，无法 same bundle；变化来自 Runs 虚拟化 + 相关前端改动。","baseline_worktree_note":"baseline 采集期间主工作区已有其它 agent 的未提交改动（source_state=dirty）；baseline 行为由 18880 旧 dist 快照决定，非工作区源码构建；after 为 clean 9465bf6 + 其 build。","comparable":true}`

#### 阶段耗时（baseline → after；median / P95 / max，单位 ms）

| 场景 | 视口 | 数据源 | 阶段 | baseline median | baseline p95 | baseline max | after median | after p95 | after max | median Δ% |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| runs-100 | desktop | mock | load | 3744 | 4340 | 4340 | 1848 | 2936 | 2936 | -50.6% |
| runs-100 | desktop | mock | search | 3661 | 7175 | 7175 | 2157 | 3761 | 3761 | -41.1% |
| runs-1000-loadmore | desktop | mock | load | 2144 | 3368 | 3368 | 2408 | 2927 | 2927 | +12.3% |
| runs-1000-loadmore | desktop | mock | load-more | 2641 | 5923 | 5923 | 2397 | 4913 | 4913 | -9.2% |
| runs-1000-loadmore | desktop | mock | search | 2345 | 3279 | 3279 | 1426 | 2323 | 2323 | -39.2% |
| runs-5000 | desktop | mock | load | 8299 | 16481 | 16481 | 2719 | 4449 | 4449 | -67.2% |
| runs-5000 | desktop | mock | scroll | 8288 | 11035 | 11035 | 2989 | 5377 | 5377 | -63.9% |
| runs-5000 | desktop | mock | status-filter | 2572 | 5087 | 5087 | 954 | 1480 | 1480 | -62.9% |
| runs-5000 | desktop | mock | status-reset | 836 | 1597 | 1597 | 753 | 1076 | 1076 | -9.9% |
| runs-5000 | desktop | mock | search | 2497 | 3593 | 3593 | 2011 | 2141 | 2141 | -19.5% |
| runs-5000 | desktop | mock | kind-filter | 983 | 2173 | 2173 | 703 | 1517 | 1517 | -28.5% |
| runs-mobile-500 | mobile | mock | load | 1716 | 1997 | 1997 | 1562 | 1951 | 1951 | -9% |
| runs-mobile-500 | mobile | mock | load-more | 2207 | 3550 | 3550 | 699 | 1217 | 1217 | -68.3% |
| runs-mobile-500 | mobile | mock | scroll | 1548 | 2016 | 2016 | 1044 | 2296 | 2296 | -32.6% |
| runs-mobile-500 | mobile | mock | search | 1572 | 2181 | 2181 | 1171 | 2043 | 2043 | -25.5% |
| runs-real-desktop | desktop | real | load | 2208 | 2592 | 2592 | 2467 | 3314 | 3314 | +11.7% |
| jobs/jobs-first-screen-2000 | desktop | mocked | load 阶段耗时（primary_phase_ms） | 4424 | 5113 | 5113 | 4366 | 5091 | 5091 | -1.3% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 4424 | 5113 | 5113 | 4366 | 5091 | 5091 | -1.3% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 1067 | 1558 | 1558 | 5643 | 8477 | 8477 | +428.9% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-first-screen-2000 | desktop | mocked | load 阶段 API 等待（primary_api_wait_ms） | 1067 | 1558 | 1558 | 5643 | 8477 | 8477 | +428.9% |
| jobs/jobs-first-screen-2000 | desktop | mocked | load 阶段 API 请求数（primary_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-first-screen-2000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | — | — | — | — | — | — | — |
| jobs/jobs-first-screen-2000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | — | — | — | — | — | — | — |
| jobs/jobs-first-screen-2000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 812 | 1099 | 1099 | 974 | 1339 | 1339 | +20% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 2171 | 2247 | 2247 | 2456 | 3413 | 3413 | +13.1% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 6 | 6 | 6 | 7 | 8 | 8 | +16.7% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 862.8 | 1252.9 | 1252.9 | 1002.5 | 1304.4 | 1304.4 | +16.2% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 1034 | 1034 | 1034 | 4679 | 4679 | 4679 | +352.5% |
| jobs/jobs-first-screen-2000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 11.28 | 11.34 | 11.34 | 8.67 | 8.88 | 8.88 | -23.1% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-first-screen-2000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 2000 | 2000 | 2000 | 50 | 50 | 50 | -97.5% |
| jobs/jobs-load-more-2000 | desktop | mocked | load-more 阶段耗时（primary_phase_ms） | 2076 | 2535 | 2535 | 2165 | 2873 | 2873 | +4.3% |
| jobs/jobs-load-more-2000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 5098 | 5232 | 5232 | 3586 | 4251 | 4251 | -29.7% |
| jobs/jobs-load-more-2000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 708 | 877 | 877 | 3378 | 6552 | 6552 | +377.1% |
| jobs/jobs-load-more-2000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-load-more-2000 | desktop | mocked | load-more 阶段 API 等待（primary_api_wait_ms） | 0 | 0 | 0 | 147 | 349 | 349 | — |
| jobs/jobs-load-more-2000 | desktop | mocked | load-more 阶段 API 请求数（primary_api_count） | 0 | 0 | 0 | 1 | 1 | 1 | — |
| jobs/jobs-load-more-2000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | 968 | 1560 | 1560 | 528 | 1336 | 1336 | -45.5% |
| jobs/jobs-load-more-2000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | 968 | 1560 | 1560 | 528 | 1336 | 1336 | -45.5% |
| jobs/jobs-load-more-2000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1388 | 1758 | 1758 | 615 | 948 | 948 | -55.7% |
| jobs/jobs-load-more-2000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 2413 | 3186 | 3186 | 2567 | 3282 | 3282 | +6.4% |
| jobs/jobs-load-more-2000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 4 | 6 | 6 | 9 | 10 | 10 | +125% |
| jobs/jobs-load-more-2000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1589.9 | 1905.8 | 1905.8 | 635.2 | 956.9 | 956.9 | -60% |
| jobs/jobs-load-more-2000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 1035 | 1035 | 1035 | 9029 | 9029 | 9029 | +772.4% |
| jobs/jobs-load-more-2000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 12.7 | 12.74 | 12.74 | 13.24 | 13.25 | 13.25 | +4.3% |
| jobs/jobs-load-more-2000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-load-more-2000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 2000 | 2000 | 2000 | 50 | 50 | 50 | -97.5% |
| jobs/jobs-search-2000 | desktop | mocked | search 阶段耗时（primary_phase_ms） | 2765 | 3794 | 3794 | 5533 | 6773 | 6773 | +100.1% |
| jobs/jobs-search-2000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 5482 | 5909 | 5909 | 2962 | 3470 | 3470 | -46% |
| jobs/jobs-search-2000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 907 | 1964 | 1964 | 3354 | 4488 | 4488 | +269.8% |
| jobs/jobs-search-2000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-search-2000 | desktop | mocked | search 阶段 API 等待（primary_api_wait_ms） | 0 | 0 | 0 | 32 | 181 | 181 | — |
| jobs/jobs-search-2000 | desktop | mocked | search 阶段 API 请求数（primary_api_count） | 0 | 0 | 0 | 1 | 2 | 2 | — |
| jobs/jobs-search-2000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | 968 | 1376 | 1376 | 352 | 592 | 592 | -63.6% |
| jobs/jobs-search-2000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | 968 | 1376 | 1376 | 352 | 592 | 592 | -63.6% |
| jobs/jobs-search-2000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1530 | 1650 | 1650 | 668 | 805 | 805 | -56.3% |
| jobs/jobs-search-2000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 3356 | 3581 | 3581 | 2102 | 2384 | 2384 | -37.4% |
| jobs/jobs-search-2000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 6 | 8 | 8 | 5 | 7 | 7 | -16.7% |
| jobs/jobs-search-2000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1707.2 | 2050.2 | 2050.2 | 825 | 1140.9 | 1140.9 | -51.7% |
| jobs/jobs-search-2000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 533 | 533 | 533 | 1784 | 1784 | 1784 | +234.7% |
| jobs/jobs-search-2000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 13.93 | 14.89 | 14.89 | 9.68 | 10.63 | 10.63 | -30.5% |
| jobs/jobs-search-2000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-search-2000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 2000 | 2000 | 2000 | 50 | 50 | 50 | -97.5% |
| jobs/jobs-status-filter-2000 | desktop | mocked | status-filter 阶段耗时（primary_phase_ms） | 991 | 1609 | 1609 | 4287 | 5903 | 5903 | +332.6% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 5222 | 6009 | 6009 | 3832 | 5137 | 5137 | -26.6% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 678 | 1060 | 1060 | 4996 | 7662 | 7662 | +636.9% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-status-filter-2000 | desktop | mocked | status-filter 阶段 API 等待（primary_api_wait_ms） | 0 | 0 | 0 | 197 | 228 | 228 | — |
| jobs/jobs-status-filter-2000 | desktop | mocked | status-filter 阶段 API 请求数（primary_api_count） | 0 | 0 | 0 | 1 | 1 | 1 | — |
| jobs/jobs-status-filter-2000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | — | — | — | — | — | — | — |
| jobs/jobs-status-filter-2000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | — | — | — | — | — | — | — |
| jobs/jobs-status-filter-2000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1519 | 1898 | 1898 | 673 | 946 | 946 | -55.7% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 3448 | 3869 | 3869 | 3101 | 3964 | 3964 | -10.1% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 5 | 7 | 7 | 9 | 10 | 10 | +80% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1962.7 | 2124.2 | 2124.2 | 866.2 | 1306.1 | 1306.1 | -55.9% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 816 | 816 | 816 | 3579 | 3579 | 3579 | +338.6% |
| jobs/jobs-status-filter-2000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 12.72 | 12.78 | 12.78 | 10.01 | 10.03 | 10.03 | -21.3% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-status-filter-2000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 2000 | 2000 | 2000 | 50 | 50 | 50 | -97.5% |
| jobs/jobs-first-screen-5000 | desktop | mocked | load 阶段耗时（primary_phase_ms） | 6112 | 7243 | 7243 | 3172 | 4215 | 4215 | -48.1% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 6112 | 7243 | 7243 | 3172 | 4215 | 4215 | -48.1% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 1908 | 2299 | 2299 | 3465 | 6788 | 6788 | +81.6% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-first-screen-5000 | desktop | mocked | load 阶段 API 等待（primary_api_wait_ms） | 1908 | 2299 | 2299 | 3465 | 6788 | 6788 | +81.6% |
| jobs/jobs-first-screen-5000 | desktop | mocked | load 阶段 API 请求数（primary_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-first-screen-5000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | — | — | — | — | — | — | — |
| jobs/jobs-first-screen-5000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | — | — | — | — | — | — | — |
| jobs/jobs-first-screen-5000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1286 | 1419 | 1419 | 598 | 1092 | 1092 | -53.5% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 3454 | 3773 | 3773 | 1583 | 2845 | 2845 | -54.2% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 5 | 6 | 6 | 4 | 7 | 7 | -20% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1967.2 | 2320.2 | 2320.2 | 614.8 | 1375.1 | 1375.1 | -68.7% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 1034 | 1034 | 1034 | 4679 | 4679 | 4679 | +352.5% |
| jobs/jobs-first-screen-5000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 20.3 | 20.38 | 20.38 | 8.61 | 8.69 | 8.69 | -57.6% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-first-screen-5000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 5000 | 5000 | 5000 | 50 | 50 | 50 | -99% |
| jobs/jobs-load-more-5000 | desktop | mocked | load-more 阶段耗时（primary_phase_ms） | 1676 | 2095 | 2095 | 2005 | 2404 | 2404 | +19.6% |
| jobs/jobs-load-more-5000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 5916 | 6740 | 6740 | 3549 | 4440 | 4440 | -40% |
| jobs/jobs-load-more-5000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 1321 | 3467 | 3467 | 3037 | 6050 | 6050 | +129.9% |
| jobs/jobs-load-more-5000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-load-more-5000 | desktop | mocked | load-more 阶段 API 等待（primary_api_wait_ms） | 0 | 0 | 0 | 193 | 212 | 212 | — |
| jobs/jobs-load-more-5000 | desktop | mocked | load-more 阶段 API 请求数（primary_api_count） | 0 | 0 | 0 | 1 | 1 | 1 | — |
| jobs/jobs-load-more-5000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | 880 | 1240 | 1240 | 1072 | 1544 | 1544 | +21.8% |
| jobs/jobs-load-more-5000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | 880 | 1240 | 1240 | 1072 | 1544 | 1544 | +21.8% |
| jobs/jobs-load-more-5000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1088 | 1752 | 1752 | 704 | 911 | 911 | -35.3% |
| jobs/jobs-load-more-5000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 3609 | 3920 | 3920 | 2237 | 3186 | 3186 | -38% |
| jobs/jobs-load-more-5000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 7 | 8 | 8 | 7 | 9 | 9 | 0% |
| jobs/jobs-load-more-5000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1513.8 | 1962.2 | 1962.2 | 740.8 | 1064.8 | 1064.8 | -51.1% |
| jobs/jobs-load-more-5000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 1035 | 1035 | 1035 | 9029 | 9029 | 9029 | +772.4% |
| jobs/jobs-load-more-5000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 21.68 | 21.86 | 21.86 | 13.24 | 13.26 | 13.26 | -38.9% |
| jobs/jobs-load-more-5000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-load-more-5000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 5000 | 5000 | 5000 | 50 | 50 | 50 | -99% |
| jobs/jobs-search-5000 | desktop | mocked | search 阶段耗时（primary_phase_ms） | 3513 | 3799 | 3799 | 3204 | 3523 | 3523 | -8.8% |
| jobs/jobs-search-5000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 6129 | 6530 | 6530 | 2519 | 3640 | 3640 | -58.9% |
| jobs/jobs-search-5000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 1291 | 3022 | 3022 | 2968 | 4939 | 4939 | +129.9% |
| jobs/jobs-search-5000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-search-5000 | desktop | mocked | search 阶段 API 等待（primary_api_wait_ms） | 0 | 0 | 0 | 15 | 117 | 117 | — |
| jobs/jobs-search-5000 | desktop | mocked | search 阶段 API 请求数（primary_api_count） | 0 | 0 | 0 | 1 | 1 | 1 | — |
| jobs/jobs-search-5000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | 472 | 912 | 912 | 256 | 456 | 456 | -45.8% |
| jobs/jobs-search-5000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | 472 | 912 | 912 | 256 | 456 | 456 | -45.8% |
| jobs/jobs-search-5000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1107 | 1282 | 1282 | 373 | 680 | 680 | -66.3% |
| jobs/jobs-search-5000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 3653 | 4297 | 4297 | 1437 | 2137 | 2137 | -60.7% |
| jobs/jobs-search-5000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 8 | 9 | 9 | 7 | 8 | 8 | -12.5% |
| jobs/jobs-search-5000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1458.4 | 1541.3 | 1541.3 | 638.6 | 701.5 | 701.5 | -56.2% |
| jobs/jobs-search-5000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 533 | 533 | 533 | 1784 | 1784 | 1784 | +234.7% |
| jobs/jobs-search-5000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 23.15 | 23.32 | 23.32 | 9.63 | 9.66 | 9.66 | -58.4% |
| jobs/jobs-search-5000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-search-5000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 5000 | 5000 | 5000 | 50 | 50 | 50 | -99% |
| jobs/jobs-status-filter-5000 | desktop | mocked | status-filter 阶段耗时（primary_phase_ms） | 914 | 2057 | 2057 | 3069 | 3810 | 3810 | +235.8% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 首屏 load（goto → 列表就绪）（load_ms） | 5942 | 7111 | 7111 | 1568 | 4141 | 4141 | -73.6% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 首屏 API 等待（load 阶段全部 /api 请求耗时之和）（load_api_wait_ms） | 1790 | 4996 | 4996 | 1727 | 2657 | 2657 | -3.5% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 首屏 API 请求数（load 阶段）（load_api_count） | 8 | 8 | 8 | 8 | 8 | 8 | 0% |
| jobs/jobs-status-filter-5000 | desktop | mocked | status-filter 阶段 API 等待（primary_api_wait_ms） | 0 | 0 | 0 | 12 | 203 | 203 | — |
| jobs/jobs-status-filter-5000 | desktop | mocked | status-filter 阶段 API 请求数（primary_api_count） | 0 | 0 | 0 | 1 | 1 | 1 | — |
| jobs/jobs-status-filter-5000 | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | — | — | — | — | — | — | — |
| jobs/jobs-status-filter-5000 | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | — | — | — | — | — | — | — |
| jobs/jobs-status-filter-5000 | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1217 | 1860 | 1860 | 520 | 836 | 836 | -57.3% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 3499 | 3772 | 3772 | 1354 | 2544 | 2544 | -61.3% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 原始 LongTask 个数（long_task_count） | 5 | 7 | 7 | 5 | 8 | 8 | 0% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1736.2 | 1917.9 | 1917.9 | 642 | 842.5 | 842.5 | -63% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 816 | 816 | 816 | 3579 | 3579 | 3579 | +338.6% |
| jobs/jobs-status-filter-5000 | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 23.1 | 23.18 | 23.18 | 9.97 | 10.01 | 10.01 | -56.8% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）（first_screen_jobs_api_requests） | 1 | 1 | 1 | 1 | 1 | 1 | 0% |
| jobs/jobs-status-filter-5000 | desktop | mocked | 首屏 jobs 端点返回条数（旧=全量; 新=本页 items）（first_screen_jobs_api_returned_items） | 5000 | 5000 | 5000 | 50 | 50 | 50 | -99% |
| jobform/jobform-new | desktop | mocked | ready_ms（goto → 表单 ready）（primary_phase_ms） | 4847 | 5532 | 5532 | 1516 | 2052 | 2052 | -68.7% |
| jobform/jobform-new | desktop | mocked | open_ms（goto → 表单根节点出现）（open_ms） | 2789 | 2834 | 2834 | 760 | 1135 | 1135 | -72.8% |
| jobform/jobform-new | desktop | mocked | ready_ms（goto → 表单 ready：cards + saving=0 + deps settled）（ready_ms） | 4847 | 5532 | 5532 | 1516 | 2052 | 2052 | -68.7% |
| jobform/jobform-new | desktop | mocked | deps 阶段（根节点 → deps loaded/error）（deps_phase_ms） | 1136 | 1385 | 1385 | 614 | 635 | 635 | -46% |
| jobform/jobform-new | desktop | mocked | deps_loaded_ms（goto → deps loaded/error）（deps_loaded_ms） | 3960 | 4207 | 4207 | 1374 | 1770 | 1770 | -65.3% |
| jobform/jobform-new | desktop | mocked | GET /api/jobs/:id/deps 耗时（deps_get_api_ms） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | save 阶段（点击保存 → 跳转/错误可见）（save_ms） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | retry 阶段（点击重试依赖保存 → 错误消失）（retry_ms） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | save 阶段 API 等待合计（save_api_wait_ms） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | save 阶段 API 请求数（save_api_count） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | retry 阶段 API 等待合计（retry_api_wait_ms） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | — | — | — | — | — | — | — |
| jobform/jobform-new | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1160 | 1720 | 1720 | 380 | 515 | 515 | -67.2% |
| jobform/jobform-new | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 2593 | 2795 | 2795 | 728 | 835 | 835 | -71.9% |
| jobform/jobform-new | desktop | mocked | 原始 LongTask 个数（long_task_count） | 4 | 5 | 5 | 2 | 4 | 4 | -50% |
| jobform/jobform-new | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1195.4 | 1767.2 | 1767.2 | 411.2 | 555.8 | 555.8 | -65.6% |
| jobform/jobform-new | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 666 | 666 | 666 | 666 | 666 | 666 | 0% |
| jobform/jobform-new | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 6.93 | 6.98 | 6.98 | 6.91 | 7.37 | 7.37 | -0.3% |
| jobform/jobform-edit | desktop | mocked | ready_ms（goto → 表单 ready）（primary_phase_ms） | 6197 | 7540 | 7540 | 2293 | 3951 | 3951 | -63% |
| jobform/jobform-edit | desktop | mocked | open_ms（goto → 表单根节点出现）（open_ms） | 2944 | 3465 | 3465 | 1272 | 2150 | 2150 | -56.8% |
| jobform/jobform-edit | desktop | mocked | ready_ms（goto → 表单 ready：cards + saving=0 + deps settled）（ready_ms） | 6197 | 7540 | 7540 | 2293 | 3951 | 3951 | -63% |
| jobform/jobform-edit | desktop | mocked | deps 阶段（根节点 → deps loaded/error）（deps_phase_ms） | 2109 | 3038 | 3038 | 696 | 1307 | 1307 | -67% |
| jobform/jobform-edit | desktop | mocked | deps_loaded_ms（goto → deps loaded/error）（deps_loaded_ms） | 4410 | 6036 | 6036 | 2032 | 2731 | 2731 | -53.9% |
| jobform/jobform-edit | desktop | mocked | GET /api/jobs/:id/deps 耗时（deps_get_api_ms） | 6 | 11 | 11 | 4 | 6 | 6 | -33.3% |
| jobform/jobform-edit | desktop | mocked | save 阶段（点击保存 → 跳转/错误可见）（save_ms） | — | — | — | — | — | — | — |
| jobform/jobform-edit | desktop | mocked | retry 阶段（点击重试依赖保存 → 错误消失）（retry_ms） | — | — | — | — | — | — | — |
| jobform/jobform-edit | desktop | mocked | save 阶段 API 等待合计（save_api_wait_ms） | — | — | — | — | — | — | — |
| jobform/jobform-edit | desktop | mocked | save 阶段 API 请求数（save_api_count） | — | — | — | — | — | — | — |
| jobform/jobform-edit | desktop | mocked | retry 阶段 API 等待合计（retry_api_wait_ms） | — | — | — | — | — | — | — |
| jobform/jobform-edit | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | — | — | — | — | — | — | — |
| jobform/jobform-edit | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | — | — | — | — | — | — | — |
| jobform/jobform-edit | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1374 | 1615 | 1615 | 392 | 724 | 724 | -71.5% |
| jobform/jobform-edit | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 3447 | 4479 | 4479 | 1071 | 1740 | 1740 | -68.9% |
| jobform/jobform-edit | desktop | mocked | 原始 LongTask 个数（long_task_count） | 5 | 7 | 7 | 5 | 5 | 5 | 0% |
| jobform/jobform-edit | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1477.2 | 2206.3 | 2206.3 | 405.9 | 866.9 | 866.9 | -72.5% |
| jobform/jobform-edit | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 759 | 759 | 759 | 759 | 759 | 759 | 0% |
| jobform/jobform-edit | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 6.58 | 6.62 | 6.62 | 6.58 | 6.64 | 6.64 | 0% |
| jobform/jobform-deps-load | desktop | mocked | deps_loaded_ms（goto → 依赖 loaded）（primary_phase_ms） | 3474 | 5797 | 5797 | 1853 | 2695 | 2695 | -46.7% |
| jobform/jobform-deps-load | desktop | mocked | open_ms（goto → 表单根节点出现）（open_ms） | 2817 | 3650 | 3650 | 1142 | 1810 | 1810 | -59.5% |
| jobform/jobform-deps-load | desktop | mocked | ready_ms（goto → 表单 ready：cards + saving=0 + deps settled）（ready_ms） | 4764 | 6750 | 6750 | 2333 | 3106 | 3106 | -51% |
| jobform/jobform-deps-load | desktop | mocked | deps 阶段（根节点 → deps loaded/error）（deps_phase_ms） | 786 | 2147 | 2147 | 885 | 902 | 902 | +12.6% |
| jobform/jobform-deps-load | desktop | mocked | deps_loaded_ms（goto → deps loaded/error）（deps_loaded_ms） | 3474 | 5797 | 5797 | 1853 | 2695 | 2695 | -46.7% |
| jobform/jobform-deps-load | desktop | mocked | GET /api/jobs/:id/deps 耗时（deps_get_api_ms） | 505 | 565 | 565 | 156 | 366 | 366 | -69.1% |
| jobform/jobform-deps-load | desktop | mocked | save 阶段（点击保存 → 跳转/错误可见）（save_ms） | — | — | — | — | — | — | — |
| jobform/jobform-deps-load | desktop | mocked | retry 阶段（点击重试依赖保存 → 错误消失）（retry_ms） | — | — | — | — | — | — | — |
| jobform/jobform-deps-load | desktop | mocked | save 阶段 API 等待合计（save_api_wait_ms） | — | — | — | — | — | — | — |
| jobform/jobform-deps-load | desktop | mocked | save 阶段 API 请求数（save_api_count） | — | — | — | — | — | — | — |
| jobform/jobform-deps-load | desktop | mocked | retry 阶段 API 等待合计（retry_api_wait_ms） | — | — | — | — | — | — | — |
| jobform/jobform-deps-load | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | — | — | — | — | — | — | — |
| jobform/jobform-deps-load | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | — | — | — | — | — | — | — |
| jobform/jobform-deps-load | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1204 | 1242 | 1242 | 245 | 614 | 614 | -79.7% |
| jobform/jobform-deps-load | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 2996 | 4387 | 4387 | 666 | 1682 | 1682 | -77.8% |
| jobform/jobform-deps-load | desktop | mocked | 原始 LongTask 个数（long_task_count） | 5 | 8 | 8 | 3 | 8 | 8 | -40% |
| jobform/jobform-deps-load | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1451.3 | 1695.3 | 1695.3 | 554.1 | 621 | 621 | -61.8% |
| jobform/jobform-deps-load | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 759 | 759 | 759 | 759 | 759 | 759 | 0% |
| jobform/jobform-deps-load | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 6.53 | 7.4 | 7.4 | 6.57 | 7.61 | 7.61 | +0.6% |
| jobform/jobform-save | desktop | mocked | save_ms（点击保存 → 依赖失败错误可见）（primary_phase_ms） | 3449 | 4851 | 4851 | 1225 | 3181 | 3181 | -64.5% |
| jobform/jobform-save | desktop | mocked | open_ms（goto → 表单根节点出现）（open_ms） | 2776 | 3326 | 3326 | 1230 | 2395 | 2395 | -55.7% |
| jobform/jobform-save | desktop | mocked | ready_ms（goto → 表单 ready：cards + saving=0 + deps settled）（ready_ms） | 5583 | 6039 | 6039 | 2077 | 3822 | 3822 | -62.8% |
| jobform/jobform-save | desktop | mocked | deps 阶段（根节点 → deps loaded/error）（deps_phase_ms） | 2024 | 2177 | 2177 | 625 | 1063 | 1063 | -69.1% |
| jobform/jobform-save | desktop | mocked | deps_loaded_ms（goto → deps loaded/error）（deps_loaded_ms） | 4563 | 5503 | 5503 | 1855 | 3458 | 3458 | -59.3% |
| jobform/jobform-save | desktop | mocked | GET /api/jobs/:id/deps 耗时（deps_get_api_ms） | 6 | 43 | 43 | 4 | 157 | 157 | -33.3% |
| jobform/jobform-save | desktop | mocked | save 阶段（点击保存 → 跳转/错误可见）（save_ms） | 3449 | 4851 | 4851 | 1225 | 3181 | 3181 | -64.5% |
| jobform/jobform-save | desktop | mocked | retry 阶段（点击重试依赖保存 → 错误消失）（retry_ms） | — | — | — | — | — | — | — |
| jobform/jobform-save | desktop | mocked | save 阶段 API 等待合计（save_api_wait_ms） | 242 | 1515 | 1515 | 318 | 974 | 974 | +31.4% |
| jobform/jobform-save | desktop | mocked | save 阶段 API 请求数（save_api_count） | 6 | 6 | 6 | 6 | 6 | 6 | 0% |
| jobform/jobform-save | desktop | mocked | retry 阶段 API 等待合计（retry_api_wait_ms） | — | — | — | — | — | — | — |
| jobform/jobform-save | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | 592 | 1160 | 1160 | 504 | 648 | 648 | -14.9% |
| jobform/jobform-save | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | 592 | 1160 | 1160 | 504 | 648 | 648 | -14.9% |
| jobform/jobform-save | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1065 | 1378 | 1378 | 295 | 729 | 729 | -72.3% |
| jobform/jobform-save | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 4295 | 5572 | 5572 | 1865 | 2245 | 2245 | -56.6% |
| jobform/jobform-save | desktop | mocked | 原始 LongTask 个数（long_task_count） | 12 | 12 | 12 | 8 | 9 | 9 | -33.3% |
| jobform/jobform-save | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1354.1 | 1640 | 1640 | 707.5 | 876.2 | 876.2 | -47.8% |
| jobform/jobform-save | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 488 | 488 | 488 | 2306 | 2306 | 2306 | +372.5% |
| jobform/jobform-save | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 7.69 | 8.17 | 8.17 | 9.11 | 9.17 | 9.17 | +18.5% |
| jobform/jobform-deps-fail-retry | desktop | mocked | save_ms（点击保存 → 依赖失败错误可见）（primary_phase_ms） | 3442 | 3886 | 3886 | 509 | 843 | 843 | -85.2% |
| jobform/jobform-deps-fail-retry | desktop | mocked | open_ms（goto → 表单根节点出现）（open_ms） | 2897 | 4631 | 4631 | 1157 | 1780 | 1780 | -60.1% |
| jobform/jobform-deps-fail-retry | desktop | mocked | ready_ms（goto → 表单 ready：cards + saving=0 + deps settled）（ready_ms） | 6191 | 8739 | 8739 | 1981 | 3549 | 3549 | -68% |
| jobform/jobform-deps-fail-retry | desktop | mocked | deps 阶段（根节点 → deps loaded/error）（deps_phase_ms） | 2414 | 2908 | 2908 | 680 | 1571 | 1571 | -71.8% |
| jobform/jobform-deps-fail-retry | desktop | mocked | deps_loaded_ms（goto → deps loaded/error）（deps_loaded_ms） | 5491 | 7247 | 7247 | 1837 | 2952 | 2952 | -66.5% |
| jobform/jobform-deps-fail-retry | desktop | mocked | GET /api/jobs/:id/deps 耗时（deps_get_api_ms） | 6 | 13 | 13 | 5 | 43 | 43 | -16.7% |
| jobform/jobform-deps-fail-retry | desktop | mocked | save 阶段（点击保存 → 跳转/错误可见）（save_ms） | 3442 | 3886 | 3886 | 509 | 843 | 843 | -85.2% |
| jobform/jobform-deps-fail-retry | desktop | mocked | retry 阶段（点击重试依赖保存 → 错误消失）（retry_ms） | 1596 | 2242 | 2242 | 459 | 1070 | 1070 | -71.2% |
| jobform/jobform-deps-fail-retry | desktop | mocked | save 阶段 API 等待合计（save_api_wait_ms） | 202 | 298 | 298 | 10 | 29 | 29 | -95% |
| jobform/jobform-deps-fail-retry | desktop | mocked | save 阶段 API 请求数（save_api_count） | 2 | 2 | 2 | 2 | 2 | 2 | 0% |
| jobform/jobform-deps-fail-retry | desktop | mocked | retry 阶段 API 等待合计（retry_api_wait_ms） | 17 | 198 | 198 | 6 | 10 | 10 | -64.7% |
| jobform/jobform-deps-fail-retry | desktop | mocked | web-vitals onINP（当前页面生命周期）（inp_ms） | 896 | 1448 | 1448 | 312 | 496 | 496 | -65.2% |
| jobform/jobform-deps-fail-retry | desktop | mocked | Event Timing 单样本最大交互 duration（event_timing_max_ms） | 896 | 1448 | 1448 | 312 | 496 | 496 | -65.2% |
| jobform/jobform-deps-fail-retry | desktop | mocked | 原始 LongTask 最大（≥50ms）（long_task_max_ms） | 1265 | 1481 | 1481 | 287 | 802 | 802 | -77.3% |
| jobform/jobform-deps-fail-retry | desktop | mocked | 原始 LongTask 总和（long_task_total_ms） | 4877 | 5326 | 5326 | 1252 | 1763 | 1763 | -74.3% |
| jobform/jobform-deps-fail-retry | desktop | mocked | 原始 LongTask 个数（long_task_count） | 11 | 11 | 11 | 5 | 9 | 9 | -54.5% |
| jobform/jobform-deps-fail-retry | desktop | mocked | 原始 LoAF 最大 duration（loaf_max_ms） | 1805.1 | 2104.1 | 2104.1 | 502.6 | 1026.4 | 1026.4 | -72.2% |
| jobform/jobform-deps-fail-retry | desktop | mocked | 采样结束 DOM 节点数（dom_nodes） | 759 | 759 | 759 | 772 | 772 | 772 | +1.7% |
| jobform/jobform-deps-fail-retry | desktop | mocked | JS Heap usedMB（performance.memory）（js_heap_used_mb） | 7.8 | 7.83 | 7.83 | 8.5 | 8.54 | 8.54 | +9% |

#### 其它指标（baseline → after；自动）

| 场景 | 视口 | 指标 | baseline | after | Δ% |
|---|---|---|---:|---:|---:|
| runs-100 | desktop | dom_rows_at_load | 100 | 16 | -84% |
| runs-100 | desktop | dom_nodes_at_load | 2640 | 725 | -72.5% |
| runs-100 | desktop | dom_rows_after | 30 | 16 | -46.7% |
| runs-100 | desktop | dom_nodes_after | 993 | 722 | -27.3% |
| runs-100 | desktop | heap_used_mb | 9.1 | 6.8 | -24.8% |
| runs-100 | desktop | search_interaction_inp_median_ms | 1176 | 720 | -38.8% |
| runs-100 | desktop | search_interaction_inp_p95_ms | 1840 | 1304 | -29.1% |
| runs-100 | desktop | search_interaction_inp_max_ms | 1840 | 1304 | -29.1% |
| runs-100 | desktop | search_e2e_median_ms | 3661 | 2157 | -41.1% |
| runs-100 | desktop | search_phase_longtask_max_median_ms | 321 | 0 | -100% |
| runs-100 | desktop | search_phase_longtask_max_worst_ms | 428 | 149 | -65.2% |
| runs-100 | desktop | all_longtask_max_median_ms | 1004 | 510 | -49.2% |
| runs-100 | desktop | all_longtask_count_median | 8 | 2 | -75% |
| runs-1000-loadmore | desktop | dom_rows_at_load | 1000 | 16 | -98.4% |
| runs-1000-loadmore | desktop | dom_nodes_at_load | 23708 | 725 | -96.9% |
| runs-1000-loadmore | desktop | dom_rows_after | 100 | 16 | -84% |
| runs-1000-loadmore | desktop | dom_nodes_after | 2605 | 724 | -72.2% |
| runs-1000-loadmore | desktop | heap_used_mb | 27.8 | 8.8 | -68.5% |
| runs-1000-loadmore | desktop | search_interaction_inp_median_ms | 600 | 560 | -6.7% |
| runs-1000-loadmore | desktop | search_interaction_inp_p95_ms | 832 | 1096 | +31.7% |
| runs-1000-loadmore | desktop | search_interaction_inp_max_ms | 832 | 1096 | +31.7% |
| runs-1000-loadmore | desktop | search_e2e_median_ms | 2345 | 1426 | -39.2% |
| runs-1000-loadmore | desktop | search_phase_longtask_max_median_ms | 239 | 0 | -100% |
| runs-1000-loadmore | desktop | search_phase_longtask_max_worst_ms | 286 | 209 | -26.9% |
| runs-1000-loadmore | desktop | all_longtask_max_median_ms | 549 | 721 | +31.3% |
| runs-1000-loadmore | desktop | all_longtask_count_median | 20 | 5 | -75% |
| runs-1000-loadmore | desktop | load_more_total_median_ms | 2327 | 2138 | -8.1% |
| runs-1000-loadmore | desktop | load_more_batch_median_ms | 215 | 227 | +5.6% |
| runs-1000-loadmore | desktop | load_more_reached | 1 | 1 | 0% |
| runs-5000 | desktop | dom_rows_at_load | 5000 | 16 | -99.7% |
| runs-5000 | desktop | dom_nodes_at_load | 117352 | 725 | -99.4% |
| runs-5000 | desktop | dom_rows_after | 100 | 16 | -84% |
| runs-5000 | desktop | dom_nodes_after | 2602 | 721 | -72.3% |
| runs-5000 | desktop | heap_used_mb | 67.1 | 15.9 | -76.3% |
| runs-5000 | desktop | search_interaction_inp_median_ms | 728 | 592 | -18.7% |
| runs-5000 | desktop | search_interaction_inp_p95_ms | 1160 | 696 | -40% |
| runs-5000 | desktop | search_interaction_inp_max_ms | 1160 | 696 | -40% |
| runs-5000 | desktop | search_e2e_median_ms | 2497 | 2011 | -19.5% |
| runs-5000 | desktop | search_phase_longtask_max_median_ms | 205 | 0 | -100% |
| runs-5000 | desktop | search_phase_longtask_max_worst_ms | 343 | 112 | -67.3% |
| runs-5000 | desktop | all_longtask_max_median_ms | 4353 | 930 | -78.6% |
| runs-5000 | desktop | all_longtask_count_median | 29 | 9 | -69% |
| runs-5000 | desktop | scroll_blank_frames_median | 0 | 0 | — |
| runs-5000 | desktop | scroll_duplicate_frames_median | 0 | 0 | — |
| runs-5000 | desktop | scroll_overlap_frames_median | 1 | 0 | -100% |
| runs-5000 | desktop | scroll_max_frame_gap_median_ms | 2877.9 | 338.3 | -88.2% |
| runs-5000 | desktop | scroll_max_visible_rows_median | 53 | 11 | -79.2% |
| runs-5000 | desktop | scroll_max_dom_nodes_median | 117352 | 963 | -99.2% |
| runs-5000 | desktop | scroll_heap_before_mb | 66.1 | 14.8 | -77.6% |
| runs-5000 | desktop | scroll_heap_after_mb | 74.6 | 16.4 | -78% |
| runs-5000 | desktop | scroll_heap_delta_mb | 8.5 | 1.6 | -81.2% |
| runs-5000 | desktop | expand_ms_after_only | — | 800 | — |
| runs-5000 | desktop | expand_panel_height_after_only | — | 175 | — |
| runs-5000 | desktop | expand_next_gap_after_only | — | 8 | — |
| runs-5000 | desktop | expand_persisted_count_after_only | — | 5 | — |
| runs-mobile-500 | mobile | dom_rows_at_load | 500 | 14 | -97.2% |
| runs-mobile-500 | mobile | dom_nodes_at_load | 12005 | 670 | -94.4% |
| runs-mobile-500 | mobile | dom_rows_after | 100 | 15 | -85% |
| runs-mobile-500 | mobile | dom_nodes_after | 2606 | 699 | -73.2% |
| runs-mobile-500 | mobile | heap_used_mb | 16.8 | 7.6 | -55.1% |
| runs-mobile-500 | mobile | search_interaction_inp_median_ms | 208 | 160 | -23.1% |
| runs-mobile-500 | mobile | search_interaction_inp_p95_ms | 352 | 672 | +90.9% |
| runs-mobile-500 | mobile | search_interaction_inp_max_ms | 352 | 672 | +90.9% |
| runs-mobile-500 | mobile | search_e2e_median_ms | 1572 | 1171 | -25.5% |
| runs-mobile-500 | mobile | search_phase_longtask_max_median_ms | 159 | 0 | -100% |
| runs-mobile-500 | mobile | search_phase_longtask_max_worst_ms | 179 | 161 | -10.1% |
| runs-mobile-500 | mobile | all_longtask_max_median_ms | 362 | 310 | -14.4% |
| runs-mobile-500 | mobile | all_longtask_count_median | 19 | 7 | -63.2% |
| runs-mobile-500 | mobile | scroll_blank_frames_median | 0 | 0 | — |
| runs-mobile-500 | mobile | scroll_duplicate_frames_median | 0 | 0 | — |
| runs-mobile-500 | mobile | scroll_overlap_frames_median | 0 | 7 | — |
| runs-mobile-500 | mobile | scroll_max_frame_gap_median_ms | 210.7 | 172.3 | -18.2% |
| runs-mobile-500 | mobile | scroll_max_visible_rows_median | 9 | 11 | +22.2% |
| runs-mobile-500 | mobile | scroll_max_dom_nodes_median | 12005 | 940 | -92.2% |
| runs-mobile-500 | mobile | scroll_heap_before_mb | 11.6 | 6.2 | -46.6% |
| runs-mobile-500 | mobile | scroll_heap_after_mb | 9.7 | 8.2 | -15.5% |
| runs-mobile-500 | mobile | scroll_heap_delta_mb | -1.9 | 2 | +205.3% |
| runs-mobile-500 | mobile | load_more_total_median_ms | 1820 | 560 | -69.2% |
| runs-mobile-500 | mobile | load_more_batch_median_ms | 428 | 142 | -66.8% |
| runs-mobile-500 | mobile | load_more_reached | 1 | 1 | 0% |
| runs-real-desktop | desktop | dom_rows_after | 0 | 0 | — |
| runs-real-desktop | desktop | dom_nodes_after | 1988 | 1988 | 0% |
| runs-real-desktop | desktop | heap_used_mb | 5.8 | 5.9 | +0.9% |
| runs-real-desktop | desktop | all_longtask_max_median_ms | 762 | 848 | +11.3% |
| runs-real-desktop | desktop | all_longtask_count_median | 3 | 4 | +33.3% |

场景备注：
- 真实契约：cursor limit=100/批 × 10 批到 1000；load-more 为 9 次点击（程序化 DOM `.click()`，baseline/after 同法）。baseline 数字来自 baseline-fix（合法 cursor token 重跑）。
- 5000 已加载状态为 mock 夹具（单页返回 5000，非 limit≤200 契约；仅用于 DOM/滚动/搜索/筛选对比）；真实分页加载对比见 runs-1000-loadmore。
- 390×844 视口模拟（非真实移动设备）；100/批×5 批到 500。
- 真实 QA kind=all：Doris 不可用按契约 503 source_unavailable → error state（rows=0）；两侧同状态，仅记录拓扑/首屏壳耗时，不作性能对比。
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- Jobs perf embedded comparison；baseline=baseline → after=after；来源 mocked → mocked
- JobForm perf embedded comparison；baseline=baseline → after=after
- JobForm perf embedded comparison；baseline=baseline → after=after
- JobForm perf embedded comparison；baseline=baseline → after=after
- JobForm perf embedded comparison；baseline=baseline → after=after
- JobForm perf embedded comparison；baseline=baseline → after=after

> before = Round3 旧 Runs 全量渲染 dist（index-CwvKSD9e.js，仓外快照，18880 静态+反代）；after = 最终 build index-CL5yjbTK.js（clean code_head 9465bf6，18877）。同一浏览器/同一软件渲染/同一 DPR/同一 mock 数据集/同一脚本/同一延迟；相对变化只归因于前端 Runs 虚拟化及相关改动（Runs.vue/useRunsHistory.ts/新增虚拟列表/行视图模型/轻量搜索 loading），不归因于后端或环境。 | 绝对值对比（median/P95/max）；before/after 各 n≥5 独立新 context 样本。baseline 与 after 的构建标识见各自 build_identity；不把 mock 任务列表当真实数据。 | 绝对值对比（median/P95/max）；before/after 各 n≥5 独立新 context 样本；mock 数据，不推断真实用户 P75。

对比限制：
- Runs：headless 软件渲染（--disable-gpu，gpu_verified=false），不是真实 GPU；不代表生产用户 P75；Absolute numbers are lab medians.
- Runs：mock 场景：100/1000/500 用真实契约 mock cursor（limit=100/批，25ms 固定 mock 延迟）；`runs-5000` 为**非契约单页 mock 夹具**（单页返回 5000，仅用于已加载 5000 状态 DOM/滚动/搜索/筛选对比，不作加载/API 契约结论）；真实分页加载对比见 runs-1000-loadmore。
- Runs：baseline runs-1000-loadmore / runs-mobile-500 原轮因 mock cursor 非法无效（loadMore 未前进），已由 baseline-fix（合法 base64url 指纹 token）重跑替换；原始无效日志保留；baseline runs-100/5000/real 未变。
- Runs：runs-1000-loadmore / runs-mobile-500 的 load-more 由程序化 `button.click()` 触发（baseline/after 同法），不含 Playwright 指针移动/actionability 开销；绝对毫秒不代表真人点击。
- Runs：baseline-fix 运行于 18877 最终 v4 后端（旧 round3 后端已于 10:52 后停止），mock 场景除 runs/all 外仍需页面壳/overview 等接口；原 baseline 主轮为旧 round3 后端。差异不影响 mock 列表数据。
- Runs：n=5，warmup 1（runs-5000 与 runs-mobile-500 为 5 measured no warmup）；shared CI 机器，保留全部原始样本与异常，不做剔除；小样本 P95=次大值，仅作参考。
- Runs：搜索 INP 目标（median≤200ms / P95≤500ms）**未达成**：桌面 3 场景 median 560–720ms，P95 696–1304ms；mobile median 160ms 达标但 P95 672ms 未达。详见 targets/trace_explanations。
- Runs：expand 为 after 新功能，baseline 无对应；不计算 before/after 百分比。
- Runs：runs-real-desktop 真实 QA kind=all 在 Doris 不可用时按契约 503 source_unavailable → error state；本场景仅记录 error_state（rows=0），不作性能前后对比。
- Jobs：实验室单次/多次（n=5）headless 软件渲染基准 ≠ 真实用户 P75、真实 GPU 或真实移动设备性能；P95 在 n=5 时等于 max，仅参考。
- Jobs：任务列表为合成 mock（2,000/5,000 条克隆自真实 QA 任务形状），不是真实 Doris/生产数据；父子组比例（每 10 条 1 组+3 子任务）为受控结构。
- Jobs：baseline 旧前端（round3 index-CwvKSD9e.js）默认全量拉取 /api/jobs 后本地分组/筛选/分页；after 新前端使用 /api/jobs/groups cursor。baseline 的 load-more 场景测的是旧客户端分页『下一页』（非 cursor），与 after 的『加载更多』为等价翻页操作而非同一实现。
- Jobs：mock `/api/jobs/groups` 按 task-1 契约与旧 buildJobsView 语义实现（groups 在前、loose 在后、keyword/status/source/mode/sort、cursor 不透明）；不验证真实 Rust 实现细节/性能，只用于隔离前端渲染与交互成本。真实后端集成由 round4 其它测试覆盖。
- Jobs：INP 来自 web-vitals onINP（当前页面生命周期最差值）；first-screen 无交互时可能为 no-interaction（null，不伪造 0）；search/status 场景为键盘/select 交互。Event Timing 原始交互值随样本记录。
- Jobs：JS Heap 为 Chromium performance.memory（非标准、量化、受 GC 影响），只反映采样时点，不是泄漏证明；不支持的基线构建可能缺字段。
- Jobs：DOM 节点数为采样结束瞬间 document.getElementsByTagName("*").length；不同页面状态（首屏/搜索后）不可直接横向比较。
- Jobs：机器可能同时运行其它 agent 的构建/测试；若发现异常样本（错误/超时/明显噪声）保留在 samples/anomalies 并在对比说明中标注原因，不删除原始样本。
- Jobs：移动视口若开启仅为 390×844 视口模拟（DPR=1，无触屏/软键盘），非真实移动设备。
- Jobs：原始 trace 为 gzip JSON（traceEvents），可用 Chrome DevTools Performance 面板或脚本 analyzeTrace 离线复核；每次 measured 样本独立 trace 文件。
- JobForm：实验室 headless 软件渲染基准（n=5）≠ 真实用户 P75 / 真实 GPU / 真实移动设备性能；P95 在 n=5 时等于 max。
- JobForm：JobForm 场景全部使用 mock 后端（元数据/Doris 表 2500/任务详情/deps/PUT 保存）；不写真实 QA；不代表真实 Doris 延迟或真实数据库写入性能。mock 结构与 round3 job_safety 一致。
- JobForm：jobform-new 只测「打开新建表单→ready」，不提交创建；创建保存链路由 jobform-save（编辑保存）与 deps-fail-retry 覆盖，新建真实落库未在本基准中验证。
- JobForm：jobform-deps-load 人为给 deps GET 加 150ms 延迟以观察 loading→loaded；这是可控 mock 延迟，不是后端真实延迟。
- JobForm：jobform-deps-fail-retry 通过 mock 让依赖 PUT 首次返回 500、重试返回 200，验证失败可见/重试成功路径；是受控故障注入，非真实后端故障。
- JobForm：保存耗时包含点击→PUT 响应→跳转 /jobs（成功场景）或错误可见（失败场景）；不含之后 /jobs 列表再次加载完成（跳转等待 location=/jobs 即止）。
- JobForm：INP 来自 web-vitals onINP（当前页面生命周期），new/edit 无交互时可能 no-interaction（null，不伪造 0）；save/deps-fail-retry 有真实 fill/click 交互。
- JobForm：JS Heap 为 Chromium performance.memory（非标准/量化/受 GC 影响），仅采样时点；不是内存泄漏证明。
- JobForm：机器可能受并发任务/构建影响；异常样本保留在 samples/anomalies，不删除。
- JobForm：原始 trace 为 gzip JSON（traceEvents），可用 Chrome DevTools Performance 面板或 analyzeTrace 离线复核。


## 9. 前端/后端测试明细

前端：
- web 单测（vitest）：32 files / 450 tests passed（docs/audit/web-vitest-round4-final.log）。npm run check（vue-tsc --noEmit + eslint .）：exit 0，0 errors / 170 warnings（历史 no-explicit-any 等技术债，非阻断；docs/audit/web-check-round4-final.log）。npm run build：exit 0，dist index-CL5yjbTK.js（与 QA 18877 服务构建一致；docs/audit/web-build-round4-final.log）。
- Playwright E2E / 审计证据：behavior 72/72、jobs_cursor 16/16、pagination 20/20（真实 cursor 5 + mock 13）、job_safety 19/19、draft_recovery 16/16、draft_concurrency 14/14、visual_metrics 70/70、visual_metrics_selftest 21/21、audit_selftest 66/66（17 scenarios）、review 80/80、capture 18/18；详见 §2.1/§9.1 自动表与各 evidence JSON。
后端：
- Rust 全量（cargo test --workspace --locked --lib --no-fail-fast）：407 passed / 0 failed / 1 ignored；integration sec01_startup：4 passed / 0 failed；fmt_check exit 0；clippy exit 0；结果 docs/audit/rust-round4-final-result.json（extra artifact）。
- 真实 Doris 集成：20/20 cases passed（qa_r4_20261217_115844 隔离 QA database；9000 条/45 页一致；无 keyword view=2000 全 QA；见 doris evidence 与 DORIS_ROUND4_VERIFICATION.md）。
遗留：
- legacy audit harness：730/735；5 个唯一失败是 /jobs 的 .stat.err inline 半透明胶囊被误判为内容卡（background:none vs 非透明要求），属审计启发式误报（round3 时 stats.failed=0 未触发）；不作为 strict evidence，未通过修改产品/断言掩盖。另有 5xx/allowlist 计数 20/100（含 Doris 不可达预期 503），failures 仍只有上述 5 条。
- 测试文件 SHA256 见 §9.2；E2E 由 root 并行组执行真实脚本，runner 只读校验运行，producer command/时间保留在 evidence JSON。
- legacy audit clean 重跑留档：730/735 passed，warnings 75，exit 1；5 个失败均为 /jobs 的 .stat.err 半透明胶囊被 legacy audit 的 .card/.stat 启发式误判“内容卡非不透明背景”（5 视口）；metadata 为 clean/stable（git_head=9465bf6），证明与 dirty-source 无关；按决定不作为 strict evidence，留档于 docs/audit/frontend-audit-round4-final.json 与 legacy-audit-round4-known-false-positive.log（screenshots 75 张在 docs/audit/frontend-screenshots-round4-final）。

### 9.1 各 evidence 明细摘要（自动）

| key | total | passed | failed | warnings | failures | 其它派生字段 | declared_only |
|---|---:|---:|---:|---:|---:|---|---|
| audit_selftest | 66 | 66 | 0 | 0 | 0 | scenario_total=17; scenario_passed=17; scenario_failed=0; ok=true | — |
| behavior_regression | 72 | 72 | 0 | 1 | 0 | legacy_total=69; legacy_passed=69; audit_checks_total=3; audit_checks_passed=3; ok=true | legacy_total, legacy_passed, audit_checks_total, audit_checks_passed, source_stable, served_stable, http, allowlist_hits |
| capture | 18 | 18 | 0 | 0 | 0 | screenshots=18; requested_overlays=9; viewports=2; ok=true | cleanup_errors, page_errors, console_errors |
| doris | 20 | 20 | 0 | 0 | — | blocked=0; skipped=0 | total_cases, failed_case_ids, blocked_case_ids, exit_code |
| draft_concurrency | 14 | 14 | 0 | 0 | — | — | — |
| draft_recovery | 16 | 16 | 0 | 0 | — | — | — |
| job_safety | 19 | 19 | 0 | 0 | — | — | — |
| jobform_perf_after | 5 | 5 | 0 | 0 | 0 | expected_scenarios=5 | expected_scenarios, phase, scenarios, warmup_runs, measured_runs, valid_measured_samples, anomalies, rows, trace_files |
| jobs_cursor | 16 | 16 | 0 | 0 | 0 | ok=true | status, data_source, mode, source_stable, served_stable, mock_checks, real_qa_checks, mock_data_source, real_qa_data_source |
| jobs_perf_after | 8 | 8 | 0 | 0 | 0 | expected_scenarios=8 | expected_scenarios, phase, scenarios, warmup_runs, measured_runs, valid_measured_samples, anomalies, rows, trace_files |
| pagination_regression | 20 | 20 | 0 | 0 | 0 | ok=true | mode, source_stable, served_stable, mocked_history_checks, real_legacy_checks, real_cursor_checks, real_cursor_all_503_expected_qa, jobs_parallel_check |
| review_checks | 80 | 80 | 0 | 0 | 0 | — | — |
| runs_virtual_after | 25 | 25 | 0 | 0 | 0 | scenario_count=5; checks_total=39; checks_passed=39; checks_failed=0 | measured_samples_total, measured_ok_total, source_stable, served_assets_stable |
| visual_metrics | 70 | 70 | 0 | 0 | 0 | route_checks_expected=70 | route_checks_expected, routeChecks, contrastBadTotal, touchBadTotal, desktopCompactControls, h1Missing, h1Duplicate, alignMismatch, overflow, touchBadMobile, contrastTop |
| visual_metrics_selftest | 21 | 21 | 0 | 0 | — | scenario_total=5; scenario_passed=5; scenario_failed=0 | — |

> `declared_only` 字段无法由 checker 从逐条明细独立重算，已在 manifest 中显式标注（例如 audit 的运行时断言计数 total/passed）；其余字段均由 checker 重算。

### 9.2 测试文件 SHA256（自动；checker 会重算核对）

| 测试文件 | total_lines | bytes | sha256 |
|---|---:|---:|---|
| `scripts/__tests__/round4-evidence-selftest.mjs` | 405 | 30947 | `485e9f87dd28030c4e9ffac18ca56171c4bec14a9114ae282bcc98faf6b214dc` |
| `web/src/components/jobs/__tests__/JobForm.test.ts` | 1004 | 40950 | `800cdbc685f28327a788959befb43afa2511524f2827afde93b568adb50252ab` |
| `web/src/components/jobs/__tests__/stubs/JobDraftBannerStub.ts` | 24 | 1118 | `a66a3db6011ec699330aea90fb8d0e6e5a8f382297bd6fc827f838e3902aa8d7` |
| `web/src/components/jobs/__tests__/stubs/SourceBrowserStub.ts` | 21 | 627 | `3322a29806715ecfa1c4e04501d3fac6e25c0d1cb12b2ababa73904efcc05598` |
| `web/src/components/jobs/__tests__/useJobDependencies.test.ts` | 281 | 11164 | `d220619fa9326b2f67dcf7e0cae90afdc8ada00e2b5ccd49402ae6782552e0ed` |
| `web/src/components/jobs/__tests__/useJobLeaveGuard.test.ts` | 247 | 9616 | `1527d2dee1830fc373df1529dbbe430adb4cc1229e74a26bf229d7c1cb6c6fdc` |
| `web/src/components/runs/__tests__/RunsHistoryVirtualList.test.ts` | 263 | 11341 | `ee51d82da3623d6c28ffde0bbc2cd4f0e19efefc8e673b91b38101a500325b4e` |
| `web/src/lib/__tests__/jobsGroupsPagination.test.ts` | 307 | 13567 | `146a094bafc54bac2e573233c8170800792c3375234c85e3fd3a22421019ea36` |
| `web/src/lib/__tests__/jobsPagination.test.ts` | 198 | 7356 | `6b6854602b5481b1e88719e1268045c4e7a24e1ce344e0a073eae078dfc78bda` |
| `web/src/lib/__tests__/runsHistoryView.test.ts` | 120 | 5468 | `edcf16827e95df3df0c5fea39c00347519fd9d609d5c80850b9d3e1b89275429` |
| `web/src/lib/__tests__/virtualList.test.ts` | 165 | 7411 | `b4b4d1998e1d0bc8556c4e9d1552141b565356d6b1a19b89b1cfaee93cbe71bc` |
| `web/src/views/__tests__/JobDesigner.test.ts` | 167 | 6601 | `30e080f5ff79889df5b2001f2a3ab7ac874b2fff34afc1b978ec65fcecb6ab84` |
| `web/src/views/__tests__/useJobsListModel.test.ts` | 909 | 33357 | `918665eaec82926d759a541b5241d0813341fa2ad9a024e72dd2ffed5fe8259c` |
| `web/src/views/__tests__/useRunsHistory.test.ts` | 745 | 28631 | `c0c71923c5601aac17eb8c77b4d54cb3da3ecb4e0d03c8d5d65596922bb4a8f3` |

## 10. Mock/real 数据来源声明（自动）

| key | data_source | classification | 记录到的 mock 信号 | 说明 |
|---|---|---|---|---|
| audit_selftest | mock | mock / mocked=true | 未发现 | 本地临时 HTTP fixture + 真实 Playwright 驱动审计判定函数（fixture 数据为合成）；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| behavior_regression | mixed | mixed / mocked=true | 1 类（mocked_responses=44；data_source.kind=—） | 真实 QA 页面/接口 + 记录到的 mocked responses（见 summary.http.mocked_responses）；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| capture | real | real / mocked=false | 未发现 | 真实本地 QA 页面/临时 QA 模型；overlay 截图写入 docs/audit/frontend-screenshots-round4-final/overlays；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| doris | real | real / mocked=false | 未发现 | 真实 Doris（QA 隔离数据库/prefix）+ 真实 QA SQLite + 本地 isolated QA backend；无 mock；由 pagination-contract 在 clean code_head 上真实重跑 producer；runner 以只读校验器记录运行（result=passed 或 blocked 均可，blocked 时 runner 自动记 blocked/exit_code=null/attempt_exit_code=0） |
| draft_concurrency | mixed | mixed / mocked=true | 未发现 | 真实本地 QA 页面/IndexedDB 租约并发；LOCK-06 用 page.route mock /api/auth/me 模拟双用户（该 mock 未计入 summary.http.mocked_responses）；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| draft_recovery | real | real / mocked=false | 未发现 | 真实本地 QA 页面/IndexedDB 草稿恢复；未记录 mock 响应；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| job_safety | real | real / mocked=false | 未发现 | 真实本地 QA 页面/任务；未记录 mock 响应；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| jobform_perf_after | mixed | mixed / mocked=true | 5 类（mocked_responses=0；data_source.kind=mocked） | JobForm 流程 mock 依赖/保存数据 + 真实 QA 临时任务（详见 scenarios[].data_source）；producer 原始元数据保留在 evidence JSON（manifest 该条为只读校验运行记录） |
| jobs_cursor | mixed | mixed / mocked=true | 未发现 | Playwright route mock 数据集 + 真实 QA /api/jobs/groups（SQLite）；详见 evidence.mock / real_qa；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| jobs_perf_after | mixed | mixed / mocked=true | 8 类（mocked_responses=0；data_source.kind=mocked） | 2000/5000 合成任务 mock + 真实 QA 页面/build；不是真实生产 P75；producer 原始元数据保留在 evidence JSON（manifest 该条为只读校验运行记录） |
| pagination_regression | mixed | mixed / mocked=true | 未发现 | 真实 QA cursor API（/api/jobs/groups 等）+ mock 历史分页检查；详见 evidence.summary.mode/mocked_history_checks/real_cursor_checks；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| review_checks | real | real / mocked=false | 未发现 | 真实本地 QA 页面标题/筛选控件计算样式检查；无 mock 响应；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| runs_virtual_after | mixed | mixed / mocked=true | 4 类（mocked_responses=0；data_source.kind=mock/real） | Playwright route mock runs 数据集 + runs-real-desktop 真实 QA；producer 原始 command/started_at/finished_at 保留在 evidence JSON；runner 仅执行只读完整性校验（manifest 该条 command/时间为校验运行记录） |
| visual_metrics | real | real / mocked=false | 未发现 | 真实本地 QA 构建 DOM/对比度/触控/溢出测量；无 mock 响应；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |
| visual_metrics_selftest | mock | mock / mocked=true | 未发现 | 合成 summary 输入驱动 buildVisualFailures 的 fixture 自测（不是运行时页面证据）；E2E 由 root 并行组真实执行（producer 的 command/started_at/finished_at 保留在 evidence JSON），runner 以只读校验器记录运行并通过 exit 0；校验 schema/git_head=9465bf6/clean/stable/exit_code=0/failures=0/派生 summary 一致 |

**未验证的真实环境（不得视为通过）：**
- 真实生产 HANA/Doris（Doris 仅隔离 QA database 验证，非生产）
- 真实硬件 GPU（headless 软件渲染；gpu_verified=false）
- 真实用户 P75 性能（实验室单次采样，非 RUM）
- 真实屏幕阅读器、中文 IME、物理触屏、Safari/Firefox
- GitHub Actions 实际运行（workflow 未进 main）
- legacy audit harness 的 /jobs .stat.err 半透明徽标误报（audit 未通过 730/735；非 strict evidence）

real_environment_verified = **false**（true 需 external_evidence 文件，checker 会核对）。

## 11. 已知风险

- 性能为 headless 软件渲染（gpu_verified=false）/共享机器单次采样，n=5（P95≈max 附近）；只代表本机实验室对比，不代表生产 P75/FPS/真实 GPU。
- Runs 仍有搜索 INP 桌面 560–720ms（P95 696–1304ms）、runs-1000 单样本 LT 209ms 等未达标项；Jobs 部分场景（search/status-filter）after 中位数高于 baseline，首屏/搜索绝对耗时仍大；JobForm 改善明显但基于 mock/混合数据。不得把整体样本通过当作性能全部达标。
- Jobs/Runs 大列表性能主要使用确定性 mock 数据集（固定延迟/合成任务；runs-5000 是 non-contract fixture），真实生产规模、网络与后端延迟未验证。
- Doris 真实验证仅限隔离 QA database（qa_r4_*，生产表未写入）；生产 HANA/Doris 未验证。
- 真实屏幕阅读器、中文 IME、物理触屏、Safari/Firefox 未验证；390x844 仅视口模拟。
- GitHub Actions 未进 main/未运行（用户明确本轮不改 .github/CI）。
- E2E 本轮由 root 并行组执行真实浏览器脚本，runner 记录只读校验运行；producer 原始 command/started_at/finished_at 保留在各 evidence JSON；perf after 同理（manifest 该条 command/时间为校验运行）。
- 自动 checker warnings / declared_only 字段（如 audit.total/passed 运行时断言计数、perf 脚本统计字段、JSON 级 fingerprint scope warning 等）在 consistency 输出逐项列出，不隐藏也不当作 failure；最终以 checker 输出为准。
- web lint 仍有 170 条 warnings（0 errors；较 round3 的 147 条增加 23 条，主要为测试/历史 any 等非阻断项）；未用 disable 掩盖，下一轮继续清理。
- legacy audit harness 本轮 730/735（5 个 .stat.err 半透明胶囊被启发式误判为内容卡）；该 harness 未纳入 strict evidence，但作为已知失败/误报留档，下一轮应修正 .card/.stat 选择器排除 inline 半透明 badge 后重跑（不能删断言）。

自动风险提示：
- 未验证：真实生产 HANA/Doris（Doris 仅隔离 QA database 验证，非生产）
- 未验证：真实硬件 GPU（headless 软件渲染；gpu_verified=false）
- 未验证：真实用户 P75 性能（实验室单次采样，非 RUM）
- 未验证：真实屏幕阅读器、中文 IME、物理触屏、Safari/Firefox
- 未验证：GitHub Actions 实际运行（workflow 未进 main）
- 未验证：legacy audit harness 的 /jobs .stat.err 半透明徽标误报（audit 未通过 730/735；非 strict evidence）
- evidence 状态统计：passed=15
- warning 对象合计 1（warning 不同于 failure，但已保留在 evidence 明细中，不得隐藏；例如 audit 微标签/性能 INP 诊断等）
- declared_only（无法独立重算，仅声明值）：behavior_regression.legacy_total、behavior_regression.legacy_passed、behavior_regression.audit_checks_total、behavior_regression.audit_checks_passed、behavior_regression.source_stable、behavior_regression.served_stable、behavior_regression.http、behavior_regression.allowlist_hits、capture.cleanup_errors、capture.page_errors、capture.console_errors、doris.total_cases、doris.failed_case_ids、doris.blocked_case_ids、doris.exit_code、jobform_perf_after.expected_scenarios、jobform_perf_after.phase、jobform_perf_after.scenarios、jobform_perf_after.warmup_runs、jobform_perf_after.measured_runs、jobform_perf_after.valid_measured_samples、jobform_perf_after.anomalies、jobform_perf_after.rows、jobform_perf_after.trace_files、jobs_cursor.status、jobs_cursor.data_source、jobs_cursor.mode、jobs_cursor.source_stable、jobs_cursor.served_stable、jobs_cursor.mock_checks、jobs_cursor.real_qa_checks、jobs_cursor.mock_data_source、jobs_cursor.real_qa_data_source、jobs_perf_after.expected_scenarios、jobs_perf_after.phase、jobs_perf_after.scenarios、jobs_perf_after.warmup_runs、jobs_perf_after.measured_runs、jobs_perf_after.valid_measured_samples、jobs_perf_after.anomalies、jobs_perf_after.rows、jobs_perf_after.trace_files、pagination_regression.mode、pagination_regression.source_stable、pagination_regression.served_stable、pagination_regression.mocked_history_checks、pagination_regression.real_legacy_checks、pagination_regression.real_cursor_checks、pagination_regression.real_cursor_all_503_expected_qa、pagination_regression.jobs_parallel_check、runs_virtual_after.measured_samples_total、runs_virtual_after.measured_ok_total、runs_virtual_after.source_stable、runs_virtual_after.served_assets_stable、visual_metrics.route_checks_expected、visual_metrics.routeChecks、visual_metrics.contrastBadTotal、visual_metrics.touchBadTotal、visual_metrics.desktopCompactControls、visual_metrics.h1Missing、visual_metrics.h1Duplicate、visual_metrics.alignMismatch、visual_metrics.overflow、visual_metrics.touchBadMobile、visual_metrics.contrastTop
- CI：status=external_blocked，workflow_in_main=false，actions_run=null

## 12. 下一轮建议

- 继续优化 Runs 搜索交互 INP（尤其桌面 560–720ms）与 runs-1000 LT；评估 Jobs search/status-filter after 回退原因（mock 数据集/渲染/请求路径）并回归优化；扩大 perf 样本量并固定性能机。
- 将 GitHub Actions workflow 以具备 workflow scope 的凭据合入 main 并真实运行一次，补齐 CI 证据链接。
- 在真实生产/预发 HANA+Doris、真实硬件 GPU、真实移动设备/触屏与屏幕阅读器上补做验证；用 RUM 替代实验室单次 P75 结论。
- 继续收敛 JobForm 剩余职责并保持行为测试覆盖；清理 170 条历史/测试 lint warnings。
- 统一 evidence JSON 的 source_fingerprint 排除范围到 docs/audit + data/_testtmp，并让 runs_virtual/perf_trace 脚本输出 exit_code 字段（消除 JSON 级 fingerprint/exit 缺失 warning）。

## 附录 A：源码/脚本/报告行数与字节（自动，total_lines 口径）

| 文件 | total_lines | non_empty_lines（参考） | bytes | sha256 |
|---|---:|---:|---:|---|
| `scripts/build_frontend_evidence_manifest.mjs` | 648 | 610 | 32374 | `1dc9303eecaee29001e2179fcbbf6c8b3ebbd4de026834c1f0d936f50397ee87` |
| `scripts/build_round4_report.mjs` | 586 | 551 | 34982 | `356faff31499011b0da784178985868d528bef1624c067730aed87efabafb526` |
| `scripts/doris_round4_integration.py` | 2321 | 2110 | 106713 | `757aec5c7461e4af6a3d8c00d2d402634691885da288bd43a4c9bf11259321e7` |
| `scripts/frontend_evidence_consistency.mjs` | 1004 | 960 | 67570 | `51159b3b93cb935542ab4947bc5a9d95f676a087190ad254eddeba02fc3ed7a5` |
| `scripts/frontend_jobform_perf_round4.mjs` | 882 | 859 | 48175 | `582d1671d1f439b8692ec582ff75ac937770cdaf2da377666b7972be6c882891` |
| `scripts/frontend_jobs_cursor_round4.mjs` | 1157 | 1119 | 63270 | `fb78654f0e219eec95661ed145c97d2035a63b2f1cf926bb020ce0e3f8a5b6f2` |
| `scripts/frontend_jobs_perf_round4.mjs` | 862 | 834 | 48689 | `057f054ec2f4099d10af2c09420cf7892fde1f01df5917407bc0a02d92c05d9a` |
| `scripts/frontend_perf_round4_lib.mjs` | 402 | 397 | 18176 | `012bd5e8c09400564232e389b2487fdc406e0d1614ef038e25c796e9c525d152` |
| `scripts/frontend_runs_virtual_round4.mjs` | 1324 | 1283 | 81371 | `817e92020f125a7ed32b07b9431de8279e54befa69b036c7499389f3cfca650d` |
| `scripts/lib/evidence-common.mjs` | 1056 | 1005 | 63010 | `d2bda6486bcd8f5d5e7940bdd0c5f15f51a71dcbc778bdf090853f8bda2f9e12` |
| `scripts/round4_check_impl.mjs` | 878 | 842 | 70643 | `271ef5576be8caf48fb7c09688ab5dc36d513fe31b5c07592349ee08c4e00d5a` |
| `scripts/round4_lib.mjs` | 261 | 242 | 12126 | `59335e4078d9e57c3df0a43af678d5808a8a5ee0d62a8841401a446d135ccef7` |
| `scripts/round4_manifest_impl.mjs` | 622 | 598 | 36510 | `06a16f83e1f57a819f9151f2e4bb41f245be288ae8ce91bcc3f969e9add8f1dd` |
| `scripts/round4_run_evidence.mjs` | 552 | 528 | 25793 | `8ea24445bac39bbb2bbf90c5b24e58eceb14deae8fab421b7c0d23d304482383` |
| `web/src/components/jobs/JobForm.vue` | 1533 | 1457 | 65266 | `15846413513db8240b05eabdf6f3b55604eaca2b1b9d6beb691fc9eb29a24af8` |
| `web/src/lib/jobsCursor.ts` | 103 | 96 | 4565 | `671a920ca4b34cfcf3cafeb8ec78d44c84e900f96d53a2ae16219a61a2506ebc` |
| `web/src/lib/jobsList.ts` | 309 | 278 | 12574 | `f178982310e80e77438d9ce56063e87b330316b3b8c28c848492cab615c42163` |
| `web/src/views/Jobs.vue` | 1900 | 1848 | 58660 | `c4ce3668315372040c48a5649dfd5f49fa9ea003dffb3423f9726b72ad87feca` |
| `web/src/views/Runs.vue` | 1533 | 1462 | 79163 | `8caba7134ba0c7d74b65c34794c8a4ca99ce6a28e68ad76c38e1fff93278bf03` |
| `web/src/views/useJobsListModel.ts` | 519 | 475 | 19593 | `8f11ac6700a5766f53f7325c831bffb5a803bb273935a382c9166a89ba7b2a25` |
| `web/src/views/useRunsHistory.ts` | 738 | 683 | 27148 | `555596a6106e00394fea73fb45379fa061b20704962837618e629fd49387110d` |
| `docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md`（本报告自身） | 见 manifest.source_line_counts | — | — | 由 checker 校验 live 值（不进入报告正文表，避免自指） |

## 附录 B：截图（自动遍历目录）

截图合计 **99** 个文件（其中图片 99 个），目录：

- `docs/audit/frontend-review-screenshots-round4-final`：6 个（图片 6；1890598 bytes；tree_sha256 `359044ca2f2749e6d36954f85acf2e46f0a86bde1a9d19ab60d95743e973bf81`）
- `docs/audit/frontend-screenshots-round4-final`：93 个（图片 93；36113413 bytes；tree_sha256 `d0fdae3fe4bfd7e12504b35e0a9a4ab7d19aaa6de8ebcdf466f72c68b6af8fa6`）

## 附录 C：环境与 CI（自动）

- node: `v26.12.1`；npm: `11.21.0`；playwright: `1.60.0-alpha-1774999321000`
- browsers: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`、`Microsoft Edge (Playwright Chromium, headless) 159.0.4402.55`、`chromium 159.0.4402.55`；edge: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`
- os: `{"platform":"win32","type":"Windows_NT","release":"10.0.26100","version":"Windows Server 2025 Datacenter","arch":"x64","cpus":16,"total_memory_mb":49152}`；timezone: `Asia/Shanghai`；locale: `zh-CN`
- per-evidence environment_id：audit_selftest=`env-c040104a7915`(evidence)、behavior_regression=`env-c040104a7915`(evidence)、capture=`env-c040104a7915`(evidence)、doris=`env-d8571a064063`(evidence)、draft_concurrency=`env-f73bff572aae`(evidence)、draft_recovery=`env-f73bff572aae`(evidence)、job_safety=`env-f73bff572aae`(evidence)、jobform_perf_after=`env-046ff2ce34e4`(evidence)、jobs_cursor=`env-c040104a7915`(evidence)、jobs_perf_after=`env-046ff2ce34e4`(evidence)、pagination_regression=`env-c040104a7915`(evidence)、review_checks=`env-f73bff572aae`(evidence)、runs_virtual_after=`env-296a4aeba92a`(evidence)、visual_metrics=`env-f73bff572aae`(evidence)、visual_metrics_selftest=`env-d7db101b4a1a`(evidence)
- CI：status=`external_blocked`，workflow_in_main=`false`，actions_run=`null`，actions_url=`—`；pending 文件：`docs/audit/frontend-quality-ci-pending.yml`（exists=true）；**pending 文件存在 ≠ 已进 main / 已运行**。
- CI note：用户明确本轮不改 .github/CI；workflow 未进 main、Actions 未运行；pending yml 文件存在不等于已运行。
- evidence_all_exit_zero：由 strict checker 按真实 exit_code 计算（manifest 不自证；blocked/skipped 不参与）。

## 附录 E：交付与复核命令

```powershell
node scripts/build_frontend_evidence_manifest.mjs --spec=<spec> --out=docs/audit/frontend-remediation-round4-final.json --evidence-head=<evidence-commit>
node scripts/build_round4_report.mjs --manifest=docs/audit/frontend-remediation-round4-final.json --spec=<spec>
# 重新运行 build_frontend_evidence_manifest.mjs（纳入 report hash + report_claims）
node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round4-final.json --json=docs/audit/frontend-evidence-consistency-round4-final.json
```

> 本报告没有手工统计数字；所有数值可由 `scripts/frontend_evidence_consistency.mjs` 对照 manifest/evidence/runlog/源码重算。

