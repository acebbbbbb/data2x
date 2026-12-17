import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick, reactive, ref } from 'vue'
import { ApiHttpError, type ChainOut, type Connection, type Job, type JobTable } from '../../api'
import { DEFAULT_FILTERS, PAGE_SIZES } from '../../lib/jobsList'
import type {
  JobsGroupServerEntry,
  JobsGroupsPage,
  JobsGroupsRequestParams,
} from '../../lib/jobsGroupsCursor'
import {
  useJobsListModel,
  type JobsGroupsFetcher,
  type JobsListRoute,
} from '../useJobsListModel'

function mkTable(loadMode: JobTable['load_mode'] = 'full'): JobTable {
  return {
    source_schema: 'SAPDATA',
    source_table: 'T',
    target_table: 'T',
    columns: [],
    all_columns: true,
    load_mode: loadMode,
    slice_days: 0,
  }
}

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
    created_at: '',
    ...extra,
  }
}

function mkConn(id: number, name: string, kind: Connection['kind'] = 'hana'): Connection {
  return { id, name, kind, host: 'h', port: 1, username: 'u', created_at: '' }
}

function mkChain(id: number, targetJobId: number, extra: Partial<ChainOut> = {}): ChainOut {
  return {
    id,
    name: `chain-${id}`,
    source_conn_id: 1,
    queue_sql: 'select 1',
    target_job_id: targetJobId,
    param_name: 'doc',
    max_docs: 10,
    batch_size: 1,
    overlap_secs: 0,
    lookback_secs: 0,
    enabled: true,
    interval_secs: 60,
    created_at: '',
    ...extra,
  }
}

function group(id: number, kidIds: number[], extra: Partial<Job> = {}): JobsGroupServerEntry {
  return {
    kind: 'group',
    job: mkJob(id, `group-${id}`, extra),
    kids: kidIds.map((k) => mkJob(k, `kid-${k}`, { parent_id: id })),
  }
}

function loose(id: number, extra: Partial<Job> = {}): JobsGroupServerEntry {
  return { kind: 'job', job: mkJob(id, `loose-${id}`, extra) }
}

interface PageOpts {
  hasMore?: boolean
  next?: string | null
  total?: number
  matched?: number
  groups?: number
  looseCount?: number
  stats?: Partial<JobsGroupsPage['stats']>
}

