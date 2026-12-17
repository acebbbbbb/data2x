/**
 * Round5 PERF-FAIR-01 shared library (perf-jank, task-10).
 * New files only: this lib is self-contained and does NOT modify Round4 evidence or product code.
 *
 * Provides:
 *  - latency stats (median / P75 / P95 nearest-rank / max), argument parsing
 *  - a same-origin static snapshot server (+ optional /api reverse proxy to QA) so baseline can be served
 *    from data/_testtmp/r5-baseline-dist without depending on the current QA build
 *  - CDP trace start/stop + offline attribution (main-thread long tasks, script/layout self, phase marks)
 *  - a dependency-free page profiler (input events, setTimeout debounce, fetch headers, Response.text,
 *    JSON.parse, MutationObserver mutation window, rAF frame marker, LongTask/LoAF/EventTiming)
 *  - generic scroll probe (blank/dup/overlap/max frame gap) for window-scrolled (old Jobs) and
 *    element-scrolled (virtualized) lists
 */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const now = () => Date.now()
export const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
export const relPath = (p) => path.relative(process.cwd(), path.resolve(p)).replace(/\\/g, '/')

const __filename = fileURLToPath(import.meta.url)
export const REPO = path.resolve(path.dirname(__filename), '..', '..')

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {}
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
    if (!m) continue
    out[m[1]] = m[2] === undefined ? true : m[2]
  }
  return out
}

/** nearest-rank P75/P95; n<20 → P95=max (lab reference only). */
export function stats(values) {
  const v = (values || []).filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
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
    percentile_method: 'nearest-rank (ceil(p*n)-1); n<20 时 P95=max，仅作实验室参考，不是 RUM percentile',
  }
}

export async function raf2(page) {
  try {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))))
  } catch {
    await sleep(32)
  }
}

/** page-clock phase mark (also visible in CDP trace as blink.user_timing `r5:<name>:start|end`). */
export async function markStart(page, name) {
  try {
    await page.evaluate((n) => performance.mark(n), `r5:${name}:start`)
  } catch {}
}
export async function markEnd(page, name) {
  try {
    await page.evaluate((n) => performance.mark(n), `r5:${name}:end`)
  } catch {}
}

export async function gotoWithRetry(page, url, tries = 6) {
  let lastErr
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
      return
    } catch (e) {
      lastErr = e
      if (i < tries - 1) await sleep(600)
    }
  }
  throw lastErr
}

// ---------------------------------------------------------------------------
// static snapshot server (+ optional reverse proxy for /api)
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ico': 'image/x-icon', '.map': 'application/json',
}

export function readDistIdentity(distDir) {
  const abs = path.resolve(distDir)
  const htmlPath = path.join(abs, 'index.html')
  const html = readFileSync(htmlPath)
  const htmlText = html.toString('utf8')
  const assets = [...new Set([...htmlText.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))]
  const assetInfo = assets.map((a) => {
    const f = path.join(abs, a.replace(/^\//, ''))
    if (!existsSync(f)) return { path: a, exists: false }
    const b = readFileSync(f)
    return { path: a, exists: true, bytes: b.length, sha256: sha256(b) }
  })
  const js = assetInfo.find((a) => /^\/assets\/index-[^/]+\.js$/.test(a.path) && a.exists) || assetInfo.find((a) => /\.js$/.test(a.path))
  const css = assetInfo.find((a) => /\.css$/.test(a.path))
  return {
    dist_dir: relPath(abs),
    index_html: { bytes: html.length, sha256: sha256(html) },
    index_js: js || null,
    index_css: css || null,
    assets: assetInfo,
    asset_count: assetInfo.length,
  }
}

/** Serve a dist snapshot dir; `/api/*` optionally reverse-proxied to upstream (e.g. QA 18877). */
export async function startStaticProxy(distDir, upstreamBase = null) {
  const abs = path.resolve(distDir)
  if (!existsSync(path.join(abs, 'index.html'))) throw new Error(`static dist not found: ${abs}`)
  const upstream = upstreamBase ? String(upstreamBase).replace(/\/$/, '') : null
  const requests = []
  const server = createServer(async (req, res) => {
    const t0 = Date.now()
    let u
    try { u = new URL(req.url, 'http://127.0.0.1') } catch { res.writeHead(400); return res.end('bad url') }
    const p = decodeURIComponent(u.pathname)
    if (p.startsWith('/api/')) {
      requests.push({ method: req.method, path: p, at: Date.now(), proxy: true })
      if (!upstream) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 'no_upstream', error: 'static-only mode: API upstream disabled' })) }
      try {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const body = chunks.length ? Buffer.concat(chunks) : undefined
        const headers = { ...req.headers, host: new URL(upstream).host }
        delete headers['content-length']
        if (body) headers['content-length'] = String(body.length)
        const r = await fetch(upstream + req.url, { method: req.method, headers, body, redirect: 'manual' })
        const out = Buffer.from(await r.arrayBuffer())
        const h = {}
        r.headers.forEach((v, k) => { if (!/^(content-encoding|transfer-encoding|connection|content-length)$/i.test(k)) h[k] = v })
        h['content-length'] = String(out.length)
        res.writeHead(r.status, h)
        res.end(out)
        requests[requests.length - 1].status = r.status
        requests[requests.length - 1].ms = Date.now() - t0
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code: 'proxy_error', error: String(e).slice(0, 200) }))
        requests[requests.length - 1].status = 502
      }
      return
    }
    const file = path.join(abs, p.replace(/^\/+/, ''))
    const safe = path.resolve(file).startsWith(abs) && existsSync(file) && statSync(file).isFile()
    if (safe) {
      const b = readFileSync(file)
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': String(b.length), 'cache-control': 'no-store' })
      res.end(b)
      return
    }
    if (p.startsWith('/assets/')) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found') }
    const html = readFileSync(path.join(abs, 'index.html'))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(html.length), 'cache-control': 'no-store' })
    res.end(html)
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    distDir: abs,
    upstream,
    requests,
    close: () => new Promise((r) => server.close(() => r(null))),
  }
}

// ---------------------------------------------------------------------------
// CDP trace
// ---------------------------------------------------------------------------
export async function startTrace(page) {
  const cdp = await page.context().newCDPSession(page)
  const events = []
  let doneResolve
  const done = new Promise((r) => { doneResolve = r })
  cdp.on('Tracing.dataCollected', (e) => { if (Array.isArray(e.value)) events.push(...e.value) })
  cdp.on('Tracing.tracingComplete', () => doneResolve())
  await cdp.send('Tracing.start', {
    categories: 'devtools.timeline,toplevel,ipc,v8.execute,blink.user_timing,loading,disabled-by-default-v8.compile',
    options: 'record-as-much-as-possible',
  })
  return { cdp, events, done }
}

