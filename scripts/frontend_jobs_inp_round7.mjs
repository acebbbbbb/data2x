#!/usr/bin/env node
/**
 * Round 7 JOBS-INP-03 — Jobs B 交互 INP n≥20 独立 context harness。
 *
 * 5 个 interaction（load-more / search / status-filter / reset / rapid-repeated-input）：
 * - 每个 measured sample 用**独立 browser context**，2000 mock-flow（page.route `/api/jobs/groups` 50/页 cursor；
 *   shell API 也全 mock；baseline 使用自建静态 stub 服务 `r7-baseline-dist`，after 使用 QA 18877/最终 build）；
 * - 真实 Playwright pointer/keyboard locator（click / pressSequentially / keyboard；status 鼠标打开+键盘选择）；
 * - 每次测：Event Timing interactionId entries（INP proxy = action 窗口内 interactionId>0 的 max duration；
 *   记录 inputDelay/processing/presentation）、web-vitals onINP（__d2xPerf.snapshot().inp）、e2e wall-clock、
 *   debounce wait（last input→API start）、API wait（headers/body/JSON.parse）、accumulator append（diagnostics）、
 *   post-parse→DOM mutation、LongTask/LOAF（action 窗口内）、系统 CPU load、interactionId coverage。
 * - 代表样本另跑 CDP trace（不混入 n=20 统计），保存 gz + trace 分段归因。
 * - 判定：每 interaction 独立 median≤200 / P95≤500 / LongTask≤200 / n_valid≥20 / 有有效 interactionId；
 *   全满足才 PASS；status 无有效 interactionId → NOT_MEASURED（不得 pass）；整体 targets.JOBS-B-INP PASS 仅当全部 PASS。
 *
 * 用法：
 *   node scripts/frontend_jobs_inp_round7.mjs --phase=baseline --n=20 --warmup=1 \
 *        --static-dist=data/_testtmp/r7-baseline-dist --json=docs/audit/frontend-jobs-inp-round7-baseline.json
 *   node scripts/frontend_jobs_inp_round7.mjs --phase=after --base=http://127.0.0.1:18877 --n=20 --warmup=1 \
 *        --json=docs/audit/frontend-jobs-inp-round7-after.json
 *   --only=load-more,search,status-filter,reset,rapid-repeated-input  --no-trace  --trace-samples=1
 *   --label=quiet|contended  (记录环境注释；contended 文件不覆盖 quiet)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import {
  loadPlaywright, collectSourceState, sourceReportFields, collectEnvironment, commandInfo,
} from './lib/audit-meta.mjs'
import {
  parseArgs, stats, sleep, round, startStaticProxy, readDistIdentity, startTrace, stopTrace, saveTrace, relPath,
} from './lib/perf-round5-lib.mjs'
import { makeJobsDataset, attachJobsMocks } from './lib/perf-round4-jobsform.mjs'

const args = parseArgs()
const PHASE = String(args.phase || 'baseline').toLowerCase()
if (!['baseline', 'after'].includes(PHASE)) { console.error('--phase must be baseline|after'); process.exit(2) }
const N = Math.max(1, Number(args.n ?? 20))
/** Round7 R7-05：每交互必须 n_valid>=N；先采 attempts，valid 不足则补采，全部 invalid attempts 保留、不挑好样本。 */
const MAX_EXTRA = Math.max(0, Number(args['max-extra'] ?? 6))
/** Round7：EventTiming entry 在交互完成+下一次绘制后才交付；旧 900ms 等待在 presentation 很长时会误判 invalid。 */
const EVENT_SETTLE_MS = Math.max(600, Number(args['event-settle-ms'] ?? 5000))
const WARMUP = Math.max(0, Number(args.warmup ?? 1))
const TRACE_SAMPLES = args['no-trace'] ? 0 : Math.max(0, Number(args['trace-samples'] ?? 1))
const ONLY = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null
const LABEL = String(args.label || (args.contended ? 'contended' : 'quiet'))
const OUT = path.resolve(String(args.json || `docs/audit/frontend-jobs-inp-round7-${PHASE}.json`))
const TRACE_DIR = path.resolve(String(args.traces || `docs/audit/frontend-jobs-inp-round7-traces/${PHASE}${LABEL === 'quiet' ? '' : '-' + LABEL}`))
const DIST_DIR = path.resolve(String(args['static-dist'] || 'data/_testtmp/r7-baseline-dist'))
const QA_BASE = String(args.base || args.qa || 'http://127.0.0.1:18877').replace(/\/$/, '')
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const DATASET_N = Number(args.dataset || 2000)
// search/rapid 用 ASCII 关键词：真实 keyboard.type 会产生 keydown/keypress/keyup（有 interactionId）；
// 中文 pressSequentially 在 headless 只产生 beforeinput/input（Event Timing interactionId=0，不可用作 INP）。
const SEARCH_KEYWORD = String(args.keyword || 'Mock')
const RAPID_FINAL = 'Mock' // ASCII（真实 keydown/input；数据集所有名字都含 R4 Mock）
const THRESHOLDS = { median_ms: 200, p95_ms: 500, longtask_max_ms: 200, n: N }
const SCENARIOS = [
  { id: 'load-more', title: 'Jobs load-more（点击加载更多，50→100）' },
  { id: 'search', title: 'Jobs search（点击搜索框 + 真实 keyboard.type("Mock")，240ms debounce；keydown/input 有 interactionId）' },
  { id: 'status-filter', title: 'Jobs status filter（真实鼠标 click + 键盘 Arrow/Enter 选择 select）' },
  { id: 'reset', title: 'Jobs reset（已筛选状态 URL 进入，点击重置筛选）' },
  { id: 'rapid-repeated-input', title: 'Jobs rapid repeated input（连续键入/退格/再键入，debounce 合并）' },
].filter((s) => !ONLY || ONLY.includes(s.id))
if (!SCENARIOS.length) { console.error('no valid --only interaction'); process.exit(2) }

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const nowMs = () => performance.now()
function readProcLoad() {
  const cpus = os.cpus()
  let idle = 0; let total = 0
  for (const c of cpus) { for (const v of Object.values(c.times)) total += v; idle += c.times.idle }
  return { at: new Date().toISOString(), idle, total, cpus: cpus.length, loadavg: os.loadavg(), freemem_mb: round(os.freemem() / 1048576, 1), totalmem_mb: round(os.totalmem() / 1048576, 1) }
}
function cpuPctBetween(a, b) {
  const dt = b.total - a.total; const di = b.idle - a.idle
  if (dt <= 0) return null
  return round(Math.max(0, Math.min(100, (1 - di / dt) * 100)), 1)
}

async function identifyServed(base) {
  const idxRes = await fetch(base + '/', { headers: { 'cache-control': 'no-cache' } })
  const idxText = await idxRes.text()
  const m = idxText.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/)
  const result = { base, index_name: m ? m[1] : null, index_html_sha256: sha256(Buffer.from(idxText)), index_sha256: null, index_bytes: null, assets: [] }
  if (m) {
    const r = await fetch(base + '/assets/' + m[1])
    const b = Buffer.from(await r.arrayBuffer())
    result.index_sha256 = sha256(b); result.index_bytes = b.length
  }
  return result
}

/** 采集 2000 mock-flow（50/页）所需模板（QA 只读 /api/jobs；不可用时简化模板）。 */
async function fetchSeedJobs() {
  try {
    const r = await fetch(QA_BASE + '/api/jobs', { signal: AbortSignal.timeout(6000) })
    if (r.ok) {
      const arr = await r.json()
      if (Array.isArray(arr)) {
        const withTables = arr.find((j) => j && Array.isArray(j.tables) && j.tables.length)
        if (withTables) return arr
      }
    }
  } catch { /* fallback */ }
  return [{
    id: 999001, name: 'seed', source_conn_id: 1, target_conn_id: 2, target_db: 'WH', cron: '', enabled: true, parallelism: 1,
    verify_rows: false, tables: [{ source_schema: 'SAP', source_table: 'T1', target_table: 'T1', columns: [], all_columns: true, load_mode: 'full', slice_days: 0 }], created_at: '2026-12-01T00:00:00Z',
  }]
}

