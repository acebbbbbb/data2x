/**
 * DATA2X 运行时性能监控 —— 纯逻辑层（可脱离浏览器单测）。
 *
 * 职责划分：
 *   - perf-core.ts（本文件）：配置解析 / 能力检测 / 脱敏白名单 / 长任务、LoAF、INP、资源、内存聚合 /
 *     批量上报 payload（带序号与时间窗）与 legacy 卡顿日志兼容格式。
 *   - perf-marks.ts：API 请求归一化（只保留 method + 归一化 endpoint，不保留 query 值/路径参数）与操作名。
 *   - perf-runtime.ts：PerformanceObserver、web-vitals onINP、fetch 包装、路由钩子、批量上报与 window.__d2xPerf。
 *   - jankwatch.ts：兼容入口 installJankWatch()；保留 rAF / timer gap / fullscreenchange 探针，
 *     把 >50ms 的帧间隔记入聚合诊断，仅 >600ms 的严重事件沿用旧格式立即上报（1.5s 合并）。
 *
 * 隐私与开销约束（对应整改任务书 §3）：
 *   - 不读取请求/响应 Body、Authorization、表单值、SQL、连接串；entry 一律白名单字段重建。
 *   - 长任务/LoAF/资源细节只对采样会话记录；所有会话仅保留低开销累计计数与最大值。
 *   - 长任务不逐条 POST：每 reportIntervalMs 或 pagehide / visibilitychange 合并为一个 perf-summary。
 */

export type PerfRating = 'good' | 'needs-improvement' | 'poor'
export type PerfPrimitive = string | number | boolean
export type PerfMeta = Record<string, PerfPrimitive | string[]>
export type PerfBatchReason = 'interval' | 'pagehide' | 'visibilitychange' | 'manual'
export type FrameGapKind = 'frame-gap' | 'timer-late'

export interface PerfConfig {
  enabled: boolean
  /** 会话采样比例：仅被采样会话记录逐条细节并批量上报；累计计数/最大值始终在本地聚合。 */
  sampleRate: number
  /** 是否保留长任务/LoAF 的逐条细节（仅在采样会话内生效）。 */
  detail: boolean
  /** 批量上报周期（毫秒）。 */
  reportIntervalMs: number
  longTaskThresholdMs: number
  frameGapThresholdMs: number
  severeGapMs: number
  maxSamples: number
  maxMeasures: number
  reportEndpoint: string
}

export const DEFAULT_PERF_CONFIG: PerfConfig = Object.freeze({
  enabled: true,
  sampleRate: 0.25,
  detail: true,
  reportIntervalMs: 10_000,
  longTaskThresholdMs: 50,
  frameGapThresholdMs: 50,
  severeGapMs: 600,
  maxSamples: 80,
  maxMeasures: 200,
  reportEndpoint: '/api/diag/jank',
})

export const PERF_SCHEMA = 'data2x.perf.snapshot/v1'
export const PERF_SUMMARY_SCHEMA = 'data2x.perf-summary/v1'
export const LEGACY_JANK_SCHEMA = 'data2x.jank-event/v1'
export const PERF_VERSION = '1.0.0'
export const PERF_STORAGE_KEYS = {
  enabled: 'd2x.perf',
  sampleRate: 'd2x.perf.sample',
  detail: 'd2x.perf.detail',
} as const

export interface PerfConfigOverrides {
  enabled?: boolean
  sampleRate?: number
  detail?: boolean
  reportIntervalMs?: number
}

export interface PerfStorageLike {
  getItem(key: string): string | null
}

export interface ResolvePerfConfigOptions {
  search?: string
  storage?: PerfStorageLike | null
  overrides?: PerfConfigOverrides
  random?: () => number
}

export interface ResolvedPerfConfig {
  config: PerfConfig
  source: string[]
  sessionSampled: boolean
}

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function parseBoolFlag(raw: string | null | undefined): boolean | null {
  if (raw == null) return null
  const s = String(raw).trim().toLowerCase()
  if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return true
  if (s === '0' || s === 'false' || s === 'off' || s === 'no') return false
  return null
}

