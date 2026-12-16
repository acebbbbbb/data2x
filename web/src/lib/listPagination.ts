/**
 * 任务 / 运行记录列表的游标分页纯模块。
 *
 * 当前后端（本轮未修改）：
 * - `GET /api/jobs` 无分页、搜索、筛选、排序，始终返回全量 `Job[]`；
 * - `GET /api/runs/all` 只支持 from/to/kind/limit，limit 被 clamp 到 1..1000，
 *   返回 `{ from, to, kind, items }`，没有 cursor / has_more / total；
 * - `GET /api/runs` 只支持 limit，返回 `RunRow[]`。
 *
 * 本文件是**未来后端 cursor 契约的客户端兼容层**，不是对现有后端能力的声称：
 * - 不联网、不发请求、不依赖 Vue；
 * - 新调用方通过 `pagination=cursor` 显式选择新 envelope；
 * - 旧调用方不带该参数时仍按旧数组 / 旧 `{from,to,kind,items}` 结构处理；
 * - 游标不透明（base64url JSON），绑定 endpoint + 排序 + 筛选指纹；
 * - 筛选变化、游标非法或不匹配时，构造器会丢弃旧游标（前端重置），
 *   服务端仍必须独立校验并返回 400。
 *
 * 目标契约全文见 `docs/audit/DATA2X_API_PAGINATION_CONTRACT.md`。
 */

export const LIST_LIMIT_DEFAULT = 50
export const LIST_LIMIT_MAX = 200
export const LIST_KEYWORD_MAX = 200
export const CURSOR_VERSION = 1
export const CURSOR_PAGINATION_MODE = 'cursor'
export const CURSOR_MAX_LENGTH = 4096

/** 排序方向（API 值固定小写；normalize 时容忍大小写与首尾空白）。 */
export const SORT_ORDERS = ['asc', 'desc'] as const
export type SortOrder = (typeof SORT_ORDERS)[number]

/** 三种列表端点共用同一套游标格式，但指纹字段与排序白名单各自独立。 */
export const CURSOR_ENDPOINTS = ['jobs', 'runs-all', 'runs'] as const
export type CursorEndpoint = (typeof CURSOR_ENDPOINTS)[number]

/** 与 `web/src/lib/jobsList.ts` 的 JobStatusFilter 保持一致（UI 状态值不变）。 */
export const JOB_STATUS_WHITELIST = ['all', 'enabled', 'disabled', 'failed', 'running'] as const
export type JobStatusFilter = (typeof JOB_STATUS_WHITELIST)[number]

/** 与 `web/src/lib/runs.ts` 的 HistStatusFilter 保持一致。 */
export const RUN_STATUS_WHITELIST = ['all', 'ok', 'fail', 'running', 'stopped'] as const
export type RunStatusFilter = (typeof RUN_STATUS_WHITELIST)[number]

/** 与 `web/src/lib/jobsList.ts` 的 JobModeFilter 保持一致。 */
export const JOB_MODE_WHITELIST = ['all', 'full', 'slice'] as const
export type JobModeFilter = (typeof JOB_MODE_WHITELIST)[number]

/**
 * 服务端 SQL 只按白名单选择 ORDER BY 表达式，绝不拼接用户字符串。
 * - `updated_at`（默认）/ `created_at` / `id`：数据库列；
 * - `name`：`name COLLATE NOCASE`，注意不是现有前端的 zh-Hans-CN 拼音排序；
 * - `tables`：`job_table` 行数（现有前端「按表数」的迁移目标）。
 */
export const JOB_SORT_WHITELIST = ['updated_at', 'created_at', 'name', 'tables', 'id'] as const
export type JobSort = (typeof JOB_SORT_WHITELIST)[number]

/** 运行历史是混合时间线，新 cursor 模式固定按 started_at DESC 排（契约里写明）。 */
export const RUNS_ALL_SORT_WHITELIST = ['started_at'] as const
export type RunsAllSort = (typeof RUNS_ALL_SORT_WHITELIST)[number]

export const RUNS_SORT_WHITELIST = ['started_at', 'id'] as const
export type RunsSort = (typeof RUNS_SORT_WHITELIST)[number]

export const RUN_KIND_WHITELIST = ['all', 'table', 'view', 'chain'] as const
export type RunKindFilter = (typeof RUN_KIND_WHITELIST)[number]

export type CursorKeyPart = string | number | null
export type CursorKey = CursorKeyPart[]

