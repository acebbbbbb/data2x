# Round5 R5-RUNS 汇总 — sticky O(log G) / measured+append / 搜索 INP（最终 head 06d2cee）

生成：2026-12-17（最终 INP after 安静窗口重跑 17:04:31；virtual 诊断 16:58）。
输入：
- `docs/audit/frontend-runs-inp-round5-baseline.json`（旧 dist 18884 静态 stub）
- **`docs/audit/frontend-runs-inp-round5-after.json`**（最终 head 06d2cee；18885 静态 stub；**安静窗口重跑，最终 evidence**）
- `docs/audit/frontend-runs-inp-round5-after-contended.json`（同 head/同 dist/同 harness 的前一次外部负载争用 attempt；**独立保留，不删除、不择优隐去**）
- `docs/audit/frontend-runs-virtual-round5-after.json`（最终 head 06d2cee；QA 18877；27/27 PASS）
- traces：`docs/audit/frontend-perf-round5-traces/runs-inp-{baseline,after,after-contended}/`（各 20 gz）
- 机器可读：`docs/audit/frontend-runs-round5-comparison.json`；详细 notes：`docs/audit/round5/frontend-runs-round5-notes.md`

## 0. 结论（如实）

| 项 | 状态 |
|---|---|
| RUNS-STICKY-01：sticky O(log G)、entriesScanned=0、DOM 有界 | **通过**（单测 + 浏览器 100/1k/5k/10k 诊断） |
| RUNS-CACHE-02：measured 生命周期/prune；append 快路径 | **通过**（单测 + pointer click 9 批 + reset 3 轮） |
| RUNS-INP-03：输入隔离/单次 applyKeyword/去强制 layout/轻量 pending/IME | **最终 quiet after: medium 64ms / P95 176ms / max 240ms / LongTask max 0 / checks 全 0 → targets verdict = met** |

**最终 evidence（quiet retry）与 contended attempt 都保留**：quiet = median 64 / P95 176 / max 240（met）；contended = median 244 / P95 1288 / max 1488、LTmax 447（not_met；load 79 观测）。最终按 lead 裁决采用安静窗口重跑为 final evidence；contended 作为环境敏感性/诚实性证据单列，不删除。

## 1. 最终代码/构建/环境

- **最终 code_head**：`06d2cee78a2141832fa5028ef75a3fa773f8b1a6`（main；clean；含 Jobs 实测几何/reveal/focus fallback 修复 + audit authPhase；product/dist 相对 8f7add8 仅 Jobs 修复）。
- **dist**：`index-DCm04X3e.js`（16:45:36，195052B；asset sha256 `8715c4f360a7de68a9ffd316d6dbb040916f0bcb211a1b26961e2f7c481a26d8`；index.html sha `f140feea5dd04dcd020f85758685dc3e76d5840cd7582938bfcf6df3c117bc97`）。
- baseline：18884 静态 stub（`data/_testtmp/r5-baseline-serve.cjs`，旧 dist `r5-baseline-dist`，`index-CL5yjbTK.js`，index.html sha `00650f77…`）；`git_head=fe1e294`、source dirty/false（旧 dist 对照 extra；工作树含 R5 源码但 served 明确旧快照，不冒充 clean source）。
- after：18885 **同款静态 stub 副本**（仅端口/dist 差异），服务 `web/dist`；**head 06d2cee、source_state=clean、worktree_clean=true、source_stable=true**。两侧 `/api/runs/all?pagination=cursor`、`/api/runs` 走同一 mock（1000 条单页夹具；ACDOCA 100/页；25ms）；其它 API stub。QA 18877 只用于 build 验证 + virtual 诊断/功能，不用于 INP after 数值。
- 无效/stale：15:22 QA 18877 run（环境不等价+旧误标判据+source_stable false）；8f7add8 / 7f55307 上的 after（旧 head）均不作最终。`after-contended` 是最终 head 上的一次真实 but 受外部负载干扰的 attempt，保留。
- 方法（baseline/after 完全同法）：加载完成后 settle **3000ms** + 聚焦后 settle **1000ms** 键入；`page.keyboard.type('ACDOCA',{delay:35})`；warmup 2 + measured 20 独立 context；Event Timing + web-vitals 6.2.3 onINP(reportAllChanges:true)；trace 每个 measured（20/20 gz）+ V8 CPU profile 前 3 个 measured；debounce 240ms 与 e2e 分开，**不计入 INP**。
- **最终 after 负载记录**：before 17:01:04 load=10；during 17:01:58 load=54、17:03:29 load=32（含我方 harness+msedge+trace 自身）；after 17:04:31 load=6；期间 node 仅本 harness（+两个静态 stub），无其它 frontend/pagination/cargo 进程。**contended attempt**：prior run（16:51–16:57）开始前 load=6，运行中 16:55 观测 load=79（仅我方 harness+msedge；16:55:10 再测 21），产生大量离群；完整保留。

