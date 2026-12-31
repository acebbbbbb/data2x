#!/usr/bin/env node
/**
 * DATA2X 前端真实浏览器验收（Playwright + 系统 Edge / Chromium）
 *
 * 用法（先 `cd web && npm run build`，并启动 data2x 服务）：
 *   node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 \
 *        --out=docs/audit/frontend-screenshots-final --json=docs/audit/frontend-audit-final.json \
 *        [--qa-allow-unreachable-doris]
 * 可选：`--auth-base=http://127.0.0.1:18878 --user=admin --pass=...` 额外验证登录页提示、错误口令、登录/刷新/退出。
 * 依赖：系统已装 `playwright`（本地或 `@playwright/mcp` 全局包）与 Chromium/Edge；不安装浏览器。
 * 退出码：0 全部通过；1 有失败断言（含 HTTP 4xx/5xx、真实 requestfailed、未豁免 console error、真实文字裁切）；
 *         2 运行环境错误。
 *
 * ── 审计口径（2026-12 最终整改，任务书 §1.4 / §1.5 / §1.6）─────────────────────────────
 * 1) HTTP：监听 response / requestfailed / console / pageerror，逐条记录 method、path、status、resourceType、
 *    是否白名单、判定原因与 route/page 归属。5xx 与 4xx 默认全部失败；不按字符串过滤 console error。
 *    AUTH=off 基线只精确放行 GET /api/auth/me → 401（空 query）。QA 环境确实不可达的内网 Doris 请求，
 *    仅在显式 `--qa-allow-unreachable-doris`（或 env DATA2X_QA_ALLOW_UNREACHABLE_DORIS=1）下，按
 *    method+path+query+status+响应体错误原因 精确放行；命中明细写入 JSON（http.allowlist.hits）。
 *    requestfailed 区分显式 AbortController/XHR 取消、导航卸载/上下文关闭取消与真实失败。
 *    console error 独立输出；只有能精确关联到白名单响应（或已失败 HTTP / requestfailed）的浏览器资源日志
 *    才不重复计失败，其余 console error 计为失败。
 * 2) 裁切：不再用 overflow:hidden + scrollWidth>clientWidth 直接判文字裁切。见 scripts/lib/clip-audit.mjs：
 *    textClip（Range rects × clip 链；ellipsisWithFullValue / ellipsisNoFullValue / hardClip）、boxOverflow、
 *    tableHScroll、decorativeOverflow 分开记录。硬裁切与无完整值的 ellipsis 失败；有 title/aria/详情入口的
 *    ellipsis 仅 warning/记录。
 * 3) 证据：JSON 顶层带 git_head / git_branch / worktree_clean / git_diff_binary_sha256 / untracked_manifest_sha256 /
 *    source_fingerprint_sha256（开始与结束各一次，source_stable 标明源码是否在审计期间变动）、Node/npm/
 *    Playwright/浏览器/OS、context（视口/语言/色彩模式/DPR）、served_frontend（实际服务返回的 index+assets
 *    SHA-256）、command（argv 中 --pass 等口令脱敏）、exit_code、total/passed/failed、HTTP 明细与白名单命中。
 *    证据输出文件本身（--json / --out / 自检 JSON）从 untracked 清单排除，避免自引用。
 * 4) 截图：所有 14 路由 × 5 视口全部截图到 --out（命名 `<viewport>-<route>.png`）；另含抽屉打开截图与
 *    login 截图（auth-base 提供时）。历史 frontend-screenshots/ 不被本脚本默认写入（默认输出改为 -final）。
 * 5) 内容面 / inline badge（Round 5 AUDIT-01，任务书 §9）：见 scripts/lib/audit-cards.mjs。
 *    内容面（`.card` / `.panel` / `.subpanel` / `.content-section` / `.jobcard` / `.gcard` / `.modal*` /
 *    非 inline 的 `.stat`）仍必须不透明且禁止 backdrop-filter（沿用原 opaque 公式与断言，不弱化）；
 *    Jobs `.hero-stats .stat`（含 `.stat.err` 半透明 tint 徽标）是 inline badge，不按内容卡要求不透明，
 *    改为单独检查文本 WCAG 对比度 / 可见性 / 边界（`inlineBadgeIssues` 非空即 fail；新增断言计入总数）。
 *    `.sheet` / `.overlay` 等按设计规范属 chrome glass 层，不作为内容卡；透明 `.pill` / toast / tooltip
 *    永不触发内容卡规则；嵌套 badge 不影响父 card 的独立判定。
 * 6) 逐条 assertion records（Round 6 EVIDENCE-QUALITY-06，任务书 §7）：见 scripts/lib/audit-records.mjs。
 *    每条断言保存稳定 id（scenario|viewport|route|check）、ok、实际 observed、期望 expected、
 *    scenario/viewport/route/page/check/title；pass 与 fail 均入 `assertion_records[]`；失败时
 *    `message` 与旧 `failures[]` 元素逐字一致。`total/passed/failed` 与 `assertion_summary` 全部由
 *    records 独立重算（不再用 runtime counter）；`assertion_records_schema="data2x.assertion-records/v1"`。
 *    旧断言集合/顺序/通过路径 805 条与失败语义保持不变（conditional failure 分支仅在触发时记 record）。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  loadPlaywright,
  collectEnvironment,
  collectSourceState,
  sourceReportFields,
  collectServedFrontend,
  collectLocalWebDist,
  compareServedToLocal,
  commandInfo,
  normalizeRepoRel,
  EVIDENCE_OUTPUT_EXCLUDES,
} from './lib/audit-meta.mjs';
import { createHttpAuditor, buildAllowlistRules } from './lib/http-audit.mjs';
import { collectClippingAudit } from './lib/clip-audit.mjs';
import { collectCardAudit } from './lib/audit-cards.mjs';
import {
  ASSERTION_RECORDS_SCHEMA,
  createAssertionRecorder,
  summarizeAssertionRecords,
  validateAssertionRecords,
  routePathOf,
} from './lib/audit-records.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '');
const AUTH_BASE = args['auth-base'] ? String(args['auth-base']).replace(/\/$/, '') : '';
// 默认输出到 -final，避免误覆盖旧证据 docs/audit/frontend-audit.json / frontend-screenshots/。
const OUT = path.resolve(args.out || 'docs/audit/frontend-screenshots-final');
const JSON_OUT = path.resolve(args.json || 'docs/audit/frontend-audit-final.json');
const SELFTEST_JSON = path.resolve('docs/audit/frontend-audit-selftest.json');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const QA_ALLOW =
  args['qa-allow-unreachable-doris'] === '1' ||
  args['qa-allow-unreachable-doris'] === 'true' ||
  process.env.DATA2X_QA_ALLOW_UNREACHABLE_DORIS === '1';
// 被审计的 base 默认是 AUTH=off 的 QA（登录流程用另一个 --auth-base）。若直接审计 AUTH=on 实例，传 --auth-mode=on。
const AUTH_MODE = String(args['auth-mode'] || process.env.DATA2X_AUTH_MODE || 'off').toLowerCase() === 'on' ? 'on' : 'off';
const VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1280x720', width: 1280, height: 720 },
  { name: '1024x768', width: 1024, height: 768 },
  { name: '768x1024', width: 768, height: 1024 },
  { name: '390x844', width: 390, height: 844 },
];
const ROUTES = [
  ['dashboard', '/'],
  ['connections', '/connections'],
  ['catalog', '/catalog'],
  ['health', '/health'],
  ['jobs', '/jobs'],
  ['runs', '/runs'],
  ['mv', '/mv'],
  ['lineage', '/lineage'],
  ['modeling', '/modeling'],
  ['dataapi', '/dataapi'],
  // 后端 /metrics 是 Prometheus 文本端点；指标（语义层）页面在独立路径。
  ['metrics', '/metric-definitions'],
  ['quality', '/quality'],
  ['notify', '/notify'],
  ['settings', '/settings'],
];
const CONTEXT_DESCRIPTOR = {
  locale: 'zh-CN',
  color_scheme: 'light',
  device_scale_factor: 1,
  reduced_motion: 'no-preference',
  headless: true,
  viewports: VIEWPORTS.map((v) => ({ name: v.name, width: v.width, height: v.height })),
};

// auth 流程专用测试 fixture 白名单（只在 auth 流程的独立 auditor 生效；不属于 base/AUTH=off 的自动放行）。
const AUTH_FLOW_RULES = [
  {
    id: 'auth-flow-unauth-me-401',
    kind: 'test_fixture',
    method: 'GET',
    path: '/api/auth/me',
    query: {},
    status: 401,
    phase: 'unauth',
    bodyIncludes: '未登录或会话已过期',
    comment: '认证流程用例：未登录访问受保护页触发 /api/auth/me，预期 401 → 跳登录页。仅 auth 流程的未登录阶段使用，且必须带预期 error 字段。',
  },
  {
    id: 'auth-flow-wrong-password-401',
    kind: 'test_fixture',
    method: 'POST',
    path: '/api/auth/login',
    query: {},
    status: 401,
    bodyIncludes: '账号或口令不对',
    comment: '认证流程用例：故意输入错误口令，POST /api/auth/login 预期 401 + 「账号或口令不对」→ 登录错误提示。',
  },
  {
    id: 'auth-flow-unauth-overview-401',
    kind: 'test_fixture',
    method: 'GET',
    path: '/api/overview',
    query: {},
    status: 401,
    phase: 'unauth',
    bodyIncludes: '未登录或会话已过期',
    comment: '认证流程未登录阶段：未登录访问 /settings（跳转前）或退出后访问 /runs 时，页面并发数据请求 GET /api/overview 被 401 拒绝属预期 → 触发重定向；登录后阶段（phase=authed）同请求 401 仍失败。',
  },
  {
    id: 'auth-flow-unauth-diag-401',
    kind: 'test_fixture',
    method: 'POST',
    path: '/api/diag/jank',
    query: {},
    status: 401,
    phase: 'unauth',
    bodyIncludes: '未登录或会话已过期',
    comment: '认证流程未登录阶段：登录页/退出后页面的前端诊断 beacon POST /api/diag/jank 被 401 拒绝属预期（无会话不上报）；仅未登录阶段，登录后阶段 401 仍失败。',
  },
];

const failures = [];
const warnings = [];
// Round 6 EVIDENCE-QUALITY-06（任务书 §7）：每条断言写入 assertion_records（稳定 id / ok /
// observed / expected / scenario+viewport+route+page+check），pass+fail 都保存；total/passed/failed
// 由 records 独立重算，不再依赖 runtime counter 自证。失败消息同时按原样进入 failures[]。
const assertionRec = createAssertionRecorder({ onFail: (message) => failures.push(message) });
const assertionRecords = assertionRec.records;
let assertionScope = { scenario: 'init', viewport: null, route: null, page: null };
function setAssertionScope(scope) {
  assertionScope = { ...assertionScope, ...scope };
}
/**
 * 记录一条断言（旧 assert()/fail()/step() 的替代）。
 * key 为当前 scope 内稳定 check slug；title 为可读标题；message 仅 fail 时使用，必须与旧失败文本一致。
 */
