// DATA2X 任务编辑可靠性 + 目标表选择器 端到端验证（JOB-SAFE-01..18 / TARGET-01..10）
// 用法：node scripts/frontend_job_safety.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-job-safety-final.json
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
const OUT = path.resolve(args.json || 'docs/audit/frontend-job-safety-final.json')
const sourceStart = collectSourceState({ exclude: [OUT] })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
let current = ''
function setGroup(g) {
  current = g
}
async function check(id, name, fn) {
  const t0 = Date.now()
  try {
    const detail = await fn()
    results.push({ group: current, id, name, ok: true, detail: detail ?? '', ms: Date.now() - t0 })
    console.log(`PASS ${id} ${name}${detail ? ' — ' + detail : ''}`)
    return true
  } catch (e) {
    const msg = e && e.stack ? String(e.message || e) : String(e)
    results.push({ group: current, id, name, ok: false, detail: msg, ms: Date.now() - t0 })
    console.log(`FAIL ${id} ${name}: ${msg}`)
    return false
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}
function eq(a, b, label) {
  if (a !== b) throw new Error(`${label || 'value'}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`)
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
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${text.slice(0, 200)}`)
  return data
}

const ts = Date.now().toString(36)
const NAME = (s) => `qa_jc_${ts}_${s}`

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

const browser = await pw.chromium.launch({
  headless: true,
  executablePath: existsSync(EDGE) ? EDGE : undefined,
  args: ['--disable-gpu', '--force-device-scale-factor=1'],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
const page = await context.newPage()
const pageErrors = []
const browserDialogs = []
const reqLog = []
const uiCreatedIds = []
let marker = 0
page.on('pageerror', (e) => pageErrors.push(String(e)))
page.on('dialog', async (d) => {
  browserDialogs.push(`${d.type()}: ${d.message().slice(0, 100)}`)
  await d.accept().catch(() => {})
})
page.on('request', (r) => {
  const u = new URL(r.url())
  if (!u.pathname.startsWith('/api/')) return
  let post = null
  try {
    post = r.postData()
  } catch {
    /* ignore */
  }
  reqLog.push({ method: r.method(), path: u.pathname, url: r.url(), post, t: Date.now() })
})
page.on('response', async (res) => {
  try {
    const req = res.request()
    const u = new URL(res.url())
    if (req.method() === 'POST' && u.pathname === '/api/jobs' && res.ok()) {
      const j = await res.json()
      if (j && j.id) uiCreatedIds.push(j.id)
    }
  } catch {
    /* ignore */
  }
})
const reqsSince = (m = 0) => reqLog.slice(m)
const countReqs = (list, method, pathRe) => list.filter((r) => r.method === method && pathRe.test(r.path)).length

// ---------------------------------------------------------------------------
// 元数据 mock：2500 张目标表 / 120 张备用目标表；源表 60 张（含 T_1800）；第二个 Doris 连接 999
// ---------------------------------------------------------------------------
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
const sourceTables = [...Array.from({ length: 59 }, (_, i) => `T_${String(i + 1).padStart(4, '0')}`), 'T_1800'].map((name, i) => ({
  schema: 'SAPDATA',
  name,
  kind: 'TABLE',
  rows: 1000 + i,
}))
const mock = {
  targetRequests: [],
  sourceRequests: [],
  failSchemas: new Set(),
  delayBySchema: {},
}
const fakeDoris = { id: 999, name: 'QA Doris 2', kind: 'doris', host: 'mock-doris', port: 9030, database: 'warehouses2', user: 'mock' }
let realConns = []
await page.route('**/api/connections', async (route) => {
  if (route.request().method() !== 'GET') return route.continue()
  return route.fulfill({ json: [...realConns, fakeDoris] })
})
await page.route(/\/api\/connections\/(\d+)\/schemas(\?|$)/, (route) => {
  const m = route.request().url().match(/connections\/(\d+)\/schemas(\?|$)/)
  const id = m ? Number(m[1]) : 0
  return route.fulfill({ json: id === 1 ? ['SAPDATA', 'TEST'] : id === 2 ? ['H4D'] : id === 6 ? ['SAPHANADB'] : id === 3 ? ['warehouses', 'ALT_DB'] : ['warehouses2'] })
})
await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables(\?|$)/, async (route) => {
  const u = new URL(route.request().url())
  const cm = u.pathname.match(/connections\/(\d+)\/schemas\/([^/]+)\/tables$/)
  if (!cm) return route.continue()
  const cid = Number(cm[1])
  const schema = decodeURIComponent(cm[2])
  const q = (u.searchParams.get('q') || '').trim().toUpperCase()
  const offset = Number(u.searchParams.get('offset') || 0)
  const limit = Number(u.searchParams.get('limit') || 30)
  const isTarget = cid === 3 || cid === 999
  const rec = { cid, schema, q, offset, limit, t: Date.now() }
  if (isTarget) mock.targetRequests.push(rec)
  else mock.sourceRequests.push(rec)
  if (isTarget) {
    if (mock.delayBySchema[schema]) await sleep(mock.delayBySchema[schema])
    if (mock.failSchemas.has(schema)) {
      try {
        return await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: `模拟目标表读取失败(${schema})` }) })
      } catch {
        return
      }
    }
  }
  const list = cid === 999 || (cid === 3 && schema !== 'warehouses') ? altTables : cid === 3 ? targetTables : sourceTables
  const hit = q ? list.filter((t) => t.name.toUpperCase().includes(q)) : list
  try {
    return await route.fulfill({ json: { total: hit.length, items: hit.slice(offset, offset + limit) } })
  } catch {
    /* page navigated */
  }
})
await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables\/[^/]+\/columns$/, (route) => route.fulfill({ json: [{ name: 'MANDT' }, { name: 'MATNR' }] }))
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

// ---------------------------------------------------------------------------
// 页面辅助
// ---------------------------------------------------------------------------
const go = async (url) => {
  await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.waitForSelector('main.view', { timeout: 20000 })
}
const confirmTitle = async () => (await page.locator('.sf-confirm h2').innerText()).trim()
const confirmText = async () => (await page.locator('.sf-confirm').innerText()).replace(/\s+/g, ' ').trim()
const clickConfirm = async (text) => {
  await page.locator('.sf-confirm .sheet-foot button', { hasText: text }).click()
  await page.waitForSelector('.sf-confirm', { state: 'detached', timeout: 5000 })
}
const fireRouterPush = async (to) => {
  await page.evaluate((p) => {
    const app = document.querySelector('#app')
    void app.__vue_app__.config.globalProperties.$router.push(p).catch(() => {})
  }, to)
}
const fireRouterReplace = async (to) => {
  await page.evaluate((p) => {
    const app = document.querySelector('#app')
    void app.__vue_app__.config.globalProperties.$router.replace(p).catch(() => {})
  }, to)
}
const openEdit = async (id) => {
  await go(`/jobs/${id}`)
  await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
  await page.waitForFunction(
    () => {
      const r = document.querySelector('.jf--page')
      return r && r.getAttribute('data-saving') === '0' && ['loaded', 'error'].includes(r.getAttribute('data-deps-state') || '')
    },
    null,
    { timeout: 20000 },
  )
}
const waitDepsLoaded = async (timeout = 12000) => {
  await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-state') === 'loaded', null, { timeout })
}
const waitDirty = async (expected = '1', timeout = 8000) => {
  await page.waitForFunction((exp) => document.querySelector('.jf--page')?.getAttribute('data-dirty') === exp, expected, { timeout })
}
const nameInput = () => page.locator('.jf--page input[placeholder*="VBAK"]').first()
const fillName = async (v) => {
  await nameInput().fill(v)
  await waitDirty('1')
}
const readRoot = () =>
  page.evaluate(() => {
    const r = document.querySelector('.jf--page')
    if (!r) return null
    const g = (k) => r.getAttribute(k)
    return {
      dirty: g('data-dirty'),
      bodyDirty: g('data-body-dirty'),
      depsDirty: g('data-deps-dirty'),
      depsState: g('data-deps-state'),
      locked: g('data-form-locked'),
      saving: g('data-saving'),
      running: g('data-running'),
      depsSaving: g('data-deps-saving'),
      jobId: g('data-job-id'),
    }
  })
const findJob = async (id) => api('GET', `/api/jobs/${id}`)
const readDeps = async (id) => {
  const d = await api('GET', `/api/jobs/${id}/deps`)
  return (d.upstream || []).map((u) => u.id).sort((a, b) => a - b)
}
const resetJob = async (id, { name, deps } = {}) => {
  const j = await api('GET', `/api/jobs/${id}`)
  await api('PUT', `/api/jobs/${id}`, toPayload(j, name !== undefined ? { name } : {}))
  await api('PUT', `/api/jobs/${id}/deps`, { upstream: deps || [] })
}
const installConfirmObserver = () =>
  page.evaluate(() => {
    window.__confirmSeen = 0
    window.__confirmWasOpen = false
    if (window.__confirmObs) window.__confirmObs.disconnect()
    window.__confirmObs = new MutationObserver(() => {
      const isOpen = !!document.querySelector('.sf-confirm')
      if (isOpen && !window.__confirmWasOpen) window.__confirmSeen++
      window.__confirmWasOpen = isOpen
    })
    window.__confirmObs.observe(document.body, { childList: true, subtree: true })
  })
const confirmSeen = () => page.evaluate(() => Number(window.__confirmSeen || 0))
/** 把依赖区域滚进视口（自动找真正可滚动的祖先，找不到就用 window），返回滚后位置。 */
const scrollDepsArea = () =>
  page.evaluate(() => {
    const el = document.querySelector('.jf--page [data-upstream-id]')
    if (!el) return { top: -1, which: 'none' }
    let node = el.parentElement
    while (node && node !== document.documentElement) {
      const cs = getComputedStyle(node)
      if (/(auto|scroll)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight + 8) {
        const r = el.getBoundingClientRect()
        const sr = node.getBoundingClientRect()
        node.scrollTop = Math.max(0, node.scrollTop + (r.top - sr.top) - 200)
        return { top: Math.round(node.scrollTop), which: `${node.tagName}.${String(node.className || '').slice(0, 30)}` }
      }
      node = node.parentElement
    }
    const r = el.getBoundingClientRect()
    window.scrollTo(0, Math.max(0, window.scrollY + r.top - 200))
    return { top: Math.round(window.scrollY || document.documentElement.scrollTop || 0), which: 'window', docH: document.documentElement.scrollHeight, winH: window.innerHeight }
  })
const readScroll = () =>
  page.evaluate(() => {
    const el = document.querySelector('.jf--page [data-upstream-id]')
    const out = []
    let node = el?.parentElement
    while (node && node !== document.documentElement) {
      const cs = getComputedStyle(node)
      if (/(auto|scroll)/.test(cs.overflowY)) out.push({ c: `${node.tagName}.${String(node.className || '').slice(0, 30)}`, top: Math.round(node.scrollTop) })
      node = node.parentElement
    }
    out.push({ c: 'window', top: Math.round(window.scrollY || document.documentElement.scrollTop || 0) })
    const hit = out.find((x) => x.top > 0)
    return { out, top: hit ? hit.top : 0, which: hit ? hit.c : '' }
  })
/** 确保目标表 picker 的下拉是展开的（已展开则不重复点击，避免把下拉关掉）。 */
const openPicker = async (tt) => {
  if ((await tt.locator('.tt-list').count()) === 0) await tt.locator('.tt-toggle').click()
  await tt.locator('.tt-list').waitFor({ timeout: 5000 })
}
const closePicker = async (tt) => {
  if ((await tt.locator('.tt-list').count()) > 0) await tt.locator('.tt-toggle').click()
  await tt.locator('.tt-list').waitFor({ state: 'detached', timeout: 5000 })
}

// 临时任务：A 主编辑对象、B/C/D 作为上游候选
let A = null
let B = null
let C = null
let D = null
const cleanup = async () => {
  const list = await api('GET', '/api/jobs').catch(() => [])
  const mine = list.filter((j) => String(j.name || '').startsWith(`qa_jc_${ts}`))
  for (const j of mine) await api('DELETE', `/api/jobs/${j.id}`).catch(() => {})
  for (const id of new Set(uiCreatedIds)) {
    if (!mine.some((j) => j.id === id)) await api('DELETE', `/api/jobs/${id}`).catch(() => {})
  }
  // 重新读取服务端，只返回删除后仍残留的 id（原实现返回删除前的列表，会把成功清理误报成残留）。
  const after = await api('GET', '/api/jobs').catch(() => null)
  if (!after) return [...new Set([...mine.map((j) => j.id), ...uiCreatedIds])].map(String)
  const present = new Set(after.map((j) => j.id))
  return [...new Set([...mine.map((j) => j.id), ...uiCreatedIds])].filter((id) => present.has(id))
}

try {
  realConns = await api('GET', '/api/connections')
  const mk = async (suffix) => {
    const name = NAME(suffix)
    const body = {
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
    }
    const j = await api('POST', '/api/jobs', body)
    uiCreatedIds.push(j.id)
    return j
  }
  A = await mk('A')
  B = await mk('B')
  C = await mk('C')
  D = await mk('D')
  console.log('temp jobs:', A.id, B.id, C.id, D.id)

  // =========================================================================
  // JOB-SAFE-01 / 06 / 07：新建页 dirty → 侧栏导航确认；取消保留；放弃不写服务端
  // =========================================================================
  setGroup('JOB-SAFE 01/06/07 整页侧栏离开保护')
  await check('JOB-SAFE-01', '/jobs/new 修改任务名后点侧栏 → 未保存确认；取消后 URL/输入保持；放弃后离开且不写服务端', async () => {
    await go('/jobs/new')
    await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
    await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-state') === 'loaded')
    const mark = reqLog.length
    await fillName('qa_new_dirty_未保存')
    await page.locator('.nav a[href="/connections"]').click()
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    const title = await confirmTitle()
    assert(title.includes('放弃未保存的修改'), `确认标题=${title}`)
    const msg = await confirmText()
    assert(msg.includes('还没保存的修改'), `确认说明=${msg.slice(0, 80)}`)
    await clickConfirm('继续编辑')
    await sleep(200)
    eq(new URL(page.url()).pathname, '/jobs/new', '取消后 URL')
    eq(await nameInput().inputValue(), 'qa_new_dirty_未保存', '取消后输入保留')
    eq((await readRoot()).dirty, '1', '取消后仍 dirty')
    await page.locator('.nav a[href="/connections"]').click()
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    await clickConfirm('放弃修改')
    await page.waitForURL(/\/connections(\?|$)/, { timeout: 8000 })
    await sleep(250)
    eq(new URL(page.url()).pathname, '/connections', '放弃后 URL')
    const writes = reqsSince(mark).filter((r) => /^\/api\/jobs(\/\d+)?$/.test(r.path) && r.method !== 'GET')
    eq(writes.length, 0, '未保存离开不应写服务端')
    return '侧栏 → 确认 → 继续编辑保留；再离开 → 放弃 → /connections，0 写请求'
  })

  // =========================================================================
  // JOB-SAFE-02：浏览器后退（SPA 路由守卫）
  // =========================================================================
  setGroup('JOB-SAFE 02 浏览器后退保护')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-02', '/jobs/:id 修改后浏览器后退 → 出现确认；取消留在原任务且输入保留；放弃才离开', async () => {
    await go('/jobs')
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    // 必须用 SPA 导航进入编辑页，这样 history.back() 是 popstate（路由守卫），而不是整页文档跳转（beforeunload）
    await fireRouterPush(`/jobs/${A.id}`)
    await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
    await waitDepsLoaded()
    await fillName('A 后退未保存')
    const mark = reqLog.length
    await page.evaluate(() => window.history.back())
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), '后退未出现确认')
    await clickConfirm('继续编辑')
    await sleep(300)
    eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '取消后退后 URL')
    eq(await nameInput().inputValue(), 'A 后退未保存', '取消后退后输入保留')
    await page.evaluate(() => window.history.back())
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    await clickConfirm('放弃修改')
    await page.waitForURL(/\/jobs(\?|$)/, { timeout: 8000 })
    await sleep(200)
    eq(new URL(page.url()).pathname, '/jobs', '放弃后退后 URL')
    const writes = reqsSince(mark).filter((r) => /^\/api\/jobs(\/\d+)?$/.test(r.path) && r.method !== 'GET')
    eq(writes.length, 0, '放弃后退不应写服务端')
    eq((await findJob(A.id)).name, NAME('A'), '服务端名称未被改写')
    return 'history.back → 确认 → 取消留在原任务；再后退 → 放弃 → /jobs；服务端未变'
  })

  // =========================================================================
  // JOB-SAFE-03：程序 router.push 离开
  // =========================================================================
  setGroup('JOB-SAFE 03 router.push 离开保护')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-03', '编辑任务后程序 router.push/replace 离开 → 同一确认；取消保留；放弃才离开', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A push 未保存')
    const mark = reqLog.length
    await fireRouterPush('/connections')
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), 'router.push 未出现确认')
    await clickConfirm('继续编辑')
    await sleep(250)
    eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '取消后仍在编辑页')
    eq(await nameInput().inputValue(), 'A push 未保存', '取消后输入保留')
    await fireRouterReplace('/mv')
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), 'router.replace 未出现确认')
    await clickConfirm('放弃修改')
    await page.waitForURL(/\/mv(\?|$)/, { timeout: 8000 })
    await sleep(200)
    eq(new URL(page.url()).pathname, '/mv', '放弃后到达目标路由')
    const writes = reqsSince(mark).filter((r) => /^\/api\/jobs(\/\d+)?$/.test(r.path) && r.method !== 'GET')
    eq(writes.length, 0, '放弃离开不应写服务端')
    return 'router.push / router.replace 都被守卫拦截；取消保留，确认后才离开'
  })

  // =========================================================================
  // JOB-SAFE-04：/jobs/:id → /jobs/:other（onBeforeRouteUpdate）与 new↔edit
  // =========================================================================
  setGroup('JOB-SAFE 04 跨任务 / new↔edit 路由更新')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await resetJob(B.id, { name: NAME('B'), deps: [] })
  await check('JOB-SAFE-04', '从 /jobs/A 直接切 /jobs/B → onBeforeRouteUpdate 确认；取消不串任务；确认后加载新任务；new↔edit 同样受保护', async () => {
    await go('/jobs')
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    const mark = reqLog.length
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A 切B前未保存')
    await fireRouterPush(`/jobs/${B.id}`)
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), '切任务未出现确认')
    await clickConfirm('继续编辑')
    await sleep(300)
    eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '取消后 URL 仍为 A')
    eq(await nameInput().inputValue(), 'A 切B前未保存', '取消后 A 表单保留')
    assert((await readRoot()).dirty === '1', '取消后仍 dirty')
    await fireRouterPush(`/jobs/${B.id}`)
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    await clickConfirm('放弃修改')
    await page.waitForURL(new RegExp(`/jobs/${B.id}(\\?|$)`), { timeout: 10000 })
    await page.waitForFunction((bn) => document.querySelector('.jf--page input[placeholder*="VBAK"]')?.value === bn, NAME('B'), { timeout: 15000 })
    eq(new URL(page.url()).pathname, `/jobs/${B.id}`, '确认后 URL 为 B')
    eq(await nameInput().inputValue(), NAME('B'), '确认后加载 B 的数据')
    eq((await readRoot()).jobId, String(B.id), 'data-job-id 为 B')
    // B dirty → 切 /jobs/new（编辑新任务，同组件复用）
    await fillName('B 切新建前未保存')
    await fireRouterPush('/jobs/new')
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    await clickConfirm('放弃修改')
    await page.waitForURL(/\/jobs\/new(\?|$)/, { timeout: 10000 })
    await page.waitForFunction(() => document.querySelector('.jf--page input[placeholder*="VBAK"]')?.value === '', null, { timeout: 15000 })
    eq((await readRoot()).dirty, '0', '新建页初始 clean')
    eq((await readRoot()).jobId, '', '新建页无 job id')
    // 新建页 dirty → 切 B
    await fillName('new 切B前未保存')
    await fireRouterPush(`/jobs/${B.id}`)
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    await clickConfirm('放弃修改')
    await page.waitForFunction((bn) => document.querySelector('.jf--page input[placeholder*="VBAK"]')?.value === bn, NAME('B'), { timeout: 15000 })
    eq(new URL(page.url()).pathname, `/jobs/${B.id}`, '新建 → 编辑确认后到 B')
    const writes = reqsSince(mark).filter((r) => /^\/api\/jobs(\/\d+)?$/.test(r.path) && r.method !== 'GET')
    eq(writes.length, 0, '切任务过程不应写服务端')
    return 'A→B 取消留在 A；确认后加载 B；B→new、new→B 均经确认且数据不串'
  })

  // =========================================================================
  // JOB-SAFE-05 / 06：只改 upstreamIds 也 dirty；取消保留依赖与滚动
  // =========================================================================
  setGroup('JOB-SAFE 05/06 仅依赖 dirty + 取消保留')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-05/06', '只改 upstreamIds → dirty；侧栏离开触发确认；取消后依赖勾选、滚动位置、焦点保持', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    const mark = reqLog.length
    eq((await readRoot()).dirty, '0', '初始 clean')
    const cb = page.locator(`[data-upstream-id="${B.id}"]`)
    await cb.scrollIntoViewIfNeeded()
    await cb.check({ force: true })
    await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-dirty') === '1', null, { timeout: 5000 })
    const r = await readRoot()
    eq(r.dirty, '1', '仅改依赖后 dirty')
    eq(r.bodyDirty, '0', '主体应保持 clean')
    assert((await page.locator('.jf--page .jf-dirty').innerText()).includes('有未保存修改'), '未显示未保存标记')
    await scrollDepsArea()
    await page.evaluate(() => {
      const v = document.querySelector('main.view')
      if (v) v.scrollTop = Math.min(Math.max(180, v.scrollTop), Math.max(0, v.scrollHeight - v.clientHeight))
    })
    const scrollBefore = (await readScroll()).top
    assert(scrollBefore > 0, `依赖区域应滚动可见后才离开，scrollTop=${scrollBefore}`)
    const scrollDetailBefore = JSON.stringify((await readScroll()).out.filter((x) => x.top > 0))
    await page.locator('.nav a[href="/mv"]').click()
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    const msg = await confirmText()
    assert(msg.includes('上游依赖的修改还没保存'), `确认说明应指出仅依赖未保存：${msg.slice(0, 100)}`)
    await clickConfirm('继续编辑')
    await sleep(350)
    eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '取消后 URL 不变')
    assert(await cb.isChecked(), '取消后依赖勾选保持')
    eq((await readRoot()).dirty, '1', '取消后仍 dirty')
    const scrollAfter = (await readScroll()).top
    eq(scrollAfter, scrollBefore, 'scrollTop 保持')
    eq(JSON.stringify((await readScroll()).out.filter((x) => x.top > 0)), scrollDetailBefore, '所有滚动容器位置保持')
    const ae = await page.evaluate(() => {
      const a = document.activeElement
      return { tag: a?.tagName || '', href: a?.getAttribute?.('href') || '', text: (a?.textContent || '').trim().slice(0, 20) }
    })
    assert(ae.tag !== 'BODY', `取消后焦点不应落回 body：${JSON.stringify(ae)}`)
    await page.locator('.nav a[href="/mv"]').click()
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    await clickConfirm('放弃修改')
    await page.waitForURL(/\/mv(\?|$)/, { timeout: 8000 })
    await sleep(200)
    eq((await readDeps(A.id)).join(','), '', '放弃后服务端依赖未变')
    const writes = reqsSince(mark).filter((r) => /^\/api\/jobs(\/\d+)?$/.test(r.path) && r.method !== 'GET')
    eq(writes.length, 0, '放弃离开不应写服务端')
    return `仅依赖 dirty；取消后勾选保持、scrollTop=${scrollBefore} 保持、焦点=${ae.tag}[${ae.href}]；放弃后服务端依赖仍为 []`
  })

  // =========================================================================
  // JOB-SAFE-08：依赖 GET 500 → 主体保存成功、不 PUT 依赖、原依赖不变
  // =========================================================================
  setGroup('JOB-SAFE 08 依赖 GET 500')
  await resetJob(A.id, { name: NAME('A'), deps: [B.id] })
  await check('JOB-SAFE-08', '依赖 GET 500 → 状态 error / 控件禁用 / 重试入口；保存主体成功但不 PUT 依赖，服务端旧依赖不变', async () => {
    const pat = `**/api/jobs/${A.id}/deps`
    const depsPut = []
    const handler = async (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟依赖读取失败' }) })
      }
      depsPut.push(route.request().postData())
      return route.continue()
    }
    await page.route(pat, handler)
    try {
      await openEdit(A.id)
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-state') === 'error', null, { timeout: 10000 })
      const errBox = page.locator('.jf--page [data-deps-error]')
      await errBox.waitFor({ timeout: 5000 })
      const errTxt = (await errBox.innerText()).replace(/\s+/g, ' ')
      assert(errTxt.includes('读取失败'), `错误块=${errTxt}`)
      assert(errTxt.includes('读取成功后才能编辑'), `缺少读取成功后才能编辑提示=${errTxt}`)
      assert(await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).isDisabled(), '依赖控件应禁用')
      await fillName('A 依赖500已保存')
      await page.locator('.jf--page [data-action="save"]').click()
      await page.waitForSelector('.jf--page [data-save-notice]', { timeout: 10000 })
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-saving') === '0', null, { timeout: 10000 })
      const notice = (await page.locator('.jf--page [data-save-notice]').innerText()).replace(/\s+/g, ' ')
      assert(notice.includes('任务主体已保存') && notice.includes('上游依赖读取失败'), `保存提示=${notice}`)
      eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '依赖未就绪时保存后应留在编辑页')
      eq(depsPut.length, 0, '依赖 GET 失败时绝不能 PUT 依赖')
      eq((await findJob(A.id)).name, 'A 依赖500已保存', '任务主体应已保存')
      eq((await readDeps(A.id)).join(','), String(B.id), '服务端旧依赖应保持不变')
      eq((await page.locator('.jf--page [data-deps-error]').count()), 1, '依赖错误应仍可见')
      await page.unroute(pat, handler)
      await page.locator('.jf--page [data-deps-action="retry-load"]').click()
      await waitDepsLoaded()
      assert(await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).isChecked(), '重试成功后回填旧依赖')
      assert((await page.locator('.jf--page [data-deps-error]').count()) === 0, '重试成功后错误消失')
      eq((await readRoot()).dirty, '0', '重试成功后应 clean')
      return `error 状态 + 禁用 + 重试；保存后主体已更新、PUT 依赖 ${depsPut.length} 次、服务端依赖仍 [${B.id}]；重试读取成功后回填`
    } finally {
      await page.unroute(pat, handler).catch(() => {})
    }
  })

  // =========================================================================
  // JOB-SAFE-09：依赖 GET 超时（10s 客户端超时）
  // =========================================================================
  setGroup('JOB-SAFE 09 依赖 GET 超时')
  await resetJob(A.id, { name: NAME('A'), deps: [B.id] })
  await check('JOB-SAFE-09', '依赖 GET 超时（>10s）→ error / 禁用 / 超时提示；保存主体成功且不 PUT 依赖，迟到响应不覆盖状态与旧依赖', async () => {
    const pat = `**/api/jobs/${A.id}/deps`
    const depsPut = []
    const handler = async (route) => {
      if (route.request().method() === 'GET') {
        await sleep(12000)
        try {
          return await route.fulfill({ json: { job_id: A.id, upstream: [{ id: B.id }], downstream: [] } })
        } catch {
          return
        }
      }
      depsPut.push(route.request().postData())
      return route.continue()
    }
    await page.route(pat, handler)
    try {
      const t0 = Date.now()
      await go(`/jobs/${A.id}`)
      await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-state') === 'error', null, { timeout: 15000 })
      const elapsed = Date.now() - t0
      assert(elapsed >= 9500, `应经过客户端 10s 超时，实际 ${elapsed}ms`)
      const errBox = page.locator('.jf--page [data-deps-error]')
      const errTxt = (await errBox.innerText()).replace(/\s+/g, ' ')
      assert(errTxt.includes('超时'), `应提示超时：${errTxt}`)
      assert(await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).isDisabled(), '超时后依赖控件应禁用')
      await fillName('A 依赖超时已保存')
      await page.locator('.jf--page [data-action="save"]').click()
      await page.waitForSelector('.jf--page [data-save-notice]', { timeout: 10000 })
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-saving') === '0', null, { timeout: 10000 })
      assert((await page.locator('.jf--page [data-save-notice]').innerText()).includes('任务主体已保存'), '缺少主体已保存提示')
      eq(depsPut.length, 0, '依赖超时时绝不能 PUT 依赖')
      eq((await findJob(A.id)).name, 'A 依赖超时已保存', '任务主体应已保存')
      eq((await readDeps(A.id)).join(','), String(B.id), '超时后旧依赖应保持不变')
      eq((await readRoot()).depsState, 'error', '超时后状态应为 error（迟到响应不得改为 loaded）')
      // 等迟到响应回来，再确认状态没被覆盖
      await sleep(1500)
      eq((await readRoot()).depsState, 'error', '迟到响应不得覆盖 error 状态')
      eq((await readDeps(A.id)).join(','), String(B.id), '旧依赖仍保持不变')
      await page.unroute(pat, handler)
      await page.locator('.jf--page [data-deps-action="retry-load"]').click()
      await waitDepsLoaded()
      assert(await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).isChecked(), '重试成功后回填旧依赖')
      return `等待 ${elapsed}ms 超时；主体已保存、无依赖 PUT、旧依赖 [${B.id}] 不变；迟到响应被忽略；重试成功`
    } finally {
      await page.unroute(pat, handler).catch(() => {})
    }
  })

  // =========================================================================
  // JOB-SAFE-10：显式清空上游依赖（仅在保存后清空）
  // =========================================================================
  setGroup('JOB-SAFE 10 显式清空依赖')
  await resetJob(A.id, { name: NAME('A'), deps: [B.id] })
  await check('JOB-SAFE-10', '依赖成功加载、用户明确全部取消 → 保存前服务端仍保留；保存后仅通过依赖 PUT 清空；成功跳转无二次确认', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    const cb = page.locator(`.jf--page [data-upstream-id="${B.id}"]`)
    await cb.scrollIntoViewIfNeeded()
    assert(await cb.isChecked(), '应回填旧依赖 B')
    await cb.uncheck({ force: true })
    await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-dirty') === '1', null, { timeout: 5000 })
    eq((await readDeps(A.id)).join(','), String(B.id), '保存前服务端依赖不应被清空')
    await installConfirmObserver()
    const mark = reqLog.length
    await page.locator('.jf--page [data-action="save"]').click()
    await page.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
    await sleep(300)
    eq(await confirmSeen(), 0, '保存成功后的路由跳转不应再弹未保存确认')
    eq((await readDeps(A.id)).join(','), '', '保存后服务端依赖应清空')
    const depsPuts = reqsSince(mark).filter((r) => r.method === 'PUT' && r.path === `/api/jobs/${A.id}/deps`)
    eq(depsPuts.length, 1, '应只 PUT 一次依赖')
    assert(/\[.*\]/.test(depsPuts[0].post || ''), '缺依赖 PUT body')
    eq(JSON.parse(depsPuts[0].post).upstream.length, 0, '依赖 PUT 应为空数组')
    return '保存前服务端仍 [B]；保存后 PUT upstream=[] → 服务端 []；自动跳转无额外确认'
  })

  // =========================================================================
  // JOB-SAFE-11：依赖单项新增/删除回读
  // =========================================================================
  setGroup('JOB-SAFE 11 依赖单项增删回读')
  await resetJob(A.id, { name: NAME('A'), deps: [B.id] })
  await check('JOB-SAFE-11', '依赖单项新增（+C）→ 回读 [B,C]；再打开单项删除（−B）→ 回读 [C]；重新打开依赖与服务端一致', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    const b = page.locator(`.jf--page [data-upstream-id="${B.id}"]`)
    const c = page.locator(`.jf--page [data-upstream-id="${C.id}"]`)
    await c.scrollIntoViewIfNeeded()
    assert(await b.isChecked(), '初始应勾选 B')
    await c.check({ force: true })
    await waitDirty('1')
    await page.locator('.jf--page [data-action="save"]').click()
    await page.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
    await sleep(250)
    eq((await readDeps(A.id)).join(','), [B.id, C.id].sort((x, y) => x - y).join(','), '新增后回读')
    await openEdit(A.id)
    await waitDepsLoaded()
    assert(await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).isChecked(), '重新打开 B 应勾选')
    assert(await page.locator(`.jf--page [data-upstream-id="${C.id}"]`).isChecked(), '重新打开 C 应勾选')
    await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).uncheck({ force: true })
    await waitDirty('1')
    await page.locator('.jf--page [data-action="save"]').click()
    await page.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
    await sleep(250)
    eq((await readDeps(A.id)).join(','), String(C.id), '删除 B 后回读')
    await openEdit(A.id)
    await waitDepsLoaded()
    assert(!(await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).isChecked()), '重新打开 B 应取消')
    assert(await page.locator(`.jf--page [data-upstream-id="${C.id}"]`).isChecked(), '重新打开 C 应勾选')
    return '新增 C → [B,C]；删除 B → [C]；重新打开勾选态与服务端一致'
  })

  // =========================================================================
  // JOB-SAFE-12：依赖 PUT 失败 → 持久错误 + 独立重试（不重存任务）
  // =========================================================================
  setGroup('JOB-SAFE 12 依赖 PUT 失败 + 重试')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-12', '依赖 PUT 失败：主体已保存/依赖未保存分别提示；持久错误 + 重试保存依赖；重试成功才清 dirty 且不重存主体', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A 依赖失败待重试')
    const c = page.locator(`.jf--page [data-upstream-id="${C.id}"]`)
    await c.scrollIntoViewIfNeeded()
    await c.check({ force: true })
    await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-dirty') === '1', null, { timeout: 5000 })
    const pat = `**/api/jobs/${A.id}/deps`
    let failPut = true
    let depsPutCount = 0
    const handler = async (route) => {
      if (route.request().method() === 'GET') return route.continue()
      depsPutCount++
      if (failPut) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟依赖保存失败' }) })
      return route.continue()
    }
    await page.route(pat, handler)
    try {
      const mark = reqLog.length
      await page.locator('.jf--page [data-action="save"]').click()
      await page.waitForSelector('.jf--page [data-deps-save-error]', { timeout: 10000 })
      await page.waitForFunction(() => {
        const r = document.querySelector('.jf--page')
        return r && r.getAttribute('data-saving') === '0' && r.getAttribute('data-deps-saving') === '0'
      }, null, { timeout: 10000 })
      await sleep(700)
      const r = await readRoot()
      eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '依赖失败后应留在编辑页')
      eq(r.saving, '0', '主体保存应已结束')
      eq(r.bodyDirty, '0', '主体 baseline 应已推进')
      eq(r.depsDirty, '1', '依赖应仍 dirty')
      eq(r.dirty, '1', 'isDirty 应为 true')
      const saveNotice = (await page.locator('.jf--page [data-save-notice]').innerText()).replace(/\s+/g, ' ')
      assert(saveNotice.includes('任务主体已保存，但上游依赖尚未保存'), `提示=${saveNotice}`)
      const depsErr = (await page.locator('.jf--page [data-deps-save-error]').innerText()).replace(/\s+/g, ' ')
      assert(depsErr.includes('模拟依赖保存失败'), `依赖错误=${depsErr}`)
      const retryBtn = page.locator('.jf--page [data-deps-action="retry-save"]')
      assert((await retryBtn.innerText()).includes('重试保存依赖'), '缺少重试保存依赖按钮')
      eq((await findJob(A.id)).name, 'A 依赖失败待重试', '主体应已保存')
      eq((await readDeps(A.id)).join(','), '', '依赖 PUT 失败后服务端依赖应仍为空')
      const since = reqsSince(mark)
      const bodyPuts = countReqs(since, 'PUT', new RegExp(`^/api/jobs/${A.id}$`))
      eq(bodyPuts, 1, '应只 PUT 一次主体')
      eq(depsPutCount, 1, '依赖 PUT 第一次应失败')
      // 持久可见：再等一会仍在
      await sleep(600)
      assert((await page.locator('.jf--page [data-deps-save-error]').count()) === 1, '依赖错误应持久可见（不只 toast）')
      // 重试：只 PUT 依赖
      failPut = false
      await retryBtn.click()
      await page.waitForFunction(() => {
        const r = document.querySelector('.jf--page')
        return r && r.getAttribute('data-deps-dirty') === '0' && r.getAttribute('data-saving') === '0' && r.getAttribute('data-deps-saving') === '0'
      }, null, { timeout: 10000 })
      await sleep(300)
      eq((await page.locator('.jf--page [data-deps-save-error]').count()), 0, '重试成功后依赖错误应消失')
      eq((await page.locator('.jf--page [data-save-notice]').count()), 0, '重试成功后顶部依赖提示应消失')
      eq((await readRoot()).dirty, '0', '重试成功后 dirty 清除')
      eq((await page.locator('.jf--page .jf-dirty').count()), 0, '未保存标记应消失')
      eq((await readDeps(A.id)).join(','), String(C.id), '重试成功后依赖应写入 [C]')
      const since2 = reqsSince(mark)
      eq(countReqs(since2, 'PUT', new RegExp(`^/api/jobs/${A.id}$`)), 1, '重试保存依赖不应重存任务主体')
      eq(depsPutCount, 2, '重试应只再 PUT 一次依赖')
      eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '重试成功不强制跳转')
      return '主体 PUT 1 次成功；依赖 PUT 失败 → 双提示 + 持久错误 + 重试按钮 + body clean / deps dirty；重试只 PUT 依赖成功 → dirty 清除、服务端 [C]'
    } finally {
      await page.unroute(pat, handler).catch(() => {})
    }
  })

  // =========================================================================
  // JOB-SAFE-13 / 15：保存延迟 2.5s → 控件锁定；并发改动仍 dirty；baseline=提交快照
  // =========================================================================
  setGroup('JOB-SAFE 13/15 保存锁 + 提交快照')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-13/15', 'PUT 延迟 2.5s：全部控件锁定；即使程序化并发改任务名，返回后仍 dirty 且不跳转；baseline 等于提交快照（改回提交值才 clean）', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A 延迟提交')
    const pat = `**/api/jobs/${A.id}`
    const handler = async (route) => {
      if (route.request().method() === 'PUT') {
        await sleep(2500)
        return route.continue()
      }
      return route.continue()
    }
    await page.route(pat, handler)
    try {
      await page.locator('.jf--page [data-action="save"]').click()
      await sleep(450)
      const locked = await page.evaluate(() => {
        const q = (s) => document.querySelector(s)
        const qa = (s) => Array.from(document.querySelectorAll(s))
        const barBtns = qa('.jf--page .jf-actionbar-btns button')
        return {
          rootLocked: q('.jf--page')?.getAttribute('data-form-locked'),
          saving: q('.jf--page')?.getAttribute('data-saving'),
          name: !!q('.jf--page input[placeholder*="VBAK"]')?.disabled,
          src: !!q('.jf--page select')?.disabled,
          targetDb: !!qa('.jf--page label.jf-f').find((l) => l.textContent.includes('目标库'))?.querySelector('input')?.disabled,
          cron: !!q('.jf--page input[placeholder*="*/15"]')?.disabled,
          enabled: !!q('.jf--page .jf-check input[type=checkbox]')?.disabled,
          sbDisabledAttr: q('.jf--page .sb')?.getAttribute('data-sb-disabled'),
          sbInput: !!q('.jf--page .sb-input')?.disabled,
          sbRows: qa('.jf--page .sb-row').every((b) => b.disabled),
          ttInput: !!q('.jf--page .tt-input')?.disabled,
          ttToggle: !!q('.jf--page .tt-toggle')?.disabled,
          tcWhere: !!q('.jf--page .tc-where-input')?.disabled,
          tcColToggle: !!q('.jf--page .tc-coltoggle')?.disabled,
          tcRemove: !!q('.jf--page .tc-remove')?.disabled,
          tcSegs: qa('.jf--page .tc .seg').every((b) => b.disabled),
          chipsX: qa('.jf--page .jf-chip-x').every((b) => b.disabled),
          clearAll: !!q('.jf--page .jf-remove-txt')?.disabled,
          upstream: qa('.jf--page [data-upstream-id]').every((b) => b.disabled),
          barBtns: barBtns.map((b) => b.disabled),
          barTexts: barBtns.map((b) => (b.textContent || '').trim()),
        }
      })
      eq(locked.rootLocked, '1', 'data-form-locked')
      eq(locked.saving, '1', 'data-saving')
      const checks = ['name', 'src', 'targetDb', 'cron', 'enabled', 'sbInput', 'ttInput', 'ttToggle', 'tcWhere', 'tcColToggle', 'tcRemove', 'clearAll', 'upstream']
      const off = checks.filter((k) => !locked[k])
      assert(off.length === 0, `这些控件保存期间未禁用：${off.join(',')}`)
      eq(locked.sbDisabledAttr, '1', 'SourceBrowser disabled 属性')
      assert(locked.sbRows && locked.tcSegs && locked.chipsX, '列表行/分段按钮/移除 chip 应禁用')
      assert(locked.barBtns.length >= 5 && locked.barBtns.every(Boolean), `底栏按钮应全部禁用：${JSON.stringify(locked.barTexts)}`)
      assert(locked.barTexts.some((t) => t.includes('保存中')), `保存按钮应显示保存中：${locked.barTexts}`)
      // 程序化并发修改（模拟未来解除锁定策略）：直接改 input 并派发 input 事件
      await page.evaluate(() => {
        const el = document.querySelector('.jf--page input[placeholder*="VBAK"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, 'A 保存期间并发修改')
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })
      // 等保存完成（不跳转）
      await page.waitForFunction(() => {
        const r = document.querySelector('.jf--page')
        return r && r.getAttribute('data-saving') === '0' && r.getAttribute('data-running') === '0'
      }, null, { timeout: 15000 })
      await sleep(600)
      eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '并发修改仍在时应留在编辑页，不自动跳转')
      const r = await readRoot()
      eq(r.dirty, '1', '并发修改仍应为 dirty')
      eq(r.bodyDirty, '1', '主体 dirty 应保持')
      eq(await nameInput().inputValue(), 'A 保存期间并发修改', '并发输入应保留')
      assert((await page.locator('.jf--page [data-residual-notice]').count()) === 1, '应显示“保存期间检测到新的修改”提示')
      eq((await findJob(A.id)).name, 'A 延迟提交', '服务端应只保存提交时的快照')
      // 证明 baseline = 提交快照：改回提交值 → clean；再改 → dirty
      await page.evaluate(() => {
        const el = document.querySelector('.jf--page input[placeholder*="VBAK"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, 'A 延迟提交')
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-body-dirty') === '0', null, { timeout: 5000 })
      eq((await readRoot()).dirty, '0', '改回提交快照后应 clean（证明 baseline=提交快照）')
      await page.evaluate(() => {
        const el = document.querySelector('.jf--page input[placeholder*="VBAK"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, 'A 再次修改')
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-dirty') === '1', null, { timeout: 5000 })
      return '延迟 2.5s 期间 17 类控件全部禁用；并发改值后返回仍 dirty、不跳转、服务端=提交快照；改回提交值→clean，再改→dirty'
    } finally {
      await page.unroute(pat, handler).catch(() => {})
    }
  })

  // =========================================================================
  // JOB-SAFE-14：保存接口 500 → 输入保留、dirty、错误可见
  // =========================================================================
  setGroup('JOB-SAFE 14 保存 500')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-14', '保存 PUT 返回 500：输入完整保留、dirty 仍为 true、错误持久可见、不跳转、不误报成功', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A 保存失败保留')
    const pat = `**/api/jobs/${A.id}`
    const handler = (route) => {
      if (route.request().method() === 'PUT') {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟保存失败 500' }) })
      }
      return route.continue()
    }
    await page.route(pat, handler)
    try {
      await page.locator('.jf--page [data-action="save"]').click()
      await page.waitForSelector('.jf--page [data-form-banner]', { timeout: 8000 })
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-saving') === '0', null, { timeout: 8000 })
      const banner = (await page.locator('.jf--page [data-form-banner]').innerText()).replace(/\s+/g, ' ')
      assert(banner.includes('保存没有成功'), `banner 标题=${banner}`)
      assert(banner.includes('模拟保存失败 500'), `banner 错误原文=${banner}`)
      eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '保存失败应留在编辑页')
      eq(await nameInput().inputValue(), 'A 保存失败保留', '输入应保留')
      eq((await readRoot()).dirty, '1', '保存失败后仍 dirty')
      eq((await readRoot()).saving, '0', '保存中状态应复位')
      eq((await findJob(A.id)).name, NAME('A'), '服务端名称不应被改')
      assert(!(await page.locator('.jf--page [data-action="save"]').isDisabled()), '保存按钮应恢复可用')
      await sleep(500)
      assert((await page.locator('.jf--page [data-form-banner]').count()) === 1, '错误应持续可见')
      return '错误横幅含 500 原文；输入/ dirty 保留；未跳转；服务端未变'
    } finally {
      await page.unroute(pat, handler).catch(() => {})
    }
  })

  // =========================================================================
  // JOB-SAFE-18：beforeunload
  // =========================================================================
  setGroup('JOB-SAFE 18 beforeunload')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-18', 'beforeunload：clean 不拦截；dirty（含仅依赖）时 preventDefault 生效', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    const clean = await page.evaluate(() => {
      const e = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(e)
      return { dp: e.defaultPrevented, rv: e.returnValue }
    })
    eq(clean.dp, false, 'clean 时不应 preventDefault')
    await fillName('A beforeunload dirty')
    const dirty = await page.evaluate(() => {
      const e = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(e)
      return { dp: e.defaultPrevented, rv: e.returnValue }
    })
    eq(dirty.dp, true, 'dirty 时应 preventDefault')
    // 改回 baseline → clean 后再继续（避免真实 beforeunload 弹框）
    await page.evaluate((orig) => {
      const el = document.querySelector('.jf--page input[placeholder*="VBAK"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, orig)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, NAME('A'))
    await waitDirty('0')
    return `clean defaultPrevented=false；dirty defaultPrevented=true returnValue=${JSON.stringify(dirty.rv)}`
  })

  // =========================================================================
  // JOB-SAFE-15/17：正常保存成功 → baseline / 无二次确认 / 重新打开回读依赖
  // =========================================================================
  setGroup('JOB-SAFE 15/17 保存成功 baseline + 无二次确认')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('JOB-SAFE-15/17', '正常保存成功：baseline 推进、自动跳转不再弹确认（无未保存提示）；重新打开任务回填新名称与依赖；未改依赖不 PUT 依赖', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A 正常保存成功')
    await installConfirmObserver()
    const mark = reqLog.length
    await page.locator('.jf--page [data-action="save"]').click()
    await page.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
    await sleep(350)
    eq(await confirmSeen(), 0, '保存成功跳转不应出现额外确认框')
    eq((await findJob(A.id)).name, 'A 正常保存成功', '服务端名称')
    const since = reqsSince(mark)
    eq(countReqs(since, 'PUT', new RegExp(`^/api/jobs/${A.id}$`)), 1, '应 PUT 一次主体')
    eq(countReqs(since, 'PUT', new RegExp(`^/api/jobs/${A.id}/deps$`)), 0, '依赖未变不应 PUT 依赖')
    await openEdit(A.id)
    await waitDepsLoaded()
    eq(await nameInput().inputValue(), 'A 正常保存成功', '重新打开回填新名称')
    assert(!(await page.locator(`.jf--page [data-upstream-id="${B.id}"]`).isChecked()), '依赖应与最后提交（空）一致')
    eq((await readRoot()).dirty, '0', '重新打开应为 clean')
    return '无额外确认；PUT 主体 1 次 / 依赖 0 次；重新打开回填新名称与依赖；dirty=0'
  })

  // =========================================================================
  // JOB-SAFE-16：新建并试跑 → run 失败 → 不重复 POST；再次保存变 PUT
  // =========================================================================
  setGroup('JOB-SAFE 16 保存并试跑 run 失败')
  await check('JOB-SAFE-16', '/jobs/new「创建并试跑」：主体 POST 成功但 run 500 → 明确“任务已保存，但启动运行失败”、留在页面、不重复 POST；再次保存变 PUT', async () => {
    const runName = NAME('runfail')
    const runPat = '**/api/jobs/*/run'
    let runCalls = 0
    const runHandler = (route) => {
      runCalls++
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟启动失败' }) })
    }
    await page.route(runPat, runHandler)
    try {
      await go('/jobs/new')
      await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
      await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-state') === 'loaded')
      const mark = reqLog.length
      await fillName(runName)
      // 源连接默认 1；等源对象浏览器首屏
      await page.waitForSelector('.jf--page .sb-row', { timeout: 10000 })
      await page.locator('.jf--page .sb-row').first().click()
      await page.waitForSelector('.jf--page .jf-tables .tt[data-target-picker]', { timeout: 10000 })
      await page.waitForFunction(() => (document.querySelector('.jf--page .jf-actionbar-hint')?.textContent || '').includes('必填项已就绪'), null, { timeout: 8000 })
      await page.locator('.jf--page [data-action="save-run"]').click()
      await page.waitForSelector('.jf--page [data-run-error]', { timeout: 15000 })
      await page.waitForFunction(() => {
        const r = document.querySelector('.jf--page')
        return r && r.getAttribute('data-saving') === '0' && r.getAttribute('data-running') === '0'
      }, null, { timeout: 10000 })
      await sleep(400)
      const runTxt = (await page.locator('.jf--page [data-run-error]').innerText()).replace(/\s+/g, ' ')
      assert(runTxt.includes('任务已保存，但启动运行失败'), `run 错误文案=${runTxt}`)
      assert(runTxt.includes('模拟启动失败'), `run 错误原文=${runTxt}`)
      eq(new URL(page.url()).pathname, '/jobs/new', 'run 失败应留在原页面')
      const r = await readRoot()
      eq(r.saving, '0', 'saving 应结束')
      eq(r.running, '0', 'running 应结束')
      assert(!!r.jobId, '应记录 savedJobId（data-job-id）')
      const newId = Number(r.jobId)
      eq(r.dirty, '0', '主体已保存 → dirty 应为 0（run 失败不改变已保存事实）')
      const since = reqsSince(mark)
      eq(countReqs(since, 'POST', /^\/api\/jobs$/), 1, '必须只 POST 创建一次')
      eq(runCalls, 1, 'run 应只尝试一次')
      eq((await findJob(newId)).name, runName, '服务端任务应已创建')
      // 再次保存：应变成 PUT，不重新 POST
      await fillName(runName + '_改')
      await page.locator('.jf--page [data-action="save"]').click()
      await page.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
      await sleep(300)
      const since2 = reqsSince(mark)
      eq(countReqs(since2, 'POST', /^\/api\/jobs$/), 1, '再次保存不得重新 POST 创建任务')
      eq(countReqs(since2, 'PUT', new RegExp(`^/api/jobs/${newId}$`)), 1, '再次保存应 PUT 原任务')
      eq(runCalls, 1, '再次保存不应重复 run')
      eq((await findJob(newId)).name, runName + '_改', '服务端任务应更新')
      return `run 失败提示正确并留在 /jobs/new；POST 1 次；再次保存 PUT ${newId} 成功，POST 仍 1 次、run 仍 1 次`
    } finally {
      await page.unroute(runPat, runHandler).catch(() => {})
    }
  })

  // =========================================================================
  // 页面「返回任务列表」按钮：requestClose → emit close → router.push → guard 只放行一次，不二次确认
  // =========================================================================
  setGroup('JOB 返回按钮一次性放行')
  await resetJob(A.id, { name: NAME('A'), deps: [] })
  await check('BACK-BTN', '脏页面点「返回任务列表」：只弹一次确认；确认后 guard 一次性放行；下次进入再 dirty 仍受保护（非永久 allowLeave）', async () => {
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A 返回按钮未保存')
    await installConfirmObserver()
    const mark = reqLog.length
    await page.getByRole('button', { name: '返回任务列表' }).click()
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), '返回按钮未触发确认')
    await clickConfirm('放弃修改')
    await page.waitForURL(/\/jobs(\?|$)/, { timeout: 10000 })
    await sleep(500)
    eq(await confirmSeen(), 1, '一次离开只能弹一次确认（requestClose → router guard 不得二次确认）')
    eq((await findJob(A.id)).name, NAME('A'), '放弃返回不应写服务端')
    const writes = reqsSince(mark).filter((r) => /^\/api\/jobs(\/\d+)?$/.test(r.path) && r.method !== 'GET')
    eq(writes.length, 0, '放弃返回不应写服务端')
    // 再次进入 → dirty → 侧栏仍要被拦截（证明放行只是一次性的）
    await openEdit(A.id)
    await waitDepsLoaded()
    await fillName('A 二次进入仍受保护')
    await page.locator('.nav a[href="/connections"]').click()
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), '二次进入后离开未被保护（可能残留永久放行）')
    await clickConfirm('继续编辑')
    await sleep(200)
    eq(new URL(page.url()).pathname, `/jobs/${A.id}`, '取消后仍留在编辑页')
    // 还原为 baseline 名称，避免离开时触发真实 beforeunload
    await page.evaluate((orig) => {
      const el = document.querySelector('.jf--page input[placeholder*="VBAK"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, orig)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, NAME('A'))
    await waitDirty('0')
    return '确认框只出现 1 次；确认后到 /jobs、0 写请求；再次进入 dirty 仍被拦截（allow 已消费，无永久放行）'
  })

  // =========================================================================
  // 弹框模式：Esc / 遮罩走同一 dirty/confirm policy
  // =========================================================================
  setGroup('JOB 弹框模式 dirty 确认')
  await check('DIALOG-01', '弹框模式：改任务名后 Esc / 点遮罩都触发同一未保存确认；取消保留输入；放弃才关闭；不写服务端', async () => {
    await go('/jobs')
    await page.waitForSelector('.jobs-filter', { timeout: 15000 })
    await page.locator('.jobs-list .jobcard, .jobs-list .gcard').first().waitFor({ timeout: 15000 })
    const mark = reqLog.length
    await page.getByRole('button', { name: '新建任务', exact: true }).first().click()
    await page.waitForSelector('.jm .jf-card', { timeout: 15000 })
    await page.waitForFunction(() => document.querySelector('.jm .jf')?.getAttribute('data-deps-state') === 'loaded', null, { timeout: 10000 })
    const mName = page.locator('.jm input[placeholder*="VBAK"]').first()
    await mName.fill('qa_dialog_dirty')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), 'Esc 未触发未保存确认')
    await clickConfirm('继续编辑')
    await sleep(200)
    assert((await page.locator('.jm').count()) === 1, '取消后弹框应仍在')
    eq(await mName.inputValue(), 'qa_dialog_dirty', '取消后弹框输入保留')
    // 点遮罩（overlay 自身左上角）
    await page.locator('.jm-overlay').click({ position: { x: 6, y: 6 } })
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    assert((await confirmTitle()).includes('放弃未保存的修改'), '遮罩未触发未保存确认')
    await clickConfirm('继续编辑')
    await sleep(200)
    assert((await page.locator('.jm').count()) === 1, '取消遮罩确认后弹框应仍在')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.sf-confirm', { timeout: 5000 })
    await clickConfirm('放弃修改')
    await page.waitForSelector('.jm', { state: 'detached', timeout: 5000 })
    await sleep(250)
    assert((await page.locator('.sf-confirm').count()) === 0, '确认框应已关闭')
    const writes = reqsSince(mark).filter((r) => /^\/api\/jobs(\/\d+)?$/.test(r.path) && r.method !== 'GET')
    eq(writes.length, 0, '放弃弹框不应写服务端')
    return 'Esc→确认→继续编辑保留；遮罩→确认→继续编辑保留；Esc→放弃→弹框关闭；0 写请求'
  })

  // =========================================================================
  // TARGET-01 ~ 10：目标 Doris 表 picker（2500 张，服务端分页）
  // =========================================================================
  setGroup('TARGET 目标 Doris 表 picker')
  await check('TARGET-01/02/08/09/10', '自动建表：首屏 40 条/总数 2500；建议可选第 1800；精确 q=T_1800 查同名；切写入已有表后服务端搜索选中 T_1800；切连接保留配置并标记旧值不可确认', async () => {
    await go('/jobs/new')
    await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
    await page.waitForFunction(() => document.querySelector('.jf--page')?.getAttribute('data-deps-state') === 'loaded')
    await fillName(NAME('target'))
    // 源表搜索 T_1800 并加入
    await page.waitForSelector('.jf--page .sb-row', { timeout: 10000 })
    await page.locator('.jf--page input.sb-input').fill('T_1800')
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll('.jf--page .sb-row')]
      return rows.length === 1 && rows[0].textContent.includes('T_1800')
    }, null, { timeout: 8000 })
    await page.locator('.jf--page .sb-row').click()
    await page.waitForSelector('.jf--page .jf-tables .tt[data-target-picker]', { timeout: 10000 })
    const tt = page.locator('.jf--page .jf-tables .tt[data-target-picker]').first()
    const attr = (k) => tt.getAttribute(k)
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-state') === 'loaded' && el.getAttribute('data-tt-total') === '2500'
    }, null, { timeout: 10000 })
    // TARGET-01：create 模式初始也不渲染上千项；加载一页 40
    eq(await attr('data-tt-loaded'), '40', '首屏加载条数')
    eq(await attr('data-tt-total'), '2500', '总数')
    eq(await attr('data-mode'), 'create', '初始为自动建表模式')
    const reqs1 = mock.targetRequests.filter((r) => r.q === '' && r.offset === 0)
    assert(reqs1.length >= 1 && reqs1.every((r) => r.limit === 40), `首屏请求应 limit=40: ${JSON.stringify(reqs1.slice(-3))}`)
    assert(!mock.targetRequests.some((r) => r.limit >= 1000), '不得再出现一次拉 1000 条的目标表请求')
    // 展开下拉 → 只渲染 40 行
    await tt.locator('.tt-input').click()
    await tt.locator('.tt-list').waitFor({ timeout: 5000 })
    eq(await tt.locator('.tt-row').count(), 40, '下拉首屏渲染行数')
    const count1 = (await tt.locator('.tt-count').innerText()).replace(/\s+/g, ' ')
    assert(count1.includes('共 2500 张') && count1.includes('已加载 40 张'), `计数文案=${count1}`)
    // TARGET-08：自动建表默认目标表 T_1800 与目标库第 1800 张同名 → 精确查询命中并提示
    await page.waitForFunction(() => document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')?.getAttribute('data-tt-value-status') === 'found', null, { timeout: 8000 })
    const dup = tt.locator('[data-tt-hint="duplicate"]')
    await dup.waitFor({ timeout: 5000 })
    const dupTxt = (await dup.innerText()).replace(/\s+/g, ' ')
    assert(dupTxt.includes('目标库已存在同名表') && dupTxt.includes('T_1800'), `同名提示=${dupTxt}`)
    const exactReqs = mock.targetRequests.filter((r) => r.q === 'T_1800' && r.limit !== 40)
    assert(exactReqs.some((r) => r.limit === 50 && r.offset === 0), `应有 q=T_1800 精确查表请求：${JSON.stringify(mock.targetRequests.slice(-5))}`)
    // TARGET-09：自动建表建议列表可用：输入 T_18 过滤 → 命中 100 → 选中建议
    await tt.locator('.tt-input').fill('T_18')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-q') === 'T_18' && el.getAttribute('data-tt-total') === '100' && el.getAttribute('data-tt-loaded') === '40'
    }, null, { timeout: 8000 })
    assert((await tt.locator('.tt-row').count()) === 40, '搜索 T_18 首屏应 40 行')
    const firstSuggestion = (await tt.locator('.tt-row').first().innerText()).replace(/\s+/g, ' ')
    assert(firstSuggestion.includes('T_1800'), `建议首项应 T_1800：${firstSuggestion}`)
    await tt.locator('.tt-row[data-table-name="T_1800"]').click()
    await page.waitForFunction(() => document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')?.getAttribute('data-tt-value') === 'T_1800', null, { timeout: 5000 })
    eq(await page.locator('.jf--page .tc input.tt-input').first().inputValue(), 'T_1800', '选中建议后目标表名')
    // 切换到「写入已有表」：服务端搜索第 1800 张并选中
    await page.locator('.jf--page .jf-tables .tc .seg', { hasText: '写入已有表' }).click()
    await page.waitForFunction(() => document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')?.getAttribute('data-mode') === 'existing', null, { timeout: 5000 })
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-state') === 'loaded' && el.getAttribute('data-tt-total') === '2500'
    }, null, { timeout: 8000 })
    await page.waitForFunction(() => (document.querySelector('.jf--page .tc-coltoggle')?.textContent || '').includes('2 / 3 列'), null, { timeout: 8000 })
    const tt2 = page.locator('.jf--page .jf-tables .tt[data-target-picker]').first()
    await openPicker(tt2)
    eq(await tt2.locator('.tt-row').count(), 40, '已有表模式首屏 40 行')
    await tt2.locator('.tt-input').fill('T_1800')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      const rows = [...document.querySelectorAll('.jf--page .jf-tables .tt-row')]
      return el && el.getAttribute('data-tt-q') === 'T_1800' && el.getAttribute('data-tt-total') === '1' && rows.length === 1 && rows[0].getAttribute('data-table-name') === 'T_1800'
    }, null, { timeout: 8000 })
    assert(mock.targetRequests.some((r) => r.q === 'T_1800' && r.offset === 0 && r.limit === 40 && r.schema === 'warehouses'), '缺少 q=T_1800 的已有表搜索请求')
    await tt2.locator('.tt-row[data-table-name="T_1800"]').click()
    await page.waitForFunction(() => document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')?.getAttribute('data-tt-value') === 'T_1800', null, { timeout: 5000 })
    const selTxt = (await tt2.locator('[data-tt-selected]').innerText()).replace(/\s+/g, ' ')
    assert(selTxt.includes('T_1800'), `当前选中=${selTxt}`)
    // 切目标连接 → 999（Doris 2 / warehouses2）：旧结果/搜索清空、重新加载；配置保留；旧值在目标库查不到 → missing 提示（不静默清空）
    await page.locator('.jf--page label.jf-f').filter({ hasText: '目标连接' }).locator('select').selectOption('999')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-total') === '120' && el.getAttribute('data-tt-state') === 'loaded'
    }, null, { timeout: 10000 })
    await page.waitForFunction(() => document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')?.getAttribute('data-tt-value-status') === 'missing', null, { timeout: 8000 })
    eq(await attr('data-mode'), 'existing', '模式保持 existing')
    eq(await tt2.getAttribute('data-tt-value'), 'T_1800', '切连接后 target_table 仍保留')
    assert((await tt2.locator('[data-tt-selected]').innerText()).includes('T_1800'), '切连接后已选值展示仍保留')
    assert((await page.locator('.jf--page .tc-coltoggle').innerText()).includes('2 / 3 列'), '切连接后字段映射应保留（2 / 3 列）')
    const missing = tt2.locator('[data-tt-hint="missing"]')
    await missing.waitFor({ timeout: 5000 })
    const missTxt = (await missing.innerText()).replace(/\s+/g, ' ')
    assert(missTxt.includes('未找到') && missTxt.includes('可能已被删除'), `旧值缺失提示=${missTxt}`)
    assert(mock.targetRequests.some((r) => r.cid === 999 && r.schema === 'warehouses2' && r.q === '' && r.offset === 0), '切连接后应有新库首屏请求')
    assert(mock.targetRequests.some((r) => r.cid === 999 && r.q === 'T_1800'), '切连接后应有新库精确查 T_1800 请求')
    const qAfter = await tt2.getAttribute('data-tt-q')
    eq(qAfter, '', '切连接后搜索词应重置')
    // 打开下拉，确认无旧 T_ 结果残留（新库是 U_ 开头）
    await openPicker(tt2)
    const rowNames = await tt2.locator('.tt-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-table-name')))
    assert(rowNames.length === 40 && rowNames.every((n) => n.startsWith('U_')), `切连接后不应残留旧结果：${rowNames.slice(0, 3)}`)
    return `首屏 40/2500；T_18 建议命中 100 并可选中；精确 q=T_1800 命中同名提示；existing 搜 T_1800 选中；切连接 999 → 120 张/40 行 U_*、配置保留 2/3 列、旧值 missing 提示、q 重置`
  })

  await check('TARGET-03/04/05/06/07', '加载更多不重不漏；无结果空态；切回连接 3/切库清搜索并重载（旧慢响应不覆盖）；500 错误保留配置、重试恢复', async () => {
    // 承接上一项：conn=999 / warehouses2 / existing / value=T_1800；下拉当前打开
    const tt = page.locator('.jf--page .jf-tables .tt[data-target-picker]').first()
    const attr = (k) => tt.getAttribute(k)
    // 关闭再切回 conn 3（db 自动回到 warehouses；2500 张）
    await page.locator('.jf--page label.jf-f').filter({ hasText: '目标连接' }).locator('select').selectOption('3')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-total') === '2500' && el.getAttribute('data-tt-state') === 'loaded' && el.getAttribute('data-tt-loaded') === '40'
    }, null, { timeout: 10000 })
    // 打开下拉：重置后应已加载 q='' 第一页
    await openPicker(tt)
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-q') === '' && el.getAttribute('data-tt-loaded') === '40'
    }, null, { timeout: 8000 })
    // TARGET-03：连续加载更多两次 → 120 条，无重复，计数正确
    const before = mock.targetRequests.length
    await tt.locator('[data-tt-action="more"]').click()
    await page.waitForFunction(() => document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')?.getAttribute('data-tt-loaded') === '80', null, { timeout: 8000 })
    await tt.locator('[data-tt-action="more"]').click()
    await page.waitForFunction(() => document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')?.getAttribute('data-tt-loaded') === '120', null, { timeout: 8000 })
    const names = await tt.locator('.tt-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-table-name')))
    eq(names.length, 120, '加载更多后渲染行数')
    eq(new Set(names).size, 120, '加载更多后不应有重复')
    eq(names[0], 'T_0001', '首项')
    eq(names[119], 'T_0120', '第 120 项')
    const moreReqs = mock.targetRequests.slice(before)
    assert(moreReqs.some((r) => r.offset === 40 && r.limit === 40 && r.q === ''), '缺 offset=40 请求')
    assert(moreReqs.some((r) => r.offset === 80 && r.limit === 40 && r.q === ''), '缺 offset=80 请求')
    const countTxt = (await tt.locator('.tt-count').innerText()).replace(/\s+/g, ' ')
    assert(countTxt.includes('共 2500 张') && countTxt.includes('已加载 120 张'), `加载更多后计数=${countTxt}`)
    const moreTxt = (await tt.locator('[data-tt-action="more"]').innerText()).replace(/\s+/g, ' ')
    assert(moreTxt.includes('还有 2380 张'), `加载更多按钮=${moreTxt}`)
    // TARGET-04：搜索无结果 → 空态、不残留旧结果
    await tt.locator('.tt-input').fill('zzz_no_such_table')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-q') === 'zzz_no_such_table' && el.getAttribute('data-tt-total') === '0' && document.querySelectorAll('.jf--page .jf-tables .tt-row').length === 0
    }, null, { timeout: 8000 })
    const empty = tt.locator('[data-tt-empty]')
    await empty.waitFor({ timeout: 5000 })
    assert((await empty.innerText()).includes('没有匹配「zzz_no_such_table」的表'), '空态文案')
    assert((await tt.locator('.tt-count').innerText()).includes('没有命中'), '无结果计数文案')
    // 清空搜索恢复全部
    await tt.locator('.tt-clear').click()
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-q') === '' && el.getAttribute('data-tt-total') === '2500' && el.getAttribute('data-tt-loaded') === '40'
    }, null, { timeout: 8000 })
    // TARGET-06：改搜索词后切目标库 → 搜索词/页码清空并重新加载；旧响应不得覆盖
    await tt.locator('.tt-input').fill('T_18')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-q') === 'T_18' && el.getAttribute('data-tt-total') === '100'
    }, null, { timeout: 8000 })
    const dbInput = page.locator('.jf--page label.jf-f').filter({ hasText: '目标库' }).locator('input')
    await dbInput.fill('ALT_DB')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-total') === '120' && el.getAttribute('data-tt-state') === 'loaded' && el.getAttribute('data-tt-loaded') === '40'
    }, null, { timeout: 10000 })
    const rAfterDb = await readRoot()
    eq(await tt.getAttribute('data-tt-q'), '', '切库后搜索词应清空')
    eq(await tt.getAttribute('data-tt-value'), 'T_1800', '切库后 target_table 保留')
    assert((await page.locator('.jf--page .tc-coltoggle').innerText()).includes('2 / 3 列'), '切库后字段映射保留')
    assert((await page.locator('.jf--page input.tt-input').inputValue()) === '', '切库后 picker 搜索框应清空')
    const dbReq = mock.targetRequests.filter((r) => r.schema === 'ALT_DB').slice(-2)
    assert(dbReq.some((r) => r.q === '' && r.offset === 0), `切库后应从 q='' / offset=0 重载：${JSON.stringify(dbReq)}`)
    // 旧慢响应：warehouses 延迟 700ms；先触发 warehouses 请求，再切回 ALT_DB（快），迟到的 2500 张结果不能覆盖 120 张
    mock.delayBySchema.warehouses = 700
    await dbInput.fill('warehouses')
    await sleep(420) // 已过 debounce 180ms，warehouses 请求在途（700ms 延迟）
    await dbInput.fill('ALT_DB')
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-total') === '120' && el.getAttribute('data-tt-state') === 'loaded' && el.getAttribute('data-tt-q') === ''
    }, null, { timeout: 10000 })
    await sleep(1000) // 等迟到的 warehouses 响应回来
    eq(await tt.getAttribute('data-tt-total'), '120', '迟到的旧库响应不得覆盖新库结果')
    eq(await tt.getAttribute('data-tt-loaded'), '40', '迟到响应后加载数仍 40')
    delete mock.delayBySchema.warehouses
    await openPicker(tt)
    const afterStale = await tt.locator('.tt-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-table-name')))
    assert(afterStale.every((n) => n.startsWith('U_')), `迟到响应后不应出现旧库 T_ 行：${afterStale.slice(0, 3)}`)
    // TARGET-07：目标表接口 500 → 错误可见 + 重试；target_table / 映射保留
    mock.failSchemas.add('FAIL_DB')
    await dbInput.fill('FAIL_DB')
    const errBlock = tt.locator('[data-tt-state-block="error"]')
    await errBlock.waitFor({ timeout: 10000 })
    const errTxt = (await errBlock.innerText()).replace(/\s+/g, ' ')
    assert(errTxt.includes('读取目标表失败') && errTxt.includes('FAIL_DB'), `错误块=${errTxt}`)
    eq(await tt.getAttribute('data-tt-value'), 'T_1800', '接口失败后 target_table 保留')
    assert((await tt.locator('[data-tt-selected]').innerText()).includes('T_1800'), '接口失败后已选值展示保留')
    assert((await page.locator('.jf--page .tc-coltoggle').innerText()).includes('2 / 3 列'), '接口失败后字段映射保留')
    assert((await readRoot()).dirty === '1', '切库/失败后表单仍 dirty')
    mock.failSchemas.delete('FAIL_DB')
    await errBlock.locator('[data-tt-action="retry"]').click()
    await page.waitForFunction(() => {
      const el = document.querySelector('.jf--page .jf-tables .tt[data-target-picker]')
      return el && el.getAttribute('data-tt-total') === '120' && el.getAttribute('data-tt-state') === 'loaded' && el.getAttribute('data-tt-loaded') === '40'
    }, null, { timeout: 10000 })
    eq(await tt.locator('[data-tt-state-block="error"]').count(), 0, '重试成功后错误应消失')
    eq(await tt.getAttribute('data-tt-value'), 'T_1800', '重试成功后 target_table 仍保留')
    assert((await page.locator('.jf--page .tc-coltoggle').innerText()).includes('2 / 3 列'), '重试成功后字段映射仍保留')
    return '加载更多 40→80→120（无重、offset 40/80）；无结果空态+计数；切库清搜索/重载+旧慢响应不覆盖；500 错误可见、重试恢复，target_table 与映射全程保留'
  })

  // =========================================================================
  // 汇总
  // =========================================================================
  const passed = results.filter((r) => r.ok).length
  const failed = results.length - passed
  console.log(`\n===== 合计 ${passed}/${results.length} PASS, ${failed} FAIL =====`)
  if (pageErrors.length) console.log('pageErrors:', pageErrors.slice(0, 10))
  if (browserDialogs.length) console.log('browserDialogs:', browserDialogs.slice(0, 10))
} catch (e) {
  console.error('FATAL', e)
} finally {
  let leftover = []
  let browserVersion = null
  try {
    browserVersion = browser.version()
  } catch {
    /* optional */
  }
  try {
    leftover = await cleanup()
  } catch (e) {
    console.error('cleanup error', e)
  }
  try {
    await browser.close()
  } catch {
    /* ignore */
  }
  // 任务书：清理失败 / 页面 JS error / 原生 alert-confirm-prompt 都必须让结果失败并留证据。
  if (leftover.length) {
    results.push({ group: 'GLOBAL', id: 'JOB-GLOBAL-CLEANUP', name: 'QA 临时任务清理干净', ok: false, detail: `仍残留: ${leftover.join(', ')}`, ms: 0 })
  }
  if (pageErrors.length) {
    results.push({ group: 'GLOBAL', id: 'JOB-GLOBAL-PAGEERR', name: '全流程无页面 JS 异常', ok: false, detail: pageErrors.slice(0, 3).join(' | '), ms: 0 })
  }
  const nativeDialogs = browserDialogs.filter((d) => !String(d).startsWith('beforeunload'))
  if (nativeDialogs.length) {
    results.push({ group: 'GLOBAL', id: 'JOB-GLOBAL-NATIVE', name: '未触发原生 alert/confirm/prompt', ok: false, detail: nativeDialogs.slice(0, 3).join(' | '), ms: 0 })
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
        audit_schema: 'data2x.frontend-job-safety/v1',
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
        leftoverIds: leftover,
      },
      null,
      2,
    ),
    'utf8',
  )
  console.log('JSON:', OUT)
  if (failed > 0) process.exitCode = 1
}
