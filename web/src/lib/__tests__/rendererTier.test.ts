/**
 * Round 7 R7-04 — rendererTier 纯分类 + main 自动降级决策单测。
 * 不依赖真实 GPU/WebGL：WebGL 探测用最小 fake canvas/gl 验证读取 renderer 字符串与保守降级路径。
 */
import { describe, expect, it } from 'vitest'
import {
  applyRenderTier, classifyRenderer, decideRenderTier, matchSoftwareRenderer, parseRenderTierQuery,
  pickSoftwareFallback, type RendererInfo,
} from '../rendererTier'

function info(renderer: string | null, software = classifyRenderer(renderer)): RendererInfo {
  return { software, source: renderer ? 'webgl-debug-renderer-info' : 'webgl-unavailable', renderer, matched: matchSoftwareRenderer(renderer) }
}
function fakeEnv(opts: { search?: string; storageFlat?: boolean; pixel?: { innerWidth?: number; screenWidth?: number; dpr?: number }; rendererInfo?: RendererInfo } = {}) {
  const added: string[] = []
  const doc = { documentElement: { classList: { add: (c: string) => added.push(c) } } } as unknown as Document
  const win: Record<string, unknown> = {
    location: { search: opts.search || '' },
    localStorage: { getItem: (k: string) => (k === 'd2x.flat' && opts.storageFlat ? '1' : null) },
    innerWidth: opts.pixel?.innerWidth ?? 1440,
    screen: { width: opts.pixel?.screenWidth ?? 1440 },
    devicePixelRatio: opts.pixel?.dpr ?? 1,
  }
  return { doc, win: win as unknown as Window, rawWin: win, added, rendererInfo: opts.rendererInfo ?? info('ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)') }
}

describe('rendererTier — classifyRenderer 纯分类（保守，不误伤真实 GPU）', () => {
  it('明确软件渲染器 → true（大小写不敏感/包含 ANGLE 包装）', () => {
    for (const s of [
      'SwiftShader',
      'Google SwiftShader',
      'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
      'llvmpipe (LLVM 15.0.7, 256 bits)',
      'Mesa/X.org, llvmpipe (LLVM 16.0.6, 256 bits)',
      'Software',
      'Software Rasterizer',
      'Microsoft Basic Render Driver',
      'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'lavapipe',
    ]) {
      // lavapipe 不在明确列表：保守 false（仅 llvmpipe/SwiftShader/Software/Basic Render Driver/Software Rasterizer）
      expect(classifyRenderer(s), s).toBe(s === 'lavapipe' ? false : true)
    }
  })
  it('真实 GPU（Intel/NVIDIA/AMD/Apple/ANGLE D3D11）→ false', () => {
    for (const s of [
      'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'Apple M1 Pro',
      'Apple GPU',
      'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
      'ANGLE (Google, Vulkan 1.3.0 (Adreno (TM) 740), Adreno)',
      'Mesa Intel(R) UHD Graphics 620 (CML GT2)',
    ]) expect(classifyRenderer(s), s).toBe(false)
  })
  it('空/未知/非字符串/异常输入 → false；match 只返回明确特征', () => {
    for (const s of ['', '   ', null, undefined, 123, {}, 'WebKit WebGL', 'Unknown renderer', 'Hardware acceleration']) {
      expect(classifyRenderer(s)).toBe(false)
    }
    expect(matchSoftwareRenderer('SwiftShader Device')).toBe('swiftshader')
    expect(matchSoftwareRenderer('llvmpipe')).toBe('llvmpipe')
    expect(matchSoftwareRenderer('Microsoft Basic Render Driver')).toBe('microsoft-basic-render-driver')
    expect(matchSoftwareRenderer('Intel UHD')).toBeNull()
    expect(matchSoftwareRenderer('')).toBeNull()
  })
})

