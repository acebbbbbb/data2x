// DATA2X P0 任务编辑「本地草稿自动恢复 / 浏览器刷新保护」端到端验证
// 覆盖：PAGE-UNLOAD-01、DIALOG-UNLOAD-01/02、DRAFT-01..10，以及新建/复制临时作用域（DRAFT-NEW-01/02、DRAFT-COPY-01）。
//
// 用法（在 data2x 仓库根目录）：
//   node scripts/frontend_draft_recovery.mjs --base=http://127.0.0.1:18877 \
//     --json=docs/audit/frontend-draft-recovery-final.json
//
// 说明：
// - 使用独立 browser context（隔离 IndexedDB）；DRAFT-07（IDB 不可用）与 DRAFT-08（切换用户）各用独立 context。
// - 真实触发 `page.reload()` 并监听 `page.on('dialog')`：beforeunload 取消/确认都是真实原生对话框。
// - 所有临时任务由本脚本通过 POST /api/jobs 创建（前缀 qa_draft_<ts>_），不读写种子任务 279 的持久状态；
//   finally 里 DELETE 并重新读取 /api/jobs 核对无残留。
// - 失败 / 清理失败 / 页面 JS 异常 / 非 beforeunload 原生对话框 → 计入失败并 exit_code=1。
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
const OUT = path.resolve(args.json || 'docs/audit/frontend-draft-recovery-final.json')
const sourceStart = collectSourceState({ exclude: [OUT] })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}
function eq(a, b, label) {
  if (a !== b) throw new Error(`${label || 'value'}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`)
}

async function check(id, name, fn) {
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

async function poll(fn, { timeout = 6000, interval = 100, label = '条件' } = {}) {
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

async function pollBool(fn, timeout = 5000, interval = 80) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    try {
      if (await fn()) return true
    } catch {
      /* ignore */
    }
    await sleep(interval)
  }
  return false
}

// ---------------------------------------------------------------------------
// HTTP API（Node 侧用，不经过浏览器 IndexedDB）
// ---------------------------------------------------------------------------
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
const PREFIX = `qa_draft_${ts}_`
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
  const mine = list.filter((j) => String(j.name || '').startsWith(PREFIX))
  for (const j of mine) await api('DELETE', `/api/jobs/${j.id}`).catch(() => {})
  const after = await api('GET', '/api/jobs').catch(() => null)
  if (!after) return mine.map((j) => j.id)
  const present = new Set(after.map((j) => j.id))
  return mine.filter((j) => present.has(j.id)).map((j) => j.id)
}

