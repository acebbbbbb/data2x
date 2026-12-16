// DATA2X 第三轮：DRAFT-01 跨标签页草稿并发协调 + DRAFT-02 最后输入持久化边界（真实 Playwright 双 Page / 多 Context）。
//
// 用法（在 data2x 仓库根目录）：
//   node scripts/frontend_draft_concurrency.mjs --base=http://127.0.0.1:18877 \
//     --json=docs/audit/frontend-draft-concurrency-round3-final.json
//
// 覆盖：
// - LOCK-01..11：A 持锁 / B blocked 只读不写 IDB；A 改后 B 旧快照不写回；A 保存 → B stale → 刷新 → 接管；
//   A 强关崩溃 → B 接管并恢复 A 草稿；A 页面冻结（租约过期）→ B 接管、A 恢复后让出；用户 A/B 隔离；
//   弹框模式同规则；反复开关弹框/页面不遗留锁/诊断/计时器；Web Locks 不可用降级 lease-only；两者都不可用 uncoordinated；
//   接管前重新 GET 服务端基线 → 服务端更新先刷新、不静默覆盖。
// - PERSIST-01..05：0/50/100/200/500ms 刷新边界（区分已确认持久化与未持久化 + 真实 beforeunload）；
//   写入事务进行中刷新不误报 persisted；写入连续失败（QuotaExceededError / abort）后恢复；hidden / blur / pagehide 立即 flush；快速连续输入。
// - 每个场景使用独立 browser context（隔离 IndexedDB / Web Locks / BroadcastChannel），临时任务前缀 qa_dcon_<ts>_，finally 清理。
import { loadPlaywright, collectSourceState, sourceReportFields, collectEnvironment, commandInfo } from './lib/audit-meta.mjs'
import path from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=')
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)]
  }),
)
const { pw, version: pwVersion } = loadPlaywright()
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const OUT = path.resolve(args.json || 'docs/audit/frontend-draft-concurrency-round3-final.json')
const sourceStart = collectSourceState({ exclude: [OUT] })
const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}
function eq(a, b, label) {
  if (a !== b) throw new Error(`${label || 'value'}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`)
}
async function check(id, name, fn) {
  if (ONLY && !ONLY.includes(id)) return true
  const t0 = Date.now()
  try {
    const detail = await fn()
    results.push({ id, name, ok: true, detail: detail ?? '', ms: Date.now() - t0 })
    console.log(`PASS ${id} ${name}${detail ? ' — ' + detail : ''}`)
    return true
  } catch (e) {
    const msg = e && e.stack ? String(e.message || e) : String(e)
    results.push({ id, name, ok: false, detail: msg, ms: Date.now() - t0 })
    console.log(`FAIL ${id} ${name}: ${msg}`)
    return false
  }
}
async function poll(fn, { timeout = 8000, interval = 80, label = '条件' } = {}) {
  const start = Date.now()
  let lastErr = null
  while (Date.now() - start < timeout) {
    try {
      const v = await fn()
      if (v) return v
      lastErr = null
    } catch (e) {
      lastErr = e
    }
    await sleep(interval)
  }
  throw new Error(`等待超时（${timeout}ms）：${label}${lastErr ? '；' + String(lastErr.message || lastErr) : ''}`)
}