function safeStorageGet(storage: PerfStorageLike | null | undefined, key: string): string | null {
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

/**
 * 配置优先级（低 → 高）：默认值 → localStorage → URL → 显式 options。
 * URL 语义：
 *   - `?nojank=1`（或裸 `?nojank`）始终关闭，优先级最高（隐私 opt-out，不能被 perf=1 覆盖）。
 *   - `?perf=0` 关闭；`?perf=1` 强制开启并 100% 采样 + 详细归因（QA/诊断入口）。
 *   - `?perf-sample=0.5`、`?perf-detail=0|1`、`?perf-interval=1500` 细调。
 * localStorage：`d2x.perf` = 0/1，`d2x.perf.sample` = 0..1，`d2x.perf.detail` = 0/1。
 */
export function resolvePerfConfig(options: ResolvePerfConfigOptions = {}): ResolvedPerfConfig {
  const config: PerfConfig = { ...DEFAULT_PERF_CONFIG }
  const source: string[] = ['default']
  let storageTouched = false
  let urlTouched = false
  let overrideTouched = false
  let forceOff = false
  const storage = options.storage ?? null

  // --- localStorage ---
  const stEnabled = parseBoolFlag(safeStorageGet(storage, PERF_STORAGE_KEYS.enabled))
  if (stEnabled !== null) {
    config.enabled = stEnabled
    storageTouched = true
  }
  const stSample = safeStorageGet(storage, PERF_STORAGE_KEYS.sampleRate)
  if (stSample !== null && Number.isFinite(Number(stSample))) {
    config.sampleRate = clampNum(Number(stSample), 0, 1, config.sampleRate)
    storageTouched = true
  }
  const stDetail = parseBoolFlag(safeStorageGet(storage, PERF_STORAGE_KEYS.detail))
  if (stDetail !== null) {
    config.detail = stDetail
    storageTouched = true
  }
  if (storageTouched) source.push('storage')

  // --- URL ---
  const q = (() => {
    try {
      return new URLSearchParams(options.search ?? '')
    } catch {
      return null
    }
  })()
  if (q) {
    if (q.has('nojank')) {
      const raw = q.get('nojank')
      // 兼容旧 `?nojank=1`；裸 `?nojank` 也视为关闭；仅显式 0/false 不关闭。
      if (raw == null || raw === '' || (parseBoolFlag(raw) !== false)) {
        config.enabled = false
        forceOff = true
        urlTouched = true
      }
    }
    const perf = q.get('perf')
    if (perf !== null) {
      const on = parseBoolFlag(perf)
      if (on === true) {
        config.enabled = true
        config.sampleRate = 1
        config.detail = true
        urlTouched = true
      } else if (on === false) {
        config.enabled = false
        urlTouched = true
      }
    }
    const sampleRaw = q.get('perf-sample')
    if (sampleRaw !== null && Number.isFinite(Number(sampleRaw))) {
      config.sampleRate = clampNum(Number(sampleRaw), 0, 1, config.sampleRate)
      urlTouched = true
    }
    const detailRaw = q.get('perf-detail')
    if (detailRaw !== null) {
      const d = parseBoolFlag(detailRaw)
      if (d !== null) {
        config.detail = d
        urlTouched = true
      }
    }
    const intervalRaw = q.get('perf-interval')
    if (intervalRaw !== null && Number.isFinite(Number(intervalRaw))) {
      config.reportIntervalMs = Math.round(clampNum(Number(intervalRaw), 1000, 60_000, config.reportIntervalMs))
      urlTouched = true
    }
  }
  if (urlTouched) source.push('url')

  // --- 显式 options ---
  const o = options.overrides
  if (o) {
    if (o.enabled !== undefined) {
      config.enabled = !!o.enabled
      overrideTouched = true
    }
    if (o.sampleRate !== undefined) {
      config.sampleRate = clampNum(o.sampleRate, 0, 1, config.sampleRate)
      overrideTouched = true
    }
    if (o.detail !== undefined) {
      config.detail = !!o.detail
      overrideTouched = true
    }
    if (o.reportIntervalMs !== undefined) {
      config.reportIntervalMs = Math.round(clampNum(o.reportIntervalMs, 1000, 60_000, config.reportIntervalMs))
      overrideTouched = true
    }
  }
  if (overrideTouched) source.push('options')
  if (forceOff) config.enabled = false

  const random = options.random ?? Math.random
  let sessionSampled = false
  if (config.enabled) {
    if (config.sampleRate >= 1) sessionSampled = true
    else if (config.sampleRate > 0) {
      const roll = (() => {
        try {
          return Number(random())
        } catch {
          return 0.5
        }
      })()
      sessionSampled = Number.isFinite(roll) && roll < config.sampleRate
    }
  }
  return { config, source, sessionSampled }
}

// ---------------------------------------------------------------------------
// 能力检测
// ---------------------------------------------------------------------------

export interface PerfSupport {
  performance: boolean
  performanceObserver: boolean
  longtask: boolean
  longAnimationFrame: boolean
  eventTiming: boolean
  resourceTiming: boolean
  memory: boolean
  sendBeacon: boolean
}

export interface PerfEnvLike {
  PerformanceObserver?: unknown
  performance?: unknown
  navigator?: unknown
  document?: unknown
}

export function defaultPerfEnv(): PerfEnvLike {
  return {
    PerformanceObserver: typeof PerformanceObserver !== 'undefined' ? PerformanceObserver : undefined,
    performance: typeof performance !== 'undefined' ? performance : undefined,
    navigator: typeof navigator !== 'undefined' ? navigator : undefined,
    document: typeof document !== 'undefined' ? document : undefined,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
    ? (value as Record<string, unknown>)
    : null
}

/** 先做能力检测再决定是否注册 observer；环境缺 API 时全部降级为 false，不抛错。 */
export function detectPerfSupport(env: PerfEnvLike = defaultPerfEnv()): PerfSupport {
  const perf = asRecord(env.performance)
  const nav = asRecord(env.navigator)
  const hasPerf = !!perf && typeof perf.now === 'function'
  const po = env.PerformanceObserver
  const hasPo = typeof po === 'function'
  let types: string[] = []
  if (hasPo) {
    const poRecord = asRecord(po)
    const rawTypes = poRecord ? poRecord.supportedEntryTypes : undefined
    if (Array.isArray(rawTypes)) {
      types = rawTypes.filter((t): t is string => typeof t === 'string')
    }
  }
  const mem = perf ? perf.memory : undefined
  const memRecord = asRecord(mem)
  const memory =
    !!memRecord &&
    (typeof memRecord.usedJSHeapSize === 'number' ||
      typeof memRecord.totalJSHeapSize === 'number' ||
      typeof memRecord.jsHeapSizeLimit === 'number')
  return {
    performance: hasPerf,
    performanceObserver: hasPo,
    longtask: hasPo && types.includes('longtask'),
    longAnimationFrame: hasPo && types.includes('long-animation-frame'),
    eventTiming: hasPo && types.includes('event'),
    resourceTiming: !!perf && typeof perf.getEntriesByType === 'function',
    memory,
    sendBeacon: !!nav && typeof nav.sendBeacon === 'function',
  }
}

// ---------------------------------------------------------------------------
// 脱敏 / 白名单
// ---------------------------------------------------------------------------

const SENSITIVE_VALUE_RE =
  /(?:^|\s)(?:bearer|basic)\s+[a-z0-9._~+/=-]{6,}|(?:password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[:=]|(?:^|\s)(?:select|insert|update|delete)\s+.{0,60}\b(?:from|into|set|values)\b|^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i

const SAFE_META_KEYS = new Set([
  'op',
  'endpoint',
  'method',
  'status',
  'ok',
  'cached',
  'count',
  'total',
  'limit',
  'offset',
  'source',
  'component',
  'phase',
  'note',
  'trigger',
  'reason',
  'bytes',
  'hasQuery',
  'queryKeys',
  'result',
  'items',
  'rows',
  'kind',
  'route',
  'from',
  'to',
  'error',
  'on',
])

function looksSensitiveString(value: string): boolean {
  return SENSITIVE_VALUE_RE.test(value)
}

export function sanitizePathname(input: string, maxLength = 180): string {
  let raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return '/'
  try {
    raw = new URL(raw, 'http://local.invalid').pathname || '/'
  } catch {
    raw = raw.split(/[?#]/)[0] || '/'
    if (!raw.startsWith('/')) raw = '/' + raw
  }
  raw = raw.replace(/\/{2,}/g, '/')
  if (raw.length > maxLength) raw = raw.slice(0, maxLength)
  return raw || '/'
}

/** 资源 URL 只保留同源/跨源 pathname（丢弃 query/hash/userinfo）；inline 资源用占位符。 */
export function sanitizeResourceUrl(input: string): string {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return '[unknown]'
  if (/^(?:data|blob):/i.test(raw)) return '[inline]'
  try {
    const u = new URL(raw, 'http://local.invalid')
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '[other]'
    return sanitizePathname(u.pathname) || '/'
  } catch {
    return '[invalid]'
  }
}

export function normalizeActionName(input: unknown, maxLength = 96): string | null {
  if (typeof input !== 'string') return null
  const cleaned = input
    .trim()
    .replace(/[\p{Cc}]+/gu, '')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9_.:-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!cleaned) return null
  return cleaned.slice(0, maxLength)
}

/** 只保留白名单 key 的原始类型；敏感 key（token/body/sql/authorization…）直接丢弃。 */
export function sanitizeMeta(meta: unknown): PerfMeta {
  const out: PerfMeta = {}
  const rec = asRecord(meta)
  if (!rec) return out
  for (const key of Object.keys(rec)) {
    if (!SAFE_META_KEYS.has(key)) continue
    const value = rec[key]
    if (typeof value === 'string') {
      const s = value.trim()
      if (!s || looksSensitiveString(s)) continue
      out[key] = s.slice(0, 120)
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = value
    } else if (typeof value === 'boolean') {
      out[key] = value
    } else if (key === 'queryKeys' && Array.isArray(value)) {
      const keys = value
        .filter((k): k is string => typeof k === 'string')
        .map((k) => k.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 24))
        .filter((k) => k.length > 0 && !/token|secret|password|passwd|pwd|auth|key|credential/i.test(k))
        .slice(0, 8)
      if (keys.length) out[key] = Array.from(new Set(keys))
    }
  }
  return out
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function safeString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\p{Cc}]+/gu, ' ').slice(0, maxLength)
}

function safeEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

function roundTo(value: number, digits = 2): number {
  const f = Math.pow(10, digits)
  return Math.round(value * f) / f
}

const LOAF_INVOKER_TYPES = new Set([
  'classic-script',
  'module-script',
  'event-listener',
  'user-callback',
  'resolve-promise',
  'reject-promise',
  'user-agent',
  'unknown',
])

// ---------------------------------------------------------------------------
// 各类 entry 的脱敏采样（只读白名单字段）
// ---------------------------------------------------------------------------

export interface LongTaskSample {
  startTime: number
  duration: number
  name: string
  entryType: 'longtask'
  containerType: string
  route: string
}

export function sanitizeLongTaskEntry(raw: unknown, route: string): LongTaskSample | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const duration = finiteOr(rec.duration, NaN)
  const startTime = finiteOr(rec.startTime, 0)
  if (!Number.isFinite(duration) || duration < 0) return null
  const containerType = safeString(rec.containerType, 24) || 'unknown'
  return {
    startTime: roundTo(startTime, 1),
    duration: roundTo(duration, 2),
    name: safeString(rec.name, 60) || 'unknown',
    entryType: 'longtask',
    containerType: safeEnum(containerType, ['window', 'iframe', 'frame', 'worker', 'unknown'], 'unknown'),
    route: sanitizePathname(route),
  }
}

