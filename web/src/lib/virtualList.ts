/**
 * Round5 RUNS-01/RUNS-CACHE-02 虚拟列表几何内核（纯 TS、无 DOM 依赖，可单测）。
 *
 * Round5 变更（相对 Round4）：
 * - `setEntries` 增加公共前缀检测 + 增量路径：
 *   - append-only（旧 key 序列是新序列前缀）：只增量追加 key/type/estimate/offset/keyIndex；
 *     同 key 的 estimate 更新不会覆盖 measured 实际高度；
 *   - 同 key 序列：仅更新变化项；未测量且 estimate 变化的高度/offset 做最小 suffix 重算；
 *   - 尾部截断：只截断 + 清理尾部 keyIndex；
 *   - 中间插入/排序/替换：从首个分歧下标 p 做 suffix rebuild；p=0 为 full rebuild。
 *   - `lastUpdate` / `getUpdateStats()` 暴露 mode、prefixComparisons、appended、rebuiltEntries、offsetsComputed 等诊断。
 * - measured 缓存生命周期：`pruneMeasuredToKeys` / `resetMeasurementsForQuery` 只由「新查询 reset」调用；
 *   加载更多/同查询重渲染/滚出视口行绝不 prune；`release()` 用于组件卸载释放全部缓存。
 * - `applyHeights` 仍是一次批量结构更新；组件侧把同一轮 ResizeObserver 更新合并为一次 flush。
 * - 全部几何 API（offsetAt/indexAtOffset/range/scrollTopForIndex）保持不变并继续由二分/前缀和提供。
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

export type VirtualListUpdateMode = 'append' | 'suffix' | 'truncate' | 'full' | 'same' | 'none'

export interface VirtualListUpdateStats {
  mode: VirtualListUpdateMode
  /** 前缀检测触达的 key 比较次数（append 时为 oldN；中间插入时为首个分歧 + 1） */
  prefixComparisons: number
  /** append 路径新增的 entry 数 */
  appended: number
  /** suffix/full 路径重建的 entry 数（含 heights/offset 重算范围） */
  rebuiltEntries: number
  /** truncate 路径删除的尾部 entry 数 */
  removedEntries: number
  /** 本次结构更新重算的 offset 数量 */
  offsetsComputed: number
  /** 公共前缀中 type/estimatedHeight 发生变化的 entry 数 */
  metadataChanged: number
  /** 本次更新开始生效的下标（append 为旧长度；same 为最小变化项；suffix 为 p） */
  fromIndex: number
  /** 是否发生实际高度/offset 变化（供调用方决定是否 version++） */
  changed: boolean
}

export interface VirtualListCumulativeStats {
  updates: number
  appends: number
  /** R6 显式 appendEntries 正常路径次数（不含 setEntries 自动前缀检测的 append） */
  explicitAppends: number
  /** R6 显式 appendEntries 契约失败后退回全量 rebuild 的次数 */
  appendFallbacks: number
  suffixRebuilds: number
  fullRebuilds: number
  truncates: number
  sameUpdates: number
  prefixComparisons: number
  appendedEntries: number
  rebuiltEntries: number
  offsetsComputed: number
  heightBatches: number
  heightEntries: number
  heightApplied: number
  heightChangedBatches: number
  prunes: number
  prunedKeys: number
}

