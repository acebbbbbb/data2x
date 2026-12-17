import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiHttpError, type Job } from '../../api'
import { DEFAULT_FILTERS, parseJobsQuery, sizeOptionsFor, type JobsFilters } from '../jobsList'
import {
  buildJobsGroupsQuery,
  flattenJobsGroupEntries,
  jobsGroupEntryKey,
  jobsGroupsTotalPages,
  mergeJobsGroupEntries,
  parseJobsGroupsPage,
  toJobsGroupListEntries,
  toJobsGroupsParams,
  type JobsGroupServerEntry,
  type JobsGroupsPage,
} from '../jobsGroupsCursor'
import { ListQueryError } from '../listPagination'

function job(id: number, name = `task-${id}`, extra: Partial<Job> = {}): Job {
  return {
    id,
    name,
    source_conn_id: 7,
    target_conn_id: 3,
    target_db: 'WH',
    enabled: true,
    parallelism: 1,
    verify_rows: false,
    tables: [],
    created_at: '2026-12-01T10:00:00+08:00',
    ...extra,
  }
}

function group(id: number, kidIds: number[], extra: Partial<Job> = {}): JobsGroupServerEntry {
  return { kind: 'group', job: job(id, `group-${id}`, extra), kids: kidIds.map((k) => job(k, `kid-${k}`, { parent_id: id })) }
}

function loose(id: number, extra: Partial<Job> = {}): JobsGroupServerEntry {
  return { kind: 'job', job: job(id, `loose-${id}`, extra) }
}

function page(overrides: Partial<JobsGroupsPage> = {}): JobsGroupsPage {
  const items = overrides.items ?? [group(100, [101, 102]), loose(5), loose(4)]
  const groups = items.filter((e) => e.kind === 'group').length
  const looseCount = items.length - groups
  return {
    items,
    limit: 50,
    has_more: false,
    next_cursor: null,
    total: items.length,
    matched_tasks: items.reduce((n, e) => n + (e.kind === 'group' ? e.kids.length : 1), 0),
    counts: { groups, loose: looseCount, entries: items.length },
    stats: { tasks: 2000, enabled: 1500, failed: 7, running: 2 },
    ...overrides,
  }
}

function filters(extra: Partial<JobsFilters> = {}): JobsFilters {
  return { ...DEFAULT_FILTERS, ...extra }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Jobs groups cursor — 请求映射 / URL', () => {
  it('默认筛选：limit=50 / sort=default / status/mode omitted；无 order/page', () => {
    const params = toJobsGroupsParams(filters())
    expect(params).toEqual({ limit: 50, sort: 'default', status: 'all', mode: 'all' })
    expect('page' in params).toBe(false)
    expect('order' in params).toBe(false)
    const q = buildJobsGroupsQuery(params)
    expect([...q.keys()]).toEqual(['pagination', 'limit', 'sort'])
    expect(q.get('pagination')).toBe('cursor')
    expect(q.get('limit')).toBe('50')
    expect(q.get('sort')).toBe('default')
  })

  it('q→keyword(trim) / status / source→source_id / mode / sort / size→limit / cursor opaque 原样', () => {
    const params = toJobsGroupsParams(
      filters({ q: '  订单  ', status: 'failed', source: 7, mode: 'slice', sort: 'tables', size: 100 }),
      'opaque-next-cursor',
    )
    expect(params).toEqual({
      limit: 100,
      sort: 'tables',
      status: 'failed',
      mode: 'slice',
      keyword: '订单',
      source: 7,
      cursor: 'opaque-next-cursor',
    })
    const q = buildJobsGroupsQuery(params)
    expect([...q.keys()]).toEqual(['pagination', 'limit', 'cursor', 'keyword', 'status', 'source_id', 'mode', 'sort'])
    expect(q.get('pagination')).toBe('cursor')
    expect(q.get('cursor')).toBe('opaque-next-cursor')
    expect(q.get('keyword')).toBe('订单')
    expect(q.get('status')).toBe('failed')
    expect(q.get('source_id')).toBe('7')
    expect(q.get('mode')).toBe('slice')
    expect(q.get('sort')).toBe('tables')
    expect(q.has('order')).toBe(false)
  })

  it('默认/空白值省略：q 空白、source=all、status=all、mode=all、sort 缺省=default；旧 size 8/12/24 仍发出', () => {
    const q = buildJobsGroupsQuery(
      toJobsGroupsParams(filters({ q: '   ', source: 'all', status: 'all', mode: 'all', sort: 'name', size: 24 })),
    )
    expect(q.has('keyword')).toBe(false)
    expect(q.has('status')).toBe(false)
    expect(q.has('mode')).toBe(false)
    expect(q.has('source_id')).toBe(false)
    expect(q.get('limit')).toBe('24')
    expect(q.get('sort')).toBe('name')

    const bare = buildJobsGroupsQuery({ limit: 50 })
    expect(bare.get('pagination')).toBe('cursor')
    expect(bare.get('sort')).toBe('default')
    expect(bare.has('status')).toBe(false)
    expect(bare.has('mode')).toBe(false)
    expect(bare.has('keyword')).toBe(false)
    // 游标不会因类似 base64 的任意字符串被丢弃（不做 TS codec 校验；后端校验/报 400）
    const weird = buildJobsGroupsQuery({ limit: 50, cursor: 'not-a-ts-token' })
    expect(weird.get('cursor')).toBe('not-a-ts-token')
  })

  it('limit 归一：非法/越界回退 50，>200 夹到 200', () => {
    expect(buildJobsGroupsQuery({ limit: 0 }).get('limit')).toBe('50')
    expect(buildJobsGroupsQuery({ limit: 999 }).get('limit')).toBe('200')
    expect(buildJobsGroupsQuery({ limit: 8 }).get('limit')).toBe('8')
  })
})

