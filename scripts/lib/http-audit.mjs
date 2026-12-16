/**
 * DATA2X 浏览器 HTTP / 网络 / console 审计器（任务书 §1.4 / §6.4）
 *
 * 设计原则：
 *   1. 只按真实 HTTP response status 判定成败；绝不按 `Failed to load resource` / `401` 之类的字符串过滤。
 *   2. HTTP 5xx 默认全部失败；4xx 默认失败。唯一例外是「精确 method + path（+ query / status / body 原因）+ 注释」
 *      的白名单，且白名单只在显式条件（AUTH=off、--qa-allow-unreachable-doris、测试 fixture）下启用。
 *   3. requestfailed 区分「显式 AbortController/XHR.abort 取消」「导航卸载/上下文关闭取消」和真正失败
 *      （连接拒绝、超时、ERR_FAILED 等）。真正失败必须计为失败；取消只记录、不误报。
 *   4. console error 作为独立信号单独输出：与白名单响应关联的解释为 expected；与已失败 HTTP 同源的不重复计失败；
 *      其余 console error 独立计为失败。pageerror 单独输出（由脚本原断言处理）。
 *   5. 每个事件都带 route / page / viewport / group 归属；每个 route 可生成请求汇总与全部 4xx/5xx 明细。
 */
import { randomUUID } from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const AUTH_OFF_ME_RULE = Object.freeze({
  id: 'auth-off-me-401',
  kind: 'auth_off',
  method: 'GET',
  path: '/api/auth/me',
  query: {},
  status: 401,
  comment:
    'AUTH=off 的 QA 基线：前端启动会话探测 GET /api/auth/me 预期 401（未登录态）。仅精确放行该方法+路径+空 query+401；其它路径/方法/状态一律失败。',
});

/**
 * QA 环境「内网 Doris 不可达」的最小精确白名单，仅在显式 --qa-allow-unreachable-doris 或
 * DATA2X_QA_ALLOW_UNREACHABLE_DORIS=1 时启用。每条都要求 method+path+query+status+响应体错误原因全部匹配。
 * 说明：QA 机器无法访问内网 Doris，驱动返回 SSL 能力不匹配；这些请求不是前端回归。
 */
export const QA_UNREACHABLE_DORIS_RULES = Object.freeze([
  {
    id: 'qa-doris-mv-list',
    kind: 'qa_unreachable_doris',
    method: 'GET',
    path: '/api/mv',
    query: { db: 'SAPDATA' },
    status: 500,
    bodyIncludes: 'Client asked for SSL but server does not have this capability',
    comment: 'QA 无可用内网 Doris：Mv 页按 db=SAPDATA 读取物化视图列表，Doris 驱动 SSL 握手不匹配 → 500。仅精确放行该 GET+query+500+错误原因。',
  },
  {
    id: 'qa-doris-mv-base',
    kind: 'qa_unreachable_doris',
    method: 'GET',
    path: '/api/mv/base',
    query: {},
    status: 500,
    bodyIncludes: 'Client asked for SSL but server does not have this capability',
    comment: 'QA 无可用内网 Doris：Modeling 页读取物化视图基线（/api/mv/base）失败 → 500。仅精确放行该 GET+空 query+500+错误原因。',
  },
  {
    id: 'qa-doris-runs-all-cursor',
    kind: 'qa_unreachable_doris',
    method: 'GET',
    path: '/api/runs/all',
    status: 503,
    bodyIncludes: '"code":"source_unavailable"',
    comment:
      'QA 无可用内网 Doris：新 cursor 模式 kind=all/view 按契约 fail-closed 返回 503 source_unavailable（绝不返回部分结果）。仅精确放行该 GET + /api/runs/all + 503 + source_unavailable；旧 legacy 路径的其它 5xx 与任何其它 503 仍失败。',
  },
]);

export function validateAllowlistRule(rule, index = 0) {
  const where = `allowlist[${index}]${rule && rule.id ? `(${rule.id})` : ''}`;
  if (!rule || typeof rule !== 'object') throw new Error(`${where}: 规则必须是对象`);
  for (const k of ['id', 'method', 'path', 'comment']) {
    if (typeof rule[k] !== 'string' || !rule[k].trim()) throw new Error(`${where}: 缺少非空字符串字段 ${k}`);
  }
  if (!/^[A-Z]+$/.test(rule.method)) throw new Error(`${where}: method 必须是大写 HTTP 方法`);
  if (!rule.path.startsWith('/')) throw new Error(`${where}: path 必须以 / 开头（精确路径，不支持通配符）`);
  if (!Number.isInteger(rule.status)) throw new Error(`${where}: status 必须是整数`);
  if (rule.query !== undefined) {
    if (!rule.query || typeof rule.query !== 'object' || Array.isArray(rule.query)) throw new Error(`${where}: query 必须是对象`);
    for (const [k, v] of Object.entries(rule.query)) {
      if (typeof v !== 'string') throw new Error(`${where}: query.${k} 必须是字符串`);
    }
  }
  if (rule.bodyIncludes !== undefined && (typeof rule.bodyIncludes !== 'string' || !rule.bodyIncludes)) {
    throw new Error(`${where}: bodyIncludes 必须是非空字符串`);
  }
  if (rule.phase !== undefined && (typeof rule.phase !== 'string' || !rule.phase)) {
    throw new Error(`${where}: phase 必须是非空字符串（仅用于 auth 流程未登录阶段等上下文限定）`);
  }
  if (rule.expected_hits !== undefined && (!Number.isInteger(rule.expected_hits) || rule.expected_hits < 0)) {
    throw new Error(`${where}: expected_hits 必须是非负整数`);
  }
  return {
    id: rule.id,
    kind: rule.kind || 'fixture',
    method: rule.method,
    path: rule.path,
    query: rule.query,
    status: rule.status,
    bodyIncludes: rule.bodyIncludes,
    phase: rule.phase,
    comment: rule.comment,
    expected_hits: rule.expected_hits,
  };
}