// ── HTTP API（Node 侧） ───────────────────────────────────────────────────────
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
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${text.slice(0, 240)}`)
  return data
}
const ts = Date.now().toString(36)
const PREFIX = `qa_dcon_${ts}_`
const NAME = (s) => `${PREFIX}${s}`

function toPayload(j, patch = {}) {
  return {
    name: j.name,
    source_conn_id: j.source_conn_id,
    target_conn_id: j.target_conn_id,
    target_db: j.target_db,
    cron: j.cron || '',
    enabled: !!j.enabled,
    parallelism: j.parallelism || 4,
    verify_rows: !!j.verify_rows,
    truncate_before: !!j.truncate_before,
    notify: j.notify || null,
    sla_minutes: j.sla_minutes || 0,
    alert_after_fails: j.alert_after_fails || 3,
    tables: (j.tables || []).map((t) => ({
      ...(t.id != null ? { id: t.id } : {}),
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
    ...patch,
  }
}
const tempJobs = {}
const cleanup = async () => {
  const list = await api('GET', '/api/jobs').catch(() => [])
  const mine = list.filter((j) => String(j.name || '').startsWith(PREFIX) || String(j.name || '').startsWith(`qa_dcon_${ts}_`))
  for (const j of mine) await api('DELETE', `/api/jobs/${j.id}`).catch(() => {})
  const after = await api('GET', '/api/jobs').catch(() => null)
  if (!after) return mine.map((j) => j.id)
  const present = new Set(after.map((j) => j.id))
  return mine.filter((j) => present.has(j.id)).map((j) => j.id)
}

// ── 浏览器 / 页面 ─────────────────────────────────────────────────────────────
const browser = await pw.chromium.launch({
  headless: true,
  executablePath: existsSync(EDGE) ? EDGE : undefined,
  args: ['--disable-gpu', '--force-device-scale-factor=1'],
})
let browserVersion = null
const pageErrors = []
const nativeDialogs = []
const browserDialogs = []
let unloadDecision = 'accept'
let unloadCount = 0
let expectedUnloads = 0

function attachPage(p, label) {
  p.on('pageerror', (e) => pageErrors.push(`${label}: ${String(e && e.message ? e.message : e)}`))
  p.on('dialog', (d) => {
    const type = d.type()
    const decision = type === 'beforeunload' ? unloadDecision : 'dismiss'
    const entry = { page: label, type, message: d.message().slice(0, 160), decision, at: Date.now() }
    browserDialogs.push(entry)
    if (type === 'beforeunload') {
      unloadCount++
      const act = decision === 'dismiss' ? d.dismiss() : d.accept()
      act.catch(() => {})
    } else {
      nativeDialogs.push(`${label} ${type}: ${entry.message}`)
      d.dismiss().catch(() => {})
    }
  })
}

const SHORT_CFG = {
  __D2X_DRAFT_LEASE_TTL_MS__: 1500,
  __D2X_DRAFT_HEARTBEAT_MS__: 400,
  __D2X_DRAFT_LOCK_POLL_MS__: 140,
}
async function newContext(extraCfg = {}, initFn = null) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await ctx.addInitScript((cfg) => {
    try {
      for (const [k, v] of Object.entries(cfg)) window[k] = v
    } catch {
      /* ignore */
    }
  }, { ...SHORT_CFG, ...extraCfg })
  if (initFn) await ctx.addInitScript(initFn)
  return ctx
}
async function newPage(ctx, label) {
  const p = await ctx.newPage()
  attachPage(p, label)
  return p
}

// ── DOM / IndexedDB 辅助 ─────────────────────────────────────────────────────
async function readAttrs(p) {
  return await p.evaluate(() => {
    const el = document.querySelector('[data-job-form][data-mode="dialog"]') || document.querySelector('[data-job-form]')
    if (!el) return null
    const g = (k) => el.getAttribute(k)
    return {
      mode: g('data-mode'),
      state: g('data-draft-state'),
      key: g('data-draft-key'),
      version: g('data-draft-version'),
      persisted: g('data-draft-persisted'),
      savedAt: g('data-draft-saved-at'),
      saveState: g('data-draft-save-state'),
      persistState: g('data-draft-persist-state'),
      revision: Number(g('data-draft-revision') || 0),
      lockState: g('data-draft-lock-state'),
      lockMode: g('data-draft-lock-mode'),
      lockReason: g('data-draft-lock-reason'),
      tabId: g('data-draft-tab-id'),
      dirty: g('data-dirty'),
      bodyDirty: g('data-body-dirty'),
      depsDirty: g('data-deps-dirty'),
      depsState: g('data-deps-state'),
      saving: g('data-saving'),
      formLocked: g('data-form-locked'),
      jobId: g('data-job-id'),
    }
  })
}
async function waitForm(p, mode) {
  await p.waitForSelector(`[data-job-form][data-mode="${mode}"] .jf-card`, { timeout: 30000 })
  await p.waitForFunction(
    (m) => {
      const r = document.querySelector(`[data-job-form][data-mode="${m}"]`)
      if (!r) return false
      const ds = r.getAttribute('data-draft-state')
      const ls = r.getAttribute('data-draft-lock-state') || ''
      return (
        r.getAttribute('data-saving') === '0' &&
        ['loaded', 'error'].includes(r.getAttribute('data-deps-state') || '') &&
        ds !== null &&
        ds !== 'loading' &&
        ['held', 'blocked', 'takeover', 'stale', 'uncoordinated'].includes(ls)
      )
    },
    mode,
    { timeout: 25000 },
  )
  await sleep(80)
}
async function openJobPageOn(p, id) {
  await p.goto(`${BASE}/jobs/${id}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await p.waitForSelector('main.view', { timeout: 20000 })
  await waitForm(p, 'page')
}
async function gotoJobsSearch(p, term) {
  await p.goto(`${BASE}/jobs?q=${encodeURIComponent(term)}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await p.waitForSelector('.jobs-filter', { timeout: 15000 })
  await p.waitForFunction(
    () => {
      const m = document.querySelector('main')
      return !!m && !(m.innerText || '').includes('正在读取任务…')
    },
    null,
    { timeout: 45000 },
  )
  await sleep(150)
}
async function openEditDialog(p, job) {
  await gotoJobsSearch(p, job.name)
  const row = p.locator('.jr').filter({ has: p.locator('.jr-title', { hasText: job.name }) }).first()
  await row.waitFor({ timeout: 15000 })
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  await waitForm(p, 'dialog')
}
function nameInput(p) {
  return p.locator('[data-job-form] input[placeholder*="VBAK"]').first()
}
async function fillName(p, value) {
  const inp = nameInput(p)
  await inp.waitFor({ timeout: 8000 })
  await inp.click()
  await inp.fill(value)
  await poll(async () => (await readAttrs(p))?.dirty === '1', { label: '表单进入 dirty' })
}
/** 程序化修改输入（绕过 disabled），用于验证 blocked 标签页即使表单被改动也不写 IDB。 */
async function mutateNameProgrammatic(p, value) {
  await p.evaluate((v) => {
    const el = document.querySelector('[data-job-form] input[placeholder*="VBAK"]')
    if (!(el instanceof HTMLInputElement)) throw new Error('name input not found')
    el.value = v
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, value)
}
async function waitLock(p, states, timeout = 8000) {
  const want = Array.isArray(states) ? states : [states]
  await poll(async () => {
    const a = await readAttrs(p)
    return a && want.includes(a.lockState) ? a : null
  }, { timeout, label: `lock-state ∈ ${want.join('|')}` })
  return await readAttrs(p)
}
async function waitPersist(p, state = 'persisted', timeout = 8000) {
  return await poll(async () => {
    const a = await readAttrs(p)
    return a && a.persistState === state ? a : null
  }, { timeout, label: `persist-state=${state}` })
}
async function diag(p) {
  return await p.evaluate(() => {
    const d = window.__D2X_DRAFT_DIAG__
    return d && typeof d.snapshot === 'function' ? d.snapshot() : null
  })
}
async function liveCount(p) {
  return await p.evaluate(() => (typeof window.__D2X_DRAFT_LIVE__ === 'number' ? window.__D2X_DRAFT_LIVE__ : null))
}
async function noticeText(p) {
  const loc = p.locator('[data-draft-lock-notice]')
  if (!(await loc.count())) return ''
  return (await loc.first().innerText()).replace(/\s+/g, ' ')
}
async function clickConfirm(p) {
  const overlay = p.locator('.sf-confirm-overlay')
  await overlay.waitFor({ timeout: 5000 })
  await overlay.locator('.sheet-foot .btn').last().click()
  await p.waitForSelector('.sf-confirm-overlay', { state: 'detached', timeout: 5000 })
}
async function clickTakeover(p, { expectConfirm = false, expectHeld = true } = {}) {
  await p.locator('[data-draft-lock-notice] [data-draft-action="takeover"]').click()
  if (expectConfirm) {
    await clickConfirm(p)
  }
  if (expectHeld) {
    await waitLock(p, 'held', 10000)
    await sleep(150)
    await waitForm(p, (await readAttrs(p))?.mode || 'page')
  }
}
async function clickRefreshServer(p) {
  await p.locator('[data-draft-lock-notice] [data-draft-action="refresh-server"]').click()
  await sleep(350)
}

function openDbForRead(p, fn) {
  return p.evaluate(
    (arg) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('d2x_job_drafts')
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('drafts')) db.createObjectStore('drafts', { keyPath: 'draftKey' })
          if (!db.objectStoreNames.contains('leases')) db.createObjectStore('leases', { keyPath: 'lockKey' })
        }
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const db = req.result
          try {
            const storeName = arg.kind === 'leases' ? 'leases' : 'drafts'
            const g = db.transaction(storeName, 'readonly').objectStore(storeName).get(arg.key)
            g.onsuccess = () => {
              db.close()
              resolve(g.result ?? null)
            }
            g.onerror = () => {
              db.close()
              reject(g.error)
            }
          } catch (e) {
            db.close()
            reject(e)
          }
        }
      }),
    fn,
  )
}
function readRaw(p, key) {
  return openDbForRead(p, { kind: 'drafts', key })
}
function readLease(p, draftKey) {
  return openDbForRead(p, { kind: 'leases', key: `d2x.jobdraft.lock::${draftKey}` })
}
function putRaw(p, record) {
  return p.evaluate(
    (rec) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('d2x_job_drafts')
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('drafts')) db.createObjectStore('drafts', { keyPath: 'draftKey' })
          if (!db.objectStoreNames.contains('leases')) db.createObjectStore('leases', { keyPath: 'lockKey' })
        }
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const db = req.result
          try {
            const tx = db.transaction('drafts', 'readwrite')
            tx.objectStore('drafts').put(rec)
            tx.oncomplete = () => {
              db.close()
              resolve(true)
            }
            tx.onerror = () => {
              db.close()
              reject(tx.error)
            }
            tx.onabort = () => {
              db.close()
              reject(tx.error || new Error('tx aborted'))
            }
          } catch (e) {
            db.close()
            reject(e)
          }
        }
      }),
    record,
  )
}
function bodyNameOf(rec) {
  if (!rec || typeof rec.bodySnapshot !== 'string') return null
  try {
    return JSON.parse(rec.bodySnapshot).name
  } catch {
    return null
  }
}

async function reloadPage(p, { expectDialog, decision = 'accept' }) {
  const before = unloadCount
  if (expectDialog) expectedUnloads++
  unloadDecision = decision
  const nav = p
    .reload({ waitUntil: 'domcontentloaded', timeout: 20000 })
    .then(() => 'ok')
    .catch((e) => 'err:' + String(e && e.message ? e.message : e).split('\n')[0])
  if (expectDialog) {
    const seen = await poll(async () => unloadCount > before, { timeout: 6000, interval: 40, label: 'beforeunload 对话框' }).catch(() => false)
    if (!seen) throw new Error('期望 beforeunload 原生确认，但 6000ms 内未出现')
    const r = await Promise.race([nav, sleep(15000).then(() => 'timeout')])
    if (r !== 'ok') throw new Error(`确认 beforeunload 后 reload 未完成：${r}`)
  } else {
    const r = await Promise.race([nav, sleep(15000).then(() => 'timeout')])
    if (r !== 'ok') throw new Error(`reload 未完成：${r}`)
    if (unloadCount > before) throw new Error('未修改状态下刷新却触发了 beforeunload')
  }
  await p.waitForSelector('main.view', { timeout: 20000 })
  await sleep(200)
}

async function closeDialog(p, { expectConfirm }) {
  await p.locator('.jd-btns button.btn-ghost').first().click()
  if (expectConfirm) {
    await clickConfirm(p)
  }
  await p.waitForSelector('.jm', { state: 'detached', timeout: 8000 })
  await sleep(150)
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
let leftover = []
try {
  const mkBody = (name) => ({
    name,
    source_conn_id: 1,
    target_conn_id: 3,
    target_db: 'warehouses',
    cron: '',
    enabled: false,
    parallelism: 4,
    verify_rows: true,
    truncate_before: false,
    notify: null,
    sla_minutes: 0,
    alert_after_fails: 3,
    tables: [
      {
        source_schema: 'SAPDATA',
        source_table: 'T_0001',
        target_table: 'T_0001',
        columns: [],
        all_columns: true,
        create_table: true,
        where_condition: null,
        load_mode: 'full',
        slice_column: null,
        slice_days: 2,
        delete_before: true,
        link_table: null,
        link_col: null,
        link_self: null,
        extra_cols: [],
      },
    ],
  })
  for (const s of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K']) {
    tempJobs[s] = await api('POST', '/api/jobs', mkBody(NAME(s)))
  }
  const A = tempJobs.A
  const B = tempJobs.B
  const C = tempJobs.C
  const D = tempJobs.D
  const E = tempJobs.E
  const F = tempJobs.F
  const G = tempJobs.G
  const H = tempJobs.H
  const I = tempJobs.I
  const J = tempJobs.J
  const K = tempJobs.K
  console.log('temp jobs:', Object.fromEntries(Object.entries(tempJobs).map(([k, j]) => [k, j.id])))

  // =========================================================================
  // LOCK-01 / LOCK-02 / LOCK-03：A 持锁 → B 只读不写 → A 保存 → B stale → 刷新 → 接管
  // =========================================================================
  let ctxA = null
  let pA = null
  let pB = null
  await check('LOCK-01', 'A 获得 Web Lock+租约（held）；B 打开同任务 blocked 只读不写 IDB；A 草稿 writer/revision/name 保持', async () => {
    ctxA = await newContext()
    pA = await newPage(ctxA, 'lock01-A')
    pB = await newPage(ctxA, 'lock01-B')
    await openJobPageOn(pA, A.id)
    let a = await waitLock(pA, 'held')
    eq(a.lockMode, 'weblocks+lease', 'A lockMode')
    assert(a.tabId && a.tabId.length > 10, 'A 有随机 tabId')
    await fillName(pA, `${PREFIX}A_draft_1`)
    a = await waitPersist(pA, 'persisted')
    assert(a.revision >= 1, 'A 草稿 revision>=1')
    await waitLock(pA, 'held')
    const leaseA = await readLease(pA, a.key)
    assert(leaseA && leaseA.ownerTabId === a.tabId, '租约 owner = A tabId')
    const rawA = await readRaw(pA, a.key)
    assert(rawA && rawA.writerTabId === a.tabId && rawA.revision === a.revision, 'IDB writer/revision = A')
    eq(bodyNameOf(rawA), `${PREFIX}A_draft_1`, 'IDB 草稿名 = A')

    await openJobPageOn(pB, B.id === A.id ? A.id : A.id)
    let b = await waitLock(pB, 'blocked')
    eq(b.lockMode, 'weblocks+lease', 'B lockMode')
    eq(b.formLocked, '1', 'B 表单只读锁定')
    eq(b.persisted, '0', 'B 无本地草稿')
    const txt = await noticeText(pB)
    assert(txt.includes('此任务已在其他标签页编辑'), `B 占用提示=${txt.slice(0, 120)}`)
    assert(txt.includes('接管编辑') && txt.includes('刷新服务端版本') && txt.includes('关闭'), 'B 有接管/刷新/关闭操作')
    assert((await noticeText(pB)).includes('只读'), 'B 提示只读')
    // B 程序化尝试输入（即使绕过 disabled）也不能写 IDB
    await mutateNameProgrammatic(pB, `${PREFIX}B_should_not_write`)
    await sleep(700)
    const rawAfterB = await readRaw(pA, a.key)
    eq(bodyNameOf(rawAfterB), `${PREFIX}A_draft_1`, 'B 尝试输入后 IDB body 仍是 A 值')
    eq(rawAfterB.writerTabId, a.tabId, 'IDB writer 仍为 A')
    eq(rawAfterB.revision, rawA.revision, 'B 未写 IDB（revision 不变）')
    const b2 = await readAttrs(pB)
    eq(b2.persistState, 'clean', 'B 未标记 persisted/dirty')
    assert(b2.dirty === '1', 'B 表单被程序化改动（用于证明即便 dirty 也不写）')
    return `A held(tab=${a.tabId.slice(0, 18)}… rev=${a.revision})；B blocked/只读；B 程序化输入 700ms 后 IDB 仍 writer=A/rev=${rawA.revision}/name=${bodyNameOf(rawAfterB)}`
  })

  await check('LOCK-02', 'A 连续修改（revision 递增、最新值）；B 旧快照不写回；A 保存成功广播 → B 进入 stale 需刷新，不写旧草稿', async () => {
    assert(pA && pB && ctxA, '依赖 LOCK-01 页面')
    await fillName(pA, `${PREFIX}A_draft_2`)
    let a = await waitPersist(pA, 'persisted')
    await poll(async () => (await readAttrs(pA))?.revision > 1, { label: 'A revision 递增' })
    a = await readAttrs(pA)
    const rawA = await readRaw(pA, a.key)
    eq(bodyNameOf(rawA), `${PREFIX}A_draft_2`, 'IDB 最新值 = A_draft_2')
    assert(rawA.revision > 1, 'A revision > 1')
    // B 仍持旧值（程序化改了 B_should_not_write）；等待后不写旧快照
    await sleep(500)
    const rawStillA = await readRaw(pA, a.key)
    eq(bodyNameOf(rawStillA), `${PREFIX}A_draft_2`, 'B 等待后 IDB 仍为 A 最新值')
    eq(rawStillA.writerTabId, a.tabId, 'writer 仍 A')
    // A 完整保存（单页模式：保存成功会清草稿并跳转 /jobs）
    await pA.locator('.jf--page [data-action="save"]').click()
    await pA.waitForURL(/\/jobs(\?|$)/, { timeout: 20000 })
    await sleep(200)
    const srv = await api('GET', `/api/jobs/${A.id}`)
    eq(srv.name, `${PREFIX}A_draft_2`, '服务端已保存 A 最新名称')
    const rawDeleted = await readRaw(pB, a.key)
    eq(rawDeleted, null, 'A 完整保存后本地草稿已删除')
    let b = await waitLock(pB, 'stale', 8000)
    assert(b.lockReason === 'external-saved', `B stale reason=${b.lockReason}`)
    const txt = await noticeText(pB)
    assert(txt.includes('其他标签页已保存'), `B stale 提示=${txt.slice(0, 120)}`)
    assert(txt.includes('刷新服务端版本'), 'B 可刷新服务端版本')
    eq(b.formLocked, '1', 'B stale 只读')
    // B 再尝试程序化输入/等待：不得写回旧草稿或服务器
    await mutateNameProgrammatic(pB, `${PREFIX}B_stale_old`)
    await sleep(700)
    eq(await readRaw(pB, a.key), null, 'B stale 后仍不写 IDB')
    eq((await api('GET', `/api/jobs/${A.id}`)).name, `${PREFIX}A_draft_2`, 'B 未覆盖服务器')
    // B 刷新服务端版本：重新拉取 Job/依赖、更新基线；不自动覆盖
    await clickRefreshServer(pB)
    await poll(async () => (await nameInput(pB).inputValue()) === `${PREFIX}A_draft_2`, { timeout: 15000, label: 'B 刷新后表单=服务端最新值' })
    let b2 = await poll(async () => {
      const r = await readAttrs(pB)
      return r && r.lockState === 'takeover' ? r : null
    }, { timeout: 8000, label: 'B 刷新后 takeover' })
    eq(b2.state, 'none', 'B 刷新后不自动套用旧草稿')
    eq(b2.persisted, '0', 'B 仍无本地草稿')
    eq(await readRaw(pB, a.key), null, '刷新后仍无草稿')
    // B 明确接管（服务端基线一致）→ 可继续编辑
    await clickTakeover(pB)
    await fillName(pB, `${PREFIX}B_after_refresh`)
    await waitPersist(pB, 'persisted')
    const b3 = await readAttrs(pB)
    const rawB = await readRaw(pB, a.key)
    assert(rawB && rawB.writerTabId === b3.tabId && bodyNameOf(rawB) === `${PREFIX}B_after_refresh`, 'B 接管后 IDB writer=B 且内容正确')
    eq(rawB.baseServerVersion, b3.version, 'B 草稿基线 = 当前服务端版本')
    return `A 保存→服务端=A_draft_2/草稿删除；B stale(reason=external-saved) 不写 IDB/不覆盖服务端；B refresh→表单最新值+takeover→接管 held→写入 writer=B rev=${rawB.revision}`
  })

  async function disposeMainCtx() {
    if (ctxA) {
      await ctxA.close().catch(() => {})
      ctxA = null
      pA = null
      pB = null
    }
  }

  // =========================================================================
  // LOCK-04：A 崩溃/强关 → B 接管并恢复 A 草稿
  // =========================================================================
  await check('LOCK-04', 'A 强关（page.close，Web Lock 自动释放）→ B 从 blocked 进入 takeover；接管后恢复 A 草稿并继续写入 writer=B', async () => {
    await disposeMainCtx()
    const ctx = await newContext()
    const pa = await newPage(ctx, 'lock04-A')
    const pb = await newPage(ctx, 'lock04-B')
    try {
      await openJobPageOn(pa, C.id)
      await waitLock(pa, 'held')
      await fillName(pa, `${PREFIX}C_A_crash_draft`)
      const a = await waitPersist(pa, 'persisted')
      const recA = await readRaw(pa, a.key)
      assert(recA && recA.writerTabId === a.tabId, 'A 草稿已写')
      await openJobPageOn(pb, C.id)
      let b = await waitLock(pb, 'blocked')
      eq(b.formLocked, '1', 'B blocked 只读')
      // 强关 A
      await pa.close()
      await waitLock(pb, 'takeover', 8000)
      const b2 = await readAttrs(pb)
      assert(b2.lockReason === 'released' || b2.lockReason === 'lease-expired' || b2.lockReason === 'expired', `B takeover reason=${b2.lockReason}`)
      assert((await noticeText(pb)).includes('可以接管编辑'), 'B 显示可接管提示')
      await clickTakeover(pb)
      await poll(async () => (await readAttrs(pb))?.state === 'available', { timeout: 8000, label: 'B 接管后读取到 A 草稿 available' })
      await pb.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
      await poll(async () => (await readAttrs(pb))?.state === 'restored', { timeout: 5000, label: 'B 恢复 A 草稿' })
      eq(await nameInput(pb).inputValue(), `${PREFIX}C_A_crash_draft`, 'B 恢复出 A 未保存草稿')
      await fillName(pb, `${PREFIX}C_B_continued`)
      const b3 = await waitPersist(pb, 'persisted')
      assert(b3.revision > recA.revision, `B revision=${b3.revision} > A rev=${recA.revision}`)
      const recB = await readRaw(pb, b3.key)
      assert(recB.writerTabId === b3.tabId && bodyNameOf(recB) === `${PREFIX}C_B_continued`, 'IDB writer=B 且 body=B_continued')
      eq((await api('GET', `/api/jobs/${C.id}`)).name, C.name, '服务端仍为原值（未静默保存）')
      return `A 写草稿 rev=${recA.revision}→close；B blocked→takeover→restore→改名→persisted rev=${b3.revision}, writer=B；服务端未变`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // LOCK-05：A 页面冻结（Web Lock 仍被占但租约过期）→ B 接管；A 恢复后让出
  // =========================================================================
  await check('LOCK-05', 'A 页面冻结（主线程忙等 > TTL，Web Lock 仍被占）→ B 租约过期进入 takeover 并写入；A 恢复后自动让出为 blocked 且不再写', async () => {
    const ctx = await newContext({ __D2X_DRAFT_LEASE_TTL_MS__: 1200, __D2X_DRAFT_HEARTBEAT_MS__: 300, __D2X_DRAFT_LOCK_POLL_MS__: 120 })
    const pa = await newPage(ctx, 'lock05-A')
    const pb = await newPage(ctx, 'lock05-B')
    try {
      await openJobPageOn(pa, D.id)
      await waitLock(pa, 'held')
      await fillName(pa, `${PREFIX}D_A_before_freeze`)
      const a = await waitPersist(pa, 'persisted')
      await openJobPageOn(pb, D.id)
      await waitLock(pb, 'blocked')
      // A 主线程忙等 5s（超过 TTL 1200ms，心跳无法执行；Web Lock 仍被 A 持有）。
      // 冻结窗口需覆盖 B 的 takeover + 一次 GET /api/jobs + 接管写入，避免 A 在 B 接管前恢复续约。
      const freeze = pa.evaluate(() => {
        const end = performance.now() + 5000
        while (performance.now() < end) {
          /* busy wait */
        }
        return true
      })
      freeze.catch(() => {})
      await waitLock(pb, 'takeover', 6000)
      const bTake = await readAttrs(pb)
      assert(bTake.lockReason === 'lease-expired' || bTake.lockReason === 'expired', `B takeover reason=${bTake.lockReason}`)
      await clickTakeover(pb)
      const bHeld = await readAttrs(pb)
      eq(bHeld.lockState, 'held', 'B 接管后 held')
      eq(bHeld.lockMode, 'lease-only', 'A 仍持 Web Lock → B 以租约写入（lease-only）')
      await fillName(pb, `${PREFIX}D_B_after_freeze`)
      const bP = await waitPersist(pb, 'persisted')
      await freeze
      // A 恢复：心跳发现租约 owner/fence 变化 → 让出写入权（blocked），不得再写
      await waitLock(pa, 'blocked', 8000)
      eq((await readAttrs(pa)).formLocked, '1', 'A 恢复后只读锁定')
      await sleep(500)
      const raw = await readRaw(pb, bP.key)
      assert(raw.writerTabId === bHeld.tabId && bodyNameOf(raw) === `${PREFIX}D_B_after_freeze`, 'IDB 保持 B 写入内容')
      const recA = await readRaw(pa, a.key)
      eq(bodyNameOf(recA), `${PREFIX}D_B_after_freeze`, 'A 恢复后未覆盖 B 草稿')
      return `A 冻结 5s（TTL 1.2s）→B takeover(reason=${bTake.lockReason})→held mode=${bHeld.lockMode}→写 rev=${bP.revision}；A 恢复后 blocked/只读，IDB 保持 B 值`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // LOCK-06：用户 A/B 隔离
  // =========================================================================
  await check('LOCK-06', '用户 A 与用户 B（/api/auth/me mock）同浏览器同任务：草稿 key/租约/BroadcastChannel 隔离，各自 held、互不阻塞', async () => {
    const ctx = await newContext()
    const pa = await newPage(ctx, 'lock06-userA')
    const pb = await newPage(ctx, 'lock06-userB')
    try {
      let user = { id: 9201, username: 'qa_dcon_user_a', role: 'admin' }
      await pa.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: true, user }) }))
      let userB = { id: 9202, username: 'qa_dcon_user_b', role: 'admin' }
      await pb.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: true, user: userB }) }))
      await openJobPageOn(pa, E.id)
      await waitLock(pa, 'held')
      await openJobPageOn(pb, E.id)
      await waitLock(pb, 'held') // 不同 userScope → 不应 blocked
      const a = await readAttrs(pa)
      const b = await readAttrs(pb)
      assert(a.key.includes('user%3A9201') && b.key.includes('user%3A9202'), `key 隔离 A=${a.key} B=${b.key}`)
      assert(a.key !== b.key && a.tabId !== b.tabId, 'key/tabId 不同')
      await fillName(pa, `${PREFIX}E_userA_draft`)
      await waitPersist(pa, 'persisted')
      await fillName(pb, `${PREFIX}E_userB_draft`)
      await waitPersist(pb, 'persisted')
      const rawA = await readRaw(pa, a.key)
      const rawB = await readRaw(pb, b.key)
      eq(bodyNameOf(rawA), `${PREFIX}E_userA_draft`, 'user A 草稿')
      eq(bodyNameOf(rawB), `${PREFIX}E_userB_draft`, 'user B 草稿')
      assert(rawA.writerTabId === a.tabId && rawB.writerTabId === b.tabId, 'writer 各自')
      const leaseA = await readLease(pa, a.key)
      const leaseB = await readLease(pb, b.key)
      assert(leaseA && leaseB && leaseA.ownerTabId === a.tabId && leaseB.ownerTabId === b.tabId && leaseA.lockKey !== leaseB.lockKey, '租约隔离')
      // 关闭 A 不影响 B
      await pa.close()
      await sleep(500)
      eq((await readAttrs(pb)).lockState, 'held', 'A 关闭后 B 仍 held')
      await fillName(pb, `${PREFIX}E_userB_draft2`)
      await waitPersist(pb, 'persisted')
      eq(bodyNameOf(await readRaw(pb, b.key)), `${PREFIX}E_userB_draft2`, 'B 继续写入正常')
      return `A key(…${a.key.slice(-24)}) / B key(…${b.key.slice(-24)}) 各自 held；两份草稿/租约独立；A 关闭后 B 仍 held 可写`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // LOCK-07：弹框模式同规则
  // =========================================================================
  await check('LOCK-07', '弹框模式同规则：A 弹框 held；B 弹框 blocked 不写；A 保存关闭 → B stale → 刷新 → 接管 → 写入', async () => {
    const ctx = await newContext()
    const pa = await newPage(ctx, 'lock07-A')
    const pb = await newPage(ctx, 'lock07-B')
    try {
      await openEditDialog(pa, F)
      await waitLock(pa, 'held')
      await fillName(pa, `${PREFIX}F_dialog_A`)
      const a = await waitPersist(pa, 'persisted')
      await openEditDialog(pb, F)
      let b = await waitLock(pb, 'blocked')
      eq(b.mode, 'dialog', 'B 弹框模式')
      eq(b.formLocked, '1', 'B 弹框只读')
      assert((await noticeText(pb)).includes('此任务已在其他标签页编辑'), 'B 弹框占用提示')
      await mutateNameProgrammatic(pb, `${PREFIX}F_dialog_B_old`)
      await sleep(700)
      eq(bodyNameOf(await readRaw(pa, a.key)), `${PREFIX}F_dialog_A`, 'B 弹框程序化输入不写 IDB')
      // A 保存（弹框成功会关闭）
      await pa.locator('.jd-btns .btn', { hasText: '保存修改' }).click()
      await pa.waitForSelector('.jm', { state: 'detached', timeout: 15000 })
      await sleep(250)
      eq((await api('GET', `/api/jobs/${F.id}`)).name, `${PREFIX}F_dialog_A`, '弹框 A 保存成功')
      eq(await readRaw(pb, a.key), null, '草稿清理')
      await waitLock(pb, 'stale', 8000)
      assert((await noticeText(pb)).includes('其他标签页已保存'), 'B 弹框 stale 提示')
      await mutateNameProgrammatic(pb, `${PREFIX}F_dialog_stale_old`)
      await sleep(600)
      eq(await readRaw(pb, a.key), null, 'B stale 不写草稿')
      eq((await api('GET', `/api/jobs/${F.id}`)).name, `${PREFIX}F_dialog_A`, 'B stale 不覆盖服务器')
      // 刷新（弹框内 re-init）→ takeover → 接管（同规则）
      await clickRefreshServer(pb)
      await poll(async () => (await nameInput(pb).inputValue()) === `${PREFIX}F_dialog_A`, { timeout: 15000, label: 'B 弹框刷新后表单=最新服务端值' })
      await poll(async () => (await readAttrs(pb))?.lockState === 'takeover', { timeout: 8000, label: 'B 弹框 takeover' })
      await clickTakeover(pb)
      await fillName(pb, `${PREFIX}F_dialog_B_new`)
      const bP = await waitPersist(pb, 'persisted')
      const rec = await readRaw(pb, bP.key)
      assert(rec && rec.writerTabId === bP.tabId && bodyNameOf(rec) === `${PREFIX}F_dialog_B_new`, 'B 弹框接管后写入正确')
      return `弹框 A held→B blocked 只读不写；A 保存→B stale→不写/不覆盖→refresh→takeover→接管 held→writer=B rev=${rec.revision}`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // LOCK-08：反复开关弹框/页面不遗留锁、监听器、定时器
  // =========================================================================
  await check('LOCK-08', '反复打开/关闭弹框 4 轮 + 页面 2 轮：每轮后无残留租约/诊断/活跃协调器，之后仍可编辑写入', async () => {
    const ctx = await newContext()
    const p = await newPage(ctx, 'lock08')
    try {
      for (let i = 0; i < 4; i++) {
        await openEditDialog(p, G)
        const a = await waitLock(p, 'held')
        const key = a.key
        await fillName(p, `${PREFIX}G_cycle_${i}`)
        await waitPersist(p, 'persisted')
        await closeDialog(p, { expectConfirm: true })
        await poll(async () => (await readAttrs(p)) === null, { timeout: 5000, label: `第 ${i + 1} 轮弹框关闭` })
        await sleep(200)
        const raw = await readRaw(p, key)
        eq(raw, null, `第 ${i + 1} 轮关闭后草稿已删除`)
        const lease = await readLease(p, key)
        eq(lease, null, `第 ${i + 1} 轮关闭后租约已释放（无残留锁）`)
        eq(await liveCount(p), 0, `第 ${i + 1} 轮关闭后 liveCoordinators=0`)
        eq(await diag(p), null, `第 ${i + 1} 轮关闭后诊断对象已移除`)
      }
      // 页面模式 2 轮：进入 → held → 无修改返回列表（clean）→ 租约释放/诊断无残留
      for (let i = 0; i < 2; i++) {
        await openJobPageOn(p, G.id)
        const a = await waitLock(p, 'held')
        eq(await liveCount(p), 1, `页面第 ${i + 1} 轮 liveCoordinators=1`)
        await p.locator('.jf-back').click()
        await p.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
        await poll(async () => (await diag(p)) === null, { timeout: 5000, label: '页面卸载后诊断移除' })
        await sleep(250)
        eq(await readLease(p, a.key), null, `页面第 ${i + 1} 轮离开后租约释放`)
        eq(await liveCount(p), 0, `页面第 ${i + 1} 轮离开后 liveCoordinators=0`)
      }
      // 再开一次确认仍可编辑/持久化（无遗留锁/监听器阻断）
      await openJobPageOn(p, G.id)
      await waitLock(p, 'held')
      await fillName(p, `${PREFIX}G_final_ok`)
      const fin = await waitPersist(p, 'persisted')
      assert(fin.revision >= 1 && bodyNameOf(await readRaw(p, fin.key)) === `${PREFIX}G_final_ok`, '多轮后仍可编辑并持久化')
      return '弹框 4 轮 + 页面 2 轮：每轮 lease=null、live=0、diag=null；最终重新打开仍 held 并可写入 persisted'
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // LOCK-09：Web Locks 不可用 → lease-only 降级仍互斥
  // =========================================================================
  await check('LOCK-09', '注入 navigator.locks 不可用：降级为本机租约（lease-only，明确提示）；B 仍 blocked 不覆盖；A 关闭后租约过期 B 可接管写入', async () => {
    const ctx = await newContext({}, () => {
      try {
        Object.defineProperty(Navigator.prototype, 'locks', { configurable: true, get: () => undefined })
      } catch {
        try {
          Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
        } catch {
          /* ignore */
        }
      }
    })
    const pa = await newPage(ctx, 'lock09-A')
    const pb = await newPage(ctx, 'lock09-B')
    try {
      await openJobPageOn(pa, H.id)
      let a = await waitLock(pa, 'held')
      eq(a.lockMode, 'lease-only', 'A 降级 lease-only')
      console.log('  [LOCK-09] A lockMode=' + a.lockMode)
      const coordA = await pa.locator('[data-draft-lock-coordination-note]').first().innerText().catch(() => '')
      assert(coordA.includes('Web Locks') || coordA.includes('租约'), `降级提示=${coordA.slice(0, 100)}`)
      await fillName(pa, `${PREFIX}H_A_lease_only`)
      await waitPersist(pa, 'persisted')
      await openJobPageOn(pb, H.id)
      let b = await waitLock(pb, 'blocked')
      eq(b.lockMode, 'lease-only', 'B 降级 lease-only')
      const txtB = await noticeText(pb)
      assert(txtB.includes('此任务已在其他标签页编辑') && txtB.includes('Web Locks'), `B 降级占用提示=${txtB.slice(0, 140)}`)
      await mutateNameProgrammatic(pb, `${PREFIX}H_B_no_write`)
      await sleep(600)
      const rawA = await readRaw(pa, a.key)
      assert(bodyNameOf(rawA) === `${PREFIX}H_A_lease_only` && rawA.writerTabId === a.tabId, 'B 不覆盖 A 草稿')
      // 强关 A：无 Web Lock，租约需 TTL 过期后 B 才能接管
      await pa.close()
      await waitLock(pb, 'takeover', 8000)
      const beforeClick = await readAttrs(pb)
      await pb.locator('[data-draft-lock-notice] [data-draft-action="takeover"]').click()
      await sleep(1800)
      if ((await readAttrs(pb))?.lockState !== 'held') {
        throw new Error(
          `B 点击接管后未进入 held：before=${JSON.stringify(beforeClick)} after=${JSON.stringify(await readAttrs(pb))} diag=${JSON.stringify(await diag(pb))} events=${JSON.stringify((await pb.evaluate(() => window.__D2X_DRAFT_EVENTS__ || [])).slice(-14))} notice=${(await noticeText(pb)).slice(0, 220)}`,
        )
      }
      const bHeld = await readAttrs(pb)
      eq(bHeld.lockMode, 'lease-only', 'B 接管后 lease-only')
      if (bHeld.formLocked !== '0') {
        throw new Error(`B 接管后仍只读：attrs=${JSON.stringify(bHeld)} diag=${JSON.stringify(await diag(pb))} notice=${(await noticeText(pb)).slice(0, 160)}`)
      }
      await fillName(pb, `${PREFIX}H_B_after`)
      const bP = await waitPersist(pb, 'persisted')
      assert(bodyNameOf(await readRaw(pb, bP.key)) === `${PREFIX}H_B_after`, 'B 接管写入')
      return `navigator.locks 移除→A lease-only held（提示可见）→B blocked 不写→A 关闭→B 等租约过期 takeover→held→writer=B rev=${bP.revision}`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // LOCK-10：Web Locks + IndexedDB 都不可用 → uncoordinated（只读、明确提示）
  // =========================================================================
  await check('LOCK-10', '注入 navigator.locks 不可用 + IndexedDB 抛错：uncoordinated 明确无法协调提示、表单只读、不写草稿、不崩溃', async () => {
    const ctx = await newContext({}, () => {
      try {
        Object.defineProperty(Navigator.prototype, 'locks', { configurable: true, get: () => undefined })
      } catch {
        /* ignore */
      }
      try {
        IDBFactory.prototype.open = function () {
          throw new DOMException('IndexedDB disabled for QA', 'SecurityError')
        }
      } catch {
        /* ignore */
      }
    })
    const p = await newPage(ctx, 'lock10')
    try {
      await openJobPageOn(p, I.id)
      await poll(async () => (await readAttrs(p))?.lockState === 'uncoordinated', { timeout: 10000, label: 'uncoordinated' })
      const a = await readAttrs(p)
      eq(a.lockMode, 'none', 'lockMode=none')
      eq(a.formLocked, '1', '无法协调时只读锁定')
      eq(a.persisted, '0', '无草稿')
      const txt = await noticeText(p)
      assert(txt.includes('无法协调多标签页编辑'), `提示=${txt.slice(0, 140)}`)
      assert(txt.includes('暂停编辑') && txt.includes('Web Locks') && txt.includes('IndexedDB'), '提示说明原因与只读降级')
      // 输入被禁用（真实 fill 不可用）
      const disabled = await nameInput(p).isDisabled()
      assert(disabled, 'name 输入 disabled')
      await sleep(500)
      eq((await api('GET', `/api/jobs/${I.id}`)).name, I.name, '服务端未被改动')
      return `navigator.locks 无 + IDB 抛错→uncoordinated/只读/无草稿/提示明确：${txt.slice(0, 80)}…`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // LOCK-11：接管前检查服务端基线 → 服务端更新先刷新，不静默覆盖
  // =========================================================================
  await check('LOCK-11', 'A 编辑中外部 API 更新 job → B 点接管：先重新 GET 比较基线，检测更新→刷新服务端并保持未接管；再次确认后才 force 接管，旧草稿进入 conflict 不静默覆盖', async () => {
    const ctx = await newContext()
    const pa = await newPage(ctx, 'lock11-A')
    const pb = await newPage(ctx, 'lock11-B')
    try {
      await openJobPageOn(pa, J.id)
      await waitLock(pa, 'held')
      await fillName(pa, `${PREFIX}J_A_draft_oldbase`)
      const a = await waitPersist(pa, 'persisted')
      const draftBefore = await readRaw(pa, a.key)
      const oldBase = draftBefore.baseServerVersion
      assert(oldBase && oldBase === a.version, 'A 草稿基线=旧服务端版本')
      await openJobPageOn(pb, J.id)
      await waitLock(pb, 'blocked')
      const bOldBase = (await readAttrs(pb)).version
      // 外部 API 更新服务端（A、B 都还持有旧基线）
      const externalName = `${PREFIX}J_EXTERNAL_new`
      await api('PUT', `/api/jobs/${J.id}`, toPayload(await api('GET', `/api/jobs/${J.id}`), { name: externalName }))
      // 第一次点「接管编辑」→ 确认弹框（其他标签页仍活跃）→ 服务端检查发现不一致 → 刷新服务端，不接管
      await pb.locator('[data-draft-lock-notice] [data-draft-action="takeover"]').click()
      await clickConfirm(pb)
      await poll(async () => (await nameInput(pb).inputValue()) === externalName, { timeout: 15000, label: 'B 发现服务端更新后刷新为最新值' })
      await sleep(500)
      let b = await readAttrs(pb)
      assert(b.lockState !== 'held', `服务端更新后 B 不得直接 held（实际 ${b.lockState}）`)
      assert(b.lockState === 'blocked' || b.lockState === 'takeover', `B 保持未接管状态=${b.lockState}`)
      eq(b.version === bOldBase, false, 'B 本地基线已推进')
      // 旧草稿仍在 IDB（A 仍持有），未被 B 覆盖 / 未被刷新删除
      const draftAfterRefresh = await readRaw(pb, a.key)
      assert(draftAfterRefresh && draftAfterRefresh.baseServerVersion === oldBase && bodyNameOf(draftAfterRefresh) === `${PREFIX}J_A_draft_oldbase`, '旧草稿仍在且基线未变')
      eq((await api('GET', `/api/jobs/${J.id}`)).name, externalName, '服务端新值未被静默覆盖')
      // 第二次点「接管编辑」：再次确认 → 这次服务端基线一致 → force 接管成功；旧草稿进入 conflict
      await pb.locator('[data-draft-lock-notice] [data-draft-action="takeover"]').click()
      await clickConfirm(pb)
      await waitLock(pb, 'held', 10000)
      await poll(async () => (await readAttrs(pb))?.state === 'conflict', { timeout: 8000, label: '接管后旧基线草稿进入 conflict' })
      let b2 = await readAttrs(pb)
      eq(b2.formLocked, '0', '接管后表单可编辑')
      eq(await nameInput(pb).inputValue(), externalName, '表单仍为最新服务端值（未静默套用旧草稿）')
      const conflictTxt = (await pb.locator('[data-draft-recovery]').innerText()).replace(/\s+/g, ' ')
      assert(conflictTxt.includes('服务端配置已更新') && conflictTxt.includes('不会自动覆盖服务端'), '冲突条明确说明不静默覆盖')
      eq((await api('GET', `/api/jobs/${J.id}`)).name, externalName, '服务端仍是外部新值')
      // 载入服务端版本（放弃旧草稿）→ 再编辑并持久化，writer=B、基线=最新
      await pb.locator('[data-draft-recovery] [data-draft-action="load-server"]').click()
      await poll(async () => (await readAttrs(pb))?.state === 'none', { timeout: 6000, label: 'load-server 后 none' })
      await sleep(200)
      eq(await readRaw(pb, a.key), null, '旧草稿已清理')
      await fillName(pb, `${PREFIX}J_B_after_conflict`)
      const bP = await waitPersist(pb, 'persisted')
      const recB = await readRaw(pb, bP.key)
      assert(recB && recB.writerTabId === bP.tabId && bodyNameOf(recB) === `${PREFIX}J_B_after_conflict`, 'B 新草稿 writer=B')
      eq(recB.baseServerVersion, bP.version, 'B 草稿基线=最新服务端版本')
      assert(recB.baseServerVersion !== oldBase, '基线已推进（不同于旧基线）')
      return `外部更新=${externalName}；B 首次接管→重新 GET 发现基线变化→刷新服务端/保持 blocked，未写草稿/服务器；二次接管→force held→旧草稿 conflict（服务端仍新值）→load-server→B 写入 writer=B rev=${bP.revision}`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // PERSIST-01：0/50/100/200/500ms 刷新边界（真实 reload + beforeunload）
  // =========================================================================
  await check('PERSIST-01', '最后一次输入后 0/50/100/200/500ms 真实 reload：区分“已确认持久化”与未持久化；未确认路径由 beforeunload 保护，不谎报 persisted', async () => {
    const delays = [0, 50, 100, 200, 500]
    const outcomes = []
    for (const delay of delays) {
      const ctx = await newContext()
      const p = await newPage(ctx, `persist01-${delay}`)
      try {
        await openJobPageOn(p, K.id)
        await waitLock(p, 'held')
        const newName = `${PREFIX}K_${delay}ms_${Date.now().toString(36).slice(-4)}`
        await fillName(p, newName)
        if (delay > 0) await sleep(delay)
        // 在 reload 前同一时刻读取 DOM 状态与 IDB 事实（注意：先读 DOM，再读 IDB；只用于判定是否已确认持久化）
        const pre = await readAttrs(p)
        const preRaw = await readRaw(p, pre.key)
        const preIdbName = bodyNameOf(preRaw)
        const preIdbHasNew = preIdbName === newName
        // 不谎报：UI 声称 persisted 时 IDB 必须确实已有最新值
        if (pre.persistState === 'persisted') {
          assert(preIdbHasNew, `delay=${delay}ms：UI 显示 persisted 但 IDB 仍是 ${preIdbName}`)
        }
        const dialogExpected = pre.dirty === '1'
        const beforeUnload = unloadCount
        await reloadPage(p, { expectDialog: dialogExpected, decision: 'accept' })
        await waitForm(p, 'page')
        const post = await readAttrs(p)
        const postRaw = await readRaw(p, post.key)
        const postName = bodyNameOf(postRaw)
        let outcome
        if (preIdbHasNew || pre.persistState === 'persisted') {
          // 已确认持久化（或 IDB 已提交）：刷新后必须可恢复出新值
          assert(post.state === 'available' || post.state === 'conflict', `delay=${delay}ms：已持久化但刷新后 state=${post.state}`)
          eq(postName, newName, `delay=${delay}ms 刷新后草稿名`)
          eq(await nameInput(p).inputValue(), K.name, '未恢复前输入仍是服务端值')
          await p.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
          await poll(async () => (await readAttrs(p))?.state === 'restored', { timeout: 5000, label: 'restore' })
          eq(await nameInput(p).inputValue(), newName, `delay=${delay}ms 恢复名称`)
          outcome = `confirmed→available→restore(${newName})`
          if (delay === 500) {
            // 恢复后再修改：revision 递增、无旧写覆盖
            const recBefore = await readRaw(p, post.key)
            await fillName(p, `${newName}_after_restore`)
            const after = await poll(async () => {
              const r = await readAttrs(p)
              const rr = await readRaw(p, r.key)
              return r.persistState === 'persisted' && bodyNameOf(rr) === `${newName}_after_restore` ? { r, rr } : null
            }, { timeout: 6000, label: '恢复后再修改 persisted' })
            assert(after.rr.revision > recBefore.revision, `恢复后再修改 revision 递增 ${recBefore.revision}→${after.rr.revision}`)
            eq(after.rr.writerTabId, after.r.tabId, '恢复后再修改 writer=本页')
            outcome += `；恢复后再修改→persisted rev=${after.rr.revision}`
          }
        } else {
          // 未确认持久化：刷新后可能 (a) pagehide flush 落盘 → 恢复出新值；或 (b) 未落盘 → 无草稿、服务端值；两者都不允许“旧草稿/谎报”
          if (post.state === 'available' || post.state === 'conflict') {
            eq(postName, newName, `delay=${delay}ms：未确认但 pagehide flush 落盘→草稿必为新值`)
            await p.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
            await poll(async () => (await readAttrs(p))?.state === 'none', { timeout: 5000, label: 'discard' })
            outcome = `unconfirmed→pagehide-flush→available(${newName})→discard`
          } else {
            eq(post.state, 'none', `delay=${delay}ms：未落盘刷新后应无草稿（state=${post.state}）`)
            eq(postName, null, '无草稿记录')
            eq(await nameInput(p).inputValue(), K.name, '未落盘刷新后回到服务端值')
            outcome = 'unconfirmed→not-persisted→none(server value)'
          }
          assert(dialogExpected && unloadCount > beforeUnload, `delay=${delay}ms：未持久化时 beforeunload 必须仍保护`)
        }
        outcomes.push(`${delay}ms: pre=${pre.persistState}/idbNew=${preIdbHasNew}→${outcome}`)
      } finally {
        await ctx.close().catch(() => {})
      }
    }
    return outcomes.join(' | ')
  })

  // =========================================================================
  // PERSIST-02：写入事务进行中（模拟慢 open）刷新 → 不误报 persisted
  // =========================================================================
  await check('PERSIST-02', '写入事务进行中（注入 open 延迟 2s，状态 saving-local）时 IDB 仍是旧值；此时 reload：不得显示 persisted，结果只能无草稿或 pagehide flush 落盘的新值', async () => {
    const ctx = await newContext(
      {},
      () => {
        try {
          const orig = IDBFactory.prototype.open
          IDBFactory.prototype.open = function (...a) {
            const req = orig.apply(this, a)
            const delay = typeof window.__D2X_TEST_DELAY_OPEN__ === 'number' ? window.__D2X_TEST_DELAY_OPEN__ : 0
            if (!delay) return req
            let h = null
            Object.defineProperty(req, 'onsuccess', {
              configurable: true,
              get() {
                return h
              },
              set(fn) {
                h = function (ev) {
                  setTimeout(() => fn.call(req, ev), delay)
                }
              },
            })
            return req
          }
        } catch {
          /* ignore */
        }
      },
    )
    const p = await newPage(ctx, 'persist02')
    try {
      await openJobPageOn(p, K.id)
      await waitLock(p, 'held')
      const newName = `${PREFIX}K_slow_${Date.now().toString(36).slice(-4)}`
      // 让之后的 DB open（写入事务）延迟 2s
      await p.evaluate(() => {
        window.__D2X_TEST_DELAY_OPEN__ = 2000
      })
      await fillName(p, newName)
      // 等待进入 saving-local（防抖 300ms 后开始写；open 被延迟 2s）
      const saving = await waitPersist(p, 'saving-local', 3000)
      eq(saving.persisted, '0', 'saving-local 时 data-draft-persisted=0')
      assert(saving.persistState !== 'persisted', 'saving-local 不得显示 persisted')
      // 临时把 flag 置 0 读取 IDB（不影响已经排队的延迟 open 回调：其 delay 在 open 时捕获）
      await p.evaluate(() => {
        window.__D2X_TEST_DELAY_OPEN__ = 0
      })
      const midRaw = await readRaw(p, saving.key)
      assert(bodyNameOf(midRaw) !== newName, `saving-local 时 IDB 不应已有新值（实际 ${bodyNameOf(midRaw)}）`)
      // 立即 reload（事务尚未完成）
      const t0 = Date.now()
      await reloadPage(p, { expectDialog: true, decision: 'accept' })
      await waitForm(p, 'page')
      const post = await readAttrs(p)
      assert(post.persistState !== 'persisted' || post.persisted === '0', '刚 reload 后不应谎报旧写入已持久化')
      const postRaw = await readRaw(p, post.key)
      if (post.state === 'available' || post.state === 'conflict') {
        eq(bodyNameOf(postRaw), newName, '若 pagehide flush 落盘则草稿必为新值')
      } else {
        eq(post.state, 'none', `事务中刷新后 state=${post.state}`)
        eq(bodyNameOf(postRaw), null, '事务中刷新后无草稿（未确认写入不保证恢复）')
      }
      return `saving-local 时 IDB 仍旧值（${bodyNameOf(midRaw)}）；reload 耗时 ${Date.now() - t0}ms→state=${post.state}/persist=${post.persistState}/draft=${bodyNameOf(postRaw)}；未谎报 persisted`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // PERSIST-03：写入连续失败（QuotaExceededError + abort）后恢复
  // =========================================================================
  await check('PERSIST-03', '首次写入 QuotaExceededError、第二次事务 abort → 非阻断告警/storage-error、不谎报 persisted、可继续编辑；随后正常写入成功并 UI/IDB 一致', async () => {
    const ctx = await newContext(
      {},
      () => {
        try {
          const orig = IDBObjectStore.prototype.put
          let n = 0
          IDBObjectStore.prototype.put = function (...a) {
            if (this.name === 'drafts') {
              n++
              window.__D2X_TEST_DRAFT_PUTS__ = n
              if (n === 1) throw new DOMException('QA quota exceeded', 'QuotaExceededError')
              if (n === 2) {
                const req = orig.apply(this, a)
                try {
                  this.transaction.abort()
                } catch {
                  /* ignore */
                }
                return req
              }
            }
            return orig.apply(this, a)
          }
        } catch {
          /* ignore */
        }
      },
    )
    const p = await newPage(ctx, 'persist03')
    try {
      await openJobPageOn(p, B.id === A.id ? B.id : H.id)
      await waitLock(p, 'held')
      const key = (await readAttrs(p)).key
      // 第一次写入失败：配额
      await fillName(p, `${PREFIX}H_quota_fail_1`)
      await waitPersist(p, 'storage-error', 6000)
      let a = await readAttrs(p)
      eq(a.persisted, '0', '写入失败 persisted=0')
      eq(a.state, 'unavailable', '失败后 data-draft-state=unavailable')
      const warn1 = p.locator('[data-draft-warning]')
      await warn1.waitFor({ timeout: 4000 })
      const wt1 = (await warn1.innerText()).replace(/\s+/g, ' ')
      assert(wt1.includes('本地草稿暂存不可用') && wt1.includes('配额'), `配额告警=${wt1.slice(0, 120)}`)
      assert(await nameInput(p).isEnabled(), '失败后仍可编辑（非阻断）')
      assert(await p.evaluate(() => document.querySelector('[data-draft-warning]') !== null), '告警可见')
      assert((await readRaw(p, key)) === null, '失败后 IDB 无记录')
      // 第二次写入失败：事务 abort
      await fillName(p, `${PREFIX}H_abort_fail_2`)
      await waitPersist(p, 'storage-error', 6000)
      await poll(async () => (await p.evaluate(() => window.__D2X_TEST_DRAFT_PUTS__)) >= 2, { timeout: 5000, label: '第二次 put 已发生' })
      await sleep(250)
      a = await readAttrs(p)
      eq(a.persisted, '0', 'abort 后仍 persisted=0')
      eq(await readRaw(p, key), null, 'abort 后 IDB 无记录（事务回滚）')
      assert(await p.locator('[data-draft-warning]').isVisible(), '告警仍可见')
      // 第三次：正常写入成功
      await fillName(p, `${PREFIX}H_recovered_3`)
      const ok = await poll(async () => {
        const r = await readAttrs(p)
        const raw = await readRaw(p, r.key)
        return r.persistState === 'persisted' && bodyNameOf(raw) === `${PREFIX}H_recovered_3` ? { r, raw } : null
      }, { timeout: 8000, label: '失败后恢复正常写入' })
      eq(ok.r.persisted, '1', '恢复后 persisted=1')
      eq(ok.r.state, 'none', '恢复后 state=none')
      eq(ok.r.formLocked, '0', '恢复后可编辑')
      eq(ok.raw.writerTabId, ok.r.tabId, 'IDB writer=本页')
      eq(ok.raw.revision, ok.r.revision, 'IDB revision=UI revision')
      eq(await p.locator('[data-draft-warning]').count(), 0, '恢复后失败告警清除')
      return `put#1 QuotaExceededError→storage-error/unavailable/告警含“配额”；put#2 abort→仍 storage-error/无记录；put#3 成功→persisted rev=${ok.raw.revision}, writer=tab, 告警清除`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // PERSIST-04：hidden / blur / pagehide 立即 flush + 快速连续输入
  // =========================================================================
  await check('PERSIST-04', '防抖调到 5s：blur、visibilitychange(hidden)、pagehide 均立即 flush（<1.5s 落盘，不等防抖）；快速连续输入最终值为最新、revision 单调', async () => {
    const ctx = await newContext({ __D2X_DRAFT_DEBOUNCE_MS__: 5000 })
    const p = await newPage(ctx, 'persist04')
    try {
      await openJobPageOn(p, K.id)
      await waitLock(p, 'held')
      const key = (await readAttrs(p)).key
      const t0 = Date.now()
      // 1) blur（focusout）立即 flush
      await fillName(p, `${PREFIX}K_blur_flush`)
      await nameInput(p).blur()
      const a1 = await waitPersist(p, 'persisted', 2500)
      const blurMs = Date.now() - t0
      assert(blurMs < 3000, `blur flush 耗时 ${blurMs}ms（应远小于 5s 防抖）`)
      assert(bodyNameOf(await readRaw(p, key)) === `${PREFIX}K_blur_flush`, 'blur flush 落盘')
      // 2) visibilitychange hidden 立即 flush
      const t1 = Date.now()
      await fillName(p, `${PREFIX}K_hidden_flush`)
      await p.evaluate(() => {
        try {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
        } catch {
          /* ignore */
        }
        document.dispatchEvent(new Event('visibilitychange'))
      })
      const a2 = await waitPersist(p, 'persisted', 2500)
      const hiddenMs = Date.now() - t1
      assert(hiddenMs < 3000, `hidden flush 耗时 ${hiddenMs}ms（应远小于 5s 防抖）`)
      assert(bodyNameOf(await readRaw(p, key)) === `${PREFIX}K_hidden_flush`, 'hidden flush 落盘')
      assert(a2.revision > a1.revision, 'hidden 写入 revision 递增')
      // 3) pagehide 立即 flush
      const t2 = Date.now()
      await fillName(p, `${PREFIX}K_pagehide_flush`)
      await p.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      const a3 = await waitPersist(p, 'persisted', 2500)
      const pagehideMs = Date.now() - t2
      assert(pagehideMs < 3000, `pagehide flush 耗时 ${pagehideMs}ms`)
      assert(bodyNameOf(await readRaw(p, key)) === `${PREFIX}K_pagehide_flush`, 'pagehide flush 落盘')
      // 4) 快速连续输入（不等待防抖）→ blur flush → IDB 为最后一次值，revision 连续递增
      const vals = [`${PREFIX}K_rapid_1`, `${PREFIX}K_rapid_2`, `${PREFIX}K_rapid_3`, `${PREFIX}K_rapid_4`]
      for (const v of vals) {
        await nameInput(p).fill(v)
      }
      await nameInput(p).blur()
      const a4 = await waitPersist(p, 'persisted', 3000)
      await sleep(250)
      const raw4 = await readRaw(p, key)
      eq(bodyNameOf(raw4), vals[vals.length - 1], '快速连续输入后 IDB=最后一次值')
      eq(bodyNameOf(await readRaw(p, key)), vals[vals.length - 1], '等待后旧写未覆盖新值')
      assert(raw4.revision > a3.revision, `revision 继续递增 ${a3.revision}→${raw4.revision}`)
      eq(raw4.writerTabId, a4.tabId, 'writer=本页')
      assert(a4.dirty === '1', '表单仍 dirty（未保存到服务器）')
      return `防抖 5s：blur ${blurMs}ms、hidden ${hiddenMs}ms、pagehide ${pagehideMs}ms 即落盘；4 连输入+blur→IDB 最终=${vals[3]}，rev=${a3.revision}→${raw4.revision}（无旧写覆盖）`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // 收尾：上一场景主 context 清理
  // =========================================================================
  await disposeMainCtx()
} catch (e) {
  console.error('FATAL', e)
  results.push({
    id: 'DCON-E2E-FATAL',
    name: 'E2E 主流程未出现未捕获异常',
    ok: false,
    detail: e && e.stack ? String(e.message || e) : String(e),
    ms: 0,
  })
  await disposeMainCtx().catch(() => {})
} finally {
  try {
    browserVersion = browser.version()
  } catch {
    /* optional */
  }
  try {
    await disposeMainCtx().catch(() => {})
  } catch {
    /* ignore */
  }
  try {
    leftover = await cleanup()
  } catch (e) {
    console.error('cleanup error', e)
    leftover = Object.values(tempJobs).map((j) => j.id)
  }
  try {
    await browser.close()
  } catch {
    /* ignore */
  }
  if (leftover.length) {
    results.push({ id: 'DCON-GLOBAL-CLEANUP', name: 'QA 临时任务清理干净（无残留）', ok: false, detail: `仍残留任务 id: ${leftover.join(', ')}`, ms: 0 })
  }
  if (pageErrors.length) {
    results.push({ id: 'DCON-GLOBAL-PAGEERR', name: '全流程无页面 JS 异常', ok: false, detail: pageErrors.slice(0, 8).join(' | '), ms: 0 })
  }
  if (nativeDialogs.length) {
    results.push({ id: 'DCON-GLOBAL-NATIVE', name: '未触发原生 alert/confirm/prompt（只允许 beforeunload）', ok: false, detail: nativeDialogs.slice(0, 8).join(' | '), ms: 0 })
  }
  if (unloadCount < expectedUnloads) {
    results.push({ id: 'DCON-GLOBAL-UNLOAD', name: 'beforeunload 原生提示次数不少于用例预期', ok: false, detail: `实际 ${unloadCount} 次，预期 ${expectedUnloads} 次`, ms: 0 })
  }
  const sourceEnd = collectSourceState({ exclude: [OUT] })
  const passed = results.filter((r) => r.ok).length
  const failed = results.length - passed
  const exitCode = failed > 0 ? 1 : 0
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(
    OUT,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        audit_schema: 'data2x.frontend-draft-concurrency/v1',
        base: BASE,
        ...sourceReportFields(sourceStart, sourceEnd),
        command: commandInfo(process.argv),
        environment: {
          ...collectEnvironment({ version: pwVersion, module: 'playwright' }),
          browser: { name: 'Microsoft Edge (Playwright Chromium)', executable: EDGE, version: browserVersion },
        },
        total: results.length,
        passed,
        failed,
        exit_code: exitCode,
        results,
        pageErrors,
        browserDialogs,
        nativeDialogs,
        beforeunloadCount: unloadCount,
        expectedBeforeunloadCount: expectedUnloads,
        leftoverIds: leftover,
      },
      null,
      2,
    ),
    'utf8',
  )
  console.log(`\n===== 合计 ${passed}/${results.length} PASS, ${failed} FAIL =====`)
  if (pageErrors.length) console.log('pageErrors:', pageErrors.slice(0, 10))
  if (nativeDialogs.length) console.log('nativeDialogs:', nativeDialogs.slice(0, 10))
  console.log('JSON:', OUT)
  if (failed > 0) process.exitCode = 1
}
