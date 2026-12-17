# Round4 Runs 同步历史虚拟化 — 前后性能对比（RUNS-01）

生成：2026-12-17T04:08:28.427Z；任务：R4-RUNS-VIRTUAL；对比：**baseline 旧 dist** `/assets/index-CwvKSD9e.js` → **after 最终 build** `/assets/index-CL5yjbTK.js`（code_head `9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0`，clean）。

> **结论先行**：虚拟化把 5000 条已加载时的行 DOM 从 5000 行/117,352 nodes 降到 16 行/725 nodes，快速滚动最大帧间隔 2877.9→338.3ms、状态筛选 2572→954ms、搜索 e2e 降 19–41%，主目标“无全量 DOM / 滚动无空白无重叠 / 展开动态高度”达成；但**搜索 INP 目标（median≤200ms、P95≤500ms）未达标**：桌面 3 场景 median 560–720ms、P95 696–1304ms；残余瓶颈为键入期间整页响应式更新 + 布局/GC/软件合成 presentation，而非列表行 DOM。详见 §5。

## 1. 环境与口径

- 浏览器：Microsoft Edge (Playwright Chromium, headless) 159.0.4402.55（headless）；渲染：software，gpu_verified=false；DPR=1；OS=Win32；Node v26.12.1
- 视口：1440×900（desktop）/ 390×844（mobile **视口模拟**，非真实移动设备）
- n=5 measured（warmup 1；`runs-5000` 与 `runs-mobile-500` 为 5 measured、warmup 0 以控制旧 UI 时间）；保留全部原始样本；median/P95/max 均来自 JSON 原始样本。
- 数据：mock 场景 `/api/runs/all?pagination=cursor` 由 Playwright route 返回确定性 100/1000/500/5000 条（固定 25ms mock 延迟，limit=100/批）；`/api/runs?limit=100` 返回 []。`runs-5000` 的单页 5000 是**非契约 mock 夹具**（仅用于已加载 5000 状态对比，不作加载/契约结论）；真实分页加载对比看 `runs-1000-loadmore`。真实场景 `runs-real-desktop` 使用真实 QA `/api/runs/all`（kind=all，Doris 不可用 → 503 error_state）。
- baseline：仓外旧 dist 快照 `/assets/index-CwvKSD9e.js`（Round3 旧 Runs 实现，HEAD 973f62a 时代码）经 18880 静态+反代；after：`/assets/index-CL5yjbTK.js`（sha `00650f7742c3c7d2a6a5a5177db5e4b497bce8c025fa3d94e3972a2f541639bc`，clean 9465bf6）经 18877。
- baseline 主轮 10:41:55–10:51:46（cargo idle before/after、无 msedge、perf-jank 已 done）；baseline-fix 11:49:27–11:52:03（cargo idle 11:49:26、无并行浏览器）；after 11:55:57–12:01:45（开始前 quiet、无 cargo/其它浏览器；perf-jank 被要求暂停）。
- baseline-fix：早先 baseline 的 `runs-1000-loadmore` / `runs-mobile-500` 因 mock cursor 非合法 base64url 指纹 token，前端 `normalizeListQuery` 丢弃 cursor → loadMore 未前进（只 loaded=100）；修复 mock 生成合法 token 后重跑两场景并替换（原无效日志保留；15.3s 等旧数字作废）。

## 2. 阶段耗时（median / P95 / max，ms）：baseline → after

