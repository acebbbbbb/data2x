<script setup lang="ts">
/**
 * 目标 Doris 表选择器（P2-1.3）。
 *
 * 取代旧的「一次拉 1000 条 + 原生 select / 空 datalist」：
 * - 服务端搜索 + 分页（后端 /api/connections/{id}/schemas/{db}/tables 支持 q/offset/limit），每页 40 条；
 * - 两种模式共用同一组件：
 *     create   = 自动建表：目标表名可自由输入，下拉给出目标库真实存在的已有表建议（不是空 datalist）；
 *     existing = 写入已有表：输入框即搜索框，从服务端结果里定位并选择任意一张已有表（包括第 1800 张）；
 * - 当前值的“是否存在”永远用带 q=精确表名的服务端查询单独确认，不依赖首屏/已加载列表；
 * - 切目标连接 / 目标库 / 搜索时旧请求作废（各自序号），旧结果清空并重新加载；但绝不清空已选 target_table；
 * - 接口失败只显示错误 + 重试，已选表与字段映射保留；当前表查不到时提示“可能已删除 / 无法确认”，不静默重置；
 * - locked（保存期间）时全部输入、按钮、行、重试与加载更多禁用。
 *
 * 供自动化使用的稳定选择器：
 *   .tt[data-target-picker][data-mode="create|existing"] root，带 data-tt-state / data-tt-total / data-tt-loaded /
 *       data-tt-q / data-tt-value / data-tt-value-status / data-tt-locked
 *   input.tt-input (role=combobox) / button.tt-toggle / button.tt-clear
 *   ul.tt-list > li > button.tt-row[data-table-name]（role=option）
 *   .tt-count / button.tt-more / .tt-state.tt-error / button.tt-retry / .tt-empty
 *   .tt-hint[data-tt-hint="duplicate|missing|unknown|checking"] + button[data-tt-action="recheck"]
 *   [data-tt-action="more|retry|retry-more|recheck"]
 */
import { computed, getCurrentInstance, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../AppIcon.vue'
import type { TableInfo } from '../../api'
import { fmtInt } from '../../lib/format'
import { TARGET_PAGE_SIZE as PAGE, tablesPaged } from '../../lib/jobsApi'
import { isTopModal, popModal, pushModal } from './modalStack'

type Mode = 'create' | 'existing'
type ExactState = 'none' | 'checking' | 'found' | 'missing' | 'unknown'

const EXACT_PAGE = 50
const EXACT_MAX_PAGES = 4

const props = withDefaults(
  defineProps<{
    modelValue: string
    mode: Mode
    connId: number
    db: string
    locked?: boolean
    targetConnName?: string
  }>(),
  { locked: false, targetConnName: '' },
)

const emit = defineEmits<{
  (e: 'update:modelValue', v: string): void
  /** 用户从列表里明确选中一张表（父级据此重新对齐字段）。 */
  (e: 'pick', name: string): void
}>()

const uid = getCurrentInstance()?.uid ?? Math.floor(Math.random() * 1e6)
const listId = `tt-list-${uid}`

const rootEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLInputElement | null>(null)

const open = ref(false)
const activeIndex = ref(-1)
/** create 模式：下拉是否按“刚输入的关键词”过滤（false 时展开显示全部建议，而不是被当前表名过滤）。 */
const inputSearchActive = ref(false)

/** create 模式的输入值（就是目标表名本身）。 */
const text = ref(props.modelValue || '')
/** existing 模式的搜索关键词（不改变已选目标表，直到用户明确选择另一张）。 */
const searchText = ref('')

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

const exactState = ref<ExactState>('none')
const exactErr = ref('')

let listSeq = 0
let exactSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | null = null
let exactTimer: ReturnType<typeof setTimeout> | null = null
let disposed = false
let modalRegistered = false
/** 选中后把焦点还给输入框时不要立刻重新展开下拉。 */
let suppressFocusOpen = false

const connId = computed(() => props.connId)
const dbName = computed(() => (props.db || '').trim())
const ready = computed(() => !!connId.value && !!dbName.value)

const inputValue = computed<string>({
  get: () => (props.mode === 'create' ? text.value : searchText.value),
  set: (v: string) => {
    if (props.locked) return
    const next = v ?? ''
    if (props.mode === 'create') {
      text.value = next
      emit('update:modelValue', next)
    } else {
      searchText.value = next
    }
    onInputChanged()
  },
})

const hasMore = computed(
  () => !loading.value && !loadingMore.value && !loadErr.value && !exhausted.value && items.value.length < total.value,
)

const listState = computed(() => {
  if (!ready.value) return 'idle'
  if (loading.value || loadingMore.value) return 'loading'
  if (loadErr.value) return 'error'
  return 'loaded'
})

const countText = computed(() => {
  if (!ready.value) return '先选择目标连接与目标库'
  if (loading.value) return '正在读取目标表…'
  if (loadErr.value) return ''
  const loaded = items.value.length
  const suffix = hasMore.value ? `（每页 ${PAGE} 条，服务端分页）` : '（已全部加载）'
  if (listQuery.value) {
    if (!total.value) return `搜索「${listQuery.value}」没有命中`
    return `搜索「${listQuery.value}」命中 ${total.value} 张 · 已加载 ${loaded} 张${suffix}`
  }
  if (!total.value) return '共 0 张'
  return `共 ${total.value} 张 · 已加载 ${loaded} 张${suffix}`
})

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message || '未知错误'
  if (typeof e === 'string') return e
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message?: unknown }).message ?? '')
  return String(e ?? '未知错误')
}

