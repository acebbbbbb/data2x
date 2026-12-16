// @vitest-environment happy-dom
/**
 * TargetTablePicker 组件级行为测试（真实挂载 SFC + happy-dom + @vue/test-utils）。
 *
 * 用 vi.mock 把 lib/jobsApi.tablesPaged 换成可控的假服务端（2500 张目标表 / 120 张备用表），
 * 验证拆分后的组件组合仍保留旧选择器、data-* 契约、防抖搜索、分页、键盘 combobox、
 * 精确存在性提示、切连接保留配置、错误重试与 locked 全禁用。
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

interface PagedCall {
  connId: number
  db: string
  q: string
  offset: number
  limit: number
}

function table(name: string, rows: number | null = null): TableInfo {
  return { schema: 'warehouses', name, kind: 'TABLE', rows }
}

const targetTables = Array.from({ length: 2500 }, (_, i) => table(`T_${String(i + 1).padStart(4, '0')}`, 100 + i))
const altTables = Array.from({ length: 120 }, (_, i) => table(`U_${String(i + 1).padStart(4, '0')}`, 10 + i))

/** 假服务端：按连接 / schema 选数据；像真实接口一样对 q 做「名称包含」过滤与 offset/limit 切片。 */
function serverTablePage(connId: number, db: string, q: string, offset: number, limit: number): TablePage {
  const list = connId === 999 || db !== 'warehouses' ? altTables : targetTables
  const needle = q.trim().toUpperCase()
  const hit = needle ? list.filter((t) => t.name.toUpperCase().includes(needle)) : list
  return { total: hit.length, items: hit.slice(offset, offset + limit) }
}

function installServer() {
  tablesPagedMock.mockReset()
  tablesPagedMock.mockImplementation(async (connId: number, db: string, q: string, offset: number, limit: number) =>
    serverTablePage(connId, db, q, offset, limit),
  )
}

function pagedCalls(): PagedCall[] {
  return tablesPagedMock.mock.calls.map((c) => ({
    connId: Number(c[0]),
    db: String(c[1]),
    q: String(c[2]),
    offset: Number(c[3]),
    limit: Number(c[4]),
  }))
}

