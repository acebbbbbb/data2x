<script setup lang="ts">
/**
 * Round 5 JOBS-VIRTUAL：Jobs 扁平虚拟列表（group-header / group-child / loose-job 按行虚拟化）。
 *
 * - 滚动容器 [data-jobs-virtual-scroll] 有明确 CSS 高度；内层 spacer 仅撑总高度（role=presentation），
 *   仅可视窗口 ± overscan 的行被渲染（加上正在聚焦的 pinned 行），不整组渲染、不 display:none。
 * - 动态行高由 ResizeObserver 实测；改变时用锚点行 key + 相对偏移补偿 scrollTop（见 jobsVirtualList.ts）。
 * - 加载更多/append：props.appendFrom = 旧行数 → appendRows O(新行)，保持 scrollTop 与顶部锚点；
 *   props.appendFrom = null（新查询/排序/size/重放/刷新/操作后）→ 全量 setRows、清 measured、回顶。
 * - 焦点：focusin 记录 pinnedKey，聚焦行滚出窗口仍保留在 DOM（不丢焦点到 body）；聚焦行因数据重置/
 *   删除被移除时 after-update 兜底把焦点交给滚动容器；ArrowUp/Down/Home/End/PageUp/PageDown 按行移动焦点。
 * - ARIA：滚动容器 role=list，行 role=listitem + aria-posinset/setsize/level/label；spacer 不混入 listitem。
 * - 只读诊断：window.__D2X_JOBS_VIRTUAL__.snapshot()（只 key/计数/范围/高度/耗时，无任务正文/凭证；卸载清理）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, watch } from 'vue'
import {
  JobsVirtualGeometry,
  jobsVirtualRenderIndices,
  jobsVirtualRowAria,
  type JobVirtualRow,
  type JobsHeightUpdate,
} from '../../lib/jobsVirtualList'

interface Props {
  rows: readonly JobVirtualRow[]
  version: number
  appendFrom: number | null
  /** 可选的模型诊断函数（JobsListDiagnostics，仅计数/耗时/keys）；合并进 snapshot().accumulator。 */
  diagnostics?: () => unknown
  overscanPx?: number
  defaultEstimate?: number
  ariaLabel?: string
  /** 服务端当前查询的 matched_tasks（仅用于 snapshot.matchedTasks 诊断，不参与渲染）。 */
  matchedTasks?: number
}
const props = withDefaults(defineProps<Props>(), {
  overscanPx: 420,
  defaultEstimate: 68,
  ariaLabel: '同步任务列表',
})

const scroller = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(0)
const pinnedKey = ref<string | null>(null)
const geometryVersion = ref(0)

const geom = new JobsVirtualGeometry({ defaultEstimate: props.defaultEstimate, overscanPx: props.overscanPx })
let lastVersion = -1
let focusBeforeUpdate: string | null = null
/** 键盘导航（Arrow/Home/End/PageUp/PageDown）目标行：动态实测后继续确保它在视口内；wheel/pointer 取消。 */
let revealKey: string | null = null
/** 最近一次真正获得焦点的扁平行 key：按钮 busy→disabled 导致焦点先掉到 body 时仍能确定归属行。 */
let lastFocusedRowKey: string | null = null
let focusOutTimer: ReturnType<typeof setTimeout> | null = null
let ro: ResizeObserver | null = null
const observed = new Map<Element, string>()

interface RenderedItem {
  key: string
  index: number
  offset: number
  row: JobVirtualRow
  aria: ReturnType<typeof jobsVirtualRowAria>
}

const rendered = computed<RenderedItem[]>(() => {
  // 显式依赖：props.version（行对象原地更新）、geometryVersion（高度/追加）、scrollTop、viewport、pin
  void props.version
  void geometryVersion.value
  void scrollTop.value
  void viewportHeight.value
  void pinnedKey.value
  const n = geom.count
  if (!n) return []
  const range = geom.range(scrollTop.value, viewportHeight.value, props.overscanPx)
  const pinIdx = pinnedKey.value ? geom.indexOfKey(pinnedKey.value) : -1
  const indices = jobsVirtualRenderIndices(range, pinIdx, n)
  const out: RenderedItem[] = []
  for (const i of indices) {
    const row = props.rows[i]
    if (!row) continue
    out.push({
      key: row.key,
      index: i,
      offset: geom.offsetAt(i),
      row,
      aria: jobsVirtualRowAria(row, i, n),
    })
  }
  return out
})