function check(key, title, ok, observed, expected, message) {
  return assertionRec.record({
    scenario: assertionScope.scenario,
    viewport: assertionScope.viewport,
    route: assertionScope.route,
    page: assertionScope.page,
    check: key,
    title,
    ok: Boolean(ok),
    observed,
    expected,
    message,
  });
}
function warn(cond, msg) {
  if (!cond) warnings.push(msg);
}
function repoRel(p) {
  return normalizeRepoRel(p, process.cwd()) || p;
}
function clipSampleText(arr, n = 3) {
  return arr
    .slice(0, n)
    .map((x) => `${x.el || x.tag}「${String(x.text || '').slice(0, 26)}」`)
    .join(' | ');
}

// 注意：该函数体最终由 page.evaluate 在浏览器上下文执行，不能在这里直接调用。
const collectMetrics = () => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden' && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
  };
  const view = document.querySelector('main.view');
  const topbar = document.querySelector('.topbar');
  const navLinks = [...document.querySelectorAll('#app-nav a')];
  const all = [...document.querySelectorAll('body *')];
  const verticalScrollers = all
    .filter((el) => {
      const cs = getComputedStyle(el);
      return /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 2 && vis(el);
    })
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      cls: typeof el.className === 'string' ? el.className.slice(0, 80) : '',
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      // Round 5：Jobs / Runs 真正的虚拟列表有自己明确高度的滚动容器（显式 data 钩子），
      // 属于设计要求的虚拟滚动区域；其余嵌套纵向滚动仍按原 P1-01 规则 fail。
      virtualList: Boolean(el.matches('[data-jobs-virtual-scroll], [data-virtualized="1"]')),
    }));
  // 内容面 / inline badge 分类由 scripts/lib/audit-cards.mjs 的 collectCardAudit 单独完成
  // （Round 5 AUDIT-01：`.stat` 不再一律当内容卡；Jobs `.hero-stats .stat` 是 inline 状态徽标）。
  // 视口外溢：忽略位于横向滚动容器内的元素（表格局部横滚是允许的）
  const overflowEls = [];
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed') continue;
    // 关闭状态的导航抽屉是 fixed 在屏外并带 inert 的 chrome（不可交互、不可见），
    // 内部子元素虽然 rect 为负值，但并不是页面横向溢出。忽略 inert 子树。
    if (el.closest('[inert]')) continue;
    if (r.right <= innerWidth + 1 && r.left >= -1) continue;
    let anc = el.parentElement;
    let inXScroll = false;
    while (anc && anc !== document.body) {
      const acs = getComputedStyle(anc);
      if (/(auto|scroll)/.test(acs.overflowX)) {
        inXScroll = true;
        break;
      }
      anc = anc.parentElement;
    }
    if (inXScroll) continue;
    overflowEls.push({
      tag: el.tagName.toLowerCase(),
      cls: String(el.className || '').slice(0, 70),
      left: Math.round(r.left),
      right: Math.round(r.right),
    });
  }
  const overflowSample = [...new Map(overflowEls.map((o) => [`${o.tag}.${o.cls}`, o])).values()].slice(0, 12);
  const tiny = [];
  for (const el of all) {
    if (!vis(el)) continue;
    const direct = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
    if (!direct) continue;
    const fs = parseFloat(getComputedStyle(el).fontSize);
    if (fs < 12) tiny.push({ tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0, 50), fs });
  }
  const tinySample = [...new Map(tiny.map((x) => [`${x.tag}.${x.cls}`, x])).values()].slice(0, 12);
  const vcs = view ? getComputedStyle(view) : null;
  const topR = topbar ? topbar.getBoundingClientRect() : null;
  return {
    url: location.pathname + location.search,
    title: document.title,
    h1: document.querySelector('h1')?.textContent?.trim() || '',
    innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    docScrollHeight: document.documentElement.scrollHeight,
    mainView: view
      ? {
          clientHeight: view.clientHeight,
          scrollHeight: view.scrollHeight,
          paddingTop: parseFloat(vcs.paddingTop),
          overflowY: vcs.overflowY,
          nestedViewCount: view.querySelectorAll('.view').length,
        }
      : null,
    topbar: topR ? { height: Math.round(topR.height), top: Math.round(topR.top) } : null,
    navLinks: navLinks.length,
    verticalScrollers,
    nonMainVerticalScrollers: verticalScrollers.filter((s) => !(s.tag === 'main' && s.cls.includes('view')) && !s.cls.includes('rail-scroll')),
    overflowEls: overflowSample,
    overflowElCount: overflowEls.length,
    tinyFonts: tinySample,
    tinyFontCount: tiny.length,
    bodyFont: getComputedStyle(document.body).fontFamily,
    tablist: document.querySelectorAll('[role=tablist], .tabs, .seg').length,
  };
};

async function newPage(browser, vp, opts = {}) {
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    reducedMotion: opts.reducedMotion || 'no-preference',
    colorScheme: 'light',
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  return { context, page, consoleErrors, pageErrors };
}

async function waitIdle(page) {
  await page.waitForTimeout(450);
}

async function settleRoute(page, url) {
  await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('main.view', { timeout: 20000 }).catch(() => {});
  await waitIdle(page);
}

function pagePath(page) {
  try {
    const u = new URL(page.url());
    return u.pathname + u.search;
  } catch {
    return '';
  }
}

function httpAllowlistForBase() {
  return buildAllowlistRules({ authMode: AUTH_MODE, qaAllowUnreachableDoris: QA_ALLOW });
}

/**
 * HTTP / console / requestfailed 门禁：每条未放行的失败写一条 assertion record（ok=false）；
 * 通过时 0 条（与旧 checksTotal 语义一致：旧代码只在失败循环里调用 fail()）。
 * 失败文本保持 `[vp] [kind] message` / `[auth] ...` 原样，既是 record.message 也是 failures[] 元素。
 */
