#!/usr/bin/env node
/**
 * Round6 PERF-FAIR-07 — independent compare + 12 Round5-regression dispositions.
 * Reads R6 Jobs/Runs baseline+after (new R6 scripts), Round5 comparison (for the 12 regressions),
 * and owner artifacts when present (perf-trace pipeline/scroll diagnostics, pagination-web Jobs INP).
 * Docs-only output; does NOT modify evidence or product code.
 *
 * Usage: node scripts/frontend_perf_round6_compare.mjs
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs'

const rd = (p) => JSON.parse(readFileSync(p, 'utf8'))
const exists = (p) => existsSync(p)
const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
const fmt = (v, d = 1) => (v == null ? 'n/a' : typeof v === 'number' ? String(round(v, d)) : String(v))
const esc = (s) => String(s).replace(/\|/g, '/').replace(/\n/g, ' ')
const nowIso = () => new Date().toISOString()

const F = {
  jb: 'docs/audit/frontend-perf-round6-jobs-baseline.json', ja: 'docs/audit/frontend-perf-round6-jobs-after.json',
  rb: 'docs/audit/frontend-perf-round6-runs-baseline.json', ra: 'docs/audit/frontend-perf-round6-runs-after.json',
  r5: 'docs/audit/frontend-perf-round5-comparison.json',
  jobsInpB: 'docs/audit/frontend-jobs-inp-round6-baseline.json', jobsInpA: 'docs/audit/frontend-jobs-inp-round6-after.json',
  pipelineA: 'docs/audit/frontend-runs-pipeline-round6-after.json', pipelineB: 'docs/audit/frontend-runs-pipeline-round6-baseline.json',
  scrollB: 'docs/audit/frontend-runs-scroll-round6-baseline.json', scrollA: 'docs/audit/frontend-runs-scroll-round6-after.json',
  runsInpB: 'docs/audit/frontend-runs-inp-round6-baseline.json', runsInpA: 'docs/audit/frontend-runs-inp-round6-after.json',
}
for (const k of ['jb', 'ja', 'rb', 'ra']) if (!exists(F[k])) { console.error('missing ' + F[k]); process.exit(2) }
const JB = rd(F.jb), JA = rd(F.ja), RB = rd(F.rb), RA = rd(F.ra)
const R5 = exists(F.r5) ? rd(F.r5) : null
const JIB = exists(F.jobsInpB) ? rd(F.jobsInpB) : null
const JIA = exists(F.jobsInpA) ? rd(F.jobsInpA) : null
const PIA = exists(F.pipelineA) ? rd(F.pipelineA) : null
const PIB = exists(F.pipelineB) ? rd(F.pipelineB) : null
const SCB = exists(F.scrollB) ? rd(F.scrollB) : null
const SCA = exists(F.scrollA) ? rd(F.scrollA) : null
const RIB = exists(F.runsInpB) ? rd(F.runsInpB) : null
const RIA = exists(F.runsInpA) ? rd(F.runsInpA) : null

const scen = (R, id) => R.scenarios.find((s) => s.id === id || s.scenario === id) || null
const m = (R, id, k) => scen(R, id)?.metrics?.[k] || null
const cmp = (b, a) => {
  const bm = b?.median ?? null, am = a?.median ?? null
  const da = bm != null && am != null ? round(am - bm) : null
  const dp = da != null && bm !== 0 ? round((da / bm) * 100, 1) : null
  return { before: b ? { n: b.n, median: b.median, p75: b.p75, p95: b.p95, max: b.max } : null, after: a ? { n: a.n, median: a.median, p75: a.p75, p95: a.p95, max: a.max } : null, delta_median_abs: da, delta_median_pct: dp }
}
function rowsFor(ids, keys, B, A) {
  const out = []
  for (const id of ids) for (const k of keys) { const b = m(B, id, k), a = m(A, id, k); if (!b && !a) continue; out.push({ scenario: id, metric: k, ...cmp(b, a) }) }
  return out
}
const V = 'desktop', M = 'mobile'
const A_JOBS = ['jobs-a-loose-50', 'jobs-a-loose-100', 'jobs-a-loose-500', 'jobs-a-loose-1000', 'jobs-a-loose-2500', 'jobs-a-group500']
const A_RUNS_D = ['runs-a-loaded-1000-desktop', 'runs-a-loaded-5000-desktop', 'runs-a-loaded-10000-desktop']
const A_RUNS_M = ['runs-a-loaded-1000-mobile', 'runs-a-loaded-5000-mobile', 'runs-a-loaded-10000-mobile']
const A_RUNS = [...A_RUNS_D, ...A_RUNS_M]
const B_JOBS = ['jobs-b-real-flow', 'jobs-b-mock-flow-2000']
const B_RUNS = ['runs-b-multibatch-1000-desktop', 'runs-b-multibatch-1000-mobile', 'runs-b-100-flow', 'runs-b-real']

const rows = {
  A_jobs: rowsFor(A_JOBS, ['load_ms', 'dom_nodes', 'rendered_rows_dom', 'renderedRows', 'renderedEntries', 'heap_mb', 'long_task_max_ms', 'long_task_total_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames'], JB, JA),
  A_runs_desktop: rowsFor(A_RUNS_D, ['load_ms', 'dom_nodes', 'rendered_rows_dom', 'renderedRows', 'loadedCount', 'heap_mb', 'long_task_max_ms', 'long_task_total_ms', 'loaf_max_ms', 'scroll_frames', 'scroll_duration_ms', 'scroll_blank_frames', 'scroll_blank_ratio', 'scroll_max_consecutive_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_frame_gap_median_ms', 'scroll_frame_gap_p95_ms', 'scroll_frame_gap_max_ms', 'scroll_max_rendered_rows', 'scroll_max_visible_rows', 'scroll_wheel_steps', 'scroll_wheel_input_ms', 'scroll_keyboard_input_ms', 'scroll_event_count', 'scroll_handler_self_ms', 'scroll_handler_calls', 'scroll_phase_script_self_ms', 'scroll_phase_layout_self_ms', 'scroll_phase_paint_self_ms', 'scroll_phase_long_task_total_ms', 'scroll_phase_long_task_max_ms', 'scroll_probe_blank_frames', 'scroll_probe_frame_gap_max_ms', 'scroll_probe_duplicate_frames', 'scroll_probe_overlap_frames', 'scroll_probe_max_rows_in_dom', 'scroll_probe_frames', 'sticky_lastComparisons', 'sticky_maxComparisons', 'sticky_lastVisitedGroups', 'sticky_groupCount', 'sticky_entriesScanned', 'append_total_ms', 'append_median_ms'], RB, RA),
  A_runs_mobile: rowsFor(A_RUNS_M, ['load_ms', 'dom_nodes', 'renderedRows', 'loadedCount', 'heap_mb', 'long_task_max_ms', 'long_task_total_ms', 'loaf_max_ms', 'scroll_frames', 'scroll_duration_ms', 'scroll_blank_frames', 'scroll_blank_ratio', 'scroll_max_consecutive_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_frame_gap_median_ms', 'scroll_frame_gap_p95_ms', 'scroll_frame_gap_max_ms', 'scroll_max_rendered_rows', 'scroll_max_visible_rows', 'scroll_wheel_steps', 'scroll_wheel_input_ms', 'scroll_keyboard_input_ms', 'scroll_event_count', 'scroll_handler_self_ms', 'scroll_handler_calls', 'scroll_phase_script_self_ms', 'scroll_phase_layout_self_ms', 'scroll_phase_paint_self_ms', 'scroll_phase_long_task_total_ms'], RB, RA),
  B_jobs: rowsFor(B_JOBS, ['load_ms', 'load_more_ms', 'search_ms', 'status_filter_ms', 'reset_ms', 'rapid_scroll_ms', 'dom_nodes_after_flow', 'heap_mb', 'event_timing_max_ms', 'inp_ms', 'long_task_max_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames'], JB, JA),
  B_runs: rowsFor(B_RUNS, ['load_ms', 'search_ms', 'status_filter_ms', 'kind_filter_ms', 'date_filter_ms', 'rapid_scroll_ms', 'append_total_ms', 'append_median_ms', 'dom_nodes', 'renderedRows', 'loadedCount', 'heap_mb', 'long_task_max_ms', 'long_task_total_ms', 'scroll_blank_frames', 'scroll_blank_ratio', 'scroll_max_consecutive_blank_frames', 'scroll_frame_gap_max_ms', 'scroll_handler_self_ms', 'scroll_probe_blank_frames', 'scroll_probe_frame_gap_max_ms', 'inp_ms', 'event_timing_max_ms'], RB, RA),
}
function byId(list, id) { return list.filter((x) => x.scenario === id) }
function val(list, id, k) { return list.find((x) => x.scenario === id && x.metric === k) || null }

// ---------------- C segments ----------------
function segRows(B, A, ids) {
  const out = []
  for (const id of ids) {
    const bs = scen(B, id), as = scen(A, id); if (!bs && !as) continue
    const phases = new Set([...Object.keys(bs?.phase_segments || {}), ...Object.keys(as?.phase_segments || {})])
    for (const ph of phases) {
      const bp = bs?.phase_segments?.[ph], ap = as?.phase_segments?.[ph]
      if (!bp && !ap) continue
      const mk = (p, k) => p && p[k] ? p[k].median : null
      const r = { scenario: id, phase: ph, n: ap?.n ?? bp?.n ?? null }
      for (const k of ['node_wall_ms', 'phase_page_ms', 'typing_and_overhead_before_debounce_ms', 'input_to_debounce_ms', 'debounce_to_api_start_ms', 'api_headers_ms', 'body_read_ms', 'json_parse_ms', 'post_parse_to_first_mutation_ms', 'mutation_window_ms', 'last_mutation_to_phase_end_ms', 'api_count_in_phase']) r[k] = { before: mk(bp, k), after: mk(ap, k) }
      out.push(r)
    }
  }
  return out
}
const cSeg = segRows(RB, RA, ['runs-b-100-flow', 'runs-a-loaded-1000-desktop', 'runs-b-multibatch-1000-desktop'])
const cSegJobs = segRows(JB, JA, ['jobs-b-real-flow', 'jobs-b-mock-flow-2000'])

function firstScreenApiRows(B, A, id) {
  const bs = scen(B, id), as = scen(A, id); if (!bs && !as) return []
  const paths = new Set([...Object.keys(bs?.first_screen_api_each || {}), ...Object.keys(as?.first_screen_api_each || {})])
  return [...paths].map((p) => ({ scenario: id, path: p, before: bs?.first_screen_api_each?.[p] ? { headers_ms: bs.first_screen_api_each[p].headers_ms, body_read_ms: bs.first_screen_api_each[p].body_read_ms, bytes: bs.first_screen_api_each[p].bytes } : null, after: as?.first_screen_api_each?.[p] ? { headers_ms: as.first_screen_api_each[p].headers_ms, body_read_ms: as.first_screen_api_each[p].body_read_ms, bytes: as.first_screen_api_each[p].bytes } : null }))
}
const cApi = [...firstScreenApiRows(JB, JA, 'jobs-b-real-flow'), ...firstScreenApiRows(JB, JA, 'jobs-b-mock-flow-2000')]

// ---------------- append pipeline owner data / B multi-batch diag ----------------
function deepFind(o, rx, path = '', depth = 0, out = []) {
  if (!o || depth > 5) return out
  if (typeof o === 'object') for (const [k, v] of Object.entries(o)) { const p = path ? `${path}.${k}` : k; if (rx.test(k)) out.push({ path: p, value: typeof v === 'object' ? v : v }); if (v && typeof v === 'object') deepFind(v, rx, p, depth + 1, out) }
  return out
}
const pipeline = { available: !!PIA || !!PIB, producer: 'perf-trace', baseline_file: PIB ? F.pipelineB : null, after_file: PIA ? F.pipelineA : null, baseline: PIB || null, after: PIA || null }
if (PIA) {
  pipeline.after_summary = PIA.summary || null
  pipeline.after_scenarios_compact = (PIA.scenarios || []).map((s) => ({ id: s.id, loadedTarget: s.loadedTarget, pageSize: s.pageSize, batchesPlanned: s.batchesPlanned, batchesCompleted: s.batchesCompleted, supported: s.supported, batches_count: (s.batches || []).length, metrics: s.metrics || null, firstBatch: (s.batches || [])[0] || null, lastBatch: (s.batches || [])[(s.batches || []).length - 1] || null, pipeline_diag_sample: (s.batches || [])[Math.max(0, (s.batches || []).length - 1)] || null }))
}
if (PIB) pipeline.baseline_summary = PIB.summary || null
function summarizeOwnerScroll(S) {
  if (!S) return null
  const aggVal = (a, k) => { if (!a) return null; const v = a[k]; if (v == null) return null; if (typeof v === 'number') return v; return v.median != null ? { median: v.median, p95: v.p95, max: v.max, n: v.n } : v }
  const scenarios = (S.scenarios || []).map((s) => {
    const a = s.aggregate || s.summary || {}
    const out = { id: s.id, loaded: s.loaded, viewport: s.viewport, n: s.n ?? s.samples?.length, aggregate_keys: Object.keys(a).slice(0, 30) }
    for (const k of ['frames', 'blank_frames', 'blank_ratio', 'max_consecutive_blank', 'max_frame_gap_ms', 'long_task_count', 'long_task_max_ms', 'long_task_total_ms', 'trace_script_self_ms', 'trace_style_layout_self_ms', 'trace_long_task_max_ms', 'rendered_rows_max', 'dom_nodes_max', 'heap_mb']) out[k] = aggVal(a, k)
    // scrollProfileDelta is usually per-sample; aggregate may be inside aggregate.scrollProfileDelta or average fields
    const spd = a.scrollProfileDelta || a.scrollProfileDeltaMedian || null
    if (spd) out.scrollProfileDelta = typeof spd === 'object' && spd.median !== undefined ? spd : Object.fromEntries(Object.entries(spd).map(([k, v]) => [k, aggVal(spd, k)]))
    return out
  })
  return { top_keys: Object.keys(S), schema: S.schema, phase: S.phase, base: S.base, git_head: S.git_head, source_state: S.source_state, source_stable: S.source_stable, method: S.method || null, summary: S.summary || null, scenarios, raw_agg_samples: S.scenarios?.[0]?.aggregate || null }
}
const ownerScroll = { baseline: summarizeOwnerScroll(SCB), after: summarizeOwnerScroll(SCA) }
// Extract a compact table from pipeline artifacts if possible (keeps raw in json; md uses best-effort columns)
function compactPipeline(P) {
  if (!P) return null
  const arr = Array.isArray(P) ? P : (P.scenarios || P.results || P.rows || P.runs || P.batches || P.cases || [])
  if (Array.isArray(arr) && arr.length) return arr.map((x) => ({ keys: Object.keys(x || {}).slice(0, 12), x }))
  return null
}
pipeline.compact_after = compactPipeline(PIA); pipeline.compact_baseline = compactPipeline(PIB)
const bMulti = RA.scenarios.find((s) => s.id === 'runs-b-multibatch-1000-desktop')
const bMultiAppends = bMulti?.append_phases || {}
const bMultiDiag = bMulti ? { appends: Object.entries(bMultiAppends).map(([k, v]) => ({ append: k, ms: v.ms?.median, loaded: v.loaded?.median, renderedRows: v.renderedRows?.median, session: v.pipelineDiagSample || null })), overallPipelineDiag: bMulti.samples?.[0]?.pipeline_diag || null, note: '独立 B mock-cursor 多批（100/批×10 到 1000，desktop n=10）的 session diagnostics（after 才可能有 R6 session 字段；baseline Round5 无）' } : null

// ---------------- Jobs B INP owner (pagination-web) ----------------
function parseJobsInp(J) {
  if (!J) return null
  const top = Object.keys(J)
  // find interactions map/array
  let list = []
  if (Array.isArray(J.interactions)) list = J.interactions
  else if (Array.isArray(J.scenarios)) list = J.scenarios
  else if (Array.isArray(J.results)) list = J.results
  else if (J.interactions && typeof J.interactions === 'object') list = Object.entries(J.interactions).map(([id, v]) => ({ id, ...(v || {}) }))
  return { keys: top, interactions: list.map((x) => ({ id: x.id || x.interaction || x.name, n_requested: x.n_requested, n_valid: x.n_valid ?? x.n_measured ?? x.valid, summary: x.summary || x.metrics || null, target: x.target || x.verdict || null })), targets: J.targets || null, method: J.method || null, served: J.served_frontend || null, git_head: J.git_head || null, source_stable: J.source_stable ?? null, data_source: J.data_source || null }
}
const jobsInp = { available: !!(JIB || JIA), producer: 'pagination-web', baseline_file: JIB ? F.jobsInpB : null, after_file: JIA ? F.jobsInpA : null, baseline: parseJobsInp(JIB), after: parseJobsInp(JIA) }
let runsInp = { available: !!(RIB || RIA), producer: 'perf-trace', baseline_file: RIB ? F.runsInpB : null, after_file: RIA ? F.runsInpA : null, baseline_summary: RIB?.summary || null, after_summary: RIA?.summary || null, after_targets: RIA?.targets || null, after_checks: RIA?.checks || null, after_git_head: RIA?.git_head || null, after_source_stable: RIA?.source_stable ?? null, baseline_checks: RIB?.checks || null }
if (RIA?.summary?.search_inp_ms) runsInp.after_inp = RIA.summary.search_inp_ms; if (RIB?.summary?.search_inp_ms) runsInp.baseline_inp = RIB.summary.search_inp_ms

// ---------------- 12 Round5 regressions -> R6 disposition ----------------
const R5_REGS = R5 ? R5.regressions.filter((x) => x.delta_median_pct >= 10) : []
// map R5 scenario/metric to R6 scenario/metric variants for disposition
function r6Map(reg) {
  const s = reg.scenario, k = reg.metric
  const map = []
  if (s === 'jobs-a-loose-50' && k === 'heap_mb') map.push({ id: s, k, kind: 'primary' })
  if (s === 'runs-a-loaded-1000') {
    const id = 'runs-a-loaded-1000-desktop'
    if (k === 'load_ms') map.push({ id, k, kind: 'primary' })
    if (k === 'long_task_total_ms') map.push({ id, k, kind: 'primary' })
    if (k === 'scroll_frame_gap_max_ms') { map.push({ id, k: 'scroll_frame_gap_max_ms', kind: 'real-wheel (new method)', label: 'real-wheel max frame gap' }); map.push({ id, k: 'scroll_probe_frame_gap_max_ms', kind: 'R5-same-method probe', label: 'R5 probe max frame gap' }) }
    if (k === 'trace_script_self_ms') { map.push({ id, k: 'trace_script_self_ms', kind: 'whole trace (contains real+probe)' }); map.push({ id, k: 'scroll_phase_script_self_ms', kind: 'scroll phase only (real)' }) }
  }
  if (s === 'runs-a-loaded-5000' && k === 'scroll_blank_frames') { const id = 'runs-a-loaded-5000-desktop'; map.push({ id, k: 'scroll_blank_frames', kind: 'real-wheel' }); map.push({ id, k: 'scroll_probe_blank_frames', kind: 'R5-same-method probe' }) }
  if (s === 'runs-a-loaded-10000') {
    const id = 'runs-a-loaded-10000-desktop'
    if (k === 'heap_mb') map.push({ id, k, kind: 'primary' })
    if (k === 'scroll_blank_frames') { map.push({ id, k: 'scroll_blank_frames', kind: 'real-wheel' }); map.push({ id, k: 'scroll_probe_blank_frames', kind: 'R5-same-method probe' }) }
  }
  if (s === 'jobs-b-real-flow') map.push({ id: s, k, kind: 'primary' })
  if (s === 'runs-b-100-flow' && k === 'scroll_blank_frames') { map.push({ id: s, k: 'scroll_blank_frames', kind: 'real-wheel' }); map.push({ id: s, k: 'scroll_probe_blank_frames', kind: 'R5-same-method probe' }) }
  if (s === 'runs-b-1000-multibatch' && k === 'scroll_blank_frames') { const id = 'runs-b-multibatch-1000-desktop'; map.push({ id, k: 'scroll_blank_frames', kind: 'real-wheel' }); map.push({ id, k: 'scroll_probe_blank_frames', kind: 'R5-same-method probe' }) }
  return map
}
const dispositions = R5_REGS.map((reg, idx) => {
  const maps = r6Map(reg).map((mp) => { const isJ = mp.id.startsWith('jobs'); const b = m(isJ ? JB : RB, mp.id, mp.k), a = m(isJ ? JA : RA, mp.id, mp.k); return { ...mp, r6: cmp(b, a), baseline_n: b?.n ?? null, after_n: a?.n ?? null, baseline_samples: b?.samples ?? null, after_samples: a?.samples ?? null } })
  return { index: idx + 1, scenario_r5: reg.scenario, metric_r5: reg.metric, r5: { before: reg.before?.median ?? null, after: reg.after?.median ?? null, delta_abs: reg.delta_median_abs ?? null, delta_pct: reg.delta_median_pct, before_p95: reg.before?.p95 ?? null, after_p95: reg.after?.p95 ?? null }, r6: maps, disposition: 'PENDING_REVIEW', rationale: '', attempts: 'R5: n=5 measured; R6 baseline/after: see baseline_n/after_n per map; static r6-baseline-dist vs final build; single quiet attempt (contended attempts preserved if any); environment see compare environment.' }
})

// ---------------- targets ----------------
const targets = []
function target(id, title, status, evidence) { targets.push({ id, title, status, evidence }) }
{
  const d = A_RUNS_D, mm = A_RUNS_M
  const blankD = d.map((id) => ({ id, real: cmp(m(RB, id, 'scroll_blank_frames'), m(RA, id, 'scroll_blank_frames')), probe: cmp(m(RB, id, 'scroll_probe_blank_frames'), m(RA, id, 'scroll_probe_blank_frames')), consec: cmp(m(RB, id, 'scroll_max_consecutive_blank_frames'), m(RA, id, 'scroll_max_consecutive_blank_frames')) }))
  const okD = blankD.every((x) => x.real.after?.median === 0 && x.probe.after?.median === 0)
  target('RUNS-SCROLL-BLANK', 'Runs 1000/5000/10000 loaded-state 滚动空白帧（after 目标回到 0；real wheel + R5 probe 均报）', okD ? 'PASS' : 'NOT_MET', JSON.stringify(blankD.map((x) => ({ loaded: x.id, realBlank_before_after: [x.real.before?.median, x.real.after?.median], probeBlank_before_after: [x.probe.before?.median, x.probe.after?.median], maxConsec: [x.consec.before?.median, x.consec.after?.median] }))))
  const gapD = d.map((id) => ({ id, real: cmp(m(RB, id, 'scroll_frame_gap_max_ms'), m(RA, id, 'scroll_frame_gap_max_ms')), probe: cmp(m(RB, id, 'scroll_probe_frame_gap_max_ms'), m(RA, id, 'scroll_probe_frame_gap_max_ms')), lt: cmp(m(RB, id, 'long_task_total_ms'), m(RA, id, 'long_task_total_ms')), script: cmp(m(RB, id, 'trace_script_self_ms'), m(RA, id, 'trace_script_self_ms')), handler: cmp(m(RB, id, 'scroll_handler_self_ms'), m(RA, id, 'scroll_handler_self_ms')) }))
  target('RUNS-SCROLL-1000-REGRESSIONS', 'Runs 1000 LongTask total / frame gap / script self 不再明显回退（baseline=R5 final dist → after=R6 build）', 'INFO', JSON.stringify(gapD.map((x) => ({ loaded: x.id, realMaxGap: [x.real.before?.median, x.real.after?.median], probeMaxGap: [x.probe.before?.median, x.probe.after?.median], ltTotal: [x.lt.before?.median, x.lt.after?.median], traceScript: [x.script.before?.median, x.script.after?.median], scrollHandlerSelf: [x.handler.before?.median, x.handler.after?.median] }))))
  const mobile = mm.map((id) => ({ id, realBlank: [m(RB, id, 'scroll_blank_frames')?.median, m(RA, id, 'scroll_blank_frames')?.median], maxConsec: [m(RB, id, 'scroll_max_consecutive_blank_frames')?.median, m(RA, id, 'scroll_max_consecutive_blank_frames')?.median], gap: [m(RB, id, 'scroll_frame_gap_max_ms')?.median, m(RA, id, 'scroll_frame_gap_max_ms')?.median], handler: [m(RB, id, 'scroll_handler_self_ms')?.median, m(RA, id, 'scroll_handler_self_ms')?.median] }))
  target('RUNS-SCROLL-MOBILE', 'Runs 390×844 移动视口 loaded 1000/5000/10000 真实 wheel/keyboard 滚动（headless，非物理触屏）', 'INFO', JSON.stringify(mobile))
}
target('JOBS-B-INP', 'Jobs B 各交互 INP（n≥20 独立 context 真实 locator 键盘/pointer；owner=pagination-web）', JIA ? 'SEE_OWNER_VERDICT' : 'PENDING_OWNER', JIA ? JSON.stringify({ baseline_file: F.jobsInpB, after_file: F.jobsInpA, after_targets: jobsInp.after?.targets, after_interactions: jobsInp.after?.interactions?.map((x) => ({ id: x.id, n_valid: x.n_valid, summary: x.summary })) }) : 'pagination-web 的 frontend-jobs-inp-round6-{baseline,after}.json 尚未生成；本 compare 不伪造、不重复采样。')
target('RUNS-INP', 'Runs 搜索 INP n≥20（若 perf-trace R6 产物存在；否则引用 R5 最近证据并标未复测）', RIA?.summary?.search_inp_ms ? 'SEE_OWNER' : 'PENDING_OWNER', RIA?.summary?.search_inp_ms ? JSON.stringify({ baseline: RIB?.summary?.search_inp_ms, after: RIA.summary.search_inp_ms, targets: RIA.targets, checks: RIA.checks }) : 'R6 Runs INP 文件不存在（frontend-runs-inp-round6-*）；不伪造。')
target('PIPELINE-SCALE', 'Runs append pipeline 1k/5k/10k/25k × 50/100：incoming 近似线性、existing scan/rebuild/keysCopied/prefix=0（owner=perf-trace）', PIA ? 'SEE_OWNER' : 'PENDING_OWNER', PIA ? `见 ${F.pipelineA}（${statSync(F.pipelineA).size}B）与 compare.pipeline.after；B multi-batch session diag 见 compare.B_runs_multibatch_diag` : 'perf-trace pipeline 产物尚未生成；本 compare 保留 pending，不伪造。')
target('JOBS-A-E2E', 'Jobs A loaded-state 50/100/500/1000/2500+500-child（R6 baseline=R5 final 已虚拟化；after=R6 build）', 'INFO', JSON.stringify({ dom: A_JOBS.map((id) => [id, m(JB, id, 'dom_nodes')?.median, m(JA, id, 'dom_nodes')?.median]), heap: A_JOBS.map((id) => [id, m(JB, id, 'heap_mb')?.median, m(JA, id, 'heap_mb')?.median]) }))

// ---------------- build / environment / method ----------------
const build = {
  baseline_snapshot: RB.build?.baseline_snapshot || JB.build?.baseline_snapshot || null,
  after_jobs: { served: JA.build?.served || null, git_head: JA.git_head, source_state: JA.source_state, source_stable: JA.source_stable, worktree_clean: JA.worktree_clean },
  after_runs: { served: RA.build?.served || null, git_head: RA.git_head, source_state: RA.source_state, source_stable: RA.source_stable, worktree_clean: RA.worktree_clean },
  baseline_jobs: { git_head: JB.git_head, source_state: JB.source_state, source_stable: JB.source_stable }, baseline_runs: { git_head: RB.git_head, source_state: RB.source_state, source_stable: RB.source_stable },
}
const owners = {
  jobs_inp: { available: jobsInp.available, producer: 'pagination-web', baseline_file: jobsInp.baseline_file, after_file: jobsInp.after_file },
  runs_pipeline: { available: pipeline.available, producer: 'perf-trace', baseline_file: pipeline.baseline_file, after_file: pipeline.after_file },
  runs_scroll: { available: !!(SCB || SCA), producer: 'perf-trace', baseline_file: SCB ? F.scrollB : null, after_file: SCA ? F.scrollA : null, baseline_keys: SCB ? Object.keys(SCB) : null, after_keys: SCA ? Object.keys(SCA) : null, baseline: ownerScroll.baseline, after: ownerScroll.after, note: 'scroll handler self / scrollProfileDelta / rendered evaluations 以 perf-trace owner scroll 诊断为准；本 harness trace 的函数名 minified，scroll_handler_self_ms=0 不代表无 handler（仅作 N/A + trace top functions/calls 参考）' },
  runs_inp: { available: runsInp.available, producer: 'perf-trace' },
  notes: 'owner 产物仅在存在时引用；本 compare 不重复采样 Jobs B INP n≥20；Runs pipeline 25k/50/100 以 perf-trace session diagnostics/raw JSON 为准。',
}
const out = {
  schema: 'data2x.frontend-perf-round6-compare/v1', generated_at: nowIso(), suite: 'jobs+runs',
  code_head: RA.git_head || JA.git_head || null,
  files: F, build, owners,
  environment: { jobs: JA.environment, runs: RA.environment },
  method: {
    A: 'R6 A 同工作量 loaded-state：Jobs 50/100/500/1000/2500 loose + 500-child（oversized 单响应 non-contract 夹具，n=5，R5 同法，/api/** 全 mock）；Runs 1000/5000/10000（oversized，desktop 1440×900 n=10，mobile 390×844 n=5；真实 Playwright page.mouse.wheel 指针滚轮 + locator.focus + 键盘 End/Home/PageDown；页内 rAF 监测只作补充并标注开销；另 desktop 每样本附 R5 同款 JS rAF scroll-probe 作同口径对照）。',
    B: 'R6 B：Runs runs-b-multibatch-1000-desktop n=10 / -mobile n=5（mock cursor 100/批×10，真实 locator 点击 load-more ×9，再真实 wheel/keyboard 滚动；desktop 另附 R5 probe）；runs-b-100-flow n=5（search/status/kind/date + real scroll + probe）；runs-b-real n=5（真实 QA 503 → error_state，不作性能对比）；Jobs jobs-b-real-flow n=5（旧 dist static+proxy QA vs after QA）与 jobs-b-mock-flow-2000 n=5（真实 50/页 cursor，load-more/search/status/reset/scroll，wall+C 分段；Jobs B INP n≥20 由 pagination-web owner 提供）。',
    C: 'profiler 注入：input→debounce fire（setTimeout 150–900ms wrap）、fetch start→headers、Response.text body read、JSON.parse、MutationObserver post-parse→first mutation / mutation window（normalize/index+Vue render 合并段）、settle tail、e2e 墙钟；LoAF 增记 renderStart/styleAndLayoutStart/scripts_ms；trace 增拆 layout_self_ms / paint_self_ms / scroll_handler_self_ms+calls；Jobs 首屏逐端点 API；Runs search/status/kind/date 分段。',
    stats: 'median/P75/P95 nearest-rank/max；n<10 的 P95≈max/近 max 仅实验室参考；不是 RUM；n 按场景见各 summary。',
  },
  A: { jobs: { rows: rows.A_jobs, summary: A_JOBS.map((id) => ({ id, load: cmp(m(JB, id, 'load_ms'), m(JA, id, 'load_ms')), dom: cmp(m(JB, id, 'dom_nodes'), m(JA, id, 'dom_nodes')), renderedRows: cmp(m(JB, id, 'renderedRows'), m(JA, id, 'renderedRows')), heap: cmp(m(JB, id, 'heap_mb'), m(JA, id, 'heap_mb')), ltMax: cmp(m(JB, id, 'long_task_max_ms'), m(JA, id, 'long_task_max_ms')) })) }, runs_desktop: { rows: rows.A_runs_desktop, summary: A_RUNS_D }, runs_mobile: { rows: rows.A_runs_mobile, summary: A_RUNS_M } },
  B: { jobs: rows.B_jobs, runs: rows.B_runs, runs_multibatch_diag: bMultiDiag },
  C: { runs_phase_segments: cSeg, jobs_phase_segments: cSegJobs, jobs_first_screen_api_each: cApi },
  pipeline: { ...pipeline, b_multibatch_diag: bMultiDiag },
  jobs_inp: jobsInp, runs_inp: runsInp,
  owners, targets, dispositions,
  regressions: Object.entries({ A_jobs: rows.A_jobs, A_runs_desktop: rows.A_runs_desktop, A_runs_mobile: rows.A_runs_mobile, B_jobs: rows.B_jobs, B_runs: rows.B_runs }).flatMap(([grp, list]) => list.filter((r) => r.delta_median_pct != null && r.delta_median_pct >= 10 && /load_ms|heap_mb|long_task|loaf|scroll_.*gap|scroll_blank|trace_.*self|dom_nodes|search_ms|status_filter_ms|reset_ms|kind_filter_ms|date_filter_ms|append_|inp_ms|event_timing_max_ms/.test(r.metric)).map((r) => ({ group: grp, ...r }))),
}
writeFileSync('docs/audit/frontend-perf-round6-compare.json', JSON.stringify(out, null, 2))

// ---------------- markdown ----------------
const md = []
md.push('# Round6 PERF-FAIR-07 — 公平基准对比 + 12 Round5 regressions disposition')
md.push('')
md.push(`生成时间：${out.generated_at}；由 R6 baseline/after 与 owner 产物（存在时）自动派生；不改证据/产品代码。`)
md.push('')
md.push('## 构建/环境')
md.push(`- code_head(after)：\`${out.code_head}\`；after_jobs head=${JA.git_head} state=${JA.source_state} stable=${JA.source_stable} clean=${JA.worktree_clean} served=\`${JA.build?.served?.index_js_path || ''}\` sha=${String(JA.build?.served?.index_js_sha256 || '').slice(0, 16)}；after_runs head=${RA.git_head} state=${RA.source_state} stable=${RA.source_stable} clean=${RA.worktree_clean} served=\`${RA.build?.served?.index_js_path || ''}\` sha=${String(RA.build?.served?.index_js_sha256 || '').slice(0, 16)}`)
md.push(`- baseline snapshot：\`${RB.build?.baseline_snapshot?.index_chunk || ''}\` sha ${RB.build?.baseline_snapshot?.index_js_sha256 || ''}（r6-baseline-dist = Round5 final dist）；baseline jobs state=${JB.source_state} stable=${JB.source_stable}；baseline runs state=${RB.source_state} stable=${RB.source_stable}`)
md.push(`- 环境：${RA.environment?.browser?.name || ''} ${RA.environment?.browser?.version || ''} · ${RA.environment?.os?.type || ''} ${RA.environment?.os?.release || ''} · ${RA.environment?.cpu?.hardware_concurrency} CPU · ${RA.environment?.total_memory_mb}MB · 1440×900 desktop + 390×844 mobile · DPR=1 · real_gpu=false（SwiftShader 软件渲染）`)
md.push('- A 同工作量加载态；B 真实 mock-cursor 多批/flows；C 分段 profiler（typing/debounce/API headers/body/JSON parse/normalize/index→mutation/layout/paint/settle）。详见 JSON method。')
md.push('')
md.push('## A1. Runs loaded-state 滚动（真实 Playwright wheel+keyboard；desktop 1440×900 n=10；mobile 390×844 n=5）')
md.push('')
md.push('| 场景 | 视口 | baseline→after load | DOM b→a | heap b→a | LongTask max b→a | real scroll: frames | blank b→a (ratio) | maxConsec b→a | gap med/p95/max after | scroll handler self b→a | scroll phase script/layout/paint after | R5 probe: blank b→a; gap max b→a |')
md.push('|---|---|---|---:|---|---:|---:|---:|---|---:|---|---|')
for (const id of A_RUNS) {
  const g = (R, k) => m(R, id, k)?.median
  md.push(`| ${id} | ${id.endsWith('-mobile') ? '390×844' : '1440×900'} | ${fmt(g(RB, 'load_ms'))}→${fmt(g(RA, 'load_ms'))} | ${fmt(g(RB, 'dom_nodes'))}→${fmt(g(RA, 'dom_nodes'))} | ${fmt(g(RB, 'heap_mb'))}→${fmt(g(RA, 'heap_mb'))} | ${fmt(g(RB, 'long_task_max_ms'))}→${fmt(g(RA, 'long_task_max_ms'))} | ${fmt(g(RA, 'scroll_frames'))} | ${fmt(g(RB, 'scroll_blank_frames'))}→${fmt(g(RA, 'scroll_blank_frames'))} (${fmt(g(RA, 'scroll_blank_ratio'), 3)}) | ${fmt(g(RB, 'scroll_max_consecutive_blank_frames'))}→${fmt(g(RA, 'scroll_max_consecutive_blank_frames'))} | ${fmt(g(RA, 'scroll_frame_gap_median_ms'))}/${fmt(g(RA, 'scroll_frame_gap_p95_ms'))}/${fmt(g(RA, 'scroll_frame_gap_max_ms'))} | ${fmt(g(RB, 'scroll_handler_self_ms'))}→${fmt(g(RA, 'scroll_handler_self_ms'))} | ${fmt(g(RA, 'scroll_phase_script_self_ms'))}/${fmt(g(RA, 'scroll_phase_layout_self_ms'))}/${fmt(g(RA, 'scroll_phase_paint_self_ms'))} | ${fmt(g(RB, 'scroll_probe_blank_frames'))}→${fmt(g(RA, 'scroll_probe_blank_frames'))}; ${fmt(g(RB, 'scroll_probe_frame_gap_max_ms'))}→${fmt(g(RA, 'scroll_probe_frame_gap_max_ms'))} |`)
}
md.push('')
md.push('## A2. Jobs loaded-state（R6 baseline=R5 final 已虚拟化；after=R6 build；desktop n=5）')
md.push('')
md.push('| 场景 | load b→a | DOM b→a | renderedRows b→a | heap b→a | LT max b→a | scroll gap b→a / blank b→a |')
md.push('|---|---|---:|---:|---|---:|---|')
for (const id of A_JOBS) { const g = (R, k) => fmt(m(R, id, k)?.median); md.push(`| ${id} | ${g(JB, 'load_ms')}→${g(JA, 'load_ms')} | ${g(JB, 'dom_nodes')}→${g(JA, 'dom_nodes')} | ${g(JB, 'renderedRows')}→${g(JA, 'renderedRows')} | ${g(JB, 'heap_mb')}→${g(JA, 'heap_mb')} | ${g(JB, 'long_task_max_ms')}→${g(JA, 'long_task_max_ms')} | ${g(JB, 'scroll_frame_gap_max_ms')}→${g(JA, 'scroll_frame_gap_max_ms')} / ${g(JB, 'scroll_blank_frames')}→${g(JA, 'scroll_blank_frames')} |`) }
md.push('')
md.push('## B. 端到端（真实 mock-cursor 多批 / flows；wall-clock median ms）')
md.push('')
md.push('| 场景 | 指标 | baseline → after | Δ% |')
md.push('|---|---|---:|---:|')
for (const r of [...rows.B_runs, ...rows.B_jobs]) if (r.metric === 'load_ms' || r.metric === 'search_ms' || r.metric === 'status_filter_ms' || r.metric === 'reset_ms' || r.metric === 'kind_filter_ms' || r.metric === 'date_filter_ms' || r.metric === 'rapid_scroll_ms' || r.metric === 'append_total_ms' || r.metric === 'append_median_ms' || r.metric === 'scroll_blank_frames') md.push(`| ${r.scenario} | ${r.metric} | ${fmt(r.before?.median)} → ${fmt(r.after?.median)} | ${r.delta_median_pct == null ? 'n/a' : r.delta_median_pct + '%'} |`)
md.push('')
md.push('## C. 分段 profiler（median ms；before→after）')
md.push('')
md.push('| 场景 | phase | wall b→a | input→debounce b→a | debounce→API b→a | API headers b→a | body read b→a | JSON parse b→a | post-parse→mutation b→a | mutation window b→a | settle tail b→a |')
md.push('|---|---|---|---|---|---|---|---|---|---|---|')
for (const r of [...cSeg, ...cSegJobs]) { const f = (k) => `${fmt(r[k]?.before)}→${fmt(r[k]?.after)}`; md.push(`| ${r.scenario} | ${r.phase} | ${f('node_wall_ms')} | ${f('input_to_debounce_ms')} | ${f('debounce_to_api_start_ms')} | ${f('api_headers_ms')} | ${f('body_read_ms')} | ${f('json_parse_ms')} | ${f('post_parse_to_first_mutation_ms')} | ${f('mutation_window_ms')} | ${f('last_mutation_to_phase_end_ms')} |`) }
md.push('')
md.push('### Jobs 首屏逐端点 API（headers median ms / body read / bytes；real QA 与 mock-flow 分开）')
md.push('')
md.push('| 场景 | path | baseline headers | after headers | baseline body read | after body read | baseline bytes | after bytes |')
md.push('|---|---|---:|---:|---:|---:|---:|---:|')
for (const r of cApi) md.push(`| ${r.scenario} | ${r.path} | ${fmt(r.before?.headers_ms?.median)} | ${fmt(r.after?.headers_ms?.median)} | ${fmt(r.before?.body_read_ms?.median)} | ${fmt(r.after?.body_read_ms?.median)} | ${fmt(r.before?.bytes?.median, 0)} | ${fmt(r.after?.bytes?.median, 0)} |`)
md.push('')
md.push('## Append pipeline owner 数据（perf-trace）')
md.push('')
md.push(`- pipeline after file：${F.pipelineA}（${exists(F.pipelineA) ? '存在 ' + statSync(F.pipelineA).size + 'B' : '尚未生成'}）；baseline：${F.pipelineB}（${exists(F.pipelineB) ? '存在' : '不存在（旧代码无 session 诊断）'}）。完整原文在 compare.json 的 pipeline 字段；12 disposition/总体见 MD 末。`)
if (PIA) md.push(`- pipeline after keys：${Object.keys(PIA).join(', ')}`)
md.push('')
md.push('### 独立 B mock-cursor 多批（runs-b-multibatch-1000-desktop n=10，100/批×10；session diagnostics after）')
md.push('')
if (bMultiDiag) { md.push('| append | after ms | loaded | renderedRows | pipelineDiagSample(keys) |'); md.push('|---|---:|---:|---:|---|'); for (const a of bMultiDiag.appends) md.push(`| ${a.append} | ${fmt(a.ms)} | ${fmt(a.loaded)} | ${fmt(a.renderedRows)} | ${esc(JSON.stringify(a.session || null).slice(0, 400))} |`) }
md.push('')
md.push('## Jobs B INP owner（pagination-web n≥20；不重复采样）')
md.push('')
if (jobsInp.available) md.push('```json\n' + JSON.stringify({ baseline_file: jobsInp.baseline_file, after_file: jobsInp.after_file, after: jobsInp.after }, null, 1).slice(0, 5500) + '\n```')
else md.push('- 尚未生成 `docs/audit/frontend-jobs-inp-round6-{baseline,after}.json`；compare 标 PENDING_OWNER，不伪造。')
md.push('')
md.push('## Runs INP（如 perf-trace R6 产物）')
md.push('')
if (runsInp.available) md.push('```json\n' + JSON.stringify({ baseline: runsInp.baseline_inp, after: runsInp.after_inp, after_targets: runsInp.after_targets, after_checks: runsInp.after_checks }, null, 1).slice(0, 4000) + '\n```')
else md.push('- 未见 frontend-runs-inp-round6-*；R6 未复测 Runs INP（R5 有 64/176/240ms 记录，但本轮未重采），compare 标 PENDING_OWNER/未复测。')
md.push('')
md.push('## perf-trace owner scroll 诊断（scrollProfileDelta / scroll handler self；若文件存在）')
md.push('')
if (SCB || SCA) md.push('```json\n' + JSON.stringify({ baseline_file: SCB ? F.scrollB : null, after_file: SCA ? F.scrollA : null, baseline: ownerScroll.baseline, after: ownerScroll.after }, null, 1).slice(0, 6500) + '\n```')
else md.push('- `frontend-runs-scroll-round6-{baseline,after}.json` 尚未生成；owner scroll handler self / scrollProfileDelta 待 perf-trace 落盘后补入（本 harness trace 函数名 minified，`scroll_handler_self_ms=0` 仅表示未归因到可读函数名，不代表无 handler；呈现时用 owner 数据 + trace top functions/calls）。')
md.push('')
md.push('## 目标判定')
md.push('')
md.push('| id | 要求 | 结论 | 证据 |')
md.push('|---|---|---|---|')
for (const t of targets) md.push(`| ${t.id} | ${esc(t.title)} | **${t.status}** | ${esc(t.evidence).slice(0, 1800)} |`)
md.push('')
md.push('## 12 条 Round5 regressions 逐项 disposition')
md.push('')
md.push('| # | R5 场景/metric | R5 before→after (Δ%) | R6 baseline→after（方法） | disposition |')
md.push('|---|---|---|---|---|')
for (const d of dispositions) { const r6 = d.r6.map((x) => `${x.id}:${x.k} ${fmt(x.r6.before?.median)}→${fmt(x.r6.after?.median)} (${x.r6.delta_median_pct == null ? 'n/a' : x.r6.delta_median_pct + '%'}) [${x.kind}]`).join('；'); md.push(`| ${d.index} | ${d.scenario_r5} / ${d.metric_r5} | ${fmt(d.r5.before)}→${fmt(d.r5.after)} (${d.r5.delta_pct}%) | ${esc(r6)} | ${d.disposition} |`) }
md.push('')
md.push('（disposition 需逐项 review；见 `frontend-perf-round6-regressions-disposition.{json,md}`）')
md.push('')
md.push('## 自动识别的 R6 baseline→after 回退（median 高 ≥10%；不掩盖）')
md.push('')
if (out.regressions.length) { md.push('| group | scenario | metric | baseline → after | Δ% |'); md.push('|---|---|---|---:|---:|'); for (const r of out.regressions) md.push(`| ${r.group} | ${r.scenario} | ${r.metric} | ${fmt(r.before?.median)} → ${fmt(r.after?.median)} | +${r.delta_median_pct}% |`) } else md.push('- 无（按自动规则）。')
md.push('')
md.push('## Caveats / limitations')
md.push('')
md.push('- A loaded-state 是 oversized non-contract 夹具（Runs 1000/5000/10000；Jobs 50..2500+500-child），只用于相同已加载量的 UI/滚动/sticky/heap 对比，不代表真实 cursor API 性能；25k 追加与 1k/5k/10k/25k×50/100 的 append pipeline 计数引用 perf-trace owner 诊断（session diagnostics/raw JSON）。')
md.push('- R6 关键滚动使用真实 Playwright page.mouse.wheel（指针滚轮）+ locator.focus + 键盘 End/Home/PageDown；rAF 监测器只作补充并包含其开销（baseline/after 同法）；R5 同款 JS rAF probe 作为 desktop 子集同口径对照（scroll_probe_*），不把 probe 绝对帧间隔当真实用户帧。')
md.push('- **scroll handler self**：本 harness 的 CDP trace 函数名为 minified（`l`/`a` 等），无法从函数名可靠筛选 scroll handler；表里 `scroll_handler_self_ms=0` 只是“未归因”，不代表无 handler。真正 scroll handler self 用 perf-trace owner 的 `scrollProfileDelta.scrollHandlerTotalMs` / 诊断字段呈现（见 owner scroll 段）；本 harness 同时保留 trace top functions/calls。')
md.push('- 移动 390×844 headless 不是物理触屏证据；reduced-motion/高刷/真实 GPU 未测（real_gpu=false，SwiftShader）；实验室值非 RUM；n=10 的 P95 仍属小样本（nearest-rank），n=5 的 P95≈max 仅参考。')
md.push('- baseline r6-baseline-dist = Round5 final dist（index-DCm04X3e sha 8715C4F3…）；after = R6 final build；基线/after 各自 static/build hash 见 build；baseline source dirty 因并行修改，after 以最终 clean code_head 为准。')
md.push('- B real QA（Jobs）数据量小、后端/环境状态可变；Runs real QA 503 source-unavailable → error_state 不作性能对比。B mock 100/1000 为确定性合成数据，非真实 Doris/HANA。')
md.push('- 12 dispositions 必须结合 R5 与 R6 不同轮次、不同 build、不同滚动输入方法阅读；R6 probe 列才是与 R5 probe 同口径对照；R6 real-wheel 列为 R6 验收主指标。')
md.push('- owner 产物（pagination-web Jobs INP、perf-trace pipeline/scroll/Runs INP）尚未落盘时 compare 标 PENDING_OWNER，不伪造；待文件到后重跑 compare/补 disposition。')
md.push('- 原始 samples（含 warmup/异常）与 traces 全保留；R6 独立采样未删任何失败/波动样本。')
md.push('')
md.push('## 证据/traces')
md.push('```json'); md.push(JSON.stringify({ files: F, traces: { jobs_baseline: 'docs/audit/frontend-perf-round6-traces/jobs/baseline-*.gz', jobs_after: 'docs/audit/frontend-perf-round6-traces/jobs/after-*.gz', runs_baseline: 'docs/audit/frontend-perf-round6-traces/runs/baseline-*.gz', runs_after: 'docs/audit/frontend-perf-round6-traces/runs/after-*.gz' }, counts: { jobs_baseline: JB.summary?.trace_files, jobs_after: JA.summary?.trace_files, runs_baseline: RB.summary?.trace_files, runs_after: RA.summary?.trace_files } }, null, 2)); md.push('```')
md.push('')
writeFileSync('docs/audit/frontend-perf-round6-compare.md', md.join('\n'))
copyFileSync('docs/audit/frontend-perf-round6-compare.json', 'docs/audit/frontend-perf-round6-comparison.json')
copyFileSync('docs/audit/frontend-perf-round6-compare.md', 'docs/audit/frontend-perf-round6-comparison.md')
// disposition files
writeFileSync('docs/audit/frontend-perf-round6-regressions-disposition.json', JSON.stringify({ schema: 'data2x.frontend-perf-round6-dispositions/v1', generated_at: out.generated_at, code_head: out.code_head, r5_file: F.r5, r6_baseline: { jobs: F.jb, runs: F.rb }, r6_after: { jobs: F.ja, runs: F.ra }, dispositions }, null, 2))
const dmd = ['# Round6 — 12 条 Round5 regressions 逐项 disposition', '', `生成时间：${out.generated_at}；R5 regressions 来自 \`${F.r5}\` 的 12 条 after-better?（实际为 R5 baseline→after 回退）。R6 数据为 baseline=R5 final dist 静态快照、after=R6 final build 的同法独立采样（desktop n=10/5；mobile n=5；R6 real-wheel 为主，R5 probe 为同口径对照）。`, '', '| # | R5 场景/metric | R5 before→after | R6 baseline→after | 方法 | disposition |', '|---|---|---|---|---|---|']
for (const d of dispositions) { for (const x of d.r6) dmd.push(`| ${d.index} | ${d.scenario_r5}/${d.metric_r5} | ${fmt(d.r5.before)}→${fmt(d.r5.after)} (${d.r5.delta_pct}%) | ${x.id}:${x.k} ${fmt(x.r6.before?.median)}→${fmt(x.r6.after?.median)} (${x.r6.delta_median_pct == null ? 'n/a' : x.r6.delta_median_pct + '%'}) | ${x.kind} | ${d.disposition} |`); }
dmd.push('', '说明：disposition 分类与 rationale 待 review 后填入；所有 R5 before/after 与 R6 baseline/after 绝对值/Δ、samples 见对应 JSON。')
writeFileSync('docs/audit/frontend-perf-round6-regressions-disposition.md', dmd.join('\n'))
console.log('wrote R6 compare/comparison + disposition; regressions', out.regressions.length, 'targets', targets.map((t) => t.id + ':' + t.status).join(', '), 'dispositions', dispositions.length)
