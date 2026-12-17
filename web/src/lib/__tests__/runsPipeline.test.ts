/**
 * Round6 RUNS-PIPELINE-01：RunsHistorySession 全链路增量 / 显式 append contract / fallback / 动态 total+ARIA。
 * 覆盖：同日期跨 2/10/25/50 页、新页新日期、跨页重复去重、页内重复/乱序/跨日回跳/contract mismatch fallback、
 * 1k/5k/10k/25k × 每批 50/100 持续分页、reset/filter 清理、expanded 增量、VirtualListModel.appendEntries prefix=0。
 */
import { describe, expect, it } from 'vitest'
import type { HistoryItem } from '../../api'
import { historyKey } from '../runs'
import { RunsHistorySession, SessionRowView } from '../runsPipeline'
import { VirtualListModel } from '../virtualList'

const BASE = Date.UTC(2026, 11, 16, 12, 0, 0)

/** 生成全局 started_at DESC 的稳定历史项；perDay 控制每个自然日条数（让跨天组自然出现）。 */
function makeItems(total: number, perDay = 400, prefix = '任务'): HistoryItem[] {
  const out: HistoryItem[] = []
  for (let i = 0; i < total; i++) {
    const dayOff = Math.floor(i / perDay)
    const within = i % perDay
    const ts = BASE - dayOff * 86400000 - within * 1000
    const d = new Date(ts)
    out.push({
      kind: 'table',
      id: 100000 + i,
      job_id: 1000 + i,
      job_name: `${prefix} ${i}`,
      name: `${prefix} ACDOCA ${String(i).padStart(5, '0')}`,
      status: i % 7 === 0 ? 'FAILED' : 'SUCCEEDED',
      total: 3,
      ok: i % 7 === 0 ? 0 : 3,
      failed: i % 7 === 0 ? 1 : 0,
      started_at: d.toISOString(),
      finished_at: new Date(ts + 12000).toISOString(),
    })
  }
  return out
}

/** 在独立栈帧里只返回 WeakRef（避免测试异步帧的临时强引用干扰 GC 断言） */
function weakOldQuery(s: RunsHistorySession) {
  const entries = s.entries
  const rowEntry = entries.find((e) => e.type === 'row')!
  const row = (rowEntry as unknown as { row: SessionRowView }).row
  return {
    row: new WeakRef(row),
    rowEntry: new WeakRef(rowEntry),
    entries: new WeakRef(entries),
    rowKeys: new WeakRef(s.rowKeys),
  }
}

