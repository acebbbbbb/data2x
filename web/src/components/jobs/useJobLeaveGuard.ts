// JobForm 离开保护 policy（路由守卫 / 关闭按钮 / 弹框 Esc·遮罩 / beforeunload 共用一份）。
//
// - dirty 文案区分「仅依赖 / 主体+依赖 / 仅主体」；
// - 一次性放行信号：只在「保存成功的程序化跳转」/「用户确认放弃后的返回」后短暂有效
//   （目标路径 + 2s 过期），由 confirmLeave 消费一次即清，绝不永久 allowLeave；
// - 路由守卫本身仍在 JobDesigner（onBeforeRouteLeave / onBeforeRouteUpdate 调 expose 的 confirmLeave），
//   弹框与整页共用这里的 confirmLeave / requestClose / beforeunload。
import { nextTick } from 'vue'
import { confirmDialog, toast } from '../../lib/feedback'
import { shouldGuardBeforeUnload } from '../../lib/jobDraft'
import type { JobDraft } from '../../lib/jobs'

export interface UseJobLeaveGuardOptions {
  draft: JobDraft
  mode: () => 'dialog' | 'page'
  /** props.job?.name：draft.name 为空时用于 dirty 文案。 */
  jobName: () => string
  isBusy: () => boolean
  isDirty: () => boolean
  isBodyDirty: () => boolean
  isDepsDirty: () => boolean
  flushDraftNow: () => Promise<void>
  discardDraftForLeave: () => Promise<void>
  onClose: () => void
}

export interface JobLeaveGuardController {
  confirmLeave: (targetPath?: string) => Promise<boolean>
  requestClose: () => Promise<void>
  onBeforeUnload: (e: BeforeUnloadEvent) => void
  armOneShotLeave: (targetPath: string) => void
  clearOneShotLeave: () => void
  clearOneShotLeaveFor: (targetPath: string) => void
}

const LEAVE_ALLOWANCE_TTL_MS = 2000

