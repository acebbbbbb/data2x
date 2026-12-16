// DRAFT-01 跨标签页协调：Web Locks + IDB 租约 + 心跳 + 轮询 + 广播 + 降级（真实 fake-indexeddb 租约存储，模拟 Web Locks / BroadcastChannel）。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import fakeIndexedDB from 'fake-indexeddb'
import { JOB_DRAFT_DB_NAME, draftKeyFor } from '../jobDraft'
import {
  claimDraftLease,
  readDraftLease,
  releaseDraftLease,
  renewDraftLease,
  type DraftLease,
} from '../jobDraftRepository'
import {
  DraftLockManager,
  draftLockName,
  draftCoordinationLiveCount,
  type DraftLeaseStoreLike,
  type DraftLockSnapshot,
  type WebLocksLike,
} from '../draftCoordination'
import type { DraftChannelLike } from '../draftBroadcast'

const USER = 'user:1'
const DRAFT_KEY = draftKeyFor(USER, 'job:55')
const LOCK = draftLockName(DRAFT_KEY)
const NOW = 1_800_000_000_000
// 默认 TTL 放宽到 1.2s：避免 CI/并发负载下 A start 与 B start 之间超过 220ms 导致租约自然过期（那是合法接管语义）。
// 需要验证过期/续约失败/冻结的用例各自显式传入短 TTL。
const TTL = 1200
const HB = 60
const POLL = 25

async function wipeDb(): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(JOB_DRAFT_DB_NAME)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

let originalFactory: PropertyDescriptor | undefined
beforeAll(() => {
  originalFactory = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDB, configurable: true, writable: true })
})
afterAll(() => {
  if (originalFactory) Object.defineProperty(globalThis, 'indexedDB', originalFactory)
  else Reflect.deleteProperty(globalThis, 'indexedDB')
})
beforeEach(async () => {
  await wipeDb()
})

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function waitFor(fn: () => boolean, timeout = 1500, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (fn()) return
    await sleep(10)
  }
  throw new Error(`timeout: ${label}`)
}

class FakeWebLocks implements WebLocksLike {
  held = new Set<string>()
  throwAll = false
  request(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => unknown): Promise<unknown> {
    if (this.throwAll) return Promise.reject(new Error('Web Locks unavailable'))
    if (this.held.has(name)) {
      return Promise.resolve().then(() => callback(null))
    }
    this.held.add(name)
    let result: unknown
    try {
      result = callback({ name })
    } catch (e) {
      this.held.delete(name)
      return Promise.reject(e)
    }
    return Promise.resolve(result).finally(() => this.held.delete(name))
  }
  simulateCrash(name: string): void {
    this.held.delete(name)
  }
}

interface HubMessage {
  channel: string
  data: unknown
}

class FakeHub {
  channels: Array<{ ch: FakeChannel; name: string }> = []
  messages: HubMessage[] = []
  channel(name: string): DraftChannelLike {
    const ch = new FakeChannel(this, name)
    this.channels.push({ ch, name })
    return ch
  }
  deliver(from: FakeChannel, data: unknown): void {
    this.messages.push({ channel: from.name, data })
    queueMicrotask(() => {
      for (const c of this.channels) {
        if (c.ch !== from && c.name === from.name && !c.ch.closed) c.ch.onmessage?.({ data } as MessageEvent)
      }
    })
  }
  count(type: string): number {
    return this.messages.filter((m) => (m.data as { type?: string })?.type === type).length
  }
}

class FakeChannel implements DraftChannelLike {
  onmessage: ((ev: MessageEvent) => void) | null = null
  closed = false
  constructor(private readonly hub: FakeHub, readonly name: string) {}
  postMessage(data: unknown): void {
    if (this.closed) throw new Error('channel closed')
    this.hub.deliver(this, data)
  }
  close(): void {
    this.closed = true
  }
}

