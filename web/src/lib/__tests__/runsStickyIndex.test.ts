import { describe, expect, it } from 'vitest'
import { VirtualListModel, type VirtualListEntry } from '../virtualList'
import { RunsStickyGroupIndex } from '../runsStickyIndex'
import type { RunsHistoryVirtualEntry } from '../runsHistoryView'

const GROUP_H = 33
const ROW_H = 60

/** 构造 N 行历史 + G 个分组（每组 1 个 group entry + 若干 row entry）的合成 entries（只用于几何/索引单测）。 */
function groupedEntries(rows: number, groups: number): RunsHistoryVirtualEntry[] {
  const out: VirtualListEntry[] = []
  const perGroup = Math.ceil(rows / groups)
  let made = 0
  for (let g = 0; g < groups; g++) {
    out.push({ key: `g:${g}`, type: 'group', estimatedHeight: GROUP_H })
    for (let r = 0; r < perGroup && made < rows; r++, made++) {
      out.push({ key: `row:${g}:${r}`, type: 'row', estimatedHeight: ROW_H })
    }
  }
  return out as unknown as RunsHistoryVirtualEntry[]
}
function modelOf(entries: RunsHistoryVirtualEntry[]): VirtualListModel {
  const m = new VirtualListModel()
  m.setEntries(entries, 56)
  return m
}
function groupIndexList(entries: RunsHistoryVirtualEntry[]): number[] {
  const a: number[] = []
  for (let i = 0; i < entries.length; i++) if (entries[i].type === 'group') a.push(i)
  return a
}
/** 某组 header 的顶部 offset（在 model 中实时查询）。 */
function groupOffset(m: VirtualListModel, entries: RunsHistoryVirtualEntry[], g: number): number {
  return m.offsetAt(groupIndexList(entries)[g])
}

