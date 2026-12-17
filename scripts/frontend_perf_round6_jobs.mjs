#!/usr/bin/env node
/**
 * Round6 PERF-FAIR-07 — Jobs fair benchmark (R5 harness adapted for R6; Jobs B INP n>=20 owned by pagination-web frontend-jobs-inp-round6-*) (A same-workload UI / B end-to-end flows / C segmented diagnosis).
 * New file; does NOT modify product code or Round4 evidence. Baseline is served from a static snapshot
 * (data/_testtmp/r6-baseline-dist) by an internal static server; after uses the QA final build.
 *
 * A (same loaded rows, all /api mocked): loose jobs loaded 50 / 100 / 500 / 1000 / 2500 (oversized single
 *    response fixture, page size remains 50; fixture is ONLY for loaded-state render/scroll comparison),
 *    plus one 500-child group (1 header + 500 children). n=5 measured + 1 warmup.
 * B: jobs-b-real-flow (old dist static+proxy to QA vs after QA; real QA read-only) and
 *    jobs-b-mock-flow-2000 (mock 2000 dataset, 50/page cursor; load→load-more→search→status→reset→scroll).
 * C: segments derived from injected profiler (input→debounce, fetch headers, body read, JSON.parse,
 *    DOM mutation window, e2e wall) + per-endpoint first-screen API timings + trace attribution.
 *
 * Usage:
 *   node scripts/frontend_perf_round5_jobs.mjs --phase=baseline --runs=5 --warmup=1
 *   node scripts/frontend_perf_round5_jobs.mjs --phase=after --runs=5 --warmup=1
 *   --only=jobs-a-loose-50,jobs-b-real-flow  --no-trace  --out= --traces=  --base=http://127.0.0.1:18877
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  loadPlaywright, collectSourceState, sourceReportFields, collectEnvironment, commandInfo,
} from './lib/audit-meta.mjs'
import {
  parseArgs, stats, sleep, round, now, raf2, markStart, markEnd, gotoWithRetry,
  startTrace, stopTrace, saveTrace, analyzeTrace,
  installProfile, readProfile, extractSegments, pmark,
  scrollProbe, attachApiCatchAll,
  readDistIdentity, startStaticProxy, relPath,
} from './lib/perf-round6-lib.mjs'
import { makeJobsDataset, attachJobsMocks } from './lib/perf-round4-jobsform.mjs'

const args = parseArgs()
const PHASE = String(args.phase || 'baseline').toLowerCase()
if (!['baseline', 'after'].includes(PHASE)) { console.error('--phase must be baseline|after'); process.exit(2) }
const MEASURED = Math.max(1, Number(args.runs ?? 5))
const WARMUP = Math.max(0, Number(args.warmup ?? 1))
const NO_TRACE = !!args['no-trace']
const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const REPO = process.cwd()
const OUT = path.resolve(String(args.out || `docs/audit/frontend-perf-round6-jobs-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || 'docs/audit/frontend-perf-round6-traces/jobs'))
const DIST_DIR = path.resolve(String(args['static-dist'] || 'data/_testtmp/r6-baseline-dist'))
const QA_BASE = String(args.qa || args.upstream || 'http://127.0.0.1:18877').replace(/\/$/, '')
const EXPLICIT_BASE = args.base ? String(args.base).replace(/\/$/, '') : null
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const SCENARIO_IDS = [
  'jobs-a-loose-50', 'jobs-a-loose-100', 'jobs-a-loose-500', 'jobs-a-loose-1000', 'jobs-a-loose-2500',
  'jobs-a-group500', 'jobs-b-real-flow', 'jobs-b-mock-flow-2000',
]
const A_SIZES = { 'jobs-a-loose-50': 50, 'jobs-a-loose-100': 100, 'jobs-a-loose-500': 500, 'jobs-a-loose-1000': 1000, 'jobs-a-loose-2500': 2500 }

function makeLooseJobs(n, seedJobs) {
  const template = (seedJobs || []).find((j) => j && Array.isArray(j.tables) && j.tables.length) || (seedJobs || [])[0] || {}
  const out = []
  for (let i = 0; i < n; i++) {
    out.push({
      ...template,
      id: 900000 + i,
      name: `R5 Mock ${String(i + 1).padStart(4, '0')} · ${['订单同步', '库存快照', '客户主数据', '财务对账', '物料主数据'][i % 5]}${i % 7 === 0 ? ' · ACDOCA' : ''}`,
      enabled: i % 3 !== 0,
      parent_id: null,
      tables: Array.isArray(template.tables) ? template.tables.slice(0, 1).map((t) => ({ ...t })) : [],
      cron: '',
    })
  }
  return out
}
function makeGroup500(seedJobs) {
  const template = (seedJobs || []).find((j) => j && Array.isArray(j.tables) && j.tables.length) || (seedJobs || [])[0] || {}
  const parent = { ...template, id: 950000, name: 'R5 Mock 大组 · 总任务（500 子任务）', enabled: true, parent_id: null, tables: [], cron: '' }
  const kids = []
  for (let i = 0; i < 500; i++) kids.push({ ...template, id: 950001 + i, name: `R5 Mock 大组 · 子任务 ${String(i + 1).padStart(3, '0')}`, enabled: i % 3 !== 0, parent_id: 950000, tables: Array.isArray(template.tables) ? template.tables.slice(0, 1).map((t) => ({ ...t })) : [], cron: '' })
  return { parent, kids }
}
async function getSeedJobs(base) {
  try {
    const r = await fetch(base + '/api/jobs')
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    const list = Array.isArray(j) ? j : Array.isArray(j && j.items) ? j.items : []
    if (list.length) return list
  } catch (e) { /* fall through */ }
  return []
}

function jobsUrl() { return '/jobs?perf=1&perf-interval=60000' }

