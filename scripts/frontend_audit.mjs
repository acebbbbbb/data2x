#!/usr/bin/env node
/**
 * DATA2X 前端真实浏览器验收（Playwright + 系统 Edge / Chromium）
 *
 * 用法（先 `cd web && npm run build`，并启动 data2x 服务）：
 *   node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 \
 *        --out=docs/audit/frontend-screenshots --json=docs/audit/frontend-audit.json
 *
 * 可选：`--auth-base=http://127.0.0.1:18878 --user=admin --pass=...` 额外验证登录页提示、错误口令、登录/刷新/退出。
 * 依赖：系统已装 `playwright`（本地或 `@playwright/mcp` 全局包）与 Chromium/Edge；不安装浏览器。
 * 退出码：0 全部通过；1 有失败断言；2 运行环境错误。
 *
 * 断言口径见 docs/audit/DATA2X_FRONTEND_REMEDIATION_REPORT.md「验证方法」。
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '');
const AUTH_BASE = args['auth-base'] ? String(args['auth-base']).replace(/\/$/, '') : '';
const OUT = path.resolve(args.out || 'docs/audit/frontend-screenshots');
const JSON_OUT = path.resolve(args.json || 'docs/audit/frontend-audit.json');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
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
const KEY_SHOTS = new Set(['dashboard', 'jobs', 'runs', 'dataapi', 'settings']);

function loadPlaywright() {
  const candidates = [
    'playwright',
    'playwright-core',
    path.join(process.env.APPDATA || '', 'npm/node_modules/@playwright/mcp/node_modules/playwright'),
    path.join(process.env.APPDATA || '', 'npm/node_modules/playwright'),
    path.join(process.env.APPDATA || '', 'npm/node_modules/playwright-core'),
  ];
  for (const c of candidates) {
    try {
      return require(c);
    } catch {
      /* try next */
    }
  }
  throw new Error('找不到 playwright 模块：请 npm i -D playwright 或设置 NODE_PATH');
}

const failures = [];
const warnings = [];
function assert(cond, msg) {
  if (!cond) failures.push(msg);
}
function warn(cond, msg) {
  if (!cond) warnings.push(msg);
}

const browserPath = EDGE;
const pw = loadPlaywright();

async function launch() {
  const opts = { headless: true, args: ['--disable-gpu', '--force-device-scale-factor=1'] };
  try {
    if (existsSync(browserPath)) opts.executablePath = browserPath;
    else if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) opts.executablePath = process.env.CHROME_PATH;
    return await pw.chromium.launch(opts);
  } catch (e) {
    // 某些环境没有系统 Edge，回退 Playwright 自带 Chromium（若已安装）
    return await pw.chromium.launch({ headless: true, args: opts.args });
  }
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
      }));
    const cards = [...document.querySelectorAll('.card, .stat')];
    const glassyCards = cards
      .filter((el) => {
        const cs = getComputedStyle(el);
        return cs.backdropFilter && cs.backdropFilter !== 'none';
      })
      .map((el) => el.className);
    const transparentCards = [];
    for (const el of cards) {
      const cs = getComputedStyle(el);
      const rg = [...cs.backgroundImage.matchAll(/rgba?\(([^)]+)\)/g)].map((m) => {
        const p = m[1].split(/[,/]/).map((x) => x.trim());
        return p.length >= 4 ? parseFloat(p[3]) : 1;
      });
      const bgc = cs.backgroundColor.match(/rgba?\(([^)]+)\)/);
      const alpha = bgc ? (bgc[1].split(/[,/]/).length >= 4 ? parseFloat(bgc[1].split(/[,/]/)[3]) : 1) : 0;
      const opaque = rg.length ? rg.every((a) => a >= 0.999) : alpha >= 0.999;
      if (!opaque) transparentCards.push({ cls: String(el.className).slice(0, 60), bg: cs.backgroundImage || cs.backgroundColor });
    }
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
    const clipped = [];
    for (const el of all) {
      if (!vis(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.textOverflow !== 'ellipsis' && cs.overflow !== 'hidden') continue;
      if (el.scrollWidth > el.clientWidth + 2 && el.textContent.trim()) {
        clipped.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || '').slice(0, 60),
          text: el.textContent.trim().slice(0, 30),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        });
      }
    }
    const clSample = [...new Map(clipped.map((x) => [`${x.tag}.${x.cls}`, x])).values()].slice(0, 10);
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
      cards: cards.length,
      glassyCards,
      transparentCards: transparentCards.slice(0, 6),
      overflowEls: overflowSample,
      tinyFonts: tinySample,
      tinyFontCount: tiny.length,
      clipped: clSample,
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

