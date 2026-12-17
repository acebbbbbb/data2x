#!/usr/bin/env node
/**
 * Round 4 JOBS-01 前端 E2E（Round 5 虚拟列表诊断口径适配）：Jobs 任务组级服务端 cursor 分页（Playwright + Edge）。
 *
 * Round 5 适配说明：Jobs 已改为真虚拟列表（JobsVirtualList / window.__D2X_JOBS_VIRTUAL__.snapshot()）。
 * - 已加载完整性（无重无漏/组完整/顺序）改用只读诊断 snapshot 的 entryKeys / rowKeys / loadedRows；
 * - DOM 选择器（.jobcard/.gcard/.jr-title/.jr-id 等）只代表当前可视窗口 + overscan（dom* 字段）；
 * - 原有断言强度不降低：仍逐项对比 fixture 期望的 entryKeys/rowKeys、cursor 续页、失败重试、URL 重放、
 *   picker 懒加载 /api/jobs、真实 QA 无全量请求；新增“虚拟窗口只渲染部分行 / 滚到底能渲染末行”检查。
 *
 * 两个明确区分的数据来源：
 * 1) MOCK：page.route 拦截 `/api/jobs/groups` + `/api/jobs`，用确定性数据集
 *    （large: 2,500 叶子任务 = 50 组 × 4 kids + 2,300 loose；small: 100 叶子任务）
 *    验证首屏仅一页、加载更多 cursor、无重无漏、父子组完整、搜索/状态/排序、
 *    加载更多失败保留列表+重试、URL page=已加载页数刷新重放、picker 懒加载/缓存/失效、
 *    DOM 不随总量线性增长。** mock 结果不冒充真实后端/Doris **。
 * 2) REAL QA：不 mock Jobs 接口，直接请求 QA 18877 的新 `/api/jobs/groups`（真实 SQLite
 *    QA 数据），验证首屏/加载更多/URL page 重放/搜索/状态/排序/无全量 `api.jobs.list()`。
 *    QA Doris 不可用不影响 Jobs（Jobs 端点不访问 Doris，也不用伪造）。
 *
 * 用法：
 *   node scripts/frontend_jobs_cursor_round4.mjs --base=http://127.0.0.1:18877 \
 *        --json=docs/audit/frontend-jobs-cursor-round5-final.json
 *   --skip-real=1 只跑 mock（后端未 ready 时开发用）；--skip-mock=1 只跑真实 QA。
 *
 * 输出 JSON 含 audit-meta（源码状态/被测构建摘要/环境/命令/退出码）。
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
import {
  assertJobDiagConsistency,
  expectedKeysFromEntries,
  loadedTaskIdsFromRowKeys,
} from './lib/jobs-diag-state.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=')
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)]
  }),
)
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const OUT = path.resolve(args.json || 'docs/audit/frontend-jobs-cursor-round5-final.json')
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
const MOCK_LARGE = { totalTasks: 2500, groupCount: 50, kidsPerGroup: 4 }
const MOCK_SMALL = { totalTasks: 100, groupCount: 10, kidsPerGroup: 4 }
const LIMIT = 50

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
/* 可控 mock 数据集 + mock /api/jobs/groups 服务端语义（仅用于 E2E，不是产品实现）  */
/* ========================================================================== */

function buildDataset({ totalTasks, groupCount, kidsPerGroup }) {
  const mkTable = (seed, i) => ({
    id: seed * 10 + i,
    source_schema: 'SAPDATA',
    source_table: `T_${seed}_${i}`,
    target_table: `T_${seed}_${i}`,
    columns: [],
    all_columns: true,
    load_mode: (seed + i) % 7 === 0 ? 'slice' : 'full',
    slice_days: 0,
  })
  const tablesFor = (seed, n) => Array.from({ length: n }, (_, i) => mkTable(seed, i))
  const mkJob = (id, name, extra = {}) => ({
    id,
    name,
    source_conn_id: 1,
    target_conn_id: 3,
    target_db: 'WH',
    cron: '',
    enabled: true,
    parallelism: 1,
    verify_rows: false,
    tables: [],
    created_at: '2026-12-16T10:00:00+08:00',
    ...extra,
  })
  const parents = []
  const kids = []
  const loose = []
  const rows = []
  const kidsByParent = new Map()
  for (let g = 0; g < groupCount; g += 1) {
    const pid = 900000 + g
    const parent = mkJob(pid, `任务组 ${String(g + 1).padStart(3, '0')}`, {
      enabled: g % 4 !== 0,
      source_conn_id: 1 + (g % 3),
      tables: tablesFor(g + 1, 1),
    })
    parents.push(parent)
    rows.push(parent)
    const list = []
    for (let k = 0; k < kidsPerGroup; k += 1) {
      const kidIndex = g * kidsPerGroup + k
      const kid = mkJob(800000 + kidIndex, `子任务 ${String(g + 1).padStart(3, '0')}-${k + 1}`, {
        parent_id: pid,
        enabled: kidIndex % 4 !== 0,
        source_conn_id: 1 + (kidIndex % 3),
        tables: tablesFor(100 + kidIndex, 1 + (kidIndex % 3)),
      })
      kids.push(kid)
      rows.push(kid)
      list.push(kid)
    }
    kidsByParent.set(pid, list)
  }
  const looseCount = Math.max(0, totalTasks - kids.length)
  for (let i = 0; i < looseCount; i += 1) {
    const id = i + 1
    const name = id % 25 === 0 ? `ACDOCA 同步 ${String(id).padStart(4, '0')}` : `订单同步 ${String(id).padStart(4, '0')}`
    const job = mkJob(id, name, {
      enabled: i % 4 !== 0,
      source_conn_id: 1 + (i % 3),
      tables: tablesFor(5000 + i, 1 + (i % 3)),
    })
    loose.push(job)
    rows.push(job)
  }
  const leaves = [...kids, ...loose]
  const failedIds = new Set(leaves.filter((j) => j.id % 11 === 0).map((j) => j.id))
  const runningIds = new Set(leaves.filter((j) => j.id % 11 !== 0 && j.id % 17 === 0).map((j) => j.id))
  const stats = {
    tasks: leaves.length,
    enabled: leaves.filter((j) => j.enabled).length,
    failed: failedIds.size,
    running: runningIds.size,
  }
  return { totalTasks, groupCount, kidsPerGroup, parents, kids, loose, rows, leaves, kidsByParent, failedIds, runningIds, stats }
}

