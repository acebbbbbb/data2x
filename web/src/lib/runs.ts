/**
 * 「运行与历史」页的纯逻辑：时间格式化、状态映射、筛选/分组，以及
 * 「按天回退」的历史分页游标。
 *
 * 为什么需要分页游标：后端 `/api/runs/all` 只接受 from/to/kind/limit
 * （from/to 精确到天，limit ≤ 1000），**没有 offset / cursor / 总数**；
 * 而旧页面固定一次性取 300 条，超过 300 条或更早的记录根本点不到。
 *
 * 见 `pullHistoryPage`：每类每次最多取 HIST_PAGE 条；满页时说明窗口里可能还有，
 * 于是把最旧那一天整天（最多 HIST_DAY_CAP 条）补全，再把游标推到前一天，
 * 和已加载的记录按 `historyKey` 去重合并。这样：
 * - 不会像「把 limit 调大」那样在某个阈值后静默截断；
 * - 同一天内 ≤ HIST_DAY_CAP 条时不会漏；
 * - 某天单类超过 HIST_DAY_CAP 条时确实翻不到更早的 —— 返回 capped 让界面明说。
 *
 * 另：后端 `kind=all` 只合并 table + view，**不含 chain**（`runs.rs` 里 chain 只在
 * `kind == "chain"` 时查询）。所以「全部」由前端并发查三类再合并，见 `histSourceKinds`。
 */
import { fmtDur, fmtInt } from './format'
import type { HistoryItem } from '../api'
import { mergePage, type PageRequest, type PageResponse } from './listPagination'

export type HistKind = 'all' | 'table' | 'view' | 'chain'
export type HistSourceKind = HistoryItem['kind']
export type HistStatusFilter = 'all' | 'ok' | 'fail' | 'running' | 'stopped'

export const HIST_KINDS: readonly HistKind[] = ['all', 'table', 'view', 'chain']

/** 「全部」要查的三类源（后端 kind=all 不含 chain，不能让「全部」名不副实） */
export function histSourceKinds(kind: HistKind): HistSourceKind[] {
  return kind === 'all' ? ['table', 'view', 'chain'] : [kind]
}

/** 每类每批拉取的条数（后端单次上限 1000；分页靠游标不是靠把 limit 调大） */
export const HIST_PAGE = 100
/** 后端 `/api/runs/all` 对 limit 的硬上限（clamp(1, 1000)） */
export const HIST_DAY_CAP = 1000

export const KIND_LABEL: Record<HistKind, string> = {
  all: '全部',
  table: '表同步',
  view: '视图同步',
  chain: '变更队列',
}
export const KIND_SHORT: Record<HistSourceKind, string> = {
  table: '表',
  view: '视图',
  chain: '队列',
}
/** 只用 AppIcon 支持的 name：runs / mv / lineage */
export const KIND_ICON: Record<HistSourceKind, 'runs' | 'mv' | 'lineage'> = {
  table: 'runs',
  view: 'mv',
  chain: 'lineage',
}

export const HIST_STATUS_FILTERS: readonly { value: HistStatusFilter; label: string }[] = [
  { value: 'all', label: '全部状态' },
  { value: 'ok', label: '成功' },
  { value: 'fail', label: '失败' },
  { value: 'running', label: '运行中' },
  { value: 'stopped', label: '已停止' },
]

export function kindLabel(k: HistKind | HistSourceKind): string {
  return k === 'all' ? '全部类型' : KIND_LABEL[k]
}

export function errText(e: unknown, fallback = '请求失败，请稍后重试'): string {
  if (e instanceof Error) return e.message || fallback
  if (typeof e === 'string') return e.trim() || fallback
  if (e && typeof e === 'object' && 'message' in (e as Record<string, unknown>)) {
    const m = String((e as { message?: unknown }).message ?? '').trim()
    if (m) return m
  }
  return fallback
}

/* ------------------------------ 日期 / 时间 ------------------------------ */

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地自然日 YYYY-MM-DD（与后端 chrono::Local::now 一致） */
export function isoDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function isDay(s: unknown): s is string {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))
}

