import { describe, expect, it } from 'vitest'
import type { Job } from '../../api'
import type { JobsGroupServerEntry } from '../jobsGroupsCursor'
import {
  JobsListAccumulator,
  JobsVirtualGeometry,
  jobsGroupChildKey,
  jobsGroupHeaderKey,
  jobsLooseRowKey,
  jobsVirtualRenderIndices,
  jobsVirtualRowAria,
  type JobsVirtualRange,
} from '../jobsVirtualList'

function mkJob(id: number, name: string, extra: Partial<Job> = {}): Job {
  return {
    id,
    name,
    source_conn_id: 1,
    target_conn_id: 9,
    target_db: 'WH',
    cron: '',
    enabled: true,
    parallelism: 1,
    verify_rows: false,
    tables: [],
    created_at: '2026-12-01T10:00:00+08:00',
    ...extra,
  }
}

function loose(id: number, extra: Partial<Job> = {}): JobsGroupServerEntry {
  return { kind: 'job', job: mkJob(id, `loose-${id}`, extra) }
}

function group(id: number, kidIds: number[], extra: Partial<Job> = {}): JobsGroupServerEntry {
  return {
    kind: 'group',
    job: mkJob(id, `group-${id}`, extra),
    kids: kidIds.map((kid) => mkJob(kid, `kid-${kid}`, { parent_id: id })),
  }
}

function rowKeys(a: JobsListAccumulator): string[] {
  return a.getRows().map((r) => r.key)
}
function entryKeys(a: JobsListAccumulator): string[] {
  return a.getEntries().map((e) => (e.kind === 'group' ? jobsGroupHeaderKey(e.job.id) : jobsLooseRowKey(e.job.id)))
}

describe('JobsListAccumulator — 扁平行 / key / 父子组完整', () => {
  it('group-header / group-child / loose-job 按 entries 顺序展开；稳定 key g:/k:/j:；kids 保序且 isFirst/isLast 正确', () => {
    const a = new JobsListAccumulator()
    a.append([loose(7), group(100, [103, 102, 101]), loose(5)])
    expect(entryKeys(a)).toEqual(['j:7', 'g:100', 'j:5'])
    expect(rowKeys(a)).toEqual(['j:7', 'g:100', 'k:100:103', 'k:100:102', 'k:100:101', 'j:5'])
    expect(a.getRowCount()).toBe(6)
    const rows = a.getRows()
    expect(rows[1]).toMatchObject({ kind: 'group-header', job: { id: 100 }, kidCount: 3 })
    expect(rows[2]).toMatchObject({ kind: 'group-child', parentJobId: 100, childIndex: 0, isFirstChild: true, isLastChild: false })
    expect(rows[3]).toMatchObject({ kind: 'group-child', childIndex: 1, isFirstChild: false, isLastChild: false })
    expect(rows[4]).toMatchObject({ kind: 'group-child', childIndex: 2, isFirstChild: false, isLastChild: true })
    expect(rows[5]).toMatchObject({ kind: 'loose-job', job: { id: 5 } })
    // childrenByParent / jobById / 归属
    expect(a.getChildrenByParent().get(100)?.map((k) => k.id)).toEqual([103, 102, 101])
    expect(a.getJob(103)?.parent_id).toBe(100)
    expect(a.getJob(7)?.name).toBe('loose-7')
    expect(a.getSourceIds()).toEqual([1])
    expect(a.getSnapshot()).toMatchObject({
      entryCount: 3,
      rowCount: 6,
      jobCount: 6,
      kindCounts: { groupHeader: 1, groupChild: 3, looseJob: 2 },
    })
    // 组完整：rowKeys 中 g: 后紧跟它自己的 k: 序列，全局无重复
    expect(new Set(rowKeys(a)).size).toBe(rowKeys(a).length)
    expect(rowKeys(a).slice(1, 5)).toEqual(['g:100', 'k:100:103', 'k:100:102', 'k:100:101'])
    expect(jobsGroupHeaderKey(100)).toBe('g:100')
    expect(jobsGroupChildKey(100, 103)).toBe('k:100:103')
    expect(jobsLooseRowKey(7)).toBe('j:7')
  })

  it('首次 append 从 0 行开始；appendFrom=旧行数；原有 rows 数组引用不变（原地追加）', () => {
    const a = new JobsListAccumulator()
    const rowsRef = a.getRows()
    const first = a.append([loose(1), loose(2)])
    expect(first.appendFrom).toBe(0)
    expect(first.stats).toMatchObject({ itemsProcessed: 2, addedEntries: 2, addedRows: 2, existingScanned: 0 })
    const second = a.append([loose(3), group(10, [11, 12])])
    expect(second.appendFrom).toBe(2)
    expect(second.stats).toMatchObject({
      itemsProcessed: 2,
      addedEntries: 2,
      addedRows: 4,
      updatedEntries: 0,
      conflicts: 0,
      droppedKids: 0,
      structuralChanges: 0,
      existingScanned: 0,
    })
    expect(second.stats.mapWrites).toBeGreaterThan(0)
    expect(a.getRows()).toBe(rowsRef)
    expect(rowKeys(a)).toEqual(['j:1', 'j:2', 'j:3', 'g:10', 'k:10:11', 'k:10:12'])
    expect(a.getEntryCount()).toBe(4)
    expect(a.getRowCount()).toBe(6)
    expect(a.getSnapshot().appendHistory).toHaveLength(2)
    expect(a.getSnapshot().appendHistory[1].seq).toBe(2)
  })
})

