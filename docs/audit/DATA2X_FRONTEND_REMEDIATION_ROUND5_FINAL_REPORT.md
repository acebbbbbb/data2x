# DATA2X 前端第五轮整改最终报告（Round 5）

> 本报告由 `scripts/build_round5_report.mjs` 根据 round5 strict manifest（producer/validator 分离）、各 evidence JSON、runlog 与 spec.round5_report 自动生成；
> SHA、producer/validator 命令/exit/时间、证据状态、行数/字节、测试计数、截图数、性能前后值、Mock/real、Doris/audit 状态、环境、CI 等自动区块不得人工改写。
> 叙述性章节来自 spec.report_sections；本轮结构化数据来自 spec.round5_report。修改报告后必须重新运行生成器与 manifest（report hash 绑定）。

- manifest：`docs/audit/frontend-remediation-round5-final.json`（schema `data2x.frontend-evidence-manifest/v3`，mode `round5-strict`）
- code_head `06d2cee78a2141832fa5028ef75a3fa773f8b1a6`；evidence_head `e0b4d9f8a33734c86e53efb2abb38943557683e0`；report_commit `99f975d8ba1011b7bc483f60356588b0217c7753`；branch `main`
- runlog：`docs/audit/frontend-evidence-runlog-round5.json`（sha256 `eee8d4ac95be0a3d37a383987c4e6d33f2033ecee56fe4b7944388d52527aeff`；producer_runs=17，validator_runs=17）

## 1. 本轮 code_head / evidence_head / report_commit / branch / source fingerprint（自动）

| 项 | 值 |
|---|---|
| code_head（被测源码 commit） | `06d2cee78a2141832fa5028ef75a3fa773f8b1a6` |
| evidence_head（证据 commit；含 evidence/runlog/截图/extra） | `e0b4d9f8a33734c86e53efb2abb38943557683e0` |
| report_commit（首次交付报告/manifest 的 commit） | `99f975d8ba1011b7bc483f60356588b0217c7753` |
| head_at_generation（manifest 生成时 HEAD） | `99f975d8ba1011b7bc483f60356588b0217c7753`（role=post_evidence_generation_head） |
| branch | `main` |
| source_fingerprint_sha256 | `5c11adc0706a048ab4e8a35b5e4d4770c66ebae7d533ab00169d061037db8eec` |
| worktree_clean / source_stable | true / true |
| git_diff_binary_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| untracked_manifest_sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| baseline_head（同工作量/文件规模基线） | `fe1e2949e40b7ddd7957102d33f605cb7c7306aa` |
| report sha256（本报告） | 见 manifest.report（提交后由 checker 校验；报告不自引用自身 hash） |

链关系（strict checker 硬校验）：`code_head → evidence_head → head_at_generation → 当前 HEAD`；`evidence_head → report_commit → 当前 HEAD`（report_commit 的 tree 必须包含本报告）。`head_at_generation` 存在性用 `git cat-file -e <sha>^{commit}`，并要求被 `refs/heads/<branch>` 包含；`--require-remote` 时还要求远端 main 已包含（push 后复核）。证据 commit 之后只允许 `docs/audit/` 变更，否则 stale。

源码绑定说明：worktree_clean/source_fingerprint 来自 producer runlog 在**证据执行时**（`code_head`）采集的 clean state；`docs/audit` 与 `data/_testtmp` 从源码指纹排除（避免证据/报告自指），不得排除源码/测试/配置/生产脚本。

## 2. 修改文件清单与对应问题 ID（自动表 + 叙述）

| 文件 | 问题 ID | 修改说明 |
|---|---|---|
| web/src/views/Jobs.vue | JOBS-VIRTUAL-01 / JOBS-DATA-02 | Jobs 接入真正虚拟列表 + 增量数据模型/append；保留现有操作/URL/筛选/加载更多 |
| web/src/views/useJobsListModel.ts | JOBS-DATA-02 | Jobs 增量模型：cursor 追加/派生状态增量化/cache 失效 |
| web/src/components/jobs/JobsVirtualList.vue | JOBS-VIRTUAL-01 | Jobs 虚拟化行/组窗口渲染（含 500-child 大组行级虚拟化） |
| web/src/lib/jobsVirtualList.ts | JOBS-VIRTUAL-01 | Jobs 虚拟窗口/行高/键盘焦点辅助 |
| web/src/views/Runs.vue | RUNS-STICKY-01 / RUNS-CACHE-02 / RUNS-INP-03 | Runs sticky 索引/缓存生命周期/搜索输入优化接入 |
| web/src/views/useRunsHistory.ts | RUNS-STICKY-01 / RUNS-CACHE-02 | Runs 预建 sticky 索引/二分、measured cache 清理、append fast path |
| web/src/components/runs/RunsHistoryVirtualList.vue | RUNS-STICKY-01 | Runs sticky 二分/窗口渲染接入 |
| web/src/components/runs/RunsSearchInput.vue | RUNS-INP-03 | Runs 搜索输入组件（受控/输入优化） |
| web/src/lib/runsStickyIndex.ts | RUNS-STICKY-01 | Runs sticky 预建索引 + 二分查找（O(log G)） |
| web/src/lib/virtualList.ts | RUNS-STICKY-01 / JOBS-VIRTUAL-01 | 虚拟列表公共窗口/动态行高辅助（增量） |
| scripts/frontend_audit.mjs | AUDIT-01 | Legacy audit .card/.stat 分类修复（半透明 inline 徽标不算内容卡）；保留透明内容卡负向 |
| scripts/frontend_audit_selftest.mjs | AUDIT-01 | audit 自测扩展（.stat.err 误报/负向） |
| scripts/lib/audit-cards.mjs | AUDIT-01 | 内容卡/徽标分类 helper |
| scripts/frontend_jobs_virtual_round5.mjs | JOBS-VIRTUAL-01 / JOBS-DATA-02 / EVIDENCE-01 | Jobs virtual E2E producer（同工作量 loaded-state/500-child bigGroup/真实 QA/mock 2000） |
| scripts/frontend_jobs_cursor_round4.mjs | JOBS-DATA-02 / EVIDENCE-01 | Jobs cursor E2E 升级到 round5 schema/输出 |
| scripts/frontend_runs_virtual_round5.mjs | RUNS-STICKY-01 / RUNS-CACHE-02 / EVIDENCE-01 | Runs sticky/cache/append/virtual E2E producer |
| scripts/frontend_runs_inp_round5.mjs | RUNS-INP-03 / EVIDENCE-01 | Runs INP n=20 真实键盘交互 producer（含 partial-query 误标修正） |
| scripts/frontend_perf_round5_jobs.mjs | PERF-FAIR-01 / EVIDENCE-01 | Jobs A/B 同工作量 benchmark producer |
| scripts/frontend_perf_round5_runs.mjs | PERF-FAIR-01 / EVIDENCE-01 | Runs A/B 同工作量 benchmark producer |
| scripts/frontend_perf_round5_compare.mjs | PERF-FAIR-01 / EVIDENCE-01 | perf before/after compare generator |
| scripts/frontend_runs_compare_round5.mjs | PERF-FAIR-01 / RUNS-INP-03 / EVIDENCE-01 | Runs sticky/cache/INP comparison generator |
| scripts/lib/perf-round5-lib.mjs | PERF-FAIR-01 | perf A/B common mock/fixture/scenario lib |
| scripts/round5_lib.mjs | EVIDENCE-01 | Round5 v3 schema/head/report-commit/payload/producer 字段库 |
| scripts/round5_mock_signals.mjs | EVIDENCE-01 | mock 分类/核对（page.route/fixture/synthetic DB/mock delay/mocked data） |
| scripts/round5_run_evidence.mjs | EVIDENCE-01 | producer/validator 分离 runner（真实 producer exit/时间/command；validator 独立） |
| scripts/round5_validate_evidence.mjs | EVIDENCE-01 | 只读 validator（producer 字段/runlog/payload/summary/mock/env） |
| scripts/round5_manifest_impl.mjs | EVIDENCE-01 | v3 manifest builder（producer/validator 分开、head_at_generation/report_commit、缺 runlog→blocked） |
| scripts/round5_check_impl.mjs | EVIDENCE-01 | v3 strict checker（producer/validator/overall/head/report_commit/mock/stale） |
| scripts/build_round5_report.mjs | EVIDENCE-01 | Round5 报告生成器/claims |
| scripts/build_frontend_evidence_manifest.mjs | EVIDENCE-01 | 入口 round5 v3 分派 |
| scripts/frontend_evidence_consistency.mjs | EVIDENCE-01 | 入口 round5 v3 checker 分派 |
| scripts/lib/evidence-common.mjs | EVIDENCE-01 | 新增 runs_inp/jobs_virtual/runs_virtual_round5 适配 |
| scripts/__tests__/round5-evidence-selftest.mjs | EVIDENCE-01 | Round5 自测 84 assertions（§8.4 1..12 + missing runlog + remote） |
| scripts/lib/jobs-diag-state.mjs | JOBS-VIRTUAL-01 / EVIDENCE-01 | Jobs 虚拟列表只读诊断状态（snapshot/accumulator 计数） |
| web/src/components/jobs/__tests__/JobsVirtualList.test.ts | JOBS-VIRTUAL-01 | JobsVirtualList 单元测试（窗口/焦点/ARIA/动态高度） |
| web/src/components/runs/__tests__/RunsHistoryVirtualList.test.ts | RUNS-STICKY-01 / RUNS-CACHE-02 | RunsHistoryVirtualList 单元测试（sticky 二分/append/cache/焦点） |
| web/src/components/runs/__tests__/RunsSearchInput.test.ts | RUNS-INP-03 | RunsSearchInput 单元测试（non-reactive draft/debounce/IME/flush） |
| web/src/lib/__tests__/jobsVirtualList.test.ts | JOBS-VIRTUAL-01 / JOBS-DATA-02 | jobsVirtualList 内核单元测试（增量 accumulator/几何/锚点/窗口） |
| web/src/lib/__tests__/runsStickyIndex.test.ts | RUNS-STICKY-01 | runsStickyIndex 单元测试（upper-bound 二分/增量补 index） |
| web/src/lib/__tests__/virtualList.test.ts | RUNS-CACHE-02 | virtualList cache/append fast path 测试补充 |
| web/src/views/__tests__/useJobsListModel.test.ts | JOBS-DATA-02 / JOBS-VIRTUAL-01 | Jobs 增量模型/虚拟行/缓存失效测试补充 |
| web/src/views/__tests__/useRunsHistory.test.ts | RUNS-CACHE-02 / RUNS-INP-03 | Runs 状态机/cache/debounce/flush 测试补充 |

本轮从 Round4 基线 `fe1e294` 到最终 `06d2cee` 共改动 42 个文件（产品源码/测试 + perf/INP/audit/EVIDENCE 工具与自测）；下表列出每个文件对应的任务/问题 ID 与变更要点（完整 diff 可用 `git diff fe1e294..06d2cee` 复核）。
核心产品修复：Jobs 扁平行级虚拟化 + 会话级增量 accumulator/锚点/焦点 pin（JOBS-VIRTUAL-01 / JOBS-DATA-02）；Runs 预建 sticky 索引 + 二分 O(log G)（RUNS-STICKY-01）、measured cache 生命周期/reset prune + append fast path（RUNS-CACHE-02）、非响应式搜索输入 + 240ms debounce/IME（RUNS-INP-03）；Legacy audit `.card/.stat` 分类与显式虚拟滚动容器识别（AUDIT-01）；EVIDENCE-01 工具链 v3 与 84 项自测；PERF-FAIR-01 A/B 同工作量对比。

## 3. Jobs 虚拟 entry 结构、窗口范围算法、动态行高与键盘焦点策略

Jobs 列表改为**行级扁平虚拟列表**：服务端组级条目由会话级 accumulator 规范化为三类行——`group-header`（g:parentId）、`group-child`（k:parentId:childId）、`loose-job`（j:jobId）；500 子任务大组 = 1 header + 500 child 行，由虚拟窗口决定实际渲染行数（不再整组渲染，也不 `display:none`）。
滚动容器为显式 `[data-jobs-virtual-scroll]`（`div.jobs-vlist`，CSS 高度 clamp(300px,68vh,720px)、`overflow-y:auto`）；内层 spacer 只撑总高度，窗口 ± overscan 内的行才渲染（另有正在聚焦的 pinned 行）；`range/visibleRange` 通过 offsets 二分 O(log n)。
动态行高由 ResizeObserver 实测（如 68→85px 高度差）并用**锚点行 key + 相对偏移**补偿 scrollTop，只从最小变化下标重算 offsets；append 仅延长 offsets/保持 scrollTop。
焦点：focusin 记录 pinnedKey，聚焦行滚出窗口仍保留 DOM 与焦点（不丢到 body）；数据重置/删除使聚焦行被移除时 after-update 兜底聚焦滚动容器；ArrowUp/Down/Home/End/PageUp/PageDown 按行移动并 reveal 目标行。ARIA：容器 role=list、行 role=listitem + aria-posinset/setsize/level/label；只读诊断 `window.__D2X_JOBS_VIRTUAL__.snapshot()` 卸载清理。
E2E（`jobs_virtual` producer，最终 head clean 25/25 通过）覆盖：首屏/连续 50 页 loaded-state/500-child 大组/20 轮 wheel/搜索 240ms 防抖/URL 重放/筛选/排序/picker 懒加载/失败重试/键盘 End/焦点 pin/编辑/删除/运行目标/真实 QA End 与加载更多；结果见 §11 evidence 表。

Jobs 相关证据（自动）：

| key | kind | producer status/exit | validator status/exit | total/passed/failed | warnings |
|---|---|---|---|---|---|
| jobs_cursor | jobs_cursor | passed/0 | passed/0 | 16/16/0 | 0 |
| jobs_virtual | jobs_virtual | passed/0 | passed/0 | 25/25/0 | 0 |
| pagination_regression | pagination | passed/0 | passed/0 | 20/20/0 | 0 |

## 4. Jobs 连续 cursor append 的增量更新机制与复杂度说明

Jobs cursor append 使用**会话级增量 accumulator**：正常加载更多只遍历本页 incoming items（50 条/页），不扫描既有 entries/rows（E2E 诊断 `existingScanned=0`）；纯新增时仅 append 行/offset（O(new rows)），同 entry key 的字段更新原地替换、同 job id 跨角色冲突跳过并计数；`appendHistory`/冲突明细限长，Map/Set 只引用已加载 job 对象。
`appendFrom=旧行数` 走 append 快路径并保持 scrollTop/顶部锚点；新查询、排序、size 变化、重放、刷新或操作后 `appendFrom=null` 全量 setRows、清 measured、回顶。
下表数据来自 `frontend-jobs-virtual-round5-final.json` 的 `mock.append_measurements.checkpoints`（实际测量；`mapWrites/page` 恒定说明只写本页新行；`entries_processed` 为累计 itemsProcessed）。

| pages/loaded | entries processed | set updates | main-thread ms | heap MB | 说明 |
|---|---|---|---|---|---|
| 1 | 50 | lastAppend items=50 added=50 updated=0 skipped=0 conflicts=0；mapWrites/page=250；existingScanned=0(all) | 0.5 | 6.87 | appendHistoryLength=1；lastAppend.durationMs=0.5；avgDurationMs=0.5；maxDurationMs=0.5；renderedEntries=13；domNodes=685；mapWritesConstant=true |
| 2 | 100 | lastAppend items=50 added=50 updated=0 skipped=0 conflicts=0；mapWrites/page=250；existingScanned=0(all) | 0.7 | 6.81 | appendHistoryLength=2；lastAppend.durationMs=0.19999980926513672；avgDurationMs=0.35；maxDurationMs=0.5；renderedEntries=13；domNodes=685；mapWritesConstant=true |
| 10 | 500 | lastAppend items=50 added=50 updated=0 skipped=0 conflicts=0；mapWrites/page=250；existingScanned=0(all) | 3.2 | 8.18 | appendHistoryLength=10；lastAppend.durationMs=0.09999990463256836；avgDurationMs=0.32；maxDurationMs=0.9；renderedEntries=13；domNodes=685；mapWritesConstant=true |
| 20 | 1000 | lastAppend items=50 added=50 updated=0 skipped=0 conflicts=0；mapWrites/page=250；existingScanned=0(all) | 5.1 | 9.96 | appendHistoryLength=20；lastAppend.durationMs=0.19999980926513672；avgDurationMs=0.255；maxDurationMs=0.9；renderedEntries=13；domNodes=685；mapWritesConstant=true |
| 25 | 1250 | lastAppend items=50 added=50 updated=0 skipped=0 conflicts=0；mapWrites/page=250；existingScanned=0(all) | 6.4 | 6.86 | appendHistoryLength=25；lastAppend.durationMs=0.2999997138977051；avgDurationMs=0.256；maxDurationMs=0.9；renderedEntries=13；domNodes=685；mapWritesConstant=true |
| 50 | 2500 | lastAppend items=50 added=50 updated=0 skipped=0 conflicts=0；mapWrites/page=250；existingScanned=0(all) | 10.8 | 8.1 | appendHistoryLength=50；lastAppend.durationMs=0.20000028610229492；avgDurationMs=0.216；maxDurationMs=0.9；renderedEntries=13；domNodes=684；mapWritesConstant=true |

