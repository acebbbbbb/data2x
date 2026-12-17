/**
 * Round4 R4-PERF-JOBSFORM 公共库（Jobs 2000/5000 mock + JobForm）。
 *
 * 仅新增文件；不改产品源码/他人脚本。与 perf-trace 的 Runs 库（scripts/frontend_perf_round4_lib.mjs）分开。
 * 提供：参数解析、nearest-rank 统计、CDP trace 启停/离线分析、原始 longtask/LoAF/EventTiming 注入脚本、
 *       Jobs mock 数据集与旧/新 API 路由（/api/jobs 全量 + /api/jobs/groups cursor）、JobForm 元数据/任务/deps mock。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import path from 'node:path'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const now = () => Date.now()
export const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)

export function parseArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(
    argv.map((a) => {
      const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
      return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true]
    }),
  )
}

/** nearest-rank P95（n<20 时 P95=max，仅作实验室参考）；median 为常规中位数。 */
export function stats(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return { n: 0, min: null, median: null, p75: null, p95: null, max: null, mean: null, samples: [] }
  const nr = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]
  const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2
  return {
    n: v.length,
    min: round(v[0]),
    median: round(med),
    p75: round(nr(0.75)),
    p95: round(nr(0.95)),
    max: round(v[v.length - 1]),
    mean: round(v.reduce((a, b) => a + b, 0) / v.length),
    samples: v.map((x) => round(x)),
    percentile_method: 'nearest-rank (ceil(p*n)-1); n<20 时 P95=max，仅作实验室参考',
  }
}

export async function raf2(page) {
  try {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))))
  } catch {
    await sleep(32)
  }
}

export async function mark(page, name) {
  try {
    await page.evaluate((n) => performance.mark(n), name)
  } catch {
    /* 页面切换/关闭时忽略 */
  }
}

export async function gotoWithRetry(page, base, routePath, tries = 8) {
  let lastErr = null
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(base + routePath, { waitUntil: 'domcontentloaded', timeout: 45000 })
      return
    } catch (e) {
      lastErr = e
      if (i < tries - 1) await sleep(700)
    }
  }
  throw lastErr
}

/** 依次记录阶段起止（Node 墙钟用于统计；同时在页面打 r4:* mark 供 trace 归因）。 */
export function makePhases(page) {
  const phases = {}
  return {
    phases,
    ps: async (name) => {
      phases[name] = { start: now() }
      await mark(page, `r4:${name}:start`)
    },
    pe: async (name) => {
      if (!phases[name]) phases[name] = { start: now() }
      phases[name].end = now()
      await mark(page, `r4:${name}:end`)
    },
  }
}

// ---------------------------------------------------------------------------
// 浏览器内原始观察器（独立于产品 __d2xPerf，baseline/after 同一口径）
// ---------------------------------------------------------------------------
export const INIT_SCRIPT = `(() => {
  const st = (window.__r4 = { events: [], longTasks: [], loaf: [], errors: [], marks: [] });
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) st.longTasks.push({ startTime: e.startTime, duration: e.duration, name: e.name, entryType: e.entryType });
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        st.loaf.push({
          startTime: e.startTime, duration: e.duration, renderStart: e.renderStart, styleAndLayoutStart: e.styleAndLayoutStart,
          blockingDuration: e.blockingDuration, firstUIEventTimestamp: e.firstUIEventTimestamp,
          scripts: (e.scripts || []).map((s) => ({
            startTime: s.startTime, duration: s.duration, executionStart: s.executionStart, invoker: s.invoker,
            invokerType: s.invokerType, sourceURL: s.sourceURL, sourceFunctionName: s.sourceFunctionName,
            sourceCharPosition: s.sourceCharPosition, forcedStyleAndLayoutDuration: s.forcedStyleAndLayoutDuration,
            pauseDuration: s.pauseDuration,
          })),
        });
      }
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        const t = e.target;
        let tgt = null;
        if (t) tgt = (t.tagName || '') + (t.id ? '#' + t.id : '') + (typeof t.className === 'string' && t.className ? '.' + t.className.split(/\\s+/).slice(0, 2).join('.') : '');
        st.events.push({ name: e.name, entryType: e.entryType, startTime: e.startTime, duration: e.duration, processingStart: e.processingStart, processingEnd: e.processingEnd, interactionId: e.interactionId || 0, target: tgt });
      }
    }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch {}
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) st.marks.push({ name: e.name, startTime: e.startTime }); }).observe({ type: 'mark', buffered: true });
  } catch {}
  window.addEventListener('error', (e) => st.errors.push(String(e.message || e.error || 'error')));
  window.addEventListener('unhandledrejection', (e) => st.errors.push('rejection: ' + String(e.reason)));
})();`

