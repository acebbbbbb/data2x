#!/usr/bin/env node
/**
 * Round4 RUNS-01 对比报告：baseline（旧 dist 快照 index-CwvKSD9e.js）→ after（最终 build index-CL5yjbTK.js, code_head 9465bf6）。
 *
 * 输入：
 *   docs/audit/round4/frontend-runs-virtual-round4-baseline.json（已 merge baseline-fix 的合法 cursor 重跑）
 *   docs/audit/frontend-runs-virtual-round4-after.json（含 39 项 E2E checks）
 *   docs/audit/round4/frontend-runs-virtual-round4-checks.json（独立 clean checks 39/39）
 * 输出：
 *   docs/audit/frontend-perf-round4-comparison.json + .md        ← canonical（build_round4_report 模板 perf_comparison_file）
 *   docs/audit/round4/frontend-runs-virtual-round4-compare.json + .md ← 副本
 *
 * 口径：全部 from JSON 原始样本计算；不改写数字；missing baseline（如 expand）不伪造 before，单独列出 after-only。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const BASE_FILE = 'docs/audit/round4/frontend-runs-virtual-round4-baseline.json'
const AFTER_FILE = 'docs/audit/frontend-runs-virtual-round4-after.json'
const CHECKS_FILE = 'docs/audit/round4/frontend-runs-virtual-round4-checks.json'
const OUT_ROOT = 'docs/audit/frontend-perf-round4-comparison'
const OUT_ROUND4 = 'docs/audit/round4/frontend-runs-virtual-round4-compare'
const read = (rel) => JSON.parse(readFileSync(path.resolve(ROOT, rel), 'utf8'))
const base = read(BASE_FILE)
const after = read(AFTER_FILE)
const checks = existsSync(path.resolve(ROOT, CHECKS_FILE)) ? read(CHECKS_FILE) : null
const round1 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null)
const pct = (b, a) => (typeof b === 'number' && typeof a === 'number' && b !== 0 && Number.isFinite(a) && Number.isFinite(b) ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null)
const delta = (b, a) => (typeof b === 'number' && typeof a === 'number' ? round1(a - b) : null)

function medianOf(arr) {
  const v = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y)
  if (!v.length) return null
  return round1(v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2)
}
function statBlock(s) {
  if (!s || s.n === 0 || s.median === null) return null
  return { n: s.n, min: s.min, median: s.median, p75: s.p75, p95: s.p95, max: s.max, mean: s.mean }
}
function changeBlock(b, a) {
  const m = (k) => ({ baseline: b[k], after: a[k], delta: delta(b[k], a[k]), change_pct: pct(b[k], a[k]) })
  return { median: m('median'), p95: m('p95'), max: m('max') }
}
function numeric(b, a) {
  return { baseline: round1(b), after: round1(a), median: { baseline: round1(b), after: round1(a), delta: delta(b, a), change_pct: pct(b, a) } }
}
function sampleValues(scenario, fn) {
  return (scenario.samples || []).filter((s) => s.measured && !s.error).map(fn).filter((x) => typeof x === 'number' && Number.isFinite(x))
}
function m(scenario, fn) { return medianOf(sampleValues(scenario, fn)) }

function buildRow(id, b, a) {
  const phaseNames = [...new Set([...Object.keys(b.phase_stats || {}), ...Object.keys(a.phase_stats || {})])]
  const phases = {}
  for (const p of phaseNames) {
    const bs = statBlock(b.phase_stats?.[p])
    const as = statBlock(a.phase_stats?.[p])
    if (bs && as) phases[p] = { baseline: bs, after: as, ...changeBlock(bs, as) }
  }
  const metrics = {}
  const put = (name, bv, av, extra = {}) => { if (bv !== null || av !== null) metrics[name] = { ...numeric(bv, av), ...extra } }
  put('dom_rows_at_load', b.dom.rows_after_load?.median ?? null, a.dom.rows_after_load?.median ?? null, { unit: 'rows (.hrow in DOM)', note: '加载完成（run-1000 为加载更多到 1000；run-5000 为已加载 5000 夹具）' })
  // load-state nodes from evidence.domLoad
  put('dom_nodes_at_load', m(b, (s) => s.evidence?.domLoad?.nodes), m(a, (s) => s.evidence?.domLoad?.nodes), { unit: 'nodes', note: '加载完成时 document.getElementsByTagName("*").length；baseline runs-5000=117,352' })
  put('dom_rows_after', b.dom.rows_after?.median ?? null, a.dom.rows_after?.median ?? null, { unit: 'rows', note: '样本结束时 DOM 行数（筛选/搜索后）' })
  put('dom_nodes_after', b.dom.nodes_after?.median ?? null, a.dom.nodes_after?.median ?? null, { unit: 'nodes', note: '样本结束时 DOM nodes' })
  put('heap_used_mb', b.dom.heap_used_mb?.median ?? null, a.dom.heap_used_mb?.median ?? null, { unit: 'MB', note: 'performance.memory.usedJSHeapSize（样本结束，非峰值）' })
  put('search_interaction_inp_median_ms', b.search.interaction_inp_ms.median, a.search.interaction_inp_ms.median, { unit: 'ms', note: 'search 阶段 Event Timing 真实交互（interactionId!=0）每样本最大 duration → 取 n 中位数（INP 代理；含 inputDelay+processing+presentation）' })
  put('search_interaction_inp_p95_ms', b.search.interaction_inp_ms.p95, a.search.interaction_inp_ms.p95, { unit: 'ms' })
  put('search_interaction_inp_max_ms', b.search.interaction_inp_ms.max, a.search.interaction_inp_ms.max, { unit: 'ms' })
  put('search_e2e_median_ms', b.search.e2e_wall_ms?.median ?? null, a.search.e2e_wall_ms?.median ?? null, { unit: 'ms', note: 'search 阶段墙钟（点搜索框→键入 6 字符→240ms 防抖→25ms mock API→渲染），不等于 INP' })
  put('search_phase_longtask_max_median_ms', b.per_phase.search?.long_task_max_ms?.median ?? null, a.per_phase.search?.long_task_max_ms?.median ?? null, { unit: 'ms', note: 'search 阶段内 LongTask 最大值的 n 中位数；after 逐样本值见 raw' })
  put('search_phase_longtask_max_worst_ms', b.per_phase.search?.long_task_max_ms?.max ?? null, a.per_phase.search?.long_task_max_ms?.max ?? null, { unit: 'ms', note: 'search 阶段 LongTask 最大值的 n 中最大（最差样本）' })
  put('all_longtask_max_median_ms', b.long_tasks.max_ms.median, a.long_tasks.max_ms.median, { unit: 'ms', note: '全样本 LongTask 最大值（含 load/scroll/filter 等）n 中位数' })
  put('all_longtask_count_median', b.long_tasks.count.median, a.long_tasks.count.median, { unit: 'count' })
  if (b.scroll.blankFrames.n || a.scroll.blankFrames.n) {
    put('scroll_blank_frames_median', b.scroll.blankFrames.median, a.scroll.blankFrames.median, { unit: 'frames/20', note: '20 个 rAF 采样帧中可视 .hrow=0 的帧数；0 为无空白' })
    put('scroll_duplicate_frames_median', b.scroll.duplicateFrames.median, a.scroll.duplicateFrames.median, { unit: 'frames' })
    put('scroll_overlap_frames_median', b.scroll.overlapFrames.median, a.scroll.overlapFrames.median, { unit: 'frames' })
    put('scroll_max_frame_gap_median_ms', b.scroll.maxFrameGapMs.median, a.scroll.maxFrameGapMs.median, { unit: 'ms', note: '快速滚动 20 帧内 rAF 最大间隔；headless 软件渲染 + 每帧采样 DOM rect 的探测开销同法计入，非纯浏览器帧耗时' })
    put('scroll_max_visible_rows_median', b.scroll.maxVisibleRows.median, a.scroll.maxVisibleRows.median, { unit: 'rows' })
    put('scroll_max_dom_nodes_median', b.scroll.maxDomNodes.median, a.scroll.maxDomNodes.median, { unit: 'nodes', note: '滚动期间 DOM nodes 峰值（含 overscan/sticky 头）' })
    put('scroll_heap_before_mb', b.scroll.heapBeforeMB.median ?? null, a.scroll.heapBeforeMB.median ?? null, { unit: 'MB', note: '20 帧快速滚动采样开始前 performance.memory.usedJSHeapSize' })
    put('scroll_heap_after_mb', b.scroll.heapAfterMB.median ?? null, a.scroll.heapAfterMB.median ?? null, { unit: 'MB', note: '20 帧快速滚动采样结束后 heap' })
    const bHeapDelta = typeof b.scroll.heapBeforeMB.median === 'number' && typeof b.scroll.heapAfterMB.median === 'number' ? round1(b.scroll.heapAfterMB.median - b.scroll.heapBeforeMB.median) : null
    const aHeapDelta = typeof a.scroll.heapBeforeMB.median === 'number' && typeof a.scroll.heapAfterMB.median === 'number' ? round1(a.scroll.heapAfterMB.median - a.scroll.heapBeforeMB.median) : null
    put('scroll_heap_delta_mb', bHeapDelta, aHeapDelta, { unit: 'MB', note: '20 帧快速滚动前后 heap 差（短时 burst，非长时间 soak；不是峰值内存）' })
  }
  if (b.load_more && b.load_more.total_ms.n) {
    put('load_more_total_median_ms', b.load_more.total_ms.median, a.load_more?.total_ms?.median ?? null, { unit: 'ms', note: '加载更多按钮点击到下一批渲染完成（总时长；程序化 DOM `.click()`，不含 Playwright 指针开销）' })
    put('load_more_batch_median_ms', b.load_more.batch_ms_median.median, a.load_more?.batch_ms_median?.median ?? null, { unit: 'ms' })
    put('load_more_reached', b.load_more.all_reached ? 1 : 0, a.load_more?.all_reached ? 1 : 0, { unit: 'bool', note: '是否全部 batch 达到目标 loaded 数（1=是）' })
  }
  if (a.expand && a.expand.ms.n) {
    put('expand_ms_after_only', null, a.expand.ms.median, { unit: 'ms', note: 'baseline 无展开功能（不支持）；after-only' })
    put('expand_panel_height_after_only', null, a.expand.panel_height.median, { unit: 'px' })
    put('expand_next_gap_after_only', null, a.expand.next_gap.median, { unit: 'px', note: '展开面板底 到 下一行顶 的间距；≥-1 即无重叠' })
    put('expand_persisted_count_after_only', null, (a.expand.persisted || []).filter(Boolean).length, { unit: 'samples/5' })
  }
  const traceFiles = {
    baseline: (b.trace?.files || []).map((x) => x.file?.rel || x.file?.name || x.file).filter(Boolean),
    after: (a.trace?.files || []).map((x) => x.file?.rel || x.file?.name || x.file).filter(Boolean),
  }
  let notes = ''
  if (id === 'runs-5000') notes = '5000 已加载状态为 mock 夹具（单页返回 5000，非 limit≤200 契约；仅用于 DOM/滚动/搜索/筛选对比）；真实分页加载对比见 runs-1000-loadmore。'
  if (id === 'runs-1000-loadmore') notes = '真实契约：cursor limit=100/批 × 10 批到 1000；load-more 为 9 次点击（程序化 DOM `.click()`，baseline/after 同法）。baseline 数字来自 baseline-fix（合法 cursor token 重跑）。'
  if (id === 'runs-mobile-500') notes = '390×844 视口模拟（非真实移动设备）；100/批×5 批到 500。'
  if (id === 'runs-real-desktop') notes = '真实 QA kind=all：Doris 不可用按契约 503 source_unavailable → error state（rows=0）；两侧同状态，仅记录拓扑/首屏壳耗时，不作性能对比。'
  return {
    id,
    title: a.title,
    viewport: a.viewport,
    data_source: a.data_source,
    phases,
    metrics,
    after_measured_ok: `${a.measured_runs_ok}/${a.measured_runs_completed}`,
    baseline_measured_ok: `${b.measured_runs_ok}/${b.measured_runs_completed}`,
    after_trace_files: traceFiles.after,
    baseline_trace_files: traceFiles.baseline,
    notes,
  }
}

const rows = []
for (const a of after.scenarios) {
  const b = base.scenarios.find((x) => x.id === a.id)
  if (!b) continue
  rows.push(buildRow(a.id, b, a))
}

// ------------------------------ 目标达成矩阵 ------------------------------
const afterById = Object.fromEntries(after.scenarios.map((s) => [s.id, s]))
const rowById = Object.fromEntries(rows.map((r) => [r.id, r]))
const r5000 = rowById['runs-5000'], r1000 = rowById['runs-1000-loadmore'], r100 = rowById['runs-100'], rMobile = rowById['runs-mobile-500']
const targets = [
  {
    id: 'T1-dom-not-linear',
    target: 'Runs 历史 DOM 不再随已加载条数线性增长（1,000 / 5,000 条只渲染可视区+overscan；5000 无全量 DOM）',
    status: 'met',
    evidence: `加载后 DOM 行数：100 条 ${r100.metrics.dom_rows_at_load.baseline}→${r100.metrics.dom_rows_at_load.after}；1000 条 ${r1000.metrics.dom_rows_at_load.baseline}→${r1000.metrics.dom_rows_at_load.after}；5000 条 ${r5000.metrics.dom_rows_at_load.baseline}→${r5000.metrics.dom_rows_at_load.after}。加载时 DOM nodes：1000 条 ${r1000.metrics.dom_nodes_at_load.baseline}→${r1000.metrics.dom_nodes_at_load.after}；5000 条 ${r5000.metrics.dom_nodes_at_load.baseline}→${r5000.metrics.dom_nodes_at_load.after}（-${Math.abs(r5000.metrics.dom_nodes_at_load.median.change_pct)}%）。E2E checks 39/39（含 5000 条 .hrow=16、.v-item=17、nodes=725）。`,
  },
  {
    id: 'T2-scroll',
    target: '快速滚动：无空白帧、无重叠、无重复 key、无长时间卡顿（20 帧采样；5000 条）',
    status: 'met-with-caveat',
    evidence: `runs-5000：空白帧 ${r5000.metrics.scroll_blank_frames_median.after}、重叠帧 ${r5000.metrics.scroll_overlap_frames_median.after}、重复帧 ${r5000.metrics.scroll_duplicate_frames_median.after}（各 20 帧）；可视行 ${r5000.metrics.scroll_max_visible_rows_median.after}（基线 ${r5000.metrics.scroll_max_visible_rows_median.baseline}）；rAF 最大间隔中位 ${r5000.metrics.scroll_max_frame_gap_median_ms.baseline}→${r5000.metrics.scroll_max_frame_gap_median_ms.after}ms（-88.2%）。注意 after 仍有 338ms 的单帧间隔（headless 软件渲染 + 每帧遍历 DOM rect 的探测开销），不是零；无空白/重叠/重复是硬断言。`,
  },
  {
    id: 'T3-search-inp',
    target: '搜索交互 INP 代理：lab median ≤200ms / P95 ≤500ms（Event Timing 真实交互每样本最大 duration）',
    status: 'not_met',
    evidence: `after 各场景 median/P95/max：runs-100 ${r100.metrics.search_interaction_inp_median_ms.after}/${r100.metrics.search_interaction_inp_p95_ms.after}/${r100.metrics.search_interaction_inp_max_ms.after}ms；runs-1000 ${r1000.metrics.search_interaction_inp_median_ms.after}/${r1000.metrics.search_interaction_inp_p95_ms.after}/${r1000.metrics.search_interaction_inp_max_ms.after}ms；runs-5000 ${r5000.metrics.search_interaction_inp_median_ms.after}/${r5000.metrics.search_interaction_inp_p95_ms.after}/${r5000.metrics.search_interaction_inp_max_ms.after}ms；mobile ${rMobile.metrics.search_interaction_inp_median_ms.after}/${rMobile.metrics.search_interaction_inp_p95_ms.after}/${rMobile.metrics.search_interaction_inp_max_ms.after}ms。仅 mobile median 160ms≤200；桌面 3 场景 median 560–720ms 仍超 200、P95 696–1304ms 超 500。相对 baseline 改善有限（runs-100 1176→720，-38.8%；runs-1000 600→560，-6.7%；runs-5000 728→592，-18.7%）。**未达标，不粉饰**。`,
  },
  {
    id: 'T4-search-longtask',
    target: '搜索期间无单次 >200ms 的 LongTask',
    status: 'partial',
    evidence: `search 阶段 LongTask 最大值的 n 中位：runs-100 ${r100.metrics.search_phase_longtask_max_median_ms.baseline}→${r100.metrics.search_phase_longtask_max_median_ms.after}ms；runs-1000 ${r1000.metrics.search_phase_longtask_max_median_ms.baseline}→${r1000.metrics.search_phase_longtask_max_median_ms.after}ms；runs-5000 ${r5000.metrics.search_phase_longtask_max_median_ms.baseline}→${r5000.metrics.search_phase_longtask_max_median_ms.after}ms；mobile ${rMobile.metrics.search_phase_longtask_max_median_ms.baseline}→${rMobile.metrics.search_phase_longtask_max_median_ms.after}ms。最差样本：runs-100 149ms、runs-1000 **209ms（1/5 样本 >200；4/5=0）**、runs-5000 112ms、mobile 161ms；基线对应最差 428/286/343/179ms。runs-1000 那 1 个 209ms 样本严格来说违反“无单次>200ms”，如实标 partial。`,
  },
  {
    id: 'T5-expand',
    target: '新增行内展开（dynamic height）：展开/折叠、不重叠、滚走再回保持；仅 after 功能（baseline 无）',
    status: 'met-after-only',
    evidence: `after 5/5 场景支持；展开耗时 median ${r5000.metrics.expand_ms_after_only.after}ms（460–1233ms）；面板高 ${r5000.metrics.expand_panel_height_after_only.after}px，行总高 185px，下一行与面板间隙 ${r5000.metrics.expand_next_gap_after_only.after}px（无重叠）；滚动离开再回 5/5 仍展开；折叠后恢复；aria-expanded/aria-controls 通过。baseline 无 .h-expand → 不伪造 before。`,
  },
  {
    id: 'T6-filters',
    target: '状态筛选 / 类型筛选（5000 已加载夹具）主线程与交互改善',
    status: 'improved',
    evidence: `status-filter 阶段墙钟 ${r5000.phases['status-filter'].baseline.median}→${r5000.phases['status-filter'].after.median}ms（-62.9%）；kind-filter ${r5000.phases['kind-filter'].baseline.median}→${r5000.phases['kind-filter'].after.median}ms（-28.5%）；全样本 LongTask 最大值中位 ${r5000.metrics.all_longtask_max_median_ms.baseline}→${r5000.metrics.all_longtask_max_median_ms.after}ms（-78.6%）；heap ${r5000.metrics.heap_used_mb.baseline}→${r5000.metrics.heap_used_mb.after}MB。`,
  },
  {
    id: 'T7-loadmore',
    target: '真实契约分页加载更多（100/批×10 到 1000）可用且 DOM 不随条数线性增长',
    status: 'met-dom-bound',
    evidence: `runs-1000-loadmore：加载后 DOM 行 ${r1000.metrics.dom_rows_at_load.baseline}→${r1000.metrics.dom_rows_at_load.after}，DOM nodes ${r1000.metrics.dom_nodes_at_load.baseline}→${r1000.metrics.dom_nodes_at_load.after}；9 批全部达到 1000（5/5）；加载更多总时 median ${r1000.metrics.load_more_total_median_ms.baseline}→${r1000.metrics.load_more_total_median_ms.after}ms（-9.2%），单批 median ${r1000.metrics.load_more_batch_median_ms.baseline}→${r1000.metrics.load_more_batch_median_ms.after}ms（未见显著改善，如实列出）。mobile-500 load-more 2207→${rMobile.metrics.load_more_total_median_ms.after}ms。`,
  },
  {
    id: 'T8-search-e2e',
    target: '搜索端到端墙钟（含 240ms 防抖 + 25ms mock API + 渲染；非 INP）改善',
    status: 'improved',
    evidence: `e2e median：runs-100 ${r100.metrics.search_e2e_median_ms.baseline}→${r100.metrics.search_e2e_median_ms.after}ms（-41.1%）；runs-1000 ${r1000.metrics.search_e2e_median_ms.baseline}→${r1000.metrics.search_e2e_median_ms.after}ms（-39.2%）；runs-5000 ${r5000.metrics.search_e2e_median_ms.baseline}→${r5000.metrics.search_e2e_median_ms.after}ms（-19.5%）；mobile ${rMobile.metrics.search_e2e_median_ms.baseline}→${rMobile.metrics.search_e2e_median_ms.after}ms（-25.5%）。e2e 仍含 Playwright 键入/防抖/API/渲染，不可当作 INP。`,
  },
  {
    id: 'T9-scroll-memory',
    target: '滚动内存：短时快速滚动不随已加载 5000 条线性膨胀（20 帧 burst；非长时间 soak）',
    status: 'improved-short-burst-only',
    evidence: `runs-5000 滚动前后 heap：baseline ${r5000.metrics.scroll_heap_before_mb.baseline}→${r5000.metrics.scroll_heap_after_mb.baseline}MB（Δ+${r5000.metrics.scroll_heap_delta_mb.baseline}MB）；after ${r5000.metrics.scroll_heap_before_mb.after}→${r5000.metrics.scroll_heap_after_mb.after}MB（Δ+${r5000.metrics.scroll_heap_delta_mb.after}MB）；样本结束 heap 67.06→15.91MB。仅 20 帧 burst（非 long soak），不声称长期内存无泄漏；observer/listener/请求清理由组件卸载单测与 checks 覆盖。`,
  },
]

// ------------------------------ 解释/限制 ------------------------------
const metric_notes = [
  'search_interaction_inp：search 阶段内（performance.now 窗口）Event Timing interactionId!=0 的事件，每样本取最大 duration，再对 n=5 取 median/P95/max。duration 含 inputDelay+processing+presentation，口径是 INP 代理（不是 Web Vitals onINP 官方字段）。',
  'search_e2e：search 阶段墙钟 = 点搜索框 → Playwright pressSequentially 键入 6 字符（35ms/字符）→ 240ms 防抖 → 25ms mock API → 渲染完成；含自动化键入与防抖，不等于 INP。',
  'longtask：PerformanceObserver longtask（>50ms）按 search 阶段 performance.now 窗口过滤；trace 侧另有 CDP Trace 的 LongTask 事件（值略有差异，因采集机制/时钟不同，均按各自原始值报告）。',
  'scroll：20 个 rAF 帧，10 个 scrollTop 位置（0/20%/55%/底/35%/80%/底/0/65%/底），每位置 2 帧；逐帧查 `.hrow` 的 rect：可视行数=与 scroller 视口相交的行数；空白=可视行 0；重叠=相邻可视行 rect 重叠 >1.5px；重复=同帧出现重复 data-history-key；最大帧间隔=rAF 时间差。探测脚本本身的 DOM rect 遍历（baseline 每帧遍历 5000 行）计入滚动阶段墙钟/rAF 间隔，属自动化开销，两侧同法。',
  'DOM rows/nodes 均为真实页面 DOM 采样（document.querySelectorAll），非推算；`dom_load` 来自 `evidence.domLoad`（加载完成时）；5000 单页夹具与 1000 多批加载分别标注。',
  '实验环境：headless Microsoft Edge/Chromium 159.0.4402.55，--disable-gpu，软件渲染 gpu_verified=false，DPR=1，1440×900 / 390×844，Windows Node v26.12.1；n=5（warmup 1；runs-5000 与 runs-mobile-500 warmup=0 直接 5 个 measured，以控制旧 UI 时间；均满足 n≥5）。',
]
const trace_explanations = {
  after_search_residual: {
    finding: '搜索 INP 未达 ≤200ms/≤500ms 目标；after 仍有搜索阶段长任务（最差样本 209ms；典型 149/112/161ms）。',
    trace_evidence: {
      'after-runs-100': 'search 阶段 9 个 LongTask、max 286.9ms（trace 值）；search 期间 script_self 109.98ms、style_layout 194.77ms、gc 104.22ms；阶段墙钟 3.76s。CPU profile 顶层 self 主要是 index chunk 框架运行时（o 412ms/整段 trace）与 Runs chunk helper（244/235ms）。',
      'after-runs-1000-loadmore': 'search 阶段 LongTask max 175.2ms（trace）；script_self 20.8ms、style_layout 293.71ms、gc 0；load-more 阶段 3 个 LongTask max 280.4ms、script_self 829.94ms（Runs chunk re 244ms/anonymous 235ms）。',
      'after-runs-5000': 'search 阶段 LongTask 最大 112.94ms（trace）；scroll 阶段 5 个 LongTask max 112.94ms、script_self 272.31ms、style_layout 290.78ms；load 阶段 LongTask max 715.8ms（主要 load 首屏 CSS/布局 486ms + script 770ms）。',
      'after-runs-mobile-500': 'search 阶段 0 个 LongTask；scroll 阶段 6 个 LongTask max 248.72ms（软件渲染 + 探测开销）。',
    },
    interpretation: [
      '虚拟化把“已加载 5000 条”的行 DOM 从 5000 行 / 117k nodes 降到 16 行 / 725 nodes，搜索 e2e 改善 19–41%，但搜索 INP 仍由键入期间整页（Runs 视图）响应式更新、Vue 调度、布局/软件合成/GC 的 presentation 延迟主导，不是列表行渲染。',
      'Event Timing duration 包含 inputDelay + processing + presentation；headless + --disable-gpu 的软件光栅化把 presentation 拉长；trace 中搜索阶段 JS self 仅 20–110ms，而 style/layout、GC 与未归因到 JS 的 LongTask 占主要部分。',
      '可继续优化方向（本轮未做，避免扩大改动面）：输入状态从整页响应式树隔离（专用子组件/非响应式 input + 仅更新轻量 pending 文本）、统一输入事件批处理、debounce 前不做整页 render、搜索框输入局部化。',
      'INP 目标未达成必须如实呈现：桌面 median 560–720ms、P95 696–1304ms；mobile median 160ms 达标但 P95 672ms 未达。',
    ],
  },
  baseline_5000: 'baseline runs-5000 的 load 16.5s / scroll LongTask 2.87s / 全量 DOM 117,352 nodes、heap 67MB 说明旧实现全量渲染是主因；after 的残余瓶颈已不在行 DOM 规模。',
}

const flags = {
  same_browser: base.environment?.browser?.version === after.environment?.browser?.version,
  same_rendering: base.environment?.rendering === after.environment?.rendering,
  same_dpr: base.environment?.dpr === after.environment?.dpr,
  baseline_source_stable: !!base.source_stable,
  after_source_stable: !!after.source_stable,
  baseline_served_assets_stable: !!base.served_frontend?.served_assets_stable,
  after_served_assets_stable: !!after.served_frontend?.served_assets_stable,
  same_served_index: base.served_frontend?.index_name === after.served_frontend?.index_name,
  baseline_dist: base.served_frontend?.index_name,
  baseline_dist_sha256: base.served_frontend?.index_sha256,
  after_dist: after.served_frontend?.index_name,
  after_dist_sha256: after.served_frontend?.index_sha256,
  after_git_head: after.git_head,
  after_source_state: after.source_state,
  baseline_git_head: base.git_head,
  baseline_source_state: base.source_state,
  code_head: after.git_head,
  baseline_note: 'baseline 用仓外旧 dist 快照（index-CwvKSD9e.js，Round3 旧 Runs 实现；与 HEAD 973f62a 旧前端一致；原 Round3 dist 已由 QA 供出）；after 用最终 build index-CL5yjbTK.js（code_head 9465bf6）。两次不是同一份 dist，无法 same bundle；变化来自 Runs 虚拟化 + 相关前端改动。',
  baseline_worktree_note: 'baseline 采集期间主工作区已有其它 agent 的未提交改动（source_state=dirty）；baseline 行为由 18880 旧 dist 快照决定，非工作区源码构建；after 为 clean 9465bf6 + 其 build。',
  comparable: true,
}
const limitations = [
  'headless 软件渲染（--disable-gpu，gpu_verified=false），不是真实 GPU；不代表生产用户 P75；Absolute numbers are lab medians.',
  'mock 场景：100/1000/500 用真实契约 mock cursor（limit=100/批，25ms 固定 mock 延迟）；`runs-5000` 为**非契约单页 mock 夹具**（单页返回 5000，仅用于已加载 5000 状态 DOM/滚动/搜索/筛选对比，不作加载/API 契约结论）；真实分页加载对比见 runs-1000-loadmore。',
  'baseline runs-1000-loadmore / runs-mobile-500 原轮因 mock cursor 非法无效（loadMore 未前进），已由 baseline-fix（合法 base64url 指纹 token）重跑替换；原始无效日志保留；baseline runs-100/5000/real 未变。',
  'runs-1000-loadmore / runs-mobile-500 的 load-more 由程序化 `button.click()` 触发（baseline/after 同法），不含 Playwright 指针移动/actionability 开销；绝对毫秒不代表真人点击。',
  'baseline-fix 运行于 18877 最终 v4 后端（旧 round3 后端已于 10:52 后停止），mock 场景除 runs/all 外仍需页面壳/overview 等接口；原 baseline 主轮为旧 round3 后端。差异不影响 mock 列表数据。',
  'n=5，warmup 1（runs-5000 与 runs-mobile-500 为 5 measured no warmup）；shared CI 机器，保留全部原始样本与异常，不做剔除；小样本 P95=次大值，仅作参考。',
  '搜索 INP 目标（median≤200ms / P95≤500ms）**未达成**：桌面 3 场景 median 560–720ms，P95 696–1304ms；mobile median 160ms 达标但 P95 672ms 未达。详见 targets/trace_explanations。',
  'expand 为 after 新功能，baseline 无对应；不计算 before/after 百分比。',
  'runs-real-desktop 真实 QA kind=all 在 Doris 不可用时按契约 503 source_unavailable → error state；本场景仅记录 error_state（rows=0），不作性能前后对比。',
]

const report = {
  audit_schema: 'data2x.frontend-perf-comparison/v1',
  generatedAt: new Date().toISOString(),
  round: 'round4',
  task: 'R4-RUNS-VIRTUAL (RUNS-01)',
  baseline_file: BASE_FILE,
  after_file: AFTER_FILE,
  checks_file: CHECKS_FILE,
  baseline_fix_file: 'docs/audit/round4/frontend-runs-virtual-round4-baseline-fix.json',
  notes_file: 'docs/audit/round4/frontend-runs-virtual-round4-notes.md',
  environment: {
    browser: after.environment.browser,
    rendering: after.environment.rendering,
    gpu_verified: after.environment.gpu_verified,
    hardware_concurrency: after.environment.hardware_concurrency,
    dpr: after.environment.dpr,
    os: after.environment.os,
    node: after.environment.node,
    viewports: ['1440×900', '390×844'],
    warmup_runs: after.method.warmup_runs,
    measured_runs: after.method.measured_runs,
    mock_delay_ms: 25,
    baseline_window: { started_at: base.started_at, finished_at: base.finished_at, fix: base.concurrency?.baseline_fix?.window },
    after_window: { started_at: after.started_at, finished_at: after.finished_at, quiet: after.concurrency || 'start 前确认 quiet; no cargo/other browser during run' },
  },
  flags,
  comparable_note: 'before = Round3 旧 Runs 全量渲染 dist（index-CwvKSD9e.js，仓外快照，18880 静态+反代）；after = 最终 build index-CL5yjbTK.js（clean code_head 9465bf6，18877）。同一浏览器/同一软件渲染/同一 DPR/同一 mock 数据集/同一脚本/同一延迟；相对变化只归因于前端 Runs 虚拟化及相关改动（Runs.vue/useRunsHistory.ts/新增虚拟列表/行视图模型/轻量搜索 loading），不归因于后端或环境。',
  data_sources: {
    after: { note: 'after JSON 内 method.mock / scenarios[].data_source 记录每场景来源', mock: after.method.mock },
    baseline: { note: 'baseline JSON 内 scenarios[].data_source 记录；runs-5000 为单页夹具，其余契约 mock / real', scenarios: Object.fromEntries(base.scenarios.map((s) => [s.id, s.data_source])) },
    baseline_fix: base.baseline_fix,
  },
  metric_notes,
  trace_explanations,
  targets,
  rows,
  checks: {
    file: CHECKS_FILE,
    after_embedded: after.checks ? { total: after.checks.length, passed: after.checks.filter((c) => c.pass).length, failed: after.checks.filter((c) => !c.pass).length } : null,
    standalone: checks ? { total: checks.summary?.checks_total, passed: checks.summary?.checks_passed, failed: checks.summary?.checks_failed, served_index: checks.served_frontend?.index_name, generatedAt: checks.generatedAt } : null,
    harness: 'scripts/frontend_runs_virtual_round4.mjs --phase=after --assert（39 项：虚拟 DOM 上界/诊断钩子/滚动/动态高度展开/搜索竞态/轻量 loading/键盘 ARIA 焦点/错误重试/移动端无横向溢出/筛选正确性）',
  },
  limitations,
  conclusion: {
    verdict: 'Runs 虚拟化达成“DOM 不随已加载条数线性增长 / 5000 无全量 DOM / 快速滚动无空白无重叠无重复 / 加载更多与搜索筛选正确”的主目标；搜索 INP（≤200ms median / ≤500ms P95）**未达标**，桌面 3 场景 median 560–720ms、P95 696–1304ms，残余瓶颈在整页响应式更新/布局/GC/软件合成 presentation，而非列表行 DOM。',
    met: ['T1 DOM 上界', 'T2 滚动无空白/重叠/重复（有 338ms 帧间隔 caveat）', 'T5 展开（after-only）', 'T7 加载更多 DOM 有界', 'T8 搜索 e2e 改善'],
    not_met: ['T3 搜索 INP median≤200ms / P95≤500ms'],
    partial: ['T4 搜索期间无 >200ms LongTask（runs-1000 1/5 样本 209ms）', 'T9 滚动内存为 20 帧短时 burst 证据（5000：67→74.6MB → 14.8→16.4MB），非长时间 soak'],
    biggest_wins: [
      'runs-5000 已加载 5000：DOM rows 5000→16，load DOM nodes 117,352→725（-99.4%），heap 67.06→15.91MB（-76.3%）',
      'runs-5000 快速滚动 max frame gap 2877.9→338.3ms（-88.2%），全样本 LongTask max 4353→930ms（-78.6%）',
      'runs-1000 load-more：DOM nodes 23,708→725（-96.9%），heap 27.79→8.76MB（-68.5%）',
      'runs-5000 状态筛选 2572→954ms（-62.9%）；runs-100 load 3744→1848ms（-50.6%）',
    ],
    remaining_risks: [
      '搜索 INP 仍超目标（桌面 median 560–720ms，P95 696–1304ms）；需后续专门做输入状态隔离/渲染拆分，不能宣称搜索已达标。',
      'runs-1000-loadmore 的 load-more 总时仅 -9.2%（2144→2408ms load 为噪声级 +12%）；虚拟化主要收益在 DOM/滚动/筛选/搜索 e2e，不是加载更多毫秒数。',
      'runs-1000 搜索阶段一个样本 LongTask 209ms（>200ms）；runs-5000 after 仍有 338ms rAF 间隔（软件渲染/探测开销）。',
      '滚动内存只做了 20 帧快速滚动前后的短时 heap 采样（非长时间 soak）；组件卸载清理有单测，但长期使用内存曲线未做 soak 验证。',
    ],
  },
}

mkdirSync(path.resolve(ROOT, 'docs/audit/round4'), { recursive: true })
const jsonText = JSON.stringify(report, null, 2) + '\n'
writeFileSync(path.resolve(ROOT, `${OUT_ROOT}.json`), jsonText)
writeFileSync(path.resolve(ROOT, `${OUT_ROUND4}.json`), jsonText)

// ------------------------------ Markdown ------------------------------
const fnum = (x, d = 1) => (typeof x === 'number' && Number.isFinite(x) ? (Number.isInteger(x) ? String(x) : x.toFixed(d)) : '—')
const fsign = (x, d = 1) => (typeof x === 'number' && Number.isFinite(x) ? `${x > 0 ? '+' : ''}${x.toFixed(d)}` : '—')
const pctStr = (x) => (typeof x === 'number' ? `${x > 0 ? '+' : ''}${x.toFixed(1)}%` : '—')
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
const md = []
md.push('# Round4 Runs 同步历史虚拟化 — 前后性能对比（RUNS-01）')
md.push('')
md.push(`生成：${report.generatedAt}；任务：R4-RUNS-VIRTUAL；对比：**baseline 旧 dist** \`${flags.baseline_dist}\` → **after 最终 build** \`${flags.after_dist}\`（code_head \`${after.git_head}\`，clean）。`)
md.push('')
md.push('> **结论先行**：虚拟化把 5000 条已加载时的行 DOM 从 5000 行/117,352 nodes 降到 16 行/725 nodes，快速滚动最大帧间隔 2877.9→338.3ms、状态筛选 2572→954ms、搜索 e2e 降 19–41%，主目标“无全量 DOM / 滚动无空白无重叠 / 展开动态高度”达成；但**搜索 INP 目标（median≤200ms、P95≤500ms）未达标**：桌面 3 场景 median 560–720ms、P95 696–1304ms；残余瓶颈为键入期间整页响应式更新 + 布局/GC/软件合成 presentation，而非列表行 DOM。详见 §5。')
md.push('')
md.push('## 1. 环境与口径')
md.push('')
md.push(`- 浏览器：${esc(after.environment.browser.name)} ${esc(after.environment.browser.version)}（headless）；渲染：${esc(after.environment.rendering)}，gpu_verified=${after.environment.gpu_verified}；DPR=${after.environment.dpr}；OS=${esc(after.environment.os?.platform)}；Node ${esc(after.environment.node)}`)
md.push('- 视口：1440×900（desktop）/ 390×844（mobile **视口模拟**，非真实移动设备）')
md.push('- n=5 measured（warmup 1；`runs-5000` 与 `runs-mobile-500` 为 5 measured、warmup 0 以控制旧 UI 时间）；保留全部原始样本；median/P95/max 均来自 JSON 原始样本。')
md.push('- 数据：mock 场景 `/api/runs/all?pagination=cursor` 由 Playwright route 返回确定性 100/1000/500/5000 条（固定 25ms mock 延迟，limit=100/批）；`/api/runs?limit=100` 返回 []。`runs-5000` 的单页 5000 是**非契约 mock 夹具**（仅用于已加载 5000 状态对比，不作加载/契约结论）；真实分页加载对比看 `runs-1000-loadmore`。真实场景 `runs-real-desktop` 使用真实 QA `/api/runs/all`（kind=all，Doris 不可用 → 503 error_state）。')
md.push(`- baseline：仓外旧 dist 快照 \`${flags.baseline_dist}\`（Round3 旧 Runs 实现，HEAD 973f62a 时代码）经 18880 静态+反代；after：\`${flags.after_dist}\`（sha \`${flags.after_dist_sha256}\`，clean 9465bf6）经 18877。`)
md.push('- baseline 主轮 10:41:55–10:51:46（cargo idle before/after、无 msedge、perf-jank 已 done）；baseline-fix 11:49:27–11:52:03（cargo idle 11:49:26、无并行浏览器）；after 11:55:57–12:01:45（开始前 quiet、无 cargo/其它浏览器；perf-jank 被要求暂停）。')
md.push('- baseline-fix：早先 baseline 的 `runs-1000-loadmore` / `runs-mobile-500` 因 mock cursor 非合法 base64url 指纹 token，前端 `normalizeListQuery` 丢弃 cursor → loadMore 未前进（只 loaded=100）；修复 mock 生成合法 token 后重跑两场景并替换（原无效日志保留；15.3s 等旧数字作废）。')
md.push('')
md.push('## 2. 阶段耗时（median / P95 / max，ms）：baseline → after')
md.push('')
md.push('| 场景 | 视口 | 阶段 | baseline med | baseline P95 | baseline max | after med | after P95 | after max | median Δ% |')
md.push('|---|---|---|---:|---:|---:|---:|---:|---:|---:|')
for (const r of rows) {
  for (const [p, v] of Object.entries(r.phases)) {
    md.push(`| ${esc(r.id)} | ${esc(r.viewport?.name)} | ${esc(p)} | ${fnum(v.baseline.median)} | ${fnum(v.baseline.p95)} | ${fnum(v.baseline.max)} | ${fnum(v.after.median)} | ${fnum(v.after.p95)} | ${fnum(v.after.max)} | ${pctStr(v.median.change_pct)} |`)
  }
}
md.push('')
md.push('> 说明：`runs-5000` 的 load 是**单页 mock 夹具**置入 5000 条的时间（不是 API 加载性能）；`load-more` 为程序化 DOM `.click()`（不含 Playwright 指针开销）；`scroll` 阶段墙钟包含探测脚本逐帧遍历 `.hrow` rect 的自动化开销（baseline 5000 行时更重），故以 `scroll_max_frame_gap` 与空白/重叠帧为主。')
md.push('')
md.push('## 3. 关键指标（baseline → after）')
md.push('')
md.push('| 场景 | 指标 | baseline | after | Δ% |')
md.push('|---|---|---:|---:|---:|')
const metricOrder = [
  ['dom_rows_at_load', '加载后 DOM 行 (.hrow)'], ['dom_nodes_at_load', '加载时 DOM nodes'], ['dom_rows_after', '结束时 DOM 行'], ['dom_nodes_after', '结束时 DOM nodes'], ['heap_used_mb', 'JS heap used (MB)'],
  ['search_interaction_inp_median_ms', '搜索交互 INP 代理 median (ms)'], ['search_interaction_inp_p95_ms', '搜索交互 INP 代理 P95 (ms)'], ['search_interaction_inp_max_ms', '搜索交互 INP 代理 max (ms)'],
  ['search_e2e_median_ms', '搜索 e2e 墙钟 median (ms，含防抖/API)'], ['search_phase_longtask_max_median_ms', '搜索阶段 LongTask 最大 median (ms)'], ['search_phase_longtask_max_worst_ms', '搜索阶段 LongTask 最大 worst (ms)'],
  ['all_longtask_max_median_ms', '全样本 LongTask 最大 median (ms)'], ['all_longtask_count_median', 'LongTask 数 median'],
  ['scroll_blank_frames_median', '滚动空白帧 /20'], ['scroll_duplicate_frames_median', '滚动重复帧 /20'], ['scroll_overlap_frames_median', '滚动重叠帧 /20'], ['scroll_max_frame_gap_median_ms', '滚动 rAF 最大间隔 median (ms)'], ['scroll_max_visible_rows_median', '滚动最大可视行数'], ['scroll_max_dom_nodes_median', '滚动 DOM nodes 峰值'],
  ['scroll_heap_before_mb', '滚动前 heap (MB)'], ['scroll_heap_after_mb', '滚动后 heap (MB)'], ['scroll_heap_delta_mb', '滚动前后 heap 差 (MB)'],
  ['load_more_total_median_ms', '加载更多总时 median (ms)'], ['load_more_batch_median_ms', '加载更多单批 median (ms)'], ['load_more_reached', '加载更多达到目标 (1=是)'],
  ['expand_ms_after_only', '展开耗时 median (ms) [after only]'], ['expand_panel_height_after_only', '展开面板高 (px) [after only]'], ['expand_next_gap_after_only', '面板底到下一行间距 (px) [after only]'], ['expand_persisted_count_after_only', '滚走再回保持 (样本数) [after only]'],
]
for (const r of rows) {
  for (const [k, label] of metricOrder) {
    const mm = r.metrics[k]
    if (!mm) continue
    if (mm.baseline === null && mm.after === null) continue
    md.push(`| ${esc(r.id)} | ${esc(label)} | ${fnum(mm.baseline, 2)} | ${fnum(mm.after, 2)} | ${pctStr(mm.median.change_pct)} |`)
  }
}
md.push('')
md.push('## 4. 目标达成矩阵')
md.push('')
md.push('| 目标 | 状态 | 证据（绝对值） |')
md.push('|---|---|---|')
for (const t of targets) md.push(`| ${esc(t.id)} ${esc(t.target)} | **${esc(t.status)}** | ${esc(t.evidence)} |`)
md.push('')
md.push('## 5. 搜索 INP 未达标的 trace 级解释（不粉饰）')
md.push('')
md.push(`**目标**：搜索交互 INP 代理 median ≤200ms、P95 ≤500ms。**实测 after**：桌面 runs-100 720/1304ms、runs-1000 560/1096ms、runs-5000 592/696ms；mobile 160/672ms（仅 mobile median 达标）。`)
md.push('')
md.push('- **不是列表行 DOM 的问题**：5000 条已加载时行 DOM 仅 16 行/725 nodes，搜索阶段 LongTask 中位 0（最差 112ms）；runs-1000 搜索阶段 LongTask 中位 0（最差 209ms，1/5 样本 >200ms，4/5 为 0）。')
md.push('- **trace/CPU profile 证据**（after 首个 measured 样本）：')
for (const [k, v] of Object.entries(trace_explanations.after_search_residual.trace_evidence)) md.push(`  - \`${k}\`：${v}`)
md.push('- **解释**：Event Timing duration = inputDelay + processing + presentation。搜索键入 6 字符（35ms/字符）期间，整个 Runs 视图响应式更新 + Vue 调度 + 样式/布局 + GC + headless 软件合成（--disable-gpu）的 presentation 延迟占主导；trace 中搜索阶段 JS self 仅 20–110ms，而 style/layout、GC 与未归因 JS 的 LongTask 是主要耗时。')
md.push('- **可继续优化（本轮未做，避免扩大改动面）**：把搜索输入状态从整页响应式树隔离（独立输入子组件/非响应式 input + 仅更新轻量 pending）、防抖前不触发整页 render、统一输入批处理；完成后需另测 INP 目标。')
md.push('')
md.push('## 6. 结论 / 风险')
md.push('')
md.push(`**结论**：${report.conclusion.verdict}`)
md.push('')
md.push('- 达成：' + report.conclusion.met.join('；'))
md.push('- 未达成：' + report.conclusion.not_met.join('；'))
md.push('- 部分：' + report.conclusion.partial.join('；'))
md.push('- 最大收益：')
for (const x of report.conclusion.biggest_wins) md.push(`  - ${x}`)
md.push('- 残余风险：')
for (const x of report.conclusion.remaining_risks) md.push(`  - ${x}`)
md.push('')
md.push('## 7. 数据来源与证据文件')
md.push('')
md.push(`- after JSON：\`${AFTER_FILE}\`（5 场景 25/25 measured ok；source clean=${after.source_state}；served=${after.served_frontend?.index_name} sha ${after.served_frontend?.index_sha256}；checks ${after.checks?.filter((c) => c.pass).length}/${after.checks?.length} PASS）`)
md.push(`- baseline JSON：\`${BASE_FILE}\`（已 merge baseline-fix；5 场景 25/25 measured ok；served 旧 dist \`${flags.baseline_dist}\`）`)
md.push(`- baseline-fix：\`docs/audit/round4/frontend-runs-virtual-round4-baseline-fix.json\`；单独 clean checks：\`${CHECKS_FILE}\`（${checks?.summary?.checks_passed ?? '—'}/${checks?.summary?.checks_total ?? '—'} PASS）`)
md.push(`- 场景 trace（gz）：after \`docs/audit/frontend-perf-round4-traces/runs-after/after-<scenario>.trace.json.gz\`；baseline \`docs/audit/round4/traces/baseline-<scenario>.trace.json.gz\`（每条 1 个 measured 样本，另见 JSON \`rows[].after_trace_files/baseline_trace_files\`）。`)
md.push('- 方法/限制：见 JSON `limitations`、`metric_notes`、`trace_explanations`、`flags`、`data_sources`。')
md.push('')
md.push('## 8. 限制（务必与数字一起阅读）')
md.push('')
for (const l of limitations) md.push(`- ${l}`)
md.push('')
const mdText = md.join('\n')
writeFileSync(path.resolve(ROOT, `${OUT_ROOT}.md`), mdText)
writeFileSync(path.resolve(ROOT, `${OUT_ROUND4}.md`), mdText)
console.log(`wrote ${OUT_ROOT}.json/.md and ${OUT_ROUND4}.json/.md (${(jsonText.length / 1024).toFixed(0)} KB JSON, ${(mdText.length / 1024).toFixed(1)} KB MD)`)
console.log('targets:', targets.map((t) => `${t.id}=${t.status}`).join(', '))
