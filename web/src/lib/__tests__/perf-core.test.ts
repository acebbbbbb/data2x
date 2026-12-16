import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PERF_CONFIG,
  PerfAggregator,
  buildLegacyJankPayload,
  detectPerfSupport,
  readMemory,
  resolvePerfConfig,
  sanitizeLoafEntry,
  sanitizeLongTaskEntry,
  sanitizeMeta,
  sanitizePathname,
  sanitizeResourceEntry,
  unavailableMemory,
  type PerfSupport,
} from '../perf-core'

function fullSupport(overrides: Partial<PerfSupport> = {}): PerfSupport {
  return {
    performance: true,
    performanceObserver: true,
    longtask: true,
    longAnimationFrame: true,
    eventTiming: true,
    resourceTiming: true,
    memory: true,
    sendBeacon: true,
    ...overrides,
  }
}

function makeAgg(options: { config?: Partial<typeof DEFAULT_PERF_CONFIG>; support?: Partial<PerfSupport>; sampled?: boolean; start?: number } = {}) {
  const clock = { now: options.start ?? 1000 }
  const agg = new PerfAggregator({
    config: { ...DEFAULT_PERF_CONFIG, ...options.config },
    support: fullSupport(options.support),
    sampled: options.sampled ?? true,
    route: '/jobs',
    sessionId: 'test-session',
    configSource: ['default'],
    now: () => clock.now,
  })
  return { agg, clock }
}

describe('resolvePerfConfig 配置 / 开关 / 采样', () => {
  it('默认开启核心采集，默认采样 0.25、详细归因开（仅采样会话落细节）', () => {
    const r = resolvePerfConfig({ search: '', storage: null, random: () => 0.1 })
    expect(r.config.enabled).toBe(true)
    expect(r.config.sampleRate).toBe(0.25)
    expect(r.config.detail).toBe(true)
    expect(r.config.longTaskThresholdMs).toBe(50)
    expect(r.config.frameGapThresholdMs).toBe(50)
    expect(r.config.severeGapMs).toBe(600)
    expect(r.sessionSampled).toBe(true)
    expect(r.source).toEqual(['default'])
  })

  it('采样：random 低于采样比才命中；sampleRate=0 / 关闭时不采样', () => {
    expect(resolvePerfConfig({ search: '', storage: null, random: () => 0.249 }).sessionSampled).toBe(true)
    expect(resolvePerfConfig({ search: '', storage: null, random: () => 0.25 }).sessionSampled).toBe(false)
    expect(resolvePerfConfig({ search: '?perf-sample=0', storage: null }).sessionSampled).toBe(false)
    expect(resolvePerfConfig({ search: '?nojank=1', storage: null }).sessionSampled).toBe(false)
  })

  it('旧开关 ?nojank=1 / 裸 ?nojank 完全关闭，且优先于 perf=1；?nojank=0 不关闭', () => {
    for (const search of ['?nojank=1', '?nojank', '?nojank=true', '?nojank=1&perf=1', '?perf=0']) {
      const r = resolvePerfConfig({ search, storage: null })
      expect(r.config.enabled, search).toBe(false)
      expect(r.sessionSampled, search).toBe(false)
    }
    expect(resolvePerfConfig({ search: '?nojank=0', storage: null }).config.enabled).toBe(true)
  })

  it('?perf=1 强制开启 + 100% 采样 + 详细归因；?perf-sample / ?perf-detail / ?perf-interval 可细调', () => {
    const full = resolvePerfConfig({ search: '?perf=1', storage: null, random: () => 0.99 })
    expect(full.config.enabled).toBe(true)
    expect(full.config.sampleRate).toBe(1)
    expect(full.config.detail).toBe(true)
    expect(full.sessionSampled).toBe(true)
    expect(full.source).toContain('url')

    const tuned = resolvePerfConfig({ search: '?perf=1&perf-sample=0.4&perf-detail=0&perf-interval=1500', storage: null, random: () => 0.39 })
    expect(tuned.config.sampleRate).toBe(0.4)
    expect(tuned.config.detail).toBe(false)
    expect(tuned.config.reportIntervalMs).toBe(1500)
    expect(tuned.sessionSampled).toBe(true)
  })

  it('localStorage 可关闭 / 调采样；URL 覆盖 storage；数值越界被 clamp', () => {
    const store = (values: Record<string, string>) => ({ getItem: (k: string) => values[k] ?? null })
    const off = resolvePerfConfig({ search: '', storage: store({ 'd2x.perf': '0' }) })
    expect(off.config.enabled).toBe(false)
    expect(off.source).toContain('storage')
    const low = resolvePerfConfig({ search: '', storage: store({ 'd2x.perf.sample': '0.1', 'd2x.perf.detail': '0' }) })
    expect(low.config.sampleRate).toBe(0.1)
    expect(low.config.detail).toBe(false)
    expect(resolvePerfConfig({ search: '?perf=1', storage: store({ 'd2x.perf': '0' }) }).config.enabled).toBe(true)
    expect(resolvePerfConfig({ search: '?perf-sample=5', storage: null }).config.sampleRate).toBe(1)
    expect(resolvePerfConfig({ search: '?perf-sample=-1', storage: null }).config.sampleRate).toBe(0)
    expect(resolvePerfConfig({ search: '?perf-interval=10', storage: null }).config.reportIntervalMs).toBe(1000)
  })
})