async function waitFor(cond: () => boolean, timeout = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时：条件在限定时间内未满足')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let wrapper: VueWrapper | null = null

function mountPicker(props: {
  modelValue?: string
  mode?: 'create' | 'existing'
  connId?: number
  db?: string
  locked?: boolean
}): VueWrapper {
  wrapper = mount(TargetTablePicker, {
    props: {
      modelValue: props.modelValue ?? '',
      mode: props.mode ?? 'create',
      connId: props.connId ?? 3,
      db: props.db ?? 'warehouses',
      locked: props.locked ?? false,
    },
    global: { stubs: { AppIcon: true } },
    attachTo: document.body,
  })
  return wrapper
}

function rootOf(w: VueWrapper) {
  return w.find('[data-target-picker]')
}

beforeEach(() => {
  installServer()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TargetTablePicker — create 模式：分页 / 键盘 combobox / 搜索 / 精确同名提示', () => {
  it('首屏 40/2500 → 加载更多 80 → 120 → 键盘 ↑↓/Home/End/Enter 选中 → 搜索 T_18 → 选建议 → 精确检查出 duplicate 提示', async () => {
    const w = mountPicker({ modelValue: '', mode: 'create' })
    const root = rootOf(w)

    await waitFor(
      () => root.attributes('data-tt-total') === '2500' && root.attributes('data-tt-loaded') === '40' && root.attributes('data-tt-state') === 'loaded',
    )
    // 根节点稳定契约
    expect(root.attributes('data-mode')).toBe('create')
    expect(root.attributes('data-tt-q')).toBe('')
    expect(root.attributes('data-tt-value')).toBe('')
    expect(root.attributes('data-tt-value-status')).toBe('none')
    expect(root.attributes('data-tt-locked')).toBe('0')
    expect(w.find('[data-tt-selected]').exists()).toBe(false)
    expect(w.findAll('.tt-row')).toHaveLength(0)
    expect(pagedCalls()).toEqual([{ connId: 3, db: 'warehouses', q: '', offset: 0, limit: 40 }])

    // 打开下拉：listbox / combobox / option 的 a11y 属性与 data-* 契约
    const input = w.find('input.tt-input')
    await input.trigger('click')
    await waitFor(() => w.findAll('.tt-row').length === 40)
    expect(input.attributes('role')).toBe('combobox')
    expect(input.attributes('aria-expanded')).toBe('true')
    expect(input.attributes('aria-autocomplete')).toBe('list')
    expect(input.attributes('aria-activedescendant')).toBeUndefined()
    const listId = input.attributes('aria-controls')
    expect(listId).toBeTruthy()
    const list = w.find(`#${listId}`)
    expect(list.attributes('role')).toBe('listbox')
    expect(list.attributes('aria-label')).toBe('目标库已有表建议')
    const firstRow = w.find('button.tt-row')
    expect(firstRow.attributes('role')).toBe('option')
    expect(firstRow.attributes('data-table-name')).toBe('T_0001')
    expect(firstRow.attributes('aria-selected')).toBe('false')
    expect(firstRow.attributes('disabled')).toBeUndefined()
    const rowIds = w.findAll('button.tt-row').map((r) => r.attributes('id'))
    expect(new Set(rowIds).size).toBe(40)
    expect(w.find('[data-tt-count]').text()).toBe('共 2500 张 · 已加载 40 张（每页 40 条，服务端分页）')

    // TARGET-03：连续加载更多 → 80 → 120，无重复，offset 40/80，limit 40
    await w.find('[data-tt-action="more"]').trigger('click')
    await waitFor(() => root.attributes('data-tt-loaded') === '80' && root.attributes('data-tt-state') === 'loaded')
    expect(w.findAll('button.tt-row')).toHaveLength(80)
    await w.find('[data-tt-action="more"]').trigger('click')
    await waitFor(() => root.attributes('data-tt-loaded') === '120' && root.attributes('data-tt-state') === 'loaded')
    const loadedNames = w.findAll('button.tt-row').map((r) => r.attributes('data-table-name'))
    expect(loadedNames).toHaveLength(120)
    expect(new Set(loadedNames).size).toBe(120)
    expect(loadedNames[0]).toBe('T_0001')
    expect(loadedNames[119]).toBe('T_0120')
    expect(w.find('[data-tt-count]').text()).toBe('共 2500 张 · 已加载 120 张（每页 40 条，服务端分页）')
    expect(w.find('[data-tt-action="more"]').text()).toContain('还有 2380 张')
    expect(pagedCalls()).toEqual([
      { connId: 3, db: 'warehouses', q: '', offset: 0, limit: 40 },
      { connId: 3, db: 'warehouses', q: '', offset: 40, limit: 40 },
      { connId: 3, db: 'warehouses', q: '', offset: 80, limit: 40 },
    ])

    // 键盘：焦点必须在输入框；↑↓ 循环、Home/End 跳首尾；aria-activedescendant 跟随
    const inputEl = input.element as HTMLInputElement
    inputEl.focus()
    expect(document.activeElement).toBe(inputEl)
    const rows = () => w.findAll('button.tt-row')
    const activeId = () => w.find('input.tt-input').attributes('aria-activedescendant')

    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(activeId()).toBe(rows()[0].attributes('id'))
    expect(rows()[0].classes()).toContain('on')

    await input.trigger('keydown', { key: 'End' })
    expect(activeId()).toBe(rows()[119].attributes('id'))
    expect(rows()[119].classes()).toContain('on')

    await input.trigger('keydown', { key: 'Home' })
    expect(activeId()).toBe(rows()[0].attributes('id'))

    await input.trigger('keydown', { key: 'ArrowUp' })
    expect(activeId()).toBe(rows()[119].attributes('id'))

    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(activeId()).toBe(rows()[0].attributes('id'))

    // Enter 选中高亮项：emit update:modelValue + pick，关闭下拉，回填输入框
    await input.trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(w.emitted('update:modelValue')).toEqual([['T_0001']])
    expect(w.emitted('pick')).toEqual([['T_0001']])
    expect(w.find('.tt-list').exists()).toBe(false)
    expect(input.attributes('aria-expanded')).toBe('false')
    expect(input.attributes('aria-activedescendant')).toBeUndefined()
    expect((input.element as HTMLInputElement).value).toBe('T_0001')

    // 父级 v-model 回写：精确检查 260ms 后 found → create 模式提示同名 duplicate
    await w.setProps({ modelValue: 'T_0001' })
    await waitFor(() => root.attributes('data-tt-value-status') === 'found')
    expect(root.attributes('data-tt-value')).toBe('T_0001')
    const dup1 = w.find('[data-tt-hint="duplicate"]')
    expect(dup1.exists()).toBe(true)
    expect(dup1.attributes('role')).toBe('status')
    expect(dup1.text()).toContain('目标库已存在同名表「T_0001」')
    expect(dup1.text()).toContain('改选「写入已有表」')
    expect(pagedCalls().some((c) => c.q === 'T_0001' && c.offset === 0 && c.limit === 50)).toBe(true)

    // TARGET-09：输入 T_18 → 200ms 防抖后服务端搜索 → 命中 100 / 首屏 40；输入后立即不请求
    await input.trigger('click')
    await waitFor(() => w.find('.tt-list').exists())
    const beforeType = pagedCalls().length
    await input.setValue('T_18')
    await nextTick()
    expect(pagedCalls().length).toBe(beforeType)
    expect(w.emitted('update:modelValue')!.at(-1)).toEqual(['T_18'])
    await waitFor(() => root.attributes('data-tt-q') === 'T_18' && root.attributes('data-tt-total') === '100' && root.attributes('data-tt-loaded') === '40')
    expect(w.findAll('button.tt-row')).toHaveLength(40)
    expect(w.find('button.tt-row').attributes('data-table-name')).toBe('T_1800')
    expect(w.find('[data-tt-count]').text()).toBe('搜索「T_18」命中 100 张 · 已加载 40 张（每页 40 条，服务端分页）')
    expect(pagedCalls().some((c) => c.q === 'T_18' && c.offset === 0 && c.limit === 40)).toBe(true)

    // 点击建议 T_1800 → emit 选中并关闭下拉
    await w.find('button.tt-row[data-table-name="T_1800"]').trigger('click')
    await nextTick()
    expect(w.emitted('update:modelValue')!.at(-1)).toEqual(['T_1800'])
    expect(w.emitted('pick')!.at(-1)).toEqual(['T_1800'])
    expect(w.find('.tt-list').exists()).toBe(false)
    expect((input.element as HTMLInputElement).value).toBe('T_1800')

    await w.setProps({ modelValue: 'T_1800' })
    await waitFor(() => root.attributes('data-tt-value-status') === 'found')
    const dup2 = w.find('[data-tt-hint="duplicate"]')
    expect(dup2.exists()).toBe(true)
    expect(dup2.text()).toContain('目标库已存在同名表「T_1800」')
    expect(root.attributes('data-tt-value')).toBe('T_1800')
  })
})

describe('TargetTablePicker — existing 模式：切连接保留配置 / 缺失提示 / 错误保留与重试', () => {
  it('切连接清搜索并重载新库 → 旧值 missing 提示且 data-tt-value 保留；FAIL_DB 错误保留配置、retry 恢复', async () => {
    const w = mountPicker({ modelValue: 'T_1800', mode: 'existing' })
    const root = rootOf(w)

    await waitFor(
      () => root.attributes('data-tt-total') === '2500' && root.attributes('data-tt-loaded') === '40' && root.attributes('data-tt-state') === 'loaded',
    )
    await waitFor(() => root.attributes('data-tt-value-status') === 'found')
    expect(root.attributes('data-mode')).toBe('existing')
    const selected = w.find('[data-tt-selected]')
    expect(selected.exists()).toBe(true)
    expect(selected.text()).toContain('T_1800')
    expect(w.find('[data-tt-hint]').exists()).toBe(false)
    expect(w.find('.tt-hint').text()).toContain('已确认目标表存在')

    const input = w.find('input.tt-input')
    expect((input.element as HTMLInputElement).value).toBe('')
    const inputEl = input.element as HTMLInputElement
    inputEl.focus()
    await input.trigger('click')
    await waitFor(() => w.findAll('button.tt-row').length === 40)

    // existing：输入只改搜索词，不 emit update:modelValue；服务端搜 T_1800 → 唯一选中行
    await input.setValue('T_1800')
    await waitFor(() => root.attributes('data-tt-q') === 'T_1800' && root.attributes('data-tt-total') === '1')
    expect(w.emitted('update:modelValue')).toBeUndefined()
    expect(w.findAll('button.tt-row')).toHaveLength(1)
    const row = w.find('button.tt-row[data-table-name="T_1800"]')
    expect(row.attributes('aria-selected')).toBe('true')
    expect(row.classes()).toContain('selected')
    expect(row.text()).toContain('当前')

    // 清空搜索：q 回到 ''、恢复 2500/40，清空按钮消失、输入框清空
    await w.find('button.tt-clear').trigger('click')
    await waitFor(
      () => root.attributes('data-tt-q') === '' && root.attributes('data-tt-total') === '2500' && root.attributes('data-tt-loaded') === '40',
    )
    expect((input.element as HTMLInputElement).value).toBe('')
    expect(w.find('button.tt-clear').exists()).toBe(false)

    // 改搜索词后切连接 → 搜索 / 页码清空、重新加载新库、modelValue 保留、旧值 missing
    await input.setValue('T_18')
    await waitFor(() => root.attributes('data-tt-q') === 'T_18' && root.attributes('data-tt-total') === '100')
    await w.setProps({ connId: 999, db: 'warehouses2' })
    await waitFor(
      () => root.attributes('data-tt-total') === '120' && root.attributes('data-tt-loaded') === '40' && root.attributes('data-tt-state') === 'loaded' && root.attributes('data-tt-q') === '',
    )
    await waitFor(() => root.attributes('data-tt-value-status') === 'missing')
    expect(root.attributes('data-tt-value')).toBe('T_1800')
    expect(w.find('[data-tt-selected]').text()).toContain('T_1800')
    expect((input.element as HTMLInputElement).value).toBe('')
    expect(w.find('button.tt-clear').exists()).toBe(false)
    const missing = w.find('[data-tt-hint="missing"]')
    expect(missing.exists()).toBe(true)
    expect(missing.attributes('role')).toBe('status')
    expect(missing.text()).toContain('当前目标表「T_1800」在目标库「warehouses2」中未找到')
    expect(missing.text()).toContain('可能已被删除')
    expect(pagedCalls()).toContainEqual({ connId: 999, db: 'warehouses2', q: '', offset: 0, limit: 40 })
    expect(pagedCalls().some((c) => c.connId === 999 && c.db === 'warehouses2' && c.q === 'T_1800' && c.limit === 50)).toBe(true)

    // 下拉当前（仍打开）只应出现新库的 U_* 行，不残留旧 T_* 行
    await waitFor(() => w.findAll('button.tt-row').length === 40)
    const names = w.findAll('button.tt-row').map((r) => r.attributes('data-table-name'))
    expect(names.every((n) => (n || '').startsWith('U_'))).toBe(true)
    await w.find('button.tt-toggle').trigger('click')
    await waitFor(() => !w.find('.tt-list').exists())

    // 接口 500：错误块可见（下拉未展开时内联错误）、已选值与提示保留
    let failDb = true
    tablesPagedMock.mockImplementation(async (connId: number, db: string, q: string, offset: number, limit: number) => {
      if (failDb && db === 'FAIL_DB') throw new Error('模拟目标表读取失败(FAIL_DB)')
      return serverTablePage(connId, db, q, offset, limit)
    })
    await w.setProps({ db: 'FAIL_DB' })
    await waitFor(() => root.attributes('data-tt-state') === 'error')
    const errBlock = w.find('[data-tt-state-block="error"]')
    expect(errBlock.exists()).toBe(true)
    expect(errBlock.text()).toContain('读取目标表失败')
    expect(errBlock.text()).toContain('模拟目标表读取失败(FAIL_DB)')
    expect(root.attributes('data-tt-value')).toBe('T_1800')
    expect(w.find('[data-tt-selected]').text()).toContain('T_1800')
    expect(w.find('[data-tt-action="retry"]').attributes('disabled')).toBeUndefined()

    // 恢复服务端后点重试 → loaded，错误块消失，值仍保留
    failDb = false
    await errBlock.find('[data-tt-action="retry"]').trigger('click')
    await waitFor(() => root.attributes('data-tt-state') === 'loaded' && root.attributes('data-tt-total') === '120' && root.attributes('data-tt-loaded') === '40')
    expect(w.find('[data-tt-state-block="error"]').exists()).toBe(false)
    expect(root.attributes('data-tt-value')).toBe('T_1800')
    expect(w.find('[data-tt-selected]').text()).toContain('T_1800')
  })
})

describe('TargetTablePicker — 精确检查 unknown + 重新检查', () => {
  it('精确查询失败 → unknown 提示（带原因）+ recheck 按钮；重新检查成功 → found + duplicate，配置保留', async () => {
    let failExactOnce = true
    tablesPagedMock.mockImplementation(async (connId: number, db: string, q: string, offset: number, limit: number) => {
      if (limit === 50 && q === 'T_1800' && failExactOnce) {
        failExactOnce = false
        throw new Error('精确检查超时')
      }
      return serverTablePage(connId, db, q, offset, limit)
    })
    const w = mountPicker({ modelValue: 'T_1800', mode: 'create' })
    const root = rootOf(w)

    await waitFor(() => root.attributes('data-tt-total') === '2500' && root.attributes('data-tt-loaded') === '40')
    await waitFor(() => root.attributes('data-tt-value-status') === 'unknown')
    const unknown = w.find('[data-tt-hint="unknown"]')
    expect(unknown.exists()).toBe(true)
    expect(unknown.attributes('role')).toBe('status')
    expect(unknown.text()).toContain('暂时无法确认目标表「T_1800」是否存在：精确检查超时；不会清空当前配置。')
    expect(root.attributes('data-tt-value')).toBe('T_1800')
    const recheck = unknown.find('[data-tt-action="recheck"]')
    expect(recheck.exists()).toBe(true)
    expect(recheck.text()).toContain('重新检查')

    await recheck.trigger('click')
    await waitFor(() => root.attributes('data-tt-value-status') === 'found')
    expect(w.find('[data-tt-hint="unknown"]').exists()).toBe(false)
    const dup = w.find('[data-tt-hint="duplicate"]')
    expect(dup.exists()).toBe(true)
    expect(dup.text()).toContain('目标库已存在同名表「T_1800」')
    expect(root.attributes('data-tt-value')).toBe('T_1800')
    expect(pagedCalls().filter((c) => c.q === 'T_1800' && c.limit === 50).length).toBeGreaterThanOrEqual(2)
  })
})

describe('TargetTablePicker — Esc / 点击外部 / locked', () => {
  it('Esc 只收起下拉并回焦输入框（不冒泡到外层）；点击外部收起；locked 时关闭下拉并全禁用', async () => {
    const w = mountPicker({ modelValue: '', mode: 'create' })
    const root = rootOf(w)
    await waitFor(() => root.attributes('data-tt-total') === '2500' && root.attributes('data-tt-loaded') === '40')
    const input = w.find('input.tt-input')
    const inputEl = input.element as HTMLInputElement
    inputEl.focus()

    await input.trigger('click')
    await waitFor(() => w.find('.tt-list').exists())

    const outerSpy = vi.fn()
    document.addEventListener('keydown', outerSpy)
    await input.trigger('keydown', { key: 'Escape' })
    document.removeEventListener('keydown', outerSpy)
    expect(outerSpy).not.toHaveBeenCalled()
    expect(w.find('.tt-list').exists()).toBe(false)
    expect(input.attributes('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(input.element)

    // 点击外部（document body）收起下拉
    await input.trigger('click')
    await waitFor(() => w.find('.tt-list').exists())
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(w.find('.tt-list').exists()).toBe(false)

    // locked：打开状态下 setProps 会收起下拉；输入框 / 翻页按钮禁用，根节点 data-tt-locked=1
    await input.trigger('click')
    await waitFor(() => w.find('.tt-list').exists())
    await w.setProps({ locked: true })
    await nextTick()
    expect(root.attributes('data-tt-locked')).toBe('1')
    expect(root.classes()).toContain('tt--locked')
    expect(w.find('.tt-list').exists()).toBe(false)
    expect(input.attributes('disabled')).toBeDefined()
    expect(w.find('button.tt-toggle').attributes('disabled')).toBeDefined()
    expect(w.find('button.tt-toggle').attributes('aria-expanded')).toBe('false')

    await w.setProps({ locked: false })
    await nextTick()
    expect(root.attributes('data-tt-locked')).toBe('0')
    expect(input.attributes('disabled')).toBeUndefined()
  })
})
