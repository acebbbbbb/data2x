# Round6 PERF-FAIR-07 — 公平基准对比 + 12 Round5 regressions disposition

生成时间：2026-12-17T12:10:36.407Z；由 R6 baseline/after 与 owner 产物（存在时）自动派生；不改证据/产品代码。

## 构建/环境
- code_head(after)：`04e9ced8732a3021e335dc699f6bfc4dcf0b3769`；after_jobs head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769 state=clean stable=true clean=true served=`/assets/index-BDKH8P8M.js` sha=e08dcdeb7427f9d6；after_runs head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769 state=clean stable=true clean=true served=`/assets/index-BDKH8P8M.js` sha=e08dcdeb7427f9d6
- baseline snapshot：`index-DCm04X3e.js` sha 8715c4f360a7de68a9ffd316d6dbb040916f0bcb211a1b26961e2f7c481a26d8（r6-baseline-dist = Round5 final dist）；baseline jobs state=dirty stable=false；baseline runs state=dirty stable=false
- 环境：Microsoft Edge (Playwright Chromium, headless)  · Windows_NT 10.0.26100 · 16 logical CPU · 49152MB · 1440×900 desktop + 390×844 mobile · DPR=1 · real_gpu=false（SwiftShader 软件渲染）
- A 同工作量加载态；B 真实 mock-cursor 多批/flows；C 分段 profiler（typing/debounce/API headers/body/JSON parse/normalize/index→mutation/layout/paint/settle）。详见 JSON method。

## A1. Runs loaded-state 滚动（真实 Playwright wheel+keyboard；desktop 1440×900 n=10；mobile 390×844 n=5）

| 场景 | 视口 | baseline→after load | DOM b→a | heap b→a | LongTask max b→a | real scroll: frames | blank b→a (ratio) | maxConsec b→a | gap med/p95/max after | scroll handler self b→a | scroll phase script/layout/paint after | R5 probe: blank b→a; gap max b→a |
|---|---|---|---:|---|---:|---:|---:|---|---:|---|---|
| runs-a-loaded-1000-desktop | 1440×900 | 1766.5→1852 | 725→725 | 10.1→10.7 | 428.5→586 | 32 | 0→0 (0) | 0→0 | 51.1/201.3/265.6 | 0→0 | 140.7/91.5/40.6 | 15→16.5; 312→315.5 |
| runs-a-loaded-5000-desktop | 1440×900 | 2279.5→1796 | 725→725 | 16.9→24.3 | 657.5→508.5 | 30.5 | 0→0 (0) | 0→0 | 51/237.6/316.2 | 0→0 | 153.2/58.3/39.1 | 13→16; 273.5→317 |
| runs-a-loaded-10000-desktop | 1440×900 | 1903.5→2449 | 725→725 | 22.3→30.6 | 581→632 | 29.5 | 0→0 (0) | 0→0 | 53.7/235.4/260.8 | 0→0 | 113.5/64.8/45.4 | 17→18; 341.5→326 |
| runs-a-loaded-1000-mobile | 390×844 | 823→1473 | 807→807 | 8.7→10 | 340→320 | 44 | 0→0 (0) | 0→0 | 16.7/109.2/153.8 | 0→0 | 56/19.4/14.2 | n/a→n/a; n/a→n/a |
| runs-a-loaded-5000-mobile | 390×844 | 1183→1153 | 807→807 | 17.7→22 | 333→336 | 51 | 0→0 (0) | 0→0 | 16.7/18/26.8 | 0→0 | 50.6/18.4/14.5 | n/a→n/a; n/a→n/a |
| runs-a-loaded-10000-mobile | 390×844 | 1006→1551 | 807→807 | 22.2→27.4 | 339→368 | 51 | 0→0 (0) | 0→0 | 16.7/25.5/53.9 | 0→0 | 53.3/18.6/15.2 | n/a→n/a; n/a→n/a |

## A2. Jobs loaded-state（R6 baseline=R5 final 已虚拟化；after=R6 build；desktop n=5）

| 场景 | load b→a | DOM b→a | renderedRows b→a | heap b→a | LT max b→a | scroll gap b→a / blank b→a |
|---|---|---:|---:|---|---:|---|
| jobs-a-loose-50 | 2058→2680 | 647→647 | 12→12 | 7→7 | 548→634 | 253→405 / 0→0 |
| jobs-a-loose-100 | 3337→2140 | 647→647 | 12→12 | 7.5→8.8 | 912→711 | 362→271 / 0→0 |
| jobs-a-loose-500 | 2490→1907 | 647→647 | 12→12 | 9.8→10.6 | 643→512 | 282→487 / 0→0 |
| jobs-a-loose-1000 | 1754→1743 | 647→647 | 12→12 | 10.2→7.8 | 750→410 | 240→279 / 0→0 |
| jobs-a-loose-2500 | 2537→2350 | 647→647 | 12→12 | 9.1→7.5 | 411→568 | 288→247 / 0→0 |
| jobs-a-group500 | 2194→1746 | 659→659 | 16→16 | 9.8→10.9 | 567→405 | 286→230 / 0→0 |

## B. 端到端（真实 mock-cursor 多批 / flows；wall-clock median ms）

| 场景 | 指标 | baseline → after | Δ% |
|---|---|---:|---:|
| runs-b-multibatch-1000-desktop | load_ms | 1790.5 → 1376.5 | -23.1% |
| runs-b-multibatch-1000-desktop | search_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-desktop | status_filter_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-desktop | kind_filter_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-desktop | date_filter_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-desktop | rapid_scroll_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-desktop | append_total_ms | 2870 → 2961.5 | 3.2% |
| runs-b-multibatch-1000-desktop | append_median_ms | 305 → 322 | 5.6% |
| runs-b-multibatch-1000-desktop | scroll_blank_frames | 0 → 0 | n/a |
| runs-b-multibatch-1000-mobile | load_ms | 1050 → 731 | -30.4% |
| runs-b-multibatch-1000-mobile | search_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-mobile | status_filter_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-mobile | kind_filter_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-mobile | date_filter_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-mobile | rapid_scroll_ms | n/a → n/a | n/a |
| runs-b-multibatch-1000-mobile | append_total_ms | 2105 → 1855 | -11.9% |
| runs-b-multibatch-1000-mobile | append_median_ms | 181 → 175 | -3.3% |
| runs-b-multibatch-1000-mobile | scroll_blank_frames | 0 → 0 | n/a |
| runs-b-100-flow | load_ms | 1456 → 1294 | -11.1% |
| runs-b-100-flow | search_ms | 812 → 765 | -5.8% |
| runs-b-100-flow | status_filter_ms | 266 → 270 | 1.5% |
| runs-b-100-flow | kind_filter_ms | 308 → 302 | -1.9% |
| runs-b-100-flow | date_filter_ms | 387 → 428 | 10.6% |
| runs-b-100-flow | rapid_scroll_ms | 2410 → 1759 | -27% |
| runs-b-100-flow | append_total_ms | n/a → n/a | n/a |
| runs-b-100-flow | append_median_ms | n/a → n/a | n/a |
| runs-b-100-flow | scroll_blank_frames | 0 → 0 | n/a |
| runs-b-real | load_ms | 1759 → 1989 | 13.1% |
| runs-b-real | search_ms | n/a → n/a | n/a |
| runs-b-real | status_filter_ms | n/a → n/a | n/a |
| runs-b-real | kind_filter_ms | n/a → n/a | n/a |
| runs-b-real | date_filter_ms | n/a → n/a | n/a |
| runs-b-real | rapid_scroll_ms | n/a → n/a | n/a |
| runs-b-real | append_total_ms | n/a → n/a | n/a |
| runs-b-real | append_median_ms | n/a → n/a | n/a |
| runs-b-real | scroll_blank_frames | n/a → n/a | n/a |
| jobs-b-real-flow | load_ms | 2072 → 2261 | 9.1% |
| jobs-b-real-flow | search_ms | 1429 → 1259 | -11.9% |
| jobs-b-real-flow | status_filter_ms | 287 → 440 | 53.3% |
| jobs-b-real-flow | reset_ms | 711 → 442 | -37.8% |
| jobs-b-real-flow | rapid_scroll_ms | 1866 → 2055 | 10.1% |
| jobs-b-real-flow | scroll_blank_frames | 0 → 0 | n/a |
| jobs-b-mock-flow-2000 | load_ms | 1801 → 1588 | -11.8% |
| jobs-b-mock-flow-2000 | search_ms | 1326 → 1002 | -24.4% |
| jobs-b-mock-flow-2000 | status_filter_ms | 571 → 524 | -8.2% |
| jobs-b-mock-flow-2000 | reset_ms | 598 → 396 | -33.8% |
| jobs-b-mock-flow-2000 | rapid_scroll_ms | 2053 → 1666 | -18.9% |
| jobs-b-mock-flow-2000 | scroll_blank_frames | 0 → 0 | n/a |

