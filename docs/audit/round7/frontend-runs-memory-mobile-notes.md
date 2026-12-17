# Round7 R7-03 + R7-07 owner notes — Runs 内存结构收敛 / 移动端与滚动专项

作者：perf-trace（task-22）；日期：2026-12-17（R7，进行中→待 lead build/独立测量后补实测 heap/mobile）。
基线 `origin/main=e0afd83`（R6 code `04e9ced`）；**R7 代码已由 lead build/commit：`197e9bf`（HEAD 含 CI `b1dca83`），dist `index-C9WTqjmB.js`（23:45:32）；QA 18877 已服务新 dist**；`r7-baseline-dist` = `index-BDKH8P8M.js`（R6/R7 baseline，18886）。
范围：我 owner `web/src/lib/runsPipeline.ts`、`web/src/components/runs/RunsHistoryVirtualList.vue`、`web/src/views/Runs.vue`、`web/src/views/useRunsHistory.ts`、Runs tests/notes。`web/src/lib/virtualList.ts` 由 runs-fenwick 独占（Fenwick/offsetDiag/memoryDiag/measured-only-deviation；我只读透传，不改）。不新增 R7 scroll harness（perf-jank 独立测量）；不 build/重启 QA/不 commit。

## 1. R6→R7 问题与根因
- R6 R7-baseline 实测（perf-jank R6 after vs R5 baseline）：Runs 5k desktop heap 16.93→24.26MB（+43.3%）、10k 22.3→30.60（+37.2%）；mobile 1000 LT/script/gap/load、mobile 10000 LT/script 回退。R6 结构新增：
  1) 每 row 两个箭头 getter 闭包（`totalOf`/`ariaOf`）+ `{...base}` 20 字段 spread；
  2) session 新增 `keyToOrdinal` Map（与 `rowEntryIndex` 同义）+ `groups[].items` 全量 item 引用数组（N refs + 每组数组）；
  3) 组件仍保留 local `rowKeys[]` + `rowEntryIndex Map` + `rowOrdinalByEntry[]` + `entryIndexByOrdinal[]`（与 session 同义索引；N 级数组/Map 两份）；
  4) measured map 存了等于 estimate 的测量（runs-fenwick 确认旧语义）；measured 仅 reset prune（同查询可增长但 ≤rowCount）。
- R7 结构级收敛目标：**唯一权威源 + 只读派生**，不靠盲调 CSS/overscan/debounce。

## 2. 所有权图（R7 目标态，session→component→VirtualListModel）
| 结构 | 字段/大小 | 创建/更新 | 释放/清理 | 唯一权威 |
|---|---|---|---|---|
| `useRunsHistory` session | `items` N refs（=hist.value 同一数组）、`groups` G 元数据 `{key,label,day,count}`（**无 items 数组**）、`entries` N+G+expanded（group/row/expanded 稳定对象）、`rowKeys` N strings（唯一 key 列表）、`rowEntryIndex` Map N（唯一 key→entryIndex；**无 keyToOrdinal 第二 Map**）、`nodeByDay` Map G（与 group 元数据同对象）、`expandedKey`/`expandedEntryIndex` | reset 一次 O(N) 建；append O(page) push / 原位 count++；expand splice；fallback full rebuild | reset/clear 换新数组+新 Map（旧引用丢弃）；release 清空；unmount release；旧 query 由 GC 回收（WeakRef 测试） | session 唯一 |
| row view | **`SessionRowView`** 每行 4 own 槽（`base,index,ordinal,owner`）+ 原型共享 getter 全部 base 字段/`total`/`ariaLabel`；`base` 来自 WeakMap 缓存 | reset/append 创建；旧 row 引用稳定；append 不重建 | reset 后旧 row/entries 不再被 session 引用；base WeakMap 按 item 自动释放 | row 仅引用 base + session |
| `Runs.vue` | 无同义索引数组/set；只持 refs；传 `:session=histSession` + entries/revision/appendInfo/sessionDiagnostics/rowTotal | revision 触发 | 组件卸载 | 不持有 |
| `RunsHistoryVirtualList` | **生产（传 session）**：`rowKeys`/`rowEntryIndex` **别名 session**（0 本地副本）；**无 `rowOrdinalByEntry`、无 `entryIndexByOrdinal`、无 `localRowEntryIndex`**；仅 `stickyIndex`(G) + `itemEls/observed`(~渲染 16) + `pendingHeights`(RO 批) + 小 profiler/诊断计数器 | explicit append/full reset/expand 只更新 sticky/model；从 session 读 ordinal/entryIndex | onBeforeUnmount：只清 local/model/sticky/RO，**不清 session**；release | 组件仅渲染/测量状态 |
| `VirtualListModel`（runs-fenwick） | keys/types/estimates/heights N×number/string、Fenwick tree cells、keyIndex Map、measured Map（**仅偏差**）；**无 offsetsArray**；`offsetDiag/memoryDiag` | appendEntries/replaceEntries/applyHeights Fenwick O(logN) | resetMeasurementsForQuery/reset/truncate/release | runs-fenwick 唯一 |
| 旧兼容 | `groupHistory/buildRunsHistoryEntries` 旧 helper 保持不变（R5 legacy/旧 tests 用，不参与 session）；无 session prop 时组件本地 fallback 索引（旧测试/旧 harness 用，生产不使用） | — | — | — |

