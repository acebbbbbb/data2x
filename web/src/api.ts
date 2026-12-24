import { fmtInt, fmtShort } from './lib/format'
import { handleUnauthorized } from './lib/auth'
import {
  buildJobsQuery as buildJobsCursorQuery,
  buildRunsAllQuery as buildRunsAllCursorQuery,
  buildRunsQuery as buildRunsCursorQuery,
  parseEnvelopeOrLegacy,
  type PageRequest,
  type PageResponse,
} from './lib/listPagination'
import {
  buildJobsGroupsQuery,
  parseJobsGroupsPage,
  type JobsGroupsPage,
  type JobsGroupsRequestParams,
} from './lib/jobsGroupsCursor'

export interface Connection {
  id: number
  name: string
  kind: 'hana' | 'mysql' | 'doris'
  host: string
  port: number
  database?: string | null
  username: string
  options?: string | null
  /** Doris 目标端：Stream Load 协议。默认 https；仅显式设为 http 才允许明文。 */
  doris_scheme?: 'https' | 'http' | string | null
  /** Doris 目标端：是否校验 HTTPS 证书链与主机名。默认 true；仅开发自签场景可显式关闭。 */
  doris_tls_verify?: boolean | null
  /** Doris 目标端：307/308 Location 允许跳转的 BE 主机/IP（逗号/空格/换行分隔；FE 主机始终允许）。 */
  doris_be_hosts?: string | null
  /** Doris 目标端：额外信任的 CA 证书 PEM（仅 HTTPS）。 */
  doris_ca_pem?: string | null
  /** DATA-02：启用 Data API 只读访问；必须同时配置 data_ro_username / 只读口令。 */
  data_readonly?: boolean | null
  /** DATA-02：Data API 专属只读账号（与同步主账号分开）。 */
  data_ro_username?: string | null
  /** 只读口令是否已保存（口令不回显）。 */
  has_data_ro_password?: boolean | null
  remark?: string | null
  created_at: string
}
export interface TestResult { ok: boolean; server: string; elapsed_ms: number; message: string }
export interface TableInfo { schema: string; name: string; kind: string; rows?: number | null; comment?: string | null }
export interface ColumnInfo {
  name: string; data_type: string; nullable: boolean; position: number
  length?: number | null; scale?: number | null; key?: boolean | null; comment?: string | null
}
export interface MappedColumn { src: string; dst: string; data_type?: string | null }
/** 自动建表时给字段勾选器用的「源类型 → Doris 类型」预览 */
export interface ColumnMapRow {
  name: string
  source_type: string
  doris_type: string
  nullable: boolean
  key: boolean
  comment?: string | null
}
export interface ColumnMapOut { columns: ColumnMapRow[]; key_columns: string[] }
export interface JobTable {
  id?: number
  source_schema: string
  source_table: string
  target_table: string
  columns: MappedColumn[]
  all_columns: boolean
  /** true = 目标表不存在时按源字段自动建表；false = 只能写 Doris 里已有的表 */
  create_table?: boolean
  where_condition?: string | null
  load_mode: 'full' | 'slice'
  slice_column?: string | null
  slice_days: number
  delete_before?: boolean | null
  /** 关联同步：本表跟着 link_table 的增量走 */
  link_table?: string | null
  link_col?: string | null
  link_self?: string | null
}
export interface Job {
  id: number
  name: string
  source_conn_id: number
  target_conn_id: number
  target_db: string
  cron?: string | null
  enabled: boolean
  parallelism: number
  verify_rows: boolean
  /** v0.8.0：超过这么多分钟还没跑完就告警；0=不检查 */
  sla_minutes?: number | null
  /** v0.8.0：连续失败多少次才告警（默认 3） */
  alert_after_fails?: number | null
  notify?: string | null
  /** 非空=这是某个总任务下的子任务 */
  parent_id?: number | null
  tables: JobTable[]
  created_at: string
  /** 新 cursor 模式（`pagination=cursor`）加法暴露；旧接口可能没有该字段。 */
  updated_at?: string
}
/** 变更队列：扫变更字段拿单据号，再按单据号触发一个任务 */
export interface ChainOut {
  id: number
  name: string
  source_conn_id: number
  queue_sql: string
  target_job_id: number
  target_job_name?: string | null
  param_name: string
  max_docs: number
  batch_size: number
  overlap_secs: number
  lookback_secs: number
  last_watermark?: string | null
  last_run_at?: string | null
  last_status?: string | null
  last_message?: string | null
  enabled: boolean
  interval_secs: number
  created_at: string
}
export interface ChainRun {
  id: number
  chain_id: number
  ts: string
  since_ts: string
  until_ts?: string | null
  doc_cnt: number
  doc_sample?: string | null
  run_id?: number | null
  status: string
  message?: string | null
}
export interface TablePage { total: number; items: TableInfo[] }
/** HANA 视图 / 存储过程 */
export interface HanaObject { schema: string; name: string; kind: string; object_type: string; valid: boolean }
export interface ObjectPage { total: number; items: HanaObject[] }
export interface DepTable { schema: string; name: string; kind: string; rows?: number | null }
export interface DepResult { items: DepTable[]; unresolved: string[] }
export interface DdlItem { table: string; ddl: string; notes: string[] }
export interface RunRow {
  id: number; job_id: number; job_name: string; trigger: string; status: string
  total_tables: number; ok_tables: number; failed_tables: number
  started_at: string; finished_at?: string | null; message?: string | null
}
export interface Overview {
  connections: number; jobs: number; jobs_enabled: number
  runs_today: number; ok_today: number; failed_today: number
  st_ok: boolean; st_url: string; engine: string
  recent: RunRow[]
}
export interface CompareBucket { range: string; src: number; dst: number }
export interface CompareTable {
  target_table: string
  /** count | keys | bucket | error */
  mode: string
  /** OK | MISSING | EXTRA | DIFF | COUNT_DIFF | COUNT_ONLY | TRUNCATED | ERROR */
  verdict: string
  src_rows: number
  dst_rows: number
  missing: number
  extra: number
  sample_missing: string[]
  sample_extra: string[]
  bucket_diffs: CompareBucket[]
  filter_src?: string | null
  filter_dst?: string | null
  note: string
  elapsed_ms: number
}
export interface CompareJobOut {
  job_id: number
  run_id?: number | null
  tables: CompareTable[]
  ok: number
  missing: number
  extra: number
  errors: number
  elapsed_ms: number
}
export interface PreviewItem { table: string; config: string }

/** 建模台（dbt）：一个模型文件 */
export interface ModelInfo { name: string; bytes: number; materialized: string; modified: string }
/** 建模台：一次 dbt 执行 */
export interface DbtBuild {
  id: number
  /** run | test | compile | debug */
  cmd: string
  select: string
  /** RUNNING | SUCCESS | FAILED */
  status: string
  started_at: string
  finished_at?: string | null
  log_path: string
  log: string
}
export interface ModelingStatus {
  ready: boolean
  project: string
  dbt: string
  dbt_exists: boolean
  project_ready: boolean
  profiles: boolean
  sources: boolean
  models: ModelInfo[]
  running: DbtBuild | null
}
export interface SourcesOut { path: string; exists: boolean; content: string }

