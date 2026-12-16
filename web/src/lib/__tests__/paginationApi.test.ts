import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiHttpError,
  api,
  isAbortError,
  isSourceUnavailableError,
  type HistoryItem,
  type Job,
  type RunRow,
} from '../../api'
import {
  ListQueryError,
  encodeCursor,
  listQueryFingerprint,
  type PageResponse,
} from '../listPagination'

type FetchCall = { url: URL; init: RequestInit | undefined }

function mockFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const call = { url: new URL(raw, 'http://127.0.0.1'), init }
    calls.push(call)
    return handler(call)
  })
  vi.stubGlobal('fetch', fn)
  return { fn, calls }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const job: Job = {
  id: 7,
  name: '订单同步',
  source_conn_id: 2,
  target_conn_id: 3,
  target_db: 'WH',
  enabled: true,
  parallelism: 1,
  verify_rows: false,
  tables: [],
  created_at: '2026-12-01T10:00:00+08:00',
  updated_at: '2026-12-16T18:40:00+08:00',
}

const historyItem: HistoryItem = {
  kind: 'table',
  id: 1885,
  job_id: 279,
  name: '补·ACDOCA',
  status: 'SUCCEEDED',
  total: 1,
  ok: 1,
  failed: 0,
  started_at: '2026-11-27T08:34:07+08:00',
  finished_at: '2026-11-27T08:34:43+08:00',
}

const runRow: RunRow = {
  id: 1885,
  job_id: 279,
  job_name: '补·ACDOCA',
  trigger: 'manual',
  status: 'SUCCEEDED',
  total_tables: 1,
  ok_tables: 1,
  failed_tables: 0,
  started_at: '2026-11-27T08:34:07+08:00',
  finished_at: '2026-11-27T08:34:43+08:00',
  message: null,
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('api.jobs.listCursor — 新 cursor 查询与 envelope 校验', () => {
  it('用 buildJobsQuery 生成 pagination=cursor / keyword / status / source_id / mode / sort / order', async () => {
    const { calls } = mockFetch(() =>
      json({ items: [job], next_cursor: 'next-1', has_more: true, total: 42 }),
    )
    const controller = new AbortController()
    const page = await api.jobs.listCursor(
      { keyword: '订单', status: 'failed', source: 7, mode: 'slice', sort: 'tables', order: 'desc', limit: 25 },
      { signal: controller.signal },
    )

    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]
    expect(url.pathname).toBe('/api/jobs')
    expect([...url.searchParams.keys()]).toEqual([
      'pagination', 'limit', 'keyword', 'status', 'source_id', 'mode', 'sort', 'order',
    ])
    expect(url.searchParams.get('pagination')).toBe('cursor')
    expect(url.searchParams.get('limit')).toBe('25')
    expect(url.searchParams.get('keyword')).toBe('订单')
    expect(url.searchParams.get('status')).toBe('failed')
    expect(url.searchParams.get('source_id')).toBe('7')
    expect(url.searchParams.get('mode')).toBe('slice')
    expect(url.searchParams.get('sort')).toBe('tables')
    expect(url.searchParams.get('order')).toBe('desc')
    expect(init?.signal).toBe(controller.signal)
    expect(init?.credentials).toBe('include')

    expect(page.legacy).toBeUndefined()
    expect(page.items).toEqual([job])
    expect(page.next_cursor).toBe('next-1')
    expect(page.has_more).toBe(true)
    expect(page.total).toBe(42)
  })

  it('旧后端返回裸数组时包装为 legacy:true（has_more=false 不代表末页）', async () => {
    mockFetch(() => json([job]))
    const page = await api.jobs.listCursor({ limit: 24, status: 'enabled' })
    expect(page.legacy).toBe(true)
    expect(page.items).toEqual([job])
    expect(page.has_more).toBe(false)
    expect(page.next_cursor).toBeNull()
    expect(page.total).toBeNull()
  })

  it('新 envelope 不合法（has_more=true 但无 next_cursor）抛 ListQueryError', async () => {
    mockFetch(() => json({ items: [], has_more: true, next_cursor: null, total: 0 }))
    await expect(api.jobs.listCursor({})).rejects.toBeInstanceOf(ListQueryError)
  })

  it('筛选变化后的旧 cursor 被 builder 丢弃，不会发出不匹配的游标', async () => {
    const { calls } = mockFetch(() => json({ items: [], has_more: false, next_cursor: null, total: 0 }))
    const stale = encodeCursor({
      v: 1,
      endpoint: 'jobs',
      sort: 'updated_at',
      order: 'desc',
      fp: listQueryFingerprint({ endpoint: 'jobs', limit: 50, keyword: '', status: 'all', sort: 'updated_at', order: 'desc', source: 'all', mode: 'all' }),
      key: ['2026-12-16T18:40:00+08:00', 279],
    })
    await api.jobs.listCursor({ keyword: '别的词', cursor: stale })
    expect(calls[0].url.searchParams.has('cursor')).toBe(false)
  })

  it('合法且匹配的 cursor 原样发出', async () => {
    const { calls } = mockFetch(() => json({ items: [], has_more: false, next_cursor: null, total: 0 }))
    const filters = { limit: 24, keyword: '订单', status: 'failed' as const, source: 7, mode: 'slice' as const, sort: 'tables' as const, order: 'desc' as const }
    const normalized = { endpoint: 'jobs' as const, ...filters }
    const token = encodeCursor({
      v: 1,
      endpoint: 'jobs',
      sort: 'tables',
      order: 'desc',
      fp: listQueryFingerprint(normalized),
      key: [3, 7],
    })
    await api.jobs.listCursor({ ...filters, cursor: token })
    expect(calls[0].url.searchParams.get('cursor')).toBe(token)
    expect(calls[0].url.searchParams.get('pagination')).toBe('cursor')
  })
})

