#!/usr/bin/env node
/**
 * Round7 R7-03 / R7-07 — Runs memory/mobile/scroll/fair harness (new R7 file; does not modify R6 evidence).
 * A loaded-state: 1000/5000/10000 desktop 1440x900 & mobile 390x844 (real Playwright wheel+keyboard, fresh context), 25000 memory (n=2-3, load + short real wheel).
 * B flow: 100 first page -> real click load-more -> 200 -> real wheel scroll -> expand/collapse -> rapid reverse wheel -> status filter -> reset.
 * Memory breakdown read from window.__D2X_RUNS_VIRTUAL__.snapshot()/__D2X_RUNS_SESSION__.snapshot(): rowViews, mapSizes, measuredKeyCount, offsetDiag, session counts; heap performance.memory; DOM nodes; per phase.
 * R7 baseline desktop loaded 1000/5000/10000 may reuse R6 after JSON (same build BDKH8P8M, same real-wheel method, n=10) — see compare; flags recorded there.
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  loadPlaywright, collectSourceState, sourceReportFields, collectEnvironment, collectServedFrontend, commandInfo,
} from './lib/audit-meta.mjs'
import {
  parseArgs, stats, sleep, round, now, raf2, gotoWithRetry, startTrace, stopTrace, saveTrace, analyzeTrace,
  markStart, markEnd, realScrollTrajectory, attachApiCatchAll, attachRunsMock, makeRunsItems,
} from './lib/perf-round7-lib.mjs'

const args = parseArgs()
const PHASE = String(args.phase || 'after').toLowerCase()
if (!['baseline', 'after'].includes(PHASE)) { console.error('--phase baseline|after'); process.exit(2) }
const OUT = path.resolve(String(args.out || `docs/audit/frontend-perf-round7-runs-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || 'docs/audit/frontend-perf-round7-traces/runs'))
const BASE = String(args.base || args.qa || 'http://127.0.0.1:18877').replace(/\/$/, '')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const NO_TRACE = !!args['no-trace']
const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const RUNS_OVERRIDE = args.runs ? Math.max(1, Number(args.runs)) : null
const WARMUP_OVERRIDE = args.warmup !== undefined ? Math.max(0, Number(args.warmup)) : null
const SETTLE_LOAD = Math.max(0, Number(args['settle-load'] ?? 600))
const SETTLE_AFTER_LOAD_MORE = Math.max(0, Number(args['settle-more'] ?? 200))
const ROOT = 'http://127.0.0.1'

const VPS = { desktop: { width: 1440, height: 900, name: 'desktop' }, mobile: { width: 390, height: 844, name: 'mobile' } }
const DEFS = {
  'runs-a-loaded-1000-desktop': { kind: 'loaded', loaded: 1000, viewport: 'desktop', runs: 10, warmup: 1 },
  'runs-a-loaded-5000-desktop': { kind: 'loaded', loaded: 5000, viewport: 'desktop', runs: 10, warmup: 1 },
  'runs-a-loaded-10000-desktop': { kind: 'loaded', loaded: 10000, viewport: 'desktop', runs: 10, warmup: 1 },
  'runs-a-loaded-1000-mobile': { kind: 'loaded', loaded: 1000, viewport: 'mobile', runs: 10, warmup: 1 },
  'runs-a-loaded-5000-mobile': { kind: 'loaded', loaded: 5000, viewport: 'mobile', runs: 10, warmup: 1 },
  'runs-a-loaded-10000-mobile': { kind: 'loaded', loaded: 10000, viewport: 'mobile', runs: 10, warmup: 1 },
  'runs-a-loaded-25000-desktop': { kind: 'loaded25', loaded: 25000, viewport: 'desktop', runs: 2, warmup: 1, short: true },
  'runs-a-loaded-25000-mobile': { kind: 'loaded25', loaded: 25000, viewport: 'mobile', runs: 2, warmup: 1, short: true },
  'runs-b-flow-1000-desktop': { kind: 'flow', viewport: 'desktop', runs: 10, warmup: 1 },
  'runs-b-flow-1000-mobile': { kind: 'flow', viewport: 'mobile', runs: 10, warmup: 1 },
}
const ALL_IDS = Object.keys(DEFS)
const sel = ONLY || ALL_IDS

function roundObj(o, d = 1) { if (o == null) return o; if (typeof o === 'number') return round(o, d); if (Array.isArray(o)) return o.map((x) => roundObj(x, d)); if (typeof o === 'object') { const r = {}; for (const [k, v] of Object.entries(o)) r[k] = roundObj(v, d); return r } return o }

async function waitLoaded(page, want, timeout = 60000) {
  await page.waitForFunction((want) => {
    const sc = document.querySelector('.hmeta .hscope')?.textContent || ''
    const m = sc.match(/已加载\s*(\d+)\s*条/)
    const d = window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null
    const s = window.__D2X_RUNS_SESSION__?.snapshot?.() || null
    const n = m ? Number(m[1]) : (d?.loadedCount ?? s?.rowCount ?? 0)
    return n >= want
  }, want, { timeout, polling: 40 })
  await raf2(page)
}
async function readMem(page) {
  return await page.evaluate(() => {
    const d = window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null
    const s = window.__D2X_RUNS_SESSION__?.snapshot?.() || null
    let memory = null
    try { memory = performance.memory ? { usedMB: Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100, totalMB: Math.round((performance.memory.totalJSHeapSize / 1048576) * 100) / 100, limitMB: Math.round((performance.memory.jsHeapSizeLimit / 1048576) * 100) / 100 } : null } catch {}
    const sc = document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    const scriptSrc = [...document.scripts].map((x) => x.src).find((x) => /assets\/index-.*\.js/.test(x)) || null
    return {
      heapMB: memory ? memory.usedMB : null, memory,
      domNodes: document.getElementsByTagName('*').length, domRows: document.querySelectorAll('.hrow').length,
      loadedCount: d?.loadedCount ?? s?.rowCount ?? null, renderedRows: d?.renderedRows ?? null, entriesCount: d?.entriesCount ?? s?.entriesCount ?? null,
      groupCount: s?.groupCount ?? d?.sticky?.groupCount ?? null, measuredKeyCount: d?.measuredKeyCount ?? null,
      rowViews: d?.rowViews ?? s?.rowViewCount ?? null, rowViewsAllocated: d?.rowViewsAllocated ?? s?.rowViewsAllocated ?? null, rowViewCount: s?.rowViewCount ?? null,
      mapSizes: d?.mapSizes ?? s?.mapSizes ?? null, sessionMapSizes: s?.mapSizes ?? null, sessionRowViews: s?.rowViewCount ?? null,
      sticky: d?.sticky ?? null, lastUpdate: d?.lastUpdate ?? null, updateStats: d?.updateStats ?? null, applyEntriesDiag: d?.applyEntriesDiag ?? null,
      scrollProfile: d?.scrollProfile ?? null, offsetDiag: d?.offsetDiag ?? null,
      session: s ? { structure: s.structure ?? null, rowCount: s.rowCount, entriesCount: s.entriesCount, groupCount: s.groupCount, rowViewCount: s.rowViewCount ?? null, rowViewsAllocated: s.rowViewsAllocated ?? null, mapSizes: s.mapSizes ?? null, rowKeysLength: s.rowKeysLength ?? null, groupsCount: s.groupsCount ?? null, groupMetadataCount: s.groupMetadataCount ?? null, groupsHaveItems: s.groupsHaveItems ?? null, rowViewShape: s.rowViewShape ?? null, fallbackCount: s.fallbackCount ?? null, lastAppend: s.lastAppend ?? null, cumulative: s.cumulative ?? null, revision: s.revision ?? null } : null,
      scope: sc, histError: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null,
      indexChunk: scriptSrc ? scriptSrc.replace(location.origin, '') : null,
    }
  }).catch(() => null)
}
function compactDiag(mem) { if (!mem) return null; const { sticky, lastUpdate, updateStats, applyEntriesDiag, scrollProfile, offsetDiag, session, ...rest } = mem; return { ...rest, sticky: sticky || null, lastUpdate: lastUpdate || null, updateStats: updateStats || null, applyEntriesDiag: applyEntriesDiag || null, scrollProfile: scrollProfile || null, offsetDiag: offsetDiag || null, session: session || null } }

async function newPage(browser, vp) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('PE ' + String(e.message || e).slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('CE ' + m.text().slice(0, 240)) })
  return { context, page, errors }
}
async function traceWrap(page, wantTrace, fn) {
  let trace = null; let raw = []; let tf = null; let ts = null
  if (wantTrace && !NO_TRACE) trace = await startTrace(page)
  try { await fn() } finally { if (trace) { try { raw = await stopTrace(trace); tf = saveTrace(TRACE_DIR, PHASE, globalThis.__r7curId, globalThis.__r7curRep, raw); ts = analyzeTrace(raw, 'r5') } catch {} } }
  return { raw, tf, ts }
}

async function runLoaded(browser, def, rep, measured, wantTrace) {
  const vp = VPS[def.viewport]; const t0 = now(); const { context, page, errors } = await newPage(browser, vp)
  const s = { scenario: globalThis.__r7curId, viewport: vp.name, rep, measured, warmup: !measured, started_at: new Date().toISOString(), error: null, errors, phases: {}, state: {}, scroll: null, scroll_probe: null, probe: null, traceFile: null, traceSummary: null, index_chunk: null }
  await attachApiCatchAll(page, {})
  await attachRunsMock(page, makeRunsItems(def.loaded), { oversizedFirst: true, pageSize: 100, total: true })
  const tw = await traceWrap(page, wantTrace, async () => {
    try {
      const tLoad = now()
      await page.goto(BASE + '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await waitLoaded(page, def.loaded, def.loaded >= 25000 ? 120000 : 60000)
      s.phases.load_ms = now() - tLoad
      await sleep(SETTLE_LOAD)
      s.state.after_load = compactDiag(await readMem(page))
      s.index_chunk = s.state.after_load?.indexChunk || null
      // real wheel + keyboard scroll
      await markStart(page, 'scroll'); const ps = now()
      s.scroll = await realScrollTrajectory(page, { kind: 'runs', wheelSteps: def.short ? 2 : 4, stepDelayMs: def.short ? 24 : 18, keyboard: !def.short })
      s.phases.scroll_ms = now() - ps; await markEnd(page, 'scroll')
      await sleep(120)
      s.state.after_scroll = compactDiag(await readMem(page))
      if (def.viewport === 'desktop' && (def.kind === 'loaded')) {
        // optional legacy R5 probe only for method comparison (R6 probe data retained; R7 fresh subset)
        try { const p0 = now(); s.scroll_probe = await realScrollProbeSafe(page); s.phases.scroll_probe_ms = now() - p0; await sleep(60); s.state.after_probe = compactDiag(await readMem(page)) } catch (e) { errors.push('probe: ' + String(e).slice(0, 200)) }
      }
    } catch (e) { s.error = String(e && e.stack ? e.stack : e).slice(0, 1800) }
  })
  s.traceFile = tw.tf ? tw.tf.rel || tw.tf.name || tw.tf : null; s.traceSummary = tw.ts ? { long_task_count: tw.ts.long_task_count, long_task_max_ms: tw.ts.long_task_max_ms, long_task_total_ms: tw.ts.long_task_total_ms, script_self_ms: tw.ts.script_self_ms, style_layout_self_ms: tw.ts.style_layout_self_ms, top_functions: (tw.ts.top_functions || []).slice(0, 8), phases: tw.ts.phases || null } : null
  await context.close().catch(() => {})
  s.duration_ms = now() - t0
  return s
}
async function realScrollProbeSafe(page) {
  // R6 lib exports scrollProbe; dynamic import to keep optional probe isolated
  const lib = await import('./lib/perf-round7-lib.mjs')
  return await lib.scrollProbe(page, { kind: 'runs', durationMs: 1200, legs: 2 })
}

async function runFlow(browser, def, rep, measured, wantTrace) {
  const vp = VPS[def.viewport]; const t0 = now(); const { context, page, errors } = await newPage(browser, vp)
  const s = { scenario: globalThis.__r7curId, viewport: vp.name, rep, measured, warmup: !measured, started_at: new Date().toISOString(), error: null, errors, phases: {}, state: {}, flow: {}, scroll: null, rapid_reverse: null, traceFile: null, traceSummary: null, index_chunk: null }
  const mock = await attachRunsMock(page, makeRunsItems(1000), { pageSize: 100, total: true })
  // attachRunsMock returns state; store reference
  const tw = await traceWrap(page, wantTrace, async () => {
    try {
      // ---- first load 100 ----
      const tLoad = now()
      await page.goto(BASE + '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await waitLoaded(page, 100, 30000); s.phases.load_ms = now() - tLoad; await sleep(SETTLE_LOAD)
      s.state.after_load = compactDiag(await readMem(page)); s.index_chunk = s.state.after_load?.indexChunk || null
      // ---- load more: real locator click -> 200 ----
      await markStart(page, 'load-more'); const tMore = now(); const callsBefore = mock.requests?.length ?? 0
      const btn = page.locator('.hmore button.btn-more').first(); await btn.waitFor({ state: 'visible', timeout: 8000 }); await btn.scrollIntoViewIfNeeded(); await btn.click({ timeout: 8000 })
      const tt = Date.now(); while ((mock.requests?.length ?? 0) <= callsBefore && Date.now() - tt < 15000) await sleep(25)
      await waitLoaded(page, 200, 20000); await sleep(SETTLE_AFTER_LOAD_MORE); s.phases.load_more_ms = now() - tMore; await markEnd(page, 'load-more')
      s.state.after_load_more = compactDiag(await readMem(page)); s.flow.load_more = { called: true, loaded: s.state.after_load_more?.loadedCount ?? null }
      // ---- real wheel scroll ----
      await markStart(page, 'scroll'); const tScroll = now()
      s.scroll = await realScrollTrajectory(page, { kind: 'runs', wheelSteps: 4, stepDelayMs: 18 })
      s.phases.scroll_ms = now() - tScroll; await markEnd(page, 'scroll'); await sleep(100)
      s.state.after_scroll = compactDiag(await readMem(page))
      // ---- expand/collapse detail (real pointer click on .h-expand) ----
      await markStart(page, 'expand'); const tExp = now()
      let expInfo = { opened: false, closed: false, ms: null }
      try {
        const tog = page.locator('.h-expand').first()
        await tog.waitFor({ state: 'visible', timeout: 5000 }); await tog.click({ timeout: 5000 })
        await page.waitForSelector('.hexpand', { state: 'visible', timeout: 5000 })
        expInfo.opened = true; expInfo.open_ms = now() - tExp
        s.state.after_expand = compactDiag(await readMem(page))
        await tog.click({ timeout: 5000 }); await page.waitForSelector('.hexpand', { state: 'hidden', timeout: 5000 }).catch(() => {})
        expInfo.closed = true; expInfo.ms = now() - tExp
      } catch (e) { errors.push('expand: ' + String(e).slice(0, 240)); expInfo.error = String(e).slice(0, 240) }
      s.phases.expand_ms = now() - tExp; await markEnd(page, 'expand'); s.flow.expand = expInfo
      // ---- rapid reverse wheel: pointer wheel down/up alternating (real mouse.wheel) ----
      await markStart(page, 'rapid-reverse'); const tRev = now()
      const box = await page.locator('.scroll').first().boundingBox()
      if (box) {
        const cx = Math.round(box.x + box.width / 2), cy = Math.round(box.y + Math.min(box.height / 2, 300))
        await page.mouse.move(cx, cy)
        const deltas = [700, 700, -700, -700, 900, -900, 500, -500]
        for (const dy of deltas) { await page.mouse.wheel(0, dy); await sleep(22) }
      }
      await sleep(80); s.phases.rapid_reverse_ms = now() - tRev; await markEnd(page, 'rapid-reverse')
      s.state.after_reverse = compactDiag(await readMem(page))
      // ---- status filter then reset (real pointer clicks) ----
      await markStart(page, 'filter'); const tFil = now(); const cb = mock.requests?.length ?? 0
      await page.locator('.hstatus-chip', { hasText: '失败' }).first().click({ timeout: 8000 })
      const tf = Date.now(); while ((mock.requests?.length ?? 0) <= cb && Date.now() - tf < 15000) await sleep(25)
      await page.waitForFunction(() => !document.querySelector('.hwait'), null, { timeout: 15000 }).catch(() => {})
      await sleep(180); s.phases.filter_ms = now() - tFil; await markEnd(page, 'filter')
      s.state.after_filter = compactDiag(await readMem(page))
      await markStart(page, 'reset'); const tRes = now(); const cr = mock.requests?.length ?? 0
      await page.locator('.hmeta .linkbtn', { hasText: '清除筛选' }).first().click({ timeout: 8000 })
      const tr = Date.now(); while ((mock.requests?.length ?? 0) <= cr && Date.now() - tr < 15000) await sleep(25)
      await page.waitForFunction(() => !document.querySelector('.hwait'), null, { timeout: 15000 }).catch(() => {})
      await sleep(180); s.phases.reset_ms = now() - tRes; await markEnd(page, 'reset')
      s.state.after_flow = compactDiag(await readMem(page))
      s.flow.filter_reset = { called: true, last_status: mock.requests?.[mock.requests.length - 1]?.status ?? null }
    } catch (e) { s.error = String(e && e.stack ? e.stack : e).slice(0, 1800) }
  })
  s.traceFile = tw.tf ? tw.tf.rel || tw.tf.name || tw.tf : null; s.traceSummary = tw.ts ? { long_task_count: tw.ts.long_task_count, long_task_max_ms: tw.ts.long_task_max_ms, long_task_total_ms: tw.ts.long_task_total_ms, script_self_ms: tw.ts.script_self_ms, style_layout_self_ms: tw.ts.style_layout_self_ms, top_functions: (tw.ts.top_functions || []).slice(0, 8), phases: tw.ts.phases || null } : null
  await context.close().catch(() => {})
  s.duration_ms = now() - t0
  return s
}

function flattenSampleMetrics(s) {
  const o = {}
  o.load_ms = s.phases?.load_ms ?? null
  o.load_more_ms = s.phases?.load_more_ms ?? null
  o.scroll_phase_ms = s.phases?.scroll_ms ?? null
  o.expand_ms = s.phases?.expand_ms ?? null
  o.rapid_reverse_ms = s.phases?.rapid_reverse_ms ?? null
  o.filter_ms = s.phases?.filter_ms ?? null
  o.reset_ms = s.phases?.reset_ms ?? null
  for (const k of ['after_load', 'after_load_more', 'after_scroll', 'after_expand', 'after_reverse', 'after_filter', 'after_flow', 'after_probe']) {
    const m = s.state?.[k]; if (m) { o[`heap_${k}_mb`] = m.heapMB; o[`dom_${k}_nodes`] = m.domNodes; o[`dom_${k}_rows`] = m.domRows; o[`loaded_${k}`] = m.loadedCount; o[`entries_${k}`] = m.entriesCount; o[`rowViews_${k}`] = m.rowViews; o[`rowViewsAllocated_${k}`] = m.rowViewsAllocated; o[`measuredKeyCount_${k}`] = m.measuredKeyCount; o[`mapSizes_${k}`] = m.mapSizes; o[`offsetDiag_${k}`] = m.offsetDiag; o[`scrollProfile_${k}`] = m.scrollProfile; o[`session_${k}`] = m.session } }
  if (s.scroll && s.scroll.ok) { for (const k of ['frames', 'duration_ms', 'blank_frames', 'blank_ratio', 'max_consecutive_blank_frames', 'duplicate_frames', 'overlap_frames', 'max_rendered_rows', 'max_visible_rows', 'max_dom_nodes', 'frame_gap_median_ms', 'frame_gap_p75_ms', 'frame_gap_p95_ms', 'frame_gap_max_ms', 'wheel_steps', 'wheel_total_px']) o[`scroll_${k}`] = s.scroll[k] ?? null }
  if (s.scroll_probe) { o.scroll_probe_blank_frames = s.scroll_probe.blank_frames ?? null; o.scroll_probe_frame_gap_max_ms = s.scroll_probe.max_frame_gap_ms ?? null; o.scroll_probe_frames = s.scroll_probe.frames ?? null }
  if (s.traceSummary) { o.trace_script_self_ms = s.traceSummary.script_self_ms ?? null; o.trace_style_layout_self_ms = s.traceSummary.style_layout_self_ms ?? null; o.trace_long_task_max_ms = s.traceSummary.long_task_max_ms ?? null; o.trace_long_task_total_ms = s.traceSummary.long_task_total_ms ?? null; o.trace_long_task_count = s.traceSummary.long_task_count ?? null }
  return o
}
function summarizeScenario(id, def, samples) {
  const ok = samples.filter((s) => s.measured && !s.error)
  const flat = ok.map(flattenSampleMetrics)
  const keys = [...new Set(flat.flatMap((x) => Object.keys(x)))]
  const metrics = {}
  for (const k of keys) { const vals = flat.map((x) => x[k]).filter((x) => typeof x === 'number' && Number.isFinite(x)); if (vals.length) metrics[k] = stats(vals) }
  // mapSizes/offsetDiag are objects; summarize memory objects from after_load/after_scroll median-ish first values
  const sampleFirst = (stateKey) => { const vals = ok.map((s) => s.state?.[stateKey]).filter(Boolean); if (!vals.length) return null; return vals[Math.floor(vals.length / 2)] }
  return { id, kind: def.kind, viewport: def.viewport, viewport_size: VPS[def.viewport], warmup_runs: def.warmup, measured_runs_planned: def.runs, measured_runs_completed: samples.filter((s) => s.measured).length, measured_runs_ok: ok.length, metrics, memory_sample_median_rep: { after_load: sampleFirst('after_load'), after_load_more: sampleFirst('after_load_more'), after_scroll: sampleFirst('after_scroll'), after_expand: sampleFirst('after_expand'), after_reverse: sampleFirst('after_reverse'), after_flow: sampleFirst('after_flow') }, traces: ok.map((s) => s.traceFile).filter(Boolean), samples }
}

async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true }); mkdirSync(TRACE_DIR, { recursive: true })
  const startedAt = new Date().toISOString(); const ex = ['docs/audit', 'data/_testtmp', 'docs/audit/round4']; const sourceStart = collectSourceState({ exclude: ex })
  const { pw, version: pwVersion } = loadPlaywright()
  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] })
  let browserVersion = null; try { browserVersion = browser.version() } catch {}
  const servedStart = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const failures = []; const scenarios = []
  console.log(`[r7 runs] ${PHASE} base=${BASE} scenarios=${sel.join(',')}`)
  for (const id of sel) {
    const def = { ...DEFS[id] }; if (RUNS_OVERRIDE) def.runs = RUNS_OVERRIDE; if (WARMUP_OVERRIDE !== null) def.warmup = WARMUP_OVERRIDE
    const samples = []
    console.log(`[r7 runs] ${PHASE} ${id} (runs=${def.runs} warmup=${def.warmup}) ...`)
    for (let r = 0; r < def.warmup + def.runs; r++) {
      const measured = r >= def.warmup; const repNo = measured ? r - def.warmup + 1 : r + 1; const wantTrace = measured && !NO_TRACE
      globalThis.__r7curId = id; globalThis.__r7curRep = repNo
      let s; try { s = def.kind === 'flow' ? await runFlow(browser, def, repNo, measured, wantTrace) : await runLoaded(browser, def, repNo, measured, wantTrace) } catch (e) { s = { scenario: id, viewport: def.viewport, rep: repNo, measured, warmup: !measured, error: String(e && e.stack ? e.stack : e).slice(0, 1800), errors: [], phases: {}, state: {}, traceSummary: null } }
      samples.push(s); if (s.error) { failures.push({ scenario: id, rep: repNo, measured, error: s.error.slice(0, 400) }); console.log(`  ${String(repNo).padStart(2, '0')}${measured ? '' : ' (warmup)'} ERROR ${String(s.error).split('\n')[0].slice(0, 160)}`) } else if (measured) { const m = flattenSampleMetrics(s); console.log(`  ${String(repNo).padStart(2, '0')} ok load=${m.load_ms ?? '-'} heap(afterLoad/scroll)=${m.heap_after_load_mb ?? '-'}/${m.heap_after_scroll_mb ?? '-'} dom=${m.dom_after_load_nodes ?? '-'} rowViews=${m.rowViews_after_load ?? '-'} realBlank=${m.scroll_blank_frames ?? '-'} gapMax=${m.scroll_frame_gap_max_ms ?? '-'} LTtot=${m.trace_long_task_total_ms ?? '-'} script=${m.trace_script_self_ms ?? '-'}${m.load_more_ms != null ? ` loadMore=${m.load_more_ms}` : ''}${m.expand_ms != null ? ` expand=${m.expand_ms}` : ''}${m.rapid_reverse_ms != null ? ` reverse=${m.rapid_reverse_ms}` : ''}`) }
    }
    const agg = summarizeScenario(id, def, samples); scenarios.push(agg); if (agg.measured_runs_ok !== def.runs) failures.push({ id: 'SAMPLE-COUNT', scenario: id, message: `ok ${agg.measured_runs_ok}/${def.runs}` })
  }
  await browser.close().catch(() => {})
  const sourceEnd = collectSourceState({ exclude: ex }); const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const servedEnd = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const indexName = (servedEnd.assets || []).map((a) => a.path).find((p) => /assets\/index-.*\.js$/.test(p)) || null
  const indexSha = servedEnd.index_sha256 || null
  if (PHASE === 'baseline' && indexName && !String(indexName).includes('BDKH8P8M')) failures.push({ id: 'BASELINE-DIST-MISMATCH', message: `served ${indexName}` })
  if (PHASE === 'after' && indexName && String(indexName).includes('BDKH8P8M')) failures.push({ id: 'AFTER-STILL-BASELINE', message: `served ${indexName}` })
  const allSamples = scenarios.flatMap((x) => x.samples)
  const report = {
    schema: 'data2x.frontend-perf-round7-runs/v1', suite: 'runs-fair', phase: PHASE, generated_at: new Date().toISOString(), started_at: startedAt, finished_at: new Date().toISOString(), command: commandInfo(process.argv), base: BASE,
    git_head: sourceFields.git_head, worktree_clean: sourceFields.worktree_clean, source_state: sourceFields.source_state, source_stable: sourceFields.source_stable, source: sourceFields.source, source_end: sourceFields.source_end,
    exit_code: failures.length ? 1 : 0, status: failures.length ? 'failed' : 'ok',
    data_source: { kind: 'mock-fixture', note: 'A loaded-state = oversized non-contract 单响应夹具（1k/5k/10k/25k）；仅已加载 N 条 UI/滚动/内存对比。B flow = mock cursor 100/页（首屏 100）→ 真实 locator click load-more →200 → real wheel scroll → expand/collapse → rapid reverse wheel → status filter → clear reset；非真实 Doris。A 桌面 1k/5k/10k 的 R7 baseline 可复用 R6 after（同 build BDKH8P8M、同法 n=10），由 compare 标注；mobile/flow/25k 本轮新采。', mocked: ['/api/runs/all?pagination=cursor', '/api/runs'], real: ['页面/构建 served'] },
    served_frontend: { index_name: indexName, index_sha256: indexSha, served_start: { index_sha256: servedStart.index_sha256, assets_manifest_sha256: servedStart.assets_manifest_sha256 }, served_end: { index_sha256: servedEnd.index_sha256, assets_manifest_sha256: servedEnd.assets_manifest_sha256 } },
    environment: { ...collectEnvironment({ playwrightVersion: pwVersion }), browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: existsSync(EDGE) ? EDGE : null, version: browserVersion }, launch_args: ['--disable-gpu', '--force-device-scale-factor=1'], rendering: 'software', gpu_verified: false, viewports: { desktop: '1440x900', mobile: '390x844' }, dpr: 1, timezone: 'Asia/Shanghai' },
    method: { real_scroll: 'Playwright page.mouse.wheel (real pointer wheel, 4 steps covering maxScroll) + locator.focus(.scroll) + real keyboard End/Home/PageDown×2 + wheel back; in-page rAF monitor supplemental (same overhead both builds; not pure user frame); R5 JS rAF probe only optional desktop-1000 subset (scroll_probe_* separated).', flow: 'real locator pointer click load-more/expand/filter/reset; real mouse.wheel rapid reverse alternating ±; trace per measured sample; per-phase marks; state memory after each phase.', memory: 'performance.memory.usedJSHeapSize + DOM nodes/rows + snapshot() fields: loadedCount,renderedRows,entriesCount,groupCount,measuredKeyCount,rowViews/rowViewsAllocated/rowViewCount,mapSizes,offsetDiag,sticky,lastUpdate,session (structure,rowKeysLength,groupsCount,groupMetadataCount,groupsHaveItems,rowViewShape,mapSizes,fallbackCount,lastAppend,cumulative). Baseline old dist lacks R7 new fields -> N/A (never 0).', settle: `load settled ${SETTLE_LOAD}ms before memory/scroll; load-more settle ${SETTLE_AFTER_LOAD_MORE}ms; n/defs: ${sel.map((x) => x + ':' + ((RUNS_OVERRIDE ?? DEFS[x].runs))).join(', ')}` },
    limitations: ['headless Edge + --disable-gpu SwiftShader，gpu_verified=false；390×844 是 viewport emulation，不是真实 Android/iOS 触屏；非生产 GPU/RUM。', 'A loaded-state 为 oversized 非契约夹具（1k/5k/10k/25k），仅同已加载量 UI/滚动/内存对比，不代表真实 cursor API 加载。', 'B flow 为 mock cursor 100/页确定性数据；load-more 100→200、expand/collapse、rapid reverse（±wheel 交替）、status/reset；非真实 Doris；真实 QA 503 另行记录。', 'n=10 desktop/mobile loaded & flow、n=2 25k memory；P95 小样本；warmup+measured 与全部异常样本保留；trace 每 measured 样本（轻微开销，baseline/after 同法）。', 'R7 baseline 桌面 loaded 1k/5k/10k 可复用 R6 after（同 BDKH8P8M build、同法 n=10），非本轮新采，compare 明确标 reused_same_build_baseline；mobile/flow/25k 本轮新采。', 'R7 fenwick/内存新诊断仅 after build 有；baseline old dist 对应字段 N/A（不伪造 0）；旧 R6 字段仍可用于对比。', 'real wheel 与旧 R5 JS probe 分开（R7 仅 desktop 1000 子集可选 probe，scroll_probe_*；主指标为 real wheel）；raF 监测器自身读 DOM 开销包含在 frame gap/blank 中（baseline/after 同法）。'],
    failures, scenarios, traces: { dir: path.relative(process.cwd(), TRACE_DIR).replace(/\\/g, '/'), files: scenarios.flatMap((s) => s.traces) },
    summary: { scenarios_total: scenarios.length, scenarios_ok: scenarios.every((s) => s.measured_runs_ok > 0), valid_measured_samples: scenarios.reduce((n, s) => n + s.measured_runs_ok, 0), traces: scenarios.reduce((n, s) => n + s.traces.length, 0), failures: failures.length, anomalies: allSamples.filter((s) => s.error).length },
  }
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[r7 runs] ${PHASE} summary: scenarios=${scenarios.length} valid=${report.summary.valid_measured_samples} traces=${report.summary.traces} failures=${failures.length} exit=${report.exit_code}`)
  console.log(`served=${indexName} sha=${String(indexSha).slice(0, 16)} source=${sourceFields.source_state}/${sourceFields.source_stable}`)
  console.log('JSON:', OUT)
  process.exit(report.exit_code)
}
main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(2) })
