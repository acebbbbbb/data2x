import { describe, expect, it } from 'vitest'
import type { Connection, HealthContract, TableInfo } from '../../api'
import {
  LAG_SECONDS_MAX,
  TABLE_LIMIT,
  buildContractPayload,
  contractFormFrom,
  contractTableHint,
  emptyContractErrors,
  kindLabel,
  matchConnection,
  schemaOptionsWithFallback,
  tableOptionsWithFallback,
  validateContract,
  type ContractFormState,
} from '../dataHealthContract'

const baseContract: HealthContract = {
  id: 5,
  kind: 'table',
  conn_id: 2,
  schema: 'SAPDATA',
  tbl: 'T1',
  date_col: 'FKDAT',
  key_cols: 'ID',
  max_lag_secs: 7200,
  row_delta_pct: 20,
  src_conn_id: 0,
  src_schema: '',
  src_tbl: '',
  enabled: true,
  note: '备注',
}

function form(overrides: Partial<ContractFormState> = {}): ContractFormState {
  return {
    id: 5,
    kind: 'table',
    conn_id: 2,
    schema: 'SAPDATA',
    tbl: 'T1',
    date_col: 'FKDAT',
    key_cols: 'ID',
    row_delta_pct: 20,
    enabled: true,
    note: '备注',
    src_conn_id: 0,
    src_schema: '',
    src_tbl: '',
    ...overrides,
  }
}

function conn(overrides: Partial<Connection> = {}): Connection {
  return { id: 42, name: 'H4P 生产库', kind: 'hana', host: 'h', port: 1, username: 'u', created_at: '', ...overrides }
}

function tableInfo(name: string, comment: string | null = null): TableInfo {
  return { schema: 'S', name, kind: 'TABLE', comment }
}

describe('数据契约初始表单归一化', () => {
  it('回填已有契约全部字段，并把 max_lag_secs 换算成小时', () => {
    const { form: f, lagHours } = contractFormFrom(baseContract)
    expect(f).toEqual({
      id: 5,
      kind: 'table',
      conn_id: 2,
      schema: 'SAPDATA',
      tbl: 'T1',
      date_col: 'FKDAT',
      key_cols: 'ID',
      row_delta_pct: 20,
      enabled: true,
      note: '备注',
      src_conn_id: 0,
      src_schema: '',
      src_tbl: '',
    })
    expect(lagHours).toBe(2)
    expect(contractFormFrom({ ...baseContract, max_lag_secs: 5400 }).lagHours).toBe(1.5)
  })

  it('缺省/旧数据回落：row_delta_pct=30、enabled 默认 true、id null、字符串 ID 转数字、非 mv 归为 table', () => {
    const legacy = {
      ...baseContract,
      id: undefined,
      kind: 'view',
      conn_id: '7',
      schema: '',
      tbl: '',
      date_col: undefined,
      key_cols: undefined,
      row_delta_pct: undefined,
      enabled: undefined,
      note: undefined,
      src_conn_id: '3',
      src_schema: undefined,
      src_tbl: undefined,
      max_lag_secs: undefined,
    } as unknown as HealthContract
    const { form: f, lagHours } = contractFormFrom(legacy)
    expect(f.id).toBeNull()
    expect(f.kind).toBe('table')
    expect(f.conn_id).toBe(7)
    expect(f.schema).toBe('')
    expect(f.tbl).toBe('')
    expect(f.date_col).toBe('')
    expect(f.key_cols).toBe('')
    expect(f.row_delta_pct).toBe(30)
    expect(f.enabled).toBe(true)
    expect(f.note).toBe('')
    expect(f.src_conn_id).toBe(3)
    expect(f.src_schema).toBe('')
    expect(f.src_tbl).toBe('')
    expect(lagHours).toBe(0)
  })

  it('保留显式 mv、enabled=false、id=0 与 max_lag_secs=0', () => {
    const { form: f, lagHours } = contractFormFrom({
      ...baseContract,
      id: 0,
      kind: 'mv',
      enabled: false,
      max_lag_secs: 0,
    })
    expect(f.id).toBe(0)
    expect(f.kind).toBe('mv')
    expect(f.enabled).toBe(false)
    expect(lagHours).toBe(0)
  })
})

