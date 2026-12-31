/**
 * Settings 页面离开 / 重载守卫的纯判定函数（FE-10）。
 *
 * 页面组件只负责把响应式状态传进来、按返回值弹确认 / 清空；判定规则放在这里，
 * 让「权限 dirty、规则弹窗 dirty、保存中、用户列表重载」的组合矩阵可以脱离组件单测。
 */

export interface SettingsDirtyInput {
  /** 权限清单有未保存修改（表授权 / 列脱敏）。 */
  permDirty: boolean
  /** 告警规则弹窗有未保存修改。 */
  ruleDirty: boolean
}

export interface SettingsBusyInput {
  /** 权限保存请求进行中（整体替换语义，不能中途换用户 / 离开页面）。 */
  permsSaving: boolean
  /** 告警规则保存请求进行中。 */
  ruleSaving: boolean
}

/** 离开 Settings（路由跳转 / 刷新 / 关闭标签页）是否需要确认 / 拦截。 */
export function settingsLeaveNeedsConfirm(input: SettingsDirtyInput): boolean {
  return input.permDirty || input.ruleDirty
}

/** 有保存请求在途：路由离开应直接拦下（不弹「放弃修改」，避免把保存回执丢在已离开的页面）。 */
export function settingsSavingBusy(input: SettingsBusyInput): boolean {
  return input.permsSaving || input.ruleSaving
}

/** 离开确认文案里指明是哪一块未保存，避免用户误以为只丢权限或只丢规则。 */
export function settingsLeaveParts(input: SettingsDirtyInput): ('perms' | 'rule')[] {
  const parts: ('perms' | 'rule')[] = []
  if (input.permDirty) parts.push('perms')
  if (input.ruleDirty) parts.push('rule')
  return parts
}

/**
 * 重新加载用户列表后，当前选中用户已不在新列表里时该怎么办：
 * - 'keep'：用户仍在列表 / 未选用户 → 不动；
 * - 'clear'：未保存修改为空 → 可直接清空，避免旧清单被保存到不存在的用户上；
 * - 'confirm'：有未保存修改 → 必须先确认，取消时保留当前选中用户与草稿。
 */
export function reloadUserDisposition(input: {
  users: readonly { id: number }[]
  permUser: number
  permDirty: boolean
}): 'keep' | 'clear' | 'confirm' {
  const missing =
    input.users.length > 0 && input.permUser > 0 && !input.users.some((u) => u.id === input.permUser)
  if (!missing) return 'keep'
  return input.permDirty ? 'confirm' : 'clear'
}
