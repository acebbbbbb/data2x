#!/usr/bin/env node
/**
 * Round7 PERF-FAIR / R7-06 / R7-07 — compare generator (docs-only output).
 * Reads: R7 Runs INP baseline/after, R7 pipeline baseline/after (8/8 each; baseline merged from same-build R6 after 7 combos + fresh 25k@50),
 *        R7 runs memory/mobile/flow baseline/after (baseline desktop loaded 1k/5k/10k reused same-build R6 after, flagged),
 *        Round6 comparison (12 regressions), disposition config (data/_testtmp; optional).
 * Writes compare/comparison JSON+MD and regressions-disposition JSON+MD. Does not modify evidence/scripts.
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
const rd = (p) => JSON.parse(readFileSync(p, 'utf8'))
const fmt = (v, d = 1) => (v == null ? 'n/a' : typeof v === 'number' ? String(Math.round(v * 10 ** d) / 10 ** d) : String(v))
const pct = (b, a) => (b != null && a != null && b !== 0 ? Math.round(((a - b) / b) * 1000) / 10 : null)
const esc = (s) => String(s).replace(/\|/g, '/').replace(/\n/g, ' ')
const F = {
  inpb: 'docs/audit/frontend-runs-inp-round7-baseline.json', inpa: 'docs/audit/frontend-runs-inp-round7-after.json',
  pipeb: 'docs/audit/frontend-runs-pipeline-round7-baseline.json', pipea: 'docs/audit/frontend-runs-pipeline-round7-after.json',
  runsb: 'docs/audit/frontend-perf-round7-runs-baseline.json', runsa: 'docs/audit/frontend-perf-round7-runs-after.json',
  r6: 'docs/audit/frontend-perf-round6-comparison.json', cfg: 'data/_testtmp/r7-disposition-config.json',
}
const INPB = existsSync(F.inpb) ? rd(F.inpb) : null, INPA = existsSync(F.inpa) ? rd(F.inpa) : null
const PIPEB = existsSync(F.pipeb) ? rd(F.pipeb) : null, PIPEA = existsSync(F.pipea) ? rd(F.pipea) : null
const RUNSB = existsSync(F.runsb) ? rd(F.runsb) : null, RUNSA = existsSync(F.runsa) ? rd(F.runsa) : null
const R6 = existsSync(F.r6) ? rd(F.r6) : null
const CFG = existsSync(F.cfg) ? rd(F.cfg) : {}
function findScenario(R, id) { return (R?.scenarios || []).find((s) => s.id === id) || null }
function mval(R, id, key) { return findScenario(R, id)?.metrics?.[key] || null }
function cmpMetric(B, A, id, key) { const b = mval(B, id, key)?.median ?? null, a = mval(A, id, key)?.median ?? null; return { scenario: id, metric: key, before: b, after: a, delta_abs: b != null && a != null ? Math.round((a - b) * 10) / 10 : null, delta_pct: pct(b, a) } }
const INP_IDS = ['search', 'status-filter', 'reset', 'load-more', 'rapid-repeated-input']
function inpTable() {
  const out = []
  for (const id of INP_IDS) {
    const b = INPA ? null : (INPB?.interactions || []).find((x) => x.id === id) || null
    const bb = (INPB?.interactions || []).find((x) => x.id === id) || null
    const aa = (INPA?.interactions || []).find((x) => x.id === id) || null
    out.push({ id, before: bb || b, after: aa })
  }
  return out
}
const inp = inpTable()
function sm(x) { return x?.summary || {} }
const inpRows = inp.map(({ id, before, after }) => ({ id, baseline: before ? { n_valid: before.n_valid, n_requested: before.n_requested, verdict: before.verdict, inp_median_ms: sm(before).inp_proxy_ms?.median, inp_p95_ms: sm(before).inp_proxy_ms?.p95, inp_max_ms: sm(before).inp_proxy_ms?.max, oninp_median_ms: sm(before).web_vitals_oninp_ms?.median, oninp_p95_ms: sm(before).web_vitals_oninp_ms?.p95, e2e_median_ms: sm(before).e2e_wall_ms?.median, input_delay_ms: sm(before).input_delay_ms?.median, processing_ms: sm(before).processing_ms?.median, presentation_ms: sm(before).presentation_ms?.median, debounce_ms: sm(before).pre_api_or_debounce_ms?.median, api_wait_ms: sm(before).api_wait_ms?.median, longtask_max_ms: sm(before).long_task_max_ms?.max, longtask_total_ms: sm(before).long_task_total_ms?.median, loaf_max_ms: sm(before).loaf_max_ms?.max, checks: before.checks, reasons: before.reasons, interaction_id_coverage: before.coverage?.interaction_id_coverage } : null, after: after ? { n_valid: after.n_valid, n_requested: after.n_requested, verdict: after.verdict, inp_median_ms: sm(after).inp_proxy_ms?.median, inp_p95_ms: sm(after).inp_proxy_ms?.p95, inp_max_ms: sm(after).inp_proxy_ms?.max, oninp_median_ms: sm(after).web_vitals_oninp_ms?.median, oninp_p95_ms: sm(after).web_vitals_oninp_ms?.p95, e2e_median_ms: sm(after).e2e_wall_ms?.median, input_delay_ms: sm(after).input_delay_ms?.median, processing_ms: sm(after).processing_ms?.median, presentation_ms: sm(after).presentation_ms?.median, debounce_ms: sm(after).pre_api_or_debounce_ms?.median, api_wait_ms: sm(after).api_wait_ms?.median, longtask_max_ms: sm(after).long_task_max_ms?.max, longtask_total_ms: sm(after).long_task_total_ms?.median, loaf_max_ms: sm(after).loaf_max_ms?.max, checks: after.checks, reasons: after.reasons, interaction_id_coverage: after.coverage?.interaction_id_coverage } : null }))
const inpPass = inpRows.filter((r) => r.after?.verdict === 'PASS').length
const inpAllPass = !!INPA && inpRows.length === 5 && inpPass === 5

// pipeline 8/8
const PIPE_IDS = ['runs-pipeline-1000-p50', 'runs-pipeline-1000-p100', 'runs-pipeline-5000-p50', 'runs-pipeline-5000-p100', 'runs-pipeline-10000-p50', 'runs-pipeline-10000-p100', 'runs-pipeline-25000-p50', 'runs-pipeline-25000-p100']
function pipeRow(R, id) {
  const s = findScenario(R, id); if (!s) return null; const m = s.metrics || {}
  return { id, loaded: s.loadedTarget, pageSize: s.pageSize, batches: s.batchesCompleted ?? s.batches?.length, batchesPlanned: s.batchesPlanned, checks: s.checks ? { total: s.checks.length, passed: s.checks.filter((c) => c.pass).length, failed: s.checks.filter((c) => !c.pass).map((c) => c.id) } : null, supported: s.diagnosticsSupported ?? null, rowEntriesCreated: m.rowEntriesCreated ?? null, incomingRowsAdded: m.incomingRowsAdded ?? null, groupEntriesCreated: m.groupEntriesCreated ?? null, maxExistingHistoryItemsScanned: m.maxExistingHistoryItemsScanned ?? null, maxExistingEntriesScanned: m.maxExistingEntriesScanned ?? null, maxExistingRowViewsRebuilt: m.maxExistingRowViewsRebuilt ?? null, maxExistingKeysCopied: m.maxExistingKeysCopied ?? null, maxPrefixComparisons: m.maxPrefixComparisons ?? null, fallbackCount: m.fallbackCount ?? null, appendJsMs: m.appendDurationMs ? { median: m.appendDurationMs.median, p95: m.appendDurationMs.p95, max: m.appendDurationMs.max, total: m.appendDurationMs.total } : null, appendWallMs: m.appendWallMs ? { median: m.appendWallMs.median, p95: m.appendWallMs.p95, max: m.appendWallMs.max, total: m.appendWallMs.total } : null, finalHeapMB: m.finalHeapMB ?? null, finalDomRows: m.finalDomRows ?? null, finalDomNodes: m.finalDomNodes ?? null, tree: m.tree || null, memory: m.memory || null, reused_same_build_baseline: s.reused_same_build_baseline || false, source: s.reused_source || null }
}
const pipeRows = PIPE_IDS.map((id) => ({ id, baseline: pipeRow(PIPEB, id), after: pipeRow(PIPEA, id) }))
const pipeMissingB = pipeRows.filter((r) => !r.baseline).map((r) => r.id), pipeMissingA = pipeRows.filter((r) => !r.after).map((r) => r.id)
const pipeAfterChecksFail = pipeRows.filter((r) => r.after && r.after.checks && (r.after.checks.failed.length || r.after.checks.passed !== r.after.checks.total)).map((r) => r.id)
const pipeAfterZero = pipeRows.filter((r) => r.after).every((r) => [r.after.maxExistingHistoryItemsScanned, r.after.maxExistingEntriesScanned, r.after.maxExistingRowViewsRebuilt, r.after.maxExistingKeysCopied, r.after.maxPrefixComparisons, r.after.fallbackCount].every((v) => v === 0))
const pipePass = !!PIPEA && !!PIPEB && !pipeMissingA.length && !pipeMissingB.length && !pipeAfterChecksFail.length && pipeAfterZero
const pipeAgg = (R) => { const rs = PIPE_IDS.map((id) => pipeRow(R, id)).filter(Boolean); if (!rs.length) return null; return { scenarios: rs.length, batches: rs.reduce((n, r) => n + (r.batches || 0), 0), incomingRows: rs.reduce((n, r) => n + (r.incomingRowsAdded || 0), 0), rowEntriesCreated: rs.reduce((n, r) => n + (r.rowEntriesCreated || 0), 0), groupEntriesCreated: rs.reduce((n, r) => n + (r.groupEntriesCreated || 0), 0), jsTotalMs: Math.round(rs.reduce((n, r) => n + (r.appendJsMs?.total || 0), 0) * 10) / 10, checksPassed: rs.reduce((n, r) => n + (r.checks?.passed || 0), 0), checksTotal: rs.reduce((n, r) => n + (r.checks?.total || 0), 0) } }
const pipeAggB = pipeAgg(PIPEB), pipeAggA = pipeAgg(PIPEA)

// runs scenarios
const LOADED_D = ['runs-a-loaded-1000-desktop', 'runs-a-loaded-5000-desktop', 'runs-a-loaded-10000-desktop']
const LOADED_M = ['runs-a-loaded-1000-mobile', 'runs-a-loaded-5000-mobile', 'runs-a-loaded-10000-mobile']
const MEM_IDS = [...LOADED_D, ...LOADED_M, 'runs-a-loaded-25000-desktop', 'runs-a-loaded-25000-mobile']
const FLOW_IDS = ['runs-b-flow-1000-desktop', 'runs-b-flow-1000-mobile']
const SCROLL_KEYS = ['load_ms', 'heap_after_load_mb', 'heap_after_scroll_mb', 'scroll_blank_frames', 'scroll_blank_ratio', 'scroll_max_consecutive_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_frame_gap_median_ms', 'scroll_frame_gap_p95_ms', 'scroll_frame_gap_max_ms', 'scroll_wheel_steps', 'scroll_max_rendered_rows', 'scroll_max_visible_rows', 'scroll_max_dom_nodes', 'scroll_probe_blank_frames', 'scroll_probe_frame_gap_max_ms', 'trace_long_task_max_ms', 'trace_long_task_total_ms', 'trace_script_self_ms', 'trace_style_layout_self_ms']
const FLOW_KEYS = ['load_ms', 'load_more_ms', 'scroll_ms', 'expand_ms', 'rapid_reverse_ms', 'filter_ms', 'reset_ms', 'heap_after_load_mb', 'heap_after_load_more_mb', 'heap_after_scroll_mb', 'heap_after_expand_mb', 'heap_after_reverse_mb', 'heap_after_flow_mb', 'dom_after_load_nodes', 'dom_after_flow_nodes', 'scroll_blank_frames', 'scroll_max_consecutive_blank_frames', 'scroll_frame_gap_p95_ms', 'scroll_frame_gap_max_ms', 'trace_long_task_total_ms', 'trace_script_self_ms']
function memOf(R, id) {
  const s = findScenario(R, id); if (!s) return null
  const rep = s.memory_sample_median_rep || {}
  const a = rep.after_load || null, b = rep.after_scroll || null, c = rep.after_flow || null
  const pick = (x) => x ? { heapMB: x.heapMB, domNodes: x.domNodes, domRows: x.domRows, loadedCount: x.loadedCount, entriesCount: x.entriesCount, groupCount: x.groupCount, measuredKeyCount: x.measuredKeyCount, rowViews: x.rowViews, rowViewsAllocated: x.rowViewsAllocated, rowViewCount: x.rowViewCount, mapSizes: x.mapSizes, offsetDiag: x.offsetDiag, scrollProfile: x.scrollProfile, session: x.session } : null
  return { after_load: pick(a), after_scroll: pick(b), after_flow: pick(c), reused: s.reused_same_build_baseline || false, reused_source: s.reused_source || null, metrics: s.metrics || {}, n: s.measured_runs_ok ?? null }
}
const memRows = MEM_IDS.map((id) => ({ id, baseline: memOf(RUNSB, id), after: memOf(RUNSA, id) }))
const scrollRows = [...LOADED_D, ...LOADED_M].flatMap((id) => SCROLL_KEYS.map((k) => cmpMetric(RUNSB, RUNSA, id, k)).filter((x) => x.before != null || x.after != null))
const flowRows = FLOW_IDS.flatMap((id) => FLOW_KEYS.map((k) => cmpMetric(RUNSB, RUNSA, id, k)).filter((x) => x.before != null || x.after != null))
const flowInfo = FLOW_IDS.map((id) => { const bs = findScenario(RUNSB, id), as = findScenario(RUNSA, id); return { id, baseline: bs ? { expand: bs.samples?.find((s) => s.measured)?.flow?.expand || null, load_more: bs.samples?.find((s) => s.measured)?.flow?.load_more || null, filter_reset: bs.samples?.find((s) => s.measured)?.flow?.filter_reset || null } : null, after: as ? { expand: as.samples?.find((s) => s.measured)?.flow?.expand || null, load_more: as.samples?.find((s) => s.measured)?.flow?.load_more || null, filter_reset: as.samples?.find((s) => s.measured)?.flow?.filter_reset || null } : null } })

// 12 Round6 regressions (from R6 comparison regressions) -> R7 mappings
const R6_REGS = R6 ? (R6.regressions || []) : []
function r7Map(reg) {
  const s = reg.scenario, k = reg.metric; const out = []
  if (s === 'jobs-a-loose-50' || s === 'jobs-b-real-flow') return out // Jobs owner not rerun in R7
  if (s === 'runs-a-loaded-1000') {
    const id = 'runs-a-loaded-1000-desktop'
    if (k === 'load_ms') out.push({ id, k, kind: 'R7 real-wheel loaded', note: 'baseline desktop loaded reused same-build R6 after' })
    if (k === 'long_task_total_ms') out.push({ id, k: 'trace_long_task_total_ms', kind: 'R7 trace total (same-method; R6 renamed)' })
    if (k === 'scroll_frame_gap_max_ms') { out.push({ id, k: 'scroll_frame_gap_max_ms', kind: 'R7 real-wheel max gap' }); out.push({ id, k: 'scroll_probe_frame_gap_max_ms', kind: 'R7 desktop-1000 R5 probe subset' }) }
    if (k === 'trace_script_self_ms') out.push({ id, k, kind: 'R7 trace whole' })
  }
  if (s === 'runs-a-loaded-5000' && k === 'scroll_blank_frames') { const id = 'runs-a-loaded-5000-desktop'; out.push({ id, k: 'scroll_blank_frames', kind: 'R7 real-wheel' }); out.push({ id, k: 'scroll_probe_blank_frames', kind: 'R7 probe (desktop 5000 only if present; else N/A)' }) }
  if (s === 'runs-a-loaded-10000') { const id = 'runs-a-loaded-10000-desktop'; if (k === 'heap_mb') out.push({ id, k: 'heap_after_scroll_mb', kind: 'R7 heap after scroll' }); if (k === 'scroll_blank_frames') { out.push({ id, k: 'scroll_blank_frames', kind: 'R7 real-wheel' }); out.push({ id, k: 'scroll_probe_blank_frames', kind: 'R7 probe subset' }) } }
  if (s === 'runs-b-100-flow' && k === 'scroll_blank_frames') { const id = 'runs-b-flow-1000-desktop'; out.push({ id, k: 'scroll_blank_frames', kind: 'R7 flow real-wheel' }) }
  if (s === 'runs-b-1000-multibatch' && k === 'scroll_blank_frames') { const id = 'runs-b-flow-1000-desktop'; out.push({ id, k: 'scroll_blank_frames', kind: 'R7 flow real-wheel' }) }
  return out
}
const dispositions = R6_REGS.map((reg, i) => {
  const maps = r7Map(reg).map((mp) => { const b = mval(RUNSB, mp.id, mp.k)?.median ?? null, a = mval(RUNSA, mp.id, mp.k)?.median ?? null; return { ...mp, baseline: b, after: a, delta_abs: b != null && a != null ? Math.round((a - b) * 10) / 10 : null, delta_pct: pct(b, a), baseline_n: mval(RUNSB, mp.id, mp.k)?.n ?? null, after_n: mval(RUNSA, mp.id, mp.k)?.n ?? null } })
  return { index: i + 1, scenario_r6: reg.scenario, metric_r6: reg.metric, r6: { before: reg.before?.median ?? null, after: reg.after?.median ?? null, delta_abs: reg.delta_median_abs ?? null, delta_pct: reg.delta_median_pct, before_p95: reg.before?.p95 ?? null, after_p95: reg.after?.p95 ?? null }, r7: maps, disposition: 'PENDING_REVIEW', rationale: '', attempts: 'R6: n=5; R7: baseline/after per maps (loaded desktop n=10, mobile n=10, flow n=10; 25k n=2); single quiet attempt; see compare method/environment.' }
})
if (CFG.dispositions) for (const c of CFG.dispositions) { const d = dispositions[c.index - 1]; if (d) { d.disposition = c.disposition; d.rationale = c.rationale; d.attempts = c.attempts || d.attempts } }

// auto R7 regressions
const autoRegs = []
for (const [id, k] of [...LOADED_D, ...LOADED_M].flatMap((id) => SCROLL_KEYS.concat(['trace_long_task_max_ms', 'trace_long_task_total_ms']).map((k) => [id, k]))) { const r = cmpMetric(RUNSB, RUNSA, id, k); if (r.delta_pct != null && r.delta_pct >= 10 && /load_ms|heap_|long_task|trace_script|style_layout|scroll_.*gap|scroll_blank|dom_/.test(k)) autoRegs.push({ group: 'loaded', ...r }) }
for (const [id, k] of FLOW_IDS.flatMap((id) => FLOW_KEYS.map((k) => [id, k]))) { const r = cmpMetric(RUNSB, RUNSA, id, k); if (r.delta_pct != null && r.delta_pct >= 10) autoRegs.push({ group: 'flow', ...r }) }
for (const [id, k] of MEM_IDS.flatMap((id) => ['heap_after_load_mb', 'heap_after_scroll_mb', 'dom_after_load_nodes'].map((k) => [id, k]))) { const r = cmpMetric(RUNSB, RUNSA, id, k); if (r.delta_pct != null && r.delta_pct >= 10) autoRegs.push({ group: 'memory', ...r }) }
const uniqRegs = []; const seen = new Set(); for (const r of autoRegs) { const k = r.scenario + '|' + r.metric; if (!seen.has(k)) { seen.add(k); uniqRegs.push(r) } }

// targets
const targets = []
const T = (id, title, status, evidence) => targets.push({ id, title, status, evidence })
T('RUNS-INP', 'Runs 5 类关键交互 INP（本轮 n=20 measured + warmup1 独立 context；真实 pointer/keyboard；每项 n_valid≥20、median≤200、P95≤500、LongTask≤200）', !INPA ? 'PENDING' : (inpAllPass ? 'PASS' : 'NOT_MET'), JSON.stringify(inpRows.map((r) => ({ id: r.id, baseline: r.baseline ? { n_valid: r.baseline.n_valid, med: r.baseline.inp_median_ms, p95: r.baseline.inp_p95_ms, lt: r.baseline.longtask_max_ms, verdict: r.baseline.verdict } : null, after: r.after ? { n_valid: r.after.n_valid, med: r.after.inp_median_ms, p95: r.after.inp_p95_ms, lt: r.after.longtask_max_ms, verdict: r.after.verdict, reasons: r.after.reasons } : null }))))
T('PIPELINE-8-8', 'Runs append pipeline 8/8 combos（1k/5k/10k/25k × 50/100 完整 browser；真实 pointer click；existing*/copied/prefix/fallback=0；tree counts；耗时/heap/DOM）', pipePass ? 'PASS' : 'NOT_MET', JSON.stringify({ baseline_missing: pipeMissingB, after_missing: pipeMissingA, after_checks_failed: pipeAfterChecksFail, after_all_zero: pipeAfterZero, baseline: pipeAggB, after: pipeAggA, coverage: 'baseline merged: R6 after same-build 7/8 (BDKH8P8M) + fresh R7 baseline 25k@50; after: fresh R7 8/8' }))
T('RUNS-MEMORY', 'Runs memory breakdown 1k/5k/10k/25k（heap、measuredKeyCount、entries、rowViews、Map sizes、DOM；desktop+mobile；baseline reused reused_same_build_baseline where flagged）', 'INFO', JSON.stringify(memRows.map((r) => ({ id: r.id, baseline: r.baseline ? { heap: r.baseline.after_load?.heapMB, entries: r.baseline.after_load?.entriesCount, measuredKeyCount: r.baseline.after_load?.measuredKeyCount, rowViews: r.baseline.after_load?.rowViews ?? null, mapSizes: r.baseline.after_load?.mapSizes ?? null, dom: r.baseline.after_load?.domNodes, reused: r.baseline.reused } : null, after: r.after ? { heap: r.after.after_load?.heapMB, entries: r.after.after_load?.entriesCount, measuredKeyCount: r.after.after_load?.measuredKeyCount, rowViews: r.after.after_load?.rowViews ?? null, rowViewsAllocated: r.after.after_load?.rowViewsAllocated ?? null, mapSizes: r.after.after_load?.mapSizes ?? null, dom: r.after.after_load?.domNodes, treeCumulative: r.after.after_load?.offsetDiag?.cumulative ?? null } : null }))))
T('RUNS-MOBILE-SCROLL', '390×844 mobile loaded 1k/5k/10k/25k 首次加载/真实 wheel+keyboard 滚动/内存（n=10 loaded；25k n=2；headless 非物理触屏）', 'INFO', '见 compare.runs_mobile 与 auto regressions；real-wheel 与旧 probe 分列；R7 baseline/after mobile 本轮新采')
T('RUNS-FLOW', 'B flow：100→load-more 200→real scroll→expand/collapse→rapid reverse wheel→status filter→reset（desktop n=10 + mobile n=10；real pointer/keyboard）', 'INFO', JSON.stringify({ phases: flowRows.filter((r) => /_ms$/.test(r.metric)).map((r) => ({ id: r.scenario, k: r.metric, before: r.before, after: r.after, delta_pct: r.delta_pct })), info: flowInfo }))
T('R6-12-DISPOSITION', 'Round6 12 regressions 逐项 disposition（Jobs 3 条标 R7 perf-jank 未复测/Jobs owner 另行 INP）', 'INFO', '见 compare.dispositions 与 frontend-perf-round7-regressions-disposition.*')
if (CFG.targetOverrides) for (const [id, v] of Object.entries(CFG.targetOverrides)) { const t = targets.find((x) => x.id === id); if (t) { t.status = v.status; if (v.evidence) t.evidence = v.evidence } }

