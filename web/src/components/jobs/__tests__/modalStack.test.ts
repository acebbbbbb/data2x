// @vitest-environment happy-dom
/**
 * FE-02 回归：JobsModal 与 v-sheet（confirmDialog / FeedbackHost）共用统一弹层栈。
 *
 * 覆盖：
 *  - modalStack 只有一个 window 捕获监听，只把 keydown 派发给栈顶，弹出后恢复下一层；
 *  - JobsModal 不再自挂 window keydown；保留 class/role/aria 结构；打开时冻结背景 inert；
 *    嵌套 JobsModal 只关最顶层、关闭后 inert 还原、焦点归还；
 *  - JobDialog（JobsModal）打开时 confirmDialog 位于栈顶：
 *    Esc 只关确认框、不关底层 JobDialog；取消后焦点回「取消」按钮；
 *    Tab / Shift+Tab 双向循环，下层 JobsModal 不再抢占 Shift+Tab；
 *    confirm 关闭后栈顶恢复为 JobsModal（后续 Esc 正常）；
 *    leavePromptOpen 重入门闩在新栈下不吞键（第二次 Esc 能再次弹出确认框）；
 *  - 「移除表」这类非离开护盾的 confirmDialog：Esc 只关确认框，底层 JobDialog 与字段保持不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import FeedbackHost from '../../FeedbackHost.vue'
import JobsModal from '../JobsModal.vue'
import { emptyDraft } from '../../../lib/jobs'
import { answerConfirm, confirmDialog, feedbackState } from '../../../lib/feedback'
import { vSheet } from '../../../lib/sheetDirective'
import { isTopModal, popModal, pushModal, resetModalStack, topModalHandler } from '../modalStack'
import { useJobLeaveGuard, type JobLeaveGuardController } from '../useJobLeaveGuard'

let discarded = 0
let closedCount = 0
let innerClosedCount = 0

const env = {
  guard: null as JobLeaveGuardController | null,
  state: null as { dirty: boolean; busy: boolean } | null,
  field: null as { value: string } | null,
}

function mountHarness(opts: { dirty?: boolean } = {}): VueWrapper {
  discarded = 0
  closedCount = 0
  innerClosedCount = 0

  const Harness = defineComponent({
    setup() {
      const open = ref(false)
      const innerOpen = ref(false)
      const state = reactive({ dirty: opts.dirty ?? true, busy: false })
      const field = reactive({ value: '未保存的字段值' })
      const draft = reactive({ ...emptyDraft(), name: '任务A' })
      const guard = useJobLeaveGuard({
        draft,
        mode: () => 'dialog',
        jobName: () => '任务A',
        isBusy: () => state.busy,
        isDirty: () => state.dirty,
        isBodyDirty: () => state.dirty,
        isDepsDirty: () => false,
        flushDraftNow: async () => {},
        discardDraftForLeave: async () => {
          discarded++
        },
        onClose: () => {
          closedCount++
          open.value = false
        },
      })
      env.guard = guard
      env.state = state
      env.field = field

      return () =>
        h('div', { id: 'harness-root' }, [
          h('button', { id: 'trigger', type: 'button', onClick: () => (open.value = true) }, '打开任务弹框'),
          open.value
            ? h(
                JobsModal,
                { title: '编辑任务 · 任务A', sub: '测试', onClose: () => void guard.requestClose() },
                {
                  default: () => [
                    h('button', { id: 'inner-btn', type: 'button' }, '内部控件'),
                    h('button', { id: 'preview-btn', type: 'button', onClick: () => (innerOpen.value = true) }, '预览配置'),
                    h('button', {
                      id: 'remove-btn',
                      type: 'button',
                      onClick: () => {
                        // 模拟 JobForm.removeTable / 接管编辑这类「非离开护盾」的 confirmDialog
                        void confirmDialog({
                          title: '移除这张源表？',
                          message: '字段 / 过滤 / 关联等配置会一起丢弃。',
                          confirmText: '移除',
                          cancelText: '保留',
                          danger: true,
                        })
                      },
                    }, '移除源表'),
                    h('input', {
                      id: 'field',
                      value: field.value,
                      onInput: (e: Event) => {
                        field.value = (e.target as HTMLInputElement).value
                      },
                    }),
                  ],
                  footer: () => [
                    h('button', {
                      id: 'cancel-btn',
                      type: 'button',
                      onClick: () => void guard.requestClose(),
                    }, '取消'),
                    h('button', { id: 'save-btn', type: 'button' }, '保存修改'),
                  ],
                },
              )
            : null,
          innerOpen.value
            ? h(
                JobsModal,
                {
                  title: '生成的同步配置',
                  sub: '只读',
                  onClose: () => {
                    innerOpen.value = false
                    innerClosedCount++
                  },
                },
                {
                  default: () => [h('button', { id: 'preview-ok', type: 'button' }, '刷新')],
                },
              )
            : null,
          h(FeedbackHost),
        ])
    },
  })

  // 与 main.ts 一致：全局注册 v-sheet（FeedbackHost 的确认框 / 其它弹层都靠它进统一栈）
  return mount(Harness, { attachTo: document.body, global: { directives: { sheet: vSheet } } })
}

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`找不到 #${id}`)
  return node as T
}

/** 相当于真实页面的 #app：mount 容器（body 的子节点），JobsModal 打开时它应被 inert 冻结。 */
function appRoot(): HTMLElement {
  let cur: HTMLElement = el('harness-root')
  while (cur.parentElement && cur.parentElement !== document.body) cur = cur.parentElement
  return cur
}