describe('Jobs groups cursor — 响应解析', () => {
  it('解析合法 envelope：group/job 条目、counts/stats/total/matched_tasks/next_cursor', () => {
    const p = page({
      has_more: true,
      next_cursor: 'opaque-2',
      total: 3,
      matched_tasks: 3,
      counts: { groups: 1, loose: 2, entries: 3 },
      stats: { tasks: 5, enabled: 4, failed: 1, running: 1 },
    })
    const parsed = parseJobsGroupsPage(p)
    expect(parsed.items).toHaveLength(3)
    expect(parsed.items[0]).toMatchObject({ kind: 'group', job: { id: 100 } })
    expect(parsed.items[0].kind === 'group' && parsed.items[0].kids.map((k) => k.id)).toEqual([101, 102])
    expect(parsed.items[1]).toMatchObject({ kind: 'job', job: { id: 5 } })
    expect(parsed.total).toBe(3)
    expect(parsed.matched_tasks).toBe(3)
    expect(parsed.counts).toEqual({ groups: 1, loose: 2, entries: 3 })
    expect(parsed.stats).toEqual({ tasks: 5, enabled: 4, failed: 1, running: 1 })
    expect(parsed.limit).toBe(50)
    expect(parsed.has_more).toBe(true)
    expect(parsed.next_cursor).toBe('opaque-2')
  })

  it('空结果合法（total=0/counts 0/空 items/has_more=false）', () => {
    const p = parseJobsGroupsPage(
      page({ items: [], has_more: false, next_cursor: null, total: 0, matched_tasks: 0, counts: { groups: 0, loose: 0, entries: 0 } }),
    )
    expect(p.items).toEqual([])
    expect(p.total).toBe(0)
    expect(p.stats.tasks).toBe(2000)
  })

  it.each([
    ['HTML 字符串', '<html></html>'],
    ['数组', []],
    ['缺 items', { has_more: false, next_cursor: null, total: 0 }],
    ['坏 entry kind', { ...page(), items: [{ kind: 'nope', job: job(1) }] }],
    ['group 缺 kids', { ...page(), items: [{ kind: 'group', job: job(1) }] }],
    ['job 缺 tables', { ...page(), items: [{ kind: 'job', job: { id: 1, name: 'x' } }] }],
    ['has_more 非布尔', { ...page(), has_more: 'false' }],
    ['has_more=true 但无 next_cursor', page({ has_more: true, next_cursor: null })],
    ['has_more=false 但有 next_cursor', page({ has_more: false, next_cursor: 'x' })],
    ['total 与 counts.entries 不一致', { ...page(), total: 99 }],
    ['counts.entries != groups+loose', page({ counts: { groups: 1, loose: 2, entries: 9 }, total: 9 })],
    ['负 total', { ...page(), total: -1 }],
    ['坏 stats', { ...page(), stats: { tasks: 1, enabled: 0, failed: 0 } }],
    ['limit 越界', page({ limit: 201 })],
  ])('非法响应抛 ListQueryError：%s', (_label, raw) => {
    expect(() => parseJobsGroupsPage(raw as unknown)).toThrow(ListQueryError)
  })
})

