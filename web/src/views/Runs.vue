<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { announce } from '../lib/live'
import { api, fmtNum as fmtInt, fmtTime, statusPill, type HistoryItem, type RunRow } from '../api'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import AppIcon from '../components/AppIcon.vue'
import CompareSheet from '../components/CompareSheet.vue'
import HistoryDetail from '../components/HistoryDetail.vue'
import {
  HIST_DAY_CAP, HIST_KINDS, HIST_PAGE, HIST_STATUS_FILTERS, KIND_ICON, KIND_LABEL, KIND_SHORT,
  durText, durTitle, errText, filterHistory, groupHistory, histClock, histDur, histDurSec, histStatus,
  histWhat, historyKey, initialStreams, isDay, isoDay, kindLabel, mergeHistory, pullHistoryPage, triggerLabel,
  type HistKind, type HistStatusFilter, type HistStream,
} from '../lib/runs'

/* ============================== 顶部概览 ============================== */
// 今日表同步直接从前 100 条运行里数（/api/runs 没有日期筛选，也没有总数）；
// 今日视图同步单独查 Doris 的 tasks。口径写在卡片底部，不把局部统计说成全量。
const viewStat = ref<{ ok: number; fail: number; slow?: HistoryItem; capped: boolean; err: string }>({
  ok: 0, fail: 0, capped: false, err: '',
})
const viewStatLoading = ref(false)

async function loadViewStat() {
  const d = isoDay(new Date())
  viewStatLoading.value = true
  try {
    const out = await api.runs.all(d, d, 'view', HIST_DAY_CAP)
    const items = out.items
    const ok = items.filter(x => x.status === 'SUCCESS' || x.status === 'SUCCEEDED').length
    const fail = items.filter(x => x.status === 'FAILED').length
    let slow: HistoryItem | undefined
    for (const x of items) {
      if (x.status !== 'SUCCESS' && x.status !== 'SUCCEEDED') continue
      if (!slow || (x.ms || 0) > (slow.ms || 0)) slow = x
    }
    viewStat.value = {
      ok, fail, slow: fail ? undefined : slow,
      capped: items.length >= HIST_DAY_CAP,
      err: '',
    }
  } catch (e) {
    // 概览失败不遮挡下面的运行记录与历史，只在概览位置说明
    viewStat.value = { ok: 0, fail: 0, capped: false, err: errText(e, '视图统计暂不可用') }
  } finally {
    viewStatLoading.value = false
  }
}

/* ============================== 同步历史 ============================== */
const histKind = ref<HistKind>('all')
const histFrom = ref(isoDay(new Date(Date.now() - 6 * 86400000)))
const histTo = ref(isoDay(new Date()))
const hist = ref<HistoryItem[]>([])
const histBusy = ref(false)
const histLoadingMore = ref(false)
const histLoaded = ref(false)
const histErr = ref('')
const histMoreErr = ref('')
const histPages = ref(0)
const histStreams = ref<HistStream[]>([])
const histCaps = ref<string[]>([])
/** 首次加载成功后冻结的查询范围：加载更多 / 静默刷新都以它为准，不受输入框里改到一半的值影响 */
const histFrom0 = ref('')
const histTo0 = ref('')
/** 有运行状态变化，但列表正被翻阅（已翻多批或正在加载更多）→ 暂停自动刷新，提示手动刷新 */
const histAutoPaused = ref(false)
/** 状态 / 关键字筛选（仅作用于已加载记录，接口没有对应参数） */
const keyword = ref('')
const statusFilter = ref<HistStatusFilter>('all')
const histDetail = ref<HistoryItem | null>(null)

// 这个浏览器窗口打开之后，有表同步真的开始或结束过（轮询时发现 id/状态变了）。
// 同步历史只在进入页面、改筛选、以及这个信号为真时重拉；定时重拉会和顶部概览互相拖慢，
// 还会让滚动位置乱跳。
const syncBusy = ref(false)
const syncDirty = ref(false)

let histGen = 0

type HistFetcher = (from: string, to: string, kind: HistoryItem['kind'], limit: number) => Promise<HistoryItem[]>
// 后端 kind=all 不含 chain，所以「全部」要按源分别查再合并（见 lib/runs.ts 顶部注释）
const fetchHist: HistFetcher = async (from, to, kind, limit) => {
  const out = await api.runs.all(from, to, kind, limit)
  return Array.isArray(out.items) ? out.items : []
}

// URL 里带着 kind/from/to：刷新、收藏、把链接发给同事都能回到当前视图
const route = useRoute()
const router = useRouter()
{
  const q = route.query
  if (typeof q.kind === 'string' && (HIST_KINDS as readonly string[]).includes(q.kind)) histKind.value = q.kind as HistKind
  if (typeof q.from === 'string' && isDay(q.from)) histFrom.value = q.from
  if (typeof q.to === 'string' && isDay(q.to)) histTo.value = q.to
}
function syncUrl() {
  const q: Record<string, string> = {}
  for (const [k, v] of Object.entries(route.query)) if (typeof v === 'string') q[k] = v
  if (q.kind === histKind.value && q.from === histFrom.value && q.to === histTo.value) return
  q.kind = histKind.value
  q.from = histFrom.value
  q.to = histTo.value
  void router.replace({ query: q })
}

/**
 * 重置加载（手动查询 / 切类型 / 换日期 / 快捷区间 / 加载更多出错后的重来）。
 * silent=true 时用于自动刷新：保留当前列表直到新结果回来，不闪「查询中」，
 * 并且当列表已经翻过多批或正在加载更多时只挂起提示，绝不把游标和滚动位置重置。
 */
async function loadHist(opts: { silent?: boolean } = {}) {
  const silent = !!opts.silent
  if (silent) {
    if (histBusy.value) return // 正在重置加载，结果本身就是最新的
    if (!histLoaded.value) return // 还没成功加载过（错误态），不自动顶掉
    if (histLoadingMore.value || histPages.value > 1) { histAutoPaused.value = true; return }
  } else {
    histAutoPaused.value = false
  }

  const from = histFrom.value
  const to = histTo.value
  const kind = histKind.value
  if (!isDay(from) || !isDay(to)) {
    if (silent) return
    histGen++
    histBusy.value = false
    histLoadingMore.value = false
    histErr.value = '请选择完整的起止日期（格式 YYYY-MM-DD）。'
    histLoaded.value = false
    hist.value = []
    histStreams.value = []
    histCaps.value = []
    histPages.value = 0
    histMoreErr.value = ''
    return
  }
  if (from > to) {
    if (silent) return
    histGen++
    histBusy.value = false
    histLoadingMore.value = false
    histErr.value = '起始日期不能晚于结束日期，请调整后再查询。'
    histLoaded.value = false
    hist.value = []
    histStreams.value = []
    histCaps.value = []
    histPages.value = 0
    histMoreErr.value = ''
    return
  }

  const gen = ++histGen
  histErr.value = ''
  histMoreErr.value = ''
  if (!silent) {
    histBusy.value = true
    histLoaded.value = false
    hist.value = []
    histStreams.value = []
    histCaps.value = []
    histPages.value = 0
    syncUrl()
  }
  try {
    const res = await pullHistoryPage(initialStreams(from, to, kind), from, fetchHist)
    if (gen !== histGen) return // 过期响应：筛选已变，丢弃
    hist.value = res.items
    histStreams.value = res.streams
    histCaps.value = res.capped
    histPages.value = 1
    histFrom0.value = from
    histTo0.value = to
    histLoaded.value = true
    if (!silent) {
      histBusy.value = false
      // 筛选/查询是异步的，读屏用户需要「结果出来了」的提示
      announce(`同步历史：已加载 ${res.items.length} 条，${kindLabel(kind)}，范围 ${from} 至 ${to}`)
    }
  } catch (e) {
    if (gen !== histGen) return
    if (silent) return // 静默刷新失败：保留已经看到的列表，下一轮再试
    histBusy.value = false
    hist.value = []
    histStreams.value = []
    histCaps.value = []
    histPages.value = 0
    histLoaded.value = false
    histErr.value = errText(e, '同步历史加载失败，请稍后重试')
  }
}

/** 加载更早的一批（按天向前翻页；游标只在成功后更新，失败可直接重试） */
async function loadMoreHist() {
  if (histBusy.value || histLoadingMore.value || !histLoaded.value) return
  if (!histStreams.value.some(s => !s.done)) return
  const gen = histGen
  histLoadingMore.value = true
  histMoreErr.value = ''
  try {
    const res = await pullHistoryPage(histStreams.value, histFrom0.value, fetchHist)
    if (gen !== histGen) return // 期间改了筛选：丢弃旧范围的更早记录
    hist.value = mergeHistory(hist.value, res.items)
    histStreams.value = res.streams
    histCaps.value = res.capped
    histPages.value += 1
    announce(`已加载更早记录，当前共 ${hist.value.length} 条`)
  } catch (e) {
    if (gen !== histGen) return
    histMoreErr.value = errText(e, '加载更早记录失败')
  } finally {
    if (gen === histGen) histLoadingMore.value = false
  }
}

