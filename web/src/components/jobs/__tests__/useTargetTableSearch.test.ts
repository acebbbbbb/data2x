import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { TableInfo, TablePage } from '../../../api'
import type { TargetTablesFetcher } from '../../../lib/targetTableApi'
import { useTargetTableSearch } from '../useTargetTableSearch'

function row(name: string, rows: number | null = null): TableInfo {
  return { schema: 'warehouses', name, kind: 'TABLE', rows }
}

function rows(start: number, count: number, prefix = 'T_'): TableInfo[] {
  return Array.from({ length: count }, (_, i) => row(`${prefix}${String(start + i).padStart(4, '0')}`))
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup(fetcher: TargetTablesFetcher, opts: { conn?: number; db?: string } = {}) {
  const conn = ref(opts.conn ?? 3)
  const db = ref(opts.db ?? 'warehouses')
  const query = ref('')
  const onReset = vi.fn()
  const search = useTargetTableSearch({
    connId: () => conn.value,
    db: () => db.value,
    resolveQuery: () => query.value,
    fetcher,
    onReset,
  })
  return { conn, db, query, onReset, search }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useTargetTableSearch — 首屏 / 分页', () => {
  it('首屏：limit=40 / offset=0 / q=""；写入列表、total、hasMore、状态与计数文案', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 2500, items: rows(1, 40) }))
    const { search, onReset } = setup(fetcher)

    await search.runList(true)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith(3, 'warehouses', '', 0, 40)
    expect(search.items.value).toHaveLength(40)
    expect(search.total.value).toBe(2500)
    expect(search.hasMore.value).toBe(true)
    expect(search.listState.value).toBe('loaded')
    expect(search.loading.value).toBe(false)
    expect(search.listQuery.value).toBe('')
    expect(search.loadedQuery.value).toBe('')
    expect(search.listLoadedOnce.value).toBe(true)
    expect(search.exhausted.value).toBe(false)
    expect(search.countText.value).toBe('共 2500 张 · 已加载 40 张（每页 40 条，服务端分页）')
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('加载更多按已加载条数作为 offset；与已有列表 / 页内重复项去重；不足一页时 exhausted', async () => {
    const calls: Array<[number, string, string, number, number]> = []
    const fetcher = vi.fn<TargetTablesFetcher>(async (conn, db, q, offset, limit) => {
      calls.push([conn, db, q, offset, limit])
      if (offset === 0) return { total: 95, items: rows(1, 40) } as TablePage
      if (offset === 40) {
        // 第 2 页：T_040 与已加载重复，T_050 在页内重复
        const items = [row('T_0040'), ...rows(41, 39), row('T_0050')]
        return { total: 95, items } as TablePage
      }
      if (offset === 79) return { total: 95, items: rows(80, 16) } as TablePage
      throw new Error(`unexpected offset ${offset}`)
    })
    const { search } = setup(fetcher)

    await search.runList(true)
    await search.loadMore()

    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(calls[1][3]).toBe(40)
    expect(calls[1][4]).toBe(40)
    expect(search.items.value).toHaveLength(79)
    expect(new Set(search.items.value.map((r) => r.name)).size).toBe(79)
    expect(search.total.value).toBe(95)
    expect(search.exhausted.value).toBe(false)
    expect(search.hasMore.value).toBe(true)

    // 去重后 offset 取「已加载条数」= 79（与原实现一致）
    await search.loadMore()

    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(calls[2][3]).toBe(79)
    expect(search.items.value).toHaveLength(95)
    expect(new Set(search.items.value.map((r) => r.name)).size).toBe(95)
    expect(search.total.value).toBe(95)
    expect(search.exhausted.value).toBe(true)
    expect(search.hasMore.value).toBe(false)
    expect(search.countText.value).toBe('共 95 张 · 已加载 95 张（已全部加载）')

    // 已没有更多：再次 loadMore 不再发请求
    await search.loadMore()
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('本页全为重复项（fresh=0）→ exhausted，停止继续加载', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async (_c, _d, _q, offset) =>
      offset === 0 ? { total: 2500, items: rows(1, 40) } : { total: 2500, items: rows(1, 40) },
    )
    const { search } = setup(fetcher)
    await search.runList(true)
    await search.loadMore()
    expect(search.items.value).toHaveLength(40)
    expect(search.exhausted.value).toBe(true)
    expect(search.hasMore.value).toBe(false)
  })
})

