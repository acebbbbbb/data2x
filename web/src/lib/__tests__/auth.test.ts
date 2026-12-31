// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AUTH_RETRY_BASE_MS,
  AuthHttpError,
  AuthNetworkError,
  authRetryState,
  handleUnauthorized,
  isAuthNetworkError,
  login,
  logout,
  me,
  requireLogin,
  resetAuthState,
  session,
  setUnauthorizedHandler,
} from '../auth'

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function networkDown(): never {
  throw new TypeError('Failed to fetch')
}

let calls: { url: string; method: string }[] = []
let handler: FetchHandler

const meCalls = (): number => calls.filter((c) => c.url === '/api/auth/me').length
const overviewCalls = (): number => calls.filter((c) => c.url === '/api/overview').length

beforeEach(() => {
  resetAuthState()
  calls = []
  handler = () => json({})
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input)
      calls.push({ url, method: init?.method ?? 'GET' })
      return handler(url, init)
    }),
  )
  vi.useRealTimers()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  resetAuthState()
})

describe('FE-06 me() 网络错误不写 checked:true', () => {
  it('fetch reject → AuthNetworkError，session 保持未确认 + netError，不缓存 checked:true', async () => {
    handler = networkDown
    const err = await me().catch((e) => e)
    expect(err).toBeInstanceOf(AuthNetworkError)
    expect(isAuthNetworkError(err)).toBe(true)
    expect(session.value.checked).toBe(false)
    expect(session.value.netError).toBe(true)
    expect(session.value.user).toBeNull()
    expect(session.value.netErrorText).toMatch(/连不上后端/)
  })

  it('me() 首次 reject 后第二次 resolve 有效用户 → requireLogin 恢复登录态', async () => {
    let online = false
    handler = (url) => {
      if (!online) return networkDown()
      if (url === '/api/auth/me') {
        return json({ user: { id: 7, username: 'alice', role: 'editor' }, auth: true })
      }
      return json({})
    }
    expect(await requireLogin()).toBe(false)
    expect(session.value.checked).toBe(false)
    expect(session.value.netError).toBe(true)
    expect(meCalls()).toBe(1)

    online = true
    expect(await requireLogin()).toBe(true)
    expect(session.value.user).toMatchObject({ id: 7, username: 'alice', role: 'editor' })
    expect(session.value.checked).toBe(true)
    expect(session.value.netError).toBe(false)
    expect(meCalls()).toBe(2)
    expect(authRetryState().failures).toBe(0)
  })

  it('me() 首次 reject 后直接再调 me() 成功也恢复（不依赖 requireLogin）', async () => {
    let n = 0
    handler = () => {
      n += 1
      if (n === 1) return networkDown()
      return json({ user: { id: 8, username: 'bob', role: 'viewer' }, auth: true })
    }
    await expect(me()).rejects.toBeInstanceOf(AuthNetworkError)
    expect(session.value.checked).toBe(false)
    const u = await me()
    expect(u).toMatchObject({ id: 8, username: 'bob', role: 'viewer' })
    expect(session.value.checked).toBe(true)
  })

  it('check() 中 /api/overview 网络失败同样归为网络错误，不缓存 checked:true；恢复后 AUTH=off 可放行', async () => {
    let overviewOnline = false
    handler = (url) => {
      if (url === '/api/auth/me') return json({ error: '未登录' }, 401)
      if (url === '/api/overview') {
        if (!overviewOnline) return networkDown()
        return json({ connections: 0, jobs: 0 })
      }
      return json({})
    }
    expect(await requireLogin()).toBe(false)
    expect(session.value.checked).toBe(false)
    expect(session.value.netError).toBe(true)
    expect(session.value.mode).toBe('on')

    overviewOnline = true
    expect(await requireLogin()).toBe(true)
    expect(session.value.mode).toBe('off')
    expect(session.value.checked).toBe(true)
    expect(session.value.netError).toBe(false)
    expect(overviewCalls()).toBe(2)
  })
})

