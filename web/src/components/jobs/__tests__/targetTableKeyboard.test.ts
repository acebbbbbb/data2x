import { describe, expect, it } from 'vitest'
import {
  isComboboxMoveKey,
  moveActiveIndex,
  resolveComboboxKey,
  type ComboboxKeyInput,
} from '../targetTableKeyboard'

describe('moveActiveIndex', () => {
  it('ArrowDown：从无高亮到首项，向下循环，末项回 0', () => {
    expect(moveActiveIndex('ArrowDown', -1, 3)).toBe(0)
    expect(moveActiveIndex('ArrowDown', 0, 3)).toBe(1)
    expect(moveActiveIndex('ArrowDown', 1, 3)).toBe(2)
    expect(moveActiveIndex('ArrowDown', 2, 3)).toBe(0)
  })

  it('ArrowUp：从无高亮到末项，向上循环，首项回末项', () => {
    expect(moveActiveIndex('ArrowUp', -1, 3)).toBe(2)
    expect(moveActiveIndex('ArrowUp', 0, 3)).toBe(2)
    expect(moveActiveIndex('ArrowUp', 2, 3)).toBe(1)
    expect(moveActiveIndex('ArrowUp', 1, 3)).toBe(0)
  })

  it('Home / End 到首尾项（新增的 a11y 行为）', () => {
    expect(moveActiveIndex('Home', 2, 3)).toBe(0)
    expect(moveActiveIndex('Home', -1, 3)).toBe(0)
    expect(moveActiveIndex('End', 0, 3)).toBe(2)
    expect(moveActiveIndex('End', -1, 3)).toBe(2)
    expect(moveActiveIndex('End', 1, 40)).toBe(39)
  })

  it('没有选项时任何键都返回 -1', () => {
    expect(moveActiveIndex('ArrowDown', -1, 0)).toBe(-1)
    expect(moveActiveIndex('ArrowUp', 0, 0)).toBe(-1)
    expect(moveActiveIndex('Home', 0, 0)).toBe(-1)
    expect(moveActiveIndex('End', 0, 0)).toBe(-1)
  })

  it('单选项：↑↓/Home/End 都停在 0', () => {
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End'] as const) {
      expect(moveActiveIndex(key, -1, 1)).toBe(0)
      expect(moveActiveIndex(key, 0, 1)).toBe(0)
    }
  })
})

describe('isComboboxMoveKey', () => {
  it('仅识别 ArrowDown / ArrowUp / Home / End', () => {
    expect(isComboboxMoveKey('ArrowDown')).toBe(true)
    expect(isComboboxMoveKey('ArrowUp')).toBe(true)
    expect(isComboboxMoveKey('Home')).toBe(true)
    expect(isComboboxMoveKey('End')).toBe(true)
    expect(isComboboxMoveKey('Enter')).toBe(false)
    expect(isComboboxMoveKey('Tab')).toBe(false)
    expect(isComboboxMoveKey('a')).toBe(false)
  })
})

describe('resolveComboboxKey', () => {
  const base: ComboboxKeyInput = { key: '', open: true, inputFocused: true, activeIndex: -1, itemCount: 3 }

  it('下拉未展开时任何键都是 none（不抢外层 Enter/Esc）', () => {
    expect(resolveComboboxKey({ ...base, open: false, key: 'Escape' })).toEqual({ type: 'none' })
    expect(resolveComboboxKey({ ...base, open: false, key: 'Enter' })).toEqual({ type: 'none' })
    expect(resolveComboboxKey({ ...base, open: false, key: 'ArrowDown' })).toEqual({ type: 'none' })
  })

  it('Esc：展开即收起（不要求焦点在输入框）', () => {
    expect(resolveComboboxKey({ ...base, key: 'Escape', inputFocused: false })).toEqual({ type: 'close' })
    expect(resolveComboboxKey({ ...base, key: 'Escape' })).toEqual({ type: 'close' })
  })

  it('↑↓/Home/End 仅在焦点位于输入框时移动高亮', () => {
    expect(resolveComboboxKey({ ...base, key: 'ArrowDown', inputFocused: false })).toEqual({ type: 'none' })
    expect(resolveComboboxKey({ ...base, key: 'End', inputFocused: false })).toEqual({ type: 'none' })
    expect(resolveComboboxKey({ ...base, key: 'ArrowDown' })).toEqual({ type: 'move', index: 0 })
    expect(resolveComboboxKey({ ...base, key: 'ArrowUp' })).toEqual({ type: 'move', index: 2 })
    expect(resolveComboboxKey({ ...base, key: 'Home', activeIndex: 2 })).toEqual({ type: 'move', index: 0 })
    expect(resolveComboboxKey({ ...base, key: 'End', activeIndex: 0 })).toEqual({ type: 'move', index: 2 })
  })

  it('没有选项时方向键是 none（不 preventDefault，不移动）', () => {
    expect(resolveComboboxKey({ ...base, key: 'ArrowDown', itemCount: 0 })).toEqual({ type: 'none' })
    expect(resolveComboboxKey({ ...base, key: 'Home', itemCount: 0 })).toEqual({ type: 'none' })
  })

  it('Enter：有高亮项 → 选中；无高亮项 → 提交搜索；非输入框焦点 → none', () => {
    expect(resolveComboboxKey({ ...base, key: 'Enter', activeIndex: 1 })).toEqual({ type: 'select', index: 1 })
    expect(resolveComboboxKey({ ...base, key: 'Enter', activeIndex: 0 })).toEqual({ type: 'select', index: 0 })
    expect(resolveComboboxKey({ ...base, key: 'Enter', activeIndex: -1 })).toEqual({ type: 'submit' })
    expect(resolveComboboxKey({ ...base, key: 'Enter', inputFocused: false })).toEqual({ type: 'none' })
  })

  it('高亮索引越界时 Enter 退化为提交搜索而非选中不存在的项', () => {
    expect(resolveComboboxKey({ ...base, key: 'Enter', activeIndex: 3, itemCount: 3 })).toEqual({ type: 'submit' })
  })

  it('Tab / 其它字符键返回 none（Tab 焦点陷阱由 picker 在外层单独处理）', () => {
    expect(resolveComboboxKey({ ...base, key: 'Tab' })).toEqual({ type: 'none' })
    expect(resolveComboboxKey({ ...base, key: 'a' })).toEqual({ type: 'none' })
    expect(resolveComboboxKey({ ...base, key: 'Escape', activeIndex: 1 })).toEqual({ type: 'close' })
  })
})
