#!/usr/bin/env node
/**
 * Round5 RUNS-INP-03 — Runs 搜索交互 INP 基准（真实 Playwright locator 键盘输入；Event Timing + web-vitals onINP）。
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
const BASE = String(args.base || (PHASE === 'after' ? 'http://127.0.0.1:18877' : 'http://127.0.0.1:18883')).replace(/\/$/, '')
const REPO = process.cwd()
const SCENARIO = String(args.scenario || 'runs-1000-search')
const DATASET = SCENARIO.includes('5000') ? 5000 : SCENARIO.includes('100-') ? 100 : 1000
const MEASURED = Math.max(1, Number(args.runs ?? (PHASE === 'quick' ? 2 : 20)))
const WARMUP = Math.max(0, Number(args.warmup ?? (PHASE === 'quick' ? 0 : 2)))
const TRACE_MODE = String(args.trace || (PHASE === 'quick' ? 'first' : 'all')) // all|first|none
const PROFILE_RUNS = Math.max(0, Number(args.profiles ?? (PHASE === 'quick' ? 1 : 3)))
const OUT = path.resolve(String(args.out || `docs/audit/frontend-runs-inp-round5-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || `docs/audit/frontend-perf-round5-traces/runs-inp-${PHASE}`))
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
      take = matched
      hasMore = false
      next = null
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
// 单个样本
// ---------------------------------------------------------------------------
async function runSample(browser, rep, measured, wantTrace, wantProfile) {
  const t0Node = now()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push('PE ' + String(e.message || e).slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('CE ' + m.text().slice(0, 240)) })
  const state = { calls: [] }
  await attachInpMock(page, makeItems(DATASET), state)
  let trace = null
  let prof = null
  let out = null
  let err = null
  let vitalsWaitMs = 0
  try {
    await gotoWithRetry(page, `/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0`)
    await page.waitForFunction(() => {
      const sc = document.querySelector('.hmeta .hscope')
      return !!sc && /已加载\s*\d+\s*条/.test(sc.textContent || '')
    }, null, { timeout: 30000 })
    await raf2(page)
    // 加载完成：等测量/布局稳定（单页夹具已直接 loaded=N）
    const loadedNow = await page.evaluate(() => {
      const m = (document.querySelector('.hmeta .hscope')?.textContent || '').match(/已加载\s*(\d+)\s*条/)
      return m ? Number(m[1]) : 0
    })
    if (loadedNow !== DATASET) throw new Error(`loaded ${loadedNow} != ${DATASET}`)
    // 让首屏/合成器 backlog 排空后再测搜索交互：加载后固定 settle（baseline/after 同法）；
    // 否则 SwiftShader 首屏合成 backlog 会被误计入第一个 key 的 presentation/INP（见 notes）。
    await sleep(SETTLE_LOAD)

    // 注入 web-vitals 6.2.3 IIFE 并注册 onINP（reportAllChanges: true）
    await page.addScriptTag({ path: WEB_VITALS_IIFE })
    await page.evaluate(() => {
      window.__r5Inp = { last: null, metrics: [] }
      if (window.webVitals && typeof window.webVitals.onINP === 'function') {
        window.webVitals.onINP((m) => {
          const slim = {
            name: m.name, value: m.value, rating: m.rating, delta: m.delta, id: m.id,
            entries: (m.entries || []).map((e) => ({
              name: e.name, startTime: e.startTime, duration: e.duration,
              processingStart: e.processingStart, processingEnd: e.processingEnd,
              interactionId: e.interactionId || 0,
              target: e.target ? String(e.target.tagName || e.target) + (e.target.className && typeof e.target.className === 'string' ? '.' + e.target.className.split(/\s+/)[0] : '') : null,
            })),
          }
          window.__r5Inp.last = slim
          window.__r5Inp.metrics.push(slim)
        }, { reportAllChanges: true, durationThreshold: 16 })
      }
    })

    // 真实 pointer click 聚焦搜索框（不计入 search INP 窗口；INP 窗口从键盘键入开始）
    const input = page.locator('.hsearch-in').first()
    // trace / profiler 在聚焦前启动，覆盖键入 + debounce/API + 应用；marks 只圈 typing / api-wait
    if (wantTrace && TRACE_MODE !== 'none') { try { trace = await startTrace(page) } catch (e) { errors.push('trace-start: ' + String(e && e.message || e)) } }
    if (wantProfile) prof = await startProfiler(page)
    await input.click({ timeout: 5000 })
    await sleep(SETTLE_FOCUS)
    await page.evaluate(() => { window.scrollTo(0, 0) }).catch(() => {})
    await raf2(page)

    // 起点：键盘输入开始（真实 page.keyboard.type，CDP 键盘事件）
    const t0 = now()
    await page.evaluate(() => {
      window.__r5Search = { start: performance.now(), mid: null, timeline: [] }
      window.__r5Timeline = setInterval(() => {
        const sc = document.querySelector('.hmeta .hscope')
        const scope = sc?.textContent?.replace(/\s+/g, ' ').trim() || ''
        const rows = [...document.querySelectorAll('.hrow .hname')].map((e) => e.textContent || '')
        const inp = document.querySelector('.hsearch-in')?.value || ''
        const cur = inp.trim()
        window.__r5Search.timeline.push({
          t: Math.round((performance.now() - window.__r5Search.start) * 10) / 10,
          scope, hwait: !!document.querySelector('.hwait'),
          pending: !!document.querySelector('.hsearch-pending, [data-hist-filtering="1"]'),
          rowCount: rows.length,
          input: inp,
          hasFilterLabel: /筛选后\s*\d+\s*条/.test(scope),
          rowsMatchKeyword: rows.length ? rows.every((n) => n.includes('ACDOCA')) : null,
          rowsMatchInput: rows.length && cur ? rows.every((n) => n.includes(cur)) : null,
        })
      }, 40)
      performance.mark('r4:typing:start')
    })
    const eventsBefore = await page.evaluate(() => window.__r4?.events?.length || 0)
    const ltBefore = await page.evaluate(() => window.__r4?.longTasks?.length || 0)
    await page.keyboard.type(KEYWORD, { delay: TYPE_DELAY })
    const tTyped = now()
    await page.evaluate(() => { window.__r5Search.typed = performance.now(); performance.mark('r4:typing:end'); performance.mark('r4:api-wait:start') })

    // wait ~80ms 采样 debounce 期间的「旧结果不标新结果」状态（此时新请求尚未应用）
    await sleep(80)
    const mid = await page.evaluate(() => {
      const sc = document.querySelector('.hmeta .hscope')
      const scope = sc?.textContent?.replace(/\s+/g, ' ').trim() || ''
      const rows = [...document.querySelectorAll('.hrow .hname')].map((e) => e.textContent || '')
      return {
        scope,
        hwait: !!document.querySelector('.hwait'),
        pending: !!document.querySelector('.hsearch-pending, [data-hist-filtering="1"]'),
        rowCount: rows.length,
        inputValue: document.querySelector('.hsearch-in')?.value || '',
        hasFilterLabel: /筛选后\s*\d+\s*条/.test(scope),
        rowsMatchKeyword: rows.length ? rows.every((n) => n.includes('ACDOCA')) : null,
        rowsMatchInput: rows.length && (document.querySelector('.hsearch-in')?.value || '').trim() ? rows.every((n) => n.includes((document.querySelector('.hsearch-in')?.value || '').trim())) : null,
        sample: rows.slice(0, 2),
        midPerf: performance.now(),
      }
    }).catch(() => null)

    // 等搜索应用（含 debounce 240ms + API 25ms + 渲染）
    const applied = await waitSearchApplied(page, state, 15000)
    const tApplied = now()
    await page.evaluate(() => { performance.mark('r4:api-wait:end'); window.__r5Search.applied = performance.now() })
    await sleep(60)

    // 等 web-vitals onINP 回调（onINP 用 requestIdleCallback timeout 1000ms / 隐藏时 flush；最长等 1600ms）
    const vitalsWaitStart = now()
    for (let i = 0; i < 55; i++) {
      const has = await page.evaluate(() => !!(window.__r5Inp && window.__r5Inp.last && window.__r5Inp.last.value > 0)).catch(() => false)
      if (has) break
      await sleep(30)
    }
    vitalsWaitMs = now() - vitalsWaitStart

    const raw = await page.evaluate(() => {
      const r4 = window.__r4 || { events: [], longTasks: [], loaf: [], errors: [] }
      const ws = window.__r5Search || { start: 0, typed: 0, applied: 0 }
      try { clearInterval(window.__r5Timeline) } catch {}
      const rows = [...document.querySelectorAll('.hrow .hname')].map((e) => e.textContent || '')
      let resources = []
      try {
        resources = performance.getEntriesByType('resource').filter((r) => r.name.includes('/api/runs')).map((r) => ({ path: r.name.replace(location.origin, '').split('?')[0], startTime: r.startTime, duration: r.duration, transferSize: r.transferSize }))
      } catch {}
      return {
        r4, ws, rows, timeline: ws.timeline || [],
        dom: { rows: rows.length, nodes: document.getElementsByTagName('*').length },
        scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '',
        hwait: !!document.querySelector('.hwait'),
        pending: !!document.querySelector('.hsearch-pending, [data-hist-filtering="1"]'),
        histError: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null,
        resources,
        vitals: window.__r5Inp || null,
        mem: (() => { try { return performance.memory ? { usedMB: Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 } : null } catch { return null } })(),
        diag: window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null,
      }
    })
    out = { applied, mid, raw, t0, tTyped, tApplied, eventsBefore, ltBefore, vitalsWaitMs }
    await sleep(180)
  } catch (e) {
    err = String(e && e.stack ? e.stack : e).slice(0, 1800)
  }

  // stop profiler first (fast), then trace
  let rawProfile = null
  if (prof) { try { rawProfile = await stopProfiler(prof) } catch (e) { errors.push('profile-stop: ' + String(e && e.message || e)) } }
  let rawTrace = []
  if (trace) { try { rawTrace = await stopTrace(trace) } catch (e) { errors.push('trace-stop: ' + String(e && e.message || e)) } }

  let rawAfter = null
  try { rawAfter = await page.evaluate(() => ({ r4: window.__r4, vitals: window.__r5Inp || null, mem: (() => { try { return performance.memory ? { usedMB: Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 } : null } catch { return null } })() })) } catch {}
  await context.close().catch(() => {})

  // ---- compute per-sample metrics ----
  const rawEv = out ? out.raw : null
  const ws = rawEv?.ws || { start: 0, typed: 0, applied: 0 }
  const events = ((rawEv?.r4?.events) || []).map((e) => ({
    name: e.name, startTime: e.startTime, duration: e.duration,
    processingStart: e.processingStart, processingEnd: e.processingEnd,
    interactionId: e.interactionId || 0, target: e.target || null,
    inputDelay: e.processingStart != null ? e.processingStart - e.startTime : null,
    processing: e.processingStart != null && e.processingEnd != null ? e.processingEnd - e.processingStart : null,
    presentation: e.processingEnd != null ? e.startTime + e.duration - e.processingEnd : null,
  }))
  const searchEvents = events.filter((e) => e.startTime >= (ws.start || 0) - 2 && e.interactionId)
  const groups = new Map()
  for (const e of searchEvents) {
    const g = groups.get(e.interactionId) || { interactionId: e.interactionId, maxDuration: 0, events: [] }
    g.events.push(e)
    if (e.duration > g.maxDuration) g.maxDuration = e.duration
    groups.set(e.interactionId, g)
  }
  const interactions = [...groups.values()].sort((a, b) => b.maxDuration - a.maxDuration)
  const worst = interactions[0] || null
  const typingEvents = searchEvents.filter((e) => e.startTime <= (ws.typed || 0) + 5)
  const typingMax = typingEvents.length ? Math.max(...typingEvents.map((e) => e.duration)) : null
  const apiWaitEvents = searchEvents.filter((e) => e.startTime > (ws.typed || 0) + 5)
  const apiWaitMax = apiWaitEvents.length ? Math.max(...apiWaitEvents.map((e) => e.duration)) : null
  const longTasks = ((rawEv?.r4?.longTasks) || []).filter((l) => l.startTime >= (ws.start || 0) - 2).map((l) => ({ start_ms: round(l.startTime, 2), duration_ms: round(l.duration, 2) }))
  const loaf = ((rawEv?.r4?.loaf) || []).filter((l) => l.startTime >= (ws.start || 0) - 2).map((l) => ({ start_ms: round(l.startTime, 2), duration_ms: round(l.duration, 2), blocking_ms: round(l.blockingDuration, 2), scripts: (l.scripts || []).map((s) => ({ duration_ms: round(s.duration, 2), source_url: String(s.sourceURL || '').split('/').pop(), function_name: s.sourceFunctionName || null, invoker_type: s.invokerType || null })) }))
  const resources = (rawEv?.resources || []).filter((r) => r.startTime >= (ws.start || 0) - 5).map((r) => ({ path: r.path, start_ms: round(r.startTime, 2), duration_ms: round(r.duration, 2), transfer_bytes: r.transferSize || 0 }))
  const vitals = rawEv?.vitals?.last || null
  const wrongRows = rawEv?.rows ? rawEv.rows.filter((n) => !n.includes(KEYWORD)).length : null
  // 正确判据：筛选后标签下、可见行非空、当前输入非空，且行不匹配**当前输入**（不是最终 ACDOCA）。
  // 慢键入时 debounce 为部分关键字（A/ACDOC…）先发并正确呈现对应结果 → 属中间查询，不算旧结果误标。
  // 仅当**没有 pending 轻量提示**（界面没有“正在筛选/更新中”信号）且筛选后标签下可见行不匹配当前输入才算误标；
  // 已显示 pending 时，部分关键字/上一次已应用结果属于“更新中”，不是把旧结果冒充新结果。
  const midOldLabeled = !!(out?.mid?.hasFilterLabel && !out.mid.pending && out.mid.rowCount > 0 && String(out.mid.inputValue || '').trim() && out.mid.rowsMatchInput === false)
  const timeline = rawEv?.timeline || []
  const timelineViolations = timeline.filter((t) => t.hasFilterLabel && !t.pending && t.rowCount > 0 && String(t.input || '').trim() && t.rowsMatchInput === false).length
  const timelineSawPending = timeline.some((t) => t.pending)
  const timelineSawOldUnlabeled = timeline.some((t) => t.rowCount > 0 && t.hasFilterLabel === false && t.rowsMatchKeyword === false)
  const lastCall = state.calls[state.calls.length - 1] || null
  const staleLastCall = lastCall ? lastCall.keyword !== KEYWORD : null

  // trace/profile
  let traceFile = null
  let traceSummary = null
  if (wantTrace && rawTrace.length && TRACE_MODE !== 'none') {
    mkdirSync(TRACE_DIR, { recursive: true })
    const name = `${PHASE}-${SCENARIO}-rep${String(rep).padStart(2, '0')}.trace.json.gz`
    const file = path.join(TRACE_DIR, name)
    const payload = Buffer.from(JSON.stringify({ traceEvents: rawTrace }))
    const gz = gzipSync(payload, { level: 6 })
    writeFileSync(file, gz)
    traceFile = { name, rel: path.relative(REPO, file).replace(/\\/g, '/'), raw_bytes: payload.length, gz_bytes: gz.length, events: rawTrace.length }
    try { traceSummary = analyzeTrace(rawTrace) } catch (e) { traceSummary = { error: String(e) } }
  }
  let profileSummary = null
  if (wantProfile && rawProfile) {
    try {
      const rawMarks = rawTrace.filter((e) => String(e.name || '').startsWith('r4:')).map((e) => ({ name: e.name, ts: e.ts }))
      profileSummary = analyzeProfile(rawProfile, rawMarks)
    } catch (e) { profileSummary = { error: String(e) } }
  }

  const nodeE2E = out ? out.tApplied - out.t0 : null
  const nodeTyping = out ? out.tTyped - out.t0 : null
  const nodeAfterTyping = out ? out.tApplied - out.tTyped : null
  const browserTyping = ws.typed && ws.start ? ws.typed - ws.start : null
  const browserApiWait = ws.applied && ws.typed ? ws.applied - ws.typed : null
  return {
    scenario: SCENARIO, rep, measured, warmup: !measured,
    started_at: new Date(t0Node).toISOString(), duration_ms: now() - t0Node,
    error: err, errors,
    loaded: out ? DATASET : null,
    applied: !!out?.applied,
    search: {
      keyword: KEYWORD,
      inp_ms: worst ? round(worst.maxDuration) : null,
      interactions_count: interactions.length,
      events_count: searchEvents.length,
      worst_interaction: worst ? {
        interactionId: worst.interactionId, max_duration_ms: round(worst.maxDuration),
        events: worst.events.map((e) => ({ name: e.name, duration_ms: round(e.duration), input_delay_ms: round(e.inputDelay), processing_ms: round(e.processing), presentation_ms: round(e.presentation), target: e.target, start_ms: round(e.startTime, 2) })),
      } : null,
      typing_inp_ms: typingMax !== null ? round(typingMax) : null,
      api_wait_interaction_ms: apiWaitMax !== null ? round(apiWaitMax) : null,
      events: searchEvents.map((e) => ({ name: e.name, start_ms: round(e.startTime, 2), duration_ms: round(e.duration), input_delay_ms: round(e.inputDelay), processing_ms: round(e.processing), presentation_ms: round(e.presentation), interactionId: e.interactionId, target: e.target })),
    },
    timing: {
      node_typing_ms: round(nodeTyping), node_after_typing_to_applied_ms: round(nodeAfterTyping), node_e2e_ms: round(nodeE2E),
      browser_typing_ms: round(browserTyping), browser_api_wait_ms: round(browserApiWait),
      debounce_ms: DEBOUNCE_MS, api_delay_ms: API_DELAY, type_delay_ms: TYPE_DELAY,
      api_wait_minus_debounce_ms: browserApiWait != null ? round(browserApiWait - DEBOUNCE_MS) : null,
    },
    mid: out ? { ...out.mid, old_result_mislabeled_as_new: midOldLabeled } : null,
    timeline: { samples: timeline.length, old_result_mislabeled_as_new_violations: timelineViolations, saw_pending: timelineSawPending, saw_old_unlabeled: timelineSawOldUnlabeled, partial_query_note: '误标判据：筛选后标签下、无 pending 轻量提示、可见行非空、当前输入非空且行不匹配当前输入才计入；部分关键字中间查询或 pending 更新中的上一已应用结果显示不计。' },
    after: rawEv ? {
      scope: rawEv.scope, rowCount: rawEv.rows.length, wrongRows, rowsMatchKeyword: wrongRows === 0,
      hwait: rawEv.hwait, pending: rawEv.pending, histError: rawEv.histError,
      last_call_keyword: lastCall?.keyword || null, last_call_returned: lastCall?.returned ?? null, last_call_matched: lastCall?.matched ?? null,
      stale_last_call: staleLastCall,
    } : null,
    vitals: {
      onINP_ms: vitals ? round(vitals.value) : null, rating: vitals?.rating || null, delta: vitals ? round(vitals.delta) : null,
      entries: vitals?.entries || [], wait_ms: vitalsWaitMs,
    },
    longtasks: { count: longTasks.length, max_ms: longTasks.length ? round(Math.max(...longTasks.map((l) => l.duration_ms))) : 0, total_ms: round(longTasks.reduce((a, l) => a + l.duration_ms, 0)), items: longTasks.map((l) => ({ start_ms: l.start_ms, duration_ms: l.duration_ms })) },
    loaf: { count: loaf.length, max_ms: loaf.length ? round(Math.max(...loaf.map((l) => l.duration_ms))) : 0, blocking_max_ms: loaf.length ? round(Math.max(...loaf.map((l) => l.blocking_ms))) : 0 },
    api: resources,
    memory: rawAfter?.mem || rawEv?.mem || null,
    dom: rawEv?.dom || null,
    diag: rawEv?.diag ? {
      loadedCount: rawEv.diag.loadedCount, renderedRows: rawEv.diag.renderedRows, entriesCount: rawEv.diag.entriesCount,
      measuredKeyCount: rawEv.diag.measuredKeyCount, sticky: rawEv.diag.sticky, lastUpdate: rawEv.diag.lastUpdate,
      applyEntriesDiag: rawEv.diag.applyEntriesDiag, heightFlushCount: rawEv.diag.heightFlushCount,
    } : null,
    mockCalls: state.calls.map((c) => ({ keyword: c.keyword, status: c.status, offset: c.offset, returned: c.returned, matched: c.matched, hasMore: c.hasMore })),
    trace: traceFile ? { file: traceFile, summary: traceSummary } : null,
    profile: profileSummary,
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true })
  mkdirSync(TRACE_DIR, { recursive: true })
  const excludes = ['docs/audit', 'data/_testtmp', 'docs/audit/round4']
  const sourceStart = collectSourceState({ exclude: excludes })
  const { pw, version: pwVersion } = loadPlaywright()
  const browser = await pw.chromium.launch({
    headless: true,
    executablePath: existsSync(EDGE) ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  })
  let browserVersion = null
  try { browserVersion = browser.version() } catch {}
  // environment probe
  const probeCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const probePage = await probeCtx.newPage()
  await probePage.goto(BASE + '/?perf=0', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  const envProbe = await probePage.evaluate(() => {
    let renderer = null, vendor = null
    try {
      const c = document.createElement('canvas'); const gl = c.getContext('webgl') || c.getContext('experimental-webgl')
      if (gl) { const ext = gl.getExtension('WEBGL_debug_renderer_info'); renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR) }
    } catch {}
    return { userAgent: navigator.userAgent, platform: navigator.platform, hardwareConcurrency: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory ?? null, webgl_renderer: renderer, webgl_vendor: vendor, dpr: devicePixelRatio, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  }).catch(() => ({}))
  await probeCtx.close().catch(() => {})
  const software = !envProbe.webgl_renderer || /swiftshader|llvmpipe|software|basic render|microsoft basic|warp/i.test(String(envProbe.webgl_renderer))
  const servedStart = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const localDist = collectLocalWebDist(REPO)
  const startedAt = new Date().toISOString()
  const samples = []
  const failures = []
  const total = WARMUP + MEASURED
  console.log(`[${PHASE}] ${SCENARIO} dataset=${DATASET} warmup=${WARMUP} measured=${MEASURED} trace=${TRACE_MODE} profiles=${PROFILE_RUNS} base=${BASE}`)
  for (let rep = 0; rep < total; rep++) {
    const measured = rep >= WARMUP
    const mIndex = rep - WARMUP
    const wantTrace = measured && (TRACE_MODE === 'all' || (TRACE_MODE === 'first' && mIndex === 0))
    const wantProfile = measured && mIndex < PROFILE_RUNS
    let s
    try {
      s = await runSample(browser, rep, measured, wantTrace, wantProfile)
    } catch (e) {
      s = { scenario: SCENARIO, rep, measured, warmup: !measured, error: String(e && e.stack ? e.stack : e).slice(0, 1800), errors: [], search: {}, timing: {}, mid: null, after: null, vitals: {}, longtasks: {}, loaf: {}, api: [], mockCalls: [] }
    }
    samples.push(s)
    if (s.error) failures.push({ scenario: SCENARIO, rep, measured, error: s.error })
    console.log(`[${PHASE}] rep ${String(rep).padStart(2, '0')}${measured ? '' : ' (warmup)'} ${s.error ? 'ERROR ' + String(s.error).split('\n')[0].slice(0, 180) : 'ok'} INP=${s.search?.inp_ms ?? '-'}ms typing=${s.search?.typing_inp_ms ?? '-'} e2e=${s.timing?.node_e2e_ms ?? '-'}ms apiWait=${s.timing?.browser_api_wait_ms ?? '-'}ms vitals=${s.vitals?.onINP_ms ?? '-'} LT=${s.longtasks?.count ?? '-'}/${s.longtasks?.max_ms ?? '-'}ms wrongRows=${s.after?.wrongRows ?? '-'} stale=${s.after?.stale_last_call ?? '-'} trace=${s.trace ? 'y' : '-'}`)
  }
  await browser.close().catch(() => {})
  const sourceEnd = collectSourceState({ exclude: excludes })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const servedEnd = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const servedVsLocal = compareServedToLocal(servedEnd, localDist)
  const servedStable = JSON.stringify((servedStart.assets || []).map((a) => [a.path, a.sha256])) === JSON.stringify((servedEnd.assets || []).map((a) => [a.path, a.sha256]))
  const indexName = (servedEnd.assets || []).map((a) => a.path).find((p) => /assets\/index-.*\.js$/.test(p)) || null

  const measuredSamples = samples.filter((s) => s.measured)
  const ok = measuredSamples.filter((s) => !s.error)
  const values = (fn) => ok.map(fn).filter((x) => typeof x === 'number' && Number.isFinite(x))
  const inp = stats(values((s) => s.search?.inp_ms))
  const vitalsStats = stats(values((s) => s.vitals?.onINP_ms))
  const typingStats = stats(values((s) => s.search?.typing_inp_ms))
  const e2eStats = stats(values((s) => s.timing?.node_e2e_ms))
  const typingNodeStats = stats(values((s) => s.timing?.node_typing_ms))
  const afterTypingStats = stats(values((s) => s.timing?.node_after_typing_to_applied_ms))
  const browserTypingStats = stats(values((s) => s.timing?.browser_typing_ms))
  const apiWaitStats = stats(values((s) => s.timing?.browser_api_wait_ms))
  const ltMaxStats = stats(values((s) => s.longtasks?.max_ms))
  const ltCountStats = stats(values((s) => s.longtasks?.count))
  const wrongRowsTotal = ok.reduce((a, s) => a + (s.after?.wrongRows || 0), 0)
  const staleViolations = ok.filter((s) => s.after?.stale_last_call === true || s.after?.wrongRows > 0).length
  const midMislabeled = ok.filter((s) => s.mid?.old_result_mislabeled_as_new === true || (s.timeline?.old_result_mislabeled_as_new_violations || 0) > 0).length
  const appliedFailures = ok.filter((s) => !s.applied).length
  const errorsTotal = ok.reduce((a, s) => a + (s.errors?.length || 0), 0)
  const target = { inp_median_le_200: inp.median !== null && inp.median <= 200, inp_p95_le_500: inp.p95 !== null && inp.p95 <= 500, longtask_le_200: ltMaxStats.max !== null && ltMaxStats.max <= 200 }
  const traceSamples = measuredSamples.filter((s) => s.trace?.file)
  // trace aggregate
  const aggTop = new Map()
  for (const s of traceSamples) for (const f of (s.profile?.top_self || []).slice(0, 12)) {
    const k = `${f.function_name || f.name}|${String(f.url || '').split('/').pop()}|${f.line || ''}`
    const cur = aggTop.get(k) || { name: f.function_name || f.name, url: String(f.url || '').split('/').pop(), line: f.line || null, self_ms: 0 }
    cur.self_ms += f.self_ms || f.ms || 0
    aggTop.set(k, cur)
  }
  const phaseStats = {}
  const allPhaseNames = [...new Set(traceSamples.flatMap((s) => Object.keys(s.trace.summary?.phases || {})))]
  for (const p of allPhaseNames) {
    const arr = traceSamples.map((s) => s.trace.summary.phases?.[p]).filter(Boolean)
    phaseStats[p] = {
      long_task_max_ms: stats(arr.map((x) => x.long_task_max_ms)),
      long_task_total_ms: stats(arr.map((x) => x.long_task_total_ms)),
      long_task_count: stats(arr.map((x) => x.long_task_count)),
      script_self_ms: stats(arr.map((x) => x.script_self_ms)),
      style_layout_self_ms: stats(arr.map((x) => x.style_layout_self_ms)),
      gc_self_ms: stats(arr.map((x) => x.gc_self_ms)),
    }
  }
  const report = {
    schema: 'data2x.frontend-runs-inp-round5/v1',
    phase: PHASE,
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    base: BASE,
    scenario: SCENARIO,
    data_source: {
      kind: 'mock-fixture',
      note: `loaded ${DATASET} 条为单页 mock 夹具（首次无 cursor 的 /api/runs/all?pagination=cursor 一次返回全部；has_more=false）— 仅用于“已加载 ${DATASET} 条”搜索状态；非契约分页/加载性能结论；真实分页/加载更多见 frontend_runs_virtual_round5.mjs（Playwright pointer click）。搜索请求 keyword=ACDOCA 返回 100/页（has_more=true）。`,
      mocked: ['/api/runs/all?pagination=cursor → 确定性 mock；25ms 延迟', '/api/runs?limit=100 → []'],
      real: PHASE === 'after' ? ['真实 QA 18877：页面/build、/api/overview、/api/auth/me 等；runs/all 被 mock'] : ['baseline 静态 stub server（18883）：auth/overview 等为最小 stub；runs/all 被 mock'],
      keyword: KEYWORD, dataset: DATASET, api_delay_ms: API_DELAY, debounce_ms: DEBOUNCE_MS, type_delay_ms: TYPE_DELAY,
    },
    command: commandInfo(process.argv),
    git_head: sourceFields.git_head,
    worktree_clean: sourceFields.worktree_clean,
    source_state: sourceFields.source_state,
    source_stable: sourceFields.source_stable,
    source: sourceFields.source,
    source_end: sourceFields.source_end,
    environment: {
      ...collectEnvironment({ playwrightVersion: pwVersion }),
      browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: existsSync(EDGE) ? EDGE : null, version: browserVersion, user_agent: envProbe.userAgent },
      os: { platform: envProbe.platform || process.platform },
      launch_args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
      webgl_renderer: envProbe.webgl_renderer, webgl_vendor: envProbe.webgl_vendor,
      rendering: software ? 'software' : 'hardware-gpu', gpu_verified: false,
      gpu_note: 'headless + --disable-gpu：软件渲染；不代表真实 GPU/移动设备/生产用户。',
      hardware_concurrency: envProbe.hardwareConcurrency, device_memory_gb: envProbe.deviceMemory ?? null, dpr: envProbe.dpr, timezone: envProbe.timezone,
      viewport: { width: 1440, height: 900 },
    },
    served_frontend: {
      index_name: indexName, index_sha256: servedEnd.index_sha256 || null,
      served_start: { index_sha256: servedStart.index_sha256, assets_manifest_sha256: servedStart.assets_manifest_sha256 },
      served_end: { index_sha256: servedEnd.index_sha256, assets_manifest_sha256: servedEnd.assets_manifest_sha256 },
      served_assets_stable: servedStable,
      local_web_dist: { index_sha256: localDist.index_sha256, manifest_sha256: localDist.manifest_sha256, mtime: localDist.mtime },
      served_vs_local: servedVsLocal,
    },
    method: {
      scenario: SCENARIO, warmup_runs: WARMUP, measured_runs: MEASURED, fresh_context_per_sample: true,
      interaction: `Playwright locator click 聚焦 .hsearch-in → page.keyboard.type('${KEYWORD}', {delay:${TYPE_DELAY}}) 真实 CDP 键盘；INP 窗口从键入开始（不含聚焦 click）；独立 context。`,
      settle: `加载完成先等 ${SETTLE_LOAD}ms、聚焦后等 ${SETTLE_FOCUS}ms 再键入（排空 SwiftShader 首屏合成 backlog；baseline/after 同法；不计入 INP/e2e）。`,
      inp_definition: 'search 窗口内 Event Timing interactionId!=0 事件，按 interactionId 分组取每组最大 duration → 样本最大 = search_inp_ms（INP 代理）；另报 web-vitals 6.2.3 onINP（reportAllChanges:true）。',
      timing_definition: 'node_e2e = 键入开始→搜索应用完成（含 typing + debounce 240ms + API 25ms + 渲染）；browser_typing/browser_api_wait 为页面 performance.now 差；api_wait 含 debounce，不可当 INP；debounce 固定 240ms。',
      trace: `CDP Trace ${TRACE_MODE === 'all' ? '每 measured 样本' : TRACE_MODE === 'first' ? '首个 measured' : '关闭'}；marks r4:typing:* / r4:api-wait:*；V8 CPU Profile 前 ${PROFILE_RUNS} 个 measured 样本。`,
      vitals: 'web-vitals 6.2.3 dist/web-vitals.iife.js 注入；onINP(reportAllChanges:true, durationThreshold:16)；等 onINP 回调（最长 1600ms）后取 last。',
    },
    limitations: [
      'headless 软件渲染（gpu_verified=false），不是真实 GPU；绝对毫秒/目标判定是实验室观测，不是生产 RUM。',
      `loaded=${DATASET} 为单页 mock 夹具（非契约），仅用于搜索状态；不代表真实分页加载；搜索 keyword 请求为 100/页 mock。`,
      `n=${MEASURED} measured（warmup ${WARMUP}），独立 context；P95 为实验室样本分位，不是 RUM；全部原始样本/异常保留（failures=${failures.length}）。`,
      `trace ${TRACE_MODE === 'all' ? '对每个 measured 样本开启（可能带来轻微额外开销，baseline/after 同法）' : TRACE_MODE === 'first' ? '仅首个 measured 样本开启（其余无 trace 开销）' : '关闭'}；CPU Profile 仅前 ${PROFILE_RUNS} 个 measured 样本。`,
      'baseline 与 after 的 dist 不同（baseline Round4 旧 dist；after R5 最终 build）；Q 端页面壳/overview 在 baseline 为 stub、after 为 QA；runs/all 数据两侧同一 mock 数据集/延迟。',
      'web-vitals onINP 需要 idle 回调（最长约 1s）才更新；每样本等待最长 1600ms，可能因等待使单样本更慢，不影响 INP 原始事件 duration。',
      `settle=${SETTLE_LOAD}ms + focus settle=${SETTLE_FOCUS}ms 排除首屏合成 backlog；若 settle 更短，SwiftShader/glass 页面 INP 会显著更高（baseline 350ms→~976ms，3000ms→~232ms 的 quick 探测）；这是测量方法限制，必须与绝对数一起读。`,
    ],
    failures,
    checks: {
      stale_overwrite_violations: staleViolations,
      old_result_mislabeled_as_new_violations: midMislabeled,
      wrong_result_rows_total: wrongRowsTotal,
      applied_failures: appliedFailures,
      errors_total: errorsTotal,
      all_last_calls_final_keyword: ok.every((s) => s.after?.last_call_keyword === KEYWORD),
      note: '每样本：每 40ms timeline 采样「筛选后」标签 + 当前 input.value + pending + 可见行：若筛选后、无 pending 提示、行非空、输入非空且行不匹配**当前输入** → old_result_mislabeled；部分关键字中间查询或 pending 更新中不计。应用完成后可见行必须全部包含最终 ACDOCA；最后 mock keyword 必须为 ACDOCA；stale/wrongRows 计入 violations 保留。',
    },
    targets: {
      inp_median_ms_le_200: target.inp_median_le_200,
      inp_p95_ms_le_500: target.inp_p95_le_500,
      search_longtask_max_le_200: target.longtask_le_200,
      inp_median_ms: inp.median, inp_p95_ms: inp.p95, inp_max_ms: inp.max, longtask_max_ms: ltMaxStats.max,
      verdict: target.inp_median_le_200 && target.inp_p95_le_500 ? 'met' : 'not_met',
      note: '未达标即 not_met；不以 checks passed 覆盖。',
    },
    summary: {
      measured_runs_requested: MEASURED, measured_runs_completed: measuredSamples.length, measured_runs_ok: ok.length,
      search_inp_ms: inp, web_vitals_oninp_ms: vitalsStats, typing_inp_ms: typingStats,
      search_e2e_node_ms: e2eStats, typing_node_ms: typingNodeStats, after_typing_to_applied_node_ms: afterTypingStats,
      browser_typing_ms: browserTypingStats, browser_api_wait_ms: apiWaitStats,
      longtask_max_ms: ltMaxStats, longtask_count: ltCountStats,
      vitals_compared: { both_present: ok.filter((s) => s.vitals?.onINP_ms != null && s.search?.inp_ms != null).length, max_abs_diff: ok.filter((s) => s.vitals?.onINP_ms != null && s.search?.inp_ms != null).length ? round(Math.max(...ok.filter((s) => s.vitals?.onINP_ms != null && s.search?.inp_ms != null).map((s) => Math.abs(s.vitals.onINP_ms - s.search.inp_ms)))) : null },
    },
    trace_aggregate: {
      trace_files: traceSamples.map((s) => ({ rep: s.rep, file: s.trace.file.rel || s.trace.file.name })),
      phase_stats: phaseStats,
      top_functions_self_ms: [...aggTop.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 12).map((x) => ({ ...x, self_ms: round(x.self_ms) })),
    },
    samples,
  }
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[${PHASE}] report -> ${path.relative(REPO, OUT)} (${(JSON.stringify(report).length / 1024).toFixed(0)} KB)`)
  console.log(`[${PHASE}] INP ms median=${inp.median} p75=${inp.p75} p95=${inp.p95} max=${inp.max} (n=${inp.n}) | vitals onINP median=${vitalsStats.median} p95=${vitalsStats.p95} | typingInp median=${typingStats.median} | e2e median=${e2eStats.median} | apiWait median=${apiWaitStats.median} | LTmax=${ltMaxStats.max}ms | wrongRows=${wrongRowsTotal} stale=${staleViolations} midMislabeled=${midMislabeled} | target=${report.targets.verdict}`)
  console.log(`[${PHASE}] source=${sourceFields.source_state}/${sourceFields.source_stable} served=${indexName} sha=${String(servedEnd.index_sha256 || '').slice(0, 12)} stable=${servedStable}`)
  if (failures.length) { console.log(`[${PHASE}] failures=${failures.length}`); for (const f of failures.slice(0, 8)) console.log('  -', f.rep, String(f.error).slice(0, 220).replace(/\n/g, ' ')) }
}
main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1) })