describe('数据契约连接检索与选项兜底', () => {
  it('kindLabel：已知类型转中文展示名，未知类型原样或“未知类型”', () => {
    expect(kindLabel('hana')).toBe('HANA')
    expect(kindLabel('mysql')).toBe('MySQL')
    expect(kindLabel('doris')).toBe('Doris')
    expect(kindLabel('oracle')).toBe('oracle')
    expect(kindLabel('')).toBe('未知类型')
  })

  it('matchConnection：空关键词全匹配；按名称 / 类型 / 中文类型 / #编号 / 纯编号，大小写不敏感', () => {
    const c = conn()
    expect(matchConnection(c, '')).toBe(true)
    expect(matchConnection(c, '   ')).toBe(true)
    expect(matchConnection(c, 'h4p')).toBe(true)
    expect(matchConnection(c, ' 生产库 ')).toBe(true)
    expect(matchConnection(c, 'HANA')).toBe(true)
    expect(matchConnection(c, '#42')).toBe(true)
    expect(matchConnection(c, '42')).toBe(true)
    expect(matchConnection(c, 'mysql')).toBe(false)
    expect(matchConnection(c, '43')).toBe(false)
    // 未知类型仍可用 kind 原文搜到；kind 为空时展示为“未知类型”
    const unknown = conn({ name: 'X', kind: 'oracle' as Connection['kind'], id: 9 })
    expect(matchConnection(unknown, 'oracle')).toBe(true)
    expect(matchConnection(unknown, '未知类型')).toBe(false)
    expect(matchConnection(conn({ kind: '' as Connection['kind'] }), '未知类型')).toBe(true)
    // 名称缺失时不应抛错
    expect(matchConnection(conn({ name: undefined as unknown as string }), '#42')).toBe(true)
  })

  it('schemaOptionsWithFallback：新列表拷贝；已选不在列表时置顶兜底；空值不追加', () => {
    const input = ['A', 'B']
    expect(schemaOptionsWithFallback(input, 'C')).toEqual(['C', 'A', 'B'])
    expect(input).toEqual(['A', 'B'])
    expect(schemaOptionsWithFallback(input, 'B')).toEqual(['A', 'B'])
    expect(schemaOptionsWithFallback(input, '')).toEqual(['A', 'B'])
    expect(schemaOptionsWithFallback([], 'OLD')).toEqual(['OLD'])
    expect(schemaOptionsWithFallback([], '')).toEqual([])
  })

  it('tableOptionsWithFallback：comment null 统一为空串；当前值不在结果页时置顶兜底', () => {
    const input = [tableInfo('A', '注释'), tableInfo('B', null)]
    expect(tableOptionsWithFallback(input, 'C')).toEqual([
      { name: 'C', comment: '' },
      { name: 'A', comment: '注释' },
      { name: 'B', comment: '' },
    ])
    expect(tableOptionsWithFallback(input, 'B')).toEqual([
      { name: 'A', comment: '注释' },
      { name: 'B', comment: '' },
    ])
    expect(tableOptionsWithFallback(input, '')).toHaveLength(2)
    expect(tableOptionsWithFallback([], 'OLD')).toEqual([{ name: 'OLD', comment: '' }])
    expect(input).toHaveLength(2)
  })
})

describe('数据契约表搜索提示', () => {
  const base = { schema: 'S', loading: false, error: '', total: 3, loaded: 3, query: '' }

  it('未选 schema / 加载中 / 报错 / 无结果时不提示', () => {
    expect(contractTableHint({ ...base, schema: '' })).toBe('')
    expect(contractTableHint({ ...base, loading: true })).toBe('')
    expect(contractTableHint({ ...base, error: 'boom' })).toBe('')
    expect(contractTableHint({ ...base, total: 0 })).toBe('')
  })

  it('未截断：有搜索词显示“匹配 N 张表”，否则“共 N 张表”', () => {
    expect(contractTableHint(base)).toBe('共 3 张表')
    expect(contractTableHint({ ...base, query: '  ' })).toBe('共 3 张表')
    expect(contractTableHint({ ...base, query: ' ACD ' })).toBe('匹配 3 张表')
  })

  it('触达单次上限：目标端按是否有搜索词切换“继续/可”文案', () => {
    const hit = { ...base, total: 250, loaded: TABLE_LIMIT }
    expect(contractTableHint(hit)).toBe(
      '匹配 250 张表，仅显示前 200 张（单次上限 200 张）；可输入关键词缩小范围。',
    )
    expect(contractTableHint({ ...hit, query: 'ACD' })).toBe(
      '匹配 250 张表，仅显示前 200 张（单次上限 200 张）；可继续输入关键词缩小范围。',
    )
  })

  it('源端提示保持既有文案（无论是否有搜索词都用“可输入关键词”）', () => {
    const hit = { ...base, total: 250, loaded: TABLE_LIMIT, source: true }
    expect(contractTableHint(hit)).toBe(
      '匹配 250 张表，仅显示前 200 张（单次上限 200 张）；可输入关键词缩小范围。',
    )
    expect(contractTableHint({ ...hit, query: 'ACD' })).toBe(
      '匹配 250 张表，仅显示前 200 张（单次上限 200 张）；可输入关键词缩小范围。',
    )
    expect(contractTableHint({ ...base, source: true })).toBe('共 3 张表')
    expect(contractTableHint({ ...base, source: true, query: 'A' })).toBe('匹配 3 张表')
  })
})