const DATASETS = { large: buildDataset(MOCK_LARGE), small: buildDataset(MOCK_SMALL) }
let activeDatasetKey = 'large'
const mockState = {
  groupRequests: [],
  jobsListRequests: [],
  failNextMoreOnce: false,
}
function resetMockLog() {
  mockState.groupRequests = []
  mockState.jobsListRequests = []
  mockState.failNextMoreOnce = false
}
function dataset() {
  return DATASETS[activeDatasetKey]
}
function entryKey(e) {
  return e.kind === 'group' ? `g:${e.job.id}` : `j:${e.job.id}`
}
function jobHay(job) {
  const parts = [job.name, `#${job.id}`, String(job.id), job.target_db]
  for (const t of job.tables || []) parts.push(t.source_schema, t.source_table, t.target_table)
  return parts.join(' ').toLowerCase()
}
function parentHay(job) {
  return [job.name, `#${job.id}`, String(job.id)].join(' ').toLowerCase()
}
function cmpName(a, b) {
  const x = String(a.name).toLowerCase()
  const y = String(b.name).toLowerCase()
  if (x !== y) return x < y ? -1 : 1
  return 0
}
function expectedFailedNames(ds) {
  return new Set(ds.leaves.filter((j) => ds.failedIds.has(j.id)).map((j) => j.name))
}
function mockGroupsResponse(u) {
  const allParams = [...u.searchParams.entries()]
  const allowed = new Set(['pagination', 'limit', 'cursor', 'keyword', 'status', 'source_id', 'mode', 'sort'])
  for (const [k] of allParams) if (!allowed.has(k)) return { status: 400, body: { error: `unknown parameter ${k}`, code: 'unknown_parameter' } }
  for (const k of allowed) if (u.searchParams.getAll(k).length > 1) return { status: 400, body: { error: `duplicate ${k}`, code: 'duplicate_parameter' } }
  if (u.searchParams.get('pagination') !== 'cursor') {
    return { status: 400, body: { error: 'pagination 必须为 cursor', code: 'invalid_pagination_mode' } }
  }
  const rawLimit = u.searchParams.get('limit')
  const limit = rawLimit === null || rawLimit === '' ? 50 : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { status: 400, body: { error: '限制非法', code: 'invalid_limit' } }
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
  const kwHit = (job, parent = false) => !kw || (parent ? parentHay(job) : jobHay(job)).includes(kw)
  const groups = []
  for (const parent of ds.parents) {
    const groupQHit = !kw || parentHay(parent).includes(kw)
    const kidList = (ds.kidsByParent.get(parent.id) || [])
      .filter((k) => nonQ(k) && (groupQHit || kwHit(k)))
      .slice()
      .sort((a, b) => b.id - a.id)
    if (kidList.length) groups.push({ kind: 'group', job: parent, kids: kidList })
  }
  const loose = ds.loose.filter((j) => nonQ(j) && kwHit(j))
  if (sort === 'default') {
    groups.sort((a, b) => b.job.id - a.job.id)
    loose.sort((a, b) => b.id - a.id)
  } else if (sort === 'name') {
    groups.sort((a, b) => cmpName(a.job, b.job) || a.job.id - b.job.id)
    loose.sort((a, b) => cmpName(a, b) || a.id - b.id)
  } else {
    const groupTables = (g) => g.kids.reduce((n, k) => n + (k.tables?.length || 0), 0)
    groups.sort((a, b) => groupTables(b) - groupTables(a) || cmpName(a.job, b.job) || b.job.id - a.job.id)
    loose.sort((a, b) => (b.tables?.length || 0) - (a.tables?.length || 0) || cmpName(a, b) || b.id - a.id)
  }
  const looseEntries = loose.map((job) => ({ kind: 'job', job }))
  const entries = [...groups, ...looseEntries]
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
    if (token.fp !== fp) {
      return { status: 400, body: { error: '筛选或排序已变化，游标失效', code: 'cursor_filter_mismatch' } }
    }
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
  const nextCursor = hasMore ? Buffer.from(JSON.stringify({ v: 1, fp, key: entryKey(pageItems[pageItems.length - 1]) }), 'utf8').toString('base64url') : null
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

/**
 * 仅给测试断言用的“期望服务端结果”（与 mockGroupsResponse 同一套过滤/排序语义）。
 * 用于把虚拟列表诊断里的 entryKeys/rowKeys 与 fixture 期望逐项对齐，而非只数 DOM。
 */
function expectedEntriesFor({ keyword = '', status = 'all', sourceId = null, mode = 'all', sort = 'default' } = {}) {
  const ds = dataset()
  const kw = String(keyword).trim().toLowerCase()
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
  const kwHit = (job, parent = false) => !kw || (parent ? parentHay(job) : jobHay(job)).includes(kw)
  const groups = []
  for (const parent of ds.parents) {
    const groupQHit = !kw || parentHay(parent).includes(kw)
    const kidList = (ds.kidsByParent.get(parent.id) || [])
      .filter((k) => nonQ(k) && (groupQHit || kwHit(k)))
      .slice()
      .sort((a, b) => b.id - a.id)
    if (kidList.length) groups.push({ kind: 'group', job: parent, kids: kidList })
  }
  const loose = ds.loose.filter((j) => nonQ(j) && kwHit(j))
  if (sort === 'default') {
    groups.sort((a, b) => b.job.id - a.job.id)
    loose.sort((a, b) => b.id - a.id)
  } else if (sort === 'name') {
    groups.sort((a, b) => cmpName(a.job, b.job) || a.job.id - b.job.id)
    loose.sort((a, b) => cmpName(a, b) || a.id - b.id)
  } else {
    const groupTables = (g) => g.kids.reduce((n, k) => n + (k.tables?.length || 0), 0)
    groups.sort((a, b) => groupTables(b) - groupTables(a) || cmpName(a.job, b.job) || b.job.id - a.job.id)
    loose.sort((a, b) => (b.tables?.length || 0) - (a.tables?.length || 0) || cmpName(a, b) || b.id - a.id)
  }
  const entries = [...groups, ...loose.map((job) => ({ kind: 'job', job }))]
  const matchedTasks = groups.reduce((n, g) => n + g.kids.length, 0) + loose.length
  return { entries, matchedTasks, total: entries.length }
}

/* ========================================================================== */
/* 页面辅助                                                                   */
/* ========================================================================== */

async function rootState(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.jobs-page')
    if (!el) return null
    const list = document.querySelector('.jobs-list')
    const vrows = list ? [...list.querySelectorAll('.vrow[data-vrow-key]')] : []
    const domRowsData = vrows.map((v) => {
      const kind = v.getAttribute('data-vrow-kind') || ''
      const title = kind === 'group-header'
        ? (v.querySelector('.gname')?.textContent || '').trim()
        : (v.querySelector('.jr-title')?.textContent || '').trim()
      return {
        key: v.getAttribute('data-vrow-key') || '',
        kind,
        jobId: Number(v.getAttribute('data-job-id') || 0),
        title,
      }
    })
    let diag = null
    try {
      const hook = window.__D2X_JOBS_VIRTUAL__
      diag = hook && typeof hook.snapshot === 'function' ? hook.snapshot() : null
    } catch {
      diag = null
    }
    const strKeys = (v) => (Array.isArray(v) ? v.map((x) => String(x)) : [])
    const entryKeys = strKeys(diag && diag.entryKeys)
    const rowKeys = strKeys(diag && diag.rowKeys)
    const renderedKeys = strKeys(diag && diag.renderedKeys)
    return {
      loaded: Number(el.getAttribute('data-jobs-loaded') || 0),
      // 只读诊断（window.__D2X_JOBS_VIRTUAL__.snapshot()）
      virtualized: !!(diag && diag.virtualized),
      diagAvailable: !!diag,
      loadedEntries: diag ? Number(diag.loadedEntries) : null,
      loadedRows: diag ? Number(diag.loadedRows) : null,
      entryKeys,
      rowKeys,
      renderedKeys,
      renderedEntries: diag ? Number(diag.renderedEntries) : null,
      renderedRows: diag ? Number(diag.renderedRows) : null,
      renderedKinds: diag ? diag.renderedKinds || null : null,
      allKinds: diag ? diag.allKinds || null : null,
      visibleStart: diag ? diag.visibleStart : null,
      visibleEnd: diag ? diag.visibleEnd : null,
      rangeStart: diag ? diag.rangeStart : null,
      rangeEnd: diag ? diag.rangeEnd : null,
      pinnedKey: diag ? diag.pinnedKey || null : null,
      scrollTop: diag ? diag.scrollTop : null,
      viewportHeight: diag ? diag.viewportHeight : null,
      totalHeight: diag ? diag.totalHeight : null,
      measuredCount: diag ? diag.measuredCount : null,
      acc: diag ? diag.accumulator || null : null,
      total: el.getAttribute('data-jobs-total') || '',
      matchedTasks: Number(el.getAttribute('data-jobs-matched-tasks') || 0),
      hasMore: el.getAttribute('data-jobs-has-more') === '1',
      next: el.getAttribute('data-jobs-next') || '',
      loadedPages: Number(el.getAttribute('data-jobs-loaded-pages') || 0),
      loading: el.getAttribute('data-jobs-loading') === '1',
      loadingMore: el.getAttribute('data-jobs-loading-more') === '1',
      error: el.getAttribute('data-jobs-error') || '',
      // 以下 dom* 只代表当前虚拟窗口实际渲染的 DOM（不是已加载全量）
      domCards: list ? list.querySelectorAll('.jobcard, .gcard').length : 0,
      domRows: domRowsData.length,
      domRowKeys: domRowsData.map((r) => r.key),
      domRowTitles: domRowsData.filter((r) => r.kind !== 'group-header').map((r) => r.title),
      domGroupNames: domRowsData.filter((r) => r.kind === 'group-header').map((r) => r.title),
      domRowsData,
      docNodes: document.querySelectorAll('*').length,
      listNodes: list ? list.querySelectorAll('*').length : 0,
      pagerText: (document.querySelector('.pager-info')?.innerText || '').replace(/\s+/g, ' ').trim(),
      emptyKind: document.querySelector('.empty-card')?.getAttribute('data-jobs-empty') || '',
      hasLoadMore: !!document.querySelector('[data-jobs-load-more="1"]'),
      hasEnd: !!document.querySelector('[data-jobs-end="1"]'),
      moreError: (document.querySelector('[data-jobs-more-error="1"]')?.innerText || '').trim(),
    }
  })
}
async function waitJobsReady(page, timeout = 20000) {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.jobs-page')
      if (!el) return false
      if (el.getAttribute('data-jobs-loading') === '1' || el.getAttribute('data-jobs-loading-more') === '1') return false
      if (document.querySelector('.jobs-loading-note')) return false
      let diag = null
      try {
        const hook = window.__D2X_JOBS_VIRTUAL__
        diag = hook && typeof hook.snapshot === 'function' ? hook.snapshot() : null
      } catch {
        diag = null
      }
      if (diag) {
        if (diag.loading === true || diag.loadingMore === true) return false
        const loadedAttr = Number(el.getAttribute('data-jobs-loaded') || 0)
        if (Number.isFinite(Number(diag.loadedEntries)) && Number(diag.loadedEntries) !== loadedAttr) return false
      }
      const renderedRows = diag ? Number(diag.renderedRows) : document.querySelectorAll('.jobs-list .vrow').length
      return (
        (renderedRows > 0 && (document.querySelector('.jobs-list .vrow, .jobs-list .jobcard, .jobs-list .gcard') || diag)) ||
        !!document.querySelector('.empty-card') ||
        !!document.querySelector('[data-jobs-error="load"]')
      )
    },
    null,
    { timeout },
  )
  await sleep(80)
}
async function gotoJobs(page, path = '/jobs') {
  await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('main.view', { timeout: 20000 })
  await waitJobsReady(page)
}
async function clickLoadMore(page) {
  const before = await rootState(page)
  await page.locator('[data-jobs-load-more="1"]').click()
  await waitFor(async () => {
    const s = await rootState(page)
    return !!s && !s.loadingMore && !s.loading && s.loaded > before.loaded
  }, 15000)
  await sleep(80)
  return rootState(page)
}

