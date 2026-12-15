/**
 * 液态玻璃的「折射」内核：canvas 生成位移图 + feDisplacementMap。
 *
 * 为什么需要它：backdrop-filter 的 blur() 只是把背景抹匀，直线穿过去还是直线，
 * 所以看起来是「磨砂塑料」而不是「玻璃」。真正的玻璃边缘会弯折背景——
 * 位移图记录每个像素该往哪个方向偏移多少，由 feDisplacementMap 施加到 backdrop 上。
 *
 * 三个来自 liqui 文档的坑：
 *  1. 尺寸别用 getBoundingClientRect（transform 会把尺寸算歪），用 offsetWidth/Height。
 *  2. 位移图别用 SVG data URI（Chromium 会禁用 CSS 特性栅格化），必须走 canvas → PNG。
 *  3. Chromium 在 feImage 解码期间会把整条 url(#f) blur() 链当作失效，所以 url() 放最后、
 *     blur 单独一层（我们这里用 ::before 承担模糊，滤镜只负责位移）。
 *
 * 不支持（Safari / Firefox）时静默跳过，CSS 里原有的 blur 继续生效。
 */

export type LensOptions = {
  /** 圆角，必须和 CSS 的 border-radius 一致 */
  radius: number
  /** 玻璃边缘的折弯带宽（px） */
  bezel: number
  /** 最大位移量（px） */
  refract: number
}

const NS = 'http://www.w3.org/2000/svg'
const cache = new Map<string, string>()
let root: SVGSVGElement | null = null

function svgRoot(): SVGSVGElement {
  if (root && root.isConnected) return root
  root = document.createElementNS(NS, 'svg')
  root.setAttribute('aria-hidden', 'true')
  root.setAttribute('width', '0')
  root.setAttribute('height', '0')
  root.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
  document.body.appendChild(root)
  return root
}

/** 圆角矩形 SDF：内部为负 */
function makeSdf(w: number, h: number, radius: number) {
  const hx = w / 2
  const hy = h / 2
  return (x: number, y: number) => {
    const qx = Math.abs(x - hx) - (hx - radius)
    const qy = Math.abs(y - hy) - (hy - radius)
    const ax = Math.max(qx, 0)
    const ay = Math.max(qy, 0)
    return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - radius
  }
}