async function waitJobsReady(page, { expectLoaded = null, expectRowsBaseline = null, timeout = 150000 } = {}) {
  await page.waitForFunction(({ expectLoaded, expectRowsBaseline }) => {
    const root = document.querySelector('.jobs-page') || document.body
    const loadedAttr = root ? root.getAttribute('data-jobs-loaded') : null
    const loaded = loadedAttr != null ? Number(loadedAttr) : null
    const diag = window.__D2X_JOBS_VIRTUAL__ && typeof window.__D2X_JOBS_VIRTUAL__.snapshot === 'function' ? window.__D2X_JOBS_VIRTUAL__.snapshot() : null
    const rows = document.querySelectorAll('.jobs-list .jr, .jobs-vlist .jr, .vrow .jr').length
    const loading = root ? root.getAttribute('data-jobs-loading') === '1' : false
    const loadingMore = root ? root.getAttribute('data-jobs-loading-more') === '1' : false
    if (loading || loadingMore) return false
    if (diag && diag.virtualized) {
      const le = Number(diag.loadedEntries)
      if (expectLoaded != null && Number.isFinite(le) && le < expectLoaded) return false
      return Number(diag.renderedRows) > 0 || rows > 0
    }
    const isVirtual = !!document.querySelector('[data-jobs-virtual-scroll], .jobs-vlist')
    if (isVirtual) {
      // after Round5 virtual list without/while diag hook: loaded attr is authoritative, DOM rows are only the window
      if (expectLoaded != null && loaded != null && loaded < expectLoaded) return false
      return rows > 0 || !!document.querySelector('.vrow')
    }
    if (!rows) return false
    if (expectRowsBaseline != null) return rows >= expectRowsBaseline
    if (expectLoaded != null && loaded != null) return loaded >= expectLoaded
    return true
  }, { expectLoaded, expectRowsBaseline }, { timeout, polling: 100 })
  await raf2(page)
}

async function collectState(page) {
  return await page.evaluate(() => {
    const root = document.querySelector('.jobs-page') || document.body
    const rows = [...document.querySelectorAll('.jobs-list .jr, .jobs-vlist .jr, .vrow .jr')]
    const entries = [...document.querySelectorAll('.jobs-list .gcard, .jobs-list .jobcard, .jobs-vlist .gcard, .jobs-vlist .jobcard, .vrow .gcard, .vrow .jobcard')]
    const diag = window.__D2X_JOBS_VIRTUAL__ && typeof window.__D2X_JOBS_VIRTUAL__.snapshot === 'function' ? window.__D2X_JOBS_VIRTUAL__.snapshot() : null
    let perf = null
    try { perf = window.__d2xPerf && typeof window.__d2xPerf.snapshot === 'function' ? window.__d2xPerf.snapshot() : null } catch {}
    let res = []
    try {
      res = performance.getEntriesByType('resource').filter((r) => /\/api\//.test(r.name)).map((r) => ({
        path: (() => { try { return new URL(r.name).pathname } catch { return r.name } })(),
        query: (() => { try { return new URL(r.name).search } catch { return '' } })(),
        start_ms: Math.round(r.startTime), duration_ms: Math.round(r.duration), transfer_size: r.transferSize || 0, encoded_body_size: r.encodedBodySize || 0, decoded_body_size: r.decodedBodySize || 0, response_status: r.responseStatus || null,
      }))
    } catch {}
    return {
      url: location.href,
      title: document.title,
      dom_nodes: document.getElementsByTagName('*').length,
      html_bytes: document.documentElement.outerHTML.length,
      loaded_attr: root ? root.getAttribute('data-jobs-loaded') : null,
      total_attr: root ? root.getAttribute('data-jobs-total') : null,
      loading_attr: root ? root.getAttribute('data-jobs-loading') : null,
      loading_more_attr: root ? root.getAttribute('data-jobs-loading-more') : null,
      has_more_attr: root ? root.getAttribute('data-jobs-has-more') : null,
      rendered_attr_rows: root ? root.getAttribute('data-jobs-rendered-rows') : null,
      dom_rows: rows.length,
      dom_entries: entries.length,
      first_row_text: rows[0] ? (rows[0].querySelector('.jr-title') || rows[0]).textContent.trim().slice(0, 120) : null,
      diag: diag || null,
      perf,
      memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null,
      dpr: window.devicePixelRatio,
      viewport: { w: innerWidth, h: innerHeight },
      loaded_scripts: [...document.scripts].map((s) => String(s.src || '')).filter(Boolean).map((u) => u.split('/').pop()),
      index_chunk: ([...document.scripts].map((s) => String(s.src || '')).filter((u) => /\/assets\/index-[^/]+\.js$/.test(u)).map((u) => u.split('/').pop())[0]) || null,
      api_resources: res,
      scroll: (() => { const sc = document.querySelector('.jobs-vlist[data-jobs-virtual-scroll]'); return sc ? { scrollTop: sc.scrollTop, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight } : { windowScrollY: window.scrollY, docScrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight } })(),
    }
  })
}

function findJobsRowsSignature(st) {
  return st ? { loaded: st.loaded_attr, rows: st.dom_rows, first: st.first_row_text, diagLoaded: st.diag ? st.diag.loadedEntries : null } : null
}
async function waitJobsChanged(page, prev, timeout = 20000) {
  await page.waitForFunction((prev) => {
    const root = document.querySelector('.jobs-page') || document.body
    const loaded = root ? root.getAttribute('data-jobs-loaded') : null
    const loading = root ? root.getAttribute('data-jobs-loading') === '1' : false
    if (loading) return false
    const rows = [...document.querySelectorAll('.jobs-list .jr, .jobs-vlist .jr, .vrow .jr')]
    if (!rows.length) return false
    const first = (rows[0].querySelector('.jr-title') || rows[0]).textContent.trim().slice(0, 120)
    const diag = window.__D2X_JOBS_VIRTUAL__ && typeof window.__D2X_JOBS_VIRTUAL__.snapshot === 'function' ? window.__D2X_JOBS_VIRTUAL__.snapshot() : null
    const dl = diag ? diag.loadedEntries : null
    return loaded !== prev.loaded || first !== prev.first || rows.length !== prev.rows || (dl != null && dl !== prev.diagLoaded)
  }, prev, { timeout, polling: 100 })
  await raf2(page)
}

