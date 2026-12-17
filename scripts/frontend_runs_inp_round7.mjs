#!/usr/bin/env node
/**
 * Round7 R7-06 RUNS-INP — Runs 搜索交互 INP 基准（真实 Playwright locator 键盘输入；Event Timing + web-vitals onINP）。
 *
 * 设计：
 * - 场景 `runs-1000-search`：单页 mock 夹具加载 1000 条已加载历史（non-contract fixture，仅用于已加载 1000 状态的搜索 INP；
 *   真实分页/加载更多用 100/批×10 在 `frontend_runs_virtual_round5.mjs` 用 Playwright pointer click 验证）；
 *   关键词 ACDOCA（6 字符，35ms/字符，page.keyboard.type 真实 CDP 键盘）；每次样本独立 browser context。
 * - 每样本记录：search 期间 Event Timing 交互（interactionId/duration/inputDelay/processing/presentation/target）、
 *   每交互最大 duration → 样本 INP 代理；web-vitals 6.2.3 onINP（reportAllChanges）；typing 与 debounce/e2e 分开；
 *   pending 期间旧结果不得标新结果、完成后结果必须匹配关键词、请求参数必须为最终关键词（stale 0 错误覆盖）。
 * - trace：CDP Trace（marks `r4:typing:*` / `r4:api-wait:*`，逐样本 gz 保存）+ 前 N 个样本 V8 CPU Profile。
 * - n=20 measured + warmup（独立 context）；输出所有原始样本+统计 median/P75/P95/max；不达标如实列。
 *
 * 用法：node scripts/frontend_runs_inp_round5.mjs --phase=baseline --base=http://127.0.0.1:18883 --runs=20 --warmup=2
 *       node scripts/frontend_runs_inp_round5.mjs --phase=after --base=http://127.0.0.1:18877 --runs=20 --warmup=2
 *       node scripts/frontend_runs_inp_round5.mjs --phase=quick --base=http://127.0.0.1:18883 --runs=2 --warmup=0 --trace=first
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import path from 'node:path'
import {
  loadPlaywright,
  collectSourceState,
  sourceReportFields,
  collectEnvironment,
  collectServedFrontend,
  collectLocalWebDist,
  compareServedToLocal,
  commandInfo,
} from './lib/audit-meta.mjs'
import {
  INIT_SCRIPT,
  startTrace,
  stopTrace,
  startProfiler,
  stopProfiler,
  analyzeProfile,
  analyzeTrace,
} from './frontend_perf_round4_lib.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
    return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true]
  }),
)
const PHASE = String(args.phase || 'baseline').toLowerCase()
if (!['baseline', 'after', 'quick'].includes(PHASE)) {
  console.error('--phase 只能是 baseline|after|quick')
  process.exit(2)
}
const BASE = String(args.base || 'http://127.0.0.1:18877').replace(/\/$/, '')
const REPO = process.cwd()
const SCENARIO = String(args.scenario || 'runs-1000-search')
const DATASET = SCENARIO.includes('5000') ? 5000 : SCENARIO.includes('100-') ? 100 : 1000
const MEASURED = Math.max(1, Number(args.runs ?? (PHASE === 'quick' ? 2 : 20)))
const WARMUP = Math.max(0, Number(args.warmup ?? (PHASE === 'quick' ? 0 : 1)))
const TRACE_MODE = String(args.trace || (PHASE === 'quick' ? 'first' : 'all')) // all|first|none
const PROFILE_RUNS = Math.max(0, Number(args.profiles ?? (PHASE === 'quick' ? 1 : 3)))
const OUT = path.resolve(String(args.out || `docs/audit/frontend-runs-inp-round7-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || `docs/audit/frontend-perf-round7-traces/runs-inp-${PHASE}`))
const KEYWORD = 'ACDOCA'
const TYPE_DELAY = 35
const DEBOUNCE_MS = 240
const API_DELAY = Number(args.delay ?? 25)
const SETTLE_LOAD = Number(args['settle-load'] ?? 3000)
const SETTLE_FOCUS = Number(args['settle-focus'] ?? 1000)
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const WEB_VITALS_IIFE = path.resolve(REPO, 'web/node_modules/web-vitals/dist/web-vitals.iife.js')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round = (n, d = 1) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null)
const now = () => Date.now()

// ---------------------------------------------------------------------------
// 确定性 mock 数据 / 合法 cursor / route
// ---------------------------------------------------------------------------
function makeItems(n) {
  const kinds = ['table', 'table', 'table', 'view', 'chain']
  const out = []
  for (let i = 0; i < n; i++) {
    const kind = kinds[i % kinds.length]
    const day = 16 - Math.floor(i / 360)
    const base = Date.UTC(2026, 11, Math.max(1, day), 23, 59, 0) - (i % 360) * 60000
    const started = new Date(base).toISOString()
    const failed = i % 7 === 0
    const running = !failed && i % 11 === 0
    const stopped = !failed && !running && i % 13 === 0
    const status = failed ? 'FAILED' : running ? 'RUNNING' : stopped ? 'STOPPED' : 'SUCCEEDED'
    const name = kind === 'table'
      ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步 ${String(i).padStart(5, '0')}`
      : kind === 'chain'
        ? `SO 变更队列（ZUPDTIMESTAMP） #${i}`
        : `qa_view_${String(i % 30).padStart(3, '0')} · mv_${i}`
    out.push({
      kind, id: 100000 + i, job_id: 1000 + i,
      job_name: kind === 'table' ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步` : kind === 'chain' ? 'SO 变更队列' : `qa_view_${String(i % 30).padStart(3, '0')}`,
      name, status, started_at: started,
      finished_at: status === 'RUNNING' ? null : new Date(base + 12000).toISOString(),
      total: kind === 'table' ? 3 : kind === 'chain' ? (i % 281) + 1 : 1,
      ok: failed ? 0 : kind === 'table' ? 3 : (i % 281) + 1,
      failed: failed ? 1 : 0, ms: 12000,
      window: kind === 'chain' ? `2026112501${String(i % 60).padStart(2, '0')} → 2026112509${String(i % 60).padStart(2, '0')}` : undefined,
      message: failed ? `同步失败：连接超时（第 ${i} 条）` : undefined,
    })
  }
  return out
}
const STATUS_OK = new Set(['SUCCEEDED', 'SUCCESS'])
function matches(item, kind, status, keyword) {
  if (kind && kind !== 'all' && item.kind !== kind) return false
  if (status && status !== 'all') {
    if (status === 'ok' && !STATUS_OK.has(item.status)) return false
    if (status === 'fail' && item.status !== 'FAILED' && item.status !== 'PARTIAL') return false
    if (status === 'running' && item.status !== 'RUNNING') return false
    if (status === 'stopped' && item.status !== 'STOPPED') return false
  }
  if (keyword) {
    const hay = `${item.name || ''} ${item.job_name || ''} ${item.message || ''} ${item.window || ''} ${item.id}`.toLowerCase()
    if (!hay.includes(keyword.toLowerCase())) return false
  }
  return true
}
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const U64_MASK = 0xffffffffffffffffn
function fnv1a64(s) {
  let hash = FNV_OFFSET_BASIS
  for (const b of Buffer.from(String(s), 'utf8')) {
    hash ^= BigInt(b)
    hash = (hash * FNV_PRIME) & U64_MASK
  }
  return hash.toString(16).padStart(16, '0')
}
function makeRunsAllCursor(offset, { from, to, kind, status, keyword }) {
  const fields = ['runs-all', from || '', to || '', kind || 'all', status || 'all', (keyword || '').trim(), 'started_at', 'desc']
  const fp = fnv1a64(fields.map((p) => `${Buffer.byteLength(p, 'utf8')}:${p}`).join(''))
  return Buffer.from(JSON.stringify({ v: 1, endpoint: 'runs-all', sort: 'started_at', order: 'desc', fp, key: [offset] }), 'utf8').toString('base64url')
}
function decodeRunsAllCursor(raw) {
  if (!raw) return 0
  try {
    const t = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'))
    if (t && t.endpoint === 'runs-all' && Array.isArray(t.key) && typeof t.key[0] === 'number') return Math.max(0, Math.trunc(t.key[0]))
  } catch {}
  return 0
}

/** 单页 mock 夹具：首次无 cursor 请求一次返回全部 matched（has_more=false）；后续 keyword/status 搜索按 100/页（has_more 表示还有）。 */
async function attachInpMock(page, items, state) {
  state.calls = state.calls || []
  state.firstServed = false
  if (state.firstPageSize === undefined) state.firstPageSize = null
  await page.route(/\/api\/runs\/all(\?|$)/, async (route) => {
    const req = route.request()
    if (req.method() !== 'GET') return route.continue()
    let u
    try { u = new URL(req.url()) } catch { return route.continue() }
    const kind = u.searchParams.get('kind') || 'all'
    if (u.searchParams.get('pagination') !== 'cursor') {
      return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind, items: [] } })
    }
    const status = u.searchParams.get('status') || 'all'
    const keyword = (u.searchParams.get('keyword') || '').trim()
    const cursor = u.searchParams.get('cursor') || ''
    const cursorOffset = decodeRunsAllCursor(cursor)
    const limitReq = Number(u.searchParams.get('limit') || 100)
    const cap = Math.min(Math.max(1, limitReq || 100), 100)
    const matched = items.filter((it) => matches(it, kind, status, keyword))
    const firstNoCursor = !cursor && !state.firstServed
    let take, hasMore, next
    if (firstNoCursor) {
      const lim = state.firstPageSize ? Math.min(matched.length, state.firstPageSize) : matched.length
      take = matched.slice(0, lim)
      hasMore = lim < matched.length
      next = hasMore ? makeRunsAllCursor(lim, { from: u.searchParams.get('from') || '', to: u.searchParams.get('to') || '', kind, status, keyword }) : null
    } else {
      take = matched.slice(cursorOffset, cursorOffset + cap)
      hasMore = cursorOffset + cap < matched.length
      next = hasMore ? makeRunsAllCursor(cursorOffset + cap, { from: u.searchParams.get('from') || '', to: u.searchParams.get('to') || '', kind, status, keyword }) : null
    }
    if (!cursor) state.firstServed = true
    const call = { at: now(), kind, status, keyword, cursorLen: cursor.length, offset: cursorOffset, returned: take.length, matched: matched.length, hasMore, delay_ms: API_DELAY }
    state.calls.push(call)
    if (API_DELAY > 0) await sleep(API_DELAY)
    return route.fulfill({
      json: {
        from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind,
        items: take, next_cursor: next, has_more: hasMore, total: matched.length,
      },
    })
  })
  await page.route(/\/api\/runs(\?|$)/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: [] }) : route.continue()))
}

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------
function stats(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return { n: 0, min: null, median: null, p75: null, p95: null, max: null, mean: null, samples: [] }
  const nr = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]
  const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2
  return {
    n: v.length, min: round(v[0]), median: round(med), p75: round(nr(0.75)), p95: round(nr(0.95)), max: round(v[v.length - 1]),
    mean: round(v.reduce((a, b) => a + b, 0) / v.length), samples: v.map((x) => round(x)),
  }
}