function makePage(items: JobsGroupServerEntry[], opts: PageOpts = {}): JobsGroupsPage {
  const itemGroups = items.filter((e) => e.kind === 'group').length
  const itemLoose = items.length - itemGroups
  const total = opts.total ?? items.length
  const matched =
    opts.matched ?? items.reduce((n, e) => n + (e.kind === 'group' ? e.kids.length : 1), 0)
  return {
    items,
    limit: 50,
    has_more: opts.hasMore ?? false,
    next_cursor: opts.hasMore ? (opts.next ?? 'next-1') : null,
    total,
    matched_tasks: matched,
    counts: {
      groups: opts.groups ?? itemGroups,
      loose: opts.looseCount ?? itemLoose,
      entries: total,
    },
    stats: { tasks: 2000, enabled: 1500, failed: 3, running: 1, ...(opts.stats ?? {}) },
  }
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

async function flush(ms = 5): Promise<void> {
  await nextTick()
  await new Promise((r) => setTimeout(r, ms))
  await nextTick()
}

async function until(pred: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('等待条件超时（until）')
}

type FetchImpl = (
  params: JobsGroupsRequestParams,
  init: { signal?: AbortSignal },
) => Promise<JobsGroupsPage>

const cleanups: (() => void)[] = []

function makeHarness(
  initialQuery: Record<string, string> = {},
  opts: {
    fetchPage?: FetchImpl
    chains?: ChainOut[]
    conns?: Connection[]
    debounceMs?: number
    routeName?: string
  } = {},
) {
  const route = reactive<JobsListRoute>({ name: opts.routeName ?? 'jobs', query: { ...initialQuery } })
  const calls: { path: string; query: Record<string, string> }[] = []
  const replace = vi.fn(async (to: { path: string; query: Record<string, string> }): Promise<unknown> => {
    calls.push({ path: to.path, query: { ...to.query } })
    route.query = { ...to.query }
    return undefined
  })
  const chains = ref<ChainOut[]>(opts.chains ?? [])
  const conns = ref<Connection[]>(opts.conns ?? [])
  const scroll = { scrollIntoView: vi.fn() }
  const scrollTarget = ref<HTMLElement | null>(scroll as unknown as HTMLElement)
  const fetchCalls: JobsGroupsRequestParams[] = []
  const signals: (AbortSignal | undefined)[] = []
  const inner: FetchImpl = opts.fetchPage ?? (async () => makePage([]))
  const fetchPage: JobsGroupsFetcher = async (params, init) => {
    fetchCalls.push({ ...params })
    signals.push(init.signal)
    return inner(params, init)
  }
  const model = useJobsListModel({
    route,
    router: { replace },
    chains,
    conns,
    scrollTarget,
    searchDebounceMs: opts.debounceMs ?? 240,
    fetchPage,
  })
  cleanups.push(model.dispose)
  return { route, replace, calls, chains, conns, scroll, model, fetchCalls, signals }
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Jobs cursor 模型 — 首屏只请求第一页 / 组不拆散', () => {
  it('首屏只发 1 个 /api/jobs/groups cursor 请求，entries 保持父任务+kids 完整组，stats/total/matched 用服务端值', async () => {
    const page1 = makePage([group(100, [101, 102]), loose(5)], {
      hasMore: true,
      next: 'opaque-2',
      total: 4,
      matched: 5,
      groups: 1,
      looseCount: 3,
      stats: { tasks: 5, enabled: 4, failed: 1, running: 1 },
    })
    const h = makeHarness({}, { fetchPage: async () => page1 })
    await h.model.reload()

    expect(h.fetchCalls).toHaveLength(1)
    expect(h.fetchCalls[0]).toEqual({ limit: 50, sort: 'default', status: 'all', mode: 'all' })
    expect('cursor' in h.fetchCalls[0]).toBe(false)
    expect('order' in h.fetchCalls[0]).toBe(false)
    expect(h.model.filters).toMatchObject({ ...DEFAULT_FILTERS })
    expect(h.model.loading.value).toBe(false)
    expect(h.model.loadedPages.value).toBe(1)
    expect(h.model.hasMore.value).toBe(true)
    expect(h.model.nextCursor.value).toBe('opaque-2')
    expect(h.model.total.value).toBe(4)
    expect(h.model.matchedTasks.value).toBe(5)
    expect(h.model.counts.value).toEqual({ groups: 1, loose: 3, entries: 4 })
    expect(h.model.stats.value).toEqual({ tasks: 5, enabled: 4, failed: 1, running: 1 })
    // 父任务 + 两个 kids 在同一 entry，不拆散不重复
    expect(h.model.entries.value).toHaveLength(2)
    expect(h.model.entries.value[0]).toMatchObject({ kind: 'group', group: { job: { id: 100 } } })
    expect(
      h.model.entries.value[0].kind === 'group' && h.model.entries.value[0].group.kids.map((k) => k.id),
    ).toEqual([101, 102])
    expect(h.model.jobs.value.map((j) => j.id)).toEqual([100, 101, 102, 5])
    expect(h.route.query).toEqual({})
    expect(h.calls).toHaveLength(0)
  })

  it('加载更多带 next_cursor（opaque 原样）追加去重、保持顺序，page+1 写 URL；末页后不再发请求', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (!p.cursor) {
            return makePage([group(100, [101, 102]), loose(5)], {
              hasMore: true,
              next: 'opaque-c2',
              total: 4,
              matched: 5,
              groups: 1,
              looseCount: 3,
            })
          }
          return makePage([group(100, [101, 102]), loose(4), loose(6)], {
            total: 4,
            matched: 5,
            groups: 1,
            looseCount: 3,
          })
        },
      },
    )
    await h.model.reload()
    await h.model.loadMore()
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls[1]).toEqual({
      limit: 50,
      sort: 'default',
      status: 'all',
      mode: 'all',
      cursor: 'opaque-c2',
    })
    // 重复的 group 100 被 entry key 去重；新 loose 按服务端顺序追加
    expect(h.model.entries.value.map((e) => (e.kind === 'group' ? `g${e.group.job.id}` : `j${e.job.id}`))).toEqual([
      'g100', 'j5', 'j4', 'j6',
    ])
    expect(h.model.jobs.value.map((j) => j.id)).toEqual([100, 101, 102, 5, 4, 6])
    expect(h.model.loadedPages.value).toBe(2)
    expect(h.model.filters.page).toBe(2)
    expect(h.route.query).toEqual({ page: '2' })
    expect(h.model.hasMore.value).toBe(false)
    expect(h.model.nextCursor.value).toBeNull()
    expect(h.model.loadingMore.value).toBe(false)

    await h.model.loadMore()
    expect(h.fetchCalls).toHaveLength(2)
  })

  it('重复点击加载更多：并发只发 1 个请求，不重复追加；加载中按钮状态 loadingMore', async () => {
    const d2 = deferred<JobsGroupsPage>()
    let n = 0
    const h = makeHarness(
      {},
      {
        fetchPage: async () => {
          n += 1
          if (n === 1) {
            return makePage([loose(1), loose(2)], {
              hasMore: true,
              next: 'c2',
              total: 4,
              groups: 0,
              looseCount: 4,
            })
          }
          return d2.promise
        },
      },
    )
    await h.model.reload()
    const p1 = h.model.loadMore()
    const p2 = h.model.loadMore()
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.model.loadingMore.value).toBe(true)
    d2.resolve(makePage([loose(2), loose(3), loose(4)], { total: 4, groups: 0, looseCount: 4 }))
    await Promise.all([p1, p2])
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([1, 2, 3, 4])
    expect(h.model.loadingMore.value).toBe(false)
  })

  it('防呆：has_more=true 但 next_cursor 未前进 → 不无限请求，保留列表并提示', async () => {
    let n = 0
    const h = makeHarness(
      {},
      {
        fetchPage: async () => {
          n += 1
          if (n === 1) return makePage([loose(1)], { hasMore: true, next: 'stuck', total: 2, groups: 0, looseCount: 2 })
          return makePage([loose(2)], { hasMore: true, next: 'stuck', total: 2, groups: 0, looseCount: 2 })
        },
      },
    )
    await h.model.reload()
    await h.model.loadMore()
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.model.moreErr.value).toContain('游标没有前进')
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([1])
    expect(h.model.hasMore.value).toBe(true)
    expect(h.model.loadingMore.value).toBe(false)
  })
})