export interface LoafScriptSample {
  duration: number
  executionStart: number
  forcedStyleAndLayoutDuration: number
  invoker: string
  invokerType: string
  sourceFunctionName: string
  sourceURL: string
}

export interface LoafScriptsSummary {
  count: number
  totalDuration: number
  maxDuration: number
  totalForcedStyleAndLayoutDuration: number
  byInvokerType: Record<string, number>
  longest: LoafScriptSample[]
}

export interface LoafSample {
  startTime: number
  duration: number
  renderStart: number
  styleAndLayoutStart: number
  blockingDuration: number
  firstUIEventTimestamp: number
  route: string
  scripts: LoafScriptsSummary
}

export function sanitizeLoafEntry(raw: unknown, route: string, maxScripts = 5): LoafSample | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const duration = finiteOr(rec.duration, NaN)
  if (!Number.isFinite(duration) || duration < 0) return null
  const rawScripts = Array.isArray(rec.scripts) ? rec.scripts : []
  const scripts: LoafScriptSample[] = []
  let totalDuration = 0
  let maxDuration = 0
  let totalForced = 0
  const byInvokerType: Record<string, number> = {}
  for (const item of rawScripts) {
    const s = asRecord(item)
    if (!s) continue
    const sd = Math.max(0, finiteOr(s.duration, 0))
    const forced = Math.max(0, finiteOr(s.forcedStyleAndLayoutDuration, 0))
    totalDuration += sd
    totalForced += forced
    if (sd > maxDuration) maxDuration = sd
    const invokerType = safeEnum(safeString(s.invokerType, 32), [...LOAF_INVOKER_TYPES], 'unknown')
    byInvokerType[invokerType] = (byInvokerType[invokerType] || 0) + 1
    scripts.push({
      duration: roundTo(sd, 2),
      executionStart: roundTo(finiteOr(s.executionStart, 0), 1),
      forcedStyleAndLayoutDuration: roundTo(forced, 2),
      invoker: safeString(s.invoker, 80),
      invokerType,
      sourceFunctionName: safeString(s.sourceFunctionName, 80),
      sourceURL: s.sourceURL ? sanitizePathname(safeString(s.sourceURL, 500), 140) : '',
    })
  }
  scripts.sort((a, b) => b.duration - a.duration)
  return {
    startTime: roundTo(finiteOr(rec.startTime, 0), 1),
    duration: roundTo(duration, 2),
    renderStart: roundTo(finiteOr(rec.renderStart, 0), 1),
    styleAndLayoutStart: roundTo(finiteOr(rec.styleAndLayoutStart, 0), 1),
    blockingDuration: roundTo(Math.max(0, finiteOr(rec.blockingDuration, 0)), 2),
    firstUIEventTimestamp: roundTo(finiteOr(rec.firstUIEventTimestamp, 0), 1),
    route: sanitizePathname(route),
    scripts: {
      count: rawScripts.length,
      totalDuration: roundTo(totalDuration, 2),
      maxDuration: roundTo(maxDuration, 2),
      totalForcedStyleAndLayoutDuration: roundTo(totalForced, 2),
      byInvokerType,
      longest: scripts.slice(0, Math.max(0, maxScripts)),
    },
  }
}

export type ResourceKind = 'api' | 'script' | 'style' | 'image' | 'font' | 'document' | 'other'

export interface ResourceSample {
  url: string
  initiatorType: string
  kind: ResourceKind
  startTime: number
  duration: number
  transferSize: number
  encodedBodySize: number
  decodedBodySize: number
}

const RESOURCE_INITIATORS = new Set([
  'fetch',
  'xmlhttprequest',
  'script',
  'link',
  'css',
  'img',
  'image',
  'input',
  'video',
  'audio',
  'font',
  'other',
  'beacon',
  'body',
  'iframe',
  'navigation',
])

export function resourceKind(initiatorType: string, url: string): ResourceKind {
  const t = initiatorType.toLowerCase()
  if (t === 'fetch' || t === 'xmlhttprequest' || t === 'beacon') return 'api'
  if (url.startsWith('/api/')) return 'api'
  if (t === 'script') return 'script'
  if (t === 'css' || t === 'link') return url.endsWith('.css') || url.includes('/assets/') ? 'style' : 'other'
  if (t === 'img' || t === 'image' || t === 'input' || t === 'video' || t === 'audio') return 'image'
  if (t === 'font' || /\.(?:woff2?|ttf|otf|eot)(?:$|\?)/i.test(url)) return 'font'
  if (t === 'iframe' || t === 'document' || t === 'navigation') return 'document'
  return 'other'
}

export function sanitizeResourceEntry(raw: unknown): ResourceSample | null {
  const rec = asRecord(raw)
  if (!rec) return null
  if (typeof rec.name !== 'string' && typeof rec.url !== 'string') return null
  const url = sanitizeResourceUrl(typeof rec.name === 'string' ? rec.name : String(rec.url))
  const initiator = safeString(rec.initiatorType, 24).toLowerCase() || 'other'
  const duration = Math.max(0, finiteOr(rec.duration, 0))
  return {
    url,
    initiatorType: RESOURCE_INITIATORS.has(initiator) ? initiator : 'other',
    kind: resourceKind(initiator, url),
    startTime: roundTo(Math.max(0, finiteOr(rec.startTime, 0)), 1),
    duration: roundTo(duration, 2),
    transferSize: Math.max(0, finiteOr(rec.transferSize, 0)),
    encodedBodySize: Math.max(0, finiteOr(rec.encodedBodySize, 0)),
    decodedBodySize: Math.max(0, finiteOr(rec.decodedBodySize, 0)),
  }
}

// ---------------------------------------------------------------------------
// 内存（Chromium 非标准 performance.memory；不支持一律 unavailable/null）
// ---------------------------------------------------------------------------

export interface PerfMemorySnapshot {
  supported: boolean
  available: boolean
  status: 'available' | 'unavailable'
  usedJSHeapSize: number | null
  totalJSHeapSize: number | null
  jsHeapSizeLimit: number | null
  usedMB: number | null
  totalMB: number | null
  limitMB: number | null
  at: string | null
}