function makeFlakyStore(base: DraftLeaseStoreLike = defaultStore): DraftLeaseStoreLike & {
  failRenew: boolean
  failClaim: boolean
  failRead: boolean
  renewCalls: number
} {
  const state = {
    failRenew: false,
    failClaim: false,
    failRead: false,
    renewCalls: 0,
  }
  const wrapped: DraftLeaseStoreLike & typeof state = {
    ...state,
    async claim(input) {
      if (wrapped.failClaim) throw new Error('lease store unavailable')
      return base.claim(input)
    },
    async renew(input) {
      wrapped.renewCalls++
      if (wrapped.failRenew) throw new Error('renew failed')
      return base.renew(input)
    },
    async release(input) {
      return base.release(input)
    },
    async read(lockKey) {
      if (wrapped.failRead) throw new Error('lease read failed')
      return base.read(lockKey)
    },
  }
  return wrapped
}

const defaultStore: DraftLeaseStoreLike = {
  claim: (input) => claimDraftLease(input),
  renew: (input) => renewDraftLease(input),
  release: (input) => releaseDraftLease(input),
  read: (lockKey) => readDraftLease(lockKey),
}

interface MgrOpts {
  draftKey?: string
  userScope?: string
  tabId: string
  webLocks?: WebLocksLike | null
  store?: DraftLeaseStoreLike
  hub?: FakeHub
  snapshots?: DraftLockSnapshot[]
  ttlMs?: number
  heartbeatMs?: number
  pollMs?: number
}

function mgr(o: MgrOpts): DraftLockManager {
  return new DraftLockManager({
    draftKey: o.draftKey ?? DRAFT_KEY,
    userScope: o.userScope ?? USER,
    tabId: o.tabId,
    webLocks: o.webLocks === undefined ? new FakeWebLocks() : o.webLocks,
    leaseStore: o.store,
    ttlMs: o.ttlMs ?? TTL,
    heartbeatMs: o.heartbeatMs ?? HB,
    pollMs: o.pollMs ?? POLL,
    enableBroadcast: !!o.hub,
    channelFactory: o.hub ? (name) => o.hub!.channel(name) : undefined,
    onSnapshot: o.snapshots ? (s) => o.snapshots!.push(s) : undefined,
  })
}

