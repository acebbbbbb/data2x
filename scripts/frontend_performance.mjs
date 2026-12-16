#!/usr/bin/env node
/**
 * DATA2X 运行时性能监控验证（P1 / 整改任务书 §3.4）。
 *
 * 与 frontend_visual_metrics.mjs 严格分开：
 *   本脚本只测运行时性能（Long Tasks / LoAF / INP / 资源 / JS Heap / 关键操作 marks & measures），
 *   不把对比度、触控尺寸、横向溢出或截图当 FPS/INP 证据，也不修改/替代视觉指标脚本。
 *
 * 场景（桌面 1440×900 + 移动 390×844；sw 与 gpu 两种启动参数）：
 *   1. jobs-list     打开大型任务列表（mock 2000 条任务，同形克隆自 QA 种子任务）
 *   2. tables-search 在任务编辑器里搜索目标 Doris 表（mock 2500 张表），选中后切换「写入已有表」触发列加载
 *   3. target-switch 切换目标连接到 mock Doris 999（mock 120 张表），触发新库目标表搜索
 *   4. edit-save     打开自建临时任务 → 改名 → 保存（真实 PUT 到 QA）→ 验证落库；结束删除临时任务
 *   5. runs          浏览运行记录（真实 QA /api/runs、/api/runs/all），验证自动 interval 批量上报
 *
 * 关键约定：
 *   - 每个场景使用独立 browser context + 新 page，URL 带 `?perf=1&perf-interval=...`（100% 采样 + 详细归因）；
 *   - 交互后等待 web-vitals onINP 给值（INP 可用才比较阈值；缺失 instrumentation / 关键 measure 会 FAIL）；
 *   - 每个场景验证一次手动 flush 的 POST /api/diag/jank 返回 200；runs 场景额外观察自动 interval 批量；
 *   - 临时任务用 QA API 建立并在 finally/结束时 DELETE + 验证 404，不污染 QA；mock 只替换元数据接口，不落库；
 *   - 实验室数据 ≠ 真实用户 P75；阈值与判定逻辑写入输出 thresholds/limitations。
 *
 * 用法：
 *   node scripts/frontend_performance.mjs --base=http://127.0.0.1:18877 \
 *        --json=docs/audit/frontend-performance-final.json [--mode=sw|gpu|both] [--viewports=desktop,mobile]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  loadPlaywright,
  collectSourceState,
  sourceReportFields,
  collectEnvironment,
  commandInfo,
} from './lib/audit-meta.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=')
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)]
  }),
)
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const OUT = path.resolve(args.json || 'docs/audit/frontend-performance-final.json')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const MODE_ARG = String(args.mode || 'both').toLowerCase()
const MODES = MODE_ARG === 'both' ? ['sw', 'gpu'] : MODE_ARG === 'sw' || MODE_ARG === 'gpu' ? [MODE_ARG] : null
if (!MODES) {
  console.error(`--mode 只能是 sw|gpu|both，收到: ${MODE_ARG}`)
  process.exit(2)
}
const ALL_VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900, label: 'desktop' },
  { name: '390x844', width: 390, height: 844, label: 'mobile' },
]
const VIEWPORT_ARG = args.viewports ? String(args.viewports).split(',').map((s) => s.trim()).filter(Boolean) : null
const VIEWPORTS = VIEWPORT_ARG
  ? ALL_VIEWPORTS.filter((v) => VIEWPORT_ARG.includes(v.label) || VIEWPORT_ARG.includes(v.name))
  : ALL_VIEWPORTS
if (!VIEWPORTS.length) {
  console.error('--viewports 只能包含 desktop / mobile（或 1440x900 / 390x844）')
  process.exit(2)
}
const SETTLE_MS = Math.max(0, Number(args['settle-ms'] ?? 700))
const INP_TIMEOUT_MS = Math.max(500, Number(args['inp-timeout-ms'] ?? 8000))

// -- 阈值 / 判据（全部写入输出 thresholds；实验室判据不是真实用户 P75）-------------------
const INP_GOOD_MS = 200
const INP_POOR_MS = 500
const LAB_INP_REGRESSION_CEILING_MS = 2500
const LONG_TASK_MS = 50
const LOAF_MS = 50

const MODE_CONFIG = {
  sw: {
    label: 'software-lab (--disable-gpu)',
    args: ['--disable-gpu', '--force-device-scale-factor=1'],
  },
  gpu: {
    label: 'gpu-attempt (--enable-gpu --use-angle=d3d11)',
    args: ['--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist', '--force-device-scale-factor=1'],
  },
}
const SCENARIO_IDS = ['jobs-list', 'tables-search', 'target-switch', 'edit-save', 'runs']
const ONLY_ARG = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const SCENARIO_RUN = ONLY_ARG ? SCENARIO_IDS.filter((id) => ONLY_ARG.includes(id)) : SCENARIO_IDS
if (!SCENARIO_RUN.length) {
  console.error(`--only 只能包含: ${SCENARIO_IDS.join(',')}；收到: ${args.only}`)
  process.exit(2)
}
const MERGE_PATH = args.merge ? path.resolve(String(args.merge)) : null
const SCENARIO_TITLES = {
  'jobs-list': '打开大型任务列表（2000 条 mock 任务）',
  'tables-search': '搜索 Doris 目标表（mock 2500 张）并加载目标列',
  'target-switch': '切换目标连接到 mock Doris 999',
  'edit-save': '打开/编辑/保存自建临时任务',
  runs: '浏览运行记录（真实 QA 数据）',
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
const gotoEvents = []

function normalizedApiPath(pathname) {
  return String(pathname || '').replace(/\/\d{1,12}(?=\/|$)/g, '/:id')
}

async function api(method, pathname, body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${String(text).slice(0, 220)}`)
  return data
}

function safeUrl(u) {
  try {
    return new URL(u)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 临时 QA 任务（克隆自现有任务形状；结束必须 DELETE）
// ---------------------------------------------------------------------------

function toPayload(j, name) {
  return {
    name,
    source_conn_id: j.source_conn_id,
    target_conn_id: j.target_conn_id,
    target_db: j.target_db,
    cron: j.cron || '',
    enabled: false,
    parallelism: j.parallelism || 4,
    verify_rows: !!j.verify_rows,
    truncate_before: !!j.truncate_before,
    notify: null,
    sla_minutes: 0,
    alert_after_fails: 3,
    tables: (j.tables || []).map((t) => ({
      source_schema: t.source_schema,
      source_table: t.source_table,
      target_table: t.target_table,
      columns: t.columns || [],
      all_columns: !!t.all_columns,
      create_table: t.create_table !== false,
      where_condition: t.where_condition || null,
      load_mode: t.load_mode || 'full',
      slice_column: t.slice_column || null,
      slice_days: t.slice_days || 2,
      delete_before: !!t.delete_before,
      link_table: t.link_table || null,
      link_col: t.link_col || null,
      link_self: t.link_self || null,
      extra_cols: t.extra_cols || [],
    })),
  }
}

/** 其他并行脚本会不断创建/删除 qa_* 临时任务：克隆模板必须避开它们，并且 404 时换一个重试。 */
function pickBaseCandidates(jobs) {
  const list = Array.isArray(jobs) ? jobs : []
  const isEphemeral = (j) => /^(?:qa_|perf_|tmp_)|qa_perf|qa_jc/i.test(String(j && j.name ? j.name : ''))
  const stable = list.filter((j) => j && !isEphemeral(j))
  const hasTable = (j) => Array.isArray(j.tables) && j.tables.length >= 1
  const tiers = [
    stable.filter((j) => j.target_conn_id === 3 && hasTable(j) && j.tables.length <= 2),
    stable.filter((j) => j.target_conn_id === 3 && hasTable(j)),
    stable.filter((j) => hasTable(j) && j.tables.length <= 2),
    stable.filter((j) => hasTable(j)),
    stable,
    list,
  ]
  const seen = new Set()
  const out = []
  for (const tier of tiers) {
    for (const j of tier) {
      if (j && typeof j.id === 'number' && !seen.has(j.id)) {
        seen.add(j.id)
        out.push(j)
      }
    }
  }
  return out
}

