// 同步任务列表的状态模型：筛选 / 搜索防抖 / 排序 / 分页 / URL query 双向同步。
//
// 纯规则仍集中在 lib/jobsList.ts（筛选、排序、分页数字计算）；本 composable 只负责
// 把响应式列表状态、路由 query 与防抖计时器串起来，让 Jobs.vue 回归「页面数据加载 +
// 任务操作 + 模板组合」的职责，也便于在 Vitest 里直接驱动 URL 回填 / 翻页 / 搜索分支。
import { computed, getCurrentInstance, onBeforeUnmount, reactive, ref, watch, watchEffect, type Ref } from 'vue'
import type { ChainOut, Connection, Job } from '../api'
import {
  DEFAULT_FILTERS,
  buildJobsQuery,
  buildJobsView,
  clampPage,
  hasActiveFilters,
  listEntries,
  pageCountOf,
  pageList,
  parseJobsQuery,
  sameQuery,
  type JobsFilters,
  type ListEntry,
  type JobsView,
  type PageToken,
} from '../lib/jobsList'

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

export interface JobsListModelOptions {
  route: JobsListRoute
  router: JobsListRouter
  jobs: Ref<Job[]>
  chains: Ref<ChainOut[]>
  lastState: Ref<Record<number, string>>
  conns: Ref<Connection[]>
  /** 翻页后滚动到的列表容器（当前由 Jobs.vue 的 `<section ref="listRef">` 提供）。 */
  scrollTarget?: Ref<HTMLElement | null>
  /** 搜索防抖，默认 240ms（与拆分前行为一致）。 */
  searchDebounceMs?: number
}

export function useJobsListModel(opts: JobsListModelOptions) {
  const { route, router, jobs, chains, lastState, conns, scrollTarget } = opts
  const searchDebounceMs = opts.searchDebounceMs ?? 240

  const filters = reactive<JobsFilters>(parseJobsQuery(route.query))
  const qInput = ref(filters.q)
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  let syncingFromRoute = false
  const stopHandles: (() => void)[] = []

  const jview = computed<JobsView>(() => buildJobsView(jobs.value, chains.value, filters, lastState.value))
  const entries = computed<ListEntry[]>(() => listEntries(jview.value))
  const totalPages = computed(() => pageCountOf(entries.value.length, filters.size))
  const safePage = computed(() => clampPage(filters.page, entries.value.length, filters.size))
  const pageFrom = computed(() => (entries.value.length ? (safePage.value - 1) * filters.size + 1 : 0))
  const pageTo = computed(() => Math.min(entries.value.length, safePage.value * filters.size))
  /** 当前页真正渲染的条目：分页信息与列表必须共用同一份切片（否则翻页只改数字、列表还是全部）。 */
  const pagedEntries = computed<ListEntry[]>(() => {
    const start = (safePage.value - 1) * filters.size
    return entries.value.slice(start, start + filters.size)
  })
  const dirty = computed(() => hasActiveFilters(filters) || filters.sort !== 'default')

  function clearSearchTimer() {
    if (searchTimer) {
      clearTimeout(searchTimer)
      searchTimer = null
    }
  }

  /** 页码越界（删除了任务 / 换了每页条数 / 手改 URL）时收敛到最后一页。 */
  stopHandles.push(
    watchEffect(() => {
      const safe = safePage.value
      if (filters.page !== safe) filters.page = safe
    }),
  )

  function syncUrl() {
    const next = buildJobsQuery(filters)
    if (sameQuery(next, route.query)) return
    void router.replace({ path: '/jobs', query: next }).catch(() => {})
  }

  // 筛选项（非搜索框）变化：回到第 1 页并写 URL。从 URL 回填时不同步，避免把 page 冲掉。
  stopHandles.push(
    watch(
      () => [filters.status, filters.source, filters.mode, filters.sort, filters.size, filters.page] as const,
      (nv, ov) => {
        if (syncingFromRoute) return
        const pageOnly = ov && nv[5] !== ov[5] && nv.slice(0, 5).every((v, i) => v === ov[i])
        if (!pageOnly) {
          const safe = clampPage(1, entries.value.length, filters.size)
          if (filters.page !== safe) {
            filters.page = safe
            return
          }
        }
        syncUrl()
      },
      { flush: 'sync' },
    ),
  )

  // 浏览器后退 / 前进 / 手改地址栏 → 回填到界面
  stopHandles.push(
    watch(
      () => route.query,
      () => {
        if (route.name !== 'jobs') return
        const f = parseJobsQuery(route.query)
        if (sameQuery(buildJobsQuery(f), buildJobsQuery(filters))) return
        // 路由回填优先于还在排队的搜索防抖：否则旧输入过 240ms 会把地址栏改回去。
        clearSearchTimer()
        syncingFromRoute = true
        Object.assign(filters, f)
        syncingFromRoute = false
        qInput.value = f.q
      },
      { deep: true },
    ),
  )

  /** 把搜索框内容提交为筛选条件：空串也允许清空；页码同时回到 1。 */
  function applySearch(raw: string) {
    clearSearchTimer()
    const q = raw.trim()
    if (q === filters.q) return
    if (filters.page !== 1) filters.page = 1
    filters.q = q
    syncUrl()
  }

  // 搜索框输入：240ms 防抖后再写 URL；输入过程中列表不闪。
  stopHandles.push(
    watch(qInput, (v) => {
      clearSearchTimer()
      searchTimer = setTimeout(() => {
        searchTimer = null
        applySearch(v)
      }, searchDebounceMs)
    }),
  )

  function commitSearch() {
    clearSearchTimer()
    applySearch(qInput.value)
  }

  function clearSearch() {
    clearSearchTimer()
    qInput.value = ''
    if (!filters.q) return
    if (filters.page !== 1) filters.page = 1
    filters.q = ''
    syncUrl()
  }

  function resetFilters() {
    clearSearchTimer()
    qInput.value = ''
    syncingFromRoute = true
    // 重置筛选保留用户选的每页条数（与拆分前一致）。
    Object.assign(filters, { ...DEFAULT_FILTERS, size: filters.size })
    syncingFromRoute = false
    syncUrl()
  }

  const sourceOptions = computed<JobsSourceOption[]>(() => {
    const m = new Map<number, string>()
    for (const c of conns.value) m.set(Number(c.id), c.name)
    for (const j of jobs.value) if (!m.has(Number(j.source_conn_id))) m.set(Number(j.source_conn_id), `连接 #${j.source_conn_id}`)
    if (filters.source !== 'all' && !m.has(Number(filters.source))) m.set(Number(filters.source), `连接 #${filters.source}`)
    return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  })

  const pages = computed<PageToken[]>(() => pageList(safePage.value, totalPages.value))

  function goPage(p: number) {
    const next = clampPage(p, entries.value.length, filters.size)
    if (next === safePage.value) return
    filters.page = next
    syncUrl()
    scrollTarget?.value?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  /** 停止 watcher / 清掉防抖计时器；组件卸载时自动调用，测试里也可显式调用。 */
  function dispose() {
    clearSearchTimer()
    while (stopHandles.length) stopHandles.pop()?.()
  }
  if (getCurrentInstance()) onBeforeUnmount(dispose)

  return {
    filters,
    qInput,
    jview,
    entries,
    totalPages,
    safePage,
    pageFrom,
    pageTo,
    pagedEntries,
    dirty,
    sourceOptions,
    pages,
    commitSearch,
    clearSearch,
    resetFilters,
    goPage,
    syncUrl,
    dispose,
  }
}