function reloadHist() {
  void loadHist()
}

const counts = computed(() => {
  const c = { table: 0, view: 0, chain: 0 }
  for (const h of hist.value) c[h.kind]++
  return c
})
/** 分段上的计数：当前视图加载了哪类就只给哪类数字，避免把「没查」显示成 0 */
function segCount(k: HistKind): number | null {
  if (histKind.value === 'all') return k === 'all' ? hist.value.length : counts.value[k]
  return k === histKind.value ? hist.value.length : null
}

function setKind(k: HistKind) {
  histKind.value = k
  histAutoPaused.value = false
  void loadHist()
}
function quick(days: number) {
  histTo.value = isoDay(new Date())
  histFrom.value = isoDay(new Date(Date.now() - (days - 1) * 86400000))
  void loadHist()
}
function pickQuick(days: number) {
  quick(days)
}
/** 当前生效的是不是某个快捷区间（1 / 7 / 30），用来点亮对应的胶囊 */
const quickOn = computed(() => {
  const today = isoDay(new Date())
  if (histTo.value !== today) return 0
  for (const d of [1, 7, 30]) {
    if (histFrom.value === isoDay(new Date(Date.now() - (d - 1) * 86400000))) return d
  }
  return 0
})

const histFilterOn = computed(() => keyword.value.trim().length > 0 || statusFilter.value !== 'all')
const histFiltered = computed(() => filterHistory(hist.value, keyword.value, statusFilter.value))
const histGroups = computed(() => groupHistory(histFiltered.value))
const histHasMore = computed(() => histLoaded.value && histStreams.value.some(s => !s.done))
const histAllDone = computed(() => histLoaded.value && histStreams.value.length > 0 && !histHasMore.value)
/** 已加载记录里最早的日期，提示「加载到哪了」 */
const histOldestDay = computed(() => {
  let min = ''
  for (const h of hist.value) {
    const d = (h.started_at || '').slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && (!min || d < min)) min = d
  }
  return min
})
function clearHistFilters() {
  keyword.value = ''
  statusFilter.value = 'all'
}
const histEmptyHint = computed(() => {
  const range = `${histFrom0.value || histFrom.value} ~ ${histTo0.value || histTo.value}`
  const base = `当前范围 ${range}，类型：${kindLabel(histKind.value)}。可以放宽日期或切回「全部」。`
  if (histKind.value === 'view') {
    return base + ' 视图同步来自 Doris 的 tasks()：Doris 不可达时后端只记日志并返回空，未必是真的没有记录。'
  }
  return base
})

/**
 * 历史行统一可点：
 *  - 表同步 → 原有的「运行详情」（可重跑 / 停止 / 看行数比对）；
 *  - 视图同步 / 变更队列 → HistoryDetail（/api/runs/all/{kind}/{id}）。
 * 旧版只给表同步和带关联运行的队列行开了入口，其余行点了没反应。
 */
function histOpen(h: HistoryItem) {
  if (h.kind === 'table') {
    // 最近 100 条里的运行用实时行补全状态；更早的用历史行本身（详情接口只认 id）
    const live = rows.value.find(r => r.id === h.id)
    void open(live || {
      id: h.id, job_name: h.job_name || h.name || '', status: h.status,
      started_at: h.started_at, finished_at: h.finished_at ?? null,
    })
    return
  }
  histDetail.value = h
}
function closeHistDetail() {
  histDetail.value = null
}
function openRunFromHistory(runId: number, jobName: string) {
  histDetail.value = null
  void open({ id: runId, job_name: jobName || '关联运行' })
}

/* ============================== 运行记录 ============================== */
const rows = ref<RunRow[]>([])
const loading = ref(false)
const runsErr = ref('')
// 运行详情弹层：detail 只放接口返回；detailRow 是「点开的那一行」，两者分开，
// 这样加载中/失败时标题和状态仍有内容，也不靠 detail 是否为 null 判断开关。
const detail = ref<any>(null)
// 详情弹层永远由一行真实运行记录打开（open() 入参要求 id），因此这里收窄为必带 id；
// 否则轮询刷新 / 重试 / 停止 / 模板里都会出现 `number | undefined`。
const detailRow = ref<(Partial<RunRow> & { id: number }) | null>(null)
// 弹层开没开必须是独立开关：关掉时把 detail 置空、detailRow 留着，
// 否则 3 秒后的轮询看到 detailRow 还在，又会把详情拉回来（关一次开一次）。
const detailOpen = ref(false)
const detailLoading = ref(false)
const detailErr = ref('')
const sheetErr = ref('')
const tab = ref<'tables' | 'log'>('tables')
const busy = ref('')
const stoppingId = ref<number | null>(null)
const cmpRun = ref<RunRow | null>(null)
let detailSeq = 0

const failedCount = computed(() =>
  detail.value ? detail.value.tables.filter((t: any) => t.status === 'FAILED' || t.status === 'STOPPED').length : 0,
)
const runStatus = computed(() => {
  const s = detail.value?.run?.status || detailRow.value?.status
  return s ? statusPill(s) : null
})
const runIsRunning = computed(() => (detail.value?.run?.status || detailRow.value?.status) === 'RUNNING')

// 轮询回来的数据如果和上一次「看得见的内容」完全一样，就不要替换数组：
// 换数组会让 Vue 重新 diff 整张表，长任务一批跑十几分钟时每次来一次都很浪费。
let lastSig = ''
function sigOf(list: RunRow[]) {
  return list.map(r => `${r.id}:${r.status}:${r.ok_tables}:${r.failed_tables}:${r.finished_at}`).join('|')
}
async function load() {
  loading.value = true
  try {
    const next = await api.runs.list(100)
    const sig = sigOf(next)
    if (sig !== lastSig) {
      // 有新的运行、或有运行换了状态 —— 同步历史该跟上（首次加载不算「变化」）
      const prev = new Map(rows.value.map(r => [r.id, r.status]))
      const changed = prev.size > 0 && next.some(r => prev.get(r.id) !== r.status)
      if (changed) syncDirty.value = true
      rows.value = next
      lastSig = sig
    }
    runsErr.value = ''
  } catch (e) {
    // 不清空已有 rows：保留上次结果并在上方提示，下一次轮询/手动刷新会恢复
    runsErr.value = errText(e, '运行记录加载失败')
  } finally {
    loading.value = false
    // 每次拉完都重新决定要不要继续轮询（stop / 重跑之后状态会变）
    maybePoll()
  }
}
function reloadRuns() {
  void load()
}
function reloadAll() {
  void loadViewStat()
  void load()
  if (!histBusy.value && !histLoadingMore.value) void loadHist()
}

// 有运行中的记录时每 3 秒自动刷新，全跑完就停。
let timer: ReturnType<typeof setTimeout> | null = null
let viewTimer: ReturnType<typeof setInterval> | null = null
let histTimer: ReturnType<typeof setInterval> | null = null
function maybePoll() {
  if (timer) { clearTimeout(timer); timer = null }
  if (rows.value.some(r => r.status === 'RUNNING')) timer = setTimeout(tick, 3000)
}
async function tick() {
  // 浏览器最小化 / 切到别的标签页时别再拉数据
  if (document.visibilityState === 'hidden') { maybePoll(); return }
  await load()
  // 只在弹层真的开着时刷新它 —— 这就是那个「关了又自己打开」的根因
  if (detailOpen.value && detailRow.value) {
    const id = detailRow.value.id
    const fresh = rows.value.find(x => x.id === id)
    if (fresh) detailRow.value = fresh
    // 当前有重跑/停止请求在途时先不刷新，避免旧响应把界面改回去
    if (!busy.value) {
      if (timer) { clearTimeout(timer); timer = null }
      await fetchDetail(id, { silent: true })
    }
  }
  maybePoll()
}
function onVisible() {
  if (document.visibilityState !== 'visible') return
  maybePoll()
  void loadViewStat()
  // 切回来时补一次：离开期间很可能有同步跑完了。
  // 已翻过多批或正在加载更多时不重置列表，挂起提示让用户决定。
  if (syncDirty.value || syncBusy.value) {
    if (!histBusy.value && !histLoadingMore.value && histLoaded.value && histPages.value > 1) {
      histAutoPaused.value = true
    } else if (!histBusy.value && !histLoadingMore.value) {
      void loadHist(histLoaded.value ? { silent: true } : {})
    }
    void load()
  }
}
/**
 * 焦点兜底：点击「停止/重跑」后原按钮会被移除或替换，焦点可能掉到 body 上。
 * v-sheet 的 Esc/Tab 监听挂在 overlay 自身上，焦点不在里面就收不到键盘事件；
 * 这里在 document 上兜底关闭（焦点在弹层内时指令已处理并阻止冒泡，不会双触发）。
 */
function onDocKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented || !detailOpen.value) return
  // 确认框 / 对账 / 历史详情等其它弹层开着时交给它们处理
  if (document.querySelector('.overlay:not(.run-overlay)')) return
  close()
}
/** 异步刷新后若焦点掉到弹层外，把它收回运行弹层（.sheet 可聚焦） */
function keepRunFocus() {
  void nextTick(() => {
    if (!detailOpen.value) return
    const el = document.querySelector<HTMLElement>('.run-sheet')
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true })
  })
}
onMounted(() => {
  void loadViewStat()
  void loadHist()
  void load()
  document.addEventListener('keydown', onDocKey)
  document.addEventListener('visibilitychange', onVisible)
  // 视图同步统计是 Doris 自己在刷，跟运行记录无关，自己每分钟看一眼
  viewTimer = setInterval(() => {
    if (document.visibilityState === 'visible') void loadViewStat()
  }, 60000)
  // 同步历史跟着「有运行开始 / 结束」走：跑着时每 15 秒看一次，跑完再补一次，
  // 空闲时不重拉。已翻过多批时 loadHist({silent}) 会改为挂起提示，不打断翻阅。
  histTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return
    const busyNow = rows.value.some(r => r.status === 'RUNNING')
    if (busyNow || syncDirty.value) {
      syncBusy.value = busyNow
      syncDirty.value = false
      void loadHist({ silent: true })
    } else if (syncBusy.value) {
      syncBusy.value = false
      void loadHist({ silent: true })
    }
  }, 15000)
})
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
  if (viewTimer) clearInterval(viewTimer)
  if (histTimer) clearInterval(histTimer)
  histGen++
  detailSeq++
  document.removeEventListener('keydown', onDocKey)
  document.removeEventListener('visibilitychange', onVisible)
})

/* --------------------------- 运行详情弹层 --------------------------- */
async function fetchDetail(id: number, opts: { silent?: boolean } = {}) {
  const silent = !!opts.silent
  const my = ++detailSeq
  if (!silent) {
    detailLoading.value = true
    detailErr.value = ''
    detail.value = null
  }
  try {
    const d = await api.runs.detail(id)
    if (my !== detailSeq || !detailOpen.value) return
    detail.value = d
    detailErr.value = ''
    if (!silent) keepRunFocus()
  } catch (e) {
    if (my !== detailSeq || !detailOpen.value) return
    if (!silent) {
      detailErr.value = errText(e, '运行详情加载失败')
      toastError(e, '运行详情加载失败')
    }
  } finally {
    if (my === detailSeq) detailLoading.value = false
  }
}
async function open(r: Partial<RunRow> & { id: number }) {
  const row = rows.value.find(x => x.id === r.id) || r
  detailRow.value = row
  tab.value = 'tables'
  detailOpen.value = true
  sheetErr.value = ''
  busy.value = ''
  detailErr.value = ''
  detail.value = null
  await fetchDetail(row.id)
}
function close() {
  detailSeq++
  detailOpen.value = false
  detailRow.value = null
  detail.value = null
  detailErr.value = ''
  detailLoading.value = false
  sheetErr.value = ''
  tab.value = 'tables'
  busy.value = ''
}
async function refreshDetail() {
  const row = detailRow.value
  if (!row) return
  await load()
  if (!detailOpen.value || !detailRow.value) return
  const fresh = rows.value.find(x => x.id === row.id)
  if (fresh) detailRow.value = fresh
  await fetchDetail(row.id, { silent: !!detail.value })
}

async function stop(r: Partial<RunRow> & { id: number }) {
  if (stoppingId.value != null) return
  const ok = await confirmDialog({
    title: `停止运行 #${r.id}？`,
    message: '会同时终止正在执行的同步；已经写入的数据不会回滚。',
    detail: r.job_name ? `任务：${r.job_name}` : undefined,
    confirmText: '停止运行',
    cancelText: '继续运行',
    danger: true,
  })
  if (!ok) return
  stoppingId.value = r.id
  const inSheet = detailOpen.value && detailRow.value?.id === r.id
  if (inSheet) sheetErr.value = ''
  else runsErr.value = ''
  try {
    await api.runs.stop(r.id)
    toast(`已停止运行 #${r.id}`)
    await load()
    if (detailOpen.value && detailRow.value?.id === r.id) await fetchDetail(r.id, { silent: !!detail.value })
  } catch (e) {
    const msg = errText(e, '停止失败')
    if (inSheet) sheetErr.value = msg
    else runsErr.value = msg
    toastError(e, '停止失败')
  } finally {
    stoppingId.value = null
    maybePoll()
  }
}

async function retryAll() {
  const r = detailRow.value
  if (!r || busy.value) return
  const n = failedCount.value
  const ok = await confirmDialog({
    title: '重跑失败的表？',
    message: `将新建一次运行，重跑 #${r.id} 里失败或已停止的 ${n} 张表；已成功的表不会重跑。`,
    detail: r.job_name ? `任务：${r.job_name}` : undefined,
    confirmText: '重跑失败表',
    cancelText: '取消',
  })
  if (!ok) return
  busy.value = 'retry'
  sheetErr.value = ''
  try {
    const res = await api.runs.retry(r.id)
    toast(`已新建运行 #${res.run_id}`)
    await refreshDetail()
  } catch (e) {
    sheetErr.value = errText(e, '重跑失败')
    toastError(e, '重跑失败')
  } finally {
    busy.value = ''
  }
}
async function retryOne(t: any) {
  if (busy.value) return
  busy.value = 'retry-' + t.id
  sheetErr.value = ''
  try {
    const res = await api.runs.retryTable(t.id)
    toast(`已新建运行 #${res.run_id}，只跑 ${t.target_table}`)
    await refreshDetail()
  } catch (e) {
    sheetErr.value = errText(e, '重跑失败')
    toastError(e, '重跑失败')
  } finally {
    busy.value = ''
  }
}
function dur(r: RunRow) {
  if (!r.finished_at) return '—'
  return durText(Math.max(0, Math.round((+new Date(r.finished_at) - +new Date(r.started_at)) / 1000)))
}

// 今日概览：直接从前 100 条运行里数，不再单独发请求
const today = computed(() => {
  const d = isoDay(new Date())
  const list = rows.value.filter(r => (r.started_at || '').slice(0, 10) === d)
  const fail = list.filter(r => r.status === 'FAILED').length
  const ok = list.filter(r => r.status === 'SUCCEEDED' || r.status === 'SUCCESS').length
  const running = rows.value.filter(r => r.status === 'RUNNING').length
  const last = rows.value[0]
  return {
    ok,
    fail,
    running,
    last: last ? `${histClock(last.started_at)} · ${last.job_name}` : '还没有跑过',
  }
})
</script>

