#!/usr/bin/env node
/**
 * Round 7 R7-01 — Jobs 搜索框真实 Chromium IME composition E2E。
 *
 * 真实浏览器（headless Edge/Chromium）+ CDP `Input.imeSetComposition` 产生真实
 * compositionstart/compositionupdate/compositionend + input 事件；`Input.insertText` 提交最终中文文本；
 * 键盘 Enter/Escape 用 Playwright `page.keyboard.press`（真实 keydown/keyup）。
 * 记录页面原始事件日志（composition/input/keydown/focus）、/api/jobs/groups 请求（keyword/时间）、输入框值、
 * URL、clear 按钮；检查：
 *   1) 组合中间态不触发应用查询（持续 >240ms debounce 仍 0 keyword 请求）；
 *   2) 组合态 Escape 取消候选：不清空输入/不 clear URL/不触发 clear 请求（真实 Escape 默认行为由浏览器处理）；
 *   3) 组合态 Enter 确认候选：不提前应用旧中间态（无 request 在 compositionend 之前；最终只按最终文本提交）；
 *   4) compositionend 最终文本只应用一次（仅 1 次最终 keyword 请求，无重复）；
 *   5) compositionend 后普通 Enter 仍能提交新关键词（立即请求，不等 240ms debounce）；
 *   6) 普通 clear 按钮/外部 URL 回填/reset 正常工作。
 *
 * 用法：
 *   node scripts/frontend_jobs_ime_round7.mjs --base=http://127.0.0.1:18877 --phase=baseline --allow-fail \
 *        --json=docs/audit/frontend-jobs-ime-round7-baseline.json
 *   node scripts/frontend_jobs_ime_round7.mjs --base=http://127.0.0.1:18877 --phase=after \
 *        --json=docs/audit/frontend-jobs-ime-round7.json
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  loadPlaywright, collectEnvironment, collectSourceState, sourceReportFields, commandInfo,
} from './lib/audit-meta.mjs'
import { parseArgs, sleep } from './lib/perf-round5-lib.mjs'

const args = parseArgs()
const BASE = String(args.base || 'http://127.0.0.1:18877').replace(/\/$/, '')
const PHASE = String(args.phase || 'after')
const OUT = path.resolve(String(args.json || `docs/audit/frontend-jobs-ime-round7-${PHASE}.json`))
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
// 中文关键词（QA 中有匹配，URL 回填/status 组合仍能挂载虚拟列表）；拼音中间态用真实 IME composition。
const KEYWORD_CJK = String(args.keyword || '同步')
const CJK_PINYIN = 'tongbu'
// 普通 Enter 提交用单个真实按键（避免 4 字符键入在慢环境下超过 240ms，debounce 先触发导致 Enter 无新请求）
const KEYWORD_PLAIN = String(args.plain || 'x')
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

const INIT = `(() => {
  const P = performance;
  const p = window.__r7ime = { events: [], fetches: [], inputs: [] };
  const push = (type) => (e) => {
    const t = e.target || {};
    if (p.events.length >= 800) return;
    p.events.push({
      t: P.now(), type,
      value: typeof t.value === 'string' ? t.value : null,
      key: e.key || '', code: e.code || '', keyCode: e.keyCode ?? null,
      isComposing: e.isComposing ?? null,
      inputType: e.inputType ?? null,
      data: e.data ?? null,
      compositionType: e.compositionType ?? null,
      tag: t.tagName || '', cls: String(t.className || '').slice(0, 40),
    });
  };
  for (const ty of ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input', 'keydown', 'keyup', 'focusin', 'focusout', 'click']) {
    window.addEventListener(ty, push(ty), true);
  }
  try {
    const origFetch = window.fetch.bind(window);
    window.fetch = async function(input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (/\\/api\\/jobs\\/groups/.test(url)) {
        try {
          const u = new URL(url, location.href);
          p.fetches.push({ t: P.now(), url, keyword: u.searchParams.get('keyword') || '', status: u.searchParams.get('status') || '', cursor: !!u.searchParams.get('cursor') });
        } catch {}
      }
      return origFetch(input, init);
    };
  } catch {}
  if (typeof window.__r7imeLog === 'undefined') window.__r7imeLog = () => ({ events: p.events.slice(), fetches: p.fetches.slice() });
})();`

async function identifyServed(base) {
  const idxRes = await fetch(base + '/', { headers: { 'cache-control': 'no-cache' } })
  const idxText = await idxRes.text()
  const m = idxText.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/)
  const out = { base, index_name: m ? m[1] : null, index_html_sha256: sha256(Buffer.from(idxText)), index_sha256: null, index_bytes: null }
  if (m) {
    const b = Buffer.from(await (await fetch(base + '/assets/' + m[1])).arrayBuffer())
    out.index_sha256 = sha256(b); out.index_bytes = b.length
  }
  return out
}
async function readLog(page) {
  return page.evaluate(() => {
    const p = window.__r7ime
    return { events: p.events.slice(), fetches: p.fetches.slice() }
  })
}
async function clearLog(page) {
  await page.evaluate(() => { window.__r7ime.events.length = 0; window.__r7ime.fetches.length = 0 })
}
async function waitReady(page) {
  await page.waitForFunction(() => {
    const root = document.querySelector('.jobs-page')
    const hook = window.__D2X_JOBS_VIRTUAL__
    const snap = hook && typeof hook.snapshot === 'function' ? hook.snapshot() : null
    if (!root || !snap || !snap.accumulator) return false
    if (root.getAttribute('data-jobs-loading') === '1' || root.getAttribute('data-jobs-loading-more') === '1') return false
    return !snap.accumulator.loading && !snap.accumulator.loadingMore
  }, null, { timeout: 30000, polling: 'raf' })
  await page.waitForTimeout(250)
}
async function gotoJobs(page, query = '') {
  await page.goto(`${BASE}/jobs?perf=1&perf-interval=60000${query ? '&' + query : ''}`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await waitReady(page)
  await page.locator('.search-inp').waitFor({ state: 'visible', timeout: 10000 })
}
async function waitIdle(page, ms = 900) {
  // 等 debounce/API/layout 都落定：URL 稳定 + 无 loading + 等 ms
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const idle = await page.evaluate(() => {
      const r = document.querySelector('.jobs-page')
      return !!r && r.getAttribute('data-jobs-loading') !== '1' && r.getAttribute('data-jobs-loading-more') !== '1'
    }).catch(() => false)
    if (idle) break
    await sleep(40)
  }
  await page.waitForTimeout(320)
  await page.waitForTimeout(80)
}
function summarize(cases) {
  const checks = []
  for (const c of cases) for (const [k, v] of Object.entries(c.checks || {})) checks.push({ case: c.case, check: k, ok: v === true })
  return { total: checks.length, passed: checks.filter((x) => x.ok).length, failed: checks.filter((x) => !x.ok).length, checks }
}

const environment = collectEnvironment(loadPlaywright())
const sourceStart = collectSourceState({ exclude: [OUT] })
const served = await identifyServed(BASE)
const loadBefore = null
const startedAt = new Date().toISOString()
const pw = loadPlaywright()
let browser = null
const cases = []
const errors = []
try {
  browser = await pw.pw.chromium.launch({ headless: true, executablePath: existsSync(EDGE) ? EDGE : undefined, args: ['--disable-gpu', '--force-device-scale-factor=1'] })
  const newPage = async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'light' })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 300)))
    await page.addInitScript(INIT)
    const cdp = await context.newCDPSession(page)
    return { context, page, cdp, pageErrors }
  }

  // ---------- Case A：组合中间态不 emit；compositionend 最终文本只应用一次 ----------
  {
    const { context, page, cdp, pageErrors } = await newPage()
    const c = { case: 'composition_intermediate_no_query_and_final_once', checks: {}, detail: {} }
    try {
      await gotoJobs(page)
      await clearLog(page)
      const inp = page.locator('.search-inp')
      await inp.click({ timeout: 8000 })
      await page.waitForTimeout(160)
      const before = await readLog(page)
      // 真实 IME composition：拼音中间态，持续 > 240ms debounce 窗口
      await cdp.send('Input.imeSetComposition', { text: 'tong', selectionStart: 4, selectionEnd: 4 })
      await page.waitForTimeout(160)
      await cdp.send('Input.imeSetComposition', { text: CJK_PINYIN, selectionStart: CJK_PINYIN.length, selectionEnd: CJK_PINYIN.length })
      await page.waitForTimeout(420) // > 240ms：旧实现会在组合中触发 debounce 请求
      const mid = await readLog(page)
      const midInput = await inp.inputValue()
      const urlMid = page.url()
      c.detail.composition_input_value = midInput
      c.detail.url_mid = urlMid.replace(BASE, '')
      c.detail.events_mid = mid.events.map((e) => `${e.type}${e.isComposing ? '(comp)' : ''}:${e.value ?? ''}:${e.key || ''}`)
      c.detail.requests_mid = mid.fetches
      const midFetches = mid.fetches.filter((f) => f.t >= (mid.events[0]?.t || 0) - 5).filter((f) => f.t >= (before.events.length ? before.events[before.events.length - 1].t : 0))
      c.checks.no_query_during_composition = midFetches.length === 0
      c.checks.composition_events_seen_mid = mid.events.some((e) => e.type === 'compositionstart') && mid.events.some((e) => e.type === 'compositionupdate')
      // 提交最终文本：真实 IME 提交（CDP insertText 模拟 IME 最终上屏）。
      await cdp.send('Input.insertText', { text: KEYWORD_CJK })
      await page.waitForTimeout(700)
      const afterCommit = await readLog(page)
      const afterInput = await inp.inputValue()
      const urlAfterCommit = page.url()
      const finalFetches = afterCommit.fetches.filter((f) => f.keyword === KEYWORD_CJK)
      c.detail.composition_input_after_commit = afterInput
      c.detail.url_after_commit = urlAfterCommit.replace(BASE, '')
      c.detail.requests_after_commit = afterCommit.fetches
      c.detail.composition_end_events = afterCommit.events.filter((e) => e.type === 'compositionend' || (e.type === 'input' && !e.isComposing)).map((e) => `${e.type}:${e.value}:${e.inputType || ''}`)
      c.checks.composition_end_seen = afterCommit.events.some((e) => e.type === 'compositionend')
      c.checks.final_text_in_input = afterInput === KEYWORD_CJK
      c.checks.final_text_single_emit = afterCommit.fetches.filter((f) => f.keyword === KEYWORD_CJK).length === 1
      c.detail.final_keyword_fetch_count = afterCommit.fetches.filter((f) => f.keyword === KEYWORD_CJK).length
      c.checks.final_url_q = new URL(urlAfterCommit).searchParams.get('q') === KEYWORD_CJK
      // 等 debounce 后不应再出现重复请求
      await page.waitForTimeout(500)
      const settle = await readLog(page)
      c.detail.final_keyword_fetch_count_settled = settle.fetches.filter((f) => f.keyword === KEYWORD_CJK).length
      c.checks.no_duplicate_final_request = settle.fetches.filter((f) => f.keyword === KEYWORD_CJK).length === 1
      // 组合后普通 Enter：改成新关键词并按 Enter（应立刻提交请求，不等 240ms debounce）
      await inp.click({ timeout: 8000 })
      await page.keyboard.press('Control+A')
      await page.keyboard.press(KEYWORD_PLAIN)
      const tBeforeEnter = await page.evaluate(() => performance.now())
      await page.keyboard.press('Enter')
      await page.waitForTimeout(450)
      const afterEnter = await readLog(page)
      const plainFetches = afterEnter.fetches.filter((f) => f.keyword === KEYWORD_PLAIN && f.t >= tBeforeEnter)
      c.detail.requests_after_plain_enter = plainFetches
      c.detail.url_after_plain_enter = page.url().replace(BASE, '')
      c.checks.plain_enter_commits = plainFetches.length >= 1 && new URL(page.url()).searchParams.get('q') === KEYWORD_PLAIN
      c.checks.plain_enter_immediate = plainFetches.length >= 1 && (plainFetches[0].t - tBeforeEnter) <= 180
      c.detail.plain_enter_fetch_delay_ms = plainFetches.length ? Math.round(plainFetches[0].t - tBeforeEnter) : null
      c.page_errors = pageErrors
    } catch (e) { c.error = String(e && e.message ? e.message : e).slice(0, 500); errors.push('A:' + c.error); c.checks.no_harness_error = false }
    finally { await context.close().catch(() => {}) }
    cases.push(c)
  }

  // ---------- Case B：组合态 Escape 不 clear（真实 Escape 取消候选） ----------
  {
    const { context, page, cdp, pageErrors } = await newPage()
    const c = { case: 'escape_during_composition_does_not_clear', checks: {}, detail: {} }
    try {
      await gotoJobs(page, 'q=' + encodeURIComponent(KEYWORD_CJK))
      // 已应用 q=订单；输入框回填 订单
      const inp = page.locator('.search-inp')
      const initial = await inp.inputValue()
      c.detail.initial_input = initial
      c.detail.initial_url = page.url().replace(BASE, '')
      await inp.click({ timeout: 8000 })
      await inp.evaluate((el) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length) })
      await clearLog(page)
      await cdp.send('Input.imeSetComposition', { text: CJK_PINYIN, selectionStart: CJK_PINYIN.length, selectionEnd: CJK_PINYIN.length })
      await page.waitForTimeout(140)
      const midVal = await inp.inputValue()
      c.detail.composition_input = midVal
      // 真实键盘 Escape：浏览器取消 IME 候选；应回到组合前文本，不应被应用层 clear。
      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
      const after = await readLog(page)
      const afterVal = await inp.inputValue()
      c.detail.after_escape_input = afterVal
      c.detail.after_escape_url = page.url().replace(BASE, '')
      c.detail.after_escape_events = after.events.map((e) => `${e.type}${e.isComposing ? '(comp)' : ''}:${e.value ?? ''}:${e.key || ''}`)
      c.detail.after_escape_fetches = after.fetches
      const escIdx = after.events.findIndex((e) => e.type === 'keydown' && e.key === 'Escape')
      // Chrome/CDP 的 Escape 取消候选会发一个**普通 Event（无 isComposing 字段）** input('')，也不发 compositionend；
      // 因此以“Escape keydown 之后出现 input”为浏览器取消证据（不要求 isComposing===false）。
      const cancelInputAfterEsc = escIdx >= 0 && after.events.slice(escIdx + 1).some((e) => e.type === 'input')
      // Chrome/CDP 的 Escape 取消候选可能只发非组合 input 而不发 compositionend；两者任一都表示浏览器已取消组合。
      c.checks.escape_cancelled_composition = after.events.some((e) => e.type === 'compositionend') || cancelInputAfterEsc
      c.detail.escape_cancel_event = after.events.some((e) => e.type === 'compositionend') ? 'compositionend' : (cancelInputAfterEsc ? 'non_composing_input_after_escape' : null)
      c.checks.input_preserved = afterVal === KEYWORD_CJK
      c.checks.url_q_preserved = new URL(page.url()).searchParams.get('q') === KEYWORD_CJK
      c.checks.no_clear_request_without_keyword = !after.fetches.some((f) => !f.keyword)
      c.page_errors = pageErrors
    } catch (e) { c.error = String(e && e.message ? e.message : e).slice(0, 500); errors.push('B:' + c.error); c.checks.no_harness_error = false }
    finally { await context.close().catch(() => {}) }
    cases.push(c)
  }

  // ---------- Case C：组合态 Enter 确认候选，不提前应用中间态 / 不阻断 IME ----------
  {
    const { context, page, cdp, pageErrors } = await newPage()
    const c = { case: 'enter_during_composition_commits_ime_not_stale_app_query', checks: {}, detail: {} }
    try {
      await gotoJobs(page)
      const inp = page.locator('.search-inp')
      await inp.click({ timeout: 8000 })
      await page.waitForTimeout(160)
      await clearLog(page)
      await cdp.send('Input.imeSetComposition', { text: CJK_PINYIN, selectionStart: CJK_PINYIN.length, selectionEnd: CJK_PINYIN.length })
      await page.waitForTimeout(180)
      const tBeforeEnter = await page.evaluate(() => performance.now())
      await page.keyboard.press('Enter') // 浏览器 IME 确认候选（非应用提交）
      await page.waitForTimeout(850)
      const log = await readLog(page)
      const enterIdx = log.events.findIndex((e) => e.type === 'keydown' && e.key === 'Enter')
      const nonCompBeforeInputAfterEnter = log.events.find((e, i) => i > enterIdx && e.type === 'beforeinput' && e.isComposing === false)
      // 部分 Chromium/CDP 路径 Enter 确认组合时只发 isComposing=false 的 beforeinput、不发 compositionend；
      // 两者任一都是“IME 已确认/最终化”的事件；请求必须在其后（debounce 240ms），不得早于最终化。
      const compEnd = log.events.find((e) => e.type === 'compositionend') || nonCompBeforeInputAfterEnter
      // clearLog 在 compositionstart 之前已清空：log.fetches 全是本次组合/确认/提交期间请求。
      // 旧实现在中间态 input 后 240ms debounce 就会发 tongbu 请求（甚至在 Enter 之前）；新实现
      // 必须等 compositionend 之后（再 240ms debounce）才可发请求。
      const fetchAfter = log.fetches
      const stale = log.fetches.filter((f) => (f.keyword === CJK_PINYIN || f.keyword === 'tong') && (!compEnd || f.t < compEnd.t - 2))
      c.detail.t_before_enter = Math.round(tBeforeEnter)
      c.detail.composition_end_t = compEnd ? Math.round(compEnd.t) : null
      c.detail.finalize_event_type = compEnd ? compEnd.type : null
      c.detail.events = log.events.map((e) => `${e.type}${e.isComposing ? '(comp)' : ''}:${e.value ?? ''}:${e.key || ''}`)
      c.detail.fetches = log.fetches
      c.detail.final_input = await inp.inputValue()
      c.detail.final_url = page.url().replace(BASE, '')
      c.checks.composition_end_after_enter = !!compEnd && compEnd.t >= tBeforeEnter - 5
      c.checks.no_stale_intermediate_query = stale.length === 0
      c.checks.no_premature_request_before_compositionend = fetchAfter.every((f) => compEnd && f.t >= compEnd.t - 2)
      // 最终应用值应等于输入框最终文本（可能是 dingdan 或浏览器提交值），且请求（若有）在 compositionend 之后（debounce 240ms）
      const finalVal = await inp.inputValue()
      const urlQ = new URL(page.url()).searchParams.get('q') || ''
      c.checks.final_url_matches_final_text_or_empty = urlQ === '' || urlQ === finalVal.trim()
      if (fetchAfter.length && compEnd) c.checks.request_not_before_compositionend = fetchAfter[0].t >= compEnd.t
      c.page_errors = pageErrors
    } catch (e) { c.error = String(e && e.message ? e.message : e).slice(0, 500); errors.push('C:' + c.error); c.checks.no_harness_error = false }
    finally { await context.close().catch(() => {}) }
    cases.push(c)
  }

  // ---------- Case D：普通 clear 按钮 / URL 回填 / reset 不破坏输入/焦点 ----------
  {
    const { context, page, pageErrors } = await newPage()
    const c = { case: 'normal_clear_backfill_reset', checks: {}, detail: {} }
    try {
      await gotoJobs(page, 'q=' + encodeURIComponent(KEYWORD_CJK) + '&status=enabled')
      const inp = page.locator('.search-inp')
      c.checks.url_backfill_value = (await inp.inputValue()) === KEYWORD_CJK
      // 输入中 props 异步回填不应覆盖正在编辑的值：debonce 应用后 URL 回填不改变本地新输入
      await inp.click({ timeout: 8000 })
      await page.keyboard.press('Control+A')
      await page.keyboard.type('Moc', { delay: 15 })
      await page.waitForTimeout(330) // 240ms debounce 后 apply q=Moc；输入框应仍 Moc
      const v1 = await inp.inputValue()
      c.detail.after_debounce_input = v1
      c.checks.debounce_applied_input_kept = v1 === 'Moc'
      // 普通 clear 按钮
      await page.locator('.search-clear').click({ timeout: 8000 })
      await page.waitForTimeout(500)
      const v2 = await inp.inputValue()
      const url2 = page.url()
      c.detail.after_clear_input = v2; c.detail.after_clear_url = url2.replace(BASE, '')
      c.checks.clear_button_clears = v2 === '' && !new URL(url2).searchParams.get('q')
      // reset 筛选（status 仍 enabled）
      const reset = page.locator('.reset-btn')
      if (await reset.count()) {
        await reset.first().click({ timeout: 8000 })
        await page.waitForTimeout(600)
      }
      c.detail.after_reset_url = page.url().replace(BASE, '')
      c.checks.reset_clears_status = !new URL(page.url()).searchParams.get('status') && (await inp.inputValue()) === ''
      c.page_errors = pageErrors
    } catch (e) { c.error = String(e && e.message ? e.message : e).slice(0, 500); errors.push('D:' + c.error); c.checks.no_harness_error = false }
    finally { await context.close().catch(() => {}) }
    cases.push(c)
  }
} catch (e) {
  errors.push('fatal:' + String(e && e.stack ? e.stack : e).slice(0, 1200))
} finally {
  await browser?.close().catch(() => {})
}
const summary = summarize(cases)
const sourceEnd = collectSourceState({ exclude: [OUT] })
const sourceFields = sourceReportFields(sourceStart, sourceEnd)
const warnings = []
if (!sourceFields.source_stable) warnings.push('source changed during IME test')
const failed = summary.failed
const exitCode = failed === 0 || args['allow-fail'] ? 0 : 1
const report = {
  schema: 'data2x.frontend-jobs-ime-round7/v1',
  phase: PHASE, started_at: startedAt, generated_at: new Date().toISOString(),
  data_source: { kind: 'real_qa_readonly', base: BASE, note: 'QA 18877 真实 /api/jobs/groups 只读；搜索/清空/重置不发写请求；mock 不用于本 IME 测试' },
  environment, served_frontend: served,
  ...sourceFields,
  method: {
    ime: 'CDP Input.imeSetComposition (real compositionstart/compositionupdate/compositionend + input in Chromium) + Input.insertText 提交最终中文；keyboard press Enter/Escape 为真实 Playwright 键盘事件',
    events_captured: ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input', 'keydown', 'keyup', 'focusin', 'focusout', 'click'],
    checks_note: 'baseline（旧 dist BDKH8P8M）预期部分失败；after（含 composing 修复的新 dist）应全部通过；不把失败样本删除。',
    debounce_ms: 240, keywords: { cjk: KEYWORD_CJK, plain: KEYWORD_PLAIN },
  },
  cases, summary: { total_checks: summary.total, passed: summary.passed, failed: summary.failed, checks: summary.checks },
  verdict: { status: failed === 0 ? 'PASS' : 'FAIL', checks_passed: summary.passed, checks_total: summary.total },
  errors, warnings, command: commandInfo(process.argv), exit_code: exitCode,
  status: errors.length ? 'error' : 'measured',
}
mkdirSync(path.dirname(OUT), { recursive: true })
writeFileSync(OUT, JSON.stringify(report, null, 2))
console.log(`[r7-ime] ${PHASE}: ${summary.passed}/${summary.total} checks passed; ${failed} failed; exit=${exitCode}; served=${served.index_name} sha=${(served.index_sha256 || '').slice(0, 12)}; JSON=${OUT}`)
for (const c of cases) console.log(`  ${c.case}: ${Object.entries(c.checks).filter(([, v]) => v === true).length}/${Object.keys(c.checks).length} ${c.error || ''}`)
process.exitCode = exitCode
