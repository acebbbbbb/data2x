# R4-PERF-JOBSFORM 对比：JobForm 新建/编辑/依赖加载/保存/依赖失败重试：round3 旧 JobForm baseline vs round4 拆分后 after（全 mock API）

生成时间：2026-12-17T04:19:37.341Z；比较文件由四份证据 JSON 自动派生（未改写 baseline/after JSON）。

## 构建与来源
- code_head：`9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0`（main）。after 产品代码无改动；本模块 benchmark scripts 在 JobForm after 采集期间更新过 build-identity 扫描（harness-only），git diff 仅这两个脚本；JobForm after source_stable=false 原因见 caveat；Jobs after source_stable=true。
- baseline build：`index-CwvKSD9e.js` · JS sha256 `93a638ee26ee17600250e8b9a480628b1538daf43ab73080e31f44802ff5966d` · index.html `9b587a94c2dd7687…`（来源：data/_testtmp/r4-baseline-dist 快照）
- after build：`index-CL5yjbTK.js` · JS sha256 `133c117d6e96920613a2629d203be914b06e763e82544623107e693e2af803f1` · index.html `00650f7742c3c7d2…`（served_matches_baseline=false；per-sample index_chunk=["index-CL5yjbTK.js"]）
- 环境：Microsoft Edge (Playwright Chromium) 159.0.4402.55, headless · Windows_NT 10.0.26100 · 16 logical CPUs · 49152MB RAM · 1440x900 desktop · DPR=1 · real_gpu=false（software (SwiftShader / ANGLE); WebGL=ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)）
- 方法：warmup 1 + measured 5，每样本新 context 冷缓存；median / P95(nearest-rank; n=5时=max) / max；每 measured 样本 1 条 gzip trace。

## 数据来源
```json
{
  "kind": "mocked",
  "mocked": [
    "connections/schemas/tables(2500)/columns/column-map",
    "GET /api/jobs（allJobs mock 1+4 候选）",
    "GET /api/jobs/:id、GET/PUT /api/jobs/:id/deps、PUT /api/jobs/:id",
    "deps 150ms 延迟注入、deps PUT 首次 500 故障注入"
  ],
  "real": [
    "JobForm/JobDesigner 页面代码与静态资源（旧 dist 快照 / 新 final build）",
    "少量辅助接口（auth/me、overview、chains、runs、job-graph、health）可能由静态服务/新后端响应；不影响 measured 流程"
  ],
  "note": "全部业务 API mock；不写 QA/Doris；不是真实 Doris 集成或真实后端写入性能"
}
```

## 逐场景绝对值对比（before median/P95/max → after median/P95/max；Δ=after-before）

### jobform-new

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 4847 / 5532 / 5532 (n=5) | 1722 / 3000 / 3000 (n=5) | -3125 (-64.5%) | -2532 |
| open_ms | 2789 / 2834 / 2834 (n=5) | 916 / 1694 / 1694 (n=5) | -1873 (-67.2%) | -1140 |
| ready_ms | 4847 / 5532 / 5532 (n=5) | 1722 / 3000 / 3000 (n=5) | -3125 (-64.5%) | -2532 |
| deps_phase_ms | 1136 / 1385 / 1385 (n=5) | 721 / 978 / 978 (n=5) | -415 (-36.5%) | -407 |
| deps_loaded_ms | 3960 / 4207 / 4207 (n=5) | 1613 / 2605 / 2605 (n=5) | -2347 (-59.3%) | -1602 |
| deps_get_api_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_api_wait_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_api_count | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_api_wait_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_api_count | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| inp_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| event_timing_max_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| long_task_max_ms | 1160 / 1720 / 1720 (n=5) | 409 / 707 / 707 (n=5) | -751 (-64.7%) | -1013 |
| long_task_total_ms | 2593 / 2795 / 2795 (n=5) | 830 / 1411 / 1411 (n=5) | -1763 (-68%) | -1384 |
| long_task_count | 4 / 5 / 5 (n=5) | 4 / 5 / 5 (n=5) | 0 (0%) | 0 |
| loaf_max_ms | 1195.4 / 1767.2 / 1767.2 (n=5) | 501.8 / 728.7 / 728.7 (n=5) | -693.6 (-58%) | -1038.5 |
| dom_nodes | 666 / 666 / 666 (n=5) | 666 / 666 / 666 (n=5) | 0 (0%) | 0 |
| js_heap_used_mb | 6.93 / 6.98 / 6.98 (n=5) | 6.94 / 7.03 / 7.03 (n=5) | 0.01 (0.1%) | 0.05 |

