import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick, reactive, ref } from 'vue'
import type { ChainOut, Connection, Job, JobTable } from '../../api'
import { pageList } from '../../lib/jobsList'
import { useJobsListModel, type JobsListRoute } from '../useJobsListModel'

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

function rangeJobs(count: number, extra: Partial<Job> = {}): Job[] {
  return Array.from({ length: count }, (_, i) => mkJob(i + 1, `Task ${String(i + 1).padStart(2, '0')}`, extra))
}

function makeHarness(
  initialQuery: Record<string, string> = {},
  opts: {
    jobs?: Job[]
    chains?: ChainOut[]
    lastState?: Record<number, string>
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
  const jobs = ref<Job[]>(opts.jobs ?? rangeJobs(20))
  const chains = ref<ChainOut[]>(opts.chains ?? [])
  const lastState = ref<Record<number, string>>(opts.lastState ?? {})
  const conns = ref<Connection[]>(opts.conns ?? [])
  const scroll = { scrollIntoView: vi.fn() }
  const scrollTarget = ref<HTMLElement | null>(scroll as unknown as HTMLElement)
  const model = useJobsListModel({
    route,
    router: { replace },
    jobs,
    chains,
    lastState,
    conns,
    scrollTarget,
    searchDebounceMs: opts.debounceMs ?? 240,
  })
  cleanups.push(model.dispose)
  return { route, replace, calls, jobs, chains, lastState, conns, scroll, model }
}

const cleanups: (() => void)[] = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  vi.useRealTimers()
})

describe('Jobs 列表 URL query 回填', () => {
  it('从 URL 解析 q/status/source/mode/sort/page/size，并同步搜索框', async () => {
    const jobs = rangeJobs(30, { source_conn_id: 6, tables: [mkTable('slice')] })
    const lastState = Object.fromEntries(jobs.map((j) => [j.id, 'FAILED']))
    const h = makeHarness(
      { q: '  Task ', status: 'failed', source: '6', mode: 'slice', sort: 'name', page: '2', size: '24' },
      { jobs, lastState },
    )

    expect(h.model.filters).toMatchObject({
      q: 'Task',
      status: 'failed',
      source: 6,
      mode: 'slice',
      sort: 'name',
      page: 2,
      size: 24,
    })
    expect(h.model.qInput.value).toBe('Task')
    expect(h.model.dirty.value).toBe(true)
    await nextTick()
    // 30 条命中、每页 24 条 → 第 2 页有效，不应被“越界收敛”改回第 1 页。
    expect(h.model.safePage.value).toBe(2)
    expect(h.model.filters.page).toBe(2)
    expect(h.model.pageFrom.value).toBe(25)
    expect(h.model.pageTo.value).toBe(30)
    expect(h.calls).toHaveLength(0)
  })

  it('非法 query 值（状态/模式/排序/来源/页码/每页）全部回落到默认值', () => {
    const h = makeHarness({
      q: '   ',
      status: 'hacked',
      source: '0',
      mode: 'nope',
      sort: 'id',
      page: '-3',
      size: '9',
    })
    expect(h.model.filters).toEqual({
      q: '',
      status: 'all',
      source: 'all',
      mode: 'all',
      sort: 'default',
      page: 1,
      size: 8,
    })
    expect(h.model.qInput.value).toBe('')
    expect(h.model.dirty.value).toBe(false)
  })

  it('路由回填（浏览器前进/后退）更新筛选与搜索框，并取消排队中的旧搜索', async () => {
    vi.useFakeTimers()
    const h = makeHarness()
    await nextTick()

    h.model.qInput.value = 'stale-keyword'
    await nextTick()
    vi.advanceTimersByTime(100)

    // 模拟浏览器后退：URL 被换成带 status 的地址，路由 watcher 回填界面。
    h.route.query = { status: 'disabled', q: 'fresh' }
    await nextTick()
    expect(h.model.filters.status).toBe('disabled')
    expect(h.model.filters.q).toBe('fresh')
    expect(h.model.qInput.value).toBe('fresh')

    // 旧的搜索防抖本应在 240ms 后写回 stale-keyword；必须已经被取消。
    vi.advanceTimersByTime(400)
    await nextTick()
    expect(h.model.filters.q).toBe('fresh')
    expect(h.model.filters.status).toBe('disabled')
    expect(h.calls).toHaveLength(0)
  })

  it('route.name 不是 jobs 时不回填（同一组件被其他路由复用时保护）', async () => {
    const h = makeHarness({}, { routeName: 'jobs-edit' })
    h.route.query = { status: 'disabled' }
    await nextTick()
    expect(h.model.filters.status).toBe('all')
  })
})

