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
 * - 全部几何 API（offsetAt/indexAtOffset/range/scrollTopForIndex）保持不变并继续由二分/前缀和提供。
 *
 * Round7 R7-02 变更（Fenwick Tree / Binary Indexed Tree）：
 * - 移除旧的 `offsets[]` 后缀重建：以 1-based Fenwick Tree `tree[]`（长度 n+1）维护 heights 前缀和；
 *   `heights[]` 仍是唯一高度来源，`total` 增量维护。`offsetAt(i)` = Fenwick prefix sum O(log N)；
 *   `indexAtOffset(x)` = Fenwick binary lifting O(log N)（保持旧 `max i: offset(i) <= x` 及钳制语义）。
 * - `applyHeights`：批内同 key 取最后值、<0.25px 抖动忽略；每个确实变化的条目只做一次 Fenwick
 *   point-add(delta)，单条 O(log N)，k 条 O(k log N)；**不再重算任何 offsets 后缀**。
 * - `appendEntries` / `setEntries` append：Fenwick 增量扩展（新树单元用
 *   `oldTotal - prefixOld(start) + 新区间前缀` 初始化），O(k log N)，不整树重建，保留 measured；
 *   `setEntries` 同 key estimate 变化：点更新 O(k log N)；truncate：裁剪 tree + 前缀和回填 total，O(removed+logN)；
 *   中间插入/排序/替换（含展开/收起）：O(N) 线性建树（与旧 suffix/full 重建同阶，但如实单独计数）。
 * - 真实诊断计数（非宣称值）：`beginOp` 后底层 Fenwick 读写逐次累加 `opVisited/opUpdated`，
 *   写入 `lastUpdate` 的 R7 字段与 `model.offsetDiag` / `model.memoryDiag`：
 *   `lastUpdateMode`、`treeNodesVisited`、`treeNodesUpdated`、`aggregateUpdates`、`rebuilds`、
 *   `offsetRebuilds`、`offsetSuffixRecomputed`、`heightUpdates/heightApplied/heightSkipped`、
 *   `treeUpperBound/visitedUpperBound`。
 * - 旧字段完全兼容：`lastUpdate.mode` 等结构字段不被 applyHeights 覆盖；`offsetsComputed`、
 *   `cumulative.suffixRebuilds/fullRebuilds/offsetsComputed` 沿用 Round5/6 旧口径值（旧测试依赖）；
 *   真实 Fenwick 计数看 R7 新字段（applyHeights 路径 `offsetRebuilds/offsetSuffixRecomputed = 0`）。
 * - R7-03（measured 缓存收敛）：`applyHeights` 只在测量值偏离当前 estimate（>=0.25px）时写入 measured；
 *   等于 estimate 的测量不写入/回落到 estimate 时删除对应 measured 键；estimate 更新后 measured 若已与
 *   新 estimate 一致也删除，仅保留真实偏差。高度/offset 数值仍与旧 oracle 一致（容差 0.25px 内归一到 estimate）。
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

/**
 * R7：最近一次几何维护（entries 结构更新或 applyHeights 高度批）实际使用的偏移维护路径。
 * - height-fenwick：applyHeights 逐条 Fenwick point-add（O(k log N)）
 * - height-full-rebuild：applyHeights 发现树不变量损坏时的兜底整树重建
 * - append-incremental：appendEntries / setEntries append 增量扩展 Fenwick（不整树重建）
 * - same-point-update：同 key estimate 变化 → 点更新
 * - full-rebuild / suffix-rebuild：替换/插入/排序 → O(N) 线性建树
 * - truncate-shrink：尾部截断 → 裁剪 tree（不重建）
 */
export type VirtualListOffsetMaintenance =
  | 'none'
  | 'height-fenwick'
  | 'height-full-rebuild'
  | 'append-incremental'
  | 'same-point-update'
  | 'full-rebuild'
  | 'suffix-rebuild'
  | 'truncate-shrink'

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
  /** 本次结构更新重算的 offset 数量（Round5/6 旧口径：suffix 重建等价跨度；真实 Fenwick 计数见 R7 字段） */
  offsetsComputed: number
  /** 公共前缀中 type/estimatedHeight 发生变化的 entry 数 */
  metadataChanged: number
  /** 本次更新开始生效的下标（append 为旧长度；same 为最小变化项；suffix 为 p） */
  fromIndex: number
  /** 是否发生实际高度/offset 变化（供调用方决定是否 version++） */
  changed: boolean
  // ---- R7：真实 Fenwick 诊断（最近一次几何维护；applyHeights 不覆盖上方旧结构字段，只更新这些 R7 字段） ----
  /** 最近一次几何维护实际使用的偏移维护路径（applyHeights 后为 height-fenwick / height-full-rebuild） */
  lastUpdateMode: VirtualListOffsetMaintenance
  /** 最近一次几何维护访问的 Fenwick 节点数（逐次真实读取/写入） */
  treeNodesVisited: number
  /** 最近一次几何维护写入的 Fenwick 节点数 */
  treeNodesUpdated: number
  /** 最近一次几何维护对树节点做增量/写入的次数（= treeNodesUpdated，历史别名） */
  aggregateUpdates: number
  /** 最近一次几何维护是否发生整树重建（0/1） */
  rebuilds: number
  /** 最近一次几何维护重建 offsets/树结构的次数（0/1；Fenwick 高度批为 0） */
  offsetRebuilds: number
  /** 最近一次几何维护重新累加前缀的 entry 数（Fenwick 高度批为 0；整树重建为 n） */
  offsetSuffixRecomputed: number
  /** 最近一次高度批中在列表内去重后的 key 数（仅 applyHeights，否则 0） */
  heightUpdates: number
  /** 最近一次高度批中实际改变高度的 entry 数（仅 applyHeights） */
  heightApplied: number
  /** 最近一次高度批中未改变高度的已处理 key 数（抖动/等于 estimate/oldHeight 未变） */
  heightSkipped: number
  /** 最近一次高度批的理论上界 O(k log N)：applied * (floor(log2 N)+1)（仅 applyHeights，否则 0） */
  treeUpperBound: number
  /** 同 treeUpperBound（含兜底重建项）；用于测试断言 visited 上界 */
  visitedUpperBound: number
}