async function gotoWithRetry(page, pathname, tries = 5) {
  let lastErr = null
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(BASE + pathname, { waitUntil: 'domcontentloaded', timeout: 45000 })
      return
    } catch (e) { lastErr = e; await sleep(800) }
  }
  throw lastErr
}
const raf2 = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))).catch(() => {})

/** 等待搜索应用：hmeta 出现「筛选后」且无 .hwait；并确认 mock 最后一次请求 keyword 为最终词。 */
async function waitSearchApplied(page, state, timeout = 15000) {
  const t = Date.now()
  while (Date.now() - t < timeout) {
    const done = await page.evaluate(() => {
      const sc = document.querySelector('.hmeta .hscope')
      const text = sc?.textContent || ''
      return !document.querySelector('.hwait') && /筛选后\s*\d+\s*条/.test(text)
    }).catch(() => false)
    if (done) {
      const last = state.calls[state.calls.length - 1]
      if (last && last.keyword === KEYWORD) {
        await raf2(page)
        return true
      }
    }
    await sleep(30)
  }
  return false
}

// ---------------------------------------------------------------------------

// ===========================================================================
// Round7 R7-06 — Runs key-interaction INP harness (adapted from R5 Runs INP; same libs/trace)
// Interactions: search, status-filter, reset, load-more, rapid-repeated-input
// Each measured sample: fresh browser context, real Playwright pointer/keyboard, EventTiming
// interactionId / web-vitals onINP / e2e / inputDelay-processing-presentation / debounce/API /
// LongTask / LoAF / trace. baseline and after both freshly measured in R7.
// ===========================================================================
const INTERACTIONS = ['search', 'status-filter', 'reset', 'load-more', 'rapid-repeated-input']
const ONLY_LIST = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const BASELINE_INDEX_SHA = 'e08dcdeb7427f9d6'
const KEYWORD7 = 'ACDOCA'
const sleep2 = sleep