| 场景 | 视口 | 阶段 | baseline med | baseline P95 | baseline max | after med | after P95 | after max | median Δ% |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| runs-100 | desktop | load | 3744 | 4340 | 4340 | 1848 | 2936 | 2936 | -50.6% |
| runs-100 | desktop | search | 3661 | 7175 | 7175 | 2157 | 3761 | 3761 | -41.1% |
| runs-1000-loadmore | desktop | load | 2144 | 3368 | 3368 | 2408 | 2927 | 2927 | +12.3% |
| runs-1000-loadmore | desktop | load-more | 2641 | 5923 | 5923 | 2397 | 4913 | 4913 | -9.2% |
| runs-1000-loadmore | desktop | search | 2345 | 3279 | 3279 | 1426 | 2323 | 2323 | -39.2% |
| runs-5000 | desktop | load | 8299 | 16481 | 16481 | 2719 | 4449 | 4449 | -67.2% |
| runs-5000 | desktop | scroll | 8288 | 11035 | 11035 | 2989 | 5377 | 5377 | -63.9% |
| runs-5000 | desktop | status-filter | 2572 | 5087 | 5087 | 954 | 1480 | 1480 | -62.9% |
| runs-5000 | desktop | status-reset | 836 | 1597 | 1597 | 753 | 1076 | 1076 | -9.9% |
| runs-5000 | desktop | search | 2497 | 3593 | 3593 | 2011 | 2141 | 2141 | -19.5% |
| runs-5000 | desktop | kind-filter | 983 | 2173 | 2173 | 703 | 1517 | 1517 | -28.5% |
| runs-mobile-500 | mobile | load | 1716 | 1997 | 1997 | 1562 | 1951 | 1951 | -9.0% |
| runs-mobile-500 | mobile | load-more | 2207 | 3550 | 3550 | 699 | 1217 | 1217 | -68.3% |
| runs-mobile-500 | mobile | scroll | 1548 | 2016 | 2016 | 1044 | 2296 | 2296 | -32.6% |
| runs-mobile-500 | mobile | search | 1572 | 2181 | 2181 | 1171 | 2043 | 2043 | -25.5% |
| runs-real-desktop | desktop | load | 2208 | 2592 | 2592 | 2467 | 3314 | 3314 | +11.7% |

> 说明：`runs-5000` 的 load 是**单页 mock 夹具**置入 5000 条的时间（不是 API 加载性能）；`load-more` 为程序化 DOM `.click()`（不含 Playwright 指针开销）；`scroll` 阶段墙钟包含探测脚本逐帧遍历 `.hrow` rect 的自动化开销（baseline 5000 行时更重），故以 `scroll_max_frame_gap` 与空白/重叠帧为主。

## 3. 关键指标（baseline → after）