export interface VirtualListHeightBatchDiag {
  /** 最近一次 applyHeights 传入的 updates 原始条数 */
  entries: number
  /** 去重 + 过滤后仍在当前列表内的 key 数 */
  updates: number
  /** 高度确实变化（|Δ|>=0.25px）并写入 Fenwick 的条目数 */
  applied: number
  /** 列表内但未改变高度的 key 数（未知 key/非法高度/抖动/等于 estimate） */
  skipped: number
  changed: boolean
  lastUpdateMode: VirtualListOffsetMaintenance
  treeNodesVisited: number
  treeNodesUpdated: number
  aggregateUpdates: number
  rebuilds: number
  offsetRebuilds: number
  offsetSuffixRecomputed: number
  treeUpperBound: number
  visitedUpperBound: number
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
  // ---- R7：真实累计树计数（自构造起；release 不重置，与旧累计字段一致） ----
  /** 高度批中列表内去重后的 key 累计数 */
  heightUpdates: number
  /** 高度批中未改变高度的已处理 key 累计数 */
  heightSkipped: number
  treeNodesVisited: number
  treeNodesUpdated: number
  aggregateUpdates: number
  /** 整树重建总次数（结构 full/suffix/replace + 高度批兜底） */
  rebuilds: number
  /** rebuilds 的别名（结构/高度整树重建） */
  treeRebuilds: number
  /** 重建 offsets/树结构的次数（同上；高度 Fenwick 增量路径为 0） */
  offsetRebuilds: number
  /** 重新累加前缀的 entry 累计数（整树重建 n；Fenwick 增量路径 0） */
  offsetSuffixRecomputed: number
  /** offsetAt 实际遍历 Fenwick 的查询次数 */
  prefixQueries: number
  /** indexAtOffset 实际 binary lifting 的查询次数 */
  indexQueries: number
  /** 查询遍历的 Fenwick 节点总数（prefix + index） */
  queryNodesVisited: number
}

export interface VirtualListOffsetDiag extends VirtualListHeightBatchDiag {
  structure: 'fenwick'
  n: number
  treeSize: number
  /** 最近一次几何维护（含 applyHeights）的实际路径 */
  lastUpdateMode: VirtualListOffsetMaintenance
  /** 最近一次 entries 结构更新的旧 mode（不被 applyHeights 覆盖） */
  lastStructureMode: VirtualListUpdateMode
  /** 最近一次 applyHeights 的真实计数（与顶层字段相同） */
  lastHeightBatch: VirtualListHeightBatchDiag
  /** 最近一次 entries 结构更新的树计数（旧 mode/offsetsComputed 也在此） */
  lastStructure: {
    mode: VirtualListUpdateMode
    lastUpdateMode: VirtualListOffsetMaintenance
    offsetsComputed: number
    treeNodesVisited: number
    treeNodesUpdated: number
    aggregateUpdates: number
    rebuilds: number
    offsetRebuilds: number
    offsetSuffixRecomputed: number
  }
  cumulative: {
    heightBatches: number
    heightEntries: number
    heightUpdates: number
    heightApplied: number
    heightSkipped: number
    treeNodesVisited: number
    treeNodesUpdated: number
    aggregateUpdates: number
    rebuilds: number
    treeRebuilds: number
    offsetRebuilds: number
    offsetSuffixRecomputed: number
    prefixQueries: number
    indexQueries: number
    queryNodesVisited: number
  }
  prefixQueries: number
  indexQueries: number
  queryNodesVisited: number
  legacy: {
    offsetsComputed: number
    suffixRebuilds: number
    fullRebuilds: number
    /** 兼容别名：= cumulative.offsetSuffixRecomputed（真实前缀重算累计数） */
    offsetSuffixRecomputed: number
  }
}