// ---------------------------------------------------------------------------
// CDP Trace 采集 / 离线归因
// ---------------------------------------------------------------------------
export async function startTrace(page) {
  const cdp = await page.context().newCDPSession(page)
  const events = []
  let resolveDone
  const done = new Promise((r) => (resolveDone = r))
  cdp.on('Tracing.dataCollected', (d) => {
    if (d && Array.isArray(d.value)) for (const e of d.value) events.push(e)
  })
  cdp.on('Tracing.tracingComplete', () => resolveDone())
  await cdp.send('Tracing.start', {
    categories: 'devtools.timeline,toplevel,ipc,v8.execute,blink.user_timing,loading,disabled-by-default-v8.compile',
    options: 'record-as-much-as-possible',
  })
  return { cdp, events, done }
}

export async function stopTrace(t) {
  try {
    await t.cdp.send('Tracing.end')
  } catch {}
  await Promise.race([t.done, sleep(15000)])
  try {
    await t.cdp.detach()
  } catch {}
  return t.events
}

export function writeTrace(traceDir, phase, scenarioId, viewportName, rep, rawEvents) {
  mkdirSync(traceDir, { recursive: true })
  const name = `${phase}-${scenarioId}-${viewportName}-r${rep}.trace.json.gz`
  const file = path.join(traceDir, name)
  const payload = Buffer.from(JSON.stringify({ traceEvents: rawEvents }))
  const gz = gzipSync(payload, { level: 6 })
  writeFileSync(file, gz)
  return { name, rel: path.relative(process.cwd(), file).replace(/\\/g, '/'), raw_bytes: payload.length, gz_bytes: gz.length, events: rawEvents.length }
}