/**
 * 游标明文结构（实际传输为 base64url(JSON)，不加密、不保证机密性）。
 *
 * `fp` 是规范化筛选 + 排序的 16 位十六进制 FNV-1a 指纹（不含 limit/cursor）。
 * `key` 是 keyset 位置：
 * - jobs: `[sortValue, id]`；
 * - runs-all: `[startedAtNormalized, kindRank, id, name]`（后端定义；前端不解释）；
 * - runs: `[startedAt, id]`。
 *
 * 服务端可额外增加 HMAC 签名或 tz 声明；客户端 `decodeCursor` 只做结构与版本校验。
 */
export interface CursorToken {
  v: typeof CURSOR_VERSION
  endpoint: CursorEndpoint
  sort: string
  order: SortOrder
  fp: string
  key: CursorKey
}

/**
 * 新游标模式的统一请求描述。字段都允许从 URL query 来的字符串形式，
 * `normalizeListQuery` 会在运行时做白名单校验、夹取与默认值回填。
 */
export interface PageRequest {
  endpoint?: CursorEndpoint
  limit?: number | string | null
  cursor?: string | null
  keyword?: string | null
  status?: string | null
  sort?: string | null
  order?: string | null
  from?: string | null
  to?: string | null
  kind?: string | null
  /** jobs：'all' 或源连接 id（对应 API `source_id`，DB `job.source_conn_id`）。 */
  source?: number | 'all' | string | null
  /** jobs：all | full | slice。 */
  mode?: string | null
}

export interface ListQueryIssue {
  field: string
  code: string
  message: string
  /** true 表示该问题使请求无法安全发出（目前是 runs-all 的日期范围问题）。 */
  fatal: boolean
}

export interface NormalizedListQuery {
  endpoint: CursorEndpoint
  pagination: typeof CURSOR_PAGINATION_MODE
  limit: number
  cursor: string | null
  keyword: string
  status: JobStatusFilter | RunStatusFilter
  sort: string
  order: SortOrder
  from?: string
  to?: string
  kind?: RunKindFilter
  source?: number | 'all'
  mode?: JobModeFilter
  issues: ListQueryIssue[]
}

/**
 * 新 envelope。`total` 必须按 `number | null` 消费，不能假定存在或等于 items.length。
 * `/api/runs/all` 新模式还会回显 from/to/kind，供客户端把生效日期范围带入下一页。
 */
export interface PageResponse<T> {
  items: T[]
  next_cursor: string | null
  has_more: boolean
  total: number | null
  from?: string
  to?: string
  kind?: string
  /**
   * 仅解析旧响应时置 true。此时 has_more=false 只表示「旧接口没有翻页游标」，
   * 不代表已取尽；不能显示「已加载全部」。
   */
  legacy?: boolean
}

export type LegacyShape = 'array' | 'runs-all-object'

export class ListQueryError extends Error {
  readonly issues: readonly ListQueryIssue[]

  constructor(message: string, issues: readonly ListQueryIssue[] = []) {
    super(message)
    this.name = 'ListQueryError'
    this.issues = issues
  }
}

/* ----------------------------- 运行时校验工具 ----------------------------- */

function issue(field: string, code: string, message: string, fatal = false): ListQueryIssue {
  return { field, code, message, fatal }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCursorEndpoint(value: unknown): value is CursorEndpoint {
  return typeof value === 'string' && (CURSOR_ENDPOINTS as readonly string[]).includes(value)
}

function includesValue<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
}

export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return false
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]
  return d <= days
}

/* --------------------------- 规范化 / 白名单校验 --------------------------- */

function inferEndpoint(input: PageRequest): CursorEndpoint {
  if (input.from != null || input.to != null || input.kind != null) return 'runs-all'
  if (input.source != null || input.mode != null) return 'jobs'
  if (input.sort === 'started_at' || input.sort === 'id') return 'runs'
  return 'jobs'
}

function resolveEndpoint(input: PageRequest, issues: ListQueryIssue[]): CursorEndpoint {
  if (input.endpoint !== undefined && input.endpoint !== null) {
    if (isCursorEndpoint(input.endpoint)) return input.endpoint
    issues.push(issue('endpoint', 'invalid_endpoint', 'endpoint 必须是 jobs | runs-all | runs，已回退为推断值'))
  }
  return inferEndpoint(input)
}

function normalizeLimit(raw: unknown, issues: ListQueryIssue[]): number {
  if (raw === undefined || raw === null || raw === '') return LIST_LIMIT_DEFAULT
  let n: number
  if (typeof raw === 'number') {
    n = raw
  } else if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) {
    n = Number(raw.trim())
  } else {
    issues.push(issue('limit', 'invalid_limit', `limit 必须是整数；已回退默认值 ${LIST_LIMIT_DEFAULT}`))
    return LIST_LIMIT_DEFAULT
  }
  if (!Number.isSafeInteger(n) || n < 1) {
    issues.push(issue('limit', 'invalid_limit', `limit 必须 ≥ 1；已回退默认值 ${LIST_LIMIT_DEFAULT}`))
    return LIST_LIMIT_DEFAULT
  }
  if (n > LIST_LIMIT_MAX) {
    issues.push(issue('limit', 'limit_clamped', `limit 最大 ${LIST_LIMIT_MAX}；已夹取为 ${LIST_LIMIT_MAX}`))
    return LIST_LIMIT_MAX
  }
  return n
}

