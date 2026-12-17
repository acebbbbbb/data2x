// @vitest-environment happy-dom
/**
 * JobForm 组件级行为基线（JOBFORM-01）。
 *
 * 用真实 SFC + happy-dom + @vue/test-utils 挂载 JobForm；外部副作用（api / router / feedback /
 * 草稿恢复控制器）用 vi.mock 换成可控替身，只验证组件对外契约与保存/离开流程本身：
 * - props / emits / defineExpose / data-* 钩子；
 * - 新建 / 编辑 / 复制 / 页面 / 弹窗模式；
 * - 保存顺序（主体 → 依赖 → 试跑）、部分成功、重试、防重复提交、草稿回调参数；
 * - 校验错误映射与焦点；
 * - 依赖加载失败/重试与状态机；
 * - 离开确认（取消/确认/仅依赖 dirty）、beforeunload、保存期间保护、保存后解除；
 * - 草稿事件接线与卸载清理。
 *
 * 真实 IndexedDB / Web Locks / 跨标签页草稿恢复由 scripts/frontend_draft_recovery.mjs 回归，
 * 这里不重写也不模拟其规则，只断言 JobForm 调用了控制器的正确入口与参数。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Connection, Job } from '../../../api'
import type { JobSavedMeta } from '../../../lib/jobs'
import type { JobDraftRecoveryController } from '../../../lib/useJobDraftRecovery'
import { JobDraftBannerStub } from './stubs/JobDraftBannerStub'
import { SourceBrowserStub } from './stubs/SourceBrowserStub'

const mocks = vi.hoisted(() => ({
  connsList: vi.fn(),
  schemas: vi.fn(),
  tables: vi.fn(),
  columns: vi.fn(),
  jobsList: vi.fn(),
  deps: vi.fn(),
  columnMap: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  saveDeps: vi.fn(),
  run: vi.fn(),
  preview: vi.fn(),
  ddlPreview: vi.fn(),
  get: vi.fn(),
  push: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
  confirm: vi.fn(),
  copyText: vi.fn(),
}))

vi.mock('../../../api', () => ({
  api: {
    conns: {
      list: mocks.connsList,
      schemas: mocks.schemas,
      tables: mocks.tables,
      columns: mocks.columns,
    },
    jobs: {
      list: mocks.jobsList,
      deps: mocks.deps,
      columnMap: mocks.columnMap,
      create: mocks.create,
      update: mocks.update,
      saveDeps: mocks.saveDeps,
      run: mocks.run,
      preview: mocks.preview,
      ddlPreview: mocks.ddlPreview,
      get: mocks.get,
    },
  },
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
}))

vi.mock('../../../lib/feedback', () => ({
  toast: mocks.toast,
  toastError: mocks.toastError,
  confirmDialog: mocks.confirm,
}))

vi.mock('../../../clipboard', () => ({
  copyText: mocks.copyText,
}))

vi.mock('../../../lib/useJobDraftRecovery', async () => {
  const { computed, ref } = await import('vue')
  return {
    useJobDraftRecovery: vi.fn(() => {
      const lockState = ref('held')
      const state = ref('none')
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
        draftKey: computed(() => 'test:draft-key'),
        serverVersion: computed(() => ''),
        lockState,
        lockMode: ref('web-lock'),
        lockReason: ref(''),
        webLocksSupported: ref(true),
        tabId: ref('test-tab'),
        persistState: ref('clean'),
        writeRevision: ref(0),
        lockDiagnostics: vi.fn(() => ({
          tabId: 'test-tab',
          lockState: lockState.value,
          lockMode: 'web-lock',
          lockReason: '',
          heartbeatActive: false,
          pollActive: false,
          channelOpen: false,
          ownsLease: true,
          holdsWebLock: true,
          liveCoordinators: 1,
          persistState: 'clean',
          revision: 0,
          draftKey: 'test:draft-key',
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

import { useJobDraftRecovery } from '../../../lib/useJobDraftRecovery'
import JobForm from '../JobForm.vue'

// ── fixtures ──────────────────────────────────────────────────────────────────

function conn(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 1,
    name: 'HANA 主库',
    kind: 'hana',
    host: 'h',
    port: 39015,
    database: 'SAPHANADB',
    username: 'u',
    created_at: '',
    ...overrides,
  }
}

const CONNS: Connection[] = [
  conn(),
  conn({ id: 2, name: 'MySQL 源', kind: 'mysql', port: 3306, database: 'sap' }),
  conn({ id: 9, name: 'Doris 仓库', kind: 'doris', port: 8030, database: 'warehouses' }),
]

const SAMPLE_JOB: Job = {
  id: 279,
  name: 'ACDOCA 同步',
  source_conn_id: 1,
  target_conn_id: 9,
  target_db: 'warehouses',
  cron: '*/15 * * * *',
  enabled: true,
  parallelism: 4,
  verify_rows: true,
  notify: null,
  sla_minutes: 0,
  alert_after_fails: 3,
  tables: [
    {
      id: 7001,
      source_schema: 'SAPHANADB',
      source_table: 'ACDOCA',
      target_table: 'ACDOCA',
      columns: [],
      all_columns: true,
      create_table: true,
      where_condition: '',
      load_mode: 'full',
      slice_column: '',
      slice_days: 2,
      delete_before: true,
      link_table: '',
      link_col: '',
      link_self: '',
    },
  ],
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-02T00:00:00Z',
}

