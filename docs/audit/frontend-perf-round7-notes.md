# Round7 测量 notes（perf-jank / task-23；R7-06/R7-07/R7-02/R7-03 验收数据）

## 0. 范围 / 不改
- 只新增 R7 脚本/证据，不改产品/R6 证据：
  - `scripts/frontend_runs_inp_round7.mjs`（Runs 关键交互 INP，n=20+warmup1，5 交互，真实 pointer/keyboard，EventTiming interactionId + web-vitals onINP + trace）
  - `scripts/frontend_runs_pipeline_round7.mjs`（R6 pipeline 适配 R7；8/8 combos；真实 locator click；R7 after 新记录 offsetDiag 树计数 + memory）
  - `scripts/lib/perf-round7-lib.mjs`（R6 lib 复制）+ `scripts/frontend_perf_round7_runs.mjs`（loaded/mobile/25k/flow memory+scroll；真实 wheel+keyboard）
  - `scripts/frontend_perf_round7_compare.mjs`（compare/comparison + R6 12 dispositions）
- baseline = `r7-baseline-dist`/QA 18877 old `index-BDKH8P8M.js` sha `E08DCDEB…`（= R6 after 04e9ced build）；after = 最终 R7 clean build（等 lead）。
- **baseline 复用（lead 同意；compare 明标 `reused_same_build_baseline`）**：桌面 loaded 1000/5000/10000 复用 R6 after（同 build BDKH8P8M、同 real-wheel 法、n=10）；pipeline baseline = R6 after 同 build 7/8 combos + 本轮新采 baseline 25k@50；mobile loaded/flow/25k memory/INP baseline 本轮新采。after 全部本轮新采。
- Jobs B INP（pagination-web）不属本任务；R6 12 中 Jobs 3 条（#1 jobs-a-50 heap、#9/#10 jobs-b-real load/gap）R7 perf-jank 未复测 → disposition 如实标“未复测；Jobs owner 另行 R7 INP”，R6 值保留不当 R7 已验证。

## 1. R7 Runs 关键交互 INP — baseline 已采（23:18–23:33:03，~14.5min）
- 脚本：`frontend_runs_inp_round7.mjs --phase=baseline --base=http://127.0.0.1:18877 --runs=20 --warmup=1 --trace=all`；5 交互 × (20 measured + 1 warmup) = 100 measured + 5 warmup；独立 context；desktop 1440×900；真实 pointer/keyboard；trace=all 100 traces（`docs/audit/frontend-perf-round7-traces/runs-inp-baseline/`）。
- 数据：`docs/audit/frontend-runs-inp-round7-baseline.json`（1.57MB；exit0；served BDKH8P8M sha E08DCDEB…；head e0afd83 state=dirty/stable=false；0 failures；n_valid=20/20 全部交互；interactionId coverage=1）。**0/5 PASS**（如实）：
| interaction | n_valid | INP med/P95/max | onINP med/P95 | e2e med | inputDelay | processing | presentation | debounce | apiWait | LTmax | 失败项 |
|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| search | 20/20 | 120/608/1120 | 180/608 | 1200.5 | 0.5 | 0.6 | 119.6 | 211.5 | 310.5 | 229 | P95, LT |
| status-filter | 20/20 | 72/424/496 | 72/424 | 354 | 2.0 | 1.1 | 68.9 | 0 | 276.5 | 211 | LT |
| reset | 20/20 | 100/608/648 | 192/608 | 435 | 1.1 | 0.8 | 98.3 | 0 | 342 | 182 | P95 |
| load-more | 20/20 | 120/440/576 | 120/440 | 425.5 | 2.8 | 1.0 | 116.6 | 0 | 291.5 | 333 | LT |
| rapid-repeated-input | 20/20 | 72/848/1280 | 72/848 | 694.5 | 0.4 | 0.6 | 71 | 229 | 278 | 160 | P95 |
- 口径：INP proxy = 动作窗口 [actionStart-6ms, applied+220ms] 内 EventTiming interactionId>0 事件按 interactionId 分组最大 duration → 样本 max；web-vitals onINP；e2e/typing/debounce/apiWait 分开（不混入 INP）；inputDelay/processing/presentation = worst interaction 最大事件字段；debounce search/rapid 用最后键入→最终请求；LT/LoAF 窗口内；mock cursor 1000 单页（load-more 100→200）；API delay 25ms；settle load 3000 + focus 1000；trace=all。
- smoke 修复记录：tAction/waitRes 作用域 bug（已修）；reset 应用判据（reset 后回第一页 100 条，非 1000；scope 不含“筛选后”）已修；status/reset/load-more 的 interactionId 真实有效（coverage 1）。
- 注意：baseline 中位数多为 72–120ms（≤200），但 **P95 424–848ms、LongTask max 211–333ms** 未达；不把中位改善当 PASS。trace=all 轻微开销 baseline/after 同法。