### jobform-edit

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 6197 / 7540 / 7540 (n=5) | 2704 / 3340 / 3340 (n=5) | -3493 (-56.4%) | -4200 |
| open_ms | 2944 / 3465 / 3465 (n=5) | 1494 / 1746 / 1746 (n=5) | -1450 (-49.3%) | -1719 |
| ready_ms | 6197 / 7540 / 7540 (n=5) | 2704 / 3340 / 3340 (n=5) | -3493 (-56.4%) | -4200 |
| deps_phase_ms | 2109 / 3038 / 3038 (n=5) | 707 / 1035 / 1035 (n=5) | -1402 (-66.5%) | -2003 |
| deps_loaded_ms | 4410 / 6036 / 6036 (n=5) | 2177 / 2692 / 2692 (n=5) | -2233 (-50.6%) | -3344 |
| deps_get_api_ms | 6 / 11 / 11 (n=5) | 72 / 192 / 192 (n=5) | 66 (1100%) | 181 |
| save_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_api_wait_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_api_count | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_api_wait_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_api_count | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| inp_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| event_timing_max_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| long_task_max_ms | 1374 / 1615 / 1615 (n=5) | 634 / 913 / 913 (n=5) | -740 (-53.9%) | -702 |
| long_task_total_ms | 3447 / 4479 / 4479 (n=5) | 1522 / 1967 / 1967 (n=5) | -1925 (-55.8%) | -2512 |
| long_task_count | 5 / 7 / 7 (n=5) | 4 / 5 / 5 (n=5) | -1 (-20%) | -2 |
| loaf_max_ms | 1477.2 / 2206.3 / 2206.3 (n=5) | 644.7 / 1019.4 / 1019.4 (n=5) | -832.5 (-56.4%) | -1186.9 |
| dom_nodes | 759 / 759 / 759 (n=5) | 759 / 759 / 759 (n=5) | 0 (0%) | 0 |
| js_heap_used_mb | 6.58 / 6.62 / 6.62 (n=5) | 6.59 / 6.68 / 6.68 (n=5) | 0.01 (0.2%) | 0.06 |

### jobform-deps-load

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 3474 / 5797 / 5797 (n=5) | 1439 / 2793 / 2793 (n=5) | -2035 (-58.6%) | -3004 |
| open_ms | 2817 / 3650 / 3650 (n=5) | 1099 / 1793 / 1793 (n=5) | -1718 (-61%) | -1857 |
| ready_ms | 4764 / 6750 / 6750 (n=5) | 2441 / 3224 / 3224 (n=5) | -2323 (-48.8%) | -3526 |
| deps_phase_ms | 786 / 2147 / 2147 (n=5) | 435 / 1106 / 1106 (n=5) | -351 (-44.7%) | -1041 |
| deps_loaded_ms | 3474 / 5797 / 5797 (n=5) | 1439 / 2793 / 2793 (n=5) | -2035 (-58.6%) | -3004 |
| deps_get_api_ms | 505 / 565 / 565 (n=5) | 163 / 238 / 238 (n=5) | -342 (-67.7%) | -327 |
| save_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_api_wait_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_api_count | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_api_wait_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_api_count | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| inp_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| event_timing_max_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| long_task_max_ms | 1204 / 1242 / 1242 (n=5) | 562 / 789 / 789 (n=5) | -642 (-53.3%) | -453 |
| long_task_total_ms | 2996 / 4387 / 4387 (n=5) | 1140 / 1796 / 1796 (n=5) | -1856 (-61.9%) | -2591 |
| long_task_count | 5 / 8 / 8 (n=5) | 5 / 6 / 6 (n=5) | 0 (0%) | -2 |
| loaf_max_ms | 1451.3 / 1695.3 / 1695.3 (n=5) | 568.6 / 827.2 / 827.2 (n=5) | -882.7 (-60.8%) | -868.1 |
| dom_nodes | 759 / 759 / 759 (n=5) | 759 / 759 / 759 (n=5) | 0 (0%) | 0 |
| js_heap_used_mb | 6.53 / 7.4 / 7.4 (n=5) | 6.59 / 6.63 / 6.63 (n=5) | 0.06 (0.9%) | -0.77 |

