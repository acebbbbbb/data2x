/**
 * Round 7 R7-04 — 渲染器能力分层 / 软件渲染器自动降级。
 *
 * 背景（Round6/7 实测）：headless Edge + `--disable-gpu`（SwiftShader）下，App-shell 的
 * `backdrop-filter` glass（chrome）在每次呈现时被软件合成器重新采样：Jobs B INP 五类交互
 * EventTiming processing 仅 0.3–1.0ms，但 presentation 263–729ms、VizCompositorThread
 * 单次 RunTask 247–463ms。`?flat=1` / `?lite=1` 可把 INP 降 ~5–6×、Viz 线程 trace 降 ~8–19×。
 *
 * 真实软件渲染用户（SwiftShader / llvmpipe / 软件光栅 / Microsoft Basic Render Driver）同样
 * 每帧重采样 glass；因此这里**只按 WebGL renderer 字符串**识别软件渲染并自动套用 App 既有的
 * `flat`/`lite` 降级（真实 GPU 保持玻璃；内容面仍不透明；不修改 Apple glass 规范）。
 *
 * 约束：
 * - 不依赖 navigator.webdriver / headless / UA；只认明确的软件渲染器字符串，未知/异常保守返回 false。
 * - `flat` / `lite` 是 glass.css 已存在的高像素/手动降级规则（本次不新增 CSS）。
 * - `?flat=1` / `?lite=1` / localStorage `d2x.flat=1` / 高像素自动 lite 语义保持；
 *   `?flat=0` / `?lite=0` 可强制关（软件渲染自动降级在任一为 0 时整体不自动应用）。
 */

export type RendererSource = 'webgl-debug-renderer-info' | 'webgl-renderer' | 'webgl-unavailable' | 'webgl-error'

export interface RendererInfo {
  /** 是否明确识别为软件渲染器（未知/异常/空 → false，保守不误伤真实 GPU）。 */
  software: boolean
  source: RendererSource
  renderer: string | null
  matched: string | null
}

export interface RenderTierQueryFlags {
  flatOn: boolean
  flatOff: boolean
  liteOn: boolean
  liteOff: boolean
}

export interface RenderTierDecision {
  software: boolean
  source: RendererSource
  renderer: string | null
  matched: string | null
  flat: boolean
  lite: boolean
  /** 至少一个降级 class 是由“软件渲染自动降级”带来的（真实 GPU/强制关闭=false）。 */
  fallbackApplied: boolean
  classes: Array<'flat' | 'lite'>
  reason: string
}

export interface RenderTierPublicInfo {
  software: boolean
  source: RendererSource
  renderer: string | null
  matched: string | null
  fallbackApplied: boolean
  classes: string[]
  flat: boolean
  lite: boolean
  reason: string
}

export interface ApplyRenderTierDeps {
  doc?: Document
  win?: Window
  search?: string
  storageFlat?: boolean
  rendererInfo?: RendererInfo
  getRendererInfo?: (doc: Document) => RendererInfo
}

/**
 * 明确的软件渲染器特征（大小写不敏感）。
 * 只匹配已知软件实现/软件光栅；Intel/AMD/NVIDIA/Apple/ANGLE D3D11 等真实 GPU 不匹配。
 * 例：SwiftShader Device / llvmpipe (LLVM ...) / Microsoft Basic Render Driver / Software Rasterizer。
 */
export const SOFTWARE_RENDERER_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'swiftshader', re: /swiftshader/i },
  { id: 'llvmpipe', re: /llvmpipe/i },
  { id: 'softpipe', re: /softpipe/i },
  { id: 'software-rasterizer', re: /software\s*rasterizer/i },
  { id: 'microsoft-basic-render-driver', re: /microsoft\s+basic\s+render\s+driver/i },
  { id: 'basic-render-driver', re: /\bbasic\s+render\s+driver\b/i },
  { id: 'software', re: /\bsoftware\b/i },
]