const UPSTREAM_JOB: Job = { ...SAMPLE_JOB, id: 101, name: '上游任务', tables: [] }
const THIRD_JOB: Job = { ...SAMPLE_JOB, id: 102, name: '另一个上游', tables: [] }

// ── helpers ───────────────────────────────────────────────────────────────────

interface JobFormExposed {
  save(andRun?: boolean): Promise<void>
  openPreview(): Promise<void>
  openDdl(): Promise<void>
  requestClose(): Promise<void>
  confirmLeave(targetPath?: string): Promise<boolean>
  snapshot(): string
  saving: boolean
  running: boolean
  busy: boolean
  formLocked: boolean
  draftEditable: boolean
  lockState: string
  persistState: string
  loading: boolean
  liveIssue: string
  isDirty: boolean
  bodyDirty: boolean
  depsDirty: boolean
  depsState: string
}

interface MountOptions {
  mode?: 'page' | 'dialog'
  job?: Job | null
  copyFrom?: Job | null
}

let wrapper: VueWrapper | null = null

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(cond: () => boolean, timeout = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时：条件在限定时间内未满足')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function draftController(): JobDraftRecoveryController {
  const call = vi.mocked(useJobDraftRecovery).mock.results.filter((r) => r.type === 'return').at(-1)
  if (!call) throw new Error('useJobDraftRecovery 尚未被调用')
  return call.value as unknown as JobDraftRecoveryController
}

function root() {
  if (!wrapper) throw new Error('wrapper 未挂载')
  return wrapper.find('[data-job-form]')
}

function vm(): JobFormExposed {
  if (!wrapper) throw new Error('wrapper 未挂载')
  return wrapper.vm as unknown as JobFormExposed
}

function mountForm(opts: MountOptions = {}): VueWrapper {
  wrapper = mount(JobForm, {
    props: {
      mode: opts.mode ?? 'page',
      job: opts.job ?? null,
      copyFrom: opts.copyFrom ?? null,
    },
    global: {
      stubs: {
        AppIcon: true,
        SourceBrowser: SourceBrowserStub,
        TableConfigCard: true,
        JobDraftBanner: JobDraftBannerStub,
        JobsModal: true,
      },
    },
    attachTo: document.body,
  })
  return wrapper
}

async function mountReady(opts: MountOptions = {}): Promise<VueWrapper> {
  const w = mountForm(opts)
  await waitFor(() => root().exists() && w.find('.jf-grid').exists(), 4000)
  await flushPromises()
  await nextTick()
  return w
}

function emittedSaved(): Array<[Job, JobSavedMeta]> {
  if (!wrapper) return []
  return wrapper.emitted('saved') as unknown as Array<[Job, JobSavedMeta]>
}

function emittedCloseCount(): number {
  return wrapper?.emitted('close')?.length ?? 0
}

function dispatchBeforeUnload(): BeforeUnloadEvent {
  const ev = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent
  window.dispatchEvent(ev)
  return ev
}

function installApiDefaults() {
  mocks.connsList.mockResolvedValue(CONNS)
  mocks.schemas.mockResolvedValue(['SAPHANADB', 'S'])
  mocks.jobsList.mockResolvedValue([SAMPLE_JOB, UPSTREAM_JOB, THIRD_JOB])
  mocks.deps.mockResolvedValue({ job_id: 279, upstream: [{ id: 101, name: '上游任务' }], downstream: [] })
  mocks.columnMap.mockResolvedValue({
    columns: [{ name: 'MANDT', source_type: 'NVARCHAR', doris_type: 'VARCHAR', nullable: false, key: true, comment: '' }],
    key_columns: ['MANDT'],
  })
  mocks.tables.mockResolvedValue({
    total: 1,
    items: [{ schema: 'SAPHANADB', name: 'ACDOCA', kind: 'TABLE', rows: 120 }],
  })
  mocks.columns.mockResolvedValue([])
  mocks.create.mockImplementation(async (payload: Record<string, unknown>) => ({
    id: 501,
    ...payload,
    created_at: '2026-12-17T00:00:00Z',
  }))
  mocks.update.mockImplementation(async (id: number, payload: Record<string, unknown>) => ({
    id,
    ...payload,
    created_at: SAMPLE_JOB.created_at,
  }))
  mocks.saveDeps.mockResolvedValue({ ok: true })
  mocks.run.mockResolvedValue({ ok: true, run_id: 1 })
  mocks.preview.mockResolvedValue([])
  mocks.ddlPreview.mockResolvedValue([])
  mocks.get.mockResolvedValue(SAMPLE_JOB)
  mocks.push.mockResolvedValue(undefined)
  mocks.confirm.mockResolvedValue(true)
  mocks.copyText.mockResolvedValue(true)
}

