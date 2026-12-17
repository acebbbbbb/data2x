// 同步任务列表：URL query 解析/序列化、兼容保留的客户端筛选/分组视图与旧分页工具。
//
// Round 4 起 Jobs 页面默认走服务端任务组级 cursor 分页（`/api/jobs/groups`，见
// `lib/jobsGroupsCursor.ts` 与 `useJobsListModel.ts`）；本文件仍保留旧的全量视图
// helper（`buildJobsView` 等）供兼容调用方/旧测试使用，并保留 `parseJobsQuery` /
// `buildJobsQuery` 的 URL 键语义（q/status/source/mode/sort/page/size）。
import type { ChainOut, Job } from '../api'

export type JobStatusFilter = 'all' | 'enabled' | 'disabled' | 'failed' | 'running'
export type JobModeFilter = 'all' | 'full' | 'slice'
export type JobSort = 'default' | 'name' | 'tables'

export interface JobsFilters {
  q: string
  status: JobStatusFilter
  /** 'all' 或源连接 id。 */
  source: 'all' | number
  mode: JobModeFilter
  sort: JobSort
  page: number
  size: number
}

export interface GroupEntry {
  job: Job
  kids: Job[]
}

export interface JobsView {
  groups: GroupEntry[]
  loose: Job[]
  chains: ChainOut[]
  /** 命中筛选的任务数（实际任务，不含总任务容器）。 */
  matchedTasks: number
  totalTasks: number
}

/** R4：服务端 cursor 默认每页 50；UI 暴露 25/50/100。 */
export const PAGE_SIZES = [25, 50, 100] as const
export const DEFAULT_PAGE_SIZE = 50
/**
 * 旧 URL（Round 3 之前）可能带 `size=8/12/24`。后端 `/api/jobs/groups` 的 limit
 * 接受 1..200，因此旧链接继续按原 size 恢复（不丢旧链接），UI 仅在当前值属于旧值时
 * 追加一个「旧版」选项；新选择仍走 25/50/100。
 */
export const LEGACY_PAGE_SIZES = [8, 12, 24] as const
const ACCEPTED_PAGE_SIZES: readonly number[] = [...PAGE_SIZES, ...LEGACY_PAGE_SIZES]

export function isLegacyPageSize(size: number): boolean {
  return (LEGACY_PAGE_SIZES as readonly number[]).includes(size)
}

/** 下拉选项：标准 25/50/100；若当前 URL 是旧 size（8/12/24）则额外保留该档，避免 select 空白。 */
export function sizeOptionsFor(current: number): number[] {
  const set = new Set<number>(PAGE_SIZES)
  if (!set.has(current)) set.add(current)
  return [...set].sort((a, b) => a - b)
}
export const DEFAULT_FILTERS: JobsFilters = {
  q: '',
  status: 'all',
  source: 'all',
  mode: 'all',
  sort: 'default',
  page: 1,
  size: DEFAULT_PAGE_SIZE,
}

const STATUSES: JobStatusFilter[] = ['all', 'enabled', 'disabled', 'failed', 'running']
const MODES: JobModeFilter[] = ['all', 'full', 'slice']
const SORTS: JobSort[] = ['default', 'name', 'tables']

type QueryVal = string | null | (string | null)[] | undefined

function first(v: QueryVal): string {
  if (Array.isArray(v)) return v[0] ?? ''
  return v ?? ''
}

/** 从 route.query 解析筛选状态；任何不认识的值都回落到默认值（URL 可手改，不能信）。 */
export function parseJobsQuery(query: Record<string, QueryVal>): JobsFilters {
  const s = first(query.status) as JobStatusFilter
  const m = first(query.mode) as JobModeFilter
  const so = first(query.sort) as JobSort
  const srcRaw = first(query.source)
  const src = /^\d+$/.test(srcRaw) && Number(srcRaw) > 0 ? Number(srcRaw) : 'all'
  const size = Number(first(query.size))
  const page = Number(first(query.page))
  return {
    q: first(query.q).trim(),
    status: STATUSES.includes(s) ? s : 'all',
    source: src,
    mode: MODES.includes(m) ? m : 'all',
    sort: SORTS.includes(so) ? so : 'default',
    page: Number.isFinite(page) && page >= 1 ? Math.trunc(page) : 1,
    size: ACCEPTED_PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE,
  }
}