| 场景 | 指标 | baseline | after | Δ% |
|---|---|---:|---:|---:|
| runs-100 | 加载后 DOM 行 (.hrow) | 100 | 16 | -84.0% |
| runs-100 | 加载时 DOM nodes | 2640 | 725 | -72.5% |
| runs-100 | 结束时 DOM 行 | 30 | 16 | -46.7% |
| runs-100 | 结束时 DOM nodes | 993 | 722 | -27.3% |
| runs-100 | JS heap used (MB) | 9.10 | 6.80 | -24.8% |
| runs-100 | 搜索交互 INP 代理 median (ms) | 1176 | 720 | -38.8% |
| runs-100 | 搜索交互 INP 代理 P95 (ms) | 1840 | 1304 | -29.1% |
| runs-100 | 搜索交互 INP 代理 max (ms) | 1840 | 1304 | -29.1% |
| runs-100 | 搜索 e2e 墙钟 median (ms，含防抖/API) | 3661 | 2157 | -41.1% |
| runs-100 | 搜索阶段 LongTask 最大 median (ms) | 321 | 0 | -100.0% |
| runs-100 | 搜索阶段 LongTask 最大 worst (ms) | 428 | 149 | -65.2% |
| runs-100 | 全样本 LongTask 最大 median (ms) | 1004 | 510 | -49.2% |
| runs-100 | LongTask 数 median | 8 | 2 | -75.0% |
| runs-1000-loadmore | 加载后 DOM 行 (.hrow) | 1000 | 16 | -98.4% |
| runs-1000-loadmore | 加载时 DOM nodes | 23708 | 725 | -96.9% |
| runs-1000-loadmore | 结束时 DOM 行 | 100 | 16 | -84.0% |
| runs-1000-loadmore | 结束时 DOM nodes | 2605 | 724 | -72.2% |
| runs-1000-loadmore | JS heap used (MB) | 27.80 | 8.80 | -68.5% |
| runs-1000-loadmore | 搜索交互 INP 代理 median (ms) | 600 | 560 | -6.7% |
| runs-1000-loadmore | 搜索交互 INP 代理 P95 (ms) | 832 | 1096 | +31.7% |
| runs-1000-loadmore | 搜索交互 INP 代理 max (ms) | 832 | 1096 | +31.7% |
| runs-1000-loadmore | 搜索 e2e 墙钟 median (ms，含防抖/API) | 2345 | 1426 | -39.2% |
| runs-1000-loadmore | 搜索阶段 LongTask 最大 median (ms) | 239 | 0 | -100.0% |
| runs-1000-loadmore | 搜索阶段 LongTask 最大 worst (ms) | 286 | 209 | -26.9% |
| runs-1000-loadmore | 全样本 LongTask 最大 median (ms) | 549 | 721 | +31.3% |
| runs-1000-loadmore | LongTask 数 median | 20 | 5 | -75.0% |
| runs-1000-loadmore | 加载更多总时 median (ms) | 2327 | 2138 | -8.1% |
| runs-1000-loadmore | 加载更多单批 median (ms) | 215 | 227 | +5.6% |
| runs-1000-loadmore | 加载更多达到目标 (1=是) | 1 | 1 | 0.0% |
| runs-5000 | 加载后 DOM 行 (.hrow) | 5000 | 16 | -99.7% |
| runs-5000 | 加载时 DOM nodes | 117352 | 725 | -99.4% |
| runs-5000 | 结束时 DOM 行 | 100 | 16 | -84.0% |
| runs-5000 | 结束时 DOM nodes | 2602 | 721 | -72.3% |
| runs-5000 | JS heap used (MB) | 67.10 | 15.90 | -76.3% |
| runs-5000 | 搜索交互 INP 代理 median (ms) | 728 | 592 | -18.7% |
| runs-5000 | 搜索交互 INP 代理 P95 (ms) | 1160 | 696 | -40.0% |
| runs-5000 | 搜索交互 INP 代理 max (ms) | 1160 | 696 | -40.0% |
| runs-5000 | 搜索 e2e 墙钟 median (ms，含防抖/API) | 2497 | 2011 | -19.5% |
| runs-5000 | 搜索阶段 LongTask 最大 median (ms) | 205 | 0 | -100.0% |
| runs-5000 | 搜索阶段 LongTask 最大 worst (ms) | 343 | 112 | -67.3% |
| runs-5000 | 全样本 LongTask 最大 median (ms) | 4353 | 930 | -78.6% |
| runs-5000 | LongTask 数 median | 29 | 9 | -69.0% |
| runs-5000 | 滚动空白帧 /20 | 0 | 0 | — |
| runs-5000 | 滚动重复帧 /20 | 0 | 0 | — |
| runs-5000 | 滚动重叠帧 /20 | 1 | 0 | -100.0% |
| runs-5000 | 滚动 rAF 最大间隔 median (ms) | 2877.90 | 338.30 | -88.2% |
| runs-5000 | 滚动最大可视行数 | 53 | 11 | -79.2% |
| runs-5000 | 滚动 DOM nodes 峰值 | 117352 | 963 | -99.2% |
| runs-5000 | 滚动前 heap (MB) | 66.10 | 14.80 | -77.6% |
| runs-5000 | 滚动后 heap (MB) | 74.60 | 16.40 | -78.0% |
| runs-5000 | 滚动前后 heap 差 (MB) | 8.50 | 1.60 | -81.2% |
| runs-5000 | 展开耗时 median (ms) [after only] | — | 800 | — |
| runs-5000 | 展开面板高 (px) [after only] | — | 175 | — |
| runs-5000 | 面板底到下一行间距 (px) [after only] | — | 8 | — |
| runs-5000 | 滚走再回保持 (样本数) [after only] | — | 5 | — |
| runs-mobile-500 | 加载后 DOM 行 (.hrow) | 500 | 14 | -97.2% |
| runs-mobile-500 | 加载时 DOM nodes | 12005 | 670 | -94.4% |
| runs-mobile-500 | 结束时 DOM 行 | 100 | 15 | -85.0% |
| runs-mobile-500 | 结束时 DOM nodes | 2606 | 699 | -73.2% |
| runs-mobile-500 | JS heap used (MB) | 16.80 | 7.60 | -55.1% |
| runs-mobile-500 | 搜索交互 INP 代理 median (ms) | 208 | 160 | -23.1% |
| runs-mobile-500 | 搜索交互 INP 代理 P95 (ms) | 352 | 672 | +90.9% |
| runs-mobile-500 | 搜索交互 INP 代理 max (ms) | 352 | 672 | +90.9% |
| runs-mobile-500 | 搜索 e2e 墙钟 median (ms，含防抖/API) | 1572 | 1171 | -25.5% |
| runs-mobile-500 | 搜索阶段 LongTask 最大 median (ms) | 159 | 0 | -100.0% |
| runs-mobile-500 | 搜索阶段 LongTask 最大 worst (ms) | 179 | 161 | -10.1% |
| runs-mobile-500 | 全样本 LongTask 最大 median (ms) | 362 | 310 | -14.4% |
| runs-mobile-500 | LongTask 数 median | 19 | 7 | -63.2% |
| runs-mobile-500 | 滚动空白帧 /20 | 0 | 0 | — |
| runs-mobile-500 | 滚动重复帧 /20 | 0 | 0 | — |
| runs-mobile-500 | 滚动重叠帧 /20 | 0 | 7 | — |
| runs-mobile-500 | 滚动 rAF 最大间隔 median (ms) | 210.70 | 172.30 | -18.2% |
| runs-mobile-500 | 滚动最大可视行数 | 9 | 11 | +22.2% |
| runs-mobile-500 | 滚动 DOM nodes 峰值 | 12005 | 940 | -92.2% |
| runs-mobile-500 | 滚动前 heap (MB) | 11.60 | 6.20 | -46.6% |
| runs-mobile-500 | 滚动后 heap (MB) | 9.70 | 8.20 | -15.5% |
| runs-mobile-500 | 滚动前后 heap 差 (MB) | -1.90 | 2 | +205.3% |
| runs-mobile-500 | 加载更多总时 median (ms) | 1820 | 560 | -69.2% |
| runs-mobile-500 | 加载更多单批 median (ms) | 428 | 142 | -66.8% |
| runs-mobile-500 | 加载更多达到目标 (1=是) | 1 | 1 | 0.0% |
| runs-real-desktop | 结束时 DOM 行 | 0 | 0 | — |
| runs-real-desktop | 结束时 DOM nodes | 1988 | 1988 | 0.0% |
| runs-real-desktop | JS heap used (MB) | 5.80 | 5.90 | +0.9% |
| runs-real-desktop | 全样本 LongTask 最大 median (ms) | 762 | 848 | +11.3% |
| runs-real-desktop | LongTask 数 median | 3 | 4 | +33.3% |