describe('明确 401 与网络不可达区分', () => {
  it('me 401 + overview 401 → checked:true、netError:false；再次 requireLogin 不再发请求', async () => {
    handler = () => json({ error: '未登录' }, 401)
    expect(await requireLogin()).toBe(false)
    expect(session.value.checked).toBe(true)
    expect(session.value.netError).toBe(false)
    expect(session.value.user).toBeNull()
    expect(session.value.mode).toBe('on')
    expect(meCalls()).toBe(1)
    expect(overviewCalls()).toBe(1)

    const before = calls.length
    // 明确 401 已缓存：后续导航直接拒绝，不打请求（不会被当作网络错误反复探测）
    expect(await requireLogin()).toBe(false)
    expect(await requireLogin()).toBe(false)
    expect(calls.length).toBe(before)
    expect(authRetryState().failures).toBe(0)
  })

  it('handleUnauthorized 保持 401 行为：清空用户 + 触发跳登录；AUTH=off 时忽略', () => {
    const redirector = vi.fn()
    setUnauthorizedHandler(redirector)
    session.value = {
      user: { id: 1, username: 'admin', role: 'admin' },
      mode: 'on',
      checked: true,
      netError: false,
    }
    handleUnauthorized()
    expect(session.value.user).toBeNull()
    expect(session.value.checked).toBe(true)
    expect(session.value.netError).toBe(false)
    expect(redirector).toHaveBeenCalledTimes(1)

    // 鉴权关闭（本地裸跑）不踢登录页
    session.value = { user: null, mode: 'off', checked: true, netError: false }
    handleUnauthorized()
    expect(redirector).toHaveBeenCalledTimes(1)
    expect(session.value.mode).toBe('off')
  })

  it('login() 网络失败抛 AuthNetworkError；401 账号口令错误是普通错误且不标记 netError', async () => {
    handler = networkDown
    const netErr = await login('alice', 'secret').catch((e) => e)
    expect(netErr).toBeInstanceOf(AuthNetworkError)
    expect(isAuthNetworkError(netErr)).toBe(true)
    expect(session.value.netError).toBe(true)
    expect(session.value.checked).toBe(false)

    handler = () => json({ error: '账号或口令不正确' }, 401)
    const badErr = await login('alice', 'wrong').catch((e) => e)
    expect(badErr).toBeInstanceOf(Error)
    expect(badErr).not.toBeInstanceOf(AuthNetworkError)
    expect(isAuthNetworkError(badErr)).toBe(false)
    expect(badErr.message).toBe('账号或口令不正确')
  })

  it('login() 成功写入会话并清空退避；logout() 清空用户', async () => {
    handler = (url) => {
      if (url === '/api/auth/login') {
        return json({ user: { id: 3, username: 'carol', role: 'admin' }, token: 't' })
      }
      return json({ ok: true })
    }
    const u = await login(' carol ', 'pw')
    expect(u).toMatchObject({ id: 3, username: 'carol', role: 'admin' })
    expect(session.value.checked).toBe(true)
    expect(session.value.netError).toBe(false)
    expect(authRetryState().failures).toBe(0)
    await logout()
    expect(session.value.user).toBeNull()
    expect(session.value.checked).toBe(true)
  })
})

