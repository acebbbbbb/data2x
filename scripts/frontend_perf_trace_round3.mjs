#!/usr/bin/env node
/**
 * DATA2X PERF-01 Round 3 — 真实交互性能基线 / 修复后对比采集（仅新增补充证据，不改旧脚本/产品源码）。
 *
 * 与 scripts/frontend_performance.mjs 的区别（对应整改任务书 §4.2）：
 *   - 每个场景 warmup 1 次 + measured N 次（默认 3），每次全新 browser context（冷缓存）；
 *   - INP/Event Timing 由真实业务交互触发：键入任务搜索词、切换状态筛选、点击「编辑」打开任务表单、
 *     在目标表 picker 键入 T_18 并选择建议、切换目标连接、改名保存、Runs 历史翻页/搜索/状态筛选；
 *     不用「点标题」制造无意义样本；
 *   - 每个场景输出 n / median / P75 / P95 / max（P75/P95 为 nearest-rank；n=3 时 P95=max，仅参考）；
 *   - 每个 measured 样本存一份 CDP Performance Trace（devtools.timeline / v8.execute / blink.user_timing），
 *     gzip 存到 docs/audit/frontend-perf-traces-round3/，并在报告中给出长任务 → 脚本函数/URL 的归因摘要；
 *   - 同时采集 window.__d2xPerf.snapshot()（longTasks / LoAF / INP / measures / resources / memory）、
 *     Event Timing 原始交互、自己观测到的 longtask / LoAF、以及 Node 侧请求瀑布（API 串行/并行）；
 *   - 真实 QA 数据与 Mock 数据在场景/data_source 与报告中分开标注；不声称真实 GPU（headless 软件渲染）。
 *
 * 用法：
 *   node scripts/frontend_perf_trace_round3.mjs --phase=baseline
 *   node scripts/frontend_perf_trace_round3.mjs --phase=after --compare=docs/audit/frontend-perf-baseline-round3-final.json
 * 参数：--phase=baseline|after --runs=3 --warmup=1 --only=id,id --base=http://127.0.0.1:18877
 *       --out=<json> --traces=<dir> --no-trace --compare=<baseline json>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import path from 'node:path'
import {
  loadPlaywright,
  collectSourceState,
  sourceReportFields,
  collectEnvironment,
  collectServedFrontend,
  collectLocalWebDist,
  compareServedToLocal,
  commandInfo,
  EVIDENCE_OUTPUT_EXCLUDES,
} from './lib/audit-meta.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
    return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true]
  }),
)
const BASE = String(args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '')
const PHASE = String(args.phase || 'baseline').toLowerCase()
if (!['baseline', 'after'].includes(PHASE)) {
  console.error('--phase 只能是 baseline 或 after')
  process.exit(2)
}
const REPO = process.cwd()
const OUT = path.resolve(String(args.out || `docs/audit/frontend-perf-${PHASE}-round3-final.json`))
const TRACE_DIR = path.resolve(String(args.traces || 'docs/audit/frontend-perf-traces-round3'))
const MEASURED_RUNS = Math.max(1, Number(args.runs ?? 3))
const WARMUP_RUNS = Math.max(0, Number(args.warmup ?? 1))
const NO_TRACE = !!args['no-trace']
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const COMPARE_PATH = args.compare ? path.resolve(String(args.compare)) : null
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
const now = () => Date.now()

// ---------------------------------------------------------------------------
// QA API 种子 / 临时任务（与旧脚本等价，独立实现避免修改旧文件）
// ---------------------------------------------------------------------------
async function api(method, pathname, body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${String(text).slice(0, 200)}`)
  return data
}
const stripQuery = (u) => {
  try {
    const x = new URL(u)
    return x.pathname
  } catch {
    return String(u || '').split('?')[0]
  }
}
const basename = (u) => String(u || '').split(/[?#]/)[0].split('/').pop() || ''

function toPayload(j, name) {
  return {
    name,
    source_conn_id: j.source_conn_id,
    target_conn_id: j.target_conn_id,
    target_db: j.target_db,
    cron: j.cron || '',
    enabled: false,
    parallelism: j.parallelism || 4,
    verify_rows: !!j.verify_rows,
    truncate_before: !!j.truncate_before,
    notify: null,
    sla_minutes: 0,
    alert_after_fails: 3,
    tables: (j.tables || []).map((t) => ({
      source_schema: t.source_schema,
      source_table: t.source_table,
      target_table: t.target_table,
      columns: t.columns || [],
      all_columns: !!t.all_columns,
      create_table: t.create_table !== false,
      where_condition: t.where_condition || null,
      load_mode: t.load_mode || 'full',
      slice_column: t.slice_column || null,
      slice_days: t.slice_days || 2,
      delete_before: !!t.delete_before,
      link_table: t.link_table || null,
      link_col: t.link_col || null,
      link_self: t.link_self || null,
      extra_cols: t.extra_cols || [],
    })),
  }
}
function pickBase(jobs, preferredId) {
  const list = Array.isArray(jobs) ? jobs : []
  if (preferredId) {
    const j = list.find((x) => x && x.id === preferredId && Array.isArray(x.tables) && x.tables.length)
    if (j) return j
  }
  const stable = list.filter((j) => j && !/^(?:qa_|perf_|tmp_)|qa_perf|qa_r3/i.test(String(j.name || '')))
  const withTable = stable.filter((j) => Array.isArray(j.tables) && j.tables.length)
  return withTable.find((j) => j.target_conn_id === 3) || withTable[0] || stable[0] || list[0]
}
async function createTempJob(seedJobs, tag) {
  let lastErr = null
  for (let attempt = 0; attempt < 5; attempt++) {
    let live = null
    try {
      const r = await api('GET', '/api/jobs')
      live = Array.isArray(r) ? r : Array.isArray(r && r.items) ? r.items : null
    } catch {}
    // 固定优先用真实 QA 种子任务 #279（补·ACDOCA 2021-05，source 6 → Doris 3）做模板，
    // 避免其它 agent 临时任务/排序变化导致 baseline/after 临时任务形状（源连接/表）不同。
    const base = pickBase(live && live.length ? live : seedJobs, 279)
    if (!base) break
    try {
      const detail = await api('GET', `/api/jobs/${base.id}`)
      const draft = Array.isArray(detail.tables) && detail.tables.length ? detail : {
        ...detail,
        target_conn_id: 3,
        target_db: 'warehouses',
        tables: [{ source_schema: 'SAPHANADB', source_table: 'ACDOCA', target_table: 'ACDOCA', columns: [], all_columns: true, create_table: true }],
      }
      const name = `qa_r3_${tag}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
      const created = await api('POST', '/api/jobs', toPayload(draft, name))
      if (created && typeof created.id === 'number') return { id: created.id, name, base_id: base.id }
    } catch (e) {
      lastErr = e
    }
  }
  throw new Error(`无法创建临时任务：${lastErr ? String(lastErr.message || lastErr).slice(0, 200) : '无候选'}`)
}
async function deleteTempJob(id) {
  try {
    await api('DELETE', `/api/jobs/${id}`)
  } catch {}
  try {
    await api('GET', `/api/jobs/${id}`)
    return { id, verified_gone: false }
  } catch {
    return { id, verified_gone: true }
  }
}
/** 清理本轮 qa_r3_* 临时任务（仅本脚本命名前缀；其他 agent 的 qa_* 不碰）。 */
async function cleanupStaleR3(tag) {
  const removed = []
  try {
    const r = await api('GET', '/api/jobs')
    const list = Array.isArray(r) ? r : Array.isArray(r && r.items) ? r.items : []
    for (const j of list) {
      if (j && typeof j.name === 'string' && j.name.startsWith('qa_r3_')) {
        try {
          await api('DELETE', `/api/jobs/${j.id}`)
          removed.push(j.id)
        } catch {}
      }
    }
  } catch {}
  if (removed.length) console.log(`[${tag}] cleanup stale qa_r3_* temp jobs: ${removed.join(',')}`)
  return removed
}

