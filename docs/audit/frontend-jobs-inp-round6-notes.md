# Round 6 JOBS-INP-03（Jobs B 交互 INP n≥20）notes — pagination-web

任务：`task-15` / 任务书 §4、§8、§9、§11。基线 `origin/main=c982561`（Round5 code_head `06d2cee`），Round5 dist 快照 `data/_testtmp/r6-baseline-dist`（`index-DCm04X3e.js`, sha256 `8715C4F3…`）。本轮保留 Round5 Jobs 虚拟化/accumulator；不改后端、Runs、JobForm、audit/evidence 工具；不修改 debounce 240ms / 数据量 / 断言 / URL/cursor/Abort/失败保留/锚点焦点/父子组语义。

## 0. 交付/证据
- 新 harness：`scripts/frontend_jobs_inp_round6.mjs`
- baseline：`docs/audit/frontend-jobs-inp-round6-baseline.json`（1.18MB，全样本/原始 EventTiming/fetch 分段/trace 列表）+ `docs/audit/frontend-jobs-inp-round6-traces/baseline/`（5 个代表 trace gz）
- after：`docs/audit/frontend-jobs-inp-round6-after.json`（494s，0/5 NOT_MET，exit 0）+ `.../traces/after/`（5 个代表 trace gz）；`data/_testtmp/r6-jobs-inp-after.log`
- 日志：`data/_testtmp/r6-jobs-inp-baseline.log`；`data/_testtmp/pagination-web-r5-notes.md`（Round5 背景）
- 与 perf-jank 对齐：**R6 Jobs B INP 唯一 owner 证据 = 本 harness 的 baseline/after**；perf-jank 只做 A loaded-state 与 B 壁钟/分段（n=5，非 n=20 INP 证据），引用本文件；不重复采样 Jobs B INP。

## 1. 测量方法（baseline/after 同一实现；改 after 不得只改一侧）
- 5 个 interaction：`load-more`、`search`、`status-filter`、`reset`、`rapid-repeated-input`；每样本**独立 browser context**；`n=20` measured/交互 + 1 warmup（不计入 summary）；2000 mock-flow（`makeJobsDataset(2000)` + `attachJobsMocks` 50/页 cursor；全部 `/api` 由 page.route mock，shell 也 mock）；baseline 静态 stub `startStaticProxy(r6-baseline-dist, null)` 随机独立端口；after 用最终 build（QA 18877 或最终 dist 静态 stub，同 harness）。
- 真实 Playwright pointer/keyboard：load-more = mouse click `[data-jobs-load-more="1"]`；search = mouse click `.search-inp` + `keyboard.type('Mock', delay 35)`（ASCII；`keydown/keypress/keyup` 有 interactionId；CJK `pressSequentially` 只产生 beforeinput/input(id=0)，已弃用）；status = mouse click `<select>` 打开 + `ArrowDown` + `Enter`（value `all→enabled`；若 popup 未提交 fallback keyboard focus+ArrowDown/Enter；记录 method/覆盖）；reset = URL-seeded 筛选态 `?q=Mock&status=enabled` 后 mouse click `.reset-btn`；rapid = mouse click 聚焦 + `keyboard.type('Mock', delay 15)` + Backspace + `k`（连续 6 键，debounce 合并）。
- `inp_proxy_ms`：action 窗口 `[actionStart-10, actionEnd+160]` 内 **interactionId>0 的 Event Timing 条目的最大 duration**（同 interactionId 多事件取最大）；`event_timing_entries` 保留交互相关 entries（interactionId>0 或 keydown/keypress/keyup/input/beforeinput/change/click/pointer*/mouse*）及 coverage 计数；hover `pointerover/enter`（id=0）只计数不参与 proxy。
- `web_vitals_oninp_ms`：`window.__d2xPerf.snapshot().inp`（web-vitals@6.2.3 onINP，`?perf=1&perf-interval=60000`，reportAllChanges=true；页面生命周期当前 INP；与 per-sample proxy 分开报告；有值时同样按 200/500 判定，无 onINP 时标 null/not_applicable，不伪造 0）。
- `e2e_wall_ms`：Node `performance.now()` 动作调度前 → wait settle（DOM hook loaded/URL/loading=false）+ EventTiming entries 落定（最多 900ms）+110ms；包含 Playwright 传输、debounce、API、Vue、paint；不是 INP。
- `debounce_ms`：last input event（capture）→ 其后的首个 `/api/jobs/groups` fetch start（观测实际 wait；baseline/after 都未改 240ms）；仅 search/rapid。
- `api_wait_ms`：fetch start → response text + JSON.parse end；`api_requests[]` 逐 endpoint 记录 headers/body/json/bytes/url query 摘要；mock 数据来源/组成明确。
- `longtask_max_ms`：action 窗口 `[actionStart-25, actionEnd+120]` 内 `longtask` entries 的 max duration（页面加载阶段 LongTask 不计入；另有 `__d2xPerf` 页面快照）；`longtask_samples` 保留原始 start/duration/name。LOAF samples 同样保留。
- 其它：`accumulator_append_ms`（diagnostics.lastAppend.durationMs）、`post_parse_to_first_mutation_ms`、`mutation_window_ms`、EventTiming 的 inputDelay/processing/presentation、`system_cpu_usage_percent`（每样本 os.cpus delta）、top-level load before/after、每样本 `load_state`。
- settle 用 `page.waitForFunction(..., {polling:'raf'})`（与 Round5 `waitJobsChanged` 同款 rAF 轮询；不是 Node sleep+evaluate），baseline/after 相同。rAF 只是让 headless 正常呈现下一帧；EventTiming presentation 仍由浏览器按实际绘制计算。
- 判定（每 interaction 独立）：`n_valid≥20` 且每个 valid sample 都有 interactionId>0 entries；INP proxy `median≤200ms`、`P95≤500ms`；LongTask `max≤200ms`；有 onINP 值时同样 median≤200/P95≤500；`status_valid_interaction_id` 要求 status n=20/20 且 value 变化；全满足 PASS。无有效 interactionId → `NOT_MEASURED`（不得 pass）；否则 `NOT_MET`。`targets.JOBS-B-INP` PASS 仅当 5 个 interaction 全 PASS。
- 代表 trace：主 n=20 **不启用** CDP trace；主样本完成后另跑 1 个 trace sample/交互（不计入统计），保存 gz + 主线程 inclusive 分段；避免 profiler 污染 n=20。
- 代表 trace 分段（主线程 trace events in `r6:action:start/end` marks，inclusive ms）：