function normalizeKeyword(raw: unknown, issues: ListQueryIssue[]): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') {
    issues.push(issue('keyword', 'invalid_keyword', 'keyword 必须是字符串；已忽略'))
    return ''
  }
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const chars = [...trimmed]
  if (chars.length > LIST_KEYWORD_MAX) {
    issues.push(issue('keyword', 'keyword_truncated', `keyword 最多 ${LIST_KEYWORD_MAX} 个字符；已截断`))
    return chars.slice(0, LIST_KEYWORD_MAX).join('')
  }
  return trimmed
}

function normalizeStatus(
  endpoint: CursorEndpoint,
  raw: unknown,
  issues: ListQueryIssue[],
): JobStatusFilter | RunStatusFilter {
  const allowed = endpoint === 'jobs' ? JOB_STATUS_WHITELIST : RUN_STATUS_WHITELIST
  if (raw === undefined || raw === null || raw === '') return 'all'
  if (includesValue(allowed, raw)) return raw
  issues.push(issue('status', 'invalid_status', `status 不在 ${allowed.join('|')} 白名单内；已回退 all`))
  return 'all'
}

function allowedSorts(endpoint: CursorEndpoint): readonly string[] {
  if (endpoint === 'jobs') return JOB_SORT_WHITELIST
  if (endpoint === 'runs-all') return RUNS_ALL_SORT_WHITELIST
  return RUNS_SORT_WHITELIST
}

function defaultSort(endpoint: CursorEndpoint): string {
  return endpoint === 'jobs' ? 'updated_at' : 'started_at'
}

function normalizeSort(endpoint: CursorEndpoint, raw: unknown, issues: ListQueryIssue[]): string {
  const allowed = allowedSorts(endpoint)
  if (raw === undefined || raw === null || raw === '') return defaultSort(endpoint)
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw
  if (typeof value === 'string' && allowed.includes(value)) return value
  issues.push(
    issue('sort', 'invalid_sort', `sort 不在 ${endpoint} 白名单 ${allowed.join('|')} 内；已回退 ${defaultSort(endpoint)}`),
  )
  return defaultSort(endpoint)
}

function normalizeOrder(endpoint: CursorEndpoint, raw: unknown, issues: ListQueryIssue[]): SortOrder {
  if (raw === undefined || raw === null || raw === '') return 'desc'
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw
  if (endpoint === 'runs-all') {
    if (value === 'desc') return 'desc'
    issues.push(issue('order', 'invalid_order', 'runs-all 新游标模式固定 started_at DESC；order 仅接受 desc'))
    return 'desc'
  }
  if (includesValue(SORT_ORDERS, value)) return value
  issues.push(issue('order', 'invalid_order', 'order 必须是 asc 或 desc；已回退 desc'))
  return 'desc'
}

function normalizeSource(raw: unknown, issues: ListQueryIssue[]): number | 'all' {
  if (raw === undefined || raw === null || raw === '' || raw === 'all') return 'all'
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw > 0) return raw
    issues.push(issue('source', 'invalid_source', 'source 必须是正整数连接 id 或 all；已回退 all'))
    return 'all'
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim())) {
    const n = Number(raw.trim())
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  issues.push(issue('source', 'invalid_source', 'source 必须是正整数连接 id 或 all；已回退 all'))
  return 'all'
}

function normalizeMode(raw: unknown, issues: ListQueryIssue[]): JobModeFilter {
  if (raw === undefined || raw === null || raw === '') return 'all'
  if (includesValue(JOB_MODE_WHITELIST, raw)) return raw
  issues.push(issue('mode', 'invalid_mode', 'mode 必须是 all | full | slice；已回退 all'))
  return 'all'
}

function normalizeKind(raw: unknown, issues: ListQueryIssue[]): RunKindFilter {
  if (raw === undefined || raw === null || raw === '') return 'all'
  if (includesValue(RUN_KIND_WHITELIST, raw)) return raw
  issues.push(issue('kind', 'invalid_kind', 'kind 必须是 all | table | view | chain；已回退 all'))
  return 'all'
}