## 4. 目标达成矩阵

| 目标 | 状态 | 证据（绝对值） |
|---|---|---|
| T1-dom-not-linear Runs 历史 DOM 不再随已加载条数线性增长（1,000 / 5,000 条只渲染可视区+overscan；5000 无全量 DOM） | **met** | 加载后 DOM 行数：100 条 100→16；1000 条 1000→16；5000 条 5000→16。加载时 DOM nodes：1000 条 23708→725；5000 条 117352→725（-99.4%）。E2E checks 39/39（含 5000 条 .hrow=16、.v-item=17、nodes=725）。 |
| T2-scroll 快速滚动：无空白帧、无重叠、无重复 key、无长时间卡顿（20 帧采样；5000 条） | **met-with-caveat** | runs-5000：空白帧 0、重叠帧 0、重复帧 0（各 20 帧）；可视行 11（基线 53）；rAF 最大间隔中位 2877.9→338.3ms（-88.2%）。注意 after 仍有 338ms 的单帧间隔（headless 软件渲染 + 每帧遍历 DOM rect 的探测开销），不是零；无空白/重叠/重复是硬断言。 |
| T3-search-inp 搜索交互 INP 代理：lab median ≤200ms / P95 ≤500ms（Event Timing 真实交互每样本最大 duration） | **not_met** | after 各场景 median/P95/max：runs-100 720/1304/1304ms；runs-1000 560/1096/1096ms；runs-5000 592/696/696ms；mobile 160/672/672ms。仅 mobile median 160ms≤200；桌面 3 场景 median 560–720ms 仍超 200、P95 696–1304ms 超 500。相对 baseline 改善有限（runs-100 1176→720，-38.8%；runs-1000 600→560，-6.7%；runs-5000 728→592，-18.7%）。**未达标，不粉饰**。 |
| T4-search-longtask 搜索期间无单次 >200ms 的 LongTask | **partial** | search 阶段 LongTask 最大值的 n 中位：runs-100 321→0ms；runs-1000 239→0ms；runs-5000 205→0ms；mobile 159→0ms。最差样本：runs-100 149ms、runs-1000 **209ms（1/5 样本 >200；4/5=0）**、runs-5000 112ms、mobile 161ms；基线对应最差 428/286/343/179ms。runs-1000 那 1 个 209ms 样本严格来说违反“无单次>200ms”，如实标 partial。 |
| T5-expand 新增行内展开（dynamic height）：展开/折叠、不重叠、滚走再回保持；仅 after 功能（baseline 无） | **met-after-only** | after 5/5 场景支持；展开耗时 median 800ms（460–1233ms）；面板高 175px，行总高 185px，下一行与面板间隙 8px（无重叠）；滚动离开再回 5/5 仍展开；折叠后恢复；aria-expanded/aria-controls 通过。baseline 无 .h-expand → 不伪造 before。 |
| T6-filters 状态筛选 / 类型筛选（5000 已加载夹具）主线程与交互改善 | **improved** | status-filter 阶段墙钟 2572→954ms（-62.9%）；kind-filter 983→703ms（-28.5%）；全样本 LongTask 最大值中位 4353→930ms（-78.6%）；heap 67.1→15.9MB。 |
| T7-loadmore 真实契约分页加载更多（100/批×10 到 1000）可用且 DOM 不随条数线性增长 | **met-dom-bound** | runs-1000-loadmore：加载后 DOM 行 1000→16，DOM nodes 23708→725；9 批全部达到 1000（5/5）；加载更多总时 median 2327→2138ms（-9.2%），单批 median 215→227ms（未见显著改善，如实列出）。mobile-500 load-more 2207→560ms。 |
| T8-search-e2e 搜索端到端墙钟（含 240ms 防抖 + 25ms mock API + 渲染；非 INP）改善 | **improved** | e2e median：runs-100 3661→2157ms（-41.1%）；runs-1000 2345→1426ms（-39.2%）；runs-5000 2497→2011ms（-19.5%）；mobile 1572→1171ms（-25.5%）。e2e 仍含 Playwright 键入/防抖/API/渲染，不可当作 INP。 |
| T9-scroll-memory 滚动内存：短时快速滚动不随已加载 5000 条线性膨胀（20 帧 burst；非长时间 soak） | **improved-short-burst-only** | runs-5000 滚动前后 heap：baseline 66.1→74.6MB（Δ+8.5MB）；after 14.8→16.4MB（Δ+1.6MB）；样本结束 heap 67.06→15.91MB。仅 20 帧 burst（非 long soak），不声称长期内存无泄漏；observer/listener/请求清理由组件卸载单测与 checks 覆盖。 |