/* ========================================================================== */
/* Probe init script（page.addInitScript；轻量、不注入 MutationObserver 大对象）  */
/* ========================================================================== */
const PROBE_INIT = `(() => {
  const P = performance;
  const probe = window.__d2xR7 = {
    t0: P.now(), events: [], longtasks: [], loaf: [], fetches: [], jsonParses: [], mutations: [],
    inputs: [], changes: [], keys: [], clicks: [], pointers: [], errors: [], actionStart: null,
  };
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (probe.events.length >= 1200) return;
        probe.events.push({ startTime: e.startTime, duration: e.duration, interactionId: e.interactionId || 0, name: e.name, entryType: e.entryType || '', processingStart: e.processingStart ?? null, processingEnd: e.processingEnd ?? null, cancelable: e.cancelable ?? null });
      }
    });
    po.observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch (e) { probe.errors.push('eventObserver:' + String(e)); }
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (probe.longtasks.length >= 200) return;
        probe.longtasks.push({ startTime: e.startTime, duration: e.duration, name: e.name || 'longtask', entryType: e.entryType || '' });
      }
    });
    po.observe({ type: 'longtask', buffered: true });
  } catch (e) { probe.errors.push('longtaskObserver:' + String(e)); }
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (probe.loaf.length >= 80) return;
        probe.loaf.push({ startTime: e.startTime, duration: e.duration, blockingDuration: e.blockingDuration ?? null, renderStart: e.renderStart ?? null, styleAndLayoutStart: e.styleAndLayoutStart ?? null, scripts: (e.scripts || []).slice(0, 8).map((s) => ({ name: String(s.name || '').slice(0, 80), invoker: String(s.invoker || '').slice(0, 80), duration: s.duration, invokerType: s.invokerType || '', sourceURL: String(s.sourceURL || '').slice(0, 160) })) });
      }
    });
    po.observe({ type: 'long-animation-frame', buffered: true });
  } catch (e) { probe.errors.push('loafObserver:' + String(e)); }
  const push = (arr, cap, e) => { if (arr.length < cap) arr.push(e); };
  for (const type of ['keydown', 'keyup', 'input', 'change', 'pointerdown', 'mousedown', 'mouseup', 'click']) {
    window.addEventListener(type, (e) => {
      const t = e.target || {};
      const rec = { t: P.now(), type, key: e.key || '', tag: t.tagName || '', cls: String(t.className || '').slice(0, 40), aria: t.getAttribute ? (t.getAttribute('aria-label') || '') : '', valueLen: typeof t.value === 'string' ? t.value.length : null };
      if (type === 'input') push(probe.inputs, 300, rec);
      else if (type === 'change') push(probe.changes, 100, rec);
      else if (type === 'keydown' || type === 'keyup') push(probe.keys, 300, rec);
      else if (type === 'click') push(probe.clicks, 100, rec);
      else push(probe.pointers, 200, rec);
    }, true);
  }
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
        const meta = { url, method, start, headersEnd: P.now(), status: res.status };
        respMeta.set(res, meta);
        if (probe.fetches.length < 200) probe.fetches.push(meta);
        return res;
      } catch (e) {
        if (probe.fetches.length < 200) probe.fetches.push({ url, method, start, headersEnd: P.now(), error: String(e).slice(0, 160) });
        throw e;
      }
    };
    const origText = Response.prototype.text;
    Response.prototype.text = async function() {
      const meta = respMeta.get(this) || {};
      const start = P.now();
      const txt = await origText.call(this);
      const end = P.now();
      meta.textStart = start; meta.textEnd = end; meta.bytes = typeof txt === 'string' ? txt.length : 0;
      return txt;
    };
    const origJson = JSON.parse;
    JSON.parse = function(s, reviver) {
      const start = P.now();
      const out = origJson.call(this, s, reviver);
      const end = P.now();
      if (typeof s === 'string' && s.length > 200) {
        let owner = null;
        for (let i = probe.fetches.length - 1; i >= 0; i--) {
          const f = probe.fetches[i];
          if (f.textEnd && f.textEnd >= start - 80 && !f.jsonEnd) { owner = f; break; }
        }
        if (owner) { owner.jsonStart = start; owner.jsonEnd = end; }
        if (probe.jsonParses.length < 100) probe.jsonParses.push({ start, end, bytes: s.length, url: owner ? owner.url : '' });
      }
      return out;
    };
  } catch (e) { probe.errors.push('fetchPatch:' + String(e)); }
  try {
    new MutationObserver((list) => {
      let added = 0; let removed = 0;
      for (const m of list) { added += m.addedNodes ? m.addedNodes.length : 0; removed += m.removedNodes ? m.removedNodes.length : 0; }
      if (probe.mutations.length < 600) probe.mutations.push({ t: P.now(), added, removed });
    }).observe(document, { childList: true, subtree: true });
  } catch (e) { probe.errors.push('mutationObserver:' + String(e)); }
})();`

/* ========================================================================== */
/* Mock shell ecosystem（baseline static stub 无 upstream；全部 /api 走 mock）     */
/* ========================================================================== */
function installShellMocks(page, state) {
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  return page.route('**/api/**', async (route) => {
    const req = route.request(); const u = new URL(req.url()); const p = u.pathname
    state.shellRequests.push({ path: p, method: req.method(), at: Date.now() })
    if (p === '/api/health') return json(route, 200, { ok: true, db: 'ok', name: 'data2x', role: 'all', version: '0.12.9' })
    if (p === '/api/auth/me') return json(route, 401, { error: '未登录或会话已过期，请重新登录' })
    if (p === '/api/overview') return json(route, 200, { connections: 0, jobs: 0, jobs_enabled: 0 })
    if (p === '/api/connections' || p.startsWith('/api/connections/')) return json(route, 200, [])
    if (p === '/api/chains') return json(route, 200, [])
    if (p === '/api/job-graph') return json(route, 200, { nodes: [], edges: [] })
    if (p === '/api/runs') return json(route, 200, [])
    if (p === '/api/runs/all') return json(route, 200, { from: '', to: '', kind: 'all', items: [] })
    if (p.startsWith('/api/diag/') || p.startsWith('/api/perf')) return json(route, 200, { ok: true })
    state.unhandled.push({ path: p, method: req.method() })
    return json(route, 404, { error: 'r6 mock shell: not found ' + p })
  })
}

/* ========================================================================== */
/* 页面等待 / 场景 setup & action                                             */
/* ========================================================================== */
async function waitBaseReady(page, timeout = 30000) {
  await page.waitForSelector('main.view', { timeout })
  await page.waitForFunction(() => {
    const root = document.querySelector('.jobs-page')
    const hook = window.__D2X_JOBS_VIRTUAL__
    const snap = hook && typeof hook.snapshot === 'function' ? hook.snapshot() : null
    if (!root || !snap) return false
    if (root.getAttribute('data-jobs-loading') === '1' || root.getAttribute('data-jobs-loading-more') === '1') return false
    if (document.querySelector('.jobs-loading-note')) return false
    return snap.loadedEntries > 0 && snap.accumulator && !snap.accumulator.loading && !snap.accumulator.loadingMore
  }, null, { timeout, polling: 'raf' })
  await page.waitForTimeout(180)
}
async function getSnap(page) {
  return page.evaluate(() => {
    const h = window.__D2X_JOBS_VIRTUAL__
    return h && typeof h.snapshot === 'function' ? h.snapshot() : null
  })
}
/**
 * rAF polling（与 Round5 waitJobsChanged 同款）：等待期间持续请求动画帧 / 让 headless 正常呈现下一帧；
 * 注意这不是为了“制造更快 INP”——Event Timing presentation 仍由浏览器按实际绘制帧计算，只是避免
 * Node 侧 sleep+CDP evaluate 轮询时页面无 rAF 调度导致的测量伪影；baseline/after 完全同一实现。
 */
