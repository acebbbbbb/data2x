import { describe, expect, it } from 'vitest'
import {
  CURSOR_VERSION,
  LIST_LIMIT_DEFAULT,
  LIST_LIMIT_MAX,
  ListQueryError,
  PageRequestGuard,
  buildJobsQuery,
  buildRunsAllQuery,
  buildRunsQuery,
  canonicalFilterString,
  createRequestSequence,
  cursorMatchesFilters,
  decodeCursor,
  defaultPageItemKey,
  encodeCursor,
  isCalendarDay,
  listQueryFingerprint,
  mergePage,
  nextPageRequest,
  normalizeListQuery,
  parseEnvelopeOrLegacy,
  type CursorToken,
  type PageRequest,
  type PageResponse,
} from '../listPagination'

function b64url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function tokenFor(filters: PageRequest, key: CursorToken['key'] = [1]): CursorToken {
  const q = normalizeListQuery({ ...filters, cursor: null })
  return {
    v: CURSOR_VERSION,
    endpoint: q.endpoint,
    sort: q.sort,
    order: q.order,
    fp: listQueryFingerprint({ ...filters, cursor: null }),
    key,
  }
}

const jobFilters: PageRequest = {
  endpoint: 'jobs',
  keyword: '订单',
  status: 'failed',
  source: 7,
  mode: 'slice',
  sort: 'tables',
  order: 'desc',
}

