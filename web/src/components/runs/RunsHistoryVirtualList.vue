<script setup lang="ts">
/**
 * Round4 RUNS-01 + Round5 RUNS-STICKY-01 / RUNS-CACHE-02：Runs 同步历史虚拟列表。
 *
 * - 只渲染可视区 ± overscanPx 的 entry（分组头 / 行 / 展开详情 均由 VirtualListModel 统一算高）；
 * - 动态行高：ResizeObserver 测量每个渲染 entry 的真实高度，写回 VirtualListModel 的 measured 缓存（按 key）；
 *   测量到视口锚点之前的高度变化时，补偿 scroller.scrollTop，避免展开/换行导致内容跳动；
 * - 行是真实 <button class="hrow" data-history-key>（保留旧语义），由 Runs.vue 的 scoped slot 提供；
 * - 键盘：ArrowUp/Down/Home/End/PageUp/PageDown 在虚拟行间移动焦点（必要时滚动到目标行再 focus）；
 * - Round5：sticky 用预建 group 索引 + 二分 O(log G)（不扫描 rows/entries，offset 实时来自 model）；
 *   VirtualListModel append-only fast path；resetToken 变化才 prune measured（同查询/滚出视口绝不 prune）；
 *   一轮 ResizeObserver 更新合并为一个微任务 flush（一次结构更新 + 锚点补偿）；卸载释放 model/索引/待处理队列。
 * - 测试诊断钩子：window.__D2X_RUNS_VIRTUAL__.snapshot()（只读数字/key；无正文/凭证；卸载删除）；
 *   新增 sticky 比较/访问计数、groupEntryIndicesLength、measuredKeyCount、lastUpdate/updateStats 等。
 * - 滚出再滚回：测量缓存保留；加载更多（entries 追加）保留 scrollTop；resetToken 变化（新查询）回顶部并 prune。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, watch } from 'vue'
import { VirtualListModel, visibleEntryRange } from '../../lib/virtualList'
import { RunsStickyGroupIndex } from '../../lib/runsStickyIndex'
import type { RunsHistoryVirtualEntry } from '../../lib/runsHistoryView'
import type { RunsEntriesTransition, RunsHistorySession, RunsSessionDiagnostics } from '../../lib/runsPipeline'

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

const props = withDefaults(
  defineProps<{
    entries: RunsHistoryVirtualEntry[]
    loadedCount: number
    hasMore: boolean
    mode: string
    expandedKey?: string | null
    activeKey?: string | null
    overscanPx?: number
    defaultEstimate?: number
    resetToken?: string
    fallbackViewportHeight?: number
    /** R6：session revision（entries 可能原地 append；靠 revision 触发） */
    entriesRevision?: number
    /** R6：显式 append contract（由 RunsHistorySession 给出）；缺失时保留 Round5 前缀检测兼容路径 */
    appendInfo?: RunsEntriesTransition | null
    /** R6：session 只读诊断（snapshot().session）；空列表时可读 window.__D2X_RUNS_SESSION__ */
    sessionDiagnostics?: RunsSessionDiagnostics | null
    rowTotal?: number
    /** R7：原始 session（非响应式，唯一权威 rowKeys/rowEntryIndex/ordinal；生产路径不再复制本地索引） */
    session?: RunsHistorySession | null
  }>(),
  {
    expandedKey: null,
    activeKey: null,
    overscanPx: 420,
    defaultEstimate: 56,
    resetToken: '',
    fallbackViewportHeight: 560,
    entriesRevision: 0,
    appendInfo: null,
    sessionDiagnostics: null,
    rowTotal: undefined,
    session: null,
  },
)

type GroupEntry = Extract<RunsHistoryVirtualEntry, { type: 'group' }>
type RowEntry = Extract<RunsHistoryVirtualEntry, { type: 'row' }>
type ExpandedEntry = Extract<RunsHistoryVirtualEntry, { type: 'expanded' }>
defineSlots<{
  group(props: { entry: GroupEntry; sticky: boolean }): unknown
  row(props: { entry: RowEntry }): unknown
  expanded(props: { entry: ExpandedEntry }): unknown
}>()

const scrollerRef = ref<HTMLElement | null>(null)
const model = new VirtualListModel()
const stickyIndex = new RunsStickyGroupIndex()
const version = ref(0)
const scrollTop = ref(0)
const viewportHeight = ref(props.fallbackViewportHeight)

const itemEls = new Map<string, HTMLElement>()
const observed = new Set<Element>()
let ro: ResizeObserver | null = null
let diagInstalled = false
let diagObj: { version: number; virtualized: true; snapshot: () => Record<string, unknown>; scrollProfile: () => Record<string, unknown> } | null = null
let disposed = false
/** 已应用的 resetToken（首次挂载只记录，不做 prune） */
let appliedResetToken: string | null = null
let pendingResetPrune = false

