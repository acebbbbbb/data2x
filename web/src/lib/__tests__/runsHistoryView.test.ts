import { describe, expect, it } from 'vitest'
import type { HistoryItem } from '../../api'
import { groupHistory, historyKey } from '../runs'
import {
  RUNS_GROUP_ESTIMATE,
  RUNS_ROW_ESTIMATE,
  buildRunsHistoryEntries,
  buildRunsHistoryRows,
  getHistoryRowBase,
  historyKeysOfGroups,
} from '../runsHistoryView'

function item(id: number, extra: Partial<HistoryItem> = {}): HistoryItem {
  return {
    kind: 'table',
    id,
    job_id: id,
    name: `任务 ${id} · ACDOCA 同步`,
    status: 'SUCCEEDED',
    total: 3,
    ok: 3,
    failed: 0,
    started_at: '2026-12-16T10:00:00+08:00',
    finished_at: '2026-12-16T10:00:12+08:00',
    ...extra,
  }
}

describe('runsHistoryView — 预计算缓存与虚拟 entries', () => {
  it('同一条目对象（cursor 合并复用）命中 WeakMap 缓存；不同条目只算一次', () => {
    const a = item(1)
    const b1 = getHistoryRowBase(a)
    const b2 = getHistoryRowBase(a)
    expect(b1).toBe(b2)
    expect(b1.key).toBe(historyKey(a))
    expect(b1.statusText).toBe('成功')
    expect(b1.clock).toBe('12-16 10:00')
    expect(b1.durationText).toBeTruthy()
    expect(b1.what).toContain('3/3')
    expect(getHistoryRowBase(item(2))).not.toBe(b1)
  })

  it('不同 kind 的展示字段正确（table/view/chain）', () => {
    const t = getHistoryRowBase(item(1))
    expect(t.kindShort).toBe('表')
    expect(t.kind).toBe('table')
    const v = getHistoryRowBase(item(2, { kind: 'view', status: 'SUCCESS', name: 'mv_x', total: 0, ok: 0 }))
    expect(v.kindShort).toBe('视图')
    expect(v.statusText).toBe('成功')
    expect(v.countsText).toBe('—')
    const c = getHistoryRowBase(item(3, { kind: 'chain', status: 'FAILED', name: 'SO 队列', window: 'W1 → W2', job_name: '任务A', total: 281, ok: 281, failed: 0, message: '窗口 FAILED' }))
    expect(c.kindShort).toBe('队列')
    expect(c.statusText).toBe('失败')
    expect(c.windowText).toBe('W1 → W2')
    expect(c.jobName).toBe('任务A')
    expect(c.countsText).toBe('281 单')
    expect(c.what).toContain('281 单')
  })

  it('buildRunsHistoryRows：ordinal/total/ariaLabel 与顺序稳定', () => {
    const items = [item(3), item(2), item(1)]
    const rows = buildRunsHistoryRows(items)
    expect(rows.map((r) => r.index)).toEqual([0, 1, 2])
    expect(rows.map((r) => r.ordinal)).toEqual([1, 2, 3])
    expect(rows.every((r) => r.total === 3)).toBe(true)
    expect(rows[0].ariaLabel).toContain('查看详情：任务 3')
    expect(rows[0].ariaLabel).toContain('第 1/3 条')
    expect(rows[2].ariaLabel).toContain('第 3/3 条')
    // 缓存：同一 item 第二次构建仍是同 base，但 ordinal 随列表位置
    const again = buildRunsHistoryRows([item(3), item(2), item(1)])
    expect(again[0].name).toBe(rows[0].name)
  })

  it('buildRunsHistoryEntries：group → row 顺序；展开后插入 expanded；收起移除', () => {
    const items = [item(3), item(2), item(1)]
    const groups = groupHistory(items, new Date('2026-12-16T12:00:00+08:00'))
    const flat = buildRunsHistoryEntries(groups, null)
    expect(flat[0]).toMatchObject({ type: 'group', estimatedHeight: RUNS_GROUP_ESTIMATE })
    expect(flat[0].type === 'group' && flat[0].group.count).toBe(3)
    expect(flat.filter((e) => e.type === 'row').length).toBe(3)
    expect(flat.filter((e) => e.type === 'expanded').length).toBe(0)
    expect((flat[1] as any).estimatedHeight).toBe(RUNS_ROW_ESTIMATE)
    const key = historyKey(items[1])
    const expanded = buildRunsHistoryEntries(groups, key)
    expect(expanded.filter((e) => e.type === 'expanded').length).toBe(1)
    const x = expanded.find((e) => e.type === 'expanded')!
    expect(x.key).toBe(`x:${key}`)
    expect(x.type === 'expanded' && x.row.key).toBe(key)
    expect(expanded.length).toBe(flat.length + 1)
    expect(expanded.findIndex((e) => e.key === `x:${key}`)).toBe(expanded.findIndex((e) => e.type === 'row' && e.key === key) + 1)
    const collapsed = buildRunsHistoryEntries(groups, null)
    expect(collapsed.some((e) => e.type === 'expanded')).toBe(false)
  })

  it('5,000 条：entries 行数=5000、rowKeys 唯一、group 数=日期数；重排/重查 key 不重复', () => {
    const items: HistoryItem[] = []
    for (let i = 0; i < 5000; i++) {
      const day = 16 - Math.floor(i / 360)
      items.push(item(100000 + i, {
        kind: i % 5 === 0 ? 'view' : i % 5 === 1 ? 'chain' : 'table',
        started_at: `2026-12-${String(day).padStart(2, '0')}T10:00:00+08:00`,
        status: i % 7 === 0 ? 'FAILED' : 'SUCCEEDED',
        total: i % 5 === 1 ? 281 : 3,
      }))
    }
    const groups = groupHistory(items, new Date('2026-12-16T12:00:00+08:00'))
    const flat = buildRunsHistoryEntries(groups, null)
    expect(flat.filter((e) => e.type === 'row').length).toBe(5000)
    expect(flat.filter((e) => e.type === 'group').length).toBe(groups.length)
    const keys = historyKeysOfGroups(groups)
    expect(keys.length).toBe(5000)
    expect(new Set(keys).size).toBe(5000)
    expect(flat.filter((e) => e.type === 'row').every((e) => e.key.length > 0)).toBe(true)
    // 展开中间一条后，后续条目 key 顺序不变，仅多一个 expanded
    const midKey = historyKey(items[2500])
    const withX = buildRunsHistoryEntries(groups, midKey)
    expect(withX.length).toBe(flat.length + 1)
    expect(withX.filter((e) => e.type === 'row').map((e) => e.key)).toEqual(flat.filter((e) => e.type === 'row').map((e) => e.key))
  })
})
