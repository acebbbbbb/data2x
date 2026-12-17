#!/usr/bin/env node
/**
 * Round4 R4-RUNS-VIRTUAL — Runs 同步历史虚拟滚动 / 搜索 / 筛选 / 滚动基准 + E2E 检查。
 *
 * 与 round3 `frontend_perf_trace_round3.mjs` 的区别（不复用 round3 数字）：
 *   - 面向 Round4 Runs 历史：mock 100 / 1,000(逐步 load-more) / 5,000(单页压力) + 390×844 + 真实 QA 场景；
 *   - 明确 mock：`/api/runs/all?...pagination=cursor` 由 Playwright route 返回确定数据（固定 25ms 服务端延迟），
 *     `/api/runs?limit=100` 返回 []（排除“运行记录”表噪声）；真实场景不 mock runs/all；
 *   - 每个场景 warmup 1 + measured n（默认 5），全新 browser context；输出 n/median/P75/P95/max 与全部原始样本；
 *   - 分相：load / scroll / expand / search / status-filter / kind-filter / load-more-N；
 *     Event Timing（真实键入/点击交互的 inputDelay/processing/presentation）与 e2e（含防抖+API+渲染）分开；
 *   - CDP Trace + V8 CPU Profile（第 1 个 measured 样本）+ longtask/LoAF/ResourceTiming/JS Heap；
 *   - 快速滚动：rAF 逐帧采样可视行/空白帧/重复 key/重叠/max frame gap/max DOM nodes；
 *   - `--assert`：运行 E2E 检查（虚拟 DOM 上界、滚动、动态高度/展开持久、搜索竞态、失败重试、键盘/焦点/ARIA、移动端无横向溢出）。
 *
 * 用法：
 *   node scripts/frontend_runs_virtual_round4.mjs --phase=baseline [--runs=5 --warmup=1]
 *   node scripts/frontend_runs_virtual_round4.mjs --phase=after --assert
 * 参数：--phase=baseline|after|quick|checks --base= --runs= --warmup= --only= --out= --traces= --delay=25 --assert --no-trace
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
if (!['baseline', 'after', 'quick', 'checks'].includes(PHASE)) {
  console.error('--phase 只能是 baseline|after|quick|checks')
  process.exit(2)
}
const BASE = String(args.base || 'http://127.0.0.1:18877').replace(/\/$/, '')
const REPO = process.cwd()
const OUT = path.resolve(String(args.out || `docs/audit/round4/frontend-runs-virtual-round4-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || 'docs/audit/round4/traces'))
const MEASURED = PHASE === 'quick' ? 1 : Math.max(1, Number(args.runs ?? 5))
const WARMUP = PHASE === 'quick' ? 0 : Math.max(0, Number(args.warmup ?? 1))
const DELAY = Number(args.delay ?? 25)
const NO_TRACE = !!args['no-trace']
const DO_ASSERT = !!args.assert || PHASE === 'checks'
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
const now = () => Date.now()

// ---- cursor 契约：前端会校验 opaque cursor（base64url JSON + 指纹），mock 必须生成合法 token，
// 否则前端 normalizeListQuery 会丢弃非法 cursor 并在 loadMore 时回退到第一页（导致「游标没有前进」）。
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const U64_MASK = 0xffffffffffffffffn
function fnv1a64(s) {
  let hash = FNV_OFFSET_BASIS
  const bytes = Buffer.from(String(s), 'utf8')
  for (const b of bytes) {
    hash ^= BigInt(b)
    hash = (hash * FNV_PRIME) & U64_MASK
  }
  return hash.toString(16).padStart(16, '0')
}
function makeRunsAllCursor(offset, { from, to, kind, status, keyword }) {
  const fields = ['runs-all', from || '', to || '', kind || 'all', status || 'all', (keyword || '').trim(), 'started_at', 'desc']
  const fp = fnv1a64(fields.map((p) => `${Buffer.byteLength(p, 'utf8')}:${p}`).join(''))
  const token = { v: 1, endpoint: 'runs-all', sort: 'started_at', order: 'desc', fp, key: [offset] }
  return Buffer.from(JSON.stringify(token), 'utf8').toString('base64url')
}
function decodeRunsAllCursor(raw) {
  if (!raw) return 0
  try {
    const t = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'))
    if (t && t.endpoint === 'runs-all' && Array.isArray(t.key) && typeof t.key[0] === 'number') return Math.max(0, Math.trunc(t.key[0]))
  } catch {}
  return 0
}

// ---------------------------------------------------------------------------
// 确定性 mock 数据：混合 kind / 状态 / 日期；名称含 ACDOCA（可搜索）与失败消息（可搜索）
// ---------------------------------------------------------------------------
function makeItems(n) {
  const kinds = ['table', 'table', 'table', 'view', 'chain']
  const out = []
  for (let i = 0; i < n; i++) {
    const kind = kinds[i % kinds.length]
    const day = 16 - Math.floor(i / 360) // 约 360 条/天 → 14 天（10000 条内不跨月）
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
    const item = {
      kind,
      id: 100000 + i,
      job_id: 1000 + i,
      job_name: kind === 'table' ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步` : kind === 'chain' ? 'SO 变更队列' : `qa_view_${String(i % 30).padStart(3, '0')}`,
      name,
      status,
      started_at: started,
      finished_at: status === 'RUNNING' ? null : new Date(base + 12000).toISOString(),
      total: kind === 'table' ? 3 : kind === 'chain' ? (i % 281) + 1 : 1,
      ok: failed ? 0 : kind === 'table' ? 3 : (i % 281) + 1,
      failed: failed ? 1 : 0,
      ms: 12000,
    }
    if (kind === 'chain') {
      item.window = `2026112501${String(i % 60).padStart(2, '0')} → 2026112509${String(i % 60).padStart(2, '0')}`
      item.message = failed
        ? `窗口 202611250... ${(i % 281) + 1} 张单据（run #${1000 + i}） FAILED：连接超时`
        : `窗口 202611250... ${(i % 281) + 1} 张单据（run #${1000 + i}） SUCCEEDED`
    } else if (kind === 'view') {
      item.message = failed ? `视图同步失败：Doris 查询超时（mv_${i}）` : null
    } else if (failed) {
      item.message = `同步失败：连接超时（第 ${i} 条），请检查 HANA 连接`
    } else {
      item.message = null
    }
    out.push(item)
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

/** 安装 Runs mock：cursor 响应 + `/api/runs` 空列表 + legacy view-stat 空。 */
async function attachRunsMock(page, items, opts = {}) {
  const state = { calls: [], firstServed: false, items }
  const pageSize = opts.pageSize ?? 100
  await page.route(/\/api\/runs\/all(\?|$)/, async (route) => {
    const req = route.request()
    if (req.method() !== 'GET') return route.continue()
    let u
    try { u = new URL(req.url()) } catch { return route.continue() }
    const kind = u.searchParams.get('kind') || 'all'
    if (u.searchParams.get('pagination') !== 'cursor') {
      // legacy 调用（view stat）直接空，避免真实后端噪声
      return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind, items: [] } })
    }
    const status = u.searchParams.get('status') || 'all'
    const keyword = (u.searchParams.get('keyword') || '').trim()
    const cursor = u.searchParams.get('cursor') || ''
    const limitReq = Number(u.searchParams.get('limit') || pageSize)
    const offset = decodeRunsAllCursor(cursor)
    const matched = items.filter((it) => matches(it, kind, status, keyword))
    const firstNoCursor = !cursor && !state.firstServed
    let take
    let hasMore
    let next
    if (firstNoCursor && opts.singlePageFirst) {
      take = matched
      hasMore = false
      next = null
    } else if (opts.statusSinglePage && status !== 'all' && !cursor) {
      take = matched
      hasMore = false
      next = null
    } else {
      const cap = Math.min(Math.max(1, limitReq || pageSize), pageSize)
      take = matched.slice(offset, offset + cap)
      hasMore = offset + cap < matched.length
      next = hasMore
        ? makeRunsAllCursor(offset + cap, {
            from: u.searchParams.get('from') || '',
            to: u.searchParams.get('to') || '',
            kind,
            status,
            keyword,
          })
        : null
    }
    if (!cursor) state.firstServed = true
    const call = { at: now(), kind, status, keyword, cursor, offset, returned: take.length, matched: matched.length, hasMore, delay_ms: DELAY }
    state.calls.push(call)
    if (DELAY > 0) await sleep(DELAY)
    return route.fulfill({
      json: {
        from: u.searchParams.get('from'),
        to: u.searchParams.get('to'),
        kind,
        items: take,
        next_cursor: next,
        has_more: hasMore,
        total: opts.total === false ? null : matched.length,
      },
    })
  })
  await page.route(/\/api\/runs(\?|$)/, (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    return route.fulfill({ json: [] })
  })
  return state
}

