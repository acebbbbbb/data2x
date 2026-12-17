# Round5 PERF-FAIR-01 公平基准对比：A 同工作量 UI / B 端到端 / C 分段诊断

生成时间：2026-12-17T09:23:02.592Z；由四份 R5 证据 JSON 自动派生（未改写证据/产品代码）。

## 文件与构建
- code_head: `06d2cee78a2141832fa5028ef75a3fa773f8b1a6`；baseline 快照 = `data/_testtmp/r5-baseline-dist`（index JS `index-CL5yjbTK.js` sha `133c117d6e96920613a2629d203be914b06e763e82544623107e693e2af803f1`）；after = QA 最终 build：jobs served `/assets/index-DCm04X3e.js` sha `8715c4f360a7de68a9ffd316d6dbb040916f0bcb211a1b26961e2f7c481a26d8`；runs served `/assets/index-DCm04X3e.js` sha `8715c4f360a7de68a9ffd316d6dbb040916f0bcb211a1b26961e2f7c481a26d8`
- exits: jobs baseline 0/after 0; runs baseline 0/after 0。source_state: jobs baseline=dirty/after=clean（stable=true）；runs baseline=dirty/after=clean（stable=true）。
- 环境：Microsoft Edge (Playwright Chromium, headless) 159.0.4402.55 · Windows_NT 10.0.26100 · null CPU · 49152MB · 1440×900 DPR=1 · real_gpu=false（SwiftShader 软件渲染）
- 方法：A 同工作量 UI（每场景 n=5 + warmup1；每样本新 context；每 measured 1 条 gzip trace）；B 端到端流程；C 注入只读 profiler + trace 分段。详见 JSON `method` 与 `limitations`。

## A1. Jobs 同工作量 UI（相同已加载行数：50/100/500/1000/2500 loose + 500-child group）

| 场景 | 已加载 | baseline load med/P95/max | after load med/P95/max | baseline DOM | after DOM | baseline DOM行 | after DOM行 | after renderedRows | baseline Heap | after Heap | baseline mutationWindow | after mutationWindow | baseline LTmax | after LTmax | baseline scroll gap/blank | after scroll gap/blank |
|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| jobs-a-loose-50 | 50 | 3333/4099/4099 | 2104/5103/5103 | 1773 | 647 | 50 | 12 | 12 | 6.3 | 7.2 | 219.2 | 15.9 | 1074 | 1354 | 567/0 | 300/0 |
| jobs-a-loose-100 | 100 | 3549/5138/5138 | 1551/2915/2915 | 3273 | 647 | 100 | 12 | 12 | 8.2 | 8.3 | 550.8 | 14.9 | 1558 | 836 | 528/0 | 308/0 |
| jobs-a-loose-500 | 500 | 4827/5916/5916 | 1877/2922/2922 | 15273 | 647 | 500 | 12 | 12 | 12.9 | 9.1 | 1767.8 | 17.8 | 1573 | 1088 | 403/0 | 410/0 |
| jobs-a-loose-1000 | 1000 | 6532/9556/9556 | 1752/2349/2349 | 30273 | 647 | 1000 | 12 | 12 | 21.9 | 7.4 | 3025.6 | 16.2 | 4082 | 859 | 426/0 | 261/0 |
| jobs-a-loose-2500 | 2500 | 9822/11288/11288 | 1879/3007/3007 | 75273 | 647 | 2500 | 12 | 12 | 46.4 | 11.7 | 5170.4 | 15.9 | 7288 | 623 | 444/0 | 225/0 |
| jobs-a-group500 | 1 | 2467/3586/3586 | 1553/1857/1857 | 10797 | 659 | 500 | 15 | 16 | 13.5 | 12.7 | 710.2 | 18.9 | 868 | 496 | 325/0 | 250/0 |

- `renderedRows`/`renderedEntries`/`sticky*`/`updateStats` 来自 Round5 after 诊断钩子；Round4 baseline 无该钩子 → N/A，用 DOM 行数/DOM 节点直接对照。A 的 load 含 boot/大 fixture mock route 传输等待，渲染成本重点看 C 的 post-parse→mutation window、DOM、renderedRows、heap。

## A2. Runs 已加载状态（1000/5000/10000；non-contract oversized fixture）

| 场景 | loaded | baseline load | after load | baseline DOM | after DOM | renderedRows b/a | baseline Heap | after Heap | baseline scroll gap/blank | after scroll gap/blank | baseline LTmax | after LTmax | after sticky (G/last/max comps/visited/scanned) |
|---|---:|---|---|---:|---:|---|---:|---:|---|---|---:|---:|---|
| runs-a-loaded-1000 | 1000 | 2329 | 2678 | 725 | 725 | 16/16 | 8.9 | 9.5 | 158/20 | 276/14 | 876 | 1195 | 3/0/2/0/0 |
| runs-a-loaded-5000 | 5000 | 2987 | 1688 | 725 | 725 | 16/16 | 17.1 | 16.3 | 329/9 | 277/16 | 1181 | 642 | 14/0/4/0/0 |
| runs-a-loaded-10000 | 10000 | 3054 | 1891 | 725 | 725 | 16/16 | 21.9 | 26.5 | 416/9 | 258/18 | 1386 | 1065 | 16/0/5/0/0 |

### Runs measured cache 跨多查询（search→clear→status→clear→kind→clear→date）

| step | baseline measuredKeyCount (median/max) | after measuredKeyCount (median/max) | baseline loaded/renderedRows | after loaded/renderedRows |
|---|---:|---:|---|---|
| initial | 17/17 | 17/17 | 100/16 | 100/16 |
| after-search-ACDOCA | 28/28 | 17/17 | 100/16 | 100/16 |
| after-clear-search | 28/28 | 28/28 | 100/16 | 100/16 |
| after-status-fail | 17/17 | 17/17 | 100/16 | 100/16 |
| after-clear-status | 17/17 | 17/17 | 100/16 | 100/16 |
| after-kind-view | 17/17 | 17/17 | 100/16 | 100/16 |
| after-kind-all | 17/17 | 17/17 | 100/16 | 100/16 |
| after-date-from-2026-12-10 | 17/17 | 17/17 | 100/16 | 100/16 |

### Runs 1000 条多批 append（runs-b-1000-multibatch，9×loadMore）