// R7：生产路径（传 session）下 rowKeys/rowEntryIndex 直接别名 session 的权威数组/Map（0 份副本）；
// 无 session 的旧单测/旧 harness 兼容路径才构建下列本地 fallback 索引。
const localRowEntryIndex = new Map<string, number>()
const localRowKeys: string[] = []
const entryIndexByOrdinal: number[] = [] // 仅无 session 兼容路径：0-based ordinal → entries 下标
let rowEntryIndex: Map<string, number> = localRowEntryIndex
let rowKeys: string[] = localRowKeys
let entriesRef: RunsHistoryVirtualEntry[] = []
/** 上一次已应用的 entries 长度（R6：entries 可能原地 push，prev===next 且 prev.length 已是新长度，必须单独记录旧边界） */
let appliedEntryCount = 0
/** 上一次已应用的 row 数（诊断用；session 原地 append 后 rowKeys.length 已是新值，不能当旧值） */
let appliedRowCount = 0
/** applyEntries 自身（非 VirtualListModel）的增量诊断：append/同序列不重建 row maps/group 索引 */
const applyDiag = {
  mode: 'none' as 'none' | 'append' | 'same' | 'full',
  prefixComparisons: 0,
  appendedEntries: 0,
  rebuiltEntries: 0,
  updates: 0,
  explicitAppend: false,
  appendFrom: 0,
  existingEntriesScanned: 0,
  existingRowViewsRebuilt: 0,
  existingKeysCopied: 0,
  virtualModelUpdateMode: 'none' as string,
  fallbackReason: null as string | null,
}
/** R6 scroll profiler 计数器（只读 snapshot.scrollProfile；低开销） */
const scrollProfile = {
  scrollEvents: 0,
  scrollHandlerTotalMs: 0,
  scrollHandlerLastMs: 0,
  renderedEvaluations: 0,
  renderedTotalMs: 0,
  renderedLastMs: 0,
  stickyEvaluations: 0,
  stickyTotalMs: 0,
  stickyLastMs: 0,
  visibleEvaluations: 0,
  visibleTotalMs: 0,
  visibleLastMs: 0,
  roCallbacks: 0,
  roEntries: 0,
  heightFlushes: 0,
  heightFlushTotalMs: 0,
  anchorCompensations: 0,
  renderUpdates: 0,
  versionIncrements: 0,
}

/**
 * R6：entries 变化分三条路径：
 * 1) 显式 append contract（props.appendInfo.kind==='append'，revision 匹配、同一稳定 entries 数组、
 *    appendFrom===旧长度）：**不 while 全量 prefix**、不 concat 行键、不重建旧 row maps；
 *    只追加 rowEntryIndex/ordinal 索引 + rowKeys.push + stickyIndex.appendFrom + model.appendEntries（prefix=0）。
 * 2) 显式 reset/fallback/expand/collapse：全量重建（非普通 append；prefix=0，真实记录扫描/keysCopied）。
 * 3) 无 appendInfo（Round5 单测/旧 harness 兼容）：保留旧公共前缀检测路径。
 */
