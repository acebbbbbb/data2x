#!/usr/bin/env node
/**
 * Round 5 JOBS-VIRTUAL 前端 E2E（Playwright + Edge）。
 *
 * 两个明确区分的数据来源：
 * 1) MOCK（page.route，确定性数据集，仅验证前端虚拟化/交互）：
 *    - loose: 2,500 个 loose 任务（50 页 × 50，cursor 自洽）→ 连续加载/append 统计、
 *      50/100/500/1000/2500 已加载同视口 DOM、20 轮真实 wheel 往返、加载更多锚点、
 *      搜索/状态/来源/模式/排序/size/reset、失败保留重试、picker 懒加载、
 *      键盘/焦点 pin+回收 fallback/ARIA、编辑/删除/启停/运行目标。
 *    - bigGroup: 1 个含 500 子任务的大组 + 40 loose；验证 500 kids 仅渲染可视行、
 *      滚到底定位最后 kid、键盘/ARIA、指针操作目标正确。
 * 2) REAL QA（不 mock 业务接口）：只读首屏/虚拟窗口/键盘 End 到最后行/加载更多 page=2，
 *    验证真实 `/api/jobs/groups` 与前端虚拟化集成；不做写操作。
 *
 * 用法：
 *   node scripts/frontend_jobs_virtual_round5.mjs --base=http://127.0.0.1:18877 \
 *        --json=docs/audit/frontend-jobs-virtual-round5-final.json
 *   --skip-real=1 只跑 mock；--skip-mock=1 只跑真实 QA。
 *
 * JSON 含 status/exit_code/started_at/finished_at/command/code_head/source_fingerprint/
 * data_source(mixed)/environment/DOM/append 测量；不写 manifest（由 evidence runner 统一）。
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
const OUT = path.resolve(args.json || 'docs/audit/frontend-jobs-virtual-round5-final.json')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const SKIP_REAL = args['skip-real'] === '1' || args['skip-real'] === 'true' || args['mock-only'] === '1'
const SKIP_MOCK = args['skip-mock'] === '1' || args['skip-mock'] === 'true'
const CONTEXT_OPTS = {
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  color_scheme: 'light',
  device_scale_factor: 1,
  reduced_motion: 'no-preference',
  headless: true,
}
const PAGE_SIZE = 50
const LOOSE_TOTAL = 2500
const BIG_KIDS = 500
const BIG_LOOSE = 40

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
async function waitFor(fn, timeout = 10000, interval = 40) {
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

/* ========================================================================== */
/* MOCK 数据集（明确 mock；仅用于前端虚拟化/交互验证，不代表真实 QA/Doris 数据）      */
/* ========================================================================== */

function pad4(n) {
  return String(n).padStart(4, '0')
}
function mkTable(loadMode = 'full') {
  return {
    source_schema: 'SAPDATA',
    source_table: 'T_SRC',
    target_table: 'T_DST',
    columns: [],
    all_columns: true,
    load_mode: loadMode,
    slice_days: 0,
  }
}
function mkJob(id, name, extra = {}) {
  return {
    id,
    name,
    source_conn_id: 1,
    target_conn_id: 9,
    target_db: 'WH',
    cron: '',
    enabled: true,
    parallelism: 1,
    verify_rows: false,
    tables: [],
    created_at: '2026-12-16T10:00:00+08:00',
    ...extra,
  }
}
function looseJob(id, name) {
  return mkJob(id, name, {
    enabled: id % 4 !== 0,
    source_conn_id: 1 + (id % 3),
    tables: id % 5 === 0 ? [mkTable('slice')] : [],
  })
}

function finalizeDataset(id, label, entries) {
  const ds = { id, label, entries, jobById: new Map(), rows: [], leaves: [], stats: { tasks: 0, enabled: 0, failed: 0, running: 0 }, failedIds: new Set(), runningIds: new Set() }
  rebuildDerived(ds)
  return ds
}
function rebuildDerived(ds) {
  ds.jobById.clear()
  ds.rows = []
  ds.leaves = []
  for (const e of ds.entries) {
    if (e.kind === 'group') {
      ds.jobById.set(e.job.id, e.job)
      ds.rows.push(e.job)
      for (const k of e.kids) {
        ds.jobById.set(k.id, k)
        ds.rows.push(k)
        ds.leaves.push(k)
      }
    } else {
      ds.jobById.set(e.job.id, e.job)
      ds.rows.push(e.job)
      ds.leaves.push(e.job)
    }
  }
  ds.failedIds = new Set(ds.leaves.filter((j) => j.id % 11 === 0).map((j) => j.id))
  ds.runningIds = new Set(ds.leaves.filter((j) => j.id % 11 !== 0 && j.id % 17 === 0).map((j) => j.id))
  ds.stats = {
    tasks: ds.leaves.length,
    enabled: ds.leaves.filter((j) => j.enabled).length,
    failed: ds.failedIds.size,
    running: ds.runningIds.size,
  }
}
function buildLooseDataset() {
  const entries = []
  for (let id = LOOSE_TOTAL; id >= 1; id -= 1) {
    const name = id % 25 === 0 ? `ACDOCA 同步 ${pad4(id)}` : `订单同步 ${pad4(id)}`
    entries.push({ kind: 'job', job: looseJob(id, name) })
  }
  return finalizeDataset('loose', '2,500 loose jobs（50 页 × 50，mock）', entries)
}
function buildBigGroupDataset() {
  const kids = []
  for (let k = BIG_KIDS; k >= 1; k -= 1) {
    const id = 800000 + k
    kids.push(
      mkJob(id, `大组子任务 ${String(k).padStart(3, '0')}`, {
        parent_id: 900001,
        enabled: id % 4 !== 0,
        source_conn_id: 1 + (id % 3),
        tables: id % 5 === 0 ? [mkTable('slice')] : [],
      }),
    )
  }
  const entries = [{ kind: 'group', job: mkJob(900001, '超大任务组 500', { enabled: true, source_conn_id: 1 }), kids }]
  for (let id = BIG_LOOSE; id >= 1; id -= 1) {
    entries.push({ kind: 'job', job: looseJob(id, id % 25 === 0 ? `ACDOCA 同步 ${pad4(id)}` : `订单同步 ${pad4(id)}`) })
  }
  return finalizeDataset('bigGroup', '1 个 500-kid 大组 + 40 loose（mock）', entries)
}

const DATASETS = { loose: buildLooseDataset(), bigGroup: buildBigGroupDataset() }
let activeDatasetKey = 'loose'
const mockState = {
  groupsRequests: [],
  jobsListRequests: [],
  mutations: [],
  failNextMoreOnce: false,
  compactListLimit: null,
  scenario: 'loose',
}
function resetMockLog(scenario) {
  mockState.groupsRequests = []
  mockState.jobsListRequests = []
  mockState.mutations = []
  mockState.failNextMoreOnce = false
  mockState.compactListLimit = null
  mockState.scenario = scenario
}
function dataset() {
  return DATASETS[activeDatasetKey]
}
function entryKey(e) {
  return e.kind === 'group' ? `g:${e.job.id}` : `j:${e.job.id}`
}
function jobHay(job) {
  return [job.name, `#${job.id}`, String(job.id), job.target_db].join(' ').toLowerCase()
}
function cmpName(a, b) {
  const x = a.name.toLowerCase()
  const y = b.name.toLowerCase()
  if (x !== y) return x < y ? -1 : 1
  return 0
}
function looseExpected(predicate, sorter) {
  return dataset()
    .leaves.filter((j) => predicate(j))
    .slice()
    .sort(sorter || ((a, b) => b.id - a.id))
    .map((j) => `j:${j.id}`)
}

function mockGroupsResponse(u) {
  const allowed = new Set(['pagination', 'limit', 'cursor', 'keyword', 'status', 'source_id', 'mode', 'sort'])
  const allParams = [...u.searchParams.entries()]
  for (const [k] of allParams) if (!allowed.has(k)) return { status: 400, body: { error: `unknown parameter ${k}`, code: 'unknown_parameter' } }
  for (const k of allowed) if (u.searchParams.getAll(k).length > 1) return { status: 400, body: { error: `duplicate ${k}`, code: 'duplicate_parameter' } }
  if (u.searchParams.get('pagination') !== 'cursor') {
    return { status: 400, body: { error: 'pagination 必须为 cursor', code: 'invalid_pagination_mode' } }
  }
  const rawLimit = u.searchParams.get('limit')
  const limit = rawLimit === null || rawLimit === '' ? PAGE_SIZE : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { status: 400, body: { error: 'limit 非法', code: 'invalid_limit' } }
  const status = u.searchParams.get('status') || 'all'
  if (!['all', 'enabled', 'disabled', 'failed', 'running'].includes(status)) return { status: 400, body: { error: 'status 非法', code: 'invalid_status' } }
  const mode = u.searchParams.get('mode') || 'all'
  if (!['all', 'full', 'slice'].includes(mode)) return { status: 400, body: { error: 'mode 非法', code: 'invalid_mode' } }
  const sort = u.searchParams.get('sort') || 'default'
  if (!['default', 'name', 'tables'].includes(sort)) return { status: 400, body: { error: 'sort 非法', code: 'invalid_sort' } }
  const sourceRaw = u.searchParams.get('source_id')
  let sourceId = null
  if (sourceRaw !== null && sourceRaw !== '' && sourceRaw !== 'all') {
    if (!/^\d+$/.test(sourceRaw) || Number(sourceRaw) <= 0) return { status: 400, body: { error: 'source_id 非法', code: 'invalid_source_id' } }
    sourceId = Number(sourceRaw)
  }
  const kwRaw = u.searchParams.get('keyword') || ''
  const kw = kwRaw.trim().toLowerCase()
  if ([...kwRaw.trim()].length > 200) return { status: 400, body: { error: 'keyword 太长', code: 'invalid_keyword' } }

  const ds = dataset()
  const nonQ = (job) => {
    if (sourceId !== null && job.source_conn_id !== sourceId) return false
    const slice = (job.tables || []).some((t) => t.load_mode === 'slice')
    if (mode === 'slice' && !slice) return false
    if (mode === 'full' && slice) return false
    if (status === 'enabled') return !!job.enabled
    if (status === 'disabled') return !job.enabled
    if (status === 'failed') return ds.failedIds.has(job.id)
    if (status === 'running') return ds.runningIds.has(job.id)
    return true
  }
  const kwHit = (job, parent = false) => {
    if (!kw) return true
    const hay = parent ? [job.name, `#${job.id}`, String(job.id)].join(' ').toLowerCase() : jobHay(job)
    return hay.includes(kw)
  }
  const groups = []
  const loose = []
  for (const e of ds.entries) {
    if (e.kind === 'group') {
      const groupQ = !kw || kwHit(e.job, true)
      const kids = e.kids.filter((k) => nonQ(k) && (groupQ || kwHit(k)))
      if (kids.length) groups.push({ kind: 'group', job: e.job, kids })
    } else if (nonQ(e.job) && kwHit(e.job)) {
      loose.push({ kind: 'job', job: e.job })
    }
  }
  if (sort === 'name') {
    groups.sort((a, b) => cmpName(a.job, b.job) || a.job.id - b.job.id)
    loose.sort((a, b) => cmpName(a.job, b.job) || a.job.id - b.job.id)
  } else if (sort === 'tables') {
    const count = (job) => (job.tables || []).length
    groups.sort((a, b) => b.kids.reduce((n, k) => n + count(k), 0) - a.kids.reduce((n, k) => n + count(k), 0) || cmpName(a.job, b.job))
    loose.sort((a, b) => count(b.job) - count(a.job) || cmpName(a.job, b.job) || b.job.id - a.job.id)
  }
  const entries = [...groups, ...loose]
  const matchedTasks = groups.reduce((n, g) => n + g.kids.length, 0) + loose.length
  const fp = JSON.stringify(['jobs-groups', activeDatasetKey, kw, status, sourceId ?? 'all', mode, sort])
  let start = 0
  const rawCursor = u.searchParams.get('cursor')
  if (rawCursor) {
    let token = null
    try {
      token = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'))
    } catch {
      token = null
    }
    if (!token || token.v !== 1 || typeof token.fp !== 'string' || typeof token.key !== 'string') {
      return { status: 400, body: { error: 'cursor 非法', code: 'invalid_cursor' } }
    }
    if (token.fp !== fp) return { status: 400, body: { error: '筛选或排序已变化，游标失效', code: 'cursor_filter_mismatch' } }
    const idx = entries.findIndex((e) => entryKey(e) === token.key)
    if (idx < 0) return { status: 400, body: { error: 'cursor 位置非法', code: 'invalid_cursor' } }
    start = idx + 1
  }
  if (rawCursor && mockState.failNextMoreOnce) {
    mockState.failNextMoreOnce = false
    return { status: 500, body: { error: '模拟加载更多失败（E2E mock）' } }
  }
  const pageItems = entries.slice(start, start + limit)
  const hasMore = start + limit < entries.length
  const nextCursor = hasMore
    ? Buffer.from(JSON.stringify({ v: 1, fp, key: entryKey(pageItems[pageItems.length - 1]) }), 'utf8').toString('base64url')
    : null
  return {
    status: 200,
    body: {
      items: pageItems,
      limit,
      has_more: hasMore,
      next_cursor: nextCursor,
      total: entries.length,
      matched_tasks: matchedTasks,
      counts: { groups: groups.length, loose: loose.length, entries: entries.length },
      stats: { ...ds.stats },
    },
  }
}

