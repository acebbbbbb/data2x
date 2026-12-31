// @vitest-environment happy-dom
/**
 * Metrics.vue（FE-03 / FE-04）组件测试：
 * - 行不再 role=button / tabindex / aria-pressed / keydown；名称列是真正的 <button>，
 *   编辑/删除按钮不会冒泡成选中行；
 * - 弹窗：脏确认（关闭按钮、取消按钮、Esc）、保存中禁用关闭/输入且遮罩不可关、保存失败保持打开并聚焦 role=alert。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { vSheet } from '../../lib/sheetDirective'
import { resetModalStack } from '../../components/jobs/modalStack'
import { session } from '../../lib/auth'

const m = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  query: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../api', () => ({
  api: {
    metrics: {
      list: m.list,
      create: m.create,
      update: m.update,
      remove: m.remove,
      query: m.query,
    },
  },
  metricDims: (x: unknown) => {
    const d = (x as { dims?: unknown } | null | undefined)?.dims
    if (Array.isArray(d)) return d
    if (typeof d === 'string' && d.trim()) {
      try {
        const p = JSON.parse(d)
        if (Array.isArray(p)) return p
      } catch {
        /* fallthrough */
      }
      return d.split(',').map((s: string) => s.trim()).filter(Boolean)
    }
    return []
  },
}))

vi.mock('../../lib/feedback', () => ({
  confirmDialog: m.confirmDialog,
  toast: m.toast,
  toastError: m.toastError,
}))

import Metrics from '../Metrics.vue'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function metric(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'sales_amount',
    title: '销售额',
    model: 'dwd_sales',
    expr: 'SUM(netwr)',
    dims: ['vkorg'],
    filters: null,
    date_col: '',
    format: '',
    remark: '',
    enabled: true,
    ...over,
  }
}

let wrapper: VueWrapper | null = null
function mountView() {
  wrapper = mount(Metrics, {
    attachTo: document.body,
    global: { directives: { sheet: vSheet } },
  })
  return wrapper
}
function buttonByText(w: VueWrapper, text: string) {
  const b = w.findAll('button').find((x) => x.text().trim() === text)
  if (!b) throw new Error(`未找到按钮：${text}`)
  return b
}

beforeEach(() => {
  vi.clearAllMocks()
  // FE-05：默认用管理员会话挂载；viewer 场景在专门用例里覆盖。
  session.value = { user: { id: 1, username: 'admin', role: 'admin' }, mode: 'on', checked: true }
  m.list.mockResolvedValue([metric(), metric({ id: 2, name: 'order_count', title: '订单数', expr: 'COUNT(1)' })])
  m.create.mockResolvedValue(metric({ id: 9, name: 'new_metric' }))
  m.update.mockResolvedValue(metric())
  m.remove.mockResolvedValue({ ok: true })
  m.query.mockResolvedValue({ sql: 'select 1', columns: [], rows: [], ms: 1 })
  m.confirmDialog.mockResolvedValue(false)
})

afterEach(() => {
  try {
    wrapper?.unmount()
  } catch {
    /* ignore */
  }
  wrapper = null
  resetModalStack()
  document.body.innerHTML = ''
})

describe('FE-03 Metrics 行键盘与语义', () => {
  it('行不再是 role=button/tabindex/aria-pressed；名称是原生 button，编辑/删除不冒泡选中', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    const rows = w.findAll('tbody tr.pickrow')
    expect(rows.length).toBe(2)
    for (const r of rows) {
      expect(r.attributes('role')).toBeUndefined()
      expect(r.attributes('tabindex')).toBeUndefined()
      expect(r.attributes('aria-pressed')).toBeUndefined()
    }

    const secondNameBtn = rows[1].find('button.metric-name-btn')
    expect(secondNameBtn.exists()).toBe(true)
    expect(secondNameBtn.attributes('aria-pressed')).toBe('false')
    // 初始自动选中第一行
    expect(w.find('.trial .card-sub').text()).toContain('销售额')

    // 行上的 keydown 不再触发选中
    await rows[1].trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(rows[1].find('button.metric-name-btn').attributes('aria-pressed')).toBe('false')
    expect(w.find('.trial .card-sub').text()).toContain('销售额')

    // 真正的名称按钮点击才选中
    await secondNameBtn.trigger('click')
    await nextTick()
    expect(rows[1].find('button.metric-name-btn').attributes('aria-pressed')).toBe('true')
    expect(w.find('.trial .card-sub').text()).toContain('订单数')

    // 点第二行的「编辑」打开弹窗，且不改变选中行
    const editBtn = rows[1].findAll('button').find((b) => b.text().trim() === '编辑')!
    await editBtn.trigger('click')
    await nextTick()
    expect(w.find('.overlay .sheet h2').text()).toBe('编辑指标')
    expect(rows[1].find('button.metric-name-btn').attributes('aria-pressed')).toBe('true')
    const editName = w.find('input[placeholder="sales_amount"]')
    expect((editName.element as HTMLInputElement).value).toBe('order_count')

    // 干净的取消直接关闭，不弹确认
    await buttonByText(w, '取消').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
    expect(m.confirmDialog).not.toHaveBeenCalled()

    // 删除按钮触发 confirmDialog，不触发行选中
    m.confirmDialog.mockResolvedValueOnce(false)
    const delBtn = rows[0].findAll('button').find((b) => b.text().trim() === '删除')!
    await delBtn.trigger('click')
    await flushPromises()
    expect(m.confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('删除指标') }))
    expect(w.find('.trial .card-sub').text()).toContain('订单数')
  })
})