function normalizeDateRange(
  input: PageRequest,
  issues: ListQueryIssue[],
): { from?: string; to?: string } {
  let from: string | undefined
  let to: string | undefined
  if (input.from === undefined || input.from === null || input.from === '') {
    issues.push(issue('from', 'missing_from', 'runs-all 新游标模式必须显式提供 from（YYYY-MM-DD）', true))
  } else if (!isCalendarDay(input.from)) {
    issues.push(issue('from', 'invalid_from', 'from 必须是真实存在的本地自然日 YYYY-MM-DD', true))
  } else {
    from = input.from
  }
  if (input.to === undefined || input.to === null || input.to === '') {
    issues.push(issue('to', 'missing_to', 'runs-all 新游标模式必须显式提供 to（YYYY-MM-DD）', true))
  } else if (!isCalendarDay(input.to)) {
    issues.push(issue('to', 'invalid_to', 'to 必须是真实存在的本地自然日 YYYY-MM-DD', true))
  } else {
    to = input.to
  }
  if (from !== undefined && to !== undefined && from > to) {
    issues.push(issue('from', 'invalid_date_range', 'from 不能晚于 to', true))
  }
  return { from, to }
}

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

const FNV_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const U64_MASK = 0xffffffffffffffffn

/** FNV-1a 64-bit，返回固定 16 位小写 hex。与后端约定一致，仅用于绑定条件，不是安全哈希。 */
function fnv1a64(value: string): string {
  let hash = FNV_OFFSET_BASIS
  for (const byte of utf8Bytes(value)) {
    hash ^= BigInt(byte)
    hash = (hash * FNV_PRIME) & U64_MASK
  }
  return hash.toString(16).padStart(16, '0')
}

function fingerprintFields(query: Pick<
  NormalizedListQuery,
  'endpoint' | 'keyword' | 'status' | 'source' | 'mode' | 'sort' | 'order' | 'from' | 'to' | 'kind'
>): string[] {
  if (query.endpoint === 'jobs') {
    return [
      'jobs',
      query.keyword,
      query.status,
      String(query.source ?? 'all'),
      query.mode ?? 'all',
      query.sort,
      query.order,
    ]
  }
  if (query.endpoint === 'runs-all') {
    return [
      'runs-all',
      query.from ?? '',
      query.to ?? '',
      query.kind ?? 'all',
      query.status,
      query.keyword,
      query.sort,
      query.order,
    ]
  }
  return ['runs', query.keyword, query.status, query.sort, query.order]
}

/**
 * 规范化指纹原文：字段按固定顺序，每个值编码为「UTF-8 字节数:值」后直接拼接。
 * 后端必须用同一字段序列与同一 FNV-1a 64-bit 算法，不能自行换字段顺序。
 */
export function canonicalFilterString(query: PageRequest): string {
  const normalized = normalizeListQuery({ ...query, cursor: null })
  return fingerprintFields(normalized)
    .map((part) => `${utf8Bytes(part).length}:${part}`)
    .join('')
}

/** 当前规范化查询的指纹（16 位 hex）；改变 limit/cursor 不改变指纹。 */
export function listQueryFingerprint(query: PageRequest): string {
  return fnv1a64(canonicalFilterString(query))
}

/* --------------------------------- 游标 --------------------------------- */

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const BASE64URL_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
  BASE64URL_LOOKUP[BASE64URL_ALPHABET.charCodeAt(i)] = i
}
const CURSOR_FP_RE = /^[0-9a-f]{16}$/
const CURSOR_B64_RE = /^[A-Za-z0-9_-]+$/

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    const triplet = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0)
    out += BASE64URL_ALPHABET[(triplet >>> 18) & 63]
    out += BASE64URL_ALPHABET[(triplet >>> 12) & 63]
    if (b1 !== undefined) out += BASE64URL_ALPHABET[(triplet >>> 6) & 63]
    if (b2 !== undefined) out += BASE64URL_ALPHABET[triplet & 63]
  }
  return out
}

function base64UrlToBytes(value: string): Uint8Array | null {
  if (!value || value.length % 4 === 1) return null
  const out: number[] = []
  for (let i = 0; i < value.length; i += 4) {
    const chars = [value[i], value[i + 1], value[i + 2], value[i + 3]]
    const codes = chars.map((ch) => {
      if (ch === undefined) return -1
      const code = ch.charCodeAt(0)
      return code < 128 ? BASE64URL_LOOKUP[code] : -1
    })
    const c0 = codes[0] ?? -1
    const c1 = codes[1] ?? -1
    const c2 = codes[2] ?? -1
    const c3 = codes[3] ?? -1
    if (c0 < 0 || c1 < 0 || (chars[2] !== undefined && c2 < 0) || (chars[3] !== undefined && c3 < 0)) {
      return null
    }
    const triplet = (c0 << 18) | (c1 << 12) | ((c2 < 0 ? 0 : c2) << 6) | (c3 < 0 ? 0 : c3)
    out.push((triplet >>> 16) & 255)
    if (chars[2] !== undefined) out.push((triplet >>> 8) & 255)
    if (chars[3] !== undefined) out.push(triplet & 255)
  }
  return new Uint8Array(out)
}

