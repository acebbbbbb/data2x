<script setup lang="ts">
/**
 * 目标 Doris 表选择器（P2-1.3）——薄编排层。
 *
 * 职责拆分（原先 1105 行单文件里混在一起的状态 / 请求 / 键盘 / 文案已各自独立）：
 * - lib/targetTableApi.ts      请求适配（tablesPaged 透传、响应校验、q=精确表名分页、错误文案）
 * - lib/targetTableList.ts     列表分页合并 / 去重 / 状态 / 计数文案纯函数
 * - lib/targetTableHints.ts    create/existing 两模式的提示文案解析纯函数
 * - useTargetTableSearch.ts    搜索 / 防抖 / 40 条页 / offset 累加 / loading / error / seq 过期保护
 * - useTargetTableExact.ts     精确存在性检查（最多 4×50、seq 作废、recheck、checking/found/missing/unknown）
 * - targetTableKeyboard.ts     ↑↓/Home/End/Enter/Esc 纯键盘意图 + 索引 helper
 * - TargetTableField.vue       输入行（combobox 输入框 / 清空搜索 / 展开按钮 / focus 暴露）
 * - TargetTableOptions.vue     下拉面板（listbox / option / 空态 / 错误 / 加载更多）
 * - TargetTableHints.vue       精确存在性 / 同名提示区
 * 本文件只保留 props/emits、输入值编排、下拉开合、focus/modal 生命周期与组件组合。
 *
 * 保留的行为契约：
 * - 服务端搜索 + 分页（每页 40 条）；create 模式可自由输入目标表名 + 已有表建议；existing 从服务端定位任意已有表；
 * - 当前值是否存在永远用带 q=精确表名的服务端查询单独确认，不依赖首屏/已加载列表；
 * - 切目标连接 / 目标库 / 搜索时旧请求作废（各自序号），旧结果清空并重新加载；但绝不清空已选 target_table；
 * - 接口失败只显示错误 + 重试，已选表与字段映射保留；当前表查不到时提示“可能已删除 / 无法确认”，不静默重置；
 * - locked（保存期间）时全部输入、按钮、行、重试与加载更多禁用。
 *
 * 供自动化使用的稳定选择器（原样保留，供 frontend_job_safety / frontend_capture 使用）：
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
import { resolveComboboxKey } from './targetTableKeyboard'
import { resolveTargetTableHint } from '../../lib/targetTableHints'
import { useTargetTableSearch } from './useTargetTableSearch'
import { useTargetTableExact } from './useTargetTableExact'
import TargetTableField from './TargetTableField.vue'
import TargetTableHints from './TargetTableHints.vue'
import TargetTableOptions from './TargetTableOptions.vue'
import { isTopModal, popModal, pushModal } from './modalStack'

type Mode = 'create' | 'existing'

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
const fieldRef = ref<InstanceType<typeof TargetTableField> | null>(null)

const open = ref(false)
const activeIndex = ref(-1)
/** create 模式：下拉是否按“刚输入的关键词”过滤（false 时展开显示全部建议，而不是被当前表名过滤）。 */
const inputSearchActive = ref(false)

/** create 模式的输入值（就是目标表名本身）。 */
const text = ref(props.modelValue || '')
/** existing 模式的搜索关键词（不改变已选目标表，直到用户明确选择另一张）。 */
const searchText = ref('')

const connId = computed(() => props.connId)
const dbName = computed(() => (props.db || '').trim())
const ready = computed(() => !!connId.value && !!dbName.value)

function currentQuery(): string {
  return (props.mode === 'create' ? text.value : searchText.value).trim()
}

/** 列表当前应展示的查询词：create 模式未主动搜索时展示全部建议（空串），否则用当前输入。 */
function resolveListQuery(): string {
  return props.mode === 'create' ? (inputSearchActive.value ? currentQuery() : '') : currentQuery()
}

const {
  listQuery,
  items,
  total,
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
  scheduleSearch,
  invalidateList,
  ensureList,
  dispose: disposeSearch,
} = useTargetTableSearch({
  connId: () => props.connId,
  db: () => props.db,
  resolveQuery: resolveListQuery,
  onReset: () => {
    activeIndex.value = -1
  },
})

const {
  exactState,
  exactErr,
  checkExact,
  scheduleExact,
  queueCheck,
  dispose: disposeExact,
} = useTargetTableExact({
  connId: () => props.connId,
  db: () => props.db,
  modelValue: () => props.modelValue,
})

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

const hint = computed(() =>
  resolveTargetTableHint({
    mode: props.mode,
    value: props.modelValue,
    dbName: dbName.value,
    exactState: exactState.value,
    exactErr: exactErr.value,
  }),
)

const activeDescendant = computed(() =>
  open.value && activeIndex.value >= 0 ? `tt-opt-${uid}-${activeIndex.value}` : undefined,
)

let disposed = false
let modalRegistered = false
/** 选中后把焦点还给输入框时不要立刻重新展开下拉。 */
let suppressFocusOpen = false

// ── 打开 / 关闭下拉 ──────────────────────────────────────────────────────────
function scrollActiveOptionIntoView(index: number) {
  try {
    document.getElementById(`tt-opt-${uid}-${index}`)?.scrollIntoView({ block: 'nearest' })
  } catch {
    /* happy-dom / 旧引擎可能未实现 scrollIntoView：纯滚动增强，失败不影响选中 */
  }
}

/** 下拉展开时本组件是 modalStack 顶层；替外层 dialog 维持 Tab 焦点陷阱。 */
function trapDialogTab(e: KeyboardEvent) {
  const dlg = rootEl.value?.closest('[role="dialog"]') as HTMLElement | null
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
}