describe('useTargetTableSearch — 错误与重试', () => {
  it('首屏失败：loadErr + 空列表 + exhausted + error 状态；retry 成功后恢复', async () => {
    let shouldFail = true
    const fetcher = vi.fn<TargetTablesFetcher>(async () => {
      if (shouldFail) throw new Error('模拟目标表读取失败')
      return { total: 2, items: rows(1, 2) }
    })
    const { search } = setup(fetcher)

    await search.runList(true)

    expect(search.loadErr.value).toBe('模拟目标表读取失败')
    expect(search.items.value).toEqual([])
    expect(search.total.value).toBe(0)
    expect(search.exhausted.value).toBe(true)
    expect(search.listState.value).toBe('error')
    expect(search.hasMore.value).toBe(false)
    expect(search.countText.value).toBe('')
    expect(search.loadedQuery.value).toBe('')
    expect(search.listLoadedOnce.value).toBe(false)
    expect(search.loading.value).toBe(false)

    shouldFail = false
    search.retry()
    await tick()

    expect(search.loadErr.value).toBe('')
    expect(search.items.value).toHaveLength(2)
    expect(search.total.value).toBe(2)
    expect(search.listState.value).toBe('loaded')
    expect(search.exhausted.value).toBe(true)
    expect(search.hasMore.value).toBe(false)
  })

  it('加载更多失败：只写 moreErr，保留已加载列表；retry-more 成功后清空 moreErr 并追加', async () => {
    let failMoreOnce = true
    const fetcher = vi.fn<TargetTablesFetcher>(async (_c, _d, _q, offset) => {
      if (offset === 0) return { total: 100, items: rows(1, 40) }
      if (offset === 40) {
        if (failMoreOnce) {
          failMoreOnce = false
          throw new Error('加载更多失败啦')
        }
        return { total: 100, items: rows(41, 40) }
      }
      return { total: 100, items: rows(81, 20) }
    })
    const { search } = setup(fetcher)
    await search.runList(true)

    await search.loadMore()

    expect(search.loadErr.value).toBe('')
    expect(search.moreErr.value).toBe('加载更多失败啦')
    expect(search.items.value).toHaveLength(40)
    expect(search.loadingMore.value).toBe(false)
    expect(search.loading.value).toBe(false)
    expect(search.listState.value).toBe('loaded')
    expect(search.hasMore.value).toBe(true)

    await search.loadMore()

    expect(search.moreErr.value).toBe('')
    expect(search.items.value).toHaveLength(80)
    expect(search.loadedQuery.value).toBe('')
    expect(search.hasMore.value).toBe(true)

    await search.loadMore()
    expect(search.items.value).toHaveLength(100)
    expect(search.exhausted.value).toBe(true)
    expect(search.hasMore.value).toBe(false)
    expect(fetcher.mock.calls.map((c) => c[3])).toEqual([0, 40, 40, 80])
  })
})

describe('useTargetTableSearch — 过期响应保护', () => {
  it('序号过期：先发的旧请求后返回，不得覆盖新结果', async () => {
    const first = deferred<TablePage>()
    const second = deferred<TablePage>()
    const fetcher = vi.fn<TargetTablesFetcher>().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
    const { search } = setup(fetcher)

    const p1 = search.runList(true)
    const p2 = search.runList(true)
    expect(search.loading.value).toBe(true)

    second.resolve({ total: 1, items: [row('NEW_TABLE')] })
    await p2
    expect(search.items.value.map((r) => r.name)).toEqual(['NEW_TABLE'])
    expect(search.total.value).toBe(1)

    first.resolve({ total: 9999, items: rows(1, 40) })
    await p1
    expect(search.items.value.map((r) => r.name)).toEqual(['NEW_TABLE'])
    expect(search.total.value).toBe(1)
    expect(search.loading.value).toBe(false)
    expect(search.listLoadedOnce.value).toBe(true)
  })

  it('切换连接 / 库：旧连接迟到响应被丢弃，新库结果保留', async () => {
    const first = deferred<TablePage>()
    const second = deferred<TablePage>()
    let call = 0
    const fetcher = vi.fn<TargetTablesFetcher>(() => {
      call += 1
      return call === 1 ? first.promise : second.promise
    })
    const { search, conn, db } = setup(fetcher)

    const p1 = search.runList(true)
    conn.value = 999
    db.value = 'warehouses2'
    search.invalidateList()
    const p2 = search.runList(true)

    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1].slice(0, 2)).toEqual([999, 'warehouses2'])

    second.resolve({ total: 120, items: rows(1, 40, 'U_') })
    await p2
    first.resolve({ total: 2500, items: rows(1, 40) })
    await p1

    expect(search.items.value).toHaveLength(40)
    expect(search.items.value.every((r) => r.name.startsWith('U_'))).toBe(true)
    expect(search.total.value).toBe(120)
    expect(search.listState.value).toBe('loaded')
  })

  it('响应回来时查询词已变（序号未变）也丢弃，并结束 loading', async () => {
    const pending = deferred<TablePage>()
    const fetcher = vi.fn<TargetTablesFetcher>(() => pending.promise)
    const { search } = setup(fetcher)

    const p = search.runList(true)
    search.listQuery.value = 'T_18'
    pending.resolve({ total: 5, items: rows(1, 5) })
    await p

    expect(search.items.value).toEqual([])
    expect(search.total.value).toBe(0)
    expect(search.loading.value).toBe(false)
    expect(search.listLoadedOnce.value).toBe(false)
  })

  it('切换连接后未就绪：runList 回到 idle 并清空列表', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 5, items: rows(1, 5) }))
    const { search, conn } = setup(fetcher)
    await search.runList(true)
    expect(search.items.value).toHaveLength(5)

    conn.value = 0
    await search.runList(true)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(search.items.value).toEqual([])
    expect(search.total.value).toBe(0)
    expect(search.listState.value).toBe('idle')
    expect(search.countText.value).toBe('先选择目标连接与目标库')
  })
})

