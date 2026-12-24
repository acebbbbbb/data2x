<script setup lang="ts">
/**
 * ModelingSqlEditor —— 建模台专用 SQL 编辑器外壳。
 *
 * 共享的 `SqlEditor.vue` 只负责 textarea + 行号 + 计数（保持轻量，不引入
 * CodeMirror / Monaco）。建模台需要的「键盘可达的编辑体验」在这里补：
 *  - Tab / Shift+Tab：对当前行或选中的多行缩进 / 反缩进（2 空格）；
 *  - Ctrl/⌘+F：打开查找条，Enter / Shift+Enter 在匹配间跳转，Esc 只关查找不关弹窗；
 *  - 自动换行开关（交给共享编辑器的 `wrap` prop，开启后折叠长 SQL 不再横向滚动）；
 *  - 自己的字数/行数脚注，避免与共享编辑器默认的「Tab 移动焦点」提示自相矛盾。
 *
 * 不劫持 IME 组合输入；不注册任何全局监听（随弹层卸载自动释放）。
 * 所有改写都直接落到原生 textarea 并派发 input 事件，保住撤销栈与 v-model 同步。
 */
import { computed, nextTick, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import SqlEditor from './SqlEditor.vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    ariaLabel?: string
    placeholder?: string
    rows?: number
    error?: string
    errorLine?: number | null
    label?: string
    /** 打开时默认是否软换行（长 SQL 可读优先，默认开） */
    defaultWrap?: boolean
  }>(),
  {
    ariaLabel: '模型 SQL',
    placeholder: '',
    rows: 18,
    error: '',
    errorLine: null,
    label: '',
    defaultWrap: true,
  },
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'run'): void
}>()

const INDENT = '  '
const MAX_MATCHES = 500

const rootEl = ref<HTMLElement | null>(null)
const findInput = ref<HTMLInputElement | null>(null)
const wrapLines = ref(props.defaultWrap)
const findOpen = ref(false)
const query = ref('')
const findIndex = ref(0)

const lineCount = computed(() => Math.max(1, props.modelValue.split('\n').length))
const charCount = computed(() => props.modelValue.length)

/** 内部 textarea：共享编辑器没有 expose 输入框本身，这里用 DOM 查询拿到同一个节点。 */
function textarea(): HTMLTextAreaElement | null {
  return (rootEl.value?.querySelector('textarea.sql-input') as HTMLTextAreaElement | null) ?? null
}

/* ------------------------------ 查找 ------------------------------ */

interface Match {
  start: number
  end: number
}

const matches = computed<Match[]>(() => {
  const q = query.value
  const text = props.modelValue
  if (!q || !text) return []
  const needle = q.toLowerCase()
  const hay = text.toLowerCase()
  const out: Match[] = []
  let from = 0
  while (out.length < MAX_MATCHES) {
    const i = hay.indexOf(needle, from)
    if (i < 0) break
    out.push({ start: i, end: i + q.length })
    from = i + Math.max(1, q.length)
  }
  return out
})

const matchText = computed(() => {
  if (!query.value) return '输入要查找的内容'
  if (!matches.value.length) return '无匹配'
  const total = matches.value.length >= MAX_MATCHES ? `${MAX_MATCHES}+` : String(matches.value.length)
  return `${Math.min(findIndex.value + 1, matches.value.length)} / ${total}`
})

function clampIndex() {
  const n = matches.value.length
  if (!n) { findIndex.value = 0; return }
  if (findIndex.value >= n) findIndex.value = 0
  if (findIndex.value < 0) findIndex.value = n - 1
}

/** 在 textarea 里选中当前匹配并大致滚到它的位置（不抢走查找框的焦点）。 */
function highlight(focusEditor = false) {
  const ta = textarea()
  const m = matches.value[findIndex.value]
  if (!ta) return
  if (!m) {
    if (focusEditor) ta.focus({ preventScroll: true })
    return
  }
  if (focusEditor) ta.focus({ preventScroll: true })
  try { ta.setSelectionRange(m.start, m.end) } catch { /* 极端情况下 selection 会被浏览器拒绝，不影响查找 */ }
  const line = props.modelValue.slice(0, m.start).split('\n').length - 1
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 21.45
  ta.scrollTop = Math.max(0, line * lh - ta.clientHeight / 2 + lh)
  // 行号栏靠 textarea 的 scroll 事件同步；程序改 scrollTop 不会触发，补发一次。
  ta.dispatchEvent(new Event('scroll'))
}