describe('DraftLockManager：取得 / 竞争 / 释放 / 接管', () => {
  it('A 取得写入权（held）；B 竞争 blocked（active-other），不覆盖 A 租约；B 不写草稿', async () => {
    const web = new FakeWebLocks()
    const a = mgr({ tabId: 'tab-a', webLocks: web })
    const b = mgr({ tabId: 'tab-b', webLocks: web })
    await a.start()
    expect(a.snapshot().state).toBe('held')
    expect(a.snapshot().mode).toBe('weblocks+lease')
    expect(a.isWriter()).toBe(true)
    expect(web.held.has(LOCK)).toBe(true)
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    expect(b.snapshot().reason).toBe('active-other')
    expect(b.snapshot().holderTabId).toBe('tab-a')
    expect(b.isWriter()).toBe(false)
    expect(b.writeGuard()).toBeNull()
    const lease = await defaultStore.read(LOCK)
    expect(lease?.ownerTabId).toBe('tab-a')
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })

  it('并发 start 竞争：恰好一个 held，另一个 blocked', async () => {
    const web = new FakeWebLocks()
    const a = mgr({ tabId: 'tab-a', webLocks: web })
    const b = mgr({ tabId: 'tab-b', webLocks: web })
    await Promise.all([a.start(), b.start()])
    const states = [a.snapshot().state, b.snapshot().state].sort()
    expect(states).toEqual(['blocked', 'held'])
    const lease = await defaultStore.read(LOCK)
    expect(['tab-a', 'tab-b']).toContain(lease?.ownerTabId)
    expect(web.held.size).toBe(1)
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })

  it('A 正常 release（幂等，租约删除）→ B 轮询进入 takeover，接管后 held', async () => {
    const web = new FakeWebLocks()
    const a = mgr({ tabId: 'tab-a', webLocks: web })
    const b = mgr({ tabId: 'tab-b', webLocks: web })
    await a.start()
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    await a.release('closed', { broadcast: false })
    expect(await defaultStore.read(LOCK)).toBeNull()
    await a.release('closed', { broadcast: false }) // 幂等
    await waitFor(() => b.snapshot().state === 'takeover', 1200, 'B takeover after release')
    const res = await b.takeover({ force: false })
    expect(res.ok).toBe(true)
    expect(b.snapshot().state).toBe('held')
    expect((await defaultStore.read(LOCK))?.ownerTabId).toBe('tab-b')
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })

  it('显式 force 接管：B 覆盖活跃租约成为 held；A 心跳发现 owner/fence 变化自动退出为 blocked', async () => {
    const web = new FakeWebLocks()
    const a = mgr({ tabId: 'tab-a', webLocks: web })
    const b = mgr({ tabId: 'tab-b', webLocks: web })
    await a.start()
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    const res = await b.takeover({ force: true })
    expect(res.ok).toBe(true)
    expect(b.snapshot().state).toBe('held')
    await waitFor(() => a.snapshot().state === 'blocked', 1200, 'A steps down after force takeover')
    expect(a.isWriter()).toBe(false)
    const lease = await defaultStore.read(LOCK)
    expect(lease?.ownerTabId).toBe('tab-b')
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })

  it('租约过期 / 页面冻结（Web Lock 仍被占）→ B 轮询进入 takeover 并可接管', async () => {
    const web = new FakeWebLocks()
    // 模拟冻结的 A：持有 Web Lock 且写了租约（TTL 短），但不再续约
    web.held.add(LOCK)
    const ghost: DraftLease = {
      lockKey: LOCK,
      draftKey: DRAFT_KEY,
      ownerTabId: 'ghost-a',
      fence: 'fence-ghost',
      acquiredAt: NOW,
      renewedAt: NOW,
      expiresAt: Date.now() + 110,
      webLockHeld: true,
      userScope: USER,
    }
    await claimDraftLease({
      lockKey: LOCK,
      draftKey: DRAFT_KEY,
      ownerTabId: ghost.ownerTabId,
      fence: ghost.fence,
      ttlMs: 110,
      now: Date.now(),
      webLockHeld: true,
      webLockFree: false,
      userScope: USER,
    })
    const b = mgr({ tabId: 'tab-b', webLocks: web })
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    expect(web.held.has(LOCK)).toBe(true)
    await waitFor(() => b.snapshot().state === 'takeover', 1500, 'B takeover after lease expiry')
    expect(b.snapshot().reason).toBe('lease-expired')
    const res = await b.takeover({ force: false })
    expect(res.ok).toBe(true)
    expect(b.snapshot().state).toBe('held')
    expect(b.snapshot().mode).toBe('lease-only') // 原冻结尾页仍持 Web Lock，B 通过租约成为写入者
    const lease = await defaultStore.read(LOCK)
    expect(lease?.ownerTabId).toBe('tab-b')
    await b.dispose({ broadcast: false })
  })

  it('持锁页面崩溃（Web Lock 自动释放，租约未过期）→ B 轮询进入 takeover 且接管成功', async () => {
    const web = new FakeWebLocks()
    const a = mgr({ tabId: 'tab-a', webLocks: web })
    await a.start()
    const b = mgr({ tabId: 'tab-b', webLocks: web })
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    // 模拟 A 崩溃：Web Lock 被浏览器释放；租约记录仍在有效期内
    web.simulateCrash(LOCK)
    await waitFor(() => b.snapshot().state === 'takeover', 1200, 'B takeover after crash')
    const res = await b.takeover({ force: false })
    expect(res.ok).toBe(true)
    expect(b.snapshot().state).toBe('held')
    expect((await defaultStore.read(LOCK))?.ownerTabId).toBe('tab-b')
    await b.dispose({ broadcast: false })
  })
})