export async function stopTrace(t) {
  try { await t.cdp.send('Tracing.end') } catch {}
  await Promise.race([t.done, sleep(15000)])
  try { await t.cdp.detach() } catch {}
  return t.events
}

export function saveTrace(traceDir, phase, scenarioId, rep, rawEvents) {
  mkdirSync(traceDir, { recursive: true })
  const name = `${phase}-${scenarioId}-r${rep}.trace.json.gz`
  const file = path.join(traceDir, name)
  const payload = Buffer.from(JSON.stringify({ traceEvents: rawEvents }))
  const gz = gzipSync(payload, { level: 6 })
  writeFileSync(file, gz)
  return { name, rel: relPath(file), file, raw_bytes: payload.length, gz_bytes: gz.length, events: rawEvents.length }
}

const baseName = (u) => String(u || '').split(/[?#]/)[0].split('/').pop() || ''

/** Offline trace attribution (new implementation for Round5; marks `r5:<phase>:start|end`). */
export function analyzeTrace(rawEvents, markPrefix = 'r5') {
  if (!Array.isArray(rawEvents) || !rawEvents.length) return { error: 'empty trace', long_tasks: [] }
  const threadName = new Map()
  for (const e of rawEvents) if (e.ph === 'M' && e.name === 'thread_name' && e.args && e.args.name) threadName.set(`${e.pid}:${e.tid}`, e.args.name)
  let mainKey = null
  const prefix = markPrefix + ':'
  const markEv = rawEvents.find((e) => String(e.name || '').startsWith(prefix) && typeof e.ts === 'number')
  if (markEv) mainKey = `${markEv.pid}:${markEv.tid}`
  if (!mainKey) for (const [k, n] of threadName) if (n === 'CrRendererMain') { mainKey = k; break }
  if (!mainKey) return { error: 'no main thread', long_tasks: [] }
  const [mainPid, mainTid] = mainKey.split(':').map(Number)
  const main = rawEvents.filter((e) => e.pid === mainPid && e.tid === mainTid && e.ph === 'X' && typeof e.dur === 'number')
  main.sort((a, b) => a.ts - b.ts || b.dur - a.dur)
  const t0 = main.length ? main[0].ts : 0
  const spanMs = main.length ? (main[main.length - 1].ts + main[main.length - 1].dur - t0) / 1000 : 0
  const marks = rawEvents
    .filter((e) => String(e.name || '').startsWith(prefix) && (e.cat || '').includes('user_timing'))
    .map((e) => ({ name: e.name, ms: round((e.ts - t0) / 1000) }))
  const bounds = {}
  for (const m of marks) {
    const mm = new RegExp(`^${markPrefix}:([^:]+):(start|end)$`).exec(m.name)
    if (!mm) continue
    if (!bounds[mm[1]]) bounds[mm[1]] = {}
    bounds[mm[1]][mm[2]] = m.ms
  }
  const phases = Object.entries(bounds)
    .filter(([, v]) => typeof v.start === 'number' && typeof v.end === 'number')
    .map(([name, v]) => ({ name, start_ms: v.start, end_ms: Math.max(v.end, v.start) }))
    .sort((a, b) => a.start_ms - b.start_ms)
  const phaseOf = (ms) => phases.find((p) => ms >= p.start_ms - 1 && ms < p.end_ms + 1)?.name || null
  const catOf = (name) => {
    if (/FunctionCall|EvaluateScript|RunMicrotasks|Compile|^v8\.|V8\./i.test(name)) return 'script'
    if (/Layout|UpdateLayoutTree|PrePaint|Paint|Layerize|Composite|Raster|HitTest|Scroll|ScheduleStyle|IntersectionObserver/i.test(name)) return 'style_layout'
    if (/GC|Scavenge|Marking|Sweeping|Finalize/i.test(name)) return 'gc'
    if (/Resource|XHR|Fetch/i.test(name)) return 'network'
    return 'other'
  }
  const hasTC = main.some((e) => e.name === 'ThreadControllerImpl::RunTask')
  const taskNames = hasTC ? new Set(['ThreadControllerImpl::RunTask', 'BlinkScheduler_PerformMicrotaskCheckpoint']) : new Set(['RunTask', 'ThreadControllerImpl::RunTask', 'BlinkScheduler_PerformMicrotaskCheckpoint'])
  const runTasks = main.filter((e) => taskNames.has(e.name))
  const roots = []
  const stack = []
  for (const rt of runTasks) {
    const end = rt.ts + rt.dur
    while (stack.length && rt.ts >= stack[stack.length - 1].ts + stack[stack.length - 1].dur) stack.pop()
    if (stack.length && end <= stack[stack.length - 1].ts + stack[stack.length - 1].dur) continue
    roots.push(rt); stack.push(rt)
  }
  function selfTimes(evs) {
    const st = []; const child = new Map()
    for (const e of evs) {
      while (st.length && e.ts >= st[st.length - 1].ts + st[st.length - 1].dur) st.pop()
      if (st.length) child.set(st[st.length - 1], (child.get(st[st.length - 1]) || 0) + e.dur)
      st.push(e)
    }
    return new Map(evs.map((e) => [e, Math.max(0, e.dur - (child.get(e) || 0))]))
  }
  const fnMap = new Map(); const urlMap = new Map()
  const longTasks = []
  const phaseAgg = Object.fromEntries(phases.map((p) => [p.name, { name: p.name, start_ms: p.start_ms, end_ms: p.end_ms, long_task_count: 0, long_task_max_ms: 0, long_task_total_ms: 0, script_self_ms: 0, style_layout_self_ms: 0, layout_self_ms: 0, paint_self_ms: 0, gc_self_ms: 0, other_self_ms: 0, network_self_ms: 0 }]))
  let scrollHandlerMs = 0; let scrollHandlerCalls = 0
  for (const rt of roots) {
    const durMs = rt.dur / 1000
    const rStart = rt.ts; const rEnd = rt.ts + rt.dur
    const desc = main.filter((e) => e !== rt && e.ts >= rStart && e.ts + e.dur <= rEnd)
    const self = selfTimes(desc)
    const catMs = { script: 0, style_layout: 0, gc: 0, network: 0, other: 0, layout: 0, paint: 0 }
    const r6cat = (name) => /Paint|Layerize|Composite|Raster|Decode Image/i.test(name) ? 'paint' : /Layout|UpdateLayoutTree|PrePaint|ScheduleStyle|HitTest|Scroll|IntersectionObserver/i.test(name) ? 'layout' : null
    for (const [e, s] of self) {
      const ms = s / 1000
      catMs[catOf(e.name)] += ms
      const c6 = r6cat(e.name); if (c6) catMs[c6] += ms
      if (e.name === 'FunctionCall') {
        const url = baseName(e.args?.data?.url || e.args?.url || '')
        const fn = e.args?.data?.functionName || e.args?.functionName || '(anonymous)'
        const k = `${fn}|${url}`
        const cur = fnMap.get(k) || { name: fn, url, self_ms: 0, count: 0 }
        cur.self_ms += ms; cur.count++
        fnMap.set(k, cur)
        urlMap.set(url || '(inline)', (urlMap.get(url || '(inline)') || 0) + ms)
        if (/scroll|onScroll|handleScroll|sticky/i.test(fn)) { scrollHandlerMs += ms; scrollHandlerCalls++ }
      }
    }
    if (durMs >= 50) {
      const ph = phaseOf((rStart + rEnd) / 2000 - t0 / 1000)
      const top = [...self.entries()].filter(([e]) => e.name === 'FunctionCall' || /EvaluateScript|Layout|UpdateLayoutTree|Paint|GC|Scavenge/.test(e.name)).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([e, s]) => ({ name: e.name === 'FunctionCall' ? (e.args?.data?.functionName || '(anonymous)') : e.name, url: e.name === 'FunctionCall' ? baseName(e.args?.data?.url || e.args?.url || '') : '', self_ms: round(s / 1000, 1) }))
      longTasks.push({ start_ms: round((rStart - t0) / 1000), duration_ms: round(durMs), phase: ph, top })
      const agg = ph ? phaseAgg[ph] : null
      if (agg) { agg.long_task_count++; agg.long_task_max_ms = Math.max(agg.long_task_max_ms, round(durMs)); agg.long_task_total_ms = round(agg.long_task_total_ms + durMs) }
    }
    for (const p of phases) {
      // attribute long task to the phase containing its midpoint; self time attributed by overlap
      const ov = Math.max(0, Math.min(rEnd, t0 + p.end_ms * 1000) - Math.max(rStart, t0 + p.start_ms * 1000)) / (rt.dur || 1)
      if (ov <= 0) continue
      for (const k of Object.keys(catMs)) phaseAgg[p.name][`${k}_self_ms`] = round(phaseAgg[p.name][`${k}_self_ms`] + catMs[k] * ov, 2)
    }
  }
  for (const p of Object.values(phaseAgg)) { p.long_task_max_ms = round(p.long_task_max_ms); for (const k of ['script_self_ms', 'style_layout_self_ms', 'layout_self_ms', 'paint_self_ms', 'gc_self_ms', 'other_self_ms', 'network_self_ms']) p[k] = round(p[k]) }
  const topFunctions = [...fnMap.values()].sort((a, b) => b.self_ms - a.self_ms).slice(0, 20).map((x) => ({ ...x, self_ms: round(x.self_ms) }))
  return {
    trace_span_ms: round(spanMs),
    long_task_count: longTasks.length,
    long_task_max_ms: round(Math.max(0, ...longTasks.map((l) => l.duration_ms))),
    long_task_total_ms: round(longTasks.reduce((a, l) => a + l.duration_ms, 0)),
    scroll_handler_self_ms: round(scrollHandlerMs),
    scroll_handler_calls: scrollHandlerCalls,
    phases: Object.fromEntries(Object.values(phaseAgg).map((p) => [p.name, p])),
    top_functions: topFunctions,
    top_script_urls: [...urlMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([url, self_ms]) => ({ url, self_ms: round(self_ms) })),
    long_tasks: longTasks.slice(0, 30),
    marks,
  }
}

// ---------------------------------------------------------------------------
// page profiler (dependency-free; works for Round4 baseline and Round5 after)
// ---------------------------------------------------------------------------
export const PROFILE_INIT = `(() => {
  const P = performance;
  const t0 = P.now();
  const prof = {
    t0, marks: [], fetch: [], text: [], json: [], timers: [], mutations: [], inputs: [], changes: [],
    longtasks: [], loaf: [], events: [], raf: [], errors: [], scrollEvents: [], mutTotal: 0, mutDropped: 0,
  };
  try {
    const origFetch = window.fetch.bind(window);
    const respMeta = new WeakMap();
    window.fetch = async function(input, init) {
      let url = '';
      try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch {}
      const method = (init && init.method) || (input && input.method) || 'GET';
      const start = P.now();
      try {
        const res = await origFetch(input, init);
        const headersEnd = P.now();
        const meta = { url, method, start, headersEnd, status: res.status };
        respMeta.set(res, meta);
        if (prof.fetch.length < 200) prof.fetch.push(meta);
        return res;
      } catch (e) {
        if (prof.fetch.length < 200) prof.fetch.push({ url, method, start, headersEnd: P.now(), error: String(e).slice(0, 120) });
        throw e;
      }
    };
    const origText = Response.prototype.text;
    Response.prototype.text = async function() {
      const meta = respMeta.get(this) || {};
      const start = P.now();
      const txt = await origText.call(this);
      const end = P.now();
      if (prof.text.length < 200) prof.text.push({ url: meta.url || '', status: meta.status || this.status, start, end, bytes: typeof txt === 'string' ? txt.length : 0 });
      return txt;
    };
    const origJson = JSON.parse;
    JSON.parse = function(s, reviver) {
      const start = P.now();
      const out = origJson.call(this, s, reviver);
      const end = P.now();
      if (typeof s === 'string' && s.length > 800 && prof.json.length < 200) prof.json.push({ start, end, bytes: s.length });
      return out;
    };
    const origST = window.setTimeout;
    window.setTimeout = function(fn, delay) {
      const args = Array.prototype.slice.call(arguments, 2);
      const d = Number(delay) || 0;
      const scheduled = P.now();
      const wrapped = function() {
        if (d >= 100 && d <= 900 && prof.timers.length < 200) prof.timers.push({ delay: d, scheduled, fired: P.now() });
        return typeof fn === 'function' ? fn.apply(this, args) : undefined;
      };
      return origST.call(window, wrapped, delay);
    };
    try {
      new MutationObserver((list) => {
        let added = 0, removed = 0;
        for (const m of list) { added += m.addedNodes ? m.addedNodes.length : 0; removed += m.removedNodes ? m.removedNodes.length : 0; }
        prof.mutTotal++;
        if (prof.mutations.length >= 1000) { prof.mutations.shift(); prof.mutDropped++; }
        prof.mutations.push({ t: P.now(), added, removed });
      }).observe(document, { childList: true, subtree: true });
    } catch {}
    const rec = (arr) => (e) => {
      if (arr.length >= 200) return;
      const t = e.target || {};
      arr.push({ t: P.now(), tag: (t.tagName || '').toLowerCase(), cls: String(t.className || '').slice(0, 48), aria: t.getAttribute ? (t.getAttribute('aria-label') || '') : '', ph: t.getAttribute ? (t.getAttribute('placeholder') || '') : '', len: typeof t.value === 'string' ? t.value.length : null, key: e.key || '' });
    };
    window.addEventListener('input', rec(prof.inputs), true);
    window.addEventListener('change', rec(prof.changes), true);
    window.addEventListener('keydown', (e) => { if (prof.inputs.length < 220) prof.inputs.push({ t: P.now(), tag: 'keydown', key: e.key || '', cls: '', aria: '', ph: '', len: null }); }, true);
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (prof.longtasks.length < 200) prof.longtasks.push({ start: e.startTime, duration: e.duration }); } }).observe({ type: 'longtask', buffered: true }); } catch {}
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (prof.loaf.length < 200) prof.loaf.push({ start: e.startTime, duration: e.duration, blocking: e.blockingDuration || 0, renderStart: e.renderStart || 0, styleAndLayoutStart: e.styleAndLayoutStart || 0, scripts_ms: (e.scripts || []).reduce((a, s) => a + (s.duration || 0), 0), firstUIEventTimestamp: e.firstUIEventTimestamp || 0 }); } }).observe({ type: 'long-animation-frame', buffered: true }); } catch {}
    try { window.addEventListener('scroll', (e) => { if (prof.scrollEvents.length < 600) { const t = e.target || {}; prof.scrollEvents.push({ t: P.now(), cls: String(t.className || t.nodeName || 'document').slice(0, 40), top: typeof t.scrollTop === 'number' ? t.scrollTop : null }); } }, true); } catch {}
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (prof.events.length < 200) prof.events.push({ start: e.startTime, duration: e.duration, interactionId: e.interactionId || 0, name: e.name || '', target: e.target ? (e.target.tagName || '').toLowerCase() + '.' + String(e.target.className || '').split(' ')[0] : '', inputDelay: e.processingStart ? e.processingStart - e.startTime : null, processing: e.processingEnd && e.processingStart ? e.processingEnd - e.processingStart : null, presentation: e.processingEnd ? e.startTime + e.duration - e.processingEnd : null }); } }).observe({ type: 'event', buffered: true, durationThreshold: 16 }); } catch {}
    window.addEventListener('error', (e) => { if (prof.errors.length < 50) prof.errors.push({ t: P.now(), message: String(e.message || '').slice(0, 200) }); }, true);
    window.addEventListener('unhandledrejection', (e) => { if (prof.errors.length < 50) prof.errors.push({ t: P.now(), message: String(e.reason || '').slice(0, 200) }); });
  } catch (e) { prof.errors.push({ t: P.now(), message: 'init:' + String(e).slice(0, 200) }); }
  prof.mark = (name) => { prof.marks.push({ name, t: P.now() }); try { P.mark('r5:' + name); } catch {} };
  prof.raf = (name) => { P.requestAnimationFrame(() => { prof.raf.push({ name, t: P.now() }); }); };
  // load phase starts at navigation/init time (page-clock 0); navigation clears any pre-goto marks,
  // so emit the load-start mark from the init script on every document.
  try { P.mark('r5:load:start'); prof.marks.push({ name: 'r5:load:start', t: P.now() }); } catch {}
  window.__r5prof = prof;
})();`

export async function installProfile(page) {
  await page.addInitScript(PROFILE_INIT)
}

export async function readProfile(page) {
  try {
    return await page.evaluate(() => {
      const p = window.__r5prof || null
      if (!p) return null
      return JSON.parse(JSON.stringify(p))
    })
  } catch { return null }
}

export async function pmark(page, name) {
  try { await page.evaluate((n) => window.__r5prof && window.__r5prof.mark(n), name) } catch {}
}

/**
 * Extract C-level segments for one phase from the profile.
 * `phaseNodeMs` is the Node wall duration for the phase (for comparison with page-clock segment).
 */
export function extractSegments(profile, phaseName, opts = {}) {
  if (!profile) return null
  const startMark = (profile.marks || []).find((m) => m.name === `r5:${phaseName}:start`)
  const endMark = (profile.marks || []).find((m) => m.name === `r5:${phaseName}:end`)
  if (!startMark || !endMark) return null
  const S = startMark.t, E = endMark.t
  const inWin = (x, a, b) => x >= a - 2 && x <= b + 2
  const fetches = (profile.fetch || []).filter((f) => inWin(f.start, S, E))
  const texts = (profile.text || []).filter((t) => inWin(t.start, S, E))
  const jsons = (profile.json || []).filter((j) => inWin(j.start, S, E))
  const timers = (profile.timers || []).filter((t) => inWin(t.fired, S, E))
  const inputs = (profile.inputs || []).filter((i) => inWin(i.t, S, E) && i.tag !== 'keydown')
  const changes = (profile.changes || []).filter((c) => inWin(c.t, S, E))
  const muts = (profile.mutations || []).filter((m) => inWin(m.t, S, E))
  const events = (profile.events || []).filter((e) => inWin(e.start, S, E) || inWin(e.start + e.duration, S, E))
  // choose the last successful API fetch in the window (search/status/kind/date/reset); allow filter by URL substring
  const urlFilter = opts.urlIncludes || null
  let api = null
  for (let i = fetches.length - 1; i >= 0; i--) {
    if (urlFilter && !String(fetches[i].url).includes(urlFilter)) continue
    api = fetches[i]; break
  }
  const textRec = api ? (texts.find((t) => t.start >= api.start - 2 && t.start <= (api.headersEnd || api.start) + 2000 && (t.url === api.url || !t.url))) || null : null
  let jsonRec = null
  if (textRec) {
    const cands = jsons.filter((j) => j.start >= textRec.end - 5 && j.start <= textRec.end + 1500)
    // prefer the JSON.parse whose input size matches this response body (several APIs can parse concurrently)
    jsonRec = cands.sort((a, b) => {
      const da = Math.abs(a.bytes - textRec.bytes) / Math.max(1, textRec.bytes)
      const db = Math.abs(b.bytes - textRec.bytes) / Math.max(1, textRec.bytes)
      return da - db
    })[0] || null
  }
  const parseEnd = jsonRec ? jsonRec.end : textRec ? textRec.end : api ? (api.headersEnd || api.start) : null
  const mutsAfter = parseEnd != null ? muts.filter((m) => m.t >= parseEnd - 2) : []
  const firstMut = mutsAfter.length ? mutsAfter[0] : null
  const lastMut = mutsAfter.length ? mutsAfter[mutsAfter.length - 1] : null
  // debounce: a timer (100..900ms) fired after an input, before the API fetch
  let db = null
  if (api) {
    const cand = timers.filter((t) => t.fired <= api.start + 8 && t.fired >= S && t.delay >= 100 && t.delay <= 900)
    if (cand.length) {
      const tm = cand[cand.length - 1]
      const inp = [...inputs].reverse().find((i) => i.t <= tm.fired + 2 && i.t >= tm.fired - 1200) || null
      if (inp) db = { input_t: round(inp.t - S), timer_fired_t: round(tm.fired - S), delay_ms: tm.delay, input_to_debounce_ms: round(tm.fired - inp.t), debounce_to_api_start_ms: round(api.start - tm.fired) }
    }
  }
  const seg = {
    phase: phaseName,
    phase_page_ms: round(E - S),
    node_wall_ms: opts.phaseWallMs != null ? round(opts.phaseWallMs) : null,
    typing_and_overhead_before_debounce_ms: db ? round(db.input_t) : null,
    input_to_debounce_ms: db ? db.input_to_debounce_ms : null,
    debounce_delay_ms: db ? db.delay_ms : null,
    debounce_to_api_start_ms: db ? db.debounce_to_api_start_ms : null,
    api: api ? { url: String(api.url).replace(/^https?:\/\/[^/]+/, '').slice(0, 220), status: api.status ?? null, start_t: round(api.start - S), headers_ms: round((api.headersEnd || api.start) - api.start), body_read_ms: textRec ? round(textRec.end - textRec.start) : null, text_bytes: textRec ? textRec.bytes : null, json_parse_ms: jsonRec ? round(jsonRec.end - jsonRec.start) : null, json_bytes: jsonRec ? jsonRec.bytes : null } : null,
    api_count_in_phase: fetches.length,
    api_all_in_phase: fetches.map((f) => ({ url: String(f.url).replace(/^https?:\/\/[^/]+/, '').slice(0, 180), status: f.status ?? null, start_t: round(f.start - S), headers_ms: round((f.headersEnd || f.start) - f.start) })),
    post_parse_to_first_mutation_ms: parseEnd != null && firstMut ? round(firstMut.t - parseEnd) : null,
    mutation_window_ms: firstMut && lastMut ? round(lastMut.t - firstMut.t) : null,
    mutations_in_window: mutsAfter.length,
    last_mutation_to_phase_end_ms: lastMut ? round(E - lastMut.t) : null,
    input_events: inputs.length,
    change_events: changes.length,
    timers_fired: timers.length,
    event_timing_entries: events.map((e) => ({ duration: round(e.duration), interactionId: e.interactionId, name: e.name, target: e.target, inputDelay: round(e.inputDelay), processing: round(e.processing), presentation: round(e.presentation) })),
    segment_note: 'post_parse_to_first_mutation + mutation_window = normalize/index + Vue render/DOM patch（无产品内部 mark 时合并报告）；paint/presentation 以 trace style_layout self + next-frame/INP 观测补充；不是每一段都能精确切到子函数。',
  }
  return seg
}

// ---------------------------------------------------------------------------
// generic scroll probe: scrollTop animation via rAF; blank/duplicate/overlap/frame-gap
// ---------------------------------------------------------------------------
export async function scrollProbe(page, opts = {}) {
  const kind = opts.kind || 'jobs'
  const durationMs = opts.durationMs ?? 1600
  const legs = opts.legs ?? 2
  return await page.evaluate(async ({ kind, durationMs, legs }) => {
    const sleepRaf = () => new Promise((r) => requestAnimationFrame(r))
    const rowSel = kind === 'runs' ? '.scroll [data-history-key]' : '.jobs-list .jr, .jobs-vlist .jr, .vrow .jr, .jobs-list [data-job-key], .jobs-vlist [data-job-key]'
    const scrollerSel = kind === 'runs' ? '.scroll' : null
    function findScroller() {
      if (scrollerSel) { const el = document.querySelector(scrollerSel); if (el && el.scrollHeight > el.clientHeight + 30) return { el, isWindow: false }; }
      const vroot = document.querySelector('[data-jobs-virtual-scroll], .jobs-vlist')
      if (vroot && vroot.scrollHeight > vroot.clientHeight + 30) {
        const cs = getComputedStyle(vroot)
        if (/(auto|scroll)/.test(cs.overflowY)) return { el: vroot, isWindow: false }
      }
      const list = document.querySelector('.jobs-list')
      let el = list
      while (el) {
        const cs = getComputedStyle(el)
        if (el.scrollHeight > el.clientHeight + 50 && /(auto|scroll)/.test(cs.overflowY)) return { el, isWindow: false }
        el = el.parentElement
      }
      return { el: document.scrollingElement || document.documentElement, isWindow: true }
    }
    const { el, isWindow } = findScroller()
    const getTop = () => (isWindow ? (window.scrollY || document.documentElement.scrollTop || 0) : el.scrollTop)
    const setTop = (y) => { if (isWindow) window.scrollTo(0, y); else el.scrollTop = y }
    const maxScroll = isWindow ? Math.max(0, document.documentElement.scrollHeight - window.innerHeight) : Math.max(0, el.scrollHeight - el.clientHeight)
    let startY = 0
    if (isWindow) {
      const list = document.querySelector('.jobs-list, .jobs-vlist, [data-jobs-virtual-scroll]')
      const lr = list ? list.getBoundingClientRect() : null
      startY = lr ? Math.max(0, Math.min(maxScroll, Math.round(lr.top + (window.scrollY || 0) - 8))) : 0
    }
    const endY = maxScroll
    if (endY - startY < 20) return { ok: false, reason: 'not scrollable', maxScroll, startY, endY }
    setTop(startY); await sleepRaf(); await sleepRaf()
    const legMs = Math.max(150, durationMs / legs)
    const keyOf = (e) => e.getAttribute('data-job-key') || e.getAttribute('data-history-key') || (e.closest('[data-vrow-key]') && e.closest('[data-vrow-key]').getAttribute('data-vrow-key')) || (e.closest('[data-history-key]') && e.closest('[data-history-key]').getAttribute('data-history-key')) || (e.querySelector && e.querySelector('.jr-id') && e.querySelector('.jr-id').textContent) || ''
    let blankFrames = 0, dupFrames = 0, overlapFrames = 0, frames = 0, maxGap = 0, maxRowsInDom = 0, maxVisible = 0, maxDom = 0, lastT = performance.now(), missingKeyFrames = 0
    const samples = []
    const t0 = performance.now()
    for (let leg = 0; leg < legs; leg++) {
      const from = leg % 2 === 0 ? startY : endY
      const to = leg % 2 === 0 ? endY : startY
      const s0 = performance.now()
      for (;;) {
        const u = Math.min(1, (performance.now() - s0) / legMs)
        const y = from + (to - from) * u
        setTop(y)
        await sleepRaf()
        const t = performance.now()
        const gap = t - lastT; lastT = t; if (gap > maxGap) maxGap = gap
        const vp = isWindow ? { top: 0, bottom: window.innerHeight } : el.getBoundingClientRect()
        const els = [...document.querySelectorAll(rowSel)]
        const seen = new Set(); let vis = 0; let dup = 0; let ov = 0; let prevBottom = -Infinity
        const rects = []
        for (const e of els) {
          if (e.offsetParent === null) continue
          if (e.closest && e.parentElement && e.parentElement.closest && e.parentElement.closest('.hrow-wrap')) continue
          const r = e.getBoundingClientRect()
          if (r.bottom > vp.top + 1 && r.top < vp.bottom - 1) {
            vis++
            const k = keyOf(e); if (!k) { /* group header has no key */ } else { if (seen.has(k)) dup++; seen.add(k) }
            rects.push({ top: Math.round(r.top), bottom: Math.round(r.bottom), key: k })
          }
        }
        rects.sort((a, b) => a.top - b.top)
        for (let i = 1; i < rects.length; i++) if (rects[i].top < rects[i - 1].bottom - 1) ov++
        frames++
        if (els.length > maxRowsInDom) maxRowsInDom = els.length
        if (vis > maxVisible) maxVisible = vis
        const dn = document.getElementsByTagName('*').length; if (dn > maxDom) maxDom = dn
        const cur = getTop()
        if (vis === 0 && cur > startY + 5 && cur < endY - 5) blankFrames++
        if (dup > 0) dupFrames++
        if (ov > 0) overlapFrames++
        if (samples.length < 12 && frames % 9 === 0) samples.push({ t: Math.round(t - t0), y: Math.round(cur), rows: els.length, vis, dup, ov })
        if (u >= 1) break
      }
    }
    return { ok: true, is_window_scroll: isWindow, scroll_start: Math.round(startY), scroll_end: Math.round(endY), frames, duration_ms: Math.round(performance.now() - t0), blank_frames: blankFrames, duplicate_frames: dupFrames, overlap_frames: overlapFrames, max_frame_gap_ms: Math.round(maxGap), max_rows_in_dom: maxRowsInDom, max_visible_rows: maxVisible, max_dom_nodes: maxDom, samples }
  }, { kind, durationMs, legs })
}

// ---------------------------------------------------------------------------
// common API mocks for A fixtures (all /api/** mocked → deterministic, no QA noise)
// ---------------------------------------------------------------------------
export async function attachApiCatchAll(page, opts = {}) {
  const log = opts.log || { count: 0, byPath: {} }
  const authMode = opts.authMode || '401'
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    let u
    try { u = new URL(req.url()) } catch { return route.continue() }
    const p = u.pathname
    if (opts.handledPaths && opts.handledPaths.has(p)) return route.fallback()
    log.count++
    log.byPath[p] = (log.byPath[p] || 0) + 1
    const jsonHeaders = { 'content-type': 'application/json; charset=utf-8' }
    if (p === '/api/auth/me' && authMode === '401') {
      return route.fulfill({ status: 401, headers: jsonHeaders, body: JSON.stringify({ error: 'unauthorized' }) })
    }
    if (p === '/api/health') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify({ ok: true, name: 'data2x', version: '0.12.9', role: 'all', db: 'ok' }) })
    if (p === '/api/overview') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify(opts.overview || { connections: 0, jobs: 0, jobs_enabled: 0, runs_today: 0, ok_today: 0, failed_today: 0, st_ok: 0, st_url: '', engine: 'mock', recent: [] }) })
    if (p === '/api/connections') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify(opts.connections || []) })
    if (p === '/api/chains') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify([]) })
    if (p === '/api/runs' && req.method() === 'GET') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify([]) })
    if (p === '/api/runs/stats') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify({}) })
    if (p === '/api/runs/all' && req.method() === 'GET') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify({ from: u.searchParams.get('from') || '', to: u.searchParams.get('to') || '', kind: u.searchParams.get('kind') || 'all', items: [], next_cursor: null, has_more: false, total: 0 }) })
    if (p === '/api/job-graph') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify({ nodes: [], edges: [] }) })
    if (p === '/api/jobs' && req.method() === 'GET') return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify(opts.jobsList || []) })
    return route.fulfill({ status: 200, headers: jsonHeaders, body: JSON.stringify({}) })
  })
  return log
}