const totalRows = computed(() => {
  void props.version
  void geometryVersion.value
  return geom.count
})

const rangeInfo = computed(() => {
  void props.version
  void geometryVersion.value
  void scrollTop.value
  void viewportHeight.value
  void pinnedKey.value
  const r = geom.range(scrollTop.value, viewportHeight.value, props.overscanPx)
  const v = geom.visibleRange(scrollTop.value, viewportHeight.value)
  return {
    rangeStart: r.start,
    rangeEnd: r.end,
    visibleStart: v.start,
    visibleEnd: v.end,
    rendered: rendered.value.length,
    totalRows: geom.count,
    totalHeight: geom.totalHeight,
    measuredCount: geom.measuredCount,
  }
})

function findRowElementByIndex(index: number): HTMLElement | null {
  const sc = scroller.value
  if (!sc) return null
  const els = sc.querySelectorAll<HTMLElement>('[data-vrow-index]')
  for (const el of els) if (Number(el.dataset.vrowIndex) === index) return el
  return null
}
function findRowElementByKey(key: string): HTMLElement | null {
  const sc = scroller.value
  if (!sc) return null
  const els = sc.querySelectorAll<HTMLElement>('[data-vrow-key]')
  for (const el of els) if (el.dataset.vrowKey === key) return el
  return null
}
function firstFocusable(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )
}
function focusedRowKey(): string | null {
  const sc = scroller.value
  const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
  if (!sc || !active || active === document.body || !sc.contains(active)) return null
  const rowEl = active.closest?.('[data-vrow-key]') as HTMLElement | null
  return rowEl?.dataset.vrowKey ?? null
}

/* ------------------------------ props.version → 几何同步 ------------------------------ */

function resetScrollForReplace(): void {
  scrollTop.value = 0
  const sc = scroller.value
  if (sc && sc.scrollTop !== 0) sc.scrollTop = 0
}

function syncGeometry(): void {
  if (lastVersion === props.version) return
  focusBeforeUpdate = focusedRowKey() ?? lastFocusedRowKey
  const wasCount = geom.count
  lastVersion = props.version
  const af = props.appendFrom
  if (af !== null && af === wasCount && props.rows.length >= wasCount) {
    // append fast path：仅把尾部新行交给几何（O(new rows)），保留 measured 与 scrollTop/锚点。
    const newRows = props.rows.slice(af)
    if (newRows.length) geom.appendRows(newRows)
  } else {
    // 新查询 / 全量替换 / 结构异常回退：重建几何、清 measured、回顶。
    geom.setRows(props.rows, { clearMeasured: true })
    resetScrollForReplace()
    revealKey = null
  }
  if (pinnedKey.value && geom.indexOfKey(pinnedKey.value) < 0) pinnedKey.value = null
  geometryVersion.value += 1
  void nextTick(() => afterGeometryCommit())
}

function afterGeometryCommit(): void {
  syncObservedElements()
  // 全量替换/重置时 measured 被清空，但 key 相同且 DOM 复用的行不会再次触发 ResizeObserver；
  // 每次几何发布后在 DOM 更新完成的下一 tick 主动实测当前渲染行，避免 geometry 仍用估算高度
  // （表现为 DOM 行高 85 vs layout 68、滚动/空窗口判断基于错的高度）。
  // append（rows 已测）无需再强制 getBoundingClientRect；只在有未测量 rendered 行时实测。
  if (rendered.value.some((it) => !geom.hasMeasured(it.key))) refreshMeasurements()
  const key = focusBeforeUpdate
  focusBeforeUpdate = null
  if (!key) return
  const sc = scroller.value
  if (!sc) return
  const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
  if (active && active !== document.body && sc.contains(active)) return
  const rowEl = findRowElementByKey(key)
  const target = rowEl ? firstFocusable(rowEl) ?? rowEl : null
  if (target) {
    target.focus({ preventScroll: true })
    lastFocusedRowKey = key
  } else {
    sc.focus({ preventScroll: true })
    lastFocusedRowKey = null
  }
}

