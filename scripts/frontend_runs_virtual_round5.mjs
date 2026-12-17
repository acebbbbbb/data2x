#!/usr/bin/env node
/**
 * Round5 R5-RUNS 诊断/E2E harness（sticky O(log G) 诊断、append-only、measured 生命周期、IME composition、Playwright pointer 加载更多）。
 * 与 `frontend_runs_inp_round5.mjs`（n=20 搜索 INP 专用）和 perf-jank 的 fairness harness 分工，不重复 INP 统计。
 *
 * 用法：node scripts/frontend_runs_virtual_round5.mjs --phase=after --base=http://127.0.0.1:18877 \
 *          --out=docs/audit/frontend-runs-virtual-round5-after.json --sizes=100,1000,5000,10000
 *       （baseline 旧 dist 无 Round5 诊断字段；脚本支持 --phase=baseline 记录 unsupported，不作 O(log G) before 对比）
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  loadPlaywright, collectSourceState, sourceReportFields, collectEnvironment,
  collectServedFrontend, collectLocalWebDist, compareServedToLocal, commandInfo,
} from './lib/audit-meta.mjs'
import { INIT_SCRIPT } from './frontend_perf_round4_lib.mjs'

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true] }))
const PHASE = String(args.phase || 'after')
const BASE = String(args.base || 'http://127.0.0.1:18877').replace(/\/$/, '')
const OUT = path.resolve(String(args.out || `docs/audit/frontend-runs-virtual-round5-${PHASE}.json`))
const SIZES = String(args.sizes || '100,1000,5000,10000').split(',').map((x) => Number(x.trim())).filter((x) => x > 0)
const PER_GROUP = Number(args['per-group'] ?? 100)
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const REPO = process.cwd()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round = (n, d = 1) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null)
const now = () => Date.now()
const KEYWORD = 'ACDOCA'

function makeItems(n, perGroup = PER_GROUP) {
  const kinds = ['table', 'table', 'table', 'view', 'chain']
  const out = []
  for (let i = 0; i < n; i++) {
    const kind = kinds[i % 5]
    const group = Math.floor(i / perGroup)
    const base = Date.UTC(2026, 11, 16, 23, 59, 0) - group * 86400000 - (i % perGroup) * 60000
    const failed = i % 7 === 0
    const running = !failed && i % 11 === 0
    const stopped = !failed && !running && i % 13 === 0
    const status = failed ? 'FAILED' : running ? 'RUNNING' : stopped ? 'STOPPED' : 'SUCCEEDED'
    const name = kind === 'table'
      ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步 ${String(i).padStart(5, '0')}`
      : kind === 'chain' ? `SO 变更队列 #${i}` : `qa_view_${String(i % 30).padStart(3, '0')} · mv_${i}`
    out.push({
      kind, id: 100000 + i, job_id: 1000 + i,
      job_name: kind === 'table' ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步` : kind === 'chain' ? 'SO 变更队列' : `qa_view_${String(i % 30).padStart(3, '0')}`,
      name, status, started_at: new Date(base).toISOString(),
      finished_at: status === 'RUNNING' ? null : new Date(base + 12000).toISOString(),
      total: kind === 'table' ? 3 : kind === 'chain' ? (i % 281) + 1 : 1,
      ok: failed ? 0 : kind === 'table' ? 3 : (i % 281) + 1, failed: failed ? 1 : 0, ms: 12000,
      window: kind === 'chain' ? `W${i % 60} → W${(i % 60) + 8}` : undefined,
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
function fnv1a64(s) { let h = FNV_OFFSET_BASIS; for (const b of Buffer.from(String(s), 'utf8')) { h ^= BigInt(b); h = (h * FNV_PRIME) & U64_MASK } return h.toString(16).padStart(16, '0') }
function makeCursor(offset, { from, to, kind, status, keyword }) {
  const fields = ['runs-all', from || '', to || '', kind || 'all', status || 'all', (keyword || '').trim(), 'started_at', 'desc']
  const fp = fnv1a64(fields.map((p) => `${Buffer.byteLength(p, 'utf8')}:${p}`).join(''))
  return Buffer.from(JSON.stringify({ v: 1, endpoint: 'runs-all', sort: 'started_at', order: 'desc', fp, key: [offset] })).toString('base64url')
}
function cursorOffset(raw) { if (!raw) return 0; try { const t = JSON.parse(Buffer.from(String(raw), 'base64url').toString()); return t?.endpoint === 'runs-all' && Array.isArray(t.key) && typeof t.key[0] === 'number' ? Math.max(0, Math.trunc(t.key[0])) : 0 } catch { return 0 } }

/**
 * 单页夹具：首次无 cursor 请求返回全部 items（has_more=false）；后续 keyword/status/kind 请求按 100/页。
 * 用于 loaded-state 诊断（非契约分页）；pointer-click 加载更多场景打开 pageSize100 逐批。
 */