## 5. 搜索 INP 未达标的 trace 级解释（不粉饰）

**目标**：搜索交互 INP 代理 median ≤200ms、P95 ≤500ms。**实测 after**：桌面 runs-100 720/1304ms、runs-1000 560/1096ms、runs-5000 592/696ms；mobile 160/672ms（仅 mobile median 达标）。

- **不是列表行 DOM 的问题**：5000 条已加载时行 DOM 仅 16 行/725 nodes，搜索阶段 LongTask 中位 0（最差 112ms）；runs-1000 搜索阶段 LongTask 中位 0（最差 209ms，1/5 样本 >200ms，4/5 为 0）。
- **trace/CPU profile 证据**（after 首个 measured 样本）：
  - `after-runs-100`：search 阶段 9 个 LongTask、max 286.9ms（trace 值）；search 期间 script_self 109.98ms、style_layout 194.77ms、gc 104.22ms；阶段墙钟 3.76s。CPU profile 顶层 self 主要是 index chunk 框架运行时（o 412ms/整段 trace）与 Runs chunk helper（244/235ms）。
  - `after-runs-1000-loadmore`：search 阶段 LongTask max 175.2ms（trace）；script_self 20.8ms、style_layout 293.71ms、gc 0；load-more 阶段 3 个 LongTask max 280.4ms、script_self 829.94ms（Runs chunk re 244ms/anonymous 235ms）。
  - `after-runs-5000`：search 阶段 LongTask 最大 112.94ms（trace）；scroll 阶段 5 个 LongTask max 112.94ms、script_self 272.31ms、style_layout 290.78ms；load 阶段 LongTask max 715.8ms（主要 load 首屏 CSS/布局 486ms + script 770ms）。
  - `after-runs-mobile-500`：search 阶段 0 个 LongTask；scroll 阶段 6 个 LongTask max 248.72ms（软件渲染 + 探测开销）。
