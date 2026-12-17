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
 *   CARDS 15) Round 5 §9.3：`.stat.err` inline 半透明徽标不归 content card，改为对比度/可见性/边界检查
 *            16) 透明 `.card` 仍 fail；glassy `.card` 仍 fail
 *            17) card 内嵌 badge 不覆盖父 card（opaque 父通过；transparent 父仍被标）
 *            18) transparent `.panel/.subpanel/.content-section/.modal/.modal-content/.jobcard/.gcard/
 *                div.stat(content)` 仍 fail
 *            19) pill / toast / tooltip / chrome glass sheet 不触发 card 规则
 *            20) 低对比度 / 低 opacity / 被裁切 / 越界 inline badge → inlineBadgeIssues → fail
 *   RECORDS 21) Round 6 §7：assertion records schema（稳定 id / ok / observed / expected / scope）；
 *                独立重算 total/passed/failed；falsy observed/expected 保留；重复 base id ~2 后缀唯一
 *            22) 篡改检测：翻转 ok、删除 record 保留旧 total、重复 id、缺 observed/expected、
 *                failures 与 record.message 不一致、ok 非 boolean、非派生 id、exit_code 矛盾 → 均被检出
 *            23) 可选 `--audit-json=<round6-final.json>`：对真实 producer 输出独立校验 records 并重算 summary
 *
 * 用法：node scripts/frontend_audit_selftest.mjs [--json=docs/audit/frontend-audit-selftest.json] [--keep-fixtures]
 * 退出码：0 所有自检场景通过；1 有场景失败；2 环境错误。
 */
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import { collectCardAudit } from './lib/audit-cards.mjs';
import {
  ASSERTION_RECORDS_SCHEMA,
  createAssertionRecorder,
  summarizeAssertionRecords,
  validateAssertionRecords,
  stableAssertionId,
  routePathOf,
} from './lib/audit-records.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const OUT = path.resolve(args.json || 'docs/audit/frontend-audit-selftest.json');
// 可选：--audit-json=docs/audit/frontend-audit-round6-final.json → 追加“真实 producer 输出 records 独立校验”场景。
const AUDIT_JSON = args['audit-json'] ? path.resolve(args['audit-json']) : null;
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

/* ── Round 5 AUDIT-01 内容面 / inline badge fixtures（§9.3 正负向）────────────────────────
 * 用独立 DOM/CSS（不依赖产品页面现状）。颜色/材质遵循：
 *   - 内容面：不透明实色或 alpha=1 的 gradient；chrome `.sheet/.overlay` 可玻璃、不是内容卡；
 *   - `.stat` 徽标：Jobs `.hero-stats > span.stat` 的胶囊形态（26px 高、999px 圆角、半透明 tint）。
 */
