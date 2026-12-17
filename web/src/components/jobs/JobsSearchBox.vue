<script setup lang="ts">
/**
 * Round 6 JOBS-INP：轻量搜索输入组件。
 *
 * 旧实现把 `v-model="qInput"` 直接放在 Jobs.vue：每敲一个键都触发整个 Jobs 页面（含虚拟列表 slot 等）
 * 重渲染，事件 processing/presentation 被拖长。这里输入文本只保存在本组件本地；每次 input 只更新本组件
 * 的 text，并向父级 emit('input', raw)（父级仅写模型 qInput ref 供既有 240ms debounce 使用，不读它渲染）。
 * 仅当“已应用到 filters.q 的值”变化（debounce 应用 / 重置 / URL 回填 / 清空）才从 prop 同步回输入框，
 * 因此 debounce 语义与 URL 同步完全保留。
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

const text = ref(props.value || '')
watch(
  () => props.value,
  (v) => {
    const next = v || ''
    // 仅在“已应用的 q”变化时回填；用户输入尾随空格时 apply 会 trim，不把输入框里刚敲的空格抹掉。
    if (next === '' || (next !== text.value && next !== text.value.trim())) text.value = next
  },
)
function onInput(ev: Event): void {
  const v = (ev.target as HTMLInputElement).value
  text.value = v
  emit('input', v)
}
function onKeydown(ev: KeyboardEvent): void {
  if (ev.key === 'Enter') {
    ev.preventDefault()
    emit('commit')
  } else if (ev.key === 'Escape') {
    ev.preventDefault()
    text.value = ''
    emit('clear')
  }
}
function onClear(): void {
  text.value = ''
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
