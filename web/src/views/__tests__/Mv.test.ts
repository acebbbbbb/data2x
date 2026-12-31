// @vitest-environment happy-dom
/**
 * Mv.vue（FE-13 / FE-15 / FE-20）组件测试：
 * - 四态：加载中/失败不显示「没有物化视图」，失败有原因+重试；KPI 无数据时显示 —；
 *   有旧数据时保留并标注「上次成功加载」；
 * - 刷新历史乱序：seq + (histName, db, histHours) 快照，旧响应不覆盖/不提前清 loading；
 * - 行级 busy：Set 键控、同一 MV 互斥、入口拦截、finally 按 key 清理；
 * - 非预设调度：行内 select 与设置弹窗都渲染「当前：每 N 分钟」option，保存 payload 一致。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { vSheet } from '../../lib/sheetDirective'
import { resetModalStack } from '../../components/jobs/modalStack'

const m = vi.hoisted(() => ({
  list: vi.fn(),
  tasks: vi.fn(),
  refresh: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  schedule: vi.fn(),
  settings: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../api', () => ({
  api: {
    mv: {
      list: m.list,
      tasks: m.tasks,
      refresh: m.refresh,
      pause: m.pause,
      resume: m.resume,
      schedule: m.schedule,
      settings: m.settings,
    },
  },
}))

vi.mock('../../lib/feedback', () => ({
  confirmDialog: m.confirmDialog,
  toast: m.toast,
  toastError: m.toastError,
}))

import Mv from '../Mv.vue'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mv(over: Record<string, unknown> = {}) {
  return {
    name: 'mv_a',
    schedule: 'EVERY 1 HOUR',
    job_status: 'RUNNING',
    refresh_state: 'SUCCESS',
    state: 'NORMAL',
    in_sync: true,
    rows: 1000,
    last_start: '2026-12-31T10:00:00',
    last_duration_ms: 5000,
    refresh_method: 'AUTO',
    partition_type: 'FOLLOW_BASE_TABLE',
    refresh_info: '',
    workload_group: '',
    enable_nondeterministic_function: false,
    use_for_rewrite: true,
    refresh_partition_num: 1,
    grace_period: 0,
    ...over,
  }
}

function task(part: string) {
  return {
    task_id: part,
    start_time: '2026-12-31T10:00:00',
    create_time: '2026-12-31T10:00:00',
    status: 'SUCCESS',
    refresh_mode: 'PARTIAL',
    duration_ms: 1000,
    need_partitions: `["${part}"]`,
    error: '',
  }
}

let wrapper: VueWrapper | null = null
function mountView() {
  wrapper = mount(Mv, {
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
  m.list.mockResolvedValue({
    views: [mv(), mv({ name: 'mv_b', schedule: 'EVERY 45 MINUTE', job_status: 'PAUSED' })],
    at: '2026-12-31T10:00:00',
  })
  m.tasks.mockResolvedValue({ items: [] })
  m.refresh.mockResolvedValue({ ok: true })
  m.pause.mockResolvedValue({ ok: true })
  m.resume.mockResolvedValue({ ok: true })
  m.schedule.mockResolvedValue({ ok: true, every: 'EVERY 45 MINUTE' })
  m.settings.mockResolvedValue({ ok: true, applied: ['schedule'] })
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

describe('FE-15 Mv 四态与 KPI', () => {
  it('加载中/首载失败显示 — 与原因+重试，不与「没有物化视图」同屏；重试成功后恢复', async () => {
    const d = deferred<unknown>()
    m.list.mockReturnValueOnce(d.promise)
    const w = mountView()
    await nextTick()
    expect(w.text()).toContain('正在加载物化视图')
    expect(w.text()).not.toContain('没有物化视图')
    expect(w.findAll('.kpi .v').map((x) => x.text().trim())).toEqual(['—', '—', '—', '—', '—'])

    // 首载失败
    d.reject(new Error('HTTP 500：Doris 元数据服务不可用'))
    await flushPromises()
    await nextTick()
    expect(w.text()).not.toContain('没有物化视图')
    expect(w.text()).toContain('物化视图列表读取失败')
    expect(w.text()).toContain('HTTP 500：Doris 元数据服务不可用')
    expect(w.findAll('.kpi .v').map((x) => x.text().trim())).toEqual(['—', '—', '—', '—', '—'])
    const retry = w.findAll('button').find((b) => b.text().trim() === '重试')!
    expect(retry).toBeTruthy()

    m.list.mockResolvedValueOnce({ views: [mv()], at: '2026-12-31T10:00:00' })
    await retry.trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('mv_a')
    expect(w.findAll('.kpi .v')[0].text().trim()).toBe('1')
  })

  it('首载成功但为空：KPI 显示 0 并显示真空态', async () => {
    m.list.mockResolvedValueOnce({ views: [], at: '' })
    const w = mountView()
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('没有物化视图，或当前库名不对')
    expect(w.findAll('.kpi .v').map((x) => x.text().trim())).toEqual(['0', '0', '0', '0', '0'])
  })

  it('有旧数据时刷新失败：保留表格并标注「上次成功加载」+ 重试，不显示空态', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('mv_a')

    m.list.mockRejectedValueOnce(new Error('刷新失败：Doris 连接超时'))
    await buttonByText(w, '刷新列表').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('mv_a')
    expect(w.text()).toContain('以下为上次成功加载的数据')
    expect(w.text()).not.toContain('没有物化视图')
    expect(w.findAll('button').some((b) => b.text().trim() === '重试')).toBe(true)
    // 旧数据仍支撑 KPI（不被当成 0）
    expect(w.findAll('.kpi .v')[0].text().trim()).toBe('2')
  })
})

describe('FE-13 Mv 刷新历史乱序', () => {
  it('切换时间范围时旧请求先返回：不写旧数据，也不提前清 loading', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    const dOld = deferred<unknown>()
    const dNew = deferred<unknown>()
    m.tasks.mockReturnValueOnce(dOld.promise).mockReturnValueOnce(dNew.promise)

    const rowA = w.findAll('tbody tr')[0]
    await rowA.findAll('button').find((b) => b.text().trim() === '历史')!.trigger('click')
    await nextTick()
    expect(m.tasks).toHaveBeenCalledWith('mv_a', 'SAPDATA', 168, 100)

    const sel = w.find('select[aria-label="历史时间范围"]')
    await sel.setValue('24')
    await nextTick()
    expect(m.tasks).toHaveBeenCalledTimes(2)
    expect(m.tasks.mock.calls[1]).toEqual(['mv_a', 'SAPDATA', 24, 100])

    // 旧请求（168h）先返回：必须被丢弃，且 loading 仍保持（新请求在途）
    dOld.resolve({ items: [task('PART_OLD')] })
    await flushPromises()
    await nextTick()
    const sheet = w.find('.mv-history-sheet')
    expect(sheet.text()).not.toContain('PART_OLD')
    expect(sheet.text()).toContain('读取中')

    // 新请求（24h）返回：写入并结束 loading
    dNew.resolve({ items: [task('PART_NEW')] })
    await flushPromises()
    await nextTick()
    expect(sheet.text()).toContain('PART_NEW')
    expect(sheet.text()).not.toContain('PART_OLD')
    expect(sheet.text()).not.toContain('读取中')
  })
})

describe('FE-13 Mv 行级 busy 互斥', () => {
  it('同一 MV 动作互斥且入口拦截；其它 MV 不受影响；finally 只清自己的 key', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    const rows = w.findAll('tbody tr')
    const rowA = rows[0]
    const rowB = rows[1]
    const refreshA = rowA.findAll('button').find((b) => b.text().trim() === '刷新')!
    const pauseA = rowA.findAll('button').find((b) => b.text().trim() === '暂停')!
    const refreshB = rowB.findAll('button').find((b) => b.text().trim() === '刷新')!

    const dA = deferred<unknown>()
    const dB = deferred<unknown>()
    m.refresh.mockReturnValueOnce(dA.promise).mockReturnValueOnce(dB.promise)

    await refreshA.trigger('click')
    await nextTick()
    expect(refreshA.attributes('disabled')).toBeDefined()
    expect(refreshA.text().trim()).toBe('提交中')
    // 同行暂停被禁用，入口也拦截（不并发提交）
    expect(pauseA.attributes('disabled')).toBeDefined()
    await pauseA.trigger('click')
    await flushPromises()
    expect(m.pause).not.toHaveBeenCalled()
    // 同一行调度下拉禁用
    expect(rowA.find('select[aria-label="mv_a 的调度频率"]').attributes('disabled')).toBeDefined()
    // 其它 MV 不受影响
    expect(refreshB.attributes('disabled')).toBeUndefined()

    await refreshB.trigger('click')
    await nextTick()
    expect(refreshB.attributes('disabled')).toBeDefined()

    // A 完成：只清 A 的 key，B 仍在途
    dA.resolve({ ok: true })
    await flushPromises()
    await nextTick()
    expect(refreshA.attributes('disabled')).toBeUndefined()
    expect(refreshA.text().trim()).toBe('刷新')
    expect(refreshB.attributes('disabled')).toBeDefined()

    // B 完成：按 key 清理后恢复
    dB.resolve({ ok: true })
    await flushPromises()
    await nextTick()
    expect(refreshB.attributes('disabled')).toBeUndefined()
    expect(refreshB.text().trim()).toBe('刷新')
  })
})

describe('FE-20 Mv 非预设调度频率', () => {
  it('行内 select 与设置弹窗均渲染「当前：每 45 分钟」option；行内保存与设置保存 payload 一致', async () => {
    m.list.mockResolvedValue({ views: [mv({ name: 'mv_custom', schedule: 'EVERY 45 MINUTE' })], at: '' })
    const w = mountView()
    await flushPromises()
    await nextTick()

    let row = w.findAll('tbody tr')[0]
    const sel = row.find('select[aria-label="mv_custom 的调度频率"]')
    expect(sel.findAll('option').some((o) => o.attributes('value') === '45' && o.text().includes('当前：每 45 分钟'))).toBe(true)
    expect((sel.element as HTMLSelectElement).value).toBe('45')

    // 行内修改（保持 45）→ payload 为 45
    await sel.setValue('45')
    await flushPromises()
    await nextTick()
    expect(m.schedule).toHaveBeenCalledWith('mv_custom', 45, 'SAPDATA')

    // 打开设置弹窗：动态 option 与提示存在，选中值为 45
    row = w.findAll('tbody tr')[0]
    await row.findAll('button').find((b) => b.text().trim() === '设置')!.trigger('click')
    await nextTick()
    const dialog = w.find('.mv-settings-sheet')
    expect(dialog.exists()).toBe(true)
    const setSel = dialog.find('select[aria-label="调度频率"]')
    expect(setSel.findAll('option').some((o) => o.attributes('value') === '45' && o.text().includes('当前：每 45 分钟'))).toBe(true)
    expect((setSel.element as HTMLSelectElement).value).toBe('45')
    expect(dialog.find('.custom-hint').exists()).toBe(true)

    const dSave = deferred<unknown>()
    m.settings.mockReturnValueOnce(dSave.promise)
    await dialog.trigger('submit')
    await nextTick()
    expect(m.settings).toHaveBeenCalledTimes(1)
    expect(m.settings.mock.calls[0][0]).toBe('mv_custom')
    expect(m.settings.mock.calls[0][1]).toBe('SAPDATA')
    expect(m.settings.mock.calls[0][2]).toMatchObject({ every_minutes: 45 })

    dSave.resolve({ ok: true, applied: ['schedule'] })
    await flushPromises()
    await nextTick()
    expect(w.find('.mv-settings-sheet').exists()).toBe(false)
  })
})

describe('FE-04 Mv 设置弹窗守卫', () => {
  it('改脏后 Esc/关闭走确认，继续编辑保留值；确认放弃后关闭', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()

    await w.findAll('tbody tr')[0].findAll('button').find((b) => b.text().trim() === '设置')!.trigger('click')
    await nextTick()
    const dialog = w.find('.mv-settings-sheet')
    expect(dialog.exists()).toBe(true)
    const sel = dialog.find('select[aria-label="调度频率"]')
    await sel.setValue('30')

    // Esc 走 v-sheet="requestCloseSettings"
    m.confirmDialog.mockResolvedValueOnce(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(m.confirmDialog.mock.calls[0][0].title).toBe('放弃未保存的修改？')
    expect(m.confirmDialog.mock.calls[0][0].message).toContain('物化视图设置（mv_a）')
    expect(w.find('.mv-settings-sheet').exists()).toBe(true)
    expect((sel.element as HTMLSelectElement).value).toBe('30')

    // 头部关闭按钮同样走守卫
    m.confirmDialog.mockResolvedValueOnce(false)
    await w.find('.mv-settings-head').findAll('button').find((b) => b.text().trim() === '关闭')!.trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(2)
    expect(w.find('.mv-settings-sheet').exists()).toBe(true)
    expect((sel.element as HTMLSelectElement).value).toBe('30')

    // 确认放弃才关闭
    m.confirmDialog.mockResolvedValueOnce(true)
    await w.findAll('.set-foot button').find((b) => b.text().trim() === '取消')!.trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(3)
    expect(w.find('.mv-settings-sheet').exists()).toBe(false)
  })

  it('保存中禁用关闭/取消/输入且遮罩不可关；失败保持打开、错误 role=alert 并聚焦；成功后重置基线', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    const openSettings = async () => {
      await w.findAll('tbody tr')[0].findAll('button').find((b) => b.text().trim() === '设置')!.trigger('click')
      await nextTick()
    }
    const btnByText = (scope: string, text: string) => {
      const b = w.find(scope).findAll('button').find((x) => x.text().trim() === text)
      if (!b) throw new Error(`未找到按钮：${text}`)
      return b
    }
    await openSettings()
    await w.find('.mv-settings-sheet select[aria-label="调度频率"]').setValue('30')

    const d = deferred<unknown>()
    m.settings.mockReturnValueOnce(d.promise)
    await w.find('.mv-settings-sheet').trigger('submit')
    await nextTick()
    expect(m.settings).toHaveBeenCalledTimes(1)
    expect(m.settings.mock.calls[0][2]).toMatchObject({ every_minutes: 30 })
    expect(btnByText('.mv-settings-head', '关闭').attributes('disabled')).toBeDefined()
    expect(btnByText('.set-foot', '取消').attributes('disabled')).toBeDefined()
    expect(w.find('.mv-settings-sheet select[aria-label="调度频率"]').attributes('disabled')).toBeDefined()

    m.toast.mockClear()
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(m.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')
    expect(w.find('.mv-settings-sheet').exists()).toBe(true)

    d.reject(new Error('保存设置失败：Doris 拒绝'))
    await flushPromises()
    await nextTick()
    await nextTick()
    const errEl = w.find('.set-err')
    expect(errEl.exists()).toBe(true)
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text()).toContain('保存设置失败：Doris 拒绝')
    expect(document.activeElement).toBe(errEl.element)
    expect(w.find('.mv-settings-sheet').exists()).toBe(true)
    expect(w.find('.mv-settings-sheet select[aria-label="调度频率"]').attributes('disabled')).toBeUndefined()

    // 保存成功：关闭并重置基线
    m.settings.mockResolvedValueOnce({ ok: true, applied: ['schedule'] })
    await w.find('.mv-settings-sheet').trigger('submit')
    await flushPromises()
    await nextTick()
    expect(w.find('.mv-settings-sheet').exists()).toBe(false)

    // 重新打开后直接取消：不弹确认（基线已重置）
    m.confirmDialog.mockClear()
    await openSettings()
    await btnByText('.set-foot', '取消').trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).not.toHaveBeenCalled()
    expect(w.find('.mv-settings-sheet').exists()).toBe(false)
  })
})
