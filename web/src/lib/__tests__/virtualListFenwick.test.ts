/**
 * Round7 R7-02 / R7-03 VirtualListModel Fenwick Tree 测试。
 *
 * 覆盖：
 * - 1k/5k/10k/25k：头/中/尾单条 + 批量 k=100 高度更新，真实 Fenwick 节点访问/更新计数 O(k log N) 上界；
 *   每次都与朴素 O(N) prefix-sum oracle 全量比对 offsetAt/indexAtOffset/scrollTopForIndex/visibleEntryRange。
 * - indexAtOffset binary lifting 与旧 offsets[] 二分实现逐字等价（x<0、0、重复 offset、total、>total、NaN）。
 * - append 增量扩树（逐元素正确、O(k log N)、无整树重建、measured 保留、legacy offsetsComputed 兼容）。
 * - reset/truncate/expanded/measured 保留与清理；R7-03 measured 只保留偏离 estimate 的真实测量。
 * - 旧 lastUpdate/cumulative 字段兼容 + 新 offsetDiag/memoryDiag 真实计数自洽。
 */
import { describe, expect, it } from 'vitest'
import {
  VirtualListModel,
  visibleEntryRange,
  type VirtualListEntry,
} from '../virtualList'

// ----------------------------- helpers -----------------------------
function rowEntries(n: number, opts: { prefix?: string; est?: number; start?: number } = {}): VirtualListEntry[] {
  const prefix = opts.prefix ?? 'r'
  const est = opts.est ?? 60
  const start = opts.start ?? 0
  const out: VirtualListEntry[] = []
  for (let i = start; i < start + n; i++) out.push({ key: `${prefix}:${i}`, type: 'row', estimatedHeight: est })
  return out
}

/** 行序列，并在第 at 行之后插入一个 expanded entry（key = x:r:<at>，估计高 140）。 */
function withExpanded(n: number, at: number): VirtualListEntry[] {
  const out: VirtualListEntry[] = []
  for (let i = 0; i < n; i++) {
    out.push({ key: `r:${i}`, type: 'row', estimatedHeight: 60 })
    if (i === at) out.push({ key: `x:r:${i}`, type: 'expanded', estimatedHeight: 140 })
  }
  return out
}

/** 朴素 O(N) prefix-sum oracle（旧 offsets[] 语义）。 */
function naiveOffsets(heights: number[]): { offsets: number[]; total: number } {
  const offsets: number[] = [0]
  let total = 0
  for (const h of heights) {
    total += Math.max(0, h || 0)
    offsets.push(total)
  }
  return { offsets, total }
}

function naiveOffsetAt(heights: number[], offsets: number[], total: number, index: number): number {
  if (index <= 0) return 0
  if (index >= heights.length) return total
  return offsets[Math.trunc(index)]
}