/** 把真实虚拟滚动容器滚到底部（只做确定性定位，用于确认虚拟窗口能渲染末行）。 */
async function scrollJobsToBottom(page) {
  const hasVlist = await page.evaluate(() => !!document.querySelector('.jobs-vlist[data-jobs-virtual-scroll]'))
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (hasVlist) {
      await page.locator('.jobs-vlist[data-jobs-virtual-scroll]').evaluate((el) => { el.scrollTop = el.scrollHeight })
    } else {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    }
    await sleep(120)
    const s = await rootState(page)
    if (s && s.virtualized && s.rowKeys.length > 0 && s.renderedKeys.includes(s.rowKeys[s.rowKeys.length - 1])) break
  }
  await waitFor(async () => {
    const s = await rootState(page)
    return !!s && s.virtualized && s.rowKeys.length > 0 && s.renderedKeys.includes(s.rowKeys[s.rowKeys.length - 1])
  }, 6000)
  await sleep(80)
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
  const realQa = { requests: [], jobsListRequests: 0, checks: [] }
  const mockSummary = {}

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
      audit_schema: 'data2x.frontend-jobs-cursor-round5/v1',
      generatedAt: new Date().toISOString(),
      started_at: startedAt,
      base: BASE,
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

  try {
    /* ==================== MOCK 2,500 条（明确标注 mock） ==================== */
    if (!SKIP_MOCK) {
      group('MOCK Jobs cursor（2,500 叶子任务，确定性 page.route mock）')
      const page = await context.newPage()
      page.on('pageerror', (e) => pageErrors.push(String(e)))
      page.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200))
      })

      await page.route('**/api/jobs/groups**', async (route) => {
        const u = new URL(route.request().url())
        if (u.pathname !== '/api/jobs/groups' || route.request().method() !== 'GET') return route.continue()
        let res
        try {
          res = mockGroupsResponse(u)
        } catch (err) {
          mockState.groupRequests.push({
            url: u.pathname + u.search,
            params: Object.fromEntries(u.searchParams.entries()),
            dataset: activeDatasetKey,
            status: 500,
            response: { code: 'mock_handler_throw', error: String(err && err.stack ? err.stack : err) },
          })
          return route.fulfill({ status: 500, json: { error: `mock handler error: ${String(err && err.message ? err.message : err)}` } })
        }
        mockState.groupRequests.push({
          url: u.pathname + u.search,
          params: Object.fromEntries(u.searchParams.entries()),
          dataset: activeDatasetKey,
          status: res.status,
          response: res.status === 200
            ? {
                items: res.body.items.length,
                kinds: res.body.items.map((e) => e.kind),
                has_more: res.body.has_more,
                next_cursor_len: res.body.next_cursor ? res.body.next_cursor.length : 0,
                total: res.body.total,
                matched_tasks: res.body.matched_tasks,
                counts: res.body.counts,
                stats: res.body.stats,
                code: null,
              }
            : { code: res.body.code || null, error: res.body.error || null },
        })
        return route.fulfill({ status: res.status, contentType: 'application/json', body: JSON.stringify(res.body) })
      })
      await page.route(/\/api\/jobs$/, async (route) => {
        if (route.request().method() !== 'GET') return route.continue()
        const ds = dataset()
        mockState.jobsListRequests.push({ at: Date.now(), dataset: activeDatasetKey, rows: ds.rows.length })
        return route.fulfill({ json: ds.rows })
      })
      await page.route(/\/api\/chains$/, (route) => route.fulfill({ json: [] }))
      await page.route(/\/api\/runs\?limit=80$/, (route) => route.fulfill({ json: [] }))
      await page.route(/\/api\/job-graph$/, (route) => route.fulfill({ json: { nodes: [], edges: [] } }))
      await page.route(/\/api\/connections$/, (route) => route.fulfill({ json: [] }))

      activeDatasetKey = 'large'
      resetMockLog()
      await gotoJobs(page)
      let st = await rootState(page)
      let largeInitial = null
      await check('MOCK-01', '首屏只请求一页 /api/jobs/groups（limit=50,pagination=cursor,sort=default，无 cursor/keyword/status/source/mode/order）、不调用全量 /api/jobs；虚拟窗口只渲染可视范围', async () => {
        eq(mockState.groupRequests.length, 1, 'groups 请求数')
        const req = mockState.groupRequests[0]
        eq(req.status, 200, 'groups 响应')
        eq(req.params.pagination, 'cursor', 'pagination')
        eq(req.params.limit, '50', 'limit')
        eq(req.params.sort, 'default', 'sort')
        for (const k of ['cursor', 'keyword', 'status', 'source_id', 'mode', 'order']) assert(!(k in req.params), `首屏不应带 ${k}: ${JSON.stringify(req.params)}`)
        eq(mockState.jobsListRequests.length, 0, '首屏不应调用全量 /api/jobs')
        eq(st.loaded, 50, 'data-jobs-loaded（一页 entries）')
        eq(st.loadedEntries, 50, 'snapshot.loadedEntries（entries）')
        eq(st.entryKeys.length, 50, 'snapshot.entryKeys 数')
        eq(st.loadedRows, 250, 'snapshot.loadedRows（50 组 × (1 header + 4 kids)）')
        assertJobDiagConsistency(st, 'MOCK-01')
        assert(st.virtualized === true, '应启用 Jobs 虚拟列表（snapshot.virtualized=true）')
        assert(st.renderedRows > 0 && st.renderedRows < st.loadedRows, `虚拟窗口应只渲染部分行：renderedRows=${st.renderedRows} / loadedRows=${st.loadedRows}`)
        assert(st.renderedEntries === st.renderedRows && st.renderedKeys.length === st.renderedRows, 'renderedEntries/renderedRows/renderedKeys 应一致')
        assert(st.domRows === st.renderedRows && st.domCards === st.renderedRows, `可视 DOM 行/卡片数应与 renderedRows 一致：domRows=${st.domRows} domCards=${st.domCards} rendered=${st.renderedRows}`)
        largeInitial = {
          docNodes: st.docNodes,
          listNodes: st.listNodes,
          cards: st.domCards,
          renderedRows: st.renderedRows,
          renderedEntries: st.renderedEntries,
          loadedRows: st.loadedRows,
          loadedEntries: st.loadedEntries,
          titles: st.domRowTitles.length,
          domScope: 'visible-window',
        }
        eq(st.total, '2350', 'data-jobs-total（50 组 + 2300 loose）')
        eq(st.matchedTasks, 2500, 'data-jobs-matched-tasks')
        eq(st.hasMore, true, 'has_more')
        assert(st.next.length > 10, 'data-jobs-next 应为 opaque cursor')
        eq(st.loadedPages, 1, '已加载页数')
        assert(st.pagerText.includes('已加载 50 个条目') && st.pagerText.includes('共 2350 个条目'), `分页文案: ${st.pagerText}`)
        assert(st.pagerText.includes('命中 2500 个任务'), `分页命中文案: ${st.pagerText}`)
        assert(st.hasLoadMore, '应显示加载更多按钮')
        return `1 个 groups 请求 / loaded(entries)=50 / loadedRows=250 / renderedRows=${st.renderedRows} / 可视 DOM cards=${st.domCards}；全量 /api/jobs 未调用`
      })

      await check('MOCK-02', '父子组完整（诊断全量）：50 组 × 4 kids = 200 kids 全部在同一组内且顺序正确，无父任务混入 loose、无重复 key；可视 DOM 仅断言当前窗口', async () => {
        const ds = dataset()
        const sum = assertJobDiagConsistency(st, 'MOCK-02')
        const exp = expectedKeysFromEntries(expectedEntriesFor().entries.slice(0, 50))
        eq(st.entryKeys.join('|'), exp.entryKeys.join('|'), '已加载 entryKeys 与 fixture 50 组顺序一致')
        eq(st.rowKeys.join('|'), exp.rowKeys.join('|'), '已加载 rowKeys 与 fixture 组+kids 顺序一致（无重无漏）')
        eq(st.entryKeys.length, 50, 'entry 数')
        assert(st.entryKeys.every((k) => k.startsWith('g:')), '首屏（默认顺序）应全是组 entry，无 loose')
        eq(st.rowKeys.filter((k) => k.startsWith('j:')).length, 0, '首屏不应有 loose 行')
        eq(st.rowKeys.filter((k) => k.startsWith('k:')).length, 200, 'kids 行数（50 × 4）')
        eq(sum.groups.length, 50, '组 segment 数')
        for (const g of sum.groups) eq(g.kidIds.length, 4, `组 g:${g.parentId} 的 kid 数`)
        eq(sum.looseIds.length, 0, 'loose 行数')
        const expectedParents = new Set(ds.parents.map((p) => p.name))
        const expectedKids = new Set(ds.kids.map((k) => k.name))
        assert(st.domGroupNames.length > 0 || st.domRowTitles.length > 0, '可视窗口应有可见行')
        assert(st.domGroupNames.every((n) => expectedParents.has(n)), `可视窗口出现未知组名: ${st.domGroupNames.join(',')}`)
        assert(st.domRowTitles.every((n) => expectedKids.has(n)), '可视窗口出现非 kid 标题（父任务名混入 loose/child）')
        for (const g of sum.groups) {
          const expectedParent = ds.parents.find((p) => p.id === g.parentId)
          assert(!!expectedParent, `未知组 ${g.parentId}`)
          const expectedKidIds = (ds.kidsByParent.get(g.parentId) || []).map((k) => k.id).sort((a, b) => b - a)
          eq(g.kidIds.join('|'), expectedKidIds.join('|'), `组 g:${g.parentId} kids 完整且顺序正确`)
        }
        return `rowKeys 50 组 × 4 kids = 250 行完整无重（全量诊断）；可视 DOM 仅 ${st.domRows} 行 / 组标题 ${st.domGroupNames.length}`
      })

      await check('MOCK-03', '加载更多：第二次请求带上一页 next_cursor，追加 50 条 loose；旧 entryKeys/rowKeys 为严格前缀、无重无漏、组不拆；URL page=2', async () => {
        const before = st
        const firstNext = st.next
        const beforeReq = mockState.groupRequests.length
        await clickLoadMore(page)
        st = await rootState(page)
        const sum = assertJobDiagConsistency(st, 'MOCK-03')
        eq(mockState.groupRequests.length, beforeReq + 1, 'groups 请求数')
        const req = mockState.groupRequests[mockState.groupRequests.length - 1]
        eq(req.params.cursor, firstNext, '第二页 cursor 应等于上一页 next_cursor')
        eq(req.params.limit, '50', 'limit')
        eq(req.params.sort, 'default', 'sort')
        if (st.loaded !== 100) {
          throw new Error(
            `加载更多后 entries=${st.loaded}（期望 100）；loadedPages=${st.loadedPages}；moreError=${JSON.stringify(st.moreError)}；error=${st.error}；mockStatus=${req.status}；mockCode=${req.response && req.response.code}；mockError=${req.response && req.response.error}`,
          )
        }
        eq(st.loaded, 100, '加载后 entries')
        eq(st.loadedEntries, 100, '加载后 snapshot.loadedEntries')
        eq(st.entryKeys.length, 100, '加载后 entryKeys 数')
        eq(st.loadedRows, 300, '加载后 loadedRows（250 组行 + 50 loose）')
        eq(st.loadedPages, 2, '已加载页数')
        assert(new URL(page.url()).searchParams.get('page') === '2', `URL page 应为 2: ${page.url()}`)
        eq(st.entryKeys.slice(0, before.entryKeys.length).join('|'), before.entryKeys.join('|'), 'entryKeys 追加：旧前缀保持')
        eq(st.rowKeys.slice(0, before.rowKeys.length).join('|'), before.rowKeys.join('|'), 'rowKeys 追加：旧前缀保持')
        assert(st.entryKeys.slice(50).every((k) => k.startsWith('j:')), '第二页应是 50 个 loose entry')
        const exp = expectedKeysFromEntries(expectedEntriesFor().entries.slice(0, 100))
        eq(st.entryKeys.join('|'), exp.entryKeys.join('|'), '100 entryKeys 与 fixture 顺序一致')
        eq(st.rowKeys.join('|'), exp.rowKeys.join('|'), '100 entries 完整 rowKeys 与 fixture 一致')
        eq(sum.groups.length, 50, '组数不变（50）')
        eq(sum.looseIds.length, 50, '第二页为 50 个 loose 行')
        eq(sum.taskIds.length, 250, '任务数：200 kids + 50 loose')
        assert(st.renderedRows > 0 && st.renderedRows < st.loadedRows, `虚拟窗口应只渲染部分行：rendered=${st.renderedRows} / loadedRows=${st.loadedRows}`)
        eq(mockState.jobsListRequests.length, 0, '加载更多不应调用全量 /api/jobs')
        return `cursor 原样回传；100 entries / 300 rows（50 组完整 + 50 loose）；renderedRows=${st.renderedRows}（可视窗口）；page=2`
      })

      await check('MOCK-04', '加载更多失败：已加载 entryKeys/rowKeys 完全不变、保留游标与内联错误；重试复用同一 cursor 成功追加到 150 entries', async () => {
        const before = await rootState(page)
        mockState.failNextMoreOnce = true
        await page.locator('[data-jobs-load-more="1"]').click()
        await page.waitForSelector('[data-jobs-more-error="1"]', { timeout: 8000 })
        await sleep(80)
        let s = await rootState(page)
        assertJobDiagConsistency(s, 'MOCK-04 after-fail')
        eq(s.loaded, 100, '失败后已加载数应保持 100')
        eq(s.loadedEntries, 100, '失败后 loadedEntries 应保持 100')
        eq(s.loadedRows, before.loadedRows, '失败后 loadedRows 应保持不变')
        eq(s.entryKeys.join('|'), before.entryKeys.join('|'), '失败后 entryKeys 应完全不变')
        eq(s.rowKeys.join('|'), before.rowKeys.join('|'), '失败后 rowKeys 应完全不变')
        eq(s.loadedPages, 2, '失败后已加载页数应保持 2')
        eq(s.error, 'more', 'data-jobs-error=more')
        assert(s.moreError.includes('加载更多失败') && s.moreError.includes('模拟加载更多失败'), `错误文案: ${s.moreError}`)
        assert(s.hasLoadMore && s.next.length > 0, '应保留游标与加载更多按钮')
        const failedReq = mockState.groupRequests[mockState.groupRequests.length - 1]
        eq(failedReq.status, 500, '失败请求状态')
        const nextAfterFail = s.next
        const reqCount = mockState.groupRequests.length
        await page.locator('[data-jobs-retry-more="1"]').click()
        await waitFor(async () => {
          const x = await rootState(page)
          return !x.loadingMore && !x.loading && x.loaded === 150
        }, 10000)
        await page.waitForFunction(() => !document.querySelector('[data-jobs-more-error="1"]'), null, { timeout: 5000 })
        s = await rootState(page)
        st = s
        const sum = assertJobDiagConsistency(s, 'MOCK-04 after-retry')
        eq(mockState.groupRequests.length, reqCount + 1, '重试应只多 1 个请求')
        const retryReq = mockState.groupRequests[mockState.groupRequests.length - 1]
        eq(retryReq.params.cursor, nextAfterFail, '重试应复用失败时的同一 cursor')
        eq(retryReq.params.cursor, failedReq.params.cursor, '失败请求与重试 cursor 相同')
        eq(retryReq.status, 200, '重试成功')
        eq(s.loaded, 150, '重试后 entries')
        eq(s.loadedEntries, 150, '重试后 loadedEntries')
        eq(s.loadedRows, 350, '重试后 loadedRows（250 组行 + 100 loose）')
        eq(s.loadedPages, 3, '重试后页数')
        const exp = expectedKeysFromEntries(expectedEntriesFor().entries.slice(0, 150))
        eq(s.entryKeys.join('|'), exp.entryKeys.join('|'), '重试后 entryKeys 与 fixture 完全一致')
        eq(s.rowKeys.join('|'), exp.rowKeys.join('|'), '重试后 rowKeys 与 fixture 完全一致（无重无漏）')
        eq(sum.taskIds.length, 300, '重试后任务数：200 kids + 100 loose')
        eq(s.error, '', '错误标记应清除')
        assert(new URL(page.url()).searchParams.get('page') === '3', `URL page 应为 3: ${page.url()}`)
        return `失败保留 100 entries/300 rows 与游标（rowKeys 完全不变）；同 cursor 重试成功 → 150 entries/350 rows / page=3`
      })

      await check('MOCK-05', 'URL 刷新 page=3：按序重放 cursor 链（第 1 页无 cursor → 2 次带 cursor），恢复完全一致的 150 entries/350 rows 无重无漏', async () => {
        const beforeUrl = page.url()
        const beforeReload = st
        assert(new URL(beforeUrl).searchParams.get('page') === '3', `刷新前 URL=${beforeUrl}`)
        resetMockLog()
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
        await page.waitForSelector('main.view', { timeout: 20000 })
        await waitJobsReady(page, 25000)
        // 等待重放全部完成（3 个请求）
        await waitFor(async () => {
          if (mockState.groupRequests.length < 3) return false
          const x = await rootState(page)
          return !!x && x.loaded === 150 && !x.loading && !x.loadingMore
        }, 8000).catch(() => {})
        const final = await rootState(page)
        const sum = assertJobDiagConsistency(final, 'MOCK-05')
        eq(mockState.groupRequests.length, 3, '刷新重放应发 3 个 groups 请求')
        const reqs = mockState.groupRequests
        assert(!('cursor' in reqs[0].params), `重放第 1 个请求不应带 cursor: ${JSON.stringify(reqs[0].params)}`)
        assert(reqs[1].params.cursor && reqs[2].params.cursor, '第 2/3 个请求应带 cursor')
        assert(reqs[1].params.cursor !== reqs[2].params.cursor, '两页 cursor 应不同')
        eq(reqs[0].params.limit, '50', 'limit')
        eq(reqs[0].dataset, 'large', 'dataset')
        eq(final.loaded, 150, '刷新后已加载 entries')
        eq(final.loadedEntries, 150, '刷新后 loadedEntries')
        eq(final.loadedRows, 350, '刷新后 loadedRows')
        eq(final.loadedPages, 3, '刷新后已加载页数')
        eq(final.entryKeys.join('|'), beforeReload.entryKeys.join('|'), '刷新重放后 entryKeys 与刷新前完全一致')
        eq(final.rowKeys.join('|'), beforeReload.rowKeys.join('|'), '刷新重放后 rowKeys 与刷新前完全一致')
        eq(sum.groups.length, 50, '刷新后组 segment 数')
        assert(final.renderedRows > 0 && final.renderedRows < final.loadedRows, `刷新后虚拟窗口应只渲染部分行：rendered=${final.renderedRows} / loadedRows=${final.loadedRows}`)
        assert(new URL(page.url()).searchParams.get('page') === '3', `刷新后 URL 仍保留 page=3: ${page.url()}`)
        assert(final.pagerText.includes('已加载 150 个条目'), `分页文案: ${final.pagerText}`)
        return `page=3 刷新 → 3 个请求顺序重放（1 无 cursor + 2 带 cursor）→ 150 entries/350 rows 与刷新前完全一致；renderedRows=${final.renderedRows}`
      })

      await check('MOCK-06', '搜索防抖：逐字输入 ACDOCA 只发 1 次 keyword 请求（重置 page=1/无 cursor），全量 92 条全部命中、加载更多到 92 条；可视 DOM 仅当前窗口', async () => {
        const beforeReq = mockState.groupRequests.length
        const search = page.locator('.search-inp')
        await search.click()
        // 快速逐字输入 6 个 input 事件（模拟用户连续键入，全部落在 240ms 防抖窗口内）。
        // 不用 Playwright pressSequentially(delay) 是因为慢速自动化下首字符到后续字符可能 >240ms，
        // 那属于「慢速输入后的合法防抖触发」，不能用来断言“合并为 1 次”。
        await page.evaluate(() => {
          const el = document.querySelector('.search-inp')
          if (!el) throw new Error('未找到 .search-inp')
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
          if (!setter) throw new Error('无法设置 input value')
          let v = ''
          for (const ch of 'ACDOCA') {
            v += ch
            setter.call(el, v)
            el.dispatchEvent(new Event('input', { bubbles: true }))
          }
        })
        await sleep(100)
        assert(
          mockState.groupRequests.length === beforeReq,
          `240ms 防抖窗口内不应发搜索请求；已发=${JSON.stringify(mockState.groupRequests.slice(beforeReq).map((r) => r.params))}`,
        )
        try {
          await waitFor(() => mockState.groupRequests.some((r) => r.params.keyword === 'ACDOCA'), 5000)
        } catch {
          const val = await search.inputValue()
          const s0 = await rootState(page)
          throw new Error(
            `搜索请求超时: beforeReq=${beforeReq} now=${mockState.groupRequests.length} last=${JSON.stringify(mockState.groupRequests.slice(-2).map((r) => r.params))} input=${JSON.stringify(val)} url=${page.url()} loading=${s0.loading} error=${s0.error} moreErr=${JSON.stringify(s0.moreError)}`,
          )
        }
        await waitJobsReady(page)
        let s = await rootState(page)
        assertJobDiagConsistency(s, 'MOCK-06 initial')
        const kwReqs = mockState.groupRequests.filter((r) => r.params.keyword === 'ACDOCA')
        eq(
          kwReqs.length,
          1,
          `ACDOCA 请求数（240ms 防抖应合并逐字输入）; 本次新增请求=${JSON.stringify(mockState.groupRequests.slice(beforeReq).map((r) => r.params))}`,
        )
        eq(
          mockState.groupRequests.length,
          beforeReq + 1,
          `关键词搜索应只新增 1 个请求; 本次新增请求=${JSON.stringify(mockState.groupRequests.slice(beforeReq).map((r) => r.params))}`,
        )
        eq(kwReqs[0].params.limit, '50', 'limit')
        assert(!('cursor' in kwReqs[0].params), '关键词变化后不应带旧 cursor')
        eq(kwReqs[0].response.total, 92, 'mock 服务端 total（ACDOCA 命中 loose）')
        eq(s.total, '92', 'UI total')
        eq(s.matchedTasks, 92, 'UI matched_tasks')
        eq(s.loaded, 50, '首屏 50 entries')
        eq(s.loadedEntries, 50, '首屏 loadedEntries')
        eq(s.loadedRows, 50, '首屏 loadedRows（全部为 loose 行）')
        const expAll = expectedKeysFromEntries(expectedEntriesFor({ keyword: 'ACDOCA' }).entries)
        eq(s.entryKeys.join('|'), expAll.entryKeys.slice(0, 50).join('|'), 'ACDOCA 首屏 entryKeys 与 fixture 92 条顺序一致')
        eq(s.rowKeys.join('|'), expAll.rowKeys.slice(0, 50).join('|'), 'ACDOCA 首屏 rowKeys 与 fixture 顺序一致')
        assert(s.entryKeys.every((k) => k.startsWith('j:')), 'ACDOCA 命中应全部为 loose entry')
        assert(s.domRowTitles.length > 0, '可视窗口应有结果行')
        assert(s.domRowTitles.every((n) => n.includes('ACDOCA')), '可视窗口出现非 ACDOCA 结果（全量由 rowKeys/fixture 校验）')
        assert(new URL(page.url()).searchParams.get('q') === 'ACDOCA', `URL q: ${page.url()}`)
        assert(!new URL(page.url()).searchParams.has('page'), `搜索后 page 应重置: ${page.url()}`)
        await clickLoadMore(page)
        s = await rootState(page)
        const sum = assertJobDiagConsistency(s, 'MOCK-06 final')
        eq(s.loaded, 92, '加载更多后应到 92 条')
        eq(s.loadedEntries, 92, '加载更多后 loadedEntries')
        eq(s.loadedRows, 92, '加载更多后 loadedRows')
        eq(s.entryKeys.join('|'), expAll.entryKeys.join('|'), '加载更多后全量 entryKeys 与 fixture 92 条完全一致')
        eq(s.rowKeys.join('|'), expAll.rowKeys.join('|'), '加载更多后全量 rowKeys 与 fixture 92 条完全一致')
        const loadedIds = loadedTaskIdsFromRowKeys(s.rowKeys)
        const looseById = new Map(dataset().loose.map((j) => [j.id, j]))
        eq(loadedIds.length, 92, '全量任务行数 92')
        assert(loadedIds.every((id) => (looseById.get(id)?.name || '').includes('ACDOCA')), '全量任务中存在非 ACDOCA 命中')
        eq(s.hasMore, false, '末页 has_more=false')
        assert(s.hasEnd && !s.hasLoadMore, '末页应显示已加载全部且无加载更多按钮')
        assert(s.domRowTitles.every((n) => n.includes('ACDOCA')), '加载更多后可视窗口出现非 ACDOCA 结果')
        eq(sum.looseIds.length, 92, '92 条 loose 行无重复')
        eq(new Set(s.rowKeys).size, s.rowKeys.length, '92 条 rowKeys 无重复')
        assert(new URL(page.url()).searchParams.get('page') === '2', `加载后 URL page=2: ${page.url()}`)
        return `1 次 keyword 请求（防抖合并）；首屏 50 → 92 entries 末页（全量 rowKeys 无重、全部 ACDOCA）；可视 DOM 仅当前窗口`
      })

      await check('MOCK-07', '状态筛选 failed：服务端请求 status=failed 无 cursor；诊断全量 entryKeys/rowKeys 仅含 failed 任务/组、空组隐藏；可视 DOM 仅当前窗口', async () => {
        // 清空搜索：点搜索框清空按钮（显式回到无 keyword 第一页）
        const clearReqBefore = mockState.groupRequests.length
        await page.locator('.search-clear').click()
        await waitFor(() => mockState.groupRequests.slice(clearReqBefore).some((r) => !('keyword' in r.params) && !('status' in r.params)), 5000)
        await waitJobsReady(page)
        const before = mockState.groupRequests.length
        await page.locator('select[aria-label="按状态筛选"]').selectOption('failed')
        await waitFor(() => mockState.groupRequests.length > before && mockState.groupRequests[mockState.groupRequests.length - 1].params.status === 'failed', 5000)
        await waitJobsReady(page)
        const s = await rootState(page)
        const sum = assertJobDiagConsistency(s, 'MOCK-07')
        const req = mockState.groupRequests[mockState.groupRequests.length - 1]
        assert(!('cursor' in req.params), '状态变化应重置 cursor')
        assert(req.params.status === 'failed' && req.params.limit === '50', `状态请求参数: ${JSON.stringify(req.params)}`)
        const ds = dataset()
        const failedNames = expectedFailedNames(ds)
        const exp = expectedEntriesFor({ status: 'failed' })
        const expFirst = expectedKeysFromEntries(exp.entries.slice(0, 50))
        eq(s.entryKeys.join('|'), expFirst.entryKeys.join('|'), 'failed 首屏 entryKeys 与 fixture 过滤结果一致')
        eq(s.rowKeys.join('|'), expFirst.rowKeys.join('|'), 'failed 首屏完整 rowKeys 与 fixture 一致（空组隐藏、组内仅 failed kid）')
        assert(sum.taskIds.length > 0, 'failed 筛选应命中至少一条')
        assert(sum.taskIds.every((id) => ds.failedIds.has(id)), '全量已加载行出现非 failed 任务')
        assert(sum.groups.every((g) => g.kidIds.length > 0), '出现空组（无 kid 行）')
        assert(sum.groups.every((g) => g.kidIds.every((id) => ds.failedIds.has(id))), '组内出现非 failed kid')
        assert(sum.looseIds.every((id) => !ds.parents.some((p) => p.id === id)), '组容器混入 loose（父任务 id）')
        assert(s.domRowTitles.length > 0, 'failed 筛选可视窗口应至少有一条任务行')
        assert(s.domRowTitles.every((n) => failedNames.has(n)), '可视窗口出现非 failed 任务')
        eq(s.loaded, 50, 'failed 首屏 loaded')
        eq(s.loadedEntries, 50, 'failed 首屏 loadedEntries')
        eq(s.loadedRows, expFirst.rowKeys.length, 'failed 首屏 loadedRows（entries 内完整行数）')
        assert(s.total === String(req.response.total), `UI total ${s.total} 应等于 mock 响应 total ${req.response.total}`)
        eq(req.response.total, exp.total, 'mock 响应 total 与 fixture 过滤结果一致')
        eq(s.matchedTasks, req.response.matched_tasks, 'UI matched_tasks')
        eq(req.response.matched_tasks, exp.matchedTasks, 'mock 响应 matched_tasks 与 fixture 一致')
        assert(s.pagerText.includes('筛选') || s.pagerText.includes('命中'), '分页/filter 文案应体现筛选')
        return `status=failed 无 cursor；首屏 50 entries/${s.loadedRows} rows 全量均为 failed（空组隐藏）；total=${s.total} matched=${s.matchedTasks}；可视 DOM 仅 ${s.domRows} 行`
      })

      await check('MOCK-08', '排序 name / tables：都重置 cursor、只请求第一页；全量 entryKeys/rowKeys 顺序与 fixture 排序一致（组先 loose 后、每组 kids 完整）', async () => {
        // 重置筛选回默认（清 status failed）
        const resetReqBefore = mockState.groupRequests.length
        await page.locator('.reset-btn').click()
        await waitFor(() => mockState.groupRequests.slice(resetReqBefore).some((r) => !('status' in r.params) && r.params.sort === 'default'), 5000)
        await waitJobsReady(page)
        const nameBefore = mockState.groupRequests.length
        await page.locator('select[aria-label="排序方式"]').selectOption('name')
        await waitFor(() => mockState.groupRequests.length > nameBefore && mockState.groupRequests[mockState.groupRequests.length - 1].params.sort === 'name', 5000)
        await waitJobsReady(page)
        let s = await rootState(page)
        assertJobDiagConsistency(s, 'MOCK-08 name')
        let req = mockState.groupRequests[mockState.groupRequests.length - 1]
        assert(!('cursor' in req.params), 'sort=name 应重置 cursor')
        eq(req.params.sort, 'name', 'sort=name')
        eq(s.loadedPages, 1, '排序变化回到第 1 页')
        eq(s.loaded, 50, '排序后首屏 50 entries')
        eq(s.loadedEntries, 50, '排序后 loadedEntries')
        const nameExp = expectedKeysFromEntries(expectedEntriesFor({ sort: 'name' }).entries.slice(0, 50))
        const expectedNameEntries = expectedEntriesFor({ sort: 'name' }).entries.slice(0, 50)
        eq(s.entryKeys.join('|'), nameExp.entryKeys.join('|'), 'name 排序首屏 entryKeys 顺序与 fixture 一致（50 组先）')
        eq(s.rowKeys.join('|'), nameExp.rowKeys.join('|'), 'name 排序首屏完整 rowKeys 与 fixture 一致（每组 4 kids 保序）')
        eq(s.loadedRows, nameExp.rowKeys.length, 'name 排序 loadedRows')
        assert(s.entryKeys.every((k) => k.startsWith('g:')), 'name 排序首屏应全是组 entry（组先 loose 后）')
        assert(s.domGroupNames.length > 0, 'name 排序可视窗口应有组 header')
        eq(
          s.domGroupNames.join('|'),
          expectedNameEntries.slice(0, s.domGroupNames.length).map((e) => e.job.name).join('|'),
          '可视组标题顺序与 fixture name 排序一致（仅当前窗口）',
        )
        assert(new URL(page.url()).searchParams.get('sort') === 'name', `URL sort=name: ${page.url()}`)

        const tablesBefore = mockState.groupRequests.length
        await page.locator('select[aria-label="排序方式"]').selectOption('tables')
        await waitFor(() => mockState.groupRequests.length > tablesBefore && mockState.groupRequests[mockState.groupRequests.length - 1].params.sort === 'tables', 5000)
        await waitJobsReady(page)
        s = await rootState(page)
        const tablesSum = assertJobDiagConsistency(s, 'MOCK-08 tables')
        req = mockState.groupRequests[mockState.groupRequests.length - 1]
        assert(!('cursor' in req.params), 'sort=tables 应重置 cursor')
        eq(req.params.sort, 'tables', 'sort=tables')
        eq(s.loadedPages, 1, '排序变化回到第 1 页')
        eq(s.loaded, 50, 'tables 排序首屏 50 entries')
        eq(s.loadedEntries, 50, 'tables 排序 loadedEntries')
        const tablesExp = expectedKeysFromEntries(expectedEntriesFor({ sort: 'tables' }).entries.slice(0, 50))
        eq(s.entryKeys.join('|'), tablesExp.entryKeys.join('|'), 'tables 排序首屏 entryKeys 顺序与 fixture 一致')
        eq(s.rowKeys.join('|'), tablesExp.rowKeys.join('|'), 'tables 排序首屏完整 rowKeys 与 fixture 一致（每组 4 kids）')
        eq(s.loadedRows, tablesExp.rowKeys.length, 'tables 排序 loadedRows')
        eq(tablesSum.groups.length, 50, 'tables 排序首屏 50 个完整组')
        assert(tablesSum.groups.every((g) => g.kidIds.length === 4), 'tables 排序首屏每组应仍为 4 个 kids')
        assert(new URL(page.url()).searchParams.get('sort') === 'tables', `URL sort=tables: ${page.url()}`)
        return `name/tables 均无 cursor 回第 1 页；全量 entryKeys/rowKeys 与 fixture 排序一致；loaded=50 entries / ${s.loadedRows} rows；可视窗口仅 ${s.domRows} 行`
      })

      await check('MOCK-09', 'picker 候选懒加载：首屏/翻页/搜索全程未调用 /api/jobs；打开归组才调用一次、关闭保留缓存不再请求、刷新后失效再调用', async () => {
        eq(mockState.jobsListRequests.length, 0, '打开 picker 之前不应调用全量 /api/jobs')
        // 把排序重置回 default，便于后续刷新
        const sortResetBefore = mockState.groupRequests.length
        await page.locator('select[aria-label="排序方式"]').selectOption('default')
        await waitFor(() => mockState.groupRequests.slice(sortResetBefore).some((r) => r.params.sort === 'default'), 5000)
        await waitJobsReady(page)
        await page.getByRole('button', { name: '新建总任务', exact: true }).click()
        await page.waitForSelector('.pick-body', { timeout: 8000 })
        await waitFor(() => mockState.jobsListRequests.length === 1, 5000)
        await page.waitForFunction(() => !document.querySelector('[data-jobs-picker-loading="1"]') && document.querySelectorAll('.pick-body .pick').length > 0, null, { timeout: 15000 })
        const cands1 = await page.locator('.pick-body .pick').count()
        eq(cands1, 2500, 'picker 候选数（2500 叶子任务；排除 50 个组容器）')
        assert((await page.locator('[data-jobs-picker-loading="1"]').count()) === 0, 'loading 状态应结束')
        // 关闭 → 重开：使用缓存，不再请求 /api/jobs
        await page.locator('.modal-foot button', { hasText: '取消' }).click()
        await page.waitForSelector('.pick-body', { state: 'detached', timeout: 5000 })
        await page.getByRole('button', { name: '新建总任务', exact: true }).click()
        await page.waitForSelector('.pick-body', { timeout: 8000 })
        await page.waitForFunction(() => document.querySelectorAll('.pick-body .pick').length === 2500, null, { timeout: 10000 })
        eq(mockState.jobsListRequests.length, 1, '关闭后重开应保留缓存（仍 1 次 /api/jobs）')
        await page.locator('.modal-foot button', { hasText: '取消' }).click()
        await page.waitForSelector('.pick-body', { state: 'detached', timeout: 5000 })
        // 刷新任务列表 → 缓存失效；再开 picker 再懒加载一次
        const refreshReqBefore = mockState.groupRequests.length
        await page.locator('button[aria-label="刷新任务列表"]').click()
        await waitFor(() => mockState.groupRequests.slice(refreshReqBefore).some((r) => r.params.sort === 'default' && r.params.limit === '50'), 5000)
        await waitJobsReady(page)
        await page.getByRole('button', { name: '新建总任务', exact: true }).click()
        await page.waitForSelector('.pick-body', { timeout: 8000 })
        await waitFor(() => mockState.jobsListRequests.length === 2, 5000)
        await page.waitForFunction(() => document.querySelectorAll('.pick-body .pick').length === 2500, null, { timeout: 15000 })
        eq(mockState.jobsListRequests.length, 2, '刷新后重新打开 picker 应重新懒加载 /api/jobs 一次')
        await page.locator('.modal-foot button', { hasText: '取消' }).click()
        await page.waitForSelector('.pick-body', { state: 'detached', timeout: 5000 })
        return `picker 前 0 次 /api/jobs → 打开 1 次（2500 候选）→ 重开仍 1 次 → 刷新后打开 2 次`
      })

      await check('MOCK-10', 'DOM 不随总量线性增长（虚拟窗口）：2500 叶子首屏 loadedRows=250 vs 100 叶子 loadedRows=90；renderedRows/文档节点保持同一量级（远小于 25×）', async () => {
        const large = largeInitial
        assert(!!large, 'MOCK-01 未记录 largeInitial')
        activeDatasetKey = 'small'
        await page.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
        await page.waitForSelector('main.view', { timeout: 20000 })
        await waitJobsReady(page, 20000)
        const smallState = await rootState(page)
        const smallSum = assertJobDiagConsistency(smallState, 'MOCK-10 small')
        const small = {
          docNodes: smallState.docNodes,
          listNodes: smallState.listNodes,
          cards: smallState.domCards,
          renderedRows: smallState.renderedRows,
          renderedEntries: smallState.renderedEntries,
          loadedRows: smallState.loadedRows,
          loadedEntries: smallState.loadedEntries,
          titles: smallState.domRowTitles.length,
          domScope: 'visible-window',
        }
        eq(smallState.loaded, 50, 'small 首屏 loaded（一页）')
        eq(smallState.loadedEntries, 50, 'small loadedEntries')
        eq(smallState.total, '70', 'small total entries（10 组 + 60 loose）')
        eq(smallState.matchedTasks, 100, 'small matched tasks（100 叶子）')
        eq(smallState.loadedRows, 90, 'small loadedRows（10 组 × 5 行 + 40 loose）')
        const smallExp = expectedKeysFromEntries(expectedEntriesFor().entries.slice(0, 50))
        eq(smallState.entryKeys.join('|'), smallExp.entryKeys.join('|'), 'small 首屏 entryKeys 与 fixture 一致（10 组 + 40 loose）')
        eq(smallState.rowKeys.join('|'), smallExp.rowKeys.join('|'), 'small 首屏 rowKeys 与 fixture 一致')
        eq(smallSum.groups.length, 10, 'small 组数 10')
        eq(smallSum.looseIds.length, 40, 'small loose 行数 40')
        assert(small.renderedRows > 0 && small.renderedRows < small.loadedRows, `small 应只渲染虚拟窗口：rendered=${small.renderedRows} / loadedRows=${small.loadedRows}`)
        assert(large.renderedRows > 0 && large.renderedRows < large.loadedRows, `large 应只渲染虚拟窗口：rendered=${large.renderedRows} / loadedRows=${large.loadedRows}`)
        assert(large.cards === large.renderedRows && small.cards === small.renderedRows, `卡片数应等于 renderedRows：large=${large.cards}/${large.renderedRows} small=${small.cards}/${small.renderedRows}`)
        assert(large.renderedRows < large.loadedRows / 2, `large renderedRows=${large.renderedRows} 不应接近 loadedRows=${large.loadedRows}`)
        assert(small.renderedRows < small.loadedRows, `small renderedRows=${small.renderedRows} 不应等于 loadedRows=${small.loadedRows}`)
        const ratio = large.docNodes / small.docNodes
        assert(ratio < 5, `文档节点疑似随总量增长: large=${large.docNodes} small=${small.docNodes} ratio=${ratio.toFixed(2)}（总量 25×）`)
        const renderedRatio = large.renderedRows / Math.max(1, small.renderedRows)
        assert(renderedRatio <= 2 && renderedRatio >= 0.5, `renderedRows 不应随已加载行数增长：large=${large.renderedRows} / small=${small.renderedRows}（loadedRows 250 vs 90）`)
        mockSummary.small = small
        return `2500 叶子: loadedRows=${large.loadedRows} renderedRows=${large.renderedRows} docNodes=${large.docNodes} cards=${large.cards}；100 叶子: loadedRows=${small.loadedRows} renderedRows=${small.renderedRows} docNodes=${small.docNodes} cards=${small.cards}；节点比 ${ratio.toFixed(2)}（总量比 25×），rendered 比 ${renderedRatio.toFixed(2)}`
      })

      mockSummary.dataset = {
        large: { ...MOCK_LARGE, ...DATASETS.large.stats, rows: DATASETS.large.rows.length, entries: DATASETS.large.parents.length + DATASETS.large.loose.length, data_source: 'mock' },
        small: { ...MOCK_SMALL, ...DATASETS.small.stats, rows: DATASETS.small.rows.length, entries: DATASETS.small.parents.length + DATASETS.small.loose.length, data_source: 'mock' },
      }
      mockSummary.large_initial = largeInitial
      mockSummary.request_count = mockState.groupRequests.length
      mockSummary.group_requests = mockState.groupRequests.map((r) => ({
        params: r.params,
        status: r.status,
        dataset: r.dataset,
        code: r.response ? r.response.code || null : null,
      }))
      await page.close()
    }

    /* ==================== 真实 QA：不 mock Jobs 接口 ==================== */
    if (!SKIP_REAL) {
      group('REAL QA Jobs cursor（真实 /api/jobs/groups；不 mock 业务接口）')
      const rp = await context.newPage()
      rp.on('pageerror', (e) => pageErrors.push(String(e)))
      rp.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200))
      })
      rp.on('request', (r) => {
        try {
          const u = new URL(r.url())
          if (u.pathname === '/api/jobs/groups') realQa.requests.push({ params: Object.fromEntries(u.searchParams.entries()) })
          if (u.pathname === '/api/jobs' && r.method() === 'GET') realQa.jobsListRequests += 1
        } catch { /* ignore */ }
      })
      await rp.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await rp.waitForSelector('main.view', { timeout: 20000 })
      await waitJobsReady(rp, 30000)
      let rs = await rootState(rp)
      let firstReal = null

      await check('REAL-01', '真实 QA 首屏只请求 1 页 /api/jobs/groups（pagination=cursor,limit=50,sort=default，无 cursor），未调用全量 /api/jobs；虚拟窗口只渲染可视范围', async () => {
        if (rs.error === 'load') throw new Error(`真实 QA 加载失败（后端可能仍是旧 exe/无 /api/jobs/groups）: ${(await rp.locator('[data-jobs-error="load"]').innerText().catch(() => '')).slice(0, 200)}`)
        firstReal = realQa.requests[0]
        assert(!!firstReal, '未观测到 /api/jobs/groups 请求')
        eq(firstReal.params.pagination, 'cursor', 'pagination')
        eq(firstReal.params.limit, '50', 'limit')
        eq(firstReal.params.sort, 'default', 'sort')
        for (const k of ['cursor', 'keyword', 'status', 'source_id', 'mode', 'order']) assert(!(k in firstReal.params), `首屏不应带 ${k}: ${JSON.stringify(firstReal.params)}`)
        eq(realQa.jobsListRequests, 0, '首屏不应调用全量 /api/jobs')
        assert(rs.loaded > 0 && rs.loaded <= 50, `loaded=${rs.loaded} 应 1..50`)
        assertJobDiagConsistency(rs, 'REAL-01')
        eq(rs.loaded, rs.loadedEntries, 'data-jobs-loaded 应等于 snapshot.loadedEntries（entries 数）')
        eq(rs.loadedEntries, rs.entryKeys.length, 'loadedEntries 应等于 entryKeys 数')
        eq(rs.loadedRows, rs.rowKeys.length, 'loadedRows 应等于 rowKeys 数')
        assert(rs.loadedRows >= rs.loadedEntries, `loadedRows=${rs.loadedRows} 应 >= entries=${rs.loadedEntries}`)
        assert(rs.renderedRows > 0 && rs.renderedRows <= rs.loadedRows, `renderedRows=${rs.renderedRows} 应在 1..loadedRows(${rs.loadedRows})`)
        eq(rs.domCards, rs.renderedRows, '可视 DOM 卡片数应等于 snapshot.renderedRows（虚拟窗口）')
        assert(rs.total !== '' && Number(rs.total) >= rs.loaded, `total=${rs.total}`)
        assert(rs.loadedPages === 1, `loadedPages=${rs.loadedPages}`)
        assert(rs.pagerText.includes('已加载'), `分页文案: ${rs.pagerText}`)
        return `真实首屏 loaded=${rs.loaded} entries/${rs.loadedRows} rows / total=${rs.total} / matched=${rs.matchedTasks} / renderedRows=${rs.renderedRows} / 可视 DOM cards=${rs.domCards}`
      })

      await check('REAL-02', '真实 QA 加载更多：带 next_cursor 请求、诊断全量 entryKeys/rowKeys 前缀追加无重无漏、page=2；滚到底确认末行渲染；刷新 page=2 按序重放 2 个请求恢复 2 页', async () => {
        if (!rs.hasMore) return '真实 QA 数据首屏 has_more=false（不足一页）：跳过加载更多，行为符合末页语义'
        const next = rs.next
        const beforeLoaded = rs.loaded
        const beforeEntryKeys = rs.entryKeys
        const beforeRowKeys = rs.rowKeys
        const nReq = realQa.requests.length
        await clickLoadMore(rp)
        rs = await rootState(rp)
        const sum = assertJobDiagConsistency(rs, 'REAL-02 after-more')
        assert(realQa.requests.length > nReq, '未观测到加载更多请求')
        const moreReq = realQa.requests[realQa.requests.length - 1]
        eq(moreReq.params.cursor, next, '第二页 cursor 应为上一页 next_cursor')
        assert(rs.loaded > beforeLoaded, `加载更多未增加: ${beforeLoaded} → ${rs.loaded}`)
        eq(rs.loaded, rs.loadedEntries, 'loaded 应等于 loadedEntries')
        eq(rs.loadedEntries, rs.entryKeys.length, 'loadedEntries 应等于 entryKeys 数')
        eq(rs.loadedRows, rs.rowKeys.length, 'loadedRows 应等于 rowKeys 数')
        eq(rs.loadedPages, 2, '已加载页数')
        assert(new URL(rp.url()).searchParams.get('page') === '2', `URL page=2: ${rp.url()}`)
        // 追加顺序：旧前缀必须完全保持（虚拟化不影响已加载顺序语义）
        eq(rs.entryKeys.slice(0, beforeEntryKeys.length).join('|'), beforeEntryKeys.join('|'), 'entryKeys 追加旧前缀应保持')
        eq(rs.rowKeys.slice(0, beforeRowKeys.length).join('|'), beforeRowKeys.join('|'), 'rowKeys 追加旧前缀应保持')
        // 全量唯一性：用诊断 rowKeys 中所有任务 id（child/loose），不只当前可视 DOM
        assert(new Set(rs.rowKeys).size === rs.rowKeys.length, `rowKeys 出现重复: ${rs.rowKeys.length - new Set(rs.rowKeys).size}`)
        eq(new Set(sum.taskIds).size, sum.taskIds.length, '真实加载更多后任务 id 出现重复（rowKeys 全量）')
        const loadedIdSet = new Set(loadedTaskIdsFromRowKeys(rs.rowKeys))
        // 可视 DOM：只断言当前虚拟窗口内的 .jr-id 唯一且属于已加载集合
        const visibleIds = (await rp.locator('.jobs-list .jr-id').allInnerTexts()).map((s) => s.trim()).filter(Boolean)
        assert(visibleIds.length > 0, '加载更多后可视窗口应有任务行 .jr-id')
        assert(new Set(visibleIds).size === visibleIds.length, '可视窗口 .jr-id 不应重复')
        assert(visibleIds.every((x) => /^#\d+$/.test(x) && loadedIdSet.has(Number(x.slice(1)))), `可视窗口 .jr-id 应全部属于已加载 rowKeys: ${visibleIds.slice(0, 5).join(',')}`)

        // 滚动到底：虚拟窗口应能渲染已加载的最后一行（不是只渲染首屏）
        await scrollJobsToBottom(rp)
        const bottom = await rootState(rp)
        assertJobDiagConsistency(bottom, 'REAL-02 bottom')
        const lastKey = bottom.rowKeys[bottom.rowKeys.length - 1]
        assert(bottom.renderedKeys.includes(lastKey), `滚动到底后 renderedKeys 未包含末行 ${lastKey}`)
        assert((await rp.locator(`.vrow[data-vrow-key="${lastKey}"]`).count()) > 0, `滚动到底后 DOM 未渲染末行 ${lastKey}`)
        assert(bottom.visibleEnd > bottom.visibleStart, `滚动到底后 visible 范围非法: ${bottom.visibleStart}..${bottom.visibleEnd}`)

        // 刷新 page=2：重放 cursor 链
        const replayBefore = realQa.requests.length
        await rp.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
        await rp.waitForSelector('main.view', { timeout: 20000 })
        await waitJobsReady(rp, 30000)
        rs = await rootState(rp)
        assertJobDiagConsistency(rs, 'REAL-02 replay')
        await waitFor(() => realQa.requests.length >= replayBefore + 2, 6000).catch(() => {})
        const replayReqs = realQa.requests.slice(replayBefore)
        assert(replayReqs.length >= 2, `刷新 page=2 应重放至少 2 个请求: ${JSON.stringify(replayReqs)}`)
        assert(!('cursor' in replayReqs[0].params), '重放第 1 个请求不应带 cursor')
        assert(!!replayReqs[1].params.cursor, '重放第 2 个请求应带 cursor')
        eq(rs.loadedPages, 2, '刷新后已加载页数')
        assert(rs.loaded >= beforeLoaded, `刷新后 loaded=${rs.loaded} 应 >= 原 ${beforeLoaded}`)
        eq(rs.loaded, rs.loadedEntries, '刷新后 loaded 应等于 loadedEntries')
        eq(rs.loadedRows, rs.rowKeys.length, '刷新后 loadedRows 应等于 rowKeys 数')
        assert(new Set(rs.rowKeys).size === rs.rowKeys.length, '刷新重放后 rowKeys 出现重复')
        assert(new URL(rp.url()).searchParams.get('page') === '2', `刷新后 URL page=2: ${rp.url()}`)
        return `cursor 加载更多 → loaded ${beforeLoaded}→${rs.loaded} entries/${rs.loadedRows} rows（rowKeys 全量无重、前缀保持）；滚到底渲染末行 ${lastKey}；刷新 page=2 重放 ${replayReqs.length} 个请求恢复；可视 DOM 仅 ${rs.domRows} 行`
      })

      await check('REAL-03', '真实 QA 搜索：填任务 #id 发 keyword 请求（240ms 防抖、无 cursor、page 重置），诊断全量 rowKeys 只含该 #id；可视 DOM 仅断言当前窗口', async () => {
        // 先回到无筛选状态（若当前在 page=2 或有状态）
        if (new URL(rp.url()).searchParams.has('page')) {
          await rp.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
          await rp.waitForSelector('main.view', { timeout: 20000 })
          await waitJobsReady(rp, 30000)
        }
        rs = await rootState(rp)
        const firstId = await rp.locator('.jobs-list .jr-id').first().innerText()
        const token = firstId.trim() // e.g. #123
        assert(/^#\d+$/.test(token), `未取到任务 #id: ${JSON.stringify(firstId)}`)
        const before = realQa.requests.length
        const inp = rp.locator('.search-inp')
        await inp.click()
        // 快速逐字 input 事件（全部落在 240ms 防抖窗口内）；慢速自动化逐键 delay 可能 >240ms，
        // 那会触发合法的中间关键词查询，无法验证「连续输入只发 1 次」。
        await rp.evaluate((value) => {
          const el = document.querySelector('.search-inp')
          if (!el) throw new Error('未找到 .search-inp')
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
          if (!setter) throw new Error('无法设置 input value')
          let v = ''
          for (const ch of String(value)) {
            v += ch
            setter.call(el, v)
            el.dispatchEvent(new Event('input', { bubbles: true }))
          }
        }, token)
        await sleep(100)
        assert(
          realQa.requests.slice(before).filter((r) => r.params.keyword).length === 0,
          `240ms 防抖窗口内不应发真实 keyword 请求: ${JSON.stringify(realQa.requests.slice(before).map((r) => r.params))}`,
        )
        await waitFor(() => realQa.requests.slice(before).some((r) => r.params.keyword === token), 6000)
        await waitJobsReady(rp, 20000)
        rs = await rootState(rp)
        const sum = assertJobDiagConsistency(rs, 'REAL-03')
        const kwReqs = realQa.requests.slice(before).filter((r) => r.params.keyword)
        const kwReq = kwReqs.find((r) => r.params.keyword === token)
        assert(!!kwReq, '未观测到 keyword 请求')
        eq(kwReqs.length, 1, `逐字连续输入应只发 1 个 keyword 请求: ${JSON.stringify(kwReqs.map((r) => r.params))}`)
        assert(!('cursor' in kwReq.params), '搜索请求不应带旧 cursor')
        assert(new URL(rp.url()).searchParams.get('q') === token, `URL q=${token}: ${rp.url()}`)
        assert(!new URL(rp.url()).searchParams.has('page'), `搜索后 page 应重置: ${rp.url()}`)
        assert(rs.loaded > 0, '真实搜索 #id 应命中至少 1 条')
        const targetId = Number(token.slice(1))
        assert(sum.taskIds.length > 0, '真实搜索 #id 应至少在 rowKeys 中命中一条任务行')
        assert(sum.taskIds.every((id) => id === targetId), `全量 rowKeys 出现其它任务 id: ${sum.taskIds.filter((id) => id !== targetId).slice(0, 5).join(',')}`)
        assert(sum.looseIds.every((id) => id === targetId), 'loose 行出现其它任务 id')
        const visibleIds = (await rp.locator('.jobs-list .jr-id').allInnerTexts()).map((s) => s.trim())
        assert(visibleIds.length > 0, '搜索结果可视窗口应有任务行 .jr-id')
        assert(visibleIds.includes(token), `搜索结果可视窗口应包含 ${token}: ${visibleIds.slice(0, 5).join(',')}`)
        assert(visibleIds.every((x) => x === token), `#id 搜索可视窗口不应出现其它任务: ${visibleIds.slice(0, 5).join(',')}`)
        assert(rs.pagerText.includes('已加载'), `分页文案: ${rs.pagerText}`)
        return `逐字输入 ${token} → 1 次 keyword 请求无 cursor；loaded=${rs.loaded} entries/${rs.loadedRows} rows 全量只含该 #id；可视窗口 ${visibleIds.length} 行`
      })

      await check('REAL-04', '真实 QA 状态 failed 与排序 name：请求带 status/sort 且无 cursor、page 重置；诊断 loaded/rowKeys 可加载或空态正常（可视 DOM 仅窗口）', async () => {
        // 清空搜索
        if (await rp.locator('.search-clear').count()) {
          await rp.locator('.search-clear').click()
          await waitJobsReady(rp, 20000)
        }
        const before = realQa.requests.length
        await rp.locator('select[aria-label="按状态筛选"]').selectOption('failed')
        await waitFor(() => realQa.requests.slice(before).some((r) => r.params.status === 'failed'), 6000)
        await waitJobsReady(rp, 20000)
        const failReq = realQa.requests.slice(before).find((r) => r.params.status === 'failed')
        assert(!!failReq && !('cursor' in failReq.params), `status=failed 请求不应带 cursor: ${JSON.stringify(failReq)}`)
        rs = await rootState(rp)
        // 空态时 JobsVirtualList 不挂载、诊断 hook 不存在（loaded=0），这是正常语义
        if (!rs.emptyKind) assertJobDiagConsistency(rs, 'REAL-04 failed')
        assert(rs.loadedPages === 1, '状态变化应回到第 1 页')
        assert(rs.error === '' || rs.error === undefined, `状态筛选出现错误: ${rs.error}`)
        if (rs.emptyKind === 'filtered') {
          assert(rs.loaded === 0 && rs.domCards === 0 && rs.domRows === 0 && rs.rowKeys.length === 0, '空态时 loaded/rowKeys/DOM 卡片都应为 0')
        } else {
          assert(rs.loaded > 0, 'failed 筛选应有结果或显示空态')
          assert(rs.rowKeys.length === rs.loadedRows && rs.loadedRows > 0, 'failed 结果应有已加载 rowKeys')
          assert(new Set(rs.rowKeys).size === rs.rowKeys.length, 'failed 结果 rowKeys 有重复')
          assert(rs.renderedRows > 0 && rs.domCards === rs.renderedRows, 'failed 结果可视窗口应有渲染行')
          const ids = (await rp.locator('.jobs-list .jr-id').allInnerTexts()).map((s) => s.trim()).filter(Boolean)
          assert(ids.length > 0, 'failed 结果可视窗口缺少任务行 .jr-id')
        }
        // 排序 name（保留 status=failed）
        const beforeSort = realQa.requests.length
        await rp.locator('select[aria-label="排序方式"]').selectOption('name')
        await waitFor(() => realQa.requests.slice(beforeSort).some((r) => r.params.sort === 'name'), 6000)
        await waitJobsReady(rp, 20000)
        const sortReq = realQa.requests.slice(beforeSort).find((r) => r.params.sort === 'name')
        assert(!!sortReq && !('cursor' in sortReq.params), `sort=name 请求不应带 cursor: ${JSON.stringify(sortReq)}`)
        rs = await rootState(rp)
        if (!rs.emptyKind) assertJobDiagConsistency(rs, 'REAL-04 sort-name')
        assert(rs.loadedPages === 1, '排序变化应回到第 1 页')
        assert(new URL(rp.url()).searchParams.get('sort') === 'name', `URL sort=name: ${rp.url()}`)
        assert(new URL(rp.url()).searchParams.get('status') === 'failed', `URL 应保留 status=failed: ${rp.url()}`)
        return `status=failed + sort=name 均无 cursor/回第 1 页；loading/空态正常（loaded=${rs.loaded} entries/${rs.loadedRows} rows，rendered=${rs.renderedRows}，empty=${rs.emptyKind || 'no'}）`
      })

      await check('REAL-05', '真实 QA 首屏/翻页/筛选/排序期间从未调用全量 /api/jobs（picker 除外，本流程未打开 picker）', async () => {
        eq(realQa.jobsListRequests, 0, '/api/jobs 全量调用次数')
        const statuses = realQa.requests.map((r) => r.params)
        assert(statuses.length >= 2, `真实 QA groups 请求数过少: ${statuses.length}`)
        return `真实 /api/jobs/groups 请求 ${realQa.requests.length} 次；/api/jobs 全量 0 次`
      })
      realQa.checks = results.filter((r) => r.id.startsWith('REAL-')).map((r) => ({ id: r.id, ok: r.ok, ms: r.ms }))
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

  /* ------------------------------ audit-meta + 输出 ------------------------------ */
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
  const completedAt = new Date().toISOString()
  const status = failures.length ? 'failed' : 'passed'
  const dataSourceKind = SKIP_MOCK ? 'real' : SKIP_REAL ? 'mock' : 'mixed'
  const report = {
    audit_schema: 'data2x.frontend-jobs-cursor-round5/v1',
    round: 5,
    adaptation: 'round5-jobs-virtual-diagnostics',
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    finished_at: completedAt,
    completed_at: completedAt,
    status,
    exit_code: exitCode,
    duration_ms: Date.parse(completedAt) - Date.parse(startedAt),
    code_head: sourceFields.git_head ?? null,
    data_source: {
      kind: dataSourceKind,
      mock: 'MOCK-*：确定性 page.route 数据集（large 2,500 叶子 / small 100 叶子），非真实后端/Doris，仅验证前端分页交互',
      real: 'REAL-*：真实 QA /api/jobs/groups（SQLite，Jobs 分页不访问 Doris）；当前 QA 数据规模见 real_qa.requests',
      note: dataSourceKind === 'mixed' ? '同一脚本混合 mock 与真实 QA 两组断言，逐组已在 id 前缀与 mock/real_qa 字段区分' : undefined,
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
    mock: mockSummary,
    mock_state_notes: 'MOCK 部分为 page.route 确定性数据集（2,500/100 叶子任务）；不是真实后端/Doris 数据，不得当真实性能结论。',
    virtual_list: {
      diag_hook: 'window.__D2X_JOBS_VIRTUAL__.snapshot()',
      dom_scope: 'visible-window (renderedKeys/domRows/domCards only current window+overscan+pinned)',
      full_loaded_scope: 'snapshot.entryKeys/rowKeys/loadedEntries/loadedRows',
      assertions: 'loaded = entries (data-jobs-loaded === loadedEntries); loadedRows = rowKeys.length; renderedRows = renderedKeys.length = domRows = domCards; groups: each g:<pid> followed by its k:<pid>:<kid> rows',
    },
    real_qa: {
      data_source: 'real_qa_sqlite_jobs_groups',
      note: '真实 QA 18877 的 /api/jobs/groups（SQLite；Jobs 分页不访问 Doris）；请求/结果按当前 QA 数据规模而定。',
      groups_request_count: realQa.requests.length,
      jobs_list_full_requests: realQa.jobsListRequests,
      requests: realQa.requests,
    },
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
      status,
      data_source: dataSourceKind,
      mode: SKIP_REAL ? 'mock_only' : SKIP_MOCK ? 'real_qa_only' : 'mock+real_qa',
      source_stable: sourceFields.source_stable,
      served_stable: servedStable,
      mock_checks: results.filter((r) => r.id.startsWith('MOCK-')).length,
      real_qa_checks: results.filter((r) => r.id.startsWith('REAL-')).length,
      mock_data_source: 'mock',
      real_qa_data_source: 'real_qa_sqlite_jobs_groups',
    },
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\nfrontend_jobs_cursor_round5 (virtual-diagnostics adapted): ${report.passed}/${report.total} passed, ${report.failed} failed (${report.mode})`)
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
      audit_schema: 'data2x.frontend-jobs-cursor-round5/v1',
      generatedAt: new Date().toISOString(),
      base: BASE,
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