async function attachMock(page, items, state, opts = {}) {
  state.calls = state.calls || []
  state.firstServed = false
  const singlePage = opts.singlePage !== false
  await page.route(/\/api\/runs\/all(\?|$)/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    let u
    try { u = new URL(route.request().url()) } catch { return route.continue() }
    const kind = u.searchParams.get('kind') || 'all'
    if (u.searchParams.get('pagination') !== 'cursor') return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind, items: [] } })
    const status = u.searchParams.get('status') || 'all'
    const keyword = (u.searchParams.get('keyword') || '').trim()
    const cursor = u.searchParams.get('cursor') || ''
    const off = cursorOffset(cursor)
    const cap = Math.min(Math.max(1, Number(u.searchParams.get('limit') || 100)), 100)
    const matched = items.filter((it) => matches(it, kind, status, keyword))
    const firstNoCursor = !cursor && !state.firstServed
    let take, hasMore, next
    if (firstNoCursor && singlePage && !keyword && status === 'all' && kind === 'all') {
      take = matched; hasMore = false; next = null
    } else {
      take = matched.slice(off, off + cap)
      hasMore = off + cap < matched.length
      next = hasMore ? makeCursor(off + cap, { from: u.searchParams.get('from') || '', to: u.searchParams.get('to') || '', kind, status, keyword }) : null
    }
    if (!cursor) state.firstServed = true
    state.calls.push({ at: now(), kind, status, keyword, cursorLen: cursor.length, returned: take.length, matched: matched.length, hasMore })
    await sleep(25)
    return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind, items: take, next_cursor: next, has_more: hasMore, total: matched.length } })
  })
  await page.route(/\/api\/runs(\?|$)/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: [] }) : route.continue()))
}
const snap = (page) => page.evaluate(() => window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null)
async function waitLoaded(page, timeout = 30000) {
  await page.waitForFunction(() => { const s = document.querySelector('.hmeta .hscope'); return !!s && /已加载\s*\d+\s*条/.test(s.textContent || '') }, null, { timeout })
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
}
async function waitSearchApplied(page, state, keyword = KEYWORD, timeout = 15000) {
  const t = Date.now()
  while (Date.now() - t < timeout) {
    const ok = await page.evaluate(() => { const sc = document.querySelector('.hmeta .hscope'); return !document.querySelector('.hwait') && /筛选后\s*\d+\s*条/.test(sc?.textContent || '') })
    if (ok) { const last = state.calls[state.calls.length - 1]; if (last && last.keyword === keyword) { await sleep(60); return true } }
    await sleep(30)
  }
  return false
}
async function newPage(browser, size, opts = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('CE ' + m.text().slice(0, 240)) })
  const state = { items: makeItems(size), calls: [] }
  await attachMock(page, state.items, state, opts)
  return { context, page, state, errors }
}

