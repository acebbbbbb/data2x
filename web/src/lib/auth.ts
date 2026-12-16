/**
 * 认证（v0.8.0）
 *
 * 后端用的是 Cookie 会话：登录成功 `Set-Cookie: d2x_session=<token>; Path=/; HttpOnly; SameSite=Lax`，
 * 同时响应体里也带一个 token（给非浏览器客户端用）。浏览器这边只依赖 Cookie，
 * 所以本文件里所有 fetch 都显式带 `credentials: 'include'` —— 万一以后前端拆到别的源也不会丢 Cookie。
 *
 * 这里刻意不 import api.ts：api.ts 要在 401 时反向回调本文件的 handleUnauthorized()，
 * 单向依赖才不会出现循环 import 的初始化顺序问题。
 */
import { ref } from 'vue'

export interface D2xUser {
  id: number
  username: string
  role: string
  enabled?: boolean
}

/** on=后端开了鉴权；off=后端 DATA2X_AUTH=off（本地裸跑）；unknown=还没探测过 */
export type AuthMode = 'unknown' | 'on' | 'off'

export interface SessionState {
  user: D2xUser | null
  mode: AuthMode
  /** 是否已经问过一次「我是谁」；false 时路由守卫会先 probe */
  checked: boolean
}

export const session = ref<SessionState>({ user: null, mode: 'unknown', checked: false })

let probe: Promise<boolean> | null = null
let redirector: (() => void) | null = null

function jbody(raw: string): any {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** 后端的错误体固定是 {"error": "..."}；不是 JSON（网关 / 代理错误页）时退回纯文本 */
function errorOf(body: any, status: number, fallback: string): string {
  const msg = typeof body === 'string' ? body : body?.error || body?.message || ''
  if (msg) return String(msg)
  if (status === 404) return '接口不存在（后端可能还没实现，HTTP 404）'
  if (status === 401) return '未登录或会话已过期'
  if (status >= 500) return `服务端出错（HTTP ${status}）`
  return fallback || `请求被拒绝（HTTP ${status}）`
}

async function raw(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers)
  if (!headers.has('Accept')) headers.set('Accept', 'application/json')
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  return fetch(path, { credentials: 'include', ...init, headers })
}

/**
 * 问后端「当前登录的是谁」。
 * - 200 → 返回 user（顺带记录 auth 开关：auth=false 说明后端关了鉴权）
 * - 401 → 返回 null（注意：DATA2X_AUTH=off 时这个接口同样 401，别把它当成「必须登录」）
 */
export async function me(): Promise<D2xUser | null> {
  let res: Response
  try {
    res = await raw('/api/auth/me')
  } catch (e: any) {
    session.value = { user: null, mode: 'on', checked: true }
    throw new Error(`连不上后端（${e?.message || 'network error'}）`, { cause: e })
  }
  const text = await res.text()
  const body = jbody(text)
  if (res.ok) {
    const u = (body?.user ?? body) as D2xUser | null
    session.value = {
      user: u && typeof u.id === 'number' ? u : null,
      mode: body?.auth === false ? 'off' : 'on',
      checked: true,
    }
    return session.value.user
  }
  if (res.status === 401) {
    session.value = { user: null, mode: 'on', checked: true }
    return null
  }
  throw new Error(errorOf(body, res.status, '取当前用户失败'))
}

/** 判断「能不能进业务页面」：已登录，或后端关了鉴权（本地裸跑）。 */
async function check(): Promise<boolean> {
  const u = await me()
  if (u) return true
  if (session.value.mode === 'off') return true
  // me() 401 有两种可能：真没登录，或者后端 DATA2X_AUTH=off（守卫直接放行、me 却查不到会话）。
  // 用一个受保护的只读接口探底：200=鉴权是关的（放行，显示「本地模式」）；401=确实没登录。
  try {
    const res = await raw('/api/overview')
    if (res.ok) {
      session.value = { user: null, mode: 'off', checked: true }
      return true
    }
    session.value = { user: session.value.user, mode: 'on', checked: true }
    return false
  } catch {
    session.value = { user: null, mode: 'on', checked: true }
    return false
  }
}

/**
 * 路由守卫用：要不要放行。
 * 探测只做一次（并发导航共享同一个 Promise），登录/退出后直接改 session，不再重复问。
 */
export function requireLogin(): Promise<boolean> {
  if (session.value.checked) {
    return Promise.resolve(session.value.user !== null || session.value.mode === 'off')
  }
  // check() 里的 me() 在后端进程没起 / 网络不通时会 throw；
  // 若不在这里兜住，路由守卫 await 会 reject → 导航被中止 → 页面一片空白。
  // 兜底成「需要登录」：登录页会正常渲染并把真实错误（连不上后端）显示在表单里。
  if (!probe) {
    probe = check().catch(() => {
      session.value = { user: null, mode: 'on', checked: true }
      return false
    })
  }
  return probe
}

export async function login(username: string, password: string): Promise<D2xUser> {
  const res = await raw('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: username.trim(), password }),
  })
  const text = await res.text()
  const body = jbody(text)
  if (!res.ok) throw new Error(errorOf(body, res.status, '登录失败'))
  const u = (body?.user ?? null) as D2xUser | null
  session.value = {
    user: u ?? { id: 0, username: username.trim(), role: 'admin' },
    mode: 'on',
    checked: true,
  }
  probe = Promise.resolve(true)
  return session.value.user as D2xUser
}

export async function logout(): Promise<void> {
  try {
    await raw('/api/auth/logout', { method: 'POST' })
  } catch {
    // 本地起停后后端可能已经不在了；本地会话照样清掉
  }
  session.value = { user: null, mode: 'on', checked: true }
  probe = Promise.resolve(false)
}

/** router 在启动时注册：任何 /api/* 返回 401 时，把当前地址记进 ?next= 再跳登录页 */
export function setUnauthorizedHandler(fn: () => void): void {
  redirector = fn
}

/** api.ts 的 req() 在 401 时调用。鉴权关着（mode=off）时不跳，避免把本地裸跑踢进登录页。 */
export function handleUnauthorized(): void {
  if (session.value.mode === 'off') return
  session.value = { user: null, mode: 'on', checked: true }
  if (redirector) redirector()
}
