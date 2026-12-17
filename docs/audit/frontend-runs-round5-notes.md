# Round5 R5-RUNS notes — sticky O(log G) / measured cache + append / 搜索 INP（最终 head 06d2cee）

作者：perf-trace（task-9）；日期：2026-12-17。
任务书：`C:\Users\Administrator\Desktop\DATA2X_ROUND5_AI_REMEDIATION_TASKBOOK.md` §4/§5/§6/§10.2/§11。
汇总：`docs/audit/frontend-runs-round5-comparison.{json,md}`（及 `docs/audit/round5/` 副本）；本 notes 同步副本 `docs/audit/frontend-runs-round5-notes.md`。
证据：`docs/audit/frontend-runs-inp-round5-{baseline,after,after-contended}.json`、`docs/audit/frontend-runs-virtual-round5-after.json`、traces `docs/audit/frontend-perf-round5-traces/runs-inp-{baseline,after,after-contended}/`（各 20 gz）。

## 0. 最终状态

| 任务 | 状态 | 证据 |
|---|---|---|
| RUNS-STICKY-01 | **通过**：O(log G) 比较、entriesScanned=0、DOM 有界 | 单测 9 + 组件 16 + 浏览器 100/1k/5k/10k 诊断 |
| RUNS-CACHE-02 | **通过**：append 快路径、reset prune 有界、DOM 实测保留 | 单测 21+16；pointer click 9 批/reset 3 轮/RO batch |
| RUNS-INP-03 | **最终 quiet after 达标**：median 64 / P95 176 / max 240ms；LTmax 0；checks 0；**verdict=met** | n=20 + 20 traces + 3 profiles；contended attempt 独立保留 |

最终代码/构建：**head `06d2cee78a2141832fa5028ef75a3fa773f8b1a6`**（main clean；含 Jobs 几何/reveal/focus 修复 + audit authPhase）；**dist `index-DCm04X3e.js`**（16:45:36，195052B；asset sha256 `8715c4f360a7de68a9ffd316d6dbb040916f0bcb211a1b26961e2f7c481a26d8`；index.html sha `f140feea5dd04dcd020f85758685dc3e76d5840cd7582938bfcf6df3c117bc97`）。
**两个 attempt 均保留**：final evidence = 安静窗口重跑（`...-after.json` + `runs-inp-after/`）；contended = 同 head/同 dist/同 harness 但 load 79 的一次（`...-after-contended.json` + `runs-inp-after-contended/`），不删除、不择优隐去。

## 1. 环境与等价（关键）

- baseline：`18884` 静态 stub（`data/_testtmp/r5-baseline-serve.cjs`，服务 `data/_testtmp/r5-baseline-dist` 旧 build `index-CL5yjbTK.js`，index.html sha `00650f77…`）；`git_head=fe1e294`、source dirty/false（旧 dist 对照 extra；工作树含 R5 源码但 served 明确旧快照）。
- after：`18885` **同款静态 stub 副本**（仅端口/dist 差异）服务 `web/dist` 新 build `index-DCm04X3e.js`；**head 06d2cee、source_state=clean、worktree_clean=true、source_stable=true**。
- 两侧 `/api/runs/all?pagination=cursor`、`/api/runs` 同 mock（1000 条单页夹具；ACDOCA 返回 100/页；25ms）；其它 API stub。QA 18877 仅 build 验证/virtual 诊断，不用于 INP after。
- 历史无效/作废：15:22 QA 18877 run（环境不等价+旧误标判据+source_stable false）；8f7add8 / 7f55307 的 after（旧 head）不作最终。**contended attempt**：head 06d2cee、dist DCm04X3e、同 harness 的第一次重跑，运行中 load=79，产生离群；已复制保存为独立文件+trace dir（20 gz），final 重跑在安静窗口（before load=10 / during 54,32 含我方 harness+browser / after 6；无其它 frontend/pagination/cargo 进程）覆盖 after 文件与 traces。
- 方法：加载后 settle 3000ms + 聚焦后 1000ms 再键入；真实 `page.keyboard.type('ACDOCA',{delay:35})`；warmup2 + measured20 独立 context；Event Timing + web-vitals 6.2.3 onINP(reportAllChanges:true)；trace 每 measured（20 gz）+ CPU profile 前3；debounce 240 与 e2e 分开，不入 INP。
- 探索性实验（非正式，仅设计方法）：settle 350→3000ms 使 baseline INP≈976→232ms；dummy 输入/禁 glass CSS 显示 SwiftShader+glass 的 presentation 地板；故正式固定 settle，两侧同法。未在正式环境采样 load 同期（baseline），仅记录 after 两 attempt load。