async function createTempJob(seedJobs, tag) {
  if (!Array.isArray(seedJobs) || !seedJobs.length) throw new Error('QA 没有可用任务，无法克隆临时任务')
  const tried = new Set()
  let lastErr = null
  for (let attempt = 0; attempt < 6; attempt++) {
    let liveJobs = null
    try {
      const resp = await api('GET', '/api/jobs')
      liveJobs = Array.isArray(resp) ? resp : Array.isArray(resp && resp.items) ? resp.items : null
    } catch {
      liveJobs = null
    }
    const candidates = pickBaseCandidates(liveJobs && liveJobs.length ? liveJobs : seedJobs).filter((j) => !tried.has(j.id))
    if (!candidates.length) break
    const base = candidates[0]
    tried.add(base.id)
    let detail
    try {
      detail = await api('GET', `/api/jobs/${base.id}`)
    } catch (e) {
      lastErr = e
      continue // 并行脚本可能刚删了这个任务；换下一个
    }
    let draft = detail
    if (!Array.isArray(draft.tables) || !draft.tables.length) {
      // 极端兜底：没有带表任务时，用种子中常见的 ACDOCA 表结构造一张表，保证表选择器存在。
      draft = {
        ...draft,
        target_conn_id: 3,
        target_db: 'warehouses',
        tables: [
          {
            source_schema: 'SAPHANADB',
            source_table: 'ACDOCA',
            target_table: 'ACDOCA',
            columns: [],
            all_columns: true,
            create_table: true,
          },
        ],
      }
    }
    const name = `qa_perf_${tag}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    try {
      const created = await api('POST', '/api/jobs', toPayload(draft, name))
      if (!created || typeof created.id !== 'number') throw new Error('POST /api/jobs 未返回 id')
      return { id: created.id, name, base_id: base.id }
    } catch (e) {
      lastErr = e
      // 某些种子任务带特殊约束时换一个模板重试
    }
  }
  throw new Error(`无法创建临时任务（已尝试 ${tried.size} 个模板）：${lastErr ? String(lastErr.message || lastErr).slice(0, 220) : '无候选任务'}`)
}

async function deleteTempJob(id) {
  let deleteError = null
  try {
    await api('DELETE', `/api/jobs/${id}`)
  } catch (e) {
    deleteError = String(e && e.message ? e.message : e).slice(0, 240)
  }
  let gone = false
  let getStatus = null
  try {
    const r = await fetch(`${BASE}/api/jobs/${id}`)
    getStatus = r.status
    gone = r.status === 404
  } catch {
    gone = false
  }
  return { id, delete_error: deleteError, get_status: getStatus, verified_gone: gone }
}

// ---------------------------------------------------------------------------
// 页面观测（诊断请求 / 页面错误 / API 响应）
// ---------------------------------------------------------------------------

function attachObservers(page) {
  const log = {
    page_errors: [],
    console_errors: [],
    api_responses: [],
    diag_requests: [],
    diagByReq: new Map(),
    put_job_statuses: [],
  }
  page.on('pageerror', (e) => {
    log.page_errors.push(String(e && e.stack ? e.stack : e).slice(0, 500))
  })
  page.on('console', (m) => {
    if (m.type() === 'error') log.console_errors.push(m.text().slice(0, 200))
  })
  page.on('request', (r) => {
    const u = safeUrl(r.url())
    if (!u) return
    if (u.pathname === '/api/diag/jank' && r.method() === 'POST') {
      let raw = null
      try {
        raw = r.postData()
      } catch {
        raw = null
      }
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      const entry = {
        schema: body && typeof body.schema === 'string' ? body.schema : null,
        kind: body && typeof body.kind === 'string' ? body.kind : null,
        seq: body && typeof body.seq === 'number' ? body.seq : null,
        reason: body && typeof body.reason === 'string' ? body.reason : null,
        bytes: raw ? Buffer.byteLength(raw, 'utf8') : null,
        status: null,
      }
      log.diagByReq.set(r, entry)
      log.diag_requests.push(entry)
      return
    }
    if (u.pathname.startsWith('/api/')) {
      // 只记录归一化路径（数字 id → :id），不含 query 值与 body。
      log._pendingApi = log._pendingApi || new Map()
      log._pendingApi.set(r, { method: r.method(), path: normalizedApiPath(u.pathname) })
    }
  })
  page.on('response', (r) => {
    const req = r.request()
    const u = safeUrl(r.url())
    if (!u) return
    const diagEntry = log.diagByReq.get(req)
    if (diagEntry) {
      diagEntry.status = r.status()
      return
    }
    if (log._pendingApi && log._pendingApi.has(req)) {
      const meta = log._pendingApi.get(req)
      log._pendingApi.delete(req)
      if (log.api_responses.length < 80) log.api_responses.push({ ...meta, status: r.status() })
      if (meta.method === 'PUT' && /^\/api\/jobs\/:id$/.test(meta.path)) log.put_job_statuses.push(r.status())
    }
  })
  return log
}

function finalizeLog(log) {
  // 注意：page/context 关闭时仍可能触发 pagehide sendBeacon、迟到的 response 事件；
  // 不能在此处删除 diagByReq/_pendingApi，否则迟到事件会让监听器抛 TypeError。
  return log
}

// ---------------------------------------------------------------------------
// 场景公共辅助
// ---------------------------------------------------------------------------

async function gotoPerf(page, routePath, intervalMs = 60000) {
  const sep = routePath.includes('?') ? '&' : '?'
  const url = `${BASE}${routePath}${sep}perf=1&perf-interval=${intervalMs}`
  let lastErr = null
  // 并行 agent 的 `npm run build` 会短暂清空 web/dist（QA 以 ServeDir 托管），
  // 此时主文档会短暂 404/5xx（Playwright: ERR_HTTP_RESPONSE_CODE_FAILURE）。给足重试窗口。
  // 只重试主文档导航（page.goto），不重试任何业务 API 响应：业务 API 的 4xx/5xx 仍由页面/场景原样判失败。
  for (let attempt = 0; attempt < 16; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
      if (attempt > 0) gotoEvents.push({ route: routePath, attempt: attempt + 1, event: 'recovered' })
      lastErr = null
      break
    } catch (e) {
      lastErr = e
      gotoEvents.push({
        route: routePath,
        attempt: attempt + 1,
        event: 'error',
        error: String(e && e.message ? e.message : e).split('\n')[0].slice(0, 200),
      })
      if (attempt < 15) await sleep(1500)
    }
  }
  if (lastErr) throw lastErr
  await page.waitForSelector('main.view', { timeout: 30000 }).catch(() => {})
  // 等应用挂载 window.__d2xPerf（installJankWatch 在 main.ts 启动早期执行）
  await page.waitForFunction(() => !!window.__d2xPerf, null, { timeout: 15000 }).catch(() => {})
}

async function waitForMeasure(page, name, timeout = 15000) {
  try {
    await page.waitForFunction(
      (n) => {
        const s = window.__d2xPerf && window.__d2xPerf.snapshot()
        return !!(s && Array.isArray(s.measures) && s.measures.some((m) => m.name === n))
      },
      name,
      { timeout },
    )
    return true
  } catch {
    return false
  }
}

async function safeClickHeading(page) {
  const selectors = ['#jobs-title', 'main.view h1', 'main.view h2', 'main.view .hero-title', 'main.view .page-head h1', 'main.view .page-head h2']
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first()
      if ((await loc.count()) > 0 && (await loc.isVisible())) {
        await loc.click({ timeout: 4000 })
        return sel
      }
    } catch {
      /* try next */
    }
  }
  try {
    const box = await page.locator('main.view').first().boundingBox()
    if (box) {
      await page.mouse.click(box.x + 10, box.y + 10)
      return 'main.view:corner'
    }
  } catch {
    /* ignore */
  }
  return null
}

async function waitForInp(page, timeoutMs = INP_TIMEOUT_MS) {
  try {
    await page.waitForFunction(
      () => {
        const s = window.__d2xPerf && window.__d2xPerf.snapshot()
        if (!s) return false
        return s.inp.available || s.inp.status === 'unavailable'
      },
      null,
      { timeout: timeoutMs },
    )
  } catch {
    /* 超时不抛：由判据记录 warning / failure */
  }
  try {
    return await page.evaluate(() => {
      const s = window.__d2xPerf && window.__d2xPerf.snapshot()
      return s ? { available: s.inp.available, status: s.inp.status, value: s.inp.value, rating: s.inp.rating } : null
    })
  } catch {
    return null
  }
}

async function waitEditorReady(page) {
  await page.waitForSelector('.jf--page .jf-card', { timeout: 30000 })
  await page.waitForFunction(
    () => {
      const r = document.querySelector('.jf--page')
      return r && r.getAttribute('data-saving') === '0' && ['loaded', 'error'].includes(r.getAttribute('data-deps-state') || '')
    },
    null,
    { timeout: 30000 },
  )
  await page.waitForTimeout(250)
}

// ---------------------------------------------------------------------------
// Mock 数据与路由（Doris 元数据 mock，参考 frontend_job_safety.mjs）
// ---------------------------------------------------------------------------

function makeMetadataMock() {
  const targetTables = Array.from({ length: 2500 }, (_, i) => ({
    schema: 'warehouses',
    name: `T_${String(i + 1).padStart(4, '0')}`,
    kind: 'TABLE',
    rows: 100 + i,
  }))
  const altTables = Array.from({ length: 120 }, (_, i) => ({
    schema: 'warehouses2',
    name: `U_${String(i + 1).padStart(4, '0')}`,
    kind: 'TABLE',
    rows: 10 + i,
  }))
  const reqs = { tables: [], schemas: [], columns: 0 }
  const fakeDoris = { id: 999, name: 'QA Doris 2', kind: 'doris', host: 'mock-doris', port: 9030, database: 'warehouses2', user: 'mock' }
  const attach = async (page, realConns) => {
    const conns = [...(Array.isArray(realConns) ? realConns : []), fakeDoris]
    await page.route('**/api/connections', async (route) => {
      if (route.request().method() !== 'GET') return route.continue()
      return route.fulfill({ json: conns })
    })
    await page.route(/\/api\/connections\/(\d+)\/schemas(\?|$)/, (route) => {
      const m = route.request().url().match(/connections\/(\d+)\/schemas(\?|$)/)
      const id = m ? Number(m[1]) : 0
      reqs.schemas.push(id)
      return route.fulfill({ json: id === 3 ? ['warehouses', 'ALT_DB'] : id === 999 ? ['warehouses2'] : ['SAPHANADB'] })
    })
    await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables(\?|$)/, async (route) => {
      const u = safeUrl(route.request().url())
      if (!u) return route.continue()
      const m = u.pathname.match(/connections\/(\d+)\/schemas\/([^/]+)\/tables$/)
      if (!m) return route.continue()
      const cid = Number(m[1])
      const schema = decodeURIComponent(m[2])
      const q = (u.searchParams.get('q') || '').trim().toUpperCase()
      const offset = Number(u.searchParams.get('offset') || 0)
      const limit = Number(u.searchParams.get('limit') || 30)
      reqs.tables.push({ cid, schema, q, offset, limit })
      const list = cid === 999 ? altTables : targetTables
      const hit = q ? list.filter((t) => t.name.toUpperCase().includes(q)) : list
      return route.fulfill({ json: { total: hit.length, items: hit.slice(offset, offset + limit) } })
    })
    await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables\/[^/]+\/columns$/, (route) => {
      reqs.columns += 1
      return route.fulfill({ json: [{ name: 'MANDT' }, { name: 'MATNR' }] })
    })
    await page.route('**/api/jobs/column-map', (route) =>
      route.fulfill({
        json: {
          columns: [
            { name: 'MANDT', source_type: 'NVARCHAR(3)', doris_type: 'VARCHAR(3)', nullable: false, key: true },
            { name: 'MATNR', source_type: 'NVARCHAR(18)', doris_type: 'VARCHAR(18)', nullable: false, key: true },
            { name: 'WERKS', source_type: 'NVARCHAR(4)', doris_type: 'VARCHAR(4)', nullable: true, key: false },
          ],
          key_columns: ['MANDT'],
        },
      }),
    )
  }
  return { attach, reqs, targetTables, altTables, fakeDoris }
}

function buildMockJobs(seedJobs, count = 2000) {
  const template = pickBaseCandidates(seedJobs)[0]
  if (!template) throw new Error('无法构造 mock 任务：QA 任务列表为空')
  const kinds = ['订单同步', '库存快照', '客户主数据', '财务对账']
  return Array.from({ length: count }, (_, i) => ({
    ...template,
    id: 900000 + i,
    name: `性能压测任务 ${String(i + 1).padStart(4, '0')} · ${kinds[i % kinds.length]}`,
    enabled: i % 3 !== 0,
    parent_id: null,
    tables: Array.isArray(template.tables) ? template.tables.slice(0, 1).map((t) => ({ ...t })) : [],
    created_at: new Date(Date.now() - i * 60000).toISOString(),
  }))
}

// ---------------------------------------------------------------------------
// 场景实现
// ---------------------------------------------------------------------------

const SCENARIOS = {
  'jobs-list': async (page, ctx, log) => {
    const mockJobs = buildMockJobs(ctx.seedJobs, 2000)
    await page.route(/\/api\/jobs(\?|$)/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue()
      return route.fulfill({ json: mockJobs })
    })
    await gotoPerf(page, '/jobs')
    await page.waitForSelector('main.view', { timeout: 30000 })
    const measureSeen = await waitForMeasure(page, 'd2x:jobs:list-load', 30000)
    await page.waitForTimeout(SETTLE_MS)
    const dom = await page.evaluate(() => {
      const list = document.querySelector('.jobs-list')
      const cards = document.querySelectorAll('.jobs-list > *, .jobs-list .jobs-row, .jobs-list article')
      return {
        list_present: !!list,
        first_level_items: list ? list.children.length : 0,
        candidate_rows: cards.length,
        doc_nodes: document.getElementsByTagName('*').length,
      }
    })
    const clicked = await safeClickHeading(page)
    return {
      data_source: {
        kind: 'mocked',
        mocked: ['GET /api/jobs → 2000 条合成任务（克隆真实 QA 任务形状，id 900000..901999）'],
        real: ['/api/chains', '/api/runs?limit=80', '/api/jobs/graph', '/api/connections'],
        note: '任务数据为 Mock；其余配套接口与页面代码为真实 QA',
      },
      mocked: true,
      interaction: { kind: 'click', target: clicked || 'none', note: '点击非交互标题触发 Event Timing 首次输入（INP）' },
      evidence: { mocked_job_count: mockJobs.length, measure_seen: measureSeen, dom },
      expectedMeasures: ['d2x:jobs:list-load', 'd2x:route:change'],
      expectedOk: ['d2x:jobs:list-load'],
    }
  },

  'tables-search': async (page, ctx) => {
    const temp = await ctx.createTempJob('tables')
    const mock = makeMetadataMock()
    await mock.attach(page, ctx.realConns)
    await gotoPerf(page, `/jobs/${temp.id}`)
    await waitEditorReady(page)
    const picker = page.locator('[data-target-picker] input.tt-input').first()
    await picker.waitFor({ state: 'visible', timeout: 20000 })
    await picker.scrollIntoViewIfNeeded().catch(() => {})
    await picker.click({ timeout: 5000 })
    await picker.fill('T_1800', { timeout: 5000 })
    const row = page.locator('[data-target-picker] .tt-row[data-table-name="T_1800"]').first()
    await row.waitFor({ state: 'visible', timeout: 15000 })
    await row.click({ timeout: 5000 })
    await page.waitForTimeout(500)
    // 切到「写入已有表」→ applyExisting → GET .../tables/T_1800/columns（列加载）
    let existingClicked = false
    const existingBtn = page.getByRole('button', { name: '写入已有表', exact: true }).first()
    if ((await existingBtn.count()) > 0) {
      try {
        await existingBtn.scrollIntoViewIfNeeded().catch(() => {})
        await existingBtn.click({ timeout: 5000 })
        existingClicked = true
      } catch {
        existingClicked = false
      }
    }
    const columnsSeen = await waitForMeasure(page, 'd2x:columns:load', 10000)
    await page.waitForTimeout(400)
    return {
      data_source: {
        kind: 'mixed',
        mocked: [
          'GET /api/connections → 真实连接 + mock Doris 999',
          'GET /api/connections/3/schemas → mock',
          'GET /api/connections/3/schemas/warehouses/tables → mock 2500 张',
          'GET .../tables/T_1800/columns → mock 列',
          'POST /api/jobs/column-map → mock 列映射',
        ],
        real: [`临时任务 #${temp.id} 由真实 QA API 创建（克隆自任务 #${temp.base_id}）`, 'GET /api/jobs/:id、依赖等真实 QA'],
        note: 'Doris 元数据为 Mock，不代表真实 Doris 集成结果；临时任务结束即删除',
      },
      mocked: true,
      tempJobId: temp.id,
      interaction: { kind: 'type+click', target: '目标表 picker → T_1800 → 写入已有表', note: '搜索/选表/切换模式交互' },
      evidence: {
        temp_job_id: temp.id,
        base_job_id: temp.base_id,
        target_connection: 3,
        mocked_table_count: 2500,
        tables_q_seen: mock.reqs.tables.some((r) => r.q === 'T_1800' && r.schema === 'warehouses'),
        columns_requests: mock.reqs.columns,
        columns_measure_seen: columnsSeen,
        existing_mode_clicked: existingClicked,
        tables_requests_total: mock.reqs.tables.length,
      },
      expectedMeasures: ['d2x:tables:search', 'd2x:columns:load'],
      expectedOk: ['d2x:tables:search', 'd2x:columns:load'],
    }
  },

  'target-switch': async (page, ctx) => {
    const temp = await ctx.createTempJob('switch')
    const mock = makeMetadataMock()
    await mock.attach(page, ctx.realConns)
    await gotoPerf(page, `/jobs/${temp.id}`)
    await waitEditorReady(page)
    await page.waitForSelector('[data-target-picker] input.tt-input', { state: 'visible', timeout: 20000 }).catch(() => {})
    const sel = page.locator('label.jf-f', { hasText: '目标连接（Doris）' }).locator('select').first()
    await sel.waitFor({ state: 'visible', timeout: 20000 })
    await sel.selectOption('999', { timeout: 8000 })
    // 等待切到 999 后的新库目标表搜索请求
    let switchSeen = false
    for (let i = 0; i < 25; i++) {
      await page.waitForTimeout(150)
      if (mock.reqs.tables.some((r) => r.cid === 999 && r.schema === 'warehouses2')) {
        switchSeen = true
        break
      }
    }
    await page.waitForTimeout(400)
    const clicked = await safeClickHeading(page)
    return {
      data_source: {
        kind: 'mixed',
        mocked: ['GET /api/connections → 真实连接 + mock Doris 999', 'GET .../connections/999/schemas/warehouses2/tables → mock 120 张', '列/列映射 mock'],
        real: [`临时任务 #${temp.id} 由真实 QA API 创建（克隆自任务 #${temp.base_id}）`, 'GET /api/jobs/:id、依赖等真实 QA'],
        note: '目标连接 999 与 Doris 元数据为 Mock，不代表真实 Doris 集成结果',
      },
      mocked: true,
      tempJobId: temp.id,
      interaction: { kind: 'select', target: '目标连接（Doris）→ QA Doris 2 (999)', note: '切连接后另点标题触发首次输入以取 INP' },
      evidence: {
        temp_job_id: temp.id,
        base_job_id: temp.base_id,
        switched_to_connection: 999,
        target_switch_999_seen: switchSeen,
        switched_tables_requests: mock.reqs.tables.filter((r) => r.cid === 999).slice(0, 4),
        heading_click: clicked,
        tables_requests_total: mock.reqs.tables.length,
      },
      expectedMeasures: ['d2x:tables:search'],
      expectedOk: [],
    }
  },

  'edit-save': async (page, ctx) => {
    const temp = await ctx.createTempJob('save')
    const mock = makeMetadataMock()
    await mock.attach(page, ctx.realConns)
    await gotoPerf(page, `/jobs/${temp.id}`)
    await waitEditorReady(page)
    const nameInput = page.locator('.jf--page input[placeholder*="VBAK"]').first()
    await nameInput.waitFor({ state: 'visible', timeout: 20000 })
    await nameInput.scrollIntoViewIfNeeded().catch(() => {})
    const newName = `qa_perf_saved_${Date.now().toString(36)}`
    await nameInput.fill(newName)
    await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-dirty') === '1', null, { timeout: 8000 }).catch(() => {})
    const saveBtn = page.locator('.jf--page [data-action="save"]').first()
    await saveBtn.scrollIntoViewIfNeeded().catch(() => {})
    await saveBtn.click({ timeout: 8000 })
    let navigated = false
    try {
      await page.waitForURL('**/jobs', { timeout: 30000 })
      navigated = true
    } catch {
      navigated = false
    }
    await page.waitForTimeout(600)
    let persisted = false
    let readBackName = null
    try {
      const after = await api('GET', `/api/jobs/${temp.id}`)
      readBackName = after && after.name ? String(after.name) : null
      persisted = readBackName === newName
    } catch {
      persisted = false
    }
    return {
      data_source: {
        kind: 'mixed',
        mocked: ['Doris 元数据接口（connections/schemas/tables/columns/column-map）mock，避免真实 Doris 不可达导致编辑器噪声'],
        real: [`临时任务 #${temp.id} 真实 POST 创建；改名后真实 PUT 保存；GET 回读验证；结束真实 DELETE`, `任务 #${temp.base_id} 仅作为形状模板`],
        note: '保存请求真实落库到临时任务，不修改种子任务；脚本结束时删除并验证 404',
      },
      mocked: true,
      tempJobId: temp.id,
      interaction: { kind: 'fill+click', target: '任务名输入 → 保存按钮', note: '编辑并保存（真实 PUT）' },
      evidence: {
        temp_job_id: temp.id,
        base_job_id: temp.base_id,
        saved_name: newName,
        persisted,
        read_back_name: readBackName,
        navigated_to_jobs: navigated,
        put_statuses: [...(ctx.log?.put_job_statuses || [])],
      },
      expectedMeasures: ['d2x:job:open', 'd2x:job:save'],
      expectedOk: ['d2x:job:open', 'd2x:job:save'],
    }
  },

  runs: async (page, ctx, log) => {
    const intervalMs = 2500
    await gotoPerf(page, '/runs', intervalMs)
    await page.waitForSelector('main.view', { timeout: 30000 })
    const querySeen = await waitForMeasure(page, 'd2x:runs:query', 20000)
    // 观察自动 interval 批量上报（perf-interval=2500）：最多等 5s
    let autoInterval = false
    for (let i = 0; i < 25; i++) {
      try {
        autoInterval = await page.evaluate(() => {
          const sent = Array.isArray(window.__perfDiagSent) ? window.__perfDiagSent : []
          return sent.some((d) => d && d.kind === 'perf-summary' && d.reason === 'interval')
        })
      } catch {
        autoInterval = false
      }
      if (autoInterval) break
      await page.waitForTimeout(200)
    }
    await page.waitForTimeout(SETTLE_MS)
    const clicked = await safeClickHeading(page)
    const runsApis = log.api_responses.filter((r) => r.path.startsWith('/api/runs'))
    return {
      data_source: {
        kind: 'real',
        mocked: [],
        real: ['/api/runs（真实 QA 运行记录）', '/api/runs/all（真实 QA 历史视图）', '页面与性能采集均为真实构建'],
        note: '真实 QA 运行数据；最近运行记录可能包含其他测试产生的数据，本脚本不写运行记录',
      },
      mocked: false,
      interaction: { kind: 'click', target: clicked || 'none', note: '点击非交互标题触发 Event Timing 首次输入（INP）' },
      evidence: {
        runs_query_measure_seen: querySeen,
        auto_interval_observed: autoInterval,
        runs_api_responses: runsApis.slice(0, 10),
      },
      expectedMeasures: ['d2x:runs:query'],
      expectedOk: ['d2x:runs:query'],
      expectAutoInterval: true,
      intervalMs,
    }
  },
}