describe('Jobs cursor 模型 — 筛选/排序/size 重置 cursor、防抖与竞态', () => {
  it('status/sort/size 变化：重置 page=1、清空 cursor 只请求第一页；旧列表先清空；状态/排序/URL 同步', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (p.limit === 25) {
            return makePage([loose(31)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
          }
          if (p.sort === 'name') {
            return makePage([loose(21)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
          }
          if (p.status === 'failed') {
            return makePage([loose(11, { name: 'failed-11' })], { total: 1, matched: 1, groups: 0, looseCount: 1 })
          }
          if (!p.cursor) {
            return makePage([loose(1), loose(2)], { hasMore: true, next: 'c1', total: 2, matched: 2, groups: 0, looseCount: 2 })
          }
          return makePage([loose(3)], { total: 2, matched: 2, groups: 0, looseCount: 2 })
        },
      },
    )
    await h.model.reload()
    await h.model.loadMore()
    expect(h.model.loadedPages.value).toBe(2)
    expect(h.model.entries.value).toHaveLength(3)

    h.model.filters.status = 'failed'
    await until(() => h.fetchCalls.length === 3)
    await flush()
    let last = h.fetchCalls[h.fetchCalls.length - 1]
    expect(last).toMatchObject({ status: 'failed', limit: 50, sort: 'default', mode: 'all' })
    expect('cursor' in last).toBe(false)
    expect(h.model.loadedPages.value).toBe(1)
    expect(h.model.filters.page).toBe(1)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([11])
    expect(h.route.query).toEqual({ status: 'failed' })

    h.model.filters.sort = 'name'
    await until(() => h.fetchCalls.length === 4)
    await flush()
    last = h.fetchCalls[h.fetchCalls.length - 1]
    expect(last.sort).toBe('name')
    expect(last.status).toBe('failed')
    expect('cursor' in last).toBe(false)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([21])
    expect(h.route.query).toEqual({ status: 'failed', sort: 'name' })

    h.model.filters.size = 25
    await until(() => h.fetchCalls.length === 5)
    await flush()
    last = h.fetchCalls[h.fetchCalls.length - 1]
    expect(last.limit).toBe(25)
    expect('cursor' in last).toBe(false)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([31])
    expect(h.route.query).toEqual({ status: 'failed', sort: 'name', size: '25' })
    expect(h.model.loading.value).toBe(false)
  })

  it('筛选变化清空旧列表进入 loading，期间不展示旧筛选结果', async () => {
    const d = deferred<JobsGroupsPage>()
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (p.status === 'disabled') return d.promise
          return makePage([loose(1)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
        },
      },
    )
    await h.model.reload()
    expect(h.model.entries.value).toHaveLength(1)
    h.model.filters.status = 'disabled'
    await flush(10)
    expect(h.model.loading.value).toBe(true)
    expect(h.model.entries.value).toEqual([])
    expect(h.model.jobs.value).toEqual([])
    d.resolve(makePage([loose(2, { enabled: false })], { total: 1, matched: 1, groups: 0, looseCount: 1 }))
    await flush(10)
    expect(h.model.loading.value).toBe(false)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([2])
  })

  it('关键词 240ms 防抖：连续输入只请求最后一次；page 重置 1、带 keyword 无 cursor；输入中不请求', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) =>
          makePage([loose(p.keyword === 'acdoca' ? 2 : 1)], {
            total: 1,
            matched: 1,
            groups: 0,
            looseCount: 1,
          }),
      },
    )
    await h.model.reload()
    vi.useFakeTimers()
    h.model.qInput.value = 'a'
    await nextTick()
    vi.advanceTimersByTime(100)
    h.model.qInput.value = 'ac'
    await nextTick()
    vi.advanceTimersByTime(100)
    h.model.qInput.value = '  acdoca  '
    await nextTick()
    vi.advanceTimersByTime(239)
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.model.filters.q).toBe('')

    await vi.advanceTimersByTimeAsync(1)
    await nextTick()
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls[1]).toMatchObject({ keyword: 'acdoca', limit: 50, sort: 'default', status: 'all', mode: 'all' })
    expect('cursor' in h.fetchCalls[1]).toBe(false)
    expect(h.model.filters.q).toBe('acdoca')
    expect(h.model.filters.page).toBe(1)
    expect(h.route.query).toEqual({ q: 'acdoca' })
    await vi.advanceTimersByTimeAsync(500)
    expect(h.fetchCalls).toHaveLength(2)
  })

  it('关键词快速切换竞态：旧请求被 abort，晚到的旧响应不覆盖新查询结果', async () => {
    const dOld = deferred<JobsGroupsPage>()
    const dNew = deferred<JobsGroupsPage>()
    let n = 0
    const h = makeHarness(
      {},
      {
        debounceMs: 0,
        fetchPage: async () => {
          n += 1
          if (n === 1) {
            return makePage([loose(1)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
          }
          if (n === 2) return dOld.promise
          return dNew.promise
        },
      },
    )
    await h.model.reload()
    h.model.qInput.value = 'old'
    await until(() => h.fetchCalls.length === 2)
    h.model.qInput.value = 'new'
    await until(() => h.fetchCalls.length === 3)
    expect(h.signals[1]?.aborted).toBe(true)
    expect(h.fetchCalls[2].keyword).toBe('new')

    dNew.resolve(makePage([loose(22, { name: 'new-result' })], { total: 1, matched: 1, groups: 0, looseCount: 1 }))
    await until(() => h.model.entries.value.some((e) => e.kind === 'job' && e.job.id === 22))
    dOld.resolve(makePage([loose(21, { name: 'old-result' })], { total: 1, matched: 1, groups: 0, looseCount: 1 }))
    await flush(20)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.name : ''))).toEqual(['new-result'])
    expect(h.model.filters.q).toBe('new')
    expect(h.model.loading.value).toBe(false)
  })

  it('commitSearch 立即提交并重置 page；clearSearch 清空关键词并回第 1 页；resetFilters 保留 size', async () => {
    const h = makeHarness(
      { q: 'x', status: 'failed', sort: 'name', size: '24' },
      {
        fetchPage: async (p) => {
          if (p.keyword === 'Task 1') return makePage([loose(1)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
          return makePage([loose(2)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
        },
      },
    )
    await h.model.reload()
    h.model.qInput.value = '  Task 1  '
    h.model.commitSearch()
    await until(() => h.fetchCalls.length === 2)
    expect(h.model.filters).toMatchObject({ q: 'Task 1', status: 'failed', sort: 'name', size: 24, page: 1 })
    expect(h.route.query).toEqual({ q: 'Task 1', status: 'failed', sort: 'name', size: '24' })
    expect(h.fetchCalls[1]).toMatchObject({ keyword: 'Task 1', status: 'failed', sort: 'name', limit: 24 })
    expect('cursor' in h.fetchCalls[1]).toBe(false)

    h.model.clearSearch()
    await until(() => h.fetchCalls.length === 3)
    expect(h.model.filters.q).toBe('')
    expect(h.model.qInput.value).toBe('')
    expect(h.route.query).toEqual({ status: 'failed', sort: 'name', size: '24' })
    expect(h.fetchCalls[2]).not.toHaveProperty('keyword')

    h.model.resetFilters()
    await until(() => h.fetchCalls.length === 4)
    expect(h.model.filters).toEqual({
      q: '',
      status: 'all',
      source: 'all',
      mode: 'all',
      sort: 'default',
      page: 1,
      size: 24,
    })
    expect(h.route.query).toEqual({ size: '24' })
    expect(h.fetchCalls[3]).toEqual({ limit: 24, sort: 'default', status: 'all', mode: 'all' })
    expect(h.model.dirty.value).toBe(false)
  })
})

describe('Jobs cursor 模型 — 失败保留旧数据 / 重试 / 权限错误', () => {
  it('首次 403：不显示任何任务、错误可重试；重试成功恢复', async () => {
    let n = 0
    const h = makeHarness(
      {},
      {
        fetchPage: async () => {
          n += 1
          if (n === 1) throw new ApiHttpError(403, '没有权限查看任务列表', 'forbidden')
          return makePage([loose(1)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
        },
      },
    )
    await h.model.reload()
    expect(h.model.loadErr.value).toContain('没有权限')
    expect(h.model.loadedPages.value).toBe(0)
    expect(h.model.entries.value).toEqual([])
    expect(h.model.jobs.value).toEqual([])
    expect(h.model.loading.value).toBe(false)

    await h.model.reload({ keepEntries: true })
    expect(h.model.loadErr.value).toBe('')
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([1])
  })

  it('已加载后筛选请求 403：清空旧列表并显示错误，不把旧数据当新筛选结果泄露', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (p.status === 'disabled') throw new ApiHttpError(403, '没有权限查看该筛选', 'forbidden')
          return makePage([loose(1), loose(2)], { total: 2, matched: 2, groups: 0, looseCount: 2 })
        },
      },
    )
    await h.model.reload()
    expect(h.model.entries.value).toHaveLength(2)
    h.model.filters.status = 'disabled'
    await until(() => h.model.loadErr.value !== '')
    expect(h.model.loadErr.value).toContain('没有权限')
    expect(h.model.entries.value).toEqual([])
    expect(h.model.jobs.value).toEqual([])
    expect(h.model.loading.value).toBe(false)
  })

  it('加载更多失败：保留已加载列表/页码/游标，显示 moreErr；重试复用同一 cursor 并成功追加', async () => {
    let moreCalls = 0
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (!p.cursor) {
            return makePage([group(100, [101, 102]), loose(5)], {
              hasMore: true,
              next: 'c2',
              total: 4,
              matched: 5,
              groups: 1,
              looseCount: 3,
            })
          }
          moreCalls += 1
          if (moreCalls === 1) throw new Error('network down')
          return makePage([loose(4)], { total: 4, matched: 5, groups: 1, looseCount: 3 })
        },
      },
    )
    await h.model.reload()
    await h.model.loadMore()
    expect(h.model.entries.value.map((e) => (e.kind === 'group' ? `g${e.group.job.id}` : `j${e.job.id}`))).toEqual(['g100', 'j5'])
    expect(h.model.moreErr.value).toContain('network down')
    expect(h.model.loadedPages.value).toBe(1)
    expect(h.model.filters.page).toBe(1)
    expect(h.model.hasMore.value).toBe(true)
    expect(h.model.nextCursor.value).toBe('c2')
    expect(h.model.loadingMore.value).toBe(false)
    expect(h.model.loading.value).toBe(false)

    await h.model.retryMore()
    expect(h.fetchCalls).toHaveLength(3)
    expect(h.fetchCalls[2].cursor).toBe('c2')
    expect(h.model.moreErr.value).toBe('')
    expect(h.model.entries.value.map((e) => (e.kind === 'group' ? `g${e.group.job.id}` : `j${e.job.id}`))).toEqual(['g100', 'j5', 'j4'])
    expect(h.model.loadedPages.value).toBe(2)
    expect(h.model.filters.page).toBe(2)
    expect(h.model.hasMore.value).toBe(false)
    expect(h.route.query).toEqual({ page: '2' })
  })

  it('refresh/操作后 reload({keepEntries:true})：清空分页缓存并替换第一页（不 append）；失败保留旧数据', async () => {
    const d = deferred<JobsGroupsPage>()
    let phase: 'initial' | 'pending' | 'ok' | 'fail' = 'initial'
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (phase === 'initial') {
            if (!p.cursor) {
              return makePage([loose(1), loose(2)], {
                hasMore: true,
                next: 'c2',
                total: 3,
                matched: 3,
                groups: 0,
                looseCount: 3,
              })
            }
            return makePage([loose(3)], { total: 3, matched: 3, groups: 0, looseCount: 3 })
          }
          if (phase === 'pending') return d.promise
          if (phase === 'fail') throw new Error('refresh boom')
          return makePage([loose(9, { name: 'new-first' })], {
            total: 1,
            matched: 1,
            groups: 0,
            looseCount: 1,
            stats: { tasks: 1, enabled: 1, failed: 0, running: 0 },
          })
        },
      },
    )
    await h.model.reload()
    await h.model.loadMore()
    expect(h.model.entries.value).toHaveLength(3)
    expect(h.model.filters.page).toBe(2)
    expect(h.route.query).toEqual({ page: '2' })

    // 模拟保存/删除后：保留旧数据直到成功，但成功后只替换为第一页（不 append、page 回 1）
    phase = 'pending'
    const pending = h.model.reload({ keepEntries: true, targetPage: 1 })
    await flush(10)
    expect(h.model.loading.value).toBe(true)
    expect(h.model.entries.value).toHaveLength(3)
    d.resolve(
      makePage([loose(9, { name: 'new-first' })], {
        total: 1,
        matched: 1,
        groups: 0,
        looseCount: 1,
        stats: { tasks: 1, enabled: 1, failed: 0, running: 0 },
      }),
    )
    await pending
    expect(h.model.loading.value).toBe(false)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.name : ''))).toEqual(['new-first'])
    expect(h.model.loadedPages.value).toBe(1)
    expect(h.model.filters.page).toBe(1)
    expect(h.route.query).toEqual({})
    expect(h.model.hasMore.value).toBe(false)
    expect(h.model.stats.value.tasks).toBe(1)

    // 刷新失败：保留已有列表与元数据，显示 loadErr；不清空、不 append 错误页
    phase = 'fail'
    await h.model.reload({ keepEntries: true, targetPage: 1 })
    expect(h.model.loadErr.value).toContain('refresh boom')
    expect(h.model.loading.value).toBe(false)
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.name : ''))).toEqual(['new-first'])
    expect(h.model.loadedPages.value).toBe(1)
    expect(h.model.hasMore.value).toBe(false)
  })

  it('删除当前页最后一项（库变空）：操作后 reload 重置 page=1、清空 entries、total=0、URL 无 page，不留下空页码', async () => {
    let deleted = false
    const h = makeHarness(
      { page: '2' },
      {
        fetchPage: async (p) => {
          if (deleted) return makePage([], { total: 0, matched: 0, groups: 0, looseCount: 0 })
          if (!p.cursor) {
            return makePage([loose(1)], { hasMore: true, next: 'c2', total: 2, matched: 2, groups: 0, looseCount: 2 })
          }
          return makePage([loose(2)], { total: 2, matched: 2, groups: 0, looseCount: 2 })
        },
      },
    )
    await h.model.reload({ targetPage: 2 })
    expect(h.model.loadedPages.value).toBe(2)
    expect(h.model.filters.page).toBe(2)
    expect(h.model.entries.value).toHaveLength(2)

    deleted = true
    await h.model.reload({ keepEntries: true, targetPage: 1 })
    expect(h.model.entries.value).toEqual([])
    expect(h.model.jobs.value).toEqual([])
    expect(h.model.total.value).toBe(0)
    expect(h.model.matchedTasks.value).toBe(0)
    expect(h.model.loadedPages.value).toBe(1)
    expect(h.model.filters.page).toBe(1)
    expect(h.route.query).toEqual({})
    expect(h.model.hasMore.value).toBe(false)
    expect(h.model.loading.value).toBe(false)
    expect(h.model.dirty.value).toBe(false)
    expect(h.model.loadErr.value).toBe('')
  })
})