<template>
  <div class="col runs-page">
    <!-- 概览：一行说清「今天怎么样」 -->
    <section class="card" aria-label="今日概览">
      <div class="ovrow">
        <div class="ovitem">
          <span class="ovlabel">今日表同步</span>
          <span class="ovnum ok">{{ today.ok }}</span>
          <span class="ovsub">成功</span>
          <span class="ovnum" :class="today.fail ? 'err' : ''">{{ today.fail }}</span>
          <span class="ovsub">失败</span>
        </div>
        <div class="ovitem">
          <span class="ovlabel">正在运行</span>
          <span class="ovnum" :class="today.running ? 'run' : ''">{{ today.running }}</span>
        </div>
        <div class="ovitem ovviews">
          <span class="ovlabel">今日视图同步</span>
          <template v-if="viewStat.err">
            <span class="ovtext ovdown" :title="viewStat.err">暂不可用</span>
          </template>
          <template v-else>
            <span class="ovnum ok">{{ viewStat.capped ? '≥ ' : '' }}{{ viewStat.ok }}</span>
            <span class="ovsub">成功</span>
            <span class="ovnum" :class="viewStat.fail ? 'err' : ''">{{ viewStat.capped ? '≥ ' : '' }}{{ viewStat.fail }}</span>
            <span class="ovsub">失败</span>
            <span
              v-if="viewStat.slow"
              class="ovsub ovslow"
              :title="`今日最慢：${viewStat.slow.name} · ${histDur(viewStat.slow)}`"
            >最慢 {{ histDur(viewStat.slow) }}</span>
          </template>
        </div>
        <div class="ovitem grow">
          <span class="ovlabel">最近一次</span>
          <span class="ovtext" :title="today.last">{{ today.last }}</span>
        </div>
        <button type="button" class="btn btn-sm btn-ghost ovbtn" :disabled="loading || histBusy || viewStatLoading" @click="reloadAll">
          {{ loading || histBusy || viewStatLoading ? '刷新中…' : '刷新' }}
        </button>
      </div>
      <div class="ovnote">
        今日表同步按最近 100 条运行统计（<code>/api/runs</code> 无日期筛选、无总数，其余状态不计入成功/失败）；今日视图同步取自 Doris tasks，单次最多 {{ HIST_DAY_CAP }} 条<template v-if="viewStat.capped">，已达到上限，数字只代表「至少」</template>。<template v-if="viewStat.err"> 视图统计暂不可用：{{ viewStat.err }}</template>
      </div>
    </section>

    <!-- 同步历史：三类共用一条时间线，按天回退翻页；任意一行都能点开详情 -->
    <section class="card" aria-label="同步历史">
      <div class="card-head">
        <div>
          <div class="card-title">同步历史</div>
          <div class="card-sub">表同步、视图同步、变更队列放在同一条时间线上；点任意一行看明细</div>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-sm" :disabled="histBusy" @click="reloadHist">
          {{ histBusy ? '查询中…' : '重新查询' }}
        </button>
      </div>

      <div class="hbar">
        <div class="segmented hseg" role="group" aria-label="同步类型">
          <button
            v-for="k in HIST_KINDS"
            :key="k"
            type="button"
            class="seg"
            :class="{ on: histKind === k }"
            :aria-pressed="histKind === k"
            @click="setKind(k)"
          >
            {{ KIND_LABEL[k] }}<span v-if="segCount(k) !== null" class="seg-n">{{ segCount(k) }}</span>
          </button>
        </div>
        <div class="rangeset" role="group" aria-label="快捷时间范围">
          <button type="button" class="chip" :class="{ on: quickOn === 1 }" :aria-pressed="quickOn === 1" @click="pickQuick(1)">今天</button>
          <button type="button" class="chip" :class="{ on: quickOn === 7 }" :aria-pressed="quickOn === 7" @click="pickQuick(7)">近 7 天</button>
          <button type="button" class="chip" :class="{ on: quickOn === 30 }" :aria-pressed="quickOn === 30" @click="pickQuick(30)">近 30 天</button>
        </div>
        <div class="daterange">
          <input class="input date" type="date" v-model="histFrom" @change="reloadHist" aria-label="起始日期" />
          <span class="arrow" aria-hidden="true">→</span>
          <input class="input date" type="date" v-model="histTo" @change="reloadHist" aria-label="结束日期" />
        </div>
      </div>

      <div class="hfilter">
        <label class="hsearch">
          <AppIcon name="search" :size="16" />
          <input
            v-model="keyword"
            type="search"
            class="hsearch-in"
            placeholder="在已加载的记录里搜任务、表名或报错"
            aria-label="在已加载的记录里搜索"
            autocomplete="off"
            spellcheck="false"
          />
        </label>
        <div class="hstatus" role="group" aria-label="按状态筛选已加载记录">
          <button
            v-for="s in HIST_STATUS_FILTERS"
            :key="s.value"
            type="button"
            class="chip hstatus-chip"
            :class="{ on: statusFilter === s.value }"
            :aria-pressed="statusFilter === s.value"
            @click="statusFilter = s.value"
          >{{ s.label }}</button>
        </div>
      </div>

      <!-- 错误态（重置加载失败） -->
      <div v-if="histErr" class="hempty" role="alert">
        <AppIcon name="warning" :size="24" />
        <div class="hempty-msg">{{ histErr }}</div>
        <button type="button" class="btn btn-sm" :disabled="histBusy" @click="reloadHist">重试</button>
      </div>

      <!-- 首次 / 重置加载中 -->
      <div v-else-if="histBusy && !histLoaded" class="hwait" role="status" aria-live="polite">
        <span class="rspin" aria-hidden="true" />
        <span class="small muted">正在查询同步历史…</span>
      </div>

      <template v-else-if="histLoaded">
        <!-- 范围与已加载口径：始终告诉用户「这是加载了多少，不是总数」 -->
        <div class="hmeta">
          <span class="hscope">
            已加载 <b>{{ hist.length }}</b> 条<template v-if="histFilterOn">，筛选后 <b>{{ histFiltered.length }}</b> 条</template>
            <template v-if="histOldestDay"> · 最早到 {{ histOldestDay }}</template>
            · 第 {{ histPages }} 批
          </span>
          <span class="hscope-tag" :class="histAllDone ? 'is-done' : 'is-more'">
            <AppIcon :name="histAllDone ? 'check' : 'info'" :size="13" />
            {{ histAllDone ? '已到所选范围起点' : '范围未取尽，可能还有更早记录' }}
          </span>
          <span v-if="histFilterOn" class="hscope-filter">筛选仅针对已加载记录</span>
          <button v-if="histFilterOn" type="button" class="linkbtn" @click="clearHistFilters">清除筛选</button>
        </div>

        <!-- 自动刷新被挂起：不打断翻阅，由用户决定何时回到最新 -->
        <div v-if="histAutoPaused" class="hnotice" role="status">
          <AppIcon name="info" :size="16" />
          <span>运行状态有变化。为避免打断翻阅，已暂停自动刷新；当前列表不会自动跳动。</span>
          <button type="button" class="btn btn-sm" :disabled="histBusy" @click="reloadHist">刷新到最新</button>
        </div>

        <!-- 列表（按日分组） -->
        <div
          v-if="hist.length && histGroups.length"
          class="scroll"
          role="region"
          aria-label="同步历史列表，可滚动"
          tabindex="0"
        >
          <div class="hgroup" v-for="g in histGroups" :key="g.key">
            <div class="hgroup-h">
              <span class="hgroup-day">{{ g.label }}</span>
              <span class="hgroup-n">{{ g.items.length }} 条</span>
            </div>
            <button
              v-for="h in g.items"
              :key="historyKey(h)"
              :data-history-key="historyKey(h)"
              type="button"
              class="hrow"
              :aria-label="`查看详情：${h.name || '未命名'}，${KIND_LABEL[h.kind]}，${histStatus(h).text}，${histClock(h.started_at)}`"
              @click="histOpen(h)"
            >
              <span class="kicon" :class="'k-' + h.kind" aria-hidden="true">
                <AppIcon :name="KIND_ICON[h.kind]" :size="15" />
              </span>
              <span class="hmain">
                <span class="htop">
                  <span class="hname" :title="h.name">{{ h.name || '—' }}</span>
                  <span class="hkind">{{ KIND_SHORT[h.kind] }}</span>
                </span>
                <span class="hsub">
                  <span class="hstart">{{ histClock(h.started_at) }}</span>
                  <span aria-hidden="true">·</span>
                  <span class="hdur" :title="'耗时：' + durTitle(histDurSec(h))">{{ histDur(h) }}</span>
                  <template v-if="histWhat(h)">
                    <span aria-hidden="true">·</span>
                    <span class="hwhat" :title="h.message || histWhat(h)">{{ histWhat(h) }}</span>
                  </template>
                  <template v-if="h.kind === 'chain' && h.job_name">
                    <span aria-hidden="true">·</span>
                    <span class="hjob" :title="'触发任务：' + h.job_name">{{ h.job_name }}</span>
                  </template>
                </span>
              </span>
              <span class="pill pill-sm" :class="histStatus(h).cls"><span class="dot" />{{ histStatus(h).text }}</span>
              <AppIcon class="hchev" name="chevron-right" :size="14" />
            </button>
          </div>
        </div>

        <!-- 有记录，但筛选后为空 -->
        <div v-else-if="hist.length" class="hempty" role="status">
          <AppIcon name="search" :size="24" />
          <div class="hempty-msg">已加载的 {{ hist.length }} 条里，没有符合筛选条件的记录</div>
          <div class="small muted">状态与关键字只筛选已加载到浏览器的记录（接口没有 status / q 参数），不是全量筛选。</div>
          <div class="row wrap hempty-btns">
            <button type="button" class="btn btn-sm" @click="clearHistFilters">清除筛选</button>
            <button v-if="histHasMore" type="button" class="btn btn-sm btn-ghost" :disabled="histLoadingMore" @click="loadMoreHist">
              {{ histLoadingMore ? '加载中…' : '加载更早记录再找' }}
            </button>
          </div>
        </div>

        <!-- 范围内确实没有记录 -->
        <div v-else class="empty hstate">
          <AppIcon name="runs" :size="26" />
          <div class="big">这个范围里没有记录</div>
          <div class="small hstate-hint">{{ histEmptyHint }}</div>
        </div>

        <!-- 翻页区：加载更多 / 到底 / 被单日上限截断的日期 -->
        <div v-if="hist.length && histGroups.length" class="hfoot">
          <div v-if="histCaps.length" class="hnotice is-warn" role="status">
            <AppIcon name="warning" :size="16" />
            <span>
              {{ histCaps.join('、') }} 的单日单类记录超过 {{ HIST_DAY_CAP }} 条（后端单次上限），这一天的更早记录翻不到；游标已跳到前一天，更早的日期仍可继续加载。
            </span>
          </div>
          <div v-if="histMoreErr" class="hnotice is-err" role="alert">
            <AppIcon name="warning" :size="16" />
            <span>加载更早记录失败：{{ histMoreErr }}</span>
            <button type="button" class="btn btn-sm" @click="loadMoreHist">重试</button>
          </div>
          <div class="hmore">
            <button
              v-if="histHasMore"
              type="button"
              class="btn btn-sm btn-more"
              :disabled="histLoadingMore || histBusy"
              :aria-busy="histLoadingMore"
              @click="loadMoreHist"
            >
              <AppIcon v-if="!histLoadingMore" name="chevron-down" :size="15" />
              {{ histLoadingMore ? '正在加载更早记录…' : `加载更早记录（第 ${histPages + 1} 批）` }}
            </button>
            <span v-else class="hmore-done">
              <AppIcon name="check" :size="14" />
              已到所选范围起点（{{ histFrom0 }}），范围内记录已加载完 · 共 {{ hist.length }} 条
            </span>
            <span v-if="histHasMore" class="small muted hmore-hint">
              每类每批最多 {{ HIST_PAGE }} 条，满页时补齐最旧一天（单日单类上限 {{ HIST_DAY_CAP }}），再按天向前翻；接口不返回总数，所以没有「第 x / 共 y 页」。
            </span>
          </div>
        </div>

        <!-- 口径与 API 缺口说明：不把局部说成全量 -->
        <details class="hgap">
          <summary>分页口径与接口限制（为什么不是「一次加载全部」）</summary>
          <ul class="hgap-list">
            <li>
              后端 <code>/api/runs/all</code> 只支持 <code>from</code> / <code>to</code> / <code>kind</code> / <code>limit</code>（limit 1–1000），<b>没有 cursor / offset / 总数</b>，from/to 精确到天。这里用「按天回退」翻页：每类每批最多 {{ HIST_PAGE }} 条；满页说明窗口里可能还有，就把最旧那天整天补全后把游标推到前一天，再与已加载记录按 kind + id + 开始时间 + 名称去重合并。
            </li>
            <li>单日单类超过 {{ HIST_DAY_CAP }} 条时，那一天更早的部分拿不到，上面会标出具体日期。</li>
            <li>状态与关键字筛选只作用于<b>已加载到浏览器的记录</b>（接口没有 status / q 参数），不是全量筛选；范围、已加载条数与筛选后条数见上方说明。</li>
            <li>「全部」由前端并发查询 table / view / chain 三类再合并 —— 后端 <code>kind=all</code> 只合并 table + view，<b>不含 chain</b>，所以不能直接用它当「全部」。</li>
            <li><code>since</code> / <code>latest</code> 只影响视图源（Doris tasks），对表同步、变更队列无效，所以这里没有用它们翻页。</li>
            <li>视图源来自 Doris <code>tasks()</code>：Doris 不可达时后端只记日志并返回空，页面无法区分「没有视图同步」与「Doris 不可用」。</li>
          </ul>
        </details>
      </template>

      <div v-else class="hwait" role="status">
        <span class="small muted">正在查询同步历史…</span>
      </div>
    </section>

    <!-- 运行记录：每次调度 / 手动触发一行 -->
    <section class="card" aria-label="运行记录">
      <div class="card-head">
        <div>
          <div class="card-title">运行记录</div>
          <div class="card-sub">
            每次调度 / 手动触发都会产生一条运行，点开可看每张表的明细与过程日志。这里只显示最近 100 条（<code>/api/runs</code> 上限 500 且没有翻页游标）；更早的运行请在上方「同步历史 · 表同步」里按日期查看。
          </div>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-sm" @click="reloadRuns" :disabled="loading">{{ loading ? '刷新中…' : '刷新' }}</button>
      </div>

      <div v-if="runsErr" class="hnotice is-err runs-err" role="alert">
        <AppIcon name="warning" :size="16" />
        <span>运行记录刷新失败：{{ runsErr }}<template v-if="rows.length">（下面保留的是上次成功加载的结果）</template></span>
        <button type="button" class="btn btn-sm" @click="reloadRuns">重试</button>
      </div>

      <div v-if="rows.length" class="tbl-wrap">
        <table class="tbl runs-tbl">
          <thead>
            <tr>
              <th scope="col">#</th>
              <th scope="col">任务</th>
              <th scope="col">状态</th>
              <th scope="col">表（成功 / 失败 / 总数）</th>
              <th scope="col">触发</th>
              <th scope="col">开始</th>
              <th scope="col">耗时</th>
              <th scope="col" class="c-act">操作</th>
            </tr>
          </thead>
          <tbody>
            <!-- v-memo：轮询每次都会换新数组，只拿真正影响这一行显示的字段做记忆键，
                没变化的行整棵子树跳过（包含 stoppingId，否则「停止中…」不会刷新）。 -->
            <tr
              v-for="r in rows"
              :key="r.id"
              v-memo="[r.id, r.job_name, r.status, r.ok_tables, r.failed_tables, r.total_tables, r.started_at, r.finished_at, r.message, stoppingId === r.id]"
              class="run-row"
              tabindex="0"
              :aria-label="`运行 #${r.id}，${r.job_name}，${statusPill(r.status).text}，按回车查看详情`"
              @click="open(r)"
              @keydown.enter.self="open(r)"
              @keydown.space.self.prevent="open(r)"
            >
              <td class="c-id num muted">#{{ r.id }}</td>
              <td class="c-job">
                <div class="rjob">{{ r.job_name }}</div>
                <!-- 失败原因直接写在列表里：以前只有「失败」两个字，得点进去才知道为什么 -->
                <div
                  v-if="r.status !== 'SUCCEEDED' && r.message"
                  class="small muted ell rmsg"
                  :title="r.message"
                >{{ r.message }}</div>
              </td>
              <td class="c-status"><span class="pill" :class="statusPill(r.status).cls"><span class="dot" />{{ statusPill(r.status).text }}</span></td>
              <td class="c-counts num">
                <span class="cnum-ok">{{ r.ok_tables }}</span>
                <span class="muted"> / </span>
                <span class="cnum-err">{{ r.failed_tables }}</span>
                <span class="muted"> / {{ r.total_tables }}</span>
              </td>
              <td class="c-trigger muted small">{{ triggerLabel(r.trigger) }}</td>
              <td class="c-start rstart">{{ r.started_at ? r.started_at.replace('T', ' ').slice(0, 16) : '—' }}</td>
              <td class="c-dur rdur">{{ dur(r) }}</td>
              <td class="c-act">
                <button
                  v-if="r.status === 'RUNNING'"
                  type="button"
                  class="btn btn-sm btn-danger"
                  :disabled="stoppingId === r.id"
                  @click.stop="stop(r)"
                >{{ stoppingId === r.id ? '停止中…' : '停止' }}</button>
                <button v-else type="button" class="btn btn-sm btn-ghost" @click.stop="cmpRun = r">对账</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else-if="loading" class="empty hstate">
        <span class="small muted">正在加载运行记录…</span>
      </div>
      <div v-else-if="runsErr" class="empty hstate">
        <AppIcon name="warning" :size="24" />
        <div class="small muted">暂时拿不到运行记录，请稍后重试</div>
      </div>
      <div v-else class="empty">
        <div class="big">暂无运行记录</div>
        <div class="small">在「同步任务」里点“运行”，这里会实时出现</div>
      </div>
    </section>

    <!-- 运行详情（表同步）：保留原有的停止 / 重跑失败表 / 单表重跑 / 行数比对 -->
    <div v-if="detailOpen" class="overlay run-overlay" v-sheet @click.self="close">
      <div class="sheet wide run-sheet">
        <div class="sheet-head run-head">
          <h2 class="run-h2">运行 #{{ detailRow?.id }}<template v-if="detailRow?.job_name"> · {{ detailRow.job_name }}</template></h2>
          <span v-if="runStatus" class="pill run-pill" :class="runStatus.cls"><span class="dot" />{{ runStatus.text }}</span>
          <div class="spacer" />
          <button
            v-if="failedCount"
            type="button"
            class="btn btn-sm"
            :disabled="!!busy || stoppingId != null"
            @click="retryAll"
          >{{ busy === 'retry' ? '提交中…' : `重跑失败表（${failedCount}）` }}</button>
          <button
            v-if="runIsRunning"
            type="button"
            class="btn btn-sm btn-danger"
            :disabled="stoppingId != null"
            @click="detailRow && stop(detailRow)"
          >{{ stoppingId != null ? '停止中…' : '停止' }}</button>
          <button type="button" class="btn btn-ghost btn-sm" @click="close">关闭</button>
        </div>

        <div class="sheet-body run-body">
          <!-- 详情还没回来：加载中 / 失败重试 -->
          <div v-if="detailErr && !detail" class="rstate" role="alert">
            <AppIcon name="warning" :size="24" />
            <div class="rerrtext">{{ detailErr }}</div>
            <div class="row wrap rstate-btns">
              <button type="button" class="btn btn-sm" :disabled="detailLoading" @click="detailRow && fetchDetail(detailRow.id)">重试</button>
              <button type="button" class="btn btn-sm btn-ghost" @click="close">关闭</button>
            </div>
          </div>
          <div v-else-if="!detail" class="rstate" role="status" aria-live="polite">
            <span class="rspin" aria-hidden="true" />
            <span class="small muted">正在加载运行详情…</span>
          </div>

          <template v-else>
            <div v-if="sheetErr" class="hnotice is-err run-sheeterr" role="alert">
              <AppIcon name="warning" :size="16" />
              <span>{{ sheetErr }}</span>
            </div>

            <div class="row wrap small muted run-meta">
              <span>开始 {{ fmtTime(detail.run.started_at) }}</span>
              <span>结束 {{ fmtTime(detail.run.finished_at) }}</span>
              <span>表：成功 {{ fmtInt(detail.run.ok_tables) }} / 失败 {{ fmtInt(detail.run.failed_tables) }} / 共 {{ fmtInt(detail.run.total_tables) }}</span>
              <span>触发 {{ triggerLabel(detail.run.trigger) }}</span>
              <span v-if="detail.run.message" class="run-msg">{{ detail.run.message }}</span>
            </div>

            <div class="tabs" role="tablist" aria-label="运行详情视图">
              <button type="button" role="tab" :aria-selected="tab === 'tables'" class="tab" :class="{ on: tab === 'tables' }" @click="tab = 'tables'">表明细 · {{ detail.tables?.length || 0 }}</button>
              <button type="button" role="tab" :aria-selected="tab === 'log'" class="tab" :class="{ on: tab === 'log' }" @click="tab = 'log'">过程日志 · {{ detail.events?.length || 0 }}</button>
            </div>

            <div v-if="tab === 'tables'" role="tabpanel" aria-label="表明细">
              <div v-if="detail.tables?.length" class="tbl-wrap" role="region" aria-label="表明细，可横向滚动" tabindex="0">
                <table class="tbl run-tables">
                  <thead>
                    <tr>
                      <th scope="col">目标表</th>
                      <th scope="col">状态</th>
                      <th scope="col" class="num">写入行数</th>
                      <th scope="col" class="num">源 / 目标行数</th>
                      <th scope="col">说明</th>
                      <th scope="col" class="c-act">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="t in detail.tables"
                      :key="t.id"
                      v-memo="[t.status, t.rows_written, t.src_rows, t.dst_rows, t.finished_at, t.message, busy === 'retry-' + t.id]"
                    >
                      <td class="hname rtable">{{ t.target_table }}</td>
                      <td class="rstatus"><span class="pill" :class="statusPill(t.status).cls"><span class="dot" />{{ statusPill(t.status).text }}</span></td>
                      <td class="num">{{ t.rows_written != null ? fmtInt(t.rows_written) : '—' }}</td>
                      <td class="num small">
                        <template v-if="t.src_rows != null || t.dst_rows != null">
                          <span :class="t.src_rows === t.dst_rows ? 'cnum-ok' : 'cnum-warn'">
                            {{ t.src_rows != null ? fmtInt(t.src_rows) : '—' }} / {{ t.dst_rows != null ? fmtInt(t.dst_rows) : '—' }}
                          </span>
                        </template>
                        <span v-else class="muted">—</span>
                      </td>
                      <td class="small muted rmsgcell">{{ t.message || '' }}</td>
                      <td class="c-act ract">
                        <button
                          v-if="detail.run.status !== 'RUNNING' && (t.status === 'FAILED' || t.status === 'STOPPED')"
                          type="button"
                          class="btn btn-sm"
                          :disabled="busy === 'retry-' + t.id || busy === 'retry'"
                          @click="retryOne(t)"
                        >{{ busy === 'retry-' + t.id ? '提交中…' : '重跑' }}</button>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div v-else class="rdnone">这次运行没有表级明细（旧版本产生的记录）。</div>
            </div>

            <div v-else role="tabpanel" aria-label="过程日志">
              <div v-if="detail.events?.length" class="log-box run-log" role="region" aria-label="过程日志" tabindex="0">
                <div v-for="(e, i) in detail.events" :key="i" class="log-row">
                  <span class="log-ts mono">{{ (e.ts || '').slice(11, 19) }}</span>
                  <span class="log-lv" :class="'lv-' + e.level">{{ e.level }}</span>
                  <span class="log-tg mono" v-if="e.target">{{ e.target }}</span>
                  <span class="log-msg">{{ e.message }}</span>
                </div>
              </div>
              <div v-else class="rdnone">这次运行没有过程日志（旧版本产生的记录）。</div>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- 视图同步 / 变更队列的详情（表同步走上面的运行详情） -->
    <HistoryDetail
      v-if="histDetail"
      :kind="histDetail.kind"
      :item="histDetail"
      @close="closeHistDetail"
      @open-run="openRunFromHistory"
    />

    <CompareSheet
      v-if="cmpRun"
      :job-id="cmpRun.job_id"
      :job-name="cmpRun.job_name"
      :run-id="cmpRun.id"
      @close="cmpRun = null"
    />
  </div>
