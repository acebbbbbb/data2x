/**
 * 运行时性能监控 —— API 操作归一化（纯函数，可单测）。
 *
 * 只从 URL 里取 method、归一化 endpoint 与 query 的「键名」：
 *   - 不保留 query 的值（例如目标表搜索词）、不保留 schema/table/连接名等路径参数；
 *   - 不读取请求 body / 响应 body / header；
 *   - 诊断通道自身（/api/diag、/api/auth、/api/health）不参与计时，避免递归或噪声。
 */

import { normalizeActionName, sanitizePathname } from './perf-core'

export const PERF_OPS = {
  jobsList: 'd2x:jobs:list-load',
  jobOpen: 'd2x:job:open',
  jobSave: 'd2x:job:save',
  schemasLoad: 'd2x:schemas:load',
  tablesSearch: 'd2x:tables:search',
  columnsLoad: 'd2x:columns:load',
  runsQuery: 'd2x:runs:query',
  routeChange: 'd2x:route:change',
  modeling: 'd2x:modeling:request',
  apiOther: 'd2x:api:request',
} as const

export const PERF_OP_LIST: string[] = Object.values(PERF_OPS)

export interface ApiRequestInfo {
  method: string
  /** 归一化 endpoint（不含路径参数/query 值），例如 tables-search、jobs-list、api:chains。 */
  endpoint: string
  /** 对应的自动 measure 名：关键操作用专属名，其余 API 用 d2x:api:request。 */
  op: string
  /** 是否关键操作（专属 measure 名）。 */
  keyOp: boolean
  /** query 的键名（已剔除 token/secret 等敏感键），绝不包含值。 */
  queryKeys: string[]
  hasQuery: boolean
}

export interface PerfRequestLike {
  method: string
  pathname: string
  search: string
}

const SAFE_QUERY_KEYS = /^[A-Za-z0-9_.-]{1,24}$/
const SENSITIVE_QUERY_KEYS = /token|secret|password|passwd|pwd|auth|api[_-]?key|credential|cookie/i
const SAFE_SEGMENT = /^[a-z][a-z0-9-]{0,30}$/i

function isNumericId(segment: string | undefined): boolean {
  return !!segment && /^\d{1,12}$/.test(segment)
}