### 1b. Runs INP after（00:03–00:15:04；head ba95662 clean/stable=true；served index-BV_qQn_O.js sha 05792d92…）
- `docs/audit/frontend-runs-inp-round7-after.json`（1.84MB；exit0；5/5 交互、100/100 measured valid（每项 n=20/20）；0 failures；100 traces `docs/audit/frontend-perf-round7-traces/runs-inp-after/`；source clean/stable=true）。
- **4/5 PASS；search NOT_MET**：after med/P95/max（baseline med/P95/max）：
  - search 16/512/584（120/608/1120）→ NOT_MET：P95 512>500、LTmax 244>200（median 16 大幅改善）；onINP 20/512；e2e 1082；inputDelay 0.5 / processing 0.7 / presentation 15；debounce 208 / apiWait 340.5。
  - status-filter 16/24/24（72/424/496）→ PASS；LTmax 55；e2e 311；pres 12.9；apiWait 238。
  - reset 40/48/56（100/608/648）→ PASS；LTmax 166；e2e 261.5；pres 38.3；apiWait 223。
  - load-more 24/192/248（120/440/576）→ PASS；LTmax 0；e2e 524.5；pres 20.7；apiWait 314.5。
  - rapid-repeated-input 16/16/24（72/848/1280）→ PASS；LTmax 0；e2e 644；pres 15；debounce 229/apiWait 255.5。
- **stray IME baseline 污染窗口**：00:03:45–00:04:24 并行（lead 确认 00:04:24 kill；pagination-web 误启动）；search 高值样本 rep5 128/00:03:30、rep8 208/00:03:59、rep9 512+LT244/00:04:10、rep10 480+LT232/00:04:25、rep11 192、rep15 208、rep17 584、rep18 192+LT165/00:05:50；rep8–10 与污染重叠，但 rep15/17/18 在 00:05:21–00:05:50 仍高 → 不能全归污染。**首轮全部 20 measured 保留未筛；after JSON 未改**。lead 计划另开短 quiet 窗仅 `--only=search` clean rerun，另文件 `frontend-runs-inp-round7-after-clean-search.json` + 独立 traces（首轮保留为 attempt1；两轮并列，不择优隐藏）。其他 4 项 PASS 保留首轮；clean rerun 只补 search。
- **clean search rerun（00:19–00:22:31，attempt2）**：`docs/audit/frontend-runs-inp-round7-after-clean-search.json`（n_valid=20/20；20 traces `runs-inp-after-clean-search/`；served 仍 BV_qQn_O sha 05792d92…；served_assets_stable=true；**source_state=dirty/stable=false** 因并行 agent 静态编辑/docs；head ba95662）。**INP median 16 / P95 432 / max 552 ms**；onINP 20/432；e2e 701.5；inputDelay 0.4 / processing 0.6 / presentation 15.1；debounce 209；apiWait 255；**LTmax 287**；LT total median 0。P95≤500 PASS，但 **LTmax 287>200 FAIL → NOT_MET（仅 LT）**。高值集中前段 rep2 432/00:19:42、rep3 168+LT217、rep4 120+LT217、rep5 552+LT287、rep6 320+LT135、rep8 184、rep9 184；rep10–20 基本 16ms/LT0。全部保留未筛。**两轮都 NOT_MET → search 仍 NOT_MET（attempt1 P95+LT；attempt2 LT；不择优替换）**；status/reset/load-more/rapid PASS 保留首轮。
- **build 绑定**：Runs INP after（attempt1/clean）实测于 **ba95662 / index-BV_qQn_O.js (05792D92…)**；之后 lead 为 Jobs IME Escape fallback 再 build **d93c3e9 / index-rDJHpseP.js (61AA440D…)**；`git diff ba95662..d93c3e9` 仅 `JobsSearchBox.vue` + 其测试 + `frontend_jobs_ime_round7.mjs`（Runs 源码未变，bundle 名/hash 变）。**compare/notes 如实披露：Runs INP after 绑定 ba95662（非最终 d93c3e9）；pipeline/Runs after 将绑定最终 d93c3e9**；不声称 INP 在最终 head 重测。