describe('RunsStickyGroupIndex — O(log G) 二分（100/1k/5k/10k）', () => {
  for (const rows of [100, 1000, 5000, 10000]) {
    it(`${rows} 行：group 索引预建，lookup 比较次数 O(log G) 且 entriesScanned=0`, () => {
      const groups = rows === 100 ? 10 : rows === 1000 ? 32 : rows === 5000 ? 71 : 100
      const entries = groupedEntries(rows, groups)
      const model = modelOf(entries)
      const idx = new RunsStickyGroupIndex()
      idx.rebuild(entries)
      expect(idx.groupCount).toBe(groups)
      expect(idx.getGroupEntryIndices()).toEqual(groupIndexList(entries))
      const bound = Math.ceil(Math.log2(groups + 1)) + 1
      let maxComparisons = 0
      let checks = 0
      for (let g = 0; g < groups; g++) {
        const gi = groupIndexList(entries)[g]
        const off = model.offsetAt(gi)
        const h = model.heightAt(gi)
        // 边界：真实头刚进入视口 → 不显示 sticky；头滚出自身高度 → 显示本组；下一组前一行 → 仍本组
        for (const top of [off, Math.max(0, off + h - 2), off + h - 1, off + h, off + Math.max(1, (model.offsetAt(gi + 2) || off + h + 1) - off - 1)]) {
          if (g === 0 && top === 0) {
            const r = idx.lookup(model, top)
            expect(r).toBeNull()
            expect(idx.last.result).toBe('top-zero')
            continue
          }
          const r = idx.lookup(model, top)
          checks += 1
          expect(idx.last.comparisons).toBeLessThanOrEqual(bound)
          maxComparisons = Math.max(maxComparisons, idx.last.comparisons)
          if (top >= off + h - 1 && top < (g + 1 < groups ? groupOffset(model, entries, g + 1) : Number.MAX_SAFE_INTEGER)) {
            expect(r).not.toBeNull()
            expect(r!.entryIndex).toBe(gi)
            expect(idx.last.result).toBe('sticky')
            expect(idx.last.entryIndex).toBe(gi)
          } else if (top < off + h - 1) {
            expect(r).toBeNull()
            expect(idx.last.result).toBe('none')
          }
        }
      }
      expect(checks).toBeGreaterThan(20)
      expect(maxComparisons).toBeLessThanOrEqual(bound)
      expect(idx.entriesScanned).toBe(0)
      expect(idx.lookupCount).toBeGreaterThan(0)
      // 比较次数增长是 log 级：G=100 时也远小于 entries 长度（10000 行时 100 组）
      expect(maxComparisons).toBeLessThanOrEqual(Math.ceil(Math.log2(groups)) + 2)
      if (rows === 10000) expect(maxComparisons).toBeLessThan(10) // 100 组 → ≤7；远小于 10000
    })
  }

  it('极端：10,000 个分组（每个 1 行）→ 比较次数 ≤ ceil(log2(10001))+1 ≈ 15，仍不扫描 entries', () => {
    const rows = 10000
    const groups = 10000
    const entries = groupedEntries(rows, groups)
    const model = modelOf(entries)
    const idx = new RunsStickyGroupIndex()
    idx.rebuild(entries)
    expect(idx.groupCount).toBe(groups)
    let maxC = 0
    for (let g = 0; g < groups; g += 137) {
      const gi = groupIndexList(entries)[g]
      const top = model.offsetAt(gi) + model.heightAt(gi) // 头滚出自身高度
      const r = idx.lookup(model, top)
      expect(r).not.toBeNull()
      expect(r!.entryIndex).toBe(gi)
      maxC = Math.max(maxC, idx.last.comparisons)
    }
    expect(maxC).toBeLessThanOrEqual(Math.ceil(Math.log2(groups + 1)) + 1)
    expect(maxC).toBeGreaterThan(10) // 10k groups → log2≈13.3，确实接近 log G
    expect(idx.entriesScanned).toBe(0)
  })

  it('无 group：不访问 model、不显示；单 group：顶部不双层、滚出后保持吸顶', () => {
    const rowsOnly = Array.from({ length: 20 }, (_, i) => ({ key: `r:${i}`, type: 'row', estimatedHeight: ROW_H })) as unknown as RunsHistoryVirtualEntry[]
    const m0 = modelOf(rowsOnly)
    const i0 = new RunsStickyGroupIndex()
    i0.rebuild(rowsOnly)
    expect(i0.groupCount).toBe(0)
    expect(i0.lookup(m0, 100)).toBeNull()
    expect(i0.last).toMatchObject({ comparisons: 0, visitedGroups: 0, entryIndex: -1, result: 'no-groups' })

    const one = [{ key: 'g:only', type: 'group', estimatedHeight: GROUP_H }, ...rowsOnly] as unknown as RunsHistoryVirtualEntry[]
    const m1 = modelOf(one)
    const i1 = new RunsStickyGroupIndex()
    i1.rebuild(one)
    expect(i1.groupCount).toBe(1)
    expect(i1.lookup(m1, 0)).toBeNull()
    expect(i1.last.result).toBe('top-zero')
    expect(i1.lookup(m1, GROUP_H - 2)).toBeNull() // 真实头仍在顶部
    expect(i1.last.result).toBe('none')
    const hit = i1.lookup(m1, GROUP_H - 1)
    expect(hit?.entryIndex).toBe(0)
    expect(i1.last.result).toBe('sticky')
    expect(i1.last.comparisons).toBe(1)
    expect(i1.lookup(m1, 10_000)?.entryIndex).toBe(0) // 只有一组：一直吸顶
    expect(i1.entriesScanned).toBe(0)
  })
})

