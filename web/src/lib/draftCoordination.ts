// 同一任务跨标签页草稿编辑协调（DRAFT-01）。
//
// 两层层协调：
// 1) navigator.locks（Web Locks）：同源跨标签页互斥；标签页崩溃 / 强杀 / 关闭时浏览器自动释放。
// 2) IndexedDB 租约（ownerTabId + 随机 fence + TTL + 心跳续约）：处理「Web Lock 仍被休眠/僵死页面持有」或
//    浏览器不支持 Web Locks 的情况；取得 / 续约 / 释放都是单个 readwrite 事务内原子校验（见 jobDraftRepository）。
//
// 状态：held（本页写入权）/ blocked（其他标签页活跃编辑）/ takeover（可接管：原编辑页已退出、租约过期或持锁崩溃）/
//       stale（其他标签页已保存，需刷新服务端或关闭）/ uncoordinated（Web Locks 与本地存储都不可用，禁止编辑）。
// 广播只发非敏感元数据（draftBroadcast.ts）；BroadcastChannel 不可用时靠轮询探测降级。
import {
  claimDraftLease,
  readDraftLease,
  releaseDraftLease,
  renewDraftLease,
  type DraftLease,
  type DraftLeaseClaimInput,
  type DraftLeaseClaimResult,
  type DraftLeaseRenewInput,
  type DraftLeaseRenewResult,
  type DraftWriteLeaseGuard,
} from './jobDraftRepository'
import {
  DraftEventChannel,
  buildDraftBroadcastEvent,
  draftChannelName,
  sanitizeDraftBroadcastEvent,
  type DraftBroadcastEvent,
  type DraftBroadcastType,
  type DraftChannelLike,
} from './draftBroadcast'

export type DraftLockState = 'held' | 'blocked' | 'takeover' | 'stale' | 'uncoordinated'
export type DraftLockMode = 'weblocks+lease' | 'lease-only' | 'weblocks-only' | 'none'

export interface DraftLockSnapshot {
  state: DraftLockState
  mode: DraftLockMode
  reason: string
  webLocksSupported: boolean
  holderTabId: string | null
  leaseExpiresAt: number | null
  renewFailures: number
  lastError: string
}

export interface DraftLockOptions {
  draftKey: string
  userScope: string
  tabId?: string
  ttlMs?: number
  heartbeatMs?: number
  pollMs?: number
  webLockTimeoutMs?: number
  /** undefined = 自动探测 navigator.locks；null = 强制视为不支持（测试 / 降级）。 */
  webLocks?: WebLocksLike | null
  /** 可注入租约存储（单测）；默认走 IndexedDB 原子事务。 */
  leaseStore?: DraftLeaseStoreLike
  channelFactory?: (name: string) => DraftChannelLike | null
  /** false = 不创建 BroadcastChannel（单测）。 */
  enableBroadcast?: boolean
  now?: () => number
  onSnapshot?: (snapshot: DraftLockSnapshot) => void
}

export interface WebLocksLike {
  request(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: unknown) => unknown,
  ): Promise<unknown>
}

export interface DraftLeaseStoreLike {
  claim(input: DraftLeaseClaimInput): Promise<DraftLeaseClaimResult>
  renew(input: DraftLeaseRenewInput): Promise<DraftLeaseRenewResult>
  release(input: { lockKey: string; ownerTabId: string; fence: string }): Promise<{ released: boolean }>
  read(lockKey: string): Promise<DraftLease | null>
}

export const DEFAULT_DRAFT_LEASE_TTL_MS = 6000
export const DEFAULT_DRAFT_LOCK_POLL_MS = 500
export const DRAFT_LEASE_TTL_WINDOW_KEY = '__D2X_DRAFT_LEASE_TTL_MS__'
export const DRAFT_LEASE_HEARTBEAT_WINDOW_KEY = '__D2X_DRAFT_HEARTBEAT_MS__'
export const DRAFT_LOCK_POLL_WINDOW_KEY = '__D2X_DRAFT_LOCK_POLL_MS__'

const defaultLeaseStore: DraftLeaseStoreLike = {
  claim: (input) => claimDraftLease(input),
  renew: (input) => renewDraftLease(input),
  release: (input) => releaseDraftLease(input),
  read: (lockKey) => readDraftLease(lockKey),
}

/** 稳定的跨标签页锁名：包含 userScope + draftKey（draftKey 本身已含 userScope）。 */
export function draftLockName(draftKey: string): string {
  return `d2x.jobdraft.lock::${draftKey}`
}

