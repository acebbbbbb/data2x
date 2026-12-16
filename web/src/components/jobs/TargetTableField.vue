<script setup lang="ts">
/**
 * 目标表选择器的输入行（纯展示 + 输入事件上抛，不持有搜索状态）。
 *
 * 结构：搜索图标 + input.tt-input（role=combobox，v-model 保留中文输入法组合态处理）
 * + button.tt-clear（existing 且有搜索词时）+ button.tt-toggle。
 * 通过 expose 暴露 focusInput() / isFocused()，供父级做 Esc/选中后的焦点回填与键盘判定。
 */
import { computed, ref } from 'vue'
import AppIcon from '../AppIcon.vue'

const props = defineProps<{
  listId: string
  mode: 'create' | 'existing'
  modelValue: string
  open: boolean
  locked: boolean
  activeDescendant?: string
  showClear: boolean
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'focus'): void
  (e: 'input-click'): void
  (e: 'toggle'): void
  (e: 'clear'): void
}>()

const inputEl = ref<HTMLInputElement | null>(null)

/** 原生 input 上的 v-model：保留 Vue 的 IME composition 处理，再把值交给父级。 */
const inputText = computed<string>({
  get: () => props.modelValue,
  set: (v: string) => emit('update:modelValue', v ?? ''),
})

function focusInput(preventScroll = true) {
  inputEl.value?.focus({ preventScroll })
}

function isFocused(): boolean {
  return document.activeElement === inputEl.value
}

defineExpose({ focusInput, isFocused })
</script>

<template>
  <div class="tt-field">
    <span class="tt-ico" aria-hidden="true"><AppIcon name="search" :size="14" /></span>
    <input
      ref="inputEl"
      v-model="inputText"
      class="input tt-input"
      type="text"
      role="combobox"
      autocomplete="off"
      spellcheck="false"
      :disabled="props.locked"
      :aria-expanded="props.open"
      :aria-controls="props.listId"
      aria-autocomplete="list"
      :aria-activedescendant="props.activeDescendant"
      :placeholder="props.mode === 'create' ? 'Doris 里的目标表名，默认同名；可搜索已有表' : '搜索并选择目标库里的已有表'"
      :aria-label="props.mode === 'create' ? '目标表名' : '搜索目标已有表'"
      @focus="emit('focus')"
      @click="emit('input-click')"
    />
    <button
      v-if="props.showClear"
      type="button"
      class="tt-clear"
      aria-label="清空搜索"
      :disabled="props.locked"
      @click="emit('clear')"
    >
      <AppIcon name="close" :size="12" />
    </button>
    <button
      type="button"
      class="tt-toggle"
      :aria-label="props.open ? '收起目标表列表' : '展开目标表列表'"
      :aria-expanded="props.open"
      :disabled="props.locked"
      @click="emit('toggle')"
    >
      <AppIcon :name="props.open ? 'chevron-down' : 'chevron-right'" :size="13" />
    </button>
  </div>
</template>

<style scoped>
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
@media (prefers-reduced-motion: reduce) {
  .tt-field,
  .tt-field * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
}
</style>
