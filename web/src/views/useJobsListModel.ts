// 同步任务列表的状态模型（Round 4：任务组级服务端 cursor 分页）。
//
// 职责：URL query 双向同步（q/status/source/mode/sort/page/size）、搜索防抖、筛选/排序/
// size 变化重置 cursor、首屏/按序重放已加载页、加载更多（next_cursor）追加去重、Abort +
// generation 防旧响应覆盖、失败保留已加载数据并可重试、chains 独立面板过滤、sourceOptions。
//
// URL 语义（最终约定，见交付说明）：
// - `page` = 已加载页数（1-based；1 时省略）；刷新/前进/后退到 page>1 时从第一页起按顺序
//   重放 cursor 链（cursor 不写 URL）；`size` 默认 50，新选项 25/50/100，同时接受旧
//   URL 的 8/12/24（原样保留，后端 limit 接受 1..200）。
// - 所有会改变结果/顺序的筛选（q/status/source/mode/sort/size）都由服务端完成并参与
//   cursor 指纹；变化时清空旧 entries、重置 page=1、丢弃 cursor、Abort 旧请求、只请求第一页。
// - 加载更多失败：保留已加载 entries 与 next_cursor，显示内联错误，可重试。
// - 数据变更（保存/删除/启停/归组/解散/刷新）由页面调用 `reload({keepEntries:true})`：
//   重置到第一页并替换已加载前缀，不盲目 append；旧列表在新结果返回前保留（失败不清空）。
//
// 服务端契约/解析/合并规则在 `lib/jobsGroupsCursor.ts`；本文件只做状态与请求编排。
import { computed, getCurrentInstance, onBeforeUnmount, reactive, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import { ApiHttpError, api, isAbortError, type ChainOut, type Connection, type Job } from '../api'
import {
  DEFAULT_FILTERS,
  buildJobsQuery,
  filterChainsForJobs,
  hasActiveFilters,
  parseJobsQuery,
  sameQuery,
  sizeOptionsFor,
  type JobsFilters,
  type JobsView,
  type ListEntry,
} from '../lib/jobsList'
import {
  flattenJobsGroupEntries,
  jobsGroupsTotalPages,
  mergeJobsGroupEntries,
  toJobsGroupListEntries,
  toJobsGroupsParams,
  type JobsGroupServerEntry,
  type JobsGroupsPage,
  type JobsGroupsRequestParams,
} from '../lib/jobsGroupsCursor'

/** 与 vue-router 的 LocationQuery 结构兼容（测试可直接传普通对象）。 */
export type JobsQueryValue = string | null | (string | null)[] | undefined

export interface JobsListRoute {
  name?: string | symbol | null
  query: Record<string, JobsQueryValue>
}

export interface JobsListRouter {
  replace(to: { path: string; query: Record<string, string> }): Promise<unknown>
}

export interface JobsSourceOption {
  id: number
  name: string
}

export type JobsGroupsFetcher = (
  params: JobsGroupsRequestParams,
  init: { signal?: AbortSignal },
) => Promise<JobsGroupsPage>

export interface JobsListModelOptions {
  route: JobsListRoute
  router: JobsListRouter
  /** 变更队列全量（独立面板；新 groups envelope 暂不含 chains）。 */
  chains: Ref<ChainOut[]>
  /** 连接列表（sourceOptions 名称来源）。 */
  conns: Ref<Connection[]>
  scrollTarget?: Ref<HTMLElement | null>
  /** 搜索防抖，默认 240ms（200–300ms 范围内，与原界面一致）。 */
  searchDebounceMs?: number
  /** 可注入取页（默认 `api.jobs.groupsCursor`）；单测用 fake。 */
  fetchPage?: JobsGroupsFetcher
}

export type JobsListNoticeTone = 'info' | 'warn'

export interface JobsListModel {
  filters: JobsFilters
  qInput: Ref<string>
  /** 已加载的 entries（服务端组级顺序；group 映射成模板旧形状 `{group:{job,kids}}`）。 */
  entries: ComputedRef<ListEntry[]>
  /** 兼容旧模板名：cursor 模式下就是已加载 entries（不再做前端切片）。 */
  pagedEntries: ComputedRef<ListEntry[]>
  /** 已加载 entries 展平后的任务（父任务→kids→loose，按 id 去重）。 */
  jobs: ComputedRef<Job[]>
  stats: ComputedRef<{ tasks: number; enabled: number; failed: number; running: number }>
  total: Ref<number | null>
  matchedTasks: Ref<number>
  counts: Ref<{ groups: number; loose: number; entries: number }>
  loadedPages: Ref<number>
  totalPages: ComputedRef<number | null>
  hasMore: Ref<boolean>
  nextCursor: Ref<string | null>
  loading: Ref<boolean>
  loadingMore: Ref<boolean>
  loadErr: Ref<string>
  moreErr: Ref<string>
  notice: Ref<string>
  dirty: ComputedRef<boolean>
  sourceOptions: ComputedRef<JobsSourceOption[]>
  sizeOptions: ComputedRef<number[]>
  /** chains 独立过滤结果（基于已加载 jobs；目标未加载时宽松保留，见 jobsList.filterChainsForJobs）。 */
  filteredChains: ComputedRef<ChainOut[]>
  /** 兼容旧视图形状（groups/loose 仅已加载；chains 为过滤后；matchedTasks/totalTasks 服务端口径）。 */
  jview: ComputedRef<JobsView>
  commitSearch: () => void
  clearSearch: () => void
  resetFilters: () => void
  syncUrl: () => void
  /** 重新加载：默认第一页并替换已加载内容；`keepEntries` 保留旧列表直到成功/失败。 */
  reload: (opts?: { keepEntries?: boolean; targetPage?: number }) => Promise<void>
  /** 加载下一页（next_cursor）；失败保留旧数据与游标，可再次调用重试。 */
  loadMore: () => Promise<void>
  retryMore: () => Promise<void>
  /** 跳到第 p 页（按已加载页数语义重放 cursor 链）；主要用于测试/URL 语义。 */
  goPage: (p: number) => void
  dispose: () => void
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || '请求失败，请稍后重试'
  if (typeof e === 'string') return e.trim() || '请求失败，请稍后重试'
  return '请求失败，请稍后重试'
}

function isCursorRejected(e: unknown): boolean {
  return (
    e instanceof ApiHttpError &&
    e.status === 400 &&
    (e.code === 'invalid_cursor' || e.code === 'cursor_filter_mismatch')
  )
}

function apiKeyOf(f: Pick<JobsFilters, 'q' | 'status' | 'source' | 'mode' | 'sort' | 'size'>): string {
  return JSON.stringify([f.q, f.status, f.source, f.mode, f.sort, f.size])
}

export function useJobsListModel(opts: JobsListModelOptions): JobsListModel {
  const { route, router, chains, conns, scrollTarget } = opts
  const searchDebounceMs = opts.searchDebounceMs ?? 240
  const fetchPage: JobsGroupsFetcher =
    opts.fetchPage ?? ((params, init) => api.jobs.groupsCursor(params, init))

  const filters = reactive<JobsFilters>(parseJobsQuery(route.query))
  const qInput = ref(filters.q)

  /** 已加载的服务端原始 entries（shallow：整页替换，避免对大量 Job 做深度响应式代理）。 */
  const rawEntries = shallowRef<JobsGroupServerEntry[]>([])
  const entries = computed<ListEntry[]>(() => toJobsGroupListEntries(rawEntries.value))
  const pagedEntries = entries
  const jobs = computed<Job[]>(() => flattenJobsGroupEntries(rawEntries.value))

  const total = ref<number | null>(null)
  const matchedTasks = ref(0)
  const counts = ref<{ groups: number; loose: number; entries: number }>({ groups: 0, loose: 0, entries: 0 })
  const serverStats = ref<{ tasks: number; enabled: number; failed: number; running: number }>({
    tasks: 0,
    enabled: 0,
    failed: 0,
    running: 0,
  })
  const loadedPages = ref(0)
  const hasMore = ref(false)
  const nextCursor = ref<string | null>(null)

  const loading = ref(false)
  const loadingMore = ref(false)
  const loadErr = ref('')
  const moreErr = ref('')
  const notice = ref('')

  let loadSeq = 0
  let abortCtrl: AbortController | null = null
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  let syncingFromRoute = false
  let disposed = false
  const stopHandles: (() => void)[] = []

  function clearSearchTimer(): void {
    if (searchTimer) {
      clearTimeout(searchTimer)
      searchTimer = null
    }
  }

  function abortInFlight(): void {
    if (abortCtrl) {
      abortCtrl.abort()
      abortCtrl = null
    }
  }

  const dirty = computed(() => hasActiveFilters(filters) || filters.sort !== 'default')
  const totalPages = computed(() => jobsGroupsTotalPages(total.value, filters.size))
  const sizeOptions = computed(() => sizeOptionsFor(filters.size))

  const jobsById = computed(() => new Map(jobs.value.map((j) => [j.id, j])))
  const filteredChains = computed<ChainOut[]>(() => filterChainsForJobs(chains.value, filters, jobsById.value))

  const stats = computed(() => serverStats.value)
  const jview = computed<JobsView>(() => ({
    groups: entries.value.filter((e) => e.kind === 'group').map((e) => e.group),
    loose: entries.value.filter((e) => e.kind === 'job').map((e) => e.job),
    chains: filteredChains.value,
    matchedTasks: matchedTasks.value,
    totalTasks: serverStats.value.tasks,
  }))

  const sourceOptions = computed<JobsSourceOption[]>(() => {
    const m = new Map<number, string>()
    for (const c of conns.value) m.set(Number(c.id), c.name)
    for (const j of jobs.value) if (!m.has(Number(j.source_conn_id))) m.set(Number(j.source_conn_id), `连接 #${j.source_conn_id}`)
    if (filters.source !== 'all' && !m.has(Number(filters.source))) m.set(Number(filters.source), `连接 #${filters.source}`)
    return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  })

  function syncUrl(): void {
    const next = buildJobsQuery(filters)
    if (sameQuery(next, route.query)) return
    void router.replace({ path: '/jobs', query: next }).catch(() => {})
  }

  function clearLoadedState(): void {
    rawEntries.value = []
    total.value = null
    matchedTasks.value = 0
    counts.value = { groups: 0, loose: 0, entries: 0 }
    // serverStats 是全库、与筛选/分页无关的统计（后端 stats）；筛选/刷新清空列表时不清零，
    // 这样加载中页脚/页头仍可显示可信的「共 N 个任务」，而不是闪回「正在读取任务…」或 0。
    // 只有新响应到达时更新；首次加载前保持初始 0。
    loadedPages.value = 0
    hasMore.value = false
    nextCursor.value = null
  }

  function querySnapshot(): JobsFilters {
    return {
      q: filters.q,
      status: filters.status,
      source: filters.source,
      mode: filters.mode,
      sort: filters.sort,
      // size/page 不参与请求快照的 cursor 逻辑，但 size 决定 limit
      page: filters.page,
      size: filters.size,
    }
  }

  /**
   * 重新加载：默认目标第 1 页（`targetPage` 可重放至第 N 页）。
   * - `keepEntries=false`（筛选/排序/size 变化、路由回放）：立即清空旧列表，失败也不显示旧筛选结果；
   * - `keepEntries=true`（保存/删除/刷新后）：旧列表保留到新第一页成功返回，失败时保留旧数据+错误。
   */
  async function reload(loadOpts: { keepEntries?: boolean; targetPage?: number } = {}): Promise<void> {
    if (disposed) return
    const keepEntries = loadOpts.keepEntries === true
    const targetPage = Math.max(1, Math.trunc(loadOpts.targetPage ?? 1) || 1)
    const seq = ++loadSeq
    abortInFlight()
    const ac = new AbortController()
    abortCtrl = ac
    clearSearchTimer()

    loading.value = true
    loadingMore.value = false
    loadErr.value = ''
    moreErr.value = ''
    notice.value = ''
    if (!keepEntries) {
      clearLoadedState()
    }
    const snapshot = querySnapshot()
    // 新前缀始终从空开始累加：keepEntries 只决定“旧列表在成功前是否继续显示”，
    // 绝不能在刷新/重载时把旧页与新第一页 append 在一起。
    let raw: JobsGroupServerEntry[] = []
    let cursor: string | null = null
    let last: JobsGroupsPage | null = null
    let fetchedPages = 0

    try {
      for (let pageNo = 1; pageNo <= targetPage; pageNo += 1) {
        const resp = await fetchPage(toJobsGroupsParams(snapshot, cursor), { signal: ac.signal })
        if (seq !== loadSeq || disposed) return
        raw = mergeJobsGroupEntries(raw, resp.items).entries
        last = resp
        fetchedPages = pageNo
        cursor = resp.has_more ? resp.next_cursor : null
        // 目标页超出实际末页：停在末页（下面会把 page 收敛到实际已加载页数）。
        if (pageNo < targetPage && (!resp.has_more || !cursor)) break
      }
    } catch (e) {
      if (seq !== loadSeq || disposed || isAbortError(e)) return
      loading.value = false
      loadErr.value = errorText(e)
      // keepEntries=true 时保留旧 entries/游标/统计，仅显示错误（模板 inline-warn + 重试）；
      // keepEntries=false 时 entries 已在上面清空，模板显示错误态，不返回旧筛选数据。
      return
    }

    if (seq !== loadSeq || disposed || !last) return
    rawEntries.value = raw
    total.value = last.total
    matchedTasks.value = last.matched_tasks
    counts.value = { ...last.counts }
    serverStats.value = { ...last.stats }
    loadedPages.value = fetchedPages
    hasMore.value = last.has_more
    nextCursor.value = last.has_more ? last.next_cursor : null
    loadErr.value = ''
    loading.value = false
    // 实际加载页数可能与目标不同（URL page 超出末页/首屏为空）：收敛 URL，不留下假页码。
    if (filters.page !== fetchedPages) {
      filters.page = fetchedPages
      syncUrl()
    }
  }

  /**
   * 加载下一页：next_cursor 原样回传（opaque，不解析）；成功按 entry/job 去重后追加、
   * page+1 写 URL；失败保留 entries/游标/页码并显示内联错误，重试再次调用本函数。
   */
  async function loadMore(): Promise<void> {
    if (disposed || loading.value || loadingMore.value || !hasMore.value || !nextCursor.value) return
    const cursor = nextCursor.value
    const gen = loadSeq
    const snapshot = querySnapshot()
    const targetPage = loadedPages.value + 1
    loadingMore.value = true
    moreErr.value = ''
    notice.value = ''
    const ac = new AbortController()
    abortCtrl = ac
    try {
      const resp = await fetchPage(toJobsGroupsParams(snapshot, cursor), { signal: ac.signal })
      if (gen !== loadSeq || disposed) return
      // 防呆：has_more=true 但 next_cursor 没前进/为空 → 停止，避免重复请求同一页。
      if (resp.has_more && (!resp.next_cursor || resp.next_cursor === cursor)) {
        moreErr.value = '服务端返回的翻页游标没有前进（has_more=true 但 next_cursor 未变化），已停止加载以免重复请求。'
        return
      }
      const merged = mergeJobsGroupEntries(rawEntries.value, resp.items)
      rawEntries.value = merged.entries
      total.value = resp.total
      matchedTasks.value = resp.matched_tasks
      counts.value = { ...resp.counts }
      serverStats.value = { ...resp.stats }
      loadedPages.value = targetPage
      hasMore.value = resp.has_more
      nextCursor.value = resp.has_more ? resp.next_cursor : null
      if (filters.page !== targetPage) {
        filters.page = targetPage
        syncUrl()
      }
      moreErr.value = ''
    } catch (e) {
      if (gen !== loadSeq || disposed || isAbortError(e)) return
      if (isCursorRejected(e)) {
        // 游标被服务端拒绝（筛选变化/失效）：不继续用旧 cursor；自动清空并回第一页重查。
        notice.value = '翻页游标已失效（服务端拒绝或筛选已变化），已自动回到第一页重新查询。'
        await reload({ keepEntries: false, targetPage: 1 })
        notice.value = '翻页游标已失效（服务端拒绝或筛选已变化），已自动回到第一页重新查询。'
        return
      }
      moreErr.value = errorText(e)
    } finally {
      if (gen === loadSeq) loadingMore.value = false
    }
  }

  async function retryMore(): Promise<void> {
    await loadMore()
  }

  function applySearch(raw: string): void {
    clearSearchTimer()
    const q = raw.trim()
    if (q === filters.q) return
    if (filters.page !== 1) filters.page = 1
    filters.q = q
    syncUrl()
    void reload({ keepEntries: false, targetPage: 1 })
  }

  function commitSearch(): void {
    clearSearchTimer()
    applySearch(qInput.value)
  }

  function clearSearch(): void {
    clearSearchTimer()
    qInput.value = ''
    if (!filters.q) return
    if (filters.page !== 1) filters.page = 1
    filters.q = ''
    syncUrl()
    void reload({ keepEntries: false, targetPage: 1 })
  }

  function resetFilters(): void {
    clearSearchTimer()
    qInput.value = ''
    syncingFromRoute = true
    // 重置筛选保留用户选的每页条数（与拆分前一致）。
    Object.assign(filters, { ...DEFAULT_FILTERS, size: filters.size })
    syncingFromRoute = false
    syncUrl()
    void reload({ keepEntries: false, targetPage: 1 })
  }

  /** 跳到第 p 页（page=已加载页数语义：从第一页重放 cursor 链到 p；UI 主操作是 loadMore）。 */
  function goPage(p: number): void {
    const target = Math.max(1, Math.trunc(p) || 1)
    if (target === filters.page && !loading.value) return
    filters.page = target
    syncUrl()
    scrollTarget?.value?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    void reload({ keepEntries: false, targetPage: target })
  }

  /* ------------------------------ watchers ------------------------------ */

  // 非搜索筛选项 / 排序 / 每页条数变化：重置 page=1、清空旧 cursor 与旧列表，只请求第一页。
  stopHandles.push(
    watch(
      () => [filters.status, filters.source, filters.mode, filters.sort, filters.size] as const,
      (nv, ov) => {
        if (syncingFromRoute) return
        if (ov && nv.every((v, i) => v === ov[i])) return
        clearSearchTimer()
        if (filters.page !== 1) filters.page = 1
        syncUrl()
        void reload({ keepEntries: false, targetPage: 1 })
      },
      { flush: 'sync' },
    ),
  )

  // 搜索框输入：240ms 防抖后写 URL 并请求第一页；输入过程中列表不闪。
  stopHandles.push(
    watch(qInput, (v) => {
      if (syncingFromRoute) return
      clearSearchTimer()
      searchTimer = setTimeout(() => {
        searchTimer = null
        applySearch(v)
      }, searchDebounceMs)
    }),
  )

  // 浏览器前进/后退 / 手改地址栏：回填筛选并恢复到 URL 指定的已加载页数（按序重放 cursor 链）。
  stopHandles.push(
    watch(
      () => route.query,
      () => {
        if (route.name !== 'jobs') return
        const f = parseJobsQuery(route.query)
        if (sameQuery(buildJobsQuery(f), buildJobsQuery(filters))) return
        clearSearchTimer()
        syncingFromRoute = true
        Object.assign(filters, f)
        syncingFromRoute = false
        qInput.value = f.q
        void reload({ keepEntries: false, targetPage: f.page })
      },
      { deep: true },
    ),
  )

  function dispose(): void {
    disposed = true
    clearSearchTimer()
    stopHandles.splice(0).forEach((stop) => stop())
    loadSeq += 1
    abortInFlight()
  }
  if (getCurrentInstance()) onBeforeUnmount(dispose)

  return {
    filters,
    qInput,
    entries,
    pagedEntries,
    jobs,
    stats,
    total,
    matchedTasks,
    counts,
    loadedPages,
    totalPages,
    hasMore,
    nextCursor,
    loading,
    loadingMore,
    loadErr,
    moreErr,
    notice,
    dirty,
    sourceOptions,
    sizeOptions,
    filteredChains,
    jview,
    commitSearch,
    clearSearch,
    resetFilters,
    syncUrl,
    reload,
    loadMore,
    retryMore,
    goPage,
    dispose,
  }
}

// 供调试/测试判断 query 是否影响服务端结果（page 不在内；cursor 由调用方重置）。
export { apiKeyOf }