**数据流**：`api page → useRunsHistory(session.reset/appendPage) → session.entries/rowKeys/rowEntryIndex/rowTotal → Runs.vue props → RunsHistoryVirtualList(getSnapshot/session alias; sticky/model) → template row fields via SessionRowView 原型 getter`。`histGroups` 仅 `session.groups` 轻量元数据（Runs.vue 只读 `.length`；旧 `.items` 不再存在；全仓搜索无生产使用；legacy `histGroups` helper 不动）。

## 3. R7 改动清单（对应问题 ID）
- **R7-03 数据所有权/内存**（`runsPipeline.ts`）：
  - 新增 `SessionRowView`（4 own 槽 + 原型 getter；aria 按需拼；无 per-row 闭包/spread）；`makeRow` 返回它；旧 row 字段/`total`/`ariaLabel` 读取语义保持（R6 tests 断言不变）。
  - 删除 `keyToOrdinal` Map；`rowEntryIndex` 为唯一 key→entryIndex；新增 `ordinalOf`（从 `entries[idx].row.index` 派生）/`entryIndexOfRow`/`entryIndexOfOrdinal`/`rowKeyAt`/`rowViewCount`/`mapSizes`。`hasKey`/dedupe/append/setExpanded 用 rowEntryIndex。
  - `groups` 改轻量 `RunsHistoryGroupEntry[]`（与 group entry 同对象；count 原位更新）；删除 `group.items`。
  - `RunsSessionDiagnostics` 新增 `structure:'session-v2'`, `rowViewCount`, `rowViewsAllocated`, `rowViewShape:'prototype-getters'`, `groupMetadataCount`, `groupsHaveItems:false`, `rowKeysLength`, `mapSizes:{rowEntryIndex,nodeByDay,keyToOrdinal:0,localRowEntryIndex:0}`。
- **R7-03 组件/视图**（`RunsHistoryVirtualList.vue`/`Runs.vue`/`useRunsHistory.ts`）：
  - 组件新增 `session?: RunsHistorySession` prop；生产传 `:session="histSession"`（`useRunsHistory` 暴露 `histSession: RunsHistorySession` 原始非响应式 session；接口 `histGroups` 改为 `ComputedRef<RunsHistoryGroupEntry[]>`）。
  - 生产路径 `rowKeys`/`rowEntryIndex` 别名 session（0 副本）；`rowOrdinalAtEntry(i)` 直接读 `entries[i].row.index`（删 `rowOrdinalByEntry` N 数组）；`focusRowOrdinal`/`scrollToIndex` 走 `session.entryIndexOfOrdinal`；`focusRowByKey` 走 session map + row.index；`visibleInfo`/`onKeydown` 用 `rowOrdinalAtEntry`；`onBeforeUnmount` 不清 session。
  - 无 session 的旧路径保留 local fallback 索引（R5/R6 组件 tests、旧 harness 兼容）。
  - snapshot 新增 `rowViews`, `rowViewsAllocated`, `rowKeysLength`, `mapSizes{localRowEntryIndex,localEntryIndexByOrdinal,itemEls,observed,sessionRowEntryIndex,sessionNodeByDay,keyToOrdinal}`, **`offsetDiag: model.offsetDiag`**, **`memoryDiag: model.memoryDiag`**, `session`（旧字段全部保留；old scripts 兼容）。