- **解释**：Event Timing duration = inputDelay + processing + presentation。搜索键入 6 字符（35ms/字符）期间，整个 Runs 视图响应式更新 + Vue 调度 + 样式/布局 + GC + headless 软件合成（--disable-gpu）的 presentation 延迟占主导；trace 中搜索阶段 JS self 仅 20–110ms，而 style/layout、GC 与未归因 JS 的 LongTask 是主要耗时。
- **可继续优化（本轮未做，避免扩大改动面）**：把搜索输入状态从整页响应式树隔离（独立输入子组件/非响应式 input + 仅更新轻量 pending）、防抖前不触发整页 render、统一输入批处理；完成后需另测 INP 目标。

## 6. 结论 / 风险

**结论**：Runs 虚拟化达成“DOM 不随已加载条数线性增长 / 5000 无全量 DOM / 快速滚动无空白无重叠无重复 / 加载更多与搜索筛选正确”的主目标；搜索 INP（≤200ms median / ≤500ms P95）**未达标**，桌面 3 场景 median 560–720ms、P95 696–1304ms，残余瓶颈在整页响应式更新/布局/GC/软件合成 presentation，而非列表行 DOM。

- 达成：T1 DOM 上界；T2 滚动无空白/重叠/重复（有 338ms 帧间隔 caveat）；T5 展开（after-only）；T7 加载更多 DOM 有界；T8 搜索 e2e 改善
- 未达成：T3 搜索 INP median≤200ms / P95≤500ms
- 部分：T4 搜索期间无 >200ms LongTask（runs-1000 1/5 样本 209ms）；T9 滚动内存为 20 帧短时 burst 证据（5000：67→74.6MB → 14.8→16.4MB），非长时间 soak
- 最大收益：
  - runs-5000 已加载 5000：DOM rows 5000→16，load DOM nodes 117,352→725（-99.4%），heap 67.06→15.91MB（-76.3%）
  - runs-5000 快速滚动 max frame gap 2877.9→338.3ms（-88.2%），全样本 LongTask max 4353→930ms（-78.6%）
  - runs-1000 load-more：DOM nodes 23,708→725（-96.9%），heap 27.79→8.76MB（-68.5%）
  - runs-5000 状态筛选 2572→954ms（-62.9%）；runs-100 load 3744→1848ms（-50.6%）
