# Round 7 R7-01 + R7-04（Jobs IME 正确性 + Jobs B INP 真因整改/如实）notes — pagination-web

任务：`task-21`；任务书 `DATA2X_Round7_前端整改审查任务书.md` §2 R7-01/R7-04、§4、§5、§6。基线 `origin/main=e0afd83`（Round6 code `04e9ced`；旧 dist 快照 `data/_testtmp/r7-baseline-dist` = `index-BDKH8P8M.js` sha `e08dcdeb7427…`；Round6 evidence 在 `docs/audit/frontend-jobs-*round6*`）。本轮保留 Round6 虚拟化/accumulator/搜索隔离/行子组件/v-memo；未改后端/数据量/debounce/阈值/ARIA/无障碍；不自行 build/commit/重启 QA（lead 统一）；新 round7 harness 保留旧 round6 文件。

## 1. R7-01：Jobs 搜索框中文 IME composition 修复

### 1.1 根因（旧 `JobsSearchBox.vue` 缺 composing 处理）
- `onInput` 每次都 `emit('input', raw)` → 组合中间态拼音立即写父级 `qInput`，`useJobsListModel` 的 240ms watcher 启动 debounce → 组合未结束就请求 `keyword=tongbu` 并写 URL `q=tongbu`。
- `onKeydown` 对 Enter 无条件 `emit('commit')`、Escape 无条件清空 + emit clear，且 `preventDefault()` 阻断浏览器 IME 默认行为：真实 Chromium 中组合态按 Enter 无法确认候选、Escape 无法取消候选，反而提前提交中间态/清空搜索。
- 组件没有 `compositionstart/update/end` 监听，没有 `isComposing`/`keyCode===229` guard；props 回填在聚焦编辑/组合中也可能覆盖本地值。

### 1.2 修复（`web/src/components/jobs/JobsSearchBox.vue`）
- 状态：`composing`（ref）、`focused`、`pendingCompositionEnd{value,at}`、`lastEmittedText`（初始 = 已应用 `props.value`）。
- `compositionstart`：`composing=true`、清 pending、**不 emit**；`compositionupdate` / 组合态 `input`：仅同步本地 `text`，不 emit（`ev.isComposing` 也 guard）。
- `compositionend`：`composing=false`；读取 `target.value` 作为最终文本；`pendingCompositionEnd={value,at:Date.now()}`；**仅当 final !== lastEmittedText 才 emit('input', final) 一次**。浏览器可能在 compositionend 后再发一次最终 input（Chrome/Safari 顺序差异）：`onInput` 在 120ms 短窗口内匹配 pending 同值 → 消费且不再 emit；否则清 pending 正常 emit。重复 compositionend/同值不重复应用。
- `keydown`：`composing || ev.isComposing || ev.keyCode===229` → 直接 `return`（**不 preventDefault**、不阻断 IME 候选确认/取消、不 commit/clear）；普通 Enter → preventDefault + commit；普通 Escape → preventDefault + 清空本地 + emit clear。
- `clear` 按钮：清本地/pending/lastEmitted 并 emit clear（保留）。
- props watch：`composing` 或 `focused`（正在编辑）时不覆盖本地值；失焦后（reset 点击先 blur）或 URL 回填/外部清空时同步 `text` + `lastEmittedText`（空值直接同步；尾随空格 apply trim 不抹掉输入）；`lastEmittedText` 防重复。
- Enter/Escape 后正常 commit/clear、240ms debounce、URL/cursor/Abort/失败保留/锚点焦点/父子组语义全部未改。

### 1.3 单测（`web/src/components/jobs/__tests__/JobsSearchBox.test.ts`，6/6 passed）
- Round6 2 条普通输入/clear/props 保留；R7 新增 4 条：① composition 中间态不 emit、compositionend 只 emit 一次、随后最终 input 不重复、之后普通输入照常；② 组合态 Enter/Escape 不 commit/clear/不 preventDefault（keyCode229/isComposing/flag 三路 guard）；③ compositionend 后普通 Enter 提交、普通 Escape/clear 正常；④ 外部 props 回填/reset 不覆盖聚焦编辑（含组合中）本地值/焦点；失焦后才同步，reset 清空。
- 测试用真实 DOM KeyboardEvent（isComposing/keyCode 定义）+ composition 事件序列；不只 `setValue`。