function focusEditor() {
  const ta = textarea()
  if (!ta) return
  const m = matches.value[findIndex.value]
  ta.focus({ preventScroll: true })
  if (m) {
    try { ta.setSelectionRange(m.start, m.end) } catch { /* ignore */ }
    const line = props.modelValue.slice(0, m.start).split('\n').length - 1
    const lh = parseFloat(getComputedStyle(ta).lineHeight) || 21.45
    ta.scrollTop = Math.max(0, line * lh - ta.clientHeight / 2 + lh)
    ta.dispatchEvent(new Event('scroll'))
  }
}

function openFind() {
  findOpen.value = true
  nextTick(() => {
    const ta = textarea()
    // 选中了一小段单词时直接拿它当查找词
    if (ta && ta.selectionEnd > ta.selectionStart) {
      const sel = props.modelValue.slice(ta.selectionStart, ta.selectionEnd)
      if (sel && !sel.includes('\n') && sel.length <= 80) query.value = sel
    }
    const f = findInput.value
    if (!f) return
    f.focus()
    f.select()
    if (query.value) highlight(false)
  })
}

function closeFind(refocus = true) {
  if (!findOpen.value) return
  findOpen.value = false
  if (refocus) nextTick(() => focusEditor())
}

function step(dir: 1 | -1) {
  const n = matches.value.length
  if (!n) return
  findIndex.value = (findIndex.value + dir + n) % n
  nextTick(() => highlight(false))
}

watch(query, () => {
  findIndex.value = 0
  if (findOpen.value) nextTick(() => highlight(false))
})
watch(matches, clampIndex)

/* ------------------------------ Tab 缩进 ------------------------------ */

function lineOf(value: string, offset: number): number {
  let line = 0
  for (let i = 0; i < offset; i++) if (value.charCodeAt(i) === 10) line++
  return line
}

/** 先把新值写回原生 textarea 并派发 input，让共享编辑器与父组件同步；再恢复选区。 */
function applyValue(ta: HTMLTextAreaElement, next: string, selStart: number, selEnd: number) {
  ta.value = next
  try { ta.setSelectionRange(selStart, selEnd) } catch { /* ignore */ }
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  // Vue 的受控 :value 会在下一个微任务里刷新；ref 刷新后再校正一次选区，避免光标跳到末尾。
  nextTick(() => {
    const now = textarea()
    if (now !== ta) return
    if (ta.value === next) {
      try { ta.setSelectionRange(selStart, selEnd) } catch { /* ignore */ }
    }
    ta.dispatchEvent(new Event('scroll'))
  })
}

function indentSelection(ta: HTMLTextAreaElement, outdent: boolean) {
  const v = ta.value
  const s = ta.selectionStart
  const e = ta.selectionEnd

  // 单行内无选区换行：Tab 在光标处插入缩进（替换非空选区），Shift+Tab 去掉本行行首缩进。
  if (!outdent && !v.slice(s, e).includes('\n')) {
    const next = v.slice(0, s) + INDENT + v.slice(e)
    applyValue(ta, next, s + INDENT.length, s + INDENT.length)
    return
  }

  const oldLines = v.split('\n')
  const lines = v.slice().split('\n')
  const firstLine = lineOf(v, s)
  // 选区正好停在下一行行首时，不把那一行算进去。
  const eRef = e > s && v[e - 1] === '\n' ? e - 1 : e > s ? e - 1 : e
  const lastLine = lineOf(v, eRef)

  let changed = false
  const cuts: number[] = []
  for (let i = firstLine; i <= lastLine; i++) {
    const line = lines[i]
    if (outdent) {
      const m = /^( {1,2}|\t)/.exec(line)
      const cut = m ? m[0].length : 0
      cuts.push(cut)
      if (cut) { lines[i] = line.slice(cut); changed = true }
    } else {
      cuts.push(-INDENT.length)
      lines[i] = INDENT + line
      changed = true
    }
  }
  if (outdent && !changed) return

  // 重新计算受影响行的起点，以及选区两端的新位置（都落在受影响行内）。
  const linesBefore = lines.slice(0, firstLine)
  const newFirstStart = firstLine === 0 ? 0 : linesBefore.join('\n').length + 1
  const starts: number[] = []
  let p = newFirstStart
  for (let i = firstLine; i <= lastLine; i++) {
    starts.push(p)
    p += lines[i].length + 1
  }
  // 原列号：用修改前的行起点算
  const oldStarts: number[] = []
  let q = 0
  for (const l of oldLines) { oldStarts.push(q); q += l.length + 1 }
  const oldSCol = s - oldStarts[firstLine]
  const oldECol = e - oldStarts[lastLine]
  const mapCol = (line: number, col: number) => {
    const cut = cuts[line - firstLine] ?? 0
    // cut: 正数 = 反缩进删掉了几个前导空白；负数 = 缩进新增了 -cut 个空格
    return cut > 0 ? Math.max(0, col - cut) : col - cut
  }
  const newS = starts[0] + mapCol(firstLine, oldSCol)
  const newE = starts[lastLine - firstLine] + mapCol(lastLine, oldECol)
  applyValue(ta, lines.join('\n'), newS, Math.max(newS, newE))
}

