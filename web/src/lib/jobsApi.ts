// 任务设计器专用的小型 HTTP 客户端。
//
// 为什么不直接用 api.ts 里的 `api.conns.tables / objects`：
// 那两个封装没有暴露后端已支持的 `offset` 参数（服务端分页），
// 而 P2-03 的对象选择器要「服务端搜索 + 分页」而不是把全部对象拉回前端过滤。
// 这里的路径、鉴权（cookie）与错误文案口径与 api.ts 保持一致；
// api.ts 属公共文件，不在本次整改的可改范围内。
import { handleUnauthorized } from './auth'
import type { ObjectPage, TablePage } from '../api'

/** 源对象浏览器每页条数（表 / 视图 / 存储过程共用）。 */
export const BROWSER_PAGE_SIZE = 30
/** 目标 Doris 表 picker 每页条数（服务端分页；首屏最多渲染这一页，绝不一次拉 1000 条）。 */
export const TARGET_PAGE_SIZE = 40

function reasonOf(status: number, raw: string): string {
  // 注意：api.ts 的 reasonOf 会把含「任务不存在」的 404 统一改写；这里保留后端原文，
  // 便于把「表被删了 / 视图不存在」的真实原因显示给用户。
  const t = (raw || '').trim()
  if (/^\s*<(!doctype|html)/i.test(t)) {
    return `接口不存在或未实现（HTTP ${status}）`
  }
  if (t) return t
  if (status === 404) return '接口不存在或未实现（HTTP 404）'
  if (status === 401 || status === 403) return `没有权限（HTTP ${status}），请重新登录`
  if (status >= 500) return `服务端出错（HTTP ${status}）`
  return `请求失败（HTTP ${status}）`
}

async function getJson<T>(path: string): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, { credentials: 'include', headers: { Accept: 'application/json' } })
  } catch {
    throw new Error('无法连接服务，请确认服务正在运行')
  }
  const text = await res.text()
  let data: any
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!res.ok) {
    if (res.status === 401) handleUnauthorized()
    const raw = typeof data === 'string' ? data : data?.error || data?.message || ''
    if (res.status === 404 && raw) {
      throw new Error(`表或对象不存在：${raw}`)
    }
    throw new Error(reasonOf(res.status, raw))
  }
  if (data == null) {
    if (!text || /^\s*<(!doctype|html)/i.test(text)) {
      throw new Error(`接口 ${new URL(path, location.origin).pathname} 不存在或未实现`)
    }
    throw new Error('服务返回了无法解析的数据')
  }
  return data as T
}

/**
 * 分页列出某个源 schema 下的表。
 * 后端契约（`/api/connections/{id}/tables`）：`q` 名称包含（忽略大小写），
 * `limit` 1..1000（默认 100），`offset` ≥ 0（默认 0）；返回 `{ total, items }`。
 */
export function tablesPaged(
  connId: number,
  schema: string,
  q: string,
  offset: number,
  limit: number = BROWSER_PAGE_SIZE,
): Promise<TablePage> {
  const p = new URLSearchParams({
    q,
    limit: String(Math.min(1000, Math.max(1, Math.trunc(limit) || BROWSER_PAGE_SIZE))),
    offset: String(Math.max(0, Math.trunc(offset) || 0)),
  })
  return getJson<TablePage>(`/api/connections/${connId}/schemas/${encodeURIComponent(schema)}/tables?${p}`)
}

/**
 * 分页搜索 HANA 视图 / 存储过程（用于发现依赖表）。
 * 后端契约（`/api/connections/{id}/objects`）：`schema`、`kind=view|procedure`、`q`、`limit`、`offset`。
 */
export function objectsPaged(
  connId: number,
  schema: string,
  kind: 'view' | 'procedure',
  q: string,
  offset: number,
  limit: number = BROWSER_PAGE_SIZE,
): Promise<ObjectPage> {
  const p = new URLSearchParams({
    schema,
    kind,
    q,
    limit: String(Math.min(1000, Math.max(1, Math.trunc(limit) || BROWSER_PAGE_SIZE))),
    offset: String(Math.max(0, Math.trunc(offset) || 0)),
  })
  return getJson<ObjectPage>(`/api/connections/${connId}/objects?${p}`)
}