// ---------------------------------------------------------------------------
// 浏览器 / 页面
// ---------------------------------------------------------------------------
const browser = await pw.chromium.launch({
  headless: true,
  executablePath: existsSync(EDGE) ? EDGE : undefined,
  args: ['--disable-gpu', '--force-device-scale-factor=1'],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
const page = await context.newPage()

const pageErrors = []
const browserDialogs = []
const nativeDialogs = []
const reqLog = []
let unloadDecision = 'accept'
let unloadCount = 0
let expectedUnloads = 0

/** 给任意 page（主 context / DRAFT-07 / DRAFT-08）挂对话框与 JS 异常监听。 */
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
  p.on('request', (r) => {
    if (label !== 'main') return
    try {
      const u = new URL(r.url())
      if (!u.pathname.startsWith('/api/')) return
      reqLog.push({ method: r.method(), path: u.pathname, t: Date.now() })
    } catch {
      /* ignore */
    }
  })
}

attachPage(page, 'main')

function newContextPage(label) {
  return context.newPage().then((p) => {
    attachPage(p, label)
    return p
  })
}
void newContextPage

// ---- DOM helpers（p 参数支持主页面与其他 context 的 page） ------------------
async function readAttrs(p = page) {
  return await p.evaluate(() => {
    const el = document.querySelector('[data-job-form][data-mode="dialog"]') || document.querySelector('[data-job-form]')
    if (!el) return null
    const g = (k) => el.getAttribute(k)
    return {
      mode: g('data-mode'),
      state: g('data-draft-state'),
      key: g('data-draft-key'),
      version: g('data-draft-version'),
      schema: g('data-draft-schema-version'),
      persisted: g('data-draft-persisted'),
      savedAt: g('data-draft-saved-at'),
      saveState: g('data-draft-save-state'),
      dirty: g('data-dirty'),
      bodyDirty: g('data-body-dirty'),
      depsDirty: g('data-deps-dirty'),
      depsState: g('data-deps-state'),
      saving: g('data-saving'),
      depsSaving: g('data-deps-saving'),
      jobId: g('data-job-id'),
    }
  })
}

async function waitForm(p, mode) {
  await p.waitForSelector(`[data-job-form][data-mode="${mode}"] .jf-card`, { timeout: 25000 })
  await p.waitForFunction(
    (m) => {
      const r = document.querySelector(`[data-job-form][data-mode="${m}"]`)
      if (!r) return false
      const ds = r.getAttribute('data-draft-state')
      return (
        r.getAttribute('data-saving') === '0' &&
        ['loaded', 'error'].includes(r.getAttribute('data-deps-state') || '') &&
        ds !== null &&
        ds !== 'loading'
      )
    },
    mode,
    { timeout: 20000 },
  )
  await sleep(80)
}

async function openJobPageOn(p, id) {
  await p.goto(`${BASE}/jobs/${id}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await p.waitForSelector('main.view', { timeout: 20000 })
  await waitForm(p, 'page')
}

async function goJobs(p = page) {
  if (new URL(p.url()).pathname !== '/jobs') {
    await p.goto(`${BASE}/jobs`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  }
  await p.waitForSelector('.jobs-filter', { timeout: 15000 })
  // 任务列表在 /api/jobs 之后还要等 chains/runs/graph/conns 全部落定才结束 loading；
  // QA 并发繁忙时可能要数秒。等“正在读取任务…”消失后再找行，避免误用 15s 固定超时。
  await p.waitForFunction(
    () => {
      const m = document.querySelector('main')
      return !!m && !(m.innerText || '').includes('正在读取任务…')
    },
    null,
    { timeout: 45000 },
  )
  await sleep(120)
}

function jobRow(job, p = page) {
  return p.locator('.jr').filter({ has: p.locator('.jr-title', { hasText: job.name }) }).first()
}

/** 打开带搜索词的 /jobs（任务列表默认每页 8 项，总任务在前；临时任务可能落在第 2 页，用 q 过滤后必在第 1 页）。 */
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
  await sleep(200)
}

async function openEditDialog(job) {
  await gotoJobsSearch(page, job.name)
  const row = jobRow(job)
  await row.waitFor({ timeout: 15000 })
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  await waitForm(page, 'dialog')
}

async function openNewDialog() {
  await goJobs()
  await page.getByRole('button', { name: '新建任务', exact: true }).first().click()
  await waitForm(page, 'dialog')
}

async function openCopyDialog(job) {
  await gotoJobsSearch(page, job.name)
  const row = jobRow(job)
  await row.waitFor({ timeout: 15000 })
  await row.getByRole('button', { name: '复制', exact: true }).click()
  await waitForm(page, 'dialog')
}

async function closeDialogClean(p = page) {
  await p.keyboard.press('Escape')
  await p.waitForSelector('.jm', { state: 'detached', timeout: 5000 })
  await sleep(120)
}

function nameInput(p = page) {
  return p.locator('[data-job-form] input[placeholder*="VBAK"]').first()
}

/** 真实鼠标点击聚焦 + 填入名称（同时形成 Chromium 的 sticky activation，供 beforeunload 使用）。 */
async function fillName(p, value) {
  const inp = nameInput(p)
  await inp.waitFor({ timeout: 8000 })
  await inp.click()
  await inp.fill(value)
  await poll(async () => (await readAttrs(p))?.dirty === '1', { label: '表单进入 dirty' })
}

/** 等一次防抖自动保存落盘（savedAt 相对 prev 变化）。 */
async function waitDraftWrite(p, prevSavedAt) {
  const prev = prevSavedAt || ''
  await poll(
    async () => {
      const a = await readAttrs(p)
      return a && a.persisted === '1' && a.savedAt !== '' && a.savedAt !== prev
    },
    { timeout: 7000, label: '自动保存草稿（防抖 500ms）写入 IndexedDB' },
  )
}

// ---- IndexedDB 直接读写（只在测试里用于校验 / 注入；与 App 使用同一 DB / store / key） ----
function readRaw(p, key) {
  return p.evaluate(
    (k) =>
      new Promise((resolve, reject) => {
        // DB v2：不指定版本，按当前版本打开（含 drafts + leases store）；避免 v1 固定版本触发 VersionError。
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
            const g = db.transaction('drafts', 'readonly').objectStore('drafts').get(k)
            g.onsuccess = () => {
              db.close()
              resolve(g.result)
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
    key,
  )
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

// ---- 真实 reload + 真实 beforeunload 对话框 ---------------------------------
/**
 * p.reload() 触发真实导航；expectDialog=true 时必须有 beforeunload 原生提示，
 * decision='dismiss' 取消（内容保留）/ 'accept' 放行；expectDialog=false 时不得出现提示。
 */
async function reloadPage(p, { expectDialog, decision = 'accept' }) {
  const before = unloadCount
  if (expectDialog) expectedUnloads++
  unloadDecision = decision
  const nav = p
    .reload({ waitUntil: 'domcontentloaded', timeout: 15000 })
    .then(() => 'ok')
    .catch((e) => 'err:' + String(e && e.message ? e.message : e).split('\n')[0])

  if (expectDialog) {
    const seen = await pollBool(() => unloadCount > before, 6000)
    if (!seen) throw new Error('期望出现 beforeunload 原生确认，但 6000ms 内未出现')
    if (decision === 'dismiss') {
      // 取消导航：reload 不会完成（其 Promise 保持 pending，已挂 catch），页面保持原状。
      await sleep(500)
      return { dialogSeen: true, nav: 'dismissed' }
    }
    const r = await Promise.race([nav, sleep(12000).then(() => 'timeout')])
    if (r !== 'ok') throw new Error(`确认 beforeunload 后 reload 未完成：${r}`)
    await p.waitForSelector('main.view', { timeout: 20000 })
    await sleep(200)
    return { dialogSeen: true, nav: r }
  }

  const r = await Promise.race([nav, sleep(12000).then(() => 'timeout')])
  if (r !== 'ok') throw new Error(`reload 未完成：${r}`)
  await p.waitForSelector('main.view', { timeout: 20000 })
  await sleep(350)
  if (unloadCount > before) throw new Error('未修改 / 已清理状态下刷新却触发了 beforeunload 原生提示')
  return { dialogSeen: false, nav: r }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
let leftover = []
let browserVersion = null
try {
  // 建 10 个临时任务（A..J）。全部为初始无依赖的合法任务；DRAFT-02/05 用 A 作为上游候选。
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
  for (const s of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']) {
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
  console.log('temp jobs:', Object.fromEntries(Object.entries(tempJobs).map(([k, j]) => [k, j.id])))

  let draftNameA = ''

  // =========================================================================
  // PAGE-UNLOAD-01：整页模式 dirty → 真实 reload 触发 beforeunload；取消后内容保留
  // =========================================================================
  await check('PAGE-UNLOAD-01', '整页模式修改任务后刷新 → 原生 beforeunload；取消刷新后内容保留', async () => {
    await openJobPageOn(page, A.id)
    const a0 = await readAttrs()
    eq(a0.mode, 'page', '当前为整页模式')
    eq(a0.state, 'none', '初始 data-draft-state=none')
    eq(a0.persisted, '0', '初始无本地草稿')
    draftNameA = `${PREFIX}A_draft_1`
    await fillName(page, draftNameA)
    await waitDraftWrite(page, a0.savedAt)
    const before = unloadCount
    const res = await reloadPage(page, { expectDialog: true, decision: 'dismiss' })
    eq(res.dialogSeen, true, '应捕获 beforeunload 对话框')
    eq(unloadCount - before, 1, '应恰好出现 1 次 beforeunload')
    eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '取消刷新后 URL 不变')
    await sleep(300)
    eq(await nameInput(page).inputValue(), draftNameA, '取消刷新后输入内容保留')
    eq((await readAttrs()).dirty, '1', '取消刷新后仍为 dirty')
    return '真实 page.reload() 触发 beforeunload 1 次；取消后 URL=/jobs/A、输入与 dirty 保留'
  })

  // =========================================================================
  // DRAFT-01：主体字段恢复（承接 PAGE-UNLOAD-01 的页面与草稿）
  // =========================================================================
  await check('DRAFT-01', '编辑主体字段→防抖自动保存→刷新确认离开→出现恢复条→恢复原值且 dirty 正确', async () => {
    const before = await readAttrs()
    eq(before.persisted, '1', '编辑后草稿已自动写入 IndexedDB')
    const rec = await readRaw(page, before.key)
    assert(rec && rec.schemaVersion === 2, 'IDB 中应为 schemaVersion=2 的草稿记录（含 revision / writerTabId）')
    assert(typeof rec.revision === 'number' && rec.revision >= 1, '草稿 revision 从 1 起单调递增')
    assert(typeof rec.writerTabId === 'string' && rec.writerTabId.length > 0, '草稿带随机 writerTabId（非 token）')
    eq(rec.saveState, 'unsaved', '草稿 saveState=unsaved')
    eq(rec.baseServerVersion, before.version, '草稿基线 = 当前服务端版本哈希')
    eq(rec.jobId, A.id, '草稿 jobId=A')
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    const a = await readAttrs()
    eq(a.state, 'available', '刷新后 data-draft-state=available')
    eq(a.dirty, '0', '恢复前表单仍为服务端值（不自动套用草稿）')
    await page.waitForSelector('[data-draft-recovery]', { timeout: 5000 })
    const banner = (await page.locator('[data-draft-recovery]').innerText()).replace(/\s+/g, ' ')
    assert(banner.includes('发现未保存的本地草稿'), `恢复条标题=${banner.slice(0, 80)}`)
    assert(banner.includes('不会上传服务端') && banner.includes('连接密码'), '恢复条应说明仅本机/不含凭证')
    eq(await nameInput(page).inputValue(), A.name, '未点恢复前输入仍是服务端值')
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs()).state === 'restored', { label: '恢复后 state=restored' })
    eq(await nameInput(page).inputValue(), draftNameA, '恢复后输入=草稿值')
    const r = await readAttrs()
    eq(r.dirty, '1', '恢复后 dirty=1')
    eq(r.bodyDirty, '1', '恢复后 bodyDirty=1')
    eq(r.depsDirty, '0', '仅主体改动：depsDirty=0')
    eq(await page.locator('.jf--page .jf-dirty').count(), 1, '“有未保存修改”标记可见')
    const rec2 = await readRaw(page, r.key)
    assert(rec2 && rec2.bodySnapshot.includes('A_draft_1'), '恢复后的草稿仍保留恢复值')
    return '自动保存→刷新（确认离开）→ available（不自动覆盖）→ restore 恢复原值；dirty=1/bodyDirty=1/depsDirty=0'
  })

  // =========================================================================
  // DRAFT-03：放弃草稿后不再提示（承接 DRAFT-01 restored 状态）
  // =========================================================================
  await check('DRAFT-03', '放弃草稿→还原服务端值并删除草稿；重新打开不再出现该草稿', async () => {
    eq((await readAttrs()).state, 'restored', '承接 restored 状态')
    eq(await nameInput(page).inputValue(), draftNameA, '承接恢复值')
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs()).state === 'none', { label: 'restored→放弃后 state=none' })
    let a = await readAttrs()
    eq(a.dirty, '0', '放弃后 dirty=0')
    eq(a.persisted, '0', '放弃后 persisted=0')
    eq(await nameInput(page).inputValue(), A.name, '放弃后还原为服务端任务名')
    await sleep(250)
    eq(await readRaw(page, a.key), undefined, '放弃后 IDB 草稿已删除')
    // 再制造一份草稿并刷新；在 available 状态点“放弃草稿”
    const discardName = `${PREFIX}A_discard_me`
    await fillName(page, discardName)
    await waitDraftWrite(page, a.savedAt)
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    a = await readAttrs()
    eq(a.state, 'available', '刷新后 available')
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs()).state === 'none', { label: 'available→放弃后 state=none' })
    eq(await nameInput(page).inputValue(), A.name, 'available 放弃后输入仍=服务端值')
    eq((await readAttrs()).dirty, '0', 'available 放弃后 clean')
    await sleep(250)
    eq(await readRaw(page, a.key), undefined, 'available 放弃后 IDB 记录删除')
    await reloadPage(page, { expectDialog: false })
    await waitForm(page, 'page')
    const c = await readAttrs()
    eq(c.state, 'none', '重新打开 state=none')
    eq(c.persisted, '0', '重新打开 persisted=0')
    eq(await page.locator('[data-draft-recovery]').count(), 0, '重新打开不出现恢复条')
    eq(await page.locator('[data-draft-conflict]').count(), 0, '无冲突条')
    return 'restored→放弃：还原服务端值、dirty=0、IDB 删除；再次编辑→刷新→available→放弃；重开 state=none 且无恢复条'
  })

  // =========================================================================
  // DIALOG-UNLOAD-01：弹框模式 dirty → 真实 beforeunload；确认离开后重开弹框恢复
  // =========================================================================
  await check('DIALOG-UNLOAD-01', '弹框模式修改任务后刷新 → 原生 beforeunload；确认离开后重开弹框可从草稿恢复', async () => {
    const bJob = await api('GET', `/api/jobs/${B.id}`)
    await openEditDialog(bJob)
    const a0 = await readAttrs()
    eq(a0.mode, 'dialog', '当前为弹框模式')
    eq(a0.state, 'none', '初始无草稿')
    const draftName = `${PREFIX}B_dialog_draft`
    await fillName(page, draftName)
    await waitDraftWrite(page, a0.savedAt)
    const key = (await readAttrs()).key
    assert(key.endsWith(`::job:${B.id}`), `弹框编辑 key=${key}`)
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    await openEditDialog(bJob)
    const b = await readAttrs()
    eq(b.state, 'available', '刷新后重开弹框 available')
    await page.locator('[data-draft-recovery]').waitFor({ timeout: 5000 })
    eq(await nameInput(page).inputValue(), bJob.name, '恢复前为服务端值')
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs()).state === 'restored', { label: '弹框 restore' })
    eq(await nameInput(page).inputValue(), draftName, '弹框恢复草稿名称')
    const r = await readAttrs()
    eq(r.dirty, '1', '恢复后 dirty=1')
    eq(r.mode, 'dialog', '仍在弹框模式')
    eq((await api('GET', `/api/jobs/${B.id}`)).name, bJob.name, '恢复只进表单，服务端未改')
    // 清理：放弃 → 还原服务端值 / 删除草稿；弹框保持打开且 clean（供 DIALOG-UNLOAD-02 使用）
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs()).state === 'none', { label: '弹框 discard' })
    eq(await nameInput(page).inputValue(), bJob.name, '放弃后还原服务端值')
    eq((await readAttrs()).dirty, '0', '放弃后 dirty=0')
    eq(await page.locator('.jm').count(), 1, '放弃草稿不应关闭弹框')
    await sleep(200)
    eq(await readRaw(page, key), undefined, '放弃后草稿删除')
    return '弹框模式真实 beforeunload；确认离开→重开弹框 available→恢复名称（dirty=1）；服务端未改；放弃后还原 clean 且弹框保持打开'
  })

  // =========================================================================
  // DIALOG-UNLOAD-02：弹框模式 clean 刷新不触发提示（承接 01：弹框仍打开、clean）
  // =========================================================================
  await check('DIALOG-UNLOAD-02', '弹框模式未修改（clean）时刷新 → 不触发 beforeunload', async () => {
    eq(await page.locator('.jm').count(), 1, '弹框仍打开')
    const a = await readAttrs()
    eq(a.mode, 'dialog', '当前为弹框模式')
    eq(a.dirty, '0', '刷新前 clean')
    eq(a.state, 'none', '无待恢复草稿')
    const before = unloadCount
    const res = await reloadPage(page, { expectDialog: false })
    eq(res.dialogSeen, false, 'clean 弹框刷新不应有 beforeunload')
    eq(unloadCount, before, 'beforeunload 次数不变')
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    eq(await page.locator('.jm').count(), 0, '刷新后弹框关闭（回到 /jobs）')
    return 'clean 的弹框模式刷新：0 次 beforeunload，正常重载回 /jobs'
  })

  // =========================================================================
  // DRAFT-02：仅依赖配置改动 → 恢复后 depsDirty=1 / bodyDirty=0
  // =========================================================================
  await check('DRAFT-02', '仅修改上游依赖→刷新→恢复依赖且 depsDirty=1 / bodyDirty=0（body/deps 分离）', async () => {
    await openJobPageOn(page, C.id)
    const a0 = await readAttrs()
    eq(a0.state, 'none', '初始无草稿')
    const dep = page.locator(`[data-job-form] [data-upstream-id="${A.id}"]`)
    await dep.scrollIntoViewIfNeeded()
    await dep.check({ force: true })
    await poll(async () => {
      const a = await readAttrs()
      return a.depsDirty === '1' && a.bodyDirty === '0'
    }, { label: '仅依赖 dirty / 主体 clean' })
    await nameInput(page).click() // 形成 sticky activation（不改变值）
    await waitDraftWrite(page, a0.savedAt)
    let a = await readAttrs()
    const rec = await readRaw(page, a.key)
    assert(rec && Array.isArray(rec.depsSnapshot) && rec.depsSnapshot.includes(A.id), 'IDB depsSnapshot 含上游 A')
    eq(rec.saveState, 'deps-pending', '仅依赖草稿 saveState=deps-pending')
    eq(rec.bodySnapshot.includes('"tables"'), true, 'bodySnapshot 存在')
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    a = await readAttrs()
    eq(a.state, 'available', '刷新后 available')
    await page.locator('[data-draft-recovery]').waitFor({ timeout: 5000 })
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs()).state === 'restored', { label: '依赖 restore' })
    const c = await readAttrs()
    eq(c.dirty, '1', '恢复后 dirty=1')
    eq(c.depsDirty, '1', '恢复后 depsDirty=1')
    eq(c.bodyDirty, '0', '仅依赖改动：恢复后 bodyDirty=0')
    assert(await dep.isChecked(), '恢复后上游复选框勾选')
    eq((await api('GET', `/api/jobs/${C.id}/deps`)).upstream.map((u) => u.id).join(','), '', '恢复只进表单，不自动写服务端依赖')
    // 清理：放弃草稿 → 还原服务端 baseline（依赖回到未勾选）
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs()).state === 'none', { label: '依赖草稿 discard' })
    eq((await readAttrs()).dirty, '0', '放弃后 dirty=0')
    assert(!(await dep.isChecked()), '放弃后依赖复选框还原为服务端值（未勾选）')
    await sleep(250)
    eq(await readRaw(page, c.key), undefined, '放弃后草稿删除')
    return '仅依赖改动→saveState=deps-pending；刷新恢复后 depsDirty=1/bodyDirty=0，服务端依赖未被自动改写；放弃后还原并删除'
  })

  // =========================================================================
  // DRAFT-04：完整保存成功 → 清理草稿；不触发 beforeunload；重新打开无草稿
  // =========================================================================
  await check('DRAFT-04', '完整保存成功→清理草稿、不触发 beforeunload；重新打开不出现过期草稿', async () => {
    await openJobPageOn(page, D.id)
    const a0 = await readAttrs()
    eq(a0.state, 'none', '初始无草稿')
    const savedName = `${PREFIX}D_saved`
    await fillName(page, savedName)
    await waitDraftWrite(page, a0.savedAt)
    const key = a0.key
    assert(await readRaw(page, key), '保存前 IDB 有草稿')
    const beforeUnload = unloadCount
    const mark = reqLog.length
    await page.locator('.jf--page [data-action="save"]').click()
    await page.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    await sleep(500)
    eq(unloadCount, beforeUnload, '保存成功后的程序化跳转不应触发 beforeunload')
    const puts = reqLog.slice(mark).filter((r) => r.method === 'PUT' && r.path === `/api/jobs/${D.id}`).length
    eq(puts, 1, '应 PUT 一次主体')
    await poll(async () => (await readRaw(page, key)) === undefined, { label: '保存成功后 IDB 草稿被清理' })
    eq((await api('GET', `/api/jobs/${D.id}`)).name, savedName, '服务端名称已更新')
    await openJobPageOn(page, D.id)
    await sleep(250)
    const a = await readAttrs()
    eq(a.state, 'none', '重新打开 state=none')
    eq(a.persisted, '0', '重新打开 persisted=0')
    eq(await page.locator('[data-draft-recovery]').count(), 0, '重新打开无恢复条')
    eq(await nameInput(page).inputValue(), savedName, '重新打开为已保存的新名称')
    return '保存成功→IDB 草稿删除、0 次 beforeunload、PUT 主体 1 次；重新打开 state=none 且无恢复条'
  })

  // =========================================================================
  // DRAFT-05：主体成功 + 依赖 PUT 500 → 只保留依赖草稿（新基线 / deps-pending）；刷新恢复后独立重试
  // =========================================================================
  await check('DRAFT-05', '主体保存成功+依赖 PUT 失败→只保留未保存依赖草稿（新 job 基线/deps-pending）；刷新恢复后独立重试成功', async () => {
    await openJobPageOn(page, E.id)
    const base = await readAttrs()
    const savedName = `${PREFIX}E_body_saved`
    await fillName(page, savedName)
    const dep = page.locator(`[data-job-form] [data-upstream-id="${A.id}"]`)
    await dep.scrollIntoViewIfNeeded()
    await dep.check({ force: true })
    await poll(async () => (await readAttrs()).depsDirty === '1', { label: '依赖 dirty' })
    await waitDraftWrite(page, base.savedAt)
    let failDepsPut = true
    const depsPat = `**/api/jobs/${E.id}/deps`
    const handler = (route) => {
      if (route.request().method() === 'PUT' && failDepsPut) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'qa_draft_deps_put_500' }) })
      }
      return route.continue()
    }
    await page.route(depsPat, handler)
    try {
      await page.locator('.jf--page [data-action="save"]').click()
      await page.waitForSelector('.jf--page [data-deps-save-error]', { timeout: 12000 })
      await poll(async () => {
        const a = await readAttrs()
        return a.saving === '0' && a.depsSaving === '0' && a.state === 'restored' && a.saveState === 'deps-pending'
      }, { timeout: 10000, label: '部分保存后的草稿状态（restored/deps-pending）' })
      const p = await readAttrs()
      eq(p.bodyDirty, '0', '主体 baseline 已推进（bodyDirty=0）')
      eq(p.depsDirty, '1', '仅依赖未保存（depsDirty=1）')
      eq(p.dirty, '1', 'isDirty=1')
      const rec = await readRaw(page, p.key)
      assert(rec, '部分保存后应保留草稿')
      eq(rec.saveState, 'deps-pending', 'IDB saveState=deps-pending')
      eq(rec.jobId, E.id, '草稿 jobId=返回的 E 任务 id')
      eq(rec.baseServerVersion, p.version, '草稿基线=保存返回 Job 的版本哈希')
      assert(Array.isArray(rec.depsSnapshot) && rec.depsSnapshot.includes(A.id), '草稿 depsSnapshot 含未保存的依赖 A')
      eq(JSON.parse(rec.bodySnapshot).name, savedName, '草稿 bodySnapshot 是已保存的主体')
      eq((await api('GET', `/api/jobs/${E.id}`)).name, savedName, '服务端主体已保存')
      eq((await api('GET', `/api/jobs/${E.id}/deps`)).upstream.length, 0, '服务端依赖仍为空（PUT 失败）')
      await reloadPage(page, { expectDialog: true, decision: 'accept' })
      await waitForm(page, 'page')
      const q = await readAttrs()
      eq(q.state, 'available', '刷新后 available')
      eq(q.saveState, 'deps-pending', '刷新后 saveState=deps-pending')
      const bannerText = (await page.locator('[data-draft-recovery]').innerText()).replace(/\s+/g, ' ')
      assert(bannerText.includes('只保留尚未保存的上游依赖') || bannerText.includes('仅上游依赖草稿'), `恢复条应提示只剩依赖：${bannerText.slice(0, 140)}`)
      eq(await nameInput(page).inputValue(), savedName, '主体已是新值（无需恢复主体）')
      await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
      await poll(async () => (await readAttrs()).state === 'restored', { label: '依赖草稿 restore' })
      const r = await readAttrs()
      eq(r.bodyDirty, '0', '恢复后主体仍 clean（基线=新服务端主体）')
      eq(r.depsDirty, '1', '恢复后 depDirty=1')
      assert(await dep.isChecked(), '恢复后依赖 A 被勾选')
      failDepsPut = false
      const retryBtn = page.locator('.jf--page [data-deps-action="retry-save"]')
      await retryBtn.waitFor({ timeout: 5000 })
      const mark = reqLog.length
      await retryBtn.click()
      await poll(async () => {
        const a = await readAttrs()
        return a.dirty === '0' && a.saving === '0' && a.depsSaving === '0' && a.state === 'saved'
      }, { timeout: 10000, label: '独立重试保存依赖成功并清理草稿' })
      const since = reqLog.slice(mark)
      eq(since.filter((x) => x.method === 'PUT' && x.path === `/api/jobs/${E.id}`).length, 0, '重试不应重存主体')
      eq(since.filter((x) => x.method === 'PUT' && x.path === `/api/jobs/${E.id}/deps`).length, 1, '重试应只 PUT 一次依赖')
      const serverDeps = (await api('GET', `/api/jobs/${E.id}/deps`)).upstream.map((u) => u.id).sort((a, b) => a - b)
      eq(serverDeps.join(','), String(A.id), '重试后服务端依赖=A')
      await sleep(250)
      eq(await readRaw(page, r.key), undefined, '依赖保存成功后草稿清理')
      return '主体 PUT 成功+依赖 PUT 500→草稿 rebase 到新 job（deps-pending、仅依赖 A）；刷新后 available→restore（bodyDirty=0/depsDirty=1）；仅保存依赖 PUT 1 次、主体 PUT 0 次→dirty=0/state=saved，草稿清理'
    } finally {
      await page.unroute(depsPat, handler).catch(() => {})
    }
  })

  // =========================================================================
  // DRAFT-06：服务端版本更新 → 冲突提示，不静默覆盖；load-server 与 restore 两条路径
  // =========================================================================
  await check('DRAFT-06', '服务端版本比草稿基线新→冲突提示且不静默覆盖；支持载入服务端版本与恢复本地草稿（仅进表单）', async () => {
    await openJobPageOn(page, F.id)
    const key = (await readAttrs()).key
    // —— 第一轮：冲突 → 载入服务端版本 ——
    const draft1 = `${PREFIX}F_draft_old_1`
    await fillName(page, draft1)
    await waitDraftWrite(page, (await readAttrs()).savedAt)
    const baseVersion1 = (await readAttrs()).version
    const srv1 = `${PREFIX}F_server_new_1`
    await api('PUT', `/api/jobs/${F.id}`, toPayload(await api('GET', `/api/jobs/${F.id}`), { name: srv1 }))
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    let a = await readAttrs()
    eq(a.state, 'conflict', '服务端版本更新后 data-draft-state=conflict')
    assert(a.version !== baseVersion1, '服务端基线版本哈希应已变化')
    await page.waitForSelector('[data-draft-recovery][data-draft-conflict]', { timeout: 5000 })
    const conflictText = (await page.locator('[data-draft-conflict]').innerText()).replace(/\s+/g, ' ')
    assert(conflictText.includes('服务端配置已更新'), `冲突标题=${conflictText.slice(0, 100)}`)
    assert(conflictText.includes('不会自动覆盖服务端'), '冲突提示应说明不会自动覆盖服务端')
    eq(await nameInput(page).inputValue(), srv1, '表单显示服务端新值（未静默套用草稿）')
    eq((await api('GET', `/api/jobs/${F.id}`)).name, srv1, '服务端仍为新值')
    const rec = await readRaw(page, a.key)
    eq(rec.baseServerVersion, baseVersion1, 'IDB 草稿仍记录旧基线版本')
    await page.locator('[data-draft-recovery] [data-draft-action="load-server"]').click()
    await poll(async () => (await readAttrs()).state === 'none', { label: 'load-server 后 state=none' })
    await sleep(250)
    eq(await readRaw(page, key), undefined, '载入服务端版本后草稿删除')
    eq(await nameInput(page).inputValue(), srv1, '载入服务端版本后输入=服务端新值')
    eq((await readAttrs()).dirty, '0', '载入服务端版本后 clean')
    // —— 第二轮：冲突 → 恢复本地草稿（仅进表单，不自动覆盖服务端） ——
    const draft2 = `${PREFIX}F_draft_old_2`
    await fillName(page, draft2)
    await waitDraftWrite(page, (await readAttrs()).savedAt)
    const baseVersion2 = (await readAttrs()).version
    const srv2 = `${PREFIX}F_server_new_2`
    await api('PUT', `/api/jobs/${F.id}`, toPayload(await api('GET', `/api/jobs/${F.id}`), { name: srv2 }))
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    a = await readAttrs()
    eq(a.state, 'conflict', '第二轮 data-draft-state=conflict')
    assert(a.version !== baseVersion2, '第二轮版本哈希变化')
    eq(await nameInput(page).inputValue(), srv2, '第二轮未恢复前显示服务端新值')
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs()).state === 'restored', { label: '冲突下恢复本地草稿' })
    eq(await nameInput(page).inputValue(), draft2, '恢复本地草稿后表单=本地值')
    const r = await readAttrs()
    eq(r.dirty, '1', '恢复后 dirty=1')
    eq(r.bodyDirty, '1', '恢复后 bodyDirty=1')
    eq((await api('GET', `/api/jobs/${F.id}`)).name, srv2, '恢复草稿只进表单，不自动覆盖服务端新版本')
    // 清理：放弃草稿并还原服务端版本
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs()).state === 'none', { label: '冲突草稿 discard 后 none' })
    eq(await nameInput(page).inputValue(), srv2, '放弃后还原服务端新值')
    eq((await readAttrs()).dirty, '0', '放弃后 clean')
    await sleep(250)
    eq(await readRaw(page, key), undefined, '放弃后草稿删除')
    return '两轮冲突：load-server 删除草稿并保持服务端新值；restore 仅填入表单（dirty=1），服务端仍为外部新值（未静默覆盖）；放弃后还原 clean'
  })

  // =========================================================================
  // DRAFT-07：IndexedDB 不可用（open 抛错）→ 非阻断告警、仍可编辑保存、beforeunload 保留
  // =========================================================================
  await check('DRAFT-07', 'IndexedDB 不可用→非阻断告警、仍可编辑保存、beforeunload 仍在（beforeunload 不依赖 IDB）', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    await ctx.addInitScript(() => {
      try {
        IDBFactory.prototype.open = function () {
          throw new DOMException('IndexedDB disabled for QA', 'SecurityError')
        }
      } catch {
        /* ignore */
      }
    })
    const p = await ctx.newPage()
    attachPage(p, 'draft07')
    try {
      await openJobPageOn(p, G.id)
      await poll(async () => (await readAttrs(p))?.state === 'unavailable', { timeout: 8000, label: 'IDB 不可用→state=unavailable' })
      const a = await readAttrs(p)
      eq(a.mode, 'page', '整页模式')
      eq(a.persisted, '0', 'IDB 不可用 persisted=0')
      const warn = p.locator('[data-draft-warning]')
      await warn.waitFor({ timeout: 5000 })
      const wtxt = (await warn.innerText()).replace(/\s+/g, ' ')
      assert(wtxt.includes('本地草稿暂存不可用'), `告警标题=${wtxt.slice(0, 100)}`)
      assert(wtxt.includes('仍会弹出浏览器确认'), '告警应说明仍保留 beforeunload')
      assert((await readAttrs(p)).dirty === '0', '初始 clean')
      const savedName = `${PREFIX}G_saved_no_idb`
      await fillName(p, savedName)
      await sleep(900)
      eq((await readAttrs(p)).persisted, '0', 'IDB 不可用时不能写入草稿（且不崩）')
      assert(await p.locator('[data-draft-warning]').isVisible(), '告警持续可见（非阻断）')
      assert(!(await p.locator('.jf--page [data-action="save"]').isDisabled()), '保存按钮仍可用')
      await p.locator('.jf--page [data-action="save"]').click()
      await p.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
      await p.waitForSelector('.jobs-filter', { timeout: 15000 })
      await sleep(400)
      eq((await api('GET', `/api/jobs/${G.id}`)).name, savedName, 'IDB 不可用时仍能保存成功')
      // 重新打开：告警仍在；编辑后真实刷新仍触发 beforeunload；刷新后无草稿可恢复
      await openJobPageOn(p, G.id)
      const a2 = await readAttrs(p)
      eq(a2.state, 'unavailable', '重新打开仍为 unavailable')
      eq(a2.persisted, '0', '未写草稿')
      await p.locator('[data-draft-warning]').waitFor({ timeout: 5000 })
      await fillName(p, `${PREFIX}G_dirty_no_idb`)
      const res = await reloadPage(p, { expectDialog: true, decision: 'accept' })
      assert(res.dialogSeen, 'IDB 不可用时 beforeunload 仍应触发')
      await waitForm(p, 'page')
      const a3 = await readAttrs(p)
      eq(a3.state, 'unavailable', '刷新后 unavailable')
      eq(a3.persisted, '0', '刷新后无草稿')
      eq(await nameInput(p).inputValue(), savedName, '刷新后回到服务端已保存值（无草稿可恢复）')
      return 'indexedDB.open 抛错：state=unavailable+非阻断告警；编辑/保存成功（服务端 PUT 生效）；beforeunload 仍触发；刷新后无草稿'
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // DRAFT-08：切换登录用户（/api/auth/me 模拟 A/B）→ 不恢复其他用户草稿
  // =========================================================================
  await check('DRAFT-08', '切换登录用户不恢复其他用户草稿（userScope / draftKey 隔离）；切回原用户仍可恢复', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const p = await ctx.newPage()
    attachPage(p, 'draft08')
    let user = { id: 9101, username: 'qa_draft_user_a', role: 'admin' }
    await p.route('**/api/auth/me', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: true, user }) }),
    )
    try {
      await openJobPageOn(p, H.id)
      await poll(async () => (await readAttrs(p))?.key?.includes('user%3A9101'), { label: 'user A 的 scope key' })
      let a = await readAttrs(p)
      assert(a.key.includes('user%3A9101') && a.key.endsWith(`::job:${H.id}`), `user A scope key=${a.key}`)
      const draftName = `${PREFIX}H_userA_draft`
      await fillName(p, draftName)
      await waitDraftWrite(p, a.savedAt)
      a = await readAttrs(p)
      const keyA = a.key
      const recA = await readRaw(p, keyA)
      assert(recA && recA.userScope === 'user:9101' && recA.jobId === H.id, 'IDB 记录 userScope=user:9101 / jobId=H')
      assert(!JSON.stringify(recA).toLowerCase().includes('token'), 'IDB 记录不得含 token')
      // 切到用户 B：同浏览器同 IndexedDB，重新加载后按 user B 的 scope 查草稿
      user = { id: 9102, username: 'qa_draft_user_b', role: 'admin' }
      await reloadPage(p, { expectDialog: true, decision: 'accept' })
      await waitForm(p, 'page')
      const b = await readAttrs(p)
      assert(b.key.includes('user%3A9102') && b.key !== keyA, `用户 B scope key=${b.key}`)
      eq(b.state, 'none', '用户 B 不出现草稿恢复')
      eq(b.persisted, '0', '用户 B persisted=0')
      eq(await p.locator('[data-draft-recovery]').count(), 0, '用户 B 无恢复条')
      eq(await nameInput(p).inputValue(), H.name, '用户 B 显示服务端原值，不套用 A 的草稿')
      eq(await readRaw(p, b.key), undefined, '用户 B 的 key 下无记录')
      const stillA = await readRaw(p, keyA)
      assert(stillA && stillA.userScope === 'user:9101' && stillA.jobId === H.id, 'A 的草稿仍只存在 A 的 key 下')
      // 切回用户 A：刷新后仍可恢复 A 的草稿
      user = { id: 9101, username: 'qa_draft_user_a', role: 'admin' }
      await reloadPage(p, { expectDialog: false })
      await waitForm(p, 'page')
      const back = await readAttrs(p)
      eq(back.key, keyA, '切回 A 后 key 与原来一致')
      eq(back.state, 'available', '切回 A 后 available')
      await p.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
      await poll(async () => (await readAttrs(p)).state === 'restored', { label: 'user A restore' })
      eq(await nameInput(p).inputValue(), draftName, '切回 A 恢复草稿名称')
      await p.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
      await poll(async () => (await readAttrs(p)).state === 'none', { label: 'user A discard' })
      await sleep(250)
      eq(await readRaw(p, keyA), undefined, 'A 放弃后草稿删除')
      return `A key(...${keyA.slice(-22)}) 记录 userScope=user:9101；切到 user:9102 后 state=none、无恢复条、输入为服务端原值（A 草稿仍在 A key）；切回 A 仍 available 可恢复；放弃后删除`
    } finally {
      await ctx.close().catch(() => {})
    }
  })

  // =========================================================================
  // DRAFT-09：IDB 记录白名单（无敏感字段）+ 篡改记录恢复时忽略并提示、重写后净化
  // =========================================================================
  await check('DRAFT-09', 'IDB 记录白名单：不含 password/token/secret/authorization；篡改记录被忽略并提示，重写后净化', async () => {
    await openJobPageOn(page, I.id)
    const a0 = await readAttrs()
    const draftName = `${PREFIX}I_whitelist`
    await fillName(page, draftName)
    await waitDraftWrite(page, a0.savedAt)
    const a = await readAttrs()
    const raw = await readRaw(page, a.key)
    assert(raw, '应有草稿')
    const allowedKeys = [
      'schemaVersion', 'draftKey', 'jobId', 'tempId', 'userScope', 'baseServerVersion', 'baseCreatedAt',
      'bodySnapshot', 'depsSnapshot', 'savedAt', 'expiresAt', 'saveState', 'revision', 'writerTabId',
    ].sort()
    eq(Object.keys(raw).sort().join(','), allowedKeys.join(','), 'record 顶层只有白名单字段')
    const rawText = JSON.stringify(raw)
    assert(!/password|token|secret|authorization/i.test(rawText), `正常草稿记录不应含敏感字段名：${rawText.slice(0, 160)}`)
    assert(!/password|token|secret|authorization/i.test(raw.bodySnapshot), 'bodySnapshot 不含敏感字段名')
    // 篡改：record 顶层 + body 内部塞入敏感字段和未知字段
    const body = JSON.parse(raw.bodySnapshot)
    const tamperedBody = {
      ...body,
      password: 'qa_body_password_value',
      token: 'qa_body_token_value',
      secret: 'qa_body_secret_value',
      authorization: 'Bearer qa_body_auth_value',
      injected_unknown: { nested: 'qa_unknown_value' },
      tables: body.tables.map((t) => ({
        ...t,
        password: 'qa_table_password_value',
        columns: t.columns.map((c) => ({ ...c, token: 'qa_col_token_value' })),
      })),
    }
    const tampered = {
      ...raw,
      password: 'qa_record_password_value',
      token: 'qa_record_token_value',
      secret: 'qa_record_secret_value',
      authorization: 'Bearer qa_record_auth_value',
      bodySnapshot: JSON.stringify(tamperedBody),
    }
    await putRaw(page, tampered)
    const tamperedSavedAt = String(tampered.savedAt)
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    const b = await readAttrs(page)
    eq(b.state, 'available', '篡改记录仍按合法主体进入 available')
    const bannerText = (await page.locator('[data-draft-recovery]').innerText()).replace(/\s+/g, ' ')
    assert(/已忽略草稿中 \d+ 个未知或敏感字段/.test(bannerText), `应提示忽略未知/敏感字段：${bannerText.slice(0, 240)}`)
    assert(bannerText.includes('敏感字段'), '应标明其中含敏感字段')
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs(page)).state === 'restored', { label: '篡改记录 restore' })
    eq(await nameInput(page).inputValue(), draftName, '恢复合法主体字段（名称）')
    await poll(async () => {
      const x = await readAttrs(page)
      return x.savedAt !== '' && x.savedAt !== tamperedSavedAt
    }, { timeout: 6000, label: '恢复后自动保存重写草稿' })
    await sleep(150)
    const rewritten = await readRaw(page, a.key)
    assert(rewritten, '恢复后重写草稿')
    const rewrittenText = JSON.stringify(rewritten)
    for (const bad of [
      'qa_body_password_value', 'qa_body_token_value', 'qa_body_secret_value', 'Bearer qa_body_auth_value',
      'qa_unknown_value', 'qa_table_password_value', 'qa_col_token_value', 'qa_record_password_value',
      'qa_record_token_value', 'qa_record_secret_value', 'Bearer qa_record_auth_value',
    ]) {
      assert(!rewrittenText.includes(bad), `重写后不应再含注入值 ${bad}`)
    }
    assert(!/password|token|secret|authorization|injected_unknown/i.test(rewrittenText), '重写后不应含注入字段名')
    eq(Object.keys(rewritten).sort().join(','), allowedKeys.join(','), '重写后顶层仍只有白名单字段')
    const rewrittenBody = JSON.parse(rewritten.bodySnapshot)
    eq(rewrittenBody.name, draftName, '合法字段保留')
    assert(!('password' in rewrittenBody) && !('token' in rewrittenBody) && !('secret' in rewrittenBody) && !('authorization' in rewrittenBody), '恢复后的 body 无注入字段')
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs(page)).state === 'none', { label: '篡改草稿 discard' })
    await sleep(200)
    eq(await readRaw(page, a.key), undefined, '放弃后删除')
    return '正常记录仅含 12 个白名单键、无敏感字段名；篡改 record+body 后恢复：忽略并提示未知/敏感字段，合法名称恢复；重写后注入字段/值全部消失'
  })

  // =========================================================================
  // DRAFT-10：旧 schema 迁移；非法 JSON / 过期 / 未来 schema 安全丢弃
  // =========================================================================
  await check('DRAFT-10', '旧 schema 迁移；非法 JSON / 过期 / 未来 schema 记录安全丢弃，页面不崩溃、不弹恢复', async () => {
    await openJobPageOn(page, J.id)
    const a0 = await readAttrs()
    eq(a0.state, 'none', '初始无草稿')
    const draftName = `${PREFIX}J_old_schema_draft`
    await fillName(page, draftName)
    await waitDraftWrite(page, a0.savedAt)
    const cur = await readAttrs()
    const template = await readRaw(page, cur.key)
    assert(template && template.schemaVersion === 2, '模板记录 schemaVersion=2')
    // 1) v0 旧 schema → 迁移为 v1 并可恢复
    const legacy = {
      schemaVersion: 0,
      draftKey: template.draftKey,
      jobId: template.jobId,
      userScope: template.userScope,
      savedAt: template.savedAt,
      draft: JSON.parse(template.bodySnapshot),
      upstreamIds: template.depsSnapshot ?? [],
      baseServerVersion: template.baseServerVersion,
    }
    await putRaw(page, legacy)
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    let a = await readAttrs(page)
    eq(a.state, 'available', 'v0 旧 schema 迁移后可恢复（available）')
    await page.waitForSelector('[data-draft-recovery]', { timeout: 5000 })
    const migrated = await readRaw(page, a.key)
    eq(migrated.schemaVersion, 2, '迁移后写回 schemaVersion=2')
    eq(JSON.parse(migrated.bodySnapshot).name, draftName, '迁移保留合法主体字段')
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs(page)).state === 'none', { label: 'v0 弃用后 none' })
    await sleep(200)
    eq(await readRaw(page, a.key), undefined, 'v0 放弃后记录删除')
    // 2) 非法 JSON → 安全丢弃
    await putRaw(page, { ...template, bodySnapshot: '{not-valid-json' })
    await reloadPage(page, { expectDialog: false })
    await waitForm(page, 'page')
    a = await readAttrs(page)
    eq(a.state, 'none', '非法 JSON → state=none')
    eq(await page.locator('[data-draft-recovery]').count(), 0, '非法 JSON 无恢复条')
    eq(await readRaw(page, a.key), undefined, '非法 JSON 记录被丢弃')
    // 3) 过期记录 → 丢弃
    const now = Date.now()
    await putRaw(page, { ...template, savedAt: now - 8 * 24 * 60 * 60 * 1000, expiresAt: now - 1000 })
    await reloadPage(page, { expectDialog: false })
    await waitForm(page, 'page')
    a = await readAttrs(page)
    eq(a.state, 'none', '过期 → state=none')
    eq(await page.locator('[data-draft-recovery]').count(), 0, '过期无恢复条')
    eq(await readRaw(page, a.key), undefined, '过期记录被丢弃')
    // 4) 未来 schema → 安全丢弃
    await putRaw(page, { ...template, schemaVersion: 99 })
    await reloadPage(page, { expectDialog: false })
    await waitForm(page, 'page')
    a = await readAttrs(page)
    eq(a.state, 'none', '未来 schema → state=none')
    eq(await page.locator('[data-draft-recovery]').count(), 0, '未来 schema 无恢复条')
    eq(await readRaw(page, a.key), undefined, '未来 schema 记录被丢弃')
    eq(await nameInput(page).inputValue(), J.name, '全程表单显示服务端原值')
    return 'v0 自动迁移并写回 v2→available→放弃删除；非法 JSON/过期/未来 schema 均 state=none、无恢复条、记录丢弃、无崩溃'
  })

  // =========================================================================
  // DRAFT-NEW-01：/jobs/new 固定 new:page 作用域
  // =========================================================================
  await check('DRAFT-NEW-01', '整页新建 /jobs/new 草稿 key 固定 new:page：刷新后可恢复；放弃后清理', async () => {
    await page.goto(`${BASE}/jobs/new`, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForSelector('main.view', { timeout: 20000 })
    await waitForm(page, 'page')
    const a0 = await readAttrs()
    eq(a0.state, 'none', '初始无草稿')
    assert(a0.key.endsWith('::new:page'), `新建页 key=${a0.key}`)
    const rec0 = await readRaw(page, a0.key)
    eq(rec0, undefined, '新建页初始无记录')
    const draftName = `${PREFIX}new_page_draft`
    await fillName(page, draftName)
    await waitDraftWrite(page, a0.savedAt)
    const rec = await readRaw(page, a0.key)
    assert(rec && rec.jobId === null && rec.tempId === 'new:page' && rec.userScope === 'local', '记录 jobId=null / tempId=new:page / userScope=local')
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await waitForm(page, 'page')
    const b = await readAttrs(page)
    eq(b.key, a0.key, '刷新后 key 稳定为 new:page')
    eq(b.state, 'available', 'new:page 刷新后 available')
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs(page)).state === 'restored', { label: 'new:page restore' })
    eq(await nameInput(page).inputValue(), draftName, '新建页恢复草稿名称')
    eq((await readAttrs(page)).dirty, '1', '恢复后 dirty=1')
    eq((await readAttrs(page)).jobId, '', '新建草稿不伪造 job id')
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs(page)).state === 'none', { label: 'new:page discard' })
    eq(await nameInput(page).inputValue(), '', '放弃后还原为空白新建表单')
    await sleep(250)
    eq(await readRaw(page, a0.key), undefined, '放弃后删除')
    return 'key 固定 new:page、jobId=null/tempId=new:page；刷新恢复名称、dirty=1；放弃后还原空表单并删除草稿'
  })

  // =========================================================================
  // DRAFT-NEW-02：弹框新建固定 new:dialog 作用域
  // =========================================================================
  await check('DRAFT-NEW-02', '弹框新建作用域 new:dialog：刷新后重开新建弹框可恢复；放弃后清理', async () => {
    await openNewDialog()
    const a0 = await readAttrs()
    eq(a0.mode, 'dialog', '当前为弹框新建')
    eq(a0.state, 'none', '初始无草稿')
    assert(a0.key.endsWith('::new:dialog'), `弹框新建 key=${a0.key}`)
    const draftName = `${PREFIX}new_dialog_draft`
    await fillName(page, draftName)
    await waitDraftWrite(page, a0.savedAt)
    const rec = await readRaw(page, a0.key)
    assert(rec && rec.jobId === null && rec.tempId === 'new:dialog', '记录 jobId=null / tempId=new:dialog')
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    await openNewDialog()
    const b = await readAttrs()
    eq(b.state, 'available', '重开新建弹框 available')
    eq(await nameInput(page).inputValue(), '', '恢复前不自动套用')
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs(page)).state === 'restored', { label: 'new:dialog restore' })
    eq(await nameInput(page).inputValue(), draftName, '弹框新建恢复草稿名称')
    eq((await readAttrs(page)).dirty, '1', '恢复后 dirty=1')
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs(page)).state === 'none', { label: 'new:dialog discard' })
    eq(await nameInput(page).inputValue(), '', '放弃后空表单')
    await sleep(250)
    eq(await readRaw(page, b.key), undefined, '放弃后删除')
    await closeDialogClean(page)
    return 'key=new:dialog；刷新后重开新建弹框 available→restore 恢复名称；放弃后还原空表单、删除草稿并以 clean 状态关闭弹框'
  })

  // =========================================================================
  // DRAFT-COPY-01：弹框复制固定 copy:<srcId>:dialog 作用域
  // =========================================================================
  await check('DRAFT-COPY-01', '弹框复制作用域 copy:<srcId>:dialog：刷新后重开复制弹框可恢复；放弃后清理', async () => {
    const src = await api('GET', `/api/jobs/${A.id}`)
    await openCopyDialog(src)
    const a0 = await readAttrs()
    eq(a0.mode, 'dialog', '当前为弹框复制')
    eq(a0.state, 'none', '初始无草稿')
    assert(a0.key.endsWith(`::copy:${A.id}:dialog`), `复制 key=${a0.key}`)
    const defaultCopyName = `${src.name} · 副本`
    eq(await nameInput(page).inputValue(), defaultCopyName, '复制默认名称')
    const draftName = `${PREFIX}copy_draft_name`
    await fillName(page, draftName)
    await waitDraftWrite(page, a0.savedAt)
    const rec = await readRaw(page, a0.key)
    assert(rec && rec.jobId === null && rec.tempId === `copy:${A.id}:dialog`, '记录 jobId=null / tempId=copy:<srcId>:dialog')
    await reloadPage(page, { expectDialog: true, decision: 'accept' })
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    await openCopyDialog(src)
    const b = await readAttrs()
    eq(b.state, 'available', '重开复制弹框 available')
    eq(await nameInput(page).inputValue(), defaultCopyName, '恢复前是复制默认名')
    await page.locator('[data-draft-recovery] [data-draft-action="restore"]').click()
    await poll(async () => (await readAttrs(page)).state === 'restored', { label: 'copy restore' })
    eq(await nameInput(page).inputValue(), draftName, '恢复复制草稿名称')
    eq((await readAttrs(page)).dirty, '1', '恢复后 dirty=1')
    await page.locator('[data-draft-recovery] [data-draft-action="discard"]').click()
    await poll(async () => (await readAttrs(page)).state === 'none', { label: 'copy discard' })
    eq(await nameInput(page).inputValue(), defaultCopyName, '放弃后还原复制默认名称')
    eq((await readAttrs(page)).dirty, '0', '放弃后 clean')
    await sleep(250)
    eq(await readRaw(page, b.key), undefined, '放弃后删除')
    await closeDialogClean(page)
    return 'key=copy:<srcId>:dialog；刷新重开复制弹框 available→restore 恢复名称；放弃后还原副本默认名、删除草稿并以 clean 状态关闭弹框'
  })
} catch (e) {
  console.error('FATAL', e)
  results.push({
    id: 'DRAFT-E2E-FATAL',
    name: 'E2E 主流程未出现未捕获异常',
    ok: false,
    detail: e && e.stack ? String(e.message || e) : String(e),
    ms: 0,
  })
} finally {
  try {
    browserVersion = browser.version()
  } catch {
    /* optional */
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

  // 全局门禁：清理残留 / 页面 JS 异常 / 非 beforeunload 原生对话框 / beforeunload 次数与预期不符，都计入失败。
  if (leftover.length) {
    results.push({ id: 'DRAFT-GLOBAL-CLEANUP', name: 'QA 临时任务清理干净（无残留）', ok: false, detail: `仍残留任务 id: ${leftover.join(', ')}`, ms: 0 })
  }
  if (pageErrors.length) {
    results.push({ id: 'DRAFT-GLOBAL-PAGEERR', name: '全流程无页面 JS 异常', ok: false, detail: pageErrors.slice(0, 5).join(' | '), ms: 0 })
  }
  if (nativeDialogs.length) {
    results.push({ id: 'DRAFT-GLOBAL-NATIVE', name: '未触发原生 alert/confirm/prompt（只允许 beforeunload）', ok: false, detail: nativeDialogs.slice(0, 5).join(' | '), ms: 0 })
  }
  if (unloadCount !== expectedUnloads) {
    results.push({
      id: 'DRAFT-GLOBAL-UNLOAD',
      name: 'beforeunload 原生提示次数与用例预期一致',
      ok: false,
      detail: `实际 ${unloadCount} 次，预期 ${expectedUnloads} 次（多出=未修改/已清理时误弹，或保存跳转时误弹）`,
      ms: 0,
    })
  }

  const sourceEnd = collectSourceState({ exclude: [OUT] })
  const passed = results.filter((r) => r.ok).length
  const failed = results.length - passed
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(
    OUT,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        audit_schema: 'data2x.frontend-draft-recovery/v1',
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
        exit_code: failed > 0 ? 1 : 0,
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