/** 旧实现（Round5/6）的 offsets[] 二分：返回满足 offsets[i] <= offset 的最大 i（钳制 [0,n-1]）。 */
function naiveIndexAtOffset(heights: number[], offsets: number[], total: number, offset: number): number {
  const n = heights.length
  if (!n) return 0
  if (offset <= 0) return 0
  if (offset >= total) return n - 1
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offsets[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

function naiveScrollTopForIndex(
  heights: number[],
  offsets: number[],
  total: number,
  index: number,
  viewportHeight: number,
  align: 'start' | 'center' | 'end',
): number {
  const n = heights.length
  if (!n) return 0
  const i = Math.max(0, Math.min(n - 1, Math.trunc(index)))
  const top = offsets[i]
  const h = heights[i]
  const vh = Math.max(1, viewportHeight)
  let target = top
  if (align === 'center') target = top - Math.max(0, (vh - h) / 2)
  else if (align === 'end') target = top + h - vh
  return Math.max(0, Math.min(Math.max(0, total - vh), target))
}

/**
 * 全量 oracle 比对：count/totalHeight/heightAt 全部下标；offsetAt 含越界；
 * indexAtOffset 每个边界（offset[i]、offset[i]+0.5、负/total/>total/NaN）；scrollTopForIndex 抽样三种对齐；
 * visibleEntryRange 抽样。用 bad 列表一次性断言，避免大量 expect 开销。
 */
function checkGeometry(model: VirtualListModel, heights: number[]): void {
  const n = heights.length
  const { offsets, total } = naiveOffsets(heights)
  const bad: string[] = []
  if (model.count !== n) bad.push(`count: got ${model.count} exp ${n}`)
  if (Math.abs(model.totalHeight - total) > 1e-6) bad.push(`totalHeight: got ${model.totalHeight} exp ${total}`)
  for (let i = 0; i < n; i += 1) {
    if (Math.abs(model.heightAt(i) - heights[i]) > 1e-6) bad.push(`heightAt(${i}): got ${model.heightAt(i)} exp ${heights[i]}`)
  }
  for (let i = -2; i <= n + 2; i += 1) {
    const exp = naiveOffsetAt(heights, offsets, total, i)
    const got = model.offsetAt(i)
    if (Math.abs(got - exp) > 1e-6) bad.push(`offsetAt(${i}): got ${got} exp ${exp}`)
  }
  for (let i = 0; i < n; i += 1) {
    const cands = [offsets[i], offsets[i] + 0.5, offsets[i] - 0.001]
    for (const x of cands) {
      const exp = naiveIndexAtOffset(heights, offsets, total, x)
      const got = model.indexAtOffset(x)
      if (got !== exp) bad.push(`indexAtOffset(${x}): got ${got} exp ${exp} (i=${i})`)
    }
  }
  for (const x of [total - 0.001, total, total + 0.5, total * 2 + 10, -1e9, -0.5, 0, NaN]) {
    const exp = naiveIndexAtOffset(heights, offsets, total, x)
    const got = model.indexAtOffset(x)
    if (got !== exp) bad.push(`indexAtOffset(boundary ${x}): got ${got} exp ${exp}`)
  }
  const scrollStep = Math.max(1, Math.floor(n / 60))
  for (let i = 0; i < n; i += scrollStep) {
    for (const align of ['start', 'center', 'end'] as const) {
      for (const vh of [560, 844, Math.max(1, heights[i] * 3)]) {
        const exp = naiveScrollTopForIndex(heights, offsets, total, i, vh, align)
        const got = model.scrollTopForIndex(i, vh, align)
        if (Math.abs(got - exp) > 1e-6) bad.push(`scrollTopForIndex(${i},${vh},${align}): got ${got} exp ${exp}`)
      }
    }
  }
  for (const scrollTop of [0, 1, Math.floor(total / 3), Math.floor(total / 2), Math.max(0, total - 600), total + 100]) {
    for (const vh of [560, 844]) {
      const top = Math.max(0, scrollTop)
      const bottom = Math.min(total, top + Math.max(1, vh))
      const expStart = naiveIndexAtOffset(heights, offsets, total, top)
      let expEnd = naiveIndexAtOffset(heights, offsets, total, Math.max(0, bottom - 0.001))
      if (expEnd < expStart) expEnd = expStart
      const got = visibleEntryRange(model, scrollTop, vh)
      if (got.start !== expStart || got.end !== expEnd) bad.push(`visibleEntryRange(${scrollTop},${vh}): got ${JSON.stringify(got)} exp {${expStart},${expEnd}}`)
      const r = model.range(scrollTop, vh, 420)
      const topBound = Math.max(0, top - 420)
      const bottomBound = Math.min(total, bottom + 420)
      if (offsets[r.start] > topBound + 1e-6) bad.push(`range start offset ${offsets[r.start]} > ${topBound}`)
      const endOffset = r.end >= n ? total : offsets[r.end]
      if (endOffset + 1e-6 < bottomBound) bad.push(`range end offset ${endOffset} < ${bottomBound}`)
      if (r.start < 0 || r.end > n || r.start > r.end) bad.push(`range invalid ${JSON.stringify(r)}`)
    }
  }
  expect(bad.slice(0, 10)).toEqual([])
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ----------------------------- tests -----------------------------
describe('R7-02 Fenwick：1k/5k/10k/25k 头/中/尾单条+批量高度更新', () => {
  for (const N of [1000, 5000, 10000, 25000]) {
    it(`N=${N}：单条 O(log N)、批量 k=100 O(k log N)，真实节点计数 + 与 naive oracle 全量一致`, () => {
      const model = new VirtualListModel()
      const heights = new Array<number>(N).fill(60)
      model.replaceEntries(rowEntries(N), 60)
      checkGeometry(model, heights)

      const perUpdate = Math.floor(Math.log2(N)) + 1
      const baseDiag = model.offsetDiag
      expect(baseDiag.structure).toBe('fenwick')
      expect(baseDiag.n).toBe(N)
      expect(baseDiag.treeSize).toBe(N + 1)
      expect(baseDiag.lastStructureMode).toBe('full')
      expect(baseDiag.lastUpdateMode).toBe('full-rebuild')
      expect(baseDiag.cumulative.rebuilds).toBe(1)
      expect(baseDiag.cumulative.offsetRebuilds).toBe(1)
      expect(baseDiag.cumulative.offsetSuffixRecomputed).toBe(N)
      expect(baseDiag.lastHeightBatch.treeNodesVisited).toBe(0)

      // ---- 单条：头 / 中 / 尾 ----
      const singles: Array<{ idx: number; h: number; at: string }> = [
        { idx: 0, h: 91, at: 'head' },
        { idx: N >> 1, h: 123, at: 'mid' },
        { idx: N - 1, h: 77, at: 'tail' },
      ]
      for (const s of singles) {
        const key = model.keyAt(s.idx)
        expect(key).not.toBeNull()
        const modeBefore = model.lastUpdate.mode
        const offsetsBefore = model.lastUpdate.offsetsComputed
        const cumulativeBefore = model.getUpdateStats().cumulative
        const changed = model.applyHeights([{ key: key as string, height: s.h }])
        expect(changed).toBe(true)
        heights[s.idx] = s.h
        const d = model.offsetDiag
        expect(d.lastHeightBatch).toMatchObject({
          entries: 1,
          updates: 1,
          applied: 1,
          skipped: 0,
          changed: true,
          lastUpdateMode: 'height-fenwick',
          rebuilds: 0,
          offsetRebuilds: 0,
          offsetSuffixRecomputed: 0,
        })
        expect(d.treeNodesVisited).toBeGreaterThanOrEqual(1)
        expect(d.treeNodesVisited).toBeLessThanOrEqual(perUpdate)
        expect(d.treeNodesUpdated).toBe(d.treeNodesVisited)
        expect(d.aggregateUpdates).toBe(d.treeNodesVisited)
        expect(d.treeUpperBound).toBe(perUpdate)
        expect(d.visitedUpperBound).toBe(perUpdate)
        // 真实计数：本次累计增量 === diag 单批计数
        const cumulativeAfter = model.getUpdateStats().cumulative
        expect(cumulativeAfter.treeNodesVisited - cumulativeBefore.treeNodesVisited).toBe(d.treeNodesVisited)
        expect(cumulativeAfter.treeNodesUpdated - cumulativeBefore.treeNodesUpdated).toBe(d.treeNodesVisited)
        expect(cumulativeAfter.aggregateUpdates - cumulativeBefore.aggregateUpdates).toBe(d.treeNodesVisited)
        expect(cumulativeAfter.heightApplied - cumulativeBefore.heightApplied).toBe(1)
        expect(cumulativeAfter.heightBatches - cumulativeBefore.heightBatches).toBe(1)
        expect(cumulativeAfter.rebuilds - cumulativeBefore.rebuilds).toBe(0)
        expect(cumulativeAfter.offsetRebuilds - cumulativeBefore.offsetRebuilds).toBe(0)
        expect(cumulativeAfter.offsetSuffixRecomputed - cumulativeBefore.offsetSuffixRecomputed).toBe(0)
        // 旧结构字段不被 applyHeights 覆盖
        expect(model.lastUpdate.mode).toBe(modeBefore)
        expect(model.lastUpdate.offsetsComputed).toBe(offsetsBefore)
        expect(model.lastUpdate.lastUpdateMode).toBe('height-fenwick')
        expect(model.lastUpdate.treeNodesVisited).toBe(d.treeNodesVisited)
        expect(model.lastUpdate.aggregateUpdates).toBe(d.treeNodesVisited)
        expect(model.lastUpdate.heightApplied).toBe(1)
        // 无 O(N) 重建：N=1000 时 perUpdate=10 << N
        expect(d.treeNodesVisited).toBeLessThan(N)
        checkGeometry(model, heights)
      }

      // ---- 批量 k=100：头 10、中 10、尾 10 + 70 个确定性随机下标，高度均偏离估计 60 ----
      const idxSet = new Set<number>()
      for (let i = 0; i < 10; i += 1) idxSet.add(i)
      for (let i = 0; i < 10; i += 1) idxSet.add((N >> 1) - 5 + i)
      for (let i = 0; i < 10; i += 1) idxSet.add(N - 1 - i)
      const rnd = mulberry32(0x5eed + N)
      while (idxSet.size < 100) idxSet.add(Math.floor(rnd() * N))
      const hVals = [40, 53, 66, 79, 92, 105, 118, 131, 144, 157, 170]
      const batchIndices = Array.from(idxSet)
      const updates = batchIndices.map((idx, t) => {
        const h = hVals[(idx + t) % hVals.length]
        heights[idx] = h
        const key = model.keyAt(idx)
        return { key: key as string, height: h }
      })
      const cumBeforeBatch = model.getUpdateStats().cumulative
      const modeBeforeBatch = model.lastUpdate.mode
      const offsetsBeforeBatch = model.lastUpdate.offsetsComputed
      const changed = model.applyHeights(updates)
      expect(changed).toBe(true)
      const d = model.offsetDiag
      expect(d.lastHeightBatch).toMatchObject({
        entries: 100,
        updates: 100,
        applied: 100,
        skipped: 0,
        changed: true,
        lastUpdateMode: 'height-fenwick',
        rebuilds: 0,
        offsetRebuilds: 0,
        offsetSuffixRecomputed: 0,
      })
      expect(d.treeNodesVisited).toBeGreaterThanOrEqual(100)
      expect(d.treeNodesVisited).toBeLessThanOrEqual(100 * perUpdate)
      expect(d.treeNodesVisited).toBeLessThan(N) // 25k 时 ≤1500 << 25000：绝无后缀 O(N) 重算
      expect(d.treeNodesUpdated).toBe(d.treeNodesVisited)
      expect(d.aggregateUpdates).toBe(d.treeNodesVisited)
      expect(d.treeUpperBound).toBe(100 * perUpdate)
      const cumAfterBatch = model.getUpdateStats().cumulative
      expect(cumAfterBatch.treeNodesVisited - cumBeforeBatch.treeNodesVisited).toBe(d.treeNodesVisited)
      expect(cumAfterBatch.treeNodesUpdated - cumBeforeBatch.treeNodesUpdated).toBe(d.treeNodesVisited)
      expect(cumAfterBatch.aggregateUpdates - cumBeforeBatch.aggregateUpdates).toBe(d.treeNodesVisited)
      expect(cumAfterBatch.offsetRebuilds - cumBeforeBatch.offsetRebuilds).toBe(0)
      expect(cumAfterBatch.offsetSuffixRecomputed - cumBeforeBatch.offsetSuffixRecomputed).toBe(0)
      expect(cumAfterBatch.heightApplied - cumBeforeBatch.heightApplied).toBe(100)
      expect(model.lastUpdate.mode).toBe(modeBeforeBatch)
      expect(model.lastUpdate.offsetsComputed).toBe(offsetsBeforeBatch)
      expect(model.lastUpdate.heightUpdates).toBe(100)
      expect(model.lastUpdate.heightApplied).toBe(100)
      expect(model.lastUpdate.heightSkipped).toBe(0)
      checkGeometry(model, heights)

      // 累计：只有初始 replace 的 1 次整树重建；4 个高度批均未重建
      expect(model.offsetDiag.cumulative.rebuilds).toBe(1)
      expect(model.offsetDiag.cumulative.offsetRebuilds).toBe(1)
      expect(model.offsetDiag.cumulative.offsetSuffixRecomputed).toBe(N)
      expect(model.offsetDiag.cumulative.heightBatches).toBe(4)
      expect(model.offsetDiag.cumulative.heightApplied).toBe(103)
    }, 120000)
  }
})

describe('R7-02 indexAtOffset：Fenwick binary lifting 与旧 offsets[] 二分逐字等价', () => {
  it('x<0 / 0 / 重复 offset / total / >total / NaN 全部与旧实现一致；offsetAt 钳制一致', () => {
    const model = new VirtualListModel()
    // 每 7 条一个 10px 行，其余高度 0（defaultEstimate=0）→ 大量重复 offset（10,10,10,...）
    const list: VirtualListEntry[] = []
    for (let i = 0; i < 1000; i += 1) {
      list.push(i % 7 === 0 ? { key: `z:${i}`, type: 'row', estimatedHeight: 10 } : { key: `z:${i}`, type: 'row' })
    }
    model.replaceEntries(list, 0)
    const heights = list.map((e) => (typeof e.estimatedHeight === 'number' && e.estimatedHeight > 0 ? e.estimatedHeight : 0))
    const { offsets, total } = naiveOffsets(heights)
    expect(total).toBe(1430) // floor((999)/7)+1 = 143 个 10px
    const bad: string[] = []
    const xs: number[] = [-1e9, -10, -1, -0.001, 0, 0.001]
    for (let x = 0; x <= total + 2; x += 1) xs.push(x)
    for (const x of [total - 0.5, total - 0.001, total, total + 0.001, total + 0.5, total * 3, NaN]) xs.push(x)
    for (const x of xs) {
      const exp = naiveIndexAtOffset(heights, offsets, total, x)
      const got = model.indexAtOffset(x)
      if (got !== exp) bad.push(`indexAtOffset(${x}): got ${got} exp ${exp}`)
    }
    expect(bad).toEqual([])
    // 重复 offset 取最后一个匹配下标：offset=10 时最后一个 offsets[i]<=10 的下标是 7（0-based）
    expect(model.indexAtOffset(10)).toBe(7)
    expect(naiveIndexAtOffset(heights, offsets, total, 10)).toBe(7)
    expect(model.indexAtOffset(10.001)).toBe(7)
    expect(model.indexAtOffset(20)).toBe(14) // 每 7 条 10px：offset 20 落在 14..20 的 0 高区间，取最后匹配 14（与旧二分一致）
    // offsetAt 边界
    expect(model.offsetAt(-1)).toBe(0)
    expect(model.offsetAt(0)).toBe(0)
    for (let i = 0; i <= 1000; i += 1) expect(model.offsetAt(i)).toBe(naiveOffsetAt(heights, offsets, total, i))
    expect(model.offsetAt(1000)).toBe(total)
    expect(model.offsetAt(1001)).toBe(total)
    expect(model.offsetAt(99999)).toBe(total)
    // 空模型安全
    const empty = new VirtualListModel()
    expect(empty.indexAtOffset(0)).toBe(0)
    expect(empty.indexAtOffset(-5)).toBe(0)
    expect(empty.indexAtOffset(123)).toBe(0)
    expect(empty.offsetAt(0)).toBe(0)
    expect(empty.offsetAt(5)).toBe(0)
    expect(empty.scrollTopForIndex(5, 560)).toBe(0)
    expect(empty.range(0, 560)).toEqual({ start: 0, end: 0 })
    // 对含 0 高度的树应用真实测量后仍与 oracle 一致
    const heights2 = heights.slice()
    model.applyHeights([{ key: 'z:1', height: 25 }, { key: 'z:8', height: 35 }])
    heights2[1] = 25
    heights2[8] = 35
    checkGeometry(model, heights2)
  })
})

describe('R7-03 measured 缓存：只保留偏离 estimate 的真实测量', () => {
  it('等于 estimate 不写入 measured、偏差<0.25 忽略、回落 estimate 删除缓存且高度归一', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(12, { est: 60 }), 60)
    const heights = new Array<number>(12).fill(60)

    // 60 === estimate：不写 measured、不改变高度、树访问 0
    expect(model.applyHeights([{ key: 'r:0', height: 60 }])).toBe(false)
    expect(model.measuredKeyCount).toBe(0)
    expect(model.measuredHeight('r:0')).toBeNull()
    expect(model.offsetDiag.lastHeightBatch).toMatchObject({
      entries: 1,
      updates: 1,
      applied: 0,
      skipped: 1,
      changed: false,
      lastUpdateMode: 'height-fenwick',
      treeNodesVisited: 0,
      treeNodesUpdated: 0,
      aggregateUpdates: 0,
      rebuilds: 0,
      offsetRebuilds: 0,
      offsetSuffixRecomputed: 0,
    })
    expect(model.heightAt(0)).toBe(60)

    // 60.1：与 estimate 偏差 <0.25 → 视为 estimate（不写 measured、树访问 0）
    expect(model.applyHeights([{ key: 'r:0', height: 60.1 }])).toBe(false)
    expect(model.measuredKeyCount).toBe(0)
    expect(model.heightAt(0)).toBe(60)
    expect(model.offsetDiag.lastHeightBatch.treeNodesVisited).toBe(0)

    // 90：真实偏差 → 写 measured + 点更新
    expect(model.applyHeights([{ key: 'r:0', height: 90 }])).toBe(true)
    expect(model.measuredKeyCount).toBe(1)
    expect(model.measuredHeight('r:0')).toBe(90)
    expect(model.heightAt(0)).toBe(90)
    const perUpdate = Math.floor(Math.log2(12)) + 1
    expect(model.offsetDiag.lastHeightBatch.treeNodesVisited).toBeGreaterThanOrEqual(1)
    expect(model.offsetDiag.lastHeightBatch.treeNodesVisited).toBeLessThanOrEqual(perUpdate)
    heights[0] = 90
    checkGeometry(model, heights)

    // 90.1：与已测 90 差 <0.25 → 抖动忽略，measured 仍 90
    expect(model.applyHeights([{ key: 'r:0', height: 90.1 }])).toBe(false)
    expect(model.measuredHeight('r:0')).toBe(90)
    expect(model.heightAt(0)).toBe(90)
    expect(model.offsetDiag.lastHeightBatch.treeNodesVisited).toBe(0)

    // 回落 estimate：删除 measured，高度归一 estimate
    expect(model.applyHeights([{ key: 'r:0', height: 60 }])).toBe(true)
    expect(model.measuredKeyCount).toBe(0)
    expect(model.measuredHeight('r:0')).toBeNull()
    expect(model.heightAt(0)).toBe(60)
    expect(model.offsetDiag.lastHeightBatch).toMatchObject({ updates: 1, applied: 1, skipped: 0, changed: true })
    expect(model.offsetDiag.lastHeightBatch.treeNodesVisited).toBeGreaterThanOrEqual(1)
    heights[0] = 60
    checkGeometry(model, heights)

    // 批内重复取最后值；未知 key/非法高度忽略；旧 measured 抖动忽略
    expect(model.applyHeights([{ key: 'r:1', height: 100 }, { key: 'r:1', height: 110 }, { key: 'nope', height: 999 }, { key: 'r:2', height: 0 }])).toBe(true)
    expect(model.heightAt(1)).toBe(110)
    expect(model.measuredHeight('r:1')).toBe(110)
    expect(model.measuredKeyCount).toBe(1)
    expect(model.offsetDiag.lastHeightBatch).toMatchObject({ entries: 4, updates: 1, applied: 1, skipped: 0 })
    expect(model.offsetDiag.lastHeightBatch.treeNodesVisited).toBeLessThanOrEqual(perUpdate)
    heights[1] = 110
    checkGeometry(model, heights)
    // 未知 key / 非法 / 等于 estimate（无变化）整批 → false，树访问 0
    expect(model.applyHeights([{ key: 'missing', height: 50 }, { key: 'r:2', height: -10 }, { key: 'r:3', height: 60 }])).toBe(false)
    expect(model.offsetDiag.lastHeightBatch).toMatchObject({ entries: 3, updates: 1, applied: 0, skipped: 1, changed: false })
    expect(model.offsetDiag.lastHeightBatch.treeNodesVisited).toBe(0)
    checkGeometry(model, heights)
  })

  it('estimate 更新：measured 偏差保留；已与新 estimate 一致的 measured 回收；未测量行跟随新 estimate', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(20, { est: 60 }), 60)
    const heights = new Array<number>(20).fill(60)
    model.applyHeights([{ key: 'r:0', height: 90 }, { key: 'r:5', height: 90 }, { key: 'r:10', height: 90 }])
    heights[0] = 90
    heights[5] = 90
    heights[10] = 90
    expect(model.measuredKeyCount).toBe(3)
    checkGeometry(model, heights)

    const next = rowEntries(20).map((e) => ({ ...e }))
    next[0].estimatedHeight = 130 // measured 90 偏离 130 → 保留 90
    next[5].estimatedHeight = 90.1 // measured 90 与 90.1 差 <0.25 → 回收缓存，高度不变
    next[10].estimatedHeight = 80 // measured 90 偏离 80 → 保留 90
    next[12].estimatedHeight = 80 // 未测量：60 → 80 点更新
    const cumBefore = model.getUpdateStats().cumulative
    expect(model.setEntries(next, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({
      mode: 'same',
      prefixComparisons: 20,
      rebuiltEntries: 0,
      offsetsComputed: 20 - 12, // 旧口径兼容：n - minChanged（仅 r:12 实际变化）
      metadataChanged: 4,
      fromIndex: 12,
      changed: true,
    })
    expect(model.lastUpdate.lastUpdateMode).toBe('same-point-update')
    const st = model.offsetDiag.lastStructure
    expect(st.mode).toBe('same')
    expect(st.lastUpdateMode).toBe('same-point-update')
    expect(st.rebuilds).toBe(0)
    expect(st.offsetRebuilds).toBe(0)
    expect(st.offsetSuffixRecomputed).toBe(0)
    expect(st.treeNodesVisited).toBeLessThanOrEqual(Math.floor(Math.log2(20)) + 1) // 仅 r:12 一次点更新
    expect(st.aggregateUpdates).toBe(st.treeNodesVisited)
    expect(model.offsetDiag.lastUpdateMode).toBe('same-point-update')
    expect(model.getUpdateStats().cumulative.treeNodesVisited - cumBefore.treeNodesVisited).toBe(st.treeNodesVisited)
    expect(model.heightAt(0)).toBe(90)
    expect(model.heightAt(5)).toBe(90) // 高度不变（仍在 90±0.25 内）
    expect(model.heightAt(10)).toBe(90)
    expect(model.heightAt(12)).toBe(80)
    expect(model.measuredKeyCount).toBe(2) // r:0, r:10；r:5 回收
    expect(model.measuredHeight('r:5')).toBeNull()
    heights[12] = 80
    checkGeometry(model, heights)

    // r:5 现已“未测量”：下一次 estimate 变化跟随新 estimate（不会停留在旧测量 90）
    const next2 = next.map((e) => ({ ...e }))
    next2[5].estimatedHeight = 120
    expect(model.setEntries(next2, 60)).toBe(true)
    expect(model.heightAt(5)).toBe(120)
    expect(model.measuredKeyCount).toBe(2)
    heights[5] = 120
    checkGeometry(model, heights)
  })

  it('reset / prune / clear / release 生命周期：measured 有界、高度不被 prune 改变、release 释放全部结构', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(100), 60)
    const heights = new Array<number>(100).fill(60)
    model.applyHeights([{ key: 'r:0', height: 90 }, { key: 'r:50', height: 70 }])
    heights[0] = 90
    heights[50] = 70
    expect(model.measuredKeyCount).toBe(2)
    checkGeometry(model, heights)

    // 新查询：30 个 q 行 + 保留的 r:50 + 19 个 q2 行（共 50）
    const next: VirtualListEntry[] = [
      ...rowEntries(30, { prefix: 'q' }),
      { key: 'r:50', type: 'row', estimatedHeight: 60 },
      ...rowEntries(19, { prefix: 'q2' }),
    ]
    model.setEntries(next, 60)
    expect(model.lastUpdate.mode).toBe('full')
    expect(model.lastUpdate.lastUpdateMode).toBe('full-rebuild')
    expect(model.offsetDiag.lastStructure.rebuilds).toBe(1)
    expect(model.offsetDiag.lastStructure.offsetRebuilds).toBe(1)
    expect(model.offsetDiag.lastStructure.offsetSuffixRecomputed).toBe(50)
    const heights2 = new Array<number>(50).fill(60)
    heights2[30] = 70 // r:50 的 measured 被复用
    expect(model.heightAt(30)).toBe(70)
    expect(model.measuredKeyCount).toBe(2) // r:0 尚未 prune（measured 缓存仅显式 prune/reset 清理）
    checkGeometry(model, heights2)

    // resetMeasurementsForQuery：只保留新 entries 中的 key → 删 r:0
    expect(model.resetMeasurementsForQuery(next)).toBe(1)
    expect(model.measuredKeyCount).toBe(1)
    expect(model.measuredHeight('r:50')).toBe(70)
    expect(model.measuredHeight('r:0')).toBeNull()
    // prune 不清除/不回退已生效高度
    expect(model.heightAt(30)).toBe(70)
    checkGeometry(model, heights2)
    expect(model.pruneMeasuredToKeys(new Set(['q:0']))).toBe(1)
    expect(model.measuredKeyCount).toBe(0)
    expect(model.heightAt(30)).toBe(70)
    checkGeometry(model, heights2)

    // clearMeasured：只清缓存，不改变当前高度；之后 estimate 变化按未测量处理
    model.applyHeights([{ key: 'q:1', height: 95 }])
    expect(model.measuredKeyCount).toBe(1)
    heights2[1] = 95
    checkGeometry(model, heights2)
    model.clearMeasured()
    expect(model.measuredKeyCount).toBe(0)
    expect(model.heightAt(1)).toBe(95)
    const estChanged = next.map((e) => ({ ...e }))
    estChanged[1] = { ...estChanged[1], estimatedHeight: 75 }
    model.setEntries(estChanged, 60)
    expect(model.heightAt(1)).toBe(75) // 缓存已清 → 跟随新 estimate
    heights2[1] = 75
    checkGeometry(model, heights2)

    // memoryDiag 与实际结构尺寸一致
    const mem = model.memoryDiag
    expect(mem).toMatchObject({ n: 50, keys: 50, types: 50, estimates: 50, heights: 50, treeCells: 51, offsetsArray: 0, keyIndex: 50 })
    expect(mem.measuredKeys).toBe(mem.measuredMapSize)

    // release：释放全部数组/Map/tree/measured，几何 API 安全
    model.release()
    expect(model.count).toBe(0)
    expect(model.totalHeight).toBe(0)
    expect(model.measuredKeyCount).toBe(0)
    expect(model.measuredSnapshot()).toEqual({})
    expect(model.lastUpdate.mode).toBe('none')
    expect(model.lastUpdate.lastUpdateMode).toBe('none')
    expect(model.offsetDiag).toMatchObject({ structure: 'fenwick', n: 0, treeSize: 1, lastUpdateMode: 'none', lastStructureMode: 'none', treeNodesVisited: 0 })
    expect(model.memoryDiag).toMatchObject({ n: 0, keys: 0, types: 0, estimates: 0, heights: 0, treeCells: 1, offsetsArray: 0, keyIndex: 0, measuredKeys: 0, measuredMapSize: 0 })
    expect(model.offsetAt(0)).toBe(0)
    expect(model.offsetAt(10)).toBe(0)
    expect(model.indexAtOffset(50)).toBe(0)
    expect(model.scrollTopForIndex(3, 560)).toBe(0)
    expect(model.range(0, 560)).toEqual({ start: 0, end: 0 })
    expect(visibleEntryRange(model, 100, 560)).toEqual({ start: 0, end: 0 })
    expect(model.applyHeights([{ key: 'q:0', height: 99 }])).toBe(false)
  })
})

