#!/usr/bin/env node
/**
 * Round-3 前端 cursor 分页 E2E（Playwright + Edge）。
 *
 * 默认（mock 模式）：针对已构建并被 QA 静态服务的前端，用 page.route 注入确定性的
 * `/api/runs/all` cursor 响应，覆盖：
 *   首次 cursor 页 / 加载更多去重 / 筛选重置（status + keyword 防抖）/ 晚到旧响应 /
 *   加载更多失败保留旧列表并可重试 / total=null / 无更多 / 旧响应 shape 降级提示 /
 *   503 source_unavailable 显式错误 + 切换 / 仅用户显式选择后旧接口降级 /
 *   kind 切换 / Jobs 5 API 并行发起 / 360 布局不破。
 * 同时在当前 QA（旧后端）上做一次**真实 legacy** 验证：cursor 请求收到旧 shape 后
 * 自动降级为按天回退并明确提示。
 *
 * 新后端 ready 后（lead 给出 QA 端口）跑：
 *   node scripts/frontend_pagination_round3.mjs --base=http://127.0.0.1:<port> --real-cursor=1 \
 *        --json=docs/audit/frontend-pagination-round3-final.json
 * 该模式不 mock `/api/runs/all`：验证真实 cursor 首屏/加载更多/kind 切换/筛选重置；
 * `kind=all` 在无 Doris 的 QA 返回 503 source_unavailable 时按预期记录（不当作失败）。
 *
 * 输出 JSON 带 audit-meta（源码/环境/被测前端构建摘要/命令/退出码）。
 * 不写 QA 数据：路由全部 GET；仅读取真实 /api/jobs 作为 Jobs mock 的数据形状种子。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  loadPlaywright,
  collectEnvironment,
  collectSourceState,
  sourceReportFields,
  collectServedFrontend,
  collectLocalWebDist,
  compareServedToLocal,
  commandInfo,
  EVIDENCE_OUTPUT_EXCLUDES,
} from './lib/audit-meta.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=')
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)]
  }),
)
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const OUT = path.resolve(args.json || 'docs/audit/frontend-pagination-round3-final.json')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const REAL_CURSOR = args['real-cursor'] === '1' || args['real-cursor'] === 'true'
const SKIP_REAL_LEGACY = args['skip-real-legacy'] === '1' || REAL_CURSOR
// 真实新后端模式下默认也跑 route-mock 确定性用例（mock 掉 /api/runs/all，其余壳层用真实服务）；
// 旧后端（无 cursor）时若只要真实 legacy 观测可 --skip-mock=1。
const SKIP_MOCK = args['skip-mock'] === '1' || args['skip-mock'] === 'true'
const REAL_FROM = String(args['real-from'] || '2026-11-22')
const REAL_TO = String(args['real-to'] || '2026-11-27')
const CONTEXT_OPTS = {
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  color_scheme: 'light',
  device_scale_factor: 1,
  reduced_motion: 'no-preference',
  headless: true,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pwInfo = loadPlaywright()
const pw = pwInfo.pw
const results = []
const failures = []
let currentGroup = 'general'

function group(name) {
  currentGroup = name
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}
function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label || 'value'}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}
async function check(id, name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    results.push({ group: currentGroup, id, name, ok: true, detail: detail ?? '', ms: Date.now() - started })
    console.log(`  PASS ${id} ${name}`)
    return true
  } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    results.push({ group: currentGroup, id, name, ok: false, detail: msg, ms: Date.now() - started })
    failures.push(`${id} ${name}: ${msg}`)
    console.log(`  FAIL ${id} ${name}: ${msg}`)
    return false
  }
}
async function waitFor(fn, timeout = 8000, interval = 40) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      last = await fn()
      if (last) return last
    } catch {
      /* retry */
    }
    await sleep(interval)
  }
  throw new Error(`等待超时（${timeout}ms）`)
}

function item(id, kind = 'table', extra = {}) {
  return {
    kind,
    id,
    job_id: id,
    name: `${kind}-${id}`,
    status: 'SUCCEEDED',
    total: 1,
    ok: 1,
    failed: 0,
    started_at: '2026-12-16T10:00:00+08:00',
    finished_at: '2026-12-16T10:00:05+08:00',
    ...extra,
  }
}
function envelope(u, items, opts = {}) {
  return {
    items,
    next_cursor: opts.next ?? null,
    has_more: !!opts.hasMore,
    total: opts.total ?? null,
    from: u.searchParams.get('from'),
    to: u.searchParams.get('to'),
    kind: opts.kind ?? u.searchParams.get('kind') ?? 'all',
  }
}
const qp = (u, k) => u.searchParams.get(k)
const textEncoder = new TextEncoder()

// 前端 buildRunsAllQuery 会校验游标：不是合法 v1 token（或 fp 与筛选不匹配）的 cursor 会被丢弃回第一页。
// mock 的 next_cursor 必须是真 token，否则第二页请求不会带 cursor。这里复刻契约 §2.7 的 FNV-1a 指纹。
function fnv1a64Hex(str) {
  const bytes = textEncoder.encode(str)
  let h = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (const b of bytes) {
    h ^= BigInt(b)
    h = (h * prime) & mask
  }
  return h.toString(16).padStart(16, '0')
}
function cursorFor(u, key) {
  const fields = [
    'runs-all',
    u.searchParams.get('from') || '',
    u.searchParams.get('to') || '',
    u.searchParams.get('kind') || 'all',
    u.searchParams.get('status') || 'all',
    (u.searchParams.get('keyword') || '').trim(),
    'started_at',
    'desc',
  ]
  const canonical = fields.map((f) => `${textEncoder.encode(f).length}:${f}`).join('')
  const token = { v: 1, endpoint: 'runs-all', sort: 'started_at', order: 'desc', fp: fnv1a64Hex(canonical), key }
  return Buffer.from(JSON.stringify(token), 'utf8').toString('base64url')
}