describe('连续失败退避：有限重试、不产生请求风暴', () => {
  it('无时间推进时连续导航只触发首次 + 2 次即时重试，之后冷却期内不发请求', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'))
    handler = networkDown

    for (let i = 0; i < 15; i++) expect(await requireLogin()).toBe(false)
    expect(meCalls()).toBe(3)
    expect(authRetryState().cooling).toBe(true)
    expect(authRetryState().failures).toBe(3)
  })

  it('冷却结束后按 1s→2s 指数退避重试；恢复在线后一次导航即可恢复会话', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'))
    let online = false
    handler = (url) => {
      if (!online) return networkDown()
      if (url === '/api/auth/me') {
        return json({ user: { id: 9, username: 'dave', role: 'viewer' }, auth: true })
      }
      return json({})
    }

    // 前 3 次（首次 + 2 次即时重试）失败 → 进入 1s 冷却
    for (let i = 0; i < 3; i++) expect(await requireLogin()).toBe(false)
    expect(meCalls()).toBe(3)
    expect(authRetryState().failures).toBe(3)

    vi.advanceTimersByTime(AUTH_RETRY_BASE_MS - 1)
    expect(await requireLogin()).toBe(false)
    expect(meCalls()).toBe(3) // 冷却期内不发请求

    vi.advanceTimersByTime(1)
    expect(await requireLogin()).toBe(false) // 第 4 次失败 → 冷却 2s
    expect(meCalls()).toBe(4)
    expect(authRetryState().failures).toBe(4)

    vi.advanceTimersByTime(AUTH_RETRY_BASE_MS)
    expect(await requireLogin()).toBe(false) // 2s 未满，不发请求
    expect(meCalls()).toBe(4)

    vi.advanceTimersByTime(AUTH_RETRY_BASE_MS)
    expect(await requireLogin()).toBe(false) // 第 5 次失败 → 冷却 4s
    expect(meCalls()).toBe(5)
    expect(authRetryState().failures).toBe(5)

    // 后端恢复：冷却结束后任一导航即可恢复会话，无需整页刷新
    online = true
    vi.advanceTimersByTime(AUTH_RETRY_BASE_MS * 4)
    expect(await requireLogin()).toBe(true)
    expect(session.value.user).toMatchObject({ id: 9, username: 'dave', role: 'viewer' })
    expect(session.value.checked).toBe(true)
    expect(session.value.netError).toBe(false)
    expect(meCalls()).toBe(6)
    expect(authRetryState().failures).toBe(0)
  })

  it('并发导航共享同一个探测 Promise（只打一次 me）', async () => {
    let release!: (r: Response) => void
    handler = () =>
      new Promise<Response>((resolve) => {
        release = resolve
      })
    const p1 = requireLogin()
    const p2 = requireLogin()
    const p3 = requireLogin()
    await Promise.resolve()
    expect(meCalls()).toBe(1)
    release(json({ user: { id: 5, username: 'eve', role: 'editor' }, auth: true }))
    expect(await Promise.all([p1, p2, p3])).toEqual([true, true, true])
    expect(meCalls()).toBe(1)
  })

  it('500/503 服务端错误不写 checked:true、不冒充网络错误；退避后可恢复', async () => {
    let healthy = false
    handler = (url) => {
      if (!healthy) return json({ error: 'boom' }, 503)
      if (url === '/api/auth/me') {
        return json({ user: { id: 6, username: 'frank', role: 'admin' }, auth: true })
      }
      return json({})
    }
    expect(await requireLogin()).toBe(false)
    expect(session.value.checked).toBe(false)
    expect(session.value.netError).toBe(false)
    expect(meCalls()).toBe(1)
    expect(overviewCalls()).toBe(0)

    healthy = true
    expect(await requireLogin()).toBe(true) // 第 2 次失败前仍属即时重试窗口
    expect(session.value.user).toMatchObject({ id: 6, username: 'frank', role: 'admin' })
  })

  it('resetAuthState() 清空失败缓存与退避，允许重新探测', async () => {
    handler = networkDown
    expect(await requireLogin()).toBe(false)
    expect(await requireLogin()).toBe(false)
    expect(await requireLogin()).toBe(false)
    expect(meCalls()).toBe(3)
    expect(authRetryState().cooling).toBe(true)

    resetAuthState()
    expect(session.value).toEqual({
      user: null,
      mode: 'unknown',
      checked: false,
      netError: false,
      netErrorText: '',
    })
    expect(authRetryState()).toEqual({ failures: 0, retryAfter: 0, cooling: false })

    handler = () => json({ user: { id: 2, username: 'grace', role: 'editor' }, auth: true })
    expect(await requireLogin()).toBe(true)
    expect(session.value.user?.username).toBe('grace')
    expect(meCalls()).toBe(4)
  })

  it('AuthHttpError 保留 status 供上层区分 403/5xx', () => {
    const e = new AuthHttpError(503, '服务端出错（HTTP 503）')
    expect(e.status).toBe(503)
    expect(e.kind).toBe('http')
  })
})