## 2. 最终 INP 结果（n=20）

| 指标 | baseline median/P95/max | after quiet median/P95/max | contended median/P95/max |
|---|---:|---:|---:|
| search INP 代理 ms | 92 / 608 / 896 | **64 / 176 / 240** | 244 / 1288 / 1488 |
| web-vitals onINP ms | 120 / 608 / 896 | 76 / 248 / 544 | 364 / 1288 / 1488 |
| e2e 墙钟 ms | 560.5 / 1918 / 2185 | **518.5 / 1145 / 1231** | 1621.5 / 2490 / 3349 |
| typing 后→应用 ms | 310 / 590 / 874 | 279.3 / 425.4 / 563.2 | 431.1 / 1211 / 1348.6 |
| LongTask max ms | 0 / 189 / 256 | **0 / 0 / 0** | 0 / 350 / 447 |

- quiet checks：stale 0 / old_result_mislabeled 0 / wrongRows 0 / applied_failures 0 / errors 0 / all_last_calls_final_keyword=true。contended checks 同样 0/0/0。
- 目标：median≤200 **met（64）**；P95≤500 **met（176）**；LongTask≤200 **met（0）**；verdict **met**（quiet final）。contended attempt 的 verdict 为 not_met（median244/P95 1288/LTmax447），作为环境敏感性保留、不掩盖。
- quiet 样本排序：`64×14, 72, 168, 168, 168, 176, 240`；baseline：`88×10,96×3,144,280,392,568,600,608,896`；contended：`64×5,144,168,192,208,208,280,280,456,520,632,736,832,888,1288,1488`。
- 误标判据（8f7add8 修正）：每 40ms timeline 采样「筛选后」+ 当前 `input.value` + pending + 可见行；仅筛选后、**无 pending 提示**、行非空、当前输入非空且行不匹配**当前输入**才计；慢键入时部分关键字（A/ACDOC/ACDO…）中间查询若 pending 可见/行对应当前已应用词则不计（非旧结果冒充新结果）。应用后可见行全含 ACDOCA；最后 mock keyword=ACDOCA；stale/wrongRows 计入 checks。
- trace/CPU（20 traces；3 profiles）：typing script self median **7.2→3.6ms**、style 13.4→11.1ms；api-wait LT max 0；baseline top `T`(index) 183.9ms、`u`(setViewportHeight forced layout) 116.5ms、`ce`(resetScroll)22ms；after top `Ne`(Runs chunk)18.8ms、`evaluate`10ms(harness)、`query`7.9ms(Playwright)；`u/T/ce` 不再居前。contended 离群中多数 LT 0（presentation/compositor），外部负载放大尾部。

## 3. 实现摘要（commit 3b9ae1c/8f7add8 等；现在 06d2cee）