async function historyReady(page, timeout = 20000) {
  await page.waitForFunction(
    () => {
      const sec = document.querySelector('section[aria-label="同步历史"]')
      return !!sec && (!!sec.querySelector('.hmeta') || !!sec.querySelector('[data-hist-error]'))
    },
    null,
    { timeout },
  )
}
async function histRows(page) {
  return page.locator('section[aria-label="同步历史"] .hrow').evaluateAll((els) =>
    els.map((e) => ({
      key: e.getAttribute('data-history-key') || '',
      name: (e.querySelector('.hname')?.textContent || '').trim(),
      pill: (e.querySelector('.pill')?.textContent || '').trim(),
    })),
  )
}
async function histText(page) {
  return (await page.locator('section[aria-label="同步历史"]').innerText()).replace(/\s+/g, ' ')
}
async function histMode(page) {
  return page.locator('section[aria-label="同步历史"]').getAttribute('data-hist-mode')
}
async function goRuns(page, query) {
  await page.goto(BASE + query, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('main.view', { timeout: 20000 })
  await historyReady(page)
}

const sourceStart = collectSourceState({ exclude: [...EVIDENCE_OUTPUT_EXCLUDES, OUT] })
const localStart = collectLocalWebDist()
let servedStart = null
try {
  servedStart = await collectServedFrontend(BASE, { assetPaths: localStart.assets.map((a) => a.path) })
} catch (e) {
  servedStart = { error: String(e && e.message ? e.message : e) }
}

async function main() {
  const startedAt = new Date().toISOString()
  let browser
  let browserVersion = null
  let context
  const pageErrors = []
  try {
    browser = await pw.chromium.launch({
      headless: true,
      executablePath: existsSync(EDGE) ? EDGE : undefined,
      args: ['--disable-gpu', '--force-device-scale-factor=1'],
    })
    browserVersion = browser.version()
    context = await browser.newContext(CONTEXT_OPTS)
  } catch (e) {
    const fatal = {
      audit_schema: 'data2x.frontend-pagination-round3/v1',
      generatedAt: new Date().toISOString(),
      started_at: startedAt,
      base: BASE,
      mode: REAL_CURSOR ? 'real_cursor' : 'mock+real_legacy',
      fatal: String(e && e.stack ? e.stack : e).slice(0, 8000),
      exit_code: 2,
      total: 0,
      passed: 0,
      failed: 1,
      failures: [`fatal: ${String(e && e.message ? e.message : e).slice(0, 300)}`],
      results: [],
      ...sourceReportFields(sourceStart, null),
      command: commandInfo(process.argv),
    }
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, JSON.stringify(fatal, null, 2))
    console.error(e)
    process.exitCode = 2
    return
  }

  const realCursorObserved = []

  try {
    if (!SKIP_MOCK) {
      const page = await context.newPage()
      page.on('pageerror', (e) => pageErrors.push(String(e)))

      // 只记录 history 请求（排除 Runs 页顶部 viewStat 的 /api/runs/all?kind=view&limit=1000 旧调用）
      let reqLog = []
      const log = (u) => ({
        at: Date.now(),
        path: u.pathname,
        params: Object.fromEntries(u.searchParams),
        hasPagination: u.searchParams.has('pagination'),
      })
      let historyHandler = null
      await page.route('**/api/runs/all**', async (route) => {
        const u = new URL(route.request().url())
        if (u.pathname !== '/api/runs/all') return route.continue()
        const limit = u.searchParams.get('limit')
        if (!u.searchParams.has('pagination') && limit === '1000' && u.searchParams.get('kind') === 'view') {
          return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind: 'view', items: [] } })
        }
        reqLog.push(log(u))
        if (!historyHandler) return route.fulfill({ status: 500, json: { error: '未配置 historyHandler' } })
        try {
          await historyHandler(u, route)
        } catch {
          /* 页面 abort 后 route.fulfill 可能抛错：属于取消旧请求的预期行为 */
        }
      })
      await page.route(/\/api\/runs\?limit=\d+$/, (route) => route.fulfill({ json: [] }))

      const resetLog = () => {
        reqLog = []
      }

      /* -------------------- PG-01..05 cursor 首屏 / 加载更多 / 筛选重置 -------------------- */
      group('Runs cursor 首屏、加载更多、筛选重置')
      {
        resetLog()
        historyHandler = async (u, route) => {
          const cursor = qp(u, 'cursor')
          const status = qp(u, 'status')
          const keyword = qp(u, 'keyword')
          if (status === 'fail' && keyword === 'ACDOCA') {
            if (cursor) {
              return route.fulfill({
                json: envelope(u, [item(203, 'table', { status: 'FAILED', name: 'ACDOCA 失败 3' })], { total: 3 }),
              })
            }
            return route.fulfill({
              json: envelope(
                u,
                [
                  item(201, 'table', { status: 'FAILED', name: 'ACDOCA 失败 1' }),
                  item(202, 'table', { status: 'FAILED', name: 'ACDOCA 失败 2' }),
                ],
                { next: cursorFor(u, ['2026-12-16 10:00:00', 0, 202, 'ACDOCA 失败 2']), hasMore: true, total: 3 },
              ),
            })
          }
          if (status === 'fail') {
            if (cursor) {
              return route.fulfill({
                json: envelope(
                  u,
                  [
                    item(303, 'table', { status: 'FAILED', name: '失败 C' }),
                    item(304, 'table', { status: 'FAILED', name: '失败 D' }),
                  ],
                  { total: 4 },
                ),
              })
            }
            // 延迟 350ms：给「重置后旧列表立即清空、显示加载中」留出可观察窗口
            await sleep(350)
            return route.fulfill({
              json: envelope(
                u,
                [
                  item(301, 'table', { status: 'FAILED', name: '失败 A' }),
                  item(302, 'table', { status: 'FAILED', name: '失败 B' }),
                ],
                { next: cursorFor(u, ['2026-12-16 10:00:00', 0, 302, '失败 B']), hasMore: true, total: 4 },
              ),
            })
          }
          if (!cursor) {
            return route.fulfill({
              json: envelope(u, [item(101), item(102), item(103)], {
                next: cursorFor(u, ['2026-12-16 10:00:00', 0, 103, 'table-103']),
                hasMore: true,
                total: null,
              }),
            })
          }
          return route.fulfill({
            json: envelope(u, [item(103), item(104), item(105)], { hasMore: false, total: null }),
          })
        }
        await goRuns(page, '/runs?kind=table&from=2026-12-10&to=2026-12-16')

        await check('PG-01', '首次 cursor 页：单请求 pagination=cursor（无 cursor/since/latest）、显示第 1 批/总数未知/还有更多', async () => {
          eq(await histMode(page), 'cursor', 'data-hist-mode')
          const r = await histRows(page)
          eq(r.map((x) => x.name).join(','), 'table-101,table-102,table-103', '首屏行')
          const text = await histText(page)
          for (const s of ['已加载 3 条', '第 1 批', '总数未知', '还有更多记录']) assert(text.includes(s), `缺少文案「${s}」: ${text.slice(0, 160)}`)
          assert(!text.includes('已到末页'), 'has_more=true 不应显示已到末页')
          eq(reqLog.length, 1, 'history 请求数')
          const p = reqLog[0].params
          eq(p.pagination, 'cursor', 'pagination')
          eq(p.limit, '100', 'limit')
          eq(p.from, '2026-12-10', 'from')
          eq(p.to, '2026-12-16', 'to')
          eq(p.kind, 'table', 'kind')
          assert(!('cursor' in p), `首屏不应带 cursor: ${JSON.stringify(p)}`)
          assert(!('status' in p) && !('keyword' in p), `未筛选不应带 status/keyword: ${JSON.stringify(p)}`)
          assert(!('since' in p) && !('latest' in p), `cursor 模式不应带 since/latest: ${JSON.stringify(p)}`)
          return `1 次请求 / ${r.length} 行 / total=null`
        })

        await check('PG-02', '加载更多：带 next_cursor 追加下一页，按 historyKey 去重且保持服务端顺序', async () => {
          await page.locator('.btn-more').click()
          await page.waitForFunction(
            () => (document.querySelector('section[aria-label="同步历史"] .hmeta')?.textContent || '').includes('第 2 批'),
            null,
            { timeout: 8000 },
          )
          const r = await histRows(page)
          eq(r.map((x) => x.name).join(','), 'table-101,table-102,table-103,table-104,table-105', '追加去重后顺序')
          eq(new Set(r.map((x) => x.key)).size, 5, 'historyKey 去重')
          eq(reqLog.length, 2, 'history 请求数')
          const p = reqLog[1].params
          assert(typeof p.cursor === 'string' && p.cursor.length > 0, `第二页应带 next_cursor: ${JSON.stringify(p)}`)
          eq(p.pagination, 'cursor', 'pagination')
          eq(p.kind, 'table', 'kind')
          assert(!('status' in p) && !('keyword' in p), '加载更多应复用同一筛选条件')
          const text = await histText(page)
          assert(text.includes('已到末页') && text.includes('has_more=false'), 'has_more=false 应显示已到末页')
          assert(text.includes('总数未知'), 'total=null 应继续显示总数未知')
          assert(!text.includes('还有更多记录'), '末页不应再有「还有更多」')
          assert(!text.includes('第 3 批'), '末页不应出现下一批')
          return `5 行（重复 103 被去重）/ cursor=cur-2`
        })

        await check('PG-03', '状态筛选变化：清空旧列表进入加载态，重置 cursor 并带 status 请求，不再本地假装筛选', async () => {
          await page.getByRole('button', { name: '失败', exact: true }).click()
          // 350ms 延迟响应期间：旧列表必须已清空 + 显示查询中
          await page.waitForSelector('section[aria-label="同步历史"] .hwait', { timeout: 2000 })
          eq((await histRows(page)).length, 0, '筛选重置后旧列表应立即清空')
          const waiting = await page.locator('section[aria-label="同步历史"] .hwait').count()
          assert(waiting > 0, '应显示首次/重置加载中')
          await page.waitForFunction(
            () => document.querySelectorAll('section[aria-label="同步历史"] .hrow').length === 2,
            null,
            { timeout: 8000 },
          )
          const r = await histRows(page)
          assert(r.every((x) => x.pill === '失败'), `状态筛选后应全是失败: ${r.map((x) => x.pill).join(',')}`)
          eq(reqLog.length, 3, 'history 请求数')
          const p = reqLog[2].params
          eq(p.status, 'fail', 'status')
          assert(!('cursor' in p), `筛选变化应重置 cursor: ${JSON.stringify(p)}`)
          assert(!('keyword' in p), '不应带 keyword')
          eq(p.kind, 'table', 'kind')
          const text = await histText(page)
          assert(text.includes('筛选后 2 条'), `meta 应显示筛选后 2 条: ${text.slice(0, 200)}`)
          assert(text.includes('筛选由服务端执行'), 'cursor 模式应说明服务端筛选')
          assert(text.includes('第 1 批'), '筛选变化应回到第 1 批')
          assert(text.includes('服务端总数 4 条'), 'total 数字存在时应展示服务端总数')
          return `3 次请求 / status=fail 无 cursor / 筛选后 2 条`
        })

        await check('PG-04', '筛选后加载更多：保留 status 与 cursor，追加后显示服务端总数/已到末页', async () => {
          await page.locator('.btn-more').click()
          await page.waitForFunction(
            () => document.querySelectorAll('section[aria-label="同步历史"] .hrow').length === 4,
            null,
            { timeout: 8000 },
          )
          const r = await histRows(page)
          eq(r.map((x) => x.name).join(','), '失败 A,失败 B,失败 C,失败 D', '筛选后追加顺序')
          eq(reqLog.length, 4, 'history 请求数')
          const p = reqLog[3].params
          eq(p.status, 'fail', 'status')
          assert(typeof p.cursor === 'string' && p.cursor.length > 0, '筛选后的第二页应带 cursor')
          assert(!('keyword' in p), '不应带 keyword')
          const text = await histText(page)
          assert(text.includes('已到末页'), '应显示已到末页')
          assert(text.includes('第 2 批'), '应显示第 2 批')
          assert(text.includes('服务端总数 4 条'), '应显示服务端总数')
          return '4 行 / status=fail + cursor=fail-2'
        })

        await check('PG-05', '关键字输入 240ms 防抖后重置 cursor；请求保留 status 并带 keyword；结果替换旧列表', async () => {
          const before = reqLog.length
          await page.locator('.hsearch-in').fill('ACDOCA')
          await sleep(80)
          eq(reqLog.length, before, '防抖 240ms 内不应发新请求')
          await waitFor(() => reqLog.some((x) => x.params.keyword === 'ACDOCA'), 4000)
          await page.waitForFunction(
            () => document.querySelectorAll('section[aria-label="同步历史"] .hrow').length === 2,
            null,
            { timeout: 8000 },
          )
          const r = await histRows(page)
          assert(r.every((x) => x.name.includes('ACDOCA')), `旧列表未替换: ${r.map((x) => x.name).join(',')}`)
          const p = reqLog.find((x) => x.params.keyword === 'ACDOCA').params
          eq(p.status, 'fail', '应保留 status=fail')
          eq(p.keyword, 'ACDOCA', 'keyword')
          assert(!('cursor' in p), '关键字变化应重置 cursor')
          await page.waitForFunction(
            () => {
              const t = document.querySelector('section[aria-label="同步历史"]')?.innerText || ''
              return t.includes('筛选后 2 条')
            },
            null,
            { timeout: 5000 },
          )
          await page.locator('.btn-more').click()
          await page.waitForFunction(
            () => document.querySelectorAll('section[aria-label="同步历史"] .hrow').length === 3,
            null,
            { timeout: 8000 },
          )
          const last = reqLog[reqLog.length - 1].params
          eq(last.keyword, 'ACDOCA', '加载更多保留 keyword')
          eq(last.status, 'fail', '加载更多保留 status')
          assert(typeof last.cursor === 'string' && last.cursor.length > 0, '加载更多 cursor')
          const text = await histText(page)
          assert(text.includes('已到末页') && text.includes('筛选后 3 条'), `终态异常: ${text.slice(0, 200)}`)
          return '防抖内 0 请求 → keyword 重置 → 3 行末页'
        })
      }

      /* -------------------- PG-06 晚到旧响应不覆盖 -------------------- */
      group('Runs cursor 竞态：晚到旧响应不覆盖新结果')
      {
        resetLog()
        historyHandler = async (u, route) => {
          const kind = qp(u, 'kind')
          if (kind === 'all') {
            await sleep(600)
            await route.fulfill({ json: envelope(u, [item(901, 'table', { name: '旧响应-ALL' })], { total: null }) })
            return
          }
          if (kind === 'table') {
            await sleep(80)
            await route.fulfill({ json: envelope(u, [item(902, 'table', { name: '新响应-TABLE' })], { total: null }) })
            return
          }
          await route.fulfill({ json: envelope(u, [], { total: 0 }) })
        }
        await page.goto(BASE + '/runs?kind=all&from=2026-12-10&to=2026-12-16', { waitUntil: 'domcontentloaded', timeout: 30000 })
        await page.waitForSelector('main.view', { timeout: 20000 })
        await waitFor(() => reqLog.some((x) => x.params.kind === 'all'), 5000)

        await check('PG-06', 'kind=all 在途 600ms 时切到「表同步」：清空旧列表并 abort；旧响应晚到不覆盖新结果', async () => {
          await page.locator('.hseg .seg', { hasText: '表同步' }).click()
          await page.waitForFunction(
            () => {
              const names = [...document.querySelectorAll('section[aria-label="同步历史"] .hrow .hname')].map((e) => (e.textContent || '').trim())
              return names.length === 1 && names[0] === '新响应-TABLE'
            },
            null,
            { timeout: 5000 },
          )
          // 等旧响应（600ms）晚到并被 generation 守卫丢弃
          await sleep(800)
          const r = await histRows(page)
          eq(r.map((x) => x.name).join(','), '新响应-TABLE', '旧响应不得覆盖新列表')
          const text = await histText(page)
          assert(!text.includes('旧响应-ALL'), 'DOM 中不应出现旧响应')
          eq(await histMode(page), 'cursor', 'mode')
          const kinds = reqLog.map((x) => x.params.kind)
          assert(kinds.includes('all') && kinds.includes('table'), `应分别请求 all/table: ${JSON.stringify(kinds)}`)
          const tableReq = reqLog.find((x) => x.params.kind === 'table')
          assert(!('cursor' in tableReq.params), '切 kind 后第一页不应用旧 cursor')
          return `旧响应 all 600ms 晚到被丢弃；仅保留 table 结果`
        })
      }

      /* -------------------- PG-07 加载更多失败保留旧列表 + 重试 -------------------- */
      group('Runs cursor 加载更多失败：保留旧列表与游标，重试成功')
      {
        resetLog()
        let moreAttempt = 0
        historyHandler = async (u, route) => {
          const cursor = qp(u, 'cursor')
          if (!cursor) {
            return route.fulfill({
              json: envelope(u, [item(401), item(402)], {
                next: cursorFor(u, ['2026-12-16 10:00:00', 0, 402, 'table-402']),
                hasMore: true,
                total: null,
              }),
            })
          }
          moreAttempt += 1
          if (moreAttempt === 1) {
            await sleep(120)
            return route.fulfill({ status: 500, json: { error: '模拟加载更多失败' } })
          }
          return route.fulfill({ json: envelope(u, [item(403)], { total: null }) })
        }
        await goRuns(page, '/runs?kind=table&from=2026-12-10&to=2026-12-16')

        await check('PG-07', '加载更多 500：旧列表与第 1 批/游标保留；重试按钮重新用同一 cursor 并成功追加', async () => {
          await page.locator('.btn-more').click()
          await page.waitForSelector('section[aria-label="同步历史"] [data-hist-more-error="1"]', { timeout: 8000 })
          let r = await histRows(page)
          eq(r.map((x) => x.name).join(','), 'table-401,table-402', '失败后旧列表应保留')
          let text = await histText(page)
          assert(text.includes('模拟加载更多失败'), `应显示失败原因: ${text.slice(0, 200)}`)
          assert(text.includes('第 1 批'), '失败后仍应为第 1 批')
          assert(text.includes('还有更多记录'), '失败后仍应保留 has_more 状态')
          const more = page.locator('.btn-more')
          assert((await more.count()) === 1 && (await more.isEnabled()), '加载更多按钮应保留可重试')
          eq(await histMode(page), 'cursor', 'mode 仍为 cursor')
          eq(moreAttempt, 1, '第一次加载更多尝试')

          await page.locator('[data-hist-more-error="1"] button', { hasText: '重试' }).click()
          await page.waitForFunction(
            () => document.querySelectorAll('section[aria-label="同步历史"] .hrow').length === 3,
            null,
            { timeout: 8000 },
          )
          await page.waitForFunction(() => !document.querySelector('[data-hist-more-error="1"]'), null, { timeout: 5000 })
          r = await histRows(page)
          eq(r.map((x) => x.name).join(','), 'table-401,table-402,table-403', '重试后追加')
          text = await histText(page)
          assert(text.includes('已到末页') && text.includes('第 2 批'), `重试终态异常: ${text.slice(0, 200)}`)
          const cursorReqs = reqLog.filter((x) => typeof x.params.cursor === 'string' && x.params.cursor.length > 0)
          eq(cursorReqs.length, 2, '加载更多 + 重试应各带一次 cursor')
          eq(cursorReqs[0].params.cursor, cursorReqs[1].params.cursor, '重试应复用同一 cursor')
          return '失败保留 2 行 → 重试成功 3 行末页'
        })
      }

      /* -------------------- PG-08 旧响应 shape 自动降级（明确提示） -------------------- */
      group('Runs 旧响应 shape 自动降级为按天回退（明示，不冒充末页）')
      {
        resetLog()
        let legacyCalls = 0
        historyHandler = async (u, route) => {
          if (u.searchParams.get('pagination') === 'cursor') {
            // 旧后端忽略未知参数：返回旧 {from,to,kind,items}，没有 next_cursor/has_more/total
            return route.fulfill({ json: { from: qp(u, 'from'), to: qp(u, 'to'), kind: qp(u, 'kind') || 'table', items: [] } })
          }
          legacyCalls += 1
          return route.fulfill({
            json: {
              from: qp(u, 'from'),
              to: qp(u, 'to'),
              kind: qp(u, 'kind') || 'table',
              items: [
                item(501, 'table', { name: '旧接口记录 A', status: 'FAILED' }),
                item(502, 'table', { name: '旧接口记录 B' }),
              ],
            },
          })
        }
        await goRuns(page, '/runs?kind=table&from=2026-12-10&to=2026-12-16')

        await check('PG-08', 'cursor 请求收到旧 {from,to,kind,items}：自动切按天回退、明示「旧接口不支持游标翻页」、不显示已到末页/总数未知', async () => {
          eq(await histMode(page), 'legacy', 'data-hist-mode')
          eq(reqLog.length, 2, 'history 请求数（1 cursor 探测 + 1 legacy）')
          assert(reqLog[0].params.pagination === 'cursor', '首次应为 cursor 探测')
          assert(!reqLog[1].hasPagination, '降级后的请求不应带 pagination')
          eq(reqLog[1].params.limit, '100', 'legacy 分批 limit')
          const r = await histRows(page)
          // 旧接口 mergeHistory 按 started_at DESC、id DESC 排序：502 在 501 前
          eq(r.map((x) => x.name).join(','), '旧接口记录 B,旧接口记录 A', '旧接口记录应显示（按旧排序）')
          const text = await histText(page)
          assert(text.includes('旧接口') && text.includes('不支持游标翻页'), `缺少旧接口降级说明: ${text.slice(0, 200)}`)
          assert(text.includes('不能视为已加载全部'), '应说明旧接口不等于全部')
          assert(!text.includes('已到末页'), '旧响应不能显示为已到末页')
          assert(!text.includes('总数未知'), '旧接口不应显示总数未知/服务端总数')
          assert(!text.includes('已到末页（服务端'), '不应出现游标末页文案')
          const tag = (await page.locator('section[aria-label="同步历史"] .hscope-tag').innerText()).replace(/\s+/g, ' ')
          assert(!tag.includes('已到末页'), `hscope-tag 被误标为末页: ${tag}`)
          return 'legacy 模式 + 降级提示 + 2 行；无游标末页文案'
        })

        await check('PG-09', 'legacy 降级后状态筛选仍走本地过滤，不再发 cursor/legacy 请求', async () => {
          const before = reqLog.length
          await page.getByRole('button', { name: '失败', exact: true }).click()
          await page.waitForFunction(
            () => document.querySelectorAll('section[aria-label="同步历史"] .hrow').length === 1,
            null,
            { timeout: 5000 },
          )
          await sleep(350)
          eq(reqLog.length, before, 'legacy 本地筛选不应发请求')
          const r = await histRows(page)
          eq(r[0].name, '旧接口记录 A', '只剩失败行')
          const text = await histText(page)
          assert(text.includes('筛选仅针对已加载记录'), 'legacy 模式应保留本地筛选口径说明')
          assert(legacyCalls >= 1, 'legacy fetch 已调用')
          return '本地过滤 1 行 / 0 新请求'
        })
      }

      /* -------------------- PG-10 503 source_unavailable + 显式降级 -------------------- */
      group('Runs 503 source_unavailable：显式错误、不自动降级、可切换/沿用显式旧接口')
      {
        resetLog()
        historyHandler = async (u, route) => {
          if (u.searchParams.get('pagination') === 'cursor') {
            return route.fulfill({
              status: 503,
              json: { error: '视图数据源不可用：Doris 连接不存在', code: 'source_unavailable' },
            })
          }
          const kind = qp(u, 'kind') || 'all'
          return route.fulfill({
            json: {
              from: qp(u, 'from'),
              to: qp(u, 'to'),
              kind,
              items: kind === 'table' ? [item(601, 'table', { name: '旧接口表记录 601' })] : [],
            },
          })
        }
        await goRuns(page, '/runs?kind=all&from=2026-12-10&to=2026-12-16')

        await check('PG-10', 'kind=all 收到 503 source_unavailable：显示来源不可用错误 + 重试/切 table/chain/显式旧接口入口；不显示部分数据', async () => {
          await page.waitForSelector('section[aria-label="同步历史"] [data-hist-error="source-unavailable"]', { timeout: 8000 })
          eq(await histMode(page), 'cursor', 'mode 保持 cursor（未静默降级）')
          eq(await page.locator('section[aria-label="同步历史"]').getAttribute('data-hist-source-unavailable'), '1', 'source-unavailable 标记')
          eq((await histRows(page)).length, 0, '不应显示部分数据')
          const text = await histText(page)
          assert(text.includes('Doris 视图源当前不可用'), `缺少来源不可用说明: ${text.slice(0, 240)}`)
          assert(text.includes('503 source_unavailable'), '应说明 503 source_unavailable')
          assert(text.includes('未返回任何部分数据'), '应说明未返回部分数据')
          for (const label of ['重试', '切换到「表同步」', '切换到「变更队列」', '改用旧接口查看（可能不完整）']) {
            assert(text.includes(label), `缺少按钮「${label}」`)
          }
          await sleep(150)
          eq(reqLog.length, 1, '503 后不得自动发起旧接口请求')
          assert(reqLog[0].params.kind === 'all' && reqLog[0].params.pagination === 'cursor', '首个请求应为 kind=all cursor')
          return '503 显式错误态 + 4 个入口 / 0 行 / 未自动降级'
        })

        await check('PG-11', '用户点「改用旧接口查看（可能不完整）」才降级：按天回退加载并带不完整提示，无假总数', async () => {
          await page.getByRole('button', { name: '改用旧接口查看（可能不完整）', exact: true }).click()
          await page.waitForFunction(
            () => {
              const sec = document.querySelector('section[aria-label="同步历史"]')
              return !!sec && sec.getAttribute('data-hist-mode') === 'legacy' && sec.querySelectorAll('.hrow').length === 1
            },
            null,
            { timeout: 8000 },
          )
          eq(await page.locator('section[aria-label="同步历史"] [data-hist-error]').count(), 0, '错误态应清除')
          const r = await histRows(page)
          eq(r.map((x) => x.name).join(','), '旧接口表记录 601', '旧接口记录')
          const text = await histText(page)
          assert(text.includes('不完整'), `应提示旧接口结果可能不完整: ${text.slice(0, 240)}`)
          assert(text.includes('旧接口'), '应说明走旧接口')
          assert(!text.includes('总数未知') && !text.includes('服务端总数'), '旧接口不应显示服务端 total 文案')
          const after = reqLog.slice(1)
          const kinds = new Set(after.filter((x) => !x.hasPagination).map((x) => x.params.kind))
          for (const k of ['table', 'view', 'chain']) assert(kinds.has(k), `旧 all 应分源查 table/view/chain: ${JSON.stringify([...kinds])}`)
          return '显式降级调用旧 all（table/view/chain）→ 1 行 + 不完整提示'
        })
      }

      /* -------------------- PG-12 kind 切换重置 cursor -------------------- */
      group('Runs kind 切换：每次重置 cursor、替换列表')
      {
        resetLog()
        historyHandler = async (u, route) => {
          const kind = qp(u, 'kind') || 'all'
          const items =
            kind === 'all'
              ? [
                  item(701, 'table', { name: 'all-table-701' }),
                  item(702, 'view', { name: 'all-view-702' }),
                  item(703, 'chain', { name: 'all-chain-703' }),
                ]
              : [item(kind === 'table' ? 711 : kind === 'view' ? 712 : 713, kind, { name: `only-${kind}` })]
          return route.fulfill({ json: envelope(u, items, { total: null }) })
        }
        await goRuns(page, '/runs?kind=all&from=2026-12-10&to=2026-12-16')

        await check('PG-12', '按「视图同步 → 变更队列 → 表同步」切换：各自 cursor 请求无旧 cursor、旧行不残留、第 1 批/已到末页', async () => {
          eq(await histMode(page), 'cursor', 'mode')
          let r = await histRows(page)
          eq(r.map((x) => x.name).join(','), 'all-table-701,all-view-702,all-chain-703', '初始 all 三源合并')
          for (const [label, kind, name] of [
            ['视图同步', 'view', 'only-view'],
            ['变更队列', 'chain', 'only-chain'],
            ['表同步', 'table', 'only-table'],
          ]) {
            const before = reqLog.length
            await page.locator('.hseg .seg', { hasText: label }).click()
            await page.waitForFunction(
              (want) => {
                const names = [...document.querySelectorAll('section[aria-label="同步历史"] .hrow .hname')].map((e) => (e.textContent || '').trim())
                return names.length === 1 && names[0] === want
              },
              name,
              { timeout: 8000 },
            )
            await waitFor(() => reqLog.length > before, 4000)
            const p = reqLog[reqLog.length - 1].params
            eq(p.kind, kind, `${label} 请求 kind`)
            eq(p.pagination, 'cursor', `${label} pagination`)
            assert(!('cursor' in p), `${label} 切 kind 不应带旧 cursor`)
            const text = await histText(page)
            assert(text.includes('第 1 批'), `${label} 应回到第 1 批`)
            assert(text.includes('已到末页'), `${label} has_more=false 应显示已到末页`)
            assert(!text.includes('all-table-701') && !text.includes('all-view-702') && !text.includes('all-chain-703'), `${label} 旧 all 行残留`)
            r = await histRows(page)
            eq(r.length, 1, `${label} 行数`)
          }
          return 'all → view → chain → table 全部重置 cursor / 旧行无残留'
        })
      }

      /* -------------------- PG-13 360 布局不破（happy path 的窄屏复测） -------------------- */
      group('Runs cursor 360 窄屏布局')
      {
        resetLog()
        await page.setViewportSize({ width: 360, height: 800 })
        historyHandler = async (u, route) =>
          route.fulfill({
            json: envelope(u, [item(801, 'table', { name: '窄屏记录 801' }), item(802, 'view', { name: '窄屏记录 802' })], {
              next: cursorFor(u, ['2026-12-16 10:00:00', 1, 802, '窄屏记录 802']),
              hasMore: true,
              total: null,
            }),
          })
        await goRuns(page, '/runs?kind=all&from=2026-12-10&to=2026-12-16')

        await check('PG-13', '360x800：历史列表/元信息/加载更多按钮正常渲染，页面与历史卡片无横向溢出', async () => {
          eq(await histMode(page), 'cursor', 'mode')
          const info = await page.evaluate(() => {
            const sec = document.querySelector('section[aria-label="同步历史"]')
            const r = sec ? sec.getBoundingClientRect() : null
            return {
              innerWidth: window.innerWidth,
              docScrollWidth: document.documentElement.scrollWidth,
              secLeft: r ? r.left : null,
              secRight: r ? r.right : null,
              rows: document.querySelectorAll('section[aria-label="同步历史"] .hrow').length,
              meta: !!document.querySelector('section[aria-label="同步历史"] .hmeta'),
              more: !!document.querySelector('section[aria-label="同步历史"] .btn-more'),
            }
          })
          assert(info.rows === 2 && info.meta && info.more, `窄屏渲染元素缺失: ${JSON.stringify(info)}`)
          assert(info.docScrollWidth <= info.innerWidth + 1, `页面横向溢出: scrollWidth=${info.docScrollWidth} > innerWidth=${info.innerWidth}`)
          assert(info.secRight != null && info.secRight <= info.innerWidth + 1, `历史卡片超出视口: right=${info.secRight} > ${info.innerWidth}`)
          return `360 宽：rows=2 / scrollWidth=${info.docScrollWidth} inner=${info.innerWidth} / secRight=${info.secRight}`
        })
        await page.setViewportSize({ width: 1440, height: 900 })
      }

      /* -------------------- PG-14 Jobs 5 API 并行发起 -------------------- */
      group('Jobs 列表：5 个 API 并行发起（不再先等 /api/jobs 再并发 4 个）')
      {
        let seedJobs = []
        try {
          const r = await fetch(BASE + '/api/jobs')
          const d = await r.json()
          seedJobs = Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : []
        } catch {
          seedJobs = []
        }
        const base =
          seedJobs.find((j) => j && j.id && !/^(qa_|perf_|tmp_)/i.test(String(j.name || ''))) ||
          seedJobs[0] || {
            id: 1, name: 'seed', source_conn_id: 1, target_conn_id: 3, target_db: 'WH',
            enabled: true, parallelism: 1, verify_rows: false, tables: [], created_at: '',
          }
        const mockJobs = [0, 1, 2].map((i) => ({
          ...base,
          id: 990001 + i,
          name: `并行探测任务 ${i + 1}`,
          parent_id: null,
          enabled: true,
          tables: Array.isArray(base.tables) ? base.tables.slice(0, 1) : [],
        }))
        const jp = await context.newPage()
        jp.on('pageerror', (e) => pageErrors.push(String(e)))
        const DELAY = 400
        const starts = {}
        const stamp = (k) => {
          if (!(k in starts)) starts[k] = Date.now()
        }
await jp.route(/\/api\/jobs\/groups(?:\?|$)/, async (route) => {
  if (route.request().method() !== 'GET') return route.continue()
  stamp('jobs')
  await sleep(DELAY)
  return route.fulfill({
    json: {
      items: mockJobs.map((j) => ({ kind: 'job', job: j })),
      limit: 50,
      has_more: false,
      next_cursor: null,
      total: mockJobs.length,
      matched_tasks: mockJobs.length,
      counts: { groups: 0, loose: mockJobs.length, entries: mockJobs.length },
      stats: { tasks: mockJobs.length, enabled: mockJobs.length, failed: 0, running: 0 },
    },
  })
})
        await jp.route(/\/api\/chains$/, async (route) => {
          stamp('chains')
          await sleep(DELAY)
          return route.fulfill({ json: [] })
        })
        await jp.route(/\/api\/runs\?limit=80$/, async (route) => {
          stamp('runs')
          await sleep(DELAY)
          return route.fulfill({ json: [] })
        })
        await jp.route(/\/api\/job-graph$/, async (route) => {
          stamp('graph')
          await sleep(DELAY)
          return route.fulfill({ json: { nodes: [], edges: [] } })
        })
        await jp.route(/\/api\/connections$/, async (route) => {
          stamp('conns')
          await sleep(DELAY)
          return route.fulfill({ json: [] })
        })
        await jp.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
        await jp.waitForSelector('main.view', { timeout: 20000 })
        await jp.waitForSelector('.jobs-list .jobcard', { timeout: 20000 })
        await waitFor(() => Object.keys(starts).length === 5, 5000)

        await check('PG-14', `五个 GET（jobs/chains/runs/graph/connections）在 ${DELAY}ms 延迟下几乎同时开始；页面渲染 3 个 mock 任务`, async () => {
          const keys = Object.keys(starts).sort()
          eq(keys.join(','), 'chains,conns,graph,jobs,runs', '并行请求集合')
          const times = keys.map((k) => starts[k])
          const spread = Math.max(...times) - Math.min(...times)
          // 旧串行实现：其它 4 个要等 /api/jobs 的 400ms 返回后才发 → spread ≥ 400ms。
          assert(spread < 240, `请求起始时间跨度过大（疑似仍串行）: spread=${spread}ms，starts=${JSON.stringify(starts)}`)
          const text = (await jp.locator('.jobs-list').innerText()).replace(/\s+/g, ' ')
          for (const n of ['并行探测任务 1', '并行探测任务 2', '并行探测任务 3']) assert(text.includes(n), `列表未渲染 ${n}`)
          const foot = (await jp.locator('.filter-foot').innerText()).replace(/\s+/g, ' ')
          assert(/共\s*3\s*个任务/.test(foot), `统计脚注异常: ${foot}`)
          return `spread=${spread}ms (<240; 旧串行至少 ${DELAY}ms) / 3 任务渲染`
        })
        await jp.close()
      }

      /* -------------------- PG-15 当前 QA 旧后端真实 legacy 降级 -------------------- */
      if (!SKIP_REAL_LEGACY) {
        group('当前 QA 旧后端真实请求：cursor 探测返回旧 shape → 自动按天回退并明示')
        const rp = await context.newPage()
        rp.on('pageerror', (e) => pageErrors.push(String(e)))
        const rReq = []
        const rResp = []
        rp.on('request', (r) => {
          try {
            const u = new URL(r.url())
            if (u.pathname === '/api/runs/all') rReq.push({ params: Object.fromEntries(u.searchParams) })
          } catch { /* ignore */ }
        })
        rp.on('response', (r) => {
          try {
            const u = new URL(r.url())
            if (u.pathname === '/api/runs/all') {
              rResp.push({ status: r.status(), params: Object.fromEntries(u.searchParams) })
            }
          } catch { /* ignore */ }
        })
        try {
          await rp.goto(BASE + '/runs?kind=table&from=2026-11-22&to=2026-11-27', { waitUntil: 'domcontentloaded', timeout: 30000 })
          await rp.waitForSelector('main.view', { timeout: 20000 })
          await historyReady(rp, 30000)
          await check('PG-15', '真实旧后端：前端先发 pagination=cursor 探测，收到旧对象后自动降级；显示旧接口提示、不称已到末页', async () => {
            eq(await histMode(rp), 'legacy', 'data-hist-mode')
            const rows = await histRows(rp)
            assert(rows.length > 0, `真实 QA 历史行数=0（范围 ${REAL_FROM}..${REAL_TO}）`)
            const text = await histText(rp)
            assert(text.includes('旧接口') && text.includes('不支持游标翻页'), `缺少旧接口降级提示: ${text.slice(0, 200)}`)
            assert(!text.includes('已到末页'), '旧接口降级不应显示为已到末页')
            assert(!text.includes('总数未知') && !text.includes('服务端总数'), '旧接口不应显示服务端 total 文案')
            const probe = rReq.find((x) => x.params.pagination === 'cursor' && x.params.kind === 'table')
            assert(!!probe, `未观测到真实 cursor 探测请求: ${JSON.stringify(rReq.map((x) => x.params))}`)
            const legacyReq = rReq.find((x) => !('pagination' in x.params) && x.params.kind === 'table')
            assert(!!legacyReq, '未观测到降级后的旧 /api/runs/all 请求')
            const probeResp = rResp.find((x) => x.params.pagination === 'cursor' && x.params.kind === 'table')
            assert(probeResp && probeResp.status === 200, '未观测到 cursor 探测响应')
            return `旧后端真实降级：${rows.length} 行 / cursor 探测 ${probeResp.status} → legacy 请求 kind=table`
          })
        } finally {
          await rp.close()
        }
      }
    }
    if (REAL_CURSOR) {
      /* ==================== 真实新后端 cursor 模式 ==================== */
      group('真实新后端 cursor 验证')
      const rp = await context.newPage()
      rp.on('pageerror', (e) => pageErrors.push(String(e)))
      const rReq = []
      rp.on('request', (r) => {
        try {
          const u = new URL(r.url())
          if (u.pathname === '/api/runs/all') rReq.push({ params: Object.fromEntries(u.searchParams) })
        } catch { /* ignore */ }
      })
      rp.on('response', async (r) => {
        try {
          const u = new URL(r.url())
          if (u.pathname !== '/api/runs/all' || u.searchParams.get('pagination') !== 'cursor') return
          let body = null
          try {
            body = await r.json()
          } catch { /* ignore */ }
          realCursorObserved.push({
            status: r.status(),
            query: Object.fromEntries(u.searchParams),
            kind: u.searchParams.get('kind'),
            is_legacy_shape: !!body && !Array.isArray(body) && Array.isArray(body.items) && body.has_more === undefined && body.next_cursor === undefined,
            is_envelope: !!body && !Array.isArray(body) && Array.isArray(body.items) && typeof body.has_more === 'boolean',
            item_count: Array.isArray(body?.items) ? body.items.length : null,
            has_more: typeof body?.has_more === 'boolean' ? body.has_more : null,
            total: body && 'total' in body ? body.total : 'absent',
            has_next_cursor: typeof body?.next_cursor === 'string' && body.next_cursor.length > 0,
            code: body?.code ?? null,
            error: typeof body?.error === 'string' ? body.error.slice(0, 160) : null,
          })
        } catch { /* ignore */ }
      })

      await rp.goto(`${BASE}/runs?kind=table&from=${REAL_FROM}&to=${REAL_TO}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await rp.waitForSelector('main.view', { timeout: 20000 })
      await historyReady(rp, 30000)

      await check('REAL-01', `真实新后端 kind=table cursor 首屏（${REAL_FROM}..${REAL_TO}）：mode=cursor、请求带 pagination=cursor/from/to/kind/limit、非 legacy shape`, async () => {
        eq(await histMode(rp), 'cursor', 'data-hist-mode（如为 legacy 说明该端口仍是旧后端）')
        const probe = rReq.find((x) => x.params.pagination === 'cursor' && x.params.kind === 'table')
        assert(!!probe, '未观测到 cursor 请求')
        eq(probe.params.from, REAL_FROM, 'from')
        eq(probe.params.to, REAL_TO, 'to')
        for (const bad of ['since', 'latest']) assert(!(bad in probe.params), `不应发送 ${bad}`)
        assert(!('cursor' in probe.params), '首屏不应带 cursor')
        const resp = await waitFor(() => realCursorObserved.find((x) => x.kind === 'table' && x.status === 200), 5000)
        assert(resp.is_envelope && !resp.is_legacy_shape, '响应不是新 envelope（仍是旧对象或数组）')
        assert(resp.item_count != null && resp.item_count <= 100, `一页条数应 ≤100: ${resp.item_count}`)
        const text = await histText(rp)
        assert(text.includes('第 1 批'), '应显示第 1 批')
        assert(text.includes('总数未知') || text.includes('服务端总数'), '应显示总数口径')
        return `items=${resp.item_count} has_more=${resp.has_more} total=${JSON.stringify(resp.total)}`
      })

      await check('REAL-02', '真实新后端加载更多：带 next_cursor 请求、追加无重复、页码递增', async () => {
        const first = realCursorObserved.find((x) => x.kind === 'table' && x.status === 200 && x.is_envelope)
        const more = rp.locator('.btn-more')
        assert(!!first, `未观测到 kind=table 的新 envelope 首屏响应: ${JSON.stringify(realCursorObserved.slice(0, 4))}`)
        if (!first.has_more || (await more.count()) === 0) {
          return '首屏 has_more=false（范围内不足一页）：无加载更多入口，符合末页语义'
        }
        const diagBefore = await rp.evaluate(() => {
          const api = window.__D2X_RUNS_VIRTUAL__
          return api && typeof api.snapshot === 'function' ? api.snapshot() : null
        })
        const before = Number(diagBefore?.loadedCount ?? (await histRows(rp)).length)
        await more.click()
        await rp.waitForFunction(
          (n) => {
            const api = window.__D2X_RUNS_VIRTUAL__
            const snap = api && typeof api.snapshot === 'function' ? api.snapshot() : null
            const loaded = snap ? snap.loadedCount : document.querySelectorAll('section[aria-label="同步历史"] .hrow').length
            return Number(loaded) > n
          },
          before,
          { timeout: 15000 },
        )
        const second = await waitFor(
          () => realCursorObserved.find((x) => x.kind === 'table' && x.status === 200 && x.is_envelope && x.query.cursor),
          6000,
        )
        const req = rReq.find((x) => x.params.cursor && x.params.kind === 'table')
        assert(!!req, '未观测到带 cursor 的第二次请求')
        const diagAfter = await rp.evaluate(() => {
          const api = window.__D2X_RUNS_VIRTUAL__
          return api && typeof api.snapshot === 'function' ? api.snapshot() : null
        })
        const rows = await histRows(rp)
        const loadedKeys = Array.isArray(diagAfter?.rowKeys) ? diagAfter.rowKeys : rows.map((x) => x.key)
        eq(new Set(loadedKeys).size, loadedKeys.length, '追加后 historyKey 无重复')
        assert(loadedKeys.length > before, `已加载数未增加: ${before} → ${loadedKeys.length}`)
        if (diagAfter) {
          eq(Number(diagAfter.loadedCount), loadedKeys.length, '诊断 loadedCount = rowKeys 数')
          assert(diagAfter.virtualized === true, '诊断 virtualized 非 true')
          assert(rows.length > 0 && rows.length < loadedKeys.length, `虚拟列表可视行 ${rows.length} / 已加载 ${loadedKeys.length}`)
        }
        assert(!!second, '未观测到第二页 envelope 响应')
        const text = await histText(rp)
        assert(text.includes('第 2 批'), '应显示第 2 批')
        return `已加载 ${before} → ${loadedKeys.length} 条（可视 ${rows.length} 行，keys 无重复）；cursor=${String(req.params.cursor).slice(0, 12)}…`
      })

      await check('REAL-03', '真实新后端筛选重置：点「失败」发 status=fail 且无 cursor（若筛选无命中则显示空态而非旧列表）', async () => {
        const before = rReq.length
        await rp.getByRole('button', { name: '失败', exact: true }).click()
        const req = await waitFor(
          () => rReq.slice(before).find((x) => x.params.status === 'fail' && x.params.kind === 'table'),
          8000,
        )
        assert(!('cursor' in req.params), '筛选变化应重置 cursor')
        assert(req.params.pagination === 'cursor', '仍应带 pagination=cursor')
        await rp.waitForFunction(
          () => {
            const sec = document.querySelector('section[aria-label="同步历史"]')
            if (!sec) return false
            if (sec.querySelector('[data-hist-error]')) return true
            return !sec.querySelector('.hwait') && (!!sec.querySelector('.hmeta'))
          },
          null,
          { timeout: 15000 },
        )
        await sleep(200)
        const rows = await histRows(rp)
        assert(rows.every((x) => x.pill === '失败'), `失败筛选出现非失败行: ${rows.map((x) => x.pill).slice(0, 5).join(',')}`)
        const text = await histText(rp)
        if (rows.length === 0) {
          assert(/没有符合|没有记录/.test(text), `无命中应显示空态: ${text.slice(0, 160)}`)
        } else {
          assert(text.includes('第 1 批'), '筛选后应回到第 1 批')
          assert(text.includes('筛选由服务端执行'), '应说明服务端筛选')
        }
        return `status=fail 无 cursor；结果 ${rows.length} 行`
      })

      await check('REAL-04', '真实新后端 kind=all：无 Doris 时应为 503 source_unavailable 显式错误态（不返回/不显示部分数据）；若有 Doris 则 cursor 合并可用', async () => {
        await rp.goto(`${BASE}/runs?kind=all&from=${REAL_FROM}&to=${REAL_TO}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await rp.waitForSelector('main.view', { timeout: 20000 })
        await historyReady(rp, 30000)
        const sec = rp.locator('section[aria-label="同步历史"]')
        const errCount = await sec.locator('[data-hist-error="source-unavailable"]').count()
        if (errCount > 0) {
          eq(await histMode(rp), 'cursor', '503 时仍保持 cursor 模式（未静默降级）')
          eq((await histRows(rp)).length, 0, '503 不应显示部分数据')
          const text = await histText(rp)
          assert(text.includes('Doris 视图源当前不可用') && text.includes('503 source_unavailable'), `503 文案异常: ${text.slice(0, 180)}`)
          assert(text.includes('切换到「表同步」') && text.includes('改用旧接口查看'), '缺少切换/显式降级入口')
          const resp = realCursorObserved.find((x) => x.kind === 'all' && x.status === 503)
          assert(!!resp, '未观测到 kind=all 的 503 响应')
          eq(resp.code, 'source_unavailable', '503 code')
          assert(resp.is_envelope === false && resp.item_count === null, '503 不应返回部分 items/envelope')
          return '503 source_unavailable（QA 无 Doris，契约预期）：错误态 + 切换入口，无部分数据'
        }
        // 有 Doris：应正常返回 cursor envelope
        eq(await histMode(rp), 'cursor', 'mode')
        const resp = await waitFor(() => realCursorObserved.find((x) => x.kind === 'all' && x.status === 200), 4000)
        assert(resp.is_envelope && !resp.is_legacy_shape, 'kind=all 应返回新 envelope')
        const text = await histText(rp)
        assert(text.includes('第 1 批'), '应显示第 1 批')
        return `kind=all 可用：items=${resp.item_count} has_more=${resp.has_more}`
      })

      await check('REAL-05', '真实新后端 kind=chain：cursor 模式可单独工作，不依赖 Doris', async () => {
        await rp.goto(`${BASE}/runs?kind=chain&from=${REAL_FROM}&to=${REAL_TO}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await rp.waitForSelector('main.view', { timeout: 20000 })
        await historyReady(rp, 30000)
        const errCount = await rp.locator('section[aria-label="同步历史"] [data-hist-error]').count()
        if (errCount > 0) {
          const text = await histText(rp)
          throw new Error(`chain 不应依赖 Doris，但出现错误态: ${text.slice(0, 180)}`)
        }
        eq(await histMode(rp), 'cursor', 'mode')
        const probe = rReq.find((x) => x.params.pagination === 'cursor' && x.params.kind === 'chain')
        assert(!!probe, '未观测到 kind=chain cursor 请求')
        const resp = await waitFor(() => realCursorObserved.find((x) => x.kind === 'chain' && x.status === 200), 4000)
        assert(resp.is_envelope && !resp.is_legacy_shape, 'chain 响应应为新 envelope')
        const text = await histText(rp)
        assert(text.includes('第 1 批'), '应显示第 1 批')
        return `kind=chain items=${resp.item_count} has_more=${resp.has_more}`
      })
      await rp.close()
    }

    await check('GLOBAL-1', '全流程无页面未捕获 JS 异常', async () => {
      eq(pageErrors.length, 0, `pageerror: ${pageErrors.slice(0, 2).join(' | ')}`)
      return 'pageerror = 0'
    })
  } finally {
    try {
      await context.close()
    } catch { /* ignore */ }
    try {
      await browser.close()
    } catch { /* ignore */ }
  }

  // ── audit-meta：源码/构建/环境/退出码 ──
  const sourceEnd = collectSourceState({ exclude: [...EVIDENCE_OUTPUT_EXCLUDES, OUT] })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const warnings = []
  const localEnd = collectLocalWebDist()
  const servedEnd = await collectServedFrontend(BASE, { assetPaths: localEnd.assets.map((a) => a.path) })
  const servedStable =
    servedStart && servedEnd.index_sha256 === servedStart.index_sha256 && servedEnd.assets_manifest_sha256 === servedStart.assets_manifest_sha256
  const localStable = localEnd.index_sha256 === localStart.index_sha256 && localEnd.manifest_sha256 === localStart.manifest_sha256
  if (!servedStable) warnings.push('被测服务返回的前端构建在 E2E 期间发生变化（start/end 摘要不同）；请冻结前端重建后重跑')
  if (!localStable) warnings.push('本地 web/dist 在 E2E 期间发生变化；请冻结构建后重跑')
  const servedLocal = servedStart ? compareServedToLocal(servedStart, localStart) : { comparable: false }
  if (servedLocal.comparable && (!servedLocal.index_matches || servedLocal.changed_assets.length || servedLocal.only_served.length || servedLocal.only_local.length)) {
    warnings.push(`被测服务返回的前端 dist 与本地 web/dist 不一致（可能服务仍用旧构建）：changed_assets=${JSON.stringify(servedLocal.changed_assets)}`)
  }
  if (!sourceFields.source_stable) warnings.push('源码在 E2E 执行期间发生变化（source_start/source_end 指纹不同）；本结果绑定开始快照，请冻结改动后重跑')

  const exitCode = failures.length ? 1 : 0
  const report = {
    audit_schema: 'data2x.frontend-pagination-round3/v1',
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    base: BASE,
    mode: REAL_CURSOR ? 'real_cursor' : 'route_mock+real_legacy',
    real_cursor_checked: REAL_CURSOR,
    requested_real_range: { from: REAL_FROM, to: REAL_TO },
    browser: { name: 'chromium', version: browserVersion, executable: existsSync(EDGE) ? EDGE : 'playwright-default', headless: true },
    context: CONTEXT_OPTS,
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    exit_code: exitCode,
    failures,
    warnings,
    results,
    pageErrors,
    real_cursor_observations: realCursorObserved,
    environment: {
      ...collectEnvironment(pwInfo),
      browser: { name: 'chromium', version: browserVersion, executable: existsSync(EDGE) ? EDGE : 'playwright-default', headless: true },
    },
    command: commandInfo(process.argv),
    served_frontend: servedStart,
    local_web_dist: localStart,
    served_matches_local: servedLocal,
    served_stable: servedStable,
    local_web_dist_stable: localStable,
    ...sourceFields,
    summary: {
      total: results.length,
      passed: results.filter((r) => r.ok).length,
      failed: failures.length,
      warnings: warnings.length,
      ok: failures.length === 0,
      mode: REAL_CURSOR ? 'real_cursor' : 'route_mock+real_legacy',
      source_stable: sourceFields.source_stable,
      served_stable: servedStable,
      mocked_history_checks: results.filter((r) => /^PG-/.test(r.id) && r.id !== 'PG-14' && r.id !== 'PG-15').length,
      real_legacy_checks: results.filter((r) => r.id === 'PG-15').length,
      real_cursor_checks: results.filter((r) => /^REAL-/.test(r.id)).length,
      real_cursor_all_503_expected_qa: REAL_CURSOR && realCursorObserved.some((x) => x.kind === 'all' && x.status === 503 && x.code === 'source_unavailable'),
      jobs_parallel_check: results.some((r) => r.id === 'PG-14' && r.ok),
    },
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\nfrontend_pagination_round3: ${report.passed}/${report.total} passed, ${report.failed} failed (${report.mode})`)
  if (failures.length) {
    console.log('FAILURES:')
    for (const f of failures) console.log(' - ' + f)
  }
  console.log('JSON: ' + OUT)
  process.exitCode = exitCode
}

main().catch((e) => {
  console.error(e)
  try {
    const source = collectSourceState({ exclude: [...EVIDENCE_OUTPUT_EXCLUDES, OUT] })
    const fatal = {
      audit_schema: 'data2x.frontend-pagination-round3/v1',
      generatedAt: new Date().toISOString(),
      base: BASE,
      mode: REAL_CURSOR ? 'real_cursor' : 'route_mock+real_legacy',
      fatal: String(e && e.stack ? e.stack : e).slice(0, 8000),
      exit_code: 2,
      total: 0,
      passed: 0,
      failed: 1,
      failures: [`fatal: ${String(e && e.message ? e.message : e).slice(0, 500)}`],
      results: [],
      ...sourceReportFields(source, null),
      command: commandInfo(process.argv),
    }
    mkdirSync(path.dirname(OUT), { recursive: true })
    writeFileSync(OUT, JSON.stringify(fatal, null, 2))
  } catch { /* best effort */ }
  process.exitCode = 2
})