export function unavailableMemory(): PerfMemorySnapshot {
  return {
    supported: false,
    available: false,
    status: 'unavailable',
    usedJSHeapSize: null,
    totalJSHeapSize: null,
    jsHeapSizeLimit: null,
    usedMB: null,
    totalMB: null,
    limitMB: null,
    at: null,
  }
}

export function readMemory(perfLike: unknown, at: string = new Date().toISOString()): PerfMemorySnapshot {
  const perf = asRecord(perfLike)
  const mem = perf ? asRecord(perf.memory) : null
  if (!perf || !mem) return unavailableMemory()
  const used = mem.usedJSHeapSize
  const total = mem.totalJSHeapSize
  const limit = mem.jsHeapSizeLimit
  const valid = typeof used === 'number' && Number.isFinite(used) && used >= 0
  if (!valid) {
    return { ...unavailableMemory(), supported: true }
  }
  const totalNum = typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null
  const limitNum = typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 ? limit : null
  const mb = (n: number | null): number | null => (n == null ? null : roundTo(n / 1_048_576, 2))
  return {
    supported: true,
    available: true,
    status: 'available',
    usedJSHeapSize: used,
    totalJSHeapSize: totalNum,
    jsHeapSizeLimit: limitNum,
    usedMB: mb(used),
    totalMB: mb(totalNum),
    limitMB: mb(limitNum),
    at,
  }
}

// ---------------------------------------------------------------------------
// 聚合器
// ---------------------------------------------------------------------------

export interface PerfMarkEntry {
  name: string
  startTime: number
  at: string
  route: string
  kind: 'mark' | 'start' | 'end'
  op?: string
  meta: PerfMeta
}

export interface PerfMeasureEntry {
  name: string
  startTime: number
  duration: number
  at: string
  route: string
  kind: 'auto' | 'manual' | 'route'
  ok: boolean
  meta: PerfMeta
}

export interface PerfInpHistoryItem {
  value: number
  rating: PerfRating
  at: string
}

export interface PerfInpInput {
  value: number
  rating?: string
  inputDelay?: number
  processingDuration?: number
  presentationDelay?: number
  interactionType?: string
  loadState?: string
  metricId?: string
  entriesCount?: number
  atMs?: number
}

export interface PerfInpSnapshot {
  supported: boolean
  available: boolean
  status: 'available' | 'no-interaction' | 'unavailable'
  value: number | null
  rating: PerfRating | null
  inputDelay: number | null
  processingDuration: number | null
  presentationDelay: number | null
  interactionType: 'pointer' | 'keyboard' | null
  loadState: string | null
  metricId: string | null
  entries: number
  reportCount: number
  updatedAt: string | null
  history: PerfInpHistoryItem[]
}

export interface LongTaskSection {
  supported: boolean
  available: boolean
  thresholdMs: number
  count: number | null
  max: number | null
  maxMs: number | null
  totalMs: number | null
  over50: number | null
  sampleCount: number
  samples: LongTaskSample[]
  lastAt: string | null
  byRoute: Record<string, { count: number; maxMs: number }> | null
}

export interface LoafSection {
  supported: boolean
  available: boolean
  thresholdMs: number
  count: number | null
  max: number | null
  maxMs: number | null
  totalMs: number | null
  blockingMaxMs: number | null
  blockingTotalMs: number | null
  scriptTotalMs: number | null
  sampleCount: number
  samples: LoafSample[]
  lastAt: string | null
}

export interface FrameGapSection {
  supported: boolean
  available: boolean
  thresholdMs: number
  severeThresholdMs: number
  count: number | null
  maxMs: number | null
  totalMs: number | null
  severeCount: number | null
  byKind: Record<string, { count: number; maxMs: number }> | null
  sampleCount: number
  samples: Array<{ kind: FrameGapKind; gapMs: number; at: string; route: string }>
}

export interface ResourceAggregate {
  supported: boolean
  available: boolean
  source: string
  count: number | null
  transferSize: number | null
  encodedBodySize: number | null
  decodedBodySize: number | null
  durationTotalMs: number | null
  durationMaxMs: number | null
  byInitiatorType: Array<{
    initiatorType: string
    count: number
    transferSize: number
    encodedBodySize: number
    decodedBodySize: number
    durationTotalMs: number
    durationMaxMs: number
  }>
  byKind: Array<{ kind: ResourceKind; count: number; transferSize: number; durationTotalMs: number; durationMaxMs: number }>
  slowest: ResourceSample[]
}

export interface PerfReportingState {
  batchesSent: number
  batchesFailed: number
  lastBatchSeq: number
  lastBatchAt: string | null
  lastBatchReason: PerfBatchReason | null
}

export interface PerfSnapshot {
  schema: typeof PERF_SCHEMA
  version: string
  collectedAt: string
  enabled: boolean
  supported: PerfSupport
  config: PerfConfig & { source: string[] }
  sampling: { sampleRate: number; sessionSampled: boolean; detail: boolean; sessionId: string }
  route: string
  longTasks: LongTaskSection
  loaf: LoafSection
  frameGaps: FrameGapSection
  inp: PerfInpSnapshot
  resources: ResourceAggregate
  memory: PerfMemorySnapshot
  marks: PerfMarkEntry[]
  measures: PerfMeasureEntry[]
  reporting: PerfReportingState
  counters: {
    marksDropped: number
    measuresDropped: number
    measuresTruncatedInBatch: number
    marksInWindow: number
    batchesBuilt: number
  }
}

function emptyResourceAggregate(available: boolean): ResourceAggregate {
  return {
    supported: available,
    available,
    source: 'performance-resource-timing',
    count: available ? 0 : null,
    transferSize: available ? 0 : null,
    encodedBodySize: available ? 0 : null,
    decodedBodySize: available ? 0 : null,
    durationTotalMs: available ? 0 : null,
    durationMaxMs: available ? 0 : null,
    byInitiatorType: [],
    byKind: [],
    slowest: [],
  }
}