/** 返回匹配到的软件渲染特征 id；未知/空/非字符串 → null。 */
export function matchSoftwareRenderer(renderer: unknown): string | null {
  if (typeof renderer !== 'string') return null
  const s = renderer.trim()
  if (!s) return null
  for (const p of SOFTWARE_RENDERER_PATTERNS) if (p.re.test(s)) return p.id
  return null
}

/** 纯 classifier：明确软件渲染器 → true；真实 GPU/未知/空/异常输入 → false（保守）。 */
export function classifyRenderer(renderer: unknown): boolean {
  return matchSoftwareRenderer(renderer) !== null
}

/**
 * 读取 WebGL renderer 信息。优先 UNMASKED_RENDERER_WEBGL（WEBGL_debug_renderer_info）；
 * 无该扩展时退回 gl.RENDERER（通常为 “WebKit WebGL”，classify=false 保守）。
 * 任何异常/无 WebGL → software:false，不阻塞应用启动。
 */
export function pickSoftwareFallback(doc?: Document): RendererInfo {
  try {
    const d = doc ?? (typeof document !== 'undefined' ? document : undefined)
    if (!d || typeof d.createElement !== 'function') return { software: false, source: 'webgl-unavailable', renderer: null, matched: null }
    const canvas = d.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null
    try {
      gl = (canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) || canvas.getContext('webgl', { failIfMajorPerformanceCaveat: false })) as WebGLRenderingContext | WebGL2RenderingContext | null
    } catch {
      gl = null
    }
    if (!gl) return { software: false, source: 'webgl-unavailable', renderer: null, matched: null }
    let renderer: string | null = null
    let source: RendererSource = 'webgl-renderer'
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info')
      if (dbg && typeof dbg.UNMASKED_RENDERER_WEBGL === 'number') {
        const v = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
        if (typeof v === 'string') { renderer = v; source = 'webgl-debug-renderer-info' }
      }
      if (!renderer) {
        const v = gl.getParameter(gl.RENDERER)
        if (typeof v === 'string') renderer = v
      }
    } catch {
      renderer = null
    }
    const matched = matchSoftwareRenderer(renderer)
    // 主动释放探测用 WebGL 上下文，避免占一个软件上下文槽
    try { gl.getExtension('WEBGL_lose_context')?.loseContext() } catch { /* ignore */ }
    return { software: matched !== null, source, renderer, matched }
  } catch {
    return { software: false, source: 'webgl-error', renderer: null, matched: null }
  }
}

/** 解析 flat/lite 查询标志：'1' 强制开，'0' 强制关，其余 null。 */
export function parseRenderTierQuery(search: string): RenderTierQueryFlags {
  let flat: string | null = null
  let lite: string | null = null
  try {
    const q = new URLSearchParams(search || '')
    flat = q.get('flat')
    lite = q.get('lite')
  } catch {
    /* ignore */
  }
  return { flatOn: flat === '1', flatOff: flat === '0', liteOn: lite === '1', liteOff: lite === '0' }
}

/**
 * 纯决策函数（便于单测；不触碰 DOM）。
 * - 真实 GPU：仅沿用现有 ?flat=1 / ?lite=1 / localStorage d2x.flat=1 / 高像素(>=5000px) lite；
 * - 软件渲染：未被 flat=0/lite=0 强制关闭时自动 flat + lite；真实 GPU 保持玻璃；
 * - 显式 flat=0/lite=0 强制关对应 low-tier 自动降级（软件自动降级要求两个都未强制关）；
 * - fallbackApplied 仅当软件渲染自动降级确实生效。
 */