function currentQuery(): string {
  return (props.mode === 'create' ? text.value : searchText.value).trim()
}

function isCurrent(name: string): boolean {
  const v = (props.modelValue || '').trim().toLowerCase()
  return !!v && String(name || '').toLowerCase() === v
}

function clearSearchTimer() {
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
}
function clearExactTimer() {
  if (exactTimer) {
    clearTimeout(exactTimer)
    exactTimer = null
  }
}

function invalidateList() {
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
  activeIndex.value = -1
}

function scheduleSearch(ms: number) {
  clearSearchTimer()
  searchTimer = setTimeout(() => {
    searchTimer = null
    if (disposed) return
    void runList(true)
  }, ms)
}

function scheduleExact(ms: number) {
  clearExactTimer()
  exactTimer = setTimeout(() => {
    exactTimer = null
    if (disposed) return
    void checkExact()
  }, ms)
}

// ── 列表：服务端搜索 + 分页 ──────────────────────────────────────────────────
async function runList(reset: boolean) {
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
    activeIndex.value = -1
  } else {
    loadingMore.value = true
    moreErr.value = ''
  }
  try {
    const r = await tablesPaged(myConn, myDb, q, offset, PAGE)
    if (disposed || my !== listSeq) return
    // 序号之外再核对一次当前上下文：旧连接 / 旧库 / 旧搜索的迟到响应不能覆盖新结果
    if (myConn !== props.connId || myDb !== dbName.value || q !== listQuery.value) return
    const rows: TableInfo[] = Array.isArray(r?.items) ? r.items : []
    const reported = Number(r?.total) || 0
    if (reset) {
      const seen = new Set<string>()
      const fresh: TableInfo[] = []
      for (const it of rows) {
        const k = String(it?.name || '').toLowerCase()
        if (!k || seen.has(k)) continue
        seen.add(k)
        fresh.push(it)
      }
      items.value = fresh
      total.value = Math.max(reported, fresh.length)
      exhausted.value = rows.length < PAGE || fresh.length >= reported
      loadedQuery.value = q
      listLoadedOnce.value = true
    } else {
      const seen = new Set(items.value.map((x) => String(x.name || '').toLowerCase()))
      const fresh = rows.filter((it) => {
        const k = String(it?.name || '').toLowerCase()
        return k && !seen.has(k)
      })
      items.value = [...items.value, ...fresh]
      total.value = Math.max(reported, items.value.length)
      exhausted.value = rows.length < PAGE || fresh.length === 0 || items.value.length >= reported
    }
  } catch (e) {
    if (disposed || my !== listSeq) return
    if (reset) {
      loadErr.value = errMsg(e)
      items.value = []
      total.value = 0
      exhausted.value = true
      listLoadedOnce.value = false
    } else {
      moreErr.value = errMsg(e)
    }
  } finally {
    if (my === listSeq) {
      loading.value = false
      loadingMore.value = false
    }
  }
}