describe('Jobs cursor 模型 — URL 刷新重放 / 前进后退 / source / chains', () => {
  it('刷新带 page=2&size=25&q/sort/status：按顺序重放 cursor 链（第 1 页无 cursor → 第 2 页带上一页 cursor）', async () => {
    const h = makeHarness(
      { page: '2', size: '25', q: 'ACDOCA', sort: 'name', status: 'failed' },
      {
        fetchPage: async (p) => {
          if (!p.cursor) {
            return makePage([loose(1)], {
              hasMore: true,
              next: 'chain-step-2',
              total: 2,
              matched: 2,
              groups: 0,
              looseCount: 2,
            })
          }
          return makePage([loose(2)], { total: 2, matched: 2, groups: 0, looseCount: 2 })
        },
      },
    )
    expect(h.model.filters).toMatchObject({
      q: 'ACDOCA',
      status: 'failed',
      sort: 'name',
      page: 2,
      size: 25,
    })
    await h.model.reload({ targetPage: h.model.filters.page })
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls[0]).toEqual({
      limit: 25,
      sort: 'name',
      status: 'failed',
      mode: 'all',
      keyword: 'ACDOCA',
    })
    expect(h.fetchCalls[1]).toEqual({
      limit: 25,
      sort: 'name',
      status: 'failed',
      mode: 'all',
      keyword: 'ACDOCA',
      cursor: 'chain-step-2',
    })
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([1, 2])
    expect(h.model.loadedPages.value).toBe(2)
    expect(h.model.filters.page).toBe(2)
    expect(h.route.query).toEqual({ page: '2', size: '25', q: 'ACDOCA', sort: 'name', status: 'failed' })
    expect(h.calls).toHaveLength(0)
  })

  it('浏览器前进/后退：route.query 变化回填 filters/qInput 并重放目标页；回到无 query 恢复默认', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (p.status === 'disabled') {
            if (!p.cursor) {
              return makePage([loose(20)], {
                hasMore: true,
                next: 'dis-2',
                total: 2,
                matched: 2,
                groups: 0,
                looseCount: 2,
              })
            }
            return makePage([loose(21)], { total: 2, matched: 2, groups: 0, looseCount: 2 })
          }
          return makePage([loose(1)], { total: 1, matched: 1, groups: 0, looseCount: 1 })
        },
      },
    )
    await h.model.reload()
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([1])

    // 模拟浏览器前进/后退到带 status/q/page 的 URL
    h.route.query = { status: 'disabled', q: 'fresh', page: '2' }
    await until(() => h.model.loadedPages.value === 2 && h.model.filters.status === 'disabled')
    expect(h.model.filters).toMatchObject({ q: 'fresh', status: 'disabled', page: 2, size: 50 })
    expect(h.model.qInput.value).toBe('fresh')
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([20, 21])
    const disabledCalls = h.fetchCalls.filter((p) => p.status === 'disabled')
    expect(disabledCalls[0]).toMatchObject({ keyword: 'fresh', status: 'disabled', limit: 50 })
    expect('cursor' in disabledCalls[0]).toBe(false)
    expect(disabledCalls[1].cursor).toBe('dis-2')
    expect(h.calls).toHaveLength(0)

    // 后退回 /jobs（无 query）
    h.route.query = {}
    await until(() => h.model.filters.status === 'all' && h.model.entries.value.length === 1)
    expect(h.model.filters).toMatchObject({ q: '', status: 'all', sort: 'default', page: 1, size: 50 })
    expect(h.model.qInput.value).toBe('')
    expect(h.model.entries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([1])
  })

  it('sourceOptions：conns + 已加载 jobs 来源补占位 + URL 选中 source 兜底，按名称排序', async () => {
    const h = makeHarness(
      { source: '4' },
      {
        conns: [mkConn(1, 'Beta HANA'), mkConn(2, 'Alpha Doris', 'doris')],
        fetchPage: async () =>
          makePage([loose(1, { source_conn_id: 3 })], { total: 1, matched: 1, groups: 0, looseCount: 1 }),
      },
    )
    await h.model.reload()
    const names = h.model.sourceOptions.value.map((s) => s.name)
    expect(new Set(names)).toEqual(new Set(['Alpha Doris', 'Beta HANA', '连接 #3', '连接 #4']))
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')))
    expect(h.model.sourceOptions.value.find((s) => s.id === 3)?.name).toBe('连接 #3')
    expect(h.model.sourceOptions.value.find((s) => s.id === 4)?.name).toBe('连接 #4')
  })

  it('chains 独立过滤：source/status 精确；目标未加载的 mode/q 宽松保留（不误删全部）', async () => {
    const chains = [
      mkChain(11, 100, { source_conn_id: 1 }),
      mkChain(12, 999, { source_conn_id: 2, target_job_name: 'Missing' }),
      mkChain(13, 5, { source_conn_id: 1, target_job_name: 'Alpha' }),
    ]
    const h = makeHarness(
      {},
      {
        chains,
        fetchPage: async () =>
          makePage(
            [
              {
                kind: 'group',
                job: mkJob(100, 'group-100', { tables: [mkTable('slice')] }),
                kids: [mkJob(101, 'kid-101', { parent_id: 100 })],
              },
              loose(5, { tables: [mkTable('full')] }),
            ],
            { total: 2, matched: 2, groups: 1, looseCount: 1 },
          ),
      },
    )
    await h.model.reload()
    // 无筛选：全部 chains
    expect(h.model.filteredChains.value.map((c) => c.id)).toEqual([11, 12, 13])

    h.model.filters.mode = 'slice'
    await flush(10)
    // c11 目标已加载且为 slice → 保留；c12 目标未加载 → 宽松保留；c13 目标已加载但为 full → 排除
    expect(h.model.filteredChains.value.map((c) => c.id)).toEqual([11, 12])

    h.model.filters.source = 2
    await flush(10)
    expect(h.model.filteredChains.value.map((c) => c.id)).toEqual([12])

    h.model.filters.source = 'all'
    h.model.filters.mode = 'all'
    await flush(20)
    h.model.qInput.value = 'Missing'
    h.model.commitSearch()
    await until(() => h.model.filters.q === 'Missing' && !h.model.loading.value)
    await flush(20)
    expect(h.model.filteredChains.value.map((c) => c.id)).toEqual([12])
  })

  it('dispose 后取消排队搜索防抖，不再发请求', async () => {
    vi.useFakeTimers()
    const h = makeHarness({}, { fetchPage: async () => makePage([]) })
    h.model.dispose()
    h.model.qInput.value = 'after-dispose'
    await nextTick()
    vi.advanceTimersByTime(500)
    await nextTick()
    expect(h.fetchCalls).toHaveLength(0)
  })
})

