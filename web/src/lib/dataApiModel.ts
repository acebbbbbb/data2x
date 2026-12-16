// 数据接口台（DataApi.vue）的纯业务规则：表单校验、入参合并、保存 payload、curl 示例与密钥限额解析。
//
// 页面只保留响应式状态、DOM 焦点与请求编排；这里所有函数都是纯函数（不读写 ref / DOM），
// 可在 Vitest 中直接覆盖边界。字段名、默认值与错误文案均与拆分前逐字一致，避免改变 API 契约。
import type { DataApiDef } from '../api'

export type ApiColType = 'string' | 'number' | 'date'

export type ApiParamRow = {
  name: string
  type: string
  required: boolean
  default: string
  desc: string
}

export type ApiFormState = {
  name: string
  title: string
  sql: string
  method: string
  max_rows: number
  timeout_secs: number
  cache_secs: number
  enabled: boolean
}

/** 保存接口时提交的字段集合（与拆分前 `payload()` 返回结构一致）。 */
export type DataApiPayload = Pick<
  DataApiDef,
  'name' | 'title' | 'sql' | 'params' | 'method' | 'columns' | 'max_rows' | 'timeout_secs' | 'cache_secs' | 'enabled'
>

export function validateApiName(name: string): string {
  const v = name.trim()
  if (!v) return '请填写接口名（用于 /open/<接口名>）'
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(v)) return '接口名只能使用字母、数字、下划线或短横线，1–64 位'
  return ''
}

export function validateApiSql(sql: string): string {
  const s = sql.trim()
  if (!s) return '请填写 SQL（只允许 SELECT / WITH 开头的只读查询）'
  if (!/^(select|with)\b/i.test(s)) return '只允许 SELECT / WITH 开头的只读查询'
  if (s.includes(';')) return 'SQL 里不能有分号（一次只执行一条语句）'
  return ''
}

export function validateApiNumberFields(fields: {
  max_rows: unknown
  timeout_secs: unknown
  cache_secs: unknown
}): string {
  const maxRows = Number(fields.max_rows)
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 10000) return '最多返回行数需为 1–10000 的整数'
  const timeout = Number(fields.timeout_secs)
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60) return '超时需为 1–60 秒的整数'
  const cache = Number(fields.cache_secs)
  if (!Number.isFinite(cache) || cache < 0 || cache > 3600) return '缓存需为 0–3600 秒'
  return ''
}

export function validateExtraParamRows(rows: readonly Pick<ApiParamRow, 'name'>[]): string {
  const seen = new Set<string>()
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i].name.trim()
    if (!v) return `「其它参数」第 ${i + 1} 行还没填参数名，请补上或删除这一行`
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
      return `「其它参数」第 ${i + 1} 行的参数名只能使用字母、数字、下划线，且不能以数字开头`
    }
    if (seen.has(v)) return `「其它参数」里有重复的参数名「${v}」`
    seen.add(v)
  }
  return ''
}

/**
 * 真正的入参列表：SQL 占位符参数 + 无占位符时的别名过滤列 + 手写额外参数。
 * 顺序与去重规则保持不变：占位符优先，其次过滤列，最后额外参数，同名只保留第一个。
 */
export function mergeParamPreview(
  paramRows: readonly ApiParamRow[],
  extraRows: readonly ApiParamRow[],
  filterCol: string,
  hasPlaceholder: boolean,
): ApiParamRow[] {
  const seen = new Set<string>()
  const out: ApiParamRow[] = []
  const push = (p: ApiParamRow) => {
    if (p.name && !seen.has(p.name)) {
      seen.add(p.name)
      out.push(p)
    }
  }
  paramRows.forEach(push)
  if (!hasPlaceholder && filterCol) {
    push({ name: filterCol, type: 'string', required: false, default: '', desc: '按这一列过滤' })
  }
  extraRows.forEach(push)
  return out
}

/** 组装保存 / 更新接口的 body（与拆分前 payload() 的字段、顺序、undefined 语义一致）。 */
export function buildDataApiPayload(
  form: ApiFormState,
  params: readonly ApiParamRow[],
  outCols: readonly string[],
): DataApiPayload {
  return {
    name: form.name.trim(),
    title: form.title,
    sql: form.sql,
    params: params.map((p) => ({
      name: p.name,
      type: p.type || 'string',
      required: !!p.required,
      default: p.default || undefined,
      desc: p.desc || undefined,
    })),
    method: form.method,
    columns: [...outCols],
    max_rows: form.max_rows,
    timeout_secs: form.timeout_secs,
    cache_secs: form.cache_secs,
    enabled: form.enabled,
  }
}

export interface DataApiCurlState {
  /** 接口名（可能为空，调用方负责用 <接口名> 占位）。 */
  name: string
  /** 已解析的请求方法（POST / GET）。 */
  method: string
  origin: string
  params: readonly ApiParamRow[]
  tryVals: Readonly<Record<string, string>>
  filterCol: string
  hasPlaceholder: boolean
}

/** curl 示例里的 GET query string；无占位符的别名过滤列不拼进 query。 */
export function buildApiQuery(
  params: readonly ApiParamRow[],
  tryVals: Readonly<Record<string, string>>,
  filterCol: string,
  hasPlaceholder: boolean,
): string {
  return params
    .filter((p) => p.name !== filterCol || hasPlaceholder)
    .map((p) => `${p.name}=${encodeURIComponent(tryVals[p.name] || p.default || '…')}`)
    .join('&')
}

/** curl 示例里的 POST JSON body（全部参数，缺省为空串）。 */
export function buildApiBody(
  params: readonly ApiParamRow[],
  tryVals: Readonly<Record<string, string>>,
): string {
  const o: Record<string, string> = {}
  for (const p of params) o[p.name] = tryVals[p.name] || p.default || ''
  return JSON.stringify(o)
}

export function buildCurlExample(state: DataApiCurlState): string {
  if ((state.method || 'GET').toUpperCase() === 'POST') {
    return `curl -X POST -H "Authorization: Bearer <你的密钥>" -H "Content-Type: application/json" -d '${buildApiBody(state.params, state.tryVals)}' "${state.origin}/open/${state.name}"`
  }
  const q = buildApiQuery(state.params, state.tryVals, state.filterCol, state.hasPlaceholder)
  return `curl -H "Authorization: Bearer <你的密钥>" "${state.origin}/open/${state.name}${q ? '?' + q : ''}"`
}

export interface KeyLimits {
  per_minute: number
  qps: number
  quota_per_day: number
}

export type KeyLimitsResult = { ok: true; value: KeyLimits } | { ok: false; error: string }

/** 密钥签发 / 编辑共用的限额校验；错误文案与拆分前一致，校验顺序为每分钟 → QPS → 日配额。 */
export function parseKeyLimits(fields: {
  per_minute: unknown
  qps: unknown
  quota_per_day: unknown
}): KeyLimitsResult {
  const perMinute = Number(fields.per_minute)
  const qps = Number(fields.qps)
  const quota = Number(fields.quota_per_day)
  if (!Number.isFinite(perMinute) || perMinute < 1) return { ok: false, error: '每分钟次数至少为 1' }
  if (!Number.isFinite(qps) || qps < 0) return { ok: false, error: 'QPS 不能小于 0（0 表示不限）' }
  if (!Number.isFinite(quota) || quota < 0) return { ok: false, error: '日配额不能小于 0（0 表示不限）' }
  return { ok: true, value: { per_minute: perMinute, qps, quota_per_day: quota } }
}
