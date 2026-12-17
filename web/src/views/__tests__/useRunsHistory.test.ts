import { afterEach, describe, expect, it, vi } from 'vitest'
import { isShallow } from 'vue'
import { ApiHttpError, type HistoryItem } from '../../api'
import type { PageRequest, PageResponse } from '../../lib/listPagination'
import { useRunsHistory, type UseRunsHistoryOptions } from '../useRunsHistory'

function item(
  id: number,
  extra: Partial<HistoryItem> = {},
): HistoryItem {
  return {
    kind: 'table',
    id,
    job_id: id,
    name: `task-${id}`,
    status: 'SUCCEEDED',
    total: 1,
    ok: 1,
    failed: 0,
    started_at: '2026-12-16T10:00:00+08:00',
    finished_at: '2026-12-16T10:00:05+08:00',
    ...extra,
  }
}

function page(
  items: HistoryItem[],
  nextCursor: string | null = null,
  hasMore = false,
  total: number | null = null,
): PageResponse<HistoryItem> {
  return { items, next_cursor: nextCursor, has_more: hasMore, total }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function tick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function setup(opts: Partial<UseRunsHistoryOptions> = {}) {
  return useRunsHistory({
    initialKind: 'table',
    initialFrom: '2026-12-10',
    initialTo: '2026-12-16',
    ...opts,
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useRunsHistory — cursor 首屏与加载更多', () => {
  it('首次加载只发 1 个 cursor 请求，写入 items / has_more / total=null / 第 1 批', async () => {
    const calls: PageRequest[] = []
    const history = setup({
      fetchCursor: async (params) => {
        calls.push(params)
        return page([item(3), item(2)], 'cur-2', true, null)
      },
      fetchLegacy: async () => {
        throw new Error('legacy fetcher must not be called for a cursor response')
      },
    })
    await history.loadHist()

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      endpoint: 'runs-all',
      from: '2026-12-10',
      to: '2026-12-16',
      kind: 'table',
      status: 'all',
      limit: 100,
    })
    expect(calls[0].cursor).toBeUndefined()
    expect(calls[0].keyword).toBeUndefined()
    expect('since' in calls[0]).toBe(false)
    expect('latest' in calls[0]).toBe(false)

    expect(history.histMode.value).toBe('cursor')
    expect(history.hist.value.map((x) => x.id)).toEqual([3, 2])
    expect(history.histLoaded.value).toBe(true)
    expect(history.histBusy.value).toBe(false)
    expect(history.histPages.value).toBe(1)
    expect(history.histTotal.value).toBeNull()
    expect(history.histCursorHasMore.value).toBe(true)
    expect(history.histHasMore.value).toBe(true)
    expect(history.histAllDone.value).toBe(false)
    expect(history.histFiltered.value.map((x) => x.id)).toEqual([3, 2])
    expect(history.histErr.value).toBe('')
    expect(history.histNotice.value).toBe('')
    history.dispose()
  })

  it('加载更多用 next_cursor 且复用冻结的查询条件，追加去重并保持服务端顺序', async () => {
    const calls: PageRequest[] = []
    const history = setup({
      pageSize: 50,
      fetchCursor: async (params) => {
        calls.push(params)
        if (calls.length === 1) return page([item(5), item(4)], 'cur-2', true, null)
        return page([item(4), item(3), item(2)], 'cur-3', true, null)
      },
    })
    await history.loadHist()

    // 输入框里已经出现了新关键词，但防抖还没到点：加载更多必须继续使用已生效的旧查询，
    // 不能用半成品输入去拼旧 cursor。
    history.keyword.value = 'new-keyword'
    await history.loadMoreHist()

    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({
      endpoint: 'runs-all',
      from: '2026-12-10',
      to: '2026-12-16',
      kind: 'table',
      status: 'all',
      limit: 50,
      cursor: 'cur-2',
    })
    expect(calls[1].keyword).toBeUndefined()
    expect(history.hist.value.map((x) => x.id)).toEqual([5, 4, 3, 2])
    expect(history.histPages.value).toBe(2)
    expect(history.histNextCursor.value).toBe('cur-3')
    expect(history.histCursorHasMore.value).toBe(true)
    expect(history.histHasMore.value).toBe(true)
    expect(history.histMoreErr.value).toBe('')
    expect(history.histTotal.value).toBeNull()
    history.dispose()
  })

  it('末页（has_more=false, next_cursor=null）显示已到末页；total 数字按服务端给出展示', async () => {
    const history = setup({
      fetchCursor: async () => page([item(1)], null, false, 17),
    })
    await history.loadHist()
    expect(history.histMode.value).toBe('cursor')
    expect(history.histTotal.value).toBe(17)
    expect(history.histHasMore.value).toBe(false)
    expect(history.histAllDone.value).toBe(true)
    expect(history.histNextCursor.value).toBeNull()
    history.dispose()
  })

  it('加载更多失败：保留旧列表与游标，重试使用同一 cursor 并成功追加', async () => {
    const calls: PageRequest[] = []
    const history = setup({
      fetchCursor: async (params) => {
        calls.push(params)
        if (calls.length === 1) return page([item(3), item(2)], 'cur-2', true, null)
        if (calls.length === 2) throw new Error('network down')
        return page([item(1)], null, false, null)
      },
    })
    await history.loadHist()
    await history.loadMoreHist()

    expect(history.hist.value.map((x) => x.id)).toEqual([3, 2])
    expect(history.histNextCursor.value).toBe('cur-2')
    expect(history.histCursorHasMore.value).toBe(true)
    expect(history.histPages.value).toBe(1)
    expect(history.histMoreErr.value).toContain('network down')
    expect(history.histLoadingMore.value).toBe(false)
    expect(history.histLoaded.value).toBe(true)

    await history.loadMoreHist()
    expect(calls[2].cursor).toBe('cur-2')
    expect(history.hist.value.map((x) => x.id)).toEqual([3, 2, 1])
    expect(history.histPages.value).toBe(2)
    expect(history.histHasMore.value).toBe(false)
    expect(history.histMoreErr.value).toBe('')
    history.dispose()
  })

  it('首次加载失败进入错误态（保留重试），重试成功清除错误', async () => {
    let calls = 0
    const history = setup({
      fetchCursor: async () => {
        calls += 1
        if (calls === 1) throw new Error('boom')
        return page([item(9)], null, false, null)
      },
    })
    await history.loadHist()
    expect(history.histErr.value).toContain('boom')
    expect(history.histLoaded.value).toBe(false)
    expect(history.hist.value).toEqual([])
    expect(history.histBusy.value).toBe(false)
    expect(history.histAllDone.value).toBe(false)

    await history.loadHist()
    expect(history.histErr.value).toBe('')
    expect(history.histLoaded.value).toBe(true)
    expect(history.hist.value.map((x) => x.id)).toEqual([9])
    history.dispose()
  })
})