### 1.4 真实 Chromium IME E2E（`scripts/frontend_jobs_ime_round7.mjs`）
- 真实浏览器 headless Edge + CDP `Input.imeSetComposition`（真实 compositionstart/update/end + input）+ `Input.insertText` 提交最终中文 `同步`；`page.keyboard.press('Enter'/'Escape')` 真实键盘；页面捕获原始 composition/beforeinput/input/keydown/keyup/focus/click 事件日志、fetch `/api/jobs/groups`（keyword/时间）、输入值、URL、clear 按钮；真实 QA 18877 只读（无写请求）。
- **Baseline（旧 dist BDKH8P8M；`docs/audit/frontend-jobs-ime-round7-baseline.json`，13/21 checks passed，8 failed，exit 0 allow-fail）**：
  - Case A（组合中间态 + 最终只一次）：**组合中已发 `keyword=tongbu` 请求/URL `?q=tongbu`** → `no_query_during_composition=false`；其它 final 侧 8 项通过（旧代码最终文本1次/URL正确）。
  - Case B（组合态 Escape）：**旧代码阻断取消候选** → 无 compositionend、输入被清空、URL q 丢失 `/jobs`、发无 keyword 请求（4 项全失败）。
  - Case C（组合态 Enter）：**旧代码阻断 IME 确认** → 无 compositionend、立即 `keyword=tongbu`/URL `q=tongbu`（`composition_end_after_enter/no_stale_intermediate_query/no_premature_request_before_compositionend` 失败）。
  - Case D 普通 clear/backfill/reset：4/4 通过。
- **After（build `d93c3e95…` / `index-rDJHpseP.js` sha `61aa440df863`；`docs/audit/frontend-jobs-ime-round7-after.json`）**：**22/22 checks passed，0 failed，exit 0**（00:26:06–00:26:37，QA 18877，head clean/stable）。Case A 9/9（组合中 0 请求、最终同步只 1 请求、URL q=同步、普通 Enter 2ms 立即提交）、Case B **4/4**（组合态 Escape 真实 plain-Event input('') 恢复「同步」/URL 保留/无 clear/无请求）、Case C 5/5（组合态 Enter 真实 IME 确认只一次/无提前请求/URL 与最终文本一致）、Case D 4/4（clear/backfill/reset）。**IME baseline（旧 dist BDKH8P8M+静态快照+只读 API 代理，同版脚本）**：13/21 checks passed，8 failed（Case A 8/9、Case B 0/4、Case C 1/4、Case D 4/4；保留全部原始事件日志）。不删 baseline 失败样本；headless 真实 IME 不等同 Android/iOS 系统输入法/物理触屏；未验证项如实标注。
- **第一次 after（build 197e9bf / index-C9WTqjmB）实测 18/21**：Case A 9/9、Case D 4/4；Case B 2/4、Case C 3/4。发现真实 Chromium/CDP 两种事件顺序差异（不是旧缺陷复现）：① 组合态 Escape 取消候选**不发 compositionend**，只发非组合 `input`（value 清空）——旧修复后 URL 已保留/无 clear 请求，但输入框本地被清空、composing 标志未复位；② 组合态 Enter 确认**只发 `isComposing=false` 的 `beforeinput`**（不发 compositionend/input）——旧修复后已无提前 tongbu 请求，但 composing 标志卡住、最终文本未应用。
- **追加产品 fallback（`JobsSearchBox.vue`）**：`preCompositionText` 记录组合前本地文本；`onBeforeInput` 在组合态收到明确 `isComposing=false` beforeinput 时退出组合态、按最终文本 emit 一次（pending/lastEmitted 去重）；`onInput` 在组合态收到明确 `isComposing=false` input 时：若 `value===''` 且有 `preCompositionText` → 视为浏览器取消组合，恢复原文本、不 emit/不 clear；否则视为最终提交流程 emit 一次；`onFocusOut`/`onClear` 复位 composing；未提供 `isComposing` 的合成 input 保持组合态（单测 `setValue` 兼容）。单测 **7/7**（新增浏览器顺序差异：非组合 beforeinput/input 只 emit 一次；Escape 仅清 composition 恢复原值且不 clear；后续普通输入恢复可用）。
- **脚本同步**（不放宽语义）：Case B 接受 `compositionend` 或 Escape 后非组合 input 任一作为浏览器取消组合证据（仍要求 input 保留、URL q 保留、无 clear 请求）；Case C 接受 `compositionend` 或 Enter 后非组合 beforeinput 任一作为最终化事件（仍要求无 fetch 早于最终化；旧 dist 仍 fail）。**最终 after 待 build `ba956629…`（index-BV_qQn_O.js）重跑；baseline 旧 dist 用同版脚本在旧静态快照+只读 API 代理上重跑**（18886 是纯静态无 API，直接跑会 waitReady timeout；该失败尝试保留在 `docs/audit/frontend-jobs-ime-round7-baseline-attempt-18886-static-only-timeout.json`，不作最终 baseline）。