describe('数据契约校验与焦点顺序', () => {
  it('完整合法表单无错误、无焦点目标', () => {
    const r = validateContract(form(), 2)
    expect(r.errors).toEqual(emptyContractErrors())
    expect(r.firstInvalidId).toBe('')
    expect(validateContract(form(), '')).toMatchObject({ firstInvalidId: '' })
    expect(validateContract(form(), '   ')).toMatchObject({ firstInvalidId: '' })
    expect(validateContract(form(), 0).firstInvalidId).toBe('')
  })

  it('必填：目标连接 / schema / 表缺失', () => {
    const r = validateContract(form({ conn_id: 0, schema: '', tbl: '' }), 2)
    expect(r.errors.conn).toBe('请选择目标连接')
    expect(r.errors.schema).toBe('请选择 schema')
    expect(r.errors.tbl).toBe('请选择要巡检的表')
    expect(r.errors.lag).toBe('')
    expect(r.errors.delta).toBe('')
    expect(r.firstInvalidId).toBe('dhc-conn-trigger')
  })

  it('lag：留空不限制；负数 / 非数字报错；0 合法；换算后超过上限报错', () => {
    expect(validateContract(form(), '').errors.lag).toBe('')
    expect(validateContract(form(), '  ').errors.lag).toBe('')
    expect(validateContract(form(), 0).errors.lag).toBe('')
    for (const v of [-1, '-0.1', 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateContract(form(), v).errors.lag).toBe('请填写不小于 0 的小时数，或留空表示不限制')
    }
    expect(validateContract(form(), LAG_SECONDS_MAX / 3600).errors.lag).toBe('')
    expect(validateContract(form(), 555555.55).errors.lag).toBe('')
    expect(validateContract(form(), 555555.56).errors.lag).toBe('滞后上限过大，请填写更小的小时数')
  })

  it('delta：0 与 100 合法；空串 / 负数 / >100 / 非数字报错', () => {
    expect(validateContract(form({ row_delta_pct: 0 }), 2).errors.delta).toBe('')
    expect(validateContract(form({ row_delta_pct: 100 }), 2).errors.delta).toBe('')
    expect(validateContract(form({ row_delta_pct: '50' as unknown as number }), 2).errors.delta).toBe('')
    for (const v of ['', -1, 100.1, 'abc', Number.NaN]) {
      expect(validateContract(form({ row_delta_pct: v as unknown as number }), 2).errors.delta).toBe(
        '请填写 0–100 之间的跌幅百分比',
      )
    }
  })

  it('启用源端对账（src_conn_id > 0）时要求源 schema 与源表；未启用时不校验残留值', () => {
    const missing = validateContract(form({ src_conn_id: 3, src_schema: '', src_tbl: '' }), 2)
    expect(missing.errors.src_schema).toBe('启用源端对账时，请选择源 schema')
    expect(missing.errors.src_tbl).toBe('启用源端对账时，请选择源表')
    expect(missing.firstInvalidId).toBe('dhc-src-schema')

    const ok = validateContract(form({ src_conn_id: 3, src_schema: 'SRC', src_tbl: 'ST' }), 2)
    expect(ok.firstInvalidId).toBe('')
    const off = validateContract(form({ src_conn_id: 0, src_schema: '', src_tbl: '' }), 2)
    expect(off.firstInvalidId).toBe('')
    expect(off.errors.src_schema).toBe('')
    expect(off.errors.src_tbl).toBe('')
  })

  it('焦点顺序：连接 → schema → 表 → lag → delta → 源 schema → 源表', () => {
    let f = form({ conn_id: 0, schema: '', tbl: '', row_delta_pct: -1, src_conn_id: 3, src_schema: '', src_tbl: '' })
    expect(validateContract(f, -1).firstInvalidId).toBe('dhc-conn-trigger')
    f = form({ schema: '', tbl: '', row_delta_pct: -1, src_conn_id: 3, src_schema: '', src_tbl: '' })
    expect(validateContract(f, -1).firstInvalidId).toBe('dhc-schema')
    f = form({ tbl: '', row_delta_pct: -1, src_conn_id: 3, src_schema: '', src_tbl: '' })
    expect(validateContract(f, -1).firstInvalidId).toBe('dhc-tbl')
    f = form({ row_delta_pct: -1, src_conn_id: 3, src_schema: '', src_tbl: '' })
    expect(validateContract(f, -1).firstInvalidId).toBe('dhc-lag')
    expect(validateContract(f, 2).firstInvalidId).toBe('dhc-delta')
    f = form({ src_conn_id: 3, src_schema: '', src_tbl: '' })
    expect(validateContract(f, 2).firstInvalidId).toBe('dhc-src-schema')
    f = form({ src_conn_id: 3, src_schema: 'SRC', src_tbl: '' })
    expect(validateContract(f, 2).firstInvalidId).toBe('dhc-src-tbl')
  })

  it('emptyContractErrors 每次返回新对象，修改不串味', () => {
    const a = emptyContractErrors()
    const b = emptyContractErrors()
    a.conn = 'x'
    expect(b.conn).toBe('')
    expect(Object.keys(b).sort()).toEqual(['conn', 'delta', 'lag', 'schema', 'src_schema', 'src_tbl', 'tbl'])
  })
})