// 默认 flush='pre'：等父组件一次 patch 把 rows/version/appendFrom 全部赋值完，再在组件重渲染前同步几何；
// 不能用 flush='sync'——父模板按 rows→version→appendFrom 顺序 patch，version 先到会读到旧 appendFrom。
watch(() => props.version, syncGeometry, { immediate: true })

/* ------------------------------ 滚动 / 视口 ------------------------------ */

function onScroll(): void {
  const el = scroller.value
  if (!el) return
  if (el.scrollTop !== scrollTop.value) scrollTop.value = el.scrollTop
}

function updateViewport(): void {
  const el = scroller.value
  if (!el) return
  const h = el.clientHeight || Math.round(el.getBoundingClientRect().height) || 0
  if (h !== viewportHeight.value) viewportHeight.value = h
}
function onWindowResize(): void {
  updateViewport()
}

/* ------------------------------ ResizeObserver 动态行高 ------------------------------ */

function syncObservedElements(): void {
  const sc = scroller.value
  if (!sc || !ro) return
  const els = sc.querySelectorAll<HTMLElement>('[data-vrow-key]')
  const current = new Set<Element>()
  for (const el of els) current.add(el)
  for (const [el] of observed) {
    if (!current.has(el)) {
      try {
        ro.unobserve(el)
      } catch {
        /* ignore */
      }
      observed.delete(el)
    }
  }
  for (const el of els) {
    if (!observed.has(el)) {
      observed.set(el, el.dataset.vrowKey || '')
      ro.observe(el)
    }
  }
}

function applyMeasurements(updates: JobsHeightUpdate[]): void {
  if (!updates.length) return
  const el = scroller.value
  const current = el ? el.scrollTop : scrollTop.value
  const beforeMeasured = geom.measuredCount
  const res = geom.applyHeightsWithAnchor(updates, current)
  const measuredChanged = geom.measuredCount !== beforeMeasured
  // 实测高度与此前完全一致且没有新增 measured 时不再触发重渲染（避免无意义/递归更新）。
  if (!res.changed && !measuredChanged) return
  // measuredCount 可能变化（即使高度与估算一致）→ 统一 bump 触发诊断 attrs/渲染。
  geometryVersion.value += 1
  if (el && res.changed && Math.abs(res.scrollTop - current) >= 0.5) {
    el.scrollTop = res.scrollTop
    if (scrollTop.value !== el.scrollTop) scrollTop.value = el.scrollTop
  }
  // 键盘导航的目标行：若本轮实测让总高/行高变化使其离开视口（尤其 End 到最后一行），
  // 继续把目标行滚回视口；用户 wheel/pointer 会清 revealKey，故不阻碍手动滚动离开 pin 行。
  if (revealKey) revealActiveRow()
}

/** 仅在键盘导航后：把 revealKey 对应行保持在视口内（含末行底部对齐）。 */
function revealActiveRow(): void {
  if (!revealKey) return
  const sc = scroller.value
  if (!sc) return
  const idx = geom.indexOfKey(revealKey)
  if (idx < 0) {
    revealKey = null
    return
  }
  const top = geom.offsetAt(idx)
  const h = geom.heightAt(idx)
  const vh = sc.clientHeight || viewportHeight.value || 600
  const maxScroll = Math.max(0, geom.totalHeight - vh)
  const st = sc.scrollTop
  let next = st
  if (top < st) next = Math.max(0, Math.min(maxScroll, top - 8))
  else if (top + h > st + vh) next = Math.min(maxScroll, top + h - vh + 8)
  next = Math.max(0, Math.min(maxScroll, next))
  if (Math.abs(next - st) >= 0.5) {
    sc.scrollTop = next
    if (scrollTop.value !== sc.scrollTop) scrollTop.value = sc.scrollTop
  }
}