// ---------------------------------------------------------------------------
// 快照压缩 / 判据
// ---------------------------------------------------------------------------

function compactMeasure(m) {
  return {
    name: m.name,
    duration_ms: round(m.duration),
    kind: m.kind,
    ok: !!m.ok,
    route: m.route,
    meta: m.meta || {},
  }
}

function compactLoafSample(s) {
  const longest = (s.scripts && Array.isArray(s.scripts.longest) ? s.scripts.longest : []).slice(0, 2)
  return {
    start_time_ms: s.startTime,
    duration_ms: s.duration,
    blocking_ms: s.blockingDuration,
    render_start_ms: s.renderStart,
    style_layout_start_ms: s.styleAndLayoutStart,
    scripts: {
      count: s.scripts ? s.scripts.count : 0,
      total_ms: s.scripts ? s.scripts.totalDuration : 0,
      max_ms: s.scripts ? s.scripts.maxDuration : 0,
      by_invoker_type: s.scripts ? s.scripts.byInvokerType : {},
      longest: longest.map((x) => ({
        duration_ms: x.duration,
        invoker_type: x.invokerType,
        source_function: x.sourceFunctionName,
        source_url: x.sourceURL,
      })),
    },
  }
}

function compactSnapshot(snap) {
  const marks = Array.isArray(snap.marks) ? snap.marks : []
  const markCounts = {}
  for (const m of marks) markCounts[m.name] = (markCounts[m.name] || 0) + 1
  const lt = snap.longTasks || {}
  const loaf = snap.loaf || {}
  const inp = snap.inp || {}
  const res = snap.resources || {}
  const mem = snap.memory || {}
  const fg = snap.frameGaps || {}
  return {
    schema: snap.schema,
    enabled: snap.enabled,
    route: snap.route,
    supported: snap.supported,
    config: snap.config,
    sampling: snap.sampling,
    marks: { total: marks.length, counts: markCounts },
    measures: (snap.measures || []).map(compactMeasure),
    longTasks: {
      supported: lt.supported,
      available: lt.available,
      count: lt.count,
      max_ms: lt.maxMs,
      total_ms: lt.totalMs,
      threshold_ms: lt.thresholdMs,
      over50: lt.over50,
      samples_count: lt.sampleCount,
      samples: (lt.samples || []).slice(0, 3).map((s) => ({
        start_time_ms: s.startTime,
        duration_ms: s.duration,
        name: s.name,
        container_type: s.containerType,
        route: s.route,
      })),
    },
    loaf: {
      supported: loaf.supported,
      available: loaf.available,
      count: loaf.count,
      max_ms: loaf.maxMs,
      total_ms: loaf.totalMs,
      blocking_max_ms: loaf.blockingMaxMs,
      blocking_total_ms: loaf.blockingTotalMs,
      script_total_ms: loaf.scriptTotalMs,
      samples_count: loaf.sampleCount,
      samples: (loaf.samples || []).slice(0, 3).map(compactLoafSample),
    },
    inp: {
      supported: inp.supported,
      available: inp.available,
      status: inp.status,
      value_ms: inp.value,
      rating: inp.rating,
      input_delay_ms: inp.inputDelay,
      processing_ms: inp.processingDuration,
      presentation_ms: inp.presentationDelay,
      interaction_type: inp.interactionType,
      load_state: inp.loadState,
      report_count: inp.reportCount,
    },
    frameGaps: {
      supported: fg.supported,
      available: fg.available,
      count: fg.count,
      max_ms: fg.maxMs,
      severe_count: fg.severeCount,
      by_kind: fg.byKind,
    },
    resources: {
      supported: res.supported,
      available: res.available,
      count: res.count,
      transfer_size: res.transferSize,
      encoded_body_size: res.encodedBodySize,
      decoded_body_size: res.decodedBodySize,
      duration_total_ms: res.durationTotalMs,
      duration_max_ms: res.durationMaxMs,
      by_kind: res.byKind || [],
      by_initiator_type: res.byInitiatorType || [],
      slowest: (res.slowest || []).slice(0, 5).map((x) => ({
        url: x.url,
        initiator_type: x.initiatorType,
        kind: x.kind,
        duration_ms: x.duration,
        transfer_size: x.transferSize,
      })),
    },
    memory: {
      supported: mem.supported,
      available: mem.available,
      status: mem.status,
      used_js_heap_size: mem.usedJSHeapSize,
      total_js_heap_size: mem.totalJSHeapSize,
      js_heap_size_limit: mem.jsHeapSizeLimit,
      used_mb: mem.usedMB,
      total_mb: mem.totalMB,
      limit_mb: mem.limitMB,
      at: mem.at,
    },
    reporting: snap.reporting,
    counters: snap.counters,
  }
}

