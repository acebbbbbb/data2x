/**
 * 目标 Doris 表列表的纯状态函数（无 Vue / DOM 依赖，可独立单测）。
 *
 * 分页与去重规则与原 TargetTablePicker 完全一致：
 * - 第一页（reset）：按表名小写去重，total 取 max(服务端 total, 实际条数)，
 *   exhausted = 本页不足 pageSize 或已覆盖 total；
 * - 追加页：与已加载列表去重（同一页内重复项也只保留一条），
 *   exhausted = 本页不足 pageSize / 没有新增 / 已覆盖 total；
 * - 加载更多始终以「当前已加载条数」作为 offset。
 */
import type { TableInfo } from '../api'

export interface TargetListSnapshot {
  items: TableInfo[]
  total: number
  exhausted: boolean
  loadedQuery: string
  loadedOnce: boolean
}

export interface TargetListPage {
  rows: readonly TableInfo[]
  reported: number
}

export interface TargetListPageOptions {
  reset: boolean
  query: string
  pageSize: number
}

export type TargetListState = 'idle' | 'loading' | 'error' | 'loaded'

export function emptyTargetList(): TargetListSnapshot {
  return { items: [], total: 0, exhausted: false, loadedQuery: '', loadedOnce: false }
}

/** 表名比较键：与旧实现一致，仅忽略大小写（不 trim）。 */
export function tableNameKey(name: unknown): string {
  return typeof name === 'string' ? name.toLowerCase() : ''
}

/** 当前目标表是否等于列表中的某一行（忽略大小写，modelValue 先 trim）。 */
export function isSelectedTable(modelValue: string, name: string): boolean {
  const wanted = (modelValue || '').trim().toLowerCase()
  return !!wanted && tableNameKey(name) === wanted
}

/** 第一页去重：跳过空名与同名（忽略大小写）条目，保留首次出现的顺序。 */
export function dedupeTableRows(rows: readonly TableInfo[]): TableInfo[] {
  const seen = new Set<string>()
  const fresh: TableInfo[] = []
  for (const row of rows) {
    const key = tableNameKey(row?.name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    fresh.push(row)
  }
  return fresh
}

/** 把一页服务端结果合并进列表快照（纯函数，不修改入参）。 */
export function applyTargetListPage(
  prev: TargetListSnapshot,
  page: TargetListPage,
  options: TargetListPageOptions,
): TargetListSnapshot {
  const reported = Number.isFinite(page.reported) ? Math.max(0, Math.trunc(page.reported)) : 0
  if (options.reset) {
    const fresh = dedupeTableRows(page.rows)
    return {
      items: fresh,
      total: Math.max(reported, fresh.length),
      exhausted: page.rows.length < options.pageSize || fresh.length >= reported,
      loadedQuery: options.query,
      loadedOnce: true,
    }
  }
  const seen = new Set(prev.items.map((row) => tableNameKey(row.name)))
  const fresh: TableInfo[] = []
  for (const row of page.rows) {
    const key = tableNameKey(row.name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    fresh.push(row)
  }
  const items = [...prev.items, ...fresh]
  return {
    items,
    total: Math.max(reported, items.length),
    exhausted: page.rows.length < options.pageSize || fresh.length === 0 || items.length >= reported,
    loadedQuery: prev.loadedQuery,
    loadedOnce: prev.loadedOnce,
  }
}

/** 列表状态：没选连接/库 = idle；任一加载中 = loading；首屏失败 = error；否则 loaded。 */
export function targetListState(
  ready: boolean,
  loading: boolean,
  loadingMore: boolean,
  loadErr: string,
): TargetListState {
  if (!ready) return 'idle'
  if (loading || loadingMore) return 'loading'
  if (loadErr) return 'error'
  return 'loaded'
}

/** 是否还能加载更多：首屏/加载更多失败或未就绪加载中时都不显示按钮。 */
export function hasMoreTargets(
  snapshot: TargetListSnapshot,
  loading: boolean,
  loadingMore: boolean,
  loadErr: string,
): boolean {
  return !loading && !loadingMore && !loadErr && !snapshot.exhausted && snapshot.items.length < snapshot.total
}

export interface TargetListCountInput {
  ready: boolean
  loading: boolean
  loadErr: string
  listQuery: string
  loaded: number
  total: number
  hasMore: boolean
  pageSize: number
}

/** 列表底部计数文案（保留旧的每一条分支与措辞）。 */
export function targetListCountText(input: TargetListCountInput): string {
  if (!input.ready) return '先选择目标连接与目标库'
  if (input.loading) return '正在读取目标表…'
  if (input.loadErr) return ''
  const suffix = input.hasMore ? `（每页 ${input.pageSize} 条，服务端分页）` : '（已全部加载）'
  if (input.listQuery) {
    if (!input.total) return `搜索「${input.listQuery}」没有命中`
    return `搜索「${input.listQuery}」命中 ${input.total} 张 · 已加载 ${input.loaded} 张${suffix}`
  }
  if (!input.total) return '共 0 张'
  return `共 ${input.total} 张 · 已加载 ${input.loaded} 张${suffix}`
}
