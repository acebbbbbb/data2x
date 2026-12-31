// @vitest-environment happy-dom
/**
 * Connections.vue（FE-04 / FE-14 / FE-15）组件测试：
 * - 四态：加载中不显示「还没有数据源」；500 显示短状态胶囊 + 可换行错误详情 + 重试，不与空态同屏；
 *   有旧数据时保留列表并标注「上次成功加载」；
 * - 弹窗：脏确认（遮罩/Esc/取消）、表单 Enter 提交、保存中禁用输入/关闭、失败保持打开并聚焦 role=alert。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { vSheet } from '../../lib/sheetDirective'
import { resetModalStack } from '../../components/jobs/modalStack'

const m = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  test: vi.fn(),
  schemas: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../api', () => ({
  api: {
    conns: {
      list: m.list,
      create: m.create,
      update: m.update,
      remove: m.remove,
      test: m.test,
      schemas: m.schemas,
    },
  },
}))

vi.mock('../../lib/feedback', () => ({
  confirmDialog: m.confirmDialog,
  toast: m.toast,
  toastError: m.toastError,
}))

import Connections from '../Connections.vue'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function conn(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'H4P 生产库',
    kind: 'hana',
    host: '10.0.0.6',
    port: 30015,
    database: 'SAPDATA',
    username: 'SYSTEM',
    password: '',
    remark: '',
    data_readonly: false,
    data_ro_username: '',
    doris_scheme: 'https',
    doris_tls_verify: true,
    created_at: '',
    ...over,
  }
}

let wrapper: VueWrapper | null = null
function mountView() {
  wrapper = mount(Connections, {
    attachTo: document.body,
    global: { directives: { sheet: vSheet }, stubs: { AppIcon: true } },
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
  m.list.mockResolvedValue([conn()])
  m.create.mockResolvedValue(conn({ id: 2 }))
  m.update.mockResolvedValue(conn())
  m.remove.mockResolvedValue({ ok: true })
  m.test.mockResolvedValue({ ok: true, server: 'HANA', elapsed_ms: 5, message: '' })
  m.schemas.mockResolvedValue([])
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

describe('FE-15 Connections 四态', () => {
  it('加载中显示加载态而非「还没有数据源」，标题计数显示 —', async () => {
    const d = deferred<unknown>()
    m.list.mockReturnValueOnce(d.promise)
    const w = mountView()
    await nextTick()
    expect(w.text()).toContain('正在读取数据源')
    expect(w.text()).not.toContain('还没有数据源')
    expect(w.find('.card-title').text()).toContain('—')
    expect(w.find('.conn-error').exists()).toBe(false)

    d.resolve([conn()])
    await flushPromises()
    await nextTick()
    expect(w.text()).not.toContain('正在读取数据源')
    expect(w.findAll('.grid-3 .card').length).toBe(1)
    expect(w.find('.card-title').text()).toContain('1')
  })

  it('首载 500：短状态胶囊 + 可换行错误详情 + 重试；不与空态同屏；重试成功后恢复列表', async () => {
    const longErr = `读取数据源失败（HTTP 500）：${'https://db.internal/very/long/path?token=' + 'x'.repeat(240)} 末尾关键信息-END`
    m.list.mockRejectedValueOnce(new Error(longErr))
    const w = mountView()
    await flushPromises()
    await nextTick()

    expect(w.text()).not.toContain('还没有数据源')
    const errBox = w.find('.conn-error')
    expect(errBox.exists()).toBe(true)
    expect(errBox.attributes('role')).toBe('alert')
    const pill = errBox.find('.pill.err')
    // 胶囊里只放短状态词，绝不放任意长错误原文
    expect(pill.text()).toBe('加载失败')
    expect(pill.text()).not.toContain('x'.repeat(20))
    const detail = errBox.find('.error-detail')
    expect(detail.text()).toBe(longErr)
    expect(detail.text()).toContain('末尾关键信息-END')

    const retry = errBox.findAll('button').find((b) => b.text().includes('重试'))!
    expect(retry).toBeTruthy()
    m.list.mockResolvedValueOnce([conn()])
    await retry.trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.conn-error').exists()).toBe(false)
    expect(w.findAll('.grid-3 .card').length).toBe(1)
    expect(m.list).toHaveBeenCalledTimes(2)
  })

  it('保存成功但随后列表刷新失败：保留旧数据并标注「上次成功加载」', async () => {
    m.list.mockResolvedValueOnce([conn()])
    m.list.mockRejectedValueOnce(new Error('列表刷新失败：连接超时'))
    const w = mountView()
    await flushPromises()
    await nextTick()

    await buttonByText(w, '新增连接').trigger('click')
    await nextTick()
    await w.find('input[placeholder="H4P 生产库"]').setValue('新连接')
    await w.find('form#conn-form').trigger('submit')
    await flushPromises()
    await nextTick()

    expect(m.create).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(false)
    // 旧数据仍在 + 失败提示与重试
    expect(w.findAll('.grid-3 .card').length).toBe(1)
    const notice = w.find('.notice-inline.err')
    expect(notice.exists()).toBe(true)
    expect(notice.find('.pill.err').text()).toBe('加载失败')
    expect(notice.find('.error-detail').text()).toContain('以下为上次成功加载的数据')
    expect(notice.findAll('button').some((b) => b.text().includes('重试'))).toBe(true)
    expect(w.find('.conn-error').exists()).toBe(false)
  })
})

describe('FE-04 Connections 弹窗守卫与表单', () => {
  it('编辑区是真 <form>，保存按钮通过 form 属性提交；改脏后遮罩/Esc 走确认，取消保留输入', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    await buttonByText(w, '新增连接').trigger('click')
    await nextTick()
    const form = w.find('form#conn-form')
    expect(form.exists()).toBe(true)
    const submit = w.find('.sheet-foot button[type="submit"]')
    expect(submit.attributes('form')).toBe('conn-form')

    const nameInput = w.find('input[placeholder="H4P 生产库"]')
    await nameInput.setValue('未保存的名称')

    // 点遮罩
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(true)
    expect((nameInput.element as HTMLInputElement).value).toBe('未保存的名称')

    // Esc 走同一守卫
    m.confirmDialog.mockClear()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(true)
    expect((nameInput.element as HTMLInputElement).value).toBe('未保存的名称')

    // 取消按钮也走守卫；确认放弃才关闭
    m.confirmDialog.mockResolvedValueOnce(true)
    await buttonByText(w, '取消').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
  })

  it('Enter 触发 form submit 保存；保存中禁用输入/关闭/遮罩；失败保持打开并聚焦 role=alert', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    await buttonByText(w, '新增连接').trigger('click')
    await nextTick()
    await w.find('input[placeholder="H4P 生产库"]').setValue('新连接')

    const d = deferred<unknown>()
    m.create.mockReturnValueOnce(d.promise)
    await w.find('form#conn-form').trigger('submit')
    await nextTick()

    expect(m.create).toHaveBeenCalledTimes(1)
    expect(m.create.mock.calls[0][0]).toMatchObject({ name: '新连接', kind: 'hana', port: 30015 })
    // 保存中：fieldset 禁用 + 关闭/取消禁用（真实浏览器会连带禁用内部输入）
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeDefined()
    expect(buttonByText(w, '关闭').attributes('disabled')).toBeDefined()
    expect(buttonByText(w, '取消').attributes('disabled')).toBeDefined()

    m.toast.mockClear()
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(m.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')
    expect(w.find('.overlay').exists()).toBe(true)

    d.reject(new Error('保存失败：连接名重复'))
    await flushPromises()
    await nextTick()
    await nextTick()
    const errEl = w.find('.form-err')
    expect(errEl.exists()).toBe(true)
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text()).toContain('保存失败：连接名重复')
    expect(document.activeElement).toBe(errEl.element)
    expect(w.find('.overlay').exists()).toBe(true)
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeUndefined()
  })
})