function recordHttpGate(prefix, http, defaults = {}) {
  for (const f of http.failures || []) {
    const page = f.page || defaults.page || '';
    const route = routePathOf(page || f.route || defaults.route || 'http-gate');
    const viewport = f.viewport || defaults.viewport || '';
    const statusPart = f.status != null ? String(f.status) : f.failure ? String(f.failure).replace(/[^A-Za-z0-9_]+/g, '-') : 'na';
    const checkKey = ['http', f.kind, f.method || 'na', f.path || page || 'unknown', statusPart]
      .join('-')
      .replace(/[^A-Za-z0-9_.:/?=&~@-]+/g, '_');
    assertionRec.record({
      scenario: 'http-gate',
      viewport,
      route: route || 'http-gate',
      page: page || route || 'http-gate',
      check: checkKey,
      title: `HTTP/console 门禁：${f.kind}`,
      ok: false,
      observed: {
        kind: f.kind || null,
        method: f.method ?? null,
        path: f.path ?? null,
        status: f.status ?? null,
        failure: f.failure ?? null,
        body_excerpt: f.body_excerpt ? String(f.body_excerpt).slice(0, 160) : null,
      },
      expected: { unallowlistedFailures: 0 },
      message: `${prefix} [${f.kind}] ${f.message}`,
    });
  }
  for (const w of http.warnings || []) warnings.push(`${prefix} ${w}`);
}

