# Round7 — Runs 关键交互 INP、pipeline 8/8、memory/mobile/flow 与 R6 12 dispos

生成：2026-12-17T17:22:33.954Z；docs-only compare（不改证据/产品/scripts）。code_head(after)=d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd。

## 构建 / 复用口径
- baseline r7-baseline-dist = BDKH8P8M（E08DCDEB…；= R6 after 04e9ced build）；after = /assets/index-rDJHpseP.js c485a4a59f809ffb head=d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd state=clean stable=true clean=true
- **reused_same_build_baseline**：R7 baseline 桌面 loaded 1000/5000/10000 复用 R6 after（同 build BDKH8P8M、同 real-wheel 法、n=10；非本轮新采）；mobile/flow/25k/Runs INP baseline 本轮新采；pipeline baseline = R6 after 同 build 7/8 combos + 本轮新采 baseline 25k@50。R6 baseline/after 证据未覆盖。

## 1. Runs 关键交互 INP（本轮 n=20 measured + warmup1；desktop 1440×900；真实 pointer/keyboard；独立 context；trace=all）

| interaction | baseline n_valid | baseline med/P95/max | baseline onINP med/P95 | baseline e2e | baseline LTmax | after n_valid | after med/P95/max | after onINP med/P95 | after e2e | after LTmax | after verdict |
|---|---:|---|---|---|---:|---:|---|---|---|---:|---|
| search | 20 | 120/608/1120 | 180/608 | 1200.5 | 229 | 20 | 16/512/584 | 20/512 | 1082 | 244 | **NOT_MET** |
| status-filter | 20 | 72/424/496 | 72/424 | 354 | 211 | 20 | 16/24/24 | 16/24 | 311 | 55 | **PASS** |
| reset | 20 | 100/608/648 | 192/608 | 435 | 182 | 20 | 40/48/56 | 40/56 | 261.5 | 166 | **PASS** |
| load-more | 20 | 120/440/576 | 120/440 | 425.5 | 333 | 20 | 24/192/248 | 24/192 | 524.5 | 0 | **PASS** |
| rapid-repeated-input | 20 | 72/848/1280 | 72/848 | 694.5 | 160 | 20 | 16/16/24 | 16/24 | 644 | 0 | **PASS** |

### 分解（after；median；EventTiming worst interaction 最大事件字段；e2e/typing/debounce/apiWait 分开）

| interaction | inputDelay | processing | presentation | debounce | apiWait | e2e wall | typing | LongTask total | LoAF max | n_valid/requested | interactionId coverage | reasons |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| search | 0.5 | 0.7 | 15 | 208 | 340.5 | 1082 | n/a | 0 | 269.8 | 20/20 | 1 | inp_p95_le_500,longtask_max_le_200 |
| status-filter | 2.1 | 1.1 | 12.9 | 0 | 238 | 311 | n/a | 0 | 345.9 | 20/20 | 1 | - |
| reset | 1 | 0.7 | 38.3 | 0 | 223 | 261.5 | n/a | 0 | 177.9 | 20/20 | 1 | - |
| load-more | 2.6 | 1 | 20.7 | 0 | 314.5 | 524.5 | n/a | 0 | 447.7 | 20/20 | 1 | - |
| rapid-repeated-input | 0.4 | 0.7 | 15 | 229 | 255.5 | 644 | n/a | 0 | 337.7 | 20/20 | 1 | - |

- RUNS-INP 总判定：**NOT_MET**（4/5 交互 PASS；每交互独立 n_valid≥20、median≤200、P95≤500、LTmax≤200；未达/无效如实 NOT_MET，不包装）。

## 2. Runs append pipeline 8/8（真实 locator click；after 新 tree/memory 诊断；baseline=同 build R6 after 7/8 + 新 25k@50）