export function makeRunsItems(n) {
  const kinds = ['table', 'table', 'table', 'view', 'chain']
  const out = []
  for (let i = 0; i < n; i++) {
    const kind = kinds[i % kinds.length]
    const day = 16 - Math.floor(i / 360)
    const base = Date.UTC(2026, 11, Math.max(1, day), 23, 59, 0) - (i % 360) * 60000
    const started = new Date(base).toISOString()
    const failed = i % 7 === 0
    const running = !failed && i % 11 === 0
    const stopped = !failed && !running && i % 13 === 0
    const status = failed ? 'FAILED' : running ? 'RUNNING' : stopped ? 'STOPPED' : 'SUCCEEDED'
    const name = kind === 'table'
      ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步 ${String(i).padStart(5, '0')}`
      : kind === 'chain' ? `SO 变更队列（ZUPDTIMESTAMP） #${i}` : `qa_view_${String(i % 30).padStart(3, '0')} · mv_${i}`
    const item = { kind, id: 100000 + i, job_id: 1000 + i, job_name: kind === 'table' ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步` : kind === 'chain' ? 'SO 变更队列' : `qa_view_${String(i % 30).padStart(3, '0')}`, name, status, started_at: started, finished_at: status === 'RUNNING' ? null : new Date(base + 12000).toISOString(), total: kind === 'table' ? 3 : kind === 'chain' ? (i % 281) + 1 : 1, ok: failed ? 0 : kind === 'table' ? 3 : (i % 281) + 1, failed: failed ? 1 : 0, ms: 12000 }
    if (kind === 'chain') { item.window = `2026112501${String(i % 60).padStart(2, '0')} → 2026112509${String(i % 60).padStart(2, '0')}`; item.message = failed ? `窗口 202611250... ${(i % 281) + 1} 张单据（run #${1000 + i}） FAILED：连接超时` : `窗口 202611250... ${(i % 281) + 1} 张单据（run #${1000 + i}） SUCCEEDED` }
    else if (kind === 'view') item.message = failed ? `视图同步失败：Doris 查询超时（mv_${i}）` : null
    else if (failed) item.message = `同步失败：连接超时（第 ${i} 条），请检查 HANA 连接`
    else item.message = null
    out.push(item)
  }
  return out
}

const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const U64 = 0xffffffffffffffffn
export function fnv1a64(s) {
  let h = FNV_OFFSET
  for (const b of Buffer.from(String(s), 'utf8')) { h ^= BigInt(b); h = (h * FNV_PRIME) & U64 }
  return h.toString(16).padStart(16, '0')
}
export function makeRunsAllCursor(offset, { from, to, kind, status, keyword }) {
  const fields = ['runs-all', from || '', to || '', kind || 'all', status || 'all', (keyword || '').trim(), 'started_at', 'desc']
  const fp = fnv1a64(fields.map((p) => `${Buffer.byteLength(p, 'utf8')}:${p}`).join(''))
  return Buffer.from(JSON.stringify({ v: 1, endpoint: 'runs-all', sort: 'started_at', order: 'desc', fp, key: [offset] }), 'utf8').toString('base64url')
}
export function decodeRunsAllCursor(raw) {
  if (!raw) return 0
  try { const t = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8')); if (t && t.endpoint === 'runs-all' && Array.isArray(t.key) && typeof t.key[0] === 'number') return Math.max(0, Math.trunc(t.key[0])) } catch {}
  return 0
}
const STATUS_OK = new Set(['SUCCEEDED', 'SUCCESS'])
export function runsMatches(item, kind, status, keyword) {
  if (kind && kind !== 'all' && item.kind !== kind) return false
  if (status && status !== 'all') {
    if (status === 'ok' && !STATUS_OK.has(item.status)) return false
    if (status === 'fail' && item.status !== 'FAILED' && item.status !== 'PARTIAL') return false
    if (status === 'running' && item.status !== 'RUNNING') return false
    if (status === 'stopped' && item.status !== 'STOPPED') return false
  }
  if (keyword) {
    const hay = `${item.name || ''} ${item.job_name || ''} ${item.message || ''} ${item.window || ''} ${item.id}`.toLowerCase()
    if (!hay.includes(keyword.toLowerCase())) return false
  }
  return true
}

/** Runs mock used by A/B/C. `singlePageFirst` returns ALL matched items on first no-cursor request (non-contract loaded-state fixture). */
export async function attachRunsMock(page, items, opts = {}) {
  const state = { requests: [], firstServed: false, items, delay: opts.delay ?? 0 }
  const pageSize = opts.pageSize ?? 100
  await page.route(/\/api\/runs\/all(\?|$)/, async (route) => {
    const req = route.request()
    if (req.method() !== 'GET') return route.continue()
    let u; try { u = new URL(req.url()) } catch { return route.continue() }
    const kind = u.searchParams.get('kind') || 'all'
    if (u.searchParams.get('pagination') !== 'cursor') return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind, items: [] } })
    const status = u.searchParams.get('status') || 'all'
    const keyword = (u.searchParams.get('keyword') || '').trim()
    const cursor = u.searchParams.get('cursor') || ''
    const limitReq = Number(u.searchParams.get('limit') || pageSize)
    const offset = decodeRunsAllCursor(cursor)
    const matched = opts.oversizedFirst && !cursor ? items : items.filter((it) => runsMatches(it, kind, status, keyword))
    let take, hasMore, next
    if (opts.singlePageFirst) { take = matched; hasMore = false; next = null }
    else if (opts.oversizedFirst && !cursor) { take = matched; hasMore = false; next = null }
    else {
      const cap = Math.min(Math.max(1, limitReq || pageSize), pageSize)
      take = matched.slice(offset, offset + cap)
      hasMore = offset + cap < matched.length
      next = hasMore ? makeRunsAllCursor(offset + cap, { from: u.searchParams.get('from') || '', to: u.searchParams.get('to') || '', kind, status, keyword }) : null
    }
    if (!cursor) state.firstServed = true
    const rec = { at: now(), kind, status, keyword, cursor, offset, limit: limitReq, returned: take.length, matched: matched.length, hasMore }
    state.requests.push(rec)
    if (state.delay > 0) await sleep(state.delay)
    return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind, items: take, next_cursor: next, has_more: hasMore, total: opts.total === false ? null : matched.length } })
  })
  return state
}