// ---------------------------------------------------------------------------
// 页面辅助
// ---------------------------------------------------------------------------
async function gotoWithRetry(page, path, tries = 8) {
  let lastErr = null
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 45000 })
      return
    } catch (e) {
      lastErr = e
      await sleep(1000)
    }
  }
  throw lastErr
}
const raf2 = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))).catch(() => {})
async function mark(page, name) {
  try { await page.evaluate((n) => performance.mark(n), name) } catch {}
}
async function makePhases(page) {
  const phases = {}
  const ps = async (name) => {
    phases[name] = { start: now(), perfStart: await page.evaluate(() => performance.now()).catch(() => 0) }
    await mark(page, `r4:${name}:start`)
  }
  const pe = async (name) => {
    phases[name].end = now()
    phases[name].perfEnd = await page.evaluate(() => performance.now()).catch(() => 0)
    await mark(page, `r4:${name}:end`)
  }
  return { phases, ps, pe }
}
async function waitLoaded(page, timeout = 30000) {
  await page.waitForFunction(() => {
    const sc = document.querySelector('.hmeta .hscope')
    return (sc && /已加载/.test(sc.textContent || '')) || !!document.querySelector('[data-hist-error]')
  }, null, { timeout })
  await raf2(page)
}
async function readScope(page) {
  return page.evaluate(() => document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || '')
}
async function waitSearchApplied(page, timeout = 15000) {
  await page.waitForFunction(() => {
    const sc = document.querySelector('.hmeta .hscope')
    const text = sc?.textContent || ''
    const wait = !!document.querySelector('.hwait')
    return !wait && /筛选后\s*\d+\s*条/.test(text)
  }, null, { timeout })
  await raf2(page)
}
async function waitScopeChanged(page, before, timeout = 15000) {
  await page.waitForFunction((prev) => {
    const sc = document.querySelector('.hmeta .hscope')
    const text = sc?.textContent?.replace(/\s+/g, ' ').trim() || ''
    return !document.querySelector('.hwait') && text && text !== prev && /已加载/.test(text)
  }, before, { timeout })
  await raf2(page)
}

// 快速滚动采样：逐帧看可视行/空白/重复/重叠/frame gap（只读 DOM 与 rAF，不改变业务数据）
async function scrollProbe(page) {
  return await page.evaluate(async () => {
    const sc = document.querySelector('.scroll')
    if (!sc) return { error: 'no .scroll' }
    const beforeMem = performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null
    const rect = sc.getBoundingClientRect()
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight)
    const positions = [
      0,
      Math.round(maxScroll * 0.2),
      Math.round(maxScroll * 0.55),
      maxScroll,
      Math.round(maxScroll * 0.35),
      Math.round(maxScroll * 0.8),
      maxScroll,
      0,
      Math.round(maxScroll * 0.65),
      maxScroll,
    ]
    let frames = 0
    let blankFrames = 0
    let duplicateFrames = 0
    let overlapFrames = 0
    let maxFrameGapMs = 0
    let minVisibleRows = Infinity
    let maxVisibleRows = 0
    let maxDomNodes = 0
    let last = performance.now()
    const samples = []
    for (const pos of positions) {
      sc.scrollTop = pos
      for (let k = 0; k < 2; k++) {
        await new Promise((r) => requestAnimationFrame(r))
        const t = performance.now()
        const gap = t - last
        last = t
        if (gap > maxFrameGapMs) maxFrameGapMs = gap
        const rows = [...sc.querySelectorAll('.hrow')]
        const seen = new Set()
        let visible = 0
        let dup = false
        let prevBottom = null
        let overlap = false
        for (const el of rows) {
          const r = el.getBoundingClientRect()
          if (r.height <= 0) continue
          if (r.bottom > rect.top + 0.5 && r.top < rect.bottom - 0.5) visible += 1
          const key = el.getAttribute('data-history-key') || ''
          if (key) {
            if (seen.has(key)) dup = true
            else seen.add(key)
          }
          if (r.bottom > rect.top - 200 && r.top < rect.bottom + 200) {
            if (prevBottom !== null && r.top < prevBottom - 1.5) overlap = true
            prevBottom = r.bottom
          }
        }
        frames += 1
        if (visible === 0) blankFrames += 1
        if (dup) duplicateFrames += 1
        if (overlap) overlapFrames += 1
        if (visible < minVisibleRows) minVisibleRows = visible
        if (visible > maxVisibleRows) maxVisibleRows = visible
        maxDomNodes = Math.max(maxDomNodes, document.getElementsByTagName('*').length)
        if (samples.length < 6) samples.push({ pos, visible, domNodes: document.getElementsByTagName('*').length })
      }
    }
    sc.scrollTop = 0
    await new Promise((r) => requestAnimationFrame(r))
    await new Promise((r) => requestAnimationFrame(r))
    const afterMem = performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null
    return {
      frames,
      blankFrames,
      duplicateFrames,
      overlapFrames,
      maxFrameGapMs: Math.round(maxFrameGapMs * 10) / 10,
      minVisibleRows: minVisibleRows === Infinity ? 0 : minVisibleRows,
      maxVisibleRows,
      maxDomNodes,
      totalHeight: sc.scrollHeight,
      clientHeight: sc.clientHeight,
      scrollWidth: sc.scrollWidth,
      clientWidth: sc.clientWidth,
      heapBeforeMB: beforeMem,
      heapAfterMB: afterMem,
      samples,
    }
  })
}

// 展开行：动态高度、下一行无重叠、滚动离开再回来保持展开、折叠恢复
async function expandProbe(page, ps, pe) {
  const toggles = page.locator('.h-expand')
  if ((await toggles.count()) === 0) return { supported: false }
  await ps('expand')
  const first = toggles.first()
  await first.click({ timeout: 5000 })
  await page.waitForSelector('.hexpand', { timeout: 5000 })
  await raf2(page)
  await page.waitForTimeout(120)
  await pe('expand')
  const info = await page.evaluate(() => {
    const panel = document.querySelector('.hexpand')
    const item = panel?.closest('.v-item')
    const next = item?.nextElementSibling
    if (!panel || !item) return { supported: true, virtual: false }
    const ir = item.getBoundingClientRect()
    const pr = panel.getBoundingClientRect()
    const nr = next ? next.getBoundingClientRect() : null
    return {
      supported: true,
      virtual: true,
      itemKey: item.getAttribute('data-vkey'),
      panelHeight: Math.round(pr.height * 10) / 10,
      itemHeight: Math.round(ir.height * 10) / 10,
      nextTop: nr ? Math.round(nr.top * 10) / 10 : null,
      panelBottom: Math.round(pr.bottom * 10) / 10,
      nextGap: nr ? Math.round((nr.top - pr.bottom) * 10) / 10 : null,
      diag: window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null,
    }
  })
  // 滚动离开再回来，展开状态应保留（key 仍在 DOM / 面板仍展开）
  const scrollRes = await page.evaluate(async () => {
    const sc = document.querySelector('.scroll')
    if (!sc) return { scrolled: false }
    sc.scrollTop = Math.min(1400, Math.max(0, sc.scrollHeight - sc.clientHeight))
    await new Promise((r) => requestAnimationFrame(r)); await new Promise((r) => requestAnimationFrame(r))
    await new Promise((r) => setTimeout(r, 120))
    const away = document.querySelector('.hexpand') === null
    sc.scrollTop = 0
    await new Promise((r) => requestAnimationFrame(r)); await new Promise((r) => requestAnimationFrame(r))
    await new Promise((r) => setTimeout(r, 150))
    return { scrolled: true, away, backVisible: document.querySelector('.hexpand') !== null }
  })
  await raf2(page)
  await page.waitForTimeout(100)
  // 折叠
  let collapsed = false
  try {
    await page.locator('.h-expand').first().click({ timeout: 5000 })
    await page.waitForFunction(() => !document.querySelector('.hexpand'), null, { timeout: 5000 })
    collapsed = true
  } catch {}
  await raf2(page)
  return { ...info, ...scrollRes, collapsed }
}

// ---------------------------------------------------------------------------
// 场景定义
// ---------------------------------------------------------------------------
function desktop() { return { name: 'desktop', width: 1440, height: 900 } }
function mobile() { return { name: 'mobile', width: 390, height: 844 } }
const withPerf = (p) => p + (p.includes('?') ? '&' : '?') + 'perf=0'
const RUNS_URL = withPerf('/runs?kind=all&from=2026-11-01&to=2026-12-16')

async function searchPhase(page, ps, pe, keyword = 'ACDOCA') {
  await ps('search')
  const input = page.locator('.hsearch-in').first()
  await input.click({ timeout: 5000 })
  await input.pressSequentially(keyword, { delay: 35 })
  await waitSearchApplied(page, 15000).catch(() => {})
  await pe('search')
}

async function searchClearPhase(page, ps, pe) {
  // 清空搜索：ctrl+a + Backspace（真实键盘），等列表恢复（无「筛选后」）
  await ps('search-clear')
  const input = page.locator('.hsearch-in').first()
  await input.click({ timeout: 5000 })
  await input.press('Control+A')
  await input.press('Backspace')
  await page.waitForFunction(() => {
    const sc = document.querySelector('.hmeta .hscope')
    return !document.querySelector('.hwait') && !!sc && /已加载/.test(sc.textContent || '') && !/筛选后/.test(sc.textContent || '')
  }, null, { timeout: 15000 }).catch(() => {})
  await raf2(page)
  await pe('search-clear')
}

async function statusFilterPhase(page, ps, pe, label = '失败') {
  await ps('status-filter')
  const before = await readScope(page)
  const chip = page.locator('.hstatus-chip', { hasText: label }).first()
  await chip.click({ timeout: 5000 })
  await waitScopeChanged(page, before, 15000).catch(() => {})
  await pe('status-filter')
}

async function kindFilterPhase(page, ps, pe, label = '表同步') {
  await ps('kind-filter')
  const btn = page.locator('.hseg .seg', { hasText: label }).first()
  await btn.click({ timeout: 5000 })
  await page.waitForFunction((lab) => {
    const sc = document.querySelector('.hmeta .hscope')
    const seg = [...document.querySelectorAll('.hseg .seg')].find((b) => b.classList.contains('on'))
    return !document.querySelector('.hwait') && !!sc && /已加载/.test(sc.textContent || '') && !!seg && (seg.textContent || '').includes(lab)
  }, label, { timeout: 15000 }).catch(() => {})
  await raf2(page)
  await pe('kind-filter')
}