describe('RunsHistorySession — 正常 append 全链路增量（existing*=0 / prefix=0 / 旧对象稳定）', () => {
  it('同日期跨 2/10/25/50 页：group 延续不重复 header；只原位更新 count；旧 row/group entry 稳定；总值 getter 动态更新', () => {
    const all = makeItems(100, 100) // 全在同一天（100 行）
    for (const pages of [2, 10, 25, 50]) {
      const pageSize = 100 / pages
      const session = new RunsHistorySession()
      const first = session.reset(all.slice(0, pageSize), { reason: 'query', queryGeneration: 1 })
      expect(first.kind).toBe('reset')
      const groupEntry = session.entries.find((e) => e.type === 'group')!
      const oldRowEntries = session.entries.filter((e) => e.type === 'row')
      const firstRowEntry = oldRowEntries[0]
      const firstRowObj = firstRowEntry.type === 'row' ? firstRowEntry.row : null
      const firstRowKey = firstRowEntry.key
      const entriesRef = session.entries
      const rowKeysRef = session.rowKeys
      const itemsRef = session.items
      expect(session.groupCount).toBe(1)
      expect(firstRowObj?.index).toBe(0)
      expect(firstRowObj?.ordinal).toBe(1)
      expect(firstRowObj?.total).toBe(pageSize)
      expect(firstRowObj?.ariaLabel).toContain(`第 1/${pageSize} 条`)
      for (let off = pageSize; off < all.length; off += pageSize) {
        const res = session.appendPage(all.slice(off, off + pageSize), {
          expectedRowCount: session.rowCount,
          expectedResetToken: session.resetToken,
          expectedGeneration: 1,
        })
        const d = res.diagnostics
        expect(res.fallbackReason).toBeNull()
        expect(d.kind).toBe('append')
        expect(d.incomingItemsProcessed).toBe(pageSize)
        expect(d.incomingRowsAdded).toBe(pageSize)
        expect(d.duplicatesSkipped).toBe(0)
        expect(d.groupsTouched).toBe(1)
        expect(d.groupsCreated).toBe(0)
        expect(d.existingHistoryItemsScanned).toBe(0)
        expect(d.existingEntriesScanned).toBe(0)
        expect(d.existingRowViewsRebuilt).toBe(0)
        expect(d.existingKeysCopied).toBe(0)
        expect(d.prefixComparisons).toBe(0)
        expect(d.rowEntriesCreated).toBe(pageSize)
        expect(d.groupEntriesCreated).toBe(0)
        expect(d.entriesAdded).toBe(pageSize)
        expect(d.virtualModelUpdateMode).toBe('append')
        expect(d.offsetsComputed).toBe(pageSize)
        expect(res.transition.kind).toBe('append')
        if (res.transition.kind === 'append') {
          expect(res.transition.appendFrom).toBe(session.entries.length - pageSize)
          expect(res.transition.appendedEntries).toBe(pageSize)
        }
      }
      // 稳定数组引用（append 只 push，不复制）
      expect(session.entries).toBe(entriesRef)
      expect(session.rowKeys).toBe(rowKeysRef)
      expect(session.items).toBe(itemsRef)
      // group 仍只有一个（不重复 header），entry 对象稳定，count 原位更新
      expect(session.groupCount).toBe(1)
      expect(session.entries.filter((e) => e.type === 'group')).toHaveLength(1)
      expect(session.entries.find((e) => e.type === 'group')).toBe(groupEntry)
      expect(groupEntry.type === 'group' ? groupEntry.group.count : -1).toBe(100)
      // 旧 row entry/row 对象引用稳定；第一行 ordinal 不变；total/aria getter 动态读 session.rowTotal
      expect(session.entries.find((e) => e.type === 'row')).toBe(firstRowEntry)
      expect(firstRowEntry.type === 'row' ? firstRowEntry.row : null).toBe(firstRowObj)
      expect(session.entries.find((e) => e.type === 'row')!.key).toBe(firstRowKey)
      expect(firstRowObj?.index).toBe(0)
      expect(firstRowObj?.ordinal).toBe(1)
      expect(firstRowObj?.total).toBe(100)
      expect(firstRowObj?.ariaLabel).toContain('第 1/100 条')
      // 新行 ordinal 连续；总数 100；无重复 key
      expect(session.rowCount).toBe(100)
      expect(session.rowKeys).toHaveLength(100)
      expect(new Set(session.rowKeys).size).toBe(100)
      const lastRow = session.entries[session.entries.length - 1]
      expect(lastRow.type).toBe('row')
      if (lastRow.type === 'row') {
        expect(lastRow.row.index).toBe(99)
        expect(lastRow.row.ordinal).toBe(100)
        expect(lastRow.row.total).toBe(100)
        expect(lastRow.row.ariaLabel).toContain('第 100/100 条')
      }
    }
  })

  it('新页开始新日期：只追加 1 个 group header + 新 rows；groupsCreated=1；entriesAdded=rows+1', () => {
    const all = makeItems(8, 4) // 2 天，每天 4 条
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 3 })
    const day0Group = s.entries.find((e) => e.type === 'group')!
    const oldRow = s.entries.find((e) => e.type === 'row')!
    expect(s.groupCount).toBe(1)
    const res = s.appendPage(all.slice(4, 8), { expectedRowCount: 4, expectedResetToken: s.resetToken, expectedGeneration: 3 })
    expect(res.fallbackReason).toBeNull()
    envDiag(res.diagnostics)
    expect(res.diagnostics.groupsCreated).toBe(1)
    expect(res.diagnostics.groupsTouched).toBe(1)
    expect(res.diagnostics.incomingRowsAdded).toBe(4)
    expect(res.diagnostics.rowEntriesCreated).toBe(4)
    expect(res.diagnostics.groupEntriesCreated).toBe(1)
    expect(res.diagnostics.entriesAdded).toBe(5)
    expect(res.diagnostics.prefixComparisons).toBe(0)
    expect(s.groupCount).toBe(2)
    expect(s.entries.filter((e) => e.type === 'group')).toHaveLength(2)
    expect(s.entries[0]).toBe(day0Group)
    expect(s.entries.find((e) => e.type === 'row')).toBe(oldRow)
    const gkeys = s.entries.filter((e) => e.type === 'group').map((e) => e.key)
    expect(new Set(gkeys).size).toBe(2)
    expect(gkeys[0]).toMatch(/^g:2026-12-16$/)
    expect(gkeys[1]).toMatch(/^g:2026-12-15$/)
    // 新 group header 出现在旧最后一行之后
    const firstNewGroupPos = s.entries.findIndex((e) => e.key.startsWith('g:2026-12-15'))
    expect(firstNewGroupPos).toBe(5) // 1 old group + 4 old rows
    expect(s.entries[firstNewGroupPos + 1].type).toBe('row')
    expect(s.entries[firstNewGroupPos + 1].key).toBe(historyKey(all[4]))
  })

  it('跨页边界重复 item：去重跳过，不改旧 key/ordinal/顺序；duplicatesSkipped 正确；不重建旧对象', () => {
    const all = makeItems(10, 10)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 1 })
    const rowsBefore = s.entries.filter((e) => e.type === 'row')
    const firstRow = rowsBefore[0]
    const keysBefore = s.rowKeys.slice()
    // 新页重叠旧 2 条（all[2], all[3]）+ 新增 all[4], all[5]
    const res = s.appendPage([all[2], all[3], all[4], all[5]], {
      expectedRowCount: 4, expectedResetToken: s.resetToken, expectedGeneration: 1,
    })
    expect(res.fallbackReason).toBeNull()
    envDiag(res.diagnostics)
    expect(res.diagnostics.incomingItemsProcessed).toBe(4)
    expect(res.diagnostics.incomingRowsAdded).toBe(2)
    expect(res.diagnostics.duplicatesSkipped).toBe(2)
    expect(res.diagnostics.groupsTouched).toBe(1)
    expect(res.diagnostics.groupsCreated).toBe(0)
    expect(res.diagnostics.rowEntriesCreated).toBe(2)
    expect(res.diagnostics.existingHistoryItemsScanned).toBe(0)
    expect(s.rowCount).toBe(6)
    expect(s.rowKeys.slice(0, 4)).toEqual(keysBefore)
    expect(s.entries.find((e) => e.type === 'row')).toBe(firstRow)
    expect(s.rowKeys).toEqual([...keysBefore, historyKey(all[4]), historyKey(all[5])])
    const rowOrdinals = s.entries.filter((e) => e.type === 'row').map((e) => (e.type === 'row' ? [e.row.index, e.row.ordinal] : []))
    expect(rowOrdinals).toEqual([[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6]])
    expect((firstRow as { row: { total: number } }).row.total).toBe(6)
    expect(s.groupCount).toBe(1)
    const g = s.entries.find((e) => e.type === 'group')
    expect(g?.type === 'group' ? g.group.count : -1).toBe(6)
  })
})