## 2. R7-04：Jobs B 五类 INP 根因 / 真实达标或如实

### 2.1 Round6 原始数据逐交互（after R7 baseline 之前的最新 full n=20×5；`docs/audit/frontend-jobs-inp-round6-after.json`）
共同：**processing median 0.3–1.0ms、inputDelay 0.7–3.3ms、accumulator append 0.3–0.6ms、post-parse→first mutation 4.7–16.7ms、trace 主线程 script 28–278ms；presentation median 263–729ms、LongTask 284–415ms（name=self，等待）、VizCompositorThread top RunTask 1137ms（default trace）**。逐项：
- **load-more**（INP med/P95/max 608/1392/1392，n_valid 19/20；onINP 608；e2e 1368.9；LT 364；API 119.7；debounce —）：鼠标点击 button；同步 handler 仅设 loadingMore/状态 → processing ~1ms；主线程 append 50 只 0.6ms、mutations 单批 4.7ms；API headers 119.7ms / body 1.5ms / JSON 0.5ms。**主成本：点击后 presentation 604.5ms**（加载态/按钮/pager 小范围更新却等软件合成帧）；`load-more` 的 EventTiming 在 presentation 很长时 entry 交付 >900ms 导致 1 个 invalid（R7 harness 用 quiescence+补采修正，不是交互失效）。trace script 28ms、style/layout/paint ~13ms，Viz top RunTask 1137ms（default）→ flat 137 / lite 57。
- **search**（INP 360/1056/1480；onINP 324；e2e 1126；LT 396；deb 242.6；API 22.7）：R6 搜索输入已拆轻量子组件，每键只更新自身；**主成本在 debounce 之后的 applySearch→clearLoadedState/reload→virtual list 卸载→builder→重新挂载/present**，以及 presentation 263.3ms；processing 0.3ms；无全 jobs 扫描/entries 展开（`entries/jview/pagedEntries` 模板不读；`filteredChains` 只遍历 chains/jobById；`sourceOptions` 只 conns/sourceCounts）。
- **status-filter**（INP 648/1184/1288；onINP 648 n=14/20；e2e 1367.2；LT 389；API 199.4）：真实 mouse click 原生 `<select>` 打开 + ArrowDown/Enter；value 20/20 all→enabled 且有效 interactionId；click/keyboard interaction 的 presentation 597.4ms（原生 select popup + 软件合成），随后 change→reload/remount（processing 0.4ms、API 199ms）。**主成本：presentation + 一次状态切换重挂**。
- **reset**（INP 720/1088/1376；onINP 720；e2e 1232.2；LT 284；API 114.3）：URL 预置 `q=Mock&status=enabled` 筛选态，鼠标点击 `.reset-btn`；handler 同步 resetFilters→清空旧列表/卸载→reload→重新挂载；processing 1.0ms、append 0.4ms、mutations 15.7ms；presentation 729ms（矩阵中 default 952 → flat 280 / lite 232）。**主成本：presentation + 重挂/重测**。
- **rapid-repeated-input**（INP 424/912/1264；onINP 424；e2e 1072；LT 415；deb 243；API 24.1；ids 5–7/样本）：连续键入/退格/再键入；输入隔离后每键 processing 0.3ms；debounce 合并后同 search 的 reload/remount；presentation 286.3ms；偶发多请求时 Abort/旧响应保护有效。
- **computed/scan 排查结论**：模板不读取 `entries/pagedEntries/jobs/jview`（仅兼容测试）；每次 reload 新 builder 从空 append 当前页 50 条（不扫旧历史/不复制全量 entries）；`accumulator.append` incoming 50（existingScanned=0 正常路径）；`sourceOptions` 只遍历 conns+sourceCounts；`filteredChains` 依赖 jobById 增量；行子组件 ctx 稳定 + v-memo；**无全 jobs 扫描/全 entries 复制/大量 row context 重建**。主线程总成本（script 28–278ms）远小于 presentation 263–729ms；Round7 的 `rendererTier` 系统修复针对真因。

