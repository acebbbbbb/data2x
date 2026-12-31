// @vitest-environment happy-dom
/**
 * Notify.vue（FE-04 / FE-07 / FE-08）组件测试：
 * - load：channels/logs/template 并行发起，模板只 GET 一次，场景开关取自同一返回；
 *   区块级 loading/error/retry，logs 失败不影响渠道与模板；模板 dirty + 刷新确认；
 * - 预览：280ms 防抖、旧响应不覆盖新输入、错误独立 role=alert 且保留上次成功预览；
 * - 渠道弹窗：脏确认、保存中禁用、失败保持打开并聚焦 role=alert。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { vSheet } from '../../lib/sheetDirective'
import { resetModalStack } from '../../components/jobs/modalStack'

const m = vi.hoisted(() => ({
  channels: vi.fn(),
  logs: vi.fn(),
  template: vi.fn(),
  createChannel: vi.fn(),
  updateChannel: vi.fn(),
  removeChannel: vi.fn(),
  testChannel: vi.fn(),
  saveTemplate: vi.fn(),
  preview: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../api', () => ({
  api: {
    notify: {
      channels: m.channels,
      logs: m.logs,
      template: m.template,
      createChannel: m.createChannel,
      updateChannel: m.updateChannel,
      removeChannel: m.removeChannel,
      testChannel: m.testChannel,
      saveTemplate: m.saveTemplate,
      preview: m.preview,
    },
  },
  fmtTime: (v: unknown) => String(v ?? ''),
}))

vi.mock('../../lib/feedback', () => ({
  confirmDialog: m.confirmDialog,
  toast: m.toast,
  toastError: m.toastError,
}))

import Notify from '../Notify.vue'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const channel = {
  id: 1,
  name: '财务群',
  kind: 'wecom' as const,
  webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc',
  has_secret: false,
  appid: '',
  agent: '',
  mention: '',
  template: '',
  openid: '',
  enabled: true,
  remark: '',
  created_at: '',
  updated_at: '',
}
const log = {
  id: 1,
  at: '2026-12-31 10:00:00',
  channel: '财务群',
  event: 'run',
  ok: true,
  ms: 120,
  body: 'ok',
  run_id: 1,
}
const tpl = {
  on_event: 'run',
  title: '任务 {{job}} 失败',
  body: '状态 {{status}}',
  job_ids: [],
  tokens: [
    ['{{job}}', '任务名'],
    ['{{status}}', '状态'],
  ] as [string, string][],
  defaults: { title_all: '全部成功', body_all: '成功正文' },
  on_fail: true,
  on_all: false,
  on_change: true,
}

let wrapper: VueWrapper | null = null
function mountView() {
  wrapper = mount(Notify, {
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
  vi.useRealTimers()
  vi.clearAllMocks()
  m.channels.mockResolvedValue([channel])
  m.logs.mockResolvedValue([log])
  m.template.mockResolvedValue({ ...tpl })
  m.createChannel.mockResolvedValue({ ...channel, id: 2 })
  m.updateChannel.mockResolvedValue({ ...channel })
  m.removeChannel.mockResolvedValue({ ok: true })
  m.testChannel.mockResolvedValue({ ok: true, status: 200, ms: 10, response: 'ok', title: '', body: '' })
  m.saveTemplate.mockResolvedValue({ ...tpl })
  m.preview.mockResolvedValue({ title: '', body: '', rendered: '渲染结果' })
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
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('FE-08 Notify 并行加载、场景开关与区块状态', () => {
  it('channels/logs/template 并行发起且模板只 GET 一次；场景开关取自同一返回', async () => {
    const dc = deferred<unknown>()
    const dl = deferred<unknown>()
    const dt = deferred<unknown>()
    m.channels.mockReturnValueOnce(dc.promise)
    m.logs.mockReturnValueOnce(dl.promise)
    m.template.mockReturnValueOnce(dt.promise)

    const w = mountView()
    await nextTick()
    // 三个请求在同一轮同步发起（不是串行等前一个返回）
    expect(m.channels).toHaveBeenCalledTimes(1)
    expect(m.logs).toHaveBeenCalledTimes(1)
    expect(m.template).toHaveBeenCalledTimes(1)
    // 加载中显示 loading，不显示空态
    expect(w.text()).toContain('正在读取渠道')
    expect(w.text()).toContain('正在读取模板')
    expect(w.text()).toContain('正在读取发送记录')
    expect(w.text()).not.toContain('还没有渠道')
    expect(w.text()).not.toContain('还没有发送记录')

    dc.resolve([channel])
    dl.resolve([log])
    dt.resolve({ ...tpl })
    await flushPromises()
    await nextTick()

    expect(m.template).toHaveBeenCalledTimes(1)
    expect(w.text()).toContain('财务群')
    expect(w.text()).toContain('任务结束')
    expect((w.find('input.input').element as HTMLInputElement).value).toBe(tpl.title)
    const switches = w.findAll('.scenes input[type=checkbox]')
    expect(switches.map((x) => (x.element as HTMLInputElement).checked)).toEqual([true, false, true])
    expect(w.text()).not.toContain('有未保存修改')
  })

  it('logs 失败不影响渠道与模板；显示原因+重试且不与空态同屏，重试后恢复', async () => {
    m.logs.mockRejectedValueOnce(new Error('日志服务 500'))
    const w = mountView()
    await flushPromises()
    await nextTick()

    expect(w.text()).toContain('财务群')
    expect((w.find('input.input').element as HTMLInputElement).value).toBe(tpl.title)
    expect(w.text()).toContain('发送记录读取失败：日志服务 500')
    expect(w.text()).not.toContain('还没有发送记录')
    const retry = w.findAll('button').find((b) => b.text().includes('重试'))!
    expect(retry).toBeTruthy()
    await retry.trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.logs).toHaveBeenCalledTimes(2)
    expect(w.text()).toContain('任务结束')
    expect(w.text()).not.toContain('发送记录读取失败')
  })

  it('模板 dirty 跟踪：刷新前确认（取消保留/确认覆盖）；渠道保存只重载渠道，不覆盖未保存模板', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    const titleInput = w.find('input.input')
    await titleInput.setValue('本地未保存模板')
    expect(w.text()).toContain('有未保存修改')

    // 取消刷新：模板值保持、请求不增加
    m.confirmDialog.mockResolvedValueOnce(false)
    await buttonByText(w, '刷新').trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(m.confirmDialog.mock.calls[0][0].title).toBe('放弃未保存的模板修改？')
    expect((titleInput.element as HTMLInputElement).value).toBe('本地未保存模板')
    expect(m.template).toHaveBeenCalledTimes(1)

    // 保存渠道（改备注）只重载渠道，不重拉模板、不覆盖未保存模板
    const row = w.findAll('tbody tr').find((tr) => tr.text().includes('财务群'))!
    const editBtn = row.findAll('button').find((b) => b.text().trim() === '编辑')!
    await editBtn.trigger('click')
    await nextTick()
    await w.find('input[placeholder="写给自己看，比如这个群由谁维护"]').setValue('改个备注')
    m.updateChannel.mockResolvedValueOnce({ ...channel, remark: '改个备注' })
    await buttonByText(w, '保存').trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.updateChannel).toHaveBeenCalledTimes(1)
    expect(m.template).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(false)
    expect((w.find('input.input').element as HTMLInputElement).value).toBe('本地未保存模板')
    expect(w.text()).toContain('有未保存修改')

    // 确认放弃后刷新：拿到服务器新模板，脏标记消失
    m.confirmDialog.mockResolvedValueOnce(true)
    m.template.mockResolvedValueOnce({ ...tpl, title: '服务器上的新标题' })
    await buttonByText(w, '刷新').trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.template).toHaveBeenCalledTimes(2)
    expect((w.find('input.input').element as HTMLInputElement).value).toBe('服务器上的新标题')
    expect(w.text()).not.toContain('有未保存修改')
  })
})

describe('FE-07 Notify 预览防抖与乱序守卫', () => {
  it('280ms 防抖：连续输入只发一次请求；旧响应迟到不覆盖新结果', async () => {
    vi.useFakeTimers()
    const w = mountView()
    await flushPromises()
    await nextTick()

    const titleInput = w.find('input.input')
    const dFirst = deferred<unknown>()
    const dSecond = deferred<unknown>()
    m.preview.mockReturnValueOnce(dFirst.promise).mockReturnValueOnce(dSecond.promise)

    // 连续两次输入（间隔小于防抖）→ 只发一次，且发的是最新值
    await titleInput.setValue('OLD_SLOW')
    await titleInput.setValue('FAST_NEW')
    expect(m.preview).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(279)
    expect(m.preview).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(m.preview).toHaveBeenCalledTimes(1)
    expect(m.preview.mock.calls[0][0]).toBe('FAST_NEW')

    // 第二次输入 → 请求 2 挂起
    await titleInput.setValue('NEWEST')
    await vi.advanceTimersByTimeAsync(280)
    expect(m.preview).toHaveBeenCalledTimes(2)
    expect(m.preview.mock.calls[1][0]).toBe('NEWEST')

    // 新请求先返回
    dSecond.resolve({ title: '', body: '', rendered: '渲染结果:NEWEST' })
    await flushPromises()
    await nextTick()
    expect(w.find('pre.preview').text()).toBe('渲染结果:NEWEST')
    expect(w.find('.preview-err').exists()).toBe(false)

    // 旧请求（FAST_NEW）迟到：不得覆盖 NEWEST
    dFirst.resolve({ title: '', body: '', rendered: '渲染结果:FAST_NEW' })
    await flushPromises()
    await nextTick()
    expect(w.find('pre.preview').text()).toBe('渲染结果:NEWEST')
    expect(w.find('pre.preview').text()).not.toContain('FAST_NEW')
  })

  it('预览失败：独立 previewErr（role=alert）+ 保留上次成功预览，不冒充正常正文', async () => {
    vi.useFakeTimers()
    const w = mountView()
    await flushPromises()
    await nextTick()
    const titleInput = w.find('input.input')

    m.preview.mockResolvedValueOnce({ title: '', body: '', rendered: '渲染结果:GOOD' })
    await titleInput.setValue('GOOD')
    await vi.advanceTimersByTimeAsync(280)
    await flushPromises()
    await nextTick()
    expect(w.find('pre.preview').text()).toBe('渲染结果:GOOD')

    m.preview.mockRejectedValueOnce(new Error('模板语法错误：未知变量 xyz'))
    await titleInput.setValue('BROKEN')
    await vi.advanceTimersByTimeAsync(280)
    await flushPromises()
    await nextTick()
    await nextTick()

    const err = w.find('.preview-err')
    expect(err.exists()).toBe(true)
    expect(err.attributes('role')).toBe('alert')
    expect(err.text()).toContain('模板语法错误：未知变量 xyz')
    // 错误没有写进 previewOut；仍显示上次成功结果并明确标注
    const pre = w.find('pre.preview')
    expect(pre.text()).toBe('渲染结果:GOOD')
    expect(pre.text()).not.toContain('模板语法错误')
    expect(w.find('.preview-label').text()).toContain('上次成功的预览')

    // 再输入 20 个字符只触发一次请求（防抖生效）
    m.preview.mockClear()
    m.preview.mockResolvedValueOnce({ title: '', body: '', rendered: '渲染结果:LATEST' })
    for (let i = 1; i <= 20; i++) {
      await titleInput.setValue('x'.repeat(i))
    }
    await vi.advanceTimersByTimeAsync(280)
    await flushPromises()
    await nextTick()
    expect(m.preview).toHaveBeenCalledTimes(1)
    expect(m.preview.mock.calls[0][0]).toBe('x'.repeat(20))
    expect(w.find('.preview-err').exists()).toBe(false)
    expect(w.find('pre.preview').text()).toBe('渲染结果:LATEST')
  })
})

describe('FE-04 Notify 渠道弹窗守卫', () => {
  it('改脏后关闭/取消走确认；取消保留输入；确认后关闭', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    await buttonByText(w, '编辑').trigger('click')
    await nextTick()

    const nameInput = w.find('input[placeholder="例如：财务-数据同步群"]')
    await nameInput.setValue('改名未保存')

    await buttonByText(w, '关闭').trigger('click')
    await flushPromises()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(w.find('.overlay').exists()).toBe(true)
    expect((nameInput.element as HTMLInputElement).value).toBe('改名未保存')

    m.confirmDialog.mockResolvedValueOnce(true)
    await buttonByText(w, '取消').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
  })

  it('保存中禁用输入/关闭/遮罩；失败保持打开、错误 role=alert 且聚焦', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    await buttonByText(w, '新增渠道').trigger('click')
    await nextTick()
    await w.find('input[placeholder="例如：财务-数据同步群"]').setValue('新渠道')

    const d = deferred<unknown>()
    m.createChannel.mockReturnValueOnce(d.promise)
    await buttonByText(w, '保存').trigger('click')
    await nextTick()

    expect(m.createChannel).toHaveBeenCalledTimes(1)
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeDefined()
    expect(buttonByText(w, '关闭').attributes('disabled')).toBeDefined()
    expect(buttonByText(w, '取消').attributes('disabled')).toBeDefined()

    m.toast.mockClear()
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(m.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')
    expect(w.find('.overlay').exists()).toBe(true)

    d.reject(new Error('渠道保存失败：webhook 无效'))
    await flushPromises()
    await nextTick()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(true)
    const errEl = w.find('.form-err')
    expect(errEl.exists()).toBe(true)
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text()).toContain('渠道保存失败：webhook 无效')
    expect(document.activeElement).toBe(errEl.element)
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeUndefined()
  })
})