async function runViewportAudit(browser, vp, report) {
  const { context, page, consoleErrors, pageErrors } = await newPage(browser, vp);
  const result = { viewport: vp.name, routes: [], consoleErrors: [], pageErrors: [] };
  try {
    for (const [name, url] of ROUTES) {
      await settleRoute(page, url);
      const m = await page.evaluate(collectMetrics);
      m.route = name;
      m.expectedH1 = m.h1.length > 0;
      result.routes.push(m);
      assert(m.h1.length > 0, `[${vp.name}] ${url}: 缺少 h1`);
      assert(m.navLinks === 14, `[${vp.name}] ${url}: 导航入口=${m.navLinks}，应为 14`);
      assert(m.docScrollWidth <= vp.width + 1, `[${vp.name}] ${url}: 页面横向溢出 docScrollWidth=${m.docScrollWidth} > ${vp.width}`);
      assert(m.overflowEls.length === 0, `[${vp.name}] ${url}: 视口外元素 ${JSON.stringify(m.overflowEls.slice(0, 4))}`);
      assert(!!m.mainView, `[${vp.name}] ${url}: 缺少 main.view`);
      if (m.mainView) {
        assert(m.mainView.nestedViewCount === 0, `[${vp.name}] ${url}: main.view 内嵌套 .view ×${m.mainView.nestedViewCount}`);
        assert(m.mainView.overflowY === 'auto' || m.mainView.overflowY === 'scroll', `[${vp.name}] ${url}: .view 非滚动容器 (${m.mainView.overflowY})`);
      }
      if (m.topbar && m.mainView) {
        assert(Math.abs(m.topbar.height - m.mainView.paddingTop) <= 1, `[${vp.name}] ${url}: 顶栏高 ${m.topbar.height} ≠ .view padding-top ${m.mainView.paddingTop}`);
      }
      assert(m.glassyCards.length === 0, `[${vp.name}] ${url}: 内容卡使用了 backdrop-filter: ${m.glassyCards.join(',')}`);
      assert(m.transparentCards.length === 0, `[${vp.name}] ${url}: 内容卡非不透明背景: ${JSON.stringify(m.transparentCards.slice(0, 2))}`);
      const badScroll = m.nonMainVerticalScrollers.filter((s) => !s.cls.includes('sheet-body') && !s.cls.includes('code') && s.tag !== 'textarea');
      if (badScroll.length) {
        // 嵌套纵向滚动：P1-01 的核心检查；记录为失败并附滚动体尺寸
        assert(false, `[${vp.name}] ${url}: 存在嵌套纵向滚动 ${JSON.stringify(badScroll.slice(0, 3))}`);
      }
      if (m.tinyFonts.length) {
        // 11px 仅允许元信息；这里只做报告级提醒，人工在 JSON 查看具体类名
        warn(false, `[${vp.name}] ${url}: <12px 文本 ${JSON.stringify(m.tinyFonts.slice(0, 5))}`);
      }
      if (KEY_SHOTS.has(name) || (vp.name === '1440x900' && ['health', 'modeling', 'connections', 'catalog'].includes(name))) {
        const f = path.join(OUT, `${vp.name}-${name}.png`);
        await page.screenshot({ path: f });
      }
    }
    // 通过点击导航（而非 goto）验证路由与滚动重置：桌面点侧栏，手机开抽屉
    await settleRoute(page, '/');
    const desktop = vp.width > 1024;
    if (desktop) {
      await page.locator('#app-nav a', { hasText: '运行监控' }).click();
      await page.waitForURL(/\/runs(\?|$)/);
      await waitIdle(page);
      const crumb = await page.locator('.topbar h1').innerText();
      assert(crumb.includes('运行监控'), `[${vp.name}] 点击导航未到达运行监控: h1=${crumb}`);
      // 侧栏折叠/展开
      const btn = page.locator('.rail-icon-btn[aria-label="折叠侧栏导航"]');
      if (await btn.count()) {
        await btn.click();
        await waitIdle(page);
        const cols = await page.evaluate(() => getComputedStyle(document.querySelector('.shell')).gridTemplateColumns);
        assert(cols.includes('76px'), `[${vp.name}] 折叠侧栏后 grid=${cols}`);
        const back = page.locator('.rail-icon-btn[aria-label="展开侧栏导航"]');
        assert((await back.count()) > 0, `[${vp.name}] 折叠后缺少展开按钮`);
        await back.click();
        await waitIdle(page);
      } else {
        assert(false, `[${vp.name}] 找不到折叠侧栏按钮`);
      }
    } else {
      const open = page.locator('.menu-btn[aria-label="打开导航"]');
      assert((await open.count()) > 0, `[${vp.name}] 窄屏缺少打开导航按钮`);
      if (await open.count()) {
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
        assert(openState.cls.includes('drawer-open') && openState.visible, `[${vp.name}] 抽屉未打开: ${JSON.stringify(openState)}`);
        await page.screenshot({ path: path.join(OUT, `${vp.name}-drawer-open.png`) });
        // 点导航并自动关抽屉
        await page.locator('#app-nav a', { hasText: '运行监控' }).click();
        await page.waitForURL(/\/runs(\?|$)/);
        await waitIdle(page);
        const closed = await page.evaluate(() => document.querySelector('.shell').className);
        assert(!closed.includes('drawer-open'), `[${vp.name}] 点击导航后抽屉未关闭`);
      }
      // Esc 关闭抽屉 + 焦点归还
      if (await open.count()) {
        await open.click();
        await waitIdle(page);
        await page.keyboard.press('Escape');
        await waitIdle(page);
        const after = await page.evaluate(() => ({
          cls: document.querySelector('.shell').className,
          active: document.activeElement?.getAttribute('aria-label') || document.activeElement?.className || '',
        }));
        assert(!after.cls.includes('drawer-open'), `[${vp.name}] Esc 未关闭抽屉`);
        assert(String(after.active).includes('打开导航'), `[${vp.name}] Esc 关闭抽屉后焦点未归还: ${after.active}`);
      }
    }
    // 控制台：/api/auth/me 在 AUTH=off 下预期 401；其它 error 视为失败
    const unexpected = consoleErrors.filter((t) => !/401|Failed to load resource/.test(t));
    result.consoleErrors = consoleErrors;
    result.pageErrors = pageErrors;
    assert(pageErrors.length === 0, `[${vp.name}] 页面 JS 异常: ${pageErrors.slice(0, 2).join(' | ')}`);
    assert(unexpected.length === 0, `[${vp.name}] 控制台错误: ${unexpected.slice(0, 3).join(' | ')}`);
  } finally {
    await context.close();
  }
  report.viewports.push(result);
}