### 2.2 Round7 presentation-cost 实验矩阵（诊断，小样本 n=3/cell；旧 QA dist BDKH8P8M；仅查询参数/addStyleTag，无源码改动）
证据：`docs/audit/frontend-jobs-presentation-round7.json` + `docs/audit/frontend-jobs-presentation-round7-traces/`（原始 gz；临时探针 `data/_testtmp/r7-presentation-matrix.mjs`）。**n=3 仅定位成本；e2e 字段因探针 bug 已剔除；绝对 INP 受帧波动（default 1272/952 vs R6 after 608/720），同轮相对对比是信号。**

| variant | load-more INP med | reset INP med | load-more trace Viz top RunTask | main script/layout/paint |
|---|---:|---:|---:|---|
| default（glass 生效） | 1272 | 952 | **1137ms** | 321 / 2 / 2 |
| `?flat=1`（App 既有 glass 降级） | **224** | **280** | **137ms** | 34 / 2 / 3 |
| `?lite=1`（flat + 去阴影/动画） | **208** | **232** | **57ms** | 34 / 3 / 5 |
| addStyleTag backdrop-filter:none（挂载后） | 368 | 848 | 617ms | 34 / 2 / 3 |
| transition+animation:none | 1400 | 672 | 793ms | 42 / 3 / 3 |
| box-shadow/text-shadow/filter:none | 1208 | 1160 | — | — |
| Jobs 容器 contain: layout/style/paint + translateZ(0) | 1608 | 1232 | — | — |
| flat + transition/animation:none | 208 | 352 | — | — |

**结论**：**App-shell glass `backdrop-filter`（含 glass 伪元素/背景层）在 SwiftShader/软件合成下每帧重采样是 presentation 的绝对主因**：flat 把 load-more/reset INP 降 ~5–6×、Viz top RunTask 降 1137→137（−88%）；lite →57ms（−95%）；只关 transition/animation、shadow/filter、Jobs containment 均无益；挂载后注入 backdrop-filter:none 只部分有效（伪元素/glass 背景层仍在）。Jobs-scoped 无法消除 App shell 全局 chrome；**采用 app 级“明确软件渲染器自动降级”真实系统修复（不依赖 webdriver/headless/UA，真实软件 GPU 用户同样受益；真实 GPU 保持 glass）**。即使 flat/lite 小样本 median 仍 208–280、LT 204–341ms >200，R7 after full n=20 可能仍不达标 → 如实 NOT_MET。

