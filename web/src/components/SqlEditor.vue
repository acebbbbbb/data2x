<script setup lang="ts">
/**
 * 轻量 SQL 编辑器（共享）
 *
 * 目标：让「建模台」「数据接口」有一致的编辑体验与可访问性，同时不引入
 * CodeMirror / Monaco 这类会显著增加包体与初始化成本的依赖。
 *
 * 特性：
 *  - v-model 字符串；原生 textarea 保留 IME、撤销栈、系统辅助技术与快捷键；
 *  - 行号栏与编辑区同步滚动、等宽字体、可选错误行高亮；
 *  - Tab 不劫持（保持键盘可退出），Ctrl/Cmd+Enter 可触发 run 事件；
 *  - 自带可读标签、字数/行数反馈；
 *  - 聚焦态与错误态在 wrapper 上呈现（:focus-within / .has-error）。
 */
import { computed, nextTick, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    label?: string
    ariaLabel?: string
    placeholder?: string
    rows?: number
    errorLine?: number | null
    error?: string
    readonly?: boolean
    disabled?: boolean
    hideMeta?: boolean
    /** 软换行开关：开启时隐藏行号栏，避免折行后行号错位。 */
    wrap?: boolean
  }>(),
  {
    label: '',
    ariaLabel: 'SQL 编辑区',
    placeholder: '',
    rows: 8,
    errorLine: null,
    error: '',
    readonly: false,
    disabled: false,
    hideMeta: false,
    wrap: false,
  },
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'run'): void
}>()

const inputId = `sql-editor-${Math.random().toString(36).slice(2, 9)}`
const inputEl = ref<HTMLTextAreaElement | null>(null)
const gutterEl = ref<HTMLElement | null>(null)

const lineCount = computed(() => Math.max(1, props.modelValue.split('\n').length))
const charCount = computed(() => props.modelValue.length)
const invalid = computed(() => !!props.error || props.errorLine != null)

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLTextAreaElement).value)
}

function onKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    emit('run')
  }
}

function syncScroll() {
  if (gutterEl.value && inputEl.value) gutterEl.value.scrollTop = inputEl.value.scrollTop
}

watch(
  () => props.modelValue,
  async () => {
    await nextTick()
    syncScroll()
  },
)

function focus() {
  inputEl.value?.focus()
}
defineExpose({ focus })
</script>

<template>
  <div class="sql-editor" :class="{ 'has-error': invalid, 'is-disabled': disabled, 'is-readonly': readonly }">
    <label v-if="label" class="sql-label" :for="inputId">{{ label }}</label>
    <div class="sql-body">
      <div v-if="!wrap" ref="gutterEl" class="sql-gutter" aria-hidden="true">
        <span
          v-for="n in lineCount"
          :key="n"
          class="sql-ln"
          :class="{ bad: errorLine === n }"
        >{{ n }}</span>
      </div>
      <textarea
        :id="inputId"
        ref="inputEl"
        class="sql-input"
        :class="{ 'is-wrap': wrap }"
        :value="modelValue"
        :rows="Math.max(2, rows)"
        :placeholder="placeholder"
        :aria-label="label ? undefined : ariaLabel"
        :aria-invalid="invalid || undefined"
        :aria-describedby="error ? `${inputId}-err` : undefined"
        spellcheck="false"
        autocapitalize="off"
        autocomplete="off"
        autocorrect="off"
        :wrap="wrap ? 'soft' : 'off'"
        :readonly="readonly"
        :disabled="disabled"
        @input="onInput"
        @keydown="onKeydown"
        @scroll="syncScroll"
      />
    </div>
    <div v-if="error" :id="`${inputId}-err`" class="sql-error" role="alert">
      <AppIcon name="warning" :size="14" />
      <span>{{ error }}</span>
    </div>
    <div v-else-if="!hideMeta" class="sql-meta">
      <span>{{ lineCount }} 行 · {{ charCount }} 字符</span>
      <span class="sql-hint">Tab 移动焦点 · Ctrl/⌘ + Enter 运行</span>
    </div>
  </div>
</template>

<style scoped>
.sql-editor {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.sql-label {
  font-size: var(--fs-sm);
  font-weight: 620;
  letter-spacing: 0.01em;
  color: var(--ink-2);
}
.sql-body {
  display: flex;
  min-width: 0;
  overflow: hidden;
  border-radius: var(--r-sm);
  border: 1px solid var(--hair);
  background: var(--surface-2, #fff);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.04);
  transition: border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out);
}
.sql-editor:focus-within .sql-body {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft, rgba(0, 113, 227, 0.18));
}
.sql-editor.has-error .sql-body {
  border-color: var(--danger, #c0392b);
}
.sql-editor.is-disabled .sql-body {
  opacity: 0.62;
}
.sql-gutter {
  flex: none;
  min-width: 40px;
  max-height: 60vh;
  overflow: hidden;
  padding: 10px 8px 10px 10px;
  background: var(--fill-1, rgba(0, 0, 0, 0.035));
  border-right: 1px solid var(--hair);
  color: var(--ink-3, #6e6e73);
  font-family: var(--mono);
  font-size: 13px;
  line-height: 1.65;
  text-align: right;
  user-select: none;
}
.sql-ln {
  display: block;
  min-height: 1.65em;
}
.sql-ln.bad {
  color: var(--danger, #c0392b);
  font-weight: 700;
}
.sql-input {
  flex: 1;
  min-width: 0;
  min-height: 120px;
  max-height: 60vh;
  overflow: auto;
  resize: vertical;
  padding: 10px 12px;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--ink);
  font-family: var(--mono);
  font-size: 13px;
  line-height: 1.65;
  tab-size: 2;
  box-shadow: none;
}
.sql-input::placeholder {
  color: var(--ink-3, #6e6e73);
}
.sql-input.is-wrap {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-x: hidden;
}
.sql-input:focus {
  box-shadow: none;
  outline: none;
}
.sql-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 12px;
  font-size: var(--fs-xs);
  color: var(--ink-3, #6e6e73);
}
.sql-hint {
  opacity: 0.86;
}
.sql-error {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 9px;
  border-radius: var(--r-sm);
  background: var(--danger-bg, rgba(192, 57, 43, 0.08));
  color: var(--danger, #c0392b);
  font-size: var(--fs-sm);
  line-height: 1.5;
}
@media (max-width: 640px) {
  .sql-gutter {
    min-width: 32px;
    padding: 9px 5px 9px 7px;
    font-size: 12px;
  }
  .sql-input {
    padding: 9px 10px;
    font-size: 12px;
  }
  .sql-hint {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sql-body {
    transition: none;
  }
}
</style>