describe('useRunsHistory — 筛选变化重置 cursor 与竞态保护', () => {
  it('切换状态：清空旧列表、回到第 1 页（不带 cursor）、请求带 status', async () => {
    const calls: PageRequest[] = []
    const second = deferred<PageResponse<HistoryItem>>()
    const history = setup({
      fetchCursor: (params) => {
        calls.push(params)
        if (calls.length === 1) return Promise.resolve(page([item(5), item(4)], 'c1', true, null))
        return second.promise
      },
    })
    await history.loadHist()

    history.statusFilter.value = 'fail'
    await tick(5)

    expect(calls).toHaveLength(2)
    expect(calls[1].status).toBe('fail')
    expect(calls[1].cursor).toBeUndefined()
    expect(calls[1].keyword).toBeUndefined()
    // 新查询在途：旧列表已清空、不是「旧数据冒充新筛选结果」
    expect(history.histBusy.value).toBe(true)
    expect(history.histLoaded.value).toBe(false)
    expect(history.hist.value).toEqual([])
    expect(history.histFilterOn.value).toBe(false)

    second.resolve(page([item(1, { status: 'FAILED' })], null, false, 1))
    await vi.waitFor(() => {
      expect(history.histLoaded.value).toBe(true)
    })
    expect(history.hist.value.map((x) => x.id)).toEqual([1])
    expect(history.histPages.value).toBe(1)
    expect(history.histAllDone.value).toBe(true)
    expect(history.histTotal.value).toBe(1)
    expect(history.histHasMore.value).toBe(false)
    expect(history.histFilterOn.value).toBe(true)
    expect(history.histFiltered.value.map((x) => x.id)).toEqual([1])
    history.dispose()
  })

  it('关键字 240ms 防抖：输入中不请求、不显示「筛选后」；到点后带 keyword 重置请求', async () => {
    vi.useFakeTimers()
    const calls: PageRequest[] = []
    const history = setup({
      fetchCursor: async (params) => {
        calls.push(params)
        if (calls.length === 1) return page([item(3), item(2), item(1)], 'c1', true, null)
        return page([item(2, { name: 'ACDOCA 订单' })], null, false, 1)
      },
    })
    await history.loadHist()
    expect(calls).toHaveLength(1)

    history.keyword.value = 'ACDOCA'
    // 还没应用：仍显示旧列表，但不得声称「筛选后 N 条」
    expect(history.histFilterActive.value).toBe(true)
    expect(history.histFilterOn.value).toBe(false)
    expect(history.histFiltered.value).toHaveLength(3)

    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(140)
    expect(calls).toHaveLength(2)
    expect(calls[1].keyword).toBe('ACDOCA')
    expect(calls[1].cursor).toBeUndefined()
    expect(calls[1].status).toBe('all')

    expect(history.histLoaded.value).toBe(true)
    expect(history.hist.value.map((x) => x.id)).toEqual([2])
    expect(history.histFilterOn.value).toBe(true)
    expect(history.histFiltered.value.map((x) => x.id)).toEqual([2])
    history.dispose()
  })

  it('晚到的旧响应不覆盖新筛选结果，且旧请求的 AbortSignal 被取消', async () => {
    const resolvers: Array<(p: PageResponse<HistoryItem>) => void> = []
    const signals: Array<AbortSignal | undefined> = []
    const history = setup({
      fetchCursor: (params, init) => {
        signals.push(init.signal)
        void params
        return new Promise<PageResponse<HistoryItem>>((resolve) => resolvers.push(resolve))
      },
    })
    const first = history.loadHist()
    expect(resolvers).toHaveLength(1)

    // 改变筛选 → 旧请求作废并 abort，新请求在途
    history.statusFilter.value = 'fail'
    await tick(5)
    expect(resolvers).toHaveLength(2)
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)

    // 新请求先返回
    resolvers[1](page([item(2, { status: 'FAILED' })], null, false, 1))
    await vi.waitFor(() => expect(history.histLoaded.value).toBe(true))
    expect(history.hist.value.map((x) => x.id)).toEqual([2])

    // 旧请求晚到：即使 resolve，也不能覆盖新列表
    resolvers[0](page([item(99)], 'stale', true, null))
    await first
    expect(history.hist.value.map((x) => x.id)).toEqual([2])
    expect(history.histPages.value).toBe(1)
    expect(history.histCursorHasMore.value).toBe(false)
    expect(history.histLoaded.value).toBe(true)
    history.dispose()
  })

  it('加载更多在筛选变化后晚到：不追加旧范围的记录', async () => {
    const calls: PageRequest[] = []
    const moreDeferred = deferred<PageResponse<HistoryItem>>()
    const history = setup({
      fetchCursor: (params) => {
        calls.push(params)
        if (calls.length === 1) return Promise.resolve(page([item(5)], 'c1', true, null))
        if (calls.length === 2) return moreDeferred.promise
        return Promise.resolve(page([item(7, { status: 'FAILED' })], null, false, 1))
      },
    })
    await history.loadHist()
    const more = history.loadMoreHist()
    await tick(0)
    expect(calls).toHaveLength(2)

    history.statusFilter.value = 'fail'
    await tick(5)
    expect(calls).toHaveLength(3)
    expect(calls[2].status).toBe('fail')
    expect(calls[2].cursor).toBeUndefined()
    await vi.waitFor(() => expect(history.hist.value.map((x) => x.id)).toEqual([7]))

    // 旧加载更多此时才返回：generation 不匹配 → 丢弃
    moreDeferred.resolve(page([item(4)], 'c2', true, null))
    await more
    expect(history.hist.value.map((x) => x.id)).toEqual([7])
    expect(history.histPages.value).toBe(1)
    expect(history.histLoadingMore.value).toBe(false)
    history.dispose()
  })

  it('加载更多收到 400 invalid cursor：提示并自动回第一页重查', async () => {
    const calls: PageRequest[] = []
    const history = setup({
      fetchCursor: async (params) => {
        calls.push(params)
        if (calls.length === 1) return page([item(5), item(4)], 'c1', true, null)
        if (calls.length === 2) {
          throw new ApiHttpError(400, '筛选条件已变化，游标失效', 'cursor_filter_mismatch', '')
        }
        return page([item(8), item(7)], null, false, 2)
      },
    })
    await history.loadHist()
    await history.loadMoreHist()
    await vi.waitFor(() => {
      expect(history.hist.value.map((x) => x.id)).toEqual([8, 7])
    })
    expect(calls).toHaveLength(3)
    expect(calls[2].cursor).toBeUndefined()
    expect(history.histPages.value).toBe(1)
    expect(history.histNextCursor.value).toBeNull()
    expect(history.histNotice.value).toContain('游标已失效')
    expect(history.histMoreErr.value).toBe('')
    history.dispose()
  })
})