describe('Jobs groups cursor — 合并去重 / 展平 / 映射', () => {
  it('追加下一页：按 entry key 去重、保持顺序、组与 kids 不拆散', () => {
    const p1 = [group(100, [101, 102]), loose(5)]
    const p2 = [group(100, [101, 102]), loose(5), loose(4), group(90, [91, 92])]
    const merged = mergeJobsGroupEntries(p1, p2)
    expect(merged.entries.map(jobsGroupEntryKey)).toEqual(['g:100', 'j:5', 'j:4', 'g:90'])
    expect(merged.addedEntries).toBe(2)
    expect(merged.skippedEntries).toBe(2)
    expect(merged.droppedDuplicateKids).toBe(0)
    // 输入未被修改
    expect(p1.map(jobsGroupEntryKey)).toEqual(['g:100', 'j:5'])
    // 父/子/loose 展平不重复
    expect(flattenJobsGroupEntries(merged.entries).map((j) => j.id)).toEqual([100, 101, 102, 5, 4, 90, 91, 92])
  })

  it('防御性去重：重复 entry、重复 kid、跨页 loose 与已加载 kid 同 id、重复 group 父 id 均不重复显示', () => {
    const p1 = [group(100, [101, 102]), group(200, [201])]
    const p2: JobsGroupServerEntry[] = [
      { kind: 'group', job: job(100, 'dup-parent'), kids: [job(101)] },
      { kind: 'group', job: job(300, 'g300'), kids: [job(102, 'dup-kid'), job(301), job(301, 'dup-kid2')] },
      loose(201), // 已是 group 200 的 kid
      loose(5),
    ]
    const merged = mergeJobsGroupEntries(p1, p2)
    expect(merged.entries.map(jobsGroupEntryKey)).toEqual(['g:100', 'g:200', 'g:300', 'j:5'])
    const g300 = merged.entries.find((e) => e.kind === 'group' && e.job.id === 300)
    expect(g300 && g300.kind === 'group' && g300.kids.map((k) => k.id)).toEqual([301])
    expect(merged.droppedDuplicateKids).toBeGreaterThanOrEqual(2)
    const ids = flattenJobsGroupEntries(merged.entries).map((j) => j.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('toJobsGroupListEntries 映射模板形状；totalPages 只在可信 total 下计算', () => {
    const list = toJobsGroupListEntries([group(100, [101]), loose(5)])
    expect(list[0]).toMatchObject({ kind: 'group', group: { job: { id: 100 } } })
    expect(list[0].kind === 'group' && list[0].group.kids.map((k) => k.id)).toEqual([101])
    expect(list[1]).toMatchObject({ kind: 'job', job: { id: 5 } })
    expect(jobsGroupsTotalPages(0, 50)).toBe(1)
    expect(jobsGroupsTotalPages(50, 50)).toBe(1)
    expect(jobsGroupsTotalPages(51, 50)).toBe(2)
    expect(jobsGroupsTotalPages(null, 50)).toBeNull()
  })
})

describe('Jobs groups cursor — api.jobs.groupsCursor', () => {
  it('请求 /api/jobs/groups?pagination=cursor… 并解析 envelope；有 signal', async () => {
    const calls: Array<{ url: URL; init: RequestInit | undefined }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        calls.push({ url: new URL(raw, 'http://127.0.0.1'), init })
        return new Response(JSON.stringify(page({ has_more: true, next_cursor: 'c2', total: 3 })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )
    const controller = new AbortController()
    const res = await api.jobs.groupsCursor(toJobsGroupsParams(filters({ q: 'ACDOCA', status: 'failed', source: 7, mode: 'slice', sort: 'name', size: 25 }), 'c1'), {
      signal: controller.signal,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url.pathname).toBe('/api/jobs/groups')
    expect(calls[0].url.searchParams.get('pagination')).toBe('cursor')
    expect(calls[0].url.searchParams.get('limit')).toBe('25')
    expect(calls[0].url.searchParams.get('cursor')).toBe('c1')
    expect(calls[0].url.searchParams.get('keyword')).toBe('ACDOCA')
    expect(calls[0].url.searchParams.get('status')).toBe('failed')
    expect(calls[0].url.searchParams.get('source_id')).toBe('7')
    expect(calls[0].url.searchParams.get('mode')).toBe('slice')
    expect(calls[0].url.searchParams.get('sort')).toBe('name')
    expect(calls[0].url.searchParams.has('order')).toBe(false)
    expect(calls[0].init?.signal).toBe(controller.signal)
    expect(res.has_more).toBe(true)
    expect(res.next_cursor).toBe('c2')
    expect(res.items).toHaveLength(3)
  })

  it('新版 groups 端点 403 → ApiHttpError(403)，调用方不会拿到空列表当成功', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: '没有权限' }), { status: 403, headers: { 'content-type': 'application/json' } })),
    )
    let caught: unknown
    try {
      await api.jobs.groupsCursor(toJobsGroupsParams(filters()))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ApiHttpError)
    expect((caught as ApiHttpError).status).toBe(403)
    expect((caught as ApiHttpError).message).toContain('没有权限')
  })

  it('旧 api.jobs.list() 仍调用旧 /api/jobs 全量（未破坏旧调用方）', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        return new Response(JSON.stringify([job(1)]), { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    )
    const list = await api.jobs.list()
    expect(urls).toEqual(['/api/jobs'])
    expect(list.map((j) => j.id)).toEqual([1])
  })
})

describe('jobsList 兼容：size 选项与旧 URL', () => {
  it('默认 size 50；接受 25/50/100 与旧 8/12/24；非法回落 50；sizeOptions 保留当前旧值', () => {
    expect(parseJobsQuery({}).size).toBe(50)
    for (const s of [8, 12, 24, 25, 50, 100]) expect(parseJobsQuery({ size: String(s) }).size).toBe(s)
    expect(parseJobsQuery({ size: '9' }).size).toBe(50)
    expect(sizeOptionsFor(50)).toEqual([25, 50, 100])
    expect(sizeOptionsFor(24)).toEqual([24, 25, 50, 100])
  })
})
