# Round6 RUNS-PIPELINE-01 owner notes — 全链路增量 + 显式 append contract + scale 证据

作者：perf-trace（task-14）；日期：2026-12-17（20:36 更新）。
任务书 §2/§8/§9/§11；架构总览另见 `docs/audit/round6/frontend-runs-round6-notes.md`。
`code_head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769`；dist `index-BDKH8P8M.js`（asset sha `E08DCDEB…`）。
证据：`docs/audit/frontend-runs-pipeline-round6-after.json`（4.1MB；7 场景/84 checks；**未跑旧 dist pipeline baseline**——旧 dist 无 R6 session 诊断，见 §5）；旧 Runs 回归 `docs/audit/frontend-runs-virtual-round6-final.json`（27/27）；单测 `web/src/lib/__tests__/runsPipeline.test.ts` 等（9 文件 116/116）。

## 1. 结论
- **正常 cursor append 全链路全 0**：浏览器 7 场景共 **723 批 / 56,450 行**，每批 `existingHistoryItemsScanned=0`、`existingEntriesScanned=0`、`existingRowViewsRebuilt=0`、`existingKeysCopied=0`、`prefixComparisons=0`、`fallbackReason=null`、`fallbackCount=0`；`rowEntriesCreated = incomingRowsAdded`（每批等于 pageSize）；`entriesAdded = rowEntriesCreated + groupEntriesCreated`；`existingKeysCopied` 0 即没有复制旧 keys/没有 concat。
- **25k 线性证据**：session 纯 JS `appendDurationMs` 中位数在 1k/5k/10k/25k 均 **0.8–2.8ms/批**（与已加载总数无关，只随 pageSize 50/100 的 incoming 行数线性）；`appendDurationMs` max 410.7ms（723 批中的一次 GC/并行负载尖峰；总 1851.1ms）；DOM 恒 16 行/725 nodes；heap 随已加载行数 ~2KB/行（7.34→54.44MB），不随批次累积额外结构。
- **fallback**：正常场景 0 次；单测覆盖页内重复 key / newer-than-tail / incoming-out-of-order / 跨日回跳 / rowCount 不符 / resetToken 不符 / generation 不符 → 安全 full rebuild、真实扫描计数非零、fallbackCount/fallbacks 记录、列表无重复/顺序正确/stale incoming 不污染。
- **旧 Runs 回归**：R5 `frontend_runs_virtual_round5.mjs`（新 dist 18885）**27/27 checks、exit0**；旧单测全绿；`.hsearch-in/.hwait/.hmeta/.v-sticky/.hrow`/sticky/measured/IME/expanded/键盘语义保持。
- 未完成/限制见 §5（25k@50 浏览器批次按 lead 10min 时间盒停止，unit 覆盖；未跑 pipeline baseline；未跑 behavior/pagination 全量由其他 agent 负责；无 pipeline traces）。

## 2. 全链路架构（实现摘要）
### 2.1 `web/src/lib/runsPipeline.ts` — `RunsHistorySession`
- cursor 模式唯一 groups / entries 源。稳定数组 `items, groups, entries, rowKeys`（正常 append 仅 push；不复制旧数组/旧键）。
- `reset(items,{reason,expandedKey,queryGeneration})`：一次 O(N) 构建 groups + stable group/row entries；dedupe 保持首次出现顺序；旧 row/entry 对象稳定；`row.total` / `row.ariaLabel` 为 getter（读 session.rowTotal；渲染可见行时才计算；`index/ordinal` 创建时定值）→ append 不重建旧行。
- `appendPage(incoming,{expectedRowCount,expectedResetToken,expectedGeneration})`：
  - 只处理 incoming：页内 key Set、O(1) `keyToOrdinal.has` 去重（跨页重复跳过、旧 key/ordinal 不变）、时间戳顺序/跨日回跳检测；**不遍历旧 items/entries/rowKeys**。
  - 同日延续：只 push 最后组 items + 原位更新最后 group entry.count（旧 group/row entry 不重建）；新日期只 push 1 个 group entry + 新 rows；`entries.push` 末尾追加（expanded 行保持原位置）。
  - 正常诊断：`existingHistoryItemsScanned=0, existingEntriesScanned=0, existingRowViewsRebuilt=0, existingKeysCopied=0, prefixComparisons=0, rowEntriesCreated=newRows, groupEntriesCreated=newGroups, entriesAdded=rowEntriesCreated+groupEntriesCreated, virtualModelUpdateMode='append', offsetsComputed=entriesAdded, appendDurationMs=round(performance.now diff)`。
  - fallback（安全 full rebuild + 记录）：`duplicate-key-in-page`、`incoming-newer-than-tail`、`incoming-out-of-order`、`day-order-violation`、`append-row-count-mismatch`（merge+sortHistory）、`reset-token-mismatch`/`query-generation-mismatch`（拒绝 stale incoming，对当前 items rebuild）；fallback 诊断真实非零：`existingHistoryItemsScanned=oldItems, existingEntriesScanned=oldEntries, existingRowViewsRebuilt=oldRows, existingKeysCopied=oldRows, rowEntriesCreated=全部新行, virtualModelUpdateMode='full'`；`fallbackCount`/`fallbacks[{reason,at,oldItems,oldEntries,incoming}]`。
