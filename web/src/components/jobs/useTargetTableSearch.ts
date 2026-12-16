/**
 * 目标表选择器的搜索 / 分页状态机（无模板、无 DOM 依赖，可单测）。
 *
 * 输入：连接 / 库 getter、当前应展示的查询词 getter、可注入的 fetcher（默认 jobsApi.tablesPaged）。
 * 输出：列表、总数、加载中/加载更多/错误状态、hasMore、计数文案与可操作动作。
 *
 * 关键保证（与拆分前一致）：
 * - 每页 TARGET_LIST_PAGE_SIZE（40）条，加载更多 offset = 已加载条数；
 * - 每次请求都有递增序号；过期响应（序号变化、连接/库/查询词已变、已卸载）一律丢弃；
 * - 首屏/搜索失败保留 loadErr 供重试，加载更多失败只写 moreErr 且保留已加载列表；
 * - 查询词变化不会碰 modelValue（目标表配置由 picker / 父级持有）。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { TableInfo } from '../../api'
import {
  normalizeTablePage,
  targetTableErrorMessage,
  targetTablesFetcher,
  TARGET_LIST_PAGE_SIZE,
  type TargetTablesFetcher,
} from '../../lib/targetTableApi'
import {
  applyTargetListPage,
  hasMoreTargets,
  targetListCountText,
  targetListState,
  type TargetListSnapshot,
  type TargetListState,
} from '../../lib/targetTableList'

export interface TargetTableSearchOptions {
  connId: () => number
  db: () => string
  /** 当前应展示的查询词：create 模式未输入搜索时为空串（展示全部建议），other=当前输入/搜索词 trim。 */
  resolveQuery: () => string
  fetcher?: TargetTablesFetcher
  pageSize?: number
  /** 列表被清空或重新加载第一页时回调（picker 用来把键盘高亮复位到 -1）。 */
  onReset?: () => void
}

export interface TargetTableSearchController {
  ready: ComputedRef<boolean>
  listQuery: Ref<string>
  loadedQuery: Ref<string>
  listLoadedOnce: Ref<boolean>
  items: Ref<TableInfo[]>
  total: Ref<number>
  exhausted: Ref<boolean>
  loading: Ref<boolean>
  loadingMore: Ref<boolean>
  loadErr: Ref<string>
  moreErr: Ref<string>
  hasMore: ComputedRef<boolean>
  listState: ComputedRef<TargetListState>
  countText: ComputedRef<string>
  runList: (reset: boolean) => Promise<void>
  /** 重新按当前输入解析查询词并加载第一页（用于重试 / 提交搜索）。 */
  reload: () => void
  /** 加载下一页（加载更多 / 加载更多失败后的重试）。 */
  loadMore: () => Promise<void>
  retry: () => void
  /** 展开下拉时调用：查询词同步为 query，仅在尚未加载过或查询词变化时加载第一页。 */
  ensureList: (query: string) => void
  scheduleSearch: (ms: number) => void
  clearSearchTimer: () => void
  invalidateList: () => void
  dispose: () => void
}