- **R7-02/measured 协同**：runs-fenwick 落地 Fenwick O(logN) + measured 仅偏差 + estimate 更新回收 + `offsetDiag`/`memoryDiag`；组件只透传（不改 virtualList.ts）。`lastUpdate.mode` 与 R6 `applyEntriesDiag.modelLastMode` 兼容；Fenwick 新字段在 `lastUpdate.lastUpdateMode/treeNodesVisited/treeNodesUpdated/aggregateUpdates/rebuilds/offsetRebuilds/offsetSuffixRecomputed/...`、`offsetDiag.cumulative`、`offsetDiag.lastHeightBatch`、`offsetDiag.lastStructure`。
- **R7-07 移动端/滚动**：分配/索引/闭包削减 + Fenwick（高度批 O(k logN)）+ 既有 scrollProfile；**未改** overscan(420)/debounce(240)/渲染行数/DOM 结构/旧 sticky/measured/键盘/ARIA。real wheel/keyboard 与旧 rAF probe 分开由 perf-jank R7 独立测量（本 notes §6 引用其结果，不把旧 probe 当真）。

## 4. 诊断字段（after build 才有；baseline BDKH8P8M 旧 dist 无这些字段 → N/A，不伪造）
- `window.__D2X_RUNS_SESSION__.snapshot()` / `snapshot().session`：旧字段 + `structure:'session-v2', rowViewCount, rowViewsAllocated, rowViewShape:'prototype-getters', groupMetadataCount, groupsHaveItems:false, rowKeysLength, mapSizes{rowEntryIndex,nodeByDay,keyToOrdinal:0,localRowEntryIndex:0}`。
- `window.__D2X_RUNS_VIRTUAL__.snapshot()`：旧字段 + `rowViews, rowViewsAllocated, rowKeysLength, mapSizes{...}, offsetDiag, memoryDiag, session`。
- `offsetDiag`（runs-fenwick 原样）：`structure:'fenwick', n, treeSize, lastUpdateMode, lastStructureMode, treeNodesVisited, treeNodesUpdated, aggregateUpdates, rebuilds, offsetRebuilds, offsetSuffixRecomputed, heightEntries, heightUpdates, heightApplied, heightSkipped, changed, treeUpperBound, visitedUpperBound, lastHeightBatch{...}, lastStructure{mode,lastUpdateMode,offsetsComputed,treeNodesVisited,treeNodesUpdated,aggregateUpdates,rebuilds,offsetRebuilds,offsetSuffixRecomputed}, cumulative{heightBatches,heightEntries,heightUpdates,heightApplied,heightSkipped,treeNodesVisited,treeNodesUpdated,aggregateUpdates,rebuilds,treeRebuilds,offsetRebuilds,offsetSuffixRecomputed,prefixQueries,indexQueries,queryNodesVisited}, prefixQueries, indexQueries, queryNodesVisited, legacy{offsetsComputed,suffixRebuilds,fullRebuilds}`。
- `memoryDiag`：`{n,keys,types,estimates,heights,treeCells,offsetsArray:0,keyIndex,measuredKeys,measuredMapSize}`。
- `lastUpdate`/`getUpdateStats().cumulative` 自动带 Fenwick 新字段；`measuredKeyCount` 仅偏差；`scrollProfile()` 旧字段保持。
- pipeline 诊断旧字段名全保留（`virtualModelUpdateMode` 仍 `'append'|'full'|'same'`；`rowEntriesCreated/groupEntriesCreated/entriesAdded` 等不变）；tree 计数不在 session.lastAppend，来自 `offsetDiag.cumulative`/`lastStructure`。

