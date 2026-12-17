import { describe, expect, it } from 'vitest'
import { VirtualListModel, visibleEntryRange, type VirtualListEntry } from '../virtualList'

function entries(n: number, opts: { groupEvery?: number; expandAt?: number } = {}): VirtualListEntry[] {
  const out: VirtualListEntry[] = []
  for (let i = 0; i < n; i++) {
    if (opts.groupEvery && i % opts.groupEvery === 0) out.push({ key: `g:${i}`, type: 'group', estimatedHeight: 33 })
    out.push({ key: `row:${i}`, type: 'row', estimatedHeight: 60 })
    if (opts.expandAt === i) out.push({ key: `x:row:${i}`, type: 'expanded', estimatedHeight: 140 })
  }
  return out
}

describe('VirtualListModel — 100 / 1,000 / 5,000 条', () => {
  for (const n of [100, 1000, 5000]) {
    it(`${n} 条：只返回可视区 + overscan，不接近全量`, () => {
      const model = new VirtualListModel()
      model.setEntries(entries(n), 56)
      expect(model.count).toBe(n)
      // 视口 560，行高 60，overscan 420：可视 ~10 行 + 上下各 ~7 行
      const r = model.range(0, 560, 420)
      expect(r.start).toBe(0)
      expect(r.end).toBeGreaterThanOrEqual(10)
      expect(r.end).toBeLessThan(40)
      const mid = model.range(Math.floor(model.totalHeight / 2), 560, 420)
      expect(mid.end - mid.start).toBeGreaterThanOrEqual(10)
      expect(mid.end - mid.start).toBeLessThan(40)
      expect(mid.end).toBeLessThan(n)
      const bottom = model.range(model.totalHeight - 560, 560, 420)
      expect(bottom.end).toBe(n)
      expect(bottom.start).toBeGreaterThan(n - 40)
      expect(bottom.start).toBeLessThan(n)
    })
  }

  it('5,000 条渲染范围与总高度：总高度 ~ n*估算，不是全量 entries', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(5000), 60)
    expect(model.totalHeight).toBe(300000)
    const r = model.range(150000, 560, 420)
    expect(r.end - r.start).toBeLessThan(40)
  })

  it('空列表与越界 scrollTop 安全', () => {
    const model = new VirtualListModel()
    expect(model.range(0, 560, 420)).toEqual({ start: 0, end: 0 })
    model.setEntries(entries(10), 60)
    expect(model.range(-100, 560)).toMatchObject({ start: 0 })
    const last = model.range(999999, 560)
    expect(last.end).toBe(model.count)
    expect(last.start).toBeLessThan(model.count)
    expect(visibleEntryRange(model, 999999, 560).end).toBe(model.count - 1)
  })
})