describe('detectPerfSupport feature detection', () => {
  it('空环境全部 false 且不抛错', () => {
    expect(() => detectPerfSupport({})).not.toThrow()
    expect(detectPerfSupport({})).toEqual({
      performance: false,
      performanceObserver: false,
      longtask: false,
      longAnimationFrame: false,
      eventTiming: false,
      resourceTiming: false,
      memory: false,
      sendBeacon: false,
    })
  })

  it('无 PerformanceObserver / 无 longtask 支持时安全降级', () => {
    const noPo = detectPerfSupport({ performance: { now: () => 1 } })
    expect(noPo.performance).toBe(true)
    expect(noPo.performanceObserver).toBe(false)
    expect(noPo.longtask).toBe(false)
    expect(noPo.longAnimationFrame).toBe(false)
    expect(noPo.eventTiming).toBe(false)

    class PartialObserver {
      static supportedEntryTypes = ['event', 'resource']
    }
    const partial = detectPerfSupport({
      PerformanceObserver: PartialObserver,
      performance: { now: () => 1, getEntriesByType: () => [] },
    })
    expect(partial.performanceObserver).toBe(true)
    expect(partial.longtask).toBe(false)
    expect(partial.longAnimationFrame).toBe(false)
    expect(partial.eventTiming).toBe(true)
    expect(partial.resourceTiming).toBe(true)
    expect(partial.memory).toBe(false)
  })

  it('识别 longtask / long-animation-frame / event / resource / memory / sendBeacon', () => {
    class FullObserver {
      static supportedEntryTypes = ['longtask', 'long-animation-frame', 'event', 'resource']
    }
    const s = detectPerfSupport({
      PerformanceObserver: FullObserver,
      performance: {
        now: () => 1,
        getEntriesByType: () => [],
        memory: { usedJSHeapSize: 10, totalJSHeapSize: 20, jsHeapSizeLimit: 100 },
      },
      navigator: { sendBeacon: () => true },
    })
    expect(s).toEqual({
      performance: true,
      performanceObserver: true,
      longtask: true,
      longAnimationFrame: true,
      eventTiming: true,
      resourceTiming: true,
      memory: true,
      sendBeacon: true,
    })
  })
})