function applyEntries(): void {
  const prev = entriesRef
  const next = props.entries
  const session = props.session || null
  const useLocalIndex = !session
  const oldLen = appliedEntryCount
  const newLen = next.length
  const rev = props.entriesRevision ?? 0
  const info = props.appendInfo || null
  const sameArray = prev === next
  const prevRowCount = appliedRowCount
  let changed = false

  const finishDiag = (): void => {
    if (changed) {
      version.value += 1
      scrollProfile.versionIncrements += 1
    }
    entriesRef = next
    appliedEntryCount = newLen
    appliedRowCount = session ? session.rowCount : localRowKeys.length
    rowKeys = session ? session.rowKeys : localRowKeys
    rowEntryIndex = session ? session.rowEntryIndex : localRowEntryIndex
    applyDiag.updates += 1
    // 新查询 reset（resetToken 变化）才 prune measured；同查询加载更多/滚动绝不 prune
    if (pendingResetPrune) {
      model.resetMeasurementsForQuery(next)
      pendingResetPrune = false
    }
  }

  // ---- 1) 显式 append contract ----
  const explicitAppendOK =
    !!info && info.kind === 'append' && info.revision === rev && sameArray && info.appendFrom === oldLen && newLen >= oldLen
  if (explicitAppendOK) {
    const appended = newLen - oldLen
    if (useLocalIndex) {
      for (let i = oldLen; i < newLen; i++) {
        const e = next[i]
        if (e.type === 'row') {
          localRowEntryIndex.set(e.key, i)
          entryIndexByOrdinal.push(i)
          localRowKeys.push(e.key)
        }
      }
    }
    if (appended > 0) stickyIndex.appendFrom(next, oldLen)
    changed = model.appendEntries(next, oldLen, props.defaultEstimate)
    applyDiag.mode = appended > 0 ? 'append' : 'same'
    applyDiag.prefixComparisons = 0
    applyDiag.appendedEntries = appended
    applyDiag.rebuiltEntries = 0
    applyDiag.explicitAppend = true
    applyDiag.appendFrom = oldLen
    applyDiag.existingEntriesScanned = 0
    applyDiag.existingRowViewsRebuilt = 0
    applyDiag.existingKeysCopied = 0
    applyDiag.virtualModelUpdateMode = model.lastUpdate.mode
    applyDiag.fallbackReason = model.lastExplicitAppendFallback
    finishDiag()
    return
  }

  // ---- 2) 显式 reset / fallback / expand / collapse / contract mismatch → 全量重建 ----
  if (info && info.revision === rev) {
    let fallbackReason: string | null = null
    if (info.kind === 'fallback') fallbackReason = info.reason
    else if (info.kind === 'append') fallbackReason = 'append-contract-mismatch'
    entriesRef = next
    if (useLocalIndex) {
      localRowEntryIndex.clear()
      entryIndexByOrdinal.length = 0
      localRowKeys.length = 0
      let ordinal = 0
      for (let i = 0; i < newLen; i++) {
        const e = next[i]
        if (e.type === 'row') {
          localRowEntryIndex.set(e.key, i)
          entryIndexByOrdinal[ordinal] = i
          localRowKeys.push(e.key)
          ordinal += 1
        }
      }
    }
    stickyIndex.rebuild(next)
    changed = model.replaceEntries(next, props.defaultEstimate)
    applyDiag.mode = 'full'
    applyDiag.prefixComparisons = 0
    applyDiag.appendedEntries = 0
    applyDiag.rebuiltEntries = newLen
    applyDiag.explicitAppend = false
    applyDiag.appendFrom = oldLen
    applyDiag.existingEntriesScanned = newLen
    applyDiag.existingRowViewsRebuilt = newLen
    applyDiag.existingKeysCopied = prevRowCount
    applyDiag.virtualModelUpdateMode = model.lastUpdate.mode
    applyDiag.fallbackReason = fallbackReason
    finishDiag()
    return
  }
  if (info) {
    // appendInfo 与 entriesRevision 不同步：不能误当 append；安全 full rebuild 并记契约原因
    entriesRef = next
    if (useLocalIndex) {
      localRowEntryIndex.clear()
      entryIndexByOrdinal.length = 0
      localRowKeys.length = 0
      let ordinal = 0
      for (let i = 0; i < newLen; i++) {
        const e = next[i]
        if (e.type === 'row') {
          localRowEntryIndex.set(e.key, i)
          entryIndexByOrdinal[ordinal] = i
          localRowKeys.push(e.key)
          ordinal += 1
        }
      }
    }
    stickyIndex.rebuild(next)
    changed = model.replaceEntries(next, props.defaultEstimate)
    applyDiag.mode = 'full'
    applyDiag.prefixComparisons = 0
    applyDiag.appendedEntries = 0
    applyDiag.rebuiltEntries = newLen
    applyDiag.explicitAppend = false
    applyDiag.appendFrom = oldLen
    applyDiag.existingEntriesScanned = newLen
    applyDiag.existingRowViewsRebuilt = newLen
    applyDiag.existingKeysCopied = prevRowCount
    applyDiag.virtualModelUpdateMode = model.lastUpdate.mode
    applyDiag.fallbackReason = 'append-contract-mismatch'
    finishDiag()
    return
  }

  // ---- 3) 兼容路径（Round5 单测/旧 harness 无 appendInfo）：旧公共前缀检测 ----
  let p = 0
  while (p < oldLen && p < newLen && prev[p].key === next[p].key) p += 1
  const prefixComparisons = p + (p < oldLen && p < newLen ? 1 : 0)
  let mode: 'append' | 'same' | 'full'
  let appended = 0
  let rebuilt = 0
  let existingEntriesScanned = 0
  let existingRowViewsRebuilt = 0
  if (p === oldLen && p === newLen) {
    mode = 'same'
  } else if (p === oldLen && newLen > oldLen) {
    mode = 'append'
    appended = newLen - oldLen
    existingEntriesScanned = prefixComparisons
    if (useLocalIndex) {
      for (let i = oldLen; i < newLen; i++) {
        const e = next[i]
        if (e.type === 'row') {
          localRowEntryIndex.set(e.key, i)
          entryIndexByOrdinal.push(i)
          localRowKeys.push(e.key)
        }
      }
    }
    stickyIndex.appendFrom(next, oldLen)
  } else {
    mode = 'full'
    rebuilt = newLen
    existingEntriesScanned = newLen
    existingRowViewsRebuilt = newLen
    if (useLocalIndex) {
      localRowEntryIndex.clear()
      entryIndexByOrdinal.length = 0
      localRowKeys.length = 0
      let ordinal = 0
      for (let i = 0; i < newLen; i++) {
        const e = next[i]
        if (e.type === 'row') {
          localRowEntryIndex.set(e.key, i)
          entryIndexByOrdinal[ordinal] = i
          localRowKeys.push(e.key)
          ordinal += 1
        }
      }
    }
    stickyIndex.rebuild(next)
  }
  entriesRef = next
  changed = model.setEntries(next, props.defaultEstimate)
  applyDiag.mode = mode
  applyDiag.prefixComparisons = prefixComparisons
  applyDiag.appendedEntries = appended
  applyDiag.rebuiltEntries = rebuilt
  applyDiag.explicitAppend = false
  applyDiag.appendFrom = oldLen
  applyDiag.existingEntriesScanned = existingEntriesScanned
  applyDiag.existingRowViewsRebuilt = existingRowViewsRebuilt
  applyDiag.existingKeysCopied = 0
  applyDiag.virtualModelUpdateMode = model.lastUpdate.mode
  applyDiag.fallbackReason = null
  finishDiag()
}