function aggregateResources(samples: ResourceSample[]): ResourceAggregate {
  const base = emptyResourceAggregate(true)
  if (!samples.length) return base
  const byInit = new Map<string, { count: number; transferSize: number; encodedBodySize: number; decodedBodySize: number; durationTotalMs: number; durationMaxMs: number }>()
  const byKind = new Map<ResourceKind, { kind: ResourceKind; count: number; transferSize: number; durationTotalMs: number; durationMaxMs: number }>()
  let transferSize = 0
  let encodedBodySize = 0
  let decodedBodySize = 0
  let durationTotalMs = 0
  let durationMaxMs = 0
  for (const s of samples) {
    transferSize += s.transferSize
    encodedBodySize += s.encodedBodySize
    decodedBodySize += s.decodedBodySize
    durationTotalMs += s.duration
    if (s.duration > durationMaxMs) durationMaxMs = s.duration
    const i = byInit.get(s.initiatorType) || { count: 0, transferSize: 0, encodedBodySize: 0, decodedBodySize: 0, durationTotalMs: 0, durationMaxMs: 0 }
    i.count += 1
    i.transferSize += s.transferSize
    i.encodedBodySize += s.encodedBodySize
    i.decodedBodySize += s.decodedBodySize
    i.durationTotalMs += s.duration
    if (s.duration > i.durationMaxMs) i.durationMaxMs = s.duration
    byInit.set(s.initiatorType, i)
    const k = byKind.get(s.kind) || { kind: s.kind, count: 0, transferSize: 0, durationTotalMs: 0, durationMaxMs: 0 }
    k.count += 1
    k.transferSize += s.transferSize
    k.durationTotalMs += s.duration
    if (s.duration > k.durationMaxMs) k.durationMaxMs = s.duration
    byKind.set(s.kind, k)
  }
  return {
    supported: true,
    available: true,
    source: 'performance-resource-timing',
    count: samples.length,
    transferSize,
    encodedBodySize,
    decodedBodySize,
    durationTotalMs: roundTo(durationTotalMs, 2),
    durationMaxMs: roundTo(durationMaxMs, 2),
    byInitiatorType: [...byInit.entries()]
      .map(([initiatorType, v]) => ({
        initiatorType,
        count: v.count,
        transferSize: v.transferSize,
        encodedBodySize: v.encodedBodySize,
        decodedBodySize: v.decodedBodySize,
        durationTotalMs: roundTo(v.durationTotalMs, 2),
        durationMaxMs: roundTo(v.durationMaxMs, 2),
      }))
      .sort((a, b) => b.count - a.count || a.initiatorType.localeCompare(b.initiatorType)),
    byKind: [...byKind.values()]
      .map((v) => ({
        kind: v.kind,
        count: v.count,
        transferSize: v.transferSize,
        durationTotalMs: roundTo(v.durationTotalMs, 2),
        durationMaxMs: roundTo(v.durationMaxMs, 2),
      }))
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
    slowest: [...samples]
      .sort((a, b) => b.duration - a.duration)
      .slice(0, 8)
      .map((s) => ({ ...s })),
  }
}

const MAX_MARKS = 200
const MAX_WINDOW_MEASURES = 60
const MAX_INP_HISTORY = 12

export interface PerfAggregatorOptions {
  config: PerfConfig
  support: PerfSupport
  sampled: boolean
  route?: string
  sessionId?: string
  configSource?: string[]
  now?: () => number
}

export interface PerfBatchPayload {
  schema: typeof PERF_SUMMARY_SCHEMA
  kind: 'perf-summary'
  session_id: string
  seq: number
  reason: PerfBatchReason
  at: string
  route: string
  sample: { rate: number; sampled: boolean; detail: boolean }
  window: { started_at: string; ended_at: string; ms: number }
  supported: PerfSupport
  long_tasks: {
    count: number
    max_ms: number
    total_ms: number
    threshold_ms: number
    samples?: LongTaskSample[]
  }
  loaf: {
    count: number
    max_ms: number
    total_ms: number
    blocking_max_ms: number
    blocking_total_ms: number
    script_total_ms: number
    samples?: LoafSample[]
  }
  frame_gaps: {
    count: number
    max_ms: number
    total_ms: number
    severe_count: number
    by_kind: Record<string, { count: number; max_ms: number }>
  }
  inp: {
    value: number
    rating: PerfRating
    input_delay_ms: number
    processing_ms: number
    presentation_ms: number
    interaction_type: string
  } | null
  resources: {
    count: number
    transfer_size: number
    encoded_body_size: number
    decoded_body_size: number
    duration_max_ms: number
  }
  memory: { used_mb: number | null; total_mb: number | null; limit_mb: number | null } | null
  measures: Array<{ name: string; duration_ms: number; started_at_ms: number; route: string; ok: boolean; meta: PerfMeta }>
  measures_truncated: number
  marks_added: number
}

export class PerfAggregator {
  readonly config: PerfConfig
  readonly support: PerfSupport
  readonly sampled: boolean
  readonly sessionId: string
  readonly configSource: string[]
  readonly startedAtMs: number
  readonly reporting: PerfReportingState = {
    batchesSent: 0,
    batchesFailed: 0,
    lastBatchSeq: 0,
    lastBatchAt: null,
    lastBatchReason: null,
  }

  private readonly now: () => number
  private route: string
  private dirty = false
  private batchSeq = 0
  private lastFlushAtMs: number | null = null

  private ltCount = 0
  private ltTotalMs = 0
  private ltMaxMs = 0
  private ltOver50 = 0
  private ltLastAt: string | null = null
  private ltSamples: LongTaskSample[] = []
  private ltByRoute: Record<string, { count: number; maxMs: number }> = {}
  private wLtCount = 0
  private wLtTotalMs = 0
  private wLtMaxMs = 0
  private wLtSamples: LongTaskSample[] = []

  private loafCount = 0
  private loafTotalMs = 0
  private loafMaxMs = 0
  private loafBlockingTotalMs = 0
  private loafBlockingMaxMs = 0
  private loafScriptTotalMs = 0
  private loafLastAt: string | null = null
  private loafSamples: LoafSample[] = []
  private wLoafCount = 0
  private wLoafTotalMs = 0
  private wLoafMaxMs = 0
  private wLoafBlockingTotalMs = 0
  private wLoafBlockingMaxMs = 0
  private wLoafScriptTotalMs = 0
  private wLoafSamples: LoafSample[] = []

  private gapCount = 0
  private gapTotalMs = 0
  private gapMaxMs = 0
  private gapSevere = 0
  private gapByKind: Record<string, { count: number; maxMs: number }> = {}
  private gapSamples: Array<{ kind: FrameGapKind; gapMs: number; at: string; route: string }> = []
  private wGapCount = 0
  private wGapTotalMs = 0
  private wGapMaxMs = 0
  private wGapSevere = 0
  private wGapByKind: Record<string, { count: number; maxMs: number }> = {}
  private wGapSamples: Array<{ kind: FrameGapKind; gapMs: number; at: string; route: string }> = []

  private inpState: {
    value: number
    rating: PerfRating
    inputDelay: number
    processingDuration: number
    presentationDelay: number
    interactionType: 'pointer' | 'keyboard'
    loadState: string
    metricId: string
    entries: number
    updatedAt: string
  } | null = null
  private inpReportCount = 0
  private inpHistory: PerfInpHistoryItem[] = []

  private resourceStats: ResourceAggregate = emptyResourceAggregate(false)
  private resourceEntries: ResourceSample[] = []
  private readonly resourceSeenKeys = new Set<string>()
  private wResCount = 0
  private wResTransfer = 0
  private wResEncoded = 0
  private wResDecoded = 0
  private wResDurationMax = 0

  private lastMemory: PerfMemorySnapshot | null = null

  private marks: PerfMarkEntry[] = []
  private measures: PerfMeasureEntry[] = []
  private marksDropped = 0
  private measuresDropped = 0
  private windowMeasures: PerfMeasureEntry[] = []
  private windowMeasuresTruncated = 0
  private windowMarkCount = 0

  constructor(options: PerfAggregatorOptions) {
    this.config = { ...options.config }
    this.support = options.support
    this.sampled = options.sampled
    this.route = sanitizePathname(options.route ?? '/')
    this.sessionId = options.sessionId ?? 'perf-session'
    this.configSource = [...(options.configSource ?? ['default'])]
    this.now = options.now ?? (() => Date.now())
    this.startedAtMs = this.now()
  }

  get pending(): boolean {
    return this.dirty
  }

  setRoute(route: string): void {
    this.route = sanitizePathname(route)
  }