describe('Jobs 列表筛选、搜索与 URL 同步', () => {
  it('非搜索筛选项变化：重置到第 1 页并把全部条件写入 URL', async () => {
    const h = makeHarness({ page: '2' })
    await nextTick()
    expect(h.model.filters.page).toBe(2)
    h.calls.length = 0

    h.model.filters.status = 'enabled'
    await nextTick()
    expect(h.model.filters.page).toBe(1)
    expect(h.calls.at(-1)).toEqual({ path: '/jobs', query: { status: 'enabled' } })
    expect(h.model.dirty.value).toBe(true)

    h.model.filters.mode = 'full'
    await nextTick()
    expect(h.calls.at(-1)?.query).toEqual({ status: 'enabled', mode: 'full' })
  })

  it('搜索防抖：只应用最后一次输入；命中收敛时页码重置为 1，URL 写入 q', async () => {
    vi.useFakeTimers()
    const jobs = rangeJobs(20).map((j, i) => ({ ...j, name: i === 0 ? 'ACDOCA 1' : `ACDOCA ${i + 1}` }))
    const h = makeHarness({ page: '2' }, { jobs })
    await nextTick()
    expect(h.model.filters.page).toBe(2)

    h.model.qInput.value = 'a'
    await nextTick()
    vi.advanceTimersByTime(100)
    h.model.qInput.value = 'ac'
    await nextTick()
    vi.advanceTimersByTime(100)
    h.model.qInput.value = '  acdoca  '
    await nextTick()
    vi.advanceTimersByTime(239)
    expect(h.model.filters.q).toBe('')
    expect(h.calls).toHaveLength(0)

    vi.advanceTimersByTime(1)
    await nextTick()
    expect(h.model.filters.q).toBe('acdoca')
    expect(h.model.filters.page).toBe(1)
    expect(h.calls.at(-1)?.query).toEqual({ q: 'acdoca' })
    expect(h.route.query).toEqual({ q: 'acdoca' })
    expect(h.model.jview.value.matchedTasks).toBe(20)

    vi.advanceTimersByTime(500)
    await nextTick()
    expect(h.calls.at(-1)?.query).toEqual({ q: 'acdoca' })
  })

  it('commitSearch 立即提交并取消防抖；相同 q 不重复写 URL', async () => {
    vi.useFakeTimers()
    const h = makeHarness({ page: '2' })
    await nextTick()
    h.model.qInput.value = '  Task 1  '
    await nextTick()
    h.model.commitSearch()
    await nextTick()
    expect(h.model.filters.q).toBe('Task 1')
    expect(h.model.filters.page).toBe(1)
    expect(h.model.qInput.value).toBe('  Task 1  ')
    expect(h.route.query).toEqual({ q: 'Task 1' })
    const count = h.calls.length

    h.model.commitSearch()
    await nextTick()
    expect(h.calls.length).toBe(count)
    vi.advanceTimersByTime(500)
    await nextTick()
    expect(h.calls.length).toBe(count)
  })

  it('clearSearch 清空搜索词并回到第 1 页；原本无 q 时不写 URL', async () => {
    const jobs = rangeJobs(20).map((j) => ({ ...j, name: `ACDOCA ${j.id}` }))
    const h = makeHarness({ q: 'ACDOCA', page: '2' }, { jobs })
    await nextTick()
    expect(h.model.filters.page).toBe(2)
    h.calls.length = 0
    h.model.clearSearch()
    await nextTick()
    expect(h.model.filters.q).toBe('')
    expect(h.model.qInput.value).toBe('')
    expect(h.model.filters.page).toBe(1)
    expect(h.calls.at(-1)?.query).toEqual({})
    expect(h.route.query).toEqual({})

    // 已无 q 的普通页面上清空输入不应产生额外导航
    h.calls.length = 0
    h.model.clearSearch()
    await nextTick()
    expect(h.calls).toHaveLength(0)
  })

  it('resetFilters 清空搜索/过滤/排序但保留每页条数，回到第 1 页', async () => {
    const jobs = rangeJobs(30, { tables: [mkTable('slice')] })
    const h = makeHarness(
      { q: 'Task', status: 'enabled', mode: 'slice', sort: 'name', page: '2', size: '24' },
      { jobs },
    )
    await nextTick()
    h.calls.length = 0
    h.model.resetFilters()
    await nextTick()
    expect(h.model.filters).toEqual({
      q: '',
      status: 'all',
      source: 'all',
      mode: 'all',
      sort: 'default',
      page: 1,
      size: 24,
    })
    expect(h.model.qInput.value).toBe('')
    expect(h.model.dirty.value).toBe(false)
    expect(h.calls.at(-1)?.query).toEqual({ size: '24' })
    expect(h.route.query).toEqual({ size: '24' })
  })

  it('卸载/销毁后排队中的搜索防抖不再触发', async () => {
    vi.useFakeTimers()
    const h = makeHarness()
    h.model.qInput.value = 'will-not-apply'
    await nextTick()
    h.model.dispose()
    vi.advanceTimersByTime(500)
    await nextTick()
    expect(h.model.filters.q).toBe('')
    expect(h.calls).toHaveLength(0)
  })
})