| append | baseline ms | after ms | after updateModes | after updateStats sample | baseline loaded | after loaded | after DOM rows |
|---|---:|---:|---|---|---:|---:|---:|
| append-1 | 824 | 188 | ["append"] | {"updates":2,"appends":2,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":101,"appendedEntries":201,"rebuiltEntries":0,"offsetsComputed":302,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heigh | 200 | 200 | 16 |
| append-2 | 435 | 290 | ["append"] | {"updates":3,"appends":3,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":302,"appendedEntries":301,"rebuiltEntries":0,"offsetsComputed":402,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heigh | 300 | 300 | 16 |
| append-3 | 270 | 251 | ["append"] | {"updates":4,"appends":4,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":603,"appendedEntries":402,"rebuiltEntries":0,"offsetsComputed":503,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heigh | 400 | 400 | 16 |
| append-4 | 241 | 206 | ["append"] | {"updates":5,"appends":5,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":1005,"appendedEntries":502,"rebuiltEntries":0,"offsetsComputed":603,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heig | 500 | 500 | 16 |
| append-5 | 378 | 372 | ["append"] | {"updates":6,"appends":6,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":1507,"appendedEntries":602,"rebuiltEntries":0,"offsetsComputed":703,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heig | 600 | 600 | 16 |
| append-6 | 432 | 403 | ["append"] | {"updates":7,"appends":7,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":2109,"appendedEntries":702,"rebuiltEntries":0,"offsetsComputed":803,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heig | 700 | 700 | 16 |
| append-7 | 253 | 329 | ["append"] | {"updates":8,"appends":8,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":2811,"appendedEntries":803,"rebuiltEntries":0,"offsetsComputed":904,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heig | 800 | 800 | 16 |
| append-8 | 410 | 372 | ["append"] | {"updates":9,"appends":9,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":3614,"appendedEntries":903,"rebuiltEntries":0,"offsetsComputed":1004,"heightBatches":1,"heightEntries":17,"heightApplied":17,"hei | 900 | 900 | 16 |
| append-9 | 451 | 394 | ["append"] | {"updates":10,"appends":10,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":4517,"appendedEntries":1003,"rebuiltEntries":0,"offsetsComputed":1104,"heightBatches":1,"heightEntries":17,"heightApplied":17," | 1000 | 1000 | 16 |

## B1. Jobs 端到端流程（real QA 只读 + mock 2000；n=5；load→load-more→search→status→reset→rapid-scroll）

| 场景 | phase | baseline median/P95/max | after median/P95/max | Δmedian |
|---|---|---|---|---:|
| jobs-b-real-flow | 加载完成墙钟 (ms) | 1514/2684/2684 | 1806/2442/2442 | 19.3% |
| jobs-b-real-flow | 加载更多墙钟 (ms) | 1331/1601/1601 | 995/1296/1296 | -25.2% |
| jobs-b-real-flow | 搜索墙钟 (ms) | 1219/1421/1421 | 1074/2247/2247 | -11.9% |
| jobs-b-real-flow | 状态筛选墙钟 (ms) | 339/518/518 | 291/820/820 | -14.2% |
| jobs-b-real-flow | 重置筛选墙钟 (ms) | 632/913/913 | 469/969/969 | -25.8% |
| jobs-b-real-flow | 快速滚动探测墙钟 (ms) | 1981/2455/2455 | 1922/2305/2305 | -3% |
| jobs-b-mock-flow-2000 | 加载完成墙钟 (ms) | 2963/3534/3534 | 1852/2905/2905 | -37.5% |
| jobs-b-mock-flow-2000 | 加载更多墙钟 (ms) | 1214/2134/2134 | 583/816/816 | -52% |
| jobs-b-mock-flow-2000 | 搜索墙钟 (ms) | 1551/2116/2116 | 990/2098/2098 | -36.2% |
| jobs-b-mock-flow-2000 | 状态筛选墙钟 (ms) | 504/753/753 | 301/1018/1018 | -40.3% |
| jobs-b-mock-flow-2000 | 重置筛选墙钟 (ms) | 1407/2070/2070 | 318/1086/1086 | -77.4% |
| jobs-b-mock-flow-2000 | 快速滚动探测墙钟 (ms) | 2142/2386/2386 | 1933/2552/2552 | -9.8% |

| 场景 | baseline DOM/Heap/INP/LTmax | after DOM/Heap/INP/LTmax | baseline scroll gap/blank/dup/overlap | after scroll gap/blank/dup/overlap |
|---|---|---|---|---|
| jobs-b-real-flow | n/a/10.6/672/475 | n/a/10.4/616/441 | 254/0/0/0 | 348/0/0/0 |
| jobs-b-mock-flow-2000 | n/a/10.6/704/774 | n/a/11.3/208/648 | 449/0/0/0 | 258/0/0/0 |

## B2. Runs 端到端流程（100 mock flow / 1000 多批 / real QA 503）

| 场景 | phase | baseline median/P95/max | after median/P95/max | Δmedian |
|---|---|---|---|---:|
| runs-b-100-flow | 加载完成墙钟 (ms) | 2047/3584/3584 | 1797/3232/3232 | -12.2% |
| runs-b-100-flow | 搜索墙钟 (ms) | 1391/3982/3982 | 756/2405/2405 | -45.7% |
| runs-b-100-flow | 状态筛选墙钟 (ms) | 625/1183/1183 | 272/1293/1293 | -56.5% |
| runs-b-100-flow | 类型筛选墙钟 (ms) | 679/1642/1642 | 309/758/758 | -54.5% |
| runs-b-100-flow | 日期筛选墙钟 (ms) | 1023/1307/1307 | 665/1493/1493 | -35% |
| runs-b-100-flow | 快速滚动探测墙钟 (ms) | 1982/2469/2469 | 1510/1671/1671 | -23.8% |
| runs-b-100-flow | 9 次 append 总墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-100-flow | 单次 append 最大墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-100-flow | 单次 append median (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-1000-multibatch | 加载完成墙钟 (ms) | 1795/3899/3899 | 1450/2200/2200 | -19.2% |
| runs-b-1000-multibatch | 搜索墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-1000-multibatch | 状态筛选墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-1000-multibatch | 类型筛选墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-1000-multibatch | 日期筛选墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-1000-multibatch | 快速滚动探测墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-1000-multibatch | 9 次 append 总墙钟 (ms) | 3783/4750/4750 | 3386/3760/3760 | -10.5% |
| runs-b-1000-multibatch | 单次 append 最大墙钟 (ms) | 951/1188/1188 | 829/1090/1090 | -12.8% |
| runs-b-1000-multibatch | 单次 append median (ms) | 381/413/413 | 294/394/394 | -22.8% |
| runs-b-real | 加载完成墙钟 (ms) | 2058/2484/2484 | 1757/2265/2265 | -14.6% |
| runs-b-real | 搜索墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-real | 状态筛选墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-real | 类型筛选墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-real | 日期筛选墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-real | 快速滚动探测墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-real | 9 次 append 总墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-real | 单次 append 最大墙钟 (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |
| runs-b-real | 单次 append median (ms) | n/a/n/a/n/a | n/a/n/a/n/a | n/a |

- runs-b-real error_state：baseline=source-unavailable；after=source-unavailable（source-unavailable 属 Doris 503 fail-closed，不作性能对比/回归）。

## C. 分段诊断（median ms；baseline → after）

| 场景 | phase | node wall b→a | page wall b→a | input→debounce b→a | debounce→API b→a | API headers b→a | body read b→a | JSON.parse b→a | post-parse→first mutation b→a | mutation window b→a | settle tail b→a |
|---|---|---|---|---|---|---|---|---|---|---|---|
| jobs-b-real-flow | load | 1514→1806 | 1496.3→1787 | n/a→n/a | n/a→n/a | 401.3→341.3 | 10.3→9.3 | 0.3→0.3 | -0.5→-0.7 | 193.4→283.9 | 507.8→344 |
| jobs-b-real-flow | load-more | 1331→995 | 1334.2→997.1 | n/a→n/a | n/a→n/a | 139→49.5 | 1.2→1.7 | 0.3→0.2 | 16.1→5.7 | 0→0 | 412.5→387.4 |
| jobs-b-real-flow | search | 1219→1074 | 1220.7→1076.7 | 290.6→247 | 1.1→1.4 | 21→20.1 | 0.7→0.7 | 0.1→0.1 | 6→13.1 | 0→0 | 535.6→463.8 |
| jobs-b-real-flow | status-filter | 339→291 | 341.8→293.2 | n/a→n/a | n/a→n/a | 10.4→9.9 | 0.5→0.7 | 0→0 | 1.3→9.6 | 0→0 | 314.4→264.5 |
| jobs-b-real-flow | reset | 632→469 | 633.3→471 | n/a→n/a | n/a→n/a | 25.5→27.7 | 1→1.4 | 0.2→0.3 | 13.3→13.2 | 0→0 | 403.1→369.1 |
| jobs-b-real-flow | rapid-scroll | 1981→1922 | 1984.9→1923.7 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |
| jobs-b-mock-flow-2000 | load | 2963→1852 | 2939.7→1822.6 | n/a→n/a | n/a→n/a | 591.3→266.4 | 6.1→2.1 | 0.5→0.5 | 347.1→266.7 | 602.5→16.2 | 378.9→379.9 |
| jobs-b-mock-flow-2000 | load-more | 1214→583 | 1215.5→584 | n/a→n/a | n/a→n/a | 109.3→48.9 | 2.3→2.1 | 0.5→0.5 | 70.7→5.3 | 0→0 | 567.1→206.9 |
| jobs-b-mock-flow-2000 | search | 1551→990 | 1553.2→992.6 | 241.5→241.3 | 1.3→1.5 | 99.2→18.1 | 0.8→0.7 | 0.2→0.2 | 10.8→22.7 | 0→0 | 739.7→509.8 |
| jobs-b-mock-flow-2000 | status-filter | 504→301 | 506.1→302.5 | n/a→n/a | n/a→n/a | 23.9→19 | 1.6→1.5 | 0.3→0.2 | 11.2→23.8 | 0→0 | 442.1→257 |
| jobs-b-mock-flow-2000 | reset | 1407→318 | 1407.7→319.5 | n/a→n/a | n/a→n/a | 23.3→19.1 | 1.7→1.7 | 0.4→0.5 | 178.2→13.4 | 0→0 | 592.3→174 |
| jobs-b-mock-flow-2000 | rapid-scroll | 2142→1933 | 2147.6→1935.4 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |
| runs-b-100-flow | load | 2047→1797 | 1913.1→1775.3 | n/a→n/a | n/a→n/a | 331.2→369.3 | 4.4→4.6 | 0.1→0.1 | 354.1→246.7 | 13.7→12.4 | 649.6→356.2 |
| runs-b-100-flow | search | 1391→756 | 1416.6→760.4 | 241.1→241 | 0.9→1.3 | 4.7→6.6 | 1.3→0.6 | 0.1→0 | 11→11.9 | 5.6→40.3 | 467.3→253.8 |
| runs-b-100-flow | status-filter | 625→272 | 639.6→276 | n/a→n/a | n/a→n/a | 5.1→6 | 1.1→1.8 | 0→0 | 15.6→12.1 | 1.6→34.4 | 404.8→164.8 |
| runs-b-100-flow | kind-filter | 679→309 | 685.8→311.7 | n/a→n/a | n/a→n/a | 18.8→16.6 | 0.7→0.7 | 0→0 | 11.6→10.6 | 36.3→39.4 | 510.6→203.9 |
| runs-b-100-flow | date-filter | 1023→665 | 1026.3→669.2 | n/a→n/a | n/a→n/a | 125.4→16.7 | 1.3→1.2 | 0.1→0.1 | 14.7→12 | 182.6→52.4 | 459.7→418.7 |
| runs-b-100-flow | rapid-scroll | 1982→1510 | 1995→1513.7 | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a | n/a→n/a |
| runs-a-cache-multiquery | load | 1913→1732 | 1888.4→1704.3 | n/a→n/a | n/a→n/a | 309.8→331.4 | 5.5→4.2 | 0.1→0.1 | 45.1→190.6 | 14→13.1 | 444.3→427.7 |
| runs-a-cache-multiquery | search | 839→543 | 874.4→546.3 | 304.5→241.8 | 1→1.4 | 8.7→6.9 | 1.8→1.6 | 0.1→0.1 | 13.1→13.2 | 143.4→5.6 | 254.8→267.8 |
| runs-a-cache-multiquery | status-filter | 545→859 | 548→863.4 | n/a→n/a | n/a→n/a | 6→7.1 | 1.4→1.9 | 0.1→0.2 | 18.2→16.9 | 2.1→38.8 | 431→330.1 |
| runs-a-cache-multiquery | kind-filter | 682→590 | 685.9→593.5 | n/a→n/a | n/a→n/a | 18.3→18.4 | 0.9→0.9 | 0.1→0.1 | 13.2→12 | 159.1→156.3 | 423.2→393.6 |
| runs-a-cache-multiquery | date-filter | 913→702 | 916.8→707 | n/a→n/a | n/a→n/a | 16.3→16.4 | 1.2→1.4 | 0.2→0.1 | 12.4→12 | 5.6→19.6 | 634.8→445.5 |

- post-parse→first mutation + mutation window = normalize/index + Vue render/DOM patch 的合并段（无产品内部 mark 时不可再分）；settle tail 含 harness 轮询/固定 settle/state 采集，不是纯 paint；paint/presentation 以 trace style/layout self + rAF/frame/INP 观测补充；INP 与 debounce 分开报告。

### Jobs 首屏逐端点 API（不计入 /api/jobs/groups 归因；baseline→after：headers median ms / body bytes；real QA 为真实后端，mock-flow 为 mock）

| 场景 | path | baseline headers | after headers | baseline body read | after body read | baseline bytes | after bytes |
|---|---|---:|---:|---:|---:|---:|---:|
| jobs-b-real-flow | /api/auth/me | 9.2 | 6.6 | 0.7 | 176.4 | 27 | 27 |
| jobs-b-real-flow | /api/overview | 162.1 | 14.9 | n/a | n/a | n/a | n/a |
| jobs-b-real-flow | /api/chains | 226.3 | 337.7 | 8.5 | 8.6 | 1475 | 1475 |
| jobs-b-real-flow | /api/runs | 226.3 | 338.9 | 9.3 | 9.5 | 19361 | 19361 |
| jobs-b-real-flow | /api/health | 179.1 | 337.3 | n/a | n/a | n/a | n/a |
| jobs-b-real-flow | /api/connections | 179.4 | 336.9 | 8.2 | 8.2 | 1454 | 1454 |
| jobs-b-real-flow | /api/job-graph | 227 | 337.8 | 11 | 9.9 | 6564 | 6564 |
| jobs-b-real-flow | /api/jobs/groups | 401.3 | 341.3 | 10.3 | 9.3 | 53035 | 53035 |
| jobs-b-mock-flow-2000 | /api/auth/me | 149.5 | 32.6 | 1.1 | 1.9 | 24 | 24 |
| jobs-b-mock-flow-2000 | /api/overview | 4.4 | 4.4 | n/a | n/a | n/a | n/a |
| jobs-b-mock-flow-2000 | /api/jobs/groups | 591.3 | 266.4 | 6.1 | 2.1 | 133394 | 133394 |
| jobs-b-mock-flow-2000 | /api/chains | 590.7 | 393.9 | 857.7 | 126.4 | 2 | 2 |
| jobs-b-mock-flow-2000 | /api/runs | 588.8 | 393.8 | 857.8 | 68.8 | 2 | 2 |
| jobs-b-mock-flow-2000 | /api/job-graph | 588.6 | 391.8 | 857.1 | 72.7 | 23 | 23 |
| jobs-b-mock-flow-2000 | /api/connections | 591.3 | 391.6 | 856.6 | 72.4 | 2 | 2 |
| jobs-b-mock-flow-2000 | /api/health | 591.2 | 391.3 | n/a | n/a | n/a | n/a |

## 目标达成 / 未达标 / 回退

| id | 要求 | 结论 | 证据 |
|---|---|---|---|
| JOBS-A-DOM-CONST | Jobs 100 vs 2500 已加载同类型行：DOM nodes 差异目标 ≤15%（after） | **PASS** | after DOM 100=647 / 2500=647（差异 0%）；baseline 100=3273 / 2500=75273（差异 2199.8%）。after renderedRows 100=12 / 2500=12；baseline DOM 行 100=100 / 2500=2500。 |
| JOBS-A-GROUP500 | Jobs 500-child 大组：after 只渲染可视范围子任务行（非 500 全量） | **PASS** | after renderedRows=16（diag）、DOM=659；baseline 渲染 500 行（DOM 行=500、DOM=10797）。500 子任务全量在 baseline DOM 中；after 虚拟窗口只渲染可视+overscan。 |
| JOBS-A-RENDERED-WINDOW | Jobs 50…2500 已加载行：after renderedRows 由视口决定（近似恒定） | **PASS** | after renderedRows: 50=12, 100=12, 500=12, 1000=12, 2500=12；baseline 行数随加载线性（50→2500 = 50→2500 DOM 行）。 |
| JOBS-A-C-RENDER-WINDOW | Jobs 同工作量 UI：C 分段 mutation window（post-parse→DOM mutation 窗口，含 normalize/index+Vue render）随已加载行数 vs 恒定 | **INFO** | load mutation_window_ms median：baseline 50=219.2 / 2500=5170.4；after 50=15.9 / 2500=15.9（ms）。 |
| RUNS-A-STICKY | Runs 1000/5000/10000：sticky lookup 诊断次数为 O(log G)（after；baseline Round4 无计数，如实 N/A） | **PASS** | [{"loaded":1000,"groupCount":3,"lastComparisons":0,"maxComparisons":2,"lastVisitedGroups":0,"entriesScanned":0,"baseline_sticky":null},{"loaded":5000,"groupCount":14,"lastComparisons":0,"maxComparisons":4,"lastVisitedGroups":0,"entriesScanned":0,"baseline_sticky":null},{"loaded":10000,"groupCount":16,"lastComparisons":0,"maxComparisons":5,"lastVisitedGroups":0,"entriesScanned":0,"baseline_sticky":null}] |
| RUNS-A-RENDER | Runs 1000/5000/10000 已加载：baseline/after 都只渲染窗口（Round4 baseline 已虚拟化） | **INFO** | runs-a-loaded-1000: DOM rows baseline 16 → after 16; DOM nodes 725→725; scroll gap 158→276ms; blank 20→14；runs-a-loaded-5000: DOM rows baseline 16 → after 16; DOM nodes 725→725; scroll gap 329→277ms; blank 9→16；runs-a-loaded-10000: DOM rows baseline 16 → after 16; DOM nodes 725→725; scroll gap 416→258ms; blank 9→18 |
| RUNS-A-CACHE | Runs measured cache 跨多查询（search→status→kind→date resets）measuredKeyCount 有界，不随查询次数无限增长 | **PASS** | cache steps=8；baseline initial=17 final=17 max=28；after initial=17 final=17 max=28（当前查询 loaded=100、renderedRows=16）。baseline 在 search ACDOCA 后残留旧 key → 28，clear-search 仍 28，之后回到 17；after 在 search 后保持 17（旧 key 被 prune），clear-search 28，之后回到 17。两者在 1000 条/多查询探针中均未无限增长（max 28）；after 的 prune 行为与旧 key 清理有实测差异（search 后 17 vs 28），但无限增长风险本探针未复现；有界性 PASS、改进有限（如实）。 |
| RUNS-A-APPEND | Runs append-only：1000 条 10×100 多批 append 诊断（after updateStats/updateModes；baseline 无诊断 N/A） | **PASS** | after updateModes=["append"]（9 次 append 全 append，rebuiltEntries=0、suffixRebuilds=0、fullRebuilds=0）；append total 3783→3386ms（-10.5%）；append median 381→294ms；updateStats 样例={"updates":2,"appends":2,"suffixRebuilds":0,"fullRebuilds":0,"truncates":0,"sameUpdates":0,"prefixComparisons":101,"appendedEntries":201,"rebuiltEntries":0,"offsetsComputed":302,"heightBatches":1,"heightEntries":17,"heightApplied":17,"heightChangedBatches":1,"prunes":0,"prunedKeys":0}。fast path 全 append 诊断 PASS；本轮墙钟亦改善（不再回退）。 |
| JOBS-B-INP | Jobs 交互 INP/EventTiming（B 流程 n=5，phase-scoped Event Timing；目标 median≤200ms、P95≤500ms 实验室） | **NOT_MET** | Jobs B flow n=5；每 scenario/phase 取每样本该 phase 内 Event Timing 交互 duration 最大值（INP 代理），再取 5 样本 median/P95/max。mock-flow-2000：load-more 560→208（P95 1016→384）、search 888→328（P95 1104→384）、status-filter: n=0（该 select 交互无 interactionId）、reset 632→208（P95 888→864）；real-flow：load-more 856→616（P95 1064→1248）、search 712→576（P95 968→1248）、status-filter: n=0（该 select 交互无 interactionId）、reset 304→368（P95 440→760）。判定 NOT_MET（after 多 phase 中位数 >200 或 P95 >500；mock-flow 全 phase 较 baseline 改善但未全部达 ≤200/≤500；real-flow 较 baseline 混合且 P95 高）；n=5 P95≈max 仅实验室参考；INP 与 wall-clock 分开；不以 wall-clock 替代。 |
| JOBS-B-INP-NOTE | Jobs flow 的 web-vitals onINP 页面生命周期值（n=5） | **INFO** | before median=672/704；after median=616/208（ms；页面生命周期最差值，包含该样本所有交互）。 |
| RUNS-INP | Runs 搜索交互 INP（n=20 独立 context，真实键盘输入；producer=perf-trace，目标 median≤200ms、P95≤500ms、单次搜索 LongTask ≤200ms） | **PASS** | Runs search INP（producer=perf-trace，n=20 独立 context；baseline=18884 / after=18885 同款静态 stub；settle 3000+1000；真实键盘 ACDOCA 35ms）：baseline median=92 P75=280 P95=608 max=896ms；after **median=64 P75=72 P95=176 max=240ms**；after web-vitals onINP median=76 P95=248 max=544；after LongTask max=0ms；e2e median 560.5→518.5；checks 全 0（stale/mislabel/wrongRows/errors）；targets: median≤200 PASS(64)、P95≤500 PASS(176)、LongTask max≤200 PASS(0)、verdict **met**；after head 06d2cee clean/source_stable=true、served index-DCm04X3e（asset sha 8715C4F3…）。旧 8f7add8/7f55307 after 与 15:22/16:56 contended attempt 不作主证据：**contended attempt（同 head）另存 docs/audit/frontend-runs-inp-round5-after-contended.json**（median 244/P95 1288，外部 load≈79，保留为环境敏感性证据）。 |

### 自动识别的回退（after median 比 baseline 高 ≥10%；已排除诊断计数/已加载量；需逐项结合工作量阅读）

| 场景 | metric | baseline median | after median | Δ% |
|---|---|---:|---:|---:|
| jobs-a-loose-50 | heap_mb | 6.3 | 7.2 | +15.5% |
| runs-a-loaded-1000 | load_ms | 2329 | 2678 | +15% |
| runs-a-loaded-1000 | long_task_total_ms | 1617 | 2125 | +31.4% |
| runs-a-loaded-1000 | scroll_frame_gap_max_ms | 158 | 276 | +74.7% |
| runs-a-loaded-1000 | trace_script_self_ms | 626.2 | 1006.6 | +60.7% |
| runs-a-loaded-5000 | scroll_blank_frames | 9 | 16 | +77.8% |
| runs-a-loaded-10000 | heap_mb | 21.9 | 26.5 | +20.9% |
| runs-a-loaded-10000 | scroll_blank_frames | 9 | 18 | +100% |
| jobs-b-real-flow | load_ms | 1514 | 1806 | +19.3% |
| jobs-b-real-flow | scroll_frame_gap_max_ms | 254 | 348 | +37% |
| runs-b-100-flow | scroll_blank_frames | 8 | 11 | +37.5% |
| runs-b-1000-multibatch | scroll_blank_frames | 16 | 19 | +18.8% |

### 自动识别的改善（after median 比 baseline 低 ≥10%）

| 场景 | metric | baseline median | after median | Δ% |
|---|---|---:|---:|---:|
| jobs-a-loose-50 | load_ms | 3333 | 2104 | -36.9% |
| jobs-a-loose-50 | dom_nodes | 1773 | 647 | -63.5% |
| jobs-a-loose-50 | dom_nodes_after_scroll | 1773 | 647 | -63.5% |
| jobs-a-loose-50 | long_task_max_ms | 967 | 529 | -45.3% |
| jobs-a-loose-50 | long_task_total_ms | 1713 | 1066 | -37.8% |
| jobs-a-loose-50 | loaf_max_ms | 976 | 538.8 | -44.8% |
| jobs-a-loose-50 | scroll_frame_gap_max_ms | 567 | 300 | -47.1% |
| jobs-a-loose-50 | trace_style_layout_self_ms | 718.6 | 455.7 | -36.6% |
| jobs-a-loose-100 | load_ms | 3549 | 1551 | -56.3% |
| jobs-a-loose-100 | dom_nodes | 3273 | 647 | -80.2% |
| jobs-a-loose-100 | dom_nodes_after_scroll | 3273 | 647 | -80.2% |
| jobs-a-loose-100 | long_task_max_ms | 818 | 370 | -54.8% |
| jobs-a-loose-100 | long_task_total_ms | 2140 | 931 | -56.5% |
| jobs-a-loose-100 | loaf_max_ms | 824.6 | 505.3 | -38.7% |
| jobs-a-loose-100 | scroll_frame_gap_max_ms | 528 | 308 | -41.7% |
| jobs-a-loose-100 | trace_script_self_ms | 882.8 | 467.8 | -47% |
| jobs-a-loose-100 | trace_style_layout_self_ms | 1186.9 | 348.4 | -70.6% |
| jobs-a-loose-500 | load_ms | 4827 | 1877 | -61.1% |
| jobs-a-loose-500 | dom_nodes | 15273 | 647 | -95.8% |
| jobs-a-loose-500 | dom_nodes_after_scroll | 15273 | 647 | -95.8% |
| jobs-a-loose-500 | heap_mb | 12.9 | 9.1 | -29.7% |
| jobs-a-loose-500 | long_task_max_ms | 1318 | 445 | -66.2% |
| jobs-a-loose-500 | long_task_total_ms | 4533 | 1290 | -71.5% |
| jobs-a-loose-500 | loaf_max_ms | 1868.7 | 569.1 | -69.5% |
| jobs-a-loose-500 | trace_script_self_ms | 1673 | 561.8 | -66.4% |
| jobs-a-loose-500 | trace_style_layout_self_ms | 2131.8 | 438.5 | -79.4% |
| jobs-a-loose-1000 | load_ms | 6532 | 1752 | -73.2% |
| jobs-a-loose-1000 | dom_nodes | 30273 | 647 | -97.9% |
| jobs-a-loose-1000 | dom_nodes_after_scroll | 30273 | 647 | -97.9% |
| jobs-a-loose-1000 | heap_mb | 21.9 | 7.4 | -66.4% |
| jobs-a-loose-1000 | long_task_max_ms | 2803 | 462 | -83.5% |
| jobs-a-loose-1000 | long_task_total_ms | 6096 | 1232 | -79.8% |
| jobs-a-loose-1000 | loaf_max_ms | 3206.4 | 469.8 | -85.3% |
| jobs-a-loose-1000 | scroll_frame_gap_max_ms | 426 | 261 | -38.7% |
| jobs-a-loose-1000 | trace_script_self_ms | 1791.4 | 480.7 | -73.2% |
| jobs-a-loose-1000 | trace_style_layout_self_ms | 3573.9 | 268.4 | -92.5% |
| jobs-a-loose-2500 | load_ms | 9822 | 1879 | -80.9% |
| jobs-a-loose-2500 | dom_nodes | 75273 | 647 | -99.1% |
| jobs-a-loose-2500 | dom_nodes_after_scroll | 75273 | 647 | -99.1% |
| jobs-a-loose-2500 | heap_mb | 46.4 | 11.7 | -74.8% |
| jobs-a-loose-2500 | long_task_max_ms | 4807 | 292 | -93.9% |
| jobs-a-loose-2500 | long_task_total_ms | 10307 | 986 | -90.4% |
| jobs-a-loose-2500 | loaf_max_ms | 6776.8 | 380 | -94.4% |
| jobs-a-loose-2500 | scroll_frame_gap_max_ms | 444 | 225 | -49.3% |
| jobs-a-loose-2500 | trace_script_self_ms | 3115.3 | 341.4 | -89% |
| jobs-a-loose-2500 | trace_style_layout_self_ms | 5382.7 | 267.9 | -95% |
| jobs-a-group500 | load_ms | 2467 | 1553 | -37% |
| jobs-a-group500 | dom_nodes | 10797 | 659 | -93.9% |
| jobs-a-group500 | dom_nodes_after_scroll | 10797 | 659 | -93.9% |
| jobs-a-group500 | long_task_max_ms | 539 | 404 | -25% |
| jobs-a-group500 | long_task_total_ms | 2167 | 918 | -57.6% |
| jobs-a-group500 | loaf_max_ms | 807.2 | 465.6 | -42.3% |
| jobs-a-group500 | scroll_frame_gap_max_ms | 325 | 250 | -23.1% |
| jobs-a-group500 | trace_script_self_ms | 784.5 | 485 | -38.2% |
| jobs-a-group500 | trace_style_layout_self_ms | 921.3 | 271.5 | -70.5% |
| runs-a-loaded-1000 | loaf_max_ms | 886.7 | 790.9 | -10.8% |
| runs-a-loaded-1000 | scroll_blank_frames | 20 | 14 | -30% |
| runs-a-loaded-1000 | trace_style_layout_self_ms | 685.9 | 523.8 | -23.6% |
| runs-a-loaded-5000 | load_ms | 2987 | 1688 | -43.5% |
| runs-a-loaded-5000 | long_task_max_ms | 689 | 514 | -25.4% |
| runs-a-loaded-5000 | long_task_total_ms | 2945 | 1395 | -52.6% |
| runs-a-loaded-5000 | loaf_max_ms | 794 | 544.1 | -31.5% |
| runs-a-loaded-5000 | scroll_frame_gap_max_ms | 329 | 277 | -15.8% |
| runs-a-loaded-5000 | trace_script_self_ms | 1383 | 825.1 | -40.3% |
| runs-a-loaded-5000 | trace_style_layout_self_ms | 400.3 | 239.4 | -40.2% |
| runs-a-loaded-10000 | load_ms | 3054 | 1891 | -38.1% |
| runs-a-loaded-10000 | long_task_max_ms | 772 | 373 | -51.7% |
| runs-a-loaded-10000 | long_task_total_ms | 1973 | 1132 | -42.6% |
| runs-a-loaded-10000 | loaf_max_ms | 977.4 | 800.5 | -18.1% |
| runs-a-loaded-10000 | scroll_frame_gap_max_ms | 416 | 258 | -38% |
| runs-a-loaded-10000 | trace_script_self_ms | 1138.7 | 710.1 | -37.6% |
| runs-a-loaded-10000 | trace_style_layout_self_ms | 645.4 | 246.9 | -61.7% |
| jobs-b-real-flow | load_more_ms | 1331 | 995 | -25.2% |
| jobs-b-real-flow | search_ms | 1219 | 1074 | -11.9% |
| jobs-b-real-flow | status_filter_ms | 339 | 291 | -14.2% |
| jobs-b-real-flow | reset_ms | 632 | 469 | -25.8% |
| jobs-b-real-flow | event_timing_max_ms | 856 | 616 | -28% |
| jobs-b-real-flow | long_task_total_ms | 1645 | 1379 | -16.2% |
| jobs-b-real-flow | loaf_max_ms | 648.9 | 539.5 | -16.9% |
| jobs-b-real-flow | trace_script_self_ms | 974.1 | 690.5 | -29.1% |
| jobs-b-real-flow | trace_style_layout_self_ms | 1288.4 | 743.8 | -42.3% |
| jobs-b-mock-flow-2000 | load_ms | 2963 | 1852 | -37.5% |
| jobs-b-mock-flow-2000 | load_more_ms | 1214 | 583 | -52% |
| jobs-b-mock-flow-2000 | search_ms | 1551 | 990 | -36.2% |
| jobs-b-mock-flow-2000 | status_filter_ms | 504 | 301 | -40.3% |
| jobs-b-mock-flow-2000 | reset_ms | 1407 | 318 | -77.4% |
| jobs-b-mock-flow-2000 | event_timing_max_ms | 888 | 336 | -62.2% |
| jobs-b-mock-flow-2000 | inp_ms | 704 | 208 | -70.5% |
| jobs-b-mock-flow-2000 | long_task_max_ms | 774 | 648 | -16.3% |
| jobs-b-mock-flow-2000 | long_task_total_ms | 3575 | 1816 | -49.2% |
| jobs-b-mock-flow-2000 | loaf_max_ms | 883.7 | 654.6 | -25.9% |
| jobs-b-mock-flow-2000 | scroll_frame_gap_max_ms | 449 | 258 | -42.5% |
| jobs-b-mock-flow-2000 | trace_script_self_ms | 1954.7 | 969.9 | -50.4% |
| jobs-b-mock-flow-2000 | trace_style_layout_self_ms | 1828.5 | 930.8 | -49.1% |
| runs-b-100-flow | load_ms | 2047 | 1797 | -12.2% |
| runs-b-100-flow | search_ms | 1391 | 756 | -45.7% |
| runs-b-100-flow | status_filter_ms | 625 | 272 | -56.5% |
| runs-b-100-flow | kind_filter_ms | 679 | 309 | -54.5% |
| runs-b-100-flow | date_filter_ms | 1023 | 665 | -35% |
| runs-b-100-flow | rapid_scroll_ms | 1982 | 1510 | -23.8% |
| runs-b-100-flow | event_timing_max_ms | 696 | 408 | -41.4% |
| runs-b-100-flow | inp_ms | 696 | 408 | -41.4% |
| runs-b-100-flow | long_task_max_ms | 620 | 556 | -10.3% |
| runs-b-100-flow | long_task_total_ms | 1934 | 1482 | -23.4% |
| runs-b-100-flow | trace_script_self_ms | 1049.6 | 838.6 | -20.1% |
| runs-b-100-flow | trace_style_layout_self_ms | 1054.3 | 880.7 | -16.5% |
| runs-b-1000-multibatch | load_ms | 1795 | 1450 | -19.2% |
| runs-b-1000-multibatch | append_total_ms | 3783 | 3386 | -10.5% |
| runs-b-1000-multibatch | append_max_ms | 951 | 829 | -12.8% |
| runs-b-1000-multibatch | append_median_ms | 381 | 294 | -22.8% |
| runs-b-1000-multibatch | event_timing_max_ms | 440 | 248 | -43.6% |
| runs-b-1000-multibatch | inp_ms | 440 | 200 | -54.5% |
| runs-b-1000-multibatch | long_task_total_ms | 1170 | 961 | -17.9% |
| runs-b-1000-multibatch | loaf_max_ms | 726.2 | 618.4 | -14.8% |
| runs-b-1000-multibatch | scroll_frame_gap_max_ms | 395 | 355 | -10.1% |
| runs-b-1000-multibatch | trace_script_self_ms | 861.3 | 502.5 | -41.7% |
| runs-b-1000-multibatch | trace_style_layout_self_ms | 610.4 | 388.1 | -36.4% |
| runs-b-real | load_ms | 2058 | 1757 | -14.6% |
| runs-b-real | long_task_max_ms | 673 | 538 | -20.1% |
| runs-b-real | long_task_total_ms | 1233 | 841 | -31.8% |
| runs-b-real | loaf_max_ms | 701.1 | 557.1 | -20.5% |
| runs-b-real | trace_script_self_ms | 664.8 | 532.9 | -19.8% |
| runs-b-real | trace_style_layout_self_ms | 613.9 | 490.3 | -20.1% |

## Runs INP n≥10–20（producer=perf-trace）

- files: baseline `docs/audit/frontend-runs-inp-round5-baseline.json`；after `docs/audit/frontend-runs-inp-round5-after.json`
- 本 compare 仅引用 perf-trace 的独立 n=20 INP 产物（不重复采样）；具体 median/P75/P95/max 与 traces 以该文件及 perf-trace 报告为准。
```json
{
 "baseline_candidates": [
  {
   "path": ".targets.inp_median_ms",
   "v": 92
  },
  {
   "path": ".targets.inp_p95_ms",
   "v": 608
  },
  {
   "path": ".targets.inp_max_ms",
   "v": 896
  },
  {
   "path": ".summary.search_inp_ms",
   "v": {
    "n": 20,
    "min": 88,
    "median": 92,
    "p75": 280,
    "p95": 608,
    "max": 896,
    "mean": 232.8,
    "samples": [
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     96,
     96,
     96,
     144,
     280,
     392,
     568,
     600,
     608,
     896
    ]
   }
  },
  {
   "path": ".summary.web_vitals_oninp_ms",
   "v": {
    "n": 20,
    "min": 88,
    "median": 120,
    "p75": 464,
    "p95": 608,
    "max": 896,
    "mean": 280.8,
    "samples": [
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     96,
     96,
     144,
     224,
     352,
     392,
     464,
     472,
     568,
     600,
     608,
     896
    ]
   }
  },
  {
   "path": ".summary.typing_inp_ms",
   "v": {
    "n": 20,
    "min": 88,
    "median": 92,
    "p75": 280,
    "p95": 608,
    "max": 896,
    "mean": 232.8,
    "samples": [
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     88,
     96,
     96,
     96,
     144,
     280,
     392,
     568,
     600,
     608,
     896
    ]
   }
  }
 ],
 "after_candidates": [
  {
   "path": ".targets.inp_median_ms",
   "v": 64
  },
  {
   "path": ".targets.inp_p95_ms",
   "v": 176
  },
  {
   "path": ".targets.inp_max_ms",
   "v": 240
  },
  {
   "path": ".summary.search_inp_ms",
   "v": {
    "n": 20,
    "min": 64,
    "median": 64,
    "p75": 72,
    "p95": 176,
    "max": 240,
    "mean": 94.4,
    "samples": [
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     72,
     168,
     168,
     168,
     176,
     240
    ]
   }
  },
  {
   "path": ".summary.web_vitals_oninp_ms",
   "v": {
    "n": 20,
    "min": 64,
    "median": 76,
    "p75": 168,
    "p95": 248,
    "max": 544,
    "mean": 138.4,
    "samples": [
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     72,
     80,
     96,
     168,
     168,
     168,
     208,
     208,
     232,
     248,
     544
    ]
   }
  },
  {
   "path": ".summary.typing_inp_ms",
   "v": {
    "n": 20,
    "min": 64,
    "median": 64,
    "p75": 72,
    "p95": 176,
    "max": 240,
    "mean": 94.4,
    "samples": [
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     64,
     72,
     168,
     168,
     168,
     176,
     240
    ]
   }
  },
  {
   "path": ".attempt_history.contended_attempt.summary.inp_median_ms",
   "v": 244
  },
  {
   "path": ".attempt_history.contended_attempt.summary.inp_p75_ms",
   "v": 632
  },
  {
   "path": ".attempt_history.contended_attempt.summary.inp_p95_ms",
   "v": 1288
  },
  {
   "path": ".attempt_history.contended_attempt.summary.inp_max_ms",
   "v": 1488
  }
 ],
 "after_summary": {
  "measured_runs_requested": 20,
  "measured_runs_completed": 20,
  "measured_runs_ok": 20,
  "search_inp_ms": {
   "n": 20,
   "min": 64,
   "median": 64,
   "p75": 72,
   "p95": 176,
   "max": 240,
   "mean": 94.4,
   "samples": [
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    72,
    168,
    168,
    168,
    176,
    240
   ]
  },
  "web_vitals_oninp_ms": {
   "n": 20,
   "min": 64,
   "median": 76,
   "p75": 168,
   "p95": 248,
   "max": 544,
   "mean": 138.4,
   "samples": [
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    72,
    80,
    96,
    168,
    168,
    168,
    208,
    208,
    232,
    248,
    544
   ]
  },
  "typing_inp_ms": {
   "n": 20,
   "min": 64,
   "median": 64,
   "p75": 72,
   "p95": 176,
   "max": 240,
   "mean": 94.4,
   "samples": [
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    64,
    72,
    168,
    168,
    168,
    176,
    240
   ]
  },
  "search_e2e_node_ms": {
   "n": 20,
   "min": 516,
   "median": 518.5,
   "p75": 574,
   "p95": 1145,
   "max": 1231,
   "mean": 629.4,
   "samples": [
    516,
    516,
    517,
    517,
    517,
    518,
    518,
    518,
    518,
    518,
    519,
    521,
    522,
    534,
    574,
    650,
    785,
    933,
    1145,
    1231
   ]
  },
  "typing_node_ms": {
   "n": 20,
   "min": 238,
   "median": 241.5,
   "p75": 245,
   "p95": 652,
   "max": 898,
   "mean": 322.8,
   "samples": [
    238,
    238,
    238,
    239,
    240,
    240,
    241,
    241,
    241,
    241,
    242,
    242,
    243,
    243,
    245,
    359,
    369,
    566,
    652,
    898
   ]
  },
  "after_typing_to_applied_node_ms": {
   "n": 20,
   "min": 275,
   "median": 279,
   "p75": 281,
   "p95": 426,
   "max": 579,
   "mean": 306.6,
   "samples": [
    275,
    275,
    276,
 
```


### Runs INP contended attempt（保留，不作主证据）
- 同最终 head 06d2cee/同 dist 的第一次 after（16:51–16:56）在外部负载 load≈79 下测得：INP median 244 / P95 1288 / max 1488ms、e2e median 1621.5、LongTask max 447、checks 0；因环境争用判为 contended，**另存 `docs/audit/frontend-runs-inp-round5-after-contended.json` + traces `runs-inp-after-contended/`**，未当主证据；安静重跑（17:04，base 18885）覆盖主 after 文件并达标：median 64/P95 176/max 240ms、LongTask max 0、verdict met。两者均为真实测量、原始样本全保留。

## Caveats / Limitations（必须与数字一起阅读）

- **A 夹具不是真实分页**：Jobs N 行/ Runs 1000/5000/10000 loaded-state 都使用“首响应一次返回 N 条（超 limit 的 non-contract 夹具）”；仅用于相同已加载数据量下 UI 渲染/滚动/DOM/heap/sticky 对比，不代表真实 cursor 每批 50/100 的加载性能；真实多批加载见 B（Jobs mock-flow-2000/real-flow, Runs 1000-multibatch）。
- **A 与 B 不是同一工作量**：A 比较同已加载行数；B 首屏是真实 50 条/页（Jobs）与真实 100 条/批（Runs）的端到端流程；B 的 wall-clock 含真实/mock 网络等待与页面 boot，不能与 A 的 N 行渲染直接相减或互相替代。
- **baseline 是 Round4 old dist**（index-CL5yjbTK.js sha 133c117d…，静态快照 r5-baseline-dist），after 是 Round5 最终 build（见 build.after）；baseline 在采样时工作树因其它 agent 并行修改产品代码为 dirty（source_stable=false），但 baseline 始终由静态快照服务，不受工作树影响；authoritative 身份是快照 index JS SHA。after 的 source_state/source_stable 以 JSON 为准（最终代码 clean 时 source_stable=true）。
- A 的 `/api/**` 全部 mock（含配套接口）；A load 墙钟仍含页面 boot/bundle 解析与 mock route 传输等待（大 fixture 响应 2500/10000 条 payload 较大），不能只看 load 墙钟判定渲染成本：同时看 C 的 post-parse→mutation window、DOM、renderedRows、heap、scroll。
- B-real 使用 QA 18877 真实只读数据与后端（baseline 走静态旧 dist + proxy 到同一 QA；after 直连 QA 新 build）；QA 数据/后端状态在 baseline/after 间可能随时间/其它验证变化；Jobs real QA 数据规模小（首屏 69 行/50 entries），不能当大数据性能；B-real 的配套 API 耗时逐端点记录（jobs-first-screen-api-each），不归因 /api/jobs/groups。
- B mock Jobs 2000 数据集与 B mock Runs 100/1000 均为确定性合成数据（真实形状克隆）；非真实 Doris/HANA/生产数据。
- runs-b-real 在 Doris 不可用时按契约 503 source-unavailable → 记录 error_state，不作性能对比/回归（baseline/after 均记录实际值）；如 after 有真实数据再按实际 JSON 解读。
- Runs INP n≥10–20 独立 context 真实键盘输入由 perf-trace 产出（scripts/frontend_runs_inp_round5.mjs → docs/audit/frontend-runs-inp-round5-{baseline,after}.json + traces）；本 compare 的 runs_inp 字段在文件存在时引用并注明 producer=perf-trace；若尚无文件则明确 pending，不伪造。runs-b-100-flow 的 n=5 INP 仅端到端/分段参考。
- Round4 baseline 的 __D2X_RUNS_VIRTUAL__.snapshot() 无 sticky 计数/updateStats/appendHistory/groupEntryIndicesLength → baseline 这些指标 N/A（不伪造）；after 诊断计数用于证明 O(log G)/append fast path，最终 O(log G) 仍依赖 perf-trace 单测/组件诊断。Jobs Round4 baseline 无 __D2X_JOBS_VIRTUAL__ → after diag 的 renderedEntries/renderedRows/loadedRows 等 baseline N/A，用 DOM 行数与 DOM nodes 对照。
- C 的 input→debounce 使用 setTimeout(150–900ms) 包裹 + 最后一个 input 事件估算；API headers/body/parse 用 fetch/Response.text/JSON.parse 包裹；DOM mutation 窗口用 MutationObserver 批处理；无产品内部 mark 时 normalize/index 与 Vue render 不可严格再分，合并报告。settle tail 含 harness 轮询/固定 settle/state 采集，不是纯 paint；paint/presentation 参考 trace layout/style 与 rAF/INP。
- A 的 scroll 探针用页面 rAF 将 scroller 从起点→底部→起点（约 1.2–1.6s，2 legs），逐帧读取可见行检测空白/重复/重叠/max frame gap；探针本身有开销（尤其 baseline 2500 行/DOM 75k 时每帧读 rects），frame gap 绝对值包含探针成本；同法 baseline/after 比较；真实滚动行为/无空白最终验收仍看实现与 E2E 测试。
- 统计：P75/P95 nearest-rank；n=5 时 P95=max，仅实验室参考，不是 RUM percentile；P75 在 n=5 是第 4 个值，亦不稳定；真实用户 P75/P95/INP 需 RUM。
- headless Edge + --disable-gpu，真实 GPU=false（SwiftShader/ANGLE 软件渲染）；不能代表真实 GPU/真实设备/真实用户。run-to-run 变异大（尤其 2500/group500/10000 baseline 与软件渲染帧呈现），应同时看 median/P95/max 与原始 samples。
- **regressions 列表是自动按 after median 比 baseline 高 ≥10% 生成**（latency/DOM/heap/LT/INP/scroll 等）；已排除诊断计数/已加载量/非可比项；必须逐项阅读并结合 A 不同工作量/夹具/负载说明；有回退场景不得被平均掩盖（JSON 全部列出）。

## 原始证据/traces
```json
{
  "files": {
    "jobsBase": "docs/audit/frontend-perf-round5-jobs-baseline.json",
    "jobsAfter": "docs/audit/frontend-perf-round5-jobs-after.json",
    "runsBase": "docs/audit/frontend-perf-round5-runs-baseline.json",
    "runsAfter": "docs/audit/frontend-perf-round5-runs-after.json",
    "inp_baseline": "docs/audit/frontend-runs-inp-round5-baseline.json",
    "inp_after": "docs/audit/frontend-runs-inp-round5-after.json"
  },
  "traces": {
    "jobs_baseline": "docs/audit/frontend-perf-round5-traces/jobs/baseline-*.trace.json.gz",
    "jobs_after": "docs/audit/frontend-perf-round5-traces/jobs/after-*.trace.json.gz",
    "runs_baseline": "docs/audit/frontend-perf-round5-traces/runs/baseline-*.trace.json.gz",
    "runs_after": "docs/audit/frontend-perf-round5-traces/runs/after-*.trace.json.gz",
    "counts": {
      "jobs_baseline": 40,
      "jobs_after": 40,
      "runs_baseline": 35,
      "runs_after": 35
    }
  }
}
```

> 本报告为 headless Edge + SwiftShader 软件渲染 + 实验室单机数据，非真实 GPU / 非真实用户 RUM；Jobs/Runs mock 数据不代表真实 Doris/HANA；P95（n=5）=max 仅参考；所有异常/原始样本/trace 均保留在证据 JSON 与 traces 目录。
