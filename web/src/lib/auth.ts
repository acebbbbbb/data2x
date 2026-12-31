/**
 * 认证（v0.8.0，FE-06 修复冷启动网络错误缓存污染）
 *
 * 后端用的是 Cookie 会话：登录成功 `Set-Cookie: d2x_session=<token>; Path=/; HttpOnly; SameSite=Lax`，
 * 同时响应体里也带一个 token（给非浏览器客户端用）。浏览器这边只依赖 Cookie，
 * 所以本文件里所有 fetch 都显式带 `credentials: 'include'` —— 万一以后前端拆到别的源也不会丢 Cookie。
 *
 * 这里刻意不 import api.ts：api.ts 要在 401 时反向回调本文件的 handleUnauthorized()，
 * 单向依赖才不会出现循环 import 的初始化顺序问题。
 *
 * 状态机（只分三种「已确认」与一种「未确认」）：
 * - 200 / 401：后端可达且给出了明确结论 → `checked: true`，可以缓存；
 * - 401 是明确「没登录」（或 AUTH=off 时 me 也 401，由 check() 再探 /api/overview 区分）；
 * - 网络不可达（fetch reject）/ 5xx / overview 探测网络失败：**不是**「没登录」，
 *   不能写 `checked: true` 永久缓存（否则后端恢复后 SPA 导航永远被弹回登录页）。
 *   这类失败记为 `checked: false, netError: true`（5xx 则 netError: false），
 *   并进入有限退避：首次失败后允许极少量即时重试，之后按 1s→2s→…→15s 指数冷却；
 *   冷却窗口内的导航直接返回 false、不发请求，避免请求风暴。
 * - `resetAuthState()` 供测试/极端场景重置全部模块状态。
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
  /** 是否已经得到过一次**明确**结论（200/401）。网络/服务端故障后保持 false，等待退避重试。 */
  checked: boolean
  /** 最近一次失败是否是「网络不可达」（fetch reject）；明确 401 时为 false。 */
  netError?: boolean
  /** 网络错误的人类可读详情（不含凭据） */
  netErrorText?: string
}

export const session = ref<SessionState>({
  user: null,
  mode: 'unknown',
  checked: false,
  netError: false,
  netErrorText: '',
})

/** 网络不可达（断网 / 后端进程没起 / 连接被重置）。不是 401，不能当作「未登录」缓存。 */
export class AuthNetworkError extends Error {
  readonly kind = 'network'
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AuthNetworkError'
  }
}

/** 后端可达但返回非 2xx（非 401），如 500/502/503；可重试，但不冒充网络不可达。 */
export class AuthHttpError extends Error {
  readonly kind = 'http'
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'AuthHttpError'
    this.status = status
  }
}

export function isAuthNetworkError(e: unknown): boolean {
  if (e instanceof AuthNetworkError) return true
  return !!e && typeof e === 'object' && (e as { kind?: unknown }).kind === 'network'
}

export function isAuthHttpError(e: unknown): e is AuthHttpError {
  if (e instanceof AuthHttpError) return true
  return !!e && typeof e === 'object' && (e as { kind?: unknown }).kind === 'http'
}

/** 首次失败后仍允许的即时重试次数（不含首次探测）；之后进入指数退避。 */
export const AUTH_IMMEDIATE_RETRIES = 2
/** 退避基数与上限（毫秒）。 */
export const AUTH_RETRY_BASE_MS = 1000
export const AUTH_RETRY_MAX_MS = 15000

let probe: Promise<boolean> | null = null
let redirector: (() => void) | null = null
/** 连续可重试失败次数（成功或明确 401 后归零）。 */
let failures = 0
/** 冷却截止时间戳：在此之前 requireLogin() 不再自动发探测请求。 */
let retryAfter = 0

function resetBackoff(): void {
  failures = 0
  retryAfter = 0
}