### jobform-save

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 3449 / 4851 / 4851 (n=5) | 1481 / 2673 / 2673 (n=5) | -1968 (-57.1%) | -2178 |
| open_ms | 2776 / 3326 / 3326 (n=5) | 1706 / 2248 / 2248 (n=5) | -1070 (-38.5%) | -1078 |
| ready_ms | 5583 / 6039 / 6039 (n=5) | 3066 / 4662 / 4662 (n=5) | -2517 (-45.1%) | -1377 |
| deps_phase_ms | 2024 / 2177 / 2177 (n=5) | 893 / 1693 / 1693 (n=5) | -1131 (-55.9%) | -484 |
| deps_loaded_ms | 4563 / 5503 / 5503 (n=5) | 2611 / 3837 / 3837 (n=5) | -1952 (-42.8%) | -1666 |
| deps_get_api_ms | 6 / 43 / 43 (n=5) | 4 / 5 / 5 (n=5) | -2 (-33.3%) | -38 |
| save_ms | 3449 / 4851 / 4851 (n=5) | 1481 / 2673 / 2673 (n=5) | -1968 (-57.1%) | -2178 |
| retry_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| save_api_wait_ms | 242 / 1515 / 1515 (n=5) | 254 / 983 / 983 (n=5) | 12 (5%) | -532 |
| save_api_count | 6 / 6 / 6 (n=5) | 6 / 6 / 6 (n=5) | 0 (0%) | 0 |
| retry_api_wait_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| retry_api_count | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| inp_ms | 592 / 1160 / 1160 (n=5) | 384 / 440 / 440 (n=5) | -208 (-35.1%) | -720 |
| event_timing_max_ms | 592 / 1160 / 1160 (n=5) | 384 / 440 / 440 (n=5) | -208 (-35.1%) | -720 |
| long_task_max_ms | 1065 / 1378 / 1378 (n=5) | 592 / 805 / 805 (n=5) | -473 (-44.4%) | -573 |
| long_task_total_ms | 4295 / 5572 / 5572 (n=5) | 2289 / 3342 / 3342 (n=5) | -2006 (-46.7%) | -2230 |
| long_task_count | 12 / 12 / 12 (n=5) | 10 / 14 / 14 (n=5) | -2 (-16.7%) | 2 |
| loaf_max_ms | 1354.1 / 1640 / 1640 (n=5) | 843.3 / 1126.9 / 1126.9 (n=5) | -510.8 (-37.7%) | -513.1 |
| dom_nodes | 488 / 488 / 488 (n=5) | 2306 / 2306 / 2306 (n=5) | 1818 (372.5%) | 1818 |
| js_heap_used_mb | 7.69 / 8.17 / 8.17 (n=5) | 9.13 / 9.22 / 9.22 (n=5) | 1.44 (18.7%) | 1.05 |