/* ------------------------------ 键盘 / 换行 ------------------------------ */

function onKeydownCapture(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing) return

  // Esc 只在「查找条打开」时由本组件消费：只关查找，不冒泡到弹层触发关闭确认。
  if (e.key === 'Escape' && findOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeFind(true)
    return
  }

  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault()
    e.stopPropagation()
    openFind()
    return
  }

  const ta = e.target instanceof HTMLTextAreaElement ? e.target : null
  if (!ta) return

  // 不劫持 Ctrl+Tab / Alt+Tab 等系统级组合；只处理纯 Tab 与 Shift+Tab。
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault()
    e.stopPropagation()
    indentSelection(ta, e.shiftKey)
  }
}

function onFindKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    e.preventDefault()
    step(e.shiftKey ? -1 : 1)
  }
}

function toggleWrap() {
  const ta = textarea()
  const hadFocus = !!ta && document.activeElement === ta
  const sel = ta ? { s: ta.selectionStart, e: ta.selectionEnd } : null
  wrapLines.value = !wrapLines.value
  // wrap 属性切换会让 textarea 重排（行号栏显隐、换行重算），Chromium 可能把选区丢掉；
  // 重排完成后把光标/选区放回去，键盘用户不会因此跳到文末。
  nextTick(() => {
    const el = textarea()
    if (!el) return
    if (hadFocus) el.focus({ preventScroll: true })
    if (sel) {
      try { el.setSelectionRange(sel.s, sel.e) } catch { /* ignore */ }
    }
    el.dispatchEvent(new Event('scroll'))
  })
}

function focus() {
  textarea()?.focus()
}

defineExpose({ focus, openFind })
</script>

<template>
  <div ref="rootEl" class="mse" @keydown.capture="onKeydownCapture">
    <div class="mse-bar">
      <div class="mse-tools" role="group" aria-label="SQL 编辑辅助工具">
        <button
          type="button"
          class="mse-btn"
          :aria-pressed="wrapLines"
          :title="wrapLines ? '自动换行已开启，点击改为横向滚动' : '自动换行已关闭，点击改为折行显示'"
          @mousedown.prevent
          @click="toggleWrap"
        >
          <AppIcon v-if="wrapLines" name="check" :size="13" />
          <span>自动换行</span>
          <span class="mse-state">{{ wrapLines ? '开' : '关' }}</span>
        </button>
        <button
          type="button"
          class="mse-btn"
          :aria-expanded="findOpen"
          aria-haspopup="dialog"
          title="在 SQL 中查找（Ctrl/⌘ + F）"
          @mousedown.prevent
          @click="findOpen ? closeFind(true) : openFind()"
        >
          <AppIcon name="search" :size="13" />
          <span>查找</span>
          <kbd class="mse-kbd">Ctrl F</kbd>
        </button>
      </div>
      <span class="mse-hint">Tab / Shift+Tab 缩进 · Ctrl/⌘ + F 查找 · Esc 关闭</span>
    </div>

    <div
      v-if="findOpen"
      class="mse-find"
      role="search"
      aria-label="在 SQL 中查找"
      @keydown="onFindKeydown"
    >
      <AppIcon name="search" :size="14" />
      <input
        ref="findInput"
        v-model="query"
        class="mse-find-input"
        type="text"
        placeholder="查找…"
        aria-label="查找内容"
        autocomplete="off"
        spellcheck="false"
        @keydown.esc.prevent.stop="closeFind(true)"
      />
      <span class="mse-count" aria-live="polite" aria-atomic="true">{{ matchText }}</span>
      <button
        type="button"
        class="mse-btn mse-icon"
        aria-label="上一个匹配"
        title="上一个匹配（Shift+Enter）"
        :disabled="!matches.length"
        @click="step(-1)"
      >
        <AppIcon name="chevron-down" :size="14" class="mse-rot180" />
      </button>
      <button
        type="button"
        class="mse-btn mse-icon"
        aria-label="下一个匹配"
        title="下一个匹配（Enter）"
        :disabled="!matches.length"
        @click="step(1)"
      >
        <AppIcon name="chevron-down" :size="14" />
      </button>
      <button
        type="button"
        class="mse-btn mse-icon"
        aria-label="关闭查找"
        title="关闭查找（Esc）"
        @click="closeFind(true)"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <SqlEditor
      :model-value="modelValue"
      :wrap="wrapLines"
      :aria-label="ariaLabel"
      :label="label"
      :placeholder="placeholder"
      :rows="rows"
      :error="error"
      :error-line="errorLine"
      hide-meta
      @update:model-value="emit('update:modelValue', $event)"
      @run="emit('run')"
    />

    <div class="mse-meta">
      <span>{{ lineCount }} 行 · {{ charCount }} 字符</span>
      <span>Ctrl/⌘ + S 保存 · Ctrl/⌘ + Enter 构建这个模型</span>
    </div>
  </div>