async function runViewportAudit(browser, vp, report) {
  const { context, page, consoleErrors, pageErrors } = await newPage(browser, vp);
  let currentContext = { route: 'init', page: '', viewport: vp.name };
  const auditor = createHttpAuditor({
    base: BASE,
    name: `viewport-${vp.name}`,
    allowlist: httpAllowlistForBase(),
    authMode: AUTH_MODE,
    qaAllowUnreachableDoris: QA_ALLOW,
    getContext: () => ({ ...currentContext, page: currentContext.page || pagePath(page) }),
  });
  await auditor.attach(page);
  const result = {
    viewport: vp.name,
    viewport_px: { width: vp.width, height: vp.height },
    locale: 'zh-CN',
    color_scheme: 'light',
    device_scale_factor: 1,
    reduced_motion: 'no-preference',
    routes: [],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    consoleErrorDetails: [],
    pageErrorDetails: [],
  };
  try {
    for (const [name, url] of ROUTES) {
      currentContext = { route: name, page: url, viewport: vp.name };
      setAssertionScope({ scenario: 'route', viewport: vp.name, route: url, page: url });
      auditor.markNavigation(BASE + url);
      await settleRoute(page, url);
      const idle = await auditor.waitForIdle({ quietMs: 200, timeoutMs: 3000 });
      if (!idle.idle) warnings.push(`[${vp.name}] ${url}: 网络在 ${idle.waited_ms}ms 内未完全静默（pending=${idle.pending}, tasks=${idle.tasks}）；HTTP 记录可能不完整`);
      const m = await page.evaluate(collectMetrics);
      const clip = await page.evaluate(collectClippingAudit);
      const cardAudit = await page.evaluate(collectCardAudit);
      m.route = name;
      m.expectedH1 = m.h1.length > 0;
      // 内容面 / inline badge 审计（Round 5 AUDIT-01，§9）：只把真正内容卡/面板/弹层面/内容 stat 纳入
      // 不透明 + 禁止 backdrop-filter 规则；inline `.stat` 徽标（Jobs hero-stats）单独检查可见性/对比度/边界。
      Object.assign(m, {
        cards: cardAudit.contentSurfaceCount,
        contentSurfaceCount: cardAudit.contentSurfaceCount,
        contentSurfaceKinds: cardAudit.contentSurfaceKinds,
        contentSurfaces: cardAudit.contentSurfaces,
        glassyCards: cardAudit.glassyCards,
        glassyCardDetails: cardAudit.glassyCardDetails,
        transparentCards: cardAudit.transparentCards,
        transparentCardCount: cardAudit.transparentCardCount,
        inlineBadgeCount: cardAudit.inlineBadgeCount,
        inlineBadges: cardAudit.inlineBadges,
        inlineBadgeIssueCount: cardAudit.inlineBadgeIssueCount,
        inlineBadgeIssues: cardAudit.inlineBadgeIssues,
        excludedNonCards: cardAudit.excludedNonCards,
        cardAuditRules: cardAudit.rules,
      });
      // 裁切分类（§1.6）：textClip / boxOverflow / tableHScroll / decorativeOverflow 分开。
      Object.assign(m, {
        clipScanned: clip.scanned,
        textClipCount: clip.textClipCount,
        textClip: clip.textClip,
        hardClipCount: clip.hardClipCount,
        hardClip: clip.hardClip,
        ellipsisNoFullValueCount: clip.ellipsisNoFullValueCount,
        ellipsisNoFullValue: clip.ellipsisNoFullValue,
        ellipsisWithFullValueCount: clip.ellipsisWithFullValueCount,
        ellipsisWithFullValue: clip.ellipsisWithFullValue,
        boxOverflowCount: clip.boxOverflowCount,
        boxOverflow: clip.boxOverflow,
        tableHScrollCount: clip.tableHScrollCount,
        tableHScroll: clip.tableHScroll,
        hScrollOtherCount: clip.hScrollOtherCount,
        hScrollOther: clip.hScrollOther,
        decorativeOverflowCount: clip.decorativeOverflowCount,
        decorativeOverflow: clip.decorativeOverflow,
      });
      m.http = auditor.snapshot(name);
      result.routes.push(m);

      // 截图：14 路由 × 5 视口全部保存（任务书 §7）。
      const shotFile = path.join(OUT, `${vp.name}-${name}.png`);
      await page.screenshot({ path: shotFile });
      const shot = {
        viewport: vp.name,
        route: name,
        page: url,
        file: repoRel(shotFile),
        width: vp.width,
        height: vp.height,
        bytes: (() => {
          try {
            return statSync(shotFile).size;
          } catch {
            return null;
          }
        })(),
      };
      result.screenshots.push(shot);
      report.screenshots.push(shot);

      check('h1-present', '页面存在 h1', m.h1.length > 0, { h1: m.h1 }, { nonEmpty: true }, `[${vp.name}] ${url}: 缺少 h1`);
      check('nav-links-count', '主导航含 14 个入口', m.navLinks === 14, { navLinks: m.navLinks }, { navLinks: 14 }, `[${vp.name}] ${url}: 导航入口=${m.navLinks}，应为 14`);
      check(
        'doc-no-horizontal-overflow',
        '页面无横向溢出',
        m.docScrollWidth <= vp.width + 1,
        { docScrollWidth: m.docScrollWidth, viewportWidth: vp.width },
        { maxDocScrollWidth: vp.width + 1 },
        `[${vp.name}] ${url}: 页面横向溢出 docScrollWidth=${m.docScrollWidth} > ${vp.width}`,
      );
      check(
        'viewport-overflow-elements',
        '无视口外溢元素',
        m.overflowEls.length === 0,
        { count: m.overflowEls.length, sample: m.overflowEls.slice(0, 4) },
        { count: 0 },
        `[${vp.name}] ${url}: 视口外元素 ${JSON.stringify(m.overflowEls.slice(0, 4))}`,
      );
      check('main-view-present', '存在 main.view', !!m.mainView, { hasMainView: !!m.mainView }, { hasMainView: true }, `[${vp.name}] ${url}: 缺少 main.view`);
      if (m.mainView) {
        check(
          'main-view-no-nested-view',
          'main.view 内无嵌套 .view',
          m.mainView.nestedViewCount === 0,
          { nestedViewCount: m.mainView.nestedViewCount },
          { nestedViewCount: 0 },
          `[${vp.name}] ${url}: main.view 内嵌套 .view ×${m.mainView.nestedViewCount}`,
        );
        check(
          'main-view-scroll-container',
          'main.view 为纵向滚动容器',
          m.mainView.overflowY === 'auto' || m.mainView.overflowY === 'scroll',
          { overflowY: m.mainView.overflowY },
          { overflowYOneOf: ['auto', 'scroll'] },
          `[${vp.name}] ${url}: .view 非滚动容器 (${m.mainView.overflowY})`,
        );
      }
      if (m.topbar && m.mainView) {
        const topbarDelta = Math.abs(m.topbar.height - m.mainView.paddingTop);
        check(
          'topbar-height-matches-view-padding',
          '顶栏高度与 .view padding-top 对齐',
          topbarDelta <= 1,
          { topbarHeight: m.topbar.height, viewPaddingTop: m.mainView.paddingTop, delta: topbarDelta },
          { maxDelta: 1 },
          `[${vp.name}] ${url}: 顶栏高 ${m.topbar.height} ≠ .view padding-top ${m.mainView.paddingTop}`,
        );
      }
      check(
        'content-surfaces-no-glass',
        '内容面未使用 backdrop-filter',
        m.glassyCards.length === 0,
        { count: m.glassyCards.length, glassyCards: m.glassyCards },
        { count: 0 },
        `[${vp.name}] ${url}: 内容卡使用了 backdrop-filter: ${m.glassyCards.join(',')}`,
      );
      check(
        'content-surfaces-opaque',
        '内容面背景不透明',
        m.transparentCards.length === 0,
        { count: m.transparentCardCount ?? m.transparentCards.length, transparentCards: m.transparentCards },
        { count: 0 },
        `[${vp.name}] ${url}: 内容卡非不透明背景: ${JSON.stringify(m.transparentCards.slice(0, 2))}`,
      );
      // Round 5 AUDIT-01：inline badge（含 Jobs .hero-stats .stat.err）不进“内容卡不透明”规则，
      // 但必须单独满足可见性 / WCAG 对比度 / 边界；issue 非空即失败（不设 allowlist）。
      check(
        'inline-badges-valid',
        'inline badge 可见性/对比度/边界达标',
        m.inlineBadgeIssueCount === 0,
        {
          badgeCount: m.inlineBadgeCount,
          issueCount: m.inlineBadgeIssueCount,
          issues: (m.inlineBadgeIssues || []).slice(0, 3).map((x) => ({ el: x.el, text: x.text, issues: x.issues, contrast: x.contrast, need: x.need, opacity: x.opacity, in_viewport_x: x.in_viewport_x, in_parent: x.in_parent })),
        },
        { issueCount: 0 },
        `[${vp.name}] ${url}: inline badge 可见性/对比度/边界不达标 ${m.inlineBadgeIssueCount} 处: ${JSON.stringify(
          (m.inlineBadgeIssues || []).slice(0, 3).map((x) => ({ el: x.el, text: x.text, issues: x.issues, contrast: x.contrast, need: x.need, opacity: x.opacity, in_viewport_x: x.in_viewport_x, in_parent: x.in_parent })),
        )}`,
      );
      // 允许：sheet 内容区、代码/编辑器区、textarea、侧栏滚动区，以及 Round 5 的虚拟列表滚动容器
      // （Jobs `.jobs-vlist[data-jobs-virtual-scroll]`、Runs `.v-scroll[data-virtualized="1"]`；两者是
      // 虚拟化所必需的有界滚动容器，不是普通页面里的意外嵌套滚动）。其余嵌套纵向滚动仍 fail。
      const badScroll = m.nonMainVerticalScrollers.filter(
        (s) => !s.virtualList && !s.cls.includes('sheet-body') && !s.cls.includes('code') && s.tag !== 'textarea',
      );
      if (badScroll.length) {
        // 嵌套纵向滚动：P1-01 的核心检查；记录为失败并附滚动体尺寸
        // （仅在触发失败时记 record，保持旧 checksTotal 通过路径 805 的计数语义）
        check('nested-vertical-scroll-none', '无未允许的嵌套纵向滚动', false, { count: badScroll.length, offending: badScroll.slice(0, 3) }, { count: 0 }, `[${vp.name}] ${url}: 存在嵌套纵向滚动 ${JSON.stringify(badScroll.slice(0, 3))}`);
      }
      if (m.tinyFonts.length) {
        // 11px 仅允许元信息；这里只做报告级提醒，人工在 JSON 查看具体类名
        warn(false, `[${vp.name}] ${url}: <12px 文本 ${JSON.stringify(m.tinyFonts.slice(0, 5))}`);
      }

      // ── 裁切门禁（§1.6）──────────────────────────────────────────────
      // 真实不可访问的硬裁切 → fail；无完整值的 ellipsis → fail；有 title/aria/详情入口的 ellipsis → warn/记录。
      // 失败分支仅触发时记 record（旧 fail() 只在条件成立时 checksTotal += 1，保持通过路径 805）。
      if (clip.hardClipCount > 0) {
        check('clip-hard-none', '无真实文字硬裁切', false, { count: clip.hardClipCount, sample: clipSampleText(clip.hardClip) }, { count: 0 }, `[${vp.name}] ${url}: 真实文字硬裁切 ${clip.hardClipCount} 处（无省略号/无完整值入口）: ${clipSampleText(clip.hardClip)}`);
      }
      if (clip.ellipsisNoFullValueCount > 0) {
        check('clip-ellipsis-full-value', '省略号截断均有可访问完整值', false, { count: clip.ellipsisNoFullValueCount, sample: clipSampleText(clip.ellipsisNoFullValue) }, { count: 0 }, `[${vp.name}] ${url}: 省略号截断且无 title/aria-label/完整值/详情入口 ${clip.ellipsisNoFullValueCount} 处: ${clipSampleText(clip.ellipsisNoFullValue)}`);
      }
      if (clip.ellipsisWithFullValueCount > 0) {
        warn(false, `[${vp.name}] ${url}: 省略号截断但有可访问完整值 ${clip.ellipsisWithFullValueCount} 处（pass，记录）: ${clipSampleText(clip.ellipsisWithFullValue)}`);
      }
      if (clip.boxOverflowCount > 0) {
        check('clip-box-overflow-none', '无非装饰内容盒溢出', false, { count: clip.boxOverflowCount, sample: clip.boxOverflow.slice(0, 3).map((x) => `${x.el}→${(x.overflowing_children || []).join(',')}`) }, { count: 0 }, `[${vp.name}] ${url}: 非装饰内容盒溢出（overflow:hidden/clip 容器内容被裁）${clip.boxOverflowCount} 处: ${clip.boxOverflow.slice(0, 3).map((x) => `${x.el}→${(x.overflowing_children || []).join(',')}`).join(' | ')}`);
      }
      const mainHScroll = clip.hScrollOther.filter((x) => x.is_main_view || x.classification === 'main_view_scrolls_horizontally');
      if (mainHScroll.length) {
        check('main-view-hscroll-none', 'main.view 无自身横向滚动', false, { count: mainHScroll.length, offending: mainHScroll.map((x) => `${x.el} ${x.scrollWidth}>${x.clientWidth}`).slice(0, 5) }, { count: 0 }, `[${vp.name}] ${url}: 主滚动容器 main.view 自身出现横向滚动（应仅表格容器局部横滚）: ${mainHScroll.map((x) => `${x.el} ${x.scrollWidth}>${x.clientWidth}`).join(' | ')}`);
      }
      if (clip.hScrollOtherCount - mainHScroll.length > 0) {
        warn(false, `[${vp.name}] ${url}: 存在非表格的局部横向滚动容器 ${clip.hScrollOtherCount - mainHScroll.length} 个（人工确认）: ${clip.hScrollOther.filter((x) => !x.is_main_view).slice(0, 3).map((x) => x.el).join(', ')}`);
      }
      if (clip.decorativeOverflowCount > 0) {
        // 装饰性溢出是正常现象：记录在 JSON，不计 warning/failure。
      }
    }

    // 通过点击导航（而非 goto）验证路由与滚动重置：桌面点侧栏，手机开抽屉
    currentContext = { route: 'nav-interactions', page: '', viewport: vp.name };
    auditor.markNavigation(BASE + '/');
    await settleRoute(page, '/');
    setAssertionScope({ scenario: 'shell-navigation', viewport: vp.name, route: routePathOf(pagePath(page)), page: pagePath(page) });
    const desktop = vp.width > 1024;
    if (desktop) {
      await auditor.waitForIdle({ quietMs: 150, timeoutMs: 1500 });
      await page.locator('#app-nav a', { hasText: '运行监控' }).click();
      await page.waitForURL(/\/runs(\?|$)/);
      await waitIdle(page);
      setAssertionScope({ scenario: 'shell-navigation', viewport: vp.name, route: routePathOf(pagePath(page)), page: pagePath(page) });
      const crumb = await page.locator('.topbar h1').innerText();
      check('nav-crumb-runs', '点击侧栏导航到运行监控', crumb.includes('运行监控'), { h1: crumb }, { h1Includes: '运行监控' }, `[${vp.name}] 点击导航未到达运行监控: h1=${crumb}`);
      // 侧栏折叠/展开
      const btn = page.locator('.rail-icon-btn[aria-label="折叠侧栏导航"]');
      if (await btn.count()) {
        await btn.click();
        await waitIdle(page);
        const cols = await page.evaluate(() => getComputedStyle(document.querySelector('.shell')).gridTemplateColumns);
        check('sidebar-collapse-grid', '折叠侧栏后 grid 含 76px 轨道', cols.includes('76px'), { gridTemplateColumns: cols }, { gridTemplateColumnsIncludes: '76px' }, `[${vp.name}] 折叠侧栏后 grid=${cols}`);
        const back = page.locator('.rail-icon-btn[aria-label="展开侧栏导航"]');
        const backCount = await back.count();
        check('sidebar-expand-button', '折叠后存在展开侧栏按钮', backCount > 0, { expandButtonCount: backCount }, { min: 1 }, `[${vp.name}] 折叠后缺少展开按钮`);
        await back.click();
        await waitIdle(page);
      } else {
        check('sidebar-collapse-button', '存在折叠侧栏按钮', false, { collapseButtonCount: 0 }, { min: 1 }, `[${vp.name}] 找不到折叠侧栏按钮`);
      }
    } else {
      const open = page.locator('.menu-btn[aria-label="打开导航"]');
      const openCount = await open.count();
      check('drawer-open-button', '窄屏存在打开导航按钮', openCount > 0, { openButtonCount: openCount }, { min: 1 }, `[${vp.name}] 窄屏缺少打开导航按钮`);
      if (openCount) {
        await open.click();
        await waitIdle(page);
        // 抽屉是 0.24s transform 过渡，waitIdle 只保证网络空闲；等待 rail 真正进入视口再断言，否则会撞上过渡中途的瞬时布局。
        await page.waitForFunction(() => {
          const rail = document.querySelector('.rail');
          if (!rail) return false;
          const r = rail.getBoundingClientRect();
          return r.left >= 0 && r.right > 100;
        }, null, { timeout: 1500 }).catch(() => {});
        const openState = await page.evaluate(() => {
          const shell = document.querySelector('.shell');
          const rail = document.querySelector('.rail');
          const r = rail.getBoundingClientRect();
          return { cls: shell.className, left: Math.round(r.left), visible: r.left >= 0 && r.right > 100 };
        });
        check(
          'drawer-open-state',
          '导航抽屉打开且 rail 已进入视口',
          openState.cls.includes('drawer-open') && openState.visible,
          { shellClass: openState.cls, railLeft: openState.left, visible: openState.visible },
          { drawerOpen: true, visible: true },
          `[${vp.name}] 抽屉未打开: ${JSON.stringify(openState)}`,
        );
        const drawerShot = path.join(OUT, `${vp.name}-drawer-open.png`);
        await page.screenshot({ path: drawerShot });
        const ds = {
          viewport: vp.name,
          route: 'drawer-open',
          page: '/drawer-open',
          file: repoRel(drawerShot),
          width: vp.width,
          height: vp.height,
          bytes: (() => {
            try {
              return statSync(drawerShot).size;
            } catch {
              return null;
            }
          })(),
        };
        result.screenshots.push(ds);
        report.screenshots.push(ds);
        // 点导航并自动关抽屉
        await page.locator('#app-nav a', { hasText: '运行监控' }).click();
        await page.waitForURL(/\/runs(\?|$)/);
        await waitIdle(page);
        setAssertionScope({ scenario: 'shell-navigation', viewport: vp.name, route: routePathOf(pagePath(page)), page: pagePath(page) });
        const closed = await page.evaluate(() => document.querySelector('.shell').className);
        check('drawer-closes-on-nav', '点击导航后抽屉关闭', !closed.includes('drawer-open'), { shellClass: closed }, { drawerOpen: false }, `[${vp.name}] 点击导航后抽屉未关闭`);
      }
      // Esc 关闭抽屉 + 焦点归还
      if (await open.count()) {
        await open.click();
        await waitIdle(page);
        await page.keyboard.press('Escape');
        await waitIdle(page);
        setAssertionScope({ scenario: 'shell-navigation', viewport: vp.name, route: routePathOf(pagePath(page)), page: pagePath(page) });
        const after = await page.evaluate(() => ({
          cls: document.querySelector('.shell').className,
          active: document.activeElement?.getAttribute('aria-label') || document.activeElement?.className || '',
        }));
        check('drawer-esc-closes', 'Esc 关闭导航抽屉', !after.cls.includes('drawer-open'), { shellClass: after.cls }, { drawerOpen: false }, `[${vp.name}] Esc 未关闭抽屉`);
        check('drawer-esc-focus-return', 'Esc 关闭抽屉后焦点归还打开导航按钮', String(after.active).includes('打开导航'), { activeElement: after.active }, { activeIncludes: '打开导航' }, `[${vp.name}] Esc 关闭抽屉后焦点未归还: ${after.active}`);
      }
    }

    const tailIdle = await auditor.waitForIdle({ quietMs: 250, timeoutMs: 3000 });
    if (!tailIdle.idle) {
      warnings.push(`[${vp.name}] 末尾网络未完全静默（pending=${tailIdle.pending}, tasks=${tailIdle.tasks}）；HTTP 记录可能不完整`);
    }
    const http = await auditor.finalize();
    result.http = http;
    result.nav_http = auditor.snapshot('nav-interactions');
    result.consoleErrors = consoleErrors;
    result.pageErrors = pageErrors;
    result.consoleErrorDetails = http.console_errors;
    result.pageErrorDetails = http.page_errors;
    result.consoleErrorSummary = {
      total: http.totals.console_errors_total,
      unexpected: http.totals.console_errors_unexpected,
      expected_allowlisted_http: http.totals.console_errors_expected_allowlisted,
      correlated_http_failure: http.totals.console_errors_correlated_http_failure,
      correlated_requestfailed: http.totals.console_errors_correlated_requestfailed,
    };
    // HTTP 5xx / 4xx / requestfailed / 未豁免 console error → 失败（不再用字符串过滤）。
    recordHttpGate(`[${vp.name}]`, http, { viewport: vp.name, page: pagePath(page) });
    // 页面 JS 异常：沿用原断言（http.page_errors 为同一事件的独立记录）
    setAssertionScope({ scenario: 'page-errors', viewport: vp.name, route: routePathOf(pagePath(page)), page: pagePath(page) });
    check('page-errors-empty', '页面无 JS 异常', pageErrors.length === 0, { count: pageErrors.length, sample: pageErrors.slice(0, 2) }, { count: 0 }, `[${vp.name}] 页面 JS 异常: ${pageErrors.slice(0, 2).join(' | ')}`);
  } finally {
    auditor.markClosing();
    await context.close();
  }
  report.viewports.push(result);
}