describe('useRunsHistory — 旧接口降级与 503 source_unavailable', () => {
  it('旧后端响应（legacy:true）自动切到按天回退并明示，不把 has_more=false 当末页', async () => {
    const cursorCalls: PageRequest[] = []
    const legacyCalls: Array<[string, string, string, number]> = []
    const history = setup({
      fetchCursor: async (params) => {
        cursorCalls.push(params)
        return {
          items: [],
          next_cursor: null,
          has_more: false,
          total: null,
          legacy: true,
          from: params.from ?? undefined,
          to: params.to ?? undefined,
          kind: typeof params.kind === 'string' ? params.kind : undefined,
        }
      },
      fetchLegacy: async (from, to, kind, limit) => {
        legacyCalls.push([from, to, kind, limit])
        return [
          item(7, { status: 'FAILED', name: 'ACDOCA 失败' }),
          item(6, { status: 'SUCCEEDED', name: 'VBAK 成功' }),
        ]
      },
    })
    await history.loadHist()

    expect(cursorCalls).toHaveLength(1)
    expect(legacyCalls).toEqual([['2026-12-10', '2026-12-16', 'table', 100]])
    expect(history.histMode.value).toBe('legacy')
    expect(history.histLegacyReason.value).toBe('legacy-response')
    expect(history.histNotice.value).toContain('旧接口')
    expect(history.histNotice.value).toContain('可能不完整')
    expect(history.hist.value.map((x) => x.id)).toEqual([7, 6])
    expect(history.histLoaded.value).toBe(true)
    expect(history.histBusy.value).toBe(false)
    expect(history.histTotal.value).toBeNull()
    // 旧接口按天流已到底，沿用旧口径（不是新游标 has_more 的「已到末页」）
    expect(history.histAllDone.value).toBe(true)

    // 降级后筛选回到本地过滤，不再发 cursor 请求
    history.statusFilter.value = 'fail'
    await tick(10)
    expect(cursorCalls).toHaveLength(1)
    expect(legacyCalls).toHaveLength(1)
    expect(history.histFilterOn.value).toBe(true)
    expect(history.histFiltered.value.map((x) => x.id)).toEqual([7])
    expect(history.histFiltered.value[0].name).toContain('ACDOCA')
    history.dispose()
  })

  it('503 source_unavailable：错误态 + 不自动降级；显式 useLegacyFallback 才走旧接口并提示不完整', async () => {
    const cursorCalls: PageRequest[] = []
    const legacyCalls: Array<[string, string, string, number]> = []
    const history = setup({
      initialKind: 'all',
      fetchCursor: async (params) => {
        cursorCalls.push(params)
        throw new ApiHttpError(503, '视图数据源不可用：Doris 连接不存在', 'source_unavailable', '')
      },
      fetchLegacy: async (from, to, kind, limit) => {
        legacyCalls.push([from, to, kind, limit])
        return [item(1), item(2)]
      },
    })
    await history.loadHist()

    expect(cursorCalls).toHaveLength(1)
    expect(legacyCalls).toHaveLength(0)
    expect(history.histMode.value).toBe('cursor')
    expect(history.histSourceUnavailable.value).toBe(true)
    expect(history.histErr.value).toContain('503')
    expect(history.histErr.value).toContain('Doris 连接不存在')
    expect(history.histLoaded.value).toBe(false)
    expect(history.hist.value).toEqual([])
    expect(history.histAllDone.value).toBe(false)
    expect(history.histTotal.value).toBeNull()

    // 显式降级：用户主动选择旧接口
    history.useLegacyFallback()
    await vi.waitFor(() => expect(history.histLoaded.value).toBe(true))
    expect(history.histMode.value).toBe('legacy')
    expect(history.histLegacyReason.value).toBe('source-unavailable')
    expect(history.histNotice.value).toContain('不完整')
    expect(history.histSourceUnavailable.value).toBe(false)
    expect(history.histErr.value).toBe('')
    // kind=all 的旧路径会分别查 table/view/chain 三类
    expect(legacyCalls.map((c) => c[2]).sort()).toEqual(['chain', 'table', 'view'])
    expect(history.histCaps.value).toEqual([])
    expect(history.histMode.value).toBe('legacy')
    history.dispose()
  })

  it('503 后重试仍走 cursor（不会静默切旧接口）', async () => {
    let calls = 0
    const history = setup({
      initialKind: 'all',
      fetchCursor: async () => {
        calls += 1
        if (calls === 1) throw new ApiHttpError(503, '视图数据源不可用', 'source_unavailable', '')
        return page([item(1), item(2), item(3)], 'c1', true, null)
      },
      fetchLegacy: async () => {
        throw new Error('legacy should only be used after explicit fallback')
      },
    })
    await history.loadHist()
    expect(history.histSourceUnavailable.value).toBe(true)
    expect(history.histErr.value).toContain('503')

    await history.loadHist()
    expect(history.histMode.value).toBe('cursor')
    expect(history.histSourceUnavailable.value).toBe(false)
    expect(history.histErr.value).toBe('')
    expect(history.histLoaded.value).toBe(true)
    expect(history.hist.value.map((x) => x.id)).toEqual([1, 2, 3])
    expect(history.histHasMore.value).toBe(true)
    history.dispose()
  })

  it('加载更多遇到 503：保留已加载列表/游标，显示可重试错误并标记来源不可用', async () => {
    let calls = 0
    const history = setup({
      initialKind: 'all',
      fetchCursor: async () => {
        calls += 1
        if (calls === 1) return page([item(5), item(4)], 'c1', true, null)
        throw new ApiHttpError(503, '视图数据源不可用', 'source_unavailable', '')
      },
    })
    await history.loadHist()
    await history.loadMoreHist()
    expect(history.hist.value.map((x) => x.id)).toEqual([5, 4])
    expect(history.histPages.value).toBe(1)
    expect(history.histNextCursor.value).toBe('c1')
    expect(history.histCursorHasMore.value).toBe(true)
    expect(history.histSourceUnavailable.value).toBe(true)
    expect(history.histMoreErr.value).toContain('503')
    expect(history.histLoaded.value).toBe(true)
    expect(history.histLoadingMore.value).toBe(false)
    history.dispose()
  })
})

