// 数据健康契约编辑器（DataHealthContractEditor.vue）的纯规则：
// 初始表单归一化、连接检索、schema / 表选项兜底、表搜索提示、校验与保存 payload。
//
// 页面保留连接 / schema / 表级联的异步加载、竞态序号、下拉焦点与错误提示；
// 这里所有函数不读写响应式状态或 DOM，可直接单测，字段与错误文案保持拆分前原样。
import type { Connection, HealthContract, TableInfo } from '../api'

/** 单次表列表请求上限；后端支持 offset，但前端 api wrapper 没有暴露，UI 只能取前 N 条并如实提示。 */
export const TABLE_LIMIT = 200
export const LAG_SECONDS_MAX = 2_000_000_000

export const KIND_LABEL: Record<string, string> = { hana: 'HANA', mysql: 'MySQL', doris: 'Doris' }

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? (kind || '未知类型')
}

export type ContractFormState = {
  id: number | null
  kind: 'table' | 'mv'
  conn_id: number
  schema: string
  tbl: string
  date_col: string
  key_cols: string
  row_delta_pct: number
  enabled: boolean
  note: string
  src_conn_id: number
  src_schema: string
  src_tbl: string
}

export type ContractFieldKey = 'conn' | 'schema' | 'tbl' | 'lag' | 'delta' | 'src_schema' | 'src_tbl'
export type ContractFieldErrors = Record<ContractFieldKey, string>

/** 校验失败时按此顺序决定把焦点移到哪个控件（与拆分前一致）。 */
export const CONTRACT_FIELD_FOCUS_ORDER: readonly (readonly [ContractFieldKey, string])[] = [
  ['conn', 'dhc-conn-trigger'],
  ['schema', 'dhc-schema'],
  ['tbl', 'dhc-tbl'],
  ['lag', 'dhc-lag'],
  ['delta', 'dhc-delta'],
  ['src_schema', 'dhc-src-schema'],
  ['src_tbl', 'dhc-src-tbl'],
]

export function emptyContractErrors(): ContractFieldErrors {
  return { conn: '', schema: '', tbl: '', lag: '', delta: '', src_schema: '', src_tbl: '' }
}

/** 从已有契约构造初始表单与小时数输入（保持原有默认值：row_delta_pct 30、enabled 非 false 即启用等）。 */
export function contractFormFrom(init: HealthContract): { form: ContractFormState; lagHours: number | string } {
  return {
    form: {
      id: init.id ?? null,
      kind: init.kind === 'mv' ? 'mv' : 'table',
      conn_id: Number(init.conn_id) || 0,
      schema: init.schema || '',
      tbl: init.tbl || '',
      date_col: init.date_col || '',
      key_cols: init.key_cols || '',
      row_delta_pct: init.row_delta_pct ?? 30,
      enabled: init.enabled !== false,
      note: init.note || '',
      src_conn_id: Number(init.src_conn_id) || 0,
      src_schema: init.src_schema || '',
      src_tbl: init.src_tbl || '',
    },
    lagHours: Number(init.max_lag_secs ?? 0) / 3600,
  }
}

/** 连接下拉搜索：名称 / 类型英文 / 类型中文 / #编号 / 纯编号，大小写不敏感。 */
export function matchConnection(c: Connection, keyword: string): boolean {
  const kw = keyword.trim().toLowerCase()
  if (!kw) return true
  const hay = `${c.name ?? ''} ${c.kind ?? ''} ${kindLabel(c.kind ?? '')} #${c.id} ${c.id}`.toLowerCase()
  return hay.includes(kw)
}

/** schema 选项：已选但不在新列表里的值作为兜底项置顶，避免编辑旧契约或接口失败时值“消失”。 */
export function schemaOptionsWithFallback(schemas: readonly string[], current: string): string[] {
  const list = schemas.slice()
  if (current && !list.includes(current)) list.unshift(current)
  return list
}

export type TableOption = { name: string; comment: string }