describe('rendererTier — pickSoftwareFallback 探测 WebGL renderer', () => {
  it('无 WebGL 上下文 → software:false / webgl-unavailable（不抛错、不阻塞启动）', () => {
    const fakeDoc = { createElement: () => ({ width: 0, height: 0, getContext: () => null }) } as unknown as Document
    const r = pickSoftwareFallback(fakeDoc)
    expect(r).toMatchObject({ software: false, source: 'webgl-unavailable', renderer: null, matched: null })
  })
  it('WEBGL_debug_renderer_info SwiftShader → software:true；真实 GPU → false；无扩展退回 gl.RENDERER', () => {
    const makeDoc = (renderer: string, withDebug = true) => ({ createElement: () => ({ width: 0, height: 0, getContext: () => ({ RENDERER: 0x1F01, getExtension: (n: string) => (n === 'WEBGL_debug_renderer_info' ? (withDebug ? { UNMASKED_RENDERER_WEBGL: 0x9246 } : null) : null), getParameter: (p: number) => (p === 0x9246 || p === 0x1F01 ? renderer : null) }) }) }) as unknown as Document
    const sw = pickSoftwareFallback(makeDoc('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)'))
    expect(sw).toMatchObject({ software: true, source: 'webgl-debug-renderer-info', matched: 'swiftshader' })
    expect(sw.renderer).toContain('SwiftShader')
    const nv = pickSoftwareFallback(makeDoc('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'))
    expect(nv).toMatchObject({ software: false, source: 'webgl-debug-renderer-info', matched: null })
    const noDbg = pickSoftwareFallback(makeDoc('WebKit WebGL', false))
    expect(noDbg).toMatchObject({ software: false, source: 'webgl-renderer', renderer: 'WebKit WebGL' })
    const swNoDbg = pickSoftwareFallback(makeDoc('llvmpipe (LLVM 15.0.7, 256 bits)', false))
    expect(swNoDbg).toMatchObject({ software: true, source: 'webgl-renderer', matched: 'llvmpipe' })
  })
})