export function decideRenderTier(input: {
  rendererInfo: RendererInfo
  search: string
  storageFlat: boolean
  pixelLite: boolean
}): RenderTierDecision {
  const { rendererInfo, storageFlat, pixelLite } = input
  const f = parseRenderTierQuery(input.search)
  const software = rendererInfo.software === true
  // 软件渲染自动降级：flat=0 或 lite=0 任一出现即整体不自动应用（可强制回真实外观）。
  const softwareFallback = software && !f.flatOff && !f.liteOff
  const autoFlat = softwareFallback
  const autoLite = softwareFallback
  const flat = f.flatOff ? false : f.flatOn ? true : (storageFlat || autoFlat)
  const lite = f.liteOff ? false : f.liteOn ? true : (autoLite || pixelLite)
  const classes: Array<'flat' | 'lite'> = []
  if (flat) classes.push('flat')
  if (lite) classes.push('lite')
  const fallbackApplied = softwareFallback && (flat || lite)
  let reason: string
  if (fallbackApplied) reason = 'software-renderer-auto-flat-lite'
  else if (f.flatOff || f.liteOff) reason = 'forced-off-query'
  else if (f.flatOn || f.liteOn) reason = 'forced-on-query'
  else if (storageFlat) reason = 'localstorage-flat'
  else if (pixelLite) reason = 'pixel-lite'
  else if (software) reason = 'software-renderer-auto-disabled'
  else reason = 'hardware-or-unknown'
  return {
    software,
    source: rendererInfo.source,
    renderer: rendererInfo.renderer,
    matched: rendererInfo.matched,
    flat,
    lite,
    fallbackApplied,
    classes,
    reason,
  }
}

function computePixelLite(win: Window): boolean {
  try {
    const w = Math.max(Number(win.innerWidth) || 0, Number(win.screen?.width) || 0) * (Number(win.devicePixelRatio) || 1)
    return w >= 5000
  } catch {
    return false
  }
}

function safeLocationSearch(win: Window): string {
  try {
    return String(win.location?.search || '')
  } catch {
    return ''
  }
}

function safeStorageFlat(win: Window): boolean {
  try {
    return win.localStorage?.getItem('d2x.flat') === '1'
  } catch {
    return false
  }
}

/**
 * 挂载前应用渲染分层：给 <html> 加 flat/lite 并把诊断写到 window.__D2X_RENDER_TIER__。
 * 主线程/首帧之前调用（必须在 createApp/mount 前），避免首帧玻璃先算一次模糊。
 * 可注入 doc/win/rendererInfo 以便单测（不依赖真实 WebGL/DOM）。
 */
export function applyRenderTier(deps: ApplyRenderTierDeps = {}): RenderTierPublicInfo {
  const empty: RenderTierPublicInfo = {
    software: false, source: 'webgl-unavailable', renderer: null, matched: null,
    fallbackApplied: false, classes: [], flat: false, lite: false, reason: 'no-dom',
  }
  let doc: Document | undefined
  let win: Window | undefined
  try { doc = deps.doc ?? (typeof document !== 'undefined' ? document : undefined) } catch { doc = undefined }
  try { win = deps.win ?? (typeof window !== 'undefined' ? window : undefined) } catch { win = undefined }
  if (!doc || !win) return empty
  const search = typeof deps.search === 'string' ? deps.search : safeLocationSearch(win)
  const storageFlat = typeof deps.storageFlat === 'boolean' ? deps.storageFlat : safeStorageFlat(win)
  let rendererInfo: RendererInfo
  try {
    rendererInfo = deps.rendererInfo ?? (deps.getRendererInfo ? deps.getRendererInfo(doc) : pickSoftwareFallback(doc))
  } catch {
    rendererInfo = { software: false, source: 'webgl-error', renderer: null, matched: null }
  }
  const pixelLite = computePixelLite(win)
  const decision = decideRenderTier({ rendererInfo, search, storageFlat, pixelLite })
  const root = doc.documentElement
  try {
    for (const c of decision.classes) root?.classList?.add(c)
  } catch { /* classList failure: diagnostics below still recorded */ }
  const info: RenderTierPublicInfo = {
    software: decision.software,
    source: decision.source,
    renderer: decision.renderer,
    matched: decision.matched,
    fallbackApplied: decision.fallbackApplied,
    classes: [...decision.classes],
    flat: decision.flat,
    lite: decision.lite,
    reason: decision.reason,
  }
  try { (win as unknown as { __D2X_RENDER_TIER__?: RenderTierPublicInfo }).__D2X_RENDER_TIER__ = info } catch { /* ignore */ }
  return info
}