function reload() {
  if (props.locked) return
  clearSearchTimer()
  listQuery.value = props.mode === 'create' ? (inputSearchActive.value ? currentQuery() : '') : currentQuery()
  void runList(true)
}

// ── 精确存在性检查（q=精确表名，绝不依赖首屏列表） ────────────────────────────
async function checkExact() {
  if (disposed) return
  const name = (props.modelValue || '').trim()
  const my = ++exactSeq
  exactErr.value = ''
  if (!name || !ready.value) {
    exactState.value = 'none'
    return
  }
  exactState.value = 'checking'
  try {
    let offset = 0
    let seen = 0
    let reported = 0
    let hit = false
    for (let page = 0; page < EXACT_MAX_PAGES; page++) {
      const r = await tablesPaged(connId.value, dbName.value, name, offset, EXACT_PAGE)
      if (disposed || my !== exactSeq) return
      if (name !== (props.modelValue || '').trim() || connId.value !== props.connId || dbName.value !== props.db.trim()) return
      const rows: TableInfo[] = Array.isArray(r?.items) ? r.items : []
      reported = Number(r?.total) || 0
      if (rows.some((it) => String(it?.name || '').toLowerCase() === name.toLowerCase())) {
        hit = true
        break
      }
      offset += rows.length
      seen += rows.length
      if (rows.length < EXACT_PAGE || seen >= reported) break
    }
    if (my !== exactSeq) return
    if (hit) exactState.value = 'found'
    else if (seen >= reported || reported === 0) exactState.value = 'missing'
    else {
      exactState.value = 'unknown'
      exactErr.value = `同名候选过多（共 ${reported} 条），无法确认精确表名`
    }
  } catch (e) {
    if (disposed || my !== exactSeq) return
    exactState.value = 'unknown'
    exactErr.value = errMsg(e)
  }
}