// ---------------------------------------------------------------------------
// 浏览器内观察器（先于页面脚本注入）：原始 longtask / LoAF / Event Timing / 错误
// ---------------------------------------------------------------------------
const INIT_SCRIPT = `(() => {
  const st = (window.__r3 = { events: [], longTasks: [], loaf: [], errors: [], marks: [] });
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
async function startTrace(page) {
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
async function stopTrace(t) {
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
async function startProfiler(page) {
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
async function stopProfiler(p) {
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
/** 把 V8 CPU Profile 聚合为 self/inclusive ms，并按 trace 的 r3: phase marks 拆分到阶段。 */
function analyzeProfile(profile, rawMarks) {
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
    const mm = /^r3:(.+):(start|end)$/.exec(String(m.name || ''))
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
    clock_note: 'samples 时间戳 = profile.startTime + 累计 timeDeltas（µs，V8 单调时钟），与 trace r3: marks 同源；若不匹配 by_phase 为空。',
  }
}

function analyzeTrace(rawEvents) {
  if (!Array.isArray(rawEvents) || !rawEvents.length) return { error: 'empty trace', long_tasks: [] }
  // thread names
  const threadName = new Map()
  for (const e of rawEvents) if (e.ph === 'M' && e.name === 'thread_name' && e.args && e.args.name) threadName.set(`${e.pid}:${e.tid}`, e.args.name)
  // 主线程 = 发出 r3: user_timing marks 的线程；兜底取 CrRendererMain / FunctionCall 最多的线程。
  // 注意：不能按 RunTask 总时长最大来选——Edge 的 renderer 会有多个工作线程（大 sum 但非主线程）。
  let mainKey = null
  const markEv = rawEvents.find((e) => String(e.name || '').startsWith('r3:') && typeof e.ts === 'number')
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
  const rawMarks = rawEvents.filter((e) => String(e.name || '').startsWith('r3:') && (e.cat || '').includes('user_timing'))
  const marks = rawMarks.map((e) => ({ name: e.name, ms: round((e.ts - t0) / 1000) })).sort((a, b) => a.ms - b.ms)
  const phaseBounds = {}
  for (const m of marks) {
    const mm = /^r3:(.+):(start|end)$/.exec(m.name)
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
async function gotoWithRetry(page, path, tries = 8) {
  let lastErr = null
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 45000 })
      return
    } catch (e) {
      lastErr = e
      await sleep(1200)
    }
  }
  throw lastErr
}
const raf2 = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))).catch(() => {})
async function mark(page, name) {
  try {
    await page.evaluate((n) => performance.mark(n), name)
  } catch {}
}
async function waitForMeasure(page, name, timeout = 20000, minCount = 1) {
  const t = now()
  while (now() - t < timeout) {
    try {
      const n = await page.evaluate((nm) => {
        const s = window.__d2xPerf && window.__d2xPerf.snapshot()
        return s && Array.isArray(s.measures) ? s.measures.filter((m) => m.name === nm).length : 0
      }, name)
      if (n >= minCount) return { seen: true, count: n }
    } catch {}
    await sleep(100)
  }
  return { seen: false, count: 0 }
}
// wait until selector non-empty / ready
async function waitEditorReady(page, timeout = 30000) {
  // 根节点在整页模式是 .jf--page，在弹窗模式是 .jf--dialog；统一用 [data-job-form]
  await page.waitForSelector('.jf[data-job-form] .jf-card', { timeout })
  await page.waitForFunction(
    () => {
      const r = document.querySelector('.jf[data-job-form]')
      return r && r.getAttribute('data-saving') === '0' && ['loaded', 'error'].includes(r.getAttribute('data-deps-state') || '')
    },
    null,
    { timeout },
  )
}
function mockJobs(seedJobs, count = 2000) {
  const template = pickBase(seedJobs)
  const kinds = ['订单同步', '库存快照', '客户主数据', '财务对账']
  return Array.from({ length: count }, (_, i) => ({
    ...template,
    id: 900000 + i,
    name: `性能压测任务 ${String(i + 1).padStart(4, '0')} · ${kinds[i % kinds.length]}`,
    enabled: i % 3 !== 0,
    parent_id: null,
    tables: Array.isArray(template.tables) ? template.tables.slice(0, 1).map((t) => ({ ...t })) : [],
    created_at: new Date(Date.now() - i * 60000).toISOString(),
  }))
}
function makeMetadataMock() {
  const targetTables = Array.from({ length: 2500 }, (_, i) => ({ schema: 'warehouses', name: `T_${String(i + 1).padStart(4, '0')}`, kind: 'TABLE', rows: 100 + i }))
  const altTables = Array.from({ length: 120 }, (_, i) => ({ schema: 'warehouses2', name: `U_${String(i + 1).padStart(4, '0')}`, kind: 'TABLE', rows: 10 + i }))
  const reqs = { tables: [], schemas: [], columns: 0 }
  const fakeDoris = { id: 999, name: 'QA Doris 2', kind: 'doris', host: 'mock-doris', port: 9030, database: 'warehouses2', user: 'mock' }
  const attach = async (page, realConns) => {
    const conns = [...(Array.isArray(realConns) ? realConns : []), fakeDoris]
    await page.route('**/api/connections', (route) => (route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: conns })))
    await page.route(/\/api\/connections\/(\d+)\/schemas(\?|$)/, (route) => {
      const m = route.request().url().match(/connections\/(\d+)\/schemas(\?|$)/)
      const id = m ? Number(m[1]) : 0
      reqs.schemas.push(id)
      return route.fulfill({ json: id === 3 ? ['warehouses', 'ALT_DB'] : id === 999 ? ['warehouses2'] : ['SAPHANADB'] })
    })
    await page.route(/\/api\/connections\/\d+\/schemas\/[^/]+\/tables(\?|$)/, (route) => {
      let u
      try { u = new URL(route.request().url()) } catch { return route.continue() }
      const m = u.pathname.match(/connections\/(\d+)\/schemas\/([^/]+)\/tables$/)
      if (!m) return route.continue()
      const cid = Number(m[1])
      const schema = decodeURIComponent(m[2])
      const q = (u.searchParams.get('q') || '').trim().toUpperCase()
      const offset = Number(u.searchParams.get('offset') || 0)
      const limit = Number(u.searchParams.get('limit') || 30)
      reqs.tables.push({ cid, schema, q, offset, limit, at: Date.now() })
      const list = cid === 999 ? altTables : targetTables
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
  return { attach, reqs }
}

// 场景定义：每个场景内多个真实交互阶段，均在独立全新的 page 中重放。
function makeScenarios(seedJobs, realConns) {
  const PERF = 'perf=1&perf-interval=60000'
  const withPerf = (p) => p + (p.includes('?') ? '&' : '?') + PERF
  const jobsMock = mockJobs(seedJobs, 2000)

  async function pageReadyForJobs(page) {
    await page.waitForSelector('main.view', { timeout: 30000 })
    await page.waitForSelector('.jobcard, .gcard', { timeout: 30000 })
    await page.waitForFunction(() => !document.querySelector('.jobs-loading, .loading-state, [aria-busy="true"]'), null, { timeout: 12000 }).catch(() => {})
    await raf2(page)
  }
  async function jobsFlow(page, s, keyword, expectAllMatch) {
    const phases = {}
    const ps = async (name) => { phases[name] = { start: now() }; await mark(page, `r3:${name}:start`) }
    const pe = async (name) => { phases[name].end = now(); await mark(page, `r3:${name}:end`) }
    await ps('load')
    await gotoWithRetry(page, withPerf('/jobs'))
    await pageReadyForJobs(page)
    await pe('load')
    // 真实键入关键词（触发 240ms 防抖 → buildJobsView 过滤/排序 → DOM 更新 → URL 同步）
    await ps('search-input')
    const inp = page.locator('input.search-inp').first()
    await inp.click()
    await inp.pressSequentially(keyword, { delay: 45 })
    await page.waitForFunction((kw) => new URL(location.href).searchParams.get('q') === kw, keyword, { timeout: 10000 }).catch(() => {})
    await raf2(page)
    await pe('search-input')
    // 真实切换状态筛选（flush:'sync' watch → 重新计算 + DOM）
    await ps('status-filter')
    const sel = page.locator('select[aria-label="按状态筛选"]').first()
    await sel.selectOption('enabled')
    await page.waitForFunction(() => new URL(location.href).searchParams.get('status') === 'enabled', null, { timeout: 10000 }).catch(() => {})
    await raf2(page)
    await pe('status-filter')
    const dom = await page.evaluate(() => ({
      cards: document.querySelectorAll('.jobcard, .gcard').length,
      rows: document.querySelectorAll('.jobs-list .jr').length,
      doc_nodes: document.getElementsByTagName('*').length,
      search_value: document.querySelector('input.search-inp')?.value || '',
      list_text_sample: [...document.querySelectorAll('.jobs-list .jr-title')].slice(0, 3).map((x) => x.textContent.trim()),
    }))
    return { phases, evidence: { keyword, dom, status: 'enabled', expect_all_match: expectAllMatch } }
  }

  // Runs 同步历史：同一流程测 kind=all 与 kind=table。
  // 注意：新后端 kind=all/view 在视图源（Doris）不可用时按契约返回 503 source_unavailable（fail-closed），
  // UI 进入错误态且不加载列表 → 流程提前记录 error_state 并返回，不把错误态当作性能问题。
  async function runsFlow(page, kind) {
    const phases = {}
    const ps = async (name) => { phases[name] = { start: now() }; await mark(page, `r3:${name}:start`) }
    const pe = async (name) => { phases[name].end = now(); await mark(page, `r3:${name}:end`) }
    const path = withPerf(`/runs?kind=${kind}&from=2026-11-01&to=2026-12-16`)
    await ps('load')
    await gotoWithRetry(page, path)
    await page.waitForSelector('main.view', { timeout: 30000 })
    await page.waitForFunction(() => {
      const el = document.querySelector('.hmeta .hscope')
      return (el && /已加载/.test(el.textContent || '')) || !!document.querySelector('[data-hist-error]')
    }, null, { timeout: 30000 })
    await raf2(page)
    await pe('load')
    const initState = await page.evaluate(() => ({
      mode: document.querySelector('[data-hist-mode]')?.getAttribute('data-hist-mode') || 'legacy',
      error: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null,
      error_text: document.querySelector('.hempty-msg')?.textContent?.trim() || '',
      scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '',
      notice: document.querySelector('[data-hist-notice]')?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 240) || '',
      legacy_banner: !!document.querySelector('[data-hist-legacy-banner]'),
    }))
    if (initState.error) {
      return {
        phases,
        evidence: {
          mode: initState.mode,
          error_state: initState.error,
          error_text: initState.error_text,
          scope: initState.scope,
          notice: initState.notice,
          note: '新后端 kind=all/view 在视图源不可用（Doris 不可达）时按契约返回 503 source_unavailable、fail-closed；未加载列表 → 不执行 load-more/搜索/状态阶段。属行为/契约变化，不是性能回归；load 阶段只记录到错误态出现的耗时。',
        },
      }
    }
    let batch = 1
    let firstBatchText = ''
    // 连续点「加载更早记录」最多 5 批：legacy 每批按天回退（满页多 1 个串行补全请求）；cursor 每批 1 个请求。
    for (let i = 0; i < 5; i++) {
      const btn = page.locator('.hmore button.btn-more').first()
      if ((await btn.count()) === 0) break
      const beforeText = await page.evaluate(() => document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '')
      const name = `load-more-${batch}`
      await ps(name)
      await btn.scrollIntoViewIfNeeded().catch(() => {})
      await btn.click({ timeout: 8000 }).catch(() => {})
      await page.waitForFunction((prev) => {
        const el = document.querySelector('.hmeta .hscope')
        const t = el?.textContent?.replace(/\s+/g, ' ').trim() || ''
        const busy = document.querySelector('.hmore button.btn-more')?.getAttribute('aria-busy') === 'true'
        return t !== prev && !busy
      }, beforeText, { timeout: 20000 }).catch(() => {})
      await raf2(page)
      await pe(name)
      if (!firstBatchText) firstBatchText = await page.evaluate(() => document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '')
      batch += 1
    }
    // 搜索键入：legacy 每次键击本地 filterHistory；cursor 240ms 防抖后服务端筛选（等「筛选后」出现再结束 phase）
    await ps('keyword-search')
    const kw = page.locator('.hsearch-in').first()
    await kw.click()
    await kw.pressSequentially('ACDOCA', { delay: 35 })
    await page.waitForFunction(() => {
      const sc = document.querySelector('.hmeta .hscope')
      return (sc && /筛选后/.test(sc.textContent || '')) || !!document.querySelector('[data-hist-error]')
    }, null, { timeout: 12000 }).catch(() => {})
    await raf2(page)
    await pe('keyword-search')
    // 状态筛选（真实点击 chip）；旧版同步本地过滤，cursor 版触发服务端筛选请求（等 scope 文案变化/加载态结束）
    await ps('status-filter')
    const beforeScope = await page.evaluate(() => document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '')
    const chip = page.locator('.hstatus-chip', { hasText: '失败' }).first()
    if ((await chip.count()) > 0) await chip.click({ timeout: 5000 }).catch(() => {})
    await page.waitForFunction((prev) => {
      const sc = document.querySelector('.hmeta .hscope')
      const t = sc ? sc.textContent.replace(/\s+/g, ' ').trim() : ''
      const loading = !!document.querySelector('.hwait')
      return !loading && ((t && t !== prev) || !!document.querySelector('.hempty-msg') || !!document.querySelector('[data-hist-error]'))
    }, beforeScope, { timeout: 12000 }).catch(() => {})
    await raf2(page)
    await pe('status-filter')
    const state = await page.evaluate(() => ({
      mode: document.querySelector('[data-hist-mode]')?.getAttribute('data-hist-mode') || 'legacy',
      scope: document.querySelector('.hmeta .hscope')?.textContent?.replace(/\s+/g, ' ').trim() || '',
      rows_data_history_key: document.querySelectorAll('[data-history-key]').length,
      rows_generic: document.querySelectorAll('.hlist .hrow, .hlist > *').length,
      doc_nodes: document.getElementsByTagName('*').length,
      filter_text: document.querySelector('.hmeta')?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 220) || '',
      error: document.querySelector('[data-hist-error]')?.getAttribute('data-hist-error') || null,
    }))
    return { phases, evidence: { mode: initState.mode, state, batches: batch - 1, first_batch_scope: firstBatchText, legacy_banner: initState.legacy_banner, notice: initState.notice } }
  }

  return {
    'jobs-list-2000-mock': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: 'Jobs 列表（mock 2000 条任务）+ 真实搜索键入 + 状态筛选',
      data_source: { kind: 'mocked', mocked: ['GET /api/jobs → 2000 条合成任务（克隆真实 QA 任务形状）'], real: ['/api/chains', '/api/runs?limit=80', '/api/job-graph', '/api/connections'], note: '任务列表为 Mock；其余接口/页面代码为真实 QA' },
      setup: async (page) => {
        await page.route(/\/api\/jobs(\?|$)/, (route) => (route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: jobsMock })))
      },
      run: async (page) => jobsFlow(page, 'jobs-list-2000-mock', '订单', true),
    },
    'jobs-list-real': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: 'Jobs 列表（真实 QA 数据）+ 真实搜索键入 + 状态筛选',
      data_source: { kind: 'real', mocked: [], real: ['/api/jobs（真实 QA 全部 123 条）', '/api/chains', '/api/runs?limit=80', '/api/job-graph', '/api/connections'], note: '全部真实 QA 数据，只读' },
      run: async (page) => jobsFlow(page, 'jobs-list-real', 'ACDOCA', false),
    },
    'jobs-list-2000-mock-mobile': {
      viewport: { name: 'mobile', width: 390, height: 844 },
      title: 'Jobs 列表（mock 2000 条任务）@390×844 + 搜索 + 状态筛选',
      data_source: { kind: 'mocked', mocked: ['GET /api/jobs → 2000 条合成任务'], real: ['其余配套接口与页面代码'], note: '390×844 视口模拟（非真实触屏/移动 CPU）' },
      setup: async (page) => {
        await page.route(/\/api\/jobs(\?|$)/, (route) => (route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: jobsMock })))
      },
      run: async (page) => jobsFlow(page, 'jobs-list-2000-mock-mobile', '订单', true),
    },
    'job-open-real': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: 'Jobs 列表 → 点击「编辑」打开任务表单弹窗（真实数据）',
      data_source: { kind: 'real', mocked: [], real: ['/api/jobs、/api/jobs/:id、/api/chains 等真实 QA 只读'], note: '从真实任务列表点击第一张普通任务卡片的「编辑」；只读打开不保存' },
      run: async (page) => {
        const phases = {}
        const ps = async (name) => { phases[name] = { start: now() }; await mark(page, `r3:${name}:start`) }
        const pe = async (name) => { phases[name].end = now(); await mark(page, `r3:${name}:end`) }
        await ps('load-list')
        await gotoWithRetry(page, withPerf('/jobs'))
        await pageReadyForJobs(page)
        await pe('load-list')
        const editBtn = page.locator('.jobcard button', { hasText: '编辑' }).first()
        await editBtn.scrollIntoViewIfNeeded().catch(() => {})
        await ps('click-edit-to-form-ready')
        await editBtn.click({ timeout: 8000 })
        await page.waitForSelector('.overlay [role="dialog"] .jf[data-job-form] .jf-card', { timeout: 30000 })
        await waitEditorReady(page, 30000)
        await raf2(page)
        await pe('click-edit-to-form-ready')
        const info = await page.evaluate(() => ({
          dialog: !!document.querySelector('.overlay [role="dialog"]'),
          dirty: document.querySelector('.jf[data-job-form]')?.getAttribute('data-dirty'),
          deps: document.querySelector('.jf[data-job-form]')?.getAttribute('data-deps-state'),
          form_mode: document.querySelector('.jf[data-job-form]')?.getAttribute('data-mode'),
          title: document.querySelector('.overlay [role="dialog"] .jm-title')?.textContent?.trim() || null,
          doc_nodes: document.getElementsByTagName('*').length,
        }))
        await ps('close-dialog')
        await page.keyboard.press('Escape')
        await page.waitForFunction(() => !document.querySelector('.overlay [role="dialog"] .jf[data-job-form]'), null, { timeout: 10000 }).catch(() => {})
        await raf2(page)
        await pe('close-dialog')
        return { phases, evidence: { info } }
      },
    },
    'tables-search': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: '任务表单 → 目标表 picker 键入 T_18 → 选择建议 T_1800 → 写入已有表加载字段（mock 2500 张表）',
      data_source: { kind: 'mixed', mocked: ['GET /api/connections → 真实连接 + mock Doris 999', 'GET .../connections/3/schemas/warehouses/tables → mock 2500 张表', 'columns / column-map mock'], real: ['临时任务真实 POST 创建、GET 打开、结束 DELETE；页面为真实构建'], note: 'Doris 元数据 mock；临时任务结束删除' },
      needsTempJob: 'tables',
      mockMeta: true,
      run: async (page, s) => {
        const phases = {}
        const ps = async (name) => { phases[name] = { start: now() }; await mark(page, `r3:${name}:start`) }
        const pe = async (name) => { phases[name].end = now(); await mark(page, `r3:${name}:end`) }
        await ps('open-editor')
        await gotoWithRetry(page, withPerf(`/jobs/${s.tempJob.id}`))
        await waitEditorReady(page)
        await pe('open-editor')
        const picker = page.locator('[data-target-picker] input.tt-input').first()
        await picker.waitFor({ state: 'visible', timeout: 20000 })
        await picker.scrollIntoViewIfNeeded().catch(() => {})
        await ps('picker-click-and-type-T_18-to-suggestions')
        await picker.click({ timeout: 5000 })
        // picker 默认已带出源表名 ACDOCA；真人会先全选清空再键入 T_18，否则会变成 ACDOCAT_18
        await picker.press('Control+A')
        await picker.pressSequentially('T_18', { delay: 45 })
        const row = page.locator('[data-target-picker] .tt-row[data-table-name="T_1800"]').first()
        await row.waitFor({ state: 'visible', timeout: 15000 })
        await raf2(page)
        await pe('picker-click-and-type-T_18-to-suggestions')
        const suggestionState = await page.evaluate(() => {
          const r = document.querySelector('[data-target-picker]')
          return { state: r?.getAttribute('data-tt-state'), total: r?.getAttribute('data-tt-total'), loaded: r?.getAttribute('data-tt-loaded'), rows: [...document.querySelectorAll('[data-target-picker] .tt-row')].slice(0, 6).map((x) => x.getAttribute('data-table-name')) }
        })
        await ps('select-suggestion-to-applied')
        await row.click({ timeout: 5000 })
        await raf2(page)
        await pe('select-suggestion-to-applied')
        // 「写入已有表」→ columns 加载（字段加载阶段）
        await ps('apply-existing-to-columns-loaded')
        const existingBtn = page.getByRole('button', { name: '写入已有表', exact: true }).first()
        let existingClicked = false
        if ((await existingBtn.count()) > 0) {
          try {
            await existingBtn.scrollIntoViewIfNeeded().catch(() => {})
            await existingBtn.click({ timeout: 5000 })
            existingClicked = true
          } catch {}
        }
        await page.waitForFunction(() => window.__d2xPerf?.snapshot?.().measures?.some((m) => m.name === 'd2x:columns:load'), null, { timeout: 10000 }).catch(() => {})
        await raf2(page)
        await pe('apply-existing-to-columns-loaded')
        const state = await page.evaluate(() => {
          const r = document.querySelector('[data-target-picker]')
          return { picker_state: r?.getAttribute('data-tt-state'), target_text: r?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 160) || '', columns_measure: window.__d2xPerf?.snapshot?.().measures?.filter((m) => m.name === 'd2x:columns:load').map((m) => ({ duration_ms: Math.round(m.duration * 10) / 10, ok: m.ok })) || [] }
        })
        return { phases, evidence: { temp_job_id: s.tempJob.id, suggestionState, existingClicked, state, tables_requests: s.mock.reqs.tables.slice(-6) } }
      },
    },
    'target-switch': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: '任务表单 → 目标连接切到 mock Doris 999 → 触发新库目标表搜索',
      data_source: { kind: 'mixed', mocked: ['GET /api/connections → 真实 + mock 999', 'connections/999/schemas/warehouses2/tables → mock 120 张表'], real: ['临时任务真实创建/打开；页面真实构建'], note: '连接 999 与其元数据为 mock；临时任务结束删除' },
      needsTempJob: 'switch',
      mockMeta: true,
      run: async (page, s) => {
        const phases = {}
        const ps = async (name) => { phases[name] = { start: now() }; await mark(page, `r3:${name}:start`) }
        const pe = async (name) => { phases[name].end = now(); await mark(page, `r3:${name}:end`) }
        await ps('open-editor')
        await gotoWithRetry(page, withPerf(`/jobs/${s.tempJob.id}`))
        await waitEditorReady(page)
        await pe('open-editor')
        const sel = page.locator('label.jf-f', { hasText: '目标连接（Doris）' }).locator('select').first()
        await sel.waitFor({ state: 'visible', timeout: 20000 })
        await sel.scrollIntoViewIfNeeded().catch(() => {})
        await ps('change-connection-to-999-ready')
        await sel.selectOption('999', { timeout: 8000 })
        await page.waitForFunction(() => window.__d2xPerf?.snapshot?.().measures?.some((m) => m.name === 'd2x:tables:search'), null, { timeout: 12000 }).catch(() => {})
        await raf2(page)
        await pe('change-connection-to-999-ready')
        const state = await page.evaluate(() => {
          const r = document.querySelector('[data-target-picker]')
          return { picker_state: r?.getAttribute('data-tt-state'), picker_total: r?.getAttribute('data-tt-total'), picker_text: r?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 140) || '' }
        })
        return { phases, evidence: { temp_job_id: s.tempJob.id, state, tables_requests_999: s.mock.reqs.tables.filter((r) => r.cid === 999).slice(0, 4), schemas_requests: s.mock.reqs.schemas } }
      },
    },
    'edit-save': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: '编辑任务页 → 改名 → 点击保存（真实 PUT，/jobs/:id 整页）',
      data_source: { kind: 'mixed', mocked: ['Doris 元数据 mock（与旧脚本一致，避免真实 Doris 噪声）'], real: ['临时任务真实创建、改名为唯一名称、真实 PUT 保存、GET 回读、结束 DELETE'], note: '落库只写 qa_r3_* 临时任务' },
      needsTempJob: 'save',
      mockMeta: true,
      run: async (page, s) => {
        const phases = {}
        const ps = async (name) => { phases[name] = { start: now() }; await mark(page, `r3:${name}:start`) }
        const pe = async (name) => { phases[name].end = now(); await mark(page, `r3:${name}:end`) }
        await ps('open-editor')
        await gotoWithRetry(page, withPerf(`/jobs/${s.tempJob.id}`))
        await waitEditorReady(page)
        await pe('open-editor')
        const nameInput = page.locator('.jf[data-job-form] input[placeholder*="VBAK"]').first()
        await nameInput.waitFor({ state: 'visible', timeout: 20000 })
        await nameInput.scrollIntoViewIfNeeded().catch(() => {})
        const newName = `qa_r3_saved_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
        await ps('fill-name')
        await nameInput.fill(newName)
        await page.waitForFunction(() => document.querySelector('.jf[data-job-form]')?.getAttribute('data-dirty') === '1', null, { timeout: 8000 }).catch(() => {})
        await pe('fill-name')
        const saveBtn = page.locator('.jf[data-job-form] [data-action="save"]').first()
        await saveBtn.scrollIntoViewIfNeeded().catch(() => {})
        await ps('click-save-to-jobs-list')
        await saveBtn.click({ timeout: 8000 })
        let navigated = false
        try {
          await page.waitForURL('**/jobs', { timeout: 30000 })
          navigated = true
        } catch {}
        await page.waitForSelector('.jobcard, .gcard', { timeout: 15000 }).catch(() => {})
        await raf2(page)
        await pe('click-save-to-jobs-list')
        let readBackName = null
        try {
          const after = await api('GET', `/api/jobs/${s.tempJob.id}`)
          readBackName = after && after.name ? String(after.name) : null
        } catch {}
        return { phases, evidence: { temp_job_id: s.tempJob.id, saved_name: newName, persisted: readBackName === newName, read_back_name: readBackName, navigated_to_jobs: navigated, save_measures: [] } }
      },
    },
    'runs-history': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: 'Runs 同步历史 kind=all（真实 QA，2026-11-01→2026-12-16）→ 连续「加载更早记录」→ 搜索/状态筛选',
      data_source: { kind: 'real', mocked: [], real: ['/api/runs/all（真实 QA 历史，11-18..11-27）', '/api/runs?limit=100', '/api/runs/stats 等真实接口'], note: '真实 QA 运行历史；只读，不触发运行。旧后端 kind=all 返回 table 结果；新后端在 view 源不可用时 503 fail-closed（页面进错误态，不加载列表）。' },
      run: async (page) => runsFlow(page, 'all'),
    },
    'runs-history-table': {
      viewport: { name: 'desktop', width: 1440, height: 900 },
      title: 'Runs 同步历史 kind=table（真实 QA，2026-11-01→2026-12-16，游标前后对比用）→ 加载 5 批 → 搜索/状态筛选',
      data_source: { kind: 'real', mocked: [], real: ['/api/runs/all?kind=table（真实 QA 表同步历史；旧后端按天回退，新后端 cursor）', '/api/runs?limit=100', '/api/runs/stats 等真实接口'], note: '真实 QA 表同步历史；只读。kind=table 在新旧后端都可用，适合做游标分页/渲染的前后同动作对比。' },
      run: async (page) => runsFlow(page, 'table'),
    },
  }
}