describe('api.runs.allCursor — 新 cursor 查询、envelope 与 legacy 对象', () => {
  it('生成 from/to/kind/status/keyword/limit，并解析新 envelope 回显字段', async () => {
    const { calls } = mockFetch(() =>
      json({
        items: [historyItem],
        next_cursor: 'c2',
        has_more: true,
        total: null,
        from: '2026-11-22',
        to: '2026-11-27',
        kind: 'all',
      }),
    )
    const page = await api.runs.allCursor({
      from: '2026-11-22',
      to: '2026-11-27',
      kind: 'all',
      status: 'fail',
      keyword: 'ACDOCA',
      limit: 100,
    })
    const { url } = calls[0]
    expect(url.pathname).toBe('/api/runs/all')
    expect([...url.searchParams.keys()]).toEqual([
      'pagination', 'limit', 'from', 'to', 'kind', 'status', 'keyword',
    ])
    expect(url.searchParams.get('pagination')).toBe('cursor')
    expect(url.searchParams.get('limit')).toBe('100')
    expect(url.searchParams.get('from')).toBe('2026-11-22')
    expect(url.searchParams.get('to')).toBe('2026-11-27')
    expect(url.searchParams.get('kind')).toBe('all')
    expect(url.searchParams.get('status')).toBe('fail')
    expect(url.searchParams.get('keyword')).toBe('ACDOCA')
    expect(url.searchParams.has('since')).toBe(false)
    expect(url.searchParams.has('latest')).toBe(false)

    expect(page.legacy).toBeUndefined()
    expect(page.items).toEqual([historyItem])
    expect(page.next_cursor).toBe('c2')
    expect(page.has_more).toBe(true)
    expect(page.total).toBeNull()
    expect(page.from).toBe('2026-11-22')
    expect(page.to).toBe('2026-11-27')
    expect(page.kind).toBe('all')
  })

  it('旧后端返回 {from,to,kind,items} 时解析为 legacy:true 并保留回显字段', async () => {
    mockFetch(() =>
      json({ from: '2026-11-22', to: '2026-11-27', kind: 'table', items: [historyItem] }),
    )
    const page = await api.runs.allCursor({ from: '2026-11-22', to: '2026-11-27', kind: 'table' })
    expect(page.legacy).toBe(true)
    expect(page.items).toEqual([historyItem])
    expect(page.has_more).toBe(false)
    expect(page.next_cursor).toBeNull()
    expect(page.total).toBeNull()
    expect(page.from).toBe('2026-11-22')
    expect(page.to).toBe('2026-11-27')
    expect(page.kind).toBe('table')
  })

  it('非法日期范围在发请求前就抛 ListQueryError', async () => {
    const { calls } = mockFetch(() => json({ items: [], has_more: false, next_cursor: null, total: null }))
    await expect(
      api.runs.allCursor({ from: '2026-02-30', to: '2026-03-01', kind: 'all' }),
    ).rejects.toBeInstanceOf(ListQueryError)
    expect(calls).toHaveLength(0)
  })

  it('total 非 null 的精确数字合法；非整数 total 抛 ListQueryError', async () => {
    mockFetch(() => json({ items: [], has_more: false, next_cursor: null, total: 0 }))
    const page = await api.runs.allCursor({ from: '2026-12-01', to: '2026-12-02', kind: 'table' })
    expect(page.total).toBe(0)

    mockFetch(() => json({ items: [], has_more: false, next_cursor: null, total: 1.5 }))
    await expect(
      api.runs.allCursor({ from: '2026-12-01', to: '2026-12-02', kind: 'table' }),
    ).rejects.toBeInstanceOf(ListQueryError)
  })

  it('503 source_unavailable 抛 ApiHttpError 并保留 status/code，供 UI 显式展示', async () => {
    mockFetch(() =>
      json({ error: '视图数据源不可用：Doris 连接不存在', code: 'source_unavailable' }, 503),
    )
    let caught: unknown
    try {
      await api.runs.allCursor({ from: '2026-12-01', to: '2026-12-02', kind: 'all' })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ApiHttpError)
    const err = caught as ApiHttpError
    expect(err.status).toBe(503)
    expect(err.code).toBe('source_unavailable')
    expect(err.message).toContain('视图数据源不可用')
    expect(isSourceUnavailableError(err)).toBe(true)
  })

  it('400 cursor_filter_mismatch 保留 code 且不被误判为来源不可用', async () => {
    mockFetch(() => json({ error: '筛选条件已变化，游标失效', code: 'cursor_filter_mismatch' }, 400))
    let caught: unknown
    try {
      await api.runs.allCursor({
        from: '2026-12-01',
        to: '2026-12-02',
        kind: 'all',
        cursor: 'stale-cursor',
      })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ApiHttpError)
    const err = caught as ApiHttpError
    expect(err.status).toBe(400)
    expect(err.code).toBe('cursor_filter_mismatch')
    expect(isSourceUnavailableError(err)).toBe(false)
  })
})