async function runAuthFlow(browser, report) {
  if (!AUTH_BASE) return;
  const vp = { name: '1440x900-auth', width: 1440, height: 900 };
  const { context, page, consoleErrors, pageErrors } = await newPage(browser, vp);
  // 未登录阶段白名单仅在此阶段生效；登录成功后改为 authed，登录后的 401 一律失败。
  let authPhase = 'unauth';
  const authAudit = createHttpAuditor({
    base: AUTH_BASE,
    name: 'auth-flow',
    allowlist: AUTH_FLOW_RULES,
    authMode: 'on',
    qaAllowUnreachableDoris: false,
    getContext: () => ({ route: 'auth-flow', page: pagePath(page), viewport: vp.name, phase: authPhase }),
  });
  await authAudit.attach(page);
  const auth = { base: AUTH_BASE, steps: [], ok: false };
  /**
   * 认证流程步骤 → 一条 assertion record（scenario=auth-flow；route 用 pathname 保持稳定，page 保留完整 path/query）。
   * 失败 message 保持旧格式 `[auth] ${name}${detail ? ': ' + detail : ''}`，与 failures[] 完全一致。
   */
  const step = (key, name, ok, observed, expected, detail = '') => {
    auth.steps.push({ name, ok, detail });
    const p = pagePath(page);
    assertionRec.record({
      scenario: 'auth-flow',
      viewport: vp.name,
      route: routePathOf(p) || 'auth-flow',
      page: p || '/login',
      check: key,
      title: name,
      ok: Boolean(ok),
      observed,
      expected,
      message: `[auth] ${name}${detail ? ': ' + detail : ''}`,
    });
  };
  try {
    // 1) 未登录访问受保护页 → 登录页保留 next；提示中性且不含 admin/admin
    authAudit.markNavigation(AUTH_BASE + '/settings');
    const entryResp = await page.goto(AUTH_BASE + '/settings', { waitUntil: 'domcontentloaded' });
    // 冷启动闪旧主题的根因：data-ui 由 Vue 挂载后才写入。首帧 HTML 必须自带主题标记并预加载底图。
    const entryHtml = entryResp ? await entryResp.text() : '';
    step(
      'login-theme-bootstrap',
      '首帧 HTML 静态声明 LGD 主题并预加载环境底图（不依赖 JS 挂载）',
      /<html[^>]*\bdata-ui="lgd"/.test(entryHtml) &&
        /<link[^>]*rel="preload"[^>]*href="\/assets\/lgd-environment\.png"/.test(entryHtml),
      {
        dataUiInHtml: /<html[^>]*\bdata-ui="lgd"/.test(entryHtml),
        preloadInHtml: /<link[^>]*rel="preload"[^>]*href="\/assets\/lgd-environment\.png"/.test(entryHtml),
      },
      { dataUiInHtml: true, preloadInHtml: true },
      `html=${entryHtml.length}B`,
    );
    await page.waitForSelector('.login-card', { timeout: 15000 });
    const hint = await page.locator('.login-hint').innerText();
    const bodyText = await page.locator('body').innerText();
    step(
      'redirect-to-login',
      '未登录重定向到登录页',
      page.url().includes('/login?next=%2Fsettings') || page.url().includes('/login?next=/settings'),
      { url: page.url(), path: pagePath(page) },
      { pathStartsWith: '/login', next: '/settings' },
      page.url(),
    );
    const hasDefaultCredentialHint = /admin\s*\/\s*admin|admin\/admin/i.test(bodyText);
    const hintMentionsDeployment = /部署|管理员/.test(hint);
    step(
      'login-hint-neutral',
      '登录提示不提供默认口令',
      !hasDefaultCredentialHint && hintMentionsDeployment,
      { hint: hint.slice(0, 120), hasDefaultCredentialHint, hintMentionsDeployment },
      { hasDefaultCredentialHint: false, hintMentionsDeployment: true },
      hint.slice(0, 80),
    );
    // 登录页是 meta.bare：不会渲染侧栏/顶栏，但必须和业务页一样继承 LGD v2.1 主题。
    // 只检查主题作用域、环境底图、卡面材质与主按钮形状，不锁定具体文案/布局。
    const loginLgd = await page.evaluate(() => {
      const card = document.querySelector('.login-card');
      const btn = document.querySelector('.login-submit');
      const cs = card ? getComputedStyle(card) : null;
      const bs = btn ? getComputedStyle(btn) : null;
      return {
        ui: document.documentElement.dataset.ui || null,
        bg: getComputedStyle(document.body).backgroundImage,
        cardBackdrop: cs ? cs.backdropFilter || cs.webkitBackdropFilter || 'none' : null,
        cardBg: cs ? cs.backgroundImage : null,
        btnRadius: bs ? bs.borderTopLeftRadius : null,
        overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
      };
    });
    step(
      'login-liquid-glass',
      '登录页使用 LGD v2.1 主题（环境底图 + 不透明卡面 + 胶囊主按钮，无横向溢出）',
      loginLgd.ui === 'lgd' &&
        /lgd-environment\.png/.test(loginLgd.bg) &&
        loginLgd.cardBackdrop === 'none' &&
        /gradient/.test(loginLgd.cardBg || '') &&
        loginLgd.btnRadius === '999px' &&
        loginLgd.overflowX <= 1,
      loginLgd,
      { ui: 'lgd', bgIncludes: 'lgd-environment.png', cardBackdrop: 'none', cardBgIncludes: 'gradient', btnRadius: '999px', overflowX: 0 },
      `ui=${loginLgd.ui} bg=${String(loginLgd.bg).slice(0, 64)} btn=${loginLgd.btnRadius}`,
    );
    const loginShot = path.join(OUT, '1440x900-login.png');
    await page.screenshot({ path: loginShot });
    const ls = { viewport: '1440x900', route: 'login', page: '/login', file: repoRel(loginShot), width: 1440, height: 900 };
    report.screenshots.push(ls);
    auth.screenshots = [ls];
    // Login 的移动端单独截图（390×844），随后恢复桌面视口继续流程。
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const loginShotM = path.join(OUT, '390x844-login.png');
      await page.screenshot({ path: loginShotM });
      const lsm = { viewport: '390x844', route: 'login', page: '/login', file: repoRel(loginShotM), width: 390, height: 844 };
      report.screenshots.push(lsm);
      auth.screenshots.push(lsm);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(200);
    } catch (e) {
      warnings.push(`[auth] 390×844 login 截图失败: ${String(e && e.message ? e.message : e).slice(0, 160)}`);
    }
    // 2) 错误口令 → 错误提示，留在登录页
    await page.locator('input[autocomplete=username]').fill(args.user || 'admin');
    await page.locator('input[type=password]').fill('definitely-wrong-password-123');
    await page.locator('button[type=submit]').click();
    // 调试构建的 PBKDF2-HMAC-SHA256（10 万次迭代）校验比 release 慢（实测一次失败登录约 13.6s），
    // 因此错误提示与正确登录都要给足超时；生产 release 通常 <1s。
    await page.waitForSelector('.login-err', { timeout: 45000 });
    const loginErr = await page.locator('.login-err').innerText();
    step(
      'wrong-password-error',
      '错误口令有明确错误提示且留在登录页',
      loginErr.length > 0 && page.url().includes('/login'),
      { error: loginErr.slice(0, 160), path: pagePath(page) },
      { errorNonEmpty: true, pathIncludes: '/login' },
      loginErr,
    );
    // 3) 正确口令 → 跳回 next，刷新后保持会话
    if (args.pass) {
      await page.locator('input[type=password]').fill(args.pass);
      await page.locator('button[type=submit]').click();
      // 注意：不能用 '**/settings' 做 glob —— `/login?next=/settings` 也以 /settings 结尾，会提前匹配；
      // 且 debug 构建的 PBKDF2 正确口令校验实测约 24s，给足 90s。
      await page.waitForURL((u) => u.pathname === '/settings', { timeout: 90000 });
      // 登录成功（URL 已到 /settings）后才进入“已登录阶段”：此前仍在登录页（正确口令校验中）触发的
      // 登录页诊断 beacon（POST /api/diag/jank）仍属未登录阶段预期 401；进入 authed 后任何 401 都会失败。
      authPhase = 'authed';
      await page.waitForSelector('main.view', { timeout: 90000 });
      await waitIdle(page);
      step('login-success', '正确口令登录并回到 next', page.url().endsWith('/settings'), { url: page.url(), path: pagePath(page) }, { path: '/settings' }, page.url());
      authAudit.markNavigation(AUTH_BASE + '/settings');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('main.view', { timeout: 15000 });
      const mainViewCount = await page.locator('main.view').count();
      step(
        'session-persists-reload',
        '刷新后会话保持',
        page.url().endsWith('/settings') && mainViewCount === 1,
        { url: page.url(), path: pagePath(page), mainViewCount },
        { path: '/settings', mainViewCount: 1 },
        page.url(),
      );
      // 4) 退出 → 登录页，再回受保护页仍拦截
    const out = page.locator('.logout-btn');
    const logoutButtonCount = await out.count();
    step('logout-visible', '登录态可见退出按钮', logoutButtonCount === 1, { logoutButtonCount }, { logoutButtonCount: 1 });
    if (logoutButtonCount) {
      // 点击退出即进入未登录过渡：退出请求会清 cookie，设置页 pagehide/visibilitychange
      // 触发的诊断 beacon（POST /api/diag/jank）可能在地址栏已变 /login 但 waitForURL 尚未
      // resolve 时返回 401。此后本流程不再有登录后请求，401 属未登录阶段预期；
      // 登录成功后到点击退出之前的 401 仍保持 authed 并失败。
      authPhase = 'unauth';
      await out.click();
      await page.waitForURL((u) => u.pathname === '/login', { timeout: 15000 });
      step('logout-to-login', '退出后到登录页', page.url().includes('/login'), { url: page.url(), path: pagePath(page) }, { pathIncludes: '/login' }, page.url());
        authAudit.markNavigation(AUTH_BASE + '/runs');
        await page.goto(AUTH_BASE + '/runs', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.login-card', { timeout: 10000 });
        step('protected-after-logout', '退出后受保护页再次被拦截', page.url().includes('/login'), { url: page.url(), path: pagePath(page) }, { pathIncludes: '/login' }, page.url());
      }
      auth.ok = auth.steps.every((s) => s.ok);
    } else {
      auth.ok = auth.steps.every((s) => s.ok);
    }
    await authAudit.waitForIdle({ quietMs: 250, timeoutMs: 3000 });
    const ah = await authAudit.finalize();
    auth.http = ah;
    auth.consoleErrors = consoleErrors;
    auth.pageErrors = pageErrors;
    auth.consoleErrorDetails = ah.console_errors;
    auth.pageErrorDetails = ah.page_errors;
    auth.allowlist_hits = ah.allowlist.hits;
    recordHttpGate('[auth]', ah, { viewport: vp.name, page: pagePath(page) });
    auth.http_ok = ah.failures.length === 0;
    auth.ok = auth.steps.every((s) => s.ok) && auth.http_ok;
    const authEndPage = pagePath(page) || '/login';
    assertionRec.record({
      scenario: 'auth-page-errors',
      viewport: vp.name,
      route: routePathOf(authEndPage) || 'auth-flow',
      page: authEndPage,
      check: 'page-errors-empty',
      title: '认证流程页面无 JS 异常',
      ok: pageErrors.length === 0,
      observed: { count: pageErrors.length, sample: pageErrors.slice(0, 2) },
      expected: { count: 0 },
      message: `[auth] 页面 JS 异常: ${pageErrors.slice(0, 2).join(' | ')}`,
    });
  } finally {
    authAudit.markClosing();
    await context.close();
  }
  report.auth = auth;
}

