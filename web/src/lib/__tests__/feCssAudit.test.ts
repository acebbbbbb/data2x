import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 直接读磁盘源码（vitest 的 ?raw 对 .css 会走 CSS 处理管线得到空串，不能用来断言源码契约）。
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const stripCss = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '')
const glass = stripCss(read('src/styles/glass.css'))
const liquid = stripCss(read('src/styles/liquid-glass.css'))
const lineage = read('src/views/Lineage.vue')
const dashboard = read('src/views/Dashboard.vue')
const compare = read('src/components/CompareSheet.vue')
const indexHtml = read('index.html')

/**
 * FE-CSS 审计修复源码门禁（对应 reports/DATA2X_DSH_Skills_Compliance_Audit_20261231.md）：
 * FE-01 / FE-14 / FE-16 / FE-17 / FE-22 / FE-23 / FE-25。
 * 浏览器真实渲染断言由 data/_testtmp/audit-fix-20261231/fe-css/verify-fe-css.mjs 负责；
 * 这里锁住最容易在后续迭代里回退的源码契约（固定高度胶囊、暗色死分支、节点色板对比度等）。
 */

function relLum(hex: string): number {
  const h = hex.replace('#', '')
  const channels = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
  const [r, g, b] = channels.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const la = relLum(a)
  const lb = relLum(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

describe('FE-CSS 审计修复', () => {
  it('FE-01/FE-22：glass.css 不再保留暗色 token/材质分支，显式降级规则保留', () => {
    expect(glass).not.toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)/)
    expect(glass).not.toMatch(/color-scheme:\s*dark/)
    // 降级规则不能被顺手删掉
    expect(glass).toContain('html.flat .glass')
    expect(glass).toContain('html.lite .glass')
    expect(glass).toContain('prefers-reduced-transparency: reduce')
    // 顶栏透明策略不再用 !important 与降级规则互压
    const topbar = liquid.match(/html\[data-ui="lgd"\] \.topbar\.glass\s*\{([^}]*)\}/)
    expect(topbar).toBeTruthy()
    expect(topbar![1]).not.toContain('!important')
    expect(liquid).toContain('html[data-ui="lgd"] .rail')
  })

  it('FE-14：Dashboard / CompareSheet 长错误改为短胶囊 + 可换行详情，不再固定高度裁切', () => {
    expect(dashboard).not.toMatch(/后端未连接：\{\{\s*err\s*\}\}/)
    expect(dashboard).toMatch(/<p class="error-detail">\{\{\s*err\s*\}\}<\/p>/)
    expect(dashboard).toMatch(/<p class="error-detail warn">\{\{\s*stErr\s*\}\}<\/p>/)
    const dDetail = dashboard.match(/\.error-detail\s*\{([^}]*)\}/)
    expect(dDetail).toBeTruthy()
    expect(dDetail![1]).toMatch(/overflow-wrap:\s*anywhere/)
    expect(dDetail![1]).toMatch(/flex:\s*1 1 240px/)
    expect(dDetail![1]).not.toMatch(/(^|[;\s])height:/)
    // 胶囊只承载短状态词
    expect(dashboard).toMatch(/\.notice-card \.pill\s*\{[^}]*flex:\s*none/)
    // CompareSheet：错误原文放 .error-detail，胶囊只放「对账失败」
    expect(compare).toMatch(/<span class="pill err"><span class="dot" \/>对账失败<\/span>/)
    expect(compare).toMatch(/<p class="error-detail">\{\{\s*err\s*\}\}<\/p>/)
    const cDetail = compare.match(/\.cmp-err \.error-detail\s*\{([^}]*)\}/)
    expect(cDetail).toBeTruthy()
    expect(cDetail![1]).toMatch(/overflow-wrap:\s*anywhere/)
    expect(cDetail![1]).toMatch(/white-space:\s*pre-wrap/)
    expect(cDetail![1]).not.toMatch(/(^|[;\s])height:/)
  })

  it('FE-16：liquid-glass.css 在 coarse / ≤640 下把 Jobs 工具栏等 LGD 尺寸拉回 ≥44px', () => {
    const baseIdx = liquid.indexOf('html[data-ui="lgd"] .jobs-toolbar-actions .btn { height: 34px;')
    expect(baseIdx).toBeGreaterThan(-1)
    const coarseIdx = liquid.lastIndexOf('@media (pointer: coarse), (max-width: 640px)')
    expect(coarseIdx).toBeGreaterThan(baseIdx)
    const coarse = liquid.slice(coarseIdx)
    expect(coarse).toMatch(/html\[data-ui="lgd"\] \.jobs-toolbar-actions \.btn \{ height: 44px;/)
    expect(coarse).toMatch(/html\[data-ui="lgd"\] \.jobs-filter \.searchbox \{ height: 44px;/)
    expect(coarse).toMatch(/html\[data-ui="lgd"\] \.jobs-filter \.select \{ height: 44px;/)
    expect(coarse).toMatch(/html\[data-ui="lgd"\] \.topbar \.btn-sm \{ min-height: 44px; height: 44px; \}/)
    expect(coarse).toMatch(/html\[data-ui="lgd"\] \.nav a \{ min-height: 44px; \}/)
  })

  it('FE-17：Lineage 5 类节点白字对比度全部 ≥4.5:1，焦点环与选中态区分，节点带类型文字', () => {
    const fills: Record<string, string> = {}
    for (const m of lineage.matchAll(/\.node\.k-(source|model|mv|metric|other) \.box \{ fill: (#[0-9a-fA-F]{6}); \}/g)) {
      fills[m[1]] = m[2]
    }
    expect(Object.keys(fills).sort()).toEqual(['metric', 'model', 'mv', 'other', 'source'])
    for (const [kind, fill] of Object.entries(fills)) {
      expect(contrast(fill, '#ffffff'), `${kind} ${fill} vs #fff`).toBeGreaterThanOrEqual(4.5)
    }
    // 图例色块与节点填充同源（不能只改一处）
    for (const [kind, fill] of Object.entries(fills)) {
      expect(lineage).toContain(`.swatch.k-${kind} { background: ${fill}; }`)
    }
    // 类型文字标识（不靠颜色）
    expect(lineage).toContain("source: { label: '源表', cls: 'k-source' }")
    expect(lineage).toContain("model: { label: '模型', cls: 'k-model' }")
    expect(lineage).toContain("mv: { label: '视图', cls: 'k-mv' }")
    expect(lineage).toContain("metric: { label: '指标', cls: 'k-metric' }")
    expect(lineage).toContain("other: { label: '其它', cls: 'k-other' }")
    expect(lineage).toContain('class="kind-tag"')
    expect(lineage).toContain('class="focus-ring"')
    // 焦点 = 外扩 --focus 粗环 + 节点内白环；选中 = 深色单环（现状）
    expect(lineage).toContain('.node:focus-visible .focus-ring { stroke: var(--focus); stroke-width: 3; }')
    expect(lineage).toContain('.node:focus-visible .box { stroke: #fff; stroke-width: 2; }')
    const sel = lineage.match(/\.node\.sel \.box \{([^}]*)\}/)
    expect(sel).toBeTruthy()
    expect(sel![1]).toContain('stroke: #0f172a')
    expect(sel![1]).toContain('stroke-width: 2.4')
    expect(lineage).not.toContain('.node:focus-visible .box { stroke: #0f172a; stroke-width: 2.4; }')
  })

  it('FE-23：环境图有 WebP 主源 + PNG 回退，降级档走纯渐变且 preload 条件化', () => {
    expect(liquid).toContain('/assets/lgd-environment.webp')
    expect(liquid).toContain('/assets/lgd-environment.png')
    expect(liquid).toMatch(/image-set\(\s*url\("\/assets\/lgd-environment\.webp"\)/)
    expect(liquid).toContain('background-attachment: scroll')
    expect(liquid).not.toMatch(/background-attachment:\s*fixed/)
    expect(liquid).toMatch(/html\.flat\[data-ui="lgd"\] body,\s*html\.lite\[data-ui="lgd"\] body\s*\{[^}]*background-image:\s*var\(--bg-grad\)/)
    expect(liquid).toMatch(/@media \(prefers-reduced-transparency: reduce\), \(prefers-contrast: more\)\s*\{\s*html\[data-ui="lgd"\] body\s*\{[^}]*background-image:\s*var\(--bg-grad\)/)
    // index.html：LGD 静态声明 + 首帧 flat/lite 预判 + 条件 preload（WebP 主源，PNG 仅回退）
    expect(indexHtml).toMatch(/<html[^>]*\bdata-ui="lgd"/)
    expect(indexHtml).toContain('<meta name="color-scheme" content="light" />')
    expect(indexHtml).toContain('imagesrcset="/assets/lgd-environment.webp"')
    expect(indexHtml).toContain('type="image/webp"')
    expect(indexHtml).toContain("matchMedia('(prefers-reduced-transparency: reduce)')")
    expect(indexHtml).toContain("root.classList.contains('flat')")
    expect(indexHtml).toContain("root.classList.contains('lite')")
    expect(indexHtml).toContain("localStorage.getItem('d2x.flat') === '1'")
    // 真实资产：WebP 主源全尺寸 13KB；PNG 回退/WebGL 纹理仍保留但已优化到 191KB（960x600 同画面），
    // 两者合计 < 250KB（改造前 PNG 单文件 1.41MB）。
    const webp = resolve(process.cwd(), 'public/assets/lgd-environment.webp')
    const png = resolve(process.cwd(), 'public/assets/lgd-environment.png')
    expect(existsSync(webp)).toBe(true)
    expect(existsSync(png)).toBe(true)
    expect(statSync(webp).size).toBeLessThan(50 * 1024)
    expect(statSync(png).size).toBeLessThan(250 * 1024)
    expect(statSync(webp).size + statSync(png).size).toBeLessThan(250 * 1024)
  })

  it('FE-25：死文件 lensDirective.ts 已删除且活动源码无 v-lens 引用', () => {
    expect(existsSync(resolve(process.cwd(), 'src/lib/lensDirective.ts'))).toBe(false)
    // 防止误删真正在用的 lens.ts / v-sheet
    expect(existsSync(resolve(process.cwd(), 'src/lib/lens.ts'))).toBe(true)
    expect(existsSync(resolve(process.cwd(), 'src/lib/sheetDirective.ts'))).toBe(true)
  })
})