describe('脱敏白名单', () => {
  it('sanitizePathname 去掉 query/hash/userinfo', () => {
    expect(sanitizePathname('https://user:pass@example.test/api/jobs?token=abc#frag')).toBe('/api/jobs')
    expect(sanitizePathname('/runs?limit=50')).toBe('/runs')
    expect(sanitizePathname('')).toBe('/')
  })

  it('sanitizeMeta 丢弃 token/body/sql/Authorization/敏感值，只保留白名单原始值', () => {
    const out = sanitizeMeta({
      token: 'super-secret',
      body: '{"password":"p"}',
      sql: 'SELECT * FROM users',
      Authorization: 'Bearer abcdefghijklmnop',
      password: 'p',
      cookie: 'sid=1',
      ok: true,
      endpoint: 'jobs-list',
      status: 201,
      queryKeys: ['q', 'token', 'limit', 'access_token'],
      note: 'Bearer abcdefghijklmnop',
      method: 'GET',
      nested: { token: 'x' },
    })
    expect(out).toEqual({ ok: true, endpoint: 'jobs-list', status: 201, queryKeys: ['q', 'limit'], method: 'GET' })
    expect(JSON.stringify(out)).not.toMatch(/secret|Bearer|SELECT|password|cookie|token|body|sql/i)
  })

  it('长任务 entry 只保留白名单字段（不保留 token/body/sql）', () => {
    const sample = sanitizeLongTaskEntry(
      { duration: 83.4, startTime: 12.3, name: 'self', entryType: 'longtask', containerType: 'window', token: 'secret-token', body: 'body-secret', sql: 'SELECT * FROM secret' },
      '/jobs?q=secret',
    )
    expect(sample).toEqual({ startTime: 12.3, duration: 83.4, name: 'self', entryType: 'longtask', containerType: 'window', route: '/jobs' })
    expect(JSON.stringify(sample)).not.toMatch(/secret|SELECT|token|body/i)
  })

  it('LoAF entry 的 scripts 摘要不泄露 URL query / body / token', () => {
    const sample = sanitizeLoafEntry(
      {
        duration: 120,
        startTime: 10,
        renderStart: 20,
        styleAndLayoutStart: 30,
        blockingDuration: 60,
        firstUIEventTimestamp: 5,
        token: 'loaf-secret',
        scripts: [
          {
            duration: 40,
            executionStart: 11,
            forcedStyleAndLayoutDuration: 4,
            invoker: 'BUTTON#save.onclick',
            invokerType: 'event-listener',
            sourceFunctionName: 'onSave',
            sourceURL: 'https://app.test/src/main.ts?token=url-secret#frag',
            body: 'body-secret',
          },
        ],
      },
      '/jobs?token=route-secret',
    )
    expect(sample).not.toBeNull()
    expect(sample?.scripts.count).toBe(1)
    expect(sample?.scripts.totalDuration).toBe(40)
    expect(sample?.scripts.longest[0].sourceURL).toBe('/src/main.ts')
    expect(sample?.route).toBe('/jobs')
    expect(sample?.blockingDuration).toBe(60)
    expect(JSON.stringify(sample)).not.toMatch(/secret|body-secret|token=/i)
  })

  it('资源 entry 只留 pathname 与数值；query/token/body 不保留', () => {
    const r = sanitizeResourceEntry({
      name: 'https://cdn.test/assets/app.js?v=1&token=resource-secret',
      initiatorType: 'script',
      startTime: 4.2,
      duration: 13.456,
      transferSize: 100,
      encodedBodySize: 90,
      decodedBodySize: 300,
      body: 'body-secret',
    })
    expect(r?.url).toBe('/assets/app.js')
    expect(r?.kind).toBe('script')
    expect(r?.transferSize).toBe(100)
    expect(JSON.stringify(r)).not.toMatch(/secret|token|\?v=/i)
  })
})

