#!/usr/bin/env node
/**
 * DATA2X 审计基础设施自检（任务书 §6.4 / §1.4 / §1.6）
 *
 * 不是纯函数单测：启动本地临时 HTTP 服务 + Playwright 真实 Chromium 页面，
 * 直接用 scripts/lib/http-audit.mjs 的 createHttpAuditor/buildAllowlistRules 与
 * scripts/lib/clip-audit.mjs 的 collectClippingAudit 做判定，并验证退出码语义。
 *
 * 覆盖：
 *   HTTP  1) 普通 API 500 → 必须失败（exitCode=1 / failures>0）
 *         2) AUTH=off 仅 GET /api/auth/me 401 精确白名单通过；其它 401 / 方法或 query 不匹配 / AUTH=on 均失败
 *         3) API 404 被识别为 api_404 并指明 endpoint；asset_404 与 SPA fallback 缺失分开
 *         4) 真实连接拒绝（关闭端口）与 route.abort('failed') 被记录为 requestfailed 失败
 *         5) 显式 AbortController 取消记录为 canceled，不误报失败；慢请求真实完成不受影响
 *         6) console.error 与 HTTP 响应分别输出：仅 console.error 时 HTTP 无失败；HTTP 500 时 console 同源不重复计
 *         7) QA Doris 不可达白名单只在显式 flag 下生效，并严格匹配 method+path+query+status+响应体原因
 *         8) 测试 fixture 白名单 expected_hits 命中次数校验
 *         9) pageerror 独立记录
 *   CLIP  10) KPI .stat(overflow:hidden)+.glow 装饰溢出 → decorativeOverflow，不算 textClip
 *            11) 窄宽度不换行标题被硬裁切 → hardClip（真实 Range 检测）
 *            12) ellipsis + title / aria-label / 详情入口 → ellipsisWithFullValue；
 *                ellipsis 无完整值、line-clamp 无完整值 → ellipsisNoFullValue
 *            13) 非装饰盒子内容溢出 → boxOverflow
 *            14) 表格局部横向滚动 → tableHScroll（不误报 boxOverflow/textClip）
 *
 * 用法：node scripts/frontend_audit_selftest.mjs [--json=docs/audit/frontend-audit-selftest.json] [--keep-fixtures]
 * 退出码：0 所有自检场景通过；1 有场景失败；2 环境错误。
 */
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import {
  loadPlaywright,
  collectEnvironment,
  collectSourceState,
  sourceReportFields,
  commandInfo,
  EVIDENCE_OUTPUT_EXCLUDES,
} from './lib/audit-meta.mjs';
import { createHttpAuditor, buildAllowlistRules, validateAllowlistRule } from './lib/http-audit.mjs';
import { collectClippingAudit } from './lib/clip-audit.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const OUT = path.resolve(args.json || 'docs/audit/frontend-audit-selftest.json');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const VIEWPORT = { width: 900, height: 700 };

const HTTP_PAGE = `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>audit fixture</title></head>
<body><div id="fixture-ready">http fixture</div><script>window.__fixture = { page: 'http' };</script></body></html>`;

const CLIP_PAGE = `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>clip fixture</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 20px; font: 16px/1.4 sans-serif; color: #111; }
  .stage { width: 720px; }
  .hard-nowrap { width: 150px; white-space: nowrap; overflow: hidden; border: 1px solid #999; margin: 8px 0; }
  .hard-wrap { width: 170px; height: 42px; overflow: hidden; border: 1px solid #999; margin: 8px 0; }
  .ell { width: 160px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border: 1px solid #999; margin: 8px 0; }
  .clamp { width: 170px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; border: 1px solid #999; margin: 8px 0; }
  .stat { position: relative; width: 260px; height: 70px; overflow: hidden; border: 1px solid #999; margin: 8px 0; }
  .stat .glow { position: absolute; left: 200px; top: -10px; width: 300px; height: 200px; pointer-events: none; background: radial-gradient(circle, rgba(0,200,255,.5), transparent 70%); }
  .box-overflow { width: 120px; height: 30px; overflow: hidden; border: 1px solid #999; margin: 8px 0; }
  .box-overflow .real-wide-box { width: 300px; height: 20px; background: #345; }
  .tbl-wrap { width: 240px; overflow-x: auto; border: 1px solid #999; margin: 8px 0; }
  table { border-collapse: collapse; width: 700px; }
  td { white-space: nowrap; padding: 4px 10px; border: 1px solid #ddd; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  a.detail-link { display: block; width: 160px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border: 1px solid #999; margin: 8px 0; color: #111; }
</style></head>
<body><div id="fixture-ready" class="stage">
  <div class="hard-nowrap" id="hard-nowrap">Hard clipped headline that is far too long</div>
  <div class="hard-wrap" id="hard-wrap">Wrapped paragraph line one that overflows the fixed height of the box. Wrapped paragraph line two that overflows the fixed height of the box. Wrapped paragraph line three that overflows the fixed height of the box.</div>
  <div class="ell" id="ell-title" title="Ellipsis title with full value visible on hover">Ellipsis title with full value visible on hover</div>
  <div class="ell" id="ell-aria" aria-label="Ellipsis aria label with full value for screen readers">Ellipsis aria label with full value for screen readers</div>
  <div class="ell" id="ell-nofull">Ellipsis without any full value accessible at all</div>
  <div class="clamp" id="clamp-title" title="Clamp title with full value available and extra words to force more than two lines in this narrow box">Clamp title with full value available and extra words to force more than two lines in this narrow box</div>
  <div class="clamp" id="clamp-nofull">Clamp without any full value available and extra words to force more than two lines in this narrow box</div>
  <a class="detail-link" id="ell-detail" href="#detail">Ellipsis inside detail link with full value on detail page</a>
  <div class="stat" id="stat"><div class="glow"></div><span>KPI value stays visible</span></div>
  <div class="box-overflow" id="box-overflow"><div class="real-wide-box"></div></div>
  <div class="tbl-wrap" id="tbl-wrap"><table><tr><td>column one</td><td>column two</td><td>column three</td><td>column four</td></tr><tr><td>a</td><td>b</td><td>c</td><td>d</td></tr></table></div>
  <span class="sr-only">Screen reader only text must not be flagged</span>
</div></body></html>`;