describe('listPagination: 常量与查询规范化', () => {
  it('默认/最大值与契约一致', () => {
    expect(LIST_LIMIT_DEFAULT).toBe(50)
    expect(LIST_LIMIT_MAX).toBe(200)
    expect(CURSOR_VERSION).toBe(1)
  })

  it('jobs 缺省值安全且顺序无关', () => {
    const q = normalizeListQuery({ endpoint: 'jobs' })
    expect(q.limit).toBe(50)
    expect(q.cursor).toBeNull()
    expect(q.keyword).toBe('')
    expect(q.status).toBe('all')
    expect(q.source).toBe('all')
    expect(q.mode).toBe('all')
    expect(q.sort).toBe('updated_at')
    expect(q.order).toBe('desc')
    expect(q.issues).toEqual([])
    expect(q.pagination).toBe('cursor')
  })

  it('limit：数字字符串接受、>200 夹取、非法值回退 50', () => {
    expect(normalizeListQuery({ endpoint: 'jobs', limit: '77' }).limit).toBe(77)
    const clamped = normalizeListQuery({ endpoint: 'jobs', limit: 9999 })
    expect(clamped.limit).toBe(200)
    expect(clamped.issues.map((x) => x.code)).toContain('limit_clamped')
    for (const bad of [0, -1, 'abc', 1.5, '-2', '3.8']) {
      const q = normalizeListQuery({ endpoint: 'jobs', limit: bad })
      expect(q.limit).toBe(50)
      expect(q.issues.map((x) => x.code)).toContain('invalid_limit')
    }
    expect(normalizeListQuery({ endpoint: 'jobs', limit: '' }).issues).toEqual([])
  })

  it('keyword：去首尾空白、按 Unicode 字符截断到 200、非字符串忽略', () => {
    expect(normalizeListQuery({ endpoint: 'jobs', keyword: '  订单  ' }).keyword).toBe('订单')
    const long = '测'.repeat(205)
    const q = normalizeListQuery({ endpoint: 'jobs', keyword: long })
    expect([...q.keyword]).toHaveLength(200)
    expect(q.issues.map((x) => x.code)).toContain('keyword_truncated')
    const bad = normalizeListQuery({ endpoint: 'jobs', keyword: 42 as unknown as string })
    expect(bad.keyword).toBe('')
    expect(bad.issues.map((x) => x.code)).toContain('invalid_keyword')
  })

  it('jobs 筛选：status/source/mode 白名单与非法值回退', () => {
    const good = normalizeListQuery({
      endpoint: 'jobs',
      status: 'running',
      source: '12',
      mode: 'full',
      sort: 'name',
      order: 'ASC',
    })
    expect(good.status).toBe('running')
    expect(good.source).toBe(12)
    expect(good.mode).toBe('full')
    expect(good.sort).toBe('name')
    expect(good.order).toBe('asc')
    expect(good.issues).toEqual([])

    const bad = normalizeListQuery({
      endpoint: 'jobs',
      status: 'bogus',
      source: '-3',
      mode: 'weird',
      sort: 'id; DROP TABLE job',
      order: 'sideways',
    })
    expect(bad.status).toBe('all')
    expect(bad.source).toBe('all')
    expect(bad.mode).toBe('all')
    expect(bad.sort).toBe('updated_at')
    expect(bad.order).toBe('desc')
    expect(bad.issues.map((x) => x.code)).toEqual([
      'invalid_status',
      'invalid_sort',
      'invalid_order',
      'invalid_source',
      'invalid_mode',
    ])
  })

  it('runs-all：kind/status 白名单、固定 started_at desc、日期必须是真实日历日', () => {
    const q = normalizeListQuery({
      endpoint: 'runs-all',
      from: '2024-02-29',
      to: '2024-03-01',
      kind: 'chain',
      status: 'stopped',
      keyword: '  队列  ',
      sort: 'id',
      order: 'asc',
    })
    expect(q.from).toBe('2024-02-29')
    expect(q.to).toBe('2024-03-01')
    expect(q.kind).toBe('chain')
    expect(q.status).toBe('stopped')
    expect(q.keyword).toBe('队列')
    expect(q.sort).toBe('started_at')
    expect(q.order).toBe('desc')
    expect(q.issues.map((x) => x.code)).toEqual(
      expect.arrayContaining(['invalid_sort', 'invalid_order']),
    )

    expect(isCalendarDay('2024-02-29')).toBe(true)
    expect(isCalendarDay('2026-02-29')).toBe(false)
    expect(isCalendarDay('2026-04-31')).toBe(false)
    expect(isCalendarDay('2026-13-01')).toBe(false)
    expect(isCalendarDay('2026-1-01')).toBe(false)

    const missing = normalizeListQuery({ endpoint: 'runs-all', from: '2026-01-01' })
    expect(missing.issues.filter((x) => x.fatal).map((x) => x.code)).toEqual(['missing_to'])
    const reversed = normalizeListQuery({
      endpoint: 'runs-all',
      from: '2026-03-02',
      to: '2026-03-01',
    })
    expect(reversed.issues.filter((x) => x.fatal).map((x) => x.code)).toContain('invalid_date_range')
  })

  it('runs：sort 白名单 started_at|id，status 映射值走 runs 白名单', () => {
    const q = normalizeListQuery({
      endpoint: 'runs',
      sort: 'id',
      order: 'asc',
      status: 'ok',
      keyword: 'timeout',
      limit: '25',
    })
    expect(q.sort).toBe('id')
    expect(q.order).toBe('asc')
    expect(q.status).toBe('ok')
    expect(q.limit).toBe(25)
    expect(q.issues).toEqual([])
    const invalid = normalizeListQuery({ endpoint: 'runs', status: 'enabled', sort: 'tables' })
    expect(invalid.status).toBe('all')
    expect(invalid.sort).toBe('started_at')
    expect(invalid.issues.map((x) => x.code)).toEqual(['invalid_status', 'invalid_sort'])
  })
})