// ---------------------------------------------------------------------------
// Round6 real-input scroll trajectory (Playwright mouse.wheel + keyboard) with in-page rAF monitor
// ---------------------------------------------------------------------------
export async function realScrollTrajectory(page, opts = {}) {
  const kind = opts.kind || 'runs'
  const wheelSteps = opts.wheelSteps ?? 24
  const stepDelayMs = opts.stepDelayMs ?? 26
  const doKeyboard = opts.keyboard !== false
  const sel = kind === 'runs' ? '.scroll' : '[data-jobs-virtual-scroll], .jobs-vlist'
  const pre = await page.evaluate(({ kind }) => {
    const sc = kind === 'runs' ? document.querySelector('.scroll') : document.querySelector('[data-jobs-virtual-scroll], .jobs-vlist')
    if (!sc) return { ok: false, reason: 'no scroller' }
    const r = sc.getBoundingClientRect()
    return { ok: true, top: r.top, left: r.left, width: r.width, height: r.height, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight }
  }, { kind })
  if (!pre.ok) return { ok: false, reason: pre.reason }
  try { await page.locator(sel).first().focus({ timeout: 5000 }); await page.keyboard.press('Home'); await sleep(150) } catch {}
  await page.evaluate(({ kind }) => {
    const state = { active: true, kind, frames: 0, gaps: [], blank: 0, maxBlankConsec: 0, consec: 0, dup: 0, overlap: 0, maxRows: 0, maxVisible: 0, maxDom: 0, samples: [], start: performance.now() }
    const rowSel = kind === 'runs' ? '.scroll [data-history-key]' : '.jobs-list .jr, .jobs-vlist .jr, .vrow .jr'
    const sc = kind === 'runs' ? document.querySelector('.scroll') : (document.querySelector('[data-jobs-virtual-scroll], .jobs-vlist') || null)
    const keyOf = (e) => e.getAttribute('data-history-key') || e.getAttribute('data-job-key') || (e.closest && e.closest('[data-vrow-key]') && e.closest('[data-vrow-key]').getAttribute('data-vrow-key')) || (e.closest && e.closest('[data-history-key]') && e.closest('[data-history-key]').getAttribute('data-history-key')) || ''
    let last = performance.now()
    function frame() {
      if (!state.active) return
      const t = performance.now()
      const gap = t - last; last = t
      if (state.frames > 0) state.gaps.push(gap)
      const r = sc ? sc.getBoundingClientRect() : { top: 0, bottom: innerHeight }
      const top = r.top, bottom = r.bottom
      const maxScroll = sc ? Math.max(0, sc.scrollHeight - sc.clientHeight) : 0
      const cur = sc ? sc.scrollTop : 0
      const els = [...document.querySelectorAll(rowSel)]
      const seen = new Set(); let vis = 0; let dup = 0; const rects = []
      for (const e of els) {
        const er = e.getBoundingClientRect()
        if (er.bottom > top + 1 && er.top < bottom - 1) {
          vis++
          const k = keyOf(e); if (k) { if (seen.has(k)) dup++; seen.add(k) }
          rects.push({ top: er.top, bottom: er.bottom })
        }
      }
      rects.sort((a, b) => a.top - b.top); let ov = 0; for (let i = 1; i < rects.length; i++) if (rects[i].top < rects[i - 1].bottom - 1) ov++
      const blank = vis === 0 && cur > 5 && cur < maxScroll - 5
      if (blank) { state.blank++; state.consec++; if (state.consec > state.maxBlankConsec) state.maxBlankConsec = state.consec } else state.consec = 0
      if (dup > 0) state.dup++
      if (ov > 0) state.overlap++
      state.frames++
      if (els.length > state.maxRows) state.maxRows = els.length
      if (vis > state.maxVisible) state.maxVisible = vis
      if (state.frames % 4 === 1) { const dn = document.getElementsByTagName('*').length; if (dn > state.maxDom) state.maxDom = dn }
      if (state.samples.length < 500) state.samples.push({ t: Math.round(t - state.start), y: Math.round(cur), rows: els.length, vis, blank: blank ? 1 : 0 })
      requestAnimationFrame(frame)
    }
    window.__r6scroll = state
    requestAnimationFrame(frame)
  }, { kind })
  const cx = Math.round(pre.left + pre.width / 2), cy = Math.round(pre.top + Math.min(pre.height / 2, 300))
  await page.mouse.move(cx, cy)
  const maxScroll = Math.max(0, pre.scrollHeight - pre.clientHeight)
  const step = Math.max(80, Math.ceil(maxScroll / Math.max(1, wheelSteps)))
  let wheelActual = 0
  const tWheel0 = Date.now()
  for (let i = 0; i < wheelSteps; i++) { await page.mouse.wheel(0, step); wheelActual += step; await sleep(stepDelayMs) }
  const tWheel = Date.now() - tWheel0
  let tKeyboard = 0
  if (doKeyboard) {
    const tk0 = Date.now()
    try {
      await page.locator(sel).first().focus({ timeout: 5000 })
      await page.keyboard.press('End'); await sleep(160)
      await page.keyboard.press('Home'); await sleep(160)
      await page.keyboard.press('PageDown'); await sleep(80)
      await page.keyboard.press('PageDown'); await sleep(80)
    } catch {}
    tKeyboard = Date.now() - tk0
  }
  const tBack0 = Date.now()
  await page.mouse.move(cx, cy); await page.mouse.wheel(0, -Math.ceil(maxScroll / 2)); await sleep(140)
  const tBack = Date.now() - tBack0
  const raw = await page.evaluate(() => {
    const s = window.__r6scroll; s.active = false
    const gaps = s.gaps.slice().sort((a, b) => a - b)
    const nr = (p) => gaps.length ? gaps[Math.min(gaps.length - 1, Math.max(0, Math.ceil(p * gaps.length) - 1))] : null
    const med = gaps.length ? (gaps.length % 2 ? gaps[(gaps.length - 1) / 2] : (gaps[gaps.length / 2 - 1] + gaps[gaps.length / 2]) / 2) : null
    return {
      frames: s.frames, duration_ms: Math.round(performance.now() - s.start), blank_frames: s.blank, blank_ratio: s.frames ? +(s.blank / s.frames).toFixed(4) : 0, max_consecutive_blank_frames: s.maxBlankConsec,
      duplicate_frames: s.dup, overlap_frames: s.overlap, max_rendered_rows: s.maxRows, max_visible_rows: s.maxVisible, max_dom_nodes: s.maxDom,
      frame_gap_median_ms: med == null ? null : +med.toFixed(2), frame_gap_p75_ms: nr(.75) == null ? null : +nr(.75).toFixed(2), frame_gap_p95_ms: nr(.95) == null ? null : +nr(.95).toFixed(2), frame_gap_max_ms: gaps.length ? +gaps[gaps.length - 1].toFixed(2) : null,
      frame_gap_samples: gaps.map((x) => +x.toFixed(1)).slice(0, 200), samples: s.samples.slice(-80),
    }
  })
  return { ok: true, driver: 'Playwright page.mouse.wheel (real pointer wheel) + Locator.focus + keyboard End/Home/PageDown (real keyboard)', wheel_steps: wheelSteps, step_px: step, wheel_total_px: wheelActual, keyboard: doKeyboard ? ['End', 'Home', 'PageDown', 'PageDown'] : [], input_timing_ms: { wheel: tWheel, keyboard: tKeyboard, wheel_back: tBack, total_input_phase: Date.now() - tWheel0 }, monitor_note: 'in-page rAF monitor reads DOM each frame (probe overhead included; same for baseline/after; not a pure user frame metric; used alongside real input)', ...raw }
}