const out = {
  schema: 'data2x.frontend-perf-round7-compare/v1', generated_at: new Date().toISOString(),
  code_head: RUNSA?.git_head || INPA?.git_head || PIPEA?.git_head || null,
  files: F,
  build: { before: { baseline: 'r7-baseline-dist = BDKH8P8M (E08DCDEB…); same build as R6 after 04e9ced', served: RUNSB?.served_frontend || null, source_state: RUNSB?.source_state ?? null, source_stable: RUNSB?.source_stable ?? null }, after: { served: RUNSA?.served_frontend || INPA?.served_frontend || null, git_head: RUNSA?.git_head ?? INPA?.git_head ?? null, source_state: RUNSA?.source_state ?? null, source_stable: RUNSA?.source_stable ?? null, worktree_clean: RUNSA?.worktree_clean ?? null } },
  baseline_reuse: { runs_desktop_loaded: 'R7 baseline desktop loaded 1000/5000/10000 = reused same-build R6 after JSON (BDKH8P8M, same real-wheel method, n=10); marked reused_same_build_baseline in R7 runs baseline scenarios; mobile/flow/25k/Runs INP freshly sampled in R7.', pipeline: 'R7 baseline pipeline = R6 after same-build 7/8 combos (BDKH8P8M) + fresh R7 baseline 25k@50; R7 after fresh 8/8.' },
  environment: RUNSA?.environment || null,
  method: { runs_inp: INPA?.method || null, pipeline: 'R7 pipeline: real locator click .hmore; 8/8 combos; tree/memory counters from snapshot.offsetDiag / snapshot.memoryDiag (R7 after); baseline old dist lacks R7 tree/memory fields -> N/A (not 0).', runs_fair: RUNSA?.method || null },
  runs_inp: { baseline_file: F.inpb, after_file: F.inpa, rows: inpRows, targets: INPA?.targets || null, summary: { before: INPB?.summary || null, after: INPA?.summary || null }, checks: { before: INPB?.checks || null, after: INPA?.checks || null }, after_source: INPA ? { git_head: INPA.git_head, source_state: INPA.source_state, source_stable: INPA.source_stable, served: INPA.served_frontend } : null },
  runs_pipeline: { baseline_file: F.pipeb, after_file: F.pipea, rows: pipeRows, agg_baseline: pipeAggB, agg_after: pipeAggA, missing_baseline: pipeMissingB, missing_after: pipeMissingA, checks_failed_after: pipeAfterChecksFail, zero_after: pipeAfterZero },
  runs_memory: { rows: memRows },
  runs_scroll: { rows: scrollRows, loaded_desktop: LOADED_D, loaded_mobile: LOADED_M },
  runs_flow: { rows: flowRows, info: flowInfo },
  dispositions, targets,
  auto_regressions: uniqRegs,
}
writeFileSync('docs/audit/frontend-perf-round7-compare.json', JSON.stringify(out, null, 2))

