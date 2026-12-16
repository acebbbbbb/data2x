import { describe, expect, it } from 'vitest'
import {
  buildApiBody,
  buildApiQuery,
  buildCurlExample,
  buildDataApiPayload,
  mergeParamPreview,
  parseKeyLimits,
  validateApiName,
  validateApiNumberFields,
  validateApiSql,
  validateExtraParamRows,
  type ApiFormState,
  type ApiParamRow,
} from '../dataApiModel'

function param(overrides: Partial<ApiParamRow> = {}): ApiParamRow {
  return { name: 'since', type: 'date', required: true, default: '', desc: '起始日期', ...overrides }
}

function form(overrides: Partial<ApiFormState> = {}): ApiFormState {
  return {
    name: 'billing_by_area',
    title: '按区域汇总账单',
    sql: 'select AREA, count(*) as cnt from T where FKDAT >= :since group by AREA',
    method: 'GET',
    max_rows: 1000,
    timeout_secs: 20,
    cache_secs: 0,
    enabled: true,
    ...overrides,
  }
}

const numbers = (max_rows: unknown, timeout_secs: unknown = 20, cache_secs: unknown = 0) => ({
  max_rows,
  timeout_secs,
  cache_secs,
})

describe('DataApi 接口名 / SQL / 数值 / 额外参数校验', () => {
  it('接口名：必填；仅允许字母数字下划线短横线，1–64 位', () => {
    expect(validateApiName('')).toBe('请填写接口名（用于 /open/<接口名>）')
    expect(validateApiName('   ')).toBe('请填写接口名（用于 /open/<接口名>）')
    expect(validateApiName('my_api-01')).toBe('')
    expect(validateApiName('a')).toBe('')
    expect(validateApiName('a'.repeat(64))).toBe('')
    expect(validateApiName('a'.repeat(65))).toBe('接口名只能使用字母、数字、下划线或短横线，1–64 位')
    expect(validateApiName('my api')).toContain('只能使用字母、数字')
    expect(validateApiName('接口名')).toContain('只能使用字母、数字')
    expect(validateApiName('a/b')).toContain('只能使用字母、数字')
    expect(validateApiName('a.b')).toContain('只能使用字母、数字')
  })

  it('SQL：只允许 SELECT / WITH 开头且不含分号（前后空白忽略）', () => {
    expect(validateApiSql('')).toBe('请填写 SQL（只允许 SELECT / WITH 开头的只读查询）')
    expect(validateApiSql('   ')).toBe('请填写 SQL（只允许 SELECT / WITH 开头的只读查询）')
    expect(validateApiSql('delete from T')).toBe('只允许 SELECT / WITH 开头的只读查询')
    expect(validateApiSql('selectx 1')).toBe('只允许 SELECT / WITH 开头的只读查询')
    expect(validateApiSql('  select 1')).toBe('')
    expect(validateApiSql('WITH x AS (select 1) select * from x')).toBe('')
    expect(validateApiSql('with x as (select 1) select * from x')).toBe('')
    expect(validateApiSql('select 1;')).toBe('SQL 里不能有分号（一次只执行一条语句）')
    expect(validateApiSql('select 1; select 2')).toBe('SQL 里不能有分号（一次只执行一条语句）')
  })

  it('数值：max_rows 1–10000 整数、timeout 1–60 整数、cache 0–3600 有限数', () => {
    expect(validateApiNumberFields(numbers(1000))).toBe('')
    expect(validateApiNumberFields(numbers(1, 1, 0))).toBe('')
    expect(validateApiNumberFields(numbers(10000, 60, 3600))).toBe('')
    expect(validateApiNumberFields(numbers('100'))).toBe('')
    expect(validateApiNumberFields(numbers(0))).toBe('最多返回行数需为 1–10000 的整数')
    expect(validateApiNumberFields(numbers(10001))).toBe('最多返回行数需为 1–10000 的整数')
    expect(validateApiNumberFields(numbers(1.5))).toBe('最多返回行数需为 1–10000 的整数')
    expect(validateApiNumberFields(numbers('abc'))).toBe('最多返回行数需为 1–10000 的整数')
    expect(validateApiNumberFields(numbers(1000, 0))).toBe('超时需为 1–60 秒的整数')
    expect(validateApiNumberFields(numbers(1000, 61))).toBe('超时需为 1–60 秒的整数')
    expect(validateApiNumberFields(numbers(1000, 2.5))).toBe('超时需为 1–60 秒的整数')
    expect(validateApiNumberFields(numbers(1000, 20, -1))).toBe('缓存需为 0–3600 秒')
    expect(validateApiNumberFields(numbers(1000, 20, 3601))).toBe('缓存需为 0–3600 秒')
    expect(validateApiNumberFields(numbers(1000, 20, Number.NaN))).toBe('缓存需为 0–3600 秒')
    // 校验顺序：max_rows 优先于 timeout，timeout 优先于 cache
    expect(validateApiNumberFields(numbers(0, 0, -1))).toBe('最多返回行数需为 1–10000 的整数')
    expect(validateApiNumberFields(numbers(100, 0, -1))).toBe('超时需为 1–60 秒的整数')
  })

  it('额外参数：空行、非法标识符、重复名（trim 后比较）给出带行号的错误', () => {
    expect(validateExtraParamRows([])).toBe('')
    expect(validateExtraParamRows([{ name: 'foo' }, { name: '_bar2' }])).toBe('')
    expect(validateExtraParamRows([{ name: 'ok' }, { name: '  ' }])).toBe(
      '「其它参数」第 2 行还没填参数名，请补上或删除这一行',
    )
    expect(validateExtraParamRows([{ name: '1bad' }])).toContain('第 1 行的参数名只能使用字母、数字、下划线，且不能以数字开头')
    expect(validateExtraParamRows([{ name: 'a-b' }])).toContain('只能使用字母、数字、下划线')
    expect(validateExtraParamRows([{ name: 'foo' }, { name: ' foo ' }])).toBe(
      '「其它参数」里有重复的参数名「foo」',
    )
    expect(validateExtraParamRows([{ name: 'Foo' }, { name: 'foo' }])).toBe('')
  })
})