// ---------------------------------------------------------------------------
// 单个样本执行
// ---------------------------------------------------------------------------
async function runSample(browser, scenarioId, def, sctx, rep, measured, wantTrace, phase) {
  const sampleT0 = now()
  const context = await browser.newContext({
    viewport: { width: def.viewport.width, height: def.viewport.height },
    locale: 'zh-CN',
    colorScheme: 'light',
    deviceScaleFactor: 1,
  })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const net = []
  const reqStart = new Map()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)) })
  page.on('request', (r) => { reqStart.set(r, now()) })
  page.on('response', (r) => {
    const st = r.status()
    const req = r.request()
    const entry = { method: req.method(), path: stripQuery(r.url()), start: reqStart.get(req) ?? now(), end: now(), status: st }
    net.push(entry)
  })
  page.on('requestfailed', (r) => net.push({ method: r.method(), path: stripQuery(r.url()), start: reqStart.get(r) ?? now(), end: now(), status: 0, failed: r.failure()?.errorText || 'failed' }))

  const mock = def.mockMeta ? makeMetadataMock() : null
  sctx.mock = mock
  if (mock) await mock.attach(page, sctx.realConns)
  if (def.setup) await def.setup(page, sctx)

  let trace = null
  if (wantTrace) {
    try { trace = await startTrace(page) } catch (e) { errors.push('trace-start: ' + String(e.message || e)) }
  }
  let prof = null
  if (wantTrace) prof = await startProfiler(page)
  let out = null
  let err = null
  try {
    out = await def.run(page, sctx)
    // 等长任务/LoAF 上报与 DOM 稳定（不计入任何场景 measured 值）
    await page.waitForTimeout(400)
  } catch (e) {
    err = String(e && e.stack ? e.stack : e).slice(0, 1200)
  }
  let rawTrace = []
  if (trace) {
    try { rawTrace = await stopTrace(trace) } catch (e) { errors.push('trace-stop: ' + String(e.message || e)) }
  }
  let rawProfile = null
  if (prof) {
    try { rawProfile = await stopProfiler(prof) } catch (e) { errors.push('profile-stop: ' + String(e.message || e)) }
  }
  const raw = await page.evaluate(() => {
    let snap = null
    try { snap = window.__d2xPerf ? window.__d2xPerf.snapshot() : null } catch (e) { snap = { error: String(e) } }
    const r3 = window.__r3 || { events: [], longTasks: [], loaf: [], errors: [] }
    let resources = []
    try {
      resources = performance.getEntriesByType('resource').map((r) => ({ name: r.name, initiatorType: r.initiatorType, startTime: r.startTime, duration: r.duration, transferSize: r.transferSize, decodedBodySize: r.decodedBodySize }))
    } catch {}
    return { snap, r3, resources, ua: navigator.userAgent, dpr: window.devicePixelRatio, viewport: { w: innerWidth, h: innerHeight }, doc_nodes: document.getElementsByTagName('*').length }
  }).catch((e) => ({ error: String(e) }))
  await context.close().catch(() => {})

  const traceFile = trace && rawTrace.length ? writeTrace(phase, scenarioId, def.viewport.name, rawTrace) : null
  let traceSummary = null
  let profileSummary = null
  if (traceFile) {
    try { traceSummary = analyzeTrace(rawTrace) } catch (e) { traceSummary = { error: String(e) } }
  }
  if (rawProfile) {
    try {
      const rawMarks = rawTrace.filter((e) => String(e.name || '').startsWith('r3:')).map((e) => ({ name: e.name, ts: e.ts }))
      profileSummary = analyzeProfile(rawProfile, rawMarks)
    } catch (e) { profileSummary = { error: String(e) } }
  }
  // compact snapshot
  const snap = raw.snap || null
  const compactSnap = snap && !snap.error ? {
    schema: snap.schema,
    enabled: snap.enabled,
    route: snap.route,
    longTasks: snap.longTasks && { count: snap.longTasks.count, maxMs: snap.longTasks.maxMs, totalMs: snap.longTasks.totalMs, over50: snap.longTasks.over50 },
    loaf: snap.loaf && { count: snap.loaf.count, maxMs: snap.loaf.maxMs, totalMs: snap.loaf.totalMs, blockingMaxMs: snap.loaf.blockingMaxMs, blockingTotalMs: snap.loaf.blockingTotalMs },
    inp: snap.inp && { supported: snap.inp.supported, available: snap.inp.available, status: snap.inp.status, value: snap.inp.value, rating: snap.inp.rating, inputDelay: snap.inp.inputDelay, processingDuration: snap.inp.processingDuration, presentationDelay: snap.inp.presentationDelay, interactionType: snap.inp.interactionType, reportCount: snap.inp.reportCount },
    memory: snap.memory && { usedMB: snap.memory.usedMB, totalMB: snap.memory.totalMB, limitMB: snap.memory.limitMB },
    measures: (snap.measures || []).map((m) => ({ name: m.name, duration_ms: round(m.duration), startTime: round(m.startTime), kind: m.kind, ok: m.ok, meta: m.meta || null })),
  } : { error: snap && snap.error ? snap.error : 'snapshot unavailable' }

  // 网络瀑布（相对样本起点）
  const api = net.filter((r) => r.path.startsWith('/api/') && !r.path.startsWith('/api/diag')).map((r) => ({ method: r.method, path: r.path, start_ms: r.start - sampleT0, end_ms: r.end - sampleT0, duration_ms: r.end - r.start, status: r.status, failed: r.failed || null })).sort((a, b) => a.start_ms - b.start_ms)
  // 并发度与串行链（仅 /api/*，按请求时间区间）
  let maxConc = 0
  for (const r of api) {
    const c = api.filter((x) => x.start_ms <= r.start_ms && x.end_ms > r.start_ms).length
    if (c > maxConc) maxConc = c
  }
  const serialChains = []
  const sortedApi = api.slice().sort((a, b) => a.start_ms - b.start_ms)
  for (let i = 1; i < sortedApi.length; i++) {
    const prev = sortedApi[i - 1]
    const cur = sortedApi[i]
    if (cur.start_ms >= prev.end_ms - 4 && cur.start_ms - prev.end_ms <= 120) serialChains.push({ after: prev.path, path: cur.path, gap_ms: round(cur.start_ms - prev.end_ms) })
  }
  const phases = out && out.phases ? Object.fromEntries(Object.entries(out.phases).map(([k, v]) => [k, round(v.end - v.start)])) : {}
  const phaseWindows = out && out.phases ? Object.fromEntries(Object.entries(out.phases).map(([k, v]) => [k, { start: v.start - sampleT0, end: v.end - sampleT0 }])) : {}
  // Phase → API requests / events / long tasks
  const phaseDetail = {}
  for (const [k, w] of Object.entries(phaseWindows)) {
    const inside = api.filter((r) => r.end_ms >= w.start && r.start_ms <= w.end)
    const evs = raw.r3.events.filter((e) => e.startTime >= w.start && e.startTime <= w.end && e.interactionId)
    const lts = raw.r3.longTasks.filter((l) => l.startTime >= w.start && l.startTime <= w.end)
    phaseDetail[k] = {
      duration_ms: phases[k],
      api_count: inside.length,
      api_max_concurrent: inside.length ? Math.max(...inside.map((r) => inside.filter((x) => x.start_ms <= r.start_ms && x.end_ms > r.start_ms).length)) : 0,
      api_wait_ms_sum: round(inside.reduce((a, r) => a + r.duration_ms, 0)),
      api_paths: inside.map((r) => ({ path: r.path, duration_ms: r.duration_ms, status: r.status, start_ms: r.start_ms, end_ms: r.end_ms })),
      long_task_count: lts.length,
      long_task_max_ms: lts.length ? round(Math.max(...lts.map((l) => l.duration))) : 0,
      long_task_total_ms: round(lts.reduce((a, l) => a + l.duration, 0)),
      event_timing: evs.map((e) => ({ name: e.name, duration_ms: round(e.duration), input_delay_ms: round(e.processingStart - e.startTime), processing_ms: round(e.processingEnd - e.processingStart), presentation_ms: round(e.startTime + e.duration - e.processingEnd), interactionId: e.interactionId, target: e.target })),
    }
  }
  // 原始交互事件（含未归入阶段的）
  const events = raw.r3.events.map((e) => ({ name: e.name, start_ms: round(e.startTime), duration_ms: round(e.duration), input_delay_ms: round(e.processingStart - e.startTime), processing_ms: round(e.processingEnd - e.processingStart), presentation_ms: round(e.startTime + e.duration - e.processingEnd), interactionId: e.interactionId, target: e.target }))
  const lt = raw.r3.longTasks.map((l) => ({ start_ms: round(l.startTime), duration_ms: round(l.duration), name: l.name }))
  const loaf = (raw.r3.loaf || []).map((l) => ({ start_ms: round(l.startTime), duration_ms: round(l.duration), blocking_ms: round(l.blockingDuration), render_start_ms: round(l.renderStart), style_layout_start_ms: round(l.styleAndLayoutStart), scripts: (l.scripts || []).map((s) => ({ duration_ms: round(s.duration), invoker: s.invoker, invoker_type: s.invokerType, source_url: basename(s.sourceURL), function_name: s.sourceFunctionName || null, forced_style_layout_ms: round(s.forcedStyleAndLayoutDuration) })) }))
  // max interaction duration in sample (real Event Timing; only interactionId != 0)
  const interactions = events.filter((e) => e.interactionId)
  let maxInteraction = null
  for (const e of interactions) if (!maxInteraction || e.duration_ms > maxInteraction.duration_ms) maxInteraction = e
  // LoAF script attribution aggregated (top entries by sum duration per source url+function)
  const loafAgg = new Map()
  for (const l of loaf) for (const s of l.scripts || []) {
    const key = `${s.function_name || '(anonymous)'} @ ${s.source_url || '?'} [${s.invoker_type || ''}]`
    const cur = loafAgg.get(key) || { key, url: s.source_url, function_name: s.function_name, invoker_type: s.invoker_type, count: 0, total_ms: 0, max_ms: 0 }
    cur.count += 1
    cur.total_ms += s.duration_ms
    cur.max_ms = Math.max(cur.max_ms, s.duration_ms)
    loafAgg.set(key, cur)
  }
  const loafTop = [...loafAgg.values()].sort((a, b) => b.total_ms - a.total_ms).slice(0, 12).map((x) => ({ ...x, total_ms: round(x.total_ms), max_ms: round(x.max_ms) }))

  // 资源瀑布：从 Resource Timing 取 /api 请求（导航开始为 0，更精确反映浏览器层耗时）
  const resApi = (raw.resources || []).filter((r) => r.name.includes('/api/') && !r.name.includes('/api/diag')).map((r) => ({ path: stripQuery(r.name), start_ms: round(r.startTime), duration_ms: round(r.duration), transfer_size: r.transferSize, decoded: r.decodedBodySize }))
  const resTotalTransfer = (raw.resources || []).reduce((a, r) => a + (r.transferSize || 0), 0)

  return {
    scenario: scenarioId,
    rep,
    measured,
    warmup: !measured,
    started_at: new Date(sampleT0).toISOString(),
    duration_ms: now() - sampleT0,
    error: err,
    errors,
    phases,
    phaseDetail,
    evidence: out ? out.evidence : null,
    interactions: { count: interactions.length, max: maxInteraction, events },
    longTasks: { count: lt.length, max_ms: lt.length ? round(Math.max(...lt.map((l) => l.duration_ms))) : 0, total_ms: round(lt.reduce((a, l) => a + l.duration_ms, 0)), items: lt },
    loaf: { count: loaf.length, max_ms: loaf.length ? round(Math.max(...loaf.map((l) => l.duration_ms))) : 0, blocking_max_ms: loaf.length ? round(Math.max(...loaf.map((x) => x.blocking_ms))) : 0, total_ms: round(loaf.reduce((a, l) => a + l.duration_ms, 0)), top_scripts: loafTop, items: loaf.slice(0, 40) },
    snapshot: compactSnap,
    network: { api, api_count: api.length, api_max_concurrent: maxConc, serialChains, resources_api: resApi, resource_transfer_bytes: resTotalTransfer },
    trace: traceFile ? { file: traceFile, summary: traceSummary } : null,
    profile: profileSummary,
    dom_nodes: raw.doc_nodes ?? null,
    viewport: raw.viewport || null,
    dpr: raw.dpr ?? null,
  }
}

