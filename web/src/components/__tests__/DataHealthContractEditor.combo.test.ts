// @vitest-environment happy-dom
/**
 * FE-19 回归：DataHealthContractEditor 目标/源连接下拉采用 combobox aria-activedescendant 模式：
 * option 全部 tabindex=-1、焦点留在搜索输入框、↑↓/Home/End 高亮、Enter 选中、Esc 关闭回焦、Tab 到下一字段。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { Connection, HealthContract } from '../../api'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  schemas: vi.fn(),
  tables: vi.fn(),
  columns: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../api', () => ({
  api: {
    conns: {
      list: mocks.list,
      schemas: mocks.schemas,
      tables: mocks.tables,
      columns: mocks.columns,
    },
  },
}))

vi.mock('../../lib/feedback', () => ({
  toast: mocks.toast,
  toastError: mocks.toastError,
}))

import DataHealthContractEditor from '../DataHealthContractEditor.vue'

function conn(id: number, name: string, kind: Connection['kind']): Connection {
  return { id, name, kind, host: 'h', port: 1, database: 'db', username: 'u', created_at: '' }
}

const CONNS: Connection[] = [
  conn(1, 'HANA 主库', 'hana'),
  conn(2, 'Doris 仓库', 'doris'),
  conn(3, 'MySQL 源', 'mysql'),
]

let wrapper: VueWrapper | null = null

async function waitFor(cond: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function mountEditor() {
  wrapper = mount(DataHealthContractEditor, {
    props: { contract: {} as unknown as HealthContract },
    global: {
      stubs: { AppIcon: true },
      directives: { sheet: {} },
    },
    attachTo: document.body,
  })
  await flushPromises()
  await nextTick()
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.list.mockResolvedValue(CONNS)
  mocks.schemas.mockResolvedValue(['SAPDATA'])
  mocks.tables.mockResolvedValue({ total: 0, items: [] })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('FE-19 DataHealthContractEditor 连接下拉 combobox', () => {
  it('目标连接：↑↓/Home/End 高亮 + aria-activedescendant、Enter 选中回焦、Esc 关闭、Tab 关闭到下一字段', async () => {
    const w = await mountEditor()
    const trigger = w.find('#dhc-conn-trigger')
    await trigger.trigger('click')
    await nextTick()
    await flushPromises()

    const search = w.find('.dhc-combo-panel input[role="combobox"]')
    expect(search.exists()).toBe(true)
    const inputEl = search.element as HTMLInputElement
    expect(document.activeElement).toBe(inputEl)
    expect(search.attributes('aria-expanded')).toBe('true')
    expect(search.attributes('aria-controls')).toBe('dhc-conn-list')
    expect(search.attributes('aria-autocomplete')).toBe('list')
    expect(search.attributes('aria-activedescendant')).toBeUndefined()

    const options = w.findAll('#dhc-conn-list [role="option"]')
    expect(options).toHaveLength(3)
    for (const o of options) expect(o.attributes('tabindex')).toBe('-1')

    // ↓ 高亮第一项；焦点仍在输入框
    await search.trigger('keydown', { key: 'ArrowDown' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-conn-opt-1')
    expect(options[0].classes()).toContain('active')
    expect(document.activeElement).toBe(inputEl)

    // ↓ 高亮第二项
    await search.trigger('keydown', { key: 'ArrowDown' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-conn-opt-2')
    expect(options[1].classes()).toContain('active')
    expect(document.activeElement).toBe(inputEl)

    // End → 末项，Home → 首项，↑ 从首项循环到末项
    await search.trigger('keydown', { key: 'End' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-conn-opt-3')
    await search.trigger('keydown', { key: 'Home' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-conn-opt-1')
    await search.trigger('keydown', { key: 'ArrowUp' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-conn-opt-3')

    // Enter 选中高亮项（MySQL 源 #3）：关闭面板、回焦 trigger、加载 schema 并使下一字段可用
    await search.trigger('keydown', { key: 'Enter' })
    await nextTick()
    await flushPromises()
    expect(w.find('.dhc-combo-panel').exists()).toBe(false)
    expect(trigger.text()).toContain('MySQL 源')
    expect(document.activeElement).toBe(trigger.element)
    expect(mocks.schemas).toHaveBeenCalledWith(3)
    await waitFor(() => !(w.find('#dhc-schema').element as HTMLSelectElement).disabled)

    // 重新打开 → Tab 关闭下拉并把焦点交给下一个字段（schema select），不穿 option
    await trigger.trigger('click')
    await nextTick()
    await flushPromises()
    const search2 = w.find('.dhc-combo-panel input[role="combobox"]')
    const inputEl2 = search2.element as HTMLInputElement
    expect(document.activeElement).toBe(inputEl2)
    await search2.trigger('keydown', { key: 'Tab' })
    await nextTick()
    expect(w.find('.dhc-combo-panel').exists()).toBe(false)
    expect(document.activeElement).toBe(w.find('#dhc-schema').element)

    // 再次打开并搜索 → Esc 关闭并回焦 trigger
    await trigger.trigger('click')
    await nextTick()
    await flushPromises()
    const search3 = w.find('.dhc-combo-panel input[role="combobox"]')
    await search3.setValue('doris')
    await nextTick()
    const filtered = w.findAll('#dhc-conn-list [role="option"]')
    expect(filtered).toHaveLength(1)
    expect(filtered[0].text()).toContain('Doris 仓库')
    await search3.trigger('keydown', { key: 'ArrowDown' })
    expect(search3.attributes('aria-activedescendant')).toBe('dhc-conn-opt-2')
    await search3.trigger('keydown', { key: 'Escape' })
    await nextTick()
    await flushPromises()
    expect(w.find('.dhc-combo-panel').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
  })

  it('源连接：option 不可 Tab、高亮/选中「不使用源端对账」与连接项、Tab 回退到下一字段', async () => {
    const w = await mountEditor()
    const trigger = w.find('#dhc-src-conn-trigger')
    await trigger.trigger('click')
    await nextTick()
    await flushPromises()

    const search = w.find('.dhc-combo-panel input[role="combobox"]')
    expect(search.exists()).toBe(true)
    const inputEl = search.element as HTMLInputElement
    expect(document.activeElement).toBe(inputEl)
    expect(search.attributes('aria-controls')).toBe('dhc-src-conn-list')
    expect(search.attributes('aria-expanded')).toBe('true')

    const options = w.findAll('#dhc-src-conn-list [role="option"]')
    // 空查询：不使用源端对账 + 3 个连接
    expect(options).toHaveLength(4)
    for (const o of options) expect(o.attributes('tabindex')).toBe('-1')

    await search.trigger('keydown', { key: 'ArrowDown' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-src-conn-opt-none')
    expect(options[0].classes()).toContain('active')
    expect(document.activeElement).toBe(inputEl)

    await search.trigger('keydown', { key: 'ArrowDown' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-src-conn-opt-1')
    expect(options[1].classes()).toContain('active')

    // End 到最后一项（MySQL 源 #3），Enter 选中
    await search.trigger('keydown', { key: 'End' })
    expect(search.attributes('aria-activedescendant')).toBe('dhc-src-conn-opt-3')
    await search.trigger('keydown', { key: 'Enter' })
    await nextTick()
    await flushPromises()
    expect(w.find('.dhc-combo-panel').exists()).toBe(false)
    expect(trigger.text()).toContain('MySQL 源')
    expect(document.activeElement).toBe(trigger.element)
    expect(mocks.schemas).toHaveBeenCalledWith(3)
    await waitFor(() => {
      const el = w.find('#dhc-src-schema').element as HTMLSelectElement
      return !el.disabled
    })

    // 重新打开 → Tab 关闭并交给下一个字段（源 schema select）
    await trigger.trigger('click')
    await nextTick()
    await flushPromises()
    const search2 = w.find('.dhc-combo-panel input[role="combobox"]')
    await search2.trigger('keydown', { key: 'Tab' })
    await nextTick()
    expect(w.find('.dhc-combo-panel').exists()).toBe(false)
    expect(document.activeElement).toBe(w.find('#dhc-src-schema').element)

    // 重新打开：↓ 两次到「不使用源端对账」→ Enter 关闭源端对账；带搜索词时只列连接
    await trigger.trigger('click')
    await nextTick()
    await flushPromises()
    const search3 = w.find('.dhc-combo-panel input[role="combobox"]')
    await search3.trigger('keydown', { key: 'ArrowDown' })
    await search3.trigger('keydown', { key: 'ArrowDown' })
    // 光标当前在第一个连接；Home 回到 none
    await search3.trigger('keydown', { key: 'Home' })
    expect(search3.attributes('aria-activedescendant')).toBe('dhc-src-conn-opt-none')
    await search3.trigger('keydown', { key: 'Enter' })
    await nextTick()
    await flushPromises()
    expect(w.find('.dhc-combo-panel').exists()).toBe(false)
    expect(trigger.text()).toContain('不使用源端对账')
  })
})