beforeEach(() => {
  vi.clearAllMocks()
  document.body.innerHTML = ''
  installApiDefaults()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  vi.useRealTimers()
})

// ── tests ─────────────────────────────────────────────────────────────────────

describe('JobForm 对外契约 + 保存基线', () => {
  it('新建（整页）：字段/校验/保存一次 create → 依赖不 PUT → emit(saved meta) → 草稿收尾 → 放行跳转；expose 契约齐全', async () => {
    const w = await mountReady({ mode: 'page' })
    const exposed = vm()

    // expose 契约（JobDialog / JobDesigner 依赖）
    expect(typeof exposed.save).toBe('function')
    expect(typeof exposed.openPreview).toBe('function')
    expect(typeof exposed.openDdl).toBe('function')
    expect(typeof exposed.requestClose).toBe('function')
    expect(typeof exposed.confirmLeave).toBe('function')
    expect(typeof exposed.snapshot).toBe('function')
    for (const key of ['saving', 'running', 'busy', 'formLocked', 'draftEditable', 'loading', 'isDirty', 'bodyDirty', 'depsDirty'] as const) {
      expect(typeof exposed[key]).toBe('boolean')
    }
    expect(exposed.depsState).toBe('loaded')
    expect(exposed.isDirty).toBe(false)
    expect(root().attributes('data-mode')).toBe('page')
    expect(root().attributes('data-deps-state')).toBe('loaded')
    expect(root().attributes('data-form-locked')).toBe('0')
    expect(w.find('.jf-actionbar').exists()).toBe(true)
    expect(w.find('[data-action="save"]').exists()).toBe(true)

    // 填任务名 + 选一张表（SourceBrowser 替身触发 pick）
    await w.find('input[maxlength="120"]').setValue('新建任务A')
    await w.find('[data-test-pick]').trigger('click')
    await nextTick()
    expect(w.find('.jf-chip-name').text()).toBe('SAPHANADB.ACDOCA')
    expect(root().attributes('data-dirty')).toBe('1')

    await exposed.save(false)
    await flushPromises()

    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.create).toHaveBeenCalledWith({
      name: '新建任务A',
      source_conn_id: 1,
      target_conn_id: 9,
      target_db: 'warehouses',
      cron: '*/15 * * * *',
      enabled: true,
      parallelism: 4,
      verify_rows: true,
      truncate_before: false,
      notify: null,
      sla_minutes: 0,
      alert_after_fails: 3,
      tables: [
        {
          source_schema: 'SAPHANADB',
          source_table: 'ACDOCA',
          target_table: 'ACDOCA',
          columns: [],
          all_columns: true,
          create_table: true,
          where_condition: null,
          load_mode: 'full',
          slice_column: null,
          slice_days: 2,
          delete_before: true,
          link_table: null,
          link_col: null,
          link_self: null,
          extra_cols: [],
        },
      ],
    })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.saveDeps).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()

    const saved = emittedSaved()
    expect(saved).toHaveLength(1)
    expect(saved[0][0].id).toBe(501)
    expect(saved[0][1]).toEqual({ ok: true, bodySaved: true, depsSaveOk: true, depsSkipped: false, runOk: true })

    const ctrl = draftController()
    expect(ctrl.handleBodySaved).toHaveBeenCalledTimes(1)
    expect(ctrl.handleBodySaved).toHaveBeenCalledWith({
      job: expect.objectContaining({ id: 501, name: '新建任务A' }),
      previousKey: 'test:draft-key',
      depsOk: true,
      depsSkipped: false,
      bodyDirtyAfter: false,
      depsDirtyAfter: false,
      runFailed: false,
    })
    expect(ctrl.markSaveFailed).not.toHaveBeenCalled()

    expect(mocks.push).toHaveBeenCalledWith('/jobs')
    expect(exposed.saving).toBe(false)
    expect(exposed.isDirty).toBe(false)
    expect(exposed.bodyDirty).toBe(false)
    expect(root().attributes('data-saving')).toBe('0')
    expect(root().attributes('data-dirty')).toBe('0')

    // 保存成功后离开保护解除：beforeunload 不拦、confirmLeave 直接放行且不弹确认
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)
    mocks.confirm.mockClear()
    await expect(exposed.confirmLeave('/jobs')).resolves.toBe(true)
    expect(mocks.confirm).not.toHaveBeenCalled()
  })

  it('编辑（弹窗）：update 带原表 id；无依赖改动不 PUT 依赖；不 router.push；emit meta 成功', async () => {
    const w = await mountReady({ mode: 'dialog', job: SAMPLE_JOB })
    expect(root().attributes('data-mode')).toBe('dialog')
    expect(w.find('.jf-actionbar').exists()).toBe(false)
    expect(w.find('input[maxlength="120"]').element).toHaveProperty('value', 'ACDOCA 同步')

    await w.find('input[maxlength="120"]').setValue('ACDOCA 同步（改）')
    await nextTick()
    expect(vm().bodyDirty).toBe(true)

    await vm().save(false)
    await flushPromises()

    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.create).not.toHaveBeenCalled()
    const [id, payload] = mocks.update.mock.calls[0] as [number, Record<string, unknown>]
    expect(id).toBe(279)
    expect(payload.name).toBe('ACDOCA 同步（改）')
    expect(payload.enabled).toBe(true)
    expect(payload.source_conn_id).toBe(1)
    expect(payload.target_conn_id).toBe(9)
    expect(payload.target_db).toBe('warehouses')
    expect(payload.tables).toEqual([
      {
        id: 7001,
        source_schema: 'SAPHANADB',
        source_table: 'ACDOCA',
        target_table: 'ACDOCA',
        columns: [],
        all_columns: true,
        create_table: true,
        where_condition: null,
        load_mode: 'full',
        slice_column: null,
        slice_days: 2,
        delete_before: true,
        link_table: null,
        link_col: null,
        link_self: null,
        extra_cols: [],
      },
    ])
    expect(mocks.saveDeps).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(emittedSaved()).toHaveLength(1)
    expect(emittedSaved()[0][1]).toEqual({ ok: true, bodySaved: true, depsSaveOk: true, depsSkipped: false, runOk: true })
    expect(emittedCloseCount()).toBe(0)
    expect(vm().bodyDirty).toBe(false)
    expect(draftController().handleBodySaved).toHaveBeenCalledWith(
      expect.objectContaining({ depsOk: true, depsSkipped: false, bodyDirtyAfter: false, depsDirtyAfter: false, runFailed: false }),
    )
  })

  it('复制（弹窗）：副本命名/停用/不复制表 id；不复制原依赖；保存走 create 且不跳转', async () => {
    const w = await mountReady({ mode: 'dialog', copyFrom: SAMPLE_JOB })
    const nameInput = w.find('input[maxlength="120"]')
    expect(nameInput.element).toHaveProperty('value', 'ACDOCA 同步 · 副本')
    const enabledBox = w.find('input[type="checkbox"]')
    expect((enabledBox.element as HTMLInputElement).checked).toBe(false)
    expect(vm().depsState).toBe('loaded')
    expect(vm().depsDirty).toBe(false)

    await vm().save(false)
    await flushPromises()

    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.update).not.toHaveBeenCalled()
    const payload = mocks.create.mock.calls[0][0] as { name: string; enabled: boolean; tables: Array<Record<string, unknown>> }
    expect(payload.name).toBe('ACDOCA 同步 · 副本')
    expect(payload.enabled).toBe(false)
    expect(payload.tables).toHaveLength(1)
    expect(payload.tables[0].id).toBeUndefined()
    expect(payload.tables[0].source_table).toBe('ACDOCA')
    expect(mocks.saveDeps).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(emittedSaved()).toHaveLength(1)
    expect(emittedSaved()[0][1].ok).toBe(true)
    expect(vm().isDirty).toBe(false)
  })
})

