/**
 * Round5 RUNS-STICKY-01：Runs 吸顶分组头的预建有序索引 + 二分定位。
 *
 * 背景：Round4 的 `stickyGroup` 每次 scrollTop 变化都从 entries 头部线性扫描所有 group；
 * 本类在 entries 变化时预建 `groupEntryIndices`（升序 entry 下标），滚动时只做 upper-bound 二分。
 *
 * 关键不变量：
 * - 不缓存 offset：每次比较/命中都实时读 `model.offsetAt(entryIndex)`，因此 ResizeObserver 实测高度、
 *   展开行增高、锚点补偿后 offset 永远与 VirtualListModel 一致（不会过期）。
 * - 滚动热路径不访问 rows/entries；只访问 group 下标的 log G 路径 + O(1) offset/height。
 * - 语义与 Round4 相同：取最后一个 offset <= scrollTop 的 group；若 scrollTop 仍在该 group 头自身范围内
 *   （top < offset + height - 1），返回 null（真实分组头就在视口顶部，不叠加 sticky 克隆）；
 *   到下一组 offset 时自动顶替；top<=0 不显示 sticky。
 * - `appendFrom` 用于 entries 前缀追加时增量补 group 下标；插入/排序/reset 调 `rebuild`。
 *
 * 诊断（只读计数，无正文）：lookup 的 comparisons / visitedGroups / offsetReads / entryIndex，
 * 以及累计 lookupCount/totalComparisons/maxComparisons；entriesScanned 恒为 0。
 */
import type { VirtualListModel } from './virtualList'
import type { RunsHistoryVirtualEntry } from './runsHistoryView'

export interface StickyLookupCounters {
  groupCount: number
  /** 二分比较次数（每次比较读 1 次 offset） */
  comparisons: number
  /** 二分触达的 group 数（比较次数 + 1 个候选；无候选时等于比较次数） */
  visitedGroups: number
  /** 实际 model.offsetAt/heightAt 读取次数（比较 offset + 候选 offset/height） */
  offsetReads: number
  /** 命中的 group entry 下标；未命中为 -1 */
  entryIndex: number
  /** 供诊断：上次 lookup 的结果类型 */
  result: 'sticky' | 'none' | 'top-zero' | 'no-groups'
}

export interface StickyLookupResult {
  entryIndex: number
  comparisons: number
  visitedGroups: number
  offsetReads: number
}

export class RunsStickyGroupIndex {
  private groupIndices: number[] = []
  private entryCount = 0
  lookupCount = 0
  totalComparisons = 0
  totalVisitedGroups = 0
  totalOffsetReads = 0
  maxComparisons = 0
  /** 滚动 lookup 扫描 entries 的次数（设计上恒为 0；仅用于证明 O(log G)） */
  entriesScanned = 0
  last: StickyLookupCounters = {
    groupCount: 0,
    comparisons: 0,
    visitedGroups: 0,
    offsetReads: 0,
    entryIndex: -1,
    result: 'no-groups',
  }

  get groupCount(): number {
    return this.groupIndices.length
  }

  /** 诊断/测试用只读副本（不参与 scroll 热路径）。 */
  getGroupEntryIndices(): number[] {
    return this.groupIndices.slice()
  }

  /** entries 变化（非 prefix append 或全量重建）时调用；仅扫描 group entry。 */
  rebuild(entries: readonly RunsHistoryVirtualEntry[]): void {
    this.groupIndices = []
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].type === 'group') this.groupIndices.push(i)
    }
    this.entryCount = entries.length
  }

  /**
   * 仅当 entries 为旧 entries 的前缀追加（fromEntryIndex === 旧长度）时调用：
   * 只扫描新增区间，保留旧 group 下标（append 不会改变旧前缀下标）。
   */
  appendFrom(entries: readonly RunsHistoryVirtualEntry[], fromEntryIndex: number): void {
    if (fromEntryIndex < 0 || fromEntryIndex > this.entryCount || fromEntryIndex > entries.length) {
      this.rebuild(entries)
      return
    }
    for (let i = fromEntryIndex; i < entries.length; i++) {
      if (entries[i].type === 'group') this.groupIndices.push(i)
    }
    this.entryCount = entries.length
  }

  clear(): void {
    this.groupIndices = []
    this.entryCount = 0
  }

  resetStats(): void {
    this.lookupCount = 0
    this.totalComparisons = 0
    this.totalVisitedGroups = 0
    this.totalOffsetReads = 0
    this.maxComparisons = 0
    this.entriesScanned = 0
    this.last = { groupCount: this.groupIndices.length, comparisons: 0, visitedGroups: 0, offsetReads: 0, entryIndex: -1, result: this.groupIndices.length ? 'none' : 'no-groups' }
  }

  /**
   * 返回当前应显示 sticky 克隆的 group entry 下标（null = 不显示）。
   * 复杂度 O(log G) 次 offset 读取；不遍历 rows/entries。
   */
  lookup(model: VirtualListModel, scrollTop: number): StickyLookupResult | null {
    this.lookupCount += 1
    const g = this.groupIndices.length
    const top = Number.isFinite(scrollTop) ? scrollTop : 0
    if (top <= 0) {
      this.finish({ groupCount: g, comparisons: 0, visitedGroups: 0, offsetReads: 0, entryIndex: -1, result: g ? 'top-zero' : 'no-groups' })
      return null
    }
    if (g === 0) {
      this.finish({ groupCount: 0, comparisons: 0, visitedGroups: 0, offsetReads: 0, entryIndex: -1, result: 'no-groups' })
      return null
    }
    // upper-bound：最后一个 offsetAt(group) <= top 的 group
    let lo = 0
    let hi = g - 1
    let ans = -1
    let comparisons = 0
    while (lo <= hi) {
      comparisons += 1
      const mid = (lo + hi) >> 1
      const off = model.offsetAt(this.groupIndices[mid])
      if (off <= top) {
        ans = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (ans < 0) {
      this.finish({ groupCount: g, comparisons, visitedGroups: comparisons, offsetReads: comparisons, entryIndex: -1, result: 'none' })
      return null
    }
    const entryIndex = this.groupIndices[ans]
    const off = model.offsetAt(entryIndex)
    const h = model.heightAt(entryIndex)
    const offsetReads = comparisons + 2
    const visitedGroups = comparisons + 1
    // 真实 group 头仍在视口顶部（自身高度范围内）时不显示 sticky 克隆，避免双层
    if (top < off + h - 1) {
      this.finish({ groupCount: g, comparisons, visitedGroups, offsetReads, entryIndex, result: 'none' })
      return null
    }
    this.finish({ groupCount: g, comparisons, visitedGroups, offsetReads, entryIndex, result: 'sticky' })
    return { entryIndex, comparisons, visitedGroups, offsetReads }
  }

  private finish(c: StickyLookupCounters): void {
    this.last = c
    this.totalComparisons += c.comparisons
    this.totalVisitedGroups += c.visitedGroups
    this.totalOffsetReads += c.offsetReads
    if (c.comparisons > this.maxComparisons) this.maxComparisons = c.comparisons
    // entriesScanned 保持 0：lookup 不接触 entries
  }
}