/** 记录 computed 求值 profiling（放在普通函数内，避免在 computed 中直接产生副作用触发 lint；开销极低） */
function recordComputed(kind: 'rendered' | 'sticky' | 'visible', t0: number): void {
  const ms = Math.round((nowMs() - t0) * 100) / 100
  if (kind === 'rendered') {
    scrollProfile.renderedEvaluations += 1
    scrollProfile.renderedLastMs = ms
    scrollProfile.renderedTotalMs = Math.round((scrollProfile.renderedTotalMs + ms) * 100) / 100
  } else if (kind === 'sticky') {
    scrollProfile.stickyEvaluations += 1
    scrollProfile.stickyLastMs = ms
    scrollProfile.stickyTotalMs = Math.round((scrollProfile.stickyTotalMs + ms) * 100) / 100
  } else {
    scrollProfile.visibleEvaluations += 1
    scrollProfile.visibleLastMs = ms
    scrollProfile.visibleTotalMs = Math.round((scrollProfile.visibleTotalMs + ms) * 100) / 100
  }
}

const rendered = computed(() => {
  const t0 = nowMs()
  void version.value
  void scrollTop.value
  void viewportHeight.value
  const range = model.range(scrollTop.value, viewportHeight.value, props.overscanPx)
  const out: Array<{ key: string; type: string; entry: RunsHistoryVirtualEntry; top: number; index: number }> = []
  for (let i = range.start; i < range.end; i++) {
    const entry = entriesRef[i]
    if (!entry) continue
    out.push({ key: entry.key, type: entry.type, entry, top: model.offsetAt(i), index: i })
  }
  recordComputed('rendered', t0)
  return out
})

const totalHeight = computed(() => {
  void version.value
  return model.totalHeight
})

const stickyGroup = computed<RunsHistoryVirtualEntry | null>(() => {
  const t0 = nowMs()
  void version.value
  void scrollTop.value
  // O(log G) 二分；offset 每次实时读 model，不缓存（动态高度/展开/锚点补偿后仍一致）
  const hit = stickyIndex.lookup(model, scrollTop.value)
  const out = hit ? entriesRef[hit.entryIndex] ?? null : null
  recordComputed('sticky', t0)
  return out
})

/** R7：entries 下标 → 0-based 行序号（直接读 row.index；不再维护 N 长 rowOrdinalByEntry 数组） */
function rowOrdinalAtEntry(entryIndex: number): number {
  const e = entriesRef[entryIndex]
  return e && e.type === 'row' ? e.row.index : -1
}

const visibleInfo = computed(() => {
  const t0 = nowMs()
  void version.value
  void scrollTop.value
  void viewportHeight.value
  const v = visibleEntryRange(model, scrollTop.value, viewportHeight.value)
  let firstRow = -1
  let lastRow = -1
  for (let i = v.start; i <= v.end && i < entriesRef.length; i++) {
    const ord = rowOrdinalAtEntry(i)
    if (ord >= 0) {
      if (firstRow < 0) firstRow = ord
      lastRow = ord
    }
  }
  // 可见窗口的末端可能落在 group header 上；向后/向前找最近行
  if (firstRow < 0) {
    for (let i = Math.min(v.end, entriesRef.length - 1); i < entriesRef.length; i++) {
      const ord = rowOrdinalAtEntry(i)
      if (ord >= 0) { firstRow = ord; lastRow = ord; break }
    }
  }
  recordComputed('visible', t0)
  return { firstRow, lastRow }
})