describe('Long Tasks 聚合（50ms 阈值 / 采样 / 不支持降级）', () => {
  it('49.9ms 不计；50ms 起计入 count/max/total；采样会话保留样本与按路由统计', () => {
    const { agg } = makeAgg()
    expect(agg.recordLongTask({ duration: 49.9, startTime: 1, name: 'self' })).toBeNull()
    expect(agg.recordLongTask({ duration: 50, startTime: 2, name: 'self' })).not.toBeNull()
    agg.recordLongTask({ duration: 80.25, startTime: 3, name: 'self', containerType: 'window' })
    agg.setRoute('/runs')
    agg.recordLongTask({ duration: 60, startTime: 4, name: 'self' })
    const snap = agg.buildSnapshot()
    expect(snap.longTasks.available).toBe(true)
    expect(snap.longTasks.supported).toBe(true)
    expect(snap.longTasks.thresholdMs).toBe(50)
    expect(snap.longTasks.count).toBe(3)
    expect(snap.longTasks.max).toBe(80.25)
    expect(snap.longTasks.maxMs).toBe(80.25)
    expect(snap.longTasks.totalMs).toBe(190.25)
    expect(snap.longTasks.samples).toHaveLength(3)
    expect(snap.longTasks.byRoute).toEqual({
      '/jobs': { count: 2, maxMs: 80.25 },
      '/runs': { count: 1, maxMs: 60 },
    })
  })

  it('未采样会话仍累计 count/max，但不保留逐条细节；detail=false 同样不落样本', () => {
    const unsampled = makeAgg({ sampled: false }).agg
    unsampled.recordLongTask({ duration: 70, startTime: 1, name: 'self' })
    unsampled.recordLongTask({ duration: 90, startTime: 2, name: 'self' })
    const a = unsampled.buildSnapshot()
    expect(a.longTasks.count).toBe(2)
    expect(a.longTasks.max).toBe(90)
    expect(a.longTasks.samples).toEqual([])
    expect(a.longTasks.sampleCount).toBe(0)

    const noDetail = makeAgg({ sampled: true, config: { detail: false } }).agg
    noDetail.recordLongTask({ duration: 70, startTime: 1, name: 'self' })
    expect(noDetail.buildSnapshot().longTasks.samples).toEqual([])
  })

  it('阈值可配置（> 阈值）', () => {
    const { agg } = makeAgg({ config: { longTaskThresholdMs: 100 } })
    expect(agg.recordLongTask({ duration: 80, startTime: 1, name: 'self' })).toBeNull()
    expect(agg.recordLongTask({ duration: 120, startTime: 2, name: 'self' })).not.toBeNull()
    expect(agg.buildSnapshot().longTasks.count).toBe(1)
  })

  it('不支持 longtask：不崩溃，available=false 且 count/max/total 为 null（不是伪造 0）', () => {
    const { agg } = makeAgg({ support: { longtask: false } })
    expect(agg.recordLongTask({ duration: 200, startTime: 1, name: 'self' })).toBeNull()
    const snap = agg.buildSnapshot()
    expect(snap.longTasks.supported).toBe(false)
    expect(snap.longTasks.available).toBe(false)
    expect(snap.longTasks.count).toBeNull()
    expect(snap.longTasks.max).toBeNull()
    expect(snap.longTasks.totalMs).toBeNull()
    expect(snap.longTasks.samples).toEqual([])
  })
})

describe('Long Animation Frames 聚合', () => {
  it('累计 count/max/blocking/script 总量，采样会话保留 scripts 摘要', () => {
    const { agg } = makeAgg()
    agg.recordLoaf({
      duration: 110,
      startTime: 10,
      renderStart: 30,
      styleAndLayoutStart: 50,
      blockingDuration: 40,
      scripts: [{ duration: 30, executionStart: 12, invokerType: 'event-listener', invoker: 'BUTTON.onclick', sourceURL: '/src/main.ts' }],
    })
    agg.recordLoaf({
      duration: 210,
      startTime: 300,
      renderStart: 320,
      styleAndLayoutStart: 350,
      blockingDuration: 70,
      scripts: [
        { duration: 100, executionStart: 302, invokerType: 'event-listener', sourceURL: '/src/a.ts?token=secret' },
        { duration: 20, executionStart: 330, invokerType: 'user-callback', sourceURL: '/src/b.ts' },
      ],
    })
    const snap = agg.buildSnapshot()
    expect(snap.loaf.available).toBe(true)
    expect(snap.loaf.count).toBe(2)
    expect(snap.loaf.max).toBe(210)
    expect(snap.loaf.totalMs).toBe(320)
    expect(snap.loaf.blockingMaxMs).toBe(70)
    expect(snap.loaf.blockingTotalMs).toBe(110)
    expect(snap.loaf.scriptTotalMs).toBe(150)
    expect(snap.loaf.samples).toHaveLength(2)
    expect(snap.loaf.samples[1].scripts.count).toBe(2)
    expect(snap.loaf.samples[1].scripts.longest[0].duration).toBe(100)
    expect(snap.loaf.samples[1].scripts.longest[0].sourceURL).toBe('/src/a.ts')
    expect(JSON.stringify(snap.loaf)).not.toMatch(/secret/)
  })

  it('不支持 LoAF：available=false、数值为 null，record 不崩溃', () => {
    const { agg } = makeAgg({ support: { longAnimationFrame: false } })
    expect(agg.recordLoaf({ duration: 100, blockingDuration: 50, scripts: [] })).toBeNull()
    const snap = agg.buildSnapshot()
    expect(snap.loaf.supported).toBe(false)
    expect(snap.loaf.available).toBe(false)
    expect(snap.loaf.count).toBeNull()
    expect(snap.loaf.max).toBeNull()
    expect(snap.loaf.blockingMaxMs).toBeNull()
  })
})