/** 把筛选状态序列化为 URL query；默认值省略，保持地址干净。 */
export function buildJobsQuery(f: JobsFilters): Record<string, string> {
  const out: Record<string, string> = {}
  if (f.q.trim()) out.q = f.q.trim()
  if (f.status !== 'all') out.status = f.status
  if (f.source !== 'all') out.source = String(f.source)
  if (f.mode !== 'all') out.mode = f.mode
  if (f.sort !== 'default') out.sort = f.sort
  if (f.page !== 1) out.page = String(f.page)
  if (f.size !== DEFAULT_PAGE_SIZE) out.size = String(f.size)
  return out
}

export function sameQuery(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ak = Object.keys(a).filter((k) => a[k] !== undefined && a[k] !== null && a[k] !== '')
  const bk = Object.keys(b).filter((k) => b[k] !== undefined && b[k] !== null && b[k] !== '')
  if (ak.length !== bk.length) return false
  return ak.every((k) => String(a[k]) === String(b[k]))
}

export function hasActiveFilters(f: JobsFilters): boolean {
  return !!f.q.trim() || f.status !== 'all' || f.source !== 'all' || f.mode !== 'all'
}

/** 任务是否含按列切片的表（有一个就算切片任务，便于用「同步模式」筛出增量任务）。 */
export function jobMode(j: Job): 'full' | 'slice' {
  return (j.tables || []).some((t) => t.load_mode === 'slice') ? 'slice' : 'full'
}

export function jobModeText(j: Job): string {
  const tables = j.tables || []
  if (!tables.length) return '—'
  const slice = tables.filter((t) => t.load_mode === 'slice').length
  if (!slice) return '全量'
  return slice === tables.length ? '按列切片' : `混合（${slice} 张切片）`
}

/** 可搜索文本：名称、标识（#id / 纯 id）、目标库、源表、目标表、源 schema。 */
export function jobSearchText(j: Job): string {
  const parts: string[] = [j.name || '', `#${j.id}`, String(j.id), j.target_db || '']
  for (const t of j.tables || []) {
    parts.push(t.source_table, t.target_table, t.source_schema)
  }
  return parts.join(' \n ')
}

function matchesQ(hay: string, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  return hay.toLowerCase().includes(needle)
}

function nonQOk(j: Job, f: JobsFilters, lastState: Record<number, string>): boolean {
  if (f.source !== 'all' && Number(j.source_conn_id) !== Number(f.source)) return false
  if (f.mode !== 'all' && jobMode(j) !== f.mode) return false
  switch (f.status) {
    case 'enabled':
      return !!j.enabled
    case 'disabled':
      return !j.enabled
    case 'failed':
      return lastState[j.id] === 'FAILED'
    case 'running':
      return lastState[j.id] === 'RUNNING'
    default:
      return true
  }
}

function sortJobs(list: Job[], sort: JobSort): Job[] {
  if (sort === 'default') return list
  const copy = [...list]
  if (sort === 'name') {
    copy.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { sensitivity: 'base' }) || a.id - b.id)
  } else {
    copy.sort((a, b) => (b.tables?.length || 0) - (a.tables?.length || 0) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
  }
  return copy
}

function chainOk(c: ChainOut, f: JobsFilters, jobsById: Map<number, Job>, lenient = false): boolean {
  if (f.source !== 'all' && Number(c.source_conn_id) !== Number(f.source)) return false
  switch (f.status) {
    case 'enabled':
      if (!c.enabled) return false
      break
    case 'disabled':
      if (c.enabled) return false
      break
    case 'failed':
      if (c.last_status !== 'FAILED') return false
      break
    case 'running':
      if (c.last_status !== 'RUNNING') return false
      break
    default:
      break
  }
  if (f.mode !== 'all') {
    const target = jobsById.get(Number(c.target_job_id))
    // 旧全量视图里 target 缺失 → 不匹配；cursor 分页只加载了部分页，不能因为 target
    // 尚未加载就把 chain 误删（lenient=true 时保留，交付里如实说明该语义差异）。
    if (target) {
      if (jobMode(target) !== f.mode) return false
    } else if (!lenient) {
      return false
    }
  }
  if (f.q.trim()) {
    const target = jobsById.get(Number(c.target_job_id))
    const hay = [c.name, c.target_job_name || '', c.param_name || '', `#${c.id}`, target ? jobSearchText(target) : ''].join(' \n ')
    if (!matchesQ(hay, f.q)) return false
  }
  return true
}