### 2.3 系统修复：`web/src/lib/rendererTier.ts` + `web/src/main.ts`
- `classifyRenderer(renderer)` / `matchSoftwareRenderer`：仅明确 `SwiftShader`、`llvmpipe`、`softpipe`、`Software Rasterizer`、`Microsoft Basic Render Driver`/`Basic Render Driver`、`Software` 词边界 → true；Intel/NVIDIA/AMD/Apple/ANGLE D3D11/Adreno/空/异常/未知 → false（保守）。
- `pickSoftwareFallback()`：创建 1×1 canvas，尝试 webgl2/webgl，优先 `WEBGL_debug_renderer_info.UNMASKED_RENDERER_WEBGL`，否则 `gl.RENDERER`；释放 `WEBGL_lose_context`；异常/无 WebGL → software:false（不阻塞启动）。
- `decideRenderTier` / `applyRenderTier`（主挂载前调用）：
  - 软件渲染且未被 `?flat=0`/`?lite=0` 强制关 → 自动加 `flat` + `lite`（复用 `glass.css` 既有降级规则；无新 CSS）；`fallbackApplied=true`；
  - 真实 GPU：保持 Apple glass（默认无 class）；`?flat=1`、`?lite=1`、localStorage `d2x.flat=1`、高像素≥5000px 自动 `lite` 语义保持；`?flat=0`/`?lite=0` 可强制关（软件自动降级在任一为 0 时整体不自动应用；高像素 lite 仍受 `?lite=0` 关）；
  - `window.__D2X_RENDER_TIER__ = {software,source,renderer,matched,fallbackApplied,classes,flat,lite,reason}`。
  - Apple glass 规范：真实 GPU 正常 glass；surface/内容面不透明不变；无玻璃套玻璃；`glass.css` 不改；flat/lite 是既有 reduced-transparency/高像素降级路径；audit-infra 已确认内容面断言不受影响，将在 R7 报告标注“headless SwiftShader → 自动 flat/lite；真实 GPU glass 本轮未验证”。
- 单测 `web/src/lib/__tests__/rendererTier.test.ts` **10/10**：classifier 全档 + WebGL fake 探测 + apply/decide/强制开关/高像素/存储/空 renderer/诊断字段。
- 未改 `glass.css`/`App.vue`（现有 flat/lite 规则足够）；未改 JS 数据/阈值/断言/debounce。

### 2.4 Round7 INP harness（`scripts/frontend_jobs_inp_round7.mjs`；保留 round6 文件）
- 同 Round6 五类交互/真实 locator/mock 2000-flow（50/页 cursor）；**R7-05 新规则**：每交互目标 `n_valid≥20`；`--max-extra=6` 时按固定规则补采 attempts 直至 `valid≥N` 或 attempts≥N+6，**全部 invalid attempts 与 warmup 保留在 samples，不事后删除/挑选**；`n_requested=attempts≥20`；`completion{target_valid_met,attempts_used,max_attempts,top_up_rule}`；checks 加 `n_requested_ge_threshold`。
- EventTiming 交付等待改为 `waitEventQuiescence`（probe events 长度连续 280ms 稳定，最长 5s）+80ms，再记 actionEnd/e2e；修 R6 load-more 900ms 太短导致 entry 未交付被判 invalid（不修改真实 duration）。
- 每样本新增：`render_tier`/`html_classes`、`e2e_data_wall_ms`、`event_processing/presentation/input_delay_median_ms`、`event_interaction_entries`；summary 增加 processing/presentation/inputDelay、API headers/body/json、e2e_data、render_tier_counts/html_class_counts；保留全部原始 EventTiming entries、LongTask/LOAF、fetches、mutations、mock_requests、系统 CPU/load、trace 代表样本（独立，不计 n=20）。
- 默认 baseline `--static-dist=data/_testtmp/r7-baseline-dist`（BDKH8P8M sha E08DCDEB…）；after `--base=http://127.0.0.1:18877`（新 dist）。baseline 旧 dist 无 `__D2X_RENDER_TIER__`；after 预期 SwiftShader 自动 flat+lite（记录每样本 render tier）。
- 结果（after build 后补）：`docs/audit/frontend-jobs-inp-round7-baseline.json`、`...-after.json`、traces `docs/audit/frontend-jobs-inp-round7-traces/{baseline,after}/`。旧 `frontend_jobs_inp_round6.mjs` 及 R6 证据保留不删。

