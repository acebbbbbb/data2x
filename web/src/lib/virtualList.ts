/**
 * Round4 RUNS-01 虚拟列表几何内核（纯 TS、无 DOM 依赖，可单测）。
 *
 * 设计要点：
 * - 变高列表：每个 entry 有 estimatedHeight；实际高度通过 ResizeObserver 测量后写入 measured 缓存（按 key 复用）。
 * - offsets/prefix sums 每次变更 O(n) 重建；range 使用二分 O(log n)；只有可视区 ±overscanPx 的 entry 会被渲染。
 * - 测量到上方（视口锚点之前）的 entry 高度变化时，调用方可用 offsetAt(anchor) 的前后差补偿 scrollTop，
 *   避免动态行高/展开行造成可视内容跳动。
 * - 测量缓存按 key 保留：加载更多/重新渲染/滚出再滚回不丢已测高度；展开行 key 不同于行 key（x: vs r:）。
 * - 展开行/分组行/普通行都只是 entry，统一纳入高度与范围计算。
 */
export interface VirtualListEntry {
  key: string
  type: string
  estimatedHeight?: number
}

export interface VirtualRange {
  /** 首个渲染 entry（含 overscan） */
  start: number
  /** 末个渲染 entry 的下一个（exclusive） */
  end: number
}

export class VirtualListModel {
  private keys: string[] = []
  private types: string[] = []
  private estimates: number[] = []
  private heights: number[] = []
  private offsets: number[] = [0]
  private total = 0
  private keyIndex = new Map<string, number>()
  private measured = new Map<string, number>()

  /** 设置 entries；保留相同 key 的已测高度；返回是否长度/顺序有变化（true 表示需要重算渲染范围）。 */
  setEntries(entries: readonly VirtualListEntry[], defaultEstimate = 56): boolean {
    const prevKeys = this.keys
    let same = prevKeys.length === entries.length
    if (same) {
      for (let i = 0; i < entries.length; i++) {
        if (prevKeys[i] !== entries[i].key) {
          same = false
          break
        }
      }
    }
    if (same) {
      // key 序列未变：只更新估计值类型（已测高度仍优先）
      for (let i = 0; i < entries.length; i++) {
        this.types[i] = entries[i].type
        this.estimates[i] = entries[i].estimatedHeight ?? defaultEstimate
      }
      return false
    }
    this.keys = entries.map((e) => e.key)
    this.types = entries.map((e) => e.type)
    this.estimates = entries.map((e) => e.estimatedHeight ?? defaultEstimate)
    this.keyIndex = new Map()
    for (let i = 0; i < this.keys.length; i++) this.keyIndex.set(this.keys[i], i)
    this.heights = this.keys.map((k, i) => {
      const m = this.measured.get(k)
      return typeof m === 'number' && m > 0 ? m : this.estimates[i]
    })
    this.rebuildOffsets(0)
    return true
  }

  /** 清空 measured 缓存（仅测试/硬重置用；正常加载更多不应清）。 */
  clearMeasured(): void {
    this.measured.clear()
  }

  get count(): number {
    return this.keys.length
  }

  get totalHeight(): number {
    return this.total
  }

  keyAt(index: number): string | null {
    return index >= 0 && index < this.keys.length ? this.keys[index] : null
  }

  typeAt(index: number): string | null {
    return index >= 0 && index < this.types.length ? this.types[index] : null
  }

  heightAt(index: number): number {
    return index >= 0 && index < this.heights.length ? this.heights[index] : 0
  }

  /** 第 index 个 entry 的顶部偏移（px）。 */
  offsetAt(index: number): number {
    if (index <= 0) return 0
    if (index >= this.offsets.length) return this.total
    return this.offsets[index]
  }