function aggregateHttp(parts) {
  const list = parts.filter(Boolean);
  const totals = {};
  const keys = new Set();
  for (const p of list) for (const k of Object.keys(p.totals || {})) keys.add(k);
  for (const k of keys) totals[k] = list.reduce((n, p) => n + ((p.totals && p.totals[k]) || 0), 0);
  const flat = (fn) => list.flatMap((p) => fn(p) || []);
  const rulesMap = new Map();
  for (const p of list) {
    for (const r of p.allowlist.rules || []) {
      if (!rulesMap.has(r.id)) {
        const { hit_count, hits, ...base } = r;
        rulesMap.set(r.id, { ...base, hit_count: 0, hits: [] });
      }
      const t = rulesMap.get(r.id);
      t.hit_count += r.hit_count || 0;
      t.hits.push(...(r.hits || []));
    }
  }
  const routeSummaries = {};
  for (const p of list) Object.assign(routeSummaries, p.route_summaries || {});
  return {
    note: '每个 viewport 与 auth 流程各自使用独立 auditor；明细见 viewports[].http / auth.http。此处为聚合。',
    totals,
    allowlist: {
      auth_mode: list[0] ? list[0].allowlist.auth_mode : null,
      qa_allow_unreachable_doris: list.some((p) => p.allowlist.qa_allow_unreachable_doris),
      rules: [...rulesMap.values()],
      hits: flat((p) => p.allowlist.hits),
    },
    allowlist_rules: [...rulesMap.values()],
    allowlist_hits: flat((p) => p.allowlist_hits),
    http_4xx: flat((p) => p.http_4xx),
    http_5xx: flat((p) => p.http_5xx),
    failed_responses: flat((p) => p.failed_responses),
    requestfailed: {
      total: list.reduce((n, p) => n + ((p.requestfailed && p.requestfailed.total) || 0), 0),
      failed: flat((p) => (p.requestfailed && p.requestfailed.failed) || []),
      canceled: flat((p) => (p.requestfailed && p.requestfailed.canceled) || []),
    },
    console_errors: flat((p) => p.console_errors),
    page_errors: flat((p) => p.page_errors),
    failures: flat((p) => p.failures),
    warnings: flat((p) => p.warnings),
    route_summaries: routeSummaries,
  };
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(path.dirname(JSON_OUT), { recursive: true });
  const startedAt = new Date().toISOString();
  const sourceExcludes = [...EVIDENCE_OUTPUT_EXCLUDES, JSON_OUT, OUT, SELFTEST_JSON];
  const sourceStart = collectSourceState({ exclude: sourceExcludes });
  const localStart = collectLocalWebDist();
  const servedStart = await collectServedFrontend(BASE, { assetPaths: localStart.assets.map((a) => a.path) });
  const servedLocalStart = compareServedToLocal(servedStart, localStart);
  const report = {
    audit_schema: 'data2x.frontend-audit/v2',
    generatedAt: startedAt,
    started_at: startedAt,
    completed_at: null,
    base: BASE,
    authBase: AUTH_BASE || null,
    browser: EDGE,
    qa_allow_unreachable_doris: QA_ALLOW,
    base_auth_mode: AUTH_MODE,
    context: CONTEXT_DESCRIPTOR,
    audit_notes: [
      'Round 5 AUDIT-01：旧实现用 `document.querySelectorAll(".card, .stat")` 把 Jobs 页 `.hero-stats > span.stat.err`（inline 半透明状态徽标，background rgba(255,59,48,.1)）误判为“内容卡非不透明背景”（Round4 730/735，/jobs ×5 视口）。现按 scripts/lib/audit-cards.mjs 语义分类：仅真正内容面检查不透明 alpha>=0.999 与禁止 backdrop-filter（原 opaque 公式与两条原断言未改、未 allowlist、未改产品 CSS）；`.stat` 仅在非 inline badge 时作为内容 stat 受检。',
      'inline badge 独立检查（不要求不透明）：`.hero-stats .stat`（含 .stat.err/.stat.run）以及非 .card 的胶囊小高度 .stat/[data-inline-badge] → 可见性（opacity>=0.9、非空文本）、WCAG 对比度（与 visual_metrics 同口径合成 rgba/首 gradient stop 的祖先背景）、边界（横向视口内/父容器内/不自我裁切）；inlineBadgeIssues 非空即 fail（每路由 +1 断言；全过总数 = 原 735 + 70 = 805）。合法 `.stat.err` 实测 contrast=6.4（need 4.5），0 issues。',
      'fade-up 动画祖先的瞬态 opacity 排除依据：`.jobs-page.fade-up` 有 fadeUp 0→1 CSS animation，headless 帧间隔偶发 >600ms 时可能在动画中途采到祖先 opacity<0.9（1440 探针正常、390 探针曾误报 low_opacity，非产品问题）；opacityOf 只跳过带 CSS animation 的节点（animationName !== none），元素自身的静态 opacity（如 opacity:.35）仍计入，负向 fixture 的 low_opacity 仍被捕获并 fail。',
      '`.sheet` / `.overlay` / `.topbar` / `.rail` / `.drawer-scrim` 是设计规范中的 chrome glass 层（产品 `.sheet` 本就使用 backdrop-filter 玻璃），不作为内容卡/不透明检查对象；弹层内部真正的 `.card` / `.panel` / `.modal-content` / `.content-section` 仍按内容面逐元素检查。透明/玻璃的 `.pill` / `.tag` / toast / tooltip / `.tt-drop` 不触发 card 规则；每个内容面按自身 computed background 独立判定，嵌套 badge 不覆盖父 card。',
      '新增内容面 selector 包括 `.card`、`.panel`、`.subpanel`、`.content-section`、`.jobcard`、`.gcard`、`.modal`、`.modal-content`、`.modal-panel`、`[data-content-surface]` 以及非 inline 的 `.stat`（如 Dashboard/Quality 的 div.stat、`.card.stat.kpi`）；透明/glass 的上述任一内容面仍被 transparentCards/glassyCards 捕获并使原断言 fail。',
      'Round 5 虚拟列表滚动容器：Jobs `.jobs-vlist[data-jobs-virtual-scroll]` 与 Runs `.v-scroll[data-virtualized="1"]` 是虚拟化必需的有界滚动容器（Round5 §2.3 要求“滚动容器应有明确高度和滚动语义”），原 P1-01 “嵌套纵向滚动”检查将其误报（5 视口 /jobs 各 1 条）。现仅在 verticalScrollers 上记录 virtualList=true 并放行这两类显式 data 钩子的虚拟滚动容器；其余任何嵌套纵向滚动（不含 sheet-body/code/textarea/rail-scroll 既有允许项）仍按原断言 fail，未放宽。',
    ],
    viewports: [],
    screenshots: [],
    failures: [],
    warnings: [],
    http: null,
    console_errors: [],
    page_errors: [],
    allowlist_hits: [],
    requestfailed: null,
    summary: null,
    total: null,
    passed: null,
    failed: null,
    exit_code: null,
  };
  let pwInfo;
  try {
    pwInfo = loadPlaywright();
  } catch (e) {
    report.fatal = String(e && e.stack ? e.stack : e);
    report.exit_code = 2;
    writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));
    console.error(e);
    process.exitCode = 2;
    return;
  }
  report.environment = collectEnvironment(pwInfo);
  report.environment.context = CONTEXT_DESCRIPTOR;
  report.served_frontend = servedStart;
  report.local_web_dist = localStart;
  report.served_matches_local = servedLocalStart;
  if (servedLocalStart.comparable && (!servedLocalStart.index_matches || servedLocalStart.changed_assets.length || servedLocalStart.only_served.length || servedLocalStart.only_local.length)) {
    warn(false, `被测服务返回的前端 dist 与本地 web/dist 不一致：index_matches=${servedLocalStart.index_matches}, changed_assets=${JSON.stringify(servedLocalStart.changed_assets)}, only_served=${JSON.stringify(servedLocalStart.only_served)}, only_local=${JSON.stringify(servedLocalStart.only_local)}（服务可能仍在用旧构建）`);
  }
  if (servedStart.errors && servedStart.errors.length) warnings.push(`采集 served frontend 时出现错误: ${servedStart.errors.join(' | ')}`);

  let launched;
  try {
    launched = await launch(pwInfo.pw);
  } catch (e) {
    report.fatal = String(e && e.stack ? e.stack : e);
    report.exit_code = 2;
    writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));
    console.error('launch failed:', e);
    process.exitCode = 2;
    return;
  }
  const browser = launched.browser;
  report.environment.browser = {
    name: browser.browserType().name(),
    version: browser.version(),
    executable: launched.executable || 'playwright-default',
    headless: true,
  };
  try {
    if (!args['auth-only']) for (const vp of VIEWPORTS) await runViewportAudit(browser, vp, report);
    if (AUTH_BASE) await runAuthFlow(browser, report);
  } finally {
    await browser.close();
  }

  // 结束快照：源码 / 被测前端构建是否在审计期间变化
  const sourceEnd = collectSourceState({ exclude: sourceExcludes });
  const sourceFields = sourceReportFields(sourceStart, sourceEnd);
  Object.assign(report, sourceFields);
  if (!sourceFields.source_stable) {
    warnings.push('源码在审计执行期间发生变化（source_start 与 source_end 指纹不同）；本结果绑定到开始快照（source_fingerprint_sha256），请冻结改动后重跑');
  }
  const localEnd = collectLocalWebDist();
  const servedEnd = await collectServedFrontend(BASE, { assetPaths: localEnd.assets.map((a) => a.path) });
  const servedStable =
    servedEnd.index_sha256 === servedStart.index_sha256 && servedEnd.assets_manifest_sha256 === servedStart.assets_manifest_sha256;
  const localStable = localEnd.index_sha256 === localStart.index_sha256 && localEnd.manifest_sha256 === localStart.manifest_sha256;
  report.served_frontend_end = {
    checked_at: servedEnd.checked_at,
    index_sha256: servedEnd.index_sha256,
    assets_manifest_sha256: servedEnd.assets_manifest_sha256,
    health_version: servedEnd.health ? servedEnd.health.version : null,
  };
  report.served_stable = servedStable;
  report.local_web_dist_stable = localStable;
  if (!servedStable) warnings.push('被测服务返回的前端构建在审计期间发生变化（start/end index 或 assets 摘要不同）；结果可能跨构建，请冻结前端重建后重跑');
  if (!localStable) warnings.push('本地 web/dist 在审计期间发生变化（start/end 摘要不同）；请冻结构建后重跑');

  const parts = report.viewports.map((v) => v.http).concat(report.auth && report.auth.http ? [report.auth.http] : []);
  report.http = aggregateHttp(parts);
  report.console_errors = report.http.console_errors;
  report.page_errors = report.http.page_errors;
  report.allowlist_hits = report.http.allowlist_hits;
  report.requestfailed = report.http.requestfailed;

  report.completed_at = new Date().toISOString();
  report.generatedAt = report.completed_at;
  report.command = commandInfo(process.argv);
  report.warnings = [...warnings];
  report.failures = [...failures];
  const routeChecks = report.viewports.reduce((n, v) => n + v.routes.length, 0);
  const authSteps = report.auth ? report.auth.steps.length : 0;
  // ── Round 6 EVIDENCE-QUALITY-06：total/passed/failed 由 assertion_records 独立重算 ─────────────
  // 旧 checksTotal / failures.length 自证计数器已移除；failures[] 由 recorder 的 onFail 逐条累积，
  // 与 fail records（message）一一对应、顺序一致。写入前自校验，不一致直接 fatal（exit 2）而非写坏证据。
  const assertionSummary = summarizeAssertionRecords(assertionRecords);
  const recTotal = assertionSummary.total;
  const recPassed = assertionSummary.passed;
  const recFailed = assertionSummary.failed;
  const exitCode = recFailed ? 1 : 0;
  if (recFailed !== failures.length) {
    throw new Error(`assertion records 自校验失败: records.failed=${recFailed} 与 failures.length=${failures.length} 不一致`);
  }
  const selfCheck = validateAssertionRecords(assertionRecords, {
    declared: assertionSummary,
    failures,
    exit_code: exitCode,
    requirePassMessageNull: true,
  });
  if (!selfCheck.ok) {
    throw new Error(`assertion records 自校验失败: ${selfCheck.errors.slice(0, 8).join('; ')}`);
  }
  report.assertion_records_schema = ASSERTION_RECORDS_SCHEMA;
  report.assertion_records = assertionRecords;
  report.assertion_summary = assertionSummary;
  report.summary = {
    total: recTotal,
    passed: recPassed,
    failed: recFailed,
    route_checks: routeChecks,
    auth_steps: authSteps,
    viewports: report.viewports.length,
    screenshots: report.screenshots.length,
    warnings: warnings.length,
    http: report.http.totals,
    allowlist_hits: report.http.allowlist_hits.length,
    requestfailed_failed: report.http.requestfailed.failed.length,
    requestfailed_canceled: report.http.requestfailed.canceled.length,
    source_stable: sourceFields.source_stable,
    served_stable: servedStable,
    ok: recFailed === 0,
  };
  report.total = recTotal;
  report.passed = recPassed;
  report.failed = recFailed;
  report.exit_code = exitCode;
  writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));

  console.log(
    `frontend_audit: ${report.viewports.length} viewports, ${routeChecks} route checks, ${authSteps} auth steps, ${recTotal} assertions, ${recFailed} failures, ${warnings.length} warnings (assertion_records: ${assertionSummary.unique_ids} unique ids, recomputed from records)`,
  );
  console.log(
    `http: responses=${report.http.totals.responses || 0}, 4xx=${report.http.totals.responses_4xx || 0}, 5xx=${report.http.totals.responses_5xx || 0}, allowlisted=${report.http.totals.allowlisted || 0}, failed_responses=${report.http.totals.failed_responses || 0}, requestfailed_failed=${report.http.totals.requestfailed_failed || 0}, canceled=${report.http.totals.canceled || 0}, console_unexpected=${report.http.totals.console_errors_unexpected || 0}`,
  );
  if (report.http.allowlist_rules.length) {
    console.log('allowlist rules:');
    for (const r of report.http.allowlist_rules) console.log(`  - ${r.id} [${r.kind}] ${r.method} ${r.path} -> ${r.status} hits=${r.hit_count}`);
  }
  console.log(`screenshots: ${report.screenshots.length} -> ${OUT}`);
  console.log('JSON: ' + JSON_OUT);
  if (failures.length) {
    console.log('FAILURES:');
    for (const f of failures.slice(0, 60)) console.log(' - ' + f);
    if (failures.length > 60) console.log(` ... 另有 ${failures.length - 60} 条，见 ${JSON_OUT}`);
  }
  process.exitCode = exitCode;
}