describe('INP / 交互延迟', () => {
  it('不支持 Event Timing：status=unavailable、value/rating/拆分全为 null（不伪造 0）；recordInp 被忽略', () => {
    const { agg } = makeAgg({ support: { eventTiming: false } })
    agg.recordInp({ value: 123 })
    const inp = agg.buildSnapshot().inp
    expect(inp.supported).toBe(false)
    expect(inp.available).toBe(false)
    expect(inp.status).toBe('unavailable')
    expect(inp.value).toBeNull()
    expect(inp.rating).toBeNull()
    expect(inp.inputDelay).toBeNull()
    expect(inp.processingDuration).toBeNull()
    expect(inp.presentationDelay).toBeNull()
  })

  it('支持但尚无交互：status=no-interaction、available=false、value=null', () => {
    const inp = makeAgg().agg.buildSnapshot().inp
    expect(inp.supported).toBe(true)
    expect(inp.available).toBe(false)
    expect(inp.status).toBe('no-interaction')
    expect(inp.value).toBeNull()
    expect(inp.rating).toBeNull()
  })

  it('记录 INP 值/rating/输入-处理-呈现拆分；后续更新取最新值并保留历史', () => {
    const { agg } = makeAgg()
    agg.recordInp({
      value: 148.4,
      rating: 'good',
      inputDelay: 12.3,
      processingDuration: 28.8,
      presentationDelay: 107.3,
      interactionType: 'pointer',
      loadState: 'complete',
      metricId: 'v3-123',
      entriesCount: 3,
    })
    let inp = agg.buildSnapshot().inp
    expect(inp.status).toBe('available')
    expect(inp.available).toBe(true)
    expect(inp.value).toBe(148.4)
    expect(inp.rating).toBe('good')
    expect(inp.inputDelay).toBe(12.3)
    expect(inp.processingDuration).toBe(28.8)
    expect(inp.presentationDelay).toBe(107.3)
    expect(inp.interactionType).toBe('pointer')
    expect(inp.loadState).toBe('complete')
    expect(inp.entries).toBe(3)
    expect(inp.reportCount).toBe(1)
    expect(inp.history).toHaveLength(1)

    agg.recordInp({ value: 640, inputDelay: 300, processingDuration: 200, presentationDelay: 140, interactionType: 'keyboard' })
    inp = agg.buildSnapshot().inp
    expect(inp.value).toBe(640)
    expect(inp.rating).toBe('poor')
    expect(inp.interactionType).toBe('keyboard')
    expect(inp.reportCount).toBe(2)
    expect(inp.history).toHaveLength(2)
  })
})