function evaluateScenario(result) {
  const failures = []
  const warnings = []
  const fail = (id, message) => failures.push({ id, message })
  const warn = (id, message) => warnings.push({ id, message })
  const snap = result.snapshot
  const expected = result.expected || {}
  const ev = result.evidence || {}

  if (result.error) fail('SCENARIO-ERROR', `场景执行异常：${result.error}`)

  if (!snap) {
    fail('SNAPSHOT-MISSING', 'window.__d2xPerf.snapshot() 不可用')
  } else {
    // 1) instrumentation / 采样
    if (snap.enabled !== true) fail('PERF-DISABLED', 'window.__d2xPerf 未启用（?perf=1 未生效）')
    if (snap.config && snap.config.sampleRate !== 1) fail('PERF-SAMPLE', `sampleRate=${snap.config && snap.config.sampleRate}，期望 1`)
    if (snap.sampling && snap.sampling.sessionSampled !== true) fail('PERF-SESSION', '当前会话未被采样')
    const sup = snap.supported || {}
    for (const key of ['performance', 'performanceObserver', 'longtask', 'longAnimationFrame', 'eventTiming', 'resourceTiming']) {
      if (sup[key] !== true) fail('INSTRUMENTATION-MISSING', `Performance API 支持缺失：${key}`)
    }
    if (sup.memory) {
      if (!snap.memory.available || typeof snap.memory.used_mb !== 'number' || !(snap.memory.used_mb > 0)) {
        fail('MEMORY-UNEXPECTED-UNAVAILABLE', 'performance.memory 受支持但快照未给出有效的 used_mb')
      }
    } else if (snap.memory.available !== false || snap.memory.used_js_heap_size !== null || snap.memory.used_mb !== null) {
      fail('MEMORY-FABRICATED', 'performance.memory 不受支持时 memory 字段必须为 unavailable/null，不能伪造 0')
    }
    if (snap.resources.available !== true) fail('RESOURCES-UNAVAILABLE', 'resources 快照不可用')
    else if (!(snap.resources.count > 0)) fail('RESOURCES-EMPTY', 'resources 快照没有捕获到任何资源条目')
    if (snap.marks.total < 2) fail('MARKS-MISSING', `无足够 Performance marks（total=${snap.marks.total}）`)
    if (!Array.isArray(snap.measures) || snap.measures.length < 1) fail('MEASURES-MISSING', '没有任何 measure 记录')

    // 2) 关键操作 measures
    const measures = Array.isArray(snap.measures) ? snap.measures : []
    const expectMeasures = expected.expectMeasures || []
    const expectOk = expected.expectOk || []
    for (const name of expectMeasures) {
      const hits = measures.filter((m) => m.name === name)
      if (!hits.length) fail('MEASURE-MISSING', `缺少关键操作 measure：${name}`)
      else if (expectOk.includes(name) && !hits.some((m) => m.ok)) fail('MEASURE-NOT-OK', `关键操作 ${name} 没有 ok=true 的样本`)
    }

    // 3) INP（web-vitals；可用才做阈值比较；标准 200/500 是 warning，实验室回归上限才 hard fail）
    const inp = snap.inp || {}
    if (!inp.supported) {
      fail('INP-UNSUPPORTED', 'INP/Event Timing 不受支持（本环境应为 Chromium/Edge）')
    } else if (inp.status === 'unavailable') {
      fail('INP-UNAVAILABLE', 'INP instrumentation 状态为 unavailable')
    } else if (inp.available && typeof inp.value_ms === 'number') {
      if (inp.value_ms > INP_GOOD_MS) warn('INP-ABOVE-GOOD', `INP ${inp.value_ms}ms > ${INP_GOOD_MS}ms 良好目标（rating=${inp.rating}）`)
      if (inp.value_ms > INP_POOR_MS) warn('INP-POOR', `INP ${inp.value_ms}ms > ${INP_POOR_MS}ms 较差阈值（rating=${inp.rating}）`)
      if (inp.value_ms > LAB_INP_REGRESSION_CEILING_MS) {
        fail('INP-REGRESSION', `INP ${inp.value_ms}ms 超过实验室回归上限 ${LAB_INP_REGRESSION_CEILING_MS}ms`)
      }
    } else {
      warn('INP-NO-REPORT', `交互后 INP 仍为 no-interaction（status=${inp.status}）；不伪造 0，按缺失仅告警`)
    }

    // 4) 长任务 / LoAF：仅诊断与 warning，不因单次噪声 hard fail
    const lt = snap.longTasks || {}
    if (lt.available !== true) fail('LONG-TASK-UNAVAILABLE', 'longtask 采集不可用')
    else if (lt.count > 0) {
      warn('LONG-TASK-DIAG', `观测到 ${lt.count} 个 ≥${LONG_TASK_MS}ms 长任务，max=${lt.max_ms}ms（诊断项，非硬失败）`)
      if (lt.max_ms > 1000) warn('LONG-TASK-SEVERE', `最长长任务 ${lt.max_ms}ms > 1000ms（实验室环境噪声/主线程阻塞诊断）`)
    }
    const loaf = snap.loaf || {}
    if (loaf.available !== true) fail('LOAF-UNAVAILABLE', 'long-animation-frame 采集不可用')
    else if (loaf.count > 0) {
      warn('LOAF-DIAG', `观测到 ${loaf.count} 个 LoAF，max=${loaf.max_ms}ms，blockingMax=${loaf.blocking_max_ms}ms（诊断项）`)
    }

    // 5) 上报：批量、序号、200、不逐任务刷屏
    const diags = result.diag_requests || []
    const summaries = diags.filter((d) => d.kind === 'perf-summary')
    const legacy = diags.filter((d) => d.kind !== 'perf-summary')
    if (!summaries.length) fail('DIAG-NO-SUMMARY', '未观测到 perf-summary 批量上报（POST /api/diag/jank）')
    const badStatus = diags.filter((d) => d.status !== 200)
    if (badStatus.length) {
      fail('DIAG-HTTP', `POST /api/diag/jank 出现非 200 响应：${badStatus.map((d) => `${d.kind || '?'}=${d.status}`).join(', ')}`)
    }
    const intervalMs = Number(result.interval_ms) > 0 ? Number(result.interval_ms) : 60000
    const maxSummaries = Math.ceil((result.duration_ms || 0) / Math.max(1000, intervalMs)) + 3
    if (summaries.length > maxSummaries) {
      fail('DIAG-SPAM', `单场景 perf-summary 上报 ${summaries.length} 次（> 期望上限 ${maxSummaries}，interval=${intervalMs}ms），疑似逐任务刷屏`)
    }
    if (!result.flush_returned) warn('FLUSH-FALSE', 'window.__d2xPerf.flush("manual") 返回 false（无待上报增量或未采样）')

    // 6) 页面异常
    if (result.page_errors && result.page_errors.length) {
      fail('PAGE-ERROR', `页面运行时异常 ${result.page_errors.length} 条：${result.page_errors[0].slice(0, 180)}`)
    }
  }

  // 7) 场景特有证据
  switch (result.id) {
    case 'tables-search':
      if (!ev.tables_q_seen) fail('TABLES-Q-NOT-OBSERVED', '未观测到目标表搜索请求 q=T_1800（mock 层）')
      if (!(ev.columns_requests >= 1)) fail('COLUMNS-REQUEST-MISSING', '未观测到目标列加载请求（GET .../tables/:table/columns）')
      if (ev.columns_measure_seen === false) fail('COLUMNS-MEASURE-MISSING', '未观测到 d2x:columns:load measure')
      break
    case 'target-switch':
      if (!ev.target_switch_999_seen) fail('TARGET-SWITCH-NOT-OBSERVED', '切换目标连接到 999 后未观测到 warehouses2 表搜索请求')
      break
    case 'edit-save':
      if (ev.persisted !== true) fail('SAVE-NOT-PERSISTED', `保存后回读名称不一致（read_back=${ev.read_back_name || 'null'}）`)
      if (ev.navigated_to_jobs !== true) warn('SAVE-NO-NAV', '保存后未在超时内跳转到 /jobs（可能仍停留在错误态）')
      if (!(ev.put_statuses || []).includes(200)) warn('SAVE-PUT-STATUS', `未捕获 PUT /api/jobs/:id 200（${JSON.stringify(ev.put_statuses || [])}）`)
      break
    case 'runs':
      if (expected.expectAutoInterval && ev.auto_interval_observed !== true) {
        warn('AUTO-INTERVAL-NOT-OBSERVED', '未在 4s 内观测到 interval 自动批量上报（可能页面加载/调度偏慢；手动 flush 已验证批量）')
      }
      break
    default:
      break
  }

  // 8) 临时任务清理
  if (Array.isArray(result.cleanup) && result.cleanup.length) {
    for (const c of result.cleanup) {
      if (!c.verified_gone) fail('TEMP-JOB-LEFTOVER', `临时任务 #${c.id} 删除后仍可读取（get=${c.get_status}，delete_error=${c.delete_error || 'none'}）`)
    }
  }

  result.failures = failures
  result.warnings = warnings
  result.ok = failures.length === 0
  return result
}