describe('listPagination: URL 构造与条件变更重置', () => {
  it('buildJobsQuery：键序稳定、默认值干净、source 映射 source_id', () => {
    expect(buildJobsQuery().toString()).toBe(
      'pagination=cursor&limit=50&sort=updated_at&order=desc',
    )
    const p = buildJobsQuery({ ...jobFilters, limit: 9999, keyword: '  订单  ' })
    expect([...p.keys()]).toEqual([
      'pagination',
      'limit',
      'keyword',
      'status',
      'source_id',
      'mode',
      'sort',
      'order',
    ])
    expect(p.get('pagination')).toBe('cursor')
    expect(p.get('limit')).toBe('200')
    expect(p.get('keyword')).toBe('订单')
    expect(p.get('status')).toBe('failed')
    expect(p.get('source_id')).toBe('7')
    expect(p.get('mode')).toBe('slice')
    expect(p.get('sort')).toBe('tables')
    expect(p.get('order')).toBe('desc')
  })

  it('buildRunsAllQuery：from/to 原样保留（不做时区转换），kind 默认 all', () => {
    const p = buildRunsAllQuery({
      from: '2026-01-01',
      to: '2026-01-31',
      kind: 'chain',
      keyword: ' 批次 ',
      status: 'fail',
      limit: 20,
    })
    expect([...p.keys()]).toEqual([
      'pagination',
      'limit',
      'from',
      'to',
      'kind',
      'status',
      'keyword',
    ])
    expect(p.get('from')).toBe('2026-01-01')
    expect(p.get('to')).toBe('2026-01-31')
    expect(p.get('kind')).toBe('chain')
    expect(p.get('status')).toBe('fail')
    expect(p.get('keyword')).toBe('批次')
    expect(p.get('limit')).toBe('20')
    expect(p.has('sort')).toBe(false)
    expect(p.has('since')).toBe(false)
    expect(p.has('latest')).toBe(false)

    const all = buildRunsAllQuery({ from: '2024-02-29', to: '2024-03-01', kind: 'bogus' })
    expect(all.get('kind')).toBe('all')
    expect(all.get('from')).toBe('2024-02-29')
    expect(all.get('to')).toBe('2024-03-01')
  })

  it('buildRunsAllQuery：非法/缺失日期抛 ListQueryError；合法边界字符串不被改写', () => {
    expect(() => buildRunsAllQuery({ from: '2026-02-30', to: '2026-03-01' })).toThrow(ListQueryError)
    expect(() => buildRunsAllQuery({ from: '2026-03-02', to: '2026-03-01' })).toThrow(ListQueryError)
    expect(() => buildRunsAllQuery({ from: '2026-03-01' })).toThrow(ListQueryError)
    expect(() =>
      buildRunsAllQuery({ from: '2026-03-01', to: '2026-03-02', limit: 0 }),
    ).not.toThrow()
    const p = buildRunsAllQuery({ from: '2026-12-31', to: '2027-01-01' })
    expect(p.get('from')).toBe('2026-12-31')
    expect(p.get('to')).toBe('2027-01-01')
  })

  it('buildRunsQuery：键序稳定并带 sort/order', () => {
    const p = buildRunsQuery({ keyword: 'err', status: 'running', limit: '80' })
    expect([...p.keys()]).toEqual([
      'pagination',
      'limit',
      'keyword',
      'status',
      'sort',
      'order',
    ])
    expect(p.toString()).toBe(
      'pagination=cursor&limit=80&keyword=err&status=running&sort=started_at&order=desc',
    )
    const asc = buildRunsQuery({ sort: 'id', order: 'asc', limit: 10 })
    expect(asc.get('sort')).toBe('id')
    expect(asc.get('order')).toBe('asc')
    expect(asc.has('status')).toBe(false)
  })

  it('筛选条件变化：旧 cursor 自动丢弃；limit 变化不丢弃；合法匹配 cursor 保留', () => {
    const old = encodeCursor(tokenFor(jobFilters, [2, 42]))
    const changed = buildJobsQuery({ ...jobFilters, keyword: '新词', cursor: old })
    expect(changed.has('cursor')).toBe(false)
    const normalized = normalizeListQuery({ ...jobFilters, keyword: '新词', cursor: old })
    expect(normalized.cursor).toBeNull()
    expect(normalized.issues.map((x) => x.code)).toContain('cursor_filter_mismatch')

    const same = buildJobsQuery({ ...jobFilters, limit: 10, cursor: old })
    expect(same.get('cursor')).toBe(old)
    const bad = buildJobsQuery({ ...jobFilters, cursor: 'not-a-cursor' })
    expect(bad.has('cursor')).toBe(false)
  })
})

