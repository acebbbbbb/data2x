<script setup lang="ts">
/**
 * Round 6 JOBS-INP：轻量搜索输入组件。
 *
 * 旧实现把 `v-model="qInput"` 直接放在 Jobs.vue：每敲一个键都触发整个 Jobs 页面（含虚拟列表 slot 等）
 * 重渲染，事件 processing/presentation 被拖长。这里输入文本只保存在本组件本地；每次 input 只更新本组件
 * 的 text，并向父级 emit('input', raw)（父级仅写模型 qInput ref 供既有 240ms debounce 使用，不读它渲染）。
 * 仅当“已应用到 filters.q 的值”变化（debounce 应用 / 重置 / URL 回填 / 清空）才从 prop 同步回输入框，
 * 因此 debounce 语义与 URL 同步完全保留。
 *
 * Round 7 R7-01（中文 IME composition 正确性）：
 * - `composing` 期间只更新本地输入框，不向父级 emit（不触发 qInput watcher / 240ms debounce / 服务端搜索）。
 * - `compositionend` 提交最终确认文本**一次**；浏览器可能在 compositionend 前后再发一次最终 input，
 *   用 `pendingCompositionEnd{value,at}` 做短窗口去重，避免重复 emit / 重复查询。
 * - composing / `event.isComposing` / `keyCode===229` 时 Enter/Escape 直接 return（不 preventDefault、不阻断
 *   IME 候选操作，不 commit/clear）；普通 Enter/Escape/clear 语义不变。
 * - props 回填只在非组合态、且输入框未聚焦编辑时覆盖本地值（URL 回填/reset 不破坏正在编辑的输入与焦点）。
 */
import { ref, watch } from 'vue'
import AppIcon from '../AppIcon.vue'

const props = defineProps<{
  /** 已应用的查询关键词（filters.q）；不是每次按键的临时 qInput */
  value: string
}>()
const emit = defineEmits<{
  (e: 'input', value: string): void
  (e: 'commit'): void
  (e: 'clear'): void
}>()

/** 组合态中为 true：中间 input 只更新本地 text，不向父级 emit。 */
const composing = ref(false)
/** 输入框是否聚焦编辑中：外部 prop 回填在编辑中不覆盖本地值。 */
let focused = false
/** 组合开始时输入框里的本地文本；用于某些引擎（如 CDP/部分 IME）取消组合仅发非组合 input('') 时恢复。 */
let preCompositionText = ''
/** 组合态按下 Escape：浏览器可能只发一个无 isComposing 字段的普通 input('') 来取消候选；标记后按取消处理。 */
let compositionCancelRequested = false
/** compositionend 后浏览器可能紧跟一次最终 input（顺序因内核而异）；短窗口内匹配则只消费不再 emit。 */
let pendingCompositionEnd: { value: string; at: number } | null = null
/** 最近一次已经应用/已 emit 的文本（初始为已应用查询值）；用于避免 compositionend 与最终 input 重复。 */
let lastEmittedText = props.value || ''
const COMPOSITION_FINAL_INPUT_WINDOW_MS = 120

