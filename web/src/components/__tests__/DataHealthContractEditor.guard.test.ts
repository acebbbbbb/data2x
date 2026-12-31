// @vitest-environment happy-dom
/**
 * CR-006 / FE-04 回归：契约编辑器接入 useFormDialogGuard + useFormSnapshot。
 * - 初始加载（异步连接/schema/表列表）不污染基线，clean 关闭不弹确认；
 * - 改脏后 Esc / 遮罩 / 取消都弹“放弃未保存的修改？”，选择继续编辑保留输入值；
 * - 保存中关闭/取消禁用、输入被 fieldset 禁用，Esc/遮罩不可关闭；
 * - 保存失败保持打开、错误 role="alert" 可见；保存成功重置基线后关闭不弹确认。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { Connection, HealthContract } from '../../api'
import { vSheet } from '../../lib/sheetDirective'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  schemas: vi.fn(),
  tables: vi.fn(),
  columns: vi.fn(),
  createContract: vi.fn(),
  updateContract: vi.fn(),
  confirmDialog: vi.fn(),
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
    datahealth: {
      createContract: mocks.createContract,
      updateContract: mocks.updateContract,
    },
  },
}))

vi.mock('../../lib/feedback', () => ({
  confirmDialog: mocks.confirmDialog,
  toast: mocks.toast,
  toastError: mocks.toastError,
}))

import DataHealthContractEditor from '../DataHealthContractEditor.vue'

function conn(id: number, name: string, kind: Connection['kind']): Connection {
  return { id, name, kind, host: 'h', port: 1, database: 'db', username: 'u', created_at: '' }
}

const CONNS: Connection[] = [conn(1, 'HANA 主库', 'hana'), conn(9, 'Doris 仓库', 'doris')]

const EXISTING: HealthContract = {
  id: 5,
  kind: 'table',
  conn_id: 1,
  schema: 'SAPDATA',
  tbl: 'MARA',
  date_col: '',
  key_cols: '',
  max_lag_secs: 3600,
  row_delta_pct: 30,
  src_conn_id: 0,
  src_schema: '',
  src_tbl: '',
  enabled: true,
  note: '',
} as HealthContract

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let wrapper: VueWrapper | null = null

async function mountEditor(contract: HealthContract) {
  wrapper = mount(DataHealthContractEditor, {
    props: { contract },
    global: {
      directives: { sheet: vSheet },
      stubs: { AppIcon: true },
    },
    attachTo: document.body,
  })
  await flushPromises()
  await nextTick()
  return wrapper
}

function pressEscape() {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.list.mockResolvedValue(CONNS)
  mocks.schemas.mockResolvedValue(['SAPDATA'])
  mocks.tables.mockResolvedValue({ total: 1, items: [{ schema: 'SAPDATA', name: 'MARA', kind: 'TABLE', rows: 10 }] })
  mocks.confirmDialog.mockResolvedValue(false)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('CR-006 DataHealthContractEditor 未保存离开守卫', () => {
  it('初始加载不算 dirty；改脏后 Esc / 遮罩 / 取消均弹确认，继续编辑保留输入值，确认放弃才关闭', async () => {
    const w = await mountEditor({} as HealthContract)
    expect(mocks.list).toHaveBeenCalled()

    // 异步加载连接/schema/表完成，不等于用户修改：clean 关闭直接 emit close，不弹确认
    await w.find('.dhc-foot .btn').trigger('click')
    await flushPromises()
    expect(mocks.confirmDialog).not.toHaveBeenCalled()
    expect(w.emitted('close')?.length).toBe(1)

    // 改脏
    await w.find('#dhc-date').setValue('ERDAT')
    const value = () => (w.find('#dhc-date').element as HTMLInputElement).value

    // 取消 → 弹确认；继续编辑 → 保留输入值、不关闭
    await w.find('.dhc-foot .btn').trigger('click')
    await flushPromises()
    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(mocks.confirmDialog.mock.calls[0][0]).toMatchObject({
      title: '放弃未保存的修改？',
      confirmText: '放弃修改',
      cancelText: '继续编辑',
    })
    expect(w.emitted('close')?.length).toBe(1)
    expect(value()).toBe('ERDAT')

    // 点遮罩 → 弹确认；继续编辑 → 保留值
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(mocks.confirmDialog).toHaveBeenCalledTimes(2)
    expect(w.emitted('close')?.length).toBe(1)
    expect(value()).toBe('ERDAT')

    // Esc → 走 v-sheet="requestClose" 同一守卫；继续编辑 → 保留值
    pressEscape()
    await flushPromises()
    expect(mocks.confirmDialog).toHaveBeenCalledTimes(3)
    expect(w.emitted('close')?.length).toBe(1)
    expect(value()).toBe('ERDAT')

    // 关闭按钮 + 确认放弃 → 才 emit close
    mocks.confirmDialog.mockResolvedValueOnce(true)
    await w.find('.dhc-close').trigger('click')
    await flushPromises()
    expect(mocks.confirmDialog).toHaveBeenCalledTimes(4)
    expect(w.emitted('close')?.length).toBe(2)
  })

  it('保存中禁用关闭/取消/输入，Esc 与遮罩不可关闭；保存失败保持打开且 role=alert 可见；保存成功重置基线', async () => {
    const w = await mountEditor(EXISTING)
    await w.find('#dhc-date').setValue('ERDAT')
    expect(w.find('.dhc-fieldset').attributes('disabled')).toBeUndefined()

    const gate = deferred<HealthContract>()
    mocks.updateContract.mockReturnValueOnce(gate.promise)
    await w.find('#dhc-form').trigger('submit')
    await flushPromises()
    expect(mocks.updateContract).toHaveBeenCalledTimes(1)

    // 保存中：关闭/取消禁用，表单控件由 fieldset disabled 统一禁用
    expect(w.find('.dhc-close').attributes('disabled')).toBeDefined()
    expect(w.find('.dhc-foot .btn').attributes('disabled')).toBeDefined()
    expect(w.find('.dhc-fieldset').attributes('disabled')).toBeDefined()

    // Esc：被守卫 busy 拦截，不弹确认、不关闭
    pressEscape()
    await flushPromises()
    expect(mocks.confirmDialog).not.toHaveBeenCalled()
    expect(w.emitted('close')).toBeUndefined()
    expect(mocks.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')

    // 遮罩点击：同样被 busy 拦截
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(w.emitted('close')).toBeUndefined()
    expect(mocks.confirmDialog).not.toHaveBeenCalled()

    // 保存失败：保持打开、错误 role="alert" 可见、关闭恢复可用、仍保留未保存内容
    gate.reject(new Error('db down'))
    await flushPromises()
    await nextTick()
    const alert = w.find('.dhc-alert')
    expect(alert.exists()).toBe(true)
    expect(alert.attributes('role')).toBe('alert')
    expect(alert.text()).toContain('保存失败：db down')
    expect(w.emitted('close')).toBeUndefined()
    expect(w.find('.dhc-close').attributes('disabled')).toBeUndefined()
    expect(w.find('.dhc-foot .btn').attributes('disabled')).toBeUndefined()
    expect(w.find('.dhc-fieldset').attributes('disabled')).toBeUndefined()
    expect((w.find('#dhc-date').element as HTMLInputElement).value).toBe('ERDAT')

    // 重试保存成功：重置脏基线；随后取消直接关闭，不再弹确认
    mocks.updateContract.mockResolvedValueOnce({ ...EXISTING })
    await w.find('#dhc-form').trigger('submit')
    await flushPromises()
    expect(w.emitted('saved')?.length).toBe(1)
    mocks.confirmDialog.mockClear()
    await w.find('.dhc-foot .btn').trigger('click')
    await flushPromises()
    expect(mocks.confirmDialog).not.toHaveBeenCalled()
    expect(w.emitted('close')?.length).toBe(1)
  })
})