// ---------------------------- 测量 / observer ----------------------------
function setItemEl(key: string, el: Element | null): void {
  const prev = itemEls.get(key)
  const next = (el as HTMLElement | null) || null
  if (prev && prev !== next) {
    if (observed.has(prev)) { ro?.unobserve(prev); observed.delete(prev) }
    itemEls.delete(key)
  }
  if (next) {
    itemEls.set(key, next)
    if (ro && !observed.has(next)) { ro.observe(next); observed.add(next) }
  }
}

/**
 * 一轮 ResizeObserver 更新先收集到 pendingHeights；同一微任务内多次 RO 回调合并为一次 flush：
 * 一次 model.applyHeights（一次结构更新）+ 一次锚点补偿。卸载后丢弃 pending。
 */
const pendingHeights = new Map<string, number>()
let heightFlushScheduled = false
let heightFlushCount = 0
let lastHeightBatch: { entries: number; changed: boolean; flushIndex: number } = { entries: 0, changed: false, flushIndex: 0 }

function onResize(roEntries: ResizeObserverEntry[]): void {
  if (!roEntries.length || disposed) return
  scrollProfile.roCallbacks += 1
  scrollProfile.roEntries += roEntries.length
  for (const re of roEntries) {
    const el = re.target as HTMLElement
    // 滚动容器自身尺寸变化：用 RO 的 contentRect 更新视口高，避免 entries 更新后读 clientHeight 强制同步布局
    if (el === scrollerRef.value) {
      const h = Math.round((re as ResizeObserverEntry & { contentRect?: DOMRectReadOnly }).contentRect?.height || 0)
      if (h > 0 && h !== viewportHeight.value) viewportHeight.value = h
      continue
    }
    const key = el.getAttribute('data-vkey')
    if (!key) continue
    // Round6：优先用 RO 提供的观察尺寸（borderBoxSize/contentRect），避免滚动中额外同步 layout read；
    // 测试/旧环境无尺寸字段时回退 getBoundingClientRect。
    const bb = (re as ResizeObserverEntry & { borderBoxSize?: ReadonlyArray<{ blockSize?: number }> }).borderBoxSize
    const boxH = bb && bb[0] && typeof bb[0].blockSize === 'number' && bb[0].blockSize > 0 ? bb[0].blockSize : 0
    const contentH = (re as ResizeObserverEntry & { contentRect?: DOMRectReadOnly }).contentRect?.height || 0
    const h = boxH || contentH || el.getBoundingClientRect().height
    if (h > 0) pendingHeights.set(key, h)
  }
  if (!pendingHeights.size || heightFlushScheduled) return
  heightFlushScheduled = true
  // 微任务合并：同一批 RO 回调（含同一帧内分多次回调）只触发一次高度结构更新
  queueMicrotask(() => {
    heightFlushScheduled = false
    if (disposed || !pendingHeights.size) return
    const updates: Array<{ key: string; height: number }> = []
    for (const [key, height] of pendingHeights) updates.push({ key, height })
    pendingHeights.clear()
    const flushT0 = nowMs()
    const anchorIndex = model.indexAtOffset(scrollTop.value)
    const beforeAnchor = model.offsetAt(anchorIndex)
    const changed = model.applyHeights(updates)
    heightFlushCount += 1
    scrollProfile.heightFlushes += 1
    scrollProfile.heightFlushTotalMs = Math.round((scrollProfile.heightFlushTotalMs + (nowMs() - flushT0)) * 100) / 100
    lastHeightBatch = { entries: updates.length, changed, flushIndex: heightFlushCount }
    if (!changed) return
    version.value += 1
    scrollProfile.versionIncrements += 1
    const afterAnchor = model.offsetAt(anchorIndex)
    const delta = afterAnchor - beforeAnchor
    if (Math.abs(delta) > 0.5) {
      // 上方 entry 高度变化：保持视口锚点内容不跳
      scrollProfile.anchorCompensations += 1
      void nextTick(() => {
        if (disposed) return
        const sc = scrollerRef.value
        if (!sc) return
        const target = Math.max(0, sc.scrollTop + delta)
        sc.scrollTop = target
        scrollTop.value = sc.scrollTop
      })
    }
  })
}

function setViewportHeight(): void {
  const el = scrollerRef.value
  const h = el && el.clientHeight > 0 ? el.clientHeight : props.fallbackViewportHeight
  if (h !== viewportHeight.value) viewportHeight.value = h
}

// ---------------------------- 滚动 / 诊断 ----------------------------
function onScroll(): void {
  const t0 = nowMs()
  const el = scrollerRef.value
  if (!el) return
  scrollTop.value = el.scrollTop
  scrollProfile.scrollEvents += 1
  scrollProfile.scrollHandlerLastMs = Math.round((nowMs() - t0) * 100) / 100
  scrollProfile.scrollHandlerTotalMs += scrollProfile.scrollHandlerLastMs
}