function eventWindow(events, start, end) {
  return (events || []).filter((e) => e.interactionId > 0 && e.startTime >= start - 6 && e.startTime <= end + 220)
}
function splitEvent(e) {
  const inputDelay = e.processingStart != null ? Math.max(0, e.processingStart - e.startTime) : null
  const processing = e.processingStart != null && e.processingEnd != null ? Math.max(0, e.processingEnd - e.processingStart) : null
  const presentation = e.processingEnd != null ? Math.max(0, e.startTime + e.duration - e.processingEnd) : null
  return { name: e.name, start_ms: round(e.startTime, 2), duration_ms: round(e.duration), input_delay_ms: inputDelay == null ? null : round(inputDelay), processing_ms: processing == null ? null : round(processing), presentation_ms: presentation == null ? null : round(presentation), interactionId: e.interactionId || 0, target: e.target || null }
}
async function readUi(page) {
  return await page.evaluate(() => {
    const sc = document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || ''
    const m = sc.match(/已加载\s*(\d+)\s*条/)
    const d = window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null
    const s = window.__D2X_RUNS_SESSION__?.snapshot?.() || null
    return {
      scope: sc, loaded: m ? Number(m[1]) : (d?.loadedCount ?? s?.rowCount ?? null),
      hwait: !!document.querySelector('.hwait'), pending: !!document.querySelector('.hsearch-pending,[data-hist-filtering="1"]'),
      rows: [...document.querySelectorAll('.hrow .hname')].map((e) => e.textContent || ''),
      histError: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null,
      diag: d ? { loadedCount: d.loadedCount, renderedRows: d.renderedRows, entriesCount: d.entriesCount, measuredKeyCount: d.measuredKeyCount, sticky: d.sticky, lastUpdate: d.lastUpdate, updateStats: d.updateStats, applyEntriesDiag: d.applyEntriesDiag, session: s || d.session || null, offsetDiag: d.offsetDiag || null } : null,
    }
  }).catch(() => null)
}
async function waitUntil(page, state, checkFn, timeout = 15000) {
  const t = Date.now(); let ui = null; let call = null
  while (Date.now() - t < timeout) {
    ui = await readUi(page); call = state.calls[state.calls.length - 1] || null
    if (ui && !ui.hwait && checkFn(call, ui)) { await raf2(page); return { ok: true, call, ui } }
    await sleep2(25)
  }
  return { ok: false, call, ui }
}