/** R/G 通道存 x/y 位移（0.5 = 不动），只在 bezel 带内生效，且边缘归零避免采样到外面 */
function buildMap(w: number, h: number, o: LensOptions): string {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')
  if (!ctx) return ''
  const img = ctx.createImageData(w, h)
  const px = img.data
  const sdf = makeSdf(w, h, o.radius)
  const span = Math.max(1, o.bezel)

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let dx = 0
      let dy = 0
      const d = sdf(x, y)
      if (d > -span && d < 0) {
        const nx = sdf(x + 1, y) - sdf(x - 1, y)
        const ny = sdf(x, y + 1) - sdf(x, y - 1)
        const len = Math.hypot(nx, ny) || 1
        const t = 1 - (d + span) / span
        // 先增后减：最外 1px 归零，否则会采样到玻璃外面，边缘出现重影
        const k = Math.sin(Math.PI * Math.min(Math.max(t, 0), 1)) * o.refract
        dx = (nx / len) * k
        dy = (ny / len) * k
      }
      const i = (y * w + x) * 4
      px[i] = 128 + (dx / (2 * o.refract)) * 255
      px[i + 1] = 128 + (dy / (2 * o.refract)) * 255
      px[i + 2] = 128
      px[i + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
  return c.toDataURL('image/png')
}

function filterId(w: number, h: number, o: LensOptions): string {
  const key = `${w}x${h}:${o.radius}:${o.bezel}:${o.refract}`
  const hit = cache.get(key)
  if (hit) return hit

  const id = `d2x-lens-${cache.size}`
  const url = buildMap(w, h, o)
  const f = document.createElementNS(NS, 'filter')
  f.setAttribute('id', id)
  f.setAttribute('filterUnits', 'userSpaceOnUse')
  f.setAttribute('x', '0')
  f.setAttribute('y', '0')
  f.setAttribute('width', String(w))
  f.setAttribute('height', String(h))
  f.setAttribute('color-interpolation-filters', 'sRGB')

  const feImg = document.createElementNS(NS, 'feImage')
  feImg.setAttribute('href', url)
  feImg.setAttribute('x', '0')
  feImg.setAttribute('y', '0')
  feImg.setAttribute('width', String(w))
  feImg.setAttribute('height', String(h))
  feImg.setAttribute('preserveAspectRatio', 'none')
  feImg.setAttribute('result', 'map')

  const dm = document.createElementNS(NS, 'feDisplacementMap')
  dm.setAttribute('in', 'SourceGraphic')
  dm.setAttribute('in2', 'map')
  dm.setAttribute('scale', String(2 * o.refract))
  dm.setAttribute('xChannelSelector', 'R')
  dm.setAttribute('yChannelSelector', 'G')

  f.appendChild(feImg)
  f.appendChild(dm)
  svgRoot().appendChild(f)
  cache.set(key, id)
  return id
}

let supported: boolean | null = null

/**
 * 手动关折射：`?nolens=1`（只关折射）或 `?flat=1`（连同模糊一起关，见 glass.css）。
 * 也能长期关掉：`localStorage.setItem('d2x.nolens','1')`。
 *
 * 为什么留这个开关：折射是 backdrop-filter 里最贵的一档（feImage + feDisplacementMap
 * 走 CPU 光栅），没有 GPU 加速的环境里，大面积折射会让窗口整体发卡。
 * 出问题时先关它，就能分清是渲染的锅还是环境本身的锅，不用猜。
 */
function lensDisabledByUser(): boolean {
  try {
    const q = new URLSearchParams(location.search)
    if (q.get('nolens') === '1' || q.get('flat') === '1') return true
    return localStorage.getItem('d2x.nolens') === '1'
  } catch {
    return false
  }
}

export function lensSupported(): boolean {
  if (supported === null) {
    supported =
      typeof CSS !== 'undefined' &&
      !lensDisabledByUser() &&
      (CSS.supports('backdrop-filter', 'url(#x)') ||
        CSS.supports('-webkit-backdrop-filter', 'url(#x)'))
  }
  return supported
}

/**
 * 给元素挂上折射。会自己跟随 resize 重建（位移图和元素像素尺寸必须一一对应）。
 * blurPx 交给你决定：折射要想看得见，模糊就得小（liqui 默认 1px，我们用 8–12px）。
 */
export function attachLens(el: HTMLElement, o: LensOptions, blurPx: number): () => void {
  if (!lensSupported()) return () => {}

  let raf = 0
  // 上一版没有这两个守卫：ResizeObserver 每次回调都重画一张 element 尺寸的位移图，
  // 大弹层（680×900 ≈ 60 万像素）一次就要几十毫秒；一旦进入「改样式→再触发 RO」的循环，
  // 主线程就被钉死——表现就是浏览器整个窗口点不动、最小化都没反应。
  let lastKey = ''
  const MAX_AREA = 420000
  const apply = () => {
    const w = el.offsetWidth
    const h = el.offsetHeight
    if (w < 8 || h < 8) return
    if (w * h > MAX_AREA) {
      // 面积太大就别折射了：收益看不见，代价是整台机器
      el.style.removeProperty('--lens')
      el.style.removeProperty('backdrop-filter')
      el.style.removeProperty('-webkit-backdrop-filter')
      delete el.dataset.lens
      return
    }
    const key = w + 'x' + h
    if (key === lastKey) return
    lastKey = key
    const id = filterId(w, h, o)
    // 只把位移塞进自定义属性：CSS 里 ::after 用它，::before 继续负责模糊。
    // 两层分开，feImage 解码期间失效也只丢折射，不会把模糊一起拖白。
    el.style.setProperty('--lens', `url(#${id})`)
    el.style.setProperty('--blur', `${blurPx}px`)
    el.dataset.lens = String(o.refract)
  }

  const schedule = () => {
    if (raf) return
    raf = requestAnimationFrame(() => {
      raf = 0
      apply()
    })
  }

  const ro = new ResizeObserver(schedule)
  ro.observe(el)
  apply()

  return () => {
    ro.disconnect()
    if (raf) cancelAnimationFrame(raf)
    el.style.removeProperty('--lens')
    el.style.removeProperty('--blur')
    delete el.dataset.lens
  }
}