describe('listPagination: cursor 编码/解码/绑定', () => {
  it('jobs cursor roundtrip：base64url 无 padding，中文与数字键保留', () => {
    const token = tokenFor(jobFilters, [3, 42])
    const encoded = encodeCursor(token)
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(encoded).not.toContain('=')
    expect(encoded).not.toContain('+')
    expect(encoded).not.toContain('/')
    expect(decodeCursor(encoded)).toEqual(token)
  })

  it('runs-all cursor roundtrip：Unicode 名称、时间字符串、数字/字符串混合 key', () => {
    const filters: PageRequest = {
      endpoint: 'runs-all',
      from: '2026-01-01',
      to: '2026-01-31',
      kind: 'all',
      status: 'fail',
      keyword: '失败 订单',
    }
    const token = tokenFor(filters, ['2026-01-15 12:00:00', 0, 1885, '任务A'])
    const encoded = encodeCursor(token)
    expect(decodeCursor(encoded)).toEqual(token)
    expect(decodeCursor(`  ${encoded}  `)).toEqual(token)
    expect(buildRunsAllQuery({ ...filters, cursor: encoded }).get('cursor')).toBe(encoded)
    expect(buildRunsAllQuery({ ...filters, status: 'all', cursor: encoded }).has('cursor')).toBe(false)
    expect(buildRunsAllQuery({ ...filters, to: '2026-02-01', cursor: encoded }).has('cursor')).toBe(false)
  })

  it('cursorMatchesFilters：同筛选 true；筛选/排序/日期变化 false；limit 不参与', () => {
    const token = tokenFor(jobFilters)
    expect(cursorMatchesFilters(token, jobFilters)).toBe(true)
    expect(cursorMatchesFilters(token, { ...jobFilters, limit: 5 })).toBe(true)
    expect(cursorMatchesFilters(token, { ...jobFilters, keyword: '另一词' })).toBe(false)
    expect(cursorMatchesFilters(token, { ...jobFilters, status: 'running' })).toBe(false)
    expect(cursorMatchesFilters(token, { ...jobFilters, source: 8 })).toBe(false)
    expect(cursorMatchesFilters(token, { ...jobFilters, mode: 'full' })).toBe(false)
    expect(cursorMatchesFilters(token, { ...jobFilters, sort: 'name' })).toBe(false)
    expect(cursorMatchesFilters(token, { ...jobFilters, order: 'asc' })).toBe(false)
    expect(cursorMatchesFilters(null, jobFilters)).toBe(false)

    const runFilters: PageRequest = {
      endpoint: 'runs-all',
      from: '2026-01-01',
      to: '2026-01-31',
      kind: 'all',
      status: 'all',
    }
    const rtoken = tokenFor(runFilters)
    expect(cursorMatchesFilters(rtoken, runFilters)).toBe(true)
    expect(cursorMatchesFilters(rtoken, { ...runFilters, from: '2026-01-02' })).toBe(false)
    expect(cursorMatchesFilters(rtoken, { ...runFilters, kind: 'table' })).toBe(false)
    expect(cursorMatchesFilters(rtoken, { ...runFilters, keyword: 'x' })).toBe(false)
  })

  it('解码非法 base64url / 非 UTF-8 / 非法 JSON 均返回 null', () => {
    for (const bad of [
      '',
      'A',
      'abc=',
      'not base64!!',
      'a+b/c',
      '%%%%',
      '////',
      b64url('{not json'),
      b64url('[]'),
      b64url('"text"'),
      b64url('null'),
      '_-8',
    ]) {
      expect(decodeCursor(bad)).toBeNull()
    }
  })

  it('解码错误版本/缺字段/错误排序/错误 key 形状返回 null', () => {
    const good = tokenFor(jobFilters, [1, 2])
    const variants: unknown[] = [
      { ...good, v: 2 },
      { ...good, v: '1' },
      { ...good, endpoint: 'unknown' },
      { ...good, sort: 'id; DROP TABLE job' },
      { ...good, order: 'sideways' },
      { ...good, fp: 'XYZ' },
      { ...good, fp: 'ABCDEF0123456789' },
      { ...good, key: 'not-array' },
      { ...good, key: [] },
      { ...good, key: [{ nested: true }] },
      { ...good, key: [true] },
      (({ endpoint: _drop, ...rest }) => rest)(good),
    ]
    for (const v of variants) {
      expect(decodeCursor(b64url(JSON.stringify(v)))).toBeNull()
    }
    const runsAllBadOrder = tokenFor({
      endpoint: 'runs-all',
      from: '2026-01-01',
      to: '2026-01-02',
    })
    expect(decodeCursor(b64url(JSON.stringify({ ...runsAllBadOrder, order: 'asc' })))).toBeNull()
  })

  it('encodeCursor 拒绝非法结构（错误版本/端点/指纹/key）', () => {
    const good = tokenFor(jobFilters, [1])
    expect(() => encodeCursor({ ...good, v: 2 } as unknown as CursorToken)).toThrow(ListQueryError)
    expect(() => encodeCursor({ ...good, endpoint: 'other' } as unknown as CursorToken)).toThrow(
      ListQueryError,
    )
    expect(() => encodeCursor({ ...good, fp: 'bad' })).toThrow(ListQueryError)
    expect(() => encodeCursor({ ...good, key: [] })).toThrow(ListQueryError)
    expect(() => encodeCursor({ ...good, sort: 'tables', order: 'desc' })).not.toThrow()
  })

  it('指纹：16 位 hex、稳定字段原文、limit/cursor 无关、筛选变化敏感', () => {
    const fp = listQueryFingerprint({ endpoint: 'jobs', keyword: 'x' })
    expect(fp).toMatch(/^[0-9a-f]{16}$/)
    // 金向量：Rust 侧必须复现同一 canonical 字符串与 FNV 值（见契约 §2.7 / 后端 TODO P0-1）。
    expect(canonicalFilterString({ endpoint: 'jobs' })).toBe(
      '4:jobs0:3:all3:all3:all10:updated_at4:desc',
    )
    expect(listQueryFingerprint({ endpoint: 'jobs' })).toBe('0785f5872718beda')
    expect(listQueryFingerprint(jobFilters)).toBe('36eec364d099dc66')
    const runsAllGolden: PageRequest = {
      endpoint: 'runs-all',
      from: '2026-01-01',
      to: '2026-01-31',
      kind: 'all',
      status: 'fail',
      keyword: '失败 订单',
    }
    expect(canonicalFilterString(runsAllGolden)).toBe(
      '8:runs-all10:2026-01-0110:2026-01-313:all4:fail13:失败 订单10:started_at4:desc',
    )
    expect(listQueryFingerprint(runsAllGolden)).toBe('43da23ca587ed42f')
    expect(listQueryFingerprint({ endpoint: 'runs', keyword: 'x' })).toBe('00f6ce16c84b1a43')
    expect(canonicalFilterString({ endpoint: 'jobs', keyword: 'x' })).toBe(
      '4:jobs1:x3:all3:all3:all10:updated_at4:desc',
    )
    expect(fp).toBe('b05ec8b7ea4086db')
    expect(listQueryFingerprint({ endpoint: 'jobs', keyword: 'x', limit: 5, cursor: 'ignored' })).toBe(fp)
    expect(listQueryFingerprint({ endpoint: 'jobs', keyword: 'x', limit: 199 })).toBe(fp)
    expect(listQueryFingerprint({ endpoint: 'jobs', keyword: 'y' })).not.toBe(fp)
    expect(listQueryFingerprint({ endpoint: 'jobs', keyword: 'x', sort: 'name' })).not.toBe(fp)
    expect(listQueryFingerprint({ endpoint: 'jobs', keyword: 'x', status: 'failed' })).not.toBe(fp)
  })
})