const baseName = (u) => String(u || '').split(/[?#]/)[0].split('/').pop() || ''

/**
 * 精简版 CDP trace 归因（沿用 round3 口径）：主线程判定 → 顶层宏任务/微任务检查点（>=50ms）
 * → 逐任务 self-time 分类（script/style_layout/gc/network/other）与 top FunctionCall/EvaluateScript；
 * phase 由页面 `r4:<phase>:start|end` user_timing marks 划定。
 */
export function analyzeTrace(rawEvents, markPrefix = 'r4') {
  if (!Array.isArray(rawEvents) || !rawEvents.length) return { error: 'empty trace', long_tasks: [] }
  const threadName = new Map()
  for (const e of rawEvents) if (e.ph === 'M' && e.name === 'thread_name' && e.args && e.args.name) threadName.set(`${e.pid}:${e.tid}`, e.args.name)
  let mainKey = null
  const prefix = markPrefix + ':'
  const markEv = rawEvents.find((e) => String(e.name || '').startsWith(prefix) && typeof e.ts === 'number')
  if (markEv) mainKey = `${markEv.pid}:${markEv.tid}`
  if (!mainKey) for (const [k, n] of threadName) if (n === 'CrRendererMain') { mainKey = k; break }
  if (!mainKey) {
    const fcSum = new Map()
    for (const e of rawEvents) {
      if (e.ph === 'X' && (e.name === 'FunctionCall' || e.name === 'EventDispatch') && typeof e.dur === 'number') {
        const k = `${e.pid}:${e.tid}`
        fcSum.set(k, (fcSum.get(k) || 0) + e.dur)
      }
    }
    for (const [k, v] of fcSum) if (!mainKey || v > (fcSum.get(mainKey) || 0)) mainKey = k
  }
  if (!mainKey) return { error: 'no main thread events', long_tasks: [] }
  const [mainPid, mainTid] = mainKey.split(':').map(Number)
  const main = rawEvents.filter((e) => e.pid === mainPid && e.tid === mainTid && e.ph === 'X' && typeof e.dur === 'number')
  main.sort((a, b) => a.ts - b.ts || b.dur - a.dur)
  const t0 = main.length ? main[0].ts : 0
  const traceSpanMs = main.length ? (main[main.length - 1].ts + main[main.length - 1].dur - t0) / 1000 : 0
  const rawMarks = rawEvents.filter((e) => String(e.name || '').startsWith(prefix) && (e.cat || '').includes('user_timing'))
  const marks = rawMarks.map((e) => ({ name: e.name, ms: round((e.ts - t0) / 1000) })).sort((a, b) => a.ms - b.ms)
  const phaseBounds = {}
  for (const m of marks) {
    const mm = /^r4:(.+):(start|end)$/.exec(m.name)
    if (!mm) continue
    phaseBounds[mm[1]] = phaseBounds[mm[1]] || {}
    phaseBounds[mm[1]][mm[2]] = m.ms
  }
  const phases = Object.entries(phaseBounds)
    .filter(([, v]) => typeof v.start === 'number' && typeof v.end === 'number')
    .map(([name, v]) => ({ name, start_ms: v.start, end_ms: Math.max(v.end, v.start) }))
    .sort((a, b) => a.start_ms - b.start_ms)
  const phaseOf = (ms) => {
    for (const p of phases) if (ms >= p.start_ms - 1 && ms < p.end_ms + 1) return p.name
    return null
  }
  const hasTCRun = main.some((e) => e.name === 'ThreadControllerImpl::RunTask')
  const taskNames = hasTCRun ? new Set(['ThreadControllerImpl::RunTask', 'BlinkScheduler_PerformMicrotaskCheckpoint']) : new Set(['RunTask', 'ThreadControllerImpl::RunTask', 'BlinkScheduler_PerformMicrotaskCheckpoint'])
  const runTasks = main.filter((e) => taskNames.has(e.name))
  const roots = []
  const stack = []
  for (const rt of runTasks) {
    const end = rt.ts + rt.dur
    while (stack.length && rt.ts >= stack[stack.length - 1].ts + stack[stack.length - 1].dur) stack.pop()
    if (stack.length && end <= stack[stack.length - 1].ts + stack[stack.length - 1].dur) continue
    roots.push(rt)
    stack.push(rt)
  }
  const catOf = (name) => {
    if (/FunctionCall|EvaluateScript|RunMicrotasks|Compile|^v8\.|V8\./i.test(name)) return 'script'
    if (/Layout|UpdateLayoutTree|PrePaint|Paint|Layerize|Composite|Raster|HitTest|Scroll|ScheduleStyle|IntersectionObserver/i.test(name)) return 'style_layout'
    if (/GC|Scavenge|Marking|Sweeping|Finalize/i.test(name)) return 'gc'
    if (/Resource|XHR|Fetch/i.test(name)) return 'network'
    return 'other'
  }
  function selfTimes(evs) {
    const st = []
    const childSum = new Map()
    for (const e of evs) {
      while (st.length && e.ts >= st[st.length - 1].ts + st[st.length - 1].dur) st.pop()
      if (st.length) childSum.set(st[st.length - 1], (childSum.get(st[st.length - 1]) || 0) + e.dur)
      st.push(e)
    }
    return new Map(evs.map((e) => [e, Math.max(0, e.dur - (childSum.get(e) || 0))]))
  }
  const longTasks = []
  const globalFns = new Map()
  const globalUrls = new Map()
  for (const rt of roots) {
    const durMs = rt.dur / 1000
    if (durMs < 50) continue
    const rStart = rt.ts
    const rEnd = rt.ts + rt.dur
    const desc = main.filter((e) => e !== rt && e.ts >= rStart && e.ts + e.dur <= rEnd)
    const self = selfTimes(desc)
    const catMs = { script: 0, style_layout: 0, gc: 0, network: 0, other: 0 }
    const fnAgg = new Map()
    const urlAgg = new Map()
    for (const e of desc) {
      const s = (self.get(e) || 0) / 1000
      const c = catOf(e.name)
      catMs[c] += s
      if (c === 'script' && (e.name === 'FunctionCall' || e.name === 'EvaluateScript')) {
        const d = (e.args && e.args.data) || {}
        const fn = e.name === 'EvaluateScript' ? '(evaluate script)' : d.functionName || '(anonymous)'
        const url = baseName(d.url || '')
        const line = d.lineNumber != null ? d.lineNumber + 1 : null
        const key = `${fn} @ ${url || '?'}:${line || '?'}`
        const cur = fnAgg.get(key) || { key, name: fn, url, line, kind: e.name, self_ms: 0, count: 0 }
        cur.self_ms += s
        cur.count += 1
        fnAgg.set(key, cur)
        if (url) urlAgg.set(url, (urlAgg.get(url) || 0) + s)
      }
    }
    const topFns = [...fnAgg.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 6).map((x) => ({ ...x, self_ms: round(x.self_ms) }))
    for (const f of fnAgg.values()) {
      const cur = globalFns.get(f.key) || { key: f.key, name: f.name, url: f.url, line: f.line, kind: f.kind, self_ms: 0, count: 0 }
      cur.self_ms += f.self_ms
      cur.count += f.count
      globalFns.set(f.key, cur)
    }
    for (const [url, ms] of urlAgg) globalUrls.set(url, (globalUrls.get(url) || 0) + ms)
    longTasks.push({
      start_ms: round((rt.ts - t0) / 1000),
      duration_ms: round(durMs),
      phase: phaseOf((rt.ts - t0) / 1000),
      top: topFns,
      breakdown_ms: Object.fromEntries(Object.entries(catMs).map(([k, v]) => [k, round(v)])),
    })
  }
  longTasks.sort((a, b) => b.duration_ms - a.duration_ms)
  const tracePhase = {}
  for (const p of phases) {
    const lt = longTasks.filter((t) => t.phase === p.name)
    const inside = main.filter((e) => e.ts >= t0 + p.start_ms * 1000 && e.ts + e.dur <= t0 + p.end_ms * 1000)
    const selfIn = selfTimes(inside)
    let script = 0
    let layout = 0
    let gc = 0
    for (const e of inside) {
      const s = (selfIn.get(e) || 0) / 1000
      if (e.name === 'FunctionCall' || e.name === 'EvaluateScript' || /RunMicrotasks/.test(e.name)) script += s
      else if (/Layout|UpdateLayoutTree|PrePaint|Paint|Layerize|Composite/.test(e.name)) layout += s
      else if (/GC|Scavenge|Marking|Sweeping/i.test(e.name)) gc += s
    }
    tracePhase[p.name] = {
      start_ms: p.start_ms,
      end_ms: p.end_ms,
      long_task_count: lt.length,
      long_task_max_ms: lt.length ? round(Math.max(...lt.map((x) => x.duration_ms))) : 0,
      long_task_total_ms: round(lt.reduce((a, x) => a + x.duration_ms, 0)),
      script_self_ms: round(script),
      style_layout_self_ms: round(layout),
      gc_self_ms: round(gc),
    }
  }
  const topFunctions = [...globalFns.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 15).map((x) => ({ ...x, self_ms: round(x.self_ms) }))
  const topUrls = [...globalUrls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([url, ms]) => ({ url, self_ms: round(ms) }))
  return {
    trace_span_ms: round(traceSpanMs),
    main_thread: { pid: mainPid, tid: mainTid, name: threadName.get(mainKey) || null },
    marks,
    phases: tracePhase,
    long_task_count_ge50: longTasks.length,
    long_task_total_ms: round(longTasks.reduce((a, x) => a + x.duration_ms, 0)),
    long_task_max_ms: longTasks.length ? round(Math.max(...longTasks.map((x) => x.duration_ms))) : 0,
    long_tasks: longTasks.slice(0, 25),
    top_functions: topFunctions,
    top_script_urls: topUrls,
  }
}

// ---------------------------------------------------------------------------
// 页面状态采集
// ---------------------------------------------------------------------------
export function compactSnapshot(snap) {
  if (!snap || snap.error) return { error: snap && snap.error ? snap.error : 'snapshot unavailable' }
  return {
    schema: snap.schema,
    enabled: snap.enabled,
    route: snap.route,
    supported: snap.supported || null,
    longTasks: snap.longTasks && { available: snap.longTasks.available, count: snap.longTasks.count, maxMs: snap.longTasks.maxMs, totalMs: snap.longTasks.totalMs, over50: snap.longTasks.over50 },
    loaf: snap.loaf && { available: snap.loaf.available, count: snap.loaf.count, maxMs: snap.loaf.maxMs, totalMs: snap.loaf.totalMs, blockingMaxMs: snap.loaf.blockingMaxMs, blockingTotalMs: snap.loaf.blockingTotalMs },
    inp: snap.inp && { supported: snap.inp.supported, available: snap.inp.available, status: snap.inp.status, value: snap.inp.value, rating: snap.inp.rating, inputDelay: snap.inp.inputDelay, processingDuration: snap.inp.processingDuration, presentationDelay: snap.inp.presentationDelay, interactionType: snap.inp.interactionType, reportCount: snap.inp.reportCount },
    memory: snap.memory && { supported: snap.memory.supported, available: snap.memory.available, usedMB: snap.memory.usedMB, totalMB: snap.memory.totalMB, limitMB: snap.memory.limitMB },
    measures: (snap.measures || []).map((m) => ({ name: m.name, duration_ms: round(m.duration), startTime: round(m.startTime), kind: m.kind, ok: m.ok, meta: m.meta || null })),
  }
}

export async function collectPageState(page) {
  const raw = await page.evaluate(() => {
    let snap = null
    try {
      snap = window.__d2xPerf ? window.__d2xPerf.snapshot() : null
    } catch (e) {
      snap = { error: String(e) }
    }
    const r4 = window.__r4 || { events: [], longTasks: [], loaf: [], errors: [], marks: [] }
    let resources = []
    try {
      resources = performance.getEntriesByType('resource').map((r) => ({ name: r.name, initiatorType: r.initiatorType, startTime: r.startTime, duration: r.duration, transferSize: r.transferSize, decodedBodySize: r.decodedBodySize }))
    } catch {}
    return {
      snap,
      r4,
      resources,
      ua: navigator.userAgent,
      dpr: window.devicePixelRatio,
      viewport: { w: innerWidth, h: innerHeight },
      doc_nodes: document.getElementsByTagName('*').length,
      html_bytes: document.documentElement ? document.documentElement.outerHTML.length : 0,
      url: location.href,
      loaded_scripts: [...document.scripts].map((s) => String(s.src || '')).filter(Boolean).map((u) => u.split('/').pop()),
      loaded_assets: (() => {
        try {
          return performance.getEntriesByType('resource').map((r) => String(r.name || '').split('/').pop()).filter((n) => n && /\.(?:js|css)$/.test(n))
        } catch {
          return []
        }
      })(),
    }
  })
  const snap = raw.snap
  const r4 = raw.r4 || { events: [], longTasks: [], loaf: [], errors: [] }
  const events = (r4.events || []).map((e) => ({
    name: e.name,
    start_ms: round(e.startTime),
    duration_ms: round(e.duration),
    input_delay_ms: round(e.processingStart - e.startTime),
    processing_ms: round(e.processingEnd - e.processingStart),
    presentation_ms: round(e.startTime + e.duration - e.processingEnd),
    interactionId: e.interactionId,
    target: e.target,
  }))
  const interactions = events.filter((e) => e.interactionId)
  let maxInteraction = null
  for (const e of interactions) if (!maxInteraction || e.duration_ms > maxInteraction.duration_ms) maxInteraction = e
  const lt = (r4.longTasks || []).map((l) => ({ start_ms: round(l.startTime), duration_ms: round(l.duration), name: l.name }))
  const loaf = (r4.loaf || []).map((l) => ({
    start_ms: round(l.startTime),
    duration_ms: round(l.duration),
    blocking_ms: round(l.blockingDuration),
    render_start_ms: round(l.renderStart),
    scripts: (l.scripts || []).map((s) => ({ duration_ms: round(s.duration), invoker: s.invoker, invoker_type: s.invokerType, source_url: baseName(s.sourceURL), function_name: s.sourceFunctionName || null, forced_style_layout_ms: round(s.forcedStyleAndLayoutDuration) })),
  }))
  return {
    snapshot: compactSnapshot(snap),
    raw_long_tasks: lt,
    raw_loaf: loaf,
    raw_loaf_summary: {
      count: loaf.length,
      max_ms: loaf.length ? round(Math.max(...loaf.map((x) => x.duration_ms))) : 0,
      blocking_max_ms: loaf.length ? round(Math.max(...loaf.map((x) => x.blocking_ms))) : 0,
      total_ms: round(loaf.reduce((a, x) => a + x.duration_ms, 0)),
    },
    interactions: { count: interactions.length, max: maxInteraction, events },
    errors: r4.errors || [],
    dom_nodes: raw.doc_nodes ?? null,
    html_bytes: raw.html_bytes ?? null,
    dpr: raw.dpr ?? null,
    viewport: raw.viewport || null,
    ua: raw.ua || null,
    url: raw.url || null,
    loaded_scripts: raw.loaded_scripts || [],
    loaded_assets: raw.loaded_assets || [],
    resources_count: (raw.resources || []).length,
    resources_transfer: (raw.resources || []).reduce((a, r) => a + (r.transferSize || 0), 0),
  }
}

// ---------------------------------------------------------------------------
// Jobs mock 数据集 & 路由（旧 /api/jobs 全量 + 新 /api/jobs/groups cursor）
// ---------------------------------------------------------------------------
export function makeJobsDataset(n, seedJobs) {
  const list = Array.isArray(seedJobs) ? seedJobs : []
  const template = list.find((j) => j && Array.isArray(j.tables) && j.tables.length && j.target_conn_id === 3) || list.find((j) => j && Array.isArray(j.tables) && j.tables.length) || list[0] || null
  const kinds = ['订单同步', '库存快照', '客户主数据', '财务对账', '物料主数据']
  const baseId = 900000
  const jobs = []
  for (let i = 0; i < n; i++) {
    const mod = i % 10
    const isParent = mod === 1
    const isKid = mod === 2 || mod === 3 || mod === 4
    const id = baseId + i
    const kind = kinds[i % 5]
    const name = `R4 Mock ${String(i + 1).padStart(4, '0')} ${kind}${isParent ? ' · 总任务' : isKid ? ' · 子任务' : ''}`
    const base = template ? { ...template } : {}
    const tables = isParent ? [] : template && Array.isArray(template.tables) ? template.tables.slice(0, 1).map((t) => ({ ...t })) : []
    jobs.push({
      ...base,
      id,
      name,
      enabled: i % 3 !== 0,
      parent_id: isKid ? baseId + i - (mod - 1) : null,
      tables,
      cron: '',
      created_at: new Date(Date.UTC(2026, 11, 1) - i * 60000).toISOString(),
    })
  }
  return jobs
}

function jobSearchText(j) {
  const tables = Array.isArray(j.tables) ? j.tables : []
  return [j.name, `#${j.id}`, String(j.id), j.target_db || '', ...tables.map((t) => `${t.source_table || ''} ${t.target_table || ''}`)].join(' ').toLowerCase()
}

/** 与 Round3 jobsList.buildJobsView 对齐的 mock 视图构建（用于 /api/jobs/groups 响应）。 */
function buildMockGroupEntries(dataset, params, statuses) {
  const q = String(params.keyword || '').trim().toLowerCase()
  const status = String(params.status || 'all')
  const mode = String(params.mode || 'all')
  const source = params.source_id ? Number(params.source_id) : null
  const sort = String(params.sort || 'default')
  const nonQOk = (j) => {
    if (status === 'enabled' && !j.enabled) return false
    if (status === 'disabled' && j.enabled) return false
    if ((status === 'failed' || status === 'running') && statuses[j.id] !== status) return false
    if (source != null && Number(j.source_conn_id) !== source) return false
    if (mode !== 'all') {
      const tables = Array.isArray(j.tables) ? j.tables : []
      const hasSlice = tables.some((t) => t.load_mode === 'slice')
      if (mode === 'slice' && !hasSlice) return false
      if (mode === 'full' && hasSlice) return false
    }
    return true
  }
  const qOk = (j) => !q || jobSearchText(j).includes(q)
  const kidsByParent = new Map()
  for (const j of dataset) {
    if (j.parent_id != null) {
      const arr = kidsByParent.get(j.parent_id) || []
      arr.push(j)
      kidsByParent.set(j.parent_id, arr)
    }
  }
  const active = !!q || status !== 'all' || source != null || mode !== 'all'
  const groups = []
  let matched = 0
  for (const j of dataset) {
    const allKids = kidsByParent.get(j.id)
    if (!allKids || !allKids.length) continue
    const groupQHit = !q || [j.name, `#${j.id}`, String(j.id)].join(' ').toLowerCase().includes(q)
    const kids = allKids.filter((k) => nonQOk(k) && (groupQHit || qOk(k)))
    if (active && kids.length === 0) continue
    groups.push({ kind: 'group', job: j, kids, _tables: kids.reduce((s, k) => s + (k.tables?.length || 0), 0) })
    matched += kids.length
  }
  const loose = dataset.filter((j) => j.parent_id == null && !kidsByParent.has(j.id) && nonQOk(j) && qOk(j))
  matched += loose.length
  const cmpName = (a, b) => String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()) || b.id - a.id
  if (sort === 'name') {
    groups.sort((a, b) => cmpName(a.job, b.job))
    loose.sort(cmpName)
  } else if (sort === 'tables') {
    groups.sort((a, b) => b._tables - a._tables || cmpName(a.job, b.job))
    loose.sort((a, b) => (b.tables?.length || 0) - (a.tables?.length || 0) || cmpName(a, b))
  } else {
    groups.sort((a, b) => b.job.id - a.job.id)
    loose.sort((a, b) => b.id - a.id)
  }
  const entries = [
    ...groups.map((g) => ({ kind: 'group', job: g.job, kids: g.kids })),
    ...loose.map((j) => ({ kind: 'job', job: j })),
  ]
  return { entries, matched }
}

/**
 * 挂载 Jobs mock 路由：GET /api/jobs（旧全量）与 GET /api/jobs/groups（新 cursor envelope）。
 * state.requests 记录归一化请求与返回条数，供首屏 API 请求数/响应条数指标使用。
 * state.statuses 可选 job_id→failed/running（默认空）。
 */
export async function attachJobsMocks(page, dataset, state = {}) {
  state.requests = state.requests || []
  state.statuses = state.statuses || {}
  const sortedForLegacy = [...dataset].sort((a, b) => b.id - a.id)
  await page.route(/\/api\/jobs(\?|$)/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const u = new URL(route.request().url())
    state.requests.push({ at: Date.now(), endpoint: 'jobs-legacy', method: 'GET', path: '/api/jobs', query: Object.fromEntries(u.searchParams.entries()), status: 200, returned_items: sortedForLegacy.length, returned_entries: null })
    return route.fulfill({ json: sortedForLegacy })
  })
  await page.route(/\/api\/jobs\/groups(\?|$)/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const u = new URL(route.request().url())
    const params = Object.fromEntries(u.searchParams.entries())
    const limit = Math.min(100, Math.max(1, Number(params.limit || 50)))
    const sig = JSON.stringify({ keyword: params.keyword || '', status: params.status || 'all', source_id: params.source_id || '', mode: params.mode || 'all', sort: params.sort || 'default', limit })
    let offset = 0
    if (params.cursor) {
      try {
        const c = JSON.parse(Buffer.from(String(params.cursor).replace(/^r4c\./, ''), 'base64url').toString('utf8'))
        if (c.sig !== sig) {
          state.requests.push({ at: Date.now(), endpoint: 'jobs-groups', method: 'GET', path: '/api/jobs/groups', query: params, status: 400, error: 'cursor fingerprint mismatch' })
          return route.fulfill({ status: 400, json: { error: 'cursor fingerprint mismatch' } })
        }
        offset = Number(c.offset) || 0
      } catch {
        return route.fulfill({ status: 400, json: { error: 'bad cursor' } })
      }
    }
    const { entries, matched } = buildMockGroupEntries(dataset, params, state.statuses || {})
    const slice = entries.slice(offset, offset + limit)
    const hasMore = offset + limit < entries.length
    const nextCursor = hasMore ? 'r4c.' + Buffer.from(JSON.stringify({ offset: offset + limit, sig })).toString('base64url') : null
    const counts = { groups: entries.filter((e) => e.kind === 'group').length, loose: entries.filter((e) => e.kind === 'job').length, entries: entries.length }
    const stats = { tasks: dataset.length, enabled: dataset.filter((j) => j.enabled).length, failed: 0, running: 0 }
    state.requests.push({ at: Date.now(), endpoint: 'jobs-groups', method: 'GET', path: '/api/jobs/groups', query: params, status: 200, returned_items: slice.length, returned_entries: entries.length, has_more: hasMore, next_cursor_present: !!nextCursor, total: entries.length, matched_tasks: matched })
    return route.fulfill({ json: { items: slice, limit, has_more: hasMore, next_cursor: nextCursor, total: entries.length, matched_tasks: matched, counts, stats } })
  })
}

