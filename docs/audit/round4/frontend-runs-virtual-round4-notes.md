# Round4 R4-RUNS-VIRTUAL（RUNS-01）— 实现、证据与口径说明

> 时间：2026-12-17（+08）；code_head：`9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0`（clean）；after dist：`index-CL5yjbTK.js`（sha256 `00650f7742c3c7d2a6a5a5177db5e4b497bce8c025fa3d94e3972a2f541639bc`）；baseline 旧 dist 快照：`index-CwvKSD9e.js`（Round3 旧 Runs 实现，仓外 18880，sha256 `9b587a94c2dd…` / manifest 见 baseline JSON）；QA：18877 最终 v4 exe（11:33:43）。

## 1. 交付物（本任务）

实现（已 commit 9465bf6）：
- `web/src/lib/virtualList.ts` — 变高虚拟列表纯内核 `VirtualListModel`：估算高度 + measured 缓存（按 key，滚动/加载更多不丢）、prefix offsets、O(log n) 二分 range（可视区 ± overscan）、`applyHeights` 批量实测、`scrollTopForIndex`、`visibleEntryRange`。
- `web/src/lib/runsHistoryView.ts` — 行视图预计算（WeakMap<HistoryItem, base> 缓存；kind/status/clock/dur/what/counts/ariaLabel/safeId）+ 扁平虚拟 entries（group / row / expanded）；5000 行构建与 key 唯一性单测。
- `web/src/components/runs/RunsHistoryVirtualList.vue` — 虚拟滚动组件（`.v-scroll.scroll` / `.v-spacer` / `.v-item[data-vkey][data-vtype]`）；ResizeObserver 实测真实高度、锚点补偿；sticky 分组头；键盘 ArrowUp/Down/Home/End/PageUp/PageDown 在虚拟行间移动焦点并滚动到未渲染目标行；诊断钩子；卸载清理 RO + window 钩子。
- `web/src/views/Runs.vue` — 历史列表接入虚拟组件（保留 `.hrow[data-history-key]` `<button>`、`.hgroup`、`.btn-more`、`.hmeta`、`.hsearch-in`、`.hstatus-chip`、`.run-sheet`/`.hd-sheet` 等旧可测语义）；新增 `.h-expand` + `.hexpand` 行内摘要、`activeKey`/`expandedKey`、新查询回顶 `virtualResetToken`、轻量 pending 指示 `.hsearch-pending`；lead 追加 `close()` 焦点兜底（nextTick 后 activeElement 不在 `.hrow` 则 `focusActiveHistoryRow()`）。
- `web/src/views/useRunsHistory.ts` — `hist` 改 `shallowRef`（只读列表不做深代理）；keyword 筛选 `keepList` 轻量刷新（旧列表保留 + `histRefreshing`，不闪整页 `.hwait`）；`histSearchPending`（防抖/请求在途 bool）；`histResetSeq`（新查询结果应用后虚拟列表回顶；加载更多不递增）；legacy 关键词同样 240ms 防抖后本地过滤；`histMode`/状态切换清空旧列表语义保留。
- 单测：`web/src/lib/__tests__/virtualList.test.ts`（12）、`web/src/lib/__tests__/runsHistoryView.test.ts`（5）、`web/src/views/__tests__/useRunsHistory.test.ts`（+6 → 22）、`web/src/components/runs/__tests__/RunsHistoryVirtualList.test.ts`（7）。
- 脚本：`scripts/frontend_runs_virtual_round4.mjs`（baseline/after 基准 + `--assert` 39 项 E2E checks）、`scripts/frontend_perf_round4_lib.mjs`（从 Round3 trace/profile 库抽出，`__r3`→`__r4`）、`scripts/frontend_runs_virtual_compare_round4.mjs`（本对比报告）。
- 不碰：Jobs/JobForm/Rust/CI/任务书/draft。

证据：
- `docs/audit/frontend-runs-virtual-round4-after.json`（after，5 场景 25/25 measured ok，含 39 项 checks；source clean=true、served_stable=true）
- `docs/audit/round4/frontend-runs-virtual-round4-baseline.json`（baseline，已 merge baseline-fix；5 场景 25/25 ok；旧 dist 快照）
- `docs/audit/round4/frontend-runs-virtual-round4-baseline-fix.json`（`runs-1000-loadmore` / `runs-mobile-500` 合法 cursor 重跑）
- `docs/audit/round4/frontend-runs-virtual-round4-checks.json`（独立 clean checks 39/39，11:47:43 起；served `index-CL5yjbTK.js`）
- `docs/audit/frontend-perf-round4-comparison.json` / `.md`（canonical；副本 `docs/audit/round4/frontend-runs-virtual-round4-compare.json` / `.md`）
- traces：after `docs/audit/frontend-perf-round4-traces/runs-after/after-<scenario>.trace.json.gz`（5 条）；baseline `docs/audit/round4/traces/baseline-<scenario>.trace.json.gz`（5 条；`baseline-runs-1000-loadmore` / `baseline-runs-mobile-500` 已由有效重跑覆盖）。

