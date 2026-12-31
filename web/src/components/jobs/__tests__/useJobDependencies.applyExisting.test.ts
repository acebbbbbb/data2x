/**
 * FE-12 回归：applyExisting 跨 await 一次性快照 (connId, db, tt, sourceKey) + 按表 key 单调序号；
 * loadMap 的 mapBusy 清理校验请求身份（resetDataCaches 后旧请求不得清掉新请求的 busy）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import type { ColumnInfo, ColumnMapOut } from '../../../api'
import { emptyDraft, newTableDraft } from '../../../lib/jobs'

const mocks = vi.hoisted(() => ({
  columns: vi.fn(),
  columnMap: vi.fn(),
  connsList: vi.fn(),
  schemas: vi.fn(),
  tables: vi.fn(),
  jobsList: vi.fn(),
  deps: vi.fn(),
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

async function waitFor(cond: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时：条件在限定时间内未满足')
    await new Promise((r) => setTimeout(r, 5))
  }
}

function col(name: string): ColumnInfo {
  return { name, data_type: 'VARCHAR', nullable: true, position: 1 }
}

function mapOut(...names: string[]): ColumnMapOut {
  return {
    columns: names.map((name) => ({
      name,
      source_type: 'NVARCHAR',
      doris_type: 'VARCHAR',
      nullable: false,
      key: false,
      comment: '',
    })),
    key_columns: [],
  }
}

function setup() {
  const draft = reactive({
    ...emptyDraft(),
    name: '任务A',
    source_conn_id: 1,
    target_conn_id: 9,
    target_db: 'warehouses',
  })
  const state = reactive({ disposed: false })
  const deps = useJobDependencies({
    draft,
    getSourceJob: () => null,
    getEffectiveJobId: () => 279,
    getSelfJobId: () => 279,
    isDisposed: () => state.disposed,
    isFormLocked: () => false,
    isBusy: () => false,
    isLoading: () => false,
    onNeedCreate: () => {},
    onDepsSavedOnly: async () => {},
  })
  return { draft, deps }
}

function existingRow(targetTable: string) {
  return {
    ...newTableDraft('SAPHANADB', 'ACDOCA'),
    target_table: targetTable,
    create_table: false,
    all_columns: false,
    columns: [{ src: 'STALE', dst: 'STALE', data_type: null }],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.columnMap.mockResolvedValue(mapOut('MANDT', 'BUKRS'))
  mocks.columns.mockResolvedValue([])
})

describe('FE-12 applyExisting 跨 await 序号 / 上下文快照', () => {
  it('第一次 columns 挂起期间改 target_db 并再次对齐：先返回第二次再返回第一次，第一次被丢弃且 mapBusy 正确', async () => {
    const { draft, deps } = setup()
    const row = existingRow('T_OLD')
    draft.tables.push(row)

    const first = deferred<ColumnInfo[]>()
    mocks.columns.mockImplementation((_conn: number, db: string, tt: string) => {
      if (db === 'warehouses' && tt === 'T_OLD') return first.promise
      return Promise.resolve([col('BUKRS')])
    })

    // 第一次对齐：源列 map 就绪后 columns 请求挂起
    const p1 = deps.applyExisting(row)
    await waitFor(() => mocks.columns.mock.calls.length === 1)
    expect(mocks.columns).toHaveBeenNthCalledWith(1, 9, 'warehouses', 'T_OLD')
    expect(deps.mapBusyOf(row)).toBe(false)

    // 期间用户改目标库并再次对齐（target_table 不变，考验 target_db 快照与序号）
    draft.target_db = 'newdb'
    const p2 = deps.applyExisting(row)
    await p2
    expect(mocks.columns).toHaveBeenNthCalledWith(2, 9, 'newdb', 'T_OLD')
    expect(row.columns).toEqual([{ src: 'BUKRS', dst: 'BUKRS', data_type: 'VARCHAR' }])
    expect(deps.exists['SAPHANADB.ACDOCA']).toMatchObject({ matched: 1, total: 2, missing: ['MANDT'] })
    expect(deps.mapBusyOf(row)).toBe(false)

    // 旧请求最后返回：不得覆盖新目标库的对齐结果
    first.resolve([col('MANDT'), col('BUKRS')])
    await p1
    expect(row.columns).toEqual([{ src: 'BUKRS', dst: 'BUKRS', data_type: 'VARCHAR' }])
    expect(deps.exists['SAPHANADB.ACDOCA']).toMatchObject({ matched: 1, total: 2, missing: ['MANDT'] })
    expect(deps.mapBusyOf(row)).toBe(false)
  })

  it('第一次 columns 挂起期间只改 target_table：旧请求返回后不得写 t.columns / exists', async () => {
    const { draft, deps } = setup()
    const row = existingRow('T_OLD')
    draft.tables.push(row)
    row.columns = []

    const first = deferred<ColumnInfo[]>()
    mocks.columns.mockImplementation((_conn: number, _db: string, tt: string) => {
      if (tt === 'T_OLD') return first.promise
      return Promise.resolve([col('MANDT')])
    })

    const p1 = deps.applyExisting(row)
    await waitFor(() => mocks.columns.mock.calls.length === 1)

    row.target_table = 'T_NEW'
    const p2 = deps.applyExisting(row)
    await p2
    expect(row.columns).toEqual([{ src: 'MANDT', dst: 'MANDT', data_type: 'VARCHAR' }])
    expect(deps.exists['SAPHANADB.ACDOCA']).toMatchObject({ matched: 1, total: 2, missing: ['BUKRS'] })

    first.resolve([col('MANDT'), col('BUKRS')])
    await p1
    expect(row.columns).toEqual([{ src: 'MANDT', dst: 'MANDT', data_type: 'VARCHAR' }])
    expect(deps.exists['SAPHANADB.ACDOCA']).toMatchObject({ matched: 1, total: 2, missing: ['BUKRS'] })
  })

  it('两次请求都挂起：第二次先返回并生效，第一次后返回仍被序号丢弃', async () => {
    const { draft, deps } = setup()
    const row = existingRow('T_OLD')
    draft.tables.push(row)

    const first = deferred<ColumnInfo[]>()
    const second = deferred<ColumnInfo[]>()
    let n = 0
    mocks.columns.mockImplementation(() => (++n === 1 ? first.promise : second.promise))

    const p1 = deps.applyExisting(row)
    await waitFor(() => mocks.columns.mock.calls.length === 1)
    row.target_table = 'T_NEW'
    const p2 = deps.applyExisting(row)
    await waitFor(() => mocks.columns.mock.calls.length === 2)

    second.resolve([col('BUKRS')])
    await p2
    expect(row.columns).toEqual([{ src: 'BUKRS', dst: 'BUKRS', data_type: 'VARCHAR' }])

    first.resolve([col('MANDT'), col('BUKRS')])
    await p1
    expect(row.columns).toEqual([{ src: 'BUKRS', dst: 'BUKRS', data_type: 'VARCHAR' }])
    expect(deps.exists['SAPHANADB.ACDOCA']).toMatchObject({ matched: 1, total: 2, missing: ['MANDT'] })
  })

  it('目标连接在 await 期间变化：旧连接请求丢弃', async () => {
    const { draft, deps } = setup()
    const row = existingRow('T_OLD')
    draft.tables.push(row)

    const first = deferred<ColumnInfo[]>()
    mocks.columns.mockImplementation((conn: number) => (conn === 9 ? first.promise : Promise.resolve([col('BUKRS')])))

    const p1 = deps.applyExisting(row)
    await waitFor(() => mocks.columns.mock.calls.length === 1)
    draft.target_conn_id = 10
    const p2 = deps.applyExisting(row)
    await p2
    expect(mocks.columns).toHaveBeenNthCalledWith(2, 10, 'warehouses', 'T_OLD')
    expect(row.columns).toEqual([{ src: 'BUKRS', dst: 'BUKRS', data_type: 'VARCHAR' }])

    first.resolve([col('MANDT'), col('BUKRS')])
    await p1
    expect(row.columns).toEqual([{ src: 'BUKRS', dst: 'BUKRS', data_type: 'VARCHAR' }])
  })
})

describe('FE-12 loadMap / mapBusy 请求身份', () => {
  it('resetDataCaches 后旧请求完成不得清掉新请求的 busy，也不得写回过期映射', async () => {
    const { draft, deps } = setup()
    const row = newTableDraft('SAPHANADB', 'ACDOCA')
    draft.tables.push(row)

    const g1 = deferred<ColumnMapOut>()
    const g2 = deferred<ColumnMapOut>()
    mocks.columnMap.mockReturnValueOnce(g1.promise).mockReturnValueOnce(g2.promise)

    const a = deps.loadMap(row)
    expect(deps.mapBusyOf(row)).toBe(true)
    expect(mocks.columnMap).toHaveBeenCalledTimes(1)

    // 缓存被重置：旧请求作废，busy 清空
    deps.resetDataCaches()
    expect(deps.mapBusyOf(row)).toBe(false)

    // 新请求开始
    const b = deps.loadMap(row)
    expect(mocks.columnMap).toHaveBeenCalledTimes(2)
    expect(deps.mapBusyOf(row)).toBe(true)

    // 旧请求先返回：不得写缓存，也不得清掉新请求的 busy
    g1.resolve(mapOut('OLD_COL'))
    await a
    expect(deps.mapBusyOf(row)).toBe(true)
    expect(deps.mapOf(row)).toEqual([])

    // 新请求返回：写缓存并清 busy
    g2.resolve(mapOut('NEW_COL'))
    await b
    expect(deps.mapBusyOf(row)).toBe(false)
    expect(deps.mapOf(row).map((c) => c.name)).toEqual(['NEW_COL'])
  })
})