async function readPageProfile(page) {
  const p = await readProfile(page)
  if (!p) return null
  const muts = p.mutations || []
  const trimmed = { ...p, mutations: undefined, mutation_summary: { total: p.mutTotal ?? muts.length, dropped: p.mutDropped ?? 0, kept_in_memory: muts.length, last: muts.slice(-5).map((m) => ({ t: Math.round(m.t), added: m.added, removed: m.removed })) } }
  return { raw: p, trimmed }
}

async function installJobsFixtureMock(page, { seedJobs, fixture }) {
  const log = await attachApiCatchAll(page, {})
  if (fixture.type === 'loose') {
    const jobs = makeLooseJobs(fixture.rows, seedJobs)
    const enabled = jobs.filter((j) => j.enabled).length
    const items = jobs.map((job) => ({ kind: 'job', job }))
    const body = { items, limit: 50, has_more: false, next_cursor: null, total: items.length, matched_tasks: jobs.length, counts: { groups: 0, loose: jobs.length, entries: items.length }, stats: { tasks: jobs.length, enabled, failed: 0, running: 0 } }
    await page.route(/\/api\/jobs\/groups(\?|$)/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
    log.fixture = { type: 'loose', rows: fixture.rows, bytes: Buffer.byteLength(JSON.stringify(body)) }
  } else {
    const { parent, kids } = makeGroup500(seedJobs)
    const body = { items: [{ kind: 'group', job: parent, kids }], limit: 50, has_more: false, next_cursor: null, total: 1, matched_tasks: 500, counts: { groups: 1, loose: 0, entries: 1 }, stats: { tasks: 501, enabled: kids.filter((k) => k.enabled).length + 1, failed: 0, running: 0 } }
    await page.route(/\/api\/jobs\/groups(\?|$)/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
    log.fixture = { type: 'group500', rows: 501, bytes: Buffer.byteLength(JSON.stringify(body)) }
  }
  return log
}

async function attachJobsFlowMock(page, seedJobs, n = 2000) {
  const log = await attachApiCatchAll(page, {})
  const dataset = makeJobsDataset(n, seedJobs)
  const state = { requests: [] }
  await attachJobsMocks(page, dataset, state)
  return { log, state, dataset: n }
}

async function runScenario(browser, def, rep, measured, ctxEnv) {
  const { pwVersion, seedJobs, flowKeyword, buildExpectedChunk } = ctxEnv
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'light' })
  const page = await context.newPage()
  const consoleErrors = []
  page.on('console', (m) => { if (m.type() === 'error' && consoleErrors.length < 20) consoleErrors.push(String(m.text()).slice(0, 260)) })
  page.on('pageerror', (e) => { if (consoleErrors.length < 20) consoleErrors.push('pageerror: ' + String(e.message || e).slice(0, 240)) })
  await installProfile(page)
  const sample = { scenario: def.id, rep, measured, warmup: !measured, category: def.category, error: null, errors: [], phases: {}, phaseSegments: {}, scroll: null, scroll_after: null, trace: null, profile_errors: [], console_errors: consoleErrors }
  let trace = null
  const tracing = measured && !NO_TRACE
  let mockLog = null
  let mockState = null
  try {
    if (def.category === 'A') {
      mockLog = await installJobsFixtureMock(page, { seedJobs, fixture: def.fixture })
    } else if (def.id === 'jobs-b-mock-flow-2000') {
      const m = await attachJobsFlowMock(page, seedJobs, 2000)
      mockLog = m.log; mockState = m.state
    }
    if (tracing) trace = await startTrace(page)

    if (def.category === 'A') {
      // load-start mark is emitted by PROFILE_INIT at navigation time (pre-goto marks are cleared by navigation)
      const t0 = now()
      await gotoWithRetry(page, ctxEnv.base + jobsUrl())
      await waitJobsReady(page, { expectLoaded: def.fixture.type === 'loose' ? def.fixture.rows : 1, expectRowsBaseline: def.fixture.type === 'loose' ? def.fixture.rows : 500, timeout: 180000 })
      const loadMs = now() - t0
      await pmark(page, 'r5:load:end'); await markEnd(page, 'load')
      let st = await collectState(page)
      // let layout/heap settle one frame before sampling (not included in load)
      await raf2(page); await sleep(120)
      st = await collectState(page)
      sample.phases.load = loadMs
      sample.state_loaded = st
      sample.scroll = await scrollProbe(page, { kind: 'jobs', durationMs: def.scrollDurationMs ?? 1500, legs: 2 })
      await sleep(80)
      sample.state_after_scroll = await collectState(page)
      if (def.fixture.type === 'group500') sample.group500 = { rendered_rows: st.dom_rows, dom_entries: st.dom_entries, diag: st.diag ? { renderedEntries: st.diag.renderedEntries, renderedRows: st.diag.renderedRows, renderedKinds: st.diag.renderedKinds } : null }
    } else {
      // ---- B flow ----
      const keyword = def.id === 'jobs-b-real-flow' ? flowKeyword : '订单'
      // load-start mark is emitted by PROFILE_INIT at navigation time
      const t0 = now()
      await gotoWithRetry(page, ctxEnv.base + jobsUrl())
      await waitJobsReady(page, { expectLoaded: 50, expectRowsBaseline: null, timeout: 90000 })
      sample.phases.load = now() - t0
      await pmark(page, 'r5:load:end'); await markEnd(page, 'load')
      let st = await collectState(page)
      sample.state_loaded = st

      // load-more (cursor)
      {
        await markStart(page, 'load-more'); await pmark(page, 'r5:load-more:start')
        const p0 = now(); const prev = findJobsRowsSignature(st)
        const btn = page.locator('[data-jobs-load-more="1"]').first()
        const hasBtn = await btn.count() > 0 && await btn.isVisible().catch(() => false)
        if (hasBtn) { await btn.click({ timeout: 8000 }); await waitJobsChanged(page, prev, 25000); sample.phases['load-more'] = now() - p0 } else sample.phases['load-more'] = null
        sample.load_more_clicked = hasBtn
        await pmark(page, 'r5:load-more:end'); await markEnd(page, 'load-more')
        st = await collectState(page)
      }

      // search (real keyboard via locator)
      {
        await markStart(page, 'search'); await pmark(page, 'r5:search:start')
        const p0 = now(); const prev = findJobsRowsSignature(st)
        const inp = page.locator('input.search-inp, input[type="search"]').first()
        await inp.waitFor({ state: 'visible', timeout: 8000 })
        await inp.click({ timeout: 8000 })
        await inp.pressSequentially(keyword, { delay: 35 })
        await waitJobsChanged(page, prev, 25000)
        await sleep(220) // allow debounce/INP/observers to settle; stays inside phase wall (consistent both versions)
        sample.phases.search = now() - p0
        sample.search_keyword = keyword
        await pmark(page, 'r5:search:end'); await markEnd(page, 'search')
        st = await collectState(page)
      }

      // status filter
      {
        await markStart(page, 'status-filter'); await pmark(page, 'r5:status-filter:start')
        const p0 = now(); const prev = findJobsRowsSignature(st)
        const sel = page.locator('select.select[aria-label="按状态筛选"], select[aria-label="按状态筛选"]').first()
        await sel.selectOption('enabled', { timeout: 8000 })
        await waitJobsChanged(page, prev, 25000)
        sample.phases['status-filter'] = now() - p0
        await pmark(page, 'r5:status-filter:end'); await markEnd(page, 'status-filter')
        st = await collectState(page)
      }

      // reset filters
      {
        await markStart(page, 'reset'); await pmark(page, 'r5:reset:start')
        const p0 = now(); const prev = findJobsRowsSignature(st)
        let clicked = false
        for (const sel of ['button:has-text("重置筛选")', 'button:has-text("清除全部筛选")', '[data-jobs-reset-filters="1"]', 'button:has-text("重置")']) {
          const loc = page.locator(sel).first()
          if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) { await loc.click({ timeout: 8000 }); clicked = true; break }
        }
        if (clicked) await waitJobsChanged(page, prev, 25000)
        sample.phases.reset = clicked ? now() - p0 : null
        sample.reset_clicked = clicked
        await pmark(page, 'r5:reset:end'); await markEnd(page, 'reset')
        st = await collectState(page)
      }

      // rapid scroll probe
      {
        await markStart(page, 'rapid-scroll'); await pmark(page, 'r5:rapid-scroll:start')
        const p0 = now()
        sample.scroll = await scrollProbe(page, { kind: 'jobs', durationMs: 1400, legs: 2 })
        sample.phases['rapid-scroll'] = now() - p0
        await pmark(page, 'r5:rapid-scroll:end'); await markEnd(page, 'rapid-scroll')
        st = await collectState(page)
        sample.state_after_flow = st
      }
    }
    const prof = await readPageProfile(page)
    sample.profile_errors = prof ? prof.trimmed.errors : ['no profile']
    sample.profile_trim = prof ? prof.trimmed : null
    // C segments
    for (const ph of Object.keys(sample.phases)) {
      if (sample.phases[ph] == null) continue
      const seg = extractSegments(prof && prof.raw, ph, { phaseWallMs: sample.phases[ph], urlIncludes: ph === 'load' ? '/api/jobs/groups' : ph === 'search' ? '/api/jobs/groups' : ph === 'status-filter' ? '/api/jobs/groups' : ph === 'reset' ? '/api/jobs/groups' : ph === 'load-more' ? '/api/jobs/groups' : null })
      if (seg) sample.phaseSegments[ph] = seg
    }
    // first-screen per-endpoint API durations (jobs first-screen C)
    if (prof && prof.raw) {
      const pm = prof.raw.marks || []
      const s = pm.find((m) => m.name === 'r5:load:start'), e = pm.find((m) => m.name === 'r5:load:end')
      if (s && e) {
        const fs = (prof.raw.fetch || []).filter((f) => f.start >= s.t - 2 && f.start <= e.t + 2)
        const txts = prof.raw.text || []
        sample.first_screen_api = fs.map((f) => {
          const tr = txts.find((t) => t.url === f.url && t.start >= f.start - 2 && t.start <= (f.headersEnd || f.start) + 2000)
          let pathname = f.url; try { pathname = new URL(f.url, 'http://x').pathname } catch {}
          return { path: pathname, start_t: round(f.start - s.t), headers_ms: round((f.headersEnd || f.start) - f.start), body_read_ms: tr ? round(tr.end - tr.start) : null, bytes: tr ? tr.bytes : null, status: f.status ?? null }
        })
        sample.first_screen_api_note = '每个首屏 API 各自耗时；不把 chains/runs/health/connections/job-graph 等待归因于 /api/jobs/groups。'
      }
    }
    // resource-timing API summary for this sample
    const stFinal = sample.state_after_flow || sample.state_after_scroll || sample.state_loaded
    sample.api_resources = stFinal ? stFinal.api_resources : []
    sample.index_chunk = (stFinal && stFinal.index_chunk) || null
    sample.loaded_scripts = stFinal ? stFinal.loaded_scripts : []
    if (mockLog) sample.mock_log = { count: mockLog.count, byPath: mockLog.byPath, fixture: mockLog.fixture || null }
    if (mockState) sample.mock_requests = mockState.requests
  } catch (e) {
    sample.error = String(e && e.stack ? e.stack : e).slice(0, 1800)
    sample.errors.push(sample.error)
  } finally {
    if (trace) {
      try {
        const raw = await stopTrace(trace)
        if (measured) {
          const saved = saveTrace(TRACE_DIR, PHASE, def.id, rep, raw)
          sample.trace_file = saved
          const at = analyzeTrace(raw, 'r5')
          sample.trace = { summary: at }
        }
      } catch (e) { sample.errors.push('trace: ' + String(e).slice(0, 300)) }
    }
    try { await context.close() } catch {}
  }
  return sample
}