## 3. 测试 / 门禁（TEST GO 23:34 后）
- `npm run check`（web 全量 typecheck+lint）：**exit 0，0 errors，202 warnings**（rendererTier.ts no-useless-assignment 已修；无新增 warning 数量）。
- **69/69 unit tests passed**（5 files）：rendererTier 10、JobsSearchBox 6、JobsVirtualList 9、jobsVirtualList 18、useJobsListModel 26。
- 真实 IME baseline：旧 dist **13/21**（8 预期失败）；after 待 build。
- 旧 Jobs E2E（virtual/cursor/behavior）在 R7 after build 后需回归（R7 E2E GO；lead 安排）。

## 4. 待办（build 后更新）
- ~~lead build / IME / R7 INP~~ 已完成（见下）。
- 旧 Jobs E2E 回归（R7 E2E GO 后；lead 安排）；notes/最终证据补充 after 数字（本节已补）。
- 未验证：真实 GPU glass（本轮 SwiftShader；auto fallback 仅软件渲染路径）、Android/iOS 系统 IME/物理触屏、Safari/Firefox、RUM/生产。

## 4.1 Round7 旧 Jobs E2E 回归（R7 E2E GO；clean head `d93c3e95…` / served `index-rDJHpseP.js` sha 61aa440df863… / QA 18877；均 exit0、clean/stable、served_matches_local=true；新 Round7 文件，未覆盖 Round6）
- ① `docs/audit/frontend-jobs-virtual-round7-final.json`：**25/25 passed**，0 failed，422.1s（00:45:10–00:52:13），warnings=[]；MOCK-V01–V17/B01–B03/REAL-V01–V04/GLOBAL-1 全过（软件渲染 flat+lite 下虚拟化/append 诊断/锚点/reveal/End/pin/失焦回收/focus fallback/编辑/删除/启停/运行目标/500-child 大组均正常）。log `data/_testtmp/r7-e2e-virtual.log`。
- ② `docs/audit/frontend-jobs-cursor-round7-final.json`：**16/16 passed**，0 failed，63.95s（00:45:07–00:46:11），warnings=[]；MOCK-01–10/REAL-01–05/GLOBAL-1 全过。log `data/_testtmp/r7-e2e-cursor.log`。
- ③ `docs/audit/frontend-behavior-round7-final.json`：**72/72 passed**（legacy 69 + audit 3），0 failed，exit0；warnings 2 非失败（移动端 drawer `/api/diag/jank` canceled；`qa-doris-mv-list` 白名单未命中）；http responses=429,4xx=18,5xx=6,allowlisted=24,failed=0,requestfailed_failed=0,canceled=8,console_unexpected=0。log `data/_testtmp/r7-e2e-behavior.log`。
- ④ `frontend_pagination_round3.mjs` 按 lead 安排由 root 跑，本 agent 未跑。旧 Round6 文件/证据保留。

## 5. R7 INP baseline / after（`frontend_jobs_inp_round7.mjs`；clean head `d93c3e95…`）
- **Baseline**（旧 dist `index-BDKH8P8M.js` sha e08dcdeb7427，静态快照 r7-baseline-dist + 全 API mock；`docs/audit/frontend-jobs-inp-round7-baseline.json`，exit 0，471.8s，load CPU 21.5%，warnings=[]）：n_valid 20/20 每交互（attempts：load-more 21、search 20、status 21、reset 23、rapid 20；全部 invalid/warmup 保留）；`render_tier_counts={"unknown":20}`（旧 dist 无该字段）。**0/5 PASS（NOT_MET）**：
  - load-more 644/760/824（med/P95/max），onINP 648，e2e 1323，LTmax 213，proc 1.0/pres 640.5
  - search 468/896/976，onINP 468，e2e 1637，deb 243.4，api 25.8，LTmax 428，proc 0.3/pres 238.9
  - status 464/960/1360，onINP 456，e2e 1413，api 151.9，LTmax 274，proc 0.4/pres 450.5
  - reset 500/1000/1008，onINP 500，e2e 1278，api 129.4，LTmax 319，proc 1.0/pres 495.6
  - rapid 336/1120/1600，onINP 336，e2e 1569，deb 242.7，api 24.3，LTmax 230，proc 0.35/pres 263.1
