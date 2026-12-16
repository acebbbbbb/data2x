/**
 * DATA2X 运行时性能监控 —— 浏览器接入层。
 *
 * 全局单例；installJankWatch() 多次调用只创建一套 observer / fetch wrapper / 定时器。
 *
 * 采集：
 *   - longtask（≥50ms，PerformanceObserver buffered）→ 计数/最大值/按路由 + 采样明细
 *   - long-animation-frame（feature detect；scripts 摘要、blockingDuration）
 *   - INP：web-vitals@6.2.3 onINP（web-vitals/attribution，reportAllChanges=true），带 input/processing/presentation 拆分
 *   - resource timing：按 initiatorType/kind 聚合并保留最慢 8 条（URL 只留 pathname）
 *   - JS Heap：performance.memory（仅 Chromium），不支持时 available=false / null
 *   - 关键操作 marks/measures：自动 fetch 包装（只归一化 method+endpoint，不含 query 值/body）
 *     与 router 路由切换；手动 markAction/measureAction/startAction/endAction
 *   - rAF/timer gap：由 jankwatch.ts 探针调用 recordFrameGap；>50ms 记入聚合诊断，>600ms 另发旧格式
 *
 * 上报：
 *   - 仅采样会话且仅在有待上报增量时，把增量合并成一条 `perf-summary`（带 session_id / seq / 时间窗），
 *     在 reportIntervalMs、pagehide、visibilitychange(hidden) 或手动 flush 时 sendBeacon 到 /api/diag/jank。
 *   - 严重 gap(>600ms) / fullscreen 沿用旧格式（kind/gap_ms/route/...），1.5s 合并。
 *   - `?nojank=1`（或裸 `?nojank`）完全关闭：不注册 observer、不包 fetch、不发任何请求。
 *
 * 调试入口：window.__d2xPerf.snapshot()（只读快照副本）/ flush() / markAction() / measureAction() 等。
 */
import { onINP } from 'web-vitals/attribution'
import type { Router } from 'vue-router'
import {
  DEFAULT_PERF_CONFIG,
  PERF_VERSION,
  PerfAggregator,
  buildLegacyJankPayload,
  defaultPerfEnv,
  detectPerfSupport,
  normalizeActionName,
  readMemory,
  resolvePerfConfig,
  sanitizeMeta,
  unavailableMemory,
  type FrameGapKind,
  type LegacyJankEnv,
  type PerfBatchReason,
  type PerfConfig,
  type PerfConfigOverrides,
  type PerfInpInput,
  type PerfMarkEntry,
  type PerfMeasureEntry,
  type PerfMeta,
  type PerfSnapshot,
  type PerfStorageLike,
  type PerfSupport,
} from './perf-core'
import { PERF_OPS, classifyApiRequest, extractRequestInfo, type PerfRequestLike } from './perf-marks'

export interface PerfInstallResult {
  installed: boolean
  enabled: boolean
  supported: PerfSupport
}

export interface PerfActionToken {
  readonly id: number
  readonly name: string
  readonly startTime: number
  readonly epochStart: number
  readonly route: string
  readonly meta: PerfMeta
  readonly kind: 'auto' | 'manual' | 'route'
}

export interface D2xPerfApi {
  readonly version: string
  readonly enabled: boolean
  config(): PerfConfig & { source: string[] }
  snapshot(): PerfSnapshot
  flush(reason?: PerfBatchReason): boolean
  markAction: typeof markAction
  measureAction: typeof measureAction
  startAction: typeof startAction
  endAction: typeof endAction
  mark: typeof markAction
  measure: typeof measureAction
  start: typeof startAction
  end: typeof endAction
}

declare global {
  interface Window {
    __d2xPerf?: D2xPerfApi
  }
}