// ---------- MD ----------
const md = []
md.push('# Round7 — Runs 关键交互 INP、pipeline 8/8、memory/mobile/flow 与 R6 12 dispos')
md.push('')
md.push(`生成：${out.generated_at}；docs-only compare（不改证据/产品/scripts）。code_head(after)=${out.code_head}。`)
md.push('')
md.push('## 构建 / 复用口径')
md.push(`- baseline r7-baseline-dist = BDKH8P8M（E08DCDEB…；= R6 after 04e9ced build）；after = ${out.build.after.served?.index_name || 'n/a'} ${String(out.build.after.served?.index_sha256 || '').slice(0, 16)} head=${out.build.after.git_head} state=${out.build.after.source_state} stable=${out.build.after.source_stable} clean=${out.build.after.worktree_clean}`)
md.push('- **reused_same_build_baseline**：R7 baseline 桌面 loaded 1000/5000/10000 复用 R6 after（同 build BDKH8P8M、同 real-wheel 法、n=10；非本轮新采）；mobile/flow/25k/Runs INP baseline 本轮新采；pipeline baseline = R6 after 同 build 7/8 combos + 本轮新采 baseline 25k@50。R6 baseline/after 证据未覆盖。')
md.push('')
md.push('## 1. Runs 关键交互 INP（本轮 n=20 measured + warmup1；desktop 1440×900；真实 pointer/keyboard；独立 context；trace=all）')
md.push('')
md.push('| interaction | baseline n_valid | baseline med/P95/max | baseline onINP med/P95 | baseline e2e | baseline LTmax | after n_valid | after med/P95/max | after onINP med/P95 | after e2e | after LTmax | after verdict |')
md.push('|---|---:|---|---|---|---:|---:|---|---|---|---:|---|')
for (const r of inpRows) { const f = (x) => x ? `${fmt(x.inp_median_ms)}/${fmt(x.inp_p95_ms)}/${fmt(x.inp_max_ms)}` : 'n/a'; const on = (x) => x ? `${fmt(x.oninp_median_ms)}/${fmt(x.oninp_p95_ms)}` : 'n/a'; md.push(`| ${r.id} | ${r.baseline?.n_valid ?? 'n/a'} | ${f(r.baseline)} | ${on(r.baseline)} | ${fmt(r.baseline?.e2e_median_ms)} | ${fmt(r.baseline?.longtask_max_ms)} | ${r.after?.n_valid ?? 'n/a'} | ${f(r.after)} | ${on(r.after)} | ${fmt(r.after?.e2e_median_ms)} | ${fmt(r.after?.longtask_max_ms)} | **${r.after?.verdict || 'n/a'}** |`) }
md.push('')
md.push('### 分解（after；median；EventTiming worst interaction 最大事件字段；e2e/typing/debounce/apiWait 分开）')
md.push('')
md.push('| interaction | inputDelay | processing | presentation | debounce | apiWait | e2e wall | typing | LongTask total | LoAF max | n_valid/requested | interactionId coverage | reasons |')
md.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|')
for (const r of inpRows) { const a = r.after; if (!a) continue; md.push(`| ${r.id} | ${fmt(a.input_delay_ms)} | ${fmt(a.processing_ms)} | ${fmt(a.presentation_ms)} | ${fmt(a.debounce_ms)} | ${fmt(a.api_wait_ms)} | ${fmt(a.e2e_median_ms)} | ${fmt(a.typing_ms)} | ${fmt(a.longtask_total_ms)} | ${fmt(a.loaf_max_ms)} | ${a.n_valid}/${a.n_requested} | ${a.interaction_id_coverage ?? 'n/a'} | ${esc((a.reasons || []).join(',') || '-')} |`) }
md.push('')
md.push(`- RUNS-INP 总判定：**${inpAllPass ? 'PASS' : (INPA ? 'NOT_MET' : 'PENDING')}**（${inpPass}/5 交互 PASS；每交互独立 n_valid≥20、median≤200、P95≤500、LTmax≤200；未达/无效如实 NOT_MET，不包装）。`)
md.push('')
md.push('## 2. Runs append pipeline 8/8（真实 locator click；after 新 tree/memory 诊断；baseline=同 build R6 after 7/8 + 新 25k@50）')
md.push('')
md.push('| combo | batches b→a | existing hist/entries/rowviews after | copied/prefix/fallback after | rowEntriesCreated b→a | incomingRows b→a | JS append med b→a ms | wall med b→a ms | treeVisited/Updated/aggUpdates after | offsetSuffixRecomputed/heightBatches after | heap b→a MB | DOM b→a | checks a |')
md.push('|---|---:|---|---|---|---:|---:|---:|---:|---|---|---:|---|---|')
for (const r of pipeRows) { const b = r.baseline, a = r.after; md.push(`| ${r.id} | ${b?.batches ?? 'n/a'}→${a?.batches ?? 'n/a'} | ${a ? `${a.maxExistingHistoryItemsScanned}/${a.maxExistingEntriesScanned}/${a.maxExistingRowViewsRebuilt}` : 'n/a'} | ${a ? `${a.maxExistingKeysCopied}/${a.maxPrefixComparisons}/${a.fallbackCount}` : 'n/a'} | ${fmt(b?.rowEntriesCreated, 0)}→${fmt(a?.rowEntriesCreated, 0)} | ${fmt(b?.incomingRowsAdded, 0)}→${fmt(a?.incomingRowsAdded, 0)} | ${fmt(b?.appendJsMs?.median)}→${fmt(a?.appendJsMs?.median)} | ${fmt(b?.appendWallMs?.median)}→${fmt(a?.appendWallMs?.median)} | ${a?.tree ? `${fmt(a.tree.treeNodesVisited, 0)}/${fmt(a.tree.treeNodesUpdated, 0)}/${fmt(a.tree.aggregateUpdates, 0)}` : 'N/A (baseline old)'} | ${a?.tree ? `${fmt(a.tree.offsetSuffixRecomputed, 0)}/${fmt(a.tree.heightBatches, 0)}` : 'N/A'} | ${fmt(b?.finalHeapMB)}→${fmt(a?.finalHeapMB)} | ${fmt(b?.finalDomRows, 0)}/${fmt(b?.finalDomNodes, 0)}→${fmt(a?.finalDomRows, 0)}/${fmt(a?.finalDomNodes, 0)} | ${a?.checks ? `${a.checks.passed}/${a.checks.total}${a.checks.failed.length ? ' FAIL ' + a.checks.failed.join(',') : ''}` : 'n/a'} |`) }
md.push('')
md.push(`- 覆盖：baseline missing=${pipeMissingB.join(',') || 'none'}；after missing=${pipeMissingA.join(',') || 'none'}；after checks failed=${pipeAfterChecksFail.join(',') || 'none'}；after all existing/copied/prefix/fallback zero=${pipeAfterZero}。**PIPELINE-8-8 = ${pipePass ? 'PASS' : 'NOT_MET'}**。`)
md.push(`- 聚合 baseline：${JSON.stringify(pipeAggB)}；after：${JSON.stringify(pipeAggA)}。tree/memory 字段仅 R7 after 有；baseline 旧 dist 无→N/A（不冒充旧 offsetsComputed）。`)
md.push('')
md.push('## 3. Memory 拆解（1k/5k/10k/25k；after_load 中位代表样本；heap/entries/rowViews/mapSizes/measuredKeyCount/DOM；full mapSizes/offsetDiag 见 JSON）')
md.push('')
md.push('| scenario | heap MB b→a | entries b→a | rowViews b→a | measuredKeyCount b→a | mapSizes after (rowEntryIndex/localRowEntryIndex/itemEls/observed/session*) | DOM b→a | baseline reuse |')
md.push('|---|---:|---:|---:|---:|---|---:|---|')
for (const r of memRows) { const b = r.baseline?.after_load, a = r.after?.after_load; md.push(`| ${r.id} | ${fmt(b?.heapMB)}→${fmt(a?.heapMB)} | ${fmt(b?.entriesCount, 0)}→${fmt(a?.entriesCount, 0)} | ${fmt(b?.rowViews ?? null, 0)}→${fmt(a?.rowViews ?? a?.rowViewCount ?? null, 0)} | ${fmt(b?.measuredKeyCount, 0)}→${fmt(a?.measuredKeyCount, 0)} | ${a?.mapSizes ? esc(JSON.stringify(a.mapSizes)) : 'N/A (old dist)'} | ${fmt(b?.domNodes, 0)}→${fmt(a?.domNodes, 0)} | ${r.baseline?.reused ? 'reused_same_build_baseline (R6 after)' : 'fresh'} |`) }
md.push('')
md.push('## 4. Mobile / desktop loaded scroll（real wheel+keyboard；n=10；blank/gap/LT/script/heap）')
md.push('')
md.push('| scenario | load ms b→a | heap after load b→a | heap after scroll b→a | real blank b→a | maxConsec b→a | gap med/P95/max after | LT total b→a | trace script b→a | probe blank b→a |')
md.push('|---|---:|---:|---:|---:|---:|---|---:|---:|---:|')
for (const id of [...LOADED_D, ...LOADED_M]) { const g = (k) => { const b = mval(RUNSB, id, k)?.median ?? null, a = mval(RUNSA, id, k)?.median ?? null; return `${fmt(b)}→${fmt(a)}` }; md.push(`| ${id} | ${g('load_ms')} | ${g('heap_after_load_mb')} | ${g('heap_after_scroll_mb')} | ${g('scroll_blank_frames')} | ${g('scroll_max_consecutive_blank_frames')} | ${fmt(mval(RUNSA, id, 'scroll_frame_gap_median_ms')?.median)}/${fmt(mval(RUNSA, id, 'scroll_frame_gap_p95_ms')?.median)}/${fmt(mval(RUNSA, id, 'scroll_frame_gap_max_ms')?.median)} | ${g('trace_long_task_total_ms')} | ${g('trace_script_self_ms')} | ${g('scroll_probe_blank_frames')} |`) }
md.push('')
md.push('## 5. Flow（100→load-more 200→scroll→expand/collapse→rapid reverse→status filter→reset；desktop+mobile n=10）')
md.push('')
md.push('| scenario | load_more ms b→a | scroll ms b→a | expand ms b→a | rapid_reverse ms b→a | filter ms b→a | reset ms b→a | heap after load→flow b→a | real blank b→a | LT total b→a | script b→a |')
md.push('|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|')
for (const id of FLOW_IDS) { const g = (k) => { const b = mval(RUNSB, id, k)?.median ?? null, a = mval(RUNSA, id, k)?.median ?? null; return `${fmt(b)}→${fmt(a)}` }; md.push(`| ${id} | ${g('load_more_ms')} | ${g('scroll_ms')} | ${g('expand_ms')} | ${g('rapid_reverse_ms')} | ${g('filter_ms')} | ${g('reset_ms')} | ${fmt(mval(RUNSB, id, 'heap_after_load_mb')?.median)}→${fmt(mval(RUNSB, id, 'heap_after_flow_mb')?.median)} / ${fmt(mval(RUNSA, id, 'heap_after_load_mb')?.median)}→${fmt(mval(RUNSA, id, 'heap_after_flow_mb')?.median)} | ${g('scroll_blank_frames')} | ${g('trace_long_task_total_ms')} | ${g('trace_script_self_ms')} |`) }
md.push('')
md.push('## 6. Round6 12 regressions 逐项 disposition')
md.push('')
md.push('| # | R6 场景/metric | R6 before→after (Δ%) | R7 baseline→after | disposition | rationale |')
md.push('|---|---|---|---|---|---|')
for (const d of dispositions) { const r7 = d.r7.length ? d.r7.map((x) => `${x.id}:${x.k} ${fmt(x.baseline)}→${fmt(x.after)} (${x.delta_pct == null ? 'n/a' : (x.delta_pct >= 0 ? '+' : '') + x.delta_pct + '%'}) [${x.kind}]`).join('；') : 'R7 未复测（Jobs owner 另行 INP）'; md.push(`| ${d.index} | ${d.scenario_r6}/${d.metric_r6} | ${fmt(d.r6.before)}→${fmt(d.r6.after)} (+${d.r6.delta_pct}%) | ${esc(r7)} | **${d.disposition}** | ${esc(d.rationale || '')} |`) }
md.push('')
md.push('## 7. R7 baseline→after 自动回退（median 高≥10%；不掩盖；全部原始 samples/traces 保留）')
md.push('')
if (uniqRegs.length) { md.push('| group | scenario | metric | baseline→after | Δ% |'); md.push('|---|---|---|---:|---:|'); for (const r of uniqRegs) md.push(`| ${r.group} | ${r.scenario} | ${r.metric} | ${fmt(r.before)}→${fmt(r.after)} | +${r.delta_pct}% |`) } else md.push('- 按自动规则无。')
md.push('')
md.push('## 8. Target 判定')
md.push('')
md.push('| id | 要求 | 状态 | 证据摘要 |')
md.push('|---|---|---|---|')
for (const t of targets) md.push(`| ${t.id} | ${esc(t.title)} | **${t.status}** | ${esc(t.evidence).slice(0, 2200)} |`)
md.push('')
md.push('## Caveats / limitations')
md.push('- headless Edge + --disable-gpu SwiftShader（gpu_verified=false）；390×844 是 viewport emulation，不是真实 Android/iOS 触屏；非真实 GPU/RUM；实验室小样本（n=10/n=2；P95 nearest-rank）。')
md.push('- A loaded-state 1k/5k/10k/25k 为 oversized 非契约夹具（仅同已加载量 UI/滚动/内存对比）；B flow 为 mock cursor 100/页（load-more 100→200），非真实 Doris。')
md.push('- **baseline 复用**：桌面 loaded 1k/5k/10k 复用 R6 after（同 build BDKH8P8M、同 real-wheel 法、n=10，非本轮新采）；pipeline baseline 7/8 复用 R6 after + 新采 25k@50；R7 baseline/after 的 R7 新诊断字段（tree/memory/rowViews/mapSizes）仅 after 有，baseline 旧 dist 记 N/A（不伪造 0）；其余 mobile/flow/25k/Runs INP baseline 本轮新采。')
md.push('- real wheel 主指标与 R5 旧 JS rAF probe 分开（R7 仅 desktop 1000 可选 probe 子集；R6 probe 历史保留）；rAF 监测器自身开销包含在 frame gap/blank 中且 baseline/after 同法；trace 每 measured 样本（轻微开销，baseline/after 同法）。')
md.push('- Runs INP 五交互：search/status/rapid/reset 1000 条单页 oversized mock 夹具；load-more 100→200；API delay 25ms；真实 pointer/keyboard；INP proxy 与 web-vitals onINP 可能略差（idle/多交互最大）；debounce/API wait/e2e 分开；n_valid 要求真实 interactionId>0 且 applied 正确；无效样本/异常保留。R5 历史不参与 R7 判定。')
md.push('- Jobs 3 条 R6 regressions（jobs-a-50 heap、jobs-b-real load/scroll gap）R7 perf-jank 未复测（Jobs owner 另行 Jobs INP R7）；R6 数值保留，不得当 R7 已验证。')
md.push('- baseline/after 期间其它 agent 可能编辑源码但不跑浏览器（lead 调度）；source_state 见各 JSON；after 需最终 clean code_head/build。')
md.push('')
md.push('## 证据/traces')
md.push('```json'); md.push(JSON.stringify({ files: F, traces: { runs_inp_baseline: 'docs/audit/frontend-perf-round7-traces/runs-inp-baseline/', runs_inp_after: 'docs/audit/frontend-perf-round7-traces/runs-inp-after/', runs_fair: 'docs/audit/frontend-perf-round7-traces/runs/' }, counts: { inp_baseline: INPB?.traces?.files?.length ?? null, inp_after: INPA?.traces?.files?.length ?? null, runs_baseline: RUNSB?.summary?.traces ?? null, runs_after: RUNSA?.summary?.traces ?? null } }, null, 2)); md.push('```')
md.push('')
writeFileSync('docs/audit/frontend-perf-round7-compare.md', md.join('\n'))
copyFileSync('docs/audit/frontend-perf-round7-compare.json', 'docs/audit/frontend-perf-round7-comparison.json')
copyFileSync('docs/audit/frontend-perf-round7-compare.md', 'docs/audit/frontend-perf-round7-comparison.md')
// disposition files
writeFileSync('docs/audit/frontend-perf-round7-regressions-disposition.json', JSON.stringify({ schema: 'data2x.frontend-perf-round7-dispositions/v1', generated_at: out.generated_at, code_head: out.code_head, r6_file: F.r6, dispositions }, null, 2))
const dmd = ['# Round7 — Round6 12 regressions 逐项 disposition', '', `生成：${out.generated_at}；R6 值来自 docs/audit/frontend-perf-round6-comparison.json regressions；R7 baseline/after 见 compare。`, '', '| # | R6 场景/metric | R6 before→after | R7 baseline→after | disposition | rationale |', '|---|---|---|---|---|---|']
for (const d of dispositions) dmd.push(`| ${d.index} | ${d.scenario_r6}/${d.metric_r6} | ${fmt(d.r6.before)}→${fmt(d.r6.after)} (+${d.r6.delta_pct}%) | ${esc(d.r7.length ? d.r7.map((x) => `${x.id}:${x.k} ${fmt(x.baseline)}→${fmt(x.after)} (${x.delta_pct == null ? 'n/a' : (x.delta_pct >= 0 ? '+' : '') + x.delta_pct + '%'}) [${x.kind}]`).join('；') : 'R7 未复测')} | **${d.disposition}** | ${esc(d.rationale || '')} |`)
dmd.push('', '- R6: Round6 baseline→after (R4 old dist → 04e9ced/BDKH8P8M)，n=5。R7: baseline=BDKH8P8M 同 build（桌面 loaded 1k/5k/10k 复用 R6 after；mobile/flow/25k 新采；INP 新采），after=最终 R7 clean build；R7 real-wheel 主指标与 R6 旧 probe 分列。', '- Jobs 3 条（#1/#9/#10）R7 perf-jank 未复测（Jobs owner 另行 R7 INP）；R6 值保留，不当 R7 已验证。', '- 逐项 n/attempt/环境与原始 samples 见 compare.json 与 disposition.json；baseline reuse 明标 reused_same_build_baseline。')
writeFileSync('docs/audit/frontend-perf-round7-regressions-disposition.md', dmd.join('\n'))
console.log('R7 compare written. RUNS-INP:', inpPass + '/5', 'PIPELINE:', pipePass, 'autoRegs:', uniqRegs.length, 'missingB:', pipeMissingB, 'missingA:', pipeMissingA)
