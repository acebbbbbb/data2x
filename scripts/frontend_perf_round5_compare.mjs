#!/usr/bin/env node
/**
 * Round5 PERF-FAIR-01 — independent before/after comparison generator.
 * Reads the Round5 baseline/after Jobs & Runs JSONs (plus perf-trace's dedicated Runs INP n=20 JSONs when present)
 * and writes docs/audit/frontend-perf-round5-compare.{json,md}. Does NOT modify evidence JSONs or product code.
 *
 * Usage: node scripts/frontend_perf_round5_compare.mjs
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const rd = (p) => JSON.parse(readFileSync(p, 'utf8'))
const files = {
  jobsBase: 'docs/audit/frontend-perf-round5-jobs-baseline.json',
  jobsAfter: 'docs/audit/frontend-perf-round5-jobs-after.json',
  runsBase: 'docs/audit/frontend-perf-round5-runs-baseline.json',
  runsAfter: 'docs/audit/frontend-perf-round5-runs-after.json',
}
for (const [k, f] of Object.entries(files)) if (!existsSync(f)) { console.error(`missing ${k}: ${f}`); process.exit(2) }
const JB = rd(files.jobsBase); const JA = rd(files.jobsAfter); const RB = rd(files.runsBase); const RA = rd(files.runsAfter)
const inpPathB = 'docs/audit/frontend-runs-inp-round5-baseline.json'
const inpPathA = 'docs/audit/frontend-runs-inp-round5-after.json'
const INP_B = existsSync(inpPathB) ? rd(inpPathB) : null
const INP_A = existsSync(inpPathA) ? rd(inpPathA) : null

const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
const fmt = (v, d = 1) => (v == null ? 'n/a' : typeof v === 'number' ? String(round(v, d)) : String(v))
const esc = (s) => String(s).replace(/\|/g, '/').replace(/\n/g, ' ')

function metric(r, scenarioId, key) { return r.scenarios.find((s) => s.id === scenarioId)?.metrics?.[key] || null }
function scenario(r, scenarioId) { return r.scenarios.find((s) => s.id === scenarioId) || null }
function cmpObj(b, a, lowerIsBetter = true) {
  const bm = b?.median ?? null; const am = a?.median ?? null
  const da = bm != null && am != null ? round(am - bm) : null
  const dp = bm != null && am != null && bm !== 0 ? round(((am - bm) / bm) * 100, 1) : null
  let dir = null
  if (da != null) dir = da === 0 ? 'same' : da < 0 ? 'lower' : 'higher'
  return { before: b ? { n: b.n, median: b.median, p75: b.p75, p95: b.p95, max: b.max } : null, after: a ? { n: a.n, median: a.median, p75: a.p75, p95: a.p95, max: a.max } : null, delta_median_abs: da, delta_median_pct: dp, direction: dir, lower_is_better: lowerIsBetter }
}
const METRIC_LABELS = {
  load_ms: '加载完成墙钟 (ms)', load_more_ms: '加载更多墙钟 (ms)', search_ms: '搜索墙钟 (ms)', status_filter_ms: '状态筛选墙钟 (ms)', reset_ms: '重置筛选墙钟 (ms)',
  rapid_scroll_ms: '快速滚动探测墙钟 (ms)', kind_filter_ms: '类型筛选墙钟 (ms)', date_filter_ms: '日期筛选墙钟 (ms)', append_total_ms: '9 次 append 总墙钟 (ms)', append_max_ms: '单次 append 最大墙钟 (ms)', append_median_ms: '单次 append median (ms)',
  dom_nodes: 'DOM 节点数', dom_nodes_after_scroll: '滚动探测后 DOM 节点数', dom_nodes_after_flow: '流程结束 DOM 节点数', rendered_rows_dom: 'DOM 中 Jobs 行 .jr 数', rendered_entries_dom: 'DOM 中 entry 包装数', renderedRows: '诊断 renderedRows（after diag；baseline n/a）', renderedEntries: '诊断 renderedEntries', loadedEntries: '已加载 entries', loadedCount: '已加载 Runs 条数', rowKeys_len: 'rowKeys 长度', groupEntryIndicesLength: 'groupEntryIndices 长度',
  heap_mb: 'JS Heap used (MB, performance.memory 非标准)', long_task_count: 'LongTask count (>=50ms)', long_task_max_ms: 'LongTask max (ms)', long_task_total_ms: 'LongTask total (ms)', loaf_count: 'LoAF count', loaf_max_ms: 'LoAF max (ms)', loaf_blocking_max_ms: 'LoAF blocking max (ms)',
  event_timing_count: 'EventTiming 交互数', event_timing_max_ms: 'EventTiming 最大 duration (ms)', inp_ms: 'INP (ms)（web-vitals onINP 或 EventTiming fallback）',
  scroll_frame_gap_max_ms: '滚动最大 frame gap (ms)', scroll_blank_frames: '滚动空白帧数', scroll_duplicate_frames: '滚动重复帧数', scroll_overlap_frames: '滚动重叠帧数', scroll_frames: '滚动采样帧数', scroll_max_rows_in_dom: '滚动期间 DOM 行数峰值', scroll_max_visible_rows: '滚动期间可见行峰值', scroll_duration_ms: '滚动探针时长 (ms)',
  api_count_total: '页面 /api 资源数', api_jobs_groups_count: 'api/jobs/groups 请求数', api_jobs_groups_duration_ms: 'api/jobs/groups 最近耗时 (ms)',
  trace_script_self_ms: 'trace script self (ms)', trace_style_layout_self_ms: 'trace style/layout self (ms)', trace_long_task_max_ms: 'trace LongTask max (ms)',
  sticky_lastComparisons: 'sticky lastComparisons（after 诊断）', sticky_lastVisitedGroups: 'sticky lastVisitedGroups', sticky_groupCount: 'sticky groupCount', sticky_lookupCount: 'sticky lookupCount', sticky_maxComparisons: 'sticky maxComparisons', sticky_totalComparisons: 'sticky totalComparisons', sticky_entriesScanned: 'sticky entriesScanned', measuredKeyCount: 'measuredKeyCount（当前）', cache_initial_measuredKeyCount: 'cache 初始 measuredKeyCount', cache_final_measuredKeyCount: 'cache 最终 measuredKeyCount', cache_max_measuredKeyCount: 'cache 最大 measuredKeyCount',
}
function rowsFor(scenarioIds, keys, B, A, lowerBetterMap = {}) {
  const out = []
  for (const id of scenarioIds) {
    for (const key of keys) {
      const b = metric(B, id, key); const a = metric(A, id, key)
      if (!b && !a) continue
      const lower = lowerBetterMap[key] !== undefined ? lowerBetterMap[key] : !/measuredKeyCount|loadedEntries|loadedCount|rowKeys_len|groupEntryIndicesLength|sticky|api_|event_timing_count|long_task_count|loaf_count/.test(key)
      out.push({ scenario: id, metric: key, label: METRIC_LABELS[key] || key, ...cmpObj(b, a, lower) })
    }
  }
  return out
}

// ------------------------------- A / B comparisons -------------------------------
const A_JOBS_IDS = ['jobs-a-loose-50', 'jobs-a-loose-100', 'jobs-a-loose-500', 'jobs-a-loose-1000', 'jobs-a-loose-2500', 'jobs-a-group500']
const A_RUNS_IDS = ['runs-a-loaded-1000', 'runs-a-loaded-5000', 'runs-a-loaded-10000']
const B_JOBS_IDS = ['jobs-b-real-flow', 'jobs-b-mock-flow-2000']
const B_RUNS_IDS = ['runs-b-100-flow', 'runs-b-1000-multibatch', 'runs-b-real']

const A_JOBS_KEYS = ['load_ms', 'dom_nodes', 'dom_nodes_after_scroll', 'rendered_rows_dom', 'rendered_entries_dom', 'renderedRows', 'renderedEntries', 'loadedEntries', 'heap_mb', 'long_task_count', 'long_task_max_ms', 'long_task_total_ms', 'loaf_max_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_max_rows_in_dom', 'scroll_max_visible_rows', 'trace_script_self_ms', 'trace_style_layout_self_ms', 'trace_long_task_max_ms']
const A_RUNS_KEYS = ['load_ms', 'dom_nodes', 'dom_nodes_after_scroll', 'rendered_rows_dom', 'renderedRows', 'loadedCount', 'rowKeys_len', 'groupEntryIndicesLength', 'heap_mb', 'long_task_count', 'long_task_max_ms', 'long_task_total_ms', 'loaf_max_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_max_rows_in_dom', 'sticky_lastComparisons', 'sticky_lastVisitedGroups', 'sticky_groupCount', 'sticky_lookupCount', 'sticky_maxComparisons', 'sticky_totalComparisons', 'sticky_entriesScanned', 'measuredKeyCount', 'trace_script_self_ms', 'trace_style_layout_self_ms']
const B_JOBS_KEYS = ['load_ms', 'load_more_ms', 'search_ms', 'status_filter_ms', 'reset_ms', 'rapid_scroll_ms', 'dom_nodes_after_flow', 'heap_mb', 'event_timing_count', 'event_timing_max_ms', 'inp_ms', 'long_task_count', 'long_task_max_ms', 'long_task_total_ms', 'loaf_max_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_max_rows_in_dom', 'rendered_rows_dom', 'loadedEntries', 'api_count_total', 'trace_script_self_ms', 'trace_style_layout_self_ms']
const B_RUNS_KEYS = ['load_ms', 'search_ms', 'status_filter_ms', 'kind_filter_ms', 'date_filter_ms', 'rapid_scroll_ms', 'append_total_ms', 'append_max_ms', 'append_median_ms', 'dom_nodes', 'dom_nodes_after_flow', 'rendered_rows_dom', 'renderedRows', 'loadedCount', 'measuredKeyCount', 'heap_mb', 'event_timing_count', 'event_timing_max_ms', 'inp_ms', 'long_task_count', 'long_task_max_ms', 'long_task_total_ms', 'loaf_max_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'sticky_lastComparisons', 'sticky_maxComparisons', 'sticky_entriesScanned', 'trace_script_self_ms', 'trace_style_layout_self_ms']

const aJobs = rowsFor(A_JOBS_IDS, A_JOBS_KEYS, JB, JA)
const aRuns = rowsFor(A_RUNS_IDS, A_RUNS_KEYS, RB, RA)
const bJobs = rowsFor(B_JOBS_IDS, B_JOBS_KEYS, JB, JA)
const bRuns = rowsFor(B_RUNS_IDS, B_RUNS_KEYS, RB, RA)

// C segments: per scenario + phase (B flows + cache multiquery)
function segRows(B, A, ids) {
  const out = []
  for (const id of ids) {
    const bs = scenario(B, id); const as = scenario(A, id)
    if (!bs || !as) continue
    const phases = new Set([...Object.keys(bs.phase_segments || {}), ...Object.keys(as.phase_segments || {})])
    for (const ph of phases) {
      const bp = bs.phase_segments?.[ph]; const ap = as.phase_segments?.[ph]
      if (!bp && !ap) continue
      const mk = (p, k) => (p && p[k] ? p[k].median : null)
      const row = { scenario: id, phase: ph, n: ap?.n ?? bp?.n ?? null }
      for (const k of ['node_wall_ms', 'phase_page_ms', 'typing_and_overhead_before_debounce_ms', 'input_to_debounce_ms', 'debounce_to_api_start_ms', 'api_headers_ms', 'body_read_ms', 'json_parse_ms', 'post_parse_to_first_mutation_ms', 'mutation_window_ms', 'last_mutation_to_phase_end_ms', 'api_count_in_phase']) {
        row[k] = { before: mk(bp, k), after: mk(ap, k) }
      }
      out.push(row)
    }
  }
  return out
}
const cSegJobs = segRows(JB, JA, ['jobs-b-real-flow', 'jobs-b-mock-flow-2000'])
const cSegRuns = segRows(RB, RA, ['runs-b-100-flow', 'runs-a-cache-multiquery'])

// Jobs first-screen per-endpoint APIs (baseline vs after)
function firstScreenApiRows(B, A, id) {
  const bs = scenario(B, id); const as = scenario(A, id)
  if (!bs || !as) return []
  const paths = new Set([...Object.keys(bs.first_screen_api_each || {}), ...Object.keys(as.first_screen_api_each || {})])
  return [...paths].map((p) => ({
    scenario: id, path: p,
    before: bs.first_screen_api_each?.[p] ? { headers_ms: bs.first_screen_api_each[p].headers_ms, body_read_ms: bs.first_screen_api_each[p].body_read_ms, bytes: bs.first_screen_api_each[p].bytes, count: bs.first_screen_api_each[p].count } : null,
    after: as.first_screen_api_each?.[p] ? { headers_ms: as.first_screen_api_each[p].headers_ms, body_read_ms: as.first_screen_api_each[p].body_read_ms, bytes: as.first_screen_api_each[p].bytes, count: as.first_screen_api_each[p].count } : null,
  }))
}
const cFirstScreenApi = [...firstScreenApiRows(JB, JA, 'jobs-b-real-flow'), ...firstScreenApiRows(JB, JA, 'jobs-b-mock-flow-2000')]

// Cache steps comparison (runs-a-cache-multiquery)
function cacheComparison(B, A) {
  const bs = scenario(B, 'runs-a-cache-multiquery'); const as = scenario(A, 'runs-a-cache-multiquery')
  const bSteps = bs?.cache_steps || []; const aSteps = as?.cache_steps || []
  const n = Math.max(bSteps.length, aSteps.length)
  const rows = []
  for (let i = 0; i < n; i++) {
    const b = bSteps[i]; const a = aSteps[i]
    rows.push({ step: (a || b)?.step || `step-${i}`, before: b ? { measuredKeyCount: b.measuredKeyCount, loaded: b.loaded, renderedRows: b.renderedRows, dom_nodes: b.dom_nodes } : null, after: a ? { measuredKeyCount: a.measuredKeyCount, loaded: a.loaded, renderedRows: a.renderedRows, dom_nodes: a.dom_nodes } : null })
  }
  return rows
}
const cacheSteps = cacheComparison(RB, RA)

// Append phases (runs-b-1000-multibatch)
function appendComparison(B, A) {
  const bs = scenario(B, 'runs-b-1000-multibatch'); const as = scenario(A, 'runs-b-1000-multibatch')
  const bm = bs?.append_phases || {}; const am = as?.append_phases || {}
  const keys = [...new Set([...Object.keys(bm), ...Object.keys(am)])].sort((x, y) => Number(x.split('-')[1]) - Number(y.split('-')[1]))
  return keys.map((k) => ({ append: k, before: bm[k] ? { ms: bm[k].ms, loaded: bm[k].loaded, renderedRows: bm[k].renderedRows, measuredKeyCount: bm[k].measuredKeyCount } : null, after: am[k] ? { ms: am[k].ms, loaded: am[k].loaded, renderedRows: am[k].renderedRows, measuredKeyCount: am[k].measuredKeyCount, updateModes: am[k].updateModes, updateStatsSample: am[k].updateStatsSample } : null }))
}
const appendPhases = appendComparison(RB, RA)

// ------------------------------- Targets / verdicts -------------------------------
function afterVal(r, id, k) { return metric(r, id, k)?.median ?? null }
function beforeVal(r, id, k) { return metric(r, id, k)?.median ?? null }
function findM(r, id, k) { return r.scenarios.find((s) => s.id === id)?.metrics?.[k] || null }
function pctDiff(a, b) { return a != null && b != null && b !== 0 ? round(((a - b) / b) * 100, 1) : null }

const targets = []
{
  const dom100 = afterVal(JA, 'jobs-a-loose-100', 'dom_nodes'); const dom2500 = afterVal(JA, 'jobs-a-loose-2500', 'dom_nodes')
  const bdom100 = beforeVal(JB, 'jobs-a-loose-100', 'dom_nodes'); const bdom2500 = beforeVal(JB, 'jobs-a-loose-2500', 'dom_nodes')
  targets.push({ id: 'JOBS-A-DOM-CONST', title: 'Jobs 100 vs 2500 已加载同类型行：DOM nodes 差异目标 ≤15%（after）', status: dom100 && dom2500 && Math.abs(dom2500 - dom100) / dom100 <= 0.15 ? 'PASS' : 'FAIL', evidence: `after DOM 100=${fmt(dom100)} / 2500=${fmt(dom2500)}（差异 ${pctDiff(dom2500, dom100)}%）；baseline 100=${fmt(bdom100)} / 2500=${fmt(bdom2500)}（差异 ${pctDiff(bdom2500, bdom100)}%）。after renderedRows 100=${fmt(afterVal(JA, 'jobs-a-loose-100', 'renderedRows'))} / 2500=${fmt(afterVal(JA, 'jobs-a-loose-2500', 'renderedRows'))}；baseline DOM 行 100=${fmt(beforeVal(JB, 'jobs-a-loose-100', 'rendered_rows_dom'))} / 2500=${fmt(beforeVal(JB, 'jobs-a-loose-2500', 'rendered_rows_dom'))}。` })
  const gRows = afterVal(JA, 'jobs-a-group500', 'renderedRows'); const gDom = afterVal(JA, 'jobs-a-group500', 'dom_nodes'); const bgRows = beforeVal(JB, 'jobs-a-group500', 'rendered_rows_dom'); const bgDom = beforeVal(JB, 'jobs-a-group500', 'dom_nodes')
  targets.push({ id: 'JOBS-A-GROUP500', title: 'Jobs 500-child 大组：after 只渲染可视范围子任务行（非 500 全量）', status: gRows != null && gRows < 100 && gDom != null && gDom < (bgDom || 1) * 0.5 ? 'PASS' : (gRows == null ? 'UNKNOWN' : 'FAIL'), evidence: `after renderedRows=${fmt(gRows)}（diag）、DOM=${fmt(gDom)}；baseline 渲染 500 行（DOM 行=${fmt(bgRows)}、DOM=${fmt(bgDom)}）。500 子任务全量在 baseline DOM 中；after 虚拟窗口只渲染可视+overscan。` })
  const a50 = afterVal(JA, 'jobs-a-loose-50', 'renderedRows'); const a2500 = afterVal(JA, 'jobs-a-loose-2500', 'renderedRows')
  targets.push({ id: 'JOBS-A-RENDERED-WINDOW', title: 'Jobs 50…2500 已加载行：after renderedRows 由视口决定（近似恒定）', status: a50 != null && a2500 != null && Math.abs(a2500 - a50) <= Math.max(8, a50 * 0.3) ? 'PASS' : (a50 == null ? 'UNKNOWN' : 'FAIL'), evidence: `after renderedRows: 50=${fmt(a50)}, 100=${fmt(afterVal(JA, 'jobs-a-loose-100', 'renderedRows'))}, 500=${fmt(afterVal(JA, 'jobs-a-loose-500', 'renderedRows'))}, 1000=${fmt(afterVal(JA, 'jobs-a-loose-1000', 'renderedRows'))}, 2500=${fmt(a2500)}；baseline 行数随加载线性（50→2500 = 50→2500 DOM 行）。` })
  targets.push({ id: 'JOBS-A-C-RENDER-WINDOW', title: 'Jobs 同工作量 UI：C 分段 mutation window（post-parse→DOM mutation 窗口，含 normalize/index+Vue render）随已加载行数 vs 恒定', status: 'INFO', evidence: `load mutation_window_ms median：baseline 50=${fmt(JB.scenarios.find(s => s.id === 'jobs-a-loose-50')?.phase_segments?.load?.mutation_window_ms?.median)} / 2500=${fmt(JB.scenarios.find(s => s.id === 'jobs-a-loose-2500')?.phase_segments?.load?.mutation_window_ms?.median)}；after 50=${fmt(JA.scenarios.find(s => s.id === 'jobs-a-loose-50')?.phase_segments?.load?.mutation_window_ms?.median)} / 2500=${fmt(JA.scenarios.find(s => s.id === 'jobs-a-loose-2500')?.phase_segments?.load?.mutation_window_ms?.median)}（ms）。` })
}

// Runs sticky / cache / append
{
  const rows = A_RUNS_IDS.map((id) => {
    const a = scenario(RA, id); const b = scenario(RB, id)
    return { id, baseline_loaded: afterVal(RB, id, 'loadedCount'), after_loaded: afterVal(RA, id, 'loadedCount'), base_renderedRows: beforeVal(RB, id, 'renderedRows'), after_renderedRows: afterVal(RA, id, 'renderedRows'), after_sticky: { groupCount: afterVal(RA, id, 'sticky_groupCount'), lastComparisons: afterVal(RA, id, 'sticky_lastComparisons'), lastVisitedGroups: afterVal(RA, id, 'sticky_lastVisitedGroups'), maxComparisons: afterVal(RA, id, 'sticky_maxComparisons'), lookupCount: afterVal(RA, id, 'sticky_lookupCount'), entriesScanned: afterVal(RA, id, 'sticky_entriesScanned') }, base_sticky: { groupCount: beforeVal(RB, id, 'sticky_groupCount'), lastComparisons: beforeVal(RB, id, 'sticky_lastComparisons'), maxComparisons: beforeVal(RB, id, 'sticky_maxComparisons') }, base_dom: beforeVal(RB, id, 'dom_nodes'), after_dom: afterVal(RA, id, 'dom_nodes'), base_gap: beforeVal(RB, id, 'scroll_frame_gap_max_ms'), after_gap: afterVal(RA, id, 'scroll_frame_gap_max_ms'), base_blank: beforeVal(RB, id, 'scroll_blank_frames'), after_blank: afterVal(RA, id, 'scroll_blank_frames') }
  })
  const ok = rows.every((x) => x.after_sticky.maxComparisons != null && x.after_sticky.groupCount != null && x.after_sticky.maxComparisons <= Math.max(24, 4 * Math.ceil(Math.log2(Math.max(2, x.after_sticky.groupCount || 2)))))
  targets.push({ id: 'RUNS-A-STICKY', title: 'Runs 1000/5000/10000：sticky lookup 诊断次数为 O(log G)（after；baseline Round4 无计数，如实 N/A）', status: ok ? 'PASS' : 'UNKNOWN/FAIL', evidence: JSON.stringify(rows.map((x) => ({ loaded: x.after_loaded, groupCount: x.after_sticky.groupCount, lastComparisons: x.after_sticky.lastComparisons, maxComparisons: x.after_sticky.maxComparisons, lastVisitedGroups: x.after_sticky.lastVisitedGroups, entriesScanned: x.after_sticky.entriesScanned, baseline_sticky: x.base_sticky.maxComparisons }))) })
  targets.push({ id: 'RUNS-A-RENDER', title: 'Runs 1000/5000/10000 已加载：baseline/after 都只渲染窗口（Round4 baseline 已虚拟化）', status: 'INFO', evidence: rows.map((x) => `${x.id}: DOM rows baseline ${fmt(x.base_renderedRows)} → after ${fmt(x.after_renderedRows)}; DOM nodes ${fmt(x.base_dom)}→${fmt(x.after_dom)}; scroll gap ${fmt(x.base_gap)}→${fmt(x.after_gap)}ms; blank ${fmt(x.base_blank)}→${fmt(x.after_blank)}`).join('；') })
}
{
  const bSteps = scenario(RB, 'runs-a-cache-multiquery')?.cache_steps || []
  const aSteps = scenario(RA, 'runs-a-cache-multiquery')?.cache_steps || []
  const bmax = bSteps.length ? Math.max(...bSteps.map((x) => x.measuredKeyCount ?? 0)) : null
  const amax = aSteps.length ? Math.max(...aSteps.map((x) => x.measuredKeyCount ?? 0)) : null
  const afinal = aSteps.length ? aSteps[aSteps.length - 1].measuredKeyCount : null
  const bfinal = bSteps.length ? bSteps[bSteps.length - 1].measuredKeyCount : null
  targets.push({ id: 'RUNS-A-CACHE', title: 'Runs measured cache 跨多查询（search→status→kind→date resets）measuredKeyCount 有界，不随查询次数无限增长', status: amax != null ? (amax <= 200 ? 'PASS' : 'FAIL') : 'UNKNOWN', evidence: `cache steps=${aSteps.length}；baseline initial=${fmt(bSteps[0]?.measuredKeyCount)} final=${fmt(bfinal)} max=${fmt(bmax)}；after initial=${fmt(aSteps[0]?.measuredKeyCount)} final=${fmt(afinal)} max=${fmt(amax)}（当前查询 loaded≈100；after 最大不超过 2×当前页/loaded 量级→有界；baseline 实测也记录实际曲线）。` })
  const ap = Object.values(scenario(RA, 'runs-b-1000-multibatch')?.append_phases || {})
  const modes = [...new Set(ap.flatMap((x) => x.updateModes || []))]
  targets.push({ id: 'RUNS-A-APPEND', title: 'Runs append-only：1000 条 10×100 多批 append 诊断（after updateStats/updateModes；baseline 无诊断 N/A）', status: modes.length ? (modes.includes('full') ? 'FAIL/INFO' : 'PASS') : 'UNKNOWN', evidence: `after updateModes=${JSON.stringify(modes)}；append ms median=${fmt(scenario(RA, 'runs-b-1000-multibatch')?.metrics?.append_median_ms?.median)} total=${fmt(scenario(RA, 'runs-b-1000-multibatch')?.metrics?.append_total_ms?.median)}（baseline total=${fmt(scenario(RB, 'runs-b-1000-multibatch')?.metrics?.append_total_ms?.median)}）；updateStats 样例=${JSON.stringify(ap[0]?.updateStatsSample)}；完整 per-append 见 appendPhases。` })
}

// Jobs B INP (n=5 lab; phase-scoped Event Timing durations)
function phaseEventDurations(r, ids, phases) {
  const vals = []
  for (const id of ids) {
    const s = scenario(r, id); if (!s) continue
    for (const ph of phases) {
      for (const seg of s.phase_segments?.[ph]?.segments || []) {
        for (const e of seg.event_timing_entries || []) if (e.duration != null) vals.push(e.duration)
      }
    }
  }
  return vals
}
function statsArr(v) {
  const a = v.filter((x) => typeof x === 'number').sort((x, y) => x - y)
  if (!a.length) return { n: 0, median: null, p95: null, max: null }
  const nr = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1))]
  return { n: a.length, median: round(a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2), p75: round(nr(0.75)), p95: round(nr(0.95)), max: round(a[a.length - 1]), samples: a.map(round) }
}
{
  const phases = ['search', 'status-filter', 'load-more', 'reset']
  const b = statsArr(phaseEventDurations(JB, ['jobs-b-real-flow', 'jobs-b-mock-flow-2000'], phases)); const a = statsArr(phaseEventDurations(JA, ['jobs-b-real-flow', 'jobs-b-mock-flow-2000'], phases))
  targets.push({ id: 'JOBS-B-INP', title: 'Jobs 交互 INP/EventTiming（B 流程 n=5，phase-scoped Event Timing；目标 median≤200ms、P95≤500ms 实验室）', status: a.n ? (a.median <= 200 && a.p95 <= 500 ? 'PASS' : 'NOT_MET') : 'UNKNOWN', evidence: `before n=${b.n} median=${fmt(b.median)} P95=${fmt(b.p95)} max=${fmt(b.max)}；after n=${a.n} median=${fmt(a.median)} P95=${fmt(a.p95)} max=${fmt(a.max)}。n=5 的 P95≈max 仅实验室参考；INP 是交互 Event Timing duration（含呈现），与 wall-clock 分开报告；durations=${JSON.stringify(a.samples || [])}。` })
  targets.push({ id: 'JOBS-B-INP-NOTE', title: 'Jobs flow 的 web-vitals onINP 页面生命周期值（n=5）', status: 'INFO', evidence: `before median=${fmt(beforeVal(JB, 'jobs-b-real-flow', 'inp_ms'))}/${fmt(beforeVal(JB, 'jobs-b-mock-flow-2000', 'inp_ms'))}；after median=${fmt(afterVal(JA, 'jobs-b-real-flow', 'inp_ms'))}/${fmt(afterVal(JA, 'jobs-b-mock-flow-2000', 'inp_ms'))}（ms；页面生命周期最差值，包含该样本所有交互）。` })
}

// Runs INP n=20 (from perf-trace artifacts if present)
function findInpSummary(x) {
  if (!x) return null
  // prefer explicit summary fields if the producer provides them; otherwise search common shapes.
  const cand = []
  const walk = (o, path, depth) => {
    if (!o || depth > 4) return
    if (typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (/inp/i.test(k) && v && typeof v === 'object' && (typeof v.median === 'number' || typeof v.p95 === 'number')) cand.push({ path: `${path}.${k}`, v })
        if (/inp/i.test(k) && typeof v === 'number' && /median|p95|p75|max/i.test(k)) cand.push({ path: `${path}.${k}`, v })
        walk(v, `${path}.${k}`, depth + 1)
      }
    }
  }
  walk(x, '', 0)
  return cand
}
let runsInp = { available: false }
if (INP_A || INP_B) {
  const aCand = findInpSummary(INP_A); const bCand = findInpSummary(INP_B)
  runsInp = { available: true, producer: 'perf-trace', baseline_file: inpPathB, after_file: inpPathA, baseline_keys: Object.keys(INP_B || {}).slice(0, 20), after_keys: Object.keys(INP_A || {}).slice(0, 20), baseline_candidates: (bCand || []).slice(0, 12), after_candidates: (aCand || []).slice(0, 12), raw_after_summary: INP_A?.summary ?? INP_A?.inp_summary ?? null }
} else {
  runsInp = { available: false, note: 'perf-trace 的 Runs INP n=20 产物尚未就绪（docs/audit/frontend-runs-inp-round5-{baseline,after}.json）；本 compare 未伪造；待其生成后重跑 compare 引用。' }
}
if (INP_A && INP_A.summary && INP_A.summary.search_inp_ms) {
  const a = INP_A.summary; const b = INP_B?.summary || null
  const ai = a.search_inp_ms; const bi = b?.search_inp_ms || null
  runsInp.parsed = {
    producer: 'perf-trace',
    scenario: INP_A.scenario, method_settle: INP_A.method?.settle || null, method_interaction: INP_A.method?.interaction || null,
    baseline: bi ? { n: bi.n, median: bi.median, p75: bi.p75, p95: bi.p95, max: bi.max } : null,
    after: { n: ai.n, median: ai.median, p75: ai.p75, p95: ai.p95, max: ai.max },
    baseline_web_vitals_oninp: b?.web_vitals_oninp_ms || null, after_web_vitals_oninp: a.web_vitals_oninp_ms || null,
    baseline_longtask_max: b?.longtask_max_ms ?? null, after_longtask_max: a.longtask_max_ms ?? null,
    after_targets: INP_A.targets || null, after_checks: INP_A.checks || null, baseline_checks: INP_B?.checks || null,
    after_served_frontend: INP_A.served_frontend || null, after_git_head: INP_A.git_head || null, after_source_stable: INP_A.source_stable ?? null,
    baseline_git_head: INP_B?.git_head || null, baseline_source_stable: INP_B?.source_stable ?? null,
  }
  const pass = ai.median <= 200 && ai.p95 <= 500
  targets.push({ id: 'RUNS-INP', title: 'Runs 搜索交互 INP（n=20 独立 context，真实键盘输入；producer=perf-trace，目标 median≤200ms、P95≤500ms、单次搜索 LongTask ≤200ms）', status: pass ? 'PASS' : 'NOT_MET', evidence: `baseline: n=${bi?.n} median=${bi?.median} P75=${bi?.p75} P95=${bi?.p95} max=${bi?.max} ms；after: n=${ai.n} median=${ai.median} P75=${ai.p75} P95=${ai.p95} max=${ai.max} ms（search_inp，n=20）；after web-vitals onINP median=${a.web_vitals_oninp_ms?.median} P95=${a.web_vitals_oninp_ms?.p95} max=${a.web_vitals_oninp_ms?.max}；after LongTask max=${a.longtask_max_ms} ms；after targets.verdict=${INP_A.targets?.verdict ?? 'n/a'}；checks(stale/old-mislabel)=${JSON.stringify(INP_A.checks || null)}。来源：${inpPathA}（producer=perf-trace；本次未重复采样）。` })
}

// Regressions: automatic list of comparable latency/DOM/heap metrics where after is >10% higher (excluding diagnostic/count/known-non-comparable)
const REGRESSION_KEYS = new Set(['load_ms', 'load_more_ms', 'search_ms', 'status_filter_ms', 'reset_ms', 'rapid_scroll_ms', 'kind_filter_ms', 'date_filter_ms', 'append_total_ms', 'append_max_ms', 'append_median_ms', 'dom_nodes', 'dom_nodes_after_scroll', 'dom_nodes_after_flow', 'heap_mb', 'long_task_max_ms', 'long_task_total_ms', 'loaf_max_ms', 'event_timing_max_ms', 'inp_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'trace_script_self_ms', 'trace_style_layout_self_ms'])
const allRows = [...aJobs, ...aRuns, ...bJobs, ...bRuns]
const regressions = allRows.filter((r) => REGRESSION_KEYS.has(r.metric) && r.delta_median_pct != null && r.delta_median_pct >= 10 && r.before?.median != null && r.after?.median != null)
const improvements = allRows.filter((r) => REGRESSION_KEYS.has(r.metric) && r.delta_median_pct != null && r.delta_median_pct <= -10 && r.before?.median != null && r.after?.median != null)

// Build summary rows for quick tables
function keySummary(B, A, ids, keys) {
  return ids.map((id) => {
    const o = { id }
    for (const k of keys) { const b = metric(B, id, k); const a = metric(A, id, k); o[k] = { before: b ? { median: b.median, p95: b.p95, max: b.max, n: b.n } : null, after: a ? { median: a.median, p95: a.p95, max: a.max, n: a.n } : null, delta_median_pct: b && a && b.median != null && a.median != null && b.median !== 0 ? round(((a.median - b.median) / b.median) * 100, 1) : null } }
    return o
  })
}

const build = {
  baseline: { jobs: JB.build, runs: RB.build, source_state: JB.source_state, source_stable: JB.source_stable, git_head: JB.git_head },
  after: { jobs: JA.build, runs: RA.build, source_state: JA.source_state, source_stable: JA.source_stable, git_head: JA.git_head },
  after_source_note: 'after baseline/after 的 source_state/source_stable 见 JSON；若采样期间有其它 agent 编辑/未提交改动，source_stable 可能为 false，以实际字段为准；产品代码由 lead 统一 build/QA。baseline 的 authoritative 身份是 r5-baseline-dist 快照 hash（index-CL5yjbTK.js 133c117d…）。',
}
const env = { jobs_after: JA.environment, runs_after: RA.environment, note: '两个 phase 环境应一致；baseline/after 同视口/DPR/浏览器/--disable-gpu；真实 GPU=false（SwiftShader 软件渲染）；实验室数据非真实用户 RUM。' }

const out = {
  schema: 'data2x.frontend-perf-round5-compare/v1',
  generated_at: new Date().toISOString(),
  suite: 'jobs+runs',
  code_head: JA.git_head,
  files: { ...files, inp_baseline: existsSync(inpPathB) ? inpPathB : null, inp_after: existsSync(inpPathA) ? inpPathA : null },
  build, environment: env,
  method: {
    A: '同工作量 UI：Jobs 50/100/500/1000/2500 loose 已加载行（首响应 oversized loaded-state 夹具，默认 pageSize 50；非契约加载夹具） + 500-child 大组；Runs 1000/5000/10000 oversized loaded-state 夹具（Round4 runs-5000 同类）。A 的 /api/** 全部 route mock（含 auth/health/overview/connections/chains/runs/job-graph），消除配套 API 抖动。n=5 measured + 1 warmup；每样本新 context；每 measured 1 gzip trace；同视口 1440×900/DPR1/Edge159/--disable-gpu。',
    B: '端到端：Jobs real-flow（旧 dist 静态 server + proxy→QA 18877 只读 vs after 直连 QA；真实 QA 数据/契约）与 mock-flow-2000（全 mock 2000 数据集，真实 50/页 cursor，加载更多/搜索/状态/重置/快速滚动）；Runs 100 mock 单页、1000 mock 10×100 多批、real QA（503 source-unavailable 记录 error_state，不作性能对比）。B 与 C 的键盘用 Playwright locator pressSequentially（真实键入），点击用 locator.click/selectOption。',
    settle: 'Runs B-flow/cache：加载完成后固定 wait 3000ms，搜索框 click/focus 后固定 wait 1000ms 再键入（baseline/after 完全相同；固定等待不计入 search phase，phase 从 focus settle 后开始；见 Runs JSON method_info/sample.settle_ms）。Jobs flows：waitJobsReady（含 diag/data 属性/rows）+ raf2，无额外固定 settle（baseline/after 相同）。perf-trace 的 Runs INP n=20 另有其独立 settle 口径，引用其文件。',
    C: '注入只读 profiler（不依赖产品源码）：input 事件→setTimeout(240ms debounce) fire、fetch start→headers、Response.text body read、JSON.parse、MutationObserver DOM mutation 窗口（post-parse→first mutation 含 normalize/index+Vue render；first→last mutation）、settle tail、Node/phase 墙钟；trace 提供 script/layout self 与 LongTask。Jobs 首屏逐端点记录 /api/chains、/api/runs、/api/health、/api/connections、/api/job-graph、/api/jobs/groups 各自耗时，不把配套 API 等待归因 cursor。',
    statistics: 'median/P75/P95 nearest-rank/max；n=5 时 P95=max，仅实验室参考，不是 RUM percentile；n=20 Runs INP 来自 perf-trace。',
  },
  A: { jobs: { ids: A_JOBS_IDS, rows: aJobs, summary: keySummary(JB, JA, A_JOBS_IDS, ['load_ms', 'dom_nodes', 'rendered_rows_dom', 'renderedRows', 'renderedEntries', 'heap_mb', 'long_task_max_ms', 'long_task_total_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'scroll_overlap_frames', 'trace_script_self_ms', 'trace_style_layout_self_ms']) }, runs: { ids: A_RUNS_IDS, rows: aRuns, summary: keySummary(RB, RA, A_RUNS_IDS, ['load_ms', 'dom_nodes', 'rendered_rows_dom', 'renderedRows', 'loadedCount', 'heap_mb', 'long_task_max_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'sticky_lastComparisons', 'sticky_maxComparisons', 'sticky_lastVisitedGroups', 'measuredKeyCount']), cache_steps: cacheSteps, cache_rows: rowsFor(A_RUNS_IDS, ['cache_initial_measuredKeyCount', 'cache_final_measuredKeyCount', 'cache_max_measuredKeyCount'], RB, RA) } },
  B: { jobs: { ids: B_JOBS_IDS, rows: bJobs, summary: keySummary(JB, JA, B_JOBS_IDS, ['load_ms', 'load_more_ms', 'search_ms', 'status_filter_ms', 'reset_ms', 'rapid_scroll_ms', 'dom_nodes_after_flow', 'heap_mb', 'event_timing_max_ms', 'inp_ms', 'long_task_max_ms']) }, runs: { ids: B_RUNS_IDS, rows: bRuns, summary: keySummary(RB, RA, B_RUNS_IDS, ['load_ms', 'search_ms', 'status_filter_ms', 'kind_filter_ms', 'date_filter_ms', 'rapid_scroll_ms', 'append_total_ms', 'append_median_ms', 'dom_nodes', 'renderedRows', 'heap_mb', 'inp_ms', 'event_timing_max_ms', 'long_task_max_ms']), append_phases: appendPhases, real_error_state: { baseline: scenario(RB, 'runs-b-real')?.real_error_state ?? null, after: scenario(RA, 'runs-b-real')?.real_error_state ?? null } } },
  C: { jobs_phase_segments: cSegJobs, runs_phase_segments: cSegRuns, jobs_first_screen_api_each: cFirstScreenApi, cache_steps: cacheSteps, append_phases: appendPhases, note: 'segments 的 before/after 为各 phase 的 median（ms）；node_wall_ms 为 Node 墙钟，phase_page_ms 为页面 mark 墙钟；post_parse_to_first_mutation 含 normalize/index + Vue render，mutation_window 为 DOM mutation 批处理窗口；settle tail=last_mutation→phase_end（含 harness 轮询/固定 settle/state 采集，不是纯 paint）。paint/presentation 以 trace style/layout self + rAF/frame/INP 观测补充。' },
  runs_inp: runsInp,
  targets,
  regressions,
  improvements: improvements.map((r) => ({ scenario: r.scenario, metric: r.metric, label: r.label, before: r.before?.median, after: r.after?.median, delta_median_pct: r.delta_median_pct })),
  caveats: [
    '**A 夹具不是真实分页**：Jobs N 行/ Runs 1000/5000/10000 loaded-state 都使用“首响应一次返回 N 条（超 limit 的 non-contract 夹具）”；仅用于相同已加载数据量下 UI 渲染/滚动/DOM/heap/sticky 对比，不代表真实 cursor 每批 50/100 的加载性能；真实多批加载见 B（Jobs mock-flow-2000/real-flow, Runs 1000-multibatch）。',
    '**A 与 B 不是同一工作量**：A 比较同已加载行数；B 首屏是真实 50 条/页（Jobs）与真实 100 条/批（Runs）的端到端流程；B 的 wall-clock 含真实/mock 网络等待与页面 boot，不能与 A 的 N 行渲染直接相减或互相替代。',
    '**baseline 是 Round4 old dist**（index-CL5yjbTK.js sha 133c117d…，静态快照 r5-baseline-dist），after 是 Round5 最终 build（见 build.after）；baseline 在采样时工作树因其它 agent 并行修改产品代码为 dirty（source_stable=false），但 baseline 始终由静态快照服务，不受工作树影响；authoritative 身份是快照 index JS SHA。after 的 source_state/source_stable 以 JSON 为准（最终代码 clean 时 source_stable=true）。',
    'A 的 `/api/**` 全部 mock（含配套接口）；A load 墙钟仍含页面 boot/bundle 解析与 mock route 传输等待（大 fixture 响应 2500/10000 条 payload 较大），不能只看 load 墙钟判定渲染成本：同时看 C 的 post-parse→mutation window、DOM、renderedRows、heap、scroll。',
    'B-real 使用 QA 18877 真实只读数据与后端（baseline 走静态旧 dist + proxy 到同一 QA；after 直连 QA 新 build）；QA 数据/后端状态在 baseline/after 间可能随时间/其它验证变化；Jobs real QA 数据规模小（首屏 69 行/50 entries），不能当大数据性能；B-real 的配套 API 耗时逐端点记录（jobs-first-screen-api-each），不归因 /api/jobs/groups。',
    'B mock Jobs 2000 数据集与 B mock Runs 100/1000 均为确定性合成数据（真实形状克隆）；非真实 Doris/HANA/生产数据。',
    'runs-b-real 在 Doris 不可用时按契约 503 source-unavailable → 记录 error_state，不作性能对比/回归（baseline/after 均记录实际值）；如 after 有真实数据再按实际 JSON 解读。',
    'Runs INP n≥10–20 独立 context 真实键盘输入由 perf-trace 产出（scripts/frontend_runs_inp_round5.mjs → docs/audit/frontend-runs-inp-round5-{baseline,after}.json + traces）；本 compare 的 runs_inp 字段在文件存在时引用并注明 producer=perf-trace；若尚无文件则明确 pending，不伪造。runs-b-100-flow 的 n=5 INP 仅端到端/分段参考。',
    'Round4 baseline 的 __D2X_RUNS_VIRTUAL__.snapshot() 无 sticky 计数/updateStats/appendHistory/groupEntryIndicesLength → baseline 这些指标 N/A（不伪造）；after 诊断计数用于证明 O(log G)/append fast path，最终 O(log G) 仍依赖 perf-trace 单测/组件诊断。Jobs Round4 baseline 无 __D2X_JOBS_VIRTUAL__ → after diag 的 renderedEntries/renderedRows/loadedRows 等 baseline N/A，用 DOM 行数与 DOM nodes 对照。',
    'C 的 input→debounce 使用 setTimeout(150–900ms) 包裹 + 最后一个 input 事件估算；API headers/body/parse 用 fetch/Response.text/JSON.parse 包裹；DOM mutation 窗口用 MutationObserver 批处理；无产品内部 mark 时 normalize/index 与 Vue render 不可严格再分，合并报告。settle tail 含 harness 轮询/固定 settle/state 采集，不是纯 paint；paint/presentation 参考 trace layout/style 与 rAF/INP。',
    'A 的 scroll 探针用页面 rAF 将 scroller 从起点→底部→起点（约 1.2–1.6s，2 legs），逐帧读取可见行检测空白/重复/重叠/max frame gap；探针本身有开销（尤其 baseline 2500 行/DOM 75k 时每帧读 rects），frame gap 绝对值包含探针成本；同法 baseline/after 比较；真实滚动行为/无空白最终验收仍看实现与 E2E 测试。',
    '统计：P75/P95 nearest-rank；n=5 时 P95=max，仅实验室参考，不是 RUM percentile；P75 在 n=5 是第 4 个值，亦不稳定；真实用户 P75/P95/INP 需 RUM。',
    'headless Edge + --disable-gpu，真实 GPU=false（SwiftShader/ANGLE 软件渲染）；不能代表真实 GPU/真实设备/真实用户。run-to-run 变异大（尤其 2500/group500/10000 baseline 与软件渲染帧呈现），应同时看 median/P95/max 与原始 samples。',
    '**regressions 列表是自动按 after median 比 baseline 高 ≥10% 生成**（latency/DOM/heap/LT/INP/scroll 等）；已排除诊断计数/已加载量/非可比项；必须逐项阅读并结合 A 不同工作量/夹具/负载说明；有回退场景不得被平均掩盖（JSON 全部列出）。',
  ],
  traces: { jobs_baseline: 'docs/audit/frontend-perf-round5-traces/jobs/baseline-*.trace.json.gz', jobs_after: 'docs/audit/frontend-perf-round5-traces/jobs/after-*.trace.json.gz', runs_baseline: 'docs/audit/frontend-perf-round5-traces/runs/baseline-*.trace.json.gz', runs_after: 'docs/audit/frontend-perf-round5-traces/runs/after-*.trace.json.gz', counts: { jobs_baseline: JB.summary.trace_files, jobs_after: JA.summary.trace_files, runs_baseline: RB.summary.trace_files, runs_after: RA.summary.trace_files } },
  exits: { jobs_baseline: JB.exit_code, jobs_after: JA.exit_code, runs_baseline: RB.exit_code, runs_after: RA.exit_code },
}
writeFileSync('docs/audit/frontend-perf-round5-compare.json', JSON.stringify(out, null, 2))

// ------------------------------- Markdown -------------------------------
const L = []
L.push('# Round5 PERF-FAIR-01 公平基准对比：A 同工作量 UI / B 端到端 / C 分段诊断')
L.push('')
L.push(`生成时间：${out.generated_at}；由四份 R5 证据 JSON 自动派生（未改写证据/产品代码）。`)
L.push('')
L.push('## 文件与构建')
L.push(`- code_head: \`${out.code_head}\`；baseline 快照 = \`data/_testtmp/r5-baseline-dist\`（index JS \`${out.build.baseline.jobs.baseline_snapshot?.index_chunk || ''}\` sha \`${out.build.baseline.jobs.baseline_snapshot?.index_js_sha256 || ''}\`）；after = QA 最终 build：jobs served \`${out.build.after.jobs.served?.index_js_path || ''}\` sha \`${out.build.after.jobs.served?.index_js_sha256 || ''}\`；runs served \`${out.build.after.runs.served?.index_js_path || ''}\` sha \`${out.build.after.runs.served?.index_js_sha256 || ''}\``)
L.push(`- exits: jobs baseline ${out.exits.jobs_baseline}/after ${out.exits.jobs_after}; runs baseline ${out.exits.runs_baseline}/after ${out.exits.runs_after}。source_state: jobs baseline=${JB.source_state}/after=${JA.source_state}（stable=${JA.source_stable}）；runs baseline=${RB.source_state}/after=${RA.source_state}（stable=${RA.source_stable}）。`)
L.push(`- 环境：${JA.environment.browser?.name || ''} ${JA.environment.browser?.version || ''} · ${JA.environment.os?.type || ''} ${JA.environment.os?.release || ''} · ${JA.environment.cpu?.hardware_concurrency} CPU · ${JA.environment.total_memory_mb}MB · 1440×900 DPR=1 · real_gpu=false（SwiftShader 软件渲染）`)
L.push('- 方法：A 同工作量 UI（每场景 n=5 + warmup1；每样本新 context；每 measured 1 条 gzip trace）；B 端到端流程；C 注入只读 profiler + trace 分段。详见 JSON `method` 与 `limitations`。')
L.push('')
L.push('## A1. Jobs 同工作量 UI（相同已加载行数：50/100/500/1000/2500 loose + 500-child group）')
L.push('')
L.push('| 场景 | 已加载 | baseline load med/P95/max | after load med/P95/max | baseline DOM | after DOM | baseline DOM行 | after DOM行 | after renderedRows | baseline Heap | after Heap | baseline mutationWindow | after mutationWindow | baseline LTmax | after LTmax | baseline scroll gap/blank | after scroll gap/blank |')
L.push('|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|')
for (const id of A_JOBS_IDS) {
  const m = (r, k) => r.scenarios.find((s) => s.id === id)?.metrics?.[k]
  const b = JB.scenarios.find((s) => s.id === id), a = JA.scenarios.find((s) => s.id === id)
  const g = (r, k, sub = 'median') => fmt(m(r, k)?.[sub])
  L.push(`| ${id} | ${fmt(a?.metrics.loadedEntries?.median ?? b?.metrics.loadedEntries?.median)} | ${g(JB, 'load_ms')}/${g(JB, 'load_ms', 'p95')}/${g(JB, 'load_ms', 'max')} | ${g(JA, 'load_ms')}/${g(JA, 'load_ms', 'p95')}/${g(JA, 'load_ms', 'max')} | ${g(JB, 'dom_nodes')} | ${g(JA, 'dom_nodes')} | ${g(JB, 'rendered_rows_dom')} | ${g(JA, 'rendered_rows_dom')} | ${g(JA, 'renderedRows')} | ${g(JB, 'heap_mb')} | ${g(JA, 'heap_mb')} | ${fmt(b?.phase_segments?.load?.mutation_window_ms?.median)} | ${fmt(a?.phase_segments?.load?.mutation_window_ms?.median)} | ${g(JB, 'long_task_max_ms', 'max')} | ${g(JA, 'long_task_max_ms', 'max')} | ${g(JB, 'scroll_frame_gap_max_ms')}/${g(JB, 'scroll_blank_frames')} | ${g(JA, 'scroll_frame_gap_max_ms')}/${g(JA, 'scroll_blank_frames')} |`)
}
L.push('')
L.push('- `renderedRows`/`renderedEntries`/`sticky*`/`updateStats` 来自 Round5 after 诊断钩子；Round4 baseline 无该钩子 → N/A，用 DOM 行数/DOM 节点直接对照。A 的 load 含 boot/大 fixture mock route 传输等待，渲染成本重点看 C 的 post-parse→mutation window、DOM、renderedRows、heap。')
L.push('')
L.push('## A2. Runs 已加载状态（1000/5000/10000；non-contract oversized fixture）')
L.push('')
L.push('| 场景 | loaded | baseline load | after load | baseline DOM | after DOM | renderedRows b/a | baseline Heap | after Heap | baseline scroll gap/blank | after scroll gap/blank | baseline LTmax | after LTmax | after sticky (G/last/max comps/visited/scanned) |')
L.push('|---|---:|---|---|---:|---:|---|---:|---:|---|---|---:|---:|---|')
for (const id of A_RUNS_IDS) {
  const b = RB.scenarios.find((s) => s.id === id), a = RA.scenarios.find((s) => s.id === id)
  const g = (r, k, sub = 'median') => fmt(r.scenarios.find((s) => s.id === id)?.metrics?.[k]?.[sub])
  L.push(`| ${id} | ${g(RA, 'loadedCount')} | ${g(RB, 'load_ms')} | ${g(RA, 'load_ms')} | ${g(RB, 'dom_nodes')} | ${g(RA, 'dom_nodes')} | ${g(RB, 'renderedRows')}/${g(RA, 'renderedRows')} | ${g(RB, 'heap_mb')} | ${g(RA, 'heap_mb')} | ${g(RB, 'scroll_frame_gap_max_ms')}/${g(RB, 'scroll_blank_frames')} | ${g(RA, 'scroll_frame_gap_max_ms')}/${g(RA, 'scroll_blank_frames')} | ${g(RB, 'long_task_max_ms', 'max')} | ${g(RA, 'long_task_max_ms', 'max')} | ${g(RA, 'sticky_groupCount')}/${g(RA, 'sticky_lastComparisons')}/${g(RA, 'sticky_maxComparisons')}/${g(RA, 'sticky_lastVisitedGroups')}/${g(RA, 'sticky_entriesScanned')} |`)
}
L.push('')
L.push('### Runs measured cache 跨多查询（search→clear→status→clear→kind→clear→date）')
L.push('')
L.push('| step | baseline measuredKeyCount | after measuredKeyCount | baseline loaded/get | after loaded/get |')
L.push('|---|---:|---:|---|---|')
for (const s of cacheSteps) L.push(`| ${esc(s.step)} | ${fmt(s.before?.measuredKeyCount)} | ${fmt(s.after?.measuredKeyCount)} | ${fmt(s.before?.loaded)} | ${fmt(s.after?.loaded)} |`)
L.push('')
L.push('### Runs 1000 条多批 append（runs-b-1000-multibatch，9×loadMore）')
L.push('')
L.push('| append | baseline ms | after ms | after updateModes | after updateStats sample | baseline loaded | after loaded | after DOM rows |')
L.push('|---|---:|---:|---|---|---:|---:|---:|')
for (const p of appendPhases) L.push(`| ${p.append} | ${fmt(p.before?.ms?.median)} | ${fmt(p.after?.ms?.median)} | ${esc(JSON.stringify(p.after?.updateModes || p.after?.updateStatsSample?.mode || ''))} | ${esc(JSON.stringify(p.after?.updateStatsSample || '').slice(0, 240))} | ${fmt(p.before?.loaded?.median)} | ${fmt(p.after?.loaded?.median)} | ${fmt(p.after?.renderedRows?.median)} |`)
L.push('')
L.push('## B1. Jobs 端到端流程（real QA 只读 + mock 2000；n=5；load→load-more→search→status→reset→rapid-scroll）')
L.push('')
L.push('| 场景 | phase | baseline median/P95/max | after median/P95/max | Δmedian |')
L.push('|---|---|---|---|---:|')
for (const id of B_JOBS_IDS) for (const k of ['load_ms', 'load_more_ms', 'search_ms', 'status_filter_ms', 'reset_ms', 'rapid_scroll_ms']) {
  const b = metric(JB, id, k), a = metric(JA, id, k); if (!b && !a) continue
  L.push(`| ${id} | ${METRIC_LABELS[k]} | ${fmt(b?.median)}/${fmt(b?.p95)}/${fmt(b?.max)} | ${fmt(a?.median)}/${fmt(a?.p95)}/${fmt(a?.max)} | ${b && a && b.median != null && a.median != null ? fmt(((a.median - b.median) / b.median) * 100, 1) + '%' : 'n/a'} |`)
}
L.push('')
L.push('| 场景 | baseline DOM/Heap/INP/LTmax | after DOM/Heap/INP/LTmax | baseline scroll gap/blank/dup/overlap | after scroll gap/blank/dup/overlap |')
L.push('|---|---|---|---|---|')
for (const id of B_JOBS_IDS) {
  const g = (r, k) => fmt(r.scenarios.find((s) => s.id === id)?.metrics?.[k]?.median)
  L.push(`| ${id} | ${g(JB, 'dom_nodes_after_flow')}/${g(JB, 'heap_mb')}/${g(JB, 'inp_ms')}/${g(JB, 'long_task_max_ms')} | ${g(JA, 'dom_nodes_after_flow')}/${g(JA, 'heap_mb')}/${g(JA, 'inp_ms')}/${g(JA, 'long_task_max_ms')} | ${g(JB, 'scroll_frame_gap_max_ms')}/${g(JB, 'scroll_blank_frames')}/${g(JB, 'scroll_duplicate_frames')}/${g(JB, 'scroll_overlap_frames')} | ${g(JA, 'scroll_frame_gap_max_ms')}/${g(JA, 'scroll_blank_frames')}/${g(JA, 'scroll_duplicate_frames')}/${g(JA, 'scroll_overlap_frames')} |`)
}
L.push('')
L.push('## B2. Runs 端到端流程（100 mock flow / 1000 多批 / real QA 503）')
L.push('')
L.push('| 场景 | phase | baseline median/P95/max | after median/P95/max | Δmedian |')
L.push('|---|---|---|---|---:|')
for (const id of B_RUNS_IDS) for (const k of ['load_ms', 'search_ms', 'status_filter_ms', 'kind_filter_ms', 'date_filter_ms', 'rapid_scroll_ms', 'append_total_ms', 'append_max_ms', 'append_median_ms']) {
  const b = metric(RB, id, k), a = metric(RA, id, k); if (!b && !a) continue
  L.push(`| ${id} | ${METRIC_LABELS[k]} | ${fmt(b?.median)}/${fmt(b?.p95)}/${fmt(b?.max)} | ${fmt(a?.median)}/${fmt(a?.p95)}/${fmt(a?.max)} | ${b && a && b.median != null && a.median != null ? fmt(((a.median - b.median) / b.median) * 100, 1) + '%' : 'n/a'} |`)
}
L.push('')
L.push(`- runs-b-real error_state：baseline=${out.B.runs.real_error_state.baseline || 'none'}；after=${out.B.runs.real_error_state.after || 'none'}（source-unavailable 属 Doris 503 fail-closed，不作性能对比/回归）。`)
L.push('')
L.push('## C. 分段诊断（median ms；baseline → after）')
L.push('')
L.push('| 场景 | phase | node wall b→a | page wall b→a | input→debounce b→a | debounce→API b→a | API headers b→a | body read b→a | JSON.parse b→a | post-parse→first mutation b→a | mutation window b→a | settle tail b→a |')
L.push('|---|---|---|---|---|---|---|---|---|---|---|---|')
for (const r of [...cSegJobs, ...cSegRuns]) {
  const f = (k) => `${fmt(r[k]?.before)}→${fmt(r[k]?.after)}`
  L.push(`| ${r.scenario} | ${r.phase} | ${f('node_wall_ms')} | ${f('phase_page_ms')} | ${f('input_to_debounce_ms')} | ${f('debounce_to_api_start_ms')} | ${f('api_headers_ms')} | ${f('body_read_ms')} | ${f('json_parse_ms')} | ${f('post_parse_to_first_mutation_ms')} | ${f('mutation_window_ms')} | ${f('last_mutation_to_phase_end_ms')} |`)
}
L.push('')
L.push('- post-parse→first mutation + mutation window = normalize/index + Vue render/DOM patch 的合并段（无产品内部 mark 时不可再分）；settle tail 含 harness 轮询/固定 settle/state 采集，不是纯 paint；paint/presentation 以 trace style/layout self + rAF/frame/INP 观测补充；INP 与 debounce 分开报告。')
L.push('')
L.push('### Jobs 首屏逐端点 API（不计入 /api/jobs/groups 归因；baseline→after：headers median ms / body bytes；real QA 为真实后端，mock-flow 为 mock）')
L.push('')
L.push('| 场景 | path | baseline headers | after headers | baseline body read | after body read | baseline bytes | after bytes |')
L.push('|---|---|---:|---:|---:|---:|---:|---:|')
for (const r of cFirstScreenApi) L.push(`| ${r.scenario} | ${r.path} | ${fmt(r.before?.headers_ms?.median)} | ${fmt(r.after?.headers_ms?.median)} | ${fmt(r.before?.body_read_ms?.median)} | ${fmt(r.after?.body_read_ms?.median)} | ${fmt(r.before?.bytes?.median, 0)} | ${fmt(r.after?.bytes?.median, 0)} |`)
L.push('')
L.push('## 目标达成 / 未达标 / 回退')
L.push('')
L.push('| id | 要求 | 结论 | 证据 |')
L.push('|---|---|---|---|')
for (const t of targets) L.push(`| ${t.id} | ${esc(t.title)} | **${t.status}** | ${esc(t.evidence).slice(0, 1500)} |`)
L.push('')
L.push('### 自动识别的回退（after median 比 baseline 高 ≥10%；已排除诊断计数/已加载量；需逐项结合工作量阅读）')
L.push('')
if (regressions.length) { L.push('| 场景 | metric | baseline median | after median | Δ% |'); L.push('|---|---|---:|---:|---:|'); for (const r of regressions) L.push(`| ${r.scenario} | ${r.metric} | ${fmt(r.before.median)} | ${fmt(r.after.median)} | +${fmt(r.delta_median_pct)}% |`) } else L.push('- 无（按自动规则）。')
L.push('')
L.push('### 自动识别的改善（after median 比 baseline 低 ≥10%）')
L.push('')
if (improvements.length) { L.push('| 场景 | metric | baseline median | after median | Δ% |'); L.push('|---|---|---:|---:|---:|'); for (const r of improvements) L.push(`| ${r.scenario} | ${r.metric} | ${fmt(r.before.median)} | ${fmt(r.after.median)} | ${fmt(r.delta_median_pct)}% |`) } else L.push('- 无（按自动规则）。')
L.push('')
L.push('## Runs INP n≥10–20（producer=perf-trace）')
L.push('')
if (runsInp.available) {
  L.push(`- files: baseline \`${runsInp.baseline_file}\`；after \`${runsInp.after_file}\``)
  L.push('- 本 compare 仅引用 perf-trace 的独立 n=20 INP 产物（不重复采样）；具体 median/P75/P95/max 与 traces 以该文件及 perf-trace 报告为准。')
  L.push('```json'); L.push(JSON.stringify({ baseline_candidates: runsInp.baseline_candidates, after_candidates: runsInp.after_candidates, after_summary: runsInp.raw_after_summary }, null, 1).slice(0, 5000)); L.push('```')
} else L.push(`- ${runsInp.note}`)
L.push('')
L.push('## Caveats / Limitations（必须与数字一起阅读）')
L.push('')
for (const c of out.caveats) L.push(`- ${c}`)
L.push('')
L.push('## 原始证据/traces')
L.push('```json'); L.push(JSON.stringify({ files: out.files, traces: out.traces }, null, 2)); L.push('```')
L.push('')
L.push('> 本报告为 headless Edge + SwiftShader 软件渲染 + 实验室单机数据，非真实 GPU / 非真实用户 RUM；Jobs/Runs mock 数据不代表真实 Doris/HANA；P95（n=5）=max 仅参考；所有异常/原始样本/trace 均保留在证据 JSON 与 traces 目录。')
L.push('')
writeFileSync('docs/audit/frontend-perf-round5-compare.md', L.join('\n'))
console.log('wrote docs/audit/frontend-perf-round5-compare.{json,md}')
console.log('A jobs rows', aJobs.length, 'A runs rows', aRuns.length, 'B jobs rows', bJobs.length, 'B runs rows', bRuns.length, 'seg rows', cSegJobs.length + cSegRuns.length, 'regressions', regressions.length, 'improvements', improvements.length)
for (const t of targets) console.log('TARGET', t.id, t.status)