// ── 打开 / 关闭下拉 ──────────────────────────────────────────────────────────
function onWinKeydown(e: KeyboardEvent) {
  if (!open.value || !rootEl.value || !isTopModal(onWinKeydown)) return
  if (e.key === 'Escape') {
    // 只收起下拉，不关闭外层任务弹框
    e.preventDefault()
    e.stopPropagation()
    closeDropdown()
    inputEl.value?.focus({ preventScroll: true })
    return
  }
  if (e.key === 'Tab') {
    // 下拉打开时本组件是 modalStack 顶层；替外层 dialog 维持 Tab 焦点陷阱
    const dlg = rootEl.value.closest('[role="dialog"]') as HTMLElement | null
    if (!dlg) return
    const nodes = Array.from(
      dlg.querySelectorAll<HTMLElement>(
        'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement)
    if (!nodes.length) return
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    const active = document.activeElement as HTMLElement | null
    if (e.shiftKey) {
      if (active === first || !active || !dlg.contains(active)) {
        e.preventDefault()
        last.focus()
      }
    } else if (active === last) {
      e.preventDefault()
      first.focus()
    }
    return
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (document.activeElement !== inputEl.value || !items.value.length) return
    e.preventDefault()
    const dir = e.key === 'ArrowDown' ? 1 : -1
    let next = activeIndex.value + dir
    if (next < 0) next = items.value.length - 1
    if (next >= items.value.length) next = 0
    activeIndex.value = next
    try {
      document.getElementById(`tt-opt-${uid}-${next}`)?.scrollIntoView({ block: 'nearest' })
    } catch {
      /* ignore */
    }
    return
  }
  if (e.key === 'Enter' && document.activeElement === inputEl.value) {
    if (open.value && activeIndex.value >= 0 && items.value[activeIndex.value]) {
      e.preventDefault()
      e.stopPropagation()
      selectRow(items.value[activeIndex.value])
    } else {
      e.preventDefault()
      submitSearch()
    }
  }
}

function onDocPointerDown(e: PointerEvent) {
  if (!open.value) return
  const root = rootEl.value
  if (root && e.target instanceof Node && root.contains(e.target)) return
  closeDropdown()
}

/** 只负责展开并登记 modal 栈（不触发列表请求）。 */
function showDropdown() {
  if (props.locked || disposed) return
  open.value = true
  if (!modalRegistered) {
    window.addEventListener('keydown', onWinKeydown, true)
    pushModal(onWinKeydown)
    modalRegistered = true
  }
}

/** 聚焦 / 点击输入框 / 点展开按钮：按需同步列表（create 未输入时展示全部已有表建议）。 */
function openDropdown() {
  if (props.locked || disposed) return
  showDropdown()
  const nq = props.mode === 'create' ? (inputSearchActive.value ? currentQuery() : '') : currentQuery()
  if (listQuery.value !== nq) listQuery.value = nq
  if (ready.value && (!listLoadedOnce.value || loadedQuery.value !== nq)) void runList(true)
}

function onInputFocus() {
  if (suppressFocusOpen) return
  openDropdown()
}

function closeDropdown() {
  open.value = false
  activeIndex.value = -1
  inputSearchActive.value = false
  if (modalRegistered) {
    window.removeEventListener('keydown', onWinKeydown, true)
    popModal(onWinKeydown)
    modalRegistered = false
  }
}

function toggleDropdown() {
  if (props.locked) return
  if (open.value) closeDropdown()
  else {
    openDropdown()
    inputEl.value?.focus({ preventScroll: true })
  }
}

function onInputChanged() {
  if (props.locked) return
  inputSearchActive.value = true
  showDropdown()
  listQuery.value = currentQuery()
  activeIndex.value = -1
  scheduleSearch(200)
}

function submitSearch() {
  if (props.locked) return
  if (!open.value) openDropdown()
  clearSearchTimer()
  listQuery.value = props.mode === 'create' ? (inputSearchActive.value ? currentQuery() : '') : currentQuery()
  activeIndex.value = -1
  void runList(true)
}

function clearSearch() {
  if (props.locked) return
  if (props.mode !== 'existing') return
  searchText.value = ''
  listQuery.value = ''
  activeIndex.value = -1
  showDropdown()
  void runList(true)
}

function selectRow(row: TableInfo) {
  if (props.locked || !row) return
  const name = String(row.name || '')
  if (!name) return
  if (props.mode === 'create') {
    text.value = name
    emit('update:modelValue', name)
  } else {
    searchText.value = ''
    listQuery.value = ''
    emit('update:modelValue', name)
  }
  inputSearchActive.value = false
  activeIndex.value = -1
  emit('pick', name)
  closeDropdown()
  // 下一次展开时按当前目标表重新确认；同时立即做一次精确检查（不依赖首屏）
  scheduleExact(0)
  if (document.activeElement !== inputEl.value) {
    suppressFocusOpen = true
    void nextTick(() => {
      inputEl.value?.focus({ preventScroll: true })
      setTimeout(() => {
        suppressFocusOpen = false
      }, 120)
    })
  }
}

// ── 响应式联动 ────────────────────────────────────────────────────────────────
watch(
  () => [props.connId, props.db] as const,
  () => {
    if (disposed) return
    // 切连接 / 切库：旧请求作废、旧结果 / 搜索 / 页码清空；但 modelValue（target_table）与字段映射一律保留
    exactSeq++
    clearExactTimer()
    invalidateList()
    searchText.value = ''
    listQuery.value = ''
    exactErr.value = ''
    exactState.value = props.modelValue.trim() && ready.value ? 'checking' : 'none'
    if (ready.value) {
      scheduleExact(180)
      scheduleSearch(180)
    }
  },
)

watch(
  () => props.modelValue,
  (v) => {
    if (disposed) return
    const val = v ?? ''
    if (props.mode === 'create' && val !== text.value) {
      text.value = val
      inputSearchActive.value = false
    }
    // 当前值变化：作废旧的精确检查结果，立刻进入 checking（避免短暂显示旧表的 found/missing）
    exactSeq++
    clearExactTimer()
    if (!val.trim() || !ready.value) {
      exactState.value = 'none'
      exactErr.value = ''
      return
    }
    exactState.value = 'checking'
    scheduleExact(260)
  },
)

watch(
  () => props.mode,
  () => {
    if (disposed) return
    closeDropdown()
    clearSearchTimer()
    clearExactTimer()
    exactSeq++
    invalidateList()
    searchText.value = ''
    text.value = props.modelValue || ''
    inputSearchActive.value = false
    listQuery.value = ''
    exactErr.value = ''
    exactState.value = props.modelValue.trim() && ready.value ? 'checking' : 'none'
    if (ready.value) {
      void runList(true)
      scheduleExact(0)
    }
  },
)

watch(
  () => props.locked,
  (v) => {
    if (v) closeDropdown()
  },
)

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown, true)
  listQuery.value = ''
  if (ready.value) void runList(true)
  if (props.modelValue.trim() && ready.value) scheduleExact(120)
})

