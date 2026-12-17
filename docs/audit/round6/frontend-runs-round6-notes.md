# Round6 R6-RUNS notes — 全链路增量管线（RUNS-PIPELINE-01）+ 滚动诊断（RUNS-SCROLL-02）

作者：perf-trace（task-14）；日期：2026-12-17。任务书：`C:\Users\Administrator\Desktop\DATA2X_ROUND6_AI_REMEDIATION_TASKBOOK.md` §2/§3/§8/§9/§11。
Round6 基线 `origin/main=c982561`（R5 code_head 06d2cee）；R6 code_head `04e9ced8732a3021e335dc699f6bfc4dcf0b3769`；dist `index-BDKH8P8M.js`（19:32:48，asset sha `E08DCDEB…`）。
状态：**产品代码/单测已冻结（`04e9ced`）；浏览器 pipeline/scale 与旧 Runs 回归证据待 R6 BROWSER GO 后补**（见 §6）。

## 1. 结论（当前）
- **RUNS-PIPELINE-01**：全链路增量已实现并通过 9 文件 116/116 单测；`existing*=0 / existingKeysCopied=0 / prefixComparisons=0` 在正常 append 真实成立（session 与 VirtualListModel 双侧），rowEntriesCreated 与 incomingRowsAdded 线性；fallback 真实计数。1k/5k/10k/25k × 50/100 单测全绿。
- **RUNS-SCROLL-02**：基于 R5 trace/基线数据与新增轻量 profiler 计数器；**不盲调 overscan(420)/debounce(240)/渲染行数**；真实 wheel/keyboard 的 R6 baseline（perf-jank）blank_frames median=0/P95=0（R5 的 scrollProbe JS scrollTop 跳跃 blank 属探针误差）。R6 代码层：RO 优先 borderBoxSize/contentRect（仅缺省回退 getBoundingClientRect）、rowKeys 改 append-only 非响应式数组、全链路增量管线；after 真实 scroll 由 perf-jank R6 after 数据验收（见 §5/§6）。
- 旧 R5 语义保持：sticky 二分/measured prune/append retain、搜索 IME/debounce/flush、`.hrow/.hsearch-in/.hwait/.hmeta/.v-sticky`、展开/键盘/焦点、旧 snapshot 字段（新增 session/scrollProfile/R6 applyEntriesDiag 字段，不删旧字段）。

## 2. RUNS-PIPELINE-01 架构（`web/src/lib/runsPipeline.ts` + 接入）

### 2.1 `RunsHistorySession`（cursor 模式唯一 groups/entries 源）
- 状态：稳定数组 `items`, `groups`, `entries`, `rowKeys`（正常 append 只 push）；`expandedKey`；`resetToken`（每次 reset/fallback 递增）、`generation`（query gen）、`revision`；`keyToOrdinal` Map（O(1) dedupe/hasKey/ordinal）、`rowEntryIndex` Map、`nodeByDay` Map、`expandedEntryIndex`、`lastSortStamp`。
- `reset(items, {reason, expandedKey, queryGeneration})`：一次 O(N) 构建 groups + stable group/row entries（dedupe 保持首次顺序）；row entry 对象稳定；`row.total`/`row.ariaLabel` 为 getter，读 `session.rowTotal`（列表级状态）并在渲染可见行时才计算；`index/ordinal` 创建时定值。
- `appendPage(incoming, {expectedRowCount, expectedResetToken, expectedGeneration, now})`：
  - 预检只处理 incoming（O(page)）：页内 key Set、`keyToOrdinal.has` O(1) 去重、边界/页内时间戳顺序、跨日回跳检测；**不遍历旧 items/entries/rowKeys**。
  - 正常 append（O(page)）：同一天延续仅 push `lastGroup.items` + 原位更新最后一个 `groupEntry.count`（旧 group/row entry 不复建）；新日期只 push 1 个 group entry + 新 rows；`entries.push` / `rowKeys.push` / `items.push`；`rowEntriesCreated = incomingRowsAdded`；`entriesAdded = rowEntriesCreated + groupEntriesCreated`；`virtualModelUpdateMode='append'`；`offsetsComputed = entriesAdded`（组件/model 实际值另见 applyEntriesDiag/lastUpdate）。
  - fallback（安全 full rebuild，记录原因/次数与**真实**扫描计数）：`duplicate-key-in-page`、`incoming-newer-than-tail`、`incoming-out-of-order`、`day-order-violation`、`append-row-count-mismatch`（合并+sortHistory）、`reset-token-mismatch` / `query-generation-mismatch`（拒绝 stale incoming，对当前 items 全量 rebuild；不污染列表）。fallback 诊断 `existingHistoryItemsScanned=oldItems`、`existingEntriesScanned=oldEntries`、`existingRowViewsRebuilt=oldRows`、`existingKeysCopied=oldRows`、`rowEntriesCreated=全部新行`、`virtualModelUpdateMode='full'`；`fallbackCount`/`fallbacks[{reason,at,oldItems,oldEntries,incoming}]` 累计。