## 2. 搜索 INP 结果（n=20，真实键盘，1440×900，headless Edge/Chromium + SwiftShader）

### 2.1 最终（quiet retry，最终 evidence）vs baseline

| 指标 | baseline median / P95 / max | after（quiet） median / P95 / max | contended attempt median / P95 / max |
|---|---:|---:|---:|
| search INP 代理（Event Timing）ms | 92 / 608 / 896 | **64 / 176 / 240** | 244 / 1288 / 1488 |
| web-vitals 6.2.3 onINP ms | 120 / 608 / 896 | 76 / 248 / 544 | 364 / 1288 / 1488 |
| e2e 墙钟（Node；含 typing+debounce+API+渲染）ms | 560.5 / 1918 / 2185 | **518.5 / 1145 / 1231** | 1621.5 / 2490 / 3349 |
| typing 后→应用（含 debounce240+API25+渲染）ms | 310 / 590 / 874 | 279.3 / 425.4 / 563.2 | 431.1 / 1211 / 1348.6 |
| search LongTask max ms | 0（median）/ 189 / 256 | **0 / 0 / 0** | 0（median）/ 350 / 447 |

after quiet checks（20/20）：`stale_overwrite_violations=0`、`old_result_mislabeled_as_new_violations=0`、`wrong_result_rows_total=0`、`applied_failures=0`、`errors_total=0`、`all_last_calls_final_keyword=true`。contended checks 同样 0/0/0（仅性能受环境干扰）。

| 目标 | baseline | after（quiet） | 结果 |
|---|---:|---:|---|
| INP 实验室 **median ≤ 200ms** | 92 | 64 ms | **met** |
| INP 实验室 **P95 ≤ 500ms** | 608 | 176 ms | **met** |
| 单次搜索相关 LongTask ≤ 200ms | 256 | 0 ms | **met** |
| stale / 旧结果误标 / 结果一致 | 0/0/0 | 0/0/0 | **met** |

- **quiet after 样本值**（排序）：`64×14, 72, 168, 168, 168, 176, 240`；14/20 稳态 64ms；尾部 72–240ms；LongTask 全部 0（20/20）。
- baseline 样本：`88×10, 96×3, 144, 280, 392, 568, 600, 608, 896`；稳态 88–96ms，7 个尾部。
- **contended attempt 样本值**：`64×5, 144,168,192,208,208,280,280,456,520,632,736,832,888,1288,1488`；仅 5 个稳态 64ms；15 个离群 144–1488；LTmax 447。与 quiet 同 head/dist/harness；差异归因外部负载（load 79 vs 10/6；quiet 期间无其它 frontend/cargo 进程）。**两个 attempt 的所有原始样本/traces 均保留**。
- 误标判据：每 40ms timeline 采样「筛选后」+ 当前 input.value + pending + 可见行；仅筛选后、**无 pending 轻量提示**、可见行非空、当前输入非空且行不匹配**当前输入**才计；慢键入时部分关键字中间查询（pending 可见/行对应当前已应用词）不计（非旧结果冒充）。最终所有可见行含 ACDOCA、最后 mock 请求 keyword=ACDOCA。
- trace/CPU（最终 head）：
  - typing phase script self median **7.2→3.6ms**、style median 13.4→11.1ms；api-wait LongTask max 0。
  - baseline top：`T`(index chunk) 183.9ms、`u`(=setViewportHeight 强制 layout) 116.5ms、`ce`(resetScroll) 22ms；after top：`Ne`(Runs chunk) 18.8ms、`evaluate` 10ms（harness）、`query` 7.9ms（Playwright）；`u/T/ce` 不再居前。
  - 结论：输入隔离 + 移除强制 layout 对脚本/稳态/LongTask 生效；quiet window 下 P95 176ms 达标；外部争用会放大呈现尾部（contended 证明敏感性）。

