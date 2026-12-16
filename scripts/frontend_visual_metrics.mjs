#!/usr/bin/env node
/**
 * DOM 级别的视觉/可读性指标（与 frontend_audit.mjs 的布局审计互补）。
 *
 * 当前执行环境不能把截图作为图像输入，因此「人工看图」由这套可复现的量测 + 截图存盘补足：
 *   - 每路由可见文本的 WCAG 对比度（按真实计算色 + 祖先背景合成，渐变取首色近似）；
 *   - 手机/平板关键交互控件的实际触控尺寸（<32px 记录）；
 *   - 页面标题层级（h1 数量/字号）、内容左边缘对齐；
 *   - 页面级横向溢出；
 *   - 首屏主操作与 h1 是否可见。
 *
 * 用法：
 *   node scripts/frontend_visual_metrics.mjs --base=http://127.0.0.1:18877 \
 *        --json=docs/audit/frontend-visual-metrics-final.json
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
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
const OUT = path.resolve(args.json || 'docs/audit/frontend-visual-metrics-final.json')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
// selftest 用：只缩短每页稳定等待，不改变检查逻辑；正式运行默认 650ms。
const WAIT_MS = Math.max(0, Number(args['wait-ms'] ?? 650))
const VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1280x720', width: 1280, height: 720 },
  { name: '1024x768', width: 1024, height: 768 },
  { name: '768x1024', width: 768, height: 1024 },
  { name: '390x844', width: 390, height: 844 },
]
const ROUTES = [
  ['dashboard', '/'], ['connections', '/connections'], ['catalog', '/catalog'], ['health', '/health'],
  ['jobs', '/jobs'], ['runs', '/runs'], ['mv', '/mv'], ['lineage', '/lineage'], ['modeling', '/modeling'],
  ['dataapi', '/dataapi'], ['metrics', '/metric-definitions'], ['quality', '/quality'], ['notify', '/notify'], ['settings', '/settings'],
]

// 该函数在浏览器上下文执行；不要依赖 Node 变量。
const collect = () => {
  const vis = (el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden' &&
      r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight
  }
  const parse = (str) => {
    const m = String(str || '').match(/rgba?\(([^)]+)\)/)
    if (!m) return null
    const p = m[1].split(/[,/\s]+/).filter(Boolean).map(Number)
    if (p.length < 3 || p.some((n) => !Number.isFinite(n))) return null
    return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1]
  }
  const blend = (fg, bg) => {
    const a = fg[3] == null ? 1 : fg[3]
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]
  }
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
  }
  const ratio = (a, b) => {
    const l1 = lum(a), l2 = lum(b)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }
  const bgOf = (el) => {
    let bg = [231, 236, 247, 1]
    const chain = []
    for (let n = el; n; n = n.parentElement) chain.push(n)
    chain.reverse()
    for (const n of chain) {
      const cs = getComputedStyle(n)
      if (n !== document.body && cs.backgroundImage && cs.backgroundImage !== 'none') {
        const stops = [...cs.backgroundImage.matchAll(/rgba?\([^)]+\)/g)]
          .map((m) => parse(m[0])).filter((c) => c && c[3] > 0)
        if (stops.length) bg = blend(stops[0], bg)
      }
      const c = parse(cs.backgroundColor)
      if (c && c[3] > 0) bg = blend(c, bg)
    }
    return bg
  }
  const opacityOf = (el) => {
    let o = 1
    for (let n = el; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity || 1)
    return o
  }
  const label = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
    return `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}`
  }
  const txt = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent || '').join(' ').replace(/\s+/g, ' ').trim()

  // ---- 对比度：只统计有直接文本节点的可见元素（排除 disabled / 透明元素）----
  const contrastBad = []
  let textChecked = 0
  for (const el of document.querySelectorAll('body *')) {
    if (!vis(el)) continue
    if (['SCRIPT', 'STYLE', 'OPTION', 'NOSCRIPT', 'TITLE'].includes(el.tagName)) continue
    const t = txt(el)
    if (t.length < 2) continue
    if (el.closest('[disabled], [aria-disabled="true"], [inert]')) continue
    if (el.closest('[aria-hidden="true"]') || el.getAttribute('aria-hidden') === 'true') continue
    const cs = getComputedStyle(el)
    const fg = parse(cs.color)
    if (!fg) continue
    if (opacityOf(el) < 0.98) continue
    if (cs.webkitTextFillColor && cs.webkitTextFillColor.startsWith('rgba(0, 0, 0, 0)')) continue
    const bg = bgOf(el)
    const r = ratio(fg, bg)
    const fs = parseFloat(cs.fontSize)
    const fw = Number(cs.fontWeight) || 400
    const large = fs >= 24 || (fs >= 18.66 && fw >= 700)
    const need = large ? 3 : 4.5
    textChecked++
    if (r + 0.05 < need) {
      contrastBad.push({
        ratio: Math.round(r * 100) / 100, need, fs, fw,
        text: t.slice(0, 40),
        sel: label(el),
        fg: cs.color,
        bg: `rgb(${bg.slice(0, 3).map((n) => Math.round(n)).join(',')})`,
      })
    }
  }
  const cBadSorted = contrastBad.sort((a, b) => a.ratio - b.ratio)
  // 去重（相同 selector+text 只保留一次）
  const cSeen = new Set()
  const contrastSample = cBadSorted.filter((x) => {
    const k = x.sel + '|' + x.text + '|' + x.fg
    if (cSeen.has(k)) return false
    cSeen.add(k)
    return true
  }).slice(0, 20)

  // ---- 触控尺寸（只检查明确的可点击控件；复选/单选的原生小框由 label 承担点击，另行跳过）----
  const touchBad = []
  const ctrlSel = 'button, a.btn, .btn, .menu-btn, [role="button"], select, .input, .seg, .chip, .page-num, .pager-arrow, .tab'
  for (const el of document.querySelectorAll(ctrlSel)) {
    if (!vis(el)) continue
    if (el.closest('[inert]') || el.closest('[aria-hidden="true"]')) continue
    if (el.matches('input[type="checkbox"], input[type="radio"]')) continue
    const r = el.getBoundingClientRect()
    if (r.height < 32 || r.width < 24) {
      touchBad.push({ sel: label(el), w: Math.round(r.width), h: Math.round(r.height), text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 24) })
    }
  }
  const tSeen = new Set()
  const touchSample = touchBad.filter((x) => {
    const k = x.sel + '|' + x.text
    if (tSeen.has(k)) return false
    tSeen.add(k)
    return true
  }).slice(0, 20)

  // ---- 标题与对齐 ----
  const h1s = [...document.querySelectorAll('h1')].filter(vis).map((el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return { text: el.textContent.trim().slice(0, 30), fs: parseFloat(cs.fontSize), left: Math.round(r.left), top: Math.round(r.top), inView: !!el.closest('main.view'), inTopbar: !!el.closest('.topbar') }
  })
  const view = document.querySelector('main.view')
  const vcs = view ? getComputedStyle(view) : null
  const contentLeft = view ? Math.round(view.getBoundingClientRect().left + (vcs ? parseFloat(vcs.paddingLeft) : 0)) : null
  const firstContent = view ? view.querySelector('.card, .jobs-hero, .dh-hero, .page-head, .page > .row, .col > .row') : null
  const firstLeft = firstContent ? Math.round(firstContent.getBoundingClientRect().left) : null
  const topbarH1 = document.querySelector('.topbar h1')
  const topbarLeft = topbarH1 ? Math.round(topbarH1.getBoundingClientRect().left) : null
  // 首屏主操作：在 main.view 视口内可见的 primary 按钮或链接
  const primary = [...(view ? view.querySelectorAll('.btn-primary, .btn-primary.btn-sm, a.btn-primary') : [])].filter(vis)
  const primaryTop = primary.length ? Math.round(Math.min(...primary.map((el) => el.getBoundingClientRect().top))) : null

  return {
    route: location.pathname + location.search,
    innerWidth, docScrollWidth: document.documentElement.scrollWidth,
    // main.view 自己是纵向滚动容器；若它出现横向滚动（scrollWidth > clientWidth），
    // document.scrollWidth 看不出来（正文被 .view 吞掉），但用户确实会横向滚动，必须算 overflow。
    viewScrollWidth: view ? view.scrollWidth : null,
    viewClientWidth: view ? view.clientWidth : null,
    contrast: { checked: textChecked, badCount: contrastBad.length, sample: contrastSample },
    touch: { badCount: touchBad.length, sample: touchSample },
    headings: { h1s, h1Count: h1s.length },
    align: { contentLeft, firstLeft, delta: firstLeft == null ? null : firstLeft - contentLeft, topbarLeft },
    primaryTop,
  }
}

/**
 * 纯函数：把汇总结果转成可执行的质量门禁 failures（导出供 selftest 做反向用例）。
 * 任何一项真实异常都必须让 CLI exit 1，不能只打印数字后返回成功。
 */