## 5. 生命周期/有界性（单测）
- `RunsHistorySession` 重复查询 25 次：每次 reset 后 items/entries/rowKeys/rowEntryIndex 均为新容器；`rowViewCount=rowCount`、`rowEntryIndex.size=rowCount`、`nodeByDay.size=groupCount`、`groups count 合计=rowCount`；无 keyToOrdinal；旧 row/entries/rowKeys WeakRef 在 GC 后释放（Node v8 expose_gc；若不可用则结构断言）。
- `release()`：清空 items/groups/entries/rowKeys/rowEntryIndex/nodeByDay；`rowViewCount/mapSizes=0`。
- measured：runs-fenwick R7-03 只存偏差；组件测：height=estimate(60) → measuredKeyCount=0；height=90 → 1；新 query reset → 0（旧 key prune）；append retain；unmount `model.release()` + hook 删除；旧 R5 component 测试（resetToken prune/append retain/RO batch）全绿。
- 组件 unmount 不清 session（R7 test）；session 由 useRunsHistory dispose 释放。

## 6. 待补（build/独立测量后）
- [ ] lead 跑单测/tsc/eslint → 冻结 → build（`code_head` 更新）；本 notes 回填测试数/exit/诊断。
- [ ] perf-jank R7 independent：1k/5k/10k/25k desktop/mobile heap/measuredKeyCount/entries/rowViews/Map size/DOM；Runs INP n≥20；25k@50/100 pipeline；real wheel/keyboard vs old rAF probe；初次加载/滚动/加载更多/展开/快速反向/连续筛选重置。
- [ ] baseline vs after 对比（r7-baseline-dist BDKH8P8M 旧 dist；after 新 dist）；heap 若未回到 R5 水平/移动端未达，如实列出残余与下一步；不掩盖。
- [ ] R7 report/evidence manifest（lead/audit）。

## 6.1 单测/静态检查结果（2026-12-17 23:37–23:41；lead TEST GO 后）
- **Vitest 9 文件 121/121 passed，exit 0**（57.6s）：`runsPipeline.test` 19（16 R6 + 3 R7：SessionRowView/1k/5k/10k/25k 结构计数/25 次 reset+WeakRef GC）、`RunsHistoryVirtualListR6.test` 7（5 R6 + 2 R7：session 权威索引键盘/append/unmount；measured 偏差+Fenwick offsetDiag+reset prune）、`useRunsHistory.test` 29、旧 `RunsHistoryVirtualList.test` 16、`virtualList.test` 21、`virtualListR6.test` 6、`runsStickyIndex.test` 9、`runsHistoryView.test` 5、`RunsSearchInput.test` 9。
- **`vue-tsc --noEmit` 我的 Runs 文件 = 0 error**；**ESLint 我的 7 文件 = 0 error / 19 既有 warnings**（R6 test any 11→11；无新增 warning；未新增 eslint-disable）。
- 新增测试专用 `web/src/lib/__tests__/node-gc-shims.d.ts`（仅 `node:v8.setFlagsFromString` / `node:vm.runInNewContext` 两函数声明；tsconfig 已 include `src/**/*.d.ts`，未改 tsconfig）；用于 `--expose_gc` WeakRef 旧 query 释放断言（GC 不可用时仍做结构断言：新容器替换/无旧 row 引用）。
- 仍未 build/未开浏览器/未 commit（等 lead）；R7 after heap/mobile/25k 由 perf-jank 独立测量后回填 §6。