## 2. Pipeline 8/8（baseline 已按 lead B 裁决降级为 7/8 + coverage gap；after 待 PIPELINE AFTER GO）
- `frontend_runs_pipeline_round7.mjs`：R6 适配；真实 locator click `.hmore button.btn-more`；baseline 旧 dist 无 R7 offsetDiag/tree/memory 字段 → null/N/A（不当 0）；after 记录 `offsetDiag` cumulative（treeNodesVisited/treeNodesUpdated/aggregateUpdates/treeRebuilds/offsetRebuilds/offsetSuffixRecomputed/heightBatches/...）、`rowViews/rowViewsAllocated/rowViewCount/mapSizes/measuredKeyCount`、`rowEntriesCreated/groupEntriesCreated`、existing*/copied/prefix/fallback、DOM/heap/appendWall/appendDuration、12+R7 checks。
- **baseline 25k@50 两次尝试均未成为有效完整 baseline**：① 23:35–23:47 attempt 在 23:45 build 覆盖 QA 后混入新 dist（served 最终 C9WTqjmB）→ 保存 `data/_testtmp/r7-pipe-baseline-25k50-mixed-invalid-attempt.json`（3.1MB）+ log，**不采用**；② 23:50–23:58 用 18886 静态 baseline 重跑，lead 裁决 B 后停于 **batch 250/499**（无最终 JSON）→ 保存 `data/_testtmp/r7-pipe-baseline-25k50-stopped-coverage-gap.log`，**stopped_coverage_gap 不伪造**。**R7 pipeline baseline 最终 7/8**：`docs/audit/frontend-runs-pipeline-round7-baseline.json` = R6 after 同 build BDKH8P8M 7 combos（`reused_same_build_baseline`，84/84 checks 仅 7 场景），**缺 `runs-pipeline-25000-p50`**（`baseline_reuse.coverage_gap` / note 明写；unit 25k@50 通过由 owner 报告）；**不写 8/8**。after 需本轮完整 8/8（含 25k@50/100）3 并发（P1/P2/P3）→ merge。
- smoke 1000@50 baseline：19/19 批、existing=0、rowEntries=50/批、12/12 checks、exit0。

## 3. Memory/mobile/scroll/flow（待 baseline 窗口2 + after）
- 脚本 `frontend_perf_round7_runs.mjs`：loaded 1000/5000/10000 desktop 1440×900 & mobile 390×844 n=10（real wheel+keyboard；desktop loaded 附 R5 probe 子集）；25000 desktop/mobile n=2（load + short real wheel）；flow `runs-b-flow-1000-{desktop,mobile}` n=10：100 首屏→真实 click load-more→200→real scroll→expand/collapse（`.h-expand`/`.hexpand`）→rapid reverse wheel (±交替)→status filter→reset；每 measured trace；memory 在 after_load/load_more/scroll/expand/reverse/flow 各点采 `performance.memory` + DOM + snapshot 字段（rowViews/mapSizes/measuredKeyCount/entries/offsetDiag/session）。
- baseline 待采：mobile loaded n=10、25k desktop/mobile n=2、flow desktop/mobile n=10（桌面 loaded 复用 R6 after 同 build 转换：`data/_testtmp/merge-r7-runs-baseline.mjs`）；after 全采。
- R7 新诊断只 after 有：`rowViews/rowViewsAllocated/mapSizes/memoryDiag/offsetDiag` 等；baseline N/A。

## 4. Compare/disposition（待 after）
- `frontend_perf_round7_compare.mjs` 读 R7 INP/pipeline/runs baseline/after + R6 comparison；输出 `frontend-perf-round7-compare.{json,md}`/comparison、`frontend-perf-round7-regressions-disposition.{json,md}`；配置 `data/_testtmp/r7-disposition-config.json` 提供 12 条 classification/rationale 与 target overrides。
- 12 条 R6 regressions：R6 值 + R7 baseline→after 映射；Jobs 3 条标 R7 未复测。
- 未决：after build/INP/Pipeline/runs 全量；待 build 通知。