function envDiag(d: { existingHistoryItemsScanned: number; existingEntriesScanned: number; existingRowViewsRebuilt: number; existingKeysCopied: number; prefixComparisons: number }) {
  expect(d.existingHistoryItemsScanned).toBe(0)
  expect(d.existingEntriesScanned).toBe(0)
  expect(d.existingRowViewsRebuilt).toBe(0)
  expect(d.existingKeysCopied).toBe(0)
  expect(d.prefixComparisons).toBe(0)
}

describe('RunsHistorySession — 1k/5k/10k/25k × 每批 50/100 持续分页（含 VirtualListModel 显式 append）', () => {
  const cases: Array<[number, number]> = [
    [1000, 50], [1000, 100],
    [5000, 50], [5000, 100],
    [10000, 50], [10000, 100],
    [25000, 50], [25000, 100],
  ]
  for (const [total, pageSize] of cases) {
    it(`${total} 行 × 每批 ${pageSize}：每批 existing*=0/copied=0/prefix=0；rowEntriesCreated=newRows；model.appendEntries prefix=0`, () => {
      const all = makeItems(total, 360)
      const s = new RunsHistorySession()
      const model = new VirtualListModel()
      // 首屏
      const firstPage = all.slice(0, pageSize)
      s.reset(firstPage, { reason: 'query', queryGeneration: 7 })
      model.replaceEntries(s.entries, 56)
      expect(s.rowCount).toBe(pageSize)
      const entriesRef = s.entries
      const rowKeysRef = s.rowKeys
      const itemsRef = s.items
      const firstRow = s.entries.find((e) => e.type === 'row')!
      const firstRowObj = (firstRow as { row: { index: number; ordinal: number; total: number; ariaLabel: string } }).row
      const firstRowKey = firstRow.key
      const firstRowAriaBefore = firstRowObj.ariaLabel
      const batches = Math.ceil((total - pageSize) / pageSize)
      let maxExisting = 0
      let maxCopied = 0
      let maxPrefix = 0
      let sumIncoming = 0
      let sumRows = 0
      let sumGroups = 0
      let sumRowEntries = 0
      for (let off = pageSize, b = 0; off < total; off += pageSize, b++) {
        const incoming = all.slice(off, off + pageSize)
        const beforeEntries = s.entries.length
        const beforeModelCount = model.count
        const res = s.appendPage(incoming, {
          expectedRowCount: s.rowCount,
          expectedResetToken: s.resetToken,
          expectedGeneration: 7,
        })
        const d = res.diagnostics
        expect(res.fallbackReason).toBeNull()
        expect(d.kind).toBe('append')
        expect(d.existingHistoryItemsScanned).toBe(0)
        expect(d.existingEntriesScanned).toBe(0)
        expect(d.existingRowViewsRebuilt).toBe(0)
        expect(d.existingKeysCopied).toBe(0)
        expect(d.prefixComparisons).toBe(0)
        expect(d.incomingItemsProcessed).toBe(incoming.length)
        expect(d.incomingRowsAdded).toBe(incoming.length)
        expect(d.rowEntriesCreated).toBe(incoming.length)
        expect(d.entriesAdded).toBe(d.rowEntriesCreated + d.groupEntriesCreated)
        expect(s.entries.length).toBe(beforeEntries + d.entriesAdded)
        expect(d.virtualModelUpdateMode).toBe('append')
        expect(d.offsetsComputed).toBe(d.entriesAdded)
        maxExisting = Math.max(maxExisting, d.existingHistoryItemsScanned, d.existingEntriesScanned, d.existingRowViewsRebuilt)
        maxCopied = Math.max(maxCopied, d.existingKeysCopied)
        maxPrefix = Math.max(maxPrefix, d.prefixComparisons)
        sumIncoming += d.incomingItemsProcessed
        sumRows += d.incomingRowsAdded
        sumGroups += d.groupEntriesCreated
        sumRowEntries += d.rowEntriesCreated
        // 显式 model append：不扫描旧前缀、只 push 新 entries
        const changed = model.appendEntries(s.entries, beforeModelCount, 56)
        expect(changed).toBe(d.entriesAdded > 0)
        expect(model.lastUpdate.mode).toBe('append')
        expect(model.lastUpdate.prefixComparisons).toBe(0)
        expect(model.lastUpdate.rebuiltEntries).toBe(0)
        expect(model.lastUpdate.appended).toBe(d.entriesAdded)
        expect(model.lastUpdate.offsetsComputed).toBe(d.entriesAdded)
        expect(model.lastExplicitAppendFallback).toBeNull()
        expect(model.count).toBe(s.entries.length)
      }
      expect(maxExisting).toBe(0)
      expect(maxCopied).toBe(0)
      expect(maxPrefix).toBe(0)
      expect(s.getDiagnostics().fallbackCount).toBe(0)
      expect(s.rowCount).toBe(total)
      expect(s.rowKeys).toHaveLength(total)
      expect(new Set(s.rowKeys).size).toBe(total)
      expect(s.entries).toBe(entriesRef)
      expect(s.rowKeys).toBe(rowKeysRef)
      expect(s.items).toBe(itemsRef)
      expect(sumIncoming).toBe(total - pageSize)
      expect(sumRows).toBe(total - pageSize)
      expect(sumRowEntries).toBe(total - pageSize)
      expect(sumGroups).toBe(s.groupCount - 1) // 首屏第 1 页只有 1 个日期组；其余组都是 append 新建
      expect(firstRowObj).toBe((s.entries.find((e) => e.type === 'row') as { row: unknown }).row)
      expect(firstRowObj.ordinal).toBe(1)
      expect(firstRowObj.total).toBe(total)
      expect(firstRowObj.ariaLabel).toContain(`第 1/${total} 条`)
      expect(firstRowObj.ariaLabel).not.toBe(firstRowAriaBefore)
      expect(s.entries.find((e) => e.key === firstRowKey)).toBe(firstRow)
      expect(s.entries.find((e) => e.key === firstRowKey)?.type).toBe('row')
      // cumulative 真实可复算
      const diag = s.getDiagnostics()
      expect(diag.cumulative.appendBatches).toBe(batches)
      expect(diag.cumulative.existingHistoryItemsScanned).toBe(0)
      expect(diag.cumulative.existingEntriesScanned).toBe(0)
      expect(diag.cumulative.existingRowViewsRebuilt).toBe(0)
      expect(diag.cumulative.existingKeysCopied).toBe(0)
      expect(diag.cumulative.prefixComparisons).toBe(0)
      expect(diag.cumulative.rowEntriesCreated).toBe(total - pageSize)
      expect(diag.cumulative.incomingRowsAdded).toBe(total - pageSize)
      expect(diag.cumulative.fallbackBatches).toBe(0)
      expect(diag.fallbackCount).toBe(0)
      const modelStats = model.getUpdateStats().cumulative
      expect(modelStats.explicitAppends).toBe(batches)
      expect(modelStats.appendFallbacks).toBe(0)
      expect(modelStats.prefixComparisons).toBe(0)
    }, 30000)
  }
})