function isCursorKeyPart(value: unknown): value is CursorKeyPart {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

function cursorSortAllowed(endpoint: CursorEndpoint, sort: string): boolean {
  return allowedSorts(endpoint).includes(sort)
}

function validateCursorToken(value: unknown): value is CursorToken {
  if (!isRecord(value)) return false
  if (value.v !== CURSOR_VERSION) return false
  if (!isCursorEndpoint(value.endpoint)) return false
  if (typeof value.sort !== 'string' || !cursorSortAllowed(value.endpoint, value.sort)) return false
  if (!includesValue(SORT_ORDERS, value.order)) return false
  if (value.endpoint === 'runs-all' && value.order !== 'desc') return false
  if (typeof value.fp !== 'string' || !CURSOR_FP_RE.test(value.fp)) return false
  if (!Array.isArray(value.key) || value.key.length < 1 || value.key.length > 8) return false
  return value.key.every(isCursorKeyPart)
}

/**
 * 编码游标：base64url(JSON)，无 padding。结构非法时抛 ListQueryError。
 * 注意：这只是客户端辅助，服务端应自行校验字段并拒绝非法版本 / 伪造位置。
 */
export function encodeCursor(token: CursorToken): string {
  if (!validateCursorToken(token)) {
    throw new ListQueryError('无法编码游标：版本、端点、排序、指纹或 keyset 形状非法', [
      issue('cursor', 'invalid_cursor_token', '游标结构不符合 v1 契约', true),
    ])
  }
  const payload: CursorToken = {
    v: CURSOR_VERSION,
    endpoint: token.endpoint,
    sort: token.sort,
    order: token.order,
    fp: token.fp,
    key: [...token.key],
  }
  return bytesToBase64Url(utf8Bytes(JSON.stringify(payload)))
}

/**
 * 解码游标；任何非法 base64url、非 UTF-8、非法 JSON、缺字段、未知版本、
 * 端点/排序不匹配或 keyset 形状不对都返回 null（不抛异常，便于丢弃坏 URL）。
 * 不在此处校验筛选指纹；请用 `cursorMatchesFilters`。
 */
export function decodeCursor(raw: unknown): CursorToken | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > CURSOR_MAX_LENGTH || !CURSOR_B64_RE.test(value)) return null
  const bytes = base64UrlToBytes(value)
  if (!bytes) return null
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return null
  }
  if (!validateCursorToken(parsed)) return null
  const key: CursorKey = []
  for (const part of parsed.key as unknown[]) {
    if (!isCursorKeyPart(part)) return null
    key.push(part)
  }
  return {
    v: CURSOR_VERSION,
    endpoint: parsed.endpoint,
    sort: parsed.sort,
    order: parsed.order,
    fp: parsed.fp,
    key,
  }
}

/**
 * 游标是否属于这组筛选 / 排序。limit 与 cursor 本身不参与比较。
 * 返回 false 时前端必须丢弃游标并从第一页重查。
 */
export function cursorMatchesFilters(token: CursorToken | string | null, filters: PageRequest): boolean {
  if (token === null || token === undefined) return false
  const decoded = typeof token === 'string' ? decodeCursor(token) : token
  if (!decoded || !validateCursorToken(decoded)) return false
  const normalized = normalizeListQuery({ ...filters, endpoint: decoded.endpoint, cursor: null })
  if (decoded.endpoint !== normalized.endpoint) return false
  if (decoded.sort !== normalized.sort || decoded.order !== normalized.order) return false
  return decoded.fp === fnv1a64(fingerprintFields(normalized).map((part) => `${utf8Bytes(part).length}:${part}`).join(''))
}

/* ------------------------------- 查询规范化 ------------------------------- */

/**
 * 把 URL / 表单里的不可信值规范化成可直接构造查询的安全对象。
 *
 * 规则（与契约一致）：
 * - limit 缺省 50；整数 1..200 保留；>200 夹取到 200；非整数 / <1 / 非数字回退 50；
 * - keyword 去首尾空白、按 Unicode 字符截断到 200；空串视为未筛选；
 * - status / sort / order / source / mode / kind 只接受白名单，非法值回退安全默认并记 issue；
 * - runs-all 新模式的 from/to 必须显式给出、是真实日历日且 from<=to，否则记 fatal issue；
 * - cursor 必须是可解码 v1 token 且与当前筛选/排序匹配，否则置 null（条件变化自动重置）；
 * - 返回的 issues 用于 UI 提示/测试，不直接拼进 SQL。
 *
 * 目标端点可通过 `input.endpoint` 指定；未指定时按 from/to/kind/source/mode/sort 推断。
 */
