// Round4 shared perf trace / CPU profile / Event Timing helpers (extracted from round3 script; r4: marks + __r4 observer).
const basename = (u) => String(u || '').split(/[?#]/)[0].split('/').pop() || ''
const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
        if (t) {
          tgt = (t.tagName || '') + (t.id ? '#' + t.id : '') + (typeof t.className === 'string' && t.className ? '.' + t.className.split(/\\s+/).slice(0, 2).join('.') : '');
        }
        st.events.push({
          name: e.name, entryType: e.entryType, startTime: e.startTime, duration: e.duration,
          processingStart: e.processingStart, processingEnd: e.processingEnd,
          interactionId: e.interactionId || 0, target: tgt,
        });
      }
    }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch {}
  window.addEventListener('error', (e) => st.errors.push(String(e.message || e.error || 'error')));
  window.addEventListener('unhandledrejection', (e) => st.errors.push('rejection: ' + String(e.reason)));
})();`

// ---------------------------------------------------------------------------
// CDP Trace 采集 / 归因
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

// CDP CPU Profiler：弥补 trace 中 RunMicrotasks 内缺少 FunctionCall 的归因盲区（Vue 调度 flush / JSON.parse / 计算等）
export async function startProfiler(page) {
  try {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.setSamplingInterval', { interval: 1000 })
    await cdp.send('Profiler.start')
    return { cdp, profile: null }
  } catch {
    return null
  }
}
export async function stopProfiler(p) {
  if (!p) return null
  try {
    const r = await p.cdp.send('Profiler.stop')
    p.profile = r && r.profile ? r.profile : null
  } catch {
    p.profile = null
  }
  try { await p.cdp.send('Profiler.disable') } catch {}
  try { await p.cdp.detach() } catch {}
  return p.profile
}
/** 把 V8 CPU Profile 聚合为 self/inclusive ms，并按 trace 的 r4: phase marks 拆分到阶段。 */
export function analyzeProfile(profile, rawMarks) {
  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) return null
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]))
  const parent = new Map()
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id)
  const keyOf = (n) => {
    const cf = n.callFrame || {}
    const url = basename(cf.url || '')
    const fn = cf.functionName || '(anonymous)'
    const line = typeof cf.lineNumber === 'number' && cf.lineNumber >= 0 ? cf.lineNumber + 1 : '?'
    return { key: `${fn} @ ${url || '?'}:${line}`, fn, url, line }
  }
  const selfByNode = new Map()
  const sampleTimes = []
  let ts = profile.startTime || 0
  for (let i = 0; i < profile.samples.length; i++) {
    const dt = profile.timeDeltas && profile.timeDeltas[i] != null ? profile.timeDeltas[i] : 0
    ts += dt
    sampleTimes.push(ts)
    const id = profile.samples[i]
    selfByNode.set(id, (selfByNode.get(id) || 0) + dt)
  }
  // 阶段（trace marks 绝对 µs 时钟）
  const marks = {}
  for (const m of rawMarks || []) {
    const mm = /^r4:(.+):(start|end)$/.exec(String(m.name || ''))
    if (mm) {
      marks[mm[1]] = marks[mm[1]] || {}
      marks[mm[1]][mm[2]] = m.ts
    }
  }
  const phases = Object.entries(marks)
    .filter(([, v]) => typeof v.start === 'number' && typeof v.end === 'number')
    .map(([name, v]) => ({ name, start: v.start, end: v.end }))
  const phaseSamples = {}
  if (phases.length) {
    for (const p of phases) phaseSamples[p.name] = { self: new Map(), total: 0, idle: 0, ts0: ts }
    for (let i = 0; i < profile.samples.length; i++) {
      const t = sampleTimes[i]
      const p = phases.find((x) => t >= x.start && t <= x.end)
      if (!p) continue
      const n = nodes.get(profile.samples[i])
      const dt = (profile.timeDeltas && profile.timeDeltas[i]) || 0
      const fn = n && n.callFrame ? n.callFrame.functionName || '' : ''
      if (fn === '(idle)' || fn === '(program)') {
        if (fn === '(idle)') phaseSamples[p.name].idle += dt
        continue
      }
      phaseSamples[p.name].total += dt
      phaseSamples[p.name].self.set(profile.samples[i], (phaseSamples[p.name].self.get(profile.samples[i]) || 0) + dt)
    }
  }
  const agg = (selfMap) => {
    const m = new Map()
    for (const [id, dt] of selfMap) {
      const n = nodes.get(id)
      if (!n) continue
      const k = keyOf(n)
      if (k.fn === '(idle)' || k.fn === '(program)' || k.fn === '(root)') continue
      const cur = m.get(k.key) || { key: k.key, function_name: k.fn, url: k.url, line: k.line, self_ms: 0, count: 0 }
      cur.self_ms += dt / 1000
      cur.count += 1
      m.set(k.key, cur)
    }
    return [...m.values()].sort((a, b) => b.self_ms - a.self_ms).map((x) => ({ ...x, self_ms: round(x.self_ms) }))
  }
  // inclusive: 每个样本时间向所有祖先累加
  const inclByNode = new Map()
  for (const [id, dt] of selfByNode) {
    let cur = id
    let guard = 0
    while (cur != null && guard++ < 200) {
      inclByNode.set(cur, (inclByNode.get(cur) || 0) + dt)
      cur = parent.get(cur)
    }
  }
  const incl = agg(inclByNode).slice(0, 25)
  const self = agg(selfByNode).slice(0, 25)
  const phaseOut = {}
  for (const [name, v] of Object.entries(phaseSamples)) {
    phaseOut[name] = {
      sampled_busy_ms: round(v.total / 1000),
      sampled_idle_ms: round(v.idle / 1000),
      top_self: agg(v.self).slice(0, 8),
    }
  }
  return {
    sample_count: profile.samples.length,
    duration_ms: round(((profile.endTime || ts) - (profile.startTime || 0)) / 1000),
    top_self: self,
    top_inclusive: incl,
    by_phase: phaseOut,
    clock_note: 'samples 时间戳 = profile.startTime + 累计 timeDeltas（µs，V8 单调时钟），与 trace r4: marks 同源；若不匹配 by_phase 为空。',
  }
}

export function analyzeTrace(rawEvents) {
  if (!Array.isArray(rawEvents) || !rawEvents.length) return { error: 'empty trace', long_tasks: [] }
  // thread names
  const threadName = new Map()
  for (const e of rawEvents) if (e.ph === 'M' && e.name === 'thread_name' && e.args && e.args.name) threadName.set(`${e.pid}:${e.tid}`, e.args.name)
  // 主线程 = 发出 r4: user_timing marks 的线程；兜底取 CrRendererMain / FunctionCall 最多的线程。
  // 注意：不能按 RunTask 总时长最大来选——Edge 的 renderer 会有多个工作线程（大 sum 但非主线程）。
  let mainKey = null
  const markEv = rawEvents.find((e) => String(e.name || '').startsWith('r4:') && typeof e.ts === 'number')
  if (markEv) mainKey = `${markEv.pid}:${markEv.tid}`
  if (!mainKey) {
    for (const [k, n] of threadName) if (n === 'CrRendererMain') { mainKey = k; break }
  }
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
  // marks
  const rawMarks = rawEvents.filter((e) => String(e.name || '').startsWith('r4:') && (e.cat || '').includes('user_timing'))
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
  // 顶层宏任务 + 微任务检查点都是 Long Tasks API 统计对象：
  // Chromium/Edge trace 的宏任务名是 ThreadControllerImpl::RunTask（toplevel 类别）；
  // 大块同步 JS（Vue scheduler flush / JSON.parse 后处理等）跑在微任务里，表现为
  // BlinkScheduler_PerformMicrotaskCheckpoint + RunMicrotasks（可达数秒～十几秒），必须单列为 root。
  const hasTCRun = main.some((e) => e.name === 'ThreadControllerImpl::RunTask')
  const taskNames = hasTCRun ? new Set(['ThreadControllerImpl::RunTask', 'BlinkScheduler_PerformMicrotaskCheckpoint']) : new Set(['RunTask', 'ThreadControllerImpl::RunTask', 'BlinkScheduler_PerformMicrotaskCheckpoint'])
  const runTasks = main.filter((e) => taskNames.has(e.name))
  const roots = []
  const stack = []
  for (const rt of runTasks) {
    const end = rt.ts + rt.dur
    while (stack.length && rt.ts >= stack[stack.length - 1].ts + stack[stack.length - 1].dur) stack.pop()
    if (stack.length && end <= stack[stack.length - 1].ts + stack[stack.length - 1].dur) continue // nested
    roots.push(rt)
    stack.push(rt)
  }
  // per-task exclusive-time analysis
  const catOf = (name) => {
    if (/FunctionCall|EvaluateScript|RunMicrotasks|Compile|^v8\.|V8\./i.test(name)) return 'script'
    if (/Layout|UpdateLayoutTree|PrePaint|Paint|Layerize|Composite|Raster|HitTest|Scroll|ScheduleStyle|IntersectionObserver/i.test(name)) return 'style_layout'
    if (/GC|Scavenge|Marking|Sweeping|Finalize/i.test(name)) return 'gc'
    if (/Resource|XHR|Fetch/i.test(name)) return 'network'
    return 'other'
  }
  function exclusive(evs) {
    // evs sorted ts asc, dur desc
    const out = []
    const st = []
    for (const e of evs) {
      const end = e.ts + e.dur
      while (st.length && e.ts >= st[st.length - 1].e.ts + st[st.length - 1].e.dur) st.pop()
      if (st.length) st[st.length - 1].childDur += e.dur
      st.push({ e, childDur: 0 })
    }
    // second pass compute self
    const stack2 = []
    for (const e of evs) {
      const end = e.ts + e.dur
      while (stack2.length && e.ts >= stack2[stack2.length - 1].end) stack2.pop()
      const parent = stack2.length ? stack2[stack2.length - 1] : null
      const self = Math.max(0, e.dur - (e.__childDur || 0))
      stack2.push({ end })
      // compute child sum from direct children via separate accumulation
      out.push(e)
    }
    return out
  }
  // 通用：在容器内计算直接子事件时长和 → self 时间
  function selfTimes(evs) {
    const st = []
    const childSum = new Map()
    for (const e of evs) {
      const end = e.ts + e.dur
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
    // main already sorted ts asc, dur desc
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
        const url = basename(d.url || (e.args && e.args.data && e.args.data.url) || '')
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
  // phase aggregates from trace long tasks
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
  const topUrls = [...urlAggEntries(globalUrls)].slice(0, 10)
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
function* urlAggEntries(m) {
  const arr = [...m.entries()]
  arr.sort((a, b) => b[1] - a[1])
  for (const [url, ms] of arr) yield { url, self_ms: round(ms) }
}

// ---------------------------------------------------------------------------
// 页面/交互辅助
// ---------------------------------------------------------------------------