describe('RunsHistorySession — fallback 安全路径（页内重复/乱序/跨日回跳/contract mismatch）', () => {
  it('页内重复 key：fallback duplicate-key-in-page；去重、sort 后列表无重复；fallbackCount/真实扫描计数非零', () => {
    const all = makeItems(10, 10)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 1 })
    const res = s.appendPage([all[4], all[4], all[5]], { expectedRowCount: 4, expectedResetToken: s.resetToken, expectedGeneration: 1 })
    expect(res.fallbackReason).toBe('duplicate-key-in-page')
    expect(res.transition.kind).toBe('fallback')
    expect(res.diagnostics.kind).toBe('fallback')
    expect(res.diagnostics.fallbackReason).toBe('duplicate-key-in-page')
    expect(res.diagnostics.fallbackCount).toBe(1)
    expect(s.getDiagnostics().fallbackCount).toBe(1)
    expect(s.getDiagnostics().fallbacks).toHaveLength(1)
    expect(s.getDiagnostics().fallbacks[0].reason).toBe('duplicate-key-in-page')
    // fallback 的真实成本必须如实非零
    expect(res.diagnostics.existingHistoryItemsScanned).toBe(4)
    expect(res.diagnostics.existingEntriesScanned).toBe(5) // 首屏 1 group + 4 rows
    expect(res.diagnostics.existingRowViewsRebuilt).toBe(4)
    expect(res.diagnostics.existingKeysCopied).toBe(4)
    expect(res.diagnostics.virtualModelUpdateMode).toBe('full')
    expect(s.rowCount).toBe(6)
    expect(s.rowKeys).toHaveLength(6)
    expect(new Set(s.rowKeys).size).toBe(6)
    expect(s.entries.filter((e) => e.type === 'row').map((e) => e.key)).toEqual(all.slice(0, 6).map(historyKey))
    expect(s.entries.filter((e) => e.type === 'group').length).toBe(1)
    expect(s.getDiagnostics().cumulative.fallbackBatches).toBe(1)
  })

  it('乱序页（newer-than-tail / 页内上升 / 跨日回跳）：均 fallback，sortHistory 后顺序/分组正确、不污染', () => {
    const all = makeItems(12, 6) // day0 6 条, day1 6 条, day2 6? actually 12 → 2 days
    // 1) newer-than-tail：新页包含比尾部更新的项（all[1]）
    {
      const s = new RunsHistorySession()
      s.reset(all.slice(2, 6), { reason: 'query', queryGeneration: 1 }) // day0 较旧 4 条
      const res = s.appendPage([all[1], all[6], all[7]], { expectedRowCount: 4, expectedResetToken: s.resetToken, expectedGeneration: 1 })
      expect(res.fallbackReason).toBe('incoming-newer-than-tail')
      expect(res.diagnostics.kind).toBe('fallback')
      expect(res.diagnostics.existingHistoryItemsScanned).toBe(4)
      expect(s.rowCount).toBe(7)
      expect(s.entries.filter((e) => e.type === 'row').map((e) => e.key)).toEqual([1, 2, 3, 4, 5, 6, 7].map((i) => historyKey(all[i])))
      expect(s.groupCount).toBe(2)
    }
    // 2) incoming-out-of-order：新页内上升（all[8] 比 all[9] 旧？ all index 小=更新；页顺序 [all[9], all[8]] 是上升）
    {
      const s = new RunsHistorySession()
      s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 1 })
      const res = s.appendPage([all[9], all[8]], { expectedRowCount: 4, expectedResetToken: s.resetToken, expectedGeneration: 1 })
      expect(res.fallbackReason).toBe('incoming-out-of-order')
      expect(s.entries.filter((e) => e.type === 'row').map((e) => e.key)).toEqual([0, 1, 2, 3, 8, 9].map((i) => historyKey(all[i])))
    }
    // 3) day-order-violation：新页先新一天 day2、又回到已见过的 day1（时间戳仍更旧，顺序检查通过但日期回跳）
    {
      const s = new RunsHistorySession()
      s.reset([all[0], all[6]], { reason: 'query', queryGeneration: 1 }) // day0, day1
      // all[1] 是 day0 12:00 之前，all[7] 是 day1 12:00 之前... 需 day2 项：造一个更早日期 day2 的 item
      const olderDay2 = { ...all[0], id: 900001, name: '任务 day2', started_at: '2026-12-14T12:00:00.000Z' }
      const olderDay1 = { ...all[0], id: 900002, name: '任务 day1 更旧', started_at: '2026-12-15T11:00:00.000Z' }
      const res = s.appendPage([olderDay2, olderDay1], { expectedRowCount: 2, expectedResetToken: s.resetToken, expectedGeneration: 1 })
      // 时间戳先上升（day2 → day1）会被 incoming-out-of-order 捕获；日期回跳规则作为额外防线。
      expect(['incoming-out-of-order', 'day-order-violation']).toContain(res.fallbackReason)
      expect(s.rowCount).toBe(4)
      expect(s.groupCount).toBe(3)
      expect(s.entries.filter((e) => e.type === 'group').map((e) => (e.type === 'group' ? e.group.day : ''))).toEqual(['2026-12-16', '2026-12-15', '2026-12-14'])
    }
  })

  it('contract mismatches：rowCount 不符 → 合并 rebuild；resetToken / generation 不符 → 拒绝 stale incoming 并 rebuild 当前列表', () => {
    const all = makeItems(10, 10)
    // rowCount mismatch
    {
      const s = new RunsHistorySession()
      s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 3 })
      const res = s.appendPage([all[4], all[5]], { expectedRowCount: 3, expectedResetToken: s.resetToken, expectedGeneration: 3 })
      expect(res.fallbackReason).toBe('append-row-count-mismatch')
      expect(s.rowCount).toBe(6)
      expect(s.entries.filter((e) => e.type === 'row').map((e) => e.key)).toEqual(all.slice(0, 6).map(historyKey))
    }
    // resetToken mismatch：incoming 属于旧 reset，必须不污染当前列表
    {
      const s = new RunsHistorySession()
      s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 3 })
      const oldToken = s.resetToken
      s.reset(all.slice(6, 8), { reason: 'query', queryGeneration: 4 })
      const res = s.appendPage([all[4], all[5]], { expectedRowCount: 2, expectedResetToken: oldToken, expectedGeneration: 4 })
      expect(res.fallbackReason).toBe('reset-token-mismatch')
      expect(res.diagnostics.incomingRowsAdded).toBe(0)
      expect(s.rowCount).toBe(2)
      expect(s.rowKeys).toEqual(all.slice(6, 8).map(historyKey))
      expect(s.resetToken).toBeGreaterThan(oldToken)
    }
    // generation mismatch
    {
      const s = new RunsHistorySession()
      s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 3 })
      const res = s.appendPage([all[4], all[5]], { expectedRowCount: 4, expectedResetToken: s.resetToken, expectedGeneration: 2 })
      expect(res.fallbackReason).toBe('query-generation-mismatch')
      expect(s.rowCount).toBe(4)
      expect(s.rowKeys).toEqual(all.slice(0, 4).map(historyKey))
      expect(s.getDiagnostics().fallbackCount).toBe(1)
    }
  })
})