## 2. 根因（改前）

1. **全量 DOM**：旧 `Runs.vue` 对 `histGroups` 的 `v-for` 把已加载的每条历史都渲染为 `.hrow`。实测旧 dist：1000 条 → `.hrow=1000`、DOM nodes 23,708、JS heap 27.8MB；单页 5000 压力 → `.hrow=5000`、DOM nodes **117,352**、heap 67.1MB、load 8.3s、滚动时最大帧间隔 2.88s、全样本 LongTask max 4.35s（3000+ 行时 load 甚至 16.5s）。DOM/布局/GC/内存随已加载条数线性增长（O(n)）。
2. **搜索/输入整页刷新**：旧 cursor 模式 keyword 240ms 防抖后调用 `loadHist()` 非静默分支 → `histLoaded=false; clearList()` → 整页 `.hwait` 替换列表、旧行全部卸载重建；每次输入变化触发 `histStatus/histClock/histDur/histWhat/historyKey` 等重复格式化与全量分组。
3. **没有行内展开与动态行高**；展开只能打开完整详情；无法验证长行/变高列表滚动锚点。

## 3. 方案要点

- 虚拟列表只渲染可视区 ± 420px overscan（5000 条实测 16 行 `.hrow` + 1 分组头）；`v-spacer` 总高 + `transform: translate3d` 定位；`.hgroup` 真实分组头在流内，另有 `position: sticky` 顶部覆盖层（`aria-hidden`）。
- 行高：估算 60px（行）/33px（分组）/140px（展开）起步；ResizeObserver 实测每个渲染 `.v-item` 的真实 `getBoundingClientRect().height`，批量写回 `applyHeights`（写 `measured` 缓存；<0.25px 忽略）；若测到视口锚点**之前**的条目变高，量 `offsetAt(anchor)` 前后差并在 nextTick 补偿 `scrollTop`，避免展开/换行造成内容跳动。
- 展开行：`expandedKey` 即行 historyKey；entries 在行后插入 `x:<key>` 条目；面板 `.hexpand` 内容来自预计算行视图，无额外请求；滚出/滚回/加载更多时展开状态保留；折叠/新查询后失效清理。
- 键盘/焦点：ArrowUp/Down/Home/End/PageUp/PageDown 由组件 root 的 keydown 统一处理；`focusRowOrdinal` 对未渲染目标先按 `scrollTopForIndex` 滚动、等两次 nextTick 再聚焦；Enter/Space 仍由原生 `<button>` 触发；Esc 关闭详情后 `v-sheet` 归还焦点（lead 的 `close()` 兜底防元素被换）；`aria-posinset`/`aria-setsize`/`aria-expanded`/`aria-controls`。
- 搜索轻量 loading：`keepList` 仅用于 keyword 触发的 cursor 刷新（状态切换/类型/日期仍清空）；旧列表在请求在途保留，`.hmeta` 仍显示旧结果（不显示「筛选后」），`.hsearch-pending`/`[data-hist-filtering="1"]` 立即显示「筛选更新中…」；响应成功才替换并 `histResetSeq++` 回顶。失败则清空旧列表进入错误态（不把旧数据留在新筛选下）。竞态由 `histGen`/AbortController 保证 latest-wins。
- 旧 DOM 语义保留：`.hrow[data-history-key]` 仍是 **native `<button type=button>`** + `aria-label="查看详情：…（第 n/N 条）"`（但只代表当前渲染的可视+overscan 行）；`.hgroup`/`.hgroup-h` 为真实分组头；`.btn-more`、`.hmeta .hscope`、`.hsearch-in`、`.hstatus-chip`、`.hseg .seg`、`.run-sheet`/`.hd-sheet` 保留；`.h-expand` 为 `.hrow` 的兄弟按钮（不嵌套在 button 内），`aria-expanded`/`aria-controls` 指向 `.hexpand`。

### 诊断钩子（只读测试用）