const EMPTY_UPDATE: VirtualListUpdateStats = {
  mode: 'none',
  prefixComparisons: 0,
  appended: 0,
  rebuiltEntries: 0,
  removedEntries: 0,
  offsetsComputed: 0,
  metadataChanged: 0,
  fromIndex: 0,
  changed: false,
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

  private last: VirtualListUpdateStats = { ...EMPTY_UPDATE }
  /** R6：最近一次显式 appendEntries 的 fallback 原因（正常 null；供组件/诊断只读） */
  lastExplicitAppendFallback: string | null = null
  private cumulative: VirtualListCumulativeStats = {
    updates: 0,
    appends: 0,
    explicitAppends: 0,
    appendFallbacks: 0,
    suffixRebuilds: 0,
    fullRebuilds: 0,
    truncates: 0,
    sameUpdates: 0,
    prefixComparisons: 0,
    appendedEntries: 0,
    rebuiltEntries: 0,
    offsetsComputed: 0,
    heightBatches: 0,
    heightEntries: 0,
    heightApplied: 0,
    heightChangedBatches: 0,
    prunes: 0,
    prunedKeys: 0,
  }

  // ----------------------------- 只读访问 -----------------------------
  get count(): number {
    return this.keys.length
  }

  get totalHeight(): number {
    return this.total
  }

  get measuredKeyCount(): number {
    return this.measured.size
  }

  get lastUpdate(): Readonly<VirtualListUpdateStats> {
    return this.last
  }

  getUpdateStats(): { last: VirtualListUpdateStats; cumulative: VirtualListCumulativeStats } {
    return { last: { ...this.last }, cumulative: { ...this.cumulative } }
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

  /** 第 index 个 entry 的顶部偏移（px）。O(1)。 */
  offsetAt(index: number): number {
    if (index <= 0) return 0
    if (index >= this.offsets.length) return this.total
    return this.offsets[index]
  }

  /** 包含 offset 的 entry 下标（钳制到 [0, n-1]）。O(log n)。 */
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

  /** 可视区 ± overscanPx 的渲染范围（exclusive end）。 */
  range(scrollTop: number, viewportHeight: number, overscanPx = 420): VirtualRange {
    const n = this.keys.length
    if (!n) return { start: 0, end: 0 }
    const vh = Math.max(1, viewportHeight)
    const top = Math.max(0, scrollTop)
    const bottom = Math.min(this.total, top + vh)
    let start = this.indexAtOffset(Math.max(0, top - overscanPx))
    let end = this.indexAtOffset(Math.min(this.total - 0.001, bottom + overscanPx)) + 1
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

  // ----------------------------- 测量缓存 -----------------------------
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

  /** 硬清空 measured（仅测试用；正常生命周期请用 pruneMeasuredToKeys / resetMeasurementsForQuery）。 */
  clearMeasured(): void {
    this.measured.clear()
  }

  /**
   * 新查询 reset：只保留仍在当前新 entries 中的 measured key，删除失效旧查询 key。
   * 不修改当前 entries 的 heights/offsets；不能用于滚动/加载更多（会误删滚出视口行的高度）。
   * 返回删除的 key 数。
   */
  pruneMeasuredToKeys(keys: Iterable<string>): number {
    let keep: Set<string>
    if (keys instanceof Set) keep = keys
    else {
      keep = new Set<string>()
      for (const k of keys) keep.add(k)
    }
    let removed = 0
    for (const k of Array.from(this.measured.keys())) {
      if (!keep.has(k)) {
        this.measured.delete(k)
        removed += 1
      }
    }
    this.cumulative.prunes += 1
    this.cumulative.prunedKeys += removed
    return removed
  }

  /** 新查询 reset 的便捷入口：只保留新 entries 中仍存在的 key。返回删除 key 数。 */
  resetMeasurementsForQuery(entries: readonly VirtualListEntry[]): number {
    const keep = new Set<string>()
    for (const e of entries) keep.add(e.key)
    return this.pruneMeasuredToKeys(keep)
  }

  /** 组件卸载：释放全部数组/Map/measured 缓存（之后该 model 不应再被使用）。 */
  release(): void {
    this.keys.length = 0
    this.types.length = 0
    this.estimates.length = 0
    this.heights.length = 0
    this.offsets = [0]
    this.total = 0
    this.keyIndex.clear()
    this.measured.clear()
    this.last = { ...EMPTY_UPDATE }
  }

  // ----------------------------- entries 更新 -----------------------------
  /**
   * 设置 entries；保留相同 key 的已测高度；返回是否发生会影响渲染的高度/序列变化。
   * 自动选择 append / suffix / truncate / full / same 路径；诊断见 `lastUpdate`。
   */
  setEntries(entries: readonly VirtualListEntry[], defaultEstimate = 56): boolean {
    const n = entries.length
    const oldN = this.keys.length
    const estOf = (e: VirtualListEntry) => (typeof e.estimatedHeight === 'number' && e.estimatedHeight > 0 ? e.estimatedHeight : defaultEstimate)

    if (n === 0) {
      const had = oldN > 0
      if (had) {
        this.keys.length = 0
        this.types.length = 0
        this.estimates.length = 0
        this.heights.length = 0
        this.offsets = [0]
        this.total = 0
        this.keyIndex.clear()
      }
      this.record({
        mode: had ? 'truncate' : 'none',
        removedEntries: oldN,
        offsetsComputed: 0,
        changed: had,
      })
      return had
    }

    // 1) 公共前缀（同时检测前缀元数据变化，避免第二遍扫描）
    let p = 0
    let metaChanged = 0
    let firstMetaChanged = n
    while (p < oldN && p < n && entries[p].key === this.keys[p]) {
      const est = estOf(entries[p])
      if (entries[p].type !== this.types[p] || est !== this.estimates[p]) {
        metaChanged += 1
        if (p < firstMetaChanged) firstMetaChanged = p
      }
      p += 1
    }
    const prefixComparisons = p + (p < oldN && p < n ? 1 : 0)
    let forceFull = false

    // 2) append-only：旧 key 序列全部匹配且新序列更长
    if (p === oldN && n > oldN) {
      // 先确认新增 key 无重复（若有重复则退回 full rebuild 保证 keyIndex 正确）
      let duplicate = false
      const seenNew = new Set<string>()
      for (let i = oldN; i < n; i++) {
        const k = entries[i].key
        if (this.keyIndex.has(k) || seenNew.has(k)) {
          duplicate = true
          break
        }
        seenNew.add(k)
      }
      if (!duplicate) {
        const metaMin = firstMetaChanged
        if (metaChanged > 0) {
          // 同 key 的 estimate 变化只影响未测高度；measured 优先，不覆盖实测
          for (let i = metaMin; i < p; i++) {
            const est = estOf(entries[i])
            this.types[i] = entries[i].type
            this.estimates[i] = est
            if (!this.measured.has(entries[i].key) && Math.abs(this.heights[i] - est) >= 0.005) {
              this.heights[i] = est
            }
          }
        }
        if (this.offsets.length !== oldN + 1) {
          // 不变量被破坏（不应发生）：退化为全量重建 offsets
          this.keys.length = n
          this.types.length = n
          this.estimates.length = n
          this.heights.length = n
          this.offsets = new Array(n + 1).fill(0)
          this.keyIndex.clear()
          for (let i = 0; i < n; i++) {
            const k = entries[i].key
            this.keys[i] = k
            this.types[i] = entries[i].type
            this.estimates[i] = estOf(entries[i])
            this.keyIndex.set(k, i)
            const m = this.measured.get(k)
            this.heights[i] = typeof m === 'number' && m > 0 ? m : this.estimates[i]
          }
          this.rebuildOffsets(0)
          this.record({ mode: 'full', prefixComparisons, rebuiltEntries: n, offsetsComputed: n, metadataChanged: metaChanged, fromIndex: 0, changed: true })
          return true
        }
        for (let i = oldN; i < n; i++) {
          const e = entries[i]
          const k = e.key
          const est = estOf(e)
          this.keys.push(k)
          this.types.push(e.type)
          this.estimates.push(est)
          const m = this.measured.get(k)
          this.heights.push(typeof m === 'number' && m > 0 ? m : est)
          this.keyIndex.set(k, i)
        }
        // offsets：从旧 total 继续累加（旧 offsets[oldN] 应等于旧 total）
        if (this.offsets.length === oldN + 1) this.offsets[oldN] = this.total
        let off = this.total
        for (let i = oldN; i < n; i++) {
          off += Math.max(0, this.heights[i] || 0)
          this.offsets[i + 1] = off
        }
        this.total = off
        let offsetsComputed = n - oldN
        if (metaChanged > 0 && metaMin < oldN) {
          this.rebuildOffsets(metaMin)
          offsetsComputed += n - metaMin
        }
        this.record({
          mode: 'append',
          prefixComparisons,
          appended: n - oldN,
          rebuiltEntries: 0,
          offsetsComputed,
          metadataChanged: metaChanged,
          fromIndex: oldN,
          changed: true,
        })
        return true
      }
      // duplicate → 强制 full rebuild 以保证 keyIndex 唯一/正确
      forceFull = true
    }

    // 3) 同 key 序列：只更新变化项（不重建 keyIndex）
    if (p === oldN && n === oldN) {
      let changed = false
      let minChanged = oldN
      let offsetsComputed = 0
      if (metaChanged > 0) {
        for (let i = firstMetaChanged; i < n; i++) {
          const est = estOf(entries[i])
          if (entries[i].type === this.types[i] && est === this.estimates[i]) continue
          this.types[i] = entries[i].type
          this.estimates[i] = est
          if (!this.measured.has(entries[i].key) && Math.abs(this.heights[i] - est) >= 0.005) {
            this.heights[i] = est
            changed = true
            if (i < minChanged) minChanged = i
          }
        }
        if (changed) {
          this.rebuildOffsets(minChanged)
          offsetsComputed = n - minChanged
        }
      }
      this.record({ mode: 'same', prefixComparisons, rebuiltEntries: 0, offsetsComputed, metadataChanged: metaChanged, fromIndex: minChanged, changed })
      return changed
    }

    // 4) 尾部截断（新序列是旧序列前缀）
    if (p === n && n < oldN) {
      for (let i = n; i < oldN; i++) {
        const k = this.keys[i]
        if (this.keyIndex.get(k) === i) this.keyIndex.delete(k)
      }
      this.keys.length = n
      this.types.length = n
      this.estimates.length = n
      this.heights.length = n
      this.offsets.length = n + 1
      this.total = this.offsets[n] || 0
      let offsetsComputed = 0
      if (metaChanged > 0) {
        let minChanged = oldN
        for (let i = firstMetaChanged; i < n; i++) {
          const est = estOf(entries[i])
          this.types[i] = entries[i].type
          this.estimates[i] = est
          if (!this.measured.has(entries[i].key) && Math.abs(this.heights[i] - est) >= 0.005) {
            this.heights[i] = est
            if (i < minChanged) minChanged = i
          }
        }
        if (minChanged < oldN) {
          this.rebuildOffsets(minChanged)
          offsetsComputed = n - minChanged
        }
      }
      this.record({ mode: 'truncate', prefixComparisons, removedEntries: oldN - n, offsetsComputed, metadataChanged: metaChanged, fromIndex: n, changed: true })
      return true
    }

    // 5) 中间插入 / 排序 / 替换 / reset：从首个分歧 p 起 suffix rebuild；p=0（或重复 key 强制）为 full
    const rebuildStart = forceFull ? 0 : p
    const mode: VirtualListUpdateMode = rebuildStart === 0 ? 'full' : 'suffix'
    // 清理旧 suffix 的 keyIndex（若 key 相同但位置变化，先删后加；若在 prefix 也出现则保留 prefix 映射）
    for (let i = rebuildStart; i < oldN; i++) {
      const k = this.keys[i]
      if (this.keyIndex.get(k) === i) this.keyIndex.delete(k)
    }
    if (rebuildStart === 0) this.keyIndex.clear()
    // 调整数组长度到 n（保留 [0,p) 前缀）
    this.keys.length = n
    this.types.length = n
    this.estimates.length = n
    this.heights.length = n
    this.offsets.length = n + 1
    for (let i = rebuildStart; i < n; i++) {
      const e = entries[i]
      const k = e.key
      const est = estOf(e)
      this.keys[i] = k
      this.types[i] = e.type
      this.estimates[i] = est
      const m = this.measured.get(k)
      this.heights[i] = typeof m === 'number' && m > 0 ? m : est
      this.keyIndex.set(k, i)
    }
    // 前缀元数据变化（若有）也要应用；未测高度变化则从更早处重算 offsets
    let offsetStart = rebuildStart
    if (metaChanged > 0 && rebuildStart > 0) {
      for (let i = firstMetaChanged; i < p; i++) {
        const est = estOf(entries[i])
        this.types[i] = entries[i].type
        this.estimates[i] = est
        if (!this.measured.has(entries[i].key) && Math.abs(this.heights[i] - est) >= 0.005) {
          this.heights[i] = est
          if (i < offsetStart) offsetStart = i
        }
      }
    }
    this.rebuildOffsets(offsetStart)
    this.record({
      mode,
      prefixComparisons,
      rebuiltEntries: n - rebuildStart,
      offsetsComputed: n - offsetStart,
      metadataChanged: metaChanged,
      fromIndex: offsetStart,
      changed: true,
    })
    return true
  }

  /**
   * R6 显式 append（cursor append contract）：调用方保证 [0, appendFrom) 的 key/type/estimate
   * 与现有前缀完全一致且 appendFrom === 当前长度；本方法**不扫描旧前缀**（prefixComparisons=0）、
   * 不重建旧 entries、不复制旧数组，只 push 新 key/type/estimate/height/offset/keyIndex。
   * 契约不成立（appendFrom 不符 / 新 key 重复）→ 退回全量 replaceEntries 并记录 fallback；
   * 返回是否发生影响渲染的变化。
   */
  appendEntries(entries: readonly VirtualListEntry[], appendFrom: number, defaultEstimate = 56): boolean {
    const n = entries.length
    const oldN = this.keys.length
    const estOf = (e: VirtualListEntry) => (typeof e.estimatedHeight === 'number' && e.estimatedHeight > 0 ? e.estimatedHeight : defaultEstimate)
    if (appendFrom !== oldN || n < oldN || this.offsets.length !== oldN + 1) {
      this.lastExplicitAppendFallback = 'append-from-mismatch'
      this.cumulative.appendFallbacks += 1
      return this.replaceEntries(entries, defaultEstimate)
    }
    if (n === oldN) {
      this.lastExplicitAppendFallback = null
      this.record({ mode: 'same', prefixComparisons: 0, offsetsComputed: 0, changed: false })
      return false
    }
    // 只验证 incoming 新 key（O(new)；不触碰旧 keys 的逐项比较）
    const seenNew = new Set<string>()
    for (let i = oldN; i < n; i++) {
      const k = entries[i].key
      if (this.keyIndex.has(k) || seenNew.has(k)) {
        this.lastExplicitAppendFallback = 'duplicate-key'
        this.cumulative.appendFallbacks += 1
        return this.replaceEntries(entries, defaultEstimate)
      }
      seenNew.add(k)
    }
    this.lastExplicitAppendFallback = null
    if (this.offsets.length === oldN + 1) this.offsets[oldN] = this.total
    let off = this.total
    for (let i = oldN; i < n; i++) {
      const e = entries[i]
      const k = e.key
      const est = estOf(e)
      this.keys.push(k)
      this.types.push(e.type)
      this.estimates.push(est)
      const m = this.measured.get(k)
      const h = typeof m === 'number' && m > 0 ? m : est
      this.heights.push(h)
      this.keyIndex.set(k, i)
      off += Math.max(0, h || 0)
      this.offsets[i + 1] = off
    }
    this.total = off
    this.cumulative.explicitAppends += 1
    this.record({
      mode: 'append',
      prefixComparisons: 0,
      appended: n - oldN,
      rebuiltEntries: 0,
      offsetsComputed: n - oldN,
      metadataChanged: 0,
      fromIndex: oldN,
      changed: true,
    })
    return true
  }

  /**
   * R6 显式全量替换（新查询 reset / fallback / expand 插入等非普通 append）：
   * 不猜测前缀（prefixComparisons=0），重建全部 key/type/estimate/height/keyIndex/offsets 并 record full。
   * 旧 measured 缓存按 key 复用（prune 仍由 resetMeasurementsForQuery 控制）。
   */
  replaceEntries(entries: readonly VirtualListEntry[], defaultEstimate = 56): boolean {
    const n = entries.length
    const oldN = this.keys.length
    const estOf = (e: VirtualListEntry) => (typeof e.estimatedHeight === 'number' && e.estimatedHeight > 0 ? e.estimatedHeight : defaultEstimate)
    if (n === 0) {
      const had = oldN > 0
      if (had) {
        this.keys.length = 0
        this.types.length = 0
        this.estimates.length = 0
        this.heights.length = 0
        this.offsets = [0]
        this.total = 0
        this.keyIndex.clear()
      }
      this.record({ mode: had ? 'truncate' : 'none', prefixComparisons: 0, removedEntries: oldN, offsetsComputed: 0, changed: had })
      return had
    }
    this.keys.length = 0
    this.types.length = 0
    this.estimates.length = 0
    this.heights.length = 0
    this.offsets = new Array(n + 1).fill(0)
    this.keyIndex.clear()
    for (let i = 0; i < n; i++) {
      const e = entries[i]
      const k = e.key
      const est = estOf(e)
      this.keys[i] = k
      this.types[i] = e.type
      this.estimates[i] = est
      const m = this.measured.get(k)
      this.heights[i] = typeof m === 'number' && m > 0 ? m : est
      this.keyIndex.set(k, i)
    }
    this.rebuildOffsets(0)
    this.record({ mode: 'full', prefixComparisons: 0, rebuiltEntries: n, offsetsComputed: n, fromIndex: 0, changed: true })
    return true
  }

  /**
   * 批量写入实测高度（ResizeObserver）。保留 key 测量缓存；只有高度确实变化才重算。
   * 一次调用 = 一次结构更新。调用方在调用前取 offsetAt(anchorIndex)，调用后重新取一次，差值用于补偿 scrollTop。
   */
  applyHeights(updates: ReadonlyArray<{ key: string; height: number }>): boolean {
    this.cumulative.heightBatches += 1
    this.cumulative.heightEntries += updates.length
    let changed = false
    let applied = 0
    let minChanged = this.keys.length
    // 同一批里同 key 重复：以最后一条为准（仍只重算一次 offsets）
    const batch = new Map<string, number>()
    for (const u of updates) {
      const h = Math.round(u.height * 100) / 100
      if (h > 0 && Number.isFinite(h)) batch.set(u.key, h)
    }
    for (const [key, h] of batch) {
      const idx = this.keyIndex.get(key)
      if (idx === undefined) continue
      const prevMeasured = this.measured.get(key)
      if (prevMeasured !== undefined && Math.abs(prevMeasured - h) < 0.25) continue
      const oldHeight = this.heights[idx]
      this.measured.set(key, h)
      if (Math.abs(oldHeight - h) >= 0.25) {
        this.heights[idx] = h
        changed = true
        applied += 1
        if (idx < minChanged) minChanged = idx
      }
    }
    if (changed) {
      this.rebuildOffsets(minChanged)
      this.cumulative.heightApplied += applied
      this.cumulative.heightChangedBatches += 1
      this.cumulative.offsetsComputed += this.keys.length - minChanged
    }
    return changed
  }

  // ----------------------------- 内部 -----------------------------
  private record(partial: Partial<VirtualListUpdateStats>): void {
    const next: VirtualListUpdateStats = {
      ...EMPTY_UPDATE,
      ...partial,
    }
    this.last = next
    this.cumulative.updates += 1
    if (next.mode === 'append') this.cumulative.appends += 1
    else if (next.mode === 'suffix') this.cumulative.suffixRebuilds += 1
    else if (next.mode === 'full') this.cumulative.fullRebuilds += 1
    else if (next.mode === 'truncate') this.cumulative.truncates += 1
    else if (next.mode === 'same') this.cumulative.sameUpdates += 1
    this.cumulative.prefixComparisons += next.prefixComparisons
    this.cumulative.appendedEntries += next.appended
    this.cumulative.rebuiltEntries += next.rebuiltEntries
    this.cumulative.offsetsComputed += next.offsetsComputed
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