// ---------------------------------------------------------------------------
// 运行一个场景
// ---------------------------------------------------------------------------

// 注入到页面早期执行：只观察 navigator.sendBeacon 送往 /api/diag/jank 的 payload 元数据，
// 用于在 Playwright 取不到 sendBeacon Blob body 时仍能验证 perf-summary 的 kind/seq/reason。
// 不改 payload、不阻塞发送；保留原文到 window.__perfDiagSent（测试结束后页面关闭即丢弃）。
function diagCaptureInitScript() {
  try {
    window.__perfDiagSent = []
    const orig = navigator.sendBeacon.bind(navigator)
    navigator.sendBeacon = function (url, data) {
      try {
        if (String(url).indexOf('/api/diag/jank') >= 0 && data && typeof data.text === 'function') {
          data
            .text()
            .then((text) => {
              try {
                const j = JSON.parse(text)
                window.__perfDiagSent.push({
                  schema: j && typeof j.schema === 'string' ? j.schema : null,
                  kind: j && typeof j.kind === 'string' ? j.kind : null,
                  seq: j && typeof j.seq === 'number' ? j.seq : null,
                  reason: j && typeof j.reason === 'string' ? j.reason : null,
                  bytes: typeof text === 'string' ? text.length : null,
                  long_tasks_count: j && j.long_tasks && typeof j.long_tasks.count === 'number' ? j.long_tasks.count : null,
                  measures_in_batch: j && Array.isArray(j.measures) ? j.measures.length : null,
                  sample_rate: j && j.sample && typeof j.sample.rate === 'number' ? j.sample.rate : null,
                })
              } catch {
                window.__perfDiagSent.push({ error: 'parse-failed', kind: null })
              }
            })
            .catch(() => {})
        }
      } catch {
        /* 观察失败不影响真实发送 */
      }
      return orig(url, data)
    }
  } catch {
    /* ignore */
  }
}

function mergeDiagRequests(sent, net) {
  const out = []
  const netList = Array.isArray(net) ? net : []
  if (Array.isArray(sent) && sent.length) {
    sent.forEach((s, i) => {
      out.push({ ...s, status: netList[i] ? netList[i].status : null })
    })
    for (let i = sent.length; i < netList.length; i++) out.push({ ...netList[i] })
  } else {
    for (const n of netList) out.push({ ...n })
  }
  return out
}

async function runOne(browser, modeInfo, viewport, scenarioId, ctx, seedJobs) {
  const started = Date.now()
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    locale: 'zh-CN',
    colorScheme: 'light',
    deviceScaleFactor: 1,
  })
  await context.addInitScript(diagCaptureInitScript).catch(() => {})
  const page = await context.newPage()
  const log = attachObservers(page)
  const createdIds = new Set()
  const runCtx = {
    seedJobs,
    realConns: ctx.realConns,
    log,
    createTempJob: async (tag) => {
      const t = await createTempJob(seedJobs, tag)
      createdIds.add(t.id)
      return t
    },
  }
  const result = {
    id: scenarioId,
    title: SCENARIO_TITLES[scenarioId] || scenarioId,
    mode: modeInfo.mode,
    mode_label: modeInfo.label,
    rendering: modeInfo.rendering,
    gpu_verified: modeInfo.gpu_verified,
    viewport: viewport.name,
    viewport_kind: viewport.label,
    viewport_px: { width: viewport.width, height: viewport.height },
    started_at: new Date(started).toISOString(),
    duration_ms: null,
    data_source: null,
    mocked: null,
    interaction: null,
    evidence: null,
    snapshot: null,
    diag_requests: [],
    flush_returned: false,
    page_errors: [],
    console_errors: [],
    api_responses: [],
    cleanup: [],
    expected: null,
    failures: [],
    warnings: [],
    ok: false,
  }

  try {
    const scenario = SCENARIOS[scenarioId]
    const out = await scenario(page, runCtx, log)
    result.data_source = out.data_source
    result.mocked = out.mocked
    result.interaction = out.interaction
    result.interval_ms = out.intervalMs || 60000
    result.expected = {
      expectMeasures: out.expectedMeasures || [],
      expectOk: out.expectedOk || [],
      expectAutoInterval: !!out.expectAutoInterval,
      intervalMs: result.interval_ms,
    }

    // 交互后等 INP（可用或明确 unsupported）；未给值时由判据记录 warning
    const inpState = await waitForInp(page, INP_TIMEOUT_MS)
    if (inpState) result.evidence_inp_observed = inpState

    // 手动 flush 一次，验证批量上报 + 200
    let gotResponse = false
    const respPromise = page
      .waitForResponse(
        (r) => {
          const u = safeUrl(r.url())
          return !!u && u.pathname === '/api/diag/jank' && r.request().method() === 'POST'
        },
        { timeout: 6000 },
      )
      .then(() => {
        gotResponse = true
        return true
      })
      .catch(() => false)
    let flushReturned = false
    try {
      flushReturned = await page.evaluate(() => {
        try {
          return !!(window.__d2xPerf && window.__d2xPerf.flush('manual'))
        } catch {
          return false
        }
      })
    } catch {
      flushReturned = false
    }
    if (flushReturned) await respPromise
    else await Promise.race([respPromise, sleep(300)])
    await page.waitForTimeout(300)
    result.flush_returned = !!flushReturned
    result.flush_response_seen = !!gotResponse

    // 再取一次最终快照（flush 后 reporting 已更新；INP 可能又更新）
    let snap = null
    try {
      snap = await page.evaluate(() => {
        try {
          return window.__d2xPerf ? window.__d2xPerf.snapshot() : null
        } catch {
          return null
        }
      })
    } catch {
      snap = null
    }
    result.snapshot = snap ? compactSnapshot(snap) : null
    result.evidence = { ...(out.evidence || {}) }
    if (inpState) result.evidence.scene_inp_observed = inpState
    await page.waitForTimeout(250)
    try {
      result._sentDiag = await page.evaluate(() => (Array.isArray(window.__perfDiagSent) ? window.__perfDiagSent.slice() : []))
    } catch {
      result._sentDiag = []
    }
  } catch (e) {
    result.error = String(e && e.stack ? e.stack : e).slice(0, 800)
  } finally {
    // 关闭页面之前清洗：删除本场景创建的所有临时任务并验证 404
    for (const id of [...createdIds]) {
      try {
        result.cleanup.push(await deleteTempJob(id))
      } catch {
        result.cleanup.push({ id, delete_error: 'cleanup exception', get_status: null, verified_gone: false })
      }
    }
    if (result.evidence) {
      if (result.cleanup.length) result.evidence.cleanup = result.cleanup
      if (runCtx.log) result.evidence.put_statuses = [...(runCtx.log.put_job_statuses || [])]
    }
    finalizeLog(log)
    result.diag_requests = mergeDiagRequests(result._sentDiag, log.diag_requests)
    delete result._sentDiag
    result.page_errors = [...log.page_errors]
    result.console_errors = [...log.console_errors].slice(0, 8)
    result.console_error_count = log.console_errors.length
    result.api_responses = [...log.api_responses]
    result.duration_ms = Date.now() - started
    await context.close().catch(() => {})
  }
  return evaluateScenario(result)
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