- `setExpandedKey(key)`：仅 toggle 时 splice entries（移除旧 expanded、插入新 expanded；随后重建 rowEntryIndex，O(N)，非 append 路径）；reset/fallback 时若 expanded key 不在新结果则自动清空；append 保留 expanded entry 在原行后、新行只追加末尾。
- `getDiagnostics()`：`{revision, resetToken, generation, rowCount, entriesCount, groupCount, rowTotal, expandedKey, fallbackCount, fallbacks[], lastAppend, cumulative, lastTransition, appendBatches}`；`lastAppend`/`cumulative` 字段：`incomingItemsProcessed, incomingRowsAdded, duplicatesSkipped, groupsTouched, groupsCreated, existingHistoryItemsScanned, existingEntriesScanned, existingRowViewsRebuilt, existingKeysCopied, prefixComparisons, rowEntriesCreated, groupEntriesCreated, entriesAdded, virtualModelUpdateMode, offsetsComputed, appendDurationMs, fallbackReason, fallbackCount, rowCount, entriesCount, groupCount, revision, resetToken`。
- **诊断访问**：`window.__D2X_RUNS_SESSION__.snapshot()`（Runs 挂载即可读，空列表也可）；`window.__D2X_RUNS_VIRTUAL__.snapshot().session`；组件 `snapshot().applyEntriesDiag`/`lastUpdate`；`__D2X_RUNS_VIRTUAL__.scrollProfile()` 轻量逐帧读取（见 §3）。
- 真实计数非硬编码：正常 append 的 `existing*=0` 是因为代码路径确实未触碰旧数据；fallback 路径实际遍历旧 items（合并/sort）并把 old counts 写入诊断；测试同时断言正常=0、fallback 非零（如 4 items/5 entries/4 rows）。

### 2.2 `VirtualListModel` 显式 append API（`web/src/lib/virtualList.ts`）
- 新增 `appendEntries(entries, appendFrom, defaultEstimate)`：验证 `appendFrom===oldN`；**只验证 incoming 新 key**；normal 直接 push keys/types/estimates/heights/keyIndex/offsets（prefixComparisons=0、rebuiltEntries=0、offsetsComputed=newCount）；`cumulative.explicitAppends`；`lastExplicitAppendFallback=null`。
- 契约失败（appendFrom 不符/新 key 重复）→ `replaceEntries` 全量重建 + `cumulative.appendFallbacks++` + `lastExplicitAppendFallback` 原因（append-from-mismatch/duplicate-key）。
- 新增 `replaceEntries(entries, defaultEstimate)`：显式 full rebuild（不猜测前缀；prefixComparisons=0；重建 keyIndex/offsets；measured 按 key 保留；prune 仍由 `resetMeasurementsForQuery` 控制）。
- 保留 `setEntries` 旧自动前缀检测（兼容 R5 单测/回退路径；prefixComparisons 如实>0）。
- 保留 applyHeights 批处理/measured prune/append retain/sticky 接口。

### 2.3 上游接入（`useRunsHistory.ts` / `Runs.vue` / `RunsHistoryVirtualList.vue`）
- `useRunsHistory` 持有 session；cursor `loadHist` 成功 → `session.reset(page.items,{reason:'query',queryGeneration:gen})`；cursor `loadMoreHist` 捕获 `expectedRowCount/session.resetToken/gen` → `session.appendPage`（**不再 `mergeHistoryCursorPage` 全量复制/扫描**）；legacy 仍 `filterHistory/mergeHistory` 旧逻辑，结果通过 sync watcher `session.resetFiltered` 同步（非 append 快路径）。
- 新增暴露：`histEntries`（稳定数组；append 同引用、reset 新数组）、`histEntriesRevision`、`histEntriesTransition`、`histSessionDiagnostics`、`histRowCount`、`histExpandedKey`、`setHistExpandedKey`、`histHasKey`；旧 `hist.value`/`histGroups`/`histFiltered`/`histResetSeq`/`histNextCursor`/hasMore/histPages 等保持可读；cursor append 后 `hist.value` 为同一稳定数组（R5 旧断言“loadMore 必须换引用”已按 R6 语义改为稳定数组+revision）；legacy/reset 仍新数组。
- `Runs.vue`：删除 `virtualEntries = buildRunsHistoryEntries(...)` 全量 computed；直接传 `session.entries` + `entriesRevision` + `appendInfo`（transition）+ `sessionDiagnostics` + `rowTotal`；删除 `historyRowKeySet = new Set(historyKeysOfGroups(...))`；watch revision：append/expand/collapse 直接跳过 key 校验（append 不会删 key），reset/fallback/legacy filter 用 `session.hasKey` O(1) 清失效 active/expanded；`expandedKey` 别名到 session 的 `histExpandedKey`。
- `RunsHistoryVirtualList.vue`：`applyEntries` 三分支：① 显式 append（`appendInfo.kind==='append'`、revision 匹配、同一 entries 数组、`appendFrom===appliedEntryCount`）→ 不 while prefix、不 concat rowKeys、不重建旧 maps；只追加新 rowEntryIndex/ordinal 索引 + `rowKeys.push` + `stickyIndex.appendFrom` + `model.appendEntries`（prefix=0）；② 显式 reset/fallback/expand/collapse → full rebuild（`model.replaceEntries`；prefix=0；真实记录 rebuilt/existing counts）；③ 无 appendInfo（R5 单测/旧 harness 兼容）→ 旧公共前缀检测路径。
  - `rowKeys` 改 append-only 普通数组（仅 snapshot 才 slice）；`appliedEntryCount` 记录旧 entries 长度（因 entries 原地 append 时 prev===next）；`rowKeys` 不再 reactive ref/concat。
  - entries 原地 push 时靠 `entriesRevision`（+ appendInfo）触发 Vue；parent 传入 revision/rowTotal/sessionDiagnostics → parent/child 重渲染，group count/row total/aria getters 更新。
