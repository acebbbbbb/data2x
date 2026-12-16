import { describe, expect, it } from 'vitest'
import type { TableInfo } from '../../api'
import {
  applyTargetListPage,
  dedupeTableRows,
  emptyTargetList,
  hasMoreTargets,
  isSelectedTable,
  tableNameKey,
  targetListCountText,
  targetListState,
  type TargetListSnapshot,
} from '../targetTableList'

function row(name: string, rows: number | null = null): TableInfo {
  return { schema: 'warehouses', name, kind: 'TABLE', rows }
}

function names(start: number, count: number): TableInfo[] {
  return Array.from({ length: count }, (_, i) => row(`T_${String(start + i).padStart(4, '0')}`))
}

function snap(partial: Partial<TargetListSnapshot> = {}): TargetListSnapshot {
  return { ...emptyTargetList(), ...partial }
}

describe('表名键与选中判定', () => {
  it('tableNameKey 仅忽略大小写，非字符串视为空键', () => {
    expect(tableNameKey('T_1800')).toBe('t_1800')
    expect(tableNameKey(' T_1800 ')).toBe(' t_1800 ')
    expect(tableNameKey(undefined)).toBe('')
    expect(tableNameKey(123)).toBe('')
  })

  it('isSelectedTable：modelValue 先 trim 后忽略大小写比较；空值不算选中', () => {
    expect(isSelectedTable(' T_1800 ', 't_1800')).toBe(true)
    expect(isSelectedTable('T_1801', 't_1800')).toBe(false)
    expect(isSelectedTable('', 'T_1800')).toBe(false)
    expect(isSelectedTable('   ', 'T_1800')).toBe(false)
  })
})

describe('dedupeTableRows', () => {
  it('按小写表名去重、跳过空名，保留首次出现顺序', () => {
    const got = dedupeTableRows([row('A'), row('a'), row(''), row('B'), row('A'), row('c')])
    expect(got.map((r) => r.name)).toEqual(['A', 'B', 'c'])
  })
})

describe('applyTargetListPage — 第一页（reset）', () => {
  it('页内去重、total=max(reported, 实际条数)、记录 loadedQuery/loadedOnce', () => {
    const page = [row('T_001'), row('t_001'), row('T_002'), ...names(3, 38)]
    const got = applyTargetListPage(emptyTargetList(), { rows: page, reported: 2500 }, { reset: true, query: 'T_', pageSize: 40 })
    expect(got.items).toHaveLength(40)
    expect(new Set(got.items.map((r) => r.name)).size).toBe(40)
    expect(got.total).toBe(2500)
    expect(got.exhausted).toBe(false)
    expect(got.loadedQuery).toBe('T_')
    expect(got.loadedOnce).toBe(true)
  })

  it('返回条数不足一页 → exhausted；即使 reported 更大也不再翻页', () => {
    const got = applyTargetListPage(emptyTargetList(), { rows: names(1, 12), reported: 100 }, { reset: true, query: '', pageSize: 40 })
    expect(got.items).toHaveLength(12)
    expect(got.total).toBe(100)
    expect(got.exhausted).toBe(true)
  })

  it('reported 小于实际条数时以实际条数为 total；all covered → exhausted', () => {
    const got = applyTargetListPage(emptyTargetList(), { rows: names(1, 12), reported: 12 }, { reset: true, query: '', pageSize: 40 })
    expect(got.total).toBe(12)
    expect(got.exhausted).toBe(true)
    const short = applyTargetListPage(emptyTargetList(), { rows: names(1, 5), reported: 2 }, { reset: true, query: '', pageSize: 40 })
    expect(short.total).toBe(5)
    expect(short.exhausted).toBe(true)
  })

  it('空结果页 → 0 条、total 保留服务端值、exhausted', () => {
    const got = applyTargetListPage(emptyTargetList(), { rows: [], reported: 0 }, { reset: true, query: 'zzz', pageSize: 40 })
    expect(got).toEqual({ items: [], total: 0, exhausted: true, loadedQuery: 'zzz', loadedOnce: true })
  })
})

