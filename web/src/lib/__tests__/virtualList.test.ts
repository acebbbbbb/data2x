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

describe('VirtualListModel — Round5 append fast path / suffix / truncate / measured 生命周期', () => {
  it('append 1 页与连续 append 10 页：mode=append、rebuiltEntries=0、offset 只算新增；旧 measured 保留', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    model.applyHeights([{ key: 'row:0', height: 90 }, { key: 'row:50', height: 70 }])
    const oldTotal = model.totalHeight
    // 连续 append 10 页（100 → 1100）
    for (let page = 2; page <= 11; page++) {
      const n = page * 100
      expect(model.setEntries(entries(n), 60)).toBe(true)
      expect(model.lastUpdate.mode).toBe('append')
      expect(model.lastUpdate.appended).toBe(100)
      expect(model.lastUpdate.rebuiltEntries).toBe(0)
      expect(model.lastUpdate.offsetsComputed).toBe(100)
      expect(model.lastUpdate.fromIndex).toBe(n - 100)
      if (page === 2) {
        expect(model.count).toBe(200)
        expect(model.totalHeight).toBe(oldTotal + 100 * 60)
        expect(model.heightAt(0)).toBe(90)
        expect(model.heightAt(50)).toBe(70)
        expect(model.measuredKeyCount).toBe(2)
        expect(model.offsetAt(150)).toBe(model.offsetAt(100) + 50 * 60)
      }
    }
    expect(model.count).toBe(1100)
    const stats = model.getUpdateStats().cumulative
    // 初始空 → 100 也走 append 快路径（0 comparisons、无重建），再加 10 次追加 = 11 次 append
    expect(stats.appends).toBe(11)
    expect(stats.suffixRebuilds).toBe(0)
    expect(stats.fullRebuilds).toBe(0)
    expect(stats.rebuiltEntries).toBe(0)
    expect(stats.appendedEntries).toBe(1100)
    // 1100（append：初始 100 + 10×100）+ 100（前面 applyHeights(row:0) 从 idx 0 重算一次 offsets）
    expect(stats.offsetsComputed).toBe(1200)
    // prefixComparisons 每次 append = 旧长度（100+200+...+1000 = 5500），不是重建
    expect(stats.prefixComparisons).toBe(5500)
    expect(model.measuredKeyCount).toBe(2)
    // 追加后新 key 的 offset 正确
    expect(model.offsetAt(1100)).toBe(model.totalHeight)
    expect(model.indexAtOffset(model.totalHeight - 1)).toBe(1099)
  })

  it('同 key 序列：estimatedHeight 更新不覆盖 measured；未测项 estimate 变化只重算必要 suffix', () => {
    const model = new VirtualListModel()
    const a = entries(20)
    model.setEntries(a, 60)
    model.applyHeights([{ key: 'row:0', height: 90 }, { key: 'row:5', height: 75 }])
    const total0 = model.totalHeight
    const b = entries(20).map((e) => ({ ...e, estimatedHeight: 60 }))
    b[0].estimatedHeight = 130 // 已测 → 不覆盖 90
    b[5].estimatedHeight = 100 // 已测 → 不覆盖 75
    b[10].estimatedHeight = 80 // 未测 → 60→80 (+20)
    b[15].estimatedHeight = 80 // 未测 → +20
    const changed = model.setEntries(b, 60)
    expect(changed).toBe(true)
    expect(model.lastUpdate.mode).toBe('same')
    expect(model.lastUpdate.rebuiltEntries).toBe(0)
    expect(model.lastUpdate.metadataChanged).toBe(4)
    expect(model.lastUpdate.fromIndex).toBe(10)
    expect(model.lastUpdate.offsetsComputed).toBe(10)
    expect(model.heightAt(0)).toBe(90)
    expect(model.heightAt(5)).toBe(75)
    expect(model.heightAt(10)).toBe(80)
    expect(model.heightAt(15)).toBe(80)
    expect(model.totalHeight).toBe(total0 + 40)
    expect(model.measuredKeyCount).toBe(2)
    // 第二次相同输入无变化
    expect(model.setEntries(b, 60)).toBe(false)
    expect(model.lastUpdate).toMatchObject({ mode: 'same', offsetsComputed: 0, changed: false })
    expect(model.getUpdateStats().cumulative.sameUpdates).toBe(2)
  })

  it('中间插入 expanded entry / 收起：suffix rebuild（非 full），measured 随 key 保留', () => {
    const model = new VirtualListModel()
    const base = entries(100)
    model.setEntries(base, 60)
    model.applyHeights([{ key: 'row:3', height: 78 }, { key: 'row:50', height: 70 }])
    const total0 = model.totalHeight
    const expanded = entries(100, { expandAt: 10 }) // row:10 后插入 x:row:10
    expect(model.setEntries(expanded, 60)).toBe(true)
    expect(model.lastUpdate.mode).toBe('suffix')
    expect(model.lastUpdate.fromIndex).toBe(11) // 前 11 个 key 相同（row:0..row:10）
    expect(model.lastUpdate.rebuiltEntries).toBe(90) // 101-11
    expect(model.count).toBe(101)
    expect(model.keyAt(10)).toBe('row:10')
    expect(model.keyAt(11)).toBe('x:row:10')
    expect(model.heightAt(11)).toBe(140)
    expect(model.heightAt(3)).toBe(78)
    expect(model.offsetAt(12)).toBe(model.offsetAt(11) + 140) // row:11 在展开后
    expect(model.offsetAt(50)).toBeGreaterThan(0)
    expect(model.totalHeight).toBe(total0 + 140)
    expect(model.getUpdateStats().cumulative.suffixRebuilds).toBe(1)
    expect(model.getUpdateStats().cumulative.fullRebuilds).toBe(0)
    // 收起：回到原 entries → row:11.. 与旧 suffix 不同，从 11 suffix rebuild
    expect(model.setEntries(base, 60)).toBe(true)
    expect(model.lastUpdate.mode).toBe('suffix')
    expect(model.lastUpdate.fromIndex).toBe(11)
    expect(model.count).toBe(100)
    expect(model.heightAt(3)).toBe(78)
    expect(model.heightAt(50)).toBe(70)
    expect(model.totalHeight).toBe(total0)
    expect(model.measuredKeyCount).toBe(2)
  })

  it('删除中间项 → suffix；尾部删除 → truncate；排序变化 → full；测量跟随 key', () => {
    const model = new VirtualListModel()
    const base = entries(100)
    model.setEntries(base, 60)
    model.applyHeights([{ key: 'row:5', height: 88 }, { key: 'row:80', height: 72 }])
    // 删除中间 row:50
    const removedMid = [...base.slice(0, 50), ...base.slice(51)]
    model.setEntries(removedMid, 60)
    expect(model.lastUpdate.mode).toBe('suffix')
    expect(model.lastUpdate.fromIndex).toBe(50)
    expect(model.lastUpdate.rebuiltEntries).toBe(49) // 99 - 50
    expect(model.count).toBe(99)
    expect(model.keyAt(50)).toBe('row:51')
    expect(model.heightAt(5)).toBe(88)
    expect(model.offsetAt(80)).toBe(model.offsetAt(81) - 60) // row:80 现在下标 79?
    // 尾部删除 49 项 → truncate
    model.setEntries(removedMid.slice(0, 50), 60)
    expect(model.lastUpdate.mode).toBe('truncate')
    expect(model.lastUpdate.removedEntries).toBe(49)
    expect(model.lastUpdate.rebuiltEntries).toBe(0)
    expect(model.count).toBe(50)
    expect(model.keyAt(49)).toBe('row:49')
    expect(model.heightAt(5)).toBe(88)
    expect(model.measuredKeyCount).toBe(2) // row:80 仍保留在 measured（新查询 reset 才 prune）
    // 排序（逆序）→ full
    const reversed = entries(100).reverse()
    model.setEntries(reversed, 60)
    expect(model.lastUpdate.mode).toBe('full')
    expect(model.lastUpdate.fromIndex).toBe(0)
    expect(model.lastUpdate.rebuiltEntries).toBe(100)
    expect(model.count).toBe(100)
    expect(model.keyAt(0)).toBe('row:99')
    expect(model.keyAt(99)).toBe('row:0')
    expect(model.heightAt(94)).toBe(88) // row:5 现在 idx 94
    expect(model.heightAt(19)).toBe(72) // row:80 → idx 19
    expect(model.keyAt(19)).toBe('row:80')
  })

  it('多次新查询 reset：prune 只保留仍存在 keys；旧 key 删除、同 key 保留；measuredKeyCount 有界', () => {
    const model = new VirtualListModel()
    let current = entries(100)
    model.setEntries(current, 60)
    model.applyHeights([{ key: 'row:0', height: 90 }, { key: 'row:50', height: 70 }])
    expect(model.measuredKeyCount).toBe(2)
    for (let q = 1; q <= 5; q++) {
      // 每个新查询 100 条：前 20 个 key 与上一查询重叠，其余为新 key
      const overlap = current.slice(0, 20).map((e) => ({ ...e, key: `q${q}:old:${e.key}`, estimatedHeight: 60 }))
      const keptOld = current.filter((e) => e.key === 'row:50') // 保留一个已测 key 做生命周期验证
      const fresh = Array.from({ length: 80 }, (_, i) => ({ key: `q${q}:new:${i}`, type: 'row', estimatedHeight: 60 }))
      current = [...overlap, ...keptOld, ...fresh]
      model.setEntries(current, 60)
      // 模拟 reset token 变化 → prune 到新 entries
      const before = model.measuredKeyCount
      const removed = model.resetMeasurementsForQuery(current)
      expect(removed).toBe(before - 1) // 每次只保留仍存在的 row:50；row:0 在首次被删，之后无其它失效测量
      const keys = new Set(current.map((e) => e.key))
      const measuredKeys = Object.keys(model.measuredSnapshot())
      expect(measuredKeys.every((k) => keys.has(k))).toBe(true)
      expect(model.measuredKeyCount).toBeLessThanOrEqual(current.length)
      expect(model.measuredKeyCount).toBeLessThanOrEqual(2)
    }
    // 5 次查询后旧 row:0 已不在 keys，row:50 若在最新 keys 才保留；总之不得累积
    expect(model.measuredKeyCount).toBeLessThanOrEqual(2)
    const keys = new Set(current.map((e) => e.key))
    expect(Object.keys(model.measuredSnapshot()).every((k) => keys.has(k))).toBe(true)
    expect(Object.keys(model.measuredSnapshot())).not.toContain('row:0')
    const stats = model.getUpdateStats().cumulative
    expect(stats.prunes).toBe(5)
  })

  it('同查询加载更多/滚出视口绝不 prune：measured 常驻；pruneMeasuredToKeys 精确返回删除数', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    model.applyHeights([{ key: 'row:0', height: 90 }, { key: 'row:99', height: 70 }])
    // append 多页 + 同 key 重排（模拟滚出视口/重新渲染）
    model.setEntries(entries(300), 60)
    model.setEntries(entries(300), 60)
    expect(model.measuredKeyCount).toBe(2)
    expect(model.measuredHeight('row:0')).toBe(90)
    expect(model.measuredHeight('row:99')).toBe(70)
    // 新查询只保留 row:99 + 新 key
    const next = entries(50).map((e, i) => ({ ...e, key: i === 0 ? 'row:99' : `n:${i}` }))
    model.setEntries(next, 60)
    const removed = model.resetMeasurementsForQuery(next)
    expect(removed).toBe(1) // row:0 删除；row:99 保留
    expect(model.measuredKeyCount).toBe(1)
    expect(model.measuredHeight('row:99')).toBe(70)
    expect(model.measuredHeight('row:0')).toBeNull()
    // pruneMeasuredToKeys 接受 Set/数组；不存在的 key 不报错
    expect(model.pruneMeasuredToKeys(new Set(['none']))).toBe(1)
    expect(model.measuredKeyCount).toBe(0)
  })

  it('applyHeights 一批一次结构更新：同 key 重复只取最后值；累计 offset 计算次数只算一次 batch', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(50), 60)
    const before = model.getUpdateStats().cumulative
    const changed = model.applyHeights([
      { key: 'row:2', height: 80 },
      { key: 'row:2', height: 100 }, // 同批重复 → 最后 100
      { key: 'row:10', height: 80 },
      { key: 'unknown', height: 999 },
      { key: 'row:20', height: 0 }, // 非法忽略
    ])
    expect(changed).toBe(true)
    expect(model.heightAt(2)).toBe(100)
    expect(model.heightAt(10)).toBe(80)
    expect(model.heightAt(20)).toBe(60)
    const after = model.getUpdateStats().cumulative
    expect(after.heightBatches - before.heightBatches).toBe(1)
    expect(after.heightChangedBatches - before.heightChangedBatches).toBe(1)
    expect(after.heightEntries - before.heightEntries).toBe(5)
    expect(after.heightApplied - before.heightApplied).toBe(2)
    expect(after.offsetsComputed - before.offsetsComputed).toBe(48) // 从 idx 2 重算到 50
    // 锚点补偿量：测量 row:2(+40) 与 row:10(+20) 前 offsetAt(row:20)=1200 → 之后=1260，差 60
    expect(model.offsetAt(20)).toBe(20 * 60 + 60)
  })

  it('release 释放全部缓存；之后 measuredKeyCount=0、lastUpdate=none', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(100), 60)
    model.applyHeights([{ key: 'row:0', height: 90 }])
    model.release()
    expect(model.count).toBe(0)
    expect(model.totalHeight).toBe(0)
    expect(model.measuredKeyCount).toBe(0)
    expect(model.measuredSnapshot()).toEqual({})
    expect(model.lastUpdate.mode).toBe('none')
  })

  it('append 新 key 重复时回退 full rebuild，不产生重复下标/错误 keyIndex', () => {
    const model = new VirtualListModel()
    model.setEntries(entries(10), 60)
    const dup = [...entries(10), { key: 'row:3', type: 'row', estimatedHeight: 60 }, { key: 'row:20', type: 'row', estimatedHeight: 60 }]
    model.setEntries(dup, 60)
    expect(model.lastUpdate.mode).toBe('full')
    expect(model.count).toBe(12)
    expect(model.keyAt(10)).toBe('row:3')
    expect(model.keyAt(11)).toBe('row:20')
    expect(model.keyAt(9)).toBe('row:9')
  })
})