describe('useRunsHistory — 静默刷新与自动暂停', () => {
  it('已翻多批时静默刷新只挂起提示，不重置列表', async () => {
    let calls = 0
    const history = setup({
      fetchCursor: async () => {
        calls += 1
        if (calls === 1) return page([item(3), item(2)], 'c1', true, null)
        return page([item(1)], null, false, null)
      },
    })
    await history.loadHist()
    await history.loadMoreHist()
    const before = history.hist.value.map((x) => x.id)
    await history.loadHist({ silent: true })
    expect(history.histAutoPaused.value).toBe(true)
    expect(history.hist.value.map((x) => x.id)).toEqual(before)
    expect(calls).toBe(2)
    history.dispose()
  })

  it('静默刷新失败保留已加载列表（不显示错误态）', async () => {
    let calls = 0
    const history = setup({
      fetchCursor: async () => {
        calls += 1
        if (calls === 1) return page([item(3), item(2)], 'c1', true, null)
        throw new Error('temporary')
      },
    })
    await history.loadHist()
    await history.loadHist({ silent: true })
    expect(history.hist.value.map((x) => x.id)).toEqual([3, 2])
    expect(history.histLoaded.value).toBe(true)
    expect(history.histErr.value).toBe('')
    expect(history.histBusy.value).toBe(false)
    history.dispose()
  })
})

