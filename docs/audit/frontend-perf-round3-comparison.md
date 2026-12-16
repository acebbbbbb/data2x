# DATA2X PERF-01 Round 3 — baseline → after 对比（自动生成）

生成：2026-12-16T16:22:17.275Z；baseline：`docs/audit/frontend-perf-baseline-round3-final.json`；after：`docs/audit/frontend-perf-after-round3-final.json`；对比 JSON：`docs/audit/frontend-perf-round3-comparison.json`

环境：browser 159.0.4402.55 → 159.0.4402.55；rendering software → software；gpu_verified false/false；DPR 1/1；served index /assets/index-BcLho6YF.js → /assets/index-CwvKSD9e.js；**comparable=true**。

- 同一浏览器/同一软件渲染/同一 DPR/两边 served assets 稳定/前后 bundle 不同 → 可作为同环境前后对比；仍为 headless 软件渲染实验室数据，不是真实用户 P75。
- n=3（warmup 1 + measured 3，全新 context）；P95=max；headless 软件渲染实验室数据 ≠ 真实用户 P75。

## jobs-list-2000-mock · desktop（1440×900）
- 数据源：mocked；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: load | 16579 ms | 2099 ms | -87.3% | 18716 | 2554 |
| phase: search-input | 2172 ms | 956 ms | -56% | 2460 | 972 |
| phase: status-filter | 1075 ms | 176 ms | -83.6% | 1159 | 328 |
| INP(onINP) median | 704 | 184 | -73.9% | — | — |
| per-sample max interaction median | 704 | 184 | -73.9% | — | — |
| LongTask max (median of per-sample max) | 12946 | 249 | -98.1% | — | — |
| LongTask max (worst sample) | 13328 | 543 | -95.9% | — | — |
| LongTask total (median) | 15245 | 1057 | -93.1% | — | — |
| LoAF blocking max (median) | 13216.6 | 377.8 | -97.1% | — | — |
| API count (median) | 8 | 8 | 0% | — | — |
| DOM nodes (median) | 533 | 533 | 0% | — | — |
| JS heap used MB (median) | 13.27 | 14.24 | +7.3% | — | — |

trace：baseline baseline-jobs-list-2000-mock-desktop.trace.json.gz；after after-jobs-list-2000-mock-desktop.trace.json.gz

## jobs-list-real · desktop（1440×900）
- 数据源：real；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: load | 3822 ms | 2206 ms | -42.3% | 5129 | 2618 |
| phase: search-input | 3328 ms | 1081 ms | -67.5% | 3874 | 1565 |
| phase: status-filter | 904 ms | 97 ms | -89.3% | 970 | 179 |
| INP(onINP) median | 2080 | 416 | -80% | — | — |
| per-sample max interaction median | 2080 | 416 | -80% | — | — |
| LongTask max (median of per-sample max) | 1327 | 580 | -56.3% | — | — |
| LongTask max (worst sample) | 1691 | 750 | -55.6% | — | — |
| LongTask total (median) | 3393 | 992 | -70.8% | — | — |
| LoAF blocking max (median) | 1282 | 533.4 | -58.4% | — | — |
| API count (median) | 8 | 8 | 0% | — | — |
| DOM nodes (median) | 280 | 280 | 0% | — | — |
| JS heap used MB (median) | 7.41 | 7.38 | -0.4% | — | — |

trace：baseline baseline-jobs-list-real-desktop.trace.json.gz；after after-jobs-list-real-desktop.trace.json.gz

## jobs-list-2000-mock-mobile · mobile（390×844）
- 数据源：mocked；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: load | 16346 ms | 1303 ms | -92% | 22054 | 1553 |
| phase: search-input | 1863 ms | 548 ms | -70.6% | 2155 | 885 |
| phase: status-filter | 855 ms | 78 ms | -90.9% | 882 | 196 |
| INP(onINP) median | 24 | 40 | +66.7% | — | — |
| per-sample max interaction median | 24 | 40 | +66.7% | — | — |
| LongTask max (median of per-sample max) | 11721 | 252 | -97.9% | — | — |
| LongTask max (worst sample) | 16473 | 338 | -97.9% | — | — |
| LongTask total (median) | 14916 | 512 | -96.6% | — | — |
| LoAF blocking max (median) | 11985.6 | 312 | -97.4% | — | — |
| API count (median) | 8 | 8 | 0% | — | — |
| DOM nodes (median) | 534 | 534 | 0% | — | — |
| JS heap used MB (median) | 14.06 | 12.13 | -13.7% | — | — |