/** 按环境构建白名单（只返回显式允许的条目；每条带注释）。 */
export function buildAllowlistRules({ authMode = 'off', qaAllowUnreachableDoris = false, extra = [] } = {}) {
  const rules = [];
  if (authMode === 'off') rules.push({ ...AUTH_OFF_ME_RULE });
  if (qaAllowUnreachableDoris) rules.push(...QA_UNREACHABLE_DORIS_RULES.map((r) => ({ ...r })));
  rules.push(...extra);
  return rules.map((r, i) => validateAllowlistRule(r, i));
}

/** URL 的 query 是否与规则要求精确一致（不允许额外参数、不允许重复 key）。 */
function queryMatches(rule, urlObj) {
  if (rule.query === undefined) return true;
  const want = rule.query || {};
  const keys = new Set([...Object.keys(want), ...urlObj.searchParams.keys()]);
  for (const k of keys) {
    const vals = urlObj.searchParams.getAll(k);
    if (vals.length !== 1) return false;
    if (String(want[k]) !== vals[0]) return false;
  }
  return true;
}

function ruleMatches(rule, info) {
  if (rule.method !== info.method) return false;
  if (rule.path !== info.pathname) return false;
  if (rule.status !== info.status) return false;
  if (rule.phase && rule.phase !== info.phase) return false;
  if (!queryMatches(rule, info.urlObj)) return false;
  if (rule.bodyIncludes && !(info.bodyText || '').includes(rule.bodyIncludes)) return false;
  return true;
}

