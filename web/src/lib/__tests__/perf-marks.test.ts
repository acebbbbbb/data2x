import { describe, expect, it } from 'vitest'
import { PERF_OPS, classifyApiRequest, extractRequestInfo } from '../perf-marks'

describe('classifyApiRequest：关键操作映射', () => {
  it('任务列表载入 / 保存任务', () => {
    expect(classifyApiRequest('GET', '/api/jobs')).toMatchObject({
      method: 'GET',
      endpoint: 'jobs-list',
      op: PERF_OPS.jobsList,
      keyOp: true,
    })
    expect(classifyApiRequest('POST', '/api/jobs')).toMatchObject({
      endpoint: 'job-save',
      op: PERF_OPS.jobSave,
      keyOp: true,
    })
  })

  it('打开任务编辑器 / 保存编辑', () => {
    expect(classifyApiRequest('GET', '/api/jobs/42')).toMatchObject({
      endpoint: 'job-detail',
      op: PERF_OPS.jobOpen,
      keyOp: true,
    })
    expect(classifyApiRequest('PUT', '/api/jobs/42')).toMatchObject({
      endpoint: 'job-save',
      op: PERF_OPS.jobSave,
      keyOp: true,
    })
    expect(classifyApiRequest('DELETE', '/api/jobs/42')).toMatchObject({
      endpoint: 'job-delete',
      op: PERF_OPS.apiOther,
      keyOp: false,
    })
    expect(classifyApiRequest('POST', '/api/jobs/42/run')).toMatchObject({ endpoint: 'job-run', keyOp: false })
    expect(classifyApiRequest('GET', '/api/jobs/graph')).toMatchObject({ endpoint: 'jobs-graph', keyOp: false })
    expect(classifyApiRequest('POST', '/api/jobs/preview')).toMatchObject({ endpoint: 'job-preview', keyOp: false })
  })

  it('运行记录查询：/api/runs 与 /api/runs/all 均映射到 runs:query；详情不算查询', () => {
    expect(classifyApiRequest('GET', '/api/runs', '?limit=100')).toMatchObject({
      endpoint: 'runs-list',
      op: PERF_OPS.runsQuery,
      keyOp: true,
      queryKeys: ['limit'],
      hasQuery: true,
    })
    expect(classifyApiRequest('GET', '/api/runs/all', '?from=2026-01-01&to=2026-01-02&kind=table&limit=100')).toMatchObject({
      endpoint: 'runs-history',
      op: PERF_OPS.runsQuery,
      keyOp: true,
      queryKeys: ['from', 'to', 'kind', 'limit'],
    })
    expect(classifyApiRequest('GET', '/api/runs/17')).toMatchObject({ endpoint: 'run-detail', keyOp: false })
    expect(classifyApiRequest('POST', '/api/runs/17/retry')).toMatchObject({ endpoint: 'run-action', keyOp: false })
    expect(classifyApiRequest('GET', '/api/runs/all/table/9')).toMatchObject({ endpoint: 'runs-history-detail', keyOp: false })
  })

  it('目标连接 schemas / 目标表搜索 / 列加载：全链路映射，但不保留 schema/table/q 值', () => {
    const schemas = classifyApiRequest('GET', '/api/connections/3/schemas')
    expect(schemas).toMatchObject({ endpoint: 'schemas-load', op: PERF_OPS.schemasLoad, keyOp: true })
    expect(JSON.stringify(schemas)).not.toContain('connections')

    const tables = classifyApiRequest('GET', '/api/connections/3/schemas/warehouses/tables', '?q=T_1800_SECRET&limit=40&offset=0')
    expect(tables).toMatchObject({
      endpoint: 'tables-search',
      op: PERF_OPS.tablesSearch,
      keyOp: true,
      queryKeys: ['q', 'limit', 'offset'],
      hasQuery: true,
    })
    expect(JSON.stringify(tables)).not.toMatch(/T_1800|warehouses|connections/)
    expect(JSON.stringify(tables)).not.toContain('SECRET')

    expect(classifyApiRequest('GET', '/api/connections/3/schemas/warehouses/tables/T_1800/columns')).toMatchObject({
      endpoint: 'columns-load',
      op: PERF_OPS.columnsLoad,
      keyOp: true,
    })
    expect(classifyApiRequest('GET', '/api/connections/3/schemas/warehouses/tables/T_1800/columns')?.endpoint).not.toContain('T_1800')
    expect(classifyApiRequest('GET', '/api/connections/999/schemas/warehouses2/tables', '?q=U_01&limit=40')?.endpoint).toBe('tables-search')
  })

  it('modeling 与其他 API 走通用 measure；未知路径只留一级资源名', () => {
    expect(classifyApiRequest('POST', '/api/modeling/sql', '?x=1')).toMatchObject({
      endpoint: 'modeling',
      op: PERF_OPS.modeling,
      keyOp: true,
      queryKeys: ['x'],
    })
    const other = classifyApiRequest('GET', '/api/chains/123', '?token=secret-value&name=abc')
    expect(other).toMatchObject({ endpoint: 'api:chains', op: PERF_OPS.apiOther, keyOp: false })
    expect(other?.queryKeys).toEqual(['name'])
    expect(JSON.stringify(other)).not.toMatch(/secret-value|123|abc/)
  })

  it('诊断/鉴权/健康接口与非 /api 请求不跟踪', () => {
    expect(classifyApiRequest('POST', '/api/diag/jank')).toBeNull()
    expect(classifyApiRequest('GET', '/api/auth/me')).toBeNull()
    expect(classifyApiRequest('GET', '/api/health')).toBeNull()
    expect(classifyApiRequest('GET', '/assets/app.js')).toBeNull()
    expect(classifyApiRequest('GET', '/')).toBeNull()
  })

  it('敏感 query key 名也不保留（只记录非敏感键名）', () => {
    const info = classifyApiRequest('GET', '/api/runs/all', '?token=secret&access_token=x&password=p&api_key=k&from=2026-01-01')
    expect(info?.queryKeys).toEqual(['from'])
    expect(JSON.stringify(info)).not.toMatch(/secret|password|api_key|access_token|token/)
  })
})

