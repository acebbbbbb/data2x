/**
 * useJobDependencies 纯 composable 测试：请求并发/竞态（旧响应不覆盖新响应）、依赖状态机失败不丢原值、
 * 取消/卸载序号、字段映射并发去重与缓存、仅保存依赖的创建兜底。
 * 组件级加载/重试/保存跳过依赖的接线由 JobForm.test.ts 覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import type { ColumnMapOut, Job, JobDeps } from '../../../api'
import { emptyDraft, newTableDraft } from '../../../lib/jobs'

const mocks = vi.hoisted(() => ({
  connsList: vi.fn(),
  schemas: vi.fn(),
  tables: vi.fn(),
  columns: vi.fn(),
  jobsList: vi.fn(),
  deps: vi.fn(),
  columnMap: vi.fn(),
  saveDeps: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../../api', () => ({
  api: {
    conns: { list: mocks.connsList, schemas: mocks.schemas, tables: mocks.tables, columns: mocks.columns },
    jobs: { list: mocks.jobsList, deps: mocks.deps, columnMap: mocks.columnMap, saveDeps: mocks.saveDeps },
  },
}))

vi.mock('../../../lib/feedback', () => ({
  toast: mocks.toast,
  toastError: mocks.toastError,
}))

import { useJobDependencies } from '../useJobDependencies'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface SetupOptions {
  sourceJob?: Job | null
  effectiveJobId?: number | null
}

function setup(opts: SetupOptions = {}) {
  const draft = reactive({ ...emptyDraft(), name: '任务A', source_conn_id: 1, target_conn_id: 9, target_db: 'warehouses' })
  const state = reactive({ disposed: false, locked: false, busy: false, loading: false })
  const onNeedCreate = vi.fn()
  const onDepsSavedOnly = vi.fn(async () => {})
  const deps = useJobDependencies({
    draft,
    getSourceJob: () => opts.sourceJob ?? null,
    getEffectiveJobId: () => (opts.effectiveJobId === undefined ? 279 : opts.effectiveJobId),
    getSelfJobId: () => 279,
    isDisposed: () => state.disposed,
    isFormLocked: () => state.locked,
    isBusy: () => state.busy,
    isLoading: () => state.loading,
    onNeedCreate,
    onDepsSavedOnly,
  })
  return { draft, state, deps, onNeedCreate, onDepsSavedOnly }
}

const SAMPLE_JOB = { id: 279, name: 'ACDOCA 同步' } as unknown as Job
const jobDeps = (ids: number[]): JobDeps => ({
  job_id: 279,
  upstream: ids.map((id) => ({ id, name: `上游${id}` })),
  downstream: [],
})
const mapOut = (name: string): ColumnMapOut => ({
  columns: [{ name, source_type: 'NVARCHAR', doris_type: 'VARCHAR', nullable: false, key: false, comment: '' }],
  key_columns: [],
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.schemas.mockResolvedValue(['SAPHANADB'])
  mocks.tables.mockResolvedValue({ total: 0, items: [] })
  mocks.columns.mockResolvedValue([])
  mocks.deps.mockResolvedValue(jobDeps([]))
  mocks.columnMap.mockResolvedValue(mapOut('MANDT'))
  mocks.saveDeps.mockResolvedValue({ ok: true })
})

describe('useJobDependencies —— 并发竞态与取消', () => {
  it('Schema 并发：先发后到的旧响应不覆盖新请求结果，也不写入旧错误', async () => {
    const { deps } = setup()
    const p1 = deferred<string[]>()
    const p2 = deferred<string[]>()
    mocks.schemas.mockReturnValueOnce(p1.promise).mockReturnValueOnce(p2.promise)

    const d1 = deps.loadSchemas()
    const d2 = deps.loadSchemas()
    expect(mocks.schemas).toHaveBeenCalledTimes(2)
    expect(deps.schemasLoading.value).toBe(true)

    p2.resolve(['NEW_SCHEMA'])
    await d2
    expect(deps.schemas.value).toEqual(['NEW_SCHEMA'])
    expect(deps.schemasLoading.value).toBe(false)
    expect(deps.schemasError.value).toBe('')

    // 旧请求随后成功（或失败）都不得影响新结果
    p1.resolve(['OLD_SCHEMA'])
    await d1
    expect(deps.schemas.value).toEqual(['NEW_SCHEMA'])
    expect(deps.schemasError.value).toBe('')
  })

  it('上游依赖并发：只接受最后一次 loadDeps 的响应；旧响应晚到不覆盖 upstreamIds / baseline', async () => {
    const { deps } = setup({ sourceJob: SAMPLE_JOB })
    const p1 = deferred<JobDeps>()
    const p2 = deferred<JobDeps>()
    mocks.deps.mockReturnValueOnce(p1.promise).mockReturnValueOnce(p2.promise)

    const d1 = deps.loadDeps()
    const d2 = deps.loadDeps()
    expect(deps.depsState.value).toBe('loading')
    p2.resolve(jobDeps([101]))
    await d2
    expect(deps.upstreamIds.value).toEqual([101])
    expect(deps.depsBaseline.value).toEqual([101])
    expect(deps.depsState.value).toBe('loaded')

    p1.resolve(jobDeps([202, 203]))
    await d1
    expect(deps.upstreamIds.value).toEqual([101])
    expect(deps.depsBaseline.value).toEqual([101])
    expect(deps.depsState.value).toBe('loaded')
  })

  it('依赖读取失败：保留既有 upstreamIds、不把 baseline 置空为 []，进入 error 并给出可重试文案', async () => {
    const { deps } = setup({ sourceJob: SAMPLE_JOB })
    mocks.deps.mockResolvedValueOnce(jobDeps([101, 102])).mockRejectedValueOnce(new Error('boom'))

    await deps.loadDeps()
    expect(deps.depsState.value).toBe('loaded')
    expect(deps.upstreamIds.value).toEqual([101, 102])
    expect(deps.depsBaseline.value).toEqual([101, 102])

    await deps.loadDeps()
    expect(deps.depsState.value).toBe('error')
    expect(deps.depsErr.value).toBe('上游依赖读取失败：boom')
    expect(deps.upstreamIds.value).toEqual([101, 102])
    expect(deps.depsBaseline.value).toBeNull()
  })

  it('新建/复制无 sourceJob：loadDeps 直接 loaded+空基线，不请求 deps API', async () => {
    const { deps } = setup({ sourceJob: null })
    await deps.loadDeps()
    expect(mocks.deps).not.toHaveBeenCalled()
    expect(deps.upstreamIds.value).toEqual([])
    expect(deps.depsBaseline.value).toEqual([])
    expect(deps.depsState.value).toBe('loaded')
  })

  it('cancelPendingLoads（卸载）：随后落地的 schema / 依赖响应都因序号过期被丢弃', async () => {
    const { deps } = setup({ sourceJob: SAMPLE_JOB })
    const schemaGate = deferred<string[]>()
    const depsGate = deferred<JobDeps>()
    mocks.schemas.mockReturnValueOnce(schemaGate.promise)
    mocks.deps.mockReturnValueOnce(depsGate.promise)

    const s = deps.loadSchemas()
    const d = deps.loadDeps()
    deps.cancelPendingLoads()
    schemaGate.resolve(['STALE_SCHEMA'])
    depsGate.resolve(jobDeps([303]))
    await Promise.all([s, d])
    expect(deps.schemas.value).toEqual([])
    expect(deps.schemasLoading.value).toBe(true) // 被取消的请求不再写 loading=false（组件已卸载）
    expect(deps.upstreamIds.value).toEqual([])
    expect(deps.depsState.value).toBe('loading')
    expect(deps.depsErr.value).toBe('')
  })

  it('isDisposed=true（组件卸载后 resolve）：旧请求不再写入任何状态', async () => {
    const { state, deps } = setup({ sourceJob: SAMPLE_JOB })
    const gate = deferred<JobDeps>()
    mocks.deps.mockReturnValueOnce(gate.promise)
    const d = deps.loadDeps()
    state.disposed = true
    gate.resolve(jobDeps([404]))
    await d
    expect(deps.upstreamIds.value).toEqual([])
    expect(deps.depsBaseline.value).toBeNull()
    expect(deps.depsState.value).toBe('loading')
  })

  it('字段映射并发去重：同一表在途时重复 loadMap 只发一次请求；成功后命中缓存，force 才重新请求', async () => {
    const { draft, deps } = setup()
    const row = newTableDraft('SAPHANADB', 'ACDOCA')
    draft.tables.push(row)
    const gate = deferred<ColumnMapOut>()
    mocks.columnMap.mockReturnValueOnce(gate.promise)

    const a = deps.loadMap(row)
    const b = deps.loadMap(row)
    expect(mocks.columnMap).toHaveBeenCalledTimes(1)
    expect(deps.mapBusyOf(row)).toBe(true)
    gate.resolve(mapOut('MANDT'))
    await Promise.all([a, b])
    expect(deps.mapBusyOf(row)).toBe(false)
    expect(deps.mapOf(row).map((c) => c.name)).toEqual(['MANDT'])

    // 缓存命中：不重复请求
    await deps.loadMap(row)
    expect(mocks.columnMap).toHaveBeenCalledTimes(1)
    // force=true 才绕过缓存
    mocks.columnMap.mockResolvedValueOnce(mapOut('BUKRS'))
    await deps.loadMap(row, true)
    expect(mocks.columnMap).toHaveBeenCalledTimes(2)
    expect(deps.mapOf(row).map((c) => c.name)).toEqual(['BUKRS'])
  })
})

describe('useJobDependencies —— 重试保存依赖 / 状态复位', () => {
  it('仅保存依赖但任务还没有 id：走 onNeedCreate（完整保存），不调用 saveDeps', async () => {
    const { deps, onNeedCreate } = setup({ effectiveJobId: null })
    deps.depsState.value = 'loaded'
    await deps.retrySaveDeps()
    expect(onNeedCreate).toHaveBeenCalledTimes(1)
    expect(mocks.saveDeps).not.toHaveBeenCalled()
  })

  it('仅保存依赖：成功后推进 baseline、清 depsSaveErr/saveNotice、toast 并回调 onDepsSavedOnly', async () => {
    const { deps, onNeedCreate, onDepsSavedOnly } = setup({ effectiveJobId: 279 })
    deps.depsState.value = 'loaded'
    deps.depsBaseline.value = [101]
    deps.upstreamIds.value = [101, 102]
    deps.depsSaveErr.value = '上游依赖保存失败：旧错误'
    deps.saveNotice.value = '任务主体已保存，但上游依赖尚未保存：旧错误。可点「重试保存依赖」单独重试，不需要重新保存整个任务。'

    await deps.retrySaveDeps()
    expect(mocks.saveDeps).toHaveBeenCalledWith(279, [101, 102])
    expect(deps.depsBaseline.value).toEqual([101, 102])
    expect(deps.depsSaveErr.value).toBe('')
    expect(deps.saveNotice.value).toBe('')
    expect(mocks.toast).toHaveBeenCalledWith('上游依赖已保存', 'success')
    expect(onDepsSavedOnly).toHaveBeenCalledTimes(1)
    expect(deps.depsSaving.value).toBe(false)
    expect(onNeedCreate).not.toHaveBeenCalled()
  })

  it('仅保存依赖失败：保留 baseline 与 dirty、写入持久错误/提示，不调用 onDepsSavedOnly', async () => {
    const { deps, onDepsSavedOnly } = setup({ effectiveJobId: 279 })
    deps.depsState.value = 'loaded'
    deps.depsBaseline.value = [101]
    deps.upstreamIds.value = [101, 102]
    mocks.saveDeps.mockRejectedValueOnce(new Error('still down'))

    await deps.retrySaveDeps()
    expect(deps.depsBaseline.value).toEqual([101])
    expect(deps.upstreamIds.value).toEqual([101, 102])
    expect(deps.depsSaveErr.value).toBe('上游依赖保存失败：still down')
    expect(deps.saveNotice.value).toContain('任务主体已保存，但上游依赖仍未保存：still down')
    expect(mocks.toastError).toHaveBeenCalled()
    expect(onDepsSavedOnly).not.toHaveBeenCalled()
    expect(deps.depsSaving.value).toBe(false)
  })

  it('resetForInit：作废旧序号、状态机回 idle、baseline=null、upstreamIds 清空', () => {
    const { deps } = setup()
    deps.upstreamIds.value = [101]
    deps.depsBaseline.value = [101]
    deps.depsState.value = 'loaded'
    deps.resetForInit()
    expect(deps.depsState.value).toBe('idle')
    expect(deps.depsBaseline.value).toBeNull()
    expect(deps.upstreamIds.value).toEqual([])
  })
})