- `setExpandedKey(key)`：toggle 才 splice（移除旧 expanded → 重建 rowEntryIndex → 插入新 expanded → 重建索引；O(N) 非 append 路径）；reset/fallback 时失效 expanded 自动清；append 保留 expanded。
- `getDiagnostics()` 暴露 `{revision,resetToken,generation,rowCount,entriesCount,groupCount,rowTotal,expandedKey,fallbackCount,fallbacks,lastAppend,cumulative,lastTransition,appendBatches}`。
### 2.2 `web/src/lib/virtualList.ts`
- 新增 `appendEntries(entries, appendFrom, defaultEstimate)`：验证 appendFrom===oldN，只检查 incoming 新 key 唯一；normal 直接 push key/type/estimate/height/keyIndex/offsets，`prefixComparisons=0, rebuiltEntries=0, offsetsComputed=newCount`，`cumulative.explicitAppends++`；契约失败 → `replaceEntries` + `cumulative.appendFallbacks++` + `lastExplicitAppendFallback`。
- 新增 `replaceEntries(entries, defaultEstimate)`：显式 full（不猜前缀；prefixComparisons=0；measured 按 key 保留；prune 仍只由 resetMeasurementsForQuery）。
- 保留旧 `setEntries` 前缀检测兼容（prefixComparisons 如实>0）；sticky/measured/applyHeights 机制不变。
### 2.3 组件/视图
- `useRunsHistory`：cursor reset/append 走 session；不再 `mergeHistoryCursorPage` 全量复制/扫描；legacy 仍 filterHistory/mergeHistory，通过 sync watcher `session.resetFiltered` 同步（非 append 快路径）；暴露 `histEntries/histEntriesRevision/histEntriesTransition/histSessionDiagnostics/histRowCount/histExpandedKey/setHistExpandedKey/histHasKey`。
- `Runs.vue`：删除 `buildRunsHistoryEntries`/`historyRowKeySet` 全量 computed；传 session entries + revision + appendInfo + sessionDiagnostics + rowTotal；append/expand/collapse 跳过 key 校验（append 不删 key）；reset/fallback/legacy filter 用 `session.hasKey` O(1) 清 active/expanded；expandedKey 归 session。
- `RunsHistoryVirtualList.vue`：显式 append（revision 匹配、同 entries 数组、appendFrom===appliedEntryCount）不 while prefix、不 concat、不重建旧 maps；只 push rowEntryIndex/ordinal 索引 + rowKeys.push + stickyIndex.appendFrom + model.appendEntries；显式 reset/fallback/expand/collapse 走 full rebuild（prefix=0, record 真实 counts）；无 appendInfo 旧路径保留兼容。`rowKeys` 改普通 append-only 数组（snapshot 才 slice）；`appliedEntryCount` 修复原地 append 时 `prev===next` 的旧长度问题。旧 snapshot 字段保留 + 新增 session/scrollProfile/R6 applyEntriesDiag。
- 诊断访问：`window.__D2X_RUNS_SESSION__.snapshot()`、`window.__D2X_RUNS_VIRTUAL__.snapshot().session`、`snapshot().applyEntriesDiag`（explicitAppend/appendFrom/existing*/modelLastMode/modelPrefixComparisons/modelOffsetsComputed/modelExplicitFallback）、`snapshot().lastUpdate`、`__D2X_RUNS_VIRTUAL__.scrollProfile()`。