## 6.2 R7 after pipeline 8/8（perf-jank，2026-12-18 00:54；`docs/audit/frontend-runs-pipeline-round7-after.json`）
- head `d93c3e9`（R7 code 197e9bf + IME follow-up；我的 Runs 文件自 197e9bf 未再改）；source clean/stable=true；served `index-rDJHpseP.js`（QA 18877）。
- **8/8 场景全部跑完：1222 批、81,400 incoming / 81,400 rowEntriesCreated、222 groups**；25k@50 **499/499**、25k@100 **249/249**（R6 缺的 25k@50 已补齐）。每批 `existingHistoryItemsScanned=0, existingEntriesScanned=0, existingRowViewsRebuilt=0, existingKeysCopied=0, prefixComparisons=0, fallbackReason=null, fallbackCount=0`；`model lastUpdate=append`、`applyEntriesDiag.explicitAppend=true`。JS `appendDurationMs` median **0.6–1.3ms/批**、max 456.6ms、total 3929.5ms；DOM 恒 **16/725**。
- **heap（final，`performance.memory.usedJSHeapSize` MB）**：1k@50 8.47 / 1k@100 9.46；5k@50 **12.00** / 5k@100 **13.04**；10k@50 **20.63** / 10k@100 **24.99**；25k@50 **39.23** / 25k@100 **31.95**（25k@50 多 499 批/更多 measured 状态，高于 @100；均显著低于 R6 25k@100 54.44 与 5k/10k 旧值 24.26/30.60）。
  - 对比 R7 baseline（=R6 code BDKH8P8M，R6 after 同 build）：5k desktop 24.26→12.0–13.04（约 -46%～-51%）；10k 30.60→20.63–24.99（约 -18%～-33%）；25k 54.44→31.95–39.23（约 -28%～-41%）。注意 pipeline 与 loaded-state heap 口径不同（mock cursor/多批 + 污染并行负载），绝对差仅方向参考；R7 loaded-state/mobile 以 perf-jank `frontend-perf-round7-runs-after.json` 为准（§6.3 待填）。
- **结构诊断（全部 8 场景）**：`rowViews=rowViewsAllocated=session.rowViewCount=rowCount`（1k=1000、5k=5000、10k=10000、25k=25000）；`measuredKeyCount=17`（只存真实偏差；每场景渲染 ~17 行测高，无估计值缓存）；`mapSizes` = `{localRowEntryIndex:0, localEntryIndexByOrdinal:0, keyToOrdinal:0, itemEls:17, observed:17, sessionRowEntryIndex:rowCount, sessionNodeByDay:3/14/28/70}`（1k/5k/10k/25k；**组件本地无 rowKeys/rowEntryIndex/ordinal 数组副本；session 无 keyToOrdinal**）；`groupsHaveItems=false`、`groupMetadataCount=groupCount`；`entriesCount=rowCount+groupCount`。
- **Fenwick/append 真实计数**：`offsetDiag.structure='fenwick'`；25k@50 `lastHeightBatch {updates:17, applied:17, treeNodesVisited:69, treeNodesUpdated:69, aggregateUpdates:69, rebuilds:0, offsetRebuilds:0, offsetSuffixRecomputed:0, treeUpperBound:102}`；25k@100 `{17,17,86,86,86,0,0,0,119}`；`lastStructure.append-incremental {offsetsComputed:50/100, treeNodesVisited:54/117, treeNodesUpdated:50/100, rebuilds:0, offsetRebuilds:0, offsetSuffixRecomputed:0}`；`legacy.fullRebuilds=1`（仅初始 replace）、`legacy.suffixRebuilds=0`；`cumulative.rebuilds=1`（初始整表建树），无高度批 suffix 重建。
- **harness check**：8 场景各 15/16，唯一 failed `tree-no-suffix-rebuild` 是 perf-jank 脚本把 `cumulative` 初始 fullRebuild 当 suffix 重建（`cumulative.offsetSuffixRecomputed=51/101` 是初始 replace 建树）的口径 bug；逐批 `lastHeightBatch.offsetSuffixRecomputed=0`、`lastStructure.offsetSuffixRecomputed=0`、`legacy.suffixRebuilds=0`、`lastHeightBatch.rebuilds=0`，已在 perf-jank compare 说明；非产品回归。owner 的真实断言（existing*/copied/prefix/fallback/rowViews/mapSizes/measured）全过。
- baseline pipeline：perf-jank 的两处 baseline 25k@50 长轮次被 lead 裁决停止/不采用（mixed invalid attempt + stopped coverage gap log；不伪造）；R7 baseline pipeline 用 R6 同 build 7/8 场景；缺 25k@50 baseline，如实记录。

