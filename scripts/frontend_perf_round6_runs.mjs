#!/usr/bin/env node
/**
 * Round6 PERF-FAIR-07 — Runs fair benchmark (R5 harness adapted for R6: real pointer-wheel/keyboard scroll n>=10 desktop + mobile, 25k pipeline via perf-trace owner diagnostics).
 * New file; does not modify product code / Round4 evidence. Baseline uses static snapshot r6-baseline-dist
 * (Round4 old dist); after uses QA final build. Runs INP n=20 (real keyboard) is owned by perf-trace and
 * referenced by the compare script, NOT duplicated here.
 *
 * A: runs-a-loaded-{1000,5000,10000}: non-contract oversized single-response fixture to put exactly N
 *    history rows in loaded state (same as Round4 runs-5000 stress fixture); UI/scroll/sticky/diag compare.
 *    runs-a-cache-multiquery: initial 100 (cursor 100/page) then search→status→kind→date resets; record
 *    measuredKeyCount after each query (Round4 baseline does not prune; Round5 should stay bounded).
 * B: runs-b-100-flow (100 mock; keyboard search / status / kind / date segments);
 *    runs-b-1000-multibatch (1000 mock, 10 batches ×100 via real locator clicks; append phases + updateStats);
 *    runs-b-real (real QA /api/runs/all; 503 error_state recorded, not a performance comparison).
 * C: injected profiler segments: input→debounce, fetch headers, body read, JSON.parse, DOM mutation
 *    window (normalize/index + Vue render), settle tail, e2e wall; trace script/layout self.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  loadPlaywright, collectSourceState, collectEnvironment, commandInfo,
} from './lib/audit-meta.mjs'
import {
  parseArgs, stats, sleep, round, now, raf2, markStart, markEnd, gotoWithRetry,
  startTrace, stopTrace, saveTrace, analyzeTrace,
  installProfile, readProfile, extractSegments, pmark,
  scrollProbe, realScrollTrajectory, attachApiCatchAll, attachRunsMock, makeRunsItems,
  readDistIdentity, startStaticProxy,
} from './lib/perf-round6-lib.mjs'

const args = parseArgs()
const PHASE = String(args.phase || 'baseline').toLowerCase()
if (!['baseline', 'after'].includes(PHASE)) { console.error('--phase must be baseline|after'); process.exit(2) }
const MEASURED = Math.max(1, Number(args.runs ?? 10))
const WARMUP = Math.max(0, Number(args.warmup ?? 1))
const NO_TRACE = !!args['no-trace']
const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const OUT = path.resolve(String(args.out || `docs/audit/frontend-perf-round6-runs-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || 'docs/audit/frontend-perf-round6-traces/runs'))
const DIST_DIR = path.resolve(String(args['static-dist'] || 'data/_testtmp/r6-baseline-dist'))
const QA_BASE = String(args.qa || args.upstream || 'http://127.0.0.1:18877').replace(/\/$/, '')
const EXPLICIT_BASE = args.base ? String(args.base).replace(/\/$/, '') : null
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
// Explicit, identical settle protocol for baseline and after (per lead/perf-trace coordination:
// page settle after load + focus settle before keyboard typing affect INP under SwiftShader glass compositing).
const RUNS_SETTLE_AFTER_LOAD_MS = Math.max(0, Number(args['settle-ms'] ?? 3000))
const RUNS_SETTLE_AFTER_FOCUS_MS = Math.max(0, Number(args['focus-settle-ms'] ?? 1000))
const RUNS_URL = '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=1&perf-interval=60000'
const VIEWPORTS = { desktop: { width: 1440, height: 900, name: 'desktop' }, mobile: { width: 390, height: 844, name: 'mobile' } }
const SCENARIO_DEFS = {
  'runs-a-loaded-1000-desktop': { viewport: 'desktop', loaded: 1000, runs: 10, warmup: 1, probe: true },
  'runs-a-loaded-5000-desktop': { viewport: 'desktop', loaded: 5000, runs: 10, warmup: 1, probe: true },
  'runs-a-loaded-10000-desktop': { viewport: 'desktop', loaded: 10000, runs: 10, warmup: 1, probe: true },
  'runs-a-loaded-1000-mobile': { viewport: 'mobile', loaded: 1000, runs: 5, warmup: 1 },
  'runs-a-loaded-5000-mobile': { viewport: 'mobile', loaded: 5000, runs: 5, warmup: 1 },
  'runs-a-loaded-10000-mobile': { viewport: 'mobile', loaded: 10000, runs: 5, warmup: 1 },
  'runs-b-multibatch-1000-desktop': { viewport: 'desktop', runs: 10, warmup: 1, probe: true },
  'runs-b-multibatch-1000-mobile': { viewport: 'mobile', runs: 5, warmup: 1 },
  'runs-b-100-flow': { viewport: 'desktop', runs: 5, warmup: 1 },
  'runs-b-real': { viewport: 'desktop', runs: 5, warmup: 1 },
}
const SCENARIO_IDS = Object.keys(SCENARIO_DEFS)

async function runsDiag(page) {
  return await page.evaluate(() => {
    const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
    return d
  })
}
async function collectRunsState(page) {
  return await page.evaluate(() => {
    const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
    let perf = null
    try { perf = window.__d2xPerf && typeof window.__d2xPerf.snapshot === 'function' ? window.__d2xPerf.snapshot() : null } catch {}
    let res = []
    try { res = performance.getEntriesByType('resource').filter((r) => /\/api\//.test(r.name)).map((r) => ({ path: (() => { try { return new URL(r.name).pathname } catch { return r.name } })(), query: (() => { try { return new URL(r.name).search } catch { return '' } })(), start_ms: Math.round(r.startTime), duration_ms: Math.round(r.duration), transfer_size: r.transferSize || 0, encoded_body_size: r.encodedBodySize || 0, decoded_body_size: r.decodedBodySize || 0, response_status: r.responseStatus || null })) } catch {}
    const sc = document.querySelector('.scroll')
    const hmeta = document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    const err = document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null
    return {
      url: location.href,
      dom_nodes: document.getElementsByTagName('*').length,
      html_bytes: document.documentElement.outerHTML.length,
      diag: d || null,
      session: (() => { try { const s = window.__D2X_RUNS_SESSION__ && typeof window.__D2X_RUNS_SESSION__.snapshot === 'function' ? window.__D2X_RUNS_SESSION__.snapshot() : null; return s || (d && d.session) || null } catch { return d && d.session || null } })(),
      applyEntriesDiag: d && d.applyEntriesDiag ? d.applyEntriesDiag : null,
      lastUpdate: d && d.lastUpdate ? d.lastUpdate : null,
      perf,
      memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null,
      dpr: window.devicePixelRatio, viewport: { w: innerWidth, h: innerHeight },
      loaded_scripts: [...document.scripts].map((s) => String(s.src || '')).filter(Boolean).map((u) => u.split('/').pop()),
      index_chunk: ([...document.scripts].map((s) => String(s.src || '')).filter((u) => /\/assets\/index-[^/]+\.js$/.test(u)).map((u) => u.split('/').pop())[0]) || null,
      api_resources: res,
      scroll: sc ? { scrollTop: sc.scrollTop, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight } : null,
      hmeta,
      hist_error: err,
      rows_dom: document.querySelectorAll('.scroll [data-history-key]').length,
      first_key: document.querySelector('.scroll [data-history-key]')?.getAttribute('data-history-key') || null,
      last_key: (() => { const e = [...document.querySelectorAll('.scroll [data-history-key]')].pop(); return e ? e.getAttribute('data-history-key') : null })(),
    }
  })
}

function diagSig(st) {
  const d = st?.diag || null
  if (d) return { loaded: d.loadedCount, renderedRows: d.renderedRows, firstKey: d.renderedKeys?.[0] ?? null, lastKey: d.renderedKeys?.[d.renderedKeys.length - 1] ?? null, hmeta: st.hmeta }
  return { loaded: null, renderedRows: st?.rows_dom ?? null, firstKey: st?.first_key ?? null, lastKey: st?.last_key ?? null, hmeta: st?.hmeta }
}
function sigChanged(a, b) { return a && b && (a.loaded !== b.loaded || a.firstKey !== b.firstKey || a.lastKey !== b.lastKey || a.hmeta !== b.hmeta || a.renderedRows !== b.renderedRows) }

async function waitRunsLoaded(page, { expectCount = null, timeout = 60000 } = {}) {
  await page.waitForFunction(({ expectCount }) => {
    if (document.querySelector('.hwait')) return false
    if (document.querySelector('[data-hist-error]')) return true
    const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
    if (!d) return false
    if (expectCount != null && Number(d.loadedCount) < expectCount) return false
    return Number(d.renderedRows) > 0 || Number(d.loadedCount) > 0
  }, { expectCount }, { timeout, polling: 100 })
  await raf2(page)
}
async function waitRunsAfterRequest(page, state, beforeReq, prevSig, timeout = 20000, opts = {}) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const fresh = state.requests.slice(beforeReq)
    if (opts.requestMatch ? fresh.some(opts.requestMatch) : fresh.length > 0) break
    await sleep(30)
  }
  if (opts.anyRequest) {
    // date filter may legitimately return identical first page (same day/total) → signature unchanged;
    // wait for the new request + loading indicators to clear + DOM settle instead.
    await page.waitForFunction(() => !document.querySelector('.hwait') && !document.querySelector('[data-hist-filtering="1"]') && !!document.querySelector('.hmeta .hscope'), null, { timeout, polling: 100 }).catch(() => {})
    await raf2(page)
    return
  }
  await page.waitForFunction((prev) => {
    if (document.querySelector('.hwait')) return false
    if (document.querySelector('[data-hist-filtering="1"]')) return false
    const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
    const hm = document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    // 空结果（0 条）时虚拟列表不挂载、diag 不存在：用 hmeta 文本变化判定查询已应用。
    if (!d) return !!hm && hm !== prev.hmeta && !document.querySelector('.hwait') && !document.querySelector('[data-hist-filtering="1"]')
    const sig = { loaded: d.loadedCount, renderedRows: d.renderedRows, firstKey: d.renderedKeys?.[0] ?? null, lastKey: d.renderedKeys?.[d.renderedKeys.length - 1] ?? null, hmeta: hm }
    if (sig.loaded === prev.loaded && sig.renderedRows === prev.renderedRows && sig.firstKey === prev.firstKey && sig.lastKey === prev.lastKey && sig.hmeta === prev.hmeta) return false
    return true
  }, prevSig, { timeout, polling: 100 })
  await raf2(page)
}

async function readPageProfile(page) {
  const p = await readProfile(page)
  if (!p) return null
  const muts = p.mutations || []
  const trimmed = { ...p, mutations: undefined, mutation_summary: { total: p.mutTotal ?? muts.length, dropped: p.mutDropped ?? 0, kept_in_memory: muts.length, last: muts.slice(-5).map((m) => ({ t: Math.round(m.t), added: m.added, removed: m.removed })) } }
  return { raw: p, trimmed }
}

async function openRunsPage(context, base) {
  const page = await context.newPage()
  const consoleErrors = []
  page.on('console', (m) => { if (m.type() === 'error' && consoleErrors.length < 20) consoleErrors.push(String(m.text()).slice(0, 260)) })
  page.on('pageerror', (e) => { if (consoleErrors.length < 20) consoleErrors.push('pageerror: ' + String(e.message || e).slice(0, 240)) })
  await installProfile(page)
  return { page, consoleErrors }
}

function pickR6Diag(d) {
  const out = {}
  for (const k of Object.keys(d || {})) {
    if (/rowKeys|rowHeights|entryKeys|renderedKeys|renderedLayout|visibleRange|windowRange|heightMap|offsets/i.test(k)) continue
    if (/pipeline|append|session|existing|incoming|groups?Touched|groups?Created|rowEntries|keysCopied|prefix|measured|update|sticky|groupEntry|geometry|render|build|normalize|index|scan|copy|rebuilt/i.test(k)) out[k] = d[k]
  }
  return out
}

async function runScenario(browser, def, rep, measured, ctx) {
  const id = def.id
  const vp = VIEWPORTS[def.viewport || 'desktop']
  const T0 = Date.now(); const tt = (label) => { if (args['debug-time']) console.error(`[r6t] ${id} rep${rep} ${label} +${Date.now() - T0}ms`) }
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'light' })
  const { page, consoleErrors } = await openRunsPage(context, ctx.base)
  tt('after_open_page')
  const sample = { scenario: id, viewport: vp.name, viewport_size: { width: vp.width, height: vp.height }, rep, measured, warmup: !measured, category: id.startsWith('runs-a') ? 'A' : 'B', error: null, errors: [], phases: {}, phaseSegments: {}, scroll: null, scroll_probe: null, trace: null, console_errors: consoleErrors, settle_ms: { after_load: RUNS_SETTLE_AFTER_LOAD_MS, after_focus_before_keyboard: RUNS_SETTLE_AFTER_FOCUS_MS } }
  let trace = null
  const tracing = measured && !NO_TRACE
  let runState = null
  try {
    if (id.startsWith('runs-a-loaded-')) {
      const n = def.loaded
      await attachApiCatchAll(page, {})
      runState = await attachRunsMock(page, makeRunsItems(n), { oversizedFirst: true, pageSize: 100, total: true })
      if (tracing) trace = await startTrace(page)
      const t0 = now()
      await gotoWithRetry(page, ctx.base + RUNS_URL)
      await waitRunsLoaded(page, { expectCount: n, timeout: 180000 })
      tt('after_wait_loaded')
      sample.phases.load = now() - t0
      await pmark(page, 'r5:load:end'); await markEnd(page, 'load')
      await raf2(page); await sleep(140)
      sample.state_loaded = await collectRunsState(page)
      // ---- primary: real Playwright pointer wheel + keyboard scroll, with in-page rAF monitor ----
      await pmark(page, 'r5:scroll:start'); await markStart(page, 'scroll'); const ps0 = now()
      sample.scroll = await realScrollTrajectory(page, { kind: 'runs', wheelSteps: def.wheelSteps ?? 4, stepDelayMs: 18 })
      tt('after_real_scroll')
      sample.phases.scroll = now() - ps0
      await pmark(page, 'r5:scroll:end'); await markEnd(page, 'scroll')
      await sleep(80)
      sample.state_after_scroll = await collectRunsState(page)
      if (def.probe) {
        // ---- legacy R5 rAF probe (same JS-driven trajectory) only for R5-regression same-method disposition ----
        const pp0 = now()
        sample.scroll_probe = await scrollProbe(page, { kind: 'runs', durationMs: 1600, legs: 2 })
        tt('after_probe')
        sample.phases['scroll-probe'] = now() - pp0
        await sleep(80)
        sample.state_after_probe = await collectRunsState(page)
      }
    } else if (id === 'runs-a-cache-multiquery') {
      await attachApiCatchAll(page, {})
      runState = await attachRunsMock(page, makeRunsItems(1000), { pageSize: 100, total: true })
      if (tracing) trace = await startTrace(page)
      const t0 = now()
      await gotoWithRetry(page, ctx.base + RUNS_URL)
      await waitRunsLoaded(page, { expectCount: 100 })
      sample.phases.load = now() - t0
      await pmark(page, 'r5:load:end'); await markEnd(page, 'load')
      await raf2(page); await sleep(120); await sleep(RUNS_SETTLE_AFTER_LOAD_MS)
      const steps = []
      let st = await collectRunsState(page)
      steps.push({ step: 'initial', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes })
      // query 1: keyboard search ACDOCA
      {
        const inp = page.locator('.hsearch-in').first(); await inp.waitFor({ state: 'visible', timeout: 8000 }); await inp.click({ timeout: 8000 }); await sleep(RUNS_SETTLE_AFTER_FOCUS_MS)
        // phase/search wall starts AFTER focus settle (focus settle is a fixed pre-measurement protocol, not interaction time)
        await pmark(page, 'r5:search:start'); await markStart(page, 'search'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        await inp.fill('ACDOCA')
        await waitRunsAfterRequest(page, runState, before, prev, 25000, { anyRequest: true, requestMatch: (r) => r.keyword === 'ACDOCA' }); await sleep(150)
        sample.phases.search = now() - p0; await pmark(page, 'r5:search:end'); await markEnd(page, 'search')
        st = await collectRunsState(page); steps.push({ step: 'after-search-ACDOCA', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes, hmeta: st.hmeta })
      }
      // query 2: status chip 失败
      {
        // clear keyword filter first (clearHistFilters resets keyword+status only); wait for list reset
        {
          const prev = diagSig(st); const before = runState.requests.length
          await page.locator('.hmeta .linkbtn', { hasText: '清除筛选' }).first().click({ timeout: 8000 })
          await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(120)
          st = await collectRunsState(page); steps.push({ step: 'after-clear-search', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes, hmeta: st.hmeta })
        }
        await pmark(page, 'r5:status-filter:start'); await markStart(page, 'status-filter'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        await page.locator('.hstatus-chip', { hasText: '失败' }).first().click({ timeout: 8000 })
        await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(150)
        sample.phases['status-filter'] = now() - p0; await pmark(page, 'r5:status-filter:end'); await markEnd(page, 'status-filter')
        st = await collectRunsState(page); steps.push({ step: 'after-status-fail', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes, hmeta: st.hmeta })
      }
      // query 3: kind 视图同步
      {
        {
          const prev = diagSig(st); const before = runState.requests.length
          await page.locator('.hmeta .linkbtn', { hasText: '清除筛选' }).first().click({ timeout: 8000 })
          await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(120)
          st = await collectRunsState(page); steps.push({ step: 'after-clear-status', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes, hmeta: st.hmeta })
        }
        await pmark(page, 'r5:kind-filter:start'); await markStart(page, 'kind-filter'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        await page.locator('.hseg .seg', { hasText: '视图同步' }).first().click({ timeout: 8000 })
        await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(150)
        sample.phases['kind-filter'] = now() - p0; await pmark(page, 'r5:kind-filter:end'); await markEnd(page, 'kind-filter')
        st = await collectRunsState(page); steps.push({ step: 'after-kind-view', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes, hmeta: st.hmeta })
      }
      // query 4: date from → 2026-12-10
      {
        {
          const prev = diagSig(st); const before = runState.requests.length
          await page.locator('.hseg .seg', { hasText: '全部' }).first().click({ timeout: 8000 })
          await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(120)
          st = await collectRunsState(page); steps.push({ step: 'after-kind-all', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes, hmeta: st.hmeta })
        }
        await pmark(page, 'r5:date-filter:start'); await markStart(page, 'date-filter'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        const di = page.locator('input[type="date"][aria-label="起始日期"]').first(); await di.fill('2026-12-10', { timeout: 8000 })
        await waitRunsAfterRequest(page, runState, before, prev, 25000, { anyRequest: true }); await sleep(150)
        sample.phases['date-filter'] = now() - p0; await pmark(page, 'r5:date-filter:end'); await markEnd(page, 'date-filter')
        st = await collectRunsState(page); steps.push({ step: 'after-date-from-2026-12-10', loaded: st.diag?.loadedCount ?? null, measuredKeyCount: st.diag?.measuredKeyCount ?? null, renderedRows: st.diag?.renderedRows ?? null, dom_nodes: st.dom_nodes, hmeta: st.hmeta })
      }
      sample.cache_steps = steps
      sample.state_after_flow = st
      sample.phases['rapid-scroll'] = null
    } else if (id === 'runs-b-100-flow') {
      await attachApiCatchAll(page, {})
      runState = await attachRunsMock(page, makeRunsItems(100), { singlePageFirst: true, pageSize: 100, total: true })
      if (tracing) trace = await startTrace(page)
      const t0 = now()
      await gotoWithRetry(page, ctx.base + RUNS_URL)
      await waitRunsLoaded(page, { expectCount: 100 })
      sample.phases.load = now() - t0
      await pmark(page, 'r5:load:end'); await markEnd(page, 'load')
      await raf2(page); await sleep(120); await sleep(RUNS_SETTLE_AFTER_LOAD_MS)
      let st = await collectRunsState(page); sample.state_loaded = st
      // search ACDOCA keyboard
      {
        const inp = page.locator('.hsearch-in').first(); await inp.waitFor({ state: 'visible', timeout: 8000 }); await inp.click({ timeout: 8000 }); await sleep(RUNS_SETTLE_AFTER_FOCUS_MS)
        // phase/search wall starts AFTER focus settle
        await pmark(page, 'r5:search:start'); await markStart(page, 'search'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        await inp.pressSequentially('ACDOCA', { delay: 35 })
        await waitRunsAfterRequest(page, runState, before, prev, 25000, { anyRequest: true, requestMatch: (r) => r.keyword === 'ACDOCA' }); await sleep(240)
        sample.phases.search = now() - p0; await pmark(page, 'r5:search:end'); await markEnd(page, 'search')
        st = await collectRunsState(page)
      }
      // status 失败
      {
        {
          const prev = diagSig(st); const before = runState.requests.length
          await page.locator('.hmeta .linkbtn', { hasText: '清除筛选' }).first().click({ timeout: 8000 })
          await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(120)
          st = await collectRunsState(page)
        }
        await pmark(page, 'r5:status-filter:start'); await markStart(page, 'status-filter'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        await page.locator('.hstatus-chip', { hasText: '失败' }).first().click({ timeout: 8000 })
        await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(150)
        sample.phases['status-filter'] = now() - p0; await pmark(page, 'r5:status-filter:end'); await markEnd(page, 'status-filter')
        st = await collectRunsState(page)
      }
      // kind 视图同步
      {
        {
          const prev = diagSig(st); const before = runState.requests.length
          await page.locator('.hmeta .linkbtn', { hasText: '清除筛选' }).first().click({ timeout: 8000 })
          await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(120)
          st = await collectRunsState(page)
        }
        await pmark(page, 'r5:kind-filter:start'); await markStart(page, 'kind-filter'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        await page.locator('.hseg .seg', { hasText: '视图同步' }).first().click({ timeout: 8000 })
        await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(150)
        sample.phases['kind-filter'] = now() - p0; await pmark(page, 'r5:kind-filter:end'); await markEnd(page, 'kind-filter')
        st = await collectRunsState(page)
      }
      // date filter
      {
        {
          const prev = diagSig(st); const before = runState.requests.length
          await page.locator('.hseg .seg', { hasText: '全部' }).first().click({ timeout: 8000 })
          await waitRunsAfterRequest(page, runState, before, prev, 25000); await sleep(120)
          st = await collectRunsState(page)
        }
        await pmark(page, 'r5:date-filter:start'); await markStart(page, 'date-filter'); const p0 = now(); const prev = diagSig(st); const before = runState.requests.length
        const di = page.locator('input[type="date"][aria-label="起始日期"]').first(); await di.fill('2026-12-10', { timeout: 8000 })
        await waitRunsAfterRequest(page, runState, before, prev, 25000, { anyRequest: true }); await sleep(150)
        sample.phases['date-filter'] = now() - p0; await pmark(page, 'r5:date-filter:end'); await markEnd(page, 'date-filter')
        st = await collectRunsState(page)
      }
      // scroll probe
      {
        await pmark(page, 'r5:rapid-scroll:start'); await markStart(page, 'rapid-scroll'); const p0 = now()
        sample.scroll = await realScrollTrajectory(page, { kind: 'runs', wheelSteps: 5, stepDelayMs: 24 })
        sample.phases['rapid-scroll'] = now() - p0; await pmark(page, 'r5:rapid-scroll:end'); await markEnd(page, 'rapid-scroll')
        st = await collectRunsState(page)
        // legacy R5 probe (same-method comparison for R5 regression "runs-b-100-flow scroll_blank_frames")
        const pp0 = now(); sample.scroll_probe = await scrollProbe(page, { kind: 'runs', durationMs: 1000, legs: 2 }); sample.phases['rapid-scroll-probe'] = now() - pp0
        await sleep(60); st = await collectRunsState(page)
      }
      sample.state_after_flow = st
    } else if (id.startsWith('runs-b-multibatch-')) {
      await attachApiCatchAll(page, {})
      runState = await attachRunsMock(page, makeRunsItems(1000), { pageSize: 100, total: true })
      if (tracing) trace = await startTrace(page)
      const t0 = now()
      await gotoWithRetry(page, ctx.base + RUNS_URL)
      await waitRunsLoaded(page, { expectCount: 100 })
      sample.phases.load = now() - t0
      await pmark(page, 'r5:load:end'); await markEnd(page, 'load')
      await raf2(page); await sleep(120); await sleep(RUNS_SETTLE_AFTER_LOAD_MS)
      let st = await collectRunsState(page); sample.state_loaded = st
      const appends = []
      for (let i = 1; i <= 9; i++) {
        await pmark(page, `r5:load-more:start`); // same phase name reused per append for trace; per-append durations recorded below
        const p0 = now(); const before = runState.requests.length; const prevLoaded = st.diag?.loadedCount ?? 0
        const btn = page.locator('.hmore button.btn-more').first()
        await btn.waitFor({ state: 'visible', timeout: 8000 })
        await btn.click({ timeout: 8000 })
        const tt = Date.now()
        while (runState.requests.length <= before && Date.now() - tt < 20000) await sleep(25)
        await page.waitForFunction((want) => {
          const d = window.__D2X_RUNS_VIRTUAL__ && window.__D2X_RUNS_VIRTUAL__.snapshot ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
          const loadBtn = document.querySelector('.hmore button.btn-more')
          if (document.querySelector('.hwait')) return false
          if (loadBtn && (loadBtn.disabled || loadBtn.getAttribute('aria-busy') === 'true')) return false
          return d && Number(d.loadedCount) >= want
        }, prevLoaded + 100, { timeout: 20000, polling: 50 })
        await raf2(page); await sleep(40)
        const dur = now() - p0
        st = await collectRunsState(page)
        const d = st.diag || {}
        appends.push({ append: i, ms: dur, loaded: d.loadedCount ?? null, renderedRows: d.renderedRows ?? null, dom_nodes: st.dom_nodes, measuredKeyCount: d.measuredKeyCount ?? null, updateStats: d.updateStats ?? d.lastUpdate ?? null, updateMode: d.updateStats?.mode ?? d.lastUpdate?.mode ?? null, groupEntryIndicesLength: d.groupEntryIndicesLength ?? null, diag_keys: Object.keys(d).filter((k) => /sticky|update|append|groupEntry|measured|pipeline|session/i.test(k)), pipeline_diag: pickR6Diag(d) })
      }
      sample.append_phases = appends
      sample.state_after_flow = st
      sample.phases['rapid-scroll'] = null
      // scroll after append: primary real wheel/keyboard + optional legacy R5 probe for same-method disposition
      await pmark(page, 'r5:scroll:start'); await markStart(page, 'scroll'); const ps0 = now()
      sample.scroll = await realScrollTrajectory(page, { kind: 'runs', wheelSteps: def.wheelSteps ?? 4, stepDelayMs: 18 })
      sample.phases.scroll = now() - ps0
      await pmark(page, 'r5:scroll:end'); await markEnd(page, 'scroll')
      await sleep(80)
      sample.state_after_scroll = await collectRunsState(page)
      if (def.probe) {
        const pp0 = now(); sample.scroll_probe = await scrollProbe(page, { kind: 'runs', durationMs: 1400, legs: 2 }); sample.phases['scroll-probe'] = now() - pp0
        await sleep(80); sample.state_after_probe = await collectRunsState(page)
      }
    } else if (id === 'runs-b-real') {
      // no mocks; real QA (static proxy baseline or QA after)
      if (tracing) trace = await startTrace(page)
      const t0 = now()
      await gotoWithRetry(page, ctx.base + RUNS_URL)
      await page.waitForFunction(() => !!document.querySelector('[data-hist-error]') || !!document.querySelector('.hmeta') || !!document.querySelector('.hwait') || document.querySelectorAll('.scroll [data-history-key]').length > 0, null, { timeout: 45000 }).catch(() => {})
      await sleep(800)
      sample.phases.load = now() - t0
      await pmark(page, 'r5:load:end'); await markEnd(page, 'load')
      let st = await collectRunsState(page)
      sample.state_loaded = st
      sample.error_state = st.hist_error
      if (!st.hist_error) {
        await waitRunsLoaded(page, { timeout: 30000 }).catch(() => {})
        await raf2(page); await sleep(120)
        st = await collectRunsState(page)
        sample.state_loaded = st
      }
      sample.state_after_flow = st
    }

    const prof = await readPageProfile(page)
    tt('after_read_profile')
    sample.profile_errors = prof ? prof.trimmed.errors : ['no profile']
    sample.profile_trim = prof ? prof.trimmed : null
    for (const ph of Object.keys(sample.phases)) {
      if (sample.phases[ph] == null) continue
      const seg = extractSegments(prof && prof.raw, ph, { phaseWallMs: sample.phases[ph], urlIncludes: '/api/runs/all' })
      if (seg) sample.phaseSegments[ph] = seg
    }
    if (prof && prof.raw) {
      const pm = prof.raw.marks || []
      const s = pm.find((m) => m.name === 'r5:load:start'), e = pm.find((m) => m.name === 'r5:load:end')
      if (s && e) {
        const fs = (prof.raw.fetch || []).filter((f) => f.start >= s.t - 2 && f.start <= e.t + 2)
        const txts = prof.raw.text || []
        sample.first_screen_api = fs.map((f) => {
          let pathname = f.url; try { pathname = new URL(f.url, 'http://x').pathname } catch {}
          const tr = txts.find((t) => t.url === f.url && t.start >= f.start - 2 && t.start <= (f.headersEnd || f.start) + 2000)
          return { path: pathname, start_t: round(f.start - s.t), headers_ms: round((f.headersEnd || f.start) - f.start), body_read_ms: tr ? round(tr.end - tr.start) : null, bytes: tr ? tr.bytes : null, status: f.status ?? null }
        })
      }
    }
    const stFinal = sample.state_after_flow || sample.state_after_scroll || sample.state_loaded || null
    sample.pipeline_diag = pickR6Diag(stFinal && stFinal.diag ? stFinal.diag : {})
    sample.index_chunk = stFinal?.index_chunk || null
    if (runState) sample.mock = { requests: runState.requests, items: runState.items.length, delay: runState.delay }
    tt('after_build_sample')
  } catch (e) {
    sample.error = String(e && e.stack ? e.stack : e).slice(0, 1800)
    sample.errors.push(sample.error)
  } finally {
    if (trace) {
      try {
        const raw = await stopTrace(trace)
        if (measured) {
          sample.trace_file = saveTrace(TRACE_DIR, PHASE, id, rep, raw)
          sample.trace = { summary: analyzeTrace(raw, 'r5') }
        }
      } catch (e) { sample.errors.push('trace: ' + String(e).slice(0, 300)) }
    }
    try { await context.close() } catch {}
  }
  tt('before_return')
  return sample
}

function deriveSampleMetrics(s) {
  const st = s.state_after_flow || s.state_after_scroll || s.state_loaded || null
  const d = st ? st.diag : null
  const lt = (s.profile_trim && s.profile_trim.longtasks) || []
  const loaf = (s.profile_trim && s.profile_trim.loaf) || []
  const evs = (s.profile_trim && s.profile_trim.events) || []
  const interactionEvs = evs.filter((e) => e.interactionId && e.interactionId > 0)
  const perf = st ? st.perf : null
  const inpV = perf && perf.inp && perf.inp.available && typeof perf.inp.value === 'number' ? perf.inp.value : null
  const inp = inpV != null ? inpV : interactionEvs.length ? round(Math.max(...interactionEvs.map((e) => e.duration))) : null
  const sc = s.scroll && s.scroll.ok ? s.scroll : null
  const sp = s.scroll_probe && s.scroll_probe.ok ? s.scroll_probe : null
  const tracePh = s.trace && s.trace.summary && s.trace.summary.phases ? s.trace.summary.phases : {}
  const scrollTrace = tracePh.scroll || tracePh['rapid-scroll'] || null
  const app = s.append_phases || []
  const sticky = d && d.sticky ? d.sticky : null
  const pf = s.profile_trim || {}
  return {
    load_ms: s.phases.load ?? null,
    search_ms: s.phases.search ?? null,
    status_filter_ms: s.phases['status-filter'] ?? null,
    kind_filter_ms: s.phases['kind-filter'] ?? null,
    date_filter_ms: s.phases['date-filter'] ?? null,
    rapid_scroll_ms: s.phases['rapid-scroll'] ?? null,
    dom_nodes: st ? st.dom_nodes : null,
    dom_nodes_after_scroll: s.state_after_scroll ? s.state_after_scroll.dom_nodes : null,
    rendered_rows_dom: st ? st.rows_dom : null,
    renderedRows: d ? d.renderedRows ?? null : null,
    loadedCount: d ? d.loadedCount ?? null : null,
    rowKeys_len: d && d.rowKeys ? d.rowKeys.length : null,
    groupEntryIndicesLength: d ? d.groupEntryIndicesLength ?? null : null,
    measuredKeyCount: d ? d.measuredKeyCount ?? null : null,
    heap_mb: st && st.memory ? round(st.memory.usedJSHeapSize / 1048576) : null,
    long_task_count: lt.length, long_task_max_ms: lt.length ? round(Math.max(...lt.map((x) => x.duration))) : 0, long_task_total_ms: round(lt.reduce((a, x) => a + x.duration, 0)),
    loaf_count: loaf.length, loaf_max_ms: loaf.length ? round(Math.max(...loaf.map((x) => x.duration))) : 0,
    event_timing_count: evs.length, event_timing_max_ms: evs.length ? round(Math.max(...evs.map((e) => e.duration))) : null, inp_ms: inp,
  scroll_frame_gap_max_ms: sc ? sc.max_frame_gap_ms ?? sc.frame_gap_max_ms ?? null : null,
  scroll_frame_gap_median_ms: sc ? sc.frame_gap_median_ms ?? null : null,
  scroll_frame_gap_p95_ms: sc ? sc.frame_gap_p95_ms ?? null : null,
  scroll_blank_frames: sc ? sc.blank_frames : null,
  scroll_blank_ratio: sc ? sc.blank_ratio ?? null : null,
  scroll_max_consecutive_blank_frames: sc ? sc.max_consecutive_blank_frames ?? null : null,
  scroll_duplicate_frames: sc ? sc.duplicate_frames : null,
  scroll_overlap_frames: sc ? sc.overlap_frames : null,
  scroll_max_rows_in_dom: sc ? sc.max_rows_in_dom ?? sc.max_rendered_rows ?? null : null,
  scroll_max_rendered_rows: sc ? sc.max_rendered_rows ?? null : null,
  scroll_max_visible_rows: sc ? sc.max_visible_rows : null,
  scroll_duration_ms: sc ? sc.duration_ms : null,
  scroll_frames: sc ? sc.frames ?? null : null,
  scroll_wheel_steps: sc ? sc.wheel_steps ?? null : null,
  scroll_wheel_input_ms: sc && sc.input_timing_ms ? sc.input_timing_ms.wheel ?? null : null,
  scroll_keyboard_input_ms: sc && sc.input_timing_ms ? sc.input_timing_ms.keyboard ?? null : null,
  scroll_event_count: (pf.scrollEvents || []).length,
  scroll_handler_self_ms: s.trace && s.trace.summary ? s.trace.summary.scroll_handler_self_ms ?? null : null,
  scroll_handler_calls: s.trace && s.trace.summary ? s.trace.summary.scroll_handler_calls ?? null : null,
  scroll_phase_script_self_ms: scrollTrace ? scrollTrace.script_self_ms ?? null : null,
  scroll_phase_layout_self_ms: scrollTrace ? scrollTrace.layout_self_ms ?? null : null,
  scroll_phase_paint_self_ms: scrollTrace ? scrollTrace.paint_self_ms ?? null : null,
  scroll_phase_long_task_total_ms: scrollTrace ? scrollTrace.long_task_total_ms ?? null : null,
  scroll_phase_long_task_max_ms: scrollTrace ? scrollTrace.long_task_max_ms ?? null : null,
  scroll_probe_blank_frames: sp ? sp.blank_frames : null,
  scroll_probe_frame_gap_max_ms: sp ? sp.max_frame_gap_ms : null,
  scroll_probe_duplicate_frames: sp ? sp.duplicate_frames : null,
  scroll_probe_overlap_frames: sp ? sp.overlap_frames : null,
  scroll_probe_max_rows_in_dom: sp ? sp.max_rows_in_dom : null,
  scroll_probe_frames: sp ? sp.frames : null,
  scroll_probe_duration_ms: sp ? sp.duration_ms : null,
    sticky_lastComparisons: sticky ? sticky.lastComparisons ?? null : null,
    sticky_lastVisitedGroups: sticky ? sticky.lastVisitedGroups ?? null : null,
    sticky_groupCount: sticky ? sticky.groupCount ?? null : null,
    sticky_lookupCount: sticky ? sticky.lookupCount ?? null : null,
    sticky_maxComparisons: sticky ? sticky.maxComparisons ?? null : null,
    sticky_totalComparisons: sticky ? sticky.totalComparisons ?? null : null,
    sticky_entriesScanned: sticky ? sticky.entriesScanned ?? null : null,
    append_total_ms: app.length ? round(app.reduce((a, x) => a + x.ms, 0)) : null,
    append_max_ms: app.length ? round(Math.max(...app.map((x) => x.ms))) : null,
    append_median_ms: app.length ? stats(app.map((x) => x.ms)).median : null,
    cache_final_measuredKeyCount: s.cache_steps ? s.cache_steps[s.cache_steps.length - 1].measuredKeyCount : null,
    cache_max_measuredKeyCount: s.cache_steps ? Math.max(...s.cache_steps.map((x) => x.measuredKeyCount ?? 0)) : null,
    cache_initial_measuredKeyCount: s.cache_steps ? s.cache_steps[0].measuredKeyCount : null,
    trace_script_self_ms: s.trace ? round(Object.values(tracePh).reduce((a, p) => a + (p.script_self_ms || 0), 0)) : null,
    trace_style_layout_self_ms: s.trace ? round(Object.values(tracePh).reduce((a, p) => a + (p.style_layout_self_ms || 0), 0)) : null,
    trace_long_task_max_ms: s.trace && s.trace.summary ? s.trace.summary.long_task_max_ms : null,
    api_count_total: st ? (st.api_resources || []).length : null,
    index_chunk: s.index_chunk || null,
  }
}
const METRIC_KEYS = ['load_ms', 'search_ms', 'status_filter_ms', 'kind_filter_ms', 'date_filter_ms', 'rapid_scroll_ms', 'dom_nodes', 'dom_nodes_after_scroll', 'rendered_rows_dom', 'renderedRows', 'loadedCount', 'rowKeys_len', 'groupEntryIndicesLength', 'measuredKeyCount', 'heap_mb', 'long_task_count', 'long_task_max_ms', 'long_task_total_ms', 'loaf_count', 'loaf_max_ms', 'event_timing_count', 'event_timing_max_ms', 'inp_ms', 'scroll_frame_gap_max_ms', 'scroll_frame_gap_median_ms', 'scroll_frame_gap_p95_ms', 'scroll_blank_frames', 'scroll_blank_ratio', 'scroll_max_consecutive_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_max_rows_in_dom', 'scroll_max_rendered_rows', 'scroll_max_visible_rows', 'scroll_duration_ms', 'scroll_frames', 'scroll_wheel_steps', 'scroll_wheel_input_ms', 'scroll_keyboard_input_ms', 'scroll_event_count', 'scroll_handler_self_ms', 'scroll_handler_calls', 'scroll_phase_script_self_ms', 'scroll_phase_layout_self_ms', 'scroll_phase_paint_self_ms', 'scroll_phase_long_task_total_ms', 'scroll_phase_long_task_max_ms', 'scroll_probe_blank_frames', 'scroll_probe_frame_gap_max_ms', 'scroll_probe_duplicate_frames', 'scroll_probe_overlap_frames', 'scroll_probe_max_rows_in_dom', 'scroll_probe_frames', 'scroll_probe_duration_ms', 'sticky_lastComparisons', 'sticky_lastVisitedGroups', 'sticky_groupCount', 'sticky_lookupCount', 'sticky_maxComparisons', 'sticky_totalComparisons', 'sticky_entriesScanned', 'append_total_ms', 'append_max_ms', 'append_median_ms', 'cache_final_measuredKeyCount', 'cache_max_measuredKeyCount', 'cache_initial_measuredKeyCount', 'trace_script_self_ms', 'trace_style_layout_self_ms', 'trace_long_task_max_ms', 'api_count_total']

function aggregateScenario(id, samples, def) {
  const measured = samples.filter((s) => s.measured)
  const ok = measured.filter((s) => !s.error)
  const metrics = {}
  for (const k of METRIC_KEYS) metrics[k] = stats(ok.map((s) => deriveSampleMetrics(s)[k]))
  const segStats = {}
for (const ph of ['load', 'search', 'status-filter', 'kind-filter', 'date-filter', 'rapid-scroll', 'rapid-scroll-probe', 'scroll', 'scroll-probe']) {
    const segs = ok.map((s) => (s.phaseSegments || {})[ph]).filter(Boolean)
    if (!segs.length) continue
    segStats[ph] = {
      n: segs.length,
      phase_page_ms: stats(segs.map((x) => x.phase_page_ms)), node_wall_ms: stats(segs.map((x) => x.node_wall_ms)),
      typing_and_overhead_before_debounce_ms: stats(segs.map((x) => x.typing_and_overhead_before_debounce_ms)),
      input_to_debounce_ms: stats(segs.map((x) => x.input_to_debounce_ms)), debounce_to_api_start_ms: stats(segs.map((x) => x.debounce_to_api_start_ms)),
      api_headers_ms: stats(segs.map((x) => (x.api ? x.api.headers_ms : null))), body_read_ms: stats(segs.map((x) => (x.api ? x.api.body_read_ms : null))), json_parse_ms: stats(segs.map((x) => (x.api ? x.api.json_parse_ms : null))),
      post_parse_to_first_mutation_ms: stats(segs.map((x) => x.post_parse_to_first_mutation_ms)), mutation_window_ms: stats(segs.map((x) => x.mutation_window_ms)), last_mutation_to_phase_end_ms: stats(segs.map((x) => x.last_mutation_to_phase_end_ms)),
      api_count_in_phase: stats(segs.map((x) => x.api_count_in_phase)), segments: segs,
    }
  }
  const appendStats = {}
  const appSamples = ok.filter((s) => Array.isArray(s.append_phases) && s.append_phases.length)
  if (appSamples.length) {
    for (let i = 0; i < appSamples[0].append_phases.length; i++) {
      const arr = appSamples.map((s) => s.append_phases[i]).filter(Boolean)
appendStats[`append-${i + 1}`] = { ms: stats(arr.map((x) => x.ms)), loaded: stats(arr.map((x) => x.loaded)), renderedRows: stats(arr.map((x) => x.renderedRows)), measuredKeyCount: stats(arr.map((x) => x.measuredKeyCount)), updateModes: [...new Set(arr.map((x) => x.updateMode).filter(Boolean))], updateStatsSample: arr[0]?.updateStats || null, pipelineDiagSample: arr[0]?.pipeline_diag || null }
    }
  }
  const cacheSteps = ok.filter((s) => Array.isArray(s.cache_steps) && s.cache_steps.length).map((s) => s.cache_steps)
  const cacheStats = cacheSteps.length ? cacheSteps[0].map((_, i) => ({ step: cacheSteps[0][i].step, n: cacheSteps.length, measuredKeyCount: stats(cacheSteps.map((c) => c[i]?.measuredKeyCount ?? null)), loaded: stats(cacheSteps.map((c) => c[i]?.loaded ?? null)), renderedRows: stats(cacheSteps.map((c) => c[i]?.renderedRows ?? null)), dom_nodes: stats(cacheSteps.map((c) => c[i]?.dom_nodes ?? null)) })) : []
  return {
  id, category: samples[0]?.category || null, viewport: samples[0]?.viewport || def?.viewport || 'desktop', viewport_size: samples[0]?.viewport_size || null, warmup_runs: def?.warmup ?? WARMUP, measured_runs_planned: def?.runs ?? MEASURED, measured_runs_completed: measured.length, measured_runs_ok: ok.length,
    anomalies: samples.filter((s) => s.error).map((s) => ({ rep: s.rep, measured: s.measured, error: s.error })),
    metrics, phase_segments: segStats, append_phases: appendStats, cache_steps: cacheStats,
    real_error_state: id === 'runs-b-real' ? (ok[0]?.error_state || null) : undefined,
    samples,
    trace: { traced_samples: samples.filter((s) => s.trace_file).length, files: samples.filter((s) => s.trace_file).map((s) => ({ rep: s.rep, ...s.trace_file })), top_functions_all: (() => { const m = new Map(); for (const s of ok) for (const f of (s.trace?.summary?.top_functions || [])) { const k = `${f.name}|${f.url}`; const c = m.get(k) || { ...f, self_ms: 0, count: 0 }; c.self_ms = round(c.self_ms + f.self_ms); c.count += f.count; m.set(k, c) } return [...m.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 10) })(), },
  }
}

async function main() {
  const startedAt = new Date().toISOString()
  const { pw, version: pwVersion } = loadPlaywright()
  const sourceStart = collectSourceState({ exclude: ['docs/audit', 'data/_testtmp'] })
  const env = collectEnvironment({ version: pwVersion, module: 'playwright' })
  const failures = []; const warnings = []
  const distId = existsSync(path.join(DIST_DIR, 'index.html')) ? readDistIdentity(DIST_DIR) : null
  let staticSrv = null; let base
  if (PHASE === 'baseline') {
    if (EXPLICIT_BASE) base = EXPLICIT_BASE
    else { staticSrv = await startStaticProxy(DIST_DIR, QA_BASE); base = staticSrv.url }
  } else base = EXPLICIT_BASE || QA_BASE

  const readServed = async () => {
    const html = await (await fetch(base + '/')).text()
    const m = html.match(/assets\/index-[^"]+\.js/)
    let jsSha = null, jsPath = null, jsBytes = null
    if (m) { const b = Buffer.from(await (await fetch(base + '/' + m[0])).arrayBuffer()); jsSha = createHash('sha256').update(b).digest('hex'); jsPath = '/' + m[0]; jsBytes = b.length }
    return { base: staticSrv ? '(internal static snapshot)' : base, index_html_sha256: createHash('sha256').update(Buffer.from(html)).digest('hex'), index_js_path: jsPath, index_js_sha256: jsSha, index_js_bytes: jsBytes }
  }
  const served = await readServed().catch((e) => ({ error: String(e) }))
  const baselineExpected = distId && distId.index_js ? distId.index_js.sha256 : null
  if (PHASE === 'baseline' && distId && served.index_js_sha256 !== baselineExpected) failures.push({ id: 'BASELINE-BUILD-MISMATCH', message: `served JS ${served.index_js_sha256} != snapshot ${baselineExpected}` })
  if (PHASE === 'after' && baselineExpected && served.index_js_sha256 === baselineExpected) failures.push({ id: 'AFTER-STILL-BASELINE', message: 'after served identical baseline JS' })
  const baselineChunk = distId && distId.index_js ? distId.index_js.path.split('/').pop() : null
  const afterChunk = served.index_js_path ? served.index_js_path.split('/').pop() : null
  const defs = Object.fromEntries(Object.entries(SCENARIO_DEFS).map(([k, v]) => [k, { ...v, id: k }]))
  if (args.runs) for (const d of Object.values(defs)) d.runs = Math.max(1, Number(args.runs))
  if (args.warmup !== undefined) for (const d of Object.values(defs)) d.warmup = Math.max(0, Number(args.warmup))
  if (args['runs-5000']) for (const d of Object.values(defs)) if (/loaded-5000-desktop/.test(d.id)) d.runs = Math.max(1, Number(args['runs-5000']))
  if (args['runs-desktop']) for (const d of Object.values(defs)) if (d.viewport === 'desktop' && d.category !== 'B') d.runs = Math.max(1, Number(args['runs-desktop']))
  if (args['runs-mobile']) for (const d of Object.values(defs)) if (d.viewport === 'mobile') d.runs = Math.max(1, Number(args['runs-mobile']))
  const selected = SCENARIO_IDS.filter((id) => (!ONLY || ONLY.includes(id)))
  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1'] })
  const allSamples = []; const scenarios = []
  try {
    for (const id of selected) {
      const samples = []
      console.log(`[r6 runs] ${PHASE} ${id} ...`)
      const def = defs[id]
      const nMeas = def.runs ?? MEASURED
      const nWarm = def.warmup ?? WARMUP
      for (let rep = 0; rep <= nMeas + (nWarm - 1); rep++) {
        const measured = rep >= nWarm
        const repNo = measured ? rep - nWarm + 1 : rep + 1
        const s = await runScenario(browser, def, repNo, measured, { base })
        s.data_source = id.startsWith('runs-a-loaded') ? { kind: 'mocked', viewport: def.viewport, note: 'A loaded-state：non-contract 单响应超大夹具（一次返回 N 条）仅用于已加载 N 条 UI/滚动/sticky 诊断对比；/api/** 全 mock；真实 Playwright mouse.wheel/keyboard 驱动滚动（rAF 监测只作补充）；不代表真实分页加载/真实 Doris' } : id === 'runs-b-real' ? { kind: 'mixed', note: 'B real QA：真实 /api/runs/all（QA 旧 dist+proxy vs 新 build）；kind=all 若 Doris 503 则记录 error_state 不作性能对比；无写操作' } : { kind: 'mocked', viewport: def.viewport, note: 'B mock：/api/runs/all cursor 100/批 多批（1000）或 100 单页；/api/** mock；真实 Playwright locator click load-more + mouse.wheel/keyboard scroll；不代表真实 Doris' }
        samples.push(s); allSamples.push(s)
        if (s.error) { failures.push({ id: 'SAMPLE-ERROR', scenario: id, rep: repNo, measured, message: s.error.slice(0, 400) }); console.log(`  rep ${repNo}${measured ? '' : ' warmup'} ERROR ${s.error.split('\n')[0]}`); continue }
        const m = deriveSampleMetrics(s)
        if (measured) console.log(`  rep ${repNo} ok load=${m.load_ms}ms dom=${m.dom_nodes} rows=${m.renderedRows ?? m.rendered_rows_dom} loaded=${m.loadedCount ?? 'n/a'} heap=${m.heap_mb} ltMax=${m.long_task_max_ms} realGap=${m.scroll_frame_gap_max_ms ?? 'n/a'} ${
          'realBlank='}${m.scroll_blank_frames ?? 'n/a'}/${m.scroll_blank_ratio ?? 'n/a'} maxConsec=${m.scroll_max_consecutive_blank_frames ?? 'n/a'} probeBlank=${m.scroll_probe_blank_frames ?? 'n/a'} probeGap=${m.scroll_probe_frame_gap_max_ms ?? 'n/a'}${m.search_ms != null ? ` search=${m.search_ms}` : ''}${m.append_total_ms != null ? ` appendTotal=${m.append_total_ms}` : ''}${id === 'runs-b-real' ? ` errorState=${s.error_state || 'none'}` : ''}`)
      }
      const agg = aggregateScenario(id, samples, def)
      scenarios.push(agg)
      if (agg.measured_runs_ok !== nMeas) failures.push({ id: 'SAMPLE-COUNT', scenario: id, message: `有效 measured ${agg.measured_runs_ok}/${nMeas}` })
      if (!NO_TRACE && agg.trace.traced_samples !== nMeas) failures.push({ id: 'TRACE-MISSING', scenario: id, message: `trace ${agg.trace.traced_samples}/${nMeas}` })
    }
  } finally {
    await browser.close().catch(() => {})
    if (staticSrv) await staticSrv.close().catch(() => {})
  }
  for (const s of allSamples) {
    if (!s.index_chunk) continue
    if (PHASE === 'baseline' && baselineChunk && s.index_chunk !== baselineChunk) failures.push({ id: 'SAMPLE-WRONG-BUILD', scenario: s.scenario, rep: s.rep, message: `${s.index_chunk} != baseline ${baselineChunk}` })
    if (PHASE === 'after' && baselineChunk && s.index_chunk === baselineChunk) failures.push({ id: 'SAMPLE-STILL-BASELINE', scenario: s.scenario, rep: s.rep, message: `still baseline chunk ${baselineChunk}` })
  }
  const sourceEnd = collectSourceState({ exclude: ['docs/audit', 'data/_testtmp'] })
  const sourceStable = sourceStart.source_fingerprint_sha256 === sourceEnd.source_fingerprint_sha256
  const report = {
    schema: 'data2x.frontend-perf-round6-runs/v1', suite: 'runs', phase: PHASE, started_at: startedAt, finished_at: new Date().toISOString(), command: commandInfo(),
    exit_code: failures.length ? 1 : 0, status: failures.length ? 'failed' : 'passed',
    git_head: sourceEnd.git_head, git_branch: sourceEnd.git_branch, worktree_clean: sourceEnd.worktree_clean, source_state: sourceEnd.source_state, source_stable: sourceStable, source: { start: sourceStart, end: sourceEnd }, code_head: sourceEnd.git_head, source_fingerprint_sha256: sourceEnd.source_fingerprint_sha256,
    environment: {
      browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: EDGE, version: null }, launch_args: ['--disable-gpu', '--force-device-scale-factor=1'], node: process.version, playwright: pwVersion,
      os: env.os, cpu: { hardware_concurrency: env.os?.cpus?.length ?? null, cpus: env.os?.cpus ?? null }, total_memory_mb: env.os?.total_memory_mb ?? null,
      gpu: { real_gpu: false, rendering: 'software (SwiftShader / ANGLE)', note: 'headless Edge + --disable-gpu；真实 GPU=false；实验室数据非真实用户/RUM' },
      viewport: 'desktop 1440x900 + mobile 390x844', viewports: VIEWPORTS, dpr: 1, locale: 'zh-CN', color_scheme: 'light', warmup_runs: WARMUP, measured_runs: 'per-scenario: desktop loaded 10 (5000 can be 20 via --runs-5000), mobile loaded 5, multibatch desktop 10 / mobile 5, flows 5', fresh_context_per_sample: true, trace: NO_TRACE ? 'disabled' : 'CDP gzip per measured sample',
    },
    build: { baseline_snapshot: distId ? { dist_dir: distId.dist_dir, index_html_sha256: distId.index_html.sha256, index_chunk: distId.index_js?.path.split('/').pop(), index_js_sha256: distId.index_js?.sha256, index_js_bytes: distId.index_js?.bytes } : null, served, served_index_chunk: afterChunk, baseline_chunk: baselineChunk, served_matches_baseline_snapshot: !!(baselineExpected && served.index_js_sha256 === baselineExpected), note: 'baseline=内置静态 server 服务 r6-baseline-dist 快照；after=QA 18877 最终 build；每样本 index_chunk 校验。' },
    data_source: { phase: PHASE, A_loaded: 'mocked (/api/** all mocked; oversized loaded-state fixture)', A_cache: 'mocked (/api/runs/all cursor 100/page, 1000 items)', B_100: 'mocked 100 single page', B_1000_multi: 'mocked 1000, 10 batches x100', B_real: 'real QA /api/runs/all (503 error_state if Doris unavailable; not scored)' },
    scenario_ids: selected,
    runs_inp_note: 'Round6：Runs 搜索 INP n≥20 若 perf-trace 产出 frontend-runs-inp-round6-* 则引用；本 harness runs-b-100-flow n=5 只作端到端/分段参考，不替代 n=20 INP。Jobs B INP n≥20 由 pagination-web 的 docs/audit/frontend-jobs-inp-round6-{baseline,after}.json 负责，不在此重复采样。',
    method_info: { runs_settle_after_load_ms: RUNS_SETTLE_AFTER_LOAD_MS, runs_settle_after_focus_before_keyboard_ms: RUNS_SETTLE_AFTER_FOCUS_MS, note: 'baseline/after 使用完全相同的固定 settle 协议（加载完成→等待 3000ms→交互；搜索框 click/focus 后→等待 1000ms→pressSequentially 真实键盘）。固定等待不计入 phase 墙钟（load 的 markEnd 在 settle 前；搜索 phase 在 focus settle 之后开始）。perf-trace 的 Runs INP n=20 独立采样另有自己的 settle 记录。' },
    summary: { scenarios: scenarios.length, expected_scenarios: SCENARIO_IDS.length, measured_runs_planned_total: selected.reduce((n, id) => n + (defs[id]?.runs ?? MEASURED), 0), warmup_runs: WARMUP, valid_measured_samples: scenarios.reduce((n, s) => n + s.measured_runs_ok, 0), trace_files: scenarios.reduce((n, s) => n + s.trace.files.length, 0), anomalies: allSamples.filter((s) => s.error).map((s) => ({ scenario: s.scenario, rep: s.rep, measured: s.measured, error: s.error })), failures: failures.length, warnings: warnings.length },
    limitations: [
      'R6 方法：A Runs 滚动主指标由真实 Playwright page.mouse.wheel（指针滚轮）+ locator.focus + 键盘 End/Home/PageDown 驱动；页内 rAF 监测器只作补充观测（其自身开销包含在 frame gap 中；baseline/after 同法；不是纯用户帧）。桌面 1440×900、移动 390×844（headless，非物理触屏）。R5 同款 JS rAF scroll-probe 仅作 desktop 子集同口径对照（scroll_probe_*）。',
      'R6 A loaded-state 仍为 oversized non-contract 单响应夹具（Runs 1000/5000/10000；Jobs 50..2500+500-child）；不代表真实 cursor API 性能；25000 追加与 1k/5k/10k/25k×50/100 的 append pipeline 计数引用 perf-trace owner 诊断（frontend-runs-pipeline-round6-* / session diagnostics），不重复造；独立 B mock-cursor 多批 100/批×10 到 1000。',
      'headless Edge + --disable-gpu；WebGL 为 SwiftShader 软件渲染（real_gpu=false）；实验室单机数据 ≠ 真实 GPU / 真实用户 RUM P75/P95。',
      'A loaded-state 1000/5000/10000 使用 non-contract 单响应超大夹具（一次返回 N 条；Round4 runs-5000 同类压力夹具）——仅用于“已加载 N 条”的 UI/滚动/sticky 诊断对比，不代表真实 cursor 每批 100 的加载性能；真实分页见 runs-b-1000-multibatch 与 runs-b-100。',
      'A cache 用正常 100/批 cursor 契约（1000 数据集）；每次查询重置后仅加载当前查询首页 100 条；baseline Round4 无 measured prune 逻辑，after 预期保留当前查询 key（以实测为准）。',
      'runs-b-real 在 QA Doris 不可用时 /api/runs/all 按契约 503 fail-closed → 记录 error_state，不作为性能对比/回归；真实 QA 有数据时才记录 load 指标。',
      'B mock 使用确定性 100 / 1000 条数据（table/view/chain 混合 + 日期分组 + ACDOCA/VBAK）；非真实 Doris/HANA 数据分布；所有 /api/** mock（包括 /api/runs、/api/runs/all）。',
      'Runs INP n≥10–20 真实键盘输入由 perf-trace 产出（scripts/frontend_runs_inp_round5.mjs → docs/audit/frontend-runs-inp-round5-{baseline,after}.json + traces）；本文件 runs-b-100-flow 的 INP 仅 n=5 且只作端到端/分段参考；compare 报告会引用 perf-trace 的 n=20 INP 结果并注明 producer。',
      'Round4 baseline 的 __D2X_RUNS_VIRTUAL__.snapshot() 不含 sticky 计数/updateStats/appendHistory；这些字段在 baseline 为 null（如实 N/A，不伪造 baseline 数值）；after 的诊断计数用于证明 O(log G)/append fast-path，oplog 结论还依赖 perf-trace 的单测/组件诊断。',
      'P95 nearest-rank；n=5 时 P95=max，仅作实验室参考；不是 RUM percentile。C 的 normalize/index + Vue render 以 post-parse→DOM mutation 窗口合并报告；paint/presentation 以 trace style_layout self + rAF/scroll/frame/INP 补充。',
      'trace 归因基于 CDP 主线程宏任务≥50ms；长任务边界/自时间归因有误差；原始 trace 全保留。所有原始样本（含异常/超时）保留。',
    ],
    scenarios, failures, warnings,
  }
  mkdirSync(path.dirname(OUT), { recursive: true }); writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[r6 runs] ${PHASE} summary: scenarios=${scenarios.length}/${SCENARIO_IDS.length} valid=${report.summary.valid_measured_samples} traces=${report.summary.trace_files} failures=${failures.length} exit=${report.exit_code}`)
  console.log(`served=${served.index_js_path} sha=${String(served.index_js_sha256).slice(0, 16)} baseline=${baselineChunk} source=${sourceEnd.source_state}/${sourceStable}`)
  if (failures.length) for (const f of failures.slice(0, 10)) console.log('  FAIL', f.scenario || '', f.id, String(f.message || '').slice(0, 220))
  console.log('JSON:', OUT)
  process.exit(report.exit_code)
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(2) })