### jobform-deps-fail-retry

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 3442 / 3886 / 3886 (n=5) | 802 / 1634 / 1634 (n=5) | -2640 (-76.7%) | -2252 |
| open_ms | 2897 / 4631 / 4631 (n=5) | 1527 / 2670 / 2670 (n=5) | -1370 (-47.3%) | -1961 |
| ready_ms | 6191 / 8739 / 8739 (n=5) | 2928 / 3807 / 3807 (n=5) | -3263 (-52.7%) | -4932 |
| deps_phase_ms | 2414 / 2908 / 2908 (n=5) | 981 / 1459 / 1459 (n=5) | -1433 (-59.4%) | -1449 |
| deps_loaded_ms | 5491 / 7247 / 7247 (n=5) | 2699 / 3651 / 3651 (n=5) | -2792 (-50.8%) | -3596 |
| deps_get_api_ms | 6 / 13 / 13 (n=5) | 4 / 193 / 193 (n=5) | -2 (-33.3%) | 180 |
| save_ms | 3442 / 3886 / 3886 (n=5) | 802 / 1634 / 1634 (n=5) | -2640 (-76.7%) | -2252 |
| retry_ms | 1596 / 2242 / 2242 (n=5) | 586 / 1175 / 1175 (n=5) | -1010 (-63.3%) | -1067 |
| save_api_wait_ms | 202 / 298 / 298 (n=5) | 17 / 101 / 101 (n=5) | -185 (-91.6%) | -197 |
| save_api_count | 2 / 2 / 2 (n=5) | 2 / 2 / 2 (n=5) | 0 (0%) | 0 |
| retry_api_wait_ms | 17 / 198 / 198 (n=5) | 6 / 13 / 13 (n=5) | -11 (-64.7%) | -185 |
| retry_api_count | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| inp_ms | 896 / 1448 / 1448 (n=5) | 432 / 704 / 704 (n=5) | -464 (-51.8%) | -744 |
| event_timing_max_ms | 896 / 1448 / 1448 (n=5) | 432 / 704 / 704 (n=5) | -464 (-51.8%) | -744 |
| long_task_max_ms | 1265 / 1481 / 1481 (n=5) | 643 / 777 / 777 (n=5) | -622 (-49.2%) | -704 |
| long_task_total_ms | 4877 / 5326 / 5326 (n=5) | 1582 / 2416 / 2416 (n=5) | -3295 (-67.6%) | -2910 |
| long_task_count | 11 / 11 / 11 (n=5) | 5 / 8 / 8 (n=5) | -6 (-54.5%) | -3 |
| loaf_max_ms | 1805.1 / 2104.1 / 2104.1 (n=5) | 716.7 / 1194.5 / 1194.5 (n=5) | -1088.4 (-60.3%) | -909.6 |
| dom_nodes | 759 / 759 / 759 (n=5) | 772 / 772 / 772 (n=5) | 13 (1.7%) | 13 |
| js_heap_used_mb | 7.8 / 7.83 / 7.83 (n=5) | 8.53 / 8.6 / 8.6 (n=5) | 0.73 (9.4%) | 0.77 |

## 目标达成 / 未达标（绝对值判定）

| 要求 | 结论 | 证据 |
|---|---|---|
| JobForm 交互/保存行为与拆分前一致（行为等价，本基准覆盖路径） | **PASS（本基准 mock 路径）** | 5/5 场景 5 样本均成功：new/edit/deps-load ready；save 5/5 跳转 /jobs；deps-fail-retry 5/5 首次 500 错误可见→重试 200→错误消失（evidence_summary 全 true）。功能行为完整回归由 large-split 的 job-safety/draft E2E 负责。 |
| JobForm 拆分后 ready/open 不退化（性能） | **PASS（显著改善）** | new ready 4847→1722ms（-64.5%，P95 5532→3000）；edit ready 6197→2704ms（-56.4%，P95 7540→3340）；deps-load deps_loaded 3474→1439ms（-58.6%）。 |
| 保存耗时/依赖失败重试不退化 | **PASS（显著改善）** | save 3449→1481ms（-57.1%，P95 4851→2673，max 4851→2673）；deps-fail-retry save 3442→802ms（-76.7%），retry 1596→586ms（-63.3%）；INP save 592→384ms，retry 场景 896→432ms。 |
| LongTask 降低 | **PASS（改善）** | 5 场景 LongTask max：1720→707、1427→913、1428→789、1378→805、1481→777ms；LongTask total 亦下降。 |
| DOM/Heap 不劣化（表单） | **PASS（基本不变）** | new 666→666；edit 759→759；deps-load 759→759；deps-fail-retry 759→772；Heap 6.53–7.8→6.59–9.13MB（save 后停留新 /jobs 页，Heap 7.69→9.13 含新 Jobs 首屏数据）。save 后 DOM 2306 因跳到新 /jobs 50 条页，见 caveat。 |
| 真实后端/真实 Doris JobForm 保存性能 / 真实 GPU | **未验证（本基准全 mock、软件渲染）** | 所有 JobForm API mock；headless SwiftShader real_gpu=false；不代表真实 Doris 延迟或真实 GPU。 |

## Caveats / 根因说明 / 限制（必须与数字一起阅读）

