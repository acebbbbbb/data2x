/**
 * Round4 RUNS-01：同步历史行的预计算视图模型 + 虚拟列表扁平 entry 构建。
 *
 * 目的：
 * - 只读历史数据（shallowRef）渲染时不再每条/每帧重复调用 histStatus/histClock/histDur/histWhat/format；
 * - 用 WeakMap<HistoryItem, BaseRowView> 按原始条目对象缓存（cursor 合并会复用旧 item 引用），
 *   加载更多/滚动/展开不重新格式化旧记录；搜索替换成新数组时也只对返回的新 item 计算一次；
 * - 扁平 entry 序列 = 分组头（group）+ 行（row）+ 展开详情（expanded），全部进入 VirtualListModel 高度计算。
 */
import type { HistoryItem } from '../api'
import {
  KIND_ICON,
  KIND_LABEL,
  KIND_SHORT,
  durText,
  durTitle,
  histClock,
  histDurSec,
  histStatus,
  histTime,
  histWhat,
  historyKey,
  type HistGroup,
} from './runs'
import type { VirtualListEntry } from './virtualList'

export const RUNS_GROUP_ESTIMATE = 33
export const RUNS_ROW_ESTIMATE = 60
export const RUNS_EXPANDED_ESTIMATE = 140

export interface RunsHistoryRowBase {
  key: string
  item: HistoryItem
  kind: HistoryItem['kind']
  kindLabel: string
  kindShort: string
  icon: (typeof KIND_ICON)[HistoryItem['kind']]
  name: string
  statusText: string
  statusCls: string
  clock: string
  startedFull: string
  finishedFull: string
  durationText: string
  durationTitle: string
  what: string
  jobName: string
  windowText: string
  messageText: string
  countsText: string
  day: string
  safeId: string
}

export interface RunsHistoryRowView extends RunsHistoryRowBase {
  /** 0-based ordinal among all loaded rows（用于 aria-posinset / 键盘导航） */
  index: number
  /** 1-based ordinal */
  ordinal: number
  total: number
  ariaLabel: string
}

export interface RunsHistoryGroupEntry {
  key: string
  day: string
  label: string
  count: number
}

export type RunsHistoryVirtualEntry =
  | (VirtualListEntry & { type: 'group'; group: RunsHistoryGroupEntry })
  | (VirtualListEntry & { type: 'row'; row: RunsHistoryRowView })
  | (VirtualListEntry & { type: 'expanded'; row: RunsHistoryRowView })

const baseCache = new WeakMap<HistoryItem, RunsHistoryRowBase>()

function safeIdOf(key: string, item: HistoryItem): string {
  // 稳定、短、仅 [a-z0-9-]；aria-controls/id 用
  const raw = `${item.kind}-${item.id}-${item.started_at || ''}-${item.name || ''}`
  let h = 5381
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) | 0
  return `${item.kind}-${item.id}-${(h >>> 0).toString(36)}`
}

/** 计算/取缓存的单条展示字段（不含 ordinal/total，供任意列表顺序复用）。 */
export function getHistoryRowBase(item: HistoryItem): RunsHistoryRowBase {
  const cached = baseCache.get(item)
  if (cached) return cached
  const key = historyKey(item)
  const st = histStatus(item)
  const durSec = histDurSec(item)
  const kind = item.kind
  const total = Number(item.total || 0)
  const ok = Number(item.ok || 0)
  const failed = Number(item.failed || 0)
  const countsText = kind === 'table'
    ? `${ok}/${total} 表成功 · 失败 ${failed}`
    : kind === 'chain'
      ? `${total} 单`
      : '—'
  const base: RunsHistoryRowBase = {
    key,
    item,
    kind,
    kindLabel: KIND_LABEL[kind] || kind,
    kindShort: KIND_SHORT[kind] || kind,
    icon: KIND_ICON[kind],
    name: item.name || '',
    statusText: st.text,
    statusCls: st.cls,
    clock: histClock(item.started_at),
    startedFull: histTime(item.started_at),
    finishedFull: item.finished_at ? histTime(item.finished_at) : item.status === 'RUNNING' ? '运行中' : '—',
    durationText: durText(durSec),
    durationTitle: durTitle(durSec),
    what: histWhat(item),
    jobName: item.job_name || '',
    windowText: item.window || '',
    messageText: item.message || '',
    countsText,
    day: String(item.started_at || '').slice(0, 10),
    safeId: safeIdOf(key, item),
  }
  baseCache.set(item, base)
  return base
}

/** 把当次加载的扁平行数组转成带 ordinal/total/ariaLabel 的视图（顺序 = 服务端顺序）。 */
export function buildRunsHistoryRows(items: readonly HistoryItem[]): RunsHistoryRowView[] {
  const total = items.length
  const out: RunsHistoryRowView[] = new Array(total)
  for (let i = 0; i < total; i++) {
    const base = getHistoryRowBase(items[i])
    const ordinal = i + 1
    out[i] = {
      ...base,
      index: i,
      ordinal,
      total,
      // 保留旧 aria-label 前缀「查看详情：…」；附 ordinal/total 便于读屏理解虚拟列表位置（不依赖全部 DOM）
      ariaLabel: `查看详情：${base.name || '未命名'}，${KIND_LABEL[base.kind]}，${base.statusText}，${base.clock}（第 ${ordinal}/${total} 条）`,
    }
  }
  return out
}

/** 计算当次 histGroups 的扁平虚拟 entries（group + row + expanded）。 */
export function buildRunsHistoryEntries(
  groups: readonly HistGroup[],
  expandedKey: string | null,
): RunsHistoryVirtualEntry[] {
  const out: RunsHistoryVirtualEntry[] = []
  let ordinalBase = 0
  // 先数总数（只用长度，O(groups)）
  let total = 0
  for (const g of groups) total += g.items.length
  for (const g of groups) {
    const first = g.items[0]
    const day = g.day || (first ? String(first.started_at || '').slice(0, 10) : '')
    out.push({
      key: `g:${g.key}`,
      type: 'group',
      estimatedHeight: RUNS_GROUP_ESTIMATE,
      group: { key: g.key, day, label: g.label, count: g.items.length },
    })
    for (const item of g.items) {
      const base = getHistoryRowBase(item)
      const ordinal = ordinalBase + 1
      const row: RunsHistoryRowView = {
        ...base,
        index: ordinalBase,
        ordinal,
        total,
        ariaLabel: `查看详情：${base.name || '未命名'}，${KIND_LABEL[base.kind]}，${base.statusText}，${base.clock}（第 ${ordinal}/${total} 条）`,
      }
      out.push({ key: row.key, type: 'row', estimatedHeight: RUNS_ROW_ESTIMATE, row })
      if (expandedKey && row.key === expandedKey) {
        out.push({ key: `x:${row.key}`, type: 'expanded', estimatedHeight: RUNS_EXPANDED_ESTIMATE, row })
      }
      ordinalBase += 1
    }
  }
  return out
}

/** 所有已加载行的 historyKey（诊断钩子/测试用；不依赖 DOM）。 */
export function historyKeysOfGroups(groups: readonly HistGroup[]): string[] {
  const out: string[] = []
  for (const g of groups) for (const h of g.items) out.push(historyKey(h))
  return out
}