describe('DataApi 入参合并（占位符 + 别名过滤 + 额外参数）', () => {
  const p = param({ name: 'since', type: 'date', required: true, default: '2026-01-01', desc: '' })
  const extra = param({ name: 'limit', type: 'number', required: false, default: '100', desc: '条数' })

  it('有占位符：只用占位符 + 额外参数，不自动追加 filterCol；同名去重且占位符优先', () => {
    const out = mergeParamPreview([p], [extra, param({ name: 'since', type: 'number' })], 'AREA', true)
    expect(out).toEqual([p, extra])
  })

  it('无占位符：插入别名过滤列（string / 非必填 / 固定说明），位于占位符之后、额外参数之前', () => {
    const out = mergeParamPreview([], [extra], 'AREA', false)
    expect(out).toEqual([
      { name: 'AREA', type: 'string', required: false, default: '', desc: '按这一列过滤' },
      extra,
    ])
    // 占位符列表非空时仍排在过滤列之前；filterCol 为空则不生成占位行。
    expect(mergeParamPreview([p], [extra], '', false)).toEqual([p, extra])
  })

  it('过滤列与额外参数同名时保留过滤列；空 name 行被忽略', () => {
    const out = mergeParamPreview([], [param({ name: 'AREA', type: 'number', desc: '手写' })], 'AREA', false)
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ name: 'AREA', type: 'string', required: false, default: '', desc: '按这一列过滤' })
    expect(mergeParamPreview([param({ name: '' })], [], '', false)).toEqual([])
  })
})

describe('DataApi 保存 payload', () => {
  it('保持原有字段与转换：name trim；default/desc 空串转 undefined；columns 复制', () => {
    const cols = ['AREA', 'cnt']
    const payload = buildDataApiPayload(
      form({ name: '  billing_by_area  ' }),
      [
        param({ name: 'since', type: '', required: true, default: '', desc: '' }),
        param({ name: 'area', type: 'string', required: false, default: '华东', desc: '区域' }),
      ],
      cols,
    )
    expect(payload).toEqual({
      name: 'billing_by_area',
      title: '按区域汇总账单',
      sql: form().sql,
      params: [
        { name: 'since', type: 'string', required: true, default: undefined, desc: undefined },
        { name: 'area', type: 'string', required: false, default: '华东', desc: '区域' },
      ],
      method: 'GET',
      columns: ['AREA', 'cnt'],
      max_rows: 1000,
      timeout_secs: 20,
      cache_secs: 0,
      enabled: true,
    })
    // 输出列数组独立，不随后续组件状态修改污染已生成 payload。
    cols.push('later')
    expect(payload.columns).toEqual(['AREA', 'cnt'])
    // 不携带 id / conn_id 等额外字段。
    expect(Object.keys(payload).sort()).toEqual(
      ['cache_secs', 'columns', 'enabled', 'max_rows', 'method', 'name', 'params', 'sql', 'timeout_secs', 'title'].sort(),
    )
  })

  it('POST / 禁用 / 数值字段与 title、sql 原样透传（title 不 trim，sql 不 trim）', () => {
    const payload = buildDataApiPayload(
      form({ name: 'x', title: ' 标题 ', sql: '  select 1 ', method: 'POST', max_rows: 10, timeout_secs: 1, cache_secs: 3600, enabled: false }),
      [],
      [],
    )
    expect(payload).toMatchObject({
      name: 'x',
      title: ' 标题 ',
      sql: '  select 1 ',
      method: 'POST',
      max_rows: 10,
      timeout_secs: 1,
      cache_secs: 3600,
      enabled: false,
      params: [],
      columns: [],
    })
  })
})

