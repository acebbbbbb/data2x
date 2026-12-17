#!/usr/bin/env node
/**
 * DATA2X 前端交互回归（真实浏览器 / Playwright + 系统 Edge）。
 *
 * 与 scripts/frontend_audit.mjs 互补：
 *   - frontend_audit.mjs 管 5 个视口的布局、材质、导航、横向溢出、登录流程；
 *   - 本脚本管「行为」：未保存保护、删除确认与键盘菜单、任务列表筛选/分页、
 *     同步历史三类详情与按天翻页、数据契约三级级联、设置分区状态保持。
 *
 * 用法（先 `cd web && npm run build`，并启动 data2x 服务）：
 *   node scripts/frontend_behavior.mjs --base=http://127.0.0.1:18877 \
 *        --json=docs/audit/frontend-behavior.json
 *
 * 安全：脚本只针对本地 QA 库。涉及建模的用例会创建/删除 `qa_ui_probe*` 两个临时模型；
 * DataHealth 的 schema/表列表与 Runs 的 view 记录用 page.route 拦截成确定性数据，
 * 不连接任何真实 HANA/Doris。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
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
  normalizeRepoRel,
  EVIDENCE_OUTPUT_EXCLUDES,
} from './lib/audit-meta.mjs'
import { createHttpAuditor, buildAllowlistRules, instrumentPageRoutes } from './lib/http-audit.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=')
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)]
  }),
)
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
// 默认输出到 -final，避免误覆盖旧证据 docs/audit/frontend-behavior.json。
const OUT = path.resolve(args.json || 'docs/audit/frontend-behavior-final.json')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const QA_ALLOW =
  args['qa-allow-unreachable-doris'] === '1' ||
  args['qa-allow-unreachable-doris'] === 'true' ||
  process.env.DATA2X_QA_ALLOW_UNREACHABLE_DORIS === '1'
const AUTH_MODE = String(args['auth-mode'] || process.env.DATA2X_AUTH_MODE || 'off').toLowerCase() === 'on' ? 'on' : 'off'
const BEHAVIOR_CONTEXT = {
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  color_scheme: 'light',
  device_scale_factor: 1,
  reduced_motion: 'no-preference',
  headless: true,
  extra_viewports_tested: ['768x1024', '390x844'],
}

const pwInfo = loadPlaywright()
const pw = pwInfo.pw
const results = []
const failures = []
let currentGroup = 'general'

function group(name) {
  currentGroup = name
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

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}

function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label || 'value'}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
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
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${text.slice(0, 160)}`)
  return data
}

async function waitFor(fn, timeout = 8000, interval = 100) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      last = await fn()
      if (last) return last
    } catch {
      /* 重试 */
    }
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new Error(`等待超时（${timeout}ms）`)
}

function pagePath(page) {
  try {
    const u = new URL(page.url())
    return u.pathname + u.search
  } catch {
    return ''
  }
}