async function launch(pw) {
  const opts = { headless: true, args: ['--disable-gpu', '--force-device-scale-factor=1'] };
  let chosen = null;
  try {
    if (existsSync(EDGE)) {
      opts.executablePath = EDGE;
      chosen = EDGE;
    } else if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
      opts.executablePath = process.env.CHROME_PATH;
      chosen = process.env.CHROME_PATH;
    }
    const browser = await pw.chromium.launch(opts);
    return { browser, executable: chosen || 'playwright-default' };
  } catch (e) {
    // 某些环境没有系统 Edge，回退 Playwright 自带 Chromium（若已安装）
    try {
      const browser = await pw.chromium.launch({ headless: true, args: opts.args });
      return { browser, executable: 'playwright-default' };
    } catch (e2) {
      e2.message = `${e2.message}（系统浏览器失败: ${e && e.message ? e.message : e}）`;
      throw e2;
    }
  }
}

main().catch((e) => {
  console.error('frontend_audit fatal:', e);
  try {
    const source = collectSourceState({ exclude: [...EVIDENCE_OUTPUT_EXCLUDES, JSON_OUT, OUT, SELFTEST_JSON] });
    const errSummary = summarizeAssertionRecords(assertionRecords);
    const errReport = {
      audit_schema: 'data2x.frontend-audit/v2',
      generatedAt: new Date().toISOString(),
      base: BASE,
      authBase: AUTH_BASE || null,
      fatal: String(e && e.stack ? e.stack : e).slice(0, 8000),
      exit_code: 2,
      failures: [...failures, `fatal: ${String(e && e.message ? e.message : e).slice(0, 500)}`],
      warnings: [...warnings],
      assertion_records_schema: ASSERTION_RECORDS_SCHEMA,
      assertion_records: assertionRecords,
      assertion_summary: errSummary,
      total: errSummary.total,
      passed: errSummary.passed,
      failed: errSummary.failed,
      ...sourceReportFields(source, null),
      command: commandInfo(process.argv),
    };
    mkdirSync(path.dirname(JSON_OUT), { recursive: true });
    writeFileSync(JSON_OUT, JSON.stringify(errReport, null, 2));
  } catch {
    /* best effort */
  }
  process.exitCode = 2;
});