function onWinKeydown(e: KeyboardEvent) {
  if (!open.value || !rootEl.value || !isTopModal(onWinKeydown)) return
  if (e.key === 'Tab') {
    // combobox 模式：Tab 关闭下拉，焦点按原生顺序直接到下一个字段（option 均 tabindex=-1，不穿列表）。
    closeDropdown()
    trapDialogTab(e)
    return
  }
  const intent = resolveComboboxKey({
    key: e.key,
    open: open.value,
    inputFocused: fieldRef.value?.isFocused() ?? false,
    activeIndex: activeIndex.value,
    itemCount: items.value.length,
  })
  switch (intent.type) {
    case 'close':
      // 只收起下拉，不关闭外层任务弹框
      e.preventDefault()
      e.stopPropagation()
      closeDropdown()
      fieldRef.value?.focusInput()
      break
    case 'move':
      e.preventDefault()
      activeIndex.value = intent.index
      scrollActiveOptionIntoView(intent.index)
      break
    case 'select': {
      const row = items.value[intent.index]
      if (row) {
        e.preventDefault()
        e.stopPropagation()
        selectRow(row)
      }
      break
    }
    case 'submit':
      e.preventDefault()
      submitSearch()
      break
    case 'none':
      break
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
    // 统一栈（modalStack）已经装了全站唯一的 window 捕获监听；这里只登记处理函数，
    // 不能再自挂 window 监听，否则同一个 Esc/Tab/方向键会被处理两次（FE-02）。
    pushModal(onWinKeydown)
    modalRegistered = true
  }
}

/** 聚焦 / 点击输入框 / 点展开按钮：按需同步列表（create 未输入时展示全部已有表建议）。 */
function openDropdown() {
  if (props.locked || disposed) return
  showDropdown()
  ensureList(resolveListQuery())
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
    popModal(onWinKeydown)
    modalRegistered = false
  }
}

function toggleDropdown() {
  if (props.locked) return
  if (open.value) closeDropdown()
  else {
    openDropdown()
    fieldRef.value?.focusInput()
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
  activeIndex.value = -1
  reload()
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

/** 重试首屏 / 搜索失败（locked 时忽略，与旧 reload 的守卫一致）。 */
function retryLoad() {
  if (props.locked) return
  reload()
}

function onRecheck() {
  if (props.locked) return
  void checkExact()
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
  if (!(fieldRef.value?.isFocused() ?? false)) {
    suppressFocusOpen = true
    void nextTick(() => {
      fieldRef.value?.focusInput()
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
    invalidateList()
    searchText.value = ''
    listQuery.value = ''
    queueCheck(180)
    if (ready.value) scheduleSearch(180)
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
    // 当前值变化：作废旧精确检查结果并立刻 checking（避免短暂显示旧表的 found/missing），260ms 后复查
    queueCheck(260)
  },
)

watch(
  () => props.mode,
  () => {
    if (disposed) return
    closeDropdown()
    invalidateList()
    searchText.value = ''
    text.value = props.modelValue || ''
    inputSearchActive.value = false
    listQuery.value = ''
    queueCheck(0)
    if (ready.value) void runList(true)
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
  disposeSearch()
  disposeExact()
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
    <TargetTableField
      ref="fieldRef"
      v-model="inputValue"
      :list-id="listId"
      :mode="props.mode"
      :open="open"
      :locked="props.locked"
      :active-descendant="activeDescendant"
      :show-clear="props.mode === 'existing' && !!searchText"
      @focus="onInputFocus"
      @input-click="openDropdown"
      @toggle="toggleDropdown"
      @clear="clearSearch"
    />

    <div v-if="props.mode === 'existing'" class="tt-selected" data-tt-selected>
      <span class="tt-selected-l">当前目标表</span>
      <span v-if="props.modelValue" class="tt-selected-v mono">{{ props.modelValue }}</span>
      <span v-else class="tt-selected-empty">尚未选择</span>
    </div>

    <!-- 精确存在性 / 同名提示：来自 q=精确表名的服务端查询，不依赖首屏列表 -->
    <TargetTableHints :hint="hint" :locked="props.locked" @recheck="onRecheck" />

    <!-- 接口失败且下拉未展开时也要能看到错误 + 重试（保留已选值） -->
    <div v-if="loadErr && !open" class="tt-state tt-error tt-error-inline" role="alert" data-tt-state-block="error">
      <AppIcon name="warning" :size="15" />
      <div class="tt-err-txt">
        <strong>读取目标表失败</strong>
        <span>{{ loadErr }}</span>
      </div>
      <button type="button" class="btn btn-sm tt-retry" :disabled="props.locked" data-tt-action="retry" @click="retryLoad">
        重试
      </button>
    </div>

    <TargetTableOptions
      v-if="open"
      :uid="uid"
      :list-id="listId"
      :mode="props.mode"
      :model-value="props.modelValue"
      :db-name="dbName"
      :list-query="listQuery"
      :items="items"
      :total="total"
      :loading="loading"
      :loading-more="loadingMore"
      :load-err="loadErr"
      :more-err="moreErr"
      :has-more="hasMore"
      :count-text="countText"
      :active-index="activeIndex"
      :locked="props.locked"
      @select="selectRow"
      @activate="activeIndex = $event"
      @more="loadMore"
      @retry="retryLoad"
      @retry-more="loadMore"
    />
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
.tt-error-inline {
  min-height: 0;
  padding: 6px 8px;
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
@media (prefers-reduced-motion: reduce) {
  .tt,
  .tt * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
}
</style>