describe('useTargetTableSearch — 防抖 / 作废 / 查询同步', () => {
  it('scheduleSearch 只在延迟到期后请求一次；重复调度会重置计时器', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 0, items: [] }))
    const { search } = setup(fetcher)

    search.listQuery.value = 'T_18'
    search.scheduleSearch(200)
    await vi.advanceTimersByTimeAsync(150)
    search.listQuery.value = 'T_18x'
    search.scheduleSearch(200)
    await vi.advanceTimersByTimeAsync(199)
    expect(fetcher).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][2]).toBe('T_18x')
    expect(search.loadedQuery.value).toBe('T_18x')
  })

  it('invalidateList：清空列表 / 取消防抖 / 触发 onReset，但保留 listQuery', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 10, items: rows(1, 10) }))
    const { search, onReset } = setup(fetcher)
    await search.runList(true)
    onReset.mockClear()

    search.listQuery.value = 'T_1'
    search.scheduleSearch(200)
    search.invalidateList()

    expect(onReset).toHaveBeenCalledTimes(1)
    expect(search.items.value).toEqual([])
    expect(search.total.value).toBe(0)
    expect(search.exhausted.value).toBe(false)
    expect(search.loading.value).toBe(false)
    expect(search.loadingMore.value).toBe(false)
    expect(search.loadErr.value).toBe('')
    expect(search.moreErr.value).toBe('')
    expect(search.listLoadedOnce.value).toBe(false)
    expect(search.loadedQuery.value).toBe('')
    expect(search.listQuery.value).toBe('T_1')

    await tick()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('dispose：取消待执行的防抖，卸载后的迟到响应不再写状态', async () => {
    vi.useFakeTimers()
    const pending = deferred<TablePage>()
    const fetcher = vi.fn<TargetTablesFetcher>(() => pending.promise)
    const { search } = setup(fetcher)

    search.scheduleSearch(50)
    search.dispose()
    await vi.advanceTimersByTimeAsync(100)
    expect(fetcher).not.toHaveBeenCalled()

    const p = search.runList(true)
    pending.resolve({ total: 1, items: [row('X')] })
    await p
    expect(search.items.value).toEqual([])
    expect(search.total.value).toBe(0)
  })

  it('reload 按 resolveQuery 更新 listQuery 并加载第一页；ensureList 不重复加载相同查询', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async (_c, _d, q) => ({ total: q ? 100 : 2500, items: rows(1, 40) }))
    const { search, query } = setup(fetcher)

    query.value = 'T_18'
    search.reload()
    await tick()
    expect(search.listQuery.value).toBe('T_18')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][2]).toBe('T_18')
    expect(search.countText.value).toBe('搜索「T_18」命中 100 张 · 已加载 40 张（每页 40 条，服务端分页）')

    search.ensureList('T_18')
    await tick()
    expect(fetcher).toHaveBeenCalledTimes(1)

    search.ensureList('')
    await tick()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1][2]).toBe('')
    expect(search.listQuery.value).toBe('')
    expect(search.total.value).toBe(2500)
  })
})