function overlay(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.jm-overlay')
}

function confirmOverlay(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.sf-confirm-overlay')
}

function confirmButtons(): HTMLButtonElement[] {
  return [...(confirmOverlay()?.querySelectorAll<HTMLButtonElement>('.sheet-foot button') ?? [])]
}

/** 乐观等待：flush Vue 更新 + rAF（v-sheet 的初始聚焦 / 归还焦点都在 rAF 里）。 */
async function settle(ms = 45): Promise<void> {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, ms))
  await nextTick()
}

/** 模拟真实键盘：在焦点元素（或 body）上派发会冒泡到 window 捕获监听的 keydown。 */
function press(key: string, opts: KeyboardEventInit = {}): KeyboardEvent {
  const active = document.activeElement
  const target = active && document.contains(active) ? active : document.body
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts })
  target.dispatchEvent(ev)
  return ev
}

/** happy-dom 不实现原生 Tab 焦点移动：仅在事件未被 preventDefault（浏览器原生会移动）时模拟。 */
function nativeTabIfUnhandled(ev: KeyboardEvent, from: HTMLElement, to: HTMLElement): void {
  if (!ev.defaultPrevented) to.focus()
  expect(from).not.toBe(to)
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  resetModalStack()
  if (feedbackState.confirm) answerConfirm(false)
  feedbackState.toasts.splice(0)
  document.body.innerHTML = ''
})