describe('RunsHistorySession — expanded / reset / clean 语义', () => {
  it('expanded toggle：仅 splice entries，rowCount 不变、旧 row 对象稳定；append 后 expanded 仍在原行后且新行只追加', () => {
    const all = makeItems(10, 10)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 5), { reason: 'query', queryGeneration: 1 })
    const rowsBefore = s.entries.filter((e) => e.type === 'row')
    const entriesRef = s.entries
    const r1 = rowsBefore[1]
    const tr = s.setExpandedKey(r1.key)!
    expect(tr.kind).toBe('expand')
    expect(s.entries).toBe(entriesRef)
    expect(s.expandedKey).toBe(r1.key)
    expect(s.rowCount).toBe(5)
    expect(s.entries.length).toBe(7) // 1 group + 5 rows + expanded
    const pos = s.entries.findIndex((e) => e.key === r1.key)
    expect(s.entries[pos + 1].type).toBe('expanded')
    expect(s.entries[pos + 1].key).toBe('x:' + r1.key)
    // 其他旧 row entry 引用稳定（只是下标移位）
    for (const r of rowsBefore) expect(s.entries.includes(r)).toBe(true)
    // append 同一天新行：expanded 仍在 r1 后，新 rows 追加在末尾
    const res = s.appendPage(all.slice(5, 8), { expectedRowCount: 5, expectedResetToken: s.resetToken, expectedGeneration: 1 })
    expect(res.fallbackReason).toBeNull()
    const posAfter = s.entries.findIndex((e) => e.key === r1.key)
    expect(s.entries[posAfter + 1].type).toBe('expanded')
    expect(s.rowCount).toBe(8)
    expect(s.entries.length).toBe(9 + 1) // 1 group + 8 rows + expanded
    const last = s.entries[s.entries.length - 1]
    expect(last.type).toBe('row')
    expect((last as { row: { index: number } }).row.index).toBe(7)
    // 从一个展开行切到另一行（旧 expanded 移除后 rowEntryIndex 下标需正确）
    const r3 = rowsBefore[3]
    const trSwitch = s.setExpandedKey(r3.key)!
    expect(trSwitch.kind).toBe('expand')
    expect(s.expandedKey).toBe(r3.key)
    expect(s.entries.some((e) => e.key === 'x:' + r1.key)).toBe(false)
    const p3 = s.entries.findIndex((e) => e.key === r3.key)
    expect(s.entries[p3 + 1].key).toBe('x:' + r3.key)
    expect(s.entries[p3 + 1].type).toBe('expanded')
    expect(s.entries.length).toBe(10)
    // collapse
    const tr2 = s.setExpandedKey(null)!
    expect(tr2.kind).toBe('collapse')
    expect(s.expandedKey).toBeNull()
    expect(s.entries.length).toBe(9)
    expect(s.entries.some((e) => e.type === 'expanded')).toBe(false)
    expect((s.entries.find((e) => e.key === r1.key) as { row: { total: number } }).row.total).toBe(8)
  })

  it('reset / legacy resetFiltered：旧 key 清除、expanded 失效自动清、generation/resetToken 更新；hasKey O(1)', () => {
    const all = makeItems(12, 6)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 6), { reason: 'query', queryGeneration: 1 })
    const oldKey = s.rowKeys[1]
    s.setExpandedKey(oldKey)
    expect(s.hasKey(oldKey)).toBe(true)
    expect(s.expandedKey).toBe(oldKey)
    const tr = s.reset(all.slice(6, 10), { reason: 'query', expandedKey: s.expandedKey, queryGeneration: 2 })
    expect(tr.kind).toBe('reset')
    expect(s.generation).toBe(2)
    expect(s.expandedKey).toBeNull()
    expect(s.hasKey(oldKey)).toBe(false)
    expect(s.rowCount).toBe(4)
    expect(s.rowKeys).toEqual(all.slice(6, 10).map(historyKey))
    expect(s.resetToken).toBeGreaterThan(1)
    // legacy filtered reset：保留仍在结果里的 expanded
    const keepKey = s.rowKeys[1]
    s.setExpandedKey(keepKey)
    const tr2 = s.resetFiltered(all.slice(6, 9), 'legacy-filter', s.expandedKey)
    expect(tr2.kind).toBe('reset')
    expect(s.expandedKey).toBe(keepKey)
    expect(s.rowCount).toBe(3)
    expect(s.entries.some((e) => e.key === 'x:' + keepKey)).toBe(true)
    // release 清空
    s.release()
    expect(s.rowCount).toBe(0)
    expect(s.entries.length).toBe(0)
    expect(s.hasKey(oldKey)).toBe(false)
  })
})

