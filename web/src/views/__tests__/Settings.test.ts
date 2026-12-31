// @vitest-environment happy-dom
/**
 * Settings 视图行为回归（FE-04 / FE-10）。
 *
 * 覆盖：
 * 1. 权限改脏后切 Tab 仍保留脏横幅；beforeunload 与 onBeforeRouteLeave 都会确认，取消留页；
 * 2. 规则弹窗：改脏后遮罩 / 取消先确认且不丢值，规则 dirty 也会触发页面离开确认；
 *    保存中不可关闭、输入禁用，失败错误 role=alert 在弹窗内可见；
 * 3. 重载用户列表导致选中用户消失：脏时必须确认，取消保留用户与草稿，确认才清空；
 * 4. 权限保存中：用户切换 / 编辑区禁用、路由离开直接拦截；成功后以提交时指纹为基线清除 dirty。
 *
 * api / feedback / vue-router / auth 用可控替身；useFormDialogGuard、settingsGuards、shouldGuardBeforeUnload 用真实实现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { AlertRule, AppUser, Connection, PermSet } from '../../api'

type Guard = () => unknown

const mocks = vi.hoisted(() => ({
  leaveGuards: [] as unknown[],
  toast: vi.fn(),
  toastError: vi.fn(),
  confirm: vi.fn(),
  connsList: vi.fn(),
  connsSchemas: vi.fn(),
  connsTables: vi.fn(),
  connsColumns: vi.fn(),
  usersList: vi.fn(),
  permsGet: vi.fn(),
  permsPut: vi.fn(),
  permsMe: vi.fn(),
  rules: vi.fn(),
  createRule: vi.fn(),
  updateRule: vi.fn(),
  removeRule: vi.fn(),
  backups: vi.fn(),
  backup: vi.fn(),
  removeBackup: vi.fn(),
  downloadUrl: vi.fn(),
}))

vi.mock('vue-router', () => ({
  onBeforeRouteLeave: (fn: Guard) => {
    mocks.leaveGuards.push(fn)
  },
}))

vi.mock('../../lib/feedback', () => ({
  toast: mocks.toast,
  toastError: mocks.toastError,
  confirmDialog: mocks.confirm,
}))

vi.mock('../../lib/auth', () => ({
  session: { value: { user: { id: 1, username: 'admin', role: 'admin' }, mode: 'on', checked: true } },
}))

vi.mock('../../api', () => ({
  api: {
    conns: {
      list: mocks.connsList,
      schemas: mocks.connsSchemas,
      tables: mocks.connsTables,
      columns: mocks.connsColumns,
    },
    users: { list: mocks.usersList },
    perms: { get: mocks.permsGet, put: mocks.permsPut, me: mocks.permsMe },
    stats: {
      rules: mocks.rules,
      createRule: mocks.createRule,
      updateRule: mocks.updateRule,
      removeRule: mocks.removeRule,
    },
    system: {
      backups: mocks.backups,
      backup: mocks.backup,
      removeBackup: mocks.removeBackup,
      downloadUrl: mocks.downloadUrl,
    },
  },
}))

import Settings from '../Settings.vue'

const sheetStub = { mounted() {}, updated() {}, beforeUnmount() {} }

const conn: Connection = {
  id: 1,
  name: 'HANA 主库',
  kind: 'hana',
  host: 'hana.local',
  port: 30015,
  database: 'SAP',
  username: 'readonly',
  created_at: '2026-01-01T00:00:00Z',
}

const USERS: AppUser[] = [
  { id: 2, username: 'alice', role: 'editor', enabled: true },
  { id: 1, username: 'admin', role: 'admin', enabled: true },
]

const RULES: AlertRule[] = [
  {
    id: 5,
    name: '进程内存过高',
    metric: 'proc.rss_mb',
    label: '进程内存（MB）',
    op: 'gt',
    threshold: 800,
    for_secs: 300,
    cooldown: 900,
    channels: '',
    message: '',
    enabled: true,
  },
]

let wrapper: VueWrapper | null = null

function mountSettings(): VueWrapper {
  wrapper = mount(Settings, {
    global: {
      stubs: { AppIcon: true },
      directives: { sheet: sheetStub },
    },
  })
  return wrapper
}

function leaveGuard(): () => Promise<boolean> {
  const fn = mocks.leaveGuards[0] as Guard | undefined
  if (!fn) throw new Error('onBeforeRouteLeave 未注册')
  return fn as () => Promise<boolean>
}

async function gotoPerms(w: VueWrapper, userId = 2): Promise<void> {
  await w.find('#settings-tab-perms').trigger('click')
  await flushPromises()
  await nextTick()
  await w.find('select.user-pick').setValue(String(userId))
  await flushPromises()
  await nextTick()
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.leaveGuards.length = 0
  mocks.confirm.mockResolvedValue(true)
  mocks.connsList.mockResolvedValue([conn])
  mocks.connsSchemas.mockResolvedValue(['S'])
  mocks.connsTables.mockResolvedValue({ items: [{ tbl: 'T' }] })
  mocks.connsColumns.mockResolvedValue([])
  mocks.usersList.mockResolvedValue(USERS)
  // 每次返回全新对象：组件把响应数组变成响应式后可能就地修改 grant.action，
  // 共享同一份 fixture 会污染后续用例（grant.action 被改成 write 后再改 write 就不脏了）。
  mocks.permsGet.mockImplementation(async (): Promise<PermSet> => ({
    user_id: 2,
    tables: [{ conn_id: 1, schema: 'S', tbl: 'T', action: 'read' }],
    masks: [],
  }))
  mocks.permsPut.mockResolvedValue({ ok: true, user_id: 2, tables: 1, masks: 0 })
  mocks.permsMe.mockResolvedValue({ role: 'admin', all: true, tables: [], masks: [] })
  mocks.rules.mockResolvedValue([])
  mocks.createRule.mockResolvedValue(RULES[0])
  mocks.updateRule.mockResolvedValue(RULES[0])
  mocks.removeRule.mockResolvedValue(undefined)
  mocks.backups.mockResolvedValue([])
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('FE-10 权限 dirty 离开保护', () => {
  it('权限改脏后：切换 Tab 保留脏横幅；beforeunload 与路由离开都要确认，取消留页、确认放行', async () => {
    const w = mountSettings()
    await flushPromises()
    await gotoPerms(w)

    // 基线：未修改时直接放行、beforeunload 不拦截
    const leave = leaveGuard()
    await expect(leave()).resolves.toBe(true)
    expect(mocks.confirm).not.toHaveBeenCalled()
    let ev = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)

    // 修改一条表授权的动作（read → write）→ dirty
    expect(w.findAll('.inner-tbl select[aria-label="授权动作"]').length).toBe(1)
    await w.find('.inner-tbl select[aria-label="授权动作"]').setValue('write')
    await nextTick()
    expect(w.find('.settings-dirty').exists()).toBe(true)
    expect(w.find('.settings-dirty').text()).toContain('用户权限有未保存的修改')

    // 切到告警规则 Tab：分区内的 perms 状态被 v-show 隐藏，但页级脏横幅仍在
    await w.find('#settings-tab-rules').trigger('click')
    await nextTick()
    expect(w.find('.settings-dirty').exists()).toBe(true)
    expect(w.find('.settings-dirty button').text()).toContain('回到权限')

    // F5 / 关标签页：beforeunload 被拦截
    ev = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)

    // 路由离开：取消 → 返回 false 留在本页；确认 → 返回 true 放行
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(leave()).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: '离开设置页？', message: expect.stringContaining('权限') }),
    )
    mocks.confirm.mockResolvedValueOnce(true)
    await expect(leave()).resolves.toBe(true)
  })
})

describe('FE-04 告警规则弹窗守卫', () => {
  it('改脏后遮罩/取消先确认且不丢值；规则 dirty 也触发页面离开确认；保存中不可关闭，失败错误在弹窗内可见', async () => {
    const w = mountSettings()
    await flushPromises()
    const leave = leaveGuard()

    const openBtn = w.findAll('button').find((b) => b.text() === '新建规则')
    expect(openBtn).toBeTruthy()
    await openBtn!.trigger('click')
    await nextTick()
    expect(w.find('.overlay .sheet').exists()).toBe(true)

    // 改脏（规则名）
    await w.find('.overlay .sheet input').setValue('内存告警-测试')

    // 点遮罩：先确认；取消后弹窗仍在、值不丢
    mocks.confirm.mockClear()
    mocks.confirm.mockResolvedValueOnce(false)
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: '放弃未保存的修改？' }))
    expect(w.find('.overlay .sheet').exists()).toBe(true)
    expect((w.find('.overlay .sheet input').element as HTMLInputElement).value).toBe('内存告警-测试')

    // 规则 dirty 也进入页面级离开判定（合并 permDirty + ruleDirty）
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(leave()).resolves.toBe(false)
    expect((mocks.confirm.mock.calls.at(-1)?.[0] as any).title).toBe('离开设置页？')
    expect((mocks.confirm.mock.calls.at(-1)?.[0] as any).message).toContain('告警规则')

    // 点取消：仍先确认；取消后保留
    mocks.confirm.mockResolvedValueOnce(false)
    await w.find('.overlay .sheet-foot .btn').trigger('click')
    await flushPromises()
    expect(w.find('.overlay .sheet').exists()).toBe(true)

    // 保存（挂起 promise，等价 500ms 延迟）：保存中关闭 / 取消 / 输入全部禁用
    let rejectSave!: (e: Error) => void
    mocks.createRule.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSave = reject }))
    mocks.toast.mockClear()
    mocks.confirm.mockClear()
    await w.find('.overlay .sheet-foot .btn-primary').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay .sheet-foot .btn-primary').text()).toContain('保存中')
    expect(w.find('.overlay .sheet-foot .btn').attributes('disabled')).toBeDefined()
    const fs = w.find('.overlay fieldset')
    expect(fs.attributes('disabled')).toBeDefined()
    expect((w.find('.overlay .sheet input').element as HTMLInputElement).closest('fieldset')).toBe(fs.element)

    // 保存中遮罩 / 取消不能关闭，不弹放弃确认
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(w.find('.overlay .sheet').exists()).toBe(true)
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('正在保存'), 'info')
    await w.find('.overlay .sheet-foot .btn').trigger('click')
    await flushPromises()
    expect(w.find('.overlay .sheet').exists()).toBe(true)

    // 失败：弹窗保持打开，role=alert 错误在弹窗内可见
    rejectSave(new Error('规则保存失败-测试'))
    await flushPromises()
    await nextTick()
    const alert = w.find('.overlay .sheet [role="alert"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('规则保存失败-测试')

    // 失败后仍可取消（确认放弃本次修改）
    mocks.confirm.mockResolvedValueOnce(true)
    await w.find('.overlay .sheet-foot .btn').trigger('click')
    await flushPromises()
    expect(w.find('.overlay .sheet').exists()).toBe(false)
  })
})

describe('FE-10 重载用户列表导致选中用户消失', () => {
  it('有未保存修改时必须先确认；取消保留用户与草稿（含离群选项），确认后才清空', async () => {
    // 让连接加载失败以露出「重试加载用户与连接」按钮（每次重载都应保持失败，await 前保证按钮仍在）
    mocks.connsList.mockRejectedValue(new Error('连接服务暂不可用'))
    const w = mountSettings()
    await flushPromises()
    await w.find('#settings-tab-perms').trigger('click')
    await flushPromises()
    await nextTick()

    const retry = () => w.findAll('.sect-actions button').find((b) => b.text().includes('重试加载用户与连接'))
    expect(retry()).toBeTruthy()

    await w.find('select.user-pick').setValue('2')
    await flushPromises()
    await nextTick()
    await w.find('.inner-tbl select[aria-label="授权动作"]').setValue('write')
    await nextTick()
    expect(w.find('.settings-dirty').exists()).toBe(true)

    // 重载：新用户列表里没有 id=2 → 必须确认；取消则保留当前用户与草稿
    mocks.confirm.mockClear()
    mocks.confirm.mockResolvedValueOnce(false)
    mocks.usersList.mockResolvedValueOnce([{ id: 3, username: 'bob', role: 'editor', enabled: true }])
    await retry()!.trigger('click')
    await flushPromises()
    await nextTick()
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: '重新加载后当前用户不在列表中' }),
    )
    expect((w.find('select.user-pick').element as HTMLSelectElement).value).toBe('2')
    expect(w.findAll('option').some((o) => o.text().includes('用户 #2（不在当前列表）'))).toBe(true)
    expect((w.find('.inner-tbl select[aria-label="授权动作"]').element as HTMLSelectElement).value).toBe('write')
    expect(w.find('.settings-dirty').exists()).toBe(true)

    // 再次重载并确认放弃 → 清空选中与草稿
    mocks.confirm.mockClear()
    mocks.confirm.mockResolvedValueOnce(true)
    mocks.usersList.mockResolvedValue([{ id: 3, username: 'bob', role: 'editor', enabled: true }])
    await retry()!.trigger('click')
    await flushPromises()
    await nextTick()
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: '重新加载后当前用户不在列表中' }),
    )
    expect((w.find('select.user-pick').element as HTMLSelectElement).value).toBe('0')
    expect(w.find('.settings-dirty').exists()).toBe(false)
    expect(w.findAll('.inner-tbl select[aria-label="授权动作"]').length).toBe(0)
  })
})

describe('FE-10 权限保存中（整体替换语义）', () => {
  it('保存中禁用用户切换与编辑区，路由离开直接拦截；成功后以提交时指纹为基线清除 dirty', async () => {
    const w = mountSettings()
    await flushPromises()
    await gotoPerms(w)
    await w.find('.inner-tbl select[aria-label="授权动作"]').setValue('write')
    await nextTick()
    expect(w.find('.settings-dirty').exists()).toBe(true)
    const leave = leaveGuard()

    let releasePut!: (v: { ok: boolean; user_id: number; tables: number; masks: number }) => void
    mocks.permsPut.mockReturnValueOnce(new Promise((resolve) => { releasePut = resolve }))
    await w.find('#settings-panel-perms .sect-actions .btn-primary').trigger('click')
    await flushPromises()
    await nextTick()

    expect(w.find('#settings-panel-perms .sect-actions .btn-primary').text()).toContain('保存中')
    expect(w.find('select.user-pick').attributes('disabled')).toBeDefined()
    const fs = w.find('#settings-panel-perms fieldset.plain-fieldset')
    expect(fs.attributes('disabled')).toBeDefined()

    // 保存中路由离开：直接拦截并提示，不弹「放弃修改」
    mocks.confirm.mockClear()
    mocks.toast.mockClear()
    await expect(leave()).resolves.toBe(false)
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('权限正在保存'), 'info')

    // 保存完成：以提交时清单为基线，dirty 清除
    releasePut({ ok: true, user_id: 2, tables: 1, masks: 0 })
    await flushPromises()
    await nextTick()
    expect(mocks.permsPut).toHaveBeenCalledTimes(1)
    expect(w.find('.settings-dirty').exists()).toBe(false)
    expect(w.find('#settings-panel-perms .sect-actions .btn-primary').text()).toContain('保存权限')
  })
})