describe('资源与内存', () => {
  it('资源：不支持时 available=false / count=null / sizes=null；refreshResources 忽略', () => {
    const { agg } = makeAgg({ support: { resourceTiming: false } })
    agg.refreshResources([{ name: '/assets/a.js', initiatorType: 'script', duration: 10, transferSize: 100 }])
    const res = agg.buildSnapshot().resources
    expect(res.supported).toBe(false)
    expect(res.available).toBe(false)
    expect(res.count).toBeNull()
    expect(res.transferSize).toBeNull()
    expect(res.encodedBodySize).toBeNull()
    expect(res.decodedBodySize).toBeNull()
    expect(res.durationMaxMs).toBeNull()
  })

  it('资源：按 initiator/kind 汇总且重复 refresh 不重复计数；慢资源保留 pathname', () => {
    const { agg } = makeAgg()
    const entries = [
      { name: '/api/jobs?token=secret', initiatorType: 'fetch', startTime: 10, duration: 120, transferSize: 5000, encodedBodySize: 4900, decodedBodySize: 20000 },
      { name: '/api/jobs', initiatorType: 'fetch', startTime: 140, duration: 30, transferSize: 1000, encodedBodySize: 900, decodedBodySize: 3000 },
      { name: '/assets/app.js?v=1', initiatorType: 'script', startTime: 2, duration: 42, transferSize: 3000, encodedBodySize: 2900, decodedBodySize: 10000 },
    ]
    agg.refreshResources(entries)
    agg.refreshResources(entries)
    const res = agg.buildSnapshot().resources
    expect(res.available).toBe(true)
    expect(res.count).toBe(3)
    expect(res.transferSize).toBe(9000)
    expect(res.encodedBodySize).toBe(8700)
    expect(res.decodedBodySize).toBe(33000)
    expect(res.durationMaxMs).toBe(120)
    expect(res.byInitiatorType.find((x) => x.initiatorType === 'fetch')).toMatchObject({ count: 2, transferSize: 6000, durationMaxMs: 120 })
    expect(res.byKind.find((x) => x.kind === 'api')).toMatchObject({ count: 2 })
    expect(res.byKind.find((x) => x.kind === 'script')).toMatchObject({ count: 1 })
    expect(res.slowest[0].url).toBe('/api/jobs')
    expect(res.slowest[0].duration).toBe(120)
    expect(JSON.stringify(res)).not.toMatch(/secret|\?v=1/)
  })

  it('内存：不支持时 available=false 且字段为 null（不是 0）；支持时读取真实字节并换算 MB', () => {
    const none = readMemory(undefined)
    expect(none).toEqual(unavailableMemory())
    expect(none.available).toBe(false)
    expect(none.usedJSHeapSize).toBeNull()
    expect(none.usedMB).toBeNull()
    expect(readMemory({}).available).toBe(false)

    const mem = readMemory({
      memory: { usedJSHeapSize: 10 * 1048576, totalJSHeapSize: 20 * 1048576, jsHeapSizeLimit: 1024 * 1048576 },
    })
    expect(mem.available).toBe(true)
    expect(mem.supported).toBe(true)
    expect(mem.usedMB).toBe(10)
    expect(mem.totalMB).toBe(20)
    expect(mem.limitMB).toBe(1024)
    expect(mem.usedJSHeapSize).toBe(10 * 1048576)

    const { agg } = makeAgg()
    const snap = agg.buildSnapshot({ memory: mem })
    expect(snap.memory.usedMB).toBe(10)
    // 未传内存时不能伪造 0
    expect(agg.buildSnapshot().memory).toEqual(unavailableMemory())
    expect(agg.buildSnapshot().memory.usedMB).toBeNull()
  })
})

