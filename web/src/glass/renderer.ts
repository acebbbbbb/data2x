import vertexSource from './shaders/glass.vert.glsl?raw'
import fragmentSource from './shaders/glass.frag.glsl?raw'

/**
 * DATA2X 正式仓适配版（来源：Liquid Glass Demo glass/renderer.ts）：
 * - 去掉 Demo store 依赖：材质只由《正式 rendererTier 是否允许 + prefers-reduced-transparency/contrast》决定
 *   （full / lite / css 三种；不再暴露用户可切换的 off/material 面板）
 * - 只绘制 rail 一个 panel；保留 ResizeObserver / pointermove 按需重绘 / context lost→CSS→restore
 * - 诊断改名为 window.__D2X_LGD__（只读 getState/forceRender/readPixelAt），不参与业务逻辑
 * - drawer 判断改用正式 `.shell.drawer-open`；断点用正式 1024
 */
export type LgdMaterial = 'full' | 'lite' | 'css' | 'off'
type EffectiveMaterial = 'full' | 'lite' | 'css' | 'off'

export interface LgdGlassStatus {
  requested: LgdMaterial
  effective: EffectiveMaterial
  reason: string
  supported: boolean
  contextLost: boolean
  renderer?: string
  frames?: number
  drawCalls?: number
}

export interface GlassPanelSpec {
  key: string
  kind: 'rail' | 'dock'
  el: HTMLElement
  radius: number
}

interface RendererOptions {
  canvas: HTMLCanvasElement
  envUrl: string
  selected: LgdMaterial
  onStatus?: (patch: LgdGlassStatus) => void
}

interface PanelEntry extends GlassPanelSpec {
  width: number
  height: number
}

const ENV_LABEL = 'assets/lgd-environment.png · generated ambient scene (static, not live DOM)'

/**
 * One shared WebGL context. Draws only rounded material shells for registered
 * chrome panels; DOM text, focus rings, menus and all content remain ordinary
 * HTML. No per-panel contexts, no html2canvas, no DOM capture.
 */
export class GlassRenderer {
  private canvas: HTMLCanvasElement
  private envUrl: string
  private onStatus?: (patch: LgdGlassStatus) => void
  private selected: LgdMaterial
  private effective: EffectiveMaterial = 'css'
  private reason = 'Initializing WebGL environment material'

  private gl: WebGLRenderingContext | null = null
  private loseExt: WEBGL_lose_context | null = null
  private program: WebGLProgram | null = null
  private quad: WebGLBuffer | null = null
  private texture: WebGLTexture | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private attrPosition = -1

  private envImage: HTMLImageElement | null = null
  private envWidth = 0
  private envHeight = 0
  private ready = false
  private supported = false
  private contextLost = false
  private shaderCompiled = false
  private textureUploaded = false
  private failureReason = ''
  private glVendor = '—'
  private glRenderer = '—'
  private glVersion = '—'
  private contextCount = 0

  private panels: PanelEntry[] = []
  private observer: ResizeObserver | null = null
  private rafId = 0
  private needsRender = false
  private animationUntil = 0
  private lastFrame = 0
  private frames = 0
  private drawCalls = 0
  private currentDpr = 1
  private destroyed = false

  private pointerTarget: [number, number] = [0, 0]
  private pointer: [number, number] = [0, 0]
  private pointerActive = false
  private reducedMotion = false
  private reducedTransparency = false
  private motionQuery: MediaQueryList | null = null
  private transparencyQuery: MediaQueryList | null = null
  private contrastQuery: MediaQueryList | null = null

  constructor(options: RendererOptions) {
    this.canvas = options.canvas
    this.envUrl = options.envUrl
    this.selected = options.selected
    this.onStatus = options.onStatus
  }

  async init(): Promise<void> {
    this.installDiagnostics()
    this.readMediaPreferences()
    window.addEventListener('pointermove', this.onPointerMove, { passive: true })
    window.addEventListener('pointerleave', this.onPointerLeave, { passive: true })
    window.addEventListener('resize', this.onResize, { passive: true })
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    this.canvas.addEventListener('webglcontextlost', this.onContextLost, false)
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored, false)
    this.motionQuery?.addEventListener('change', this.onMediaChange)
    this.transparencyQuery?.addEventListener('change', this.onMediaChange)
    this.contrastQuery?.addEventListener('change', this.onMediaChange)

