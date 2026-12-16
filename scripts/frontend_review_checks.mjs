#!/usr/bin/env node
/**
 * 复审报告两项 UI 收尾的自动回归（P2-02 / P3-01）：
 *   - P2-02：Jobs 筛选 select 必须使用全局 .select 材质（默认 / focus / disabled 与 /jobs/new 的
 *            .select 参考控件 computed-style 一致；390 下高度 >=40px）；输出 1440/390 三态截图。
 *   - P3-01：顶栏 h1（页面标题）不得与页面内可见标题同名；Jobs/Catalog/DataHealth/Mv
 *            需保留介绍文字但使用不同文案的功能性标题。
 *
 * 用法：node scripts/frontend_review_checks.mjs --base=http://127.0.0.1:18877 \
 *          --json=docs/audit/frontend-review-final.json --shots=docs/audit/frontend-review-screenshots-final
 * 退出码：0 通过；1 有失败；2 环境错误。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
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
const OUT = path.resolve(args.json || 'docs/audit/frontend-review-final.json')
const SHOTS = path.resolve(args.shots || 'docs/audit/frontend-review-screenshots-final')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
]
const FILTER_LABELS = ['按状态筛选', '按数据源筛选', '按同步模式筛选', '排序方式']
const ROUTES = [
  ['dashboard', '/'], ['connections', '/connections'], ['catalog', '/catalog'], ['health', '/health'],
  ['jobs', '/jobs'], ['runs', '/runs'], ['mv', '/mv'], ['lineage', '/lineage'], ['modeling', '/modeling'],
  ['dataapi', '/dataapi'], ['metrics', '/metric-definitions'], ['quality', '/quality'], ['notify', '/notify'], ['settings', '/settings'],
]
const TITLE_PAGES = new Set(['jobs', 'catalog', 'health', 'mv'])

const sourceStart = collectSourceState({ exclude: [OUT, SHOTS] })
const startedAt = new Date().toISOString()
const checks = []
const failures = []
const addCheck = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok: !!ok, detail })
  if (!ok) failures.push({ id, name, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}

function styleSnapshot() {
  const fields = ['backgroundColor', 'borderTopColor', 'borderTopWidth', 'borderRadius', 'height', 'fontFamily', 'fontSize', 'paddingLeft', 'boxShadow', 'color', 'opacity', 'cursor']
  const root = document.querySelector('#app') || document.body
  const els = arguments[0] || []
  return els.map((el) => {
    void root
    const cs = getComputedStyle(el)
    const out = {}
    for (const f of fields) out[f] = cs[f]
    return out
  })
}

async function main() {
  const { pw, version: pwVersion } = loadPlaywright()
  mkdirSync(SHOTS, { recursive: true })
  const browser = await pw.chromium.launch({
    headless: true,
    executablePath: existsSync(EDGE) ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1'],
  })
  let browserVersion = null
  try { browserVersion = browser.version() } catch { /* optional */ }
  const report = { audit_schema: 'data2x.frontend-review/v1', generatedAt: startedAt, started_at: startedAt, base: BASE, titleChecks: [], selectChecks: [] }
  try {
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'zh-CN', colorScheme: 'light' })
      const page = await ctx.newPage()
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(String(e)))

      // ---------- P2-02 reference: /jobs/new 的全局 .select 控件 ----------
      await page.goto(BASE + '/jobs/new', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('[data-job-form]', { timeout: 20000 }).catch(() => {})
      await page.waitForFunction(() => {
        const el = document.querySelector('main.view select.select:not([disabled])')
        return !!el
      }, null, { timeout: 20000 }).catch(() => {})
      const refDefault = await page.evaluate(() => {
        const el = document.querySelector('main.view select.select:not([disabled])') || document.querySelector('main.view select.select')
        if (!el) return null
        const fields = ['backgroundColor', 'borderTopColor', 'borderTopWidth', 'borderRadius', 'height', 'fontFamily', 'fontSize', 'paddingLeft', 'boxShadow', 'color', 'opacity', 'cursor']
        const snap = (e) => Object.fromEntries(fields.map((f) => [f, getComputedStyle(e)[f]]))
        el.focus()
        const focused = snap(el)
        el.disabled = true
        const disabled = snap(el)
        el.disabled = false
        el.blur()
        return { default: snap(el), focus: focused, disabled }
      })
      addCheck(`P2-02-REF-${vp.name}`, `/jobs/new 存在可用于对比的全局 .select`, !!refDefault, refDefault ? `height=${refDefault.default.height} radius=${refDefault.default.borderRadius}` : '未找到 main.view select.select')

      // ---------- P2-02: /jobs 四个筛选 select ----------
      await page.goto(BASE + '/jobs', { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForSelector('.jobs-filter, .filter-grid', { timeout: 20000 }).catch(() => {})
      await page.waitForTimeout(700)
      const selInfo = await page.evaluate((labels) => {
        const fields = ['backgroundColor', 'borderTopColor', 'borderTopWidth', 'borderRadius', 'height', 'fontFamily', 'fontSize', 'paddingLeft', 'boxShadow', 'color', 'opacity', 'cursor']
        const snap = (e) => Object.fromEntries(fields.map((f) => [f, getComputedStyle(e)[f]]))
        return labels.map((label) => {
          const el = document.querySelector(`main.view select[aria-label="${label}"]`)
          if (!el) return { label, missing: true }
          el.focus()
          const focused = snap(el)
          el.disabled = true
          const disabled = snap(el)
          el.disabled = false
          el.blur()
          return { label, cls: String(el.className), default: snap(el), focus: focused, disabled }
        })
      }, FILTER_LABELS)
      for (const s of selInfo) {
        if (s.missing) { addCheck(`P2-02-EXISTS-${vp.name}-${s.label}`, `筛选控件「${s.label}」存在`, false, '未找到'); continue }
        addCheck(`P2-02-CLASS-${vp.name}-${s.label}`, `筛选「${s.label}」使用全局 .select 类`, /\bselect\b/.test(s.cls), `class="${s.cls}"`)
        if (refDefault) {
          const diff = (a, b) => Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => `${k}: ${a[k]} vs ${b[k]}`)
          const d1 = diff(s.default, refDefault.default)
          const d2 = diff(s.focus, refDefault.focus)
          const d3 = diff(s.disabled, refDefault.disabled)
          addCheck(`P2-02-DEFAULT-${vp.name}-${s.label}`, `默认态材质与 /jobs/new .select 一致`, d1.length === 0, d1.length ? d1.join('; ') : 'all equal')
          addCheck(`P2-02-FOCUS-${vp.name}-${s.label}`, `focus 态 ring 与 .select 一致`, d2.length === 0, d2.length ? d2.join('; ') : 'all equal')
          addCheck(`P2-02-DISABLED-${vp.name}-${s.label}`, `disabled 态与 .select 一致`, d3.length === 0, d3.length ? d3.join('; ') : 'all equal')
          const minH = vp.width <= 1024 ? 40 : 32
          addCheck(`P2-02-HEIGHT-${vp.name}-${s.label}`, `触控/桌面高度满足（>=${minH}px）`, parseFloat(s.default.height) >= minH, `height=${s.default.height}`)
        }
      }
      // 截图：默认 / focus / disabled
      const shotPrefix = path.join(SHOTS, `review-jobs-filter-${vp.name}`)
      await page.evaluate(() => { window.scrollTo(0, 0); const v = document.querySelector('main.view'); if (v) v.scrollTop = 0 })
      await page.waitForTimeout(250)
      await page.screenshot({ path: `${shotPrefix}-default.png` })
      await page.evaluate(() => { const el = document.querySelector('main.view select[aria-label="按状态筛选"]'); if (el) el.focus() })
      await page.waitForTimeout(200)
      await page.screenshot({ path: `${shotPrefix}-focus.png` })
      await page.evaluate(() => { for (const el of document.querySelectorAll('main.view select.ff-inp, main.view select[aria-label]')) el.disabled = true })
      await page.waitForTimeout(200)
      await page.screenshot({ path: `${shotPrefix}-disabled.png` })
      // 恢复 disabled，避免后续检查受影响
      await page.evaluate(() => { for (const el of document.querySelectorAll('main.view select.ff-inp, main.view select[aria-label]')) el.disabled = false })

      report.selectChecks.push({ viewport: vp.name, reference: refDefault, filters: selInfo, screenshots: ['default', 'focus', 'disabled'].map((s) => `${shotPrefix}-${s}.png`) })
      addCheck(`P2-02-NO-PAGEERR-${vp.name}`, 'Jobs 页面无 pageerror', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

      // ---------- P3-01 标题去重：顶栏 h1 vs 页面内标题 ----------
      for (const [name, url] of ROUTES) {
        await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
        await page.waitForSelector('main.view', { timeout: 20000 }).catch(() => {})
        await page.waitForTimeout(450)
        const t = await page.evaluate(() => {
          const vis = (el) => {
            const r = el.getBoundingClientRect(); const cs = getComputedStyle(el)
            return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden'
          }
          const top = document.querySelector('.topbar h1')
          const topText = (top?.textContent || '').replace(/\s+/g, ' ').trim()
          const inside = [...document.querySelectorAll('main.view h1, main.view h2, main.view h3, main.view .hero-title, main.view .page-title, main.view .dh-title')].filter(vis)
          const headings = inside.map((el) => ({ tag: el.tagName.toLowerCase(), cls: String(el.className || ''), text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) }))
          return { topText, headings, hasFunctional: headings.some((h) => h.text && h.text !== topText) }
        })
        report.titleChecks.push({ viewport: vp.name, route: name, url, ...t })
        const dup = t.headings.filter((h) => h.text && h.text === t.topText)
        addCheck(`P3-01-DUP-${vp.name}-${name}`, `页面内标题不与顶栏 h1「${t.topText}」重复`, dup.length === 0, dup.length ? dup.map((h) => `${h.tag}.${h.cls}"${h.text}"`).join(', ') : 'ok')
        if (TITLE_PAGES.has(name)) {
          addCheck(`P3-01-FUNCTIONAL-${vp.name}-${name}`, '保留功能性页内标题（与顶栏不同文案）', t.hasFunctional, t.headings.map((h) => `"${h.text}"`).join(' | ').slice(0, 200))
        }
      }
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
  const passed = checks.filter((c) => c.ok).length
  const failed = checks.length - passed
  Object.assign(report, {
    completed_at: new Date().toISOString(),
    command: commandInfo(process.argv),
    environment: {
      ...collectEnvironment({ version: pwVersion, module: 'playwright' }),
      browser: { name: 'Microsoft Edge (Playwright Chromium)', executable: EDGE, version: browserVersion },
      context: { locale: 'zh-CN', colorScheme: 'light', viewports: VIEWPORTS.map((v) => v.name), headless: true, gpu: 'disabled (--disable-gpu; 不用于 GPU 性能结论)' },
    },
    ...sourceReportFields(sourceStart, collectSourceState({ exclude: [OUT, SHOTS] })),
    total: checks.length,
    passed,
    failed,
    exit_code: failed > 0 ? 1 : 0,
    checks,
    failures,
  })
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8')
  console.log(`\nfrontend_review: ${passed}/${checks.length} checks passed, ${failed} failed, exit=${report.exit_code}`)
  console.log('JSON: ' + OUT)
  console.log('screenshots: ' + SHOTS)
  process.exitCode = report.exit_code
}

main().catch((e) => { console.error(e); process.exitCode = 2 })
