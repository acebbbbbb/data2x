# DATA2X 前端第七轮整改最终报告（Round 7）

> 本报告由 `scripts/build_round7_report.mjs` 根据 round7 strict manifest（producer/validator 分离）、各 evidence JSON、runlog 与 spec.round7_report 自动生成；
> SHA、producer/validator 命令/exit/时间、证据状态、行数/字节、测试计数、截图数、性能前后值、Mock/real、Doris/audit 状态、环境、CI 等自动区块不得人工改写。
> 叙述性章节来自 spec.report_sections；本轮结构化数据来自 spec.round7_report。修改报告后必须重新运行生成器与 manifest（report hash 绑定）。

- manifest：`docs/audit/frontend-remediation-round7-final.json`（schema `data2x.frontend-evidence-manifest/v3`，mode `round7-strict`）
- code_head `d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd`；evidence_head `de53d232a0c9db47787a34a638bdf5b336220363`；report_commit `d41d9fd557cb2b028119c79df036fffe9947b99a`；branch `main`
- runlog：`docs/audit/frontend-evidence-runlog-round7.json`（sha256 `29a7b92d5f1d02d8dc37ab1ce125695ddbefdfb24e8ff3fc91583847c7042558`；producer_runs=16，validator_runs=16）

## 1. 本轮 code_head / evidence_head / report_commit / branch / source fingerprint（自动）

| 项 | 值 |
|---|---|
| code_head（被测源码 commit） | `d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd` |
| evidence_head（证据 commit；含 evidence/runlog/截图/extra） | `de53d232a0c9db47787a34a638bdf5b336220363` |
| report_commit（首次交付报告/manifest 的 commit） | `d41d9fd557cb2b028119c79df036fffe9947b99a` |
| head_at_generation（manifest 生成时 HEAD） | `0db0de49f4d70b752605ae74b0fab02a03b96e5f`（role=post_evidence_generation_head） |
| branch | `main` |
| source_fingerprint_sha256 | `e87ff99c32032b8ca32a4d8ccd920e91a1d3443bca6c142ab62739a6bd191f87` |
| worktree_clean / source_stable | true / true |
| git_diff_binary_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| untracked_manifest_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| baseline_head（同工作量/文件规模基线） | `e0afd83db2980688ce4e7a524e732b10e809a9d0` |
| report sha256（本报告） | 见 manifest.report（提交后由 checker 校验；报告不自引用自身 hash） |

链关系（strict checker 硬校验）：`code_head → evidence_head → head_at_generation → 当前 HEAD`；`evidence_head → report_commit → 当前 HEAD`（report_commit 的 tree 必须包含本报告）。`head_at_generation` 存在性用 `git cat-file -e <sha>^{commit}`，并要求被 `refs/heads/<branch>` 包含；`--require-remote` 时还要求远端 main 已包含（push 后复核）。证据 commit 之后只允许 `docs/audit/` 变更，否则 stale。

源码绑定说明：worktree_clean/source_fingerprint 来自 producer runlog 在**证据执行时**（`code_head`）采集的 clean state；`docs/audit` 与 `data/_testtmp` 从源码指纹排除（避免证据/报告自指），不得排除源码/测试/配置/生产脚本。

## 2. 代码改动清单与每个改动对应的问题 ID（自动表 + 叙述）

| 文件 | 问题 ID | 修改说明 |
|---|---|---|
| scripts/__tests__/round7-evidence-adapters-selftest.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/__tests__/round7-jobs-inp-adapter-selftest.mjs | R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/__tests__/round7-report-claims-selftest.mjs | R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/build_frontend_evidence_manifest.mjs | R7-05, R7-08 | Round7 性能/回归 harness 与报告工具 |
| scripts/build_round7_report.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/frontend_evidence_consistency.mjs | R7-05, R7-08 | Round7 性能/回归 harness 与报告工具 |
| scripts/frontend_jobs_ime_round7.mjs | R7-01 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/frontend_jobs_inp_round7.mjs | R7-04, R7-05 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/frontend_perf_round7_compare.mjs | R7-02, R7-03, R7-06, R7-07 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/frontend_perf_round7_runs.mjs | R7-02, R7-03, R7-06, R7-07 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/frontend_real_cursor_round7.mjs | R7-06 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/frontend_runs_inp_round7.mjs | R7-02, R7-03, R7-06, R7-07 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/frontend_runs_pipeline_round7.mjs | R7-02, R7-03, R7-06, R7-07 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/lib/evidence-common.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/lib/perf-round7-lib.mjs | R7-02, R7-03, R7-06, R7-07 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/round7_check_impl.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/round7_lib.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/round7_manifest_impl.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/round7_mock_signals.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/round7_report_claims.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/round7_run_evidence.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| scripts/round7_validate_evidence.mjs | R7-05, R7-08 | Round7 evidence/adapter/report/checker 工具（R7-05 状态建模与严格闭环） |
| web/src/components/jobs/JobsSearchBox.vue | R7-01, R7-04 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/components/jobs/__tests__/JobsSearchBox.test.ts | R7-01, R7-04 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/components/runs/RunsHistoryVirtualList.vue | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/__tests__/jobsVirtualList.test.ts | R7-01, R7-08 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/__tests__/node-gc-shims.d.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/__tests__/rendererTier.test.ts | R7-04, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/__tests__/runsPipeline.test.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/__tests__/virtualListFenwick.test.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/rendererTier.ts | R7-04, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/runsPipeline.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/lib/virtualList.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/main.ts | R7-04, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/views/Runs.vue | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/views/__tests__/useRunsHistory.test.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |
| web/src/views/useRunsHistory.ts | R7-02, R7-03, R7-07 | 产品/测试改动（Round7 前端性能/IME/内存/Fenwick 整改） |

改动清单由 `git diff <baseline>..<Round7 code_head>` 自动列出（非 docs/audit 文件）；每文件对应问题 ID/说明见表。R7-05 evidence 工具与 Round7 report/checker 也列入本轮改动。

## 3. Round7 逐项问题清单（ID / 严重级别 / 文件行号 / 根因 / 修复方案 / owner / 状态）



