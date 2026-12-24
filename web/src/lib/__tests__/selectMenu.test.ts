import { describe, expect, it } from 'vitest'
import { computeMenuBox, initialEnabledIndex, nextEnabledIndex } from '../selectMenu'

describe('selectMenu — 键盘导航索引', () => {
  it('跳过 disabled 并环绕', () => {
    const opts = [{}, { disabled: true }, {}, {}]
    expect(nextEnabledIndex(opts, 0, 1)).toBe(2)
    expect(nextEnabledIndex(opts, 2, 1)).toBe(3)
    expect(nextEnabledIndex(opts, 3, 1)).toBe(0)
    expect(nextEnabledIndex(opts, 0, -1)).toBe(3)
    expect(nextEnabledIndex(opts, 2, -1)).toBe(0)
  })
  it('全部 disabled / 空列表返回 -1', () => {
    expect(nextEnabledIndex([{ disabled: true }], 0, 1)).toBe(-1)
    expect(nextEnabledIndex([], 0, 1)).toBe(-1)
  })
  it('打开时优先停在已选项；占位（无 selected）停第一个可用项', () => {
    expect(
      initialEnabledIndex([{ disabled: false, selected: false }, { disabled: false, selected: true }]),
    ).toBe(1)
    expect(initialEnabledIndex([{ disabled: true, selected: false }, { disabled: false }])).toBe(1)
    expect(initialEnabledIndex([{ disabled: true }])).toBe(-1)
  })
})

describe('selectMenu — 面板几何（fixed 定位）', () => {
  const anchor = { left: 100, top: 100, right: 400, bottom: 134, width: 300, height: 34 }

  it('默认在控件下方，与控件左对齐，宽度至少等于控件', () => {
    const box = computeMenuBox(anchor, 260, 200, 1440, 900)
    expect(box).toEqual({ left: 100, top: 140, width: 300, maxHeight: 340, placement: 'below' })
  })

  it('宽面板（长选项）向右扩展，但夹在视口内', () => {
    const box = computeMenuBox(anchor, 340, 200, 1440, 900)
    expect(box.width).toBe(340)
    const atRight = computeMenuBox(
      { ...anchor, left: 1200, right: 1400, width: 200 },
      260,
      200,
      1440,
      900,
    )
    expect(atRight.left).toBe(1172) // 视口宽 1440 - 8 margin - 260 width
  })

  it('下方不够时翻到上方，并限制可视高度', () => {
    const box = computeMenuBox(
      { left: 100, top: 500, right: 360, bottom: 534, width: 260, height: 34 },
      260,
      300,
      1000,
      600,
    )
    expect(box.placement).toBe('above')
    expect(box.top).toBe(194) // 500 - 6 gap - 300
    expect(box.maxHeight).toBe(340)
  })

  it('小视口两侧都不够时取较大一侧，并给内部滚动上限', () => {
    const box = computeMenuBox(
      { left: 40, top: 100, right: 240, bottom: 134, width: 200, height: 34 },
      240,
      300,
      800,
      300,
    )
    expect(box.placement).toBe('below')
    expect(box.top).toBe(140)
    expect(box.maxHeight).toBe(152) // 300 - 8 - 140
  })
})