describe('DraftLockManager：续约失败 / 降级 / 异常', () => {
  it('单次续约失败但未到期：保持 held，记录 renewFailures；随后续约恢复清零', async () => {
    const web = new FakeWebLocks()
    const store = makeFlakyStore()
    const snapshots: DraftLockSnapshot[] = []
    const a = mgr({ tabId: 'tab-a', webLocks: web, store, snapshots, ttlMs: 600, heartbeatMs: 60 })
    await a.start()
    store.failRenew = true
    await waitFor(() => a.snapshot().renewFailures >= 1, 800, 'renew failure observed')
    expect(a.snapshot().state).toBe('held')
    expect(a.isWriter()).toBe(true)
    expect(snapshots.some((s) => s.renewFailures >= 1)).toBe(true)
    store.failRenew = false
    await waitFor(() => a.snapshot().renewFailures === 0, 1200, 'renew recovered')
    expect(a.snapshot().state).toBe('held')
    await a.dispose({ broadcast: false })
  })

  it('续约持续失败到租约到期 → 自动退出写入权（takeover），释放 Web Lock；之后可重新接管', async () => {
    const web = new FakeWebLocks()
    const store = makeFlakyStore()
    const a = mgr({ tabId: 'tab-a', webLocks: web, store, ttlMs: 120, heartbeatMs: 40 })
    await a.start()
    store.failRenew = true
    await waitFor(() => a.snapshot().state === 'takeover', 1500, 'A loses ownership after renew failures')
    expect(a.isWriter()).toBe(false)
    expect(web.held.has(LOCK)).toBe(false)
    expect(a.diagnostics().heartbeatActive).toBe(false)
    store.failRenew = false
    const res = await a.takeover({ force: false })
    expect(res.ok).toBe(true)
    expect(a.snapshot().state).toBe('held')
    await a.dispose({ broadcast: false })
  })

  it('Web Locks 不可用 → lease-only 降级仍互斥：A held / B blocked；A 释放后 B takeover', async () => {
    const store = makeFlakyStore()
    const a = mgr({ tabId: 'tab-a', webLocks: null, store })
    const b = mgr({ tabId: 'tab-b', webLocks: null, store })
    await a.start()
    expect(a.snapshot().state).toBe('held')
    expect(a.snapshot().mode).toBe('lease-only')
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    expect(b.snapshot().mode).toBe('lease-only')
    await a.release('closed', { broadcast: false })
    await waitFor(() => b.snapshot().state === 'takeover', 1200, 'B takeover in lease-only')
    expect((await b.takeover({ force: false })).ok).toBe(true)
    expect(b.snapshot().state).toBe('held')
    expect(b.snapshot().mode).toBe('lease-only')
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })

  it('Web Locks.request 全部抛错 → 自动降级 lease-only', async () => {
    const web = new FakeWebLocks()
    web.throwAll = true
    const a = mgr({ tabId: 'tab-a', webLocks: web })
    await a.start()
    expect(a.snapshot().state).toBe('held')
    expect(a.snapshot().mode).toBe('lease-only')
    expect(a.snapshot().webLocksSupported).toBe(false)
    await a.dispose({ broadcast: false })
  })

  it('Web Locks 可用但租约存储不可用 → weblocks-only 降级仍互斥；释放后 B takeover', async () => {
    const web = new FakeWebLocks()
    const store = makeFlakyStore()
    store.failClaim = true
    store.failRead = true
    const a = mgr({ tabId: 'tab-a', webLocks: web, store })
    const b = mgr({ tabId: 'tab-b', webLocks: web, store })
    await a.start()
    expect(a.snapshot().state).toBe('held')
    expect(a.snapshot().mode).toBe('weblocks-only')
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    expect(b.snapshot().reason).toBe('storage-unavailable')
    await a.release('closed', { broadcast: false })
    expect(web.held.has(LOCK)).toBe(false)
    await waitFor(() => b.snapshot().state === 'takeover', 1500, 'B takeover after A release (weblocks-only)')
    await b.dispose({ broadcast: false })
  })

  it('Web Locks 与租约存储都不可用 → uncoordinated（不可写、不崩溃）', async () => {
    const store = makeFlakyStore()
    store.failClaim = true
    store.failRead = true
    const a = mgr({ tabId: 'tab-a', webLocks: null, store })
    await a.start()
    expect(a.snapshot().state).toBe('uncoordinated')
    expect(a.snapshot().mode).toBe('none')
    expect(a.isWriter()).toBe(false)
    expect(a.writeGuard()).toBeNull()
    await expect(a.takeover({ force: true })).resolves.toMatchObject({ ok: false })
    expect(a.snapshot().state).toBe('uncoordinated')
    await a.dispose({ broadcast: false })
  })
})