/**
 * 真实契约：cursor limit≤200、前端 HIST_PAGE=100；通过真实点击「加载更早记录」按钮（DOM .click() 触发同款 Vue handler）
 * 逐批加载到 target 条。返回每批耗时与是否达成。用于 5000 条多批加载（而非单页超限 mock）。
 */
async function loadMoreUntil(page, target, { maxBatches = 80, timeoutMs = 15000 } = {}) {
  const batches = []
  let reached = false
  for (let i = 0; i < maxBatches; i++) {
    const cur = await page.evaluate(() => {
      const m = (document.querySelector('.hmeta .hscope')?.textContent || '').match(/已加载\s*(\d+)\s*条/)
      return m ? Number(m[1]) : 0
    })
    if (cur >= target) { reached = true; break }
    const t0 = now()
    const clicked = await page.evaluate(() => {
      const btn = document.querySelector('.hmore button.btn-more')
      if (!btn || btn.disabled) return false
      btn.click()
      return true
    })
    if (!clicked) { await sleep(40); continue }
    await page.waitForFunction((w) => {
      const m = (document.querySelector('.hmeta .hscope')?.textContent || '').match(/已加载\s*(\d+)\s*条/)
      const btn = document.querySelector('.hmore button.btn-more')
      const busy = btn?.getAttribute('aria-busy') === 'true' || !!btn?.disabled
      return (!!m && Number(m[1]) >= w) || !document.querySelector('.hmore button.btn-more')
    }, Math.min(target, cur + 100), { timeout: timeoutMs }).catch(() => {})
    const after = await page.evaluate(() => {
      const m = (document.querySelector('.hmeta .hscope')?.textContent || '').match(/已加载\s*(\d+)\s*条/)
      return m ? Number(m[1]) : 0
    })
    batches.push({ from: cur, to: after, ms: round(now() - t0) })
    if (after <= cur) break
    if (after >= target) { reached = true; break }
  }
  await raf2(page)
  const final = await page.evaluate(() => {
    const m = (document.querySelector('.hmeta .hscope')?.textContent || '').match(/已加载\s*(\d+)\s*条/)
    return { loaded: m ? Number(m[1]) : 0, scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '' }
  })
  return { target, loaded: final.loaded, reached, batches: batches.length, total_ms: round(batches.reduce((a, b) => a + b.ms, 0)), batch_ms_median: batches.length ? round([...batches.map((b) => b.ms)].sort((a, b) => a - b)[Math.floor(batches.length / 2)]) : null, first_ms: batches[0]?.ms ?? null, last_ms: batches[batches.length - 1]?.ms ?? null, scope: final.scope }
}

function makeScenarios() {
  const sc = {}

  sc['runs-100'] = {
    viewport: desktop(),
    dataset: 100,
    mockOpts: { singlePageFirst: true, pageSize: 100 },
    title: 'Runs 历史 100 条（mock，单页）→ load + 搜索 ACDOCA',
    data_source: { kind: 'mock', mocked: ['/api/runs/all?pagination=cursor → 100 条确定性 mock（混合 table/view/chain）', '/api/runs?limit=100 → []'], real: ['页面/构建、/api/overview 等其余接口'], note: '服务端固定 25ms 延迟；mock 数据不代表真实 Doris/历史记录分布' },
    run: async (page, ctx) => {
      const { phases, ps, pe } = await makePhases(page)
      await ps('load')
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page)
      await pe('load')
      const dom0 = await page.evaluate(() => ({ rows: document.querySelectorAll('.hrow').length, nodes: document.getElementsByTagName('*').length, scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '' }))
      await searchPhase(page, ps, pe)
      return { phases, evidence: { dom0, domLoad: dom0 } }
    },
  }

  sc['runs-1000-loadmore'] = {
    viewport: desktop(),
    dataset: 1000,
    mockOpts: { singlePageFirst: false, pageSize: 100 },
    title: 'Runs 历史 1,000 条（mock，真实契约 cursor 100/批）→ load 100 + 加载更多到 1,000 + 搜索 ACDOCA',
    data_source: { kind: 'mock', mocked: ['/api/runs/all?pagination=cursor → 1000 条 mock，100/批，next_cursor/has_more', '/api/runs?limit=100 → []'], real: ['页面/构建、其余接口'], note: 'mock；固定 25ms/请求；真实契约（limit=100≤200）；验证加载更多与虚拟列表联动、DOM 不随已加载数线性增长' },
    run: async (page, ctx) => {
      const { phases, ps, pe } = await makePhases(page)
      await ps('load')
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page)
      await pe('load')
      await ps('load-more')
      const loadMore = await loadMoreUntil(page, 1000)
      await pe('load-more')
      const domAfter = await page.evaluate(() => ({ rows: document.querySelectorAll('.hrow').length, nodes: document.getElementsByTagName('*').length, scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '', virtual: window.__D2X_RUNS_VIRTUAL__?.snapshot?.().renderedRows ?? null }))
      await searchPhase(page, ps, pe)
      return { phases, evidence: { domAfter, domLoad: domAfter, loadMore } }
    },
  }

  sc['runs-5000'] = {
    viewport: desktop(),
    dataset: 5000,
    mockOpts: { singlePageFirst: true, statusSinglePage: true, pageSize: 100 },
    warmup: 0,
    load_fixture: 'non-contract single-page mock (初次 cursor 响应一次返回 5000 条) — 仅用于快速置入“已加载 5000 条”状态以测 DOM/滚动/搜索/筛选；不代表真实 cursor 分页或加载性能。真实多批加载对比见 runs-1000-loadmore（100/批×10，limit=100≤200）。',
    title: 'Runs 历史 5,000 条（已加载状态 mock 夹具：单页 5000，非契约）→ 快速滚动 + 展开 + 状态筛选/搜索/类型筛选',
    data_source: { kind: 'mock', mocked: ['/api/runs/all?pagination=cursor 首次 → 5000 条单页（mock 夹具；不符合 limit≤200 契约，只用于已加载 5000 状态压力，不作加载/契约性能结论）', 'status=fail → 全部匹配（mock 加速筛选压力，约 1/7 数据 ≈714 条）；keyword/kind → 100/页', '/api/runs?limit=100 → []'], real: ['页面/构建、其余接口'], note: 'mock；5000 已加载状态用于 DOM/滚动/搜索/筛选前后对比；真实加载更多/分页对比用 runs-1000-loadmore；不代表真实 Doris 延迟' },
    run: async (page, ctx) => {
      const { phases, ps, pe } = await makePhases(page)
      await ps('load')
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 45000)
      await pe('load')
      const domLoad = await page.evaluate(() => ({ rows: document.querySelectorAll('.hrow').length, nodes: document.getElementsByTagName('*').length, scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '', scrollHeight: document.querySelector('.scroll')?.scrollHeight || 0, virtual: window.__D2X_RUNS_VIRTUAL__?.snapshot?.().renderedRows ?? null, diagLoaded: window.__D2X_RUNS_VIRTUAL__?.snapshot?.().loadedCount ?? null }))
      await ps('scroll')
      const scroll = await scrollProbe(page)
      await pe('scroll')
      const expand = await expandProbe(page, ps, pe)
      // 状态筛选：失败 → mock 返回全部匹配（约 1/7 数据）；旧 UI 会重建大量 DOM
      await statusFilterPhase(page, ps, pe, '失败')
      // 恢复全部状态
      const beforeReset = await readScope(page)
      await ps('status-reset')
      await page.locator('.hstatus-chip', { hasText: '全部状态' }).first().click({ timeout: 5000 }).catch(() => {})
      await waitScopeChanged(page, beforeReset, 15000).catch(() => {})
      await pe('status-reset')
      // 搜索
      await searchPhase(page, ps, pe, 'ACDOCA')
      // 类型筛选（搜索仍生效：服务端组合筛选）
      await kindFilterPhase(page, ps, pe, '表同步')
      return { phases, evidence: { domLoad, scroll, expand } }
    },
  }

  sc['runs-mobile-500'] = {
    viewport: mobile(),
    dataset: 500,
    mockOpts: { singlePageFirst: false, pageSize: 100 },
    warmup: 0,
    title: 'Runs 历史 500 条 @390×844（mock，真实契约 100/批 × 5 批）→ load + 加载更多 + 快速滚动 + 搜索；无横向溢出',
    data_source: { kind: 'mock', mocked: ['/api/runs/all?pagination=cursor → 500 条 mock，limit=100/批', '/api/runs?limit=100 → []'], real: ['页面/构建、其余接口'], note: '390×844 仅视口模拟，非真实移动设备；mock；移动端验证已加载 500 条时虚拟 DOM/滚动/搜索/无横向溢出（5000 条桌面已加载状态另测）' },
    run: async (page, ctx) => {
      const { phases, ps, pe } = await makePhases(page)
      await ps('load')
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      await pe('load')
      await ps('load-more')
      const loadMore = await loadMoreUntil(page, 500)
      await pe('load-more')
      const domLoad = await page.evaluate(() => ({ rows: document.querySelectorAll('.hrow').length, nodes: document.getElementsByTagName('*').length, docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth, scrollSW: document.querySelector('.scroll')?.scrollWidth || 0, scrollCW: document.querySelector('.scroll')?.clientWidth || 0 }))
      await ps('scroll')
      const scroll = await scrollProbe(page)
      await pe('scroll')
      await searchPhase(page, ps, pe, 'ACDOCA')
      const after = await page.evaluate(() => ({ rows: document.querySelectorAll('.hrow').length, nodes: document.getElementsByTagName('*').length, docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth, scrollSW: document.querySelector('.scroll')?.scrollWidth || 0, scrollCW: document.querySelector('.scroll')?.clientWidth || 0 }))
      return { phases, evidence: { domLoad, scroll, after, loadMore } }
    },
  }

  sc['runs-real-desktop'] = {
    viewport: desktop(),
    dataset: 0,
    real: true,
    title: 'Runs 历史真实 QA（/api/runs/all cursor，kind=all）→ load + 搜索 ACDOCA',
    data_source: { kind: 'real', mocked: [], real: ['真实 QA /api/runs/all?pagination=cursor&kind=all', '/api/runs?limit=100', '/api/runs/stats 等真实接口'], note: '真实 QA 数据（只读）；kind=all 在 Doris 不可用时按契约 503 fail-closed，若如此记录 error_state 不视为性能回归' },
    run: async (page, ctx) => {
      const { phases, ps, pe } = await makePhases(page)
      await ps('load')
      await gotoWithRetry(page, RUNS_URL)
      await page.waitForFunction(() => {
        const sc = document.querySelector('.hmeta .hscope')
        return (sc && /已加载/.test(sc.textContent || '')) || !!document.querySelector('[data-hist-error]')
      }, null, { timeout: 30000 })
      await raf2(page)
      await pe('load')
      const errState = await page.evaluate(() => document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null)
      if (errState) return { phases, evidence: { error_state: errState, note: '真实 QA kind=all 503 source_unavailable（Doris 不可用）；本场景不作搜索/性能前后对比' } }
      await searchPhase(page, ps, pe, 'ACDOCA')
      return { phases, evidence: {} }
    },
  }

  return sc
}