</template>

<style scoped>
.mse {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.mse-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  min-width: 0;
}
.mse-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
/* 编辑区在玻璃弹层里：按钮自身用不透明 surface，不再叠第二层玻璃。 */
.mse-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 11px;
  border: 1px solid var(--line, rgba(15, 23, 42, 0.08));
  border-radius: var(--capsule, 999px);
  background: var(--surface-2, #f7f9fd);
  color: var(--ink-2, #33405a);
  font: inherit;
  font-size: var(--fs-xs, 12px);
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.9), 0 1px 2px rgba(15, 23, 42, 0.06);
  transition: background 160ms var(--ease, ease), color 160ms var(--ease, ease),
    box-shadow 160ms var(--ease, ease), transform 120ms var(--ease, ease);
}
.mse-btn:hover {
  background: var(--surface, #fff);
  color: var(--ink, #0f172a);
}
.mse-btn:active {
  transform: scale(0.985);
  box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14);
}
.mse-btn:focus-visible {
  outline: 2px solid var(--accent, #526f5d);
  outline-offset: 2px;
}
.mse-btn[aria-pressed='true'] {
  background: var(--accent-soft, rgba(82, 111, 93, 0.12));
  color: var(--run-ink, #365f6d);
  border-color: rgba(82, 111, 93, 0.28);
}
.mse-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
  transform: none;
}
.mse-state {
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.mse-kbd {
  padding: 1px 5px;
  border-radius: 6px;
  background: var(--sunken, rgba(15, 23, 42, 0.045));
  color: var(--muted, #5a6480);
  font-family: var(--mono, ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace);
  font-size: var(--fs-xs);
  font-weight: 500;
  white-space: nowrap;
}
.mse-hint {
  font-size: var(--fs-xs, 12px);
  color: var(--muted, #5a6480);
  line-height: 1.4;
}
.mse-find {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--line, rgba(15, 23, 42, 0.08));
  border-radius: var(--r-md, 14px);
  background: var(--surface-2, #f7f9fd);
  color: var(--muted, #5a6480);
}
.mse-find-input {
  flex: 1 1 140px;
  min-width: 0;
  min-height: 30px;
  padding: 5px 10px;
  border: 1px solid var(--line-strong, rgba(15, 23, 42, 0.14));
  border-radius: var(--r-sm, 11px);
  background: var(--surface, #fff);
  color: var(--ink, #0f172a);
  font: inherit;
  font-size: var(--fs-sm, 13px);
  outline: none;
}
.mse-find-input:focus-visible {
  outline: 2px solid var(--accent, #526f5d);
  outline-offset: 1px;
  border-color: var(--accent, #526f5d);
}
.mse-count {
  min-width: 76px;
  padding: 0 2px;
  font-size: var(--fs-xs, 12px);
  font-variant-numeric: tabular-nums;
  color: var(--ink-2, #33405a);
  white-space: nowrap;
}
.mse-icon {
  justify-content: center;
  min-width: 32px;
  padding: 4px 7px;
  font-size: 14px;
}
.mse-rot180 { transform: rotate(180deg); }
.mse-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 12px;
  font-size: var(--fs-xs, 12px);
  color: var(--muted, #5a6480);
}
@media (max-width: 640px) {
  .mse-hint { display: none; }
  .mse-kbd { display: none; }
  .mse-btn { min-height: 34px; padding: 5px 12px; }
  .mse-find-input { min-height: 34px; }
  .mse-icon { min-width: 36px; min-height: 34px; }
}
@media (prefers-reduced-motion: reduce) {
  .mse-btn { transition-duration: 0.001ms; }
  .mse-btn:active { transform: none; }
}
@media (prefers-contrast: more) {
  .mse-btn { border-color: var(--ink-2, #33405a); box-shadow: none; }
  .mse-find { border-color: var(--ink-2, #33405a); }
}
</style>
