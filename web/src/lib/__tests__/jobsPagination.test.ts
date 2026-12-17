import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Job } from '../../api'
import { DEFAULT_FILTERS, type JobsFilters } from '../jobsList'
import {
  appendJobsCursorPage,
  fetchJobsCursorPage,
  jobsCursorBlockingReasons,
  jobsCursorSortMapping,
  toJobsCursorRequest,
} from '../jobsCursor'
import {
  buildJobsQuery as buildJobsCursorUrlQuery,
  encodeCursor,
  listQueryFingerprint,
  type PageResponse,
} from '../listPagination'

function job(id: number): Job {
  return {
    id,
    name: `task-${id}`,
    source_conn_id: 7,
    target_conn_id: 3,
    target_db: 'WH',
    enabled: true,
    parallelism: 1,
    verify_rows: false,
    tables: [],
    created_at: '2026-12-01T10:00:00+08:00',
  }
}

function filters(extra: Partial<JobsFilters> = {}): JobsFilters {
  return { ...DEFAULT_FILTERS, ...extra }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Jobs cursor 数据层：筛选 → 请求映射', () => {
  it('UI 排序映射到接口白名单（语义变化在注释/阻断原因里写明）', () => {
    expect(jobsCursorSortMapping('default')).toEqual({ sort: 'updated_at', order: 'desc' })
    expect(jobsCursorSortMapping('name')).toEqual({ sort: 'name', order: 'asc' })
    expect(jobsCursorSortMapping('tables')).toEqual({ sort: 'tables', order: 'desc' })
  })

  it('q/status/source/mode/sort/size 映射到 keyword/status/source_id/mode/sort/order/limit，不带 page/offset', () => {
    const f = filters({ q: '  订单  ', status: 'failed', source: 7, mode: 'slice', sort: 'tables', page: 3, size: 24 })
    // 合法且与筛选匹配的不透明游标才会被 build*Query 原样发出（不匹配/非法会被丢弃回第一页）
    const cursor = encodeCursor({
      v: 1,
      endpoint: 'jobs',
      sort: 'tables',
      order: 'desc',
      fp: listQueryFingerprint({ endpoint: 'jobs', ...toJobsCursorRequest(f) }),
      key: [3, 7],
    })
    const req = toJobsCursorRequest(f, cursor)
    expect(req).toEqual({
      endpoint: 'jobs',
      limit: 24,
      sort: 'tables',
      order: 'desc',
      status: 'failed',
      mode: 'slice',
      keyword: '订单',
      source: 7,
      cursor,
    })
    expect('page' in req).toBe(false)
    expect('offset' in req).toBe(false)

    const urlQuery = buildJobsCursorUrlQuery(req)
    expect(urlQuery.get('pagination')).toBe('cursor')
    expect(urlQuery.get('limit')).toBe('24')
    expect(urlQuery.get('keyword')).toBe('订单')
    expect(urlQuery.get('status')).toBe('failed')
    expect(urlQuery.get('source_id')).toBe('7')
    expect(urlQuery.get('mode')).toBe('slice')
    expect(urlQuery.get('sort')).toBe('tables')
    expect(urlQuery.get('order')).toBe('desc')
    expect(urlQuery.get('cursor')).toBe(cursor)
  })

  it('默认筛选：keyword/source_id/mode/status 省略，sort=updated_at order=desc，默认第一页', () => {
    const req = toJobsCursorRequest(filters())
    expect(req).toEqual({
      endpoint: 'jobs',
      limit: 50,
      sort: 'updated_at',
      order: 'desc',
      status: 'all',
      mode: 'all',
    })
    const q = buildJobsCursorUrlQuery(req)
    expect([...q.keys()]).toEqual(['pagination', 'limit', 'sort', 'order'])
    expect(q.get('pagination')).toBe('cursor')
    expect(q.get('sort')).toBe('updated_at')
    expect(q.get('order')).toBe('desc')
    expect(q.has('keyword')).toBe(false)
    expect(q.has('source_id')).toBe(false)
    expect(q.has('cursor')).toBe(false)
  })

  it('空白 keyword 不发；name 排序为 asc；source=all 不发', () => {
    const a = toJobsCursorRequest(filters({ q: '   ', sort: 'name', source: 'all' }))
    expect(a.keyword).toBeUndefined()
    expect(a.sort).toBe('name')
    expect(a.order).toBe('asc')
    expect(a.source).toBeUndefined()

    const b = toJobsCursorRequest(filters({ sort: 'default', size: 12 }))
    expect(b.sort).toBe('updated_at')
    expect(b.order).toBe('desc')
    expect(b.limit).toBe(12)
  })
})