describe('批量上报（时间窗 / 序号 / 增量 / 采样）', () => {
  it('未采样会话 buildBatch 返回 null；采样会话按窗口增量生成 seq 递增的 batch，空窗返回 null', () => {
    const unsampled = makeAgg({ sampled: false }).agg
    unsampled.recordLongTask({ duration: 80, startTime: 1, name: 'self' })
    expect(unsampled.buildBatch('interval', 5000)).toBeNull()

    const { agg, clock } = makeAgg({ start: 1000 })
    agg.recordLongTask({ duration: 80, startTime: 1, name: 'self' })
    agg.recordLongTask({ duration: 60, startTime: 2, name: 'self' })
    agg.recordLongTask({ duration: 90, startTime: 3, name: 'self' })
    agg.recordInp({ value: 130, rating: 'good', inputDelay: 10, processingDuration: 20, presentationDelay: 100, interactionType: 'pointer' })
    agg.recordMark({ name: 'manual-mark', startTime: 4 })
    agg.recordMeasure({ name: 'manual-measure', startTime: 5, duration: 25, ok: true, meta: { endpoint: 'jobs-list' } })

    const b1 = agg.buildBatch('interval', 12000)
    expect(b1).not.toBeNull()
    expect(b1?.schema).toBe('data2x.perf-summary/v1')
    expect(b1?.kind).toBe('perf-summary')
    expect(b1?.session_id).toBe('test-session')
    expect(b1?.seq).toBe(1)
    expect(b1?.reason).toBe('interval')
    expect(b1?.window.ms).toBe(11000)
    expect(b1?.window.started_at).toBe(new Date(1000).toISOString())
    expect(b1?.window.ended_at).toBe(new Date(12000).toISOString())
    expect(b1?.sample).toEqual({ rate: 0.25, sampled: true, detail: true })
    expect(b1?.long_tasks).toMatchObject({ count: 3, max_ms: 90, total_ms: 230, threshold_ms: 50 })
    expect(b1?.long_tasks.samples).toHaveLength(3)
    expect(b1?.loaf.count).toBe(0)
    expect(b1?.inp).toMatchObject({ value: 130, rating: 'good', input_delay_ms: 10, processing_ms: 20, presentation_ms: 100 })
    expect(b1?.marks_added).toBe(1)
    expect(b1?.measures).toHaveLength(1)
    expect(b1?.measures[0]).toMatchObject({ name: 'manual-measure', duration_ms: 25, ok: true, meta: { endpoint: 'jobs-list' } })
    expect(agg.pending).toBe(false)

    // 同一窗口无新增 → 不再发空 batch
    expect(agg.buildBatch('interval', 13000)).toBeNull()

    // 第二个窗口只带增量
    clock.now = 18000
    agg.recordLongTask({ duration: 120, startTime: 6, name: 'self' })
    const b2 = agg.buildBatch('pagehide', 18000)
    expect(b2?.seq).toBe(2)
    expect(b2?.reason).toBe('pagehide')
    expect(b2?.window.ms).toBe(6000)
    expect(b2?.window.started_at).toBe(new Date(12000).toISOString())
    expect(b2?.long_tasks.count).toBe(1)
    expect(b2?.long_tasks.max_ms).toBe(120)
    expect(b2?.long_tasks.samples).toHaveLength(1)
    expect(b2?.measures).toEqual([])
    // 累计快照仍完整
    expect(agg.buildSnapshot().longTasks.count).toBe(4)
    expect(agg.buildSnapshot().longTasks.max).toBe(120)
    expect(agg.buildSnapshot().counters.batchesBuilt).toBe(2)
  })

  it('资源增量：首窗按全部资源，后续只带新增资源的 count/sizes', () => {
    const { agg } = makeAgg({ start: 500 })
    agg.refreshResources([{ name: '/assets/app.js', initiatorType: 'script', duration: 10, transferSize: 100, encodedBodySize: 90, decodedBodySize: 200 }])
    const b1 = agg.buildBatch('interval', 6000)
    expect(b1?.resources).toMatchObject({ count: 1, transfer_size: 100, encoded_body_size: 90, decoded_body_size: 200, duration_max_ms: 10 })

    agg.refreshResources([
      { name: '/assets/app.js', initiatorType: 'script', duration: 10, transferSize: 100, encodedBodySize: 90, decodedBodySize: 200 },
      { name: '/api/runs?limit=50', initiatorType: 'fetch', duration: 42, transferSize: 800, encodedBodySize: 700, decodedBodySize: 1500 },
    ])
    const b2 = agg.buildBatch('interval', 11000)
    expect(b2?.resources).toMatchObject({ count: 1, transfer_size: 800, encoded_body_size: 700, decoded_body_size: 1500, duration_max_ms: 42 })
    expect(agg.buildSnapshot().resources.count).toBe(2)
  })

  it('未采样 / 关闭时 batch 不生成；detail=false 时 batch 不带 samples', () => {
    const { agg } = makeAgg({ config: { detail: false } })
    agg.recordLongTask({ duration: 70, startTime: 1, name: 'self' })
    const b = agg.buildBatch('manual', 3000)
    expect(b?.long_tasks.samples).toBeUndefined()
    expect(b?.sample.detail).toBe(false)
    expect(b?.measures).toEqual([])

    const disabled = makeAgg({ config: { enabled: false } }).agg
    disabled.recordLongTask({ duration: 70, startTime: 1, name: 'self' })
    expect(disabled.buildBatch('manual', 3000)).toBeNull()
  })

  it('marks/measures 超过上限时淘汰最旧并计数；元数据脱敏', () => {
    const { agg } = makeAgg({ config: { maxMeasures: 3 } })
    for (let i = 0; i < 5; i++) agg.recordMeasure({ name: `m${i}`, startTime: i, duration: i, meta: { token: 'secret', endpoint: 'jobs-list' } })
    const snap = agg.buildSnapshot()
    expect(snap.measures.map((m) => m.name)).toEqual(['m2', 'm3', 'm4'])
    expect(snap.counters.measuresDropped).toBe(2)
    expect(JSON.stringify(snap.measures)).not.toMatch(/secret/)
    expect(snap.measures[0].meta.endpoint).toBe('jobs-list')
  })
})