- `web/src/lib/virtualList.ts`：公共前缀检测 append/suffix/truncate/full/same；append 增量 push 新 key/estimate/height/offset；同 key estimate 不覆盖 measured；中间插入/排序 suffix/full；重复 key fallback；`lastUpdate/getUpdateStats`；`measuredKeyCount/pruneMeasuredToKeys/resetMeasurementsForQuery/release`；applyHeights 一批一结构更新。
- `web/src/lib/runsStickyIndex.ts`（新）：group 下标数组 + upper-bound 二分，实时 model.offsetAt/heightAt；top≤0 不 sticky；真实头在顶不双层/下一组顶替/无组/单组；诊断计数 entriesScanned=0。
- `RunsHistoryVirtualList.vue`：applyEntries 公共前缀 append 只增量 row maps/rowKeys/stickyIndex；same 不重建；联合 watch resetToken → resetScroll + prune；ResizeObserver pendingHeights + queueMicrotask 合并；卸载清理；getSnapshot v2 诊断字段（含 domNodes）。
- 移除搜索响应后 `setViewportHeight()` 读 clientHeight 强制 layout；视口高改由 scroller ResizeObserver contentRect；仅非回顶 full/缩短才钳制 scrollTop。
- `RunsSearchInput.vue`（新）：非响应式本地草稿（plain draft + input.value；localPending 仅待应用翻转时响应式）；240ms debounce；IME compositionstart/update 不调度，compositionend 后一次调度；外部 modelValue 变化同步 value/取消 timer；busy prop；静态小环（无 CSS 动画、无布局位移）+ sr-only `.hsearch-pending[role=status][data-hist-filtering="1"]`；flush()/clear()；不拦截 Enter/Esc（原生 type=search + input 走同一 debounce）；保留 `.hsearch-in`/aria/placeholder/fill。
- `useRunsHistory.applyKeyword(v)`：清 filter timer、抑制 keyword watcher、立即赋值 + `loadHist({keepList: histLoaded})` → 1 请求；legacy 本地过滤；状态 watcher 0ms timer 被清；保留 keepList/Abort/generation/cursor reset。
- `Runs.vue`：替换输入组件；`.hbar`/`.hstatus` click capture flush；清除筛选先 clearSearchDraft（修复仅状态筛选+草稿未应用 keyword 仍 '' 不触发 watch）；pending 移入组件 busy，不闪整页。
- 单测：Runs 6 文件 **85/85**（virtualList 21、runsStickyIndex 9、runsHistoryView 5、useRunsHistory 25、RunsHistoryVirtualList 16、RunsSearchInput 9）；`RunsSearchInput` 9 覆盖本地草稿不逐键 emit/240ms/flush/外部同步/busy/IME/不 preventDefault；`useRunsHistory` +3 applyKeyword。
- 未改 Jobs/JobForm/后端/audit 工具/Round4 证据与脚本；Round4 harness 未改。

## 4. 浏览器诊断（最终 virtual，QA 18877，head 06d2cee，DCm04X3e，27/27 PASS）

Sticky（24 scroll 位置；model 实时 offset）：
| 行数 | groups | maxComparisons | bound | entriesScanned | lookups | totalComparisons | DOM rows@load | max DOM nodes | sticky seen |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 1 | 1 | 3 | 0 | 46 | 44 | 16 | 963 | 24/24 |
| 1000 | 10 | 4 | 6 | 0 | 77 | 272 | 16 | 963 | 24/24 |
| 5000 | 50 | 6 | 8 | 0 | 75 | 420 | 16 | 944 | 20/24 |
| 10000 | 100 | 7 | 9 | 0 | 76 | 499 | 16 | 944 | 20/24 |