## 3. 浏览器 scale 结果（after；18885 静态 stub；head 04e9ced clean/stable；served BDKH8P8M）
Schema：`data2x.frontend-runs-pipeline-round6/v1`；`scenarios[]` 每场景 `batches[]`（每批全部诊断）+ `metrics` + `checks` + `final`；`summary`。真实 Playwright locator pointer click `.hmore button.btn-more` 加载更多；mock-cursor `/api/runs/all?pagination=cursor`（真实 cursor 请求形状；mock 返回 50/100 条/页 + has_more/next_cursor；delay 0ms）；1440×900 headless SwiftShader；运行期与 audit/capture/pagination/root/Rust 并行 **load≈80–100**（appendWallMs 含 Playwright 点击/页面/并发负载，**不是产品吞吐**；appendDurationMs 为 session 纯 JS）。

| 组合 | batches | loaded | rowEntriesCreated | groupEntriesCreated | existing items/entries/rows | copied | prefix | fallback | js median (ms) | js max (ms) | js total (ms) | wall median (ms)* | DOM (rows/nodes) | heap (MB) | checks |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1000@50 | 19 | 1000 | 900 | 2 | 0/0/0 | 0 | 0 | 0 | 1.0 | – | – | 1655 | 16/725 | 7.34 | 12/12 |
| 1000@100 | 9 | 1000 | 900 | 2 | 0/0/0 | 0 | 0 | 0 | 2.8 | – | – | 2218 | 16/725 | 8.99 | 12/12 |
| 5000@50 | 99 | 5000 | 4900 | 11 | 0/0/0 | 0 | 0 | 0 | 0.9 | – | – | 1678 | 16/725 | 15.83 | 12/12 |
| 5000@100 | 49 | 5000 | 4900 | 11 | 0/0/0 | 0 | 0 | 0 | 1.7 | – | – | 1969 | 16/725 | 15.86 | 12/12 |
| 10000@50 | 199 | 10000 | 9900 | 27 | 0/0/0 | 0 | 0 | 0 | 0.8 | – | – | 1727 | 16/725 | 25.82 | 12/12 |
| 10000@100 | 99 | 10000 | 9900 | 27 | 0/0/0 | 0 | 0 | 0 | 1.5 | – | – | 2103 | 16/725 | 25.61 | 12/12 |
| 25000@100 | 249 | 25000 | 24900 | 69 | 0/0/0 | 0 | 0 | 0 | 1.5 | – | – | 2396 | 16/725 | 54.44 | 12/12 |
| **合计** | **723** | – | **56,450** | **153** | **0/0/0** | **0** | **0** | **0** | – | **410.7** | **1851.1** | – | – | – | **84/84** |

（* appendDurationMs 逐批最大值见 `scenarios[].batches[]`；js max/total 为 7 场景合计；heap 为场景末尾 `performance.memory`，非精确 heap 分析；wall 仅参考。）

- 每批断言（12 项×7 场景=84/84）：loaded-target、batches-complete、incoming-rows（每批 incomingRowsAdded=pageSize）、existing-zero、copied-zero、prefix-zero、row-entries-linear（rowEntriesCreated=pageSize；entriesAdded=rowEntriesCreated+groupEntriesCreated）、transition-append（每批 transition kind append、fallback null）、model-explicit-prefix-zero（model.lastUpdate=append/prefix=0/rebuilt=0；applyEntriesDiag.explicitAppend=true/prefix=0）、no-fallbacks、dom-bounded（renderedRows≤80，DOM nodes<2000）、rowkeys-unique（rowKeysLength=unique=total）。
- **25k@50**：浏览器 P3 在 batch 300/499（loaded 15050）时按 lead 10min 时间盒停止（无完整落盘、无伪造）；**unit `runsPipeline.test.ts` 覆盖 25000×50 全部 499 批**（existing*=0/copied=0/prefix=0；rowEntriesCreated=newRows；model.appendEntries prefix=0）；浏览器已有 25000@100 249 批（JS median 1.5ms，DOM 16/725，heap 54.44MB）。
- 失败/异常：0 checks failed；浏览器运行中无 pageerror/CE（script 捕获 errors[] 在场景中出现 0）；appendDuration 个别尖峰（410.7ms max）与并行 load≈100 一致，不隐藏；所有 batches 原始值保留在 JSON。