describe('useRunsHistory — Round4 轻量搜索 loading / shallowRef / 防抖 / 卸载清理', () => {
  it('只读历史列表用 shallowRef；R6 cursor append 保持稳定数组（不复制旧 hist）+ revision 触发更新', async () => {
    let calls = 0
    const history = setup({
      fetchCursor: async () => {
        calls += 1
        return calls === 1 ? page([item(2), item(1)], 'c1', true, null) : page([item(4), item(3)], null, false, 4)
      },
    })
    await history.loadHist()
    expect(isShallow(history.hist)).toBe(true)
    const before = history.hist.value
    const revBefore = history.histEntriesRevision.value
    const entriesBefore = history.histEntries.value
    await history.loadMoreHist()
    // R6 全链路增量：cursor append 原地 push 新页（不复制旧数组/旧 entries），靠 revision/transition 触发 Vue
    expect(history.hist.value).toBe(before)
    expect(history.histEntries.value).toBe(entriesBefore)
    expect(history.histEntriesRevision.value).toBeGreaterThan(revBefore)
    expect(history.hist.value).toHaveLength(4)
    expect(history.histRowCount.value).toBe(4)
    const sess = history.histSessionDiagnostics.value
    expect(sess.lastAppend).toMatchObject({
      incomingItemsProcessed: 2,
      incomingRowsAdded: 2,
      existingHistoryItemsScanned: 0,
      existingEntriesScanned: 0,
      existingRowViewsRebuilt: 0,
      existingKeysCopied: 0,
      prefixComparisons: 0,
    })
    history.dispose()
  })

  it('keyword 请求在途：保留旧列表 + histRefreshing（轻量 loading），不置 histLoaded=false/不清空；响应后替换', async () => {
    vi.useFakeTimers()
    const calls: PageRequest[] = []
    const second = deferred<PageResponse<HistoryItem>>()
    const history = setup({
      fetchCursor: (params) => {
        calls.push(params)
        if (calls.length === 1) return Promise.resolve(page([item(3), item(2), item(1)], 'c1', true, null))
        return second.promise
      },
    })
    await history.loadHist()
    const firstSeq = history.histResetSeq.value
    const oldValues = history.hist.value
    expect(firstSeq).toBeGreaterThan(0)

    history.keyword.value = 'ACDOCA'
    // 防抖期间：仅 pending bool 变 true；旧列表与 histLoaded 保留；不请求
    expect(history.histSearchPending.value).toBe(true)
    expect(history.histFilterOn.value).toBe(false)
    expect(history.histLoaded.value).toBe(true)
    expect(history.histRefreshing.value).toBe(false)
    expect(history.hist.value).toBe(oldValues)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(240)
    expect(calls).toHaveLength(2)
    expect(calls[1].keyword).toBe('ACDOCA')
    expect(calls[1].cursor).toBeUndefined()
    // 请求在途：轻量 loading（histBusy+histRefreshing），旧列表仍在（不闪整页 .hwait）
    expect(history.histBusy.value).toBe(true)
    expect(history.histRefreshing.value).toBe(true)
    expect(history.histLoaded.value).toBe(true)
    expect(history.hist.value).toBe(oldValues)
    expect(history.histSearchPending.value).toBe(true)
    expect(history.histFilterOn.value).toBe(false)
    expect(history.histResetSeq.value).toBe(firstSeq)

    second.resolve(page([item(2, { name: 'ACDOCA 订单' })], null, false, 1))
    await vi.waitFor(() => expect(history.histLoaded.value).toBe(true))
    expect(history.histRefreshing.value).toBe(false)
    expect(history.histBusy.value).toBe(false)
    expect(history.histSearchPending.value).toBe(false)
    expect(history.hist.value.map((x) => x.id)).toEqual([2])
    expect(history.histFilterOn.value).toBe(true)
    expect(history.histResetSeq.value).toBe(firstSeq + 1)
    expect(history.histPages.value).toBe(1)
    history.dispose()
  })

  it('keyword 轻量刷新失败：进入错误态并清空旧列表（不把旧数据留在新筛选下）', async () => {
    vi.useFakeTimers()
    let n = 0
    const history = setup({
      fetchCursor: async () => {
        n += 1
        if (n === 1) return page([item(3), item(2)], 'c1', true, null)
        throw new Error('mock search failed')
      },
    })
    await history.loadHist()
    history.keyword.value = 'BOOM'
    await vi.advanceTimersByTimeAsync(240)
    await vi.waitFor(() => expect(history.histErr.value).not.toBe(''))
    expect(history.histLoaded.value).toBe(false)
    expect(history.histRefreshing.value).toBe(false)
    expect(history.histBusy.value).toBe(false)
    expect(history.hist.value).toEqual([])
    expect(history.histErr.value).toContain('mock search failed')
    history.dispose()
  })

  it('状态筛选仍清空旧列表（立即生效、旧数据不冒充新条件）；keyword 才走保留列表路径', async () => {
    const second = deferred<PageResponse<HistoryItem>>()
    const history = setup({
      fetchCursor: (params) => {
        if (params.status === 'fail') return second.promise
        return Promise.resolve(page([item(3), item(2)], 'c1', true, null))
      },
    })
    await history.loadHist()
    history.statusFilter.value = 'fail'
    await tick(5)
    expect(history.histBusy.value).toBe(true)
    expect(history.histRefreshing.value).toBe(false)
    expect(history.histLoaded.value).toBe(false)
    expect(history.hist.value).toEqual([])
    second.resolve(page([item(2, { status: 'FAILED' })], null, false, 1))
    await vi.waitFor(() => expect(history.histLoaded.value).toBe(true))
    expect(history.hist.value.map((x) => x.id)).toEqual([2])
    history.dispose()
  })

  it('legacy 模式关键词同样 240ms 防抖后本地过滤（输入中不重算全量）；状态立即过滤', async () => {
    vi.useFakeTimers()
    const legacy = [
      item(7, { status: 'FAILED', name: 'ACDOCA 失败' }),
      item(6, { status: 'SUCCEEDED', name: 'VBAK 成功' }),
      item(5, { status: 'FAILED', name: 'ACDOCA 第二条' }),
    ]
    const history = setup({
      fetchCursor: async (params) => ({
        items: [],
        next_cursor: null,
        has_more: false,
        total: null,
        legacy: true,
        from: params.from ?? undefined,
        to: params.to ?? undefined,
        kind: typeof params.kind === 'string' ? params.kind : undefined,
      }),
      fetchLegacy: async () => legacy,
    })
    await history.loadHist()
    expect(history.histMode.value).toBe('legacy')
    expect(history.histFiltered.value).toHaveLength(3)
    history.keyword.value = 'ACDOCA'
    // 防抖期间：histSearchPending=true，但 histFiltered 仍是旧结果（不每键全量 filter）
    expect(history.histSearchPending.value).toBe(true)
    expect(history.histFilterOn.value).toBe(false)
    expect(history.histFiltered.value).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(239)
    expect(history.histFiltered.value).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(history.histSearchPending.value).toBe(false)
    expect(history.histFilterOn.value).toBe(true)
    expect(history.histFiltered.value.map((x) => x.id)).toEqual([7, 5])
    // 状态本地立即生效（与 keyword 组合）
    history.statusFilter.value = 'fail'
    expect(history.histFiltered.value.map((x) => x.id)).toEqual([7, 5])
    history.clearHistFilters()
    expect(history.keyword.value).toBe('')
    expect(history.statusFilter.value).toBe('all')
    expect(history.histFiltered.value).toHaveLength(3)
    history.dispose()
  })

  it('dispose：清理防抖定时器、中止在途请求、旧请求不再写状态', async () => {
    vi.useFakeTimers()
    const first = deferred<PageResponse<HistoryItem>>()
    let calls = 0
    const history = setup({
      fetchCursor: (params, init) => {
        calls += 1
        void params
        // 记录 signal 供断言
        ;(globalThis as any).__r4Sig = init.signal
        return first.promise
      },
    })
    const p = history.loadHist()
    expect(calls).toBe(1)
    const sig = (globalThis as any).__r4Sig as AbortSignal
    expect(sig.aborted).toBe(false)
    history.keyword.value = 'late'
    history.dispose()
    expect(sig.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(calls).toBe(1) // 防抖定时器已清，不再发新请求
    first.resolve(page([item(1)], null, false, 1))
    await p
    expect(history.hist.value).toEqual([]) // 已 dispose：晚到响应不写状态
    expect(history.histLoaded.value).toBe(false)
    history.dispose() // 幂等
  })
})

describe('useRunsHistory — Round5 applyKeyword（已防抖输入立即应用，不二次防抖/不双触发）', () => {
  it('applyKeyword 立即应用并只发 1 次请求；240ms 后不会再有 watcher 的第二请求；pending 期间保留旧列表', async () => {
    vi.useFakeTimers()
    const calls: PageRequest[] = []
    const second = deferred<PageResponse<HistoryItem>>()
    const history = setup({
      fetchCursor: (params) => {
        calls.push(params)
        if (calls.length === 1) return Promise.resolve(page([item(3), item(2), item(1)], 'c1', true, null))
        return second.promise
      },
    })
    await history.loadHist()
    const oldRef = history.hist.value
    const seq0 = history.histResetSeq.value
    history.applyKeyword('ACDOCA')
    // 立即发请求（不等 240ms），watcher 被抑制
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ keyword: 'ACDOCA', status: 'all' })
    expect(calls[1].cursor).toBeUndefined()
    expect(history.keyword.value).toBe('ACDOCA')
    expect(history.histBusy.value).toBe(true)
    expect(history.histRefreshing.value).toBe(true)
    expect(history.histLoaded.value).toBe(true)
    expect(history.hist.value).toBe(oldRef)
    expect(history.histSearchPending.value).toBe(true)
    expect(history.histFilterOn.value).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(2) // 无二次 debounce 请求
    second.resolve(page([item(2, { name: 'ACDOCA 订单' })], null, false, 1))
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => expect(history.hist.value.map((x) => x.id)).toEqual([2]))
    expect(calls).toHaveLength(2)
    expect(history.hist.value.map((x) => x.id)).toEqual([2])
    expect(history.histRefreshing.value).toBe(false)
    expect(history.histBusy.value).toBe(false)
    expect(history.histSearchPending.value).toBe(false)
    expect(history.histResetSeq.value).toBe(seq0 + 1)
    // 相同值再 apply 不发请求
    history.applyKeyword('ACDOCA')
    await vi.advanceTimersByTimeAsync(300)
    expect(calls).toHaveLength(2)
    // applyKeyword('') 立即清词并只发 1 次（keyword 从请求中移除）
    history.applyKeyword('')
    expect(calls).toHaveLength(3)
    expect(calls[2].keyword).toBeUndefined()
    await vi.advanceTimersByTimeAsync(300)
    expect(calls).toHaveLength(3)
    history.dispose()
  })

  it('状态切换后又 applyKeyword：清掉 0ms 的状态 watcher timer，只发 1 次组合请求（status+keyword）', async () => {
    vi.useFakeTimers()
    const calls: PageRequest[] = []
    const history = setup({
      fetchCursor: async (params) => {
        calls.push(params)
        return page([item(2, { status: 'FAILED', name: 'ACDOCA 失败' })], null, false, 1)
      },
    })
    await history.loadHist()
    expect(calls).toHaveLength(1)
    history.statusFilter.value = 'fail' // watcher 调度 0ms timer
    history.applyKeyword('ACDOCA') // 立即发组合请求并清 timer
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ status: 'fail', keyword: 'ACDOCA' })
    expect(calls[1].cursor).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1000) // 若有重复 timer 会再发
    expect(calls).toHaveLength(2)
    await vi.waitFor(() => expect(history.hist.value.map((x) => x.id)).toEqual([2]))
    expect(history.hist.value.map((x) => x.id)).toEqual([2])
    expect(history.histFilterOn.value).toBe(true)
    history.dispose()
  })

  it('legacy 模式 applyKeyword 只本地过滤 + 回顶 seq（不发请求）；composition/防抖由输入组件负责', async () => {
    vi.useFakeTimers()
    let cursorCalls = 0
    const legacy = [
      item(7, { status: 'FAILED', name: 'ACDOCA 失败' }),
      item(6, { status: 'SUCCEEDED', name: 'VBAK 成功' }),
      item(5, { status: 'FAILED', name: 'ACDOCA 第二条' }),
    ]
    const history = setup({
      fetchCursor: async (params) => {
        cursorCalls += 1
        return { items: [], next_cursor: null, has_more: false, total: null, legacy: true, from: params.from ?? undefined, to: params.to ?? undefined, kind: 'table' }
      },
      fetchLegacy: async () => legacy,
    })
    await history.loadHist()
    expect(history.histMode.value).toBe('legacy')
    expect(cursorCalls).toBe(1)
    const seq0 = history.histResetSeq.value
    history.applyKeyword('ACDOCA')
    expect(history.keyword.value).toBe('ACDOCA')
    expect(history.histSearchPending.value).toBe(false)
    expect(history.histFilterOn.value).toBe(true)
    expect(history.histFiltered.value.map((x) => x.id)).toEqual([7, 5])
    expect(history.histResetSeq.value).toBe(seq0 + 1)
    await vi.advanceTimersByTimeAsync(500)
    expect(cursorCalls).toBe(1) // legacy 不请求
    // 清空：history.clearHistFilters 保持 legacy 立即清除行为
    history.clearHistFilters()
    expect(history.keyword.value).toBe('')
    expect(history.histFiltered.value).toHaveLength(3)
    history.dispose()
  })
})