describe('RunsHistorySession R7 — 结构级内存收敛（轻量 row / groups 无 items / 唯一索引 / 生命周期）', () => {
  it('SessionRowView：原型共享 getter（无每行闭包/spread）；own 槽 ≤4；旧读取语义/动态 total+aria 保持；groups 仅元数据', () => {
    const all = makeItems(10, 1000)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 6), { reason: 'query', queryGeneration: 1 })
    const rowEntry = s.entries.find((e) => e.type === 'row')!
    expect(rowEntry.type).toBe('row')
    const row = (rowEntry as unknown as { row: SessionRowView }).row
    expect(row instanceof SessionRowView).toBe(true)
    // 只持 base/index/ordinal/owner 四个 own 槽；不再展开 20 个 base 字段，也没有 per-row total/aria getter 闭包
    expect(Object.keys(row).length).toBeLessThanOrEqual(4)
    expect(Object.prototype.hasOwnProperty.call(row, 'name')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(row, 'item')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(row, 'total')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(row, 'ariaLabel')).toBe(false)
    const proto = Object.getPrototypeOf(row)
    expect(Object.getOwnPropertyDescriptor(proto, 'total')?.get).toBeTypeOf('function')
    expect(Object.getOwnPropertyDescriptor(proto, 'ariaLabel')?.get).toBeTypeOf('function')
    expect(Object.getOwnPropertyDescriptor(proto, 'name')?.get).toBeTypeOf('function')
    // 旧读取语义保持
    expect(row.index).toBe(0)
    expect(row.ordinal).toBe(1)
    expect(row.key).toBe(historyKey(all[0]))
    expect(row.name).toBe(all[0].name)
    expect(row.item).toBe(all[0])
    expect(row.kind).toBe(all[0].kind)
    expect(row.kindLabel).toBeTruthy()
    expect(row.kindShort).toBeTruthy()
    expect(row.icon).toBeTruthy()
    expect(row.statusText).toBeTruthy()
    expect(row.statusCls).toBeTruthy()
    expect(row.clock).toBeTruthy()
    expect(row.startedFull).toBeTruthy()
    expect(row.finishedFull).toBeTruthy()
    expect(row.durationText).toBeTruthy()
    expect(row.durationTitle).toBeTruthy()
    expect(row.what).toBeTruthy()
    expect(row.jobName).toBeTruthy()
    expect(row.windowText).toBe('')
    expect(row.messageText).toBe('')
    expect(row.countsText).toBeTruthy()
    expect(row.day).toBe('2026-12-16')
    expect(row.safeId).toBeTruthy()
    expect(row.total).toBe(6)
    expect(row.ariaLabel).toContain('第 1/6 条')
    // append 后旧 row 引用稳定，total/aria 动态更新（getter 读 owner.rowTotal）
    const res = s.appendPage(all.slice(6, 8), { expectedRowCount: 6, expectedResetToken: s.resetToken, expectedGeneration: 1 })
    expect(res.fallbackReason).toBeNull()
    expect((s.entries.find((e) => e.type === 'row') as unknown as { row: SessionRowView }).row).toBe(row)
    expect(row.total).toBe(8)
    expect(row.ariaLabel).toContain('第 1/8 条')
    expect(Object.keys(row).length).toBeLessThanOrEqual(4)
    // groups：只有轻量元数据（与 group entry 同一个对象），无 items 数组；count 原位更新
    expect(s.groups).toHaveLength(1)
    expect('items' in s.groups[0]).toBe(false)
    expect(s.groups[0].count).toBe(8)
    const gEntry = s.entries.find((e) => e.type === 'group')!
    expect((gEntry as { group: unknown }).group).toBe(s.groups[0])
    // 唯一索引：无 keyToOrdinal；rowEntryIndex 为唯一 key→entryIndex；ordinal 由 entries[rowIndex].row.index 派生
    expect('keyToOrdinal' in s).toBe(false)
    expect(s.rowEntryIndex.size).toBe(8)
    expect(s.ordinalOf(s.rowKeys[3])).toBe(4)
    expect(s.entryIndexOfRow(s.rowKeys[3])).toBe(s.rowEntryIndex.get(s.rowKeys[3]))
    expect(s.entryIndexOfOrdinal(3)).toBe(s.rowEntryIndex.get(s.rowKeys[3]))
    expect(s.hasKey(s.rowKeys[3])).toBe(true)
    // 新诊断字段
    const d = s.getDiagnostics()
    expect(d.structure).toBe('session-v2')
    expect(d.rowViewShape).toBe('prototype-getters')
    expect(d.rowViewCount).toBe(8)
    expect(d.rowViewsAllocated).toBe(8)
    expect(d.groupMetadataCount).toBe(1)
    expect(d.groupsHaveItems).toBe(false)
    expect(d.rowKeysLength).toBe(8)
    expect(d.mapSizes).toEqual({ rowEntryIndex: 8, nodeByDay: 1, keyToOrdinal: 0, localRowEntryIndex: 0 })
  })

  it('1k/5k/10k/25k 结构计数有界：rowViewCount=rowCount、rowEntryIndex=rowCount、groups count 合计=rowCount、无 items/第二 Map', () => {
    for (const total of [1000, 5000, 10000, 25000]) {
      const s = new RunsHistorySession()
      s.reset(makeItems(total, 360), { reason: 'query', queryGeneration: 1 })
      const d = s.getDiagnostics()
      expect(d.rowCount).toBe(total)
      expect(d.rowViewCount).toBe(total)
      expect(d.rowViewsAllocated).toBe(total)
      expect(s.rowKeys).toHaveLength(total)
      expect(s.rowEntryIndex.size).toBe(total)
      expect(d.mapSizes.keyToOrdinal).toBe(0)
      expect(d.mapSizes.nodeByDay).toBe(d.groupCount)
      expect(d.groupsHaveItems).toBe(false)
      expect(d.groupMetadataCount).toBe(d.groupCount)
      expect(s.groups.reduce((a, g) => a + g.count, 0)).toBe(total)
      expect(s.groups.every((g) => !('items' in g))).toBe(true)
      expect(s.entries.filter((e) => e.type === 'row')).toHaveLength(total)
      expect(s.entries.filter((e) => e.type === 'group')).toHaveLength(d.groupCount)
      // 全部 row 均为轻量 SessionRowView（shared prototype）
      const sampleIdx = [0, Math.floor(total / 2), total - 1]
      for (const i of sampleIdx) {
        const e = s.entries.find((x) => x.type === 'row' && x.row.index === i)!
        expect((e as unknown as { row: SessionRowView }).row).toBeInstanceOf(SessionRowView)
        expect(Object.keys((e as unknown as { row: object }).row).length).toBeLessThanOrEqual(4)
      }
      expect('keyToOrdinal' in s).toBe(false)
    }
  }, 30000)

  it('重复查询 reset 25 次 + 旧 query 释放（结构 + 可选 GC WeakRef）：计数始终=当前查询，不累积旧 entries/keys/rows/maps', async () => {
    const s = new RunsHistorySession()
    const all = makeItems(320, 80)
    const firstOld = {
      entries: null as typeof s.entries | null,
      rowKeys: null as string[] | null,
      items: null as typeof s.items | null,
      map: null as Map<string, number> | null,
    }
    let oldRefs: ReturnType<typeof weakOldQuery> | null = null
    for (let q = 0; q < 25; q++) {
      const chunk = all.slice((q % 4) * 40, (q % 4) * 40 + 200)
      const tr = s.reset(chunk, { reason: 'query', queryGeneration: q + 1 })
      expect(tr.kind).toBe('reset')
      expect(s.rowCount).toBe(chunk.length)
      expect(s.entries.length).toBe(chunk.length + s.groupCount)
      expect(s.rowEntryIndex.size).toBe(chunk.length)
      expect(s.groups.reduce((a, g) => a + g.count, 0)).toBe(chunk.length)
      expect(s.groups.every((g) => !('items' in g))).toBe(true)
      expect(s.getDiagnostics().rowViewCount).toBe(chunk.length)
      expect(s.getDiagnostics().mapSizes.rowEntryIndex).toBe(chunk.length)
      expect(s.getDiagnostics().mapSizes.keyToOrdinal).toBe(0)
      if (q === 0) {
        firstOld.entries = s.entries
        firstOld.rowKeys = s.rowKeys
        firstOld.items = s.items
        firstOld.map = s.rowEntryIndex
        oldRefs = weakOldQuery(s)
      } else {
        // 每次 reset 后都是新数组/新 Map：session 不再引用上一查询的容器
        expect(s.entries).not.toBe(firstOld.entries)
        expect(s.rowKeys).not.toBe(firstOld.rowKeys)
        expect(s.items).not.toBe(firstOld.items)
        expect(s.rowEntryIndex).not.toBe(firstOld.map)
        expect(s.entries.includes(oldRefs!.rowEntry.deref()!)).toBe(false)
      }
    }
    const lastRowCount = s.rowCount
    expect(s.rowEntryIndex.size).toBe(lastRowCount)
    expect(s.rowViewCount).toBe(lastRowCount)
    // 旧 query 容器已不再被 session 持有；丢弃测试侧引用后应可 GC（Node 下 v8 expose_gc；不可用则只做结构断言）
    const oldRowRef = oldRefs!.row
    const oldEntriesRef = oldRefs!.entries
    const oldKeysRef = oldRefs!.rowKeys
    firstOld.entries = null
    firstOld.rowKeys = null
    firstOld.items = null
    firstOld.map = null
    let gcFn: (() => void) | null = null
    try {
      const v8 = await import('node:v8')
      const vm = await import('node:vm')
      v8.setFlagsFromString('--expose_gc')
      gcFn = vm.runInNewContext('gc') as () => void
    } catch { /* gc unavailable → 仅结构断言（仍证明 session 已不引用旧容器） */ }
    if (gcFn) {
      gcFn(); await new Promise((r) => setTimeout(r, 0)); gcFn()
      expect(oldRowRef.deref()).toBeUndefined()
      expect(oldEntriesRef.deref()).toBeUndefined()
      expect(oldKeysRef.deref()).toBeUndefined()
    }
    // release：清空引用/索引；之后不再持有
    s.release()
    expect(s.rowCount).toBe(0)
    expect(s.entries).toHaveLength(0)
    expect(s.groups).toHaveLength(0)
    expect(s.rowKeys).toHaveLength(0)
    expect(s.rowEntryIndex.size).toBe(0)
    expect(s.getDiagnostics().rowViewCount).toBe(0)
    expect(s.getDiagnostics().mapSizes.nodeByDay).toBe(0)
  }, 30000)
})