function writeTrace(phase, scenarioId, viewport, rawEvents) {
  if (NO_TRACE) return null
  mkdirSync(TRACE_DIR, { recursive: true })
  const name = `${phase}-${scenarioId}-${viewport}.trace.json.gz`
  const file = path.join(TRACE_DIR, name)
  const payload = Buffer.from(JSON.stringify({ traceEvents: rawEvents }))
  const gz = gzipSync(payload, { level: 6 })
  writeFileSync(file, gz)
  return { name, rel: path.relative(REPO, file).replace(/\\/g, '/'), raw_bytes: payload.length, gz_bytes: gz.length, events: rawEvents.length }
}

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------
function stats(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return { n: 0, median: null, p75: null, p95: null, max: null, mean: null, min: null }
  const nr = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]
  const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2
  return { n: v.length, min: round(v[0]), median: round(med), p75: round(nr(0.75)), p95: round(nr(0.95)), max: round(v[v.length - 1]), mean: round(v.reduce((a, b) => a + b, 0) / v.length), samples: v.map((x) => round(x)), percentile_method: 'nearest-rank; n<20 时 P95 = max，仅作实验室参考' }
}
function aggregateScenario(scenarioId, def, samples) {
  const measured = samples.filter((s) => s.measured)
  const ok = measured.filter((s) => !s.error)
  const phaseNames = [...new Set(measured.flatMap((s) => Object.keys(s.phases || {})))]
  const phases = {}
  for (const p of phaseNames) phases[p] = stats(ok.map((s) => s.phases[p]))
  // INP proxy: Event Timing 真实交互 max duration（interactionId != 0）
  const eventDur = ok.flatMap((s) => s.interactions.events.filter((e) => e.interactionId).map((e) => e.duration_ms))
  const perSampleMax = ok.map((s) => (s.interactions.max ? s.interactions.max.duration_ms : null)).filter((x) => typeof x === 'number')
  const webVitals = ok.map((s) => s.snapshot && s.snapshot.inp && s.snapshot.inp.value).filter((x) => typeof x === 'number')
  const ltMax = ok.map((s) => s.longTasks.max_ms)
  const ltTotal = ok.map((s) => s.longTasks.total_ms)
  const ltCount = ok.map((s) => s.longTasks.count)
  const loafMax = ok.map((s) => s.loaf.max_ms)
  const loafBlockMax = ok.map((s) => s.loaf.blocking_max_ms)
  const apiCount = ok.map((s) => s.network.api_count)
  const apiWaitTotal = ok.map((s) => s.phaseDetail.load ? s.phaseDetail.load.api_wait_ms_sum : null)
  const docNodes = ok.map((s) => s.dom_nodes)
  const memo = ok.map((s) => s.snapshot && s.snapshot.memory ? s.snapshot.memory.usedMB : null)
  // aggregate trace long tasks + top function attribution across traced samples
  const traced = samples.filter((s) => s.trace && s.trace.summary && !s.trace.summary.error)
  const traceTopFns = new Map()
  for (const s of traced) for (const f of s.trace.summary.top_functions || []) {
    const cur = traceTopFns.get(f.key) || { key: f.key, name: f.name, url: f.url, line: f.line, kind: f.kind, self_ms: 0, count: 0 }
    cur.self_ms += f.self_ms
    cur.count += f.count
    traceTopFns.set(f.key, cur)
  }
  const traceTop = [...traceTopFns.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 15).map((x) => ({ ...x, self_ms: round(x.self_ms) }))
  const traceFiles = samples.filter((s) => s.trace && s.trace.file).map((s) => ({ scenario: scenarioId, viewport: def.viewport.name, rep: s.rep, file: s.trace.file }))
  // aggregate LoAF top scripts
  const loafTopMap = new Map()
  for (const s of ok) for (const f of s.loaf.top_scripts || []) {
    const cur = loafTopMap.get(f.key) || { ...f }
    cur.count += f.count
    cur.total_ms += f.total_ms
    cur.max_ms = Math.max(cur.max_ms, f.max_ms)
    loafTopMap.set(f.key, cur)
  }
  const loafTop = [...loafTopMap.values()].sort((a, b) => b.total_ms - a.total_ms).slice(0, 12).map((x) => ({ ...x, total_ms: round(x.total_ms), max_ms: round(x.max_ms) }))
  // CPU Profiler 归因（V8 sampling；解释 RunMicrotasks 内缺少 FunctionCall 的纯 JS 耗时）
  const profSelfMap = new Map()
  const profPhaseMap = {}
  for (const s of samples) {
    const pr = s.profile
    if (!pr || pr.error) continue
    for (const f of pr.top_self || []) {
      const cur = profSelfMap.get(f.key) || { key: f.key, function_name: f.function_name, url: f.url, line: f.line, self_ms: 0, count: 0 }
      cur.self_ms += f.self_ms
      cur.count += f.count
      profSelfMap.set(f.key, cur)
    }
    for (const [ph, v] of Object.entries(pr.by_phase || {})) {
      profPhaseMap[ph] = profPhaseMap[ph] || new Map()
      for (const f of v.top_self || []) {
        const cur = profPhaseMap[ph].get(f.key) || { key: f.key, function_name: f.function_name, url: f.url, line: f.line, self_ms: 0, count: 0 }
        cur.self_ms += f.self_ms
        cur.count += f.count
        profPhaseMap[ph].set(f.key, cur)
      }
    }
  }
  const cpuProfile = {
    note: 'V8 CPU Profiler（1ms 采样）对 trace 中 RunMicrotasks 内缺失 FunctionCall 的补充归因；self_ms 为采样到的自身执行时间，含 idle/其他线程以外的主线程 JS。仅 traced 样本（每场景 1 个 measured）可用。',
    traced_samples: samples.filter((s) => s.profile && !s.profile.error).map((s) => ({ rep: s.rep, duration_ms: s.profile.duration_ms, top_self: (s.profile.top_self || []).slice(0, 12), by_phase: Object.fromEntries(Object.entries(s.profile.by_phase || {}).map(([k, v]) => [k, { sampled_busy_ms: v.sampled_busy_ms, sampled_idle_ms: v.sampled_idle_ms, top_self: (v.top_self || []).slice(0, 6) }])) })),
    top_self: [...profSelfMap.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 20).map((x) => ({ ...x, self_ms: round(x.self_ms) })),
    by_phase: Object.fromEntries(Object.entries(profPhaseMap).map(([k, m]) => [k, [...m.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 8).map((x) => ({ ...x, self_ms: round(x.self_ms) }))])),
  }
  return {
    id: scenarioId,
    title: def.title,
    viewport: def.viewport,
    data_source: def.data_source,
    warmup_runs: samples.filter((s) => !s.measured).length,
    measured_runs_requested: MEASURED_RUNS,
    measured_runs_completed: measured.length,
    measured_runs_ok: ok.length,
    phase_stats: phases,
    inp: {
      web_vitals_onINP: stats(webVitals),
      per_sample_max_interaction_ms: stats(perSampleMax),
      all_interaction_event_durations_ms: stats(eventDur),
      note: 'web_vitals_onINP 来自 window.__d2xPerf.snapshot().inp.value（web-vitals onINP，当前页面生命周期内最差交互）；per_sample_max_interaction_ms 来自真实 Event Timing 交互（inputDelay/processing/presentation 已拆分在 phaseDetail）。未做真实用户 RUM/28天分布推断。',
    },
    long_tasks: { count: stats(ltCount), max_ms: stats(ltMax), total_ms: stats(ltTotal) },
    loaf: { max_ms: stats(loafMax), blocking_max_ms: stats(loafBlockMax), top_scripts: loafTop },
    network: { api_count: stats(apiCount), load_api_wait_sum_ms: stats(apiWaitTotal) },
    dom_nodes: stats(docNodes),
    memory_used_mb: stats(memo),
    trace: { files: traceFiles, top_functions: traceTop, per_sample: traced.map((s) => ({ rep: s.rep, file: s.trace.file, summary: { long_task_max_ms: s.trace.summary.long_task_max_ms, long_task_total_ms: s.trace.summary.long_task_total_ms, long_task_count_ge50: s.trace.summary.long_task_count_ge50, phases: s.trace.summary.phases, top_functions: (s.trace.summary.top_functions || []).slice(0, 8), top_script_urls: s.trace.summary.top_script_urls, long_tasks: (s.trace.summary.long_tasks || []).slice(0, 10) } })) },
    cpu_profile: cpuProfile,
    samples,
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true })
  if (args.reanalyze) {
    const src = path.resolve(String(args.reanalyze))
    const report = JSON.parse(readFileSync(src, 'utf8'))
    let n = 0
    for (const s of report.scenarios || []) {
      for (const sample of s.samples || []) {
        if (!sample.trace || !sample.trace.file) continue
        const fp = path.join(TRACE_DIR, sample.trace.file.name)
        if (!existsSync(fp)) continue
        try {
          const raw = JSON.parse(gunzipSync(readFileSync(fp)).toString()).traceEvents
          sample.trace.summary = analyzeTrace(raw)
          n += 1
        } catch (e) {
          sample.trace.summary = { error: String(e) }
        }
      }
      // 重建 scenario.trace.per_sample / top_functions（与 aggregateScenario 相同口径）
      const traced = (s.samples || []).filter((x) => x.trace && x.trace.summary && !x.trace.summary.error)
      const map = new Map()
      for (const x of traced) for (const f of x.trace.summary.top_functions || []) {
        const cur = map.get(f.key) || { key: f.key, name: f.name, url: f.url, line: f.line, kind: f.kind, self_ms: 0, count: 0 }
        cur.self_ms += f.self_ms
        cur.count += f.count
        map.set(f.key, cur)
      }
      s.trace = s.trace || {}
      s.trace.top_functions = [...map.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 15).map((x) => ({ ...x, self_ms: round(x.self_ms) }))
      s.trace.per_sample = traced.map((x) => ({
        rep: x.rep,
        file: x.trace.file,
        summary: {
          long_task_max_ms: x.trace.summary.long_task_max_ms,
          long_task_total_ms: x.trace.summary.long_task_total_ms,
          long_task_count_ge50: x.trace.summary.long_task_count_ge50,
          phases: x.trace.summary.phases,
          top_functions: (x.trace.summary.top_functions || []).slice(0, 8),
          top_script_urls: x.trace.summary.top_script_urls,
          long_tasks: (x.trace.summary.long_tasks || []).slice(0, 10),
        },
      }))
    }
    writeFileSync(OUT, JSON.stringify(report, null, 2))
    console.log(`reanalyzed ${n} traces -> ${path.relative(REPO, OUT)}`)
    return
  }
  const traceRel = path.relative(REPO, TRACE_DIR).replace(/\\/g, '/')
  // 证据输出排除在源码指纹外（脚本自身/输出/notes 不参与 baseline 指纹的稳定性判定）
  const excludes = [
    OUT,
    traceRel,
    'data/_testtmp/perf-trace-round3-notes.md',
    'data/_testtmp/perf-trace-round3-baseline.log',
    'data/_testtmp/perf-trace-round3-after.log',
    'data/_testtmp/perf-trace-round3-baseline-runstable.log',
    'data/_testtmp/perf-trace-round3-compare-preliminary.log',
    'data/_testtmp/perf-trace-round3-after-preliminary.log',
    'docs/audit/frontend-perf-baseline-round3-final.json',
    'docs/audit/frontend-perf-after-round3-final.json',
    'docs/audit/frontend-perf-after-round3-preliminary.json',
    'docs/audit/frontend-perf-round3-comparison.json',
    'docs/audit/frontend-perf-round3-comparison.md',
    'docs/audit/frontend-perf-round3-comparison-preliminary.json',
    'docs/audit/frontend-perf-round3-comparison-preliminary.md',
    'docs/audit/frontend-perf-traces-round3',
    // 其它 agent 的 round3 证据生成物也属于证据，不计入源码指纹/clean 判定
    ...EVIDENCE_OUTPUT_EXCLUDES,
    // 仅文档回填（pagination-rust 的测试记录，不是被测量的前后端代码）；若它仍在编辑中不阻塞 clean 判定，但会列入 excluded_from_source_hash 供审计
    'docs/audit/DATA2X_PAGINATION_IMPLEMENTATION.md',
  ]
  const sourceStart = collectSourceState({ exclude: excludes })
  const { pw, version: pwVersion } = loadPlaywright()
  const edgeExists = existsSync(EDGE)
  const browser = await pw.chromium.launch({
    headless: true,
    executablePath: edgeExists ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  })
  let browserVersion = null
  try { browserVersion = browser.version() } catch {}
  const envProbe = await (async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const p = await ctx.newPage()
    await p.goto(BASE + '/?perf=0', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
    const info = await p.evaluate(() => {
      let webgl = null
      let vendor = null
      try {
        const c = document.createElement('canvas')
        const gl = c.getContext('webgl') || c.getContext('experimental-webgl')
        if (gl) {
          const ext = gl.getExtension('WEBGL_debug_renderer_info')
          webgl = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
          vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)
        }
      } catch {}
      return { userAgent: navigator.userAgent, platform: navigator.platform, hardwareConcurrency: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory ?? null, webgl_renderer: webgl, webgl_vendor: vendor, navigator_gpu: 'gpu' in navigator, dpr: devicePixelRatio, screen: { w: screen.width, h: screen.height }, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }
    }).catch((e) => ({ error: String(e) }))
    await ctx.close().catch(() => {})
    return info
  })()
  const software = !envProbe.webgl_renderer || /swiftshader|llvmpipe|software|basic render|microsoft basic|warp/i.test(String(envProbe.webgl_renderer))

  // QA 种子（只读）
  let seedJobs = []
  let realConns = []
  try {
    const r = await api('GET', '/api/jobs')
    seedJobs = Array.isArray(r) ? r : Array.isArray(r && r.items) ? r.items : []
  } catch (e) { seedJobs = [] }
  try {
    const r = await api('GET', '/api/connections')
    realConns = Array.isArray(r) ? r : []
  } catch (e) { realConns = [] }
  await cleanupStaleR3(PHASE)
  const all = makeScenarios(seedJobs, realConns)
  const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
  const ids = Object.keys(all).filter((id) => !ONLY || ONLY.includes(id))
  if (!ids.length) {
    console.error('没有匹配的场景；可选：' + Object.keys(all).join(', '))
    process.exit(2)
  }
  const servedStart = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const localDist = collectLocalWebDist(REPO)

  const scenarios = []
  const failures = []
  const cleanup = []
  const startedAt = new Date().toISOString()
  for (const id of ids) {
    const def = all[id]
    let tempJob = null
    let tempErr = null
    if (def.needsTempJob) {
      try { tempJob = await createTempJob(seedJobs, def.needsTempJob) } catch (e) { tempErr = String(e.message || e) }
    }
    if (tempErr) {
      failures.push({ scenario: id, error: 'TEMP-JOB: ' + tempErr })
      scenarios.push(aggregateScenario(id, def, []))
      continue
    }
    const sctx = { seedJobs, realConns, tempJob, mock: null }
    const samples = []
    const total = WARMUP_RUNS + MEASURED_RUNS
    for (let rep = 0; rep < total; rep++) {
      const measured = rep >= WARMUP_RUNS
      // trace 只抓计划中的第 1 个 measured 样本；若 --only 为单个场景且已有 trace 仍可重跑
      let wantTrace = measured && rep === WARMUP_RUNS && !NO_TRACE
      if (args['trace-all']) wantTrace = measured && !NO_TRACE
      let s = null
      try {
        s = await runSample(browser, id, def, sctx, rep, measured, wantTrace, PHASE)
      } catch (e) {
        s = { scenario: id, rep, measured, warmup: !measured, error: String(e && e.stack ? e.stack : e).slice(0, 1500), errors: [], phases: {}, phaseDetail: {}, interactions: { count: 0, max: null, events: [] }, longTasks: { count: 0, max_ms: 0, total_ms: 0, items: [] }, loaf: { count: 0, max_ms: 0, blocking_max_ms: 0, total_ms: 0, top_scripts: [], items: [] }, snapshot: null, network: { api: [], api_count: 0, api_max_concurrent: 0, serialChains: [], resources_api: [], resource_transfer_bytes: 0 }, trace: null, dom_nodes: null, viewport: null, dpr: null }
      }
      samples.push(s)
      if (s.error) failures.push({ scenario: id, rep, measured, error: s.error })
      process.stdout.write(`[${PHASE}] ${id} rep ${rep}${measured ? '' : ' (warmup)'} ${s.error ? 'ERROR ' + String(s.error).split('\n')[0].slice(0, 220) : 'ok'} phases=${JSON.stringify(s.phases || {})} lt=${s.longTasks?.count || 0}/${s.longTasks?.max_ms || 0}ms loaf=${s.loaf?.count || 0}/${s.loaf?.max_ms || 0}ms api=${s.network?.api_count || 0} trace=${s.trace?.file?.name || '-'}\n`)
    }
    if (tempJob) {
      const c = await deleteTempJob(tempJob.id)
      cleanup.push({ scenario: id, ...c })
    }
    const agg = aggregateScenario(id, def, samples)
    scenarios.push(agg)
    process.stdout.write(`[${PHASE}] ${id} DONE measured_ok=${agg.measured_runs_ok}/${agg.measured_runs_completed} load_median=${agg.phase_stats.load?.median ?? '-'}ms\n`)
  }
  await browser.close().catch(() => {})
  await cleanupStaleR3(PHASE + '-end')
  const sourceEnd = collectSourceState({ exclude: excludes })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const servedEnd = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const servedVsLocal = compareServedToLocal(servedEnd, localDist)
  // 服务端 bundle 是否在采集期间/前后变化
  const servedStable = JSON.stringify(servedStart.assets && servedStart.assets.map((a) => [a.path, a.sha256])) === JSON.stringify(servedEnd.assets && servedEnd.assets.map((a) => [a.path, a.sha256]))
  const indexName = (servedEnd.assets || []).map((a) => a.path).find((p) => /assets\/index-.*\.js$/.test(p)) || null

  let comparison = null
  if (COMPARE_PATH && existsSync(COMPARE_PATH)) {
    try {
      const base = JSON.parse(readFileSync(COMPARE_PATH, 'utf8'))
      comparison = buildComparison(base, { scenarios })
    } catch (e) { comparison = { error: String(e.message || e) } }
  }
  const report = {
    audit_schema: 'data2x.frontend-perf-trace-round3/v1',
    phase: PHASE,
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    base: BASE,
    command: commandInfo(process.argv),
    git_head: sourceFields.git_head,
    worktree_clean: sourceFields.worktree_clean,
    source_state: sourceFields.source_state,
    source_stable: sourceFields.source_stable,
    source: sourceFields.source,
    source_end: sourceFields.source_end,
    source_note: '脚本自身及本轮证据文件列为 excludes；其他并行任务未提交改动会如实反映为 source_state=dirty（不是本脚本产物）。source_stable 只表示采集期间指纹未变。',
    environment: {
      ...collectEnvironment({ playwrightVersion: pwVersion }),
      browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', executable: edgeExists ? EDGE : null, version: browserVersion, user_agent: envProbe.userAgent },
      launch_args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
      webgl_renderer: envProbe.webgl_renderer,
      webgl_vendor: envProbe.webgl_vendor,
      rendering: software ? 'software' : 'hardware-gpu',
      gpu_verified: false,
      gpu_note: 'headless + --disable-gpu；WebGL renderer 为软件渲染（SwiftShader/WARP 等），不是真实 GPU，不能作为 GPU 性能对比。',
      navigator_gpu_present: envProbe.navigator_gpu,
      hardware_concurrency: envProbe.hardwareConcurrency,
      device_memory_gb: envProbe.deviceMemory,
      dpr: envProbe.dpr,
      timezone: envProbe.tz,
      platform: envProbe.platform,
    },
    served_frontend: { index_name: indexName, served_start: { index_sha256: servedStart.index_sha256, assets_manifest_sha256: servedStart.assets_manifest_sha256, assets: (servedStart.assets || []).map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes })) }, served_end: { index_sha256: servedEnd.index_sha256, assets_manifest_sha256: servedEnd.assets_manifest_sha256 }, served_assets_stable: servedStable, local_web_dist: { index_sha256: localDist.index_sha256, manifest_sha256: localDist.manifest_sha256, mtime: localDist.mtime, assets_count: (localDist.assets || []).length }, served_vs_local: servedVsLocal },
    qa_seed: { jobs_count: seedJobs.length, connections_count: realConns.length, note: '只读种子；临时任务 qa_r3_* 结束即删除并验证 404' },
    runs_data: { real_history_total: 500, real_history_range: '2026-11-18..2026-11-27', run_history_range_used: '2026-11-01..2026-12-16', note: '真实 QA /api/runs/all；500 条为在 from=2026-11-01..2026-12-16 下 /api/runs/all limit=1000 观察到的条数（按 kind=table）' },
    method: {
      measured_runs: MEASURED_RUNS,
      warmup_runs: WARMUP_RUNS,
      fresh_context_per_sample: true,
      sample_note: '每个样本 = 新 browser context（冷缓存）+ 新 page；warmup 不计入统计。P75/P95 为 nearest-rank；n=3 时 P95=max，只作实验室参考，不代表真实用户 P75。',
      phases: '每个场景包含多个真实交互阶段，用 performance.mark(r3:<phase>:start/end) 在 trace 中读取同一时钟；报告同时给出阶段墙钟（Node Date.now）与阶段内 longtask/API/Event Timing。',
      inp: '真实用户可执行交互（键入搜索/切换状态/点击编辑/输入 T_18/选择建议/切换连接/保存/翻页/搜索/筛选）；不点非交互标题。web-vitals onINP 来自 window.__d2xPerf.snapshot(); Event Timing 由脚本自己的 PerformanceObserver(durationThreshold:16) 采集并拆分 inputDelay/processing/presentation。',
      trace: 'CDP Tracing（devtools.timeline,v8.execute,blink.user_timing,loading,disabled-by-default-v8.compile）抓取每个场景第 1 个 measured 样本，gzip 保存；报告内 trace.summary 为长任务→FunctionCall/EvaluateScript 脚本函数/URL 归因。trace 原始包含浏览器全部线程事件，不必全部内联在 JSON 中。',
      wait_vs_compute: '阶段墙钟包含网络等待 + 脚本 + 渲染；phaseDetail 给出阶段内 API 时间、longtask、Event Timing，trace 给出长任务内脚本/样式布局/GC 的独占时间拆分。自动化固定等待不计入任何 measured 值（仅场景结束后的 400ms settle 用于收齐长任务/LoAF，不进入 phases）。',
      data_source: 'jobs-list-2000-mock / jobs-list-2000-mock-mobile 的 GET /api/jobs 为 mock 2000 条；tables-search/target-switch/edit-save 的 Doris 元数据为 mock（2500/120 表），其余接口与页面为真实；runs-history、jobs-list-real、job-open-real 为真实 QA 数据。',
    },
    limitations: [
      'headless 软件渲染，gpu_verified=false；不是真实 GPU 对比，不代表生产用户 P75。',
      'mock 数据（Jobs 2000 条、Doris 2500 张表等）已逐场景标注；不代表真实 Doris/HANA 延迟。',
      '390×844 仅视口模拟，不是真实触屏/移动 CPU/网页字体。',
      '每场景 measured 3 次（样本少，P95=max）；共享机器上并行构建/其他 agent 会带来噪声，已尽可能记录 source/served 指纹并在样本中保留全部原始值。',
      'trace 只抓取每场景第 1 个 measured 样本；其他样本以 window.__d2xPerf snapshot + 自有 longtask/LoAF/Event Timing 记录。',
      '性能测量本身有观测开销（PerformanceObserver、CDP tracing）；所有样本在同一环境下采集，前后对比可比但绝对值不代表生产。',
      '未验证真实 Doris 集成、真实读屏/IME、真实移动硬件。',
    ],
    failures,
    cleanup,
    scenarios,
    summary: {
      scenario_count: scenarios.length,
      measured_samples_total: scenarios.reduce((a, s) => a + s.measured_runs_completed, 0),
      measured_ok_total: scenarios.reduce((a, s) => a + s.measured_runs_ok, 0),
      source_stable: sourceFields.source_stable,
      served_assets_stable: servedStable,
    },
    comparison,
  }
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[${PHASE}] report -> ${path.relative(REPO, OUT)} (${(JSON.stringify(report).length / 1024).toFixed(0)} KB)`)
  console.log(`[${PHASE}] summary: scenarios=${scenarios.length} samples_ok=${report.summary.measured_ok_total}/${report.summary.measured_samples_total} source_stable=${report.summary.source_stable} served_assets_stable=${servedStable} index=${indexName || '?'}`)
  if (failures.length) {
    console.log(`[${PHASE}] failures=${failures.length}:`)
    for (const f of failures.slice(0, 12)) console.log(`  - ${f.scenario} rep=${f.rep ?? '-'}: ${String(f.error).slice(0, 260).replace(/\n/g, ' ')}`)
  }
  if (comparison && !comparison.error) printComparison(comparison)
}

function buildComparison(base, after) {
  const bMap = new Map((base.scenarios || []).map((s) => [s.id, s]))
  const rows = []
  for (const a of after.scenarios) {
    const b = bMap.get(a.id)
    if (!b) continue
    const phases = {}
    for (const [name, aStats] of Object.entries(a.phase_stats || {})) {
      const bStats = b.phase_stats && b.phase_stats[name]
      if (!bStats || bStats.median == null || aStats.median == null) continue
      phases[name] = {
        baseline: { n: bStats.n, median: bStats.median, p75: bStats.p75, p95: bStats.p95, max: bStats.max },
        after: { n: aStats.n, median: aStats.median, p75: aStats.p75, p95: aStats.p95, max: aStats.max },
        delta_ms: round(aStats.median - bStats.median),
        change_pct: bStats.median ? round(((aStats.median - bStats.median) / bStats.median) * 100, 1) : null,
      }
    }
    const pick = (obj, path) => path.split('.').reduce((o, k) => (o == null ? null : o[k]), obj)
    const cmpMetric = (path) => {
      const bv = pick(b, path)
      const av = pick(a, path)
      if (bv == null || av == null) return null
      return { baseline: bv, after: av, change_pct: bv ? round(((av - bv) / bv) * 100, 1) : null }
    }
    rows.push({
      id: a.id,
      title: a.title,
      viewport: a.viewport,
      phases,
      web_vitals_onINP_median: cmpMetric('inp.web_vitals_onINP.median'),
      max_interaction_median: cmpMetric('inp.per_sample_max_interaction_ms.median'),
      long_task_max: cmpMetric('long_tasks.max_ms.median'),
      long_task_max_of_max: cmpMetric('long_tasks.max_ms.max'),
      long_task_total_median: cmpMetric('long_tasks.total_ms.median'),
      loaf_max_median: cmpMetric('loaf.max_ms.median'),
      api_count_median: cmpMetric('network.api_count.median'),
      dom_nodes_median: cmpMetric('dom_nodes.median'),
    })
  }
  return {
    baseline_file: COMPARE_PATH ? path.relative(REPO, COMPARE_PATH).replace(/\\/g, '/') : null,
    baseline_git_head: base.git_head,
    baseline_phase: base.phase || null,
    baseline_served_index: base.served_frontend && base.served_frontend.index_name,
    after_served_index: after.served_frontend && after.served_frontend.index_name,
    controlled_environment: { same_base: base.base === after.base, baseline_rendering: base.environment?.rendering, after_rendering: after.environment?.rendering, baseline_browser: base.environment?.browser?.version, after_browser: after.environment?.browser?.version, baseline_dpr: base.environment?.dpr, after_dpr: after.environment?.dpr },
    rows,
    note: 'change_pct 为 after.median 相对 baseline.median 的百分比（负值=降低）；n=3、headless 软件渲染实验室数据，不等于真实用户 P75。',
  }
}
function printComparison(cmp) {
  console.log('\n=== baseline → after (median ms; change%) ===')
  for (const r of cmp.rows) {
    console.log(`\n[${r.id}] ${r.viewport?.name}`)
    for (const [p, v] of Object.entries(r.phases || {})) console.log(`  ${p}: ${v.baseline.median} → ${v.after.median} ms (${v.change_pct}%)  [n=${v.baseline.n}/${v.after.n}]`)
    for (const k of ['web_vitals_onINP_median', 'max_interaction_median', 'long_task_max', 'long_task_max_of_max', 'long_task_total_median', 'loaf_max_median', 'api_count_median', 'dom_nodes_median']) {
      if (r[k]) console.log(`  ${k}: ${r[k].baseline} → ${r[k].after} (${r[k].change_pct}%)`)
    }
  }
}

main().catch((e) => {
  console.error('FATAL', e && e.stack ? e.stack : e)
  process.exit(1)
})