async function runSample2(browser, interaction, rep, measured, wantTrace) {
  const t0Node = now()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('PE ' + String(e.message || e).slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('CE ' + m.text().slice(0, 240)) })
  const state = { calls: [], firstPageSize: interaction === 'load-more' ? 100 : null }
  await attachInpMock(page, makeItems(DATASET), state)
  let trace = null; let out = null; let err = null; let vitalsWaitMs = 0; let traceFile = null; let traceSummary = null; let waitRes = null; const dbg = {}
  try {
    await gotoWithRetry(page, '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0')
    const initialWant = interaction === 'load-more' ? 100 : DATASET
    await page.waitForFunction((want) => {
      const sc = document.querySelector('.hmeta .hscope')?.textContent || ''
      const m = sc.match(/已加载\s*(\d+)\s*条/)
      return !!m && Number(m[1]) >= want
    }, initialWant, { timeout: 30000 })
    dbg.load = now() - t0Node
    await raf2(page)
    await sleep2(SETTLE_LOAD)
    dbg.settle = now() - t0Node
    await page.addScriptTag({ path: WEB_VITALS_IIFE })
    await page.evaluate(() => {
      window.__r7Inp = { last: null, metrics: [] }
      if (window.webVitals && typeof window.webVitals.onINP === 'function') {
        window.webVitals.onINP((m) => {
          const slim = { name: m.name, value: m.value, rating: m.rating, delta: m.delta, id: m.id, entries: (m.entries || []).map((e) => ({ name: e.name, startTime: e.startTime, duration: e.duration, processingStart: e.processingStart, processingEnd: e.processingEnd, interactionId: e.interactionId || 0, target: e.target ? String(e.target.tagName || e.target) : null })) }
          window.__r7Inp.last = slim; window.__r7Inp.metrics.push(slim)
        }, { reportAllChanges: true, durationThreshold: 16 })
      }
    })
    if (wantTrace) { try { trace = await startTrace(page) } catch (e) { errors.push('trace-start: ' + String(e && e.message || e)) } }
    // setup for reset: apply status filter first (not measured)
    if (interaction === 'reset') {
      await page.locator('.hstatus-chip', { hasText: '失败' }).first().click({ timeout: 8000 })
      const w = await waitUntil(page, state, (c, ui) => c && c.status && c.status !== 'all' && !ui.hwait, 15000)
      if (!w.ok) throw new Error('reset setup status filter not applied')
      await sleep2(400)
    }
    // keyboard interactions: real pointer click focus + settle (not counted in action window)
    if (interaction === 'search' || interaction === 'rapid-repeated-input') {
      const input = page.locator('.hsearch-in').first(); await input.click({ timeout: 5000 }); await sleep2(SETTLE_FOCUS); await raf2(page)
      dbg.focus_settle = now() - t0Node
    }
    const beforeCalls = state.calls.length
    const tAction = now()
    await page.evaluate(({ interaction }) => { window.__r7 = { interaction, actionStart: performance.now(), typed: null, applied: null }; performance.mark('r4:typing:start') }, { interaction })
    let tTyped = null; let tActionEnd = null
    if (interaction === 'search') {
      await page.keyboard.type(KEYWORD7, { delay: TYPE_DELAY }); tActionEnd = now(); tTyped = tActionEnd
      await page.evaluate(() => { window.__r7.typed = performance.now(); performance.mark('r4:typing:end'); performance.mark('r4:api-wait:start') })
      waitRes = await waitUntil(page, state, (c, ui) => c && c.keyword === KEYWORD7 && ui.rows.length > 0 && ui.rows.every((n) => n.includes(KEYWORD7)), 15000)
      if (!waitRes.ok) throw new Error('search not applied: ' + JSON.stringify({ call: waitRes.call, scope: waitRes.ui?.scope, hwait: waitRes.ui?.hwait }))
    } else if (interaction === 'rapid-repeated-input') {
      await page.keyboard.type('ACDO', { delay: 15 }); await page.keyboard.press('Backspace'); await page.keyboard.press('Backspace'); await page.keyboard.type('DOCA', { delay: 15 })
      tActionEnd = now(); tTyped = tActionEnd
      await page.evaluate(() => { window.__r7.typed = performance.now(); performance.mark('r4:typing:end'); performance.mark('r4:api-wait:start') })
      waitRes = await waitUntil(page, state, (c, ui) => c && c.keyword === KEYWORD7 && ui.rows.length > 0 && ui.rows.every((n) => n.includes(KEYWORD7)), 15000)
      if (!waitRes.ok) throw new Error('rapid input not applied: ' + JSON.stringify({ call: waitRes.call, scope: waitRes.ui?.scope }))
    } else if (interaction === 'status-filter') {
      await page.locator('.hstatus-chip', { hasText: '失败' }).first().click({ timeout: 8000 }); tActionEnd = now()
      waitRes = await waitUntil(page, state, (c, ui) => c && c.status && c.status !== 'all', 15000)
      if (!waitRes.ok) throw new Error('status filter not applied: ' + JSON.stringify({ call: waitRes.call, scope: waitRes.ui?.scope }))
      await sleep2(140)
    } else if (interaction === 'reset') {
      await page.locator('.hmeta .linkbtn', { hasText: '清除筛选' }).first().click({ timeout: 8000 }); tActionEnd = now()
      waitRes = await waitUntil(page, state, (c, ui) => c && c.status === 'all' && !c.keyword && !ui.hwait, 15000)
      if (!waitRes.ok) throw new Error('reset not applied: ' + JSON.stringify({ call: waitRes.call, scope: waitRes.ui?.scope, loaded: waitRes.ui?.loaded }))
      await sleep2(140)
    } else if (interaction === 'load-more') {
      const btn = page.locator('.hmore button.btn-more').first(); await btn.waitFor({ state: 'visible', timeout: 8000 }); await btn.scrollIntoViewIfNeeded(); await btn.click({ timeout: 8000 }); tActionEnd = now()
      waitRes = await waitUntil(page, state, (c, ui) => c && c.offset > 0 && ui.loaded >= 200, 15000)
      if (!waitRes.ok) throw new Error('load-more not applied: ' + JSON.stringify({ call: waitRes.call, scope: waitRes.ui?.scope, loaded: waitRes.ui?.loaded }))
      await sleep2(140)
    }
    if (interaction === 'search' || interaction === 'rapid-repeated-input') await sleep2(160)
    const tApplied = now()
    dbg.applied = now() - t0Node
    await page.evaluate(() => { if (window.__r7) window.__r7.applied = performance.now(); performance.mark('r4:api-wait:end') })
    await raf2(page); await sleep2(60)
    const v0 = now()
    for (let i = 0; i < 45; i++) { const has = await page.evaluate(() => !!(window.__r7Inp && window.__r7Inp.last && window.__r7Inp.last.value > 0)).catch(() => false); if (has) break; await sleep2(30) }
    vitalsWaitMs = now() - v0
    dbg.vitals = now() - t0Node
    const raw = await page.evaluate(() => {
      const r4 = window.__r4 || { events: [], longTasks: [], loaf: [] }
      const r7 = window.__r7 || { actionStart: 0, typed: 0, applied: 0 }
      const d = window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null
      let resources = []
      try { resources = performance.getEntriesByType('resource').filter((r) => r.name.includes('/api/runs')).map((r) => ({ path: r.name.replace(location.origin, '').split('?')[0], startTime: r.startTime, duration: r.duration, transferSize: r.transferSize })) } catch {}
      return {
        r4, r7, rows: [...document.querySelectorAll('.hrow .hname')].map((e) => e.textContent || ''),
        scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '',
        hwait: !!document.querySelector('.hwait'), histError: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null,
        resources, vitals: window.__r7Inp || null,
        mem: (() => { try { return performance.memory ? { usedMB: Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 } : null } catch { return null } })(),
        dom: { rows: document.querySelectorAll('.hrow').length, nodes: document.getElementsByTagName('*').length },
        diag: d ? { loadedCount: d.loadedCount, renderedRows: d.renderedRows, entriesCount: d.entriesCount, measuredKeyCount: d.measuredKeyCount, sticky: d.sticky, lastUpdate: d.lastUpdate, updateStats: d.updateStats, applyEntriesDiag: d.applyEntriesDiag, rowViews: d.rowViews ?? null, mapSizes: d.mapSizes ?? null, offsetDiag: d.offsetDiag ?? null, session: d.session ?? null } : null,
      }
    })
    out = { raw, tAction, tActionEnd, tTyped, tApplied, beforeCalls, waitCall: waitRes?.call || null, vitalsWaitMs }
    await sleep2(120)
  } catch (e) { err = String(e && e.stack ? e.stack : e).slice(0, 1800) }
  let rawTrace = []
  if (trace) { try { rawTrace = await stopTrace(trace) } catch (e) { errors.push('trace-stop: ' + String(e && e.message || e)) } }
  dbg.trace_stop = now() - t0Node
  await context.close().catch(() => {})
  dbg.close = now() - t0Node
  const rawEv = out?.raw || null; const ws = rawEv?.r7 || { interaction, actionStart: 0, typed: 0, applied: 0 }
  const actionStart = ws.actionStart || 0; const appliedPerf = ws.applied || (actionStart + 3000)
  const allEvents = ((rawEv?.r4?.events) || [])
  const inWin = eventWindow(allEvents, actionStart, appliedPerf)
  const groups = new Map()
  for (const e of inWin) { const g = groups.get(e.interactionId) || { interactionId: e.interactionId, maxDuration: 0, events: [] }; g.events.push(splitEvent(e)); if (e.duration > g.maxDuration) g.maxDuration = e.duration; groups.set(e.interactionId, g) }
  const interGroups = [...groups.values()].sort((a, b) => b.maxDuration - a.maxDuration)
  const worst = interGroups[0] || null
  const longTasks = ((rawEv?.r4?.longTasks) || []).filter((l) => l.startTime >= actionStart - 2).map((l) => ({ start_ms: round(l.startTime, 2), duration_ms: round(l.duration, 2) }))
  const loaf = ((rawEv?.r4?.loaf) || []).filter((l) => l.startTime >= actionStart - 2).map((l) => ({ start_ms: round(l.startTime, 2), duration_ms: round(l.duration, 2), blocking_ms: round(l.blockingDuration, 2) }))
  const resources = (rawEv?.resources || []).filter((r) => r.startTime >= actionStart - 20).map((r) => ({ path: r.path, start_ms: round(r.startTime, 2), duration_ms: round(r.duration, 2), transfer_bytes: r.transferSize || 0 }))
  const vitals = rawEv?.vitals?.last || null
  const postCalls = state.calls.filter((c) => c.at >= (out?.tAction ?? 0) - 8)
  const firstCall = postCalls[0] || null; const lastCall = postCalls[postCalls.length - 1] || null
  const e2eMs = out ? out.tApplied - out.tAction : null
  const typingMs = out && out.tTyped && out.tAction ? out.tTyped - out.tAction : null
  const firstCallDelay = firstCall && out ? firstCall.at - out.tAction : null
  const primaryCall = (interaction === 'search' || interaction === 'rapid-repeated-input') ? lastCall : firstCall
  const debounceMs = out && out.tTyped && primaryCall ? Math.max(0, primaryCall.at - out.tTyped) : (interaction === 'search' || interaction === 'rapid-repeated-input' ? DEBOUNCE_MS : 0)
  const apiWaitMs = out && lastCall ? Math.max(0, out.tApplied - lastCall.at) : null
  // validity: applied + correct final state + real interactionId present
  let appliedOk = false
  if (out && waitRes?.ok) {
    appliedOk = true
    if (interaction === 'search' || interaction === 'rapid-repeated-input') appliedOk = lastCall?.keyword === KEYWORD7 && (rawEv?.rows || []).length > 0 && rawEv.rows.every((n) => n.includes(KEYWORD7))
    if (interaction === 'status-filter') appliedOk = !!lastCall?.status && lastCall.status !== 'all'
    if (interaction === 'reset') appliedOk = lastCall?.status === 'all' && !lastCall?.keyword && !/筛选后/.test(rawEv?.scope || '') && /已加载\s*\d+\s*条/.test(rawEv?.scope || '')
    if (interaction === 'load-more') appliedOk = (rawEv?.diag?.loadedCount ?? 0) >= 200 && lastCall?.offset > 0
  }
  const inpMs = worst ? round(worst.maxDuration) : null
  const valid = !!(out && appliedOk && worst && inpMs != null && inpMs > 0)
  const reasons = []
  if (!out) reasons.push('no_measurement'); if (!appliedOk) reasons.push('not_applied_or_wrong_result'); if (!worst) reasons.push('no_event_timing_interaction_id')
  if (valid) { if (inpMs > 200 || false) {} }
  if (wantTrace && rawTrace.length && TRACE_MODE !== 'none') {
    try {
      mkdirSync(TRACE_DIR, { recursive: true })
      const name = `${PHASE}-${interaction}-rep${String(rep).padStart(2, '0')}.trace.json.gz`
      const file = path.join(TRACE_DIR, name); const payload = Buffer.from(JSON.stringify({ traceEvents: rawTrace })); const gz = gzipSync(payload, { level: 6 }); writeFileSync(file, gz)
      traceFile = { name, rel: path.relative(REPO, file).replace(/\\/g, '/'), raw_bytes: payload.length, gz_bytes: gz.length, events: rawTrace.length }
      try { traceSummary = analyzeTrace(rawTrace) } catch (e) { traceSummary = { error: String(e) } }
    } catch (e) { errors.push('trace-save: ' + String(e && e.message || e)) }
  }
  const worstEvent = worst ? worst.events.reduce((a, b) => (b.duration_ms > a.duration_ms ? b : a), worst.events[0]) : null
  return {
    interaction, rep, measured, warmup: !measured, started_at: new Date(t0Node).toISOString(), duration_ms: now() - t0Node, duration_detail: dbg, error: err, errors,
    valid, valid_reasons: reasons, applied: !!out?.applied || !!appliedOk, loaded: rawEv?.diag?.loadedCount ?? (interaction === 'load-more' ? (out ? 200 : null) : DATASET),
    inp_ms: inpMs, interaction_count: interGroups.length, event_count: inWin.length,
    worst_interaction: worst ? { interactionId: worst.interactionId, max_duration_ms: round(worst.maxDuration), input_delay_ms: worstEvent?.input_delay_ms ?? null, processing_ms: worstEvent?.processing_ms ?? null, presentation_ms: worstEvent?.presentation_ms ?? null, events: worst.events } : null,
    events: inWin.map(splitEvent),
    timing: { e2e_wall_ms: round(e2eMs), typing_ms: round(typingMs), first_call_delay_ms: round(firstCallDelay), debounce_ms: debounceMs, api_wait_ms: round(apiWaitMs), api_delay_ms: API_DELAY, node_action_start: out?.tAction || null, node_applied: out?.tApplied || null, node_typed: out?.tTyped || null },
    after: rawEv ? { scope: rawEv.scope, rows: rawEv.rows.length, rows_match_keyword: interaction === 'search' || interaction === 'rapid-repeated-input' ? (rawEv.rows.length > 0 && rawEv.rows.every((n) => n.includes(KEYWORD7))) : null, hwait: rawEv.hwait, histError: rawEv.histError, last_call: lastCall ? { keyword: lastCall.keyword, status: lastCall.status, offset: lastCall.offset, returned: lastCall.returned, matched: lastCall.matched, hasMore: lastCall.hasMore } : null } : null,
    first_call: firstCall ? { keyword: firstCall.keyword, status: firstCall.status, offset: firstCall.offset } : null,
    vitals: { onINP_ms: vitals ? round(vitals.value) : null, rating: vitals?.rating || null, delta: vitals ? round(vitals.delta) : null, entries: vitals?.entries || [], wait_ms: vitalsWaitMs },
    longtasks: { count: longTasks.length, max_ms: longTasks.length ? round(Math.max(...longTasks.map((l) => l.duration_ms))) : 0, total_ms: round(longTasks.reduce((a, l) => a + l.duration_ms, 0)), items: longTasks },
    loaf: { count: loaf.length, max_ms: loaf.length ? round(Math.max(...loaf.map((l) => l.duration_ms))) : 0, blocking_max_ms: loaf.length ? round(Math.max(...loaf.map((l) => l.blocking_ms))) : 0 },
    api: resources, memory: rawEv?.mem || null, dom: rawEv?.dom || null,
    diag: rawEv?.diag || null,
    mockCalls: state.calls.map((c) => ({ keyword: c.keyword, status: c.status, offset: c.offset, returned: c.returned, matched: c.matched, hasMore: c.hasMore })),
    trace: traceFile ? { file: traceFile, summary: traceSummary } : null,
  }
}