trace：baseline baseline-jobs-list-2000-mock-mobile-mobile.trace.json.gz；after after-jobs-list-2000-mock-mobile-mobile.trace.json.gz

## job-open-real · desktop（1440×900）
- 数据源：real；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: load-list | 4083 ms | 2419 ms | -40.8% | 4973 | 3089 |
| phase: click-edit-to-form-ready | 4529 ms | 2453 ms | -45.8% | 5395 | 2663 |
| phase: close-dialog | 1451 ms | 416 ms | -71.3% | 1894 | 1137 |
| INP(onINP) median | 704 | 520 | -26.1% | — | — |
| per-sample max interaction median | 704 | 520 | -26.1% | — | — |
| LongTask max (median of per-sample max) | 1226 | 1053 | -14.1% | — | — |
| LongTask max (worst sample) | 1418 | 1182 | -16.6% | — | — |
| LongTask total (median) | 2454 | 2343 | -4.5% | — | — |
| LoAF blocking max (median) | 1181.5 | 1007.9 | -14.7% | — | — |
| API count (median) | 17 | 17 | 0% | — | — |
| DOM nodes (median) | 1037 | 1037 | 0% | — | — |
| JS heap used MB (median) | 8.41 | 8.85 | +5.2% | — | — |

trace：baseline baseline-job-open-real-desktop.trace.json.gz；after after-job-open-real-desktop.trace.json.gz

## tables-search · desktop（1440×900）
- 数据源：mixed；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: open-editor | 3898 ms | 2429 ms | -37.7% | 4710 | 2727 |
| phase: picker-click-and-type-T_18-to-suggestions | 2256 ms | 974 ms | -56.8% | 3239 | 1247 |
| phase: select-suggestion-to-applied | 1245 ms | 245 ms | -80.3% | 1358 | 667 |
| phase: apply-existing-to-columns-loaded | 1126 ms | 661 ms | -41.3% | 1236 | 822 |
| INP(onINP) median | 1048 | 416 | -60.3% | — | — |
| per-sample max interaction median | 1048 | 416 | -60.3% | — | — |
| LongTask max (median of per-sample max) | 843 | 520 | -38.3% | — | — |
| LongTask max (worst sample) | 1115 | 715 | -35.9% | — | — |
| LongTask total (median) | 2824 | 1508 | -46.6% | — | — |
| LoAF blocking max (median) | 816.6 | 616.3 | -24.5% | — | — |
| API count (median) | 24 | 20 | -16.7% | — | — |
| DOM nodes (median) | 1478 | 1482 | +0.3% | — | — |
| JS heap used MB (median) | 8.42 | 10.44 | +24% | — | — |

trace：baseline baseline-tables-search-desktop.trace.json.gz；after after-tables-search-desktop.trace.json.gz

## target-switch · desktop（1440×900）
- 数据源：mixed；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: open-editor | 4477 ms | 2229 ms | -50.2% | 5062 | 2606 |
| phase: change-connection-to-999-ready | 250 ms | 83 ms | -66.8% | 606 | 84 |
| LongTask max (median of per-sample max) | 592 | 541 | -8.6% | — | — |
| LongTask max (worst sample) | 837 | 644 | -23.1% | — | — |
| LongTask total (median) | 1721 | 964 | -44% | — | — |
| LoAF blocking max (median) | 547.4 | 600.2 | +9.6% | — | — |
| API count (median) | 15 | 15 | 0% | — | — |
| DOM nodes (median) | 1469 | 1473 | +0.3% | — | — |
| JS heap used MB (median) | 7.29 | 7.78 | +6.7% | — | — |

trace：baseline baseline-target-switch-desktop.trace.json.gz；after after-target-switch-desktop.trace.json.gz

## edit-save · desktop（1440×900）
- 数据源：mixed；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: open-editor | 7043 ms | 2485 ms | -64.7% | 7467 | 3569 |
| phase: fill-name | 245 ms | 26 ms | -89.4% | 246 | 183 |
| phase: click-save-to-jobs-list | 4635 ms | 1674 ms | -63.9% | 5427 | 1796 |
| INP(onINP) median | 760 | 360 | -52.6% | — | — |
| per-sample max interaction median | 760 | 360 | -52.6% | — | — |
| LongTask max (median of per-sample max) | 1265 | 499 | -60.6% | — | — |
| LongTask max (worst sample) | 1568 | 584 | -62.8% | — | — |
| LongTask total (median) | 4502 | 1465 | -67.5% | — | — |
| LoAF blocking max (median) | 1426.1 | 537.1 | -62.3% | — | — |
| API count (median) | 19 | 19 | 0% | — | — |
| DOM nodes (median) | 1053 | 1053 | 0% | — | — |
| JS heap used MB (median) | 9.03 | 10.52 | +16.5% | — | — |

