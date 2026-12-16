#!/usr/bin/env node
/**
 * frontend_visual_metrics.mjs 的门禁自检（复审 P2-01 要求）。
 *
 * 用本地 HTTP fixture 页面 + 真实子进程调用 CLI：
 *   - 全通过 fixture → exit 0，failures=[]
 *   - 注入 1 个对比度异常 → exit 1，failures 含 CONTRAST
 *   - 注入 1 个触控尺寸异常 → exit 1，failures 含 TOUCH
 *   - 注入 1 个横向溢出异常 → exit 1，failures 含 OVERFLOW
 *   - 纯函数 buildVisualFailures：routeChecks 少 1 条 → ROUTE-COUNT；全 0 且数量正确 → []
 *
 * 该自检证明「指标异常时脚本真的失败」，而不是只打印数字后无条件 exit 0。
 * 用法：node scripts/frontend_visual_metrics_selftest.mjs
 * 输出：docs/audit/frontend-visual-metrics-selftest-final.json（含 source 元数据）
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  collectSourceState,
  sourceReportFields,
  collectEnvironment,
  commandInfo,
} from './lib/audit-meta.mjs'
import { buildVisualFailures } from './frontend_visual_metrics.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=')
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)]
  }),
)
const OUT = path.resolve(args.json || 'docs/audit/frontend-visual-metrics-selftest-final.json')
const SCRIPT = path.resolve(args.script || 'scripts/frontend_visual_metrics.mjs')
const TMP = path.resolve('data/_testtmp/visual-selftest')

const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

function fixtureHtml(mode) {
  let inject = ''
  if (mode === 'contrast') inject = '<p style="color:#b7b7b7;background:#fff">低对比度文本示例</p>'
  else if (mode === 'touch') inject = '<button type="button" style="width:20px;height:20px;padding:0">x</button>'
  else if (mode === 'overflow') inject = '<div style="width:3000px;height:10px;background:#eee">wide</div>'
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>visual-metrics fixture ${escapeHtml(mode)}</title>
<style>
*{box-sizing:border-box} html,body{margin:0;padding:0;background:#fff;color:#111}
.topbar{height:40px;padding:8px 16px;background:#f7f7f7}
.topbar h1{font:600 17px/1.2 system-ui,sans-serif;margin:0;color:#111}
main.view{padding:20px;height:calc(100vh - 40px);overflow:auto}
.card{background:#fff;border:1px solid #ddd;border-radius:12px;padding:12px;max-width:100%}
p{font:14px/1.5 system-ui,sans-serif;margin:6px 0;color:#111;background:#fff}
button{font:14px/1 system-ui,sans-serif;background:#fff;color:#111;border:1px solid #444;border-radius:8px;padding:4px 8px}
</style></head><body>
<header class="topbar"><h1>Fixture</h1></header>
<main class="view" id="main-view"><div class="card">
<h2 class="page-title" style="font-size:22px;margin:0">Fixture content</h2>
<p>这是用于视觉量测门禁自检的普通正文，对比度足够。</p>
${inject}
</div></main></body></html>`
}

async function main() {
  const sourceStart = collectSourceState({ exclude: [OUT] })
  const startedAt = new Date().toISOString()
  const results = []
  const checks = []
  const check = (scenario, id, ok, detail) => {
    checks.push({ scenario, id, ok: !!ok, detail: detail || '' })
    if (!ok) console.error(`FAIL ${scenario} · ${id}: ${detail || ''}`)
    return !!ok
  }
  let server
  try {
    mkdirSync(TMP, { recursive: true })
    let mode = 'pass'
    server = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      if (u.pathname === '/favicon.ico') { res.statusCode = 404; res.end(''); return }
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(fixtureHtml(mode))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const base = `http://127.0.0.1:${port}`

    async function runCli(scenarioMode) {
      mode = scenarioMode
      const jsonPath = path.join(TMP, `${scenarioMode}.json`)
      try { rmSync(jsonPath, { force: true }) } catch { /* ignore */ }
      const t0 = Date.now()
      // 必须用异步 spawn：spawnSync 会阻塞本进程事件循环，导致同进程里的 fixture HTTP server 无法响应子进程。
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, [SCRIPT, `--base=${base}`, `--json=${jsonPath}`, '--wait-ms=20'], {
          cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch { /* ignore */ } }, 150000)
        child.stdout.on('data', (d) => { stdout += d.toString() })
        child.stderr.on('data', (d) => { stderr += d.toString() })
        child.on('error', (e) => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: stderr + String(e), timedOut }) })
        child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr, timedOut }) })
      })
      let data = null
      try { data = JSON.parse(readFileSync(jsonPath, 'utf8')) } catch { /* checked below */ }
      return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', data, ms: Date.now() - t0 }
    }

    // 1) 全通过：exit 0 / failures=[] / route checks 70
    {
      const r = await runCli('pass')
      const ok = [
        check('pass', 'exit-code', r.status === 0, `status=${r.status} stderr=${r.stderr.slice(0, 180)}`),
        check('pass', 'json-exists', !!r.data, 'selftest JSON 未写出'),
        check('pass', 'no-failures', !!r.data && Array.isArray(r.data.failures) && r.data.failures.length === 0, `failures=${JSON.stringify(r.data?.failures)}`),
        check('pass', 'route-count-70', r.data?.route_checks === 70 && r.data?.route_checks_expected === 70, `actual=${r.data?.route_checks}/${r.data?.route_checks_expected}`),
        check('pass', 'metrics-zero', r.data?.summary?.contrastBadTotal === 0 && r.data?.summary?.touchBadTotal === 0 && (r.data?.summary?.overflow || []).length === 0, '指标非 0'),
        check('pass', 'exit_code-json', r.data?.exit_code === 0, `exit_code=${r.data?.exit_code}`),
      ].every(Boolean)
      results.push({ scenario: 'pass', ok, ms: r.ms, exit: r.status, failures: r.data?.failures || null })
    }

    // 2..4) 各注入一个异常：必须 exit 1，并出现对应的 failure id
    for (const [scenario, expectedId, field] of [
      ['contrast', 'CONTRAST', 'contrastBadTotal'],
      ['touch', 'TOUCH', 'touchBadTotal'],
      ['overflow', 'OVERFLOW', 'overflow'],
    ]) {
      const r = await runCli(scenario)
      const ids = (r.data?.failures || []).map((x) => x.id)
      const value = field === 'overflow' ? (r.data?.summary?.overflow || []).length : r.data?.summary?.[field]
      const ok = [
        check(scenario, 'exit-code-1', r.status === 1, `status=${r.status} stderr=${r.stderr.slice(0, 180)}`),
        check(scenario, 'failure-id', ids.includes(expectedId), `failures=${JSON.stringify(r.data?.failures)}`),
        check(scenario, 'metric-nonzero', Number(value) > 0, `${field}=${value}`),
        check(scenario, 'exit_code-json-1', r.data?.exit_code === 1, `exit_code=${r.data?.exit_code}`),
      ].every(Boolean)
      results.push({ scenario, ok, ms: r.ms, exit: r.status, failures: r.data?.failures || null })
    }

    // 5) 纯函数：缺路由 → ROUTE-COUNT；全 0 且数量正确 → []
    {
      const zeroSummary = { contrastBadTotal: 0, touchBadTotal: 0, h1Missing: [], h1Duplicate: [], alignMismatch: [], overflow: [], contrastTop: [] }
      const missing = buildVisualFailures(zeroSummary, 69, 70)
      const okScenarios = buildVisualFailures(zeroSummary, 70, 70)
      const ok = [
        check('route-count', 'route-missing-fails', missing.length === 1 && missing[0].id === 'ROUTE-COUNT', JSON.stringify(missing)),
        check('route-count', 'zero-pass', okScenarios.length === 0, JSON.stringify(okScenarios)),
        check('route-count', 'other-metrics-fail', ['H1-MISSING', 'H1-DUPLICATE', 'ALIGN'].every((id) => {
          const sm = { ...zeroSummary, h1Missing: id === 'H1-MISSING' ? ['x'] : [], h1Duplicate: id === 'H1-DUPLICATE' ? ['x'] : [], alignMismatch: id === 'ALIGN' ? ['x'] : [] }
          return buildVisualFailures(sm, 70, 70).some((f) => f.id === id)
        }), 'h1/align 异常未生成 failure'),
      ].every(Boolean)
      results.push({ scenario: 'route-count', ok })
    }
  } catch (e) {
    results.push({ scenario: 'fatal', ok: false, error: String(e && e.stack ? e.stack : e).slice(0, 800) })
  } finally {
    if (server) await new Promise((r) => server.close(r))
  }
  const passedChecks = checks.filter((c) => c.ok).length
  const failedChecks = checks.length - passedChecks
  const failedScenarios = results.filter((r) => !r.ok).length
  const passedScenarios = results.length - failedScenarios
  const exit_code = failedChecks > 0 || failedScenarios > 0 ? 1 : 0
  const report = {
    audit_schema: 'data2x.frontend-visual-metrics-selftest/v1',
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    command: commandInfo(process.argv),
    environment: collectEnvironment(null),
    exit_code,
    total: checks.length,
    passed: passedChecks,
    failed: failedChecks,
    scenario_total: results.length,
    scenario_passed: passedScenarios,
    scenario_failed: failedScenarios,
    scenarios: results,
    checks,
    ...sourceReportFields(sourceStart, collectSourceState({ exclude: [OUT] })),
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8')
  console.log(`visual_metrics_selftest: ${passedScenarios}/${results.length} scenarios, ${passedChecks}/${checks.length} checks passed, exit=${exit_code}`)
  for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.scenario}${r.exit !== undefined ? ` exit=${r.exit}` : ''}`)
  console.log('JSON: ' + OUT)
  process.exitCode = exit_code
}

main().catch((e) => { console.error(e); process.exitCode = 2 })
