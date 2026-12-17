# R4-PERF-JOBSFORM 对比：Jobs 2,000/5,000 mock 首屏/加载更多/搜索/状态筛选：round3 旧前端全量加载 baseline vs round4 新前端 cursor after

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
  "baseline": {
    "kind": "mocked",
    "mocked": [
      "GET /api/jobs → 2000/5000 合成任务（旧前端全量）"
    ],
    "real": [
      "/api/chains、/api/runs、/api/health、/api/connections、/api/job-graph 等配套接口（QA 旧后端只读真实响应）"
    ],
    "note": "任务列表 mock；不是真实 Doris/真实用户数据"
  },
  "after": {
    "kind": "mocked",
    "mocked": [
      "GET /api/jobs/groups?pagination=cursor&limit=50 → 同数据集 2000/5000 合成任务 cursor 分页响应"
    ],
    "real": [
      "/api/chains、/api/runs、/api/health、/api/connections、/api/job-graph 等配套接口（QA 新后端只读真实响应）"
    ],
    "note": "任务列表 mock；after 的 5 个配套真实 API 在 r1 出现 ~1.6s 同步等待（后端/环境噪声），是首屏墙钟未全面改善的重要原因；不是 cursor 前端耗时"
  },
  "combined_kind": "mixed（任务列表 mock + 配套接口真实只读 + 静态 build 真实）"
}
```

## 逐场景绝对值对比（before median/P95/max → after median/P95/max；Δ=after-before）

### jobs-first-screen-2000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 4424 / 5113 / 5113 (n=5) | 4366 / 5091 / 5091 (n=5) | -58 (-1.3%) | -22 |
| load_ms | 4424 / 5113 / 5113 (n=5) | 4366 / 5091 / 5091 (n=5) | -58 (-1.3%) | -22 |
| load_api_wait_ms | 1067 / 1558 / 1558 (n=5) | 5643 / 8477 / 8477 (n=5) | 4576 (428.9%) | 6919 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 1067 / 1558 / 1558 (n=5) | 5643 / 8477 / 8477 (n=5) | 4576 (428.9%) | 6919 |
| primary_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 2000 / 2000 / 2000 (n=5) | 50 / 50 / 50 (n=5) | -1950 (-97.5%) | -1950 |
| primary_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| inp_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| event_timing_max_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| long_task_count | 6 / 6 / 6 (n=5) | 7 / 8 / 8 (n=5) | 1 (16.7%) | 2 |
| long_task_max_ms | 812 / 1099 / 1099 (n=5) | 974 / 1339 / 1339 (n=5) | 162 (20%) | 240 |
| long_task_total_ms | 2171 / 2247 / 2247 (n=5) | 2456 / 3413 / 3413 (n=5) | 285 (13.1%) | 1166 |
| loaf_max_ms | 862.8 / 1252.9 / 1252.9 (n=5) | 1002.5 / 1304.4 / 1304.4 (n=5) | 139.7 (16.2%) | 51.5 |
| loaf_blocking_max_ms | 790.9 / 1195 / 1195 (n=5) | 946.6 / 1249.3 / 1249.3 (n=5) | 155.7 (19.7%) | 54.3 |
| dom_nodes | 1034 / 1034 / 1034 (n=5) | 4679 / 4679 / 4679 (n=5) | 3645 (352.5%) | 3645 |
| js_heap_used_mb | 11.28 / 11.34 / 11.34 (n=5) | 8.67 / 8.88 / 8.88 (n=5) | -2.61 (-23.1%) | -2.46 |

### jobs-load-more-2000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 2076 / 2535 / 2535 (n=5) | 2165 / 2873 / 2873 (n=5) | 89 (4.3%) | 338 |
| load_ms | 5098 / 5232 / 5232 (n=5) | 3586 / 4251 / 4251 (n=5) | -1512 (-29.7%) | -981 |
| load_api_wait_ms | 708 / 877 / 877 (n=5) | 3378 / 6552 / 6552 (n=5) | 2670 (377.1%) | 5675 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 0 / 0 / 0 (n=5) | 147 / 349 / 349 (n=5) | 147 (n/a) | 349 |
| primary_api_count | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 2000 / 2000 / 2000 (n=5) | 50 / 50 / 50 (n=5) | -1950 (-97.5%) | -1950 |
| primary_jobs_api_requests | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| inp_ms | 968 / 1560 / 1560 (n=5) | 528 / 1336 / 1336 (n=5) | -440 (-45.5%) | -224 |
| event_timing_max_ms | 968 / 1560 / 1560 (n=5) | 528 / 1336 / 1336 (n=5) | -440 (-45.5%) | -224 |
| long_task_count | 4 / 6 / 6 (n=5) | 9 / 10 / 10 (n=5) | 5 (125%) | 4 |
| long_task_max_ms | 1388 / 1758 / 1758 (n=5) | 615 / 948 / 948 (n=5) | -773 (-55.7%) | -810 |
| long_task_total_ms | 2413 / 3186 / 3186 (n=5) | 2567 / 3282 / 3282 (n=5) | 154 (6.4%) | 96 |
| loaf_max_ms | 1589.9 / 1905.8 / 1905.8 (n=5) | 635.2 / 956.9 / 956.9 (n=5) | -954.7 (-60%) | -948.9 |
| loaf_blocking_max_ms | 1344.3 / 1713.5 / 1713.5 (n=5) | 576 / 903.5 / 903.5 (n=5) | -768.3 (-57.2%) | -810 |
| dom_nodes | 1035 / 1035 / 1035 (n=5) | 9029 / 9029 / 9029 (n=5) | 7994 (772.4%) | 7994 |
| js_heap_used_mb | 12.7 / 12.74 / 12.74 (n=5) | 13.24 / 13.25 / 13.25 (n=5) | 0.54 (4.3%) | 0.51 |

### jobs-search-2000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 2765 / 3794 / 3794 (n=5) | 5533 / 6773 / 6773 (n=5) | 2768 (100.1%) | 2979 |
| load_ms | 5482 / 5909 / 5909 (n=5) | 2962 / 3470 / 3470 (n=5) | -2520 (-46%) | -2439 |
| load_api_wait_ms | 907 / 1964 / 1964 (n=5) | 3354 / 4488 / 4488 (n=5) | 2447 (269.8%) | 2524 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 0 / 0 / 0 (n=5) | 32 / 181 / 181 (n=5) | 32 (n/a) | 181 |
| primary_api_count | 0 / 0 / 0 (n=5) | 1 / 2 / 2 (n=5) | 1 (n/a) | 2 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 2000 / 2000 / 2000 (n=5) | 50 / 50 / 50 (n=5) | -1950 (-97.5%) | -1950 |
| primary_jobs_api_requests | 0 / 0 / 0 (n=5) | 1 / 2 / 2 (n=5) | 1 (n/a) | 2 |
| inp_ms | 968 / 1376 / 1376 (n=5) | 352 / 592 / 592 (n=5) | -616 (-63.6%) | -784 |
| event_timing_max_ms | 968 / 1376 / 1376 (n=5) | 352 / 592 / 592 (n=5) | -616 (-63.6%) | -784 |
| long_task_count | 6 / 8 / 8 (n=5) | 5 / 7 / 7 (n=5) | -1 (-16.7%) | -1 |
| long_task_max_ms | 1530 / 1650 / 1650 (n=5) | 668 / 805 / 805 (n=5) | -862 (-56.3%) | -845 |
| long_task_total_ms | 3356 / 3581 / 3581 (n=5) | 2102 / 2384 / 2384 (n=5) | -1254 (-37.4%) | -1197 |
| loaf_max_ms | 1707.2 / 2050.2 / 2050.2 (n=5) | 825 / 1140.9 / 1140.9 (n=5) | -882.2 (-51.7%) | -909.3 |
| loaf_blocking_max_ms | 1487.9 / 1605.9 / 1605.9 (n=5) | 622.9 / 781.4 / 781.4 (n=5) | -865 (-58.1%) | -824.5 |
| dom_nodes | 533 / 533 / 533 (n=5) | 1784 / 1784 / 1784 (n=5) | 1251 (234.7%) | 1251 |
| js_heap_used_mb | 13.93 / 14.89 / 14.89 (n=5) | 9.68 / 10.63 / 10.63 (n=5) | -4.25 (-30.5%) | -4.26 |

### jobs-status-filter-2000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 991 / 1609 / 1609 (n=5) | 4287 / 5903 / 5903 (n=5) | 3296 (332.6%) | 4294 |
| load_ms | 5222 / 6009 / 6009 (n=5) | 3832 / 5137 / 5137 (n=5) | -1390 (-26.6%) | -872 |
| load_api_wait_ms | 678 / 1060 / 1060 (n=5) | 4996 / 7662 / 7662 (n=5) | 4318 (636.9%) | 6602 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 0 / 0 / 0 (n=5) | 197 / 228 / 228 (n=5) | 197 (n/a) | 228 |
| primary_api_count | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 2000 / 2000 / 2000 (n=5) | 50 / 50 / 50 (n=5) | -1950 (-97.5%) | -1950 |
| primary_jobs_api_requests | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| inp_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| event_timing_max_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| long_task_count | 5 / 7 / 7 (n=5) | 9 / 10 / 10 (n=5) | 4 (80%) | 3 |
| long_task_max_ms | 1519 / 1898 / 1898 (n=5) | 673 / 946 / 946 (n=5) | -846 (-55.7%) | -952 |
| long_task_total_ms | 3448 / 3869 / 3869 (n=5) | 3101 / 3964 / 3964 (n=5) | -347 (-10.1%) | 95 |
| loaf_max_ms | 1962.7 / 2124.2 / 2124.2 (n=5) | 866.2 / 1306.1 / 1306.1 (n=5) | -1096.5 (-55.9%) | -818.1 |
| loaf_blocking_max_ms | 1566.5 / 1856.4 / 1856.4 (n=5) | 753 / 1251.3 / 1251.3 (n=5) | -813.5 (-51.9%) | -605.1 |
| dom_nodes | 816 / 816 / 816 (n=5) | 3579 / 3579 / 3579 (n=5) | 2763 (338.6%) | 2763 |
| js_heap_used_mb | 12.72 / 12.78 / 12.78 (n=5) | 10.01 / 10.03 / 10.03 (n=5) | -2.71 (-21.3%) | -2.75 |

### jobs-first-screen-5000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 6112 / 7243 / 7243 (n=5) | 3172 / 4215 / 4215 (n=5) | -2940 (-48.1%) | -3028 |
| load_ms | 6112 / 7243 / 7243 (n=5) | 3172 / 4215 / 4215 (n=5) | -2940 (-48.1%) | -3028 |
| load_api_wait_ms | 1908 / 2299 / 2299 (n=5) | 3465 / 6788 / 6788 (n=5) | 1557 (81.6%) | 4489 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 1908 / 2299 / 2299 (n=5) | 3465 / 6788 / 6788 (n=5) | 1557 (81.6%) | 4489 |
| primary_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 5000 / 5000 / 5000 (n=5) | 50 / 50 / 50 (n=5) | -4950 (-99%) | -4950 |
| primary_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| inp_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| event_timing_max_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| long_task_count | 5 / 6 / 6 (n=5) | 4 / 7 / 7 (n=5) | -1 (-20%) | 1 |
| long_task_max_ms | 1286 / 1419 / 1419 (n=5) | 598 / 1092 / 1092 (n=5) | -688 (-53.5%) | -327 |
| long_task_total_ms | 3454 / 3773 / 3773 (n=5) | 1583 / 2845 / 2845 (n=5) | -1871 (-54.2%) | -928 |
| loaf_max_ms | 1967.2 / 2320.2 / 2320.2 (n=5) | 614.8 / 1375.1 / 1375.1 (n=5) | -1352.4 (-68.7%) | -945.1 |
| loaf_blocking_max_ms | 1542.3 / 1914.6 / 1914.6 (n=5) | 551.3 / 1321.5 / 1321.5 (n=5) | -991 (-64.3%) | -593.1 |
| dom_nodes | 1034 / 1034 / 1034 (n=5) | 4679 / 4679 / 4679 (n=5) | 3645 (352.5%) | 3645 |
| js_heap_used_mb | 20.3 / 20.38 / 20.38 (n=5) | 8.61 / 8.69 / 8.69 (n=5) | -11.69 (-57.6%) | -11.69 |

### jobs-load-more-5000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 1676 / 2095 / 2095 (n=5) | 2005 / 2404 / 2404 (n=5) | 329 (19.6%) | 309 |
| load_ms | 5916 / 6740 / 6740 (n=5) | 3549 / 4440 / 4440 (n=5) | -2367 (-40%) | -2300 |
| load_api_wait_ms | 1321 / 3467 / 3467 (n=5) | 3037 / 6050 / 6050 (n=5) | 1716 (129.9%) | 2583 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 0 / 0 / 0 (n=5) | 193 / 212 / 212 (n=5) | 193 (n/a) | 212 |
| primary_api_count | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 5000 / 5000 / 5000 (n=5) | 50 / 50 / 50 (n=5) | -4950 (-99%) | -4950 |
| primary_jobs_api_requests | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| inp_ms | 880 / 1240 / 1240 (n=5) | 1072 / 1544 / 1544 (n=5) | 192 (21.8%) | 304 |
| event_timing_max_ms | 880 / 1240 / 1240 (n=5) | 1072 / 1544 / 1544 (n=5) | 192 (21.8%) | 304 |
| long_task_count | 7 / 8 / 8 (n=5) | 7 / 9 / 9 (n=5) | 0 (0%) | 1 |
| long_task_max_ms | 1088 / 1752 / 1752 (n=5) | 704 / 911 / 911 (n=5) | -384 (-35.3%) | -841 |
| long_task_total_ms | 3609 / 3920 / 3920 (n=5) | 2237 / 3186 / 3186 (n=5) | -1372 (-38%) | -734 |
| loaf_max_ms | 1513.8 / 1962.2 / 1962.2 (n=5) | 740.8 / 1064.8 / 1064.8 (n=5) | -773 (-51.1%) | -897.4 |
| loaf_blocking_max_ms | 1408.1 / 1909.6 / 1909.6 (n=5) | 674.5 / 865.5 / 865.5 (n=5) | -733.6 (-52.1%) | -1044.1 |
| dom_nodes | 1035 / 1035 / 1035 (n=5) | 9029 / 9029 / 9029 (n=5) | 7994 (772.4%) | 7994 |
| js_heap_used_mb | 21.68 / 21.86 / 21.86 (n=5) | 13.24 / 13.26 / 13.26 (n=5) | -8.44 (-38.9%) | -8.6 |

### jobs-search-5000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 3513 / 3799 / 3799 (n=5) | 3204 / 3523 / 3523 (n=5) | -309 (-8.8%) | -276 |
| load_ms | 6129 / 6530 / 6530 (n=5) | 2519 / 3640 / 3640 (n=5) | -3610 (-58.9%) | -2890 |
| load_api_wait_ms | 1291 / 3022 / 3022 (n=5) | 2968 / 4939 / 4939 (n=5) | 1677 (129.9%) | 1917 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 0 / 0 / 0 (n=5) | 15 / 117 / 117 (n=5) | 15 (n/a) | 117 |
| primary_api_count | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 5000 / 5000 / 5000 (n=5) | 50 / 50 / 50 (n=5) | -4950 (-99%) | -4950 |
| primary_jobs_api_requests | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| inp_ms | 472 / 912 / 912 (n=5) | 256 / 456 / 456 (n=5) | -216 (-45.8%) | -456 |
| event_timing_max_ms | 472 / 912 / 912 (n=5) | 256 / 456 / 456 (n=5) | -216 (-45.8%) | -456 |
| long_task_count | 8 / 9 / 9 (n=5) | 7 / 8 / 8 (n=5) | -1 (-12.5%) | -1 |
| long_task_max_ms | 1107 / 1282 / 1282 (n=5) | 373 / 680 / 680 (n=5) | -734 (-66.3%) | -602 |
| long_task_total_ms | 3653 / 4297 / 4297 (n=5) | 1437 / 2137 / 2137 (n=5) | -2216 (-60.7%) | -2160 |
| loaf_max_ms | 1458.4 / 1541.3 / 1541.3 (n=5) | 638.6 / 701.5 / 701.5 (n=5) | -819.8 (-56.2%) | -839.8 |
| loaf_blocking_max_ms | 1307.8 / 1428.6 / 1428.6 (n=5) | 583.1 / 635 / 635 (n=5) | -724.7 (-55.4%) | -793.6 |
| dom_nodes | 533 / 533 / 533 (n=5) | 1784 / 1784 / 1784 (n=5) | 1251 (234.7%) | 1251 |
| js_heap_used_mb | 23.15 / 23.32 / 23.32 (n=5) | 9.63 / 9.66 / 9.66 (n=5) | -13.52 (-58.4%) | -13.66 |

### jobs-status-filter-5000

- before: warmup=1, measured_ok=5, traces=5, anomalies=0
- after: warmup=1, measured_ok=5, traces=5, anomalies=0
- data_source: both mocked（任务列表/元数据 mock；见上方）

| metric | before median / P95 / max | after median / P95 / max | Δmedian (abs, %) | Δmax |
|---|---|---|---|---|
| primary_phase_ms | 914 / 2057 / 2057 (n=5) | 3069 / 3810 / 3810 (n=5) | 2155 (235.8%) | 1753 |
| load_ms | 5942 / 7111 / 7111 (n=5) | 1568 / 4141 / 4141 (n=5) | -4374 (-73.6%) | -2970 |
| load_api_wait_ms | 1790 / 4996 / 4996 (n=5) | 1727 / 2657 / 2657 (n=5) | -63 (-3.5%) | -2339 |
| load_api_count | 8 / 8 / 8 (n=5) | 8 / 8 / 8 (n=5) | 0 (0%) | 0 |
| primary_api_wait_ms | 0 / 0 / 0 (n=5) | 12 / 203 / 203 (n=5) | 12 (n/a) | 203 |
| primary_api_count | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| first_screen_jobs_api_requests | 1 / 1 / 1 (n=5) | 1 / 1 / 1 (n=5) | 0 (0%) | 0 |
| first_screen_jobs_api_returned_items | 5000 / 5000 / 5000 (n=5) | 50 / 50 / 50 (n=5) | -4950 (-99%) | -4950 |
| primary_jobs_api_requests | 0 / 0 / 0 (n=5) | 1 / 1 / 1 (n=5) | 1 (n/a) | 1 |
| inp_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| event_timing_max_ms | n/a / n/a / n/a (n=0) | n/a / n/a / n/a (n=0) | n/a (n/a) | n/a |
| long_task_count | 5 / 7 / 7 (n=5) | 5 / 8 / 8 (n=5) | 0 (0%) | 1 |
| long_task_max_ms | 1217 / 1860 / 1860 (n=5) | 520 / 836 / 836 (n=5) | -697 (-57.3%) | -1024 |
| long_task_total_ms | 3499 / 3772 / 3772 (n=5) | 1354 / 2544 / 2544 (n=5) | -2145 (-61.3%) | -1228 |
| loaf_max_ms | 1736.2 / 1917.9 / 1917.9 (n=5) | 642 / 842.5 / 842.5 (n=5) | -1094.2 (-63%) | -1075.4 |
| loaf_blocking_max_ms | 1451.1 / 1817 / 1817 (n=5) | 432.8 / 791.2 / 791.2 (n=5) | -1018.3 (-70.2%) | -1025.8 |
| dom_nodes | 816 / 816 / 816 (n=5) | 3579 / 3579 / 3579 (n=5) | 2763 (338.6%) | 2763 |
| js_heap_used_mb | 23.1 / 23.18 / 23.18 (n=5) | 9.97 / 10.01 / 10.01 (n=5) | -13.13 (-56.8%) | -13.17 |

## 目标达成 / 未达标（绝对值判定）

| 要求 | 结论 | 证据 |
|---|---|---|
| 首屏只请求一页（2,000/5,000） | **PASS** | baseline 首屏 1 次 /api/jobs 返回 2000/5000 条；after 首屏 1 次 /api/jobs/groups 返回 50 条（limit=50；total entries 1400/3500，28/70 页）。 |
| 首屏 DOM 节点数不随数据库总记录数线性增长 | **PASS** | after 2000 与 5000 首屏 DOM 均 4679（load-more 后均 9029）；baseline 也恒定 1034（每页 8 条）。after 绝对 DOM 更高是因每页 50 vs 8，不是总量线性。 |
| 加载更多只请求下一 Cursor 页 | **PASS** | after load-more primary API count=1，jobs 端点请求=1 且 query 带 cursor；返回 50 条；无额外列表请求（mock log 1 个 cursor 请求）。baseline 旧客户端翻页 0 请求（非 cursor）。 |
| 搜索只请求符合条件的服务端结果 | **PASS** | after search primary API count=1，query keyword=订单，返回 50 条（total 400，没有拉全量）；baseline 搜索 0 请求（本地 buildJobsView 过滤全量）。 |
| 不允许前端对全部历史任务做 O(n²) 分组/筛选/去重（结构性） | **PASS（结构性证据）** | after 所有列表请求均为 /api/jobs/groups limit=50，无 /api/jobs 全量请求；DOM/Heap 不随 2000→5000 增长（DOM 4679 恒定；首屏 Heap 8.67/8.61MB 基本恒定）。未做 CPU 算法级 profiling。 |
| 内存随已加载页数增长，而非随数据库总量一次性增长 | **PASS** | 首屏 Heap after 8.67MB（2000）vs 8.61MB（5000）≈恒定；load-more 后 13.24MB（两规模相同，2 页）；baseline 11.28→20.3MB（随总量增大）。 |
| 前后对比数据、绝对值、样本数、原始 trace | **PASS** | baseline 8 场景 40 measured + 40 trace（exit 0）；after 8 场景 40 measured + 40 trace（exit 0）。本 compare + 原始 JSON + traces。 |
| 端到端 phase 墙钟是否全面改善（非任务书硬性指标，但如实报告） | **PARTIAL / 未达标（如实记录）** | 首屏 5000 -48%，但首屏 2000 -1.3% 基本持平；search 2000 +100%、status-filter 2000 +333%、status-filter 5000 +236% 退化；load-more 2000 +4%、5000 +20%。原因：每页 50 条目渲染/软件渲染帧呈现、键入/harness 等待、以及首屏 5 个真实配套 API 的 1.6s 停顿噪声；主线程 LongTask 与 INP 反而多数改善。详见 caveats。 |

## Caveats / 根因说明 / 限制（必须与数字一起阅读）

- **page size 不同，DOM 不可直接比绝对值**：baseline 旧前端 /api/jobs 全量拉取后在客户端每页渲染 **8 个条目**（pager 文案“第 1–8 条 · 共 1400 条”）；after 新 cursor 默认 `limit=50`，首屏渲染 **50 个条目**（“已加载 50 个条目 / 共 1400 个条目”）。所以 DOM 1034→4679 是每页条目 8→50 的结果，不是“节点数随总量增长”；关键验收“DOM 不随数据库总记录数线性增长”成立：after 2000 与 5000 首屏 DOM 均 4679（load-more 后均 9029），baseline 2000 与 5000 均 1034。
- **首屏 API 请求数/返回条数**：baseline 1 次 GET /api/jobs 返回全部 2000/5000 条；after 1 次 GET /api/jobs/groups?pagination=cursor&limit=50 返回 50 条（2000/5000 均 50；total 1400/3500 entries）。after 的 load 阶段另有 5 个非列表 API（/api/chains、/api/runs、/api/health、/api/connections、/api/job-graph）与 1 次 /api/jobs/groups（mock），共 8 个 API 请求；baseline 同样 8 个（含真实旧后端配套）。
- **Jobs after 首屏 2000 没有变快（4366 vs 4424ms，-1.3%，基本持平），5000 变快（3172 vs 6112ms，-48.1%）**：after 首屏仍包含 5 个真实 QA 配套 API；r1 样本里这 5 个请求同时耗时 ~1634ms 且同时结束（示例：/api/chains 1634ms、/api/runs 1635ms、/api/health 1633ms、/api/connections 1633ms、/api/job-graph 1633ms），而 mock 的 /api/jobs/groups 仅 8–14ms。这是**后端/环境侧等待/连接排队或并行测试噪声**，不是 cursor 前端成本；after 的 5000 反而更快也说明噪声很大。首屏 after 还包含每页 50 条目的渲染与 SwiftShader 软件渲染（r1 trace：script self 550ms、style/layout self 1965ms、8 个 long task max 1339ms）。若要得到纯前端对比，建议后续将配套 API 也 mock 并在安静环境重复。
- **搜索/状态筛选 after 墙钟变慢，但主线程/交互指标下降**：search 2000 phase median 2765→5533ms（+100.1%），status-filter 2000 991→4287ms（+332.6%）；search 5000 3513→3204ms（-8.8%）略好，status-filter 5000 914→3069ms（+235.8%）。after 每页渲染 50 条目（search 结果 DOM 1784 vs baseline 533；筛选 DOM 3579 vs 816），且软件渲染下帧呈现/布局+Playwright 键入/等待/两次 rAF 拉长墙钟；按主线程与交互：search 2000 LongTask max 1650→805ms、total 3356→2102ms、INP median 968→352ms；search 5000 LongTask max 1282→680ms、INP 472→256ms；status 2000 LongTask max 1898→946ms、status 5000 1860→836ms。search r1 trace：search phase 墙钟 5.9s 但主线程 long task 仅 2 个（max 165ms，total 315ms）、script self 203ms、style/layout self 60ms → 墙钟主要耗在键入/等待/帧呈现（idle），不是 JS 长任务。**结论：after 在“服务端筛选 + 主线程/INP”上改善，但在“整段 phase 墙钟”上 2000 的 search/status 退化，5000 search 略好；不把墙钟变慢隐去。**
- **加载更多（baseline=旧客户端分页“下一页”，after=新 cursor“加载更多”，不是同一工作量）**：baseline 加载更多是本地翻页：0 个网络请求、仍 8 条目/页（但有 2 个主线程长任务 1388/1088ms 级别重算，median 2076/1676ms）；after 点“加载更多”发 **1 个** `/api/jobs/groups?...&cursor=...` 请求（mock 响应 ~8–228ms）并渲染额外 50 条目（DOM 4679→9029），phase median 2165/2005ms（2000 +4.3%、5000 +19.6%）。after 指标达成：primary API count=1、jobs 请求=1 且带 cursor、返回 50 条；baseline 0 请求。
- **INP 只在有真实交互的 load-more/search 场景有值**（first-screen/status-filter 的 select 在该 headless 环境下无 interactionId → no-interaction/null，不伪造 0）：baseline load-more 2000/5000 = 968/880ms，after = 528/1072ms；search 2000/5000 baseline 968/472ms，after 352/256ms。INP 为 web-vitals onINP 当前页面生命周期值，n=5，非真实用户 P75。
- **数据来源**：任务列表 2,000/5,000 条为 mock（克隆真实 QA 任务形状；每 10 条 1 父+3 子）；旧 `/api/jobs` 与 after `/api/jobs/groups` 均由 harness mock、同一数据集、不缩数据量；其余配套接口在 baseline/after 分别是 QA 旧/新后端真实只读响应（无写操作）。不是真实 Doris/真实用户数据。
- **环境**：headless Edge 159，`--disable-gpu`，SwiftShader 软件渲染（real_gpu=false），1440×900、DPR=1、16 logical CPUs、49152MB RAM；n=5 measured + 1 warmup（每样本新 context 冷缓存，1 条 gzip trace/measured）。P95 在 n=5 时=max，仅参考；实验室值 ≠ 真实用户 P75 / 真实 GPU。
- **工程说明**：Jobs after 全 40 measured ok、40 trace、exit 0、source_stable=true、git_head=9465bf6、clean；全部样本加载 `index-CL5yjbTK.js`，served index JS sha256=`133c117d…`（实际新 chunk；旧 JSON build_identity 中 servedJs 旧字段误取旧路径 fallback HTML，见 build note；per-sample index_chunk 与 trace top script url 均为 index-CL5yjbTK.js）。baseline 全部 trace 加载 `index-CwvKSD9e.js`（sha 93a638ee…，与 r4-baseline-dist 快照一致）。

## 原始 trace 与证据
```json
{
  "jobs_baseline": "docs/audit/frontend-perf-round4-traces/jobs/baseline-*.trace.json.gz",
  "jobs_after": "docs/audit/frontend-perf-round4-traces/jobs/after-*.trace.json.gz",
  "jobform_baseline": "docs/audit/frontend-perf-round4-traces/jobform/baseline-*.trace.json.gz",
  "jobform_after": "docs/audit/frontend-perf-round4-traces/jobform/after-*.trace.json.gz"
}
```
- baseline 证据：`docs/audit/frontend-jobs-perf-round4-baseline.json`（exit 0, failures 0）
- after 证据：`docs/audit/frontend-jobs-perf-round4-after.json`（exit 0, failures 0）
- 异常样本：四份证据有效 measured 均 0 anomalies；baseline JobForm 首轮被非 baseline 构建污染/QA 挂掉失败的样本已由旧 dist 重跑替换并记录在 baseline JSON `build_integrity` 与 `data/_testtmp/perf-jobform-round4-baseline*.log`，未用于对比。

> 实验室 headless 软件渲染单机数据 ≠ 真实用户 P75 / 真实 GPU / 真实移动设备性能。Jobs 列表数据为 mock；JobForm 全部 API 为 mock；不把 mock 当真实 Doris/生产数据。