| ID | 严重 | 文件/行号 | 根因 | 修复方案 | owner | 状态 | 说明 |
|---|---|---|---|---|---|---|---|
| R7-01 | P1 | web/src/components/jobs/JobsSearchBox.vue; JobsSearchBox.test.ts; useJobsListModel.ts | 组件 onInput 每次立即 emit；无 compositionstart/compositionend/isComposing/keyCode229 门控，组合态 Enter/Escape 会误 commit/clear；旧测试未覆盖 IME | 组件内 composing 状态；组合态只更新本地输入；compositionend 后最终文本单次提交并处理伴随 input 去重；Enter/Escape 在 composing/isComposing/keyCode229 不触发应用层 commit/clear、不阻断 IME；真实浏览器 composition 事件测试 | pagination-web | 已修复（IME after 全过） | after 22/22 checks; baseline 13/21 |
| R7-02 | P1 | web/src/lib/virtualList.ts; web/src/components/runs/RunsHistoryVirtualList.vue; virtualListR6.test.ts; RunsHistoryVirtualListR6.test.ts | applyHeights → minChanged → rebuildOffsets(minChanged) 从最早变化项重建整个 offsets 后缀，长列表滚动/逐批测量存在高成本风险；诊断缺真实节点访问计数 | Fenwick Tree/等价前缀结构维护 heights/offsets：单条 O(log N)、批量 O(k log N)；保留 offsetAt/indexAtOffset/scrollTopForIndex/append/reset/truncate 语义与锚点/sticky/展开/键盘；新增真实 nodes visited/updated/rebuilds/suffix 计数；oracle 对照 + 1k/5k/10k/25k 测试 | runs-fenwick | 已实现/已测（Fenwick 动态计数 lastHeight/lastStructure rebuilds=0、legacy.suffixRebuilds=0；oracle/fenwick 测试通过）；G4 仍未 MET（baseline 7/8 缺 25k@50 + pipeline after exit1 harness 口径 bug，见 §9） | 动态计数来自 pipeline after final.offsetDiag（8 场景）；harness raw checks 保留原样，不改 checks。 |
| R7-03 | P1 | web/src/lib/runsPipeline.ts; virtualList.ts; RunsHistoryVirtualList.vue; RunsHistoryVirtualListR6.test.ts; runsPipeline.test.ts; useRunsHistory.test.ts | Runs 5k/10k desktop heap +43.3%/+37.2%、mobile 10k +23.3%；session/component/VirtualListModel 重复保存 items/groups/entries/rowKeys/多个 Map 与 row view/getter/measured 缓存 | 数据所有权收敛（唯一权威索引、必要复制给成本理由）；groups[].items 轻量 metadata（先搜全仓使用点）；row view/getter 轻量化；measured 仅保留偏离 estimate 值并验证 append/reset 不跳行；生命周期/有界性测试；输出 heap/measuredKeyCount/entries/rowViews/Map/DOM 拆解 | perf-trace | 部分完成（heap 全降；LongTask/帧间隔/load 部分退化，G3=NOT_MET） | 内存对比见 §8；是否收敛以本轮 baseline/after 为准 heap：desktop 5k -26.4%、10k -15.0%；mobile 5k -30.8%、10k -11.7%；但 5k desktop load/LT、1k desktop load/LT、5k mobile gap max/LT total 退化 → 未全达。 |
| R7-04 | P1 | web/src/components/jobs/JobsSearchBox.vue; JobsVirtualList.vue; Jobs.vue; useJobsListModel.ts; 相关 Jobs tests | Jobs B INP 五类全部 NOT_MET（0/5）；各交互 presentation/processing/LongTask 根因不同（submit→fetch→Vue patch→paint；load-more/status/reset/rapid 各自入口）；不能只归因输入框局部或环境；R7 presentation 实验矩阵定位：App-shell backdrop-filter/glass in SwiftShader is dominant: ?flat=1 reduces load-more/reset median 1272/952→224/280ms; ?lite=1→208/232ms; Viz top-level RunTask default 1137ms → flat 137ms (-88%) / lite 57ms (-95%); post-mount backdrop-filter:none CSS only 617ms (glass pseudo/background remain); transition/animation off 793ms, shadow/filter off and Jobs contain/layer do not help. | 逐交互读 EventTiming/LongTask/trace/render/API 分段，按根因分别优化（presentation/SwiftShader 可消除前端成本与剩余环境限制分开）；保持 debounce/Abort/generation/旧列表/URL 语义；不降数据/不降阈值/不重标 PASS；系统级修复：App-level software-renderer auto fallback: rendererTier.ts classifies SwiftShader/llvmpipe/Software/Basic Render Driver/Software Rasterizer and adds flat+lite before mount (real GPU keeps glass; ?flat=0/?lite=0 force off). | pagination-web | 进行中/待最终证据 | after evidence_validation_status=passed; target_verdict=NOT_MET; PASS=2/5；presentation small-sample 剩余：Even flat/lite small-sample medians 208–280ms, LongTask 204–341ms >200 in SwiftShader → after full n=20 may remain NOT_MET; report honestly. |
| R7-05 | P2 | scripts/lib/evidence-common.mjs; scripts/round7_validate_evidence.mjs; scripts/__tests__/round7-*.mjs | R6 jobs_inp adapter 把 interactions[].verdict != PASS 计入 failed，导致合法完整测量 target NOT_MET 的 evidence validator 报 summary-failed（producer exit0/status measured 却被判无效） | 三态建模 producer_failed / measurement_incomplete / target_not_met；evidence validation 与 target verdict 分离；完整测量 target NOT_MET → validation passed 且 target 仍 NOT_MET；NOT_MEASURED/样本不足/非零 exit/结构损坏 fail；正向/负向单测；报告双状态显示 | evidence-consistency | 已修复（R7-05 单测 48/0 + Runs INP/Jobs IME 10/0；Round7 Jobs INP strict evidence 由本报告 §4/§11 验证） | Round7 report 同时显示 evidence_validation_status 与 target_verdict；不得互相覆盖 |
| R7-06 | P2 | scripts/frontend_runs_inp_round7.mjs; frontend_runs_pipeline_round7.mjs; frontend_real_cursor_round7.mjs; frontend_perf_round7_*.mjs | R6 Runs INP 未复测；25k@50 browser pipeline 缺失（仅 unit-only）；无非 mock 真实后端 cursor 集成 | Runs 关键交互独立 INP n≥20 本轮复测；8/8 combos（25k@50+100）完整 browser pipeline；真实后端 cursor 集成（分页顺序/重复 key/过期/Abort/筛选切换/旧响应隔离）；mock/QA/真实后端分开标记 | perf-jank + pagination-rust | 未完成/部分完成（见 §6/§9/§13） | Runs INP target=NOT_MET; pipeline=8/8; real_cursor=PASS |
| R7-07 | P1 | web/src/components/runs/RunsHistoryVirtualList.vue; virtualList.ts; runsPipeline.ts; perf round7 runs/memory | 390×844 下 R6 观察到 Runs 1000 LT total +122.6%、script +180%、gap P95 +154.5%、load +79%、10k heap +23.3% 等；headless 视口模拟非真机触屏 | 基于 R7-02 Fenwick 重新测量；覆盖首次加载/滚动/加载更多/展开/快速反向/连续筛选重置；real wheel 与旧 rAF probe 分开报告；无真机时明确未验证 | perf-trace + perf-jank | 未达/部分回归（G3=NOT_MET；见 §7/§8） | 390×844 viewport emulation（非真机）：heap 全降；5k mobile load +13.4%、gap max +201.9%、LT total +7.1%，10k mobile LT max +10.6%；flow 仅 after（baseline 缺）。 |
| R7-08 | P2 | .github/workflows/*; docs/audit/round7-ci-run.*; round7-warnings-disposition.*; round7-env-verification-plan.md; staging assessment | R6 GitHub Actions 未运行（external_blocked）；Web check 203 warnings、audit 76 warnings 未逐项分类；缺 staging/真实 GPU/IME/读屏/Safari/Firefox 验证计划 | workflow 纳入 main 并实际执行记录 run id/结论/失败日志；warnings 按规则/文件/新增历史/可修复/例外/owner/期限 disposition；staging/真实后端评估与 blocked/未验证计划；真实环境未验证项如实列明 | large-split + audit-infra + lead | CI 未成功/未运行（blocked，如实）；warnings disposition 已产出；真实环境/生产/staging 见 §14 | CI 状态见 §14 |

## 4. Jobs B INP（baseline / after；evidence_validation_status 与 target_verdict 分离）

R7-05 口径：Jobs INP evidence 的 `evidence_validation_status` 与 `target_verdict` 分开。producer exit0、每次交互 n_valid≥required n（20）、interactionId 覆盖完整且 inp/longtask 字段齐备 → 测量完整；**即使五类交互目标均 NOT_MET，evidence validation 仍为 passed**，target_verdict 仍必须如实为 NOT_MET。NOT_MEASURED、n_valid<20、字段缺失 → `measurement_incomplete`（evidence validation failed）；非零 exit/status=failed/结构损坏 → `producer_failed`。
Round7 Jobs INP after：evidence_validation_status=passed，evidence_validation_state=target_not_met，target_verdict=NOT_MET，target PASS=2/5，measured_complete=5/5，required_n=20；baseline：target_verdict=NOT_MET，evidence_validation_status=passed。
R7-04 要求逐个交互给根因，不能统一“减少重渲染”；每交互原始 EventTiming/LongTask/trace/render/API 分段与根因/已消除项/剩余环境限制见 `docs/audit/frontend-jobs-inp-round7-*` 与 notes；本报告 §13 列未达/覆盖缺口。
Presentation 成本归因（诊断矩阵，small n=3/cell）：primary=App-shell backdrop-filter/glass in SwiftShader is dominant: ?flat=1 reduces load-more/reset median 1272/952→224/280ms; ?lite=1→208/232ms; Viz top-level RunTask default 1137ms → flat 137ms (-88%) / lite 57ms (-95%); post-mount backdrop-filter:none CSS only 617ms (glass pseudo/background remain); transition/animation off 793ms, shadow/filter off and Jobs contain/layer do not help.；system_fix=App-level software-renderer auto fallback: rendererTier.ts classifies SwiftShader/llvmpipe/Software/Basic Render Driver/Software Rasterizer and adds flat+lite before mount (real GPU keeps glass; ?flat=0/?lite=0 force off).；remaining=Even flat/lite small-sample medians 208–280ms, LongTask 204–341ms >200 in SwiftShader → after full n=20 may remain NOT_MET; report honestly.

| 变体 | evidence_validation_status | evidence_validation_state | target_verdict | target PASS/total | measured complete | required n | producer exit | 说明 |
|---|---|---|---|---|---|---|---|---|
| after | passed | target_not_met | NOT_MET | 2/5 | 5/5 | 20 | 0 | quiet n_interactions=5; complete |
| baseline | passed | target_not_met | NOT_MET | 0/5 | 5/5 | 20 | 0 | quiet n_interactions=5; complete |

| 变体 | 交互 | n_valid / n_req | INP median ms | INP P75 ms | INP P95 ms | INP max ms | LongTask max ms | 有效 interactionId | verdict | evidence_validation_status | target_verdict | 备注 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| after | load-more | 20/20 | 48 | 120 | 192 | 240 | 159 | 20 | PASS | passed | NOT_MET | n_valid=20/20; onINP median=48 p95=192; debounce median=null; API wait median=16.75; invalid=0 |
| after | search | 20/20 | 80 | 136 | 488 | 560 | 486 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=80 p95=488; debounce median=242.65; API wait median=22.8; invalid=0 |
| after | status-filter | 20/20 | 172 | 240 | 352 | 408 | 382 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=172 p95=352; debounce median=null; API wait median=179.75; invalid=0 |
| after | reset | 20/20 | 48 | 56 | 192 | 208 | 169 | 20 | PASS | passed | NOT_MET | n_valid=20/20; onINP median=48 p95=192; debounce median=null; API wait median=24.95; invalid=0 |
| after | rapid-repeated-input | 20/20 | 108 | 200 | 312 | 504 | 401 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=108 p95=312; debounce median=242.8; API wait median=26.05; invalid=0 |
| baseline | load-more | 20/21 | 644 | 688 | 760 | 824 | 213 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/21; onINP median=648 p95=824; debounce median=null; API wait median=112.5; invalid=1 |
| baseline | search | 20/20 | 468 | 704 | 896 | 976 | 428 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=468 p95=896; debounce median=243.4; API wait median=25.75; invalid=0 |
| baseline | status-filter | 20/21 | 464 | 592 | 960 | 1360 | 274 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/21; onINP median=456 p95=960; debounce median=null; API wait median=151.9; invalid=1 |
| baseline | reset | 20/23 | 500 | 648 | 1000 | 1008 | 319 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/23; onINP median=500 p95=1000; debounce median=null; API wait median=129.35; invalid=3 |
| baseline | rapid-repeated-input | 20/20 | 336 | 520 | 1120 | 1600 | 230 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=336 p95=1120; debounce median=242.7; API wait median=24.25; invalid=0 |

**Jobs INP 双状态口径（R7-05）**：evidence_validation_status=`passed` 与 target_verdict=`NOT_MET` 分开显示；**证据有效 ≠ 目标达标**。合法完整测量（producer exit0、n_valid≥required）即使 target NOT_MET 也允许 evidence validator passed，但 target verdict 仍必须写 NOT_MET；样本不足/NOT_MEASURED 必须是 measurement_incomplete（evidence validation failed），不写成 valid。

#### R7-04 Jobs presentation 成本归因（诊断矩阵，非 n=20 目标证据；small-sample n=3/cell）

- primary：App-shell backdrop-filter/glass in SwiftShader is dominant: ?flat=1 reduces load-more/reset median 1272/952→224/280ms; ?lite=1→208/232ms; Viz top-level RunTask default 1137ms → flat 137ms (-88%) / lite 57ms (-95%); post-mount backdrop-filter:none CSS only 617ms (glass pseudo/background remain); transition/animation off 793ms, shadow/filter off and Jobs contain/layer do not help.
- jobs_scoped：No evidence that Jobs-scoped CSS/layer changes can remove the dominant cost; do not add unhelpful contain/layer/remove-animation changes.
- system_fix：App-level software-renderer auto fallback: rendererTier.ts classifies SwiftShader/llvmpipe/Software/Basic Render Driver/Software Rasterizer and adds flat+lite before mount (real GPU keeps glass; ?flat=0/?lite=0 force off).
- remaining：Even flat/lite small-sample medians 208–280ms, LongTask 204–341ms >200 in SwiftShader → after full n=20 may remain NOT_MET; report honestly.

| variant | interaction | n | INP median | INP P95 | pre median | proc median | LongTask max | LoAF max |
|---|---|---|---|---|---|---|---|---|
| default | load-more | 3 | 1272 | 1752 | 1265.5 | 1.5 | 161 | 723.2 |
| default | reset | 3 | 952 | 952 | 948.6 | 0.9 | 178 | 684.1 |
| flat | load-more | 3 | 224 | 336 | 217.7 | 1.1 | 257 | 363.9 |
| flat | reset | 3 | 280 | 304 | 276.5 | 0.9 | 253 | 453.1 |
| lite | load-more | 3 | 208 | 256 | 203.1 | 1 | 341 | 459.7 |
| lite | reset | 3 | 232 | 432 | 228 | 0.9 | 204 | 259.6 |
| backdrop_off | load-more | 3 | 368 | 456 | 364.2 | 0.9 | 188 | 473.6 |
| backdrop_off | reset | 3 | 848 | 904 | 844 | 0.9 | 0 | 691.3 |
| transition_off | load-more | 3 | 1400 | 1568 | 1330.2 | 1.4 | 244 | 784.1 |
| transition_off | reset | 3 | 672 | 1128 | 669 | 0.8 | 115 | 588.3 |
| shadow_filter_off | load-more | 3 | 1208 | 2408 | 1199 | 0.9 | 475 | 1117 |
| shadow_filter_off | reset | 3 | 1160 | 1584 | 1156.3 | 0.9 | 206 | 827.6 |
| contain_layer | load-more | 3 | 1608 | 1608 | 1602.4 | 1.4 | 261 | 788 |
| contain_layer | reset | 3 | 1232 | 1592 | 1228.2 | 1 | 254 | 704.9 |
| flat_transition_off | load-more | 3 | 208 | 744 | 204.6 | 1 | 470 | 480.9 |
| flat_transition_off | reset | 3 | 352 | 368 | 343.9 | 0.9 | 331 | 432.5 |

## 5. R7-01 Jobs 搜索中文 IME composition 正确性（真实浏览器 composition 事件）

R7-01 必须以真实浏览器 composition 事件（如 CDP Input.imeSetComposition / compositionstart/update/end）验证，不得只用 setValue/普通输入；覆盖：组合中间态不向父级 emit 应用查询值、组合态 Enter 不 commit、组合态 Escape 不 clear、compositionend 后最终文本只应用一次、之后普通 Enter 可 commit、外部 props 回填/reset 不破坏正在编辑输入/焦点，且 240ms debounce/URL 语义保持。
Round7 IME after：22/22 checks passed（failed=0），verdict=PASS，exit_code=0；baseline：13/21 checks，verdict=FAIL。

| 变体 | checks passed/total | failed | verdict | exit_code | evidence_validation_status | 说明 |
|---|---|---|---|---|---|---|
| after | 22/22 | 0 | PASS | 0 | passed | cases=4; data_source=real |
| baseline | 13/21 | 8 | FAIL | 0 | failed | cases=4; data_source={"kind":"real_qa_readonly","base":"http://127.0.0.1:62409","note":"QA 18877 真实 / |

| 变体 | case | check | ok | 说明 |
|---|---|---|---|---|
| after | composition_intermediate_no_query_and_final_once | no_query_during_composition | PASS |  |
| after | composition_intermediate_no_query_and_final_once | composition_events_seen_mid | PASS |  |
| after | composition_intermediate_no_query_and_final_once | composition_end_seen | PASS |  |
| after | composition_intermediate_no_query_and_final_once | final_text_in_input | PASS |  |
| after | composition_intermediate_no_query_and_final_once | final_text_single_emit | PASS |  |
| after | composition_intermediate_no_query_and_final_once | final_url_q | PASS |  |
| after | composition_intermediate_no_query_and_final_once | no_duplicate_final_request | PASS |  |
| after | composition_intermediate_no_query_and_final_once | plain_enter_commits | PASS |  |
| after | composition_intermediate_no_query_and_final_once | plain_enter_immediate | PASS |  |
| after | escape_during_composition_does_not_clear | escape_cancelled_composition | PASS |  |
| after | escape_during_composition_does_not_clear | input_preserved | PASS |  |
| after | escape_during_composition_does_not_clear | url_q_preserved | PASS |  |
| after | escape_during_composition_does_not_clear | no_clear_request_without_keyword | PASS |  |
| after | enter_during_composition_commits_ime_not_stale_app_query | composition_end_after_enter | PASS |  |
| after | enter_during_composition_commits_ime_not_stale_app_query | no_stale_intermediate_query | PASS |  |
| after | enter_during_composition_commits_ime_not_stale_app_query | no_premature_request_before_compositionend | PASS |  |
| after | enter_during_composition_commits_ime_not_stale_app_query | final_url_matches_final_text_or_empty | PASS |  |
| after | enter_during_composition_commits_ime_not_stale_app_query | request_not_before_compositionend | PASS |  |
| after | normal_clear_backfill_reset | url_backfill_value | PASS |  |
| after | normal_clear_backfill_reset | debounce_applied_input_kept | PASS |  |
| after | normal_clear_backfill_reset | clear_button_clears | PASS |  |
| after | normal_clear_backfill_reset | reset_clears_status | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | no_query_during_composition | FAIL |  |
| baseline | composition_intermediate_no_query_and_final_once | composition_events_seen_mid | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | composition_end_seen | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | final_text_in_input | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | final_text_single_emit | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | final_url_q | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | no_duplicate_final_request | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | plain_enter_commits | PASS |  |
| baseline | composition_intermediate_no_query_and_final_once | plain_enter_immediate | PASS |  |
| baseline | escape_during_composition_does_not_clear | escape_cancelled_composition | FAIL |  |
| baseline | escape_during_composition_does_not_clear | input_preserved | FAIL |  |
| baseline | escape_during_composition_does_not_clear | url_q_preserved | FAIL |  |
| baseline | escape_during_composition_does_not_clear | no_clear_request_without_keyword | FAIL |  |
| baseline | enter_during_composition_commits_ime_not_stale_app_query | composition_end_after_enter | FAIL |  |
| baseline | enter_during_composition_commits_ime_not_stale_app_query | no_stale_intermediate_query | FAIL |  |
| baseline | enter_during_composition_commits_ime_not_stale_app_query | no_premature_request_before_compositionend | FAIL |  |
| baseline | enter_during_composition_commits_ime_not_stale_app_query | final_url_matches_final_text_or_empty | PASS |  |
| baseline | normal_clear_backfill_reset | url_backfill_value | PASS |  |
| baseline | normal_clear_backfill_reset | debounce_applied_input_kept | PASS |  |
| baseline | normal_clear_backfill_reset | clear_button_clears | PASS |  |
| baseline | normal_clear_backfill_reset | reset_clears_status | PASS |  |

## 6. Runs 关键交互 INP（本轮 n≥20 baseline / after；evidence validation 与 target verdict 分离）

R7-06 要求 Runs search/status/reset/load-more 等关键交互本轮独立 INP n≥20（真实 pointer/keyboard、独立 context、EventTiming interactionId 覆盖）；Round5/Round6 历史 Runs INP 不可替代本轮复测。证据状态同样区分 evidence validation 与 target verdict：完整 n≥20 测量但目标未达 → evidence validation passed 且 target NOT_MET；n_valid<20/NOT_MEASURED → measurement_incomplete fail。
Round7 Runs INP after：evidence_validation_status=passed，target_verdict=NOT_MET，PASS=4/5，measured_complete=5/5；baseline：target_verdict=NOT_MET。

| 变体 | evidence_validation_status | evidence_validation_state | target_verdict | target PASS/total | measured complete | required n | producer exit | 说明 |
|---|---|---|---|---|---|---|---|---|
| after | passed | target_not_met | NOT_MET | 4/5 | 5/5 | 20 | 0 | complete |
| baseline | passed | target_not_met | NOT_MET | 0/5 | 5/5 | 20 | 0 | complete |

| 变体 | 交互 | n_valid / n_req | INP median ms | INP P75 ms | INP P95 ms | INP max ms | LongTask max ms | 有效 interactionId | verdict | evidence_validation_status | target_verdict | 备注 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| after | search | 20/20 | 16 | 192 | 512 | 584 | 244 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=20 p95=512; e2e median=1082; typing median=472; API wait median=340.5 |
| after | status-filter | 20/20 | 16 | 16 | 24 | 24 | 55 | 20 | PASS | passed | NOT_MET | n_valid=20/20; onINP median=16 p95=24; e2e median=311; typing median=null; API wait median=238 |
| after | reset | 20/20 | 40 | 48 | 48 | 56 | 166 | 20 | PASS | passed | NOT_MET | n_valid=20/20; onINP median=40 p95=56; e2e median=261.5; typing median=null; API wait median=223 |
| after | load-more | 20/20 | 24 | 80 | 192 | 248 | 0 | 20 | PASS | passed | NOT_MET | n_valid=20/20; onINP median=24 p95=192; e2e median=524.5; typing median=null; API wait median=314.5 |
| after | rapid-repeated-input | 20/20 | 16 | 16 | 16 | 24 | 0 | 20 | PASS | passed | NOT_MET | n_valid=20/20; onINP median=16 p95=24; e2e median=644; typing median=159.5; API wait median=255.5 |
| baseline | search | 20/20 | 120 | 224 | 608 | 1120 | 229 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=180 p95=608; e2e median=1200.5; typing median=388.5; API wait median=310.5 |
| baseline | status-filter | 20/20 | 72 | 128 | 424 | 496 | 211 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=72 p95=424; e2e median=354; typing median=null; API wait median=276.5 |
| baseline | reset | 20/20 | 100 | 400 | 608 | 648 | 182 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=192 p95=608; e2e median=435; typing median=null; API wait median=342 |
| baseline | load-more | 20/20 | 120 | 224 | 440 | 576 | 333 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=120 p95=440; e2e median=425.5; typing median=null; API wait median=291.5 |
| baseline | rapid-repeated-input | 20/20 | 72 | 136 | 848 | 1280 | 160 | 20 | NOT_MET | passed | NOT_MET | n_valid=20/20; onINP median=72 p95=848; e2e median=694.5; typing median=164.5; API wait median=278 |

Runs INP 分段（Event Timing / inputDelay / processing / presentation / API / render / layout / paint；median/P95/max）：

| 分段 | median ms | P95 ms | max ms | 说明 |
|---|---|---|---|---|
| search: inputDelay | 0.5 | 20.6 | 244.4 | after 交互分段（median/P95/max） |
| search: processing | 0.7 | 1 | 1.1 | after 交互分段（median/P95/max） |
| search: presentation | 15 | 496.9 | 573.1 | after 交互分段（median/P95/max） |
| search: typing | 472 | 1277 | 1530 | after 交互分段（median/P95/max） |
| search: pre-api/debounce | 208 | 251 | 463 | after 交互分段（median/P95/max） |
| search: first-call-delay | 590.5 | 1073 | 1253 | after 交互分段（median/P95/max） |
| search: API wait | 340.5 | 645 | 694 | after 交互分段（median/P95/max） |
| status-filter: inputDelay | 2.1 | 2.6 | 2.7 | after 交互分段（median/P95/max） |
| status-filter: processing | 1.1 | 1.4 | 1.6 | after 交互分段（median/P95/max） |
| status-filter: presentation | 12.9 | 21 | 21.1 | after 交互分段（median/P95/max） |
| status-filter: pre-api/debounce | 0 | 0 | 0 | after 交互分段（median/P95/max） |
| status-filter: first-call-delay | 68.5 | 74 | 513 | after 交互分段（median/P95/max） |
| status-filter: API wait | 238 | 477 | 561 | after 交互分段（median/P95/max） |
| reset: inputDelay | 1 | 1.2 | 1.4 | after 交互分段（median/P95/max） |
| reset: processing | 0.7 | 0.9 | 1.1 | after 交互分段（median/P95/max） |
| reset: presentation | 38.3 | 46.4 | 53.7 | after 交互分段（median/P95/max） |
| reset: pre-api/debounce | 0 | 0 | 0 | after 交互分段（median/P95/max） |
| reset: first-call-delay | 37.5 | 51 | 121 | after 交互分段（median/P95/max） |
| reset: API wait | 223 | 473 | 503 | after 交互分段（median/P95/max） |
| load-more: inputDelay | 2.6 | 3.1 | 3.4 | after 交互分段（median/P95/max） |
| load-more: processing | 1 | 1.1 | 1.3 | after 交互分段（median/P95/max） |
| load-more: presentation | 20.7 | 188.1 | 244.6 | after 交互分段（median/P95/max） |
| load-more: pre-api/debounce | 0 | 0 | 0 | after 交互分段（median/P95/max） |
| load-more: first-call-delay | 105.5 | 535 | 562 | after 交互分段（median/P95/max） |
| load-more: API wait | 314.5 | 641 | 843 | after 交互分段（median/P95/max） |
| rapid-repeated-input: inputDelay | 0.4 | 0.5 | 1.3 | after 交互分段（median/P95/max） |
| rapid-repeated-input: processing | 0.7 | 0.8 | 0.8 | after 交互分段（median/P95/max） |
| rapid-repeated-input: presentation | 15 | 15.1 | 21.9 | after 交互分段（median/P95/max） |
| rapid-repeated-input: typing | 159.5 | 164 | 168 | after 交互分段（median/P95/max） |
| rapid-repeated-input: pre-api/debounce | 229 | 230 | 232 | after 交互分段（median/P95/max） |
| rapid-repeated-input: first-call-delay | 389.5 | 394 | 396 | after 交互分段（median/P95/max） |
| rapid-repeated-input: API wait | 255.5 | 412 | 580 | after 交互分段（median/P95/max） |

## 7. Runs mobile 390×844 专项回归（首次加载/滚动/加载更多/展开/快速反向/连续筛选重置；real wheel 与旧 rAF probe 分开）

R7-07：390×844 视口为 headless + 鼠标/键盘模拟，不是真实 Android/iOS 触屏；无真机时明确标真实移动设备未验证。real wheel/pointer/keyboard E2E 与旧 JS rAF probe 分开报告，不能混用指标。覆盖首次加载、滚动、加载更多、展开详情、快速反向滚动、连续筛选/重置。
已提取 56 条移动端数据（见 §7 表；原始 samples/traces 在 perf round7 JSON）；targets/回归 disposition 以 frontend-perf-round7-comparison.json 为准。
**G3 实测判定（保守 NOT_MET）**：heap 全部下降：desktop 1k/5k/10k 8.30→7.04 (-15.2%) / 18.03→13.27 (-26.4%) / 23.68→20.13 (-15.0%)；mobile 6.79→5.72 (-15.8%) / 18.52→12.82 (-30.8%) / 23.62→20.86 (-11.7%)；25k after 28.78MB desktop / 28.81MB mobile（baseline 未采，无 Δ）。 但存在退化：runs-a-loaded-5000-desktop load_ms: 1796→3212 (+78.8%)；runs-a-loaded-5000-desktop trace_long_task_total_ms: 2049.79→3064.88 (+49.5%)；runs-a-loaded-5000-desktop trace_long_task_max_ms: 497.66→764.62 (+53.6%)；runs-a-loaded-5000-mobile load_ms: 1153→1307 (+13.4%)；runs-a-loaded-5000-mobile scroll_frame_gap_p95_ms: 18→19.75 (+9.7%)；runs-a-loaded-5000-mobile scroll_frame_gap_max_ms: 26.8→80.9 (+201.9%)；runs-a-loaded-5000-mobile trace_long_task_total_ms: 714.75→765.21 (+7.1%)；runs-a-loaded-10000-mobile trace_long_task_max_ms: 367.18→406 (+10.6%)。flow baseline 未采（baseline 仅 6 个 loaded 场景复用 R6 after；missing_scenarios=4：25k desktop/mobile + flow desktop/mobile）→ flow 只有 after 值（desktop load 1520.5/load-more 418/expand 173/rapid 517/filter 285.5/reset 320.5；mobile load 1059.5/load-more 515.5/expand 116/rapid 552/filter 369.5/reset 289）；无 baseline 不做 Δ 结论。 口径：G3 判 NOT_MET（保守）：虽然 5k/10k desktop+mobile heap 全部下降（-11.7%~-30.8%，结构计数有界），但 5k desktop load +78.8%、LT total +49.5%、LT max +53.6%；1k desktop load +66.7%、LT total +52.4%、LT max +95.5%；5k mobile gap max +201.9%、LT total +7.1%、load +13.4%；10k mobile LT max +10.6%；frame gap/LongTask 仍有同量级/更高值（baseline 复用 R6 after 6 场景、n=10 小样本、trace 归因字段 after 有 null；不能据此写“退化已消除”）。flow/25k baseline 缺失，不作达标结论。

| 场景 | 方法（real-wheel / old-rAF-probe / load 等） | 指标 | baseline | after | Δ% | 说明 |
|---|---|---|---|---|---|---|
| runs-a-loaded-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | load_ms | 1473 | 1032.5 | -29.9 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_phase_ms | — | 1374 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_median_ms | 16.65 | 16.65 | 0 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_p95_ms | 109.2 | 57.2 | -47.6 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_max_ms | 153.8 | 150.2 | -2.3 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_blank_frames | 0 | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_max_consecutive_blank_frames | 0 | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | trace 归因 | trace_long_task_total_ms | 1277.06 | 668.04 | -47.7 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | trace 归因 | trace_long_task_max_ms | 320.05 | 334.21 | 4.4 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | trace 归因 | trace_script_self_ms | 642.73 | — | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-1000-mobile | trace 归因 | trace_style_layout_self_ms | 282.04 | — | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | real-wheel/keyboard/load（真实 Playwright） | load_ms | 1153 | 1307 | 13.4 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_phase_ms | — | 1305.5 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_median_ms | 16.65 | 16.65 | 0 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_p95_ms | 18 | 19.75 | 9.7 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_max_ms | 26.8 | 80.9 | 201.9 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_blank_frames | 0 | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_max_consecutive_blank_frames | 0 | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | trace 归因 | trace_long_task_total_ms | 714.75 | 765.21 | 7.1 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | trace 归因 | trace_long_task_max_ms | 336.28 | 325.98 | -3.1 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | trace 归因 | trace_script_self_ms | 409.77 | — | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-5000-mobile | trace 归因 | trace_style_layout_self_ms | 410.27 | — | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | real-wheel/keyboard/load（真实 Playwright） | load_ms | 1551 | 1364 | -12.1 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_phase_ms | — | 1071 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_median_ms | 16.7 | 16.65 | -0.3 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_p95_ms | 25.5 | 19.85 | -22.2 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_max_ms | 53.9 | 49.75 | -7.7 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_blank_frames | 0 | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_max_consecutive_blank_frames | 0 | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | trace 归因 | trace_long_task_total_ms | 1470.47 | 858.91 | -41.6 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | trace 归因 | trace_long_task_max_ms | 367.18 | 406 | 10.6 | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | trace 归因 | trace_script_self_ms | 882.83 | — | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-10000-mobile | trace 归因 | trace_style_layout_self_ms | 259.32 | — | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | real-wheel/keyboard/load（真实 Playwright） | load_ms | — | 2684.5 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_phase_ms | — | 528.5 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_median_ms | — | 16.5 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_p95_ms | — | 53.8 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_max_ms | — | 53.8 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_blank_frames | — | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_max_consecutive_blank_frames | — | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | trace 归因 | trace_long_task_total_ms | — | 1872.58 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-a-loaded-25000-mobile | trace 归因 | trace_long_task_max_ms | — | 967.67 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | load_ms | — | 1059.5 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_phase_ms | — | 1662 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | load_more_ms | — | 515.5 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | expand_ms | — | 116 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | rapid_reverse_ms | — | 552 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | filter_ms | — | 369.5 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | reset_ms | — | 289 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_median_ms | — | 16.8 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_p95_ms | — | 65.7 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_frame_gap_max_ms | — | 181.85 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_blank_frames | — | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | real-wheel/keyboard/load（真实 Playwright） | scroll_max_consecutive_blank_frames | — | 0 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | trace 归因 | trace_long_task_total_ms | — | 813.69 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |
| runs-b-flow-1000-mobile | trace 归因 | trace_long_task_max_ms | — | 280.44 | — | 390×844 viewport emulation（headless SwiftShader；非真机/非物理触屏） |

## 8. Runs memory（1k / 5k / 10k / 25k heap、measuredKeyCount、entries/rowViews/Map size、DOM nodes、生命周期）

R7-03：不得只报总 heap；需 1k/5k/10k/25k 的 heap、measuredKeyCount、entries、rowViews、Map size、DOM nodes 与生命周期（query reset / repeated query / append / collapse-expand / unmount）证据。R6 回归值（5k desktop 16.93→24.26MB +43.3%；10k desktop 22.3→30.6MB +37.2%；10k mobile 22.23→27.41MB +23.3%）仅作 baseline 对照，不替代 R7 复测。
已提取 10 行 memory 数据（见 §8 表）；如字段与 owner 结构化计数口径不同，以 owner diagnostics/JSON 为准并在 notes 说明。

| loaded | 视口 | heap baseline MB | heap after MB | Δ% | measuredKeys baseline/after | entries | rowViews | Map sizes | DOM nodes | 说明 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1000 | 1440x900 | 8.3 | 7.04 | -15.2 | 17/17 | 1003 | 1000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":1000,"sessionNodeByDay":3,"keyToOrdinal":0} | 725 | scenario=runs-a-loaded-1000-desktop; n=10; after_load state snapshot（memory_sample_median_rep） |
| 5000 | 1440x900 | 18.03 | 13.27 | -26.4 | 17/17 | 5014 | 5000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":5000,"sessionNodeByDay":14,"keyToOrdinal":0} | 725 | scenario=runs-a-loaded-5000-desktop; n=10; after_load state snapshot（memory_sample_median_rep） |
| 10000 | 1440x900 | 23.68 | 20.13 | -15 | 17/17 | 10016 | 10000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":10000,"sessionNodeByDay":16,"keyToOrdinal":0} | 725 | scenario=runs-a-loaded-10000-desktop; n=10; after_load state snapshot（memory_sample_median_rep） |
| 1000 | 390x844 (emulated) | 6.79 | 5.72 | -15.8 | 17/17 | 1003 | 1000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":1000,"sessionNodeByDay":3,"keyToOrdinal":0} | 670 | scenario=runs-a-loaded-1000-mobile; n=10; after_load state snapshot（memory_sample_median_rep） |
| 5000 | 390x844 (emulated) | 18.52 | 12.82 | -30.8 | 17/17 | 5014 | 5000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":5000,"sessionNodeByDay":14,"keyToOrdinal":0} | 670 | scenario=runs-a-loaded-5000-mobile; n=10; after_load state snapshot（memory_sample_median_rep） |
| 10000 | 390x844 (emulated) | 23.62 | 20.86 | -11.7 | 17/17 | 10016 | 10000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":10000,"sessionNodeByDay":16,"keyToOrdinal":0} | 670 | scenario=runs-a-loaded-10000-mobile; n=10; after_load state snapshot（memory_sample_median_rep） |
| 25000 | 1440x900 | — | 28.78 | — | —/17 | 25016 | 25000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":25000,"sessionNodeByDay":16,"keyToOrdinal":0} | 725 | scenario=runs-a-loaded-25000-desktop; n=2; after_load state snapshot（memory_sample_median_rep） |
| 25000 | 390x844 (emulated) | — | 28.81 | — | —/17 | 25016 | 25000 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":25000,"sessionNodeByDay":16,"keyToOrdinal":0} | 670 | scenario=runs-a-loaded-25000-mobile; n=2; after_load state snapshot（memory_sample_median_rep） |
| 1000 | 1440x900 | — | 6.29 | — | —/17 | 101 | 100 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":100,"sessionNodeByDay":1,"keyToOrdinal":0} | 2439 | scenario=runs-b-flow-1000-desktop; n=10; after_load state snapshot（memory_sample_median_rep） |
| 1000 | 390x844 (emulated) | — | 5.16 | — | —/17 | 101 | 100 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":100,"sessionNodeByDay":1,"keyToOrdinal":0} | 2384 | scenario=runs-b-flow-1000-mobile; n=10; after_load state snapshot（memory_sample_median_rep） |

## 9. Runs pipeline（8/8 combos 1k/5k/10k/25k × 50/100 baseline/after；append 复杂度与动态高度测量复杂度分开）

R7-06：25k@50 与 25k@100 完整 browser pipeline 必须 8/8 combos（1k/5k/10k/25k × 50/100）baseline/after 落盘；真实 pointer click load-more，记录 existing*=0 / keys copied=0 / prefix=0 / fallback=0 / rowEntriesCreated / duration / heap / DOM；不得把 25k@50 只做 unit-only 当完成。R7-02 动态高度测量复杂度必须独立于 append pipeline 证据（nodes visited/updated、offset rebuilds、suffix recomputed、oracle 对照），不能用 append existing*=0 替代。
Round7 pipeline after：8 scenarios; checks 120/128；coverage=8/8；combos=1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:50,25000:100；status=failed；baseline：7 scenarios; checks 84/84; coverage 7/8。
**覆盖/口径如实说明**：after 8/8 combos 完整（含 25k@50、25k@100），但 raw file exit1/status=failed_checks、checks 120/128（8 个 scenario 各 15/16；唯一 failed=`tree-no-suffix-rebuild` harness 口径 bug：legacy cumulative 初始 fullRebuild 被误当 suffix；实际 lastHeight/lastStructure rebuilds=0、legacy.suffixRebuilds=0）→ **owner evidence/extra，不纳入 strict，不改 checks/不伪造成全过**；baseline pipeline **7/8**（25k@50 baseline 两次尝试无效/停止，coverage gap，不伪造 8/8；7 组合 baseline 来自旧 build/复用，仅 extra）。**G4=NOT_MET**（保守：after exit1 + baseline coverage gap；数据覆盖与 Fenwick 计数见下表与 §9 说明）。
R7-02 动态测量复杂度：按 pipeline after `final.offsetDiag` 的 lastHeightBatch（height-fenwick：25k nodesVisited 69/86，rebuilds=0/offsetRebuilds=0/suffix=0）与 lastStructure（append-incremental：25k@50/100 nodesVisited 54/117，nodesUpdated 50/100，rebuilds=0/suffix=0）独立计数；oracle/fenwick 结构检查见各 scenario `fenwick-structure` / `tree-height-counted` 通过项（harness 仅 `tree-no-suffix-rebuild` 因 cumulative 初始 fullRebuild 口径失败）。append pipeline 的 existing*=0 不替代本动态计数。

| 变体 | scenarios/checks | combos | 覆盖 | evidence_validation_status | target_verdict | 说明 |
|---|---|---|---|---|---|---|
| after | 8 scenarios; checks 120/128 | 1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:50,25000:100 | 8/8 | failed | NOT_MET | failures=8; warnings=0; failedChecks=tree-no-suffix-rebuild |
| baseline | 7 scenarios; checks 84/84 | 1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:100 | 7/8 | passed | COVERAGE_GAP | failures=0; warnings=0; failedChecks= |

| 变体 | loaded | batch/pageSize | incoming | existing scanned | rowviews rebuilt | keys copied | prefix | fallback | row entries | duration ms | heap MB | DOM rows | 说明 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| after | 1000 | 19 batches × 50 | 950 | 0 | 0 | 0 | 0 | none | 950 | sum 15; max 1.3 | 8.47 | 16 | scenario=runs-pipeline-1000-p50; checks=15/16; loaded=1000/1000 |
| after | 1000 | 9 batches × 100 | 900 | 0 | 0 | 0 | 0 | none | 900 | sum 13; max 2.3 | 9.46 | 16 | scenario=runs-pipeline-1000-p100; checks=15/16; loaded=1000/1000 |
| after | 5000 | 99 batches × 50 | 4950 | 0 | 0 | 0 | 0 | none | 4950 | sum 86; max 4.8 | 11.8 | 16 | scenario=runs-pipeline-5000-p50; checks=15/16; loaded=5000/5000 |
| after | 5000 | 49 batches × 100 | 4900 | 0 | 0 | 0 | 0 | none | 4900 | sum 74; max 3.7 | 13.04 | 16 | scenario=runs-pipeline-5000-p100; checks=15/16; loaded=5000/5000 |
| after | 10000 | 199 batches × 50 | 9950 | 0 | 0 | 0 | 0 | none | 9950 | sum 144; max 4.8 | 20.63 | 16 | scenario=runs-pipeline-10000-p50; checks=15/16; loaded=10000/10000 |
| after | 10000 | 99 batches × 100 | 9900 | 0 | 0 | 0 | 0 | none | 9900 | sum 537; max 415.8 | 24.99 | 16 | scenario=runs-pipeline-10000-p100; checks=15/16; loaded=10000/10000 |
| after | 25000 | 499 batches × 50 | 24950 | 0 | 0 | 0 | 0 | none | 24950 | sum 1465; max 456.6 | 39.23 | 16 | scenario=runs-pipeline-25000-p50; checks=15/16; loaded=25000/25000 |
| after | 25000 | 249 batches × 100 | 24900 | 0 | 0 | 0 | 0 | none | 24900 | sum 1596; max 436.5 | 31.95 | 16 | scenario=runs-pipeline-25000-p100; checks=15/16; loaded=25000/25000 |
| baseline | 1000 | 19 batches × 50 | 950 | 0 | 0 | 0 | 0 | none | 950 | sum 22; max 2.1 | 7.34 | 16 | scenario=runs-pipeline-1000-p50; checks=12/12; loaded=1000/1000 |
| baseline | 1000 | 9 batches × 100 | 900 | 0 | 0 | 0 | 0 | none | 900 | sum 31; max 7.9 | 8.99 | 16 | scenario=runs-pipeline-1000-p100; checks=12/12; loaded=1000/1000 |
| baseline | 5000 | 99 batches × 50 | 4950 | 0 | 0 | 0 | 0 | none | 4950 | sum 98; max 3.6 | 15.83 | 16 | scenario=runs-pipeline-5000-p50; checks=12/12; loaded=5000/5000 |
| baseline | 5000 | 49 batches × 100 | 4900 | 0 | 0 | 0 | 0 | none | 4900 | sum 99; max 5.5 | 15.86 | 16 | scenario=runs-pipeline-5000-p100; checks=12/12; loaded=5000/5000 |
| baseline | 10000 | 199 batches × 50 | 9950 | 0 | 0 | 0 | 0 | none | 9950 | sum 200; max 6.4 | 25.73 | 16 | scenario=runs-pipeline-10000-p50; checks=12/12; loaded=10000/10000 |
| baseline | 10000 | 99 batches × 100 | 9900 | 0 | 0 | 0 | 0 | none | 9900 | sum 172; max 4.2 | 25.61 | 16 | scenario=runs-pipeline-10000-p100; checks=12/12; loaded=10000/10000 |
| baseline | 25000 | 249 batches × 100 | 24900 | 0 | 0 | 0 | 0 | none | 24900 | sum 1230; max 410.7 | 54.44 | 16 | scenario=runs-pipeline-25000-p100; checks=12/12; loaded=25000/25000 |

#### R7-02 动态高度 offsets 数据结构复杂度（独立于 append pipeline；真实结构计数，不以复杂度宣称/总耗时替代）

| loaded | 更新类型（头/中/尾/批量） | updates | nodes visited | nodes updated | offset rebuilds | suffix recomputed | duration ms | oracle 一致 | 说明 |
|---|---|---|---|---|---|---|---|---|---|
| 1000 | height:height-fenwick / append:append-incremental | 17 | 69 | 69 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=65 nodesUpdated=50 offsetsComputed=50 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=69; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |
| 1000 | height:height-fenwick / append:append-incremental | 17 | 86 | 86 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=112 nodesUpdated=100 offsetsComputed=100 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=86; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |
| 5000 | height:height-fenwick / append:append-incremental | 17 | 69 | 69 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=63 nodesUpdated=50 offsetsComputed=50 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=69; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |
| 5000 | height:height-fenwick / append:append-incremental | 17 | 86 | 86 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=116 nodesUpdated=100 offsetsComputed=100 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=86; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |
| 10000 | height:height-fenwick / append:append-incremental | 17 | 69 | 69 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=61 nodesUpdated=50 offsetsComputed=50 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=69; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |
| 10000 | height:height-fenwick / append:append-incremental | 17 | 86 | 86 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=113 nodesUpdated=100 offsetsComputed=100 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=86; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |
| 25000 | height:height-fenwick / append:append-incremental | 17 | 69 | 69 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=54 nodesUpdated=50 offsetsComputed=50 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=69; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |
| 25000 | height:height-fenwick / append:append-incremental | 17 | 86 | 86 | 0 | 0 | — | PASS | lastHeight rebuilds=0 offsetRebuilds=0 suffix=0; lastStructure nodesVisited=117 nodesUpdated=100 offsetsComputed=100 rebuilds=0 suffix=0; treeNodesVisited(cumulative)=86; cumulative legacy fullRebuilds=—（harness tree-no-suffix-rebuild 口径 bug 来源，不是 last 重建） |

#### Round6/R7 回归逐项 disposition（绝对值与 Δ 同时给出；未解决/回退如实保留）

| regression/指标 | scenario | before | after | Δ% | disposition | 说明 |
|---|---|---|---|---|---|---|
| heap_mb | jobs-a-loose-50 | R6 undefined→undefined |  | 15.5 | R7 perf-jank 未复测；Jobs owner 另行 Jobs INP | R6: jobs-a-loose-50 heap 6.27→7.24MB (+15.5%)。R7 测量任务未含 Jobs A loaded/memory（Jobs owner=pagination-web 负责 R7 Jobs INP）；R7 无该值，R6 值保留，不当 R7 已验证。 |
| load_ms | runs-a-loaded-1000 | R6 undefined→undefined | runs-a-loaded-1000-desktop:load_ms —→3086.5 | 15 | 真实回归（未解决；R7 load 回退扩大） | R6: 2329→2678ms (+15%)。R7 baseline（同旧 dist R6 after）1852→after 3086.5ms（+66.7%, n=10）；R7 after 比 R6 baseline 高 66.7%，R7 load 明显回退（虽 R7 baseline 1852 低于 R5 after 2678，属新 build 回退）。 |
| long_task_total_ms | runs-a-loaded-1000 | R6 undefined→undefined | runs-a-loaded-1000-desktop:trace_long_task_total_ms —→3442.31 | 31.4 | 真实回归（未解决；R7 trace LT total 回退扩大） | R6: long_task_total 1617→2125ms (+31.4%)。R7 trace long_task_total（同 CDP trace LT 口径）baseline 2258→after 3442.3ms（+52.4%, n=10）；LTmax baseline 463→after 906ms（+95.5%）；R7 after 回退加重。 |
| scroll_frame_gap_max_ms | runs-a-loaded-1000 | R6 undefined→undefined | runs-a-loaded-1000-desktop:scroll_frame_gap_max_ms —→276.45 ; runs-a-loaded-1000-desktop:scroll_probe_frame_gap_max_ms —→273 | 74.7 | 已解决（R7 real +4.1% 非显著；probe -13.5% 改善） | R6: probe 158→276ms (+74.7%, n=5)。R7 real-wheel max gap 265.55→276.45ms (+4.1%, n=10) 未回退；R7 R5-probe subset 315.5→273ms (-13.5%)；R6 +74.7% 未复现。绝对值仍高（~276ms）。 |
| trace_script_self_ms | runs-a-loaded-1000 | R6 undefined→undefined | runs-a-loaded-1000-desktop:trace_script_self_ms —→243.81 | 60.7 | 已解决（trace script 总大幅下降；需结合 trace 口径） | R6: 626.2→1006.6ms (+60.7%, n=5)。R7 baseline（R6 after 同 build trace）772→after 243.8ms（-68.4%, n=10）；after 用 traceSummary.phases 重算（R7 harness flatten 未复制 script 字段；原始 traces 保留）。R7 trace total LT 回退见 #3，但 script self 总下降。 |
| scroll_blank_frames | runs-a-loaded-5000 | R6 undefined→undefined | runs-a-loaded-5000-desktop:scroll_blank_frames —→0 ; runs-a-loaded-5000-desktop:scroll_probe_blank_frames —→16 | 77.8 | 数据口径不等价（旧 probe 伪影；real-wheel 0；probe 16→16 残余未解决） | R6: 9→16 (+77.8%, 旧 JS probe, n=5)。R7 real-wheel 0→0（n=10, maxConsec 0）；R7 probe subset 16→16（未回 0，旧 probe 口径未解决）；真实输入无空白为负向证据，不把 probe 绝对空白当真实用户空白。 |
| heap_mb | runs-a-loaded-10000 | R6 undefined→undefined | runs-a-loaded-10000-desktop:heap_after_scroll_mb —→21.48 | 20.9 | 已解决（heap 10000 显著下降；5000/mobile 同向） | R6: 21.93→26.52MB (+20.9%)。R7 baseline 30.6→after 21.5MB（-29.8%, n=10）；5000 24.26→16.6 (-31.6%)；mobile 5000 21.95→13.84 (-36.9%)、10000 27.41→19.74 (-28.0%)；after_load heap 也下降（10000 23.68→20.1）。R7-03 memory converged。 |
| scroll_blank_frames | runs-a-loaded-10000 | R6 undefined→undefined | runs-a-loaded-10000-desktop:scroll_blank_frames —→0 ; runs-a-loaded-10000-desktop:scroll_probe_blank_frames —→32 | 100 | 数据口径不等价（旧 probe 伪影；real-wheel 0；probe 18→32 变差，旧 probe 口径未解决） | R6: 9→18 (+100%, 旧 probe, n=5)。R7 real-wheel 0→0（n=10）；R7 probe subset 18→32（旧 probe 口径变差、未解决）；真实输入无空白为负向证据；不掩盖 probe 变差。 |
| load_ms | jobs-b-real-flow | R6 undefined→undefined |  | 19.3 | R7 perf-jank 未复测；Jobs owner 另行 Jobs INP | R6: jobs-b-real-flow load 1514→1806ms (+19.3%, n=5)。R7 未重跑 Jobs real-flow（本任务仅 Runs/Jobs INP owner）；R6 值保留，不当 R7 已验证。Jobs INP R7 另行比较。 |
| scroll_frame_gap_max_ms | jobs-b-real-flow | R6 undefined→undefined |  | 37 | R7 perf-jank 未复测；Jobs owner 另行 Jobs INP | R6: jobs-b-real-flow scroll gap 254→348ms (+37%, n=5)。R7 未重跑 Jobs real-flow；R6 值保留，不当 R7 已验证。 |
| scroll_blank_frames | runs-b-100-flow | R6 undefined→undefined | runs-b-flow-1000-desktop:scroll_blank_frames —→0 | 37.5 | 未复测/数据口径不等价（R7 flow baseline 未采；R7 after real-wheel 0） | R6: runs-b-100-flow blank 8→11 (+37.5%, 旧 probe, n=5)。R7 用新 flow（100→200→scroll→expand→reverse→filter→reset）；baseline flow 未采；after real-wheel blank 0（n=10）；旧 probe 未跑。不声称 relative 改善，仅给 after 负向证据。 |
| scroll_blank_frames | runs-b-1000-multibatch | R6 undefined→undefined | runs-b-flow-1000-desktop:scroll_blank_frames —→0 | 18.8 | 未复测/数据口径不等价（R7 flow baseline 未采；R7 after real-wheel 0） | R6: runs-b-1000-multibatch blank 16→19 (+18.8%, 旧 probe, n=5)。R7 flow baseline 未采；after real-wheel blank 0（n=10）；旧 probe 未跑；不声称 relative 改善。 |

#### 真实后端 cursor 集成（R7-06；不是 mock；真实 QA 18877 data2x-server + SQLite，明确证据类）

| ID | evidence class | 检查 | ok | 明细 |
|---|---|---|---|---|
| HTTP-JOBS-01 | REAL_BACKEND_HTTP | 真实 Jobs 默认序全量 walk(limit=25)：4 页无重无漏、顺序与单页 total 完全一致；groups 父 id DESC → loose id DESC；kids 完整 id DESC | PASS | pages=4 entries=100 unique=100 groups=4 loose=96 total=100 matched=119 |
| HTTP-JOBS-02 | REAL_BACKEND_HTTP | 真实 Jobs sort=name / sort=tables：翻页顺序与单页(limit=200)一致、无重无漏；name 组先/loose 后 NOCASE ASC + id ASC；tables 组按可见 kids 表数和 DESC | PASS | name: pages=4 entries=100 first=g:176 last=j:158 \| tables: pages=4 entries=100 first=g:178 last=j:158 |
| HTTP-JOBS-03 | REAL_BACKEND_HTTP | 真实 Jobs 筛选切换与游标隔离：keyword/status/sort/mode 切换无旧 cursor；旧 cursor 用于新条件 → 400 cursor_filter_mismatch；空结果 envelope 完整 | PASS | ACDOCA=82 (4 pages@25); BSEG=3 (2 pages@2); status=failed=3 (3 pages@1, groups2+loose1); name+ACDOCA=82; mode=slice empty=0; 5 stale-cursor mismatch probes all 400 cursor_filter_mismatch; stats global unchanged |
| HTTP-JOBS-04 | REAL_BACKEND_HTTP | 真实 Jobs 坏 cursor/篡改 cursor/跨端点 cursor：invalid_cursor vs cursor_filter_mismatch 严格区分 | PASS | invalid_cursor: bad-b64 + key-shape + rank; cursor_filter_mismatch: tampered fp + cross-endpoint both directions; real token v=1 endpoint=jobs-groups sort=default order=desc |
| HTTP-JOBS-05 | REAL_BACKEND_HTTP | 真实 Jobs AbortController 取消请求（AbortError）后可恢复；401/403 不涉及（QA auth off，仅只读） | PASS | cancelled fetch rejected with AbortError; controller.aborted=true; fresh request after cancel -> 200 items=2 total=82 |
| HTTP-RUNS-01 | REAL_BACKEND_HTTP | 真实 Runs/all chain：324 条 7 页@50 顺序与基线(limit=200)一致、无重无漏；started_at DESC 排序；has_more/next_cursor 完整 | PASS | entries=324 pages=7@50 unique=324 first=chain\|484\|2026-11-25T10:00:10+08:00\|SO 变更队列（ZUPDTIMESTAMP） last=chain\|7\|2026-11-03T18:33:25+08:00\|SO 变更队列 |
| HTTP-RUNS-02 | REAL_BACKEND_HTTP | 真实 Runs/all table：1713 条 35 页@50 与基线一致、无重无漏；started_at DESC 排序；真实跨页无重复 key | PASS | entries=1713 pages=35@50 unique=1713 first=table\|1885\|2026-11-27T08:34:07+08:00\|补·ACDOCA 2021-05 last=table\|89\|2026-11-02T16:18:23+08:00\|BUT000同步 lastPageCount=13 |
| HTTP-RUNS-03 | REAL_BACKEND_HTTP | 真实 Runs/all 筛选：table status=fail / status=stopped / status=fail+keyword=SO / chain status=ok+keyword=SO / chain status=fail 空结果；与基线逐项一致且无重 | PASS | table {"status":"fail"}=34; table {"status":"stopped"}=6; table {"status":"fail","keyword":"SO"}=5; chain {"status":"ok","keyword":"SO"}=324; chain {"status":"fail"}=0 |
| HTTP-RUNS-04 | REAL_BACKEND_HTTP | 真实 Runs/all 坏/篡改/跨筛选/跨端点 cursor：invalid_cursor vs cursor_filter_mismatch 严格区分 | PASS | kind change:cursor_filter_mismatch; status change:cursor_filter_mismatch; keyword change:cursor_filter_mismatch; date change:cursor_filter_mismatch; bad-b64/key-shape→invalid_cursor; tampered-fp→cursor_filter_mismatch; cross-endpoint→cursor_filter_mismatch; real token endpoint=runs-all sort=started_at order=desc |
| HTTP-RUNS-05 | REAL_BACKEND_HTTP | 真实 Runs/all AbortController 取消后可恢复；kind=chain 空结果(status=fail) envelope 正常 | PASS | aborted=AbortError; recovery 200 items=2; chain status=fail empty: items=0 has_more=false next_cursor=null |
| HTTP-RUNS-06-BLOCKED | REAL_BACKEND_HTTP | 真实 Runs/all Doris 视图源不可用如实阻断：kind=view 与 cursor kind=all → 503 source_unavailable；不伪造/不用 mock 冒充真实 | PASS | view 503 source_unavailable; all 503 source_unavailable; marked blocked/not_verified (no mock substituted) |
| REAL-JOBS-01 | REAL_BACKEND_BROWSER_QA | 真实 Jobs 首屏：只发 1 个 /api/jobs/groups（pagination=cursor&limit=50&sort=default，无 cursor/keyword/status/source_id/mode/order），未调全量 /api/jobs；entryKeys/rowKeys 与真实 API 前 50 完全一致 | PASS | request={"pagination":"cursor","limit":"50","sort":"default"}; loaded=50 entries/73 rows; total=100 matched=119; groups/kids 完整匹配真实 API |
| REAL-JOBS-02 | REAL_BACKEND_BROWSER_QA | 真实 Jobs 加载更多：带 next_cursor 追加第 2 页 → 100 entries 与真实 API 全量顺序一致、无重无漏、组不拆散；URL page=2；仍未调全量 /api/jobs | PASS | cursor=eyJ2IjoxLCJlbm…; loaded 50→100 entries/123 rows; entryKeys/rowKeys == 真实 API；page=2 |
| REAL-JOBS-03 | REAL_BACKEND_BROWSER_QA | 真实 Jobs 搜索切换：输入 BSEG → 1 次 keyword 请求无 cursor/无 page，结果=真实 API 3 entries；清空后 status=failed → 3 entries（2 组+1 loose）；排序 name 切回第 1 页 | PASS | BSEG loaded=3; failed loaded=3 (groups=2,loose=1); failed+name order == real API; 全程 /api/jobs=0; pageerrors=0 |
| REAL-JOBS-FI-01 | REAL_BACKEND_BROWSER_FAULT_INJECTION | 故障注入（跨页重复真实 entry）：真实后端第 2 页响应被传输层额外注入第 1 页首条真实 entry（items 51）→ 前端按 entry key/任务 id 去重，最终仍 100 unique entries/真实 API 全量顺序，无重复渲染 | PASS | fault=injectDuplicateEntryFromPage1; injected key=g:178; transport page2 items 50→51 (status 200); UI unique entries=100 rowKeys=123; entryKeys/rowKeys == real API; no duplicate rendered |
| REAL-JOBS-FI-02 | REAL_BACKEND_BROWSER_FAULT_INJECTION | 故障注入（首次加载更多网络失败）：真实后端第 2 页请求被传输层 abort → 已加载 50 entries/rowKeys 完全保留、游标保留、显示内联错误；重试复用同一 cursor 成功到 100 entries 且恢复真实 API 全量 | PASS | transport abort once (cursor=eyJ2IjoxLCJl…); failed: loaded=50/rows=73 preserved, hasMore=true, retry button shown; retry same cursor → loaded=100, entryKeys/rowKeys == real API; reqs=3 |
| REAL-JOBS-FI-03 | REAL_BACKEND_BROWSER_FAULT_INJECTION | 故障注入（延迟旧筛选真实响应）：ACDOCA 旧请求的真实响应被挂起，用户切 BSEG 先完成；释放旧响应后 UI 仍为 BSEG（3 entries）不被旧 ACDOCA(82) 覆盖 —— Abort/旧响应隔离 | PASS | old ACDOCA real response fetched=true, released after BSEG; old aborted=true (requestfailed=1: net::ERR_ABORTED; oldFulfilled=true); final UI still BSEG loaded=3 entries; stale response isolated |
| REAL-RUNS-01 | REAL_BACKEND_BROWSER_QA | 真实 Runs chain 首屏：/api/runs/all?pagination=cursor&kind=chain&limit=100（无 cursor），cursor 模式（非 legacy）；100 条 historyKeys 与真实 API 前 100 完全一致、无重 | PASS | request params={"pagination":"cursor","limit":"100","from":"2026-11-01","to":"2026-12-18","kind":"chain"}; mode=cursor; rowCount=100; historyKeys==真实 API chain[0..99]; hasMore=true |
| REAL-RUNS-02 | REAL_BACKEND_BROWSER_QA | 真实 Runs chain 加载更多：100→200→300→324，带上一页 next_cursor、旧 prefix 保持、顺序与真实 API 全量一致、无重；末批 24 条后 has_more=false 到末页 | PASS | batches 100→200→300→324; appended prefix preserved; 324 historyKeys == 真实 API; no duplicates; hasMore=false; extra cursor requests=3 |
| REAL-RUNS-03 | REAL_BACKEND_BROWSER_QA | 真实 Runs 筛选/类型切换：点「表同步」→ 重置游标、无旧 cursor、kind=table 请求，首屏 100 条 historyKeys == 真实 API table 前 100；旧 chain key 被替换 | PASS | kind switch chain→table: request kind=table no cursor; rowCount=100; historyKeys == 真实 API table[0..99]; no stale chain keys; URL kind=table |
| REAL-RUNS-FI-01 | REAL_BACKEND_BROWSER_FAULT_INJECTION | 故障注入（真实 Runs 第 2 批跨页重复真实 history item）：传输层把第 1 批首条真实 chain 记录塞入第 2 批（items 101）→ 前端 session 去重，rowCount 保持 200、historyKeys == 真实 API 前 200、无重复且不 fallback | PASS | fault=injectDuplicateHistoryItemFromBatch1; injected key=chain\|484\|2026-11-25T10:00:10+08:00\|SO 变更队列（ZUPDTIMESTAMP）; transport items 100→101; session.rowCount=200; historyKeys == 真实 API chain[0..199]; unique; mode=cursor; fallbackCount=0; duplicatesSkipped=1 |

真实 cursor 集成 summary：{"total_checks":21,"passed":21,"failed":0,"blocked":1,"http_checks":11,"browser_qa_checks":6,"browser_fault_injection_checks":4,"browser_skipped":false,"exit_code":0}

> 未找到可用的性能对比 JSON（可在 spec.perf_comparison_file 或 manifest.extra_artifacts 指定 round7 comparison JSON）；本节只列证据中的性能测试状态。


R7 公平基准/回归 disposition 以 comparison JSON 为准；baseline=Round6 final dist / after=Round7 final build；实验室 headless 软件渲染。

## 10. Audit records / 负向测试 / capture / warnings disposition（R7-08）

Round7 audit：assertions passed/total: 805/805 → 805/805；warnings: 76 → 77；exit_code: 0 → 0；git_head/source_stable: 04e9ced8/true → d93c3e95/true。audit 仍由 assertion_records 独立重算；capture/screenshot 结果见 §10；warnings disposition 表见 §10/§14（不静默删 warning）。
Warnings disposition 来源：phase=round7-final；Web check warnings=202（errors=0）；audit warnings=77；分类/owner/处置/期限见 §10 表与 docs/audit/round7-warnings-disposition.json。
Round7 回归 / audit / capture / selftest 实测（独立 adapter 重算；原始 JSON 见附录证据）：audit（真实 QA）: 805/805（exit=0, d93c3e95）；audit selftest: 134/134（exit=0, d93c3e95）；capture 18/18 overlays: 18/18（exit=0, d93c3e95）；review: 80/80（exit=0, d93c3e95）；visual metrics: 70/70（exit=0, d93c3e95）；visual metrics selftest: 21/21（exit=0, d93c3e95）；Jobs virtual E2E: 25/25（exit=0, d93c3e95）；Jobs cursor E2E: 16/16（exit=0, d93c3e95）；behavior E2E: 72/72（exit=0, d93c3e95）；pagination E2E: 20/20（exit=0, d93c3e95）；job safety E2E: 19/19（exit=0, d93c3e95）；draft recovery E2E: 16/16（exit=0, d93c3e95）；draft concurrency E2E: 14/14（exit=0, d93c3e95）。

Audit / audit-selftest 严格证据（自动，producer/validator 分离）：

| key | kind | producer status/exit | validator status/exit | total/passed/failed | warnings |
|---|---|---|---|---|---|
| audit_regression | audit | passed/0 | passed/0 | 805/805/0 | 77 |
| audit_selftest | audit_selftest | passed/0 | passed/0 | 134/134/0 | 0 |
| behavior_regression | behavior | passed/0 | passed/0 | 72/72/0 | 2 |
| capture | capture | passed/0 | passed/0 | 18/18/0 | 0 |
| draft_concurrency_regression | draft_concurrency | passed/0 | passed/0 | 14/14/0 | 0 |
| draft_recovery_regression | draft_recovery | passed/0 | passed/0 | 16/16/0 | 0 |
| job_safety_regression | job_safety | passed/0 | passed/0 | 19/19/0 | 0 |
| jobs_cursor | jobs_cursor | passed/0 | passed/0 | 16/16/0 | 0 |
| jobs_ime_after | jobs_ime | passed/0 | passed/0 | 22/22/0 | 0 |
| jobs_inp_after | jobs_inp | passed/0 | passed/0 | 5/5/0 | 0 |
| jobs_virtual | jobs_virtual | passed/0 | passed/0 | 25/25/0 | 0 |
| pagination_regression | pagination | passed/0 | passed/0 | 20/20/0 | 0 |
| perf_runs_after | jobs_perf | passed/0 | passed/0 | 10/10/0 | 0 |
| review_regression | review | passed/0 | passed/0 | 80/80/0 | 0 |
| visual_metrics_regression | visual_metrics | passed/0 | passed/0 | 70/70/0 | 0 |
| visual_metrics_selftest | visual_metrics_selftest | passed/0 | passed/0 | 21/21/0 | 0 |

修复前后（自动表）：

| 指标/阶段 | 修复前（Round4 clean audit） | 修复后（Round7 audit） | 说明 |
|---|---|---|---|
| assertions passed/total | 805/805 | 805/805 | Round7 audit 由 assertion_records 独立重算 |
| warnings | 76 | 77 |  |
| exit_code | 0 | 0 |  |
| git_head/source_stable | 04e9ced8/true | d93c3e95/true |  |

负向测试（自动表）：

| 负向用例 | 期望 | 实际结果 | 通过 |
|---|---|---|---|
| 普通 API 500 必须失败（exitCode=1 / failures>0），且按 route/page 归属 | 按负向/语义预期 | 符合预期（6/6） | PASS |
| AUTH=off 时仅精确白名单 GET /api/auth/me 401 通过（命中明细可审计） | 按负向/语义预期 | 符合预期（5/5） | PASS |
| 其它 401 不自动放行：GET /api/other-401 → 失败 | 按负向/语义预期 | 符合预期（3/3） | PASS |
| 白名单精确匹配：POST /api/auth/me 401、GET /api/auth/me?x=1 401 均失败；AUTH=on 不自动放行 | 按负向/语义预期 | 符合预期（2/2） | PASS |
| AUTH=on 环境不自动放行 /api/auth/me 401（未登录态需显式 fixture 规则） | 按负向/语义预期 | 符合预期（2/2） | PASS |
| API 404 被识别为 api_404 并指明 endpoint（GET /api/missing） | 按负向/语义预期 | 符合预期（2/2） | PASS |
| 404 分类区分：SPA 文档 fallback 200 不算错；静态资源 404=asset_404；文档 404=spa_fallback_missing | 按负向/语义预期 | 符合预期（4/4） | PASS |
| 真实连接拒绝（关闭端口）被记录为 requestfailed 失败，不当作取消 | 按负向/语义预期 | 符合预期（5/5） | PASS |
| route.abort('failed') 注入真实网络失败：记录并失败（不得被 ERR_ABORTED 逻辑吞掉） | 按负向/语义预期 | 符合预期（2/2） | PASS |
| 显式 AbortController 取消记录为 canceled（explicit_abort），不误报失败 | 按负向/语义预期 | 符合预期（4/4） | PASS |
| console.error 与 HTTP 分别输出：仅 console.error 时 HTTP 无失败、console 单独失败 | 按负向/语义预期 | 符合预期（5/5） | PASS |
| QA Doris 白名单仅显式 flag 生效；精确匹配 method+path+query+status+body 原因；命中可审计 | 按负向/语义预期 | 符合预期（5/5） | PASS |
| 未传 --qa-allow-unreachable-doris 时，同样的 Doris 500 全部失败 | 按负向/语义预期 | 符合预期（3/3） | PASS |
| 测试 fixture 白名单带 expected_hits：命中 1 次通过；命中次数不符即失败（防白名单吞掉更多错误） | 按负向/语义预期 | 符合预期（2/2） | PASS |
| pageerror 独立记录（http.page_errors），不被当作 HTTP/console 失败重复计 | 按负向/语义预期 | 符合预期（2/2） | PASS |
| 裁切 fixture：装饰溢出不计文字裁切；硬裁切/ellipsis/boxOverflow/tableHScroll 正确分类 | 按负向/语义预期 | 符合预期（11/11） | PASS |
| 干净 fixture 页面（200）通过：HTTP 门禁 failures=0、exitCode=0，无 cancellation 误报 | 按负向/语义预期 | 符合预期（3/3） | PASS |
| 正向 fixture：.stat.err 半透明 inline 徽标不误报；不透明 card/panel/modal/section/list card/content stat 全通过；非卡元素不触发 card 规则 | 按负向/语义预期 | 符合预期（8/8） | PASS |
| 负向：透明 .card 仍被 transparentCards 捕获；glassy .card 仍被 glassyCards 捕获 → 原有不透明/无 backdrop-filter 断言仍 fail | 按负向/语义预期 | 符合预期（4/4） | PASS |
| 负向：card 内嵌 badge 不覆盖父 card 判定（opaque 父通过；transparent 父仍被标；badge 自身不进 content surfaces） | 按负向/语义预期 | 符合预期（4/4） | PASS |
| 负向：透明/玻璃 pill、tag、toast、tooltip、chrome sheet 不触发 card 规则（不在 content / transparent / glassy 列表） | 按负向/语义预期 | 符合预期（4/4） | PASS |
| 负向：透明 .panel/.subpanel/.content-section/.modal/.modal-content/.jobcard/.gcard/非 inline div.stat 仍进 transparentCards → 真实内容面断言仍 fail | 按负向/语义预期 | 符合预期（10/10） | PASS |
| 负向：inline badge 低对比度 / 低 opacity / 被裁切 / 越界 → inlineBadgeIssues 非空并使新增 inline badge 断言 fail | 按负向/语义预期 | 符合预期（9/9） | PASS |
| 动态 DOM：opaque .card 改 transparent 后重判被捕获；.stat.err 改低对比色后被 inline badge 对比度检查捕获（实时 computed style，不缓存） | 按负向/语义预期 | 符合预期（2/2） | PASS |
| assertion records：稳定 id、必填字段、falsy observed/expected 保留、summary 由 records 重算、occurrence 后缀唯一 | 按负向/语义预期 | 符合预期（10/10） | PASS |
| assertion records 篡改检测：翻转 ok / 删 record / 重复 id / 缺 observed/expected / failures 与 message 不一致 / ok 非 boolean / 非派生 id / exit_code 矛盾 均被 validate 检出 | 按负向/语义预期 | 符合预期（10/10） | PASS |
| 真实 audit 输出 assertion records 独立校验（frontend-audit-round7-final.json） | 按负向/语义预期 | 符合预期（7/7） | PASS |

#### Capture 结果（正式 scripts/frontend_capture.mjs；双视口 overlay 18/18）

| 视口 | overlay | 截图 | 结果 | 说明 |
|---|---|---|---|---|
| 1440x900 | job-modal-new | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-job-modal-new.png | PASS | ms=9764 |
| 1440x900 | job-modal-edit | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-job-modal-edit.png | PASS | ms=8330 |
| 1440x900 | target-table-picker | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-target-table-picker.png | PASS | ms=8684 |
| 1440x900 | run-detail | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-run-detail.png | PASS | ms=8528 |
| 1440x900 | history-detail | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-history-detail.png | PASS | ms=7999 |
| 1440x900 | sql-editor | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-sql-editor.png | PASS | ms=9578 |
| 1440x900 | modeling-delete-menu | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-modeling-delete-menu.png | PASS | ms=8660 |
| 1440x900 | confirm-model-delete | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-confirm-model-delete.png | PASS | ms=8219 |
| 1440x900 | datahealth-contract-editor | docs/audit/frontend-screenshots-round7-final/overlays/1440x900-datahealth-contract-editor.png | PASS | ms=8570 |
| 390x844 | job-modal-new | docs/audit/frontend-screenshots-round7-final/overlays/390x844-job-modal-new.png | PASS | ms=8022 |
| 390x844 | job-modal-edit | docs/audit/frontend-screenshots-round7-final/overlays/390x844-job-modal-edit.png | PASS | ms=9889 |
| 390x844 | target-table-picker | docs/audit/frontend-screenshots-round7-final/overlays/390x844-target-table-picker.png | PASS | ms=10029 |
| 390x844 | run-detail | docs/audit/frontend-screenshots-round7-final/overlays/390x844-run-detail.png | PASS | ms=7516 |
| 390x844 | history-detail | docs/audit/frontend-screenshots-round7-final/overlays/390x844-history-detail.png | PASS | ms=6442 |
| 390x844 | sql-editor | docs/audit/frontend-screenshots-round7-final/overlays/390x844-sql-editor.png | PASS | ms=6703 |
| 390x844 | modeling-delete-menu | docs/audit/frontend-screenshots-round7-final/overlays/390x844-modeling-delete-menu.png | PASS | ms=7923 |
| 390x844 | confirm-model-delete | docs/audit/frontend-screenshots-round7-final/overlays/390x844-confirm-model-delete.png | PASS | ms=10136 |
| 390x844 | datahealth-contract-editor | docs/audit/frontend-screenshots-round7-final/overlays/390x844-datahealth-contract-editor.png | PASS | ms=8818 |

#### Warnings disposition（Web check + audit；逐类 owner/处置/期限；不静默删 warning）

| 来源 | 规则/类别 | 数量 | 新增/历史 | 分类（可修复/例外/已清理） | owner | 处置/抑制理由 | 清理期限 |
|---|---|---|---|---|---|---|---|
| Web check (eslint) | @typescript-eslint/no-explicit-any | 200 | Round7 baseline 历史（最终以 final check 为准） | 历史/例外（不静默 disable；R8 计划） | perf-jank | 保留并在 warnings disposition 记录；不静默删 warning | 2026-12-31 |
| Web check (eslint) | vue/require-default-prop | 2 | Round7 baseline 历史（最终以 final check 为准） | 历史/例外（不静默 disable；R8 计划） | pagination-web | 保留并在 warnings disposition 记录；不静默删 warning | 2026-12-31 |
| Audit | tiny-fonts | 70 | Round6/Round7 历史 | 历史/例外（audit 规则） | audit-infra | 保留并逐类 disposition；不静默删 | 2027-02-28 |
| Audit | ellipsis-accessible | 5 | Round6/Round7 历史 | 历史/例外（audit 规则） | audit-infra | 保留并逐类 disposition；不静默删 | 2027-02-28 |
| Audit | diag-abort-unattributed | 2 | Round6/Round7 历史 | 历史/例外（audit 规则） | audit-infra | 保留并逐类 disposition；不静默删 | 2027-02-28 |

## 11. strict evidence 每项 producer 与 validator 的实际 command / exit code / 时间（自动）

每项证据的 producer 字段来自实际 producer 运行（写入 evidence JSON 顶层并经 producer runlog 校验）；validator 运行单独记录在 runlog.validator_runs 与 manifest.validator*；**不得用 validator exit 0 填 producer 结果**。producer passed + validator failed → 整体 failed；缺 producer/validator runlog → blocked/failed，不猜 passed。

| key | producer status/exit | producer started → finished (UTC) | producer command | validator status/exit | validator started → finished (UTC) | validator command | overall |
|---|---|---|---|---|---|---|---|
| audit_regression | passed / 0 | 2026-12-17 16:45:28Z → 2026-12-17 16:50:53Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_audit.mjs --base=http://127.0.0.1:18877 --auth-base=http://127.0.0.1:18888 --user=admin --pass=*** --qa-allow-unreachable-doris --out=d… | passed / 0 | 2026-12-17 17:27:48Z → 2026-12-17 17:27:49Z | node scripts/round7_validate_evidence.mjs --key=audit_regression --kind=audit --file=docs/audit/frontend-audit-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| audit_selftest | passed / 0 | 2026-12-17 16:51:53Z → 2026-12-17 16:54:14Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_audit_selftest.mjs --json=docs/audit/frontend-audit-selftest-round7-final.json --audit-json=docs/audit/frontend-audit-round7-final.json | passed / 0 | 2026-12-17 17:27:49Z → 2026-12-17 17:27:49Z | node scripts/round7_validate_evidence.mjs --key=audit_selftest --kind=audit_selftest --file=docs/audit/frontend-audit-selftest-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| behavior_regression | passed / 0 | 2026-12-17 16:46:04Z → 2026-12-17 16:48:59Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_behavior.mjs --base=http://127.0.0.1:18877 --qa-allow-unreachable-doris=1 --json=docs/audit/frontend-behavior-round7-final.json | passed / 0 | 2026-12-17 17:27:50Z → 2026-12-17 17:27:51Z | node scripts/round7_validate_evidence.mjs --key=behavior_regression --kind=behavior --file=docs/audit/frontend-behavior-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| capture | passed / 0 | 2026-12-17 16:45:13Z → 2026-12-17 16:48:23Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_capture.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-capture-round7-final.json --out=docs/audit/frontend-screenshots-ro… | passed / 0 | 2026-12-17 17:27:49Z → 2026-12-17 17:27:49Z | node scripts/round7_validate_evidence.mjs --key=capture --kind=capture --file=docs/audit/frontend-capture-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| draft_concurrency_regression | passed / 0 | 2026-12-17 16:54:38Z → 2026-12-17 17:00:28Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_draft_concurrency.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-draft-concurrency-round7-final.json | passed / 0 | 2026-12-17 17:27:52Z → 2026-12-17 17:27:53Z | node scripts/round7_validate_evidence.mjs --key=draft_concurrency_regression --kind=draft_concurrency --file=docs/audit/frontend-draft-concurrency-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.jso… | passed |
| draft_recovery_regression | passed / 0 | 2026-12-17 16:50:27Z → 2026-12-17 16:54:14Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_draft_recovery.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-draft-recovery-round7-final.json | passed / 0 | 2026-12-17 17:27:51Z → 2026-12-17 17:27:52Z | node scripts/round7_validate_evidence.mjs --key=draft_recovery_regression --kind=draft_recovery --file=docs/audit/frontend-draft-recovery-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| job_safety_regression | passed / 0 | 2026-12-17 16:46:28Z → 2026-12-17 16:49:56Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_job_safety.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-job-safety-round7-final.json | passed / 0 | 2026-12-17 17:27:51Z → 2026-12-17 17:27:51Z | node scripts/round7_validate_evidence.mjs --key=job_safety_regression --kind=job_safety --file=docs/audit/frontend-job-safety-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| jobs_cursor | passed / 0 | 2026-12-17 16:45:07Z → 2026-12-17 16:46:11Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_cursor_round4.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-jobs-cursor-round7-final.json | passed / 0 | 2026-12-17 17:27:50Z → 2026-12-17 17:27:50Z | node scripts/round7_validate_evidence.mjs --key=jobs_cursor --kind=jobs_cursor --file=docs/audit/frontend-jobs-cursor-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| jobs_ime_after | passed / 0 | 2026-12-17 16:26:10Z → 2026-12-17 16:26:37Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_ime_round7.mjs --base=http://127.0.0.1:18877 --phase=after --json=docs/audit/frontend-jobs-ime-round7-after.json | passed / 0 | 2026-12-17 17:27:47Z → 2026-12-17 17:27:47Z | node scripts/round7_validate_evidence.mjs --key=jobs_ime_after --kind=jobs_ime --file=docs/audit/frontend-jobs-ime-round7-after.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| jobs_inp_after | passed / 0 | 2026-12-17 16:36:08Z → 2026-12-17 16:43:01Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_inp_round7.mjs --phase=after --base=http://127.0.0.1:18877 --n=20 --warmup=1 --trace-samples=1 --label=quiet --json=docs/audit/fro… | passed / 0 | 2026-12-17 17:27:47Z → 2026-12-17 17:27:48Z | node scripts/round7_validate_evidence.mjs --key=jobs_inp_after --kind=jobs_inp --file=docs/audit/frontend-jobs-inp-round7-after.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| jobs_virtual | passed / 0 | 2026-12-17 16:45:10Z → 2026-12-17 16:52:12Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_virtual_round5.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-jobs-virtual-round7-final.json | passed / 0 | 2026-12-17 17:27:49Z → 2026-12-17 17:27:50Z | node scripts/round7_validate_evidence.mjs --key=jobs_virtual --kind=jobs_virtual --file=docs/audit/frontend-jobs-virtual-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| pagination_regression | passed / 0 | 2026-12-17 16:44:53Z → 2026-12-17 16:45:56Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_pagination_round3.mjs --base=http://127.0.0.1:18877 --real-cursor=1 --json=docs/audit/frontend-pagination-round7-final.json | passed / 0 | 2026-12-17 17:27:51Z → 2026-12-17 17:27:51Z | node scripts/round7_validate_evidence.mjs --key=pagination_regression --kind=pagination --file=docs/audit/frontend-pagination-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| perf_runs_after | passed / 0 | 2026-12-17 17:03:59Z → 2026-12-17 17:21:07Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_perf_round7_runs.mjs --phase=after --base=http://127.0.0.1:18877 --out=docs/audit/frontend-perf-round7-runs-after.json --traces=docs/au… | passed / 0 | 2026-12-17 17:27:48Z → 2026-12-17 17:27:48Z | node scripts/round7_validate_evidence.mjs --key=perf_runs_after --kind=jobs_perf --file=docs/audit/frontend-perf-round7-runs-after.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| review_regression | passed / 0 | 2026-12-17 16:59:09Z → 2026-12-17 17:00:39Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_review_checks.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-review-round7-final.json --shots=docs/audit/frontend-review-… | passed / 0 | 2026-12-17 17:27:54Z → 2026-12-17 17:27:55Z | node scripts/round7_validate_evidence.mjs --key=review_regression --kind=review --file=docs/audit/frontend-review-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| visual_metrics_regression | passed / 0 | 2026-12-17 16:49:24Z → 2026-12-17 16:51:58Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_visual_metrics.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-visual-metrics-round7-final.json | passed / 0 | 2026-12-17 17:27:53Z → 2026-12-17 17:27:53Z | node scripts/round7_validate_evidence.mjs --key=visual_metrics_regression --kind=visual_metrics --file=docs/audit/frontend-visual-metrics-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-round7.json | passed |
| visual_metrics_selftest | passed / 0 | 2026-12-17 16:52:54Z → 2026-12-17 16:58:38Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_visual_metrics_selftest.mjs --json=docs/audit/frontend-visual-metrics-selftest-round7-final.json | passed / 0 | 2026-12-17 17:27:53Z → 2026-12-17 17:27:54Z | node scripts/round7_validate_evidence.mjs --key=visual_metrics_selftest --kind=visual_metrics_selftest --file=docs/audit/frontend-visual-metrics-selftest-round7-final.json --runlog=docs/audit/frontend-evidence-runlog-rou… | passed |

自动汇总：evidence 16 项 —— **passed 16 / failed 0 / blocked 0 / skipped 0**；测试断言合计 1347/1347（failed 断言 0）；warning 对象合计 79；failure 对象合计 0。 `evidence_all_exit_zero` 由 strict checker 按 producer 真实 exit_code 计算（blocked/skipped 不参与；manifest 不自证）。

#### 全部 evidence 明细摘要（自动）

| key | kind | status | exit_code | total/passed/failed/warnings/failures | data_source | declared_only |
|---|---|---|---|---|---|---|
| audit_regression | audit | passed | 0 | 805/805/0/77/0 | real | http, allowlist_hits, requestfailed_failed, requestfailed_canceled, source_stable, served_stable |
| audit_selftest | audit_selftest | passed | 0 | 134/134/0/0/0 | mock | — |
| behavior_regression | behavior | passed | 0 | 72/72/0/2/0 | mixed | legacy_total, legacy_passed, audit_checks_total, audit_checks_passed, source_stable, served_stable, http, allowlist_hits |
| capture | capture | passed | 0 | 18/18/0/0/0 | real | cleanup_errors, page_errors, console_errors |
| draft_concurrency_regression | draft_concurrency | passed | 0 | 14/14/0/0/— | mixed | — |
| draft_recovery_regression | draft_recovery | passed | 0 | 16/16/0/0/— | mixed | — |
| job_safety_regression | job_safety | passed | 0 | 19/19/0/0/— | mixed | — |
| jobs_cursor | jobs_cursor | passed | 0 | 16/16/0/0/0 | mixed | status, data_source, mode, source_stable, served_stable, mock_checks, real_qa_checks, mock_data_source, real_qa_data_source |
| jobs_ime_after | jobs_ime | passed | 0 | 22/22/0/0/— | real | total_checks, checks |
| jobs_inp_after | jobs_inp | passed | 0 | 5/5/0/0/— | mock | — |
| jobs_virtual | jobs_virtual | passed | 0 | 25/25/0/0/0 | mixed | status, data_source, mode, source_stable, served_stable, mock_checks, real_checks, append_pages, virtualized_rows_max, big_group_kids |
| pagination_regression | pagination | passed | 0 | 20/20/0/0/0 | mixed | mode, source_stable, served_stable, mocked_history_checks, real_legacy_checks, real_cursor_checks, real_cursor_all_503_expected_qa, jobs_parallel_check |
| perf_runs_after | jobs_perf | passed | 0 | 10/10/0/0/0 | mixed | scenarios_total, scenarios_ok, valid_measured_samples, traces, anomalies |
| review_regression | review | passed | 0 | 80/80/0/0/0 | real | — |
| visual_metrics_regression | visual_metrics | passed | 0 | 70/70/0/0/0 | real | route_checks_expected, routeChecks, contrastBadTotal, touchBadTotal, desktopCompactControls, h1Missing, h1Duplicate, alignMismatch, overflow, touchBadMobile, contrastTop |
| visual_metrics_selftest | visual_metrics_selftest | passed | 0 | 21/21/0/0/— | mock | — |

> `declared_only` 字段无法由 checker 从逐条明细独立重算，已在 manifest 中显式标注；其余可由明细重算的字段均由 checker 重算。

## 12. 新增/更新单元测试、组件测试、浏览器 E2E 与测试明细 / 测试文件 SHA256

Round7 实测汇总（d93c3e9）：Web 594/594、check 0 errors/202 warnings、build index-rDJHpseP.js 198353B sha 61AA440D…；Rust 411/0/1；audit 805/805；capture 18/18；review 80/80；visual 70/70；E2E 全绿；IME after 22/22；Jobs INP after evidence valid target 2/5 NOT_MET；Runs INP after owner evidence 4/5 NOT_MET；pipeline after 8/8 但 harness 15/16 check 口径 bug exit1；CI blocked。

#### R7 新增/更新测试（单元 / 组件 / 浏览器 E2E；对应问题 ID）

| 类型 | 测试文件/脚本 | 覆盖内容 | 对应问题 | 命令/结果 | 说明 |
|---|---|---|---|---|---|
| 单元/组件 | web/src/components/jobs/__tests__/JobsSearchBox.test.ts | R7-01：真实 DOM composition 序列（中间态不 emit/end 单次 emit/最终 input 去重）、组合态 Enter/Escape 不 commit/clear、keyCode229/isComposing、props 回填 | R7-01 | JobsSearchBox 6/6；Web 594/594 | 更新旧测试+新增 4 条 |
| 浏览器 E2E | scripts/frontend_jobs_ime_round7.mjs → docs/audit/frontend-jobs-ime-round7-after.json | R7-01：真实 Chromium/CDP compositionstart/update/end + 真实键盘 Enter/Escape；22/22 checks | R7-01 | after 22/22 PASS；baseline 13/21 预期失败（extra） | 真实输入法仅浏览器 composition 模拟；非 Android/iOS 系统 IME |
| 单元 | web/src/lib/__tests__/virtualListFenwick.test.ts; virtualListR6.test.ts | R7-02：Fenwick offsets/offsetAt/indexAtOffset/append/truncate/applyHeights/边界/oracle 对照；动态计数 treeNodesVisited/Updated/rebuilds/suffix | R7-02 | Web 594/594 | oracle/边界结构测试 |
| 单元 | web/src/lib/__tests__/runsPipeline.test.ts; RunsHistoryVirtualListR6.test.ts; web/src/views/__tests__/useRunsHistory.test.ts | R7-03：Runs session 组合/轻量 row view/唯一索引/无第二 Map/measuredKeyCount 偏差/append·reset·生命周期有界 | R7-03 | Web 594/594 | 含 1k/5k/10k/25k 结构计数有界与 25 次 reset |
| 单元 | web/src/lib/__tests__/rendererTier.test.ts | R7-04：SwiftShader/软件渲染 tier 判定 + flat+lite 自动降级；真实 GPU 保留 glass；强制开关/诊断 | R7-04 | 10/10 |  |
| 单元/组件 | web/src/lib/__tests__/jobsVirtualList.test.ts; web/src/components/jobs/__tests__/JobsVirtualList.test.ts | R7-04 兼容：Jobs 虚拟化/窗口/焦点/ARIA/动态高度；R7-08 清理 1 条 stale eslint-disable | R7-04, R7-08 | Web 594/594；eslint 203→202 |  |
| 浏览器 E2E | frontend_jobs_inp_round7.mjs → frontend-jobs-inp-round7-after.json | R7-04：Jobs B 五类 INP 独立 n=20；EventTiming/LongTask/分段；target 2/5 PASS | R7-04 | n_valid 20×5；evidence_validation_status=passed；target_verdict=NOT_MET | 未达：search/status-filter/rapid LT 382–486ms |
| 浏览器 E2E | frontend_runs_inp_round7.mjs; frontend_runs_pipeline_round7.mjs; frontend_perf_round7_runs.mjs; frontend_real_cursor_round7.mjs | R7-06/R7-07/R7-03/R7-02：Runs INP 5 交互 n=20（4/5 PASS）、pipeline 8/8（15/16 checks 口径 bug）、memory/mobile/flow、真实 cursor 21/0/1 blocked | R7-02, R7-03, R7-06, R7-07 | 见 §6/§7/§8/§9；Runs INP search NOT_MET；G3/G4 NOT_MET | baseline 缺口/口径 bug 已如实列 |
| 回归 E2E | frontend-audit/capture/review/visual-metrics/jobs-virtual/jobs-cursor/behavior/pagination/job-safety/draft-recovery/draft-concurrency-round7-final.json | Round7 回归：audit 805/805；capture 18/18；review 80/80；visual 70/70；Jobs virtual 25/25；cursor 16/16；behavior 72/72；pagination 20/20；job safety 19/19；draft recovery 16/16；draft concurrency 14/14 | R7-01–R7-08 回归保护 | 全部 0 failed（各 raw 见 §10/§11） | audit selftest 134/134；visual selftest 21/21 |
| 自测 | scripts/__tests__/round7-jobs-inp-adapter-selftest.mjs; round7-evidence-adapters-selftest.mjs; round7-report-claims-selftest.mjs | R7-05：三态状态建模/evidence validation 与 target verdict 分离；Runs INP/Jobs IME adapter；报告门禁/双状态 claims | R7-05 | 48/0、10/0、9/0 passed；Round6 旧 selftest 21/0、15/0 不回归 | 日志 docs/audit/round7-*.log |
| 后端/工具 | rust full lib + integration sec01（rust-round7-final-result.json） | Rust 回归：407 lib + 4 integration passed；fmt/clippy exit0 | R7-05, R7-06 回归保护 | 411 passed / 0 failed / 1 ignored | 真实 cursor backend 相关；见 round7-test-results |

| 套件/命令 | 结果 | 退出码 | 日志/证据 |
|---|---|---|---|
| Web Vitest（npm test） | 594/594 tests passed（42 test files；含 IME/Fenwick/memory/Jobs 单元） | 0 | docs/audit/web-vitest-round7-final.log |
| Web check（npm run check；vue-tsc + eslint） | exit 0；0 errors / 202 warnings（R7 从 203→202：清理 1 条 stale eslint-disable；其余历史 warning 进入 disposition） | 0 | docs/audit/web-check-round7-final.log |
| Web build（npm run build） | exit 0；dist/assets/index-rDJHpseP.js 198353B；sha256 61AA440DF863CD7D8441386C0B94326D6358A02D6184DAC365F22AED9A3D87F4 | 0 | docs/audit/web-build-round7-final.log |
| Rust full lib test（cargo test --lib） | 407 passed / 0 failed / 1 ignored（exit 0；823.09s） | 0 | docs/audit/rust-round7-final-lib-test.log |
| Rust integration sec01 + fmt/clippy | sec01 4 passed / 0 failed；fmt exit0；clippy exit0；总计 411 passed / 0 failed / 1 ignored | 0 | docs/audit/rust-round7-final-result.json |
| Round7 audit（真实 QA 18877 assert records） | 805/805 passed；exit0；warnings 77（70 tiny-fonts + 5 ellipsis + 2 diag-abort） | 0 | docs/audit/frontend-audit-round7-final.json |
| Round7 audit selftest（含 live-audit） | 27/27 scenarios、134/134 checks、exit0 | 0 | docs/audit/frontend-audit-selftest-round7-final.json |
| Round7 audit selftest standalone | 26/26 scenarios、127/127 checks、exit0 | 0 | docs/audit/frontend-audit-selftest-round7-standalone-final.json |
| Round7 capture（双视口 overlay） | 18/18 passed（9 overlays × 2 viewports；18 screenshots；exit0） | 0 | docs/audit/frontend-capture-round7-final.json |
| Round7 review checks | 80/80 passed；exit0 | 0 | docs/audit/frontend-review-round7-final.json |
| Round7 visual metrics | 70/70 routeChecks passed；contrastBad=0 / touchBad=0；exit0 | 0 | docs/audit/frontend-visual-metrics-round7-final.json |
| Round7 visual metrics selftest | 21/21 checks、5/5 scenarios；exit0 | 0 | docs/audit/frontend-visual-metrics-selftest-round7-final.json |
| Round7 Jobs virtual E2E | 25/25 passed；exit0 | 0 | docs/audit/frontend-jobs-virtual-round7-final.json |
| Round7 Jobs cursor E2E | 16/16 passed；exit0 | 0 | docs/audit/frontend-jobs-cursor-round7-final.json |
| Round7 behavior E2E | 72/72 passed（legacy 69/69 + audit 3/3）；exit0 | 0 | docs/audit/frontend-behavior-round7-final.json |
| Round7 pagination E2E（real cursor） | 20/20 passed；exit0 | 0 | docs/audit/frontend-pagination-round7-final.json |
| Round7 job safety E2E | 19/19 passed；exit0 | 0 | docs/audit/frontend-job-safety-round7-final.json |
| Round7 draft recovery E2E | 16/16 passed；exit0 | 0 | docs/audit/frontend-draft-recovery-round7-final.json |
| Round7 draft concurrency E2E | 14/14 passed；exit0 | 0 | docs/audit/frontend-draft-concurrency-round7-final.json |
| Round7 IME after（真实 Chromium composition 事件；ba95662/d93c3e9 修复后） | 22/22 checks passed；exit0；verdict PASS；baseline 旧 dist 13/21 预期失败（extra） | 0 | docs/audit/frontend-jobs-ime-round7-after.json |
| Round7 Jobs INP after（d93c3e9 clean） | 五类 n_valid=20/20 完整测量 → evidence_validation_status=passed；target_verdict=NOT_MET（2/5 PASS：load-more/reset；search/status-filter/rapid LT 382–486 未达）；不写成达标 | 0 | docs/audit/frontend-jobs-inp-round7-after.json |
| Round7 Runs INP after（owner evidence；raw head ba95662，Runs 源码与 d93c3e9 无 diff） | 五类 n_valid=20/20 完整 → evidence_validation_status=passed；target_verdict=NOT_MET（4/5 PASS；search LT244/P95 512 未达）；不写成达标 | 0 | docs/audit/frontend-runs-inp-round7-after.json |
| Round7 Runs pipeline after（owner evidence；d93c3e9 clean；8/8 combos 完整） | 8/8 combos 覆盖；checks 120/128（每个 scenario 15/16；唯一 failed=tree-no-suffix-rebuild 口径 bug：legacy cumulative 初始 fullRebuild 被误当 suffix；实际 lastHeight/lastStructure rebuilds=0 / legacy suffixRebuilds=0）；exit1，不写成 pass；G4 数据完整但 harness check 如实保留 | 1 | docs/audit/frontend-runs-pipeline-round7-after.json |
| Round7 real backend cursor（真实 QA 18877 + SQLite） | 21 passed / 0 failed / 1 blocked；exit0；blocked=view/all 503（Doris 不可达），真实 cursor HTTP/浏览器/故障注入检查其余通过；作为 owner evidence/extra | 0 | docs/audit/frontend-real-cursor-round7.json |
| Round7 selftests：R7-05 jobs_inp adapter / Runs IME adapter / report gate claims | 48/0、10/0、9/0 passed；另 Round6 旧 selftest 21/0、15/0 不回归 | 0 | docs/audit/round7-jobs-inp-adapter-selftest.log |
| GitHub Actions CI（workflow push/run） | blocked：workflow scope 缺失；.github/workflows/ci.yml 未进 main；无 run id；CI 不通过/未运行（如实 blocked，不写成 pass） | — | docs/audit/round7-ci-run.json |

测试文件 SHA256（自动，checker 会重算核对）：

| 测试文件 | total_lines | bytes | sha256 |
|---|---|---|---|
| `scripts/__tests__/round7-evidence-adapters-selftest.mjs` | 74 | 5474 | `dd05e9f365c589f67d0aa4cebb9f827bfc1fbfc2330a4d5cfae3bcd8fc460bf2` |
| `scripts/__tests__/round7-jobs-inp-adapter-selftest.mjs` | 121 | 9722 | `ba32d4c8bada4b1b2c8ceb18595538ef5b3dfebb8379eb90a92b39d64be688ed` |
| `scripts/__tests__/round7-report-claims-selftest.mjs` | 40 | 4028 | `8585159ed19bb5b5b48634a5336733fff44e8a0ce2dcb7a91e45bc41eb9847fe` |
| `web/src/components/jobs/__tests__/JobsSearchBox.test.ts` | 211 | 11958 | `95cc4840b679eedd30e742c14fb1f278c16b4dffdb48ac0c31a93cc4c5452d93` |
| `web/src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts` | 368 | 18477 | `77dfe612a3ad900643245cbd1b2af80f684c63ae408a058667e5c1c058c1af7d` |
| `web/src/lib/__tests__/jobsVirtualList.test.ts` | 536 | 25123 | `3f8e2285ec9001e61b2b4f5e72c237b90e9ecd11246345369c9dd2efbd734a2f` |
| `web/src/lib/__tests__/node-gc-shims.d.ts` | 8 | 412 | `6bf59e19a54fb6a07afdf95263c6857fee70658a19c91db66e30a9a5f0090bd0` |
| `web/src/lib/__tests__/rendererTier.test.ts` | 140 | 10533 | `7222b123213323bc3126e772715172820c7dc2b24bb400fdb1f8839a14ed6628` |
| `web/src/lib/__tests__/runsPipeline.test.ts` | 683 | 35601 | `5693878fb6a3e9b410fe79d7c85029ee86c2aaab523cfba8b47f9ac7aaa23740` |
| `web/src/lib/__tests__/virtualListFenwick.test.ts` | 1200 | 59105 | `0c9e8090652a6971a55989df83c0d0a6da854759d77a5a42e51b582965b47b39` |
| `web/src/views/__tests__/useRunsHistory.test.ts` | 1054 | 44049 | `ef7baf7939be54ed0e7cf77a190d915274810633126f356c91c933c9d30849e5` |

## 13. 未完成项、blocked 项、warning、外部环境限制

**Jobs B INP 未达标/未完成**：target_verdict=NOT_MET；evidence_validation_status=passed；PASS=2/5；详见 §4。
**Runs INP 未达标/未复测**：target_verdict=NOT_MET；evidence_validation_status=passed；不得用 Round5 历史替代。
**Runs memory/mobile**：尚未以本轮 evidence 证明 5k/10k heap 与 mobile LongTask/帧间隔退化显著收敛；详见 §7/§8（如缺数据即覆盖缺口）。
**CI**：GitHub Actions 未成功/未运行/结果未知（blocked）；详见 §14，不能写成 CI 通过。
**真实环境未验证**：真实 Android/iOS 触屏设备、真实硬件 GPU、真实用户 RUM/生产 P75、屏幕阅读器、Safari/Firefox、生产等价 staging DB（如未实际执行）等未验证；详见 §14。

Open items（manifest.open_items）：
- CI（GitHub Actions）未运行/blocked：workflow scope 缺失（真实 push 被拒 `refusing to allow an OAuth App to create or update workflow`），无 run id；见 round7-ci-run.json；不得写成 CI 通过。
- G1 Jobs B INP NOT_MET（2/5 PASS；LT 382–486ms）；G2 Runs INP NOT_MET（4/5；search LT244/P95 512）；G3 NOT_MET（heap 改善但 desktop 1k/5k load/LT 回退、mobile 5k gap/load 回退）；G4 NOT_MET（after 8/8 但 exit1 120/128 harness 口径 bug；baseline 7/8 缺 25k@50）；G5 MET；G6 NOT_MET/blocked；G7 NOT_MET。
- 未验证真实环境：真实生产 HANA/Doris、真实硬件 GPU、真实用户 RUM/P75、真实 Android/iOS 触屏设备、屏幕阅读器、真实中文输入法、Safari/Firefox；详见 §14；mock/QA/headless 证据不描述为生产通过。
- baseline 缺口：pipeline baseline 7/8（25k@50 缺失）；perf baseline 仅 6 loaded 复用 R6 after，flow/25k baseline 未采；Runs INP after 为 ba95662 owner evidence（Runs 源码与 d93c3e9 无 diff）。

headless Edge + SwiftShader 软件渲染；实验室小样本；mock cursor/oversized fixture 不代表生产/Doris/真实 GPU/RUM。
Jobs/Runs INP 与性能数字为实验室测量，非真实用户/真实设备；viewport 模拟不是真机触屏。
Round7 是否有 in-flight tracked docs 导致 collection-time diff 以 evidence/runlog 记录为准；clean collection 优先。

## 14. CI 运行记录、环境、commit SHA、source fingerprint、截图与未验证事项

- 未验证：真实生产 HANA/Doris/生产数据库
- 未验证：真实硬件 GPU
- 未验证：真实用户 RUM/P75
- 未验证：真实 Android/iOS 触屏设备
- 未验证：屏幕阅读器/真实中文输入法/Safari/Firefox
- 未验证：GitHub Actions（以 round7-ci-run 为准）


CI 状态（自动）：status=`blocked`，workflow_in_main=`null`，actions_run=`null`，actions_url=`—`；pending 文件=`—`（exists=null）；**pending 文件存在 ≠ 已进 main / 已运行**。

CI run 明细：run_id=`—`，url=`—`，conclusion=`blocked`，head_sha=`—`，event=`—`，workflow=`[object Object]`。

CI blocked_reason=workflow_scope_missing；ci_passed=false；workflow 未进 main / Actions 未运行（见 round7-ci-run.json）；不得写成 CI 通过。

| 环境项 | 值 |
|---|---|
| OS / Node | Windows; Node v26.12.1 |
| Browser / rendering | headless Microsoft Edge (Playwright Chromium) + --disable-gpu；SwiftShader 软件渲染；gpu_verified=false；非真实硬件 GPU/RUM |
| QA after | http://127.0.0.1:18877 — Round7 最终 build index-C9WTqjmB.js（198353B，sha FAAD4E82…） |
| Baseline dist | Round6 final dist index-BDKH8P8M.js（静态 proxy 18886 / R7 baseline 旧 dist） |
| CI | GitHub Actions blocked（workflow scope 缺失；未运行；见 round7-ci-run.json） |

| 截图/目录 | 数量/状态 | 说明 |
|---|---|---|
| docs/audit/frontend-screenshots-round7-final | 以 manifest.screenshots 为准 | audit/capture 双视口截图（若本轮重新采集）；真实 QA 只读；见 §10/附录 B |
| docs/audit/frontend-review-screenshots-round7-final | 如存在 | review 截图若本轮采集；以 manifest 为准 |

未验证真实环境/外部限制：生产数据库（HANA/Doris 生产）、真实硬件 GPU、真实用户 RUM/P75、物理触屏/真实 Android/iOS 设备、屏幕阅读器、真实中文 IME（浏览器 composition 事件不等同全部真实 IME）、Safari/Firefox、GitHub Actions（如未实际成功）等均未验证，不能描述为通过；mock/QA/headless 证据不得描述成生产/真实 GPU/RUM。
未验证真实环境/外部限制：生产数据库（HANA/Doris 生产）、真实 GPU、真实用户 RUM/P75、屏幕阅读器、IME、物理触屏、Safari/Firefox、GitHub Actions 实际运行等均未验证，不能描述为通过；mock/QA/headless 证据不得描述成生产/真实 GPU/RUM。

## 15. Round7 放行门槛判定 与 下一轮建议

#### 最终放行门槛（全部满足才可声明“Round7 前端性能整改完成”；否则如实列未达）

| 门槛 | 状态 | 证据/说明 |
|---|---|---|
| G1 Jobs 五类 INP 交互全部达到阈值（median≤200 / P95≤500 / LongTask≤200）且每类 n_valid≥20；evidence validation 与 target verdict 分离 | NOT_MET | after: evidence_validation_status=passed, target_verdict=NOT_MET, target PASS=2/5, measured_complete=5/5 |
| G2 Runs 关键交互 INP 本轮完成复测（n≥20）并达到既定阈值；不得用 Round5 历史替代 | NOT_MET | after: evidence_validation_status=passed, target_verdict=NOT_MET, target PASS=4/5 |
| G3 Runs 5k/10k desktop 与 mobile 不再出现当前量级 heap 与 LongTask/帧间隔退化；提供结构级内存与复杂度数据 | NOT_MET | heap 全降（desktop 5k -26.4%、10k -15.0%；mobile 5k -30.8%、10k -11.7%；25k after 28.78/28.81MB baseline 未采）；但 5k desktop load +78.8%/LT total +49.5%/LT max +53.6%，1k desktop load +66.7%/LT total +52.4%/LT max +95.5%，5k mobile gap max +201.9%/LT total +7.1%/load +13.4%，10k mobile LT max +10.6% → 「不再出现当前量级退化」未成立（保守 NOT_MET）；flow/25k baseline 缺失（flow 仅 after）。详见 §7/§8 与 compare.json。 |
| G4 25k@50 与 25k@100 browser pipeline 覆盖完整（8/8 combos）；append 复杂度与动态测量复杂度分开验证 | NOT_MET | after: 8 scenarios; checks 120/128; coverage 8/8; combos=1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:50,25000:100; dynamic=未验证/待补 |
| G5 IME composition 行为测试通过（真实浏览器 composition 事件；非普通 setValue） | MET | after: 22/22 checks, verdict=PASS, exit=0 |
| G6 严格证据检查通过；CI 实际执行通过（GitHub Actions） | NOT_MET | CI conclusion=blocked; strict checker=最终 checker 复核为准 |
| G7 无 P0/P1 未解决；所有 P2 有明确接受人和后续计划 | NOT_MET | P0/P1 相关门槛未满足: G1, G2, G3, G4；未达项见 §3/§13/§15 |

**放行结论**：**Round7 前端性能整改未完成** —— 6/7 项门槛未满足/未验证（G1:NOT_MET、G2:NOT_MET、G3:NOT_MET、G4:NOT_MET、G6:NOT_MET、G7:NOT_MET）。本报告不声明“Round7 前端性能整改完成”；未完成项、覆盖缺口与真实环境未验证项见 §13/§14。

对未达门槛（G1-G7 中非 MET 项）逐项给出 owner/计划/时间；不得把未达写成通过。
Jobs B INP 逐交互根因整改至五类 median≤200/P95≤500/LongTask≤200 且 n_valid≥20；保持 debounce/Abort/URL/旧列表语义。
Runs memory/mobile/动态高度复杂度：补结构计数、真实设备验证计划、生产等价 staging；Runs INP n≥20 本轮复测并保持 Round5 不替代。
CI 实际运行并记录；warnings 逐项处置；真实 GPU/IME/读屏/Safari/Firefox 按计划验证。

## 附录 A：源码/脚本/报告行数与字节（自动，total_lines 口径）

| 文件 | total_lines | non_empty_lines（参考） | bytes | sha256 |
|---|---|---|---|---|
| `scripts/__tests__/round7-evidence-adapters-selftest.mjs` | 74 | 72 | 5474 | `dd05e9f365c589f67d0aa4cebb9f827bfc1fbfc2330a4d5cfae3bcd8fc460bf2` |
| `scripts/__tests__/round7-jobs-inp-adapter-selftest.mjs` | 121 | 115 | 9722 | `ba32d4c8bada4b1b2c8ceb18595538ef5b3dfebb8379eb90a92b39d64be688ed` |
| `scripts/__tests__/round7-report-claims-selftest.mjs` | 40 | 38 | 4028 | `8585159ed19bb5b5b48634a5336733fff44e8a0ce2dcb7a91e45bc41eb9847fe` |
| `scripts/build_frontend_evidence_manifest.mjs` | 671 | 633 | 33840 | `421a317f2526084010f170b12767cc668843bdc9a4dfbbbf614738511589037c` |
| `scripts/build_round7_report.mjs` | 682 | 644 | 51659 | `63048841e6850d20d2fe875cdd13a7ad98f4b6e3c99884f9a8d422c6b1b67bf7` |
| `scripts/frontend_evidence_consistency.mjs` | 1036 | 992 | 68998 | `64690cca80023c88e89903ccf1ab3ec2d15866055eb02536267b72b525c2029c` |
| `scripts/frontend_jobs_ime_round7.mjs` | 382 | 374 | 23305 | `f2e364965cb54ebae1c4db6dae08292f8638364c593974eafc40cee7b4430280` |
| `scripts/frontend_jobs_inp_round7.mjs` | 835 | 825 | 62275 | `36900bd50473c176de4e8cd84be80f8750a6451ead9aa5030a8eee066fb4c846` |
| `scripts/frontend_perf_round7_compare.mjs` | 226 | 219 | 36201 | `605718ba5d2ec1bc7f29b968508f434565fbe9f803c782f4f36090748a2c4c68` |
| `scripts/frontend_perf_round7_runs.mjs` | 283 | 274 | 29386 | `3ba7fbcd8af0207c81196531f8cc9f58b6238508e99ecef4c97fce31702b59f4` |
| `scripts/frontend_real_cursor_round7.mjs` | 1192 | 1158 | 77516 | `3d7096586f67e2e69314810f60e33f4c75e58a4cfc67ad3e5bbe91827d4e6dad` |
| `scripts/frontend_runs_inp_round7.mjs` | 549 | 538 | 46538 | `962048287fd4ae188d3b393825821c373da07a3bc864c8b656dfd2bb9a8e3411` |
| `scripts/frontend_runs_pipeline_round7.mjs` | 392 | 388 | 30882 | `cba8ed75eed1601c24ffcd51edbe24664c8144d2fd01be7086a7f9e73aaa35ed` |
| `scripts/lib/evidence-common.mjs` | 1474 | 1412 | 97035 | `fd8c93583e75ced04337b614526a5f62998c795917d2447c428979a05ffede21` |
| `scripts/lib/perf-round7-lib.mjs` | 828 | 802 | 50902 | `332aa098451459c06b1291f1544c180d84d2fd0ed4306ebd69cb969e32552515` |
| `scripts/round7_check_impl.mjs` | 1035 | 996 | 87935 | `a889b062a2bda98be244b28f2fca3a012b3e206b5b52d854b5a9ab4482704cf1` |
| `scripts/round7_lib.mjs` | 219 | 205 | 13657 | `ffd4f611b6706fdedf64177263a75fff883686e3b23d0670d37669b9d295acc2` |
| `scripts/round7_manifest_impl.mjs` | 836 | 811 | 52203 | `549828c036ac896cd4df0258cea864c3cc51b629fbe6abe1a7f13016923e7598` |
| `scripts/round7_mock_signals.mjs` | 294 | 286 | 18804 | `ba130540c3910fa51d56b07c076283e38719dae20f96d082f52f2b99fa496b21` |
| `scripts/round7_report_claims.mjs` | 316 | 302 | 23327 | `b3daee451ea301068df614f7dc61312dd65846c283b596c37888a0d065a5aa5a` |
| `scripts/round7_run_evidence.mjs` | 648 | 633 | 36107 | `71ee54e1faf3ea3bf412ee3a89a67a6f8f8ade67f8bcc725bd64df62b1f0a50b` |
| `scripts/round7_validate_evidence.mjs` | 142 | 132 | 11593 | `c3622589cbd5c7fca060717f270e51f5bb39adb9697654a5048992c1d0b88747` |
| `web/src/components/jobs/JobsSearchBox.vue` | 283 | 278 | 10451 | `fa735f24c2119919cb3cb410eb6babf4e1d0173edee9aca7eee7613015b62a8f` |
| `web/src/components/jobs/__tests__/JobsSearchBox.test.ts` | 211 | 198 | 11958 | `95cc4840b679eedd30e742c14fb1f278c16b4dffdb48ac0c31a93cc4c5452d93` |
| `web/src/components/runs/RunsHistoryVirtualList.vue` | 879 | 844 | 33899 | `a86d1d94763af93a325bfa6d440fd6f96402aeb6e9cdaf47fddfd588e0d948e4` |
| `web/src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts` | 368 | 356 | 18477 | `77dfe612a3ad900643245cbd1b2af80f684c63ae408a058667e5c1c058c1af7d` |
| `web/src/lib/__tests__/jobsVirtualList.test.ts` | 536 | 511 | 25123 | `3f8e2285ec9001e61b2b4f5e72c237b90e9ecd11246345369c9dd2efbd734a2f` |
| `web/src/lib/__tests__/node-gc-shims.d.ts` | 8 | 8 | 412 | `6bf59e19a54fb6a07afdf95263c6857fee70658a19c91db66e30a9a5f0090bd0` |
| `web/src/lib/__tests__/rendererTier.test.ts` | 140 | 135 | 10533 | `7222b123213323bc3126e772715172820c7dc2b24bb400fdb1f8839a14ed6628` |
| `web/src/lib/__tests__/runsPipeline.test.ts` | 683 | 667 | 35601 | `5693878fb6a3e9b410fe79d7c85029ee86c2aaab523cfba8b47f9ac7aaa23740` |
| `web/src/lib/__tests__/virtualListFenwick.test.ts` | 1200 | 1146 | 59105 | `0c9e8090652a6971a55989df83c0d0a6da854759d77a5a42e51b582965b47b39` |
| `web/src/lib/rendererTier.ts` | 271 | 255 | 11089 | `c47c9f8229ceb81497521dcf6edfdba66e120d3ce25c613c7066922b9ad2f751` |
| `web/src/lib/runsPipeline.ts` | 770 | 740 | 30131 | `08d1c1ef45af80ecddd4e305eaa8ebfeede2535d1e531caf94130d167254c14d` |
| `web/src/lib/virtualList.ts` | 1309 | 1252 | 50150 | `0665a13bedb100cbb879fc799e67e8d43c43bdf4141ba51888d357ab52979f50` |
| `web/src/main.ts` | 31 | 26 | 1852 | `17d6725bfee5f91b706c53c280036b7a79fde53def724d36e4266bf088a169b8` |
| `web/src/views/Runs.vue` | 1551 | 1480 | 80468 | `01daaa0ebdea2fe3ffa5d82fb88f683e5c96d74a6b463fae295567e1cdd682f1` |
| `web/src/views/__tests__/useRunsHistory.test.ts` | 1054 | 993 | 44049 | `ef7baf7939be54ed0e7cf77a190d915274810633126f356c91c933c9d30849e5` |
| `web/src/views/useRunsHistory.ts` | 875 | 817 | 33642 | `88148180fcfa3a713649f369bf30e2adee2a7afc41633021c9ab1e5b44067926` |
| `docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND7_FINAL_REPORT.md`（本报告自身） | 见 manifest.source_line_counts | — | — | 由 checker 校验 live 值（不进入正文表，避免自指） |

## 附录 B：截图（自动遍历目录）

截图合计 **99** 个文件（其中图片 99 个），目录：

- `docs/audit/frontend-review-screenshots-round7-final`：6 个（图片 6；1549929 bytes；tree_sha256 `277a92f19b15743401560d528abd54475a429af6681152d0c8fa891706e8f4e6`）
- `docs/audit/frontend-screenshots-round7-final`：93 个（图片 93；33041968 bytes；tree_sha256 `88754ac5b6b28bee7f76afbe6e39dda4fe4002660926c1f6f330cfb5e85283a7`）

## 附录 C：环境与 CI（自动）

- node: `v26.12.1`；npm: `11.21.0`；playwright: `1.60.0-alpha-1774999321000`
- browsers: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`、`Microsoft Edge (Playwright Chromium, headless) 159.0.4402.55`、`chromium 159.0.4402.55`；edge: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`
- os: `{"platform":"win32","type":"Windows_NT","release":"10.0.26100","version":"Windows Server 2025 Datacenter","arch":"x64","cpus":16,"total_memory_mb":49152}`；timezone: `Asia/Shanghai`；locale: `zh-CN`
- per-evidence environment_id：audit_regression=`env-c040104a7915`(evidence)、audit_selftest=`env-c040104a7915`(evidence)、behavior_regression=`env-c040104a7915`(evidence)、capture=`env-c040104a7915`(evidence)、draft_concurrency_regression=`env-f73bff572aae`(evidence)、draft_recovery_regression=`env-f73bff572aae`(evidence)、job_safety_regression=`env-f73bff572aae`(evidence)、jobs_cursor=`env-c040104a7915`(evidence)、jobs_ime_after=`env-38ebfb8dfb7f`(evidence)、jobs_inp_after=`env-38ebfb8dfb7f`(evidence)、jobs_virtual=`env-38ebfb8dfb7f`(evidence)、pagination_regression=`env-c040104a7915`(evidence)、perf_runs_after=`env-41f76c785a0a`(evidence)、review_regression=`env-f73bff572aae`(evidence)、visual_metrics_regression=`env-f73bff572aae`(evidence)、visual_metrics_selftest=`env-d7db101b4a1a`(evidence)

## 附录 D：manifest 验证/一致性与复核命令

- producer/validator 分离：evidence JSON 顶层为 producer 实际运行字段；validator 运行单独记录于 runlog.validator_runs 与 manifest.evidence[].validator*；manifest 记录 head_at_generation/report_commit 的 ancestry 关系。
- strict checker：`node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round7-final.json --json=docs/audit/frontend-evidence-consistency-round7-final.json`（push 后追加 `--require-remote` 复核远端可达性）。
- 复核顺序：producer runner → validator runner → evidence commit B → manifest draft → report → manifest final → report commit C → 回填 report_commit 重建 report/manifest → 交付 commit D → consistency。

> 本报告自动数值区块未手工统计；均可由 `scripts/frontend_evidence_consistency.mjs` 对照 manifest/evidence/runlog/源码重算。叙述/结构化数据来自 spec.report_sections / spec.round7_report（lead 提供，报告生成器不编造未提供的实测值）。