/** 表选项：已选但不在当前结果页里的表作为兜底项置顶。 */
export function tableOptionsWithFallback(tables: readonly TableInfo[], current: string): TableOption[] {
  const list = tables.map((t) => ({ name: t.name, comment: t.comment ?? '' }))
  if (current && !list.some((t) => t.name === current)) list.unshift({ name: current, comment: '' })
  return list
}

export interface ContractTableHintInput {
  schema: string
  loading: boolean
  error: string
  total: number
  loaded: number
  query: string
  /** true = 源端对账表（提示文案略去“继续”），与拆分前两处文案保持一致。 */
  source?: boolean
}

export function contractTableHint(input: ContractTableHintInput): string {
  if (!input.schema || input.loading || input.error || input.total <= 0) return ''
  const q = input.query.trim()
  if (input.total > input.loaded) {
    const tail = input.source
      ? '；可输入关键词缩小范围。'
      : q
        ? '；可继续输入关键词缩小范围。'
        : '；可输入关键词缩小范围。'
    return `匹配 ${input.total} 张表，仅显示前 ${input.loaded} 张（单次上限 ${TABLE_LIMIT} 张）${tail}`
  }
  return q ? `匹配 ${input.total} 张表` : `共 ${input.total} 张表`
}

export interface ContractValidation {
  errors: ContractFieldErrors
  /** 第一个需要聚焦的控件 id；空串 = 全部通过。 */
  firstInvalidId: string
}

/** 契约表单校验（对应拆分前的 `validate()` + 焦点顺序）。 */
export function validateContract(form: ContractFormState, lagHours: number | string): ContractValidation {
  const errors = emptyContractErrors()
  if (!form.conn_id) errors.conn = '请选择目标连接'
  if (!form.schema) errors.schema = '请选择 schema'
  if (!form.tbl) errors.tbl = '请选择要巡检的表'

  const lagRaw = String(lagHours ?? '').trim()
  if (lagRaw !== '') {
    const lagNum = Number(lagRaw)
    if (!Number.isFinite(lagNum) || lagNum < 0) {
      errors.lag = '请填写不小于 0 的小时数，或留空表示不限制'
    } else if (Math.round(lagNum * 3600) > LAG_SECONDS_MAX) {
      errors.lag = '滞后上限过大，请填写更小的小时数'
    }
  }

  const deltaRaw = String(form.row_delta_pct ?? '').trim()
  const deltaNum = Number(deltaRaw)
  if (deltaRaw === '' || !Number.isFinite(deltaNum) || deltaNum < 0 || deltaNum > 100) {
    errors.delta = '请填写 0–100 之间的跌幅百分比'
  }

  if (form.src_conn_id > 0) {
    if (!form.src_schema) errors.src_schema = '启用源端对账时，请选择源 schema'
    if (!form.src_tbl) errors.src_tbl = '启用源端对账时，请选择源表'
  }

  let firstInvalidId = ''
  for (const [key, id] of CONTRACT_FIELD_FOCUS_ORDER) {
    if (errors[key]) {
      firstInvalidId = id
      break
    }
  }
  return { errors, firstInvalidId }
}

/** 组装创建 / 更新数据契约的 body；字段、数值换算与清空规则与拆分前 `buildPayload()` 一致。 */
export function buildContractPayload(form: ContractFormState, lagHours: number | string): Partial<HealthContract> {
  const lagRaw = String(lagHours ?? '').trim()
  const lagNum = lagRaw === '' ? 0 : Number(lagRaw)
  return {
    kind: form.kind === 'mv' ? 'mv' : 'table',
    conn_id: Number(form.conn_id),
    schema: form.schema.trim(),
    tbl: form.tbl,
    date_col: form.date_col.trim(),
    key_cols: form.key_cols.trim(),
    max_lag_secs: Math.round(lagNum * 3600),
    row_delta_pct: Number(form.row_delta_pct),
    src_conn_id: form.src_conn_id ? Number(form.src_conn_id) : 0,
    src_schema: form.src_conn_id ? form.src_schema : '',
    src_tbl: form.src_conn_id ? form.src_tbl : '',
    enabled: !!form.enabled,
    note: form.note.trim(),
  }
}