const main = async () => {
  const startedAt = new Date().toISOString()
  const sourceExcludes = [...EVIDENCE_OUTPUT_EXCLUDES, OUT]
  const sourceStart = collectSourceState({ exclude: sourceExcludes })
  const localStart = collectLocalWebDist()
  const servedStart = await collectServedFrontend(BASE, { assetPaths: localStart.assets.map((a) => a.path) })
  const servedLocalStart = compareServedToLocal(servedStart, localStart)
  let httpResult = null
  const auditWarnings = []
  let browser
  let browserVersion = null
  let context
  let page
  let pageErrors = []
  let browserDialogs = []
  let requests = []
  let viewportLabel = '1440x900'
  try {
    browser = await pw.chromium.launch({
      headless: true,
      executablePath: existsSync(EDGE) ? EDGE : undefined,
      args: ['--disable-gpu', '--force-device-scale-factor=1'],
    })
    browserVersion = browser.version()
    context = await browser.newContext(BEHAVIOR_CONTEXT)
    page = await context.newPage()
  } catch (e) {
    // 启动失败：写出带 source 快照的 fatal 报告（exit 2），避免旧的通过 JSON 被误读。
    const fatal = {
      audit_schema: 'data2x.frontend-behavior/v2',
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
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  page.on('dialog', async (d) => {
    browserDialogs.push(`${d.type()}: ${d.message().slice(0, 120)}`)
    await d.accept().catch(() => {})
  })
  page.on('request', (r) => requests.push(r.url()))

  const auditor = createHttpAuditor({
    base: BASE,
    name: 'behavior',
    allowlist: buildAllowlistRules({ authMode: AUTH_MODE, qaAllowUnreachableDoris: QA_ALLOW }),
    authMode: AUTH_MODE,
    qaAllowUnreachableDoris: QA_ALLOW,
    getContext: () => ({ route: pagePath(page), page: pagePath(page), group: currentGroup, viewport: viewportLabel }),
  })
  await auditor.attach(page)
  // 记录 page.route.fulfill 的响应（mocked=true），避免把 mock 的 200 当成真实后端成功。
  instrumentPageRoutes(page, auditor)

  // ── QA 元数据 fixture（page.route mock，不是白名单；返回确定性 200，审计 JSON 标 mocked=true）──
  // QA 库的内网 HANA/Doris 不可达或存储口令不可解密（真实请求会 500）。行为用例只验证前端，
  // 这些元数据用 route.fulfill。更具体的 P2-03 / P2-11 mock 在其 block 内后注册（Playwright LIFO 优先）。
  // 注意：不 mock /api/users、/api/perms/me、/api/auth/* 等认证/权限端点（401 必须真实暴露）。
  // 用 RegExp 而不是与 P2-03/P2-11 相同的字符串 pattern：Playwright 的 page.unroute(pattern) 会移除
  // “相同 pattern 字符串”的全部 handler（含后注册的全局兜底），用 RegExp 可保证测试 block 结束后
  // 全局 fixture 仍然生效（P2-03 的 `**/api/jobs/column-map`、P2-11 的 `**/api/connections/*/schemas` 等 unroute 不会误删）。
  await page.route(/\/api\/connections\/\d+\/schemas(?:\?|$)/, async (route) => {
    const u = new URL(route.request().url())
    if (!/\/schemas$/.test(u.pathname)) return route.continue()
    const m = u.pathname.match(/\/api\/connections\/(\d+)\/schemas$/)
    const id = m ? Number(m[1]) : 0
    if (id === 1) return route.fulfill({ json: ['SAPDATA'] })
    if (id === 6) return route.fulfill({ json: ['SAPHANADB'] })
    if (id === 3) return route.fulfill({ json: ['warehouses', 'QA_UI_TEST'] })
    return route.continue()
  })
  await page.route(/\/api\/jobs\/column-map(?:\?|$)/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    return route.fulfill({
      json: {
        columns: [{ name: 'MANDT', source_type: 'NVARCHAR(3)', doris_type: 'VARCHAR(3)', nullable: false, key: true, comment: '客户端' }],
        key_columns: ['MANDT'],
      },
    })
  })
  await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables(?:\/|\?|$)/, async (route) => {
    const u = new URL(route.request().url())
    if (/\/columns$/.test(u.pathname)) return route.continue()
    return route.fulfill({ json: { total: 0, items: [] } })
  })

  const go = async (url) => {
    // 仅 instrumentation：切换页面前等在途请求静默，避免把正常在途响应记到下一页；不改变任何用例行为。
    await auditor.waitForIdle({ quietMs: 120, timeoutMs: 1500 })
    auditor.markNavigation(BASE + url)
    await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForSelector('main.view', { timeout: 20000 })
  }
  const confirmTitle = async () => (await page.locator('.sf-confirm h2').innerText()).trim()
  const clickConfirm = async (text) => {
    await page.locator('.sf-confirm .sheet-foot button', { hasText: text }).click()
    await page.waitForSelector('.sf-confirm', { state: 'detached', timeout: 5000 })
  }

  try {
    /* =====================================================================
     * P3-03 版本号：来自 /api/health
     * ===================================================================== */
    group('P3-03 版本号动态化')
    {
      const health = await api('GET', '/api/health')
      await go('/')
      await page.waitForSelector('.version-pill')
      // 版本徽标是 onMounted 异步取 /api/health 后回填的：等占位符「…」被真实版本替换后再做精确断言。
      // 这是等待异步回包（高负载下需要），不是放宽断言：超时未回填仍失败，且下面仍逐字比对 version。
      await page.waitForFunction(
        () => {
          const t = (document.querySelector('.version-pill')?.textContent || '').trim()
          return t !== '' && t !== '…' && t !== '...'
        },
        null,
        { timeout: 10000 },
      )
      await check('P3-03', '版本徽标与 /api/health 的 version 一致', async () => {
        const pill = (await page.locator('.version-pill').innerText()).trim()
        eq(pill, `v${String(health.version).replace(/^v/i, '')}`, 'version-pill')
        return `pill=${pill}`
      })
    }

    /* =====================================================================
     * P2-01 任务编辑器：弹框与 /jobs/new 使用同一套 JobForm
     * ===================================================================== */
    group('P2-01 统一任务编辑器')
    const jobs = await api('GET', '/api/jobs')
    // 测试数据稳定性：优先选非 `qa_*` 的种子任务（job-core/其它测试的 qa_jc_* 临时任务可能并发创建/清理，
    // 若选中它们会导致 P2-01f / P2-05c 的 sampleJob/token 在运行中途失效）。断言与测试意图不变。
    const sampleJob = jobs.find((j) => j && j.id && j.name && !/^qa_/i.test(j.name)) || jobs.find((j) => j && j.id && j.name)
    {
      await go('/jobs')
      await page.waitForSelector('.jobs-filter')
      await page.locator('.jobs-list .jobcard, .jobs-list .gcard').first().waitFor({ timeout: 15000 })
      await page.getByRole('button', { name: '新建任务', exact: true }).click()
      await page.waitForSelector('.jm .jf')
      await page.waitForSelector('.jm .jf-card')
      const modalTitles = (await page.locator('.jm .jf-card .card-title').allInnerTexts()).map((s) => s.trim())
      const modalLabels = (await page.locator('.jm .jf-l').allInnerTexts()).map((s) => s.replace(/\s+/g, ' ').trim())
      await check('P2-01a', '列表入口打开的任务弹框包含完整分区（任务与数据源 / 选择源表 / 调度 / 策略）', async () => {
        assert(modalTitles.length >= 4, `分区数=${modalTitles.length}`)
        for (const t of ['任务与数据源', '选择源表', '调度与启用', '写入与失败策略']) {
          assert(modalTitles.some((x) => x.includes(t)), `缺少分区「${t}」: ${modalTitles.join(' | ')}`)
        }
        for (const l of ['任务名称', '源连接', '目标连接（Doris）']) {
          assert(modalLabels.some((x) => x.includes(l)), `缺少字段「${l}」`)
        }
        return `${modalTitles.length} 个分区 / ${modalLabels.length} 个字段标签`
      })
      await page.keyboard.press('Escape')
      await page.waitForSelector('.jm', { state: 'detached', timeout: 5000 })
      // Esc 关闭后焦点应回到触发按钮（JobsModal 自己管理）
      await check('P2-01b', '任务弹框 Esc 可关闭并把焦点还给「新建任务」按钮', async () => {
        const active = await page.evaluate(() => (document.activeElement?.textContent || '').trim())
        assert(active.includes('新建任务'), `焦点=${active}`)
        return active
      })

      await go('/jobs/new')
      await page.waitForSelector('.jf--page')
      await page.waitForSelector('.jf--page .jf-card')
      await check('P2-01c', '/jobs/new 与弹框是同一套 JobForm 字段（分区、标签完全一致）', async () => {
        const pageTitles = (await page.locator('.jf--page .jf-card .card-title').allInnerTexts()).map((s) => s.trim())
        const pageLabels = (await page.locator('.jf--page .jf-l').allInnerTexts()).map((s) => s.replace(/\s+/g, ' ').trim())
        eq(JSON.stringify(pageTitles), JSON.stringify(modalTitles), '卡片分区')
        eq(JSON.stringify(pageLabels), JSON.stringify(modalLabels), '字段标签')
        return `一致：${pageTitles.length} 分区 / ${pageLabels.length} 标签`
      })
      await check('P2-01d', '/jobs/new 为新建态（工单名为空、无「有未保存修改」）', async () => {
        const name = await page.locator('.jf--page input[placeholder*="VBAK"]').first().inputValue()
        eq(name, '', '任务名输入框')
        const txt = await page.locator('.jf--page').innerText()
        assert(txt.includes('新建任务'), '缺少新建任务标识')
        assert(!txt.includes('有未保存修改'), '不应显示未保存标记')
        return '空表单'
      })
      await page.getByRole('button', { name: '返回任务列表' }).click()
      await page.waitForURL(/\/jobs(\?|$)/)
      await page.waitForSelector('.jobs-filter')
      await check('P2-01e', '/jobs/new 返回任务列表（整页外壳路由行为）', async () => {
        eq(new URL(page.url()).pathname, '/jobs', '返回后的路径')
        return '/jobs'
      })

      await go(`/jobs/${sampleJob.id}`)
      await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
      await check('P2-01f', `/jobs/${sampleJob.id} 直达编辑并回填已有任务`, async () => {
        const name = await page.locator('.jf--page input[placeholder*="VBAK"]').first().inputValue()
        eq(name, sampleJob.name, '任务名回填')
        const txt = await page.locator('.jf--page').innerText()
        assert(txt.includes('编辑现有任务'), '缺少编辑态标识')
        assert(txt.includes('保存修改'), '缺少保存修改按钮')
        const crumb = (await page.locator('.topbar .crumb').innerText()).trim()
        eq(crumb, '编辑任务', '顶栏面包屑')
        return `#${sampleJob.id} ${name}`
      })
      await page.getByRole('button', { name: '返回任务列表' }).click()
      await page.waitForURL(/\/jobs(\?|$)/)
    }

    /* =====================================================================
     * P2-03 + P2-01：源对象浏览器首屏加载/搜索/分页/切换清理；整页与弹框
     * 两个入口走同一 JobForm 都真实保存一次（只动 QA 库，完成即删除临时任务）。
     * 元数据用 page.route 返回确定性数据，不连接真实 HANA/Doris。
     * ===================================================================== */
    group('P2-03 源对象浏览器与任务创建')
    {
      const connList = await api('GET', '/api/connections')
      const srcConn = connList.find((c) => c.id === 1 && c.kind !== 'doris') || connList.find((c) => c.kind !== 'doris')
      const dstConn = connList.find((c) => c.kind === 'doris')
      assert(srcConn && dstConn, 'QA 库需要至少一个源连接与一个 Doris 连接')
      const TEMP_JOBS = ['qa_ui_probe_job', 'qa_ui_probe_job_modal']
      const cleanJobs = async () => {
        const list = await api('GET', '/api/jobs').catch(() => [])
        for (const j of list) if (TEMP_JOBS.includes(j.name)) await api('DELETE', `/api/jobs/${j.id}`).catch(() => {})
      }
      await cleanJobs()
      const sapTables = Array.from({ length: 250 }, (_, i) => ({
        schema: 'SAPDATA', name: `T${String(i + 1).padStart(3, '0')}`, kind: 'TABLE', rows: 100 + i, comment: 'QA 临时表',
      }))
      const testTables = [
        { schema: 'TEST', name: 'MARA', kind: 'TABLE', rows: 1000, comment: '物料主数据' },
        { schema: 'TEST', name: 'BSEG', kind: 'TABLE', rows: 3000, comment: '凭证行项目' },
      ]
      const columnDefs = [
        { name: 'MANDT', data_type: 'NVARCHAR', nullable: false, position: 1, length: 3, scale: null, key: true, comment: '客户端' },
        { name: 'MATNR', data_type: 'NVARCHAR', nullable: false, position: 2, length: 18, scale: null, key: true, comment: '物料号' },
      ]
      const tableRequests = []
      const routeTables = `**/api/connections/${srcConn.id}/schemas/*/tables*`
      const routeColumns = `**/api/connections/${srcConn.id}/schemas/*/tables/*/columns`
      const routeSchemas = `**/api/connections/${srcConn.id}/schemas`
      const routeColumnMap = '**/api/jobs/column-map'
      await page.route(routeTables, async (route) => {
        const u = new URL(route.request().url())
        if (/\/columns$/.test(u.pathname)) return route.continue()
        const m = u.pathname.match(/\/schemas\/([^/]+)\/tables$/)
        if (!m) return route.continue()
        const schema = decodeURIComponent(m[1])
        const q = (u.searchParams.get('q') || '').trim().toUpperCase()
        const offset = Number(u.searchParams.get('offset') || 0)
        const limit = Number(u.searchParams.get('limit') || 30)
        tableRequests.push({ schema, q, offset, limit })
        const list = schema === 'SAPDATA' ? sapTables : schema === 'TEST' ? testTables : []
        const hit = q ? list.filter((t) => t.name.toUpperCase().includes(q) || String(t.comment || '').toUpperCase().includes(q)) : list
        const total = q ? hit.length : schema === 'SAPDATA' ? 250 : list.length
        return route.fulfill({ json: { total, items: hit.slice(offset, offset + limit) } })
      })
      // 后注册的 columns 路由更具体，LIFO 优先匹配（避免被 tables* 吞掉）。
      await page.route(routeColumns, async (route) => {
        return route.fulfill({ json: columnDefs })
      })
      await page.route(routeSchemas, async (route) => route.fulfill({ json: ['SAPDATA', 'TEST'] }))
      await page.route(routeColumnMap, async (route) => {
        return route.fulfill({
          json: {
            columns: [
              { name: 'MANDT', source_type: 'NVARCHAR(3)', doris_type: 'VARCHAR(3)', nullable: false, key: true, comment: '客户端' },
              { name: 'MATNR', source_type: 'NVARCHAR(18)', doris_type: 'VARCHAR(18)', nullable: false, key: true, comment: '物料号' },
            ],
            key_columns: ['MANDT'],
          },
        })
      })
      try {
        await go('/jobs/new')
        await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
        const root = page.locator('.jf--page')
        await root.locator('label.jf-f').filter({ hasText: '任务名称' }).locator('input').fill('qa_ui_probe_job')
        await root.locator('label.jf-f').filter({ hasText: '源连接' }).locator('select').selectOption(String(srcConn.id))
        await page.waitForSelector('.jf--page .sb-row', { timeout: 10000 })

        await check('P2-03a', '选定源连接/Schema 后对象浏览器自动加载首屏（30 条/页，服务端分页）', async () => {
          const rows = await page.locator('.jf--page .sb-row').count()
          const count = (await page.locator('.jf--page .sb-count').innerText()).trim()
          const first = tableRequests.find((r) => r.schema === 'SAPDATA' && r.q === '')
          assert(rows === 30, `首屏行数=${rows}`)
          assert(count.includes('共 250 项') && count.includes('已显示 30 项'), `计数=${count}`)
          assert(!!first && first.offset === 0 && first.limit === 30, `首请求=${JSON.stringify(first)}`)
          return `${rows} 行 / ${count}`
        })
        await page.locator('.jf--page .sb-foot button', { hasText: '加载更多' }).click()
        await page.waitForFunction(() => document.querySelectorAll('.jf--page .sb-row').length === 60, null, { timeout: 6000 })
        await check('P2-03b', '「加载更多」带 offset=30 再取一页，结果累加且计数更新', async () => {
          const count = (await page.locator('.jf--page .sb-count').innerText()).trim()
          const req = tableRequests.find((r) => r.schema === 'SAPDATA' && r.q === '' && r.offset === 30)
          assert(!!req && req.limit === 30, `第二页请求=${JSON.stringify(req)}`)
          const more = (await page.locator('.jf--page .sb-foot button').innerText()).trim()
          assert(count.includes('已显示 60 项'), `计数=${count}`)
          assert(more.includes('还有 190 项'), `加载更多按钮=${more}`)
          return `60 行 / ${count} / ${more}`
        })
        await page.locator('.jf--page input.sb-input').fill('T045')
        await page.waitForFunction(() => {
          const rows = [...document.querySelectorAll('.jf--page .sb-row')]
          return rows.length === 1 && rows[0].textContent.includes('T045')
        }, null, { timeout: 5000 })
        await check('P2-03c', '服务端搜索 q=T045 收窄到 1 条（offset 回到 0），清空可恢复', async () => {
          const req = tableRequests.find((r) => r.q === 'T045')
          assert(!!req && req.offset === 0, `搜索请求=${JSON.stringify(req)}`)
          const count = (await page.locator('.jf--page .sb-count').innerText()).trim()
          assert(count.includes('共 1 项'), `计数=${count}`)
          await page.locator('.jf--page .sb-clear').click()
          await page.waitForFunction(() => document.querySelectorAll('.jf--page .sb-row').length === 30, null, { timeout: 5000 })
          return `q=T045 → ${count} → 清空恢复 30 行`
        })
        await page.locator('.jf--page .sb-row').first().click()
        await page.waitForSelector('.jf--page .jf-tables')
        await page.waitForTimeout(600)
        await page.locator('.jf--page .tc-coltoggle').click()
        await page.waitForFunction(() => (document.querySelector('.jf--page .tc-cols')?.textContent || '').includes('MATNR'), null, { timeout: 5000 })
        await check('P2-03d', '点表加入已选；列信息读取后展示字段（表选中态可见）', async () => {
          const chip = await page.locator('.jf--page .jf-chips').innerText()
          assert(chip.includes('T001'), `已选=${chip.replace(/\s+/g, ' ')}`)
          const tbl = await page.locator('.jf--page .jf-tables').innerText()
          assert(!tbl.includes('字段读取失败'), '列接口读取失败（mock 未命中）')
          assert(tbl.includes('MATNR'), '没有展示读到的字段')
          return 'T001 已选，字段含 MATNR'
        })
        // 切 Schema → 确认 → 清空已选 → 新 Schema 自动加载
        await page.locator('.jf--page label.jf-f').filter({ hasText: '源 Schema' }).locator('select').selectOption('TEST')
        await page.waitForSelector('.sf-confirm')
        const swTitle = await confirmTitle()
        await clickConfirm('切换并清空')
        await page.waitForFunction(() => {
          const rows = [...document.querySelectorAll('.jf--page .sb-row')]
          return rows.length === 2 && rows.some((r) => r.textContent.includes('MARA'))
        }, null, { timeout: 8000 })
        await check('P2-03e', '切 Schema 先确认并清空已选表；新 Schema 的表列表自动加载', async () => {
          assert(swTitle.includes('切换 Schema'), `确认标题=${swTitle}`)
          const chips = await page.locator('.jf--page .jf-chips').count()
          assert(chips === 0, `切换后仍有 ${chips} 个已选表 chip`)
          const names = await page.locator('.jf--page .sb-row .sb-name').allInnerTexts()
          assert(names.includes('MARA') && names.includes('BSEG'), `新列表=${names.join(',')}`)
          return `确认「${swTitle}」→ 已选清空 → ${names.join('/')}`
        })
        // 选择 TEST.MARA，完成目标配置并保存（整页入口）
        await page.locator('.jf--page .sb-row', { hasText: 'MARA' }).first().click()
        await page.waitForSelector('.jf--page .jf-tables')
        const pRoot = page.locator('.jf--page')
        await pRoot.locator('label.jf-f').filter({ hasText: '目标连接' }).locator('select').selectOption(String(dstConn.id))
        await pRoot.locator('label.jf-f').filter({ hasText: '目标库' }).locator('input').fill('QA_UI_TEST')
        await page.waitForFunction(() => (document.querySelector('.jf--page .jf-actionbar-hint')?.textContent || '').includes('必填项已就绪'), null, { timeout: 5000 })
        await page.locator('.jf--page .jf-actionbar-btns').getByRole('button', { name: '创建任务', exact: true }).click()
        await page.waitForURL(/\/jobs(\?|$)/, { timeout: 15000 })
        await page.waitForSelector('.jobs-filter', { timeout: 15000 })
        await check('P2-01g', '整页入口 /jobs/new 真实创建任务成功（TEST.MARA，写入 QA 库）', async () => {
          const list = await api('GET', '/api/jobs')
          const created = list.find((j) => j.name === 'qa_ui_probe_job')
          assert(!!created, '创建后在 /api/jobs 找不到任务')
          assert((created.tables || []).some((t) => t.source_table === 'MARA'), `表清单=${JSON.stringify(created.tables?.[0] || {})}`)
          eq(created.target_db, 'QA_UI_TEST', '目标库')
          return `#${created.id} · ${created.tables.length} 张表`
        })
        // 弹框入口也真实创建一次（复用同一 JobForm/保存）
        await page.getByRole('button', { name: '新建任务', exact: true }).click()
        await page.waitForSelector('.jm .jf')
        await page.waitForSelector('.jm .jf-card', { timeout: 15000 })
        const mRoot = page.locator('.jm .jf')
        await mRoot.locator('label.jf-f').filter({ hasText: '任务名称' }).locator('input').fill('qa_ui_probe_job_modal')
        await mRoot.locator('label.jf-f').filter({ hasText: '源连接' }).locator('select').selectOption(String(srcConn.id))
        await page.waitForSelector('.jm .sb-row', { timeout: 10000 })
        await mRoot.locator('.sb-row').first().click()
        await page.waitForSelector('.jm .jf-tables')
        await mRoot.locator('label.jf-f').filter({ hasText: '目标连接' }).locator('select').selectOption(String(dstConn.id))
        await mRoot.locator('label.jf-f').filter({ hasText: '目标库' }).locator('input').fill('QA_UI_TEST')
        await page.waitForFunction(() => (document.querySelector('.jm .jd-hint')?.textContent || '').includes('必填项已就绪'), null, { timeout: 5000 })
        await page.locator('.jm .jd-btns').getByRole('button', { name: '创建任务', exact: true }).click()
        await page.waitForSelector('.jm', { state: 'detached', timeout: 15000 })
        await check('P2-01h', '弹框入口「新建任务」真实创建成功（与整页同为 JobForm）', async () => {
          const list = await api('GET', '/api/jobs')
          const created = list.find((j) => j.name === 'qa_ui_probe_job_modal')
          assert(!!created, '弹框创建后在 /api/jobs 找不到任务')
          return `#${created.id} · ${created.tables.length} 张表`
        })
      } finally {
        await page.unroute(routeTables).catch(() => {})
        await page.unroute(routeColumns).catch(() => {})
        await page.unroute(routeSchemas).catch(() => {})
        await page.unroute(routeColumnMap).catch(() => {})
        await cleanJobs()
      }
    }

    /* =====================================================================
     * P2-05 任务列表：搜索 / 组合过滤 / 清空 / 分页 / URL 持久化
     * ===================================================================== */
    group('P2-05 任务列表搜索与过滤')
    {
await go('/jobs')
await page.waitForSelector('.jobs-list .jobcard, .jobs-list .gcard', { timeout: 15000 })
await page.waitForSelector('.pager')
const pagerText0 = await page.locator('.pager-info').innerText()
const totalText0 = await page.locator('.filter-foot').innerText()
const firstP1 = (await page.locator('.jobs-list .jobcard .jr-title, .jobs-list .gcard .gname').first().innerText()).trim()
const jobsRoot0 = await page.evaluate(() => {
  const r = document.querySelector('.jobs-page')
  return { loaded: Number(r?.getAttribute('data-jobs-loaded') || 0), total: Number(r?.getAttribute('data-jobs-total') || 0), pages: Number(r?.getAttribute('data-jobs-loaded-pages') || 0), hasMore: r?.getAttribute('data-jobs-has-more') === '1' }
})

await check('P2-05a', '任务列表首屏只加载第 1 页服务端 Cursor（默认 50 条/页）', async () => {
  assert(/已加载\s*\d+\s*个条目/.test(pagerText0), `分页信息=${pagerText0}`)
  assert(/共\s*\d+\s*个条目/.test(pagerText0), `总数=${pagerText0}`)
  assert(/共\s*\d+\s*个任务/.test(totalText0), `总数=${totalText0}`)
  assert(jobsRoot0.loaded > 0 && jobsRoot0.loaded <= 50, `首屏加载条目=${jobsRoot0.loaded}`)
  assert(jobsRoot0.pages === 1, `首屏已加载页数=${jobsRoot0.pages}`)
  assert(jobsRoot0.total >= jobsRoot0.loaded, `total=${jobsRoot0.total} < loaded=${jobsRoot0.loaded}`)
  assert(jobsRoot0.hasMore === (jobsRoot0.total > jobsRoot0.loaded), `has_more 与 total/loaded 不一致`)
  return `已加载 ${jobsRoot0.loaded}/${jobsRoot0.total} 个条目，page=1；${pagerText0.replace(/\s+/g, ' ').slice(0, 80)}`
})

const beforeMore = jobsRoot0.loaded
await page.locator('[data-jobs-load-more]').click()
await page.waitForFunction((n) => {
  const r = document.querySelector('.jobs-page')
  return Number(r?.getAttribute('data-jobs-loaded') || 0) > n && location.search.includes('page=2')
}, beforeMore, { timeout: 15000 })
const jobsRoot1 = await page.evaluate(() => {
  const r = document.querySelector('.jobs-page')
  return { loaded: Number(r?.getAttribute('data-jobs-loaded') || 0), pages: Number(r?.getAttribute('data-jobs-loaded-pages') || 0), hasMore: r?.getAttribute('data-jobs-has-more') === '1' }
})
const firstAfterMore = (await page.locator('.jobs-list .jobcard .jr-title, .jobs-list .gcard .gname').first().innerText()).trim()
await check('P2-05b', '加载更多：next_cursor 追加下一页、无重复，URL 记录 page=已加载页数', async () => {
  assert(jobsRoot1.loaded > beforeMore, `加载前 ${beforeMore} → 加载后 ${jobsRoot1.loaded}`)
  assert(jobsRoot1.loaded <= jobsRoot0.total, `加载条目 ${jobsRoot1.loaded} 超过 total ${jobsRoot0.total}`)
  assert(jobsRoot1.pages === 2, `已加载页数=${jobsRoot1.pages}`)
  eq(firstAfterMore, firstP1, '加载更多后首项（追加不应重排/重置）')
  const pagerText1 = (await page.locator('.pager-info').innerText()).replace(/\s+/g, ' ')
  assert(pagerText1.includes(`已加载 ${jobsRoot1.loaded} 个条目`), `分页信息=${pagerText1}`)
  return `${beforeMore} → ${jobsRoot1.loaded}/${jobsRoot0.total} 个条目；第 ${jobsRoot1.pages} 批；首项保持`
})

      // 从 API 数据中挑一个 ASCII 关键词（QA 库里的任务名带历史编码，但 ACDOCA 等标识可搜）
      const token = (sampleJob.name.match(/[A-Za-z0-9_]{4,}/) || [String(sampleJob.id)])[0]
      const p2search = page.locator('.search-inp')
      await p2search.fill(token)
      await waitFor(async () => new URL(page.url()).searchParams.get('q') === token, 6000)
      await page.waitForFunction(() => {
        const el = document.querySelector('.filter-foot')
        return el && /命中/.test(el.textContent || '')
      })
      const afterSearch = new URL(page.url()).searchParams
      const matched = Number((await page.locator('.filter-foot').innerText()).match(/命中\s*(\d+)/)?.[1] || 0)
await check('P2-05c', `搜索「${token}」：命中数收敛、URL 写入 q、页码重置为 1`, async () => {
  assert(matched > 0, '命中数为 0')
  assert(!afterSearch.has('page'), `搜索后仍带 page: ${page.url()}`)
  assert(afterSearch.get('q') === token, `URL q=${afterSearch.get('q')}`)
  const pagesNow = await page.evaluate(() => document.querySelector('.jobs-page')?.getAttribute('data-jobs-loaded-pages'))
  eq(pagesNow, '1', '搜索后已加载页数')
  return `命中 ${matched} 个任务`
})

      await page.locator('select[aria-label="按状态筛选"]').selectOption('failed')
      await waitFor(async () => new URL(page.url()).searchParams.get('status') === 'failed', 5000)
      const combo = new URL(page.url()).searchParams
      await check('P2-05d', '搜索 + 状态组合过滤：两个条件同时保留在 URL', async () => {
        eq(combo.get('q'), token, 'q')
        eq(combo.get('status'), 'failed', 'status')
        return `q=${combo.get('q')} & status=failed`
      })

      await page.locator('.reset-btn').click()
      await waitFor(async () => {
        const u = new URL(page.url())
        return u.pathname === '/jobs' && u.search === ''
      }, 5000)
      await page.waitForFunction(() => {
        const el = document.querySelector('.search-inp')
        return el && el.value === ''
      })
      await check('P2-05e', '「重置筛选」清空搜索/过滤并回到第 1 页', async () => {
        const u = new URL(page.url())
        eq(u.search, '', 'URL query')
        const txt = await page.locator('.filter-foot').innerText()
        assert(/共\s*\d+\s*个任务/.test(txt), `筛选脚注=${txt}`)
        return '已清空'
      })

      const ghost = 'zzzz_no_such_job_2026'
      await page.locator('.search-inp').fill(ghost)
      await waitFor(async () => new URL(page.url()).searchParams.get('q') === ghost, 6000)
      await page.waitForSelector('.empty-card', { timeout: 5000 })
      const emptyText = await page.locator('.empty-card').innerText()
      await check('P2-05f', '无结果时展示空状态和「清除全部筛选」入口', async () => {
        assert(emptyText.includes('没有符合筛选条件的任务'), `空状态=${emptyText.slice(0, 60)}`)
        assert((await page.locator('.empty-card .btn-primary').count()) > 0, '缺少清除按钮')
        return emptyText.replace(/\s+/g, ' ').slice(0, 80)
      })
      await page.locator('.empty-card .btn-primary').click()
      await page.waitForFunction(() => location.search === '')
      await page.waitForSelector('.jobs-list .jobcard, .jobs-list .gcard')
      await check('P2-05g', '空状态一键清除后列表恢复', async () => {
        const n = await page.locator('.jobs-list .jobcard, .jobs-list .gcard').count()
        assert(n > 0, '列表未恢复')
        return `${n} 条`
      })

      await go(`/jobs?q=${encodeURIComponent(token)}&status=disabled&size=24`)
      await page.waitForSelector('.jobs-list .jobcard, .jobs-list .gcard, .empty-card', { timeout: 15000 })
      await check('P2-05h', '刷新/直达带 query 的 URL：搜索、状态、每页条数全部回填', async () => {
        eq(await page.locator('.search-inp').inputValue(), token, '搜索框')
        eq(await page.locator('select[aria-label="按状态筛选"]').inputValue(), 'disabled', '状态')
        eq(await page.locator('select[aria-label="每页显示条数"]').inputValue(), '24', '每页条数')
        return '回填一致'
      })
    }

    /* =====================================================================
     * P2-04 / P2-06 运行历史：三类详情、键盘、按天翻页、筛选
     * ===================================================================== */
    group('P2-04 / P2-06 运行历史详情与分页')
    {
      await go('/runs?kind=table&from=2026-11-22&to=2026-11-27')
      await page.waitForSelector('.hrow', { timeout: 30000 })
      await check('P2-04a', '表同步历史行是语义化 <button>，带可访问名称', async () => {
        const info = await page.evaluate(() => {
          const rows = [...document.querySelectorAll('.hrow')]
          return { n: rows.length, allButtons: rows.every((b) => b.tagName === 'BUTTON'), labels: rows.slice(0, 3).map((b) => b.getAttribute('aria-label') || '') }
        })
        assert(info.n > 0, '没有历史行')
        assert(info.allButtons, '存在非 button 的 .hrow')
        assert(info.labels.every((x) => x.length > 0), '存在缺少 aria-label 的行')
        return `${info.n} 行，均为 button`
      })
      const loadedMeta = await page.locator('.hmeta').innerText()
      await check('P2-06a', '首次加载显示范围、已加载条数与「第 1 批」', async () => {
        assert(/已加载\s*\d+\s*条/.test(loadedMeta), `meta=${loadedMeta}`)
        assert(loadedMeta.includes('第 1 批'), `meta=${loadedMeta}`)
        return loadedMeta.replace(/\s+/g, ' ').slice(0, 100)
      })
      const firstRow = page.locator('.hrow').first()
      await firstRow.click()
      await page.waitForSelector('.run-sheet', { timeout: 15000 })
      const runTitle = (await page.locator('.run-sheet h2').innerText()).trim()
      await page.keyboard.press('Escape')
      await page.waitForSelector('.run-sheet', { state: 'detached', timeout: 5000 })
      await check('P2-04b', '表同步历史行点击可打开运行详情，Esc 关闭并把焦点还给该行', async () => {
        assert(/运行\s*#\d+/.test(runTitle), `详情标题=${runTitle}`)
        // v-sheet 在关闭后的下一帧把焦点还给触发元素；这里等同一次 rAF 再断言。
        await page.waitForFunction(() => document.activeElement?.classList.contains('hrow'), null, { timeout: 2000 })
        const active = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent || '')
        assert(String(active).includes('查看详情'), `Esc 后焦点=${String(active).slice(0, 50)}`)
        return runTitle
      })

      const filterState = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.hrow')]
        return { n: rows.length }
      })
const histDiag = async () => page.evaluate(() => {
  const api = window.__D2X_RUNS_VIRTUAL__
  return api && typeof api.snapshot === 'function' ? api.snapshot() : null
})
const diagBefore = await histDiag()
const beforeVisible = await page.locator('.hrow').count()
const beforeCount = Number(diagBefore?.loadedCount ?? beforeVisible)
await page.locator('.btn-more').click()
await page.waitForFunction(() => /第 2 批/.test(document.querySelector('.hmeta')?.textContent || ''), null, { timeout: 30000 })
await check('P2-06b', '「加载更早记录」按天向前翻到第 2 批，已加载 keys 累加且无重复（虚拟列表）', async () => {
  // 用 historyKey（kind|id|started_at|name）判重；aria-label 只含到分钟，同名同分钟的不同运行会相同。
  const diag = await histDiag()
  assert(diag && Array.isArray(diag.rowKeys), '虚拟列表诊断钩子 window.__D2X_RUNS_VIRTUAL__.snapshot() 缺失')
  const keys = diag.rowKeys
  assert(diag.loadedCount > beforeCount, `加载前 ${beforeCount} → 加载后 ${diag.loadedCount}`)
  eq(keys.length, diag.loadedCount, 'rowKeys 数 = loadedCount')
  assert(keys.every((k) => k.length > 0), '存在没有 data-history-key 的行')
  assert(new Set(keys).size === keys.length, `翻页后出现重复记录: ${keys.length - new Set(keys).size} 条`)
  const visible = await page.locator('.hrow').count()
  assert(visible > 0 && visible <= diag.renderedRows + 2, `可视 DOM 行数 ${visible} 与诊断 renderedRows=${diag.renderedRows} 不一致`)
  assert(visible < diag.loadedCount, `已加载 ${diag.loadedCount} 条却渲染了 ${visible} 个 .hrow（非虚拟化？）`)
  assert(diag.virtualized === true, '诊断 virtualized 非 true')
  return `已加载 ${beforeCount} → ${diag.loadedCount} 条（可视 DOM ${visible} 行），第 2 批，keys 无重复`
})
await check('P2-06c', '历史已加载条数随翻页更新', async () => {
  const meta = await page.locator('.hmeta').innerText()
  const loaded = Number(meta.match(/已加载\s*(\d+)/)?.[1] || 0)
  const diag = await histDiag()
  const visible = await page.locator('.hrow').count()
  eq(loaded, Number(diag?.loadedCount ?? -1), '已加载数字与诊断 loadedCount')
  assert(visible > 0 && visible < loaded, `可视 DOM ${visible} / 已加载 ${loaded}`)
  assert(loaded > beforeCount, '已加载数未增加')
  return `已加载 ${loaded} 条（可视 DOM ${visible} 行）`
})

      // 本地筛选（仅作用于已加载记录）：换一个 96 条的小范围，保证失败/关键字都在首批已加载里
      await go('/runs?kind=table&from=2026-11-25&to=2026-11-27')
      await page.waitForSelector('.hrow', { timeout: 30000 })
      const statusGroup = page.locator('.hstatus')
      await statusGroup.getByRole('button', { name: '失败', exact: true }).click()
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('.hrow')]
        return rows.length > 0 && rows.every((r) => (r.querySelector('.pill')?.innerText || '').trim() === '失败')
      }, null, { timeout: 5000 }).catch(() => {})
      await check('P2-06d', '状态筛选只保留失败记录，并说明「筛选仅针对已加载记录」', async () => {
        const rows = await page.locator('.hrow').count()
        assert(rows > 0, '失败筛选后没有记录')
        const pills = await page.locator('.hrow .pill').allInnerTexts()
        assert(pills.every((p) => p.trim() === '失败'), `出现非失败行: ${JSON.stringify(pills.filter((p) => p.trim() !== '失败').slice(0, 3))}`)
        const meta = await page.locator('.hmeta').innerText()
        assert(/筛选(仅针对已加载记录|由服务端执行)/.test(meta), `缺少口径说明: ${meta}`)
        return `${rows} 条失败记录`
      })
      await statusGroup.getByRole('button', { name: '全部状态', exact: true }).click()
      await page.locator('.hsearch-in').fill('ACDOCA')
      await page.waitForFunction(() => {
        const meta = document.querySelector('.hmeta')?.textContent || ''
        return /筛选后\s*\d+\s*条/.test(meta)
      }, null, { timeout: 5000 }).catch(() => {})
      await check('P2-06e', '关键字筛选（任务/表名/报错）与清除筛选可用', async () => {
        const meta = await page.locator('.hmeta').innerText()
        const filtered = Number(meta.match(/筛选后\s*(\d+)/)?.[1] || 0)
        const shown = await page.locator('.hrow').count()
        assert(filtered > 0, `关键字筛选后没有记录: ${meta.replace(/\s+/g, ' ')}`)
        const diagFiltered = await histDiag()
        assert(diagFiltered && diagFiltered.loadedCount > 0, '筛选后诊断 loadedCount 缺失')
        eq(Number(diagFiltered.loadedCount), filtered, '筛选后条数与诊断 loadedCount')
        assert(filtered < 96, `关键字未收窄结果: ${filtered}/96`)
        assert(shown > 0 && shown <= filtered, `可视 DOM ${shown} / 筛选后 ${filtered}`)
        await page.locator('.hmeta .linkbtn').click()
        await page.waitForFunction(() => {
          const inp = document.querySelector('.hsearch-in')
          const api = window.__D2X_RUNS_VIRTUAL__
          const snap = api && typeof api.snapshot === 'function' ? api.snapshot() : null
          return inp && inp.value === '' && (snap ? snap.loadedCount >= 96 : document.querySelectorAll('.hrow').length >= 96)
        }, null, { timeout: 5000 })
        const diagAll = await histDiag()
        const all = Number(diagAll?.loadedCount ?? await page.locator('.hrow').count())
        assert(all >= 96, `清除筛选后应恢复 96 条，实际 ${all}`)
        return `筛选后 ${filtered} 条（可视 ${shown} 行）→ 清除后已加载 ${all} 条`
      })

      // 变更队列（chain）详情
      await go('/runs?kind=chain&from=2026-11-25&to=2026-11-27')
      await page.waitForSelector('.hrow', { timeout: 30000 })
      await page.locator('.hrow').first().click()
      await page.waitForSelector('.hd-sheet', { timeout: 15000 })
      await page.waitForFunction(() => (document.querySelector('.hd-sheet')?.textContent || '').includes('队列名称'), null, { timeout: 15000 })
      const chainText = await page.locator('.hd-sheet').innerText()
      await page.keyboard.press('Escape')
      await page.waitForSelector('.hd-sheet', { state: 'detached', timeout: 5000 })
      await check('P2-04c', '变更队列行打开 HistoryDetail：队列名称/水位窗口/关联运行', async () => {
        for (const k of ['队列名称', '水位窗口', '关联运行']) assert(chainText.includes(k), `缺少字段 ${k}`)
        assert(/暂无数据/.test(chainText), '没有按后端未提供字段显示「暂无数据」')
        return '队列详情正常'
      })

      // 视图同步（view）：用拦截数据验证前端对 view 的完整详情交互（QA 库里没有真实 view 运行）
      const viewRoute = '**/api/runs/all**'
      await page.route(viewRoute, async (route) => {
        const u = new URL(route.request().url())
        if (u.pathname === '/api/runs/all/view/900001') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              kind: 'view', id: 900001, name: 'qa_view_sync', status: 'SUCCESS',
              started_at: '2026-11-26T09:00:00+08:00', finished_at: '2026-11-26T09:00:12+08:00', ms: 12000,
            }),
          })
        }
        if (u.pathname === '/api/runs/all' && u.searchParams.get('kind') === 'view') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind: 'view',
              items: [{
                kind: 'view', id: 900001, job_id: 0, name: 'qa_view_sync', status: 'SUCCESS',
                total: 0, ok: 0, failed: 0,
                started_at: '2026-11-26T09:00:00+08:00', finished_at: '2026-11-26T09:00:12+08:00', ms: 12000,
              }],
            }),
          })
        }
        return route.continue()
      })
      try {
        await go('/runs?kind=view&from=2026-11-25&to=2026-11-27')
        await page.waitForSelector('.hrow', { timeout: 20000 })
        await page.waitForFunction(() => [...document.querySelectorAll('.hrow .hkind')].some((el) => (el.textContent || '').includes('视图')), null, { timeout: 5000 })
        await check('P2-04d', '视图同步记录出现在历史列表，并标明类型', async () => {
          const kinds = await page.locator('.hrow .hkind').allTextContents()
          assert(kinds.some((k) => k.includes('视图')), `类型=${kinds.join(',')}`)
          return kinds.join(',')
        })
        // 用键盘打开：聚焦行 → Enter（原生 button）
        const viewRow = page.locator('.hrow', { hasText: 'qa_view_sync' }).first()
        await viewRow.focus()
        await page.keyboard.press('Enter')
        await page.waitForSelector('.hd-sheet', { timeout: 15000 })
        await page.waitForFunction(() => (document.querySelector('.hd-sheet')?.textContent || '').includes('任务名称'), null, { timeout: 15000 })
        const viewText = await page.locator('.hd-sheet').innerText()
        await check('P2-04e', '视图同步行键盘 Enter 打开详情，展示任务/时间/耗时等真实字段', async () => {
          for (const k of ['任务名称', '开始时间', '结束时间', '耗时']) assert(viewText.includes(k), `缺少字段 ${k}`)
          assert(viewText.includes('qa_view_sync'), '缺少任务名')
          assert(/12s|12 秒|12000/.test(viewText), '耗时未按 ms 展示')
          return viewText.replace(/\s+/g, ' ').slice(0, 120)
        })
        await page.keyboard.press('Escape')
        await page.waitForSelector('.hd-sheet', { state: 'detached', timeout: 5000 })
      } finally {
        await page.unroute(viewRoute)
      }
    }

    /* =====================================================================
     * P2-11 数据契约：连接 → schema → 表三级级联（真实连接列表 + 拦截元数据）
     * ===================================================================== */
    group('P2-11 数据契约级联选择')
    {
      let schema2Calls = 0
      const conns = await api('GET', '/api/connections')
      const connA = conns[0]
      const connB = conns[1]
      assert(connA && connB, 'QA 库至少需要 2 个连接')
      // 测试 fixture 白名单（精确 method+path+status+fixture 错误文案；预期恰好命中 1 次）：
      // 本组用例会故意让 connB 的首次 schema GET 返回 500，以验证「错误提示 + 重试」。
      auditor.addRule({
        id: 'behavior-fixture-schema-500',
        kind: 'test_fixture',
        method: 'GET',
        path: `/api/connections/${connB.id}/schemas`,
        query: {},
        status: 500,
        bodyIncludes: '模拟 schema 读取失败（前端验证）',
        expected_hits: 1,
        comment: '行为用例 P2-11c 注入：切换连接后首次 schema 请求返回 500，验证错误提示与重试；仅匹配该连接+GET+500+fixture 文案，预期 1 次。',
      })
      const routeSchemas = '**/api/connections/*/schemas'
      const routeTables = '**/api/connections/*/schemas/*/tables*'
      await page.route(routeSchemas, async (route) => {
        const u = new URL(route.request().url())
        const m = u.pathname.match(/\/api\/connections\/(\d+)\/schemas$/)
        const id = m ? Number(m[1]) : 0
        if (id === connA.id) return route.fulfill({ json: ['SAPDATA', 'TEST'] })
        if (id === connB.id) {
          schema2Calls += 1
          if (schema2Calls === 1) {
            return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟 schema 读取失败（前端验证）' }) })
          }
          await new Promise((r) => setTimeout(r, 250))
          return route.fulfill({ json: ['SRC'] })
        }
        return route.fulfill({ json: [] })
      })
      await page.route(routeTables, async (route) => {
        const u = new URL(route.request().url())
        const q = (u.searchParams.get('q') || '').toUpperCase()
        const m = u.pathname.match(/\/api\/connections\/(\d+)\/schemas\/([^/]+)\/tables/)
        const id = m ? Number(m[1]) : 0
        const all = id === connA.id
          ? [
              { schema: 'SAPDATA', name: 'MARA', kind: 'TABLE', comment: '物料主数据' },
              { schema: 'SAPDATA', name: 'MSEG', kind: 'TABLE', comment: '物料凭证行项目' },
              { schema: 'SAPDATA', name: 'BSEG', kind: 'TABLE', comment: '凭证行项目' },
            ]
          : [{ schema: 'SRC', name: 'VBAK', kind: 'TABLE', comment: '销售订单抬头' }]
        const items = q ? all.filter((t) => t.name.toUpperCase().includes(q) || String(t.comment || '').toUpperCase().includes(q)) : all
        return route.fulfill({ json: { total: q ? items.length : 250, items } })
      })
      try {
        await go('/health')
        await page.waitForSelector('#dh-tab-contracts', { timeout: 20000 })
        await page.locator('#dh-tab-contracts').click()
        const addBtn = page.getByRole('button', { name: '新增契约', exact: true }).first()
        await addBtn.waitFor({ timeout: 15000 })
        await addBtn.click()
        await page.waitForSelector('#dhc-conn-trigger', { timeout: 10000 })
        await check('P2-11a', '新增契约表单用可搜索连接选择器（不是手填数字 ID）', async () => {
          const html = await page.locator('.dhc-form').innerHTML()
          assert(html.includes('dhc-conn-trigger'), '缺少连接选择器')
          assert(!/placeholder="[^"]*(连接|conn)[^"]*ID/i.test(html), '仍存在手填连接 ID 提示')
          const txt = await page.locator('.dhc-form').innerText()
          assert(txt.includes('目标连接'), '缺少目标连接字段')
          return '连接选择器存在'
        })
        await page.locator('#dhc-conn-trigger').click()
        await page.waitForSelector('.dhc-combo-panel')
        await page.locator('.dhc-combo-opt').first().click()
        await page.waitForFunction(() => {
          const el = document.querySelector('#dhc-schema')
          return el && !el.disabled && el.querySelectorAll('option').length > 1
        }, null, { timeout: 8000 })
        await page.locator('#dhc-schema').selectOption('SAPDATA')
        await page.waitForFunction(() => {
          const el = document.querySelector('#dhc-tbl')
          return el && !el.disabled && [...el.querySelectorAll('option')].some((o) => o.value === 'MARA')
        }, null, { timeout: 8000 })
        await page.locator('#dhc-tbl').selectOption('MARA')
        await check('P2-11b', '连接 → schema → 表 逐级加载并可选中（真实 ID 保留在表单值里）', async () => {
          eq(await page.locator('#dhc-schema').inputValue(), 'SAPDATA', 'schema')
          eq(await page.locator('#dhc-tbl').inputValue(), 'MARA', 'table')
          const hint = await page.locator('.dhc-hint').filter({ hasText: '匹配 250 张表' }).count()
          assert(hint > 0, '未显示「匹配 250 张表，仅显示前 N 张」的上限提示')
          return 'SAPDATA.MARA，250 张表上限提示存在'
        })

        // 切换连接：下游清空 + 第一个请求 500 → 错误/重试 → 重试成功
        await page.locator('#dhc-conn-trigger').click()
        await page.waitForSelector('.dhc-combo-panel')
        await page.locator('.dhc-combo-opt').filter({ hasText: connB.name.slice(0, 3) }).first().click()
        await page.waitForSelector('.dhc-inline-err', { timeout: 8000 })
        const errText = await page.locator('.dhc-inline-err').innerText()
        await check('P2-11c', '切换连接：原 schema/表立即清空并提示；加载失败可见错误与重试', async () => {
          eq(await page.locator('#dhc-schema').inputValue(), '', '切换后 schema')
          const tblVal = await page.locator('#dhc-tbl').inputValue()
          eq(tblVal, '', '切换后表')
          const notice = await page.locator('.dhc-notice').innerText()
          assert(notice.includes('清空'), `级联提示=${notice}`)
          assert(errText.includes('schema 加载失败'), `错误=${errText}`)
          assert((await page.locator('.dhc-inline-err button', { hasText: '重试' }).count()) > 0, '缺少重试按钮')
          return `${notice.replace(/\s+/g, ' ').slice(0, 40)} / ${errText.replace(/\s+/g, ' ').slice(0, 40)}`
        })
        await page.locator('.dhc-inline-err button', { hasText: '重试' }).click()
        await page.waitForFunction(() => {
          const el = document.querySelector('#dhc-schema')
          return el && !el.disabled && [...el.querySelectorAll('option')].some((o) => o.value === 'SRC')
        }, null, { timeout: 8000 })
        await page.locator('#dhc-schema').selectOption('SRC')
        await page.waitForFunction(() => {
          const el = document.querySelector('#dhc-tbl')
          return el && !el.disabled && [...el.querySelectorAll('option')].some((o) => o.value === 'VBAK')
        }, null, { timeout: 8000 })
        await page.locator('#dhc-tbl').selectOption('VBAK')
        await check('P2-11d', '重试成功后重新级联，选择新连接的 schema/表', async () => {
          eq(await page.locator('#dhc-schema').inputValue(), 'SRC', 'schema')
          eq(await page.locator('#dhc-tbl').inputValue(), 'VBAK', 'table')
          return 'SRC.VBAK'
        })
        await check('P2-11e', '通过级联选择直接创建数据契约（提交 conn_id 为真实数字 ID）', async () => {
          await page.locator('.dhc-foot button[type="submit"]').click()
          await page.waitForSelector('#dhc-conn-trigger', { state: 'detached', timeout: 10000 })
          const raw = await api('GET', '/api/datahealth/contracts')
          const items = Array.isArray(raw) ? raw : raw.items || []
          const created = items.find((c) => c.schema === 'SRC' && c.tbl === 'VBAK')
          assert(!!created, '创建后契约列表中没有 SRC.VBAK')
          eq(Number(created.conn_id), Number(connB.id), '契约 conn_id')
          try {
            await api('DELETE', `/api/datahealth/contracts/${created.id}`)
          } catch {
            /* 清理失败不影响断言结果 */
          }
          return `#${created.id} ${created.schema}.${created.tbl} · conn_id=${created.conn_id}`
        })
      } finally {
        await page.unroute(routeSchemas)
        await page.unroute(routeTables)
      }
    }

    /* =====================================================================
     * P2-10 设置分区：v-show 保留，来回切换不重拉
     * ===================================================================== */
    group('P2-10 长页面分区状态保持')
    {
      await go('/settings')
      await page.waitForSelector('#settings-tab-rules')
      await page.waitForSelector('.rules-tbl tbody tr', { timeout: 15000 })
      const rulesReqBefore = requests.filter((u) => u.includes('/api/stats/rules')).length
      const stamp = await page.evaluate(() => {
        const el = document.querySelector('.rules-tbl')
        el.dataset.qaStamp = 'kept'
        return 'kept'
      })
      await check('P2-10a', '设置首屏只渲染当前分区（告警规则），其它分区按需加载', async () => {
        const backupVis = await page.locator('#settings-panel-backup').isVisible().catch(() => false)
        assert(!backupVis, '备份分区不应在首次渲染时可见')
        return 'rules 可见'
      })
      await page.locator('#settings-tab-backup').click()
      await page.waitForSelector('#settings-panel-backup', { timeout: 8000 })
      await page.waitForSelector('#settings-panel-backup', { state: 'visible' })
      await page.locator('#settings-tab-perms').click()
      await page.waitForSelector('#settings-panel-perms', { timeout: 8000 })
      await page.waitForSelector('#settings-panel-perms', { state: 'visible' })
      await page.locator('#settings-tab-rules').click()
      await page.waitForSelector('#settings-panel-rules', { state: 'visible' })
      await page.waitForTimeout(300)
      const rulesReqAfter = requests.filter((u) => u.includes('/api/stats/rules')).length
      await check('P2-10b', '三个分区来回切换：回到告警规则不重新请求、原 DOM 保留', async () => {
        const kept = await page.evaluate(() => {
          const el = document.querySelector('.rules-tbl')
          return el ? el.dataset.qaStamp : null
        })
        eq(kept, stamp, 'rules 表 DOM 标记')
        eq(rulesReqAfter, rulesReqBefore, '/api/stats/rules 请求次数')
        return `rules 请求 ${rulesReqBefore} 次（未增加），DOM 未重建`
      })
      await check('P2-10c', '分区 Tab 支持方向键切换（ArrowRight）', async () => {
        await page.locator('#settings-tab-rules').focus()
        await page.keyboard.press('ArrowRight')
        await page.waitForFunction(() => document.activeElement?.id === 'settings-tab-backup')
        const sel = await page.locator('#settings-tab-backup').getAttribute('aria-selected')
        eq(sel, 'true', '备份 tab aria-selected')
        await page.keyboard.press('ArrowLeft')
        await page.waitForFunction(() => document.activeElement?.id === 'settings-tab-rules')
        return 'ArrowRight → backup / ArrowLeft → rules'
      })
    }

    /* =====================================================================
     * P1-02 / P2-07 / P2-12 建模：SQL dirty 守卫、保存/失败、删除入口、SQL 编辑器
     * ===================================================================== */
    group('P1-02 / P2-07 / P2-12 建模编辑安全与删除')
    {
      // 准备两个临时模型（只写 QA 库的 dbt/models 目录）
      for (const name of ['qa_ui_probe', 'qa_ui_probe2']) {
        try {
          await api('DELETE', `/api/modeling/models/${name}`)
        } catch {
          /* 不存在 */
        }
      }
      await api('POST', '/api/modeling/models', { name: 'qa_ui_probe', sql: 'select 1 as id\n' })
      await api('POST', '/api/modeling/models', { name: 'qa_ui_probe2', sql: 'select 2 as id\n' })

      await go('/modeling')
      await page.waitForSelector('.mitem[data-model="qa_ui_probe"]', { timeout: 20000 })
      await page.locator('.mitem[data-model="qa_ui_probe"]').click()
      await page.waitForSelector('.model-sheet textarea.sql-input', { timeout: 15000 })
      await check('P2-12a', 'SQL 编辑器有行号/等宽编辑区，并可用 Ctrl+F 打开查找条（Esc 只关查找）', async () => {
        // 默认折行模式不显示行号（避免折行后行号错位）；关掉「自动换行」后出现行号栏。
        await page.locator('.model-sheet .mse-tools button', { hasText: '自动换行' }).click()
        await page.waitForSelector('.model-sheet .sql-gutter .sql-ln', { timeout: 3000 })
        const lines = await page.locator('.model-sheet .sql-gutter .sql-ln').count()
        assert(lines >= 1, `行号数=${lines}`)
        const font = await page.locator('.model-sheet textarea.sql-input').evaluate((el) => getComputedStyle(el).fontFamily)
        assert(/mono|consolas|menlo|cascadia/i.test(font), `编辑区字体=${font}`)
        await page.locator('.model-sheet textarea.sql-input').focus()
        await page.keyboard.press('Control+f')
        await page.waitForSelector('input[aria-label="查找内容"]', { timeout: 3000 })
        await page.locator('input[aria-label="查找内容"]').fill('id')
        await page.waitForTimeout(250)
        const txt = await page.locator('.model-sheet').innerText()
        assert(/匹配|1\s*\/\s*1|1 处/.test(txt), '查找条没有显示匹配数')
        await page.keyboard.press('Escape')
        await page.waitForSelector('input[aria-label="查找内容"]', { state: 'detached', timeout: 3000 })
        assert(await page.locator('.model-sheet').isVisible(), 'Esc 关查找时把编辑弹层也关了')
        return `行号 ${lines} 行；查找匹配可见；Esc 只关查找`
      })

      const sqlInput = page.locator('.model-sheet textarea.sql-input')
      const beforeValue = await sqlInput.inputValue()
      await sqlInput.fill(beforeValue + '\n-- qa dirty marker\n')
      await page.waitForSelector('.unsaved-tag', { timeout: 3000 })
      await check('P1-02a', '修改 SQL 后出现「未保存」标记', async () => '未保存标记已显示 (dirty=true)')

      // 1) 关闭按钮 → 继续编辑
      await page.locator('.model-sheet .model-head button', { hasText: '关闭' }).click()
      await page.waitForSelector('.sf-confirm')
      const t1 = await confirmTitle()
      await clickConfirm('继续编辑')
      await check('P1-02b', '点「关闭」触发未保存确认；选「继续编辑」内容与编辑器保留', async () => {
        assert(t1.includes('放弃未保存的修改'), `确认标题=${t1}`)
        assert(await page.locator('.model-sheet').isVisible(), '编辑器被关闭')
        assert((await sqlInput.inputValue()).includes('qa dirty marker'), '编辑内容丢失')
        return t1
      })

      // 2) Escape → 确认框 → 继续编辑
      await sqlInput.focus()
      await page.keyboard.press('Escape')
      await page.waitForSelector('.sf-confirm')
      await clickConfirm('继续编辑')
      await check('P1-02c', 'Esc 触发未保存确认（取消后不关闭、内容保留）', async () => {
        assert(await page.locator('.model-sheet').isVisible(), '编辑器被关闭')
        assert((await sqlInput.inputValue()).includes('qa dirty marker'), '编辑内容丢失')
        return 'Esc → 确认 → 继续编辑'
      })

      // 3) 点遮罩 → 确认框 → Esc 取消确认
      const ov = page.locator('.overlay').filter({ has: page.locator('.model-sheet') })
      await ov.click({ position: { x: 4, y: 4 } })
      await page.waitForSelector('.sf-confirm')
      await page.waitForFunction(() => !!document.querySelector('.sf-confirm')?.contains(document.activeElement), null, { timeout: 3000 })
      await page.keyboard.press('Escape')
      await page.waitForSelector('.sf-confirm', { state: 'detached', timeout: 3000 })
      await check('P1-02d', '点遮罩触发未保存确认；Esc 仅取消确认框，不关闭编辑器、不丢内容', async () => {
        assert(await page.locator('.model-sheet').isVisible(), '编辑器被关闭')
        assert((await sqlInput.inputValue()).includes('qa dirty marker'), '编辑内容丢失')
        return '遮罩 → 确认 → Esc 取消'
      })

      // 4) 切换模型 → 继续编辑 → 下拉/标题回退
      await page.locator('#modeling-switch-select').selectOption('qa_ui_probe2')
      await page.waitForSelector('.sf-confirm')
      const t4 = await confirmTitle()
      await clickConfirm('继续编辑')
      await page.waitForTimeout(150)
      await check('P1-02e', '切换模型触发确认；取消后仍停在原模型且内容保留', async () => {
        assert(t4.includes('放弃未保存的修改'), `确认标题=${t4}`)
        eq(await page.locator('#modeling-switch-select').inputValue(), 'qa_ui_probe', '模型下拉')
        assert((await page.locator('.model-sheet h2').innerText()).includes('qa_ui_probe.sql'), '标题不是当前模型')
        assert((await sqlInput.inputValue()).includes('qa dirty marker'), '编辑内容丢失')
        return t4
      })

      // 5) 路由离开 → 继续编辑（通过浏览器后退触发 SPA 路由守卫）
      await go('/jobs')
      await page.waitForSelector('.jobs-filter')
      // 必须用站内导航进入 /modeling（同一 document 的 SPA push），后退才会走 onBeforeRouteLeave；
      // 用 page.goto 进入时后退是整页卸载，走的是 beforeunload。
      await page.locator('#app-nav a[href="/modeling"]').click()
      await page.waitForURL(/\/modeling(\?|$)/)
      await page.waitForSelector('.mitem[data-model="qa_ui_probe"]', { timeout: 20000 })
      await page.locator('.mitem[data-model="qa_ui_probe"]').click()
      await page.waitForSelector('.model-sheet textarea.sql-input', { timeout: 15000 })
      const sql2 = page.locator('.model-sheet textarea.sql-input')
      await sql2.fill((await sql2.inputValue()) + '\n-- qa dirty marker\n')
      await page.waitForSelector('.unsaved-tag')
      auditor.markNavigation('history-back')
      await page.goBack().catch(() => {})
      await page.waitForSelector('.sf-confirm', { timeout: 6000 })
      const t5 = await confirmTitle()
      const msg5 = await page.locator('.sf-confirm').innerText()
      await clickConfirm('继续编辑')
      await page.waitForTimeout(200)
      await check('P1-02f', 'SPA 路由离开触发确认（提示修改会丢失）；取消后留在编辑器', async () => {
        assert(t5.includes('放弃未保存的修改'), `确认标题=${t5}`)
        assert(msg5.includes('离开'), `确认说明未提离开：${msg5.slice(0, 80)}`)
        assert(new URL(page.url()).pathname === '/modeling', `URL=${page.url()}`)
        assert(await page.locator('.model-sheet').isVisible(), '编辑器被关闭')
        return t5
      })

      // 6) 保存失败：拦截 PUT → 500，输入保留、错误可见
      // 测试 fixture 白名单：精确 PUT + path + 500 + fixture 错误文案，预期恰好命中 1 次。
      auditor.addRule({
        id: 'behavior-fixture-modeling-save-500',
        kind: 'test_fixture',
        method: 'PUT',
        path: '/api/modeling/models/qa_ui_probe',
        query: {},
        status: 500,
        bodyIncludes: '模拟保存失败（前端验证）',
        expected_hits: 1,
        comment: '行为用例 P1-02g 注入：保存模型 PUT 返回 500，验证错误留在编辑器/输入不丢；仅匹配 PUT+该路径+500+fixture 文案，预期 1 次。',
      })
      await page.route('**/api/modeling/models/qa_ui_probe', async (route) => {
        if (route.request().method() === 'PUT') {
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟保存失败（前端验证）' }) })
        }
        return route.continue()
      })
      await page.locator('.model-sheet .model-foot').getByRole('button', { name: '保存', exact: true }).click()
      await page.waitForSelector('.model-sheet .sql-error', { timeout: 8000 })
      const failText = await page.locator('.model-sheet .sql-error').innerText()
      await check('P1-02g', '保存失败：错误留在编辑器内、输入不丢、仍是未保存状态', async () => {
        assert(failText.includes('模拟保存失败') || failText.includes('保存模型'), `错误=${failText}`)
        assert((await sql2.inputValue()).includes('qa dirty marker'), '失败后编辑内容丢失')
        assert((await page.locator('.unsaved-tag').count()) > 0, '失败后未保存标记消失')
        return failText.replace(/\s+/g, ' ').slice(0, 80)
      })
      await page.unroute('**/api/modeling/models/qa_ui_probe')

      // 7) 保存成功：基线更新、dirty 清除、服务端内容更新
      await page.locator('.model-sheet .model-foot').getByRole('button', { name: '保存', exact: true }).click()
      await page.waitForFunction(() => !document.querySelector('.unsaved-tag'), null, { timeout: 8000 })
      const saved = await api('GET', '/api/modeling/models/qa_ui_probe')
      await check('P1-02h', '保存成功：服务端 SQL 更新、dirty 清除', async () => {
        assert(String(saved.sql).includes('qa dirty marker'), '服务端未保存新内容')
        return `${String(saved.sql).length} 字符`
      })

      // 8) 干净时关闭 → 不弹确认
      await page.locator('.model-sheet .model-head button', { hasText: '关闭' }).click()
      await page.waitForSelector('.model-sheet', { state: 'detached', timeout: 5000 })
      await check('P1-02i', '已保存（干净）时关闭不弹确认，直接关闭', async () => {
        assert((await page.locator('.sf-confirm').count()) === 0, '出现多余确认框')
        return '已关闭'
      })

      // P2-07 删除：可见「更多」按钮、键盘打开/关闭、确认框焦点陷阱、取消/确认
      const moreBtn = page.locator('.more-btn[data-more="qa_ui_probe2"]')
      await moreBtn.focus()
      await page.keyboard.press('Enter')
      await page.waitForSelector('#modeling-row-menu', { timeout: 5000 })
      const menuAria = await page.evaluate(() => {
        const m = document.querySelector('#modeling-row-menu')
        return { role: m?.getAttribute('role'), activeInMenu: !!m && m.contains(document.activeElement) }
      })
      await page.keyboard.press('Escape')
      await page.waitForSelector('#modeling-row-menu', { state: 'detached', timeout: 3000 })
      const focusBack = await page.evaluate(() => document.activeElement?.getAttribute('data-more') || document.activeElement?.getAttribute('aria-label') || '')
      await check('P2-07a', '模型行有可见「更多」按钮；Enter 打开菜单（焦点进菜单）、Esc 关闭并还焦点', async () => {
        eq(menuAria.role, 'menu', '菜单 role')
        assert(menuAria.activeInMenu, '打开菜单后焦点不在菜单里')
        assert(String(focusBack).includes('qa_ui_probe2'), `Esc 后焦点=${focusBack}`)
        return '键盘可开/关菜单'
      })
      await moreBtn.click()
      await page.waitForSelector('#modeling-row-menu')
      await page.locator('#modeling-row-menu').getByRole('menuitem', { name: '删除模型…' }).click()
      await page.waitForSelector('.sf-confirm')
      await page.waitForFunction(() => !!document.querySelector('.sf-confirm')?.contains(document.activeElement), null, { timeout: 3000 })
      const delTitle = await confirmTitle()
      const delText = await page.locator('.sf-confirm').innerText()
      const trap = await page.evaluate(async () => {
        const dlg = document.querySelector('.sf-confirm')
        if (!dlg) return { ok: false, why: 'no dialog' }
        const inside = () => !!dlg.contains(document.activeElement)
        const first = inside()
        for (let i = 0; i < 6; i++) {
          document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
        }
        return { ok: first, first }
      })
      await page.keyboard.press('Escape')
      await page.waitForSelector('.sf-confirm', { state: 'detached', timeout: 3000 })
      await check('P2-07b', '删除需二次确认，说明模型名与影响范围；Esc 取消不删除', async () => {
        assert(delTitle.includes('删除模型') && delTitle.includes('qa_ui_probe2'), `确认标题=${delTitle}`)
        assert(delText.includes('Doris') && delText.includes('不可恢复'), '确认文案缺少影响范围/不可恢复说明')
        assert(trap.ok, '确认框打开后焦点未进入对话框')
        const models = await api('GET', '/api/modeling/models')
        assert(models.some((m) => m.name === 'qa_ui_probe2'), 'Esc 取消后模型被删除')
        return delTitle
      })
      await moreBtn.click()
      await page.waitForSelector('#modeling-row-menu')
      await page.locator('#modeling-row-menu').getByRole('menuitem', { name: '删除模型…' }).click()
      await page.waitForSelector('.sf-confirm')
      await page.locator('.sf-confirm .sheet-foot button', { hasText: '取消' }).click()
      await page.waitForSelector('.sf-confirm', { state: 'detached', timeout: 3000 })
      await check('P2-07c', '显式点「取消」不删除模型', async () => {
        assert((await page.locator('.mitem[data-model="qa_ui_probe2"]').count()) === 1, '取消后模型行消失')
        return '仍在列表'
      })
      await moreBtn.click()
      await page.waitForSelector('#modeling-row-menu')
      await page.locator('#modeling-row-menu').getByRole('menuitem', { name: '删除模型…' }).click()
      await page.waitForSelector('.sf-confirm')
      await page.locator('.sf-confirm .sheet-foot button', { hasText: '删除模型' }).click()
      await page.waitForSelector('.mitem[data-model="qa_ui_probe2"]', { state: 'detached', timeout: 10000 })
      const modelsAfter = await api('GET', '/api/modeling/models')
      await check('P2-07d', '确认删除后：模型从列表与服务端移除，成功提示出现', async () => {
        assert(!modelsAfter.some((m) => m.name === 'qa_ui_probe2'), '服务端仍有该模型')
        const toastText = await page.locator('.sf-toasts').innerText()
        assert(toastText.includes('已删除模型'), `toast=${toastText}`)
        return '已删除 qa_ui_probe2'
      })

      // 清理临时模型
      try {
        await api('DELETE', '/api/modeling/models/qa_ui_probe')
      } catch {
        /* 已不存在 */
      }
    }

    /* =====================================================================
     * §6.3 移动端导航抽屉（390×844 / 768×1024）+ dirty 任务抽屉导航保护
     * ===================================================================== */
    group('§6.3 移动端导航抽屉')
    {
      const setVp = async (w, h, label) => {
        await page.setViewportSize({ width: w, height: h })
        viewportLabel = label
        await page.waitForTimeout(450)
      }
      const drawerState = async () =>
        page.evaluate(() => {
          const ae = document.activeElement
          const main = document.querySelector('main.view')
          // App.vue 的 inert 设在 <div class="main"> 包裹层（同时覆盖 topbar），不是 main.view 本身。
          const mainWrap = document.querySelector('.main')
          const rail = document.querySelector('#app-rail')
          const shell = document.querySelector('.shell')
          const heading = main
            ? [...main.querySelectorAll('h1, .page-title, .hero-title, .dh-title')].find((el) => {
                const r = el.getBoundingClientRect()
                const cs = getComputedStyle(el)
                return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none'
              })
            : null
          const text = String(ae?.getAttribute?.('aria-label') || ae?.textContent || '')
            .trim()
            .replace(/\s+/g, ' ')
            .slice(0, 50)
          return {
            url: location.pathname + location.search,
            width: innerWidth,
            height: innerHeight,
            shellCls: shell?.className || '',
            scrim: !!document.querySelector('.drawer-scrim'),
            railRole: rail?.getAttribute('role') || null,
            ariaModal: rail?.getAttribute('aria-modal') || null,
            railLabel: rail?.getAttribute('aria-label') || null,
            railInert: !!rail?.hasAttribute('inert'),
            mainInert: !!mainWrap?.hasAttribute('inert') || !!main?.closest('[inert]'),
            skipInert: !!document.querySelector('.skip-link')?.hasAttribute('inert'),
            focusInRail: !!rail && !!ae && rail.contains(ae),
            focusInMain: !!main && !!ae && main.contains(ae),
            focusInDialog: !!ae && !!ae.closest('.sf-confirm'),
            inertAncestor: !!ae && !!ae.closest('[inert]'),
            activeTag: ae?.tagName?.toLowerCase() || '',
            activeClass: String(ae?.className || '').slice(0, 70),
            activeLabel: ae?.getAttribute?.('aria-label') || '',
            activeText: text,
            isHeading: !!ae && !!heading && (ae === heading || heading.contains(ae)),
            onMenuBtn: !!ae && ae.classList.contains('menu-btn'),
          }
        })
      const openDrawer = async () => {
        await page.locator('.menu-btn[aria-label="打开导航"]').click()
        await page.waitForSelector('.shell.drawer-open .drawer-scrim', { timeout: 5000 })
        await page
          .waitForFunction(() => {
            const r = document.querySelector('#app-rail')
            return !!r && !!document.activeElement && r.contains(document.activeElement)
          }, null, { timeout: 3000 })
          .catch(() => {})
        await page.waitForTimeout(320)
      }
      const waitDrawerClosed = async () => {
        await page.waitForFunction(() => !document.querySelector('.shell')?.classList.contains('drawer-open'), null, { timeout: 5000 })
        await page.waitForTimeout(380)
      }

      // 390×844：打开 → 语义/焦点 → Tab 陷阱 → Esc → 遮罩 → 导航跳转
      await setVp(390, 844, '390x844')
      await go('/')
      await page.waitForSelector('.menu-btn[aria-label="打开导航"]', { timeout: 10000 })
      await openDrawer()
      const s1 = await drawerState()
      await check('DRAWER-01', '390 打开抽屉：dialog/aria-modal/aria-label、遮罩、焦点进入抽屉、main+skip-link inert', async () => {
        assert(s1.shellCls.includes('drawer-open'), `shell=${s1.shellCls}`)
        assert(s1.scrim, '缺少 .drawer-scrim')
        assert(s1.railRole === 'dialog' && s1.ariaModal === 'true' && s1.railLabel === '主导航抽屉', `role=${s1.railRole} aria-modal=${s1.ariaModal} label=${s1.railLabel}`)
        assert(s1.focusInRail, `焦点不在抽屉: ${s1.activeTag}.${s1.activeClass} ${s1.activeText}`)
        assert(s1.mainInert && s1.skipInert, `main inert=${s1.mainInert} skip-link inert=${s1.skipInert}`)
        return `focus=${s1.activeTag}.${s1.activeClass} / ${s1.activeText}`
      })
      await check('DRAWER-02', '抽屉内 Tab / Shift+Tab 各 24 次焦点均不逃逸（trap）', async () => {
        let escaped = ''
        for (let i = 0; i < 24; i++) {
          await page.keyboard.press('Tab')
          const st = await drawerState()
          if (!st.focusInRail) {
            escaped = `Tab#${i + 1}→${st.activeTag}.${st.activeClass} ${st.activeText}`
            break
          }
        }
        if (!escaped) {
          for (let i = 0; i < 24; i++) {
            await page.keyboard.press('Shift+Tab')
            const st = await drawerState()
            if (!st.focusInRail) {
              escaped = `Shift+Tab#${i + 1}→${st.activeTag}.${st.activeClass} ${st.activeText}`
              break
            }
          }
        }
        assert(!escaped, escaped)
        return '48 次 Tab 循环全部留在 #app-rail 内'
      })
      await page.keyboard.press('Escape')
      await waitDrawerClosed()
      const s2 = await drawerState()
      await check('DRAWER-03', 'Esc 关闭抽屉：焦点回「打开导航」，scrim/inert/aria-modal 清理', async () => {
        assert(!s2.shellCls.includes('drawer-open'), `shell=${s2.shellCls}`)
        assert(!s2.scrim, 'scrim 残留')
        assert(s2.onMenuBtn, `焦点未回菜单按钮: ${s2.activeTag}.${s2.activeClass} ${s2.activeText}`)
        assert(!s2.mainInert && !s2.skipInert, `main inert=${s2.mainInert} skip inert=${s2.skipInert}`)
        assert(s2.railInert, '关闭态窄屏侧栏应 inert')
        assert(!s2.railRole && !s2.ariaModal, `role=${s2.railRole} aria-modal=${s2.ariaModal}`)
        return s2.activeLabel || s2.activeText
      })
      await openDrawer()
      await page.locator('.drawer-scrim').click({ position: { x: 372, y: 420 } })
      await waitDrawerClosed()
      const s3 = await drawerState()
      await check('DRAWER-04', '点遮罩关闭抽屉：焦点回到「打开导航」，inert 清理', async () => {
        assert(!s3.shellCls.includes('drawer-open') && !s3.scrim, '遮罩未关闭抽屉')
        assert(s3.onMenuBtn, `焦点=${s3.activeTag}.${s3.activeClass} ${s3.activeText}`)
        assert(!s3.mainInert && !s3.skipInert && s3.railInert, `mainInert=${s3.mainInert} skipInert=${s3.skipInert} railInert=${s3.railInert}`)
        return 'scrim 点击 → closed → focus menu-btn'
      })
      await openDrawer()
      await page.locator('#app-nav a[href="/runs"]').click()
      await page.waitForURL((u) => u.pathname === '/runs', { timeout: 10000 })
      await waitDrawerClosed()
      await page.waitForTimeout(350)
      const s4 = await drawerState()
      await check('DRAWER-05', '点抽屉导航：跳到 /runs、抽屉关闭、焦点落到新页标题/main.view、inert 清理', async () => {
        assert(s4.url.startsWith('/runs'), `url=${s4.url}`)
        assert(!s4.shellCls.includes('drawer-open') && !s4.scrim, '抽屉未关闭')
        assert(!s4.inertAncestor, '焦点仍在 inert 节点')
        assert(s4.focusInMain && (s4.isHeading || s4.activeTag === 'main'), `焦点=${s4.activeTag}.${s4.activeClass} inMain=${s4.focusInMain} isHeading=${s4.isHeading}`)
        assert(!s4.mainInert && !s4.skipInert, 'inert 残留')
        return `focus=${s4.activeTag}.${s4.activeClass} "${s4.activeText.slice(0, 24)}"`
      })

      // 768×1024：打开/焦点陷阱/Esc
      await setVp(768, 1024, '768x1024')
      await go('/')
      await page.waitForSelector('.menu-btn', { timeout: 10000 })
      await openDrawer()
      const s5 = await drawerState()
      await check('DRAWER-06', '768 抽屉：打开后焦点进入、dialog 语义、main+skip-link inert', async () => {
        assert(s5.width === 768, `width=${s5.width}`)
        assert(s5.shellCls.includes('drawer-open') && s5.scrim, '抽屉未打开')
        assert(s5.focusInRail, `焦点不在抽屉: ${s5.activeTag}.${s5.activeClass}`)
        assert(s5.railRole === 'dialog' && s5.ariaModal === 'true', `role=${s5.railRole} aria-modal=${s5.ariaModal}`)
        assert(s5.mainInert && s5.skipInert, 'inert 不完整')
        return '768 drawer open + focus in rail'
      })
      await check('DRAWER-07', '768 抽屉 Tab / Shift+Tab 循环不逃逸', async () => {
        let escaped = ''
        for (let i = 0; i < 20; i++) {
          await page.keyboard.press('Tab')
          const st = await drawerState()
          if (!st.focusInRail) {
            escaped = `Tab#${i + 1}→${st.activeTag}.${st.activeClass}`
            break
          }
        }
        if (!escaped) {
          for (let i = 0; i < 20; i++) {
            await page.keyboard.press('Shift+Tab')
            const st = await drawerState()
            if (!st.focusInRail) {
              escaped = `Shift+Tab#${i + 1}→${st.activeTag}.${st.activeClass}`
              break
            }
          }
        }
        assert(!escaped, escaped)
        return '40 次 Tab 循环全部留在抽屉'
      })
      await page.keyboard.press('Escape')
      await waitDrawerClosed()
      const s6 = await drawerState()
      await check('DRAWER-08', '768 Esc 关闭抽屉：焦点回菜单按钮，inert 清理', async () => {
        assert(!s6.shellCls.includes('drawer-open') && s6.onMenuBtn, `closed=${!s6.shellCls.includes('drawer-open')} focus=${s6.activeTag}.${s6.activeClass}`)
        assert(!s6.mainInert && !s6.skipInert && s6.railInert, 'inert 残留')
        return s6.activeLabel || s6.activeText
      })

      // 断点切换：窄屏抽屉打开 → 桌面；桌面聚焦侧栏 → 窄屏
      await openDrawer()
      await setVp(1440, 900, '1440x900')
      const s7 = await drawerState()
      await check('DRAWER-09', '390 抽屉打开时切到桌面：drawer/scrim/inert/aria 全清，焦点不留在 inert 节点', async () => {
        assert(s7.width === 1440, `width=${s7.width}`)
        assert(!s7.shellCls.includes('drawer-open'), `shell=${s7.shellCls}`)
        assert(!s7.scrim, 'scrim 残留')
        assert(!s7.mainInert && !s7.skipInert && !s7.railInert, `mainInert=${s7.mainInert} skipInert=${s7.skipInert} railInert=${s7.railInert}`)
        assert(!s7.railRole && !s7.ariaModal, `role=${s7.railRole} aria-modal=${s7.ariaModal}`)
        assert(!s7.inertAncestor, '焦点仍在 inert 节点')
        assert(s7.activeTag !== 'body', '焦点丢到 body')
        return `focus=${s7.activeTag}.${s7.activeClass}`
      })
      await page.locator('#app-nav a[href="/runs"]').focus()
      const focusBefore = await drawerState()
      await setVp(390, 844, '390x844')
      const s8 = await drawerState()
      await check('DRAWER-10', '桌面侧栏链接有焦点时切窄屏：侧栏 inert 后焦点迁到「打开导航」', async () => {
        assert(focusBefore.focusInRail && !focusBefore.railInert, `pre: inRail=${focusBefore.focusInRail} railInert=${focusBefore.railInert}`)
        assert(s8.width === 390 && s8.railInert && !s8.mainInert, `width=${s8.width} railInert=${s8.railInert} mainInert=${s8.mainInert}`)
        assert(s8.onMenuBtn, `焦点未迁到菜单按钮: ${s8.activeTag}.${s8.activeClass} ${s8.activeText}`)
        assert(!s8.inertAncestor, '焦点仍在 inert 节点')
        return 'focus → .menu-btn'
      })

      // dirty 任务整页编辑 + 抽屉导航：统一未保存确认；取消保留；确认放弃才导航
      await go('/jobs/new')
      await page.waitForSelector('.jf--page .jf-card', { timeout: 20000 })
      const drawerJobName = page.locator('.jf--page input[placeholder*="VBAK"]').first()
      await drawerJobName.fill('qa_drawer_dirty_probe')
      await page.waitForSelector('.jf--page [data-dirty-tag], .jf--page .jf-dirty', { timeout: 8000 })
      await page.waitForTimeout(200)
      await openDrawer()
      await page.locator('#app-nav a[href="/runs"]').click()
      await page.waitForSelector('.sf-confirm', { timeout: 8000 })
      await page
        .waitForFunction(() => !!document.querySelector('.sf-confirm')?.contains(document.activeElement), null, { timeout: 3000 })
        .catch(() => {})
      const dc = await page.evaluate(() => ({
        title: (document.querySelector('.sf-confirm h2')?.textContent || '').trim(),
        text: (document.querySelector('.sf-confirm')?.innerText || '').replace(/\s+/g, ' '),
      }))
      const s9 = await drawerState()
      await check('DRAWER-11', 'dirty 任务在抽屉点导航：先弹统一未保存确认；URL 仍 /jobs/new、抽屉保持打开、不直接离开', async () => {
        assert(dc.title.includes('放弃未保存的修改'), `确认标题=${dc.title}`)
        assert(/未保存/.test(dc.text) && dc.text.includes('放弃修改') && dc.text.includes('继续编辑'), `确认文案=${dc.text.slice(0, 100)}`)
        assert(s9.url === '/jobs/new', `url=${s9.url}`)
        assert(s9.shellCls.includes('drawer-open') && s9.scrim, '确认期间抽屉被提前关闭')
        assert(s9.focusInDialog, `焦点不在确认框: ${s9.activeTag}.${s9.activeClass}`)
        return dc.title
      })
      await clickConfirm('继续编辑')
      await page.waitForSelector('.sf-confirm', { state: 'detached', timeout: 5000 })
      await page.waitForTimeout(350)
      const s10 = await drawerState()
      const keptName = await page.locator('.jf--page input[placeholder*="VBAK"]').first().inputValue()
      await check('DRAWER-12', '取消离开：仍在 /jobs/new、抽屉仍开、任务名保留、焦点回抽屉触发链接', async () => {
        assert(s10.url === '/jobs/new', `url=${s10.url}`)
        assert(s10.shellCls.includes('drawer-open') && s10.scrim, '取消后抽屉未保持打开')
        assert(keptName === 'qa_drawer_dirty_probe', `任务名=${keptName}`)
        assert(s10.focusInRail, `焦点未回抽屉链接: ${s10.activeTag}.${s10.activeClass} ${s10.activeText}`)
        assert(s10.mainInert && s10.skipInert, '抽屉打开时 main/skip-link 应仍 inert')
        return `url=/jobs/new drawer=open name=${keptName}`
      })
      await page.locator('#app-nav a[href="/runs"]').click()
      await page.waitForSelector('.sf-confirm', { timeout: 8000 })
      await clickConfirm('放弃修改')
      await page.waitForURL((u) => u.pathname === '/runs', { timeout: 10000 })
      await waitDrawerClosed()
      await page.waitForTimeout(350)
      const s11 = await drawerState()
      await check('DRAWER-13', '确认放弃：才跳转 /runs；抽屉关闭、焦点落到新页标题/main.view、inert 清理', async () => {
        assert(s11.url.startsWith('/runs'), `url=${s11.url}`)
        assert(!s11.shellCls.includes('drawer-open') && !s11.scrim, '抽屉未关闭')
        assert(!s11.mainInert && !s11.skipInert, 'inert 残留')
        assert(!s11.inertAncestor, '焦点仍在 inert 节点')
        assert(s11.focusInMain && (s11.isHeading || s11.activeTag === 'main'), `焦点=${s11.activeTag}.${s11.activeClass} inMain=${s11.focusInMain} isHeading=${s11.isHeading}`)
        return `focus=${s11.activeTag}.${s11.activeClass} "${s11.activeText.slice(0, 24)}"`
      })
    }

    await check('GLOBAL-1', '全流程无页面 JS 异常', async () => {
      eq(pageErrors.length, 0, 'pageerror')
      return 'pageerror = 0'
    })
    await check('GLOBAL-2', '全流程未触发浏览器原生 alert/confirm/prompt', async () => {
      const native = browserDialogs.filter((d) => !d.startsWith('beforeunload'))
      eq(native.length, 0, '原生对话框')
      return 'native dialogs = 0'
    })

    /* =====================================================================
     * HTTP 响应 / requestfailed / console 审计门禁（§1.4 / §6.4）
     * 原 56 条用例与判定逻辑保持不变；以下 3 条为新增门禁（ID 以 AUDIT- 开头）。
     * ===================================================================== */
    const idleInfo = await auditor.waitForIdle({ quietMs: 250, timeoutMs: 3000 })
    if (!idleInfo.idle) auditWarnings.push(`末尾网络未完全静默（pending=${idleInfo.pending}, tasks=${idleInfo.tasks}）；HTTP 记录可能不完整`)
    httpResult = await auditor.finalize()
    group('AUDIT HTTP 响应/控制台')
    await check('AUDIT-HTTP-1', '全流程无未豁免的 HTTP 4xx/5xx（默认失败；仅精确白名单放行，fixture 命中次数校验）', async () => {
      const list = httpResult.failures.filter((f) => f.kind !== 'console_error' && f.kind !== 'requestfailed')
      assert(list.length === 0, list.map((f) => f.message).slice(0, 4).join(' | '))
      const hitSummary = httpResult.allowlist.rules.filter((r) => r.hit_count > 0).map((r) => `${r.id}×${r.hit_count}`).join(', ')
      return `responses=${httpResult.totals.responses}, 4xx=${httpResult.totals.responses_4xx}, 5xx=${httpResult.totals.responses_5xx}, allowlisted=${httpResult.totals.allowlisted} [${hitSummary}]`
    })
    await check('AUDIT-HTTP-2', '全流程无真实 requestfailed（显式 abort/导航卸载取消仅记录、不误报）', async () => {
      const list = httpResult.requestfailed.failed
      assert(list.length === 0, list.map((f) => `${f.method} ${f.path} ${f.failure}`).slice(0, 4).join(' | '))
      return `failed=0, canceled=${httpResult.requestfailed.canceled.length}${httpResult.requestfailed.canceled.length ? ' [' + [...new Set(httpResult.requestfailed.canceled.map((f) => f.canceled_reason))].join(', ') + ']' : ''}`
    })
    await check('AUDIT-CONSOLE-1', '全流程无未豁免 console.error（与白名单 HTTP 关联的预期资源日志不计；与已失败 HTTP 同源不重复计）', async () => {
      const list = httpResult.console_errors.filter((c) => c.verdict === 'unexpected')
      assert(list.length === 0, list.map((c) => `${c.text} @ ${c.location && c.location.path}`).slice(0, 4).join(' | '))
      return `total=${httpResult.console_errors.length}, unexpected=0, expected_allowlisted=${httpResult.totals.console_errors_expected_allowlisted}, correlated_http_failure=${httpResult.totals.console_errors_correlated_http_failure}, correlated_requestfailed=${httpResult.totals.console_errors_correlated_requestfailed}`
    })
  } finally {
    auditor.markClosing()
    await context.close()
    await browser.close()
  }

  // ── 证据元数据（§1.5）：源码状态、环境、被测前端构建摘要、退出码 ──────────
  const sourceEnd = collectSourceState({ exclude: sourceExcludes })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const warnings = [...auditWarnings]
  if (httpResult) warnings.push(...(httpResult.warnings || []))
  if (!sourceFields.source_stable) {
    warnings.push('源码在审计执行期间发生变化（source_start 与 source_end 指纹不同）；本结果绑定到开始快照，请冻结改动后重跑')
  }
  const localEnd = collectLocalWebDist()
  const servedEnd = await collectServedFrontend(BASE, { assetPaths: localEnd.assets.map((a) => a.path) })
  const servedStable =
    servedEnd.index_sha256 === servedStart.index_sha256 && servedEnd.assets_manifest_sha256 === servedStart.assets_manifest_sha256
  const localStable = localEnd.index_sha256 === localStart.index_sha256 && localEnd.manifest_sha256 === localStart.manifest_sha256
  if (!servedStable) warnings.push('被测服务返回的前端构建在审计期间发生变化（start/end 摘要不同）；请冻结前端重建后重跑')
  if (!localStable) warnings.push('本地 web/dist 在审计期间发生变化（start/end 摘要不同）；请冻结构建后重跑')
  if (servedLocalStart.comparable && (!servedLocalStart.index_matches || servedLocalStart.changed_assets.length || servedLocalStart.only_served.length || servedLocalStart.only_local.length)) {
    warnings.push(`被测服务返回的前端 dist 与本地 web/dist 不一致：index_matches=${servedLocalStart.index_matches}, changed_assets=${JSON.stringify(servedLocalStart.changed_assets)}, only_served=${JSON.stringify(servedLocalStart.only_served)}, only_local=${JSON.stringify(servedLocalStart.only_local)}（服务可能仍在用旧构建）`)
  }
  if (servedStart.errors && servedStart.errors.length) warnings.push(`采集 served frontend 时出现错误: ${servedStart.errors.join(' | ')}`)

  const legacy = results.filter((r) => !String(r.id).startsWith('AUDIT-'))
  const legacyPassed = legacy.filter((r) => r.ok).length
  const auditChecks = results.filter((r) => String(r.id).startsWith('AUDIT-'))
  const exitCode = failures.length ? 1 : 0
  const report = {
    audit_schema: 'data2x.frontend-behavior/v2',
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    base: BASE,
    browser: EDGE,
    qa_allow_unreachable_doris: QA_ALLOW,
    base_auth_mode: AUTH_MODE,
    context: BEHAVIOR_CONTEXT,
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    legacy_total: legacy.length,
    legacy_passed: legacyPassed,
    legacy_failed: legacy.length - legacyPassed,
    audit_checks_total: auditChecks.length,
    audit_checks_passed: auditChecks.filter((r) => r.ok).length,
    exit_code: exitCode,
    failures,
    warnings,
    results,
    pageErrors,
    browserDialogs,
    http: httpResult,
    consoleErrors: httpResult ? httpResult.console_errors.map((c) => c.text) : [],
    consoleErrorDetails: httpResult ? httpResult.console_errors : [],
    pageErrorDetails: httpResult ? httpResult.page_errors : [],
    allowlist_hits: httpResult ? httpResult.allowlist.hits : [],
    requestfailed: httpResult ? httpResult.requestfailed : null,
    environment: {
      ...collectEnvironment(pwInfo),
      browser: { name: 'chromium', version: browserVersion, executable: existsSync(EDGE) ? EDGE : 'playwright-default', headless: true },
      context: BEHAVIOR_CONTEXT,
    },
    command: commandInfo(process.argv),
    served_frontend: servedStart,
    served_frontend_end: {
      checked_at: servedEnd.checked_at,
      index_sha256: servedEnd.index_sha256,
      assets_manifest_sha256: servedEnd.assets_manifest_sha256,
      health_version: servedEnd.health ? servedEnd.health.version : null,
    },
    local_web_dist: localStart,
    served_matches_local: servedLocalStart,
    served_stable: servedStable,
    local_web_dist_stable: localStable,
    ...sourceFields,
    summary: {
      total: results.length,
      passed: results.filter((r) => r.ok).length,
      failed: failures.length,
      legacy_total: legacy.length,
      legacy_passed: legacyPassed,
      audit_checks_total: auditChecks.length,
      audit_checks_passed: auditChecks.filter((r) => r.ok).length,
      warnings: warnings.length,
      source_stable: sourceFields.source_stable,
      served_stable: servedStable,
      http: httpResult ? httpResult.totals : null,
      allowlist_hits: httpResult ? httpResult.allowlist_hits.length : 0,
      ok: failures.length === 0,
    },
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\nfrontend_behavior: ${report.passed}/${report.total} passed, ${report.failed} failed (legacy ${legacyPassed}/${legacy.length}, audit ${auditChecks.filter((r) => r.ok).length}/${auditChecks.length})`)
  if (httpResult) {
    console.log(
      `http: responses=${httpResult.totals.responses}, 4xx=${httpResult.totals.responses_4xx}, 5xx=${httpResult.totals.responses_5xx}, allowlisted=${httpResult.totals.allowlisted}, failed=${httpResult.totals.failed_responses}, requestfailed_failed=${httpResult.totals.requestfailed_failed}, canceled=${httpResult.totals.canceled}, console_unexpected=${httpResult.totals.console_errors_unexpected}`,
    )
    for (const r of httpResult.allowlist.rules) console.log(`  allowlist ${r.id} [${r.kind}] hits=${r.hit_count}`)
  }
  console.log('JSON: ' + OUT)
  if (failures.length) {
    console.log('FAILURES:')
    for (const f of failures) console.log(' - ' + f)
  }
  process.exitCode = exitCode
}

main().catch((e) => {
  console.error(e)
  // 中途失败时用 fatal 报告覆盖输出路径，避免上一轮通过的 JSON 被误当作本轮证据。
  try {
    const source = collectSourceState({ exclude: [...EVIDENCE_OUTPUT_EXCLUDES, OUT] })
    const fatal = {
      audit_schema: 'data2x.frontend-behavior/v2',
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
  } catch {
    /* best effort */
  }
  process.exitCode = 2
})