describe('JobsListAccumulator — 同 entry 字段更新不丢最新 / 跨角色冲突诊断', () => {
  it('同 loose entry key：替换 job 字段（name/enabled/source），不新增行、不重复；sourceCounts 增量更新', () => {
    const a = new JobsListAccumulator()
    a.append([loose(1, { name: 'old', source_conn_id: 1 }), loose(2, { source_conn_id: 2 })])
    const beforeRows = rowKeys(a)
    const oldJob = a.getJob(1)
    const r = a.append([loose(1, { name: 'new', enabled: false, source_conn_id: 3 })])
    expect(r.appendFrom).toBe(2)
    expect(r.stats).toMatchObject({
      itemsProcessed: 1,
      addedEntries: 0,
      updatedEntries: 1,
      updatedRows: 1,
      addedRows: 0,
      conflicts: 0,
      droppedKids: 0,
      existingScanned: 0,
    })
    expect(rowKeys(a)).toEqual(beforeRows)
    expect(a.getEntryCount()).toBe(2)
    expect(a.getJob(1)).toMatchObject({ name: 'new', enabled: false, source_conn_id: 3 })
    expect(a.getJob(1)).not.toBe(oldJob)
    expect(a.getRows()[0].job).not.toBe(oldJob)
    expect(a.getRows()[0].job.name).toBe('new')
    // 旧 job 对象未被就地改写（引用替换，可触发 Vue 子组件更新）
    expect(oldJob?.name).toBe('old')
    expect(new Set(a.getSourceIds())).toEqual(new Set([2, 3]))
    const detail = a.getEntries()[0]
    expect(detail.kind === 'job' && detail.job.name).toBe('new')
  })

  it('同 group entry key：更新父任务与已有 kid 字段；不新增/重复行；childrenByParent / jobById 同步', () => {
    const a = new JobsListAccumulator()
    a.append([group(100, [101, 102], { name: 'g-old' }), loose(5)])
    const r = a.append([
      {
        kind: 'group',
        job: mkJob(100, 'g-new', { enabled: false }),
        kids: [mkJob(101, 'kid-101-new', { parent_id: 100 }), mkJob(102, 'kid-102', { parent_id: 100 })],
      },
    ])
    expect(r.appendFrom).toBe(4)
    expect(r.stats).toMatchObject({
      itemsProcessed: 1,
      updatedEntries: 1,
      updatedRows: 3,
      addedEntries: 0,
      addedRows: 0,
      conflicts: 0,
      structuralChanges: 0,
      existingScanned: 0,
    })
    expect(rowKeys(a)).toEqual(['g:100', 'k:100:101', 'k:100:102', 'j:5'])
    expect(a.getJob(100)).toMatchObject({ name: 'g-new', enabled: false })
    expect(a.getJob(101)?.name).toBe('kid-101-new')
    expect(a.getJob(102)?.name).toBe('kid-102')
    expect(a.getRows()[0].job.name).toBe('g-new')
    expect(a.getRows()[0].kids?.map((k) => k.name)).toEqual(['kid-101-new', 'kid-102'])
    expect(a.getRows()[1].job.name).toBe('kid-101-new')
    expect(a.getChildrenByParent().get(100)?.map((k) => k.name)).toEqual(['kid-101-new', 'kid-102'])
    expect(new Set(rowKeys(a)).size).toBe(4)
  })

  it('同 job id 跨角色/重复冲突：跳过冲突 entry、丢弃冲突 kid、不重复显示；诊断计数与 details 正确', () => {
    const a = new JobsListAccumulator()
    a.append([loose(5), group(10, [11, 12])])
    const r = a.append([
      loose(11), // 已是 g:10 的 kid → entry-role-conflict，跳过
      group(20, [11, 21, 21, 22]), // kid 11 跨组冲突；21 重复；保留 [21,22]
      group(5, [30]), // 父 id 5 已是 loose → 整组跳过
      group(40, [40, 41]), // 40 同时作父/子 → kid 40 丢弃；保留 [41]
    ])
    expect(r.appendFrom).toBe(4)
    expect(r.stats.itemsProcessed).toBe(4)
    expect(r.stats.conflicts).toBe(5)
    expect(r.stats.skippedEntries).toBe(2)
    expect(r.stats.droppedKids).toBe(3)
    expect(r.stats.addedEntries).toBe(2)
    expect(r.stats.addedRows).toBe(5)
    expect(r.stats.existingScanned).toBe(0)
    expect(entryKeys(a)).toEqual(['j:5', 'g:10', 'g:20', 'g:40'])
    expect(rowKeys(a)).toEqual([
      'j:5',
      'g:10',
      'k:10:11',
      'k:10:12',
      'g:20',
      'k:20:21',
      'k:20:22',
      'g:40',
      'k:40:41',
    ])
    expect(new Set(rowKeys(a)).size).toBe(rowKeys(a).length)
    expect(a.getJob(11)?.name).toBe('kid-11') // 保持原所属 g:10 的 kid
    expect(a.getJob(30)).toBeUndefined() // 整组跳过 → kid 未加载
    expect(a.getJob(40)?.name).toBe('group-40') // 父任务 owner 不被 kid 覆盖
    expect(a.getChildrenByParent().get(20)?.map((k) => k.id)).toEqual([21, 22])
    expect(a.getChildrenByParent().get(40)?.map((k) => k.id)).toEqual([41])
    const snap = a.getSnapshot()
    expect(snap.totalConflicts).toBe(5)
    expect(snap.totalDroppedKids).toBe(3)
    expect(snap.totalSkippedEntries).toBe(2)
    const kinds = snap.conflictDetails.map((d) => d.kind)
    expect(kinds).toContain('entry-role-conflict')
    expect(kinds).toContain('kid-role-conflict')
    expect(kinds).toContain('duplicate-kid')
  })

  it('已存在 group 带来新 kid（结构变化）：全量重建 rows 保持 g→k 顺序、appendFrom=null、existingScanned>0；之后恢复 fast path', () => {
    const a = new JobsListAccumulator()
    a.append([group(50, [51]), loose(9)])
    const r = a.append([
      {
        kind: 'group',
        job: mkJob(50, 'group-50-v2'),
        kids: [mkJob(51, 'kid-51-v2', { parent_id: 50 }), mkJob(52, 'kid-52', { parent_id: 50 })],
      },
    ])
    expect(r.appendFrom).toBeNull()
    expect(r.stats.structuralChanges).toBe(1)
    expect(r.stats.existingScanned).toBeGreaterThan(0)
    expect(rowKeys(a)).toEqual(['g:50', 'k:50:51', 'k:50:52', 'j:9'])
    expect(a.getJob(50)?.name).toBe('group-50-v2')
    expect(a.getJob(51)?.name).toBe('kid-51-v2')
    expect(a.getJob(52)?.name).toBe('kid-52')
    expect(a.getChildrenByParent().get(50)?.map((k) => k.id)).toEqual([51, 52])
    expect(new Set(rowKeys(a)).size).toBe(4)

    const r2 = a.append([loose(10)])
    expect(r2.appendFrom).toBe(4)
    expect(r2.stats).toMatchObject({ itemsProcessed: 1, addedRows: 1, existingScanned: 0, structuralChanges: 0 })
    expect(rowKeys(a)).toEqual(['g:50', 'k:50:51', 'k:50:52', 'j:9', 'j:10'])
  })

  it('reset 清理全部 Map/计数/限长历史；旧数组引用保留并原地清空；reset 后重新从第一页构建', () => {
    const a = new JobsListAccumulator()
    const rowsRef = a.getRows()
    a.append([group(1, [2, 3]), loose(4)])
    a.reset()
    expect(a.getRows()).toBe(rowsRef)
    expect(a.getRows()).toEqual([])
    expect(a.getEntries()).toEqual([])
    expect(a.getRowCount()).toBe(0)
    expect(a.getSourceIds()).toEqual([])
    expect(a.getJob(2)).toBeUndefined()
    expect(a.getSnapshot()).toMatchObject({
      entryCount: 0,
      rowCount: 0,
      jobCount: 0,
      totalConflicts: 0,
      totalDroppedKids: 0,
      totalStructuralChanges: 0,
      lastAppend: null,
      appendHistory: [],
      conflictDetails: [],
    })
    const again = a.append([loose(7)])
    expect(again.appendFrom).toBe(0)
    expect(again.stats.seq).toBe(1)
    expect(rowKeys(a)).toEqual(['j:7'])
  })

  it('appendHistory ≤64、conflictDetails ≤32（诊断限长，内存有界）', () => {
    const a = new JobsListAccumulator()
    a.append([loose(1)])
    for (let i = 0; i < 80; i += 1) a.append([loose(100 + i)])
    const snap = a.getSnapshot()
    expect(snap.appendHistory.length).toBe(64)
    expect(snap.appendHistory[snap.appendHistory.length - 1].seq).toBe(81)
    expect(snap.lastAppend?.seq).toBe(81)

    const b = new JobsListAccumulator()
    b.append([loose(1)])
    // 每次让 loose(1) 同时作为新 group 的 kid（跨角色冲突）→ 每次一个 conflict detail。
    for (let i = 0; i < 40; i += 1) b.append([group(500 + i, [1])])
    const bs = b.getSnapshot()
    expect(bs.totalConflicts).toBeGreaterThanOrEqual(40)
    expect(bs.conflictDetails.length).toBeLessThanOrEqual(32)
  })
})