const base = ''

/**
 * 后端为什么拒绝，人话怎么说。
 *
 * 2026-11-24 用户点「KNVP表同步」的运行按钮，弹窗只有一行 `HTTP 400`——后端其实
 * 回了完整原因「排队中：源库#6 → SAPDATA 正被 run #1754 占用」，只是没走到弹窗里。
 * 这里把「有 error 文本就用文本」这条主线做实，再对几种高频拒绝给一句人话翻译；
 * 翻译放在原因前面，原文保留在括号里，免得我把细节抹掉。
 */
function reasonOf(status: number, raw: string): string {
  const s = (raw || '').trim()
  if (s.includes('排队中')) return `有别的同步正在跑，这次先跳过（${s}）`
  if (status === 404) return `任务不存在，可能已经被删掉了（${s || '404'}）`
  if (status === 405) return `这个操作不被允许（${s || '405'}）`
  if (status === 401 || status === 403) return `没有权限（${s || status}）`
  if (s) return s
  if (status >= 500) return `服务端出错（HTTP ${status}），看 data/server.log`
  return `请求被拒绝（HTTP ${status}）`
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(base + path, {
    // 会话是 Cookie（d2x_session），显式 include：以后前端换域/端口也不会丢
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
  const text = await res.text()
  let data: any
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  if (!res.ok) {
    // 401=会话过期/没登录：统一交给 auth 层清状态并跳登录页（鉴权关着时它会自己跳过）
    if (res.status === 401) handleUnauthorized()
    // 后端的错误体固定是 {"error": "..."}；不是 JSON（网关 / 代理错误页）时退回纯文本
    const raw = typeof data === 'string' ? data : (data?.error || data?.message || '')
    const code =
      data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string'
        ? String((data as { code: string }).code)
        : null
    throw new ApiHttpError(res.status, reasonOf(res.status, raw), code, raw)
  }
  // 200 但不是 JSON：典型情况是未实现的 /api/* 被服务端的 SPA 回退页接管（返回 index.html）。
  // 必须在这里抛出去，否则调用方拿到一段 HTML 字符串，会在渲染时炸成「reading 'length'」。
  if (typeof data === 'string' && data.trimStart().startsWith('<')) {
    throw new Error(`接口 ${path} 不存在或未实现（返回了 HTML 页面而不是 JSON）`)
  }
  return data as T
}

/**
 * 非 2xx 的 HTTP 错误。仍继承 Error、message 口径不变，旧调用方不受影响；
 * cursor 调用方需要靠 `status` / `code` 区分「游标被拒」「视图源不可用（503）」等状态。
 */
export class ApiHttpError extends Error {
  readonly status: number
  readonly code: string | null
  readonly raw: string

  constructor(status: number, message: string, code: string | null = null, raw = '') {
    super(message)
    this.name = 'ApiHttpError'
    this.status = status
    this.code = code
    this.raw = raw
  }
}

/** fetch 因 AbortController 取消时抛出的错误（不同运行时的 name/code 略有差异）。 */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { name?: unknown; code?: unknown }
  return e.name === 'AbortError' || e.code === 'ABORT_ERR'
}

/** 新 cursor 模式 runs/all 需要视图源但 Doris 不可用时，契约要求 503 source_unavailable。 */
export function isSourceUnavailableError(error: unknown): boolean {
  return error instanceof ApiHttpError && (error.status === 503 || error.code === 'source_unavailable')
}

export type MvView = {
  name: string
  state: string
  refresh_state: string
  in_sync: boolean
  schedule: string
  job_status: string
  /** RefreshInfo 的刷新方式：AUTO / COMPLETE / PARTITIONS / INCREMENTAL */
  refresh_method?: string
  refresh_info?: string
  /** SELF_MANAGE / FOLLOW_BASE_TABLE（重建 MV 才能改） */
  partition_type?: string
  workload_group?: string
  refresh_partition_num?: number
  grace_period?: number
  use_for_rewrite?: boolean
  enable_nondeterministic_function?: boolean
  rows: number
  last_status: string
  last_duration_ms: number
  last_start: string
  last_finish: string
  error: string
}
export type MvOut = { conn_id: number; database: string; at: string; views: MvView[] }

/** 管理动作的回执：动作 + 动作后从 Doris 重新读到的状态 */
export type MvActionOut = {
  ok: boolean
  action: 'refresh' | 'pause' | 'resume' | 'schedule' | 'settings'
  mode?: string
  every?: string
  applied?: string[]
  status: { name: string; job_status: string; schedule: string; state: string; refresh_state: string; in_sync: boolean }
}

/** 物化视图作业设置（只包含 Doris 支持在线 ALTER 的参数；重建级参数只读展示） */
export type MvSettingsBody = {
  refresh_method?: 'auto' | 'complete'
  every_minutes?: number
  refresh_partition_num?: number
  grace_period?: number
  use_for_rewrite?: boolean
}

/** 一次 MV 刷新的历史记录 */
export type MvTask = {
  task_id: string
  status: string
  create_time: string
  start_time: string
  finish_time: string
  duration_ms: number
  refresh_mode: string
  need_partitions: string
  done_partitions: string
  progress: string
  query_id: string
  error: string
}
export type MvTaskOut = { ok: boolean; name: string; database: string; hours: number; total: number; items: MvTask[] }

/** 对外数据接口：一条 SQL = 一个带名字、带参数、带配额的只读接口 */
export type DataApiParam = { name: string; type?: string; required?: boolean; default?: string; desc?: string }
export type DataApiDef = {
  id: number
  name: string
  title: string
  sql: string
  params: DataApiParam[]
  /** GET = query string；POST = JSON body */
  method: string
  /** 输出列（SELECT 出来的列名），编辑器提示与文档用 */
  columns: string[]
  conn_id: number
  max_rows: number
  timeout_secs: number
  cache_secs: number
  enabled: boolean
  created_at: string
  updated_at: string
}
export type DataApiKey = {
  id: number
  name: string
  prefix: string
  apis: string
  per_minute: number
  /** v0.9.0 单 Key 令牌桶限流（0 = 不限） */
  qps?: number
  /** v0.9.0 每日配额（0 = 不限） */
  quota_per_day?: number
  /** 今天已用次数（后端 api_quota 聚合；缺省当 0） */
  used_today?: number
  expires_at: string | null
  enabled: boolean
  created_at: string
  last_used_at: string | null
}
export type KeyUsage = {
  key_id: number
  quota_per_day: number
  days: { day: string; used: number }[]
}
/** DATA-02：API Key 生命周期审计（只含元数据，不含明文/前缀/hash）。 */
export type KeyAudit = {
  id: number
  at: string
  actor_id: number | null
  actor: string
  operation: 'create' | 'update' | 'enable' | 'disable' | 'delete' | string
  key_id: number
  key_name: string | null
  old_scope: string | null
  new_scope: string | null
  old_enabled: boolean | null
  new_enabled: boolean | null
}
export type DataApiCall = {
  id: number
  at: string
  api: string
  key_name: string
  ip: string
  status: number
  ms: number
  rows: number
  error: string | null
}
export type DataApiRun = {
  ok: boolean
  ms: number
  rows: number
  truncated: boolean
  columns: string[]
  data: string[][]
}

export type NotifyChannel = {
  id: number
  name: string
  kind: 'wecom' | 'wecomapp' | 'wechat' | 'webhook'
  webhook: string
  has_secret: boolean
  appid: string
  agent: string
  mention: string
  template: string
  openid: string
  enabled: boolean
  remark: string
  created_at: string
  updated_at: string
}
/**
 * 渠道写入体：读取接口只回 `has_secret`，但创建/更新接口接受 `secret` 明文（只写不读）。
 * 见 crates/data2x-server/src/notify.rs 的 ChannelIn。
 */
export type NotifyChannelInput = Partial<
  Omit<NotifyChannel, 'id' | 'has_secret' | 'created_at' | 'updated_at'>
> & { secret?: string }
export type NotifyLog = {
  id: number
  at: string
  channel: string
  event: string
  run_id: number
  ok: boolean
  status: number
  ms: number
  body: string
}
export type NotifyTemplate = {
  on_event: string
  title: string
  body: string
  job_ids: number[]
  tokens: [string, string][]
  defaults: Record<string, string>
  /** 场景开关（后端 put 时一并回传） */
  on_fail?: boolean
  on_all?: boolean
  on_change?: boolean
}

/* ---------------- v0.8.0：语义层指标 / 血缘 / 数据质量 ---------------- */

export interface Metric {
  id: number
  name: string
  title: string
  model: string
  expr: string
  /** 后端把 JSON 存在 TEXT 列里：新接口按数组返回；兼容历史数据里的逗号串 / JSON 字符串 */
  dims?: string[] | string | null
  filters?: Record<string, string> | string | null
  /** 时间过滤列（YYYYMMDD 字符串列）；为空表示没有时间维度，日期区间不生效 */
  date_col?: string | null
  format?: string | null
  remark?: string | null
  enabled: boolean
  created_at?: string | null
}

export interface MetricIn {
  name: string
  title: string
  model: string
  expr: string
  dims: string[]
  /** 后端 `BTreeMap`（不接受 null），所以空也要传 {} */
  filters?: Record<string, string>
  /** 时间过滤列（YYYYMMDD 字符串列），留空串表示没有 */
  date_col?: string
  format?: string | null
  remark?: string | null
  enabled: boolean
}

export interface MetricQueryIn {
  dims: string[]
  from: string
  to: string
  filters?: Record<string, string>
}

export interface MetricQueryOut {
  sql: string
  columns: string[]
  rows: (string | number | boolean | null)[][]
  ms?: number
}

/** metric.dims 可能是 string[] / '["A","B"]' / 'A,B'，统一成数组 */
export function metricDims(m: Pick<Metric, 'dims'> | null | undefined): string[] {
  const d = m?.dims as unknown
  if (!d) return []
  if (Array.isArray(d)) return d.map(x => String(x)).filter(Boolean)
  if (typeof d === 'string') {
    const s = d.trim()
    if (!s) return []
    if (s.startsWith('[')) {
      try {
        const arr = JSON.parse(s)
        return Array.isArray(arr) ? arr.map((x: any) => String(x)).filter(Boolean) : []
      } catch {
        /* 落到逗号拆分 */
      }
    }
    return s.split(',').map(x => x.trim()).filter(Boolean)
  }
  return []
}

export interface LineageNode { id: string; name: string; kind: string }
export interface LineageEdge { from: string; to: string }
export interface LineageOut {
  nodes: LineageNode[]
  edges: LineageEdge[]
  /** 没解析到 dbt manifest.json 时后端给的提示（不是错误） */
  hint?: string | null
}

export interface QualityCheck {
  id: number
  name: string
  /** row_count | not_null | unique | accepted_values | freshness */
  kind: string
  table_name: string
  column_name?: string | null
  params?: any
  /** error | warn | info（后端未实现前按字符串透传） */
  severity?: string | null
  enabled: boolean
  /** 定时执行的间隔（分钟）；0 = 只在任务跑完后执行 */
  interval_mins?: number
  last_run_ts?: number
  created_at?: string | null
}

export interface QualityCheckIn {
  name: string
  kind: string
  table_name: string
  column_name?: string | null
  params: Record<string, any>
  severity: string
  enabled: boolean
  /** 0 或省略 = 不定时；>=5 表示每隔多少分钟自动执行一次 */
  interval_mins?: number
}

export interface QualityResult {
  id?: number
  check_id: number
  check_name?: string | null
  at: string
  ok: boolean
  value?: string | number | boolean | null
  expect?: string | null
  message?: string | null
}

/** /api/quality/summary 的形态随实现可能略有差异，用宽松类型 + 页面侧兜底 */
export interface QualitySummary {
  total?: number
  failing?: number
  passed?: number
  unrun?: number
  /** 后端实际返回：{ items: [{ check_id, name, last_ok, last_at, … }] } */
  items?: any[]
  checks?: any[]
  [k: string]: any
}

/**
 * 列表接口的形态兜底：有的后端实现返回裸数组，有的包一层 {items:[…]} / {metrics:[…]}。
 * 两种都认，拿不到就返回空数组（页面显示空状态而不是崩在 .map 上）。
 */
function asList<T>(raw: any, keys: string[]): T[] {
  if (Array.isArray(raw)) return raw as T[]
  if (raw && typeof raw === 'object') {
    for (const k of keys) if (Array.isArray(raw[k])) return raw[k] as T[]
    for (const v of Object.values(raw)) if (Array.isArray(v)) return v as T[]
  }
  return []
}

export const api = {
  chains: {
    list: () => req<ChainOut[]>('/api/chains'),
    run: (id: number) => req<{ ok: boolean; accepted: boolean }>(`/api/chains/${id}/run`, { method: 'POST' }),
    runs: (id: number) => req<ChainRun[]>(`/api/chains/${id}/runs`),
    setEnabled: (id: number, enabled: boolean) =>
      req<{ ok: boolean; enabled: boolean }>(`/api/chains/${id}/enabled`, {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      }),
  },
  overview: () => req<Overview>('/api/overview'),

  metrics: {
    list: () => req<any>('/api/metrics').then(r => asList<Metric>(r, ['metrics', 'items', 'data'])),
    create: (b: MetricIn) => req<Metric>('/api/metrics', { method: 'POST', body: JSON.stringify(b) }),
    update: (id: number, b: MetricIn) => req<Metric>(`/api/metrics/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    remove: (id: number) => req(`/api/metrics/${id}`, { method: 'DELETE' }),
    query: (id: number, b: MetricQueryIn) =>
      req<MetricQueryOut>(`/api/metrics/${id}/query`, { method: 'POST', body: JSON.stringify(b) }),
    sql: (id: number, q: { dims?: string[]; from?: string; to?: string; filters?: Record<string, string> }) => {
      const p = new URLSearchParams()
      if (q.dims?.length) p.set('dims', q.dims.join(','))
      if (q.from) p.set('from', q.from)
      if (q.to) p.set('to', q.to)
      if (q.filters && Object.keys(q.filters).length) p.set('filters', JSON.stringify(q.filters))
      const qs = p.toString()
      return req<{ sql: string }>(`/api/metrics/${id}/sql${qs ? `?${qs}` : ''}`)
    },
  },

  lineage: {
    get: () =>
      req<any>('/api/lineage').then(r => ({
        nodes: asList<LineageNode>(r, ['nodes']),
        edges: asList<LineageEdge>(r, ['edges']),
        hint: (r && typeof r === 'object' ? r.hint : null) ?? null,
      } as LineageOut)),
  },

  quality: {
    checks: () => req<any>('/api/quality/checks').then(r => asList<QualityCheck>(r, ['checks', 'items', 'data'])),
    createCheck: (b: QualityCheckIn) =>
      req<QualityCheck>('/api/quality/checks', { method: 'POST', body: JSON.stringify(b) }),
    updateCheck: (id: number, b: QualityCheckIn) =>
      req<QualityCheck>(`/api/quality/checks/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    removeCheck: (id: number) => req(`/api/quality/checks/${id}`, { method: 'DELETE' }),
    // 跟 jobs.run 一样带 '{}'：后端把空 body 当 JSON 解析会 400 EOF
    run: (id: number) => req<{ ok: boolean; value?: any; message?: string }>(`/api/quality/checks/${id}/run`, { method: 'POST', body: '{}' }),
    results: (limit = 100) =>
      req<any>(`/api/quality/results?limit=${limit}`).then(r => asList<QualityResult>(r, ['results', 'items', 'data'])),
    summary: () => req<QualitySummary>('/api/quality/summary'),
  },

  conns: {
    list: () => req<Connection[]>('/api/connections'),
    create: (b: any) => req<Connection>('/api/connections', { method: 'POST', body: JSON.stringify(b) }),
    update: (id: number, b: any) => req<Connection>(`/api/connections/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    remove: (id: number) => req(`/api/connections/${id}`, { method: 'DELETE' }),
    test: (id: number) => req<TestResult>(`/api/connections/${id}/test`, { method: 'POST' }),
    schemas: (id: number) => req<string[]>(`/api/connections/${id}/schemas`),
    tables: (id: number, schema: string, q = '', limit = 200) =>
      req<TablePage>(`/api/connections/${id}/schemas/${encodeURIComponent(schema)}/tables?q=${encodeURIComponent(q)}&limit=${limit}`),
    columns: (id: number, schema: string, table: string) =>
      req<ColumnInfo[]>(`/api/connections/${id}/schemas/${encodeURIComponent(schema)}/tables/${encodeURIComponent(table)}/columns`),
    /** kind: view | procedure */
    objects: (id: number, schema: string, kind: string, q = '', limit = 200) =>
      req<ObjectPage>(`/api/connections/${id}/objects?schema=${encodeURIComponent(schema)}&kind=${kind}&q=${encodeURIComponent(q)}&limit=${limit}`),
    objectDeps: (id: number, schema: string, name: string) =>
      req<DepResult>(`/api/connections/${id}/objects/deps?schema=${encodeURIComponent(schema)}&name=${encodeURIComponent(name)}`),
  },

  jobs: {
    list: () => req<Job[]>('/api/jobs'),
    /**
     * 新 cursor 模式：`GET /api/jobs?pagination=cursor&...`，返回统一 envelope。
     * 兼容旧后端：响应为旧裸数组时返回 `{items, legacy:true, ...}`（调用方须按旧逻辑降级）。
     * 注意：新接口返回扁平行，总任务/子任务分组仍由前端负责；Jobs.vue 目前仍走 legacy `list()`。
     */
    listCursor: async (params: PageRequest = {}, init: { signal?: AbortSignal } = {}): Promise<PageResponse<Job>> => {
      const json = await req<unknown>(`/api/jobs?${buildJobsCursorQuery(params).toString()}`, { signal: init.signal })
      return parseEnvelopeOrLegacy<Job>(json, 'array')
    },
    /**
     * Round 4 任务组级 cursor 分页：`GET /api/jobs/groups?pagination=cursor&...`。
     * 返回 `{items:[{kind:'group',job,kids}|{kind:'job',job}], limit, has_more, next_cursor,
     * total, matched_tasks, counts, stats}`；严格校验，损坏响应抛 ListQueryError。
     * 旧 `list()`（全量裸数组）与旧 `listCursor()`（扁平任务）保持兼容不变。
     */
    groupsCursor: async (
      params: JobsGroupsRequestParams,
      init: { signal?: AbortSignal } = {},
    ): Promise<JobsGroupsPage> => {
      const json = await req<unknown>(`/api/jobs/groups?${buildJobsGroupsQuery(params).toString()}`, {
        signal: init.signal,
      })
      return parseJobsGroupsPage(json)
    },
    get: (id: number) => req<Job>(`/api/jobs/${id}`),
    create: (b: any) => req<Job>('/api/jobs', { method: 'POST', body: JSON.stringify(b) }),
    update: (id: number, b: any) => req<Job>(`/api/jobs/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    remove: (id: number) => req(`/api/jobs/${id}`, { method: 'DELETE' }),
    /** 单独启停一个任务（总任务会连带子任务） */
    setEnabled: (id: number, enabled: boolean) =>
      req<{ ok: boolean; enabled: boolean; children: number }>(`/api/jobs/${id}/enabled`, {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      }),
    preview: (b: any) => req<PreviewItem[]>('/api/jobs/preview', { method: 'POST', body: JSON.stringify(b) }),
    // 触发运行必须发一个 JSON 体：后端把 body 当 Option<Json<RunBody>>，
    // 空 body 会被解析成 400「Failed to parse the request body as JSON: EOF ⏎ at line 1 column 0」，
    // 真正的原因（「没有可运行的表」「排队中…」）根本到不了用户眼前。
    // 2026-11-24 用户点 KNVP 的运行只看到一行 HTTP 400 就是这么来的。
    run: (id: number) =>
      req<{ ok: boolean; run_id?: number; group?: boolean; children?: number }>(`/api/jobs/${id}/run`, {
        method: 'POST',
        body: '{}',
      }),
    /** 建一个总任务，把若干子任务挂到它下面 */
    group: (name: string, ids: number[]) =>
      req<Job>('/api/jobs/groups', { method: 'POST', body: JSON.stringify({ name, ids }) }),
    children: (id: number, ids: number[]) =>
      req<Job>(`/api/jobs/${id}/children`, { method: 'PUT', body: JSON.stringify({ ids }) }),
    ddl: (id: number) => req<DdlItem[]>(`/api/jobs/${id}/ddl`),
    ddlPreview: (b: any) => req<DdlItem[]>('/api/jobs/ddl', { method: 'POST', body: JSON.stringify(b) }),
    /** 源表字段 + 每列映射到的 Doris 类型（建表勾选器用） */
    columnMap: (source_conn_id: number, source_schema: string, source_table: string) =>
      req<ColumnMapOut>('/api/jobs/column-map', {
        method: 'POST',
        body: JSON.stringify({ source_conn_id, source_schema, source_table }),
      }),
    /** v0.9.0 任务依赖：上游 A → 本任务 → 下游 */
    deps: (id: number) => req<JobDeps>(`/api/jobs/${id}/deps`),
    /** 整体替换上游（后端单事务写入，会做自依赖/成环校验） */
    saveDeps: (id: number, upstream: number[]) =>
      req<{ ok: boolean }>(`/api/jobs/${id}/deps`, { method: 'PUT', body: JSON.stringify({ upstream }) }),
    /** 全量依赖图，给目录页/依赖视图复用 */
    graph: () => req<JobGraph>('/api/job-graph'),
  },

  compare: {
    /** run_id 给定时用那次运行真正用过的切片条件 */
    job: (id: number, b: { run_id?: number | null; only?: string[]; max_keys?: number } = {}) =>
      req<CompareJobOut>(`/api/compare/job/${id}`, { method: 'POST', body: JSON.stringify(b) }),
    table: (b: any) => req<CompareTable>('/api/compare/table', { method: 'POST', body: JSON.stringify(b) }),
  },

  mv: {
    /** 视图同步穿透：每张 MV 依赖哪些表、这些表有没有表同步任务 */
    base: () => req<{ database: string; views: MvDetail[] }>('/api/mv/base'),
    list: (db = 'SAPDATA') => req<MvOut>(`/api/mv?db=${encodeURIComponent(db)}`),
    /** 立刻刷新一次（异步提交，Doris 内部排队） */
    refresh: (name: string, db = 'SAPDATA', mode: 'auto' | 'complete' = 'auto') =>
      req<MvActionOut>(`/api/mv/${encodeURIComponent(name)}/refresh?db=${encodeURIComponent(db)}`, {
        method: 'POST',
        body: JSON.stringify({ mode }),
      }),
    pause: (name: string, db = 'SAPDATA') =>
      req<MvActionOut>(`/api/mv/${encodeURIComponent(name)}/pause?db=${encodeURIComponent(db)}`, { method: 'POST' }),
    resume: (name: string, db = 'SAPDATA') =>
      req<MvActionOut>(`/api/mv/${encodeURIComponent(name)}/resume?db=${encodeURIComponent(db)}`, { method: 'POST' }),
    /** 改调度：Doris 原生 `EVERY n HOUR/MINUTE`，同时会把 PAUSED 拉回 RUNNING */
    schedule: (name: string, everyMinutes: number, db = 'SAPDATA') =>
      req<MvActionOut>(`/api/mv/${encodeURIComponent(name)}/schedule?db=${encodeURIComponent(db)}`, {
        method: 'PUT',
        body: JSON.stringify({ every_minutes: everyMinutes }),
      }),
    /** 保存作业设置：刷新方式/调度/单次分区数/查询改写宽限/是否参与透明改写（仅 admin） */
    settings: (name: string, db = 'SAPDATA', body: MvSettingsBody) =>
      req<MvActionOut>(`/api/mv/${encodeURIComponent(name)}/settings?db=${encodeURIComponent(db)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    /** 刷新历史（等价于 Doris 里的 tasks('type'='mv')） */
    tasks: (name: string, db = 'SAPDATA', hours = 168, limit = 50) =>
      req<MvTaskOut>(
        `/api/mv/${encodeURIComponent(name)}/tasks?db=${encodeURIComponent(db)}&hours=${hours}&limit=${limit}`,
      ),
  },

  runs: {
    list: (limit = 50) => req<RunRow[]>(`/api/runs?limit=${limit}`),
    /**
     * 新 cursor 模式：`GET /api/runs?pagination=cursor&...`，返回统一 envelope。
     * 旧后端返回裸数组时自动包成 `legacy:true`，调用方据此降级。
     */
    listCursor: async (params: PageRequest = {}, init: { signal?: AbortSignal } = {}): Promise<PageResponse<RunRow>> => {
      const json = await req<unknown>(`/api/runs?${buildRunsCursorQuery(params).toString()}`, { signal: init.signal })
      return parseEnvelopeOrLegacy<RunRow>(json, 'array')
    },
    /** 统一历史：表同步 + 视图同步 + 变更队列，按时间段筛 */
    all: (
      from: string,
      to: string,
      kind: 'all' | 'table' | 'view' | 'chain' = 'all',
      limit = 200,
      opts: { since?: string; latest?: boolean } = {},
    ) => {
      const q = new URLSearchParams({ from, to, kind, limit: String(limit) })
      if (opts.since) q.set('since', opts.since)
      if (opts.latest) q.set('latest', 'true')
      return req<{ from: string; to: string; kind: string; items: HistoryItem[] }>(`/api/runs/all?${q}`)
    },
    /**
     * 新 cursor 模式：`GET /api/runs/all?pagination=cursor&...`。
     * - 新 envelope 的 `kind=all` 为 table + view + chain 三源合并（旧 `all` 不含 chain）；
     * - 视图源不可用时后端返回 503 source_unavailable，由调用方显式展示，不能当空结果；
     * - 旧后端忽略未知参数、返回 `{from,to,kind,items}` 时解析为 `legacy:true`，调用方应走旧分页。
     */
    allCursor: async (params: PageRequest, init: { signal?: AbortSignal } = {}): Promise<PageResponse<HistoryItem>> => {
      const json = await req<unknown>(`/api/runs/all?${buildRunsAllCursorQuery(params).toString()}`, { signal: init.signal })
      return parseEnvelopeOrLegacy<HistoryItem>(json, 'runs-all-object')
    },
    detail: (id: number) => req<any>(`/api/runs/${id}`),
    stop: (id: number) => req(`/api/runs/${id}/stop`, { method: 'POST' }),
    retry: (id: number) => req<{ ok: boolean; run_id: number }>(`/api/runs/${id}/retry`, { method: 'POST' }),
    retryTable: (rtId: number) => req<{ ok: boolean; run_id: number }>(`/api/runs/tables/${rtId}/retry`, { method: 'POST' }),
  },

  modeling: {
    status: () => req<ModelingStatus>('/api/modeling/status'),
    /** 建项目骨架 + 按 Doris 连接写 profiles.yml */
    init: (b: { conn_id?: number; schema?: string } = {}) =>
      req<ModelingStatus>('/api/modeling/init', { method: 'POST', body: JSON.stringify(b) }),
    sources: () => req<SourcesOut>('/api/modeling/sources'),
    /** job_id 给定时表清单和库名都从同步任务里取 */
    genSources: (b: { job_id?: number; tables?: string[]; database?: string; schema?: string; description?: string }) =>
      req<SourcesOut>('/api/modeling/sources', { method: 'PUT', body: JSON.stringify(b) }),
    models: () => req<ModelInfo[]>('/api/modeling/models'),
    model: (name: string) => req<{ name: string; sql: string }>(`/api/modeling/models/${encodeURIComponent(name)}`),
    createModel: (b: { name: string; sql?: string }) =>
      req<ModelInfo>('/api/modeling/models', { method: 'POST', body: JSON.stringify(b) }),
    /** 从一张 Doris ODS 表生成 select 列骨架，省得实施手敲列名 */
    scaffold: (b: { table: string; name?: string; database?: string; conn_id?: number }) =>
      req<{ name: string; sql: string }>('/api/modeling/scaffold', { method: 'POST', body: JSON.stringify(b) }),
    saveModel: (name: string, sql: string) =>
      req<{ ok: boolean; path: string }>(`/api/modeling/models/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ sql }) }),
    removeModel: (name: string) =>
      req(`/api/modeling/models/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    builds: () => req<DbtBuild[]>('/api/modeling/builds'),
    build: (id: number) => req<DbtBuild>(`/api/modeling/builds/${id}`),
    run: (b: { cmd?: string; select?: string }) =>
      req<DbtBuild>('/api/modeling/builds', { method: 'POST', body: JSON.stringify(b) }),
  },

  dataapi: {
    list: () => req<{ items: DataApiDef[] }>('/api/dataapis').then(r => r.items),
    one: (id: number) => req<DataApiDef>(`/api/dataapis/${id}`),
    create: (b: Partial<DataApiDef> & { name: string; sql: string }) =>
      req<DataApiDef>('/api/dataapis', { method: 'POST', body: JSON.stringify(b) }),
    update: (id: number, b: Partial<DataApiDef> & { name: string; sql: string }) =>
      req<DataApiDef>(`/api/dataapis/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    remove: (id: number) => req(`/api/dataapis/${id}`, { method: 'DELETE' }),
    /** 试跑：不写审计、不吃配额，只验证 SQL 与参数 */
    tryRun: (id: number, params: Record<string, string>) =>
      req<DataApiRun>(`/api/dataapis/${id}/try`, { method: 'POST', body: JSON.stringify({ params }) }),
    /** 存之前先跑一遍：SQL 对不对、能出几行、列名叫什么 */
    test: (b: { sql: string; params?: Record<string, string>; conn_id?: number; max_rows?: number }) =>
      req<DataApiRun>('/api/dataapis/test', { method: 'POST', body: JSON.stringify(b) }),
    calls: (limit = 50) => req<{ items: DataApiCall[] }>(`/api/dataapis/calls?limit=${limit}`).then(r => r.items),
    keys: () => req<{ items: DataApiKey[] }>('/api/keys').then(r => r.items),
    createKey: (b: { name: string; apis?: string; per_minute?: number; qps?: number; quota_per_day?: number; expires_at?: string }) =>
      req<{ ok: boolean; key: string; prefix: string }>('/api/keys', { method: 'POST', body: JSON.stringify(b) }),
    /** v0.9.0：改配额/限流/启停（后端逐字段拼 SET，未给的字段不动） */
    updateKey: (id: number, b: Partial<Pick<DataApiKey, 'name' | 'apis' | 'per_minute' | 'qps' | 'quota_per_day' | 'expires_at' | 'enabled'>>) =>
      req<{ ok: boolean }>(`/api/keys/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    removeKey: (id: number) => req(`/api/keys/${id}`, { method: 'DELETE' }),
    /** v0.9.0：近 N 天用量（缺的天补 0），用于列表里的当日耗量与配额条 */
    keyUsage: (id: number, days = 7) => req<KeyUsage>(`/api/keys/${id}/usage?days=${days}`),
    /** DATA-02：API Key 生命周期审计（管理员） */
    keyAudit: (limit = 30) => req<{ items: KeyAudit[] }>(`/api/keys/audit?limit=${limit}`).then(r => r.items),
  },

  /* ---------------- v0.9.0 可观测 ---------------- */
  stats: {
    overview: () => req<StatsOverview>('/api/stats/overview'),
    /** step 默认 300s（5 分钟一个点）；from/to 是 unix 秒 */
    series: (name: string, from: number, to: number, step = 300) =>
      req<StatsSeries>(
        `/api/stats/series?name=${encodeURIComponent(name)}&from=${from}&to=${to}&step=${step}`,
      ),
    rules: () =>
      req<{ items?: AlertRule[] }>('/api/stats/rules').then((r) => (Array.isArray(r?.items) ? r.items! : [])),
    createRule: (b: AlertRule) => req<AlertRule>('/api/stats/rules', { method: 'POST', body: JSON.stringify(b) }),
    updateRule: (id: number, b: AlertRule) =>
      req<AlertRule>(`/api/stats/rules/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    removeRule: (id: number) => req(`/api/stats/rules/${id}`, { method: 'DELETE' }),
  },

  /* ---------------- v0.9.0 系统备份 ---------------- */
  system: {
    /** 立即备份：VACUUM INTO + integrity_check，返回新文件名 */
    backup: () => req<{ ok: boolean; file?: string; bytes?: number; integrity?: string }>('/api/system/backup', { method: 'POST', body: '{}' }),
    backups: (limit = 50) =>
      req<{ items?: BackupItem[] }>(`/api/system/backups?limit=${limit}`).then((r) =>
        Array.isArray(r?.items) ? r.items! : [],
      ),
    removeBackup: (name: string) =>
      req(`/api/system/backup/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    /** 下载走浏览器原生 <a download>，这里只给 URL（Cookie 会自动带） */
    downloadUrl: (name: string) => `/api/system/backup/${encodeURIComponent(name)}`,
  },

  /* ---------------- v0.9.0 行列权限 ---------------- */
  perms: {
    get: (userId: number) => req<PermSet>(`/api/perms?user_id=${userId}`),
    /** 整体替换：tables + masks 一次提交 */
    put: (userId: number, b: { tables: PermTableGrant[]; masks: PermMaskGrant[] }) =>
      req<{ ok: boolean; user_id: number; tables: number; masks: number }>(`/api/perms/${userId}`, {
        method: 'PUT',
        body: JSON.stringify(b),
      }),
    me: () => req<{ role: string; tables: PermTableGrant[]; masks: PermMaskGrant[]; all?: boolean }>('/api/perms/me'),
  },
  users: {
    list: () =>
      req<{ items?: AppUser[] }>('/api/users').then((r) => (Array.isArray(r?.items) ? r.items! : [])),
  },

  /* ---------------- v0.9.0 资产目录 ---------------- */
  catalog: {
    list: (q = '', layer = '', limit = 200, connId = '', schema = '') =>
      req<{ items?: CatalogItem[]; total?: number }>(
        `/api/catalog?q=${encodeURIComponent(q)}&layer=${encodeURIComponent(layer)}&limit=${limit}` +
          (connId ? `&conn_id=${encodeURIComponent(connId)}` : '') +
          (schema ? `&schema=${encodeURIComponent(schema)}` : ''),
      ).then((r) => ({
        items: Array.isArray(r?.items) ? r.items! : [],
        total: typeof r?.total === 'number' ? r.total : Array.isArray(r?.items) ? r.items.length : 0,
      })),
    /** 树的真实形状后端口径可能调整（conn → schema 两层），页面侧按宽松结构兜底 */
    tree: () => req<any>('/api/catalog/tree'),
    get: (connId: number, schema: string, tbl: string) =>
      req<any>(`/api/catalog/${connId}/${encodeURIComponent(schema)}/${encodeURIComponent(tbl)}`),
    /** 人工补 layer/owner/sensitivity/description/tags */
    put: (
      connId: number,
      schema: string,
      tbl: string,
      b: Partial<Pick<CatalogItem, 'layer' | 'owner' | 'sensitivity' | 'description' | 'tags'>>,
    ) =>
      req<CatalogItem>(`/api/catalog/${connId}/${encodeURIComponent(schema)}/${encodeURIComponent(tbl)}`, {
        method: 'PUT',
        body: JSON.stringify(b),
      }),
    refresh: () => req<{ ok: boolean; added?: number; updated?: number; removed?: number }>('/api/catalog/refresh', { method: 'POST', body: '{}' }),
  },
  /* ---------------- v0.10.0 数据健康 ---------------- */
  // 三个能力：a) 巡检（Doris MV + 目标表）b) 契约基线告警 c) 变更影响分析
  datahealth: {
    overview: () => req<HealthOverview>('/api/datahealth/overview'),
    objects: (p: { kind?: string; status?: string; q?: string; limit?: number } = {}) => {
      const qs = new URLSearchParams()
      if (p.kind) qs.set('kind', p.kind)
      if (p.status) qs.set('status', p.status)
      if (p.q) qs.set('q', p.q)
      qs.set('limit', String(p.limit ?? 200))
      return req<{ items?: HealthObject[]; total?: number }>(`/api/datahealth/objects?${qs.toString()}`).then((r) => ({
        items: Array.isArray(r?.items) ? r.items! : [],
        total: typeof r?.total === 'number' ? r.total : Array.isArray(r?.items) ? r.items.length : 0,
      }))
    },
    history: (p: { kind?: string; conn_id?: number; schema?: string; tbl?: string; hours?: number }) => {
      const qs = new URLSearchParams()
      if (p.kind) qs.set('kind', p.kind)
      if (p.conn_id !== undefined) qs.set('conn_id', String(p.conn_id))
      if (p.schema) qs.set('schema', p.schema)
      if (p.tbl) qs.set('tbl', p.tbl)
      qs.set('hours', String(p.hours ?? 24))
      return req<{ items?: HealthPoint[] }>(`/api/datahealth/history?${qs.toString()}`).then((r) =>
        Array.isArray(r?.items) ? r.items! : [],
      )
    },
    contracts: () =>
      req<{ items?: HealthContract[] }>('/api/datahealth/contracts').then((r) =>
        Array.isArray(r?.items) ? r.items! : [],
      ),
    createContract: (b: Partial<HealthContract>) =>
      req<HealthContract>('/api/datahealth/contracts', { method: 'POST', body: JSON.stringify(b) }),
    updateContract: (id: number, b: Partial<HealthContract>) =>
      req<HealthContract>(`/api/datahealth/contracts/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    removeContract: (id: number) => req(`/api/datahealth/contracts/${id}`, { method: 'DELETE' }),
    /** 立即巡检一次（15 分钟节流之外的手动触发） */
    sample: () =>
      req<{ ok: boolean; sampled: number; alerts: number }>('/api/datahealth/sample', {
        method: 'POST',
        body: '{}',
      }),
    /** 按启用中的任务自动生成契约（已存在的不覆盖） */
    seed: (b: { max_lag_hours?: number; row_delta_pct?: number } = {}) =>
      req<{ ok: boolean; created: number }>('/api/datahealth/seed', {
        method: 'POST',
        body: JSON.stringify({ max_lag_hours: 36, row_delta_pct: 30, ...b }),
      }),
  },
  /** 异常检测：对健康巡检序列做稳健统计（停更 / 突刺 / 慢性漂移） */
  anomalies: {
    list: (p: { hours?: number; level?: string; kind?: string; limit?: number } = {}) => {
      const qs = new URLSearchParams()
      qs.set('hours', String(p.hours ?? 24))
      if (p.level) qs.set('level', p.level)
      if (p.kind) qs.set('kind', p.kind)
      qs.set('limit', String(p.limit ?? 200))
      return req<{ items?: Anomaly[]; total?: number }>(`/api/anomalies?${qs.toString()}`).then((r) => ({
        items: Array.isArray(r?.items) ? r.items! : [],
        total: typeof r?.total === 'number' ? r.total : 0,
      }))
    },
    summary: (hours = 24) =>
      req<AnomalySummary>(`/api/anomalies/summary?hours=${hours}`),
    scan: () => req<{ ok: boolean; found: number }>('/api/anomalies/scan', { method: 'POST', body: '{}' }),
  },
  /** 改这张表会打断哪些 MV / 任务 */
  impact: (schema: string, table: string) =>
    req<ImpactResult>(`/api/impact?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`),
  notify: {
    channels: () => req<{ items: NotifyChannel[] }>('/api/notify/channels').then(r => r.items),
    createChannel: (b: NotifyChannelInput) =>
      req<NotifyChannel>('/api/notify/channels', { method: 'POST', body: JSON.stringify(b) }),
    updateChannel: (id: number, b: NotifyChannelInput) =>
      req<NotifyChannel>(`/api/notify/channels/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    removeChannel: (id: number) => req(`/api/notify/channels/${id}`, { method: 'DELETE' }),
    testChannel: (id: number, status = 'SUCCEEDED') =>
      req<{ ok: boolean; status: number; ms: number; response: string; title: string; body: string }>(
        `/api/notify/channels/${id}/test`,
        { method: 'POST', body: JSON.stringify({ status }) },
      ),
    logs: () => req<{ items: NotifyLog[] }>('/api/notify/logs').then(r => r.items),
    template: () => req<NotifyTemplate>('/api/notify/template'),
    saveTemplate: (b: Record<string, unknown>) =>
      req<NotifyTemplate>('/api/notify/template', { method: 'POST', body: JSON.stringify(b) }),
    preview: (title: string, body: string, status = 'FAILED') =>
      req<{ title: string; body: string; rendered: string }>('/api/notify/preview', {
        method: 'POST',
        body: JSON.stringify({ title, body, status }),
      }),
    /** 统一同步历史的详情（表同步 / 视图同步 / 变更队列共用） */
    historyDetail: (kind: string, id: number) => req<any>(`/api/runs/all/${kind}/${id}`),
  },
}

/* ============================ v0.9.0 ============================ */
/* 可观测（P0-A）+ 备份（P0-B）+ 依赖（P1-A）+ 权限（P1-B）+ 资产目录（P1-C）。
   这一批接口由后端分批落地，前端按契约写；后端还没实现的会在页面上显示 404 提示，
   不静默吞掉，免得用户以为「没数据」而不是「还没上」。 */

export interface SlowTop {
  job_id: number
  job_name: string
  p95_ms: number
  runs: number
}
export interface FailTop {
  job_id: number
  job_name: string
  fails: number
  runs: number
}
export interface StatsOverview {
  now: { running: number; queued: number }
  today: { runs: number; ok: number; failed: number; rows: number }
  proc: { rss_mb: number; cpu_pct: number }
  host: { load1: number; mem_avail_mb: number }
  slow_top: SlowTop[]
  fail_top: FailTop[]
  /** 当天视图同步失败数（0 也可以正常显示） */
  mv_fail: number
}
export interface StatsSeries {
  name: string
  label: string
  points: [number, number][]
}

export type AlertOp = 'gt' | 'lt'
export interface AlertRule {
  id?: number
  name: string
  /** proc.rss_mb | proc.cpu_pct | host.load1 | host.mem_avail_mb | run.running |
   *  run.queued | sync.rows_total | sync.fail_1h | hana.pool_idle */
  metric: string
  label?: string
  op: AlertOp
  threshold: number
  for_secs: number
  cooldown: number
  channels?: string
  message?: string
  enabled: boolean
}

export interface BackupItem {
  file: string
  bytes: number
  at: string
  /** ok / failed / unknown（老备份没有校验记录时是 unknown） */
  integrity: string
  trigger?: string
}

export interface PermTableGrant {
  conn_id: number
  schema: string
  tbl: string
  /** read | write */
  action: string
}
export interface PermMaskGrant {
  conn_id: number
  schema: string
  tbl: string
  column: string
  /** full | phone | id | amount | hash */
  mask: string
}
export interface PermSet {
  user_id: number
  tables: PermTableGrant[]
  masks: PermMaskGrant[]
}
export interface AppUser {
  id: number
  username: string
  role: string
  enabled: boolean
  last_login_at?: string | null
}

export interface CatalogItem {
  conn_id: number
  schema: string
  tbl: string
  layer: string
  owner: string
  sensitivity: string
  description: string
  tags: string
  updated_at: string
}

/** 任务依赖（P1-A）：upstream 带最近一次运行状态，downstream 只是清单 */
export interface JobDeps {
  job_id: number
  upstream: { id: number; name: string; last_status?: string | null; last_at?: string | null }[]
  downstream: { id: number; name: string }[]
}
export interface JobGraph {
  nodes: { id: number; name: string; enabled: boolean }[]
  edges: { from: number; to: number }[]
}

/** 保留旧签名，实现改走 Intl（见 lib/format.ts），换语言/时区不用改调用方 */
export function fmtTime(s?: string | null): string {
  return fmtShort(s)
}
export function fmtNum(n?: number | null): string {
  return fmtInt(n)
}
export function statusPill(s: string): { cls: string; text: string } {
  switch (s) {
    case 'SUCCEEDED': return { cls: 'ok', text: '成功' }
    case 'FAILED': return { cls: 'err', text: '失败' }
    case 'RUNNING': return { cls: 'run', text: '运行中' }
    case 'STOPPED': return { cls: 'warn', text: '已停止' }
    case 'SKIPPED': return { cls: 'idle', text: '已跳过' }
    default: return { cls: 'idle', text: s }
  }
}
/** 统一同步历史里的一条（表同步或视图同步） */
export interface HistoryItem {
  kind: 'table' | 'view' | 'chain'
  id: number
  job_id: number
  name: string
  status: string
  total: number
  ok: number
  failed: number
  started_at: string
  finished_at?: string | null
  message?: string | null
  ms?: number
  /** 变更队列才有：这一轮的目标任务名、水位窗口 */
  job_name?: string
  window?: string
}

export interface MvBase {
  table: string
  is_view: boolean
  job_id?: number | null
  job_name?: string | null
  enabled?: boolean | null
  last_status?: string | null
  last_at?: string | null
}

export interface MvDetail {
  name: string
  schedule: string
  bases: MvBase[]
}

/* ---------------- v0.10.0 数据健康 ---------------- */
export type HealthStatus = 'green' | 'yellow' | 'red'

/** 一次巡检采到的单个对象样本（kind=mv 是 Doris 物化视图，kind=table 是同步目标表） */
export interface HealthObject {
  kind: 'mv' | 'table'
  conn_id: number
  schema: string
  tbl: string
  rows: number
  key_rows?: number
  /** 数据新鲜度（秒）：有日期列按 MAX(date_col)，没有则退化为「最近一次成功运行」 */
  freshness_secs: number
  state?: string | null
  last_ok_ts?: number | null
  fails_1h?: number | null
  src_rows?: number | null
  status: HealthStatus
  detail: string
  ts?: number
}

export interface HealthPoint {
  ts: number
  rows: number
  key_rows?: number
  freshness_secs: number
  status: HealthStatus
  detail: string
}

export interface HealthOverview {
  ok: boolean
  sampled_at: number
  sampled_ago_secs: number
  counts: { red: number; yellow: number; green: number; mvs: number; tables: number }
  issues: HealthObject[]
}

/** 数据契约：给一张表定「最少要多少行、滞后不能超过多久、环比不能掉太多」 */
export interface HealthContract {
  id?: number
  kind: 'table' | 'mv'
  conn_id: number
  schema: string
  tbl: string
  date_col?: string
  key_cols?: string
  max_lag_secs: number
  row_delta_pct: number
  src_conn_id?: number
  src_schema?: string
  src_tbl?: string
  enabled?: boolean
  note?: string
  created_at?: number
  updated_at?: number
}

export interface Anomaly {
  id: number
  at: string
  at_ts: number
  kind: string
  conn_id: number
  schema: string
  tbl: string
  object: string
  /** rows | freshness_secs */
  metric: string
  value: number
  baseline: number
  score: number
  /** flatline | mad | cusum */
  method: string
  /** warn | error */
  level: string
  detail: string
  notified: boolean
}

export interface AnomalySummary {
  hours: number
  by_level: Record<string, number>
  by_method: Record<string, number>
  top_objects: { object: string; kind: string; count: number; last_at: string }[]
}

export interface ImpactResult {
  schema: string
  table: string
  mvs: string[]
  partitioned_mvs: string[]
  jobs: [number, string][]
  risk: 'critical' | 'high' | 'medium' | 'low'
  advice: string[]
}