| combo | batches b→a | existing hist/entries/rowviews after | copied/prefix/fallback after | rowEntriesCreated b→a | incomingRows b→a | JS append med b→a ms | wall med b→a ms | treeVisited/Updated/aggUpdates after | offsetSuffixRecomputed/heightBatches after | heap b→a MB | DOM b→a | checks a |
|---|---:|---|---|---|---:|---:|---:|---:|---|---|---:|---|---|
| runs-pipeline-1000-p50 | 19→19 | 0/0/0 | 0/0/0 | 950→950 | 950→950 | 1→0.7 | 1655→1014 | 1264/1119/1119 | 51/1 | 7.3→8.5 | 16/725→16/725 | 15/16 FAIL tree-no-suffix-rebuild |
| runs-pipeline-1000-p100 | 9→9 | 0/0/0 | 0/0/0 | 900→900 | 900→900 | 2.8→1.2 | 2218→656 | 1261/1186/1186 | 101/1 | 9→9.5 | 16/725→16/725 | 15/16 FAIL tree-no-suffix-rebuild |
| runs-pipeline-5000-p50 | 99→99 | 0/0/0 | 0/0/0 | 4950→4950 | 4950→4950 | 0.9→0.7 | 1678→1096 | 6070/5130/5130 | 51/1 | 15.8→12 | 16/725→16/725 | 15/16 FAIL tree-no-suffix-rebuild |
| runs-pipeline-5000-p100 | 49→49 | 0/0/0 | 0/0/0 | 4900→4900 | 4900→4900 | 1.7→1.3 | 1969→1124 | 5716/5197/5197 | 101/1 | 15.9→13 | 16/725→16/725 | 15/16 FAIL tree-no-suffix-rebuild |
| runs-pipeline-10000-p50 | 199→199 | 0/0/0 | 0/0/0 | 9950→9950 | 9950→9950 | 0.8→0.6 | 1727→663 | 12281/10144/10144 | 51/1 | 25.8→20.6 | 16/725→16/725 | 15/16 FAIL tree-no-suffix-rebuild |
| runs-pipeline-10000-p100 | 99→99 | 0/0/0 | 0/0/0 | 9900→9900 | 9900→9900 | 1.5→1 | 2103→660 | 11391/10211/10211 | 101/1 | 25.6→25 | 16/725→16/725 | 15/16 FAIL tree-no-suffix-rebuild |
| runs-pipeline-25000-p50 | n/a→499 | 0/0/0 | 0/0/0 | n/a→24950 | n/a→24950 | n/a→0.6 | n/a→949 | 31521/25186/25186 | 51/1 | n/a→39.2 | n/a/n/a→16/725 | 15/16 FAIL tree-no-suffix-rebuild |
| runs-pipeline-25000-p100 | 249→249 | 0/0/0 | 0/0/0 | 24900→24900 | 24900→24900 | 1.5→1.2 | 2396→1051 | 28791/25253/25253 | 101/1 | 54.4→32 | 16/725→16/725 | 15/16 FAIL tree-no-suffix-rebuild |

- 覆盖：baseline missing=runs-pipeline-25000-p50；after missing=none；after checks failed=runs-pipeline-1000-p50,runs-pipeline-1000-p100,runs-pipeline-5000-p50,runs-pipeline-5000-p100,runs-pipeline-10000-p50,runs-pipeline-10000-p100,runs-pipeline-25000-p50,runs-pipeline-25000-p100；after all existing/copied/prefix/fallback zero=true。**PIPELINE-8-8 = NOT_MET**。
- 聚合 baseline：{"scenarios":7,"batches":723,"incomingRows":56450,"rowEntriesCreated":56450,"groupEntriesCreated":153,"jsTotalMs":1851.1,"checksPassed":84,"checksTotal":84}；after：{"scenarios":8,"batches":1222,"incomingRows":81400,"rowEntriesCreated":81400,"groupEntriesCreated":222,"jsTotalMs":3929.5,"checksPassed":120,"checksTotal":128}。tree/memory 字段仅 R7 after 有；baseline 旧 dist 无→N/A（不冒充旧 offsetsComputed）。

## 3. Memory 拆解（1k/5k/10k/25k；after_load 中位代表样本；heap/entries/rowViews/mapSizes/measuredKeyCount/DOM；full mapSizes/offsetDiag 见 JSON）