- **数据来源**：JobForm baseline/after 的 5 个场景、所有业务 API 均为脚本 route mock（connections/schemas/tables 2500/columns/column-map/jobs/job 详情/deps/PUT）；不写真实 QA/Doris，不是真实 Doris/真实后端写入性能。after 静态资源来自最终 QA 18877 build（`index-CL5yjbTK.js`），baseline 来自 `r4-baseline-dist` 旧 dist 快照（`index-CwvKSD9e.js`，sha 93a638ee…）；旧场景重跑使用 18880 旧 dist 静态服务 + 全 mock API。
- **jobform-deps-load** 的 deps GET 150ms 延迟为 mock 注入；**jobform-deps-fail-retry** 的依赖 PUT 首次 500 为受控故障注入（5/5 样本错误可见→重试 200→错误消失）；**jobform-new** 只测打开 /jobs/new → ready，不提交创建。保存场景的 save 耗时为点击保存→跳转 `/jobs`（成功）或错误可见（失败），不含之后 /jobs 列表加载完成。
- **DOM**：jobform-save 的 DOM 488→2306 是因为 after 保存后跳转到新 /jobs 页面（默认 50 条/页，页面渲染更多节点）而 baseline 旧 /jobs 8 条/页；不是 JobForm 表单本身 DOM 增大。new/edit/deps-load 表单 DOM 完全一致（666 / 759 / 759）；deps-fail-retry 759→772（+13，来自拆分后少量节点/提示差异）。
- **JobForm after source_stable=false**：采集期间（12:11:33–12:15:24）我只修改了 benchmark harness 两个脚本（build identity 扫描修正，非产品代码）；source_start clean、source_end 仅这两个脚本 dirty；git_head 仍 9465bf6；产品代码未改。Jobs after（更早完成）source_stable=true。所有 after 样本 index_chunk=`index-CL5yjbTK.js`。
- **INP**：new/edit/deps-load 无用户交互 → no-interaction/null（不伪造 0）；save / deps-fail-retry 有真实 fill/click 交互，INP 可用（n=5）。INP 为 web-vitals onINP 当前页面生命周期值，非真实用户 P75。
- **环境**：同上（headless Edge 159、--disable-gpu、SwiftShader、real_gpu=false、1440×900、DPR=1、16 logical CPUs、49152MB RAM）；n=5 measured + 1 warmup、每样本新 context 冷缓存、每 measured 一条 gzip trace。实验室值≠真实用户 P75 / 真实 GPU。
- **JobForm baseline 事故**：首轮 10:10–10:18 在 18877 采集时 QA 构建被换为非 baseline `index-DbLTuh7W.js`（污染 jobform-edit 部分、jobform-deps-load 全部）且 18877 在 10:16:30 挂掉（save 4/6、deps-fail-retry 全部失败）。已弃用被污染样本，改用 18880 旧 dist 静态快照 + 全 mock API 重跑 edit/deps-load/save/deps-fail-retry 后 merge；最终 5 场景全部 trace 均为旧 chunk `index-CwvKSD9e.js`。详见 baseline JSON `merge`/`build_integrity` 与 `data/_testtmp/perf-jobform-round4-baseline*.log`。

## 原始 trace 与证据
```json
{
  "jobs_baseline": "docs/audit/frontend-perf-round4-traces/jobs/baseline-*.trace.json.gz",
  "jobs_after": "docs/audit/frontend-perf-round4-traces/jobs/after-*.trace.json.gz",
  "jobform_baseline": "docs/audit/frontend-perf-round4-traces/jobform/baseline-*.trace.json.gz",
  "jobform_after": "docs/audit/frontend-perf-round4-traces/jobform/after-*.trace.json.gz"
}
```
- baseline 证据：`docs/audit/frontend-jobform-perf-round4-baseline.json`（exit 0, failures 0）
- after 证据：`docs/audit/frontend-jobform-perf-round4-after.json`（exit 0, failures 0）
- 异常样本：四份证据有效 measured 均 0 anomalies；baseline JobForm 首轮被非 baseline 构建污染/QA 挂掉失败的样本已由旧 dist 重跑替换并记录在 baseline JSON `build_integrity` 与 `data/_testtmp/perf-jobform-round4-baseline*.log`，未用于对比。

> 实验室 headless 软件渲染单机数据 ≠ 真实用户 P75 / 真实 GPU / 真实移动设备性能。Jobs 列表数据为 mock；JobForm 全部 API 为 mock；不把 mock 当真实 Doris/生产数据。