function queryKeysOf(search: string): string[] {
  let params: URLSearchParams
  try {
    params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`)
  } catch {
    return []
  }
  const keys: string[] = []
  for (const key of params.keys()) {
    if (keys.length >= 8) break
    if (!SAFE_QUERY_KEYS.test(key) || SENSITIVE_QUERY_KEYS.test(key)) continue
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

/**
 * 把 method + pathname（+ search 用于取 query 键名）映射为稳定的操作标识。
 * 返回 null 表示不跟踪（非 /api、或 /api/diag、/api/auth、/api/health）。
 */
export function classifyApiRequest(method: string, pathname: string, search = ''): ApiRequestInfo | null {
  const m = (method || 'GET').toUpperCase()
  const path = sanitizePathname(pathname, 400)
  const seg = path.split('/').filter(Boolean)
  if (seg[0] !== 'api') return null
  const resource = seg[1]
  if (!resource) return null
  if (resource === 'diag' || resource === 'auth' || resource === 'health') return null

  const queryKeys = queryKeysOf(search)
  const base = { method: m, queryKeys, hasQuery: queryKeys.length > 0 }
  const make = (endpoint: string, op: string, keyOp: boolean): ApiRequestInfo => ({ ...base, endpoint, op, keyOp })

  if (resource === 'jobs') {
    if (seg.length === 2) {
      if (m === 'GET') return make('jobs-list', PERF_OPS.jobsList, true)
      if (m === 'POST') return make('job-save', PERF_OPS.jobSave, true)
      return make('jobs-action', PERF_OPS.apiOther, false)
    }
    if (seg.length === 3) {
      const tail = seg[2]
      if (tail === 'graph') return make('jobs-graph', PERF_OPS.apiOther, false)
      if (tail === 'preview') return make('job-preview', PERF_OPS.apiOther, false)
      if (tail === 'column-map') return make('job-column-map', PERF_OPS.apiOther, false)
      if (tail === 'ddl') return make('job-ddl', PERF_OPS.apiOther, false)
      if (tail === 'groups') return make('job-groups', PERF_OPS.apiOther, false)
      if (isNumericId(tail)) {
        if (m === 'GET') return make('job-detail', PERF_OPS.jobOpen, true)
        if (m === 'PUT' || m === 'PATCH') return make('job-save', PERF_OPS.jobSave, true)
        if (m === 'DELETE') return make('job-delete', PERF_OPS.apiOther, false)
        return make('job-action', PERF_OPS.apiOther, false)
      }
      return make('jobs-other', PERF_OPS.apiOther, false)
    }
    if (isNumericId(seg[2]) && seg[3]) {
      const action = seg[3]
      if (action === 'run') return make('job-run', PERF_OPS.apiOther, false)
      if (action === 'ddl') return make('job-ddl', PERF_OPS.apiOther, false)
      if (action === 'deps') return make('job-deps', PERF_OPS.apiOther, false)
      if (action === 'children') return make('job-relations', PERF_OPS.apiOther, false)
      if (action === 'enabled') return make('job-toggle', PERF_OPS.apiOther, false)
      return make('job-action', PERF_OPS.apiOther, false)
    }
    return make('jobs-other', PERF_OPS.apiOther, false)
  }

  if (resource === 'runs') {
    if (seg.length === 2) {
      if (m === 'GET') return make('runs-list', PERF_OPS.runsQuery, true)
      return make('runs-action', PERF_OPS.apiOther, false)
    }
    if (seg[2] === 'all') {
      if (m === 'GET' && seg.length === 3) return make('runs-history', PERF_OPS.runsQuery, true)
      return make('runs-history-detail', PERF_OPS.apiOther, false)
    }
    if (seg[2] === 'tables') return make('run-table-retry', PERF_OPS.apiOther, false)
    if (isNumericId(seg[2])) {
      if (m === 'GET' && seg.length === 3) return make('run-detail', PERF_OPS.apiOther, false)
      return make('run-action', PERF_OPS.apiOther, false)
    }
    return make('runs-other', PERF_OPS.apiOther, false)
  }

  if (resource === 'connections') {
    if (seg.length === 2) return make('connections-list', PERF_OPS.apiOther, false)
    if (isNumericId(seg[2]) && seg[3] === 'schemas') {
      if (seg.length === 4) return make('schemas-load', PERF_OPS.schemasLoad, true)
      if (seg.length === 6 && seg[5] === 'tables') return make('tables-search', PERF_OPS.tablesSearch, true)
      if (seg.length === 8 && seg[5] === 'tables' && seg[7] === 'columns') {
        return make('columns-load', PERF_OPS.columnsLoad, true)
      }
    }
    return make('connections-other', PERF_OPS.apiOther, false)
  }

  if (resource === 'modeling') {
    return make('modeling', PERF_OPS.modeling, true)
  }

  const label = SAFE_SEGMENT.test(resource) ? `api:${resource.toLowerCase()}` : 'api:other'
  return make(label, PERF_OPS.apiOther, false)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/**
 * 从 fetch(input, init) 的入参中提取 method + pathname + search（不触碰 body）。
 * 支持 string / URL / Request-like 对象；解析失败返回 null。
 */
export function extractRequestInfo(input: unknown, init?: { method?: unknown } | null, base?: string): PerfRequestLike | null {
  let rawUrl = ''
  let methodFromInput = ''
  if (typeof input === 'string') {
    rawUrl = input
  } else {
    const rec = asRecord(input)
    if (rec) {
      if (typeof rec.url === 'string') rawUrl = rec.url
      else if (typeof rec.href === 'string') rawUrl = rec.href
      if (typeof rec.method === 'string') methodFromInput = rec.method
    }
  }
  if (!rawUrl) return null
  const fallbackBase =
    base || (typeof location !== 'undefined' && location && typeof location.href === 'string' ? location.href : 'http://local.invalid') || 'http://local.invalid'
  let parsed: URL
  try {
    parsed = new URL(rawUrl, fallbackBase)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const initMethod = init && typeof init.method === 'string' ? init.method : ''
  const method = (initMethod || methodFromInput || 'GET').toUpperCase()
  return { method, pathname: parsed.pathname, search: parsed.search }
}

/** 把任意手工 action 名规范为安全 name；给未来组件用 markAction/measureAction 时统一走这里。 */
export function normalizePerfActionName(name: unknown): string | null {
  return normalizeActionName(name)
}