/**
 * Round 4：Chains 仍是独立的 `/api/chains` 全量客户端过滤面板（新 groups envelope 不含 chains）。
 * 传入的 jobsById 只来自「已加载的 Jobs 页」：q 的目标任务搜索文本 / mode 的目标任务模式
 * 在目标任务尚未加载时不可得 —— 此时不误删（lenient），可能导致筛选条件下比旧全量视图多显示
 * 少量 chain（见交付说明）。source/status 只看 chain 自身字段，仍精确。
 */
export function filterChainsForJobs(chains: ChainOut[], f: JobsFilters, jobsById: Map<number, Job>): ChainOut[] {
  const active = hasActiveFilters(f)
  return active ? chains.filter((c) => chainOk(c, f, jobsById, true)) : [...chains]
}

/**
 * 按筛选状态构建视图：
 * - 总任务（有子任务的父任务）：只保留命中筛选的子任务；搜索命中总任务名时保留其全部（满足其他条件的）子任务；
 * - 单独任务：命中的任务；
 * - 变更队列：同样吃 q / 状态 / 数据源 / 同步模式（模式取触发任务）。
 */
export function buildJobsView(
  jobs: Job[],
  chains: ChainOut[],
  f: JobsFilters,
  lastState: Record<number, string>,
): JobsView {
  const active = hasActiveFilters(f)
  const jobsById = new Map<number, Job>()
  const kidsByParent = new Map<number, Job[]>()
  for (const j of jobs) {
    jobsById.set(j.id, j)
    if (j.parent_id != null) {
      const arr = kidsByParent.get(j.parent_id) || []
      arr.push(j)
      kidsByParent.set(j.parent_id, arr)
    }
  }
  const groups: GroupEntry[] = []
  let matchedTasks = 0
  for (const j of jobs) {
    const allKids = kidsByParent.get(j.id)
    if (!allKids || !allKids.length) continue
    const groupQHit = !f.q.trim() || matchesQ([j.name, `#${j.id}`, String(j.id)].join(' '), f.q)
    const kids = allKids.filter((k) => nonQOk(k, f, lastState) && (groupQHit || matchesQ(jobSearchText(k), f.q)))
    if (active && kids.length === 0) continue
    groups.push({ job: j, kids })
    matchedTasks += kids.length
  }
  const loose = jobs.filter((j) => j.parent_id == null && !kidsByParent.has(j.id) && nonQOk(j, f, lastState) && matchesQ(jobSearchText(j), f.q))
  matchedTasks += loose.length

  const sortedGroups = (() => {
    if (f.sort === 'default') return groups
    const copy = [...groups]
    if (f.sort === 'name') copy.sort((a, b) => a.job.name.localeCompare(b.job.name, 'zh-Hans-CN', { sensitivity: 'base' }) || a.job.id - b.job.id)
    else {
      const n = (g: GroupEntry) => g.kids.reduce((s, k) => s + (k.tables?.length || 0), 0)
      copy.sort((a, b) => n(b) - n(a) || a.job.name.localeCompare(b.job.name, 'zh-Hans-CN'))
    }
    return copy
  })()

  const outChains = active ? chains.filter((c) => chainOk(c, f, jobsById)) : [...chains]
  return { groups: sortedGroups, loose: sortJobs(loose, f.sort), chains: outChains, matchedTasks, totalTasks: jobs.length }
}

export type ListEntry = { kind: 'group'; group: GroupEntry } | { kind: 'job'; job: Job }

/** 把总任务（1 项）与单独任务合并成一个可分页的列表；顺序：总任务在前，单独任务在后。 */
export function listEntries(view: Pick<JobsView, 'groups' | 'loose'>): ListEntry[] {
  return [...view.groups.map((g) => ({ kind: 'group' as const, group: g })), ...view.loose.map((j) => ({ kind: 'job' as const, job: j }))]
}

export function pageCountOf(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / Math.max(1, size)))
}

/** 页码越界时收敛到最后一页。 */
export function clampPage(page: number, total: number, size: number): number {
  const max = pageCountOf(total, size)
  return Math.min(Math.max(1, Math.trunc(page) || 1), max)
}

export type PageToken = number | 'l' | 'r'

/** 分页器页码序列：总页数 ≤ 7 全列；否则保留首尾 + 当前页前后各 1 页，中间用 'l' / 'r' 表示省略。 */
export function pageList(cur: number, total: number): PageToken[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const out: PageToken[] = [1]
  const start = Math.max(2, cur - 1)
  const end = Math.min(total - 1, cur + 1)
  if (start > 2) out.push('l')
  for (let i = start; i <= end; i++) out.push(i)
  if (end < total - 1) out.push('r')
  out.push(total)
  return out
}