function resetScroll(): void {
  const el = scrollerRef.value
  scrollTop.value = 0
  if (el && el.scrollTop !== 0) el.scrollTop = 0
}

function getSnapshot(): Record<string, unknown> {
  const renderedList = rendered.value
  const renderedRows = renderedList.filter((r) => r.type === 'row')
  const rowHeights: Record<string, number> = {}
  for (const r of renderedList) rowHeights[r.key] = Math.round(model.heightAt(r.index) * 100) / 100
  const vis = visibleInfo.value
  const stickyVisible = stickyGroup.value !== null
  const upd = model.getUpdateStats()
  const expandedKeys: string[] = []
  for (const e of entriesRef) if (e.type === 'expanded') expandedKeys.push(e.row.key)
  return {
    virtualized: true,
    version: 3,
    loadedCount: props.loadedCount,
    entriesCount: entriesRef.length,
    domNodes: typeof document !== 'undefined' ? document.getElementsByTagName('*').length : 0,
    rowKeys: rowKeys.slice(),
    rowKeysLength: rowKeys.length,
    rowTotal: props.rowTotal ?? rowKeys.length,
    // R7：结构级内存诊断（只读计数；session 路径下本地 rowKeys/rowEntryIndex 不复制）
    rowViews: props.session ? props.session.rowViewCount : rowKeys.length,
    rowViewsAllocated: props.session ? props.session.rowViewCount : rowKeys.length,
    mapSizes: {
      localRowEntryIndex: localRowEntryIndex.size,
      localEntryIndexByOrdinal: entryIndexByOrdinal.length,
      itemEls: itemEls.size,
      observed: observed.size,
      sessionRowEntryIndex: props.session ? props.session.rowEntryIndex.size : 0,
      sessionNodeByDay: props.session ? props.session.mapSizes.nodeByDay : 0,
      keyToOrdinal: 0,
    },
    offsetDiag: model.offsetDiag,
    memoryDiag: model.memoryDiag,
    entriesRevision: props.entriesRevision ?? 0,
    renderedRows: renderedRows.length,
    renderedKeys: renderedList.map((r) => r.key),
    renderedStart: renderedList.length ? renderedList[0].index : 0,
    renderedEnd: renderedList.length ? renderedList[renderedList.length - 1].index : -1,
    visibleStart: vis.firstRow,
    visibleEnd: vis.lastRow,
    expandedKeys,
    rowHeights,
    measuredKeyCount: model.measuredKeyCount,
    scrollTop: Math.round(scrollTop.value * 100) / 100,
    viewportHeight: viewportHeight.value,
    totalHeight: Math.round(model.totalHeight * 100) / 100,
    overscanPx: props.overscanPx,
    hasMore: props.hasMore,
    mode: props.mode,
    // ---- Round5 诊断（只读数字/key，无正文） ----
    stickyVisible,
    groupEntryIndicesLength: stickyIndex.groupCount,
    sticky: {
      groupCount: stickyIndex.groupCount,
      lastComparisons: stickyIndex.last.comparisons,
      lastVisitedGroups: stickyIndex.last.visitedGroups,
      lastOffsetReads: stickyIndex.last.offsetReads,
      lastEntryIndex: stickyIndex.last.entryIndex,
      lastResult: stickyIndex.last.result,
      lookupCount: stickyIndex.lookupCount,
      totalComparisons: stickyIndex.totalComparisons,
      totalVisitedGroups: stickyIndex.totalVisitedGroups,
      totalOffsetReads: stickyIndex.totalOffsetReads,
      maxComparisons: stickyIndex.maxComparisons,
      entriesScanned: stickyIndex.entriesScanned,
    },
    lastUpdate: upd.last,
    updateStats: upd.cumulative,
    applyEntriesDiag: {
      ...applyDiag,
      modelLastMode: model.lastUpdate.mode,
      modelPrefixComparisons: model.lastUpdate.prefixComparisons,
      modelOffsetsComputed: model.lastUpdate.offsetsComputed,
      modelRebuiltEntries: model.lastUpdate.rebuiltEntries,
      modelExplicitFallback: model.lastExplicitAppendFallback,
    },
    heightFlushCount,
    lastHeightBatch: { ...lastHeightBatch },
    // ---- Round6 诊断：session 增量管线 + scroll profiler（只读数字） ----
    session: props.sessionDiagnostics ? { ...props.sessionDiagnostics } : null,
    scrollProfile: { ...scrollProfile },
  }
}

function installDiag(): void {
  if (typeof window === 'undefined') return
  diagObj = Object.freeze({
    version: 1 as const,
    virtualized: true as const,
    snapshot: getSnapshot,
    // 低开销逐帧 profiler 读取（不像 snapshot 那样复制 rowKeys/expandedKeys）
    scrollProfile: () => ({ ...scrollProfile }),
  })
  ;(window as unknown as Record<string, unknown>).__D2X_RUNS_VIRTUAL__ = diagObj
  diagInstalled = true
}

