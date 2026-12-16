// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getPerfRuntime, isJankWatchActive, installJankWatch, uninstallJankWatch } from '../jankwatch'
import { flushPerf } from '../perf-runtime'

interface FakeObserverRecord {
  callback: (list: { getEntries: () => unknown[] }, observer?: unknown) => void
  types: string[]
  disconnected: boolean
}
const fakeObservers: FakeObserverRecord[] = []
const observeCalls: string[] = []

class FakePerformanceObserver {
  static supportedEntryTypes = ['longtask', 'long-animation-frame', 'event', 'resource']
  private record: FakeObserverRecord
  constructor(callback: FakeObserverRecord['callback']) {
    this.record = { callback, types: [], disconnected: false }
    fakeObservers.push(this.record)
  }
  observe(options: { type?: string }): void {
    if (options && options.type) {
      this.record.types.push(options.type)
      observeCalls.push(options.type)
    }
  }
  disconnect(): void {
    this.record.disconnected = true
  }
  takeRecords(): unknown[] {
    return []
  }
}

const realPerformanceObserver = window.PerformanceObserver
const realFetch = window.fetch
const realSendBeaconDescriptor = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon')
const beaconMock = vi.fn((_url: string, _data: Blob | string) => true)

function setUrl(url: string): void {
  history.replaceState({}, '', url)
}

function setGlobal(name: string, value: unknown): void {
  for (const target of [window, globalThis]) {
    try {
      Object.defineProperty(target, name, { value, configurable: true, writable: true })
    } catch {
      /* ignore */
    }
  }
}

async function readBeaconData(data: unknown): Promise<string> {
  if (typeof data === 'string') return data
  const blobLike = data as { text?: () => Promise<string> }
  if (blobLike && typeof blobLike.text === 'function') return blobLike.text()
  return await new Promise<string>((resolve, reject) => {
    try {
      const fr = new FileReader()
      fr.onload = () => resolve(String(fr.result))
      fr.onerror = () => reject(fr.error)
      fr.readAsText(data as Blob)
    } catch (e) {
      reject(e)
    }
  })
}

async function payloads(): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for (const call of beaconMock.mock.calls) out.push(JSON.parse(await readBeaconData(call[1])) as Record<string, unknown>)
  return out
}

beforeEach(() => {
  setUrl('/jobs')
  fakeObservers.length = 0
  observeCalls.length = 0
  beaconMock.mockClear()
  setGlobal('PerformanceObserver', FakePerformanceObserver)
  setGlobal('fetch', vi.fn(async () => ({ status: 200, ok: true }) as Response))
  try {
    Object.defineProperty(navigator, 'sendBeacon', { value: beaconMock, configurable: true, writable: true })
  } catch {
    /* ignore */
  }
})