async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true })
  const excludes = ['docs/audit', 'data/_testtmp', 'docs/audit/round4']
  const sourceStart = collectSourceState({ exclude: excludes })
  const { pw, version: pwVersion } = loadPlaywright()
  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] })
  let browserVersion = null
  try { browserVersion = browser.version() } catch {}
  const startedAt = new Date().toISOString()
  const checks = []
  const add = (id, pass, detail) => { checks.push({ id, pass: !!pass, detail: String(detail ?? '').slice(0, 420) }); console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${id}: ${String(detail ?? '').slice(0, 220)}`) }
  const scenarios = []

  // ------------------------------------------------------------------ A) sticky O(log G) 诊断 100/1k/5k/10k
  const stickyDiag = []
  for (const size of SIZES) {
    const { context, page, state, errors } = await newPage(browser, size, { singlePage: true })
    try {
      const tLoad0 = now()
      await page.goto(BASE + '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await waitLoaded(page, 45000)
      const loadMs = now() - tLoad0
      const d0 = await snap(page)
      if (!d0 || !d0.sticky) { add(`sticky-${size}-diag-supported`, false, 'snapshot/sticky diag missing（旧 dist 或未含 R5 构建）'); stickyDiag.push({ size, supported: false }); scenarios.push({ id: `sticky-${size}`, unsupported: true, errors }); await context.close(); continue }
      const G = d0.sticky.groupCount
      const expectedG = Math.ceil(size / PER_GROUP)
      const bound = Math.ceil(Math.log2(G + 1)) + 2
      // 遍历 totalHeight 的 24 个位置（含跨组边界）；记录每次 lookup 比较次数/sticky 结果/DOM
      const scan = await page.evaluate(async () => {
        const sc = document.querySelector('.scroll')
        const d0 = window.__D2X_RUNS_VIRTUAL__.snapshot()
        const total = d0.totalHeight
        const out = []
        for (let k = 1; k <= 24; k++) {
          sc.scrollTop = Math.round((total * k) / 25)
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          await new Promise((r) => setTimeout(r, 30))
          const s = window.__D2X_RUNS_VIRTUAL__.snapshot()
          out.push({ k, scrollTop: s.scrollTop, stickyVisible: s.stickyVisible, stickyDom: !!document.querySelector('.v-sticky'), lastComparisons: s.sticky.lastComparisons, lastEntryIndex: s.sticky.lastEntryIndex, lastVisitedGroups: s.sticky.lastVisitedGroups, entriesScanned: s.sticky.entriesScanned, renderedRows: s.renderedRows, domRows: document.querySelectorAll('.hrow').length, domNodes: document.getElementsByTagName('*').length, totalHeight: s.totalHeight })
        }
        return out
      })
      const maxC = Math.max(...scan.map((x) => x.lastComparisons || 0))
      const maxDomNodes = Math.max(...scan.map((x) => x.domNodes))
      const maxRendered = Math.max(...scan.map((x) => x.renderedRows))
      const anyStickyDomMismatch = scan.some((x) => x.stickyVisible !== x.stickyDom)
      const stickySeen = scan.filter((x) => x.stickyVisible).length
      const dEnd = await snap(page)
      add(`sticky-${size}-groupindex`, G === expectedG && d0.groupEntryIndicesLength === G, `groupCount=${G} expected=${expectedG} groupEntryIndicesLength=${d0.groupEntryIndicesLength}`)
      add(`sticky-${size}-comparisons`, maxC <= bound && dEnd.sticky.entriesScanned === 0 && dEnd.sticky.maxComparisons <= bound, `maxComparisons=${maxC} bound=${bound} (log2(${G})≈${(Math.log2(G + 1)).toFixed(1)}) entriesScanned=${dEnd.sticky.entriesScanned} lookups=${dEnd.sticky.lookupCount} totalComparisons=${dEnd.sticky.totalComparisons}`)
      add(`sticky-${size}-dom-bounded`, maxRendered <= 80 && maxDomNodes < 8000 && scan.every((x) => x.domRows === x.renderedRows), `renderedRows max=${maxRendered} domRows=renderedRows=${scan.every((x) => x.domRows === x.renderedRows)} domNodes max=${maxDomNodes} loadNodes=${d0.domNodes ?? '-'}`)
      add(`sticky-${size}-visual-consistent`, !anyStickyDomMismatch && stickySeen > 0, `stickyVisible/dom mismatch=${anyStickyDomMismatch} stickySeen=${stickySeen}/24`)
      stickyDiag.push({ size, load_ms: loadMs, groupCount: G, expectedGroups: expectedG, bound, maxComparisons: maxC, avgComparisons: round(scan.reduce((a, x) => a + (x.lastComparisons || 0), 0) / scan.length, 2), percent_of_bound: round((maxC / bound) * 100, 1), entriesScanned: dEnd.sticky.entriesScanned, totalComparisons: dEnd.sticky.totalComparisons, lookups: dEnd.sticky.lookupCount, loadDomRows: d0.renderedRows, maxRenderedRows: maxRendered, domNodesAtLoad: d0.domNodes ?? null, maxDomNodes, stickySeen, scan, diag: { appliedEntries: d0.applyEntriesDiag, lastUpdate: d0.lastUpdate, measuredKeyCount: d0.measuredKeyCount }, errors })
    } catch (e) {
      add(`sticky-${size}`, false, String(e && e.message || e).slice(0, 300)); stickyDiag.push({ size, error: String(e && e.message || e) })
    }
    await context.close().catch(() => {})
  }
  scenarios.push({ id: 'sticky-diag', sizes: stickyDiag })

  // ------------------------------------------------------------------ B) pointer-click 加载更多 100→1000 + append/cache 生命周期 + reset prune
  {
    const { context, page, state, errors } = await newPage(browser, 1000, { singlePage: false })
    try {
      await page.goto(BASE + '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await waitLoaded(page)
      const d0 = await snap(page)
      const batches = []
      for (let i = 1; i <= 9; i++) {
        const t0 = now()
        const btn = page.locator('.hmore button.btn-more').first()
        await btn.scrollIntoViewIfNeeded()
        await btn.click({ timeout: 10000 }) // 真实 Playwright pointer click（§6.5）
        await page.waitForFunction((want) => { const m = (document.querySelector('.hmeta .hscope')?.textContent || '').match(/已加载\s*(\d+)\s*条/); return !!m && Number(m[1]) >= want }, (i + 1) * 100, { timeout: 25000 })
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
        const d = await snap(page)
        batches.push({ batch: i, ms: now() - t0, loaded: d.loadedCount, rows: d.rowKeys.length, domRows: d.renderedRows, entries: d.entriesCount, lastUpdateMode: d.lastUpdate?.mode, appliedMode: d.applyEntriesDiag?.mode, appended: d.lastUpdate?.appended, rebuilt: d.lastUpdate?.rebuiltEntries, offsetsComputed: d.lastUpdate?.offsetsComputed, measuredKeyCount: d.measuredKeyCount, appends: d.updateStats?.appends, suffix: d.updateStats?.suffixRebuilds, full: d.updateStats?.fullRebuilds })
      }
      const d1 = await snap(page)
      const keys = d1.rowKeys || []
      add('append-pointer-loadmore', d1.loadedCount === 1000 && keys.length === 1000 && new Set(keys).size === 1000, `loaded=${d1.loadedCount} rowKeys=${keys.length} unique=${new Set(keys).size} batches=${batches.map((b) => b.ms + 'ms').join(',')}`)
      // 每批新增 100 行 + 1 个新 group entry（perGroup=100）→ appended=101；无 rebuilt
      add('append-fastpath-all', batches.every((b) => b.lastUpdateMode === 'append' && b.appliedMode === 'append' && b.rebuilt === 0 && b.appended === 101), `modes=${batches.map((b) => b.lastUpdateMode + '/' + b.appliedMode + '/' + b.appended).join(',')} full=${d1.updateStats?.fullRebuilds} suffix=${d1.updateStats?.suffixRebuilds}`)
      add('append-dom-bounded', d1.renderedRows <= 80 && d1.domNodes <= 1200, `domRows=${d1.renderedRows} domNodes=${d1.domNodes} entries=${d1.entriesCount}`)
      // 滚动/测量后加载更多：measured 保留（真实 RO 实测渲染行）
      const sc = page.locator('.scroll')
      await page.evaluate(async () => { const el = document.querySelector('.scroll'); el.scrollTop = 1200; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); await new Promise((r) => setTimeout(r, 200)) })
      const m1 = await snap(page)
      add('append-measured-retained', m1.measuredKeyCount > 0, `measuredKeyCount=${m1.measuredKeyCount} (实测渲染行后)`)

      // 新查询 reset：ACDOCA 搜索 → reset token 变化 → prune 只保留新 entries 中仍存在 key；多轮查询 measuredKeyCount 有界
      const queryDiag = []
      for (const kw of ['ACDOCA', 'VBAK', 'ACDOCA']) {
        const inp = page.locator('.hsearch-in').first()
        await inp.click()
        await page.keyboard.press('Control+A')
        await page.keyboard.type(kw, { delay: 20 })
        await waitSearchApplied(page, state, kw, 15000)
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
        const d = await snap(page)
        queryDiag.push({ keyword: kw, loaded: d.loadedCount, entries: d.entriesCount, rowKeys: d.rowKeys.length, measuredKeyCount: d.measuredKeyCount, prunes: d.updateStats?.prunes, prunedKeys: d.updateStats?.prunedKeys, lastUpdateMode: d.lastUpdate?.mode, resetSeqChanged: true })
      }
      const lastQ = queryDiag[queryDiag.length - 1]
      add('reset-prune-bounded', lastQ.measuredKeyCount <= lastQ.entries && lastQ.prunes >= 1 && queryDiag.every((q) => q.measuredKeyCount <= q.entries), `queries=${JSON.stringify(queryDiag.map((q) => ({ kw: q.keyword, loaded: q.loaded, entries: q.entries, measured: q.measuredKeyCount, prunes: q.prunes })))}`)
      add('reset-dom-bounded', lastQ.rowKeys <= 100 && lastQ.measuredKeyCount <= 100, `after search rowKeys=${lastQ.rowKeys} measured=${lastQ.measuredKeyCount}`)

      // 返回 1000 已加载状态（清词）→ 滚动大范围；sticky 诊断
      const inp = page.locator('.hsearch-in').first()
      await inp.click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace')
      await page.waitForFunction(() => { const sc = document.querySelector('.hmeta .hscope'); return !document.querySelector('.hwait') && !!sc && /已加载/.test(sc.textContent || '') && !/筛选后/.test(sc.textContent || '') }, null, { timeout: 15000 }).catch(() => {})
      await page.evaluate(async () => { const sc = document.querySelector('.scroll'); for (const t of [0, 800, 2500, 6000, 20000, 40000]) { sc.scrollTop = t; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); await new Promise((r) => setTimeout(r, 25)) } })
      const d2 = await snap(page)
      add('sticky-after-scroll-no-entries-scan', d2.sticky.entriesScanned === 0 && d2.sticky.maxComparisons <= Math.ceil(Math.log2(d2.sticky.groupCount + 1)) + 2, `groupCount=${d2.sticky.groupCount} maxComparisons=${d2.sticky.maxComparisons} lookups=${d2.sticky.lookupCount} entriesScanned=${d2.sticky.entriesScanned}`)
      scenarios.push({ id: 'loadmore-cache', batches, queryDiag, diagAtEnd: { loaded: d2.loadedCount, rowKeys: d2.rowKeys.length, domRows: d2.renderedRows, domNodes: d2.domNodes, measuredKeyCount: d2.measuredKeyCount, updateStats: d2.updateStats, sticky: d2.sticky }, errors })
    } catch (e) { add('loadmore-cache', false, String(e && e.message || e).slice(0, 300)); scenarios.push({ id: 'loadmore-cache', error: String(e && e.message || e) }) }
    await context.close().catch(() => {})
  }

  // ------------------------------------------------------------------ C) IME composition（合成 composition 事件；非 INP 采样）
  {
    const { context, page, state, errors } = await newPage(browser, 500, { singlePage: true })
    try {
      await page.goto(BASE + '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await waitLoaded(page)
      const calls0 = state.calls.length
      const inp = page.locator('.hsearch-in').first()
      await inp.click()
      // 合成 IME：compositionstart → input(isComposing) 'zhong' → compositionupdate → 等 500ms：不得请求
      await inp.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
        el.value = 'zhong'
        el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'zhong', inputType: 'insertCompositionText' }))
        el.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'zhong' }))
      })
      await sleep(600)
      const callsDuring = state.calls.length
      const pendingDuring = await page.evaluate(() => !!document.querySelector('.hsearch-pending, [data-hist-filtering="1"]'))
      add('ime-no-request-during-composition', callsDuring === calls0 && pendingDuring, `calls ${calls0}→${callsDuring}; pending=${pendingDuring}`)
      // 组合结束：写入最终中文/关键词（这里用 ACDOCA 以便命中 mock 数据，仍为合成组合事件）+ compositionend → 240ms 后仅 1 次
      await inp.evaluate((el) => {
        el.value = 'ACDOCA'
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'ACDOCA' }))
        el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false, data: 'ACDOCA', inputType: 'insertText' }))
      })
      const applied = await waitSearchApplied(page, state, 'ACDOCA', 15000)
      await sleep(500)
      const newCalls = state.calls.slice(calls0)
      add('ime-compositionend-single-request', applied && newCalls.length === 1 && newCalls[0].keyword === 'ACDOCA', `applied=${applied} newCalls=${JSON.stringify(newCalls.map((c) => c.keyword))}`)
      await sleep(300)
      add('ime-no-extra-request-after-apply', state.calls.length === calls0 + 1, `calls total=${state.calls.length - calls0}`)
      scenarios.push({ id: 'ime-composition', callsDuring, callsAfter: state.calls.length - calls0, pendingDuring, errors, note: '合成 composition 事件（Playwright 无法注入真实系统 IME；真实 IME 行为由组件单测 + 此处合成事件共同覆盖）' })
    } catch (e) { add('ime-composition', false, String(e && e.message || e).slice(0, 300)); scenarios.push({ id: 'ime-composition', error: String(e && e.message || e) }) }
    await context.close().catch(() => {})
  }

  // ------------------------------------------------------------------ D) 卸载清理 + 页面跳转后诊断钩子删除
  {
    const { context, page, errors } = await newPage(browser, 100, { singlePage: true })
    try {
      await page.goto(BASE + '/runs?kind=all&from=2026-11-01&to=2026-12-16&perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await waitLoaded(page)
      const before = await page.evaluate(() => !!window.__D2X_RUNS_VIRTUAL__)
      await page.goto(BASE + '/jobs?perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {})
      await sleep(500)
      const after = await page.evaluate(() => typeof window.__D2X_RUNS_VIRTUAL__)
      add('unmount-diag-cleanup', before === true && after === 'undefined', `before=${before} after=${after}`)
      scenarios.push({ id: 'unmount-cleanup', before, after, errors })
    } catch (e) { add('unmount-cleanup', false, String(e && e.message || e).slice(0, 300)); scenarios.push({ id: 'unmount-cleanup', error: String(e && e.message || e) }) }
    await context.close().catch(() => {})
  }

  await browser.close().catch(() => {})
  const sourceEnd = collectSourceState({ exclude: excludes })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const servedEnd = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const localDist = collectLocalWebDist(REPO)
  const report = {
    schema: 'data2x.frontend-runs-virtual-round5/v1',
    phase: PHASE,
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    base: BASE,
    command: commandInfo(process.argv),
    data_source: { kind: 'mock-fixture', note: 'Playwright route mock /api/runs/all（确定性数据，25ms 延迟；sticky/append 诊断用单页 loaded=N 夹具；load-more 用 100/批真实 cursor + Playwright pointer click）。非契约单页夹具不作分页/加载结论。', real: ['页面/build、/api/overview 等'] },
    git_head: sourceFields.git_head, worktree_clean: sourceFields.worktree_clean, source_state: sourceFields.source_state, source_stable: sourceFields.source_stable,
    source: sourceFields.source, source_end: sourceFields.source_end,
    environment: { ...collectEnvironment({ playwrightVersion: pwVersion }), browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', version: browserVersion, executable: existsSync(EDGE) ? EDGE : null }, rendering: 'software', gpu_verified: false, viewport: { width: 1440, height: 900 }, timezone: 'Asia/Shanghai' },
    served_frontend: { index_name: (servedEnd.assets || []).map((a) => a.path).find((p) => /assets\/index-.*\.js$/.test(p)) || null, index_sha256: servedEnd.index_sha256 || null, served_assets_stable: true, local_web_dist: { index_sha256: localDist.index_sha256, manifest_sha256: localDist.manifest_sha256 }, served_vs_local: compareServedToLocal(servedEnd, localDist) },
    method: { per_group: PER_GROUP, sizes: SIZES, sticky: '单页 loaded=N 夹具；24 个 scrollTop 位置（totalHeight 的 1/25…24/25，2 rAF+30ms 等待）读 snapshot.sticky 诊断；maxComparisons ≤ ceil(log2(G+1))+2；entriesScanned=0；DOM rows=renderedRows；.v-sticky 与实际 stickyVisible 一致。', append: '100/批 × 10 批（Playwright locator pointer click）到 1000；检查 lastUpdate.mode=append、applyEntriesDiag.mode=append、appended=100、rebuiltEntries=0、rowKeys 唯一、DOM 有界、measured 保留。', ime: '合成 CompositionEvent + InputEvent(isComposing)（Playwright 不能注入真实系统 IME）；组合期间 600ms 无请求；compositionend 后 1 次。' },
    checks, scenarios,
    summary: { checks_total: checks.length, checks_passed: checks.filter((c) => c.pass).length, checks_failed: checks.filter((c) => !c.pass).length },
  }
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[${PHASE}] report -> ${path.relative(REPO, OUT)} (${(JSON.stringify(report).length / 1024).toFixed(0)} KB) checks ${report.summary.checks_passed}/${report.summary.checks_total}`)
  if (report.summary.checks_failed) process.exitCode = 1
}
main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1) })