describe('FE-04 Metrics 弹窗守卫', () => {
  it('改脏后关闭/Esc 走确认；取消保留输入；确认后才关闭', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    await buttonByText(w, '新建指标').trigger('click')
    await nextTick()
    const nameInput = w.find('input[placeholder="sales_amount"]')
    await nameInput.setValue('dirty_metric')

    // 关闭按钮
    await buttonByText(w, '关闭').trigger('click')
    await flushPromises()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(true)
    expect((nameInput.element as HTMLInputElement).value).toBe('dirty_metric')

    // Esc 也走同一守卫（v-sheet="requestClose"）
    m.confirmDialog.mockClear()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(true)
    expect((nameInput.element as HTMLInputElement).value).toBe('dirty_metric')

    // 确认放弃后才关闭
    m.confirmDialog.mockResolvedValueOnce(true)
    await buttonByText(w, '取消').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
  })

  it('保存中禁止关闭/编辑，遮罩不可关；失败保持打开、错误 role=alert 且聚焦', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    await buttonByText(w, '新建指标').trigger('click')
    await nextTick()
    await w.find('input[placeholder="sales_amount"]').setValue('new_metric')
    await w.find('input[placeholder="dwd_sales"]').setValue('dwd_sales')
    await w.find('input[placeholder="SUM(netwr)"]').setValue('SUM(netwr)')

    const d = deferred<unknown>()
    m.create.mockReturnValueOnce(d.promise)
    await buttonByText(w, '保存').trigger('click')
    await nextTick()

    // 保存中：关闭/取消禁用、输入禁用、遮罩点不动
    expect(buttonByText(w, '关闭').attributes('disabled')).toBeDefined()
    expect(buttonByText(w, '取消').attributes('disabled')).toBeDefined()
    // happy-dom 不会把 fieldset[disabled] 反映到后代 input.disabled 属性上；断言 fieldset 已禁用
    // （真实浏览器里禁用的 fieldset 会同时禁止其内所有输入/选择/文本域，见 Playwright 验证）。
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeDefined()
    const overlay = w.find('.overlay')
    await overlay.trigger('click')
    await flushPromises()
    expect(m.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')
    expect(w.find('.overlay').exists()).toBe(true)
    expect(m.create).toHaveBeenCalledTimes(1)

    // 保存失败：弹窗保持打开，错误信息 role=alert 且获得焦点
    d.reject(new Error('保存失败：名称重复'))
    await flushPromises()
    await nextTick()
    await nextTick()
    const errEl = w.find('.form-err')
    expect(errEl.exists()).toBe(true)
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text()).toContain('保存失败：名称重复')
    expect(document.activeElement).toBe(errEl.element)
    expect(w.find('.overlay').exists()).toBe(true)
    // 失败后恢复可编辑
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeUndefined()
  })

  it('表单校验失败时不发请求，错误 role=alert 并聚焦', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    await buttonByText(w, '新建指标').trigger('click')
    await nextTick()
    await buttonByText(w, '保存').trigger('click')
    await nextTick()
    await nextTick()
    expect(m.create).not.toHaveBeenCalled()
    const errEl = w.find('.form-err')
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text()).toContain('名称必填')
    expect(document.activeElement).toBe(errEl.element)
  })
})

describe('FE-05 Metrics 角色能力', () => {
  it('viewer：新建/编辑/删除禁用并给出原因；试算/查询仍可用', async () => {
    session.value = { user: { id: 3, username: 'viewer1', role: 'viewer' }, mode: 'on', checked: true }
    const w = mountView()
    await flushPromises()
    await nextTick()

    const newBtn = buttonByText(w, '新建指标')
    expect(newBtn.attributes('disabled')).toBeDefined()
    expect(newBtn.attributes('title')).toContain('需要 admin（管理员）')
    expect(newBtn.attributes('title')).toContain('当前角色 viewer（只读访客）')

    const row = w.findAll('tbody tr.pickrow')[0]
    for (const label of ['编辑', '删除']) {
      const b = row.findAll('button').find((x) => x.text().trim() === label)!
      expect(b.attributes('disabled')).toBeDefined()
      expect(b.attributes('title')).toContain('需要 admin（管理员）')
    }
    // 写入口被禁用后不会意外打开弹窗/弹确认
    await newBtn.trigger('click')
    await row.findAll('button').find((x) => x.text().trim() === '编辑')!.trigger('click')
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
    expect(m.confirmDialog).not.toHaveBeenCalled()

    // 试算（POST /api/metrics/{id}/query 是 Member）仍可用
    const probeBtn = buttonByText(w, '试算')
    expect(probeBtn.attributes('disabled')).toBeUndefined()
    m.query.mockResolvedValueOnce({ sql: 'SELECT 1', columns: ['x'], rows: [[1]], ms: 3 })
    await probeBtn.trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.query).toHaveBeenCalledTimes(1)
    expect(w.text()).toContain('SELECT 1')

    // admin 时按钮恢复可用
    session.value = { user: { id: 1, username: 'admin', role: 'admin' }, mode: 'on', checked: true }
    await nextTick()
    expect(buttonByText(w, '新建指标').attributes('disabled')).toBeUndefined()
  })
})
