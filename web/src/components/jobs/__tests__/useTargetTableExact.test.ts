import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { TableInfo, TablePage } from '../../../api'
import type { TargetTablesFetcher } from '../../../lib/targetTableApi'
import { useTargetTableExact } from '../useTargetTableExact'

function row(name: string): TableInfo {
  return { schema: 'warehouses', name, kind: 'TABLE', rows: null }
}

function rows(start: number, count: number): TableInfo[] {
  return Array.from({ length: count }, (_, i) => row(`C_${String(start + i).padStart(4, '0')}`))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup(fetcher: TargetTablesFetcher, initial: { conn?: number; db?: string; value?: string } = {}) {
  const conn = ref(initial.conn ?? 3)
  const db = ref(initial.db ?? 'warehouses')
  const value = ref(initial.value ?? 'T_1800')
  const exact = useTargetTableExact({
    connId: () => conn.value,
    db: () => db.value,
    modelValue: () => value.value,
    fetcher,
  })
  return { conn, db, value, exact }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useTargetTableExact — checkExact 状态机', () => {
  it('checking → found：q=精确表名 / limit=50 / offset=0，且请求在途时状态为 checking', async () => {
    const pending = deferred<TablePage>()
    const fetcher = vi.fn<TargetTablesFetcher>(() => pending.promise)
    const { exact } = setup(fetcher)

    const p = exact.checkExact()

    expect(exact.exactState.value).toBe('checking')
    expect(exact.exactErr.value).toBe('')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith(3, 'warehouses', 'T_1800', 0, 50)

    pending.resolve({ total: 1, items: [row('t_1800')] })
    await p

    expect(exact.exactState.value).toBe('found')
    expect(exact.exactErr.value).toBe('')
  })

  it('当前值 trim 后再查询；空值 / 未就绪 → none 且不发请求', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 1, items: [row('T_9')] }))
    const { exact, value } = setup(fetcher)

    value.value = '  T_9  '
    await exact.checkExact()
    expect(fetcher).toHaveBeenCalledWith(3, 'warehouses', 'T_9', 0, 50)
    expect(exact.exactState.value).toBe('found')

    fetcher.mockClear()
    value.value = '   '
    await exact.checkExact()
    expect(exact.exactState.value).toBe('none')
    expect(exact.exactErr.value).toBe('')
    expect(fetcher).not.toHaveBeenCalled()

    const { exact: notReady, conn } = setup(fetcher, { value: 'T_9' })
    conn.value = 0
    await notReady.checkExact()
    expect(notReady.exactState.value).toBe('none')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('missing：翻完候选未命中 → missing', async () => {
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 0, items: [] }))
    const { exact } = setup(fetcher)

    await exact.checkExact()

    expect(exact.exactState.value).toBe('missing')
    expect(exact.exactErr.value).toBe('')
  })

  it('unknown：4 页后仍有候选 → unknown + 同名候选过多原因；重新检查成功后清空错误', async () => {
    let mode: 'many' | 'hit' = 'many'
    const fetcher = vi.fn<TargetTablesFetcher>(async (_c, _d, _q, offset) => {
      if (mode === 'hit') return { total: 1, items: [row('T_1800')] }
      return { total: 1000, items: rows(offset, 50) }
    })
    const { exact } = setup(fetcher)

    await exact.checkExact()

    expect(exact.exactState.value).toBe('unknown')
    expect(exact.exactErr.value).toBe('同名候选过多（共 1000 条），无法确认精确表名')
    expect(fetcher.mock.calls.map((c) => c[3])).toEqual([0, 50, 100, 150])

    mode = 'hit'
    await exact.checkExact()

    expect(exact.exactState.value).toBe('found')
    expect(exact.exactErr.value).toBe('')
  })

  it('请求异常 → unknown + 可读错误文案；recheck 恢复成功', async () => {
    let fail = true
    const fetcher = vi.fn<TargetTablesFetcher>(async () => {
      if (fail) throw new Error('网络失败')
      return { total: 1, items: [row('T_1800')] }
    })
    const { exact } = setup(fetcher)

    await exact.checkExact()
    expect(exact.exactState.value).toBe('unknown')
    expect(exact.exactErr.value).toBe('网络失败')

    fail = false
    await exact.checkExact()
    expect(exact.exactState.value).toBe('found')
    expect(exact.exactErr.value).toBe('')
  })

  it('并发 recheck：旧请求后返回时结果作废（序号过期）', async () => {
    const first = deferred<TablePage>()
    const second = deferred<TablePage>()
    const fetcher = vi
      .fn<TargetTablesFetcher>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
    const { exact } = setup(fetcher)

    const p1 = exact.checkExact()
    const p2 = exact.checkExact()

    second.resolve({ total: 1, items: [row('T_1800')] })
    await p2
    expect(exact.exactState.value).toBe('found')

    first.resolve({ total: 0, items: [] })
    await p1
    expect(exact.exactState.value).toBe('found')
    expect(exact.exactErr.value).toBe('')
  })
})