// ---------------------------------------------------------------------------
// 单个样本
// ---------------------------------------------------------------------------
async function runSample(browser, id, def, rep, measured, wantTrace, phase) {
  const sampleT0 = now()
  const context = await browser.newContext({
    viewport: { width: def.viewport.width, height: def.viewport.height },
    locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1,
  })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text().slice(0, 200)) })
  let mock = null
  if (!def.real) mock = await attachRunsMock(page, makeItems(def.dataset), def.mockOpts || {})
  let trace = null
  if (wantTrace && !NO_TRACE) { try { trace = await startTrace(page) } catch (e) { errors.push('trace-start: ' + String(e && e.message || e)) } }
  let prof = null
  if (wantTrace && !NO_TRACE) prof = await startProfiler(page)
  let out = null
  let err = null
  try {
    out = await def.run(page, { mock })
    await page.waitForTimeout(350)
  } catch (e) {
    err = String(e && e.stack ? e.stack : e).slice(0, 1600)
  }
  let rawTrace = []
  if (trace) { try { rawTrace = await stopTrace(trace) } catch (e) { errors.push('trace-stop: ' + String(e && e.message || e)) } }
  let rawProfile = null
  if (prof) { try { rawProfile = await stopProfiler(prof) } catch (e) { errors.push('profile-stop: ' + String(e && e.message || e)) } }
  let raw = null
  try {
    raw = await page.evaluate(() => {
      const sc = document.querySelector('.scroll')
      const rows = [...document.querySelectorAll('.hrow')]
      const r4 = window.__r4 || { events: [], longTasks: [], loaf: [], errors: [] }
      let resources = []
      try { resources = performance.getEntriesByType('resource').filter((r) => r.name.includes('/api/runs')).map((r) => ({ path: r.name.replace(location.origin, '').split('?')[0], startTime: r.startTime, duration: r.duration, transferSize: r.transferSize, decodedBodySize: r.decodedBodySize })) } catch {}
      let mem = null
      try { mem = performance.memory ? { usedMB: Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100, totalMB: Math.round((performance.memory.totalJSHeapSize / 1048576) * 100) / 100 } : null } catch {}
      return {
        r4, resources, mem,
        dom: {
          rows: rows.length,
          groups: document.querySelectorAll('.hgroup-h').length,
          nodes: document.getElementsByTagName('*').length,
          scrollEls: document.querySelectorAll('.scroll').length,
          virtualItems: document.querySelectorAll('.v-item').length,
          expandPanels: document.querySelectorAll('.hexpand').length,
          docSW: document.documentElement.scrollWidth,
          docCW: document.documentElement.clientWidth,
          scroller: sc ? { scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight, scrollWidth: sc.scrollWidth, clientWidth: sc.clientWidth, scrollTop: sc.scrollTop } : null,
        },
        scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '',
        histError: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null,
        dpr: devicePixelRatio, viewport: { w: innerWidth, h: innerHeight },
        focused: document.activeElement ? { tag: document.activeElement.tagName, cls: document.activeElement.className, key: document.activeElement.getAttribute('data-history-key') || null } : null,
      }
    })
  } catch (e) { errors.push('evaluate: ' + String(e && e.message || e)) }

  await context.close().catch(() => {})
  const phases = out && out.phases ? out.phases : {}
  // per-phase perf windows + wall
  let phaseDetail = {}
  const events = ((raw && raw.r4 && raw.r4.events) || []).map((e) => ({ name: e.name, start_ms: round(e.startTime), duration_ms: round(e.duration), input_delay_ms: round(e.processingStart - e.startTime), processing_ms: round(e.processingEnd - e.processingStart), presentation_ms: round(e.startTime + e.duration - e.processingEnd), interactionId: e.interactionId || 0, target: e.target || null }))
  const longTasks = ((raw && raw.r4 && raw.r4.longTasks) || []).map((l) => ({ start_ms: round(l.startTime), duration_ms: round(l.duration) }))
  const loaf = ((raw && raw.r4 && raw.r4.loaf) || []).map((l) => ({ start_ms: round(l.startTime), duration_ms: round(l.duration), blocking_ms: round(l.blockingDuration), scripts: (l.scripts || []).map((s) => ({ duration_ms: round(s.duration), source_url: String(s.sourceURL || '').split('/').pop(), function_name: s.sourceFunctionName || null, invoker_type: s.invokerType || null })) }))
  for (const [name, w] of Object.entries(phases)) {
    const ps = w.perfStart || 0, pe = w.perfEnd || 0
    const inWindow = (s) => s >= ps - 2 && s <= pe + 2
    const evs = events.filter((e) => inWindow(e.start_ms) && e.interactionId)
    const lts = longTasks.filter((l) => inWindow(l.start_ms))
    const api = ((raw && raw.resources) || []).filter((r) => r.startTime >= ps - 5 && r.startTime <= pe + 5)
    phaseDetail[name] = {
      wall_ms: round(w.end - w.start),
      perf_start: round(ps), perf_end: round(pe),
      long_task_count: lts.length,
      long_task_max_ms: lts.length ? round(Math.max(...lts.map((l) => l.duration_ms))) : 0,
      long_task_total_ms: round(lts.reduce((a, l) => a + l.duration_ms, 0)),
      events: evs.map((e) => ({ name: e.name, duration_ms: e.duration_ms, input_delay_ms: e.input_delay_ms, processing_ms: e.processing_ms, presentation_ms: e.presentation_ms, target: e.target })),
      max_interaction_ms: evs.length ? round(Math.max(...evs.map((e) => e.duration_ms))) : 0,
      api: api.map((r) => ({ path: r.path, start_ms: round(r.startTime), duration_ms: round(r.duration), transfer_bytes: r.transferSize || 0 })),
      api_wait_ms_sum: round(api.reduce((a, r) => a + r.duration, 0)),
    }
  }

  let traceFile = null
  let traceSummary = null
  if (trace && rawTrace.length && !NO_TRACE) {
    mkdirSync(TRACE_DIR, { recursive: true })
    const name = `${phase}-${id}.trace.json.gz`
    const file = path.join(TRACE_DIR, name)
    const payload = Buffer.from(JSON.stringify({ traceEvents: rawTrace }))
    const gz = gzipSync(payload, { level: 6 })
    writeFileSync(file, gz)
    traceFile = { name, rel: path.relative(REPO, file).replace(/\\/g, '/'), raw_bytes: payload.length, gz_bytes: gz.length, events: rawTrace.length }
    try { traceSummary = analyzeTrace(rawTrace) } catch (e) { traceSummary = { error: String(e) } }
  }
  let profileSummary = null
  if (rawProfile) {
    try {
      const rawMarks = rawTrace.filter((e) => String(e.name || '').startsWith('r4:')).map((e) => ({ name: e.name, ts: e.ts }))
      profileSummary = analyzeProfile(rawProfile, rawMarks)
    } catch (e) { profileSummary = { error: String(e) } }
  }
  return {
    scenario: id, rep, measured, warmup: !measured,
    started_at: new Date(sampleT0).toISOString(), duration_ms: now() - sampleT0,
    error: err, errors,
    phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, round(v.end - v.start)])),
    phaseDetail,
    evidence: out ? out.evidence : null,
    dom: raw && raw.dom, scope: raw && raw.scope, histError: raw && raw.histError, focused: raw && raw.focused,
    memory: raw && raw.mem, viewport: raw && raw.viewport, dpr: raw && raw.dpr,
    events, longTasks: { count: longTasks.length, max_ms: longTasks.length ? round(Math.max(...longTasks.map((l) => l.duration_ms))) : 0, total_ms: round(longTasks.reduce((a, l) => a + l.duration_ms, 0)) },
    loaf: { count: loaf.length, max_ms: loaf.length ? round(Math.max(...loaf.map((l) => l.duration_ms))) : 0, blocking_max_ms: loaf.length ? round(Math.max(...loaf.map((l) => l.blocking_ms))) : 0 },
    resources: raw && raw.resources,
    mockCalls: mock ? mock.calls.map((c) => ({ kind: c.kind, status: c.status, keyword: c.keyword, cursor: c.cursor, returned: c.returned, matched: c.matched, hasMore: c.hasMore })) : null,
    trace: traceFile ? { file: traceFile, summary: traceSummary } : null,
    profile: profileSummary,
  }
}

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------
function stats(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return { n: 0, median: null, p75: null, p95: null, max: null, mean: null, min: null }
  const nr = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]
  const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2
  return { n: v.length, min: round(v[0]), median: round(med), p75: round(nr(0.75)), p95: round(nr(0.95)), max: round(v[v.length - 1]), mean: round(v.reduce((a, b) => a + b, 0) / v.length), samples: v.map((x) => round(x)) }
}
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null)