/**
 * 第 failures 次失败后的冷却时长：
 * - 第 1、2 次失败后为 0（首次探测 + 1 次即时重试；加上首次即「首次 + 2 次即时重试」共 3 次请求）；
 * - 第 3 次失败后 1s，之后 2s、4s、… 封顶 15s。
 */
function cooldownMs(): number {
  if (failures <= AUTH_IMMEDIATE_RETRIES) return 0
  const exp = Math.min(failures - 3, 8)
  return Math.min(AUTH_RETRY_MAX_MS, AUTH_RETRY_BASE_MS * 2 ** Math.max(0, exp))
}

/** 暴露给测试/诊断：当前是否处于网络/服务端错误态与下一次允许自动重试的时间。 */
export function authRetryState(): { failures: number; retryAfter: number; cooling: boolean } {
  return { failures, retryAfter, cooling: Date.now() < retryAfter }
}

/** 重置全部模块级认证状态（测试用；也供极端场景手工恢复）。 */
export function resetAuthState(): void {
  session.value = { user: null, mode: 'unknown', checked: false, netError: false, netErrorText: '' }
  probe = null
  resetBackoff()
}

function jbody(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** 后端的错误体固定是 {"error": "..."}；不是 JSON（网关 / 代理错误页）时退回纯文本 */
function errorOf(body: unknown, status: number, fallback: string): string {
  let msg = ''
  if (typeof body === 'string') {
    msg = body
  } else if (body && typeof body === 'object') {
    const b = body as { error?: unknown; message?: unknown }
    msg = typeof b.error === 'string' ? b.error : typeof b.message === 'string' ? b.message : ''
  }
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

/** 统一的网络错误落态：不写 checked:true，仅标记未确认 + netError。 */
function failNetwork(e: unknown): AuthNetworkError {
  const detail = (e as { message?: string } | null)?.message || 'network error'
  const msg = `连不上后端（${detail}）`
  session.value = {
    user: null,
    mode: 'on',
    checked: false,
    netError: true,
    netErrorText: msg,
  }
  return new AuthNetworkError(msg, { cause: e })
}

async function readText(res: Response): Promise<string> {
  try {
    return await res.text()
  } catch (e) {
    throw failNetwork(e)
  }
}

/**
 * 问后端「当前登录的是谁」。
 * - 200 → 返回 user（顺带记录 auth 开关：auth=false 说明后端关了鉴权）
 * - 401 → 返回 null（注意：DATA2X_AUTH=off 时这个接口同样 401，别把它当成「必须登录」）
 * - 网络不可达 → 抛 AuthNetworkError；session 保持 `checked:false, netError:true`（不永久缓存）
 * - 其它非 2xx → 抛 AuthHttpError；不写 checked:true，交由 requireLogin 退避重试
 */
export async function me(): Promise<D2xUser | null> {
  let res: Response
  try {
    res = await raw('/api/auth/me')
  } catch (e) {
    throw failNetwork(e)
  }
  const text = await readText(res)
  const body = jbody(text) as { user?: unknown; auth?: unknown } | null
  if (res.ok) {
    const u = (body?.user ?? body) as D2xUser | null
    session.value = {
      user: u && typeof u.id === 'number' ? u : null,
      mode: body?.auth === false ? 'off' : 'on',
      checked: true,
      netError: false,
      netErrorText: '',
    }
    resetBackoff()
    return session.value.user
  }
  if (res.status === 401) {
    // 明确 401：后端可达且明确表示未登录 → 可缓存
    session.value = { user: null, mode: 'on', checked: true, netError: false, netErrorText: '' }
    resetBackoff()
    return null
  }
  // 可达但失败（5xx 等）：不缓存为 checked，也不冒充网络不可达
  throw new AuthHttpError(res.status, errorOf(body, res.status, '取当前用户失败'))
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
      session.value = { user: null, mode: 'off', checked: true, netError: false, netErrorText: '' }
      return true
    }
    if (res.status === 401) {
      session.value = { user: null, mode: 'on', checked: true, netError: false, netErrorText: '' }
      return false
    }
    const text = await readText(res)
    throw new AuthHttpError(res.status, errorOf(jbody(text), res.status, '探测登录状态失败'))
  } catch (e) {
    if (isAuthHttpError(e)) {
      // 可达但服务端失败：不缓存 checked，交给 requireLogin 做退避重试
      throw e
    }
    // 网络失败：同样归为网络错误，不缓存 checked:true（FE-06：原实现这里写死 checked:true）
    throw isAuthNetworkError(e) ? e : failNetwork(e)
  }
}

