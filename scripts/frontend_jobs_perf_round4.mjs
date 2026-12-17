#!/usr/bin/env node
/**
 * Round4 R4-PERF-JOBSFORM —— Jobs 2000/5000 mock 性能基准（baseline vs after）。
 *
 * 场景（每个规模 2000/5000 各 4 个，n≥5 measured + warmup，每样本新 context 冷缓存）：
 *   - jobs-first-screen-<n>   首屏载入（load：goto → 列表可见且非 busy）
 *   - jobs-load-more-<n>      首屏后「加载更多 / 下一页」（baseline 旧前端是客户端分页『下一页』；after 是新 cursor『加载更多』）
 *   - jobs-search-<n>         输入「订单」触发搜索/过滤（旧版本地 buildJobsView；after 服务端 cursor keyword）
 *   - jobs-status-filter-<n>  选择「已启用」状态筛选
 *
 * 数据：全部为 mock（按真实 QA 任务形状克隆；不访问真实 Doris/不写任务）。mock 同时实现旧 `GET /api/jobs`
 *       （裸数组，全量）与新 `GET /api/jobs/groups?pagination=cursor...`（任务组级 cursor envelope），
 *       同一数据集（2,000 / 5,000 条；每 10 条含 1 个父任务 + 3 个子任务），不缩数据量。
 * 指标：阶段耗时（Node 墙钟 + r4 trace marks）、API latency/请求数/响应条数、DOM 节点、JS Heap、
 *       原始 LongTask、LoAF、INP(web-vitals) 与 Event Timing 交互原始值、CDP trace（每 measured 样本 gzip）。
 * 环境：headless Edge，--disable-gpu（软件渲染）；不声称真实 GPU / 真实用户 P75。
 *
 * 用法：
 *   node scripts/frontend_jobs_perf_round4.mjs --phase=baseline
 *   node scripts/frontend_jobs_perf_round4.mjs --phase=after --compare=docs/audit/frontend-jobs-perf-round4-baseline.json
 * 参数：--phase=baseline|after --runs=5 --warmup=1 --sizes=2000,5000 --viewports=desktop|desktop,mobile
 *       --only=jobs-first-screen-2000,... --base=http://127.0.0.1:18877 --out=<json> --traces=<dir> --no-trace --compare=<baseline json>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  loadPlaywright,
  collectSourceState,
  sourceReportFields,
  collectEnvironment,
  collectServedFrontend,
  commandInfo,
} from './lib/audit-meta.mjs'
import {
  parseArgs,
  sleep,
  now,
  round,
  stats,
  raf2,
  gotoWithRetry,
  makePhases,
  startTrace,
  stopTrace,
  analyzeTrace,
  writeTrace,
  INIT_SCRIPT,
  collectPageState,
  makeJobsDataset,
  attachJobsMocks,
} from './lib/perf-round4-jobsform.mjs'

const args = parseArgs()
const BASE = String(args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const PHASE = String(args.phase || 'baseline').toLowerCase()
if (!['baseline', 'after'].includes(PHASE)) {
  console.error('--phase 只能是 baseline 或 after')
  process.exit(2)
}
const REPO = process.cwd()
const OUT = path.resolve(String(args.out || `docs/audit/frontend-jobs-perf-round4-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || 'docs/audit/frontend-perf-round4-traces/jobs'))
const NOTES = 'data/_testtmp/perf-jobs-jobform-round4-notes.md'
const MEASURED = Math.max(1, Number(args.runs ?? 5))
const WARMUP = Math.max(0, Number(args.warmup ?? 1))
const NO_TRACE = !!args['no-trace']
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const SIZES = String(args.sizes || '2000,5000').split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0)
const ALL_VIEWPORTS = {
  desktop: { name: 'desktop', width: 1440, height: 900, label: 'desktop 1440×900' },
  mobile: { name: 'mobile', width: 390, height: 844, label: 'mobile 390×844 (viewport emulation, not real touch device)' },
}
const VIEWPORT_KEYS = String(args.viewports || 'desktop').split(',').map((s) => s.trim()).filter(Boolean)
const VIEWPORTS = VIEWPORT_KEYS.map((k) => ALL_VIEWPORTS[k]).filter(Boolean)
if (!VIEWPORTS.length) {
  console.error('--viewports 只能包含 desktop / mobile')
  process.exit(2)
}
const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const COMPARE_PATH = args.compare ? path.resolve(String(args.compare)) : null
const BASELINE_DIST = path.resolve(String(args['baseline-dist'] || 'data/_testtmp/r4-baseline-dist'))
const BASELINE_JS_SHA_HINT = '93A638EE26EE17600250E8B9A480628B1538DAF43AB73080E31F44802FF5966D'
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

const SCENARIO_KINDS = ['first-screen', 'load-more', 'search', 'status-filter']
const SCENARIO_TITLES = {
  'first-screen': '首屏载入（goto → 列表可见且非 busy）',
  'load-more': '加载更多 / 翻页（baseline: 旧客户端分页『下一页』；after: 新 cursor『加载更多』）',
  search: '搜索「订单」（旧：本地 buildJobsView；after：服务端 cursor keyword）',
  'status-filter': '状态筛选「已启用」',
}

function scenarioId(kind, size) {
  return `jobs-${kind}-${size}`
}

// ---------------------------------------------------------------------------
// 页面辅助
// ---------------------------------------------------------------------------
async function waitJobsReady(page, timeout = 30000) {
  await page.waitForSelector('main.view', { timeout: 30000 })
  await page.waitForFunction(
    () => {
      const rows = document.querySelectorAll('.jobcard, .gcard, .jobs-list .jr, .jobs-list [data-job-id], .jobs-list [data-job-entry]')
      const busy = document.querySelector('.jobs-loading, .loading-state, [aria-busy="true"]')
      return rows.length > 0 && !busy
    },
    null,
    { timeout },
  )
  await raf2(page)
}

async function rowSnapshot(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('.jobcard, .gcard, .jobs-list .jr, .jobs-list [data-job-id], .jobs-list [data-job-entry]')]
    const firstTexts = rows.slice(0, 4).map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90))
    const on = document.querySelector('.page-num.on')
    return {
      rows: rows.length,
      first: firstTexts[0] || '',
      sig: firstTexts.join('|'),
      active_page: on ? on.textContent.trim() : null,
      pager_text: document.querySelector('.pager-info, .jobs-pager, [data-jobs-pager]')?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 160) || null,
      load_more_text: [...document.querySelectorAll('button')].filter((b) => /加载更多/.test(b.textContent || '')).map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()).slice(0, 2),
      q: new URL(location.href).searchParams.get('q') || '',
      status: new URL(location.href).searchParams.get('status') || '',
      doc_nodes: document.getElementsByTagName('*').length,
    }
  })
}

async function doLoadMore(page, mockState) {
  const before = await rowSnapshot(page)
  const reqBefore = mockState.requests.length
  let kind = null
  // after（新 cursor）优先：data-* 或按钮文本；baseline（旧）只有客户端分页『下一页』
  const cursorBtn = page.locator('[data-jobs-load-more], [data-load-more], button:has-text("加载更多")').first()
  if ((await cursorBtn.count()) > 0 && (await cursorBtn.isVisible().catch(() => false))) {
    kind = 'cursor-load-more'
    await cursorBtn.scrollIntoViewIfNeeded().catch(() => {})
    await cursorBtn.click({ timeout: 8000 })
    await page
      .waitForFunction(
        (prev) => {
          const rows = document.querySelectorAll('.jobcard, .gcard, .jobs-list .jr, .jobs-list [data-job-id], .jobs-list [data-job-entry]')
          const busy = document.querySelector('.jobs-loading, .loading-state, [aria-busy="true"]')
          const text = [...rows].slice(0, 2).map((r) => (r.textContent || '').trim().slice(0, 60)).join('|')
          return !busy && rows.length > prev.rows && text !== prev.sig
        },
        before,
        { timeout: 20000 },
      )
      .catch(() => {})
    // 等 mock 侧观察到带 cursor 的 jobs/groups 请求
    for (let i = 0; i < 30; i++) {
      if (mockState.requests.slice(reqBefore).some((r) => r.endpoint === 'jobs-groups' && r.query && r.query.cursor)) break
      await sleep(80)
    }
  } else {
    const next = page.locator('.pager-ctrl button[aria-label="下一页"], button[aria-label="下一页"]').first()
    if ((await next.count()) === 0) throw new Error('未找到 load-more 或旧版下一页控件')
    kind = 'legacy-next-page'
    await next.scrollIntoViewIfNeeded().catch(() => {})
    await next.click({ timeout: 8000 })
    await page
      .waitForFunction(
        (prev) => {
          const on = document.querySelector('.page-num.on')?.textContent?.trim() || ''
          const rows = [...document.querySelectorAll('.jobcard, .gcard, .jobs-list .jr')]
          const sig = rows.slice(0, 4).map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90)).join('|')
          return on !== (prev.active_page || '') || (sig !== prev.sig && rows.length > 0 && !document.querySelector('.jobs-loading'))
        },
        before,
        { timeout: 12000 },
      )
      .catch(() => {})
  }
  await raf2(page)
  const after = await rowSnapshot(page)
  return { kind, before, after, requests_during_phase: mockState.requests.slice(reqBefore) }
}

async function doSearch(page, mockState) {
  const before = await rowSnapshot(page)
  const reqBefore = mockState.requests.length
  const inp = page.locator('input.search-inp, input[type="search"]').first()
  await inp.waitFor({ state: 'visible', timeout: 10000 })
  await inp.click({ timeout: 8000 })
  await inp.pressSequentially('订单', { delay: 40 })
  await page.waitForFunction(() => new URL(location.href).searchParams.get('q') === '订单', null, { timeout: 12000 }).catch(() => {})
  await page
    .waitForFunction(
      (prev) => {
        const rows = [...document.querySelectorAll('.jobcard, .gcard, .jobs-list .jr, .jobs-list [data-job-id], .jobs-list [data-job-entry]')]
        const sig = rows.slice(0, 4).map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90)).join('|')
        const busy = document.querySelector('.jobs-loading, .loading-state, [aria-busy="true"]')
        return rows.length > 0 && !busy && sig !== prev.sig
      },
      before,
      { timeout: 15000 },
    )
    .catch(() => {})
  // after：等服务端 keyword 请求落地（旧版本地过滤无请求）
  for (let i = 0; i < 20; i++) {
    if (!mockState.requests.slice(reqBefore).some((r) => r.endpoint === 'jobs-groups' && r.query && r.query.keyword)) break
    await sleep(80)
  }
  await raf2(page)
  const after = await rowSnapshot(page)
  return { before, after, requests_during_phase: mockState.requests.slice(reqBefore) }
}

async function doStatusFilter(page, mockState) {
  const before = await rowSnapshot(page)
  const reqBefore = mockState.requests.length
  const sel = page.locator('select[aria-label="按状态筛选"]').first()
  await sel.waitFor({ state: 'visible', timeout: 10000 })
  await sel.selectOption('enabled', { timeout: 8000 })
  await page.waitForFunction(() => new URL(location.href).searchParams.get('status') === 'enabled', null, { timeout: 12000 }).catch(() => {})
  await page
    .waitForFunction(
      (prev) => {
        const rows = [...document.querySelectorAll('.jobcard, .gcard, .jobs-list .jr, .jobs-list [data-job-id], .jobs-list [data-job-entry]')]
        const sig = rows.slice(0, 4).map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90)).join('|')
        const busy = document.querySelector('.jobs-loading, .loading-state, [aria-busy="true"]')
        return rows.length > 0 && !busy && sig !== prev.sig
      },
      before,
      { timeout: 15000 },
    )
    .catch(() => {})
  for (let i = 0; i < 20; i++) {
    if (!mockState.requests.slice(reqBefore).some((r) => r.endpoint === 'jobs-groups' && r.query && r.query.status === 'enabled')) break
    await sleep(80)
  }
  await raf2(page)
  const after = await rowSnapshot(page)
  return { before, after, requests_during_phase: mockState.requests.slice(reqBefore) }
}

// ---------------------------------------------------------------------------
// 样本执行
// ---------------------------------------------------------------------------
async function runSample(browser, def, rep, measured, phase, ctx) {
  const sampleT0 = now()
  const context = await browser.newContext({
    viewport: { width: def.viewport.width, height: def.viewport.height },
    locale: 'zh-CN',
    colorScheme: 'light',
    deviceScaleFactor: 1,
  })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const mockState = { requests: [] }
  await attachJobsMocks(page, ctx.dataset, mockState)
  const net = []
  const reqStart = new Map()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 300)))
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200))
  })
  page.on('request', (r) => reqStart.set(r, now()))
  page.on('response', (r) => {
    const req = r.request()
    let p = ''
    try {
      p = new URL(r.url()).pathname
    } catch {}
    if (!p.startsWith('/api/') || p === '/api/diag/jank') return
    net.push({ method: req.method(), path: p, start_ms: (reqStart.get(req) ?? now()) - sampleT0, end_ms: now() - sampleT0, duration_ms: now() - (reqStart.get(req) ?? now()), status: r.status() })
  })
  page.on('requestfailed', (r) => {
    let p = ''
    try {
      p = new URL(r.url()).pathname
    } catch {}
    if (!p.startsWith('/api/') || p === '/api/diag/jank') return
    net.push({ method: r.method(), path: p, start_ms: (reqStart.get(r) ?? now()) - sampleT0, end_ms: now() - sampleT0, duration_ms: now() - (reqStart.get(r) ?? now()), status: 0, failed: r.failure()?.errorText || 'failed' })
  })

  const { phases, ps, pe } = makePhases(page)
  let trace = null
  let traceErr = null
  if (measured && !NO_TRACE) {
    try {
      trace = await startTrace(page)
    } catch (e) {
      traceErr = String(e.message || e)
    }
  }
  let out = null
  let err = null
  try {
    out = await def.run(page, { ps, pe, phases, mockState, state: mockState, dataset: ctx.dataset })
    await sleep(250) // 等 raw observers / LoAF / INP 回调落定（不计入阶段）
  } catch (e) {
    err = String(e && e.stack ? e.stack : e).slice(0, 1000)
  }
  let rawTrace = []
  if (trace) {
    try {
      rawTrace = await stopTrace(trace)
    } catch (e) {
      traceErr = String(e.message || e)
    }
  }
  let pageState = null
  try {
    pageState = await collectPageState(page)
  } catch (e) {
    pageState = { error: String(e) }
  }
  await context.close().catch(() => {})

  let traceMeta = null
  let traceSummary = null
  if (measured && !NO_TRACE && trace) {
    try {
      traceMeta = writeTrace(ctx.traceDir, phase, def.id, def.viewport.name, rep, rawTrace)
      traceSummary = analyzeTrace(rawTrace)
    } catch (e) {
      traceErr = traceErr || String(e.message || e)
    }
  }

  const phasesOut = Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, v.end != null ? v.end - v.start : null]))
  const phaseMockRequests = {}
  for (const [name, ph] of Object.entries(phases)) {
    if (ph.end == null) continue
    phaseMockRequests[name] = (mockState.requests || [])
      .filter((r) => typeof r.at === 'number' && r.at >= ph.start && r.at <= ph.end)
      .map((r) => ({ ...r }))
  }
  // Phase → API / event / longtask 明细
  const phaseDetail = {}
  const phaseWindows = Object.fromEntries(Object.entries(phases).filter(([, v]) => v.end != null).map(([k, v]) => [k, { start: v.start - sampleT0, end: v.end - sampleT0 }]))
  const rawLT = pageState?.raw_long_tasks || []
  const rawEvents = pageState?.interactions?.events || []
  for (const [name, w] of Object.entries(phaseWindows)) {
    const api = net.filter((r) => r.end_ms >= w.start && r.start_ms <= w.end)
    const evs = rawEvents.filter((e) => e.interactionId && e.start_ms >= w.start && e.start_ms <= w.end)
    const lts = rawLT.filter((l) => l.start_ms >= w.start && l.start_ms <= w.end)
    phaseDetail[name] = {
      duration_ms: round(w.end - w.start),
      api_count: api.length,
      api_wait_ms: round(api.reduce((a, r) => a + r.duration_ms, 0)),
      api_paths: api.map((r) => ({ method: r.method, path: r.path, duration_ms: round(r.duration_ms), status: r.status, start_ms: round(r.start_ms), end_ms: round(r.end_ms) })),
      long_task_count: lts.length,
      long_task_max_ms: lts.length ? round(Math.max(...lts.map((l) => l.duration_ms))) : 0,
      long_task_total_ms: round(lts.reduce((a, l) => a + l.duration_ms, 0)),
      event_timing: evs.map((e) => ({ name: e.name, duration_ms: e.duration_ms, input_delay_ms: e.input_delay_ms, processing_ms: e.processing_ms, presentation_ms: e.presentation_ms, interactionId: e.interactionId })),
    }
  }
  const snapshot = pageState?.snapshot || null
  return {
    scenario: def.id,
    rep,
    measured,
    warmup: !measured,
    started_at: new Date(sampleT0).toISOString(),
    duration_ms: now() - sampleT0,
    error: err,
    trace_error: traceErr,
    phases: phasesOut,
    phaseDetail,
    phase_mock_requests: phaseMockRequests,
    evidence: out ? out.evidence : null,
    snapshot,
    dom_nodes: pageState?.dom_nodes ?? null,
    loaded_scripts: pageState?.loaded_scripts || [],
    index_chunk: (pageState?.loaded_scripts || []).find((n) => /^index-.*\.js$/.test(n)) || null,
    html_bytes: pageState?.html_bytes ?? null,
    dpr: pageState?.dpr ?? null,
    viewport: { width: def.viewport.width, height: def.viewport.height, name: def.viewport.name },
    raw_long_tasks: { count: rawLT.length, max_ms: rawLT.length ? round(Math.max(...rawLT.map((l) => l.duration_ms))) : 0, total_ms: round(rawLT.reduce((a, l) => a + l.duration_ms, 0)), items: rawLT.slice(0, 30) },
    raw_loaf: pageState?.raw_loaf_summary || { count: 0, max_ms: 0, blocking_max_ms: 0, total_ms: 0 },
    raw_loaf_items: (pageState?.raw_loaf || []).slice(0, 20).map((l) => ({ start_ms: l.start_ms, duration_ms: l.duration_ms, blocking_ms: l.blocking_ms, scripts: (l.scripts || []).slice(0, 5) })),
    interactions: pageState?.interactions || { count: 0, max: null, events: [] },
    page_errors: pageErrors,
    console_errors: consoleErrors,
    api: net,
    mock_requests: mockState.requests,
    resources_count: pageState?.resources_count ?? null,
    resources_transfer: pageState?.resources_transfer ?? null,
    trace: traceMeta ? { file: traceMeta, summary: traceSummary } : null,
  }
}

// ---------------------------------------------------------------------------
// 场景定义
// ---------------------------------------------------------------------------
function makeScenarioDefs(dataset, size, viewport, phase) {
  const basePath = '/jobs?perf=1&perf-interval=60000'
  const common = (kind, run) => ({
    id: scenarioId(kind, size),
    kind,
    size,
    viewport,
    title: `${SCENARIO_TITLES[kind]} · ${size} 条 mock · ${viewport.label}`,
    data_source: {
      kind: 'mocked',
      mocked: [
        `GET /api/jobs（旧全量，baseline）或 GET /api/jobs/groups（新 cursor，after）→ ${size} 条合成任务（含父子组；id 900000..${900000 + size - 1}）`,
      ],
      real: ['前端构建/页面代码（由 QA 18877 提供）', '其余配套接口（/api/chains、/api/runs、/api/job-graph、/api/connections 等）为 QA 只读真实响应'],
      note: '任务列表数据为 Mock；不是真实 Doris / 真实用户数据；同一数据集同时服务旧全量与新 cursor mock 端点，不缩数据量。',
    },
    run,
  })
  return [
    common('first-screen', async (page, s) => {
      const { ps, pe } = s
      await ps('load')
      await gotoWithRetry(page, BASE, basePath)
      await waitJobsReady(page)
      await pe('load')
      const snap = await rowSnapshot(page)
      return { evidence: { load: snap, jobs_requests: s.mockState.requests.slice() } }
    }),
    common('load-more', async (page, s) => {
      const { ps, pe } = s
      await ps('load')
      await gotoWithRetry(page, BASE, basePath)
      await waitJobsReady(page)
      await pe('load')
      await ps('load-more')
      const res = await doLoadMore(page, s.mockState)
      await pe('load-more')
      return { evidence: res }
    }),
    common('search', async (page, s) => {
      const { ps, pe } = s
      await ps('load')
      await gotoWithRetry(page, BASE, basePath)
      await waitJobsReady(page)
      await pe('load')
      await ps('search')
      const res = await doSearch(page, s.mockState)
      await pe('search')
      return { evidence: res }
    }),
    common('status-filter', async (page, s) => {
      const { ps, pe } = s
      await ps('load')
      await gotoWithRetry(page, BASE, basePath)
      await waitJobsReady(page)
      await pe('load')
      await ps('status-filter')
      const res = await doStatusFilter(page, s.mockState)
      await pe('status-filter')
      return { evidence: res }
    }),
  ]
}

// ---------------------------------------------------------------------------
// 聚合
// ---------------------------------------------------------------------------
function phaseRequestsFor(sample, phaseName, endpoint) {
  const w = sample.phaseDetail && sample.phaseDetail[phaseName]
  if (!w) return []
  return (sample.mock_requests || []).filter((r) => r.endpoint && r.endpoint.startsWith('jobs') && (w.api_paths || []).length >= 0)
}

function aggregateScenario(def, samples) {
  const measured = samples.filter((s) => s.measured)
  const ok = measured.filter((s) => !s.error)
  const primaryPhase = def.kind === 'first-screen' ? 'load' : def.kind
  const primary = (s) => (s.phases && typeof s.phases[primaryPhase] === 'number' ? s.phases[primaryPhase] : null)
  const loadMs = (s) => (s.phases && typeof s.phases.load === 'number' ? s.phases.load : null)
  const primaryDetail = (s) => (s.phaseDetail && s.phaseDetail[primaryPhase]) || {}
  const loadDetail = (s) => (s.phaseDetail && s.phaseDetail.load) || {}
  const allJobsReqs = (s) => (s.mock_requests || []).filter((r) => r.endpoint === 'jobs-legacy' || r.endpoint === 'jobs-groups')
  const phaseJobsReqsFor = (s, phaseName) => {
    const pm = s.phase_mock_requests && s.phase_mock_requests[phaseName]
    if (Array.isArray(pm)) return pm.filter((r) => r.endpoint === 'jobs-legacy' || r.endpoint === 'jobs-groups')
    // 旧数据回退（无 phase_mock_requests）：仅首屏/主阶段同一时可用
    return allJobsReqs(s).filter((r) => (loadDetail(s).api_paths || []).some((p) => p.path === '/api/jobs' || p.path === '/api/jobs/groups'))
  }
  const loadJobsReqs = (s) => phaseJobsReqsFor(s, 'load')
  const phaseJobsReqs = (s) => phaseJobsReqsFor(s, primaryPhase)
  const snapshotInp = (s) => (s.snapshot && s.snapshot.inp && s.snapshot.inp.available && typeof s.snapshot.inp.value === 'number' ? s.snapshot.inp.value : null)
  const eventMax = (s) => (s.interactions && s.interactions.max ? s.interactions.max.duration_ms : null)
  const eventDurAll = ok.flatMap((s) => (s.interactions?.events || []).filter((e) => e.interactionId).map((e) => e.duration_ms))
  const ltMax = (s) => (s.raw_long_tasks ? s.raw_long_tasks.max_ms : null)
  const ltTotal = (s) => (s.raw_long_tasks ? s.raw_long_tasks.total_ms : null)
  const ltCount = (s) => (s.raw_long_tasks ? s.raw_long_tasks.count : null)
  const loafMax = (s) => (s.raw_loaf ? s.raw_loaf.max_ms : null)
  const loafBlock = (s) => (s.raw_loaf ? s.raw_loaf.blocking_max_ms : null)
  const apiCount = (s) => (s.phaseDetail && s.phaseDetail[primaryPhase] ? s.phaseDetail[primaryPhase].api_count : null)
  const apiWait = (s) => (s.phaseDetail && s.phaseDetail[primaryPhase] ? s.phaseDetail[primaryPhase].api_wait_ms : null)
  const loadApiCount = (s) => (s.phaseDetail && s.phaseDetail.load ? s.phaseDetail.load.api_count : null)
  const loadApiWait = (s) => (s.phaseDetail && s.phaseDetail.load ? s.phaseDetail.load.api_wait_ms : null)
  const jobReqCountLoad = (s) => loadJobsReqs(s).length
  const jobReturnedLoad = (s) => {
    const reqs = loadJobsReqs(s)
    if (!reqs.length) return null
    // legacy 响应返回 n 条；groups 返回本页 items 数
    return reqs.reduce((a, r) => a + (r.returned_items || 0), 0)
  }
  const jobsReqCountPrimary = (s) => phaseJobsReqs(s).length
  const memUsed = (s) => (s.snapshot && s.snapshot.memory && s.snapshot.memory.available ? s.snapshot.memory.usedMB : null)

  const traceTop = new Map()
  const traced = samples.filter((s) => s.trace && s.trace.summary && !s.trace.summary.error)
  for (const s of traced) {
    for (const f of s.trace.summary.top_functions || []) {
      const cur = traceTop.get(f.key) || { key: f.key, name: f.name, url: f.url, line: f.line, kind: f.kind, self_ms: 0, count: 0 }
      cur.self_ms += f.self_ms
      cur.count += f.count
      traceTop.set(f.key, cur)
    }
  }
  const traceFiles = samples.filter((s) => s.trace && s.trace.file).map((s) => ({ rep: s.rep, measured: s.measured, file: s.trace.file, trace_long_task_max_ms: s.trace.summary?.long_task_max_ms ?? null, trace_long_task_total_ms: s.trace.summary?.long_task_total_ms ?? null }))

  const evidenceSummary = {}
  for (const s of ok) {
    const ev = s.evidence || {}
    if (def.kind === 'load-more') evidenceSummary.load_more_kind = evidenceSummary.load_more_kind || ev.kind
    if (def.kind === 'first-screen') evidenceSummary.page = { rows: ev.load?.rows, active_page: ev.load?.active_page, pager_text: ev.load?.pager_text, doc_nodes: ev.load?.doc_nodes }
    if (def.kind === 'search') evidenceSummary.after = { q: ev.after?.q, rows: ev.after?.rows, first: ev.after?.first, doc_nodes: ev.after?.doc_nodes }
    if (def.kind === 'status-filter') evidenceSummary.after = { status: ev.after?.status, rows: ev.after?.rows, first: ev.after?.first, doc_nodes: ev.after?.doc_nodes }
    if (def.kind === 'load-more') evidenceSummary.after = { rows: ev.after?.rows, active_page: ev.after?.active_page, first: ev.after?.first, doc_nodes: ev.after?.doc_nodes }
    evidenceSummary.requests_during_primary = [...(evidenceSummary.requests_during_primary || []), ...((ev.requests_during_phase || []).map((r) => ({ endpoint: r.endpoint, query: r.query, status: r.status, returned_items: r.returned_items, returned_entries: r.returned_entries })))]
  }
  if (def.kind === 'load-more') evidenceSummary.load_more_kind = [...new Set(ok.map((s) => s.evidence?.kind).filter(Boolean))].join(',')

  return {
    id: def.id,
    kind: def.kind,
    size: def.size,
    title: def.title,
    viewport: { name: def.viewport.name, width: def.viewport.width, height: def.viewport.height },
    data_source: def.data_source,
    warmup_runs: samples.filter((s) => !s.measured).length,
    measured_runs_requested: MEASURED,
    measured_runs_completed: measured.length,
    measured_runs_ok: ok.length,
    primary_phase: primaryPhase,
    stats: {
      primary_phase_ms: { label: `${primaryPhase} 阶段耗时`, ...stats(ok.map(primary)) },
      load_ms: { label: '首屏 load（goto → 列表就绪）', ...stats(ok.map(loadMs)) },
      load_api_wait_ms: { label: '首屏 API 等待（load 阶段全部 /api 请求耗时之和）', ...stats(ok.map(loadApiWait)) },
      load_api_count: { label: '首屏 API 请求数（load 阶段）', ...stats(ok.map(loadApiCount)) },
      primary_api_wait_ms: { label: `${primaryPhase} 阶段 API 等待`, ...stats(ok.map(apiWait)) },
      primary_api_count: { label: `${primaryPhase} 阶段 API 请求数`, ...stats(ok.map(apiCount)) },
      inp_ms: { label: 'web-vitals onINP（当前页面生命周期）', ...stats(ok.map(snapshotInp)) },
      event_timing_max_ms: { label: 'Event Timing 单样本最大交互 duration', ...stats(ok.map(eventMax)) },
      long_task_max_ms: { label: '原始 LongTask 最大（≥50ms）', ...stats(ok.map(ltMax)) },
      long_task_total_ms: { label: '原始 LongTask 总和', ...stats(ok.map(ltTotal)) },
      long_task_count: { label: '原始 LongTask 个数', ...stats(ok.map(ltCount)) },
      loaf_max_ms: { label: '原始 LoAF 最大 duration', ...stats(ok.map(loafMax)) },
      loaf_blocking_max_ms: { label: '原始 LoAF blockingDuration 最大', ...stats(ok.map(loafBlock)) },
      dom_nodes: { label: '采样结束 DOM 节点数', ...stats(ok.map((s) => s.dom_nodes)) },
      js_heap_used_mb: { label: 'JS Heap usedMB（performance.memory）', ...stats(ok.map(memUsed)) },
      first_screen_jobs_api_requests: { label: '首屏 jobs 端点请求数（旧 /api/jobs 或新 /api/jobs/groups）', ...stats(ok.map(jobReqCountLoad)) },
      first_screen_jobs_api_returned_items: { label: '首屏 jobs 端点返回条数（旧=全量; 新=本页 items）', ...stats(ok.map(jobReturnedLoad)) },
      primary_jobs_api_requests: { label: `${primaryPhase} 阶段 jobs 端点请求数`, ...stats(ok.map(jobsReqCountPrimary)) },
    },
    evidence_summary: evidenceSummary,
    trace: {
      files: traceFiles,
      top_functions: [...traceTop.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 15).map((x) => ({ ...x, self_ms: round(x.self_ms) })),
      traced_samples: traced.length,
      per_sample: traced.map((s) => ({ rep: s.rep, file: s.trace.file.rel, long_task_max_ms: s.trace.summary.long_task_max_ms, long_task_total_ms: s.trace.summary.long_task_total_ms, long_task_count_ge50: s.trace.summary.long_task_count_ge50, phases: s.trace.summary.phases, top_functions: (s.trace.summary.top_functions || []).slice(0, 8), long_tasks: (s.trace.summary.long_tasks || []).slice(0, 10) })),
    },
    build_check: {
      index_chunks: [...new Set(samples.map((s) => s.index_chunk).filter(Boolean))],
      note: '每样本从 document.scripts 记录实际加载的 index-*.js；baseline 必须全部为 r4-baseline-dist 的 index chunk，after 必须不是。',
    },
    anomalies: samples.filter((s) => s.error || s.trace_error).map((s) => ({ rep: s.rep, measured: s.measured, error: s.error, trace_error: s.trace_error })),
    samples,
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const startedAt = new Date().toISOString()
  const traceRel = path.relative(REPO, TRACE_DIR).replace(/\\/g, '/')
  const excludes = [OUT, traceRel, NOTES, 'docs/audit', 'data/_testtmp']
  const sourceStart = collectSourceState({ exclude: excludes })
  const { pw, version: pwVersion } = loadPlaywright()
  const failures = []
  const warnings = []

  // 构建来源绑定：baseline dist 快照 + 当前 HTTP 服务的 index/assets
  const baseline = { dir: path.relative(REPO, BASELINE_DIST).replace(/\\/g, '/'), exists: existsSync(path.join(BASELINE_DIST, 'index.html')), index_sha256: null, assets: [] }
  if (baseline.exists) {
    const idx = readFileSync(path.join(BASELINE_DIST, 'index.html'))
    baseline.index_sha256 = sha256(idx)
    const assetDir = path.join(BASELINE_DIST, 'assets')
    if (existsSync(assetDir)) {
      const fs = await import('node:fs')
      for (const f of fs.readdirSync(assetDir).sort()) {
        const buf = readFileSync(path.join(assetDir, f))
        baseline.assets.push({ path: `/assets/${f}`, bytes: buf.length, sha256: sha256(buf) })
      }
    }
  }
  const baselineJs = baseline.assets.find((a) => /\/index-[^/]+\.js$/.test(a.path)) || baseline.assets.find((a) => a.path.endsWith('.js')) || null
  const served = await collectServedFrontend(BASE, { assetPaths: baseline.assets.map((a) => a.path) }).catch((e) => ({ error: String(e) }))
  const servedJs = (served.assets || []).find((a) => a.path === (baselineJs && baselineJs.path)) || (served.assets || []).find((a) => /\/index-[^/]+\.js$/.test(a.path)) || (served.assets || []).find((a) => a.path.endsWith('.js')) || null
  const servedMatchesBaseline = !!(baselineJs && servedJs && servedJs.sha256 === baselineJs.sha256)
  const buildIdentity = {
    phase: PHASE,
    served: { index_sha256: served.index_sha256, index_bytes: served.index_bytes, assets: served.assets, errors: served.errors || [] },
    baseline_snapshot: baseline,
    baseline_js_sha256_hint: BASELINE_JS_SHA_HINT,
    baseline_js_hint_matches_snapshot: !!(baselineJs && baselineJs.sha256.toUpperCase() === BASELINE_JS_SHA_HINT),
    served_matches_baseline_snapshot: servedMatchesBaseline,
    note:
      PHASE === 'baseline'
        ? 'baseline 被测前端 = 已快照的 round3 dist（data/_testtmp/r4-baseline-dist，index asset sha256 见 baseline_snapshot）；当前 QA 18877 服务的构建需与快照一致（见 served_matches_baseline_snapshot）。工作树可能因并行整改为 dirty，old baseline 身份以 served build hash 为准并如实说明。'
        : 'after 被测前端 = 当前 QA 18877 服务的最终构建；需与 baseline 快照不同（served_matches_baseline_snapshot=false）；代码来源见 git/source 字段。',
  }
  if (PHASE === 'baseline' && baseline.exists && !servedMatchesBaseline) {
    failures.push({ id: 'BASELINE-BUILD-MISMATCH', message: `QA 18877 服务的构建与 r4-baseline-dist 快照不一致（served_js=${servedJs?.sha256 || 'n/a'}）` })
  }
  if (PHASE === 'after' && servedMatchesBaseline) {
    failures.push({ id: 'AFTER-STILL-BASELINE', message: 'phase=after 但 QA 18877 仍服务 baseline 快照构建（index-CwvKSD9e.js）；需 lead 通知新 build 后再测' })
  }

  // 种子模板（仅取真实任务形状，不把真实数据带入 mock 计数）
  let seedJobs = []
  let realConns = []
  try {
    const r = await fetch(BASE + '/api/jobs')
    const j = await r.json()
    seedJobs = Array.isArray(j) ? j : Array.isArray(j && j.items) ? j.items : []
  } catch (e) {
    failures.push({ id: 'SEED-JOBS', message: `读取 /api/jobs 模板失败：${String(e.message || e).slice(0, 180)}` })
  }
  try {
    const r = await fetch(BASE + '/api/connections')
    const c = await r.json()
    realConns = Array.isArray(c) ? c : []
  } catch {
    realConns = []
  }

  const browser = await pw.chromium.launch({
    headless: true,
    executablePath: existsSync(EDGE) ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1'],
  })
  let browserVersion = null
  try {
    browserVersion = browser.version()
  } catch {}
  // GPU 环境探测（真实 GPU=false 如实记录）
  let gpuEnv = { webgl_renderer: null, navigator_gpu_present: false, hardware_concurrency: null }
  try {
    const p = await browser.newPage()
    await p.goto('about:blank')
    gpuEnv = await p.evaluate(() => {
      let renderer = null
      try {
        const c = document.createElement('canvas')
        const gl = c.getContext('webgl') || c.getContext('experimental-webgl')
        if (gl) {
          const ext = gl.getExtension('WEBGL_debug_renderer_info')
          renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
        }
      } catch {}
      return { webgl_renderer: renderer ? String(renderer) : null, navigator_gpu_present: 'gpu' in navigator, hardware_concurrency: navigator.hardwareConcurrency || null }
    })
    await p.close().catch(() => {})
  } catch {}
  const rendererStr = gpuEnv.webgl_renderer || ''
  const software = !rendererStr || /swiftshader|llvmpipe|software|basic render|warp/i.test(rendererStr)
  let hardwareConcurrency = gpuEnv.hardware_concurrency
  let ua = null
  try {
    const probeCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const probePage = await probeCtx.newPage()
    await probePage.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
    ua = await probePage.evaluate(() => navigator.userAgent).catch(() => null)
    await probeCtx.close().catch(() => {})
  } catch {}
  const environmentInfo = {
    browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: EDGE, version: browserVersion },
    launch_args: ['--disable-gpu', '--force-device-scale-factor=1'],
    headless: true,
    os: collectEnvironment({ version: pwVersion, module: 'playwright' }).os,
    node: process.version,
    playwright: pwVersion,
    cpu: { hardware_concurrency: hardwareConcurrency, cpus: collectEnvironment({ version: pwVersion, module: 'playwright' }).os.cpus },
    total_memory_mb: collectEnvironment({ version: pwVersion, module: 'playwright' }).os.total_memory_mb,
    user_agent: ua,
    gpu: {
      real_gpu: false,
      rendering: software ? 'software' : 'unexpected-non-software-renderer',
      webgl_renderer: gpuEnv.webgl_renderer,
      navigator_gpu_present: gpuEnv.navigator_gpu_present,
      note: 'headless Edge + --disable-gpu；WebGL renderer 为软件渲染（SwiftShader）；本基准不声称真实 GPU / 真实用户设备性能。',
    },
    context: VIEWPORTS.map((v) => ({ name: v.name, width: v.width, height: v.height, dpr: 1, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1, touch_emulation: false, note: v.name === 'mobile' ? '仅视口模拟，非真实触屏/移动 CPU' : null })),
  }

  const report = {
    audit_schema: 'data2x.frontend-jobs-perf-round4/v1',
    phase: PHASE,
    generatedAt: startedAt,
    started_at: startedAt,
    base: BASE,
    command: commandInfo(process.argv),
    build_identity: buildIdentity,
    environment: environmentInfo,
    method: {
      warmup_runs: WARMUP,
      measured_runs: MEASURED,
      fresh_context_per_sample: true,
      cold_cache: true,
      trace: NO_TRACE ? 'disabled' : 'CDP Tracing (devtools.timeline,toplevel,ipc,v8.execute,blink.user_timing,loading,disabled-by-default-v8.compile) for every measured sample; gzip',
      phases: 'Node wall-clock（各阶段 start/end 差值）+ 页面 performance.mark r4:<phase>:start|end 供 trace 归因',
      statistics: 'median 常规；P75/P95 为 nearest-rank（ceil(p*n)-1）；n=5 时 P95=max，仅实验室参考；不推断真实用户 P75',
      data_policy: 'Jobs mock 数据集（真实任务形状克隆）同时服务旧全量 /api/jobs 与新 /api/jobs/groups cursor mock；不访问真实 Doris、不写任务；其余接口为 QA 只读真实响应',
      gpu_policy: 'headless + --disable-gpu；真实 GPU=false；不把软件渲染结果当真实 GPU/移动设备性能',
    },
    scenarios: [],
    failures,
    warnings,
    limitations: [
      '实验室单次/多次（n=5）headless 软件渲染基准 ≠ 真实用户 P75、真实 GPU 或真实移动设备性能；P95 在 n=5 时等于 max，仅参考。',
      '任务列表为合成 mock（2,000/5,000 条克隆自真实 QA 任务形状），不是真实 Doris/生产数据；父子组比例（每 10 条 1 组+3 子任务）为受控结构。',
      'baseline 旧前端（round3 index-CwvKSD9e.js）默认全量拉取 /api/jobs 后本地分组/筛选/分页；after 新前端使用 /api/jobs/groups cursor。baseline 的 load-more 场景测的是旧客户端分页『下一页』（非 cursor），与 after 的『加载更多』为等价翻页操作而非同一实现。',
      'mock `/api/jobs/groups` 按 task-1 契约与旧 buildJobsView 语义实现（groups 在前、loose 在后、keyword/status/source/mode/sort、cursor 不透明）；不验证真实 Rust 实现细节/性能，只用于隔离前端渲染与交互成本。真实后端集成由 round4 其它测试覆盖。',
      'INP 来自 web-vitals onINP（当前页面生命周期最差值）；first-screen 无交互时可能为 no-interaction（null，不伪造 0）；search/status 场景为键盘/select 交互。Event Timing 原始交互值随样本记录。',
      'JS Heap 为 Chromium performance.memory（非标准、量化、受 GC 影响），只反映采样时点，不是泄漏证明；不支持的基线构建可能缺字段。',
      'DOM 节点数为采样结束瞬间 document.getElementsByTagName("*").length；不同页面状态（首屏/搜索后）不可直接横向比较。',
      '机器可能同时运行其它 agent 的构建/测试；若发现异常样本（错误/超时/明显噪声）保留在 samples/anomalies 并在对比说明中标注原因，不删除原始样本。',
      '移动视口若开启仅为 390×844 视口模拟（DPR=1，无触屏/软键盘），非真实移动设备。',
      '原始 trace 为 gzip JSON（traceEvents），可用 Chrome DevTools Performance 面板或脚本 analyzeTrace 离线复核；每次 measured 样本独立 trace 文件。',
    ],
    summary: {},
    exit_code: 0,
  }

  const allSamples = []
  try {
    for (const size of SIZES) {
      const dataset = makeJobsDataset(size, seedJobs)
      for (const viewport of VIEWPORTS) {
        let defs = makeScenarioDefs(dataset, size, viewport, PHASE)
        if (ONLY) defs = defs.filter((d) => ONLY.some((x) => d.id === x || d.id.includes(x)))
        for (const def of defs) {
          process.stdout.write(`[jobs-perf] ${PHASE} ${def.id} ... `)
          const samples = []
          let warmupDone = 0
          for (let i = 0; i < WARMUP; i++) {
            const s = await runSample(browser, def, i + 1, false, PHASE, { dataset, traceDir: TRACE_DIR })
            samples.push(s)
            warmupDone += 1
          }
          for (let i = 0; i < MEASURED; i++) {
            const s = await runSample(browser, def, i + 1, true, PHASE, { dataset, traceDir: TRACE_DIR })
            samples.push(s)
          }
          const agg = aggregateScenario(def, samples)
          report.scenarios.push(agg)
          allSamples.push(...samples)
          const errs = samples.filter((s) => s.error)
          if (errs.length) failures.push({ id: 'SAMPLE-ERROR', scenario: def.id, message: `${errs.length}/${samples.length} 样本执行失败：${String(errs[0].error).slice(0, 220)}` })
          if (agg.measured_runs_ok !== MEASURED) failures.push({ id: 'SAMPLE-COUNT', scenario: def.id, message: `有效 measured=${agg.measured_runs_ok} ≠ ${MEASURED}` })
          if (!NO_TRACE && agg.trace.traced_samples !== MEASURED) failures.push({ id: 'TRACE-MISSING', scenario: def.id, message: `trace 样本数 ${agg.trace.traced_samples} ≠ ${MEASURED}` })
          const p = agg.stats.primary_phase_ms
          const lt = agg.stats.long_task_max_ms
          const dom = agg.stats.dom_nodes
          console.log(`median=${p.median}ms p95=${p.p95}ms max=${p.max}ms | load=${agg.stats.load_ms.median}ms | LTmax=${lt.median}/${lt.max}ms | DOM=${dom.median} | INP=${agg.stats.inp_ms.median ?? 'n/a'} | trace=${agg.trace.traced_samples}/${MEASURED}`)
        }
      }
    }
  } finally {
    await browser.close().catch(() => {})
  }

  // 对比（可选）
  if (COMPARE_PATH && existsSync(COMPARE_PATH)) {
    try {
      const before = JSON.parse(readFileSync(COMPARE_PATH, 'utf8'))
      const beforeMap = new Map((before.scenarios || []).map((s) => [s.id, s]))
      const rows = []
      for (const a of report.scenarios) {
        const b = beforeMap.get(a.id)
        if (!b) continue
        const keys = ['primary_phase_ms', 'load_ms', 'load_api_wait_ms', 'load_api_count', 'primary_api_wait_ms', 'primary_api_count', 'inp_ms', 'event_timing_max_ms', 'long_task_max_ms', 'long_task_total_ms', 'long_task_count', 'loaf_max_ms', 'dom_nodes', 'js_heap_used_mb', 'first_screen_jobs_api_requests', 'first_screen_jobs_api_returned_items']
        const metrics = {}
        for (const k of keys) {
          const bv = b.stats?.[k] || {}
          const av = a.stats?.[k] || {}
          metrics[k] = {
            label: av.label || bv.label || k,
            before: { n: bv.n ?? null, median: bv.median ?? null, p95: bv.p95 ?? null, max: bv.max ?? null },
            after: { n: av.n ?? null, median: av.median ?? null, p95: av.p95 ?? null, max: av.max ?? null },
            delta_median_abs: typeof bv.median === 'number' && typeof av.median === 'number' ? round(av.median - bv.median) : null,
            delta_median_pct: typeof bv.median === 'number' && bv.median !== 0 && typeof av.median === 'number' ? round(((av.median - bv.median) / bv.median) * 100, 1) : null,
            delta_max_abs: typeof bv.max === 'number' && typeof av.max === 'number' ? round(av.max - bv.max) : null,
          }
        }
        rows.push({ scenario: a.id, kind: a.kind, size: a.size, viewport: a.viewport.name, data_source_before: b.data_source?.kind, data_source_after: a.data_source?.kind, before_phase: before.phase, after_phase: PHASE, metrics })
      }
      report.comparison = {
        baseline_from: path.relative(REPO, COMPARE_PATH).replace(/\\/g, '/'),
        baseline_phase: before.phase,
        after_phase: PHASE,
        note: '绝对值对比（median/P95/max）；before/after 各 n≥5 独立新 context 样本。baseline 与 after 的构建标识见各自 build_identity；不把 mock 任务列表当真实数据。',
        rows,
      }
    } catch (e) {
      warnings.push({ id: 'COMPARE-FAILED', message: String(e.message || e).slice(0, 240) })
    }
  }

  // 汇总
  const baselineChunk = baselineJs ? path.basename(baselineJs.path) : null
  for (const s of report.scenarios) {
    for (const sm of s.samples || []) {
      if (!sm.index_chunk || !baselineChunk) continue
      if (PHASE === 'baseline' && sm.index_chunk !== baselineChunk) {
        failures.push({ id: 'SAMPLE-WRONG-BUILD', scenario: s.id, rep: sm.rep, message: `baseline 样本加载了 ${sm.index_chunk}（期望 ${baselineChunk}）；该样本无效，需重跑` })
      }
      if (PHASE === 'after' && sm.index_chunk === baselineChunk) {
        failures.push({ id: 'SAMPLE-STILL-BASELINE', scenario: s.id, rep: sm.rep, message: `after 样本仍加载 baseline chunk ${baselineChunk}` })
      }
    }
  }
  const flat = report.scenarios.map((s) => ({ scenario: s.id, kind: s.kind, size: s.size, viewport: s.viewport.name, ok: s.measured_runs_ok, n: MEASURED, primary_median_ms: s.stats.primary_phase_ms.median, primary_p95_ms: s.stats.primary_phase_ms.p95, primary_max_ms: s.stats.primary_phase_ms.max, load_median_ms: s.stats.load_ms.median, long_task_max_ms: s.stats.long_task_max_ms.max, dom_median: s.stats.dom_nodes.median, heap_median_mb: s.stats.js_heap_used_mb.median, inp_median_ms: s.stats.inp_ms.median, trace_files: s.trace.files.length }))
  report.summary = {
    phase: PHASE,
    scenarios: report.scenarios.length,
    expected_scenarios: SIZES.length * VIEWPORTS.length * SCENARIO_KINDS.length,
    warmup_runs: WARMUP,
    measured_runs: MEASURED,
    valid_measured_samples: allSamples.filter((s) => s.measured && !s.error).length,
    anomalies: allSamples.filter((s) => s.error || s.trace_error).map((s) => ({ scenario: s.scenario, rep: s.rep, measured: s.measured, error: s.error, trace_error: s.trace_error })),
    rows: flat,
    trace_files: flat.reduce((a, r) => a + r.trace_files, 0),
  }
  report.exit_code = failures.length ? 1 : 0
  report.completed_at = new Date().toISOString()
  Object.assign(report, sourceReportFields(sourceStart, collectSourceState({ exclude: excludes })))

  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log('--- jobs perf summary ---')
  console.log(`phase=${PHASE} scenarios=${flat.length}/${report.summary.expected_scenarios} valid_measured=${report.summary.valid_measured_samples} trace_files=${report.summary.trace_files} failures=${failures.length} exit=${report.exit_code}`)
  console.log(`build: served_js=${servedJs?.sha256 || 'n/a'} baseline_snapshot_js=${baselineJs?.sha256 || 'n/a'} matches_baseline=${servedMatchesBaseline}`)
  for (const [k, v] of Object.entries(failures)) console.log(`FAIL [${v.id}] ${v.scenario || ''}: ${v.message}`)
  console.log('JSON: ' + OUT)
  process.exitCode = report.exit_code
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 2
})
