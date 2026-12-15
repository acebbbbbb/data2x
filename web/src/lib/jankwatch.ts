/**
 * 主线程卡顿记录器。
 *
 * 背景：「窗口点不动 / 最小化没反应」这类问题只在用户机器上偶发，事后没有现场。
 * 这里用两条互相补充的探针记录主线程被钉死的时刻：
 *   - requestAnimationFrame 的帧间隔（页面在前台时才跑）
 *   - setInterval 的实际延迟（rAF 在后台标签页会停，定时器一般还在）
 * 只有迟到超过 600ms 才上报，一次卡顿最多记一条（1.5 秒合并），
 * 记录里有当时的页面路径、可见性、是否全屏、窗口尺寸，直接 POST 到 /api/diag/jank。
 *
 * 关掉：URL 加 `?nojank=1`。
 */

const MIN_GAP_MS = 600

type Extra = Record<string, unknown>

export function installJankWatch() {
  try {
    if (new URLSearchParams(location.search).get('nojank') === '1') return
  } catch {
    /* 无痕模式下 URLSearchParams 也可能被限制，照常装 */
  }

  let lastReport = 0
  // 标签页在后台时计时器会被浏览器节流（藏 5 分钟后降到每分钟一次），
  // 切回来时那次迟到的 tick 看起来就像「卡了 40 秒」。累计隐藏时长用来把这两种情况分开：
  //   hidden_ms ≥ gap → 是切标签页的假象；hidden_ms ≈ 0 而 gap 很大 → 主线程真的被钉住了。
  let hiddenMs = 0
  let hiddenSince = document.visibilityState === 'hidden' ? performance.now() : 0

  function send(kind: string, gap: number, extra: Extra = {}) {
    const now = Date.now()
    // 一次卡顿会同时踩到 rAF 和 timer 两条探针，合并成一条
    if (kind !== 'fullscreen' && now - lastReport < 1500) return
    lastReport = now
    const hidden = hiddenMs + (hiddenSince ? performance.now() - hiddenSince : 0)
    const body = JSON.stringify({
      kind,
      gap_ms: Math.round(gap),
      hidden_ms: Math.round(hidden),
      focus: document.hasFocus(),
      route: location.pathname,
      vis: document.visibilityState,
      fullscreen: !!document.fullscreenElement,
      viewport: `${innerWidth}x${innerHeight}`,
      dpr: devicePixelRatio,
      nodes: document.getElementsByTagName('*').length,
      at: new Date().toISOString(),
      ...extra,
    })
    try {
      // sendBeacon 不占主线程、页面被杀也能发出去
      navigator.sendBeacon('/api/diag/jank', new Blob([body], { type: 'application/json' }))
    } catch {
      /* 发不出去就算了，不能因为记录本身再卡一次 */
    }
  }

  let lastFrame = performance.now()
  const loop = () => {
    const now = performance.now()
    // 后台标签页 rAF 本来就停，切回来的第一帧间隔一定很大，那不是卡顿
    if (document.visibilityState !== 'visible') {
      lastFrame = now
      return
    }
    // 减去一帧的预算，剩下的才是真正多等的时间
    const gap = now - lastFrame - 16
    if (gap > MIN_GAP_MS) send('frame-gap', gap)
    lastFrame = now
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)

  let lastTick = performance.now()
  setInterval(() => {
    const now = performance.now()
    // 关键：后台标签页的定时器会被浏览器主动节流（藏 5 分钟后降到 1 分钟一次），
    // 实测这里刷出过一堆 gap≈59000ms、vis=hidden 的「假卡顿」，一条都不该报。
    if (document.visibilityState !== 'visible') {
      lastTick = now
      return
    }
    const gap = now - lastTick - 1000
    if (gap > MIN_GAP_MS) send('timer-late', gap)
    lastTick = now
  }, 1000)

  // 全屏是唯一会让「最小化按钮消失」的页面状态，进出都留一条
  document.addEventListener('fullscreenchange', () =>
    send('fullscreen', 0, { on: !!document.fullscreenElement }),
  )

  // 切回来时把基准清零，否则「在后台待了 10 分钟」会被误记成一次卡顿
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenSince = performance.now()
    } else {
      if (hiddenSince) hiddenMs += performance.now() - hiddenSince
      hiddenSince = 0
      lastFrame = performance.now()
      lastTick = performance.now()
    }
  })
}