function aggregateMetrics(scenarios) {
  const inpValues = []
  const ltRuns = []
  const loafRuns = []
  const memRuns = []
  const resRuns = []
  const measureStats = new Map()

  for (const s of scenarios) {
    const snap = s.snapshot
    if (!snap) continue
    if (snap.inp && snap.inp.available && typeof snap.inp.value_ms === 'number') {
      inpValues.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, value_ms: snap.inp.value_ms, rating: snap.inp.rating, input_delay_ms: snap.inp.input_delay_ms, processing_ms: snap.inp.processing_ms, presentation_ms: snap.inp.presentation_ms })
    }
    if (snap.longTasks && snap.longTasks.available) {
      ltRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, count: snap.longTasks.count, max_ms: snap.longTasks.max_ms, total_ms: snap.longTasks.total_ms })
    }
    if (snap.loaf && snap.loaf.available) {
      loafRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, count: snap.loaf.count, max_ms: snap.loaf.max_ms, blocking_max_ms: snap.loaf.blocking_max_ms, blocking_total_ms: snap.loaf.blocking_total_ms })
    }
    if (snap.memory) {
      memRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, available: snap.memory.available, used_mb: snap.memory.used_mb, total_mb: snap.memory.total_mb, limit_mb: snap.memory.limit_mb })
    }
    if (snap.resources && snap.resources.available) {
      resRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, count: snap.resources.count, transfer_size: snap.resources.transfer_size, encoded_body_size: snap.resources.encoded_body_size, decoded_body_size: snap.resources.decoded_body_size, duration_max_ms: snap.resources.duration_max_ms })
    }
    for (const m of snap.measures || []) {
      const key = m.name
      if (!measureStats.has(key)) measureStats.set(key, { name: key, samples: [], ok: 0, failed: 0, routes: new Set() })
      const st = measureStats.get(key)
      st.samples.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, duration_ms: m.duration_ms, ok: m.ok, endpoint: (m.meta && m.meta.endpoint) || null, method: (m.meta && m.meta.method) || null, status: (m.meta && m.meta.status) ?? null })
      if (m.ok) st.ok += 1
      else st.failed += 1
      if (m.route) st.routes.add(m.route)
    }
  }

  const nums = (arr) => arr.filter((x) => typeof x === 'number' && Number.isFinite(x))
  const median = (arr) => {
    const a = nums(arr).sort((x, y) => x - y)
    if (!a.length) return null
    const mid = Math.floor(a.length / 2)
    return round(a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2)
  }
  const stat = (arr) => {
    const a = nums(arr)
    if (!a.length) return { count: 0, min_ms: null, median_ms: null, max_ms: null, avg_ms: null }
    return { count: a.length, min_ms: round(Math.min(...a)), median_ms: median(a), max_ms: round(Math.max(...a)), avg_ms: round(a.reduce((s, x) => s + x, 0) / a.length) }
  }

  const operations = {}
  for (const [name, st] of [...measureStats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const s = stat(st.samples.map((x) => x.duration_ms))
    operations[name] = {
      samples: st.samples.length,
      ok: st.ok,
      failed: st.failed,
      ...s,
      routes: [...st.routes],
      sample_durations_ms: st.samples.slice(0, 12),
    }
  }

  const inpStat = stat(inpValues.map((x) => x.value_ms))
  return {
    inp: {
      available_runs: inpValues.length,
      ...inpStat,
      over_good_target_200: inpValues.filter((x) => x.value_ms > INP_GOOD_MS).length,
      over_poor_500: inpValues.filter((x) => x.value_ms > INP_POOR_MS).length,
      ratings: inpValues.reduce((acc, x) => {
        acc[x.rating || 'unknown'] = (acc[x.rating || 'unknown'] || 0) + 1
        return acc
      }, {}),
      values: inpValues,
      component_medians_ms: {
        input_delay: median(inpValues.map((x) => x.input_delay_ms)),
        processing: median(inpValues.map((x) => x.processing_ms)),
        presentation: median(inpValues.map((x) => x.presentation_ms)),
      },
    },
    long_tasks: {
      runs_with_data: ltRuns.length,
      runs_with_tasks: ltRuns.filter((x) => x.count > 0).length,
      total_count: ltRuns.reduce((n, x) => n + (x.count || 0), 0),
      max_of_max_ms: ltRuns.length ? round(Math.max(...ltRuns.map((x) => x.max_ms || 0))) : null,
      by_run: ltRuns,
    },
    loaf: {
      runs_with_data: loafRuns.length,
      runs_with_loaf: loafRuns.filter((x) => x.count > 0).length,
      total_count: loafRuns.reduce((n, x) => n + (x.count || 0), 0),
      max_of_max_ms: loafRuns.length ? round(Math.max(...loafRuns.map((x) => x.max_ms || 0))) : null,
      max_blocking_ms: loafRuns.length ? round(Math.max(...loafRuns.map((x) => x.blocking_max_ms || 0))) : null,
      by_run: loafRuns,
    },
    resources: {
      runs: resRuns.length,
      count_min: resRuns.length ? Math.min(...resRuns.map((x) => x.count)) : null,
      count_max: resRuns.length ? Math.max(...resRuns.map((x) => x.count)) : null,
      transfer_size_total_max: resRuns.length ? Math.max(...resRuns.map((x) => x.transfer_size || 0)) : null,
      by_run: resRuns,
    },
    memory: { runs: memRuns.length, available_runs: memRuns.filter((x) => x.available).length, used_mb_min: memRuns.length ? Math.min(...memRuns.filter((x) => x.available).map((x) => x.used_mb)) : null, used_mb_max: memRuns.length ? Math.max(...memRuns.filter((x) => x.available).map((x) => x.used_mb)) : null, by_run: memRuns },
    operations,
  }
}

function buildThresholds() {
  return {
    standard_reference: {
      inp_good_ms: INP_GOOD_MS,
      inp_needs_improvement_ms: INP_POOR_MS,
      long_task_threshold_ms: LONG_TASK_MS,
      loaf_threshold_ms: LOAF_MS,
      source: 'Core Web Vitals / web.dev 标准参考值（INP good ≤200ms、poor >500ms；长任务 ≥50ms 纳入诊断）',
    },
    lab_inp_regression_ceiling_ms: LAB_INP_REGRESSION_CEILING_MS,
    hard_fails: [
      'window.__d2xPerf.snapshot() 不可用 / ?perf=1 未生效 / sampleRate≠1 / 会话未采样',
      'Performance API 支持缺失：performance、performanceObserver、longtask、longAnimationFrame、eventTiming、resourceTiming',
      '长任务 / LoAF / INP instrumentation 状态为 unavailable',
      '关键操作 measure 缺失或指定 ok 的 measure 没有 ok=true 样本',
      'resources 不可用或 count=0；marks 总数 <2 或没有任何 measures',
      '内存字段一致性：performance.memory 受支持时 used_mb 必须 >0；不受支持时必须 available=false 且字段为 null（禁止伪造 0）',
      'perf-summary 批量上报缺失；POST /api/diag/jank 任一响应非 200；单场景 perf-summary >3 次（疑似逐任务刷屏）',
      '页面运行时 pageerror；场景专属证据缺失（tables q 搜索 / columns 请求 / 切换 999 请求 / 保存回读一致 / 临时任务删除后 404）',
      `INP 可用但 > ${LAB_INP_REGRESSION_CEILING_MS}ms（实验室回归上限；标准 200/500 仅 warning）`,
    ],
    warnings: [
      `INP > ${INP_GOOD_MS}ms：warning INP-ABOVE-GOOD（良好目标参考）`,
      `INP > ${INP_POOR_MS}ms：warning INP-POOR（较差阈值参考）`,
      '交互后 INP 仍为 no-interaction：warning INP-NO-REPORT（不伪造 0）',
      '任何 ≥50ms 长任务：warning LONG-TASK-DIAG（仅诊断/基线，不因单次噪声 hard fail）',
      '任何 LoAF：warning LOAF-DIAG（仅诊断/基线）',
      '自动 interval 批量未在观察窗出现、flush 返回 false、保存未在超时内跳转、PUT 状态未捕获：warning',
    ],
    why_not_real_user_p75:
      '本脚本是单机 headless 实验室单次采样：每个场景一个新的 context/page，执行一次合成交互，读取页面生命周期内 web-vitals onINP 的当前 p98-longest 交互值，不是真实用户 28 天 P75；机器可能与并行构建/审计共享，存在明显噪声。200/500ms 仅作为标准参考打印 warning；hard fail 只用于 instrumentation/关键 marks 缺失、上报非 200、临时数据泄漏与极端回归（INP > 2500ms）。真实用户 P75 需在 RUM/埋点数据中统计。',
    visual_metrics_not_used_as_perf_evidence:
      'frontend_visual_metrics.mjs 的对比度/触控面积/溢出/截图与本报告的 Long Tasks/LoAF/INP/FPS 无关；overflow=0 不是 FPS 证据。',
  }
}