async function waitLoaded(page, mode, timeout = 15000) {
  await page.waitForFunction((mode) => {
    const root = document.querySelector('.jobs-page')
    const hook = window.__D2X_JOBS_VIRTUAL__
    const snap = hook && typeof hook.snapshot === 'function' ? hook.snapshot() : null
    if (!root || !snap || !snap.accumulator) return false
    if (root.getAttribute('data-jobs-loading') === '1' || root.getAttribute('data-jobs-loading-more') === '1') return false
    if (snap.accumulator.loading || snap.accumulator.loadingMore) return false
    const url = location.href
    if (mode === 'base') return snap.loadedEntries === 50
    if (mode === 'more100') return snap.loadedEntries >= 100
    if (mode === 'search') return snap.loadedEntries === 50 && /[?&]q=/.test(url)
    if (mode === 'status') return snap.loadedEntries > 0 && /[?&]status=/.test(url)
    if (mode === 'resetSetup') return snap.loadedEntries > 0 && /[?&]status=enabled/.test(url)
    if (mode === 'reset') return snap.loadedEntries === 50 && !/[?&](q|status)=/.test(url)
    return false
  }, mode, { timeout, polling: 'raf' })
  return true
}
/**
 * 等 EventTiming entries 交付稳定：以页面 probe events 长度连续 280ms 无变化为准（最多 EVENT_SETTLE_MS）。
 * 这样最后一个键盘/点击交互的 entry 即使 presentation > 1s 也会被等齐，再计算 actionEnd/INP proxy；
 * 不改变浏览器生成的真实 duration，只是不在 entry 尚未交付时提前读走（R6 load-more invalid 的根因之一）。
 */
