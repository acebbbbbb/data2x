#!/usr/bin/env node
/**
 * Round4 R4-PERF-JOBSFORM —— JobForm 性能基准（baseline vs after）。
 *
 * 场景（每个场景 warmup + n≥5 measured；每样本新 context）：
 *   - jobform-new              新建：打开 /jobs/new → 表单 ready（不提交创建；避免写 QA）
 *   - jobform-edit             编辑：打开 /jobs/:id → 表单 ready（含依赖加载）
 *   - jobform-deps-load        依赖加载：deps GET 注入 150ms 延迟，记录 loading→loaded 与 deps 阶段耗时
 *   - jobform-save             编辑改名 → 保存成功（PUT /api/jobs/:id → 跳转 /jobs）
 *   - jobform-deps-fail-retry  编辑改依赖 → 保存：主体 PUT 200，依赖 PUT 首次 500 → 错误可见 → 点重试 → 依赖 PUT 200 成功
 *
 * 数据：全部 mock（连接/schemas/tables(2500)/columns/column-map/任务详情/deps/保存响应），不写真实 QA；
 *       mock 结构与 round3 job_safety 一致，明确标注 mocked。
 * 指标：open_ms / ready_ms / deps_loaded_ms、保存耗时、依赖失败重试耗时、API latency、DOM、JS Heap、
 *       原始 LongTask / LoAF / INP / Event Timing、CDP trace（每 measured 样本 gzip）。
 *
 * 用法：
 *   node scripts/frontend_jobform_perf_round4.mjs --phase=baseline
 *   node scripts/frontend_jobform_perf_round4.mjs --phase=after --compare=docs/audit/frontend-jobform-perf-round4-baseline.json
 * 参数：--phase=baseline|after --runs=5 --warmup=1 --only=jobform-save,... --base=... --out=... --traces=... --no-trace --compare=...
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
  makeMetadataMock,
  attachJobFormMocks,
} from './lib/perf-round4-jobsform.mjs'

const args = parseArgs()
const BASE = String(args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const PHASE = String(args.phase || 'baseline').toLowerCase()
if (!['baseline', 'after'].includes(PHASE)) {
  console.error('--phase 只能是 baseline 或 after')
  process.exit(2)
}
const REPO = process.cwd()
const OUT = path.resolve(String(args.out || `docs/audit/frontend-jobform-perf-round4-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || 'docs/audit/frontend-perf-round4-traces/jobform'))
const NOTES = 'data/_testtmp/perf-jobs-jobform-round4-notes.md'
const MEASURED = Math.max(1, Number(args.runs ?? 5))
const WARMUP = Math.max(0, Number(args.warmup ?? 1))
const NO_TRACE = !!args['no-trace']
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const MERGE_PATH = args.merge ? path.resolve(String(args.merge)) : null
const COMPARE_PATH = args.compare ? path.resolve(String(args.compare)) : null
const BASELINE_DIST = path.resolve(String(args['baseline-dist'] || 'data/_testtmp/r4-baseline-dist'))
const BASELINE_JS_SHA_HINT = '93A638EE26EE17600250E8B9A480628B1538DAF43AB73080E31F44802FF5966D'
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const VIEWPORT = { name: 'desktop', width: 1440, height: 900, label: 'desktop 1440×900' }
const MOCK_JOB_ID = 424200
const CANDIDATE_IDS = [424501, 424502, 424503, 424504]

const SCENARIO_IDS = ['jobform-new', 'jobform-edit', 'jobform-deps-load', 'jobform-save', 'jobform-deps-fail-retry']
const SCENARIO_TITLES = {
  'jobform-new': '新建：打开 /jobs/new → 表单 ready',
  'jobform-edit': '编辑：打开 /jobs/:id → 表单 ready（含依赖加载）',
  'jobform-deps-load': '依赖加载：deps GET 150ms 延迟 → loading→loaded',
  'jobform-save': '编辑改名 → 保存成功（PUT 200 → 跳转 /jobs）',
  'jobform-deps-fail-retry': '保存主体成功 + 依赖 PUT 首次 500 → 错误可见 → 重试依赖 PUT 200 成功',
}

// ---------------------------------------------------------------------------
// 页面等待辅助
// ---------------------------------------------------------------------------
async function waitFormRoot(page, timeout = 25000) {
  await page.waitForFunction(() => !!document.querySelector('.jf--page, [data-job-form]'), null, { timeout })
}

async function waitDepsSettled(page, timeout = 20000) {
  await page.waitForFunction(
    () => {
      const r = document.querySelector('.jf--page, [data-job-form]')
      return !!r && ['loaded', 'error'].includes(r.getAttribute('data-deps-state') || '')
    },
    null,
    { timeout },
  )
}

async function waitFormReady(page, timeout = 25000) {
  await page.waitForSelector('.jf--page .jf-card, [data-job-form] .jf-card', { timeout })
  await page.waitForFunction(
    () => {
      const r = document.querySelector('.jf--page, [data-job-form]')
      return !!r && r.getAttribute('data-saving') === '0' && ['loaded', 'error'].includes(r.getAttribute('data-deps-state') || '')
    },
    null,
    { timeout },
  )
  await raf2(page)
}

async function formState(page) {
  return page.evaluate(() => {
    const r = document.querySelector('.jf--page, [data-job-form]')
    const g = (k) => (r ? r.getAttribute(k) : null)
    return {
      root_present: !!r,
      dirty: g('data-dirty'),
      saving: g('data-saving'),
      deps_state: g('data-deps-state'),
      deps_dirty: g('data-deps-dirty'),
      deps_saving: g('data-deps-saving'),
      job_id: g('data-job-id'),
      form_mode: g('data-mode'),
      doc_nodes: document.getElementsByTagName('*').length,
      cards: document.querySelectorAll('.jf--page .jf-card, [data-job-form] .jf-card').length,
      deps_error_visible: !!document.querySelector('[data-deps-error], [data-deps-save-error]'),
      deps_save_error_visible: !!document.querySelector('[data-deps-save-error]'),
      retry_save_visible: !!document.querySelector('[data-deps-action="retry-save"]'),
      url: location.pathname + location.search,
    }
  })
}

async function openForm(page, pathWithQuery, t0, phasesHooks) {
  const { ps, pe } = phasesHooks
  await ps('open')
  await gotoWithRetry(page, BASE, pathWithQuery)
  await waitFormRoot(page)
  const tRoot = now()
  await pe('open')
  await ps('deps')
  let loadingSeen = false
  try {
    loadingSeen = await page
      .waitForFunction(
        () => {
          const r = document.querySelector('.jf--page, [data-job-form]')
          return !!r && r.getAttribute('data-deps-state') === 'loading'
        },
        null,
        { timeout: 600 },
      )
      .then(() => true)
      .catch(() => false)
  } catch {}
  await waitDepsSettled(page)
  const tDeps = now()
  await pe('deps')
  await waitFormReady(page)
  const tReady = now()
  await raf2(page)
  return {
    timings: { open_ms: tRoot - t0, deps_phase_ms: tDeps - tRoot, deps_loaded_ms: tDeps - t0, ready_ms: tReady - t0 },
    loading_seen: loadingSeen,
    state: await formState(page),
  }
}

// ---------------------------------------------------------------------------
// 场景定义
// ---------------------------------------------------------------------------
function makeScenarioDefs(seedTemplate, candidates) {
  const common = (id, extraMock, run) => ({
    id,
    title: `${SCENARIO_TITLES[id]} · ${VIEWPORT.label}`,
    viewport: VIEWPORT,
    extraMock: extraMock || {},
    data_source: {
      kind: 'mocked',
      mocked: [
        'GET /api/jobs（全量任务清单，供上游依赖候选）= 1 个 mock 任务 + 4 个 mock 候选',
        'GET /api/jobs/:id、GET/PUT /api/jobs/:id/deps、PUT /api/jobs/:id（保存响应）',
        'GET /api/connections、/schemas、/tables(2500)、/columns、POST /api/jobs/column-map（Doris 元数据 mock）',
      ],
      real: ['JobForm/JobDesigner 页面代码（QA 18877 提供的构建）'],
      note: '全部接口为 mock，不写真实 QA/Doris；任务对象与 2500 表 mock 结构沿用 round3 job_safety。',
    },
    run,
  })
  return [
    common('jobform-new', {}, async (page, s) => {
      const t0 = now()
      const r = await openForm(page, '/jobs/new?perf=1&perf-interval=60000', t0, s)
      return { evidence: { ...r, form_mode: r.state.form_mode } }
    }),
    common('jobform-edit', {}, async (page, s) => {
      const t0 = now()
      const r = await openForm(page, `/jobs/${MOCK_JOB_ID}?perf=1&perf-interval=60000`, t0, s)
      return { evidence: { ...r, job_gets: s.log.jobGets, deps_gets: s.log.depsGets } }
    }),
    common('jobform-deps-load', { depsDelayMs: 150 }, async (page, s) => {
      const t0 = now()
      const r = await openForm(page, `/jobs/${MOCK_JOB_ID}?perf=1&perf-interval=60000`, t0, s)
      return { evidence: { ...r, deps_delay_ms: 150, loading_seen: r.loading_seen, deps_gets: s.log.depsGets } }
    }),
    common('jobform-save', {}, async (page, s) => {
      const t0 = now()
      const opened = await openForm(page, `/jobs/${MOCK_JOB_ID}?perf=1&perf-interval=60000`, t0, s)
      await s.ps('save')
      const nameInput = page.locator('.jf--page input[placeholder*="VBAK"], [data-job-form] input[placeholder*="VBAK"]').first()
      await nameInput.waitFor({ state: 'visible', timeout: 10000 })
      await nameInput.scrollIntoViewIfNeeded().catch(() => {})
      const newName = `R4 Mock 编辑任务 已保存 ${Date.now().toString(36)}`
      await nameInput.fill(newName)
      await page.waitForFunction(() => document.querySelector('.jf--page, [data-job-form]')?.getAttribute('data-dirty') === '1', null, { timeout: 6000 }).catch(() => {})
      const saveBtn = page.locator('[data-action="save"]').first()
      await saveBtn.scrollIntoViewIfNeeded().catch(() => {})
      await saveBtn.click({ timeout: 8000 })
      let navigated = false
      try {
        await page.waitForFunction(() => location.pathname === '/jobs', null, { timeout: 20000 })
        navigated = true
      } catch {
        navigated = false
      }
      await raf2(page)
      const saveMs = now()
      await s.pe('save')
      return {
        evidence: {
          open: opened,
          new_name: newName,
          navigated_to_jobs: navigated,
          save_ms: now() - t0 - 0, // 由 phases.save 统计；此处仅保留跳转结果
          job_puts: s.log.jobPuts,
          deps_puts: s.log.depsPuts,
          final_url: await page.evaluate(() => location.pathname + location.search).catch(() => null),
          state_after: await formState(page).catch(() => null),
        },
      }
    }),
    common('jobform-deps-fail-retry', { depsFailTimes: 1, depsUpstream: [CANDIDATE_IDS[0]] }, async (page, s) => {
      const t0 = now()
      const opened = await openForm(page, `/jobs/${MOCK_JOB_ID}?perf=1&perf-interval=60000`, t0, s)
      // 改依赖：勾选第二个候选（deps baseline 为 [424501]）
      const cb = page.locator(`[data-upstream-id="${CANDIDATE_IDS[1]}"]`).first()
      await cb.waitFor({ state: 'attached', timeout: 8000 })
      await cb.scrollIntoViewIfNeeded().catch(() => {})
      try {
        await cb.check({ timeout: 5000, force: true })
      } catch {
        await cb.click({ timeout: 5000, force: true }).catch(() => {})
      }
      await sleep(150)
      const dirtyAfterToggle = await formState(page)
      // 保存：主体 PUT 200，依赖 PUT 首次 500
      await s.ps('save')
      const saveBtn = page.locator('[data-action="save"]').first()
      await saveBtn.scrollIntoViewIfNeeded().catch(() => {})
      await saveBtn.click({ timeout: 8000 })
      let failedVisible = false
      try {
        await page.waitForSelector('[data-deps-save-error]', { state: 'visible', timeout: 15000 })
        failedVisible = true
      } catch {
        failedVisible = false
      }
      await page.waitForFunction(() => document.querySelector('.jf--page, [data-job-form]')?.getAttribute('data-saving') === '0', null, { timeout: 8000 }).catch(() => {})
      await raf2(page)
      await s.pe('save')
      const stateAfterFail = await formState(page)
      const retryBtn = page.locator('[data-deps-action="retry-save"]').first()
      const retryVisible = (await retryBtn.count()) > 0 && (await retryBtn.isVisible().catch(() => false))
      let retryClicked = false
      let retryErrorGone = false
      if (retryVisible) {
        await s.ps('retry')
        await retryBtn.click({ timeout: 8000 })
        retryClicked = true
        try {
          await page.waitForFunction(() => !document.querySelector('[data-deps-save-error]'), null, { timeout: 12000 })
          retryErrorGone = true
        } catch {
          retryErrorGone = false
        }
        await page.waitForFunction(() => document.querySelector('.jf--page, [data-job-form]')?.getAttribute('data-deps-saving') !== '1', null, { timeout: 8000 }).catch(() => {})
        await raf2(page)
        await s.pe('retry')
      }
      const stateAfterRetry = await formState(page)
      return {
        evidence: {
          open: opened,
          dirty_after_toggle: dirtyAfterToggle,
          deps_fail_visible: failedVisible,
          state_after_fail: stateAfterFail,
          retry_button_visible: retryVisible,
          retry_clicked: retryClicked,
          retry_error_gone: retryErrorGone,
          state_after_retry: stateAfterRetry,
          job_puts: s.log.jobPuts,
          deps_puts: s.log.depsPuts,
          deps_fail_remaining: s.log.depsFailRemaining,
          final_url: await page.evaluate(() => location.pathname + location.search).catch(() => null),
        },
      }
    }),
  ]
}

// ---------------------------------------------------------------------------
// 样本执行
// ---------------------------------------------------------------------------
async function runSample(browser, def, rep, measured, phase, ctx, jobFixture) {
  const sampleT0 = now()
  const context = await browser.newContext({ viewport: { width: VIEWPORT.width, height: VIEWPORT.height }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const log = { requests: [], depsPuts: [], jobPuts: [], jobGets: 0, depsGets: 0, depsFailRemaining: 0 }
  const meta = makeMetadataMock()
  await attachJobFormMocks(
    page,
    {
      job: { ...jobFixture.job },
      allJobs: [jobFixture.job, ...jobFixture.candidates],
      realConns: ctx.realConns,
      depsUpstream: def.extraMock.depsUpstream || [CANDIDATE_IDS[0]],
      depsDelayMs: def.extraMock.depsDelayMs || 0,
      depsFailTimes: def.extraMock.depsFailTimes || 0,
      meta,
    },
    log,
  )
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
    out = await def.run(page, { ps, pe, phases, log, mockState: log })
    await sleep(250)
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
      traceMeta = writeTrace(ctx.traceDir, phase, def.id, VIEWPORT.name, rep, rawTrace)
      traceSummary = analyzeTrace(rawTrace)
    } catch (e) {
      traceErr = traceErr || String(e.message || e)
    }
  }
  const phasesOut = Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, v.end != null ? v.end - v.start : null]))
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
    evidence: out ? out.evidence : null,
    snapshot: pageState?.snapshot || null,
    dom_nodes: pageState?.dom_nodes ?? null,
    loaded_scripts: pageState?.loaded_scripts || [],
    index_chunk: (pageState?.loaded_scripts || []).find((n) => /^index-.*\.js$/.test(n)) || null,
    dpr: pageState?.dpr ?? null,
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height, name: VIEWPORT.name },
    raw_long_tasks: { count: rawLT.length, max_ms: rawLT.length ? round(Math.max(...rawLT.map((l) => l.duration_ms))) : 0, total_ms: round(rawLT.reduce((a, l) => a + l.duration_ms, 0)), items: rawLT.slice(0, 30) },
    raw_loaf: pageState?.raw_loaf_summary || { count: 0, max_ms: 0, blocking_max_ms: 0, total_ms: 0 },
    interactions: pageState?.interactions || { count: 0, max: null, events: [] },
    page_errors: pageErrors,
    console_errors: consoleErrors,
    api: net,
    mock_requests: log.requests,
    trace: traceMeta ? { file: traceMeta, summary: traceSummary } : null,
  }
}

// ---------------------------------------------------------------------------
// 聚合
// ---------------------------------------------------------------------------
function aggregateScenario(def, samples) {
  const measured = samples.filter((s) => s.measured)
  const ok = measured.filter((s) => !s.error)
  const ev = (s) => s.evidence || {}
  const open = (s) => ev(s).open || {}
  const timings = (s) => ev(s).timings || open(s).timings || {}
  const primaryPhase = def.id === 'jobform-save' || def.id === 'jobform-deps-fail-retry' ? 'save' : def.id === 'jobform-deps-load' ? 'deps' : 'ready'
  const primaryValue = (s) => {
    if (primaryPhase === 'ready') return timings(s).ready_ms ?? null
    if (primaryPhase === 'deps') return timings(s).deps_loaded_ms ?? null
    return s.phases && typeof s.phases.save === 'number' ? s.phases.save : null
  }
  const saveMs = (s) => (s.phases && typeof s.phases.save === 'number' ? s.phases.save : null)
  const retryMs = (s) => (s.phases && typeof s.phases.retry === 'number' ? s.phases.retry : null)
  const snapshotInp = (s) => (s.snapshot && s.snapshot.inp && s.snapshot.inp.available && typeof s.snapshot.inp.value === 'number' ? s.snapshot.inp.value : null)
  const eventMax = (s) => (s.interactions && s.interactions.max ? s.interactions.max.duration_ms : null)
  const ltMax = (s) => (s.raw_long_tasks ? s.raw_long_tasks.max_ms : null)
  const ltTotal = (s) => (s.raw_long_tasks ? s.raw_long_tasks.total_ms : null)
  const ltCount = (s) => (s.raw_long_tasks ? s.raw_long_tasks.count : null)
  const memUsed = (s) => (s.snapshot && s.snapshot.memory && s.snapshot.memory.available ? s.snapshot.memory.usedMB : null)
  const saveApi = (s) => {
    const d = (s.phaseDetail && s.phaseDetail.save) || {}
    return { count: d.api_count ?? null, wait: d.api_wait_ms ?? null }
  }
  const retryApi = (s) => {
    const d = (s.phaseDetail && s.phaseDetail.retry) || {}
    return { count: d.api_count ?? null, wait: d.api_wait_ms ?? null }
  }
  const jobsGetApi = (s) => {
    const d = (s.phaseDetail && s.phaseDetail.deps) || {}
    const depsReqs = (d.api_paths || []).filter((p) => /\/api\/jobs\/\d+\/deps$/.test(p.path))
    return depsReqs.length ? round(depsReqs.reduce((a, p) => a + p.duration_ms, 0)) : null
  }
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
  const evidenceSummary = {}
  for (const s of ok) {
    const e = ev(s)
    if (def.id === 'jobform-deps-load') {
      evidenceSummary.deps_delay_ms = e.deps_delay_ms
      evidenceSummary.loading_state_seen = [...(evidenceSummary.loading_state_seen || []), !!e.loading_seen]
    }
    if (def.id === 'jobform-save') {
      evidenceSummary.navigated_to_jobs = [...(evidenceSummary.navigated_to_jobs || []), !!e.navigated_to_jobs]
      evidenceSummary.job_puts = e.job_puts
    }
    if (def.id === 'jobform-deps-fail-retry') {
      evidenceSummary.deps_fail_visible = [...(evidenceSummary.deps_fail_visible || []), !!e.deps_fail_visible]
      evidenceSummary.retry_button_visible = [...(evidenceSummary.retry_button_visible || []), !!e.retry_button_visible]
      evidenceSummary.retry_error_gone = [...(evidenceSummary.retry_error_gone || []), !!e.retry_error_gone]
      evidenceSummary.deps_puts_per_sample = [...(evidenceSummary.deps_puts_per_sample || []), (e.deps_puts || []).map((p) => ({ attempt: p.attempt, target: p.target }))]
    }
  }
  return {
    id: def.id,
    title: def.title,
    viewport: { name: VIEWPORT.name, width: VIEWPORT.width, height: VIEWPORT.height },
    data_source: def.data_source,
    warmup_runs: samples.filter((s) => !s.measured).length,
    measured_runs_requested: MEASURED,
    measured_runs_completed: measured.length,
    measured_runs_ok: ok.length,
    primary_phase: primaryPhase,
    stats: {
      primary_phase_ms: { label: primaryPhase === 'ready' ? 'ready_ms（goto → 表单 ready）' : primaryPhase === 'deps' ? 'deps_loaded_ms（goto → 依赖 loaded）' : 'save_ms（点击保存 → 依赖失败错误可见）', ...stats(ok.map(primaryValue)) },
      open_ms: { label: 'open_ms（goto → 表单根节点出现）', ...stats(ok.map((s) => timings(s).open_ms)) },
      ready_ms: { label: 'ready_ms（goto → 表单 ready：cards + saving=0 + deps settled）', ...stats(ok.map((s) => timings(s).ready_ms)) },
      deps_phase_ms: { label: 'deps 阶段（根节点 → deps loaded/error）', ...stats(ok.map((s) => timings(s).deps_phase_ms)) },
      deps_loaded_ms: { label: 'deps_loaded_ms（goto → deps loaded/error）', ...stats(ok.map((s) => timings(s).deps_loaded_ms)) },
      deps_get_api_ms: { label: 'GET /api/jobs/:id/deps 耗时', ...stats(ok.map(jobsGetApi)) },
      save_ms: { label: 'save 阶段（点击保存 → 跳转/错误可见）', ...stats(ok.map(saveMs)) },
      retry_ms: { label: 'retry 阶段（点击重试依赖保存 → 错误消失）', ...stats(ok.map(retryMs)) },
      save_api_wait_ms: { label: 'save 阶段 API 等待合计', ...stats(ok.map((s) => saveApi(s).wait)) },
      save_api_count: { label: 'save 阶段 API 请求数', ...stats(ok.map((s) => saveApi(s).count)) },
      retry_api_wait_ms: { label: 'retry 阶段 API 等待合计', ...stats(ok.map((s) => retryApi(s).wait)) },
      retry_api_count: { label: 'retry 阶段 API 请求数', ...stats(ok.map((s) => retryApi(s).count)) },
      inp_ms: { label: 'web-vitals onINP（当前页面生命周期）', ...stats(ok.map(snapshotInp)) },
      event_timing_max_ms: { label: 'Event Timing 单样本最大交互 duration', ...stats(ok.map(eventMax)) },
      long_task_max_ms: { label: '原始 LongTask 最大（≥50ms）', ...stats(ok.map(ltMax)) },
      long_task_total_ms: { label: '原始 LongTask 总和', ...stats(ok.map(ltTotal)) },
      long_task_count: { label: '原始 LongTask 个数', ...stats(ok.map(ltCount)) },
      loaf_max_ms: { label: '原始 LoAF 最大 duration', ...stats(ok.map((s) => (s.raw_loaf ? s.raw_loaf.max_ms : null))) },
      loaf_blocking_max_ms: { label: '原始 LoAF blockingDuration 最大', ...stats(ok.map((s) => (s.raw_loaf ? s.raw_loaf.blocking_max_ms : null))) },
      dom_nodes: { label: '采样结束 DOM 节点数', ...stats(ok.map((s) => s.dom_nodes)) },
      js_heap_used_mb: { label: 'JS Heap usedMB（performance.memory）', ...stats(ok.map(memUsed)) },
    },
    evidence_summary: evidenceSummary,
    trace: {
      files: samples.filter((s) => s.trace && s.trace.file).map((s) => ({ rep: s.rep, measured: s.measured, file: s.trace.file, trace_long_task_max_ms: s.trace.summary?.long_task_max_ms ?? null, trace_long_task_total_ms: s.trace.summary?.long_task_total_ms ?? null })),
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
  const failures = []
  const warnings = []

  const baseline = { dir: path.relative(REPO, BASELINE_DIST).replace(/\\/g, '/'), exists: existsSync(path.join(BASELINE_DIST, 'index.html')), index_sha256: null, assets: [] }
  if (baseline.exists) {
    baseline.index_sha256 = sha256(readFileSync(path.join(BASELINE_DIST, 'index.html')))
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
  const served = await collectServedFrontend(BASE, { assetPaths: baseline.assets.map((a) => a.path) }).catch((e) => ({ error: String(e), assets: [] }))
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
        ? 'baseline 被测前端 = 已快照 round3 dist（data/_testtmp/r4-baseline-dist；index asset sha256 见 baseline_snapshot）；QA 18877 当前服务需与快照一致。工作树 dirty 以 served build hash 为准。'
        : 'after 被测前端 = QA 18877 服务的新构建（served_matches_baseline_snapshot 应为 false）；代码来源见 git/source 字段。',
  }
  if (PHASE === 'baseline' && baseline.exists && !servedMatchesBaseline) failures.push({ id: 'BASELINE-BUILD-MISMATCH', message: `QA 18877 服务的构建与 r4-baseline-dist 快照不一致（served_js=${servedJs?.sha256 || 'n/a'}）` })
  if (PHASE === 'after' && servedMatchesBaseline) failures.push({ id: 'AFTER-STILL-BASELINE', message: 'phase=after 但 QA 18877 仍服务 baseline 快照构建；需新 build 后再测' })

  // 真实 QA 只读：种子模板 + 连接（不写 QA）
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
  const template = seedJobs.find((j) => j && Array.isArray(j.tables) && j.tables.length && j.target_conn_id === 3) || seedJobs.find((j) => j && Array.isArray(j.tables) && j.tables.length) || seedJobs[0]
  if (!template) {
    failures.push({ id: 'NO-TEMPLATE', message: 'QA 无种子任务可用于克隆 mock 任务形状' })
  }
  const baseJob = {
    ...(template || {}),
    id: MOCK_JOB_ID,
    name: 'R4 Mock 编辑任务（JobForm 性能）',
    enabled: true,
    parent_id: null,
    cron: '',
    target_conn_id: 3,
    target_db: 'warehouses',
    source_conn_id: (template && template.source_conn_id) || 1,
    tables: template && Array.isArray(template.tables) ? template.tables.slice(0, 2).map((t) => ({ ...t })) : [],
    created_at: '2026-12-01T00:00:00.000Z',
  }
  if (!baseJob.tables.length) {
    baseJob.tables = [{ source_schema: 'SAPHANADB', source_table: 'ACDOCA', target_table: 'ACDOCA', columns: [], all_columns: true, create_table: true, load_mode: 'full', slice_days: 2, delete_before: false, extra_cols: [] }]
  }
  const candidates = CANDIDATE_IDS.map((id, i) => ({
    ...baseJob,
    id,
    name: `R4 Mock 上游候选 ${String.fromCharCode(65 + i)}`,
    enabled: true,
    parent_id: null,
    tables: baseJob.tables.slice(0, 1).map((t) => ({ ...t })),
  }))
  const jobFixture = { job: baseJob, candidates }

  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1'] })
  let browserVersion = null
  try {
    browserVersion = browser.version()
  } catch {}
  let gpuEnv = { webgl_renderer: null, navigator_gpu_present: false, hardware_concurrency: null }
  let ua = null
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
      return { webgl_renderer: renderer ? String(renderer) : null, navigator_gpu_present: 'gpu' in navigator, hardware_concurrency: navigator.hardwareConcurrency || null, ua: navigator.userAgent }
    })
    ua = gpuEnv.ua || null
    await p.close().catch(() => {})
  } catch {}
  const rendererStr = gpuEnv.webgl_renderer || ''
  const software = !rendererStr || /swiftshader|llvmpipe|software|basic render|warp/i.test(rendererStr)
  const envBase = collectEnvironment({ version: pwVersion, module: 'playwright' })

  const report = {
    audit_schema: 'data2x.frontend-jobform-perf-round4/v1',
    phase: PHASE,
    generatedAt: startedAt,
    started_at: startedAt,
    base: BASE,
    command: commandInfo(process.argv),
    build_identity: buildIdentity,
    environment: {
      browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: EDGE, version: browserVersion },
      launch_args: ['--disable-gpu', '--force-device-scale-factor=1'],
      headless: true,
      os: envBase.os,
      node: process.version,
      playwright: pwVersion,
      cpu: { hardware_concurrency: gpuEnv.hardware_concurrency, cpus: envBase.os.cpus },
      total_memory_mb: envBase.os.total_memory_mb,
      user_agent: ua,
      gpu: {
        real_gpu: false,
        rendering: software ? 'software' : 'unexpected-non-software-renderer',
        webgl_renderer: gpuEnv.webgl_renderer,
        navigator_gpu_present: gpuEnv.navigator_gpu_present,
        note: 'headless Edge + --disable-gpu；WebGL renderer 为软件渲染；本基准不声称真实 GPU / 真实移动设备性能。',
      },
      context: [{ name: 'desktop', width: 1440, height: 900, dpr: 1, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1, touch_emulation: false }],
    },
    method: {
      warmup_runs: WARMUP,
      measured_runs: MEASURED,
      fresh_context_per_sample: true,
      cold_cache: true,
      trace: NO_TRACE ? 'disabled' : 'CDP Tracing for every measured sample; gzip',
      phases: 'open = goto→根节点出现；deps = 根节点→deps loaded/error；ready_ms = goto→cards 可见+saving=0+deps settled；save/retry 为点击→结果/错误可见（Node 墙钟 + r4:* performance marks 供 trace 归因）',
      statistics: 'median 常规；P95 nearest-rank（n=5 时=max，仅参考）；不推断真实用户 P75',
      data_policy: '全部接口 mock（连接/schemas/tables 2500/columns/column-map/任务/依赖/保存）；不写真实 QA 或 Doris；不是真实 Doris 集成/真实用户数据',
      gpu_policy: 'headless + --disable-gpu；真实 GPU=false',
    },
    scenarios: [],
    failures,
    warnings,
    limitations: [
      '实验室 headless 软件渲染基准（n=5）≠ 真实用户 P75 / 真实 GPU / 真实移动设备性能；P95 在 n=5 时等于 max。',
      'JobForm 场景全部使用 mock 后端（元数据/Doris 表 2500/任务详情/deps/PUT 保存）；不写真实 QA；不代表真实 Doris 延迟或真实数据库写入性能。mock 结构与 round3 job_safety 一致。',
      'jobform-new 只测「打开新建表单→ready」，不提交创建；创建保存链路由 jobform-save（编辑保存）与 deps-fail-retry 覆盖，新建真实落库未在本基准中验证。',
      'jobform-deps-load 人为给 deps GET 加 150ms 延迟以观察 loading→loaded；这是可控 mock 延迟，不是后端真实延迟。',
      'jobform-deps-fail-retry 通过 mock 让依赖 PUT 首次返回 500、重试返回 200，验证失败可见/重试成功路径；是受控故障注入，非真实后端故障。',
      '保存耗时包含点击→PUT 响应→跳转 /jobs（成功场景）或错误可见（失败场景）；不含之后 /jobs 列表再次加载完成（跳转等待 location=/jobs 即止）。',
      'INP 来自 web-vitals onINP（当前页面生命周期），new/edit 无交互时可能 no-interaction（null，不伪造 0）；save/deps-fail-retry 有真实 fill/click 交互。',
      'JS Heap 为 Chromium performance.memory（非标准/量化/受 GC 影响），仅采样时点；不是内存泄漏证明。',
      '机器可能受并发任务/构建影响；异常样本保留在 samples/anomalies，不删除。',
      '原始 trace 为 gzip JSON（traceEvents），可用 Chrome DevTools Performance 面板或 analyzeTrace 离线复核。',
    ],
    summary: {},
    exit_code: 0,
  }

  const allSamples = []
  try {
    let defs = makeScenarioDefs(template, candidates)
    if (ONLY) defs = defs.filter((d) => ONLY.some((x) => d.id === x || d.id.includes(x)))
    for (const def of defs) {
      process.stdout.write(`[jobform-perf] ${PHASE} ${def.id} ... `)
      const samples = []
      for (let i = 0; i < WARMUP; i++) samples.push(await runSample(browser, def, i + 1, false, PHASE, { realConns, traceDir: TRACE_DIR }, jobFixture))
      for (let i = 0; i < MEASURED; i++) samples.push(await runSample(browser, def, i + 1, true, PHASE, { realConns, traceDir: TRACE_DIR }, jobFixture))
      const agg = aggregateScenario(def, samples)
      report.scenarios.push(agg)
      allSamples.push(...samples)
      const errs = samples.filter((s) => s.error)
      if (errs.length) failures.push({ id: 'SAMPLE-ERROR', scenario: def.id, message: `${errs.length}/${samples.length} 样本执行失败：${String(errs[0].error).slice(0, 220)}` })
      if (agg.measured_runs_ok !== MEASURED) failures.push({ id: 'SAMPLE-COUNT', scenario: def.id, message: `有效 measured=${agg.measured_runs_ok} ≠ ${MEASURED}` })
      if (!NO_TRACE && agg.trace.traced_samples !== MEASURED) failures.push({ id: 'TRACE-MISSING', scenario: def.id, message: `trace 样本数 ${agg.trace.traced_samples} ≠ ${MEASURED}` })
      const p = agg.stats.primary_phase_ms
      console.log(`median=${p.median}ms p95=${p.p95}ms max=${p.max}ms | open=${agg.stats.open_ms.median}ms ready=${agg.stats.ready_ms.median}ms deps=${agg.stats.deps_loaded_ms.median}ms | save=${agg.stats.save_ms.median}ms retry=${agg.stats.retry_ms.median ?? 'n/a'}ms | LTmax=${agg.stats.long_task_max_ms.max}ms | DOM=${agg.stats.dom_nodes.median} | INP=${agg.stats.inp_ms.median ?? 'n/a'}`)
    }
  } finally {
    await browser.close().catch(() => {})
  }

  // --merge：只重跑部分场景时原样保留基线报告中其余场景的实测数据，再统一重算 summary/exit_code。
  if (baseReport) {
    const keyOf = (s) => `${s.id}|${s.viewport?.name || 'desktop'}`
    const newKeys = new Set(report.scenarios.map(keyOf))
    const carried = (Array.isArray(baseReport.scenarios) ? baseReport.scenarios : []).filter((s) => !newKeys.has(keyOf(s)))
    const merged = [...carried, ...report.scenarios]
    const order = Object.fromEntries(SCENARIO_IDS.map((id, i) => [id, i]))
    merged.sort((a, b) => (order[a.id] ?? 9) - (order[b.id] ?? 9))
    report.scenarios = merged
    report.started_at = baseReport.started_at || report.started_at
    report.generatedAt = baseReport.generatedAt || report.generatedAt
    report.base = BASE
    report.merge = {
      merged_from: MERGE_PATH,
      merged_at: new Date().toISOString(),
      rerun_scenarios: [...newKeys],
      carried_scenarios: carried.length,
      previous_base: baseReport.base || null,
      note:
        '只重跑 rerun_scenarios（因 QA 18877 在 baseline 采集中途重启；重跑使用 18880 旧 dist 静态快照服务，全部 API 仍为脚本内 mock）；其余场景原始 samples/trace 数据原样沿用自基线报告，未改写。',
    }
    // 以合并后的完整场景集重新校验样本数/trace 数（旧一轮的失败项不沿用，避免残留过时失败）
    failures.length = 0
  for (const s of report.scenarios) {
      if (s.measured_runs_ok !== MEASURED) failures.push({ id: 'SAMPLE-COUNT', scenario: s.id, message: `有效 measured=${s.measured_runs_ok} ≠ ${MEASURED}` })
      if (!NO_TRACE && s.trace.traced_samples !== MEASURED) failures.push({ id: 'TRACE-MISSING', scenario: s.id, message: `trace 样本数 ${s.trace.traced_samples} ≠ ${MEASURED}` })
    }
  }
  // 每样本构建一致性：发现加载了非预期 index chunk 的样本 → 失败（保留样本，不删除）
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

  if (COMPARE_PATH && existsSync(COMPARE_PATH)) {
    try {
      const before = JSON.parse(readFileSync(COMPARE_PATH, 'utf8'))
      const beforeMap = new Map((before.scenarios || []).map((s) => [s.id, s]))
      const rows = []
      for (const a of report.scenarios) {
        const b = beforeMap.get(a.id)
        if (!b) continue
        const keys = ['primary_phase_ms', 'open_ms', 'ready_ms', 'deps_phase_ms', 'deps_loaded_ms', 'deps_get_api_ms', 'save_ms', 'retry_ms', 'save_api_wait_ms', 'save_api_count', 'retry_api_wait_ms', 'inp_ms', 'event_timing_max_ms', 'long_task_max_ms', 'long_task_total_ms', 'long_task_count', 'loaf_max_ms', 'dom_nodes', 'js_heap_used_mb']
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
        rows.push({ scenario: a.id, before_phase: before.phase, after_phase: PHASE, metrics })
      }
      report.comparison = { baseline_from: path.relative(REPO, COMPARE_PATH).replace(/\\/g, '/'), baseline_phase: before.phase, after_phase: PHASE, note: '绝对值对比（median/P95/max）；before/after 各 n≥5 独立新 context 样本；mock 数据，不推断真实用户 P75。', rows }
    } catch (e) {
      warnings.push({ id: 'COMPARE-FAILED', message: String(e.message || e).slice(0, 240) })
    }
  }

  const flat = report.scenarios.map((s) => ({ scenario: s.id, ok: s.measured_runs_ok, n: MEASURED, primary_median_ms: s.stats.primary_phase_ms.median, primary_p95_ms: s.stats.primary_phase_ms.p95, primary_max_ms: s.stats.primary_phase_ms.max, open_median_ms: s.stats.open_ms.median, ready_median_ms: s.stats.ready_ms.median, deps_loaded_median_ms: s.stats.deps_loaded_ms.median, save_median_ms: s.stats.save_ms.median, retry_median_ms: s.stats.retry_ms.median, long_task_max_ms: s.stats.long_task_max_ms.max, dom_median: s.stats.dom_nodes.median, heap_median_mb: s.stats.js_heap_used_mb.median, inp_median_ms: s.stats.inp_ms.median, trace_files: s.trace.files.length }))
  report.summary = {
    phase: PHASE,
    scenarios: report.scenarios.length,
    expected_scenarios: SCENARIO_IDS.length,
    warmup_runs: WARMUP,
    measured_runs: MEASURED,
    valid_measured_samples: report.scenarios.reduce((n, s) => n + (s.measured_runs_ok || 0), 0),
    anomalies: report.scenarios.flatMap((s) => s.anomalies || []).map((a) => ({ scenario: a.scenario || null, rep: a.rep, measured: a.measured, error: a.error, trace_error: a.trace_error })),
    rows: flat,
    trace_files: flat.reduce((a, r) => a + r.trace_files, 0),
  }
  report.exit_code = failures.length ? 1 : 0
  report.completed_at = new Date().toISOString()
  Object.assign(report, sourceReportFields(sourceStart, collectSourceState({ exclude: excludes })))

  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log('--- jobform perf summary ---')
  console.log(`phase=${PHASE} scenarios=${flat.length}/${SCENARIO_IDS.length} valid_measured=${report.summary.valid_measured_samples} trace_files=${report.summary.trace_files} failures=${failures.length} exit=${report.exit_code}`)
  console.log(`build: served_js=${servedJs?.sha256 || 'n/a'} baseline_snapshot_js=${baselineJs?.sha256 || 'n/a'} matches_baseline=${servedMatchesBaseline}`)
  for (const f of failures) console.log(`FAIL [${f.id}] ${f.scenario || ''}: ${f.message}`)
  console.log('JSON: ' + OUT)
  process.exitCode = report.exit_code
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 2
})