/** R7-03：VirtualListModel 内部结构尺寸（不含 JS 引擎对象开销；用于内存拆解/对比） */
export interface VirtualListMemoryDiag {
  n: number
  keys: number
  types: number
  estimates: number
  heights: number
  /** Fenwick tree 单元数（n+1，含未用 tree[0]） */
  treeCells: number
  /** 旧 offsets 数组已移除（R7-02）：恒为 0 */
  offsetsArray: number
  keyIndex: number
  measuredKeys: number
  /** measured Map 的 entry 数（= measuredKeys；无额外副本） */
  measuredMapSize: number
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
  lastUpdateMode: 'none',
  treeNodesVisited: 0,
  treeNodesUpdated: 0,
  aggregateUpdates: 0,
  rebuilds: 0,
  offsetRebuilds: 0,
  offsetSuffixRecomputed: 0,
  heightUpdates: 0,
  heightApplied: 0,
  heightSkipped: 0,
  treeUpperBound: 0,
  visitedUpperBound: 0,
}

const EMPTY_HEIGHT_BATCH: VirtualListHeightBatchDiag = {
  entries: 0,
  updates: 0,
  applied: 0,
  skipped: 0,
  changed: false,
  lastUpdateMode: 'none',
  treeNodesVisited: 0,
  treeNodesUpdated: 0,
  aggregateUpdates: 0,
  rebuilds: 0,
  offsetRebuilds: 0,
  offsetSuffixRecomputed: 0,
  treeUpperBound: 0,
  visitedUpperBound: 0,
}

const normHeight = (h: number): number => Math.max(0, h || 0)

export class VirtualListModel {
  private keys: string[] = []
  private types: string[] = []
  private estimates: number[] = []
  private heights: number[] = []
  /**
   * R7-02：1-based Fenwick Tree（Binary Indexed Tree）维护 heights 前缀和；长度 n+1，tree[0] 未使用。
   * tree[i] = sum(height[j])，j ∈ [i - lowbit(i), i)。旧 `offsets[]` 已移除。
   */
  private tree: number[] = [0]
  private total = 0
  private keyIndex = new Map<string, number>()
  private measured = new Map<string, number>()

  private last: VirtualListUpdateStats = { ...EMPTY_UPDATE }
  private lastStructureDiag = {
    mode: 'none' as VirtualListUpdateMode,
    lastUpdateMode: 'none' as VirtualListOffsetMaintenance,
    offsetsComputed: 0,
    treeNodesVisited: 0,
    treeNodesUpdated: 0,
    aggregateUpdates: 0,
    rebuilds: 0,
    offsetRebuilds: 0,
    offsetSuffixRecomputed: 0,
  }
  private lastHeight: VirtualListHeightBatchDiag = { ...EMPTY_HEIGHT_BATCH }
  /** R6：最近一次显式 appendEntries 的 fallback 原因（正常 null；供组件/诊断只读） */
  lastExplicitAppendFallback: string | null = null

  // R7：当前单次几何维护（结构更新或高度批）的真实操作计数；由底层 Fenwick 读写逐次累加
  private opVisited = 0
  private opUpdated = 0
  private opRebuilds = 0
  private opOffsetRebuilds = 0
  private opSuffixRecomputed = 0
  private opMaintenance: VirtualListOffsetMaintenance = 'none'
  private opHeightUpdates = 0
  private opHeightApplied = 0
  private opHeightSkipped = 0
  private opTreeUpperBound = 0
  private opVisitedUpperBound = 0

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
    heightUpdates: 0,
    heightSkipped: 0,
    treeNodesVisited: 0,
    treeNodesUpdated: 0,
    aggregateUpdates: 0,
    rebuilds: 0,
    treeRebuilds: 0,
    offsetRebuilds: 0,
    offsetSuffixRecomputed: 0,
    prefixQueries: 0,
    indexQueries: 0,
    queryNodesVisited: 0,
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

  /** R7-02：Fenwick 真实操作计数（逐次记录，非理论宣称值）。只读快照，可安全挂到 snapshot。 */
  get offsetDiag(): VirtualListOffsetDiag {
    const lastHeightBatch: VirtualListHeightBatchDiag = { ...this.lastHeight }
    const lastStructure = { ...this.lastStructureDiag }
    const c = this.cumulative
    return {
      structure: 'fenwick',
      n: this.keys.length,
      treeSize: this.tree.length,
      ...lastHeightBatch,
      /** 最近一次几何维护（含 applyHeights）路径；lastHeightBatch.lastUpdateMode 保留最近一次高度批路径 */
      lastUpdateMode: this.last.lastUpdateMode,
      lastStructureMode: this.last.mode,
      lastHeightBatch,
      lastStructure,
      cumulative: {
        heightBatches: c.heightBatches,
        heightEntries: c.heightEntries,
        heightUpdates: c.heightUpdates,
        heightApplied: c.heightApplied,
        heightSkipped: c.heightSkipped,
        treeNodesVisited: c.treeNodesVisited,
        treeNodesUpdated: c.treeNodesUpdated,
        aggregateUpdates: c.aggregateUpdates,
        rebuilds: c.rebuilds,
        treeRebuilds: c.treeRebuilds,
        offsetRebuilds: c.offsetRebuilds,
        offsetSuffixRecomputed: c.offsetSuffixRecomputed,
        prefixQueries: c.prefixQueries,
        indexQueries: c.indexQueries,
        queryNodesVisited: c.queryNodesVisited,
      },
      prefixQueries: c.prefixQueries,
      indexQueries: c.indexQueries,
      queryNodesVisited: c.queryNodesVisited,
      legacy: {
        offsetsComputed: this.last.offsetsComputed,
        suffixRebuilds: c.suffixRebuilds,
        fullRebuilds: c.fullRebuilds,
        offsetSuffixRecomputed: c.offsetSuffixRecomputed,
      },
    }
  }

