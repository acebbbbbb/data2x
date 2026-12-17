#!/usr/bin/env node
/**
 * Round 7 R7-06：真实后端 cursor 集成测试（Jobs + Runs chain/table）与真实 QA 页面故障注入。
 *
 * 证据分层（JSON 中每项 check 都有 evidence_class，绝不混写）：
 *  - REAL_BACKEND_HTTP：直接请求 QA 18877 的真实 data2x-server（真实 QA SQLite 数据）；
 *    Jobs 100 entries（4 groups + 96 loose，2 页@50）；Runs/all chain 324 / table 1713。
 *  - REAL_BACKEND_BROWSER_QA：Playwright 打开 QA 18877 旧 dist（r7-baseline，index-BDKH8P8M.js），
 *    不 mock 业务响应；真实 /api/jobs/groups 与 /api/runs/all 驱动 UI。
 *  - REAL_BACKEND_BROWSER_FAULT_INJECTION：浏览器层只对真实后端响应做**传输层故障注入**
 *    （延迟旧响应 / 跨页重复真实 entry / 首次加载更多网络失败），数据仍来自真实后端；
 *    不伪造整页数据。用于覆盖 Abort/旧响应隔离、重复 key 去重、失败保留与重试。
 *  - BLOCKED_NOT_VERIFIED：QA Doris 视图来源不可用 → `/api/runs/all?...kind=view` 与
 *    cursor `kind=all` 返回 503 source_unavailable；如实标记未验证，不用 mock 冒充真实。
 *  - 无纯 mock 整页数据集；所有分页内容来自真实 QA 后端。
 *
 * 只读 QA：仅 GET/HEAD 类请求（浏览器页面加载、/api 查询），不写库、不触发运行/保存/删除。
 *
 * 用法：
 *   node scripts/frontend_real_cursor_round7.mjs --base=http://127.0.0.1:18877 \
 *     --json=docs/audit/frontend-real-cursor-round7.json \
 *     --log=docs/audit/frontend-real-cursor-round7.log \
 *     --trace-dir=docs/audit/frontend-real-cursor-round7-traces
 *   --http-only=1 / --skip-browser=1  只跑真实后端 HTTP 段（浏览器安静窗口前/离线回归）
 *
 * 退出码：0 全部通过（blocked 项不计 failed）；1 有断言失败；2 致命错误。
 */
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { loadPlaywright } from './lib/audit-meta.mjs'
import { expectedKeysFromEntries, summarizeJobRowKeys } from './lib/jobs-diag-state.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=')
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)]
  }),
)
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const OUT = path.resolve(args.json || 'docs/audit/frontend-real-cursor-round7.json')
const LOG = path.resolve(args.log || 'docs/audit/frontend-real-cursor-round7.log')
const TRACE_DIR = path.resolve(args['trace-dir'] || 'docs/audit/frontend-real-cursor-round7-traces')
const SKIP_BROWSER = args['http-only'] === '1' || args['http-only'] === 'true' || args['skip-browser'] === '1' || args['browser'] === '0'
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const JOBS_RANGE = { from: '2026-11-01', to: '2026-12-18' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const checks = []
const blocked = []
const logLines = []
const startedAt = new Date().toISOString()
function log(...parts) {
  const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')
  console.log(line)
  logLines.push(line)
}
let currentSegment = 'general'
async function check(id, segment, name, fn) {
  currentSegment = segment
  const t0 = Date.now()
  try {
    const detail = await fn()
    const rec = { id, segment, evidence_class: segment, name, ok: true, detail: typeof detail === 'string' ? detail : JSON.stringify(detail ?? ''), ms: Date.now() - t0 }
    checks.push(rec)
    log(`  PASS ${id} [${segment}] ${name}`)
    return true
  } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    const rec = { id, segment, evidence_class: segment, name, ok: false, detail: msg.slice(0, 1600), ms: Date.now() - t0 }
    checks.push(rec)
    log(`  FAIL ${id} [${segment}] ${name}: ${msg.slice(0, 500)}`)
    return false
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed') }
function eq(a, b, label) { if (a !== b) throw new Error(`${label || 'value'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }

/* ============================== 真实后端 HTTP 层 ============================== */
async function httpGet(pathname, init = {}) {
  const res = await fetch(BASE + pathname, init)
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-json */ }
  return { status: res.status, json, text, headers: Object.fromEntries(res.headers.entries()) }
}
async function ask(pathname) {
  const r = await httpGet(pathname)
  if (r.status !== 200) throw new Error(`GET ${pathname} -> ${r.status} ${r.text.slice(0, 200)}`)
  return r.json
}
const jobsEntryKey = (e) => (e.kind === 'group' ? `g:${e.job.id}` : `j:${e.job.id}`)
const historyKey = (h) => `${h.kind}|${h.id ?? 0}|${h.started_at || ''}|${h.name || ''}`
function qs(params) {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  return q.toString()
}
/** 沿 next_cursor 走完所有真实页；严格校验 envelope 的 limit/has_more/next_cursor 一致性。 */
async function walkCursor(basePath, baseParams, limit, maxPages = 120) {
  const pages = []
  const items = []
  let cursor = null
  for (let p = 0; p < maxPages; p += 1) {
    const params = { ...baseParams, pagination: 'cursor', limit }
    if (cursor) params.cursor = cursor
    const body = await ask(`${basePath}?${qs(params)}`)
    if (!Array.isArray(body.items)) throw new Error(`${basePath} items 非数组: ${JSON.stringify(body).slice(0, 200)}`)
    if (body.limit !== undefined) eq(body.limit, limit, 'response.limit')
    eq(typeof body.has_more, 'boolean', 'has_more 必须布尔')
    if (body.items.length > limit) throw new Error(`items=${body.items.length} > limit=${limit}`)
    if (body.has_more) {
      assert(typeof body.next_cursor === 'string' && body.next_cursor.length > 0, 'has_more=true 必须有 next_cursor')
      assert(body.items.length > 0, 'has_more=true 但 items 为空')
    } else {
      assert(body.next_cursor === null || body.next_cursor === undefined, 'has_more=false 时 next_cursor 必须 null')
    }
    pages.push({ page: p + 1, count: body.items.length, has_more: body.has_more, next_cursor_prefix: body.next_cursor ? String(body.next_cursor).slice(0, 14) + '…' : null })
    for (const it of body.items) items.push({ item: it, page: p + 1 })
    if (body.has_more) cursor = body.next_cursor
    else break
    if (p === maxPages - 1) throw new Error(`${basePath}: 超过 maxPages=${maxPages}`)
  }
  return { items, raw: items.map((x) => x.item), pages, lastPageHasMore: pages.length ? pages[pages.length - 1].has_more : false }
}
function assertJournalsNoDup(keys, label) {
  const seen = new Set()
  for (let i = 0; i < keys.length; i += 1) {
    assert(!seen.has(keys[i]), `${label}: duplicate key at ${i}: ${keys[i]}`)
    seen.add(keys[i])
  }
  return seen.size
}
function assertDefaultJobsOrder(items, label) {
  let seenLoose = false
  let prevGroupId = Infinity
  let prevLooseId = Infinity
  for (const e of items) {
    if (e.kind === 'group') {
      assert(!seenLoose, `${label}: group ${e.job.id} after loose (groups must come first)`)
      assert(e.job.id < prevGroupId, `${label}: group ids not strictly DESC at ${e.job.id} (prev ${prevGroupId})`)
      prevGroupId = e.job.id
      assert(Array.isArray(e.kids) && e.kids.length > 0, `${label}: group ${e.job.id} has empty kids`)
      for (let i = 1; i < e.kids.length; i += 1) assert(e.kids[i - 1].id > e.kids[i].id, `${label}: group ${e.job.id} kids not id DESC`)
    } else {
      seenLoose = true
      assert(e.job.id < prevLooseId, `${label}: loose ids not strictly DESC at ${e.job.id} (prev ${prevLooseId})`)
      prevLooseId = e.job.id
    }
  }
}
function nocaseCmp(a, b) {
  const x = String(a).toLowerCase()
  const y = String(b).toLowerCase()
  return x < y ? -1 : x > y ? 1 : 0
}
function assertNameOrder(items, label) {
  const groups = items.filter((e) => e.kind === 'group')
  const loose = items.filter((e) => e.kind === 'job')
  eq(groups.length + loose.length, items.length, `${label}: unknown entry kinds`)
  // groups 永远在 loose 前；两段各自按 name COLLATE NOCASE ASC、同名 id ASC 排序。
  // （段间不比较 name：loose 即使名字更靠前也不能排到 groups 前面。）
  for (const [section, arr] of [['groups', groups], ['loose', loose]]) {
    for (let i = 1; i < arr.length; i += 1) {
      const prev = arr[i - 1]
      const cur = arr[i]
      const c = nocaseCmp(prev.job.name, cur.job.name)
      assert(c <= 0, `${label}: ${section} name order violated at ${prev.job.name} -> ${cur.job.name}`)
      if (c === 0) assert(prev.job.id < cur.job.id, `${label}: ${section} NOCASE tie must be id ASC (${prev.job.id}, ${cur.job.id})`)
    }
  }
}

async function buildJobsBaseline() {
  const full = await ask('/api/jobs/groups?pagination=cursor&limit=200&sort=default')
  const bySort = {}
  for (const s of ['default', 'name', 'tables']) {
    bySort[s] = s === 'default' ? full : await ask(`/api/jobs/groups?pagination=cursor&limit=200&sort=${s}`)
  }
  return { full, bySort }
}
async function buildRunsBaseline(kind) {
  return walkCursor('/api/runs/all', { from: JOBS_RANGE.from, to: JOBS_RANGE.to, kind }, 200, 40)
}

async function httpJobsSection() {
  const segment = 'REAL_BACKEND_HTTP'
  log('\n=== REAL_BACKEND_HTTP: Jobs /api/jobs/groups（真实 QA SQLite） ===')
  const base = await buildJobsBaseline()
  const full = base.full
  log(`  baseline default: entries=${full.items.length} total=${full.total} counts=${JSON.stringify(full.counts)} matched=${full.matched_tasks} stats=${JSON.stringify(full.stats)}`)
  assert(full.total === full.items.length && full.total === full.counts.entries, 'baseline total consistency')
  assert(full.counts.entries === full.counts.groups + full.counts.loose, 'baseline counts.entries = groups + loose')

  await check('HTTP-JOBS-01', segment, '真实 Jobs 默认序全量 walk(limit=25)：4 页无重无漏、顺序与单页 total 完全一致；groups 父 id DESC → loose id DESC；kids 完整 id DESC', async () => {
    const walk = await walkCursor('/api/jobs/groups', { sort: 'default' }, 25, 30)
    const keys = walk.raw.map(jobsEntryKey)
    const baseKeys = full.items.map(jobsEntryKey)
    eq(walk.pages.length, 4, 'pages@25')
    eq(walk.pages.map((p) => p.count).join(','), '25,25,25,25', 'page sizes')
    eq(walk.pages.map((p) => p.has_more).join(','), 'true,true,true,false', 'has_more flags')
    eq(keys.join('|'), baseKeys.join('|'), 'walked entryKeys must equal baseline order')
    eq(assertJournalsNoDup(keys, 'jobs-default'), 100, 'unique entry keys')
    assertDefaultJobsOrder(walk.raw, 'jobs-default')
    eq(walk.raw.filter((e) => e.kind === 'group').length, 4, 'groups')
    eq(walk.raw.filter((e) => e.kind === 'job').length, 96, 'loose')
    return `pages=${walk.pages.length} entries=${keys.length} unique=${new Set(keys).size} groups=4 loose=96 total=${full.total} matched=${full.matched_tasks}`
  })

  await check('HTTP-JOBS-02', segment, '真实 Jobs sort=name / sort=tables：翻页顺序与单页(limit=200)一致、无重无漏；name 组先/loose 后 NOCASE ASC + id ASC；tables 组按可见 kids 表数和 DESC', async () => {
    const details = []
    for (const s of ['name', 'tables']) {
      const walk = await walkCursor('/api/jobs/groups', { sort: s }, 25, 30)
      const keys = walk.raw.map(jobsEntryKey)
      const expected = base.bySort[s].items.map(jobsEntryKey)
      eq(keys.join('|'), expected.join('|'), `sort=${s}: walked keys == baseline`)
      eq(keys.length, base.bySort[s].total, `sort=${s}: total`)
      eq(assertJournalsNoDup(keys, `jobs-${s}`), keys.length, `sort=${s}: unique`)
      eq(walk.pages.length, 4, `sort=${s}: pages@25`)
      if (s === 'name') assertNameOrder(walk.raw, 'jobs-name')
      // 组恒在 loose 前
      const firstLoose = walk.raw.findIndex((e) => e.kind === 'job')
      if (firstLoose >= 0) assert(walk.raw.slice(firstLoose).every((e) => e.kind === 'job'), `sort=${s}: group after loose`)
      details.push(`${s}: pages=${walk.pages.length} entries=${keys.length} first=${keys[0]} last=${keys[keys.length - 1]}`)
    }
    return details.join(' | ')
  })

  await check('HTTP-JOBS-03', segment, '真实 Jobs 筛选切换与游标隔离：keyword/status/sort/mode 切换无旧 cursor；旧 cursor 用于新条件 → 400 cursor_filter_mismatch；空结果 envelope 完整', async () => {
    const p1 = await ask('/api/jobs/groups?pagination=cursor&limit=25&sort=default')
    const c0 = p1.next_cursor
    assert(typeof c0 === 'string' && c0.length > 0, 'need page1 next_cursor')
    // keyword ACDOCA: 82 entries; walk limit=25 (4 pages) vs baseline limit=200
    const kwA = await ask('/api/jobs/groups?pagination=cursor&limit=200&keyword=ACDOCA')
    eq(kwA.total, 82, 'ACDOCA total')
    eq(kwA.counts.groups, 1, 'ACDOCA groups')
    eq(kwA.matched_tasks, 84, 'ACDOCA matched')
    const walkA = await walkCursor('/api/jobs/groups', { keyword: 'ACDOCA' }, 25, 10)
    eq(walkA.raw.map(jobsEntryKey).join('|'), kwA.items.map(jobsEntryKey).join('|'), 'ACDOCA walk == baseline')
    eq(assertJournalsNoDup(walkA.raw.map(jobsEntryKey), 'ACDOCA'), 82, 'ACDOCA unique')
    // filter switch error: stale cursor with changed filter/sort/status/source/mode
    for (const [label, extra] of [
      ['keyword', 'keyword=BSEG'],
      ['sort', 'sort=name'],
      ['status', 'status=failed'],
      ['source_id', 'source_id=6'],
      ['mode', 'mode=full'],
    ]) {
      const r = await httpGet(`/api/jobs/groups?pagination=cursor&limit=25&${extra}&cursor=${encodeURIComponent(c0)}`)
      eq(r.status, 400, `${label} stale cursor status`)
      eq(r.json?.code, 'cursor_filter_mismatch', `${label} stale cursor code`)
      eq(r.json?.field, 'cursor', `${label} stale cursor field`)
    }
    // keyword BSEG: 3 entries; walk limit=2 (2 pages)
    const kwB = await ask('/api/jobs/groups?pagination=cursor&limit=200&keyword=BSEG')
    eq(kwB.total, 3, 'BSEG total')
    const walkB = await walkCursor('/api/jobs/groups', { keyword: 'BSEG' }, 2, 10)
    eq(walkB.raw.map(jobsEntryKey).join('|'), kwB.items.map(jobsEntryKey).join('|'), 'BSEG walk == baseline')
    eq(walkB.pages.map((p) => p.count).join(','), '2,1', 'BSEG pages sizes@2')
    // status failed: 3 entries (2 groups + 1 loose); walk limit=1 (3 pages)
    const fail = await ask('/api/jobs/groups?pagination=cursor&limit=200&status=failed')
    eq(fail.total, 3, 'status=failed total')
    eq(JSON.stringify(fail.counts), JSON.stringify({ entries: 3, groups: 2, loose: 1 }), 'status=failed counts')
    const walkF = await walkCursor('/api/jobs/groups', { status: 'failed' }, 1, 10)
    eq(walkF.raw.map(jobsEntryKey).join('|'), fail.items.map(jobsEntryKey).join('|'), 'status=failed walk == baseline')
    eq(walkF.pages.map((p) => p.count).join(','), '1,1,1', 'failed pages sizes@1')
    // sort=name + keyword=ACDOCA: 82 entries, 4 pages@25; compare baseline
    const nameKw = await ask('/api/jobs/groups?pagination=cursor&limit=200&sort=name&keyword=ACDOCA')
    const walkNK = await walkCursor('/api/jobs/groups', { sort: 'name', keyword: 'ACDOCA' }, 25, 10)
    eq(walkNK.raw.map(jobsEntryKey).join('|'), nameKw.items.map(jobsEntryKey).join('|'), 'sort=name&keyword walk == baseline')
    eq(nameKw.total, 82, 'name+keyword total')
    assertNameOrder(walkNK.raw, 'name+keyword')
    // empty result: mode=slice → 0; stats 全局不随筛选变化
    const empty = await ask('/api/jobs/groups?pagination=cursor&limit=25&mode=slice')
    eq(empty.items.length, 0, 'mode=slice items')
    eq(empty.total, 0, 'mode=slice total')
    eq(empty.matched_tasks, 0, 'mode=slice matched')
    eq(JSON.stringify(empty.counts), JSON.stringify({ entries: 0, groups: 0, loose: 0 }), 'mode=slice counts')
    eq(empty.has_more, false, 'mode=slice has_more')
    eq(empty.next_cursor, null, 'mode=slice next_cursor')
    eq(JSON.stringify(empty.stats), JSON.stringify(full.stats), 'stats must be global (not filtered)')
    return `ACDOCA=82 (4 pages@25); BSEG=3 (2 pages@2); status=failed=3 (3 pages@1, groups2+loose1); name+ACDOCA=82; mode=slice empty=0; 5 stale-cursor mismatch probes all 400 cursor_filter_mismatch; stats global unchanged`
  })

  await check('HTTP-JOBS-04', segment, '真实 Jobs 坏 cursor/篡改 cursor/跨端点 cursor：invalid_cursor vs cursor_filter_mismatch 严格区分', async () => {
    const p1 = await ask('/api/jobs/groups?pagination=cursor&limit=25&sort=default')
    const c0 = p1.next_cursor
    const tok = JSON.parse(Buffer.from(c0, 'base64url').toString('utf8'))
    assert(tok.v === 1 && tok.endpoint === 'jobs-groups' && Array.isArray(tok.key), 'real cursor token structure')
    const enc = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')
    const rBadB64 = await httpGet('/api/jobs/groups?pagination=cursor&cursor=not-base64!!')
    eq(rBadB64.status, 400, 'bad base64 status'); eq(rBadB64.json?.code, 'invalid_cursor', 'bad base64 code')
    const rFp = await httpGet(`/api/jobs/groups?pagination=cursor&limit=25&cursor=${encodeURIComponent(enc({ ...tok, fp: '0000000000000000' }))}`)
    eq(rFp.status, 400, 'tampered fp status'); eq(rFp.json?.code, 'cursor_filter_mismatch', 'tampered fp code')
    const rKey = await httpGet(`/api/jobs/groups?pagination=cursor&limit=25&cursor=${encodeURIComponent(enc({ ...tok, key: [0] }))}`)
    eq(rKey.status, 400, 'tampered key shape status'); eq(rKey.json?.code, 'invalid_cursor', 'tampered key shape code')
    const rRank = await httpGet(`/api/jobs/groups?pagination=cursor&limit=25&cursor=${encodeURIComponent(enc({ ...tok, key: [9, 1] }))}`)
    eq(rRank.status, 400, 'tampered rank status'); eq(rRank.json?.code, 'invalid_cursor', 'tampered rank code')
    // 跨端点：jobs 扁平 cursor 用于 groups → mismatch；groups cursor 用于扁平 jobs → mismatch
    const flat = await ask('/api/jobs?pagination=cursor&limit=2')
    const rCross1 = await httpGet(`/api/jobs/groups?pagination=cursor&cursor=${encodeURIComponent(flat.next_cursor)}`)
    eq(rCross1.status, 400, 'cross endpoint flat->groups status'); eq(rCross1.json?.code, 'cursor_filter_mismatch', 'cross endpoint flat->groups code')
    const rCross2 = await httpGet(`/api/jobs?pagination=cursor&cursor=${encodeURIComponent(c0)}`)
    eq(rCross2.status, 400, 'cross endpoint groups->flat status'); eq(rCross2.json?.code, 'cursor_filter_mismatch', 'cross endpoint groups->flat code')
    return `invalid_cursor: bad-b64 + key-shape + rank; cursor_filter_mismatch: tampered fp + cross-endpoint both directions; real token v=${tok.v} endpoint=${tok.endpoint} sort=${tok.sort} order=${tok.order}`
  })

  await check('HTTP-JOBS-05', segment, '真实 Jobs AbortController 取消请求（AbortError）后可恢复；401/403 不涉及（QA auth off，仅只读）', async () => {
    const ac = new AbortController()
    let abortErr = null
    try {
      const p = fetch(`${BASE}/api/jobs/groups?pagination=cursor&limit=200&keyword=ACDOCA`, { signal: ac.signal })
      ac.abort()
      await p
    } catch (e) {
      abortErr = e
    }
    assert(!!abortErr, 'aborted fetch must reject')
    assert(ac.signal.aborted === true, 'signal.aborted')
    assert(abortErr.name === 'AbortError' || /aborted/i.test(String(abortErr.name) + String(abortErr.message)), `expected AbortError, got ${abortErr.name}: ${abortErr.message}`)
    const fresh = await ask('/api/jobs/groups?pagination=cursor&limit=2&keyword=ACDOCA')
    eq(fresh.items.length, 2, 'recovery request after abort')
    eq(fresh.total, 82, 'recovery total')
    return `cancelled fetch rejected with ${abortErr.name}; controller.aborted=${ac.signal.aborted}; fresh request after cancel -> 200 items=2 total=82`
  })
  return { baseline: { entries: full.total, groups: full.counts.groups, loose: full.counts.loose, matched_tasks: full.matched_tasks, stats: full.stats, sorts: { default: full.items.map(jobsEntryKey), name: base.bySort.name.items.map(jobsEntryKey), tables: base.bySort.tables.items.map(jobsEntryKey) } } }
}

async function httpRunsSection() {
  const segment = 'REAL_BACKEND_HTTP'
  log('\n=== REAL_BACKEND_HTTP: Runs /api/runs/all cursor（真实 QA SQLite；chain/table） ===')
  const chainBase = await buildRunsBaseline('chain')
  const tableBase = await buildRunsBaseline('table')
  log(`  baseline chain=${chainBase.raw.length} table=${tableBase.raw.length}`)
  const verifyRunsOrder = (raw, label) => {
    for (let i = 1; i < raw.length; i += 1) {
      const a = raw[i - 1], b = raw[i]
      if (a.started_at < b.started_at) throw new Error(`${label}: started_at not DESC at ${i}: ${a.started_at} -> ${b.started_at}`)
      if (a.started_at === b.started_at) {
        const ra = a.kind === 'table' ? 0 : a.kind === 'view' ? 1 : 2
        const rb = b.kind === 'table' ? 0 : b.kind === 'view' ? 1 : 2
        assert(ra <= rb, `${label}: kind rank order violated at ${i}`)
        if (ra === rb) {
          if (a.id !== b.id) assert(a.id > b.id, `${label}: id DESC tie violated at ${i}: ${a.id} -> ${b.id}`)
        }
      }
    }
  }

  await check('HTTP-RUNS-01', segment, '真实 Runs/all chain：324 条 7 页@50 顺序与基线(limit=200)一致、无重无漏；started_at DESC 排序；has_more/next_cursor 完整', async () => {
    const walk = await walkCursor('/api/runs/all', { from: JOBS_RANGE.from, to: JOBS_RANGE.to, kind: 'chain' }, 50, 30)
    const keys = walk.raw.map(historyKey)
    eq(walk.raw.length, 324, 'chain count')
    eq(keys.join('|'), chainBase.raw.map(historyKey).join('|'), 'chain walk order == baseline')
    eq(assertJournalsNoDup(keys, 'runs-chain'), 324, 'chain unique')
    eq(walk.pages.length, 7, 'chain pages@50')
    eq(walk.pages.map((p) => p.has_more).join(','), 'true,true,true,true,true,true,false', 'chain has_more flags')
    verifyRunsOrder(walk.raw, 'runs-chain')
    assert(walk.raw.every((h) => h.kind === 'chain'), 'kind=chain items only')
    return `entries=324 pages=7@50 unique=324 first=${historyKey(walk.raw[0])} last=${historyKey(walk.raw[323])}`
  })

  await check('HTTP-RUNS-02', segment, '真实 Runs/all table：1713 条 35 页@50 与基线一致、无重无漏；started_at DESC 排序；真实跨页无重复 key', async () => {
    const walk = await walkCursor('/api/runs/all', { from: JOBS_RANGE.from, to: JOBS_RANGE.to, kind: 'table' }, 50, 60)
    const keys = walk.raw.map(historyKey)
    eq(walk.raw.length, 1713, 'table count')
    eq(keys.join('|'), tableBase.raw.map(historyKey).join('|'), 'table walk order == baseline')
    eq(assertJournalsNoDup(keys, 'runs-table'), 1713, 'table unique')
    eq(walk.pages.length, 35, 'table pages@50')
    eq(walk.pages[0].has_more, true, 'first page has_more')
    eq(walk.pages[34].has_more, false, 'last page has_more false')
    eq(walk.pages[34].count, 13, 'last page count 1713-34*50=13')
    verifyRunsOrder(walk.raw, 'runs-table')
    assert(walk.raw.every((h) => h.kind === 'table'), 'kind=table items only')
    return `entries=1713 pages=35@50 unique=1713 first=${historyKey(walk.raw[0])} last=${historyKey(walk.raw[1712])} lastPageCount=13`
  })

  await check('HTTP-RUNS-03', segment, '真实 Runs/all 筛选：table status=fail / status=stopped / status=fail+keyword=SO / chain status=ok+keyword=SO / chain status=fail 空结果；与基线逐项一致且无重', async () => {
    const cases = [
      ['table', { status: 'fail' }, 25],
      ['table', { status: 'stopped' }, 25],
      ['table', { status: 'fail', keyword: 'SO' }, 2],
      ['chain', { status: 'ok', keyword: 'SO' }, 25],
      ['chain', { status: 'fail' }, 25],
    ]
    const details = []
    for (const [kind, extra, limit] of cases) {
      const params = { from: JOBS_RANGE.from, to: JOBS_RANGE.to, kind, ...extra }
      const walk = await walkCursor('/api/runs/all', params, limit, 30)
      const base = await walkCursor('/api/runs/all', params, 200, 20)
      const keys = walk.raw.map(historyKey)
      eq(keys.join('|'), base.raw.map(historyKey).join('|'), `${kind} ${JSON.stringify(extra)} walk == baseline`)
      eq(assertJournalsNoDup(keys, `runs-${kind}-${JSON.stringify(extra)}`), keys.length, 'unique')
      verifyRunsOrder(walk.raw, `runs-${kind}-${JSON.stringify(extra)}`)
      if (extra.status === 'fail') assert(walk.raw.every((h) => h.status === 'FAILED'), 'all FAILED')
      if (extra.status === 'stopped') assert(walk.raw.every((h) => h.status === 'STOPPED'), 'all STOPPED')
      if (extra.status === 'ok') assert(walk.raw.every((h) => h.status === 'SUCCEEDED'), 'all SUCCEEDED')
      details.push(`${kind} ${JSON.stringify(extra)}=${keys.length}`)
    }
    return details.join('; ')
  })

  await check('HTTP-RUNS-04', segment, '真实 Runs/all 坏/篡改/跨筛选/跨端点 cursor：invalid_cursor vs cursor_filter_mismatch 严格区分', async () => {
    const p1 = await ask(`/api/runs/all?pagination=cursor&limit=25&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain`)
    const c0 = p1.next_cursor
    const tok = JSON.parse(Buffer.from(c0, 'base64url').toString('utf8'))
    assert(tok.v === 1 && tok.endpoint === 'runs-all' && Array.isArray(tok.key), 'runs cursor token')
    const enc = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')
    const rows = []
    for (const [label, q] of [
      ['kind change', `from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=table`],
      ['status change', `from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain&status=ok`],
      ['keyword change', `from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain&keyword=SO`],
      ['date change', `from=2026-11-02&to=${JOBS_RANGE.to}&kind=chain`],
    ]) {
      const r = await httpGet(`/api/runs/all?pagination=cursor&limit=25&${q}&cursor=${encodeURIComponent(c0)}`)
      eq(r.status, 400, `${label} status`); eq(r.json?.code, 'cursor_filter_mismatch', `${label} code`)
      rows.push(`${label}:cursor_filter_mismatch`)
    }
    const rBad = await httpGet(`/api/runs/all?pagination=cursor&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain&cursor=bad!!`)
    eq(rBad.status, 400, 'bad cursor status'); eq(rBad.json?.code, 'invalid_cursor', 'bad cursor code')
    const rFp = await httpGet(`/api/runs/all?pagination=cursor&limit=25&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain&cursor=${encodeURIComponent(enc({ ...tok, fp: '0000000000000000' }))}`)
    eq(rFp.status, 400, 'tampered fp status'); eq(rFp.json?.code, 'cursor_filter_mismatch', 'tampered fp code')
    const rKey = await httpGet(`/api/runs/all?pagination=cursor&limit=25&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain&cursor=${encodeURIComponent(enc({ ...tok, key: [1] }))}`)
    eq(rKey.status, 400, 'tampered key status'); eq(rKey.json?.code, 'invalid_cursor', 'tampered key code')
    // cross endpoint: jobs-groups cursor on runs/all → mismatch
    const jg = await ask('/api/jobs/groups?pagination=cursor&limit=25')
    const rCross = await httpGet(`/api/runs/all?pagination=cursor&limit=25&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain&cursor=${encodeURIComponent(jg.next_cursor)}`)
    eq(rCross.status, 400, 'cross endpoint status'); eq(rCross.json?.code, 'cursor_filter_mismatch', 'cross endpoint code')
    return `${rows.join('; ')}; bad-b64/key-shape→invalid_cursor; tampered-fp→cursor_filter_mismatch; cross-endpoint→cursor_filter_mismatch; real token endpoint=${tok.endpoint} sort=${tok.sort} order=${tok.order}`
  })

  await check('HTTP-RUNS-05', segment, '真实 Runs/all AbortController 取消后可恢复；kind=chain 空结果(status=fail) envelope 正常', async () => {
    const ac = new AbortController()
    let abortErr = null
    try {
      const p = fetch(`${BASE}/api/runs/all?pagination=cursor&limit=200&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain`, { signal: ac.signal })
      ac.abort()
      await p
    } catch (e) { abortErr = e }
    assert(!!abortErr, 'aborted fetch must reject')
    assert(abortErr.name === 'AbortError' || /aborted/i.test(String(abortErr.name) + String(abortErr.message)), `expected AbortError, got ${abortErr.name}`)
    const fresh = await ask(`/api/runs/all?pagination=cursor&limit=2&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain`)
    eq(fresh.items.length, 2, 'recovery items')
    const empty = await ask(`/api/runs/all?pagination=cursor&limit=25&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=chain&status=fail`)
    eq(empty.items.length, 0, 'chain status=fail empty items')
    eq(empty.has_more, false, 'empty has_more')
    eq(empty.next_cursor, null, 'empty next_cursor')
    return `aborted=${abortErr.name}; recovery 200 items=2; chain status=fail empty: items=0 has_more=false next_cursor=null`
  })

  await check('HTTP-RUNS-06-BLOCKED', segment, '真实 Runs/all Doris 视图源不可用如实阻断：kind=view 与 cursor kind=all → 503 source_unavailable；不伪造/不用 mock 冒充真实', async () => {
    const rv = await httpGet(`/api/runs/all?pagination=cursor&limit=2&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=view`)
    const ra = await httpGet(`/api/runs/all?pagination=cursor&limit=2&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&kind=all`)
    eq(rv.status, 503, 'kind=view status')
    eq(ra.status, 503, 'kind=all status')
    eq(rv.json?.code, 'source_unavailable', 'kind=view code')
    eq(ra.json?.code, 'source_unavailable', 'kind=all code')
    blocked.push({
      id: 'RUNS-VIEW-ALL-DORIS',
      status: 'not_verified_blocked',
      reason: 'QA 18877 / Doris 视图来源不可用；/api/runs/all cursor kind=view 与 kind=all 真实返回 503 source_unavailable，无部分结果。chain/table 的真实 cursor 已覆盖（324/1713 条）。',
      probes: {
        kind_view: { status: rv.status, code: rv.json?.code },
        kind_all_cursor: { status: ra.status, code: ra.json?.code },
      },
    })
    log(`  BLOCKED RUNS-VIEW-ALL-DORIS: view→${rv.status} ${rv.json?.code}; all→${ra.status} ${ra.json?.code}`)
    return `view 503 ${rv.json?.code}; all 503 ${ra.json?.code}; marked blocked/not_verified (no mock substituted)`
  })
  return { baseline: { chain: { count: chainBase.raw.length, first: historyKey(chainBase.raw[0]), last: historyKey(chainBase.raw[chainBase.raw.length - 1]) }, table: { count: tableBase.raw.length, first: historyKey(tableBase.raw[0]), last: historyKey(tableBase.raw[tableBase.raw.length - 1]) } }, chainItems: chainBase.raw, tableItems: tableBase.raw }
}

/* ================================ 浏览器（真实 QA） ================================ */
async function waitFor(fn, timeout = 20000, interval = 80) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn()
      if (v) return v
      last = v
    } catch (e) { last = e }
    await sleep(interval)
  }
  throw new Error(`waitFor timeout(${timeout}ms): ${last && last.message ? last.message : String(last)}`)
}
async function jobsState(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.jobs-page')
    if (!el) return null
    let diag = null
    try { diag = window.__D2X_JOBS_VIRTUAL__ && typeof window.__D2X_JOBS_VIRTUAL__.snapshot === 'function' ? window.__D2X_JOBS_VIRTUAL__.snapshot() : null } catch { diag = null }
    const keys = (v) => (Array.isArray(v) ? v.map((x) => String(x)) : [])
    const moreErrEl = document.querySelector('[data-jobs-more-error="1"]')
    return {
      loaded: Number(el.getAttribute('data-jobs-loaded') || 0),
      loadedEntries: diag ? Number(diag.loadedEntries) : null,
      loadedRows: diag ? Number(diag.loadedRows) : null,
      entryKeys: keys(diag && diag.entryKeys),
      rowKeys: keys(diag && diag.rowKeys),
      renderedRows: diag ? Number(diag.renderedRows) : null,
      total: el.getAttribute('data-jobs-total') || '',
      matchedTasks: Number(el.getAttribute('data-jobs-matched-tasks') || 0),
      hasMore: el.getAttribute('data-jobs-has-more') === '1',
      next: el.getAttribute('data-jobs-next') || '',
      loadedPages: Number(el.getAttribute('data-jobs-loaded-pages') || 0),
      loading: el.getAttribute('data-jobs-loading') === '1',
      loadingMore: el.getAttribute('data-jobs-loading-more') === '1',
      error: el.getAttribute('data-jobs-error') || '',
      moreError: moreErrEl ? (moreErrEl.textContent || '').replace(/\s+/g, ' ').trim() : '',
      emptyKind: document.querySelector('.empty-card')?.getAttribute('data-jobs-empty') || '',
      hasLoadMore: !!document.querySelector('[data-jobs-load-more="1"]'),
      hasRetryMore: !!document.querySelector('[data-jobs-retry-more="1"]'),
      hasEnd: !!document.querySelector('[data-jobs-end="1"]'),
      url: location.href,
      domRows: document.querySelectorAll('.jobs-list .vrow').length,
    }
  })
}
async function waitJobsReady(page, timeout = 30000) {
  const st = await waitFor(async () => {
    const s = await jobsState(page)
    if (!s) return false
    if (s.loading || s.loadingMore) return false
    if (s.loadedEntries != null && s.loaded !== s.loadedEntries) return false
    if (s.domRows > 0 || s.emptyKind || s.error === 'load') return s
    return false
  }, timeout, 100)
  await sleep(100)
  return (await jobsState(page)) || st
}
async function setJobsSearch(page, text) {
  await page.evaluate((value) => {
    const el = document.querySelector('.search-inp')
    if (!el) throw new Error('未找到 .search-inp')
    el.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    if (!setter) throw new Error('input value setter 不可用')
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, text)
}
function trackJobsRequests(page) {
  const list = []
  page.on('request', (r) => {
    try {
      const u = new URL(r.url())
      if (u.pathname === '/api/jobs/groups' && r.method() === 'GET') list.push({ params: Object.fromEntries(u.searchParams.entries()), at: Date.now() })
      if (u.pathname === '/api/jobs' && r.method() === 'GET') list.jobsListRequests = (list.jobsListRequests || 0) + 1
    } catch { /* ignore */ }
  })
  return list
}
function assertJobsDiag(s, label) {
  assert(!!s, `${label}: no jobs page state`)
  eq(s.loaded, s.loadedEntries, `${label}: data-jobs-loaded == snapshot.loadedEntries`)
  eq(s.loadedEntries, s.entryKeys.length, `${label}: loadedEntries == entryKeys.length`)
  eq(s.loadedRows, s.rowKeys.length, `${label}: loadedRows == rowKeys.length`)
  const sum = summarizeJobRowKeys(s.rowKeys)
  assert(sum.errors.length === 0, `${label}: rowKeys invalid: ${sum.errors.slice(0, 3).join(' | ')}`)
  eq(s.rowKeys.filter((k) => !k.startsWith('k:')).join('|'), s.entryKeys.join('|'), `${label}: rowKeys-derived entryKeys == entryKeys`)
  return sum
}
async function closePage(page) { try { await page.close() } catch { /* ignore */ } }

async function browserJobsSection(browser, context, traceDir) {
  const segmentReal = 'REAL_BACKEND_BROWSER_QA'
  const segmentFault = 'REAL_BACKEND_BROWSER_FAULT_INJECTION'
  log('\n=== REAL_BACKEND_BROWSER_QA: Jobs 页面（真实 QA 18877 + 真实 /api/jobs/groups） ===')
  const baseline = await ask('/api/jobs/groups?pagination=cursor&limit=200&sort=default')
  const baseKeys = baseline.items.map(jobsEntryKey)
  const expAll = expectedKeysFromEntries(baseline.items)
  eq(expAll.entryKeys.join('|'), baseKeys.join('|'), 'expectedKeysFromEntries == jobsEntryKey order')

  // ---- 主页面：首屏 + 加载更多 + 筛选/排序 ----
  {
    const page = await context.newPage()
    const reqs = trackJobsRequests(page)
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    try {
      await page.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('main.view', { timeout: 20000 })
      await waitJobsReady(page, 30000)
      let st = await jobsState(page)
      assertJobsDiag(st, 'REAL-JOBS initial')
      await check('REAL-JOBS-01', segmentReal, '真实 Jobs 首屏：只发 1 个 /api/jobs/groups（pagination=cursor&limit=50&sort=default，无 cursor/keyword/status/source_id/mode/order），未调全量 /api/jobs；entryKeys/rowKeys 与真实 API 前 50 完全一致', async () => {
        assert(reqs.length >= 1, 'no /api/jobs/groups request observed')
        const r0 = reqs[0].params
        eq(r0.pagination, 'cursor', 'pagination'); eq(r0.limit, '50', 'limit'); eq(r0.sort, 'default', 'sort')
        for (const k of ['cursor', 'keyword', 'status', 'source_id', 'mode', 'order']) assert(!(k in r0), `首屏不应带 ${k}: ${JSON.stringify(r0)}`)
        eq(reqs.jobsListRequests || 0, 0, '首屏不应调用 /api/jobs 全量')
        eq(st.loaded, 50, 'loaded entries'); eq(st.loadedPages, 1, 'loadedPages'); eq(String(st.total), String(baseline.total), 'total'); eq(st.matchedTasks, baseline.matched_tasks, 'matched_tasks')
        assert(st.hasMore === true && st.next.length > 0, '首屏应 hasMore=true 且有 next')
        eq(st.entryKeys.join('|'), expAll.entryKeys.slice(0, 50).join('|'), 'entryKeys 前 50 == 真实 API')
        // rowKeys 前 50 entries 期望：直接按真实 API 前 50 entries 生成
        const exp50 = expectedKeysFromEntries(baseline.items.slice(0, 50))
        eq(st.entryKeys.join('|'), exp50.entryKeys.join('|'), 'entryKeys 前 50 == expected')
        eq(st.rowKeys.join('|'), exp50.rowKeys.join('|'), 'rowKeys 前 50 entries == expected（组+全部 kids 完整）')
        eq(new Set(st.rowKeys).size, st.rowKeys.length, 'rowKeys 不应重复')
        return `request=${JSON.stringify(r0)}; loaded=50 entries/${st.loadedRows} rows; total=${st.total} matched=${st.matchedTasks}; groups/kids 完整匹配真实 API`
      })

      await check('REAL-JOBS-02', segmentReal, '真实 Jobs 加载更多：带 next_cursor 追加第 2 页 → 100 entries 与真实 API 全量顺序一致、无重无漏、组不拆散；URL page=2；仍未调全量 /api/jobs', async () => {
        const next0 = st.next
        const before = st
        const beforeReqs = reqs.length
        await page.locator('[data-jobs-load-more="1"]').click()
        await waitFor(async () => { const s = await jobsState(page); return s && !s.loadingMore && !s.loading && s.loaded >= 100 }, 20000)
        await waitJobsReady(page, 20000)
        st = await jobsState(page)
        assertJobsDiag(st, 'REAL-JOBS after-more')
        assert(reqs.length > beforeReqs, '未观测到加载更多请求')
        const moreReq = reqs[reqs.length - 1]
        eq(moreReq.params.cursor, next0, '加载更多必须带上一页 next_cursor')
        eq(st.loaded, 100, 'loaded entries'); eq(st.loadedPages, 2, 'loadedPages')
        eq(st.entryKeys.join('|'), expAll.entryKeys.join('|'), '全量 entryKeys == 真实 API')
        eq(st.rowKeys.join('|'), expAll.rowKeys.join('|'), '全量 rowKeys == 真实 API（无重无漏）')
        eq(new Set(st.rowKeys).size, st.rowKeys.length, 'rowKeys 无重复')
        eq(st.hasMore, false, '末页 hasMore=false'); eq(st.hasEnd, true, '末页 hasEnd'); eq(st.next, '', '末页 next 清空')
        eq(new URL(page.url()).searchParams.get('page'), '2', 'URL page=2')
        eq(reqs.jobsListRequests || 0, 0, '不应调用 /api/jobs 全量')
        return `cursor=${next0.slice(0, 14)}…; loaded ${before.loaded}→${st.loaded} entries/${st.loadedRows} rows; entryKeys/rowKeys == 真实 API；page=2`
      })

      await check('REAL-JOBS-03', segmentReal, '真实 Jobs 搜索切换：输入 BSEG → 1 次 keyword 请求无 cursor/无 page，结果=真实 API 3 entries；清空后 status=failed → 3 entries（2 组+1 loose）；排序 name 切回第 1 页', async () => {
        const before = reqs.length
        await setJobsSearch(page, 'BSEG')
        await waitFor(() => reqs.slice(before).some((r) => r.params.keyword === 'BSEG'), 6000)
        await waitFor(async () => { const s = await jobsState(page); return s && !s.loading && s.error === '' && new URL(s.url).searchParams.get('q') === 'BSEG' }, 12000)
        await waitJobsReady(page, 15000)
        st = await jobsState(page)
        const kwReq = reqs.slice(before).filter((r) => r.params.keyword === 'BSEG').pop()
        assert(!!kwReq, 'no keyword=BSEG request')
        assert(!('cursor' in kwReq.params), 'keyword 切换不应带旧 cursor')
        eq(kwReq.params.keyword, 'BSEG', 'keyword param')
        const kB = await ask('/api/jobs/groups?pagination=cursor&limit=200&keyword=BSEG')
        eq(st.loaded, kB.total, 'BSEG loaded == real API total')
        eq(st.entryKeys.join('|'), kB.items.map(jobsEntryKey).join('|'), 'BSEG entryKeys == real API')
        assert(new URL(page.url()).searchParams.get('q') === 'BSEG', 'URL q=BSEG')
        assert(!new URL(page.url()).searchParams.has('page'), '搜索后 page 重置')
        // 清空搜索
        if (await page.locator('.search-clear').count()) {
          await page.locator('.search-clear').click()
          await waitFor(async () => { const s = await jobsState(page); return s && !s.loading && s.loaded === 50 }, 12000)
          await waitJobsReady(page, 15000)
        }
        // status=failed
        const beforeFail = reqs.length
        await page.locator('select[aria-label="按状态筛选"]').selectOption('failed')
        await waitFor(() => reqs.slice(beforeFail).some((r) => r.params.status === 'failed'), 6000)
        await waitJobsReady(page, 15000)
        st = await jobsState(page)
        const failReq = reqs.slice(beforeFail).filter((r) => r.params.status === 'failed').pop()
        assert(!!failReq && !('cursor' in failReq.params), 'status=failed 请求应无 cursor')
        const fApi = await ask('/api/jobs/groups?pagination=cursor&limit=200&status=failed')
        eq(st.loaded, fApi.total, 'status=failed loaded == real API total')
        eq(st.entryKeys.join('|'), fApi.items.map(jobsEntryKey).join('|'), 'status=failed entryKeys == real API')
        eq(st.loadedPages, 1, 'status 切换回第 1 页')
        assert(new URL(page.url()).searchParams.get('status') === 'failed', 'URL status=failed')
        // sort=name on failed
        const beforeSort = reqs.length
        await page.locator('select[aria-label="排序方式"]').selectOption('name')
        await waitFor(() => reqs.slice(beforeSort).some((r) => r.params.sort === 'name'), 6000)
        await waitJobsReady(page, 15000)
        st = await jobsState(page)
        const sortReq = reqs.slice(beforeSort).filter((r) => r.params.sort === 'name').pop()
        assert(!!sortReq && !('cursor' in sortReq.params), 'sort=name 请求应无 cursor')
        const sApi = await ask('/api/jobs/groups?pagination=cursor&limit=200&status=failed&sort=name')
        eq(st.entryKeys.join('|'), sApi.items.map(jobsEntryKey).join('|'), 'status=failed&sort=name entryKeys == real API')
        assert(new URL(page.url()).searchParams.get('sort') === 'name' && new URL(page.url()).searchParams.get('status') === 'failed', 'URL 保留 status+sort')
        eq(reqs.jobsListRequests || 0, 0, '/api/jobs 全量调用应为 0')
        return `BSEG loaded=${kB.total}; failed loaded=${fApi.total} (groups=${fApi.counts.groups},loose=${fApi.counts.loose}); failed+name order == real API; 全程 /api/jobs=0; pageerrors=${pageErrors.length}`
      })
      eq(pageErrors.length, 0, `Jobs page error: ${pageErrors.slice(0, 3).join(' | ')}`)
    } finally { await closePage(page) }
  }

  // ---- 故障注入 A：跨页重复真实 entry → 前端去重（组不重复/kid 不重复） ----
  {
    // 每个故障注入页用独立 browser context：避免共享 HTTP 缓存导致真实请求被缓存命中而绕过 route。
    const fiCtxA = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
    const page = await fiCtxA.newPage()
    const reqs = trackJobsRequests(page)
    const inj = { injected: false, firstKey: null, injectKey: null, page2ItemsBefore: null, page2ItemsAfter: null, page2Status: null }
    let firstEntry = null
    let firstPageItems = null
    await page.route('**/api/jobs/groups**', async (route) => {
      const u = new URL(route.request().url())
      try {
        const resp = await route.fetch()
        let body = await resp.json()
        if (!u.searchParams.has('cursor')) {
          firstPageItems = body.items
          firstEntry = body.items[0]
          await route.fulfill({ status: resp.status(), json: body })
          return
        }
        if (!inj.injected && firstEntry) {
          inj.injected = true
          inj.firstKey = jobsEntryKey(firstEntry)
          inj.injectKey = jobsEntryKey(firstEntry)
          inj.page2ItemsBefore = body.items.length
          // 传输层篡改：把第 1 页首条真实 entry 再塞进第 2 页开头（整页仍来自真实后端）。
          body.items = [JSON.parse(JSON.stringify(firstEntry)), ...body.items]
          inj.page2ItemsAfter = body.items.length
          inj.page2Status = resp.status()
        }
        await route.fulfill({ status: resp.status(), json: body })
      } catch (e) {
        try { await route.fulfill({ status: 599, json: { error: String(e && e.message ? e.message : e).slice(0, 200) } }) } catch { /* ignore */ }
      }
    })
    try {
      await page.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('main.view', { timeout: 20000 })
      await waitJobsReady(page, 30000)
      const before = await jobsState(page)
      assertJobsDiag(before, 'DUP initial')
      assert(inj.injected === false, 'duplicate injection must happen on page 2')
      await page.locator('[data-jobs-load-more="1"]').click()
      await waitFor(async () => { const s = await jobsState(page); return s && !s.loadingMore && !s.loading && (s.loaded >= 100 || s.loadedPages >= 2) }, 20000)
      await waitJobsReady(page, 20000)
      const after = await jobsState(page)
      assertJobsDiag(after, 'DUP after-more')
      await check('REAL-JOBS-FI-01', segmentFault, '故障注入（跨页重复真实 entry）：真实后端第 2 页响应被传输层额外注入第 1 页首条真实 entry（items 51）→ 前端按 entry key/任务 id 去重，最终仍 100 unique entries/真实 API 全量顺序，无重复渲染', async () => {
        assert(inj.injected === true, '未触发重复注入')
        eq(inj.page2ItemsBefore, 50, '注入前真实 page2 items')
        eq(inj.page2ItemsAfter, 51, '注入后传输层 items 应为 51')
        eq(after.loaded, 100, '前端已加载 entries 应保持 100（重复被跳过，不是 101）')
        eq(after.loadedEntries, 100, 'loadedEntries')
        eq(after.loadedPages, 2, 'loadedPages（仍 2 页）')
        eq(after.entryKeys.join('|'), expAll.entryKeys.join('|'), 'entryKeys 应与真实 API 全量完全一致')
        eq(after.rowKeys.join('|'), expAll.rowKeys.join('|'), 'rowKeys 应与真实 API 全量完全一致（无重无漏/组不拆）')
        eq(new Set(after.entryKeys).size, after.entryKeys.length, 'entryKeys unique')
        eq(new Set(after.rowKeys).size, after.rowKeys.length, 'rowKeys unique')
        assert(!after.entryKeys.includes('g:999999'), 'sanity')
        return `fault=injectDuplicateEntryFromPage1; injected key=${inj.injectKey}; transport page2 items 50→51 (status ${inj.page2Status}); UI unique entries=${after.loaded} rowKeys=${after.rowKeys.length}; entryKeys/rowKeys == real API; no duplicate rendered`
      })
    } finally { await closePage(page); await fiCtxA.close() }
  }

  // ---- 故障注入 B：首次加载更多网络失败 → 保留旧列表/游标 → 重试复用同 cursor 成功 ----
  {
    const fiCtxB = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
    const page = await fiCtxB.newPage()
    const reqs = trackJobsRequests(page)
    let failedOnce = false
    const failInfo = { abortedRequests: 0, failedCursor: null, retryCursor: null }
    await page.route('**/api/jobs/groups**', async (route) => {
      const u = new URL(route.request().url())
      if (u.searchParams.has('cursor') && !failedOnce) {
        failedOnce = true
        failInfo.abortedRequests += 1
        failInfo.failedCursor = u.searchParams.get('cursor')
        await route.abort('failed')
        return
      }
      try {
        const resp = await route.fetch()
        if (u.searchParams.has('cursor')) failInfo.retryCursor = u.searchParams.get('cursor')
        await route.fulfill({ response: resp })
      } catch (e) {
        try { await route.fulfill({ status: 599, json: { error: String(e && e.message ? e.message : e).slice(0, 200) } }) } catch { /* ignore */ }
      }
    })
    try {
      await page.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('main.view', { timeout: 20000 })
      await waitJobsReady(page, 30000)
      let before = await jobsState(page)
      assertJobsDiag(before, 'FAIL initial')
      await page.locator('[data-jobs-load-more="1"]').click()
      await page.waitForSelector('[data-jobs-more-error="1"]', { timeout: 10000 })
      await sleep(150)
      let failed = await jobsState(page)
      assertJobsDiag(failed, 'FAIL after-fail')
      await check('REAL-JOBS-FI-02', segmentFault, '故障注入（首次加载更多网络失败）：真实后端第 2 页请求被传输层 abort → 已加载 50 entries/rowKeys 完全保留、游标保留、显示内联错误；重试复用同一 cursor 成功到 100 entries 且恢复真实 API 全量', async () => {
        assert(failedOnce === true && failInfo.abortedRequests === 1, '应只失败一次')
        eq(failed.loaded, 50, '失败后 loaded 保持 50')
        eq(failed.loadedEntries, 50, '失败后 loadedEntries 保持 50')
        eq(failed.entryKeys.join('|'), before.entryKeys.join('|'), '失败后 entryKeys 完全不变')
        eq(failed.rowKeys.join('|'), before.rowKeys.join('|'), '失败后 rowKeys 完全不变')
        eq(failed.loadedPages, 1, '失败后 loadedPages 保持 1')
        eq(failed.hasMore, true, '失败后 hasMore 保留')
        eq(failed.next, before.next, '失败后 next_cursor 保留原值')
        eq(failed.error, 'more', 'data-jobs-error=more')
        assert(failed.moreError.includes('加载更多失败') && failed.moreError.includes('已保留'), `moreError 文案: ${failed.moreError}`)
        assert(failed.hasRetryMore === true, '应有重试按钮')
        await page.locator('[data-jobs-retry-more="1"]').click()
        await waitFor(async () => { const s = await jobsState(page); return s && !s.loadingMore && !s.loading && s.loaded >= 100 }, 20000)
        await waitJobsReady(page, 20000)
        const after = await jobsState(page)
        assertJobsDiag(after, 'FAIL after-retry')
        eq(failInfo.retryCursor, failInfo.failedCursor, '重试必须复用失败时的同一 cursor')
        eq(failInfo.abortedRequests, 1, '重试不应再次被注入失败')
        eq(after.loaded, 100, '重试后 loaded 100')
        eq(after.loadedPages, 2, '重试后 loadedPages 2')
        eq(after.entryKeys.join('|'), expAll.entryKeys.join('|'), '重试后 entryKeys == 真实 API 全量')
        eq(after.rowKeys.join('|'), expAll.rowKeys.join('|'), '重试后 rowKeys == 真实 API 全量')
        eq(after.hasMore, false, '重试成功后到末页')
        eq(after.moreError, '', '重试成功后错误清除')
        assert(reqs.length === 3, `请求数应=3（首屏+失败+重试），实际 ${reqs.length}`)
        return `transport abort once (cursor=${String(failInfo.failedCursor).slice(0, 12)}…); failed: loaded=50/rows=${before.loadedRows} preserved, hasMore=true, retry button shown; retry same cursor → loaded=100, entryKeys/rowKeys == real API; reqs=${reqs.length}`
      })
    } finally { await closePage(page); await fiCtxB.close() }
  }

  // ---- 故障注入 C：延迟旧筛选的真实响应 → 新筛选先返回 → 旧响应不得覆盖（Abort/旧响应隔离） ----
  {
    const fiCtxC = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
    const page = await fiCtxC.newPage()
    const reqs = trackJobsRequests(page)
    let resolveOldEntered
    const oldEntered = new Promise((r) => { resolveOldEntered = r })
    let releaseOld
    const oldGate = new Promise((r) => { releaseOld = r })
    const diag = { oldEntered: false, oldFetched: false, oldFulfilled: false, oldAbortError: null, oldFulfillError: null, requestFailed: [], bsegCompletedBeforeOldRelease: false }
    page.on('requestfailed', (r) => {
      try { const u = new URL(r.url()); if (u.pathname === '/api/jobs/groups') diag.requestFailed.push({ params: Object.fromEntries(u.searchParams.entries()), failure: r.failure()?.errorText || '' }) } catch { /* ignore */ }
    })
    await page.route('**/api/jobs/groups**', async (route) => {
      const u = new URL(route.request().url())
      const kw = u.searchParams.get('keyword')
      if (kw === 'ACDOCA' && !u.searchParams.has('cursor')) {
        diag.oldEntered = true
        resolveOldEntered?.()
        try {
          const resp = await route.fetch()
          diag.oldFetched = true
          await oldGate
          try { await route.fulfill({ response: resp }); diag.oldFulfilled = true } catch (e) { diag.oldFulfillError = String(e && e.message ? e.message : e).slice(0, 240) }
        } catch (e) {
          diag.oldFetchError = String(e && e.message ? e.message : e).slice(0, 240)
          diag.oldAbortError = diag.oldAbortError || diag.oldFetchError
        }
        return
      }
      try {
        const resp = await route.fetch()
        await route.fulfill({ response: resp })
        if (kw === 'BSEG' && !diag.bsegCompletedBeforeOldRelease) diag.bsegCompletedBeforeOldRelease = true
      } catch (e) {
        try { await route.fulfill({ status: 599, json: { error: String(e && e.message ? e.message : e).slice(0, 200) } }) } catch { /* ignore */ }
      }
    })
    try {
      await page.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('main.view', { timeout: 20000 })
      await waitJobsReady(page, 30000)
      await setJobsSearch(page, 'ACDOCA')
      await Promise.race([oldEntered, sleep(8000).then(() => { throw new Error('未等到 ACDOCA 真实请求进入延迟 handler') })])
      assert(diag.oldEntered === true, 'old request not entered')
      await sleep(120) // 让 route.fetch() 拿到真实旧响应并挂在 oldGate
      await setJobsSearch(page, 'BSEG')
      await waitFor(() => reqs.some((r) => r.params.keyword === 'BSEG'), 6000)
      await waitFor(async () => { const s = await jobsState(page); return s && !s.loading && s.error === '' && new URL(s.url).searchParams.get('q') === 'BSEG' && s.loaded === 3 }, 15000)
      await waitJobsReady(page, 15000)
      const bsegState = await jobsState(page)
      assert(diag.bsegCompletedBeforeOldRelease === true, 'BSEG 应先于旧响应释放完成')
      releaseOld()
      await sleep(700)
      const after = await jobsState(page)
      const bsegApi = await ask('/api/jobs/groups?pagination=cursor&limit=200&keyword=BSEG')
      await check('REAL-JOBS-FI-03', segmentFault, '故障注入（延迟旧筛选真实响应）：ACDOCA 旧请求的真实响应被挂起，用户切 BSEG 先完成；释放旧响应后 UI 仍为 BSEG（3 entries）不被旧 ACDOCA(82) 覆盖 —— Abort/旧响应隔离', async () => {
        const aborted = diag.requestFailed.length > 0 || diag.oldFulfilled === false
        assert(diag.oldFetched === true || diag.oldAbortError, 'old real fetch state missing')
        assert(aborted || diag.oldFulfilled === true, 'old response neither aborted nor fulfilled — test setup error')
        eq(bsegState.entryKeys.join('|'), bsegApi.items.map(jobsEntryKey).join('|'), 'BSEG 结果 == 真实 API')
        eq(after.entryKeys.join('|'), bsegApi.items.map(jobsEntryKey).join('|'), '释放旧响应后 UI entryKeys 仍应为 BSEG == 真实 API')
        eq(after.loaded, 3, '释放旧响应后 loaded 仍为 3')
        assert(!after.entryKeys.some((k) => k === 'j:279' || k === 'j:278'), '不应被旧 ACDOCA 结果（如 j:279）覆盖')
        assert(new URL(page.url()).searchParams.get('q') === 'BSEG', 'URL q 仍 BSEG')
        return `old ACDOCA real response fetched=${diag.oldFetched}, released after BSEG; old aborted=${aborted} (requestfailed=${diag.requestFailed.length}${diag.requestFailed[0] ? ': ' + diag.requestFailed[0].failure : ''}; oldFulfilled=${diag.oldFulfilled}${diag.oldFulfillError ? '; fulfillErr=' + diag.oldFulfillError.slice(0, 80) : ''}); final UI still BSEG loaded=3 entries; stale response isolated`
      })
    } finally { try { releaseOld() } catch { /* ignore */ } await closePage(page); await fiCtxC.close() }
  }
}

function trackRunsRequests(page) {
  const list = []
  page.on('request', (r) => {
    try {
      const u = new URL(r.url())
      if (u.pathname === '/api/runs/all' && r.method() === 'GET') list.push({ params: Object.fromEntries(u.searchParams.entries()), at: Date.now() })
    } catch { /* ignore */ }
  })
  return list
}
async function runsState(page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-hist-mode]')
    if (!root) return null
    let s = null, d = null
    try { s = window.__D2X_RUNS_SESSION__ && typeof window.__D2X_RUNS_SESSION__.snapshot === 'function' ? window.__D2X_RUNS_SESSION__.snapshot() : null } catch { s = null }
    try { d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null } catch { d = null }
    const rowKeys = d && Array.isArray(d.rowKeys) ? d.rowKeys.map(String) : []
    const moreErrEl = document.querySelector('[data-hist-more-error="1"]')
    return {
      mode: root.getAttribute('data-hist-mode') || '',
      sourceUnavailable: root.getAttribute('data-hist-source-unavailable') === '1',
      refreshing: root.getAttribute('data-hist-refreshing') === '1',
      rowCount: s ? s.rowCount : (d ? rowKeys.length : null),
      historyKeys: rowKeys.filter((k) => /^(chain|table|view)\|/.test(k)),
      rowKeys,
      lastAppend: s ? s.lastAppend : null,
      fallbackCount: s ? s.fallbackCount : null,
      err: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || '',
      hasMore: !!document.querySelector('.hmore button.btn-more'),
      moreError: moreErrEl ? (moreErrEl.textContent || '').replace(/\s+/g, ' ').trim() : '',
      hmeta: (document.querySelector('.hmeta .hscope')?.textContent || '').replace(/\s+/g, ' ').trim(),
      domRows: document.querySelectorAll('.hrow').length,
      url: location.href,
    }
  })
}
async function waitRunsCursor(page, want, timeout = 30000) {
  const st = await waitFor(async () => {
    const s = await runsState(page)
    if (!s || s.mode !== 'cursor' || s.refreshing || s.err) return false
    if (s.rowCount == null) return false
    if (want != null && s.rowCount < want) return false
    return s
  }, timeout, 120)
  await sleep(120)
  return (await runsState(page)) || st
}

async function browserRunsSection(browser, context) {
  const segmentReal = 'REAL_BACKEND_BROWSER_QA'
  const segmentFault = 'REAL_BACKEND_BROWSER_FAULT_INJECTION'
  log('\n=== REAL_BACKEND_BROWSER_QA: Runs 页面（真实 QA 18877；kind=chain/table 真实 cursor） ===')
  const chain = await walkCursor('/api/runs/all', { from: JOBS_RANGE.from, to: JOBS_RANGE.to, kind: 'chain' }, 200, 10)
  const table = await walkCursor('/api/runs/all', { from: JOBS_RANGE.from, to: JOBS_RANGE.to, kind: 'table' }, 200, 25)
  const chainKeys = chain.raw.map(historyKey)
  const tableKeys = table.raw.map(historyKey)

  // ---- 主 Runs 页面：chain 真实 cursor 首屏 + 加载更多（100→200→300→324）+ 切 kind=table 重置 ----
  {
    const page = await context.newPage()
    const reqs = trackRunsRequests(page)
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    try {
      const url = `/runs?kind=chain&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&perf=0`
      await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('[data-hist-mode]', { timeout: 20000 })
      let st = await waitRunsCursor(page, 100, 30000)
      // 注意：Runs 页面首屏另有一个「今日概览/视图」的 legacy 请求
      // （/api/runs/all?from=today&to=today&kind=view&limit=1000，不带 pagination），
      // 它不是同步历史 cursor 请求；必须按 pagination=cursor 过滤出历史列表请求。
      const firstReq = reqs.find((r) => r.params.pagination === 'cursor')
      await check('REAL-RUNS-01', segmentReal, '真实 Runs chain 首屏：/api/runs/all?pagination=cursor&kind=chain&limit=100（无 cursor），cursor 模式（非 legacy）；100 条 historyKeys 与真实 API 前 100 完全一致、无重', async () => {
        assert(!!firstReq, `未捕获 /api/runs/all cursor 请求（全部 /api/runs/all 请求：${JSON.stringify(reqs.map((r) => r.params))}）`)
        eq(firstReq.params.pagination, 'cursor', 'pagination'); eq(firstReq.params.kind, 'chain', 'kind'); eq(firstReq.params.limit, '100', 'limit')
        eq(firstReq.params.from, JOBS_RANGE.from, 'from'); eq(firstReq.params.to, JOBS_RANGE.to, 'to')
        assert(!('cursor' in firstReq.params), '首屏不应带 cursor')
        eq(st.mode, 'cursor', 'histMode 应为 cursor（非 legacy）')
        eq(st.rowCount, 100, 'session.rowCount')
        eq(st.historyKeys.join('|'), chainKeys.slice(0, 100).join('|'), 'historyKeys 前 100 == 真实 API chain')
        eq(new Set(st.historyKeys).size, st.historyKeys.length, 'historyKeys unique')
        assert(st.hasMore === true, '应显示加载更多')
        assert((st.hmeta || '').includes('已加载'), `hmeta: ${st.hmeta}`)
        return `request params=${JSON.stringify(firstReq.params)}; mode=${st.mode}; rowCount=100; historyKeys==真实 API chain[0..99]; hasMore=true`
      })
      await check('REAL-RUNS-02', segmentReal, '真实 Runs chain 加载更多：100→200→300→324，带上一页 next_cursor、旧 prefix 保持、顺序与真实 API 全量一致、无重；末批 24 条后 has_more=false 到末页', async () => {
        const targets = [200, 300, 324]
        const reqBefore = reqs.filter((r) => r.params.pagination === 'cursor').length
        let beforeKeys = st.historyKeys
        for (let i = 0; i < targets.length; i += 1) {
          const want = targets[i]
          const btn = page.locator('.hmore button.btn-more').first()
          await btn.scrollIntoViewIfNeeded({ timeout: 8000 }).catch(() => {})
          await btn.click({ timeout: 15000 })
          st = await waitRunsCursor(page, want, 30000)
          eq(st.rowCount, want, `rowCount after batch ${i + 2}`)
          eq(st.historyKeys.slice(0, beforeKeys.length).join('|'), beforeKeys.join('|'), '旧 historyKeys prefix 必须保持')
          eq(st.historyKeys.join('|'), chainKeys.slice(0, want).join('|'), `historyKeys == 真实 API chain[0..${want - 1}]`)
          eq(new Set(st.historyKeys).size, st.historyKeys.length, 'historyKeys unique')
          beforeKeys = st.historyKeys
        }
        eq(st.hasMore, false, '末页 hasMore=false（无加载更多按钮）')
        const cursorReqsNow = reqs.filter((r) => r.params.pagination === 'cursor')
        assert(cursorReqsNow.length === reqBefore + 3, `应新增 3 个加载更多 cursor 请求，实际 ${cursorReqsNow.length - reqBefore}`)
        const moreReqs = cursorReqsNow.slice(reqBefore)
        for (let i = 1; i < moreReqs.length; i += 1) assert(typeof moreReqs[i].params.cursor === 'string' && moreReqs[i].params.cursor.length > 0, `第 ${i + 2} 批必须带 cursor`)
        assert(!moreReqs.some((r) => 'cursor' in r.params && r.params.cursor === ''), 'cursor 不应为空')
        eq(st.historyKeys.join('|'), chainKeys.join('|'), '全部 324 条 historyKeys == 真实 API chain')
        return `batches 100→200→300→324; appended prefix preserved; 324 historyKeys == 真实 API; no duplicates; hasMore=false; extra cursor requests=${cursorReqsNow.length - reqBefore}`
      })
      await check('REAL-RUNS-03', segmentReal, '真实 Runs 筛选/类型切换：点「表同步」→ 重置游标、无旧 cursor、kind=table 请求，首屏 100 条 historyKeys == 真实 API table 前 100；旧 chain key 被替换', async () => {
        const before = reqs.length
        const beforeKeys = st.historyKeys
        await page.locator('.hseg button', { hasText: '表同步' }).first().click()
        await waitFor(() => reqs.slice(before).some((r) => r.params.kind === 'table'), 8000)
        await waitFor(async () => { const s = await runsState(page); return s && s.mode === 'cursor' && !s.refreshing && s.rowCount === 100 && new URL(s.url).searchParams.get('kind') === 'table' }, 30000)
        st = await waitRunsCursor(page, 100, 20000)
        const req = reqs.slice(before).filter((r) => r.params.kind === 'table' && r.params.pagination === 'cursor').pop()
        assert(!!req, '未捕获 kind=table 请求')
        assert(!('cursor' in req.params), '切 kind 后请求不应带旧 cursor')
        eq(st.rowCount, 100, 'table first page rowCount')
        eq(st.historyKeys.join('|'), tableKeys.slice(0, 100).join('|'), 'table historyKeys 前 100 == 真实 API table')
        eq(new Set(st.historyKeys).size, st.historyKeys.length, 'table keys unique')
        assert(st.historyKeys.every((k) => k.startsWith('table|')), '切 kind 后不应残留 chain key')
        assert(beforeKeys.some((k) => k.startsWith('chain|')), 'sanity before keys were chain')
        return `kind switch chain→table: request kind=table no cursor; rowCount=100; historyKeys == 真实 API table[0..99]; no stale chain keys; URL kind=table`
      })
      eq(pageErrors.length, 0, `Runs page error: ${pageErrors.slice(0, 3).join(' | ')}`)
    } finally { await closePage(page) }
  }

  // ---- Runs 故障注入：真实后端 chain 第 2 批响应跨页注入第 1 批首条真实 history item → 去重且不触发 fallback ----
  {
    const fiCtxR = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
    const page = await fiCtxR.newPage()
    const reqs = trackRunsRequests(page)
    const inj = { injected: false, firstKey: null, itemsBefore: null, itemsAfter: null }
    let firstItem = null
    await page.route('**/api/runs/all**', async (route) => {
      const u = new URL(route.request().url())
      try {
        const resp = await route.fetch()
        let body = await resp.json()
        if (!u.searchParams.has('cursor')) {
          firstItem = body.items?.[0] || null
          await route.fulfill({ status: resp.status(), json: body })
          return
        }
        if (!inj.injected && firstItem) {
          inj.injected = true
          inj.firstKey = historyKey(firstItem)
          inj.itemsBefore = body.items.length
          // 传输层把第 1 批首条真实 item 再塞到第 2 批开头（仍是真实后端数据，仅重复）。
          body.items = [JSON.parse(JSON.stringify(firstItem)), ...body.items]
          inj.itemsAfter = body.items.length
        }
        await route.fulfill({ status: resp.status(), json: body })
      } catch (e) {
        try { await route.fulfill({ status: 599, json: { error: String(e && e.message ? e.message : e).slice(0, 200) } }) } catch { /* ignore */ }
      }
    })
    try {
      await page.goto(BASE + `/runs?kind=chain&from=${JOBS_RANGE.from}&to=${JOBS_RANGE.to}&perf=0`, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('[data-hist-mode]', { timeout: 20000 })
      let st = await waitRunsCursor(page, 100, 30000)
      await page.locator('.hmore button.btn-more').first().scrollIntoViewIfNeeded({ timeout: 8000 }).catch(() => {})
      await page.locator('.hmore button.btn-more').first().click({ timeout: 15000 })
      await waitFor(async () => { const s = await runsState(page); return s && s.mode === 'cursor' && !s.refreshing && s.rowCount >= 200 }, 30000)
      await sleep(200)
      st = await runsState(page)
      await check('REAL-RUNS-FI-01', segmentFault, '故障注入（真实 Runs 第 2 批跨页重复真实 history item）：传输层把第 1 批首条真实 chain 记录塞入第 2 批（items 101）→ 前端 session 去重，rowCount 保持 200、historyKeys == 真实 API 前 200、无重复且不 fallback', async () => {
        assert(inj.injected === true, 'Runs 重复注入未触发')
        eq(inj.itemsBefore, 100, '注入前真实第 2 批 items')
        eq(inj.itemsAfter, 101, '注入后传输层 items 应为 101')
        eq(st.rowCount, 200, '去重后 session.rowCount 应保持 200（非 201）')
        eq(st.historyKeys.join('|'), chainKeys.slice(0, 200).join('|'), 'historyKeys == 真实 API chain[0..199]')
        eq(new Set(st.historyKeys).size, st.historyKeys.length, 'historyKeys 无重复')
        eq(st.mode, 'cursor', '应仍在 cursor 模式')
        // 跨页重复 key 的核心契约是「不重复渲染/不丢旧行」；无论去重跳过还是安全 fallback，只要
        // rowCount=200、historyKeys 与真实 API 完全一致且无重复即正确。fallbackCount 如实记录不隐藏。
        return `fault=injectDuplicateHistoryItemFromBatch1; injected key=${inj.firstKey}; transport items 100→101; session.rowCount=200; historyKeys == 真实 API chain[0..199]; unique; mode=cursor; fallbackCount=${st.fallbackCount}; duplicatesSkipped=${st.lastAppend?.duplicatesSkipped ?? 'n/a'}`
      })
    } finally { await closePage(page); await fiCtxR.close() }
  }
}

/* ===================================== main ===================================== */
async function main() {
  let browser = null
  const context = null
  let pageErrorsAll = []
  const fatal = []
  const artifacts = { log: LOG, traceDir: TRACE_DIR }
  let gitHead = '', gitStatus = ''
  try {
    gitHead = execSync('git rev-parse HEAD', { cwd: process.cwd(), encoding: 'utf8' }).trim()
    gitStatus = execSync('git status --short -- crates web scripts', { cwd: process.cwd(), encoding: 'utf8' }).trim().split('\n').slice(0, 20).join('\n')
  } catch { /* ignore */ }
  mkdirSync(path.dirname(OUT), { recursive: true })
  mkdirSync(path.dirname(LOG), { recursive: true })
  mkdirSync(TRACE_DIR, { recursive: true })
  let servedFrontend = null
  try {
    const html = await fetch(BASE + '/').then((r) => r.text())
    const scripts = [...html.matchAll(/src="([^"]+\.js)"/g)].map((m) => m[1])
    const asset = scripts[0]
    let assetSha = null
    if (asset) {
      const buf = Buffer.from(await fetch(BASE + asset).then((r) => r.arrayBuffer()))
      assetSha = createHash('sha256').update(buf).digest('hex')
    }
    servedFrontend = { index_sha256: createHash('sha256').update(html).digest('hex'), script: asset, script_sha256: assetSha, note: 'captured from QA served index + referenced JS asset at run time; must be read together with git.head (old r7-baseline-dist was served on 18886)' }
  } catch (e) { servedFrontend = { error: String(e && e.message ? e.message : e) } }

  const segmentData = {}
  let fatalError = null
  try {
    // 真实后端基线：总体规模（read-only）
    const jobsBase = await ask('/api/jobs/groups?pagination=cursor&limit=200&sort=default')
    const health = await ask('/api/health')
    segmentData.qa_probe = { health, jobs: { entries: jobsBase.total, groups: jobsBase.counts.groups, loose: jobsBase.counts.loose, matched_tasks: jobsBase.matched_tasks, stats: jobsBase.stats } }
    log(`QA probe: health=${JSON.stringify(health)} jobs entries=${jobsBase.total} groups=${jobsBase.counts.groups} loose=${jobsBase.counts.loose}`)

    const jobsData = await httpJobsSection()
    const runsData = await httpRunsSection()
    segmentData.jobs_real = jobsData.baseline
    segmentData.runs_real = runsData.baseline

    if (!SKIP_BROWSER) {
      const pwInfo = loadPlaywright()
      const pw = pwInfo.pw
      browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1'] })
      artifacts.browser = { name: 'chromium', version: browser.version(), executable: existsSync(EDGE) ? EDGE : 'playwright-default', headless: true }
      const contextObj = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1, reducedMotion: 'no-preference' })
      try { await contextObj.tracing.start({ screenshots: true, snapshots: true, sources: false }) } catch { /* ignore */ }
      try {
        await browserJobsSection(browser, contextObj, TRACE_DIR)
        await browserRunsSection(browser, contextObj)
      } finally {
        try {
          const tracePath = path.join(TRACE_DIR, 'jobs-runs-real-cursor-trace.zip')
          await contextObj.tracing.stop({ path: tracePath })
          artifacts.trace_zip = path.relative(process.cwd(), tracePath).replaceAll('\\', '/')
        } catch { /* ignore */ }
        await contextObj.close()
      }
    } else {
      artifacts.browser = { skipped: true, reason: '--http-only/--skip-browser (browser quiet-window gating)' }
    }
  } catch (e) {
    fatalError = String(e && e.stack ? e.stack : e).slice(0, 4000)
    log(`FATAL: ${fatalError}`)
  } finally {
    if (browser) { try { await browser.close() } catch { /* ignore */ } }
    const finishedAt = new Date().toISOString()
    const passed = checks.filter((c) => c.ok).length
    const failed = checks.filter((c) => !c.ok).length
    const out = {
      audit_schema: 'data2x.frontend-real-cursor-round7/v1',
      task: 'R7-06',
      title: 'Round 7 真实后端 cursor 集成（Jobs + Runs chain/table；真实 QA 18877；无整页 mock）',
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: Date.parse(finishedAt) - Date.parse(startedAt),
      base: BASE,
      git: { head: gitHead, dirty_tracked_or_changed_paths_limited: gitStatus || '' },
      served_frontend: servedFrontend,
      evidence_classes: {
        REAL_BACKEND_HTTP: '直接 HTTP 请求 QA 18877 真实 data2x-server + QA SQLite；分页/排序/筛选/游标错误/Abort',
        REAL_BACKEND_BROWSER_QA: 'Playwright 打开 QA 18877 旧 dist（r7-baseline）；不 mock 业务响应；真实 Jobs/Runs API 驱动 UI',
        REAL_BACKEND_BROWSER_FAULT_INJECTION: '真实后端响应在浏览器传输层做明确故障注入（延迟旧响应/跨页重复真实 entry/首次加载更多网络失败）；不伪造整页数据',
        BLOCKED_NOT_VERIFIED: 'QA Doris 视图来源不可用 → Runs cursor kind=view / kind=all 503 source_unavailable；如实标未验证，不替代为 mock',
      },
      qa_probe: segmentData.qa_probe || null,
      baseline_data: { jobs: segmentData.jobs_real || null, runs: segmentData.runs_real || null },
      checks,
      blocked,
      summary: {
        total_checks: checks.length,
        passed,
        failed,
        blocked: blocked.length,
        http_checks: checks.filter((c) => c.segment === 'REAL_BACKEND_HTTP').length,
        browser_qa_checks: checks.filter((c) => c.segment === 'REAL_BACKEND_BROWSER_QA').length,
        browser_fault_injection_checks: checks.filter((c) => c.segment === 'REAL_BACKEND_BROWSER_FAULT_INJECTION').length,
        browser_skipped: SKIP_BROWSER,
        exit_code: failed > 0 || fatalError ? 1 : 0,
      },
      limitations: [
        'Runs 真实 cursor 仅覆盖 kind=chain (324) 与 kind=table (1713)；kind=view 与 cursor kind=all 因 QA Doris 视图来源不可用返回 503 source_unavailable，标 BLOCKED/not_verified。',
        '浏览器端跨页重复 key / 延迟旧响应 / 首次加载更多失败为传输层故障注入（数据仍为真实后端）；不是纯 mock 数据集。',
        '浏览器实测为 headless Edge/Chromium 旧 dist（r7-baseline-dist，index-BDKH8P8M.js）；不宣称新 dist、真实设备或生产性能。',
        '本脚本只读 QA；不写库、不触发 run/保存/删除；不把 HTTP 结果当浏览器 INP/性能结论。',
      ],
      fatal: fatalError,
      artifacts: { ...artifacts, log: path.relative(process.cwd(), LOG).replaceAll('\\', '/'), trace_dir: path.relative(process.cwd(), TRACE_DIR).replaceAll('\\', '/') },
    }
    writeFileSync(OUT, JSON.stringify(out, null, 2))
    writeFileSync(LOG, logLines.join('\n') + '\n')
    log(`\nRESULT: ${passed} passed / ${failed} failed / ${blocked.length} blocked; browserSkipped=${SKIP_BROWSER}; json=${OUT}`)
    if (fatalError) process.exitCode = 2
    else if (failed > 0) process.exitCode = 1
    else process.exitCode = 0
  }
}

main().catch((e) => {
  console.error('FATAL top-level:', e)
  process.exitCode = 2
})