// ---------------------------- 键盘导航 ----------------------------
async function focusRowOrdinal(ord: number): Promise<void> {
  const total = rowKeys.length
  if (!total) return
  const target = Math.max(0, Math.min(total - 1, ord))
  const key = rowKeys[target]
  const entryIdx = props.session ? props.session.entryIndexOfOrdinal(target) : entryIndexByOrdinal[target]
  if (entryIdx === undefined) return
  const sc = scrollerRef.value
  if (!sc) return
  const top = model.offsetAt(entryIdx)
  const h = model.heightAt(entryIdx)
  const vh = viewportHeight.value
  const cur = sc.scrollTop
  let next = cur
  if (top < cur + 2) next = top
  else if (top + h > cur + vh - 2) next = top + h - vh + 2
  // 目标太远（未渲染）：直接滚到中间再渲染
  if (Math.abs(next - cur) > vh * 0.8) next = model.scrollTopForIndex(entryIdx, vh, 'center')
  if (next !== cur) {
    sc.scrollTop = Math.max(0, next)
    scrollTop.value = sc.scrollTop
  }
  await nextTick()
  await nextTick()
  let el = itemEls.get(key)
  if (!el) {
    // 极端：仍未渲染 → 居中一次再等
    sc.scrollTop = model.scrollTopForIndex(entryIdx, vh, 'center')
    scrollTop.value = sc.scrollTop
    await nextTick(); await nextTick()
    el = itemEls.get(key)
  }
  const btn = el?.querySelector<HTMLElement>('.hrow')
  btn?.focus({ preventScroll: true })
}

function onKeydown(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
  const targetEl = e.target as HTMLElement | null
  const inList = targetEl === scrollerRef.value || !!targetEl?.closest?.('.hrow, .h-expand')
  if (!inList) return
  const total = rowKeys.length
  if (!total) return
  const rowEl = targetEl?.closest?.('.hrow') as HTMLElement | null
  const curKey = rowEl?.getAttribute('data-history-key') || ''
  let cur = curKey ? rowEntryIndex.get(curKey) : undefined
  let curOrd = cur !== undefined ? rowOrdinalAtEntry(cur) : -1
  const vis = visibleInfo.value
  if (curOrd < 0) curOrd = vis.firstRow >= 0 ? vis.firstRow : 0
  let nextOrd: number
  switch (e.key) {
    case 'ArrowDown': nextOrd = curOrd + 1; break
    case 'ArrowUp': nextOrd = curOrd - 1; break
    case 'Home': nextOrd = 0; break
    case 'End': nextOrd = total - 1; break
    case 'PageDown': {
      const v = visibleEntryRange(model, scrollTop.value + viewportHeight.value * 0.9, viewportHeight.value)
      let o = -1
      for (let i = v.start; i <= v.end && i < entriesRef.length; i++) { const ro = rowOrdinalAtEntry(i); if (ro >= 0) { o = ro; break } }
      nextOrd = o >= 0 ? o : Math.min(total - 1, curOrd + 5)
      if (nextOrd <= curOrd) nextOrd = Math.min(total - 1, curOrd + 5)
      break
    }
    case 'PageUp': {
      const v = visibleEntryRange(model, Math.max(0, scrollTop.value - viewportHeight.value * 0.9), viewportHeight.value)
      let o = -1
      for (let i = v.end - 1; i >= v.start && i >= 0; i--) { const ro = rowOrdinalAtEntry(i); if (ro >= 0) { o = ro; break } }
      nextOrd = o >= 0 ? o : Math.max(0, curOrd - 5)
      if (nextOrd >= curOrd) nextOrd = Math.max(0, curOrd - 5)
      break
    }
    default:
      return
  }
  e.preventDefault()
  nextOrd = Math.max(0, Math.min(total - 1, nextOrd))
  void focusRowOrdinal(nextOrd)
}

async function focusRowByKey(key: string | null | undefined): Promise<boolean> {
  if (!key) return false
  const entryIdx = rowEntryIndex.get(key)
  if (entryIdx === undefined) return false
  const ordinal = rowOrdinalAtEntry(entryIdx)
  if (ordinal < 0) return false
  await focusRowOrdinal(ordinal)
  return itemEls.has(key)
}