describe('legacy 卡顿日志兼容字段', () => {
  it('frame-gap 保留旧字段 kind/gap_ms/hidden_ms/route/focus/vis/fullscreen/viewport/dpr/nodes/at，且 route 不带 query', () => {
    const payload = buildLegacyJankPayload({
      kind: 'frame-gap',
      gapMs: 694.4,
      hiddenMs: 12.6,
      focus: true,
      route: '/jobs?q=secret',
      vis: 'visible',
      fullscreen: false,
      viewport: '1440x900',
      dpr: 1,
      nodes: 123,
      at: '2026-01-01T00:00:00.000Z',
      extra: { on: true, body: 'body-secret', token: 'token-secret' },
    }) as Record<string, unknown>
    expect(payload).toMatchObject({
      schema: 'data2x.jank-event/v1',
      kind: 'frame-gap',
      gap_ms: 694,
      hidden_ms: 13,
      focus: true,
      route: '/jobs',
      vis: 'visible',
      fullscreen: false,
      viewport: '1440x900',
      dpr: 1,
      nodes: 123,
      at: '2026-01-01T00:00:00.000Z',
      probe: 'jankwatch-v2',
      on: true,
    })
    expect(JSON.stringify(payload)).not.toMatch(/secret/)
  })

  it('fullscreen 事件 gap=0 且保留 on 标记', () => {
    const payload = buildLegacyJankPayload({
      kind: 'fullscreen',
      gapMs: 0,
      hiddenMs: 0,
      focus: false,
      route: '/runs',
      vis: 'visible',
      fullscreen: true,
      viewport: '390x844',
      dpr: 2,
      nodes: 10,
      extra: { on: true },
    }) as Record<string, unknown>
    expect(payload.kind).toBe('fullscreen')
    expect(payload.gap_ms).toBe(0)
    expect(payload.on).toBe(true)
    expect(payload.fullscreen).toBe(true)
  })
})

describe('frame gap 聚合（新阈值 50ms / severe 仍为 600ms）', () => {
  it('>50ms 记入聚合诊断，>600ms 标记 severe；<=50ms 忽略', () => {
    const { agg, clock } = makeAgg()
    expect(agg.recordFrameGap('frame-gap', 30)).toEqual({ recorded: false, severe: false })
    expect(agg.recordFrameGap('frame-gap', 50)).toEqual({ recorded: false, severe: false })
    expect(agg.recordFrameGap('frame-gap', 80)).toEqual({ recorded: true, severe: false })
    expect(agg.recordFrameGap('timer-late', 700)).toEqual({ recorded: true, severe: true })
    clock.now += 100
    const snap = agg.buildSnapshot()
    expect(snap.frameGaps.available).toBe(true)
    expect(snap.frameGaps.count).toBe(2)
    expect(snap.frameGaps.maxMs).toBe(700)
    expect(snap.frameGaps.severeCount).toBe(1)
    expect(snap.frameGaps.byKind).toEqual({
      'frame-gap': { count: 1, maxMs: 80 },
      'timer-late': { count: 1, maxMs: 700 },
    })
    expect(snap.frameGaps.samples.map((s) => s.kind)).toEqual(['frame-gap', 'timer-late'])
  })

  it('不支持 performance 时 frameGaps available=false、count=null', () => {
    const { agg } = makeAgg({ support: { performance: false } })
    expect(agg.recordFrameGap('frame-gap', 500)).toEqual({ recorded: false, severe: false })
    const fg = agg.buildSnapshot().frameGaps
    expect(fg.available).toBe(false)
    expect(fg.count).toBeNull()
    expect(fg.maxMs).toBeNull()
  })
})

describe('快照形状与只读副本', () => {
  it('snapshot 含 required keys，修改返回数组不影响内部状态', () => {
    const { agg } = makeAgg()
    agg.recordLongTask({ duration: 70, startTime: 1, name: 'self' })
    agg.recordMeasure({ name: 'x', startTime: 2, duration: 5 })
    const snap = agg.buildSnapshot()
    for (const key of ['supported', 'config', 'longTasks', 'loaf', 'inp', 'resources', 'memory', 'marks', 'measures', 'route']) {
      expect(snap).toHaveProperty(key)
    }
    expect(snap.route).toBe('/jobs')
    expect(snap.config.source).toEqual(['default'])
    expect(snap.sampling.sessionSampled).toBe(true)
    snap.longTasks.samples.length = 0
    snap.measures.length = 0
    const again = agg.buildSnapshot()
    expect(again.longTasks.samples).toHaveLength(1)
    expect(again.measures).toHaveLength(1)
  })
})