## C. 分段 profiler（median ms；before→after）

| 场景 | phase | wall b→a | input→debounce b→a | debounce→API b→a | API headers b→a | body read b→a | JSON parse b→a | post-parse→mutation b→a | mutation window b→a | settle tail b→a |
|---|---|---|---|---|---|---|---|---|---|---|
| runs-b-100-flow | load | 1456→1294 | n/a→n/a | n/a→n/a | 394→154.4 | 4.5→3.8 | 0.1→0.2 | 191.8→162.2 | 13.6→13.6 | 379.6→450.4 |
| runs-b-100-flow | search | 812→765 | 242→240.9 | 1.4→1.2 | 6.4→5 | 1.1→0.7 | 0→0 | 12.2→12.4 | 37.4→38.5 | 305.5→254.9 |
| runs-b-100-flow | status-filter | 266→270 | n/a→n/a | n/a→n/a | 5.4→5.6 | 1.4→1.7 | 0→0.1 | 12.3→12.1 | 32.1→33.5 | 164.3→161.8 |
| runs-b-100-flow | kind-filter | 308→302 | n/a→n/a | n/a→n/a | 17→19.2 | 0.6→0.6 | 0→0.1 | 11.3→12.9 | 39.2→37.6 | 203.6→201.9 |
| runs-b-100-flow | date-filter | 387→428 | n/a→n/a | n/a→n/a | 17.3→14 | 1.4→1.3 | 0.1→0.1 | 12.8→13.3 | 8→7.7 | 340.8→383.6 |
| runs-b-100-flow | rapid-scroll | 2410→1759 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |
| runs-a-loaded-1000-desktop | load | 1766.5→1852 | n/a→n/a | n/a→n/a | 343→302.1 | 5.4→5.3 | 1→1 | 112.6→218.4 | 16.9→16.5 | 430.4→400.9 |
| runs-a-loaded-1000-desktop | scroll | 3685.5→3289.5 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |
| runs-b-multibatch-1000-desktop | load | 1790.5→1376.5 | n/a→n/a | n/a→n/a | 403.7→189 | 4.3→4.3 | 0.2→0.2 | 212→248.8 | 12.9→13.2 | 359.1→307.1 |
| runs-b-multibatch-1000-desktop | scroll | 2444.5→2055 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |
| jobs-b-real-flow | load | 2072→2261 | n/a→n/a | n/a→n/a | 351.7→546 | 9.2→9.3 | 0.3→0.2 | -0.6→-0.6 | 366.3→347.6 | 472.5→567.1 |
| jobs-b-real-flow | load-more | 812→943 | n/a→n/a | n/a→n/a | 172→107.4 | 1.8→1.4 | 0.2→0.4 | 6→5.7 | 0→0 | 288.8→507 |
| jobs-b-real-flow | search | 1429→1259 | 241.3→241.2 | 1.3→1.3 | 24.3→24.1 | 0.8→0.8 | 0.1→0.2 | 14.9→14.5 | 0→0 | 590→593.5 |
| jobs-b-real-flow | status-filter | 287→440 | n/a→n/a | n/a→n/a | 10.7→10.4 | 0.5→0.6 | 0→0 | 10.2→8.8 | 0→0 | 176.3→414.9 |
| jobs-b-real-flow | reset | 711→442 | n/a→n/a | n/a→n/a | 26.8→126.5 | 1→1.1 | 0.2→0.2 | 19.6→13.6 | 0→0 | 403.7→202.2 |
| jobs-b-real-flow | rapid-scroll | 1866→2055 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |
| jobs-b-mock-flow-2000 | load | 1801→1588 | n/a→n/a | n/a→n/a | 350.9→349.2 | 2.8→2.7 | 0.5→0.5 | 218.5→195.6 | 44.3→15.9 | 365.3→223.7 |
| jobs-b-mock-flow-2000 | load-more | 1060→717 | n/a→n/a | n/a→n/a | 131.9→113 | 1.7→1.9 | 0.5→0.5 | 5.9→5.2 | 0→0 | 449.9→187.3 |
| jobs-b-mock-flow-2000 | search | 1326→1002 | 244.4→241.5 | 1.2→1.3 | 52.4→18.2 | 0.7→0.7 | 0.2→0.1 | 19.6→20.6 | 0→0 | 527.3→466.3 |
| jobs-b-mock-flow-2000 | status-filter | 571→524 | n/a→n/a | n/a→n/a | 127.9→20.5 | 1.4→1.2 | 0.1→0.2 | 16.4→18.2 | 0→0 | 414.2→389.6 |
| jobs-b-mock-flow-2000 | reset | 598→396 | n/a→n/a | n/a→n/a | 20.9→22.4 | 2→1.5 | 0.5→0.5 | 14.6→14.7 | 0→0 | 313.3→164 |
| jobs-b-mock-flow-2000 | rapid-scroll | 2053→1666 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |

### Jobs 首屏逐端点 API（headers median ms / body read / bytes；real QA 与 mock-flow 分开）