export function draftRandomId(prefix = 'tab'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  } catch {
    /* ignore */
  }
  let rand = ''
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint8Array(16)
      crypto.getRandomValues(buf)
      rand = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
    }
  } catch {
    /* ignore */
  }
  if (!rand) rand = `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
  return `${prefix}-${rand}`
}

function errText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message.slice(0, 200)
  try {
    return String(e).slice(0, 200)
  } catch {
    return 'unknown error'
  }
}

function winNumber(key: string): number | null {
  try {
    if (typeof window === 'undefined') return null
    const v = (window as unknown as Record<string, unknown>)[key]
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : null
  } catch {
    return null
  }
}

function detectWebLocks(): WebLocksLike | null {
  try {
    if (typeof navigator === 'undefined') return null
    const locks = (navigator as unknown as { locks?: WebLocksLike }).locks
    if (locks && typeof locks.request === 'function') return locks
  } catch {
    /* ignore */
  }
  return null
}

let liveCoordinators = 0
export function draftCoordinationLiveCount(): number {
  return liveCoordinators
}
function syncLiveGlobal(): void {
  try {
    if (typeof window !== 'undefined') {
      ;(window as unknown as Record<string, unknown>).__D2X_DRAFT_LIVE__ = liveCoordinators
    }
  } catch {
    /* ignore */
  }
}

type ReleaseReason = 'closed' | 'saved' | 'unmount'

export class DraftLockManager {
  readonly tabId: string
  readonly draftKey: string
  readonly userScope: string
  readonly lockName: string
  readonly ttlMs: number
  readonly heartbeatMs: number
  readonly pollMs: number
  readonly webLockTimeoutMs: number

  private readonly now: () => number
  private readonly store: DraftLeaseStoreLike
  private readonly webLocks: WebLocksLike | null
  private readonly channel: DraftEventChannel | null
  private readonly onSnapshot?: (snapshot: DraftLockSnapshot) => void

  private state: DraftLockState = 'blocked'
  private mode: DraftLockMode = 'none'
  private reason = 'initializing'
  private webLocksSupported: boolean
  private holderTabId: string | null = null
  private lastError = ''
  private renewFailures = 0
  private ownership: { fence: string } | null = null
  private leaseExpiresAt: number | null = null
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private holdRelease: (() => void) | null = null
  private disposed = false
  private releaseBroadcasted = false
  private lastRevision = 0
  private pollBusy = false

  constructor(opts: DraftLockOptions) {
    this.draftKey = opts.draftKey
    this.userScope = opts.userScope
    this.lockName = draftLockName(opts.draftKey)
    this.tabId = opts.tabId && opts.tabId.trim() ? opts.tabId.trim().slice(0, 128) : draftRandomId('tab')
    this.now = opts.now ?? (() => Date.now())
    this.store = opts.leaseStore ?? defaultLeaseStore
    this.webLocks = opts.webLocks !== undefined ? opts.webLocks : detectWebLocks()
    this.webLocksSupported = this.webLocks !== null
    this.ttlMs = opts.ttlMs ?? winNumber(DRAFT_LEASE_TTL_WINDOW_KEY) ?? DEFAULT_DRAFT_LEASE_TTL_MS
    const rawHeartbeat = opts.heartbeatMs ?? winNumber(DRAFT_LEASE_HEARTBEAT_WINDOW_KEY) ?? Math.floor(this.ttlMs / 3)
    this.heartbeatMs = Math.max(40, Math.min(rawHeartbeat, Math.max(40, this.ttlMs - 40)))
    this.pollMs = opts.pollMs ?? winNumber(DRAFT_LOCK_POLL_WINDOW_KEY) ?? DEFAULT_DRAFT_LOCK_POLL_MS
    this.webLockTimeoutMs = opts.webLockTimeoutMs ?? 1200
    this.onSnapshot = opts.onSnapshot
    this.channel =
      opts.enableBroadcast === false
        ? null
        : new DraftEventChannel(opts.userScope, (ev) => this.handleBroadcast(ev), opts.channelFactory)
    liveCoordinators++
    syncLiveGlobal()
  }

  isWriter(): boolean {
    return this.state === 'held' && !this.disposed
  }

  snapshot(): DraftLockSnapshot {
    return {
      state: this.state,
      mode: this.mode,
      reason: this.reason,
      webLocksSupported: this.webLocksSupported,
      holderTabId: this.holderTabId,
      leaseExpiresAt: this.leaseExpiresAt,
      renewFailures: this.renewFailures,
      lastError: this.lastError,
    }
  }

  /** 写入时携带的租约 guard；weblocks-only 模式没有租约时返回 null（仅 CAS revision）。 */
  writeGuard(): DraftWriteLeaseGuard | null {
    if (this.state !== 'held' || !this.ownership) return null
    return { lockKey: this.lockName, ownerTabId: this.tabId, fence: this.ownership.fence }
  }

  setRevision(revision: number): void {
    if (Number.isFinite(revision) && revision > 0) this.lastRevision = Math.trunc(revision)
  }

  diagnostics(): {
    tabId: string
    state: DraftLockState
    heartbeatActive: boolean
    pollActive: boolean
    channelOpen: boolean
    ownsLease: boolean
    holdsWebLock: boolean
  } {
    return {
      tabId: this.tabId,
      state: this.state,
      heartbeatActive: this.heartbeatTimer !== null,
      pollActive: this.pollTimer !== null,
      channelOpen: this.channel?.isOpen === true,
      ownsLease: this.ownership !== null,
      holdsWebLock: this.holdRelease !== null,
    }
  }

  private emit(): void {
    const snap = this.snapshot()
    try {
      this.onSnapshot?.(snap)
    } catch {
      /* listener errors must never break coordination */
    }
  }

  private setState(state: DraftLockState, reason: string, holderTabId: string | null = null): void {
    this.state = state
    this.reason = reason
    this.holderTabId = holderTabId
    this.diagPush(state, reason)
    this.emit()
  }

  private diagPush(state: string, reason: string): void {
    try {
      if (typeof window !== 'undefined') {
        const w = window as unknown as { __D2X_DRAFT_EVENTS__?: Array<{ at: number; tabId: string; state: string; reason: string }> }
        if (!Array.isArray(w.__D2X_DRAFT_EVENTS__)) w.__D2X_DRAFT_EVENTS__ = []
        if (w.__D2X_DRAFT_EVENTS__.length < 240) {
          w.__D2X_DRAFT_EVENTS__.push({ at: this.now(), tabId: this.tabId, state, reason })
        }
      }
    } catch {
      /* diagnostics only */
    }
  }

  private post(type: DraftBroadcastType, reason?: string): void {
    if (!this.channel) return
    try {
      this.channel.post(
        buildDraftBroadcastEvent({
          type,
          draftKey: this.draftKey,
          tabId: this.tabId,
          revision: this.lastRevision,
          now: this.now(),
          reason,
        }),
      )
    } catch {
      /* broadcast failures are non-fatal */
    }
  }

  // ── Web Locks ────────────────────────────────────────────────────────────────
  private async tryAcquireWebLock(): Promise<{ supported: boolean; held: boolean }> {
    const locks = this.webLocks
    if (!locks) return { supported: false, held: false }
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let settleGranted!: (v: 'held' | 'busy' | 'timeout') => void
    const granted = new Promise<'held' | 'busy' | 'timeout'>((resolve) => {
      settleGranted = resolve
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const request = locks.request(this.lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
        if (!lock) {
          settleGranted('busy')
          return undefined
        }
        settleGranted('held')
        return hold
      })
      if (request && typeof request.catch === 'function') {
        request.catch(() => {
          settleGranted('timeout')
        })
      }
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.webLockTimeoutMs)
      })
      const outcome = await Promise.race([granted, timeout])
      if (timer) clearTimeout(timer)
      if (outcome === 'held') {
        this.holdRelease = release
        return { supported: true, held: true }
      }
      release()
      if (outcome === 'busy') return { supported: true, held: false }
      return { supported: false, held: false }
    } catch {
      if (timer) clearTimeout(timer)
      try {
        release()
      } catch {
        /* ignore */
      }
      return { supported: false, held: false }
    }
  }

  private releaseWebLock(): void {
    const release = this.holdRelease
    this.holdRelease = null
    if (release) {
      try {
        release()
      } catch {
        /* ignore */
      }
    }
  }

  private async probeWebLockFree(): Promise<{ supported: boolean; free: boolean }> {
    const locks = this.webLocks
    if (!locks) return { supported: false, free: false }
    let settle!: (v: 'free' | 'busy' | 'timeout') => void
    const outcome = new Promise<'free' | 'busy' | 'timeout'>((resolve) => {
      settle = resolve
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const req = locks.request(this.lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
        settle(lock ? 'free' : 'busy')
        return undefined
      })
      if (req && typeof req.catch === 'function') {
        req.catch(() => settle('timeout'))
      }
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.webLockTimeoutMs)
      })
      const out = await Promise.race([outcome, timeout])
      if (timer) clearTimeout(timer)
      if (out === 'timeout') return { supported: false, free: false }
      return { supported: true, free: out === 'free' }
    } catch {
      if (timer) clearTimeout(timer)
      return { supported: false, free: false }
    }
  }

  // ── start / acquire / takeover ───────────────────────────────────────────────
  async start(): Promise<void> {
    if (this.disposed) return
    this.releaseBroadcasted = false
    await this.attemptAcquire(false, false)
  }

  private async attemptAcquire(force: boolean, viaTakeover: boolean): Promise<boolean> {
    if (this.disposed) return false
    this.stopPoll()
    const web = await this.tryAcquireWebLock()
    if (this.disposed) {
      this.releaseWebLock()
      return false
    }
    this.webLocksSupported = web.supported
    const now = this.now()
    let claim: DraftLeaseClaimResult
    try {
      claim = await this.store.claim({
        lockKey: this.lockName,
        draftKey: this.draftKey,
        ownerTabId: this.tabId,
        fence: draftRandomId('fence'),
        ttlMs: this.ttlMs,
        now,
        webLockHeld: web.held,
        webLockFree: web.supported ? web.held : false,
        force,
        userScope: this.userScope,
      })
    } catch (e) {
      this.lastError = errText(e)
      if (this.disposed) {
        this.releaseWebLock()
        return false
      }
      if (web.held) {
        // 本地存储不可用但已拿到 Web Lock：仍可互斥（崩溃自动释放），只是没有心跳租约。
        this.ownership = null
        this.leaseExpiresAt = null
        this.mode = 'weblocks-only'
        this.renewFailures = 0
        this.setState('held', 'lease-unavailable')
        this.startHeartbeat()
        this.post(viaTakeover ? 'takeover' : 'claimed', 'weblocks-only')
        return true
      }
      if (web.supported) {
        this.mode = 'weblocks+lease'
        this.setState('blocked', 'storage-unavailable')
        this.ensurePolling()
        return false
      }
      this.mode = 'none'
      this.setState('uncoordinated', 'unsupported')
      return false
    }
    if (claim.acquired && claim.lease) {
      this.ownership = { fence: claim.lease.fence }
      this.leaseExpiresAt = claim.lease.expiresAt
      this.mode = web.held ? 'weblocks+lease' : 'lease-only'
      this.renewFailures = 0
      this.lastError = ''
      this.setState('held', viaTakeover ? 'takeover' : 'acquired')
      this.startHeartbeat()
      this.post(viaTakeover ? 'takeover' : 'claimed')
      return true
    }
    this.releaseWebLock()
    if (this.disposed) return false
    const holder = claim.holder
    this.mode = web.supported ? 'weblocks+lease' : 'lease-only'
    this.setState('blocked', 'active-other', holder ? holder.ownerTabId : null)
    this.ensurePolling()
    return false
  }

  async takeover(opts: { force: boolean }): Promise<{ ok: boolean; reason: string }> {
    if (this.disposed) return { ok: false, reason: 'disposed' }
    if (this.state === 'held') return { ok: true, reason: 'held' }
    if (this.state === 'stale') return { ok: false, reason: 'stale-refresh-required' }
    const ok = await this.attemptAcquire(opts.force, true)
    return { ok, reason: ok ? 'ok' : this.reason }
  }

  /** 服务端刷新后调用：stale 状态解除，立即重新探测是否可接管。 */
  async resumeAfterRefresh(): Promise<void> {
    if (this.disposed || this.state === 'held') return
    if (this.state === 'stale') {
      this.state = 'blocked'
      this.reason = 'released'
      this.emit()
    }
    if (this.state === 'uncoordinated') {
      await this.attemptAcquire(false, false)
      return
    }
    await this.probeNow()
    this.ensurePolling()
  }

  // ── heartbeat / lease ────────────────────────────────────────────────────────
  private startHeartbeat(): void {
    this.stopHeartbeat()
    if (this.mode === 'weblocks-only' || !this.ownership) return
    const tick = async (): Promise<void> => {
      this.heartbeatTimer = null
      if (this.disposed || this.state !== 'held' || !this.ownership) return
      const fence = this.ownership.fence
      const now = this.now()
      try {
        const res = await this.store.renew({
          lockKey: this.lockName,
          ownerTabId: this.tabId,
          fence,
          ttlMs: this.ttlMs,
          now,
          webLockHeld: this.holdRelease !== null,
        })
        if (this.disposed || this.state !== 'held' || !this.ownership || this.ownership.fence !== fence) return
        if (res.renewed && res.lease) {
          this.renewFailures = 0
          this.lastError = ''
          this.leaseExpiresAt = res.lease.expiresAt
          this.emit()
        } else {
          await this.loseOwnership('taken-over')
          return
        }
      } catch (e) {
        if (this.disposed || this.state !== 'held' || !this.ownership || this.ownership.fence !== fence) return
        this.renewFailures++
        this.lastError = errText(e)
        this.emit()
        if (this.leaseExpiresAt != null && now >= this.leaseExpiresAt) {
          await this.loseOwnership('heartbeat-lost')
          return
        }
      }
      if (this.disposed || this.state !== 'held') return
      this.heartbeatTimer = setTimeout(() => {
        void tick()
      }, this.heartbeatMs)
    }
    this.heartbeatTimer = setTimeout(() => {
      void tick()
    }, this.heartbeatMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private async loseOwnership(reason: string): Promise<void> {
    if (this.disposed) return
    this.diagPush('lose', reason)
    const own = this.ownership
    this.ownership = null
    this.leaseExpiresAt = null
    this.renewFailures = 0
    this.stopHeartbeat()
    this.releaseWebLock()
    if (own) {
      try {
        await this.store.release({ lockKey: this.lockName, ownerTabId: this.tabId, fence: own.fence })
      } catch {
        /* ignore */
      }
    }
    if (this.disposed) return
    this.state = 'blocked'
    this.reason = reason
    this.emit()
    await this.probeNow()
    this.ensurePolling()
  }

  /** 写入时发现 revision 冲突 / 非预期外部写入：主动让出写入权并探测。 */
  async yieldOwnership(reason = 'external-write'): Promise<void> {
    await this.loseOwnership(reason)
  }

  // ── probe / polling ──────────────────────────────────────────────────────────
  private ensurePolling(): void {
    if (this.disposed || this.pollTimer !== null || this.pollBusy) return
    if (this.state !== 'blocked' && this.state !== 'takeover') return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.pollOnce()
    }, this.pollMs)
  }

  private stopPoll(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  private async pollOnce(): Promise<void> {
    if (this.disposed) return
    if (this.state !== 'blocked' && this.state !== 'takeover') return
    this.pollBusy = true
    try {
      await this.probeNow()
    } finally {
      this.pollBusy = false
    }
    this.ensurePolling()
  }

  private async probeNow(): Promise<void> {
    if (this.shouldStopProbe()) return
    const web = await this.probeWebLockFree()
    if (this.shouldStopProbe()) return
    this.webLocksSupported = web.supported
    let lease: DraftLease | null = null
    let leaseError = ''
    try {
      lease = await this.store.read(this.lockName)
    } catch (e) {
      leaseError = errText(e)
    }
    if (this.shouldStopProbe()) return
    const now = this.now()
    const other = lease && lease.ownerTabId !== this.tabId ? lease : null
    const otherActive = !!other && other.expiresAt > now && !(other.webLockHeld && web.supported && web.free)
    if (otherActive) {
      this.mode = web.supported ? 'weblocks+lease' : 'lease-only'
      this.setState('blocked', 'active-other', other ? other.ownerTabId : null)
      return
    }
    if (!web.supported && leaseError) {
      this.mode = 'none'
      this.setState('uncoordinated', 'storage-unavailable')
      return
    }
    this.mode = web.supported ? 'weblocks+lease' : 'lease-only'
    const expired = !!other && other.expiresAt <= now
    this.setState('takeover', expired ? 'lease-expired' : web.free ? 'released' : 'expired')
  }

  private shouldStopProbe(): boolean {
    return this.disposed || this.state === 'held' || this.state === 'stale'
  }

  // ── release / saved / external events ────────────────────────────────────────
  /**
   * 显式释放（正常关闭 / 卸载 / 保存成功 / 放弃并离开）。幂等：重复调用不重复删租约、不重复广播。
   */
  async release(reason: ReleaseReason = 'closed', opts: { broadcast?: boolean } = {}): Promise<void> {
    if (this.releasedOnce()) return
    const own = this.ownership
    this.ownership = null
    this.leaseExpiresAt = null
    this.renewFailures = 0
    this.stopHeartbeat()
    this.stopPoll()
    this.releaseWebLock()
    this.releaseDone = true
    if (own) {
      try {
        await this.store.release({ lockKey: this.lockName, ownerTabId: this.tabId, fence: own.fence })
      } catch {
        /* lease will expire by TTL */
      }
    }
    if (opts.broadcast !== false && !this.releaseBroadcasted) {
      this.releaseBroadcasted = true
      this.post('released', reason)
    }
    if (!this.disposed && this.state !== 'stale') {
      this.state = 'blocked'
      this.reason = reason
      this.emit()
    }
  }

  private releaseDone = false
  private releasedOnce(): boolean {
    return this.releaseDone
  }

  /** 完整保存成功：广播 saved（非敏感元数据），释放租约与 Web Lock，本页进入 stale（不再写入）。 */
  async notifySaved(revision: number): Promise<void> {
    this.setRevision(revision)
    this.stopHeartbeat()
    this.stopPoll()
    const own = this.ownership
    this.ownership = null
    this.leaseExpiresAt = null
    this.releaseWebLock()
    this.releaseDone = true
    if (own) {
      try {
        await this.store.release({ lockKey: this.lockName, ownerTabId: this.tabId, fence: own.fence })
      } catch {
        /* ignore */
      }
    }
    if (!this.releaseBroadcasted) {
      this.releaseBroadcasted = true
      this.post('saved')
    }
    if (!this.disposed) this.setState('blocked', 'saved-self')
  }

  notifyDiscarded(): void {
    this.post('discarded')
  }

  private async onExternalSaved(): Promise<void> {
    if (this.disposed) return
    this.stopHeartbeat()
    this.stopPoll()
    const own = this.ownership
    this.ownership = null
    this.leaseExpiresAt = null
    this.renewFailures = 0
    this.releaseWebLock()
    if (own) {
      try {
        await this.store.release({ lockKey: this.lockName, ownerTabId: this.tabId, fence: own.fence })
      } catch {
        /* ignore */
      }
    }
    if (this.disposed) return
    this.mode = this.webLocksSupported ? 'weblocks+lease' : 'lease-only'
    this.setState('stale', 'external-saved')
  }

  private async onOtherTakeover(): Promise<void> {
    if (this.disposed) return
    this.diagPush('evt-takeover', this.state)
    if (this.state !== 'held' && !this.ownership && this.state !== 'takeover') return
    if (this.state === 'takeover' || this.state === 'blocked') {
      void this.probeAndKeepPolling()
      return
    }
    await this.loseOwnership('taken-over')
  }

  private async probeAndKeepPolling(): Promise<void> {
    if (this.disposed || this.state === 'held' || this.state === 'stale') return
    await this.probeNow()
    this.ensurePolling()
  }

  private handleBroadcast(ev: DraftBroadcastEvent): void {
    if (this.disposed || ev.draftKey !== this.draftKey || ev.tabId === this.tabId) return
    this.diagPush('recv', ev.type)
    switch (ev.type) {
      case 'saved':
        if (this.state !== 'stale' && this.state !== 'uncoordinated') void this.onExternalSaved()
        break
      case 'takeover':
        void this.onOtherTakeover()
        break
      case 'claimed':
        if (this.state === 'held' || this.ownership) void this.onOtherTakeover()
        else void this.probeAndKeepPolling()
        break
      case 'released':
      case 'closed':
      case 'discarded':
        if (this.state === 'blocked' || this.state === 'takeover') void this.probeAndKeepPolling()
        break
      default:
        break
    }
  }

  /** 卸载：释放（默认广播 released / closed）+ 关闭 BroadcastChannel + 清理 timer；幂等。 */
  async dispose(opts: { broadcast?: boolean; reason?: string } = {}): Promise<void> {
    if (this.disposed) return
    if (!this.releaseDone) {
      await this.release('unmount', { broadcast: opts.broadcast !== false })
      if (opts.reason) this.reason = opts.reason
    }
    this.disposed = true
    this.stopHeartbeat()
    this.stopPoll()
    this.releaseWebLock()
    this.ownership = null
    try {
      this.channel?.close()
    } catch {
      /* ignore */
    }
    liveCoordinators = Math.max(0, liveCoordinators - 1)
    syncLiveGlobal()
  }
}

/** 供测试 / 诊断：广播频道名（含 userScope 隔离）。 */
export { draftChannelName, sanitizeDraftBroadcastEvent }
