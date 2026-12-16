// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Router } from 'vue-router'
import {
  installPerfRuntime,
  installPerfRouter,
  markAction,
  measureAction,
  startAction,
  endAction,
  uninstallPerf,
  snapshotPerf,
  flushPerf,
} from '../perf-runtime'

interface FakeObserverRecord {
  callback: (list: { getEntries: () => unknown[] }, observer?: unknown) => void
  types: string[]
  disconnected: boolean
}

const fakeObservers: FakeObserverRecord[] = []
const observeCalls: string[] = []

class FakePerformanceObserver {
  static supportedEntryTypes = ['longtask', 'long-animation-frame', 'event', 'resource', 'mark', 'measure']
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

const fetchMock = vi.fn(async () => ({ status: 200, ok: true }) as Response)
const beaconMock = vi.fn((_url: string, _data: Blob | string) => true)

function setUrl(url: string): void {
  history.replaceState({}, '', url)
}

function setGlobal(name: string, value: unknown): void {
  try {
    Object.defineProperty(window, name, { value, configurable: true, writable: true })
  } catch {
    /* ignore */
  }
  try {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  } catch {
    /* ignore */
  }
}

function installFakes(): void {
  fakeObservers.length = 0
  observeCalls.length = 0
  setGlobal('PerformanceObserver', FakePerformanceObserver)
  setGlobal('fetch', fetchMock)
  try {
    Object.defineProperty(navigator, 'sendBeacon', { value: beaconMock, configurable: true, writable: true })
  } catch {
    /* ignore */
  }
}

function fire(type: string, entries: unknown[]): void {
  for (const rec of fakeObservers) {
    if (rec.types.includes(type)) {
      rec.callback({ getEntries: () => entries })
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

async function beaconPayloads(): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for (const call of beaconMock.mock.calls) {
    const text = await readBeaconData(call[1])
    out.push(JSON.parse(text) as Record<string, unknown>)
  }
  return out
}

beforeEach(() => {
  setUrl('/jobs')
  fetchMock.mockClear()
  beaconMock.mockClear()
  installFakes()
})

afterEach(() => {
  uninstallPerf()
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
  vi.useRealTimers()
})

describe('运行时单例 / observer / fetch 自动 mark', () => {
  it('只创建一套 observer（longtask / LoAF / resource），重复 install 不叠加', () => {
    const rt1 = installPerfRuntime()
    const rt2 = installPerfRuntime()
    const rt3 = installPerfRuntime({ sampleRate: 0.1 })
    expect(rt1).toBe(rt2)
    expect(rt2).toBe(rt3)
    // 前 3 个是本模块的 observer；web-vitals/attribution 还会自建 1 个 LoAF observer（它自行管理生命周期）。
    expect(observeCalls.slice(0, 3)).toEqual(['longtask', 'long-animation-frame', 'resource'])
    expect(fakeObservers.slice(0, 3)).toHaveLength(3)
    expect(fakeObservers.length).toBeGreaterThanOrEqual(3)
    expect(rt1.enabled).toBe(true)
    expect(window.__d2xPerf).toBeTruthy()
    expect(window.__d2xPerf?.enabled).toBe(true)
  })

  it('fetch 包装：记录 d2x:jobs:list-load measure，含 method/endpoint/status/query 键名，不含 query 值/body', async () => {
    setUrl('/jobs?perf=1')
    const rt = installPerfRuntime()
    expect(rt.sampled).toBe(true)
    expect(window.fetch).not.toBe(fetchMock)

    await window.fetch('/api/jobs?q=top-secret&limit=50', {
      method: 'GET',
      headers: { authorization: 'Bearer super-secret-token' },
    })
    const snap = rt.snapshot()
    const measure = snap.measures.find((m) => m.name === 'd2x:jobs:list-load')
    expect(measure).toBeTruthy()
    expect(measure?.kind).toBe('auto')
    expect(measure?.ok).toBe(true)
    expect(measure?.duration).toBeGreaterThanOrEqual(0)
    expect(measure?.meta).toMatchObject({ endpoint: 'jobs-list', method: 'GET', status: 200, ok: true, queryKeys: ['q', 'limit'] })
    expect(snap.marks.map((m) => m.name)).toContain('d2x:jobs:list-load:start')
    expect(snap.marks.map((m) => m.name)).toContain('d2x:jobs:list-load:end')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const all = JSON.stringify(snap)
    expect(all).not.toContain('top-secret')
    expect(all).not.toContain('super-secret-token')
    expect(all).not.toContain('Bearer')
  })

  it('关键 fetch 映射：tables 搜索、columns、runs、job save；诊断通道不被包装计时', async () => {
    setUrl('/jobs?perf=1')
    const rt = installPerfRuntime()
    await window.fetch('/api/jobs', { method: 'POST', body: JSON.stringify({ name: 'secret-job' }) })
    await window.fetch('/api/connections/3/schemas/warehouses/tables?q=SECRET_TABLE&limit=40&offset=0')
    await window.fetch('/api/connections/3/schemas/warehouses/tables/T_1800/columns')
    await window.fetch('/api/runs?limit=80')
    await window.fetch('/api/runs/all?from=2026-01-01&to=2026-01-02&kind=table&limit=100')
    await window.fetch('/api/diag/jank', { method: 'POST', body: '{}' })

    const snap = rt.snapshot()
    const names = snap.measures.map((m) => m.name)
    expect(names).toContain('d2x:job:save')
    expect(names).toContain('d2x:tables:search')
    expect(names).toContain('d2x:columns:load')
    expect(names.filter((n) => n === 'd2x:runs:query').length).toBe(2)
    expect(names).not.toContain('d2x:api:request')
    expect(fetchMock).toHaveBeenCalledTimes(6)
    const serialized = JSON.stringify(snap)
    expect(serialized).not.toContain('SECRET_TABLE')
    expect(serialized).not.toContain('secret-job')
    expect(serialized).not.toContain('T_1800')
    expect(serialized).not.toContain('warehouses')
  })

  it('observer 回调：长任务/LoAF 进入聚合；样本不含 token/body/sql 等敏感字段', () => {
    setUrl('/jobs?perf=1')
    const rt = installPerfRuntime()
    fire('longtask', [
      { duration: 80, startTime: 10, name: 'self', entryType: 'longtask', containerType: 'window', token: 'longtask-secret', body: 'body-secret' },
      { duration: 30, startTime: 100, name: 'self', entryType: 'longtask' },
    ])
    fire('long-animation-frame', [
      {
        duration: 150,
        startTime: 200,
        renderStart: 230,
        styleAndLayoutStart: 260,
        blockingDuration: 90,
        firstUIEventTimestamp: 195,
        token: 'loaf-secret',
        scripts: [
          {
            duration: 60,
            executionStart: 202,
            forcedStyleAndLayoutDuration: 5,
            invoker: 'BUTTON.onclick',
            invokerType: 'event-listener',
            sourceFunctionName: 'onSave',
            sourceURL: 'https://app.test/src/components/jobs/JobForm.vue?token=url-secret#x',
            body: 'script-body-secret',
          },
        ],
      },
    ])
    const snap = rt.snapshot()
    expect(snap.longTasks.count).toBe(1)
    expect(snap.longTasks.max).toBe(80)
    expect(snap.longTasks.samples).toHaveLength(1)
    expect(snap.loaf.count).toBe(1)
    expect(snap.loaf.blockingMaxMs).toBe(90)
    expect(snap.loaf.samples).toHaveLength(1)
    expect(snap.loaf.samples[0].scripts.longest[0].sourceURL).toBe('/src/components/jobs/JobForm.vue')
    const all = JSON.stringify(snap)
    expect(all).not.toMatch(/longtask-secret|body-secret|loaf-secret|script-body-secret|url-secret/)
  })

  it('内存不支持时 snapshot.memory 为 unavailable/null（不伪造 0）', () => {
    setUrl('/jobs?perf=1')
    const rt = installPerfRuntime()
    const snap = rt.snapshot()
    // happy-dom 没有非标准 performance.memory
    expect(snap.memory.available).toBe(false)
    expect(snap.memory.usedJSHeapSize).toBeNull()
    expect(snap.memory.usedMB).toBeNull()
    expect(snap.memory.status).toBe('unavailable')
  })
})

describe('开关关闭（?nojank=1 / ?perf=0 / enabled:false）不采集、不发送', () => {
  for (const url of ['/jobs?nojank=1', '/jobs?nojank', '/jobs?perf=0']) {
    it(`${url}：不创建 observer、不包 fetch、不启动定时器、flush 不发送`, () => {
      setUrl(url)
      const setIntervalSpy = vi.spyOn(window, 'setInterval')
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
      const rt = installPerfRuntime({ sampleRate: 1 })
      expect(rt.enabled).toBe(false)
      expect(rt.sampled).toBe(false)
      expect(fakeObservers).toHaveLength(0)
      expect(observeCalls).toEqual([])
      expect(window.fetch).toBe(fetchMock)
      expect(setIntervalSpy).not.toHaveBeenCalled()
      expect(rafSpy).not.toHaveBeenCalled()
      expect(window.__d2xPerf?.enabled).toBe(false)
      expect(rt.snapshot().config.enabled).toBe(false)
      expect(rt.snapshot().longTasks.count).toBe(0)

      expect(markAction('should-not-record', { note: 'x' })).toBeNull()
      expect(startAction('should-not-start')).toBeNull()
      expect(measureAction('should-not-measure', () => 42)).toBe(42)
      expect(rt.flush('manual')).toBe(false)
      expect(flushPerf('manual')).toBe(false)
      expect(beaconMock).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      const snap = rt.snapshot()
      expect(snap.marks).toEqual([])
      expect(snap.measures).toEqual([])
    })
  }

  it('关闭时仍可通过 options.enabled=false 关闭（无 URL 参数）', () => {
    setUrl('/jobs')
    const rt = installPerfRuntime({ enabled: false })
    expect(rt.enabled).toBe(false)
    expect(fakeObservers).toHaveLength(0)
    expect(window.fetch).toBe(fetchMock)
  })
})

describe('批量上报与 legacy 严重卡顿', () => {
  it('多条长任务不逐条 POST：flush 合并成一条 perf-summary（seq/时间窗/增量），空窗不重发', async () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    const rt = installPerfRuntime()
    for (let i = 0; i < 5; i++) {
      fire('longtask', [{ duration: 60 + i, startTime: 10 + i, name: 'self', entryType: 'longtask', containerType: 'window' }])
    }
    expect(beaconMock).not.toHaveBeenCalled()
    expect(rt.flush('manual')).toBe(true)
    expect(beaconMock).toHaveBeenCalledTimes(1)
    const first = await beaconPayloads()
    expect(first[0]).toMatchObject({
      schema: 'data2x.perf-summary/v1',
      kind: 'perf-summary',
      seq: 1,
      reason: 'manual',
      route: '/jobs',
      sample: { rate: 1, sampled: true, detail: true },
    })
    expect(first[0].long_tasks).toMatchObject({ count: 5, max_ms: 64, total_ms: 310, threshold_ms: 50 })
    expect((first[0].long_tasks as { samples?: unknown[] }).samples).toHaveLength(5)
    expect(first[0].session_id).toBeTruthy()
    expect(typeof first[0].window).toBe('object')
    expect((first[0].window as { ms: number }).ms).toBeGreaterThanOrEqual(0)

    // 没有新增 → 不重复发送
    expect(rt.flush('manual')).toBe(false)
    expect(beaconMock).toHaveBeenCalledTimes(1)

    fire('longtask', [{ duration: 300, startTime: 500, name: 'self', entryType: 'longtask' }])
    expect(rt.flush('manual')).toBe(true)
    expect(beaconMock).toHaveBeenCalledTimes(2)
    const second = await beaconPayloads()
    expect(second[1]).toMatchObject({ seq: 2, reason: 'manual' })
    expect(second[1].long_tasks).toMatchObject({ count: 1, max_ms: 300, total_ms: 300 })
    expect((second[1].long_tasks as { samples?: unknown[] }).samples).toHaveLength(1)

    // 累计快照仍完整（不是只保留最后一次窗口）
    const snap = rt.snapshot()
    expect(snap.longTasks.count).toBe(6)
    expect(snap.longTasks.max).toBe(300)
    expect(snap.reporting.batchesSent).toBe(2)
    expect(snap.reporting.lastBatchSeq).toBe(2)
  })

  it('>600ms 的 gap 沿用旧格式立即上报（1.5s 合并）；>50ms 普通 gap 只进聚合诊断不单发', async () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    const rt = installPerfRuntime()
    rt.recordFrameGap('frame-gap', 70)
    expect(beaconMock).not.toHaveBeenCalled()

    rt.recordFrameGap('timer-late', 800)
    expect(beaconMock).toHaveBeenCalledTimes(1)
    let payloads = await beaconPayloads()
    expect(payloads[0]).toMatchObject({
      schema: 'data2x.jank-event/v1',
      kind: 'timer-late',
      gap_ms: 800,
      route: '/jobs',
      probe: 'jankwatch-v2',
    })
    expect(payloads[0]).toHaveProperty('focus')
    // 1.5s 内合并：不重复发
    rt.recordFrameGap('frame-gap', 900)
    expect(beaconMock).toHaveBeenCalledTimes(1)

    // fullscreen 不受 1.5s 合并限制（旧行为保留）
    rt.reportFullscreen(true)
    expect(beaconMock).toHaveBeenCalledTimes(2)
    payloads = await beaconPayloads()
    expect(payloads[1]).toMatchObject({ kind: 'fullscreen', gap_ms: 0, on: true })

    const snap = rt.snapshot()
    expect(snap.frameGaps.count).toBe(3)
    expect(snap.frameGaps.severeCount).toBe(2)
    expect(snap.frameGaps.byKind?.['frame-gap']).toMatchObject({ count: 2 })
    expect(snap.frameGaps.byKind?.['timer-late']).toMatchObject({ count: 1 })
  })

  it('未采样会话不发送 summary，仅本地累计', () => {
    setUrl('/jobs?perf=1&perf-sample=0')
    const rt = installPerfRuntime()
    expect(rt.sampled).toBe(false)
    fire('longtask', [{ duration: 80, startTime: 1, name: 'self', entryType: 'longtask' }])
    expect(rt.snapshot().longTasks.count).toBe(1)
    expect(rt.flush('manual')).toBe(false)
    expect(beaconMock).not.toHaveBeenCalled()
  })

  it('sendBeacon 不可用时降级为 keepalive fetch（不抛错）', async () => {
    setUrl('/jobs?perf=1&perf-interval=60000')
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true, writable: true })
    const rt = installPerfRuntime()
    expect(rt.support.sendBeacon).toBe(false)
    fire('longtask', [{ duration: 80, startTime: 1, name: 'self', entryType: 'longtask' }])
    // 把 window.fetch 换成可观察的 stub（在 install 之后替换，postPayload 走 window.fetch）
    const posted: string[] = []
    setGlobal('fetch', vi.fn(async (input: unknown) => {
      posted.push(String(input))
      return { status: 200, ok: true } as Response
    }))
    expect(rt.flush('manual')).toBe(true)
    expect(posted).toEqual(['/api/diag/jank'])
  })
})

