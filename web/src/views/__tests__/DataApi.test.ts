// @vitest-environment happy-dom
/**
 * DataApi 视图行为回归（FE-04 / FE-09）。
 *
 * 覆盖审计要求的三个核心场景 + 弹窗守卫：
 * 1. 仅改输出列类型 colMeta → 草稿进入 dirty，beforeunload 与路由离开都会确认；
 * 2. SQL 检测在途时 save 被互斥锁拦截，busy 不被抢占，检测结束后恢复可保存；
 * 3. 保存进行中：切换接口 / 新建 / 检测 / 还原全部拦截，resetBuilder/loadIntoForm 不清 busy；
 * 4. 密钥编辑弹窗：改脏后遮罩 / 取消先确认，保存中不可关闭，失败错误 role=alert 留在弹窗内。
 *
 * api / feedback / vue-router 用可控替身；表单规则（dataApiModel、sqlmeta）与 useFormDialogGuard 用真实实现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { DataApiDef, DataApiKey, DataApiRun } from '../../api'

type Guard = () => unknown

const mocks = vi.hoisted(() => ({
  leaveGuards: [] as unknown[],
  replace: vi.fn(),
  route: { path: '/dataapi', query: {} as Record<string, unknown> },
  toast: vi.fn(),
  toastError: vi.fn(),
  confirm: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  test: vi.fn(),
  tryRun: vi.fn(),
  keys: vi.fn(),
  calls: vi.fn(),
  keyAudit: vi.fn(),
  keyUsage: vi.fn(),
  updateKey: vi.fn(),
  createKey: vi.fn(),
  removeKey: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRoute: () => mocks.route,
  useRouter: () => ({ replace: mocks.replace }),
  onBeforeRouteLeave: (fn: Guard) => {
    mocks.leaveGuards.push(fn)
  },
}))

vi.mock('../../lib/feedback', () => ({
  toast: mocks.toast,
  toastError: mocks.toastError,
  confirmDialog: mocks.confirm,
}))

vi.mock('../../api', () => ({
  api: {
    dataapi: {
      list: mocks.list,
      create: mocks.create,
      update: mocks.update,
      remove: mocks.remove,
      test: mocks.test,
      tryRun: mocks.tryRun,
      keys: mocks.keys,
      calls: mocks.calls,
      keyAudit: mocks.keyAudit,
      keyUsage: mocks.keyUsage,
      updateKey: mocks.updateKey,
      createKey: mocks.createKey,
      removeKey: mocks.removeKey,
    },
  },
  fmtNum: (n: number) => String(n),
  fmtTime: (v: string) => v,
}))

import DataApi from '../DataApi.vue'

const sheetStub = { mounted() {}, updated() {}, beforeUnmount() {} }

const SqlEditorStub = {
  name: 'SqlEditor',
  props: ['modelValue', 'label', 'rows', 'error'],
  emits: ['update:modelValue', 'run'],
  template: '<textarea class="sql-editor-stub" :value="modelValue" />',
}

function apiDef(over: Partial<DataApiDef> = {}): DataApiDef {
  return {
    id: 1,
    name: 'billing_by_area',
    title: '账单按地区',
    sql: 'select AREA, count(*) as cnt from SAPDATA.T group by AREA',
    params: [],
    columns: ['AREA', 'CNT'],
    conn_id: 1,
    method: 'GET',
    max_rows: 1000,
    timeout_secs: 20,
    cache_secs: 0,
    enabled: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...over,
  }
}

function keyDef(over: Partial<DataApiKey> = {}): DataApiKey {
  return {
    id: 11,
    name: '看板',
    prefix: 'abcd1234',
    apis: 'billing_by_area',
    per_minute: 60,
    qps: 0,
    quota_per_day: 0,
    used_today: 0,
    expires_at: null,
    enabled: true,
    created_at: '2026-01-01T00:00:00Z',
    last_used_at: null,
    ...over,
  }
}

let wrapper: VueWrapper | null = null

function mountDataApi(): VueWrapper {
  wrapper = mount(DataApi, {
    global: {
      stubs: { AppIcon: true, SqlEditor: SqlEditorStub },
      directives: { sheet: sheetStub },
    },
  })
  return wrapper
}

async function openFirst(w: VueWrapper): Promise<void> {
  await flushPromises()
  await nextTick()
  const row = w.find('.row-open')
  expect(row.exists()).toBe(true)
  await row.trigger('click')
  await flushPromises()
  await nextTick()
  expect((w.find('#dapi-name').element as HTMLInputElement).value).toBe('billing_by_area')
}

function leaveGuard(): () => Promise<boolean> {
  const fn = mocks.leaveGuards[0] as Guard | undefined
  if (!fn) throw new Error('onBeforeRouteLeave 未注册')
  return fn as () => Promise<boolean>
}

function vmOf(w: VueWrapper): Record<string, any> {
  return w.vm as unknown as Record<string, any>
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.leaveGuards.length = 0
  mocks.route.path = '/dataapi'
  mocks.route.query = {}
  mocks.replace.mockResolvedValue(undefined)
  mocks.confirm.mockResolvedValue(true)
  localStorage.clear()
  mocks.list.mockResolvedValue([apiDef(), apiDef({ id: 2, name: 'sales_by_dept', title: '部门销售', columns: ['DEPT', 'AMT'], sql: 'select DEPT, sum(AMT) as AMT from T group by DEPT' })])
  mocks.update.mockResolvedValue(apiDef())
  mocks.create.mockResolvedValue(apiDef({ id: 9 }))
  mocks.remove.mockResolvedValue(undefined)
  mocks.test.mockResolvedValue({ ok: true, ms: 5, rows: 1, truncated: false, columns: ['AREA', 'CNT'], data: [['east', '1']] })
  mocks.tryRun.mockResolvedValue({ ok: true, ms: 5, rows: 1, truncated: false, columns: ['AREA', 'CNT'], data: [['east', '1']] })
  mocks.keys.mockResolvedValue([keyDef()])
  mocks.calls.mockResolvedValue([])
  mocks.keyAudit.mockResolvedValue([])
  mocks.keyUsage.mockResolvedValue({ key_id: 11, quota_per_day: 0, days: [] })
  mocks.updateKey.mockResolvedValue(keyDef())
  mocks.createKey.mockResolvedValue({ ...keyDef(), id: 12, key: 'd2x_secret_once' })
  mocks.removeKey.mockResolvedValue(undefined)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  localStorage.clear()
})

describe('FE-09 草稿 dirty 包含 colMeta', () => {
  it('只改输出列类型（colMeta）就触发 beforeunload 与路由离开确认，取消后类型不丢', async () => {
    const w = mountDataApi()
    await openFirst(w)
    const leave = leaveGuard()

    // 基线：未修改时路由离开直接放行、beforeunload 不拦截
    await expect(leave()).resolves.toBe(true)
    expect(mocks.confirm).not.toHaveBeenCalled()
    let ev = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)

    // 打开第一列编辑弹层，把类型从「文本」改为「数字」
    await w.find('.colname-btn').trigger('click')
    await flushPromises()
    expect(w.find('.col-sheet').exists()).toBe(true)
    await w.find('.col-sheet input[type="radio"][value="number"]').setValue(true)

    // 弹层内改脏后点遮罩：先确认；取消后弹层仍在、所选类型不丢
    mocks.confirm.mockResolvedValueOnce(false)
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect((mocks.confirm.mock.calls[0]?.[0] as any).title).toBe('放弃未保存的修改？')
    expect(w.find('.col-sheet').exists()).toBe(true)
    expect((w.find('.col-sheet input[type="radio"][value="number"]').element as HTMLInputElement).checked).toBe(true)

    // 提交列类型修改：只改 colMeta，payload 里的接口名等字段没动
    await w.find('form.col-sheet').trigger('submit')
    await flushPromises()
    await nextTick()
    expect(w.find('.col-sheet').exists()).toBe(false)
    expect(w.find('.colchip .coltype').text()).toBe('数字')
    expect((w.find('#dapi-name').element as HTMLInputElement).value).toBe('billing_by_area')

    // 仅 colMeta 变化也应触发关闭标签页 / 刷新确认
    ev = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)

    // 路由离开也走确认；取消 → 阻止导航，确认 → 放行
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(leave()).resolves.toBe(false)
    expect((mocks.confirm.mock.calls.at(-1)?.[0] as any).title).toBe('放弃当前未保存的修改？')
    expect((mocks.confirm.mock.calls.at(-1)?.[0] as any).message).toContain('billing_by_area')
    mocks.confirm.mockResolvedValueOnce(true)
    await expect(leave()).resolves.toBe(true)
  })
})

describe('FE-09 请求互斥（单一 busy 字符串 → 令牌互斥）', () => {
  it('SQL 检测在途时保存被拦截：busy 保持 check，检测结束后才能保存', async () => {
    const w = mountDataApi()
    await openFirst(w)

    let releaseTest!: (v: DataApiRun) => void
    mocks.test.mockReturnValueOnce(new Promise<DataApiRun>((resolve) => { releaseTest = resolve }))

    const checkBtn = () =>
      w.findAll('.try-actions button').find((b) => /检测 SQL|检测中/.test(b.text()))!
    await checkBtn().trigger('click')
    await flushPromises()
    await nextTick()
    expect(checkBtn().text()).toContain('检测中')

    // 所有写按钮共享禁用条件
    const saveBtn = () => w.find('.builder-foot .btn-primary')
    expect(saveBtn().attributes('disabled')).toBeDefined()
    expect(w.find('.builder-foot .btn-danger').attributes('disabled')).toBeDefined()
    expect(w.find('.dapi-head-actions .btn-primary').attributes('disabled')).toBeDefined()
    for (const b of w.findAll('.row-open')) expect(b.attributes('disabled')).toBeDefined()

    // 直接调用保存入口也必须被互斥锁拦截：不调用 update/create，不把 busy 抢占成 save
    mocks.toast.mockClear()
    await vmOf(w).save()
    await flushPromises()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('SQL 正在检测'), 'info')
    expect(checkBtn().text()).toContain('检测中')
    expect(saveBtn().text()).toContain('保存接口')

    // 检测返回后 busy 正常释放，保存可用
    releaseTest({ ok: true, ms: 12, rows: 3, truncated: false, columns: ['AREA', 'CNT'], data: [['east', '2']] })
    await flushPromises()
    await nextTick()
    expect(checkBtn().text()).toContain('检测 SQL')
    expect(saveBtn().attributes('disabled')).toBeUndefined()
    mocks.update.mockResolvedValueOnce(apiDef())
    await saveBtn().trigger('click')
    await flushPromises()
    expect(mocks.update).toHaveBeenCalledTimes(1)
  })

  it('保存进行中：切换接口 / 新建 / 检测 / 还原全部拦截；resetBuilder/loadIntoForm 不清 busy；保存结束后恢复', async () => {
    const w = mountDataApi()
    await openFirst(w)
    const def2 = apiDef({
      id: 2,
      name: 'sales_by_dept',
      title: '部门销售',
      columns: ['DEPT', 'AMT'],
      sql: 'select DEPT, sum(AMT) as AMT from T group by DEPT',
    })

    let releaseSave!: (d: DataApiDef) => void
    mocks.update.mockReturnValueOnce(new Promise<DataApiDef>((resolve) => { releaseSave = resolve }))
    await w.find('.builder-foot .btn-primary').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.builder-foot .btn-primary').text()).toContain('保存中')

    // 共享禁用条件
    expect(w.find('.dapi-head-actions .btn-primary').attributes('disabled')).toBeDefined()
    for (const b of w.findAll('.row-open')) expect(b.attributes('disabled')).toBeDefined()
    expect(w.findAll('.try-actions button')[0]!.attributes('disabled')).toBeDefined()
    expect(w.find('.builder-foot .btn-ghost').attributes('disabled')).toBeDefined()

    // 切换接口：拦截并提示；当前表单仍是 billing_by_area
    mocks.toast.mockClear()
    await vmOf(w).open(def2)
    await flushPromises()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('接口正在保存'), 'info')
    expect(w.find('.builder-kicker .pill').text()).toContain('billing_by_area')
    expect((w.find('#dapi-name').element as HTMLInputElement).value).toBe('billing_by_area')

    // 新建接口：拦截
    mocks.toast.mockClear()
    await vmOf(w).startNew()
    await flushPromises()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('新建接口'), 'info')
    expect((w.find('#dapi-name').element as HTMLInputElement).value).toBe('billing_by_area')

    // 检测 SQL：拦截，不发 test
    mocks.toast.mockClear()
    await vmOf(w).checkSql()
    await flushPromises()
    expect(mocks.test).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('检测 SQL'), 'info')

    // 直接重置 / 装载也不能清 busy（过期请求与上下文重置不得释放别人的锁）
    vmOf(w).resetBuilder()
    await nextTick()
    expect(w.find('.builder-foot .btn-primary').text()).toContain('保存中')
    vmOf(w).loadIntoForm(apiDef())
    await nextTick()
    expect(w.find('.builder-foot .btn-primary').text()).toContain('保存中')

    // 保存请求返回：由持有令牌的这次请求释放 busy，按钮恢复
    releaseSave(apiDef())
    await flushPromises()
    await nextTick()
    expect(w.find('.builder-foot .btn-primary').text()).toContain('保存接口')
    expect(w.find('.dapi-head-actions .btn-primary').attributes('disabled')).toBeUndefined()
    // 保存期间尝试的切换 / 新建都被拦截，旧请求的 finally 不会把新状态清空
    expect(mocks.update).toHaveBeenCalledTimes(1)
  })
})

describe('FE-04 密钥编辑弹窗守卫', () => {
  it('改脏后遮罩/取消先确认且取消不丢值；保存中不可关闭，失败错误在弹窗内可见', async () => {
    const w = mountDataApi()
    await flushPromises()
    await w.find('#dapi-tab-keys').trigger('click')
    await flushPromises()
    await nextTick()

    const editBtn = w.findAll('.keytbl .ops button').find((b) => b.text() === '编辑')
    expect(editBtn).toBeTruthy()
    await editBtn!.trigger('click')
    await flushPromises()
    expect(w.find('.key-sheet').exists()).toBe(true)

    const nameInput = w.find('#dapi-key-edit-name')
    await nameInput.setValue('看板-改')

    // 点遮罩：先确认；取消后弹窗仍在、输入值不丢
    mocks.confirm.mockResolvedValueOnce(false)
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect((mocks.confirm.mock.calls[0]?.[0] as any).title).toBe('放弃未保存的修改？')
    expect(w.find('.key-sheet').exists()).toBe(true)
    expect((w.find('#dapi-key-edit-name').element as HTMLInputElement).value).toBe('看板-改')

    // 点取消：仍先确认；取消后仍在
    mocks.confirm.mockResolvedValueOnce(false)
    await w.find('.key-sheet .sheet-foot .btn').trigger('click')
    await flushPromises()
    expect(w.find('.key-sheet').exists()).toBe(true)
    expect((w.find('#dapi-key-edit-name').element as HTMLInputElement).value).toBe('看板-改')

    // 保存（挂起 promise，等价 500ms 延迟）：保存中关闭 / 取消 / 输入全部禁用
    let rejectSave!: (e: Error) => void
    mocks.updateKey.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSave = reject }))
    mocks.toast.mockClear()
    mocks.confirm.mockClear()
    // 保存按钮是 type=submit，在表单上触发提交（等价浏览器点击「保存」）
    await w.find('form.key-sheet').trigger('submit')
    await flushPromises()
    await nextTick()
    expect(w.find('.key-sheet .sheet-foot .btn-primary').text()).toContain('保存中')
    expect(w.find('.key-sheet .sheet-foot .btn').attributes('disabled')).toBeDefined()
    expect(w.find('.key-sheet .sheet-head .btn-icon').attributes('disabled')).toBeDefined()
    const fs = w.find('.key-sheet fieldset')
    expect(fs.attributes('disabled')).toBeDefined()
    // 输入框位于 disabled fieldset 内（浏览器会一并禁用，happy-dom 不实现 :disabled 继承，这里核对包含关系）
    expect((w.find('#dapi-key-edit-name').element as HTMLInputElement).closest('fieldset')).toBe(fs.element)

    // 遮罩 / 取消在保存中走统一守卫：弹窗不关、不弹放弃确认
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(w.find('.key-sheet').exists()).toBe(true)
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('正在保存'), 'info')
    await w.find('.key-sheet .sheet-foot .btn').trigger('click')
    await flushPromises()
    expect(w.find('.key-sheet').exists()).toBe(true)

    // 失败：弹窗保持打开，role=alert 的错误在弹窗内可见
    rejectSave(new Error('后端拒绝-测试'))
    await flushPromises()
    await nextTick()
    const alert = w.find('.key-sheet [role="alert"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('保存密钥失败')
    expect(alert.text()).toContain('后端拒绝-测试')

    // 失败后弹窗仍可取消（确认放弃本次修改）
    mocks.confirm.mockResolvedValueOnce(true)
    await w.find('.key-sheet .sheet-foot .btn').trigger('click')
    await flushPromises()
    expect(w.find('.key-sheet').exists()).toBe(false)
  })
})