挂载时：`window.__D2X_RUNS_VIRTUAL__ = Object.freeze({ version: 1, virtualized: true, snapshot() })`；卸载 `onBeforeUnmount` 删除（仅当仍是自己的对象）。

`snapshot()` 返回（无正文/凭证；`rowKeys` 为全部已加载 historyKey 数组，供旧 behavior P2-06b/c 检查增长/去重）：
```
{
  virtualized: true, version: 1,
  loadedCount, renderedRows, renderedKeys, renderedStart, renderedEnd,
  visibleStart, visibleEnd,             // 0-based row ordinal（真实落在视口内的首/末行；-1 空）
  expandedKeys,                         // 当前展开行的 historyKey[]
  rowHeights,                           // 渲染中 entry key→当前高度（含实测/估计）
  measuredKeyCount,                     // 已实测 key 数（measured 缓存）
  scrollTop, viewportHeight, totalHeight, overscanPx,
  hasMore, mode
}
```
- 旧 P2-06b/c 可改为：`snapshot.rowKeys.length === loadedCount` 且无重复 + 增长；`snapshot.renderedRows <= 80`；`renderedRows === document.querySelectorAll('.hrow').length`；`[renderedStart, renderedEnd]` 含 `[visibleStart, visibleEnd]`；`.hrow` 仅可视+overscan。
- 注意：旧 `frontend_behavior.mjs` 中 P2-04/P2-06 的“`.hrow` 数量 == 已加载条数”断言在虚拟化后必然失败（lead/audit 已负责更新，不在本任务写范围）；本任务 39 项 checks 覆盖同等行为（加载更多 keys 5000 无重复 + DOM 有界、搜索/竞态/重试、展开、键盘、移动端等）。

## 4. 验证

- `npx vitest run src/lib/__tests__/virtualList.test.ts src/lib/__tests__/runsHistoryView.test.ts src/views/__tests__/useRunsHistory.test.ts src/components/runs/__tests__/RunsHistoryVirtualList.test.ts` → **46/46 pass**（lead 的 close/lint 修改后 11:53 重跑仍 46/46）。
- `vue-tsc --noEmit`：我的文件 0 error（全仓仅剩其它模块既有/并行错误）；`eslint` 我的文件 0 error（Runs.vue 3 个既有 warning 为历史 any）。
- `node scripts/frontend_runs_virtual_round4.mjs --phase=checks --base=http://127.0.0.1:18877 ...` → **39/39 PASS**（11:47:43–11:49:14 独立 clean 运行；11:55:57–12:01:45 after 内嵌 --assert 再次 39/39）。覆盖：5000 多批加载到达（49×100/批，22.5s，mock 25ms/次）、diag snapshot 形状/keys/visible/rowHeights、DOM 行 16/nodes 725、滚动 20 帧 0 空白/0 重复/0 重叠、底部末行可见、滚动到 4999、展开 175px 面板/下一行 gap 8px/无重叠/滚走再回保持/折叠、搜索竞态 latest-wins、轻量 loading 不闪整页、错误重试、键盘 Arrow/End/Home/Enter→详情→Esc 焦点回 `.hrow`、移动端无横向溢出、状态/类型筛选结果正确。
- 关键实测（median，n=5；详情/全样本见 compare JSON）：见 `docs/audit/frontend-perf-round4-comparison.md` §2/§3/§4。

## 5. 时间线 / 中断与修复（如实记录）