describe('不支持的性能 API 安全降级', () => {
  it('无 PerformanceObserver：不崩溃，longTasks/LoAF/INP 为 unavailable；其他功能仍可工作', async () => {
    setUrl('/jobs?perf=1')
    setGlobal('PerformanceObserver', undefined)
    const rt = installPerfRuntime()
    expect(rt.enabled).toBe(true)
    expect(rt.support.performanceObserver).toBe(false)
    expect(rt.support.longtask).toBe(false)
    expect(rt.support.longAnimationFrame).toBe(false)
    expect(rt.support.eventTiming).toBe(false)
    expect(fakeObservers).toHaveLength(0)

    const snap = rt.snapshot()
    expect(snap.supported.longtask).toBe(false)
    expect(snap.longTasks.available).toBe(false)
    expect(snap.longTasks.count).toBeNull()
    expect(snap.longTasks.max).toBeNull()
    expect(snap.loaf.available).toBe(false)
    expect(snap.loaf.count).toBeNull()
    expect(snap.inp.status).toBe('unavailable')
    expect(snap.inp.value).toBeNull()

    const res = measureAction('fallback-sync', () => 7)
    expect(res).toBe(7)
    await window.fetch('/api/jobs')
    expect(rt.snapshot().marks.some((m) => m.name === 'fallback-sync:start')).toBe(true)
    expect(rt.snapshot().marks.some((m) => m.name === 'fallback-sync:end')).toBe(true)
    expect(rt.snapshot().measures.some((m) => m.name === 'fallback-sync')).toBe(true)
    expect(rt.snapshot().measures.some((m) => m.name === 'd2x:jobs:list-load')).toBe(true)
  })
})

