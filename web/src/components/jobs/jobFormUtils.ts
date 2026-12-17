// JobForm 各职责 composable 共用的小型纯工具（不持有状态，不依赖组件实例）。
import type { JobTableDraft } from '../../lib/jobs'

/** 把接口/Error/字符串错误统一成可展示文本（与拆分前 errMsg 完全一致）。 */
export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message || '未知错误'
  if (typeof e === 'string') return e
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message?: unknown }).message ?? '')
  return String(e ?? '未知错误')
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** 表在“已选”列表里的稳定 key：schema.table。 */
export function tKey(t: { source_schema: string; source_table: string }): string {
  return `${t.source_schema}.${t.source_table}`
}

/** 字段映射缓存 key：源连接 + schema + 表名。 */
export function mapKeyFor(sourceConnId: number, t: JobTableDraft): string {
  return `${sourceConnId}|${t.source_schema}|${t.source_table}`
}
