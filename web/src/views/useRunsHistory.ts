/**
 * 「运行与历史」页里「同步历史」的状态机（无模板、无 DOM 依赖，可单测）。
 *
 * 数据路径（契约见 docs/audit/DATA2X_API_PAGINATION_CONTRACT.md §2.4 / §3）：
 * - 首选 `/api/runs/all?pagination=cursor&...`：
 *   新 envelope（items / next_cursor / has_more / total）由服务端完成 kind=all 三源合并、
 *   状态/关键字筛选与稳定排序；首屏 1 次请求、加载更多 1 次请求，不再按天/按类串行补数据。
 * - 旧后端兼容：旧接口忽略未知 query，返回 `{from,to,kind,items}`（没有游标字段）。
 *   解析为 `legacy:true` 后**自动切换**到旧的 `pullHistoryPage` 按天回退，并在 UI 明示
 *   「旧接口不支持游标翻页」；不会把旧响应包装的 `has_more=false` 当成「已到末页」。
 * - 视图源不可用：新契约在 kind=all / view 时返回 503 source_unavailable（fail-closed）。
 *   这里保留错误 + 重试 + 切换「表同步 / 变更队列」入口，并可**显式**选择降级旧接口；
 *   不自动把部分来源当全部。
 *
 * 竞态：每次重置/重查都递增 generation 并 abort 在途 fetch；晚到的旧响应（含加载更多）
 * 一律丢弃。筛选条件变化会清空旧列表并回到第 1 页，不用旧数据冒充新筛选结果。
 */