/** mock jobs 系列端点（/api/jobs/groups, /api/jobs, /api/jobs/:id[/enabled|run|deps|children|ddl]）。 */
async function handleMockJobs(route) {
  const req = route.request()
  const method = req.method()
  const u = new URL(req.url())
  const pathName = u.pathname
  const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  const ds = dataset()
  if (pathName === '/api/jobs/groups') {
    if (method !== 'GET') return json(405, { error: 'mock: method not allowed' })
    const res = mockGroupsResponse(u)
    mockState.groupsRequests.push({
      scenario: mockState.scenario,
      url: u.pathname + u.search,
      params: Object.fromEntries(u.searchParams.entries()),
      status: res.status,
      code: res.status === 200 ? null : res.body.code || null,
      items: res.status === 200 ? res.body.items.length : 0,
      total: res.status === 200 ? res.body.total : null,
      has_more: res.status === 200 ? res.body.has_more : null,
    })
    return json(res.status, res.body)
  }
  if (pathName === '/api/jobs') {
    if (method !== 'GET') return json(405, { error: 'mock: job create not used' })
    const rows = mockState.compactListLimit != null ? ds.rows.slice(0, mockState.compactListLimit) : ds.rows
    mockState.jobsListRequests.push({ scenario: mockState.scenario, rows: rows.length, compact: mockState.compactListLimit != null })
    return json(200, rows)
  }
  const m = pathName.match(/^\/api\/jobs\/(\d+)(?:\/(enabled|run|deps|children|ddl))?$/)
  if (m) {
    const id = Number(m[1])
    const sub = m[2] || ''
    const job = ds.jobById.get(id)
    if (sub === '' && method === 'GET') {
      if (!job) return json(404, { error: `mock: job ${id} not found` })
      return json(200, job)
    }
    if (sub === '' && method === 'DELETE') {
      mockState.mutations.push({ method: 'DELETE', id, path: pathName, at: Date.now() })
      ds.entries = ds.entries.filter((e) => !(e.kind === 'job' && e.job.id === id))
      rebuildDerived(ds)
      return json(200, { ok: true })
    }
    if (sub === '' && method === 'PUT') {
      const body = safeJson(req.postData())
      mockState.mutations.push({ method: 'PUT', id, path: pathName, body, at: Date.now() })
      if (job && body && typeof body === 'object') {
        Object.assign(job, body)
        rebuildDerived(ds)
        return json(200, job)
      }
      return json(404, { error: 'mock: job not found' })
    }
    if (sub === 'enabled' && method === 'PUT') {
      const body = safeJson(req.postData())
      const enabled = !!(body && body.enabled)
      mockState.mutations.push({ method: 'PUT', id, path: pathName, body: { enabled }, at: Date.now() })
      if (!job) return json(404, { error: `mock: job ${id} not found` })
      job.enabled = enabled
      rebuildDerived(ds)
      return json(200, { ok: true, enabled, children: 0 })
    }
    if (sub === 'run' && method === 'POST') {
      mockState.mutations.push({ method: 'POST', id, path: pathName, at: Date.now() })
      if (!job) return json(404, { error: `mock: job ${id} not found` })
      return json(200, { ok: true, run_id: 990000 + id, accepted: true })
    }
    if (sub === 'deps' && method === 'GET') {
      return json(200, { upstream: [], downstream: [] })
    }
    if (sub === 'deps' && method === 'PUT') {
      return json(200, { ok: true })
    }
    if (sub === 'children' && method === 'PUT') {
      mockState.mutations.push({ method: 'PUT', id, path: pathName, at: Date.now() })
      return json(200, { ok: true })
    }
    if (sub === 'ddl' && method === 'GET') {
      return json(200, [])
    }
    return json(405, { error: `mock: unsupported ${method} ${pathName}` })
  }
  if (pathName === '/api/jobs/column-map' && method === 'POST') {
    return json(200, { columns: [], key_columns: [] })
  }
  if (pathName === '/api/jobs/preview' || pathName === '/api/jobs/ddl') return json(200, [])
  return json(404, { error: `mock: unknown jobs endpoint ${method} ${pathName}` })
}
function safeJson(s) {
  if (!s) return null
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

async function installMockRoutes(page) {
  await page.route('**/api/jobs**', handleMockJobs)
  await page.route(/\/api\/connections(\/.*)?(\?.*)?$/, async (route) => {
    const u = new URL(route.request().url())
    if (u.pathname === '/api/connections') return route.fulfill({ json: [] })
    // /api/connections/:id/schemas|tables|columns → 空数组（JobForm 打开编辑弹框时用；不涉及虚拟列表断言）
    return route.fulfill({ json: [] })
  })
  await page.route(/\/api\/runs(\/all)?(\?.*)?$/, async (route) => {
    const u = new URL(route.request().url())
    if (u.pathname === '/api/runs/all') return route.fulfill({ json: { from: '', to: '', kind: 'all', items: [] } })
    return route.fulfill({ json: [] })
  })
  await page.route(/\/api\/chains$/, (route) => route.fulfill({ json: [] }))
  await page.route(/\/api\/job-graph$/, (route) => route.fulfill({ json: { nodes: [], edges: [] } }))
}

/* ========================================================================== */
/* 页面观察 / 交互辅助                                                          */
/* ========================================================================== */

async function getSnap(page) {
  return page.evaluate(() => {
    const hook = window.__D2X_JOBS_VIRTUAL__
    return hook && typeof hook.snapshot === 'function' ? hook.snapshot() : null
  })
}
async function getDom(page) {
  return page.evaluate(() => {
    const sc = document.querySelector('[data-jobs-virtual-scroll]')
    const sr = sc ? sc.getBoundingClientRect() : null
    const scrollTop = sc ? sc.scrollTop : 0
    const rows = sc
      ? [...sc.querySelectorAll('[data-vrow-key]')].map((el) => {
          const r = el.getBoundingClientRect()
          return {
            key: el.dataset.vrowKey,
            kind: el.dataset.vrowKind,
            index: Number(el.dataset.vrowIndex),
            jobId: Number(el.dataset.jobId),
            top: sr ? r.top - sr.top + scrollTop : 0,
            height: r.height,
            posinset: el.getAttribute('aria-posinset'),
            setsize: el.getAttribute('aria-setsize'),
            level: el.getAttribute('aria-level'),
          }
        })
      : []
    const active = document.activeElement
    return {
      hasScroller: !!sc,
      scrollTop,
      clientHeight: sc ? sc.clientHeight : 0,
      scrollHeight: sc ? sc.scrollHeight : 0,
      rows,
      vrowCount: rows.length,
      cards: document.querySelectorAll('.jobs-list .jobcard, .jobs-list .gcard').length,
      gcards: document.querySelectorAll('.jobs-list .gcard').length,
      jobcards: document.querySelectorAll('.jobs-list .jobcard').length,
      gnames: [...document.querySelectorAll('.jobs-list .gcard .gname')].map((x) => (x.textContent || '').trim()),
      activeTag: active ? active.tagName : null,
      activeRowKey: active && active.closest ? active.closest('[data-vrow-key]')?.getAttribute('data-vrow-key') || null : null,
      activeIsScroller: !!sc && active === sc,
      bodyNodes: document.querySelectorAll('*').length,
    }
  })
}
async function settleList(page, expectedLoaded = null, timeout = 12000) {
  const deadline = Date.now() + timeout
  let stable = 0
  let lastSig = ''
  let snap = null
  while (Date.now() < deadline) {
    snap = await getSnap(page)
    if (snap && snap.accumulator && !snap.accumulator.loading && !snap.accumulator.loadingMore) {
      if (expectedLoaded === null || snap.loadedEntries === expectedLoaded) {
        const sig = JSON.stringify([snap.loadedEntries, snap.loadedRows, snap.scrollTop, snap.measuredCount, snap.totalHeight, snap.renderedEntries, snap.rangeStart, snap.rangeEnd])
        const measuredOk = snap.renderedEntries === 0 || snap.renderedMeasuredCount === snap.renderedEntries
        if (measuredOk && sig === lastSig) stable += 1
        else {
          stable = 0
          lastSig = measuredOk ? sig : ''
        }
        if (stable >= 2) break
      }
    }
    await sleep(60)
  }
  await sleep(60)
  return (await getSnap(page)) || snap
}
async function waitJobsReady(page, timeout = 25000) {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.jobs-page')
      if (!el) return false
      if (el.getAttribute('data-jobs-loading') === '1' || el.getAttribute('data-jobs-loading-more') === '1') return false
      if (document.querySelector('.jobs-loading-note')) return false
      return (
        !!document.querySelector('.jobs-list .vrow[data-vrow-key]') ||
        !!document.querySelector('.empty-card') ||
        !!document.querySelector('[data-jobs-error="load"]')
      )
    },
    null,
    { timeout },
  )
}
async function gotoJobs(page, path = '/jobs') {
  await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('main.view', { timeout: 20000 })
  await page.waitForFunction(() => !!window.__D2X_JOBS_VIRTUAL__ || !!document.querySelector('.empty-card') || !!document.querySelector('[data-jobs-error="load"]'), null, { timeout: 20000 }).catch(() => {})
  await waitJobsReady(page)
  await settleList(page)
}
async function loadNextPage(page, expectedLoaded, timeout = 15000) {
  await page.locator('[data-jobs-load-more="1"]').click()
  await waitFor(async () => {
    const s = await getSnap(page)
    return s && s.loadedEntries === expectedLoaded && s.accumulator && !s.accumulator.loading && !s.accumulator.loadingMore
  }, timeout)
  return settleList(page, expectedLoaded)
}
function visibleTopKey(snap) {
  const idx = snap.visibleStart
  return Array.isArray(snap.rowKeys) ? snap.rowKeys[idx] : null
}
function renderedKeyIndexOk(snap) {
  const all = new Map((snap.rowKeys || []).map((k, i) => [k, i]))
  const idxs = (snap.renderedKeys || []).map((k) => all.get(k))
  if (idxs.some((i) => i === undefined)) return false
  for (let i = 1; i < idxs.length; i += 1) if (idxs[i] <= idxs[i - 1]) return false
  return true
}
async function assertVirtualSnapshot(page, snap, dom, label) {
  const tag = label ? `${label}: ` : ''
  assert(snap && snap.virtualized === true, `${tag}snapshot 不可用或 virtualized!=true`)
  eq(dom.vrowCount, snap.renderedEntries, `${tag}DOM .vrow 数应=renderedEntries`)
  eq(dom.vrowCount, snap.renderedRows, `${tag}DOM .vrow 数应=renderedRows`)
  eq(dom.vrowCount, snap.renderedKeys.length, `${tag}DOM .vrow 数应=renderedKeys.length`)
  eq(dom.cards, snap.renderedEntries, `${tag}DOM .jobcard/.gcard 数应=renderedEntries（一行一卡）`)
  eq(dom.vrowCount, dom.cards, `${tag}DOM .vrow 数应=DOM .jobcard/.gcard 数`)
  eq(snap.loadedRows, snap.rowKeys.length, `${tag}loadedRows 应=rowKeys.length`)
  eq(snap.loadedEntries, snap.entryKeys.length, `${tag}loadedEntries 应=entryKeys.length`)
  eq(snap.entryKeys.length, snap.rowKeys.filter((k) => !k.startsWith('k:')).length, `${tag}entryKeys 应=rowKeys 去掉 k:`)
  eq(snap.loadedRows, snap.accumulator ? snap.accumulator.rowCount : snap.rowKeys.length, `${tag}loadedRows 应=acc.rowCount`)
  assert(renderedKeyIndexOk(snap), `${tag}renderedKeys 应按 rowKeys index 严格升序`)
  eq(new Set(snap.rowKeys).size, snap.rowKeys.length, `${tag}rowKeys 不应重复`)
  eq(new Set(snap.renderedKeys).size, snap.renderedKeys.length, `${tag}renderedKeys 不应重复`)
  // DOM 顺序 = renderedKeys 顺序 = index 升序
  eq(dom.rows.map((r) => r.key).join('|'), snap.renderedKeys.join('|'), `${tag}DOM .vrow 顺序应=renderedKeys`)
  for (let i = 1; i < dom.rows.length; i += 1) assert(dom.rows[i].index > dom.rows[i - 1].index, `${tag}DOM .vrow index 应严格升序`)
  // 可视行 ARIA 与 index 对应
  for (const r of dom.rows) {
    eq(String(r.posinset), String(r.index + 1), `${tag}${r.key} aria-posinset`)
    eq(String(r.setsize), String(snap.loadedRows), `${tag}${r.key} aria-setsize`)
  }
  // 组完整：rowKeys 中 g: 后至少一个该 pid 的 k:，直到下一个 g:/j:；k: 的 pid 必有对应 g:
  const gIds = new Set()
  for (let i = 0; i < snap.rowKeys.length; i += 1) {
    const k = snap.rowKeys[i]
    if (k.startsWith('g:')) {
      const pid = k.slice(2)
      gIds.add(pid)
      let j = i + 1
      let kids = 0
      while (j < snap.rowKeys.length && snap.rowKeys[j].startsWith(`k:${pid}:`)) {
        kids += 1
        j += 1
      }
      assert(kids >= 1, `${tag}组 ${k} 后面应有至少 1 个 kid 行`)
    }
  }
  for (const k of snap.rowKeys) {
    if (k.startsWith('k:')) {
      const pid = k.split(':')[1]
      assert(gIds.has(pid), `${tag}kid 行 ${k} 缺少对应 g:${pid} header`)
    }
  }
  // 诊断字段一致性
  eq(snap.accumulator.kindCounts.groupHeader, snap.allKinds.groupHeader, `${tag}acc.kindCounts.groupHeader`)
  eq(snap.accumulator.kindCounts.groupChild, snap.allKinds.groupChild, `${tag}acc.kindCounts.groupChild`)
  eq(snap.accumulator.kindCounts.looseJob, snap.allKinds.looseJob, `${tag}acc.kindCounts.looseJob`)
  eq(snap.renderedKinds.groupHeader, dom.rows.filter((r) => r.kind === 'group-header').length, `${tag}renderedKinds.groupHeader`)
  eq(snap.renderedKinds.groupChild, dom.rows.filter((r) => r.kind === 'group-child').length, `${tag}renderedKinds.groupChild`)
  eq(snap.renderedKinds.looseJob, dom.rows.filter((r) => r.kind === 'loose-job').length, `${tag}renderedKinds.looseJob`)
  // 无空白/无重叠（视口覆盖 + DOM 几何 vs snapshot layout）
  const layout = new Map((snap.renderedLayout || []).map((x) => [x.key, x]))
  for (const r of dom.rows) {
    const l = layout.get(r.key)
    assert(!!l, `${tag}DOM 行 ${r.key} 缺少 renderedLayout`)
    assert(Math.abs(l.top - r.top) <= 1.5, `${tag}${r.key} DOM top=${r.top.toFixed(1)} 与 layout top=${l.top.toFixed(1)} 不一致`)
    assert(Math.abs(l.height - r.height) <= 1.5, `${tag}${r.key} DOM height=${r.height.toFixed(1)} 与 layout height=${l.height.toFixed(1)} 不一致`)
    assert(r.height > 0, `${tag}${r.key} 高度应>0`)
  }
  for (let i = 1; i < dom.rows.length; i += 1) {
    const prev = dom.rows[i - 1]
    const cur = dom.rows[i]
    assert(cur.top >= prev.top + prev.height - 0.75, `${tag}行重叠: ${prev.key}(bottom=${(prev.top + prev.height).toFixed(1)}) > ${cur.key}(top=${cur.top.toFixed(1)})`)
  }
  const winRows = dom.rows.filter((r) => r.index >= snap.rangeStart && r.index < snap.rangeEnd)
  assert(winRows.length > 0, `${tag}渲染窗口为空`)
  const minTop = Math.min(...winRows.map((r) => r.top))
  const maxBottom = Math.max(...winRows.map((r) => r.top + r.height))
  assert(minTop <= snap.scrollTop + 1.5, `${tag}视口顶部空白: 首行 top=${minTop.toFixed(1)} > scrollTop=${snap.scrollTop.toFixed(1)}`)
  assert(maxBottom >= snap.scrollTop + snap.viewportHeight - 1.5, `${tag}视口底部空白: 末行 bottom=${maxBottom.toFixed(1)} < scrollTop+vh=${(snap.scrollTop + snap.viewportHeight).toFixed(1)}`)
}