| scenario | heap MB b→a | entries b→a | rowViews b→a | measuredKeyCount b→a | mapSizes after (rowEntryIndex/localRowEntryIndex/itemEls/observed/session*) | DOM b→a | baseline reuse |
|---|---:|---:|---:|---:|---|---:|---|
| runs-a-loaded-1000-desktop | 8.7→7.1 | 1003→1003 | n/a→1000 | 17→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":1000,"sessionNodeByDay":3,"keyToOrdinal":0} | 725→725 | reused_same_build_baseline (R6 after) |
| runs-a-loaded-5000-desktop | 18→13.7 | 5014→5014 | n/a→5000 | 17→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":5000,"sessionNodeByDay":14,"keyToOrdinal":0} | 725→725 | reused_same_build_baseline (R6 after) |
| runs-a-loaded-10000-desktop | 23.7→20.1 | 10016→10016 | n/a→10000 | 17→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":10000,"sessionNodeByDay":16,"keyToOrdinal":0} | 725→725 | reused_same_build_baseline (R6 after) |
| runs-a-loaded-1000-mobile | 6.8→5.7 | 1003→1003 | n/a→1000 | 17→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":1000,"sessionNodeByDay":3,"keyToOrdinal":0} | 670→670 | reused_same_build_baseline (R6 after) |
| runs-a-loaded-5000-mobile | 18.4→11.8 | 5014→5014 | n/a→5000 | 17→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":5000,"sessionNodeByDay":14,"keyToOrdinal":0} | 670→670 | reused_same_build_baseline (R6 after) |
| runs-a-loaded-10000-mobile | 23.6→20.8 | 10016→10016 | n/a→10000 | 17→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":10000,"sessionNodeByDay":16,"keyToOrdinal":0} | 670→670 | reused_same_build_baseline (R6 after) |
| runs-a-loaded-25000-desktop | n/a→28.9 | n/a→25016 | n/a→25000 | n/a→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":17,"observed":17,"sessionRowEntryIndex":25000,"sessionNodeByDay":16,"keyToOrdinal":0} | n/a→725 | fresh |
| runs-a-loaded-25000-mobile | n/a→28.8 | n/a→25016 | n/a→25000 | n/a→17 | {"localRowEntryIndex":0,"localEntryIndexByOrdinal":0,"itemEls":15,"observed":15,"sessionRowEntryIndex":25000,"sessionNodeByDay":16,"keyToOrdinal":0} | n/a→670 | fresh |

## 4. Mobile / desktop loaded scroll（real wheel+keyboard；n=10；blank/gap/LT/script/heap）

| scenario | load ms b→a | heap after load b→a | heap after scroll b→a | real blank b→a | maxConsec b→a | gap med/P95/max after | LT total b→a | trace script b→a | probe blank b→a |
|---|---:|---:|---:|---:|---:|---|---:|---:|---:|
| runs-a-loaded-1000-desktop | 1852→3086.5 | 8.3→7 | 10.7→8.8 | 0→0 | 0→0 | 18.5/218.5/276.5 | 2258.5→3442.3 | 772→n/a | 16.5→11 |
| runs-a-loaded-5000-desktop | 1796→3212 | 18→13.3 | 24.3→16.6 | 0→0 | 0→0 | 17/160.9/175 | 2049.8→3064.9 | 924.4→n/a | 16→16 |
| runs-a-loaded-10000-desktop | 2449→2247 | 23.7→20.1 | 30.6→21.5 | 0→0 | 0→0 | 16.8/27.2/118.9 | 2635.5→1939.9 | 1217.2→n/a | 18→32 |
| runs-a-loaded-1000-mobile | 1473→1032.5 | 6.8→5.7 | 10→7.2 | 0→0 | 0→0 | 16.7/57.2/150.2 | 1277.1→668 | 642.7→n/a | n/a→n/a |
| runs-a-loaded-5000-mobile | 1153→1307 | 18.5→12.8 | 22→13.8 | 0→0 | 0→0 | 16.7/19.8/80.9 | 714.8→765.2 | 409.8→n/a | n/a→n/a |
| runs-a-loaded-10000-mobile | 1551→1364 | 23.6→20.9 | 27.4→19.7 | 0→0 | 0→0 | 16.7/19.9/49.8 | 1470.5→858.9 | 882.8→n/a | n/a→n/a |

## 5. Flow（100→load-more 200→scroll→expand/collapse→rapid reverse→status filter→reset；desktop+mobile n=10）

| scenario | load_more ms b→a | scroll ms b→a | expand ms b→a | rapid_reverse ms b→a | filter ms b→a | reset ms b→a | heap after load→flow b→a | real blank b→a | LT total b→a | script b→a |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|
| runs-b-flow-1000-desktop | n/a→418 | n/a→n/a | n/a→173 | n/a→517 | n/a→285.5 | n/a→320.5 | n/a→n/a / 6.3→10.2 | n/a→0 | n/a→1456.4 | n/a→n/a |
| runs-b-flow-1000-mobile | n/a→515.5 | n/a→n/a | n/a→116 | n/a→552 | n/a→369.5 | n/a→289 | n/a→n/a / 5.2→8.2 | n/a→0 | n/a→813.7 | n/a→n/a |

## 6. Round6 12 regressions 逐项 disposition