function aggregateScenario(id, def, samples) {
  const measured = samples.filter((s) => s.measured)
  const ok = measured.filter((s) => !s.error)
  const phaseNames = [...new Set(ok.flatMap((s) => Object.keys(s.phases || {})))]
  const phase_stats = {}
  for (const p of phaseNames) phase_stats[p] = stats(ok.map((s) => s.phases[p]))
  const perPhase = {}
  for (const p of phaseNames) {
    const ds = ok.map((s) => s.phaseDetail && s.phaseDetail[p]).filter(Boolean)
    perPhase[p] = {
      wall_ms: stats(ds.map((d) => d.wall_ms)),
      long_task_count: stats(ds.map((d) => d.long_task_count)),
      long_task_max_ms: stats(ds.map((d) => d.long_task_max_ms)),
      long_task_total_ms: stats(ds.map((d) => d.long_task_total_ms)),
      max_interaction_ms: stats(ds.map((d) => d.max_interaction_ms).filter((x) => x > 0)),
      api_wait_ms_sum: stats(ds.map((d) => d.api_wait_ms_sum)),
    }
  }
  // Event Timing for search: all interactions within search phase
  const searchPerSample = ok.map((s) => s.phaseDetail && s.phaseDetail.search ? s.phaseDetail.search.max_interaction_ms : null).filter((x) => typeof x === 'number')
  const searchEvents = ok.flatMap((s) => {
    const d = s.phaseDetail && s.phaseDetail.search
    return d ? d.events.map((e) => e.duration_ms) : []
  }).filter((x) => x > 0)
  const scrolls = ok.map((s) => s.evidence && s.evidence.scroll).filter((x) => x && !x.error)
  const scrollStats = {
    blankFrames: stats(scrolls.map((x) => x.blankFrames)),
    duplicateFrames: stats(scrolls.map((x) => x.duplicateFrames)),
    overlapFrames: stats(scrolls.map((x) => x.overlapFrames)),
    maxFrameGapMs: stats(scrolls.map((x) => x.maxFrameGapMs)),
    minVisibleRows: stats(scrolls.map((x) => x.minVisibleRows)),
    maxVisibleRows: stats(scrolls.map((x) => x.maxVisibleRows)),
    maxDomNodes: stats(scrolls.map((x) => x.maxDomNodes)),
    heapBeforeMB: stats(scrolls.map((x) => x.heapBeforeMB).filter((x) => x != null)),
    heapAfterMB: stats(scrolls.map((x) => x.heapAfterMB).filter((x) => x != null)),
  }
  const domRows = ok.map((s) => s.dom && s.dom.rows).filter((x) => typeof x === 'number')
  const domNodes = ok.map((s) => s.dom && s.dom.nodes).filter((x) => typeof x === 'number')
  const heap = ok.map((s) => s.memory && s.memory.usedMB).filter((x) => typeof x === 'number')
  const loadRows = ok.map((s) => s.evidence && (s.evidence.domLoad?.rows ?? s.evidence.dom0?.rows ?? s.evidence.domAfter?.rows)).filter((x) => typeof x === 'number')
  const lm = ok.map((s) => s.evidence && s.evidence.loadMore).filter((x) => x && typeof x.batches === 'number')
  const expandMs = ok.map((s) => s.phases && s.phases.expand).filter((x) => typeof x === 'number')
  const expandInfo = ok.map((s) => s.evidence && s.evidence.expand).filter((x) => x && x.supported)
  const traced = samples.filter((s) => s.trace && s.trace.summary && !s.trace.summary.error)
  const fns = new Map()
  for (const s of traced) for (const f of s.trace.summary.top_functions || []) {
    const cur = fns.get(f.key) || { key: f.key, name: f.name, url: f.url, line: f.line, kind: f.kind, self_ms: 0, count: 0 }
    cur.self_ms += f.self_ms; cur.count += f.count; fns.set(f.key, cur)
  }
  return {
    id, title: def.title, viewport: def.viewport, data_source: def.data_source,
    measured_runs_requested: MEASURED, measured_runs_completed: measured.length, measured_runs_ok: ok.length,
    phase_stats, per_phase: perPhase,
    search: {
      interaction_inp_ms: stats(searchPerSample),
      interaction_events_ms: stats(searchEvents),
      e2e_wall_ms: phase_stats.search || null,
      note: 'interaction_inp_ms = search 阶段内 Event Timing 真实交互（click/keydown/keypress/keyup...）每样本最大 duration（INP 代理，inputDelay+processing+presentation）；e2e_wall_ms 含 Playwright 键入、240ms 防抖、mock API 25ms 与渲染，不等于交互 INP。',
    },
    scroll: scrollStats,
    load_more: {
      samples: lm.map((x) => ({ batches: x.batches, total_ms: x.total_ms, batch_ms_median: x.batch_ms_median, first_ms: x.first_ms, last_ms: x.last_ms, reached: x.reached, loaded: x.loaded })),
      total_ms: stats(lm.map((x) => x.total_ms)),
      batch_ms_median: stats(lm.map((x) => x.batch_ms_median).filter((x) => x != null)),
      first_ms: stats(lm.map((x) => x.first_ms).filter((x) => x != null)),
      last_ms: stats(lm.map((x) => x.last_ms).filter((x) => x != null)),
      all_reached: lm.length ? lm.every((x) => x.reached) : null,
    },
    dom: { rows_after: stats(domRows), nodes_after: stats(domNodes), rows_after_load: stats(loadRows), heap_used_mb: stats(heap) },
    expand: { ms: stats(expandMs), panel_height: stats(expandInfo.map((x) => x.panelHeight)), next_gap: stats(expandInfo.map((x) => x.nextGap)), persisted: expandInfo.map((x) => x.backVisible), collapsed: expandInfo.map((x) => x.collapsed) },
    long_tasks: { count: stats(ok.map((s) => s.longTasks.count)), max_ms: stats(ok.map((s) => s.longTasks.max_ms)), total_ms: stats(ok.map((s) => s.longTasks.total_ms)) },
    loaf: { count: stats(ok.map((s) => s.loaf.count)), max_ms: stats(ok.map((s) => s.loaf.max_ms)), blocking_max_ms: stats(ok.map((s) => s.loaf.blocking_max_ms)) },
    trace: {
      files: samples.filter((s) => s.trace && s.trace.file).map((s) => ({ rep: s.rep, file: s.trace.file })),
      top_functions: [...fns.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 12).map((x) => ({ ...x, self_ms: round(x.self_ms) })),
      per_sample: traced.map((s) => ({ rep: s.rep, file: s.trace.file, summary: { long_task_max_ms: s.trace.summary.long_task_max_ms, long_task_total_ms: s.trace.summary.long_task_total_ms, long_task_count_ge50: s.trace.summary.long_task_count_ge50, phases: s.trace.summary.phases, top_functions: (s.trace.summary.top_functions || []).slice(0, 6), long_tasks: (s.trace.summary.long_tasks || []).slice(0, 8) } })),
    },
    samples,
  }
}