describe('Jobs cursor 数据层：取页、legacy 兼容与去重合并', () => {
  it('fetchJobsCursorPage 调 /api/jobs?pagination=cursor... 并解析 envelope', async () => {
    const calls: Array<{ url: URL; init: RequestInit | undefined }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        calls.push({ url: new URL(raw, 'http://127.0.0.1'), init })
        return new Response(
          JSON.stringify({ items: [job(1), job(2)], next_cursor: 'n2', has_more: true, total: 5 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }),
    )
    const controller = new AbortController()
    const page = await fetchJobsCursorPage(
      filters({ q: '订单', status: 'running', source: 7, mode: 'full', sort: 'name', size: 12 }),
      null,
      { signal: controller.signal },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].url.pathname).toBe('/api/jobs')
    expect(calls[0].url.searchParams.get('pagination')).toBe('cursor')
    expect(calls[0].url.searchParams.get('keyword')).toBe('订单')
    expect(calls[0].url.searchParams.get('status')).toBe('running')
    expect(calls[0].url.searchParams.get('source_id')).toBe('7')
    expect(calls[0].url.searchParams.get('mode')).toBe('full')
    expect(calls[0].url.searchParams.get('sort')).toBe('name')
    expect(calls[0].url.searchParams.get('order')).toBe('asc')
    expect(calls[0].url.searchParams.get('limit')).toBe('12')
    expect(calls[0].url.searchParams.has('cursor')).toBe(false)
    expect(calls[0].init?.signal).toBe(controller.signal)
    expect(page.items.map((j) => j.id)).toEqual([1, 2])
    expect(page.next_cursor).toBe('n2')
    expect(page.has_more).toBe(true)
    expect(page.total).toBe(5)
  })

  it('旧后端返回裸数组时标记 legacy:true（调用方应回退 legacy UI，不能当末页）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify([job(1), job(2)]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    )
    const page = await fetchJobsCursorPage(filters())
    expect(page.legacy).toBe(true)
    expect(page.items.map((j) => j.id)).toEqual([1, 2])
    expect(page.has_more).toBe(false)
    expect(page.total).toBeNull()
  })

  it('appendJobsCursorPage：按 id 去重、保持到达顺序、不改输入；重复项计入 duplicates', () => {
    const existing = [job(5), job(4)]
    const page: PageResponse<Job> = {
      items: [job(4), job(3), job(2), job(1)],
      next_cursor: null,
      has_more: false,
      total: null,
    }
    const merged = appendJobsCursorPage(existing, page)
    expect(merged.items.map((j) => j.id)).toEqual([5, 4, 3, 2, 1])
    expect(merged.added).toBe(3)
    expect(merged.duplicates).toBe(1)
    expect(existing.map((j) => j.id)).toEqual([5, 4])
    expect(page.items.map((j) => j.id)).toEqual([4, 3, 2, 1])
  })

  it('Jobs UI 切换阻断原因有明确记录（分组/排序语义）', () => {
    const reasons = jobsCursorBlockingReasons().join('\n')
    expect(reasons).toContain('父任务')
    expect(reasons).toContain('NOCASE')
    expect(reasons).toContain('updated_at')
  })
})