- groupEntryIndicesLength=G；entriesScanned=0；`.v-sticky` 与 stickyVisible 一致；renderedRows=domRows≤25；domNodes≤963（load 725）。纯单测 10k 单行组 ≤15 次比较。
- append：pointer click 9 批 100→1000 = **661/528/1026/319/632/357/384/416/473 ms**；每批 lastUpdate.mode=append、applyEntriesDiag.mode=append、appended=101、rebuilt=0；full=0/suffix=0（loadmore期间）。结束 loaded=1000、rowKeys=1000 unique、entries=1010、DOM16/725、measured 37 保留。
- reset 查询 ACDOCA→VBAK→ACDOCA：loaded100、entries104、measuredKeyCount=17 有界、prunes 1/2/3。
- 清空回 100 条并滚动：DOM17/755、measured74；updateStats={updates:14,appends:10,suffixRebuilds:4,fullRebuilds:0,truncates:0,sameUpdates:0,prefixComparisons:4555,appendedEntries:1010,rebuiltEntries:407,offsetsComputed:3074,heightBatches:9,heightEntries:145,heightApplied:131,heightChangedBatches:9,prunes:4,prunedKeys:57}（suffix=4 来自查询/清空重置）。
- IME 合成：composition 中 600ms 0 请求 + pending=true；compositionend 后仅 1 次 ACDOCA、无额外；卸载 diag undefined；RO 批处理单测 heightFlushCount=1。

## 5. 测试/构建/E2E
- 我的文件 eslint 0 errors（既有 any warning）、vue-tsc 0 errors；lead 先前全仓 Vitest 520/520、check exit0；最终 head 06d2cee 由 lead/pagination 验证 + build DCm04X3e。
- E2E clean 回归（visual_metrics / visual_selftest / audit_selftest / review / capture）：**待 FINAL E2E GO2 在 06d2cee 上重跑**；8f7add8 上曾跑过 1–4（visual 70 route checks/0 fail、visual selftest 5/5·21/21、audit selftest 24/24·107/107、review 80/80）但 source head stale，不作为最终；capture 尚未跑（等 audit 完成/最后）。

## 6. 复现命令
```powershell
cd 'E:\SW Upload\DATA2X Project\data2x'
# baseline old dist static stub 18884 (already run; extra)
node scripts/frontend_runs_inp_round5.mjs --phase=baseline --base=http://127.0.0.1:18884 --runs=20 --warmup=2 --settle-load=3000 --settle-focus=1000 --trace=all --profiles=3 --out=docs/audit/frontend-runs-inp-round5-baseline.json --traces=docs/audit/frontend-perf-round5-traces/runs-inp-baseline
# final after quiet (head 06d2cee; static stub 18885 serves web/dist; already run 17:04:31)
node scripts/frontend_runs_inp_round5.mjs --phase=after --base=http://127.0.0.1:18885 --runs=20 --warmup=2 --settle-load=3000 --settle-focus=1000 --trace=all --profiles=3 --out=docs/audit/frontend-runs-inp-round5-after.json --traces=docs/audit/frontend-perf-round5-traces/runs-inp-after
# virtual diag (QA 18877; head 06d2cee; already run 16:58)
node scripts/frontend_runs_virtual_round5.mjs --phase=after --base=http://127.0.0.1:18877 --sizes=100,1000,5000,10000 --out=docs/audit/frontend-runs-virtual-round5-after.json
```

## 7. 限制/未完成
1. 最终 quiet after 达标（64/176/240ms、LT 0、checks 0、met）；**contended attempt 同 head 下 P95 1288/LT 447** 说明外部负载会放大呈现尾部；两者均保留；结论仅限安静窗口+当前 head/dist。
2. baseline 旧 dist 脏工作树对照 vs after clean 新 chunk；同款静态 stub/mock/settle/真实键盘；QA 只用于功能/诊断。
3. headless+SwiftShader（gpu_verified=false），非真实 GPU/RUM/生产；绝对值不可外推。
4. 1000 loaded 为非契约单页 mock 夹具；真实分页/加载更多用 100/批 pointer click 验证；不作分页契约结论。
5. IME 为单测+合成 composition；未做真实系统 IME 人工/跨浏览器/移动端/RUM。
6. E2E 1–4+capture 最终 06d2cee 版待 go2；旧 8f7add8 产物 stale。
7. 早期 quick/settle/dummy/glass 实验为探索性临时脚本输出，非正式证据；正式数字仅来自上述 JSON/traces。
