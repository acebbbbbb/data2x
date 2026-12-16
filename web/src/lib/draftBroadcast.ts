// 草稿跨标签页广播：只传非敏感元数据（事件类型 / draftKey / 随机 tabId / revision / 时间戳 / 短原因）。
// 绝不传草稿正文、依赖、任务名、连接配置或凭证；BroadcastChannel 不可用 / 抛错时安全降级为空实现。

export type DraftBroadcastType = 'claimed' | 'released' | 'saved' | 'discarded' | 'takeover' | 'closed'

export const DRAFT_BROADCAST_TYPES: readonly DraftBroadcastType[] = [
  'claimed',
  'released',
  'saved',
  'discarded',
  'takeover',
  'closed',
]

export const DRAFT_BROADCAST_MAX_REASON = 64
export const DRAFT_BROADCAST_MAX_ID = 128

export interface DraftBroadcastEvent {
  type: DraftBroadcastType
  draftKey: string
  tabId: string
  revision: number
  at: number
  reason?: string
}

export function draftChannelName(userScope: string): string {
  return `d2x.jobdraft.coord::${encodeURIComponent(userScope || 'anon')}`
}

export interface BuildDraftBroadcastInput {
  type: DraftBroadcastType
  draftKey: string
  tabId: string
  revision: number
  now: number
  reason?: string
}

/**
 * 构造广播事件：字段白名单固定，调用方传入的任何额外属性（即使对象上带了 body / token）都不会被复制。
 */
export function buildDraftBroadcastEvent(input: BuildDraftBroadcastInput): DraftBroadcastEvent {
  const type = DRAFT_BROADCAST_TYPES.includes(input.type) ? input.type : 'released'
  const out: DraftBroadcastEvent = {
    type,
    draftKey: String(input.draftKey || '').slice(0, 512),
    tabId: String(input.tabId || '').slice(0, DRAFT_BROADCAST_MAX_ID),
    revision: Number.isFinite(input.revision) && input.revision > 0 ? Math.trunc(input.revision) : 0,
    at: Number.isFinite(input.now) ? Math.trunc(input.now) : Date.now(),
  }
  if (typeof input.reason === 'string' && input.reason) out.reason = input.reason.slice(0, DRAFT_BROADCAST_MAX_REASON)
  return out
}

/** 校验入站广播：只接受白名单字段与合法类型；任何非法结构返回 null（忽略，不崩溃）。 */
export function sanitizeDraftBroadcastEvent(raw: unknown): DraftBroadcastEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.type !== 'string' || !DRAFT_BROADCAST_TYPES.includes(r.type as DraftBroadcastType)) return null
  if (typeof r.draftKey !== 'string' || !r.draftKey || r.draftKey.length > 512) return null
  if (typeof r.tabId !== 'string' || !r.tabId || r.tabId.length > DRAFT_BROADCAST_MAX_ID) return null
  if (typeof r.revision !== 'number' || !Number.isFinite(r.revision) || r.revision < 0) return null
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return null
  const out: DraftBroadcastEvent = {
    type: r.type as DraftBroadcastType,
    draftKey: r.draftKey,
    tabId: r.tabId,
    revision: Math.trunc(r.revision),
    at: Math.trunc(r.at),
  }
  if (typeof r.reason === 'string' && r.reason.length <= DRAFT_BROADCAST_MAX_REASON) out.reason = r.reason
  return out
}

export interface DraftChannelLike {
  postMessage(data: unknown): void
  close(): void
  onmessage: ((ev: MessageEvent) => void) | null
}

/** BroadcastChannel 包装：环境没有 / 构造抛错 / post 抛错 → 静默降级（协调仍靠租约轮询）。 */
export class DraftEventChannel {
  private ch: DraftChannelLike | null = null
  private closed = false
  readonly supported: boolean

  constructor(userScope: string, onEvent: (ev: DraftBroadcastEvent) => void, factory?: (name: string) => DraftChannelLike | null) {
    try {
      const make =
        factory ??
        ((name: string): DraftChannelLike | null => {
          if (typeof BroadcastChannel === 'undefined') return null
          return new BroadcastChannel(name) as unknown as DraftChannelLike
        })
      const ch = make(draftChannelName(userScope))
      if (ch) {
        ch.onmessage = (ev: MessageEvent) => {
          if (this.closed) return
          const parsed = sanitizeDraftBroadcastEvent((ev as MessageEvent).data)
          if (parsed) onEvent(parsed)
        }
        this.ch = ch
      }
    } catch {
      this.ch = null
    }
    this.supported = this.ch !== null
  }

  get isOpen(): boolean {
    return this.ch !== null && !this.closed
  }

  post(event: DraftBroadcastEvent): boolean {
    if (this.closed || !this.ch) return false
    try {
      this.ch.postMessage(event)
      return true
    } catch {
      return false
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      if (this.ch) this.ch.close()
    } catch {
      /* ignore */
    }
    this.ch = null
  }
}