function onUserWheel(): void {
  revealKey = null
}
function onUserPointer(): void {
  revealKey = null
}
function onDocumentPointerDown(ev: PointerEvent): void {
  const sc = scroller.value
  const t = ev.target as Node | null
  if (sc && t && !sc.contains(t)) {
    lastFocusedRowKey = null
    revealKey = null
  }
}
function onDocumentFocusIn(ev: FocusEvent): void {
  const sc = scroller.value
  const t = ev.target as Node | null
  if (!sc || !t) return
  if (t === sc || sc.contains(t)) return
  // 焦点移到滚动容器之外的真实控件（搜索框/弹框/分页等）→ 不再保留行焦点；body 除外：
  // 聚焦按钮被 disabled 时浏览器会把焦点移到 body，此时要保留 lastFocusedRowKey 供行替换后 fallback。
  if (t !== document.body) {
    lastFocusedRowKey = null
    revealKey = null
  }
}

function handleResize(entries: ResizeObserverEntry[]): void {
  if (!scroller.value) return
  let scrollerChanged = false
  const updates: JobsHeightUpdate[] = []
  for (const entry of entries) {
    const el = entry.target as HTMLElement
    if (el === scroller.value) {
      scrollerChanged = true
      continue
    }
    const key = observed.get(el)
    if (!key) continue
    const h = el.getBoundingClientRect().height
    if (Number.isFinite(h) && h > 0) updates.push({ key, height: h })
  }
  if (scrollerChanged) updateViewport()
  if (updates.length) applyMeasurements(updates)
}

function refreshMeasurements(): void {
  const sc = scroller.value
  if (!sc) return
  const updates: JobsHeightUpdate[] = []
  for (const el of sc.querySelectorAll<HTMLElement>('[data-vrow-key]')) {
    const key = el.dataset.vrowKey
    if (!key) continue
    const h = el.getBoundingClientRect().height
    if (Number.isFinite(h) && h > 0) updates.push({ key, height: h })
  }
  if (updates.length) applyMeasurements(updates)
}

/* ------------------------------ 焦点 / 键盘 / ARIA ------------------------------ */

function onFocusIn(ev: FocusEvent): void {
  if (focusOutTimer) {
    clearTimeout(focusOutTimer)
    focusOutTimer = null
  }
  const t = ev.target as HTMLElement | null
  const rowEl = t?.closest?.('[data-vrow-key]') as HTMLElement | null
  if (rowEl && scroller.value?.contains(rowEl)) {
    const key = rowEl.dataset.vrowKey || null
    if (key) {
      pinnedKey.value = key
      lastFocusedRowKey = key
    }
    return
  }
  if (t && t === scroller.value) lastFocusedRowKey = null
}

function onFocusOut(ev: FocusEvent): void {
  const next = ev.relatedTarget as Node | null
  if (next && scroller.value?.contains(next)) return
  if (next) {
    // 焦点移到滚动容器之外的真实控件（搜索框/弹框/分页）：清空保留的行焦点与 reveal。
    lastFocusedRowKey = null
    revealKey = null
  } else {
    // relatedTarget=null：可能是 blur，也可能是聚焦按钮因 busy 变 disabled（操作中）被浏览器移到 body。
    // 只有来自仍可用且仍挂载的节点才清除；disabled（或即将卸载）的按钮保留最后聚焦行，供几何替换后 fallback。
    const prev = ev.target as HTMLElement | null
    const prevDisabled = !!prev && typeof (prev as HTMLButtonElement).disabled === 'boolean' && (prev as HTMLButtonElement).disabled
    if (prev && prev.isConnected && !prevDisabled) lastFocusedRowKey = null
  }
  if (focusOutTimer) clearTimeout(focusOutTimer)
  focusOutTimer = setTimeout(() => {
    focusOutTimer = null
    const sc = scroller.value
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (sc && active && sc.contains(active)) return
    pinnedKey.value = null
  }, 0)
}

