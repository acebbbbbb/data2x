// @vitest-environment happy-dom
/**
 * useJobLeaveGuard 纯 composable 测试：离开确认 policy、一次性 leave allowance（目标匹配/一次消费/过期/
 * 清除）、busy 拒绝与 beforeunload 条件。组件级接线由 JobForm.test.ts 覆盖；路由守卫由 JobDesigner.test.ts 覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { emptyDraft } from '../../../lib/jobs'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('../../../lib/feedback', () => ({
  confirmDialog: mocks.confirm,
  toast: mocks.toast,
}))

import { useJobLeaveGuard } from '../useJobLeaveGuard'

function setup() {
  const draft = reactive({ ...emptyDraft(), name: '任务A' })
  const state = reactive({ dirty: false, bodyDirty: false, depsDirty: false, busy: false, mode: 'page' as 'page' | 'dialog' })
  const flush = vi.fn(async () => {})
  const discard = vi.fn(async () => {})
  const close = vi.fn()
  const guard = useJobLeaveGuard({
    draft,
    mode: () => state.mode,
    jobName: () => '',
    isBusy: () => state.busy,
    isDirty: () => state.dirty,
    isBodyDirty: () => state.bodyDirty,
    isDepsDirty: () => state.depsDirty,
    flushDraftNow: flush,
    discardDraftForLeave: discard,
    onClose: close,
  })
  return { draft, state, flush, discard, close, guard }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.confirm.mockResolvedValue(true)
  document.body.innerHTML = ''
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useJobLeaveGuard —— 离开确认 / 取消 / 确认', () => {
  it('干净表单直接放行：不确认、不 discard；dialog requestClose 直接 onClose', async () => {
    const { state, flush, discard, close, guard } = setup()
    state.mode = 'dialog'
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(true)
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(flush).toHaveBeenCalledTimes(1)
    expect(discard).not.toHaveBeenCalled()

    await guard.requestClose()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('dirty + 用户取消：返回 false、不 discard、flush 已触发；焦点归还触发前元素', async () => {
    const { state, flush, discard, guard } = setup()
    state.dirty = true
    state.bodyDirty = true
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    mocks.confirm.mockResolvedValueOnce(false)

    await expect(guard.confirmLeave('/runs')).resolves.toBe(false)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
      title: '放弃未保存的修改？',
      message: '表单里有还没保存的修改，离开后会丢失。',
      detail: '任务「任务A」· 已修改，未保存',
      confirmText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    })
    expect(discard).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger)
  })

  it('dirty + 用户确认：先 discardDraftForLeave 再放行；重复触发在确认进行中直接返回 false', async () => {
    const { state, discard, guard } = setup()
    state.dirty = true
    let release!: (v: boolean) => void
    mocks.confirm.mockReturnValueOnce(new Promise<boolean>((resolve) => { release = resolve }))
    const p1 = guard.confirmLeave('/jobs')
    await Promise.resolve()
    await Promise.resolve()
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    // 确认框未关闭期间的第二次离开请求：不弹第二个框、直接拒绝
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    release(true)
    await expect(p1).resolves.toBe(true)
    expect(discard).toHaveBeenCalledTimes(1)
  })

  it('busy 时 confirmLeave / requestClose 直接拒绝并 toast，不 flush、不弹确认', async () => {
    const { state, flush, close, guard } = setup()
    state.busy = true
    state.dirty = true
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(false)
    await guard.requestClose()
    expect(close).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('正在保存，请稍候再离开', 'info')
  })

  it('dirty 文案区分：仅依赖 / 主体+依赖 / 仅主体', async () => {
    const { state, guard } = setup()
    state.dirty = true
    state.depsDirty = true
    mocks.confirm.mockResolvedValue(false)
    await guard.confirmLeave('/jobs')
    expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
      message: '上游依赖的修改还没保存，离开后这次改动会丢失。',
      detail: '任务「任务A」· 上游依赖未保存',
    })

    state.bodyDirty = true
    await guard.confirmLeave('/jobs')
    expect(mocks.confirm.mock.calls[1][0]).toMatchObject({
      message: '表单和上游依赖都有还没保存的修改，离开后会丢失。',
      detail: '任务「任务A」· 任务主体与上游依赖未保存',
    })

    state.depsDirty = false
    await guard.confirmLeave('/jobs')
    expect(mocks.confirm.mock.calls[2][0]).toMatchObject({
      message: '表单里有还没保存的修改，离开后会丢失。',
      detail: '任务「任务A」· 已修改，未保存',
    })
  })
})

describe('useJobLeaveGuard —— 一次性 leave allowance', () => {
  it('arm 后同目标消费一次即清：第一次不确认，第二次（仍 dirty）恢复确认', async () => {
    const { state, flush, guard } = setup()
    state.dirty = true
    guard.armOneShotLeave('/jobs')
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(true)
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()

    mocks.confirm.mockResolvedValue(false)
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('目标路径不匹配不算放行且不消费 allowance；之后匹配目标仍可放行一次', async () => {
    const { state, guard } = setup()
    state.dirty = true
    guard.armOneShotLeave('/jobs')
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(guard.confirmLeave('/runs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    await expect(guard.confirmLeave('/jobs')).resolves.toBe(true)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })

  it('2s 后过期：不再放行，恢复 dirty 确认；过期后再匹配目标仍需确认', async () => {
    vi.useFakeTimers()
    const { state, guard } = setup()
    state.dirty = true
    guard.armOneShotLeave('/jobs')
    vi.advanceTimersByTime(2001)
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })

  it('clearOneShotLeave 无条件清除；clearOneShotLeaveFor 只清匹配目标（保存跳转 finally 用）', async () => {
    const { state, guard } = setup()
    state.dirty = true
    mocks.confirm.mockResolvedValue(false)

    guard.armOneShotLeave('/jobs')
    guard.clearOneShotLeaveFor('/runs')
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(true)
    expect(mocks.confirm).not.toHaveBeenCalled()

    guard.armOneShotLeave('/jobs')
    guard.clearOneShotLeaveFor('/jobs')
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    guard.armOneShotLeave('/runs')
    guard.clearOneShotLeave()
    await expect(guard.confirmLeave('/runs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
  })

  it('requestClose 整页模式在确认放弃后 arm("/jobs")：紧接着的路由跳转放行一次，且不永久 allow', async () => {
    const { state, close, discard, guard } = setup()
    state.dirty = true
    mocks.confirm.mockResolvedValueOnce(true)
    await guard.requestClose()
    expect(close).toHaveBeenCalledTimes(1)
    expect(discard).toHaveBeenCalledTimes(1)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    // dirty 仍为 true（discard 由真实控制器清理草稿，不改变表单 dirty 状态语义）；arm 放行紧接着的一次跳转
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(true)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(guard.confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
  })
})

describe('useJobLeaveGuard —— beforeunload', () => {
  it('干净且不忙：不拦截；dirty / busy：拦截；arm 后的导航瞬间不拦截；清掉后恢复拦截', () => {
    const { state, guard } = setup()
    // 直接调用 handler（组件负责挂 window listener；这里不重复挂）
    const call = () => {
      const ev = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent
      guard.onBeforeUnload(ev)
      return ev
    }
    expect(call().defaultPrevented).toBe(false)

    state.dirty = true
    expect(call().defaultPrevented).toBe(true)
    state.dirty = false
    state.busy = true
    expect(call().defaultPrevented).toBe(true)

    state.busy = false
    state.dirty = true
    guard.armOneShotLeave('/jobs')
    expect(call().defaultPrevented).toBe(false)
    guard.clearOneShotLeave()
    expect(call().defaultPrevented).toBe(true)
  })
})