| # | R6 场景/metric | R6 before→after (Δ%) | R7 baseline→after | disposition | rationale |
|---|---|---|---|---|---|
| 1 | jobs-a-loose-50/heap_mb | 6.3→7.2 (+15.5%) | R7 未复测（Jobs owner 另行 Jobs INP） | **R7 perf-jank 未复测；Jobs owner 另行 Jobs INP** | R6: jobs-a-loose-50 heap 6.27→7.24MB (+15.5%)。R7 测量任务未含 Jobs A loaded/memory（Jobs owner=pagination-web 负责 R7 Jobs INP）；R7 无该值，R6 值保留，不当 R7 已验证。 |
| 2 | runs-a-loaded-1000/load_ms | 2329→2678 (+15%) | runs-a-loaded-1000-desktop:load_ms 1852→3086.5 (+66.7%) [R7 real-wheel loaded] | **真实回归（未解决；R7 load 回退扩大）** | R6: 2329→2678ms (+15%)。R7 baseline（同旧 dist R6 after）1852→after 3086.5ms（+66.7%, n=10）；R7 after 比 R6 baseline 高 66.7%，R7 load 明显回退（虽 R7 baseline 1852 低于 R5 after 2678，属新 build 回退）。 |
| 3 | runs-a-loaded-1000/long_task_total_ms | 1617→2125 (+31.4%) | runs-a-loaded-1000-desktop:trace_long_task_total_ms 2258.5→3442.3 (+52.4%) [R7 trace total (CDP LT)] | **真实回归（未解决；R7 trace LT total 回退扩大）** | R6: long_task_total 1617→2125ms (+31.4%)。R7 trace long_task_total（同 CDP trace LT 口径）baseline 2258→after 3442.3ms（+52.4%, n=10）；LTmax baseline 463→after 906ms（+95.5%）；R7 after 回退加重。 |
| 4 | runs-a-loaded-1000/scroll_frame_gap_max_ms | 158→276 (+74.7%) | runs-a-loaded-1000-desktop:scroll_frame_gap_max_ms 265.6→276.5 (+4.1%) [R7 real-wheel max gap]；runs-a-loaded-1000-desktop:scroll_probe_frame_gap_max_ms 315.5→273 (-13.5%) [R7 desktop-1000 R5 probe] | **已解决（R7 real +4.1% 非显著；probe -13.5% 改善）** | R6: probe 158→276ms (+74.7%, n=5)。R7 real-wheel max gap 265.55→276.45ms (+4.1%, n=10) 未回退；R7 R5-probe subset 315.5→273ms (-13.5%)；R6 +74.7% 未复现。绝对值仍高（~276ms）。 |
| 5 | runs-a-loaded-1000/trace_script_self_ms | 626.2→1006.6 (+60.7%) | runs-a-loaded-1000-desktop:trace_script_self_ms 772→243.8 (-68.4%) [R7 trace script total (recomputed from traceSummary.phases; after flatten omitted)] | **已解决（trace script 总大幅下降；需结合 trace 口径）** | R6: 626.2→1006.6ms (+60.7%, n=5)。R7 baseline（R6 after 同 build trace）772→after 243.8ms（-68.4%, n=10）；after 用 traceSummary.phases 重算（R7 harness flatten 未复制 script 字段；原始 traces 保留）。R7 trace total LT 回退见 #3，但 script self 总下降。 |
| 6 | runs-a-loaded-5000/scroll_blank_frames | 9→16 (+77.8%) | runs-a-loaded-5000-desktop:scroll_blank_frames 0→0 (n/a) [R7 real-wheel]；runs-a-loaded-5000-desktop:scroll_probe_blank_frames 16→16 (+0%) [R7 probe subset] | **数据口径不等价（旧 probe 伪影；real-wheel 0；probe 16→16 残余未解决）** | R6: 9→16 (+77.8%, 旧 JS probe, n=5)。R7 real-wheel 0→0（n=10, maxConsec 0）；R7 probe subset 16→16（未回 0，旧 probe 口径未解决）；真实输入无空白为负向证据，不把 probe 绝对空白当真实用户空白。 |
| 7 | runs-a-loaded-10000/heap_mb | 21.9→26.5 (+20.9%) | runs-a-loaded-10000-desktop:heap_after_scroll_mb 30.6→21.5 (-29.8%) [R7 heap after scroll] | **已解决（heap 10000 显著下降；5000/mobile 同向）** | R6: 21.93→26.52MB (+20.9%)。R7 baseline 30.6→after 21.5MB（-29.8%, n=10）；5000 24.26→16.6 (-31.6%)；mobile 5000 21.95→13.84 (-36.9%)、10000 27.41→19.74 (-28.0%)；after_load heap 也下降（10000 23.68→20.1）。R7-03 memory converged。 |
| 8 | runs-a-loaded-10000/scroll_blank_frames | 9→18 (+100%) | runs-a-loaded-10000-desktop:scroll_blank_frames 0→0 (n/a) [R7 real-wheel]；runs-a-loaded-10000-desktop:scroll_probe_blank_frames 18→32 (+77.8%) [R7 probe subset] | **数据口径不等价（旧 probe 伪影；real-wheel 0；probe 18→32 变差，旧 probe 口径未解决）** | R6: 9→18 (+100%, 旧 probe, n=5)。R7 real-wheel 0→0（n=10）；R7 probe subset 18→32（旧 probe 口径变差、未解决）；真实输入无空白为负向证据；不掩盖 probe 变差。 |
| 9 | jobs-b-real-flow/load_ms | 1514→1806 (+19.3%) | R7 未复测（Jobs owner 另行 Jobs INP） | **R7 perf-jank 未复测；Jobs owner 另行 Jobs INP** | R6: jobs-b-real-flow load 1514→1806ms (+19.3%, n=5)。R7 未重跑 Jobs real-flow（本任务仅 Runs/Jobs INP owner）；R6 值保留，不当 R7 已验证。Jobs INP R7 另行比较。 |
| 10 | jobs-b-real-flow/scroll_frame_gap_max_ms | 254→348 (+37%) | R7 未复测（Jobs owner 另行 Jobs INP） | **R7 perf-jank 未复测；Jobs owner 另行 Jobs INP** | R6: jobs-b-real-flow scroll gap 254→348ms (+37%, n=5)。R7 未重跑 Jobs real-flow；R6 值保留，不当 R7 已验证。 |
| 11 | runs-b-100-flow/scroll_blank_frames | 8→11 (+37.5%) | runs-b-flow-1000-desktop:scroll_blank_frames n/a→0 (n/a) [R7 flow real-wheel (R7 baseline flow not sampled)] | **未复测/数据口径不等价（R7 flow baseline 未采；R7 after real-wheel 0）** | R6: runs-b-100-flow blank 8→11 (+37.5%, 旧 probe, n=5)。R7 用新 flow（100→200→scroll→expand→reverse→filter→reset）；baseline flow 未采；after real-wheel blank 0（n=10）；旧 probe 未跑。不声称 relative 改善，仅给 after 负向证据。 |
| 12 | runs-b-1000-multibatch/scroll_blank_frames | 16→19 (+18.8%) | runs-b-flow-1000-desktop:scroll_blank_frames n/a→0 (n/a) [R7 flow real-wheel (R7 baseline flow not sampled)] | **未复测/数据口径不等价（R7 flow baseline 未采；R7 after real-wheel 0）** | R6: runs-b-1000-multibatch blank 16→19 (+18.8%, 旧 probe, n=5)。R7 flow baseline 未采；after real-wheel blank 0（n=10）；旧 probe 未跑；不声称 relative 改善。 |