function deriveSampleMetrics(s) {
  const st = s.state_after_flow || s.state_after_scroll || s.state_loaded || null
  const diag = st ? st.diag : null
  const perf = st ? st.perf : null
  const lt = (s.profile_trim && s.profile_trim.longtasks) || []
  const loaf = (s.profile_trim && s.profile_trim.loaf) || []
  const evs = (s.profile_trim && s.profile_trim.events) || []
  const interactionEvs = evs.filter((e) => e.interactionId && e.interactionId > 0)
  const inpFromVitals = perf && perf.inp && perf.inp.available && typeof perf.inp.value === 'number' ? perf.inp.value : null
  const inp = inpFromVitals != null ? inpFromVitals : interactionEvs.length ? round(Math.max(...interactionEvs.map((e) => e.duration))) : null
  const fixed = s.scroll && s.scroll.ok ? s.scroll : null
  const tracePh = s.trace && s.trace.summary && s.trace.summary.phases ? s.trace.summary.phases : {}
  return {
    load_ms: s.phases.load ?? null,
    load_more_ms: s.phases['load-more'] ?? null,
    search_ms: s.phases.search ?? null,
    status_filter_ms: s.phases['status-filter'] ?? null,
    reset_ms: s.phases.reset ?? null,
    rapid_scroll_ms: s.phases['rapid-scroll'] ?? null,
    dom_nodes: st ? st.dom_nodes : null,
    dom_nodes_after_scroll: s.state_after_scroll ? s.state_after_scroll.dom_nodes : null,
    dom_nodes_after_flow: s.state_after_flow ? s.state_after_flow.dom_nodes : null,
    rendered_rows_dom: st ? st.dom_rows : null,
    rendered_entries_dom: st ? st.dom_entries : null,
    renderedEntries: diag ? diag.renderedEntries ?? null : null,
    renderedRows: diag ? diag.renderedRows ?? diag.rendered_rows ?? null : null,
    renderedKinds: diag ? diag.renderedKinds ?? null : null,
    loadedEntries: diag ? diag.loadedEntries ?? null : st && st.loaded_attr != null ? Number(st.loaded_attr) : null,
    loadedRows: diag ? diag.loadedRows ?? null : null,
    totalRows: diag ? diag.totalRows ?? diag.loadedRows ?? null : null,
    diag_range: diag ? { renderedStart: diag.renderedStart ?? diag.rangeStart ?? null, renderedEnd: diag.renderedEnd ?? diag.rangeEnd ?? null, visibleStart: diag.visibleStart ?? null, visibleEnd: diag.visibleEnd ?? null, overscanPx: diag.overscanPx ?? null, scrollTop: diag.scrollTop ?? null, totalHeight: diag.totalHeight ?? null } : null,
    heap_mb: st && st.memory ? round(st.memory.usedJSHeapSize / 1048576) : null,
    long_task_count: lt.length,
    long_task_max_ms: lt.length ? round(Math.max(...lt.map((x) => x.duration))) : 0,
    long_task_total_ms: round(lt.reduce((a, x) => a + x.duration, 0)),
    loaf_count: loaf.length,
    loaf_max_ms: loaf.length ? round(Math.max(...loaf.map((x) => x.duration))) : 0,
    loaf_blocking_max_ms: loaf.length ? round(Math.max(...loaf.map((x) => x.blocking || 0))) : 0,
    event_timing_count: evs.length,
    event_timing_max_ms: evs.length ? round(Math.max(...evs.map((e) => e.duration))) : null,
    inp_ms: inp,
    inp_source: inpFromVitals != null ? 'web-vitals onINP (page lifecycle)' : interactionEvs.length ? 'max Event Timing interaction duration (fallback; not web-vitals)' : null,
    scroll_ok: fixed ? true : false,
    scroll_frame_gap_max_ms: fixed ? fixed.max_frame_gap_ms : null,
    scroll_blank_frames: fixed ? fixed.blank_frames : null,
    scroll_duplicate_frames: fixed ? fixed.duplicate_frames : null,
    scroll_overlap_frames: fixed ? fixed.overlap_frames : null,
    scroll_frames: fixed ? fixed.frames : null,
    scroll_max_rows_in_dom: fixed ? fixed.max_rows_in_dom : null,
    scroll_max_visible_rows: fixed ? fixed.max_visible_rows : null,
    scroll_duration_ms: fixed ? fixed.duration_ms : null,
    scroll_is_window: fixed ? fixed.is_window_scroll : null,
    api_count_total: st ? (st.api_resources || []).length : null,
    api_jobs_groups_count: st ? (st.api_resources || []).filter((r) => r.path === '/api/jobs/groups').length : null,
    api_jobs_groups_duration_ms: st ? ((st.api_resources || []).filter((r) => r.path === '/api/jobs/groups').map((r) => r.duration_ms).pop() ?? null) : null,
    trace_script_self_ms: s.trace ? round(Object.values(tracePh).reduce((a, p) => a + (p.script_self_ms || 0), 0)) : null,
    trace_style_layout_self_ms: s.trace ? round(Object.values(tracePh).reduce((a, p) => a + (p.style_layout_self_ms || 0), 0)) : null,
    trace_long_task_max_ms: s.trace && s.trace.summary ? s.trace.summary.long_task_max_ms : null,
    index_chunk: s.index_chunk || null,
  }
}