describe('api.runs.listCursor — /api/runs 新 cursor 模式', () => {
  it('生成 pagination/limit/keyword/status/sort/order 并解析 envelope', async () => {
    const { calls } = mockFetch(() =>
      json({ items: [runRow], next_cursor: null, has_more: false, total: 3 }),
    )
    const page = await api.runs.listCursor({ keyword: 'x', status: 'running', sort: 'id', order: 'asc', limit: 10 })
    const { url } = calls[0]
    expect(url.pathname).toBe('/api/runs')
    expect([...url.searchParams.keys()]).toEqual([
      'pagination', 'limit', 'keyword', 'status', 'sort', 'order',
    ])
    expect(url.searchParams.get('sort')).toBe('id')
    expect(url.searchParams.get('order')).toBe('asc')
    expect(page.items).toEqual([runRow])
    expect(page.total).toBe(3)
  })

  it('旧后端裸数组 → legacy:true', async () => {
    mockFetch(() => json([runRow]))
    const page: PageResponse<RunRow> = await api.runs.listCursor({ limit: 50 })
    expect(page.legacy).toBe(true)
    expect(page.items).toEqual([runRow])
  })
})

describe('legacy 方法与错误兼容', () => {
  it('api.jobs.list / api.runs.list / api.runs.all 仍走旧 URL，不带 pagination', async () => {
    const { calls } = mockFetch(() => json([]))
    await api.jobs.list()
    expect(calls[0].url.pathname).toBe('/api/jobs')
    expect(calls[0].url.search).toBe('')

    await api.runs.list(100)
    expect(calls[1].url.pathname).toBe('/api/runs')
    expect(calls[1].url.searchParams.get('limit')).toBe('100')
    expect(calls[1].url.searchParams.has('pagination')).toBe(false)

    await api.runs.all('2026-11-01', '2026-11-02', 'view', 1000, { since: '2026-11-01', latest: true })
    expect(calls[2].url.pathname).toBe('/api/runs/all')
    expect(calls[2].url.searchParams.get('kind')).toBe('view')
    expect(calls[2].url.searchParams.get('limit')).toBe('1000')
    expect(calls[2].url.searchParams.get('since')).toBe('2026-11-01')
    expect(calls[2].url.searchParams.get('latest')).toBe('true')
    expect(calls[2].url.searchParams.has('pagination')).toBe(false)
  })

  it('HTTP 错误仍是 Error 且 message 口径不变（旧调用方不受影响）', async () => {
    mockFetch(() => json({ error: '任务不存在' }, 404))
    await expect(api.jobs.get(999)).rejects.toMatchObject({
      name: 'ApiHttpError',
      status: 404,
      message: expect.stringContaining('任务不存在'),
    })
  })

  it('isAbortError 识别 DOMException AbortError 与 ABORT_ERR 代码', () => {
    const abort = new DOMException('Aborted', 'AbortError')
    expect(isAbortError(abort)).toBe(true)
    expect(isAbortError({ name: 'Error', code: 'ABORT_ERR' })).toBe(true)
    expect(isAbortError(new Error('other'))).toBe(false)
    expect(isAbortError(null)).toBe(false)
  })
})
