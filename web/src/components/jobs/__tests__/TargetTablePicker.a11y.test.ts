// @vitest-environment happy-dom
/**
 * FE-19 回归：TargetTablePicker combobox —— option 不可 Tab（tabindex=-1）、
 * aria-activedescendant 跟随高亮、Tab 关闭下拉不穿 option、空态 li role="none"。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { TableInfo, TablePage } from '../../../api'

const { tablesPagedMock } = vi.hoisted(() => ({ tablesPagedMock: vi.fn() }))

vi.mock('../../../lib/jobsApi', () => ({
  BROWSER_PAGE_SIZE: 30,
  TARGET_PAGE_SIZE: 40,
  tablesPaged: tablesPagedMock,
}))

import TargetTablePicker from '../TargetTablePicker.vue'

function table(name: string): TableInfo {
  return { schema: 'warehouses', name, kind: 'TABLE', rows: 10 }
}

const tables = Array.from({ length: 12 }, (_, i) => table(`T_${String(i + 1).padStart(2, '0')}`))

let wrapper: VueWrapper | null = null

async function waitFor(cond: () => boolean, timeout = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function mountPicker() {
  wrapper = mount(TargetTablePicker, {
    props: { modelValue: '', mode: 'create', connId: 3, db: 'warehouses' },
    global: { stubs: { AppIcon: true } },
    attachTo: document.body,
  })
  return wrapper
}

beforeEach(() => {
  tablesPagedMock.mockReset()
  tablesPagedMock.mockImplementation(async (_connId: number, _db: string, q: string, offset: number, limit: number): Promise<TablePage> => {
    const needle = q.trim().toUpperCase()
    const hit = needle ? tables.filter((t) => t.name.toUpperCase().includes(needle)) : tables
    return { total: hit.length, items: hit.slice(offset, offset + limit) }
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('FE-19 TargetTablePicker combobox 键盘与 ARIA', () => {
  it('option 全部 tabindex=-1；↑↓/Home/End 只移动高亮、焦点留在输入框；Tab 关闭下拉不穿 option', async () => {
    const w = mountPicker()
    const root = w.find('[data-target-picker]')
    await waitFor(() => root.attributes('data-tt-loaded') === '12' && root.attributes('data-tt-state') === 'loaded')

    const input = w.find('input.tt-input')
    const inputEl = input.element as HTMLInputElement
    inputEl.focus()
    await input.trigger('click')
    await waitFor(() => w.findAll('button.tt-row').length === 12)

    // combobox 语义
    expect(input.attributes('role')).toBe('combobox')
    expect(input.attributes('aria-expanded')).toBe('true')
    const listId = input.attributes('aria-controls')
    expect(listId).toBeTruthy()
    expect(w.find(`#${listId}`).attributes('role')).toBe('listbox')
    expect(input.attributes('aria-activedescendant')).toBeUndefined()

    // 每个 option 都不可被 Tab 聚焦（焦点留在输入框，由 activedescendant 指向）
    const rows = w.findAll('button.tt-row')
    expect(rows).toHaveLength(12)
    for (const r of rows) {
      expect(r.attributes('role')).toBe('option')
      expect(r.attributes('tabindex')).toBe('-1')
    }

    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(input.attributes('aria-activedescendant')).toBe(rows[0].attributes('id'))
    expect(rows[0].classes()).toContain('on')
    expect(document.activeElement).toBe(inputEl)

    await input.trigger('keydown', { key: 'End' })
    expect(input.attributes('aria-activedescendant')).toBe(rows[11].attributes('id'))
    expect(rows[11].classes()).toContain('on')
    expect(document.activeElement).toBe(inputEl)

    await input.trigger('keydown', { key: 'Home' })
    expect(input.attributes('aria-activedescendant')).toBe(rows[0].attributes('id'))
    expect(document.activeElement).toBe(inputEl)

    // Tab：关闭下拉，焦点仍由原生 Tab 顺序离开输入框（不进入 option）
    await input.trigger('keydown', { key: 'Tab' })
    await nextTick()
    expect(w.find('.tt-list').exists()).toBe(false)
    expect(input.attributes('aria-expanded')).toBe('false')
    expect(input.attributes('aria-activedescendant')).toBeUndefined()
    expect(document.activeElement).toBe(inputEl)
  })

  it('空态 li 带 role="none"，不破坏 listbox 的 option 语义', async () => {
    tablesPagedMock.mockResolvedValue({ total: 0, items: [] })
    const w = mountPicker()
    const root = w.find('[data-target-picker]')
    await waitFor(() => root.attributes('data-tt-state') === 'loaded')
    const input = w.find('input.tt-input')
    ;(input.element as HTMLInputElement).focus()
    await input.trigger('click')
    await waitFor(() => w.find('[data-tt-empty]').exists())
    const empty = w.find('[data-tt-empty]')
    expect(empty.element.tagName).toBe('LI')
    expect(empty.attributes('role')).toBe('none')
    expect(w.find('.tt-list').attributes('role')).toBe('listbox')
    expect(w.findAll('button.tt-row')).toHaveLength(0)
  })
})