describe('extractRequestInfo：从 fetch 入参提取，不读取 body', () => {
  it('支持相对 URL / 绝对 URL / URL 对象 / Request-like，init.method 优先', () => {
    expect(extractRequestInfo('/api/jobs?x=1', undefined, 'http://127.0.0.1:18877/jobs')).toEqual({
      method: 'GET',
      pathname: '/api/jobs',
      search: '?x=1',
    })
    expect(extractRequestInfo('http://127.0.0.1:18877/api/runs?limit=50', { method: 'post' })).toEqual({
      method: 'POST',
      pathname: '/api/runs',
      search: '?limit=50',
    })
    expect(extractRequestInfo(new URL('http://h.test/api/jobs/7'), { method: 'put' })).toEqual({
      method: 'PUT',
      pathname: '/api/jobs/7',
      search: '',
    })
    expect(extractRequestInfo({ url: 'http://h.test/api/jobs/7', method: 'PATCH', body: 'secret-body' }, undefined)).toEqual({
      method: 'PATCH',
      pathname: '/api/jobs/7',
      search: '',
    })
    expect(extractRequestInfo({ url: 'http://h.test/api/jobs/7', method: 'PATCH' }, { method: 'delete' })?.method).toBe('DELETE')
  })

  it('非法/非 http 输入返回 null', () => {
    expect(extractRequestInfo(null)).toBeNull()
    expect(extractRequestInfo('')).toBeNull()
    expect(extractRequestInfo('data:text/plain,hi')).toBeNull()
    expect(extractRequestInfo({ foo: 'bar' })).toBeNull()
  })

  it('返回值只有 method/pathname/search，不包含 body/headers', () => {
    const info = extractRequestInfo('/api/jobs?x=1', { method: 'POST', body: '{"name":"secret-name"}', headers: { authorization: 'Bearer secret' } } as RequestInit)
    expect(Object.keys(info ?? {}).sort()).toEqual(['method', 'pathname', 'search'])
    expect(JSON.stringify(info)).not.toMatch(/secret|authorization|body|headers/)
  })
})
