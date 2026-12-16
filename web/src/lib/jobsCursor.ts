/**
 * 任务列表的新 cursor 数据层（`GET /api/jobs?pagination=cursor&...`）。
 *
 * 状态：**Jobs.vue 尚未切换到本路径**。契约 §2.3 / §3.10 指出：
 * - 新接口返回扁平的 job 行，而当前 Jobs 页面依赖全量 `jobs` 做「总任务 + 子任务归组、
 *   搜索命中总任务名保留全部子任务、隐藏空组、按组排序」；直接换用会把父子拆到不同页；
 * - `sort=name` 新接口是 SQLite NOCASE 序（不是现有 zh-Hans-CN 拼音序）；
 * - 默认排序会从 id DESC 变为 updated_at DESC。
 * 这些需要产品/分组策略决定（推荐后续后端提供 `/api/jobs/entries`）。
 *
 * 本模块只提供**可测试的数据层映射与取页**，不改变现有 UI 的 legacy 加载行为：
 * 后续切换时可直接复用 `toJobsCursorRequest` / `fetchJobsCursorPage` / `appendJobsCursorPage`。
 */
import { api, type Job } from '../api'
import { mergePage, type PageRequest, type PageResponse } from './listPagination'
import type { JobsFilters, JobSort } from './jobsList'

export interface JobsCursorSortMapping {
  sort: 'updated_at' | 'created_at' | 'name' | 'tables' | 'id'
  order: 'asc' | 'desc'
}

/**
 * 现有 UI 排序 → 新 cursor 接口的白名单参数。
 * - default：旧接口固定 id DESC；新接口默认 updated_at DESC（语义变化，切换前需确认）
 * - name：旧 UI 是 zh-Hans-CN 拼音序；新接口是 SQLite COLLATE NOCASE（语义变化，切换前需确认）
 * - tables：旧 UI 是 count desc 后名称拼音序；新接口是 tables count desc + id desc
 */
export function jobsCursorSortMapping(sort: JobSort): JobsCursorSortMapping {
  if (sort === 'name') return { sort: 'name', order: 'asc' }
  if (sort === 'tables') return { sort: 'tables', order: 'desc' }
  return { sort: 'updated_at', order: 'desc' }
}

/**
 * 把 Jobs 页面的筛选状态映射为 cursor 请求参数。
 * - `q` → 服务端 `keyword`（trim 后为空则不发）；
 * - `status` / `mode` 原样（all 省略）；
 * - `source`（'all' 或连接 id）→ `source_id`；
 * - `limit` 使用页面 `size`（8/12/24 均在契约 1..200 内）；
 * - `page` 不参与：新接口是 keyset 翻页，只能按 `cursor` 前进（或拿到 total 后重建游标，契约不保证 total）。
 */
export function toJobsCursorRequest(
  filters: JobsFilters,
  cursor: string | null = null,
): PageRequest {
  const mapping = jobsCursorSortMapping(filters.sort)
  const params: PageRequest = {
    endpoint: 'jobs',
    limit: filters.size,
    sort: mapping.sort,
    order: mapping.order,
    status: filters.status,
    mode: filters.mode,
  }
  const keyword = filters.q.trim()
  if (keyword) params.keyword = keyword
  if (filters.source !== 'all') params.source = filters.source
  if (cursor) params.cursor = cursor
  return params
}

/**
 * 取一页 Jobs（cursor 模式）。返回值可能是 `legacy:true`（旧后端把未知参数忽略、返回裸数组）：
 * 调用方必须据此走旧的 `api.jobs.list()` + `buildJobsView`，不能把旧数组当 cursor 页或据此显示「已到末页」。
 */
export async function fetchJobsCursorPage(
  filters: JobsFilters,
  cursor: string | null = null,
  init: { signal?: AbortSignal } = {},
): Promise<PageResponse<Job>> {
  return api.jobs.listCursor(toJobsCursorRequest(filters, cursor), init)
}

export interface JobsCursorMergeResult {
  items: Job[]
  added: number
  duplicates: number
}

/** 合并下一页：按 job id 去重并保持到达顺序（服务端顺序即最终顺序，不在前端重排）。 */
export function appendJobsCursorPage(
  existing: readonly Job[],
  page: PageResponse<Job>,
): JobsCursorMergeResult {
  const items = mergePage(existing, page)
  const added = items.length - existing.length
  return { items, added, duplicates: page.items.length - added }
}

/**
 * 供后续切换评估：当前前端分组视图（全量 jobs）为什么不能直接用扁平分页替代。
 * 该函数只做描述，不参与运行时逻辑。
 */
export function jobsCursorBlockingReasons(): string[] {
  return [
    '父任务与子任务可能落在不同页，直接平铺会丢组或漏父任务',
    '搜索命中总任务名时应保留其（满足其他条件的）全部子任务，扁平 keyword 过滤做不到',
    'matchedTasks/totalTasks 与组内计数口径会变化，需产品确认',
    'sort=name 由拼音序变为 SQLite NOCASE 序，sort=tables 的 tie-break 也不同',
    '默认排序由 id DESC 变为 updated_at DESC',
  ]
}