describe('JobsVirtualGeometry — 24 页 append / 动态高 / 锚点 / 范围 / measured 生命周期', () => {
  function rowsOf(n: number, prefix = 'j'): { key: string; kind: 'loose-job' }[] {
    return Array.from({ length: n }, (_, i) => ({ key: `${prefix}:${i + 1}`, kind: 'loose-job' as const }))
  }

  it('setRows/offsets 基本几何 + 二分 range/visibleRange（含 overscan）', () => {
    const g = new JobsVirtualGeometry({ defaultEstimate: 60, overscanPx: 120 })
    g.setRows(rowsOf(20))
    expect(g.count).toBe(20)
    expect(g.totalHeight).toBe(1200)
    expect(g.offsetAt(0)).toBe(0)
    expect(g.offsetAt(5)).toBe(300)
    expect(g.offsetAt(99)).toBe(1200)
    expect(g.indexAtOffset(0)).toBe(0)
    expect(g.indexAtOffset(299.9)).toBe(4)
    expect(g.indexAtOffset(300)).toBe(5)
    expect(g.indexAtOffset(1200)).toBe(19)
    expect(g.range(0, 300)).toEqual({ start: 0, end: 7 }) // (0+300+120)/60 = 7
    expect(g.visibleRange(0, 300)).toEqual({ start: 0, end: 5 })
    // scrollTop 600：top=480 → index 8；bottom=1020（不含）→ index 16 → end 17
    expect(g.range(600, 300)).toEqual({ start: 8, end: 17 })
    expect(g.visibleRange(600, 300)).toEqual({ start: 10, end: 15 })
    expect(g.range(999999, 300)).toEqual({ start: 19, end: 20 })
    expect(g.visibleRange(999999, 300)).toEqual({ start: 19, end: 20 })
  })

  it('appendRows O(new)：只追加新行、保留 measured 与旧 offsets；重复 key 抛错', () => {
    const g = new JobsVirtualGeometry({ defaultEstimate: 60 })
    g.setRows(rowsOf(10))
    g.applyHeights([{ index: 3, height: 100 }])
    const oldOffsets = [0, 60, 120, 180, 280, 340, 400]
    const readOld = () => Array.from({ length: 7 }, (_, i) => g.offsetAt(i))
    expect(readOld()).toEqual(oldOffsets)
    expect(g.measuredCount).toBe(1)
    const added = g.appendRows(rowsOf(5, 'n').map((r) => ({ ...r, key: `x:${r.key}` })))
    expect(added).toBe(5)
    expect(g.count).toBe(15)
    expect(readOld()).toEqual(oldOffsets)
    expect(g.heightAt(3)).toBe(100)
    expect(g.measuredCount).toBe(1)
    // 新行从旧总高继续：10 rows with one +40 → 640；5 new × 60 = 300 → 940
    expect(g.offsetAt(10)).toBe(640)
    expect(g.totalHeight).toBe(940)
    expect(g.keyAt(10)).toBe('x:n:1')
    expect(g.indexOfKey('x:n:5')).toBe(14)
    expect(() => g.appendRows([{ key: 'x:n:5', kind: 'loose-job' }])).toThrow(/duplicate append key/)
  })

  it('动态高锚点补偿：上方行变高时 scrollTop 补偿，锚点行视觉位置不变；锚点行自身/下方变高不影响其顶部', () => {
    const g = new JobsVirtualGeometry({ defaultEstimate: 60, overscanPx: 0 })
    g.setRows(rowsOf(30))
    // 视口顶部在 row 10（offset 600）
    let res = g.applyHeightsWithAnchor([{ key: 'j:4', height: 180 }], 600) // index 3 +120
    expect(res.changed).toBe(true)
    expect(res.minChanged).toBe(3)
    expect(res.scrollTop).toBe(720) // row 10 新 offset = 720
    expect(g.offsetAt(10)).toBe(720)
    expect(g.totalHeight).toBe(30 * 60 + 120)
    // 应用补偿后，锚点行 j:11 的顶部仍在 scrollTop
    expect(g.captureAnchor(720)).toMatchObject({ key: 'j:11', index: 10, delta: 0 })
    // 锚点行自身 60→90：offset 不变 → scrollTop 不变（行顶保持不动）
    res = g.applyHeightsWithAnchor([{ key: 'j:11', height: 90 }], 720)
    expect(res.changed).toBe(true)
    expect(res.scrollTop).toBe(720)
    expect(g.offsetAt(10)).toBe(720)
    expect(g.offsetAt(11)).toBe(810)
    // 锚点下方行变高：锚点行 offset 不变 → scrollTop 不变
    res = g.applyHeightsWithAnchor([{ key: 'j:20', height: 150 }], 720)
    expect(res.changed).toBe(true)
    expect(res.scrollTop).toBe(720)
    // 无可变更新：changed=false，scrollTop 原样
    res = g.applyHeightsWithAnchor([{ key: 'j:20', height: 150 }], 720)
    expect(res).toEqual({ changed: false, scrollTop: 720, minChanged: -1 })
    expect(g.measuredCount).toBe(3)
  })

  it('锚点行被删除（key 不存在）时 restoreAnchor=null；无变化不重算', () => {
    const g = new JobsVirtualGeometry({ defaultEstimate: 50 })
    g.setRows(rowsOf(5))
    const anchor = g.captureAnchor(120)
    expect(anchor).toMatchObject({ key: 'j:3', index: 2, delta: 20 })
    if (!anchor) throw new Error('anchor should not be null')
    expect(g.restoreAnchor(anchor)).toBe(120)
    g.setRows([{ key: 'j:1', kind: 'loose-job' }, { key: 'j:3', kind: 'loose-job' }, { key: 'j:4', kind: 'loose-job' }])
    expect(g.restoreAnchor(anchor)).toBe(70)
    g.setRows([])
    expect(g.captureAnchor(0)).toBeNull()
    expect(g.range(0, 300)).toEqual({ start: 0, end: 0 })
    expect(g.count).toBe(0)
    expect(g.totalHeight).toBe(0)
  })

  it('measured 生命周期：setRows(clearMeasured:true) 清空；clearMeasured:false 仅修剪失效 key；append 保留', () => {
    const g = new JobsVirtualGeometry({ defaultEstimate: 60 })
    g.setRows(rowsOf(5))
    g.applyHeights([{ key: 'j:2', height: 90 }, { key: 'j:4', height: 100 }])
    expect(g.measuredCount).toBe(2)
    // 保留仍存在的 key（j:2），修剪 j:4 不再存在
    g.setRows([
      { key: 'j:1', kind: 'loose-job' },
      { key: 'j:2', kind: 'loose-job' },
      { key: 'j:3', kind: 'loose-job' },
    ], { clearMeasured: false })
    expect(g.measuredCount).toBe(1)
    expect(g.heightAt(1)).toBe(90)
    expect(g.heightAt(2)).toBe(60)
    // append 保留 measured
    g.appendRows([{ key: 'j:4', kind: 'loose-job' }, { key: 'j:5', kind: 'loose-job' }])
    expect(g.heightAt(1)).toBe(90)
    expect(g.measuredCount).toBe(1)
    // 全量替换默认清空
    g.setRows(rowsOf(3))
    expect(g.measuredCount).toBe(0)
    expect(g.heightAt(1)).toBe(60)
    g.applyHeights([{ key: 'j:2', height: 70 }])
    g.clearMeasured()
    expect(g.measuredCount).toBe(0)
    expect(g.heightAt(1)).toBe(70) // 已生效高度仍保留；仅清 measured 缓存
  })

  it('长序列 append 非 O(N²) 结构证据：50 页 × 50 行 = 2500 行，每页只处理 50 条、旧 offsets 不变、mapWrites 恒定', () => {
    const a = new JobsListAccumulator()
    const g = new JobsVirtualGeometry({ defaultEstimate: 60, overscanPx: 420 })
    const pages = 50
    const perPage = 50
    const samples: Array<{ page: number; items: number; addedRows: number; existingScanned: number; mapWrites: number; ms: number }> = []
    for (let p = 0; p < pages; p += 1) {
      const items = Array.from({ length: perPage }, (_, i) => loose(p * perPage + i + 1))
      const t0 = performance.now()
      const outcome = a.append(items)
      const built = a.getRows().slice(p * perPage, (p + 1) * perPage)
      g.appendRows(built)
      const ms = performance.now() - t0
      expect(outcome.appendFrom).toBe(p * perPage)
      expect(outcome.stats.itemsProcessed).toBe(perPage)
      expect(outcome.stats.addedRows).toBe(perPage)
      expect(outcome.stats.existingScanned).toBe(0)
      expect(outcome.stats.updatedEntries).toBe(0)
      expect(outcome.stats.conflicts).toBe(0)
      samples.push({ page: p + 1, items: outcome.stats.itemsProcessed, addedRows: outcome.stats.addedRows, existingScanned: outcome.stats.existingScanned, mapWrites: outcome.stats.mapWrites, ms })
      if ([0, 9, 24, 49].includes(p)) {
        // 追加不改变此前 offsets / measured
        expect(g.offsetAt(1)).toBe(60)
        expect(g.offsetAt(10)).toBe(600)
      }
    }
    expect(a.getEntryCount()).toBe(2500)
    expect(a.getRowCount()).toBe(2500)
    expect(g.count).toBe(2500)
    expect(g.totalHeight).toBe(2500 * 60)
    // mapWrites 每页恒定（新增 job 的 owner/job/source + entry/row 注册），不会随历史页数增长
    const writes = samples.map((s) => s.mapWrites)
    expect(new Set(writes).size).toBe(1)
    expect(writes[0]).toBeLessThanOrEqual(perPage * 8)
    expect(samples.every((s) => s.existingScanned === 0)).toBe(true)
    // items processed 每页恒 50；第一页与最后页相同 → 累计 O(pages×pageSize)，非 O(N²) 扫描结构证据
    expect(samples[0].items).toBe(perPage)
    expect(samples[pages - 1].items).toBe(perPage)
    const snap = a.getSnapshot()
    expect(snap.appendHistory).toHaveLength(50)
    expect(snap.appendHistory.every((s) => s.existingScanned === 0 && s.itemsProcessed === 50)).toBe(true)
    // 记录到测试输出（不用于脆弱的时间门槛断言）
    const first = samples.slice(0, 5).reduce((n, s) => n + s.ms, 0) / 5
    const last = samples.slice(-5).reduce((n, s) => n + s.ms, 0) / 5
    // eslint-disable-next-line no-console
    console.info(`[jobsVirtualList] 50-page append: first5Avg=${first.toFixed(3)}ms last5Avg=${last.toFixed(3)}ms mapWrites=${writes[0]} existingScanned=0`)
  })
})