describe('DataApi curl 示例', () => {
  const params = [
    param({ name: 'since', type: 'date', default: '2026-01-01' }),
    param({ name: 'keyword', type: 'string', default: '', required: false }),
    param({ name: 'AREA', type: 'string', default: '华东', required: false }),
  ]

  it('query：值优先 tryVals → default → 省略号；编码值不编码参数名；无占位符时排除别名过滤列', () => {
    expect(buildApiQuery(params, { keyword: 'a b&c' }, 'AREA', false)).toBe(
      'since=2026-01-01&keyword=a%20b%26c',
    )
    expect(buildApiQuery(params, { keyword: 'a b&c' }, 'AREA', true)).toBe(
      'since=2026-01-01&keyword=a%20b%26c&AREA=%E5%8D%8E%E4%B8%9C',
    )
    expect(buildApiQuery(params.slice(0, 2), {}, '', false)).toBe('since=2026-01-01&keyword=%E2%80%A6')
  })

  it('body：全部参数，顺序按入参，值缺失时 default → 空串', () => {
    const json = buildApiBody(params, { keyword: 'abc' })
    expect(json).toBe('{"since":"2026-01-01","keyword":"abc","AREA":"华东"}')
    expect(JSON.parse(buildApiBody(params.slice(0, 2), {}))).toEqual({ since: '2026-01-01', keyword: '' })
  })

  it('GET：有 query 拼 ?，无 query 不拼；POST：带 JSON body 与 Content-Type', () => {
    const base = {
      origin: 'https://data2x.example',
      params: params.slice(0, 2),
      tryVals: { keyword: 'abc' },
      filterCol: '',
      hasPlaceholder: true,
    }
    expect(buildCurlExample({ ...base, name: 'billing', method: 'GET' })).toBe(
      `curl -H "Authorization: Bearer <你的密钥>" "https://data2x.example/open/billing?since=2026-01-01&keyword=abc"`,
    )
    expect(buildCurlExample({ ...base, name: '<接口名>', method: 'GET', params: [], tryVals: {} })).toBe(
      `curl -H "Authorization: Bearer <你的密钥>" "https://data2x.example/open/<接口名>"`,
    )
    const post = buildCurlExample({ ...base, name: 'billing', method: 'post' })
    expect(post).toContain('curl -X POST')
    expect(post).toContain('-H "Content-Type: application/json"')
    expect(post).toContain(`-d '{"since":"2026-01-01","keyword":"abc"}'`)
    expect(post).toContain('"https://data2x.example/open/billing"')
    expect(post).not.toContain('?')
  })

  it('GET 且无占位符：别名过滤列不进 query（与拆分前一致）', () => {
    const curl = buildCurlExample({
      name: 'billing',
      method: 'GET',
      origin: 'http://localhost:8787',
      params,
      tryVals: { keyword: 'abc' },
      filterCol: 'AREA',
      hasPlaceholder: false,
    })
    expect(curl).toBe(
      'curl -H "Authorization: Bearer <你的密钥>" "http://localhost:8787/open/billing?since=2026-01-01&keyword=abc"',
    )
  })
})

describe('DataApi 密钥限额解析', () => {
  it('合法值：数值或可转数字的字符串都转成 number', () => {
    expect(parseKeyLimits({ per_minute: 60, qps: 0, quota_per_day: 0 })).toEqual({
      ok: true,
      value: { per_minute: 60, qps: 0, quota_per_day: 0 },
    })
    expect(parseKeyLimits({ per_minute: '120', qps: '2.5', quota_per_day: '1000' })).toEqual({
      ok: true,
      value: { per_minute: 120, qps: 2.5, quota_per_day: 1000 },
    })
  })

  it('每分钟次数必须 ≥1；非法先报此错', () => {
    for (const v of [0, -1, Number.NaN, 'abc', undefined]) {
      expect(parseKeyLimits({ per_minute: v, qps: -1, quota_per_day: -1 })).toEqual({
        ok: false,
        error: '每分钟次数至少为 1',
      })
    }
  })

  it('QPS 与日配额必须 ≥0；0 表示不限', () => {
    expect(parseKeyLimits({ per_minute: 1, qps: -0.01, quota_per_day: -1 })).toEqual({
      ok: false,
      error: 'QPS 不能小于 0（0 表示不限）',
    })
    expect(parseKeyLimits({ per_minute: 1, qps: 0, quota_per_day: -1 })).toEqual({
      ok: false,
      error: '日配额不能小于 0（0 表示不限）',
    })
    expect(parseKeyLimits({ per_minute: 1, qps: Number.POSITIVE_INFINITY, quota_per_day: 0 })).toEqual({
      ok: false,
      error: 'QPS 不能小于 0（0 表示不限）',
    })
    expect(parseKeyLimits({ per_minute: 1, qps: 0, quota_per_day: 0 })).toEqual({
      ok: true,
      value: { per_minute: 1, qps: 0, quota_per_day: 0 },
    })
  })
})