function sanitizeBody(text, max = 300) {
  if (text == null) return undefined;
  let s = String(text);
  s = s.replace(/((?:password|passwd|pwd|token|secret|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^"',}\s&]+/gi, '$1***');
  s = s.replace(/([?&](?:password|pass|pwd|token|secret|api[_-]?key)=)[^&\s]+/gi, '$1***');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function pathnameOf(url) {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return String(url || '');
  }
}

function safeUrlInfo(url) {
  try {
    const u = new URL(url);
    return { urlObj: u, pathname: u.pathname, path: u.pathname + u.search };
  } catch {
    return { urlObj: null, pathname: String(url || ''), path: String(url || '') };
  }
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 创建审计器。一个 page 一个实例（或共享同一 page）。
 * @param {{
 *   base?: string,
 *   getContext?: () => {route?: string, page?: string, group?: string, viewport?: string},
 *   allowlist?: Array<object>,
 *   restrictToOrigin?: string|null,
 * }} opts
 */
export function createHttpAuditor(opts = {}) {
  const rules = (opts.allowlist || []).map((r, i) => validateAllowlistRule(r, i));
  const getContext = typeof opts.getContext === 'function' ? opts.getContext : () => ({});
  const restrictOrigin = opts.restrictToOrigin || null;

  const state = {
    attached: false,
    page: null,
    closed: false,
    seq: 0,
    requestSeq: 0,
    requests: new Map(), // request -> rec
    pending: new Set(),
    tasks: new Set(),
    responses: [],
    requestfailed: [],
    consoleErrors: [],
    pageErrors: [],
    allowlistHits: [], // populated after response body read
    navGen: 0,
    navEvents: [],
    abortedSignals: [],
    lastActivity: Date.now(),
    firstActivityAt: null,
    bodyReadTimeouts: 0,
    unattributed: [],
    warnings: [],
    routeLabels: new Set(),
    // page.route fulfill 的响应（mock）：如实标记，避免把 mock 的 200 当成真实后端成功。
    mockInfo: new WeakMap(),
    mockMarksByKey: new Map(),
  };

  function markMock(request, info = {}) {
    try {
      const rec = state.requests.get(request);
      const method = String((rec && rec.method) || (request && request.method && request.method()) || 'GET').toUpperCase();
      const url = String((rec && rec.url) || (request && request.url && request.url()) || '');
      const mark = { pattern: info.pattern ? String(info.pattern) : null, kind: info.kind || 'page.route.fulfill', at: Date.now(), method, url };
      state.mockInfo.set(request, mark);
      const key = `${method} ${url}`;
      const arr = state.mockMarksByKey.get(key) || [];
      arr.push(mark);
      state.mockMarksByKey.set(key, arr);
      return true;
    } catch {
      return false;
    }
  }

  function consumeMockFor(rec, request) {
    let mi = state.mockInfo.get(request);
    if (mi) return mi;
    const key = `${rec.method} ${rec.url}`;
    const arr = state.mockMarksByKey.get(key);
    if (arr && arr.length) {
      const now = Date.now();
      const idx = arr.findIndex((m) => now - m.at < 15000);
      if (idx >= 0) return arr.splice(idx, 1)[0];
    }
    return null;
  }

  const nextSeq = () => ++state.seq;

  function ctxNow(extra = {}) {
    let ctx = {};
    try {
      ctx = getContext() || {};
    } catch {
      ctx = {};
    }
    const out = {};
    for (const k of ['route', 'page', 'group', 'viewport', 'label', 'phase']) {
      if (ctx[k] !== undefined && ctx[k] !== null && ctx[k] !== '') out[k] = ctx[k];
    }
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') out[k] = v;
    return out;
  }

  function markActivity() {
    const now = Date.now();
    state.lastActivity = now;
    if (!state.firstActivityAt) state.firstActivityAt = now;
  }

  function contextForRequest(request) {
    const ctx = ctxNow();
    let urlInfo;
    try {
      urlInfo = new URL(request.url());
    } catch {
      urlInfo = null;
    }
    // 文档导航请求用目标 URL 作为页面归属；其余资源用当前 context page。
    if (request.isNavigationRequest && request.isNavigationRequest() && urlInfo) {
      ctx.page = urlInfo.pathname + urlInfo.search;
    } else if (!ctx.page && urlInfo) {
      ctx.page = urlInfo.pathname + urlInfo.search;
    }
    return ctx;
  }

  function onRequest(request) {
    try {
      if (restrictOrigin) {
        try {
          if (new URL(request.url()).origin !== restrictOrigin) return;
        } catch {
          /* ignore */
        }
      }
      const ctx = contextForRequest(request);
      const rec = {
        id: `req-${String(++state.requestSeq).padStart(4, '0')}`,
        seq: nextSeq(),
        request,
        startedAt: Date.now(),
        method: request.method().toUpperCase(),
        url: request.url(),
        resourceType: request.resourceType(),
        isNavigation: Boolean(request.isNavigationRequest && request.isNavigationRequest()),
        navGen: state.navGen,
        ctx,
      };
      state.requests.set(request, rec);
      state.pending.add(rec);
      markActivity();
    } catch (e) {
      state.warnings.push(`onRequest error: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    }
  }

  async function readBodyWithTimeout(response, timeoutMs = 4000) {
    let timer;
    try {
      return await Promise.race([
        response.text(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('body_read_timeout')), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function onResponse(response) {
    let request;
    try {
      request = response.request();
    } catch {
      return;
    }
    let rec = state.requests.get(request);
    const status = response.status();
    if (!rec) {
      // 极少数情况（如 service worker 重放）response 没有对应 request 事件：补一条记录
      rec = {
        id: `req-${String(++state.requestSeq).padStart(4, '0')}`,
        seq: nextSeq(),
        request,
        startedAt: Date.now(),
        method: request.method().toUpperCase(),
        url: request.url(),
        resourceType: request.resourceType(),
        isNavigation: false,
        navGen: state.navGen,
        ctx: ctxNow(),
      };
      state.requests.set(request, rec);
    }
    rec.responsePending = true;
    markActivity();
    const task = (async () => {
      const info = safeUrlInfo(rec.url);
      let bodyText;
      let bodyReadError;
      if (status >= 400) {
        try {
          bodyText = await readBodyWithTimeout(response);
        } catch (e) {
          state.bodyReadTimeouts++;
          bodyReadError = String(e && e.message ? e.message : e).slice(0, 160);
        }
      }
      const matchedRule = rules.find((r) =>
        ruleMatches(r, { method: rec.method, pathname: info.pathname, urlObj: info.urlObj, status, bodyText, phase: rec.ctx && rec.ctx.phase }),
      );
      const ev = {
        kind: 'response',
        seq: rec.seq,
        ts: nowIso(),
        request_id: rec.id,
        ...rec.ctx,
        method: rec.method,
        url: rec.url,
        path: info.path,
        pathname: info.pathname,
        resourceType: rec.resourceType,
        is_navigation: rec.isNavigation,
        status,
        status_text: response.statusText ? response.statusText() : '',
        duration_ms: Date.now() - rec.startedAt,
        allowlisted: Boolean(matchedRule),
        verdict: 'ok',
        classification: 'ok',
        reason: '2xx/3xx 正常',
      };
      if (bodyText !== undefined) ev.body_excerpt = sanitizeBody(bodyText);
      if (bodyReadError) ev.body_read_error = bodyReadError;
      const mock = consumeMockFor(rec, request);
      ev.mocked = Boolean(mock);
      if (mock) {
        ev.mock_pattern = mock.pattern;
        ev.mock_kind = mock.kind;
      }
      if (status >= 400) {
        ev.classification = classifyStatus(ev);
        if (matchedRule) {
          ev.verdict = 'allowlisted';
          ev.allowlist = { rule_id: matchedRule.id, kind: matchedRule.kind, comment: matchedRule.comment };
          ev.reason = `白名单命中 ${matchedRule.id}：${matchedRule.comment}`;
          state.allowlistHits.push({
            rule_id: matchedRule.id,
            kind: matchedRule.kind,
            comment: matchedRule.comment,
            route: ev.route,
            page: ev.page,
            viewport: ev.viewport,
            group: ev.group,
            method: ev.method,
            path: ev.path,
            status: ev.status,
            body_excerpt: ev.body_excerpt,
          });
        } else {
          ev.verdict = 'fail';
          ev.reason = failureReason(ev);
        }
      }
      state.responses.push(ev);
      state.pending.delete(rec);
      rec.responseSeen = true;
      markActivity();
    })().catch((e) => {
      state.warnings.push(`onResponse error: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    });
    state.tasks.add(task);
    task.finally(() => state.tasks.delete(task));
  }

  function classifyStatus(ev) {
    if (ev.status >= 500) return 'http_5xx';
    if (ev.status === 404) {
      const looksLikeAsset = /\.[a-z0-9]{1,8}$/i.test(ev.pathname);
      const isApi = ev.pathname.startsWith('/api/') || ev.pathname === '/api' || ev.resourceType === 'xhr' || ev.resourceType === 'fetch';
      if (isApi) return 'api_404';
      if (ev.resourceType === 'document' && !looksLikeAsset) return 'spa_fallback_missing';
      return 'asset_404';
    }
    if (ev.status === 401) return 'http_401';
    if (ev.status === 403) return 'http_403';
    if (ev.status === 409) return 'http_409';
    if (ev.status === 422) return 'http_422';
    if (ev.status === 429) return 'http_429';
    if (ev.status >= 400) return 'http_4xx';
    return 'ok';
  }

  function failureReason(ev) {
    if (ev.status === 404) {
      if (ev.classification === 'api_404') return `API 404（未命中白名单）：${ev.method} ${ev.pathname}`;
      if (ev.classification === 'asset_404') return `静态资源 404（未命中白名单）：${ev.method} ${ev.pathname}`;
      return `SPA history fallback 缺失：文档导航 ${ev.method} ${ev.pathname} 返回 404（未命中白名单）`;
    }
    return `HTTP ${ev.status} 默认失败（不在白名单）`;
  }

  function navHappenedAfter(rec) {
    // 只认脚本在 page.goto / 整页导航前主动调用的 markNavigation 意图。
    // framenavigated 不能作为“卸载”证据：页面自身加载完成也会触发它（且晚于本页请求开始），
    // 否则会把本页的 ABORT 误归因为导航卸载。未标记导航导致的 ABORT 会记为
    // canceled_abort_unattributed（取消 + warning），仍不会误报成产品失败。
    for (const n of state.navEvents) {
      if (n.source !== 'intent') continue;
      if (n.gen > rec.navGen && n.ts >= rec.startedAt) return n;
    }
    return null;
  }

  function onRequestFailed(request) {
    let rec = state.requests.get(request);
    const failure = (request.failure && request.failure() && request.failure().errorText) || 'unknown';
    if (!rec) {
      rec = {
        id: `req-${String(++state.requestSeq).padStart(4, '0')}`,
        seq: nextSeq(),
        request,
        startedAt: Date.now(),
        method: request.method().toUpperCase(),
        url: request.url(),
        resourceType: request.resourceType(),
        isNavigation: false,
        navGen: state.navGen,
        ctx: ctxNow(),
      };
      state.requests.set(request, rec);
    }
    const info = safeUrlInfo(rec.url);
    const ctx = rec.ctx || ctxNow();
    const ev = {
      kind: 'requestfailed',
      seq: rec.seq,
      ts: nowIso(),
      request_id: rec.id,
      ...ctx,
      method: rec.method,
      url: rec.url,
      path: info.path,
      pathname: info.pathname,
      resourceType: rec.resourceType,
      failure,
      duration_ms: Date.now() - rec.startedAt,
      verdict: 'failed',
      classification: 'requestfailed',
      reason: `网络失败 ${failure}`,
    };
    state.requestfailed.push(ev);
    state.pending.delete(rec);
    markActivity();
    const task = (async () => {
      let explicit = null;
      if (/^net::ERR_ABORTED$/.test(failure)) {
        try {
          const aborted = await state.page.evaluate(() => (window.__d2xAbortAudit && window.__d2xAbortAudit.aborted) || []);
          const now = Date.now();
          explicit =
            (aborted || []).find(
              (a) =>
                a &&
                a.url === rec.url &&
                String(a.method || '').toUpperCase() === rec.method &&
                Math.abs(now - Number(a.ts || 0)) < 15000,
            ) || null;
        } catch {
          explicit = null;
        }
      }
      ev.explicit_abort = explicit ? { via: explicit.via || 'unknown', ts: explicit.ts } : null;
      classifyRequestFailure(ev, rec);
    })();
    state.tasks.add(task);
    task.finally(() => state.tasks.delete(task));
  }

  function classifyRequestFailure(ev, rec) {
    if (/^net::ERR_ABORTED$/.test(ev.failure)) {
      const nav = navHappenedAfter(rec, Date.now());
      if (ev.explicit_abort) {
        ev.verdict = 'canceled';
        ev.classification = 'canceled_explicit_abort';
        ev.canceled_reason = 'explicit_abort';
        ev.reason = `显式取消（${ev.explicit_abort.via}）：AbortController/XHR.abort 主动中止，不计产品失败`;
      } else if (nav) {
        ev.verdict = 'canceled';
        ev.classification = 'canceled_navigation_unload';
        ev.canceled_reason = 'navigation_unload';
        ev.reason = `导航卸载取消（→ ${nav.url || '(navigation)'}）：页面切换时在途请求被浏览器中止，不计产品失败`;
      } else if (state.closed) {
        ev.verdict = 'canceled';
        ev.classification = 'canceled_context_closed';
        ev.canceled_reason = 'context_closed';
        ev.reason = '上下文/页面关闭时中止，不计产品失败';
      } else {
        ev.verdict = 'canceled';
        ev.classification = 'canceled_abort_unattributed';
        ev.canceled_reason = 'unattributed_abort';
        ev.reason = 'net::ERR_ABORTED，但未找到显式 abort 或导航卸载证据；按取消记录并给出 warning，不误报为服务器故障';
      }
    } else {
      ev.verdict = 'failed';
      ev.classification = 'requestfailed';
      ev.reason = `真实网络失败 ${ev.failure}（非取消）`;
    }
  }

  function onConsole(msg) {
    try {
      if (msg.type() !== 'error') return;
      const loc = msg.location ? msg.location() : {};
      const ev = {
        kind: 'console_error',
        seq: nextSeq(),
        ts: nowIso(),
        ...ctxNow(),
        text: msg.text(),
        location: { url: loc.url || '', path: pathnameOf(loc.url || ''), line: loc.lineNumber ?? null, column: loc.columnNumber ?? null },
        verdict: 'unexpected',
        reason: '',
      };
      state.consoleErrors.push(ev);
      markActivity();
    } catch (e) {
      state.warnings.push(`onConsole error: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    }
  }

  function onPageError(err) {
    try {
      const stack = err && err.stack ? String(err.stack) : String(err);
      state.pageErrors.push({
        kind: 'page_error',
        seq: nextSeq(),
        ts: nowIso(),
        ...ctxNow(),
        message: err && err.message ? String(err.message) : String(err),
        stack: stack.slice(0, 2000),
      });
      markActivity();
    } catch (e) {
      state.warnings.push(`onPageError error: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    }
  }

  async function attach(page) {
    if (state.attached) throw new Error('auditor 已 attach 到 page');
    state.attached = true;
    state.page = page;
    try {
      await page.addInitScript(() => {
        try {
          const st = { aborted: [], seq: 0 };
          Object.defineProperty(window, '__d2xAbortAudit', { value: st, configurable: true });
          const signalInfo = new WeakMap();
          const origFetch = window.fetch;
          if (origFetch) {
            window.fetch = function (input, init) {
              try {
                const raw = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
                const url = new URL(raw, location.href).href;
                const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                const signal = init && init.signal;
                if (signal) signalInfo.set(signal, { url, method });
              } catch (e) {
                /* ignore */
              }
              return origFetch.apply(this, arguments);
            };
          }
          const origAbort = AbortController.prototype.abort;
          AbortController.prototype.abort = function () {
            try {
              const info = signalInfo.get(this.signal);
              if (info) st.aborted.push({ url: info.url, method: info.method, ts: Date.now(), via: 'fetch' });
            } catch (e) {
              /* ignore */
            }
            return origAbort.apply(this, arguments);
          };
          const xhrInfo = new WeakMap();
          const origOpen = XMLHttpRequest.prototype.open;
          XMLHttpRequest.prototype.open = function (method, url) {
            try {
              xhrInfo.set(this, { url: new URL(String(url), location.href).href, method: String(method || 'GET').toUpperCase() });
            } catch (e) {
              /* ignore */
            }
            return origOpen.apply(this, arguments);
          };
          const origXhrAbort = XMLHttpRequest.prototype.abort;
          XMLHttpRequest.prototype.abort = function () {
            try {
              const info = xhrInfo.get(this);
              if (info) st.aborted.push({ url: info.url, method: info.method, ts: Date.now(), via: 'xhr' });
            } catch (e) {
              /* ignore */
            }
            return origXhrAbort.apply(this, arguments);
          };
        } catch (e) {
          /* ignore */
        }
      });
    } catch (e) {
      state.warnings.push(`addInitScript 失败: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    }
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfailed', onRequestFailed);
    page.on('console', onConsole);
    page.on('pageerror', onPageError);
    page.on('framenavigated', (frame) => {
      try {
        if (frame !== page.mainFrame()) return;
        state.navGen += 1;
        state.navEvents.push({ gen: state.navGen, ts: Date.now(), url: frame.url(), source: 'framenavigated' });
      } catch {
        /* ignore */
      }
    });
    page.on('close', () => {
      state.closed = true;
    });
    return auditor;
  }

  /** 脚本在调用 page.goto 前主动标记一次导航意图（帮助把在途 ERR_ABORTED 归因为导航卸载）。 */
  function markNavigation(url) {
    state.navGen += 1;
    state.navEvents.push({ gen: state.navGen, ts: Date.now(), url: url || '', source: 'intent' });
  }

  function markClosing() {
    state.closed = true;
  }

  /** 等待在途请求、响应体读取任务结束并静默 quietMs。超时返回 timedOut，不抛异常。 */
  async function waitForIdle({ quietMs = 250, timeoutMs = 4000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (state.pending.size === 0 && state.tasks.size === 0 && Date.now() - state.lastActivity >= quietMs) {
        return { idle: true, waited_ms: Date.now() - start, pending: 0, tasks: 0 };
      }
      await sleep(40);
    }
    return { idle: false, timed_out: true, waited_ms: Date.now() - start, pending: state.pending.size, tasks: state.tasks.size };
  }

  /** 判断 console error 与 HTTP / requestfailed 的关联。 */
  function buildConsoleVerdicts() {
    const out = [];
    for (const ce of state.consoleErrors) {
      const e = { ...ce };
      e.verdict = 'unexpected';
      e.reason = '未与白名单 HTTP 响应或已记录网络失败关联的 console.error（独立失败信号）';
      const locUrl = e.location && e.location.url ? e.location.url : '';
      const locPath = locUrl ? safeUrlInfo(locUrl).pathname : '';
      const statusMatch = e.text.match(/status of (\d{3})/i);
      const status = statusMatch ? Number(statusMatch[1]) : null;
      let matched = null;
      if (locPath) {
        // 取同 path 下最近的一条响应（console 事件发生在响应之后）
        for (let i = state.responses.length - 1; i >= 0; i--) {
          const r = state.responses[i];
          if (r.pathname !== locPath) continue;
          if (status && r.status !== status) continue;
          if (r.status >= 400) {
            matched = r;
            break;
          }
        }
      }
      if (matched) {
        if (matched.verdict === 'allowlisted') {
          e.verdict = 'explained_allowlisted_http';
          e.reason = `对应白名单响应 ${matched.allowlist ? matched.allowlist.rule_id : ''}（${matched.method} ${matched.path} → ${matched.status}），浏览器资源错误日志属预期`;
          e.correlated_response = { request_id: matched.request_id, method: matched.method, path: matched.path, status: matched.status };
        } else if (matched.verdict === 'fail') {
          e.verdict = 'correlated_http_failure';
          e.reason = `与已计入失败的 HTTP 响应同源（${matched.method} ${matched.path} → ${matched.status}），不重复计为独立失败`;
          e.correlated_response = { request_id: matched.request_id, method: matched.method, path: matched.path, status: matched.status };
        }
        out.push(e);
        continue;
      }
      // 网络失败（例如 ERR_CONNECTION_REFUSED）的浏览器 console error：与 requestfailed 关联，不重复计失败
      if (/net::ERR_|Failed to load resource: net::/i.test(e.text) && locPath) {
        const rf = [...state.requestfailed].reverse().find((r) => r.pathname === locPath && r.verdict !== 'canceled');
        if (rf) {
          e.verdict = rf.verdict === 'failed' ? 'correlated_requestfailed_failure' : 'correlated_requestfailed_canceled';
          e.reason =
            rf.verdict === 'failed'
              ? `与已计入失败的真实 requestfailed 同源（${rf.failure}），不重复计为独立失败`
              : `与已取消的 requestfailed 同源（${rf.classification}），不计失败`;
          e.correlated_response = { request_id: rf.request_id, method: rf.method, path: rf.path, failure: rf.failure };
          out.push(e);
          continue;
        }
      }
      out.push(e);
    }
    return out;
  }

  function publicResponse(ev) {
    return { ...ev };
  }

  /** 某 route 的请求汇总与全部 4xx/5xx 明细（用于 audit 每路由 JSON）。 */
  function snapshot(route) {
    const responses = state.responses.filter((r) => r.route === route).sort((a, b) => a.seq - b.seq);
    const rfs = state.requestfailed.filter((r) => r.route === route).sort((a, b) => a.seq - b.seq);
    const consoleVerdicts = buildConsoleVerdicts().filter((c) => c.route === route);
    const http4 = responses.filter((r) => r.status >= 400 && r.status < 500);
    const http5 = responses.filter((r) => r.status >= 500);
    const statusCounts = {};
    for (const r of responses) statusCounts[String(r.status)] = (statusCounts[String(r.status)] || 0) + 1;
    return {
      route,
      request_count: new Set(responses.map((r) => r.request_id).concat(rfs.map((r) => r.request_id))).size + rfs.length,
      response_count: responses.length,
      status_counts: statusCounts,
      allowlist_hit_count: responses.filter((r) => r.allowlisted).length,
      failed_response_count: responses.filter((r) => r.verdict === 'fail').length,
      http_4xx: http4,
      http_5xx: http5,
      requestfailed: {
        total: rfs.length,
        failed: rfs.filter((r) => r.verdict === 'failed'),
        canceled: rfs.filter((r) => r.verdict === 'canceled'),
      },
      console_errors: consoleVerdicts,
      responses,
    };
  }

  /** 最终汇总（异步等待所有 body 读取任务）。 */
  async function finalize() {
    try {
      if (state.tasks.size) await Promise.race([Promise.allSettled([...state.tasks]), sleep(6000)]);
    } catch {
      /* ignore */
    }
    // 重新分类 requestfailed（导航事件可能在失败事件之后才到）
    for (const ev of state.requestfailed) {
      const rec = state.requests.get(ev.request) || { navGen: 0, startedAt: 0 };
      // 找到对应的 request 记录（按 request_id）
      let rec2 = null;
      for (const r of state.requests.values()) {
        if (r.id === ev.request_id) {
          rec2 = r;
          break;
        }
      }
      classifyRequestFailure(ev, rec2 || rec);
    }
    const responses = [...state.responses].sort((a, b) => a.seq - b.seq);
    const rfs = [...state.requestfailed].sort((a, b) => a.seq - b.seq);
    const consoleVerdicts = buildConsoleVerdicts();
    const http4 = responses.filter((r) => r.status >= 400 && r.status < 500);
    const http5 = responses.filter((r) => r.status >= 500);
    const statusCounts = {};
    for (const r of responses) statusCounts[String(r.status)] = (statusCounts[String(r.status)] || 0) + 1;

    const failures = [];
    const warnings = [];
    for (const r of responses) {
      if (r.verdict !== 'fail') continue;
      failures.push({
        kind: r.classification,
        message: `HTTP ${r.status} ${r.method} ${r.path}（${r.classification}）：${r.reason}${r.body_excerpt ? `；body: ${r.body_excerpt.slice(0, 160)}` : ''}${fmtCtx(r)}`,
        route: r.route,
        page: r.page,
        viewport: r.viewport,
        group: r.group,
        method: r.method,
        path: r.path,
        url: r.url,
        status: r.status,
        classification: r.classification,
        body_excerpt: r.body_excerpt,
        ts: r.ts,
      });
    }
    for (const f of rfs) {
      if (f.verdict === 'failed') {
        failures.push({
          kind: 'requestfailed',
          message: `requestfailed ${f.method} ${f.path}（${f.failure}）：${f.reason}${fmtCtx(f)}`,
          route: f.route,
          page: f.page,
          viewport: f.viewport,
          group: f.group,
          method: f.method,
          path: f.path,
          url: f.url,
          failure: f.failure,
          ts: f.ts,
        });
      } else if (f.canceled_reason === 'unattributed_abort') {
        warnings.push(`未归因的 net::ERR_ABORTED（按取消记录，不计失败）：${f.method} ${f.path}${fmtCtx(f)}`);
      }
    }
    for (const c of consoleVerdicts) {
      if (c.verdict === 'unexpected') {
        failures.push({
          kind: 'console_error',
          message: `console.error（未与白名单 HTTP/网络失败关联）：${String(c.text).slice(0, 240)}${c.location && c.location.path ? ` @ ${c.location.path}` : ''}${fmtCtx(c)}`,
          route: c.route,
          page: c.page,
          viewport: c.viewport,
          group: c.group,
          text: c.text,
          location: c.location,
          ts: c.ts,
        });
      }
    }
    // 白名单规则命中次数校验
    const hitsByRule = new Map();
    for (const h of state.allowlistHits) hitsByRule.set(h.rule_id, (hitsByRule.get(h.rule_id) || 0) + 1);
    const rulesOut = rules.map((r) => {
      const hitCount = hitsByRule.get(r.id) || 0;
      return {
        ...r,
        hit_count: hitCount,
        hits: state.allowlistHits.filter((h) => h.rule_id === r.id).map((h) => ({ route: h.route, page: h.page, viewport: h.viewport, group: h.group, method: h.method, path: h.path, status: h.status })),
      };
    });
    for (const r of rules) {
      const hitCount = hitsByRule.get(r.id) || 0;
      if (r.expected_hits !== undefined && hitCount !== r.expected_hits) {
        failures.push({
          kind: 'allowlist_expectation',
          message: `测试 fixture 白名单 ${r.id} 实际命中 ${hitCount} 次，预期 ${r.expected_hits} 次（${r.method} ${r.path} → ${r.status}）${r.comment ? `：${r.comment}` : ''}`,
          rule_id: r.id,
          method: r.method,
          path: r.path,
          status: r.status,
        });
      }
      if (r.kind === 'qa_unreachable_doris' && hitCount === 0) {
        warnings.push(`QA 白名单规则 ${r.id} 未命中任何响应（可能该接口本次未失败或已修复；规则仍记录在案）`);
      }
    }
    const pendingAtFinalize = [...state.pending].map((rec) => ({
      request_id: rec.id,
      method: rec.method,
      url: rec.url,
      path: pathnameOf(rec.url),
      resourceType: rec.resourceType,
      started_at: new Date(rec.startedAt).toISOString(),
      ...rec.ctx,
    }));
    if (pendingAtFinalize.length) warnings.push(`finalize 时仍有 ${pendingAtFinalize.length} 个请求在途（未完成）`);

    const routeSet = new Set();
    for (const r of responses) if (r.route) routeSet.add(r.route);
    for (const f of rfs) if (f.route) routeSet.add(f.route);
    for (const c of consoleVerdicts) if (c.route) routeSet.add(c.route);
    const routeSummaries = {};
    for (const route of routeSet) {
      const rs = responses.filter((r) => r.route === route);
      const rf = rfs.filter((r) => r.route === route);
      routeSummaries[route] = {
        response_count: rs.length,
        http_4xx_count: rs.filter((r) => r.status >= 400 && r.status < 500).length,
        http_5xx_count: rs.filter((r) => r.status >= 500).length,
        allowlist_hit_count: rs.filter((r) => r.allowlisted).length,
        failed_response_count: rs.filter((r) => r.verdict === 'fail').length,
        requestfailed_failed: rf.filter((r) => r.verdict === 'failed').length,
        requestfailed_canceled: rf.filter((r) => r.verdict === 'canceled').length,
        console_unexpected: consoleVerdicts.filter((c) => c.route === route && c.verdict === 'unexpected').length,
      };
    }

    const totals = {
      requests: state.requestSeq,
      responses: responses.length,
      responses_ok: responses.filter((r) => r.status < 400).length,
      responses_4xx: http4.length,
      responses_5xx: http5.length,
      allowlisted: responses.filter((r) => r.allowlisted).length,
      mocked_responses: responses.filter((r) => r.mocked).length,
      failed_responses: responses.filter((r) => r.verdict === 'fail').length,
      requestfailed_total: rfs.length,
      requestfailed_failed: rfs.filter((r) => r.verdict === 'failed').length,
      canceled: rfs.filter((r) => r.verdict === 'canceled').length,
      console_errors_total: consoleVerdicts.length,
      console_errors_expected_allowlisted: consoleVerdicts.filter((c) => c.verdict === 'explained_allowlisted_http').length,
      console_errors_correlated_http_failure: consoleVerdicts.filter((c) => c.verdict === 'correlated_http_failure').length,
      console_errors_correlated_requestfailed: consoleVerdicts.filter((c) => c.verdict === 'correlated_requestfailed_failure' || c.verdict === 'correlated_requestfailed_canceled').length,
      console_errors_unexpected: consoleVerdicts.filter((c) => c.verdict === 'unexpected').length,
      page_errors: state.pageErrors.length,
      pending_at_finalize: pendingAtFinalize.length,
    };

    return {
      auditor: opts.name || 'http-audit',
      generated_at: nowIso(),
      base: opts.base || null,
      restrict_origin: restrictOrigin,
      allowlist: {
        enabled: rules.length > 0,
        auth_mode: opts.authMode || null,
        qa_allow_unreachable_doris: Boolean(opts.qaAllowUnreachableDoris),
        rules: rulesOut,
        hits: state.allowlistHits,
      },
      totals,
      http_4xx: http4,
      http_5xx: http5,
      failed_responses: responses.filter((r) => r.verdict === 'fail'),
      allowlist_hits: state.allowlistHits,
      requestfailed: {
        total: rfs.length,
        failed: rfs.filter((r) => r.verdict === 'failed'),
        canceled: rfs.filter((r) => r.verdict === 'canceled'),
      },
      console_errors: consoleVerdicts,
      page_errors: state.pageErrors,
      route_summaries: routeSummaries,
      responses,
      pending_requests: pendingAtFinalize,
      failures,
      warnings: [...state.warnings, ...warnings],
    };
  }

  function fmtCtx(e) {
    const parts = [];
    if (e.viewport) parts.push(`viewport=${e.viewport}`);
    if (e.route) parts.push(`route=${e.route}`);
    if (e.page && e.page !== e.route) parts.push(`page=${e.page}`);
    if (e.group) parts.push(`group=${e.group}`);
    return parts.length ? `（${parts.join(', ')}）` : '';
  }

  const auditor = {
    id: randomUUID(),
    rules,
    addRule(rule) {
      const v = validateAllowlistRule(rule, rules.length);
      rules.push(v);
      return v;
    },
    attach,
    waitForIdle,
    snapshot,
    finalize,
    markNavigation,
    markClosing,
    markMock,
    getState: () => state,
    currentPending: () => state.pending.size,
    buildConsoleVerdicts,
  };
  return auditor;
}

/**
 * 给 page.route 套一层记录：只有 handler 真正调用 route.fulfill(...) 时才把该请求标记为 mocked。
 * 必须在注册任何 page.route 之前调用（behavior 脚本在 auditor.attach 之后立即调用）。
 * 通过 Proxy 转发 route 的其它方法（continue/abort/request/…），不改变既有 handler 行为。
 */
export function instrumentPageRoutes(page, auditor) {
  if (!page || !auditor || typeof auditor.markMock !== 'function') return;
  if (page.__d2xRoutesWrapped) return;
  page.__d2xRoutesWrapped = true;
  const origRoute = page.route.bind(page);
  page.route = function wrappedRoute(url, handler, options) {
    const wrapped = async (route) => {
      const req = route.request();
      let proxy = route;
      try {
        proxy = new Proxy(route, {
          get(target, prop) {
            if (prop === 'fulfill') {
              return (...args) => {
                try {
                  auditor.markMock(req, { pattern: typeof url === 'string' ? url : String(url), kind: 'page.route.fulfill' });
                } catch {
                  /* ignore */
                }
                return target.fulfill(...args);
              };
            }
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      } catch {
        proxy = route;
      }
      return handler(proxy);
    };
    return origRoute(url, wrapped, options);
  };
}

/** 把审计 finalize 的 failures 转成脚本 assert 用的消息数组。 */
export function auditFailureMessages(httpResult, prefix = '') {
  const p = prefix ? prefix + ' ' : '';
  return (httpResult.failures || []).map((f) => `${p}[${f.kind}] ${f.message}`);
}