describe('JobsVirtualRows — 渲染下标 / ARIA', () => {
  it('jobsVirtualRenderIndices：窗口 + pin 行去重、升序；pin 在窗口内不重复；无效 pin 忽略', () => {
    const range: JobsVirtualRange = { start: 10, end: 14 }
    expect(jobsVirtualRenderIndices(range, -1, 20)).toEqual([10, 11, 12, 13])
    expect(jobsVirtualRenderIndices(range, 12, 20)).toEqual([10, 11, 12, 13])
    expect(jobsVirtualRenderIndices(range, 15, 20)).toEqual([10, 11, 12, 13, 15])
    expect(jobsVirtualRenderIndices(range, 3, 20)).toEqual([3, 10, 11, 12, 13])
    expect(jobsVirtualRenderIndices(range, 99, 20)).toEqual([10, 11, 12, 13])
    expect(jobsVirtualRenderIndices({ start: 0, end: 0 }, 0, 0)).toEqual([])
    expect(jobsVirtualRenderIndices({ start: 5, end: 8 }, 6, 10)).toEqual([5, 6, 7])
  })

  it('jobsVirtualRowAria：role=listitem + posinset/setsize + level（header/loose=1，child=2）+ 可读 label', () => {
    const a = new JobsListAccumulator()
    a.append([loose(1), group(10, [11, 12])])
    const rows = a.getRows()
    const total = rows.length
    const looseAria = jobsVirtualRowAria(rows[0], 0, total)
    expect(looseAria).toMatchObject({ role: 'listitem', 'aria-posinset': 1, 'aria-setsize': total, 'aria-level': 1 })
    expect(looseAria['aria-label']).toContain('任务 loose-1')
    const headerAria = jobsVirtualRowAria(rows[1], 1, total)
    expect(headerAria).toMatchObject({ role: 'listitem', 'aria-posinset': 2, 'aria-setsize': total, 'aria-level': 1 })
    expect(headerAria['aria-label']).toContain('总任务 group-10')
    expect(headerAria['aria-label']).toContain('2 个子任务')
    const childAria = jobsVirtualRowAria(rows[2], 2, total)
    expect(childAria).toMatchObject({ role: 'listitem', 'aria-posinset': 3, 'aria-setsize': total, 'aria-level': 2 })
    expect(childAria['aria-label']).toContain('子任务 kid-11')
    expect(childAria['aria-label']).toContain('属于总任务 group-10')
    // 所有 posinset 1..total 唯一、setsize 一致
    const all = rows.map((r, i) => jobsVirtualRowAria(r, i, total))
    expect(all.map((x) => x['aria-posinset'])).toEqual(Array.from({ length: total }, (_, i) => i + 1))
    expect(all.every((x) => x['aria-setsize'] === total)).toBe(true)
  })

  it('500 子任务大组：扁平行 501（1 header + 500 child），key 唯一且 header 后紧跟全部 child；ARIA setsize=501', () => {
    const a = new JobsListAccumulator()
    const kids = Array.from({ length: 500 }, (_, i) => mkJob(1000 + i, `kid-${i}`, { parent_id: 9 }))
    a.append([{ kind: 'group', job: mkJob(9, 'big-group'), kids }, loose(1)])
    expect(a.getEntryCount()).toBe(2)
    expect(a.getRowCount()).toBe(502)
    const keys = rowKeys(a)
    expect(keys[0]).toBe('g:9')
    expect(keys.slice(1, 501)).toEqual(Array.from({ length: 500 }, (_, i) => `k:9:${1000 + i}`))
    expect(keys[501]).toBe('j:1')
    expect(new Set(keys).size).toBe(502)
    const hdr = a.getRows()[0]
    expect(jobsVirtualRowAria(hdr, 0, 502)).toMatchObject({ 'aria-setsize': 502, 'aria-posinset': 1 })
    expect(a.getChildrenByParent().get(9)?.length).toBe(500)
  })
})