/** 按自然日加减（用 UTC 正午计算，避开夏令时/时区偏移导致少一天） */
export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number)
  if (!y || !m || !d) return day
  const t = new Date(Date.UTC(y, m - 1, d, 12) + delta * 86400000)
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`
}

/** 从 started_at 字符串取本地自然日（后端存的是本地时间文本，不要用 new Date 转时区） */
export function dayOf(s?: string | null): string {
  const t = (s || '').replace('T', ' ').trim()
  return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : ''
}

/** 原样展示后端时间文本：去掉 T、毫秒与时区尾巴 → `YYYY-MM-DD HH:mm:ss` */
export function histTime(s?: string | null): string {
  if (!s) return '—'
  return s.replace('T', ' ').replace(/\.\d+/, '').replace(/([+-]\d\d:\d\d|Z)$/, '')
}

/** `MM-DD HH:mm`（行内第二行用，缩短宽度） */
export function histClock(s?: string | null): string {
  const t = histTime(s)
  return t.length >= 16 ? t.slice(5, 16) : t
}

/** `HH:mm` */
export function histTimeOnly(s?: string | null): string {
  const t = histTime(s)
  return t.length >= 16 ? t.slice(11, 16) : t
}

/* --------------------------------- 状态 --------------------------------- */

const CN_STATUS: Record<string, string> = {
  SUCCESS: '成功',
  SUCCEEDED: '成功',
  FAILED: '失败',
  RUNNING: '运行中',
  PENDING: '排队中',
  STOPPED: '已停止',
  PARTIAL: '部分成功',
  SKIPPED: '已跳过',
}

/**
 * 历史记录的 pill 文案。
 * 与 `api.ts` 的 `statusPill` 配色一致，但历史数据里视图源的状态是 `SUCCESS`
 * （不是表同步的 `SUCCEEDED`），还有 `PARTIAL / PENDING`，统一在这里补齐中文。
 */
export function histStatus(h: { status?: string | null }): { cls: string; text: string } {
  const s = String(h.status || '')
  const cls =
    s === 'SUCCESS' || s === 'SUCCEEDED' ? 'ok'
      : s === 'FAILED' ? 'err'
        : s === 'RUNNING' || s === 'PENDING' ? 'run'
          : s === 'STOPPED' || s === 'PARTIAL' ? 'warn'
            : s === 'SKIPPED' ? 'idle'
              : 'idle'
  return { cls, text: CN_STATUS[s] || s || '未知' }
}

export function triggerLabel(t?: string | null): string {
  if (t === 'cron') return '定时'
  if (t === 'retry') return '重跑'
  if (!t) return '—'
  return '手动'
}

/* ------------------------------- 耗时 / 说明 ------------------------------- */

/** 秒数 → 紧凑时长（5s / 2m32s / 1h5m）；未知返回 -1 */
export function histDurSec(h: Pick<HistoryItem, 'kind' | 'ms' | 'started_at' | 'finished_at'>): number {
  // 视图同步的 Doris 任务没有可靠的起止差，以 DurationMs 为准
  if (h.kind === 'view' && h.ms != null && Number(h.ms) > 0) return Math.round(Number(h.ms) / 1000)
  if (!h.finished_at || !h.started_at) return -1
  const a = Date.parse(String(h.started_at).replace(' ', 'T'))
  const b = Date.parse(String(h.finished_at).replace(' ', 'T'))
  if (isNaN(a) || isNaN(b) || b < a) return -1
  return Math.round((b - a) / 1000)
}

export function durText(sec: number): string {
  return sec < 0 ? '—' : fmtDur(sec)
}

/** 长耗时给一句人话解释，鼠标悬停 / 读屏 title 可见 */
export function durTitle(sec: number): string {
  if (sec < 0) return '耗时未知（这条记录没有结束时间）'
  if (sec < 60) return sec + ' 秒'
  const m = Math.floor(sec / 60)
  if (m < 60) return m + ' 分 ' + (sec % 60) + ' 秒'
  return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分'
}

export function histDur(h: HistoryItem): string {
  return durText(histDurSec(h))
}

/** 每条记录的关键说明：表同步看成功表数/报错，队列看单据数与水位，视图只有耗时与状态 */
export function histWhat(h: HistoryItem): string {
  if (h.kind === 'chain') {
    const n = `${fmtInt(h.total || 0)} 单`
    return h.window ? `${n} · ${h.window}` : n
  }
  if (h.kind === 'table') {
    if (h.status === 'FAILED' && h.message) return h.message
    if (h.total) return `${fmtInt(h.ok || 0)}/${fmtInt(h.total)} 表成功`
  }
  return ''
}

/* ------------------------------- 去重 / 合并 ------------------------------- */

/**
 * 去重键。视图源的 TaskId 解析失败时后端会给 0，多条记录的 id 可能相同，
 * 所以把 kind / started_at / name 一起带上，避免把不同记录误合并。
 */
export function historyKey(h: HistoryItem): string {
  return `${h.kind}|${h.id ?? 0}|${h.started_at || ''}|${h.name || ''}`
}

function sortStamp(s?: string | null): string {
  return (s || '').replace('T', ' ').slice(0, 19)
}

export function sortHistory(items: HistoryItem[]): HistoryItem[] {
  return [...items].sort((a, b) => {
    const ta = sortStamp(a.started_at)
    const tb = sortStamp(b.started_at)
    if (ta !== tb) return ta < tb ? 1 : -1
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1
    return (b.id || 0) - (a.id || 0)
  })
}

export function mergeHistory(...lists: HistoryItem[][]): HistoryItem[] {
  const m = new Map<string, HistoryItem>()
  for (const list of lists) {
    for (const h of list) {
      const k = historyKey(h)
      if (!m.has(k)) m.set(k, h)
    }
  }
  return sortHistory([...m.values()])
}

/* --------------------------------- 筛选 --------------------------------- */

function statusMatches(h: HistoryItem, f: HistStatusFilter): boolean {
  if (f === 'all') return true
  const s = String(h.status || '')
  if (f === 'ok') return s === 'SUCCESS' || s === 'SUCCEEDED'
  if (f === 'fail') return s === 'FAILED'
  if (f === 'running') return s === 'RUNNING' || s === 'PENDING'
  return s === 'STOPPED'
}

/**
 * 状态 + 关键字筛选。**只作用于已加载到浏览器的记录**：
 * 后端 `/api/runs/all` 没有 status / q 参数，所以别处说「全部」时不能拿这个结果当全量。
 */
export function filterHistory(items: HistoryItem[], keyword: string, status: HistStatusFilter): HistoryItem[] {
  const q = (keyword || '').trim().toLowerCase()
  const needQ = q.length > 0
  return items.filter(h => {
    if (!statusMatches(h, status)) return false
    if (!needQ) return true
    const hay = [h.name, h.job_name, h.message, h.window, String(h.id ?? '')]
      .filter(v => v !== null && v !== undefined)
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })
}

export interface HistGroup {
  key: string
  /** 组头：今天 · 12-16 / 昨天 · 12-15 / 2026-12-10 */
  label: string
  day: string
  items: HistoryItem[]
}

/** 按自然日分组（记录已按 started_at 倒序，所以组也是倒序的） */
export function groupHistory(items: HistoryItem[], now: Date = new Date()): HistGroup[] {
  const today = isoDay(now)
  const yest = shiftDay(today, -1)
  const out: HistGroup[] = []
  let cur: HistGroup | null = null
  for (const h of items) {
    const d = dayOf(h.started_at) || '未知日期'
    if (!cur || cur.day !== d) {
      const label: string = d === today ? `今天 · ${d.slice(5)}` : d === yest ? `昨天 · ${d.slice(5)}` : d
      cur = { key: d, label, day: d, items: [] }
      out.push(cur)
    }
    cur.items.push(h)
  }
  return out
}

/* ------------------------- 按天回退的分页游标（API 缺口兜底） ------------------------- */

export interface HistStream {
  kind: HistSourceKind
  /** 下一次请求的闭区间上界（YYYY-MM-DD）；游标只往前（更早）走 */
  to: string
  done: boolean
  /** 撞到单日上限（HIST_DAY_CAP）的日子：那天的更早记录拿不到，界面必须说明 */
  capped: string[]
}

export type HistFetcher = (
  from: string,
  to: string,
  kind: HistSourceKind,
  limit: number,
) => Promise<HistoryItem[]>

export interface HistPageResult {
  items: HistoryItem[]
  streams: HistStream[]
  capped: string[]
}

export function initialStreams(from: string, to: string, kind: HistKind): HistStream[] {
  return histSourceKinds(kind).map(k => ({ kind: k, to, done: false, capped: [] }))
}

async function pullStream(
  s: HistStream,
  from: string,
  fetch: HistFetcher,
): Promise<{ items: HistoryItem[]; stream: HistStream }> {
  if (s.done) return { items: [], stream: s }
  const capped = new Set(s.capped)
  const finish = (items: HistoryItem[], extra: Partial<HistStream> = {}) => ({
    items,
    stream: { ...s, done: true, capped: [...capped], ...extra },
  })

  // 只剩一天了：直接按单日上限取，省掉「先取一页再补整天」的重复请求
  if (s.to <= from) {
    const items = await fetch(from, from, s.kind, HIST_DAY_CAP)
    if (items.length >= HIST_DAY_CAP) capped.add(from)
    return finish(items)
  }

  const page = await fetch(from, s.to, s.kind, HIST_PAGE)
  if (page.length < HIST_PAGE) {
    // 窗口内不足一页 → 后端已把 [from, to] 里该源的全部记录返回，没有更早的了
    return finish(page)
  }

  // 满页：窗口里可能还有。最旧那一天可能被 LIMIT 截断 —— 先用单日上限把它补全，
  // 再把游标推到它的前一天。这样既不漏（≤ 1000/天），也不重复（按 historyKey 去重）。
  const days = page.map(h => dayOf(h.started_at)).filter(Boolean).sort()
  const oldest = days[0] || ''
  if (!oldest || oldest < from || oldest > s.to) {
    // 数据时间不在请求窗口内（异常数据）：无法安全往回推，保守地到此为止
    return finish(page)
  }
  const whole = await fetch(oldest, oldest, s.kind, HIST_DAY_CAP)
  if (whole.length >= HIST_DAY_CAP) capped.add(oldest)
  const nextTo = shiftDay(oldest, -1)
  return {
    items: mergeHistory(page, whole),
    stream: { ...s, to: nextTo, done: nextTo < from, capped: [...capped] },
  }
}

/**
 * 拉一批「更早」的记录：对每个还没到底的源各取一批（并发），再合并、去重、倒序。
 * 不会修改传入的 streams；调用方拿返回的新游标替换（失败时旧游标保持不动，直接重试即可）。
 */
export async function pullHistoryPage(
  streams: HistStream[],
  from: string,
  fetch: HistFetcher,
): Promise<HistPageResult> {
  const active = streams.filter(s => !s.done)
  const results = await Promise.all(active.map(s => pullStream(s, from, fetch)))
  const nextByKind = new Map<HistSourceKind, HistStream>()
  for (const s of streams) nextByKind.set(s.kind, s)
  for (const r of results) nextByKind.set(r.stream.kind, r.stream)
  const next = streams.map(s => nextByKind.get(s.kind) || s)
  const capped = [...new Set(next.flatMap(s => s.capped))].sort()
  return { items: mergeHistory(...results.map(r => r.items)), streams: next, capped }
}

/* ---------------------- 新 cursor 模式：/api/runs/all 游标请求 ---------------------- */

/** cursor 模式每批条数：沿用旧的 HIST_PAGE=100（契约上限 200，默认 50；100≤200 合法）。 */
export const HIST_CURSOR_PAGE = HIST_PAGE

/** 当前视图的完整查询条件（游标绑定这些条件；翻页时不能中途改变）。 */
export interface HistQuery {
  kind: HistKind
  from: string
  to: string
  status: HistStatusFilter
  keyword: string
}

export function histQueryOf(
  kind: HistKind,
  from: string,
  to: string,
  status: HistStatusFilter = 'all',
  keyword = '',
): HistQuery {
  return { kind, from, to, status, keyword: keyword.trim() }
}

/**
 * 构造 `/api/runs/all` 新 cursor 模式请求参数。
 * from/to 原样传递（服务器本地自然日），不做 Date.toISOString 之类的 UTC 换算；
 * 旧模式专属的 `since` / `latest` 不会出现在这里（新契约传即 400）。
 */
export function histCursorRequest(
  query: HistQuery,
  cursor: string | null = null,
  limit: number = HIST_CURSOR_PAGE,
): PageRequest {
  const params: PageRequest = {
    endpoint: 'runs-all',
    limit: limit > 0 ? limit : HIST_CURSOR_PAGE,
    from: query.from,
    to: query.to,
    kind: query.kind,
    status: query.status,
  }
  if (query.keyword) params.keyword = query.keyword
  if (cursor) params.cursor = cursor
  return params
}

export interface CursorMergeResult {
  items: HistoryItem[]
  added: number
  duplicates: number
}

/**
 * 把 cursor 下一页合并进已有列表：按 historyKey 去重、保持已有顺序（服务端已按
 * started_at DESC 排好，不在本地重排，避免破坏服务端游标顺序）。
 */
export function mergeHistoryCursorPage(
  existing: readonly HistoryItem[],
  page: PageResponse<HistoryItem>,
): CursorMergeResult {
  const items = mergePage(existing, page, { keyOf: historyKey })
  const added = items.length - existing.length
  return { items, added, duplicates: page.items.length - added }
}