export function buildVisualFailures(summary, routeChecksActual, routeChecksExpected) {
  const failures = []
  const fail = (id, message) => failures.push({ id, message })
  if (routeChecksActual !== routeChecksExpected) {
    fail('ROUTE-COUNT', `实际检查 ${routeChecksActual} 条 ≠ 预期 ${routeChecksExpected}（有路由未加载或被跳过）`)
  }
  if ((summary.contrastBadTotal || 0) > 0) {
    fail('CONTRAST', `WCAG 对比度不达标 ${summary.contrastBadTotal} 处（正常文字需 ≥4.5:1，大号文字 ≥3:1）：` + (summary.contrastTop || []).slice(0, 3).map((x) => `${x.sel} ${x.ratio}:1 "${String(x.text || '').slice(0, 18)}"`).join(' | '))
  }
  if ((summary.touchBadTotal || 0) > 0) {
    fail('TOUCH', `触控目标 <32px 的控件 ${summary.touchBadTotal} 个（≤1024 视口）`)
  }
  if ((summary.h1Missing || []).length > 0) {
    fail('H1-MISSING', `缺少 h1 的页面：${summary.h1Missing.join(', ')}`)
  }
  if ((summary.h1Duplicate || []).length > 0) {
    fail('H1-DUPLICATE', `h1 重复（应每页 1 个）：${summary.h1Duplicate.join(', ')}`)
  }
  if ((summary.alignMismatch || []).length > 0) {
    fail('ALIGN', `内容左边缘与 .view padding 不一致：${summary.alignMismatch.join(', ')}`)
  }
  if ((summary.overflow || []).length > 0) {
    fail('OVERFLOW', `页面级横向溢出：${summary.overflow.join(', ')}`)
  }
  return failures
}