import { computed, getCurrentInstance, onBeforeUnmount, onMounted, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import {
  ApiHttpError,
  api,
  isAbortError,
  isSourceUnavailableError,
  type HistoryItem,
} from '../api'
import {
  HIST_PAGE,
  errText,
  filterHistory,
  histCursorRequest,
  histQueryOf,
  initialStreams,
  isDay,
  isoDay,
  kindLabel,
  mergeHistory,
  pullHistoryPage,
  type HistFetcher,
  type HistKind,
  type HistQuery,
  type HistStatusFilter,
  type HistStream,
} from '../lib/runs'
import type { PageRequest, PageResponse } from '../lib/listPagination'
import {
  RunsHistorySession,
  type RunsEntriesTransition,
  type RunsSessionDiagnostics,
} from '../lib/runsPipeline'
import type { RunsHistoryGroupEntry, RunsHistoryVirtualEntry } from '../lib/runsHistoryView'

export type RunsHistoryMode = 'pending' | 'cursor' | 'legacy'
export type RunsHistoryLegacyReason = '' | 'legacy-response' | 'source-unavailable'

export type RunsHistoryCursorFetcher = (
  params: PageRequest,
  init: { signal?: AbortSignal },
) => Promise<PageResponse<HistoryItem>>

export type RunsHistoryLegacyFetcher = HistFetcher

export interface UseRunsHistoryOptions {
  initialKind?: HistKind
  initialFrom?: string
  initialTo?: string
  /** 默认走 `api.runs.allCursor`；单测注入 fake。 */
  fetchCursor?: RunsHistoryCursorFetcher
  /** 默认走 `api.runs.all`（legacy 按天回退）；单测注入 fake。 */
  fetchLegacy?: RunsHistoryLegacyFetcher
  /** 读屏播报（页面传 announce）；不传则静默（单测）。 */
  notify?: (message: string) => void
  /** 非静默查询应用时回调，由页面把 kind/from/to 写回 URL。 */
  onQueryApplied?: (query: { kind: HistKind; from: string; to: string }) => void
  /** cursor 模式每批条数（契约上限 200）；默认沿用旧界面的 HIST_PAGE=100。 */
  pageSize?: number
}

export const HIST_SEARCH_DEBOUNCE_MS = 240

export const LEGACY_RESPONSE_NOTICE =
  '当前后端不支持游标翻页（返回的是旧接口响应），已自动降级为旧的按天回退方式：结果可能不完整，不能视为已加载全部；状态/关键字只筛选已加载记录，也没有总数。'
export const SOURCE_FALLBACK_NOTICE =
  '已按你的选择改用旧接口（按天回退）：Doris 视图源不可用时旧接口会静默少返回视图记录，结果可能不完整，也没有总数。'
export const CURSOR_RESET_NOTICE =
  '翻页游标已失效（服务端拒绝或筛选已变化），已自动回到第一页重新查询；如仍失败请点击「重新查询」。'

function sourceUnavailableText(e: unknown): string {
  const base =
    'Doris 视图源当前不可用：新游标接口按契约拒绝返回不完整的「全部 / 视图同步」结果（503 source_unavailable），未返回任何部分数据。'
  const detail = errText(e, '')
  return detail ? `${base} 服务端说明：${detail}` : base
}

function isCursorRejected(e: unknown): boolean {
  return (
    e instanceof ApiHttpError &&
    e.status === 400 &&
    (e.code === 'invalid_cursor' || e.code === 'cursor_filter_mismatch')
  )
}

export interface UseRunsHistory {
  /* 输入 / 查询条件 */
  histKind: Ref<HistKind>
  histFrom: Ref<string>
  histTo: Ref<string>
  keyword: Ref<string>
  /** 立即应用已 debounce 的关键词（RunsSearchInput 已等 240ms）：只发一次请求，不走 keyword watcher 的二次防抖 */
  applyKeyword: (value: string) => void
  statusFilter: Ref<HistStatusFilter>
  /* 列表状态 */
  hist: Ref<HistoryItem[]>
  histBusy: Ref<boolean>
  /** 轻量刷新中（keyword 筛选请求在途但保留旧列表，不闪整页 .hwait） */
  histRefreshing: Ref<boolean>
  /** 输入中的筛选尚未应用（防抖/请求在途）；输入事件只改这个 bool，不做全量计算 */
  histSearchPending: ComputedRef<boolean>
  /** 每次「新查询结果已应用」（非加载更多）递增 → 虚拟列表回顶/重置滚动 */
  histResetSeq: Ref<number>
  histLoadingMore: Ref<boolean>
  histLoaded: Ref<boolean>
  histErr: Ref<string>
  histMoreErr: Ref<string>
  histPages: Ref<number>
  histStreams: Ref<HistStream[]>
  histCaps: Ref<string[]>
  histFrom0: Ref<string>
  histTo0: Ref<string>
  histAutoPaused: Ref<boolean>
  /* cursor / 降级状态（供模板与证据断言） */
  histMode: Ref<RunsHistoryMode>
  histLegacyReason: Ref<RunsHistoryLegacyReason>
  histNotice: Ref<string>
  histSourceUnavailable: Ref<boolean>
  histTotal: Ref<number | null>
  histNextCursor: Ref<string | null>
  histCursorHasMore: Ref<boolean>
  histQuery0: Ref<HistQuery | null>
  /* 派生 */
  histFilterActive: ComputedRef<boolean>
  histFilterOn: ComputedRef<boolean>
  histFiltered: ComputedRef<HistoryItem[]>
  /** R7：轻量 group 元数据（{key,label,day,count} 与 group entry 同对象；无 items 全量引用数组） */
  histGroups: ComputedRef<RunsHistoryGroupEntry[]>
  /* Round6 全链路增量 session：稳定 entries 数组 + revision/transition + 诊断 */
  histEntries: Ref<RunsHistoryVirtualEntry[]>
  histEntriesRevision: Ref<number>
  histEntriesTransition: Ref<RunsEntriesTransition | null>
  histSessionDiagnostics: Ref<RunsSessionDiagnostics>
  histRowCount: ComputedRef<number>
  histExpandedKey: Ref<string | null>
  setHistExpandedKey: (key: string | null) => void
  histHasKey: (key: string) => boolean
  /** R7：原始 session（非响应式；供虚拟列表只读权威索引/诊断，不复制同义 Map/rowKeys） */
  histSession: RunsHistorySession
  histHasMore: ComputedRef<boolean>
  histAllDone: ComputedRef<boolean>
  histOldestDay: ComputedRef<string>
  histEmptyHint: ComputedRef<string>
  quickOn: ComputedRef<number>
  counts: ComputedRef<{ table: number; view: number; chain: number }>
  /* 动作 */
  loadHist: (opts?: { silent?: boolean; keepNotice?: boolean }) => Promise<void>
  loadMoreHist: () => Promise<void>
  reloadHist: () => void
  setKind: (kind: HistKind) => void
  quick: (days: number) => void
  pickQuick: (days: number) => void
  clearHistFilters: () => void
  useLegacyFallback: () => void
  segCount: (kind: HistKind) => number | null
  dispose: () => void
}

export function useRunsHistory(options: UseRunsHistoryOptions = {}): UseRunsHistory {
  const pageSize = options.pageSize ?? HIST_PAGE
  const fetchCursor: RunsHistoryCursorFetcher =
    options.fetchCursor ?? ((params, init) => api.runs.allCursor(params, init))
  const fetchLegacy: RunsHistoryLegacyFetcher =
    options.fetchLegacy ??
    (async (from, to, kind, limit) => {
      const out = await api.runs.all(from, to, kind, limit)
      return Array.isArray(out.items) ? out.items : []
    })

  const today = isoDay(new Date())
  const histKind = ref<HistKind>(options.initialKind ?? 'all')
  const histFrom = ref(options.initialFrom ?? isoDay(new Date(Date.now() - 6 * 86400000)))
  const histTo = ref(options.initialTo ?? today)
  const keyword = ref('')
  const statusFilter = ref<HistStatusFilter>('all')
  /** legacy 本地过滤用的防抖后关键词（cursor 模式不使用；服务端筛选由 keyword 经防抖触发请求） */
  const legacyKeyword = ref('')

  // 只读历史数据：shallowRef（数组替换触发更新）；item 对象不再被深度代理（cursor 合并复用旧 item 引用）
  const hist = shallowRef<HistoryItem[]>([])
  const histBusy = ref(false)
  const histRefreshing = ref(false)
  const histResetSeq = ref(0)
  const histLoadingMore = ref(false)
  const histLoaded = ref(false)
  const histErr = ref('')
  const histMoreErr = ref('')
  const histPages = ref(0)
  const histStreams = ref<HistStream[]>([])
  const histCaps = ref<string[]>([])
  /** 首次加载成功后冻结的查询范围：加载更多 / 静默刷新都以它为准 */
  const histFrom0 = ref('')
  const histTo0 = ref('')
  const histAutoPaused = ref(false)

  const histMode = ref<RunsHistoryMode>('pending')
  const histLegacyReason = ref<RunsHistoryLegacyReason>('')
  const histNotice = ref('')
  const histSourceUnavailable = ref(false)
  const histTotal = ref<number | null>(null)
  const histNextCursor = ref<string | null>(null)
  const histCursorHasMore = ref(false)
  /** 当前已成功加载到列表里的完整筛选条件（加载更多必须复用它，不能读输入框中间值） */
  const histQuery0 = ref<HistQuery | null>(null)

  /* ---------------------- Round6：全链路增量 session ---------------------- */
  const session = new RunsHistorySession()
  const histEntries = shallowRef<RunsHistoryVirtualEntry[]>(session.entries)
  const histEntriesRevision = ref(0)
  const histEntriesTransition = shallowRef<RunsEntriesTransition | null>(null)
  const histSessionDiagnostics = ref<RunsSessionDiagnostics>(session.getDiagnostics())
  const histExpandedKey = ref<string | null>(null)
  const histRowCount = computed(() => {
    void histEntriesRevision.value
    return session.rowCount
  })
  let sessionDiagHandle: { version: number; snapshot: () => RunsSessionDiagnostics } | null = null
  function publishSession(tr: RunsEntriesTransition | null = session.lastTransition): void {
    histEntries.value = session.entries
    histEntriesRevision.value = session.revision
    histEntriesTransition.value = tr
    histSessionDiagnostics.value = session.getDiagnostics()
    if (histExpandedKey.value !== session.expandedKey) histExpandedKey.value = session.expandedKey
  }
  function setHistExpandedKey(key: string | null): void {
    const tr = session.setExpandedKey(key)
    if (tr) publishSession(tr)
    else if (histExpandedKey.value !== session.expandedKey) histExpandedKey.value = session.expandedKey
  }
  function histHasKey(key: string): boolean {
    return session.hasKey(key)
  }
  function installSessionDiag(): void {
    if (typeof window === 'undefined') return
    sessionDiagHandle = Object.freeze({ version: 1, snapshot: () => session.getDiagnostics() })
    ;(window as unknown as Record<string, unknown>).__D2X_RUNS_SESSION__ = sessionDiagHandle
  }
  function uninstallSessionDiag(): void {
    if (typeof window === 'undefined' || !sessionDiagHandle) return
    const w = window as unknown as Record<string, unknown>
    if (w.__D2X_RUNS_SESSION__ === sessionDiagHandle) delete w.__D2X_RUNS_SESSION__
    sessionDiagHandle = null
  }

  let histGen = 0
  let abortCtrl: AbortController | null = null
  let filterTimer: ReturnType<typeof setTimeout> | null = null
  let suppressKeywordWatcher = false
  const stopHandles: (() => void)[] = []

  function clearFilterTimer(): void {
    if (filterTimer) {
      clearTimeout(filterTimer)
      filterTimer = null
    }
  }

  function abortInFlight(): void {
    if (abortCtrl) {
      abortCtrl.abort()
      abortCtrl = null
    }
  }

  function clearList(): void {
    const tr = session.clear('clear')
    hist.value = session.items
    histEntries.value = session.entries
    histExpandedKey.value = null
    publishSession(tr)
    histStreams.value = []
    histCaps.value = []
    histPages.value = 0
    histNextCursor.value = null
    histCursorHasMore.value = false
    histTotal.value = null
    histQuery0.value = null
  }

  function resetQueryErrorState(message: string): void {
    histGen += 1
    abortInFlight()
    clearFilterTimer()
    histBusy.value = false
    histRefreshing.value = false
    histLoadingMore.value = false
    histErr.value = message
    histMoreErr.value = ''
    histLoaded.value = false
    histSourceUnavailable.value = false
    clearList()
  }

  /* ------------------------------ 派生状态 ------------------------------ */

  const counts = computed(() => {
    void histEntriesRevision.value
    const c = { table: 0, view: 0, chain: 0 }
    for (const h of hist.value) c[h.kind]++
    return c
  })

  function segCount(k: HistKind): number | null {
    if (histKind.value === 'all') return k === 'all' ? hist.value.length : counts.value[k]
    return k === histKind.value ? hist.value.length : null
  }

  const histFilterActive = computed(() => keyword.value.trim().length > 0 || statusFilter.value !== 'all')

  /**
   * 搜索输入与列表结果分离：输入期间只更新这个轻量 bool（防抖等待 / 请求在途），
   * 不做全量 filter/group/格式化；列表仍保留上次已应用结果，轻量 pending 提示由模板显示。
   */
  const histSearchPending = computed(() => {
    if (histMode.value === 'legacy') return keyword.value.trim() !== legacyKeyword.value
    if (!histLoaded.value) return false
    if (histRefreshing.value) return true
    const q = histQuery0.value
    if (!q) return false
    return keyword.value.trim() !== q.keyword || statusFilter.value !== q.status
  })

  /**
   * 当前输入框里的筛选条件是否已经被服务端结果应用。
   * cursor 模式下 keyword 有 240ms 防抖、状态切换也要等新响应；期间不能显示
   * 「筛选后 N 条」——那是旧列表的条数，容易让用户以为新筛选已经生效。
   * 旧接口降级路径仍然是本地过滤，立即生效。
   */
  const histFiltersApplied = computed(() => {
    if (histMode.value === 'legacy') return keyword.value.trim() === legacyKeyword.value
    if (!histLoaded.value) return false
    const q = histQuery0.value
    if (!q) return false
    return q.keyword === keyword.value.trim() && q.status === statusFilter.value
  })

  const histFilterOn = computed(() => histFilterActive.value && histFiltersApplied.value)

  const histFiltered = computed<HistoryItem[]>(() => {
    // legacy：状态立即生效、关键词 240ms 防抖后本地过滤（避免大列表每键全量 filter）；cursor：服务端已筛选。
    if (histMode.value === 'legacy') return filterHistory(hist.value, legacyKeyword.value, statusFilter.value)
    // cursor 模式：状态/关键字已下推服务端；列表内容就是当前筛选结果，不再本地二次过滤。
    return hist.value
  })

  // Round6：cursor/legacy 的 groups 统一来自 session（legacy 通过下面的同步 watcher reset；
  // cursor reset/append 由 loadHist/loadMoreHist 直接更新 session），避免每次重算 groupHistory 全量。
  const histGroups = computed<RunsHistoryGroupEntry[]>(() => {
    void histEntriesRevision.value
    return session.groups
  })

  // legacy 本地筛选（状态/关键词/旧接口加载更多）仍走 filterHistory/mergeHistory 旧逻辑；
  // 结果同步进 session（这是 reset，不是 cursor append 快路径），UI/虚拟列表统一读 session entries。
  watch(
    [histFiltered, histMode] as const,
    () => {
      if (histMode.value !== 'legacy') return
      const tr = session.resetFiltered(histFiltered.value, 'legacy-filter', histExpandedKey.value)
      histEntries.value = session.entries
      histEntriesTransition.value = tr
      histEntriesRevision.value = session.revision
      histSessionDiagnostics.value = session.getDiagnostics()
      if (histExpandedKey.value !== session.expandedKey) histExpandedKey.value = session.expandedKey
    },
    { flush: 'sync' },
  )

  const histHasMore = computed(() => {
    if (!histLoaded.value) return false
    if (histMode.value === 'cursor') return histCursorHasMore.value
    return histStreams.value.some((s) => !s.done)
  })

  const histAllDone = computed(() => {
    if (!histLoaded.value) return false
    if (histMode.value === 'cursor') return !histCursorHasMore.value
    return histStreams.value.length > 0 && !histStreams.value.some((s) => !s.done)
  })

  const histOldestDay = computed(() => {
    void histEntriesRevision.value
    let min = ''
    for (const h of hist.value) {
      const d = (h.started_at || '').slice(0, 10)
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && (!min || d < min)) min = d
    }
    return min
  })

  const histEmptyHint = computed(() => {
    const range = `${histFrom0.value || histFrom.value} ~ ${histTo0.value || histTo.value}`
    const base = `当前范围 ${range}，类型：${kindLabel(histKind.value)}。可以放宽日期或切回「全部」。`
    if (histMode.value === 'cursor') {
      if (histFilterActive.value) {
        return `当前筛选条件下没有记录（状态与关键字由服务端筛选，覆盖所选日期范围的全部记录）。${base}`
      }
      if (histKind.value === 'view') {
        return base + ' 新游标接口只在 Doris 视图源可用时返回结果；能显示空态说明本次查询没有视图同步记录。'
      }
      return base
    }
    if (histKind.value === 'view') {
      return base + ' 视图同步来自 Doris 的 tasks()：Doris 不可达时后端只记日志并返回空，未必是真的没有记录。'
    }
    return base
  })

  const quickOn = computed(() => {
    const nowToday = isoDay(new Date())
    if (histTo.value !== nowToday) return 0
    for (const d of [1, 7, 30]) {
      if (histFrom.value === isoDay(new Date(Date.now() - (d - 1) * 86400000))) return d
    }
    return 0
  })

  /* ------------------------------ 加载：cursor / legacy ------------------------------ */

  async function runLegacy(gen: number, query: HistQuery, silent: boolean): Promise<void> {
    legacyKeyword.value = query.keyword
    try {
      const res = await pullHistoryPage(initialStreams(query.from, query.to, query.kind), query.from, fetchLegacy)
      if (gen !== histGen) return
      hist.value = res.items
      histStreams.value = res.streams
      histCaps.value = res.capped
      histPages.value = 1
      histFrom0.value = query.from
      histTo0.value = query.to
      histNextCursor.value = null
      histCursorHasMore.value = false
      histTotal.value = null
      histQuery0.value = { ...query }
      histLoaded.value = true
      histBusy.value = false
      histRefreshing.value = false
      histSourceUnavailable.value = false
      if (!silent) histResetSeq.value += 1
      if (!silent) {
        options.notify?.(
          `同步历史：已加载 ${res.items.length} 条，${kindLabel(query.kind)}，范围 ${query.from} 至 ${query.to}（旧接口按天回退）`,
        )
      }
    } catch (e) {
      if (gen !== histGen || isAbortError(e)) return
      if (silent) return
      histBusy.value = false
      histRefreshing.value = false
      histLoaded.value = false
      histSourceUnavailable.value = false
      clearList()
      histErr.value = errText(e, '同步历史加载失败，请稍后重试')
    }
  }

  async function loadHist(opts: { silent?: boolean; keepNotice?: boolean; keepList?: boolean } = {}): Promise<void> {
    const silent = !!opts.silent
    // keepNotice：游标被拒后自动回第一页时，保留「已自动重查」的提示到新结果回来之后。
    const keepNotice = !!opts.keepNotice
    // keepList：keyword 筛选请求在途时保留旧列表（轻量 loading，不闪整页 .hwait）；首次/类型/日期/状态切换仍清空。
    const keepList = !silent && !!opts.keepList && histMode.value === 'cursor' && histLoaded.value
    if (silent) {
      if (histBusy.value) return // 正在重置加载，结果本身就是最新的
      if (!histLoaded.value) return // 还没成功加载过（错误态），不自动顶掉
      if (histLoadingMore.value || histPages.value > 1) {
        histAutoPaused.value = true
        return
      }
    } else {
      histAutoPaused.value = false
      clearFilterTimer()
    }

    const from = histFrom.value
    const to = histTo.value
    const kind = histKind.value
    if (!isDay(from) || !isDay(to)) {
      if (silent) return
      resetQueryErrorState('请选择完整的起止日期（格式 YYYY-MM-DD）。')
      return
    }
    if (from > to) {
      if (silent) return
      resetQueryErrorState('起始日期不能晚于结束日期，请调整后再查询。')
      return
    }

    // 静默刷新（自动刷新）在 cursor 模式下沿用「当前已生效」的条件，避免把用户输入到一半
    // 的筛选词带进去；非静默查询使用当前输入条件并重置 cursor。
    let query: HistQuery
    if (silent && histMode.value === 'cursor' && histQuery0.value) {
      query = { ...histQuery0.value }
    } else {
      query = histQueryOf(kind, from, to, statusFilter.value, keyword.value)
    }

    const gen = ++histGen
    abortInFlight()
    abortCtrl = new AbortController()
    const { signal } = abortCtrl
    histErr.value = ''
    histMoreErr.value = ''
    histSourceUnavailable.value = false

    if (!silent) {
      histBusy.value = true
      histLoadingMore.value = false
      if (histMode.value !== 'legacy' && !keepNotice) {
        histLegacyReason.value = ''
        histNotice.value = ''
      }
      if (keepList) {
        histRefreshing.value = true
      } else {
        histLoaded.value = false
        histCaps.value = []
        histRefreshing.value = false
        clearList()
      }
      options.onQueryApplied?.({ kind, from, to })
    }

    if (histMode.value === 'legacy') {
      await runLegacy(gen, query, silent)
      return
    }

    let page: PageResponse<HistoryItem>
    try {
      page = await fetchCursor(histCursorRequest(query, null, pageSize), { signal })
    } catch (e) {
      if (gen !== histGen || isAbortError(e)) return
      if (isSourceUnavailableError(e)) {
        if (silent) return // 自动刷新失败：保留已看到的列表，下一轮再试
        histMode.value = 'cursor'
        histSourceUnavailable.value = true
        histBusy.value = false
        histRefreshing.value = false
        histLoaded.value = false
        histErr.value = sourceUnavailableText(e)
        return
      }
      if (silent) return
      histBusy.value = false
      histRefreshing.value = false
      histLoaded.value = false
      histSourceUnavailable.value = false
      clearList()
      histErr.value = errText(e, '同步历史加载失败，请稍后重试')
      return
    }
    if (gen !== histGen) return

    if (page.legacy) {
      // 旧后端：显式降级到按天回退。不把旧响应的 has_more=false 当已到末页。
      histMode.value = 'legacy'
      histLegacyReason.value = 'legacy-response'
      histNotice.value = LEGACY_RESPONSE_NOTICE
      clearFilterTimer()
      histRefreshing.value = false
      if (!silent) histBusy.value = true
      await runLegacy(gen, query, silent)
      return
    }

    histMode.value = 'cursor'
    if (!keepNotice) {
      histLegacyReason.value = ''
      histNotice.value = ''
    }
    // Round6：新查询 reset 一次 O(N) 构建 session groups/entries；不再 mergeHistoryCursorPage 全量复制
    const resetTr = session.reset(page.items, { reason: 'query', expandedKey: histExpandedKey.value, queryGeneration: gen })
    hist.value = session.items
    histEntries.value = session.entries
    histExpandedKey.value = session.expandedKey
    publishSession(resetTr)
    histNextCursor.value = page.next_cursor
    histCursorHasMore.value = page.has_more
    histTotal.value = page.total
    histStreams.value = []
    histCaps.value = []
    histPages.value = 1
    histQuery0.value = { ...query }
    histFrom0.value = query.from
    histTo0.value = query.to
    histLoaded.value = true
    histBusy.value = false
    histRefreshing.value = false
    histSourceUnavailable.value = false
    histResetSeq.value += 1
    if (!silent) {
      options.notify?.(
        `同步历史：已加载 ${hist.value.length} 条，${kindLabel(query.kind)}，范围 ${query.from} 至 ${query.to}`,
      )
    }
  }

  async function loadMoreHist(): Promise<void> {
    if (histBusy.value || histLoadingMore.value || !histLoaded.value) return

    if (histMode.value === 'cursor') {
      const cursor = histNextCursor.value
      const query = histQuery0.value
      if (!histCursorHasMore.value || !cursor || !query) return
      const gen = histGen
      // Round6 显式 append contract：取数前冻结 rowCount / session resetToken / generation；
      // 响应回来若不一致 → session 安全 fallback（不会把旧查询/乱序页拼进当前列表）。
      const expectedRowCount = session.rowCount
      const expectedResetToken = session.resetToken
      const expectedGeneration = gen
      histLoadingMore.value = true
      histMoreErr.value = ''
      histSourceUnavailable.value = false
      const ac = new AbortController()
      abortCtrl = ac
      let resetForInvalidCursor = false
      try {
        const page = await fetchCursor(histCursorRequest(query, cursor, pageSize), { signal: ac.signal })
        if (gen !== histGen) return
        if (page.legacy) {
          histMoreErr.value = '后端返回了旧格式响应，无法继续游标翻页；请点击「重新查询」（将降级为旧接口）。'
          return
        }
        // 防呆：has_more=true 但游标没有前进会让「加载更多」反复取同一页。
        if (page.has_more && (!page.next_cursor || page.next_cursor === cursor)) {
          histMoreErr.value = '后端返回的翻页游标没有前进（has_more=true 但 next_cursor 未变化），已停止加载以免重复请求。'
          return
        }
        // Round6：只把 incoming page 交给 session（正常 append O(page)，不复制/扫描旧历史）
        const appendResult = session.appendPage(page.items, {
          expectedRowCount,
          expectedResetToken,
          expectedGeneration,
        })
        hist.value = session.items // append 时同一稳定数组；fallback/reset 时为新数组
        histEntries.value = session.entries
        histExpandedKey.value = session.expandedKey
        publishSession(appendResult.transition)
        histNextCursor.value = page.next_cursor
        histCursorHasMore.value = page.has_more
        if (page.total !== null) histTotal.value = page.total
        histPages.value += 1
        options.notify?.(`已加载更早记录，当前共 ${hist.value.length} 条`)
      } catch (e) {
        if (gen !== histGen || isAbortError(e)) return
        if (isCursorRejected(e)) {
          resetForInvalidCursor = true
          histNotice.value = CURSOR_RESET_NOTICE
        } else if (isSourceUnavailableError(e)) {
          histSourceUnavailable.value = true
          histMoreErr.value = sourceUnavailableText(e)
        } else {
          histMoreErr.value = errText(e, '加载更早记录失败')
        }
      } finally {
        if (gen === histGen) histLoadingMore.value = false
      }
      // 游标被服务端拒绝（失效/与筛选不匹配）：自动回第一页重新查询；否则保留旧列表与游标可重试。
      if (resetForInvalidCursor && gen === histGen) void loadHist({ keepNotice: true })
      return
    }

    if (!histStreams.value.some((s) => !s.done)) return
    const gen = histGen
    histLoadingMore.value = true
    histMoreErr.value = ''
    try {
      const res = await pullHistoryPage(histStreams.value, histFrom0.value, fetchLegacy)
      if (gen !== histGen) return // 期间改了筛选：丢弃旧范围的更早记录
      hist.value = mergeHistory(hist.value, res.items)
      histStreams.value = res.streams
      histCaps.value = res.capped
      histPages.value += 1
      options.notify?.(`已加载更早记录，当前共 ${hist.value.length} 条`)
    } catch (e) {
      if (gen !== histGen) return
      histMoreErr.value = errText(e, '加载更早记录失败')
    } finally {
      if (gen === histGen) histLoadingMore.value = false
    }
  }

  function reloadHist(): void {
    void loadHist()
  }

  function setKind(k: HistKind): void {
    histKind.value = k
    histAutoPaused.value = false
    void loadHist()
  }

  function quick(days: number): void {
    histTo.value = isoDay(new Date())
    histFrom.value = isoDay(new Date(Date.now() - (days - 1) * 86400000))
    void loadHist()
  }

  function pickQuick(days: number): void {
    quick(days)
  }

  function clearHistFilters(): void {
    if (histMode.value === 'legacy') {
      clearFilterTimer()
      legacyKeyword.value = ''
      histResetSeq.value += 1
    }
    keyword.value = ''
    statusFilter.value = 'all'
    // cursor 模式下由 watch 触发重查；legacy 模式立即清除本地过滤。
  }

  /**
   * 搜索输入组件已做 240ms debounce + IME composition 处理后调用：立即把 keyword 应用到查询并发起一次请求。
   * 抑制 keyword watcher，避免二次 240ms 防抖/重复请求；keepList 轻量 loading/Abort/generation/cursor reset 语义保持。
   */
  function applyKeyword(value: string): void {
    const v = String(value ?? '').trim()
    clearFilterTimer()
    if (keyword.value === v) return
    suppressKeywordWatcher = true
    keyword.value = v
    suppressKeywordWatcher = false
    if (histMode.value === 'legacy') {
      legacyKeyword.value = v
      histResetSeq.value += 1
      return
    }
    void loadHist({ keepList: histLoaded.value })
  }

  /** 明确由用户触发的降级：仅用于 503 source_unavailable 后的显式选择。 */
  function useLegacyFallback(): void {
    if (histLoadingMore.value) return
    clearFilterTimer()
    histMode.value = 'legacy'
    histLegacyReason.value = 'source-unavailable'
    histNotice.value = SOURCE_FALLBACK_NOTICE
    histSourceUnavailable.value = false
    histAutoPaused.value = false
    void loadHist()
  }

  // cursor 模式下状态/关键字变化由服务端重新筛选：重置游标、回到第 1 页。
  // 状态按钮立即生效；关键字 240ms 防抖。keyword 触发的请求在途时保留旧列表（keepList 轻量 loading），
  // 状态切换/类型/日期变化仍清空旧列表（避免旧数据冒充新条件）。
  // legacy 路径不发请求；状态立即本地过滤，关键词同样 240ms 防抖后本地过滤（大列表输入不再每键全量 filter）。
  stopHandles.push(
    watch(
      [statusFilter, keyword] as const,
      (next, prev) => {
        if (suppressKeywordWatcher) return
        clearFilterTimer()
        const statusChanged = next[0] !== prev[0]
        if (histMode.value === 'legacy') {
          if (statusChanged) {
            legacyKeyword.value = keyword.value.trim()
            histResetSeq.value += 1
          }
          if (keyword.value.trim() !== legacyKeyword.value) {
            filterTimer = setTimeout(() => {
              filterTimer = null
              if (histMode.value !== 'legacy') return
              legacyKeyword.value = keyword.value.trim()
              histResetSeq.value += 1
            }, HIST_SEARCH_DEBOUNCE_MS)
          }
          return
        }
        const keepList = !statusChanged && histLoaded.value
        filterTimer = setTimeout(
          () => {
            filterTimer = null
            if (histMode.value === 'legacy') return
            void loadHist({ keepList: keepList && histLoaded.value })
          },
          statusChanged ? 0 : HIST_SEARCH_DEBOUNCE_MS,
        )
      },
      { flush: 'sync' },
    ),
  )

  function dispose(): void {
    clearFilterTimer()
    stopHandles.splice(0).forEach((stop) => stop())
    histGen += 1
    abortInFlight()
    uninstallSessionDiag()
    session.release()
  }
  if (getCurrentInstance()) {
    onMounted(installSessionDiag)
    onBeforeUnmount(dispose)
  }

  return {
    histKind,
    histFrom,
    histTo,
    keyword,
    applyKeyword,
    statusFilter,
    hist,
    histBusy,
    histRefreshing,
    histSearchPending,
    histResetSeq,
    histLoadingMore,
    histLoaded,
    histErr,
    histMoreErr,
    histPages,
    histStreams,
    histCaps,
    histFrom0,
    histTo0,
    histAutoPaused,
    histMode,
    histLegacyReason,
    histNotice,
    histSourceUnavailable,
    histTotal,
    histNextCursor,
    histCursorHasMore,
    histQuery0,
    histFilterActive,
    histFilterOn,
    histFiltered,
    histGroups,
    histEntries,
    histEntriesRevision,
    histEntriesTransition,
    histSessionDiagnostics,
    histRowCount,
    histExpandedKey,
    setHistExpandedKey,
    histHasKey,
    histSession: session,
    histHasMore,
    histAllDone,
    histOldestDay,
    histEmptyHint,
    quickOn,
    counts,
    loadHist,
    loadMoreHist,
    reloadHist,
    setKind,
    quick,
    pickQuick,
    clearHistFilters,
    useLegacyFallback,
    segCount,
    dispose,
  }
}