function buildLimitations(modeInfos) {
  const gpuNotes = modeInfos.map(
    (m) => `${m.mode}: gpu_requested=${m.gpu_requested}, gpu_verified=${m.gpu_verified}, rendering=${m.rendering}, WebGL renderer=${m.webgl_renderer || 'null'}`,
  )
  return [
    '实验室数据（headless Edge/Chromium，单次运行）≠ 真实用户 P75 / 现场长稳数据；场景为合成交互，非真实用户旅程分布。',
    '机器可能与其他 agent 的构建/Playwright 审计并行，长任务/INP 存在噪声；长任务与 LoAF 仅诊断，不因单次噪声 hard fail。',
    'GPU 模式仅尝试 --enable-gpu --use-angle=d3d11 / --ignore-gpu-blocklist；headless 下未取得真实硬件 GPU：' + gpuNotes.join('；') + '。chrome://gpu 在 headless 自动化中不可访问，未读取。不得将本结果声称为真实 GPU 完成。',
    '移动视口 390×844 仅为视口/DPR 模拟（deviceScaleFactor=1），不是真实触屏/软键盘/移动 CPU 验证。',
    'Doris 元数据（2500 张目标表、120 张备用表、mock 连接 999、列/列映射）为 Mock；不是真实 Doris 集成/延迟结果。大型任务列表的 2000 条任务为 Mock（克隆 QA 任务形状）。edit-save 的临时任务与保存为真实 QA 写操作并已清理。',
    '运行记录为真实 QA 数据（种子/历史），不写运行记录；可能与并行测试产生的数据混合。',
    ' INP 使用 web-vitals@6.2.3 onINP（web-vitals/attribution，reportAllChanges=true）读取当前 INP；不保存交互目标选择器，只保留数值拆分。无交互时 available=false/value=null（不伪造 0）。',
    '资源统计来自 Resource Timing（performance.getEntriesByType("resource")）；默认 timing buffer 可能截断极端资源量；跨域/缓存条目的 transferSize 可能为 0，属浏览器真实值。',
    'JS Heap 来自 Chromium 非标准 performance.memory，值经量化且受 GC 时机影响；仅快照，不构成内存泄漏证明。非 Chromium 不支持时 available=false/null。',
    '关键操作时长是 fetch 包装器测得的请求往返（响应头到达）与路由切换 mark/measure；不是完整端到端用户感知时延（不含 JSON 解析、Vue 渲染与绘制）。',
    'rAF/timer gap 旧探针保留：>50ms 记入诊断，>600ms 才按旧格式（kind/gap_ms/route/...）上报；legacy 事件不计入 perf-summary 数，但会被记录在 diag_requests 中。',
    'AUTH=off 的 QA（18877）下诊断 POST 期望 200；若在 AUTH=on 未登录阶段运行，既有 auth-flow-unauth-diag-401 allowlist 可覆盖 401，但本脚本的 DIAG-HTTP 会将其判为失败，应在 AUTH=off 的 QA 上运行。',
    '本报告与 visual metrics 完全分开：不读取 frontend-visual-metrics-final.json，不把对比度/触控/溢出/截图当 FPS/INP 证据，也不修改 frontend_visual_metrics.mjs。',
  ]
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function probeGpuEnvironment(browser) {
  const page = await browser.newPage()
  try {
    await page.goto('about:blank', { timeout: 15000 })
    return await page.evaluate(() => {
      let renderer = null
      let vendor = null
      try {
        const canvas = document.createElement('canvas')
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
        if (gl) {
          const ext = gl.getExtension('WEBGL_debug_renderer_info')
          renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
          vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)
        }
      } catch {
        renderer = null
      }
      return {
        user_agent: navigator.userAgent,
        hardware_concurrency: navigator.hardwareConcurrency || null,
        navigator_gpu_present: typeof navigator !== 'undefined' && 'gpu' in navigator,
        webgl_renderer: renderer ? String(renderer) : null,
        webgl_vendor: vendor ? String(vendor) : null,
        device_memory_gb: typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : null,
      }
    })
  } catch {
    return { user_agent: null, hardware_concurrency: null, navigator_gpu_present: false, webgl_renderer: null, webgl_vendor: null, device_memory_gb: null }
  } finally {
    await page.close().catch(() => {})
  }
}