### 2.2 根因与修复摘要
- baseline trace（非正式探索）：worst key presentation≈674ms、typing VizCompositor 243/232/200ms；api-wait `u` 209ms forced layout；settle 350→3000ms 使 INP 976→232ms（SwiftShader/glass 首屏 backlog；dummy 输入/禁 glass CSS 探索）。
- 修复：① `RunsSearchInput.vue` 非响应式本地草稿 + localPending 翻转 + 240ms debounce + IME composition；busy prop + 静态小环/无动画 + sr-only `.hsearch-pending`；外部 modelValue 同步/flush/clear；② `useRunsHistory.applyKeyword` 立即应用 + suppress keyword watcher + 单次 `loadHist({keepList})`；③ `Runs.vue` 替换输入、capture flush、clearSearchDraft（修复仅状态筛选时草稿不清）；④ 移除 entries 更新后的 `setViewportHeight` clientHeight 强制读取，改 scroller RO contentRect；仅非回顶 full/缩短才钳制 scrollTop。

## 3. Sticky O(log G)（最终 virtual，QA 18877，head 06d2cee）

| 行数 | groups | maxComparisons | bound ceil(log2(G+1))+2 | entriesScanned | lookups | totalComparisons | DOM rows@load | max DOM nodes | sticky seen |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 1 | 1 | 3 | 0 | 46 | 44 | 16 | 963 | 24/24 |
| 1000 | 10 | 4 | 6 | 0 | 77 | 272 | 16 | 963 | 24/24 |
| 5000 | 50 | 6 | 8 | 0 | 75 | 420 | 16 | 944 | 20/24 |
| 10000 | 100 | 7 | 9 | 0 | 76 | 499 | 16 | 944 | 20/24 |

`groupEntryIndicesLength`=G；entriesScanned=0；`.v-sticky` 与 stickyVisible 一致；DOM rows ≤25/nodes ≤963；纯单测 10,000 个单行组 ≤15 次比较。

## 4. measured cache / append（最终 virtual，head 06d2cee；pointer click）

- pointer 加载更多 100→1000（9 批）：**661/528/1026/319/632/357/384/416/473 ms**；每批 `lastUpdate.mode=append`、`applyEntriesDiag.mode=append`、`appended=101`（100 行+1 group）、`rebuiltEntries=0`；加载更多期间 full=0/suffix=0。
- 加载更多结束：loaded=1000、rowKeys=1000 unique、entries=1010、DOM rows=16、DOM nodes=725、实测滚动后 measuredKeyCount=37（保留）。
- reset 查询 ACDOCA→VBAK→ACDOCA：loaded 100、entries 104、**measuredKeyCount=17 有界**、prunes 1/2/3。
- 清空回 100 条并滚动后：DOM 17/755、measured=74；`updateStats={updates:14,appends:10,suffixRebuilds:4,fullRebuilds:0,truncates:0,sameUpdates:0,prefixComparisons:4555,appendedEntries:1010,rebuiltEntries:407,offsetsComputed:3074,heightBatches:9,heightEntries:145,heightApplied:131,heightChangedBatches:9,prunes:4,prunedKeys:57}`（suffix=4 来自查询/清空重置）。
- IME 合成：composition 中 600ms 0 请求 + pending=true；compositionend 后仅 1 次 ACDOCA、无额外；卸载后 diag undefined。virtual checks **27/27 PASS**。

## 5. 测试/构建
- Runs 6 文件单测 **85/85**（virtualList 21、runsStickyIndex 9、runsHistoryView 5、useRunsHistory 25、RunsHistoryVirtualList 16、RunsSearchInput 9）；我的文件 eslint 0 error、vue-tsc 0 error；lead 先前全仓 check/Vitest 520/520（最终 head 06d2cee 的 check/build 由 lead/pagination 验证；dist 最新）。
- 最终 head `06d2cee`；dist `index-DCm04X3e.js`；最终 E2E（visual_metrics/selftest/audit_selftest/review/capture）待 E2E go2 在 06d2cee clean 上重跑（8f7add8 上的 1–4 已作废/stale）。

## 6. 限制 / 未完成
1. 最终 quiet after 达标（median 64/P95 176/max 240/LT 0/checks 0）；但 **contended attempt 同 head 下 P95 1288/LT 447** 说明环境负载会显著放大呈现尾部；两 attempt 均保留；本结论仅限安静窗口 + 当前 head/dist。
2. baseline 是旧 dist 脏工作树对照（served 旧 chunk）；after clean head + 新 chunk；同款静态 stub/mock/settle/真实键盘。
3. headless + SwiftShader（`gpu_verified=false`），不是真实 GPU/RUM/生产；绝对值不可外推。
4. 1000 已加载态为**非契约单页 mock 夹具**；真实分页/加载更多用 100/批 pointer click 验证；不作分页契约结论。
5. IME 为单测 + 合成 composition 事件；未做真实系统 IME 人工验证；未跨浏览器/移动端/生产 RUM。
6. 最终 E2E 1–4+capture 尚未在 06d2cee 上重跑（等 E2E go2；旧 8f7add8 产物 stale）。