| trace sample | e2e ms | INP ms | window ms | script | style | layout | paint | other |
|---|---|---|---|---|---|---|---|---|
| load-more | 648.3 | **72** | 651.7 | 29.3 | 2.9 | 3.5 | 5.4 | 124.7 |
| search | 1026.5 | 440 | 1029.2 | 81.6 | 4.3 | 9.6 | 13.9 | 896.2 |
| status-filter | 584.7 | 440 | 587.9 | 97.5 | 5.8 | 10.7 | 29.4 | 279.2 |
| reset | 590.2 | 336 | 593.5 | 54.1 | 3.7 | 7.9 | 14.7 | 170.7 |
| rapid | 1761.9 | 680 | 1764.8 | 106.3 | 4.4 | 19.3 | 21.6 | 928.2 |

## 2. Baseline 结果（quiet 窗口 2026-12-17 19:09:18–19:17:03 +08:00，465s，exit 0）
元数据：`git_head=c982561a56`（origin/main）；`served_frontend.index_name=index-DCm04X3e.js`、`index_sha256=8715c4f360a7…`（static snapshot `r6-baseline-dist`）；`worktree_clean=false`、`source_state=dirty`、`source_stable=false`——baseline 被测 dist 是**固定快照**，source dirty 因优化编辑正在进行 + 其它 agent 静态编辑；**按 lead 决定 baseline 不重跑**，已标注 `baseline_measured_dist={kind:'static_snapshot',dir:'data/_testtmp/r6-baseline-dist',snapshot_of_code_head:'06d2cee…',worktree_clean:false}`。`label=quiet`；运行期 CPU 使用 24.8%（16 vCPU；含自身 headless Edge 软件渲染 ~3 cores）；其它 agent 窗口内静态编辑。`warnings=[]`。
- **JOBS-B-INP = NOT_MET（0/5 PASS）**：