export interface RequireLoginOptions {
  /** true=忽略退避冷却立即探测（登录页挂载 / 定时恢复用）；仍受并发探针合并约束。 */
  force?: boolean
}

/**
 * 路由守卫用：要不要放行。
 * - 已有明确结论（checked）→ 直接返回缓存结果，不再请求；
 * - 正在探测 → 复用同一个 Promise；
 * - 上次失败且仍在冷却期 → 直接返回 false（不发请求，避免导航风暴）；
 * - 否则发起探测；网络/5xx 失败只记退避、不写 checked:true，后续导航在冷却结束后自动恢复。
 */
export function requireLogin(opts: RequireLoginOptions = {}): Promise<boolean> {
  if (session.value.checked) {
    return Promise.resolve(session.value.user !== null || session.value.mode === 'off')
  }
  if (probe) return probe
  const now = Date.now()
  if (!opts.force && now < retryAfter) return Promise.resolve(false)
  probe = check()
    .then((ok) => {
      resetBackoff()
      return ok
    })
    .catch((e) => {
      // me() 的明确 401 会直接返回 null，不会走到这里；能到 catch 的是网络不可达 / 非 401 的 HTTP 失败。
      const net = isAuthNetworkError(e)
      const msg = e instanceof Error ? e.message : String(e)
      failures += 1
      retryAfter = Date.now() + cooldownMs()
      session.value = {
        user: null,
        mode: 'on',
        checked: false,
        netError: net,
        netErrorText: net ? msg : '',
      }
      return false
    })
    .finally(() => {
      probe = null
    })
  return probe
}

export async function login(username: string, password: string): Promise<D2xUser> {
  let res: Response
  try {
    res = await raw('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: username.trim(), password }),
    })
  } catch (e) {
    // 登录提交时网络不可达：区分于账号/口令错误（后者是后端 401 的 JSON 文案）
    throw failNetwork(e)
  }
  const text = await readText(res)
  const body = jbody(text)
  if (!res.ok) throw new Error(errorOf(body, res.status, '登录失败'))
  const u = ((body as { user?: D2xUser | null } | null)?.user ?? null) as D2xUser | null
  session.value = {
    user: u ?? { id: 0, username: username.trim(), role: 'admin' },
    mode: 'on',
    checked: true,
    netError: false,
    netErrorText: '',
  }
  resetBackoff()
  probe = Promise.resolve(true)
  return session.value.user as D2xUser
}

export async function logout(): Promise<void> {
  try {
    await raw('/api/auth/logout', { method: 'POST' })
  } catch {
    // 本地起停后后端可能已经不在了；本地会话照样清掉
  }
  session.value = { user: null, mode: 'on', checked: true, netError: false, netErrorText: '' }
  resetBackoff()
  probe = Promise.resolve(false)
}

/** router 在启动时注册：任何 /api/* 返回 401 时，把当前地址记进 ?next= 再跳登录页 */
export function setUnauthorizedHandler(fn: () => void): void {
  redirector = fn
}

/** api.ts 的 req() 在 401 时调用。鉴权关着（mode=off）时不跳，避免把本地裸跑踢进登录页。 */
export function handleUnauthorized(): void {
  if (session.value.mode === 'off') return
  // 401 是明确结论：会话失效 → 清空用户、checked:true 缓存，并保持原有跳登录行为。
  session.value = { user: null, mode: 'on', checked: true, netError: false, netErrorText: '' }
  resetBackoff()
  probe = Promise.resolve(false)
  if (redirector) redirector()
}