## 5. Jobs 在 100 / 500 / 1,000 / 2,500 条时的 rendered entries、DOM、heap、INP、Long Task

Jobs A 同工作量 UI：loose 50/100/500/1000/2500 已加载行 + 500-child 大组。after 的 rendered entries/DOM 近似恒定（由视口决定，不随已加载行数线性增长）；DOM nodes/heap 与 baseline 同加载量对比见 §9 perf comparison。
注意：A 使用“首响应一次返回 N 条”的 oversized loaded-state **non-contract 夹具**，仅用于同已加载量下 UI 渲染/滚动/DOM/heap 比较，不代表真实 cursor 分页加载性能；B real-flow / B mock-flow 2000 见 fairness 与 perf comparison。
下表为 `frontend-perf-round5-jobs-after.json` 的 n=5 实测（nearest-rank P95=max，headless Edge/--disable-gpu 软件渲染）；INP 在 A 场景未采集（—），交互 INP 见 §8 Runs INP 与 §9 Jobs B INP（NOT_MET）。

| 已加载条数 | rendered entries | DOM nodes | JS heap MB | INP median ms | INP P95 ms | Long Task max ms | 备注 |
|---|---|---|---|---|---|---|---|
| 50 | 12 | 647 | 7.24 | — | — | 1354 | n=5；load median 2104ms / p95 5103ms；rendered_rows_dom=12；longTask median-max=529ms；A loaded-state 非契约夹具 |
| 100 | 12 | 647 | 8.26 | — | — | 836 | n=5；load median 1551ms / p95 2915ms；rendered_rows_dom=12；longTask median-max=370ms；A loaded-state 非契约夹具 |
| 500 | 12 | 647 | 9.06 | — | — | 1088 | n=5；load median 1877ms / p95 2922ms；rendered_rows_dom=12；longTask median-max=445ms；A loaded-state 非契约夹具 |
| 1000 | 12 | 647 | 7.37 | — | — | 859 | n=5；load median 1752ms / p95 2349ms；rendered_rows_dom=12；longTask median-max=462ms；A loaded-state 非契约夹具 |
| 2500 | 12 | 647 | 11.71 | — | — | 623 | n=5；load median 1879ms / p95 3007ms；rendered_rows_dom=12；longTask median-max=292ms；A loaded-state 非契约夹具 |
| 501（1 header + 500 kids 大组） | 16 | 659 | 12.71 | — | — | 496 | 500-child 大组：after rendered_rows_dom=15（非 500 全量）；load median 1553ms；scroll_blank_frames=0 |

Jobs A scale rows 来自 docs/audit/frontend-perf-round5-jobs-after.json scenarios[].metrics（n=5，nearest-rank P95=max；headless/--disable-gpu）。A 的 N 行 loaded-state 是 oversized 首响应 non-contract 夹具，仅用于同已加载量 UI 对比；B 真实 cursor 加载性能见 §9 fairness 与 perf comparison。

## 6. Runs sticky binary search 的实现与比较次数证明

Runs sticky 不再随每次 scrollTop 线性扫 entries：entries 变化时预建升序 `groupEntryIndices`，滚动时对 group 下标做 upper-bound 二分（O(log G)）；比较/命中时实时读 `model.offsetAt(entryIndex)`（不缓存 offset，ResizeObserver 高度/展开行/锚点补偿后仍一致）；`appendFrom` 前缀追加时增量补 group 下标，插入/排序/reset 重建。
最终 after 诊断（sticky_diag）：records/groups/lookups/maxComparisons = 100/1/46/1、1000/10/77/4、5000/50/75/6、10000/100/76/7；`entriesScanned=0`（全部场景）。100/1000/5000/10000 的 maxComparisons 分别 1/4/6/7，均 ≤ ceil(log2(G+1))+2（诊断 bound 3/6/8/9）。
baseline Round4 的 `__D2X_RUNS_VIRTUAL__.snapshot()` 无 sticky 计数/groupEntryIndicesLength → baseline 这些诊断字段如实 N/A，不伪造；after 用诊断计数 + `entriesScanned=0` 证明 O(log G)。

| records | groups | lookup 次数 | 最大比较次数 | 复杂度/说明 |
|---|---|---|---|---|
| 100 | 1 | 46 | 1 | supported=true; stickySeen=24; domRowsAtLoad=16; entriesScanned=0（after 诊断；baseline Round4 无 sticky 计数，如实 N/A） |
| 1000 | 10 | 77 | 4 | supported=true; stickySeen=24; domRowsAtLoad=16; entriesScanned=0（after 诊断；baseline Round4 无 sticky 计数，如实 N/A） |
| 5000 | 50 | 75 | 6 | supported=true; stickySeen=20; domRowsAtLoad=16; entriesScanned=0（after 诊断；baseline Round4 无 sticky 计数，如实 N/A） |
| 10000 | 100 | 76 | 7 | supported=true; stickySeen=20; domRowsAtLoad=16; entriesScanned=0（after 诊断；baseline Round4 无 sticky 计数，如实 N/A） |

## 7. Runs measured cache 清理前后 key 数量、append 行为与多次查询内存数据

Runs measured cache：`VirtualListModel.measured` 按 key 保留 ResizeObserver 实测高度；滚出再滚回保留（不因滚出视口 prune）；**只有 resetToken 变化（新查询/筛选重置）才 prune/清 measured**；append-only load-more 走 fast path（`appendedPerBatch=101`、`rebuiltEntriesPerBatch=0`、`fullRebuilds=0`，保留 measured）。
最终 after 诊断（runs comparison append_cache）：查询序列 measuredKeyCount 有界（queryDiag: query#1 keyword=ACDOCA=17；query#2 keyword=VBAK=17；query#3 keyword=ACDOCA=17）；append 到 loaded=1000 时 measuredKeyCount=37；clear/查询后 loaded=100 时 measuredKeyCount=74。
baseline 无 measuredKeyCount/updateStats 诊断字段 → 如实 N/A；节流/内存测量见 §9 fairness 与 perf comparison（heap 为 performance.memory 非标准实验室值）。

| 阶段/查询序列 | measured keys | heap MB | append 行为 | 说明 |
|---|---|---|---|---|
| query#1 keyword=ACDOCA | 17 | — | lastUpdateMode=suffix; resetSeqChanged=true; prunes=1; prunedKeys=25 | entries=104; rowKeys=100 |
| query#2 keyword=VBAK | 17 | — | lastUpdateMode=suffix; resetSeqChanged=true; prunes=2; prunedKeys=41 | entries=104; rowKeys=100 |
| query#3 keyword=ACDOCA | 17 | — | lastUpdateMode=suffix; resetSeqChanged=true; prunes=3; prunedKeys=57 | entries=104; rowKeys=100 |
| append 10×100 → loaded=1000（loadmore end） | 37 | — | lastUpdateMode=append; appliedMode=append; appended/批=101; rebuilt/批=0; fullRebuilds=0 | rowKeys=1000; uniqueRowKeys=1000; entries=1010; domRows=16; domNodes=725; batches=661/528/1026/319/632/357/384/416/473 |
| 查询序列后 scroll/clear（loaded=100） | 74 | — | updateStats: updates=14; appends=10; suffixRebuilds=4; fullRebuilds=0; prunes=4; prunedKeys=57 | rowKeys=100; domRows=17; domNodes=755; entries=undefined |

## 8. Runs 搜索/筛选完整 INP、Event Timing、trace、API、render、layout 分段结果

Runs 搜索输入 `RunsSearchInput.vue`：`.hsearch-in` 是非响应式本地草稿（只更新原生 input.value + plain 变量/防抖 timer，不逐键触发 Vue 响应式写入）；240ms debounce 后 emit search；IME composition 期间不调度/不 emit，compositionend 后只调度一次；外部 modelValue 变更立即同步并取消 pending timer；pending 反馈为静态图标 + sr-only 状态（无布局位移/动画），父级 `flush()` 在点筛选/快捷日期前应用未防抖草稿。
Runs INP producer（perf-trace，n=20 独立 context 真实键盘输入；mock 1000 单页夹具 + 25ms API 延迟；240ms debounce）：baseline search_inp median 92ms / P95 608ms / max 896ms；**after median 64ms / P95 176ms / max 240ms**；after LongTask max 0ms（baseline 256ms）；e2e median 518.5ms（baseline 560.5ms）/ P95 1145ms（baseline 1918ms）。
目标判定：INP-MEDIAN: MET（baseline 92 → after 64 ms）；INP-P95: MET（baseline 608 → after 176 ms）；LONGTASK: MET（baseline 256 → after 0 ms）；STALE: MET（baseline 0/0/0 → after 0/0/0 ）。**结论 as-is（final 06d2cee clean）：达标项 INP-MEDIAN=64、INP-P95=176、LONGTASK=0、STALE=0/0/0；未达标项 无；targets.verdict=met**；不以 checks 全 0 覆盖未达标项。after 的 P95/median 受尾部/离群样本与软件渲染影响（tail attribution 见 runs comparison inp.tail_attribution/findings）；须与绝对数/原始 samples 一起读，不能宣称整体提升。
**保留的 contended attempt（不作 target 判定）**：`frontend-runs-inp-round5-after-contended.json`（同一 06d2cee；受外部争用）median 244ms / P95 1288ms / max 1488ms / LongTask max 447ms；原始 samples/traces 保留（`runs-inp-after-contended/`），**不删除、不替代 quiet final、不用于 targets**。两轮差异说明软件渲染下实验室数据 run-to-run 变异大；最终 targets 以安静重跑的 `frontend-runs-inp-round5-after.json` 为准。
分段（runs comparison inp.metrics + after trace typing/api-wait phase_stats）见下表；trace 文件路径、top functions、settle/方法限制见 `frontend-runs-inp-round5-after.json` / `frontend-runs-round5-comparison.json`；P95 为 nearest-rank，n=20 实验室值，不是 RUM。

INP/交互样本（n、median、P95、max；真实 Playwright 键盘输入；分 debounce 与 INP）：

| 场景 | n | INP median ms | INP P95 ms | INP max ms | debounce ms | Long Task max ms | 备注 |
|---|---|---|---|---|---|---|---|
| runs-1000-search INP (baseline) | 20 | 92 | 608 | 896 | 240 | 256 | search_e2e_node median=560.5ms p95=1918ms; longtask median-max=0ms; targets verdict=not_met; git_head=fe1e2949; source_stable=false |
| runs-1000-search INP (after, quiet final) | 20 | 64 | 176 | 240 | 240 | 0 | search_e2e_node median=518.5ms p95=1145ms; longtask median-max=0ms; targets verdict=met; git_head=06d2cee7; source_stable=true |
| runs-1000-search INP (after, contended attempt — retained, NOT used for target) | 20 | 244 | 1288 | 1488 | 240 | 447 | search_e2e_node median=1621.5ms p95=2490ms; longtask median-max=0ms; targets verdict=not_met; git_head=06d2cee7; source_stable=true；该轮受外部争用（contended），保留原始样本/traces，不作最终 target 判定 |

INP 分段（Event Timing/API/JSON parse/normalize/render/layout/paint 等，median/P95/max ms）：

| 分段 | median ms | P95 ms | max ms | 说明 |
|---|---|---|---|---|
| 搜索交互 INP 代理（Event Timing，样本最大 interaction duration）ms [search_inp_ms] | 64 | 176 | 240 | baseline median=92; p95=608; max=896; n=20; after median Δ=-28 (-30.4%) |
| web-vitals 6.2.3 onINP ms [web_vitals_oninp_ms] | 76 | 248 | 544 | baseline median=120; p95=608; max=896; n=20; after median Δ=-44 (-36.7%) |
| 键入阶段 max interaction ms [typing_inp_ms] | 64 | 176 | 240 | baseline median=92; p95=608; max=896; n=20; after median Δ=-28 (-30.4%) |
| e2e 墙钟（键入开始→应用完成；含 typing+debounce+API+渲染）ms [search_e2e_node_ms] | 518.5 | 1145 | 1231 | baseline median=560.5; p95=1918; max=2185; n=20; after median Δ=-42 (-7.5%) |
| typing 墙钟（Node，含 Playwright CDP 往返）ms [typing_node_ms] | 241.5 | 652 | 898 | baseline median=253.5; p95=1311; max=1459; n=20; after median Δ=-12 (-4.7%) |
| typing 后→应用完成（含 debounce 240+API 25+渲染）ms [after_typing_to_applied_node_ms] | 279 | 426 | 579 | baseline median=310; p95=590; max=874; n=20; after median Δ=-31 (-10%) |
| 浏览器 typing end→applied（含 debounce）ms [browser_api_wait_ms] | 279.3 | 425.4 | 563.2 | baseline median=310.1; p95=592.1; max=873.5; n=20; after median Δ=-30.8 (-9.9%) |
| search 窗口 LongTask 最大 ms [longtask_max_ms] | 0 | 0 | 0 | baseline median=0; p95=189; max=256; n=20; after median Δ=0 (null%) |
| search 窗口 LongTask 个数 [longtask_count] | 0 | 0 | 0 | baseline median=0; p95=1; max=2; n=20; after median Δ=0 (null%) |
| trace typing / script self | 3.6 | 4.8 | 5.9 | n=20; p75=4.2 |
| trace typing / style/layout self | 11.1 | 14.8 | 16.7 | n=20; p75=11.9 |
| trace typing / LongTask max | 0 | 0 | 134.2 | n=20; p75=0 |
| trace api-wait / script self | 13.2 | 16.2 | 18.1 | n=20; p75=14.2 |
| trace api-wait / style/layout self | 19 | 21.7 | 64.5 | n=20; p75=20 |
| trace api-wait / LongTask max | 0 | 0 | 0 | n=20; p75=0 |

## 9. baseline/after 同工作量说明、不可比较场景说明与性能前后对比

A（同工作量 UI）与 B（端到端流程）不是同一工作量，不能互相相减或替代：A 比较相同已加载行数/单页 loaded-state non-contract 夹具（Jobs 50/100/500/1000/2500 loose + 500-child 大组；Runs 1000/5000/10000）下渲染/滚动/DOM/heap/sticky；B 是真实 cursor/交互流程（Jobs real QA 50/页 + mock 2000；Runs mock 100/1000 多批 + real QA 503 error_state 记录）。
baseline = Round4 old dist 静态快照（index-CL5yjbTK.js，非当前 build；采样时基线工作树因并行修改为 dirty，以 old dist 快照 hash 为准）；after = Round5 最终 build（index-DCm04X3e.js，clean 06d2cee）；两侧同视口 1440×900/DPR1/headless Edge/--disable-gpu/同 n=5（INP n=20）。
perf comparison targets：JOBS-A-DOM-CONST=PASS、JOBS-A-GROUP500=PASS、JOBS-A-RENDERED-WINDOW=PASS、JOBS-A-C-RENDER-WINDOW=INFO、RUNS-A-STICKY=PASS、RUNS-A-RENDER=INFO、RUNS-A-CACHE=PASS、RUNS-A-APPEND=PASS、JOBS-B-INP=NOT_MET、JOBS-B-INP-NOTE=INFO、RUNS-INP=PASS；未达标项保留：JOBS-B-INP（NOT_MET）。自动 regressions 共 12 条（after median 比 baseline 高 ≥10% 的列表，含软件渲染/负载/夹具差异）；**不平均掩盖回退**，逐项列于 §9 与 `frontend-perf-round5-comparison.json`。
Runs B real API 在 QA Doris 不可用时按契约 503 source-unavailable，baseline/after 均记录 error_state，**不作性能对比/回归**（如实列 N/A）；Jobs real QA 数据规模小（首屏 ~69 条/50 entries），不能当大数据性能；mock 数据（Jobs 2000、Runs 100/1000）为确定性合成数据，非生产 Doris/HANA。

