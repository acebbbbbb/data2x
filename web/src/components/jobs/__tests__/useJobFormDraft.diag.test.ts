// @vitest-environment happy-dom
/**
 * FE-26 回归：草稿诊断按实例 key 存 window.__D2X_DRAFT_DIAG__[instanceId]；
 * 卸载一个实例只删除自己的 key，不影响另一个仍存活实例；旧顶层 snapshot() 仍可读。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import type { Job } from '../../../api'
import type { JobDraft } from '../../../lib/jobs'

const recoverySeq = vi.hoisted(() => ({ n: 0 }))

vi.mock('../../../lib/feedback', () => ({
  confirmDialog: vi.fn(async () => true),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../../lib/useJobDraftRecovery', async () => {
  const { computed, ref } = await import('vue')
  return {
    useJobDraftRecovery: vi.fn(() => {
      recoverySeq.n += 1
      const idx = recoverySeq.n
      const lockState = ref('held')
      const state = ref('none')
      const tabId = `tab-${idx}`
      const draftKey = `job:${idx}`
      return {
        state,
        record: ref(null),
        warning: ref(''),
        warningDismissed: ref(false),
        details: computed(() => [] as string[]),
        persisted: ref(false),
        savedAt: ref<number | null>(null),
        saveState: ref<null | 'ok'>(null),
        ignoredCount: ref(0),
        sensitiveIgnoredCount: ref(0),
        draftKey: computed(() => draftKey),
        serverVersion: computed(() => ''),
        lockState,
        lockMode: ref('web-lock'),
        lockReason: ref(''),
        webLocksSupported: ref(true),
        tabId: ref(tabId),
        persistState: ref('clean'),
        writeRevision: ref(0),
        lockDiagnostics: vi.fn(() => ({
          tabId,
          lockState: lockState.value,
          lockMode: 'web-lock',
          lockReason: '',
          draftKey,
          savedAt: null,
        })),
        startOwnership: vi.fn(async () => {}),
        takeoverOwnership: vi.fn(async () => ({ ok: true, reason: '' })),
        resumeAfterRefresh: vi.fn(async () => {}),
        getStoredDraftBaseVersion: vi.fn(async () => null),
        flushDraft: vi.fn(async () => {}),
        resetForLoad: vi.fn(),
        checkAfterLoad: vi.fn(async () => {}),
        onFormChanged: vi.fn(),
        restore: vi.fn(async () => {}),
        discard: vi.fn(async () => {}),
        loadServer: vi.fn(async () => {}),
        dismissWarning: vi.fn(),
        dismissRestored: vi.fn(),
        discardForLeave: vi.fn(async () => {}),
        markSaveFailed: vi.fn(async () => {}),
        handleBodySaved: vi.fn(async () => {}),
        handleDepsSavedOnly: vi.fn(async () => {}),
        cleanup: vi.fn(),
      }
    }),
  }
})

import { useJobFormDraft } from '../useJobFormDraft'

interface DiagEntry {
  snapshot: () => Record<string, unknown>
}
type DiagWindow = Window & {
  __D2X_DRAFT_DIAG__?: Record<string, unknown> & { snapshot?: () => Record<string, unknown> }
}

function makeOptions(isDirty: () => boolean) {
  const serverJob: Ref<Job | null> = ref(null)
  const draft: JobDraft = { name: '任务A' } as JobDraft
  return {
    mode: () => 'page' as const,
    draft,
    getEffectiveJobId: () => 1,
    getCopySourceId: () => null,
    serverJob,
    draftBaseVersion: ref(''),
    draftBaseCreatedAt: ref<string | null>(null),
    getDepsState: () => 'loaded' as const,
    getDeps: () => [],
    applyDraft: () => '',
    revertToServer: () => {},
    canPersist: () => true,
    isDirty,
    isBodyDirty: isDirty,
    isDepsDirty: () => false,
    isBusy: () => false,
    isLoading: () => false,
    isDisposed: () => false,
    init: async () => {},
    requestClose: async () => {},
    watchSources: () => [],
  }
}

function makeHost(dirtyByLabel: Record<string, boolean>) {
  return defineComponent({
    props: { label: { type: String, required: true } },
    setup(props) {
      const ctl = useJobFormDraft(makeOptions(() => !!dirtyByLabel[props.label]))
      onMounted(() => ctl.installDraftDiagnostics())
      onBeforeUnmount(() => ctl.removeDraftDiagnostics())
      return () => h('div', { 'data-host': props.label }, props.label)
    },
  })
}

const wrappers: VueWrapper[] = []

function mountHost(label: string, dirty: boolean) {
  const w = mount(makeHost({ [label]: dirty }), {
    props: { label },
    attachTo: document.body,
  })
  wrappers.push(w)
  return w
}

function diagWindow(): DiagWindow {
  return window as DiagWindow
}

beforeEach(() => {
  recoverySeq.n = 0
  document.body.innerHTML = ''
  delete diagWindow().__D2X_DRAFT_DIAG__
})

afterEach(() => {
  while (wrappers.length) wrappers.pop()?.unmount()
  document.body.innerHTML = ''
  delete diagWindow().__D2X_DRAFT_DIAG__
})

describe('FE-26 useJobFormDraft 诊断实例隔离', () => {
  it('挂载两个不同 key 实例：各自可读；卸载一个只删自己的 key，另一个仍可读', () => {
    const a = mountHost('A', false)
    const b = mountHost('B', true)
    const diag = diagWindow().__D2X_DRAFT_DIAG__ as Record<string, unknown> & { snapshot?: () => Record<string, unknown> }
    expect(diag).toBeTruthy()
    expect(Object.keys(diag).filter((k) => k !== 'snapshot').sort()).toEqual(['tab-1', 'tab-2'])

    const entryA = diag['tab-1'] as DiagEntry
    const entryB = diag['tab-2'] as DiagEntry
    expect(typeof entryA?.snapshot).toBe('function')
    expect(typeof entryB?.snapshot).toBe('function')
    expect(entryA.snapshot()).toMatchObject({ tabId: 'tab-1', dirty: false })
    expect(entryB.snapshot()).toMatchObject({ tabId: 'tab-2', dirty: true })
    // 旧顶层 snapshot() 兼容读取：指向最近安装且仍存活的实例
    expect(typeof diag.snapshot).toBe('function')
    expect(diag.snapshot!()).toMatchObject({ tabId: 'tab-2', dirty: true })

    // 卸载 A：只删除 A 自己的 key；B 仍可读，顶层 snapshot 仍指向 B
    a.unmount()
    const afterA = diagWindow().__D2X_DRAFT_DIAG__ as Record<string, unknown> & { snapshot?: () => Record<string, unknown> }
    expect(afterA).toBeTruthy()
    expect(afterA['tab-1']).toBeUndefined()
    expect(afterA['tab-2']).toBeTruthy()
    expect((afterA['tab-2'] as DiagEntry).snapshot()).toMatchObject({ tabId: 'tab-2', dirty: true })
    expect(afterA.snapshot!()).toMatchObject({ tabId: 'tab-2', dirty: true })

    // 卸载 B：最后一个实例也清掉自己的 key，全局对象随之清理
    b.unmount()
    expect(diagWindow().__D2X_DRAFT_DIAG__).toBeUndefined()
  })

  it('先卸载最近安装的实例：另一个实例仍在，旧顶层 snapshot() 回退到存活实例', () => {
    const a = mountHost('A', false)
    const b = mountHost('B', true)
    b.unmount()
    const diag = diagWindow().__D2X_DRAFT_DIAG__ as Record<string, unknown> & { snapshot?: () => Record<string, unknown> }
    expect(diag).toBeTruthy()
    expect(diag['tab-1']).toBeTruthy()
    expect(diag['tab-2']).toBeUndefined()
    expect((diag['tab-1'] as DiagEntry).snapshot()).toMatchObject({ tabId: 'tab-1', dirty: false })
    expect(diag.snapshot!()).toMatchObject({ tabId: 'tab-1', dirty: false })
    a.unmount()
  })
})