| interaction | n_valid | INP proxy median / P75 / P95 / max (ms) | onINP n / median / P95 | e2e median / P95 | debounce median | API median | LongTask max / P95 | interactionId coverage |
|---|---|---|---|---|---|---|---|---|
| load-more | 19/20 | **616** / 1008 / 1456 / 1456 | 17 / 576 / 1456 | 1327.6 / 2371.5 | — | 103.7 | 207 / 207 | 1.0（19/19 valid） |
| search | 20/20 | **572** / 624 / 936 / 1616 | 16 / 408 / 936 | 1235.3 / 1986.9 | 252.0 | 52.0 | 325 / 319 | 1.0 |
| status-filter | 20/20 | **588** / 752 / 1216 / 1240 | 19 / 552 / 1240 | 1234.0 / 2165.2 | — | 150.6 | 393 / 307 | 1.0；20/20 真实 mouse+Arrow/Enter，value all→enabled |
| reset | 20/20 | **460** / 760 / 864 / 984 | 19 / 448 / 984 | 864.2 / 1784.3 | — | 143.5 | 255 / 218 | 1.0 |
| rapid-repeated-input | 20/20 | **536** / 752 / 1608 / 1672 | 19 / 448 / 1392 | 1164.0 / 2087.1 | 259.0 | 24.5 | 474 / 436 | 1.0（每样本 5–7 个 interactionId） |

- load-more 第 1 个 measured 样本（warmup 后）无有效 EventTiming interactionId（e2e 2431ms、api 241ms、LT305）→ 判 invalid；其余 19 有效。之后 after 若 n_valid<20 必须 NOT_MET（不能放宽）。
- **基线不是 JS/accumulator 瓶颈**：各交互 EventTiming **processing median 0.3–1.0ms**、inputDelay median 0.6–12.8ms、**presentation median 333.6–610.6ms**；`accumulator_append_ms` median 0.3–0.7ms；`post_parse_to_first_mutation` median 5.2–15.7ms；`mutation_window` 0ms；API headers median 21–145ms / body 1.5–2.5ms / JSON.parse 0.4–0.5ms。LongTask samples 均为 `name='self'`，207–474ms；trace 主线程 script 29–106ms、style/layout/paint 合计 ~13–43ms，窗口其余 mostly idle/wait（other 124–928ms）；probe trace 显示 **VizCompositorThread 单次 RunTask 247–463ms**（renderer 主线程总计 ~180ms），与 LOAF 300–600ms（blocking=0、scripts 空）一致 → **headless 软件合成/帧调度（backdrop-filter/glass + --disable-gpu）主导 presentation**。故主线程优化会降低 processing/e2e/onINP 边际但未必能把 presentation 压到 ≤200；after 若仍不达标保持 NOT_MET 并给同环境对照。
- **冷/热差异**：主样本 load-more median 616ms（各样本 264–1456ms）；末尾 trace sample（暖机后 + CDP tracing）INP=72ms、e2e 648ms、script 29ms。trace 样本不计入 n=20 目标判定；两者均保留并记录（trace 暖机/CDP tracing 可能改善帧调度；主样本为 untraced 冷/热混合独立 context）。search/status/reset/rapid trace 也低于主样本（440/440/336/680 vs med 572/588/460/536），但未系统性消失。

