// Settings 页面离开 / 重载守卫的纯判定单测（FE-10）。
// 组件级接线（onBeforeRouteLeave / beforeunload / 重载确认）见 views/__tests__/Settings.test.ts。
import { describe, expect, it } from 'vitest'
import {
  reloadUserDisposition,
  settingsLeaveNeedsConfirm,
  settingsLeaveParts,
  settingsSavingBusy,
} from '../settingsGuards'

describe('settingsLeaveNeedsConfirm —— 权限 dirty 与规则弹窗 dirty 合并', () => {
  it('任一为 dirty 就需要确认；都为 false 才直接放行', () => {
    expect(settingsLeaveNeedsConfirm({ permDirty: false, ruleDirty: false })).toBe(false)
    expect(settingsLeaveNeedsConfirm({ permDirty: true, ruleDirty: false })).toBe(true)
    expect(settingsLeaveNeedsConfirm({ permDirty: false, ruleDirty: true })).toBe(true)
    expect(settingsLeaveNeedsConfirm({ permDirty: true, ruleDirty: true })).toBe(true)
  })
})

describe('settingsSavingBusy —— 保存请求在途时直接拦截离开', () => {
  it('权限保存或规则保存任一在途都算 busy；都不在途才放行', () => {
    expect(settingsSavingBusy({ permsSaving: false, ruleSaving: false })).toBe(false)
    expect(settingsSavingBusy({ permsSaving: true, ruleSaving: false })).toBe(true)
    expect(settingsSavingBusy({ permsSaving: false, ruleSaving: true })).toBe(true)
    expect(settingsSavingBusy({ permsSaving: true, ruleSaving: true })).toBe(true)
  })
})

describe('settingsLeaveParts —— 确认文案指明明是哪一块未保存', () => {
  it('按权限 / 规则拆分，合并时两块都列出', () => {
    expect(settingsLeaveParts({ permDirty: false, ruleDirty: false })).toEqual([])
    expect(settingsLeaveParts({ permDirty: true, ruleDirty: false })).toEqual(['perms'])
    expect(settingsLeaveParts({ permDirty: false, ruleDirty: true })).toEqual(['rule'])
    expect(settingsLeaveParts({ permDirty: true, ruleDirty: true })).toEqual(['perms', 'rule'])
  })
})

describe('reloadUserDisposition —— 重载用户列表后选中用户消失的处理', () => {
  const users = [{ id: 1 }, { id: 2 }]

  it('用户仍在列表 / 未选用户 / 用户列表为空：保持现状', () => {
    expect(reloadUserDisposition({ users, permUser: 1, permDirty: true })).toBe('keep')
    expect(reloadUserDisposition({ users, permUser: 0, permDirty: true })).toBe('keep')
    // 用户列表拉取失败（空数组）时不把它当成“用户消失”，否则会把脏草稿误清掉
    expect(reloadUserDisposition({ users: [], permUser: 1, permDirty: true })).toBe('keep')
  })

  it('选中用户消失且没有未保存修改：允许直接清空', () => {
    expect(reloadUserDisposition({ users: [{ id: 3 }], permUser: 2, permDirty: false })).toBe('clear')
  })

  it('选中用户消失但存在未保存修改：必须先确认，不能静默清空', () => {
    expect(reloadUserDisposition({ users: [{ id: 3 }], permUser: 2, permDirty: true })).toBe('confirm')
  })
})