describe('applyTargetListPage — 追加页（load more）', () => {
  const first = applyTargetListPage(emptyTargetList(), { rows: names(1, 40), reported: 95 }, { reset: true, query: '', pageSize: 40 })

  it('与已加载列表去重、页内重复也只保留一条，并保留 loadedQuery/loadedOnce', () => {
    const second = applyTargetListPage(
      first,
      { rows: [row('T_0040'), ...names(41, 39), row('T_0050')], reported: 95 },
      { reset: false, query: 'ignored', pageSize: 40 },
    )
    expect(second.items).toHaveLength(79)
    expect(new Set(second.items.map((r) => r.name)).size).toBe(79)
    expect(second.items[0].name).toBe('T_0001')
    expect(second.items[78].name).toBe('T_0079')
    expect(second.total).toBe(95)
    expect(second.exhausted).toBe(false)
    expect(second.loadedQuery).toBe('')
    expect(second.loadedOnce).toBe(true)
  })

  it('本页全是重复项（fresh=0）→ exhausted，列表不增长', () => {
    const second = applyTargetListPage(first, { rows: names(1, 40), reported: 2500 }, { reset: false, query: '', pageSize: 40 })
    expect(second.items).toHaveLength(40)
    expect(second.exhausted).toBe(true)
    expect(second.total).toBe(2500)
  })

  it('本页不足 pageSize → exhausted；达到 reported → exhausted', () => {
    const short = applyTargetListPage(first, { rows: names(41, 10), reported: 2500 }, { reset: false, query: '', pageSize: 40 })
    expect(short.items).toHaveLength(50)
    expect(short.exhausted).toBe(true)
    const exact = applyTargetListPage(first, { rows: names(41, 40), reported: 80 }, { reset: false, query: '', pageSize: 40 })
    expect(exact.items).toHaveLength(80)
    expect(exact.exhausted).toBe(true)
    expect(exact.total).toBe(80)
  })

  it('reported 小于已加载条数时 total 取已加载条数', () => {
    const got = applyTargetListPage(first, { rows: names(41, 20), reported: 30 }, { reset: false, query: '', pageSize: 40 })
    expect(got.items).toHaveLength(60)
    expect(got.total).toBe(60)
    expect(got.exhausted).toBe(true)
  })

  it('不修改入参快照与入参数组', () => {
    const prev = snap({ items: names(1, 2), total: 10, loadedOnce: true, loadedQuery: 'Q' })
    const before = [...prev.items]
    const rows = [row('T_0003'), row('T_0001')]
    const got = applyTargetListPage(prev, { rows, reported: 10 }, { reset: false, query: '', pageSize: 40 })
    expect(prev.items).toEqual(before)
    expect(rows).toHaveLength(2)
    expect(got).not.toBe(prev)
    expect(got.items).toHaveLength(3)
  })
})

describe('targetListState', () => {
  it('idle / loading（首屏或加载更多）/ error / loaded', () => {
    expect(targetListState(false, false, false, '')).toBe('idle')
    expect(targetListState(false, true, false, '')).toBe('idle')
    expect(targetListState(true, true, false, '')).toBe('loading')
    expect(targetListState(true, false, true, '')).toBe('loading')
    expect(targetListState(true, false, false, 'boom')).toBe('error')
    expect(targetListState(true, false, false, '')).toBe('loaded')
  })
})

describe('hasMoreTargets', () => {
  const base = snap({ items: names(1, 40), total: 100 })
  it('仅在就绪、非加载、无首屏错误、未耗尽且 loaded < total 时为 true', () => {
    expect(hasMoreTargets(base, false, false, '')).toBe(true)
    expect(hasMoreTargets(base, true, false, '')).toBe(false)
    expect(hasMoreTargets(base, false, true, '')).toBe(false)
    expect(hasMoreTargets(base, false, false, 'err')).toBe(false)
    expect(hasMoreTargets({ ...base, exhausted: true }, false, false, '')).toBe(false)
    expect(hasMoreTargets({ ...base, items: names(1, 100) }, false, false, '')).toBe(false)
  })
})

describe('targetListCountText', () => {
  const base = { ready: true, loading: false, loadErr: '', listQuery: '', loaded: 40, total: 2500, hasMore: true, pageSize: 40 }
  it('未就绪 / 加载中 / 首屏错误', () => {
    expect(targetListCountText({ ...base, ready: false })).toBe('先选择目标连接与目标库')
    expect(targetListCountText({ ...base, loading: true })).toBe('正在读取目标表…')
    expect(targetListCountText({ ...base, loadErr: 'boom' })).toBe('')
  })
  it('无搜索词：总数 + 已加载 + 服务端分页/全部加载后缀', () => {
    expect(targetListCountText(base)).toBe('共 2500 张 · 已加载 40 张（每页 40 条，服务端分页）')
    expect(targetListCountText({ ...base, hasMore: false, loaded: 2500 })).toBe('共 2500 张 · 已加载 2500 张（已全部加载）')
    expect(targetListCountText({ ...base, total: 0, loaded: 0, hasMore: false })).toBe('共 0 张')
  })
  it('有搜索词：命中/未命中 + 后缀', () => {
    expect(targetListCountText({ ...base, listQuery: 'T_18', total: 100, loaded: 40 })).toBe(
      '搜索「T_18」命中 100 张 · 已加载 40 张（每页 40 条，服务端分页）',
    )
    expect(targetListCountText({ ...base, listQuery: 'zzz', total: 0, loaded: 0, hasMore: false })).toBe('搜索「zzz」没有命中')
  })
})