const METRIC_KEYS = ['load_ms', 'load_more_ms', 'search_ms', 'status_filter_ms', 'reset_ms', 'rapid_scroll_ms', 'dom_nodes', 'dom_nodes_after_scroll', 'rendered_rows_dom', 'rendered_entries_dom', 'renderedEntries', 'renderedRows', 'loadedEntries', 'loadedRows', 'heap_mb', 'long_task_count', 'long_task_max_ms', 'long_task_total_ms', 'loaf_count', 'loaf_max_ms', 'loaf_blocking_max_ms', 'event_timing_count', 'event_timing_max_ms', 'inp_ms', 'scroll_frame_gap_max_ms', 'scroll_blank_frames', 'scroll_duplicate_frames', 'scroll_overlap_frames', 'scroll_frames', 'scroll_max_rows_in_dom', 'scroll_max_visible_rows', 'scroll_duration_ms', 'api_count_total', 'api_jobs_groups_count', 'api_jobs_groups_duration_ms', 'trace_script_self_ms', 'trace_style_layout_self_ms', 'trace_long_task_max_ms']

function aggregateScenario(id, samples) {
  const measured = samples.filter((s) => s.measured)
  const ok = measured.filter((s) => !s.error)
  const metrics = {}
  for (const k of METRIC_KEYS) metrics[k] = stats(ok.map((s) => deriveSampleMetrics(s)[k]))
  const segStats = {}
  for (const ph of ['load', 'load-more', 'search', 'status-filter', 'reset', 'rapid-scroll']) {
    const segs = ok.map((s) => (s.phaseSegments || {})[ph]).filter(Boolean)
    if (!segs.length) continue
    segStats[ph] = {
      n: segs.length,
      phase_page_ms: stats(segs.map((x) => x.phase_page_ms)),
      node_wall_ms: stats(segs.map((x) => x.node_wall_ms)),
      typing_and_overhead_before_debounce_ms: stats(segs.map((x) => x.typing_and_overhead_before_debounce_ms)),
      input_to_debounce_ms: stats(segs.map((x) => x.input_to_debounce_ms)),
      debounce_to_api_start_ms: stats(segs.map((x) => x.debounce_to_api_start_ms)),
      api_headers_ms: stats(segs.map((x) => (x.api ? x.api.headers_ms : null))),
      body_read_ms: stats(segs.map((x) => (x.api ? x.api.body_read_ms : null))),
      json_parse_ms: stats(segs.map((x) => (x.api ? x.api.json_parse_ms : null))),
      post_parse_to_first_mutation_ms: stats(segs.map((x) => x.post_parse_to_first_mutation_ms)),
      mutation_window_ms: stats(segs.map((x) => x.mutation_window_ms)),
      last_mutation_to_phase_end_ms: stats(segs.map((x) => x.last_mutation_to_phase_end_ms)),
      api_count_in_phase: stats(segs.map((x) => x.api_count_in_phase)),
      segments: segs,
    }
  }
  const firstScreenApis = {}
  for (const s of ok) {
    for (const a of s.first_screen_api || []) {
      if (!firstScreenApis[a.path]) firstScreenApis[a.path] = []
      firstScreenApis[a.path].push(a)
    }
  }
  const apiSummary = Object.fromEntries(Object.entries(firstScreenApis).map(([p, arr]) => [p, { count: arr.length, headers_ms: stats(arr.map((x) => x.headers_ms)), body_read_ms: stats(arr.map((x) => x.body_read_ms)), bytes: stats(arr.map((x) => x.bytes)) }]))
  return {
    id,
    category: samples[0]?.category || null,
    warmup_runs: WARMUP,
    measured_runs_planned: MEASURED,
    measured_runs_completed: measured.length,
    measured_runs_ok: ok.length,
    anomalies: samples.filter((s) => s.error).map((s) => ({ rep: s.rep, measured: s.measured, error: s.error })),
    metrics,
    phase_segments: segStats,
    first_screen_api_each: apiSummary,
    samples,
    trace: {
      traced_samples: samples.filter((s) => s.trace_file).length,
      files: samples.filter((s) => s.trace_file).map((s) => ({ rep: s.rep, ...s.trace_file })),
      top_functions_all: (() => { const m = new Map(); for (const s of ok) for (const f of (s.trace?.summary?.top_functions || [])) { const k = `${f.name}|${f.url}`; const c = m.get(k) || { ...f, self_ms: 0, count: 0 }; c.self_ms = round(c.self_ms + f.self_ms); c.count += f.count; m.set(k, c) } return [...m.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 10) })(),
    },
    data_source: samples[0]?.data_source || null,
  }
}