export function useTargetTableSearch(options: TargetTableSearchOptions): TargetTableSearchController {
  const fetcher = options.fetcher ?? targetTablesFetcher
  const pageSize = options.pageSize ?? TARGET_LIST_PAGE_SIZE

  const connId = computed(() => options.connId())
  const dbName = computed(() => (options.db() || '').trim())
  const ready = computed(() => !!connId.value && !!dbName.value)

  const listQuery = ref('')
  const loadedQuery = ref('')
  const listLoadedOnce = ref(false)
  const items = ref<TableInfo[]>([])
  const total = ref(0)
  const exhausted = ref(false)
  const loading = ref(false)
  const loadingMore = ref(false)
  const loadErr = ref('')
  const moreErr = ref('')

  let listSeq = 0
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  function snapshot(): TargetListSnapshot {
    return {
      items: items.value,
      total: total.value,
      exhausted: exhausted.value,
      loadedQuery: loadedQuery.value,
      loadedOnce: listLoadedOnce.value,
    }
  }

  function commit(next: TargetListSnapshot): void {
    items.value = next.items
    total.value = next.total
    exhausted.value = next.exhausted
    loadedQuery.value = next.loadedQuery
    listLoadedOnce.value = next.loadedOnce
  }

  const hasMore = computed(() => hasMoreTargets(snapshot(), loading.value, loadingMore.value, loadErr.value))

  const listState = computed(() => targetListState(ready.value, loading.value, loadingMore.value, loadErr.value))

  const countText = computed(() =>
    targetListCountText({
      ready: ready.value,
      loading: loading.value,
      loadErr: loadErr.value,
      listQuery: listQuery.value,
      loaded: items.value.length,
      total: total.value,
      hasMore: hasMore.value,
      pageSize,
    }),
  )

  function clearSearchTimer(): void {
    if (searchTimer) {
      clearTimeout(searchTimer)
      searchTimer = null
    }
  }

  /** 清空列表 / 作废在途请求（切换连接、库、模式，或未就绪时）。不改变 listQuery。 */
  function invalidateList(): void {
    clearSearchTimer()
    listSeq++
    items.value = []
    total.value = 0
    exhausted.value = false
    loading.value = false
    loadingMore.value = false
    loadErr.value = ''
    moreErr.value = ''
    listLoadedOnce.value = false
    loadedQuery.value = ''
    options.onReset?.()
  }

  function scheduleSearch(ms: number): void {
    clearSearchTimer()
    searchTimer = setTimeout(() => {
      searchTimer = null
      if (disposed) return
      void runList(true)
    }, ms)
  }

  async function runList(reset: boolean): Promise<void> {
    if (disposed) return
    if (!ready.value) {
      invalidateList()
      return
    }
    if (!reset && (loading.value || loadingMore.value || !hasMore.value)) return
    const my = reset ? ++listSeq : listSeq
    const myConn = connId.value
    const myDb = dbName.value
    const q = listQuery.value
    const offset = reset ? 0 : items.value.length
    if (reset) {
      loading.value = true
      loadingMore.value = false
      loadErr.value = ''
      moreErr.value = ''
      items.value = []
      total.value = 0
      exhausted.value = false
      listLoadedOnce.value = false
      options.onReset?.()
    } else {
      loadingMore.value = true
      moreErr.value = ''
    }
    try {
      const raw = await fetcher(myConn, myDb, q, offset, pageSize)
      if (disposed || my !== listSeq) return
      // 序号之外再核对一次当前上下文：旧连接 / 旧库 / 旧搜索的迟到响应不能覆盖新结果
      if (myConn !== connId.value || myDb !== dbName.value || q !== listQuery.value) return
      const page = normalizeTablePage(raw)
      commit(applyTargetListPage(snapshot(), page, { reset, query: q, pageSize }))
    } catch (e) {
      if (disposed || my !== listSeq) return
      if (reset) {
        loadErr.value = targetTableErrorMessage(e)
        items.value = []
        total.value = 0
        exhausted.value = true
        listLoadedOnce.value = false
      } else {
        moreErr.value = targetTableErrorMessage(e)
      }
    } finally {
      if (my === listSeq) {
        loading.value = false
        loadingMore.value = false
      }
    }
  }

  /** 清掉防抖计时器，按当前输入解析查询词并重新加载第一页（重试 / 提交搜索）。 */
  function reload(): void {
    clearSearchTimer()
    listQuery.value = options.resolveQuery()
    void runList(true)
  }

  function loadMore(): Promise<void> {
    return runList(false)
  }

  function retry(): void {
    reload()
  }

  /** 展开下拉：同步查询词，必要时加载第一页；已加载且查询词一致时不重复请求。 */
  function ensureList(query: string): void {
    if (listQuery.value !== query) listQuery.value = query
    if (ready.value && (!listLoadedOnce.value || loadedQuery.value !== query)) void runList(true)
  }

  function dispose(): void {
    disposed = true
    listSeq++
    clearSearchTimer()
  }

  return {
    ready,
    listQuery,
    loadedQuery,
    listLoadedOnce,
    items,
    total,
    exhausted,
    loading,
    loadingMore,
    loadErr,
    moreErr,
    hasMore,
    listState,
    countText,
    runList,
    reload,
    loadMore,
    retry,
    ensureList,
    scheduleSearch,
    clearSearchTimer,
    invalidateList,
    dispose,
  }
}
