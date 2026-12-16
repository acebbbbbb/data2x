import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TableInfo, TablePage } from '../../api'
import {
  TARGET_EXACT_MAX_PAGES,
  TARGET_EXACT_PAGE_SIZE,
  TARGET_LIST_PAGE_SIZE,
  lookupExactTable,
  normalizeTablePage,
  targetTableErrorMessage,
  targetTablesFetcher,
  type TargetTablesFetcher,
} from '../targetTableApi'

function table(name: string, rows: number | null = null): TableInfo {
  return { schema: 'warehouses', name, kind: 'TABLE', rows }
}

function names(start: number, count: number): TableInfo[] {
  return Array.from({ length: count }, (_, i) => table(`C_${String(start + i).padStart(4, '0')}`))
}

function page(items: TableInfo[], total: number): TablePage {
  return { items, total }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('targetTableApi 常量', () => {
  it('列表每页 40；精确查询每页 50、最多 4 页', () => {
    expect(TARGET_LIST_PAGE_SIZE).toBe(40)
    expect(TARGET_EXACT_PAGE_SIZE).toBe(50)
    expect(TARGET_EXACT_MAX_PAGES).toBe(4)
  })
})

describe('normalizeTablePage 运行时校验', () => {
  it('保留合法条目并补齐缺失字段，丢弃非法条目', () => {
    const got = normalizeTablePage({
      total: '12',
      items: [
        { name: 'A', schema: 's', kind: 'TABLE', rows: 5, comment: 'c', extra: 'ignored' },
        null,
        'not-an-object',
        { name: '' },
        { name: 5 },
        { name: 'b', rows: 'x', schema: 3, kind: null },
      ],
    })
    expect(got).toEqual({
      rows: [
        { schema: 's', name: 'A', kind: 'TABLE', rows: 5, comment: 'c' },
        { schema: '', name: 'b', kind: '' },
      ],
      reported: 12,
    })
  })

  it('非对象 / 缺字段 / 负数 total 都降级为空结果，不抛异常', () => {
    expect(normalizeTablePage(null)).toEqual({ rows: [], reported: 0 })
    expect(normalizeTablePage('oops')).toEqual({ rows: [], reported: 0 })
    expect(normalizeTablePage({ total: -5, items: 'nope' })).toEqual({ rows: [], reported: 0 })
    expect(normalizeTablePage({ total: 3.9 }).reported).toBe(3)
    expect(normalizeTablePage({ total: '  ' }).reported).toBe(0)
    expect(normalizeTablePage({ total: 'abc' }).reported).toBe(0)
    expect(normalizeTablePage({ total: Number.POSITIVE_INFINITY }).reported).toBe(0)
  })
})

describe('targetTableErrorMessage', () => {
  it('Error / string / { message } / 其它兜底与原实现一致', () => {
    expect(targetTableErrorMessage(new Error('boom'))).toBe('boom')
    expect(targetTableErrorMessage(new Error(''))).toBe('未知错误')
    expect(targetTableErrorMessage('plain')).toBe('plain')
    expect(targetTableErrorMessage({ message: 'from object' })).toBe('from object')
    expect(targetTableErrorMessage({ message: null })).toBe('')
    expect(targetTableErrorMessage(null)).toBe('未知错误')
    expect(targetTableErrorMessage(undefined)).toBe('未知错误')
    expect(targetTableErrorMessage(42)).toBe('42')
  })
})

describe('targetTablesFetcher 默认适配器', () => {
  it('把 conn/db/q/offset/limit 原样透传给 tablesPaged 的 HTTP 契约', async () => {
    const body = { total: 1, items: [table('T_1', 10)] }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const got = await targetTablesFetcher(3, 'ware houses', 'T_1', 80, 40)

    expect(got).toEqual(body)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/connections/3/schemas/ware%20houses/tables?q=T_1&limit=40&offset=80')
    expect(init).toMatchObject({ credentials: 'include' })
  })
})

describe('lookupExactTable 精确存在性分页', () => {
  function lookup(
    fetcher: TargetTablesFetcher,
    opts: { name?: string; isCurrent?: () => boolean } = {},
  ) {
    return lookupExactTable({
      fetcher,
      connId: 3,
      db: 'warehouses',
      name: opts.name ?? 'T_1800',
      isCurrent: opts.isCurrent ?? (() => true),
    })
  }

  it('首屏命中（忽略大小写），请求 q=精确表名 / limit=50 / offset=0', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => page([table('t_1800')], 1))
    const got = await lookup(fetcher, { name: 'T_1800' })
    expect(got).toEqual({ kind: 'found', reported: 1 })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith(3, 'warehouses', 'T_1800', 0, 50)
  })

  it('命中在后续页：逐页 offset=0/50/100，每页 limit=50', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async (_c, _d, _q, offset) => {
      if (offset === 0) return page(names(0, 50), 130)
      if (offset === 50) return page(names(50, 50), 130)
      return page([table('TARGET')], 130)
    })
    const got = await lookup(fetcher, { name: 'target' })
    expect(got).toEqual({ kind: 'found', reported: 130 })
    expect(fetcher.mock.calls.map((c) => c[3])).toEqual([0, 50, 100])
    expect(fetcher.mock.calls.every((c) => c[4] === 50 && c[2] === 'target')).toBe(true)
  })

  it('翻完总数且未命中 → missing，并停止继续请求', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async (_c, _d, _q, offset) => {
      if (offset === 0) return page(names(0, 50), 70)
      return page(names(50, 20), 70)
    })
    const got = await lookup(fetcher)
    expect(got).toEqual({ kind: 'missing', reported: 70 })
    expect(fetcher.mock.calls.map((c) => c[3])).toEqual([0, 50])
  })

  it('空结果 / total=0 → missing', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => page([], 0))
    await expect(lookup(fetcher)).resolves.toEqual({ kind: 'missing', reported: 0 })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('4 页（200 条）后仍有候选 → unknown（同名候选过多）', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async (_c, _d, _q, offset) => page(names(offset, 50), 1000))
    const got = await lookup(fetcher)
    expect(got).toEqual({
      kind: 'unknown',
      reported: 1000,
      reason: '同名候选过多（共 1000 条），无法确认精确表名',
    })
    expect(fetcher.mock.calls.map((c) => c[3])).toEqual([0, 50, 100, 150])
    expect(fetcher).toHaveBeenCalledTimes(TARGET_EXACT_MAX_PAGES)
  })

  it('不足一页但 total 仍未覆盖 → unknown（返回条数少于 total 的异常页）', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => page(names(0, 10), 80))
    const got = await lookup(fetcher)
    expect(got).toEqual({
      kind: 'unknown',
      reported: 80,
      reason: '同名候选过多（共 80 条），无法确认精确表名',
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('请求前 / 响应后 isCurrent() 为 false → stale，且不再发后续页', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => page(names(0, 50), 130))

    await expect(lookup(fetcher, { isCurrent: () => false })).resolves.toEqual({ kind: 'stale' })
    expect(fetcher).not.toHaveBeenCalled()

    let current = true
    const fetcher2 = vi.fn<TargetTablesFetcher>(async () => {
      current = false
      return page(names(0, 50), 130)
    })
    await expect(lookup(fetcher2, { isCurrent: () => current })).resolves.toEqual({ kind: 'stale' })
    expect(fetcher2).toHaveBeenCalledTimes(1)
  })

  it('请求异常向上抛出，由 composable 转成 unknown + 错误文案', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => {
      throw new Error('网络失败')
    })
    await expect(lookup(fetcher)).rejects.toThrow('网络失败')
  })
})