afterEach(async () => {
  if (feedbackState.confirm) answerConfirm(false)
  await settle(10)
  wrapper?.unmount()
  wrapper = null
  resetModalStack()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

async function openJobDialog(): Promise<void> {
  wrapper = mountHarness()
  const trigger = el<HTMLButtonElement>('trigger')
  trigger.focus()
  trigger.click()
  await settle()
}

describe('modalStack —— 全站唯一的弹层键盘栈', () => {
  it('只把 keydown 交给栈顶；重复 push 去重；pop 后恢复下一层；空栈后不再派发', () => {
    const first = vi.fn()
    const second = vi.fn()
    pushModal(first)
    pushModal(first)
    pushModal(second)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(second).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
    expect(topModalHandler()).toBe(second)

    popModal(second)
    expect(isTopModal(first)).toBe(true)
    expect(topModalHandler()).toBe(first)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)

    popModal(first)
    expect(topModalHandler()).toBeNull()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(first).toHaveBeenCalledTimes(1)
  })
})

describe('JobsModal —— 统一栈 / inert / 焦点陷阱 / 嵌套关闭', () => {
  it('不在 window 上重复挂 keydown：Esc 只触发一次 close（嵌套预览只 emit 一次）', async () => {
    await openJobDialog()
    const previewBtn = el<HTMLButtonElement>('preview-btn')
    previewBtn.focus()
    previewBtn.click()
    await settle()
    expect(document.querySelectorAll('.jm-overlay').length).toBe(2)

    press('Escape')
    await settle()
    // 旧实现同时挂「统一栈监听」+「自挂 window 捕获监听」，一次 Esc 会触发两次 close。
    expect(innerClosedCount).toBe(1)
    expect(document.querySelectorAll('.jm-overlay').length).toBe(1)
    expect(closedCount).toBe(0)
  })

  it('保留 class/role/aria 结构；打开冻结背景 inert、聚焦弹层；Tab 双向循环；嵌套预览 Esc 只关预览并还焦', async () => {
    await openJobDialog()

    // 原有结构保持（兼容既有测试/自动化选择器）
    const outer = overlay()
    expect(outer).not.toBeNull()
    expect(outer!.classList.contains('jm-overlay')).toBe(true)
    const dialog = outer!.querySelector<HTMLElement>('.sheet.jm')
    expect(dialog).not.toBeNull()
    expect(dialog!.getAttribute('role')).toBe('dialog')
    expect(dialog!.getAttribute('aria-modal')).toBe('true')
    const titleId = dialog!.getAttribute('aria-labelledby')
    expect(titleId).toBeTruthy()
    expect(dialog!.querySelector(`#${titleId}`)?.textContent).toContain('编辑任务')
    expect(dialog!.querySelector('.jm-close')?.getAttribute('aria-label')).toBe('关闭对话框')
    expect(dialog!.getAttribute('tabindex')).toBe('-1')

    // 背景 inert（harness 根节点 ≈ 真实页面 #app），弹层自身不 inert
    const root = appRoot()
    expect(root.hasAttribute('inert')).toBe(true)
    expect(outer!.hasAttribute('inert')).toBe(false)
    // 打开后焦点进入弹层
    expect(document.activeElement).toBe(dialog)
    expect(topModalHandler()).not.toBeNull()

    // Tab 正向：最后一个可聚焦控件 → 第一个（关闭按钮）
    const firstFocusable = dialog!.querySelector<HTMLElement>('.jm-close')!
    const saveBtn = el<HTMLButtonElement>('save-btn')
    saveBtn.focus()
    const tabAtLast = press('Tab')
    expect(tabAtLast.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(firstFocusable)

    // Shift+Tab 反向：第一个可聚焦控件 → 最后一个
    firstFocusable.focus()
    const shiftTabAtFirst = press('Tab', { shiftKey: true })
    expect(shiftTabAtFirst.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(saveBtn)

    // 弹层内部元素之间：不拦截原生 Tab（浏览器负责相邻移动）
    const innerBtn = el<HTMLButtonElement>('inner-btn')
    innerBtn.focus()
    const tabInside = press('Tab')
    expect(tabInside.defaultPrevented).toBe(false)

    // 嵌套 JobsModal（预览）：内层打开后外层被冻结，Esc 只关内层
    const previewBtn = el<HTMLButtonElement>('preview-btn')
    previewBtn.focus()
    previewBtn.click()
    await settle()

    const overlays = [...document.querySelectorAll<HTMLElement>('.jm-overlay')]
    expect(overlays.length).toBe(2)
    const inner = overlays[1]
    expect(inner.classList.contains('jm-overlay')).toBe(true)
    expect(outer!.hasAttribute('inert')).toBe(true)
    expect(inner.hasAttribute('inert')).toBe(false)
    expect(root.hasAttribute('inert')).toBe(true)
    expect(document.activeElement?.textContent).toContain('生成的同步配置')

    // Esc 只关内层预览（外层 JobDialog 仍在）
    press('Escape')
    await settle()
    expect(document.querySelectorAll('.jm-overlay').length).toBe(1)
    expect(overlay()).toBe(outer)
    expect(innerClosedCount).toBe(1)
    expect(closedCount).toBe(0)
    expect(outer!.hasAttribute('inert')).toBe(false)
    expect(root.hasAttribute('inert')).toBe(true)
    // 焦点归还给内层触发按钮
    expect(document.activeElement).toBe(previewBtn)
    expect(topModalHandler()).not.toBeNull()
  })
})

describe('JobsModal + confirmDialog（v-sheet）—— Esc 只关确认框', () => {
  it('Esc 关闭确认框但不关 JobDialog；焦点回「取消」；栈顶恢复 JobsModal；重入门闩不吞第二次 Esc', async () => {
    await openJobDialog()
    const cancelBtn = el<HTMLButtonElement>('cancel-btn')

    // 点击「取消」：dirty → guard.requestClose → confirmDialog
    cancelBtn.focus()
    cancelBtn.click()
    await settle()

    expect(confirmOverlay()).not.toBeNull()
    expect(confirmOverlay()!.querySelector('h2')?.textContent?.trim()).toBe('放弃未保存的修改？')
    expect(confirmButtons().map((b) => b.textContent?.trim())).toEqual(['继续编辑', '放弃修改'])
    // 确认框自身可用；底层 JobDialog 被冻结；初始焦点在「继续编辑」
    expect(confirmOverlay()!.hasAttribute('inert')).toBe(false)
    expect(overlay()!.hasAttribute('inert')).toBe(true)
    expect(document.activeElement).toBe(confirmButtons()[0])

    // 确认框打开期间再次调用 confirmLeave：leavePromptOpen 直接拒绝，不弹第二个确认框
    await expect(env.guard!.confirmLeave()).resolves.toBe(false)
    expect(document.querySelectorAll('.sf-confirm-overlay').length).toBe(1)

    // Esc：只关确认框（走 answerConfirm(false) 的遮罩点击路径），底层 JobDialog 保留
    press('Escape')
    await settle()
    expect(confirmOverlay()).toBeNull()
    expect(overlay()).not.toBeNull()
    expect(closedCount).toBe(0)
    expect(discarded).toBe(0)
    // 焦点回到触发前元素「取消」
    expect(document.activeElement).toBe(cancelBtn)
    // 底层 JobDialog 解除冻结，背景仍冻结
    expect(overlay()!.hasAttribute('inert')).toBe(false)
    expect(appRoot().hasAttribute('inert')).toBe(true)

    // 栈顶恢复为 JobsModal：再按 Esc 会再次进入离开确认（leavePromptOpen 已复位，不被吞键）
    press('Escape')
    await settle()
    expect(confirmOverlay()).not.toBeNull()
    expect(confirmOverlay()!.querySelector('h2')?.textContent?.trim()).toBe('放弃未保存的修改？')
    expect(overlay()).not.toBeNull()
    expect(closedCount).toBe(0)

    // 再次 Esc 仍只关确认框
    press('Escape')
    await settle()
    expect(confirmOverlay()).toBeNull()
    expect(overlay()).not.toBeNull()
    expect(document.activeElement).toBe(cancelBtn)

    // 第三次：Esc 打开确认框后点「放弃修改」→ 丢弃草稿并关闭 JobDialog，焦点归还触发按钮、inert 清理
    press('Escape')
    await settle()
    expect(confirmOverlay()).not.toBeNull()
    const discardBtn = confirmButtons()[1]
    discardBtn.focus()
    discardBtn.click()
    await settle()
    expect(discarded).toBe(1)
    expect(closedCount).toBe(1)
    expect(overlay()).toBeNull()
    expect(confirmOverlay()).toBeNull()
    expect(appRoot().hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(el('trigger'))
    expect(topModalHandler()).toBeNull()
  })

  it('确认框内 Tab / Shift+Tab 双向严格循环，下层 JobsModal 不抢占 Shift+Tab', async () => {
    await openJobDialog()
    el<HTMLButtonElement>('cancel-btn').focus()
    el<HTMLButtonElement>('cancel-btn').click()
    await settle()
    expect(confirmOverlay()).not.toBeNull()

    const [keepBtn, discardBtn] = confirmButtons()
    expect(document.activeElement).toBe(keepBtn)

    // 继续编辑 → Tab（未被拦截，交给浏览器原生移动到下一个）→ 放弃修改
    keepBtn.focus()
    const tab1 = press('Tab')
    expect(tab1.defaultPrevented).toBe(false)
    nativeTabIfUnhandled(tab1, keepBtn, discardBtn)
    expect(document.activeElement).toBe(discardBtn)

    // 放弃修改 → Tab：到末尾，显式回绕到第一个
    discardBtn.focus()
    const tab2 = press('Tab')
    expect(tab2.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(keepBtn)

    // 放弃修改 → Shift+Tab：允许原生反向移动（关键回归：下层 JobsModal 不能再 preventDefault 吞掉它）
    discardBtn.focus()
    const shiftTab1 = press('Tab', { shiftKey: true })
    expect(shiftTab1.defaultPrevented).toBe(false)
    nativeTabIfUnhandled(shiftTab1, discardBtn, keepBtn)
    expect(document.activeElement).toBe(keepBtn)

    // 继续编辑 → Shift+Tab：到开头，显式回绕到最后一个
    keepBtn.focus()
    const shiftTab2 = press('Tab', { shiftKey: true })
    expect(shiftTab2.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(discardBtn)

    // 全程底层 JobDialog 未被关闭
    expect(overlay()).not.toBeNull()
    expect(closedCount).toBe(0)
  })

  it.each([true, false])('非离开护盾的 confirmDialog（移除表）：dirty=%s 时 Esc 只关确认框、底层 JobDialog 与字段不变', async (dirty) => {
    wrapper = mountHarness({ dirty })
    const trigger = el<HTMLButtonElement>('trigger')
    trigger.focus()
    trigger.click()
    await settle()

    const removeBtn = el<HTMLButtonElement>('remove-btn')
    removeBtn.focus()
    removeBtn.click()
    await settle()

    expect(confirmOverlay()).not.toBeNull()
    expect(confirmOverlay()!.querySelector('h2')?.textContent?.trim()).toBe('移除这张源表？')
    expect(confirmButtons().map((b) => b.textContent?.trim())).toEqual(['保留', '移除'])

    press('Escape')
    await settle()

    // 只关确认框：底层 JobDialog 仍在，字段值不变，焦点回到触发按钮
    expect(confirmOverlay()).toBeNull()
    expect(overlay()).not.toBeNull()
    expect(closedCount).toBe(0)
    expect(el<HTMLInputElement>('field').value).toBe('未保存的字段值')
    expect(overlay()!.hasAttribute('inert')).toBe(false)
    expect(appRoot().hasAttribute('inert')).toBe(true)
    expect(document.activeElement).toBe(removeBtn)

    // 栈顶已恢复为 JobsModal：再按 Esc 才由底层弹框处理（dirty → 离开确认；clean → 关闭）
    press('Escape')
    await settle()
    if (dirty) {
      expect(confirmOverlay()).not.toBeNull()
      expect(confirmOverlay()!.querySelector('h2')?.textContent?.trim()).toBe('放弃未保存的修改？')
      expect(overlay()).not.toBeNull()
      expect(closedCount).toBe(0)
    } else {
      expect(confirmOverlay()).toBeNull()
      expect(overlay()).toBeNull()
      expect(closedCount).toBe(1)
    }
  })
})