| 场景 | baseline 工作量 | after 工作量 | 是否同工作量可比 | 说明 |
|---|---|---|---|---|
| Jobs A：同工作量 UI（loose 50/100/500/1000/2500 + 500-child 大组） | Round4 old dist（r5-baseline-dist，index-CL5yjbTK.js）；/api/** 全 mock；同已加载行数/同视口/同 n=5 | Round5 最终 build（index-DCm04X3e.js）；/api/** 全 mock；同已加载行数/同视口/同 n=5 | 是 | 同工作量（loaded-state oversized 单响应夹具，非契约分页）；仅 UI 渲染/滚动/DOM/heap/sticky 比较，不代表真实 cursor 加载或生产 |
| Jobs B real flow（真实 cursor 50/页 + 交互） | Round4 old dist 静态快照 + proxy→同一 QA 18877 只读 | Round5 最终 build 直连 QA 18877 只读 | 是 | 同一 QA 上游/契约；QA 数据与后端状态在 baseline/after 间可能变化；QA 数据规模小（首屏 69 行/50 entries），不可当大数据性能；baseline source_state=dirty（旧 dist 快照为准） |
| Jobs B mock flow 2000（50/页真实 cursor 加载更多/搜索/状态/重置/快速滚动） | 同一确定性 mock 2000 数据集（Round4 old dist） | 同一确定性 mock 2000 数据集（Round5 最终 build） | 是 | 同数据/同页大小/同真实 Playwright 交互；mock 数据不代表真实 Doris/HANA/生产 |
| Runs A：loaded-state 1000/5000/10000 + cache/append 诊断 | Round4 old dist；单页 oversized loaded-state 夹具；/api/** 全 mock | Round5 最终 build；同夹具/同已加载量/同视口 | 是 | 性能/DOM/heap 同工作量可比；sticky 比较次数/updateStats/measuredKeyCount 等诊断字段 baseline Round4 无 → 如实 N/A，不伪造 baseline 计数 |
| Runs B mock：100 搜索 / 1000 10×100 多批 append（真实 locator 点击） | Round4 old dist；同一确定性 mock 100/1000 数据（100/批） | Round5 最终 build；同一 mock 数据/真实点击 | 是 | 同工作量多批 cursor append；wall-clock 受机器噪声影响，同时看 updateStats/append 诊断 |
| Runs B real flow（真实 QA /api/runs/all） | Round4 old dist 静态快照 + proxy→QA 18877 | Round5 最终 build 直连 QA 18877 | 否（不可比） | QA Doris 不可用→503 source-unavailable（baseline/after 均记录 error_state），不作性能对比/回归；不伪造真实数据 |
| Runs INP：runs-1000-search n=20（真实 Playwright 键盘输入，240ms debounce，mock 1000 单页夹具 + 25ms API 延迟） | Round4 old dist；同 mock 数据/API 延迟；n=20（baseline source_stable=false，旧 dist 为准） | Round5 最终 build index-DCm04X3e.js；同数据/同键盘/同 settle；n=20 | 是 | 同工作量/同 mock/同交互；quiet final targets.verdict=met（median 64/P95 176/max 240ms）；contended attempt 244/1288/447ms 另存不作 target；P95 受软件渲染尾延迟/样本影响 |

性能对比原始文件：`docs/audit/frontend-perf-round5-comparison-rows.json`（自动渲染；绝对值与变化率同时给出，不以百分比替代绝对值）。

#### 阶段耗时（baseline → after；median / P95 / max，单位 ms）

| 场景 | 视口 | 数据源 | 阶段 | baseline median | baseline p95 | baseline max | after median | after p95 | after max | median Δ% |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| — | — | — | — | — | — | — | — | — | — | — |

#### 其它指标（baseline → after；自动）

| 场景 | 视口 | 指标 | baseline | after | Δ% |
|---|---|---|---:|---:|---:|
| A/jobs-a-loose-50 | 1440x900 | load_ms | 3333 | 2104 | -36.9% |
| A/jobs-a-loose-50 | 1440x900 | dom_nodes | 1773 | 647 | -63.5% |
| A/jobs-a-loose-50 | 1440x900 | dom_nodes_after_scroll | 1773 | 647 | -63.5% |
| A/jobs-a-loose-50 | 1440x900 | rendered_rows_dom | 50 | 12 | -76% |
| A/jobs-a-loose-50 | 1440x900 | rendered_entries_dom | 50 | 12 | -76% |
| A/jobs-a-loose-50 | 1440x900 | renderedRows | — | 12 | — |
| A/jobs-a-loose-50 | 1440x900 | renderedEntries | — | 12 | — |
| A/jobs-a-loose-50 | 1440x900 | loadedEntries | 50 | 50 | 0% |
| A/jobs-a-loose-50 | 1440x900 | heap_mb | 6.27 | 7.24 | +15.5% |
| A/jobs-a-loose-50 | 1440x900 | long_task_count | 4 | 4 | 0% |
| A/jobs-a-loose-50 | 1440x900 | long_task_max_ms | 967 | 529 | -45.3% |
| A/jobs-a-loose-50 | 1440x900 | long_task_total_ms | 1713 | 1066 | -37.8% |
| A/jobs-a-loose-50 | 1440x900 | loaf_max_ms | 976 | 538.8 | -44.8% |
| A/jobs-a-loose-50 | 1440x900 | scroll_frame_gap_max_ms | 567 | 300 | -47.1% |
| A/jobs-a-loose-50 | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| A/jobs-a-loose-50 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/jobs-a-loose-50 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/jobs-a-loose-50 | 1440x900 | scroll_max_rows_in_dom | 50 | 18 | -64% |
| A/jobs-a-loose-50 | 1440x900 | scroll_max_visible_rows | 11 | 8 | -27.3% |
| A/jobs-a-loose-50 | 1440x900 | trace_script_self_ms | 639.7 | 625.42 | -2.2% |
| A/jobs-a-loose-50 | 1440x900 | trace_style_layout_self_ms | 718.58 | 455.68 | -36.6% |
| A/jobs-a-loose-50 | 1440x900 | trace_long_task_max_ms | 917.98 | 468.87 | -48.9% |
| A/jobs-a-loose-100 | 1440x900 | load_ms | 3549 | 1551 | -56.3% |
| A/jobs-a-loose-100 | 1440x900 | dom_nodes | 3273 | 647 | -80.2% |
| A/jobs-a-loose-100 | 1440x900 | dom_nodes_after_scroll | 3273 | 647 | -80.2% |
| A/jobs-a-loose-100 | 1440x900 | rendered_rows_dom | 100 | 12 | -88% |
| A/jobs-a-loose-100 | 1440x900 | rendered_entries_dom | 100 | 12 | -88% |
| A/jobs-a-loose-100 | 1440x900 | renderedRows | — | 12 | — |
| A/jobs-a-loose-100 | 1440x900 | renderedEntries | — | 12 | — |
| A/jobs-a-loose-100 | 1440x900 | loadedEntries | 100 | 100 | 0% |
| A/jobs-a-loose-100 | 1440x900 | heap_mb | 8.23 | 8.26 | +0.4% |
| A/jobs-a-loose-100 | 1440x900 | long_task_count | 7 | 3 | -57.1% |
| A/jobs-a-loose-100 | 1440x900 | long_task_max_ms | 818 | 370 | -54.8% |
| A/jobs-a-loose-100 | 1440x900 | long_task_total_ms | 2140 | 931 | -56.5% |
| A/jobs-a-loose-100 | 1440x900 | loaf_max_ms | 824.6 | 505.3 | -38.7% |
| A/jobs-a-loose-100 | 1440x900 | scroll_frame_gap_max_ms | 528 | 308 | -41.7% |
| A/jobs-a-loose-100 | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| A/jobs-a-loose-100 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/jobs-a-loose-100 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/jobs-a-loose-100 | 1440x900 | scroll_max_rows_in_dom | 100 | 18 | -82% |
| A/jobs-a-loose-100 | 1440x900 | scroll_max_visible_rows | 11 | 8 | -27.3% |
| A/jobs-a-loose-100 | 1440x900 | trace_script_self_ms | 882.82 | 467.76 | -47% |
| A/jobs-a-loose-100 | 1440x900 | trace_style_layout_self_ms | 1186.89 | 348.4 | -70.6% |
| A/jobs-a-loose-100 | 1440x900 | trace_long_task_max_ms | 644.19 | 301.99 | -53.1% |
| A/jobs-a-loose-500 | 1440x900 | load_ms | 4827 | 1877 | -61.1% |
| A/jobs-a-loose-500 | 1440x900 | dom_nodes | 15273 | 647 | -95.8% |
| A/jobs-a-loose-500 | 1440x900 | dom_nodes_after_scroll | 15273 | 647 | -95.8% |
| A/jobs-a-loose-500 | 1440x900 | rendered_rows_dom | 500 | 12 | -97.6% |
| A/jobs-a-loose-500 | 1440x900 | rendered_entries_dom | 500 | 12 | -97.6% |
| A/jobs-a-loose-500 | 1440x900 | renderedRows | — | 12 | — |
| A/jobs-a-loose-500 | 1440x900 | renderedEntries | — | 12 | — |
| A/jobs-a-loose-500 | 1440x900 | loadedEntries | 500 | 500 | 0% |
| A/jobs-a-loose-500 | 1440x900 | heap_mb | 12.89 | 9.06 | -29.7% |
| A/jobs-a-loose-500 | 1440x900 | long_task_count | 9 | 7 | -22.2% |
| A/jobs-a-loose-500 | 1440x900 | long_task_max_ms | 1318 | 445 | -66.2% |
| A/jobs-a-loose-500 | 1440x900 | long_task_total_ms | 4533 | 1290 | -71.5% |
| A/jobs-a-loose-500 | 1440x900 | loaf_max_ms | 1868.7 | 569.1 | -69.5% |
| A/jobs-a-loose-500 | 1440x900 | scroll_frame_gap_max_ms | 403 | 410 | +1.7% |
| A/jobs-a-loose-500 | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| A/jobs-a-loose-500 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/jobs-a-loose-500 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/jobs-a-loose-500 | 1440x900 | scroll_max_rows_in_dom | 500 | 18 | -96.4% |
| A/jobs-a-loose-500 | 1440x900 | scroll_max_visible_rows | 11 | 8 | -27.3% |
| A/jobs-a-loose-500 | 1440x900 | trace_script_self_ms | 1673.01 | 561.75 | -66.4% |
| A/jobs-a-loose-500 | 1440x900 | trace_style_layout_self_ms | 2131.79 | 438.46 | -79.4% |
| A/jobs-a-loose-500 | 1440x900 | trace_long_task_max_ms | 1305.14 | 434.17 | -66.7% |
| A/jobs-a-loose-1000 | 1440x900 | load_ms | 6532 | 1752 | -73.2% |
| A/jobs-a-loose-1000 | 1440x900 | dom_nodes | 30273 | 647 | -97.9% |
| A/jobs-a-loose-1000 | 1440x900 | dom_nodes_after_scroll | 30273 | 647 | -97.9% |
| A/jobs-a-loose-1000 | 1440x900 | rendered_rows_dom | 1000 | 12 | -98.8% |
| A/jobs-a-loose-1000 | 1440x900 | rendered_entries_dom | 1000 | 12 | -98.8% |
| A/jobs-a-loose-1000 | 1440x900 | renderedRows | — | 12 | — |
| A/jobs-a-loose-1000 | 1440x900 | renderedEntries | — | 12 | — |
| A/jobs-a-loose-1000 | 1440x900 | loadedEntries | 1000 | 1000 | 0% |
| A/jobs-a-loose-1000 | 1440x900 | heap_mb | 21.92 | 7.37 | -66.4% |
| A/jobs-a-loose-1000 | 1440x900 | long_task_count | 12 | 4 | -66.7% |
| A/jobs-a-loose-1000 | 1440x900 | long_task_max_ms | 2803 | 462 | -83.5% |
| A/jobs-a-loose-1000 | 1440x900 | long_task_total_ms | 6096 | 1232 | -79.8% |
| A/jobs-a-loose-1000 | 1440x900 | loaf_max_ms | 3206.4 | 469.8 | -85.3% |
| A/jobs-a-loose-1000 | 1440x900 | scroll_frame_gap_max_ms | 426 | 261 | -38.7% |
| A/jobs-a-loose-1000 | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| A/jobs-a-loose-1000 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/jobs-a-loose-1000 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/jobs-a-loose-1000 | 1440x900 | scroll_max_rows_in_dom | 1000 | 18 | -98.2% |
| A/jobs-a-loose-1000 | 1440x900 | scroll_max_visible_rows | 11 | 8 | -27.3% |
| A/jobs-a-loose-1000 | 1440x900 | trace_script_self_ms | 1791.42 | 480.74 | -73.2% |
| A/jobs-a-loose-1000 | 1440x900 | trace_style_layout_self_ms | 3573.88 | 268.4 | -92.5% |
| A/jobs-a-loose-1000 | 1440x900 | trace_long_task_max_ms | 2803.21 | 389.66 | -86.1% |
| A/jobs-a-loose-2500 | 1440x900 | load_ms | 9822 | 1879 | -80.9% |
| A/jobs-a-loose-2500 | 1440x900 | dom_nodes | 75273 | 647 | -99.1% |
| A/jobs-a-loose-2500 | 1440x900 | dom_nodes_after_scroll | 75273 | 647 | -99.1% |
| A/jobs-a-loose-2500 | 1440x900 | rendered_rows_dom | 2500 | 12 | -99.5% |
| A/jobs-a-loose-2500 | 1440x900 | rendered_entries_dom | 2500 | 12 | -99.5% |
| A/jobs-a-loose-2500 | 1440x900 | renderedRows | — | 12 | — |
| A/jobs-a-loose-2500 | 1440x900 | renderedEntries | — | 12 | — |
| A/jobs-a-loose-2500 | 1440x900 | loadedEntries | 2500 | 2500 | 0% |
| A/jobs-a-loose-2500 | 1440x900 | heap_mb | 46.42 | 11.71 | -74.8% |
| A/jobs-a-loose-2500 | 1440x900 | long_task_count | 13 | 5 | -61.5% |
| A/jobs-a-loose-2500 | 1440x900 | long_task_max_ms | 4807 | 292 | -93.9% |
| A/jobs-a-loose-2500 | 1440x900 | long_task_total_ms | 10307 | 986 | -90.4% |
| A/jobs-a-loose-2500 | 1440x900 | loaf_max_ms | 6776.8 | 380 | -94.4% |
| A/jobs-a-loose-2500 | 1440x900 | scroll_frame_gap_max_ms | 444 | 225 | -49.3% |
| A/jobs-a-loose-2500 | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| A/jobs-a-loose-2500 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/jobs-a-loose-2500 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/jobs-a-loose-2500 | 1440x900 | scroll_max_rows_in_dom | 2500 | 18 | -99.3% |
| A/jobs-a-loose-2500 | 1440x900 | scroll_max_visible_rows | 11 | 8 | -27.3% |
| A/jobs-a-loose-2500 | 1440x900 | trace_script_self_ms | 3115.3 | 341.44 | -89% |
| A/jobs-a-loose-2500 | 1440x900 | trace_style_layout_self_ms | 5382.74 | 267.88 | -95% |
| A/jobs-a-loose-2500 | 1440x900 | trace_long_task_max_ms | 4807.49 | 277.07 | -94.2% |
| A/jobs-a-group500 | 1440x900 | load_ms | 2467 | 1553 | -37% |
| A/jobs-a-group500 | 1440x900 | dom_nodes | 10797 | 659 | -93.9% |
| A/jobs-a-group500 | 1440x900 | dom_nodes_after_scroll | 10797 | 659 | -93.9% |
| A/jobs-a-group500 | 1440x900 | rendered_rows_dom | 500 | 15 | -97% |
| A/jobs-a-group500 | 1440x900 | rendered_entries_dom | 1 | 16 | +1500% |
| A/jobs-a-group500 | 1440x900 | renderedRows | — | 16 | — |
| A/jobs-a-group500 | 1440x900 | renderedEntries | — | 16 | — |
| A/jobs-a-group500 | 1440x900 | loadedEntries | 1 | 1 | 0% |
| A/jobs-a-group500 | 1440x900 | heap_mb | 13.48 | 12.71 | -5.7% |
| A/jobs-a-group500 | 1440x900 | long_task_count | 9 | 4 | -55.6% |
| A/jobs-a-group500 | 1440x900 | long_task_max_ms | 539 | 404 | -25% |
| A/jobs-a-group500 | 1440x900 | long_task_total_ms | 2167 | 918 | -57.6% |
| A/jobs-a-group500 | 1440x900 | loaf_max_ms | 807.2 | 465.6 | -42.3% |
| A/jobs-a-group500 | 1440x900 | scroll_frame_gap_max_ms | 325 | 250 | -23.1% |
| A/jobs-a-group500 | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| A/jobs-a-group500 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/jobs-a-group500 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/jobs-a-group500 | 1440x900 | scroll_max_rows_in_dom | 500 | 23 | -95.4% |
| A/jobs-a-group500 | 1440x900 | scroll_max_visible_rows | 15 | 11 | -26.7% |
| A/jobs-a-group500 | 1440x900 | trace_script_self_ms | 784.53 | 485.01 | -38.2% |
| A/jobs-a-group500 | 1440x900 | trace_style_layout_self_ms | 921.33 | 271.48 | -70.5% |
| A/jobs-a-group500 | 1440x900 | trace_long_task_max_ms | 539.26 | 404.26 | -25% |
| A/runs-a-loaded-1000 | 1440x900 | load_ms | 2329 | 2678 | +15% |
| A/runs-a-loaded-1000 | 1440x900 | dom_nodes | 725 | 725 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | dom_nodes_after_scroll | 725 | 725 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | rendered_rows_dom | 16 | 16 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | renderedRows | 16 | 16 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | loadedCount | 1000 | 1000 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | rowKeys_len | 1000 | 1000 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | groupEntryIndicesLength | — | 3 | — |
| A/runs-a-loaded-1000 | 1440x900 | heap_mb | 8.92 | 9.49 | +6.4% |
| A/runs-a-loaded-1000 | 1440x900 | long_task_count | 8 | 8 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | long_task_max_ms | 664 | 614 | -7.5% |
| A/runs-a-loaded-1000 | 1440x900 | long_task_total_ms | 1617 | 2125 | +31.4% |
| A/runs-a-loaded-1000 | 1440x900 | loaf_max_ms | 886.7 | 790.9 | -10.8% |
| A/runs-a-loaded-1000 | 1440x900 | scroll_frame_gap_max_ms | 158 | 276 | +74.7% |
| A/runs-a-loaded-1000 | 1440x900 | scroll_blank_frames | 20 | 14 | -30% |
| A/runs-a-loaded-1000 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/runs-a-loaded-1000 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/runs-a-loaded-1000 | 1440x900 | scroll_max_rows_in_dom | 25 | 25 | 0% |
| A/runs-a-loaded-1000 | 1440x900 | sticky_lastComparisons | — | 0 | — |
| A/runs-a-loaded-1000 | 1440x900 | sticky_lastVisitedGroups | — | 0 | — |
| A/runs-a-loaded-1000 | 1440x900 | sticky_groupCount | — | 3 | — |
| A/runs-a-loaded-1000 | 1440x900 | sticky_lookupCount | — | 30 | — |
| A/runs-a-loaded-1000 | 1440x900 | sticky_maxComparisons | — | 2 | — |
| A/runs-a-loaded-1000 | 1440x900 | sticky_totalComparisons | — | 54 | — |
| A/runs-a-loaded-1000 | 1440x900 | sticky_entriesScanned | — | 0 | — |
| A/runs-a-loaded-1000 | 1440x900 | measuredKeyCount | 389 | 321 | -17.5% |
| A/runs-a-loaded-1000 | 1440x900 | trace_script_self_ms | 626.21 | 1006.6 | +60.7% |
| A/runs-a-loaded-1000 | 1440x900 | trace_style_layout_self_ms | 685.87 | 523.82 | -23.6% |
| A/runs-a-loaded-5000 | 1440x900 | load_ms | 2987 | 1688 | -43.5% |
| A/runs-a-loaded-5000 | 1440x900 | dom_nodes | 725 | 725 | 0% |
| A/runs-a-loaded-5000 | 1440x900 | dom_nodes_after_scroll | 725 | 725 | 0% |
| A/runs-a-loaded-5000 | 1440x900 | rendered_rows_dom | 16 | 16 | 0% |
| A/runs-a-loaded-5000 | 1440x900 | renderedRows | 16 | 16 | 0% |
| A/runs-a-loaded-5000 | 1440x900 | loadedCount | 5000 | 5000 | 0% |
| A/runs-a-loaded-5000 | 1440x900 | rowKeys_len | 5000 | 5000 | 0% |
| A/runs-a-loaded-5000 | 1440x900 | groupEntryIndicesLength | — | 14 | — |
| A/runs-a-loaded-5000 | 1440x900 | heap_mb | 17.07 | 16.32 | -4.4% |
| A/runs-a-loaded-5000 | 1440x900 | long_task_count | 9 | 6 | -33.3% |
| A/runs-a-loaded-5000 | 1440x900 | long_task_max_ms | 689 | 514 | -25.4% |
| A/runs-a-loaded-5000 | 1440x900 | long_task_total_ms | 2945 | 1395 | -52.6% |
| A/runs-a-loaded-5000 | 1440x900 | loaf_max_ms | 794 | 544.1 | -31.5% |
| A/runs-a-loaded-5000 | 1440x900 | scroll_frame_gap_max_ms | 329 | 277 | -15.8% |
| A/runs-a-loaded-5000 | 1440x900 | scroll_blank_frames | 9 | 16 | +77.8% |
| A/runs-a-loaded-5000 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/runs-a-loaded-5000 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/runs-a-loaded-5000 | 1440x900 | scroll_max_rows_in_dom | 25 | 25 | 0% |
| A/runs-a-loaded-5000 | 1440x900 | sticky_lastComparisons | — | 0 | — |
| A/runs-a-loaded-5000 | 1440x900 | sticky_lastVisitedGroups | — | 0 | — |
| A/runs-a-loaded-5000 | 1440x900 | sticky_groupCount | — | 14 | — |
| A/runs-a-loaded-5000 | 1440x900 | sticky_lookupCount | — | 34 | — |
| A/runs-a-loaded-5000 | 1440x900 | sticky_maxComparisons | — | 4 | — |
| A/runs-a-loaded-5000 | 1440x900 | sticky_totalComparisons | — | 124 | — |
| A/runs-a-loaded-5000 | 1440x900 | sticky_entriesScanned | — | 0 | — |
| A/runs-a-loaded-5000 | 1440x900 | measuredKeyCount | 206 | 376 | +82.5% |
| A/runs-a-loaded-5000 | 1440x900 | trace_script_self_ms | 1383.02 | 825.05 | -40.3% |
| A/runs-a-loaded-5000 | 1440x900 | trace_style_layout_self_ms | 400.27 | 239.44 | -40.2% |
| A/runs-a-loaded-10000 | 1440x900 | load_ms | 3054 | 1891 | -38.1% |
| A/runs-a-loaded-10000 | 1440x900 | dom_nodes | 725 | 725 | 0% |
| A/runs-a-loaded-10000 | 1440x900 | dom_nodes_after_scroll | 725 | 725 | 0% |
| A/runs-a-loaded-10000 | 1440x900 | rendered_rows_dom | 16 | 16 | 0% |
| A/runs-a-loaded-10000 | 1440x900 | renderedRows | 16 | 16 | 0% |
| A/runs-a-loaded-10000 | 1440x900 | loadedCount | 10000 | 10000 | 0% |
| A/runs-a-loaded-10000 | 1440x900 | rowKeys_len | 10000 | 10000 | 0% |
| A/runs-a-loaded-10000 | 1440x900 | groupEntryIndicesLength | — | 16 | — |
| A/runs-a-loaded-10000 | 1440x900 | heap_mb | 21.93 | 26.52 | +20.9% |
| A/runs-a-loaded-10000 | 1440x900 | long_task_count | 7 | 8 | +14.3% |
| A/runs-a-loaded-10000 | 1440x900 | long_task_max_ms | 772 | 373 | -51.7% |
| A/runs-a-loaded-10000 | 1440x900 | long_task_total_ms | 1973 | 1132 | -42.6% |
| A/runs-a-loaded-10000 | 1440x900 | loaf_max_ms | 977.4 | 800.5 | -18.1% |
| A/runs-a-loaded-10000 | 1440x900 | scroll_frame_gap_max_ms | 416 | 258 | -38% |
| A/runs-a-loaded-10000 | 1440x900 | scroll_blank_frames | 9 | 18 | +100% |
| A/runs-a-loaded-10000 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| A/runs-a-loaded-10000 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| A/runs-a-loaded-10000 | 1440x900 | scroll_max_rows_in_dom | 25 | 25 | 0% |
| A/runs-a-loaded-10000 | 1440x900 | sticky_lastComparisons | — | 0 | — |
| A/runs-a-loaded-10000 | 1440x900 | sticky_lastVisitedGroups | — | 0 | — |
| A/runs-a-loaded-10000 | 1440x900 | sticky_groupCount | — | 16 | — |
| A/runs-a-loaded-10000 | 1440x900 | sticky_lookupCount | — | 37 | — |
| A/runs-a-loaded-10000 | 1440x900 | sticky_maxComparisons | — | 5 | — |
| A/runs-a-loaded-10000 | 1440x900 | sticky_totalComparisons | — | 158 | — |
| A/runs-a-loaded-10000 | 1440x900 | sticky_entriesScanned | — | 0 | — |
| A/runs-a-loaded-10000 | 1440x900 | measuredKeyCount | 206 | 400 | +94.2% |
| A/runs-a-loaded-10000 | 1440x900 | trace_script_self_ms | 1138.7 | 710.12 | -37.6% |
| A/runs-a-loaded-10000 | 1440x900 | trace_style_layout_self_ms | 645.43 | 246.93 | -61.7% |
| B/jobs-b-real-flow | 1440x900 | load_ms | 1514 | 1806 | +19.3% |
| B/jobs-b-real-flow | 1440x900 | load_more_ms | 1331 | 995 | -25.2% |
| B/jobs-b-real-flow | 1440x900 | search_ms | 1219 | 1074 | -11.9% |
| B/jobs-b-real-flow | 1440x900 | status_filter_ms | 339 | 291 | -14.2% |
| B/jobs-b-real-flow | 1440x900 | reset_ms | 632 | 469 | -25.8% |
| B/jobs-b-real-flow | 1440x900 | rapid_scroll_ms | 1981 | 1922 | -3% |
| B/jobs-b-real-flow | 1440x900 | heap_mb | 10.64 | 10.35 | -2.7% |
| B/jobs-b-real-flow | 1440x900 | event_timing_count | 191 | 97 | -49.2% |
| B/jobs-b-real-flow | 1440x900 | event_timing_max_ms | 856 | 616 | -28% |
| B/jobs-b-real-flow | 1440x900 | inp_ms | 672 | 616 | -8.3% |
| B/jobs-b-real-flow | 1440x900 | long_task_count | 7 | 5 | -28.6% |
| B/jobs-b-real-flow | 1440x900 | long_task_max_ms | 475 | 441 | -7.2% |
| B/jobs-b-real-flow | 1440x900 | long_task_total_ms | 1645 | 1379 | -16.2% |
| B/jobs-b-real-flow | 1440x900 | loaf_max_ms | 648.9 | 539.5 | -16.9% |
| B/jobs-b-real-flow | 1440x900 | scroll_frame_gap_max_ms | 254 | 348 | +37% |
| B/jobs-b-real-flow | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| B/jobs-b-real-flow | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| B/jobs-b-real-flow | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| B/jobs-b-real-flow | 1440x900 | scroll_max_rows_in_dom | 69 | 20 | -71% |
| B/jobs-b-real-flow | 1440x900 | rendered_rows_dom | 69 | 15 | -78.3% |
| B/jobs-b-real-flow | 1440x900 | loadedEntries | 50 | 50 | 0% |
| B/jobs-b-real-flow | 1440x900 | api_count_total | 13 | 12 | -7.7% |
| B/jobs-b-real-flow | 1440x900 | trace_script_self_ms | 974.13 | 690.51 | -29.1% |
| B/jobs-b-real-flow | 1440x900 | trace_style_layout_self_ms | 1288.43 | 743.81 | -42.3% |
| B/jobs-b-mock-flow-2000 | 1440x900 | load_ms | 2963 | 1852 | -37.5% |
| B/jobs-b-mock-flow-2000 | 1440x900 | load_more_ms | 1214 | 583 | -52% |
| B/jobs-b-mock-flow-2000 | 1440x900 | search_ms | 1551 | 990 | -36.2% |
| B/jobs-b-mock-flow-2000 | 1440x900 | status_filter_ms | 504 | 301 | -40.3% |
| B/jobs-b-mock-flow-2000 | 1440x900 | reset_ms | 1407 | 318 | -77.4% |
| B/jobs-b-mock-flow-2000 | 1440x900 | rapid_scroll_ms | 2142 | 1933 | -9.8% |
| B/jobs-b-mock-flow-2000 | 1440x900 | heap_mb | 10.59 | 11.34 | +7.1% |
| B/jobs-b-mock-flow-2000 | 1440x900 | event_timing_count | 172 | 89 | -48.3% |
| B/jobs-b-mock-flow-2000 | 1440x900 | event_timing_max_ms | 888 | 336 | -62.2% |
| B/jobs-b-mock-flow-2000 | 1440x900 | inp_ms | 704 | 208 | -70.5% |
| B/jobs-b-mock-flow-2000 | 1440x900 | long_task_count | 13 | 6 | -53.8% |
| B/jobs-b-mock-flow-2000 | 1440x900 | long_task_max_ms | 774 | 648 | -16.3% |
| B/jobs-b-mock-flow-2000 | 1440x900 | long_task_total_ms | 3575 | 1816 | -49.2% |
| B/jobs-b-mock-flow-2000 | 1440x900 | loaf_max_ms | 883.7 | 654.6 | -25.9% |
| B/jobs-b-mock-flow-2000 | 1440x900 | scroll_frame_gap_max_ms | 449 | 258 | -42.5% |
| B/jobs-b-mock-flow-2000 | 1440x900 | scroll_blank_frames | 0 | 0 | — |
| B/jobs-b-mock-flow-2000 | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| B/jobs-b-mock-flow-2000 | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| B/jobs-b-mock-flow-2000 | 1440x900 | scroll_max_rows_in_dom | 150 | 18 | -88% |
| B/jobs-b-mock-flow-2000 | 1440x900 | rendered_rows_dom | 150 | 12 | -92% |
| B/jobs-b-mock-flow-2000 | 1440x900 | loadedEntries | 50 | 50 | 0% |
| B/jobs-b-mock-flow-2000 | 1440x900 | api_count_total | 14 | 13 | -7.1% |
| B/jobs-b-mock-flow-2000 | 1440x900 | trace_script_self_ms | 1954.68 | 969.9 | -50.4% |
| B/jobs-b-mock-flow-2000 | 1440x900 | trace_style_layout_self_ms | 1828.52 | 930.78 | -49.1% |
| B/runs-b-100-flow | 1440x900 | load_ms | 2047 | 1797 | -12.2% |
| B/runs-b-100-flow | 1440x900 | search_ms | 1391 | 756 | -45.7% |
| B/runs-b-100-flow | 1440x900 | status_filter_ms | 625 | 272 | -56.5% |
| B/runs-b-100-flow | 1440x900 | kind_filter_ms | 679 | 309 | -54.5% |
| B/runs-b-100-flow | 1440x900 | date_filter_ms | 1023 | 665 | -35% |
| B/runs-b-100-flow | 1440x900 | rapid_scroll_ms | 1982 | 1510 | -23.8% |
| B/runs-b-100-flow | 1440x900 | append_total_ms | — | — | — |
| B/runs-b-100-flow | 1440x900 | append_max_ms | — | — | — |
| B/runs-b-100-flow | 1440x900 | append_median_ms | — | — | — |
| B/runs-b-100-flow | 1440x900 | dom_nodes | 725 | 725 | 0% |
| B/runs-b-100-flow | 1440x900 | rendered_rows_dom | 16 | 16 | 0% |
| B/runs-b-100-flow | 1440x900 | renderedRows | 16 | 16 | 0% |
| B/runs-b-100-flow | 1440x900 | loadedCount | 100 | 100 | 0% |
| B/runs-b-100-flow | 1440x900 | measuredKeyCount | 100 | 98 | -2% |
| B/runs-b-100-flow | 1440x900 | heap_mb | 10.44 | 10.92 | +4.6% |
| B/runs-b-100-flow | 1440x900 | event_timing_count | 178 | 175 | -1.7% |
| B/runs-b-100-flow | 1440x900 | event_timing_max_ms | 696 | 408 | -41.4% |
| B/runs-b-100-flow | 1440x900 | inp_ms | 696 | 408 | -41.4% |
| B/runs-b-100-flow | 1440x900 | long_task_count | 8 | 6 | -25% |
| B/runs-b-100-flow | 1440x900 | long_task_max_ms | 620 | 556 | -10.3% |
| B/runs-b-100-flow | 1440x900 | long_task_total_ms | 1934 | 1482 | -23.4% |
| B/runs-b-100-flow | 1440x900 | loaf_max_ms | 725 | 706.5 | -2.6% |
| B/runs-b-100-flow | 1440x900 | scroll_frame_gap_max_ms | 343 | 315 | -8.2% |
| B/runs-b-100-flow | 1440x900 | scroll_blank_frames | 8 | 11 | +37.5% |
| B/runs-b-100-flow | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| B/runs-b-100-flow | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| B/runs-b-100-flow | 1440x900 | sticky_lastComparisons | — | 0 | — |
| B/runs-b-100-flow | 1440x900 | sticky_maxComparisons | — | 1 | — |
| B/runs-b-100-flow | 1440x900 | sticky_entriesScanned | — | 0 | — |
| B/runs-b-100-flow | 1440x900 | trace_script_self_ms | 1049.62 | 838.6 | -20.1% |
| B/runs-b-100-flow | 1440x900 | trace_style_layout_self_ms | 1054.34 | 880.71 | -16.5% |
| B/runs-b-1000-multibatch | 1440x900 | load_ms | 1795 | 1450 | -19.2% |
| B/runs-b-1000-multibatch | 1440x900 | search_ms | — | — | — |
| B/runs-b-1000-multibatch | 1440x900 | status_filter_ms | — | — | — |
| B/runs-b-1000-multibatch | 1440x900 | kind_filter_ms | — | — | — |
| B/runs-b-1000-multibatch | 1440x900 | date_filter_ms | — | — | — |
| B/runs-b-1000-multibatch | 1440x900 | rapid_scroll_ms | — | — | — |
| B/runs-b-1000-multibatch | 1440x900 | append_total_ms | 3783 | 3386 | -10.5% |
| B/runs-b-1000-multibatch | 1440x900 | append_max_ms | 951 | 829 | -12.8% |
| B/runs-b-1000-multibatch | 1440x900 | append_median_ms | 381 | 294 | -22.8% |
| B/runs-b-1000-multibatch | 1440x900 | dom_nodes | 725 | 725 | 0% |
| B/runs-b-1000-multibatch | 1440x900 | rendered_rows_dom | 16 | 16 | 0% |
| B/runs-b-1000-multibatch | 1440x900 | renderedRows | 16 | 16 | 0% |
| B/runs-b-1000-multibatch | 1440x900 | loadedCount | 1000 | 1000 | 0% |
| B/runs-b-1000-multibatch | 1440x900 | measuredKeyCount | 17 | 17 | 0% |
| B/runs-b-1000-multibatch | 1440x900 | heap_mb | 11.23 | 10.18 | -9.3% |
| B/runs-b-1000-multibatch | 1440x900 | event_timing_count | 73 | 73 | 0% |
| B/runs-b-1000-multibatch | 1440x900 | event_timing_max_ms | 440 | 248 | -43.6% |
| B/runs-b-1000-multibatch | 1440x900 | inp_ms | 440 | 200 | -54.5% |
| B/runs-b-1000-multibatch | 1440x900 | long_task_count | 4 | 3 | -25% |
| B/runs-b-1000-multibatch | 1440x900 | long_task_max_ms | 542 | 577 | +6.5% |
| B/runs-b-1000-multibatch | 1440x900 | long_task_total_ms | 1170 | 961 | -17.9% |
| B/runs-b-1000-multibatch | 1440x900 | loaf_max_ms | 726.2 | 618.4 | -14.8% |
| B/runs-b-1000-multibatch | 1440x900 | scroll_frame_gap_max_ms | 395 | 355 | -10.1% |
| B/runs-b-1000-multibatch | 1440x900 | scroll_blank_frames | 16 | 19 | +18.8% |
| B/runs-b-1000-multibatch | 1440x900 | scroll_duplicate_frames | 0 | 0 | — |
| B/runs-b-1000-multibatch | 1440x900 | scroll_overlap_frames | 0 | 0 | — |
| B/runs-b-1000-multibatch | 1440x900 | sticky_lastComparisons | — | 0 | — |
| B/runs-b-1000-multibatch | 1440x900 | sticky_maxComparisons | — | 0 | — |
| B/runs-b-1000-multibatch | 1440x900 | sticky_entriesScanned | — | 0 | — |
| B/runs-b-1000-multibatch | 1440x900 | trace_script_self_ms | 861.3 | 502.45 | -41.7% |
| B/runs-b-1000-multibatch | 1440x900 | trace_style_layout_self_ms | 610.43 | 388.07 | -36.4% |
| B/runs-b-real | 1440x900 | load_ms | 2058 | 1757 | -14.6% |
| B/runs-b-real | 1440x900 | search_ms | — | — | — |
| B/runs-b-real | 1440x900 | status_filter_ms | — | — | — |
| B/runs-b-real | 1440x900 | kind_filter_ms | — | — | — |
| B/runs-b-real | 1440x900 | date_filter_ms | — | — | — |
| B/runs-b-real | 1440x900 | rapid_scroll_ms | — | — | — |
| B/runs-b-real | 1440x900 | append_total_ms | — | — | — |
| B/runs-b-real | 1440x900 | append_max_ms | — | — | — |
| B/runs-b-real | 1440x900 | append_median_ms | — | — | — |
| B/runs-b-real | 1440x900 | dom_nodes | 1988 | 1988 | 0% |
| B/runs-b-real | 1440x900 | rendered_rows_dom | 0 | 0 | — |
| B/runs-b-real | 1440x900 | renderedRows | — | — | — |
| B/runs-b-real | 1440x900 | loadedCount | — | — | — |
| B/runs-b-real | 1440x900 | measuredKeyCount | — | — | — |
| B/runs-b-real | 1440x900 | heap_mb | 6.19 | 6.23 | +0.6% |
| B/runs-b-real | 1440x900 | event_timing_count | 0 | 0 | — |
| B/runs-b-real | 1440x900 | event_timing_max_ms | — | — | — |
| B/runs-b-real | 1440x900 | inp_ms | — | — | — |
| B/runs-b-real | 1440x900 | long_task_count | 4 | 3 | -25% |
| B/runs-b-real | 1440x900 | long_task_max_ms | 673 | 538 | -20.1% |
| B/runs-b-real | 1440x900 | long_task_total_ms | 1233 | 841 | -31.8% |
| B/runs-b-real | 1440x900 | loaf_max_ms | 701.1 | 557.1 | -20.5% |
| B/runs-b-real | 1440x900 | scroll_frame_gap_max_ms | — | — | — |
| B/runs-b-real | 1440x900 | scroll_blank_frames | — | — | — |
| B/runs-b-real | 1440x900 | scroll_duplicate_frames | — | — | — |
| B/runs-b-real | 1440x900 | scroll_overlap_frames | — | — | — |
| B/runs-b-real | 1440x900 | sticky_lastComparisons | — | — | — |
| B/runs-b-real | 1440x900 | sticky_maxComparisons | — | — | — |
| B/runs-b-real | 1440x900 | sticky_entriesScanned | — | — | — |
| B/runs-b-real | 1440x900 | trace_script_self_ms | 664.81 | 532.87 | -19.8% |
| B/runs-b-real | 1440x900 | trace_style_layout_self_ms | 613.85 | 490.27 | -20.1% |

场景备注：
- A jobs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A jobs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A jobs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A jobs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A jobs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A jobs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A runs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A runs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- A runs（同工作量 UI / loaded-state）；n=5 median；详见 canonical comparison JSON
- B jobs（端到端流程 B）；n=5 median；详见 canonical comparison JSON
- B jobs（端到端流程 B）；n=5 median；详见 canonical comparison JSON
- B runs（端到端流程 B）；n=5 median；详见 canonical comparison JSON
- B runs（端到端流程 B）；n=5 median；详见 canonical comparison JSON
- B runs（端到端流程 B）；n=5 median；详见 canonical comparison JSON

> A 与 B 不是同一工作量；A 的 loaded-state 为 oversized non-contract 夹具；B 含真实 QA/mock 流程；Runs B real 503 error_state 不作性能对比。详见 canonical comparison 的 method/caveats。

对比限制：
- **A 夹具不是真实分页**：Jobs N 行/ Runs 1000/5000/10000 loaded-state 都使用“首响应一次返回 N 条（超 limit 的 non-contract 夹具）”；仅用于相同已加载数据量下 UI 渲染/滚动/DOM/heap/sticky 对比，不代表真实 cursor 每批 50/100 的加载性能；真实多批加载见 B（Jobs mock-flow-2000/real-flow, Runs 1000-multibatch）。
- **A 与 B 不是同一工作量**：A 比较同已加载行数；B 首屏是真实 50 条/页（Jobs）与真实 100 条/批（Runs）的端到端流程；B 的 wall-clock 含真实/mock 网络等待与页面 boot，不能与 A 的 N 行渲染直接相减或互相替代。
- **baseline 是 Round4 old dist**（index-CL5yjbTK.js sha 133c117d…，静态快照 r5-baseline-dist），after 是 Round5 最终 build（见 build.after）；baseline 在采样时工作树因其它 agent 并行修改产品代码为 dirty（source_stable=false），但 baseline 始终由静态快照服务，不受工作树影响；authoritative 身份是快照 index JS SHA。after 的 source_state/source_stable 以 JSON 为准（最终代码 clean 时 source_stable=true）。
- A 的 `/api/**` 全部 mock（含配套接口）；A load 墙钟仍含页面 boot/bundle 解析与 mock route 传输等待（大 fixture 响应 2500/10000 条 payload 较大），不能只看 load 墙钟判定渲染成本：同时看 C 的 post-parse→mutation window、DOM、renderedRows、heap、scroll。
- B-real 使用 QA 18877 真实只读数据与后端（baseline 走静态旧 dist + proxy 到同一 QA；after 直连 QA 新 build）；QA 数据/后端状态在 baseline/after 间可能随时间/其它验证变化；Jobs real QA 数据规模小（首屏 69 行/50 entries），不能当大数据性能；B-real 的配套 API 耗时逐端点记录（jobs-first-screen-api-each），不归因 /api/jobs/groups。
- B mock Jobs 2000 数据集与 B mock Runs 100/1000 均为确定性合成数据（真实形状克隆）；非真实 Doris/HANA/生产数据。
- runs-b-real 在 Doris 不可用时按契约 503 source-unavailable → 记录 error_state，不作性能对比/回归（baseline/after 均记录实际值）；如 after 有真实数据再按实际 JSON 解读。
- Runs INP n≥10–20 独立 context 真实键盘输入由 perf-trace 产出（scripts/frontend_runs_inp_round5.mjs → docs/audit/frontend-runs-inp-round5-{baseline,after}.json + traces）；本 compare 的 runs_inp 字段在文件存在时引用并注明 producer=perf-trace；若尚无文件则明确 pending，不伪造。runs-b-100-flow 的 n=5 INP 仅端到端/分段参考。


同工作量说明与 caveats 来自 docs/audit/frontend-perf-round5-comparison.json method/caveats 与 frontend-runs-round5-comparison.json；A/B 不是同一工作量，不得互相相减或替代。baseline 为 Round4 old dist（非当前 build），after 为 Round5 最终 build。

## 10. Legacy audit 误报修复前后、负向测试结果

Legacy audit 修复前（Round4 clean audit）：730/735 assertions；修复后（Round5 final audit）：805/805 assertions。
Round5 audit 另外把**显式虚拟列表滚动容器**（`[data-jobs-virtual-scroll]` / `[data-virtualized="1"]`）识别为合法主滚动容器，避免 `/jobs` 新 `div.jobs-vlist`（CSS 有界高度 + overflow-y:auto）被旧“嵌套纵向滚动”检查误报；这不是放宽普通嵌套滚动负向（负向仍保留）。
审计自测（`audit_selftest` producer，合成 fixture + 真实 Playwright）覆盖 HTTP 500 默认失败、401 allowlist 精确匹配、404 分类、连接拒绝/route abort、console.error 与 HTTP 分离、qa-doris allowlist on/off、pageerror、裁剪、card-audit 透明卡/嵌套徽标/inline 徽标/live DOM 等 24 个场景；见 §10 负向表与 `frontend-audit-selftest-round5-final.json`。
审计覆盖 14 路由 × 5 视口截图 + 抽屉等；真实 QA 只读 + QA auth 18888，mocked_responses=0（Doris QA unreachable 按 allowlist 标注）；真实生产环境未验证（见 risks/external_limits）。
**Capture provenance（如实说明）**：已提交的 `scripts/frontend_capture.mjs` 仍用旧 `.jobs-list .jobcard` 编辑入口选择器；Jobs 虚拟化后首视口（组头/子任务行先）无该元素，首轮 capture 14/18 exit1。final capture（18/18 exit0，clean/stable 06d2cee）使用 **evidence-local 虚拟列表适配副本** `docs/audit/round5/local-scripts/frontend_capture_virtual.mjs`（+同目录 lib 副本，随证据 B 提交；仅改编辑入口选择器为 `.gcard-child, .jobcard`，未弱化任何 overlay/截图断言）。下一轮应把该选择器修复同步回 committed script；旧 exit1 尝试留档于 round5 notes。

Audit / audit-selftest 严格证据（自动，producer/validator 分离）：

| key | kind | producer status/exit | validator status/exit | total/passed/failed | warnings |
|---|---|---|---|---|---|
| audit_regression | audit | passed/0 | passed/0 | 805/805/0 | 77 |
| audit_selftest | audit_selftest | passed/0 | passed/0 | 107/107/0 | 0 |
| behavior_regression | behavior | passed/0 | passed/0 | 72/72/0 | 1 |
| capture | capture | passed/0 | passed/0 | 18/18/0 | 0 |
| draft_concurrency | draft_concurrency | passed/0 | passed/0 | 14/14/0 | 0 |
| draft_recovery | draft_recovery | passed/0 | passed/0 | 16/16/0 | 0 |
| job_safety | job_safety | passed/0 | passed/0 | 19/19/0 | 0 |
| jobs_cursor | jobs_cursor | passed/0 | passed/0 | 16/16/0 | 0 |
| jobs_virtual | jobs_virtual | passed/0 | passed/0 | 25/25/0 | 0 |
| pagination_regression | pagination | passed/0 | passed/0 | 20/20/0 | 0 |
| perf_jobs_after | jobs_perf | passed/0 | passed/0 | 8/8/0 | 0 |
| perf_runs_after | jobs_perf | passed/0 | passed/0 | 7/7/0 | 0 |
| review | review | passed/0 | passed/0 | 80/80/0 | 0 |
| runs_inp_after | runs_inp | passed/0 | passed/0 | 20/20/0 | 0 |
| runs_virtual_after | runs_virtual | passed/0 | passed/0 | 27/27/0 | 0 |
| visual_metrics | visual_metrics | passed/0 | passed/0 | 70/70/0 | 0 |
| visual_metrics_selftest | visual_metrics_selftest | passed/0 | passed/0 | 21/21/0 | 0 |

修复前后（自动表）：

| 指标/阶段 | 修复前（Round4 clean audit） | 修复后（Round5 audit） | 说明 |
|---|---|---|---|
| assertions passed/total | 730/735 | 805/805 | round4 clean audit 730/735（5 个 .stat.err 误报）；round5 期望 805/805（以实际 audit JSON 为准） |
| failed assertions | 5 | 0 | round5 修复 .card/.stat 分类后应为 0（以实际 JSON 为准） |
| warnings | 75 | 77 |  |
| exit_code | 1 | 0 |  |
| git_head / source_stable | 9465bf67/true | 06d2cee7/true |  |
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

## 11. strict evidence 每项 producer 与 validator 的实际 command / exit code / 时间（自动）

每项证据的 producer 字段来自实际 producer 运行（写入 evidence JSON 顶层并经 producer runlog 校验）；validator 运行单独记录在 runlog.validator_runs 与 manifest.validator*；**不得用 validator exit 0 填 producer 结果**。producer passed + validator failed → 整体 failed；缺 producer/validator runlog → blocked/failed，不猜 passed。

| key | producer status/exit | producer started → finished (UTC) | producer command | validator status/exit | validator started → finished (UTC) | validator command | overall |
|---|---|---|---|---|---|---|---|
| audit_regression | passed / 0 | 2026-12-17 09:24:48Z → 2026-12-17 09:31:05Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_audit.mjs --base=http://127.0.0.1:18877 --auth-base=http://127.0.0.1:18888 --user=admin --pass=*** --qa-allow-unreachable-doris --out=d… | passed / 0 | 2026-12-17 09:54:16Z → 2026-12-17 09:54:17Z | node scripts/round5_validate_evidence.mjs --key=audit_regression --kind=audit --file=docs/audit/frontend-audit-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| audit_selftest | passed / 0 | 2026-12-17 09:36:12Z → 2026-12-17 09:38:04Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_audit_selftest.mjs --json=docs/audit/frontend-audit-selftest-round5-final.json | passed / 0 | 2026-12-17 09:54:17Z → 2026-12-17 09:54:17Z | node scripts/round5_validate_evidence.mjs --key=audit_selftest --kind=audit_selftest --file=docs/audit/frontend-audit-selftest-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| behavior_regression | passed / 0 | 2026-12-17 09:26:21Z → 2026-12-17 09:30:26Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_behavior.mjs --base=http://127.0.0.1:18877 --qa-allow-unreachable-doris=1 --json=docs/audit/frontend-behavior-round5-final.json | passed / 0 | 2026-12-17 09:54:17Z → 2026-12-17 09:54:17Z | node scripts/round5_validate_evidence.mjs --key=behavior_regression --kind=behavior --file=docs/audit/frontend-behavior-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| capture | passed / 0 | 2026-12-17 09:48:09Z → 2026-12-17 09:49:55Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\docs\audit\round5\local-scripts\frontend_capture_virtual.mjs --base=http://127.0.0.1:18877 --out=docs/audit/frontend-screenshots-round5-final/overlays -… | passed / 0 | 2026-12-17 09:54:21Z → 2026-12-17 09:54:22Z | node scripts/round5_validate_evidence.mjs --key=capture --kind=capture --file=docs/audit/frontend-capture-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| draft_concurrency | passed / 0 | 2026-12-17 09:36:11Z → 2026-12-17 09:42:08Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_draft_concurrency.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-draft-concurrency-round5-final.json | passed / 0 | 2026-12-17 09:54:19Z → 2026-12-17 09:54:20Z | node scripts/round5_validate_evidence.mjs --key=draft_concurrency --kind=draft_concurrency --file=docs/audit/frontend-draft-concurrency-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| draft_recovery | passed / 0 | 2026-12-17 09:31:35Z → 2026-12-17 09:35:53Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_draft_recovery.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-draft-recovery-round5-final.json | passed / 0 | 2026-12-17 09:54:19Z → 2026-12-17 09:54:19Z | node scripts/round5_validate_evidence.mjs --key=draft_recovery --kind=draft_recovery --file=docs/audit/frontend-draft-recovery-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| job_safety | passed / 0 | 2026-12-17 09:26:31Z → 2026-12-17 09:31:07Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_job_safety.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-job-safety-round5-final.json | passed / 0 | 2026-12-17 09:54:18Z → 2026-12-17 09:54:19Z | node scripts/round5_validate_evidence.mjs --key=job_safety --kind=job_safety --file=docs/audit/frontend-job-safety-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| jobs_cursor | passed / 0 | 2026-12-17 09:24:29Z → 2026-12-17 09:25:47Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_cursor_round4.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-jobs-cursor-round5-final.json | passed / 0 | 2026-12-17 09:54:10Z → 2026-12-17 09:54:12Z | node scripts/round5_validate_evidence.mjs --key=jobs_cursor --kind=jobs_cursor --file=docs/audit/frontend-jobs-cursor-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| jobs_virtual | passed / 0 | 2026-12-17 09:25:05Z → 2026-12-17 09:32:58Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_jobs_virtual_round5.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-jobs-virtual-round5-final.json | passed / 0 | 2026-12-17 09:54:09Z → 2026-12-17 09:54:10Z | node scripts/round5_validate_evidence.mjs --key=jobs_virtual --kind=jobs_virtual --file=docs/audit/frontend-jobs-virtual-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| pagination_regression | passed / 0 | 2026-12-17 09:47:17Z → 2026-12-17 09:48:00Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_pagination_round3.mjs --base=http://127.0.0.1:18877 --real-cursor=1 --json=docs/audit/frontend-pagination-round5-final.json | passed / 0 | 2026-12-17 09:54:17Z → 2026-12-17 09:54:18Z | node scripts/round5_validate_evidence.mjs --key=pagination_regression --kind=pagination --file=docs/audit/frontend-pagination-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| perf_jobs_after | passed / 0 | 2026-12-17 09:05:09Z → 2026-12-17 09:13:03Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_perf_round5_jobs.mjs --phase=after --runs=5 --warmup=1 --out=docs/audit/frontend-perf-round5-jobs-after.json --traces=docs/audit/fronte… | passed / 0 | 2026-12-17 09:54:13Z → 2026-12-17 09:54:14Z | node scripts/round5_validate_evidence.mjs --key=perf_jobs_after --kind=jobs_perf --file=docs/audit/frontend-perf-round5-jobs-after.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| perf_runs_after | passed / 0 | 2026-12-17 09:13:34Z → 2026-12-17 09:22:38Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_perf_round5_runs.mjs --phase=after --runs=5 --warmup=1 --out=docs/audit/frontend-perf-round5-runs-after.json --traces=docs/audit/fronte… | passed / 0 | 2026-12-17 09:54:15Z → 2026-12-17 09:54:16Z | node scripts/round5_validate_evidence.mjs --key=perf_runs_after --kind=jobs_perf --file=docs/audit/frontend-perf-round5-runs-after.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| review | passed / 0 | 2026-12-17 09:38:32Z → 2026-12-17 09:40:06Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_review_checks.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-review-round5-final.json --shots=docs/audit/frontend-review-… | passed / 0 | 2026-12-17 09:54:20Z → 2026-12-17 09:54:21Z | node scripts/round5_validate_evidence.mjs --key=review --kind=review --file=docs/audit/frontend-review-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| runs_inp_after | passed / 0 | 2026-12-17 09:01:16Z → 2026-12-17 09:04:13Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_runs_inp_round5.mjs --phase=after --base=http://127.0.0.1:18885 --runs=20 --warmup=2 --settle-load=3000 --settle-focus=1000 --trace=all… | passed / 0 | 2026-12-17 09:54:13Z → 2026-12-17 09:54:13Z | node scripts/round5_validate_evidence.mjs --key=runs_inp_after --kind=runs_inp --file=docs/audit/frontend-runs-inp-round5-after.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| runs_virtual_after | passed / 0 | 2026-12-17 08:57:33Z → 2026-12-17 08:58:32Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_runs_virtual_round5.mjs --phase=after --base=http://127.0.0.1:18877 --sizes=100,1000,5000,10000 --out=docs/audit/frontend-runs-virtual-… | passed / 0 | 2026-12-17 09:54:12Z → 2026-12-17 09:54:13Z | node scripts/round5_validate_evidence.mjs --key=runs_virtual_after --kind=runs_virtual --file=docs/audit/frontend-runs-virtual-round5-after.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| visual_metrics | passed / 0 | 2026-12-17 09:25:36Z → 2026-12-17 09:28:15Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_visual_metrics.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-visual-metrics-round5-final.json | passed / 0 | 2026-12-17 09:54:20Z → 2026-12-17 09:54:20Z | node scripts/round5_validate_evidence.mjs --key=visual_metrics --kind=visual_metrics --file=docs/audit/frontend-visual-metrics-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-round5.json | passed |
| visual_metrics_selftest | passed / 0 | 2026-12-17 09:29:02Z → 2026-12-17 09:35:41Z | C:\Program Files\nodejs\node.exe E:\SW Upload\DATA2X Project\data2x\scripts\frontend_visual_metrics_selftest.mjs --json=docs/audit/frontend-visual-metrics-selftest-round5-final.json | passed / 0 | 2026-12-17 09:54:20Z → 2026-12-17 09:54:20Z | node scripts/round5_validate_evidence.mjs --key=visual_metrics_selftest --kind=visual_metrics_selftest --file=docs/audit/frontend-visual-metrics-selftest-round5-final.json --runlog=docs/audit/frontend-evidence-runlog-rou… | passed |

自动汇总：evidence 17 项 —— **passed 17 / failed 0 / blocked 0 / skipped 0**；测试断言合计 1345/1345（failed 断言 0）；warning 对象合计 78；failure 对象合计 0。 `evidence_all_exit_zero` 由 strict checker 按 producer 真实 exit_code 计算（blocked/skipped 不参与；manifest 不自证）。

#### 全部 evidence 明细摘要（自动）

| key | kind | status | exit_code | total/passed/failed/warnings/failures | data_source | declared_only |
|---|---|---|---|---|---|---|
| audit_regression | audit | passed | 0 | 805/805/0/77/0 | real | total, passed, failed, http, allowlist_hits, requestfailed_failed, requestfailed_canceled, source_stable, served_stable |
| audit_selftest | audit_selftest | passed | 0 | 107/107/0/0/0 | mock | — |
| behavior_regression | behavior | passed | 0 | 72/72/0/1/0 | mixed | legacy_total, legacy_passed, audit_checks_total, audit_checks_passed, source_stable, served_stable, http, allowlist_hits |
| capture | capture | passed | 0 | 18/18/0/0/0 | real | cleanup_errors, page_errors, console_errors |
| draft_concurrency | draft_concurrency | passed | 0 | 14/14/0/0/— | mixed | — |
| draft_recovery | draft_recovery | passed | 0 | 16/16/0/0/— | real | — |
| job_safety | job_safety | passed | 0 | 19/19/0/0/— | real | — |
| jobs_cursor | jobs_cursor | passed | 0 | 16/16/0/0/0 | mixed | status, data_source, mode, source_stable, served_stable, mock_checks, real_qa_checks, mock_data_source, real_qa_data_source |
| jobs_virtual | jobs_virtual | passed | 0 | 25/25/0/0/0 | mixed | status, data_source, mode, source_stable, served_stable, mock_checks, real_checks, append_pages, virtualized_rows_max, big_group_kids |
| pagination_regression | pagination | passed | 0 | 20/20/0/0/0 | mixed | mode, source_stable, served_stable, mocked_history_checks, real_legacy_checks, real_cursor_checks, real_cursor_all_503_expected_qa, jobs_parallel_check |
| perf_jobs_after | jobs_perf | passed | 0 | 8/8/0/0/0 | mixed | expected_scenarios, scenarios, measured_runs_planned, warmup_runs, valid_measured_samples, trace_files, anomalies |
| perf_runs_after | jobs_perf | passed | 0 | 7/7/0/0/0 | mixed | expected_scenarios, scenarios, measured_runs_planned, warmup_runs, valid_measured_samples, trace_files, anomalies |
| review | review | passed | 0 | 80/80/0/0/0 | real | — |
| runs_inp_after | runs_inp | passed | 0 | 20/20/0/0/0 | mixed | measured_runs_requested, measured_runs_completed, measured_runs_ok, search_inp_ms, web_vitals_oninp_ms, typing_inp_ms, search_e2e_node_ms, typing_node_ms, after_typing_to_applied_node_ms, browser_typing_ms, browser_api_wait_ms, longtask_max_ms, longtask_count, vitals_compared |
| runs_virtual_after | runs_virtual | passed | 0 | 27/27/0/0/— | mixed | — |
| visual_metrics | visual_metrics | passed | 0 | 70/70/0/0/0 | real | route_checks_expected, routeChecks, contrastBadTotal, touchBadTotal, desktopCompactControls, h1Missing, h1Duplicate, alignMismatch, overflow, touchBadMobile, contrastTop |
| visual_metrics_selftest | visual_metrics_selftest | passed | 0 | 21/21/0/0/— | mock | — |

> `declared_only` 字段无法由 checker 从逐条明细独立重算，已在 manifest 中显式标注；其余可由明细重算的字段均由 checker 重算。

## 12. 前端/后端测试明细与测试文件 SHA256

最终测试记录（见下表；原始日志/证据路径见 log 列；测试明细以实际执行日志为准）。web 单元/类型/lint/build 与 Rust 回归、E2E producer 结果见 §11/§12。

| 套件/命令 | 结果 | 退出码 | 日志/证据 |
|---|---|---|---|
| Web unit tests: `cd web && npm test` (vitest run) | 36 files / 522 passed / 0 failed（22.84s） | 0 | docs/audit/web-vitest-round5-final.log |
| Web typecheck + lint: `cd web && npm run check` (vue-tsc --noEmit + eslint) | 0 errors / 189 warnings | 0 | docs/audit/web-check-round5-final.log |
| Web production build: `cd web && npm run build` | built in 11.13s；dist/assets/index-DCm04X3e.js = 195.05 kB（gzip 70.67 kB） | 0 | docs/audit/web-build-round5-final.log |
| Rust full lib tests (attempt2 FINAL): `cargo test --workspace --locked --lib --no-fail-fast` | 407 passed / 0 failed / 1 ignored（816.90s，17:24:24→17:38:11；clean 06d2cee） | 0 | docs/audit/rust-round5-final-lib-test2.log |
| Rust full lib tests (attempt1, 并行 E2E 负载下 timing flake；如实留档) | 406 passed / 1 failed / 1 ignored（exit 101）；失败 `api::dataapi::tests::p2_01_grants_and_user_sql_share_deadline_and_failures_are_fail_closed`（SHOW GRANTS 700ms+query 2000ms vs 1s deadline 的并发 timing flake）；隔离重跑 1 passed/3.28s；dataapi.rs 自 9465bf6 无 diff；attempt2 clean 全通过 | 101 | docs/audit/rust-round5-final-lib-test1-flake.log |
| Rust fmt: `cargo fmt --check`（final 06d2cee） | exit 0 | 0 | docs/audit/rust-round5-final-result.json |
| Rust clippy: `cargo clippy --workspace --locked --lib -- -D warnings`（final 06d2cee） | Finished dev profile in 15.16s；exit 0 | 0 | docs/audit/rust-round5-final-clippy.log |
| Rust integration SEC-01 startup (prebuilt binary) | 4 passed / 0 failed；exit 0 | 0 | docs/audit/rust-round5-final-result.json |
| Rust final total（attempt2 lib 407 + sec01 4） | 411 passed / 0 failed / 1 ignored；fmt/clippy exit 0 | 0 | docs/audit/rust-round5-final-result.json |
| E2E / audit / perf / INP producers（17 evidence，clean 06d2cee；详见 §11 evidence 表） | jobs_virtual 25/25、jobs_cursor 16/16、behavior 72/72、pagination 20/20（并行首轮 19/20 PG-05 flake 后轻载重跑成功）、job_safety 19/19、draft_recovery 16/16、draft_concurrency 14/14、visual_metrics 70/70、visual_metrics_selftest 21/21、audit_selftest 107/107（24 scenarios）、review 80/80、audit_regression 805/805、runs_virtual 27/27、runs_inp 20/20 targets met（quiet 64/176/240ms；contended 244/1288/447ms 留存）、perf_jobs 8/8、perf_runs 7/7、capture 18/18；全部 exit0 | 0 | docs/audit/frontend-evidence-runlog-round5.json（17 producer_runs + 17 validator_runs，validator 全 passed；adopted-from-existing-producer-output 见 provenance） |

测试文件 SHA256（自动，checker 会重算核对）：

| 测试文件 | total_lines | bytes | sha256 |
|---|---|---|---|
| `scripts/__tests__/round5-evidence-selftest.mjs` | 483 | 39176 | `07c4918833ecb0e36532dcac89643ac1f2d67547bdae1b202bc595d397963b88` |
| `scripts/frontend_audit_selftest.mjs` | 1139 | 82128 | `bc10561a8973aa890cacd1a10ec0a8536e7218e642f5a7a042da6df7548d71aa` |
| `web/src/components/jobs/__tests__/JobsVirtualList.test.ts` | 446 | 20022 | `01ae0dbab94d1d0ae40c4c231adcd86c45111143e9b7ac7315222a12515da22e` |
| `web/src/components/runs/__tests__/RunsHistoryVirtualList.test.ts` | 637 | 28251 | `3f39876e6a12172e2cd4c17205100a1f200c2d59e0132db1485f8aa37c8d77e7` |
| `web/src/components/runs/__tests__/RunsSearchInput.test.ts` | 190 | 8729 | `e92337424e825e1a12ca36f5d9c84ff3a01c4447d553302c5c8c15a1dfd0c22b` |
| `web/src/lib/__tests__/jobsVirtualList.test.ts` | 537 | 25166 | `88e7cdc48317f22cac07642fb55970236da510cc031db44c6466f7e1f1f2a2f8` |
| `web/src/lib/__tests__/runsStickyIndex.test.ts` | 232 | 11559 | `bad477b8be087406fb7979538e8d36f401b68059258939abfd01412244d13b82` |
| `web/src/lib/__tests__/virtualList.test.ts` | 412 | 19996 | `7f8eab8088bd61977fb1e85e05f9082fbac5006f769dff08ae648ac17bb47194` |
| `web/src/views/__tests__/useJobsListModel.test.ts` | 1281 | 48320 | `a7643fb4d99da4ced6bc9fa04056ce7a7a0e0dc48643b16730f57065eb752522` |
| `web/src/views/__tests__/useRunsHistory.test.ts` | 1054 | 43984 | `becff72b0f95563ba01a54887a82de4dbcc5449984464f71d84dd114e6d60aa3` |

## 13. 未完成项、blocked 项、warning、外部环境限制

- Runs INP（final head clean 安静重跑，n=20）：after median 64ms / P95 176ms / max 240ms；after LongTask max 0ms；baseline median 92ms / P95 608ms / LongTask max 256ms；targets verdict=met（目标 median≤200 / P95≤500 / LongTask≤200）。另保留 contended attempt（median 244ms / P95 1288ms / max 1488ms / LongTask 447ms）：受外部争用，不删除、不替代 final、不用于 target 判定；说明 run-to-run 变异大。
- Jobs B 交互 INP/Event Timing：JOBS-B-INP=NOT_MET（Jobs B flow n=5；每 scenario/phase 取每样本该 phase 内 Event Timing 交互 duration 最大值（INP 代理），再取 5 样本 median/P95/max。mock-flow-2000：load-more 560→208（P95 1016→384）、search 888→328（P95 1104→384）、status-filter: n=0（该 select 交互无 interactionId）、reset 632→208（P95 888→864）；rea）；未达标即 NOT_MET，不以其它场景改善覆盖。
- perf compare regressions 共 12 条（after median 比 baseline 高 ≥10% 的自动列表，含 software rendering/loaded-state/负载/夹具差异）须逐项保留，不以平均掩盖。
- 真实硬件 GPU / 真实用户 RUM/P75 / 真实生产 HANA-Doris / 屏幕阅读器 / IME / 物理触屏 / Safari-Firefox / GitHub Actions 实际运行未验证（不得写成通过）。
- Capture provenance：已提交的 `scripts/frontend_capture.mjs` 仍用旧 `.jobs-list .jobcard` 编辑入口选择器（Jobs 虚拟化后首视口为组头/子任务行，无该元素），首轮 14/18 exit1；final capture 使用 evidence-local 适配副本 `docs/audit/round5/local-scripts/frontend_capture_virtual.mjs`（仅改编辑入口选择器，未弱化 overlay/截图断言），18/18 exit0；local-scripts 随证据提交，旧 exit1 留档。下轮应把该选择器修复同步回 committed script。
- Pagination：并行 E2E 负载下首轮 PG-05（240ms 防抖窗口内不应发新请求）19/20、exit1；轻载单独重跑 20/20、exit0（最终文件 17:48:02 版本）；原失败为首轮并行负载 timing flake，已留档并覆盖。
- Jobs cursor harness：修复 `st=s`（MOCK-04→05 retry state）后 16/16；未修前 adapted cursor MOCK-05 因旧 state 误报。该修复已入最终 code_head。
其它未完成/未验证项见 risks/external_limits；所有 blocked/skipped/failed evidence 不得被计作 passed（strict checker 语义）。
Round5 revision 说明：本报告修订在 Round6 code_head 之后交付，仅更新 docs/audit（report/claims/manifest/consistency）；Round5 evidence 仍绑定 code_head=`06d2cee78a2141832fa5028ef75a3fa773f8b1a6` / evidence_head=`e0b4d9f8a33734c86e53efb2abb38943557683e0`（未改）；Round6 源码/工具变更被显式列入 manifest.revision_context.allowed_non_evidence_paths（44 项，与 git diff 06d2cee..HEAD 非 docs/audit 路径集合精确一致）。Round6 自己的证据/报告另见 round6-* 文件，不覆盖本报告绑定的证据 head。

未完成/未达标项（spec.round5_report.unfinished）：
- Runs INP（final head clean 安静重跑，n=20）：after median 64ms / P95 176ms / max 240ms；after LongTask max 0ms；baseline median 92ms / P95 608ms / LongTask max 256ms；targets verdict=met（目标 median≤200 / P95≤500 / LongTask≤200）。另保留 contended attempt（median 244ms / P95 1288ms / max 1488ms / LongTask 447ms）：受外部争用，不删除、不替代 final、不用于 target 判定；说明 run-to-run 变异大。
- Jobs B 交互 INP/Event Timing：JOBS-B-INP=NOT_MET（Jobs B flow n=5；每 scenario/phase 取每样本该 phase 内 Event Timing 交互 duration 最大值（INP 代理），再取 5 样本 median/P95/max。mock-flow-2000：load-more 560→208（P95 1016→384）、search 888→328（P95 1104→384）、status-filter: n=0（该 select 交互无 interactionId）、reset 632→208（P95 888→864）；rea）；未达标即 NOT_MET，不以其它场景改善覆盖。
- perf compare regressions 共 12 条（after median 比 baseline 高 ≥10% 的自动列表，含 software rendering/loaded-state/负载/夹具差异）须逐项保留，不以平均掩盖。
- 真实硬件 GPU / 真实用户 RUM/P75 / 真实生产 HANA-Doris / 屏幕阅读器 / IME / 物理触屏 / Safari-Firefox / GitHub Actions 实际运行未验证（不得写成通过）。
- Capture provenance：已提交的 `scripts/frontend_capture.mjs` 仍用旧 `.jobs-list .jobcard` 编辑入口选择器（Jobs 虚拟化后首视口为组头/子任务行，无该元素），首轮 14/18 exit1；final capture 使用 evidence-local 适配副本 `docs/audit/round5/local-scripts/frontend_capture_virtual.mjs`（仅改编辑入口选择器，未弱化 overlay/截图断言），18/18 exit0；local-scripts 随证据提交，旧 exit1 留档。下轮应把该选择器修复同步回 committed script。
- Pagination：并行 E2E 负载下首轮 PG-05（240ms 防抖窗口内不应发新请求）19/20、exit1；轻载单独重跑 20/20、exit0（最终文件 17:48:02 版本）；原失败为首轮并行负载 timing flake，已留档并覆盖。
- Jobs cursor harness：修复 `st=s`（MOCK-04→05 retry state）后 16/16；未修前 adapted cursor MOCK-05 因旧 state 误报。该修复已入最终 code_head。

Open items（manifest.open_items）：
- GitHub Actions 未运行/未进 main
- 真实环境未验证（GPU/RUM/生产 DB/屏幕阅读器/IME/触屏/Safari/Firefox）

外部环境限制（spec.round5_report.external_limits）：
- headless Edge + --disable-gpu（SwiftShader/ANGLE 软件渲染，真实 GPU=false）；实验室单机 n=5（INP n=20），非 RUM/生产 P75。
- Jobs/Runs A/B 的 mock/loaded-state 夹具为确定性数据（非生产/Doris/HANA）；A 的 oversized loaded-state 非契约，不能代表真实分页加载；B real QA 数据规模小、可能随 QA 状态变化；Runs real QA 在 Doris 不可用时 503 error_state（记录，不作性能对比）。
- baseline 使用 Round4 old dist 静态快照（index-CL5yjbTK.js，非当前 build）；baseline 采样时工作树可能 dirty（source_stable=false，旧 dist 为准）；after 为 clean code_head 06d2cee + 最终 build index-DCm04X3e.js。
- GitHub Actions workflow 未进 main/未运行（CI external_blocked）。
- 真实生产 HANA/Doris、真实屏幕阅读器/中文 IME/物理触屏/Safari/Firefox 未验证。

Evidence 派生 warning（逐项保留，不隐藏；warning≠failure）：
- audit_regression: audit:total-not-derivable — total=805/passed=805 为运行时断言计数器，JSON 未保存逐条断言，无法独立重算；已核对 total=passed+failed、failed=failures.length
- draft_concurrency: mock:mock-signals-spec-only — data_source=mixed 的 mock 分类来自 spec/声明配置（raw 自动扫描未命中）；已按 producer 配置记录
- runs_virtual_after: mock:mock-signals-spec-only — data_source=mixed 的 mock 分类来自 spec/声明配置（raw 自动扫描未命中）；已按 producer 配置记录
- visual_metrics_selftest: mock:mock-signals-spec-only — data_source=mock 的 mock 分类来自 spec/声明配置（raw 自动扫描未命中）；已按 producer 配置记录

Manifest build_warnings：
- code_head 之后存在非证据源码变更: scripts/__tests__/round6-audit-records-selftest.mjs, scripts/__tests__/round6-mock-composition-selftest.mjs, scripts/__tests__/round6-report-claims-selftest.mjs, scripts/__tests__/round6-revision-context-selftest.mjs, scripts/build_frontend_evidence_manifest.mjs, scripts/build_round6_report.mjs, scripts/frontend_audit.mjs, scripts/frontend_audit_selftest.mjs（checker 会判 stale）

**未达标/回退如实保留**：Runs INP final after median 64ms / P95 176ms / max 240ms、LongTask max 0ms（baseline median 92ms / P95 608ms / LongTask max 256ms）；targets.verdict=met，未达标项如实列出。Jobs B 交互 INP 见 targets；perf comparison 自动列出 12 条 regressions（软件渲染/负载/夹具差异），不能以平均/单项 median 宣称全胜。
**A/B/夹具限制**：A 的 loaded-state oversized 首响应是 non-contract 夹具；Jobs/Runs mock 为确定性合成数据；B-real QA 数据规模小且可能随 QA 状态变化；Runs real QA 503 error_state 不作性能对比。
**基线/环境**：baseline 是 Round4 old dist（非当前 build，采样时 dirty）；after 为 clean 06d2cee + index-DCm04X3e.js；headless Edge + --disable-gpu 软件渲染（real_gpu=false），n=5/INP n=20 实验室 P95（nearest-rank）≠ RUM；run-to-run 变异大（尤其 2500/group500/10000）；INP 安静轮 vs contended 轮 median 64→244ms、P95 176→1288ms 即例证（contended 仅保留不作 target）。
**未验证真实环境**：真实硬件 GPU、真实用户 RUM/P75/P95、真实生产 HANA/Doris、真实屏幕阅读器/中文 IME/物理触屏/Safari/Firefox、GitHub Actions 实际运行（workflow 未进 main/未运行）。
**CI/权限**：无真实 CI 运行证据；不得写成 CI 通过。审计的 QA Doris allowlist 不是生产验证。
- A 夹具不是真实分页：Jobs N 行/ Runs 1000/5000/10000 loaded-state 都使用“首响应一次返回 N 条（超 limit 的 non-contract 夹具）”；仅用于相同已加载数据量下 UI 渲染/滚动/DOM/heap/sticky 对比，不代表真实 cursor 每批 50/100 的加载性能；真实多批加载见 B（Jobs mock-flow-2000/real-flow, Runs 1000-multibatch）。
- A 与 B 不是同一工作量：A 比较同已加载行数；B 首屏是真实 50 条/页（Jobs）与真实 100 条/批（Runs）的端到端流程；B 的 wall-clock 含真实/mock 网络等待与页面 boot，不能与 A 的 N 行渲染直接相减或互相替代。
- baseline 是 Round4 old dist（index-CL5yjbTK.js sha 133c117d…，静态快照 r5-baseline-dist），after 是 Round5 最终 build（见 build.after）；baseline 在采样时工作树因其它 agent 并行修改产品代码为 dirty（source_stable=false），但 baseline 始终由静态快照服务，不受工作树影响；authoritative 身份是快照 index JS SHA。after 的 source_state/source_stable 以 JSON 为准（最终代码 clean 时 source_stable=true）。
- A 的 `/api/` 全部 mock（含配套接口）；A load 墙钟仍含页面 boot/bundle 解析与 mock route 传输等待（大 fixture 响应 2500/10000 条 payload 较大），不能只看 load 墙钟判定渲染成本：同时看 C 的 post-parse→mutation window、DOM、renderedRows、heap、scroll。
- B-real 使用 QA 18877 真实只读数据与后端（baseline 走静态旧 dist + proxy 到同一 QA；after 直连 QA 新 build）；QA 数据/后端状态在 baseline/after 间可能随时间/其它验证变化；Jobs real QA 数据规模小（首屏 69 行/50 entries），不能当大数据性能；B-real 的配套 API 耗时逐端点记录（jobs-first-screen-api-each），不归因 /api/jobs/groups。
- B mock Jobs 2000 数据集与 B mock Runs 100/1000 均为确定性合成数据（真实形状克隆）；非真实 Doris/HANA/生产数据。
- runs-b-real 在 Doris 不可用时按契约 503 source-unavailable → 记录 error_state，不作性能对比/回归（baseline/after 均记录实际值）；如 after 有真实数据再按实际 JSON 解读。
- Runs INP n≥10–20 独立 context 真实键盘输入由 perf-trace 产出（scripts/frontend_runs_inp_round5.mjs → docs/audit/frontend-runs-inp-round5-{baseline,after}.json + traces）；本 compare 的 runs_inp 字段在文件存在时引用并注明 producer=perf-trace；若尚无文件则明确 pending，不伪造。runs-b-100-flow 的 n=5 INP 仅端到端/分段参考。
- Round4 baseline 的 __D2X_RUNS_VIRTUAL__.snapshot() 无 sticky 计数/updateStats/appendHistory/groupEntryIndicesLength → baseline 这些指标 N/A（不伪造）；after 诊断计数用于证明 O(log G)/append fast path，最终 O(log G) 仍依赖 perf-trace 单测/组件诊断。Jobs Round4 baseline 无 __D2X_JOBS_VIRTUAL__ → after diag 的 renderedEntries/renderedRows/loadedRows 等 baseline N/A，用 DOM 行数与 DOM nodes 对照。
- C 的 input→debounce 使用 setTimeout(150–900ms) 包裹 + 最后一个 input 事件估算；API headers/body/parse 用 fetch/Response.text/JSON.parse 包裹；DOM mutation 窗口用 MutationObserver 批处理；无产品内部 mark 时 normalize/index 与 Vue render 不可严格再分，合并报告。settle tail 含 harness 轮询/固定 settle/state 采集，不是纯 paint；paint/presentation 参考 trace layout/style 与 rAF/INP。
Round5 revision 说明：本报告修订在 Round6 code_head 之后交付，仅更新 docs/audit（report/claims/manifest/consistency）；Round5 evidence 仍绑定 code_head=`06d2cee78a2141832fa5028ef75a3fa773f8b1a6` / evidence_head=`e0b4d9f8a33734c86e53efb2abb38943557683e0`（未改）；Round6 源码/工具变更被显式列入 manifest.revision_context.allowed_non_evidence_paths（44 项，与 git diff 06d2cee..HEAD 非 docs/audit 路径集合精确一致）。Round6 自己的证据/报告另见 round6-* 文件，不覆盖本报告绑定的证据 head。

## 14. 未执行/未验证事项（不得写成通过）与 CI 状态

- 未验证：真实硬件 GPU
- 未验证：真实用户 RUM/P75
- 未验证：真实生产 HANA/Doris
- 未验证：真实屏幕阅读器/中文 IME/物理触屏/Safari/Firefox
- 未验证：GitHub Actions 实际运行
- 未验证：真实硬件 GPU（headless 软件渲染）
- 未验证：真实用户 RUM/P75/P95（实验室样本）
- 未验证：真实生产 HANA/Doris（仅隔离 QA Doris/QA SQLite）
- 未验证：GitHub Actions 实际运行（未进 main/未运行）


CI 状态（自动）：status=`external_blocked`，workflow_in_main=`false`，actions_run=`null`，actions_url=`—`；pending 文件=`—`（exists=null）；**pending 文件存在 ≠ 已进 main / 已运行**。
CI note：按最终实际状态填写；本轮不得把未运行写成通过。

未验证真实环境/外部限制：生产数据库（HANA/Doris 生产）、真实 GPU、真实用户 RUM/P75、屏幕阅读器、IME、物理触屏、Safari/Firefox、GitHub Actions 实际运行等均未验证，不能描述为通过；mock/QA/headless 证据不得描述成生产/真实 GPU/RUM。

## 15. 下一轮建议

Runs INP：final quiet run 的 search_inp_ms 为 median 64ms / P95 176ms / max 240ms（targets.verdict=met；baseline 92/608/896）；下一轮重点是保持 P95 稳定性、定位 contended attempt（244/1288/1488ms；LongTask 447ms，另存不作 target）与尾延迟原因，并继续降低 e2e 墙钟（quiet 518.5/1145ms vs baseline 560.5/1918ms）。注意 `web_vitals_oninp_ms` 是不同 scope（quiet 76/248/544ms），不可与 `search_inp_ms` 的 176ms 混为同一 P95。
Jobs B 交互 INP/Event Timing 目标 NOT_MET：下一轮继续拆分交互阶段（debounce/渲染/大组）并降低尾部；保留 loaded-state 与真实 cursor 两类度量，不混淆 A/B 工作量。
真实环境验证：真实 GPU/浏览器（Safari/Firefox）、RUM、生产/准生产数据、屏幕阅读器/中文 IME/物理触屏；GitHub Actions workflow 进入 main 并实际运行 CI。
性能回归治理：对 perf comparison 的 regressions 逐项归因/建立阈值门禁；n=5 的 P75/P95 不稳定，下一轮增大 n 或分层重复测量（保留原始 samples/traces）。

## 附录 A：源码/脚本/报告行数与字节（自动，total_lines 口径）

| 文件 | total_lines | non_empty_lines（参考） | bytes | sha256 |
|---|---|---|---|---|
| `scripts/__tests__/round5-evidence-selftest.mjs` | 483 | 464 | 39176 | `07c4918833ecb0e36532dcac89643ac1f2d67547bdae1b202bc595d397963b88` |
| `scripts/build_frontend_evidence_manifest.mjs` | 663 | 625 | 33313 | `200018956ed3333960aec30912a6128a1f7c03f6737bfde9f2a8975025187577` |
| `scripts/build_round5_report.mjs` | 566 | 528 | 37981 | `87fd508df78b08646be6918a80c940df5093536aa70447465a022e7d4d76492c` |
| `scripts/frontend_audit.mjs` | 1212 | 1186 | 65508 | `96f3f686b5d6de5714c57737dc5d6eb1b039d0a870338ed376aec65ad3e7f2c7` |
| `scripts/frontend_audit_selftest.mjs` | 1139 | 1091 | 82128 | `bc10561a8973aa890cacd1a10ec0a8536e7218e642f5a7a042da6df7548d71aa` |
| `scripts/frontend_evidence_consistency.mjs` | 1025 | 981 | 68549 | `9e05e6b6ec1a55b57ea3d28abb69a2080d5d698872eab6124b9806065f100073` |
| `scripts/frontend_jobs_cursor_round4.mjs` | 1467 | 1426 | 88643 | `a3a7aaae2dd4e169bce37eb3522f47427092c8b6b4c0cb1157597330b7e867f1` |
| `scripts/frontend_jobs_virtual_round5.mjs` | 1935 | 1886 | 108080 | `6276216da11c0d7e92c4dc795930352e8903a58accc7509f8ea0eba46730a034` |
| `scripts/frontend_perf_round5_compare.mjs` | 437 | 417 | 53044 | `1f461f56e4d80f62e31301535e228e2fe7ded024e9901d9a5e1c61f1591777cf` |
| `scripts/frontend_perf_round5_jobs.mjs` | 680 | 656 | 44566 | `a64377183477aade03fdf5ad0a811477d5cb76dc77fa501baf4c6be07e4de28b` |
| `scripts/frontend_perf_round5_runs.mjs` | 619 | 606 | 50363 | `91a721c8580cb28d1078c8841d8e936c370fc62f62886d5a68144e8199287f72` |
| `scripts/frontend_runs_compare_round5.mjs` | 147 | 146 | 14268 | `2c54f6bf11748990d7cefc58813ec745aedf5edc652028a655bd7c9155bdc882` |
| `scripts/frontend_runs_inp_round5.mjs` | 729 | 708 | 47597 | `b1c4d9bf7744b7ec1d02ff5ce9fe8fe7c1d067cfd2af36e8aa63fc0174c87420` |
| `scripts/frontend_runs_virtual_round5.mjs` | 343 | 332 | 27778 | `20d7e7004fa561cd3d60060bbe74d2c5caeb3e394c6cfbe4ded51e95f90e3120` |
| `scripts/lib/audit-cards.mjs` | 303 | 293 | 14701 | `8145fed8888c6114c015d9a3f6224a9a41ee41e3c657f642f83bafb6c9b2aa00` |
| `scripts/lib/evidence-common.mjs` | 1245 | 1191 | 78375 | `73bc422173b3d64ba66cea41edee521b6b55f50501b36d04368fadcfa5c40c52` |
| `scripts/lib/jobs-diag-state.mjs` | 213 | 203 | 9939 | `6c90915afe8755a9273aca8658c75727730c394ccf9097bb58054c06d01301c7` |
| `scripts/lib/perf-round5-lib.mjs` | 726 | 701 | 43035 | `e27ee159be8be1a1ed95e6746356195e032d7e54ddb913781722209ed9244c7e` |
| `scripts/round5_check_impl.mjs` | 1044 | 1005 | 88994 | `f07c8086f914ba60602f8ed60be6548ae327f38c640a8dec5a8ac560bf59b996` |
| `scripts/round5_lib.mjs` | 219 | 205 | 13597 | `3b61696b19455face0d289b6e2bc15b0f449dec2114afde249c7ac5396abc1e7` |
| `scripts/round5_manifest_impl.mjs` | 836 | 811 | 51909 | `9ae71b8ad1a03eca3f74ac18a8e40ee62c6f639e99c9060e9734c7e942f149a8` |
| `scripts/round5_mock_signals.mjs` | 225 | 218 | 12348 | `51218abef8b13199ed1a98cd92181b96a422bc310e4e524f5982414db365af38` |
| `scripts/round5_run_evidence.mjs` | 648 | 633 | 36107 | `6012a89e2900285f29ff3ea151f40d5d16681bf88385619067c94973db1c99e3` |
| `scripts/round5_validate_evidence.mjs` | 136 | 126 | 10927 | `9708fe05abefcb63a1625b6ce9c66f246c308a837ffadb7d5f08dd7364578121` |
| `web/src/components/jobs/JobsVirtualList.vue` | 769 | 729 | 26720 | `011631c8664fd31bee69e12fae04bd5089c78a47c8e7f0d3fb53dfab3fbc9078` |
| `web/src/components/jobs/__tests__/JobsVirtualList.test.ts` | 446 | 418 | 20022 | `01ae0dbab94d1d0ae40c4c231adcd86c45111143e9b7ac7315222a12515da22e` |
| `web/src/components/runs/RunsHistoryVirtualList.vue` | 855 | 821 | 32344 | `87b07b8861a89facf9eeca5995faea6d6ea6842752275beae0cd30e5e7601404` |
| `web/src/components/runs/RunsSearchInput.vue` | 196 | 184 | 6932 | `b95d1e6bc9a283c24783c4ad358acc4418f09b676e7ddc9d01d5fecedb80f1e1` |
| `web/src/components/runs/__tests__/RunsHistoryVirtualList.test.ts` | 637 | 615 | 28251 | `3f39876e6a12172e2cd4c17205100a1f200c2d59e0132db1485f8aa37c8d77e7` |
| `web/src/components/runs/__tests__/RunsSearchInput.test.ts` | 190 | 179 | 8729 | `e92337424e825e1a12ca36f5d9c84ff3a01c4447d553302c5c8c15a1dfd0c22b` |
| `web/src/lib/__tests__/jobsVirtualList.test.ts` | 537 | 512 | 25166 | `88e7cdc48317f22cac07642fb55970236da510cc031db44c6466f7e1f1f2a2f8` |
| `web/src/lib/__tests__/runsStickyIndex.test.ts` | 232 | 223 | 11559 | `bad477b8be087406fb7979538e8d36f401b68059258939abfd01412244d13b82` |
| `web/src/lib/__tests__/virtualList.test.ts` | 412 | 392 | 19996 | `7f8eab8088bd61977fb1e85e05f9082fbac5006f769dff08ae648ac17bb47194` |
| `web/src/lib/jobsVirtualList.ts` | 943 | 889 | 33846 | `67a061032abfa83bdc93e1019b185927b0a0e780c424e696431afe4ae6873b5e` |
| `web/src/lib/runsStickyIndex.ts` | 168 | 157 | 6576 | `275b05d7bb2e38ec573776e2c485f92d1608a94180d60973cd0834510e4f0ff4` |
| `web/src/lib/virtualList.ts` | 711 | 673 | 26268 | `0846a201b2f2714f79bd1ec6cea44878c7f754ba1a11d4c1ed8ac95017e0f7e7` |
| `web/src/views/Jobs.vue` | 1887 | 1833 | 57371 | `76768d27b3c83abfa31f147c9d2242caea79d1ff46b34cba7dbcbc327c59f9bd` |
| `web/src/views/Runs.vue` | 1550 | 1479 | 80419 | `83386f51ec1f031a6f1b1d167312beeb6803820b8db798967f5a2b67f677079d` |
| `web/src/views/__tests__/useJobsListModel.test.ts` | 1281 | 1218 | 48320 | `a7643fb4d99da4ced6bc9fa04056ce7a7a0e0dc48643b16730f57065eb752522` |
| `web/src/views/__tests__/useRunsHistory.test.ts` | 1054 | 993 | 43984 | `becff72b0f95563ba01a54887a82de4dbcc5449984464f71d84dd114e6d60aa3` |
| `web/src/views/useJobsListModel.ts` | 622 | 574 | 23820 | `e0b0bc9fffcdb5a355aeef68a74c497094b8365fe05634fb8c5ada7ce1ffe12a` |
| `web/src/views/useRunsHistory.ts` | 872 | 814 | 33312 | `5e94b488cf817de9ee92e0f7c7c1190b9bb15f510387724e86ecc62acfe2293c` |
| `docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND5_FINAL_REPORT.md`（本报告自身） | 见 manifest.source_line_counts | — | — | 由 checker 校验 live 值（不进入正文表，避免自指） |

## 附录 B：截图（自动遍历目录）

截图合计 **103** 个文件（其中图片 103 个），目录：

- `docs/audit/frontend-review-screenshots-round5-final`：6 个（图片 6；1905015 bytes；tree_sha256 `2691a20fa0caaaa62bb8d40da0b2513fe7449b83647beef69c4129a631362e06`）
- `docs/audit/frontend-screenshots-round5-final`：97 个（图片 97；37838921 bytes；tree_sha256 `0d1c6eaea6fd36c3121140983425bd75a3da23f7216849912556fa2a00c02e41`）

## 附录 C：环境与 CI（自动）

- node: `v26.12.1`；npm: `11.21.0`；playwright: `1.60.0-alpha-1774999321000`
- browsers: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`、`Microsoft Edge (Playwright Chromium, headless)`、`Microsoft Edge (Playwright Chromium, headless) 159.0.4402.55`、`chromium 159.0.4402.55`；edge: `Microsoft Edge (Playwright Chromium) 159.0.4402.55`
- os: `{"platform":"win32","type":"Windows_NT","release":"10.0.26100","version":"Windows Server 2025 Datacenter","arch":"x64","cpus":16,"total_memory_mb":49152}`；timezone: `Asia/Shanghai`；locale: `zh-CN`
- per-evidence environment_id：audit_regression=`env-c040104a7915`(evidence)、audit_selftest=`env-c040104a7915`(evidence)、behavior_regression=`env-c040104a7915`(evidence)、capture=`env-c040104a7915`(evidence)、draft_concurrency=`env-f73bff572aae`(evidence)、draft_recovery=`env-f73bff572aae`(evidence)、job_safety=`env-f73bff572aae`(evidence)、jobs_cursor=`env-c040104a7915`(evidence)、jobs_virtual=`env-38ebfb8dfb7f`(evidence)、pagination_regression=`env-c040104a7915`(evidence)、perf_jobs_after=`env-046ff2ce34e4`(evidence)、perf_runs_after=`env-dedb21e1648f`(evidence)、review=`env-f73bff572aae`(evidence)、runs_inp_after=`env-296a4aeba92a`(evidence)、runs_virtual_after=`env-41f76c785a0a`(evidence)、visual_metrics=`env-f73bff572aae`(evidence)、visual_metrics_selftest=`env-d7db101b4a1a`(evidence)

## 附录 D：manifest 验证/一致性与复核命令

- producer/validator 分离：evidence JSON 顶层为 producer 实际运行字段；validator 运行单独记录于 runlog.validator_runs 与 manifest.evidence[].validator*；manifest 记录 head_at_generation/report_commit 的 ancestry 关系。
- strict checker：`node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round5-final.json --json=docs/audit/frontend-evidence-consistency-round5-final.json`（push 后追加 `--require-remote` 复核远端可达性）。
- 复核顺序：producer runner → validator runner → evidence commit B → manifest draft → report → manifest final → report commit C → 回填 report_commit 重建 report/manifest → 交付 commit D → consistency。

> 本报告自动数值区块未手工统计；均可由 `scripts/frontend_evidence_consistency.mjs` 对照 manifest/evidence/runlog/源码重算。叙述/结构化数据来自 spec.report_sections / spec.round5_report（lead 提供，报告生成器不编造未提供的实测值）。

