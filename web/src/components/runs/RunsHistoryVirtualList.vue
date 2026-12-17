<script setup lang="ts">
/**
 * Round4 RUNS-01：Runs 同步历史虚拟列表。
 *
 * - 只渲染可视区 ± overscanPx 的 entry（分组头 / 行 / 展开详情 均由 VirtualListModel 统一算高）；
 * - 动态行高：ResizeObserver 测量每个渲染 entry 的真实高度，写回 VirtualListModel 的 measured 缓存（按 key）；
 *   测量到视口锚点之前的高度变化时，补偿 scroller.scrollTop，避免展开/换行导致内容跳动；
 * - 行是真实 <button class="hrow" data-history-key>（保留旧语义），由 Runs.vue 的 scoped slot 提供；
 * - 键盘：ArrowUp/Down/Home/End/PageUp/PageDown 在虚拟行间移动焦点（必要时滚动到目标行再 focus）；
 * - 测试诊断钩子：window.__D2X_RUNS_VIRTUAL__.snapshot()（只读数字/key；无正文/凭证；卸载删除）；
 * - 滚出再滚回：测量缓存保留；加载更多（entries 追加）保留 scrollTop；resetToken 变化（新查询）回顶部。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { VirtualListModel, visibleEntryRange } from '../../lib/virtualList'
import type { RunsHistoryVirtualEntry } from '../../lib/runsHistoryView'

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
  }>(),
  {
    expandedKey: null,
    activeKey: null,
    overscanPx: 420,
    defaultEstimate: 56,
    resetToken: '',
    fallbackViewportHeight: 560,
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
const version = ref(0)
const scrollTop = ref(0)
const viewportHeight = ref(props.fallbackViewportHeight)

const itemEls = new Map<string, HTMLElement>()
const observed = new Set<Element>()
let ro: ResizeObserver | null = null
let diagInstalled = false
let diagObj: { version: number; virtualized: true; snapshot: () => Record<string, unknown> } | null = null

// 当次 entries 的索引结构（不参与渲染依赖，仅键盘/诊断查找）
const rowEntryIndex = new Map<string, number>() // row key → entries 下标
const rowKeys = ref<string[]>([])
const rowOrdinalByEntry: number[] = [] // entries 下标 → 0-based 行序号（group/expanded 为 -1）
const entryIndexByOrdinal: number[] = []
let entriesRef: RunsHistoryVirtualEntry[] = []

function applyEntries(): void {
  entriesRef = props.entries
  rowEntryIndex.clear()
  rowOrdinalByEntry.length = 0
  entryIndexByOrdinal.length = 0
  const keys: string[] = []
  let ordinal = 0
  for (let i = 0; i < entriesRef.length; i++) {
    const e = entriesRef[i]
    if (e.type === 'row') {
      rowEntryIndex.set(e.key, i)
      rowOrdinalByEntry[i] = ordinal
      entryIndexByOrdinal[ordinal] = i
      keys.push(e.key)
      ordinal += 1
    } else if (e.type === 'expanded') {
      rowOrdinalByEntry[i] = -1
    } else {
      rowOrdinalByEntry[i] = -1
    }
  }
  rowKeys.value = keys
  const changed = model.setEntries(
    entriesRef.map((e) => ({ key: e.key, type: e.type, estimatedHeight: e.estimatedHeight })),
    props.defaultEstimate,
  )
  if (changed) version.value += 1
}

const rendered = computed(() => {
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
  return out
})

const totalHeight = computed(() => {
  void version.value
  return model.totalHeight
})

const stickyGroup = computed<RunsHistoryVirtualEntry | null>(() => {
  void version.value
  void scrollTop.value
  const top = scrollTop.value
  if (top <= 0) return null
  let idx = -1
  for (let i = 0; i < entriesRef.length; i++) {
    const e = entriesRef[i]
    if (e.type !== 'group') continue
    const off = model.offsetAt(i)
    if (off <= top) idx = i
    else break
  }
  if (idx < 0) return null
  const g = entriesRef[idx]
  // 该分组头自身还在视口顶部附近时，用真实渲染的分组头即可，避免双层
  if (top < model.offsetAt(idx) + model.heightAt(idx) - 1) return null
  return g
})

const visibleInfo = computed(() => {
  void version.value
  void scrollTop.value
  void viewportHeight.value
  const v = visibleEntryRange(model, scrollTop.value, viewportHeight.value)
  let firstRow = -1
  let lastRow = -1
  for (let i = v.start; i <= v.end && i < entriesRef.length; i++) {
    const ord = rowOrdinalByEntry[i] ?? -1
    if (ord >= 0) {
      if (firstRow < 0) firstRow = ord
      lastRow = ord
    }
  }
  // 可见窗口的末端可能落在 group header 上；向后/向前找最近行
  if (firstRow < 0) {
    for (let i = Math.min(v.end, entriesRef.length - 1); i < entriesRef.length; i++) {
      const ord = rowOrdinalByEntry[i] ?? -1
      if (ord >= 0) { firstRow = ord; lastRow = ord; break }
    }
  }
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

function onResize(roEntries: ResizeObserverEntry[]): void {
  if (!roEntries.length) return
  const anchorIndex = model.indexAtOffset(scrollTop.value)
  const beforeAnchor = model.offsetAt(anchorIndex)
  const updates: Array<{ key: string; height: number }> = []
  for (const re of roEntries) {
    const el = re.target as HTMLElement
    const key = el.getAttribute('data-vkey')
    if (!key) continue
    const h = el.getBoundingClientRect().height
    if (h > 0) updates.push({ key, height: h })
  }
  if (!updates.length) return
  const changed = model.applyHeights(updates)
  if (!changed) return
  version.value += 1
  const afterAnchor = model.offsetAt(anchorIndex)
  const delta = afterAnchor - beforeAnchor
  if (Math.abs(delta) > 0.5) {
    // 上方 entry 高度变化：保持视口锚点内容不跳
    void nextTick(() => {
      const sc = scrollerRef.value
      if (!sc) return
      const target = Math.max(0, sc.scrollTop + delta)
      sc.scrollTop = target
      scrollTop.value = sc.scrollTop
    })
  }
}

function setViewportHeight(): void {
  const el = scrollerRef.value
  const h = el && el.clientHeight > 0 ? el.clientHeight : props.fallbackViewportHeight
  if (h !== viewportHeight.value) viewportHeight.value = h
}

// ---------------------------- 滚动 / 诊断 ----------------------------
function onScroll(): void {
  const el = scrollerRef.value
  if (!el) return
  scrollTop.value = el.scrollTop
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
  const expandedKeys: string[] = []
  for (const e of entriesRef) if (e.type === 'expanded') expandedKeys.push(e.row.key)
  return {
    virtualized: true,
    version: 1,
    loadedCount: props.loadedCount,
    rowKeys: [...rowKeys.value],
    renderedRows: renderedRows.length,
    renderedKeys: renderedList.map((r) => r.key),
    renderedStart: renderedList.length ? renderedList[0].index : 0,
    renderedEnd: renderedList.length ? renderedList[renderedList.length - 1].index : -1,
    visibleStart: vis.firstRow,
    visibleEnd: vis.lastRow,
    expandedKeys,
    rowHeights,
    measuredKeyCount: Object.keys(model.measuredSnapshot()).length,
    scrollTop: Math.round(scrollTop.value * 100) / 100,
    viewportHeight: viewportHeight.value,
    totalHeight: Math.round(model.totalHeight * 100) / 100,
    overscanPx: props.overscanPx,
    hasMore: props.hasMore,
    mode: props.mode,
  }
}

function installDiag(): void {
  if (typeof window === 'undefined') return
  diagObj = Object.freeze({ version: 1 as const, virtualized: true as const, snapshot: getSnapshot })
  ;(window as unknown as Record<string, unknown>).__D2X_RUNS_VIRTUAL__ = diagObj
  diagInstalled = true
}

// ---------------------------- 键盘导航 ----------------------------
async function focusRowOrdinal(ord: number): Promise<void> {
  const total = rowKeys.value.length
  if (!total) return
  const target = Math.max(0, Math.min(total - 1, ord))
  const key = rowKeys.value[target]
  const entryIdx = entryIndexByOrdinal[target]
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
  const total = rowKeys.value.length
  if (!total) return
  const rowEl = targetEl?.closest?.('.hrow') as HTMLElement | null
  const curKey = rowEl?.getAttribute('data-history-key') || ''
  let cur = curKey ? rowEntryIndex.get(curKey) : undefined
  let curOrd = cur !== undefined ? (rowOrdinalByEntry[cur] ?? -1) : -1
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
      for (let i = v.start; i <= v.end && i < entriesRef.length; i++) if ((rowOrdinalByEntry[i] ?? -1) >= 0) { o = rowOrdinalByEntry[i]; break }
      nextOrd = o >= 0 ? o : Math.min(total - 1, curOrd + 5)
      if (nextOrd <= curOrd) nextOrd = Math.min(total - 1, curOrd + 5)
      break
    }
    case 'PageUp': {
      const v = visibleEntryRange(model, Math.max(0, scrollTop.value - viewportHeight.value * 0.9), viewportHeight.value)
      let o = -1
      for (let i = v.end - 1; i >= v.start && i >= 0; i--) if ((rowOrdinalByEntry[i] ?? -1) >= 0) { o = rowOrdinalByEntry[i]; break }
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
  const ordinal = rowKeys.value.indexOf(key)
  if (ordinal < 0) return false
  await focusRowOrdinal(ordinal)
  return itemEls.has(key)
}

// ---------------------------- 生命周期 / watchers ----------------------------
watch(
  () => props.entries,
  () => {
    applyEntries()
    void nextTick(() => {
      setViewportHeight()
      // 列表缩短时把 scrollTop 钳到合法范围
      const sc = scrollerRef.value
      if (sc) {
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

watch(
  () => props.resetToken,
  () => { resetScroll() },
)

onMounted(() => {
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

onBeforeUnmount(() => {
  ro?.disconnect()
  ro = null
  observed.clear()
  itemEls.clear()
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
    const idx = entryIndexByOrdinal[Math.max(0, Math.min(rowKeys.value.length - 1, index))]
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