const CARDS_POSITIVE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>cards positive fixture</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 20px; font: 14px/1.4 sans-serif; color: #111; background: #eef2f8; }
  .card { background: linear-gradient(180deg, #ffffff, #f8fafd); border: 1px solid #d9e0ec; border-radius: 20px; padding: 14px 16px; margin: 0 0 10px; }
  .panel { background: linear-gradient(180deg, #ffffff, #f7f9fd); border: 1px solid #d9e0ec; border-radius: 16px; padding: 12px; margin: 0 0 10px; }
  .subpanel { background: #f7f9fd; border: 1px solid #dde3ee; border-radius: 12px; padding: 10px; margin: 0 0 10px; }
  .content-section { background: #ffffff; border: 1px solid #dde3ee; border-radius: 12px; padding: 10px; margin: 0 0 10px; }
  .modal { background: #ffffff; border: 1px solid #dde3ee; border-radius: 16px; padding: 10px; margin: 0 0 10px; }
  .modal-content { background: #f7f9fd; border-radius: 12px; padding: 10px; }
  .jobcard, .gcard { background: #ffffff; border: 1px solid #d9e0ec; border-radius: 16px; padding: 10px 12px; margin: 0 0 10px; }
  .stat { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px; border-radius: 999px; background: #f7f9fd; color: #374151; white-space: nowrap; font-size: 12px; }
  .hero-stats { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .stat.err { background: rgba(255, 59, 48, 0.1); color: #a3243a; }
  .stat.run { background: rgba(37, 99, 235, 0.1); color: #1d4ed8; }
  .content-stat { display: block; height: auto; border-radius: 20px; padding: 14px 16px; background: linear-gradient(180deg, #ffffff, #f5f9ff); color: #111; }
  .pill { display: inline-flex; align-items: center; height: 22px; padding: 0 9px; border-radius: 999px; background: rgba(15, 157, 104, 0.1); color: #0f6b49; font-size: 12px; }
  .tag { display: inline-block; padding: 0 6px; }
  .sf-toast { display: inline-block; padding: 6px 10px; border-radius: 999px; background: rgba(255, 255, 255, 0.5); backdrop-filter: blur(8px); }
  .tt-drop { display: inline-block; padding: 6px 10px; border-radius: 10px; background: rgba(255, 255, 255, 0.4); backdrop-filter: blur(6px); }
  .tooltip { display: inline-block; padding: 4px 8px; }
  .overlay { background: rgba(16, 24, 42, 0.34); padding: 8px; border-radius: 12px; margin: 0 0 10px; }
  .sheet { display: inline-block; padding: 10px 12px; border-radius: 16px; background: linear-gradient(180deg, rgba(255,255,255,0.88), rgba(255,255,255,0.76)); backdrop-filter: blur(12px); }
</style></head>
<body><div id="fixture-ready">
  <section class="card jobs-hero" id="pos-hero">
    <strong>Jobs</strong>
    <div class="hero-stats" id="pos-hero-stats" aria-label="任务统计">
      <span class="stat" id="pos-stat">12 个任务</span>
      <span class="stat err" id="pos-stat-err"><span class="dot"></span>5 最近失败</span>
      <span class="stat run" id="pos-stat-run">1 运行中</span>
    </div>
  </section>
  <section class="card" id="pos-card">opaque content card</section>
  <div class="panel" id="pos-panel">opaque panel</div>
  <div class="subpanel" id="pos-subpanel">opaque subpanel</div>
  <div class="content-section" id="pos-section">opaque content section</div>
  <section class="modal" id="pos-modal"><div class="modal-content" id="pos-modal-content">opaque modal content</div></section>
  <div class="jobcard" id="pos-jobcard">opaque jobcard</div>
  <article class="gcard" id="pos-gcard">opaque gcard</article>
  <div class="stat content-stat" id="pos-stat-card">opaque content stat (div.stat)</div>
  <span class="pill" id="pos-pill">ok</span>
  <span class="tag" id="pos-tag">tag</span>
  <span class="sf-toast" id="pos-toast" role="status">toast</span>
  <div class="tt-drop" id="pos-ttdrop" role="tooltip">tooltip (tt-drop)</div>
  <div class="tooltip" id="pos-tooltip" role="tooltip">tooltip (generic)</div>
  <div class="overlay" id="pos-overlay"><div class="sheet" id="pos-sheet">chrome glass sheet (allowed chrome)</div></div>
</div></body></html>`;

const CARDS_NEGATIVE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>cards negative fixture</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 20px; font: 14px/1.4 sans-serif; color: #111; background: #eef2f8; }
  .card { background: linear-gradient(180deg, #ffffff, #f8fafd); border: 1px solid #d9e0ec; border-radius: 20px; padding: 14px 16px; margin: 0 0 10px; }
  .panel { background: linear-gradient(180deg, #ffffff, #f7f9fd); border: 1px solid #d9e0ec; border-radius: 16px; padding: 12px; margin: 0 0 10px; }
  .subpanel { background: #f7f9fd; border: 1px solid #dde3ee; border-radius: 12px; padding: 10px; margin: 0 0 10px; }
  .content-section { background: #ffffff; border: 1px solid #dde3ee; border-radius: 12px; padding: 10px; margin: 0 0 10px; }
  .modal { background: #ffffff; border: 1px solid #dde3ee; border-radius: 16px; padding: 10px; margin: 0 0 10px; }
  .modal-content { background: #f7f9fd; border-radius: 12px; padding: 10px; }
  .jobcard, .gcard { background: #ffffff; border: 1px solid #d9e0ec; border-radius: 16px; padding: 10px 12px; margin: 0 0 10px; }
  .stat { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px; border-radius: 999px; background: #f7f9fd; color: #374151; white-space: nowrap; font-size: 12px; }
  .hero-stats { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .stat.err { background: rgba(255, 59, 48, 0.1); color: #a3243a; }
  .content-stat { display: block; height: auto; border-radius: 20px; padding: 14px 16px; background: #ffffff; color: #111; }
  .pill { display: inline-flex; align-items: center; height: 22px; padding: 0 9px; border-radius: 999px; background: rgba(15, 157, 104, 0.1); color: #0f6b49; font-size: 12px; }
  .tag { display: inline-block; padding: 0 6px; }
  .sf-toast { display: inline-block; padding: 6px 10px; border-radius: 999px; }
  .tt-drop { display: inline-block; padding: 6px 10px; border-radius: 10px; }
  .tooltip { display: inline-block; padding: 4px 8px; }
  .sheet { display: inline-block; padding: 10px 12px; border-radius: 16px; }
</style></head>
<body><div id="fixture-ready">
  <section class="card" id="neg-card-transparent" style="background: transparent; background-image: none">transparent .card</section>
  <section class="card" id="neg-card-glassy" style="backdrop-filter: blur(8px)">glassy .card (opaque bg but backdrop-filter)</section>
  <section class="card" id="echo-opaque-card-with-badge">opaque card + badge <span class="stat err" id="echo-card-badge">5 最近失败</span></section>
  <section class="card" id="neg-card-with-badge" style="background: transparent; background-image: none">transparent card + badge <span class="stat err" id="neg-card-badge">7 最近失败</span></section>
  <div class="panel" id="neg-panel" style="background: transparent; background-image: none">transparent .panel</div>
  <div class="subpanel" id="neg-subpanel" style="background: transparent; background-image: none">transparent .subpanel</div>
  <div class="content-section" id="neg-section" style="background: transparent; background-image: none">transparent .content-section</div>
  <div class="modal" id="neg-modal" style="background: transparent; background-image: none">transparent .modal</div>
  <div class="modal-content" id="neg-modal-content" style="background: transparent; background-image: none">transparent .modal-content</div>
  <div class="jobcard" id="neg-jobcard" style="background: transparent; background-image: none">transparent .jobcard</div>
  <article class="gcard" id="neg-gcard" style="background: transparent; background-image: none">transparent .gcard</article>
  <div class="stat content-stat" id="neg-stat-card" style="background: transparent; background-image: none">transparent div.stat content card</div>
  <span class="pill" id="neg-pill" style="background: transparent; backdrop-filter: blur(6px)">pill</span>
  <span class="tag" id="neg-tag" style="background: transparent">tag</span>
  <span class="sf-toast" id="neg-toast" style="background: transparent; backdrop-filter: blur(8px)">toast</span>
  <div class="tt-drop" id="neg-tooltip" role="tooltip" style="background: transparent; backdrop-filter: blur(8px)">tooltip</div>
  <div class="tooltip" id="neg-tooltip2" role="tooltip" style="background: transparent">tooltip2</div>
  <div class="sheet" id="neg-sheet" style="background: rgba(255,255,255,.7); backdrop-filter: blur(10px)">chrome sheet (allowed chrome glass)</div>
  <section class="card" id="neg-badge-stage">
    <div class="hero-stats" id="neg-hero-stats">
      <span class="stat err" id="neg-badge-ok">3 最近失败</span>
      <span class="stat" id="neg-badge-lowcontrast" style="background: #f7f9fd; color: #f5f5f5">低对比度徽标</span>
      <span class="stat" id="neg-badge-opacity" style="background: #f7f9fd; color: #374151; opacity: .35">低透明度徽标</span>
      <span class="stat" id="neg-badge-clipped" style="background: #f7f9fd; color: #374151; max-width: 70px; overflow: hidden; white-space: nowrap">被裁切的长徽标文字内容很多很多</span>
      <span class="stat" id="neg-badge-outside" style="position: relative; left: 880px; background: #f7f9fd; color: #374151">越界徽标</span>
    </div>
  </section>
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
    if (u.pathname === '/fixture/cards-positive') return html(200, CARDS_POSITIVE_PAGE);
    if (u.pathname === '/fixture/cards-negative') return html(200, CARDS_NEGATIVE_PAGE);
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
    /* ==================== 内容面 / inline badge（Round 5 §9.3） ==================== */

    await runScenario('card-audit-positive', '正向 fixture：.stat.err 半透明 inline 徽标不误报；不透明 card/panel/modal/section/list card/content stat 全通过；非卡元素不触发 card 规则', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/cards-positive');
      const ca = await page.evaluate(collectCardAudit);
      const contentEls = ca.contentSurfaces.map((s) => s.el);
      const badgeOf = (id) => ca.inlineBadges.find((b) => b.el.includes('#' + id));
      expect('正向：0 个透明内容面 + 0 个 glassy 内容面', ca.transparentCardCount === 0 && ca.glassyCards.length === 0, JSON.stringify({ t: ca.transparentCards, g: ca.glassyCards }));
      expect(
        '正向：识别 10 个内容面（content_card2 / content_panel2 / content_section1 / content_modal2 / list_card2 / content_stat1）',
        ca.contentSurfaceCount === 10 && ca.contentSurfaceKinds.content_card === 2 && ca.contentSurfaceKinds.content_panel === 2 && ca.contentSurfaceKinds.content_section === 1 && ca.contentSurfaceKinds.content_modal === 2 && ca.contentSurfaceKinds.list_card === 2 && ca.contentSurfaceKinds.content_stat === 1,
        JSON.stringify(ca.contentSurfaceKinds),
      );
      expect(
        '`.stat.err` inline 徽标不在 content surfaces（不再被当内容卡）；同时被归类 inline badge',
        !contentEls.some((x) => x.includes('stat err') || x.includes('pos-stat-err')) && ca.inlineBadges.some((b) => b.cls === 'stat err' && b.el.includes('#pos-stat-err')),
        JSON.stringify(contentEls.filter((x) => x.includes('stat'))),
      );
      const errBadge = badgeOf('pos-stat-err');
      expect(
        '`.stat.err` 半透明徽标通过对比度/可见性/边界检查（不要求不透明）',
        !!errBadge && errBadge.issues.length === 0 && errBadge.contrast >= 4.5 && errBadge.opacity === 1 && errBadge.in_viewport_x && errBadge.in_parent && errBadge.clipped === false,
        JSON.stringify(errBadge),
      );
      expect('3 个 hero-stats inline badge 全部 pass（inlineBadgeIssueCount=0）', ca.inlineBadgeCount === 3 && ca.inlineBadgeIssueCount === 0 && ca.inlineBadges.every((b) => b.issues.length === 0), JSON.stringify(ca.inlineBadges.map((b) => ({ el: b.el, ratio: b.contrast, issues: b.issues }))));
      const allSurfaceEls = ca.contentSurfaces.map((s) => s.el).join(' | ');
      expect(
        'pill/tag/toast/tooltip/chrome sheet 不在 content surfaces（透明/玻璃不触发 card 规则）',
        ['pos-pill', 'pos-tag', 'pos-toast', 'pos-ttdrop', 'pos-tooltip', 'pos-sheet', 'pos-overlay'].every((id) => !allSurfaceEls.includes('#' + id)),
        allSurfaceEls.slice(0, 200),
      );
      expect('excludedNonCards 统计到 pill/tag/toast/tooltip/chrome', ca.excludedNonCards.pill >= 1 && ca.excludedNonCards.tag >= 1 && ca.excludedNonCards.toast >= 1 && ca.excludedNonCards.tooltip >= 2 && ca.excludedNonCards.chrome >= 2, JSON.stringify(ca.excludedNonCards));
      const gateFail = ca.transparentCardCount > 0 || ca.glassyCards.length > 0 || ca.inlineBadgeIssueCount > 0;
      expect('正向 fixture 门禁结果 = 0 failures（exit 0）', gateFail === false);
      return {
        extra: {
          cardAudit: {
            counts: { content: ca.contentSurfaceCount, kinds: ca.contentSurfaceKinds, transparent: ca.transparentCardCount, glassy: ca.glassyCards.length, inlineBadges: ca.inlineBadgeCount, inlineBadgeIssues: ca.inlineBadgeIssueCount },
            badges: ca.inlineBadges.map((b) => ({ el: b.el, text: b.text, contrast: b.contrast, need: b.need, opacity: b.opacity, issues: b.issues })),
            excludedNonCards: ca.excludedNonCards,
          },
        },
      };
    });

    await runScenario('card-audit-transparent-card-fails', '负向：透明 .card 仍被 transparentCards 捕获；glassy .card 仍被 glassyCards 捕获 → 原有不透明/无 backdrop-filter 断言仍 fail', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/cards-negative');
      const ca = await page.evaluate(collectCardAudit);
      const tEls = ca.transparentCards.map((x) => x.el);
      const glassEls = ca.contentSurfaces.filter((s) => s.glassy).map((s) => s.el);
      expect('透明 .card 仍在 transparentCards（kind=content_card）', ca.transparentCards.some((x) => x.el.includes('#neg-card-transparent') && x.kind === 'content_card'), JSON.stringify(tEls));
      expect('glassy .card 仍在 glassyCards（backdrop-filter）', glassEls.some((x) => x.includes('#neg-card-glassy')) && ca.glassyCardDetails.some((x) => x.el.includes('#neg-card-glassy')), JSON.stringify(glassEls));
      expect('原「内容卡非不透明」门禁对负向 fixture 会 fail（transparentCardCount>0）', ca.transparentCardCount > 0 && ca.transparentCards.length > 0);
      expect('原「backdrop-filter」门禁对负向 fixture 会 fail（glassyCards>0）', ca.glassyCards.length > 0);
      return { extra: { negative: { transparentEls: tEls, glassyEls: glassEls } } };
    });

    await runScenario('card-audit-nested-badge-independent', '负向：card 内嵌 badge 不覆盖父 card 判定（opaque 父通过；transparent 父仍被标；badge 自身不进 content surfaces）', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/cards-negative');
      const ca = await page.evaluate(collectCardAudit);
      const tEls = ca.transparentCards.map((x) => x.el);
      const allEls = ca.contentSurfaces.map((s) => s.el);
      expect('opaque card + 半透明 badge：父 card 仍通过（不在 transparentCards，仍在 content surfaces）', !tEls.some((x) => x.includes('#echo-opaque-card-with-badge')) && allEls.some((x) => x.includes('#echo-opaque-card-with-badge')), JSON.stringify(tEls));
      expect('card 内嵌 badge（#echo-card-badge / #neg-card-badge）被归类 inline badge 且不在 content surfaces', ['echo-card-badge', 'neg-card-badge'].every((id) => ca.inlineBadges.some((b) => b.el.includes('#' + id)) && !allEls.some((x) => x.includes('#' + id))), JSON.stringify(allEls.filter((x) => x.includes('badge'))));
      expect('transparent card 内嵌 badge 不掩盖父 card：父仍进 transparentCards（kind=content_card）', ca.transparentCards.some((x) => x.el.includes('#neg-card-with-badge') && x.kind === 'content_card'), JSON.stringify(tEls.filter((x) => x.includes('card'))));
      expect('transparent card 仍在 content surfaces 中（独立判定，不被 badge 替代）', allEls.some((x) => x.includes('#neg-card-with-badge')));
    });

    await runScenario('card-audit-noncard-exclusions', '负向：透明/玻璃 pill、tag、toast、tooltip、chrome sheet 不触发 card 规则（不在 content / transparent / glassy 列表）', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/cards-negative');
      const ca = await page.evaluate(collectCardAudit);
      const ids = ['neg-pill', 'neg-tag', 'neg-toast', 'neg-tooltip', 'neg-tooltip2', 'neg-sheet'];
      const tEls = ca.transparentCards.map((x) => x.el);
      const glassEls = ca.contentSurfaces.filter((s) => s.glassy).map((s) => s.el);
      const allEls = ca.contentSurfaces.map((s) => s.el);
      expect('6 个非卡元素均不在 content surfaces', ids.every((id) => !allEls.some((x) => x.includes('#' + id))), JSON.stringify(allEls.filter((x) => ids.some((id) => x.includes('#' + id)))));
      expect('非卡元素不在 transparentCards / glassyCards', ids.every((id) => !tEls.some((x) => x.includes('#' + id)) && !glassEls.some((x) => x.includes('#' + id))), JSON.stringify({ t: tEls, g: glassEls }));
      expect('excludedNonCards 记录 pill/tag/toast/tooltip/chrome', ca.excludedNonCards.pill >= 1 && ca.excludedNonCards.tag >= 1 && ca.excludedNonCards.toast >= 1 && ca.excludedNonCards.tooltip >= 2 && ca.excludedNonCards.chrome >= 1, JSON.stringify(ca.excludedNonCards));
      expect('透明/玻璃非卡元素没有扩大 transparentCardCount（仍=10：2 card + 8 其它内容面）', ca.transparentCardCount === 10, `transparentCardCount=${ca.transparentCardCount}`);
    });

    await runScenario('card-audit-transparent-panel-modal-section-fails', '负向：透明 .panel/.subpanel/.content-section/.modal/.modal-content/.jobcard/.gcard/非 inline div.stat 仍进 transparentCards → 真实内容面断言仍 fail', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/cards-negative');
      const ca = await page.evaluate(collectCardAudit);
      const expected = [
        ['neg-panel', 'content_panel'],
        ['neg-subpanel', 'content_panel'],
        ['neg-section', 'content_section'],
        ['neg-modal', 'content_modal'],
        ['neg-modal-content', 'content_modal'],
        ['neg-jobcard', 'list_card'],
        ['neg-gcard', 'list_card'],
        ['neg-stat-card', 'content_stat'],
      ];
      for (const [id, kind] of expected) {
        expect(`透明 #${id} 仍被标 transparent（kind=${kind}）`, ca.transparentCards.some((x) => x.el.includes('#' + id) && x.kind === kind), JSON.stringify(ca.transparentCards.filter((x) => x.el.includes('#' + id))));
      }
      expect('transparentCardCount=10（2 个 .card + 8 个上述内容面）', ca.transparentCardCount === 10, `transparentCardCount=${ca.transparentCardCount}`);
      expect('非 inline 的 div.stat 仍作为 content_stat 受检（未随 inline badge 一起被豁免）', ca.contentSurfaceKinds.content_stat === 1 && ca.transparentCards.some((x) => x.el.includes('#neg-stat-card') && x.kind === 'content_stat'));
    });

    await runScenario('card-audit-inline-badge-issues', '负向：inline badge 低对比度 / 低 opacity / 被裁切 / 越界 → inlineBadgeIssues 非空并使新增 inline badge 断言 fail', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/cards-negative');
      const ca = await page.evaluate(collectCardAudit);
      const issueOf = (id) => ca.inlineBadgeIssues.find((b) => b.el.includes('#' + id));
      expect('inlineBadgeCount=7（3 个通过：neg-badge-ok + 2 个 card 内嵌 badge；4 个负向）', ca.inlineBadgeCount === 7, `inlineBadgeCount=${ca.inlineBadgeCount}: ${JSON.stringify(ca.inlineBadges.map((b) => b.el))}`);
      expect('合法 .stat.err 徽标（#neg-badge-ok）保持 0 issues 且对比度达标', !!ca.inlineBadges.find((b) => b.el.includes('#neg-badge-ok') && b.issues.length === 0 && b.contrast >= 4.5), JSON.stringify(ca.inlineBadges.find((b) => b.el.includes('#neg-badge-ok'))));
      const lc = issueOf('neg-badge-lowcontrast');
      expect('低对比度徽标被标 contrast 且 ratio < need', !!lc && lc.issues.includes('contrast') && lc.contrast + 0.05 < lc.need, JSON.stringify(lc));
      const lo = issueOf('neg-badge-opacity');
      expect('低 opacity 徽标被标 low_opacity', !!lo && lo.issues.includes('low_opacity'), JSON.stringify(lo));
      const cl = issueOf('neg-badge-clipped');
      expect('被裁切徽标被标 clipped', !!cl && cl.issues.includes('clipped'), JSON.stringify(cl));
      const out = issueOf('neg-badge-outside');
      expect('越界徽标被标 outside_viewport / outside_container', !!out && out.issues.includes('outside_viewport') && out.issues.includes('outside_container'), JSON.stringify(out));
      expect('inlineBadgeIssueCount=4 → 新 inline badge 断言会 fail', ca.inlineBadgeIssueCount === 4 && ca.inlineBadgeIssues.length === 4, `inlineBadgeIssueCount=${ca.inlineBadgeIssueCount}`);
      const gateFail = ca.transparentCardCount > 0 || ca.glassyCards.length > 0 || ca.inlineBadgeIssueCount > 0;
      expect('负向 fixture 综合门禁 fail = true（证明真实透明面/badge 问题不会静默通过）', gateFail === true);
      expect('透明 .stat.err 背景本身不被判 fail（只按对比度/可见性/边界）', ca.inlineBadges.find((b) => b.el.includes('#neg-badge-ok')).contrast >= 4.5);
    });

    await runScenario('card-audit-live-dom-state', '动态 DOM：opaque .card 改 transparent 后重判被捕获；.stat.err 改低对比色后被 inline badge 对比度检查捕获（实时 computed style，不缓存）', { allowlist: () => [] }, async ({ page, auditor, expect }) => {
      await gotoFixture(auditor, page, '/fixture/cards-positive');
      const before = await page.evaluate(collectCardAudit);
      await page.evaluate(() => {
        const c = document.getElementById('pos-card');
        c.style.background = 'transparent';
        c.style.backgroundImage = 'none';
        const b = document.getElementById('pos-stat-err');
        b.style.color = '#f7f9fd';
      });
      const after = await page.evaluate(collectCardAudit);
      expect('改前：pos-card 不在 transparentCards；改后：同一元素被标 transparent（仍 kind=content_card）', !before.transparentCards.some((x) => x.el.includes('#pos-card')) && after.transparentCards.some((x) => x.el.includes('#pos-card') && x.kind === 'content_card'), JSON.stringify(after.transparentCards.map((x) => x.el)));
      const b = after.inlineBadgeIssues.find((x) => x.el.includes('#pos-stat-err'));
      expect('改色后 .stat.err 仍归类 inline badge（未变 content card），且对比度 issue 被捕获', !!b && b.issues.includes('contrast') && !after.contentSurfaces.some((s) => s.el.includes('pos-stat-err')), JSON.stringify(b));
    });

    /* ============ Round 6 EVIDENCE-QUALITY-06：assertion records 完整性/唯一/重算/篡改检测 ============ */

    await runScenario('assertion-records-schema', 'assertion records：稳定 id、必填字段、falsy observed/expected 保留、summary 由 records 重算、occurrence 后缀唯一', { allowlist: () => [] }, async ({ expect }) => {
      const rec = createAssertionRecorder();
      const base = { scenario: 'route', viewport: '1440x900', route: '/jobs', page: '/jobs' };
      const r1 = rec.record({ ...base, check: 'h1-present', title: '页面存在 h1', ok: true, observed: { h1: 'Jobs' }, expected: { nonEmpty: true } });
      const r2 = rec.record({ ...base, check: 'nav-links-count', title: '主导航含 14 个入口', ok: true, observed: 14, expected: 14 });
      const r3 = rec.record({ ...base, check: 'zero-observed-retained', title: '零值 observed/expected 保留', ok: true, observed: 0, expected: false });
      const authFailMsg = '[auth] 错误口令有明确错误提示且留在登录页: 账号或口令不对';
      const r4 = rec.record({
        scenario: 'auth-flow',
        viewport: '1440x900-auth',
        route: '/login',
        page: '/login?next=/settings',
        check: 'wrong-password-error',
        title: '错误口令有明确错误提示且留在登录页',
        ok: false,
        observed: { error: '账号或口令不对', path: '/login?next=/settings' },
        expected: { errorNonEmpty: true },
        message: authFailMsg,
      });
      const sum = rec.summary();
      expect('4 records：total=4, passed=3, failed=1, ok=false', sum.total === 4 && sum.passed === 3 && sum.failed === 1 && sum.ok === false, JSON.stringify(sum));
      expect('id 由 scenario|viewport|route|check 稳定派生（r1）', r1.id === 'route|1440x900|/jobs|h1-present' && r1.id === stableAssertionId({ ...base, check: 'h1-present' }), r1.id);
      const rec2 = createAssertionRecorder();
      const r1b = rec2.record({ ...base, check: 'h1-present', title: '页面存在 h1', ok: true, observed: { h1: 'Jobs' }, expected: { nonEmpty: true } });
      expect('同一 scenario/viewport/route/check 重记录得到相同 id（稳定，不含序号/时间）', r1b.id === r1.id);
      const requiredKeys = ['id', 'scenario', 'viewport', 'route', 'page', 'check', 'title', 'ok', 'observed', 'expected', 'message'];
      expect(
        '每条 record 含全部必填字段（id/scenario/viewport/route/page/check/title/ok/observed/expected/message）且 ok 为 boolean',
        rec.records.every((r) => requiredKeys.every((k) => Object.prototype.hasOwnProperty.call(r, k))) && rec.records.every((r) => typeof r.ok === 'boolean'),
        JSON.stringify(Object.keys(rec.records[0])),
      );
      expect('observed/expected 的 falsy 值（0 / false）原样保留，不被 truthy 判断丢失', Object.prototype.hasOwnProperty.call(r3, 'observed') && Object.prototype.hasOwnProperty.call(r3, 'expected') && r3.observed === 0 && r3.expected === false, JSON.stringify({ o: r3.observed, e: r3.expected }));
      expect('fail record.message === failures 文案；pass record.message === null', r4.message === authFailMsg && rec.records.filter((r) => r.ok).every((r) => r.message === null), r4.message);
      expect(
        'summary.by_scenario / by_viewport 由 records 重算（route 3 pass；auth-flow 1 fail；auth viewport 1 fail）',
        sum.by_scenario.route.total === 3 && sum.by_scenario.route.passed === 3 && sum.by_scenario.route.failed === 0 && sum.by_scenario['auth-flow'].total === 1 && sum.by_scenario['auth-flow'].failed === 1 && sum.by_viewport['1440x900'].passed === 3 && sum.by_viewport['1440x900-auth'].failed === 1,
        JSON.stringify({ s: sum.by_scenario, v: sum.by_viewport }),
      );
      const v = validateAssertionRecords(rec.records, { declared: sum, failures: [authFailMsg], exit_code: 1, requirePassMessageNull: true });
      expect('validateAssertionRecords 通过：declared summary / failures / exit_code 与 records 一致', v.ok === true, JSON.stringify(v.errors));
      const rec3 = createAssertionRecorder();
      const dupBase = { scenario: 'http-gate', viewport: '1440x900', route: '/jobs', page: '/jobs' };
      const d1 = rec3.record({ ...dupBase, check: 'http-fail', title: 'HTTP 门禁失败', ok: false, observed: { n: 1 }, expected: { n: 0 }, message: 'm1' });
      const d2 = rec3.record({ ...dupBase, check: 'http-fail', title: 'HTTP 门禁失败', ok: false, observed: { n: 2 }, expected: { n: 0 }, message: 'm2' });
      expect('同 base 的重复 check 用 ~2 后缀保证唯一（duplicate_ids=[]）', d1.id !== d2.id && d2.id === d1.id + '~2' && rec3.summary().unique_ids === 2 && rec3.summary().duplicate_ids.length === 0, `${d1.id} / ${d2.id}`);
      expect('routePathOf 去掉 query/hash（/login?next=/settings → /login）', routePathOf('/login?next=/settings') === '/login' && routePathOf('/runs#x') === '/runs' && routePathOf('/jobs') === '/jobs');
    });

    await runScenario('assertion-records-tamper-detection', 'assertion records 篡改检测：翻转 ok / 删 record / 重复 id / 缺 observed/expected / failures 与 message 不一致 / ok 非 boolean / 非派生 id / exit_code 矛盾 均被 validate 检出', { allowlist: () => [] }, async ({ expect }) => {
      const rec = createAssertionRecorder();
      const base = { scenario: 'route', viewport: '1440x900', route: '/jobs', page: '/jobs' };
      for (let i = 0; i < 6; i++) rec.record({ ...base, check: `check-${i}`, title: `检查 ${i}`, ok: true, observed: { i }, expected: { ok: true } });
      const valid = rec.records;
      const declared = rec.summary();
      expect('基线：validate(records, declared summary, failures=[], exit_code=0) 通过', validateAssertionRecords(valid, { declared, failures: [], exit_code: 0, requirePassMessageNull: true }).ok === true);
      // 1) 人为翻转 ok
      const flipped = valid.map((r, i) => (i === 0 ? { ...r, ok: false, message: 'tampered fail' } : r));
      const fv = validateAssertionRecords(flipped, { declared, failures: [], exit_code: 0, requirePassMessageNull: true });
      expect('翻转 1 条 ok=true→false：records 重算 failed=1，declared.failed=0 不一致被检出', summarizeAssertionRecords(flipped).failed === 1 && fv.ok === false && fv.errors.some((e) => /declared\.failed/.test(e)), JSON.stringify(fv.errors.slice(0, 3)));
      // 2) 删除 record 但保留旧 total
      const deleted = valid.slice(0, -1);
      const dv = validateAssertionRecords(deleted, { declared, failures: [], exit_code: 0 });
      expect('删除 1 条但保留旧 total：重算 total=5 ≠ declared 6 被检出', summarizeAssertionRecords(deleted).total === 5 && dv.ok === false && dv.errors.some((e) => /declared\.total/.test(e)), JSON.stringify(dv.errors.slice(0, 2)));
      // 3) 重复 id
      const duplicated = [...valid, { ...valid[0] }];
      const dupv = validateAssertionRecords(duplicated, {});
      expect('重复 id：duplicate_ids 非空且 validate 报重复', summarizeAssertionRecords(duplicated).duplicate_ids.includes(valid[0].id) && dupv.ok === false && dupv.errors.some((e) => /重复/.test(e)), JSON.stringify(dupv.errors.slice(0, 2)));
      // 4) 缺 observed / expected
      const withoutKey = (idx, key) =>
        valid.map((r, i) => {
          if (i !== idx) return r;
          const c = { ...r };
          delete c[key];
          return c;
        });
      const mov = validateAssertionRecords(withoutKey(0, 'observed'), { declared, failures: [], exit_code: 0 });
      const mev = validateAssertionRecords(withoutKey(0, 'expected'), { declared, failures: [], exit_code: 0 });
      expect('缺 observed 被检出', mov.ok === false && mov.errors.some((e) => /缺少 observed/.test(e)), JSON.stringify(mov.errors.slice(0, 2)));
      expect('缺 expected 被检出', mev.ok === false && mev.errors.some((e) => /缺少 expected/.test(e)), JSON.stringify(mev.errors.slice(0, 2)));
      // 5) failures 与 fail record.message 不一致
      const fRec = createAssertionRecorder();
      fRec.record({ ...base, check: 'http-500', title: 'HTTP 500 门禁', ok: false, observed: { status: 500 }, expected: { status: 200 }, message: 'msg-A' });
      const fs = fRec.summary();
      const goodFail = validateAssertionRecords(fRec.records, { declared: fs, failures: ['msg-A'], exit_code: 1 });
      const badFail = validateAssertionRecords(fRec.records, { declared: fs, failures: ['msg-B'], exit_code: 1 });
      expect('fail record 与 failures[0] 一致时通过；message 不一致被检出', goodFail.ok === true && badFail.ok === false && badFail.errors.some((e) => /failures\[0\]/.test(e)), JSON.stringify(badFail.errors.slice(0, 2)));
      // 6) ok 非 boolean
      const badType = valid.map((r, i) => (i === 0 ? { ...r, ok: 'true' } : r));
      const btv = validateAssertionRecords(badType, { declared, failures: [], exit_code: 0 });
      expect('ok 非 boolean 被检出', btv.ok === false && btv.errors.some((e) => /ok 不是 boolean/.test(e)), JSON.stringify(btv.errors.slice(0, 2)));
      // 7) id 非派生
      const badId = valid.map((r, i) => (i === 0 ? { ...r, id: 'assertion-1' } : r));
      const biv = validateAssertionRecords(badId, {});
      expect('id 非 scenario/viewport/route/check 派生（assertion-1）被检出', biv.ok === false && biv.errors.some((e) => /稳定派生/.test(e)), JSON.stringify(biv.errors.slice(0, 2)));
      // 8) exit_code 与 failed 矛盾
      const exv = validateAssertionRecords(valid, { declared, failures: [], exit_code: 1 });
      expect('failed=0 但 exit_code=1 被检出', exv.ok === false && exv.errors.some((e) => /exit_code/.test(e)), JSON.stringify(exv.errors.slice(0, 2)));
      return { extra: { tamperDetection: { baseline: { total: declared.total, passed: declared.passed, failed: declared.failed }, flipErrors: fv.errors.slice(0, 3) } } };
    });

    if (AUDIT_JSON) {
      await runScenario('assertion-records-live-audit', `真实 audit 输出 assertion records 独立校验（${path.basename(AUDIT_JSON)}）`, { allowlist: () => [] }, async ({ expect }) => {
        const raw = JSON.parse(readFileSync(AUDIT_JSON, 'utf8'));
        const records = raw.assertion_records;
        const v = validateAssertionRecords(records, { declared: raw.assertion_summary, failures: raw.failures, exit_code: raw.exit_code, requirePassMessageNull: true });
        expect('assertion_records_schema === data2x.assertion-records/v1 且 records 非空数组', raw.assertion_records_schema === ASSERTION_RECORDS_SCHEMA && Array.isArray(records) && records.length > 0, String(raw.assertion_records_schema));
        expect('validateAssertionRecords(真实 records) 全通过', v.ok === true, v.errors.slice(0, 5).join('; '));
        expect(
          'records 重算 total/passed/failed === 顶层 total/passed/failed === summary(total/passed/failed) === assertion_summary(total/passed/failed)',
          v.recomputed.total === raw.total &&
            v.recomputed.passed === raw.passed &&
            v.recomputed.failed === raw.failed &&
            raw.summary.total === v.recomputed.total &&
            raw.summary.passed === v.recomputed.passed &&
            raw.summary.failed === v.recomputed.failed &&
            raw.assertion_summary.total === v.recomputed.total &&
            raw.assertion_summary.passed === v.recomputed.passed &&
            raw.assertion_summary.failed === v.recomputed.failed,
          JSON.stringify({ rec: { t: v.recomputed.total, p: v.recomputed.passed, f: v.recomputed.failed }, top: { t: raw.total, p: raw.passed, f: raw.failed } }),
        );
        expect('unique ids === total 且 duplicate_ids=[]', v.recomputed.unique_ids === v.recomputed.total && v.recomputed.duplicate_ids.length === 0 && raw.assertion_summary.unique_ids === v.recomputed.unique_ids, `unique=${v.recomputed.unique_ids} total=${v.recomputed.total}`);
        expect('failures 与 fail records 的 message 数量/顺序一致', raw.failures.length === v.recomputed.failed && records.filter((r) => r.ok === false).every((r, i) => r.message === raw.failures[i]), `failures=${raw.failures.length} failedRecords=${v.recomputed.failed}`);
        expect('每条 record 都有 observed/expected 且非 undefined', records.every((r) => Object.prototype.hasOwnProperty.call(r, 'observed') && Object.prototype.hasOwnProperty.call(r, 'expected') && r.observed !== undefined && r.expected !== undefined));
        expect('覆盖 route / auth-flow / page-errors 等 scenario（均有记录）', ['route', 'auth-flow', 'page-errors'].every((s) => v.recomputed.by_scenario[s] && v.recomputed.by_scenario[s].total > 0), JSON.stringify(Object.keys(v.recomputed.by_scenario)));
        return { extra: { auditRecordsValidation: { path: path.basename(AUDIT_JSON), schema: raw.assertion_records_schema, total: v.recomputed.total, passed: v.recomputed.passed, failed: v.recomputed.failed, unique_ids: v.recomputed.unique_ids, by_scenario: v.recomputed.by_scenario } } };
      });
    }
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
    description: '真实 Playwright + 本地临时 HTTP fixture，直接调用 scripts/lib/http-audit.mjs / clip-audit.mjs / audit-cards.mjs / audit-records.mjs 的审计判定函数；含 Round6 assertion records schema/重算/篡改检测',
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