describe('VirtualListModel — 动态行高测量与缓存', () => {
  it('applyHeights 改变 offsets/总高；range 随之调整；保留其他 key 缓存', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    const before = model.totalHeight
    const changed = model.applyHeights([
      { key: 'row:0', height: 80 },
      { key: 'row:1', height: 60 }, // 与估计相同（无变化）
    ])
    expect(changed).toBe(true)
    expect(model.totalHeight).toBe(before + 20)
    expect(model.offsetAt(1)).toBe(80)
    expect(model.offsetAt(2)).toBe(140)
    // 小抖动 (<0.25px) 不算变化
    expect(model.applyHeights([{ key: 'row:0', height: 80.1 }])).toBe(false)
    // 未知 key 忽略
    expect(model.applyHeights([{ key: 'nope', height: 500 }])).toBe(false)
  })

  it('展开行：插入 x:row 条目并测高；收起后回到原高度；行 key 的测量缓存保留', () => {
    const model = new VirtualListModel()
    const base = entries(50)
    model.setEntries(base, 60)
    model.applyHeights([{ key: 'row:3', height: 78 }])
    expect(model.count).toBe(50)
    const expanded = entries(50, { expandAt: 3 })
    expect(expanded.length).toBe(51)
    const changed = model.setEntries(expanded, 60)
    expect(changed).toBe(true)
    expect(model.count).toBe(51)
    expect(model.offsetAt(4)).toBe(model.offsetAt(3) + 78)
    expect(model.heightAt(4)).toBe(140) // 展开行估计高
    model.applyHeights([{ key: 'x:row:3', height: 210 }])
    expect(model.heightAt(4)).toBe(210)
    expect(model.totalHeight).toBe(3000 + 18 + 210) // 50 行（row3=78）+ 展开行 210
    const collapsed = entries(50)
    model.setEntries(collapsed, 60)
    expect(model.count).toBe(50)
    expect(model.heightAt(3)).toBe(78) // 行 key 缓存保留
    expect(model.totalHeight).toBe(3000 + 18)
  })

  it('锚点补偿：测量视口上方条目后 offsetAt(anchor) 的差 = 应补偿的 scrollTop', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    const anchorIndex = model.indexAtOffset(600) // row:10
    const before = model.offsetAt(anchorIndex)
    model.applyHeights([{ key: 'row:2', height: 120 }])
    const after = model.offsetAt(anchorIndex)
    expect(after - before).toBe(60)
    // 锚点自身变高不改变其顶部偏移
    const b2 = model.offsetAt(anchorIndex)
    model.applyHeights([{ key: model.keyAt(anchorIndex)!, height: 90 }])
    expect(model.offsetAt(anchorIndex) - b2).toBe(0)
  })

  it('setEntries 追加（加载更多）：旧 key 测量高度与顺序保留，只重算新增部分', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    model.applyHeights([{ key: 'row:0', height: 90 }, { key: 'row:50', height: 70 }])
    const oldCount = model.count
    const oldTotal = model.totalHeight
    // 追加 100 条
    model.setEntries(entries(200), 60)
    expect(model.count).toBe(200)
    expect(model.heightAt(0)).toBe(90)
    expect(model.heightAt(50)).toBe(70)
    expect(model.heightAt(150)).toBe(60)
    expect(model.totalHeight).toBe(oldTotal + 100 * 60)
    expect(oldCount).toBe(100)
  })

  it('reset/重新查询为不同 key 集合：不继承旧 key 的测量，估计值重新生效', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    model.applyHeights([{ key: 'row:0', height: 90 }])
    model.setEntries([{ key: 'other:0', type: 'row', estimatedHeight: 60 }, { key: 'other:1', type: 'row' }], 60)
    expect(model.count).toBe(2)
    expect(model.totalHeight).toBe(120)
    expect(model.measuredHeight('row:0')).toBe(90)
    expect(model.measuredHeight('other:0')).toBeNull()
  })

  it('变高列表 range 仍覆盖可视区（高行/矮行混合）', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    const updates = []
    for (let i = 0; i < 100; i++) updates.push({ key: `row:${i}`, height: i % 10 === 0 ? 140 : 40 })
    model.applyHeights(updates)
    const scrollTop = 2500
    const vh = 560
    const r = model.range(scrollTop, vh, 420)
    // 计算可视范围 [scrollTop, scrollTop+vh] 是否完全被 [offset(start), offset(end)) 覆盖
    expect(model.offsetAt(r.start)).toBeLessThanOrEqual(scrollTop)
    expect(model.offsetAt(r.end)).toBeGreaterThanOrEqual(scrollTop + vh)
    const vis = visibleEntryRange(model, scrollTop, vh)
    expect(vis.start).toBeGreaterThanOrEqual(r.start)
    expect(vis.end).toBeLessThan(r.end)
  })

  it('scrollTopForIndex：start/center/end 对齐并钳制范围', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    expect(model.scrollTopForIndex(10, 560, 'start')).toBe(600)
    expect(model.scrollTopForIndex(10, 560, 'center')).toBe(600 - 250)
    expect(model.scrollTopForIndex(10, 560, 'end')).toBe(600 + 60 - 560)
    expect(model.scrollTopForIndex(0, 560, 'end')).toBe(0)
    expect(model.scrollTopForIndex(999, 560, 'start')).toBe(model.totalHeight - 560)
  })
})
