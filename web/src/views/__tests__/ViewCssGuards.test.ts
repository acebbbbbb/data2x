// @vitest-environment happy-dom
/**
 * 视图 CSS 回归护栏（FE-01 / FE-16 / FE-21）：
 * 静态读取 .vue 的 <style> 段（去掉注释），断言容易在后续重构中被改回去的关键规则：
 * - Notify/Runs 不再有 prefers-color-scheme: dark 深色背景覆盖（LGD 恒浅色）；
 * - Runs .date 在 pointer:coarse / ≤640 下为 44px；.hseg 在 ≤680 明确 2×2；
 * - Mv .input-sm 的 coarse 44px 规则排在基础规则与 ≤1024 规则之后。
 */
import { describe, expect, it } from 'vitest'
import NotifySrc from '../Notify.vue?raw'
import RunsSrc from '../Runs.vue?raw'
import MvSrc from '../Mv.vue?raw'

function source(name: string): string {
  // 通过 Vite raw import 读取源码文本，避免依赖 Node 类型声明。
  if (name === 'Notify.vue') return NotifySrc
  if (name === 'Runs.vue') return RunsSrc
  if (name === 'Mv.vue') return MvSrc
  throw new Error(`未登记源码：${name}`)
}
function styleOf(src: string): string {
  const m = src.match(/<style[^>]*>([\s\S]*?)<\/style>/)
  const css = m ? m[1] : src
  return css.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '')
}

describe('FE-01 深色媒体规则清理', () => {
  it('Notify.vue / Runs.vue 不再包含 prefers-color-scheme: dark 媒体规则', () => {
    for (const name of ['Notify.vue', 'Runs.vue']) {
      const css = styleOf(source(name))
      expect(css, name).not.toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/)
      expect(css, name).not.toContain('prefers-color-scheme: dark')
    }
  })
})

describe('FE-16 触控 44px 规则', () => {
  it('Runs.vue：.date 在 coarse/≤640 媒体块内为 44px，且位于基础 32px 规则之后', () => {
    const css = styleOf(source('Runs.vue'))
    const baseIdx = css.indexOf('.date { height: 32px;')
    expect(baseIdx).toBeGreaterThan(-1)
    const coarseIdx = css.indexOf('@media (pointer: coarse), (max-width: 640px) {')
    expect(coarseIdx).toBeGreaterThan(baseIdx)
    const coarse = css.slice(coarseIdx)
    expect(coarse).toMatch(/\.date\s*\{\s*height:\s*44px;\s*\}/)
    expect(coarse).toMatch(/\.hseg \.seg\s*\{\s*height:\s*44px;\s*\}/)
  })

  it('Mv.vue：.input-sm 的 coarse 44px 规则排在基础规则与 ≤1024 规则之后', () => {
    const css = styleOf(source('Mv.vue'))
    const baseIdx = css.search(/\.input-sm\s*\{\s*height:\s*var\(--ctl-h-sm\)/)
    expect(baseIdx).toBeGreaterThan(-1)
    const r1024 = css.indexOf('@media (max-width: 1024px) {\n  .input-sm { height: 40px; }')
    expect(r1024).toBeGreaterThan(baseIdx)
    const coarseIdx = css.indexOf('@media (pointer: coarse), (max-width: 640px) {')
    expect(coarseIdx).toBeGreaterThan(r1024)
    const coarse = css.slice(coarseIdx)
    expect(coarse).toMatch(/\.input-sm\s*\{\s*height:\s*44px;\s*\}/)
  })
})

describe('FE-21 Runs 分段控件中间断点', () => {
  it('.hseg 在 ≤680px 明确排成 2×2 网格（覆盖 521–680 的 3+1 区间）', () => {
    const css = styleOf(source('Runs.vue'))
    const bp = css.indexOf('@media (max-width: 680px) {')
    expect(bp).toBeGreaterThan(-1)
    const next = css.indexOf('@media (max-width: 520px) {', bp)
    expect(next).toBeGreaterThan(bp)
    const block = css.slice(bp, next)
    expect(block).toMatch(/\.hseg\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
    expect(block).toMatch(/\.hseg \.seg\s*\{[^}]*justify-content:\s*center/)
    // ≤520 不再重复定义 .hseg（统一由 ≤680 规则接管）
    const small = css.slice(next)
    expect(small).not.toMatch(/\.hseg\s*\{/)
  })
})

describe('FE-20 Mv 动态自定义频率 option', () => {
  it('行内 select 与设置弹窗 select 都渲染 isCustomEvery 动态 option，且提交用 every_minutes', () => {
    const src = source('Mv.vue')
    const optionLines = src
      .split(/\r?\n/)
      .filter((l) => l.includes('<option v-if="isCustomEvery('))
    expect(optionLines.length).toBeGreaterThanOrEqual(2)
    for (const line of optionLines) {
      expect(line).toContain('>当前：每 {{')
      expect(line).toContain('}} 分钟</option>')
    }
    expect(src).toContain('every_minutes: Math.round(f.every_minutes)')
  })
})