- 10:31 首次 baseline 中止：旧 UI `runs-1000-loadmore` 9 批（Playwright 指针点击）曾 15.3s/样本 → 49 批到 5000 不可行（按任务书“5000 不能单页超限”需多批）。日志 `data/_testtmp/perf-r4-runs-baseline-aborted-cargo.log`。
- 10:39 baseline 因 cargo 并行被中止（lead 要求等 cargo idle）；10:41:14 确认 idle、10:41:55 重跑（主轮 10:41:55–10:51:46）。
- **10:44 发现 mock cursor 非法**：最初 mock 返回 `c:<offset>`；前端 `normalizeListQuery` 校验 v1 base64url JSON + 指纹指纹后丢弃非法 cursor → loadMore 第二请求不带 cursor、旧前端报「游标未前进」，`runs-1000-loadmore`/`runs-mobile-500` 实际只 loaded=100。10:33 起已把 mock 改为 `makeRunsAllCursor`（`{v:1, endpoint:'runs-all', sort:'started_at', order:'desc', fp: fnv1a64(fingerprintFields), key:[offset]}` 的 base64url）；**11:49:27–11:52:03 重跑两场景并 merge 进 baseline JSON**（`baseline_fix` 字段），2026-12-17 11:52 完成。**早先 15.3s/9 批数字是非法 cursor 的超时等待，不是性能数据，已作废**；真实基线为 9 批 total median 2641ms（样本 1947/1885/2327/5348/4717ms）。原始 baseline 日志 `data/_testtmp/perf-r4-runs-baseline.log` 保留作废记录。
- 10:52–11:33 期间 QA 被 lead 多次重建（v4 索引迁移等）；baseline-fix 用 18880 旧 dist 反代 18877 最终 v4 后端；主轮 baseline 用旧 round3 后端；mock 列表数据不依赖后端差异。
- 11:44 lead 在 Runs.vue `close()` 加焦点兜底 + 重新 build → `index-CL5yjbTK.js`（sha `00650f77…`）；我们的 checks 首跑 38/39 的 `keyboard-escape` 失败根因**不是**虚拟列表：checks 对 mock 行 id=100000 点 table 行 → 真实 QA `/api/runs/100000` 对不存在 id 返回 **200 `{events:[],run:null,tables:[]}`** → Runs 模板 `detail.run.started_at` 空指针 TypeError（pageerror），整页崩→焦点丢；`.hd-sheet`（view/chain 行）路径单独验证 Esc 回焦正常。harness 为 mock 行提供合法 detail 后 39/39（保留 lead 的 close() 兜底）。该 200-null-run 空指针是既有边界（非虚拟化引入，本轮未改产品逻辑）。
- `runs-5000` 采用**明确标注的非契约单页 mock 夹具**（单页返回 5000，仅用于已加载 5000 状态 DOM/滚动/搜索/筛选对比）；真实契约分页对比用 `runs-1000-loadmore`（limit=100≤200 ×10 批到 1000）与 `runs-mobile-500`（×5 到 500）。lead 已同意此设计。
- 并发：main baseline 10:41:55–10:51:46（cargo idle before 10:41:14 / after 10:51:46，无 msedge，perf-jank 已 done）；baseline-fix 11:49:27–11:52:03（cargo idle 11:49:26，无并行浏览器）；after 11:55:57–12:01:45（start 前检查 quiet、无 cargo/其它浏览器；perf-jank 已暂停）。after 后 perf-jank 开始 Jobs/JobForm after（我们不并行）。
- checks 期间偶有并行（11:44:51 首跑与 lead 自身 checks/cargo 重合）导致 lead 侧 3 项 timing 失败；11:47:43 与 11:55:57 的干净运行均为 39/39；after JSON `source=clean/true`、`served_stable=true`。

## 6. 目标达成（如实）

| 目标 | 结果 | 关键绝对数（median） |
|---|---|---|
| DOM 不随已加载条数线性增长；5000 无全量 DOM | **达成** | 5000 加载时 DOM rows 5000→16；nodes 117,352→725（-99.4%）；1000 加载时 nodes 23,708→725；heap 5000 67.1→15.9MB |
| 快速滚动无空白/重叠/重复 | **达成**（有 338ms 帧间隔 caveat） | 5000：20 帧 blank 0、dup 0、overlap 0；rAF 最大间隔 2877.9→338.3ms（-88.2%）；可视行 11；滚动 DOM nodes 峰值 117,352→963 |
| 搜索交互 INP 代理 median≤200ms / P95≤500ms | **未达成** | after 桌面：runs-100 720/1304ms、runs-1000 560/1096ms、runs-5000 592/696ms；mobile 160/672ms（仅 mobile median 达标）；baseline 1176/600/728/208ms |
| 搜索期间无单次 >200ms LongTask | **partial** | search LTmax median 0/0/0/0ms；worst 149/209/112/161ms（runs-1000 1/5=209ms >200；4/5=0） |
| 行内展开（动态高度、不重叠、滚走再回保持） | **达成**（after 新功能，baseline 无） | 展开 median 800ms（460–1233）；面板 175px/行总高 185px/下一行 gap 8px；5/5 滚走再回保持；折叠正常 |
| 状态/类型筛选 | **改善** | 5000：status 2572→954ms（-62.9%）；kind 983→703ms（-28.5%）；全样本 LT max 4353→930ms（-78.6%） |
| 真实契约加载更多 | **DOM 有界，毫秒改善有限** | 1000：rows 1000→16；load-more 总时 2641→2397ms（-9.2%）；单批 215→227ms；mobile-500 load-more 2207→699ms（-68.3%）；load 2144→2408ms（+12.3%，噪声级，不下回归结论） |
| 搜索 e2e（含防抖+API，非 INP） | 改善 | 3661→2157ms；2345→1426ms；2497→2011ms；1572→1171ms（-19.5%～-41.1%） |