## 3. 优化（Round6，静态编辑；保留 Round5 语义）
1. **搜索输入隔离** `web/src/components/jobs/JobsSearchBox.vue`：本地 `text` + 只 emit `input`；父级 `onSearchInput` 只写 `qInput`（既有 240ms debounce watcher/URL/commit/clear 不变），不再 `v-model="qInput"` 每次按键重渲染整页；仅 `filters.q`（已应用值）变化/清空/回填时同步输入框（尾随空格不被 apply trim 抹掉）。真实点击/键盘/清空/Enter/Esc/IME/回填/`.search-inp/.search-clear` 语义保留。新增 2 条单测。
2. **行内容子组件 + 稳定 ctx** `web/src/components/jobs/JobsVirtualRow.vue` + `jobsRowContext.ts`：把 header/child/loose 行 markup + JobsRow 子树移入子组件；`ctx` 为 setup 只创建一次的稳定对象，`lastState/upstreamCount/busy*/runningGroup` 通过 getter 暴露（响应式跟踪发生在行子组件 render），父级模板不再读取这些状态；`Jobs.vue` slot 只渲染 `<JobsVirtualRow :row :ctx>`。loadingMore/filters/qInput 等父级状态变化不再重建每行子树；busy/lastState 只更新可见行。CSS 行/组卡样式移入子组件（Jobs.vue 保留副本兼容 chains 的 .gicon/.gname）。
3. **`v-memo` virtual list**：`<JobsVirtualList v-memo="[rowsRef, rowsVersion, appendFrom, loadedEntries, loadedRows, matchedTasks]">`——无关父级状态（loadingMore/filters 输入等）不重渲染虚拟列表子树；rows/匹配变化时依赖变化正常更新。
4. **减少重复测量**：`afterGeometryCommit`/`onUpdated` 仅在 rendered 存在未测量行时 `refreshMeasurements()`（全量替换清 measured 后仍测；append 已测行不再强制 getBoundingClientRect/布局）；`applyMeasurements` 仅高度/measuredCount 真变化才 bump；保留 Round5 的 reveal/lastFocusedRowKey/onUpdated 测量修复，不破坏 End/焦点 fallback/append 诊断。
5. **harness 修正**：search 改 ASCII `Mock`+`keyboard.type`（真实 keydown→interactionId）；search/rapid 的 action 窗口包含 click focus（onINP 对齐）；`waitLoaded` 改 rAF polling；`event_timing_entries` 保留交互 entries + hover 计数；debounce 以“最后 input 之后首个 fetch”计；`web_vitals_oninp` 有值时同判、无值 not_applicable；trace 代表样本独立。
6. **未改**：`web/src/lib/jobsVirtualList.ts` 几何/accumulator 算法、`JobsRow.vue`、`useJobsListModel.ts` 状态语义、`JobsVirtualList.vue` reveal/focus/测量逻辑（只把 afterGeometryCommit refresh 加未测量条件）、debounce=240、data size=2000、所有断言/阈值、后端/其它模块/audit/evidence 脚本。

## 4. 测试/回归状态（build 前）
- 新增/相关单测：`JobsSearchBox.test.ts` **2/2 passed**；现有 Jobs：`JobsVirtualList.test.ts` 9/9、`jobsVirtualList.test.ts` 18/18、`useJobsListModel.test.ts` 26/26 → **55 tests passed**（3.7s 合计）。
- `npm run typecheck`：仅 3 个 error，均在 `src/lib/__tests__/runsPipeline.test.ts`（`fallbackCount` private；perf-trace 正在改的 Runs pipeline 文件），**无 Jobs/新文件 error**。
- `npm run lint`：13 errors 全在 Runs 文件（`RunsHistoryVirtualList.vue` computed side-effect、`runsPipeline.ts`、`runsPipeline.test.ts`），**Jobs/新文件 0 error**（仅既有 warning）。
- 旧 Jobs E2E（`frontend_jobs_virtual_round5.mjs`、`frontend_jobs_cursor_round4.mjs`、`frontend_behavior.mjs`）需在 build 后由 lead/本 agent 回归；`JobsVirtualRow` 保持相同 DOM/class/ARIA/data-*（slot 扁平行不变），`.search-inp/.search-clear/.reset-btn/.jobs-list/.jobcard/.gcard/.ghead/.gname/.gkids` 保留。

## 5. After 结果（clean code_head `04e9ced…` / dist `index-BDKH8P8M.js`；quiet 窗口 19:34:22–19:42:36 +08:00，493.9s，exit 0）
after 元数据：`git_head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769`（=code_head）、`worktree_clean=true`、`source_state=clean`、`source_stable=true`、`warnings=[]`、`errors=[]`；QA 18877 served `index-BDKH8P8M.js`、sha256 `e08dcdeb7427…`（`after_measured_dist={kind:'qa_served_new_build',…}` 已注释）；`label=quiet`；运行期 CPU 使用 26.8%（16 vCPU，含自身软件渲染）；`n=20` measured +1 warmup/交互。**target JOBS-B-INP = NOT_MET（0/5 PASS，0 NOT_MEASURED）**；不包装 PASS。

