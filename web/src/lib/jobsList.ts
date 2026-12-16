// 同步任务列表：筛选 / 排序 / 分页 / URL query（P2-05）。
//
// 说明（API 缺口）：`GET /api/jobs` 只返回全量数组，后端没有 q / status / source /
// mode / sort / page 参数。所以这里在已拉取的全量任务上做客户端筛选、排序与分页，
// 并把状态写进 URL query（可刷新、可后退、可分享）。数据量到几百个任务仍无压力；
// 真要服务端分页需要后端新增参数，不在本次前端整改范围。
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

export const PAGE_SIZES = [8, 12, 24] as const
export const DEFAULT_PAGE_SIZE = 8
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
    size: (PAGE_SIZES as readonly number[]).includes(size) ? size : DEFAULT_PAGE_SIZE,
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

function chainOk(c: ChainOut, f: JobsFilters, jobsById: Map<number, Job>): boolean {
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
    if (!target || jobMode(target) !== f.mode) return false
  }
  if (f.q.trim()) {
    const target = jobsById.get(Number(c.target_job_id))
    const hay = [c.name, c.target_job_name || '', c.param_name || '', `#${c.id}`, target ? jobSearchText(target) : ''].join(' \n ')
    if (!matchesQ(hay, f.q)) return false
  }
  return true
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
