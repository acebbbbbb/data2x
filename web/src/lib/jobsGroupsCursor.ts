/**
 * Round 4：Jobs 任务组级服务端 cursor 分页的纯数据层（`/api/jobs/groups`）。
 *
 * 契约（pagination-rust 确认）：
 *   GET /api/jobs/groups?pagination=cursor&limit=&cursor=&keyword=&status=&source_id=&mode=&sort=
 *   响应：{ items:[{kind:"group",job,kids[]}|{kind:"job",job}], limit, has_more, next_cursor,
 *           total, matched_tasks, counts:{groups,loose,entries}, stats:{tasks,enabled,failed,running} }
 * - `total` = 当前筛选下 entry（组 + 单独任务）总数，恒为精确整数（`=== counts.entries`）；
 * - `matched_tasks` = 命中任务数（可见 kids + loose，不含组容器）；
 * - `stats` = 全库（不受筛选影响）叶子任务统计；
 * - 排序：default = groups 父 id DESC → loose id DESC；name = SQLite NOCASE ASC（不是拼音）；
 *   tables = 表数 DESC（组按可见 kids 表数之和）→ name NOCASE ASC → id DESC；组始终在 loose 前；
 * - cursor 是不透明字符串，前端**不**用 `listPagination.decodeCursor` 校验（TS 端点白名单不含
 *   `jobs-groups`）；只原样回传。任何 keyword/status/source/mode/sort 变化都必须丢弃 cursor。
 *
 * 本模块不联网（只依赖 type-only Job），可由 `api.jobs.groupsCursor` 调用解析；
 * `useJobsListModel` 负责请求、Abort/generation、页码与 URL。
 */
import type { Job } from '../api'
import {
  ListQueryError,
  type PageRequest,
} from './listPagination'
import {
  DEFAULT_PAGE_SIZE,
  type JobModeFilter,
  type JobSort,
  type JobStatusFilter,
  type JobsFilters,
  type ListEntry,
} from './jobsList'

export const JOBS_GROUPS_DEFAULT_LIMIT = DEFAULT_PAGE_SIZE
export const JOBS_GROUPS_MAX_LIMIT = 200

export type JobsGroupsSort = JobSort // 'default' | 'name' | 'tables'
export type JobsGroupsStatus = JobStatusFilter // 'all' | 'enabled' | 'disabled' | 'failed' | 'running'
export type JobsGroupsMode = JobModeFilter // 'all' | 'full' | 'slice'

/** `api.jobs.groupsCursor(params, init)` 的请求参数（`source` 对应 API `source_id`）。 */
export interface JobsGroupsRequestParams {
  limit: number
  cursor?: string | null
  keyword?: string | null
  status?: JobsGroupsStatus | string | null
  source?: number | 'all' | string | null
  mode?: JobsGroupsMode | string | null
  sort?: JobsGroupsSort | string | null
}

export interface JobsGroupEntry {
  kind: 'group'
  job: Job
  kids: Job[]
}

export interface JobsJobEntry {
  kind: 'job'
  job: Job
}

export type JobsGroupServerEntry = JobsGroupEntry | JobsJobEntry

export interface JobsGroupsCounts {
  groups: number
  loose: number
  entries: number
}

export interface JobsGroupsStats {
  tasks: number
  enabled: number
  failed: number
  running: number
}

export interface JobsGroupsPage {
  items: JobsGroupServerEntry[]
  limit: number
  has_more: boolean
  next_cursor: string | null
  /** entry 总数（组 + 单独任务）；后端恒为精确整数，解析器容忍 null 以便 UI 不伪造总数。 */
  total: number | null
  matched_tasks: number
  counts: JobsGroupsCounts
  stats: JobsGroupsStats
}

export interface JobsGroupsPageRequest extends PageRequest {
  /** 仅文档/类型提示：此端点排序为 default|name|tables，不使用 order。 */
  sort?: JobsGroupsSort
}

/* ------------------------------ query 构造 ------------------------------ */

function normalizeLimit(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return JOBS_GROUPS_DEFAULT_LIMIT
  return Math.min(JOBS_GROUPS_MAX_LIMIT, n)
}

function normalizeSourceId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '' || raw === 'all') return null
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? String(raw) : null
  }
  const s = String(raw).trim()
  if (!/^\d+$/.test(s) || Number(s) <= 0) return null
  return String(Number(s))
}

/**
 * 把 Jobs 页面筛选状态映射为 groups 端点的请求参数。
 * - page 不进入请求（cursor 才是位置）；
 * - q → keyword（trim；空省略）；source → source_id（all 省略）；status/mode=all 省略；
 * - sort 保留 UI 值 default|name|tables（服务端固定方向；不发 order）。
 */
export function toJobsGroupsParams(
  filters: JobsFilters,
  cursor: string | null = null,
): JobsGroupsRequestParams {
  const keyword = filters.q.trim()
  const params: JobsGroupsRequestParams = {
    limit: normalizeLimit(filters.size),
    sort: filters.sort,
    status: filters.status,
    mode: filters.mode,
  }
  if (keyword) params.keyword = keyword
  if (filters.source !== 'all') params.source = filters.source
  if (cursor) params.cursor = cursor
  return params
}