  setMemory(memory: PerfMemorySnapshot | null): void {
    this.lastMemory = memory
  }

  // ---- Long Tasks（阈值 50ms，由 config.longTaskThresholdMs 控制）----
  recordLongTask(raw: unknown): LongTaskSample | null {
    if (!this.support.longtask) return null
    const sample = sanitizeLongTaskEntry(raw, this.route)
    if (!sample) return null
    if (sample.duration < this.config.longTaskThresholdMs) return null
    this.ltCount += 1
    this.ltTotalMs += sample.duration
    if (sample.duration > this.ltMaxMs) this.ltMaxMs = sample.duration
    if (sample.duration >= 50) this.ltOver50 += 1
    this.ltLastAt = new Date(this.now()).toISOString()
    const byRoute = this.ltByRoute[sample.route] || { count: 0, maxMs: 0 }
    byRoute.count += 1
    if (sample.duration > byRoute.maxMs) byRoute.maxMs = sample.duration
    this.ltByRoute[sample.route] = byRoute
    this.wLtCount += 1
    this.wLtTotalMs += sample.duration
    if (sample.duration > this.wLtMaxMs) this.wLtMaxMs = sample.duration
    if (this.sampled && this.config.detail) {
      if (this.ltSamples.length < this.config.maxSamples) this.ltSamples.push(sample)
      if (this.wLtSamples.length < 20) this.wLtSamples.push(sample)
    }
    this.dirty = true
    return sample
  }

  // ---- Long Animation Frames ----
  recordLoaf(raw: unknown): LoafSample | null {
    if (!this.support.longAnimationFrame) return null
    const sample = sanitizeLoafEntry(raw, this.route)
    if (!sample) return null
    this.loafCount += 1
    this.loafTotalMs += sample.duration
    if (sample.duration > this.loafMaxMs) this.loafMaxMs = sample.duration
    this.loafBlockingTotalMs += sample.blockingDuration
    if (sample.blockingDuration > this.loafBlockingMaxMs) this.loafBlockingMaxMs = sample.blockingDuration
    this.loafScriptTotalMs += sample.scripts.totalDuration
    this.loafLastAt = new Date(this.now()).toISOString()
    this.wLoafCount += 1
    this.wLoafTotalMs += sample.duration
    if (sample.duration > this.wLoafMaxMs) this.wLoafMaxMs = sample.duration
    this.wLoafBlockingTotalMs += sample.blockingDuration
    if (sample.blockingDuration > this.wLoafBlockingMaxMs) this.wLoafBlockingMaxMs = sample.blockingDuration
    this.wLoafScriptTotalMs += sample.scripts.totalDuration
    if (this.sampled && this.config.detail) {
      if (this.loafSamples.length < this.config.maxSamples) this.loafSamples.push(sample)
      if (this.wLoafSamples.length < 12) this.wLoafSamples.push(sample)
    }
    this.dirty = true
    return sample
  }

  // ---- rAF / timer gap（旧探针，新阈值）----
  recordFrameGap(kind: FrameGapKind, gapMs: number): { recorded: boolean; severe: boolean } {
    const gap = typeof gapMs === 'number' && Number.isFinite(gapMs) ? gapMs : 0
    if (!this.support.performance || gap <= this.config.frameGapThresholdMs) {
      return { recorded: false, severe: false }
    }
    const rounded = roundTo(gap, 1)
    const severe = gap > this.config.severeGapMs
    const at = new Date(this.now()).toISOString()
    this.gapCount += 1
    this.gapTotalMs += gap
    if (gap > this.gapMaxMs) this.gapMaxMs = gap
    if (severe) this.gapSevere += 1
    const bk = this.gapByKind[kind] || { count: 0, maxMs: 0 }
    bk.count += 1
    if (gap > bk.maxMs) bk.maxMs = gap
    this.gapByKind[kind] = bk
    this.wGapCount += 1
    this.wGapTotalMs += gap
    if (gap > this.wGapMaxMs) this.wGapMaxMs = gap
    if (severe) this.wGapSevere += 1
    const wbk = this.wGapByKind[kind] || { count: 0, maxMs: 0 }
    wbk.count += 1
    if (gap > wbk.maxMs) wbk.maxMs = gap
    this.wGapByKind[kind] = wbk
    if (this.sampled && this.config.detail) {
      const s = { kind, gapMs: rounded, at, route: this.route }
      if (this.gapSamples.length < this.config.maxSamples) this.gapSamples.push(s)
      if (this.wGapSamples.length < 15) this.wGapSamples.push(s)
    }
    this.dirty = true
    return { recorded: true, severe }
  }

  // ---- INP（来自 web-vitals onINP；只保留数值与枚举）----
  recordInp(input: PerfInpInput): void {
    if (!this.support.eventTiming) return
    const rawValue = finiteOr(input.value, NaN)
    if (!Number.isFinite(rawValue) || rawValue < 0) return
    const value = roundTo(rawValue, 1)
    const rating: PerfRating =
      input.rating === 'good' || input.rating === 'needs-improvement' || input.rating === 'poor'
        ? input.rating
        : value <= 200
          ? 'good'
          : value <= 500
            ? 'needs-improvement'
            : 'poor'
    const at = new Date(input.atMs ?? this.now()).toISOString()
    this.inpReportCount += 1
    this.inpState = {
      value,
      rating,
      inputDelay: roundTo(Math.max(0, finiteOr(input.inputDelay, 0)), 1),
      processingDuration: roundTo(Math.max(0, finiteOr(input.processingDuration, 0)), 1),
      presentationDelay: roundTo(Math.max(0, finiteOr(input.presentationDelay, 0)), 1),
      interactionType: input.interactionType === 'keyboard' ? 'keyboard' : 'pointer',
      loadState: safeString(input.loadState, 32) || 'unknown',
      metricId: safeString(input.metricId, 64),
      entries: Math.max(0, Math.round(finiteOr(input.entriesCount, 0))),
      updatedAt: at,
    }
    this.inpHistory.push({ value, rating, at })
    if (this.inpHistory.length > MAX_INP_HISTORY) this.inpHistory.splice(0, this.inpHistory.length - MAX_INP_HISTORY)
    this.dirty = true
  }