describe('JobsListAccumulator — 动态高更新与几何协作（就地 append 场景）', () => {
  it('append 新行后按 key 写实测高度只重算尾部；锚点 scrollTop 不变', () => {
    const a = new JobsListAccumulator()
    const g = new JobsVirtualGeometry({ defaultEstimate: 60, overscanPx: 0 })
    a.append([loose(1), loose(2), loose(3)])
    g.appendRows(a.getRows())
    // 已测旧行 1/2/3
    let res = g.applyHeightsWithAnchor([{ key: 'j:1', height: 80 }, { key: 'j:2', height: 90 }, { key: 'j:3', height: 70 }], 0)
    expect(res.changed).toBe(true)
    // 滚动到 row2 顶部（offset 80）；追加新页
    const anchorTop = g.offsetAt(1)
    expect(anchorTop).toBe(80)
    a.append([loose(4), loose(5)])
    g.appendRows(a.getRows().slice(3))
    expect(g.totalHeight).toBe(80 + 90 + 70 + 60 + 60)
    // 测新行（尾部）不应改变锚点行顶部的 scrollTop
    res = g.applyHeightsWithAnchor([{ key: 'j:4', height: 100 }, { key: 'j:5', height: 50 }], anchorTop)
    expect(res.changed).toBe(true)
    expect(res.scrollTop).toBe(anchorTop)
    expect(res.minChanged).toBe(3)
    expect(g.totalHeight).toBe(80 + 90 + 70 + 100 + 50)
    expect(g.offsetAt(3)).toBe(80 + 90 + 70)
    // 向上滚动后新增行不改变旧 offset（锚点 j:1 在顶部）
    expect(g.offsetAt(0)).toBe(0)
  })
})