// ---------------------------------------------------------------------------
// JobForm / Doris 元数据 mock（沿用 round3 结构）
// ---------------------------------------------------------------------------
export function makeMetadataMock(opts = {}) {
  const tableCount = opts.tableCount || 2500
  const targetTables = Array.from({ length: tableCount }, (_, i) => ({ schema: 'warehouses', name: `T_${String(i + 1).padStart(4, '0')}`, kind: 'TABLE', rows: 100 + i }))
  const altTables = Array.from({ length: 120 }, (_, i) => ({ schema: 'warehouses2', name: `U_${String(i + 1).padStart(4, '0')}`, kind: 'TABLE', rows: 10 + i }))
  const fakeDoris = { id: 999, name: 'QA Doris 2 (mock)', kind: 'doris', host: 'mock-doris', port: 9030, database: 'warehouses2', user: 'mock' }
  const reqs = { tables: [], schemas: [], columns: 0 }
  async function attach(page, realConns) {
    const conns = [...(Array.isArray(realConns) ? realConns : []), fakeDoris]
    await page.route('**/api/connections', async (route) => {
      if (route.request().method() !== 'GET') return route.continue()
      return route.fulfill({ json: conns })
    })
    await page.route(/\/api\/connections\/(\d+)\/schemas(\?|$)/, (route) => {
      const m = route.request().url().match(/connections\/(\d+)\/schemas(\?|$)/)
      const id = m ? Number(m[1]) : 0
      reqs.schemas.push(id)
      return route.fulfill({ json: id === 3 ? ['warehouses', 'ALT_DB'] : id === 999 ? ['warehouses2'] : ['SAPHANADB'] })
    })
    await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables(\?|$)/, async (route) => {
      let u
      try {
        u = new URL(route.request().url())
      } catch {
        return route.continue()
      }
      const m = u.pathname.match(/connections\/(\d+)\/schemas\/([^/]+)\/tables$/)
      if (!m) return route.continue()
      const cid = Number(m[1])
      const schema = decodeURIComponent(m[2])
      const q = (u.searchParams.get('q') || '').trim().toUpperCase()
      const offset = Number(u.searchParams.get('offset') || 0)
      const limit = Number(u.searchParams.get('limit') || 30)
      reqs.tables.push({ cid, schema, q, offset, limit })
      const list = cid === 999 || schema === 'warehouses2' ? altTables : targetTables
      const hit = q ? list.filter((t) => t.name.toUpperCase().includes(q)) : list
      return route.fulfill({ json: { total: hit.length, items: hit.slice(offset, offset + limit) } })
    })
    await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables\/[^/]+\/columns$/, (route) => {
      reqs.columns += 1
      return route.fulfill({ json: [{ name: 'MANDT' }, { name: 'MATNR' }] })
    })
    await page.route('**/api/jobs/column-map', (route) =>
      route.fulfill({
        json: {
          columns: [
            { name: 'MANDT', source_type: 'NVARCHAR(3)', doris_type: 'VARCHAR(3)', nullable: false, key: true },
            { name: 'MATNR', source_type: 'NVARCHAR(18)', doris_type: 'VARCHAR(18)', nullable: false, key: true },
            { name: 'WERKS', source_type: 'NVARCHAR(4)', doris_type: 'VARCHAR(4)', nullable: true, key: false },
          ],
          key_columns: ['MANDT'],
        },
      }),
    )
  }
  return { attach, reqs, targetTables, altTables, fakeDoris }
}