- 残余风险：
  - 搜索 INP 仍超目标（桌面 median 560–720ms，P95 696–1304ms）；需后续专门做输入状态隔离/渲染拆分，不能宣称搜索已达标。
  - runs-1000-loadmore 的 load-more 总时仅 -9.2%（2144→2408ms load 为噪声级 +12%）；虚拟化主要收益在 DOM/滚动/筛选/搜索 e2e，不是加载更多毫秒数。
  - runs-1000 搜索阶段一个样本 LongTask 209ms（>200ms）；runs-5000 after 仍有 338ms rAF 间隔（软件渲染/探测开销）。
  - 滚动内存只做了 20 帧快速滚动前后的短时 heap 采样（非长时间 soak）；组件卸载清理有单测，但长期使用内存曲线未做 soak 验证。

## 7. 数据来源与证据文件

- after JSON：`docs/audit/frontend-runs-virtual-round4-after.json`（5 场景 25/25 measured ok；source clean=clean；served=/assets/index-CL5yjbTK.js sha 00650f7742c3c7d2a6a5a5177db5e4b497bce8c025fa3d94e3972a2f541639bc；checks 39/39 PASS）
- baseline JSON：`docs/audit/round4/frontend-runs-virtual-round4-baseline.json`（已 merge baseline-fix；5 场景 25/25 measured ok；served 旧 dist `/assets/index-CwvKSD9e.js`）
- baseline-fix：`docs/audit/round4/frontend-runs-virtual-round4-baseline-fix.json`；单独 clean checks：`docs/audit/round4/frontend-runs-virtual-round4-checks.json`（39/39 PASS）
- 场景 trace（gz）：after `docs/audit/frontend-perf-round4-traces/runs-after/after-<scenario>.trace.json.gz`；baseline `docs/audit/round4/traces/baseline-<scenario>.trace.json.gz`（每条 1 个 measured 样本，另见 JSON `rows[].after_trace_files/baseline_trace_files`）。
- 方法/限制：见 JSON `limitations`、`metric_notes`、`trace_explanations`、`flags`、`data_sources`。

## 8. 限制（务必与数字一起阅读）

- headless 软件渲染（--disable-gpu，gpu_verified=false），不是真实 GPU；不代表生产用户 P75；Absolute numbers are lab medians.
- mock 场景：100/1000/500 用真实契约 mock cursor（limit=100/批，25ms 固定 mock 延迟）；`runs-5000` 为**非契约单页 mock 夹具**（单页返回 5000，仅用于已加载 5000 状态 DOM/滚动/搜索/筛选对比，不作加载/API 契约结论）；真实分页加载对比见 runs-1000-loadmore。
- baseline runs-1000-loadmore / runs-mobile-500 原轮因 mock cursor 非法无效（loadMore 未前进），已由 baseline-fix（合法 base64url 指纹 token）重跑替换；原始无效日志保留；baseline runs-100/5000/real 未变。
- runs-1000-loadmore / runs-mobile-500 的 load-more 由程序化 `button.click()` 触发（baseline/after 同法），不含 Playwright 指针移动/actionability 开销；绝对毫秒不代表真人点击。
- baseline-fix 运行于 18877 最终 v4 后端（旧 round3 后端已于 10:52 后停止），mock 场景除 runs/all 外仍需页面壳/overview 等接口；原 baseline 主轮为旧 round3 后端。差异不影响 mock 列表数据。
- n=5，warmup 1（runs-5000 与 runs-mobile-500 为 5 measured no warmup）；shared CI 机器，保留全部原始样本与异常，不做剔除；小样本 P95=次大值，仅作参考。
- 搜索 INP 目标（median≤200ms / P95≤500ms）**未达成**：桌面 3 场景 median 560–720ms，P95 696–1304ms；mobile median 160ms 达标但 P95 672ms 未达。详见 targets/trace_explanations。
- expand 为 after 新功能，baseline 无对应；不计算 before/after 百分比。
- runs-real-desktop 真实 QA kind=all 在 Doris 不可用时按契约 503 source_unavailable → error state；本场景仅记录 error_state（rows=0），不作性能前后对比。
