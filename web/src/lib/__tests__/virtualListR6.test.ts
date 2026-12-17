/**
 * Round6 VirtualListModel 显式 append contract：
 * appendEntries(appendFrom) 不扫描旧前缀（prefixComparisons=0）、只 push 新 entry；
 * 保留 measured；replaceEntries 显式 full rebuild（prefix=0）；契约不符/重复新 key → fallback full + 原因；
 * setEntries 旧自动前缀检测保持兼容。
 */
import { describe, expect, it } from 'vitest'
import { VirtualListModel, type VirtualListEntry } from '../virtualList'

function entries(n: number, prefix = 'r', est = 60): VirtualListEntry[] {
  return Array.from({ length: n }, (_, i) => ({ key: `${prefix}:${i}`, type: 'row', estimatedHeight: est }))
}

describe('VirtualListModel — R6 显式 appendEntries / replaceEntries', () => {
  it('appendEntries：prefixComparisons=0、只 push 新 entry/offset、旧 measured 保留、cumulative.explicitAppends', () => {
    const m = new VirtualListModel()
    m.replaceEntries(entries(5), 56)
    // 测一个旧 key 的高度
    m.applyHeights([{ key: 'r:1', height: 111 }])
    const oldTotal = m.totalHeight
    const changed = m.appendEntries([...entries(5), ...entries(8, 'r').slice(5)], 5, 56)
    expect(changed).toBe(true)
    expect(m.lastUpdate.mode).toBe('append')
    expect(m.lastUpdate.prefixComparisons).toBe(0)
    expect(m.lastUpdate.appended).toBe(3)
    expect(m.lastUpdate.rebuiltEntries).toBe(0)
    expect(m.lastUpdate.offsetsComputed).toBe(3)
    expect(m.count).toBe(8)
    expect(m.measuredHeight('r:1')).toBe(111)
    expect(m.heightAt(1)).toBe(111)
    expect(m.totalHeight).toBeCloseTo(oldTotal + 3 * 60, 5)
    expect(m.offsetAt(5)).toBe(oldTotal)
    expect(m.keyAt(7)).toBe('r:7')
    expect(m.getUpdateStats().cumulative.explicitAppends).toBe(1)
    expect(m.getUpdateStats().cumulative.appendFallbacks).toBe(0)
    expect(m.lastExplicitAppendFallback).toBeNull()
    // 新 key 用 measured（若之前已有）也可复用，但首次 add 之前无 measured；append 后 applyHeights 正常
    expect(m.applyHeights([{ key: 'r:7', height: 90 }])).toBe(true)
    expect(m.heightAt(7)).toBe(90)
    expect(m.totalHeight).toBeCloseTo(oldTotal + 2 * 60 + 90, 5)
  })

  it('appendEntries 空增量：same / prefix=0 / 不改 total，不增加 explicitAppends 正常计数', () => {
    const m = new VirtualListModel()
    m.replaceEntries(entries(4), 56)
    const total = m.totalHeight
    const changed = m.appendEntries(entries(4), 4, 56)
    expect(changed).toBe(false)
    expect(m.lastUpdate.mode).toBe('same')
    expect(m.lastUpdate.prefixComparisons).toBe(0)
    expect(m.totalHeight).toBe(total)
    expect(m.count).toBe(4)
    expect(m.getUpdateStats().cumulative.explicitAppends).toBe(0)
  })

  it('appendFrom 不符 → 安全 full replace（非 append）+ lastExplicitAppendFallback=append-from-mismatch / appendFallbacks=1', () => {
    const m = new VirtualListModel()
    m.replaceEntries(entries(5), 56)
    const all = entries(8)
    const changed = m.appendEntries(all, 3, 56) // 边界错误
    expect(changed).toBe(true)
    expect(m.lastUpdate.mode).toBe('full')
    expect(m.lastUpdate.prefixComparisons).toBe(0)
    expect(m.lastUpdate.rebuiltEntries).toBe(8)
    expect(m.lastUpdate.offsetsComputed).toBe(8)
    expect(m.lastExplicitAppendFallback).toBe('append-from-mismatch')
    expect(m.getUpdateStats().cumulative.appendFallbacks).toBe(1)
    expect(m.count).toBe(8)
    expect(m.keyAt(7)).toBe('r:7')
  })

  it('incoming 新 key 与旧 key 或页内重复 → 安全 full replace + duplicate-key', () => {
    const m = new VirtualListModel()
    m.replaceEntries(entries(5), 56)
    // r:3 已在旧 key 中
    const dupOld: VirtualListEntry[] = [...entries(5), { key: 'r:3', type: 'row', estimatedHeight: 60 }, { key: 'r:9', type: 'row', estimatedHeight: 60 }]
    const c1 = m.appendEntries(dupOld, 5, 56)
    expect(c1).toBe(true)
    expect(m.lastUpdate.mode).toBe('full')
    expect(m.lastExplicitAppendFallback).toBe('duplicate-key')
    expect(m.count).toBe(7) // 旧 5 + r:9；重复 r:3 不重复加入 keyIndex（replace full 的 keyIndex 以后出现为准）
    expect(m.getUpdateStats().cumulative.appendFallbacks).toBe(1)
    // 页内重复
    const m2 = new VirtualListModel()
    m2.replaceEntries(entries(2), 56)
    const page = [...entries(2), { key: 'x:1', type: 'row', estimatedHeight: 60 }, { key: 'x:1', type: 'row', estimatedHeight: 60 }]
    m2.appendEntries(page, 2, 56)
    expect(m2.lastUpdate.mode).toBe('full')
    expect(m2.lastExplicitAppendFallback).toBe('duplicate-key')
    expect(m2.count).toBe(4) // keys 去重（keyIndex 映射后出现）
  })

  it('replaceEntries：显式 full（prefix=0，不扫描旧前缀），旧 measured 按 key 保留；reset 后 prune 语义仍由调用方控制', () => {
    const m = new VirtualListModel()
    m.replaceEntries(entries(100), 56)
    m.applyHeights([{ key: 'r:10', height: 77 }, { key: 'r:20', height: 88 }])
    const stats0 = m.getUpdateStats().cumulative
    expect(m.lastUpdate.mode).toBe('full')
    expect(m.lastUpdate.prefixComparisons).toBe(0)
    const newEntries: VirtualListEntry[] = [...entries(5, 'q'), { key: 'r:20', type: 'row', estimatedHeight: 60 }]
    m.replaceEntries(newEntries, 56)
    expect(m.lastUpdate.mode).toBe('full')
    expect(m.lastUpdate.prefixComparisons).toBe(0)
    expect(m.lastUpdate.rebuiltEntries).toBe(6)
    expect(m.lastUpdate.offsetsComputed).toBe(6)
    expect(m.count).toBe(6)
    expect(m.heightAt(5)).toBe(88) // r:20 measured 复用
    expect(m.measuredHeight('r:20')).toBe(88)
    expect(m.measuredKeyCount).toBe(2) // prune 是显式 resetMeasurementsForQuery 才做
    m.resetMeasurementsForQuery(newEntries)
    expect(m.measuredKeyCount).toBe(1)
    expect(m.measuredHeight('r:20')).toBe(88)
    expect(m.getUpdateStats().cumulative.prefixComparisons).toBe(stats0.prefixComparisons)
  })

  it('旧 setEntries 自动前缀检测仍兼容（非显式调用；prefixComparisons 如实 >0）', () => {
    const m = new VirtualListModel()
    m.setEntries(entries(5), 56)
    const before = m.getUpdateStats().cumulative.prefixComparisons
    m.setEntries(entries(7), 56)
    expect(m.lastUpdate.mode).toBe('append')
    expect(m.lastUpdate.prefixComparisons).toBe(5) // setEntries 自动检测仍扫描前缀（Round5 兼容路径）
    expect(m.getUpdateStats().cumulative.prefixComparisons).toBe(before + 5)
    expect(m.getUpdateStats().cumulative.explicitAppends).toBe(0)
  })
})