  /** 包含 offset 的 entry 下标（钳制到 [0, n-1]）。 */
  indexAtOffset(offset: number): number {
    const n = this.keys.length
    if (!n) return 0
    if (offset <= 0) return 0
    if (offset >= this.total) return n - 1
    let lo = 0
    let hi = n - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.offsets[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /**
   * 可视区 ± overscanPx 的渲染范围（exclusive end）。
   * 以 scrollTop / viewportHeight 为窗口，上下各扩 overscanPx；不依赖固定行高。
   */
  range(scrollTop: number, viewportHeight: number, overscanPx = 420): VirtualRange {
    const n = this.keys.length
    if (!n) return { start: 0, end: 0 }
    const vh = Math.max(1, viewportHeight)
    const top = Math.max(0, scrollTop)
    const bottom = Math.min(this.total, top + vh)
    let start = this.indexAtOffset(Math.max(0, top - overscanPx))
    // 若 top-overscan 落在某个 entry 中间，indexAtOffset 已包含该 entry；再向上多含一个避免缝隙
    let end = this.indexAtOffset(Math.min(this.total - 0.001, bottom + overscanPx)) + 1
    // 至少把可视区本身包含完整
    if (start > n - 1) start = n - 1
    if (end < start + 1) end = start + 1
    if (end > n) end = n
    if (start < 0) start = 0
    return { start, end }
  }

  /** 滚动到某 entry：align=start（默认）/center/end，返回应设置的 scrollTop。 */
  scrollTopForIndex(index: number, viewportHeight: number, align: 'start' | 'center' | 'end' = 'start'): number {
    const n = this.keys.length
    if (!n) return 0
    const i = Math.max(0, Math.min(n - 1, Math.trunc(index)))
    const top = this.offsetAt(i)
    const h = this.heightAt(i)
    const vh = Math.max(1, viewportHeight)
    let target = top
    if (align === 'center') target = top - Math.max(0, (vh - h) / 2)
    else if (align === 'end') target = top + h - vh
    return Math.max(0, Math.min(Math.max(0, this.total - vh), target))
  }

  /**
   * 批量写入实测高度（ResizeObserver）。保留 key 测量缓存；只有高度确实变化才重算。
   * 调用方在调用前取 offsetAt(anchorIndex)，调用后重新取一次，差值用于补偿 scrollTop（防跳动）。
   */
  applyHeights(updates: ReadonlyArray<{ key: string; height: number }>): boolean {
    let changed = false
    let minChanged = this.keys.length
    for (const u of updates) {
      const idx = this.keyIndex.get(u.key)
      if (idx === undefined) continue
      const h = Math.round(u.height * 100) / 100
      if (!(h > 0) || !Number.isFinite(h)) continue
      const prevMeasured = this.measured.get(u.key)
      if (prevMeasured !== undefined && Math.abs(prevMeasured - h) < 0.25) continue
      const oldHeight = this.heights[idx]
      this.measured.set(u.key, h)
      if (Math.abs(oldHeight - h) >= 0.25) {
        this.heights[idx] = h
        changed = true
        if (idx < minChanged) minChanged = idx
      }
    }
    if (changed) this.rebuildOffsets(minChanged)
    return changed
  }

  measuredHeight(key: string): number | null {
    const h = this.measured.get(key)
    return typeof h === 'number' ? h : null
  }

  /** 当前已测量的 key 快照（诊断/测试用；不含估计值）。 */
  measuredSnapshot(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [k, v] of this.measured) out[k] = Math.round(v * 100) / 100
    return out
  }

  private rebuildOffsets(fromIndex: number): void {
    const n = this.keys.length
    if (this.offsets.length !== n + 1) {
      this.offsets = new Array(n + 1).fill(0)
      fromIndex = 0
    }
    const start = Math.max(0, Math.min(n, fromIndex))
    if (start === 0) this.offsets[0] = 0
    for (let i = start; i < n; i++) {
      this.offsets[i + 1] = this.offsets[i] + Math.max(0, this.heights[i] || 0)
    }
    this.total = this.offsets[n] || 0
  }
}

/**
 * 给定滚动偏移与已渲染条目列表，计算当前真正落在视口内的 entry 下标范围（不含 overscan）。
 * 用于诊断钩子 visibleStart/visibleEnd 与 scrollToIndex 测试（纯函数，无 DOM）。
 */
export function visibleEntryRange(
  model: VirtualListModel,
  scrollTop: number,
  viewportHeight: number,
): { start: number; end: number } {
  const n = model.count
  if (!n) return { start: 0, end: 0 }
  const top = Math.max(0, scrollTop)
  const bottom = Math.min(model.totalHeight, top + Math.max(1, viewportHeight))
  const start = model.indexAtOffset(top)
  let end = model.indexAtOffset(Math.max(0, bottom - 0.001))
  if (end < start) end = start
  return { start, end }
}