  /** R7-03：模型内部数组/Map 尺寸（不含引擎开销），用于 heap 拆解/前后对比。 */
  get memoryDiag(): VirtualListMemoryDiag {
    return {
      n: this.keys.length,
      keys: this.keys.length,
      types: this.types.length,
      estimates: this.estimates.length,
      heights: this.heights.length,
      treeCells: this.tree.length,
      offsetsArray: 0,
      keyIndex: this.keyIndex.size,
      measuredKeys: this.measured.size,
      measuredMapSize: this.measured.size,
    }
  }

  keyAt(index: number): string | null {
    return index >= 0 && index < this.keys.length ? this.keys[index] : null
  }

  typeAt(index: number): string | null {
    return index >= 0 && index < this.types.length ? this.types[index] : null
  }

  estimateAt(index: number): number {
    return index >= 0 && index < this.estimates.length ? this.estimates[index] : 0
  }

  heightAt(index: number): number {
    return index >= 0 && index < this.heights.length ? this.heights[index] : 0
  }

  /** 第 index 个 entry 的顶部偏移（px）。R7：Fenwick prefix sum，O(log N)。 */
  offsetAt(index: number): number {
    if (index <= 0) return 0
    const n = this.keys.length
    if (index >= n) return this.total
    let i = Math.trunc(index)
    let sum = 0
    this.cumulative.prefixQueries += 1
    while (i > 0) {
      sum += this.tree[i]
      this.cumulative.queryNodesVisited += 1
      i -= i & -i
    }
    return sum
  }

  /**
   * 包含 offset 的 entry 下标（钳制到 [0, n-1]）。O(log N)。
   * R7：Fenwick binary lifting 寻找满足 prefix(i) <= offset 的最大 i；
   * 与旧二分 offsets[] 语义逐字等价：offset<=0 → 0；offset>=total → n-1；重复 offset 取最后一个匹配项。
   */
  indexAtOffset(offset: number): number {
    const n = this.keys.length
    if (!n) return 0
    if (offset <= 0) return 0
    if (offset >= this.total) return n - 1
    let idx = 0
    let acc = 0
    let bit = 1
    while (bit << 1 <= n) bit <<= 1
    this.cumulative.indexQueries += 1
    for (; bit > 0; bit >>= 1) {
      const next = idx + bit
      if (next <= n) {
        const candidate = acc + this.tree[next]
        this.cumulative.queryNodesVisited += 1
        if (candidate <= offset) {
          idx = next
          acc = candidate
        }
      }
    }
    return idx < n ? idx : n - 1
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

  /** 当前已测量的 key 快照（诊断/测试用；不含估计值）。R7-03：只包含偏离 estimate 的真实测量。 */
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
    this.tree = [0]
    this.total = 0
    this.keyIndex.clear()
    this.measured.clear()
    this.last = { ...EMPTY_UPDATE }
    this.lastStructureDiag = {
      mode: 'none',
      lastUpdateMode: 'none',
      offsetsComputed: 0,
      treeNodesVisited: 0,
      treeNodesUpdated: 0,
      aggregateUpdates: 0,
      rebuilds: 0,
      offsetRebuilds: 0,
      offsetSuffixRecomputed: 0,
    }
    this.lastHeight = { ...EMPTY_HEIGHT_BATCH }
    this.resetOpState()
  }

