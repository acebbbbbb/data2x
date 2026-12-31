// @vitest-environment happy-dom
/**
 * useFormDialogGuard / useFormSnapshot（FE-04 共享地基）单测：
 * - 打开时 capture 的基线决定 isDirty；
 * - requestClose：clean 直接关；busy 拦截并提示；dirty 走 confirmDialog，取消不关、确认才关；
 * - 确认框未决时重复 requestClose 不重复弹框；
 * - beforeunload 只在「弹窗打开 且（dirty 或 busy）」时阻止离开，卸载后移除监听。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'

const m = vi.hoisted(() => ({
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../feedback', () => ({
  confirmDialog: m.confirmDialog,
  toast: m.toast,
  toastError: m.toastError,
}))

import { useFormDialogGuard, useFormSnapshot, jsonFingerprint } from '../useFormDialogGuard'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const hosts: VueWrapper[] = []

function makeHost() {
  const state = ref({ open: true, busy: false, name: 'a' })
  const onClose = vi.fn(() => {
    state.value.open = false
  })
  const Host = defineComponent({
    setup() {
      const snap = useFormSnapshot(() => ({ name: state.value.name }))
      const guard = useFormDialogGuard({
        open: () => state.value.open,
        busy: () => state.value.busy,
        isDirty: () => snap.isDirty(),
        label: () => '编辑连接',
        onClose,
      })
      return { guard, snap }
    },
    render() {
      return h('div')
    },
  })
  const wrapper = mount(Host)
  hosts.push(wrapper)
  return { wrapper, state, onClose, vm: wrapper.vm as unknown as { guard: ReturnType<typeof useFormDialogGuard>; snap: ReturnType<typeof useFormSnapshot> } }
}

afterEach(() => {
  for (const w of hosts.splice(0)) {
    try {
      w.unmount()
    } catch {
      /* ignore */
    }
  }
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('useFormSnapshot', () => {
  it('capture 后以当前值为基线判断脏状态；再次 capture 重置基线', () => {
    const v = ref({ a: 1, b: 'x' })
    const snap = useFormSnapshot(() => ({ ...v.value }))
    expect(snap.isDirty()).toBe(false)
    v.value.a = 2
    expect(snap.isDirty()).toBe(true)
    snap.capture()
    expect(snap.isDirty()).toBe(false)
  })

  it('jsonFingerprint 稳定序列化同结构对象', () => {
    expect(jsonFingerprint({ a: 1, b: 2 })).toBe(jsonFingerprint({ a: 1, b: 2 }))
    expect(jsonFingerprint({ a: 1 })).not.toBe(jsonFingerprint({ a: 2 }))
  })
})

describe('useFormDialogGuard.requestClose', () => {
  it('clean 时直接 onClose，不弹确认', async () => {
    const { vm, onClose } = makeHost()
    const ok = await vm.guard.requestClose()
    expect(ok).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(m.confirmDialog).not.toHaveBeenCalled()
  })

  it('dirty 时走 confirmDialog：取消不关，确认才关', async () => {
    const { vm, state, onClose } = makeHost()
    state.value.name = 'changed'
    m.confirmDialog.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    expect(await vm.guard.requestClose()).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    expect(m.confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '放弃未保存的修改？',
        confirmText: '放弃修改',
        cancelText: '继续编辑',
        danger: true,
      }),
    )
    expect(m.confirmDialog.mock.calls[0][0].message).toContain('编辑连接')

    expect(await vm.guard.requestClose()).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('保存中（busy）拦截关闭并提示，不弹确认', async () => {
    const { vm, state, onClose } = makeHost()
    state.value.name = 'changed'
    state.value.busy = true
    expect(vm.guard.closingBlocked()).toBe(true)

    expect(await vm.guard.requestClose()).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    expect(m.confirmDialog).not.toHaveBeenCalled()
    expect(m.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')
  })

  it('确认框未决时重复 requestClose 不重复弹框，第二次直接返回 false', async () => {
    const { vm, state, onClose } = makeHost()
    state.value.name = 'changed'
    const d = deferred<boolean>()
    m.confirmDialog.mockReturnValueOnce(d.promise)

    const p1 = vm.guard.requestClose()
    const p2 = await vm.guard.requestClose()
    expect(p2).toBe(false)
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)

    d.resolve(true)
    expect(await p1).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('弹窗已关闭时 requestClose 直接返回 true 且不触发 onClose', async () => {
    const { vm, state, onClose } = makeHost()
    state.value.open = false
    expect(await vm.guard.requestClose()).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('useFormDialogGuard beforeunload', () => {
  it('仅当弹窗打开且 dirty/busy 时阻止离开；卸载后移除监听', async () => {
    const { wrapper, state } = makeHost()
    await nextTick()

    const cleanEv = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEv)
    expect(cleanEv.defaultPrevented).toBe(false)

    state.value.name = 'dirty'
    const dirtyEv = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEv)
    expect(dirtyEv.defaultPrevented).toBe(true)

    state.value.name = 'a'
    state.value.busy = true
    const busyEv = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(busyEv)
    expect(busyEv.defaultPrevented).toBe(true)

    state.value.open = false
    const closedEv = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(closedEv)
    expect(closedEv.defaultPrevented).toBe(false)

    wrapper.unmount()
    state.value.open = true
    state.value.name = 'dirty-again'
    const afterUnmountEv = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(afterUnmountEv)
    expect(afterUnmountEv.defaultPrevented).toBe(false)
  })
})