- **After**（QA 18877 `index-rDJHpseP.js` sha 61aa440df863，head `d93c3e95…` clean/stable，`docs/audit/frontend-jobs-inp-round7-after.json`，exit 0，412.7s，load CPU 23%，warnings=[]）：n_valid 20/20 每交互、attempts 全部 20；**每交互 20/20 样本 `render_tier={software:true, classes:['flat','lite'], fallbackApplied:true, source:'webgl-debug-renderer-info', renderer:'…SwiftShader…'}` / `html.className='flat lite'`**（软件渲染自动降级真实生效）。**JOBS-B-INP = NOT_MET（2/5 PASS）**：

| interaction | n_valid/attempts | INP med/P95/max | onINP med/P95 | e2e med/P95 | deb med | API med | LongTask max/P95 | proc/pres med | verdict |
|---|---|---|---|---|---|---|---|---|---|
| load-more | 20/20 | **48 / 192 / 240** | 48 / 192 | 687 / 1612 | — | 16.8 | **159** / 79 | 1.0 / 44.7 | **PASS** |
| search | 20/20 | **80 / 488 / 560** | 80 / 488 | 1046 / 2408 | 242.7 | 22.8 | **486** / 379 | 0.3 / 43.1 | NOT_MET（仅 LT） |
| status-filter | 20/20 | **172 / 352 / 408** | 172 / 352 | 1285 / 2031 | — | 179.8 | **382** / 211 | 0.4 / 21.8 | NOT_MET（仅 LT） |
| reset | 20/20 | **48 / 192 / 208** | 48 / 192 | 652 / 1174 | — | 25.0 | **169** / 159 | 0.9 / 44.2 | **PASS** |
| rapid | 20/20 | **108 / 312 / 504** | 108 / 312 | 1012 / 1772 | 242.8 | 26.1 | **401** / 273 | 0.3 / 39.7 | NOT_MET（仅 LT） |

- **Baseline→After**：INP median 644→48（−92.5%）、468→80（−82.9%）、464→172（−62.9%）、500→48（−90.4%）、336→108（−67.9%）；load-more/reset 全项 PASS；search/status/rapid 的 median/P95/onINP/n_valid/交互覆盖全部达标，**唯一未过项为 LongTask max≤200**（偶发 382–486ms）。**App-shell glass/backdrop-filter SwiftShader 根因修复有效且可复现**；G1 目标仍未全达成，如实 NOT_MET（2/5），不包装 PASS。
- **剩余 LongTask 归因**：measured high-LT samples：search #11/#13/#19（LT 379/326/486；#13 fetch 后 46ms 起 326ms；#19 有 486+251+265+209ms 多段）、status #7/#14（211/382；#14 select 交互期间 382ms）、rapid #3/#12（401/273；跨两次 fetch）——均为 `name=self`，起始在 action 窗口内。高 LT 样本系统 CPU 多数偏高（search 28.9/38.5%、status 31.8–34.8%、load-more warmup36.7）但 rapid high-LT CPU 反而 16–19% → 环境/GC/软件渲染偶发长任务 + reload/重挂期间主线程/paint 尖峰（after trace 代表样本 paint load-more 186ms、status 212ms；script 269/99ms）。flat+lite 已消掉 glass 重采样主因，但未完全消除偶发 >200ms LongTask；进一步需降 reload 重挂/大面积重绘/内存压力或 true GPU；当前窗口内未重跑挑选好样本，全部首次样本保留。
- **统计口径**：`inp_proxy_ms` = action 窗口内 interactionId>0 EventTiming max duration；`web_vitals_oninp_ms` = __d2xPerf snapshot onINP；`e2e_wall_ms` 含 EventTiming quiescence 等待（最多 5s），`e2e_data_wall_ms` 另记 action settle 后（不含 quiescence）；LongTask = 与 action 窗口 `[actionStart-25, actionEnd+120]` 重叠的 `longtask` entries 的 max；`load-more/reset/status/rapid` 的 warmup 样本在 samples 中保留但不计入 summary；所有 attempts（含 invalid）保留、`completion` 记录 top-up 规则。
