/**
 * 目标表 combobox 的纯键盘规则（无 DOM 依赖）。
 *
 * 与旧实现一致：列表展开且焦点在输入框时，↑/↓ 循环移动高亮，Enter 选中高亮项、
 * 无高亮项时提交搜索；Esc 只收起下拉（由 picker 负责 preventDefault / stopPropagation / 焦点回填）。
 * 额外补齐 Home / End 跳转首尾项 —— 纯增量 a11y 行为，不改变既有按键语义。
 */

export type ComboboxMoveKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'

export function isComboboxMoveKey(key: string): key is ComboboxMoveKey {
  return key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End'
}

/**
 * 计算移动后的高亮索引：
 * - 无选项 → -1；
 * - ↑/↓ 越界时循环（未高亮时 ↓ 到首项、↑ 到末项）；
 * - Home → 首项，End → 末项。
 */
export function moveActiveIndex(key: ComboboxMoveKey, current: number, count: number): number {
  if (count <= 0) return -1
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  const inRange = current >= 0 && current < count
  if (key === 'ArrowDown') return inRange ? (current + 1) % count : 0
  return inRange ? (current - 1 + count) % count : count - 1
}

export type ComboboxKeyIntent =
  | { type: 'none' }
  | { type: 'close' }
  | { type: 'move'; index: number }
  | { type: 'select'; index: number }
  | { type: 'submit' }

export interface ComboboxKeyInput {
  key: string
  open: boolean
  /** 当前焦点是否在 combobox 输入框上（旧实现仅对输入框上的 ↑/↓/Enter 生效）。 */
  inputFocused: boolean
  activeIndex: number
  itemCount: number
}

/** 把一次 keydown 解析成 picker 要执行的意图；Tab 焦点陷阱由 picker 在外层单独处理。 */
export function resolveComboboxKey(input: ComboboxKeyInput): ComboboxKeyIntent {
  if (!input.open) return { type: 'none' }
  if (input.key === 'Escape') return { type: 'close' }
  if (!input.inputFocused) return { type: 'none' }
  if (isComboboxMoveKey(input.key)) {
    if (input.itemCount <= 0) return { type: 'none' }
    return { type: 'move', index: moveActiveIndex(input.key, input.activeIndex, input.itemCount) }
  }
  if (input.key === 'Enter') {
    if (input.activeIndex >= 0 && input.activeIndex < input.itemCount) {
      return { type: 'select', index: input.activeIndex }
    }
    return { type: 'submit' }
  }
  return { type: 'none' }
}