describe('数据契约保存 payload', () => {
  it('完整字段映射：trim、小时→秒取整、数字 ID、源端对账字段', () => {
    const payload = buildContractPayload(
      form({
        kind: 'mv',
        conn_id: 2,
        schema: '  SAPDATA  ',
        tbl: ' T1 ',
        date_col: ' FKDAT ',
        key_cols: ' ID, CODE ',
        row_delta_pct: 25,
        enabled: true,
        note: '  hello  ',
        src_conn_id: 3,
        src_schema: ' SRC_S ',
        src_tbl: ' SRC_T ',
      }),
      2.5,
    )
    expect(payload).toEqual({
      kind: 'mv',
      conn_id: 2,
      schema: 'SAPDATA',
      tbl: ' T1 ',
      date_col: 'FKDAT',
      key_cols: 'ID, CODE',
      max_lag_secs: 9000,
      row_delta_pct: 25,
      src_conn_id: 3,
      src_schema: ' SRC_S ',
      src_tbl: ' SRC_T ',
      enabled: true,
      note: 'hello',
    })
    expect(Object.keys(payload).sort()).toEqual(
      [
        'kind', 'conn_id', 'schema', 'tbl', 'date_col', 'key_cols', 'max_lag_secs', 'row_delta_pct',
        'src_conn_id', 'src_schema', 'src_tbl', 'enabled', 'note',
      ].sort(),
    )
  })

  it('lagHours：留空→0、数字取整到秒；0/1.5 等边界', () => {
    expect(buildContractPayload(form(), '').max_lag_secs).toBe(0)
    expect(buildContractPayload(form(), '   ').max_lag_secs).toBe(0)
    expect(buildContractPayload(form(), 0).max_lag_secs).toBe(0)
    expect(buildContractPayload(form(), 1.5).max_lag_secs).toBe(5400)
    expect(buildContractPayload(form(), '0.001').max_lag_secs).toBe(4)
  })

  it('未启用源端对账（src_conn_id=0）时清空源 schema / 源表，即使表单残留旧值', () => {
    const payload = buildContractPayload(form({ src_conn_id: 0, src_schema: 'OLD_S', src_tbl: 'OLD_T' }), 2)
    expect(payload.src_conn_id).toBe(0)
    expect(payload.src_schema).toBe('')
    expect(payload.src_tbl).toBe('')
  })

  it('kind 兜底 table、enabled 转布尔、数字字段仍为 number', () => {
    const payload = buildContractPayload(
      form({ kind: 'weird' as ContractFormState['kind'], enabled: 0 as unknown as boolean, row_delta_pct: '0' as unknown as number }),
      2,
    )
    expect(payload.kind).toBe('table')
    expect(payload.enabled).toBe(false)
    expect(payload.row_delta_pct).toBe(0)
    expect(typeof payload.conn_id).toBe('number')
    expect(typeof payload.max_lag_secs).toBe('number')
  })
})