describe('listPagination: 响应解析与合并', () => {
  it('旧数组包装为 envelope，total=null、legacy=true', () => {
    const raw = [{ id: 1 }, { id: 2 }]
    const page = parseEnvelopeOrLegacy<{ id: number }>(raw)
    expect(page).toEqual({
      items: [{ id: 1 }, { id: 2 }],
      next_cursor: null,
      has_more: false,
      total: null,
      legacy: true,
    })
    expect(page.items).not.toBe(raw)
    expect(page.total).toBeNull()
  })

  it('旧 runs-all 对象 {from,to,kind,items} 包装并保留生效范围', () => {
    const page = parseEnvelopeOrLegacy<{ id: number }>(
      { from: '2026-01-01', to: '2026-01-31', kind: 'all', items: [{ id: 9 }] },
      'runs-all-object',
    )
    expect(page.items).toEqual([{ id: 9 }])
    expect(page.from).toBe('2026-01-01')
    expect(page.to).toBe('2026-01-31')
    expect(page.kind).toBe('all')
    expect(page.legacy).toBe(true)
    expect(page.has_more).toBe(false)
    expect(page.next_cursor).toBeNull()
    expect(page.total).toBeNull()
  })

  it('新 envelope 校验并保留 null total / 数字 total / from-to-kind', () => {
    const page = parseEnvelopeOrLegacy<{ id: number }>({
      items: [{ id: 1 }],
      next_cursor: 'opaque-next',
      has_more: true,
      total: null,
      from: '2026-02-01',
      to: '2026-02-28',
      kind: 'table',
    })
    expect(page).toEqual({
      items: [{ id: 1 }],
      next_cursor: 'opaque-next',
      has_more: true,
      total: null,
      from: '2026-02-01',
      to: '2026-02-28',
      kind: 'table',
    })
    const known = parseEnvelopeOrLegacy<{ id: number }>({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 1234,
    })
    expect(known.total).toBe(1234)
    const omitted = parseEnvelopeOrLegacy<{ id: number }>({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    expect(omitted.total).toBeNull()
    const omittedNext = parseEnvelopeOrLegacy<{ id: number }>({
      items: [],
      has_more: false,
      total: null,
    })
    expect(omittedNext.next_cursor).toBeNull()
  })

  it('非法 envelope：非数组 items、坏 has_more/cursor/total、HTML 均抛错', () => {
    const invalid: unknown[] = [
      null,
      'html',
      '<html></html>',
      42,
      { has_more: false, next_cursor: null, total: null },
      { items: 'x', has_more: false, next_cursor: null, total: null },
      { items: [], has_more: 'false', next_cursor: null, total: null },
      { items: [], has_more: false, next_cursor: 'cursor', total: null },
      { items: [], has_more: true, next_cursor: null, total: null },
      { items: [], has_more: true, next_cursor: '   ', total: null },
      { items: [], has_more: false, next_cursor: null, total: -1 },
      { items: [], has_more: false, next_cursor: null, total: '5' },
      { items: [], has_more: false, next_cursor: null, total: 1.5 },
    ]
    for (const raw of invalid) {
      expect(() => parseEnvelopeOrLegacy(raw)).toThrow(ListQueryError)
    }
  })

  it('mergePage：保持已有顺序、去重（先到者保留）、不修改输入', () => {
    const existing = [
      { id: 1, title: '一' },
      { id: 2, title: '二' },
    ]
    const page: PageResponse<{ id: number; title: string }> = {
      items: [
        { id: 2, title: '新二' },
        { id: 3, title: '三' },
        { id: 1, title: '新一' },
      ],
      next_cursor: null,
      has_more: false,
      total: null,
    }
    const merged = mergePage(existing, page)
    expect(merged).toEqual([
      { id: 1, title: '一' },
      { id: 2, title: '二' },
      { id: 3, title: '三' },
    ])
    expect(existing).toHaveLength(2)
    expect(page.items).toHaveLength(3)
    expect(mergePage(existing, [{ id: 5, title: '五' }])).toEqual([
      ...existing,
      { id: 5, title: '五' },
    ])
  })

  it('相同 started_at 的不同 id 都保留；重复 id 仍按唯一键去重', () => {
    const existing = [
      { id: 10, started_at: '2026-01-01T10:00:00+08:00', role: 'first' },
      { id: 11, started_at: '2026-01-01T10:00:00+08:00', role: 'second' },
    ]
    const page: PageResponse<{ id: number; started_at: string; role: string }> = {
      items: [
        { id: 12, started_at: '2026-01-01T10:00:00+08:00', role: 'third' },
        { id: 11, started_at: '2026-01-01T10:00:00+08:00', role: 'duplicate' },
      ],
      next_cursor: null,
      has_more: false,
      total: null,
    }
    expect(mergePage(existing, page).map((x) => [x.id, x.role])).toEqual([
      [10, 'first'],
      [11, 'second'],
      [12, 'third'],
    ])
  })

  it('混合历史默认键：table/chain 同 id 不互相吞；view id=0 用时间+名称区分', () => {
    const a = { kind: 'table', id: 7, started_at: '2026-01-01T00:00:00+08:00', name: 'T' }
    const b = { kind: 'chain', id: 7, started_at: '2026-01-01T00:00:00+08:00', name: 'C' }
    const v1 = { kind: 'view', id: 0, started_at: '2026-01-01 00:00:00', name: 'MV1' }
    const v2 = { kind: 'view', id: 0, started_at: '2026-01-02 00:00:00', name: 'MV2' }
    const merged = mergePage([], [a, b, v1, v2, { ...b, name: 'C2' }, { ...v1 }])
    expect(merged).toEqual([a, b, v1, v2])
    expect(defaultPageItemKey(v1)).toBe('view:0:2026-01-01 00:00:00:MV1')
    expect(defaultPageItemKey(a)).toBe('table:7')
    expect(defaultPageItemKey({ id: 9 })).toBe('9')
    expect(() => defaultPageItemKey({ name: 'no-id' })).toThrow(ListQueryError)
  })

  it('自定义 keyOf 可覆盖默认键', () => {
    const existing = [{ id: 0, kind: 'view', name: 'A', started_at: '2026-01-01' }]
    const incoming = [{ id: 0, kind: 'view', name: 'B', started_at: '2026-01-01' }]
    const merged = mergePage(existing, incoming, { keyOf: (x) => `${x.kind}:${x.name}` })
    expect(merged).toHaveLength(2)
  })

  it('nextPageRequest：仅 has_more=true 且有 next_cursor 才继续；不修改 filters', () => {
    const filters: PageRequest = { endpoint: 'jobs', keyword: 'x', limit: 50 }
    const page: PageResponse<{ id: number }> = {
      items: [{ id: 1 }],
      next_cursor: 'next-token',
      has_more: true,
      total: null,
    }
    expect(nextPageRequest(filters, page)).toEqual({ ...filters, cursor: 'next-token' })
    expect(filters.cursor).toBeUndefined()
    expect(nextPageRequest(filters, { ...page, has_more: false })).toBeNull()
    expect(nextPageRequest(filters, { ...page, next_cursor: null })).toBeNull()
    expect(nextPageRequest(filters, { ...page, next_cursor: '' })).toBeNull()
    const legacy = parseEnvelopeOrLegacy<{ id: number }>([{ id: 1 }])
    expect(nextPageRequest(filters, legacy)).toBeNull()
  })
})

describe('listPagination: 请求序号守卫', () => {
  it('旧响应失效；invalidate（筛选变化/卸载）让全部在途响应失效', () => {
    const guard = new PageRequestGuard()
    const first = guard.next()
    const second = guard.next()
    expect(guard.isCurrent(first)).toBe(false)
    expect(guard.isCurrent(second)).toBe(true)
    guard.invalidate()
    expect(guard.isCurrent(second)).toBe(false)
    const third = guard.next()
    expect(guard.isCurrent(third)).toBe(true)
    expect(guard.isCurrent(first)).toBe(false)

    const seq = createRequestSequence()
    const stale = seq.next()
    const latest = seq.next()
    const applied: string[] = []
    if (seq.isCurrent(stale)) applied.push('stale')
    if (seq.isCurrent(latest)) applied.push('latest')
    expect(applied).toEqual(['latest'])
  })
})