async function runAuthFlow(browser, report) {
  if (!AUTH_BASE) return;
  const vp = { name: '1440x900-auth', width: 1440, height: 900 };
  const { context, page, consoleErrors, pageErrors } = await newPage(browser, vp);
  const auth = { base: AUTH_BASE, steps: [], ok: false };
  const step = (name, ok, detail = '') => {
    auth.steps.push({ name, ok, detail });
    assert(ok, `[auth] ${name}${detail ? ': ' + detail : ''}`);
  };
  try {
    // 1) 未登录访问受保护页 → 登录页保留 next；提示中性且不含 admin/admin
    await page.goto(AUTH_BASE + '/settings', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.login-card', { timeout: 15000 });
    const hint = await page.locator('.login-hint').innerText();
    const bodyText = await page.locator('body').innerText();
    step('未登录重定向到登录页', page.url().includes('/login?next=%2Fsettings') || page.url().includes('/login?next=/settings'), page.url());
    step('登录提示不提供默认口令', !/admin\s*\/\s*admin|admin\/admin/i.test(bodyText) && /部署|管理员/.test(hint), hint.slice(0, 80));
    await page.screenshot({ path: path.join(OUT, '1440x900-login.png') });
    // 2) 错误口令 → 错误提示，留在登录页
    await page.locator('input[autocomplete=username]').fill(args.user || 'admin');
    await page.locator('input[type=password]').fill('definitely-wrong-password-123');
    await page.locator('button[type=submit]').click();
    // 调试构建的 PBKDF2-HMAC-SHA256（10 万次迭代）校验比 release 慢（实测一次失败登录约 13.6s），
    // 因此错误提示与正确登录都要给足超时；生产 release 通常 <1s。
    await page.waitForSelector('.login-err', { timeout: 45000 });
    const loginErr = await page.locator('.login-err').innerText();
    step('错误口令有明确错误提示且留在登录页', loginErr.length > 0 && page.url().includes('/login'), loginErr);
    // 3) 正确口令 → 跳回 next，刷新后保持会话
    if (args.pass) {
      await page.locator('input[type=password]').fill(args.pass);
      await page.locator('button[type=submit]').click();
      await page.waitForURL('**/settings', { timeout: 45000 });
      await page.waitForSelector('main.view');
      await waitIdle(page);
      step('正确口令登录并回到 next', page.url().endsWith('/settings'), page.url());
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('main.view', { timeout: 15000 });
      step('刷新后会话保持', page.url().endsWith('/settings') && (await page.locator('main.view').count()) === 1, page.url());
      // 4) 退出 → 登录页，再回受保护页仍拦截
      const out = page.locator('.logout-btn');
      step('登录态可见退出按钮', (await out.count()) === 1);
      if (await out.count()) {
        await out.click();
        await page.waitForURL('**/login', { timeout: 10000 });
        step('退出后到登录页', page.url().includes('/login'), page.url());
        await page.goto(AUTH_BASE + '/runs', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.login-card', { timeout: 10000 });
        step('退出后受保护页再次被拦截', page.url().includes('/login'), page.url());
      }
      auth.ok = auth.steps.every((s) => s.ok);
    } else {
      auth.ok = auth.steps.every((s) => s.ok);
    }
    auth.consoleErrors = consoleErrors;
    auth.pageErrors = pageErrors;
    assert(pageErrors.length === 0, `[auth] 页面 JS 异常: ${pageErrors.slice(0, 2).join(' | ')}`);
  } finally {
    await context.close();
  }
  report.auth = auth;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const report = { generatedAt: new Date().toISOString(), base: BASE, authBase: AUTH_BASE || null, browser: browserPath, viewports: [], failures: [], warnings: [] };
  const browser = await launch();
  try {
    if (!args['auth-only']) for (const vp of VIEWPORTS) await runViewportAudit(browser, vp, report);
    if (AUTH_BASE) await runAuthFlow(browser, report);
  } finally {
    await browser.close();
  }
  report.failures = [...failures];
  report.warnings = [...warnings];
  writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));
  const totalRoutes = report.viewports.reduce((n, v) => n + v.routes.length, 0);
  console.log(`frontend_audit: ${report.viewports.length} viewports, ${totalRoutes} route checks, ${report.auth ? report.auth.steps.length + ' auth steps, ' : ''}${failures.length} failures, ${warnings.length} warnings`);
  if (failures.length) {
    console.log('FAILURES:');
    for (const f of failures.slice(0, 40)) console.log(' - ' + f);
    if (failures.length > 40) console.log(` ... 另有 ${failures.length - 40} 条，见 ${JSON_OUT}`);
  }
  console.log('JSON: ' + JSON_OUT);
  console.log('screenshots: ' + OUT);
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => {
  console.error('frontend_audit fatal:', e);
  process.exitCode = 2;
});