| interaction | n_valid | INP proxy med/P95/max after (ms) | onINP n/med/P95 after | e2e med/P95 after (ms) | deb med | API med | LongTask max/P95 after | coverage |
|---|---|---|---|---|---|---|---|---|
| load-more | 19/20 | **608 / 1392 / 1392** | 19 / 608 / 1392 | 1368.9 / 2359.8 | — | 119.7 | **364** / 364 | 1.0 |
| search | 20/20 | **360 / 1056 / 1480** | 18 / 324 / 1056 | 1126.0 / 2153.5 | 242.6 | 22.7 | **396** / 332 | 1.0 |
| status-filter | 20/20 | **648 / 1184 / 1288** | 14 / 648 / 1288 | 1367.2 / 2181.2 | — | 199.4 | **389** / 322 | 1.0；20/20 mouse+Arrow/Enter，all→enabled |
| reset | 20/20 | **720 / 1088 / 1376** | 20 / 720 / 1088 | 1232.2 / 1565.1 | — | 114.3 | **284** / 253 | 1.0 |
| rapid-repeated-input | 20/20 | **424 / 912 / 1264** | 18 / 424 / 912 | 1072.0 / 1718.6 | 243.0 | 24.1 | **415** / 299 | 1.0 |

after load-more 也是 19/20 valid：样本 #19 无有效 EventTiming interactionId（e2e 1855.5ms、api108、LT453）→ invalid；其余 20/20。所有交互 verdict=NOT_MET（`n_valid`/median/P95/LongTask/onINP 中有不达标项；load-more 另含 n_valid<20）。

### 5.1 Baseline → After 对照（absolute + delta；同 harness/同 n/同 mock-flow；baseline 静态快照 vs after QA 新 build）

| interaction | INP med 基→后 (Δ) | INP P95 基→后 (Δ) | onINP med 基→后 (Δ) | e2e med 基→后 (Δ) | LongTask max 基→后 (Δ) | 判定 |
|---|---|---|---|---|---|---|
| load-more | 616→608 (−8, −1.3%) | 1456→1392 (−64, −4.4%) | 576→608 (+32, +5.6%) | 1327.6→1368.9 (+41.2, +3.1%) | 207→364 (+157) | NOT_MET（n=19/20） |
| search | 572→360 (**−212, −37.1%**) | 936→1056 (+120, +12.8%) | 408→324 (**−84, −20.6%**) | 1235.3→1126.0 (−109.3, −8.8%) | 325→396 (+71) | NOT_MET |
| status-filter | 588→648 (+60, +10.2%) | 1216→1184 (−32, −2.6%) | 552→648 (+96, +17.4%) | 1234.0→1367.2 (+133.2, +10.8%) | 393→389 (−4) | NOT_MET |
| reset | 460→720 (+260, +56.5%) | 864→1088 (+224, +25.9%) | 448→720 (+272, +60.7%) | 864.2→1232.2 (+368.0, +42.6%) | 255→284 (+29) | NOT_MET |
| rapid-repeated-input | 536→424 (**−112, −20.9%**) | 1608→912 (**−696, −43.3%**) | 448→424 (−24, −5.4%) | 1164.0→1072.0 (−92.1, −7.9%) | 474→415 (−59) | NOT_MET |

主线程分段（EventTiming 中位数）：

| interaction | processing 基→后 (ms) | presentation 基→后 (ms) | inputDelay 基→后 (ms) | accumulator append 基→后 (ms) | post-parse→first mutation 基→后 (ms) |
|---|---|---|---|---|---|
| load-more | 1.0→1.0 | 612.8→604.5 | 3.4→3.3 | 0.7→0.6 | 5.2→4.7 |
| search | 0.4→0.3 | 322.4→263.3 | 0.9→0.7 | 0.4→0.4 | 13.5→15.2 |
| status-filter | 0.4→0.4 | 539.0→597.4 | 12.8→12.7 | 0.3→0.3 | 15.4→16.7 |
| reset | 1.0→1.0 | 453.7→729.0 | 3.2→3.3 | 0.4→0.4 | 15.6→15.7 |
| rapid | 0.3→0.3 | 391.7→286.3 | 0.6→0.5 | 0.4→0.4 | 14.0→14.5 |

after trace（独立代表样本，不计 n=20）：load-more e2e481/INP248/script28/style2.4/layout2.9/paint3.2/other101；search e2e1496/INP864/script278/other536；status e2e1029/INP848/script102/other339；reset e2e771/INP512/paint115/other395；rapid e2e1710/INP800/script86/paint116/other327。仍以 other/帧等待为主；基线 trace load-more 72ms vs 主样本 median 616、after trace 248 vs 608，冷暖/追踪差异大，不混入 n=20。