describe('JobForm 校验 / 保存竞态 / 部分成功', () => {
  it('校验错误映射与聚焦：空新建保存不发请求，横幅列出问题并聚焦 name；并行度错误也映射到对应输入框', async () => {
    const w = await mountReady({ mode: 'page' })
    await vm().save(false)
    expect(mocks.create).not.toHaveBeenCalled()
    const banner = w.find('[data-form-banner]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('还有 2 项没填完 / 需要修正')
    expect(banner.text()).toContain('任务名不能为空')
    expect(banner.text()).toContain('还没有选表：至少选择一张源表作为主表')
    expect(document.activeElement).toBe(w.find('input[maxlength="120"]').element)

    // 修正 name + 选表，再把并行度设为非法值：校验应映射到 parallelInput 并聚焦
    await w.find('input[maxlength="120"]').setValue('新建任务A')
    await w.find('[data-test-pick]').trigger('click')
    await nextTick()
    const parallel = w.find('input[type="number"][max="32"]')
    await parallel.setValue('99')
    await nextTick()
    expect(vm().liveIssue).toBe('并行度需为 1–32 的整数')

    await vm().save(false)
    expect(mocks.create).not.toHaveBeenCalled()
    expect(w.find('[data-form-banner]').text()).toContain('并行度需为 1–32 的整数')
    expect(document.activeElement).toBe(parallel.element)

    // 修好后 liveIssue 清空、横幅消失，保存可继续
    await parallel.setValue('4')
    await nextTick()
    expect(vm().liveIssue).toBe('')
    expect(w.find('[data-form-banner]').exists()).toBe(false)
    await vm().save(false)
    await flushPromises()
    expect(mocks.create).toHaveBeenCalledTimes(1)
  })

  it('保存期间：重复提交/保存并试跑被忽略、表单锁定、beforeunload 拦截、confirmLeave 拒绝；完成后解除', async () => {
    const w = await mountReady({ mode: 'page' })
    await w.find('input[maxlength="120"]').setValue('竞态任务')
    await w.find('[data-test-pick]').trigger('click')
    await nextTick()

    const gate = deferred<Job>()
    mocks.create.mockReturnValueOnce(gate.promise)
    const p = vm().save(false)
    await waitFor(() => mocks.create.mock.calls.length === 1)
    await nextTick()

    expect(vm().saving).toBe(true)
    expect(vm().busy).toBe(true)
    expect(vm().formLocked).toBe(true)
    expect(root().attributes('data-saving')).toBe('1')
    expect(root().attributes('data-form-locked')).toBe('1')
    expect(w.find('[data-action="save"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-action="save-run"]').attributes('disabled')).toBeDefined()

    // 重复提交（包括切换成保存并试跑）必须在入口被 busy 拦住
    await vm().save(false)
    await vm().save(true)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.run).not.toHaveBeenCalled()

    // 保存期间刷新 / 关闭：beforeunload 必须拦截；离开确认直接拒绝且不弹 confirm
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)
    mocks.toast.mockClear()
    mocks.confirm.mockClear()
    await expect(vm().confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.toast).toHaveBeenCalledWith('正在保存，请稍候再离开', 'info')
    expect(mocks.confirm).not.toHaveBeenCalled()

    gate.resolve({ ...SAMPLE_JOB, id: 501, name: '竞态任务', tables: [] })
    await p
    await flushPromises()
    expect(emittedSaved()).toHaveLength(1)
    expect(vm().saving).toBe(false)
    expect(vm().busy).toBe(false)
    expect(root().attributes('data-saving')).toBe('0')
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)
  })

  it('主体保存成功 + 依赖保存失败：保留主体、持久提示、不跳转、不误报 run/save 失败；重试只 PUT 依赖并清除 dirty', async () => {
    const w = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'loaded')

    const cb = w.find('input[data-upstream-id="102"]')
    expect(cb.exists()).toBe(true)
    ;(cb.element as HTMLInputElement).checked = true
    await cb.trigger('change')
    await nextTick()
    expect(vm().bodyDirty).toBe(false)
    expect(vm().depsDirty).toBe(true)

    mocks.saveDeps.mockRejectedValueOnce(new Error('deps down'))
    await vm().save(false)
    await flushPromises()

    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.saveDeps).toHaveBeenCalledTimes(1)
    expect(mocks.saveDeps).toHaveBeenCalledWith(279, [101, 102])
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()

    // 主体已保存 / 依赖失败 分项反馈：不能显示成主体保存失败，也不能显示成启动运行失败
    expect(emittedSaved()).toHaveLength(1)
    expect(emittedSaved()[0][1]).toEqual({ ok: false, bodySaved: true, depsSaveOk: false, depsSkipped: false, runOk: true })
    const bannerText = w.find('[data-form-banner]').text()
    expect(bannerText).toContain('任务主体已保存，依赖尚未完成')
    expect(bannerText).not.toContain('保存没有成功')
    expect(bannerText).not.toContain('启动运行失败')
    expect(w.find('[data-save-notice]').text()).toContain('任务主体已保存，但上游依赖尚未保存：deps down')
    expect(w.find('[data-deps-save-error]').text()).toContain('上游依赖保存失败：deps down')
    expect(w.find('[data-run-error]').exists()).toBe(false)
    expect(vm().bodyDirty).toBe(false)
    expect(vm().depsDirty).toBe(true)
    expect(root().attributes('data-deps-dirty')).toBe('1')

    const ctrl = draftController()
    expect(ctrl.handleBodySaved).toHaveBeenCalledWith(
      expect.objectContaining({
        job: expect.objectContaining({ id: 279 }),
        depsOk: false,
        depsSkipped: false,
        bodyDirtyAfter: false,
        depsDirtyAfter: true,
        runFailed: false,
      }),
    )
    expect(ctrl.handleDepsSavedOnly).not.toHaveBeenCalled()

    // 重试保存依赖：只 PUT 依赖，不重存任务主体
    const retry = w.find('[data-deps-action="retry-save"]')
    expect(retry.exists()).toBe(true)
    expect(retry.text()).toBe('重试保存依赖')
    await retry.trigger('click')
    await waitFor(() => mocks.saveDeps.mock.calls.length === 2)
    await flushPromises()
    expect(mocks.saveDeps.mock.calls[1]).toEqual([279, [101, 102]])
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('上游依赖已保存', 'success')
    expect(ctrl.handleDepsSavedOnly).toHaveBeenCalledTimes(1)
    expect(vm().depsDirty).toBe(false)
    expect(vm().isDirty).toBe(false)
    expect(w.find('[data-deps-save-error]').exists()).toBe(false)
    expect(w.find('[data-save-notice]').exists()).toBe(false)
    expect(w.find('[data-deps-action="retry-save"]').exists()).toBe(false)
    // 重试路径本身不重新 emit saved / 不跳转（与原行为一致）
    expect(emittedSaved()).toHaveLength(1)
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('保存并试跑：主体保存成功但 run 失败 → runErr，不重存、不跳转，meta.runOk=false 且草稿 runFailed=true', async () => {
    const w = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'loaded')
    mocks.run.mockRejectedValueOnce(new Error('runner busy'))

    await vm().save(true)
    await flushPromises()

    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.saveDeps).not.toHaveBeenCalled()
    expect(mocks.run).toHaveBeenCalledTimes(1)
    expect(mocks.run).toHaveBeenCalledWith(279)
    expect(mocks.push).not.toHaveBeenCalled()

    expect(emittedSaved()).toHaveLength(1)
    expect(emittedSaved()[0][1]).toEqual({ ok: false, bodySaved: true, depsSaveOk: true, depsSkipped: false, runOk: false })
    const bannerText = w.find('[data-form-banner]').text()
    expect(bannerText).toContain('启动运行失败（任务主体已保存）')
    expect(bannerText).not.toContain('保存没有成功')
    expect(w.find('[data-run-error]').text()).toContain('任务已保存，但启动运行失败：runner busy')
    expect(w.find('[data-save-notice]').exists()).toBe(false)
    expect(vm().isDirty).toBe(false)
    expect(vm().bodyDirty).toBe(false)
    expect(draftController().handleBodySaved).toHaveBeenCalledWith(
      expect.objectContaining({ depsOk: true, depsSkipped: false, bodyDirtyAfter: false, depsDirtyAfter: false, runFailed: true }),
    )
  })

  it('依赖读取失败：保留 error 状态与禁用；保存主体跳过依赖 PUT 并提示；重试读取成功后恢复可编辑且清除跳过提示', async () => {
    mocks.deps.mockRejectedValueOnce(new Error('deps down'))
    const w = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'error')

    expect(vm().depsState).toBe('error')
    expect(w.find('[data-deps-error]').text()).toContain('上游依赖读取失败：deps down')
    expect(w.find('input[data-upstream-id="101"]').attributes('disabled')).toBeDefined()
    expect(w.find('input[data-upstream-id="102"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-deps-action="retry-save"]').exists()).toBe(false)

    await w.find('input[maxlength="120"]').setValue('ACDOCA 同步（改）')
    await nextTick()
    await vm().save(false)
    await flushPromises()

    // 主体保存成功；依赖未读取成功 → 绝不 PUT []，也不允许跳转
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.saveDeps).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(emittedSaved()).toHaveLength(1)
    expect(emittedSaved()[0][1]).toEqual({ ok: false, bodySaved: true, depsSaveOk: true, depsSkipped: true, runOk: true })
    expect(w.find('[data-save-notice]').text()).toContain(
      '任务主体已保存，但上游依赖读取失败，本次没有改动依赖关系。请先在「上游依赖」里点「重试读取依赖」，读取成功后再确认依赖。',
    )
    expect(w.find('[data-deps-error]').exists()).toBe(true)
    expect(draftController().handleBodySaved).toHaveBeenCalledWith(
      expect.objectContaining({ depsOk: true, depsSkipped: true, bodyDirtyAfter: false, depsDirtyAfter: false, runFailed: false }),
    )
    expect(vm().bodyDirty).toBe(false)

    // 读取重试成功：error 清空、选项恢复、原 upstream 101 勾选，依赖回到干净基线
    await w.find('[data-deps-action="retry-load"]').trigger('click')
    await waitFor(() => root().attributes('data-deps-state') === 'loaded')
    await flushPromises()
    await nextTick()
    expect(mocks.deps).toHaveBeenCalledTimes(2)
    expect(w.find('[data-deps-error]').exists()).toBe(false)
    const cb101 = w.find('input[data-upstream-id="101"]')
    expect(cb101.attributes('disabled')).toBeUndefined()
    expect((cb101.element as HTMLInputElement).checked).toBe(true)
    expect((w.find('input[data-upstream-id="102"]').element as HTMLInputElement).checked).toBe(false)
    expect(vm().depsDirty).toBe(false)
    expect(vm().isDirty).toBe(false)
    expect(w.find('[data-save-notice]').exists()).toBe(false)
  })
})