describe('RunsStickyGroupIndex — 动态高度 / 展开 / append / prepend / reset', () => {
  it('动态高度：model.applyHeights 改变前面行高后，group offset 实时一致（不缓存旧 offset）', () => {
    const entries = groupedEntries(90, 3) // 30 rows/group
    const model = modelOf(entries)
    const groups = groupIndexList(entries)
    const idx = new RunsStickyGroupIndex()
    idx.rebuild(entries)
    // 初始：scroll 到 group2 头滚出自身高度 → sticky group2
    const off2Before = model.offsetAt(groups[2])
    expect(idx.lookup(model, off2Before + GROUP_H)?.entryIndex).toBe(groups[2])
    // 把 group0 的第一行测成 500px（在 group2 之前）
    const tallKey = entries[groups[0] + 1].key
    model.applyHeights([{ key: tallKey, height: 500 }])
    const off2After = model.offsetAt(groups[2])
    expect(off2After).toBe(off2Before + 440)
    // 旧 offset 现在落在 group1 内（不能仍返回 group2）；新 offset 才返回 group2
    const oldHit = idx.lookup(model, off2Before + GROUP_H)
    expect(oldHit?.entryIndex).not.toBe(groups[2])
    const newHit = idx.lookup(model, off2After + GROUP_H)
    expect(newHit?.entryIndex).toBe(groups[2])
    expect(idx.last.result).toBe('sticky')
    // 把 group1 整个 header 高度测成 80：sticky 阈值随实时 heightAt 变化
    const g1 = groups[1]
    model.applyHeights([{ key: entries[g1].key, height: 80 }])
    const off1 = model.offsetAt(g1)
    expect(idx.lookup(model, off1 + 78)).toBeNull() // top < 80-1 → 真实头仍显示
    expect(idx.lookup(model, off1 + 80)?.entryIndex).toBe(g1)
    expect(idx.entriesScanned).toBe(0)
  })

  it('展开行插入：group 下标后移后 rebuild，lookup 指向新的 group entry 下标；offset 仍正确', () => {
    const entries = groupedEntries(90, 3)
    const model = modelOf(entries)
    const idx = new RunsStickyGroupIndex()
    idx.rebuild(entries)
    const groupsBefore = groupIndexList(entries)
    // 在 group1 中间插入一个 expanded entry（模拟 buildRunsHistoryEntries(expandedKey)）
    const insertAt = groupsBefore[1] + 3
    const withExpanded = [...entries.slice(0, insertAt), { key: 'x:row:expanded', type: 'expanded', estimatedHeight: 140 } as unknown as RunsHistoryVirtualEntry, ...entries.slice(insertAt)]
    expect(withExpanded.length).toBe(entries.length + 1)
    model.setEntries(withExpanded, 56)
    idx.rebuild(withExpanded)
    const groupsAfter = groupIndexList(withExpanded)
    expect(groupsAfter[0]).toBe(groupsBefore[0])
    expect(groupsAfter[1]).toBe(groupsBefore[1])
    expect(groupsAfter[2]).toBe(groupsBefore[2] + 1) // 后面的分组整体后移 1
    const g2 = groupsAfter[2]
    // 给展开行测高（前面的高度变化）
    model.applyHeights([{ key: 'x:row:expanded', height: 240 }])
    const off2 = model.offsetAt(g2)
    const hit = idx.lookup(model, off2 + model.heightAt(g2))
    expect(hit?.entryIndex).toBe(g2)
    expect(withExpanded[hit!.entryIndex].type).toBe('group')
    // 收起：entries 回原样 → rebuild 后 group2 下标回到原值
    model.setEntries(entries, 56)
    idx.rebuild(entries)
    expect(idx.getGroupEntryIndices()).toEqual(groupsBefore)
    expect(idx.lookup(model, model.offsetAt(groupsBefore[2]) + GROUP_H)?.entryIndex).toBe(groupsBefore[2])
  })

  it('append：appendFrom 增量补 group 下标；旧下标不变，新组可定位；prepend/reset 用 rebuild', () => {
    const base = groupedEntries(60, 3)
    const model = modelOf(base)
    const idx = new RunsStickyGroupIndex()
    idx.rebuild(base)
    const oldGroups = idx.getGroupEntryIndices()
    // append 末尾新增 2 组（每组 group + 10 rows）
    const added = groupedEntries(20, 2).map((e, i) => ({ ...e, key: `app:${i}:${e.key}` })) as unknown as RunsHistoryVirtualEntry[]
    const appended = [...base, ...added]
    model.setEntries(appended, 56)
    idx.appendFrom(appended, base.length)
    expect(idx.groupCount).toBe(5)
    expect(idx.getGroupEntryIndices().slice(0, 3)).toEqual(oldGroups)
    const newGroup3 = groupIndexList(appended)[3]
    const off3 = model.offsetAt(newGroup3)
    expect(idx.lookup(model, off3 + GROUP_H)?.entryIndex).toBe(newGroup3)
    expect(idx.entriesScanned).toBe(0)
    // prepend：在开头插入一个新组 → 所有旧下标后移，必须 rebuild
    const prep = groupedEntries(10, 1).map((e, i) => ({ ...e, key: `pre:${i}:${e.key}` })) as unknown as RunsHistoryVirtualEntry[]
    const prepended = [...prep, ...appended]
    model.setEntries(prepended, 56)
    idx.rebuild(prepended)
    const gAfter = groupIndexList(prepended)
    expect(idx.getGroupEntryIndices()).toEqual(gAfter)
    expect(idx.lookup(model, model.offsetAt(gAfter[2]) + GROUP_H)?.entryIndex).toBe(gAfter[2]) // 原 group1 现在第 2 组
    // reset：完全不同的 entries → rebuild，旧 groupCount 不残留
    const reset = groupedEntries(30, 1)
    model.setEntries(reset, 56)
    idx.rebuild(reset)
    expect(idx.groupCount).toBe(1)
    expect(idx.getGroupEntryIndices()).toEqual(groupIndexList(reset))
    // 非法 appendFrom（from 不等于旧长度）自动回退 rebuild
    idx.appendFrom(groupedEntries(50, 4), 1)
    expect(idx.groupCount).toBe(4)
    expect(idx.getGroupEntryIndices()).toEqual(groupIndexList(groupedEntries(50, 4)))
  })
})