async function main() {
  const sourceStart = collectSourceState({ exclude: [OUT] })
  const startedAt = new Date().toISOString()
  const { pw, version: pwVersion } = loadPlaywright()
  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1'] })
  let browserVersion = null
  try { browserVersion = browser.version() } catch { /* optional */ }
  const report = { audit_schema: 'data2x.frontend-visual-metrics/v1', generatedAt: startedAt, started_at: startedAt, base: BASE, browser: EDGE, viewports: [], summary: {} }
  try {
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'zh-CN', colorScheme: 'light' })
      const page = await ctx.newPage()
      const routes = []
      for (const [name, url] of ROUTES) {
        // QA 服务可能正被并行的行为脚本占用；仅对导航层瞬时失败重试一次（不是吞 HTTP 500）。
        for (let attempt = 0; ; attempt++) {
          try {
            await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 })
            break
          } catch (e) {
            if (attempt >= 1) throw e
            await page.waitForTimeout(700)
          }
        }
        await page.waitForSelector('main.view', { timeout: 20000 }).catch(() => {})
        await page.waitForTimeout(WAIT_MS)
        const m = await page.evaluate(collect)
        m.name = name
        routes.push(m)
      }
      report.viewports.push({ viewport: vp.name, routes })
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
  const allRoutes = report.viewports.flatMap((v) => v.routes.map((r) => ({ ...r, viewport: v.viewport })))
  // 触控尺寸只对平板/手机（≤1024 宽）作硬指标；桌面 1440/1280 的 28–30px 紧凑行内按钮
  // 属于鼠标工作台的密度设计（任务书允许紧凑表格约 32px），单独计数不混入 touchBadTotal。
  const touchViewports = new Set(['1024x768', '768x1024', '390x844'])
  report.summary = {
    routeChecks: allRoutes.length,
    contrastBadTotal: allRoutes.reduce((n, r) => n + r.contrast.badCount, 0),
    touchBadTotal: allRoutes.filter((r) => touchViewports.has(r.viewport)).reduce((n, r) => n + r.touch.badCount, 0),
    desktopCompactControls: allRoutes.filter((r) => !touchViewports.has(r.viewport)).reduce((n, r) => n + r.touch.badCount, 0),
    h1Missing: allRoutes.filter((r) => r.headings.h1Count === 0).map((r) => `${r.viewport} ${r.route}`),
    h1Duplicate: allRoutes.filter((r) => r.headings.h1Count > 1).map((r) => `${r.viewport} ${r.route}`),
    alignMismatch: allRoutes.filter((r) => r.align.delta != null && Math.abs(r.align.delta) > 1).map((r) => `${r.viewport} ${r.route}: delta=${r.align.delta}`),
    overflow: allRoutes.filter((r) =>
      r.docScrollWidth > r.innerWidth + 1 ||
      (r.viewScrollWidth != null && r.viewClientWidth != null && r.viewScrollWidth > r.viewClientWidth + 1),
    ).map((r) => {
      const parts = []
      if (r.docScrollWidth > r.innerWidth + 1) parts.push(`doc ${r.docScrollWidth}>${r.innerWidth}`)
      if (r.viewScrollWidth != null && r.viewClientWidth != null && r.viewScrollWidth > r.viewClientWidth + 1) parts.push(`view ${r.viewScrollWidth}>${r.viewClientWidth}`)
      return `${r.viewport} ${r.route}: ${parts.join('; ')}`
    }),
    touchBadMobile: allRoutes.filter((r) => r.viewport === '390x844' || r.viewport === '768x1024').flatMap((r) => r.touch.sample.map((x) => `${r.viewport} ${r.route}: ${x.sel} ${x.w}x${x.h} ${x.text}`)),
    contrastTop: (() => {
      const m = new Map()
      for (const r of allRoutes) for (const x of r.contrast.sample) {
        const k = `${x.sel}|${x.fg}|${x.bg}|${x.text}`
        if (!m.has(k)) m.set(k, { ...x, seen: [] })
        m.get(k).seen.push(`${r.viewport} ${r.route}`)
      }
      return [...m.values()].sort((a, b) => a.ratio - b.ratio).slice(0, 30)
    })(),
  }
  // 质量门禁：把汇总异常转成 failures + 真实退出码（复审 P2-01：此前无条件 exit 0）。
  const expectedRouteChecks = VIEWPORTS.length * ROUTES.length
  const sm = report.summary
  const failures = buildVisualFailures(sm, allRoutes.length, expectedRouteChecks)
  report.route_checks = allRoutes.length
  report.route_checks_expected = expectedRouteChecks
  report.failures = failures
  report.exit_code = failures.length > 0 ? 1 : 0
  report.completed_at = new Date().toISOString()
  report.command = commandInfo(process.argv)
  report.environment = {
    ...collectEnvironment({ version: pwVersion, module: 'playwright' }),
    browser: { name: 'Microsoft Edge (Playwright Chromium)', executable: EDGE, version: browserVersion },
    context: { locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1, viewports: VIEWPORTS.map((v) => v.name) },
  }
  Object.assign(report, sourceReportFields(sourceStart, collectSourceState({ exclude: [OUT] })))
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`visual_metrics: ${allRoutes.length} route checks; contrast bad=${report.summary.contrastBadTotal}; touch bad=${report.summary.touchBadTotal}; h1 missing=${report.summary.h1Missing.length}; h1 duplicate=${report.summary.h1Duplicate.length}; align mismatch=${report.summary.alignMismatch.length}; overflow=${report.summary.overflow.length}`)
  console.log('contrast top:')
  for (const x of report.summary.contrastTop.slice(0, 12)) console.log(`  ${x.ratio} (need ${x.need}) ${x.sel} "${x.text}" fg=${x.fg} bg=${x.bg} @ ${x.seen.slice(0, 3).join(', ')}`)
  console.log('touch mobile sample:', report.summary.touchBadMobile.slice(0, 12))
  if (failures.length) {
    console.log(`FAILURES (${failures.length}):`)
    for (const f of failures) console.log(`  - [${f.id}] ${f.message}`)
  } else {
    console.log('visual_metrics gate: passed (0 failures)')
  }
  console.log('JSON: ' + OUT)
  process.exitCode = report.exit_code
}

// 仅作为 CLI 执行入口时运行；被 selftest import（buildVisualFailures）时不启动浏览器。
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e); process.exitCode = 2 })
}
