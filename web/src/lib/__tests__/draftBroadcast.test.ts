// 草稿跨标签页广播：只传非敏感元数据；入站校验；BroadcastChannel 不可用 / 异常安全降级。
import { describe, expect, it } from 'vitest'
import {
  DraftEventChannel,
  buildDraftBroadcastEvent,
  draftChannelName,
  sanitizeDraftBroadcastEvent,
  type DraftChannelLike,
} from '../draftBroadcast'

describe('draftBroadcast：元数据白名单', () => {
  it('buildDraftBroadcastEvent 只输出 type/draftKey/tabId/revision/at/reason，调用方对象上的正文/凭证字段不被复制', () => {
    const polluted = {
      type: 'saved' as const,
      draftKey: 'd2x.jobdraft::user%3A1::job:7',
      tabId: 'tab-abc',
      revision: 3,
      now: 1_800_000_000_000,
      reason: 'closed',
      // 以下属性即使被传入也绝不能出现在广播里
      bodySnapshot: '{"name":"秘密任务名","password":"x"}',
      body: { name: '秘密任务名' },
      name: '秘密任务名',
      password: 'p@ss',
      token: 'tok',
      authorization: 'Bearer x',
      depsSnapshot: [1, 2, 3],
      connection: { host: 'db.internal', user: 'root' },
    }
    const ev = buildDraftBroadcastEvent(polluted as unknown as Parameters<typeof buildDraftBroadcastEvent>[0])
    expect(Object.keys(ev).sort()).toEqual(['at', 'draftKey', 'reason', 'revision', 'tabId', 'type'])
    const text = JSON.stringify(ev)
    expect(text).not.toMatch(/秘密任务名|password|p@ss|token|tok|authorization|Bearer|db\.internal|depsSnapshot|bodySnapshot/)
  })

  it('字段长度被截断 / 非法 revision 归零；空 reason 不进事件', () => {
    const ev = buildDraftBroadcastEvent({
      type: 'released',
      draftKey: 'k'.repeat(600),
      tabId: 't'.repeat(200),
      revision: -3,
      now: Number.NaN,
      reason: 'r'.repeat(100),
    })
    expect(ev.draftKey.length).toBe(512)
    expect(ev.tabId.length).toBe(128)
    expect(ev.revision).toBe(0)
    expect(ev.reason?.length).toBe(64)
    expect(Number.isFinite(ev.at)).toBe(true)
    const noReason = buildDraftBroadcastEvent({ type: 'claimed', draftKey: 'k', tabId: 't', revision: 1, now: 5, reason: '' })
    expect('reason' in noReason).toBe(false)
  })

  it('sanitizeDraftBroadcastEvent：合法事件通过；非法类型/缺字段/越界/非对象返回 null；多余敏感字段被剥离', () => {
    const valid = { type: 'takeover', draftKey: 'k', tabId: 't', revision: 2, at: 99, body: 'secret', token: 'x' }
    const out = sanitizeDraftBroadcastEvent(valid)
    expect(out).toEqual({ type: 'takeover', draftKey: 'k', tabId: 't', revision: 2, at: 99 })
    expect(JSON.stringify(out)).not.toMatch(/secret|token/)
    expect(sanitizeDraftBroadcastEvent(null)).toBeNull()
    expect(sanitizeDraftBroadcastEvent('x')).toBeNull()
    expect(sanitizeDraftBroadcastEvent([])).toBeNull()
    expect(sanitizeDraftBroadcastEvent({ ...valid, type: 'evil' })).toBeNull()
    expect(sanitizeDraftBroadcastEvent({ ...valid, draftKey: '' })).toBeNull()
    expect(sanitizeDraftBroadcastEvent({ ...valid, tabId: 5 })).toBeNull()
    expect(sanitizeDraftBroadcastEvent({ ...valid, revision: -1 })).toBeNull()
    expect(sanitizeDraftBroadcastEvent({ ...valid, at: 'now' })).toBeNull()
    expect(sanitizeDraftBroadcastEvent({ ...valid, reason: 'x'.repeat(65) })).not.toHaveProperty('reason')
  })

  it('频道名包含 userScope，隔离不同用户', () => {
    expect(draftChannelName('user:1')).not.toBe(draftChannelName('user:2'))
    expect(draftChannelName('user:1')).toContain(encodeURIComponent('user:1'))
    expect(draftChannelName('')).toContain('anon')
  })
})

class FakeChannel implements DraftChannelLike {
  onmessage: ((ev: MessageEvent) => void) | null = null
  sent: unknown[] = []
  closed = false
  constructor(private readonly failPost = false) {}
  postMessage(data: unknown): void {
    if (this.failPost) throw new Error('post failed')
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
  deliver(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent)
  }
}

describe('DraftEventChannel：降级安全', () => {
  it('构造抛错 → supported=false，post 返回 false，close 不抛错', () => {
    const ch = new DraftEventChannel('user:1', () => {}, () => {
      throw new Error('BroadcastChannel blocked')
    })
    expect(ch.supported).toBe(false)
    expect(ch.isOpen).toBe(false)
    const ev = buildDraftBroadcastEvent({ type: 'claimed', draftKey: 'k', tabId: 't', revision: 1, now: 1 })
    expect(ch.post(ev)).toBe(false)
    expect(() => ch.close()).not.toThrow()
  })

  it('post 抛错 → 返回 false 不崩溃；close 幂等并关闭底层频道', () => {
    const fake = new FakeChannel(true)
    const ch = new DraftEventChannel('user:1', () => {}, () => fake)
    expect(ch.isOpen).toBe(true)
    const ev = buildDraftBroadcastEvent({ type: 'released', draftKey: 'k', tabId: 't', revision: 0, now: 1 })
    expect(ch.post(ev)).toBe(false)
    ch.close()
    ch.close()
    expect(fake.closed).toBe(true)
    expect(ch.isOpen).toBe(false)
    expect(ch.post(ev)).toBe(false)
  })

  it('入站只投递 sanitize 后的事件；非法消息被忽略；close 后不再投递', () => {
    const fake = new FakeChannel()
    const got: unknown[] = []
    const ch = new DraftEventChannel('user:1', (ev) => got.push(ev), () => fake)
    fake.deliver({ type: 'saved', draftKey: 'k', tabId: 'other', revision: 4, at: 10, body: 'secret' })
    fake.deliver({ type: 'evil', draftKey: 'k', tabId: 'other', revision: 1, at: 10 })
    fake.deliver(null)
    expect(got).toEqual([{ type: 'saved', draftKey: 'k', tabId: 'other', revision: 4, at: 10 }])
    ch.close()
    fake.deliver({ type: 'released', draftKey: 'k', tabId: 'other', revision: 1, at: 11 })
    expect(got).toHaveLength(1)
  })
})