## 4. 旧 Runs 回归 + 单测
- `docs/audit/frontend-runs-virtual-round6-final.json`（R5 `frontend_runs_virtual_round5.mjs --phase=after --base=http://127.0.0.1:18885 --out=...round6-final.json`；**EXIT=0，27/27 checks**；head 04e9ced clean/stable=true，served `/assets/index-BDKH8P8M.js`）：sticky 100/1k/5k/10k（1/4/6/7 comparisons、entriesScanned=0、DOM 有界）、pointer loadmore 9 批 append/101（fullRebuilds=1 仅初始 reset；每批 append/101）、reset prune measured 17 有界、IME 组合中 0 请求→1 次、卸载清理、R6 session 集成。注意：R6 初版 `replaceEntries` 记一次 fullRebuilds=1（初始 reset），旧脚本只断言每批 append；非回归。
- 单测：9 文件 **116/116**（`runsPipeline` 16、`virtualListR6` 6、`RunsHistoryVirtualListR6` 5、`useRunsHistory` 29 含 R6 4、旧 virtualList 21/runsStickyIndex 9/runsHistoryView 5/RunsHistoryVirtualList 16/RunsSearchInput 9）；命令见 `docs/audit/round6/frontend-runs-round6-notes.md` §4。
- 旧 `frontend_runs_inp_round5`/已有 behavior/pagination：本轮未重跑（lead/其他 agent 的 R6 回归负责；旧选择器/旧 snapshot 字段/IME/expanded/sticky 语义保持；旧虚拟列表 16 测试与 27/27 virtual regression 通过）。`frontend_behavior.mjs`/pagination 全量不归我跑；如需我补跑请告知。

## 5. 限制/未完成
1. **25k@50 浏览器批次未完成**（P3 到 300/499 按时间盒停止；unit 全 499 批通过；浏览器 25k@100 完整）；不伪造未跑数据。
2. **pipeline baseline 未跑**：旧 dist DCm04X3e 无 R6 session/appendEntries 诊断；旧 updateStats/applyEntriesDiag 仅旧口径，不能当 before 对比；before/after 全链路对比请用 perf-jank R6 公平基准（其 B multibatch）与 unit 的旧 `setEntries` prefix>0 对照。
3. **无 pipeline traces**：owner harness 为逐批诊断（session/applyEntries/model/dom/heap），未开 CDP trace；scroll trace 由 perf-jank R6 after 负责（我们的 scrollProfile 字段见 `docs/audit/round6/frontend-runs-round6-notes.md` §3）。
4. 运行期并行负载 load≈80–100，appendWallMs 含 Playwright/并发开销，非产品吞吐；appendDurationMs 为 session 纯 JS（仍含受并行 CPU 影响的 GC 尖峰）。
5. mock-cursor 数据（真实请求形状/分页，mock 返回值；非生产后端/非真实网络）；headless SwiftShader（非 GPU/RUM）；n=1 每组合（owner scale 诊断；公平 n≥10 由 perf-jank）；25k heap 含 V8 已分配未回收。
6. 旧 dist 基线、真实数据库、真实 GPU/RUM、物理触屏/系统 IME 未验证。

## 6. perf-jank 引用
- 文件：`docs/audit/frontend-runs-pipeline-round6-after.json`（schema 如上；`scenarios[].batches[]` 每批计数；`scenarios[].metrics` 聚合；`summary`）。
- 字段/访问：`scenarios[].metrics.maxExistingHistoryItemsScanned/maxExistingEntriesScanned/maxExistingRowViewsRebuilt/maxExistingKeysCopied/maxPrefixComparisons/fallbackCount/appendDurationMs/appendWallMs/finalDomRows/finalDomNodes/finalHeapMB/rowEntriesCreated/groupEntriesCreated`；每批 `batches[].*`（含 session 原始诊断 + applyEntriesDiag/model）；`browser_coverage` 标注 25k@50 unit-only。
- Scroll 诊断：`window.__D2X_RUNS_VIRTUAL__.scrollProfile()` / `snapshot().scrollProfile`（字段见 `docs/audit/round6/frontend-runs-round6-notes.md` §3）；R6 after 的 scroll 验收由 perf-jank Runs after 数据承担（lead 同意不另产 `frontend-runs-scroll-round6-*.json`）。