async function waitEventQuiescence(page, maxMs = EVENT_SETTLE_MS) {
  const t0 = Date.now()
  let last = -1
  let stable = 0
  while (Date.now() - t0 < maxMs) {
    const n = await page.evaluate(() => (window.__d2xR7 && window.__d2xR7.events ? window.__d2xR7.events.length : 0)).catch(() => 0)
    if (n === last) stable += 100
    else {
      stable = 0
      last = n
    }
    if (stable >= 280) break
    await sleep(100)
  }
  return Date.now() - t0
}
async function setupScenario(page, id) {
  const root = args.__baseUrl
  if (id === 'reset') {
    const url = `${root}/jobs?perf=1&perf-interval=60000&perf-detail=1&q=${encodeURIComponent(SEARCH_KEYWORD)}&status=enabled`
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await waitBaseReady(page)
    await waitLoaded(page, 'resetSetup')
    return
  }
  await page.goto(`${root}/jobs?perf=1&perf-interval=60000&perf-detail=1`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await waitBaseReady(page)
  await waitLoaded(page, 'base')
}
async function markActionStart(page) {
  const t = await page.evaluate(() => {
    const p = window.__d2xR7
    p.actionStart = performance.now()
    return p.actionStart
  })
  return t
}
async function performAction(page, id) {
  if (id === 'load-more') {
    const btn = page.locator('[data-jobs-load-more="1"]').first()
    await btn.click({ timeout: 8000 })
    await waitLoaded(page, 'more100')
    return { method: 'mouse_click_load_more' }
  }
  if (id === 'search') {
    const inp = page.locator('.search-inp')
    // 真实鼠标点击聚焦 + 真实 keyboard.type（ASCII，keydown/keypress/keyup 均有 interactionId）；
    // focus click 属于用户 search 交互的一部分，计入 action 窗口 / onINP。
    await inp.click({ timeout: 8000 })
    await page.keyboard.type(SEARCH_KEYWORD, { delay: 35 })
    await waitLoaded(page, 'search')
    return { method: 'mouse_click_focus_then_real_keyboard_type_ascii' }
  }
  if (id === 'rapid-repeated-input') {
    await page.locator('.search-inp').click({ timeout: 8000 })
    await page.keyboard.type(RAPID_FINAL, { delay: 15 })
    await page.keyboard.press('Backspace')
    await page.keyboard.press('k')
    await waitLoaded(page, 'search')
    return { method: 'keyboard_type_rapid_backspace_retype' }
  }
  if (id === 'status-filter') {
    const sel = page.locator('select[aria-label="按状态筛选"]')
    const before = await sel.inputValue()
    await sel.click({ timeout: 8000 })
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(80)
    let after = await sel.inputValue()
    let method = 'mouse_click_select_then_keyboard_arrow_down_enter'
    if (after === before) {
      // 某些 headless 下鼠标 click 打开 popup 但 Arrow/Enter 未落到 select：真实键盘选择（focus 后 ArrowDown）
      await sel.focus()
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await page.waitForTimeout(80)
      after = await sel.inputValue()
      method = 'keyboard_focus_select_arrow_down_enter'
    }
    await waitLoaded(page, 'status')
    return { method, valueBefore: before, valueAfter: after }
  }
  if (id === 'reset') {
    const btn = page.locator('.reset-btn').first()
    await btn.click({ timeout: 8000 })
    await waitLoaded(page, 'reset')
    return { method: 'mouse_click_reset_filters' }
  }
  throw new Error('unknown scenario ' + id)
}

/* ========================================================================== */
/* 样本分析                                                                   */
/* ========================================================================== */
function inWindow(t, start, end, pad = 8) { return typeof t === 'number' && t >= start - pad && t <= end + pad }
function buildSample({ scenario, sampleIndex, probe, rawPerf, actionStart, actionEnd, e2eWall, extra, pageErrors, consoleErrors }) {
  const issues = []
  const allEventsInWindow = (probe.events || []).filter((e) => e.startTime >= actionStart - 10 && e.startTime <= actionEnd + 160)
  // 保留交互相关 entries（interactionId>0 或真实输入/键盘/点击/change 事件）；pointerover/enter 等 hover 噪声只计数。
  const events = allEventsInWindow.filter((e) => e.interactionId > 0 || ['keydown', 'keypress', 'keyup', 'input', 'beforeinput', 'change', 'click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup'].includes(e.name))
  const interactionEvents = events.filter((e) => e.interactionId > 0)
  const medNum = (arr) => {
    const v = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
    return v.length ? round(v[Math.floor(v.length / 2)]) : null
  }
  const procVals = interactionEvents.map((e) => (e.processingStart != null && e.processingEnd != null ? e.processingEnd - e.processingStart : null))
  const presVals = interactionEvents.map((e) => (e.processingEnd != null ? e.startTime + e.duration - e.processingEnd : null))
  const inputDelayVals = interactionEvents.map((e) => (e.processingStart != null ? e.processingStart - e.startTime : null))
  const byInteraction = new Map()
  for (const e of interactionEvents) {
    const cur = byInteraction.get(e.interactionId) || { interactionId: e.interactionId, maxDuration: 0, events: 0, names: [] }
    cur.maxDuration = Math.max(cur.maxDuration, e.duration); cur.events += 1
    if (!cur.names.includes(e.name)) cur.names.push(e.name)
    byInteraction.set(e.interactionId, cur)
  }
  const interactions = [...byInteraction.values()].sort((a, b) => b.maxDuration - a.maxDuration)
  const inpProxy = interactions.length ? round(Math.max(...interactions.map((x) => x.maxDuration))) : null
  const fetches = (probe.fetches || []).filter((f) => /\/api\/jobs\/groups/.test(f.url) && f.start >= actionStart - 5)
  const apiRequests = fetches.map((f) => ({
    url: f.url.replace(/^https?:\/\/[^/]+/, ''),
    status: f.status ?? null,
    start_ms: round(f.start), headers_end_ms: round(f.headersEnd ?? null),
    headers_ms: f.headersEnd != null ? round(f.headersEnd - f.start) : null,
    text_start_ms: f.textStart != null ? round(f.textStart) : null,
    text_end_ms: f.textEnd != null ? round(f.textEnd) : null,
    body_read_ms: f.textStart != null && f.textEnd != null ? round(f.textEnd - f.textStart) : null,
    json_parse_ms: f.jsonStart != null && f.jsonEnd != null ? round(f.jsonEnd - f.jsonStart) : null,
    bytes: f.bytes ?? null,
    api_wait_ms: (() => { const end = f.jsonEnd ?? f.textEnd; return end != null ? round(end - f.start) : null })(),
  }))
  const apiWait = apiRequests.length ? round(Math.max(...apiRequests.map((r) => r.api_wait_ms ?? 0))) : null
  const apiTotalWait = apiRequests.length ? round(Math.max(...apiRequests.map((r) => (r.text_end_ms ?? r.start_ms))) - Math.min(...apiRequests.map((r) => r.start_ms))) : null
  const inputs = (probe.inputs || []).filter((e) => e.t >= actionStart - 10 && e.t <= actionEnd + 20)
  const lastInputT = inputs.length ? Math.max(...inputs.map((x) => x.t)) : null
  const firstApi = apiRequests.length ? Math.min(...fetches.map((f) => f.start)) : null
  let debounceMs = null
  if (lastInputT != null && firstApi != null && (scenario === 'search' || scenario === 'rapid-repeated-input')) {
    // 用最后一次 input 之后的首个 API start；若 jank 导致一次输入期间 debounce 提前触发多次请求，
    // 也能准确给出最终生效请求的 debounce wait（不会出现负值）。
    const afterLast = fetches.map((f) => f.start).filter((t) => t >= lastInputT)
    if (afterLast.length) debounceMs = round(Math.min(...afterLast) - lastInputT)
  }
  const mutations = probe.mutations || []
  const parseEnds = fetches.map((f) => f.jsonEnd ?? f.textEnd).filter((x) => typeof x === 'number')
  const parseEnd = parseEnds.length ? Math.max(...parseEnds) : null
  const mutsAfter = parseEnd != null ? mutations.filter((m) => m.t >= parseEnd - 5 && m.t <= actionEnd + 200) : []
  const firstMutation = mutsAfter.length ? Math.min(...mutsAfter.map((m) => m.t)) : null
  const lastMutation = mutsAfter.length ? Math.max(...mutsAfter.map((m) => m.t)) : null
  const longtasks = (probe.longtasks || []).filter((t) => t.startTime + t.duration >= actionStart - 25 && t.startTime <= actionEnd + 120)
  const loaf = (probe.loaf || []).filter((t) => t.startTime + t.duration >= actionStart - 25 && t.startTime <= actionEnd + 120)
  const ltMax = longtasks.length ? round(Math.max(...longtasks.map((t) => t.duration))) : 0
  const ltTotal = round(longtasks.reduce((a, t) => a + t.duration, 0))
  const perfInp = rawPerf && rawPerf.inp ? rawPerf.inp : null
  const vitalsOninp = perfInp && perfInp.available && typeof perfInp.value === 'number' ? round(perfInp.value) : null
  const statusChanged = extra && (extra.valueBefore !== undefined) ? extra.valueBefore !== extra.valueAfter : null
  // 有效性：有真实交互 EventTiming interactionId；scenario 必要条件；无 page/browser error
  if (!interactionEvents.length) issues.push('no_event_timing_interaction_entries_in_action_window')
  if (pageErrors && pageErrors.length) issues.push('pageerror')
  if (scenario === 'load-more' && apiRequests.length < 1) issues.push('load_more_no_api_request')
  if (scenario === 'search' && apiRequests.length < 1) issues.push('search_no_api_request')
  if (scenario === 'rapid-repeated-input' && apiRequests.length < 1) issues.push('rapid_no_api_request')
  if (scenario === 'status-filter' && !statusChanged) issues.push('status_value_not_changed')
  if (scenario === 'status-filter' && apiRequests.length < 1) issues.push('status_no_api_request')
  if (scenario === 'reset' && apiRequests.length < 1) issues.push('reset_no_api_request')
  const valid = issues.length === 0
  const sample = {
    scenario, sample_index: sampleIndex, measured: true,
    valid, issues,
    interaction_method: extra && extra.method ? extra.method : null,
    action_start_page_ms: round(actionStart), action_end_page_ms: round(actionEnd),
    e2e_wall_ms: round(e2eWall),
    e2e_data_wall_ms: extra && typeof extra.e2eDataWallMs === 'number' ? round(extra.e2eDataWallMs) : null,
    render_tier: extra && extra.renderTier ? extra.renderTier : null,
    html_classes: extra && extra.htmlClasses != null ? extra.htmlClasses : null,
    inp_proxy_ms: inpProxy,
    event_processing_median_ms: medNum(procVals),
    event_presentation_median_ms: medNum(presVals),
    event_input_delay_median_ms: medNum(inputDelayVals),
    event_interaction_entries: interactionEvents.length,
    interaction_durations: interactions.map((x) => ({ interactionId: x.interactionId, max_duration_ms: round(x.maxDuration), events: x.events, names: x.names })),
    event_timing_entries: events.map((e) => ({ name: e.name, startTime: round(e.startTime), duration: round(e.duration), interactionId: e.interactionId, inputDelay: e.processingStart != null ? round(e.processingStart - e.startTime) : null, processing: e.processingStart != null && e.processingEnd != null ? round(e.processingEnd - e.processingStart) : null, presentation: e.processingEnd != null ? round(e.startTime + e.duration - e.processingEnd) : null })),
    event_timing_all_entries_in_window: allEventsInWindow.length,
    event_timing_hover_noise_entries: allEventsInWindow.length - events.length,
    web_vitals_oninp_ms: vitalsOninp,
    web_vitals_inp: perfInp ? { supported: perfInp.supported, available: perfInp.available, status: perfInp.status, value: perfInp.value, rating: perfInp.rating, inputDelay: perfInp.inputDelay, processingDuration: perfInp.processingDuration, presentationDelay: perfInp.presentationDelay, interactionType: perfInp.interactionType, metricId: perfInp.metricId, entries: perfInp.entries, reportCount: perfInp.reportCount, history: (perfInp.history || []).slice(-8) } : null,
    debounce_ms: debounceMs,
    debounce_configured_ms: (scenario === 'search' || scenario === 'rapid-repeated-input') ? 240 : null,
    api_wait_ms: apiWait,
    api_wait_total_span_ms: apiTotalWait,
    api_requests: apiRequests,
    accumulator_append_ms: extra && typeof extra.accumulatorAppendMs === 'number' ? extra.accumulatorAppendMs : null,
    accumulator_last_append: extra && extra.lastAppend ? extra.lastAppend : null,
    post_parse_to_first_mutation_ms: parseEnd != null && firstMutation != null ? round(firstMutation - parseEnd) : null,
    mutation_window_ms: firstMutation != null && lastMutation != null ? round(lastMutation - firstMutation) : null,
    last_mutation_to_action_end_ms: lastMutation != null ? round(actionEnd - lastMutation) : null,
    mutations_after_parse: mutsAfter.length,
    longtask_max_ms: ltMax,
    longtask_count: longtasks.length,
    longtask_total_ms: ltTotal,
    longtask_samples: longtasks.map((t) => ({ start_ms: round(t.startTime), duration_ms: round(t.duration), name: t.name })),
    loaf_count: loaf.length,
    loaf_max_ms: loaf.length ? round(Math.max(...loaf.map((x) => x.duration))) : 0,
    loaf_samples: loaf.map((x) => ({ start_ms: round(x.startTime), duration_ms: round(x.duration), blocking_ms: x.blockingDuration != null ? round(x.blockingDuration) : null, scripts_top: x.scripts.slice(0, 3).map((s) => ({ name: s.name, invoker: s.invoker, duration_ms: round(s.duration), sourceURL: s.sourceURL })) })),
    interaction_coverage: {
      event_entries_in_window: events.length,
      entries_with_interaction_id: interactionEvents.length,
      unique_interaction_ids: interactions.length,
      first_input_event_ms: lastInputT != null ? round(lastInputT) : null,
      input_events_in_window: inputs.length,
      change_events_in_window: (probe.changes || []).filter((e) => e.t >= actionStart - 10 && e.t <= actionEnd + 20).length,
      keydown_keyup_in_window: (probe.keys || []).filter((e) => e.t >= actionStart - 10 && e.t <= actionEnd + 20).length,
      click_in_window: (probe.clicks || []).filter((e) => e.t >= actionStart - 10 && e.t <= actionEnd + 20).length,
      pointer_in_window: (probe.pointers || []).filter((e) => e.t >= actionStart - 10 && e.t <= actionEnd + 20).length,
      status_value_before: extra && extra.valueBefore !== undefined ? extra.valueBefore : null,
      status_value_after: extra && extra.valueAfter !== undefined ? extra.valueAfter : null,
      page_errors: pageErrors || [], console_errors: (consoleErrors || []).slice(0, 5),
    },
    workload: extra && extra.workload ? extra.workload : null,
  }
  return sample
}

/* ========================================================================== */
/* Trace 抽样（仅代表样本，不参与 n=20 统计）                                   */
/* ========================================================================== */
function analyzeTraceWindow(rawEvents, startMark = 'r6:action:start', endMark = 'r6:action:end') {
  if (!Array.isArray(rawEvents) || !rawEvents.length) return { error: 'empty trace' }
  const ms = rawEvents.filter((e) => e.name === startMark || e.name === endMark).map((e) => ({ name: e.name, ts: e.ts, ph: e.ph }))
  const starts = ms.filter((m) => m.name === startMark).map((m) => m.ts)
  const ends = ms.filter((m) => m.name === endMark).map((m) => m.ts)
  const threadName = new Map()
  for (const e of rawEvents) if (e.ph === 'M' && e.name === 'thread_name' && e.args) threadName.set(`${e.pid}:${e.tid}`, e.args.name)
  let mainKey = null
  for (const e of rawEvents) { const k = `${e.pid}:${e.tid}`; if (threadName.get(k) === 'CrRendererMain' && typeof e.ts === 'number' && e.dur) { mainKey = k; break } }
  if (!mainKey) return { error: 'no_renderer_main_thread', marks_found: ms.length }
  const [pid, tid] = mainKey.split(':').map(Number)
  if (!starts.length || !ends.length) return { error: 'action_marks_not_found_in_trace', marks_found: ms.map((x) => ({ name: x.name, ph: x.ph, ts: x.ts })).slice(0, 6), thread_main_events: rawEvents.filter((e) => e.pid === pid && e.tid === tid).length }
  const sTs = Math.min(...starts); const eTs = Math.max(...ends)
  const evs = rawEvents.filter((e) => e.pid === pid && e.tid === tid && typeof e.ts === 'number' && e.ts >= sTs && e.ts <= eTs)
  const sumByName = new Map(); let script = 0; let style = 0; let layout = 0; let paint = 0; let gc = 0; let other = 0
  const fnMap = new Map()
  for (const e of evs) {
    const d = Number(e.dur || 0) / 1000
    if (d <= 0) continue
    const name = String(e.name || '')
    const set = (k, v) => sumByName.set(k, (sumByName.get(k) || 0) + v)
    if (/^(FunctionCall|EvaluateScript|CompileScript|CompileModule|v8\.compile|EvaluateModule|RunMicrotasks|TimerFire|FireAnimationFrame|EventDispatch)$/.test(name)) { script += d; set(name, d) }
    else if (/^(UpdateLayoutTree|RecalculateStyles|RecalcStyle|StyleRecalc|InvalidateLayout|ScheduleStyleRecalculation)$/.test(name)) style += d
    else if (/^(Layout|UpdateLayout|Resize|HitTest)$/.test(name)) layout += d
    else if (/^(Paint|PrePaint|PaintImage|Layerize|CompositeLayers|RasterTask)$/.test(name)) paint += d
    else if (/GC|Scavenge|MajorGC|MinorGC|V8\.GC/.test(name)) gc += d
    else other += d
    if (name === 'FunctionCall' && e.args && e.args.data) {
      const fn = String(e.args.data.functionName || '(anonymous)'); const url = String(e.args.data.url || '').split('/').pop().split('?')[0]
      const k = fn + '|' + url; const cur = fnMap.get(k) || { function: fn, url, inclusive_ms: 0, count: 0 }; cur.inclusive_ms += d; cur.count += 1; fnMap.set(k, cur)
    }
  }
  const topFns = [...fnMap.values()].sort((a, b) => b.inclusive_ms - a.inclusive_ms).slice(0, 15).map((x) => ({ ...x, inclusive_ms: round(x.inclusive_ms) }))
  return {
    window_ms: round((eTs - sTs) / 1000),
    main_thread_events: evs.length,
    inclusive_ms: { script: round(script), style: round(style), layout: round(layout), paint: round(paint), gc: round(gc), other: round(other), total: round(script + style + layout + paint + gc + other) },
    top_events_by_inclusive_ms: [...sumByName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, ms]) => ({ name, inclusive_ms: round(ms) })),
    top_functions: topFns,
    trace_marks: ms.map((x) => ({ name: x.name, ts: x.ts, ph: x.ph })),
    method: 'main renderer thread events within r6:action:start→r6:action:end performance marks; inclusive durations (nested events counted in each category; use top comparison not additive)',
  }
}
async function runTraceSample(browser, scenario, base, dataset, shellState, seedJobs) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'light' })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 240)))
  await page.addInitScript(PROBE_INIT)
  await installShellMocks(page, shellState)
  await attachJobsMocks(page, dataset, { requests: [], statuses: {} })
  try {
    await setupScenario(page, scenario.id)
    const trace = await startTrace(page)
    await page.evaluate(() => { performance.mark('r6:action:start') })
    const actionStart = await markActionStart(page)
    const t0 = nowMs()
    const extra = await performAction(page, scenario.id)
    await page.waitForTimeout(160)
    const actionEnd = await page.evaluate(() => performance.now())
    const e2eWall = nowMs() - t0
    await page.evaluate(() => { performance.mark('r6:action:end') })
    const raw = await stopTrace(trace)
    const saved = saveTrace(TRACE_DIR, PHASE, scenario.id + '-trace', 1, raw)
    const analysis = analyzeTraceWindow(raw)
    const probe = await page.evaluate(() => ({ events: window.__d2xR7.events, longtasks: window.__d2xR7.longtasks, loaf: window.__d2xR7.loaf, fetches: window.__d2xR7.fetches, jsonParses: window.__d2xR7.jsonParses, mutations: window.__d2xR7.mutations, inputs: window.__d2xR7.inputs, changes: window.__d2xR7.changes, keys: window.__d2xR7.keys, clicks: window.__d2xR7.clicks, pointers: window.__d2xR7.pointers, errors: window.__d2xR7.errors }))
    const snap = await getSnap(page)
    return { scenario: scenario.id, trace_file: saved.rel, trace_gz_bytes: saved.gz_bytes, trace_events: saved.events, e2e_wall_ms: round(e2eWall), inp_proxy_ms: (() => { const evs = probe.events.filter((e) => e.interactionId > 0 && e.startTime >= actionStart - 10 && e.startTime <= actionEnd + 160); return evs.length ? round(Math.max(...evs.map((e) => e.duration))) : null })(), longtask_max_ms: (() => { const lts = probe.longtasks.filter((t) => t.startTime + t.duration >= actionStart - 25 && t.startTime <= actionEnd + 120); return lts.length ? round(Math.max(...lts.map((t) => t.duration))) : 0 })(), page_errors: pageErrors, analysis, snapshot_loaded: snap ? { loadedEntries: snap.loadedEntries, renderedEntries: snap.renderedEntries } : null }
  } finally { await context.close() }
}