onBeforeUnmount(() => {
  disposed = true
  clearSearchTimer()
  clearExactTimer()
  listSeq++
  exactSeq++
  closeDropdown()
  document.removeEventListener('pointerdown', onDocPointerDown, true)
})
</script>

<template>
  <div
    ref="rootEl"
    class="tt"
    :class="{ 'tt--open': open, 'tt--locked': props.locked }"
    data-target-picker
    :data-mode="props.mode"
    :data-tt-state="listState"
    :data-tt-total="total"
    :data-tt-loaded="items.length"
    :data-tt-q="listQuery"
    :data-tt-value="props.modelValue"
    :data-tt-value-status="exactState"
    :data-tt-locked="props.locked ? '1' : '0'"
  >
    <div class="tt-field">
      <span class="tt-ico" aria-hidden="true"><AppIcon name="search" :size="14" /></span>
      <input
        ref="inputEl"
        v-model="inputValue"
        class="input tt-input"
        type="text"
        role="combobox"
        autocomplete="off"
        spellcheck="false"
        :disabled="props.locked"
        :aria-expanded="open"
        :aria-controls="listId"
        aria-autocomplete="list"
        :aria-activedescendant="open && activeIndex >= 0 ? `tt-opt-${uid}-${activeIndex}` : undefined"
        :placeholder="props.mode === 'create' ? 'Doris 里的目标表名，默认同名；可搜索已有表' : '搜索并选择目标库里的已有表'"
        :aria-label="props.mode === 'create' ? '目标表名' : '搜索目标已有表'"
        @focus="onInputFocus"
        @click="openDropdown"
      />
      <button
        v-if="props.mode === 'existing' && searchText"
        type="button"
        class="tt-clear"
        aria-label="清空搜索"
        :disabled="props.locked"
        @click="clearSearch"
      >
        <AppIcon name="close" :size="12" />
      </button>
      <button
        type="button"
        class="tt-toggle"
        :aria-label="open ? '收起目标表列表' : '展开目标表列表'"
        :aria-expanded="open"
        :disabled="props.locked"
        @click="toggleDropdown"
      >
        <AppIcon :name="open ? 'chevron-down' : 'chevron-right'" :size="13" />
      </button>
    </div>

    <div v-if="props.mode === 'existing'" class="tt-selected" data-tt-selected>
      <span class="tt-selected-l">当前目标表</span>
      <span v-if="props.modelValue" class="tt-selected-v mono">{{ props.modelValue }}</span>
      <span v-else class="tt-selected-empty">尚未选择</span>
    </div>

    <!-- 精确存在性 / 同名提示：来自 q=精确表名的服务端查询，不依赖首屏列表 -->
    <div
      v-if="exactState === 'found' && props.mode === 'create'"
      class="tt-hint tt-warn tt-dup"
      data-tt-hint="duplicate"
      role="status"
    >
      <AppIcon name="info" :size="13" />
      <span>
        目标库已存在同名表「{{ props.modelValue.trim() }}」。若想复用它的已有字段，请改选「写入已有表」；继续自动建表可能因表已存在而失败。
      </span>
    </div>
    <div
      v-else-if="exactState === 'missing' && props.mode === 'existing'"
      class="tt-hint tt-warn tt-missing"
      data-tt-hint="missing"
      role="status"
    >
      <AppIcon name="warning" :size="13" />
      <span>
        当前目标表「{{ props.modelValue.trim() }}」在目标库「{{ dbName }}」中未找到，可能已被删除或暂不可读；配置不会被自动清空，请确认是否重新选择。
      </span>
    </div>
    <div v-else-if="exactState === 'unknown'" class="tt-hint tt-warn tt-unknown" data-tt-hint="unknown" role="status">
      <AppIcon name="warning" :size="13" />
      <span>
        暂时无法确认目标表「{{ props.modelValue.trim() }}」是否存在{{ exactErr ? `：${exactErr}` : '' }}；不会清空当前配置。
      </span>
      <button type="button" class="btn btn-sm tt-recheck" :disabled="props.locked" data-tt-action="recheck" @click="checkExact">
        重新检查
      </button>
    </div>
    <div v-else-if="exactState === 'checking'" class="tt-hint tt-checking" role="status" data-tt-hint="checking">
      <span class="tt-spin" aria-hidden="true" />
      正在确认「{{ props.modelValue.trim() }}」是否存在…
    </div>
    <div v-else-if="!props.modelValue.trim() && props.mode === 'existing'" class="tt-hint">
      从上方搜索并选择目标库里的已有表；切换目标连接 / 库不会清空已有配置。
    </div>
    <div v-else-if="!props.modelValue.trim()" class="tt-hint">还没填目标表名；表不存在时按源字段自动建表。</div>
    <div v-else-if="exactState === 'missing' && props.mode === 'create'" class="tt-hint">
      表不存在时按下面的源字段自动建表；保存后可在任务列表看建表语句。
    </div>
    <div v-else-if="exactState === 'found' && props.mode === 'existing'" class="tt-hint">
      已确认目标表存在；写入前需要和目标表字段对齐（改目标表会自动按列名重新对齐）。
    </div>
    <div v-else-if="exactState === 'none' && props.modelValue.trim()" class="tt-hint">
      先选择目标连接与目标库后，才能确认目标表是否存在；当前配置会保留。
    </div>

    <!-- 接口失败且下拉未展开时也要能看到错误 + 重试（保留已选值） -->
    <div v-if="loadErr && !open" class="tt-state tt-error tt-error-inline" role="alert" data-tt-state-block="error">
      <AppIcon name="warning" :size="15" />
      <div class="tt-err-txt">
        <strong>读取目标表失败</strong>
        <span>{{ loadErr }}</span>
      </div>
      <button type="button" class="btn btn-sm tt-retry" :disabled="props.locked" data-tt-action="retry" @click="reload">重试</button>
    </div>

    <div v-if="open" class="tt-drop">
      <div v-if="loading" class="tt-state tt-loading" role="status" data-tt-state-block="loading">
        <span class="tt-spin" aria-hidden="true" /> 正在搜索目标表…
      </div>
      <div v-else-if="loadErr" class="tt-state tt-error" role="alert" data-tt-state-block="error">
        <AppIcon name="warning" :size="15" />
        <div class="tt-err-txt">
          <strong>读取目标表失败</strong>
          <span>{{ loadErr }}</span>
        </div>
        <button type="button" class="btn btn-sm tt-retry" :disabled="props.locked" data-tt-action="retry" @click="reload">重试</button>
      </div>
      <template v-else>
        <ul :id="listId" class="tt-list" role="listbox" :aria-label="props.mode === 'create' ? '目标库已有表建议' : '目标库已有表'">
          <li v-for="(row, i) in items" :key="row.name" class="tt-li">
            <button
              :id="`tt-opt-${uid}-${i}`"
              type="button"
              class="tt-row"
              :class="{ on: i === activeIndex, selected: isCurrent(row.name) }"
              role="option"
              :aria-selected="isCurrent(row.name)"
              :data-table-name="row.name"
              :disabled="props.locked"
              @click="selectRow(row)"
              @mousemove="activeIndex = i"
            >
              <span class="tt-row-name mono">{{ row.name }}</span>
              <span class="tt-row-side">
                <span v-if="isCurrent(row.name)" class="tt-row-sel">当前</span>
                <span v-if="row.rows != null" class="tt-row-rows">{{ fmtInt(row.rows) }} 行</span>
              </span>
            </button>
          </li>
          <li v-if="!items.length" class="tt-empty" data-tt-empty>
            <template v-if="listQuery">没有匹配「{{ listQuery }}」的表</template>
            <template v-else>目标库「{{ dbName }}」下还没有表</template>
            <span class="tt-empty-sub">{{
              listQuery ? '换个关键词，或清空搜索查看全部。' : '可改用「自动建表」，或先到 Doris 建表。'
            }}</span>
          </li>
        </ul>
        <div v-if="moreErr" class="tt-moreerr" role="alert">
          <AppIcon name="warning" :size="13" />
          <span>加载更多失败：{{ moreErr }}</span>
          <button type="button" class="btn btn-sm" :disabled="props.locked" data-tt-action="retry-more" @click="runList(false)">重试</button>
        </div>
        <div class="tt-foot">
          <span class="tt-count" role="status" data-tt-count>{{ countText }}</span>
          <button
            v-if="hasMore"
            type="button"
            class="btn btn-sm tt-more"
            :disabled="props.locked || loadingMore"
            data-tt-action="more"
            @click="runList(false)"
          >
            {{ loadingMore ? '加载中…' : `加载更多（还有 ${Math.max(0, total - items.length)} 张）` }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.tt {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.tt-field {
  display: flex;
  align-items: center;
  gap: 2px;
  min-height: 36px;
  padding: 0 4px 0 8px;
  border: 1px solid var(--line-strong);
  border-radius: var(--r-sm, 10px);
  background: var(--surface, #fff);
  transition: border-color 0.15s var(--ease), box-shadow 0.15s var(--ease);
  min-width: 0;
}
.tt-field:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.tt-ico {
  display: inline-flex;
  flex: 0 0 auto;
  color: var(--muted);
  margin-right: 2px;
}
.tt-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0 !important;
  outline: 0 !important;
  box-shadow: none !important;
  background: transparent !important;
  height: 34px;
  padding: 0 4px !important;
  font-size: var(--fs-sm);
  color: var(--ink);
}
.tt-input:disabled {
  opacity: 1;
  color: var(--muted);
  -webkit-text-fill-color: var(--muted);
  cursor: not-allowed;
}
.tt-clear,
.tt-toggle {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: var(--capsule);
  background: transparent;
  color: var(--ink-2);
  display: grid;
  place-items: center;
  cursor: pointer;
  transition: background 0.12s var(--ease), transform 0.12s var(--ease);
}
.tt-clear {
  background: var(--hover);
  width: 22px;
  height: 22px;
}
.tt-clear:hover:not(:disabled),
.tt-toggle:hover:not(:disabled) {
  background: var(--hover);
}
.tt-clear:active:not(:disabled),
.tt-toggle:active:not(:disabled) {
  transform: scale(0.92);
}
.tt-clear:focus-visible,
.tt-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.tt-clear:disabled,
.tt-toggle:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.tt-selected {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-height: 24px;
  padding: 2px 8px;
  border-radius: var(--capsule);
  background: var(--surface-2, #f6f8fb);
  border: 1px solid var(--line, #e2e8f0);
  font-size: var(--fs-xs);
  color: var(--ink-2);
  min-width: 0;
}
.tt-selected-l {
  color: var(--muted);
  white-space: nowrap;
}
.tt-selected-v {
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--ink);
  overflow-wrap: anywhere;
  min-width: 0;
}
.tt-selected-empty {
  color: var(--muted);
}
.tt-hint {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  flex-wrap: wrap;
  margin: 0;
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.tt-hint :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
}
.tt-warn {
  color: var(--warn-ink);
}
.tt-checking {
  align-items: center;
  gap: 6px;
}
.tt-spin {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: tt-spin 0.8s linear infinite;
  flex: 0 0 auto;
}
@keyframes tt-spin {
  to {
    transform: rotate(360deg);
  }
}
.tt-recheck {
  margin-left: 2px;
}
.tt-error-inline {
  min-height: 0;
  padding: 6px 8px;
}
.tt-drop {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: var(--r-md, 12px);
  background: var(--surface, #fff);
  box-shadow: var(--shadow-content, 0 6px 18px -14px rgba(12, 24, 52, 0.35));
}
.tt-state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 8px;
  font-size: var(--fs-sm);
  color: var(--muted);
  justify-content: center;
  flex-wrap: wrap;
  text-align: center;
  min-height: 56px;
}
.tt-error {
  color: var(--err-ink);
  justify-content: flex-start;
  text-align: left;
}
.tt-err-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 120px;
  min-width: 0;
  font-size: var(--fs-sm);
}
.tt-err-txt span {
  overflow-wrap: anywhere;
  color: var(--ink-2);
  line-height: 1.5;
  font-size: var(--fs-xs);
}
.tt-list {
  list-style: none;
  margin: 0;
  padding: 3px;
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border-radius: var(--r-sm, 10px);
  background: var(--surface, #fff);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.tt-li {
  min-width: 0;
}
.tt-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 5px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  font: inherit;
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  transition: background 0.12s var(--ease);
}
.tt-row:hover:not(:disabled),
.tt-row.on:not(:disabled) {
  background: var(--hover);
}
.tt-row:active:not(:disabled) {
  transform: scale(0.995);
  background: var(--accent-soft);
}
.tt-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.tt-row:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.tt-row.selected {
  background: var(--accent-soft);
}
.tt-row-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-sm);
  font-weight: 560;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.tt-row-side {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.tt-row-sel {
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
}
.tt-row-rows {
  font-size: var(--fs-xs);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.tt-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 22px 10px;
  font-size: var(--fs-sm);
  color: var(--ink-2);
  text-align: center;
  list-style: none;
  overflow-wrap: anywhere;
}
.tt-empty-sub {
  font-size: var(--fs-xs);
  color: var(--muted);
}
.tt-moreerr {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: var(--fs-xs);
  color: var(--err-ink);
  padding: 0 2px;
}
.tt-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-height: 28px;
  padding: 0 2px 1px;
}
.tt-count {
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.45;
  flex: 1 1 140px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
@media (prefers-reduced-motion: reduce) {
  .tt,
  .tt * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
  .tt-spin {
    animation: none;
  }
}
</style>