</template>

<style scoped>
/* 页根只用普通 col：不要 .view，避免和 App.vue 的 main.view 重复 */
.runs-page { min-width: 0; }
.runs-page code {
  font-family: var(--mono); font-size: var(--fs-xs);
  background: rgba(15, 23, 42, .05); padding: 1px 5px; border-radius: 6px; color: var(--ink-2);
}

/* ---------- 概览条：一行数字，不占版面 ---------- */
.ovrow { display: flex; align-items: center; gap: 18px 26px; flex-wrap: wrap; }
.ovitem { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 7px; min-width: 0; }
.ovitem.grow { flex: 1 1 200px; min-width: 0; }
.ovlabel { font-size: var(--fs-md); color: var(--ink-3); }
.ovnum { font-size: var(--fs-xl); font-weight: 640; font-variant-numeric: tabular-nums; color: var(--ink-1); letter-spacing: -0.02em; }
.ovnum.ok { color: var(--ok-ink); }
.ovnum.err { color: var(--err-ink); }
.ovnum.run { color: var(--run-ink); }
.ovsub { font-size: var(--fs-sm); color: var(--ink-3); margin-right: 6px; }
.ovslow { margin-left: 2px; }
.ovtext { font-size: var(--fs-md); color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.ovdown { color: var(--ink-3); }
.ovbtn { flex: 0 0 auto; }
.ovnote {
  margin-top: 10px; padding-top: 9px;
  border-top: 1px solid var(--line-soft, rgba(15, 23, 42, .06));
  font-size: var(--fs-sm); color: var(--ink-3); line-height: 1.6;
  overflow-wrap: anywhere;
}

/* ---------- 历史面板 ---------- */
.hbar {
  display: flex; align-items: center; gap: 10px 12px; flex-wrap: wrap;
  padding: 10px 0 12px; margin-bottom: 2px;
  border-bottom: 1px solid var(--line-soft, rgba(15, 23, 42, .08));
}
.hseg { flex-wrap: wrap; max-width: 100%; }
.hseg .seg { white-space: nowrap; }
.date { height: 32px; font-size: var(--fs-md); padding: 0 10px; border-radius: var(--r-capsule); min-width: 0; }
/* 快捷区间：一组独立的胶囊，跟类型分段控件视觉上分开 */
.rangeset { display: inline-flex; gap: 4px; margin-left: auto; flex-wrap: wrap; }
.daterange { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; flex-wrap: wrap; }
.arrow { color: var(--ink-3); font-size: var(--fs-sm); }

/* 快捷 / 状态胶囊：四态齐全（hover / active 压下 / focus-visible 2px 偏移） */
.chip {
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: var(--r-capsule); border: 1px solid var(--line-soft, rgba(15, 23, 42, .1));
  background: rgba(255, 255, 255, .72); color: var(--ink-2);
  padding: 5px 13px; font: inherit; font-size: var(--fs-md); line-height: 1.35; cursor: pointer;
  white-space: nowrap;
  transition: background .18s, color .15s, box-shadow .18s, transform .12s;
}
.chip:hover { color: var(--ink-1); background: #fff; box-shadow: 0 2px 8px -4px rgba(15, 23, 42, .3); }
.chip:active { transform: scale(.985); box-shadow: inset 0 1px 3px rgba(15, 23, 42, .14); }
.chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.chip.on { color: #0a5bd0; border-color: rgba(10, 132, 255, .34); background: rgba(10, 132, 255, .1); }
.hstatus-chip { padding: 4px 11px; font-size: var(--fs-sm); }

/* 筛选行：搜索 + 状态胶囊，仅筛已加载记录 */
.hfilter { display: flex; align-items: center; gap: 8px 10px; flex-wrap: wrap; padding: 10px 0 0; }
.hsearch {
  display: flex; align-items: center; gap: 6px;
  flex: 1 1 220px; min-width: 0; max-width: 360px; height: 34px; padding: 0 12px;
  border-radius: var(--r-capsule);
  background: rgba(15, 23, 42, .04);
  border: 1px solid var(--line-soft, rgba(15, 23, 42, .08));
  color: var(--ink-3);
  transition: background .15s, box-shadow .15s;
}
.hsearch:hover { background: rgba(15, 23, 42, .06); }
.hsearch:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; background: #fff; }
.hsearch-in {
  flex: 1; min-width: 0; height: 100%; border: 0; outline: none; background: transparent;
  font: inherit; font-size: var(--fs-md); color: var(--ink-1); appearance: none; -webkit-appearance: none;
}
.hsearch-in::placeholder { color: var(--ink-3); opacity: .8; }
.hstatus { display: inline-flex; flex-wrap: wrap; gap: 4px; }

.hmeta { display: flex; align-items: center; gap: 4px 10px; flex-wrap: wrap; padding: 10px 0 0; font-size: var(--fs-sm); color: var(--ink-3); line-height: 1.5; }
.hscope b { color: var(--ink-1); font-weight: 620; font-variant-numeric: tabular-nums; }
.hscope-tag {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 9px; border-radius: var(--r-capsule); font-size: var(--fs-xs); font-weight: 560;
  background: rgba(15, 23, 42, .05); color: var(--ink-2);
}
.hscope-tag.is-more { background: rgba(10, 132, 255, .08); color: #0a5bd0; }
.hscope-tag.is-done { background: rgba(27, 138, 90, .09); color: var(--ok-ink); }
.hscope-filter { color: var(--ink-3); }
.linkbtn {
  border: 0; background: transparent; padding: 3px 6px; border-radius: 8px;
  color: #0a5bd0; font: inherit; font-size: var(--fs-sm); cursor: pointer;
  text-decoration: underline; text-underline-offset: 2px;
}
.linkbtn:hover { background: rgba(10, 132, 255, .08); }
.linkbtn:active { transform: scale(.985); }
.linkbtn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

/* 提示条 */
.hnotice {
  display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap;
  margin-top: 10px; padding: 9px 11px; border-radius: var(--r-md, 14px);
  font-size: var(--fs-sm); line-height: 1.55;
  background: rgba(10, 132, 255, .06); color: var(--ink-2);
  border: 1px solid rgba(10, 132, 255, .14);
}
.hnotice > :first-child { flex: 0 0 auto; margin-top: 2px; }
.hnotice > span { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
.hnotice.is-warn { background: rgba(184, 117, 0, .08); border-color: rgba(184, 117, 0, .2); color: var(--warn-ink); }
.hnotice.is-err { background: rgba(208, 59, 87, .07); border-color: rgba(208, 59, 87, .2); color: var(--err-ink); }
.hnotice .btn { flex: 0 0 auto; }
.runs-err { margin: 0 0 10px; }

/* 列表容器：可滚动、可聚焦，聚焦有 2px 强调环 */
.scroll { max-height: min(560px, 64vh); overflow: auto; border-radius: var(--r-md, 14px); margin-top: 8px; }
.scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

/* ---------- 按日分组的时间线 ---------- */
.hgroup {
  padding-top: 4px;
  /* 已加载记录可能很多：屏幕外的分组跳过布局与绘制，高度先用估值占位，渲染过后记住真实高度 */
  content-visibility: auto;
  contain-intrinsic-size: auto 220px;
}
.hgroup + .hgroup { margin-top: 2px; }
.hgroup-h {
  position: sticky; top: 0; z-index: var(--z-sticky);
  display: flex; align-items: baseline; gap: 8px;
  padding: 7px 10px 6px;
  background: linear-gradient(180deg, #fbfcfe, #f7f9fc);
  border-bottom: 1px solid var(--line-soft, rgba(15, 23, 42, .06));
  backdrop-filter: none;
}
.hgroup-day { font-size: var(--fs-sm); font-weight: 620; color: var(--ink-1); font-variant-numeric: tabular-nums; }
.hgroup-n { font-size: var(--fs-sm); color: var(--ink-3); margin-left: auto; }

/* 一条记录 = 一个可点的整行按钮：不靠 hover 才能发现能点，键盘 Tab 也能到 */
.hrow {
  display: grid;
  grid-template-columns: 30px minmax(0, 1fr) auto 14px;
  align-items: center; gap: 4px 10px;
  width: 100%; margin: 0; padding: 9px 10px;
  border: 0; border-radius: var(--r-md, 14px);
  background: transparent; color: inherit; font: inherit; text-align: left;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
  transition: background .15s var(--ease), transform .12s var(--ease), box-shadow .15s;
}
.hrow:hover { background: rgba(10, 132, 255, .055); }
.hrow:active { background: rgba(10, 132, 255, .1); transform: scale(.995); box-shadow: inset 0 1px 3px rgba(15, 23, 42, .1); }
.hrow:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

.kicon {
  width: 30px; height: 30px; border-radius: 50%;
  display: grid; place-items: center;
  background: rgba(15, 23, 42, .055); color: var(--ink-2);
}
.kicon.k-view { background: rgba(10, 132, 255, .11); color: #0a6bd0; }
.kicon.k-chain { background: rgba(147, 51, 234, .10); color: #7c3aed; }
.hmain { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.htop { display: flex; align-items: center; gap: 6px; min-width: 0; }
.hname {
  font-size: var(--fs-md); font-weight: 560; color: var(--ink-1); letter-spacing: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
}
.hkind {
  flex: 0 0 auto; font-size: var(--fs-xs); line-height: 1.6;
  padding: 0 6px; border-radius: var(--r-capsule);
  background: rgba(15, 23, 42, .05); color: var(--ink-3);
}
.hsub {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 5px;
  min-width: 0; font-size: var(--fs-sm); color: var(--ink-3); line-height: 1.5;
}
.hstart, .hdur { font-variant-numeric: tabular-nums; white-space: nowrap; }
.hdur { color: var(--ink-2); }
.hwhat { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hjob { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hrow .pill { justify-self: end; }
.pill-sm { font-size: var(--fs-xs); padding: 1px 8px 1px 6px; }
.pill-sm .dot { width: 5px; height: 5px; }
.hchev { color: var(--ink-3); justify-self: end; flex: 0 0 auto; }

/* 空 / 错误 / 查询中 */
.hwait { display: grid; place-items: center; gap: 8px; padding: 36px 0 32px; text-align: center; }
.hstate { padding: 34px 12px; }
.hstate-hint { max-width: 60ch; line-height: 1.65; }
.hempty { display: grid; place-items: center; gap: 8px; padding: 32px 12px; text-align: center; color: var(--ink-2); }
.hempty-msg { font-size: var(--fs-md); color: var(--ink-1); line-height: 1.55; max-width: 48ch; overflow-wrap: anywhere; }
.hempty-btns { justify-content: center; gap: 8px; }

/* 翻页区 */
.hfoot { display: flex; flex-direction: column; gap: 0; padding-top: 2px; }
.hmore { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding-top: 10px; }
.btn-more { gap: 6px; }
.hmore-done { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 5px; font-size: var(--fs-sm); color: var(--ink-2); line-height: 1.5; }
.hmore-hint { flex: 1 1 240px; min-width: 0; line-height: 1.55; }

/* 口径说明（details/summary 原生可折叠，键盘可用） */
.hgap { margin-top: 12px; padding-top: 10px; border-top: 1px dashed var(--line-soft, rgba(15, 23, 42, .1)); font-size: var(--fs-sm); color: var(--ink-3); }
.hgap summary { cursor: pointer; color: var(--ink-2); font-weight: 560; padding: 4px 2px; border-radius: 8px; width: fit-content; max-width: 100%; line-height: 1.5; }
.hgap summary:hover { color: var(--ink-1); }
.hgap summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.hgap-list { margin: 6px 0 0; padding-left: 18px; display: grid; gap: 6px; line-height: 1.65; }
.hgap-list b { color: var(--ink-2); font-weight: 600; }

/* ---------- 运行记录表（桌面） ---------- */
.tbl-wrap { overflow-x: auto; max-width: 100%; border-radius: var(--r-md, 14px); }
.tbl-wrap:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.runs-tbl { min-width: 840px; }
.run-row { cursor: pointer; transition: background .15s var(--ease); }
.run-row:hover { background: rgba(10, 132, 255, .04); }
.run-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.run-row:active { background: rgba(10, 132, 255, .08); }
.rjob { font-size: var(--fs-md); color: var(--ink-1); }
.rmsg { display: block; max-width: 340px; }
.c-id, .c-status, .c-counts, .c-trigger { white-space: nowrap; }
.c-act { text-align: right; white-space: nowrap; }
.cnum-ok { color: var(--ok-ink); }
.cnum-err { color: var(--err-ink); }
.cnum-warn { color: var(--warn-ink); }
.rstart, .rdur { font-size: var(--fs-md); color: var(--ink-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.runs-page .card-sub code { white-space: nowrap; }

/* ---------- 运行详情弹层 ---------- */
.run-head { align-items: center; flex-wrap: wrap; row-gap: 8px; margin-bottom: 12px; }
.run-h2 { margin: 0; font-size: var(--fs-lg); font-weight: 650; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.run-body { display: flex; flex-direction: column; gap: 0; }
.run-sheeterr { margin: 0 0 10px; }
.run-meta { margin: 0 0 10px; gap: 6px 16px; line-height: 1.6; }
.run-msg { color: var(--err-ink); overflow-wrap: anywhere; }
.rstate { display: grid; place-items: center; gap: 12px; text-align: center; padding: 44px 12px; color: var(--ink-2); font-size: var(--fs-md); }
.rstate-btns { justify-content: center; gap: 8px; }
.rerrtext { color: var(--ink-1); max-width: 46ch; overflow-wrap: anywhere; line-height: 1.6; }
.rspin {
  display: inline-block; width: 22px; height: 22px; border-radius: 50%;
  border: 2.5px solid rgba(15, 23, 42, .12); border-top-color: var(--accent, #0a84ff);
  animation: rspin .8s linear infinite;
}
@keyframes rspin { to { transform: rotate(360deg); } }

/* 弹层内 tabs：和设计器里的分段控件同一套材质（凹槽 + 浮起的高光胶囊） */
.tabs {
  display: inline-flex; gap: 3px; padding: 3px; margin: 0 0 12px; max-width: 100%;
  border-radius: var(--capsule, 999px);
  background: rgba(15, 23, 42, 0.055);
  border: 1px solid rgba(255, 255, 255, 0.7);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.07), inset 0 -1px 0 rgba(255, 255, 255, 0.6);
  align-self: flex-start;
}
.tab {
  border: 0; background: transparent; color: var(--ink-2);
  border-radius: var(--r-capsule); padding: 5px 14px;
  font: inherit; font-size: var(--fs-md); cursor: pointer; white-space: nowrap;
  transition: color 0.15s var(--ease), background 0.18s, box-shadow 0.18s;
}
.tab:hover { color: var(--ink); }
.tab:active { transform: scale(.985); box-shadow: inset 0 1px 3px rgba(15, 23, 42, .14); }
.tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.tab.on {
  color: var(--ink); font-weight: 600;
  background: linear-gradient(180deg, #fff, rgba(255, 255, 255, 0.82));
  box-shadow:
    inset 0 1px 0 #fff,
    inset 0 -1px 0 rgba(15, 23, 42, 0.04),
    0 2px 6px -3px rgba(15, 23, 42, 0.3);
}

.run-tables { min-width: 680px; }
.run-tables td { padding: 9px 12px; height: auto; vertical-align: top; }
.run-tables th { padding: 8px 12px; }
.rtable { overflow-wrap: anywhere; min-width: 120px; }
.rstatus { white-space: nowrap; }
.rmsgcell { min-width: 150px; max-width: 340px; overflow-wrap: anywhere; }
.ract { text-align: right; }
.rdnone {
  padding: 14px; border-radius: var(--r-md, 14px);
  background: rgba(15, 23, 42, .025); color: var(--ink-3); font-size: var(--fs-md); line-height: 1.6;
}

/* 日志区是内容面（不是玻璃）：浅色代码底 + 发丝线，字色用 --code-ink 保证可读 */
.log-box {
  max-height: 440px; overflow: auto; border-radius: var(--r-md, 14px);
  background: var(--code-bg); border: 1px solid var(--line);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.04);
  padding: 10px 12px;
  font-family: var(--mono); font-size: var(--fs-md); line-height: 1.75; color: var(--code-ink);
}
.log-box:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.log-row { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
.log-ts { color: var(--muted); font-size: var(--fs-sm); flex: 0 0 auto; font-variant-numeric: tabular-nums; }
.log-lv {
  flex: 0 0 auto; font-size: var(--fs-xs); padding: 0 7px; border-radius: var(--r-capsule);
  background: rgba(15, 23, 42, 0.07); color: var(--ink-2);
}
.log-lv.lv-warn { color: var(--warn-ink); background: rgba(184, 117, 0, 0.12); }
.log-lv.lv-error { color: var(--err-ink); background: rgba(208, 59, 87, 0.12); }
.log-tg { color: var(--run-ink); flex: 0 0 auto; font-size: var(--fs-sm); }
.log-msg { color: var(--code-ink); word-break: break-word; min-width: 0; }

/* ---------- 响应式 ---------- */
@media (max-width: 860px) {
  /* 运行记录改成卡片：不再要求横向拖动找「停止 / 对账」 */
  .runs-tbl { min-width: 0; display: block; }
  .runs-tbl thead { display: none; }
  .runs-tbl tbody { display: flex; flex-direction: column; gap: 8px; }
  .run-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-areas:
      "id job status"
      "counts counts counts"
      "trigger start dur"
      "act act act";
    gap: 6px 10px; align-items: center;
    padding: 12px;
    border-radius: var(--r-lg, 20px);
    background: rgba(15, 23, 42, .022);
    border: 1px solid var(--line-soft, rgba(15, 23, 42, .06));
  }
  .run-row td { display: block; height: auto; padding: 0; border: 0; min-width: 0; }
  .run-row .c-id { grid-area: id; font-size: var(--fs-sm); align-self: center; }
  .run-row .c-job { grid-area: job; min-width: 0; }
  .run-row .c-status { grid-area: status; justify-self: end; align-self: center; }
  .run-row .c-counts { grid-area: counts; font-size: var(--fs-sm); color: var(--ink-2); }
  .run-row .c-trigger { grid-area: trigger; font-size: var(--fs-sm); white-space: nowrap; }
  .run-row .c-start { grid-area: start; font-size: var(--fs-sm); justify-self: start; white-space: nowrap; }
  .run-row .c-dur { grid-area: dur; font-size: var(--fs-sm); justify-self: start; white-space: nowrap; }
  .run-row .c-act { grid-area: act; display: flex; justify-content: flex-end; align-items: center; gap: 6px; padding-top: 2px; }
  .run-row .c-trigger::before { content: '触发 '; color: var(--ink-3); }
  .run-row .c-start::before { content: '开始 '; color: var(--ink-3); }
  .run-row .c-dur::before { content: '耗时 '; color: var(--ink-3); }
  .rmsg { max-width: 100%; }
  .run-row:active { transform: scale(.995); box-shadow: inset 0 1px 3px rgba(15, 23, 42, .08); }
}
@media (max-width: 760px) {
  .ovrow { gap: 12px 20px; }
  .hbar { gap: 8px 10px; }
  .rangeset { margin-left: 0; }
  .daterange { flex: 1 1 100%; }
  .daterange .date { flex: 1 1 0; width: auto; }
  .hsearch { max-width: none; flex: 1 1 100%; }
}
@media (max-width: 1024px) {
  /* 触屏/平板：快捷时间与状态 chip 至少 34px 高；桌面保持紧凑。 */
  .chip { min-height: 34px; }
}
@media (max-width: 520px) {
  .ovrow { gap: 10px 16px; }
  .ovnum { font-size: var(--fs-lg); }
  .ovitem.grow { flex-basis: 100%; }
  .ovbtn { margin-left: auto; }
  /* 四段类型控件在窄屏排成 2×2，避免换行成参差的胶囊 */
  .hseg { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; border-radius: 18px; }
  .hseg .seg { justify-content: center; padding: 0 8px; height: 36px; }
  .chip { min-height: 34px; }
  .hgroup-h { padding: 7px 8px 6px; }
  .hrow { padding: 9px 8px; gap: 4px 8px; grid-template-columns: 28px minmax(0, 1fr) auto 12px; }
  .kicon { width: 28px; height: 28px; }
  .hmore { align-items: stretch; }
  .btn-more { flex: 1 1 100%; justify-content: center; }
  .hgap summary { font-size: var(--fs-sm); }
}
@media (max-width: 640px) {
  .run-overlay { padding: 66px 10px 10px; }
  .run-sheet { padding: 16px; border-radius: 24px; }
  .run-head { gap: 6px 8px; margin-bottom: 10px; }
  .run-h2 { flex: 1 1 100%; font-size: var(--fs-md); }
  .run-head .spacer { display: none; }
  .run-head .btn { padding-left: 11px; padding-right: 11px; }
  .run-meta { gap: 4px 12px; }
  .tabs { margin-bottom: 10px; }
  .tab { padding: 5px 11px; font-size: var(--fs-sm); }
}

/* 降级：减少动态效果时去掉过渡与按压位移 */
@media (prefers-reduced-motion: reduce) {
  .seg, .chip, .tab, .run-row, .hrow, .hsearch, .linkbtn { transition: none; }
  .seg:active, .chip:active, .hrow:active, .run-row:active, .tab:active, .linkbtn:active { transform: none; }
}
</style>