async function main() {
  const sourceStart = collectSourceState({ exclude: [OUT] })
  const startedAt = new Date().toISOString()
  let baseReport = null
  if (MERGE_PATH) {
    try {
      baseReport = JSON.parse(readFileSync(MERGE_PATH, 'utf8'))
    } catch (e) {
      console.error(`--merge 读取失败（${MERGE_PATH}）：${String(e && e.message ? e.message : e)}`)
      process.exit(2)
    }
  }
  const { pw, version: pwVersion } = loadPlaywright()
  const launched = await pw.chromium.launch({
    headless: true,
    executablePath: existsSync(EDGE) ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1'],
  })
  let browserVersion = null
  try {
    browserVersion = launched.version()
  } catch {
    /* optional */
  }
  await launched.close().catch(() => {})

  const report = {
    audit_schema: 'data2x.frontend-performance/v1',
    generatedAt: startedAt,
    started_at: startedAt,
    base: BASE,
    requested_mode: MODE_ARG,
    requested_viewports: VIEWPORTS.map((v) => v.name),
    browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: EDGE, version: browserVersion },
    runtime_vs_visual: {
      separate_from_visual_metrics: true,
      statement:
        '本报告只测运行时性能（Long Tasks / LoAF / INP / 资源 / JS Heap / 关键操作 marks & measures）。frontend_visual_metrics.mjs 的对比度、触控面积、横向溢出、截图为视觉/可用性指标，不能作为 FPS/INP/主线程性能证据；本脚本不修改也不替代它，不把 overflow=0 当 FPS 证据。',
    },
    thresholds: buildThresholds(),
    limitations: [],
    modes: [],
    scenarios: [],
    summary: {},
    goto_retry_events: [],
    failures: [],
    warnings: [],
    exit_code: 0,
  }

  // QA 连接与种子任务（只读）
  let seedJobs = []
  let realConns = []
  try {
    const jobs = await api('GET', '/api/jobs')
    seedJobs = Array.isArray(jobs) ? jobs : Array.isArray(jobs && jobs.items) ? jobs.items : []
  } catch (e) {
    report.failures.push({ id: 'QA-SEED-JOBS', message: `读取 /api/jobs 失败：${String(e && e.message ? e.message : e).slice(0, 240)}` })
  }
  try {
    const conns = await api('GET', '/api/connections')
    realConns = Array.isArray(conns) ? conns : []
  } catch (e) {
    report.failures.push({ id: 'QA-CONNS', message: `读取 /api/connections 失败：${String(e && e.message ? e.message : e).slice(0, 240)}` })
  }
  report.qa_seed = { jobs_count: seedJobs.length, connections_count: realConns.length, note: '种子数据仅只读；临时任务按场景创建并在 finally 中删除' }

  const modeInfos = []
  let leftoverGuard = []

  try {
    for (const mode of MODES) {
      const cfg = MODE_CONFIG[mode]
      let browser = null
      let modeInfo = { mode, label: cfg.label, args: cfg.args, gpu_requested: mode === 'gpu', gpu_verified: false, rendering: 'unknown', webgl_renderer: null, navigator_gpu_present: null, hardware_concurrency: null, chrome_gpu_page: 'not_read (headless 自动化无法访问 chrome://gpu)' }
      try {
        browser = await pw.chromium.launch({
          headless: true,
          executablePath: existsSync(EDGE) ? EDGE : undefined,
          args: cfg.args,
        })
        const env = await probeGpuEnvironment(browser)
        const renderer = env.webgl_renderer || ''
        const isSoftware = !renderer || /swiftshader|llvmpipe|software|basic render|microsoft basic|warp/i.test(renderer)
        modeInfo = {
          ...modeInfo,
          browser_version: (() => {
            try {
              return browser.version()
            } catch {
              return browserVersion
            }
          })(),
          user_agent: env.user_agent,
          hardware_concurrency: env.hardware_concurrency,
          navigator_gpu_present: env.navigator_gpu_present,
          webgl_renderer: env.webgl_renderer,
          webgl_vendor: env.webgl_vendor,
          renderer_is_software: isSoftware,
          gpu_verified: mode === 'gpu' && !isSoftware,
          rendering: mode === 'gpu' && !isSoftware ? 'hardware-gpu' : 'software',
          gpu_note:
            mode === 'gpu'
              ? isSoftware
                ? '请求了 --enable-gpu/--use-angle=d3d11，但 WebGL renderer 显示仍为软件/WARP 渲染（gpu_verified=false）；不声称真实 GPU 完成'
                : 'WebGL renderer 非软件（按 renderer 字符串推断 GPU 模式已生效；未读取 chrome://gpu）'
              : '软件渲染实验室模式（--disable-gpu）',
        }
      } catch (e) {
        report.failures.push({ id: 'MODE-LAUNCH', message: `启动 ${mode} 浏览器失败：${String(e && e.message ? e.message : e).slice(0, 240)}` })
        modeInfos.push(modeInfo)
        continue
      }
      modeInfos.push(modeInfo)
      report.modes.push(modeInfo)

      try {
        for (const viewport of VIEWPORTS) {
          for (const scenarioId of SCENARIO_RUN) {
            process.stdout.write(`[perf] ${mode}/${viewport.name}/${scenarioId} ... `)
            const r = await runOne(browser, modeInfo, viewport, scenarioId, { realConns }, seedJobs)
            report.scenarios.push(r)
            if (r.cleanup && r.cleanup.length) leftoverGuard.push(...r.cleanup.map((c) => c.id))
            const inpText = r.snapshot && r.snapshot.inp && r.snapshot.inp.available ? `INP=${r.snapshot.inp.value_ms}ms` : 'INP=n/a'
            console.log(`${r.ok ? 'PASS' : 'FAIL'} (${r.duration_ms}ms, ${inpText}, LT=${r.snapshot ? r.snapshot.longTasks.count : '?'}, warnings=${r.warnings.length})`)
            if (r.error) console.log(`       error: ${r.error.split('\n')[0].slice(0, 220)}`)
            for (const f of r.failures) console.log(`       FAIL [${f.id}] ${f.message}`)
          }
        }
      } finally {
        await browser.close().catch(() => {})
      }
    }
  } finally {
    // 双重保险：清理所有已创建但可能尚未删除的临时任务（记录在 report 中）
    for (const id of [...new Set(leftoverGuard)]) {
      try {
        const r = await fetch(`${BASE}/api/jobs/${id}`)
        if (r.status !== 404) {
          const c = await deleteTempJob(id)
          report.failures.push({ id: 'TEMP-JOB-LEFTOVER', message: `收尾清理临时任务 #${id}：verified_gone=${c.verified_gone} get=${c.get_status}` })
        }
      } catch {
        /* ignore */
      }
    }
  }

  // --merge：只重跑部分场景时，保留基线报告中的其余场景（原始实测数据不重写），
  // 再统一重算 failures/warnings/summary；merge 来源与重跑场景写入 report.merge。
  if (baseReport) {
    const keyOf = (s) => `${s.mode}|${s.viewport}|${s.id}`
    const newKeys = new Set(report.scenarios.map(keyOf))
    const carried = (Array.isArray(baseReport.scenarios) ? baseReport.scenarios : []).filter((s) => !newKeys.has(keyOf(s)))
    const mergedModes = new Map((Array.isArray(baseReport.modes) ? baseReport.modes : []).map((m) => [m.mode, m]))
    for (const m of modeInfos) mergedModes.set(m.mode, m)
    report.modes = [...mergedModes.values()]
    const orderMode = { sw: 0, gpu: 1 }
    const orderVp = { '1440x900': 0, '390x844': 1 }
    const orderSc = Object.fromEntries(SCENARIO_IDS.map((id, i) => [id, i]))
    report.scenarios = [...carried, ...report.scenarios].sort(
      (a, b) =>
        (orderMode[a.mode] ?? 9) - (orderMode[b.mode] ?? 9) ||
        (orderVp[a.viewport] ?? 9) - (orderVp[b.viewport] ?? 9) ||
        (orderSc[a.id] ?? 9) - (orderSc[b.id] ?? 9),
    )
    report.requested_viewports = baseReport.requested_viewports || VIEWPORTS.map((v) => v.name)
    report.requested_mode = baseReport.requested_mode || report.requested_mode
    report.started_at = baseReport.started_at || report.started_at
    report.generatedAt = baseReport.generatedAt || report.generatedAt
    report.goto_retry_events = [...(Array.isArray(baseReport.goto_retry_events) ? baseReport.goto_retry_events : []), ...gotoEvents]
    report.merge = {
      merged_from: MERGE_PATH,
      merged_at: new Date().toISOString(),
      rerun_scenarios: [...newKeys],
      carried_scenarios: carried.length,
      note: '仅重跑 rerun_scenarios；其余场景的原始 snapshot/measure/diag 数据原样沿用自基线报告，未改写。',
    }
  } else {
    report.goto_retry_events = gotoEvents
  }

  // 覆盖度检查
  const expectedRuns = baseReport
    ? report.modes.length * (report.requested_viewports || []).length * SCENARIO_IDS.length
    : MODES.length * VIEWPORTS.length * SCENARIO_RUN.length
  if (report.scenarios.length !== expectedRuns) {
    report.failures.push({ id: 'COVERAGE', message: `场景数 ${report.scenarios.length} ≠ 预期 ${expectedRuns}（modes×viewports×scenarios）` })
  }
  report.limitations = buildLimitations(report.modes)
  const metrics = aggregateMetrics(report.scenarios)
  // 先把场景级 failures/warnings 汇总进顶层数组，再派生 summary 计数。
  // 之前 summary 在合并前计算，warnings_count/failures_count 只统计顶层数组，
  // 漏掉所有场景级条目（round2: warnings_count=0 而 warnings.length=57）。
  // 注意：场景级 warning 仍为 warning，不会因为汇总而改变失败判定。
  report.failures = [...report.failures, ...report.scenarios.flatMap((s) => (s.failures || []).map((f) => ({ id: f.id, scenario: s.id, mode: s.mode, viewport: s.viewport, message: f.message })))]
  report.warnings = [...report.warnings, ...report.scenarios.flatMap((s) => (s.warnings || []).map((w) => ({ id: w.id, scenario: s.id, mode: s.mode, viewport: s.viewport, message: w.message })))]
  report.summary = {
    total_scenarios: report.scenarios.length,
    passed: report.scenarios.filter((s) => s.ok).length,
    failed: report.scenarios.filter((s) => !s.ok).length,
    warnings_count: report.warnings.length,
    failures_count: report.failures.length,
    modes: report.modes.map((m) => ({ mode: m.mode, rendering: m.rendering, gpu_verified: m.gpu_verified, webgl_renderer: m.webgl_renderer })),
    viewports: report.requested_viewports || VIEWPORTS.map((v) => v.name),
    goto_retries: report.goto_retry_events.filter((e) => e.event === 'error').length,
    goto_recovered_after_retry: report.goto_retry_events.some((e) => e.event === 'recovered'),
    metrics,
    diag: {
      summary_posts: report.scenarios.reduce((n, s) => n + (s.diag_requests || []).filter((d) => d.kind === 'perf-summary').length, 0),
      legacy_posts: report.scenarios.reduce((n, s) => n + (s.diag_requests || []).filter((d) => d.kind && d.kind !== 'perf-summary').length, 0),
      non_200: report.scenarios.reduce((n, s) => n + (s.diag_requests || []).filter((d) => d.status !== 200).length, 0),
    },
  }
  report.exit_code = report.failures.length > 0 ? 1 : 0
  report.completed_at = new Date().toISOString()
  report.command = commandInfo(process.argv)
  report.environment = {
    ...collectEnvironment({ version: pwVersion, module: 'playwright' }),
    browser: report.browser,
    context: {
      locale: 'zh-CN',
      colorScheme: 'light',
      deviceScaleFactor: 1,
      headless: true,
      viewports: (report.requested_viewports || VIEWPORTS.map((v) => v.name)).map((name) => {
        const v = ALL_VIEWPORTS.find((x) => x.name === name) || { name, width: null, height: null }
        return { name: v.name, width: v.width, height: v.height, touch_emulation: false }
      }),
      modes: report.modes.map((m) => m.mode),
      perf_url_params: 'perf=1&perf-interval=60000 (runs: 2500)',
    },
  }
  Object.assign(report, sourceReportFields(sourceStart, collectSourceState({ exclude: [OUT] })))

  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))

  // 控制台摘要（实测数字）
  console.log('--- runtime performance summary ---')
  console.log(`scenarios: ${report.summary.total_scenarios} passed=${report.summary.passed} failed=${report.summary.failed} warnings=${report.warnings.length} failures=${report.failures.length}`)
  console.log(`modes: ${modeInfos.map((m) => `${m.mode}:${m.rendering}:gpu_verified=${m.gpu_verified}`).join(' | ')}`)
  console.log(`INP: available=${metrics.inp.available_runs}/${report.scenarios.length} median=${metrics.inp.median_ms ?? 'n/a'}ms max=${metrics.inp.max_ms ?? 'n/a'}ms >200=${metrics.inp.over_good_target_200} >500=${metrics.inp.over_poor_500}`)
  console.log(`LongTasks: runs_with_tasks=${metrics.long_tasks.runs_with_tasks}/${metrics.long_tasks.runs_with_data} total=${metrics.long_tasks.total_count} max=${metrics.long_tasks.max_of_max_ms ?? 'n/a'}ms`)
  console.log(`LoAF: runs_with_loaf=${metrics.loaf.runs_with_loaf}/${metrics.loaf.runs_with_data} total=${metrics.loaf.total_count} max=${metrics.loaf.max_of_max_ms ?? 'n/a'}ms blockingMax=${metrics.loaf.max_blocking_ms ?? 'n/a'}ms`)
  console.log(`resources count range=${metrics.resources.count_min ?? 'n/a'}..${metrics.resources.count_max ?? 'n/a'} maxTransfer=${metrics.resources.transfer_size_total_max ?? 'n/a'}B`)
  console.log(`memory: available=${metrics.memory.available_runs}/${metrics.memory.runs} usedMB range=${metrics.memory.used_mb_min ?? 'n/a'}..${metrics.memory.used_mb_max ?? 'n/a'}`)
  console.log('operations (median/max ms):')
  for (const [name, op] of Object.entries(metrics.operations)) {
    console.log(`  ${name}: n=${op.samples} ok=${op.ok} failed=${op.failed} median=${op.median_ms}ms max=${op.max_ms}ms`)
  }
  console.log(`diag: summary_posts=${report.summary.diag.summary_posts} legacy_posts=${report.summary.diag.legacy_posts} non_200=${report.summary.diag.non_200}`)
  if (report.failures.length) {
    console.log(`FAILURES (${report.failures.length}):`)
    for (const f of report.failures.slice(0, 40)) console.log(`  - [${f.id}] ${f.mode || ''}/${f.viewport || ''}/${f.scenario || ''} ${f.message}`)
  }
  if (report.warnings.length) console.log(`warnings: ${report.warnings.length}（详见 JSON warnings；含 INP/长任务/LoAF 诊断）`)
  console.log('JSON: ' + OUT)
  process.exitCode = report.exit_code
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 2
})