trace：baseline baseline-edit-save-desktop.trace.json.gz；after after-edit-save-desktop.trace.json.gz

## runs-history · desktop（1440×900）
- 数据源：real；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: load | 6403 ms | 2385 ms | -62.8% | 6872 | 2545 |
| load-more-1 | 3864 | — | — | — | — |
| load-more-2 | 2473 | — | — | — | — |
| load-more-3 | 3254 | — | — | — | — |
| load-more-4 | 4742 | — | — | — | — |
| load-more-5 | 5524 | — | — | — | — |
| keyword-search | 5449 | — | — | — | — |
| status-filter | 1573 | — | — | — | — |
| LongTask max (median of per-sample max) | 1706 | 729 | -57.3% | — | — |
| LongTask max (worst sample) | 1911 | 768 | -59.8% | — | — |
| LongTask total (median) | 15057 | 768 | -94.9% | — | — |
| LoAF blocking max (median) | 2400.1 | 684.5 | -71.5% | — | — |
| API count (median) | 23 | 6 | -73.9% | — | — |
| DOM nodes (median) | 2090 | 1988 | -4.9% | — | — |
| JS heap used MB (median) | 27.15 | 6.18 | -77.2% | — | — |

trace：baseline baseline-runs-history-desktop.trace.json.gz；after after-runs-history-desktop.trace.json.gz

## runs-history-table · desktop（1440×900）
- 数据源：real；measured ok：baseline 3/3 / after 3/3

| 阶段/指标 | baseline median | after median | change | baseline max | after max |
|---|---:|---:|---:|---:|---:|
| phase: load | 5966 ms | 2445 ms | -59% | 6328 | 3005 |
| phase: load-more-1 | 2826 ms | 998 ms | -64.7% | 3370 | 1024 |
| phase: load-more-2 | 1582 ms | 814 ms | -48.5% | 2366 | 959 |
| phase: load-more-3 | 2840 ms | 455 ms | -84% | 3324 | 469 |
| phase: load-more-4 | 2629 ms | 501 ms | -80.9% | 3020 | 527 |
| phase: load-more-5 | 2400 ms | 665 ms | -72.3% | 3147 | 807 |
| phase: keyword-search | 3520 ms | 1677 ms | -52.4% | 3778 | 2923 |
| phase: status-filter | 1439 ms | 829 ms | -42.4% | 1808 | 869 |
| INP(onINP) median | 1272 | 816 | -35.8% | — | — |
| per-sample max interaction median | 1272 | 816 | -35.8% | — | — |
| LongTask max (median of per-sample max) | 1476 | 514 | -65.2% | — | — |
| LongTask max (worst sample) | 2088 | 1312 | -37.2% | — | — |
| LongTask total (median) | 8100 | 3613 | -55.4% | — | — |
| LoAF blocking max (median) | 1802.9 | 469.4 | -74% | — | — |
| API count (median) | 17 | 13 | -23.5% | — | — |
| DOM nodes (median) | 2087 | 2327 | +11.5% | — | — |
| JS heap used MB (median) | 29.33 | 8.27 | -71.8% | — | — |

trace：baseline baseline-runs-history-table-desktop.trace.json.gz；after after-runs-history-table-desktop.trace.json.gz

## 限制
- headless 软件渲染（gpu_verified=false），不是真实 GPU 性能；不代表生产用户 P75。
- Mock 数据（Jobs 2000 条、Doris 2500/120 张表）与真实 QA 数据分场景标注；不代表真实 Doris/HANA 延迟。
- 390×844 为视口模拟，不是真实触屏/移动 CPU。
- baseline 为 b80b104 HEAD 重建的旧前端 + 18879 反代旧后端；旧 QA dist 在采集前被其他 agent 的 build 覆盖，无法原样重放旧 bundle（同源码重建）。baseline 采集期间主工作区有其它 agent 未提交改动，故 worktree_clean/source_stable=false；基线 served assets 自身稳定（served_assets_stable=true）。
- after 若后端仍是旧二进制，/api/runs/all cursor 请求会得到旧响应并自动回退 legacy 按天分页，Runs 的 API 数量/长任务未必体现 cursor 收益；需在 after 证据的 backend/qa 字段核对。
- 共享机器上其它 agent 构建/测试会带来噪声；每场景保留全部原始 samples（见两份 JSON）。