describe('rendererTier — main.ts 自动降级决策（flat/lite/强制开关/真实 GPU 保持玻璃）', () => {
  it('parse query：1 强制开 / 0 强制关 / 其他 null', () => {
    expect(parseRenderTierQuery('?flat=1&lite=0')).toEqual({ flatOn: true, flatOff: false, liteOn: false, liteOff: true })
    expect(parseRenderTierQuery('')).toEqual({ flatOn: false, flatOff: false, liteOn: false, liteOff: false })
  })
  it('纯决策：SwiftShader + 默认 → flat+lite、fallbackApplied；?flat=0 或 ?lite=0 任一 → 关闭软件自动降级', () => {
    const sw = info('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')
    const d1 = decideRenderTier({ rendererInfo: sw, search: '', storageFlat: false, pixelLite: false })
    expect(d1).toMatchObject({ software: true, flat: true, lite: true, fallbackApplied: true, classes: ['flat', 'lite'] })
    expect(d1.reason).toBe('software-renderer-auto-flat-lite')
    for (const q of ['?flat=0', '?lite=0', '?flat=0&lite=0']) {
      const d = decideRenderTier({ rendererInfo: sw, search: q, storageFlat: false, pixelLite: false })
      expect(d.flat, q).toBe(false); expect(d.lite, q).toBe(false); expect(d.classes, q).toEqual([]); expect(d.fallbackApplied, q).toBe(false)
      expect(d.reason).toBe('forced-off-query')
    }
  })
  it('纯决策：真实 GPU 默认无降级；?flat=1 / ?lite=1 / storageFlat / 高像素语义保持', () => {
    const gpu = info('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)')
    expect(decideRenderTier({ rendererInfo: gpu, search: '', storageFlat: false, pixelLite: false })).toMatchObject({ software: false, flat: false, lite: false, classes: [], fallbackApplied: false })
    expect(decideRenderTier({ rendererInfo: gpu, search: '?flat=1', storageFlat: false, pixelLite: false })).toMatchObject({ flat: true, lite: false, classes: ['flat'], fallbackApplied: false })
    expect(decideRenderTier({ rendererInfo: gpu, search: '?lite=1', storageFlat: false, pixelLite: false })).toMatchObject({ flat: false, lite: true, classes: ['lite'] })
    expect(decideRenderTier({ rendererInfo: gpu, search: '', storageFlat: true, pixelLite: false })).toMatchObject({ flat: true, classes: ['flat'] })
    expect(decideRenderTier({ rendererInfo: gpu, search: '', storageFlat: false, pixelLite: true })).toMatchObject({ lite: true, classes: ['lite'] })
    expect(decideRenderTier({ rendererInfo: gpu, search: '?flat=1&lite=1', storageFlat: false, pixelLite: false })).toMatchObject({ classes: ['flat', 'lite'] })
  })
  it('applyRenderTier：给 html 加正确 class、diagnostics window.__D2X_RENDER_TIER__ 暴露字段（软件 vs 真实 GPU）', () => {
    const swInfo = info('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')
    const e1 = fakeEnv({ rendererInfo: swInfo })
    const r1 = applyRenderTier({ doc: e1.doc, win: e1.win, rendererInfo: swInfo })
    expect(e1.added).toEqual(['flat', 'lite'])
    expect(r1).toMatchObject({ software: true, source: 'webgl-debug-renderer-info', fallbackApplied: true, classes: ['flat', 'lite'], flat: true, lite: true, reason: 'software-renderer-auto-flat-lite' })
    expect(e1.rawWin.__D2X_RENDER_TIER__).toMatchObject({ software: true, fallbackApplied: true, classes: ['flat', 'lite'] })
    expect(typeof (e1.rawWin.__D2X_RENDER_TIER__ as { renderer?: string }).renderer).toBe('string')

    const gpu = info('ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)')
    const e2 = fakeEnv({ rendererInfo: gpu })
    const r2 = applyRenderTier({ doc: e2.doc, win: e2.win, rendererInfo: gpu })
    expect(e2.added).toEqual([])
    expect(r2).toMatchObject({ software: false, fallbackApplied: false, classes: [], flat: false, lite: false, reason: 'hardware-or-unknown' })
    expect(e2.rawWin.__D2X_RENDER_TIER__).toMatchObject({ software: false, fallbackApplied: false, classes: [] })
  })
  it('applyRenderTier：真实 GPU + ?flat=1/?lite=1/高像素/存储偏好；空 renderer 保守无降级', () => {
    const gpu = info('Apple M1 Pro')
    const e1 = fakeEnv({ rendererInfo: gpu, search: '?flat=1' }); applyRenderTier({ doc: e1.doc, win: e1.win, rendererInfo: gpu }); expect(e1.added).toEqual(['flat'])
    const e2 = fakeEnv({ rendererInfo: gpu, search: '?lite=1' }); applyRenderTier({ doc: e2.doc, win: e2.win, rendererInfo: gpu }); expect(e2.added).toEqual(['lite'])
    const e3 = fakeEnv({ rendererInfo: gpu, pixel: { innerWidth: 3000, screenWidth: 3000, dpr: 2 } }); applyRenderTier({ doc: e3.doc, win: e3.win, rendererInfo: gpu }); expect(e3.added).toEqual(['lite'])
    const e4 = fakeEnv({ rendererInfo: gpu, storageFlat: true }); applyRenderTier({ doc: e4.doc, win: e4.win, rendererInfo: gpu }); expect(e4.added).toEqual(['flat'])
    const empty = info('')
    const e5 = fakeEnv({ rendererInfo: empty }); const r5 = applyRenderTier({ doc: e5.doc, win: e5.win, rendererInfo: empty })
    expect(e5.added).toEqual([]); expect(r5.software).toBe(false)
  })
})