describe('useRunsHistory — Round6 全链路增量 session（cursor append / fallback / expanded / reset）', () => {
  const hist = (id: number, minute = 0, extra: Partial<HistoryItem> = {}) =>
    item(id, { started_at: `2026-12-16T10:${String(59 - minute).padStart(2, '0')}:00+08:00`, ...extra })

  it('cursor loadMore：稳定 hist/entries/row 对象；只 append incoming；existing*=0；total getter/ARIA 更新；同一天 group 延续', async () => {
    const calls: PageRequest[] = []
    const pages = [
      [hist(1, 0), hist(2, 1), hist(3, 2), hist(4, 3)],
      [hist(5, 4), hist(6, 5)],
    ]
    const history = setup({
      fetchCursor: async (p) => {
        calls.push(p)
        return calls.length === 1 ? page(pages[0], 'c1', true, 6) : page(pages[1], null, false, 6)
      },
    })
    await history.loadHist()
    const histRef = history.hist.value
    const entriesRef = history.histEntries.value
    const rev0 = history.histEntriesRevision.value
    const firstRowEntry = history.histEntries.value.find((e) => e.type === 'row')!
    const firstRowObj = (firstRowEntry as { row: { total: number; ordinal: number; ariaLabel: string } }).row
    expect(firstRowObj.total).toBe(4)
    expect(firstRowObj.ariaLabel).toContain('第 1/4 条')
    expect(history.histGroups.value).toHaveLength(1)
    const groupEntry = history.histGroups.value[0]
    await history.loadMoreHist()
    expect(calls).toHaveLength(2)
    expect(history.hist.value).toBe(histRef) // 稳定数组（不复制旧 hist）
    expect(history.histEntries.value).toBe(entriesRef) // 稳定 entries 数组（原地 push）
    expect(history.histEntriesRevision.value).toBeGreaterThan(rev0)
    expect(history.hist.value.map((x) => x.id)).toEqual([1, 2, 3, 4, 5, 6])
    expect(history.histRowCount.value).toBe(6)
    expect(history.histEntriesTransition.value?.kind).toBe('append')
    const tr = history.histEntriesTransition.value
    if (tr && tr.kind === 'append') {
      expect(tr.appendFrom).toBe(5) // 1 group + 4 rows
      expect(tr.appendedEntries).toBe(2)
      expect(tr.rowEntriesCreated).toBe(2)
    }
    expect(history.histEntries.value.find((e) => e.type === 'row')).toBe(firstRowEntry)
    expect(firstRowObj.total).toBe(6)
    expect(firstRowObj.ordinal).toBe(1)
    expect(firstRowObj.ariaLabel).toContain('第 1/6 条')
    expect(firstRowObj.ariaLabel).toContain('task-1')
    expect(history.histGroups.value).toHaveLength(1)
    expect(history.histGroups.value[0]).toBe(groupEntry) // 同一 group 对象（count 原位更新）
    expect(history.histGroups.value[0].count).toBe(6) // R7：group 只保留轻量元数据，不再持有 items 引用数组
    const sess = history.histSessionDiagnostics.value
    expect(sess.lastAppend).toMatchObject({
      kind: 'append',
      incomingItemsProcessed: 2,
      incomingRowsAdded: 2,
      groupsCreated: 0,
      groupsTouched: 1,
      existingHistoryItemsScanned: 0,
      existingEntriesScanned: 0,
      existingRowViewsRebuilt: 0,
      existingKeysCopied: 0,
      prefixComparisons: 0,
      rowEntriesCreated: 2,
    })
    expect(sess.cumulative.fallbackBatches).toBe(0)
    expect(history.histHasKey(firstRowEntry.key)).toBe(true)
    history.dispose()
  })

  it('cursor 重复项：去重跳过不改旧 key/ordinal；duplicatesSkipped；不重建旧 entry', async () => {
    const calls: PageRequest[] = []
    const initial = [hist(1, 0), hist(2, 1), hist(3, 2), hist(4, 3)]
    const next = [hist(3, 2), hist(4, 3), hist(5, 4), hist(6, 5)]
    const history = setup({
      fetchCursor: async (p) => {
        calls.push(p)
        return calls.length === 1 ? page(initial, 'c1', true, 6) : page(next, null, false, 6)
      },
    })
    await history.loadHist()
    const firstRowEntry = history.histEntries.value.find((e) => e.type === 'row')!
    const keysBefore = history.hist.value.map((x) => x.id)
    await history.loadMoreHist()
    expect(history.hist.value.map((x) => x.id)).toEqual([1, 2, 3, 4, 5, 6])
    expect(keysBefore).toEqual([1, 2, 3, 4])
    expect(history.histRowCount.value).toBe(6)
    expect(history.histEntries.value.find((e) => e.type === 'row')).toBe(firstRowEntry)
    const rows = history.histEntries.value.filter((e) => e.type === 'row').map((e) => (e as any).row)
    expect(rows.map((r) => [r.index, r.ordinal])).toEqual([[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6]])
    const d = history.histSessionDiagnostics.value.lastAppend!
    expect(d.duplicatesSkipped).toBe(2)
    expect(d.incomingItemsProcessed).toBe(4)
    expect(d.incomingRowsAdded).toBe(2)
    expect(d.existingHistoryItemsScanned).toBe(0)
    expect(d.existingEntriesScanned).toBe(0)
    expect(d.existingRowViewsRebuilt).toBe(0)
    expect(d.existingKeysCopied).toBe(0)
    expect(d.prefixComparisons).toBe(0)
    history.dispose()
  })

  it('乱序页 → session 安全 fallback：合并 sort 后无重复/顺序正确；fallback 诊断非零；已加载 cursor 状态保留', async () => {
    const calls: PageRequest[] = []
    const initial = [hist(1, 0), hist(2, 1), hist(3, 2), hist(4, 3)]
    // 新页：先 older(5=10:53)，再 99=10:54（比页内前一项新、但仍旧于初始尾部 10:56）→ incoming-out-of-order
    const badPage = [hist(5, 6), hist(99, 5, { id: 99, name: '任务 99 · 逆序页' }), hist(98, 4, { id: 98, name: '任务 98 · 逆序页' })]
    const history = setup({
      fetchCursor: async (p) => {
        calls.push(p)
        return calls.length === 1 ? page(initial, 'c1', true, 9) : page(badPage, 'c2', true, 9)
      },
    })
    await history.loadHist()
    const oldRow = history.histEntries.value.find((e) => e.type === 'row')!
    await history.loadMoreHist()
    expect(history.histEntriesTransition.value?.kind).toBe('fallback')
    expect(history.hist.value.map((x) => x.id)).toEqual([1, 2, 3, 4, 98, 99, 5])
    expect(history.histRowCount.value).toBe(7)
    expect(new Set(history.hist.value.map((x) => x.id)).size).toBe(7)
    expect(history.histPages.value).toBe(2)
    expect(history.histNextCursor.value).toBe('c2')
    expect(history.histCursorHasMore.value).toBe(true)
    const d = history.histSessionDiagnostics.value
    expect(d.fallbackCount).toBe(1)
    expect(d.fallbacks[0].reason).toBe('incoming-out-of-order')
    expect(d.lastAppend?.kind).toBe('fallback')
    expect(d.lastAppend?.existingHistoryItemsScanned).toBe(4)
    expect(d.lastAppend?.existingEntriesScanned).toBe(5)
    expect(d.lastAppend?.existingKeysCopied).toBe(4)
    // 全量重建后旧 row wrapper 不再是同一对象（fallback 的真实成本已记录），但按 sort 后顺序正确
    expect(history.histEntries.value.find((e) => e.type === 'row')).not.toBe(oldRow)
    expect(history.histEntries.value.filter((e) => e.type === 'row').map((e) => (e as any).row.index)).toEqual([0, 1, 2, 3, 4, 5, 6])
    history.dispose()
  })

  it('expanded 在 loadMore 保留；新查询 reset 后失效 expanded/active 校验与旧 key 清理；revision/transition 正确', async () => {
    const calls: PageRequest[] = []
    const firstPage = [hist(1, 0), hist(2, 1), hist(3, 2), hist(4, 3)]
    const morePage = [hist(5, 4), hist(6, 5)]
    const resetPage = [hist(7, 0, { name: '任务 7 · ACDOCA' }), hist(8, 1, { name: '任务 8 · ACDOCA' })]
    const history = setup({
      fetchCursor: async (p) => {
        calls.push(p)
        if (calls.length === 1) return page(firstPage, 'c1', true, 6)
        if (calls.length === 2) return page(morePage, null, false, 6)
        return page(resetPage, null, false, 2)
      },
    })
    await history.loadHist()
    const key = history.histEntries.value.find((e) => e.type === 'row')!.key
    history.setHistExpandedKey(key)
    expect(history.histExpandedKey.value).toBe(key)
    expect(history.histEntriesTransition.value?.kind).toBe('expand')
    expect(history.histEntries.value.some((e) => e.type === 'expanded' && e.row.key === key)).toBe(true)
    const revExpand = history.histEntriesRevision.value
    // load more：expanded 保留；新 rows 追加在末尾；entries 稳定数组
    const entriesRef = history.histEntries.value
    await history.loadMoreHist()
    expect(history.histEntriesTransition.value?.kind).toBe('append')
    expect(history.histEntriesRevision.value).toBeGreaterThan(revExpand)
    expect(history.histEntries.value).toBe(entriesRef)
    expect(history.histEntries.value.some((e) => e.type === 'expanded' && e.row.key === key)).toBe(true)
    expect(history.histRowCount.value).toBe(6)
    const pos = history.histEntries.value.findIndex((e) => e.key === key)
    expect(history.histEntries.value[pos + 1].type).toBe('expanded')
    // 新查询：ACDOCA reset → 旧 key 清除、expanded 失效自动清
    vi.useFakeTimers()
    history.keyword.value = 'ACDOCA'
    await vi.advanceTimersByTimeAsync(240)
    await vi.waitFor(() => expect(history.hist.value.map((x) => x.id)).toEqual([7, 8]))
    await vi.advanceTimersByTimeAsync(0)
    expect(history.histEntriesTransition.value?.kind).toBe('reset')
    expect(history.histExpandedKey.value).toBeNull()
    expect(history.histHasKey(key)).toBe(false)
    const newKey = history.histEntries.value.find((e) => e.type === 'row')!.key
    expect(history.histHasKey(newKey)).toBe(true)
    expect(history.histEntries.value.some((e) => e.type === 'expanded')).toBe(false)
    expect(history.histRowCount.value).toBe(2)
    expect(history.histEntries.value.filter((e) => e.type === 'row')).toHaveLength(2)
    expect((history.histEntries.value.find((e) => e.type === 'row') as any).row.ariaLabel).toContain('第 1/2 条')
    vi.useRealTimers()
    history.dispose()
  })
})