### 未覆盖 / 次要说明

- **排序**：Runs 同步历史当前没有客户端排序控件（服务端固定 started_at DESC，cursor 与排序绑定）；本次未改排序语义，故“排序后滚动/选中”无对应 UI 可测；选中/展开按 `historyKey`/`expandedKey` 保存，滚动、加载更多、滚出再回均保持（checks 覆盖展开保持；选中态以 `.is-active` + `activeKey` 保持）。
- **长时间滚动内存**：只做了 20 帧快速滚动前后的短时 heap 采样（5000：baseline 66.1→74.6MB Δ+8.5MB；after 14.8→16.4MB Δ+1.6MB；样本结束 67.06→15.91MB）；**不是**长时间 soak / 泄漏证明。组件卸载清理（ResizeObserver.disconnect、window 钩子删除、debounce 定时器、AbortController、旧响应不写状态）由单测 + checks 覆盖。
- **屏幕阅读器**：`.hrow` 保留 native button + `aria-label`（带第 n/N 条）、`aria-posinset/aria-setsize`；分组/列表/区域 role；展开按钮 `aria-expanded/aria-controls`；轻量 pending `role=status aria-live=polite`；未做真实 NVDA/VoiceOver 人工走查（自动化只断言属性/焦点）。
- **`runs-1000-loadmore` / `runs-5000` 的 load 时间**：runs-1000 load 2144→2408ms（+12.3%）是样本噪声范围（旧基线来自 baseline-fix 轮，新后端/缓存不同），不据此下回归结论；runs-5000 load 是单页夹具。

### 为什么搜索 INP 仍超目标（trace 级）

- 5000 已加载时行 DOM 仅 16 行/725 nodes、search LongTask median 0（worst 112ms）→ **不是行数量**。
- after trace（首个 measured 样本）：runs-100 search 阶段 9 个 LongTask（trace max 286.9ms）；script_self 109.98ms、style_layout 194.77ms、gc 104.22ms；runs-1000 search script_self 20.8ms、style_layout 293.71ms；runs-5000 search script_self 20.8ms、style_layout 132.8ms；runs-mobile search 0 LongTask。
- Event Timing duration = inputDelay + processing + presentation；headless + `--disable-gpu` 的软件光栅化放大 presentation；键入 6 字符（35ms/字符）期间整个 Runs 视图响应式更新（Vue 调度 + 布局 + GC）是残余主因；trace 中 JS self 只占小头，**未归因 JS 的 LongTask（layout/style/合成/GC）**占主要部分。
- 下一步（本轮未做，避免扩大改动面）：把搜索输入状态从整页响应式树拆出（独立输入子组件/非响应式 input + 只更新轻量 pending），防抖前避免整页 render；再测 INP 目标。

## 7. 复跑命令

```bash
# baseline（旧 dist 快照 18880 静态 + 反代 18877；重新生成时若 mock cursor 修复后应直接 1000/500）
node scripts/frontend_runs_virtual_round4.mjs --phase=baseline --base=http://127.0.0.1:18880 --runs=5 --warmup=1 \
  --out=docs/audit/round4/frontend-runs-virtual-round4-baseline.json --traces=docs/audit/round4/traces
# after（最终 build + 最终 QA；含 39 checks）
node scripts/frontend_runs_virtual_round4.mjs --phase=after --base=http://127.0.0.1:18877 --runs=5 --warmup=1 --assert \
  --out=docs/audit/frontend-runs-virtual-round4-after.json --traces=docs/audit/frontend-perf-round4-traces/runs-after
# 独立功能 checks
node scripts/frontend_runs_virtual_round4.mjs --phase=checks --base=http://127.0.0.1:18877 \
  --out=docs/audit/round4/frontend-runs-virtual-round4-checks.json
# 对比报告
node scripts/frontend_runs_virtual_compare_round4.mjs
# 单测
cd web && npx vitest run src/lib/__tests__/virtualList.test.ts src/lib/__tests__/runsHistoryView.test.ts \
  src/views/__tests__/useRunsHistory.test.ts src/components/runs/__tests__/RunsHistoryVirtualList.test.ts
```

> 提示：baseline 运行需旧 dist 快照（仓外 `data2x_r4_baseline_dist` / 18880）；当前 QA 18877 已是最终 build，不再用于 baseline。mock 25ms 延迟是脚本常量 `DELAY=25`。