const text = ref(props.value || '')
watch(
  () => props.value,
  (v) => {
    if (composing.value) return
    // 正在输入框里编辑（含中文组合被取消后继续编辑）时，外部 props 变化（含 debounce 回填/异步 URL 变化）
    // 不覆盖本地值；reset 按钮点击会先 blur → focused=false，随后 props 变化才同步清空。
    if (focused) return
    const next = v || ''
    // 仅在“已应用的 q”变化时回填；用户输入尾随空格时 apply 会 trim，不把输入框里刚敲的空格抹掉。
    if (next === '' || (next !== text.value && next !== text.value.trim())) {
      text.value = next
      lastEmittedText = next
      pendingCompositionEnd = null
    }
  },
)
function onFocusIn(): void {
  focused = true
}
function onFocusOut(): void {
  focused = false
  // blur 时浏览器可能不发 compositionend（或先 blur 后 compositionend）；清组合态避免后续输入被误 guard。
  if (composing.value) composing.value = false
}
function onCompositionStart(): void {
  preCompositionText = text.value
  compositionCancelRequested = false
  composing.value = true
  pendingCompositionEnd = null
}
function onCompositionUpdate(ev: CompositionEvent): void {
  // 某些浏览器在 compositionupdate 时已更新 input.value 而无 input 事件；只同步本地显示，不 emit。
  const v = (ev.target as HTMLInputElement | null)?.value
  if (typeof v === 'string') text.value = v
}
function isNativeInputEvent(ev: Event): boolean {
  return typeof InputEvent !== 'undefined' && ev instanceof InputEvent
}
function onBeforeInput(ev: Event): void {
  // 组合态中收到 isComposing=false 的 beforeinput：IME 已确认/取消组合（Chrome 某些路径/Enter 确认可能只发
  // 非组合 beforeinput 而不发 compositionend）。立即退出组合态并按当前最终文本 emit 一次；随后最终 input 由
  // pendingCompositionEnd 去重；若之后还有 compositionend，同值也不再重复 emit。
  if (!composing.value) return
  const ie = ev as InputEvent
  // 真实浏览器 InputEvent：非组合 beforeinput 的 isComposing=false（个别路径可能不提供该字段，同样按非组合）；
  // 单测/合成的普通 Event 未提供 isComposing=false 时保持组合态，避免误判组合中间态。
  if (ie.isComposing === true) return
  if (ie.isComposing !== false && !isNativeInputEvent(ev)) return
  composing.value = false
  const v = (ev.target as HTMLInputElement | null)?.value ?? text.value
  text.value = v
  pendingCompositionEnd = { value: v, at: Date.now() }
  if (v !== lastEmittedText) {
    lastEmittedText = v
    emit('input', v)
  }
}
function onInput(ev: Event): void {
  const v = (ev.target as HTMLInputElement).value
  text.value = v
  const ie = ev as InputEvent
  if (ie.isComposing === true) {
    pendingCompositionEnd = null
    return
  }
  if (composing.value) {
    // 未收到 compositionend 的非组合 input：分两种真实情形——
    // 1) 取消组合（如 Escape 被浏览器取消候选）可能把 input 清成 ''：恢复组合前本地值，不改变应用查询；
    // 2) 组合确认的最终 input 先于 compositionend 到达（部分内核）：按最终文本 emit 一次，之后同值去重。
    const cancelByEscape = compositionCancelRequested
    const cancelByEmpty = v === '' && !!preCompositionText
    const nativeOrExplicit = ie.isComposing === false || isNativeInputEvent(ev) || cancelByEscape || cancelByEmpty
    if (!nativeOrExplicit) {
      // 合成测试/旧内核的普通 Event 且在组合中：保持组合态，不提前 emit。
      pendingCompositionEnd = null
      return
    }
    composing.value = false
    compositionCancelRequested = false
    if (cancelByEmpty || cancelByEscape) {
      if (cancelByEmpty) text.value = preCompositionText
      pendingCompositionEnd = null
      return
    }
    pendingCompositionEnd = { value: v, at: Date.now() }
    if (v !== lastEmittedText) {
      lastEmittedText = v
      emit('input', v)
    }
    return
  }
  compositionCancelRequested = false
  if (pendingCompositionEnd) {
    const p = pendingCompositionEnd
    pendingCompositionEnd = null
    if (p.value === v && Date.now() - p.at <= COMPOSITION_FINAL_INPUT_WINDOW_MS) return
  }
  lastEmittedText = v
  emit('input', v)
}
function onCompositionEnd(ev: CompositionEvent): void {
  composing.value = false
  const v = (ev.target as HTMLInputElement | null)?.value ?? text.value
  text.value = v
  pendingCompositionEnd = { value: v, at: Date.now() }
  if (v !== lastEmittedText) {
    lastEmittedText = v
    emit('input', v)
  }
}
function onKeydown(ev: KeyboardEvent): void {
  // IME 组合态：Enter 用于确认候选词、Escape 用于取消候选；不 preventDefault、不阻断输入法，不触发应用层 commit/clear。
  if (composing.value || ev.isComposing || ev.keyCode === 229) {
    if (ev.key === 'Escape' && composing.value) compositionCancelRequested = true
    return
  }
  if (ev.key === 'Enter') {
    ev.preventDefault()
    pendingCompositionEnd = null
    emit('commit')
  } else if (ev.key === 'Escape') {
    ev.preventDefault()
    text.value = ''
    pendingCompositionEnd = null
    lastEmittedText = ''
    emit('clear')
  }
}
function onClear(): void {
  composing.value = false
  compositionCancelRequested = false
  text.value = ''
  pendingCompositionEnd = null
  lastEmittedText = ''
  emit('clear')
}
</script>

<template>
  <label class="searchbox">
    <AppIcon name="search" :size="15" />
    <input
      :value="text"
      type="search"
      class="search-inp"
      placeholder="搜索任务名、#ID、源表 / 目标表、目标库…"
      aria-label="搜索任务"
      autocomplete="off"
      spellcheck="false"
      @compositionstart="onCompositionStart"
      @compositionupdate="onCompositionUpdate"
      @compositionend="onCompositionEnd"
      @beforeinput="onBeforeInput"
      @focusin="onFocusIn"
      @focusout="onFocusOut"
      @input="onInput"
      @keydown="onKeydown"
    />
    <button v-if="text" type="button" class="search-clear" aria-label="清空搜索" @click="onClear">
      <AppIcon name="close" :size="12" />
    </button>
  </label>
</template>

<style scoped>
.searchbox {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 42px;
  padding: 0 6px 0 13px;
  border-radius: 14px;
  background: var(--surface-2);
  border: 1px solid var(--hair);
  color: var(--muted);
  transition:
    border-color 0.16s ease,
    background 0.16s ease;
}
.searchbox:focus-within {
  border-color: var(--accent);
  background: var(--surface-1);
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.search-inp {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-md);
  font-family: inherit;
}
.search-inp::placeholder {
  color: var(--muted);
}
.search-inp::-webkit-search-cancel-button {
  display: none;
}
.search-clear {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.search-clear:hover {
  background: var(--hover);
  color: var(--ink);
}
.search-clear:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
@media (max-width: 640px) {
  .searchbox {
    flex: 1 1 100%;
    height: 40px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .searchbox {
    transition: none;
  }
}
</style>