    try {
      const gl = this.acquireContext()
      if (!gl) {
        this.supported = false
        this.failureReason = 'WebGL is unavailable in this browser — CSS fallback is active'
        this.applyMode()
        return
      }
      this.supported = true
      this.readGlInfo(gl)
      await this.loadEnvironment()
      this.setupResources()
      this.ready = true
      this.failureReason = ''
    } catch (err) {
      this.ready = false
      this.supported = Boolean(this.gl)
      this.failureReason = `WebGL material unavailable: ${err instanceof Error ? err.message : String(err)}`
    }
    this.applyMode()
    this.refreshFor(120)
  }

  registerPanels(panels: GlassPanelSpec[]): void {
    this.observer?.disconnect()
    this.panels = panels.map((p) => ({ ...p, width: 0, height: 0 }))
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => {
        this.measurePanels()
        this.invalidate()
      })
      for (const p of this.panels) this.observer.observe(p.el)
    }
    this.measurePanels()
    this.invalidate()
  }

  setMode(mode: LgdMaterial): void {
    this.selected = mode
    if (mode !== 'full' && mode !== 'lite') {
      this.pointerActive = false
      this.pointer = [0, 0]
      this.pointerTarget = [0, 0]
    }
    this.applyMode()
  }

  /** Used when a CSS/sidebar/drawer transition moves a panel without resizing it. */
  refreshFor(ms = 360): void {
    if (this.destroyed) return
    this.animationUntil = Math.max(this.animationUntil, performance.now() + ms)
    this.invalidate()
  }

  invalidate(): void {
    if (this.destroyed) return
    this.needsRender = true
    this.schedule()
  }

  forceRender(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
    this.updatePointer(performance.now())
    this.drawScene()
  }

  readPixelAt(xCss: number, yCss: number): number[] | null {
    this.forceRender()
    const gl = this.gl
    if (!gl) return null
    const px = new Uint8Array(4)
    const dpr = this.currentDpr
    gl.readPixels(Math.round(xCss * dpr), Math.round(this.canvas.height - yCss * dpr), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
    return Array.from(px)
  }

  getState(): Record<string, unknown> {
    const panels = this.panels.map((p) => {
      const r = p.el.getBoundingClientRect()
      return {
        key: p.key,
        kind: p.kind,
        radius: p.radius,
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        visible: r.width > 1 && r.height > 1 && r.right > 0 && r.left < window.innerWidth,
      }
    })
    return {
      requested: this.selected,
      effective: this.effective,
      reason: this.reason,
      supported: this.supported,
      ready: this.ready,
      contextLost: this.contextLost,
      contextCount: this.contextCount,
      frames: this.frames,
      drawCalls: this.drawCalls,
      renderer: this.glRenderer,
      vendor: this.glVendor,
      version: this.glVersion,
      dpr: this.currentDpr,
      drawingBuffer: [this.canvas.width, this.canvas.height],
      reducedMotion: this.reducedMotion,
      reducedTransparency: this.reducedTransparency,
      texture: {
        source: ENV_LABEL,
        url: this.envUrl,
        width: this.envWidth,
        height: this.envHeight,
        uploaded: this.textureUploaded,
        updatePolicy: 'static asset uploaded once; no DOM screenshots, no per-frame DOM capture',
      },
      shader: {
        compiled: this.shaderCompiled,
        vertexBytes: vertexSource.length,
        fragmentBytes: fragmentSource.length,
        program: 'u_env sample + rounded-rect SDF gradient → UV offset + Fresnel + specular + RGB dispersion',
        uniforms: Object.keys(this.uniforms),
      },
      optics: {
        bendPx: { full: 16.0, lite: 8.5 },
        dispersion: this.effective === 'full' ? 0.032 : 0,
        specularPower: this.effective === 'lite' ? 24 : 42,
        dprCap: this.effective === 'full' ? 1.75 : 1,
        envTextureSamplesPerPass: this.effective === 'lite' ? 1 : 3,
        edgeWidthPx: Math.min(64, Math.max(30, (this.panels[0]?.radius ?? 28) * 1.3)),
        alphaFace: this.effective === 'lite' ? 0.62 : 0.58,
        alphaRim: 0.84,
        drawPassesPerFrame: 1,
        narrowRailDensity: window.innerWidth <= 1024 ? 0.34 : 0,
      },
      panels,
      visibility: document.visibilityState,
      pointer: [Number(this.pointer[0].toFixed(3)), Number(this.pointer[1].toFixed(3))],
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    if (this.rafId) cancelAnimationFrame(this.rafId)
    this.rafId = 0
    window.removeEventListener('pointermove', this.onPointerMove)
    window.removeEventListener('pointerleave', this.onPointerLeave)
    window.removeEventListener('resize', this.onResize)
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored)
    this.motionQuery?.removeEventListener('change', this.onMediaChange)
    this.transparencyQuery?.removeEventListener('change', this.onMediaChange)
    this.contrastQuery?.removeEventListener('change', this.onMediaChange)
    this.observer?.disconnect()
    this.observer = null
    this.releaseGl()
    const w = window as unknown as { __D2X_LGD__?: { _renderer?: GlassRenderer } }
    if (w.__D2X_LGD__?._renderer === this) delete w.__D2X_LGD__
  }

  // ── setup ────────────────────────────────────────────────────────────────

  private acquireContext(): WebGLRenderingContext | null {
    const attrs: WebGLContextAttributes = {
      alpha: true,
      antialias: true,
      // We emit non-premultiplied RGB from the shader and use
      // blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA):
      // the drawing buffer therefore holds premultiplied RGB and correct
      // coverage alpha, which is what the browser composites when this flag is
      // true. (Plain blendFunc also squared alpha: 0.69 became 0.47.)
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
      depth: false,
      stencil: false,
    }
    const gl = this.canvas.getContext('webgl', attrs) ?? (this.canvas.getContext('experimental-webgl', attrs) as WebGLRenderingContext | null)
    this.gl = gl
    if (gl) this.contextCount = 1
    return gl
  }

  private readGlInfo(gl: WebGLRenderingContext): void {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info')
    this.glVendor = String(dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR))
    this.glRenderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER))
    this.glVersion = String(gl.getParameter(gl.VERSION))
  }

  private async loadEnvironment(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const img = new Image()
      img.decoding = 'async'
      img.onload = () => {
        this.envImage = img
        this.envWidth = img.naturalWidth || 1920
        this.envHeight = img.naturalHeight || 1200
        resolve()
      }
      img.onerror = () => reject(new Error('environment texture failed to load'))
      img.src = this.envUrl
    })
  }

  private compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
    const shader = gl.createShader(type)
    if (!shader) throw new Error('could not allocate shader')
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || 'unknown shader compile error'
      gl.deleteShader(shader)
      throw new Error(`shader compile failed: ${log}`)
    }
    return shader
  }

  private setupResources(): void {
    const gl = this.gl
    if (!gl) throw new Error('no WebGL context')
    if (this.contextLost) throw new Error('WebGL context is lost')
    if (!this.loseExt) this.loseExt = gl.getExtension('WEBGL_lose_context')

    const vert = this.compileShader(gl, gl.VERTEX_SHADER, vertexSource)
    const frag = this.compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
    const program = gl.createProgram()
    if (!program) throw new Error('could not allocate program')
    gl.attachShader(program, vert)
    gl.attachShader(program, frag)
    gl.linkProgram(program)
    gl.deleteShader(vert)
    gl.deleteShader(frag)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || 'unknown link error'
      gl.deleteProgram(program)
      throw new Error(`program link failed: ${log}`)
    }
    this.program = program
    this.shaderCompiled = true

    this.attrPosition = gl.getAttribLocation(program, 'a_position')
    this.quad = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)

    this.uniforms = {}
    for (const name of [
      'u_env', 'u_resolution', 'u_dpr', 'u_rect', 'u_radius', 'u_lite',
      'u_dense', 'u_envScale', 'u_envOffset', 'u_pointer',
    ]) {
      this.uniforms[name] = gl.getUniformLocation(program, name)
    }

    this.texture = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    if (!this.envImage) throw new Error('environment texture image is not loaded')
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.envImage)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    this.textureUploaded = true

    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.useProgram(program)
    gl.uniform1i(this.uniforms.u_env, 0)
    gl.enableVertexAttribArray(this.attrPosition)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad)
    gl.vertexAttribPointer(this.attrPosition, 2, gl.FLOAT, false, 0, 0)
  }

  private releaseGl(): void {
    const gl = this.gl
    if (!gl) return
    if (this.texture) gl.deleteTexture(this.texture)
    if (this.quad) gl.deleteBuffer(this.quad)
    if (this.program) gl.deleteProgram(this.program)
    this.texture = null
    this.quad = null
    this.program = null
    this.shaderCompiled = false
    this.textureUploaded = false
    this.gl = null
    this.loseExt = null
  }

  // ── modes, media, events ─────────────────────────────────────────────────

  private readMediaPreferences(): void {
    this.motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    this.transparencyQuery = window.matchMedia('(prefers-reduced-transparency: reduce)')
    this.contrastQuery = window.matchMedia('(prefers-contrast: more)')
    this.reducedMotion = this.motionQuery.matches
    this.reducedTransparency = this.transparencyQuery.matches || this.contrastQuery.matches
  }

  private onMediaChange = (): void => {
    this.readMediaPreferences()
    if (this.reducedMotion) {
      this.pointer = [0, 0]
      this.pointerTarget = [0, 0]
      this.pointerActive = false
    }
    this.applyMode()
  }

  private resolveEffective(): { effective: EffectiveMaterial; reason: string } {
    if (this.selected === 'off') {
      return { effective: 'off', reason: 'Material disabled for direct layout comparison' }
    }
    if (this.reducedTransparency) {
      return { effective: 'css', reason: 'Reduced transparency or increased contrast preference — solid CSS material active' }
    }
    if (this.selected === 'css') {
      return { effective: 'css', reason: 'CSS fallback selected by user — translucent CSS + backdrop-filter, no real refraction claim' }
    }
    if (!this.supported) {
      return { effective: 'css', reason: this.failureReason || 'WebGL unavailable — CSS fallback active' }
    }
    if (this.contextLost) {
      return { effective: 'css', reason: 'WebGL context lost — CSS fallback active; page remains usable' }
    }
    if (!this.ready) {
      return { effective: 'css', reason: this.failureReason || 'WebGL material is still initializing' }
    }
    return {
      effective: this.selected,
      reason: this.selected === 'lite'
        ? 'WebGL Lite — DPR ≤ 1, one env sample, smaller bend, no dispersion, softer specular'
        : 'WebGL Full — one shared context, generated environment texture, SDF UV refraction, thin bezel/Fresnel and restrained 3-sample dispersion',
    }
  }

  private applyMode(): void {
    const next = this.resolveEffective()
    this.effective = next.effective
    this.reason = next.reason
    const active = this.effective === 'full' || this.effective === 'lite'
    this.canvas.style.opacity = active ? '1' : '0'
    this.canvas.dataset.active = active ? '1' : '0'
    this.canvas.dataset.effective = this.effective
    if (!active) {
      this.needsRender = false
      if (this.rafId) {
        cancelAnimationFrame(this.rafId)
        this.rafId = 0
      }
      this.clearCanvas()
    } else {
      this.invalidate()
    }
    this.emitStatus()
  }

  private emitStatus(): void {
    this.onStatus?.({
      requested: this.selected,
      effective: this.effective,
      reason: this.reason,
      supported: this.supported,
      contextLost: this.contextLost,
      renderer: this.glRenderer,
      frames: this.frames,
      drawCalls: this.drawCalls,
    })
  }

  private envLabel(): string {
    return ENV_LABEL
  }

  private clearCanvas(): void {
    const gl = this.gl
    if (!gl) return
    this.resizeCanvasFor(this.effective)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  private onResize = (): void => {
    this.invalidate()
  }

  private onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      this.invalidate()
      this.refreshFor(80)
    } else {
      if (this.rafId) cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
  }

  private onPointerMove = (ev: PointerEvent): void => {
    if (this.reducedMotion) return
    if (this.effective !== 'full' && this.effective !== 'lite') return
    const nx = (ev.clientX / Math.max(1, window.innerWidth)) * 2 - 1
    const ny = (ev.clientY / Math.max(1, window.innerHeight)) * 2 - 1
    this.pointerTarget = [Math.max(-1, Math.min(1, nx)), Math.max(-1, Math.min(1, ny))]
    this.pointerActive = true
    this.invalidate()
  }

  private onPointerLeave = (): void => {
    if (this.reducedMotion) return
    this.pointerTarget = [0, 0]
    this.pointerActive = true
    this.invalidate()
  }

  private onContextLost = (ev: Event): void => {
    ev.preventDefault()
    this.contextLost = true
    this.ready = false
    this.applyMode()
  }

  private onContextRestored = (): void => {
    // The context is usable again before resources can be recreated; the
    // guard inside setupResources() must not see the stale lost flag.
    this.contextLost = false
    try {
      this.setupResources()
      this.ready = true
      this.failureReason = ''
    } catch (err) {
      this.ready = false
      this.failureReason = `WebGL context restore failed: ${err instanceof Error ? err.message : String(err)}`
    }
    this.applyMode()
  }

  // ── render loop ──────────────────────────────────────────────────────────

  private schedule(): void {
    if (this.destroyed || this.rafId) return
    if (document.visibilityState === 'hidden') return
    this.rafId = requestAnimationFrame(this.tick)
  }

  private tick = (): void => {
    this.rafId = 0
    const now = performance.now()
    const moving = this.updatePointer(now)
    const transitioning = now < this.animationUntil
    if (!this.needsRender && !moving && !transitioning) return
    this.drawScene()
    this.needsRender = false
    if (moving || transitioning) this.schedule()
  }

  private updatePointer(now: number): boolean {
    const dt = Math.min(64, Math.max(1, now - (this.lastFrame || now)))
    this.lastFrame = now
    if (!this.pointerActive) return false
    const k = 1 - Math.exp(-dt / 105)
    const dx = this.pointerTarget[0] - this.pointer[0]
    const dy = this.pointerTarget[1] - this.pointer[1]
    this.pointer[0] += dx * k
    this.pointer[1] += dy * k
    if (Math.abs(dx) + Math.abs(dy) < 0.003) {
      this.pointer[0] = this.pointerTarget[0]
      this.pointer[1] = this.pointerTarget[1]
      this.pointerActive = false
      return false
    }
    return true
  }

  private resizeCanvasFor(mode: EffectiveMaterial): number {
    const maxDpr = mode === 'full' ? 1.75 : 1
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr)
    const w = Math.max(1, Math.round(window.innerWidth * dpr))
    const h = Math.max(1, Math.round(window.innerHeight * dpr))
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    this.currentDpr = dpr
    return dpr
  }

  private drawScene(): void {
    const gl = this.gl
    if (!gl || !this.ready || this.contextLost || !this.program) return
    if (this.effective !== 'full' && this.effective !== 'lite') return

    const dpr = this.resizeCanvasFor(this.effective)
    const W = this.canvas.width
    const H = this.canvas.height
    gl.viewport(0, 0, W, H)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad)
    gl.enableVertexAttribArray(this.attrPosition)
    gl.vertexAttribPointer(this.attrPosition, 2, gl.FLOAT, false, 0, 0)

    const viewW = Math.max(1, window.innerWidth)
    const viewH = Math.max(1, window.innerHeight)
    const coverScale = this.envWidth > 0 && this.envHeight > 0
      ? Math.max(viewW / this.envWidth, viewH / this.envHeight)
      : 1
    const displayedW = Math.max(1, this.envWidth * coverScale)
    const displayedH = Math.max(1, this.envHeight * coverScale)
    const envScale: [number, number] = [viewW / displayedW, viewH / displayedH]
    const envOffset: [number, number] = [-(viewW - displayedW) / 2 / displayedW, -(viewH - displayedH) / 2 / displayedH]

    gl.uniform2f(this.uniforms.u_resolution, W, H)
    gl.uniform1f(this.uniforms.u_dpr, dpr)
    gl.uniform2f(this.uniforms.u_envScale, envScale[0], envScale[1])
    gl.uniform2f(this.uniforms.u_envOffset, envOffset[0], envOffset[1])
      gl.uniform2f(this.uniforms.u_pointer, this.pointer[0], this.pointer[1])
      gl.uniform1f(this.uniforms.u_lite, this.effective === 'lite' ? 1 : 0)

    let drew = 0
    const drawerOpen = document.querySelector('.shell')?.classList.contains('drawer-open') ?? false
    for (const panel of this.panels) {
      const r = panel.el.getBoundingClientRect()
      if (r.width < 2 || r.height < 2) continue
      if (r.right <= 0 || r.bottom <= 0 || r.left >= viewW || r.top >= viewH) continue
      // While the narrow-screen navigation drawer is open it is the only
      // floating layer: the command dock yields (its DOM is also hidden by CSS)
      // so the drawer footer ("本地运行 / 工作台") is never covered by it.
      if (panel.kind === 'dock' && drawerOpen) continue
      gl.uniform4f(this.uniforms.u_rect, r.left, r.top, r.width, r.height)
      gl.uniform1f(this.uniforms.u_radius, panel.radius)
      const dense = viewW <= 1024 && panel.kind === 'rail' ? 0.34 : 0
      gl.uniform1f(this.uniforms.u_dense, dense)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      drew += 1
    }
    this.frames += 1
    this.drawCalls += drew
  }

  private measurePanels(): void {
    for (const p of this.panels) {
      const r = p.el.getBoundingClientRect()
      p.width = r.width
      p.height = r.height
    }
  }

  private installDiagnostics(): void {
    // 只读诊断（QA/故障定位）；正式仓业务不读它，也不暴露材质切换/破坏性上下文接口。
    const api = {
      _renderer: this,
      getState: () => this.getState(),
      forceRender: () => this.forceRender(),
      readPixelAt: (x: number, y: number) => this.readPixelAt(x, y),
    }
    ;(window as unknown as { __D2X_LGD__?: typeof api }).__D2X_LGD__ = api
  }
}