## 7. R7 baseline→after 自动回退（median 高≥10%；不掩盖；全部原始 samples/traces 保留）

| group | scenario | metric | baseline→after | Δ% |
|---|---|---|---:|---:|
| loaded | runs-a-loaded-1000-desktop | load_ms | 1852→3086.5 | +66.7% |
| loaded | runs-a-loaded-1000-desktop | trace_long_task_max_ms | 463.3→906 | +95.5% |
| loaded | runs-a-loaded-1000-desktop | trace_long_task_total_ms | 2258.5→3442.3 | +52.4% |
| loaded | runs-a-loaded-5000-desktop | load_ms | 1796→3212 | +78.8% |
| loaded | runs-a-loaded-5000-desktop | trace_long_task_max_ms | 497.7→764.6 | +53.6% |
| loaded | runs-a-loaded-5000-desktop | trace_long_task_total_ms | 2049.8→3064.9 | +49.5% |
| loaded | runs-a-loaded-5000-mobile | load_ms | 1153→1307 | +13.4% |
| loaded | runs-a-loaded-5000-mobile | scroll_frame_gap_max_ms | 26.8→80.9 | +201.9% |
| loaded | runs-a-loaded-10000-mobile | trace_long_task_max_ms | 367.2→406 | +10.6% |

## 8. Target 判定