async function main() {
  const startedAt = new Date().toISOString()
  const { pw, version: pwVersion } = loadPlaywright()
  const sourceStart = collectSourceState({ exclude: ['docs/audit', 'data/_testtmp'] })
  const env = collectEnvironment({ version: pwVersion, module: 'playwright' })
  const failures = []
  const warnings = []
  const distId = existsSync(path.join(DIST_DIR, 'index.html')) ? readDistIdentity(DIST_DIR) : null
  let staticSrv = null
  let base
  if (PHASE === 'baseline') {
    if (EXPLICIT_BASE) base = EXPLICIT_BASE
    else {
      staticSrv = await startStaticProxy(DIST_DIR, QA_BASE)
      base = staticSrv.url
    }
  } else base = EXPLICIT_BASE || QA_BASE
  const seedBase = PHASE === 'baseline' && staticSrv ? staticSrv.url : base
  const seedJobs = await getSeedJobs(seedBase)
  if (!seedJobs.length) warnings.push('未能从 /api/jobs 读取真实任务模板；mock 行字段将较简化')
  // keyword for real QA flow: deterministic candidates; use first with results
  let flowKeyword = String(args.keyword || '同步')
  if (PHASE === 'after' && args.keyword) flowKeyword = String(args.keyword)
  try {
    for (const cand of [flowKeyword, '同步', '视图', '任务', 'QA']) {
      const r = await fetch(QA_BASE + '/api/jobs/groups?pagination=cursor&limit=1&keyword=' + encodeURIComponent(cand))
      if (!r.ok) continue
      const j = await r.json()
      if (j && j.total > 0) { flowKeyword = cand; break }
    }
  } catch (e) { warnings.push('real flow keyword probe failed: ' + String(e).slice(0, 120)) }

  // served build identity
  const readServed = async () => {
    const html = await (await fetch(base + '/')).text()
    const m = html.match(/assets\/index-[^"]+\.js/)
    let jsSha = null, jsPath = null, jsBytes = null
    if (m) { const b = Buffer.from(await (await fetch(base + '/' + m[0])).arrayBuffer()); jsSha = (await import('node:crypto')).createHash('sha256').update(b).digest('hex'); jsPath = '/' + m[0]; jsBytes = b.length }
    return { base, index_html_sha256: (await import('node:crypto')).createHash('sha256').update(Buffer.from(html)).digest('hex'), index_js_path: jsPath, index_js_sha256: jsSha, index_js_bytes: jsBytes }
  }
  const served = await readServed().catch((e) => ({ error: String(e) }))
  const baselineExpected = distId && distId.index_js ? distId.index_js.sha256 : null
  if (PHASE === 'baseline' && distId && served.index_js_sha256 !== baselineExpected) failures.push({ id: 'BASELINE-BUILD-MISMATCH', message: `served JS ${served.index_js_sha256} != snapshot ${baselineExpected}` })
  if (PHASE === 'after' && baselineExpected && served.index_js_sha256 === baselineExpected) failures.push({ id: 'AFTER-STILL-BASELINE', message: 'after served identical baseline JS' })
  const baselineChunk = distId && distId.index_js ? distId.index_js.path.split('/').pop() : null
  const afterChunk = served.index_js_path ? served.index_js_path.split('/').pop() : null

  const defs = {
    'jobs-a-loose-50': { category: 'A', fixture: { type: 'loose', rows: 50 }, scrollDurationMs: 1200 },
    'jobs-a-loose-100': { category: 'A', fixture: { type: 'loose', rows: 100 }, scrollDurationMs: 1200 },
    'jobs-a-loose-500': { category: 'A', fixture: { type: 'loose', rows: 500 }, scrollDurationMs: 1300 },
    'jobs-a-loose-1000': { category: 'A', fixture: { type: 'loose', rows: 1000 }, scrollDurationMs: 1400 },
    'jobs-a-loose-2500': { category: 'A', fixture: { type: 'loose', rows: 2500 }, scrollDurationMs: 1500 },
    'jobs-a-group500': { category: 'A', fixture: { type: 'group500' }, scrollDurationMs: 1400 },
    'jobs-b-real-flow': { category: 'B', flow: 'real' },
    'jobs-b-mock-flow-2000': { category: 'B', flow: 'mock' },
  }
  const selected = SCENARIO_IDS.filter((id) => (!ONLY || ONLY.includes(id)))
  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1'] })
  const allSamples = []
  const scenarios = []
  try {
    for (const id of selected) {
      const def = defs[id]
      const samples = []
      console.log(`[r6 jobs] ${PHASE} ${id} ...`)
      for (let rep = 0; rep <= MEASURED + (WARMUP - 1); rep++) {
        // warmup reps: 0..WARMUP-1 (not measured); measured reps: WARMUP+1 .. WARMUP+MEASURED
        const measured = rep >= WARMUP
        const repNo = measured ? rep - WARMUP + 1 : rep + 1
        const s = await runScenario(browser, { id, ...def }, repNo, measured, { seedJobs, flowKeyword, buildExpectedChunk: PHASE === 'baseline' ? baselineChunk : afterChunk, base })
        s.data_source = def.category === 'A' ? { kind: 'mocked', note: 'A 同工作量 UI：/api/** 全部 route mock（含 auth/health/overview/chains/runs/conns/job-graph）；jobs 夹具仅用于已加载 N 行渲染/滚动对比，不代表真实分页加载/真实 Doris' } : def.flow === 'real' ? { kind: 'mixed', note: 'B real：真实 QA 只读数据/API（旧 dist 经静态 proxy 到 QA；after 直连 QA）；页面/静态来自对应 build；无业务写操作' } : { kind: 'mixed', note: 'B mock flow：任务列表 2000 条 mock（真实形状克隆）；其余 /api/** mock；不访问 QA/Doris' }
        samples.push(s); allSamples.push(s)
        if (s.error) { failures.push({ id: 'SAMPLE-ERROR', scenario: id, rep: repNo, measured, message: s.error.slice(0, 400) }); console.log(`  rep ${repNo}${measured ? '' : ' warmup'} ERROR ${s.error.split('\n')[0]}`); continue }
        const m = deriveSampleMetrics(s)
        if (measured) console.log(`  rep ${repNo} ok load=${m.load_ms}ms dom=${m.dom_nodes} rows=${m.rendered_rows_dom} rendered=${m.renderedRows ?? 'n/a'} heap=${m.heap_mb} ltMax=${m.long_task_max_ms} scrollGap=${m.scroll_frame_gap_max_ms ?? 'n/a'} blank=${m.scroll_blank_frames ?? 'n/a'}${def.category === 'B' ? ` search=${m.search_ms} status=${m.status_filter_ms} reset=${m.reset_ms}` : ''}`)
      }
      const agg = aggregateScenario(id, samples)
      scenarios.push(agg)
      const ok = agg.measured_runs_ok
      if (ok !== MEASURED) failures.push({ id: 'SAMPLE-COUNT', scenario: id, message: `有效 measured ${ok}/${MEASURED}` })
      if (!NO_TRACE && agg.trace.traced_samples !== MEASURED) failures.push({ id: 'TRACE-MISSING', scenario: id, message: `trace ${agg.trace.traced_samples}/${MEASURED}` })
    }
  } finally {
    await browser.close().catch(() => {})
    if (staticSrv) await staticSrv.close().catch(() => {})
  }
  // build consistency per sample
  for (const s of allSamples) {
    if (!s.index_chunk) continue
    if (PHASE === 'baseline' && baselineChunk && s.index_chunk !== baselineChunk) failures.push({ id: 'SAMPLE-WRONG-BUILD', scenario: s.scenario, rep: s.rep, message: `${s.index_chunk} != baseline ${baselineChunk}` })
    if (PHASE === 'after' && baselineChunk && s.index_chunk === baselineChunk) failures.push({ id: 'SAMPLE-STILL-BASELINE', scenario: s.scenario, rep: s.rep, message: `still baseline chunk ${baselineChunk}` })
  }
  const sourceEnd = collectSourceState({ exclude: ['docs/audit', 'data/_testtmp'] })
  const sourceStable = sourceStart.source_fingerprint_sha256 === sourceEnd.source_fingerprint_sha256
  const report = {
    schema: 'data2x.frontend-perf-round6-jobs/v1',
    suite: 'jobs',
    phase: PHASE,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    command: commandInfo(),
    exit_code: failures.length ? 1 : 0,
    status: failures.length ? 'failed' : 'passed',
    git_head: sourceEnd.git_head,
    git_branch: sourceEnd.git_branch,
    worktree_clean: sourceEnd.worktree_clean,
    source_state: sourceEnd.source_state,
    source_stable: sourceStable,
    source: { start: sourceStart, end: sourceEnd },
    code_head: sourceEnd.git_head,
    source_fingerprint_sha256: sourceEnd.source_fingerprint_sha256,
    environment: {
      browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: EDGE, version: (await (async () => { try { return (await browserVersion(EDGE)) } catch { return null } })()) },
      launch_args: ['--disable-gpu', '--force-device-scale-factor=1'],
      node: process.version, playwright: pwVersion,
      os: env.os, cpu: { hardware_concurrency: env.os?.cpus?.length ?? null, cpus: env.os?.cpus ?? null }, total_memory_mb: env.os?.total_memory_mb ?? null,
      gpu: { real_gpu: false, rendering: 'software (SwiftShader / ANGLE)', note: 'headless Edge + --disable-gpu；真实 GPU=false；实验室数据非真实用户/RUM' },
      viewport: '1440x900', dpr: 1, locale: 'zh-CN', color_scheme: 'light',
      warmup_runs: WARMUP, measured_runs: MEASURED, fresh_context_per_sample: true,
      trace: NO_TRACE ? 'disabled' : 'CDP gzip per measured sample',
    },
    build: {
      baseline_snapshot: distId ? { dist_dir: distId.dist_dir, index_html_sha256: distId.index_html.sha256, index_chunk: distId.index_js?.path.split('/').pop(), index_js_sha256: distId.index_js?.sha256, index_js_bytes: distId.index_js?.bytes } : null,
      served: { ...served, base: staticSrv ? '(internal static snapshot)' : base, static_snapshot: !!staticSrv, proxy_upstream: staticSrv ? QA_BASE : null },
      served_index_chunk: afterChunk, baseline_chunk: baselineChunk,
      served_matches_baseline_snapshot: !!(baselineExpected && served.index_js_sha256 === baselineExpected),
      note: 'baseline 由内置静态 server 服务 r6-baseline-dist 快照（旧 Round4 dist）；after 使用 QA 18877 最终 build；每样本 document.scripts index_chunk 验证。',
    },
    data_source: { phase: PHASE, A: 'mocked (/api/** all mocked)', B_real: 'real QA read-only + old-dist static/proxy vs after QA', B_mock: 'jobs mock 2000 + other /api mocked' },
    scenario_ids: selected,
    summary: {
      scenarios: scenarios.length,
      expected_scenarios: SCENARIO_IDS.length,
      measured_runs_planned: MEASURED,
      warmup_runs: WARMUP,
      valid_measured_samples: scenarios.reduce((n, s) => n + s.measured_runs_ok, 0),
      trace_files: scenarios.reduce((n, s) => n + s.trace.files.length, 0),
      anomalies: allSamples.filter((s) => s.error).map((s) => ({ scenario: s.scenario, rep: s.rep, measured: s.measured, error: s.error })),
      failures: failures.length,
      warnings: warnings.length,
    },
    limitations: [
      'headless Edge + --disable-gpu；WebGL 为 SwiftShader 软件渲染（real_gpu=false）；实验室单机数据 ≠ 真实 GPU / 真实用户 RUM P75/P95。',
      'A 的 N 行 loaded-state fixture 用“首次 /api/jobs/groups 单响应返回超过 limit 的 items”绕过 cursor 链（Round4/Round5 均不校验 items.length<=limit）；仅用于同工作量已加载 N 行 UI 渲染/滚动对比，不代表真实 cursor 分页加载性能/契约；真实分页见 B。',
      'A 的 500-child 大组 fixture：1 header + 500 child（共 501 行）；Round4 旧 UI 会全量渲染 500 子任务 DOM，极慢/可能超时属预期；after 虚拟窗口应只渲染可视范围。',
      'Jobs A 的 page size/默认值：URL 不含 size，默认 50；fixture 的 limit 字段仍为 50，has_more=false。A 的 loaded 行是 loose-job 行（同类型）；B 混合 group/loose 走正常分页。',
      'B real flow 使用 QA 18877 真实只读数据（当前 QA 为 Round4 旧 dist + v4 exe；after 为新 build/QA）；QA 数据可能随其它验证变化；旧 dist baseline 经静态 proxy 指向同一 QA 上游（契约相同）；关键词由 harness 探测（首个有结果）。',
      'B mock flow 任务列表 2000 条为确定性 mock；其余接口 mock；不代表真实 Doris/HANA 数据或真实后端延迟。',
      'P95 为 nearest-rank；n=5 时 P95=max，仅作实验室参考；不是 RUM percentile。INP 是 web-vitals onINP（当前页面生命周期）；first-screen 无交互时 n/a。',
      'C 分段中的 normalize/index + Vue render 以 post-parse→DOM mutation 窗口合并报告（无产品内部 mark 时不可再分）；paint/presentation 以 trace style_layout self + rAF/frame/INP 观测补充；不是每一段都精确到子函数。',
      'A 全部 /api/** mock 且无真实网络延迟；A 的 load 墙钟包含页面 boot/JS 解析/渲染/布局（同 build 对比），API 固定为 mock 响应。',
      'trace 归因基于 CDP 主线程宏任务≥50ms；长任务边界/自时间归因有误差；原始 trace 已保留供复查。',
      '所有原始 measured 样本（含异常/超时）与 trace 保留在 JSON/traces；异常不删。',
    ],
    scenarios,
    failures,
    warnings,
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  // short print
  console.log(`\n[r6 jobs] ${PHASE} summary: scenarios=${scenarios.length}/${SCENARIO_IDS.length} valid=${report.summary.valid_measured_samples} traces=${report.summary.trace_files} failures=${failures.length} exit=${report.exit_code}`)
  console.log(`served=${served.index_js_path} sha=${String(served.index_js_sha256).slice(0, 16)} baseline=${baselineChunk} source=${sourceEnd.source_state}/${sourceStable}`)
  if (failures.length) for (const f of failures.slice(0, 10)) console.log('  FAIL', f.scenario || '', f.id, String(f.message || '').slice(0, 220))
  console.log('JSON:', OUT)
  process.exit(report.exit_code)
}

async function browserVersion(edge) {
  try {
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${edge}').VersionInfo.ProductVersion`], { timeout: 5000 }).toString().trim()
    return out || null
  } catch { return null }
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(2) })