describe('R7-02 append 增量扩树：不整树重建、O(k log N)、逐元素正确', () => {
  it('任意 chunk 边界（非 2 的幂 oldN）appendEntries 增量树逐元素初始化正确；measured 保留', () => {
    const model = new VirtualListModel()
    const entries: VirtualListEntry[] = rowEntries(100)
    const heights = new Array<number>(100).fill(60)
    model.replaceEntries(entries, 60)
    model.applyHeights([{ key: 'r:0', height: 90 }, { key: 'r:50', height: 77 }])
    heights[0] = 90
    heights[50] = 77
    checkGeometry(model, heights)

    const sizes = [1, 3, 2, 5, 7, 4, 8, 16, 1, 31, 2, 13]
    for (const k of sizes) {
      const oldN = entries.length
      entries.push(...rowEntries(k, { prefix: 'r', start: oldN }))
      heights.push(...new Array<number>(k).fill(60))
      const before = model.getUpdateStats().cumulative
      expect(model.appendEntries(entries, oldN, 60)).toBe(true)
      expect(model.lastUpdate).toMatchObject({
        mode: 'append',
        prefixComparisons: 0,
        appended: k,
        rebuiltEntries: 0,
        offsetsComputed: k,
        metadataChanged: 0,
        fromIndex: oldN,
        changed: true,
      })
      expect(model.lastUpdate.lastUpdateMode).toBe('append-incremental')
      const st = model.offsetDiag.lastStructure
      expect(st.mode).toBe('append')
      expect(st.lastUpdateMode).toBe('append-incremental')
      expect(st.rebuilds).toBe(0)
      expect(st.offsetRebuilds).toBe(0)
      expect(st.offsetSuffixRecomputed).toBe(0)
      const after = model.getUpdateStats().cumulative
      expect(after.rebuilds - before.rebuilds).toBe(0)
      expect(after.offsetRebuilds - before.offsetRebuilds).toBe(0)
      expect(after.offsetSuffixRecomputed - before.offsetSuffixRecomputed).toBe(0)
      // 每新增 cell 至多 1 次旧前缀读 + 1 次写 → visited ≤ k*(floor(log2 newN)+2)；updated ≥ k（每 cell 写一次）
      const per = Math.floor(Math.log2(entries.length)) + 1
      expect(after.treeNodesVisited - before.treeNodesVisited).toBeLessThanOrEqual(k * (per + 1))
      expect(after.treeNodesUpdated - before.treeNodesUpdated).toBeGreaterThanOrEqual(k)
      expect(after.treeNodesVisited - before.treeNodesVisited).toBe(st.treeNodesVisited)
      expect(after.treeNodesUpdated - before.treeNodesUpdated).toBe(st.treeNodesUpdated)
      checkGeometry(model, heights)
    }
    expect(model.count).toBe(entries.length)
    expect(model.heightAt(0)).toBe(90)
    expect(model.heightAt(50)).toBe(77)
    expect(model.measuredKeyCount).toBe(2)
    expect(model.offsetDiag.cumulative.offsetRebuilds).toBe(1) // 仅初始 replaceEntries 整树重建
    expect(model.offsetDiag.cumulative.offsetSuffixRecomputed).toBe(100)
  })

  it('25k@50：连续 appendEntries 不整树重建（rebuilds=0），累计树更新 O(N log N)、total/geometry 与 oracle 一致', () => {
    const model = new VirtualListModel()
    const entries: VirtualListEntry[] = rowEntries(100)
    const heights = new Array<number>(100).fill(60)
    model.replaceEntries(entries, 60)
    model.applyHeights([{ key: 'r:0', height: 90 }, { key: 'r:50', height: 77 }])
    heights[0] = 90
    heights[50] = 77
    const initialCum = model.getUpdateStats().cumulative
    expect(initialCum.offsetRebuilds).toBe(1)
    expect(initialCum.offsetSuffixRecomputed).toBe(100)

    const target = 25000
    let batches = 0
    while (entries.length < target) {
      const oldN = entries.length
      const k = Math.min(50, target - oldN)
      entries.push(...rowEntries(k, { prefix: 'r', start: oldN }))
      heights.push(...new Array<number>(k).fill(60))
      const before = model.getUpdateStats().cumulative
      expect(model.appendEntries(entries, oldN, 60)).toBe(true)
      batches += 1
      const after = model.getUpdateStats().cumulative
      expect(after.offsetRebuilds - before.offsetRebuilds).toBe(0)
      expect(after.offsetSuffixRecomputed - before.offsetSuffixRecomputed).toBe(0)
      expect(after.rebuilds - before.rebuilds).toBe(0)
      expect(model.lastUpdate.lastUpdateMode).toBe('append-incremental')
      expect(model.lastUpdate.prefixComparisons).toBe(0)
      expect(model.lastUpdate.offsetsComputed).toBe(k)
      expect(model.lastUpdate.rebuiltEntries).toBe(0)
      expect(after.treeNodesVisited - before.treeNodesVisited).toBeLessThanOrEqual(k * (Math.floor(Math.log2(entries.length)) + 2))
      if (entries.length % 5000 === 0) checkGeometry(model, heights)
    }
    expect(entries.length).toBe(25000)
    expect(batches).toBe(498) // (25000-100)/50
    checkGeometry(model, heights)
    const cum = model.getUpdateStats().cumulative
    expect(model.lastUpdate.mode).toBe('append')
    expect(model.lastUpdate.lastUpdateMode).toBe('append-incremental')
    expect(cum.offsetRebuilds).toBe(1) // 只有初始 replaceEntries
    expect(cum.offsetSuffixRecomputed).toBe(100)
    expect(cum.rebuilds).toBe(1)
    expect(cum.appends).toBe(498) // 只有 498 次显式 appendEntries；初始 replaceEntries 不计 append
    expect(cum.explicitAppends).toBe(498)
    expect(model.count).toBe(25000)
    expect(model.heightAt(0)).toBe(90)
    expect(model.heightAt(50)).toBe(77)
    expect(model.measuredKeyCount).toBe(2)
    // 真实累计量级：O(N log N)（~N*15），远小于每批整树重建的 O(N*500)
    expect(cum.treeNodesUpdated).toBeLessThan(25000 * 20)
    expect(cum.treeNodesUpdated).toBeGreaterThanOrEqual(25000)
    expect(cum.treeNodesVisited).toBeGreaterThanOrEqual(cum.treeNodesUpdated)
    expect(cum.treeNodesVisited).toBeLessThan(25000 * 30)
  }, 120000)

  it('setEntries append：增量扩树 + 前缀 estimate 变化点更新（不整树重建）；legacy offsetsComputed 兼容', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(200), 60)
    const heights = new Array<number>(200).fill(60)
    model.applyHeights([{ key: 'r:5', height: 88 }])
    heights[5] = 88
    const entries = rowEntries(300).map((e) => ({ ...e }))
    entries[5].estimatedHeight = 130 // measured 88 偏离 130 → 保留 88（不覆盖实测）
    entries[10].estimatedHeight = 80 // 未测 → 60→80 点更新
    entries[150].estimatedHeight = 80
    const oracle = new Array<number>(300).fill(60)
    oracle[5] = 88
    oracle[10] = 80
    oracle[150] = 80
    const before = model.getUpdateStats().cumulative
    expect(model.setEntries(entries, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({
      mode: 'append',
      prefixComparisons: 200,
      appended: 100,
      rebuiltEntries: 0,
      // 旧口径：新增 100 + (n - metaMin=5)
      offsetsComputed: 100 + (300 - 5),
      metadataChanged: 3,
      fromIndex: 200,
      changed: true,
    })
    expect(model.lastUpdate.lastUpdateMode).toBe('append-incremental')
    const st = model.offsetDiag.lastStructure
    expect(st.mode).toBe('append')
    expect(st.rebuilds).toBe(0)
    expect(st.offsetRebuilds).toBe(0)
    expect(st.offsetSuffixRecomputed).toBe(0)
    const after = model.getUpdateStats().cumulative
    expect(after.rebuilds - before.rebuilds).toBe(0)
    expect(after.offsetRebuilds - before.offsetRebuilds).toBe(0)
    expect(after.offsetSuffixRecomputed - before.offsetSuffixRecomputed).toBe(0)
    expect(after.offsetsComputed - before.offsetsComputed).toBe(100 + (300 - 5)) // legacy 保留
    // 真实树写入：扩树 100 个新 cell + 2 个未测 estimate 点更新；绝不是 300 项整树重建（~600 次写）
    const per = Math.floor(Math.log2(300)) + 1
    expect(after.treeNodesUpdated - before.treeNodesUpdated).toBeGreaterThanOrEqual(100)
    expect(after.treeNodesUpdated - before.treeNodesUpdated).toBeLessThanOrEqual(100 + 2 * per)
    expect(after.treeNodesVisited - before.treeNodesVisited).toBe(st.treeNodesVisited)
    expect(st.aggregateUpdates).toBe(st.treeNodesUpdated)
    expect(model.heightAt(5)).toBe(88)
    expect(model.heightAt(10)).toBe(80)
    expect(model.heightAt(150)).toBe(80)
    expect(model.heightAt(299)).toBe(60)
    expect(model.measuredKeyCount).toBe(1)
    checkGeometry(model, oracle)
  })
})

