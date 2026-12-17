<script setup lang="ts">
/**
 * Round5 RUNS-INP-03：Runs 搜索输入隔离组件（受控外部值 + 非响应式本地草稿 + 240ms debounce + IME composition）。
 *
 * 设计要点：
 * - `.hsearch-in` 是**非响应式草稿**输入：键入只更新 DOM 原生值 + 一个 plain 变量 + 防抖 timer，
 *   不触发任何 Vue 响应式写入（pending 只在“是否待应用”翻转时变一次）；父级 Runs.vue 不逐键重渲染。
 * - pending 的即时反馈由本组件负责：待应用/请求中时左侧搜索图标换成静态小环（无 CSS 动画，避免软件合成每帧工作）
 *   + sr-only `.hsearch-pending[role=status][data-hist-filtering="1"]`（无布局位移）。`busy` prop 来自父级请求状态。
 * - 240ms debounce 后 emit `search(trimmed)`；父级 `applyKeyword` 立即应用并发一次请求（不在 watcher 二次防抖）。
 * - IME：compositionstart/update 期间只改草稿/反馈，绝不调度/emit；compositionend 后只调度一次。
 * - 外部同步：props.modelValue 变化（清筛选/重置/回退/回填）立即写回 input.value、取消 pending timer、清待应用态。
 * - 保持 `.hsearch-in`、type=search、aria-label、placeholder、fill()/input 与原生 Enter/Esc 行为（不拦截 keydown）。
 * - 暴露 flush()：父级在点状态/类型/快捷时间/日期前 capture 调用，立即应用尚未防抖的草稿（不丢词）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../AppIcon.vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    ariaLabel?: string
    debounceMs?: number
    /** 父级请求中（keyword 已应用、响应未到）：继续显示 pending，不闪整页 */
    busy?: boolean
  }>(),
  { placeholder: '', ariaLabel: '在全部记录里搜索（服务端筛选）', debounceMs: 240, busy: false },
)
const emit = defineEmits<{ (e: 'search', value: string): void }>()

const inputRef = ref<HTMLInputElement | null>(null)
/** 只有“是否待应用”变化才写响应式；草稿本身是 plain 变量/原生 input.value */
const localPending = ref(false)
const composing = ref(false)
const pending = computed(() => localPending.value || !!props.busy)

let draft = props.modelValue ?? ''
let composingFlag = false
let timer: ReturnType<typeof setTimeout> | null = null
let appliedValue = (props.modelValue ?? '').trim()

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}
function readInput(): string {
  return inputRef.value ? inputRef.value.value : draft
}
function setPending(flag: boolean): void {
  if (localPending.value !== flag) localPending.value = flag
}
function emitSearch(): void {
  const value = readInput().trim()
  if (value === appliedValue) {
    setPending(false)
    return
  }
  emit('search', value)
}
function schedule(): void {
  clearTimer()
  if (composing.value || composingFlag) return
  const value = readInput().trim()
  if (value === appliedValue) {
    setPending(false)
    return
  }
  setPending(true)
  timer = setTimeout(() => {
    timer = null
    if (composing.value || composingFlag) return
    emitSearch()
  }, Math.max(0, props.debounceMs))
}

function onInput(e: Event): void {
  const t = e.target as HTMLInputElement
  draft = t.value
  if (composing.value || composingFlag || (e as InputEvent).isComposing) {
    // 组合中只更新待应用反馈，绝不调度/emit
    setPending(draft.trim() !== appliedValue)
    return
  }
  schedule()
}
function onCompositionStart(): void {
  composing.value = true
  composingFlag = true
  clearTimer()
  setPending(readInput().trim() !== appliedValue)
}
function onCompositionUpdate(e: CompositionEvent): void {
  const t = e.target as HTMLInputElement
  if (t && typeof t.value === 'string') {
    draft = t.value
    setPending(draft.trim() !== appliedValue)
  }
}
function onCompositionEnd(e: CompositionEvent): void {
  composing.value = false
  composingFlag = false
  const t = e.target as HTMLInputElement
  if (t && typeof t.value === 'string') draft = t.value
  schedule()
}

/** 父级在切换筛选/日期前 capture 调用：立即应用尚未 debounce 的草稿；composing 中不提前发查询。 */
function flush(): void {
  if (composing.value || composingFlag) return
  clearTimer()
  emitSearch()
}
/** 外部立即清空输入并取消 pending timer。 */
function clear(): void {
  clearTimer()
  draft = ''
  setPending(false)
  composing.value = false
  composingFlag = false
  if (inputRef.value) inputRef.value.value = ''
}
function focus(): void {
  inputRef.value?.focus()
}

// 外部值变化（清筛选、父级 keyword 清空/回填）必须同步 input.value 并取消旧 timer，避免旧草稿再发请求
watch(
  () => props.modelValue,
  (v) => {
    const next = v ?? ''
    clearTimer()
    if (next !== draft || (inputRef.value && inputRef.value.value !== next)) {
      draft = next
      if (inputRef.value) inputRef.value.value = next
    }
    appliedValue = next.trim()
    setPending(false)
  },
)

onMounted(() => {
  draft = props.modelValue ?? ''
  appliedValue = draft.trim()
  if (inputRef.value) inputRef.value.value = draft
})

onBeforeUnmount(() => {
  clearTimer()
})

defineExpose({ flush, clear, focus, getDraft: () => readInput() })
</script>

<template>
  <label class="hsearch">
    <span v-if="pending" class="rspin hsearch-spin" aria-hidden="true" />
    <AppIcon v-else name="search" :size="16" />
    <input
      ref="inputRef"
      type="search"
      class="hsearch-in"
      :placeholder="placeholder"
      :aria-label="ariaLabel"
      autocomplete="off"
      spellcheck="false"
      @input="onInput"
      @compositionstart="onCompositionStart"
      @compositionupdate="onCompositionUpdate"
      @compositionend="onCompositionEnd"
    />
    <span v-if="pending" class="hsearch-pending" role="status" aria-live="polite" data-hist-filtering="1">筛选更新中…</span>
  </label>
</template>

<style scoped>
.hsearch {
  position: relative;
}
.hsearch-in {
  flex: 1; min-width: 0; height: 100%; border: 0; outline: none; background: transparent;
  font: inherit; font-size: var(--fs-md); color: var(--ink-1); appearance: none; -webkit-appearance: none;
}
.hsearch-in::placeholder { color: var(--ink-3); opacity: .8; }
/* 轻量反馈：静态小环替换左侧 16px 图标；无 CSS 动画（软件合成下不驱动逐帧工作）；sr-only 文本给读屏/测试，无布局位移 */
.hsearch-spin {
  display: inline-block; width: 14px; height: 14px; border-radius: 50%; flex: 0 0 14px;
  border: 2px solid rgba(15, 23, 42, .12); border-top-color: var(--accent, #0a84ff);
}
.hsearch-pending {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0;
  overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap;
}
</style>