// ---------------------------- 生命周期 / watchers ----------------------------
// entries 与 resetToken 联合 watch：resetToken 变化 → 回顶 + 标记 prune（仅新查询清失效 measured）；
// 加载更多只改 entries、不改 resetToken → append-only，保留全部 measured 与 scrollTop。
watch(
  [() => props.entriesRevision, () => props.entries, () => props.resetToken] as const,
  ([, , token]) => {
    if (appliedResetToken === null) {
      appliedResetToken = token
    } else if (token !== appliedResetToken) {
      appliedResetToken = token
      pendingResetPrune = true
      resetScroll()
    }
    applyEntries()
    void nextTick(() => {
      // Round5：不再在每次 entries 更新后读 clientHeight（会强制同步 layout，baseline trace 中 ≈209ms）。
      // 视口高只由 onMounted + 滚动容器自身的 ResizeObserver(contentRect) 更新。
      // 仅在非回顶的 full/缩短场景（例如收起展开行）把 scrollTop 钳到合法范围；append 只增不减无需读。
      const sc = scrollerRef.value
      if (sc && scrollTop.value > 0 && (applyDiag.mode === 'full')) {
        const max = Math.max(0, model.totalHeight - viewportHeight.value)
        if (sc.scrollTop > max) {
          sc.scrollTop = max
          scrollTop.value = sc.scrollTop
        }
      }
    })
  },
  { immediate: true },
)

onMounted(() => {
  disposed = false
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(onResize)
    if (scrollerRef.value) ro.observe(scrollerRef.value)
  }
  for (const el of itemEls.values()) {
    if (ro && !observed.has(el)) { ro.observe(el); observed.add(el) }
  }
  setViewportHeight()
  installDiag()
})

onUpdated(() => {
  scrollProfile.renderUpdates += 1
})

onBeforeUnmount(() => {
  disposed = true
  pendingHeights.clear()
  heightFlushScheduled = false
  ro?.disconnect()
  ro = null
  observed.clear()
  itemEls.clear()
  stickyIndex.clear()
  model.release()
  localRowEntryIndex.clear()
  localRowKeys.length = 0
  rowEntryIndex = localRowEntryIndex
  rowKeys = localRowKeys
  entryIndexByOrdinal.length = 0
  entriesRef = []
  appliedEntryCount = 0
  appliedRowCount = 0
  if (typeof window !== 'undefined' && diagInstalled) {
    const w = window as unknown as Record<string, unknown>
    if (w.__D2X_RUNS_VIRTUAL__ === diagObj) delete w.__D2X_RUNS_VIRTUAL__
  }
  diagInstalled = false
})

defineExpose({
  getSnapshot,
  resetScroll,
  scrollToIndex: (index: number) => {
    const target = Math.max(0, Math.min(rowKeys.length - 1, index))
    const idx = props.session ? props.session.entryIndexOfOrdinal(target) : entryIndexByOrdinal[target]
    if (idx === undefined) return
    const sc = scrollerRef.value
    if (!sc) return
    sc.scrollTop = model.scrollTopForIndex(idx, viewportHeight.value, 'start')
    scrollTop.value = sc.scrollTop
  },
  focusRowByKey,
  focusRowByOrdinal: focusRowOrdinal,
})
</script>

<template>
  <div
    ref="scrollerRef"
    class="v-scroll scroll"
    role="region"
    aria-label="同步历史列表，可滚动"
    tabindex="0"
    :data-virtualized="'1'"
    @scroll.passive="onScroll"
    @keydown="onKeydown"
  >
    <!-- 吸顶分组头：仅按当前滚动位置渲染一个覆盖层，不占高度；真实分组头仍在虚拟条目流中 -->
    <div v-if="stickyGroup" class="v-sticky" aria-hidden="true">
      <slot name="group" :entry="stickyGroup as GroupEntry" :sticky="true" />
    </div>
    <div class="v-spacer" :style="{ height: totalHeight + 'px' }" role="list" aria-label="同步历史条目">
      <div
        v-for="v in rendered"
        :key="v.key"
        class="v-item"
        :class="'v-' + v.type"
        :data-vkey="v.key"
        :data-vtype="v.type"
        role="listitem"
        :style="{ transform: `translate3d(0, ${v.top}px, 0)` }"
        :ref="(el) => setItemEl(v.key, el as Element | null)"
      >
        <slot v-if="v.type === 'group'" name="group" :entry="v.entry as GroupEntry" :sticky="false" />
        <slot v-else-if="v.type === 'row'" name="row" :entry="v.entry as RowEntry" />
        <slot v-else name="expanded" :entry="v.entry as ExpandedEntry" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.v-scroll {
  position: relative;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
}
.v-spacer {
  position: relative;
  width: 100%;
  min-height: 1px;
}
.v-item {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  will-change: transform;
  contain: layout style;
}
.v-sticky {
  position: sticky;
  top: 0;
  height: 0;
  z-index: 6;
  overflow: visible;
  pointer-events: none;
}
.v-sticky :deep(.hgroup) {
  padding-top: 0;
  background: linear-gradient(180deg, #fbfcfe, #f7f9fc);
  width: 100%;
}
</style>