describe('R7-02 结构路径：truncate 裁剪 / suffix 展开 / full 排序 / replace', () => {
  it('truncate：裁剪 tree 不重建；measured 保留（尾巴 key 回 append 复用）；keyIndex 清理后重 append 不 fallback', () => {
    const model = new VirtualListModel()
    const entries = rowEntries(500)
    model.replaceEntries(entries, 60)
    const heights = new Array<number>(500).fill(60)
    model.applyHeights([{ key: 'r:0', height: 90 }, { key: 'r:450', height: 77 }])
    heights[0] = 90
    heights[450] = 77
    checkGeometry(model, heights)
    const cumBefore = model.getUpdateStats().cumulative
    expect(model.setEntries(rowEntries(200), 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({
      mode: 'truncate',
      prefixComparisons: 200,
      removedEntries: 300,
      rebuiltEntries: 0,
      offsetsComputed: 0,
      metadataChanged: 0,
      fromIndex: 200,
      changed: true,
    })
    expect(model.lastUpdate.lastUpdateMode).toBe('truncate-shrink')
    const st = model.offsetDiag.lastStructure
    expect(st.mode).toBe('truncate')
    expect(st.rebuilds).toBe(0)
    expect(st.offsetRebuilds).toBe(0)
    expect(st.offsetSuffixRecomputed).toBe(0)
    const cumAfter = model.getUpdateStats().cumulative
    expect(cumAfter.rebuilds - cumBefore.rebuilds).toBe(0)
    expect(cumAfter.offsetRebuilds - cumBefore.offsetRebuilds).toBe(0)
    expect(cumAfter.offsetSuffixRecomputed - cumBefore.offsetSuffixRecomputed).toBe(0)
    expect(cumAfter.offsetsComputed - cumBefore.offsetsComputed).toBe(0)
    expect(model.count).toBe(200)
    expect(model.measuredKeyCount).toBe(2) // r:450 的 measured 保留（新查询 reset 才 prune）
    expect(model.heightAt(0)).toBe(90)
    checkGeometry(model, heights.slice(0, 200))

    // 再 append 回 500：keyIndex 已清理 → 正常 append（非 duplicate fallback）；r:450 复用 measured 77
    const before = model.getUpdateStats().cumulative
    const fallbacksBefore = before.appendFallbacks
    expect(model.appendEntries(rowEntries(500), 200, 60)).toBe(true)
    expect(model.lastExplicitAppendFallback).toBeNull()
    expect(model.lastUpdate.mode).toBe('append')
    expect(model.lastUpdate.lastUpdateMode).toBe('append-incremental')
    expect(model.lastUpdate.appended).toBe(300)
    expect(model.lastUpdate.offsetsComputed).toBe(300)
    expect(model.getUpdateStats().cumulative.appendFallbacks).toBe(fallbacksBefore)
    expect(model.offsetDiag.lastStructure.rebuilds).toBe(0)
    expect(model.offsetDiag.lastStructure.offsetRebuilds).toBe(0)
    expect(model.offsetDiag.lastStructure.offsetSuffixRecomputed).toBe(0)
    expect(model.measuredKeyCount).toBe(2)
    expect(model.heightAt(0)).toBe(90)
    expect(model.heightAt(450)).toBe(77) // 旧 measured 复用
    checkGeometry(model, heights)
  })

  it('truncate + 前缀 estimate 变化：只做点更新（rebuilds=0），legacy offsetsComputed = n - minChanged', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(500), 60)
    const next = rowEntries(200).map((e) => ({ ...e }))
    next[10].estimatedHeight = 80
    next[150].estimatedHeight = 90
    const oracle = new Array<number>(200).fill(60)
    oracle[10] = 80
    oracle[150] = 90
    const before = model.getUpdateStats().cumulative
    expect(model.setEntries(next, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({
      mode: 'truncate',
      removedEntries: 300,
      offsetsComputed: 200 - 10,
      metadataChanged: 2,
      fromIndex: 200,
      changed: true,
    })
    expect(model.lastUpdate.lastUpdateMode).toBe('truncate-shrink')
    const st = model.offsetDiag.lastStructure
    expect(st.rebuilds).toBe(0)
    expect(st.offsetRebuilds).toBe(0)
    expect(st.offsetSuffixRecomputed).toBe(0)
    // trim 回填 total 的 O(logN) 前缀读 + 2 次点更新（每次 ≤ floor(log2 200)+1）
    expect(st.treeNodesVisited).toBeLessThanOrEqual(8 + 2 * (Math.floor(Math.log2(200)) + 1))
    expect(st.treeNodesUpdated).toBeLessThanOrEqual(2 * (Math.floor(Math.log2(200)) + 1))
    expect(model.getUpdateStats().cumulative.treeNodesUpdated - before.treeNodesUpdated).toBe(st.treeNodesUpdated)
    expect(model.heightAt(10)).toBe(80)
    expect(model.heightAt(150)).toBe(90)
    checkGeometry(model, oracle)
  })

  it('展开/收起（expanded 插入→suffix、收起→suffix）：O(N) 线性建树如实计数，measured 跟随 key 保留', () => {
    const model = new VirtualListModel()
    const base = rowEntries(100)
    model.replaceEntries(base, 60)
    const heights0 = new Array<number>(100).fill(60)
    model.applyHeights([{ key: 'r:3', height: 78 }])
    heights0[3] = 78
    checkGeometry(model, heights0)

    // 展开 row:10 后插入 x:r:10（估计高 140）→ suffix rebuild from 11
    const expanded = withExpanded(100, 10)
    expect(model.setEntries(expanded, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({
      mode: 'suffix',
      prefixComparisons: 12, // p=11 且 p<oldN/p<n：11 + 1 次分歧比较（与旧 setEntries 一致）
      rebuiltEntries: 101 - 11,
      offsetsComputed: 101 - 11,
      metadataChanged: 0,
      fromIndex: 11,
      changed: true,
    })
    expect(model.lastUpdate.lastUpdateMode).toBe('suffix-rebuild')
    let st = model.offsetDiag.lastStructure
    expect(st.mode).toBe('suffix')
    expect(st.rebuilds).toBe(1)
    expect(st.offsetRebuilds).toBe(1)
    expect(st.offsetSuffixRecomputed).toBe(101) // 实际整树折叠 101 项（旧实现只重算 90 项；这里如实报实际工作量）
    expect(st.treeNodesVisited).toBe(st.treeNodesUpdated)
    expect(st.treeNodesVisited).toBeGreaterThanOrEqual(101)
    expect(st.aggregateUpdates).toBe(st.treeNodesUpdated)
    expect(model.count).toBe(101)
    expect(model.keyAt(11)).toBe('x:r:10')
    expect(model.heightAt(11)).toBe(140)
    expect(model.heightAt(3)).toBe(78)
    const heights1: number[] = []
    for (let i = 0; i < 101; i += 1) heights1.push(i === 11 ? 140 : 60)
    heights1[3] = 78
    checkGeometry(model, heights1)

    // 展开行实测 210：Fenwick 点更新（不重建）
    const before = model.getUpdateStats().cumulative
    expect(model.applyHeights([{ key: 'x:r:10', height: 210 }])).toBe(true)
    expect(model.offsetDiag.lastHeightBatch).toMatchObject({ applied: 1, rebuilds: 0, offsetRebuilds: 0, offsetSuffixRecomputed: 0, lastUpdateMode: 'height-fenwick' })
    expect(model.lastUpdate.mode).toBe('suffix') // 旧结构 mode 保留
    expect(model.getUpdateStats().cumulative.rebuilds - before.rebuilds).toBe(0)
    heights1[11] = 210
    expect(model.heightAt(11)).toBe(210)
    expect(model.totalHeight).toBe(heights1.reduce((a, b) => a + b, 0))
    checkGeometry(model, heights1)

    // 收起：suffix from 11 → 100 行；r:3=78、x:r:10=210 的 measured 保留
    expect(model.setEntries(base, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({ mode: 'suffix', fromIndex: 11, rebuiltEntries: 100 - 11, offsetsComputed: 100 - 11, changed: true })
    expect(model.lastUpdate.lastUpdateMode).toBe('suffix-rebuild')
    st = model.offsetDiag.lastStructure
    expect(st.rebuilds).toBe(1)
    expect(st.offsetRebuilds).toBe(1)
    expect(st.offsetSuffixRecomputed).toBe(100)
    expect(model.count).toBe(100)
    expect(model.heightAt(3)).toBe(78)
    expect(model.measuredHeight('r:3')).toBe(78)
    expect(model.measuredKeyCount).toBe(2) // r:3、x:r:10（x 的 measured 仍缓存，reset 才 prune）
    checkGeometry(model, heights0)
  })

  it('排序变化 / replaceEntries：full 线性重建，真实 rebuild/offsetSuffixRecomputed 计数；measured 保留到 prune', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(100), 60)
    model.applyHeights([{ key: 'r:5', height: 88 }, { key: 'r:80', height: 72 }])
    const heights0 = new Array<number>(100).fill(60)
    heights0[5] = 88
    heights0[80] = 72
    checkGeometry(model, heights0)

    const reversed = rowEntries(100).reverse()
    expect(model.setEntries(reversed, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({
      mode: 'full',
      prefixComparisons: 1, // setEntries 自动前缀检测：p=0 且 p<oldN/p<n → 0 + 1 次比较
      rebuiltEntries: 100,
      offsetsComputed: 100,
      fromIndex: 0,
      changed: true,
    })
    expect(model.lastUpdate.lastUpdateMode).toBe('full-rebuild')
    const st = model.offsetDiag.lastStructure
    expect(st.mode).toBe('full')
    expect(st.rebuilds).toBe(1)
    expect(st.offsetRebuilds).toBe(1)
    expect(st.offsetSuffixRecomputed).toBe(100)
    expect(st.treeNodesVisited).toBe(st.treeNodesUpdated)
    expect(st.treeNodesUpdated).toBeGreaterThanOrEqual(100)
    const heights1 = new Array<number>(100).fill(60)
    heights1[94] = 88 // r:5 → 下标 94
    heights1[19] = 72 // r:80 → 下标 19
    expect(model.heightAt(94)).toBe(88)
    expect(model.heightAt(19)).toBe(72)
    expect(model.measuredKeyCount).toBe(2)
    checkGeometry(model, heights1)

    // replaceEntries：新查询 → full；r:80 measured 72 复用，r:5 不在新 entries（measured 保留待 prune）
    const next: VirtualListEntry[] = [...rowEntries(20, { prefix: 'n' }), { key: 'r:80', type: 'row', estimatedHeight: 60 }]
    expect(model.replaceEntries(next, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({ mode: 'full', prefixComparisons: 0, rebuiltEntries: 21, offsetsComputed: 21, fromIndex: 0, changed: true })
    expect(model.lastUpdate.lastUpdateMode).toBe('full-rebuild')
    expect(model.offsetDiag.lastStructure.rebuilds).toBe(1)
    expect(model.offsetDiag.lastStructure.offsetRebuilds).toBe(1)
    expect(model.offsetDiag.lastStructure.offsetSuffixRecomputed).toBe(21)
    expect(model.heightAt(20)).toBe(72)
    expect(model.measuredKeyCount).toBe(2)
    const heights2 = new Array<number>(21).fill(60)
    heights2[20] = 72
    checkGeometry(model, heights2)
    expect(model.resetMeasurementsForQuery(next)).toBe(1) // r:5 删除，r:80 保留
    expect(model.measuredKeyCount).toBe(1)
    expect(model.measuredHeight('r:80')).toBe(72)
    expect(model.measuredHeight('r:5')).toBeNull()
    checkGeometry(model, heights2)
  })
})

describe('R7-02 滚动锚点 / sticky 兼容 / 诊断自洽', () => {
  it('锚点补偿：上方行变高 offsetAt(anchor) 差值 = 应补偿 scrollTop；锚点自身变高不改其 top；range 仍覆盖视口', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(1000), 60)
    const heights = new Array<number>(1000).fill(60)
    const anchorIndex = model.indexAtOffset(600)
    expect(model.keyAt(anchorIndex)).toBe('r:10')
    const before = model.offsetAt(anchorIndex)
    expect(before).toBe(600)

    expect(model.applyHeights([{ key: 'r:2', height: 120 }])).toBe(true)
    heights[2] = 120
    const after = model.offsetAt(anchorIndex)
    expect(after - before).toBe(60) // scrollTop 应 +60 补偿
    checkGeometry(model, heights)

    // 锚点自身变高：顶部偏移不变
    const b2 = model.offsetAt(anchorIndex)
    expect(model.applyHeights([{ key: 'r:10', height: 90 }])).toBe(true)
    heights[10] = 90
    expect(model.offsetAt(anchorIndex) - b2).toBe(0)
    checkGeometry(model, heights)

    // scrollTopForIndex 与 oracle 一致（含 start/center/end 与钳制）
    const { offsets, total } = naiveOffsets(heights)
    for (const idx of [0, 1, 10, 500, 999]) {
      for (const align of ['start', 'center', 'end'] as const) {
        expect(model.scrollTopForIndex(idx, 560, align)).toBeCloseTo(naiveScrollTopForIndex(heights, offsets, total, idx, 560, align), 6)
        expect(model.scrollTopForIndex(idx, 844, align)).toBeCloseTo(naiveScrollTopForIndex(heights, offsets, total, idx, 844, align), 6)
      }
    }
    expect(model.scrollTopForIndex(999, 560, 'start')).toBe(total - 560)

    // range / visibleEntryRange 仍覆盖可视区（使用 oracle 验证）
    for (const st of [0, 600, 1500, 5000, total - 400, total + 50]) {
      const r = model.range(st, 560, 420)
      expect(offsets[r.start]).toBeLessThanOrEqual(Math.max(0, st - 420))
      const endOffset = r.end >= 1000 ? total : offsets[r.end]
      expect(endOffset).toBeGreaterThanOrEqual(Math.min(total, Math.max(0, st) + 560 + 420))
      const vis = visibleEntryRange(model, st, 560)
      expect(vis.start).toBeGreaterThanOrEqual(r.start)
      expect(vis.end).toBeLessThan(r.end)
    }
  })

  it('诊断兼容：lastUpdate 旧字段保留、R7 字段真实累计；offsetDiag/memoryDiag 自洽可 JSON 序列化', () => {
    const model = new VirtualListModel()
    model.replaceEntries(rowEntries(50), 60)
    // replace full 的真实计数
    expect(model.lastUpdate).toMatchObject({
      mode: 'full',
      prefixComparisons: 0,
      appended: 0,
      rebuiltEntries: 50,
      removedEntries: 0,
      offsetsComputed: 50,
      metadataChanged: 0,
      fromIndex: 0,
      changed: true,
      lastUpdateMode: 'full-rebuild',
      rebuilds: 1,
      offsetRebuilds: 1,
      offsetSuffixRecomputed: 50,
      heightUpdates: 0,
      heightApplied: 0,
      heightSkipped: 0,
    })
    let diag = model.offsetDiag
    expect(diag).toMatchObject({
      structure: 'fenwick',
      n: 50,
      treeSize: 51,
      lastUpdateMode: 'full-rebuild',
      lastStructureMode: 'full',
      lastHeightBatch: { entries: 0, updates: 0, applied: 0, changed: false, lastUpdateMode: 'none', treeNodesVisited: 0, rebuilds: 0 },
      lastStructure: { mode: 'full', lastUpdateMode: 'full-rebuild', offsetsComputed: 50, rebuilds: 1, offsetRebuilds: 1, offsetSuffixRecomputed: 50 },
      legacy: { offsetsComputed: 50 },
    })
    // 顶层 tree 计数 = 最近一次高度批；此阶段尚无高度批 → 0；结构重建计数在 lastStructure/cumulative
    expect(diag.treeNodesVisited).toBe(0)
    expect(diag.lastStructure.treeNodesVisited).toBeGreaterThanOrEqual(50)
    expect(diag.lastStructure.treeNodesUpdated).toBe(diag.lastStructure.treeNodesVisited)
    expect(diag.lastStructure.aggregateUpdates).toBe(diag.lastStructure.treeNodesVisited)
    expect(diag.cumulative.treeNodesVisited).toBe(diag.lastStructure.treeNodesVisited)
    let cum = model.getUpdateStats().cumulative
    expect(cum.treeNodesVisited).toBe(diag.lastStructure.treeNodesVisited)
    expect(cum.treeNodesUpdated).toBe(diag.lastStructure.treeNodesUpdated)
    expect(cum.aggregateUpdates).toBe(diag.lastStructure.aggregateUpdates)
    expect(cum.rebuilds).toBe(1)
    expect(cum.treeRebuilds).toBe(1)
    expect(cum.offsetRebuilds).toBe(1)
    expect(cum.offsetSuffixRecomputed).toBe(50)
    expect(cum.fullRebuilds).toBe(1)
    expect(cum.updates).toBe(1)
    expect(model.memoryDiag).toMatchObject({
      n: 50,
      keys: 50,
      types: 50,
      estimates: 50,
      heights: 50,
      treeCells: 51,
      offsetsArray: 0,
      keyIndex: 50,
      measuredKeys: 0,
      measuredMapSize: 0,
    })

    // appendEntries 30 条：增量扩树真实计数；legacy offsetsComputed=30
    expect(model.appendEntries(rowEntries(80), 50, 60)).toBe(true)
    expect(model.lastUpdate).toMatchObject({
      mode: 'append',
      prefixComparisons: 0,
      appended: 30,
      rebuiltEntries: 0,
      offsetsComputed: 30,
      fromIndex: 50,
      changed: true,
      lastUpdateMode: 'append-incremental',
      rebuilds: 0,
      offsetRebuilds: 0,
      offsetSuffixRecomputed: 0,
    })
    expect(model.lastUpdate.treeNodesVisited).toBeGreaterThan(0)
    expect(model.lastUpdate.treeNodesUpdated).toBeGreaterThanOrEqual(30)
    diag = model.offsetDiag
    expect(diag.lastStructure).toMatchObject({ mode: 'append', lastUpdateMode: 'append-incremental', offsetsComputed: 30, rebuilds: 0, offsetRebuilds: 0, offsetSuffixRecomputed: 0 })
    cum = model.getUpdateStats().cumulative
    expect(cum.rebuilds).toBe(1)
    expect(cum.offsetRebuilds).toBe(1)
    expect(cum.offsetSuffixRecomputed).toBe(50)
    expect(cum.appends).toBe(1)
    expect(cum.explicitAppends).toBe(1)
    expect(cum.appendedEntries).toBe(30)
    expect(cum.treeNodesVisited).toBe(diag.cumulative.treeNodesVisited)

    // applyHeights：旧结构字段保留，R7 字段/真实累计更新
    const modeBefore = model.lastUpdate.mode
    const offsetsBefore = model.lastUpdate.offsetsComputed
    const prefixBefore = model.lastUpdate.prefixComparisons
    const appendedBefore = model.lastUpdate.appended
    const beforeHeightCum = model.getUpdateStats().cumulative
    expect(model.applyHeights([{ key: 'r:1', height: 90 }, { key: 'r:60', height: 70 }])).toBe(true)
    const hd = model.offsetDiag.lastHeightBatch
    expect(hd).toMatchObject({ entries: 2, updates: 2, applied: 2, skipped: 0, changed: true, lastUpdateMode: 'height-fenwick', rebuilds: 0, offsetRebuilds: 0, offsetSuffixRecomputed: 0 })
    expect(hd.treeNodesVisited).toBeGreaterThanOrEqual(2)
    expect(hd.treeNodesVisited).toBeLessThanOrEqual(2 * (Math.floor(Math.log2(80)) + 1))
    expect(hd.treeNodesVisited).toBe(hd.treeNodesUpdated)
    expect(model.lastUpdate.mode).toBe(modeBefore) // 'append' 未被覆盖
    expect(model.lastUpdate.offsetsComputed).toBe(offsetsBefore) // 30 未变
    expect(model.lastUpdate.prefixComparisons).toBe(prefixBefore)
    expect(model.lastUpdate.appended).toBe(appendedBefore)
    expect(model.lastUpdate.lastUpdateMode).toBe('height-fenwick')
    expect(model.lastUpdate.treeNodesVisited).toBe(hd.treeNodesVisited)
    expect(model.lastUpdate.aggregateUpdates).toBe(hd.treeNodesVisited)
    expect(model.lastUpdate.heightUpdates).toBe(2)
    expect(model.lastUpdate.heightApplied).toBe(2)
    expect(model.lastUpdate.heightSkipped).toBe(0)
    expect(model.lastUpdate.treeUpperBound).toBe(2 * (Math.floor(Math.log2(80)) + 1))
    diag = model.offsetDiag
    expect(diag.lastUpdateMode).toBe('height-fenwick')
    expect(diag.lastStructureMode).toBe('append')
    expect(diag.lastStructure.mode).toBe('append')
    expect(diag.lastStructure.lastUpdateMode).toBe('append-incremental')
    expect(diag.lastStructure.treeNodesVisited).toBeGreaterThan(0)
    expect(diag.lastStructure.offsetsComputed).toBe(30)
    expect(diag.lastHeightBatch.treeNodesVisited).toBe(hd.treeNodesVisited)
    expect(diag.treeNodesVisited).toBe(hd.treeNodesVisited)
    expect(diag.treeNodesUpdated).toBe(hd.treeNodesVisited)
    cum = model.getUpdateStats().cumulative
    expect(cum.treeNodesVisited - beforeHeightCum.treeNodesVisited).toBe(hd.treeNodesVisited)
    expect(cum.treeNodesUpdated - beforeHeightCum.treeNodesUpdated).toBe(hd.treeNodesVisited)
    expect(cum.aggregateUpdates - beforeHeightCum.aggregateUpdates).toBe(hd.treeNodesVisited)
    expect(cum.heightApplied - beforeHeightCum.heightApplied).toBe(2)
    expect(cum.heightBatches - beforeHeightCum.heightBatches).toBe(1)
    expect(cum.heightUpdates - beforeHeightCum.heightUpdates).toBe(2)
    expect(cum.offsetsComputed - beforeHeightCum.offsetsComputed).toBe(80 - 1) // legacy: n - minChanged=1
    expect(model.offsetDiag.cumulative.treeNodesVisited).toBe(cum.treeNodesVisited)
    expect(model.memoryDiag).toMatchObject({ n: 80, treeCells: 81, measuredKeys: 2, measuredMapSize: 2 })
    // 可 JSON 序列化（snapshot 透传安全）
    const json = JSON.parse(JSON.stringify(model.offsetDiag)) as Record<string, unknown>
    expect(json).toMatchObject({ structure: 'fenwick', n: 80, treeSize: 81, lastUpdateMode: 'height-fenwick', lastStructureMode: 'append' })
    expect(model.getUpdateStats().last.lastUpdateMode).toBe('height-fenwick')
    expect(model.getUpdateStats().last.mode).toBe('append')
  })
})

describe('R7-02 随机序列 fuzz（applyHeights / append / truncate）vs naive oracle', () => {
  it('300 初始 + 90 步随机操作：每步后 offsetAt/indexAtOffset/totalHeight/range 与 O(N) oracle 一致', () => {
    const rnd = mulberry32(20271217)
    const model = new VirtualListModel()
    const entries: VirtualListEntry[] = rowEntries(300)
    const heights = new Array<number>(300).fill(60)
    model.replaceEntries(entries, 60)
    checkGeometry(model, heights)
    let nextKeyId = 300
    for (let step = 0; step < 90; step += 1) {
      const roll = rnd()
      if (roll < 0.55) {
        // 随机批量高度更新（1..25 条，高度 28..188 的整数，可能等于 estimate 60 → 跳过/不落 measured）
        const k = 1 + Math.floor(rnd() * 25)
        const picked = new Set<number>()
        while (picked.size < Math.min(k, heights.length)) picked.add(Math.floor(rnd() * heights.length))
        const updates: Array<{ key: string; height: number }> = []
        for (const idx of picked) {
          const h = 28 + Math.floor(rnd() * 161)
          updates.push({ key: model.keyAt(idx) as string, height: h })
          // 统一按新规则计算 oracle 高度：等于 estimate 归一到 estimate（≤0.25 内）
          heights[idx] = Math.abs(h - 60) < 0.25 ? 60 : h
        }
        const before = model.getUpdateStats().cumulative
        const changed = model.applyHeights(updates)
        const d = model.offsetDiag.lastHeightBatch
        expect(changed).toBe(d.changed)
        expect(d.updates).toBe(picked.size)
        expect(d.applied + d.skipped).toBe(picked.size)
        expect(d.treeNodesVisited).toBeLessThanOrEqual(d.applied * (Math.floor(Math.log2(heights.length)) + 1))
        const after = model.getUpdateStats().cumulative
        expect(after.treeNodesVisited - before.treeNodesVisited).toBe(d.treeNodesVisited)
        expect(after.offsetRebuilds - before.offsetRebuilds).toBe(0)
        expect(after.offsetSuffixRecomputed - before.offsetSuffixRecomputed).toBe(0)
      } else if (roll < 0.85) {
        // append 1..30 条
        const k = 1 + Math.floor(rnd() * 30)
        const oldN = entries.length
        entries.push(...rowEntries(k, { prefix: 'r', start: nextKeyId }))
        nextKeyId += k
        heights.push(...new Array<number>(k).fill(60))
        const before = model.getUpdateStats().cumulative
        expect(model.appendEntries(entries, oldN, 60)).toBe(true)
        expect(model.lastUpdate.mode).toBe('append')
        expect(model.lastUpdate.lastUpdateMode).toBe('append-incremental')
        expect(model.offsetDiag.lastStructure.rebuilds).toBe(0)
        const after = model.getUpdateStats().cumulative
        expect(after.offsetRebuilds - before.offsetRebuilds).toBe(0)
        expect(after.offsetSuffixRecomputed - before.offsetSuffixRecomputed).toBe(0)
      } else if (heights.length > 120) {
        // 尾部截断到随机更短长度
        const newLen = 60 + Math.floor(rnd() * (heights.length - 60))
        entries.length = newLen
        heights.length = newLen
        expect(model.setEntries(entries, 60)).toBe(true)
        expect(model.lastUpdate.mode).toBe('truncate')
        expect(model.lastUpdate.lastUpdateMode).toBe('truncate-shrink')
        expect(model.offsetDiag.lastStructure.rebuilds).toBe(0)
      } else {
        // 无变化同序列
        expect(model.setEntries(entries, 60)).toBe(false)
        expect(model.lastUpdate.mode).toBe('same')
        expect(model.offsetDiag.lastStructure.rebuilds).toBe(0)
      }
      checkGeometry(model, heights)
    }
    const cum = model.getUpdateStats().cumulative
    expect(cum.offsetRebuilds).toBe(1) // 只有初始 replace
    expect(cum.offsetSuffixRecomputed).toBe(300)
    expect(cum.rebuilds).toBe(1)
  }, 120000)
})
