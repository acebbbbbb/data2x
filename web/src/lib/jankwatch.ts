/**
 * 主线程卡顿记录器（兼容入口）→ 已升级为运行时性能监控的一部分。
 *
 * 公共入口保持兼容：`installJankWatch()` 无参调用仍然可用；`?nojank=1`（以及裸 `?nojank`）完全关闭：
 * 不注册 observer、不包 fetch、不启动探针、不发任何请求。`?perf=1` 可强制开启 100% 采样 + 详细归因
 * （QA/诊断测试用），`?perf=0` 关闭，localStorage `d2x.perf` 亦可控制。详见 perf-core.ts。
 *
 * 旧探针保留并升级：
 *   - requestAnimationFrame 帧间隔、setInterval 延迟：>50ms 记入聚合诊断（frame-gap / timer-late），
 *     不再把 600ms 当唯一检测；>600ms 的严重事件仍沿用旧日志格式（kind/gap_ms/route/...）立即上报，
 *     1.5 秒内合并一次（与旧行为一致）。
 *   - fullscreenchange：进出全屏仍各留一条旧格式日志（kind='fullscreen'）。
 *
 * 新的 Long Tasks / LoAF / INP / 资源 / 内存 / 操作 marks & measures / 批量 perf-summary 上报
 * 由 perf-runtime.ts 负责（通过 installPerfRuntime 全局单例安装）。
 */

import {
  getPerfRuntime,
  installPerfRuntime,
  uninstallPerf,
  type PerfInstallResult,
  type PerfRuntimeInternal,
} from './perf-runtime'
import type { PerfConfigOverrides } from './perf-core'

export type JankWatchOptions = PerfConfigOverrides

/** 记录当前已启动探针的运行时对象，避免重复 installJankWatch 叠加 rAF/定时器/监听器。 */
let probeRuntime: PerfRuntimeInternal | null = null

function nowMs(): number {
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
  } catch {
    /* fall through */
  }
  return Date.now()
}

function startProbes(rt: PerfRuntimeInternal): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  let disposed = false
  let rafId = 0
  let timerId = 0
  let lastFrame = nowMs()
  let lastTick = nowMs()

  const canRaf = typeof window.requestAnimationFrame === 'function'
  const canTimer = typeof window.setInterval === 'function'

  const onFrame = (): void => {
    if (disposed) return
    const now = nowMs()
    // 后台标签页 rAF 本来就停；切回来的第一帧由 visibilitychange 重置基准。
    if (document.visibilityState === 'visible') {
      const gap = now - lastFrame - 16
      if (gap > rt.config.frameGapThresholdMs) rt.recordFrameGap('frame-gap', gap)
    }
    lastFrame = now
    if (canRaf) rafId = window.requestAnimationFrame(onFrame)
  }

  const onTick = (): void => {
    if (disposed) return
    const now = nowMs()
    // 后台标签页的计时器会被浏览器节流（藏 5 分钟后降到每分钟一次），不能把换页假象当卡顿。
    if (document.visibilityState === 'visible') {
      const gap = now - lastTick - 1000
      if (gap > rt.config.frameGapThresholdMs) rt.recordFrameGap('timer-late', gap)
    }
    lastTick = now
  }

  const onVisibility = (): void => {
    if (disposed) return
    if (document.visibilityState === 'visible') {
      // 切回来时把基准清零，否则「在后台待了 10 分钟」会被误记成一次卡顿
      lastFrame = nowMs()
      lastTick = nowMs()
    }
  }

  const onFullscreen = (): void => {
    if (disposed) return
    rt.reportFullscreen(!!document.fullscreenElement)
  }

  if (canRaf) rafId = window.requestAnimationFrame(onFrame)
  if (canTimer) timerId = window.setInterval(onTick, 1000)
  try {
    document.addEventListener('visibilitychange', onVisibility)
    document.addEventListener('fullscreenchange', onFullscreen)
  } catch {
    /* 极旧环境/受限模式：忽略监听器失败 */
  }

  const cleanup = (): void => {
    disposed = true
    try {
      if (canRaf && rafId) window.cancelAnimationFrame(rafId)
      if (canTimer && timerId) window.clearInterval(timerId)
    } catch {
      /* ignore */
    }
    try {
      document.removeEventListener('visibilitychange', onVisibility)
      document.removeEventListener('fullscreenchange', onFullscreen)
    } catch {
      /* ignore */
    }
  }
  rt.addDisposer(cleanup)
}

/**
 * 安装/升级运行时性能监控（幂等）。返回是否真正启用了采集。
 * 即便关闭（?nojank=1），perf-runtime 仍会暴露只读 window.__d2xPerf（enabled:false）方便验证。
 */
export function installJankWatch(options: JankWatchOptions = {}): PerfInstallResult {
  const rt = installPerfRuntime(options)
  const supported = { ...rt.support }
  if (!rt.enabled) {
    return { installed: false, enabled: false, supported }
  }
  if (probeRuntime === rt) {
    return { installed: true, enabled: true, supported }
  }
  probeRuntime = rt
  startProbes(rt)
  return { installed: true, enabled: true, supported }
}

/** 统一销毁（测试/诊断用）：断开 observer、恢复 fetch、清理 rAF/定时器/监听器并移除 window.__d2xPerf。 */
export function uninstallJankWatch(): void {
  probeRuntime = null
  uninstallPerf()
}

/** 供测试/诊断用：当前探针绑定的运行时是否处于启用状态。 */
export function isJankWatchActive(): boolean {
  const rt = getPerfRuntime()
  return !!rt && rt.enabled && probeRuntime === rt
}

// 兼容/便利转发：未来组件可直接从 jankwatch 或 perf-runtime 引入手动打点 API。
export {
  installPerfRouter,
  markAction,
  measureAction,
  startAction,
  endAction,
  snapshotPerf,
  flushPerf,
  getPerfRuntime,
} from './perf-runtime'
export type {
  D2xPerfApi,
  PerfActionToken,
  PerfInstallResult,
  PerfRuntimeInternal,
} from './perf-runtime'