// ===========================================================================
// main
// ===========================================================================
async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true }); mkdirSync(TRACE_DIR, { recursive: true })
  const excludes = ['docs/audit', 'data/_testtmp', 'docs/audit/round4']
  const sourceStart = collectSourceState({ exclude: excludes })
  const { pw, version: pwVersion } = loadPlaywright()
  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] })
  let browserVersion = null; try { browserVersion = browser.version() } catch {}
  const probeCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } }); const probePage = await probeCtx.newPage()
  await probePage.goto(BASE + '/?perf=0', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  const envProbe = await probePage.evaluate(() => { let renderer = null; try { const c = document.createElement('canvas'); const gl = c.getContext('webgl') || c.getContext('experimental-webgl'); if (gl) { const ext = gl.getExtension('WEBGL_debug_renderer_info'); renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) } } catch {} return { userAgent: navigator.userAgent, platform: navigator.platform, hardwareConcurrency: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory ?? null, webgl_renderer: renderer, dpr: devicePixelRatio, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } }).catch(() => ({}))
  await probeCtx.close().catch(() => {})
  const servedStart = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const localDist = collectLocalWebDist(REPO)
  const startedAt = new Date().toISOString(); const allSamples = []; const failures = []
  const interactions = ONLY_LIST || INTERACTIONS
  console.log(`[r7 runs-inp] ${PHASE} base=${BASE} measured=${MEASURED} warmup=${WARMUP} interactions=${interactions.join(',')} trace=${TRACE_MODE}`)
  for (const interaction of interactions) {
    console.log(`[r7 runs-inp] ${PHASE} ${interaction} ...`)
    const samples = []
    for (let rep = 0; rep < WARMUP + MEASURED; rep++) {
      const measured = rep >= WARMUP; const repNo = measured ? rep - WARMUP + 1 : rep + 1
      const wantTrace = measured && (TRACE_MODE === 'all' || (TRACE_MODE === 'first' && repNo === 1))
      let s; try { s = await runSample2(browser, interaction, repNo, measured, wantTrace) } catch (e) { s = { interaction, rep: repNo, measured, warmup: !measured, error: String(e && e.stack ? e.stack : e).slice(0, 1800), errors: [], valid: false } }
      samples.push(s); allSamples.push(s); if (s.error) failures.push({ interaction, rep: repNo, measured, error: s.error })
      console.log(`  ${String(repNo).padStart(2, '0')}${measured ? '' : ' (warmup)'} ${s.error ? 'ERROR ' + String(s.error).split('\n')[0].slice(0, 140) : s.valid ? 'ok' : 'INVALID ' + (s.valid_reasons || []).join(',')} INP=${s.inp_ms ?? '-'}ms e2e=${s.timing?.e2e_wall_ms ?? '-'}ms debounce=${s.timing?.debounce_ms ?? '-'} apiWait=${s.timing?.api_wait_ms ?? '-'}ms vitals=${s.vitals?.onINP_ms ?? '-'} LT=${s.longtasks?.count ?? '-'}/${s.longtasks?.max_ms ?? '-'}ms trace=${s.trace ? 'y' : '-'}`)
    }
    const meas = samples.filter((s) => s.measured && !s.error); const validMeas = meas.filter((s) => s.valid)
    const vals = (fn) => validMeas.map(fn).filter((x) => typeof x === 'number' && Number.isFinite(x))
    const inpS = stats(vals((s) => s.inp_ms)); const vitS = stats(validMeas.map((s) => s.vitals?.onINP_ms).filter((x) => typeof x === 'number'))
    const e2eS = stats(vals((s) => s.timing?.e2e_wall_ms)); const ltS = stats(vals((s) => s.longtasks?.max_ms)); const ltTot = stats(vals((s) => s.longtasks?.total_ms)); const loafS = stats(vals((s) => s.loaf?.max_ms))
    const inputD = stats(vals((s) => s.worst_interaction?.input_delay_ms)); const procS = stats(vals((s) => s.worst_interaction?.processing_ms)); const presS = stats(vals((s) => s.worst_interaction?.presentation_ms))
    const typingS = stats(vals((s) => s.timing?.typing_ms)); const debS = stats(vals((s) => s.timing?.debounce_ms)); const apiS = stats(vals((s) => s.timing?.api_wait_ms)); const firstCallS = stats(vals((s) => s.timing?.first_call_delay_ms))
    const ltMax = ltS.max; const nValid = validMeas.length
    const checks = { n_valid_ge_20: nValid >= 20 && nValid >= MEASURED, inp_median_le_200: inpS.median !== null && inpS.median <= 200, inp_p95_le_500: inpS.p95 !== null && inpS.p95 <= 500, longtask_max_le_200: ltMax !== null && ltMax <= 200 }
    const reasons = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
    const verdict = reasons.length ? 'NOT_MET' : 'PASS'
    const measureDirCov = { n_requested: MEASURED, n_valid: nValid, n_invalid: meas.length - nValid, invalid_reasons: meas.filter((s) => !s.valid).map((s) => ({ rep: s.rep, reasons: s.valid_reasons, error: s.error ? s.error.split('\n')[0] : null, inp_ms: s.inp_ms, applied: s.applied })), interaction_id_present: validMeas.length, interaction_id_coverage: meas.length ? round(validMeas.length / meas.length, 3) : 0 }
    interactionsResultPlaceholder()
    function interactionsResultPlaceholder() {}
    globalThis.__r7results = globalThis.__r7results || []
    globalThis.__r7results.push({
      id: interaction, interaction, title: interaction, n_requested: MEASURED, n_valid: nValid, measured_completed: meas.length,
      samples, summary: { inp_proxy_ms: inpS, web_vitals_oninp_ms: vitS, e2e_wall_ms: e2eS, typing_ms: typingS, pre_api_or_debounce_ms: debS, first_call_delay_ms: firstCallS, api_wait_ms: apiS, input_delay_ms: inputD, processing_ms: procS, presentation_ms: presS, long_task_max_ms: ltS, long_task_total_ms: ltTot, loaf_max_ms: loafS, input_delay_note: 'inputDelay/processing/presentation 取该样本 worst interaction 中 duration 最大事件的 EventTiming 字段；不是全交互求和' },
      coverage: { ...measureDirCov, last_calls: validMeas.map((s) => s.after?.last_call).filter(Boolean) }, checks, verdict, reasons,
      targets: { median_le_200: checks.inp_median_le_200, p95_le_500: checks.inp_p95_le_500, longtask_max_le_200: checks.longtask_max_le_200, n_valid_ge_20: checks.n_valid_ge_20 },
      traces: meas.map((s) => s.trace?.file?.rel).filter(Boolean),
    })
  }
  await browser.close().catch(() => {})
  const sourceEnd = collectSourceState({ exclude: excludes }); const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const servedEnd = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] })); const servedVsLocal = compareServedToLocal(servedEnd, localDist)
  const servedStable = JSON.stringify((servedStart.assets || []).map((a) => [a.path, a.sha256])) === JSON.stringify((servedEnd.assets || []).map((a) => [a.path, a.sha256]))
  const indexName = (servedEnd.assets || []).map((a) => a.path).find((p) => /assets\/index-.*\.js$/.test(p)) || null
  const indexAsset = (servedEnd.assets || []).find((a) => a.path === indexName) || null
  const indexSha = indexAsset?.sha256 || servedEnd.index_sha256 || null
  // baseline served guard: baseline must be BDKH8P8M (E08DCDEB…); after must not be baseline.
  if (PHASE === 'baseline' && indexName && !String(indexName).includes('BDKH8P8M')) failures.push({ id: 'BASELINE-DIST-MISMATCH', message: `served ${indexName} != expected BDKH8P8M` })
  if (PHASE === 'after' && indexName && String(indexName).includes('BDKH8P8M')) failures.push({ id: 'AFTER-STILL-BASELINE', message: `served ${indexName}` })
  const results = globalThis.__r7results || []
  const allPass = results.length > 0 && results.every((r) => r.verdict === 'PASS')
  const totalValid = results.reduce((n, r) => n + r.n_valid, 0)
  const report = {
    schema: 'data2x.frontend-runs-inp-round7/v1', suite: 'runs-inp', phase: PHASE, generated_at: new Date().toISOString(), started_at: startedAt, finished_at: new Date().toISOString(), command: commandInfo(process.argv),
    base: BASE, git_head: sourceFields.git_head, worktree_clean: sourceFields.worktree_clean, source_state: sourceFields.source_state, source_stable: sourceFields.source_stable, source: sourceFields.source, source_end: sourceFields.source_end,
    exit_code: failures.length ? 1 : 0, status: failures.length ? 'failed' : 'ok',
    data_source: { kind: 'mock-cursor', note: 'Runs 交互 INP：/api/runs/all?pagination=cursor + /api/runs 全 mock；search/status/rapid 用 1000 条单页 oversized fixture（仅已加载 1000 状态）；reset 先应用 status=失败再清除；load-more 首屏 100（has_more=true）后真实点击→200；非真实 Doris/真实分页性能；真实 pointer/keyboard。', mocked: ['/api/runs/all?pagination=cursor', '/api/runs'], real: ['页面/构建 served；其它 API 视 QA/静态 stub'] },
    served_frontend: { index_name: indexName, index_sha256: indexSha, served_start: { index_sha256: servedStart.index_sha256, assets_manifest_sha256: servedStart.assets_manifest_sha256 }, served_end: { index_sha256: servedEnd.index_sha256, assets_manifest_sha256: servedEnd.assets_manifest_sha256 }, served_assets_stable: servedStable, local_web_dist: { index_sha256: localDist.index_sha256, manifest_sha256: localDist.manifest_sha256, mtime: localDist.mtime }, served_vs_local: servedVsLocal },
    environment: { ...collectEnvironment({ playwrightVersion: pwVersion }), browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: existsSync(EDGE) ? EDGE : null, version: browserVersion, user_agent: envProbe.userAgent }, os: { platform: envProbe.platform || process.platform }, launch_args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], webgl_renderer: envProbe.webgl_renderer, rendering: 'software', gpu_verified: false, hardware_concurrency: envProbe.hardwareConcurrency, device_memory_gb: envProbe.deviceMemory ?? null, dpr: envProbe.dpr, timezone: envProbe.timezone, viewport: { width: 1440, height: 900 } },
    method: { interactions, n_requested_per_interaction: MEASURED, warmup_per_interaction: WARMUP, fresh_context_per_sample: true, settle: `load 完成先等 ${SETTLE_LOAD}ms；键盘交互点击 focus 后等 ${SETTLE_FOCUS}ms；不计入 INP/e2e（baseline/after 同法）。`, action_dispatch: '真实 Playwright：search/rapid = locator click .hsearch-in + page.keyboard.type/press（CDP 键盘）；status = locator click .hstatus-chip 失败；reset = 先 click 失败应用后再 click .hmeta .linkbtn 清除筛选；load-more = locator click .hmore button.btn-more（真实 pointer）', inp_proxy_definition: '动作窗口 [actionStart-6ms, applied+220ms] 内 EventTiming interactionId>0 事件，按 interactionId 分组取最大 duration → 样本最大 = inp_ms（INP proxy）；不把 debounce/API wait/完整 E2E 当作 INP。', timing_definition: 'typing_ms（键入耗时）/ debounce_ms（search/rapid：最后键入到首个 API call 的间隔；也报配置 240ms）/ api_wait_ms（最后一次请求到 applied 的间隔）/ e2e_wall_ms（动作开始到 applied）分开；input_delay/processing/presentation 取 worst interaction 最大事件字段。', trace: `CDP Trace ${TRACE_MODE}；每 measured 样本 gz trace；marks r4:typing:* / r4:api-wait:*（r4 库旧 mark 名；语义按各交互动作窗口）`, vitals: 'web-vitals 6.2.3 onINP(reportAllChanges:true, durationThreshold:16)；等 onINP 回调（最长 1350ms）后取 last。' },
    limitations: ['headless Edge + --disable-gpu（SwiftShader 软件渲染，gpu_verified=false）；实验室观测，不是生产 RUM/真实设备。', 'mock cursor 确定性数据：search/status/rapid/reset 为 1000 条单页 oversized fixture（仅已加载 1000 状态，非契约分页）；load-more 首屏 100→200；API delay 25ms；不是真实 Doris。', `每交互 n=${MEASURED} measured + warmup ${WARMUP}、独立 context；P95 nearest-rank 小样本；n_valid 以真实 interactionId>0 且 applied 正确计；无效样本/异常全部保留。`, 'INP proxy 与 web-vitals onINP 可能因 web-vitals idle 回调/多交互最大选择略有差异；另报 e2e/typing/debounce/API wait/LT/LoAF，不把 debounce/API wait 或 e2e 混成 INP。', 'trace 对 measured 样本开启（可能轻微额外开销，baseline/after 同法）；V8 CPU Profile 本轮未采（R5 旧方案有，R7 以 trace/LoAF/EventTiming 为主）。', 'R6 Runs INP 未测；R7 baseline/after 均本轮新采，R5 历史数据不参与目标判定。', 'scrollProfile/offsetDiag/memory 拆解见 frontend_perf_round7_runs.mjs；本脚本仅交互 INP。', `baseline served index=${indexName}（应 BDKH8P8M）；after 期望最终 R7 build（非 BDKH8P8M）；source_state=${sourceFields.source_state}/stable=${sourceFields.source_stable}。`],
    failures, interactions: results, traces: { dir: path.relative(REPO, TRACE_DIR).replace(/\\/g, '/'), files: results.flatMap((r) => r.traces) },
    targets: { 'RUNS-INP': { status: allPass ? 'PASS' : 'NOT_MET', thresholds: { n_valid_min: 20, median_ms: 200, p95_ms: 500, longtask_max_ms: 200 }, per_interaction: Object.fromEntries(results.map((r) => [r.id, { n_valid: r.n_valid, verdict: r.verdict, inp_median_ms: r.summary.inp_proxy_ms.median, inp_p95_ms: r.summary.inp_proxy_ms.p95, inp_max_ms: r.summary.inp_proxy_ms.max, longtask_max_ms: r.summary.long_task_max_ms.max, checks: r.checks, reasons: r.reasons }])), note: '五项全部 PASS 才 PASS；未达标如实 NOT_MET；n_valid<20 或 no interactionId 记 NOT_MET/not_measured，不包装。' } },
    summary: { interactions_total: results.length, interactions_passed: results.filter((r) => r.verdict === 'PASS').length, interactions_not_met: results.filter((r) => r.verdict !== 'PASS').length, total_valid: totalValid, failures: failures.length, verdict: allPass ? 'met' : 'not_met' },
  }
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[r7 runs-inp] ${PHASE} done: interactions=${results.length} pass=${report.summary.interactions_passed}/${results.length} valid=${totalValid} failures=${failures.length} exit=${report.exit_code}`)
  for (const r of results) console.log(`  ${r.id}: ${r.verdict} n_valid=${r.n_valid}/${r.n_requested} inp median=${r.summary.inp_proxy_ms.median} p95=${r.summary.inp_proxy_ms.p95} max=${r.summary.inp_proxy_ms.max} LTmax=${r.summary.long_task_max_ms.max} e2e=${r.summary.e2e_wall_ms.median} reasons=${r.reasons.join(',') || '-'}`)
  console.log(`served=${indexName} sha=${String(indexSha).slice(0, 16)} source=${sourceFields.source_state}/${sourceFields.source_stable}`)
  console.log('JSON:', OUT)
  process.exit(report.exit_code)
}
main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(2) })