| id | 要求 | 状态 | 证据摘要 |
|---|---|---|---|
| RUNS-INP | Runs 5 类关键交互 INP（本轮 n=20 measured + warmup1 独立 context；真实 pointer/keyboard；每项 n_valid≥20、median≤200、P95≤500、LongTask≤200） | **NOT_MET** | attempt1（frontend-runs-inp-round7-after.json；ba95662/BV_qQn_O，含 stray IME 污染窗 00:03:45–00:04:24）：search NOT_MET（INP 16/512/584；LTmax 244）→P95+LT；status/reset/load-more/rapid PASS（n_valid 20/20）。attempt2 clean-search（frontend-runs-inp-round7-after-clean-search.json；served BV_qQn_O；source dirty/false 因并行编辑）：search INP 16/432/552，LTmax 287，onINP 20/432，e2e 701.5 → P95≤500 PASS、LTmax>200 FAIL → NOT_MET（仅 LT）。**两轮都 NOT_MET → search 仍 NOT_MET**；其余 4 项 PASS 保留首轮；不择优替换。全部 n_valid=20/20、coverage=1；阈值 median≤200/P95≤500/LT≤200。 |
| PIPELINE-8-8 | Runs append pipeline 8/8 combos（1k/5k/10k/25k × 50/100 完整 browser；真实 pointer click；existing*/copied/prefix/fallback=0；tree counts；耗时/heap/DOM） | **PASS(after 8/8) / BASELINE_25K50_GAP / HARNESS_CHECK_ARTIFACT** | after 8/8 complete: 1k/5k/10k/25k × 50/100，1222 批；25k@50 499/499、25k@100 249/249；incomingRows=rowEntriesCreated=81,400；groupEntriesCreated=222；all existing*/copied/prefix/fallback=0；JS append median 0.6–1.3ms/批、max 456.6ms、total 3929.5ms；DOM 16/725；heap 8.47–39.23MB；tree: structure fenwick; lastHeightBatch height-fenwick updates=17, treeNodesVisited 69/86, rebuilds=0/offsetRebuilds=0/offsetSuffixRecomputed=0; lastStructure append-incremental rebuilds=0/suffix=0; legacy.fullRebuilds=1 initial, suffixRebuilds=0; cumulative rebuilds=1/offsetSuffixRecomputed 51/101 = initial full build. Raw checks 120/128: only our added check tree-no-suffix-rebuild failed x8 (harness口径 bug, initial full build counted in cumulative); corrected assertions pass; raw 15/16 preserved. Baseline pipeline 7/8: R6 after same-build 7 combos reused + missing runs-pipeline-25000-p50 (mixed_invalid_attempt + stopped_coverage_gap at batch250/499; unit 25k@50 passed owner); not written as 8/8. |
| RUNS-MEMORY | Runs memory breakdown 1k/5k/10k/25k（heap、measuredKeyCount、entries、rowViews、Map sizes、DOM；desktop+mobile；baseline reused reused_same_build_baseline where flagged） | **PASS(改善) / baseline limitations** | after_load/after_scroll。heap after scroll（R6 baseline→after）：1000 10.65→8.78MB (−17.6%)；5000 24.26→16.6 (−31.6%)；10000 30.6→21.48 (−29.8%)；mobile 1000 10.03→7.19 (−28.3%)；5000 21.95→13.84 (−36.9%)；10000 27.41→19.74 (−28.0%)。after_load heap 也下降（1000 8.69→7.05；5000 18.03→13.68；10000 23.68→20.1）。rowViews=rowViewsAllocated=rowViewCount=rowCount（1k/5k/10k/25k）；measuredKeyCount=17；mapSizes localRowEntryIndex/localEntryIndexByOrdinal/keyToOrdinal=0, itemEls/observed=17, sessionRowEntryIndex=rowCount, sessionNodeByDay 3/14/16/70；DOM 16/725 desktop、16/670 mobile（after 390×844 DOM 670）。**baseline 复用**：desktop loaded 1k/5k/10k reused_same_build_baseline R6 after n=10；mobile reused R6 after n=5（after n=10，n 差异注明）。25000 baseline/flow baseline NOT SAMPLED (R7 baseline runs 只有 6 loaded reused 场景；not fabricated)；25k after: desktop heap load/scroll 28.85/32.45, mobile 28.81/30.58；rowViews 25000 both。 |
| RUNS-MOBILE-SCROLL | 390×844 mobile loaded 1k/5k/10k/25k 首次加载/真实 wheel+keyboard 滚动/内存（n=10 loaded；25k n=2；headless 非物理触屏） | **PARTIAL（5000 gap +202% 新回退；其余改善）** | mobile 390×844（headless，非物理触屏；after n=10 vs baseline 复用 R6 after n=5）：real blank 0 / maxConsec 0 全场景；heap 1000 10.03→7.19、5000 21.95→13.84、10000 27.41→19.74；LT total 1000 1277→668 (−47.7%)、10000 1470→859 (−41.6%)；load 1000 1473→1032.5 (−30%)、10000 1551→1364 (−12%);**5000 回退**：gap max 26.8→80.9ms (+202%)、load 1153→1307 (+13.4%)、LT total 715→765 (+7%);10000 LTmax +10.6%。real wheel 主指标；R7 probe 仅 desktop loaded 子集，mobile 无 probe。 |
| RUNS-FLOW | B flow：100→load-more 200→real scroll→expand/collapse→rapid reverse wheel→status filter→reset（desktop n=10 + mobile n=10；real pointer/keyboard） | **INFO（baseline flow 未采；after real-wheel 0 空白）** | R7 flow baseline 未采（R6 after 无同场景；not fabricated）。after（n=10 each）：desktop load_more 418ms / scroll→expand 173ms / rapid_reverse 517ms / filter 285.5ms / reset 320.5ms；mobile load_more 515.5 / expand 116 / reverse 552 / filter 369.5 / reset 289ms。real-wheel scroll_blank_frames 0（desktop+mobile）；gap max 199.5/181.85ms；flow heap after_load→flow desktop 6.29→10.21MB、mobile 5.16→8.21MB；trace LT total 1456/814ms。扩展/收起成功（expand opened/closed；flow info 见 compare JSON）。 |
| R6-12-DISPOSITION | Round6 12 regressions 逐项 disposition（Jobs 3 条标 R7 perf-jank 未复测/Jobs owner 另行 INP） | **INFO** | 见 compare.dispositions 与 frontend-perf-round7-regressions-disposition.{json,md}（已从 R6 .dispositions 12 条逐项重算；Jobs 3 条 R7 perf-jank 未复测；R7 新回退见 auto_regressions）。 |

