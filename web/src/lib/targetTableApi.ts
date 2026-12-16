/**
 * 目标 Doris 表选择器的 API 适配层（无 Vue 依赖，可独立单测）。
 *
 * 职责：
 * - 统一「列表分页」与「精确存在性」两类请求的 fetcher 形状，默认委托给 jobsApi.tablesPaged；
 * - 对服务端 { total, items } 做运行时校验，避免把不可信结构直接渲染进列表；
 * - 精确存在性查询：q=精确表名，每页 50 条、最多 4 页，逐页判断命中/缺失/候选过多；
 * - 把未知异常转成与旧实现一致的可读文案。
 */
import type { TableInfo, TablePage } from '../api'
import { TARGET_PAGE_SIZE, tablesPaged } from './jobsApi'

/** 目标表列表每页条数（服务端分页，与后端 limit 契约一致）。 */
export const TARGET_LIST_PAGE_SIZE = TARGET_PAGE_SIZE
/** 精确存在性查询每页条数。 */
export const TARGET_EXACT_PAGE_SIZE = 50
/** 精确存在性查询最多翻页数（4 × 50 = 200 条同名候选上限）。 */
export const TARGET_EXACT_MAX_PAGES = 4

/** 目标表 picker 对外部请求函数的统一注入点（单测用 fake fetcher 替换）。 */
export type TargetTablesFetcher = (
  connId: number,
  db: string,
  query: string,
  offset: number,
  limit: number,
) => Promise<TablePage>

/** 默认适配器：直接复用 jobsApi.tablesPaged（连接 / schema / q / offset / limit 原样透传）。 */
export const targetTablesFetcher: TargetTablesFetcher = (connId, db, query, offset, limit) =>
  tablesPaged(connId, db, query, offset, limit)

/** 与旧实现一致：从任意异常中提取可读文案（Error / string / { message } / 其它）。 */
export function targetTableErrorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || '未知错误'
  if (typeof e === 'string') return e
  if (e && typeof e === 'object' && 'message' in e) {
    const message = (e as { message?: unknown }).message
    return message == null ? '' : String(message)
  }
  return String(e ?? '未知错误')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toReportedTotal(value: unknown): number {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
}

export interface NormalizedTablePage {
  rows: TableInfo[]
  reported: number
}

/**
 * 运行时校验服务端分页响应：只保留有合法 name 的表对象，total 缺失/非法时按 0 处理。
 * 与旧实现的差异仅是更保守：字段类型不对的条目会被丢弃，而不是带着坏值进模板。
 */
export function normalizeTablePage(raw: unknown): NormalizedTablePage {
  const page: Record<string, unknown> = isRecord(raw) ? raw : {}
  const rawItems: unknown[] = Array.isArray(page.items) ? page.items : []
  const rows: TableInfo[] = []
  for (const item of rawItems) {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name) continue
    const row: TableInfo = {
      schema: typeof item.schema === 'string' ? item.schema : '',
      name: item.name,
      kind: typeof item.kind === 'string' ? item.kind : '',
    }
    if (typeof item.rows === 'number' && Number.isFinite(item.rows)) row.rows = item.rows
    if (typeof item.comment === 'string') row.comment = item.comment
    rows.push(row)
  }
  return { rows, reported: toReportedTotal(page.total) }
}

export type TargetTableExactState = 'none' | 'checking' | 'found' | 'missing' | 'unknown'

export type ExactLookupResult =
  | { kind: 'stale' }
  | { kind: 'found'; reported: number }
  | { kind: 'missing'; reported: number }
  | { kind: 'unknown'; reported: number; reason: string }

export interface ExactLookupOptions {
  fetcher: TargetTablesFetcher
  connId: number
  db: string
  /** 精确表名（调用方已 trim）。 */
  name: string
  /** 每次请求前后调用；返回 false 表示结果已过期，必须立即丢弃且不再发后续页请求。 */
  isCurrent: () => boolean
}

/**
 * 用 `q=精确表名` 分页确认存在性，绝不依赖当前列表已加载的数据。
 *
 * - 命中（忽略大小写）→ found；
 * - 翻完已知总数或遇到不足一页 → missing；
 * - 4 页（200 条）后仍没翻完 → unknown（同名候选过多）；
 * - 请求抛错由调用方捕获并转为 unknown；
 * - `isCurrent()` 变 false（seq 作废 / 连接、库、当前值变化 / 卸载）→ stale，调用方必须忽略。
 */
export async function lookupExactTable(options: ExactLookupOptions): Promise<ExactLookupResult> {
  const wanted = options.name.toLowerCase()
  let offset = 0
  let seen = 0
  let reported = 0
  for (let page = 0; page < TARGET_EXACT_MAX_PAGES; page++) {
    if (!options.isCurrent()) return { kind: 'stale' }
    const raw = await options.fetcher(options.connId, options.db, options.name, offset, TARGET_EXACT_PAGE_SIZE)
    if (!options.isCurrent()) return { kind: 'stale' }
    const { rows, reported: pageTotal } = normalizeTablePage(raw)
    reported = pageTotal
    if (rows.some((it) => it.name.toLowerCase() === wanted)) return { kind: 'found', reported }
    offset += rows.length
    seen += rows.length
    if (rows.length < TARGET_EXACT_PAGE_SIZE || seen >= reported) break
  }
  if (seen >= reported || reported === 0) return { kind: 'missing', reported }
  return {
    kind: 'unknown',
    reported,
    reason: `同名候选过多（共 ${reported} 条），无法确认精确表名`,
  }
}