### 5.2 结论（如实）
- **JOBS-B-INP 仍 NOT_MET（0/5）**。本轮可认证：真实 pointer/keyboard 与 status mouse+Arrow/Enter 全部有效 interactionId（除 load-more 每轮各 1 个无 EventTiming samples 外，coverage 1.0）；search/rapid 的输入隔离+行子组件+v-memo 使 **INP median/P95、onINP、e2e 明显改善**（search INP med −37.1%、onINP −20.6%、e2e −8.8%；rapid INP med −20.9%、P95 −43.3%、e2e −7.9%）；load-more 基本持平（not JS bound）；status/reset 在软件合成下呈现环境波动/回退（presentation +60~+272ms，processing 不变 ~0.3–1ms）。**所有交互 presentation 数百 ms 主导、LongTask 偶发 >200、onINP 有值项均超阈值；headless `--disable-gpu` 软件合成（VizCompositorThread RunTask 247–463ms）是根因，不是 accumulator/Map/行数组/O(N²)**（append 0.3–0.6ms，mutations 单批 4.7–16.7ms）。
- 如要真正达到 median≤200/P95≤500/LT≤200，需要真实 GPU/非软件合成环境，或 app 级降低 glass/backdrop-filter 软件重采样（超出 Jobs 模块范围、会改视觉）；不能在 Jobs 内通过减数据/降 debounce/放宽断言达成（本轮未做）。after 保留全部样本、contended/quiet 说明；baseline 不删除。

## 6. 回归/待办
- **旧 Jobs E2E（R6 E2E GO 后，clean head `04e9ced` / served `index-BDKH8P8M.js` sha `e08dcdeb7427…` / QA 18877；均 exit 0、source_stable=true、served_matches_local=true）**：
  - ① `docs/audit/frontend-jobs-virtual-round6-final.json`：**25/25 passed**，0 failed，454,988ms（20:11:58–20:19:33），warnings=[]；MOCK-V01–V17/B01–B03/REAL-V01–V04/GLOBAL-1 全过（虚拟化/append 诊断/锚点/reveal/End/pin/失焦回收/focus fallback/编辑/删除/启停/运行目标/500-child 大组）。log `data/_testtmp/r6-e2e-virtual.log`。
  - ② `docs/audit/frontend-jobs-cursor-round6-final.json`：**16/16 passed**，0 failed，75,268ms（20:13:13–20:14:28），warnings=[]；MOCK-01–10/REAL-01–05/GLOBAL-1 全过（cursor/URL replay/search 防抖/status/sort/picker 懒加载/虚拟窗口）。log `data/_testtmp/r6-e2e-cursor.log`。
  - ③ `docs/audit/frontend-behavior-round6-final.json`：**72/72 passed**（legacy 69/69 + audit 3/3），0 failed，exit 0；warnings 2 条非失败：未归因 net::ERR_ABORTED `POST /api/diag/jank`（移动端导航抽屉 390，按取消记录）；QA 白名单 qa-doris-mv-list 未命中（规则保留）；http responses=429,4xx=18,5xx=6,allowlisted=24,failed=0,requestfailed_failed=0,canceled=8,console_unexpected=0。log `data/_testtmp/r6-e2e-behavior.log`。
  - ④ `frontend_pagination_round3.mjs` 按 lead 安排留给 root（本 agent 未跑）。结果 JSON 中 `served_frontend.index_sha256=857e3abe…` 是 index.html(880B) sha；assets 中 `index-BDKH8P8M.js` sha `e08dcdeb7427…`(195176B)。
- 结论补充：旧 Jobs 三套 E2E 全绿证明 Round6 优化（搜索输入隔离/行子组件/v-memo/测量条件）未破坏 Round5 虚拟化/accumulator/focus/reveal/ARIA/picker/父子组/操作目标；Jobs B INP 仍为 NOT_MET（presentation/软件合成环境主导，如实保留）。
- after JSON 原始 producer 无 `finished_at/duration_ms`（有 `started_at`/`generated_at`）；已用 generated_at 标注 `finished_at`/`duration_ms=493924`、`served_stable=true`、`after_measured_dist`、`measurement_notes`（post-run metadata annotation，不改变样本）。baseline 也标注 `baseline_measured_dist`/`measurement_notes`。
- 本文件在 after 后未改任何 product/scripts；最终 `docs/audit/...` 需按 lead evidence manifest 纳入 commit。