describe('Jobs cursor 模型 — R5 增量 accumulator / 虚拟行 fast path / 冲突 / 诊断', () => {
  it('首屏构建扁平虚拟行（group-header→group-child→loose-job），loadMore 走 appendFrom=旧行数、existingScanned=0、itemsProcessed=本页条数', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (!p.cursor) {
            return makePage([group(100, [101, 102]), loose(5)], {
              hasMore: true,
              next: 'c2',
              total: 4,
              matched: 5,
              groups: 1,
              looseCount: 3,
            })
          }
          return makePage([loose(6), loose(7)], { total: 4, matched: 5, groups: 1, looseCount: 3 })
        },
      },
    )
    await h.model.reload()
    expect(h.model.appendFrom.value).toBeNull()
    expect(h.model.loadedEntries.value).toBe(2)
    expect(h.model.loadedRows.value).toBe(4)
    expect(h.model.rowsRef.value).toBe(h.model.rows) // 模板用响应式 ref；与测试 getter 同数组
    expect(h.model.rows.map((r) => r.key)).toEqual(['g:100', 'k:100:101', 'k:100:102', 'j:5'])
    expect(h.model.rows.map((r) => r.kind)).toEqual(['group-header', 'group-child', 'group-child', 'loose-job'])
    expect(h.model.rows[0].kids?.map((k) => k.id)).toEqual([101, 102])
    expect(h.model.rows[2]).toMatchObject({ parentJobId: 100, isFirstChild: false, isLastChild: true })
    expect(h.model.childrenOf(100).map((k) => k.id)).toEqual([101, 102])
    expect(h.model.getJob(5)?.name).toBe('loose-5')
    const v0 = h.model.rowsVersion.value
    const d0 = h.model.getDiagnostics()
    expect(d0).toMatchObject({
      loadedPages: 1,
      entries: 2,
      rows: 4,
      entryCount: 2,
      rowCount: 4,
      hasMore: true,
      total: 4,
    })
    expect(d0.appendHistory).toHaveLength(1)
    expect(d0.lastAppend).toMatchObject({ itemsProcessed: 2, addedEntries: 2, addedRows: 4, existingScanned: 0 })
    // 兼容 computed 仍可访问（测试/旧代码用；生产模板不读）
    expect(h.model.entries.value.map((e) => (e.kind === 'group' ? `g${e.group.job.id}` : `j${e.job.id}`))).toEqual([
      'g100',
      'j5',
    ])
    expect(h.model.jobs.value.map((j) => j.id)).toEqual([100, 101, 102, 5])
    const rowArrayRef = h.model.rows

    await h.model.loadMore()
    expect(h.model.rowsVersion.value).toBe(v0 + 1)
    expect(h.model.appendFrom.value).toBe(4)
    expect(h.model.loadedEntries.value).toBe(4)
    expect(h.model.loadedRows.value).toBe(6)
    expect(h.model.rows).toBe(rowArrayRef)
    expect(h.model.rowsRef.value).toBe(rowArrayRef)
    expect(h.model.rows.map((r) => r.key)).toEqual(['g:100', 'k:100:101', 'k:100:102', 'j:5', 'j:6', 'j:7'])
    const d1 = h.model.getDiagnostics()
    expect(d1.loadedPages).toBe(2)
    expect(d1.appendHistory).toHaveLength(2)
    expect(d1.lastAppend).toMatchObject({
      seq: 2,
      itemsProcessed: 2,
      addedEntries: 2,
      addedRows: 2,
      updatedEntries: 0,
      conflicts: 0,
      existingScanned: 0,
    })
    expect(d1.appendHistory.every((s) => s.existingScanned === 0)).toBe(true)
    expect(new Set(h.model.rows.map((r) => r.key)).size).toBe(h.model.rows.length)
  })

  it('同 entry key 字段更新不丢最新：父/子/loose 替换 job 引用、不新增行；sourceOptions/sourceCounts 增量更新', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (!p.cursor) {
            return makePage([group(100, [101], { name: 'g-old', source_conn_id: 1 }), loose(5, { name: 'old-5', source_conn_id: 1 }), loose(6, { source_conn_id: 2 })], {
              hasMore: true,
              next: 'c2',
              total: 3,
              matched: 3,
              groups: 1,
              looseCount: 2,
            })
          }
          return makePage(
            [
              loose(5, { name: 'new-5', source_conn_id: 3, enabled: false }),
              {
                kind: 'group',
                job: mkJob(100, 'g-new', { source_conn_id: 2, enabled: false }),
                kids: [mkJob(101, 'kid-new', { parent_id: 100, source_conn_id: 2, enabled: false })],
              },
            ],
            { total: 3, matched: 3, groups: 1, looseCount: 2 },
          )
        },
      },
    )
    await h.model.reload()
    expect(h.model.sourceOptions.value.map((s) => s.id)).toEqual([1, 2])
    const oldLoose = h.model.getJob(5)
    const oldKid = h.model.getJob(101)
    const oldParent = h.model.getJob(100)
    const oldRows = h.model.rows.map((r) => r.key)
    const beforeVersion = h.model.rowsVersion.value

    await h.model.loadMore()
    expect(h.model.rowsVersion.value).toBe(beforeVersion + 1)
    expect(h.model.appendFrom.value).toBe(4)
    expect(h.model.rows.map((r) => r.key)).toEqual(oldRows)
    expect(h.model.loadedEntries.value).toBe(3)
    expect(h.model.loadedRows.value).toBe(4)
    expect(h.model.getJob(5)).toMatchObject({ name: 'new-5', enabled: false, source_conn_id: 3 })
    expect(h.model.getJob(5)).not.toBe(oldLoose)
    expect(h.model.getJob(101)).toMatchObject({ name: 'kid-new', enabled: false, source_conn_id: 2 })
    expect(h.model.getJob(101)).not.toBe(oldKid)
    expect(h.model.getJob(100)).toMatchObject({ name: 'g-new', source_conn_id: 2, enabled: false })
    expect(h.model.getJob(100)).not.toBe(oldParent)
    expect(h.model.rows[0].job.name).toBe('g-new')
    expect(h.model.rows[0].kids?.map((k) => k.name)).toEqual(['kid-new'])
    expect(h.model.rows[1].job.name).toBe('kid-new')
    expect(h.model.rows[2].job.name).toBe('new-5')
    expect(h.model.rows[3].job.name).toBe('loose-6')
    expect(h.model.childrenOf(100).map((k) => k.name)).toEqual(['kid-new'])
    // 旧 source 1 不再有任何 job → 不再出现在 sourceOptions；新 source 2/3 增量出现。
    expect(h.model.sourceOptions.value.map((s) => s.id)).toEqual([2, 3])
    const d = h.model.getDiagnostics()
    expect(d.lastAppend).toMatchObject({
      itemsProcessed: 2,
      addedEntries: 0,
      updatedEntries: 2,
      addedRows: 0,
      updatedRows: 3,
      conflicts: 0,
      existingScanned: 0,
    })
    expect(d.appendHistory.every((s) => s.existingScanned === 0)).toBe(true)
  })

  it('跨页冲突：loose 重复已有 kid / 新 group 复用已有 kid / 新 group 父 id 冲突 → 丢弃/跳过并诊断，不重复显示', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (!p.cursor) {
            return makePage([group(100, [101, 102]), loose(5)], {
              hasMore: true,
              next: 'c2',
              total: 4,
              matched: 5,
              groups: 2,
              looseCount: 2,
            })
          }
          return makePage([loose(101), group(200, [5, 201]), loose(7)], {
            total: 4,
            matched: 5,
            groups: 2,
            looseCount: 2,
          })
        },
      },
    )
    await h.model.reload()
    expect(h.model.rows.map((r) => r.key)).toEqual(['g:100', 'k:100:101', 'k:100:102', 'j:5'])
    await h.model.loadMore()
    expect(h.model.rows.map((r) => r.key)).toEqual([
      'g:100',
      'k:100:101',
      'k:100:102',
      'j:5',
      'g:200',
      'k:200:201',
      'j:7',
    ])
    expect(new Set(h.model.rows.map((r) => r.key)).size).toBe(7)
    expect(h.model.loadedEntries.value).toBe(4)
    expect(h.model.loadedRows.value).toBe(7)
    expect(h.model.appendFrom.value).toBe(4)
    expect(h.model.getJob(101)?.name).toBe('kid-101')
    expect(h.model.getJob(5)?.name).toBe('loose-5')
    expect(h.model.childrenOf(200).map((k) => k.id)).toEqual([201])
    const d = h.model.getDiagnostics()
    expect(d.totalConflicts).toBe(2)
    expect(d.totalDroppedKids).toBe(1)
    expect(d.totalSkippedEntries).toBe(1)
    expect(d.lastAppend).toMatchObject({
      itemsProcessed: 3,
      addedEntries: 2,
      addedRows: 3,
      skippedEntries: 1,
      conflicts: 2,
      droppedKids: 1,
      existingScanned: 0,
    })
    expect(d.conflictDetails.map((c) => c.kind).sort()).toEqual(['entry-role-conflict', 'kid-role-conflict'])
  })

  it('查询条件变化 reset：旧 accumulator 索引/rows 立即清空，新查询从空会话构建（appendHistory 重置、旧 jobById 不再可查）', async () => {
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          if (p.status === 'failed') {
            return makePage([loose(11, { name: 'failed-only' })], {
              total: 1,
              matched: 1,
              groups: 0,
              looseCount: 1,
            })
          }
          if (!p.cursor) {
            return makePage([group(100, [101]), loose(5)], {
              hasMore: true,
              next: 'c2',
              total: 3,
              matched: 3,
              groups: 1,
              looseCount: 2,
            })
          }
          return makePage([loose(6)], { total: 3, matched: 3, groups: 1, looseCount: 2 })
        },
      },
    )
    await h.model.reload()
    await h.model.loadMore()
    expect(h.model.loadedRows.value).toBe(4)
    expect(h.model.getJob(101)?.name).toBe('kid-101')
    expect(h.model.getDiagnostics().appendHistory).toHaveLength(2)

    const vBefore = h.model.rowsVersion.value
    h.model.filters.status = 'failed'
    // 筛选变化同步清空旧列表（在请求返回前）
    expect(h.model.loadedEntries.value).toBe(0)
    expect(h.model.loadedRows.value).toBe(0)
    expect(h.model.rows).toEqual([])
    expect(h.model.getJob(101)).toBeUndefined()
    expect(h.model.appendFrom.value).toBeNull()
    expect(h.model.rowsVersion.value).toBeGreaterThan(vBefore)
    await until(() => h.model.loadedEntries.value === 1 && !h.model.loading.value)
    expect(h.model.rows.map((r) => r.key)).toEqual(['j:11'])
    expect(h.model.getJob(11)?.name).toBe('failed-only')
    expect(h.model.getJob(5)).toBeUndefined()
    expect(h.model.childrenOf(100)).toEqual([])
    const d = h.model.getDiagnostics()
    expect(d.appendHistory).toHaveLength(1)
    expect(d.lastAppend?.seq).toBe(1)
    expect(d.totalConflicts).toBe(0)
    expect(d.sourceCount).toBe(1)
  })

  it('URL 刷新 page=2 重放：同一 accumulator 内按序构建两页 → appendFrom=null 全量替换、rows 连续、无重；随后 loadMore 恢复 fast path', async () => {
    const h = makeHarness(
      { page: '2' },
      {
        fetchPage: async (p) => {
          if (!p.cursor) {
            return makePage([group(100, [101])], {
              hasMore: true,
              next: 'c2',
              total: 3,
              matched: 3,
              groups: 1,
              looseCount: 2,
            })
          }
          if (p.cursor === 'c2') {
            return makePage([loose(2)], { hasMore: true, next: 'c3', total: 3, matched: 3, groups: 1, looseCount: 2 })
          }
          return makePage([loose(3)], { total: 3, matched: 3, groups: 1, looseCount: 2 })
        },
      },
    )
    await h.model.reload({ targetPage: 2 })
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.model.appendFrom.value).toBeNull()
    expect(h.model.loadedPages.value).toBe(2)
    expect(h.model.loadedEntries.value).toBe(2)
    expect(h.model.loadedRows.value).toBe(3)
    expect(h.model.rows.map((r) => r.key)).toEqual(['g:100', 'k:100:101', 'j:2'])
    const d = h.model.getDiagnostics()
    expect(d.appendHistory).toHaveLength(2)
    expect(d.appendHistory[0]).toMatchObject({ seq: 1, itemsProcessed: 1, addedRows: 2, existingScanned: 0 })
    expect(d.appendHistory[1]).toMatchObject({ seq: 2, itemsProcessed: 1, addedRows: 1, existingScanned: 0 })
    // 重放完成后 appendFrom=null（新会话全量替换），但 next_cursor 来自第 2 页 → 可继续 fast path
    expect(h.model.hasMore.value).toBe(true)
    expect(h.model.nextCursor.value).toBe('c3')
    await h.model.loadMore()
    expect(h.model.appendFrom.value).toBe(3)
    expect(h.model.loadedEntries.value).toBe(3)
    expect(h.model.loadedRows.value).toBe(4)
    expect(h.model.rows.map((r) => r.key)).toEqual(['g:100', 'k:100:101', 'j:2', 'j:3'])
    expect(h.model.filters.page).toBe(3)
    expect(h.route.query).toEqual({ page: '3' })
    expect(h.model.getDiagnostics().lastAppend).toMatchObject({
      seq: 3,
      itemsProcessed: 1,
      addedRows: 1,
      existingScanned: 0,
    })
  })

  it('50 页连续 loadMore（2500 条 loose）：每页 appendFrom 递增、itemsProcessed=50、existingScanned=0、mapWrites 恒定、appendHistory=50', async () => {
    const perPage = 50
    const totalPages = 50
    const h = makeHarness(
      {},
      {
        fetchPage: async (p) => {
          const pageNo = p.cursor ? Number(p.cursor.slice(1)) : 1
          const start = (pageNo - 1) * perPage
          const items = Array.from({ length: perPage }, (_, i) => loose(start + i + 1))
          return makePage(items, {
            hasMore: pageNo < totalPages,
            next: pageNo < totalPages ? `p${pageNo + 1}` : null,
            total: totalPages * perPage,
            matched: totalPages * perPage,
            groups: 0,
            looseCount: totalPages * perPage,
          })
        },
      },
    )
    await h.model.reload()
    const versionAfterFirst = h.model.rowsVersion.value
    for (let page = 2; page <= totalPages; page += 1) {
      await h.model.loadMore()
      const d = h.model.getDiagnostics()
      expect(d.loadedPages).toBe(page)
      expect(d.loadedEntries).toBe(page * perPage)
      expect(d.loadedRows).toBe(page * perPage)
      expect(h.model.appendFrom.value).toBe((page - 1) * perPage)
      expect(d.lastAppend).toMatchObject({
        seq: page,
        itemsProcessed: perPage,
        addedEntries: perPage,
        addedRows: perPage,
        updatedEntries: 0,
        conflicts: 0,
        existingScanned: 0,
      })
    }
    expect(h.fetchCalls).toHaveLength(totalPages)
    expect(h.model.rowsVersion.value).toBe(versionAfterFirst + totalPages - 1)
    const d = h.model.getDiagnostics()
    expect(d.appendHistory).toHaveLength(totalPages)
    expect(d.appendHistory.every((s) => s.itemsProcessed === perPage && s.existingScanned === 0)).toBe(true)
    expect(new Set(d.appendHistory.map((s) => s.mapWrites)).size).toBe(1)
    expect(d.appendHistory[0].mapWrites).toBeLessThanOrEqual(perPage * 8)
    expect(h.model.loadedEntries.value).toBe(2500)
    expect(h.model.loadedRows.value).toBe(2500)
    expect(h.model.rows[0].key).toBe('j:1')
    expect(h.model.rows[2499].key).toBe('j:2500')
    expect(new Set(h.model.rows.map((r) => r.key)).size).toBe(2500)
    expect(h.model.filters.page).toBe(50)
    expect(h.route.query).toEqual({ page: '50' })
    expect(h.model.hasMore.value).toBe(false)
    expect(h.model.nextCursor.value).toBeNull()
    // 末页后再点不请求
    await h.model.loadMore()
    expect(h.fetchCalls).toHaveLength(totalPages)
  })
})

describe('jobsList 旧兼容导出', () => {
  it('PAGE_SIZES 为 25/50/100，默认 50；旧 size=8/12/24 仍可解析', () => {
    expect([...PAGE_SIZES]).toEqual([25, 50, 100])
    expect(DEFAULT_FILTERS.size).toBe(50)
    expect(DEFAULT_FILTERS.page).toBe(1)
  })
})