function startFixtureServer() {
  const log = [];
  const server = http.createServer((req, res) => {
    let u;
    try {
      u = new URL(req.url, 'http://127.0.0.1');
    } catch {
      res.writeHead(400);
      res.end('bad url');
      return;
    }
    log.push({ method: req.method, path: u.pathname + u.search, at: new Date().toISOString() });
    const json = (status, obj, extra = {}) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
      res.end(body);
    };
    const html = (status, body) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (u.pathname === '/fixture/http' || u.pathname === '/spa/any/route') return html(200, HTTP_PAGE);
    if (u.pathname === '/fixture/clip') return html(200, CLIP_PAGE);
    if (u.pathname === '/api/ok') return json(200, { ok: true });
    if (u.pathname === '/api/fixture-500') return json(500, { error: 'fixture: ordinary API 500' });
    if (u.pathname === '/api/auth/me') return json(401, { error: '未登录或会话已过期，请重新登录' });
    if (u.pathname === '/api/other-401') return json(401, { error: 'other unauthorized (not allowlisted)' });
    if (u.pathname === '/api/missing') return json(404, { error: 'not found: fixture api' });
    if (u.pathname === '/assets/missing.js') {
      res.writeHead(404, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end('/* missing asset */');
      return;
    }
    if (u.pathname === '/spa/missing-404') return html(404, '<!doctype html><html><body>fixture document 404</body></html>');
    if (u.pathname === '/api/mv') {
      const db = u.searchParams.get('db');
      const reasonVariant = String(req.headers['x-fixture-reason'] || '');
      if (db === 'SAPDATA' && reasonVariant !== 'other') {
        return json(500, { error: "Driver error: `Client asked for SSL but server does not have this capability'" });
      }
      if (db === 'SAPDATA' && reasonVariant === 'other') return json(500, { error: 'fixture: different 500 reason (must NOT be allowlisted)' });
      return json(500, { error: 'fixture: db=OTHER Doris failure (must NOT be allowlisted)' });
    }
    if (u.pathname === '/api/mv/base') {
      return json(500, { error: "Driver error: `Client asked for SSL but server does not have this capability'" });
    }
    if (u.pathname === '/api/slow') {
      const timer = setTimeout(() => {
        if (res.writableEnded) return;
        try {
          json(200, { ok: true, slow: true });
        } catch {
          /* client aborted */
        }
      }, 1500);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (u.pathname.startsWith('/api/')) return json(404, { error: 'unknown fixture api' });
    return html(404, '<!doctype html><html><body>fixture not found</body></html>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, log }));
  });
}

async function closedPort() {
  const s = net.createServer();
  await new Promise((resolve, reject) => s.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

function summarizeHttp(h) {
  if (!h) return null;
  return {
    totals: h.totals,
    failures: h.failures.map((f) => ({ kind: f.kind, message: f.message, method: f.method, path: f.path, status: f.status, failure: f.failure })),
    warnings: h.warnings,
    http_4xx: h.http_4xx.map((r) => ({ method: r.method, path: r.path, status: r.status, resourceType: r.resourceType, verdict: r.verdict, classification: r.classification, allowlisted: r.allowlisted, reason: r.reason, route: r.route, page: r.page })),
    http_5xx: h.http_5xx.map((r) => ({ method: r.method, path: r.path, status: r.status, resourceType: r.resourceType, verdict: r.verdict, classification: r.classification, allowlisted: r.allowlisted, reason: r.reason, route: r.route, page: r.page })),
    requestfailed: {
      failed: h.requestfailed.failed.map((r) => ({ method: r.method, path: r.path, failure: r.failure, verdict: r.verdict, classification: r.classification, reason: r.reason, route: r.route, page: r.page })),
      canceled: h.requestfailed.canceled.map((r) => ({ method: r.method, path: r.path, failure: r.failure, verdict: r.verdict, classification: r.classification, canceled_reason: r.canceled_reason, explicit_abort: r.explicit_abort, reason: r.reason })),
    },
    allowlist: { rules: h.allowlist.rules.map((r) => ({ id: r.id, kind: r.kind, method: r.method, path: r.path, status: r.status, expected_hits: r.expected_hits, hit_count: r.hit_count, comment: r.comment })), hits: h.allowlist.hits },
    console_errors: h.console_errors.map((c) => ({ text: c.text, verdict: c.verdict, reason: c.reason, path: c.location && c.location.path })),
    page_errors: h.page_errors.map((p) => ({ message: p.message })),
  };
}

function pagePath(page) {
  try {
    const u = new URL(page.url());
    return u.pathname + u.search;
  } catch {
    return '';
  }
}

let pwInfo;
let pw;
let browser;
let BASE = '';
let serverHandle = null;
const scenarios = [];
const allFailures = [];

function makeExpect(checks) {
  return (name, cond, detail = '') => {
    const ok = Boolean(cond);
    checks.push({ name, ok, detail: detail == null ? '' : String(detail).slice(0, 600) });
    if (!ok) allFailures.push(name + (detail ? `: ${String(detail).slice(0, 300)}` : ''));
    return ok;
  };
}

async function runScenario(id, name, opts, fn) {
  const checks = [];
  const expect = makeExpect(checks);
  let httpSummary = null;
  let extra = {};
  let error = null;
  const context = await browser.newContext({
    viewport: VIEWPORT,
    locale: 'zh-CN',
    colorScheme: 'light',
    deviceScaleFactor: 1,
    reducedMotion: 'no-preference',
  });
  const page = await context.newPage();
  const auditor = createHttpAuditor({
    base: BASE,
    name: id,
    allowlist: opts.allowlist ? opts.allowlist() : [],
    authMode: opts.authMode || null,
    qaAllowUnreachableDoris: Boolean(opts.qaAllowUnreachableDoris),
    getContext: () => ({ route: pagePath(page), page: pagePath(page), group: id, viewport: `${VIEWPORT.width}x${VIEWPORT.height}` }),
  });
  await auditor.attach(page);
  try {
    const result = await fn({ page, auditor, expect, context, id });
    extra = result && result.extra ? result.extra : {};
    await auditor.waitForIdle({ quietMs: 250, timeoutMs: 4000 });
    const h = await auditor.finalize();
    httpSummary = summarizeHttp(h);
    if (result && typeof result.afterFinalize === 'function') await result.afterFinalize(h, expect);
    else if (result && result.httpChecks) result.httpChecks(h, expect);
  } catch (e) {
    error = String(e && e.stack ? e.stack : e);
    allFailures.push(`${id}: ${error.slice(0, 400)}`);
    checks.push({ name: 'scenario 未抛异常', ok: false, detail: error.slice(0, 500) });
  } finally {
    auditor.markClosing();
    await context.close();
  }
  const scenario = { id, name, ok: checks.every((c) => c.ok) && !error, checks, http: httpSummary, ...extra };
  if (error) scenario.error = error;
  scenarios.push(scenario);
  const mark = scenario.ok ? 'PASS' : 'FAIL';
  console.log(`${mark} ${id} — ${name} (${checks.filter((c) => c.ok).length}/${checks.length} checks)`);
  if (!scenario.ok) for (const c of checks.filter((x) => !x.ok)) console.log(`     ✗ ${c.name}${c.detail ? ': ' + c.detail : ''}`);
  return scenario;
}

const gotoFixture = async (auditor, page, urlPath) => {
  auditor.markNavigation(BASE + urlPath);
  await page.goto(BASE + urlPath, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('#fixture-ready', { timeout: 10000 });
};

const fetchQuiet = async (page, url, init = null) => {
  return page.evaluate(
    async ({ url, init }) => {
      try {
        const r = await fetch(url, init || undefined);
        await r.text();
        return { status: r.status };
      } catch (e) {
        return { error: String(e && e.message ? e.message : e) };
      }
    },
    { url, init },
  );
};

async function main() {
  const startedAt = new Date().toISOString();
  const sourceExcludes = [...EVIDENCE_OUTPUT_EXCLUDES, OUT];
  const sourceStart = collectSourceState({ exclude: sourceExcludes });
  pwInfo = loadPlaywright();
  pw = pwInfo.pw;
  serverHandle = await startFixtureServer();
  BASE = `http://127.0.0.1:${serverHandle.port}`;

  browser = await pw.chromium.launch({
    headless: true,
    executablePath: existsSync(EDGE) ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1'],
  });
  const browserVersion = browser.version();

  try {
    /* ============================ HTTP 审计 ============================ */

    await runScenario(
      'api-500-default-fail',
      '普通 API 500 必须失败（exitCode=1 / failures>0），且按 route/page 归属',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/fixture-500');
        return {
          httpChecks(h) {
            const f = h.http_5xx.find((r) => r.path === '/api/fixture-500');
            expect('HTTP 500 被记录在 http_5xx（verdict=fail）', !!f && f.verdict === 'fail' && f.status === 500, f && f.reason);
            expect('500 失败进入 failures（kind=http_5xx）', h.failures.some((x) => x.kind === 'http_5xx' && x.status === 500));
            expect('失败带页面归属 route=/fixture/http', !!f && f.route === '/fixture/http' && f.page === '/fixture/http', f && `${f.route} / ${f.page}`);
            expect('按失败数推导退出码 = 1', (h.failures.length ? 1 : 0) === 1, `failures=${h.failures.length}`);
            expect('console 资源日志与 HTTP 500 同源、不重复计 unexpected', h.totals.console_errors_unexpected === 0, JSON.stringify(h.console_errors.map((c) => c.verdict)));
            expect('未命中白名单（allowlisted=0）', h.totals.allowlisted === 0);
          },
        };
      },
    );

    await runScenario(
      'auth-off-me-401-allowlisted',
      'AUTH=off 时仅精确白名单 GET /api/auth/me 401 通过（命中明细可审计）',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/auth/me');
        return {
          httpChecks(h) {
            expect('整个场景 failures=0（退出码 0）', h.failures.length === 0, h.failures.map((x) => x.message).join(' | '));
            expect('401 记录在 http_4xx 且 verdict=allowlisted', h.http_4xx.length === 1 && h.http_4xx[0].status === 401 && h.http_4xx[0].verdict === 'allowlisted');
            expect('命中规则 auth-off-me-401', h.allowlist.hits.length === 1 && h.allowlist.hits[0].rule_id === 'auth-off-me-401', JSON.stringify(h.allowlist.hits.map((x) => x.rule_id)));
            expect('规则 hit_count=1', h.allowlist.rules.find((r) => r.id === 'auth-off-me-401').hit_count === 1);
            expect('浏览器 401 资源日志被解释为 expected（unexpected=0）', h.totals.console_errors_unexpected === 0, JSON.stringify(h.console_errors.map((c) => c.verdict)));
          },
        };
      },
    );

    await runScenario(
      'other-401-fails',
      '其它 401 不自动放行：GET /api/other-401 → 失败',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/other-401');
        return {
          httpChecks(h) {
            expect('other-401 判定 fail（不被 auth-off-me 规则误放行）', h.http_4xx.length === 1 && h.http_4xx[0].verdict === 'fail' && h.http_4xx[0].path === '/api/other-401');
            expect('failures 含 http_401', h.failures.some((x) => x.kind === 'http_401'));
            expect('allowlist hits=0', h.allowlist.hits.length === 0);
          },
        };
      },
    );

    await runScenario(
      'allowlist-method-query-status-exact',
      '白名单精确匹配：POST /api/auth/me 401、GET /api/auth/me?x=1 401 均失败；AUTH=on 不自动放行',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/auth/me', { method: 'POST' });
        await fetchQuiet(page, '/api/auth/me?x=1');
        return {
          httpChecks(h) {
            expect('两条 401 都未被放行（allowlisted=0, failures=2）', h.totals.allowlisted === 0 && h.http_4xx.filter((r) => r.verdict === 'fail').length === 2, JSON.stringify(h.http_4xx.map((r) => `${r.method} ${r.path} ${r.verdict}`)));
            expect('method/query 不匹配原因明确', h.http_4xx.every((r) => !r.allowlisted && /默认失败/.test(r.reason)));
          },
        };
      },
    );

    await runScenario(
      'auth-on-me-401-not-auto-allowed',
      'AUTH=on 环境不自动放行 /api/auth/me 401（未登录态需显式 fixture 规则）',
      { allowlist: () => buildAllowlistRules({ authMode: 'on' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/auth/me');
        return {
          httpChecks(h) {
            expect('AUTH=on 下 allowlist 规则为空', h.allowlist.rules.length === 0);
            expect('401 判定 fail', h.totals.allowlisted === 0 && h.failures.some((x) => x.kind === 'http_401'));
          },
        };
      },
    );

    await runScenario(
      'api-404-classified',
      'API 404 被识别为 api_404 并指明 endpoint（GET /api/missing）',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/missing');
        return {
          httpChecks(h) {
            const r = h.http_4xx.find((x) => x.path === '/api/missing');
            expect('404 被归类 api_404 且 fail', !!r && r.classification === 'api_404' && r.verdict === 'fail', r && r.classification);
            expect('失败明细包含 endpoint（GET /api/missing）', h.failures.some((x) => /GET \/api\/missing/.test(x.message) && x.kind === 'api_404'), h.failures.map((x) => x.message).join(' | '));
          },
        };
      },
    );

    await runScenario(
      'asset-404-and-spa-fallback-distinguished',
      '404 分类区分：SPA 文档 fallback 200 不算错；静态资源 404=asset_404；文档 404=spa_fallback_missing',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/spa/any/route'); // 200 index.html（history fallback 正常）
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              const s = document.createElement('script');
              s.src = '/assets/missing.js';
              s.onload = () => resolve();
              s.onerror = () => resolve();
              document.head.appendChild(s);
            }),
        );
        auditor.markNavigation(BASE + '/spa/missing-404');
        const resp = await page.goto(BASE + '/spa/missing-404', { waitUntil: 'domcontentloaded', timeout: 15000 });
        await page.waitForTimeout(150);
        return {
          extra: { documentStatus: resp ? resp.status() : null },
          httpChecks(h) {
            const asset = h.http_4xx.find((x) => x.path === '/assets/missing.js');
            const doc = h.http_4xx.find((x) => x.path === '/spa/missing-404');
            expect('SPA 正常 history fallback 返回 200，无 404', !h.http_4xx.some((x) => x.path === '/spa/any/route'));
            expect('缺失静态资源归类 asset_404', !!asset && asset.classification === 'asset_404' && asset.verdict === 'fail', asset && asset.classification);
            expect('文档导航 404 归类 spa_fallback_missing', !!doc && doc.classification === 'spa_fallback_missing' && doc.verdict === 'fail', doc && doc.classification);
            expect('不存在 api_404 误分类', !h.http_4xx.some((x) => x.classification === 'api_404'));
          },
        };
      },
    );

    await runScenario(
      'connection-refused-real-failure',
      '真实连接拒绝（关闭端口）被记录为 requestfailed 失败，不当作取消',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        const port = await closedPort();
        await gotoFixture(auditor, page, '/fixture/http');
        const res = await page.evaluate(async (u) => {
          try {
            await fetch(u);
            return 'unexpected-ok';
          } catch (e) {
            return String(e && e.message ? e.message : e);
          }
        }, `http://127.0.0.1:${port}/api/unreachable`);
        await page.waitForTimeout(250);
        return {
          extra: { fetchError: res, closedPort: port },
          httpChecks(h) {
            const rf = h.requestfailed.failed[0];
            const anyRf = h.requestfailed.failed.concat(h.requestfailed.canceled)[0];
            expect('requestfailed 记录 1 条 real failure（非 canceled）', h.requestfailed.failed.length === 1 && h.requestfailed.canceled.length === 0, JSON.stringify(h.requestfailed.failed.map((x) => x.failure)));
            expect('failure 文本为真实网络错误（ERR_CONNECTION_REFUSED/ERR_FAILED 等）', !!rf && /^net::ERR_(CONNECTION_REFUSED|FAILED|ADDRESS_UNREACHABLE|TIMED_OUT)$/.test(rf.failure), rf && rf.failure);
            expect('进入 failures（kind=requestfailed）→ 退出码 1', h.failures.some((x) => x.kind === 'requestfailed') && (h.failures.length ? 1 : 0) === 1);
            expect('记录 URL/method/route、failure 文本', !!anyRf && anyRf.method === 'GET' && /\/api\/unreachable$/.test(anyRf.path) && anyRf.route === '/fixture/http', anyRf && `${anyRf.method} ${anyRf.path} route=${anyRf.route}`);
            expect('console 的 NET 错误与 requestfailed 同源、不重复计 unexpected', h.totals.console_errors_unexpected === 0, JSON.stringify(h.console_errors.map((c) => c.verdict)));
          },
        };
      },
    );

    await runScenario(
      'route-abort-failed-is-failure',
      "route.abort('failed') 注入真实网络失败：记录并失败（不得被 ERR_ABORTED 逻辑吞掉）",
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await page.route('**/api/route-fail', (route) => route.abort('failed'));
        const res = await page.evaluate(async () => {
          try {
            await fetch('/api/route-fail');
            return 'unexpected-ok';
          } catch (e) {
            return String(e && e.message ? e.message : e);
          }
        });
        await page.waitForTimeout(200);
        return {
          extra: { fetchError: res },
          httpChecks(h) {
            const rf = h.requestfailed.failed.find((x) => x.path === '/api/route-fail');
            expect('net::ERR_FAILED 被记为 failed', !!rf && rf.failure === 'net::ERR_FAILED' && rf.verdict === 'failed', rf && rf.failure);
            expect('进入 failures → exitCode 1', h.failures.some((x) => x.kind === 'requestfailed') && (h.failures.length ? 1 : 0) === 1);
          },
        };
      },
    );

    await runScenario(
      'explicit-abort-canceled',
      '显式 AbortController 取消记录为 canceled（explicit_abort），不误报失败',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              const c = new AbortController();
              fetch('/api/slow', { signal: c.signal }).catch(() => {});
              setTimeout(() => c.abort(), 120);
              setTimeout(resolve, 500);
            }),
        );
        await page.waitForTimeout(250);
        return {
          httpChecks(h) {
            const c = h.requestfailed.canceled[0];
            expect('requestfailed.canceled 记录 1 条', h.requestfailed.canceled.length === 1, JSON.stringify(h.requestfailed.canceled.map((x) => x.classification)));
            expect('分类 canceled_explicit_abort（explicit_abort 有证据）', !!c && c.canceled_reason === 'explicit_abort' && c.verdict === 'canceled', c && c.classification);
            expect('该取消不计失败：failures=0 / exitCode 0', h.failures.length === 0 && h.requestfailed.failed.length === 0, h.failures.map((f) => f.message).join(' | '));
            expect('没有真实响应失败', h.totals.failed_responses === 0);
          },
        };
      },
    );

    await runScenario(
      'console-error-separate-from-http',
      'console.error 与 HTTP 分别输出：仅 console.error 时 HTTP 无失败、console 单独失败',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/ok');
        await page.evaluate(() => console.error('AUDIT_FIXTURE_CONSOLE_ONLY_MARKER'));
        await page.waitForTimeout(150);
        return {
          httpChecks(h) {
            expect('HTTP：无 4xx/5xx、无 failed response', h.http_4xx.length === 0 && h.http_5xx.length === 0 && h.totals.failed_responses === 0);
            expect('console：记录 1 条 unexpected 且文本为 fixture marker', h.console_errors.length === 1 && /AUDIT_FIXTURE_CONSOLE_ONLY_MARKER/.test(h.console_errors[0].text) && h.console_errors[0].verdict === 'unexpected', JSON.stringify(h.console_errors.map((c) => c.verdict)));
            expect('failures 仅含 console_error（不产生 http_* 失败）', h.failures.length === 1 && h.failures[0].kind === 'console_error', h.failures.map((f) => f.kind).join(','));
            expect('退出码=1 来自 console 信号', (h.failures.length ? 1 : 0) === 1);
            expect('console_errors 与 http_4xx/http_5xx 是独立字段', Array.isArray(h.console_errors) && Array.isArray(h.http_4xx) && Array.isArray(h.http_5xx));
          },
        };
      },
    );

    await runScenario(
      'qa-doris-allowlist-flag-on',
      'QA Doris 白名单仅显式 flag 生效；精确匹配 method+path+query+status+body 原因；命中可审计',
      { allowlist: () => buildAllowlistRules({ authMode: 'off', qaAllowUnreachableDoris: true }), qaAllowUnreachableDoris: true },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/mv?db=SAPDATA'); // 命中 qa-doris-mv-list
        await fetchQuiet(page, '/api/mv/base'); // 命中 qa-doris-mv-base
        await fetchQuiet(page, '/api/mv?db=OTHER'); // query 不匹配 → fail
        await fetchQuiet(page, '/api/mv?db=SAPDATA', { headers: { 'x-fixture-reason': 'other' } }); // 响应体原因不匹配 → fail
        return {
          httpChecks(h) {
            const allow = h.http_5xx.filter((r) => r.allowlisted);
            const fail = h.http_5xx.filter((r) => r.verdict === 'fail');
            expect('2 条精确命中白名单（mv?db=SAPDATA、mv/base）', allow.length === 2 && allow.every((r) => r.allowlisted), JSON.stringify(allow.map((r) => r.path)));
            expect('2 条不匹配（db=OTHER、错误响应体原因）仍失败', fail.length === 2, JSON.stringify(fail.map((r) => `${r.path} ${r.body_excerpt}`)));
            expect('allowlist hits 可审计（含 rule_id/route/status）', h.allowlist.hits.length === 2 && h.allowlist.hits.every((x) => x.rule_id && x.route === '/fixture/http' && x.status === 500), JSON.stringify(h.allowlist.hits.map((x) => x.rule_id)));
            expect('白名单规则 hit_count 分别为 1', h.allowlist.rules.find((r) => r.id === 'qa-doris-mv-list').hit_count === 1 && h.allowlist.rules.find((r) => r.id === 'qa-doris-mv-base').hit_count === 1);
            expect('failures 仅 2 条不匹配的 5xx', h.failures.length === 2 && h.failures.every((f) => f.kind === 'http_5xx'), h.failures.map((f) => f.message).join(' | '));
          },
        };
      },
    );

    await runScenario(
      'qa-doris-allowlist-flag-off',
      '未传 --qa-allow-unreachable-doris 时，同样的 Doris 500 全部失败',
      { allowlist: () => buildAllowlistRules({ authMode: 'off', qaAllowUnreachableDoris: false }), qaAllowUnreachableDoris: false },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/mv?db=SAPDATA');
        await fetchQuiet(page, '/api/mv/base');
        return {
          httpChecks(h) {
            expect('未启用 QA flag：allowlisted=0', h.totals.allowlisted === 0);
            expect('两条 500 均 fail → failures=2', h.http_5xx.length === 2 && h.http_5xx.every((r) => r.verdict === 'fail') && h.failures.filter((f) => f.kind === 'http_5xx').length === 2);
            expect('规则未出现在 allowlist.rules', h.allowlist.rules.every((r) => r.kind !== 'qa_unreachable_doris'));
          },
        };
      },
    );

    await runScenario(
      'fixture-allowlist-expected-hits',
      '测试 fixture 白名单带 expected_hits：命中 1 次通过；命中次数不符即失败（防白名单吞掉更多错误）',
      {
        allowlist: () =>
          buildAllowlistRules({
            authMode: 'off',
            extra: [
              validateAllowlistRule({
                id: 'selftest-fixture-500-once',
                kind: 'test_fixture',
                method: 'GET',
                path: '/api/fixture-500',
                query: {},
                status: 500,
                bodyIncludes: 'fixture: ordinary API 500',
                expected_hits: 1,
                comment: 'selftest: 精确 fixture 500 白名单，预期恰好命中 1 次',
              }),
            ],
          }),
      },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await fetchQuiet(page, '/api/fixture-500');
        await fetchQuiet(page, '/api/fixture-500'); // 第二次：仍被 allow 但超出 expected_hits → 期望次数失败
        return {
          httpChecks(h) {
            expect('两条都按规则 allowlisted（命中 2 次）', h.totals.allowlisted === 2 && h.allowlist.hits.filter((x) => x.rule_id === 'selftest-fixture-500-once').length === 2);
            expect('expected_hits=1 但实际 2 → allowlist_expectation 失败', h.failures.some((f) => f.kind === 'allowlist_expectation' && /selftest-fixture-500-once/.test(f.message)), h.failures.map((f) => f.kind).join(','));
          },
        };
      },
    );

    await runScenario(
      'pageerror-independent',
      'pageerror 独立记录（http.page_errors），不被当作 HTTP/console 失败重复计',
      { allowlist: () => buildAllowlistRules({ authMode: 'off' }) },
      async ({ page, auditor, expect }) => {
        await gotoFixture(auditor, page, '/fixture/http');
        await page.evaluate(() => setTimeout(() => { throw new Error('AUDIT_FIXTURE_PAGE_ERROR_MARKER'); }, 0));
        await page.waitForTimeout(250);
        return {
          httpChecks(h) {
            expect('page_errors 记录 1 条（含 marker）', h.page_errors.length === 1 && /AUDIT_FIXTURE_PAGE_ERROR_MARKER/.test(h.page_errors[0].message || h.page_errors[0].stack || ''), JSON.stringify(h.page_errors.map((p) => p.message)));
            expect('http.failures 不包含 page_error（由脚本原 GLOBAL-1 断言负责）', h.failures.every((f) => f.kind !== 'page_error'));
          },
        };
      },
    );

    /* ============================ 裁切分类 ============================ */

    await runScenario('clip-fixture', '裁切 fixture：装饰溢出不计文字裁切；硬裁切/ellipsis/boxOverflow/tableHScroll 正确分类', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/clip');
      const clip = await page.evaluate(collectClippingAudit);
      const byClass = (c) => clip.textClip.filter((x) => x.classification === c);
      expect('KPI .stat + .glow：记入 decorativeOverflow，不计 textClip', clip.decorativeOverflowCount === 1 && /stat/.test(clip.decorativeOverflow[0].el) && !clip.textClip.some((x) => /stat|glow/.test(x.el)), JSON.stringify(clip.decorativeOverflow.map((x) => x.el)));
      expect('KPI 内真实文字未被误报裁切', !clip.textClip.some((x) => /KPI value stays visible/.test(x.text)));
      expect('硬裁切 hardClip=2（nowrap + 固定高度 wrap）', clip.hardClipCount === 2 && byClass('hardClip').length === 2, JSON.stringify(byClass('hardClip').map((x) => x.el)));
      expect('ellipsis 有完整值=4（title、aria-label、clamp title、详情入口）', clip.ellipsisWithFullValueCount === 4, JSON.stringify(byClass('ellipsisWithFullValue').map((x) => [x.el, x.fullValueVia])));
      const vias = new Set(byClass('ellipsisWithFullValue').map((x) => x.fullValueVia));
      expect('ellipsisWithFullValue 识别 title / aria-label / detail-entry 三种入口', vias.has('title') && vias.has('aria-label') && vias.has('detail-entry'), JSON.stringify([...vias]));
      expect('ellipsis 无完整值=2（普通 ellipsis + line-clamp 无 title）', clip.ellipsisNoFullValueCount === 2 && byClass('ellipsisNoFullValue').every((x) => x.fullValueVia === null), JSON.stringify(byClass('ellipsisNoFullValue').map((x) => x.el)));
      expect('total textClip = 8（2 hard + 4 with + 2 nofull）', clip.textClipCount === 8, `textClipCount=${clip.textClipCount}`);
      expect('非装饰真实子元素内容溢出 → boxOverflow=1（.box-overflow）', clip.boxOverflowCount === 1 && /box-overflow/.test(clip.boxOverflow[0].el), JSON.stringify(clip.boxOverflow.map((x) => x.el)));
      expect('表格局部横向滚动 → tableHScroll=1（.tbl-wrap），不误报 boxOverflow', clip.tableHScrollCount === 1 && /tbl-wrap/.test(clip.tableHScroll[0].el) && clip.hScrollOtherCount === 0, JSON.stringify(clip.tableHScroll.map((x) => x.el)));
      expect('sr-only 文本不被误报裁切', !clip.textClip.some((x) => /Screen reader only/.test(x.text)));
      // 按报告级门禁模拟：hardClip / ellipsisNoFullValue / boxOverflow 任一 > 0 即 fail
      const gateFail = clip.hardClipCount > 0 || clip.ellipsisNoFullValueCount > 0 || clip.boxOverflowCount > 0;
      expect('该 fixture 触发门禁失败（证明真实裁切不会静默通过）', gateFail === true);
      return { extra: { clip: { counts: { textClip: clip.textClipCount, hardClip: clip.hardClipCount, ellipsisWithFullValue: clip.ellipsisWithFullValueCount, ellipsisNoFullValue: clip.ellipsisNoFullValueCount, boxOverflow: clip.boxOverflowCount, tableHScroll: clip.tableHScrollCount, decorativeOverflow: clip.decorativeOverflowCount }, scanned: clip.scanned, samples: { hardClip: clip.hardClip.map((x) => ({ el: x.el, text: x.text })), ellipsisWithFullValue: clip.ellipsisWithFullValue.map((x) => ({ el: x.el, via: x.fullValueVia })), ellipsisNoFullValue: clip.ellipsisNoFullValue.map((x) => ({ el: x.el, text: x.text })), decorativeOverflow: clip.decorativeOverflow.map((x) => ({ el: x.el, reason: x.reason })), tableHScroll: clip.tableHScroll.map((x) => ({ el: x.el, scrollWidth: x.scrollWidth, clientWidth: x.clientWidth })) } } } };
    });

    // 该场景没有 HTTP 失败（fixture 页仅 200）；用 HTTP 门禁模拟确认无失败。
    await runScenario('clean-pages-http-pass', '干净 fixture 页面（200）通过：HTTP 门禁 failures=0、exitCode=0，无 cancellation 误报', { allowlist: () => buildAllowlistRules({ authMode: 'off' }) }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/http');
      await fetchQuiet(page, '/api/ok');
      return {
        httpChecks(h) {
          expect('clean 页面 HTTP 4xx/5xx=0、failed=0、failures=0', h.http_4xx.length === 0 && h.http_5xx.length === 0 && h.failures.length === 0, h.failures.map((f) => f.message).join(' | '));
          expect('无 requestfailed 误报（含导航）', h.requestfailed.total === 0);
          expect('exitCode 推导 0', (h.failures.length ? 1 : 0) === 0);
        },
      };
    });
  } finally {
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
    if (serverHandle) await new Promise((resolve) => serverHandle.server.close(resolve));
  }

  const sourceEnd = collectSourceState({ exclude: sourceExcludes });
  const sourceFields = sourceReportFields(sourceStart, sourceEnd);
  const checks = scenarios.flatMap((s) => s.checks);
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const scenarioFailed = scenarios.filter((s) => !s.ok).length;
  const exitCode = failed || scenarioFailed || allFailures.length ? 1 : 0;
  const report = {
    audit_schema: 'data2x.frontend-audit-selftest/v1',
    description: '真实 Playwright + 本地临时 HTTP fixture，直接调用 scripts/lib/http-audit.mjs / clip-audit.mjs 的审计判定函数',
    generatedAt: new Date().toISOString(),
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    command: commandInfo(process.argv),
    environment: {
      ...collectEnvironment(pwInfo),
      browser: { name: 'chromium', version: browserVersion, executable: existsSync(EDGE) ? EDGE : 'playwright-default', headless: true },
      context: { viewport: VIEWPORT, locale: 'zh-CN', color_scheme: 'light', device_scale_factor: 1 },
    },
    fixture_server: { base: BASE, requests_served: serverHandle ? serverHandle.log.length : null },
    exit_code: exitCode,
    total: checks.length,
    passed,
    failed,
    scenario_total: scenarios.length,
    scenario_passed: scenarios.filter((s) => s.ok).length,
    scenario_failed: scenarioFailed,
    failures: allFailures,
    scenarios,
    ...sourceFields,
    source_stable: sourceFields.source_stable,
  };
  report.summary = {
    total: checks.length,
    passed,
    failed,
    scenario_total: scenarios.length,
    scenario_passed: report.scenario_passed,
    scenario_failed: scenarioFailed,
    ok: exitCode === 0,
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(`\nfrontend_audit_selftest: ${report.scenario_passed}/${report.scenario_total} scenarios passed, ${passed}/${checks.length} checks passed, ${failed} failed, exit=${exitCode}`);
  console.log('JSON: ' + OUT);
  if (allFailures.length) {
    console.log('FAILURES:');
    for (const f of allFailures.slice(0, 30)) console.log(' - ' + f);
  }
  process.exitCode = exitCode;
}

main().catch((e) => {
  console.error('frontend_audit_selftest fatal:', e);
  process.exitCode = 2;
});