describe('JobForm 离开保护 / 草稿接线 / 卸载清理', () => {
  it('离开确认：取消不丢表单并恢复焦点；确认才 discardDraftForLeave；主体+依赖 / 仅依赖 dirty 文案区分；requestClose 走同一 policy', async () => {
    const w = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'loaded')
    const ctrl = draftController()
    const nameInput = w.find('input[maxlength="120"]')
    await nameInput.setValue('未保存变更')
    await nextTick()
    ;(nameInput.element as HTMLInputElement).focus()
    await nextTick()

    vi.mocked(ctrl.flushDraft).mockClear()
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(vm().confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
      title: '放弃未保存的修改？',
      message: '表单里有还没保存的修改，离开后会丢失。',
      confirmText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    })
    expect((mocks.confirm.mock.calls[0][0] as { detail: string }).detail).toContain('任务「未保存变更」· 已修改，未保存')
    expect(ctrl.flushDraft).toHaveBeenCalled()
    expect(ctrl.discardForLeave).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(nameInput.element)

    // 再改依赖 → 主体 + 依赖都 dirty：确认文案要明确两项
    const cb = w.find('input[data-upstream-id="102"]')
    ;(cb.element as HTMLInputElement).checked = true
    await cb.trigger('change')
    await nextTick()
    expect(vm().bodyDirty).toBe(true)
    expect(vm().depsDirty).toBe(true)
    mocks.confirm.mockResolvedValueOnce(false)
    await expect(vm().confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm.mock.calls[1][0]).toMatchObject({
      message: '表单和上游依赖都有还没保存的修改，离开后会丢失。',
    })
    expect((mocks.confirm.mock.calls[1][0] as { detail: string }).detail).toContain('任务「未保存变更」· 任务主体与上游依赖未保存')

    // 用户确认放弃 → 调 discardDraftForLeave 并允许离开
    mocks.confirm.mockResolvedValueOnce(true)
    await expect(vm().confirmLeave('/jobs')).resolves.toBe(true)
    expect(ctrl.discardForLeave).toHaveBeenCalledTimes(1)

    // requestClose：取消不发 close；确认后整页模式放行一次并 emit close
    mocks.confirm.mockResolvedValueOnce(false)
    await vm().requestClose()
    expect(emittedCloseCount()).toBe(0)
    mocks.confirm.mockResolvedValueOnce(true)
    await vm().requestClose()
    expect(emittedCloseCount()).toBe(1)
  })

  it('仅依赖 dirty 时的离开文案：不误报任务主体有修改', async () => {
    const w = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'loaded')
    const cb = w.find('input[data-upstream-id="102"]')
    ;(cb.element as HTMLInputElement).checked = true
    await cb.trigger('change')
    await nextTick()
    expect(vm().bodyDirty).toBe(false)
    expect(vm().depsDirty).toBe(true)

    mocks.confirm.mockResolvedValueOnce(false)
    await expect(vm().confirmLeave('/jobs')).resolves.toBe(false)
    expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
      title: '放弃未保存的修改？',
      message: '上游依赖的修改还没保存，离开后这次改动会丢失。',
      detail: '任务「ACDOCA 同步」· 上游依赖未保存',
    })
  })

  it('保存成功后的 leave allowance：跳转挂起时路由守卫可无确认消费一次；push 完成后 allowance 已清除（不会永久放行）', async () => {
    const w = await mountReady({ mode: 'page' })
    await w.find('input[maxlength="120"]').setValue('放行一次性')
    await w.find('[data-test-pick]').trigger('click')
    await nextTick()
    const ctrl = draftController()
    const pushGate = deferred<void>()
    mocks.push.mockReturnValueOnce(pushGate.promise)

    const savePromise = vm().save(false)
    await waitFor(() => mocks.push.mock.calls.length === 1)
    expect(mocks.push).toHaveBeenCalledWith('/jobs')
    // 保存仍在等待 router.push；saving 仍为 true，但一次性 allowance 先于 busy 检查生效：
    // 紧接着的守卫调用不弹确认、不 flush（若没有 allowance，会先命中 busy 拒绝并 toast）。
    expect(vm().saving).toBe(true)
    mocks.toast.mockClear()
    mocks.confirm.mockClear()
    vi.mocked(ctrl.flushDraft).mockClear()
    await expect(vm().confirmLeave('/jobs')).resolves.toBe(true)
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(vi.mocked(ctrl.flushDraft)).not.toHaveBeenCalled()

    // 路由完成 → save finally 清理 allowance → 后续离开不再享受“一次性放行”（clean 表单走正常 flush）
    pushGate.resolve()
    await savePromise
    await flushPromises()
    expect(vm().saving).toBe(false)
    expect(vm().isDirty).toBe(false)
    vi.mocked(ctrl.flushDraft).mockClear()
    await expect(vm().confirmLeave('/jobs')).resolves.toBe(true)
    expect(vi.mocked(ctrl.flushDraft)).toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
  })

  it('草稿事件接线：表单变化触发 onFormChanged、focusout/pagehide 立即 flush、Banner 事件转发、卸载 cleanup 且移除 beforeunload', async () => {
    const w = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'loaded')
    const ctrl = draftController()

    vi.mocked(ctrl.onFormChanged).mockClear()
    await w.find('input[maxlength="120"]').setValue('ACDOCA 同步（草稿）')
    await nextTick()
    expect(ctrl.onFormChanged).toHaveBeenCalled()

    vi.mocked(ctrl.flushDraft).mockClear()
    await w.find('[data-job-form]').trigger('focusout')
    await nextTick()
    expect(ctrl.flushDraft).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('pagehide'))
    await nextTick()
    expect(vi.mocked(ctrl.flushDraft).mock.calls.length).toBeGreaterThanOrEqual(2)

    // JobDraftBanner 的恢复 / 丢弃 / 加载服务端 / 忽略告警 事件直接转发到草稿控制器
    await w.find('[data-banner-restore]').trigger('click')
    expect(ctrl.restore).toHaveBeenCalledTimes(1)
    await w.find('[data-banner-discard]').trigger('click')
    expect(ctrl.discard).toHaveBeenCalledTimes(1)
    await w.find('[data-banner-load-server]').trigger('click')
    expect(ctrl.loadServer).toHaveBeenCalledTimes(1)
    await w.find('[data-banner-dismiss-warning]').trigger('click')
    expect(ctrl.dismissWarning).toHaveBeenCalledTimes(1)
    await w.find('[data-banner-dismiss]').trigger('click')
    expect(ctrl.dismissRestored).toHaveBeenCalledTimes(1)

    // 卸载前 dirty 时 beforeunload 应拦截；卸载后监听器必须移除，cleanup 必须调用
    expect(vm().isDirty).toBe(true)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)
    w.unmount()
    wrapper = null
    expect(ctrl.cleanup).toHaveBeenCalledTimes(1)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)
  })

  it('卸载时仍有挂起的字段映射请求：resolve 后不抛错、不产生额外副作用；cleanup 正常执行', async () => {
    const gate = deferred<{ columns: []; key_columns: string[] }>()
    mocks.columnMap.mockReturnValueOnce(gate.promise)
    const w = await mountReady({ mode: 'page' })
    await w.find('[data-test-pick]').trigger('click')
    await waitFor(() => mocks.columnMap.mock.calls.length === 1)
    const ctrl = draftController()
    expect(w.find('.jf-chip-name').text()).toBe('SAPHANADB.ACDOCA')
    const app = w.find('[data-job-form]').element
    w.unmount()
    wrapper = null
    gate.resolve({ columns: [], key_columns: [] })
    await flushPromises()
    await nextTick()
    expect(ctrl.cleanup).toHaveBeenCalledTimes(1)
    expect(mocks.columnMap).toHaveBeenCalledTimes(1)
    expect(document.body.contains(app)).toBe(false)
  })

  it('草稿 host 接线：getDeps 规范化（去重+升序）、依赖未读取成功时返回 null（不把未知当清空）', async () => {
    // 正常读取：乱序勾选后 host.getDeps() 仍返回升序规范集合（与草稿快照/保存 payload 口径一致）
    const w = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'loaded')
    const cb102 = w.find('input[data-upstream-id="102"]')
    ;(cb102.element as HTMLInputElement).checked = true
    await cb102.trigger('change')
    const cb101 = w.find('input[data-upstream-id="101"]')
    ;(cb101.element as HTMLInputElement).checked = false
    await cb101.trigger('change')
    ;(cb101.element as HTMLInputElement).checked = true
    await cb101.trigger('change')
    await nextTick()
    const host = vi.mocked(useJobDraftRecovery).mock.calls.at(-1)?.[0]
    expect(host?.getDeps()).toEqual([101, 102])
    w.unmount()
    wrapper = null

    // 依赖读取失败：host.getDeps() 必须是 null（草稿不写依赖，保存也不覆盖服务端依赖）
    mocks.deps.mockRejectedValueOnce(new Error('deps down'))
    const w2 = await mountReady({ mode: 'page', job: SAMPLE_JOB })
    await waitFor(() => root().attributes('data-deps-state') === 'error')
    const host2 = vi.mocked(useJobDraftRecovery).mock.calls.at(-1)?.[0]
    expect(host2?.getDeps()).toBeNull()
    w2.unmount()
    wrapper = null
  })

  it('非写入实例（lockState=blocked）：formLocked=1、输入禁用、save 只提示不写服务器；恢复 held 后可编辑', async () => {
    const w = await mountReady({ mode: 'dialog', job: SAMPLE_JOB })
    const ctrl = draftController()
    ctrl.lockState.value = 'blocked'
    await nextTick()
    expect(vm().draftEditable).toBe(false)
    expect(vm().formLocked).toBe(true)
    expect(root().attributes('data-form-locked')).toBe('1')
    expect(w.find('input[maxlength="120"]').attributes('disabled')).toBeDefined()
    mocks.toast.mockClear()
    await vm().save(false)
    expect(mocks.toast).toHaveBeenCalledWith('当前标签页为只读（此任务正在其他标签页编辑或被接管），请先接管编辑权', 'info')
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()

    ctrl.lockState.value = 'held'
    await nextTick()
    expect(vm().draftEditable).toBe(true)
    expect(vm().formLocked).toBe(false)
    expect(root().attributes('data-form-locked')).toBe('0')
    expect(w.find('input[maxlength="120"]').attributes('disabled')).toBeUndefined()
  })
})