export function normalizeListQuery(input: PageRequest = {}): NormalizedListQuery {
  const issues: ListQueryIssue[] = []
  const endpoint = resolveEndpoint(input, issues)
  const limit = normalizeLimit(input.limit, issues)
  const keyword = normalizeKeyword(input.keyword, issues)
  const status = normalizeStatus(endpoint, input.status, issues)
  const sort = normalizeSort(endpoint, input.sort, issues)
  const order = normalizeOrder(endpoint, input.order, issues)
  const base: NormalizedListQuery = {
    endpoint,
    pagination: CURSOR_PAGINATION_MODE,
    limit,
    cursor: null,
    keyword,
    status,
    sort,
    order,
    issues,
  }
  if (endpoint === 'jobs') {
    base.source = normalizeSource(input.source, issues)
    base.mode = normalizeMode(input.mode, issues)
  }
  if (endpoint === 'runs-all') {
    const range = normalizeDateRange(input, issues)
    base.from = range.from
    base.to = range.to
    base.kind = normalizeKind(input.kind, issues)
  }

  let cursor: string | null = null
  if (input.cursor !== undefined && input.cursor !== null && input.cursor !== '') {
    if (typeof input.cursor !== 'string') {
      issues.push(issue('cursor', 'invalid_cursor', 'cursor 必须是字符串；已重置为第一页'))
    } else {
      cursor = input.cursor.trim() || null
    }
  }
  if (cursor !== null) {
    const token = decodeCursor(cursor)
    if (!token) {
      issues.push(issue('cursor', 'invalid_cursor', 'cursor 不是合法的 v1 游标；已重置为第一页'))
      cursor = null
    } else {
      const expected = fnv1a64(
        fingerprintFields(base)
          .map((part) => `${utf8Bytes(part).length}:${part}`)
          .join(''),
      )
      const mismatched =
        token.endpoint !== base.endpoint ||
        token.sort !== base.sort ||
        token.order !== base.order ||
        token.fp !== expected
      if (mismatched) {
        issues.push(issue('cursor', 'cursor_filter_mismatch', '筛选或排序已变化，旧 cursor 已丢弃'))
        cursor = null
      }
    }
  }
  base.cursor = cursor
  return base
}

function fatalIssues(query: NormalizedListQuery): ListQueryIssue[] {
  return query.issues.filter((x) => x.fatal)
}

/* ------------------------------- URL 构造器 ------------------------------- */

/**
 * `GET /api/jobs` 的新 cursor 模式 URLSearchParams；键序固定：
 * pagination, limit, cursor, keyword, status, source_id, mode, sort, order。
 * 条件变化时传入的旧 cursor 会被 normalize 丢弃（自动回到第一页）。
 */
export function buildJobsQuery(filters: PageRequest = {}): URLSearchParams {
  const q = normalizeListQuery({ ...filters, endpoint: 'jobs' })
  const p = new URLSearchParams()
  p.set('pagination', CURSOR_PAGINATION_MODE)
  p.set('limit', String(q.limit))
  if (q.cursor) p.set('cursor', q.cursor)
  if (q.keyword) p.set('keyword', q.keyword)
  if (q.status !== 'all') p.set('status', q.status)
  if (q.source !== undefined && q.source !== 'all') p.set('source_id', String(q.source))
  if (q.mode && q.mode !== 'all') p.set('mode', q.mode)
  p.set('sort', q.sort)
  p.set('order', q.order)
  return p
}

/**
 * `GET /api/runs/all` 的新 cursor 模式 URLSearchParams；键序固定：
 * pagination, limit, cursor, from, to, kind, status, keyword。
 *
 * 新 cursor 模式下 from/to 必须显式给出（不接受动态默认的最近 7 天，以免跨午夜游标漂移）；
 * 日期按原样保留，不做 UTC 转换。非法日期范围抛 ListQueryError。
 * 旧模式的 `since` / `latest` 不属于新游标模式，不能经此构造。
 */