  // ---- 资源（每次从完整 resource timing 列表重建，避免重复计数）----
  refreshResources(rawEntries: unknown[]): void {
    if (!this.support.resourceTiming) return
    const samples: ResourceSample[] = []
    for (const raw of rawEntries) {
      const s = sanitizeResourceEntry(raw)
      if (s) samples.push(s)
    }
    this.resourceEntries = samples
    this.resourceStats = aggregateResources(samples)
    let added = false
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]
      const key = `${i}|${s.startTime}|${s.url}|${s.initiatorType}`
      if (this.resourceSeenKeys.has(key)) continue
      this.resourceSeenKeys.add(key)
      added = true
      this.wResCount += 1
      this.wResTransfer += s.transferSize
      this.wResEncoded += s.encodedBodySize
      this.wResDecoded += s.decodedBodySize
      if (s.duration > this.wResDurationMax) this.wResDurationMax = s.duration
    }
    if (added) this.dirty = true
  }

  // ---- marks / measures ----
  recordMark(input: {
    name: string
    startTime: number
    at?: string
    route?: string
    kind?: 'mark' | 'start' | 'end'
    op?: string
    meta?: unknown
  }): PerfMarkEntry | null {
    const name = normalizeActionName(input.name)
    if (!name) return null
    const op = input.op !== undefined ? normalizeActionName(input.op) ?? undefined : undefined
    const entry: PerfMarkEntry = {
      name,
      startTime: roundTo(finiteOr(input.startTime, 0), 2),
      at: input.at ?? new Date(this.now()).toISOString(),
      route: sanitizePathname(input.route ?? this.route),
      kind: input.kind ?? 'mark',
      meta: sanitizeMeta(input.meta),
    }
    if (op) entry.op = op
    this.marks.push(entry)
    if (this.marks.length > MAX_MARKS) {
      this.marks.splice(0, this.marks.length - MAX_MARKS)
      this.marksDropped += 1
    }
    this.windowMarkCount += 1
    this.dirty = true
    return entry
  }

  recordMeasure(input: {
    name: string
    startTime: number
    duration: number
    at?: string
    route?: string
    kind?: 'auto' | 'manual' | 'route'
    ok?: boolean
    meta?: unknown
  }): PerfMeasureEntry | null {
    const name = normalizeActionName(input.name)
    if (!name) return null
    const entry: PerfMeasureEntry = {
      name,
      startTime: roundTo(finiteOr(input.startTime, 0), 2),
      duration: roundTo(Math.max(0, finiteOr(input.duration, 0)), 2),
      at: input.at ?? new Date(this.now()).toISOString(),
      route: sanitizePathname(input.route ?? this.route),
      kind: input.kind ?? 'manual',
      ok: input.ok !== false,
      meta: sanitizeMeta(input.meta),
    }
    this.measures.push(entry)
    if (this.measures.length > this.config.maxMeasures) {
      this.measures.splice(0, this.measures.length - this.config.maxMeasures)
      this.measuresDropped += 1
    }
    if (this.windowMeasures.length >= MAX_WINDOW_MEASURES) {
      this.windowMeasures.shift()
      this.windowMeasuresTruncated += 1
    }
    this.windowMeasures.push(entry)
    this.dirty = true
    return entry
  }

  // ---- 快照 ----
  buildSnapshot(overrides: { memory?: PerfMemorySnapshot; route?: string; enabled?: boolean } = {}): PerfSnapshot {
    const route = sanitizePathname(overrides.route ?? this.route)
    const enabled = overrides.enabled ?? this.config.enabled
    const ltSupported = this.support.longtask
    const loafSupported = this.support.longAnimationFrame
    const gapsAvailable = this.support.performance
    const inpSupported = this.support.eventTiming
    const resAvailable = this.support.resourceTiming
    const memory = overrides.memory ?? this.lastMemory ?? unavailableMemory()
    const snapshot: PerfSnapshot = {
      schema: PERF_SCHEMA,
      version: PERF_VERSION,
      collectedAt: new Date(this.now()).toISOString(),
      enabled,
      supported: { ...this.support },
      config: { ...this.config, source: [...this.configSource] },
      sampling: {
        sampleRate: this.config.sampleRate,
        sessionSampled: this.sampled,
        detail: this.config.detail,
        sessionId: this.sessionId,
      },
      route,
      longTasks: ltSupported
        ? {
            supported: true,
            available: true,
            thresholdMs: this.config.longTaskThresholdMs,
            count: this.ltCount,
            max: roundTo(this.ltMaxMs, 2),
            maxMs: roundTo(this.ltMaxMs, 2),
            totalMs: roundTo(this.ltTotalMs, 2),
            over50: this.ltOver50,
            sampleCount: this.ltSamples.length,
            samples: this.ltSamples.map((s) => ({ ...s })),
            lastAt: this.ltLastAt,
            byRoute: Object.fromEntries(Object.entries(this.ltByRoute).map(([k, v]) => [k, { ...v }])),
          }
        : {
            supported: false,
            available: false,
            thresholdMs: this.config.longTaskThresholdMs,
            count: null,
            max: null,
            maxMs: null,
            totalMs: null,
            over50: null,
            sampleCount: 0,
            samples: [],
            lastAt: null,
            byRoute: null,
          },
      loaf: loafSupported
        ? {
            supported: true,
            available: true,
            thresholdMs: 50,
            count: this.loafCount,
            max: roundTo(this.loafMaxMs, 2),
            maxMs: roundTo(this.loafMaxMs, 2),
            totalMs: roundTo(this.loafTotalMs, 2),
            blockingMaxMs: roundTo(this.loafBlockingMaxMs, 2),
            blockingTotalMs: roundTo(this.loafBlockingTotalMs, 2),
            scriptTotalMs: roundTo(this.loafScriptTotalMs, 2),
            sampleCount: this.loafSamples.length,
            samples: this.loafSamples.map((s) => ({ ...s, scripts: { ...s.scripts, longest: s.scripts.longest.map((x) => ({ ...x })) } })),
            lastAt: this.loafLastAt,
          }
        : {
            supported: false,
            available: false,
            thresholdMs: 50,
            count: null,
            max: null,
            maxMs: null,
            totalMs: null,
            blockingMaxMs: null,
            blockingTotalMs: null,
            scriptTotalMs: null,
            sampleCount: 0,
            samples: [],
            lastAt: null,
          },
      frameGaps: gapsAvailable
        ? {
            supported: true,
            available: true,
            thresholdMs: this.config.frameGapThresholdMs,
            severeThresholdMs: this.config.severeGapMs,
            count: this.gapCount,
            maxMs: roundTo(this.gapMaxMs, 2),
            totalMs: roundTo(this.gapTotalMs, 2),
            severeCount: this.gapSevere,
            byKind: Object.fromEntries(Object.entries(this.gapByKind).map(([k, v]) => [k, { ...v }])),
            sampleCount: this.gapSamples.length,
            samples: this.gapSamples.map((s) => ({ ...s })),
          }
        : {
            supported: false,
            available: false,
            thresholdMs: this.config.frameGapThresholdMs,
            severeThresholdMs: this.config.severeGapMs,
            count: null,
            maxMs: null,
            totalMs: null,
            severeCount: null,
            byKind: null,
            sampleCount: 0,
            samples: [],
          },
      inp: inpSupported
        ? this.inpState
          ? {
              supported: true,
              available: true,
              status: 'available',
              value: this.inpState.value,
              rating: this.inpState.rating,
              inputDelay: this.inpState.inputDelay,
              processingDuration: this.inpState.processingDuration,
              presentationDelay: this.inpState.presentationDelay,
              interactionType: this.inpState.interactionType,
              loadState: this.inpState.loadState,
              metricId: this.inpState.metricId || null,
              entries: this.inpState.entries,
              reportCount: this.inpReportCount,
              updatedAt: this.inpState.updatedAt,
              history: this.inpHistory.map((h) => ({ ...h })),
            }
          : {
              supported: true,
              available: false,
              status: 'no-interaction',
              value: null,
              rating: null,
              inputDelay: null,
              processingDuration: null,
              presentationDelay: null,
              interactionType: null,
              loadState: null,
              metricId: null,
              entries: 0,
              reportCount: 0,
              updatedAt: null,
              history: [],
            }
        : {
            supported: false,
            available: false,
            status: 'unavailable',
            value: null,
            rating: null,
            inputDelay: null,
            processingDuration: null,
            presentationDelay: null,
            interactionType: null,
            loadState: null,
            metricId: null,
            entries: 0,
            reportCount: 0,
            updatedAt: null,
            history: [],
          },
      resources: resAvailable
        ? {
            ...this.resourceStats,
            byInitiatorType: this.resourceStats.byInitiatorType.map((x) => ({ ...x })),
            byKind: this.resourceStats.byKind.map((x) => ({ ...x })),
            slowest: this.resourceStats.slowest.map((x) => ({ ...x })),
          }
        : emptyResourceAggregate(false),
      memory: { ...memory },
      marks: this.marks.map((m) => ({ ...m, meta: { ...m.meta } })),
      measures: this.measures.map((m) => ({ ...m, meta: { ...m.meta } })),
      reporting: { ...this.reporting },
      counters: {
        marksDropped: this.marksDropped,
        measuresDropped: this.measuresDropped,
        measuresTruncatedInBatch: this.windowMeasuresTruncated,
        marksInWindow: this.windowMarkCount,
        batchesBuilt: this.batchSeq,
      },
    }
    return snapshot
  }

  // ---- 批量上报（序号 + 时间窗；每次只带走自上次 flush 以来的增量）----
  buildBatch(reason: PerfBatchReason, nowMs: number = this.now()): PerfBatchPayload | null {
    if (!this.config.enabled || !this.sampled || !this.dirty) return null
    const windowStart = this.lastFlushAtMs ?? this.startedAtMs
    const end = Math.max(windowStart, nowMs)
    const seq = ++this.batchSeq
    const payload: PerfBatchPayload = {
      schema: PERF_SUMMARY_SCHEMA,
      kind: 'perf-summary',
      session_id: this.sessionId,
      seq,
      reason,
      at: new Date(end).toISOString(),
      route: this.route,
      sample: { rate: this.config.sampleRate, sampled: this.sampled, detail: this.config.detail },
      window: {
        started_at: new Date(windowStart).toISOString(),
        ended_at: new Date(end).toISOString(),
        ms: Math.round(end - windowStart),
      },
      supported: { ...this.support },
      long_tasks: {
        count: this.wLtCount,
        max_ms: roundTo(this.wLtMaxMs, 2),
        total_ms: roundTo(this.wLtTotalMs, 2),
        threshold_ms: this.config.longTaskThresholdMs,
      },
      loaf: {
        count: this.wLoafCount,
        max_ms: roundTo(this.wLoafMaxMs, 2),
        total_ms: roundTo(this.wLoafTotalMs, 2),
        blocking_max_ms: roundTo(this.wLoafBlockingMaxMs, 2),
        blocking_total_ms: roundTo(this.wLoafBlockingTotalMs, 2),
        script_total_ms: roundTo(this.wLoafScriptTotalMs, 2),
      },
      frame_gaps: {
        count: this.wGapCount,
        max_ms: roundTo(this.wGapMaxMs, 2),
        total_ms: roundTo(this.wGapTotalMs, 2),
        severe_count: this.wGapSevere,
        by_kind: Object.fromEntries(Object.entries(this.wGapByKind).map(([k, v]) => [k, { count: v.count, max_ms: roundTo(v.maxMs, 2) }])),
      },
      inp: this.inpState
        ? {
            value: this.inpState.value,
            rating: this.inpState.rating,
            input_delay_ms: this.inpState.inputDelay,
            processing_ms: this.inpState.processingDuration,
            presentation_ms: this.inpState.presentationDelay,
            interaction_type: this.inpState.interactionType,
          }
        : null,
      resources: {
        count: this.wResCount,
        transfer_size: this.wResTransfer,
        encoded_body_size: this.wResEncoded,
        decoded_body_size: this.wResDecoded,
        duration_max_ms: roundTo(this.wResDurationMax, 2),
      },
      memory:
        this.lastMemory && this.lastMemory.available
          ? { used_mb: this.lastMemory.usedMB, total_mb: this.lastMemory.totalMB, limit_mb: this.lastMemory.limitMB }
          : null,
      measures: this.windowMeasures.map((m) => ({
        name: m.name,
        duration_ms: m.duration,
        started_at_ms: m.startTime,
        route: m.route,
        ok: m.ok,
        meta: { ...m.meta },
      })),
      measures_truncated: this.windowMeasuresTruncated,
      marks_added: this.windowMarkCount,
    }
    if (this.sampled && this.config.detail) {
      payload.long_tasks.samples = this.wLtSamples.map((s) => ({ ...s }))
      payload.loaf.samples = this.wLoafSamples.map((s) => ({
        ...s,
        scripts: { ...s.scripts, longest: s.scripts.longest.map((x) => ({ ...x })) },
      }))
    }
    // 重置窗口增量
    this.wLtCount = 0
    this.wLtTotalMs = 0
    this.wLtMaxMs = 0
    this.wLtSamples = []
    this.wLoafCount = 0
    this.wLoafTotalMs = 0
    this.wLoafMaxMs = 0
    this.wLoafBlockingTotalMs = 0
    this.wLoafBlockingMaxMs = 0
    this.wLoafScriptTotalMs = 0
    this.wLoafSamples = []
    this.wGapCount = 0
    this.wGapTotalMs = 0
    this.wGapMaxMs = 0
    this.wGapSevere = 0
    this.wGapByKind = {}
    this.wGapSamples = []
    this.wResCount = 0
    this.wResTransfer = 0
    this.wResEncoded = 0
    this.wResDecoded = 0
    this.wResDurationMax = 0
    this.windowMeasures = []
    this.windowMeasuresTruncated = 0
    this.windowMarkCount = 0
    this.dirty = false
    this.lastFlushAtMs = end
    return payload
  }
}