describe('Jobs 列表分页切片与边界', () => {
  it('当前页条目、范围文案与页码在翻页时保持一致', async () => {
    const h = makeHarness()
    await nextTick()
    expect(h.model.entries.value).toHaveLength(20)
    expect(h.model.totalPages.value).toBe(3)
    expect(h.model.safePage.value).toBe(1)
    expect(h.model.pageFrom.value).toBe(1)
    expect(h.model.pageTo.value).toBe(8)
    expect(h.model.pagedEntries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(h.model.pages.value).toEqual([1, 2, 3])

    h.model.goPage(2)
    await nextTick()
    expect(h.model.safePage.value).toBe(2)
    expect(h.model.pageFrom.value).toBe(9)
    expect(h.model.pageTo.value).toBe(16)
    expect(h.model.pagedEntries.value.map((e) => (e.kind === 'job' ? e.job.id : -1))).toEqual([
      9, 10, 11, 12, 13, 14, 15, 16,
    ])
    expect(h.calls.at(-1)?.query).toEqual({ page: '2' })
    expect(h.scroll.scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' })

    h.model.goPage(3)
    await nextTick()
    expect(h.model.pageFrom.value).toBe(17)
    expect(h.model.pageTo.value).toBe(20)
    expect(h.model.pagedEntries.value).toHaveLength(4)
    expect(h.route.query).toEqual({ page: '3' })

    // 越界收敛：第 4 页 → 第 3 页（仍在最后一页，不重复触发导航）；第 0 页 → 第 1 页。
    const before = h.calls.length
    const scrollBefore = h.scroll.scrollIntoView.mock.calls.length
    h.model.goPage(99)
    expect(h.model.safePage.value).toBe(3)
    expect(h.calls.length).toBe(before)
    expect(h.scroll.scrollIntoView.mock.calls.length).toBe(scrollBefore)
    h.model.goPage(0)
    await nextTick()
    expect(h.model.safePage.value).toBe(1)
    expect(h.route.query).toEqual({})
  })

  it('任务减少后当前页越界：自动收敛到最后一页并同步 URL', async () => {
    const h = makeHarness({ page: '3' })
    await nextTick()
    expect(h.model.safePage.value).toBe(3)

    h.jobs.value = h.jobs.value.slice(0, 9)
    await nextTick()
    await nextTick()
    expect(h.model.totalPages.value).toBe(2)
    expect(h.model.filters.page).toBe(2)
    expect(h.model.safePage.value).toBe(2)
    expect(h.route.query).toEqual({ page: '2' })
  })

  it('pageList：≤7 页全列，多页时保留首尾和当前页邻页并正确加省略号', () => {
    expect(pageList(1, 1)).toEqual([1])
    expect(pageList(4, 7)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(pageList(1, 10)).toEqual([1, 2, 'r', 10])
    expect(pageList(2, 10)).toEqual([1, 2, 3, 'r', 10])
    expect(pageList(5, 10)).toEqual([1, 'l', 4, 5, 6, 'r', 10])
    expect(pageList(9, 10)).toEqual([1, 'l', 8, 9, 10])
    expect(pageList(10, 10)).toEqual([1, 'l', 9, 10])
    expect(pageList(4, 8)).toEqual([1, 'l', 3, 4, 5, 'r', 8])
  })

  it('每页条数变化（1→24）时回到第 1 页并写 URL', async () => {
    const h = makeHarness({ page: '2' })
    await nextTick()
    h.model.filters.size = 24
    await nextTick()
    expect(h.model.filters.page).toBe(1)
    expect(h.model.totalPages.value).toBe(1)
    expect(h.model.pagedEntries.value).toHaveLength(20)
    expect(h.route.query).toEqual({ size: '24' })
  })
})

describe('Jobs 客户端筛选 / 排序 / 分组视图', () => {
  const sliceJob = (id: number, name: string, extra: Partial<Job> = {}) =>
    mkJob(id, name, { source_conn_id: 1, tables: [mkTable('slice')], ...extra })

  it('状态/来源/模式/关键词过滤 + 总任务分组 + 变更队列都走同一份筛选状态', async () => {
    const jobs = [
      mkJob(100, 'Bundle 总任务', { tables: [mkTable('full')] }),
      mkJob(101, 'kid-one', { parent_id: 100, source_conn_id: 1 }),
      sliceJob(102, 'kid-two', { parent_id: 100, source_conn_id: 2 }),
      mkJob(1, 'Alpha', { source_conn_id: 1 }),
      sliceJob(2, 'Beta', { source_conn_id: 2 }),
      sliceJob(3, 'Gamma', { source_conn_id: 1, tables: [mkTable('slice'), mkTable('slice')] }),
    ]
    const chains = [
      mkChain(11, 2, { source_conn_id: 2, target_job_name: 'Beta' }),
      mkChain(12, 1, { source_conn_id: 1, target_job_name: 'Alpha' }),
    ]
    const h = makeHarness({}, { jobs, chains })
    await nextTick()

    // 默认：总任务（含全部子任务）在前，单独任务在后；总任务内也吃筛选。
    expect(h.model.jview.value.groups.map((g) => ({ name: g.job.name, kids: g.kids.map((k) => k.name) }))).toEqual([
      { name: 'Bundle 总任务', kids: ['kid-one', 'kid-two'] },
    ])
    expect(h.model.jview.value.loose.map((j) => j.name)).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(h.model.jview.value.matchedTasks).toBe(5)
    expect(h.model.jview.value.totalTasks).toBe(6)
    expect(h.model.jview.value.chains.map((c) => c.id)).toEqual([11, 12])
    expect(h.model.entries.value.map((e) => (e.kind === 'group' ? `g:${e.group.job.name}` : `j:${e.job.name}`))).toEqual([
      'g:Bundle 总任务',
      'j:Alpha',
      'j:Beta',
      'j:Gamma',
    ])

    // 同步模式 = 含切片：总任务只保留切片子任务；单独任务只留 Beta/Gamma；队列按触发任务的模式过滤。
    h.model.filters.mode = 'slice'
    await nextTick()
    expect(h.model.jview.value.groups[0].kids.map((k) => k.name)).toEqual(['kid-two'])
    expect(h.model.jview.value.loose.map((j) => j.name)).toEqual(['Beta', 'Gamma'])
    expect(h.model.jview.value.chains.map((c) => c.id)).toEqual([11])
    expect(h.model.filters.page).toBe(1)

    // 数据源 = 2：只留 Beta 和 kid-two 所在的组；队列只剩 source=2。
    h.model.filters.source = 2
    await nextTick()
    expect(h.model.jview.value.loose.map((j) => j.name)).toEqual(['Beta'])
    expect(h.model.jview.value.groups[0].kids.map((k) => k.name)).toEqual(['kid-two'])
    expect(h.model.jview.value.chains.map((c) => c.id)).toEqual([11])

    // 关键词：可搜任务名 / 表名 / #ID；总任务名命中时保留满足其他条件的子任务。
    h.model.filters.source = 'all'
    h.model.filters.mode = 'all'
    await nextTick()
    h.model.qInput.value = 'kid'
    h.model.commitSearch()
    await nextTick()
    expect(h.model.jview.value.loose).toHaveLength(0)
    expect(h.model.jview.value.groups[0].kids.map((k) => k.name)).toEqual(['kid-one', 'kid-two'])
    expect(h.route.query).toEqual({ q: 'kid' })
  })

  it('排序：默认顺序 → 按名称 → 按表数（多到少），都不丢条目', async () => {
    const jobs = [
      mkJob(1, 'Zeta', { tables: [mkTable(), mkTable(), mkTable()] }),
      mkJob(2, 'Alpha', { tables: [mkTable()] }),
      mkJob(3, 'Beta', { tables: [mkTable(), mkTable()] }),
    ]
    const h = makeHarness({}, { jobs })
    await nextTick()
    const names = () => h.model.jview.value.loose.map((j) => j.name)
    expect(names()).toEqual(['Zeta', 'Alpha', 'Beta'])

    h.model.filters.sort = 'name'
    await nextTick()
    expect(names()).toEqual(['Alpha', 'Beta', 'Zeta'])
    expect(h.model.dirty.value).toBe(true)
    expect(h.route.query).toEqual({ sort: 'name' })

    h.model.filters.sort = 'tables'
    await nextTick()
    expect(names()).toEqual(['Zeta', 'Beta', 'Alpha'])
    expect(h.route.query).toEqual({ sort: 'tables' })

    h.model.filters.sort = 'default'
    await nextTick()
    expect(names()).toEqual(['Zeta', 'Alpha', 'Beta'])
    expect(h.route.query).toEqual({})
  })

  it('数据源选项：连接名优先、任务里出现但连接列表缺失的来源补占位、当前 URL 选中值兜底，并按名称排序', async () => {
    const jobs = [mkJob(1, 'a', { source_conn_id: 3 })]
    const conns = [mkConn(1, 'Beta HANA'), mkConn(2, 'Alpha Doris', 'doris')]
    const h = makeHarness({ source: '4' }, { jobs, conns })
    const names = h.model.sourceOptions.value.map((s) => s.name)
    expect(new Set(names)).toEqual(new Set(['Alpha Doris', 'Beta HANA', '连接 #3', '连接 #4']))
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')))
    expect(h.model.sourceOptions.value.find((s) => s.id === 3)?.name).toBe('连接 #3')
    expect(h.model.sourceOptions.value.find((s) => s.id === 4)?.name).toBe('连接 #4')
  })
})
