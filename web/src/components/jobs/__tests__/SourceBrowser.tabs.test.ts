// @vitest-environment happy-dom
/**
 * FE-19 回归：SourceBrowser 的 tablist 补齐 id / aria-controls / aria-labelledby /
 * roving tabindex / 左右方向键（Home/End 首尾）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'

const mocks = vi.hoisted(() => ({
  tablesPaged: vi.fn(),
  objectsPaged: vi.fn(),
  objectDeps: vi.fn(),
}))

vi.mock('../../../lib/jobsApi', () => ({
  BROWSER_PAGE_SIZE: 30,
  tablesPaged: mocks.tablesPaged,
  objectsPaged: mocks.objectsPaged,
}))

vi.mock('../../../api', () => ({
  api: {
    conns: { objectDeps: mocks.objectDeps },
  },
}))

import SourceBrowser from '../SourceBrowser.vue'

let wrapper: VueWrapper | null = null

async function waitFor(cond: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function tabButtons(w: VueWrapper) {
  return w.findAll('[role="tab"]')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.tablesPaged.mockResolvedValue({ total: 1, items: [{ schema: 'SAP', name: 'VBAK', kind: 'TABLE', rows: 10 }] })
  mocks.objectsPaged.mockResolvedValue({ total: 1, items: [{ schema: 'SAP', name: 'Z_VBAK', object_type: 'VIEW' }] })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('FE-19 SourceBrowser tablist ARIA 与方向键', () => {
  it('tab / tabpanel 关联完整，roving tabindex 与 ←/→/Home/End 同步切换', async () => {
    wrapper = mount(SourceBrowser, {
      props: { connId: 1, schema: 'SAP', sourceKind: 'HANA' },
      global: { stubs: { AppIcon: true } },
      attachTo: document.body,
    })
    const w = wrapper
    await waitFor(() => w.findAll('.sb-row').length === 1)

    const tablist = w.find('.sb-tabs')
    expect(tablist.attributes('role')).toBe('tablist')
    expect(tablist.attributes('aria-label')).toBe('源对象类型')

    let tabs = tabButtons(w)
    expect(tabs.map((t) => t.text())).toEqual(['表', '视图', '存储过程'])
    expect(tabs.map((t) => t.attributes('id'))).toEqual(['sb-tab-table', 'sb-tab-view', 'sb-tab-procedure'])
    expect(tabs.map((t) => t.attributes('aria-controls'))).toEqual(['sb-panel-table', 'sb-panel-view', 'sb-panel-procedure'])
    expect(tabs.map((t) => t.attributes('tabindex'))).toEqual(['0', '-1', '-1'])
    expect(tabs.map((t) => t.attributes('aria-selected'))).toEqual(['true', 'false', 'false'])

    let panel = w.find('[role="tabpanel"]')
    expect(panel.attributes('id')).toBe('sb-panel-table')
    expect(panel.attributes('aria-labelledby')).toBe('sb-tab-table')
    expect(panel.find('.sb-input').attributes('aria-label')).toBe('搜索表')

    // → 切到「视图」，焦点跟随到第二个 tab，roving tabindex / 面板同步
    const first = tabs[0].element as HTMLButtonElement
    first.focus()
    const evRight = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    first.dispatchEvent(evRight)
    expect(evRight.defaultPrevented).toBe(true)
    await nextTick()
    await waitFor(() => w.find('[role="tabpanel"]').attributes('id') === 'sb-panel-view')
    tabs = tabButtons(w)
    expect(tabs.map((t) => t.attributes('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(tabs.map((t) => t.attributes('tabindex'))).toEqual(['-1', '0', '-1'])
    expect((tabs[1].element as HTMLButtonElement).tabIndex).toBe(0)
    expect(document.activeElement).toBe(tabs[1].element)
    panel = w.find('[role="tabpanel"]')
    expect(panel.attributes('aria-labelledby')).toBe('sb-tab-view')
    expect(panel.find('.sb-input').attributes('aria-label')).toBe('搜索视图')

    // End → 最后一个「存储过程」
    tabs[1].element.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    await nextTick()
    await waitFor(() => w.find('[role="tabpanel"]').attributes('id') === 'sb-panel-procedure')
    tabs = tabButtons(w)
    expect(tabs.map((t) => t.attributes('tabindex'))).toEqual(['-1', '-1', '0'])
    expect(document.activeElement).toBe(tabs[2].element)

    // → 在最后一项循环回第一项
    tabs[2].element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    await nextTick()
    tabs = tabButtons(w)
    expect(tabs.map((t) => t.attributes('aria-selected'))).toEqual(['true', 'false', 'false'])
    expect(document.activeElement).toBe(tabs[0].element)

    // ← 在第一项循环到最后一项
    tabs[0].element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    await nextTick()
    tabs = tabButtons(w)
    expect(tabs.map((t) => t.attributes('aria-selected'))).toEqual(['false', 'false', 'true'])
    expect(document.activeElement).toBe(tabs[2].element)

    // Home → 第一项
    tabs[2].element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    await nextTick()
    await waitFor(() => w.find('[role="tabpanel"]').attributes('id') === 'sb-panel-table')
    tabs = tabButtons(w)
    expect(tabs.map((t) => t.attributes('tabindex'))).toEqual(['0', '-1', '-1'])
    expect(document.activeElement).toBe(tabs[0].element)
    expect(w.find('[role="tabpanel"]').attributes('aria-labelledby')).toBe('sb-tab-table')
  })
})