/**
 * JobForm mock：任务详情 GET/PUT、全量任务清单 GET /api/jobs（依赖选择器）、deps GET/PUT（可延迟/首次失败）、元数据。
 * log: {requests:[], depsPuts:[], jobPuts:[], jobGets:0, depsGets:0, depsFailRemaining}
 */
export async function attachJobFormMocks(page, cfg, log = {}) {
  const { job, allJobs, realConns, depsUpstream = [], depsDelayMs = 0, depsFailTimes = 0, meta = makeMetadataMock() } = cfg
  log.requests = log.requests || []
  log.depsPuts = log.depsPuts || []
  log.jobPuts = log.jobPuts || []
  log.jobGets = log.jobGets || 0
  log.depsGets = log.depsGets || 0
  log.depsFailRemaining = depsFailTimes
  let currentJob = { ...job }
  let upstream = [...depsUpstream]
  await meta.attach(page, realConns)

  await page.route(/\/api\/jobs(\?|$)/, async (route) => {
    const req = route.request()
    if (req.method() === 'GET') {
      log.requests.push({ method: 'GET', path: '/api/jobs', status: 200, items: allJobs.length })
      return route.fulfill({ json: allJobs })
    }
    if (req.method() === 'POST') {
      let body = null
      try {
        body = req.postDataJSON()
      } catch {}
      log.requests.push({ method: 'POST', path: '/api/jobs', status: 200 })
      return route.fulfill({ json: { ...currentJob, ...(body || {}), id: currentJob.id + 1 } })
    }
    return route.continue()
  })
  await page.route(/\/api\/jobs\/\d+\/deps$/, async (route) => {
    const req = route.request()
    const m = req.url().match(/\/api\/jobs\/(\d+)\/deps$/)
    const id = m ? Number(m[1]) : job.id
    if (req.method() === 'GET') {
      log.depsGets += 1
      if (depsDelayMs) await sleep(depsDelayMs)
      const ups = upstream.map((uid) => {
        const c = allJobs.find((x) => x.id === uid)
        return { id: uid, name: c ? c.name : `上游任务 #${uid}`, last_status: null, last_at: null }
      })
      log.requests.push({ method: 'GET', path: `/api/jobs/${id}/deps`, status: 200, upstream: upstream.length, delay_ms: depsDelayMs })
      return route.fulfill({ json: { job_id: id, upstream: ups, downstream: [] } })
    }
    if (req.method() === 'PUT') {
      let body = null
      try {
        body = req.postDataJSON()
      } catch {
        body = null
      }
      const target = body && Array.isArray(body.upstream) ? body.upstream.map(Number) : []
      log.depsPuts.push({ target, attempt: log.depsPuts.length + 1 })
      if (log.depsFailRemaining > 0) {
        log.depsFailRemaining -= 1
        log.requests.push({ method: 'PUT', path: `/api/jobs/${id}/deps`, status: 500, attempt: log.depsPuts.length, injected_failure: true })
        return route.fulfill({ status: 500, json: { error: 'mock dependency save failed (R4)' } })
      }
      upstream = target
      log.requests.push({ method: 'PUT', path: `/api/jobs/${id}/deps`, status: 200, attempt: log.depsPuts.length, upstream: target.length })
      return route.fulfill({ json: { ok: true } })
    }
    return route.continue()
  })
  await page.route(/\/api\/jobs\/\d+$/, async (route) => {
    const req = route.request()
    const m = req.url().match(/\/api\/jobs\/(\d+)$/)
    const id = m ? Number(m[1]) : job.id
    if (req.method() === 'GET') {
      log.jobGets += 1
      log.requests.push({ method: 'GET', path: `/api/jobs/${id}`, status: 200 })
      return route.fulfill({ json: currentJob })
    }
    if (req.method() === 'PUT') {
      let body = null
      try {
        body = req.postDataJSON()
      } catch {
        body = null
      }
      log.jobPuts.push({ id, name: body && body.name ? body.name : null })
      currentJob = { ...currentJob, ...(body && typeof body === 'object' ? body : {}), id }
      log.requests.push({ method: 'PUT', path: `/api/jobs/${id}`, status: 200 })
      return route.fulfill({ json: currentJob })
    }
    return route.continue()
  })
  return { log, meta }
}