## 6.3 R7 after Runs loaded-state / mobile / flow（perf-jank，2026-12-18 01:21；`docs/audit/frontend-perf-round7-runs-after.json`）
- 文件：`docs/audit/frontend-perf-round7-runs-after.json`（after：10 场景，84 valid measured samples，84 traces，exit0/status ok，head `d93c3e9` clean/stable，served `rDJHpseP`；desktop n=10、mobile n=10、25k n=2 short、flow n=10）；`docs/audit/frontend-perf-round7-runs-baseline.json` **是 `baseline_reuse`：复用 R6 after 同 build BDKH8P8M（desktop n=10、mobile n=5）**，**25k/flow baseline 未采样（N/A，不伪造）**；mobile before n=5 vs after n=10 样本数不同。
- **heap 明显回落（after load / after scroll，`performance.memory` MB；R7 baseline → R7 after）**：

| 场景 | heap load 前→后 | heap scroll 前→后 | R5 基线 scroll | 变化 |
|---|---:|---:|---:|---|
| 1k desktop | 8.30 → **7.04** | 10.65 → **8.78** | 10.06 | -17.6% vs R6；低于 R5 |
| 5k desktop | 18.03 → **13.27** | 24.26 → **16.60** | 16.93 | **-31.6%** vs R6；低于 R5 |
| 10k desktop | 23.68 → **20.13** | 30.60 → **21.48** | 22.30 | **-29.8%** vs R6；低于 R5 |
| 1k mobile | 6.79 → **5.72** | 10.03 → **7.19** | 8.72 | **-28.3%** vs R6；低于 R5 |
| 5k mobile | 18.52 → **12.82** | 21.95 → **13.84** | 17.66 | **-36.9%** vs R6；低于 R5 |
| 10k mobile | 23.62 → **20.86** | 27.41 → **19.74** | 22.23 | **-28.0%** vs R6；低于 R5 |
| 25k desktop | n/a → 28.78 | n/a → 32.45 | n/a | n=2 short；baseline 未采样 |
| 25k mobile | n/a → 28.81 | n/a → 30.58 | n/a | n=2 short；baseline 未采样 |

  → **R7-03 heap 目标（5k/10k desktop/mobile 不再出现 R6 量级回退）达成**：全部 loaded 场景 load/scroll heap 均显著低于 R6 baseline，并低于 R5 baseline；真实 wheel blank median/max 全 0（DOM 同 R6：desktop 725；mobile load 670/scroll 807）。`rowViews=rowCount`（1k 1000/5k 5000/10k 10000/25k 25000）；`measuredKeyCount` after load=17（只偏差）、after scroll=113/112/112 desktop（同 R6 measured 行数但 measured-only-deviation 已由 runs-fenwick 落地；R6 baseline measured 113/112/112）、mobile 36；pipeline 8/8 的 `mapSizes` 证实 localRowEntryIndex/ordinal/keyToOrdinal=0。