- 兼容：旧 `window.__D2X_RUNS_VIRTUAL__.snapshot()` 字段（rowKeys/renderedRows/sticky/measuredKeyCount/lastUpdate/updateStats/applyEntriesDiag 旧字段...）保留；仅新增 `session`、`scrollProfile`、R6 applyEntriesDiag 字段（explicitAppend/appendFrom/existing*/model*）与 version=3；旧脚本/inp/virtual_round5/behavior/pagination 选择器未动。

## 3. RUNS-SCROLL-02 诊断与处理

- **R6 baseline 真实证据（perf-jank，旧 dist DCm04X3e，R6 公平基准）**：runs-a-loaded 1000/5000/10000 desktop n=10 **scroll_blank_frames median=0/P95=0**（mobile n=5 亦 0）；真实 wheel/keyboard 下无空白帧。`scroll_frame_gap_max_ms` median 约 333/340/227ms（headless SwiftShader，lab only）；LongTask total median 约 2050/2191/2046ms；trace script self median 约 828/1036/959ms；heap 10.06/16.93/22.3MB；B multibatch append total median 2870ms（旧 O(N) 路径）。→ R5 报告的 blank 回退来自 JS `scrollTop` 跳跃的 rAF 探针（每帧跳数万 px > overscan，不是用户 wheel/键盘）；不作为真实空白证据。
- **R6 profiler（低开销）**：`window.__D2X_RUNS_VIRTUAL__.scrollProfile()`（不复制 rowKeys，可逐帧轮询）；`snapshot().scrollProfile` 同字段：`scrollEvents, scrollHandlerTotalMs/LastMs, renderedEvaluations/renderedTotalMs/LastMs, stickyEvaluations/stickyTotalMs/LastMs, visibleEvaluations/visibleTotalMs/LastMs, roCallbacks, roEntries, heightFlushes, heightFlushTotalMs, anchorCompensations, renderUpdates, versionIncrements`；另 `snapshot().applyEntriesDiag` 含 `modelLastMode/modelPrefixComparisons/modelOffsetsComputed/modelRebuiltEntries/modelExplicitFallback`；`snapshot().session` 同 session 诊断。
- **代码层 R6 处理（不盲调）**：① RO 优先 `borderBoxSize/contentRect`（缺失才 `getBoundingClientRect` 回退），减少滚动中同步 layout read；② `rowKeys` 非响应式 append-only 数组，去除 reactive ref/concat；③ 全链路增量 session 降低 append/滚动期间脚本/渲染压力；④ 保留 overscan 420、debounce 240、虚拟窗口行数、`will-change/contain` 等（未盲改）；⑤ 新增 profiler 供 perf-jank after 验收。
- **after 数据**：由 perf-jank R6 after（同法真实 wheel/keyboard/pointer，desktop n=10 + mobile n=5）验收；本 notes §6 待填（若 after 暴露真实回退，再按 trace 定点处理；当前源码/scripts 已冻结）。旧 R5 scrollProbe 仅作为探针误差对照，不宣称用户真实体验。

## 4. 测试（已跑，19:28–19:30）