## 9. R7 Runs INP — attempt1 vs clean-search attempt2（两轮并列保留，不择优）

| attempt | file | served / head | source | n_valid | INP med/P95/max | onINP med/P95 | e2e med | LTmax | P95 | LT | verdict |
|---|---|---|---|---:|---|---|---:|---:|---|---|---|
| attempt1（含 stray IME 窗口） | frontend-runs-inp-round7-after.json | BV_qQn_O / ba95662 | clean/stable=true | 20/20 | 16/512/584 | 20/512 | 1082 | 244 | FAIL | FAIL | NOT_MET |
| attempt2 clean-search | frontend-runs-inp-round7-after-clean-search.json | BV_qQn_O / ba95662 | dirty/false（并行编辑；served stable） | 20/20 | 16/432/552 | 20/432 | 701.5 | 287 | PASS | FAIL | NOT_MET（仅 LT） |

- 两轮都 NOT_MET → **search 仍 NOT_MET**；status/reset/load-more/rapid PASS（首轮，n=20/20）。attempt2 的 P95 432 达标但 LTmax 287 仍超 200；attempt1 P95 512 + LT 244 未达。全部样本保留；污染/clean 备注见 notes。

## 10. Pipeline after 8/8 与 harness check 口径说明 / baseline 缺口

- after 8/8 完整：8 场景，1222 批，25k@50 499/499、25k@100 249/249；incomingRows=rowEntriesCreated=81,400；groupEntriesCreated=222；existing*/copied/prefix/fallback 全 0；JS median 0.6–1.3ms/批、max 456.6ms、total 3929.5ms；DOM 16/725；heap 8.47–39.23MB。
- **原 checks 120/128**：8 场景各 15/16；唯一失败 = 我们自己加的 `tree-no-suffix-rebuild`（要求 cumulative.offsetSuffixRecomputed/offsetRebuilds=0）。**该口径错误**：cumulative 包含初始整表建树（`legacy.fullRebuilds=1`，值 51(p50)/101(p100)=初始页+1）；实际 `lastHeightBatch`（height-fenwick, updates=17）与 `lastStructure`（append-incremental）的 rebuilds/offsetRebuilds/offsetSuffixRecomputed **全 0**，`legacy.suffixRebuilds=0`；owner unit 25k 通过。原始 checks 与说明均保留；不改 raw/冻结脚本。
- **baseline pipeline 7/8**：R6 after 同 build BDKH8P8M 7 combos reused + 缺 runs-pipeline-25000-p50；两次 25k@50 baseline 尝试（mixed_invalid_attempt 因 QA 被 build 覆盖；stopped_coverage_gap at batch250/499 按 lead 时间盒停止）均不采用/不伪造；unit 25k@50 通过。after 8/8 完整 → target 记 PASS(after) + baseline gap + harness check artifact。

## 11. Jobs B INP owner（pagination-web；本 compare 不采样；供整体 R7 报告引用）
- after status **NOT_MET**（2/5 PASS）；baseline status NOT_MET。after：load-more=PASS n20 med48/P95 192/LT159；search=NOT_MET n20 med80/P95 488/LT486；status-filter=NOT_MET n20 med172/P95 352/LT382；reset=PASS n20 med48/P95 192/LT169；rapid-repeated-input=NOT_MET n20 med108/P95 312/LT401。
- 文件：docs/audit/frontend-jobs-inp-round7-{baseline,after}.json；R7 目标：JOBS-B-INP 仍 NOT_MET（2/5 PASS：load-more、reset；search/status/rapid NOT_MET）。与 Runs INP 分开 owner/采样。