/** 生成稳定键序的 URLSearchParams：pagination, limit, cursor?, keyword?, status?, source_id?, mode?, sort. */
export function buildJobsGroupsQuery(params: JobsGroupsRequestParams): URLSearchParams {
  const p = new URLSearchParams()
  p.set('pagination', 'cursor')
  p.set('limit', String(normalizeLimit(params.limit)))
  if (typeof params.cursor === 'string' && params.cursor.trim()) p.set('cursor', params.cursor.trim())
  const keyword = typeof params.keyword === 'string' ? params.keyword.trim() : ''
  if (keyword) p.set('keyword', keyword)
  const status = typeof params.status === 'string' ? params.status.trim() : ''
  if (status && status !== 'all') p.set('status', status)
  const sourceId = normalizeSourceId(params.source)
  if (sourceId) p.set('source_id', sourceId)
  const mode = typeof params.mode === 'string' ? params.mode.trim() : ''
  if (mode && mode !== 'all') p.set('mode', mode)
  const sort = typeof params.sort === 'string' && params.sort.trim() ? params.sort.trim() : 'default'
  p.set('sort', sort)
  return p
}

/* ------------------------------ 响应解析 ------------------------------ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function fail(field: string, code: string, message: string): never {
  throw new ListQueryError(message, [{ field, code, message, fatal: true }])
}

function nonNegInt(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    fail(field, `invalid_${field.replace(/\./g, '_')}`, `${field} 必须是非负安全整数`)
  }
  return raw
}

function optionalTotal(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    fail('total', 'invalid_total', 'total 必须是 null 或非负安全整数')
  }
  return raw
}

function assertJob(raw: unknown, field: string): Job {
  if (!isRecord(raw)) fail(field, 'invalid_items', `${field} 必须是对象`)
  if (typeof raw.id !== 'number' || !Number.isSafeInteger(raw.id) || raw.id < 0) {
    fail(`${field}.id`, 'invalid_items', `${field}.id 必须是非负整数`)
  }
  if (typeof raw.name !== 'string') fail(`${field}.name`, 'invalid_items', `${field}.name 必须是字符串`)
  if (!Array.isArray(raw.tables)) fail(`${field}.tables`, 'invalid_items', `${field}.tables 必须是数组`)
  return raw as unknown as Job
}

function assertEntry(raw: unknown, index: number): JobsGroupServerEntry {
  const field = `items[${index}]`
  if (!isRecord(raw)) fail(field, 'invalid_items', `${field} 必须是对象`)
  if (raw.kind === 'group') {
    const job = assertJob(raw.job, `${field}.job`)
    if (!Array.isArray(raw.kids)) fail(`${field}.kids`, 'invalid_items', `${field}.kids 必须是数组`)
    const kids = raw.kids.map((k, i) => assertJob(k, `${field}.kids[${i}]`))
    return { kind: 'group', job, kids }
  }
  if (raw.kind === 'job') {
    return { kind: 'job', job: assertJob(raw.job, `${field}.job`) }
  }
  fail(`${field}.kind`, 'invalid_items', `${field}.kind 必须是 group 或 job`)
}

function parseCounts(raw: unknown): JobsGroupsCounts {
  if (!isRecord(raw)) fail('counts', 'invalid_counts', 'counts 必须是对象')
  return {
    groups: nonNegInt(raw.groups, 'counts.groups'),
    loose: nonNegInt(raw.loose, 'counts.loose'),
    entries: nonNegInt(raw.entries, 'counts.entries'),
  }
}

function parseStats(raw: unknown): JobsGroupsStats {
  if (!isRecord(raw)) fail('stats', 'invalid_stats', 'stats 必须是对象')
  return {
    tasks: nonNegInt(raw.tasks, 'stats.tasks'),
    enabled: nonNegInt(raw.enabled, 'stats.enabled'),
    failed: nonNegInt(raw.failed, 'stats.failed'),
    running: nonNegInt(raw.running, 'stats.running'),
  }
}

/**
 * 严格解析 `/api/jobs/groups` 响应。非法形状（HTML/旧数组/缺字段/has_more 与
 * next_cursor 不一致/负 total 等）抛 `ListQueryError`，绝不把异常响应当空列表。
 */