describe('DraftLockManager：BroadcastChannel 事件与清理', () => {
  it('A saved 广播（仅元数据）→ B 进入 stale，不再写；B 的 stale 需刷新后才能接管', async () => {
    const web = new FakeWebLocks()
    const hub = new FakeHub()
    const a = mgr({ tabId: 'tab-a', webLocks: web, hub })
    const b = mgr({ tabId: 'tab-b', webLocks: web, hub })
    await a.start()
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    await a.notifySaved(7)
    await waitFor(() => b.snapshot().state === 'stale', 800, 'B stale after saved broadcast')
    expect(b.isWriter()).toBe(false)
    expect(b.snapshot().reason).toBe('external-saved')
    expect(await defaultStore.read(LOCK)).toBeNull()
    const saved = hub.messages.find((m) => (m.data as { type?: string }).type === 'saved')
    expect(saved).toBeTruthy()
    expect(Object.keys(saved!.data as object).sort()).toEqual(['at', 'draftKey', 'revision', 'tabId', 'type'])
    expect((saved!.data as { revision?: number }).revision).toBe(7)
    const denied = await b.takeover({ force: false })
    expect(denied.ok).toBe(false)
    expect(denied.reason).toBe('stale-refresh-required')
    await b.resumeAfterRefresh()
    await waitFor(() => b.snapshot().state === 'takeover', 800, 'B takeover after refresh')
    expect((await b.takeover({ force: false })).ok).toBe(true)
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })

  it('B force 接管广播 takeover → A 立即降级 blocked（不等心跳）', async () => {
    const web = new FakeWebLocks()
    const hub = new FakeHub()
    const a = mgr({ tabId: 'tab-a', webLocks: web, hub })
    const b = mgr({ tabId: 'tab-b', webLocks: web, hub })
    await a.start()
    await b.start()
    expect(b.snapshot().state).toBe('blocked')
    const res = await b.takeover({ force: true })
    expect(res.ok).toBe(true)
    await waitFor(() => a.snapshot().state === 'blocked' && !a.isWriter(), 800, 'A yields on takeover broadcast')
    expect(a.isWriter()).toBe(false)
    expect(web.held.has(LOCK)).toBe(false)
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })

  it('release 广播只发一次（重复 release 幂等）；dispose 清除 timers / 关闭频道 / live 计数归零', async () => {
    const web = new FakeWebLocks()
    const hub = new FakeHub()
    const before = draftCoordinationLiveCount()
    const a = mgr({ tabId: 'tab-a', webLocks: web, hub })
    await a.start()
    expect(draftCoordinationLiveCount()).toBe(before + 1)
    expect(a.diagnostics().heartbeatActive).toBe(true)
    expect(a.diagnostics().channelOpen).toBe(true)
    await a.release('closed', { broadcast: true })
    await a.release('closed', { broadcast: true })
    await sleep(30)
    expect(hub.messages.filter((m) => (m.data as { type?: string }).type === 'released')).toHaveLength(1)
    expect(a.diagnostics().heartbeatActive).toBe(false)
    expect(await defaultStore.read(LOCK)).toBeNull()
    await a.dispose({ broadcast: true })
    await a.dispose({ broadcast: true })
    expect(draftCoordinationLiveCount()).toBe(before)
    expect(a.diagnostics().channelOpen).toBe(false)
    expect(a.diagnostics().heartbeatActive).toBe(false)
    const channel = hub.channels[0].ch as FakeChannel
    expect(channel.closed).toBe(true)
  })

  it('不同用户 / 任务的锁名不同：A 与 B 各自持有，互不阻塞（userScope + draftKey 隔离）', async () => {
    const web = new FakeWebLocks()
    const a = mgr({ tabId: 'tab-a', webLocks: web, draftKey: draftKeyFor('user:1', 'job:55'), userScope: 'user:1' })
    const b = mgr({ tabId: 'tab-b', webLocks: web, draftKey: draftKeyFor('user:2', 'job:55'), userScope: 'user:2' })
    await a.start()
    await b.start()
    expect(a.snapshot().state).toBe('held')
    expect(b.snapshot().state).toBe('held')
    expect(a.lockName).not.toBe(b.lockName)
    expect(a.lockName).toContain(encodeURIComponent('user:1'))
    await a.dispose({ broadcast: false })
    await b.dispose({ broadcast: false })
  })
})