命令：`cd web && npx vitest run src/lib/__tests__/virtualList.test.ts src/lib/__tests__/virtualListR6.test.ts src/lib/__tests__/runsPipeline.test.ts src/lib/__tests__/runsStickyIndex.test.ts src/lib/__tests__/runsHistoryView.test.ts src/views/__tests__/useRunsHistory.test.ts src/components/runs/__tests__/RunsHistoryVirtualList.test.ts src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts src/components/runs/__tests__/RunsSearchInput.test.ts`
结果：**9 文件 116/116 passed，exit 0**（20.5s）。
- `runsPipeline.test.ts`（16）：同日期跨 2/10/25/50 页（group 延续、旧 row/group 对象稳定、动态 total/ARIA）、新日期新 group、跨页重复去重不改 ordinal、页内重复/乱序/跨日/rowCount/resetToken/generation fallback + 真实非零计数、expanded toggle/switch/append/reset/legacy resetFiltered、**1k/5k/10k/25k × 50/100 八组合**（每批 existing*=0/copied=0/prefix=0/rowEntriesCreated=newRows/model.appendEntries prefix=0）。
- `virtualListR6.test.ts`（6）：appendEntries prefix=0/measured 保留/空增量/appendFrom 不符/重复 key fallback/replaceEntries/setEntries 旧兼容。
- `RunsHistoryVirtualListR6.test.ts`（5）：显式 append（explicitAppend=true/prefix=0/existing*=0、旧行不重建、aria-setsize/label 动态更新、scrollTop 保持）、reset 回顶、expand/collapse full、fallback full + 原因、旧 snapshot 字段兼容 + session/scrollProfile。
- `useRunsHistory.test.ts`（29，+4 R6）：稳定 hist/entries/row 对象、重复去重、乱序 fallback（existing 4/5/4 真实值、cursor/pages 状态保留、fallback 后新 row wrapper）、expanded→loadMore 保留→reset 清理 + hasKey。
- 旧测试保持：virtualList 21、runsStickyIndex 9、runsHistoryView 5、RunsHistoryVirtualList 16、RunsSearchInput 9。
- `vue-tsc --noEmit` 我的 Runs 文件 0 error；ESLint 我的文件 0 error（19 条既有/测试 any warning）；`node --check scripts/frontend_runs_pipeline_round6.mjs` exit 0。

## 5. 变更文件清单（已 commit `04e9ced`）
- 新增：`web/src/lib/runsPipeline.ts`（session accumulator / contract / fallback / 诊断）、`web/src/lib/__tests__/runsPipeline.test.ts`、`web/src/lib/__tests__/virtualListR6.test.ts`、`web/src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts`、`scripts/frontend_runs_pipeline_round6.mjs`。
- 修改：`web/src/lib/virtualList.ts`、`web/src/components/runs/RunsHistoryVirtualList.vue`、`web/src/views/useRunsHistory.ts`、`web/src/views/Runs.vue`、`web/src/views/__tests__/useRunsHistory.test.ts`。
- 未改：Jobs/JobForm/后端/audit 工具/R5 证据与旧脚本；旧 snapshot 字段/旧 Runs 选择器保持。

## 6. 待补（R6 BROWSER GO 后）
- [ ] `scripts/frontend_runs_pipeline_round6.mjs --phase=after --base=http://127.0.0.1:18885 --combos=1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:50,25000:100 --out=docs/audit/frontend-runs-pipeline-round6-after.json`（真实 pointer click `.hmore`；必要时按时间分批跑并如实记录批次）。
- [ ] `frontend_runs_virtual_round5.mjs`（新 dist；旧 Runs 行为/sticky/cache/IME/卸载回归）+ behavior/pagination 指定项。
- [ ] pipeline baseline 小样本（可选；旧 dist 无 session → `diagnostics_supported:false`）。
- [ ] perf-jank R6 after Runs scroll/append comparison；R6 8 条/R5 12 条 regression disposition（perf-jank 负责，引用本 notes/诊断）。
- [ ] 最终 R6 evidence manifest/report（lead/audit-infra）。

## 7. 限制
1. 浏览器 pipeline/scale 与旧 Runs E2E 结论待 GO 后执行；当前仅单测已绿。
2. baseline 旧 dist 无 R6 session 诊断（旧 updateStats/applyEntriesDiag 仅旧口径）；before/after 全链路对比以 session 诊断 + perf-jank 公平基准为准，不能把旧 dist 的 null 当 0。
3. headless + SwiftShader 软件渲染（非真实 GPU/RUM/生产）；mock cursor（真实请求形状，非生产后端）；单页/多批夹具明确标注。
4. IME 为合成/组件单测；未做真实系统 IME/物理触屏/Safari/Firefox/RUM。
5. perf-jank R6 baseline n=10 desktop / n=5 mobile（P95=max 对于 n=5 仅 lab 参考）；after 同法；不包装为稳定 RUM percentile。