/* ========================================================================== */
/* 主流程                                                                     */
/* ========================================================================== */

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
  const consoleErrors = []
  const realQa = { groupsRequests: [], jobsListRequests: 0 }
  const mockEvidence = {}
  const cleanupChecks = []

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
      audit_schema: 'data2x.frontend-jobs-virtual-round5/v1',
      generatedAt: new Date().toISOString(),
      started_at: startedAt,
      base: BASE,
      fatal: String(e && e.stack ? e.stack : e).slice(0, 8000),
      status: 'failed',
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

  try {
    /* ====================================================================== */
    /* MOCK — loose 2,500（50 页 × 50）                                        */
    /* ====================================================================== */
    if (!SKIP_MOCK) {
      activeDatasetKey = 'loose'
      resetMockLog('loose')
      group('MOCK loose 2500：50 页 cursor append / 虚拟窗口 / 滚动 / 交互')
      const page = await context.newPage()
      page.on('pageerror', (e) => pageErrors.push(`loose: ${String(e)}`))
      page.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(`loose: ${m.text().slice(0, 240)}`)
      })
      await installMockRoutes(page)
      await gotoJobs(page)
      let snap = await getSnap(page)
      let dom = await getDom(page)

      // 1) 首屏、ARIA、结构与 flat rows
      await check('MOCK-V01', '首屏只请求 1 页 groups（limit=50,sort=default，无 cursor）→ 50 个 flat loose 行；无全量 /api/jobs；role/ARIA/spacer 正确', async () => {
        eq(mockState.groupsRequests.length, 1, 'groups 请求数')
        const req = mockState.groupsRequests[0]
        eq(req.status, 200, 'groups 状态')
        eq(req.params.pagination, 'cursor', 'pagination')
        eq(req.params.limit, '50', 'limit')
        eq(req.params.sort, 'default', 'sort')
        for (const k of ['cursor', 'keyword', 'status', 'source_id', 'mode', 'order']) assert(!(k in req.params), `首屏不应带 ${k}`)
        eq(mockState.jobsListRequests.length, 0, '首屏不应调用全量 /api/jobs')
        const attrs = await page.evaluate(() => {
          const root = document.querySelector('.jobs-page')
          const sc = document.querySelector('[data-jobs-virtual-scroll]')
          const inner = document.querySelector('[data-jobs-virtual-inner]')
          return {
            loaded: root?.getAttribute('data-jobs-loaded'),
            totalRows: root?.getAttribute('data-jobs-total-rows'),
            total: root?.getAttribute('data-jobs-total'),
            matched: root?.getAttribute('data-jobs-matched-tasks'),
            rootRole: sc?.getAttribute('role'),
            rootTab: sc?.getAttribute('tabindex'),
            innerRole: inner?.getAttribute('role'),
            innerStyle: inner?.getAttribute('style') || '',
            listItems: document.querySelectorAll('[role="listitem"]').length,
            vrows: document.querySelectorAll('.vrow[data-vrow-key]').length,
            jobsInList: document.querySelectorAll('.jobs-list .jobcard, .jobs-list .gcard').length,
          }
        })
        eq(attrs.loaded, '50', '根 data-jobs-loaded')
        eq(attrs.totalRows, '50', '根 data-jobs-total-rows')
        eq(attrs.total, '2500', '根 data-jobs-total')
        eq(attrs.matched, '2500', '根 data-jobs-matched-tasks')
        eq(attrs.rootRole, 'list', '滚动容器 role=list')
        eq(attrs.rootTab, '-1', '滚动容器 tabindex=-1')
        eq(attrs.innerRole, 'presentation', 'spacer role=presentation')
        assert(/height:\s*\d+px/.test(attrs.innerStyle), `spacer 应撑总高: ${attrs.innerStyle}`)
        eq(attrs.listItems, attrs.vrows, 'listitem 数=渲染行数')
        eq(attrs.jobsInList, attrs.vrows, '.jobcard/.gcard 数=渲染行数')
        eq(snap.loadedEntries, 50, 'snapshot.loadedEntries')
        eq(snap.loadedRows, 50, 'snapshot.loadedRows')
        eq(snap.rowKeys[0], 'j:2500', '首行 key（默认 id DESC）')
        eq(snap.rowKeys[49], 'j:2451', '第 50 行 key')
        assert(snap.renderedEntries < 50, `首屏 DOM 不应渲染全部 50 行: rendered=${snap.renderedEntries}`)
        assert(snap.renderedEntries <= 24, `可视窗口应受视口限制: rendered=${snap.renderedEntries}`)
        eq(snap.rangeStart, 0, 'rangeStart')
        eq(snap.visibleStart, 0, 'visibleStart')
        assert(snap.visibleEnd > 0 && snap.visibleEnd < 50, `visibleEnd=${snap.visibleEnd}`)
        assert(snap.pinnedKey === null, '首屏无 pinnedKey')
        await assertVirtualSnapshot(page, snap, dom, '首屏')
        // 高度：spacer 总高与实际测量一致（>0 且小于全量估算极限），viewport 高度==容器高度
        assert(snap.viewportHeight > 250, `viewportHeight=${snap.viewportHeight}`)
        assert(snap.totalHeight > 0 && Math.abs(snap.totalHeight - dom.scrollHeight) <= 2, `totalHeight=${snap.totalHeight} 应≈scrollHeight=${dom.scrollHeight}`)
        mockEvidence.first_screen = { loadedEntries: snap.loadedEntries, loadedRows: snap.loadedRows, renderedEntries: snap.renderedEntries, visibleStart: snap.visibleStart, visibleEnd: snap.visibleEnd, viewportHeight: snap.viewportHeight, totalHeight: snap.totalHeight, domNodes: snap.domNodes, documentNodes: snap.documentNodes, domCards: dom.cards }
        return `loaded=50；rendered=${snap.renderedEntries}（visible ${snap.visibleStart}..${snap.visibleEnd}，range ${snap.rangeStart}..${snap.rangeEnd}）；viewport=${snap.viewportHeight} totalH=${Math.round(snap.totalHeight)} docNodes=${snap.documentNodes}`
      })

      // 2) 分页 1..25：每页 cursor 单调、无重/漏/回退；记录 1/10/25/50 页 append 统计与 DOM
      const checkpointPages = [1, 2, 10, 20, 25, 50]
      const domByLoaded = {}
      const appendCheckpoints = {}
      let page25Evidence = null
      let allRowsPrefixOk = true
      let cursorRegression = null
      const appendStatsAll = []
      mockEvidence.append_measurements = {}

      await check('MOCK-V02', '连续 50 页 loadMore（先验证 1..25 页）：每页 cursor 单调无回退、entryKeys/rowKeys 无重/漏/乱序、acc.itemsProcessed=50/existingScanned=0/mapWrites 恒定', async () => {
        const first = await getSnap(page)
        let expectedLoaded = first.loadedEntries
        const checkPage = async (pageNo, s, reqIndex) => {
          const expectedCount = pageNo * PAGE_SIZE
          eq(s.loadedEntries, expectedCount, `第 ${pageNo} 页 loadedEntries`)
          eq(s.loadedRows, expectedCount, `第 ${pageNo} 页 loadedRows`)
          eq(s.rowKeys.length, expectedCount, `第 ${pageNo} 页 rowKeys 长度`)
          // 默认 id DESC：已加载 entries 必须正好是 j:2500 .. j:(2501-expectedCount)，无漏无重无回退
          const firstId = LOOSE_TOTAL
          const lastId = LOOSE_TOTAL - expectedCount + 1
          eq(s.entryKeys[0], `j:${firstId}`, `第 ${pageNo} 页首 key`)
          eq(s.entryKeys[expectedCount - 1], `j:${lastId}`, `第 ${pageNo} 页末 key`)
          for (let i = 0; i < expectedCount; i += 1) {
            if (s.entryKeys[i] !== `j:${firstId - i}`) {
              allRowsPrefixOk = false
              throw new Error(`第 ${pageNo} 页 entryKeys[${i}]=${s.entryKeys[i]}，期望 j:${firstId - i}（漏/乱序/重复）`)
            }
          }
          const acc = s.accumulator
          const last = acc.lastAppend
          eq(last.itemsProcessed, PAGE_SIZE, `第 ${pageNo} 页 lastAppend.itemsProcessed`)
          eq(last.addedRows, PAGE_SIZE, `第 ${pageNo} 页 lastAppend.addedRows`)
          eq(last.existingScanned, 0, `第 ${pageNo} 页 lastAppend.existingScanned`)
          eq(last.updatedEntries, 0, `第 ${pageNo} 页 lastAppend.updatedEntries`)
          eq(last.conflicts, 0, `第 ${pageNo} 页 lastAppend.conflicts`)
          eq(acc.appendHistory.length, pageNo, `第 ${pageNo} 页 appendHistory 长度`)
          eq(acc.loadedPages, pageNo, `第 ${pageNo} 页 acc.loadedPages`)
          const req = mockState.groupsRequests[reqIndex]
          assert(!!req, `第 ${pageNo} 页缺少 groups 请求日志`)
          if (pageNo > 1) {
            assert(!!req.params.cursor, `第 ${pageNo} 页请求应带 cursor`)
            const prevReq = mockState.groupsRequests[reqIndex - 1]
            assert(req.params.cursor !== prevReq.params.cursor, `第 ${pageNo} 页 cursor 不应与上一页相同（回退/重复）`)
          } else {
            assert(!('cursor' in req.params), '第 1 页请求不应带 cursor')
          }
          eq(new URL(page.url()).searchParams.get('page') || '1', String(pageNo), `第 ${pageNo} 页 URL page`)
          assert(s.entryKeys.every((k) => k.startsWith('j:')), 'loose 数据集不应出现组 key')
        }
        await checkPage(1, first, 0)
        appendStatsAll.push({ page: 1, ...first.accumulator.lastAppend })
        // 记录 page=1（loaded=50）checkpoint（循环从 page=2 开始）
        dom = await getDom(page)
        await assertVirtualSnapshot(page, first, dom, '第1页')
        {
          const heap = await page.evaluate(() => (performance && performance.memory ? performance.memory.usedJSHeapSize : null)).catch(() => null)
          domByLoaded[50] = {
            loadedEntries: 50,
            renderedEntries: first.renderedEntries,
            domNodes: first.documentNodes,
            domNodesInScroller: first.domNodes,
            domCards: dom.cards,
            visibleStart: first.visibleStart,
            visibleEnd: first.visibleEnd,
            rangeStart: first.rangeStart,
            rangeEnd: first.rangeEnd,
            totalHeight: first.totalHeight,
            measuredCount: first.measuredCount,
            scrollTop: first.scrollTop,
            heap,
          }
          const hist = first.accumulator.appendHistory
          const durations = hist.map((x) => x.durationMs)
          appendCheckpoints[50] = {
            page: 1,
            loadedEntries: 50,
            loadedRows: 50,
            appendHistoryLength: hist.length,
            itemsProcessedTotal: hist.reduce((n, x) => n + x.itemsProcessed, 0),
            lastAppend: { ...first.accumulator.lastAppend },
            avgDurationMs: Number((durations.reduce((a, b) => a + b, 0) / Math.max(1, durations.length)).toFixed(4)),
            maxDurationMs: Number(Math.max(...durations).toFixed(4)),
            sumDurationMs: Number(durations.reduce((a, b) => a + b, 0).toFixed(3)),
            mapWritesConstant: new Set(hist.map((x) => x.mapWrites)).size === 1,
            mapWritesPerPage: hist[0]?.mapWrites ?? null,
            existingScannedAllZero: hist.every((x) => x.existingScanned === 0),
            itemsProcessedAllFifty: hist.every((x) => x.itemsProcessed === PAGE_SIZE),
            heap,
            domNodes: first.documentNodes,
            renderedEntries: first.renderedEntries,
          }
        }
        for (let pageNo = 2; pageNo <= 50; pageNo += 1) {
          expectedLoaded = pageNo * PAGE_SIZE
          snap = await loadNextPage(page, expectedLoaded)
          await checkPage(pageNo, snap, pageNo - 1)
          appendStatsAll.push({ page: pageNo, ...snap.accumulator.lastAppend })
          if (checkpointPages.includes(pageNo)) {
            dom = await getDom(page)
            await assertVirtualSnapshot(page, snap, dom, `第${pageNo}页`)
            const heap = await page.evaluate(() => (performance && performance.memory ? performance.memory.usedJSHeapSize : null)).catch(() => null)
            domByLoaded[expectedLoaded] = {
              loadedEntries: snap.loadedEntries,
              renderedEntries: snap.renderedEntries,
              domNodes: snap.documentNodes,
              domNodesInScroller: snap.domNodes,
              domCards: dom.cards,
              visibleStart: snap.visibleStart,
              visibleEnd: snap.visibleEnd,
              rangeStart: snap.rangeStart,
              rangeEnd: snap.rangeEnd,
              totalHeight: snap.totalHeight,
              measuredCount: snap.measuredCount,
              scrollTop: snap.scrollTop,
              heap: heap,
            }
            const hist = snap.accumulator.appendHistory
            const durations = hist.map((x) => x.durationMs)
            appendCheckpoints[expectedLoaded] = {
              page: pageNo,
              loadedEntries: snap.loadedEntries,
              loadedRows: snap.loadedRows,
              appendHistoryLength: hist.length,
              itemsProcessedTotal: hist.reduce((n, x) => n + x.itemsProcessed, 0),
              lastAppend: { ...snap.accumulator.lastAppend },
              avgDurationMs: Number((durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(4)),
              maxDurationMs: Number(Math.max(...durations).toFixed(4)),
              sumDurationMs: Number(durations.reduce((a, b) => a + b, 0).toFixed(3)),
              mapWritesConstant: new Set(hist.map((x) => x.mapWrites)).size === 1,
              mapWritesPerPage: hist[0]?.mapWrites ?? null,
              existingScannedAllZero: hist.every((x) => x.existingScanned === 0),
              itemsProcessedAllFifty: hist.every((x) => x.itemsProcessed === PAGE_SIZE),
              heap: heap,
              domNodes: snap.documentNodes,
              renderedEntries: snap.renderedEntries,
            }
          }
          if (pageNo === 25) {
            page25Evidence = {
              loadedEntries: snap.loadedEntries,
              loadedRows: snap.loadedRows,
              rowKeysLength: snap.rowKeys.length,
              uniqueRowKeys: new Set(snap.rowKeys).size,
              firstKey: snap.rowKeys[0],
              lastKey: snap.rowKeys[snap.rowKeys.length - 1],
              appendHistoryLength: snap.accumulator.appendHistory.length,
              allExistingScannedZero: snap.accumulator.appendHistory.every((x) => x.existingScanned === 0),
              allItemsProcessedFifty: snap.accumulator.appendHistory.every((x) => x.itemsProcessed === PAGE_SIZE),
              cursorRequests: mockState.groupsRequests.length,
              scrollTop: snap.scrollTop,
            }
          }
          if (pageNo === 2) {
            // 这里不做 anchor 测试；先保持顶部，稍后滚到中间做 anchor（第 3 页加载前）
            // 记录 2 页 checkpoint 已在上面完成。
          }
        }
        eq(snap.loadedEntries, 2500, '50 页后 loadedEntries')
        eq(mockState.groupsRequests.length, 50, 'groups 请求数应=50')
        eq(allRowsPrefixOk, true, 'rowKeys 前缀应始终无漏/无重/无乱序')
        eq(cursorRegression, null, 'cursor 不应回退')
        assert(page25Evidence && page25Evidence.loadedEntries === 1250, '第 25 页 loadedEntries=1250')
        mockEvidence.page25 = page25Evidence
        mockEvidence.append_measurements.checkpoints = appendCheckpoints
        mockEvidence.append_measurements.page_stats = appendStatsAll
        mockEvidence.dom_by_loaded = domByLoaded
        return `50 页共 2500 条；第 25 页 loaded=1250/rows=1250；cursor 请求=50 单调无重复；每页 itemsProcessed=50/existingScanned=0`
      })

      // 3) 同视口 DOM 差异（50/100/500/1000/2500 已加载）
      await check('MOCK-V03', 'DOM 不随已加载总量线性增长：50/100/500/1000/2500 已加载同视口 docNodes 与 renderedEntries 差异 ≤15%', async () => {
        const keys = [50, 100, 500, 1000, 2500]
        const ms = keys.map((k) => {
          assert(!!domByLoaded[k], `缺少 loaded=${k} 采样`)
          return domByLoaded[k]
        })
        const docNodes = ms.map((m) => m.domNodes)
        const rendered = ms.map((m) => m.renderedEntries)
        const maxDoc = Math.max(...docNodes)
        const minDoc = Math.min(...docNodes)
        const diffPct = ((maxDoc - minDoc) / maxDoc) * 100
        const maxR = Math.max(...rendered)
        const minR = Math.min(...rendered)
        const diffRPct = ((maxR - minR) / maxR) * 100
        assert(diffPct <= 15, `docNodes 差异 ${diffPct.toFixed(1)}% >15%: ${docNodes.join(',')}（loaded=${keys.join('/')}）`)
        assert(diffRPct <= 15, `renderedEntries 差异 ${diffRPct.toFixed(1)}% >15%: ${rendered.join(',')}（loaded=${keys.join('/')}）`)
        for (let i = 1; i < keys.length; i += 1) {
          assert(ms[i].loadedEntries === keys[i], `loaded[${i}]=${ms[i].loadedEntries}`)
          assert(ms[i].renderedEntries <= 24, `loaded=${keys[i]} 渲染行数=${ms[i].renderedEntries} 应受视口限制`)
        }
        assert(ms[4].loadedEntries === 2500 && ms[0].loadedEntries === 50, '已加载量应为 50→2500')
        return `loaded 50/100/500/1000/2500：docNodes=${docNodes.join('/')}（差异 ${diffPct.toFixed(1)}%）；rendered=${rendered.join('/')}（差异 ${diffRPct.toFixed(1)}%）；均≤15%`
      })

      // 4) 加载更多锚点：滚动到中间，再点加载更多（+50 条），scrollTop/可见锚点保持
      await check('MOCK-V04', '加载更多锚点保持：滚到中间（scrollTop>0）点加载更多，scrollTop/visibleStart/顶部锚点行不变、无空白重叠', async () => {
        // 当前 loaded=2500 且 has_more=false（且默认筛选下无 reset 按钮）；重新进入 /jobs 得到新的第 1 页（loaded=50），
        // 再加载到 100，滚到中间后加载第 3 页，验证锚点保持。
        await gotoJobs(page)
        snap = await settleList(page, 50)
        eq(snap.loadedEntries, 50, '重新进入 /jobs 后 loaded=50')
        snap = await loadNextPage(page, 100)
        eq(snap.loadedEntries, 100, 'anchor 前置 loaded=100')
        const box = await page.locator('[data-jobs-virtual-scroll]').boundingBox()
        assert(!!box, '无法取得滚动容器 box')
        await page.mouse.move(box.x + box.width * 0.5, box.y + Math.min(220, box.height * 0.45))
        // 真实 wheel 滚到中间（约 900px；行高约 50-70）
        await page.mouse.wheel(0, 900)
        await sleep(160)
        snap = await settleList(page, 100)
        assert(snap.scrollTop > 200, `锚点前应已滚动: scrollTop=${snap.scrollTop}`)
        assert(snap.pinnedKey === null, '锚点前不应有 pinned 行')
        const before = { scrollTop: snap.scrollTop, visibleStart: snap.visibleStart, visibleEnd: snap.visibleEnd, topKey: visibleTopKey(snap), rangeStart: snap.rangeStart, rangeEnd: snap.rangeEnd, renderedEntries: snap.renderedEntries }
        const beforeTopRow = (snap.renderedLayout || []).find((x) => x.index === snap.visibleStart)
        assert(!!beforeTopRow, '锚点前缺少 top row')
        const anchorKey = snap.rowKeys[snap.visibleStart]
        snap = await loadNextPage(page, 150)
        dom = await getDom(page)
        assert(Math.abs(snap.scrollTop - before.scrollTop) <= 1, `加载更多后 scrollTop 漂移: ${before.scrollTop} → ${snap.scrollTop}`)
        eq(snap.visibleStart, before.visibleStart, '加载更多后 visibleStart 应不变')
        eq(snap.visibleEnd, before.visibleEnd, '加载更多后 visibleEnd 应不变')
        eq(snap.rowKeys[snap.visibleStart], anchorKey, '顶部锚点行 key 应不变')
        eq(snap.pinnedKey, null, '加载更多后仍不应有 pinned 行')
        eq(snap.loadedEntries, 150, '加载后 loadedEntries')
        eq(snap.loadedRows, 150, '加载后 loadedRows')
        const afterTopRow = (snap.renderedLayout || []).find((x) => x.key === anchorKey)
        assert(!!afterTopRow && Math.abs(afterTopRow.top - (beforeTopRow ? beforeTopRow.top : afterTopRow.top)) <= 1, `锚点行 offset 应不变: ${anchorKey}`)
        await assertVirtualSnapshot(page, snap, dom, '锚点后')
        assert(new URL(page.url()).searchParams.get('page') === '3', `URL page=3: ${page.url()}`)
        mockEvidence.anchor = { before, after: { scrollTop: snap.scrollTop, visibleStart: snap.visibleStart, visibleEnd: snap.visibleEnd, topKey: anchorKey, renderedEntries: snap.renderedEntries, loadedEntries: snap.loadedEntries } }
        return `scrollTop ${before.scrollTop.toFixed(0)}→${snap.scrollTop.toFixed(0)} 保持；visibleStart=${snap.visibleStart} 锚点 ${anchorKey} 不变；loaded 100→150`
      })

      // 5) 20 轮 wheel 往返滚动：无空白/重叠/错位/重复；DOM 恒定
      await check('MOCK-V05', '20 轮真实 mouse.wheel 往返滚动：每轮无空白/重叠/错位/重复，DOM 行数恒定（视口决定），scrollTop 实际变化', async () => {
        // 当前 loaded=150；继续加载到 2500 之后滚轮（更多可滚范围），同时补足 10/20/50 页 checkpoint 由 V02 已测过；此处直接设为 2500 状态也可：
        // 为保持独立，加载回 2500（若当前不是），随后滚动
        while ((await getSnap(page)).loadedEntries < 2500) {
          const s = await getSnap(page)
          if (!s.accumulator || !s.accumulator.hasMore) break
          await loadNextPage(page, s.loadedEntries + PAGE_SIZE)
        }
        snap = await settleList(page, 2500)
        eq(snap.loadedEntries, 2500, '滚动测试前 loaded=2500')
        // 回到顶部再开始 20 轮
        await page.locator('[data-jobs-virtual-scroll]').focus()
        await page.keyboard.press('Home')
        await sleep(160)
        snap = await settleList(page)
        // Home 会把焦点落到首行按钮（pinned）；先聚焦滚动容器外的搜索框清 pin，再做无 pin 的 wheel 往返。
        await page.locator('.search-inp').focus()
        await sleep(240)
        snap = await settleList(page)
        eq(snap.pinnedKey, null, '滚轮往返前 pinnedKey 应为 null')
        const box = await page.locator('[data-jobs-virtual-scroll]').boundingBox()
        await page.mouse.move(box.x + box.width * 0.5, box.y + Math.min(220, box.height * 0.45))
        const deltas = [900, -600, 1200, -800, 1000, -500, 1500, -1000, 700, -600, 1300, -900, 900, -700, 1600, -1100, 800, -500, 1200, -800]
        const rounds = []
        let prevScroll = snap.scrollTop
        for (let round = 0; round < deltas.length; round += 1) {
          const delta = deltas[round]
          await page.mouse.wheel(0, delta)
          await sleep(90)
          snap = await settleList(page)
          dom = await getDom(page)
          assert(snap.pinnedKey === null, `round ${round + 1}: 滚轮期间不应 pinned（焦点在滚动容器而非行）: ${snap.pinnedKey}`)
          assert(snap.scrollTop !== prevScroll, `round ${round + 1}: scrollTop 未变化（wheel delta=${delta}, scrollTop=${snap.scrollTop}）`)
          await assertVirtualSnapshot(page, snap, dom, `round ${round + 1}`)
          assert(dom.vrowCount <= 24, `round ${round + 1}: DOM 行数=${dom.vrowCount} 应受视口限制`)
          rounds.push({ round: round + 1, delta, scrollTop: Number(snap.scrollTop.toFixed(1)), visibleStart: snap.visibleStart, visibleEnd: snap.visibleEnd, renderedEntries: snap.renderedEntries, rangeStart: snap.rangeStart, rangeEnd: snap.rangeEnd, measuredCount: snap.measuredCount })
          prevScroll = snap.scrollTop
        }
        mockEvidence.scroll_rounds = rounds
        mockEvidence.scroll_rounds_summary = {
          count: rounds.length,
          minRendered: Math.min(...rounds.map((r) => r.renderedEntries)),
          maxRendered: Math.max(...rounds.map((r) => r.renderedEntries)),
          minScrollTop: Math.min(...rounds.map((r) => r.scrollTop)),
          maxScrollTop: Math.max(...rounds.map((r) => r.scrollTop)),
        }
        return `20 轮 wheel 完成：scrollTop ${rounds[0].scrollTop}→${rounds[rounds.length - 1].scrollTop}；rendered ${Math.min(...rounds.map((r) => r.renderedEntries))}..${Math.max(...rounds.map((r) => r.renderedEntries))} 恒定；全部无空白/重叠/错位`
      })

      // 6) 搜索（防抖）→ reset → source → mode → status → sort → size → reset
      await check('MOCK-V06', '搜索 ACDOCA（240ms 防抖，仅 1 次 keyword 请求无 cursor）：回顶、page=1、结果 100 条/首屏 50 条、无旧行残留', async () => {
        const beforeReq = mockState.groupsRequests.length
        await page.locator('.search-inp').fill('ACDOCA')
        await waitFor(() => mockState.groupsRequests.length === beforeReq + 1 && mockState.groupsRequests[mockState.groupsRequests.length - 1].params.keyword === 'ACDOCA', 6000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50
        }, 8000)
        snap = await settleList(page, 50)
        dom = await getDom(page)
        const req = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        eq(req.params.keyword, 'ACDOCA', 'keyword')
        eq(req.params.limit, '50', 'limit')
        assert(!('cursor' in req.params), '搜索请求不应带旧 cursor')
        eq(snap.loadedEntries, 50, '搜索结果首屏 loadedEntries')
        eq(snap.loadedRows, 50, '搜索结果首屏 loadedRows')
        eq(snap.accumulator.total, 100, 'total=100')
        eq(snap.matchedTasks, 100, 'matched_tasks=100（snapshot.matchedTasks）')
        eq(snap.scrollTop, 0, '搜索后应回顶')
        eq(snap.visibleStart, 0, '搜索后 visibleStart=0')
        const expected = looseExpected((j) => j.id % 25 === 0).slice(0, 50)
        eq(snap.entryKeys.join('|'), expected.join('|'), '搜索首屏 entryKeys（ACDOCA 命中 ids 2500..1275）')
        eq(snap.loadedRows, 50, 'search row count')
        assert(snap.renderedEntries < 50, '搜索首屏也应虚拟化')
        await assertVirtualSnapshot(page, snap, dom, '搜索')
        assert(new URL(page.url()).searchParams.get('q') === 'ACDOCA', `URL q=ACDOCA: ${page.url()}`)
        assert(!new URL(page.url()).searchParams.has('page'), `搜索后 page 应重置: ${page.url()}`)
        assert(dom.gnames.length === 0 && dom.gcards === 0, 'loose 搜索结果不应出现组卡片')
        return `1 次 keyword 请求；total=100；loaded=50；rendered=${snap.renderedEntries}；scrollTop=0`
      })

      await check('MOCK-V07', 'reload/reset 回默认：URL 清空、loaded=50、回顶、rowKeys=j:2500..2451；旧搜索行/游标不残留', async () => {
        await page.locator('.reset-btn').click()
        await waitFor(() => {
          const u = new URL(page.url())
          return u.pathname === '/jobs' && u.search === ''
        }, 5000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50
        }, 8000)
        snap = await settleList(page, 50)
        dom = await getDom(page)
        eq(snap.scrollTop, 0, 'reset 后 scrollTop=0')
        eq(snap.loadedEntries, 50, 'reset 后 loadedEntries=50')
        eq(snap.accumulator.loadedPages, 1, 'reset 后 loadedPages=1')
        eq(snap.accumulator.hasMore, true, 'reset 后 hasMore=true')
        eq(snap.entryKeys[0], 'j:2500', 'reset 后首 key')
        eq(snap.entryKeys[49], 'j:2451', 'reset 后末 key')
        assert(!('keyword' in mockState.groupsRequests[mockState.groupsRequests.length - 1].params), 'reset 后请求不应带 keyword')
        await assertVirtualSnapshot(page, snap, dom, 'reset')
        return 'URL 清空；loaded=50；scrollTop=0；无旧搜索残留'
      })

      await check('MOCK-V08', '数据源 source_id=2 / 同步模式 mode=slice / 状态 status=failed 筛选：各自无 cursor 回第 1 页、回顶、loaded=50，entryKeys 与服务端筛选全集精确一致', async () => {
        // source=2 → id%3===1
        let before = mockState.groupsRequests.length
        await page.locator('select[aria-label="按数据源筛选"]').selectOption('2')
        await waitFor(() => mockState.groupsRequests.length > before && mockState.groupsRequests[mockState.groupsRequests.length - 1].params.source_id === '2', 5000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.accumulator.sourceCount > 0
        }, 8000)
        snap = await settleList(page, 50)
        let req = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        let expected = looseExpected((j) => 1 + (j.id % 3) === 2).slice(0, 50)
        assert(!('cursor' in req.params) && req.params.source_id === '2', `source 请求参数: ${JSON.stringify(req.params)}`)
        eq(snap.entryKeys.join('|'), expected.join('|'), 'source=2 首屏 entryKeys')
        eq(snap.scrollTop, 0, 'source 筛选后回顶')
        eq(snap.loadedEntries, 50, 'source loaded=50')
        eq(snap.accumulator.total, 834, 'source=2 total')
        assert(new URL(page.url()).searchParams.get('source') === '2', `URL source=2: ${page.url()}`)
        // reset → mode=slice (id%5===0)
        await page.locator('.reset-btn').click()
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50 && !new URL(page.url()).searchParams.has('source')
        }, 8000)
        await settleList(page, 50)
        before = mockState.groupsRequests.length
        await page.locator('select[aria-label="按同步模式筛选"]').selectOption('slice')
        await waitFor(() => mockState.groupsRequests.length > before && mockState.groupsRequests[mockState.groupsRequests.length - 1].params.mode === 'slice', 5000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50
        }, 8000)
        snap = await settleList(page, 50)
        req = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        expected = looseExpected((j) => j.id % 5 === 0).slice(0, 50)
        assert(!('cursor' in req.params) && req.params.mode === 'slice', `mode 请求参数: ${JSON.stringify(req.params)}`)
        eq(snap.entryKeys.join('|'), expected.join('|'), 'mode=slice 首屏 entryKeys')
        eq(snap.accumulator.total, 500, 'mode=slice total')
        eq(snap.scrollTop, 0, 'mode 筛选后回顶')
        // reset → status=failed (id%11===0)
        await page.locator('.reset-btn').click()
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50 && !new URL(page.url()).searchParams.has('mode')
        }, 8000)
        await settleList(page, 50)
        before = mockState.groupsRequests.length
        await page.locator('select[aria-label="按状态筛选"]').selectOption('failed')
        await waitFor(() => mockState.groupsRequests.length > before && mockState.groupsRequests[mockState.groupsRequests.length - 1].params.status === 'failed', 5000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50
        }, 8000)
        snap = await settleList(page, 50)
        req = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        expected = looseExpected((j) => j.id % 11 === 0).slice(0, 50)
        assert(!('cursor' in req.params) && req.params.status === 'failed', `status 请求参数: ${JSON.stringify(req.params)}`)
        eq(snap.entryKeys.join('|'), expected.join('|'), 'status=failed 首屏 entryKeys')
        eq(snap.accumulator.total, 227, 'status=failed total')
        eq(snap.scrollTop, 0, 'status 筛选后回顶')
        await page.locator('.reset-btn').click()
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50 && !new URL(page.url()).searchParams.has('status')
        }, 8000)
        await settleList(page, 50)
        return 'source=2 total=834 / mode=slice total=500 / status=failed total=227；三者均无 cursor、回顶、entryKeys 与服务端筛选精确一致'
      })

      await check('MOCK-V09', '排序 name：sort=name 无 cursor 回第 1 页，首屏 entryKeys 与 NOCASE 排序期望一致（ACDOCA 25..1250）；size=100 重置加载；size 回 50 恢复', async () => {
        let before = mockState.groupsRequests.length
        await page.locator('select[aria-label="排序方式"]').selectOption('name')
        await waitFor(() => mockState.groupsRequests.length > before && mockState.groupsRequests[mockState.groupsRequests.length - 1].params.sort === 'name', 5000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50
        }, 8000)
        snap = await settleList(page, 50)
        let req = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        assert(!('cursor' in req.params) && req.params.sort === 'name', `name 请求参数: ${JSON.stringify(req.params)}`)
        const expectedName = looseExpected(() => true, (a, b) => cmpName(a, b) || a.id - b.id)
        eq(snap.entryKeys.join('|'), expectedName.slice(0, 50).join('|'), 'sort=name 首屏 entryKeys')
        eq(snap.entryKeys[0], 'j:25', 'name 首屏首 key')
        eq(snap.entryKeys[49], 'j:1250', 'name 首屏末 key')
        eq(snap.scrollTop, 0, '排序后回顶')
        eq(snap.loadedEntries, 50, '排序后 loaded=50')
        assert(new URL(page.url()).searchParams.get('sort') === 'name', `URL sort=name: ${page.url()}`)
        // reset 回 default
        await page.locator('.reset-btn').click()
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50 && !new URL(page.url()).searchParams.has('sort')
        }, 8000)
        await settleList(page, 50)
        // size=100
        before = mockState.groupsRequests.length
        await page.locator('select[aria-label="每页显示条数"]').selectOption('100')
        await waitFor(() => mockState.groupsRequests.length > before && mockState.groupsRequests[mockState.groupsRequests.length - 1].params.limit === '100', 5000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 100
        }, 8000)
        snap = await settleList(page, 100)
        req = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        eq(req.params.limit, '100', 'size=100 limit')
        eq(req.params.sort, 'default', 'size 变更后 sort=default')
        assert(!('cursor' in req.params), 'size 变更不应带 cursor')
        eq(snap.entryKeys[0], 'j:2500', 'size=100 首 key')
        eq(snap.entryKeys[99], 'j:2401', 'size=100 末 key')
        eq(snap.scrollTop, 0, 'size 变更后回顶')
        eq(snap.accumulator.loadedPages, 1, 'size=100 loadedPages=1')
        assert(new URL(page.url()).searchParams.get('size') === '100', `URL size=100: ${page.url()}`)
        // 回 50
        before = mockState.groupsRequests.length
        await page.locator('select[aria-label="每页显示条数"]').selectOption('50')
        await waitFor(() => mockState.groupsRequests.length > before && mockState.groupsRequests[mockState.groupsRequests.length - 1].params.limit === '50', 5000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50 && !new URL(page.url()).searchParams.has('size')
        }, 8000)
        snap = await settleList(page, 50)
        eq(snap.entryKeys[49], 'j:2451', 'size 回 50 后首屏末 key')
        return `sort=name 首屏 j:25..j:1250；size=100 loaded=100（j:2500..j:2401）；回 50 恢复`
      })

      // 7) picker 懒加载
      await check('MOCK-V10', '归组 picker 候选懒加载：打开前 0 次 /api/jobs → 打开 1 次（2500 候选）→ 取消重开仍 1 次 → 刷新后失效再打开 2 次', async () => {
        eq(mockState.jobsListRequests.length, 0, '打开 picker 前不应调用全量 /api/jobs')
        await page.getByRole('button', { name: '新建总任务', exact: true }).click()
        await page.waitForSelector('.pick-body', { timeout: 8000 })
        await waitFor(() => mockState.jobsListRequests.length === 1, 5000)
        await page.waitForFunction(() => !document.querySelector('[data-jobs-picker-loading="1"]') && document.querySelectorAll('.pick-body .pick').length > 0, null, { timeout: 15000 })
        eq(await page.locator('.pick-body .pick').count(), 2500, 'picker 候选数')
        await page.locator('.modal-foot button', { hasText: '取消' }).click()
        await page.waitForSelector('.pick-body', { state: 'detached', timeout: 5000 })
        await page.getByRole('button', { name: '新建总任务', exact: true }).click()
        await page.waitForSelector('.pick-body', { timeout: 8000 })
        await page.waitForFunction(() => document.querySelectorAll('.pick-body .pick').length === 2500, null, { timeout: 10000 })
        eq(mockState.jobsListRequests.length, 1, '取消重开应保留缓存')
        await page.locator('.modal-foot button', { hasText: '取消' }).click()
        await page.waitForSelector('.pick-body', { state: 'detached', timeout: 5000 })
        await page.locator('button[aria-label="刷新任务列表"]').click()
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50
        }, 8000)
        await settleList(page, 50)
        await page.getByRole('button', { name: '新建总任务', exact: true }).click()
        await page.waitForSelector('.pick-body', { timeout: 8000 })
        await waitFor(() => mockState.jobsListRequests.length === 2, 5000)
        await page.waitForFunction(() => document.querySelectorAll('.pick-body .pick').length === 2500, null, { timeout: 15000 })
        eq(mockState.jobsListRequests.length, 2, '刷新后重开 picker 应重新懒加载')
        await page.locator('.modal-foot button', { hasText: '取消' }).click()
        await page.waitForSelector('.pick-body', { state: 'detached', timeout: 5000 })
        return 'picker：0→1 次（2500 候选）→重开仍 1→刷新后打开 2 次'
      })

      // 8) 失败重试保留旧列表/滚动
      await check('MOCK-V11', '加载更多失败：保留已加载 50 条/虚拟行/scrollTop，显示内联错误；重试复用同 cursor 成功加载到 100 条，锚点/无重正常', async () => {
        const before = await getSnap(page)
        const reqCount = mockState.groupsRequests.length
        mockState.failNextMoreOnce = true
        await page.locator('[data-jobs-load-more="1"]').click()
        await page.waitForSelector('[data-jobs-more-error="1"]', { timeout: 8000 })
        await sleep(120)
        let s = await getSnap(page)
        eq(s.loadedEntries, 50, '失败后 loadedEntries 保持 50')
        eq(s.loadedRows, 50, '失败后 loadedRows 保持 50')
        eq(s.accumulator.lastAppend.seq, before.accumulator.lastAppend.seq, '失败不应产生新 append')
        eq(s.scrollTop, before.scrollTop, '失败后 scrollTop 保持')
        eq(s.rowKeys.join('|'), before.rowKeys.join('|'), '失败后 rowKeys 保持')
        eq(s.pinnedKey, null, '失败后不应 pinned')
        const errText = (await page.locator('[data-jobs-more-error="1"]').innerText()).replace(/\s+/g, ' ')
        assert(errText.includes('模拟加载更多失败'), `错误文案: ${errText}`)
        const failedReq = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        eq(failedReq.status, 500, '失败请求状态')
        // 重试
        await page.locator('[data-jobs-retry-more="1"]').click()
        await waitFor(async () => {
          const x = await getSnap(page)
          return x && x.loadedEntries === 100 && x.accumulator && !x.accumulator.loading && !x.accumulator.loadingMore
        }, 10000)
        await page.waitForFunction(() => !document.querySelector('[data-jobs-more-error="1"]'), null, { timeout: 5000 })
        s = await settleList(page, 100)
        dom = await getDom(page)
        eq(mockState.groupsRequests.length, reqCount + 2, '失败+重试共 2 个请求')
        const retryReq = mockState.groupsRequests[mockState.groupsRequests.length - 1]
        eq(retryReq.params.cursor, failedReq.params.cursor, '重试应复用失败请求的 cursor')
        eq(retryReq.status, 200, '重试成功')
        // 重试的 cursor 是上一页（第 1 页）返回的 next_cursor；确认上一页请求 next_cursor 与失败请求 cursor 一致
        eq(s.loadedEntries, 100, '重试后 loadedEntries=100')
        eq(s.loadedRows, 100, '重试后 loadedRows=100')
        eq(s.rowKeys[99], 'j:2401', '重试后末 key')
        assert(new URL(page.url()).searchParams.get('page') === '2', `重试后 URL page=2: ${page.url()}`)
        await assertVirtualSnapshot(page, s, dom, '重试后')
        return `失败保留 50 条/游标/scrollTop；同 cursor 重试成功 → 100 条 page=2`
      })

      // 9) 键盘 / ARIA / pin / fallback
      await check('MOCK-V12', '键盘 ArrowDown/ArrowDown/End/Home 按行移动焦点；ARIA posinset/setsize/level 正确；End 到末行后滚入视口', async () => {
        // 回顶：点击滚动容器并 Home（真实键盘）
        const scroller = page.locator('[data-jobs-virtual-scroll]')
        await scroller.focus()
        await page.keyboard.press('Home')
        await sleep(160)
        snap = await settleList(page)
        // Home 会聚焦 j:2500 的“运行”按钮
        dom = await getDom(page)
        let activeKey = dom.activeRowKey
        let activeTag = dom.activeTag
        assert(activeKey === 'j:2500', `Home 后应聚焦首行，实际 ${activeKey} (${activeTag})`)
        await page.keyboard.press('ArrowDown')
        await sleep(120)
        dom = await getDom(page)
        eq(dom.activeRowKey, 'j:2499', 'ArrowDown 后应到下一行 j:2499')
        await page.keyboard.press('ArrowDown')
        await sleep(120)
        dom = await getDom(page)
        eq(dom.activeRowKey, 'j:2498', '第二次 ArrowDown 后应到 j:2498')
        // End → 当前已加载 100 行的最后一行 j:2401
        await page.keyboard.press('End')
        await sleep(200)
        await settleList(page)
        dom = await getDom(page)
        eq(dom.activeRowKey, 'j:2401', 'End 后应聚焦最后已加载行 j:2401')
        snap = await getSnap(page)
        eq(snap.pinnedKey, 'j:2401', 'End 聚焦行应 pinned')
        eq(snap.visibleEnd, 100, 'End 后应滚到末尾 visibleEnd=100')
        const lastRow = dom.rows.find((r) => r.key === 'j:2401')
        assert(!!lastRow, 'End 后末行应在 DOM')
        eq(lastRow.posinset, '100', '末行 aria-posinset=100')
        eq(lastRow.setsize, '100', '末行 aria-setsize=100')
        eq(lastRow.level, '1', 'loose 行 aria-level=1')
        assert(dom.activeTag === 'BUTTON', `焦点应落在行内按钮上，实际 ${dom.activeTag}`)
        assert((await page.evaluate(() => !!document.activeElement?.closest('[role="list"]'))), 'activeElement 应在 role=list 内')
        // Home 回顶
        await page.keyboard.press('Home')
        await sleep(200)
        await settleList(page)
        dom = await getDom(page)
        eq(dom.activeRowKey, 'j:2500', 'Home 后应回首行')
        eq((await getSnap(page)).scrollTop, 0, 'Home 后 scrollTop=0')
        return `ArrowDown ×2 → j:2499→j:2498；End → j:2401（posinset=100, setsize=100, level=1）；Home → j:2500, scrollTop=0`
      })

      await check('MOCK-V13', '焦点 pin：聚焦行滚出窗口仍保留 DOM 与焦点（pinnedKey、renderedEntries=window+1）；焦点移出滚动容器后失焦回收、行从 DOM 移除', async () => {
        // 当前在顶部并聚焦 j:2500 的按钮；聚焦 j:2500 行（Home 已聚焦）
        snap = await getSnap(page)
        eq(snap.pinnedKey, 'j:2500', '聚焦行 pinnedKey')
        const box = await page.locator('[data-jobs-virtual-scroll]').boundingBox()
        await page.mouse.move(box.x + box.width * 0.5, box.y + Math.min(220, box.height * 0.45))
        await page.mouse.wheel(0, 1800)
        await sleep(160)
        snap = await settleList(page)
        dom = await getDom(page)
        assert(snap.scrollTop > 1400, `应已向下滚动: ${snap.scrollTop}`)
        eq(snap.pinnedKey, 'j:2500', '滚远后 pinnedKey 仍为 j:2500')
        assert(snap.rangeStart > 0, 'rangeStart 应>0（j:2500 不在窗口）')
        assert(snap.renderedKeys.includes('j:2500'), 'pinned 行应在 renderedKeys')
        assert(dom.rows.some((r) => r.key === 'j:2500'), 'pinned 行应仍在 DOM')
        eq(dom.activeRowKey, 'j:2500', '焦点仍在 pinned 行按钮上')
        eq(snap.renderedEntries, (snap.rangeEnd - snap.rangeStart) + 1, 'renderedEntries 应为 window 行数 + pinned 1 行')
        await assertVirtualSnapshot(page, snap, dom, 'pin 滚远')
        // 焦点移到滚动容器外的搜索框 → 失焦回收
        await page.locator('.search-inp').focus()
        await sleep(220)
        snap = await settleList(page)
        dom = await getDom(page)
        eq(snap.pinnedKey, null, '焦点移出后 pinnedKey 应清空')
        assert(!snap.renderedKeys.includes('j:2500'), '失焦后 pinned 行应被回收出 renderedKeys')
        assert(!dom.rows.some((r) => r.key === 'j:2500'), '失焦后 pinned 行应不在 DOM')
        assert(snap.renderedEntries === snap.rangeEnd - snap.rangeStart, '失焦后 renderedEntries 应=窗口行数')
        return `滚到 ${snap.scrollTop.toFixed(0)}：pinned j:2500 保留 DOM/焦点，rendered=window+1；焦点移出后 pinnedKey=null、行回收`
      })

      // 10) 行操作（编辑/启停/删除/运行）在滚动后的目标正确
      await check('MOCK-V14', '滚动后编辑目标正确：点击 j:2499 的「编辑」→ JobDialog 打开且名称输入值=该行任务名；关闭后列表/滚动不变', async () => {
        // 回顶（Home via 滚动容器 focus，然后滚到顶部，无 pin 保留？focus 容器 → Home 聚焦首行按钮并 pin j:2500；点编辑后焦点进弹框，pinned 会因 focusout 计时清掉）
        await page.locator('[data-jobs-virtual-scroll]').focus()
        await page.keyboard.press('Home')
        await sleep(160)
        await settleList(page)
        const row = page.locator('[data-vrow-key="j:2499"]')
        await row.scrollIntoViewIfNeeded()
        mockState.compactListLimit = 20 // JobForm 会调 api.jobs.list 做依赖候选；mock 仅返回 20 条避免 2500 复选项干扰（不影响被编辑 job 数据）
        await row.getByRole('button', { name: '编辑', exact: true }).click()
        await page.waitForSelector('.jm', { timeout: 10000 })
        // 等待表单初始化出任务名称（props.job → draft.name）
        const nameInput = page.locator('.jm input.input').first()
        await waitFor(async () => {
          try {
            return (await nameInput.inputValue()) === '订单同步 2499'
          } catch {
            return false
          }
        }, 15000)
        eq(await nameInput.inputValue(), '订单同步 2499', '编辑弹框名称应为点击行任务名')
        const title = (await page.locator('.jm-title').innerText()).trim()
        assert(title.includes('订单同步 2499'), `弹框标题应含任务名: ${title}`)
        await page.locator('.jm-close').click()
        await page.waitForSelector('.jm', { state: 'detached', timeout: 8000 }).catch(async () => {
          // 若出现未保存确认（不应有），点击不保存/取消
          const cancel = page.locator('.overlay button', { hasText: '取消' }).last()
          if (await cancel.count()) await cancel.click()
          await page.waitForSelector('.jm', { state: 'detached', timeout: 5000 })
        })
        mockState.compactListLimit = null
        const s = await getSnap(page)
        eq(s.loadedEntries, 100, '关闭编辑后 loadedEntries 仍 100')
        eq(s.rowKeys.length, 100, '关闭编辑后 rowKeys 长度不变')
        assert(!mockState.mutations.some((m) => m.path.includes('/jobs/2499')), '打开/关闭编辑不应产生写请求')
        return `JobDialog 标题/名称=订单同步 2499；无写请求；列表保持 100 行`
      })

      await check('MOCK-V15', '滚动到末尾行后键盘 Enter 触发「启停」目标正确（j:2401）→ 重载第 1 页回顶；聚焦行被替换 → 焦点 fallback 到滚动容器（不落 body）', async () => {
        const scroller = page.locator('[data-jobs-virtual-scroll]')
        await scroller.focus()
        await page.keyboard.press('End')
        await sleep(220)
        await settleList(page)
        let domNow = await getDom(page)
        eq(domNow.activeRowKey, 'j:2401', 'End 后焦点应在末行 j:2401')
        const target = domNow.rows.find((r) => r.key === 'j:2401')
        assert(!!target, '末行 DOM 存在')
        const targetJob = dataset().jobById.get(2401)
        const expectedEnabled = !targetJob.enabled
        mockState.mutations = []
        // 在 j:2401 行内找「暂停/启用」按钮并聚焦（真实 locator.focus），按 Enter（真实键盘）
        const row = page.locator('[data-vrow-key="j:2401"]')
        const toggleBtn = row.getByRole('button', { name: /^(暂停|启用)$/ })
        await toggleBtn.focus()
        await page.keyboard.press('Enter')
        await waitFor(() => mockState.mutations.some((m) => m.method === 'PUT' && m.path === '/api/jobs/2401/enabled'), 8000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50 && s.scrollTop === 0
        }, 15000)
        await settleList(page, 50)
        const mut = mockState.mutations.find((m) => m.method === 'PUT' && m.path === '/api/jobs/2401/enabled')
        eq(mut.id, 2401, 'PUT enabled 目标 id')
        eq(mut.body.enabled, expectedEnabled, 'PUT enabled 应为该 job 当前状态取反')
        const s = await getSnap(page)
        eq(s.loadedEntries, 50, '启停后重置第 1 页 loaded=50')
        eq(s.scrollTop, 0, '启停后回顶')
        eq(s.rowKeys[0], 'j:2500', '启停后首行 key')
        assert(!s.rowKeys.includes('j:2401'), 'j:2401 不应出现在第 1 页（已被替换出焦点行）')
        domNow = await getDom(page)
        assert(domNow.activeIsScroller, `焦点应 fallback 到滚动容器，实际 activeTag=${domNow.activeTag}, row=${domNow.activeRowKey}`)
        assert(domNow.activeTag !== 'BODY', '焦点不应落到 body')
        eq(s.pinnedKey, null, '焦点 fallback 后 pinnedKey=null')
        await assertVirtualSnapshot(page, s, domNow, '启停后')
        return `Enter on j:2401 toggle → PUT /api/jobs/2401/enabled enabled=${expectedEnabled}；reload page1 loaded=50 scrollTop=0；焦点 fallback 到滚动容器（${domNow.activeTag}）`
      })

      await check('MOCK-V16', '滚动后删除目标正确：j:2498 删除（确认弹层文案含该任务名）→ DELETE id=2498 → 重载后该行消失、无重复、仍虚拟化', async () => {
        // 当前回顶 loaded=50（j:2500..j:2451）；j:2498 在第 3 行，可视
        const row = page.locator('[data-vrow-key="j:2498"]')
        assert((await row.count()) > 0, 'j:2498 应在可视行')
        const before = await getSnap(page)
        mockState.mutations = []
        await row.locator('.jr-del').click()
        await page.waitForSelector('.overlay', { timeout: 5000 })
        const confirmText = (await page.locator('.overlay').innerText()).replace(/\s+/g, ' ')
        assert(confirmText.includes('订单同步 2498'), `确认弹层应含任务名「订单同步 2498」: ${confirmText.slice(0, 160)}`)
        await page.getByRole('button', { name: '删除任务', exact: true }).click()
        await waitFor(() => mockState.mutations.some((m) => m.method === 'DELETE' && m.id === 2498), 8000)
        await waitFor(async () => {
          const s = await getSnap(page)
          return s && s.accumulator && !s.accumulator.loading && s.loadedEntries === 50 && s.scrollTop === 0
        }, 12000)
        await settleList(page, 50)
        const del = mockState.mutations.find((m) => m.method === 'DELETE')
        eq(del.id, 2498, 'DELETE 目标 id')
        const s = await getSnap(page)
        eq(s.accumulator.total, 2499, '删除后 total=2499')
        eq(s.loadedEntries, 50, '删除后第 1 页 loaded=50')
        assert(!s.rowKeys.includes('j:2498'), 'j:2498 应从已加载 rowKeys 消失')
        eq(s.rowKeys[0], 'j:2500', '删除后首行仍 j:2500')
        eq(s.rowKeys[49], 'j:2450', '删除后第 50 行补位 j:2450')
        eq(new Set(s.rowKeys).size, 50, '删除后 rowKeys 无重复')
        eq(dataset().jobById.has(2498), false, 'mock 数据集应已删除 2498')
        dom = await getDom(page)
        await assertVirtualSnapshot(page, s, dom, '删除后')
        return `确认弹层含订单同步 2498 → DELETE id=2498 → loaded=50（j:2500..j:2450）、total=2499、无重复`
      })

      await check('MOCK-V17', '滚动后「运行」目标正确：点 j:2500 运行 → POST /api/jobs/2500/run（非其他行）→ 跳转 /runs', async () => {
        mockState.mutations = []
        const row = page.locator('[data-vrow-key="j:2500"]')
        assert((await row.count()) > 0, 'j:2500 应可视')
        await row.getByRole('button', { name: '运行', exact: true }).click()
        await waitFor(() => mockState.mutations.some((m) => m.method === 'POST' && m.path === '/api/jobs/2500/run'), 8000)
        const runMut = mockState.mutations.find((m) => m.method === 'POST' && m.path === '/api/jobs/2500/run')
        eq(runMut.id, 2500, 'run 目标 id')
        await page.waitForURL('**/runs**', { timeout: 8000 })
        assert(new URL(page.url()).pathname === '/runs', `应跳转 /runs: ${page.url()}`)
        return 'POST /api/jobs/2500/run；URL=/runs'
      })
      await page.close()

      /* ==================================================================== */
      /* MOCK — 500 子任务大组                                                  */
      /* ==================================================================== */
      activeDatasetKey = 'bigGroup'
      resetMockLog('bigGroup')
      group('MOCK bigGroup：500 子任务大组按行虚拟化')
      const bp = await context.newPage()
      bp.on('pageerror', (e) => pageErrors.push(`bigGroup: ${String(e)}`))
      bp.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(`bigGroup: ${m.text().slice(0, 240)}`)
      })
      await installMockRoutes(bp)
      await gotoJobs(bp)
      let bs = await getSnap(bp)
      let bd = await getDom(bp)

      await check('MOCK-B01', '500 子任务大组：loadedEntries=41（1 组+40 loose）但 flattened rows=541（1 header+500 child+40 loose）；DOM 只渲染可视行（远小于 500 个子任务），不整组渲染', async () => {
        eq(mockState.groupsRequests.length, 1, 'bigGroup 首屏请求数')
        eq(bs.loadedEntries, 41, 'loadedEntries')
        eq(bs.loadedRows, 541, 'loadedRows')
        eq(bs.allKinds.groupHeader, 1, 'allKinds.groupHeader')
        eq(bs.allKinds.groupChild, 500, 'allKinds.groupChild')
        eq(bs.allKinds.looseJob, 40, 'allKinds.looseJob')
        eq(bs.rowKeys.length, 541, 'rowKeys 长度')
        eq(bs.rowKeys[0], 'g:900001', '首行应是组头')
        eq(bs.rowKeys[1], 'k:900001:800500', '第一个 kid（id DESC）')
        eq(bs.rowKeys[500], 'k:900001:800001', '第 500 个 kid')
        eq(bs.rowKeys[501], 'j:40', '组后第一个 loose')
        eq(new Set(bs.rowKeys).size, 541, 'rowKeys 无重复')
        assert(bs.renderedKinds.groupChild <= 40, `DOM 渲染的 child 行应远小于 500: ${bs.renderedKinds.groupChild}`)
        assert(bs.renderedEntries < 60, `DOM 渲染总行数应受视口限制: ${bs.renderedEntries}`)
        eq(bs.renderedKinds.groupHeader, 1, '可视组头=1')
        eq(bs.renderedKinds.groupChild, bd.rows.filter((r) => r.kind === 'group-child').length, 'DOM child 数=renderedKinds.groupChild')
        eq(bd.gnames.length, 1, '可视 .gname 数=1（header）')
        eq(bd.gnames[0], '超大任务组 500', '组名')
        eq(bd.gcards, bs.renderedEntries, '.gcard 数=渲染行数（header+child）')
        eq(bs.renderedKinds.looseJob, 0, '首屏（overscan 120）不应渲染到 loose')
        await assertVirtualSnapshot(bp, bs, bd, 'bigGroup 首屏')
        // 所有 500 个 kid key 都在 rowKeys 中（虚拟窗口不等于已加载丢失）
        for (let k = 1; k <= 500; k += 1) {
          const key = `k:900001:${800000 + k}`
          if (bs.rowKeys.indexOf(key) < 0) throw new Error(`rowKeys 缺少 ${key}`)
        }
        mockEvidence.big_group = {
          loadedEntries: bs.loadedEntries,
          loadedRows: bs.loadedRows,
          allKinds: bs.allKinds,
          renderedEntries: bs.renderedEntries,
          renderedKinds: bs.renderedKinds,
          domNodes: bs.documentNodes,
          renderedChildDOM: bd.rows.filter((r) => r.kind === 'group-child').length,
        }
        return `loadedEntries=41 / loadedRows=541；DOM 仅渲染 ${bs.renderedEntries} 行（child=${bs.renderedKinds.groupChild}，非 500）；500 kid keys 全在 rowKeys`
      })

      await check('MOCK-B02', 'wheel 滚动到 500 子任务大组末尾：最后 kid k:900001:800001 进入 DOM/renderedKeys（aria-posinset=501,setsize=541），全程 child DOM 仍 <60；无空白/重叠', async () => {
        const box = await bp.locator('[data-jobs-virtual-scroll]').boundingBox()
        await bp.mouse.move(box.x + box.width * 0.5, box.y + Math.min(220, box.height * 0.45))
        let lastKidSeen = false
        // 步长 900 小于可视窗口（612+2×420≈1452），保证最后 kid 一定会落入某一轮窗口（1800 会跨过它）。
        for (let i = 0; i < 60; i += 1) {
          await bp.mouse.wheel(0, 900)
          await sleep(90)
          bs = await settleList(bp)
          if (bs.renderedKeys.includes('k:900001:800001')) {
            lastKidSeen = true
            break
          }
        }
        assert(lastKidSeen, `未能通过 wheel 滚到最后 kid；当前 scrollTop=${bs.scrollTop} / range=${bs.rangeStart}..${bs.rangeEnd}`)
        bd = await getDom(bp)
        await assertVirtualSnapshot(bp, bs, bd, 'bigGroup 末尾 kid')
        const lastKidRow = bd.rows.find((r) => r.key === 'k:900001:800001')
        assert(!!lastKidRow, '最后 kid 应在 DOM')
        eq(lastKidRow.index, 500, '最后 kid index=500')
        eq(lastKidRow.posinset, '501', '最后 kid aria-posinset=501')
        eq(lastKidRow.setsize, '541', '最后 kid aria-setsize=541')
        eq(lastKidRow.level, '2', 'child aria-level=2')
        assert(bs.renderedKinds.groupChild < 60, `滚动后渲染 child 行仍应受视口限制: ${bs.renderedKinds.groupChild}`)
        assert(bs.renderedEntries < 60, `renderedEntries=${bs.renderedEntries}`)
        assert(bs.renderedKinds.groupHeader === 0, '滚到组末尾后 header 不应在窗口（未 pin）')
        // 继续滚到最末尾：最后 loose 行也应能到达
        await bp.mouse.wheel(0, 12000)
        await sleep(200)
        bs = await settleList(bp)
        bd = await getDom(bp)
        assert(bs.renderedKeys.includes('j:1'), `滚到最底应包含最后 loose j:1: ${JSON.stringify(bs.renderedKeys)}`)
        await assertVirtualSnapshot(bp, bs, bd, 'bigGroup 最底')
        return `wheel 至末尾：最后 kid k:900001:800001 渲染（index=500/posinset=501/setsize=541/level=2）；继续到底 j:1；child DOM 数峰值受视口限制`
      })

      await check('MOCK-B03', '大组末尾指针操作目标正确：点击可视子任务行的「暂停/启用」→ PUT 目标 id=该行 data-job-id（不是组父 id/其他 kid）→ 重载回顶，组 541 行仍完整', async () => {
        // 当前在最底（j:1 附近）；选一个可视 child 行？最底是 loose。滚回一点，用 End? 我们直接以当前可视 loose j:1 做行操作也可以验证虚拟回收后指针目标；
        // 为覆盖 child 行，滚到组末尾最后 kid 位置：scrollUp wheel。
        const box = await bp.locator('[data-jobs-virtual-scroll]').boundingBox()
        await bp.mouse.move(box.x + box.width * 0.5, box.y + Math.min(220, box.height * 0.45))
        for (let i = 0; i < 20; i += 1) {
          await bp.mouse.wheel(0, -900)
          await sleep(70)
          bs = await settleList(bp)
          if (bs.renderedKinds?.groupChild > 0 && bs.renderedKinds.groupHeader === 0) break
        }
        bd = await getDom(bp)
        const childRows = bd.rows.filter((r) => r.kind === 'group-child')
        assert(childRows.length > 0, '应滚到可见 child 行')
        const targetRow = childRows.find((r) => r.jobId !== 900001)
        assert(!!targetRow, '缺少可视 child 行')
        const targetId = targetRow.jobId
        const targetJob = dataset().jobById.get(targetId)
        assert(!!targetJob && targetJob.parent_id === 900001, `目标 ${targetId} 应是该组 kid`)
        const expectedEnabled = !targetJob.enabled
        mockState.mutations = []
        const rowLoc = bp.locator(`[data-vrow-key="${targetRow.key}"]`)
        await rowLoc.getByRole('button', { name: /^(暂停|启用)$/ }).click()
        await waitFor(() => mockState.mutations.some((m) => m.method === 'PUT' && m.path === `/api/jobs/${targetId}/enabled`), 10000)
        await waitFor(async () => {
          const s = await getSnap(bp)
          return s && s.accumulator && !s.accumulator.loading && s.scrollTop === 0 && s.loadedEntries === 41
        }, 15000)
        bs = await settleList(bp, 41)
        const mut = mockState.mutations.find((m) => m.method === 'PUT')
        eq(mut.id, targetId, '大组 child 启停目标 id')
        eq(mut.body.enabled, expectedEnabled, 'enabled 取反')
        eq(bs.loadedRows, 541, '重载后大组仍 541 行')
        eq(bs.scrollTop, 0, '操作后回顶')
        eq(bs.rowKeys[0], 'g:900001', '回顶首行组头')
        eq(bs.renderedKinds.groupHeader, 1, '回顶渲染组头')
        assert(bs.renderedKinds.groupChild <= 40, '重载后 child 仍只渲染可视行')
        await assertVirtualSnapshot(bp, bs, await getDom(bp), '大组操作后')
        return `点击 child ${targetRow.key} → PUT /api/jobs/${targetId}/enabled enabled=${expectedEnabled}；重载 loadedEntries=41/rows=541/回顶`
      })
      await bp.close()
    }

    /* ====================================================================== */
    /* REAL QA — 只读首屏 / 虚拟窗口 / End 键盘 / 翻页                           */
    /* ====================================================================== */
    if (!SKIP_REAL) {
      group('REAL QA 只读：真实 /api/jobs/groups + 虚拟列表')
      const rp = await context.newPage()
      rp.on('pageerror', (e) => pageErrors.push(`real: ${String(e)}`))
      rp.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(`real: ${m.text().slice(0, 240)}`)
      })
      rp.on('request', (r) => {
        try {
          const u = new URL(r.url())
          if (u.pathname === '/api/jobs/groups') realQa.groupsRequests.push({ params: Object.fromEntries(u.searchParams.entries()) })
          if (u.pathname === '/api/jobs' && r.method() === 'GET') realQa.jobsListRequests += 1
        } catch {
          /* ignore */
        }
      })
      await rp.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await rp.waitForSelector('main.view', { timeout: 20000 })
      await waitJobsReady(rp, 30000)
      await settleList(rp)
      let rs = await getSnap(rp)
      let rd = await getDom(rp)

      await check('REAL-V01', '真实 QA 首屏：仅 1 个 groups 请求（limit=50,sort=default，无 cursor），无全量 /api/jobs；真实 rows 虚拟化（DOM 行数 < loadedEntries），entryKeys/rowKeys/ARIA 一致', async () => {
        if (rs && rs.accumulator && rs.accumulator.loading === false && (await rp.locator('[data-jobs-error="load"]').count())) {
          throw new Error('真实 QA 首屏加载失败（/api/jobs/groups？）')
        }
        eq(realQa.groupsRequests.length, 1, '真实 groups 请求数')
        const req = realQa.groupsRequests[0]
        eq(req.params.pagination, 'cursor', 'pagination')
        eq(req.params.limit, '50', 'limit')
        eq(req.params.sort, 'default', 'sort')
        for (const k of ['cursor', 'keyword', 'status', 'source_id', 'mode', 'order']) assert(!(k in req.params), `首屏不应带 ${k}: ${JSON.stringify(req.params)}`)
        eq(realQa.jobsListRequests, 0, '首屏不应调用全量 /api/jobs')
        eq(rd.cards, rs.renderedEntries, 'DOM 卡片数=renderedEntries')
        eq(rs.loadedEntries, (await rp.locator('.jobs-page').getAttribute('data-jobs-loaded')) ? Number(await rp.locator('.jobs-page').getAttribute('data-jobs-loaded')) : -1, 'data-jobs-loaded=snapshot.loadedEntries')
        assert(rs.loadedEntries > 0 && rs.loadedEntries <= 50, `真实 loadedEntries=${rs.loadedEntries}`)
        assert(rs.loadedRows >= rs.loadedEntries, `loadedRows=${rs.loadedRows} 应>=loadedEntries=${rs.loadedEntries}`)
        if (rs.loadedEntries > 8) assert(rs.renderedEntries < rs.loadedEntries, `真实 DOM 应虚拟化: rendered=${rs.renderedEntries} loaded=${rs.loadedEntries}`)
        await assertVirtualSnapshot(rp, rs, rd, '真实首屏')
        mockEvidence.real_qa_first = { loadedEntries: rs.loadedEntries, loadedRows: rs.loadedRows, renderedEntries: rs.renderedEntries, allKinds: rs.allKinds, domNodes: rs.documentNodes, viewportHeight: rs.viewportHeight }
        return `真实首屏 loaded=${rs.loadedEntries}/rows=${rs.loadedRows}/rendered=${rs.renderedEntries}；cards=${rd.cards}；page=1`
      })

      await check('REAL-V02', '真实 QA 键盘 End：聚焦滚动容器按 End → 最后一行滚入视口并进入 renderedKeys/DOM；aria-posinset=loadedRows、setsize=loadedRows；无空白/重叠', async () => {
        const scroller = rp.locator('[data-jobs-virtual-scroll]')
        await scroller.focus()
        await rp.keyboard.press('End')
        await sleep(260)
        rs = await settleList(rp)
        rd = await getDom(rp)
        const lastKey = rs.rowKeys[rs.rowKeys.length - 1]
        assert(rs.renderedKeys.includes(lastKey), `End 后 renderedKeys 应包含最后一行 ${lastKey}: ${JSON.stringify(rs.renderedKeys)}`)
        assert(rd.rows.some((r) => r.key === lastKey), '最后一行应在 DOM')
        eq(rs.pinnedKey, lastKey, 'End 聚焦行 pinnedKey 应为最后一行')
        eq(rs.visibleEnd, rs.loadedRows, 'visibleEnd 应=loadedRows')
        const lastRow = rd.rows.find((r) => r.key === lastKey)
        eq(lastRow.posinset, String(rs.loadedRows), '最后一行 aria-posinset=loadedRows')
        eq(lastRow.setsize, String(rs.loadedRows), '最后一行 aria-setsize=loadedRows')
        eq(lastRow.level, lastKey.startsWith('k:') ? '2' : '1', 'aria-level')
        eq(rd.activeTag, 'BUTTON', 'End 后焦点应在行内按钮')
        eq(rd.activeRowKey, lastKey, 'activeElement 行=最后一行')
        await assertVirtualSnapshot(rp, rs, rd, '真实 End')
        return `End → 最后一行 ${lastKey}（posinset=${rs.loadedRows}/setsize=${rs.loadedRows}）可见并聚焦；无空白/重叠`
      })

      await check('REAL-V03', '真实 QA 加载更多（若 has_more）：保留 scrollTop/锚点、page=2、loadedEntries 增加、rowKeys 无重无漏且仍虚拟化；未调用全量 /api/jobs', async () => {
        let s = await getSnap(rp)
        if (!s.accumulator.hasMore) return '真实 QA 当前 has_more=false（末页）：跳过加载更多，符合末页语义'
        const before = { loadedEntries: s.loadedEntries, loadedRows: s.loadedRows, scrollTop: s.scrollTop, visibleStart: s.visibleStart }
        const reqCount = realQa.groupsRequests.length
        // 焦点移出滚动容器（点搜索框）→ pin 回收；再点加载更多
        await rp.locator('.search-inp').focus()
        await sleep(260)
        s = await settleList(rp)
        assert(s.pinnedKey === null, '焦点移出后 pinnedKey 应清空')
        await rp.locator('[data-jobs-load-more="1"]').click()
        await waitFor(async () => {
          const x = await getSnap(rp)
          return x && x.accumulator && !x.accumulator.loading && !x.accumulator.loadingMore && x.loadedEntries > before.loadedEntries
        }, 15000)
        s = await settleList(rp)
        await sleep(120)
        rd = await getDom(rp)
        const moreReq = realQa.groupsRequests[realQa.groupsRequests.length - 1]
        assert(realQa.groupsRequests.length > reqCount, '应观测到加载更多请求')
        assert(!!moreReq.params.cursor, '加载更多请求应带 cursor')
        assert(new URL(rp.url()).searchParams.get('page') === '2', `URL page=2: ${rp.url()}`)
        assert(s.loadedEntries > before.loadedEntries, `loadedEntries 应增加: ${before.loadedEntries}→${s.loadedEntries}`)
        eq(new Set(s.rowKeys).size, s.rowKeys.length, '加载更多后 rowKeys 无重复')
        assert(s.accumulator.lastAppend.existingScanned === 0, `真实 append existingScanned=${s.accumulator.lastAppend.existingScanned}`)
        assert(
          s.accumulator.lastAppend.itemsProcessed > 0 && s.accumulator.lastAppend.itemsProcessed <= 50,
          `真实 append itemsProcessed=${s.accumulator.lastAppend.itemsProcessed}`,
        )
        await assertVirtualSnapshot(rp, s, rd, '真实加载更多后')
        assert(s.renderedEntries < s.loadedEntries, `加载更多后仍应虚拟化: rendered=${s.renderedEntries} loaded=${s.loadedEntries}`)
        return `真实加载更多：loaded ${before.loadedEntries}→${s.loadedEntries}，rows ${before.loadedRows}→${s.loadedRows}，page=2；rowKeys 无重；existingScanned=0`
      })

      await check('REAL-V04', '真实 QA 全程未调用全量 /api/jobs（只读，无 picker/写操作）', async () => {
        eq(realQa.jobsListRequests, 0, '真实 /api/jobs 全量调用次数')
        assert(realQa.groupsRequests.length >= 1, '真实 groups 请求数')
        return `真实 /api/jobs/groups 请求 ${realQa.groupsRequests.length} 次；/api/jobs 全量 0 次`
      })
      await rp.close()
    }

    await check('GLOBAL-1', 'mock 全程无未捕获页面 JS 异常；结束后 window.__D2X_JOBS_VIRTUAL__ 已卸载清理', async () => {
      eq(pageErrors.length, 0, `pageerror: ${pageErrors.slice(0, 3).join(' | ')}`)
      const leftover = await context.pages()
      if (leftover.length) {
        const still = await Promise.all(leftover.map((p) => p.evaluate(() => !!window.__D2X_JOBS_VIRTUAL__).catch(() => false)))
        assert(still.every((x) => !x), '仍有页面未清理 __D2X_JOBS_VIRTUAL__')
      }
      cleanupChecks.push('hook-unmounted')
      return `pageerror=0；所有页面关闭后 hook 已清理`
    })
  } finally {
    try {
      await context.close()
    } catch {
      /* ignore */
    }
    try {
      await browser.close()
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------ audit-meta + 输出 ------------------------------ */
  const sourceEnd = collectSourceState({ exclude: [...EVIDENCE_OUTPUT_EXCLUDES, OUT] })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const warnings = []
  const localEnd = collectLocalWebDist()
  const servedEnd = await collectServedFrontend(BASE, { assetPaths: localEnd.assets.map((a) => a.path) })
  const servedStable = servedStart && servedEnd.index_sha256 === servedStart.index_sha256 && servedEnd.assets_manifest_sha256 === servedStart.assets_manifest_sha256
  const localStable = localEnd.index_sha256 === localStart.index_sha256 && localEnd.manifest_sha256 === localStart.manifest_sha256
  if (!servedStable) warnings.push('被测服务返回的前端构建在 E2E 期间发生变化（start/end 摘要不同）；请冻结前端重建后重跑')
  if (!localStable) warnings.push('本地 web/dist 在 E2E 期间发生变化；请冻结构建后重跑')
  const servedLocal = servedStart ? compareServedToLocal(servedStart, localStart) : { comparable: false }
  if (servedLocal.comparable && (!servedLocal.index_matches || servedLocal.changed_assets.length || servedLocal.only_served.length || servedLocal.only_local.length)) {
    warnings.push(`被测服务返回的前端 dist 与本地 web/dist 不一致（可能服务仍用旧构建）：changed_assets=${JSON.stringify(servedLocal.changed_assets)}`)
  }
  if (!sourceFields.source_stable) warnings.push('源码在 E2E 执行期间发生变化（source_start/source_end 指纹不同）；本结果绑定开始快照，请冻结改动后重跑')

  const exitCode = failures.length ? 1 : 0
  const completedAt = new Date().toISOString()
  const status = failures.length ? 'failed' : 'passed'
  const dataSourceKind = SKIP_MOCK ? 'real' : SKIP_REAL ? 'mock' : 'mixed'
  const appendMeasurements = mockEvidence.append_measurements || {}
  const report = {
    audit_schema: 'data2x.frontend-jobs-virtual-round5/v1',
    generatedAt: completedAt,
    started_at: startedAt,
    finished_at: completedAt,
    completed_at: completedAt,
    status,
    exit_code: exitCode,
    duration_ms: Date.parse(completedAt) - Date.parse(startedAt),
    code_head: sourceFields.git_head ?? null,
    data_source: {
      kind: dataSourceKind,
      mock: 'MOCK-V*/MOCK-B*：page.route 确定性数据集（loose 2,500 = 50 页×50；bigGroup 1 组 500 kids + 40 loose），仅验证前端虚拟化/交互，不代表真实后端/Doris/生产数据',
      real: 'REAL-V*：真实 QA /api/jobs/groups（SQLite；只读首屏/键盘 End/加载更多），不代表生产/Doris',
      note: dataSourceKind === 'mixed' ? '同一脚本混合 mock 与真实 QA；逐项 id 前缀与 mock/real_qa 区分' : undefined,
    },
    base: BASE,
    mode: SKIP_REAL ? 'mock_only' : SKIP_MOCK ? 'real_qa_only' : 'mock+real_qa',
    browser: { name: 'chromium', version: browserVersion, executable: existsSync(EDGE) ? EDGE : 'playwright-default', headless: true },
    context: CONTEXT_OPTS,
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    failures,
    warnings,
    results,
    pageErrors,
    consoleErrors,
    mock: {
      data_source: 'mock',
      datasets: {
        loose: { jobs: LOOSE_TOTAL, pages: LOOSE_TOTAL / PAGE_SIZE, page_size: PAGE_SIZE, note: '2,500 loose jobs；50 页 cursor 链' },
        bigGroup: { groups: 1, kids: BIG_KIDS, loose: BIG_LOOSE, entries: 1 + BIG_LOOSE, rows: 1 + BIG_KIDS + BIG_LOOSE, note: '500 子任务大组按行虚拟化' },
      },
      ...mockEvidence,
      append_measurements: appendMeasurements,
      final_mock_state: {
        groupsRequests: mockState.groupsRequests.length,
        jobsListRequests: mockState.jobsListRequests.length,
        mutations: mockState.mutations.length,
      },
      note: 'MOCK 部分为确定性 page.route 数据集，非真实后端/Doris；不得作为真实性能/RUM 结论。',
    },
    real_qa: {
      data_source: 'real_qa_sqlite_jobs_groups_readonly',
      note: '真实 QA 18877 只读 /api/jobs/groups（SQLite）；未修改数据、未调用全量 /api/jobs；规模按当前 QA 数据。',
      groups_request_count: realQa.groupsRequests.length,
      jobs_list_full_requests: realQa.jobsListRequests,
      requests: realQa.groupsRequests,
    },
    environment: collectEnvironment(pwInfo),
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
      status,
      data_source: dataSourceKind,
      mode: SKIP_REAL ? 'mock_only' : SKIP_MOCK ? 'real_qa_only' : 'mock+real_qa',
      source_stable: sourceFields.source_stable,
      served_stable: servedStable,
      mock_checks: results.filter((r) => r.id.startsWith('MOCK-')).length,
      real_checks: results.filter((r) => r.id.startsWith('REAL-')).length,
      append_pages: [1, 10, 25, 50],
      virtualized_rows_max: 24,
      big_group_kids: BIG_KIDS,
    },
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\nfrontend_jobs_virtual_round5: ${report.passed}/${report.total} passed, ${report.failed} failed (${report.mode})`)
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
      audit_schema: 'data2x.frontend-jobs-virtual-round5/v1',
      generatedAt: new Date().toISOString(),
      base: BASE,
      fatal: String(e && e.stack ? e.stack : e).slice(0, 8000),
      status: 'failed',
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
  } catch {
    /* best effort */
  }
  process.exitCode = 2
})