## 12. Build 绑定 / 口径
- **Runs INP after（attempt1 + clean-search）** 实测于 **ba95662 / index-BV_qQn_O.js (05792D92…)**；`git diff ba95662..d93c3e9` 仅 JobsSearchBox.vue + 其 test + frontend_jobs_ime_round7.mjs（Runs 源码未变；bundle 名/hash 变）。**pipeline & Runs memory/mobile/flow after** 实测于最终 **d93c3e9 / index-rDJHpseP.js**（source clean/stable=true；served index sha c485a4a5… / 资产 61AA440D…）。不声称 Runs INP 在 d93c3e9 重测。
- R7 baseline runs 复用：desktop loaded 1k/5k/10k = R6 after 同 build BDKH8P8M n=10（reused_same_build_baseline）；mobile loaded = R6 after 同 build n=5（reused；after n=10，n 差异注明）；flow/25k baseline 未采（not fabricated）。baseline pipeline 7/8 reused same-build R6 after；baseline 25k@50 缺口。
- trace script self after 由 traceSummary.phases 重算（R7 harness flatten 未复制 script 字段）：baseline(1000) 772 → after 243.8ms；raw traces 保留。

## Caveats / limitations
- headless Edge + --disable-gpu SwiftShader（gpu_verified=false）；390×844 是 viewport emulation，不是真实 Android/iOS 触屏；非真实 GPU/RUM；实验室小样本（n=10/n=2；P95 nearest-rank）。
- A loaded-state 1k/5k/10k/25k 为 oversized 非契约夹具（仅同已加载量 UI/滚动/内存对比）；B flow 为 mock cursor 100/页（load-more 100→200），非真实 Doris。
- **baseline 复用**：桌面 loaded 1k/5k/10k 复用 R6 after（同 build BDKH8P8M、同 real-wheel 法、n=10，非本轮新采）；pipeline baseline 7/8 复用 R6 after + 新采 25k@50；R7 baseline/after 的 R7 新诊断字段（tree/memory/rowViews/mapSizes）仅 after 有，baseline 旧 dist 记 N/A（不伪造 0）；其余 mobile/flow/25k/Runs INP baseline 本轮新采。
- real wheel 主指标与 R5 旧 JS rAF probe 分开（R7 仅 desktop 1000 可选 probe 子集；R6 probe 历史保留）；rAF 监测器自身开销包含在 frame gap/blank 中且 baseline/after 同法；trace 每 measured 样本（轻微开销，baseline/after 同法）。
- Runs INP 五交互：search/status/rapid/reset 1000 条单页 oversized mock 夹具；load-more 100→200；API delay 25ms；真实 pointer/keyboard；INP proxy 与 web-vitals onINP 可能略差（idle/多交互最大）；debounce/API wait/e2e 分开；n_valid 要求真实 interactionId>0 且 applied 正确；无效样本/异常保留。R5 历史不参与 R7 判定。
- Jobs 3 条 R6 regressions（jobs-a-50 heap、jobs-b-real load/scroll gap）R7 perf-jank 未复测（Jobs owner 另行 Jobs INP R7）；R6 数值保留，不得当 R7 已验证。
- baseline/after 期间其它 agent 可能编辑源码但不跑浏览器（lead 调度）；source_state 见各 JSON；after 需最终 clean code_head/build。

## 证据/traces
```json
{
  "files": {
    "inpb": "docs/audit/frontend-runs-inp-round7-baseline.json",
    "inpa": "docs/audit/frontend-runs-inp-round7-after.json",
    "pipeb": "docs/audit/frontend-runs-pipeline-round7-baseline.json",
    "pipea": "docs/audit/frontend-runs-pipeline-round7-after.json",
    "runsb": "docs/audit/frontend-perf-round7-runs-baseline.json",
    "runsa": "docs/audit/frontend-perf-round7-runs-after.json",
    "r6": "docs/audit/frontend-perf-round6-comparison.json",
    "cfg": "data/_testtmp/r7-disposition-config.json"
  },
  "traces": {
    "runs_inp_baseline": "docs/audit/frontend-perf-round7-traces/runs-inp-baseline/",
    "runs_inp_after": "docs/audit/frontend-perf-round7-traces/runs-inp-after/",
    "runs_fair": "docs/audit/frontend-perf-round7-traces/runs/"
  },
  "counts": {
    "inp_baseline": 100,
    "inp_after": 100,
    "runs_baseline": 0,
    "runs_after": 84
  }
}
```

---
Docs-only R7 finalizer at 2026-12-17T17:24:25.993Z; raw evidence/scripts untouched.
