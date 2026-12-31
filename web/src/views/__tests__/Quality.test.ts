// @vitest-environment happy-dom
/**
 * Quality.vue（FE-04 / FE-15）组件测试：
 * - 四态：加载中/失败不与空态同屏；失败原因 + 重试；KPI 失败显示 —；有旧数据时保留并标注；
 * - 弹窗：脏确认（关闭/Esc/取消）、保存中禁用、失败保持打开并聚焦 role=alert。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { vSheet } from '../../lib/sheetDirective'
import { resetModalStack } from '../../components/jobs/modalStack'

const m = vi.hoisted(() => ({
  checks: vi.fn(),
  results: vi.fn(),
  summary: vi.fn(),
  createCheck: vi.fn(),
  updateCheck: vi.fn(),
  removeCheck: vi.fn(),
  run: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../api', () => ({
  api: {
    quality: {
      checks: m.checks,
      results: m.results,
      summary: m.summary,
      createCheck: m.createCheck,
      updateCheck: m.updateCheck,
      removeCheck: m.removeCheck,
      run: m.run,
    },
  },
  fmtTime: (v: unknown) => String(v ?? ''),
}))

vi.mock('../../lib/feedback', () => ({
  confirmDialog: m.confirmDialog,
  toast: m.toast,
  toastError: m.toastError,
}))

import Quality from '../Quality.vue'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function check(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'DWD_SALES 行数不为 0',
    kind: 'row_count',
    table_name: 'DWD_SALES',
    column_name: '',
    params: { min: 1 },
    severity: 'error',
    enabled: true,
    interval_mins: 0,
    ...over,
  }
}
function result(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    check_id: 1,
    check_name: 'DWD_SALES 行数不为 0',
    at: '2026-12-31 10:00:00',
    ok: true,
    value: 120,
    expect: '>= 1',
    message: 'ok',
    ...over,
  }
}

let wrapper: VueWrapper | null = null
function mountView() {
  wrapper = mount(Quality, {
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
  m.checks.mockResolvedValue([check()])
  m.results.mockResolvedValue([result()])
  m.summary.mockResolvedValue({ total: 1, failing: 0, passed: 1, unrun: 0 })
  m.createCheck.mockResolvedValue(check({ id: 2 }))
  m.updateCheck.mockResolvedValue(check())
  m.removeCheck.mockResolvedValue({ ok: true })
  m.run.mockResolvedValue({ ok: true, message: 'passed' })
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

describe('FE-15 Quality 四态与 KPI', () => {
  it('首载失败：加载中不显示空态；500 后显示原因+重试，不与「还没有…」同屏，KPI 全部为 —', async () => {
    const dc = deferred<unknown>()
    const dr = deferred<unknown>()
    const ds = deferred<unknown>()
    m.checks.mockReturnValueOnce(dc.promise)
    m.results.mockReturnValueOnce(dr.promise)
    m.summary.mockReturnValueOnce(ds.promise)

    const w = mountView()
    await nextTick()
    expect(w.text()).toContain('正在读取检查项')
    expect(w.text()).not.toContain('还没有检查项')
    expect(w.text()).not.toContain('还没有执行结果')
    expect(w.findAll('.stat .v').map((x) => x.text().trim().replace(/\s+/g, ' '))).toEqual(['—', '—', '— / —'])

    dc.reject(new Error('HTTP 500：检查项服务异常'))
    dr.reject(new Error('HTTP 500：结果服务异常'))
    ds.reject(new Error('HTTP 500：汇总服务异常'))
    await flushPromises()
    await nextTick()

    expect(w.text()).not.toContain('还没有检查项')
    expect(w.text()).not.toContain('还没有执行结果')
    expect(w.text()).toContain('加载不全')
    expect(w.text()).toContain('检查项：HTTP 500：检查项服务异常')
    expect(w.text()).toContain('最近结果：HTTP 500：结果服务异常')
    expect(w.text()).toContain('汇总：HTTP 500：汇总服务异常')
    // 失败时 KPI 仍为 —，不显示 0
    expect(w.findAll('.stat .v').every((x) => x.text().includes('—'))).toBe(true)
    // 检查项/最近结果区各有错误块 + 重试
    expect(w.findAll('button').filter((b) => b.text().includes('重试')).length).toBeGreaterThanOrEqual(2)

    // 重试成功后转为真空态（允许显示 0）
    m.checks.mockResolvedValueOnce([])
    m.results.mockResolvedValueOnce([])
    m.summary.mockResolvedValueOnce({ total: 0, failing: 0, passed: 0, unrun: 0 })
    const retry = w.findAll('button').find((b) => b.text().includes('重试'))!
    await retry.trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.text()).not.toContain('加载不全')
    expect(w.text()).toContain('还没有检查项')
    expect(w.text()).toContain('还没有执行结果')
    expect(w.findAll('.stat .v')[0].text().trim()).toBe('0')
  })

  it('有旧数据时刷新失败：保留表格并标注「上次成功加载」，不显示空态', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    expect(w.findAll('tbody tr').length).toBeGreaterThanOrEqual(2)
    expect(w.text()).toContain('DWD_SALES 行数不为 0')

    m.checks.mockRejectedValueOnce(new Error('检查项刷新失败-旧数据仍在'))
    m.results.mockRejectedValueOnce(new Error('结果刷新失败-旧数据仍在'))
    m.summary.mockResolvedValueOnce({ total: 1, failing: 0, passed: 1, unrun: 0 })

    await buttonByText(w, '刷新').trigger('click')
    await flushPromises()
    await nextTick()

    expect(w.text()).toContain('DWD_SALES 行数不为 0')
    expect(w.text()).not.toContain('还没有检查项')
    expect(w.text()).not.toContain('还没有执行结果')
    const stale = w.findAll('.stale-note')
    expect(stale.length).toBe(2)
    expect(stale.map((x) => x.text()).join(' ')).toContain('以下为上次成功加载的检查项')
    expect(stale.map((x) => x.text()).join(' ')).toContain('以下为上次成功加载的结果')
    expect(w.findAll('.stale-note button').length).toBe(2)
  })
})

describe('FE-04 Quality 弹窗守卫', () => {
  it('改脏后关闭/Esc 走确认；取消保留输入；确认后才关闭', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    await buttonByText(w, '新建检查项').trigger('click')
    await nextTick()
    const nameInput = w.find('input[placeholder="DWD_SALES 行数不为 0"]')
    await nameInput.setValue('未保存的检查项')

    await buttonByText(w, '关闭').trigger('click')
    await flushPromises()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(true)
    expect((nameInput.element as HTMLInputElement).value).toBe('未保存的检查项')

    m.confirmDialog.mockClear()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(true)

    m.confirmDialog.mockResolvedValueOnce(true)
    await buttonByText(w, '取消').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
  })

  it('校验失败不发请求且错误聚焦；保存中禁用关闭/遮罩；失败保持打开并聚焦 role=alert', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    await buttonByText(w, '新建检查项').trigger('click')
    await nextTick()

    // 空表单直接保存 → 校验错误（role=alert 且聚焦）
    await buttonByText(w, '保存').trigger('click')
    await nextTick()
    await nextTick()
    expect(m.createCheck).not.toHaveBeenCalled()
    expect(w.find('.form-err').attributes('role')).toBe('alert')
    expect(w.find('.form-err').text()).toContain('名称必填')
    expect(document.activeElement).toBe(w.find('.form-err').element)

    await w.find('input[placeholder="DWD_SALES 行数不为 0"]').setValue('新检查项')
    await w.find('input[placeholder="DWD_SALES"]').setValue('DWD_SALES')
    await w.find('input[placeholder="VBELN"]').setValue('VBELN')

    const d = deferred<unknown>()
    m.createCheck.mockReturnValueOnce(d.promise)
    await buttonByText(w, '保存').trigger('click')
    await nextTick()

    expect(m.createCheck).toHaveBeenCalledTimes(1)
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeDefined()
    expect(buttonByText(w, '关闭').attributes('disabled')).toBeDefined()
    expect(buttonByText(w, '取消').attributes('disabled')).toBeDefined()

    m.toast.mockClear()
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(m.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')
    expect(w.find('.overlay').exists()).toBe(true)

    d.reject(new Error('保存失败：检查项重名'))
    await flushPromises()
    await nextTick()
    await nextTick()
    const errEl = w.find('.form-err')
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text()).toContain('保存失败：检查项重名')
    expect(document.activeElement).toBe(errEl.element)
    expect(w.find('.overlay').exists()).toBe(true)
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeUndefined()
  })
})