| 场景 | path | baseline headers | after headers | baseline body read | after body read | baseline bytes | after bytes |
|---|---|---:|---:|---:|---:|---:|---:|
| jobs-b-real-flow | /api/auth/me | 9.7 | 6.2 | 0.8 | 0.7 | 27 | 27 |
| jobs-b-real-flow | /api/overview | 153.5 | 150.4 | n/a | n/a | n/a | n/a |
| jobs-b-real-flow | /api/chains | 347.6 | 436.3 | 8 | 8 | 1475 | 1475 |
| jobs-b-real-flow | /api/health | 344.3 | 537 | n/a | n/a | n/a | n/a |
| jobs-b-real-flow | /api/connections | 344.2 | 435.1 | 8.2 | 9.9 | 1454 | 1454 |
| jobs-b-real-flow | /api/job-graph | 345.4 | 538.9 | 10.1 | 9.6 | 6564 | 6564 |
| jobs-b-real-flow | /api/runs | 346.3 | 540.2 | 9.6 | 9.9 | 19361 | 19361 |
| jobs-b-real-flow | /api/jobs/groups | 351.7 | 546 | 9.2 | 9.3 | 53035 | 53035 |
| jobs-b-mock-flow-2000 | /api/auth/me | 228.4 | 150.5 | 0.9 | 1.6 | 24 | 24 |
| jobs-b-mock-flow-2000 | /api/overview | 133.4 | 12.6 | n/a | n/a | n/a | n/a |
| jobs-b-mock-flow-2000 | /api/jobs/groups | 350.9 | 349.2 | 2.8 | 2.7 | 133394 | 133394 |
| jobs-b-mock-flow-2000 | /api/chains | 350.6 | 348.6 | 237.4 | 206.2 | 2 | 2 |
| jobs-b-mock-flow-2000 | /api/runs | 514.7 | 348.5 | 148.6 | 75.2 | 2 | 2 |
| jobs-b-mock-flow-2000 | /api/job-graph | 556.7 | 641.6 | 6.3 | 9.4 | 23 | 23 |
| jobs-b-mock-flow-2000 | /api/connections | 556.7 | 641.7 | 6.2 | 8.8 | 2 | 2 |
| jobs-b-mock-flow-2000 | /api/health | 582 | 641.7 | n/a | n/a | n/a | n/a |

## Append pipeline owner 数据（perf-trace）

owner=perf-trace；after `docs/audit/frontend-runs-pipeline-round6-after.json`（4127543B；exit=0；head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769 state=clean stable=true）；baseline=未生成（旧代码无 session 诊断；R5 baseline 实测见 notes）。

| scenario | loaded | page | batches | max existing history/entries/rowviews | max copied | max prefix | incomingRows total | rowEntriesCreated total | groupEntriesCreated | fallback | wall med / js med (ms) | final DOM rows/nodes | heap MB | checks |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|
| runs-pipeline-1000-p50 | 1000 | 50 | 19/19 | 0 / 0 / 0 | 0 | 0 | 950 | 950 | 2 | 0 | 1655 / 1 | 16 / 725 | 7.3 | 12/12 |
| runs-pipeline-1000-p100 | 1000 | 100 | 9/9 | 0 / 0 / 0 | 0 | 0 | 900 | 900 | 2 | 0 | 2218 / 2.8 | 16 / 725 | 9 | 12/12 |
| runs-pipeline-5000-p50 | 5000 | 50 | 99/99 | 0 / 0 / 0 | 0 | 0 | 4950 | 4950 | 13 | 0 | 1678 / 0.9 | 16 / 725 | 15.8 | 12/12 |
| runs-pipeline-5000-p100 | 5000 | 100 | 49/49 | 0 / 0 / 0 | 0 | 0 | 4900 | 4900 | 13 | 0 | 1969 / 1.7 | 16 / 725 | 15.9 | 12/12 |
| runs-pipeline-10000-p50 | 10000 | 50 | 199/199 | 0 / 0 / 0 | 0 | 0 | 9950 | 9950 | 27 | 0 | 1727 / 0.8 | 16 / 725 | 25.8 | 12/12 |
| runs-pipeline-10000-p100 | 10000 | 100 | 99/99 | 0 / 0 / 0 | 0 | 0 | 9900 | 9900 | 27 | 0 | 2103 / 1.5 | 16 / 725 | 25.6 | 12/12 |
| runs-pipeline-25000-p100 | 25000 | 100 | 249/249 | 0 / 0 / 0 | 0 | 0 | 24900 | 24900 | 69 | 0 | 2396 / 1.5 | 16 / 725 | 54.4 | 12/12 |

- summary：{"scenarios_total":7,"scenarios_ok":7,"scenarios_with_failed_checks":0,"checks_total":84,"checks_passed":84,"failures":0}；failed scenarios：none；combos：[{"total":1000,"pageSize":50},{"total":1000,"pageSize":100},{"total":5000,"pageSize":50},{"total":5000,"pageSize":100},{"total":10000,"pageSize":50},{"total":10000,"pageSize":100},{"total":25000,"pageSize":100}]。
- **覆盖**：browser after 实际落盘 7 场景 = 1k/5k/10k × 50/100 + **25k×100**；**25k×50 browser 未落盘**（unit 全组合 8/8 通过由 perf-trace 报告；browser 少 1 组合，记未完成/待补，不把 7/7 说成 8/8 全覆盖）。
- **聚合（7 场景）**：batches=723；incomingRows=56450；rowEntriesCreated=56450；groupEntriesCreated=153；全批 max existing*/copied/prefix/fallback=0/0/0/0；JS append median 0.8–2.8ms/批，max=410.7ms，total=1851.1ms；DOM=16 rows / 725 nodes；heap 7.34–54.44MB；checks 84/84。
- **appendWallMs 注意**：pipeline after 与其它 E2E/capture/audit 并行（负载约 80–100），appendWallMs 偏高（1.65–2.4s/批）仅参考；appendDurationMs（session 纯 JS）不受影响（0.8–2.8ms/批 median）。tests owner notes：`docs/audit/round6/frontend-runs-pipeline-round6-notes.md`。
- **heap**：owner pipeline 独立 harness finalHeapMB 7.34→54.44MB（1k→25k，线性增长）；本 harness after 10000=30.6MB vs baseline 22.3MB（含会话/rowViews + 本 harness profiler/rAF monitor/state；见 #7 真实回归）。
- **复杂度**：after 的 existing scan/rebuild/keysCopied/prefix 各批最大值均为 0（见上表）；`rowEntriesCreated` 各场景 = incomingRowsAdded（每批 pageSize），group header 数 `groupEntriesCreated` 另计并与 `entriesAdded` 校验；处理量与 incoming 线性、不随 loaded 总量增长（相同 pageSize 下 1k→25k 各批计数一致）。baseline 旧 dist 无 R6 session 诊断，new 字段 null 不当 0；仅旧 appendWall/DOM/heap 可读并另行标注。

## Jobs B INP owner（pagination-web n≥20；不重复采样）

owner=pagination-web（n≥20 独立 context；真实 locator 键盘/pointer；status 真实 interactionId）；本 harness 不重复采 Jobs B INP。