  // ----------------------------- entries 更新 -----------------------------
  /**
   * 设置 entries；保留相同 key 的已测高度；返回是否发生会影响渲染的高度/序列变化。
   * 自动选择 append / suffix / truncate / full / same 路径；诊断见 `lastUpdate`。
   */
  setEntries(entries: readonly VirtualListEntry[], defaultEstimate = 56): boolean {
    this.beginOp()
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
        this.tree = [0]
        this.total = 0
        this.keyIndex.clear()
        this.opMaintenance = 'truncate-shrink'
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
          // R7：未测高度变化走 Fenwick 点更新 O(c log N)；measured 与新 estimate 一致时回收缓存键
          for (let i = metaMin; i < p; i++) {
            const est = estOf(entries[i])
            this.types[i] = entries[i].type
            this.estimates[i] = est
            const key = entries[i].key
            const m = this.measured.get(key)
            if (m !== undefined) {
              if (Math.abs(m - est) < 0.25) this.measured.delete(key)
              continue
            }
            if (Math.abs(this.heights[i] - est) >= 0.005) this.setHeightRaw(i, est)
          }
        }
        if (this.tree.length !== oldN + 1 || this.heights.length !== oldN) {
          // 不变量被破坏（不应发生）：退化为全量重建
          this.keys.length = n
          this.types.length = n
          this.estimates.length = n
          this.heights.length = n
          this.keyIndex.clear()
          for (let i = 0; i < n; i++) {
            const k = entries[i].key
            const est = estOf(entries[i])
            this.keys[i] = k
            this.types[i] = entries[i].type
            this.estimates[i] = est
            this.keyIndex.set(k, i)
            this.heights[i] = this.heightForEstimate(k, est)
          }
          this.rebuildTreeFromHeights()
          this.opMaintenance = 'full-rebuild'
          this.record({ mode: 'full', prefixComparisons, rebuiltEntries: n, offsetsComputed: n, metadataChanged: metaChanged, fromIndex: 0, changed: true })
          return true
        }
        // 追加新 entry：Fenwick 增量扩容（不整树重建），保留 measured
        const newHeights: number[] = []
        for (let i = oldN; i < n; i++) {
          const e = entries[i]
          const k = e.key
          const est = estOf(e)
          this.keys.push(k)
          this.types.push(e.type)
          this.estimates.push(est)
          this.keyIndex.set(k, i)
          const h = this.heightForEstimate(k, est)
          this.heights.push(h)
          newHeights.push(h)
        }
        this.appendTreeFrom(oldN, newHeights)
        this.opMaintenance = 'append-incremental'
        // 旧口径 offsetsComputed 兼容：新增段 + (前缀 estimate 变化时的旧 suffix 跨度)
        let offsetsComputed = n - oldN
        if (metaChanged > 0 && metaMin < oldN) offsetsComputed += n - metaMin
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