// ---------------------------------------------------------------------------
// legacy 卡顿日志（沿用旧字段 kind/gap_ms/route/...；只追加 schema，不破坏旧读取方）
// ---------------------------------------------------------------------------

export interface LegacyJankEnv {
  kind: 'frame-gap' | 'timer-late' | 'fullscreen'
  gapMs: number
  hiddenMs: number
  focus: boolean
  route: string
  vis: string
  fullscreen: boolean
  viewport: string
  dpr: number
  nodes: number
  at?: string
  extra?: unknown
}

export function buildLegacyJankPayload(env: LegacyJankEnv): Record<string, PerfPrimitive | PerfMeta | string[]> {
  const payload: Record<string, PerfPrimitive | PerfMeta | string[]> = {
    schema: LEGACY_JANK_SCHEMA,
    kind: env.kind,
    gap_ms: Math.round(Math.max(0, finiteOr(env.gapMs, 0))),
    hidden_ms: Math.round(Math.max(0, finiteOr(env.hiddenMs, 0))),
    focus: !!env.focus,
    route: sanitizePathname(env.route),
    vis: safeString(env.vis, 16) || 'unknown',
    fullscreen: !!env.fullscreen,
    viewport: safeString(env.viewport, 24),
    dpr: finiteOr(env.dpr, 1),
    nodes: Math.max(0, Math.round(finiteOr(env.nodes, 0))),
    at: env.at ?? new Date().toISOString(),
    probe: 'jankwatch-v2',
  }
  const extra = sanitizeMeta(env.extra)
  for (const [key, value] of Object.entries(extra)) {
    if (!(key in payload)) payload[key] = value
  }
  return payload
}
