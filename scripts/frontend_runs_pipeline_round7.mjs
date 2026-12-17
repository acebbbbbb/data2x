#!/usr/bin/env node
/**
 * Round6 RUNS-PIPELINE-01 owner 诊断/scale harness。
 * 真实 mock-cursor 多批（Playwright 真实 pointer click `.hmore button.btn-more` 加载更多），读取
 * `window.__D2X_RUNS_SESSION__.snapshot()` + `window.__D2X_RUNS_VIRTUAL__.snapshot()` 的 session/applyEntries/model 诊断，
 * 验证 1k/5k/10k/25k × 每批 50/100 的整条数据链路（分组 accumulator/entries/keys 不重建、existing*=0、copied=0、prefix=0）。
 *
 * 用法：
 *   node scripts/frontend_runs_pipeline_round6.mjs --phase=after --base=http://127.0.0.1:18885 \
 *     --combos=1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:50,25000:100 \
 *     --out=docs/audit/frontend-runs-pipeline-round7-after.json
 *   baseline（旧 dist 无 session 诊断 → diagnostics_supported:false；仅记录旧 updateStats/wall）：
 *     --phase=baseline --base=http://127.0.0.1:18886 --combos=1000:100 --out=docs/audit/frontend-runs-pipeline-round7-baseline.json
 *
 * 非契约说明：本 harness 的 cursor 响应由 mock 提供（真实 cursor 请求形状：pagination=cursor&cursor&from&to&kind&status&keyword&limit）；
 * pageSize=50 通过 mock 返回 50 条/页实现（服务端允许返回 <limit 的页 + has_more/next_cursor）。用于数据管线复杂度诊断，
 * 不代表生产数据库性能。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  loadPlaywright, collectSourceState, sourceReportFields, collectEnvironment,
  collectServedFrontend, collectLocalWebDist, compareServedToLocal, commandInfo,
} from './lib/audit-meta.mjs'
import { INIT_SCRIPT } from './frontend_perf_round4_lib.mjs'

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true] }))
const PHASE = String(args.phase || 'after')
const BASE = String(args.base || (PHASE === 'baseline' ? 'http://127.0.0.1:18886' : 'http://127.0.0.1:18885')).replace(/\/$/, '')
const OUT = path.resolve(String(args.out || `docs/audit/frontend-runs-pipeline-round7-${PHASE}.json`))
const DEFAULT_COMBOS = '1000:50,1000:100,5000:50,5000:100,10000:50,10000:100,25000:50,25000:100'
const COMBOS = String(args.combos || DEFAULT_COMBOS).split(',').map((s) => { const [n, p] = s.split(':').map(Number); return { total: n, pageSize: p } }).filter((c) => c.total > 0 && c.pageSize > 0)
const API_DELAY_MS = Number(args.delay ?? 0)
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const REPO = process.cwd()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null)
const now = () => Date.now()
const PER_DAY = Number(args['per-day'] ?? 360)

function makeItems(n, perDay = PER_DAY) {
  const base = Date.UTC(2026, 11, 16, 12, 0, 0)
  const kinds = ['table', 'table', 'table', 'view', 'chain']
  const out = []
  for (let i = 0; i < n; i++) {
    const dayOff = Math.floor(i / perDay)
    const ts = base - dayOff * 86400000 - (i % perDay) * 1000
    const kind = kinds[i % 5]
    const failed = i % 7 === 0
    const name = kind === 'table' ? `任务 ${String(i % 120).padStart(3, '0')} · ${i % 2 === 0 ? 'ACDOCA' : 'VBAK'} 同步 ${String(i).padStart(5, '0')}` : kind === 'chain' ? `SO 变更队列 #${i}` : `qa_view_${String(i % 30).padStart(3, '0')} · mv_${i}`
    out.push({
      kind, id: 100000 + i, job_id: 1000 + i, job_name: `任务 ${String(i % 120).padStart(3, '0')}`,
      name, status: failed ? 'FAILED' : i % 11 === 0 ? 'RUNNING' : 'SUCCEEDED',
      started_at: new Date(ts).toISOString(), finished_at: new Date(ts + 12000).toISOString(),
      total: kind === 'table' ? 3 : kind === 'chain' ? (i % 281) + 1 : 1,
      ok: failed ? 0 : 3, failed: failed ? 1 : 0, ms: 12000,
      message: failed ? `同步失败：连接超时（第 ${i} 条）` : undefined,
    })
  }
  return out
}
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const U64_MASK = 0xffffffffffffffffn
function fnv1a64(s) { let h = FNV_OFFSET_BASIS; for (const b of Buffer.from(String(s), 'utf8')) { h ^= BigInt(b); h = (h * FNV_PRIME) & U64_MASK } return h.toString(16).padStart(16, '0') }
function makeCursor(offset, q) {
  const fields = ['runs-all', q.from || '', q.to || '', q.kind || 'all', q.status || 'all', (q.keyword || '').trim(), 'started_at', 'desc']
  const fp = fnv1a64(fields.map((p) => `${Buffer.byteLength(p, 'utf8')}:${p}`).join(''))
  return Buffer.from(JSON.stringify({ v: 1, endpoint: 'runs-all', sort: 'started_at', order: 'desc', fp, key: [offset] }), 'utf8').toString('base64url')
}
function cursorOffset(raw) { if (!raw) return 0; try { const t = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8')); return t && t.endpoint === 'runs-all' && Array.isArray(t.key) && typeof t.key[0] === 'number' ? Math.max(0, Math.trunc(t.key[0])) : 0 } catch { return 0 } }
const STATUS_OK = new Set(['SUCCEEDED', 'SUCCESS'])
function matchItem(it, kind, status, keyword) {
  if (kind && kind !== 'all' && it.kind !== kind) return false
  if (status && status !== 'all') {
    if (status === 'ok' && !STATUS_OK.has(it.status)) return false
    if (status === 'fail' && it.status !== 'FAILED' && it.status !== 'PARTIAL') return false
    if (status === 'running' && it.status !== 'RUNNING') return false
    if (status === 'stopped' && it.status !== 'STOPPED') return false
  }
  if (keyword) { const hay = `${it.name || ''} ${it.job_name || ''} ${it.message || ''} ${it.window || ''} ${it.id}`.toLowerCase(); if (!hay.includes(keyword.toLowerCase())) return false }
  return true
}

async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true })
  const excludes = ['docs/audit', 'data/_testtmp']
  const sourceStart = collectSourceState({ exclude: excludes })
  const { pw, version: pwVersion } = loadPlaywright()
  const browser = await pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] })
  let browserVersion = null
  try { browserVersion = browser.version() } catch {}
  const startedAt = new Date().toISOString()
  const scenarios = []
  const failures = []

  console.log(`[pipeline7:${PHASE}] base=${BASE} combos=${COMBOS.map((c) => `${c.total}@${c.pageSize}`).join(',')} delay=${API_DELAY_MS}ms`)
  for (const combo of COMBOS) {
    const { total, pageSize } = combo
    const id = `runs-pipeline-${total}-p${pageSize}`
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 })
    await context.addInitScript(INIT_SCRIPT)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 300)))
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('CE ' + m.text().slice(0, 240)) })
    const items = makeItems(total)
    const state = { calls: [], requests: [] }
    await page.route(/\/api\/runs\/all(\?|$)/, async (route) => {
      const req = route.request()
      if (req.method() !== 'GET') return route.continue()
      let u
      try { u = new URL(req.url()) } catch { return route.continue() }
      const kind = u.searchParams.get('kind') || 'all'
      if (u.searchParams.get('pagination') !== 'cursor') return route.fulfill({ json: { from: u.searchParams.get('from'), to: u.searchParams.get('to'), kind, items: [] } })
      const status = u.searchParams.get('status') || 'all'
      const keyword = (u.searchParams.get('keyword') || '').trim()
      const cursor = u.searchParams.get('cursor') || ''
      const q = { from: u.searchParams.get('from') || '', to: u.searchParams.get('to') || '', kind, status, keyword }
      const off = cursorOffset(cursor)
      const matched = items.filter((it) => matchItem(it, kind, status, keyword))
      const take = matched.slice(off, off + pageSize)
      const hasMore = off + pageSize < matched.length
      const next = hasMore ? makeCursor(off + pageSize, q) : null
      state.requests.push({ offset: off, returned: take.length, total: matched.length, hasMore, cursor: !!cursor })
      if (API_DELAY_MS > 0) await sleep(API_DELAY_MS)
      return route.fulfill({ json: { ...q, items: take, next_cursor: next, has_more: hasMore, total: matched.length } })
    })
    await page.route(/\/api\/runs(\?|$)/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: [] }) : route.continue()))
    const scenario = { id, loadedTarget: total, pageSize, batchesPlanned: Math.ceil(total / pageSize) - 1, batchesCompleted: 0, diagnosticsSupported: null, loadedCount: null, initial: null, batches: [], final: null, errors, trace: null }
    try {
      const tLoad0 = now()
      await page.goto(BASE + '/runs?kind=all&from=2026-11-01&to=2026-12-17&perf=0', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await page.waitForFunction((want) => {
        const s = window.__D2X_RUNS_SESSION__ && typeof window.__D2X_RUNS_SESSION__.snapshot === 'function' ? window.__D2X_RUNS_SESSION__.snapshot() : null
        if (s) return s.rowCount === want
        const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
        return !!d && Array.isArray(d.rowKeys) && d.rowKeys.length === want
      }, pageSize, { timeout: 60000, polling: 50 })
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const loadMs = now() - tLoad0
      const readState = () => page.evaluate(() => {
        const s = window.__D2X_RUNS_SESSION__ && typeof window.__D2X_RUNS_SESSION__.snapshot === 'function' ? window.__D2X_RUNS_SESSION__.snapshot() : null
        const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
        let heapMB = null
        try { heapMB = performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 : null } catch {}
        return {
          session: s,
          diag: d ? {
            rowKeysLength: d.rowKeys ? d.rowKeys.length : null,
            rowTotal: d.rowTotal ?? null,
            entriesCount: d.entriesCount ?? null,
            renderedRows: d.renderedRows ?? null,
            domNodes: d.domNodes ?? null,
            stickyGroupCount: d.sticky ? d.sticky.groupCount : null,
            updateStats: d.updateStats ?? null,
            lastUpdate: d.lastUpdate ?? null,
		applyEntriesDiag: d.applyEntriesDiag ?? null,
		entriesRevision: d.entriesRevision ?? null,
		offsetDiag: d.offsetDiag ?? null,
		rowViews: d.rowViews ?? null,
		rowViewsAllocated: d.rowViewsAllocated ?? null,
		rowKeysLength: d.rowKeys ? d.rowKeys.length : null,
		mapSizes: d.mapSizes ?? null,
		measuredKeyCount: d.measuredKeyCount ?? null,
	} : null,
          domRows: document.querySelectorAll('.hrow').length,
          domNodes: document.getElementsByTagName('*').length,
          heapMB,
          hmeta: (document.querySelector('.hmeta .hscope')?.textContent || '').replace(/\s+/g, ' ').trim(),
        }
      })
      const init = await readState()
      scenario.diagnosticsSupported = !!init.session
      scenario.loadMs = loadMs
      scenario.initial = { loaded: init.session ? init.session.rowCount : (init.diag?.rowKeysLength ?? null), ...init }
      scenario.loadedCount = scenario.initial.loaded
      let loaded = scenario.initial.loaded
      const batches = Math.ceil(total / pageSize) - 1
      for (let b = 1; b <= batches; b++) {
        const expected = Math.min(total, b * pageSize + pageSize)
        const before = await readState()
        const t0 = now()
        const btn = page.locator('.hmore button.btn-more').first()
        await btn.scrollIntoViewIfNeeded({ timeout: 10000 }).catch(() => {})
        await btn.click({ timeout: 15000 })
        await page.waitForFunction((want) => {
          const s = window.__D2X_RUNS_SESSION__ && typeof window.__D2X_RUNS_SESSION__.snapshot === 'function' ? window.__D2X_RUNS_SESSION__.snapshot() : null
          if (s) return s.rowCount >= want
          const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
          return !!d && Array.isArray(d.rowKeys) && d.rowKeys.length >= want
        }, expected, { timeout: 60000, polling: 25 })
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
        const wall = now() - t0
        const after = await readState()
        loaded = after.session ? after.session.rowCount : (after.diag?.rowKeysLength ?? null)
        const last = after.session?.lastAppend ?? null
        const tr = after.session?.lastTransition ?? null
        scenario.batches.push({
          batch: b,
          expectedRows: expected,
          loaded,
          appendWallMs: wall,
          // R6 session 真实诊断（旧 dist 为 null）
          incomingItemsProcessed: last ? last.incomingItemsProcessed : null,
          incomingRowsAdded: last ? last.incomingRowsAdded : null,
          duplicatesSkipped: last ? last.duplicatesSkipped : null,
          groupsTouched: last ? last.groupsTouched : null,
          groupsCreated: last ? last.groupsCreated : null,
          existingHistoryItemsScanned: last ? last.existingHistoryItemsScanned : null,
          existingEntriesScanned: last ? last.existingEntriesScanned : null,
          existingRowViewsRebuilt: last ? last.existingRowViewsRebuilt : null,
          existingKeysCopied: last ? last.existingKeysCopied : null,
          prefixComparisons: last ? last.prefixComparisons : null,
          rowEntriesCreated: last ? last.rowEntriesCreated : null,
          groupEntriesCreated: last ? last.groupEntriesCreated : null,
          entriesAdded: last ? last.entriesAdded : null,
          virtualModelUpdateMode: last ? last.virtualModelUpdateMode : null,
          offsetsComputed: last ? last.offsetsComputed : null,
          appendDurationMs: last ? last.appendDurationMs : null,
          fallbackReason: last ? last.fallbackReason : null,
          fallbackCount: last ? last.fallbackCount : null,
          revision: last ? last.revision : null,
          resetToken: last ? last.resetToken : null,
          rowCount: last ? last.rowCount : null,
          entriesCount: last ? last.entriesCount : null,
          groupCount: last ? last.groupCount : null,
          transitionKind: tr ? tr.kind : null,
          appendFrom: tr && tr.kind === 'append' ? tr.appendFrom : null,
          appliedEntries: tr && tr.kind === 'append' ? tr.appendedEntries : null,
          session: after.session,
          applyEntriesDiag: after.diag?.applyEntriesDiag ?? null,
		model: after.diag ? { lastMode: after.diag.lastUpdate?.mode ?? null, prefixComparisons: after.diag.lastUpdate?.prefixComparisons ?? null, offsetsComputed: after.diag.lastUpdate?.offsetsComputed ?? null, rebuiltEntries: after.diag.lastUpdate?.rebuiltEntries ?? null } : null,
		offsetDiag: after.diag?.offsetDiag ?? null,
		treeNodesVisited: after.diag?.offsetDiag?.cumulative?.treeNodesVisited ?? null,
		treeNodesUpdated: after.diag?.offsetDiag?.cumulative?.treeNodesUpdated ?? null,
		aggregateUpdates: after.diag?.offsetDiag?.cumulative?.aggregateUpdates ?? null,
		treeRebuilds: after.diag?.offsetDiag?.cumulative?.treeRebuilds ?? null,
		offsetRebuilds: after.diag?.offsetDiag?.cumulative?.offsetRebuilds ?? null,
		offsetSuffixRecomputed: after.diag?.offsetDiag?.cumulative?.offsetSuffixRecomputed ?? null,
		queryNodesVisited: after.diag?.offsetDiag?.cumulative?.queryNodesVisited ?? null,
		heightBatches: after.diag?.offsetDiag?.cumulative?.heightBatches ?? null,
		heightEntries: after.diag?.offsetDiag?.cumulative?.heightEntries ?? null,
		heightUpdates: after.diag?.offsetDiag?.cumulative?.heightUpdates ?? null,
		heightApplied: after.diag?.offsetDiag?.cumulative?.heightApplied ?? null,
		heightSkipped: after.diag?.offsetDiag?.cumulative?.heightSkipped ?? null,
		rowViews: after.diag?.rowViews ?? after.session?.rowViewCount ?? null,
		rowViewsAllocated: after.diag?.rowViewsAllocated ?? after.session?.rowViewsAllocated ?? null,
		rowViewCount: after.session?.rowViewCount ?? null,
		mapSizes: after.diag?.mapSizes ?? after.session?.mapSizes ?? null,
		measuredKeyCount: after.diag?.measuredKeyCount ?? null,
		domRows: after.domRows,
          domNodes: after.domNodes,
          heapMB: after.heapMB,
          hmeta: after.hmeta,
          beforeRows: before.session ? before.session.rowCount : (before.diag?.rowKeysLength ?? null),
        })
        scenario.batchesCompleted = b
        if (b % 25 === 0 || b === batches) {
          console.log(`  [${PHASE}] ${id} batch ${b}/${batches} loaded=${loaded} wall=${wall}ms existing=${last?.existingHistoryItemsScanned ?? 'n/a'} rowEntries=${last?.rowEntriesCreated ?? 'n/a'} fallback=${last?.fallbackReason ?? 'n/a'}`)
        }
      }
      const end = await readState()
      const rowKeysUniqueCount = await page.evaluate(() => {
        try {
          const d = window.__D2X_RUNS_VIRTUAL__ && typeof window.__D2X_RUNS_VIRTUAL__.snapshot === 'function' ? window.__D2X_RUNS_VIRTUAL__.snapshot() : null
          return d && Array.isArray(d.rowKeys) ? new Set(d.rowKeys).size : null
        } catch { return null }
      })
      scenario.loadedCount = end.session ? end.session.rowCount : (end.diag?.rowKeysLength ?? null)
      scenario.final = {
        loadedCount: scenario.loadedCount,
        session: end.session,
        diagnosticsSupported: !!end.session,
        diag: end.diag,
        domRows: end.domRows,
        domNodes: end.domNodes,
		heapMB: end.heapMB,
		hmeta: end.hmeta,
		offsetDiag: end.diag?.offsetDiag ?? null,
		rowViews: end.diag?.rowViews ?? end.session?.rowViewCount ?? null,
		rowViewsAllocated: end.diag?.rowViewsAllocated ?? end.session?.rowViewsAllocated ?? null,
		rowViewCount: end.session?.rowViewCount ?? null,
		mapSizes: end.diag?.mapSizes ?? end.session?.mapSizes ?? null,
		measuredKeyCount: end.diag?.measuredKeyCount ?? null,
        totalRequests: state.requests.length,
        requestOffsets: state.requests.map((r) => r.offset),
        rowKeysUniqueCount,
      }
      // ---- assertions / checks（after 需全 0；baseline 无 session 诊断 → checks 空） ----
      const checks = []
      if (scenario.diagnosticsSupported) {
        const B = scenario.batches
        const all = (fn) => B.every(fn)
        checks.push({ id: 'loaded-target', pass: scenario.loadedCount === total, detail: `loaded=${scenario.loadedCount}/${total}` })
        checks.push({ id: 'batches-complete', pass: B.length === batches, detail: `${B.length}/${batches}` })
        checks.push({ id: 'incoming-rows', pass: all((x) => x.incomingRowsAdded === pageSize), detail: `all incomingRowsAdded=${pageSize}` })
        checks.push({ id: 'existing-zero', pass: all((x) => x.existingHistoryItemsScanned === 0 && x.existingEntriesScanned === 0 && x.existingRowViewsRebuilt === 0), detail: `max items=${Math.max(...B.map((x) => x.existingHistoryItemsScanned || 0))}, entries=${Math.max(...B.map((x) => x.existingEntriesScanned || 0))}, rows=${Math.max(...B.map((x) => x.existingRowViewsRebuilt || 0))}` })
        checks.push({ id: 'copied-zero', pass: all((x) => x.existingKeysCopied === 0), detail: `max copied=${Math.max(...B.map((x) => x.existingKeysCopied || 0))}` })
        checks.push({ id: 'prefix-zero', pass: all((x) => x.prefixComparisons === 0), detail: `max prefix=${Math.max(...B.map((x) => x.prefixComparisons || 0))}` })
        checks.push({ id: 'row-entries-linear', pass: all((x) => x.rowEntriesCreated === pageSize && x.entriesAdded === x.rowEntriesCreated + x.groupEntriesCreated), detail: `rowEntriesCreated all ${pageSize}; entriesAdded=rowEntriesCreated+groupEntriesCreated` })
        checks.push({ id: 'transition-append', pass: all((x) => x.transitionKind === 'append' && x.fallbackReason === null), detail: `fallbacks=${B.filter((x) => x.transitionKind !== 'append' || x.fallbackReason).length}` })
        checks.push({ id: 'model-explicit-prefix-zero', pass: all((x) => x.model && x.model.lastMode === 'append' && x.model.prefixComparisons === 0 && x.model.rebuiltEntries === 0 && x.applyEntriesDiag && x.applyEntriesDiag.explicitAppend === true && x.applyEntriesDiag.prefixComparisons === 0), detail: `max modelPrefix=${Math.max(...B.map((x) => x.model?.prefixComparisons ?? 0))}; explicitAppend all=${B.every((x) => x.applyEntriesDiag?.explicitAppend === true)}` })
        checks.push({ id: 'no-fallbacks', pass: (end.session?.fallbackCount ?? -1) === 0 && (end.session?.cumulative?.fallbackBatches ?? -1) === 0, detail: `fallbackCount=${end.session?.fallbackCount}, batches=${end.session?.cumulative?.fallbackBatches}` })
        checks.push({ id: 'dom-bounded', pass: (end.diag?.renderedRows ?? 999) <= 80 && (end.diag?.domNodes ?? 9999) < 2000, detail: `renderedRows=${end.diag?.renderedRows}, domNodes=${end.diag?.domNodes}` })
      checks.push({ id: 'rowkeys-unique', pass: rowKeysUniqueCount === total && end.diag?.rowKeysLength === total, detail: `rowKeysLength=${end.diag?.rowKeysLength}/${total} unique=${rowKeysUniqueCount}/${total}` })
      const odc = end.diag?.offsetDiag?.cumulative || null
      if (odc) {
        checks.push({ id: 'fenwick-structure', pass: end.diag?.offsetDiag?.structure === 'fenwick', detail: `structure=${end.diag?.offsetDiag?.structure}` })
        checks.push({ id: 'tree-height-counted', pass: (odc.heightBatches ?? 0) > 0 && (odc.treeNodesUpdated ?? 0) > 0, detail: `heightBatches=${odc.heightBatches}, treeNodesUpdated=${odc.treeNodesUpdated}, aggregateUpdates=${odc.aggregateUpdates}` })
        checks.push({ id: 'tree-no-suffix-rebuild', pass: (odc.offsetSuffixRecomputed ?? 0) === 0 && (odc.offsetRebuilds ?? 0) === 0, detail: `offsetSuffixRecomputed=${odc.offsetSuffixRecomputed}, offsetRebuilds=${odc.offsetRebuilds}, treeRebuilds=${odc.treeRebuilds}` })
        checks.push({ id: 'memory-breakdown', pass: end.diag?.rowViews != null && end.diag?.mapSizes != null, detail: `rowViews=${end.diag?.rowViews}/${end.session?.rowViewCount}, mapSizes=${JSON.stringify(end.diag?.mapSizes ?? end.session?.mapSizes ?? null)}` })
      }
        scenario.checks = checks
        for (const c of checks) if (!c.pass) failures.push({ id, check: c.id, detail: c.detail })
      } else {
        scenario.checks = []
      }
      // metrics（after 用 session + wall；baseline 仅 wall/旧 diag）
      const walls = scenario.batches.map((x) => x.appendWallMs).filter((x) => typeof x === 'number').sort((a, b) => a - b)
      const jsDurs = scenario.batches.map((x) => x.appendDurationMs).filter((x) => typeof x === 'number').sort((a, b) => a - b)
      const nr = (v, p) => (v.length ? v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))] : null)
      const med = (v) => (v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null)
      scenario.metrics = {
        appendBatches: scenario.batches.length,
        appendWallMs: { median: round(med(walls)), p95: round(nr(walls, 0.95)), max: round(walls.length ? walls[walls.length - 1] : null), total: round(walls.reduce((a, b) => a + b, 0)) },
        appendDurationMs: { median: round(med(jsDurs)), p95: round(nr(jsDurs, 0.95)), max: round(jsDurs.length ? jsDurs[jsDurs.length - 1] : null), total: round(jsDurs.reduce((a, b) => a + b, 0)) },
        incomingItemsProcessed: scenario.batches.reduce((a, b) => a + (b.incomingItemsProcessed || 0), 0),
        incomingRowsAdded: scenario.batches.reduce((a, b) => a + (b.incomingRowsAdded || 0), 0),
        rowEntriesCreated: scenario.batches.reduce((a, b) => a + (b.rowEntriesCreated || 0), 0),
        groupEntriesCreated: scenario.batches.reduce((a, b) => a + (b.groupEntriesCreated || 0), 0),
        maxExistingHistoryItemsScanned: Math.max(0, ...scenario.batches.map((x) => x.existingHistoryItemsScanned || 0)),
        maxExistingEntriesScanned: Math.max(0, ...scenario.batches.map((x) => x.existingEntriesScanned || 0)),
        maxExistingRowViewsRebuilt: Math.max(0, ...scenario.batches.map((x) => x.existingRowViewsRebuilt || 0)),
        maxExistingKeysCopied: Math.max(0, ...scenario.batches.map((x) => x.existingKeysCopied || 0)),
        maxPrefixComparisons: Math.max(0, ...scenario.batches.map((x) => x.prefixComparisons || 0)),
        fallbackCount: scenario.final.session?.fallbackCount ?? null,
        cumulative: scenario.final.session?.cumulative ?? null,
        finalRowCount: scenario.loadedCount,
        finalEntriesCount: scenario.final.session?.entriesCount ?? scenario.final.diag?.entriesCount ?? null,
        finalGroupCount: scenario.final.session?.groupCount ?? scenario.final.diag?.stickyGroupCount ?? null,
        finalDomRows: scenario.final.domRows,
        finalDomNodes: scenario.final.domNodes,
  finalHeapMB: scenario.final.heapMB,
  loadMs: scenario.loadMs,
  tree: (() => { const od = scenario.final.offsetDiag || {}; const c = od.cumulative || {}; return { structure: od.structure ?? null, treeSize: od.treeSize ?? null, lastUpdateMode: od.lastUpdateMode ?? null, lastStructureMode: od.lastStructureMode ?? null, treeNodesVisited: c.treeNodesVisited ?? null, treeNodesUpdated: c.treeNodesUpdated ?? null, aggregateUpdates: c.aggregateUpdates ?? null, rebuilds: c.rebuilds ?? null, treeRebuilds: c.treeRebuilds ?? null, offsetRebuilds: c.offsetRebuilds ?? null, offsetSuffixRecomputed: c.offsetSuffixRecomputed ?? null, heightBatches: c.heightBatches ?? null, heightEntries: c.heightEntries ?? null, heightUpdates: c.heightUpdates ?? null, heightApplied: c.heightApplied ?? null, heightSkipped: c.heightSkipped ?? null, queryNodesVisited: c.queryNodesVisited ?? null, prefixQueries: c.prefixQueries ?? null, indexQueries: c.indexQueries ?? null, legacy: c.legacy ?? null } })(),
  memory: { rowViews: scenario.final.rowViews ?? null, rowViewsAllocated: scenario.final.rowViewsAllocated ?? null, rowViewCount: scenario.final.rowViewCount ?? null, mapSizes: scenario.final.mapSizes ?? null, measuredKeyCount: scenario.final.measuredKeyCount ?? null, finalHeapMB: scenario.final.heapMB, finalDomRows: scenario.final.domRows, finalDomNodes: scenario.final.domNodes },
  }
      console.log(`[pipeline7:${PHASE}] ${id} done batches=${scenario.batches.length} loaded=${scenario.loadedCount} wall_med=${scenario.metrics.appendWallMs.median}ms js_med=${scenario.metrics.appendDurationMs.median}ms maxExisting=${scenario.metrics.maxExistingEntriesScanned}/${scenario.metrics.maxExistingHistoryItemsScanned} checks=${scenario.checks.filter((c) => c.pass).length}/${scenario.checks.length} finalDom=${scenario.final.domRows}/${scenario.final.domNodes} checksFailed=${scenario.checks.filter((c) => !c.pass).map((c) => c.id).join(',')}`)
    } catch (e) {
      scenario.error = String(e && e.stack ? e.stack : e).slice(0, 1600)
      failures.push({ id, error: scenario.error.slice(0, 500) })
      console.error(`[pipeline7:${PHASE}] ${id} ERROR ${scenario.error.split('\n')[0]}`)
    }
    scenarios.push(scenario)
    await context.close().catch(() => {})
  }
  await browser.close().catch(() => {})
  const sourceEnd = collectSourceState({ exclude: excludes })
  const sourceFields = sourceReportFields(sourceStart, sourceEnd)
  const served = await collectServedFrontend(BASE).catch((e) => ({ errors: [String(e)] }))
  const localDist = collectLocalWebDist(REPO)
  const report = {
    schema: 'data2x.frontend-runs-pipeline-round7/v1',
    phase: PHASE,
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    exit_code: failures.length ? 1 : 0,
    status: failures.length ? 'failed_checks' : 'ok',
    base: BASE,
    command: commandInfo(process.argv),
    git_head: sourceFields.git_head,
    source_state: sourceFields.source_state,
    source_stable: sourceFields.source_stable,
    source: sourceFields.source,
    source_end: sourceFields.source_end,
    environment: { ...collectEnvironment({ playwrightVersion: pwVersion }), browser: { name: 'Microsoft Edge (Playwright Chromium, headless)', version: browserVersion, executable: existsSync(EDGE) ? EDGE : null }, rendering: 'software', gpu_verified: false, viewport: { width: 1440, height: 900 }, timezone: 'Asia/Shanghai' },
    served_frontend: { index_name: (served.assets || []).map((a) => a.path).find((p) => /assets\/index-.*\.js$/.test(p)) || null, index_sha256: served.index_sha256 || null, local_web_dist: { index_sha256: localDist.index_sha256, manifest_sha256: localDist.manifest_sha256, mtime: localDist.mtime }, served_vs_local: compareServedToLocal(served, localDist) },
    data_source: { kind: 'mock-cursor', note: 'Playwright route mock /api/runs/all?pagination=cursor：真实 cursor 请求形状/分页（服务端允许返回 <limit 的页 + has_more/next_cursor）；pageSize=50/100 由 mock 控制；/api/runs → []；非生产数据库/非真实后端游标性能；cursor 请求/返回完整计数在 scenarios[].requests。', mocked: ['/api/runs/all?pagination=cursor', '/api/runs'], real: ['页面/build；其它 API 为静态 stub 或 QA'] },
    diagnostics_supported: scenarios.every((s) => s.diagnosticsSupported === true),
    baseline_note: PHASE === 'baseline' ? '旧 dist 无 R6 session/appendEntries 诊断：session=null / 新字段 null；仅旧 updateStats/applyEntriesDiag(old)/appendWall/DOM/Hep 可读。不得把 baseline 的 null 当 0。' : null,
    combos: COMBOS,
    scenarios,
    failures,
    summary: { scenarios_total: scenarios.length, scenarios_ok: scenarios.filter((s) => !s.error).length, scenarios_with_failed_checks: scenarios.filter((s) => (s.checks || []).some((c) => !c.pass)).length, checks_total: scenarios.reduce((a, s) => a + (s.checks || []).length, 0), checks_passed: scenarios.reduce((a, s) => a + (s.checks || []).filter((c) => c.pass).length, 0), failures: failures.length },
  }
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`\n[pipeline7:${PHASE}] report -> ${path.relative(REPO, OUT)} (${(JSON.stringify(report).length / 1024).toFixed(0)} KB) exit=${report.exit_code} checks=${report.summary.checks_passed}/${report.summary.checks_total} failures=${failures.length}`)
  if (report.exit_code) process.exitCode = 1
}
main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1) })