- **R7-07 移动端/滚动（必须如实：部分改善、并非全达）**：
  - mobile 1000：LT total median **1277.06→668.04ms（-47.7%）**，load **1473→1032.5ms（-29.9%）**，gap P95 **109.2→57.2ms（-47.6%）**，heap scroll -28.3% → R6 的 mobile-1000 回退基本修复。
  - mobile 10000：LT **1470.47→858.91ms（-41.6%）**，load 1551→1364（-12.1%），gap P95 中位样本 25.5→19.85ms 但 **after P95=423.5ms / max 459.4ms**（2 个离群样本 403/423ms）→ 不能说 gap 达标；heap scroll -28.0%。
  - mobile 5000：heap -36.9%，但 LT **714.75→765.21（+7.1%）**、load **1153→1307（+13.4%）**、gap P95 18.0→19.75（+9.7%）→ 略回退，未达。
  - desktop 1000：heap -17.6%，但 LT total **2258.46→3442.31（+52.4%）**、load **1852→3086.5（+66.7%）**、gap P95 201.3→218.45（+8.5%）→ **LT/load 回退仍在，未达**。
  - desktop 5000：heap -31.6%，但 LT **2049.79→3064.88（+49.5%）**、load **1796→3212（+78.8%）**、gap P95 237.6→160.85（-32.3%）→ **LT/load 回退仍在，未达**。
  - desktop 10000：heap -29.8%，LT **2635.47→1939.9（-26.4%）**、load 2449→2247（-8.2%）、gap P95 235.4→27.15（-88.5%；但 max 350.1）→ 改善。
  - real wheel `scroll_blank_frames`：所有 loaded 场景 median=max=0（baseline 也 0）；旧 `scroll_probe_blank_frames`（JS scrollTop 跳跃 rAF probe）after 1k=11/5k=16/10k=32 vs baseline 16.5/16/18，**继续与真实 wheel 分开、不作为用户空白证据**（10k probe 更大是探针伪影）。`trace_script_self_ms` 在 R7 after 汇总未聚合（N/A）；after 样本 scroll-phase script median：desktop 1k 240.95 / 5k 89.74 / 10k 87.89ms，mobile 48.4/49.45/48.96ms；style-layout 380.92/92.28/88.47、mobile 29.87/30.03/28.12ms（非 before/after 同比，仅诊断；R6 总 script self 不复用为 after 值）。
- **flow 1k（after only，baseline 未采样 → N/A）**：desktop heaps `{load:6.29, afterLoadMore:7.78, expand:10.29, reverse:10.54, filter:8.79, flow:10.21}` MB；mobile `{5.16,6.28,8.53,8.40,9.68,8.21}`；`rowViews_after_flow=100`、`measured=17`、DOM flow 2439/2384；耗时 median：load 1520.5/1059.5、expand 173/116、rapid_reverse 517/552、filter 285.5/369.5、reset 320.5/289ms；flow LT total 1456.41/813.69ms（无 baseline，不声称改善）。
- **结论**：R7-03 内存结构收敛成功（loaded heap 全部低于 R5 及 R6）；R7-07 **部分达成**：mobile 1k/10k 关键回退修复、desktop 10k 改善；**desktop 1k/5k 的 LongTask total 与 load 仍高于 reused R6 baseline；mobile 5k LT/load/gap 略回退；mobile 10k gap P95 离群样本；flow/25k baseline N/A** → 不声明 R7-07 全部达标，残余与基线样本差异（reused R6 after；mobile n=5→10；headless SwiftShader；25k n=2）如实列出。R7-02 Fenwick/measured 由 runs-fenwick 负责；owner 只验证透传字段与诊断。

## 7. 限制
1. 尚无 R7 after build 数据（当前未 build）；R6 回归数字来自 perf-jank R6 baseline/after（headless SwiftShader lab，n=10 desktop/n=5 mobile）。
2. 结构尺寸（mapSizes/memoryDiag）非 JS 引擎真实 heap；heap 以 perf-jank R7 `performance.memory` 采样为准；V8 heap 噪声/GC 波动。
3. mobile/real wheel 的独立 R7 测量由 perf-jank 负责；本 notes 不把 R6 或旧 probe 当 R7 after 结果。
4. 旧 `histGroups[].items` 在 session 路径已移除（生产无使用）；legacy helper `groupHistory` 仍返回 items 供旧 tests/legacy helper；若有外部消费者需改读 `groups[].count`/`session.items`（已全仓搜索确认生产无）。
5. 旧 dist pipeline baseline 无新诊断，不伪造 before；owner pipeline 新字段由 perf-jank R7 harness 记录 after；before/after 公平基准由 perf-jank 负责。