afterEach(() => {
  uninstallJankWatch()
  try {
    window.fetch = realFetch
  } catch {
    /* ignore */
  }
  setGlobal('PerformanceObserver', realPerformanceObserver)
  if (realSendBeaconDescriptor) {
    try {
      Object.defineProperty(navigator, 'sendBeacon', realSendBeaconDescriptor)
    } catch {
      /* ignore */
    }
  } else {
    try {
      Reflect.deleteProperty(navigator, 'sendBeacon')
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks()
})

describe('installJankWatch 兼容入口', () => {
  it('无参调用仍可用；安装 Long Tasks/LoAF/INP 运行时 + rAF/timer 探针', () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    const intervalSpy = vi.spyOn(window, 'setInterval')
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    const res = installJankWatch()
    expect(res.installed).toBe(true)
    expect(res.enabled).toBe(true)
    expect(res.supported.longtask).toBe(true)
    expect(res.supported.longAnimationFrame).toBe(true)
    // 前 3 个为本模块 observer；web-vitals/attribution 另有 1 个自建 LoAF observer。
    expect(observeCalls.slice(0, 3)).toEqual(['longtask', 'long-animation-frame', 'resource'])
    expect(isJankWatchActive()).toBe(true)

    const intervals = intervalSpy.mock.calls.map((c) => c[1])
    expect(intervals).toContain(1000) // timer-late 探针
    expect(intervals).toContain(60000) // perf-summary 批处理
    expect(rafSpy).toHaveBeenCalledTimes(1)

    // 重复 install：不叠加 observer / 定时器 / rAF 循环
    installJankWatch()
    installJankWatch()
    expect(fakeObservers.slice(0, 3)).toHaveLength(3)
    expect(observeCalls.filter((t) => t === 'longtask')).toHaveLength(1)
    expect(observeCalls.filter((t) => t === 'long-animation-frame')).toHaveLength(2) // 本模块 1 + web-vitals 1
    expect(intervalSpy.mock.calls.filter((c) => c[1] === 1000)).toHaveLength(1)
    expect(rafSpy).toHaveBeenCalledTimes(1)
  })

  it('?nojank=1：完全不启动 observer/探针/定时器，不发任何请求', () => {
    setUrl('/jobs?nojank=1')
    const intervalSpy = vi.spyOn(window, 'setInterval')
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    const res = installJankWatch()
    expect(res.installed).toBe(false)
    expect(res.enabled).toBe(false)
    expect(fakeObservers).toHaveLength(0)
    expect(observeCalls).toEqual([])
    expect(intervalSpy).not.toHaveBeenCalled()
    expect(rafSpy).not.toHaveBeenCalled()
    expect(isJankWatchActive()).toBe(false)
    expect(window.__d2xPerf?.enabled).toBe(false)
    expect(flushPerf('manual')).toBe(false)
    expect(window.__d2xPerf?.flush('manual')).toBe(false)
    expect(window.__d2xPerf?.markAction('x')).toBeNull()
    expect(beaconMock).not.toHaveBeenCalled()
  })

  it('裸 ?nojank 同样关闭', () => {
    setUrl('/jobs?nojank')
    expect(installJankWatch().enabled).toBe(false)
    expect(fakeObservers).toHaveLength(0)
    expect(beaconMock).not.toHaveBeenCalled()
  })
})

describe('旧探针价值保留（新阈值 + 旧日志兼容）', () => {
  it('>50ms 的 gap 进入聚合诊断但不单发；>600ms 才发旧格式 legacy 日志', async () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    installJankWatch()
    const rt = getPerfRuntime()
    expect(rt).not.toBeNull()

    rt!.recordFrameGap('frame-gap', 80)
    rt!.recordFrameGap('timer-late', 610)
    expect(beaconMock).toHaveBeenCalledTimes(1)
    const p = await payloads()
    expect(p[0]).toMatchObject({
      schema: 'data2x.jank-event/v1',
      kind: 'timer-late',
      gap_ms: 610,
      hidden_ms: 0,
      route: '/jobs',
      vis: 'visible',
      fullscreen: false,
      probe: 'jankwatch-v2',
    })
    expect(p[0]).toHaveProperty('viewport')
    expect(p[0]).toHaveProperty('dpr')
    expect(p[0]).toHaveProperty('nodes')
    expect(p[0]).toHaveProperty('focus')
    expect(p[0]).toHaveProperty('at')
    // 第一次 >600ms 已发送；1.5s 合并期内再发一条 severe 不应重复
    rt!.recordFrameGap('frame-gap', 700)
    expect(beaconMock).toHaveBeenCalledTimes(1)

    // 60ms 的 timer-late 只是诊断，不单发
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 5000)
    rt!.recordFrameGap('timer-late', 60)
    expect(beaconMock).toHaveBeenCalledTimes(1)
    vi.useRealTimers()

    const snap = rt!.snapshot()
    expect(snap.frameGaps.count).toBe(4)
    expect(snap.frameGaps.maxMs).toBe(700)
    expect(snap.frameGaps.severeCount).toBe(2)
  })

  it('fullscreenchange 走 legacy 格式（不受 1.5s 合并限制）', async () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    installJankWatch()
    const rt = getPerfRuntime()
    rt!.reportFullscreen(true)
    rt!.reportFullscreen(false)
    expect(beaconMock).toHaveBeenCalledTimes(2)
    const p = await payloads()
    expect(p[0]).toMatchObject({ kind: 'fullscreen', gap_ms: 0, on: true })
    expect(p[1]).toMatchObject({ kind: 'fullscreen', gap_ms: 0, on: false })
  })

  it('真实 rAF 探针：同步阻塞主线程 >50ms 会进入 frameGaps 诊断', async () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    installJankWatch()
    const rt = getPerfRuntime()
    // 在 rAF 回调前烧掉 ~120ms 主线程，触发探针 gap。
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        const start = performance.now()
        while (performance.now() - start < 120) {
          /* busy */
        }
        resolve()
      })
    })
    await new Promise((r) => setTimeout(r, 60))
    const snap = rt!.snapshot()
    expect(snap.frameGaps.count).toBeGreaterThanOrEqual(1)
    expect(snap.frameGaps.maxMs).toBeGreaterThanOrEqual(50)
  })
})

describe('uninstall / 重装', () => {
  it('uninstallJankWatch 断开 observer、清除探针并移除 API；重新安装恢复', () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    installJankWatch()
    expect(window.__d2xPerf).toBeTruthy()
    uninstallJankWatch()
    expect(isJankWatchActive()).toBe(false)
    expect(fakeObservers.slice(0, 3).every((o) => o.disconnected)).toBe(true)
    expect(window.__d2xPerf).toBeUndefined()
    expect(getPerfRuntime()).toBeNull()

    const again = installJankWatch()
    expect(again.enabled).toBe(true)
    expect(isJankWatchActive()).toBe(true)
    expect(window.__d2xPerf).toBeTruthy()
    expect(observeCalls.filter((t) => t === 'longtask')).toHaveLength(2)
    expect(observeCalls.length).toBeGreaterThanOrEqual(6)
  })
})