// ---------------------------------------------------------------------------
// E2E 功能检查（--assert）：虚拟化、滚动、展开、搜索竞态、失败重试、键盘/ARIA、移动端
// ---------------------------------------------------------------------------
async function runChecks(browser) {
  const checks = []
  const add = (id, pass, detail) => { checks.push({ id, pass: !!pass, detail: String(detail ?? '').slice(0, 400) }); console.log(`  [check] ${pass ? 'PASS' : 'FAIL'} ${id}: ${String(detail ?? '').slice(0, 220)}`) }
  const newPage = async (vp, items, opts) => {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
    await context.addInitScript(INIT_SCRIPT)
    const page = await context.newPage()
    const state = items ? await attachRunsMock(page, items, opts || {}) : null
    return { context, page, state }
  }

  // 1) 5000 条（真实契约 100/批 × 50 批）虚拟 DOM 上界 / 诊断钩子 / 无全量 DOM / 无横向溢出（桌面）
  {
    const { context, page } = await newPage(desktop(), makeItems(5000), { pageSize: 100 })
    try {
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      const d0 = await page.evaluate(() => window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null)
      add('diag-hook-initial-100', !!d0 && d0.loadedCount === 100 && d0.rowKeys?.length === 100 && d0.renderedRows > 0 && d0.renderedRows <= 80, JSON.stringify({ loaded: d0?.loadedCount, keys: d0?.rowKeys?.length, rendered: d0?.renderedRows }).slice(0, 180))
      const lm = await loadMoreUntil(page, 5000, { maxBatches: 55, timeoutMs: 20000 })
      add('loadmore-to-5000-reached', lm.reached && lm.loaded === 5000, `loaded=${lm.loaded} batches=${lm.batches} total=${lm.total_ms}ms medianBatch=${lm.batch_ms_median}ms`)
      const info = await page.evaluate(() => {
        const d = window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null
        return {
          rows: document.querySelectorAll('.hrow').length,
          nodes: document.getElementsByTagName('*').length,
          scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '',
          docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth,
          virtual: document.querySelectorAll('.v-item').length,
          diag: d,
        }
      })
      const d = info.diag
      add('diag-hook-shape', !!d && typeof d.loadedCount === 'number' && Array.isArray(d.rowKeys) && Array.isArray(d.renderedKeys) && Array.isArray(d.expandedKeys) && typeof d.rowHeights === 'object' && typeof d.scrollTop === 'number' && typeof d.viewportHeight === 'number' && typeof d.hasMore === 'boolean' && typeof d.mode === 'string' && d.virtualized === true, Object.keys(d || {}).join(','))
      add('diag-rowkeys-all-loaded-unique', !!d && d.loadedCount === 5000 && d.rowKeys.length === 5000 && new Set(d.rowKeys).size === 5000, `loaded=${d?.loadedCount} keys=${d?.rowKeys?.length} unique=${d ? new Set(d.rowKeys).size : '-'}`)
      const nonRowRendered = d ? (d.renderedKeys || []).filter((k) => k.startsWith('g:') || k.startsWith('x:')).length : 0
      add('diag-rendered-rows-match-dom-bounded', !!d && d.renderedRows === info.rows && d.renderedRows <= 80 && d.renderedKeys.length - nonRowRendered === d.renderedRows, `domRows=${info.rows} diagRendered=${d?.renderedRows} renderedKeys=${d?.renderedKeys?.length} nonRow=${nonRowRendered}`)
      add('diag-visible-range', !!d && d.visibleStart >= 0 && d.visibleEnd >= d.visibleStart && d.visibleEnd < 5000, `visible=${d?.visibleStart}..${d?.visibleEnd}`)
      add('virtual-5000-row-dom-bounded', info.rows > 0 && info.rows <= 80, `5000 loaded, rendered .hrow=${info.rows}, .v-item=${info.virtual}, nodes=${info.nodes}`)
      add('virtual-5000-no-full-dom', info.nodes < 8000, `DOM nodes=${info.nodes} (baseline all-5000 ≈117k)`)
      add('virtual-5000-loaded-meta', /已加载\s*5000\s*条/.test(info.scope), info.scope.slice(0, 100))
      add('virtual-desktop-no-hscroll', info.docSW <= info.docCW + 1, `docSW=${info.docSW} docCW=${info.docCW}`)
    } catch (e) { add('virtual-5000', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  // 2) 滚动：空白帧/重复/重叠/可视行随滚动变化；长距离跳转后仍有可见行；回到顶部
  {
    const { context, page } = await newPage(desktop(), makeItems(5000), { pageSize: 100 })
    try {
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      const lm = await loadMoreUntil(page, 5000, { maxBatches: 55, timeoutMs: 20000 })
      add('scroll-precondition-5000', lm.reached && lm.loaded === 5000, `loaded=${lm.loaded}`)
      const sp = await scrollProbe(page)
      add('scroll-no-blank-frames', sp.blankFrames === 0, `frames=${sp.frames} blank=${sp.blankFrames} minVisible=${sp.minVisibleRows} maxVisible=${sp.maxVisibleRows}`)
      add('scroll-no-duplicate-rows', sp.duplicateFrames === 0, `duplicateFrames=${sp.duplicateFrames}`)
      add('scroll-no-overlap', sp.overlapFrames === 0, `overlapFrames=${sp.overlapFrames}`)
      add('scroll-dom-bounded', sp.maxDomNodes < 8000, `max DOM nodes=${sp.maxDomNodes}, maxVisibleRows=${sp.maxVisibleRows}`)
      const atBottom = await page.evaluate(async () => {
        const sc = document.querySelector('.scroll'); sc.scrollTop = sc.scrollHeight
        await new Promise((r) => requestAnimationFrame(r)); await new Promise((r) => requestAnimationFrame(r)); await new Promise((r) => setTimeout(r, 120))
        const rows = [...document.querySelectorAll('.hrow')]
        const rect = sc.getBoundingClientRect()
        const last = rows[rows.length - 1]
        const d = window.__D2X_RUNS_VIRTUAL__?.snapshot?.() || null
        return { rows: rows.length, lastBottom: last ? Math.round(last.getBoundingClientRect().bottom) : null, scRectBottom: Math.round(rect.bottom), lastKey: last ? last.getAttribute('data-history-key') : null, diagVisibleEnd: d?.visibleEnd ?? null, diagScrollTop: d?.scrollTop ?? null }
      })
      add('scroll-bottom-has-rows', atBottom.rows > 0 && atBottom.lastBottom !== null, `bottom rendered=${atBottom.rows}, lastBottom=${atBottom.lastBottom}, scrollerBottom=${atBottom.scRectBottom}`)
      add('scroll-bottom-diag-at-end', atBottom.diagVisibleEnd === 4999 && atBottom.diagScrollTop > 0, `visibleEnd=${atBottom.diagVisibleEnd} scrollTop=${atBottom.diagScrollTop}`)
    } catch (e) { add('scroll', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  // 3) 展开行动态高度 / 无重叠 / 滚动离开返回保持 / 折叠 / 诊断高度缓存
  {
    const { context, page } = await newPage(desktop(), makeItems(1000), { pageSize: 100 })
    try {
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      const { ps, pe } = await makePhases(page)
      const ex = await expandProbe(page, ps, pe)
      add('expand-supported', ex.supported === true, JSON.stringify({ supported: ex.supported, virtual: ex.virtual }))
      add('expand-dynamic-height-no-overlap', ex.supported && ex.virtual && ex.panelHeight > 60 && (ex.nextGap === null || ex.nextGap >= -1), `panel=${ex.panelHeight} item=${ex.itemHeight} nextGap=${ex.nextGap}`)
      add('expand-persists-after-scroll', ex.supported && ex.scrolled && ex.backVisible === true, `away=${ex.away} backVisible=${ex.backVisible}`)
      add('expand-collapses', ex.supported && ex.collapsed === true, `collapsed=${ex.collapsed}`)
      const aria = await page.evaluate(() => {
        const t = document.querySelector('.h-expand')
        const row = document.querySelector('.hrow')
        return { label: row?.getAttribute('aria-label') || '', expand: t?.getAttribute('aria-expanded') || null, controls: t?.getAttribute('aria-controls') || null, btn: row?.tagName }
      })
      add('expand-aria', /查看详情/.test(aria.label) && aria.expand !== null && aria.controls !== null, JSON.stringify(aria))
      const exd = ex.diag || null
      const xKey = exd ? Object.keys(exd.rowHeights || {}).find((k) => k.startsWith('x:')) : null
      add('expand-diag-dynamic-height', !!exd && Array.isArray(exd.expandedKeys) && exd.expandedKeys.length === 1 && !!xKey && exd.rowHeights[xKey] > 60 && exd.measuredKeyCount >= 1, `expandedKeys=${JSON.stringify(exd?.expandedKeys || []).slice(0, 80)} xHeight=${xKey ? exd.rowHeights[xKey] : '-'} measured=${exd?.measuredKeyCount}`)
    } catch (e) { add('expand', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  // 4) 搜索竞态：旧请求慢返回不得覆盖新查询；搜索轻量 loading 不闪整页
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' })
    await context.addInitScript(INIT_SCRIPT)
    const page = await context.newPage()
    const items = makeItems(500)
    await page.route(/\/api\/runs\/all(\?|$)/, async (route) => {
      const u = new URL(route.request().url())
      if (u.searchParams.get('pagination') !== 'cursor') return route.fulfill({ json: { from: '', to: '', kind: 'all', items: [] } })
      const keyword = (u.searchParams.get('keyword') || '').trim().toLowerCase()
      const matched = items.filter((it) => matches(it, u.searchParams.get('kind') || 'all', u.searchParams.get('status') || 'all', keyword))
      // ACDOCA 慢（350ms）；VBAK 快（20ms）；无关键词初始 10ms
      const delay = keyword === 'acdoca' ? 350 : keyword === 'vbak' ? 20 : 10
      await sleep(delay)
      return route.fulfill({ json: { from: '', to: '', kind: u.searchParams.get('kind') || 'all', items: matched.slice(0, 100), next_cursor: matched.length > 100 ? 'c:100' : null, has_more: matched.length > 100, total: matched.length } })
    })
    await page.route(/\/api\/runs(\?|$)/, (r) => r.fulfill({ json: [] }))
    try {
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      const input = page.locator('.hsearch-in').first()
      await input.click()
      await input.pressSequentially('ACDOCA', { delay: 10 })
      await sleep(320) // debounce 已过，ACDOCA 请求在途（350ms）
      // 在 ACDOCA 请求回来前改查 VBAK
      await input.press('Control+A')
      await input.pressSequentially('VBAK', { delay: 10 })
      await sleep(900) // VBAK(20ms) 先回，ACDOCA(350ms) 晚回
      const res = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('.hrow')].map((r) => r.querySelector('.hname')?.textContent || ''),
        scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '',
        hwait: !!document.querySelector('.hwait'),
      }))
      add('search-race-latest-wins', res.rows.length > 0 && res.rows.every((n) => n.includes('任务') && !n.includes('ACDOCA')), `rows=${res.rows.length} sample=${res.rows[0] || ''} scope=${res.scope.slice(0, 80)}`)
      add('search-race-no-stale-overwrite', !res.hwait && /筛选后/.test(res.scope), `hwait=${res.hwait} scope=${res.scope.slice(0, 90)}`)
    } catch (e) { add('search-race', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  // 5) 搜索轻量 loading：键入后（防抖前）显示 pending 且列表现有行保留，不出现整页 .hwait；结果替换后消失
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' })
    await context.addInitScript(INIT_SCRIPT)
    const page = await context.newPage()
    await attachRunsMock(page, makeItems(300), { singlePageFirst: false })
    try {
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      const beforeRows = await page.locator('.hrow').count()
      const input = page.locator('.hsearch-in').first()
      await input.click()
      await input.pressSequentially('ACDOCA', { delay: 20 })
      await sleep(60) // 防抖中：已显示轻量 pending，旧列表保留
      const mid = await page.evaluate(() => ({ pending: !!document.querySelector('.hsearch-pending, [data-hist-filtering="1"]'), hwait: !!document.querySelector('.hwait'), rows: document.querySelectorAll('.hrow').length, hmeta: !!document.querySelector('.hmeta') }))
      add('search-light-loading-no-full-flash', mid.pending && !mid.hwait && mid.rows > 0 && mid.hmeta, JSON.stringify(mid))
      await waitSearchApplied(page, 10000).catch(() => {})
      const after = await page.evaluate(() => ({ pending: !!document.querySelector('.hsearch-pending, [data-hist-filtering="1"]'), rows: document.querySelectorAll('.hrow').length, scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '' }))
      add('search-light-loading-clears', after.pending === false && after.rows > 0 && /筛选后/.test(after.scope), JSON.stringify({ rows: after.rows, pending: after.pending }))
      add('search-keeps-old-rows-during-pending', beforeRows > 0 && mid.rows > 0, `before=${beforeRows} mid=${mid.rows}`)
    } catch (e) { add('search-light-loading', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  // 6) 键盘/焦点/ARIA：ArrowDown/End/Home 在虚拟列表中移动焦点并滚动到可视；Enter 打开详情后 Esc 焦点归还
  {
    const { context, page } = await newPage(desktop(), makeItems(500), { pageSize: 100 })
    try {
      // 真实 QA 对不存在的 run id 返回 200 {run:null}（Runs 详情模板假定 run 非空，历史边界；非虚拟列表问题）。
      // 这里为 mock 行 id 提供合法详情响应，验证正常的 Enter→详情→Esc→焦点归还流程。
      await page.route(/\/api\/runs\/\d+$/, (route) => {
        let id = 0
        try { id = Number(new URL(route.request().url()).pathname.split('/').pop()) || 0 } catch {}
        return route.fulfill({
          json: {
            run: {
              id, job_id: 1, job_name: '任务 0 · ACDOCA 同步', trigger: 'cron', status: 'SUCCEEDED',
              total_tables: 0, ok_tables: 0, failed_tables: 0,
              started_at: '2026-12-16T10:00:00+08:00', finished_at: '2026-12-16T10:00:12+08:00', message: null,
            },
            tables: [], events: [],
          },
        })
      })
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      await loadMoreUntil(page, 500)
      const first = page.locator('.hrow').first()
      await first.focus()
      const key0 = await first.getAttribute('data-history-key')
      await page.keyboard.press('ArrowDown')
      await sleep(120)
      const key1 = await page.evaluate(() => document.activeElement?.getAttribute('data-history-key') || null)
      add('keyboard-arrowdown-moves-focus', !!key1 && key1 !== key0, `key0=${String(key0).slice(0, 40)} -> key1=${String(key1).slice(0, 40)}`)
      await page.keyboard.press('End')
      await sleep(250)
      const end = await page.evaluate(() => ({ key: document.activeElement?.getAttribute('data-history-key') || null, label: document.activeElement?.getAttribute('aria-label') || '', inView: (() => { const el = document.activeElement; if (!el) return false; const r = el.getBoundingClientRect(); const sc = document.querySelector('.scroll')?.getBoundingClientRect(); return !!sc && r.bottom > sc.top && r.top < sc.bottom })() }))
      add('keyboard-end-focuses-last-visible', !!end.key && /查看详情/.test(end.label) && end.inView, `key=${String(end.key).slice(0, 45)} inView=${end.inView}`)
      await page.keyboard.press('Home')
      await sleep(200)
      const home = await page.evaluate(() => ({ key: document.activeElement?.getAttribute('data-history-key') || null, scrollTop: Math.round(document.querySelector('.scroll')?.scrollTop || 0), inView: (() => { const el = document.activeElement; if (!el) return false; const r = el.getBoundingClientRect(); const sc = document.querySelector('.scroll')?.getBoundingClientRect(); return !!sc && r.bottom > sc.top && r.top < sc.bottom })() }))
      add('keyboard-home-focuses-first-visible', !!home.key && home.inView, `scrollTop=${home.scrollTop} inView=${home.inView}`)
      // Enter opens details (table row → run sheet or history detail); Escape closes and focus returns to a row
      const target = page.locator('.hrow').first()
      await target.focus()
      await page.keyboard.press('Enter')
      let opened = false
      try { await page.waitForSelector('.run-sheet, .hd-sheet', { timeout: 5000 }); opened = true } catch {}
      add('keyboard-enter-opens-details', opened, opened ? 'detail sheet opened' : 'no sheet after Enter')
      if (opened) {
        // 等 v-sheet 的 rAF 把焦点移入弹层后再按 Esc（否则 Esc 落在触发按钮上，v-sheet 的 overlay keydown 收不到）；
        // 真实用户不可能在弹层出现后的同一帧按 Esc，这一步避免测试竞态。
        await page.waitForFunction(() => !!document.activeElement?.closest?.('.run-sheet, .hd-sheet'), null, { timeout: 3000 }).catch(() => {})
        await sleep(60)
        await page.keyboard.press('Escape')
        await page.waitForFunction(() => !document.querySelector('.run-sheet, .hd-sheet'), null, { timeout: 4000 }).catch(() => {})
        await sleep(450)
        const back = await page.evaluate(() => ({ activeRow: document.activeElement?.classList.contains('hrow') || false, label: document.activeElement?.getAttribute('aria-label') || '', sheetOpen: !!document.querySelector('.run-sheet, .hd-sheet') }))
        add('keyboard-escape-returns-focus-to-row', back.activeRow && /查看详情/.test(back.label) && !back.sheetOpen, JSON.stringify(back).slice(0, 180))
      }
    } catch (e) { add('keyboard', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  // 7) 旧请求失败/重试：首次 500 → 错误态，点击重试 → 正常加载（区分空/错误）
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' })
    await context.addInitScript(INIT_SCRIPT)
    const page = await context.newPage()
    let n = 0
    const items = makeItems(200)
    await page.route(/\/api\/runs\/all(\?|$)/, async (route) => {
      const u = new URL(route.request().url())
      if (u.searchParams.get('pagination') !== 'cursor') return route.fulfill({ json: { from: '', to: '', kind: 'all', items: [] } })
      n += 1
      if (n === 1) return route.fulfill({ status: 500, json: { code: 'internal', error: 'mock 500 首次加载失败' } })
      return route.fulfill({ json: { from: '', to: '', kind: 'all', items: items.slice(0, 100), next_cursor: 'c:100', has_more: true, total: 200 } })
    })
    await page.route(/\/api\/runs(\?|$)/, (r) => r.fulfill({ json: [] }))
    try {
      await gotoWithRetry(page, RUNS_URL)
      await page.waitForSelector('[data-hist-error]', { timeout: 15000 })
      const err = await page.evaluate(() => ({ err: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error'), text: document.querySelector('.hempty-msg')?.textContent || '', rows: document.querySelectorAll('.hrow').length }))
      add('api-error-distinct', err.err === 'general' && err.rows === 0, JSON.stringify({ err: err.err, rows: err.rows }).slice(0, 160))
      await page.locator('.hempty-btns button', { hasText: '重试' }).first().click({ timeout: 5000 })
      await page.waitForFunction(() => document.querySelectorAll('.hrow').length > 0 && !document.querySelector('[data-hist-error]'), null, { timeout: 15000 })
      const ok = await page.evaluate(() => ({ rows: document.querySelectorAll('.hrow').length, scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '' }))
      add('api-error-retry-recovers', ok.rows > 0 && /已加载\s*100\s*条/.test(ok.scope), JSON.stringify(ok).slice(0, 160))
    } catch (e) { add('api-error-retry', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  // 8) 状态/类型筛选 + 搜索组合：结果内容正确、旧请求不覆盖；移动端无横向溢出
  {
    const { context, page } = await newPage(mobile(), makeItems(500), { pageSize: 100 })
    try {
      await gotoWithRetry(page, RUNS_URL)
      await waitLoaded(page, 30000)
      await loadMoreUntil(page, 500)
      const m0 = await page.evaluate(() => ({ rows: document.querySelectorAll('.hrow').length, docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth, sw: document.querySelector('.scroll')?.scrollWidth || 0, cw: document.querySelector('.scroll')?.clientWidth || 0 }))
      add('mobile-390-no-horizontal-overflow', m0.docSW <= m0.docCW + 1 && m0.sw <= m0.cw + 1, JSON.stringify(m0))
      add('mobile-virtual-rows-bounded', m0.rows > 0 && m0.rows <= 80, `rows=${m0.rows}`)
      await statusFilterPhase(page, ...(await makePhasesPair(page)), '失败')
      const st = await page.evaluate(() => ({ rows: [...document.querySelectorAll('.hrow .pill')].map((p) => p.textContent.trim()), scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '' }))
      add('mobile-status-filter-correct', st.rows.length > 0 && st.rows.every((x) => x === '失败'), `rows=${st.rows.length} pills=${[...new Set(st.rows)].join(',')}`)
      await kindFilterPhase(page, ...(await makePhasesPair(page)), '表同步')
      const kd = await page.evaluate(() => ({ kinds: [...document.querySelectorAll('.hrow .hkind')].map((p) => p.textContent.trim()), rows: document.querySelectorAll('.hrow').length }))
      add('mobile-kind-filter-correct', kd.rows > 0 && kd.kinds.every((x) => x.includes('表')), `rows=${kd.rows} kinds=${[...new Set(kd.kinds)].join(',')}`)
    } catch (e) { add('mobile-filters', false, String(e && e.message || e)) }
    await context.close().catch(() => {})
  }

  return checks
}
// 兼容上面 `...(await makePhasesPair(page))` 的写法：返回 [page, ps, pe] 中的 ps/pe
async function makePhasesPair(page) {
  const { ps, pe } = await makePhases(page)
  return [ps, pe]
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

  const scenariosDef = makeScenarios()
  const only = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
  const ids = (PHASE === 'checks' || args.only === 'none') ? [] : Object.keys(scenariosDef).filter((id) => !only || only.includes(id))
  const scenarios = []
  const failures = []
  const startedAt = new Date().toISOString()

  if (DO_ASSERT) {
    console.log(`[${PHASE}] running E2E checks...`)
  }
  for (const id of ids) {
    const def = scenariosDef[id]
    const samples = []
    const wu = def.warmup ?? WARMUP
    const total = wu + MEASURED
    for (let rep = 0; rep < total; rep++) {
      const measured = rep >= wu
      const wantTrace = measured && rep === wu
      let s
      try {
        s = await runSample(browser, id, def, rep, measured, wantTrace, PHASE)
      } catch (e) {
        s = { scenario: id, rep, measured, warmup: !measured, error: String(e && e.stack ? e.stack : e).slice(0, 1500), errors: [], phases: {}, phaseDetail: {}, evidence: null, dom: null, memory: null, longTasks: { count: 0, max_ms: 0, total_ms: 0 }, loaf: { count: 0, max_ms: 0, blocking_max_ms: 0 }, events: [], trace: null, profile: null }
      }
      samples.push(s)
      if (s.error) failures.push({ scenario: id, rep, measured, error: s.error })
      console.log(`[${PHASE}] ${id} rep ${rep}${measured ? '' : ' (warmup)'} ${s.error ? 'ERROR ' + String(s.error).split('\n')[0].slice(0, 180) : 'ok'} phases=${JSON.stringify(s.phases)} rows=${s.dom ? s.dom.rows : '-'} nodes=${s.dom ? s.dom.nodes : '-'} lt=${s.longTasks.count}/${s.longTasks.max_ms}ms heap=${s.memory ? s.memory.usedMB : '-'}MB trace=${s.trace ? s.trace.file.name : '-'}`)
    }
    scenarios.push(aggregateScenario(id, def, samples))
  }
  let checks = null
  if (DO_ASSERT) {
    checks = await runChecks(browser)
  }
  await browser.close().catch(() => {})
  const sourceEnd = collectSourceState({ exclude: excludes })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const servedEnd = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const servedVsLocal = compareServedToLocal(servedEnd, localDist)
  const servedStable = JSON.stringify((servedStart.assets || []).map((a) => [a.path, a.sha256])) === JSON.stringify((servedEnd.assets || []).map((a) => [a.path, a.sha256]))
  const indexName = (servedEnd.assets || []).map((a) => a.path).find((p) => /assets\/index-.*\.js$/.test(p)) || null
  const indexSha = servedEnd.index_sha256 || null

  const report = {
    schema: 'data2x.frontend-runs-virtual-round4/v1',
    phase: PHASE,
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    base: BASE,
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
      gpu_note: 'headless + --disable-gpu：WebGL 为软件渲染；不是真实 GPU，不代表真实移动设备/生产用户 P75。',
      hardware_concurrency: envProbe.hardwareConcurrency, device_memory_gb: envProbe.deviceMemory ?? null, dpr: envProbe.dpr, timezone: envProbe.timezone,
    },
    served_frontend: {
      index_name: indexName, index_sha256: indexSha,
      served_start: { index_sha256: servedStart.index_sha256, assets_manifest_sha256: servedStart.assets_manifest_sha256, assets: (servedStart.assets || []).map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes })) },
      served_end: { index_sha256: servedEnd.index_sha256, assets_manifest_sha256: servedEnd.assets_manifest_sha256 },
      served_assets_stable: servedStable,
      local_web_dist: { index_sha256: localDist.index_sha256, manifest_sha256: localDist.manifest_sha256, mtime: localDist.mtime },
      served_vs_local: servedVsLocal,
    },
    method: {
      warmup_runs: WARMUP, measured_runs: MEASURED,
      fresh_context_per_sample: true,
      mock: {
        enabled: true,
        note: '除 runs-real-desktop 外均为 Playwright route mock：/api/runs/all?pagination=cursor 返回确定性数据；固定 ' + DELAY + 'ms 服务端延迟；/api/runs?limit=100 返回 []。mock 场景不代表真实 Doris/HANA 或真实历史记录延迟。',
        datasets: Object.fromEntries(Object.entries(scenariosDef).map(([k, v]) => [k, { dataset: v.dataset || 0, data_source: v.data_source }])),
      },
      metrics: {
        phases: '墙钟 phase（Node Date.now）：load=导航到已加载；scroll=逐帧快速滚动采样；expand=展开行；search=点搜索框→键入→防抖/API/渲染完成；status-filter/kind-filter 同；load-more-N=点击更多→第 N+1 批；search-clear=清空并恢复。',
        search_inp: 'Event Timing 真实交互（interactionId!=0）在 search phase perf 窗口内的 max duration（INP 代理 = inputDelay+processing+presentation）；e2e wall 另列（含 Playwright 键入/240ms 防抖/25ms mock API/渲染）。',
        trace: 'CDP Trace 每场景第 1 个 measured 样本（devtools.timeline,toplevel,ipc,v8.execute,blink.user_timing,loading,disabled-by-default-v8.compile）+ V8 CPU Profile 1ms；trace 原始 gz 在 traces 目录；analyzeTrace 以 r4: marks 分相。',
      },
    },
    limitations: [
      'headless 软件渲染 gpu_verified=false；不是真实 GPU、不代表生产用户 P75。',
      'mock 场景（100/1000/5000）为确定性数据与固定 25ms mock 延迟，不是真实 Doris/HANA 延迟；用于对比虚拟化前后主线程/DOM/交互；runs-real-desktop 使用真实 QA 数据。',
      '5000 条“单页”为 mock 压力场景（首次无 cursor 请求返回全部 5000 条），不代表真实 cursor 每批 100 的返回量；真实 cursor 场景见 runs-1000-loadmore 与 runs-real-desktop。',
      '390×844 仅视口模拟，不是真实触屏/移动 CPU。',
      'n=5（默认）+ warmup 1；共享机器上其它 agent 构建/基准会带来噪声，每场景保留全部原始样本与 trace；异常样本不删除。',
      'baseline 使用旧 dist 快照（仓外 18880 静态+反代）对应 round3 旧 Runs 实现；after 使用 build 后 QA 18877；源状态/构建指纹见各自 JSON。',
    ],
    failures,
    checks,
    scenarios,
    summary: {
      scenario_count: scenarios.length,
      measured_samples_total: scenarios.reduce((a, s) => a + s.measured_runs_completed, 0),
      measured_ok_total: scenarios.reduce((a, s) => a + s.measured_runs_ok, 0),
      source_stable: sourceFields.source_stable,
      served_assets_stable: servedStable,
      checks_total: checks ? checks.length : 0,
      checks_passed: checks ? checks.filter((c) => c.pass).length : 0,
      checks_failed: checks ? checks.filter((c) => !c.pass).length : 0,
    },
  }
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[${PHASE}] report -> ${path.relative(REPO, OUT)} (${(JSON.stringify(report).length / 1024).toFixed(0)} KB)`)
  console.log(`[${PHASE}] summary: scenarios=${scenarios.length} samples_ok=${report.summary.measured_ok_total}/${report.summary.measured_samples_total} source=${report.source_state}/${report.source_stable} served_stable=${servedStable} index=${indexName} sha=${String(indexSha).slice(0, 12)}`)
  for (const s of scenarios) {
    console.log(`  ${s.id}: load=${s.phase_stats.load?.median ?? '-'}ms rows_load=${s.dom.rows_after_load?.median ?? '-'} rows_after=${s.dom.rows_after?.median ?? '-'} nodes=${s.dom.nodes_after?.median ?? '-'} search_inp=${s.search.interaction_inp_ms.median ?? '-'} search_e2e=${s.search.e2e_wall_ms?.median ?? '-'} search_LTmax=${s.per_phase.search?.long_task_max_ms?.median ?? '-'} scroll_blank=${s.scroll.blankFrames.median ?? '-'} scroll_gap=${s.scroll.maxFrameGapMs.median ?? '-'} LTmax=${s.long_tasks.max_ms.median ?? '-'} heap=${s.dom.heap_used_mb.median ?? '-'}`)
  }
  if (checks) console.log(`[${PHASE}] checks passed=${report.summary.checks_passed}/${report.summary.checks_total} failed=${report.summary.checks_failed}`)
  if (failures.length) { console.log(`[${PHASE}] failures=${failures.length}`); for (const f of failures.slice(0, 10)) console.log('  -', f.scenario, 'rep', f.rep, String(f.error).slice(0, 220).replace(/\n/g, ' ')) }
  if (DO_ASSERT && checks && checks.some((c) => !c.pass)) process.exitCode = 1
}

main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1) })