/* ========================================================================== */
/* Main                                                                      */
/* ========================================================================== */
const server = PHASE === 'baseline' ? await startStaticProxy(DIST_DIR, null) : null
const BASE = server ? server.url : QA_BASE
args.__baseUrl = BASE
const served = server
  ? { ...readDistIdentity(DIST_DIR), base: BASE, mode: 'static_stub_baseline', index_name: path.basename(readDistIdentity(DIST_DIR).index_js?.path || ''), index_sha256: readDistIdentity(DIST_DIR).index_js?.sha256 || null }
  : await identifyServed(BASE)
if (server) served.index_name = served.index_js ? path.basename(served.index_js.path) : null
const sourceStart = collectSourceState({ exclude: [OUT, TRACE_DIR] })
const env = collectEnvironment(loadPlaywright())
const seedJobs = await fetchSeedJobs()
const dataset = makeJobsDataset(DATASET_N, seedJobs)
const shellState = { shellRequests: [], unhandled: [] }
const loadStart = readProcLoad()
const startedAt = new Date().toISOString()
let browser = null
const allInteractions = []
const allTraceRuns = []
const errors = []
let exitCode = 0
try {
  browser = await loadPlaywright().pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1'] })
  for (const scenario of SCENARIOS) {
    const samples = []
    const tScen = Date.now()
    let attempts = 0
    let validCount = 0
    console.log(`[r7] ${PHASE} ${scenario.id}: warmup=${WARMUP} n_valid_target=${N} max_attempts=${N + MAX_EXTRA}`)
    for (let i = -WARMUP; ; i += 1) {
      const measured = i >= 0
      const sampleIndex = measured ? attempts + 1 : i
      const loadBefore = readProcLoad()
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'light' })
      const page = await context.newPage()
      const pageErrors = []; const consoleErrors = []
      page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 240)))
      page.on('console', (m) => { if (m.type() === 'error' && consoleErrors.length < 8) consoleErrors.push(String(m.text()).slice(0, 200)) })
      try {
        await page.addInitScript(PROBE_INIT)
        await installShellMocks(page, shellState)
        const mockState = { requests: [], statuses: {} }
        await attachJobsMocks(page, dataset, mockState)
        await setupScenario(page, scenario.id)
        const actionStart = await markActionStart(page)
        const t0 = nowMs()
        const extra = await performAction(page, scenario.id)
        const e2eDataWall = nowMs() - t0
        // Round7：等 EventTiming entries 交付稳定（最多 EVENT_SETTLE_MS）；旧 900ms 在 presentation>1s 时会过早读走。
        // 只等待浏览器真实 entry 交付，不修改 duration；actionEnd 在 entries 稳定后记录。
        await waitEventQuiescence(page)
        await page.waitForTimeout(80)
        const actionEnd = await page.evaluate(() => performance.now())
        const e2eWall = nowMs() - t0
        const snap = await getSnap(page)
        const raw = await page.evaluate(() => {
          const p = window.__d2xR7
          let perf = null
          try {
            const s = window.__d2xPerf && typeof window.__d2xPerf.snapshot === 'function' ? window.__d2xPerf.snapshot() : null
            if (s) perf = { inp: s.inp || null, longTasks: s.longTasks ? { count: s.longTasks.count, maxMs: s.longTasks.maxMs, totalMs: s.longTasks.totalMs, samples: (s.longTasks.samples || []).slice(-8) } : null, loaf: s.loaf ? { count: s.loaf.count, maxMs: s.loaf.maxMs } : null, route: s.route, enabled: s.enabled }
          } catch (e) { perf = { error: String(e) } }
          return { probe: { events: p.events, longtasks: p.longtasks, loaf: p.loaf, fetches: p.fetches, jsonParses: p.jsonParses, mutations: p.mutations, inputs: p.inputs, changes: p.changes, keys: p.keys, clicks: p.clicks, pointers: p.pointers, errors: p.errors }, perf, renderTier: window.__D2X_RENDER_TIER__ || null, htmlClasses: document.documentElement.className || '' }
        })
        if (extra) { extra.e2eDataWallMs = e2eDataWall; extra.renderTier = raw.renderTier; extra.htmlClasses = raw.htmlClasses }
        const lastAppend = snap && snap.accumulator ? snap.accumulator.lastAppend : null
        if (extra && measured) extra.accumulatorAppendMs = lastAppend ? lastAppend.durationMs : null
        if (extra) extra.lastAppend = lastAppend ? { seq: lastAppend.seq, itemsProcessed: lastAppend.itemsProcessed, addedRows: lastAppend.addedRows, existingScanned: lastAppend.existingScanned, mapWrites: lastAppend.mapWrites, durationMs: lastAppend.durationMs } : null
        if (extra) extra.workload = { loadedEntries: snap ? snap.loadedEntries : null, loadedRows: snap ? snap.loadedRows : null, renderedEntries: snap ? snap.renderedEntries : null, totalRows: snap ? snap.rowKeys?.length : null, apiRequests: mockState.requests.filter((r) => r.endpoint === 'jobs-groups').length, snapshotMatchedTasks: snap ? snap.matchedTasks : null, pageUrl: page.url().replace(BASE, '') }
        const sample = buildSample({ scenario: scenario.id, sampleIndex, probe: raw.probe, rawPerf: raw.perf, actionStart, actionEnd, e2eWall, extra, pageErrors, consoleErrors })
        sample.workload = sample.workload || {}
        const loadAfter = readProcLoad()
        sample.system_cpu_usage_percent = cpuPctBetween(loadBefore, loadAfter)
        sample.system_freemem_mb = loadAfter.freemem_mb
        sample.mock_requests = mockState.requests.map((r) => ({ endpoint: r.endpoint, status: r.status, query: r.query, returned_items: r.returned_items, returned_entries: r.returned_entries }))
        sample.load_state = { label: LABEL, cpu_pct: sample.system_cpu_usage_percent, freemem_mb: loadAfter.freemem_mb, loadavg: loadAfter.loadavg }
        if (measured) {
          samples.push(sample)
          attempts += 1
          if (sample.valid) validCount += 1
          console.log(`  ${scenario.id} #${sampleIndex}: valid=${sample.valid} INP=${sample.inp_proxy_ms} onINP=${sample.web_vitals_oninp_ms} e2e=${sample.e2e_wall_ms} deb=${sample.debounce_ms} api=${sample.api_wait_ms} LT=${sample.longtask_max_ms} ids=${sample.interaction_coverage.unique_interaction_ids}${sample.issues.length ? ' issues=' + sample.issues.join(',') : ''} [valid=${validCount}/${attempts}]`)
        } else {
          samples.push({ ...sample, sample_index: sampleIndex, measured: false, warmup: true })
        }
      } catch (e) {
        const errMsg = String(e && e.message ? e.message : e).slice(0, 500)
        const sample = { scenario: scenario.id, sample_index: sampleIndex, measured, warmup: !measured, valid: false, issues: ['harness_error:' + errMsg], e2e_wall_ms: null, inp_proxy_ms: null, web_vitals_oninp_ms: null, debounce_ms: null, api_wait_ms: null, longtask_max_ms: null, interaction_coverage: { page_errors: pageErrors, console_errors: consoleErrors.slice(0, 5) }, error: errMsg, page_errors: pageErrors, console_errors: consoleErrors.slice(0, 8) }
        samples.push(sample)
        if (measured) { attempts += 1; errors.push(`${scenario.id}#${sampleIndex}: ${errMsg}`); console.log(`  ${scenario.id} #${sampleIndex}: ERROR ${errMsg} [valid=${validCount}/${attempts}]`) }
      } finally { await context.close().catch(() => {}) }
      if (validCount >= N || attempts >= N + MAX_EXTRA) break
      if (measured) await sleep(30)
    }
    const measuredSamples = samples.filter((s) => s.measured !== false)
    const valid = measuredSamples.filter((s) => s.valid)
    const inp = stats(valid.map((s) => s.inp_proxy_ms).filter((x) => typeof x === 'number'))
    const oninp = stats(valid.map((s) => s.web_vitals_oninp_ms).filter((x) => typeof x === 'number'))
    const e2e = stats(valid.map((s) => s.e2e_wall_ms))
    const deb = stats(valid.map((s) => s.debounce_ms).filter((x) => typeof x === 'number'))
    const api = stats(valid.map((s) => s.api_wait_ms).filter((x) => typeof x === 'number'))
    const lt = stats(valid.map((s) => s.longtask_max_ms).filter((x) => typeof x === 'number'))
    const interactionIdEntries = valid.reduce((a, s) => a + (s.interaction_coverage?.entries_with_interaction_id || 0), 0)
    const samplesWithId = valid.filter((s) => (s.interaction_coverage?.unique_interaction_ids || 0) > 0).length
    const coverage = {
      n_requested: measuredSamples.length, n_valid: valid.length, n_invalid: measuredSamples.length - valid.length,
      n_target_valid: N, max_attempts: N + MAX_EXTRA,
      samples_with_interaction_id: samplesWithId,
      interaction_id_coverage: valid.length ? samplesWithId / valid.length : 0,
      interaction_id_entries_total: interactionIdEntries,
      event_timing_entries_total: valid.reduce((a, s) => a + (s.interaction_coverage?.event_entries_in_window || 0), 0),
      web_vitals_oninp_available_samples: valid.filter((s) => typeof s.web_vitals_oninp_ms === 'number').length,
      status_interaction_valid: scenario.id === 'status-filter' ? (valid.length >= N && samplesWithId === valid.length) : null,
      status_methods: scenario.id === 'status-filter' ? [...new Set(valid.map((s) => s.interaction_method))] : null,
      status_value_changes: scenario.id === 'status-filter' ? valid.map((s) => `${s.interaction_coverage?.status_value_before}→${s.interaction_coverage?.status_value_after}`) : null,
    }
    const checks = {
      n_valid_ge_threshold: valid.length >= N,
      n_requested_ge_threshold: measuredSamples.length >= N,
      interaction_id_present_all_valid: valid.length > 0 && samplesWithId === valid.length,
      median_le_200: inp.n > 0 && inp.median != null && inp.median <= THRESHOLDS.median_ms,
      p95_le_500: inp.n > 0 && inp.p95 != null && inp.p95 <= THRESHOLDS.p95_ms,
      longtask_max_le_200: lt.n > 0 && lt.max != null && lt.max <= THRESHOLDS.longtask_max_ms,
      // web-vitals onINP 是页面生命周期值（与 per-interaction proxy 分开报告）：有值时同样按 200/500 判定；
      // 若浏览器对全部极快交互都未产出 onINP（no-interaction），标 null/not_applicable，不伪造 0，也不替代 proxy。
      web_vitals_oninp_median_le_200: oninp.n > 0 ? (oninp.median != null && oninp.median <= THRESHOLDS.median_ms) : null,
      web_vitals_oninp_p95_le_500: oninp.n > 0 ? (oninp.p95 != null && oninp.p95 <= THRESHOLDS.p95_ms) : null,
      status_valid_interaction_id: scenario.id !== 'status-filter' ? null : (valid.length >= N && samplesWithId === valid.length && valid.every((s) => s.interaction_coverage?.status_value_before !== s.interaction_coverage?.status_value_after)),
    }
    const hardChecks = Object.entries(checks).filter(([, v]) => v !== null)
    const reasons = hardChecks.filter(([, v]) => v === false).map(([k]) => k)
    let verdict = 'NOT_MET'
    if (!valid.length || samplesWithId === 0) verdict = 'NOT_MEASURED'
    else if (reasons.length === 0) verdict = 'PASS'
    const summary = {
      inp_proxy_ms: inp, web_vitals_oninp_ms: oninp, e2e_wall_ms: e2e, e2e_data_wall_ms: stats(valid.map((s) => s.e2e_data_wall_ms).filter((x) => typeof x === 'number')), debounce_ms: deb, api_wait_ms: api, longtask_max_ms: lt,
      event_processing_median_ms: stats(valid.map((s) => s.event_processing_median_ms).filter((x) => typeof x === 'number')),
      event_presentation_median_ms: stats(valid.map((s) => s.event_presentation_median_ms).filter((x) => typeof x === 'number')),
      event_input_delay_median_ms: stats(valid.map((s) => s.event_input_delay_median_ms).filter((x) => typeof x === 'number')),
      api_headers_ms: stats(valid.flatMap((s) => (s.api_requests || []).map((r) => r.headers_ms)).filter((x) => typeof x === 'number')),
      api_body_read_ms: stats(valid.flatMap((s) => (s.api_requests || []).map((r) => r.body_read_ms)).filter((x) => typeof x === 'number')),
      api_json_parse_ms: stats(valid.flatMap((s) => (s.api_requests || []).map((r) => r.json_parse_ms)).filter((x) => typeof x === 'number')),
      longtask_count: stats(valid.map((s) => s.longtask_count)),
      accumulator_append_ms: stats(valid.map((s) => s.accumulator_append_ms).filter((x) => typeof x === 'number')),
      post_parse_to_first_mutation_ms: stats(valid.map((s) => s.post_parse_to_first_mutation_ms).filter((x) => typeof x === 'number')),
      mutation_window_ms: stats(valid.map((s) => s.mutation_window_ms).filter((x) => typeof x === 'number')),
      system_cpu_usage_percent: stats(valid.map((s) => s.system_cpu_usage_percent).filter((x) => typeof x === 'number')),
      render_tier_counts: (() => { const m = {}; for (const s of valid) { const k = s.render_tier ? `${s.render_tier.software ? 'software' : 'hardware'}:${(s.render_tier.classes || []).join('+') || 'none'}:${s.render_tier.fallbackApplied ? 'fallback' : 'default'}` : 'unknown'; m[k] = (m[k] || 0) + 1 } return m })(),
      html_class_counts: (() => { const m = {}; for (const s of valid) { const k = s.html_classes || ''; m[k] = (m[k] || 0) + 1 } return m })(),
    }
    const interaction = { id: scenario.id, interaction: scenario.id, title: scenario.title, n_requested: measuredSamples.length, n_target_valid: N, n_valid: valid.length, n_invalid: measuredSamples.length - valid.length, warmup: WARMUP, samples, summary, coverage, checks, verdict, status: verdict, reasons, duration_ms: Date.now() - tScen, completion: { target_valid_met: valid.length >= N, attempts_used: measuredSamples.length, max_attempts: N + MAX_EXTRA, top_up_rule: 'stop when valid>=N or attempts>=N+max_extra; all invalid attempts retained in samples; no post-hoc removal' }, method: { debounce_ms: (scenario.id === 'search' || scenario.id === 'rapid-repeated-input') ? 240 : null, interaction: scenario.id === 'status-filter' ? 'real mouse click select + keyboard ArrowDown/Enter; fallback keyboard focus+ArrowDown/Enter if popup not committed' : scenario.id === 'reset' ? 'real mouse click .reset-btn after URL-seeded filtered state' : scenario.id === 'search' ? 'real mouse click focus search input + real keyboard.type("Mock", delay 35; ASCII keydown/keypress/keyup)' : scenario.id === 'rapid-repeated-input' ? 'real mouse click focus + keyboard.type("Mock", delay 15) + Backspace + k; single debounced request expected' : 'real mouse click load-more button' } }
    allInteractions.push(interaction)
    console.log(`[r7] ${scenario.id}: verdict=${verdict} n_valid=${valid.length}/${N} attempts=${measuredSamples.length} INP median=${inp.median} P95=${inp.p95} max=${inp.max} LTmax=${lt.max} onINP median=${oninp.median} reasons=${reasons.join(',')}`)
  }
  if (TRACE_SAMPLES > 0) {
    for (const scenario of SCENARIOS) {
      for (let t = 0; t < TRACE_SAMPLES; t += 1) {
        try {
          const tr = await runTraceSample(browser, scenario, BASE, dataset, shellState, seedJobs)
          allTraceRuns.push(tr)
    console.log(`[r7] trace ${scenario.id}#${t + 1}: ${tr.trace_file} (${tr.trace_gz_bytes}B) inp=${tr.inp_proxy_ms} e2e=${tr.e2e_wall_ms} analysis=${tr.analysis?.error || 'ok'}`)
        } catch (e) {
          allTraceRuns.push({ scenario: scenario.id, error: String(e && e.message ? e.message : e).slice(0, 400) })
        }
      }
    }
  }
} catch (e) {
  errors.push('fatal:' + String(e && e.stack ? e.stack : e).slice(0, 1600)); exitCode = 1
} finally {
  await browser?.close().catch(() => {})
  await server?.close().catch(() => {})
}
const loadEnd = readProcLoad()
const sourceEnd = collectSourceState({ exclude: [OUT, TRACE_DIR] })
const sourceFields = sourceReportFields(sourceStart, sourceEnd)
const warnings = []
if (LABEL !== 'quiet') warnings.push(`attempt label=${LABEL}（contended 样本保留；目标判定以 quiet 重跑为准）`)
if (shellState.unhandled.length) warnings.push(`unhandled mock shell API: ${JSON.stringify(shellState.unhandled.slice(0, 8))}`)
if (!sourceFields.source_stable) warnings.push('source changed during sampling')
if (errors.length) warnings.push(`sampling errors: ${errors.length}`)
const targets = {}
const allPass = allInteractions.length === SCENARIOS.length && allInteractions.every((x) => x.verdict === 'PASS')
const notMeasured = allInteractions.filter((x) => x.verdict === 'NOT_MEASURED').map((x) => x.id)
const notMet = allInteractions.filter((x) => x.verdict === 'NOT_MET').map((x) => x.id)
targets['JOBS-B-INP'] = {
  status: allPass ? 'PASS' : (notMeasured.length && !notMet.length ? 'NOT_MEASURED' : 'NOT_MET'),
  thresholds: THRESHOLDS,
  per_interaction: Object.fromEntries(allInteractions.map((x) => [x.id, { verdict: x.verdict, n: x.summary.inp_proxy_ms.n, median_ms: x.summary.inp_proxy_ms.median, p75_ms: x.summary.inp_proxy_ms.p75, p95_ms: x.summary.inp_proxy_ms.p95, max_ms: x.summary.inp_proxy_ms.max, longtask_max_ms: x.summary.longtask_max_ms.max, oninp_median_ms: x.summary.web_vitals_oninp_ms.median, oninp_p95_ms: x.summary.web_vitals_oninp_ms.p95, e2e_median_ms: x.summary.e2e_wall_ms.median, debounce_median_ms: x.summary.debounce_ms.median, api_wait_median_ms: x.summary.api_wait_ms.median, interaction_id_coverage: x.coverage.interaction_id_coverage, checks: x.checks, reasons: x.reasons }])),
  reasons: [...notMet.map((x) => `${x}:NOT_MET`), ...notMeasured.map((x) => `${x}:NOT_MEASURED`)],
  evidence: `n=${N}/interaction 独立 context；INP proxy=action 窗口 EventTiming interactionId>0 的最大 duration；阈值 median≤200/P95≤500/LongTask≤200。` + allInteractions.map((x) => `${x.id}:${x.verdict}(median=${x.summary.inp_proxy_ms.median},P95=${x.summary.inp_proxy_ms.p95},LT=${x.summary.longtask_max_ms.max},n=${x.n_valid})`).join('；'),
}
const total = allInteractions.length
const passed = allInteractions.filter((x) => x.verdict === 'PASS').length
const report = {
  schema: 'data2x.frontend-jobs-inp-round7/v1',
  phase: PHASE,
  label: LABEL,
  generated_at: new Date().toISOString(), started_at: startedAt,
  data_source: {
    kind: 'mock', flow: 'jobs-b-mock-flow-2000',
    mock: `page.route /api/jobs/groups + all shell APIs; makeJobsDataset(${DATASET_N}) (Round5/Round4 generator); 50/page cursor; baseline/after 同数据、同 harness、同 settle`,
    baseline_serving: PHASE === 'baseline' ? 'static stub r7-baseline-dist (no QA upstream; all API mocked in browser)' : null,
    after_serving: PHASE === 'after' ? 'QA 18877 (or --base) 最终 build；业务/壳层 API 仍由 page.route mock（同一 2000 mock-flow）' : null,
    not_real_qa: true, notes: 'MOCK 确定性数据，不是真实 QA/Doris/生产/RUM/真实 GPU；INP 为实验室 headless Chromium/Edge 测量',
  },
  environment: { ...env, platform: process.platform, arch: process.arch, node: process.version, cpus: os.cpus().length, totalmem_mb: round(os.totalmem() / 1048576, 1), edge: existsSync(EDGE) ? EDGE : 'playwright-default' },
  load: {
    before: loadStart, after: loadEnd,
    cpu_usage_percent_during_run: cpuPctBetween(loadStart, loadEnd),
    label: LABEL, note: LABEL === 'quiet' ? 'quiet attempt（系统 load 已记录；其它 agent 并行活动见 load）' : 'contended attempt：保留全部样本，目标判定以 quiet 重跑为准',
    system_cpu_usage_percent_per_interaction: Object.fromEntries(allInteractions.map((x) => [x.id, x.summary.system_cpu_usage_percent])),
  },
  method: {
    n_target_valid_per_interaction: N, n_requested_min: N, max_attempts_per_interaction: N + MAX_EXTRA, warmup_per_interaction: WARMUP, independent_context_per_sample: true,
    top_up_rule: '采样 attempts 直至 valid>=N 或 attempts>=N+max_extra；所有 invalid attempts 与 warmup 保留在 samples，不事后删除/挑选',
    event_settle_ms: EVENT_SETTLE_MS,
    dataset_jobs: DATASET_N, page_size: 50, debounce_ms: 240,
    settle: 'wait loaded/URL/loading=false via DOM hook + 110ms EventTiming settle + 160ms trace settle；EventTiming entries 最多等 900ms',
    action_dispatch: 'real Playwright pointer/keyboard locator: mouse click / pressSequentially / keyboard.type + Backspace; status = mouse click select + keyboard ArrowDown/Enter (fallback focus+ArrowDown/Enter if popup not committed)',
    inp_proxy_definition: 'max EventTiming duration among entries with interactionId>0 whose startTime ∈ [actionStart-10, actionEnd+160]（actionStart/End 为页面 performance.now mark；同一 interactionId 多事件取最大）',
    web_vitals_oninp_definition: 'window.__d2xPerf.snapshot().inp（web-vitals@6.2.3 onINP, reportAllChanges=true; 页面生命周期当前 INP；与 per-sample proxy 分开报告）',
    e2e_wall_ms_definition: 'Node performance.now(): 动作调度前 → performAction wait settle → waitEventQuiescence(EventTiming entries 稳定) + 80ms；包含 Playwright 传输、debounce/API/Vue/paint 与 entry 交付等待；不是 INP 本身。e2e_data_wall_ms 另记 action settle 后（未含 quiescence）',
    debounce_ms_definition: '观测到的 last input event (capture) → 第一个 /api/jobs/groups fetch start；仅 search / rapid repeated input；configured=240ms（未改）',
    api_wait_ms_definition: 'fetch start → response text + JSON.parse end（headers/body/JSON 分段见 api_requests）',
    longtask_max_ms_definition: 'window.__d2xR7 longtask entries overlapping [actionStart-25, actionEnd+120] 的 max duration；页面加载阶段 longtask 不计入该目标（另有 __d2xPerf page snapshot 记录）',
    interaction_id_coverage_definition: 'valid sample 中至少 1 条 action 窗口内 interactionId>0 EventTiming entry；action 窗口内全部 entries 保留在 event_timing_entries',
    thresholds: THRESHOLDS,
    verdict_rule: '每 interaction 独立：n_valid≥N 且全部 valid 有 interactionId，且 INP proxy median≤200、P95≤500、LongTask max≤200 → PASS；无有效 interactionId → NOT_MEASURED；否则 NOT_MET。targets.JOBS-B-INP PASS 仅当五个 interaction 全 PASS。',
    traces: '代表样本（trace-samples 每 interaction）用 CDP Tracing；仅用于分段归因，不计入 n=20；主样本不启用 CDP trace',
    render_tier: 'after（含 rendererTier 修复的 build）在 SwiftShader 下自动 flat+lite；每样本记录 window.__D2X_RENDER_TIER__ 与 html.className；baseline 旧 dist 无该字段',
  },
  served_frontend: served,
  code_head: sourceFields.git_head, git_branch: sourceFields.git_branch, worktree_clean: sourceFields.worktree_clean, source_state: sourceFields.source_state, source_stable: sourceFields.source_stable, ...sourceFields,
  interactions: allInteractions,
  traces: { dir: relPath(TRACE_DIR), samples: allTraceRuns, note: 'CDP trace 代表样本不混入 n=20 统计；analyze worker main-thread inclusive 归因' },
  targets,
  verdict: { status: allPass ? 'PASS' : (notMeasured.length && !notMet.length ? 'NOT_MEASURED' : 'NOT_MET'), interactions_total: total, interactions_passed: passed, not_met: notMet, not_measured: notMeasured, all_pass: allPass },
  n_interactions: total, n_interactions_passed: passed, errors, warnings,
  shell_state: { requests: shellState.shellRequests.length, unhandled: shellState.unhandled },
  command: commandInfo(process.argv),
  exit_code: exitCode,
  status: exitCode === 0 && errors.length === 0 ? 'measured' : 'failed',
}
mkdirSync(path.dirname(OUT), { recursive: true })
mkdirSync(TRACE_DIR, { recursive: true })
writeFileSync(OUT, JSON.stringify(report, null, 2))
console.log(`[r7] ${PHASE} done: ${passed}/${total} interactions PASS; target JOBS-B-INP=${targets['JOBS-B-INP'].status}; exit=${exitCode}; JSON=${OUT}`)
if (errors.length) console.log('errors:', errors.slice(0, 5))
process.exitCode = exitCode