    // 3) 同 key 序列：只更新变化项（不重建 keyIndex）；Fenwick 点更新 O(k log N)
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
          const key = entries[i].key
          const m = this.measured.get(key)
          if (m !== undefined) {
            if (Math.abs(m - est) < 0.25) this.measured.delete(key)
            continue
          }
          if (Math.abs(this.heights[i] - est) >= 0.005) {
            this.setHeightRaw(i, est)
            changed = true
            if (i < minChanged) minChanged = i
          }
        }
        if (changed) {
          // 旧口径：从 minChanged 起的 suffix 跨度；真实 Fenwick 只做了 changed 项的点更新
          offsetsComputed = n - minChanged
        }
      }
      this.opMaintenance = changed ? 'same-point-update' : 'none'
      this.record({ mode: 'same', prefixComparisons, rebuiltEntries: 0, offsetsComputed, metadataChanged: metaChanged, fromIndex: minChanged, changed })
      return changed
    }

    // 4) 尾部截断（新序列是旧序列前缀）：裁剪 tree（Fenwick 前缀和仍有效），不重建
    if (p === n && n < oldN) {
      for (let i = n; i < oldN; i++) {
        const k = this.keys[i]
        if (this.keyIndex.get(k) === i) this.keyIndex.delete(k)
      }
      this.keys.length = n
      this.types.length = n
      this.estimates.length = n
      this.heights.length = n
      this.trimTreeTo(n)
      let offsetsComputed = 0
      if (metaChanged > 0) {
        let minChanged = oldN
        for (let i = firstMetaChanged; i < n; i++) {
          const est = estOf(entries[i])
          this.types[i] = entries[i].type
          this.estimates[i] = est
          const key = entries[i].key
          const m = this.measured.get(key)
          if (m !== undefined) {
            if (Math.abs(m - est) < 0.25) this.measured.delete(key)
            continue
          }
          if (Math.abs(this.heights[i] - est) >= 0.005) {
            this.setHeightRaw(i, est)
            if (i < minChanged) minChanged = i
          }
        }
        if (minChanged < oldN) {
          // 旧口径 offsetsComputed 兼容
          offsetsComputed = n - minChanged
        }
      }
      this.opMaintenance = 'truncate-shrink'
      this.record({ mode: 'truncate', prefixComparisons, removedEntries: oldN - n, offsetsComputed, metadataChanged: metaChanged, fromIndex: n, changed: true })
      return true
    }

    // 5) 中间插入 / 排序 / 替换 / reset：Fenwick O(N) 线性重建；p=0（或重复 key 强制）为 full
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
    for (let i = rebuildStart; i < n; i++) {
      const e = entries[i]
      const k = e.key
      const est = estOf(e)
      this.keys[i] = k
      this.types[i] = e.type
      this.estimates[i] = est
      this.keyIndex.set(k, i)
      this.heights[i] = this.heightForEstimate(k, est)
    }
    // 前缀元数据变化（若有）也要应用；未测高度变化则记录旧口径 offsetStart
    let offsetStart = rebuildStart
    if (metaChanged > 0 && rebuildStart > 0) {
      for (let i = firstMetaChanged; i < p; i++) {
        const est = estOf(entries[i])
        this.types[i] = entries[i].type
        this.estimates[i] = est
        const key = entries[i].key
        const m = this.measured.get(key)
        if (m !== undefined) {
          if (Math.abs(m - est) < 0.25) this.measured.delete(key)
          continue
        }
        if (Math.abs(this.heights[i] - est) >= 0.005) {
          this.heights[i] = est
          if (i < offsetStart) offsetStart = i
        }
      }
    }
    this.rebuildTreeFromHeights()
    this.opMaintenance = mode === 'full' ? 'full-rebuild' : 'suffix-rebuild'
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
   * 不重建旧 entries、不复制旧数组，只 push 新 key/type/estimate/height/keyIndex + Fenwick 增量扩树。
   * 契约不成立（appendFrom 不符 / 新 key 重复）→ 退回全量 replaceEntries 并记录 fallback；
   * 返回是否发生影响渲染的变化。
   */
  appendEntries(entries: readonly VirtualListEntry[], appendFrom: number, defaultEstimate = 56): boolean {
    this.beginOp()
    const n = entries.length
    const oldN = this.keys.length
    const estOf = (e: VirtualListEntry) => (typeof e.estimatedHeight === 'number' && e.estimatedHeight > 0 ? e.estimatedHeight : defaultEstimate)
    if (appendFrom !== oldN || n < oldN || this.tree.length !== oldN + 1) {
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
    const newHeights: number[] = []
    for (let i = oldN; i < n; i++) {
      const e = entries[i]
      const k = e.key
      const est = estOf(e)
      this.keys.push(k)
      this.types.push(e.type)
      this.estimates.push(est)
      this.keyIndex.set(k, i)
      const h = this.heightForEstimate(k, est)
      this.heights.push(h)
      newHeights.push(h)
    }
    this.appendTreeFrom(oldN, newHeights)
    this.opMaintenance = 'append-incremental'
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
   * 不猜测前缀（prefixComparisons=0），重建全部 key/type/estimate/height/keyIndex + Fenwick 树并 record full。
   * 旧 measured 缓存按 key 复用（prune 仍由 resetMeasurementsForQuery 控制）。
   */
  replaceEntries(entries: readonly VirtualListEntry[], defaultEstimate = 56): boolean {
    this.beginOp()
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
        this.tree = [0]
        this.total = 0
        this.keyIndex.clear()
        this.opMaintenance = 'truncate-shrink'
      }
      this.record({ mode: had ? 'truncate' : 'none', prefixComparisons: 0, removedEntries: oldN, offsetsComputed: 0, changed: had })
      return had
    }
    this.keys.length = 0
    this.types.length = 0
    this.estimates.length = 0
    this.heights.length = 0
    this.keyIndex.clear()
    for (let i = 0; i < n; i++) {
      const e = entries[i]
      const k = e.key
      const est = estOf(e)
      this.keys[i] = k
      this.types[i] = e.type
      this.estimates[i] = est
      this.keyIndex.set(k, i)
      this.heights[i] = this.heightForEstimate(k, est)
    }
    this.rebuildTreeFromHeights()
    this.opMaintenance = 'full-rebuild'
    this.record({ mode: 'full', prefixComparisons: 0, rebuiltEntries: n, offsetsComputed: n, fromIndex: 0, changed: true })
    return true
  }

  /**
   * 批量写入实测高度（ResizeObserver）。保留 key 测量缓存；只有高度确实变化才更新 Fenwick。
   * 一次调用 = 一次结构更新。调用方在调用前取 offsetAt(anchorIndex)，调用后重新取一次，差值用于补偿 scrollTop。
   *
   * R7-02：每个实际变化条目一次 Fenwick point-add(delta)，单条 O(log N)，批量 k 条 O(k log N)；不重建 offsets。
   * R7-03：测量值等于当前 estimate（偏差 <0.25px）不写入 measured；仅偏离 estimate 的真实测量写入缓存。
   */
  applyHeights(updates: ReadonlyArray<{ key: string; height: number }>): boolean {
    this.beginOp()
    this.cumulative.heightBatches += 1
    this.cumulative.heightEntries += updates.length
    let changed = false
    let applied = 0
    let updatesCount = 0
    let skipped = 0
    let minChanged = this.keys.length
    // 同一批里同 key 重复：以最后一条为准（仍只更新一次）
    const batch = new Map<string, number>()
    for (const u of updates) {
      const h = Math.round(u.height * 100) / 100
      if (h > 0 && Number.isFinite(h)) batch.set(u.key, h)
    }
    // 防御：树不变量损坏时（不应发生）从 heights 重建；正常情况下绝不触发
    let rebuilt = false
    if (this.keys.length > 0 && (this.tree.length !== this.keys.length + 1 || this.heights.length !== this.keys.length)) {
      this.rebuildTreeFromHeights()
      rebuilt = true
    }
    for (const [key, h] of batch) {
      const idx = this.keyIndex.get(key)
      if (idx === undefined) continue
      updatesCount += 1
      const est = this.estimates[idx]
      const prevMeasured = this.measured.get(key)
      if (prevMeasured !== undefined && Math.abs(prevMeasured - h) < 0.25) {
        skipped += 1
        continue
      }
      const oldHeight = this.heights[idx]
      if (Math.abs(h - est) < 0.25) {
        // 测量值等于 estimate：不保留 measured；高度归一为 estimate（<0.25px 内的抖动不写入树）
        if (prevMeasured !== undefined) this.measured.delete(key)
        if (Math.abs(oldHeight - est) >= 0.25) {
          this.setHeightRaw(idx, est)
          changed = true
          applied += 1
          if (idx < minChanged) minChanged = idx
        } else {
          skipped += 1
        }
        continue
      }
      // 真实偏差：写入 measured 缓存
      this.measured.set(key, h)
      if (Math.abs(oldHeight - h) >= 0.25) {
        this.setHeightRaw(idx, h)
        changed = true
        applied += 1
        if (idx < minChanged) minChanged = idx
      } else {
        skipped += 1
      }
    }
    const n = this.keys.length
    const perUpdateBound = n > 0 ? Math.floor(Math.log2(n)) + 1 : 0
    // 正常 Fenwick 路径：每次 point-add 最多 floor(log2 N)+1 步；兜底整树重建最多 2n 次写
    this.opHeightUpdates = updatesCount
    this.opHeightApplied = applied
    this.opHeightSkipped = skipped
    this.opTreeUpperBound = applied * perUpdateBound + (rebuilt ? 2 * n : 0)
    this.opVisitedUpperBound = this.opTreeUpperBound
    this.opMaintenance = rebuilt ? 'height-full-rebuild' : 'height-fenwick'

    const lastHeightBatch: VirtualListHeightBatchDiag = {
      entries: updates.length,
      updates: updatesCount,
      applied,
      skipped,
      changed,
      lastUpdateMode: this.opMaintenance,
      treeNodesVisited: this.opVisited,
      treeNodesUpdated: this.opUpdated,
      aggregateUpdates: this.opUpdated,
      rebuilds: this.opRebuilds,
      offsetRebuilds: this.opOffsetRebuilds,
      offsetSuffixRecomputed: this.opSuffixRecomputed,
      treeUpperBound: this.opTreeUpperBound,
      visitedUpperBound: this.opVisitedUpperBound,
    }
    this.lastHeight = lastHeightBatch
    // 只覆写 R7 字段：旧结构字段 mode/prefixComparisons/appended/... 保持最近一次 entries 结构更新值
    this.last = {
      ...this.last,
      lastUpdateMode: this.opMaintenance,
      treeNodesVisited: this.opVisited,
      treeNodesUpdated: this.opUpdated,
      aggregateUpdates: this.opUpdated,
      rebuilds: this.opRebuilds,
      offsetRebuilds: this.opOffsetRebuilds,
      offsetSuffixRecomputed: this.opSuffixRecomputed,
      heightUpdates: updatesCount,
      heightApplied: applied,
      heightSkipped: skipped,
      treeUpperBound: this.opTreeUpperBound,
      visitedUpperBound: this.opVisitedUpperBound,
    }
    this.cumulative.heightUpdates += updatesCount
    this.cumulative.heightSkipped += skipped
    this.cumulative.treeNodesVisited += this.opVisited
    this.cumulative.treeNodesUpdated += this.opUpdated
    this.cumulative.aggregateUpdates += this.opUpdated
    this.cumulative.rebuilds += this.opRebuilds
    this.cumulative.treeRebuilds += this.opRebuilds
    this.cumulative.offsetRebuilds += this.opOffsetRebuilds
    this.cumulative.offsetSuffixRecomputed += this.opSuffixRecomputed
    if (changed) {
      this.cumulative.heightApplied += applied
      this.cumulative.heightChangedBatches += 1
      // 旧口径 offsetsComputed 兼容：Round5/6 语义为 n - minChanged；真实树计数见上方 R7 字段
      this.cumulative.offsetsComputed += n - minChanged
    }
    return changed
  }

  // ----------------------------- 内部：操作计数 / 诊断 -----------------------------
  private resetOpState(): void {
    this.opVisited = 0
    this.opUpdated = 0
    this.opRebuilds = 0
    this.opOffsetRebuilds = 0
    this.opSuffixRecomputed = 0
    this.opMaintenance = 'none'
    this.opHeightUpdates = 0
    this.opHeightApplied = 0
    this.opHeightSkipped = 0
    this.opTreeUpperBound = 0
    this.opVisitedUpperBound = 0
  }

  private beginOp(): void {
    this.resetOpState()
  }

  private record(partial: Partial<VirtualListUpdateStats>): void {
    const next: VirtualListUpdateStats = {
      ...EMPTY_UPDATE,
      lastUpdateMode: this.opMaintenance,
      treeNodesVisited: this.opVisited,
      treeNodesUpdated: this.opUpdated,
      aggregateUpdates: this.opUpdated,
      rebuilds: this.opRebuilds,
      offsetRebuilds: this.opOffsetRebuilds,
      offsetSuffixRecomputed: this.opSuffixRecomputed,
      ...partial,
    }
    this.last = next
    this.lastStructureDiag = {
      mode: next.mode,
      lastUpdateMode: next.lastUpdateMode,
      offsetsComputed: next.offsetsComputed,
      treeNodesVisited: next.treeNodesVisited,
      treeNodesUpdated: next.treeNodesUpdated,
      aggregateUpdates: next.aggregateUpdates,
      rebuilds: next.rebuilds,
      offsetRebuilds: next.offsetRebuilds,
      offsetSuffixRecomputed: next.offsetSuffixRecomputed,
    }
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
    // R7 真实树计数累计
    this.cumulative.treeNodesVisited += next.treeNodesVisited
    this.cumulative.treeNodesUpdated += next.treeNodesUpdated
    this.cumulative.aggregateUpdates += next.aggregateUpdates
    this.cumulative.rebuilds += next.rebuilds
    this.cumulative.treeRebuilds += next.rebuilds
    this.cumulative.offsetRebuilds += next.offsetRebuilds
    this.cumulative.offsetSuffixRecomputed += next.offsetSuffixRecomputed
  }

  // ----------------------------- 内部：Fenwick Tree 原语 -----------------------------
  /** 单点增量：0-based entry index；真实累加 opVisited/opUpdated。O(log N)。 */
  private fenwickAdd(index: number, delta: number): void {
    const n = this.keys.length
    let i = index + 1
    while (i <= n) {
      this.tree[i] += delta
      this.opVisited += 1
      this.opUpdated += 1
      i += i & -i
    }
  }

  /** 写入 heights[index] 并同步 Fenwick 树/total（真实计数）。 */
  private setHeightRaw(index: number, newHeight: number): void {
    const oldHeight = this.heights[index]
    const delta = normHeight(newHeight) - normHeight(oldHeight)
    this.heights[index] = newHeight
    if (delta !== 0) {
      this.total += delta
      this.fenwickAdd(index, delta)
    }
  }

  /**
   * 线性建树 O(N)：tree[i] 先取自身高度，再上推给 parent（parent<=n）。
   * 真实计入 opVisited/opUpdated（每个读写节点各一次）、opRebuilds/opOffsetRebuilds、opSuffixRecomputed=n。
   */
  private rebuildTreeFromHeights(): void {
    const n = this.keys.length
    const tree: number[] = new Array(n + 1).fill(0)
    let total = 0
    for (let i = 1; i <= n; i++) {
      const h = normHeight(this.heights[i - 1])
      total += h
      tree[i] += h
      this.opVisited += 1
      this.opUpdated += 1
      const parent = i + (i & -i)
      if (parent <= n) {
        tree[parent] += tree[i]
        this.opVisited += 1
        this.opUpdated += 1
      }
    }
    this.tree = tree
    this.total = total
    this.opRebuilds += 1
    this.opOffsetRebuilds += 1
    this.opSuffixRecomputed += n
  }

  /**
   * append 增量扩树 O(k log N)（不整树重建）：
   * 旧树 cell 1..oldN 保持不变；新 cell j∈(oldN,newN] 用
   *   [oldTotal - prefixOld(j-lowbit(j))（若区间跨旧区）] + [新区间前缀] 初始化。
   * 逐元素正确性：对任意 1<=i<=newN，tree[i] 覆盖的区间和与完整 Fenwick 一致。
   */
  private appendTreeFrom(oldN: number, newHeights: number[]): void {
    const k = newHeights.length
    if (k === 0) return
    const oldTotal = this.total
    const newN = oldN + k
    for (let i = this.tree.length; i <= newN; i++) this.tree.push(0)
    const newPrefix: number[] = new Array(k + 1).fill(0)
    for (let t = 0; t < k; t++) newPrefix[t + 1] = newPrefix[t] + normHeight(newHeights[t])
    for (let j = oldN + 1; j <= newN; j++) {
      const lowbit = j & -j
      const start = j - lowbit
      let value = 0
      if (start < oldN) {
        // (start, oldN] 的旧前缀和 = oldTotal - prefixOld(start)；旧 cell 均 <= start < oldN，未被新写入修改
        let prefixOldStart = 0
        for (let i = start; i > 0; i -= i & -i) {
          prefixOldStart += this.tree[i]
          this.opVisited += 1
        }
        value += oldTotal - prefixOldStart
      }
      const newStart = Math.max(oldN, start)
      value += newPrefix[j - oldN] - newPrefix[newStart - oldN]
      this.tree[j] = value
      this.opVisited += 1
      this.opUpdated += 1
    }
    this.total = oldTotal + newPrefix[k]
  }

  /** 截断到 n：cell 1..n 只覆盖下标 <=n，旧值仍有效；裁掉尾部并回填 total（仅 O(log N) 读）。 */
  private trimTreeTo(n: number): void {
    this.tree.length = n + 1
    let sum = 0
    for (let i = n; i > 0; i -= i & -i) {
      sum += this.tree[i]
      this.opVisited += 1
    }
    this.total = sum
  }

  /**
   * 新 entry / estimate 变更时的测量优先级：measured 优先；但 measured 与当前 estimate 已一致（<0.25px）
   * 时视为未测量并删除缓存键（R7-03 只保留真实偏差）。
   */
  private heightForEstimate(key: string, est: number): number {
    const m = this.measured.get(key)
    if (typeof m === 'number' && m > 0) {
      if (Math.abs(m - est) < 0.25) {
        this.measured.delete(key)
        return est
      }
      return m
    }
    return est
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