export interface PerfRuntimeInternal {
  readonly runtimeId: number
  readonly enabled: boolean
  readonly config: PerfConfig
  readonly support: PerfSupport
  readonly sampled: boolean
  readonly aggregator: PerfAggregator
  recordFrameGap(kind: FrameGapKind, gapMs: number): { recorded: boolean; severe: boolean }
  reportFullscreen(on: boolean): void
  flush(reason?: PerfBatchReason): boolean
  snapshot(): PerfSnapshot
  setRoute(route: string): void
  addDisposer(dispose: () => void): void
}

interface RuntimeState extends PerfRuntimeInternal {
  observers: PerformanceObserver[]
  disposers: Array<() => void>
  originalFetch: typeof fetch | null
  wrappedFetch: typeof fetch | null
  routeToken: PerfActionToken | null
  currentRoute: string
  legacyLastReport: number
  hiddenMs: number
  hiddenSince: number
  legacySent: number
  legacyFailed: number
  reportTimer: number | null
  flushTimer: number | null
  disposed: boolean
}

const FETCH_WRAP_MARK = Symbol.for('data2x.perf.fetch.wrapper')
let runtime: RuntimeState | null = null
let nextRuntimeId = 0
let nextActionSeq = 0
const routerHooked = new WeakSet<object>()

function hasDom(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined'
}

function perfNow(): number {
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
  } catch {
    /* fall through */
  }
  return Date.now()
}

function currentPathname(): string {
  try {
    if (typeof location !== 'undefined' && typeof location.pathname === 'string') {
      return normalizePathForRoute(location.pathname)
    }
  } catch {
    /* ignore */
  }
  return '/'
}