- baseline：`docs/audit/frontend-jobs-inp-round6-baseline.json`（NOT_MET，0/5 PASS）；after：`docs/audit/frontend-jobs-inp-round6-after.json`（**NOT_MET**，0/5 PASS）；head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769 state=clean stable=true；served=index-BDKH8P8M.js sha=e08dcdeb7427f9d6

| interaction | baseline n / median / P95 / max / LTmax | after n / median / P95 / max / LTmax | after onINP med/P95 | after e2e med | debounce med | apiWait med | coverage | verdict |
|---|---|---|---:|---:|---:|---:|---|---|
| load-more | 19 / 616 / 1456 / 1456 / 207 | 19 / 608 / 1392 / 1392 / 364 | 608 / 1392 | 1368.9 | n/a | 119.7 | 1 | **NOT_MET** |
| search | 20 / 572 / 936 / 1616 / 325 | 20 / 360 / 1056 / 1480 / 396 | 324 / 1056 | 1126 | 242.6 | 22.7 | 1 | **NOT_MET** |
| status-filter | 20 / 588 / 1216 / 1240 / 393 | 20 / 648 / 1184 / 1288 / 389 | 648 / 1288 | 1367.2 | n/a | 199.4 | 1 | **NOT_MET** |
| reset | 20 / 460 / 864 / 984 / 255 | 20 / 720 / 1088 / 1376 / 284 | 720 / 1088 | 1232.2 | n/a | 114.3 | 1 | **NOT_MET** |
| rapid-repeated-input | 20 / 536 / 1608 / 1672 / 474 | 20 / 424 / 912 / 1264 / 415 | 424 / 912 | 1072 | 243 | 24.1 | 1 | **NOT_MET** |