export function useJobLeaveGuard(opts: UseJobLeaveGuardOptions): JobLeaveGuardController {
  /**
   * 一次性路由放行信号：只在「保存成功后的程序化跳转」/「用户确认放弃后的返回」后短暂有效（目标路径 + 2s 过期）。
   * 由 confirmLeave 消费一次即清，绝不永久 allowLeave。
   */
  let leaveAllowance: { path: string; at: number } | null = null
  let leaveAllowTimer: ReturnType<typeof setTimeout> | null = null
  let leavePromptOpen = false

  function armOneShotLeave(targetPath: string) {
    if (leaveAllowTimer) clearTimeout(leaveAllowTimer)
    leaveAllowance = { path: targetPath, at: Date.now() }
    leaveAllowTimer = setTimeout(() => {
      leaveAllowance = null
      leaveAllowTimer = null
    }, LEAVE_ALLOWANCE_TTL_MS)
  }

  function clearOneShotLeave() {
    if (leaveAllowTimer) {
      clearTimeout(leaveAllowTimer)
      leaveAllowTimer = null
    }
    leaveAllowance = null
  }

  /** 与 clearOneShotLeave 相同，但只有目标路径匹配时才清（保存跳转 finally 用）。 */
  function clearOneShotLeaveFor(targetPath: string) {
    if (leaveAllowance && leaveAllowance.path === targetPath) clearOneShotLeave()
  }

  function consumeLeaveAllowance(targetPath?: string): boolean {
    if (!leaveAllowance) return false
    if (Date.now() - leaveAllowance.at > LEAVE_ALLOWANCE_TTL_MS) {
      clearOneShotLeave()
      return false
    }
    // 目标路径不同（例如用户已改点其他导航）不算本次放行
    if (targetPath && leaveAllowance.path && targetPath !== leaveAllowance.path) return false
    clearOneShotLeave()
    return true
  }

  /** dirty 文案：区分「只有依赖未保存」「主体 + 依赖」「只有主体」。 */
  function describeDirty(): { message: string; detail: string } {
    const taskName = opts.draft.name.trim() || opts.jobName() || '未命名任务'
    if (opts.isDepsDirty() && !opts.isBodyDirty()) {
      return {
        message: '上游依赖的修改还没保存，离开后这次改动会丢失。',
        detail: `任务「${taskName}」· 上游依赖未保存`,
      }
    }
    if (opts.isDepsDirty() && opts.isBodyDirty()) {
      return {
        message: '表单和上游依赖都有还没保存的修改，离开后会丢失。',
        detail: `任务「${taskName}」· 任务主体与上游依赖未保存`,
      }
    }
    return {
      message: '表单里有还没保存的修改，离开后会丢失。',
      detail: `任务「${taskName}」· 已修改，未保存`,
    }
  }

  /**
   * 统一的 dirty / confirm policy。返回 true = 可以离开 / 关闭；false = 用户取消或当前不允许离开。
   * 由 JobDesigner 的路由守卫（onBeforeRouteLeave / onBeforeRouteUpdate）、JobForm.requestClose、
   * JobDialog（Esc / 遮罩 / 关闭按钮）与 JobForm.requestClose 共用；JobDialog 模式也走这里。
   */
  async function confirmLeave(targetPath?: string): Promise<boolean> {
    // 一次性放行（保存成功后的程序化跳转 / 用户刚确认放弃后的返回）：优先消费，之后立即恢复保护
    if (consumeLeaveAllowance(targetPath)) return true
    if (opts.isBusy()) {
      toast('正在保存，请稍候再离开', 'info')
      return false
    }
    // DRAFT-02：显式关闭 / 取消 / 路由离开前立即 flush 最后一次输入（等待事务 complete，不用等防抖）。
    await opts.flushDraftNow()
    if (!opts.isDirty()) return true
    if (leavePromptOpen) return false
    leavePromptOpen = true
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    try {
      const info = describeDirty()
      const ok = await confirmDialog({
        title: '放弃未保存的修改？',
        message: info.message,
        detail: info.detail,
        confirmText: '放弃修改',
        cancelText: '继续编辑',
        danger: true,
      })
      if (!ok) {
        // 取消离开：URL / 表单 / 已选对象 / 依赖状态 / 滚动位置都不动；把焦点还给触发前元素（不滚动）
        await nextTick()
        if (prevFocus && document.contains(prevFocus)) {
          try {
            prevFocus.focus({ preventScroll: true })
          } catch {
            /* ignore */
          }
        }
        return false
      }
      // 用户明确确认「放弃修改」= 明确放弃草稿：清理当前作用域的本地草稿并暂停自动保存（离开途中不再写回）。
      await opts.discardDraftForLeave()
      return true
    } finally {
      leavePromptOpen = false
    }
  }

  async function requestClose(): Promise<void> {
    if (opts.isBusy()) {
      toast('正在保存，请稍候再离开', 'info')
      return
    }
    await opts.flushDraftNow()
    const ok = await confirmLeave()
    if (!ok) return
    if (opts.mode() === 'page') {
      // 走整页外壳的 backToList → router.push('/jobs')；给紧接着的这次路由跳转放行一次
      armOneShotLeave('/jobs')
      opts.onClose()
    } else {
      opts.onClose()
    }
  }

  function onBeforeUnload(e: BeforeUnloadEvent) {
    // 浏览器刷新 / 关闭：SPA 路由守卫覆盖不到，页面与弹窗两种模式都靠它；一次性放行信号只在导航瞬间存在。
    // 条件 = 确实有未保存内容（主体或依赖 dirty）或关键保存请求进行中（saving / running / depsSaving），且没有一次性放行。
    // 注意：这里绝不写草稿（beforeunload 里异步 IndexedDB 不保证完成）；草稿由编辑期间的防抖自动保存负责。
    if (shouldGuardBeforeUnload({ dirty: opts.isDirty(), busy: opts.isBusy(), hasLeaveAllowance: !!leaveAllowance })) {
      e.preventDefault()
      e.returnValue = ''
    }
  }

  return { confirmLeave, requestClose, onBeforeUnload, armOneShotLeave, clearOneShotLeave, clearOneShotLeaveFor }
}