describe('手动 markAction / measureAction / startAction / endAction', () => {
  it('同步/异步/异常都记录 measure 且错误继续向上抛；元数据脱敏', async () => {
    setUrl('/jobs?perf=1')
    const rt = installPerfRuntime()

    const m = markAction('d2x:manual:foo', { token: 'mark-secret', body: 'body-secret', endpoint: 'jobs-list', note: 'hello' })
    expect(m).not.toBeNull()
    expect(m?.meta).toEqual({ endpoint: 'jobs-list', note: 'hello' })
    expect(markAction('   ')).toBeNull()

    const sync = measureAction('my-sync', () => {
      return 7
    }, { note: 'ok' })
    expect(sync).toBe(7)
    let syncMeasure = rt.snapshot().measures.find((x) => x.name === 'my-sync')
    expect(syncMeasure).toMatchObject({ kind: 'manual', ok: true, meta: { note: 'ok' } })
    expect(syncMeasure?.duration).toBeGreaterThanOrEqual(0)

    const asyncResult = await measureAction('my-async', async () => {
      await new Promise((r) => setTimeout(r, 5))
      return 'done'
    })
    expect(asyncResult).toBe('done')
    expect(rt.snapshot().measures.find((x) => x.name === 'my-async')?.ok).toBe(true)

    expect(() =>
      measureAction('my-throw', () => {
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(rt.snapshot().measures.find((x) => x.name === 'my-throw')).toMatchObject({ ok: false, meta: { error: 'threw' } })

    await expect(
      measureAction('my-reject', async () => {
        await Promise.resolve()
        throw new Error('rejected')
      }),
    ).rejects.toThrow('rejected')
    expect(rt.snapshot().measures.find((x) => x.name === 'my-reject')).toMatchObject({ ok: false, meta: { error: 'rejected' } })

    const token = startAction('span-manual', { component: 'test' })
    expect(token).not.toBeNull()
    expect(endAction(token, { note: 'ended' }, { ok: true })).not.toBeNull()
    syncMeasure = rt.snapshot().measures.find((x) => x.name === 'span-manual')
    expect(syncMeasure).toMatchObject({ ok: true, kind: 'manual', meta: { component: 'test', note: 'ended' } })

    // 只保留白名单：snapshot JSON 中不应出现任何 secret/body/token 值
    const all = JSON.stringify(rt.snapshot())
    expect(all).not.toMatch(/mark-secret|body-secret|token/)
  })

  it('window.__d2xPerf 暴露只读受控 API 且 snapshot 为副本', () => {
    setUrl('/jobs?perf=1')
    const rt = installPerfRuntime()
    const api = window.__d2xPerf
    expect(api).toBeTruthy()
    expect(typeof api?.snapshot).toBe('function')
    expect(typeof api?.config).toBe('function')
    expect(typeof api?.flush).toBe('function')
    expect(typeof api?.markAction).toBe('function')
    expect(typeof api?.measureAction).toBe('function')
    expect(api?.config().sampleRate).toBe(1)
    const s1 = api!.snapshot()
    const s2 = rt.snapshot()
    expect(s1.schema).toBe('data2x.perf.snapshot/v1')
    expect(s2.schema).toBe(s1.schema)
    // 快照副本：改返回值不影响后续
    s1.measures.push({
      name: 'injected',
      startTime: 0,
      duration: 0,
      at: '',
      route: '/',
      kind: 'manual',
      ok: true,
      meta: {},
    })
    expect(api!.snapshot().measures.some((x) => x.name === 'injected')).toBe(false)
    expect(() => {
      'use strict'
      ;(api as unknown as { enabled: boolean }).enabled = false
    }).toThrow()
  })
})

describe('路由钩子（router.beforeEach / afterEach）', () => {
  it('记录 d2x:route:change measure 并更新 route；同一 router 只注册一次', async () => {
    setUrl('/jobs?perf=1')
    const rt = installPerfRuntime()
    const guards: Array<(to: { path: string }, from: { path: string }) => unknown> = []
    const afters: Array<(to: { path: string }, from: { path: string }, failure?: unknown) => unknown> = []
    const fakeRouter = {
      beforeEach(fn: (to: { path: string }, from: { path: string }) => unknown) {
        guards.push(fn)
        return () => {}
      },
      afterEach(fn: (to: { path: string }, from: { path: string }, failure?: unknown) => unknown) {
        afters.push(fn)
        return () => {}
      },
    } as unknown as Router
    installPerfRouter(fakeRouter)
    installPerfRouter(fakeRouter)
    expect(guards).toHaveLength(1)
    expect(afters).toHaveLength(1)

    guards[0]({ path: '/jobs/279' }, { path: '/jobs' })
    expect(rt.snapshot().route).toBe('/jobs/279')
    await afters[0]({ path: '/jobs/279' }, { path: '/jobs' }, undefined)
    const snap = rt.snapshot()
    expect(snap.route).toBe('/jobs/279')
    const measure = snap.measures.find((m) => m.name === 'd2x:route:change')
    expect(measure).toBeTruthy()
    expect(measure).toMatchObject({ kind: 'route', ok: true, route: '/jobs/279', meta: { from: '/jobs', to: '/jobs/279', ok: true } })
    expect(snap.marks.map((m) => m.name)).toContain('d2x:route:change:start')
    expect(snap.marks.map((m) => m.name)).toContain('d2x:route:change:end')
  })
})

describe('uninstall 清理', () => {
  it('释放 observer、恢复 fetch、移除 window.__d2xPerf；可重新安装', () => {
    setUrl('/jobs?perf=1')
    installPerfRuntime()
    expect(window.__d2xPerf).toBeTruthy()
    expect(fakeObservers.length).toBeGreaterThan(0)
    uninstallPerf()
    // 本模块的 3 个 observer（前 3 个）必须全部断开；web-vitals 自建 observer 不在本模块卸载范围内。
    expect(fakeObservers.slice(0, 3).every((o) => o.disconnected)).toBe(true)
    expect(window.fetch).toBe(fetchMock)
    expect(window.__d2xPerf).toBeUndefined()
    expect(snapshotPerf()).toBeNull()

    const again = installPerfRuntime()
    expect(again.enabled).toBe(true)
    expect(window.__d2xPerf).toBeTruthy()
    expect(observeCalls.filter((t) => t === 'longtask')).toHaveLength(2)
    expect(observeCalls.filter((t) => t === 'resource')).toHaveLength(2)
    expect(observeCalls.length).toBeGreaterThanOrEqual(6)
  })
})

// 兼容 unused import 检查：确保 snapshotPerf/flushPerf 被使用
void snapshotPerf
void flushPerf