export function buildRunsAllQuery(filters: PageRequest): URLSearchParams {
  const q = normalizeListQuery({ ...filters, endpoint: 'runs-all' })
  const fatal = fatalIssues(q)
  if (fatal.length) {
    throw new ListQueryError(fatal.map((x) => x.message).join('；'), fatal)
  }
  const p = new URLSearchParams()
  p.set('pagination', CURSOR_PAGINATION_MODE)
  p.set('limit', String(q.limit))
  if (q.cursor) p.set('cursor', q.cursor)
  p.set('from', q.from as string)
  p.set('to', q.to as string)
  p.set('kind', q.kind ?? 'all')
  if (q.status !== 'all') p.set('status', q.status)
  if (q.keyword) p.set('keyword', q.keyword)
  return p
}

/**
 * `GET /api/runs` 的新 cursor 模式 URLSearchParams；键序固定：
 * pagination, limit, cursor, keyword, status, sort, order。
 * sort 白名单 started_at|id，默认 started_at；order 默认 desc。
 */
export function buildRunsQuery(filters: PageRequest = {}): URLSearchParams {
  const q = normalizeListQuery({ ...filters, endpoint: 'runs' })
  const p = new URLSearchParams()
  p.set('pagination', CURSOR_PAGINATION_MODE)
  p.set('limit', String(q.limit))
  if (q.cursor) p.set('cursor', q.cursor)
  if (q.keyword) p.set('keyword', q.keyword)
  if (q.status !== 'all') p.set('status', q.status)
  p.set('sort', q.sort)
  p.set('order', q.order)
  return p
}

/* ------------------------------ 响应解析 / 合并 ------------------------------ */

/**
 * 解析新 envelope 或旧响应。
 *
 * - `legacyShape='array'`（默认）：旧 `/api/jobs`、`/api/runs` 返回的裸数组包装为
 *   `{items, next_cursor:null, has_more:false, total:null, legacy:true}`；
 * - `legacyShape='runs-all-object'`：旧 `/api/runs/all` 的 `{from,to,kind,items}`
 *   包装为同样 envelope，并保留 from/to/kind，`legacy:true`；
 * - 新 envelope：要求 `items` 是数组、`has_more` 是布尔；`next_cursor` 必须是 null 或
 *   非空字符串；`total` 必须是 null 或非负安全整数（缺省容忍为 null）；
 *   has_more=true 必须有 next_cursor，has_more=false 时 next_cursor 必须为 null；
 * - 其余形状（HTML、字符串、数组当新 envelope）抛 ListQueryError。
 *
 * 旧响应包装后 has_more=false 只代表「无 cursor 可用」，不代表已到末页；看 `legacy`。
 */
export function parseEnvelopeOrLegacy<T>(
  json: unknown,
  legacyShape: LegacyShape = 'array',
): PageResponse<T> {
  if (Array.isArray(json)) {
    return {
      items: [...(json as T[])],
      next_cursor: null,
      has_more: false,
      total: null,
      legacy: true,
    }
  }
  if (!isRecord(json)) {
    throw new ListQueryError('列表响应必须是 JSON 对象或旧数组', [
      issue('response', 'invalid_envelope', '响应不是对象/数组', true),
    ])
  }
  if (
    legacyShape === 'runs-all-object' &&
    Array.isArray(json.items) &&
    json.next_cursor === undefined &&
    json.has_more === undefined &&
    json.total === undefined
  ) {
    const out: PageResponse<T> = {
      items: [...(json.items as T[])],
      next_cursor: null,
      has_more: false,
      total: null,
      legacy: true,
    }
    if (typeof json.from === 'string') out.from = json.from
    if (typeof json.to === 'string') out.to = json.to
    if (typeof json.kind === 'string') out.kind = json.kind
    return out
  }
  if (!Array.isArray(json.items)) {
    throw new ListQueryError('新 envelope 的 items 必须是数组', [
      issue('items', 'invalid_items', 'items 不是数组', true),
    ])
  }
  const rawNext = json.next_cursor
  if (rawNext !== undefined && rawNext !== null && (typeof rawNext !== 'string' || !rawNext.trim())) {
    throw new ListQueryError('next_cursor 必须是非空字符串或 null', [
      issue('next_cursor', 'invalid_next_cursor', 'next_cursor 形状非法', true),
    ])
  }
  if (typeof json.has_more !== 'boolean') {
    throw new ListQueryError('新 envelope 必须包含布尔 has_more', [
      issue('has_more', 'invalid_has_more', 'has_more 缺失或不是布尔值', true),
    ])
  }
  const hasMore = json.has_more
  const nextCursor = typeof rawNext === 'string' ? rawNext : null
  if (hasMore && nextCursor === null) {
    throw new ListQueryError('has_more=true 时必须提供 next_cursor', [
      issue('next_cursor', 'missing_next_cursor', 'has_more=true 但 next_cursor 为空', true),
    ])
  }
  if (!hasMore && nextCursor !== null) {
    throw new ListQueryError('has_more=false 时 next_cursor 必须为 null', [
      issue('next_cursor', 'unexpected_next_cursor', 'has_more=false 但仍有 next_cursor', true),
    ])
  }
  const rawTotal = json.total
  let total: number | null
  if (rawTotal === undefined || rawTotal === null) {
    total = null
  } else if (typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0) {
    total = rawTotal
  } else {
    throw new ListQueryError('total 必须是 null 或非负安全整数', [
      issue('total', 'invalid_total', 'total 形状非法', true),
    ])
  }
  const out: PageResponse<T> = {
    items: [...(json.items as T[])],
    next_cursor: nextCursor,
    has_more: hasMore,
    total,
  }
  if (typeof json.from === 'string') out.from = json.from
  if (typeof json.to === 'string') out.to = json.to
  if (typeof json.kind === 'string') out.kind = json.kind
  return out
}