describe('useTargetTableExact — queueCheck / scheduleExact 防抖与作废', () => {
  it('queueCheck：立刻 checking、清旧错误；260ms 后才发请求', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 1, items: [row('T_1800')] }))
    const { exact } = setup(fetcher)
    exact.exactErr.value = '旧错误'

    exact.queueCheck(260)

    expect(exact.exactState.value).toBe('checking')
    expect(exact.exactErr.value).toBe('')
    expect(fetcher).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(259)
    expect(fetcher).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(exact.exactState.value).toBe('found')
  })

  it('重复 queueCheck 重置计时器，只发最后一次检查', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 0, items: [] }))
    const { exact, value } = setup(fetcher)

    exact.queueCheck(260)
    await vi.advanceTimersByTimeAsync(200)
    value.value = 'T_1801'
    exact.queueCheck(260)
    await vi.advanceTimersByTimeAsync(200)
    expect(fetcher).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][2]).toBe('T_1801')
    expect(exact.exactState.value).toBe('missing')
  })

  it('queueCheck 遇到空值 / 未就绪：回到 none 且不调度请求', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 0, items: [] }))
    const { exact, value, conn } = setup(fetcher)

    exact.queueCheck(260)
    expect(exact.exactState.value).toBe('checking')
    value.value = ''
    exact.queueCheck(260)
    expect(exact.exactState.value).toBe('none')
    await vi.advanceTimersByTimeAsync(500)
    expect(fetcher).not.toHaveBeenCalled()

    value.value = 'T_1800'
    conn.value = 0
    exact.queueCheck(260)
    expect(exact.exactState.value).toBe('none')
    await vi.advanceTimersByTimeAsync(500)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('值在请求在途时变化：旧请求结果作废，只认新值的检查', async () => {
    vi.useFakeTimers()
    const first = deferred<TablePage>()
    const fetcher = vi
      .fn<TargetTablesFetcher>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async () => ({ total: 1, items: [row('T_NEW')] }))
    const { exact, value } = setup(fetcher, { value: 'T_OLD' })

    exact.queueCheck(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][2]).toBe('T_OLD')
    expect(exact.exactState.value).toBe('checking')

    value.value = 'T_NEW'
    exact.queueCheck(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1][2]).toBe('T_NEW')
    expect(exact.exactState.value).toBe('found')

    // 旧值请求迟到：即使返回命中旧表，也不能改写新值的结果
    first.resolve({ total: 1, items: [row('T_OLD')] })
    await vi.advanceTimersByTimeAsync(0)
    expect(exact.exactState.value).toBe('found')
    expect(exact.exactErr.value).toBe('')
  })

  it('scheduleExact：延迟期间不改状态（挂载 / 选中后的语义），到期才进入 checking → found', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 1, items: [row('T_1800')] }))
    const { exact } = setup(fetcher)

    exact.scheduleExact(120)
    expect(exact.exactState.value).toBe('none')
    await vi.advanceTimersByTimeAsync(119)
    expect(exact.exactState.value).toBe('none')
    expect(fetcher).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(exact.exactState.value).toBe('found')
  })

  it('dispose：取消待执行计时器并作废在途检查', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<TargetTablesFetcher>(async () => ({ total: 1, items: [row('T_1800')] }))
    const { exact: scheduled } = setup(fetcher)
    scheduled.scheduleExact(50)
    scheduled.dispose()
    await vi.advanceTimersByTimeAsync(100)
    expect(fetcher).not.toHaveBeenCalled()

    const pending = deferred<TablePage>()
    const inflightFetcher = vi.fn<TargetTablesFetcher>(() => pending.promise)
    const { exact } = setup(inflightFetcher)
    const p = exact.checkExact()
    expect(exact.exactState.value).toBe('checking')
    exact.dispose()
    pending.resolve({ total: 1, items: [row('T_1800')] })
    await p
    expect(exact.exactState.value).toBe('checking')
  })
})