function normalizePathForRoute(path: string): string {
  try {
    const raw = String(path || '/').split(/[?#]/)[0] || '/'
    return raw.startsWith('/') ? raw : `/${raw}`
  } catch {
    return '/'
  }
}

function makeSessionId(): string {
  try {
    return `perf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  } catch {
    return 'perf-session'
  }
}

function safeMark(name: string, detail?: Record<string, unknown>): void {
  try {
    if (typeof performance === 'undefined' || typeof performance.mark !== 'function') return
    if (detail) {
      try {
        performance.mark(name, { detail })
        return
      } catch {
        /* 某些实现不支持 mark options，降级为普通 mark */
      }
    }
    performance.mark(name)
  } catch {
    /* 性能采集不能影响业务 */
  }
}

function safeMeasure(name: string, startTime: number, endTime: number, detail?: Record<string, unknown>): void {
  try {
    if (typeof performance === 'undefined' || typeof performance.measure !== 'function') return
    const start = Math.max(0, startTime)
    const end = Math.max(start, endTime)
    // 显式 start/end 时间戳可避免同名 start mark 重复带来的歧义。
    try {
      performance.measure(name, { start, end, ...(detail ? { detail } : {}) })
      return
    } catch {
      /* try next form */
    }
    try {
      performance.measure(name, { start, end })
      return
    } catch {
      /* try next form */
    }
    try {
      performance.measure(name, { start, duration: end - start })
    } catch {
      /* 不支持就只保留聚合记录 */
    }
  } catch {
    /* ignore */
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

// ---------------------------------------------------------------------------
// 上报（sendBeacon 优先；不支持时用 keepalive fetch 兜底；永不阻塞业务）
// ---------------------------------------------------------------------------

function postPayload(rt: RuntimeState, payload: unknown): boolean {
  let json: string | undefined
  try {
    json = JSON.stringify(payload)
  } catch {
    return false
  }
  if (!json || !rt.config.reportEndpoint) return false
  const body = json
  if (rt.support.sendBeacon) {
    try {
      const blob = new Blob([body], { type: 'application/json' })
      if (navigator.sendBeacon(rt.config.reportEndpoint, blob)) return true
    } catch {
      /* 走 fetch 兜底 */
    }
  }
  try {
    if (hasDom() && typeof window.fetch === 'function') {
      void window
        .fetch(rt.config.reportEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          keepalive: true,
        })
        .catch(() => {
          rt.aggregator.reporting.batchesFailed += 1
        })
      return true
    }
  } catch {
    /* ignore */
  }
  return false
}

function refreshResources(rt: RuntimeState): void {
  if (!rt.enabled || !rt.support.resourceTiming) return
  try {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return
    const entries = performance.getEntriesByType('resource')
    rt.aggregator.refreshResources(entries)
  } catch {
    /* 忽略 */
  }
}

function refreshMemory(rt: RuntimeState): void {
  if (!rt.enabled) return
  try {
    if (typeof performance === 'undefined') return
    rt.aggregator.setMemory(readMemory(performance))
  } catch {
    rt.aggregator.setMemory(unavailableMemory())
  }
}

function buildLegacyEnv(rt: RuntimeState, kind: LegacyJankEnv['kind'], gapMs: number, extra?: unknown): LegacyJankEnv {
  let hidden = rt.hiddenMs
  if (rt.hiddenSince) hidden += Math.max(0, perfNow() - rt.hiddenSince)
  let nodes: number
  try {
    nodes = document.getElementsByTagName('*').length
  } catch {
    nodes = 0
  }
  let focus: boolean
  try {
    focus = typeof document.hasFocus === 'function' ? document.hasFocus() : false
  } catch {
    focus = false
  }
  let vis: string
  try {
    vis = String(document.visibilityState || 'unknown')
  } catch {
    vis = 'unknown'
  }
  let fullscreen: boolean
  try {
    fullscreen = !!document.fullscreenElement
  } catch {
    fullscreen = false
  }
  let viewport: string
  try {
    viewport = `${window.innerWidth}x${window.innerHeight}`
  } catch {
    viewport = ''
  }
  let dpr: number
  try {
    dpr = Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1
  } catch {
    dpr = 1
  }
  return {
    kind,
    gapMs,
    hiddenMs: hidden,
    focus,
    route: rt.currentRoute || currentPathname(),
    vis,
    fullscreen,
    viewport,
    dpr,
    nodes,
    extra,
  }
}

function sendLegacy(rt: RuntimeState, kind: LegacyJankEnv['kind'], gapMs: number, extra?: unknown): boolean {
  if (!rt.enabled || rt.disposed) return false
  const now = Date.now()
  if (kind !== 'fullscreen' && now - rt.legacyLastReport < 1500) return false
  rt.legacyLastReport = now
  let env: LegacyJankEnv
  try {
    env = buildLegacyEnv(rt, kind, gapMs, extra)
  } catch {
    return false
  }
  const ok = postPayload(rt, buildLegacyJankPayload(env))
  if (ok) rt.legacySent += 1
  else rt.legacyFailed += 1
  return ok
}

function flushRuntime(rt: RuntimeState, reason: PerfBatchReason = 'manual'): boolean {
  if (!rt.enabled || rt.disposed || !rt.sampled) return false
  refreshResources(rt)
  refreshMemory(rt)
  const batch = (() => {
    try {
      return rt.aggregator.buildBatch(reason, Date.now())
    } catch {
      return null
    }
  })()
  if (!batch) return false
  const ok = postPayload(rt, batch)
  const rep = rt.aggregator.reporting
  if (ok) {
    rep.batchesSent += 1
    rep.lastBatchSeq = batch.seq
    rep.lastBatchAt = batch.at
    rep.lastBatchReason = reason
  } else {
    rep.batchesFailed += 1
  }
  return ok
}

// ---------------------------------------------------------------------------
// marks / measures（自动 + 手动 API）
// ---------------------------------------------------------------------------

function startInternalAction(
  rt: RuntimeState,
  name: string,
  kind: 'auto' | 'manual' | 'route',
  meta?: unknown,
  startTime?: number,
  epochStart?: number,
): PerfActionToken | null {
  const clean = normalizeActionName(name)
  if (!clean || !rt.enabled || rt.disposed) return null
  const st = startTime ?? perfNow()
  const ep = epochStart ?? Date.now()
  const route = rt.currentRoute || currentPathname()
  const safeMeta = sanitizeMetaForEntry(meta)
  const token: PerfActionToken = {
    id: ++nextActionSeq,
    name: clean,
    startTime: st,
    epochStart: ep,
    route,
    meta: safeMeta,
    kind,
  }
  const startMarkName = `${clean}:start`
  safeMark(startMarkName, { op: clean, route, ...safeMeta })
  rt.aggregator.recordMark({
    name: startMarkName,
    startTime: st,
    at: new Date(ep).toISOString(),
    route,
    kind: 'start',
    op: clean,
    meta: safeMeta,
  })
  return token
}

function sanitizeMetaForEntry(meta: unknown): PerfMeta {
  // 统一经过白名单；避免各调用点遗漏导致敏感 key 泄漏。
  return sanitizeMeta(meta)
}

function endInternalAction(rt: RuntimeState, token: PerfActionToken | null, extra?: unknown, endTime?: number): PerfMeasureEntry | null {
  if (!token || !rt.enabled || rt.disposed) return null
  const end = endTime ?? perfNow()
  const merged: PerfMeta = { ...token.meta, ...sanitizeMetaForEntry(extra) }
  const ok = merged.ok !== false
  const duration = Math.max(0, end - token.startTime)
  const endMarkName = `${token.name}:end`
  safeMark(endMarkName, { op: token.name, route: token.route, ...merged })
  rt.aggregator.recordMark({
    name: endMarkName,
    startTime: end,
    at: new Date().toISOString(),
    route: token.route,
    kind: 'end',
    op: token.name,
    meta: merged,
  })
  const entry = rt.aggregator.recordMeasure({
    name: token.name,
    startTime: token.startTime,
    duration,
    at: new Date(token.epochStart).toISOString(),
    route: token.route,
    kind: token.kind === 'route' ? 'route' : token.kind === 'auto' ? 'auto' : 'manual',
    ok,
    meta: merged,
  })
  safeMeasure(token.name, token.startTime, end, { route: token.route, ...merged })
  return entry
}

/** 手动打点：记录到 Performance mark 与快照 marks。关闭时返回 null 且不写入任何数据。 */
export function markAction(name: string, meta?: unknown): PerfMarkEntry | null {
  const rt = runtime
  if (!rt || !rt.enabled || rt.disposed) return null
  const clean = normalizeActionName(name)
  if (!clean) return null
  const st = perfNow()
  const at = new Date().toISOString()
  const route = rt.currentRoute || currentPathname()
  const safeMeta = sanitizeMetaForEntry(meta)
  safeMark(clean, { route, ...safeMeta })
  return rt.aggregator.recordMark({ name: clean, startTime: st, at, route, kind: 'mark', meta: safeMeta })
}

/** 开始一个手动 span（与 endAction 配对）；关闭时返回 null。 */
export function startAction(name: string, meta?: unknown): PerfActionToken | null {
  const rt = runtime
  if (!rt || !rt.enabled || rt.disposed) return null
  return startInternalAction(rt, name, 'manual', meta)
}

/** 结束一个手动 span，生成 measure（名称与 startAction 相同）并写入 Performance.measure。 */
export function endAction(token: PerfActionToken | null, meta?: unknown, opts?: { ok?: boolean }): PerfMeasureEntry | null {
  const rt = runtime
  if (!rt || !rt.enabled || rt.disposed || !token) return null
  const extra: Record<string, unknown> = { ...sanitizeMetaForEntry(meta) }
  if (opts && opts.ok !== undefined) extra.ok = opts.ok
  return endInternalAction(rt, token, extra)
}

/**
 * 包裹同步/异步函数并自动记录 d2x measure；同步函数保持同步返回，Promise 保持 Promise。
 * 函数抛错/拒绝时照常向上抛出，只把 measure 标记 ok=false。
 */
export function measureAction<T>(name: string, fn: () => T, meta?: unknown): T
export function measureAction<T>(name: string, fn: () => Promise<T>, meta?: unknown): Promise<T>
export function measureAction<T>(name: string, fn: () => T | Promise<T>, meta?: unknown): T | Promise<T> {
  const rt = runtime
  if (!rt || !rt.enabled || rt.disposed) return fn()
  const token = startInternalAction(rt, name, 'manual', meta)
  if (!token) return fn()
  try {
    const result = fn()
    if (isPromiseLike(result)) {
      return Promise.resolve(result as unknown as Promise<T>).then(
        (value: T) => {
          endInternalAction(rt, token, { ok: true })
          return value
        },
        (err: unknown) => {
          endInternalAction(rt, token, { ok: false, error: 'rejected' })
          throw err
        },
      )
    }
    endInternalAction(rt, token, { ok: true })
    return result
  } catch (err) {
    endInternalAction(rt, token, { ok: false, error: 'threw' })
    throw err
  }
}

// ---------------------------------------------------------------------------
// 浏览器接入
// ---------------------------------------------------------------------------

function observerSupports(type: string): boolean {
  try {
    const Ctor = window.PerformanceObserver
    if (typeof Ctor !== 'function') return false
    const types = (Ctor as unknown as { supportedEntryTypes?: unknown }).supportedEntryTypes
    return Array.isArray(types) && types.includes(type)
  } catch {
    return false
  }
}

function observeType(rt: RuntimeState, type: string, onEntries: (entries: unknown[]) => void): PerformanceObserver | null {
  if (!hasDom() || typeof window.PerformanceObserver !== 'function') return null
  try {
    const po = new window.PerformanceObserver((list) => {
      if (rt.disposed) return
      try {
        onEntries(list.getEntries())
      } catch {
        /* 采集回调不能抛出到浏览器 */
      }
    })
    po.observe({ type, buffered: true })
    rt.observers.push(po)
    return po
  } catch {
    return null
  }
}

function installFetchWrapper(rt: RuntimeState): void {
  if (!hasDom() || typeof window.fetch !== 'function') return
  const current = window.fetch as unknown as Record<PropertyKey, unknown>
  if (current[FETCH_WRAP_MARK]) return
  const original = window.fetch.bind(window)
  const wrapped = function (this: unknown, ...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
    let requestInfo: PerfRequestLike | null
    try {
      requestInfo = extractRequestInfo(args[0], args[1], location.href)
    } catch {
      requestInfo = null
    }
    const api = requestInfo ? classifyApiRequest(requestInfo.method, requestInfo.pathname, requestInfo.search) : null
    if (!api || !rt.enabled || rt.disposed) return original(...args)
    const start = perfNow()
    const epochStart = Date.now()
    const meta: Record<string, unknown> = { endpoint: api.endpoint, method: api.method }
    if (api.hasQuery) meta.queryKeys = api.queryKeys
    const token = startInternalAction(rt, api.op, 'auto', meta, start, epochStart)
    return original(...args).then(
      (res) => {
        try {
          endInternalAction(rt, token, { status: res.status, ok: res.ok }, perfNow())
        } catch {
          /* ignore */
        }
        return res
      },
      (err: unknown) => {
        try {
          endInternalAction(rt, token, { status: 0, ok: false, error: 'network' }, perfNow())
        } catch {
          /* ignore */
        }
        throw err
      },
    )
  }
  try {
    Object.defineProperty(wrapped, FETCH_WRAP_MARK, { value: true })
  } catch {
    /* ignore */
  }
  rt.originalFetch = window.fetch
  rt.wrappedFetch = wrapped as typeof fetch
  window.fetch = wrapped as typeof fetch
}

function scheduleHiddenFlush(rt: RuntimeState): void {
  if (!hasDom() || !rt.enabled || !rt.sampled || rt.disposed) return
  if (rt.flushTimer != null) return
  try {
    rt.flushTimer = window.setTimeout(() => {
      rt.flushTimer = null
      flushRuntime(rt, 'visibilitychange')
    }, 0)
  } catch {
    /* ignore */
  }
}

function installLifecycle(rt: RuntimeState): void {
  const onVisibility = (): void => {
    if (rt.disposed) return
    try {
      if (document.visibilityState === 'hidden') {
        rt.hiddenSince = perfNow()
        scheduleHiddenFlush(rt)
      } else {
        if (rt.hiddenSince) rt.hiddenMs += Math.max(0, perfNow() - rt.hiddenSince)
        rt.hiddenSince = 0
      }
    } catch {
      /* ignore */
    }
  }
  const onPageHide = (): void => {
    if (rt.disposed) return
    flushRuntime(rt, 'pagehide')
  }
  try {
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    rt.disposers.push(() => {
      try {
        document.removeEventListener('visibilitychange', onVisibility)
        window.removeEventListener('pagehide', onPageHide)
      } catch {
        /* ignore */
      }
    })
  } catch {
    /* ignore */
  }
  if (rt.sampled) {
    try {
      rt.reportTimer = window.setInterval(() => flushRuntime(rt, 'interval'), rt.config.reportIntervalMs)
      rt.disposers.push(() => {
        if (rt.reportTimer != null) {
          try {
            window.clearInterval(rt.reportTimer)
          } catch {
            /* ignore */
          }
          rt.reportTimer = null
        }
      })
    } catch {
      /* ignore */
    }
  }
}

function installVitals(rt: RuntimeState): void {
  if (!rt.support.eventTiming) return
  try {
    onINP(
      (metric) => {
        if (rt.disposed) return
        const a = metric.attribution
        const input: PerfInpInput = {
          value: metric.value,
          rating: metric.rating,
          inputDelay: a ? a.inputDelay : undefined,
          processingDuration: a ? a.processingDuration : undefined,
          presentationDelay: a ? a.presentationDelay : undefined,
          interactionType: a ? a.interactionType : undefined,
          loadState: a ? a.loadState : undefined,
          metricId: metric.id,
          entriesCount: metric.entries ? metric.entries.length : 0,
        }
        rt.aggregator.recordInp(input)
      },
      {
        reportAllChanges: true,
        // 不保存元素选择器/交互目标，仅保留数值与枚举；generateTarget 返回 undefined 也避免额外字符串开销。
        generateTarget: () => undefined,
      },
    )
  } catch {
    rt.support.eventTiming = false
  }
}

function installRuntime(rt: RuntimeState): void {
  // 1) Long Tasks（>=50ms；不支持时 support.longtask=false，快照 available=false / null）
  if (rt.support.longtask) {
    const po = observeType(rt, 'longtask', (entries) => {
      for (const e of entries) rt.aggregator.recordLongTask(e)
    })
    if (!po) rt.support.longtask = false
  }
  // 2) Long Animation Frames（feature detect；不支持正常降级）
  if (rt.support.longAnimationFrame) {
    const po = observeType(rt, 'long-animation-frame', (entries) => {
      for (const e of entries) rt.aggregator.recordLoaf(e)
    })
    if (!po) rt.support.longAnimationFrame = false
  }
  // 3) 资源：getEntriesByType 全量重建（observer 只用于及时刷新窗口增量）
  if (rt.support.resourceTiming) {
    refreshResources(rt)
    if (observerSupports('resource')) {
      observeType(rt, 'resource', () => refreshResources(rt))
    }
  }
  // 4) INP：web-vitals onINP（维护中的标准实现，不手写 INP 算法）
  installVitals(rt)
  // 5) 关键操作：fetch 自动 measure + 路由 measure
  installFetchWrapper(rt)
  // 6) 生命周期：定时批量 + 隐藏/离开 flush + hidden 时长（供 legacy 区分切标签页）
  installLifecycle(rt)
}

function snapshotRuntime(rt: RuntimeState): PerfSnapshot {
  if (rt.enabled && !rt.disposed) {
    refreshResources(rt)
    refreshMemory(rt)
  }
  return rt.aggregator.buildSnapshot({
    memory: rt.enabled && !rt.disposed ? undefined : unavailableMemory(),
    route: rt.currentRoute || currentPathname(),
    enabled: rt.enabled,
  })
}

function makeFacade(rt: RuntimeState): D2xPerfApi {
  const api: D2xPerfApi = {
    version: PERF_VERSION,
    get enabled(): boolean {
      return rt.enabled
    },
    config() {
      return { ...rt.config, source: [...rt.aggregator.configSource] }
    },
    snapshot() {
      return snapshotRuntime(rt)
    },
    flush(reason: PerfBatchReason = 'manual') {
      return flushRuntime(rt, reason)
    },
    markAction,
    measureAction,
    startAction,
    endAction,
    mark: markAction,
    measure: measureAction,
    start: startAction,
    end: endAction,
  }
  return Object.freeze(api)
}

/**
 * 安装全局运行时（幂等：首次调用生效，后续调用直接返回已有实例）。
 * 关闭（?nojank=1 / ?perf=0 / enabled:false）时仍暴露 window.__d2xPerf 以便诊断，
 * 但不注册 observer、不包 fetch、不启动定时器、不发送任何请求。
 */
export function installPerfRuntime(options: PerfConfigOverrides = {}): PerfRuntimeInternal {
  if (runtime) return runtime

  let search: string
  try {
    search = typeof location !== 'undefined' ? location.search : ''
  } catch {
    search = ''
  }
  let storage: PerfStorageLike | null
  try {
    storage = typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    storage = null
  }
  const resolved = resolvePerfConfig({ search, storage, overrides: options })
  const support = detectPerfSupport(defaultPerfEnv())
  const sampled = resolved.sessionSampled
  const sessionId = makeSessionId()
  const aggregator = new PerfAggregator({
    config: resolved.config,
    support,
    sampled,
    route: currentPathname(),
    sessionId,
    configSource: resolved.source,
  })
  const rt: RuntimeState = {
    runtimeId: ++nextRuntimeId,
    enabled: resolved.config.enabled,
    config: resolved.config,
    support,
    sampled,
    aggregator,
    observers: [],
    disposers: [],
    originalFetch: null,
    wrappedFetch: null,
    routeToken: null,
    currentRoute: currentPathname(),
    legacyLastReport: 0,
    hiddenMs: 0,
    hiddenSince: 0,
    legacySent: 0,
    legacyFailed: 0,
    reportTimer: null,
    flushTimer: null,
    disposed: false,
    recordFrameGap(kind: FrameGapKind, gapMs: number) {
      const res = aggregator.recordFrameGap(kind, gapMs)
      if (res.severe) sendLegacy(rt, kind, gapMs)
      return res
    },
    reportFullscreen(on: boolean) {
      sendLegacy(rt, 'fullscreen', 0, { on: !!on })
    },
    flush(reason: PerfBatchReason = 'manual') {
      return flushRuntime(rt, reason)
    },
    snapshot() {
      return snapshotRuntime(rt)
    },
    setRoute(route: string) {
      rt.currentRoute = normalizePathForRoute(route)
      aggregator.setRoute(rt.currentRoute)
    },
    addDisposer(dispose: () => void) {
      if (rt.disposed) {
        try {
          dispose()
        } catch {
          /* ignore */
        }
        return
      }
      rt.disposers.push(dispose)
    },
  }
  runtime = rt

  if (hasDom()) {
    try {
      const facade = makeFacade(rt)
      Object.defineProperty(window, '__d2xPerf', {
        value: facade,
        configurable: true,
        enumerable: false,
        writable: false,
      })
    } catch {
      /* 已有不可配置属性时忽略；不影响采集 */
    }
  }

  if (!rt.enabled || !hasDom()) return rt

  try {
    installRuntime(rt)
  } catch {
    // 极端环境下（例如部分 API 被禁用）也不阻断应用启动。
  }
  return rt
}

/** 当前单例（未安装或已销毁返回 null）。 */
export function getPerfRuntime(): PerfRuntimeInternal | null {
  return runtime
}

/** 统一销毁：断开全部 observer、恢复 fetch、清理定时器/监听器并移除 window.__d2xPerf（测试/诊断用）。 */
export function uninstallPerf(): void {
  const rt = runtime
  if (!rt) return
  rt.disposed = true
  runtime = null
  for (const po of rt.observers.splice(0)) {
    try {
      po.disconnect()
    } catch {
      /* ignore */
    }
  }
  for (const dispose of rt.disposers.splice(0)) {
    try {
      dispose()
    } catch {
      /* ignore */
    }
  }
  if (rt.reportTimer != null) {
    try {
      window.clearInterval(rt.reportTimer)
    } catch {
      /* ignore */
    }
    rt.reportTimer = null
  }
  if (rt.flushTimer != null) {
    try {
      window.clearTimeout(rt.flushTimer)
    } catch {
      /* ignore */
    }
    rt.flushTimer = null
  }
  if (hasDom() && rt.wrappedFetch && window.fetch === rt.wrappedFetch && rt.originalFetch) {
    try {
      window.fetch = rt.originalFetch
    } catch {
      /* ignore */
    }
  }
  if (typeof window !== 'undefined') {
    try {
      Reflect.deleteProperty(window, '__d2xPerf')
    } catch {
      /* ignore */
    }
  }
}

/** 快照 API（给非组件模块/测试用；未安装返回 null）。 */
export function snapshotPerf(): PerfSnapshot | null {
  return runtime ? snapshotRuntime(runtime) : null
}

/** 手动触发一次批量上报（仅采样会话且有待上报增量时返回 true）。 */
export function flushPerf(reason: PerfBatchReason = 'manual'): boolean {
  return runtime ? flushRuntime(runtime, reason) : false
}

/** 路由钩子：beforeEach 起 measure、afterEach 结束并更新当前路由；同一 Router 只注册一次。 */
export function installPerfRouter(router: Router): void {
  if (!router || routerHooked.has(router)) return
  routerHooked.add(router)
  router.beforeEach((to, from) => {
    const rt = runtime
    if (!rt) return
    const target = normalizePathForRoute(to.path)
    rt.currentRoute = target
    rt.aggregator.setRoute(target)
    if (!rt.enabled || rt.disposed) return
    try {
      if (rt.routeToken) {
        endInternalAction(rt, rt.routeToken, { ok: false, error: 'superseded', to: target }, perfNow())
      }
      rt.routeToken = startInternalAction(rt, PERF_OPS.routeChange, 'route', {
        from: normalizePathForRoute(from.path),
        to: target,
      })
    } catch {
      rt.routeToken = null
    }
  })
  router.afterEach((to, from, failure) => {
    const rt = runtime
    if (!rt) return
    const target = normalizePathForRoute(to.path)
    rt.currentRoute = target
    rt.aggregator.setRoute(target)
    if (!rt.enabled || rt.disposed) return
    try {
      if (rt.routeToken) {
        const meta: Record<string, unknown> = {
          from: normalizePathForRoute(from.path),
          to: target,
          ok: !failure,
        }
        if (failure) meta.error = 'navigation-failed'
        endInternalAction(rt, rt.routeToken, meta, perfNow())
      }
      rt.routeToken = null
    } catch {
      rt.routeToken = null
    }
  })
}

// 默认配置导出便于诊断面板/测试引用（唯一来源仍是 core）。
export const PERF_DEFAULT_CONFIG = DEFAULT_PERF_CONFIG