function scrollRowIntoView(index: number): void {
  const el = scroller.value
  if (!el) return
  const n = geom.count
  if (!n) return
  const idx = Math.max(0, Math.min(n - 1, index))
  const top = geom.offsetAt(idx)
  const h = geom.heightAt(idx)
  const vh = el.clientHeight || viewportHeight.value || 600
  const st = el.scrollTop
  let next = st
  if (top < st) next = Math.max(0, top - 8)
  else if (top + h > st + vh) next = Math.min(Math.max(0, geom.totalHeight - vh), top + h - vh + 8)
  next = Math.max(0, Math.min(geom.totalHeight, next))
  if (next !== st) {
    el.scrollTop = next
    if (scrollTop.value !== el.scrollTop) scrollTop.value = el.scrollTop
  }
}

async function focusRowIndex(index: number): Promise<void> {
  const sc = scroller.value
  if (!sc || !geom.count) return
  const target = Math.max(0, Math.min(geom.count - 1, index))
  scrollRowIntoView(target)
  await nextTick()
  let rowEl = findRowElementByIndex(target)
  if (!rowEl) {
    await nextTick()
    rowEl = findRowElementByIndex(target)
  }
  if (!rowEl) {
    const key = geom.keyAt(target)
    if (key) pinnedKey.value = key
    await nextTick()
    rowEl = findRowElementByIndex(target)
  }
  if (!rowEl) {
    sc.focus({ preventScroll: true })
    return
  }
  pinnedKey.value = geom.keyAt(target)
  revealKey = geom.keyAt(target)
  lastFocusedRowKey = revealKey
  const targetEl = firstFocusable(rowEl) ?? rowEl
  targetEl.focus({ preventScroll: true })
  revealActiveRow()
}

function onKeydown(ev: KeyboardEvent): void {
  if (ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey) return
  const sc = scroller.value
  if (!sc) return
  const t = ev.target as HTMLElement | null
  if (!t) return
  const tag = t.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) return
  const key = ev.key
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End' && key !== 'PageDown' && key !== 'PageUp') return
  const n = geom.count
  if (!n) return
  const rowEl = t.closest?.('[data-vrow-key]') as HTMLElement | null
  let current = -1
  if (rowEl) {
    const parsed = Number(rowEl.dataset.vrowIndex)
    if (Number.isFinite(parsed)) current = parsed
  }
  const vh = viewportHeight.value || sc.clientHeight || 600
  const approxRowH = Math.max(28, geom.heightAt(current >= 0 ? current : 0) || 62)
  const pageStep = Math.max(1, Math.floor(vh / approxRowH))
  let target: number
  switch (key) {
    case 'ArrowDown':
      target = rowEl ? current + 1 : 0
      break
    case 'ArrowUp':
      target = rowEl ? current - 1 : 0
      break
    case 'Home':
      target = 0
      break
    case 'End':
      target = n - 1
      break
    case 'PageDown':
      target = Math.min(n - 1, (rowEl ? current : 0) + pageStep)
      break
    case 'PageUp':
      target = Math.max(0, (rowEl ? current : 0) - pageStep)
      break
    default:
      return
  }
  target = Math.max(0, Math.min(n - 1, target))
  ev.preventDefault()
  void focusRowIndex(target)
}

/* ------------------------------ 外部方法 / 诊断 ------------------------------ */

function scrollToIndex(index: number): void {
  const el = scroller.value
  if (!el || !geom.count) return
  const idx = Math.max(0, Math.min(geom.count - 1, Math.floor(index)))
  el.scrollTop = geom.offsetAt(idx)
  scrollTop.value = el.scrollTop
}
function scrollToTop(): void {
  const el = scroller.value
  if (el) el.scrollTop = 0
  scrollTop.value = 0
}
function focusFirstRow(): void {
  void focusRowIndex(0)
}