- 阈值：{"median_ms":200,"p95_ms":500,"longtask_max_ms":200,"n":20}；after reasons：load-more=["n_valid_ge_threshold","median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]; search=["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]; status-filter=["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]; reset=["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]; rapid-repeated-input=["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]。status 有真实 interactionId 覆盖（见 coverage）。

## Runs INP（如 perf-trace R6 产物）

- R6 未产出独立 Runs search INP n≥20 文件（未见 `frontend-runs-inp-round6-*`）；**R6 未重测 Runs INP**。R5 最终 quiet after 记录（head 06d2cee：n=20 median 64 / P75 72 / P95 176 / max 240ms、LongTask max 0、checks 全 0）仅作历史参考，不作为 R6 已验证结果。R6 Runs 滚动/长任务以本 harness 真实 wheel/keyboard 的 LongTask/LoAF/trace 指标与 owner pipeline 诊断评估（见 A1/B/pipeline 段）。

## perf-trace owner scroll 诊断（scrollProfileDelta / scroll handler self；若文件存在）

- lead 已同意 Runs 独立 scroll owner 采样可省（不另产 `frontend-runs-scroll-round6-*`）；scroll 证据 = 本 harness after 真实 wheel/keyboard 数据 + 产品 R6 `scrollProfile()` API（`snapshot().scrollProfile`，after 样本 `diag.scrollProfile`）汇总如下；baseline 旧 dist 无 scrollProfile API → N/A（R5 baseline 仅有旧 diag）。

| scenario | n | scrollEvents med | scrollHandlerTotalMs med/max | renderedEvaluations med | renderedTotalMs med | stickyEvaluations med | visibleEvaluations med | roCallbacks med | anchorCompensations med | versionIncrements med |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| runs-a-loaded-1000-desktop | 10 | 11 | 0.3 / 0.4 | 19 | 0.8 | 19 | 5 | 8 | 4 | 8 |
| runs-a-loaded-5000-desktop | 10 | 11 | 0.2 / 0.4 | 18 | 0.7 | 18 | 5 | 7 | 4 | 7 |
| runs-a-loaded-10000-desktop | 10 | 11 | 0.3 / 0.5 | 19 | 0.8 | 19 | 5 | 8 | 4 | 8 |
| runs-b-multibatch-1000-desktop | 10 | 11 | 0.2 / 0.4 | 28 | 1 | 28 | 14 | 8 | 4 | 17 |

> 注：本 harness trace 函数名 minified，`scroll_handler_self_ms=0` 只是未归因到可读函数名（不代表无 handler）；scroll handler self 以 `scrollHandlerTotalMs` 为准。

## 目标判定

| id | 要求 | 结论 | 证据 |
|---|---|---|---|
| RUNS-SCROLL-BLANK | Runs 1000/5000/10000 loaded-state 滚动空白帧（after 目标回到 0；real wheel + R5 probe 均报） | **PASS(real-wheel) / PROBE_RESIDUAL** | R6 真实 Playwright mouse.wheel+keyboard：1000/5000/10000 desktop n=10 与 mobile n=5 的 real blank_frames median=0、maxConsec=0（baseline 与 after 均 0；无 dup/overlap 帧）。R5 同款 JS rAF probe（desktop 每样本对照）：1000 15→16.5、5000 13→16、10000 17→18（median；残余/略升，未回 0，旧 probe 口径下未解决）。任务书允许“复测证明只属探针误差且真实 pointer/wheel E2E 无可见空白”：本 R6 real-wheel 0 空白为负向证据；旧 probe 的 blank 在 R6 baseline（旧 dist）也存在，属 JS 跳跃探针轨迹伪影/数据口径不等价；不把 probe 绝对 blank 当真实用户空白，也不声称 probe blank 已修复。 |
| RUNS-SCROLL-1000-REGRESSIONS | Runs 1000 LongTask total / frame gap / script self 不再明显回退（baseline=R5 final dist → after=R6 build） | **PASS_WITH_RESIDUAL** | Runs 1000 desktop（n=10，baseline=R5 final dist → after=04e9ced）：LongTask total 2050→1727.5ms (-15.7% PASS)；whole-trace script self 828.28→771.96ms (-6.8% PASS)；real-wheel max frame gap 333.05→265.55ms (-20.3% PASS)；R5 同款 probe max gap 312→315.5ms (+1.1% 非显著)；scroll phase script self 117.38→140.67ms (+19.8%，绝对值小，残余风险)；scroll phase layout/paint 及 scroll handler self 见 compare/owner 表。另 5000/10000 见自动 regressions（heap 回退、10000 script/gap 等），不掩盖。 |
| RUNS-SCROLL-MOBILE | Runs 390×844 移动视口 loaded 1000/5000/10000 真实 wheel/keyboard 滚动（headless，非物理触屏） | **NOT_MET (mobile regressions)** | 390×844 mobile n=5（real wheel+keyboard；headless，非物理触屏）：real blank 0 / maxConsec 0 全 0；但 1000 LT total 487→1084ms (+122.6%)、whole-trace script 229.65→642.73 (+180.0%)、gap P95 42.9→109.2 (+154.5%)、load 823→1473 (+79%)、heap 8.72→10.03 (+15%)；10000 LT total 945→1349 (+42.8%)、script 694.18→882.83 (+27.2%)、loaf max 481→633、heap 22.23→27.41 (+23.3%)、load 1006→1551 (+54.2%)；5000 LT total 861→653 (-24.1%) 但 heap 17.66→21.95 (+24.3%)。mobile 1000/10000 LT/script/gap 回退未解释、未解决；需 follow-up/更多样本。 |
| JOBS-B-INP | Jobs B 各交互 INP（n≥20 独立 context 真实 locator 键盘/pointer；owner=pagination-web） | **NOT_MET** | {"owner":"pagination-web","after_file":"docs/audit/frontend-jobs-inp-round6-after.json","baseline_file":"docs/audit/frontend-jobs-inp-round6-baseline.json","status":"NOT_MET","thresholds":{"median_ms":200,"p95_ms":500,"longtask_max_ms":200,"n":20},"n_passed":0,"n_interactions":5,"rows":[{"id":"load-more","n_valid":19,"verdict":"NOT_MET","median_ms":608,"p95_ms":1392,"max_ms":1392,"longtask_max_ms":364,"oninp_median_ms":608,"oninp_p95_ms":1392,"e2e_median_ms":1368.86,"debounce_median_ms":null,"api_wait_median_ms":119.7,"interaction_id_coverage":1,"reasons":["n_valid_ge_threshold","median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]},{"id":"search","n_valid":20,"verdict":"NOT_MET","median_ms":360,"p95_ms":1056,"max_ms":1480,"longtask_max_ms":396,"oninp_median_ms":324,"oninp_p95_ms":1056,"e2e_median_ms":1125.97,"debounce_median_ms":242.55,"api_wait_median_ms":22.65,"interaction_id_coverage":1,"reasons":["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]},{"id":"status-filter","n_valid":20,"verdict":"NOT_MET","median_ms":648,"p95_ms":1184,"max_ms":1288,"longtask_max_ms":389,"oninp_median_ms":648,"oninp_p95_ms":1288,"e2e_median_ms":1367.23,"debounce_median_ms":null,"api_wait_median_ms":199.35,"interaction_id_coverage":1,"reasons":["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]},{"id":"reset","n_valid":20,"verdict":"NOT_MET","median_ms":720,"p95_ms":1088,"max_ms":1376,"longtask_max_ms":284,"oninp_median_ms":720,"oninp_p95_ms":1088,"e2e_median_ms":1232.22,"debounce_median_ms":null,"api_wait_median_ms":114.3,"interaction_id_coverage":1,"reasons":["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]},{"id":"rapid-repeated-input","n_valid":20,"verdict":"NOT_MET","median_ms":424,"p95_ms":912,"max_ms":1264,"longtask_max_ms":415,"oninp_median_ms":424,"oninp_p95_ms":912,"e2e_median_ms":1071.97,"debounce_median_ms":243,"api_wait_median_ms":24.05,"interaction_id_coverage":1,"reasons":["median_le_200","p95_le_500","longtask_max_le_200","web_vitals_oninp_median_le_200","web_vitals_oninp_p95_le_500"]}],"baseline_rows":[{"id":"load-more","n_valid":19,"verdict":"NOT_MET","median_ms":616,"p95_ms":1456,"max_ms":1456,"longtask_max_ms":207,"oninp_median_ms":576,"oninp_p95_ms":1456,"e2e_median_ms":1327.64,"interaction_id_coverage":1},{"id":"search","n_valid":20,"verdict":"NOT_MET","median_ms":572,"p95_ms":936,"max_ms":1616,"longtask_max_ms":325,"oninp_median_ms":408,"oninp_p95_ms":936,"e2e_median_ms":1235.28,"interaction_id_coverage":1},{"id":"status-filter","n_valid":20,"verdict":"NOT_MET","median_ms":588,"p95_ms":1216,"max_ms":1240,"longtask_max_ms":393,"oninp_median_ms":552,"oninp_p95_ms":1240,"e2e_median_ms":1234.02,"interaction_id_coverage":1},{"id":"reset","n_valid":20,"verdict":"NOT_MET","median_ms":460,"p95_ms":864,"max_ms":984,"longtask_max_ms":255,"oninp_median_ms":448,"oninp_p95_ms":984,"e2e_median_ms":864.19,"interaction_id_coverage":1},{"id":"rapid-repeated-input","n_valid":20,"verdict":"NOT_MET","median_ms":536,"p95_ms":1608,"max_ms":1672,"longtask_max_ms":474,"oninp_median_ms":448,"oninp_p95_ms":1392,"e2e_median_ms":1164.03,"interaction_id_coverage":1}]} |
| RUNS-INP | Runs 搜索 INP n≥20（若 perf-trace R6 产物存在；否则引用 R5 最近证据并标未复测） | **NOT_REMEASURED_R6** | R6 未产出独立 Runs search INP n≥20 文件（未见 frontend-runs-inp-round6-*）；本轮 Runs 滚动用真实 wheel/keyboard + LT/LoAF/trace 评估（见 A1/B）；R5 最终 quiet after 记录（head 06d2cee：n=20 median 64/P75 72/P95 176/max 240ms、LTmax 0、checks 0）仅作历史参考，不当作 R6 已验证。 |
| PIPELINE-SCALE | Runs append pipeline 1k/5k/10k/25k × 50/100：incoming 近似线性、existing scan/rebuild/keysCopied/prefix=0（owner=perf-trace） | **PASS_WITH_COVERAGE_GAP** | owner=perf-trace；file docs/audit/frontend-runs-pipeline-round6-after.json；combos=[{"total":1000,"pageSize":50},{"total":1000,"pageSize":100},{"total":5000,"pageSize":50},{"total":5000,"pageSize":100},{"total":10000,"pageSize":50},{"total":10000,"pageSize":100},{"total":25000,"pageSize":100}]；scenarios=7；checks=84/84；failed=none；exit=0；coverage=1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:100；missing=25000:50（browser 实际覆盖 1k/5k/10k×50/100 + 25k×100；**25k×50 browser 未落盘/按时间盒停止**；perf-trace 报告 unit 25k×50 499 批通过，但 browser 25k:50 记未完成/待补，不把 7 场景说成 8/8 全覆盖）。聚合：batches=723，incomingRows=56450，rowEntriesCreated=56450，groupEntriesCreated=153，maxExisting=0/copied=0/prefix=0/fallback=0；JS append median 0.8–2.8ms/批、max=410.7ms、total=1851.1ms；DOM rows/nodes=16 / 725；heap 7.34–54.44MB。每场景：runs-pipeline-1000-p50 batches=19/19 maxExisting=0/0/0 copied=0 prefix=0 rowEntriesCreated=950 incomingRows=950 fallback=0 wallMed=1655ms jsMed=1ms dom=16/725 heap=7.34；runs-pipeline-1000-p100 batches=9/9 maxExisting=0/0/0 copied=0 prefix=0 rowEntriesCreated=900 incomingRows=900 fallback=0 wallMed=2218ms jsMed=2.8ms dom=16/725 heap=8.99；runs-pipeline-5000-p50 batches=99/99 maxExisting=0/0/0 copied=0 prefix=0 rowEntriesCreated=4950 incomingRows=4950 fallback=0 wallMed=1678ms jsMed=0.9ms dom=16/725 heap=15.83；runs-pipeline-5000-p100 batches=49/49 maxExisting=0/0/0 copied=0 prefix=0 rowEntriesCreated=4900 incomingRows=4900 fallback=0 wallMed=1969ms jsMed=1.7ms dom=16/725 heap=15.86；runs-pipeline-10000-p50 batches=199/199 maxExisting=0/0/0 copied=0 prefix=0 rowEntriesCreated=9950 incomingRows=9950 fallback=0 wallMed=1727ms jsMed=0.8ms dom=16/725 heap=25.82；runs-pipeline-10000-p100 batches=99/99 maxExisting=0/0/0 copied=0 prefix=0 rowEntriesCreated=9900 incomingRows=9900 fallback=0 wallMed=2103ms jsMed=1.5ms dom=16/725 heap=25.61；runs-pipeline-25000-p100 batches=249/249 maxExisting=0/0/0 copied=0 prefix=0 rowEntriesCreated=24900 incomingRows=24900 fallback=0 wallMed=2396ms jsMed=1.5ms dom=16/725 heap=54.44。 |
| JOBS-A-E2E | Jobs A loaded-state 50/100/500/1000/2500+500-child（R6 baseline=R5 final 已虚拟化；after=R6 build） | **INFO** | {"dom":[["jobs-a-loose-50",647,647],["jobs-a-loose-100",647,647],["jobs-a-loose-500",647,647],["jobs-a-loose-1000",647,647],["jobs-a-loose-2500",647,647],["jobs-a-group500",659,659]],"heap":[["jobs-a-loose-50",6.96,6.95],["jobs-a-loose-100",7.52,8.75],["jobs-a-loose-500",9.81,10.63],["jobs-a-loose-1000",10.15,7.78],["jobs-a-loose-2500",9.11,7.54],["jobs-a-group500",9.8,10.93]]} |

## 12 条 Round5 regressions 逐项 disposition

| # | R5 场景/metric | R5 before→after (Δ%) | R6 baseline→after（方法） | disposition | rationale |
|---|---|---|---|---|---|
| 1 | jobs-a-loose-50 / heap_mb | 6.3→7.2 (+15.5%) | jobs-a-loose-50:heap_mb 7→7 (-0.1%) [primary] | **环境噪声（重复证据）** | R5: 6.27→7.24MB (+15.5%, n=5)。R6 baseline（同一 R5 final dist 独立重测）6.96MB，R6 after 6.95MB（-0.1%, n=5）；R5 after 的 7.24 未复现（-3.9%），R6 前后无可测差异。小样本 JS heap/GC 波动（±0.3–1MB）可解释；不构成稳定回归。 |
| 2 | runs-a-loaded-1000 / load_ms | 2329→2678 (+15%) | runs-a-loaded-1000-desktop:load_ms 1766.5→1852 (+4.8%) [primary] | **环境噪声（重复证据）** | R5: 2329→2678ms (+15%, n=5)。R6 baseline（同旧 dist）1766.5ms→after 1852ms (+4.8%, n=10)，低于 10% 回退阈值；R5 after 的 2678ms 未复现（R6 baseline 更低 34%），load 受页面/资源/调度波动影响大。不作为真实回归。 |
| 3 | runs-a-loaded-1000 / long_task_total_ms | 1617→2125 (+31.4%) | runs-a-loaded-1000-desktop:long_task_total_ms 2050→1727.5 (-15.7%) [primary] | **已解决** | R5: 1617→2125ms (+31.4%, n=5)。R6 baseline 2050ms→after 1727.5ms (-15.7%, n=10)；after 已低于 R5 baseline 1617 之上约 6.8% 但较 R6 baseline 明确改善。LongTask total 回退消除（R6 真实 wheel+keyboard scroll 全页长任务）。 |
| 4 | runs-a-loaded-1000 / scroll_frame_gap_max_ms | 158→276 (+74.7%) | runs-a-loaded-1000-desktop:scroll_frame_gap_max_ms 333.1→265.6 (-20.3%) [real-wheel (new method)]；runs-a-loaded-1000-desktop:scroll_probe_frame_gap_max_ms 312→315.5 (+1.1%) [R5-same-method probe] | **已解决** | R5: 158→276ms (+74.7%, R5 旧 JS probe, n=5)。R6 real-wheel（主验收）max frame gap 333.05→265.55ms (-20.3%)；R6 同款 probe 312→315.5ms (+1.1%，非显著)。R5 的 +74.7% 未复现（R5 after 276 vs R6 baseline probe 312）；real-wheel 改善成立。绝对值仍高（约 266–316ms max），不能当 RUM/生产帧间隔。 |
| 5 | runs-a-loaded-1000 / trace_script_self_ms | 626.2→1006.6 (+60.7%) | runs-a-loaded-1000-desktop:trace_script_self_ms 828.3→772 (-6.8%) [whole trace (contains real+probe)]；runs-a-loaded-1000-desktop:scroll_phase_script_self_ms 117.4→140.7 (+19.8%) [scroll phase only (real)] | **已解决（总 trace script self）；残余 scroll-phase +19.8% 记风险** | R5: 626.21→1006.6ms (+60.7%, n=5)。R6 全 trace script self 828.28→771.96ms (-6.8%, n=10)，R5 回退未复现（R6 baseline 828 已低于 R5 after 1006.6）；但 scroll phase only script self 117.38→140.67ms (+19.8%) 略升（绝对值小），列为残余风险需后续观察；不构成长任务/帧间隔回退。 |
| 6 | runs-a-loaded-5000 / scroll_blank_frames | 9→16 (+77.8%) | runs-a-loaded-5000-desktop:scroll_blank_frames 0→0 (n/a) [real-wheel]；runs-a-loaded-5000-desktop:scroll_probe_blank_frames 13→16 (+23.1%) [R5-same-method probe] | **数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余 +23.1% 未解决）** | R5: scroll_blank_frames 9→16 (+77.8%, n=5, 旧 JS rAF scroll probe). R6 真实 Playwright mouse.wheel+keyboard：baseline 0→after 0（maxConsec 0, n=10）；R6 同款旧 probe：13→16 (+23.1%)，仍未回 0（旧 probe 口径下未解决、且略升）。真实输入 E2E 无可见空白为负向证据；R5 该回归实为 JS 跳跃 probe 轨迹伪影/口径不等价，不能当作真实用户空白。 |
| 7 | runs-a-loaded-10000 / heap_mb | 21.9→26.5 (+20.9%) | runs-a-loaded-10000-desktop:heap_mb 22.3→30.6 (+37.2%) [primary] | **真实回归（未解决；较 R5 after 进一步加重）** | R5: JS heap used 21.93→26.52MB (+20.9%, n=5)。R6 baseline 22.3→after 30.6MB (+37.2%, n=10)；after 比 R5 after 26.52 高 15.4%，且 5000=16.93→24.26 (+43.3%)、mobile 10000 22.23→27.41 (+23.3%) 也回退。R6 新增 session/entries/rowViews 保留结构的真实内存成本；不能归为噪声（多场景同向、幅度大）。列为真实回归/未解决，需 owner follow-up（减少 retained entries/row views 或 release）。 |
| 8 | runs-a-loaded-10000 / scroll_blank_frames | 9→18 (+100%) | runs-a-loaded-10000-desktop:scroll_blank_frames 0→0 (n/a) [real-wheel]；runs-a-loaded-10000-desktop:scroll_probe_blank_frames 17→18 (+5.9%) [R5-same-method probe] | **数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余 +5.9% 未解决）** | R5: 9→18 (+100%, n=5, 旧 probe)。R6 真实 wheel：0→0（maxConsec 0, n=10）；R6 同款旧 probe 17→18 (+5.9%)，未回 0。真实输入无空白为负向证据；旧 probe 口径下仍有残余 blank（未解决），但 R5 +100% 未复现（R6 baseline probe 17 vs R5 after 18）。 |
| 9 | jobs-b-real-flow / load_ms | 1514→1806 (+19.3%) | jobs-b-real-flow:load_ms 2072→2261 (+9.1%) [primary] | **环境噪声（需重复证据）** | R5: 1514→1806ms (+19.3%, n=5, 真实 QA Jobs flow)。R6 baseline 2072→after 2261ms (+9.1%, n=5, 低于 10% 阈值)；但 R6 baseline（同一 R5 final dist）已 2072，比 R5 after 1806 高 14.7% → 真实 QA 数据/网络/并行环境波动大；after 绝对值偏高，不能断言已解决，也未能独立复现显著回退，标环境噪声需更多重复证据。另 R6 该 flow status/event_timing/LT 也有回退（见 compare 自动 regressions），非仅 load。 |
| 10 | jobs-b-real-flow / scroll_frame_gap_max_ms | 254→348 (+37%) | jobs-b-real-flow:scroll_frame_gap_max_ms 357→368 (+3.1%) [primary] | **已解决（回归未复现；绝对值仍高）** | R5: 254→348ms (+37%, n=5, Jobs B real-flow JS probe)。R6 baseline 357→after 368ms (+3.1%, n=5)；R6 baseline（同旧 dist）已 357（与 R5 after 348 同量级，+2.6%），after 仅 +3.1% 非显著；R5 +37% 未复现。绝对值 357–368ms 仍高（真实 QA/软件渲染），需 context；不把 +3.1% 称改善。 |
| 11 | runs-b-100-flow / scroll_blank_frames | 8→11 (+37.5%) | runs-b-100-flow:scroll_blank_frames 0→0 (n/a) [real-wheel]；runs-b-100-flow:scroll_probe_blank_frames 10→14 (+40%) [R5-same-method probe] | **数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余/扩大 +40% 未解决）** | R5: 8→11 (+37.5%, n=5, 旧 probe)。R6 real-wheel：0→0（n=5）；R6 同款旧 probe 10→14 (+40%)，旧 probe 口径下仍回退（未解决）。真实输入 E2E 无空白为负向证据；R5 regression 来自 probe 轨迹/口径，不作为真实用户空白。 |
| 12 | runs-b-1000-multibatch / scroll_blank_frames | 16→19 (+18.8%) | runs-b-multibatch-1000-desktop:scroll_blank_frames 0→0 (n/a) [real-wheel]；runs-b-multibatch-1000-desktop:scroll_probe_blank_frames 12.5→18 (+44%) [R5-same-method probe] | **数据口径不等价（旧 probe 伪影；真实 wheel E2E 0 空白；probe 残余/扩大 +44% 未解决）** | R5: 16→19 (+18.8%, n=5, 旧 probe)。R6 real-wheel：0→0（n=10 desktop multibatch 1000）；R6 同款旧 probe 12.5→18 (+44%)，旧 probe 口径下仍回退（未解决）。真实输入 E2E 无空白为负向证据；R5 regression 来自 probe 轨迹/口径，不作为真实用户空白。 |

> 逐项绝对值/Δ/n/attempt/环境与原始 samples 见 `frontend-perf-round6-regressions-disposition.json`；R6 real-wheel 为主验收，R5-probe 列为与 R5 同方法对照；R5 与 R6 为不同 build/轮次/方法，需结合重复证据解读。

## 自动识别的 R6 baseline→after 回退（median 高 ≥10%；不掩盖）

| group | scenario | metric | baseline → after | Δ% |
|---|---|---|---:|---:|
| A_jobs | jobs-a-loose-50 | load_ms | 2058 → 2680 | +30.2% |
| A_jobs | jobs-a-loose-50 | long_task_max_ms | 548 → 634 | +15.7% |
| A_jobs | jobs-a-loose-50 | long_task_total_ms | 1248 → 1581 | +26.7% |
| A_jobs | jobs-a-loose-50 | scroll_frame_gap_max_ms | 253 → 405 | +60.1% |
| A_jobs | jobs-a-loose-100 | heap_mb | 7.5 → 8.8 | +16.4% |
| A_jobs | jobs-a-loose-500 | scroll_frame_gap_max_ms | 282 → 487 | +72.7% |
| A_jobs | jobs-a-loose-1000 | scroll_frame_gap_max_ms | 240 → 279 | +16.3% |
| A_jobs | jobs-a-loose-2500 | long_task_max_ms | 411 → 568 | +38.2% |
| A_jobs | jobs-a-group500 | heap_mb | 9.8 → 10.9 | +11.5% |
| A_runs_desktop | runs-a-loaded-1000-desktop | long_task_max_ms | 428.5 → 586 | +36.8% |
| A_runs_desktop | runs-a-loaded-5000-desktop | heap_mb | 16.9 → 24.3 | +43.3% |
| A_runs_desktop | runs-a-loaded-5000-desktop | scroll_probe_frame_gap_max_ms | 273.5 → 317 | +15.9% |
| A_runs_desktop | runs-a-loaded-10000-desktop | load_ms | 1903.5 → 2449 | +28.7% |
| A_runs_desktop | runs-a-loaded-10000-desktop | heap_mb | 22.3 → 30.6 | +37.2% |
| A_runs_desktop | runs-a-loaded-10000-desktop | loaf_max_ms | 715.1 → 805.9 | +12.7% |
| A_runs_desktop | runs-a-loaded-10000-desktop | scroll_frame_gap_p95_ms | 188.3 → 235.4 | +25% |
| A_runs_desktop | runs-a-loaded-10000-desktop | scroll_frame_gap_max_ms | 227 → 260.8 | +14.9% |
| A_runs_desktop | runs-a-loaded-10000-desktop | scroll_phase_long_task_total_ms | 259.9 → 347.7 | +33.8% |
| A_runs_mobile | runs-a-loaded-1000-mobile | load_ms | 823 → 1473 | +79% |
| A_runs_mobile | runs-a-loaded-1000-mobile | heap_mb | 8.7 → 10 | +15% |
| A_runs_mobile | runs-a-loaded-1000-mobile | long_task_total_ms | 487 → 1084 | +122.6% |
| A_runs_mobile | runs-a-loaded-1000-mobile | loaf_max_ms | 310.3 → 423.1 | +36.4% |
| A_runs_mobile | runs-a-loaded-1000-mobile | scroll_frame_gap_p95_ms | 42.9 → 109.2 | +154.5% |
| A_runs_mobile | runs-a-loaded-5000-mobile | heap_mb | 17.7 → 22 | +24.3% |
| A_runs_mobile | runs-a-loaded-10000-mobile | load_ms | 1006 → 1551 | +54.2% |
| A_runs_mobile | runs-a-loaded-10000-mobile | heap_mb | 22.2 → 27.4 | +23.3% |
| A_runs_mobile | runs-a-loaded-10000-mobile | long_task_total_ms | 945 → 1349 | +42.8% |
| A_runs_mobile | runs-a-loaded-10000-mobile | loaf_max_ms | 481 → 632.9 | +31.6% |
| B_jobs | jobs-b-real-flow | status_filter_ms | 287 → 440 | +53.3% |
| B_jobs | jobs-b-real-flow | event_timing_max_ms | 512 → 1064 | +107.8% |
| B_jobs | jobs-b-real-flow | inp_ms | 496 → 744 | +50% |
| B_jobs | jobs-b-real-flow | long_task_max_ms | 570 → 780 | +36.8% |
| B_jobs | jobs-b-mock-flow-2000 | heap_mb | 10.7 → 13.6 | +26.4% |
| B_runs | runs-b-100-flow | date_filter_ms | 387 → 428 | +10.6% |
| B_runs | runs-b-100-flow | inp_ms | 528 → 760 | +43.9% |
| B_runs | runs-b-100-flow | event_timing_max_ms | 128 → 152 | +18.8% |
| B_runs | runs-b-real | load_ms | 1759 → 1989 | +13.1% |

## Caveats / limitations

- A loaded-state 是 oversized non-contract 夹具（Runs 1000/5000/10000；Jobs 50..2500+500-child），只用于相同已加载量的 UI/滚动/sticky/heap 对比，不代表真实 cursor API 性能；25k 追加与 1k/5k/10k/25k×50/100 的 append pipeline 计数引用 perf-trace owner 诊断（session diagnostics/raw JSON）。
- R6 关键滚动使用真实 Playwright page.mouse.wheel（指针滚轮）+ locator.focus + 键盘 End/Home/PageDown；rAF 监测器只作补充并包含其开销（baseline/after 同法）；R5 同款 JS rAF probe 作为 desktop 子集同口径对照（scroll_probe_*），不把 probe 绝对帧间隔当真实用户帧。
- **scroll handler self**：本 harness 的 CDP trace 函数名为 minified（`l`/`a` 等），无法从函数名可靠筛选 scroll handler；表里 `scroll_handler_self_ms=0` 只是“未归因”，不代表无 handler。真正 scroll handler self 用 perf-trace owner 的 `scrollProfileDelta.scrollHandlerTotalMs` / 诊断字段呈现（见 owner scroll 段）；本 harness 同时保留 trace top functions/calls。
- 移动 390×844 headless 不是物理触屏证据；reduced-motion/高刷/真实 GPU 未测（real_gpu=false，SwiftShader）；实验室值非 RUM；n=10 的 P95 仍属小样本（nearest-rank），n=5 的 P95≈max 仅参考。
- baseline r6-baseline-dist = Round5 final dist（index-DCm04X3e sha 8715C4F3…）；after = R6 final build；基线/after 各自 static/build hash 见 build；baseline source dirty 因并行修改，after 以最终 clean code_head 为准。
- B real QA（Jobs）数据量小、后端/环境状态可变；Runs real QA 503 source-unavailable → error_state 不作性能对比。B mock 100/1000 为确定性合成数据，非真实 Doris/HANA。
- 12 dispositions 必须结合 R5 与 R6 不同轮次、不同 build、不同滚动输入方法阅读；R6 probe 列才是与 R5 probe 同口径对照；R6 real-wheel 列为 R6 验收主指标。
- owner 产物最终状态：pagination-web Jobs INP baseline/after 均已落盘（0/5→0/5 NOT_MET）；perf-trace pipeline **after** 已落盘（7 场景，84/84 checks；25k×50 browser 未完成、unit 25k×50 通过，已标 coverage gap）；perf-trace 独立 scroll owner 采样按 lead 决定省略（scroll 证据=本 harness after 真实 wheel/keyboard + 产品 R6 scrollProfile()，baseline 旧 dist 无此 API → N/A）；Runs INP R6 未重测（NOT_REMEASURED_R6；R5 64/176/240 仅历史参考）。无未解释的待定项。
- 原始 samples（含 warmup/异常）与 traces 全保留；R6 独立采样未删任何失败/波动样本。

## 证据/traces
```json
{
  "files": {
    "jb": "docs/audit/frontend-perf-round6-jobs-baseline.json",
    "ja": "docs/audit/frontend-perf-round6-jobs-after.json",
    "rb": "docs/audit/frontend-perf-round6-runs-baseline.json",
    "ra": "docs/audit/frontend-perf-round6-runs-after.json",
    "r5": "docs/audit/frontend-perf-round5-comparison.json",
    "jobsInpB": "docs/audit/frontend-jobs-inp-round6-baseline.json",
    "jobsInpA": "docs/audit/frontend-jobs-inp-round6-after.json",
    "pipelineA": "docs/audit/frontend-runs-pipeline-round6-after.json",
    "pipelineB": "docs/audit/frontend-runs-pipeline-round6-baseline.json",
    "scrollB": "docs/audit/frontend-runs-scroll-round6-baseline.json",
    "scrollA": "docs/audit/frontend-runs-scroll-round6-after.json",
    "runsInpB": "docs/audit/frontend-runs-inp-round6-baseline.json",
    "runsInpA": "docs/audit/frontend-runs-inp-round6-after.json"
  },
  "traces": {
    "jobs_baseline": "docs/audit/frontend-perf-round6-traces/jobs/baseline-*.gz",
    "jobs_after": "docs/audit/frontend-perf-round6-traces/jobs/after-*.gz",
    "runs_baseline": "docs/audit/frontend-perf-round6-traces/runs/baseline-*.gz",
    "runs_after": "docs/audit/frontend-perf-round6-traces/runs/after-*.gz"
  },
  "counts": {
    "jobs_baseline": 40,
    "jobs_after": 40,
    "runs_baseline": 70,
    "runs_after": 70
  }
}
```


---
Finalized (docs-only finalizer): 2026-12-17T12:10:48.127Z; see JSON for owner tables / dispositions.


---
Finalized (docs-only finalizer): 2026-12-17T12:13:25.793Z; see JSON for owner tables / dispositions.


---
Finalized (docs-only finalizer): 2026-12-17T12:34:53.505Z; see JSON for owner tables / dispositions.


---
Finalized (docs-only finalizer): 2026-12-17T12:38:17.920Z; see JSON for owner tables / dispositions.


---
Finalized (docs-only finalizer): 2026-12-17T12:38:57.183Z; see JSON for owner tables / dispositions.


---
Finalized (docs-only finalizer): 2026-12-17T12:39:50.555Z; see JSON for owner tables / dispositions.