export interface MergePageOptions<T> {
  /** 自定义去重键；不提供时用 id（有 kind 时用 kind:id）。 */
  keyOf?: (item: T) => string
}

/**
 * 默认去重键：
 * - 普通 Job/RunRow：`String(id)`；
 * - 混合运行历史：`kind:id`（table id=7 与 chain id=7 不是同一条）；
 * - view 的 TaskId 可能解析失败为 0：此时退化为 `view:0:started_at:name`，
 *   避免把不同时间的失败记录误合并（与 `historyKey` 同口径）。
 * 缺少可用 id 时抛 ListQueryError，而不是静默把所有无 id 项合成一个。
 */
export function defaultPageItemKey(item: unknown): string {
  if (!isRecord(item)) {
    throw new ListQueryError('列表项必须是对象，无法按 id 去重', [
      issue('items', 'missing_item_id', '列表项不是对象', true),
    ])
  }
  const id = item.id
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new ListQueryError('列表项缺少唯一 id，无法安全去重', [
      issue('items', 'missing_item_id', '列表项没有 string/number id', true),
    ])
  }
  const kind = typeof item.kind === 'string' && item.kind ? item.kind : ''
  if (kind === 'view' && (id === 0 || id === '0')) {
    const started = typeof item.started_at === 'string' ? item.started_at : ''
    const name = typeof item.name === 'string' ? item.name : ''
    return `${kind}:0:${started}:${name}`
  }
  return kind ? `${kind}:${id}` : String(id)
}

/**
 * 把下一页合并进已有列表：保持已有顺序，追加新项；按唯一键去重（先出现者保留）。
 * 不修改输入数组或响应对象。接受 envelope（通常来自 parseEnvelopeOrLegacy）或旧数组。
 */
export function mergePage<T>(
  existing: readonly T[],
  page: PageResponse<T> | readonly T[],
  options: MergePageOptions<T> = {},
): T[] {
  let incoming: readonly T[]
  if (Array.isArray(page)) {
    incoming = page as readonly T[]
  } else {
    incoming = (page as PageResponse<T>).items
  }
  if (!Array.isArray(incoming)) {
    throw new ListQueryError('mergePage 的 page 缺少 items 数组', [
      issue('items', 'invalid_items', 'page.items 不是数组', true),
    ])
  }
  const keyOf = options.keyOf ?? ((item: T) => defaultPageItemKey(item))
  const out: T[] = []
  const seen = new Set<string>()
  for (const item of [...existing, ...incoming]) {
    const key = keyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * 根据当前响应得到下一页请求：只在 has_more=true 且 next_cursor 非空时返回；
 * 否则返回 null（包括旧响应 / 无更多 / 异常组合）。不修改当前 filters。
 * total 为 null 不影响翻页；它只影响 UI 是否显示总数。
 */
export function nextPageRequest<T>(
  filters: PageRequest,
  page: PageResponse<T>,
): PageRequest | null {
  if (!page || page.has_more !== true) return null
  if (typeof page.next_cursor !== 'string' || !page.next_cursor) return null
  return { ...filters, cursor: page.next_cursor }
}

/* --------------------------- 旧请求晚返回保护 --------------------------- */

/**
 * 请求序号守卫：每次发请求 `next()` 拿一个序号，响应回来后用 `isCurrent(seq)` 判断
 * 是否仍是最新；筛选变化或组件卸载时 `invalidate()`，让所有在途旧响应作废。
 * 只负责序号，不取消网络请求；调用方应同时配合 AbortController。
 */
export class PageRequestGuard {
  private generation = 0

  next(): number {
    this.generation += 1
    return this.generation
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation
  }

  invalidate(): void {
    this.generation += 1
  }
}

export function createRequestSequence(): PageRequestGuard {
  return new PageRequestGuard()
}