function diagRecord(): Record<string, unknown> | null {
  if (!props.diagnostics) return null
  try {
    const d = props.diagnostics()
    return d && typeof d === 'object' ? (d as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function snapshot(): Record<string, unknown> {
  // 读取响应式状态以确保取到最新几何/渲染
  void props.version
  void geometryVersion.value
  void scrollTop.value
  void viewportHeight.value
  void pinnedKey.value
  const sc = scroller.value
  const items = rendered.value
  const renderedKinds = { groupHeader: 0, groupChild: 0, looseJob: 0 }
  for (const it of items) {
    if (it.row.kind === 'group-header') renderedKinds.groupHeader += 1
    else if (it.row.kind === 'group-child') renderedKinds.groupChild += 1
    else renderedKinds.looseJob += 1
  }
  const allKinds = { groupHeader: 0, groupChild: 0, looseJob: 0 }
  const rowKeys: string[] = []
  const entryKeys: string[] = []
  for (const r of props.rows) {
    rowKeys.push(r.key)
    if (r.kind === 'group-header') {
      allKinds.groupHeader += 1
      entryKeys.push(r.key)
    } else if (r.kind === 'group-child') {
      allKinds.groupChild += 1
    } else {
      allKinds.looseJob += 1
      entryKeys.push(r.key)
    }
  }
  const diag = diagRecord()
  const loadedEntries = diag && typeof diag.entries === 'number' ? diag.entries : entryKeys.length
  const range = geom.range(scrollTop.value, viewportHeight.value, props.overscanPx)
  const visible = geom.visibleRange(scrollTop.value, viewportHeight.value)
  const scTop = sc ? sc.scrollTop : scrollTop.value
  const vh = sc ? sc.clientHeight || viewportHeight.value : viewportHeight.value
  const unmeasuredRenderedKeys = items.filter((it) => !geom.hasMeasured(it.key)).map((it) => it.key)
  return {
    virtualized: true,
    loadedEntries,
    loadedRows: geom.count,
    matchedTasks: typeof props.matchedTasks === 'number' ? props.matchedTasks : null,
    renderedEntries: items.length,
    renderedRows: items.length,
    renderedKeys: items.map((it) => it.key),
    entryKeys,
    rowKeys,
    visibleStart: visible.start,
    visibleEnd: visible.end,
    rangeStart: range.start,
    rangeEnd: range.end,
    windowRange: { start: range.start, end: range.end },
    visibleRange: { start: visible.start, end: visible.end },
    overscanPx: props.overscanPx,
    renderedKinds,
    allKinds,
    scrollTop: scTop,
    viewportHeight: vh,
    totalHeight: geom.totalHeight,
    measuredCount: geom.measuredCount,
    renderedMeasuredCount: items.length - unmeasuredRenderedKeys.length,
    renderedUnmeasuredKeys: unmeasuredRenderedKeys,
    measureSummary: {
      measuredCount: geom.measuredCount,
      averageHeight: geom.count ? geom.totalHeight / geom.count : 0,
      defaultEstimate: geom.defaultEstimate,
    },
    renderedLayout: items.map((it) => ({
      key: it.key,
      index: it.index,
      top: geom.offsetAt(it.index),
      height: geom.heightAt(it.index),
    })),
    pinnedKey: pinnedKey.value,
    domNodes: sc ? sc.querySelectorAll('*').length : 0,
    documentNodes: typeof document !== 'undefined' ? document.querySelectorAll('*').length : 0,
    accumulator: diag,
  }
}

interface VirtualHook {
  snapshot: () => Record<string, unknown>
}
let installedHook: VirtualHook | null = null
function installHook(): void {
  if (typeof window === 'undefined') return
  installedHook = { snapshot }
  ;(window as unknown as { __D2X_JOBS_VIRTUAL__?: VirtualHook }).__D2X_JOBS_VIRTUAL__ = installedHook
}
function uninstallHook(): void {
  if (typeof window === 'undefined') return
  const w = window as unknown as { __D2X_JOBS_VIRTUAL__?: VirtualHook }
  if (installedHook && w.__D2X_JOBS_VIRTUAL__ === installedHook) delete w.__D2X_JOBS_VIRTUAL__
  installedHook = null
}

defineExpose({ scrollToIndex, scrollToTop, focusRowIndex, focusFirstRow, snapshot, refreshMeasurements })

onMounted(() => {
  installHook()
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(handleResize)
    if (scroller.value) ro.observe(scroller.value)
  }
  window.addEventListener('resize', onWindowResize, { passive: true })
  document.addEventListener('pointerdown', onDocumentPointerDown, { passive: true })
  document.addEventListener('focusin', onDocumentFocusIn)
  updateViewport()
  void nextTick(() => {
    updateViewport()
    syncObservedElements()
    refreshMeasurements()
  })
})

onUpdated(() => {
  syncObservedElements()
  if (scroller.value && viewportHeight.value !== scroller.value.clientHeight) updateViewport()
  // 滚动/追加/焦点 pin 使新行进入窗口时：若其中有未测量行，立即实测一次（不等 ResizeObserver 批次）。
  // 只测未测量行，测完 geometryVersion++ 重渲染后全部已测 → 不会循环；这样 End/PageDown 等
  // 在一次 DOM 更新内就得到真实行高，reveal 能按真实总高把目标行滚入视口。
  if (rendered.value.some((it) => !geom.hasMeasured(it.key))) refreshMeasurements()
})

onBeforeUnmount(() => {
  if (focusOutTimer) {
    clearTimeout(focusOutTimer)
    focusOutTimer = null
  }
  if (ro) {
    try {
      ro.disconnect()
    } catch {
      /* ignore */
    }
    ro = null
  }
  observed.clear()
  window.removeEventListener('resize', onWindowResize)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('focusin', onDocumentFocusIn)
  uninstallHook()
})
</script>

<template>
  <div
    ref="scroller"
    class="jobs-vlist"
    data-jobs-virtual-scroll
    role="list"
    :aria-label="ariaLabel"
    tabindex="-1"
    :data-vstart="rangeInfo.visibleStart"
    :data-vend="rangeInfo.visibleEnd"
    :data-vrendered="rangeInfo.rendered"
    :data-vtotal="rangeInfo.totalRows"
    :data-vtotal-height="Math.round(rangeInfo.totalHeight)"
    :data-vscroll-top="Math.round(scrollTop)"
    :data-vmeasured="rangeInfo.measuredCount"
    @scroll.passive="onScroll"
    @wheel.passive="onUserWheel"
    @pointerdown.passive="onUserPointer"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
    @keydown="onKeydown"
  >
    <div
      class="jobs-vlist-spacer"
      data-jobs-virtual-inner
      role="presentation"
      :style="{ height: rangeInfo.totalHeight + 'px' }"
    >
      <div
        v-for="it in rendered"
        :key="it.key"
        class="vrow"
        :class="['vrow-' + it.row.kind, { 'vrow-pinned': it.key === pinnedKey }]"
        :style="{ transform: 'translateY(' + it.offset + 'px)' }"
        role="listitem"
        :aria-posinset="it.aria['aria-posinset']"
        :aria-setsize="it.aria['aria-setsize']"
        :aria-level="it.aria['aria-level']"
        :aria-label="it.aria['aria-label']"
        :data-vrow-key="it.key"
        :data-vrow-kind="it.row.kind"
        :data-vrow-index="it.index"
        :data-job-id="it.row.job.id"
        :data-vrow-pinned="it.key === pinnedKey ? '1' : undefined"
        tabindex="-1"
      >
        <slot name="row" :row="it.row" :index="it.index" :total="totalRows" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.jobs-vlist {
  position: relative;
  height: clamp(300px, 68vh, 720px);
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  outline: none;
  border-radius: var(--r-card, 20px);
  scrollbar-gutter: stable;
}
.jobs-vlist:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.jobs-vlist-spacer {
  position: relative;
  width: 100%;
  min-height: 1px;
}
.vrow {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  will-change: transform;
}
.vrow:focus {
  outline: none;
}
.vrow:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
  border-radius: var(--r-card, 20px);
}
.vrow-group-header {
  padding: 5px 0 0;
}
.vrow-group-child {
  padding: 0;
}
.vrow-loose-job {
  padding: 5px 0;
}
@media (prefers-reduced-motion: reduce) {
  .vrow {
    will-change: auto;
  }
}
</style>