export function parseJobsGroupsPage(json: unknown): JobsGroupsPage {
  if (!isRecord(json)) fail('response', 'invalid_envelope', '任务组分页响应必须是 JSON 对象')
  if (!Array.isArray(json.items)) fail('items', 'invalid_items', 'items 必须是数组')
  const items = json.items.map((raw, i) => assertEntry(raw, i))

  if (typeof json.has_more !== 'boolean') fail('has_more', 'invalid_has_more', 'has_more 必须是布尔值')
  const rawNext = json.next_cursor
  if (rawNext !== undefined && rawNext !== null && (typeof rawNext !== 'string' || !rawNext.trim())) {
    fail('next_cursor', 'invalid_next_cursor', 'next_cursor 必须是非空字符串或 null')
  }
  const nextCursor = typeof rawNext === 'string' ? rawNext : null
  if (json.has_more && nextCursor === null) fail('next_cursor', 'missing_next_cursor', 'has_more=true 时必须提供 next_cursor')
  if (!json.has_more && nextCursor !== null) fail('next_cursor', 'unexpected_next_cursor', 'has_more=false 时 next_cursor 必须为 null')

  const limit = nonNegInt(json.limit, 'limit')
  if (limit < 1 || limit > JOBS_GROUPS_MAX_LIMIT) fail('limit', 'invalid_limit', `limit 必须在 1..${JOBS_GROUPS_MAX_LIMIT} 之间`)
  const total = optionalTotal(json.total)
  const matchedTasks = nonNegInt(json.matched_tasks, 'matched_tasks')
  const counts = parseCounts(json.counts)
  if (counts.entries !== counts.groups + counts.loose) {
    fail('counts', 'invalid_counts', 'counts.entries 必须等于 groups + loose')
  }
  if (total !== null && total !== counts.entries) {
    fail('total', 'invalid_total', 'total 必须等于 counts.entries（当前筛选下 entry 总数）')
  }
  const stats = parseStats(json.stats)

  return {
    items,
    limit,
    has_more: json.has_more,
    next_cursor: nextCursor,
    total,
    matched_tasks: matchedTasks,
    counts,
    stats,
  }
}

/* ------------------------------ 去重合并 / 视图映射 ------------------------------ */

export function jobsGroupEntryKey(entry: JobsGroupServerEntry): string {
  return entry.kind === 'group' ? `g:${entry.job.id}` : `j:${entry.job.id}`
}

export interface JobsGroupsMergeResult {
  entries: JobsGroupServerEntry[]
  addedEntries: number
  skippedEntries: number
  droppedDuplicateKids: number
}

/**
 * 合并已加载 entries 与新的一页：
 * - entry 唯一键 = `g:<jobId>`（组）/ `j:<jobId>`（单独任务），已存在则跳过；
 * - 全局 job id 去重：父任务、kids、单独任务不重复出现（防后端异常/跨页重复导致同任务重复渲染）；
 * - 组内 kids 按 id 去重；组不会被拆分；保持已有顺序 + 新页服务端顺序（不在前端重排）。
 */
export function mergeJobsGroupEntries(
  existing: readonly JobsGroupServerEntry[],
  incoming: readonly JobsGroupServerEntry[],
): JobsGroupsMergeResult {
  const out: JobsGroupServerEntry[] = []
  const entryKeys = new Set<string>()
  const seenJobs = new Set<number>()
  for (const e of existing) {
    const key = jobsGroupEntryKey(e)
    if (entryKeys.has(key)) continue
    entryKeys.add(key)
    seenJobs.add(e.job.id)
    if (e.kind === 'group') for (const k of e.kids) seenJobs.add(k.id)
    out.push(e)
  }
  let addedEntries = 0
  let skippedEntries = 0
  let droppedDuplicateKids = 0
  for (const e of incoming) {
    const key = jobsGroupEntryKey(e)
    if (entryKeys.has(key) || seenJobs.has(e.job.id)) {
      skippedEntries += 1
      continue
    }
    if (e.kind === 'job') {
      entryKeys.add(key)
      seenJobs.add(e.job.id)
      out.push({ kind: 'job', job: e.job })
      addedEntries += 1
      continue
    }
    const kids: Job[] = []
    const kidIds = new Set<number>()
    for (const k of e.kids) {
      if (kidIds.has(k.id) || seenJobs.has(k.id)) {
        droppedDuplicateKids += 1
        continue
      }
      kidIds.add(k.id)
      kids.push(k)
    }
    entryKeys.add(key)
    seenJobs.add(e.job.id)
    for (const id of kidIds) seenJobs.add(id)
    out.push({ kind: 'group', job: e.job, kids })
    addedEntries += 1
  }
  return { entries: out, addedEntries, skippedEntries, droppedDuplicateKids }
}

/** 把服务端 entry 映射为现有模板使用的 `ListEntry`（group → `{group:{job,kids}}`；job 原样）。 */
export function toJobsGroupListEntries(entries: readonly JobsGroupServerEntry[]): ListEntry[] {
  return entries.map((e): ListEntry =>
    e.kind === 'group' ? { kind: 'group', group: { job: e.job, kids: e.kids } } : { kind: 'job', job: e.job },
  )
}

/** 展平已加载 entries 为 jobs 列表（组父任务 → kids → 单独任务），去重、保持顺序。 */
export function flattenJobsGroupEntries(entries: readonly JobsGroupServerEntry[]): Job[] {
  const out: Job[] = []
  const seen = new Set<number>()
  const push = (j: Job): void => {
    if (seen.has(j.id)) return
    seen.add(j.id)
    out.push(j)
  }
  for (const e of entries) {
    push(e.job)
    if (e.kind === 'group') for (const k of e.kids) push(k)
  }
  return out
}

/** 可信 total 下的总页数；total=null 时返回 null（不得猜）。 */
export function jobsGroupsTotalPages(total: number | null, limit: number): number | null {
  if (total === null || !Number.isFinite(total)) return null
  return Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, Math.trunc(limit) || 1)))
}
