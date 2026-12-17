#!/usr/bin/env node
/**
 * Round 6 CAPTURE-SCRIPT-04 负向/边界自测（本地确定性 fixture，不依赖 QA 18877 / 产品 build）。
 *
 * 覆盖：
 * 1) 正式 `scripts/frontend_capture.mjs` 导出的 `findEditableJobAction`：
 *    - group-child 虚拟行可选（优先已渲染的可编辑行，不点其它按钮）；
 *    - loose-job 虚拟行可选；
 *    - 当前窗口只有 group-header（高行）时，会驱动虚拟滚动容器把可编辑行滚入窗口后才查找/点击；
 *    - 行内无「编辑」按钮时明确失败 `editable-job-action-not-found`，不误点 运行/暂停/删除 等；
 *    - 仅提供「更多操作」菜单时可从菜单「编辑」进入（via=row-more-menu-edit）；
 *    - 空列表 → `editable-job-row-not-found`（含“任务列表为空”）；
 *    - 只有 group-header、无可编辑行 → `editable-job-row-not-found`（不误点管理子任务等）；
 *    - 列表加载失败 → `job-list-load-error`。
 * 2) 直接运行正式 producer（不是 local copy）对空列表 fixture：
 *    `scripts/frontend_capture.mjs --only=job-modal-edit,target-table-picker` 必须 exit 1，
 *    4 个 overlay 结果失败且 error 带 `editable-job-row-not-found`，0 张成功截图，0 次其它按钮点击。
 *
 * 用法：node scripts/frontend_capture_selftest.mjs [--json=docs/audit/frontend-capture-round6-selftest.json]
 */
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, normalizeRepoRel } from './lib/audit-meta.mjs';
import { findEditableJobAction } from './frontend_capture.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_JSON = path.resolve(args.json || 'docs/audit/frontend-capture-round6-selftest.json');
const TMP = path.join(ROOT, 'data', '_testtmp', 'r6-capture-selftest');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const pwInfo = loadPlaywright();
const pw = pwInfo.pw;

function shell({ title, loaded = 0, error = '', body, script = '' }) {
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    `<title>${title}</title>`,
    '<style>body{margin:0;font:14px sans-serif}.jobs-vlist{position:relative;overflow-y:auto;height:120px;width:360px}.vrow{position:relative}.jobs-filter{height:20px}</style>',
    '</head><body>',
    `<div class="jobs-page" data-jobs-loading="0" data-jobs-loading-more="0" data-jobs-loaded="${loaded}" data-jobs-total="${loaded}" data-jobs-matched-tasks="${loaded}" data-jobs-error="${error}" data-jobs-has-more="0">`,
    '<div class="jobs-filter"></div>',
    '<div class="jobs-list">',
    body,
    '</div>',
    '<button type="button" data-outside="new-task">新建任务</button>',
    '</div>',
    '<script>',
    'window.__clicked = null;',
    'document.addEventListener("click", function (e) { var b = e.target.closest ? e.target.closest("button") : null; if (!b) return; window.__clicked = { text: (b.textContent || "").trim(), label: b.getAttribute("aria-label") || "", job: b.getAttribute("data-job") || null, outside: b.getAttribute("data-outside") || null }; });',
    script,
    '</script></body></html>',
  ].join('\n');
}

function button(text, job, attrs = '') {
  return `<button type="button"${job ? ` data-job="${job}"` : ''} ${attrs}>${text}</button>`;
}

function editableRow(key, kind, jobId, inner = '') {
  const cls = kind === 'loose-job' ? 'jobcard' : 'gcard gcard-child';
  return `<div class="vrow" role="listitem" tabindex="-1" data-vrow-key="${key}" data-vrow-kind="${kind}" data-job-id="${jobId}"><div class="${cls}"><div class="jr">${button('运行', jobId)}${button('暂停', jobId)}<button type="button" data-job="${jobId}">编辑</button>${inner}</div></div></div>`;
}

function headerRow(key = 'g:1', jobId = 1) {
  return `<div class="vrow" role="listitem" tabindex="-1" data-vrow-key="${key}" data-vrow-kind="group-header" data-job-id="${jobId}"><article class="gcard gcard-head"><button type="button">运行全部</button><button type="button">管理子任务</button><button type="button">解散</button></article></div>`;
}

function snapshotScript({ loadedEntries, rowKeys, renderedKeys, totalHeight }) {
  const entryKeys = rowKeys.filter((k) => !k.startsWith('k:'));
  const renderedRows = renderedKeys.length;
  const allKinds = {
    groupHeader: rowKeys.filter((k) => k.startsWith('g:')).length,
    groupChild: rowKeys.filter((k) => k.startsWith('k:')).length,
    looseJob: rowKeys.filter((k) => k.startsWith('j:')).length,
  };
  const renderedKinds = {
    groupHeader: renderedKeys.filter((k) => k.startsWith('g:')).length,
    groupChild: renderedKeys.filter((k) => k.startsWith('k:')).length,
    looseJob: renderedKeys.filter((k) => k.startsWith('j:')).length,
  };
  return [
    `window.__D2X_JOBS_VIRTUAL__ = { snapshot: function () { return {`,
    `virtualized: true, loadedEntries: ${loadedEntries}, loadedRows: ${rowKeys.length}, renderedEntries: ${renderedRows}, renderedRows: ${renderedRows},`,
    `entryKeys: ${JSON.stringify(entryKeys)}, rowKeys: ${JSON.stringify(rowKeys)}, renderedKeys: ${JSON.stringify(renderedKeys)},`,
    `totalHeight: ${totalHeight}, scrollTop: 0, viewportHeight: 120, renderedKinds: ${JSON.stringify(renderedKinds)}, allKinds: ${JSON.stringify(allKinds)},`,
    `accumulator: { entryCount: ${loadedEntries}, rowCount: ${rowKeys.length}, kindCounts: ${JSON.stringify(allKinds)} } }; } };`,
  ].join('\n');
}

function fixtures() {
  const f = {};

  f['group-child'] = shell({
    title: 'fixture group-child',
    loaded: 3,
    body: [
      '<div class="jobs-vlist" data-jobs-virtual-scroll>',
      headerRow('g:1', 1),
      editableRow('k:1:2', 'group-child', 2),
      editableRow('k:1:3', 'group-child', 3),
      '</div>',
    ].join('\n'),
    script: snapshotScript({ loadedEntries: 3, rowKeys: ['g:1', 'k:1:2', 'k:1:3', 'j:4'], renderedKeys: ['g:1', 'k:1:2'], totalHeight: 160 }),
  });

  f['loose-job'] = shell({
    title: 'fixture loose-job',
    loaded: 2,
    body: ['<div class="jobs-vlist" data-jobs-virtual-scroll>', editableRow('j:4', 'loose-job', 4), '</div>'].join('\n'),
    script: snapshotScript({ loadedEntries: 2, rowKeys: ['g:1', 'k:1:2', 'j:4'], renderedKeys: ['j:4'], totalHeight: 120 }),
  });

  // 高 group-header（220px）盖住 100px 视口，初始只渲染 header（不可编辑）；
  // 只有滚动容器后，group-child k:1:101 才进入 renderedKeys / DOM。
  const rows = [
    { key: 'g:1', kind: 'group-header', jobId: 1, top: 0, height: 220 },
    { key: 'k:1:101', kind: 'group-child', jobId: 101, top: 220, height: 60 },
    { key: 'k:1:102', kind: 'group-child', jobId: 102, top: 280, height: 60 },
    { key: 'j:201', kind: 'loose-job', jobId: 201, top: 340, height: 60 },
    { key: 'j:202', kind: 'loose-job', jobId: 202, top: 400, height: 60 },
  ];
  const total = 460;
  const scrollScript = [
    `var __rows = ${JSON.stringify(rows)};`,
    'var __sc = document.querySelector(".jobs-vlist"); var __inner = __sc.querySelector(".jobs-vlist-spacer") || __sc;',
    'window.__scrollEvents = 0;',
    'function __renderV() {',
    '  var top = __sc.scrollTop, vh = __sc.clientHeight || 100;',
    '  var vis = __rows.filter(function (r) { return r.top < top + vh && r.top + r.height > top; });',
    '  window.__renderedKeys = vis.map(function (r) { return r.key; });',
    '  __sc.innerHTML = \'<div class="jobs-vlist-spacer" style="position:relative;height:' + total + 'px"></div>\' + vis.map(function (r) {',
    '    var style = "position:absolute;left:0;right:0;top:" + r.top + "px;height:" + r.height + "px;";',
    '    if (r.kind === "group-header") return \'<div class="vrow" role="listitem" tabindex="-1" style="\' + style + \'" data-vrow-key="\' + r.key + \'" data-vrow-kind="\' + r.kind + \'" data-job-id="\' + r.jobId + \'"><article class="gcard gcard-head"><button type="button">运行全部</button><button type="button">管理子任务</button></article></div>\';',
    '    return \'<div class="vrow" role="listitem" tabindex="-1" style="\' + style + \'" data-vrow-key="\' + r.key + \'" data-vrow-kind="\' + r.kind + \'" data-job-id="\' + r.jobId + \'"><div class="gcard gcard-child"><div class="jr"><button type="button">运行</button><button type="button">暂停</button><button type="button" data-job="\' + r.jobId + \'">编辑</button></div></div></div>\';',
    '  }).join("");',
    '  window.__D2X_JOBS_VIRTUAL__.snapshot = function () {',
    '    var rk = window.__renderedKeys || [];',
    '    var all = __rows.map(function (r) { return r.key; });',
    '    return { virtualized: true, loadedEntries: 3, loadedRows: all.length, renderedEntries: rk.length, renderedRows: rk.length, entryKeys: ["g:1","j:201","j:202"], rowKeys: all, renderedKeys: rk, totalHeight: ' + total + ', scrollTop: __sc.scrollTop, viewportHeight: __sc.clientHeight || 100, renderedKinds: { groupHeader: rk.filter(function (k) { return k.indexOf("g:") === 0; }).length, groupChild: rk.filter(function (k) { return k.indexOf("k:") === 0; }).length, looseJob: rk.filter(function (k) { return k.indexOf("j:") === 0; }).length }, allKinds: { groupHeader: 1, groupChild: 2, looseJob: 2 }, accumulator: { entryCount: 3, rowCount: all.length, kindCounts: { groupHeader: 1, groupChild: 2, looseJob: 2 } } };',
    '  };',
    '}',
    'window.__D2X_JOBS_VIRTUAL__ = { snapshot: function () { return null; } };',
    '__sc.addEventListener("scroll", function () { window.__scrollEvents += 1; __renderV(); });',
    '__renderV();',
  ].join('\n');
  f.scroll = shell({
    title: 'fixture scroll',
    loaded: 3,
    body: '<div class="jobs-vlist" data-jobs-virtual-scroll style="height:100px"><div class="jobs-vlist-spacer" style="position:relative;height:460px"></div></div>',
    script: scrollScript,
  });

  f.empty = shell({
    title: 'fixture empty',
    loaded: 0,
    body: '<div class="empty-card" data-jobs-empty="all"><strong>还没有同步任务</strong><p>空列表 fixture</p></div><button type="button" data-outside="empty-main">新建第一个任务</button>',
    script: '/* empty list: no virtual hook, just like JobsVirtualList unmounted in the real app */',
  });

  f['headers-only'] = shell({
    title: 'fixture headers-only',
    loaded: 1,
    body: ['<div class="jobs-vlist" data-jobs-virtual-scroll>', headerRow('g:1', 1), '</div>'].join('\n'),
    script: snapshotScript({ loadedEntries: 1, rowKeys: ['g:1'], renderedKeys: ['g:1'], totalHeight: 80 }),
  });

  f['no-edit-action'] = shell({
    title: 'fixture no-edit-action',
    loaded: 1,
    body: [
      '<div class="jobs-vlist" data-jobs-virtual-scroll>',
      headerRow('g:1', 1),
      '<div class="vrow" role="listitem" tabindex="-1" data-vrow-key="k:1:2" data-vrow-kind="group-child" data-job-id="2"><div class="gcard gcard-child"><div class="jr">',
      button('运行', 2), button('暂停', 2), button('删除', 2),
      '</div></div></div>',
      '</div>',
    ].join('\n'),
    script: snapshotScript({ loadedEntries: 1, rowKeys: ['g:1', 'k:1:2'], renderedKeys: ['g:1', 'k:1:2'], totalHeight: 150 }),
  });

  f['more-menu'] = shell({
    title: 'fixture more-menu',
    loaded: 1,
    body: [
      '<div class="jobs-vlist" data-jobs-virtual-scroll>',
      headerRow('g:1', 1),
      '<div class="vrow" role="listitem" tabindex="-1" data-vrow-key="k:1:2" data-vrow-kind="group-child" data-job-id="2"><div class="gcard gcard-child"><div class="jr">',
      button('运行', 2), button('暂停', 2), button('更多操作', 2, 'data-more="1" aria-label="更多操作"'),
      '<div id="row-menu" role="menu" hidden><button type="button" role="menuitem" data-job="2">编辑</button><button type="button" role="menuitem">删除</button></div>',
      '</div></div></div>',
      '</div>',
    ].join('\n'),
    script: [
      snapshotScript({ loadedEntries: 1, rowKeys: ['g:1', 'k:1:2'], renderedKeys: ['g:1', 'k:1:2'], totalHeight: 150 }),
      'document.addEventListener("click", function (e) { var b = e.target.closest ? e.target.closest("button") : null; if (b && b.getAttribute("data-more") === "1") { document.getElementById("row-menu").hidden = false; } });',
    ].join('\n'),
  });

  f['load-error'] = shell({
    title: 'fixture load-error',
    loaded: 0,
    error: 'load',
    body: '<div class="state-card" role="alert">加载失败 fixture</div>',
    script: '/* load error: helper must fail with job-list-load-error */',
  });

  return f;
}

const FIXTURES = fixtures();
const cases = [];
const clickTrack = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

async function runCase(id, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    cases.push({ id, ok: true, detail: detail || '', ms: Date.now() - t0 });
    console.log(`PASS ${id}${detail ? ' — ' + detail : ''}`);
  } catch (e) {
    const detail = String(e && e.stack ? e.stack : e).slice(0, 1200);
    cases.push({ id, ok: false, detail, ms: Date.now() - t0 });
    console.log(`FAIL ${id}: ${String(e && e.message ? e.message : e).slice(0, 300)}`);
  }
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname === '/api/modeling/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('[]');
          return;
        }
        if (u.pathname === '/click-track') {
          clickTrack.push(u.searchParams.get('btn') || '');
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('ok');
          return;
        }
        if (u.pathname === '/jobs') {
          // 正式 producer 的负向运行：/jobs 是空列表（无虚拟 hook、无编辑行，但仍有可点击的“新建任务”）
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(FIXTURES.empty.replace('</body>', '<script>document.addEventListener("click",function(e){var b=e.target.closest?e.target.closest("button"):null;if(b)fetch("/click-track?btn="+encodeURIComponent((b.textContent||"").trim())).catch(function(){});});</script></body>'));
          return;
        }
        if (u.pathname.startsWith('/fixture/')) {
          const key = decodeURIComponent(u.pathname.slice('/fixture/'.length));
          const html = FIXTURES[key];
          if (!html) {
            res.writeHead(404);
            res.end('no fixture');
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }
        res.writeHead(404);
        res.end('not found');
      } catch (e) {
        res.writeHead(500);
        res.end(String(e));
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function main() {
  mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  const { server, base } = await startServer();
  const browser = await pw.chromium.launch({
    headless: true,
    executablePath: existsSync(EDGE) ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1'],
  });
  let formalNegative = null;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light', deviceScaleFactor: 1 });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));

    await runCase('group-child-virtual-row', async () => {
      await page.goto(`${base}/fixture/group-child`, { waitUntil: 'domcontentloaded' });
      const entry = await findEditableJobAction(page, { timeout: 4000 });
      assert(entry.rowKey === 'k:1:2', `rowKey=${entry.rowKey}`);
      assert(entry.rowKind === 'group-child', `rowKind=${entry.rowKind}`);
      assert(entry.jobId === 2, `jobId=${entry.jobId}`);
      assert(entry.via === 'row-edit-button', `via=${entry.via}`);
      await entry.editLocator.click();
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked && clicked.text === '编辑' && clicked.job === '2', `clicked=${JSON.stringify(clicked)}`);
      return `rowKey=${entry.rowKey}, kind=${entry.rowKind}, job=${entry.jobId}, via=${entry.via}`;
    });

    await runCase('loose-job-virtual-row', async () => {
      await page.goto(`${base}/fixture/loose-job`, { waitUntil: 'domcontentloaded' });
      const entry = await findEditableJobAction(page, { timeout: 4000 });
      assert(entry.rowKey === 'j:4', `rowKey=${entry.rowKey}`);
      assert(entry.rowKind === 'loose-job', `rowKind=${entry.rowKind}`);
      assert(entry.jobId === 4, `jobId=${entry.jobId}`);
      assert(entry.via === 'row-edit-button', `via=${entry.via}`);
      await entry.editLocator.click();
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked && clicked.text === '编辑' && clicked.job === '4', `clicked=${JSON.stringify(clicked)}`);
      return `rowKey=${entry.rowKey}, kind=${entry.rowKind}, job=${entry.jobId}, via=${entry.via}`;
    });

    await runCase('scroll-reveal-before-find', async () => {
      await page.goto(`${base}/fixture/scroll`, { waitUntil: 'domcontentloaded' });
      const before = await page.evaluate(() => ({ keys: window.__renderedKeys, top: document.querySelector('.jobs-vlist').scrollTop }));
      assert(before.keys.join(',') === 'g:1', `before renderedKeys=${JSON.stringify(before.keys)}`);
      const entry = await findEditableJobAction(page, { timeout: 6000 });
      assert(entry.rowKey === 'k:1:101', `rowKey=${entry.rowKey}`);
      assert(entry.rowKind === 'group-child', `rowKind=${entry.rowKind}`);
      assert(entry.jobId === 101, `jobId=${entry.jobId}`);
      const after = await page.evaluate(() => ({
        top: document.querySelector('.jobs-vlist').scrollTop,
        events: window.__scrollEvents,
        keys: window.__renderedKeys,
        rendered: [...document.querySelectorAll('.vrow[data-vrow-key]')].map((e) => e.getAttribute('data-vrow-key')),
      }));
      assert(after.top > 0, `scrollTop 未变化: ${after.top}`);
      assert(after.events > 0, 'scroll 事件未触发');
      assert(after.keys.includes('k:1:101') && after.rendered.includes('k:1:101'), `渲染窗口未包含 k:1:101: ${JSON.stringify(after)}`);
      await entry.editLocator.click();
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked && clicked.text === '编辑' && clicked.job === '101', `clicked=${JSON.stringify(clicked)}`);
      return `before=${before.keys.join('+')} → after=${after.keys.join('+')}, scrollTop=${after.top}, events=${after.events}, rowKey=${entry.rowKey}`;
    });

    await runCase('more-menu-fallback-edit', async () => {
      await page.goto(`${base}/fixture/more-menu`, { waitUntil: 'domcontentloaded' });
      const entry = await findEditableJobAction(page, { timeout: 4000 });
      assert(entry.rowKey === 'k:1:2', `rowKey=${entry.rowKey}`);
      assert(entry.via === 'row-more-menu-edit', `via=${entry.via}`);
      await entry.editLocator.click();
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked && clicked.text === '编辑' && clicked.job === '2', `clicked=${JSON.stringify(clicked)}`);
      return `rowKey=${entry.rowKey}, via=${entry.via}, job=${entry.jobId}`;
    });

    await runCase('negative-empty-list', async () => {
      await page.goto(`${base}/fixture/empty`, { waitUntil: 'domcontentloaded' });
      let err = null;
      try {
        await findEditableJobAction(page, { timeout: 3000 });
      } catch (e) {
        err = e;
      }
      assert(err, '空列表应失败而不是成功');
      assert(err.code === 'editable-job-row-not-found', `code=${err.code}`);
      assert(err.message.includes('任务列表为空'), `message=${err.message}`);
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked === null, `不应点击任何按钮，实际 clicked=${JSON.stringify(clicked)}`);
      return `error.code=${err.code}; message=${err.message.slice(0, 140)}; clicked=null`;
    });

    await runCase('negative-headers-only', async () => {
      await page.goto(`${base}/fixture/headers-only`, { waitUntil: 'domcontentloaded' });
      let err = null;
      try {
        await findEditableJobAction(page, { timeout: 3000 });
      } catch (e) {
        err = e;
      }
      assert(err, '只有 group-header 时应失败');
      assert(err.code === 'editable-job-row-not-found', `code=${err.code}`);
      assert(err.message.includes('group-header'), `message=${err.message}`);
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked === null, `不应点击管理子任务/解散等按钮，实际 clicked=${JSON.stringify(clicked)}`);
      return `error.code=${err.code}; message=${err.message.slice(0, 160)}; clicked=null`;
    });

    await runCase('negative-row-without-edit-action', async () => {
      await page.goto(`${base}/fixture/no-edit-action`, { waitUntil: 'domcontentloaded' });
      let err = null;
      try {
        await findEditableJobAction(page, { timeout: 3000 });
      } catch (e) {
        err = e;
      }
      assert(err, '行内无编辑入口时应失败');
      assert(err.code === 'editable-job-action-not-found', `code=${err.code}`);
      assert(err.message.includes('未点击其它按钮'), `message=${err.message}`);
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked === null, `不应误点 运行/暂停/删除，实际 clicked=${JSON.stringify(clicked)}`);
      return `error.code=${err.code}; message=${err.message.slice(0, 160)}; clicked=null`;
    });

    await runCase('negative-load-error', async () => {
      await page.goto(`${base}/fixture/load-error`, { waitUntil: 'domcontentloaded' });
      let err = null;
      try {
        await findEditableJobAction(page, { timeout: 3000 });
      } catch (e) {
        err = e;
      }
      assert(err, '加载失败时应失败');
      assert(err.code === 'job-list-load-error', `code=${err.code}`);
      const clicked = await page.evaluate(() => window.__clicked);
      assert(clicked === null, `不应点击任何按钮，实际 clicked=${JSON.stringify(clicked)}`);
      return `error.code=${err.code}; message=${err.message.slice(0, 140)}; clicked=null`;
    });

    assert(pageErrors.length === 0, `fixture helper page errors: ${pageErrors.join(' | ')}`);
    await context.close();

    // 直接运行正式 producer（仓库 scripts/frontend_capture.mjs，不是 local copy）做空列表负向。
    const formalJson = path.join(TMP, 'formal-negative.json');
    const formalOut = path.join(TMP, 'formal-negative-shots');
    const clickMark = clickTrack.length;
    const child = spawn(
      process.execPath,
      ['scripts/frontend_capture.mjs', `--base=${base}`, '--only=job-modal-edit,target-table-picker', `--json=${formalJson}`, `--out=${formalOut}`],
      { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    let formal = null;
    try {
      formal = JSON.parse(readFileSync(formalJson, 'utf8'));
    } catch {
      formal = null;
    }
    formalNegative = {
      command: ['node', 'scripts/frontend_capture.mjs', `--base=${base}`, '--only=job-modal-edit,target-table-picker', `--json=${normalizeRepoRel(formalJson, ROOT) || formalJson}`, `--out=${normalizeRepoRel(formalOut, ROOT) || formalOut}`],
      exit_code: exitCode,
      total_results: formal?.summary?.total_results ?? null,
      passed: formal?.summary?.passed ?? null,
      failed: formal?.summary?.failed ?? null,
      screenshots: formal?.screenshots?.length ?? null,
      cleanup_errors: formal?.cleanup_errors?.length ?? null,
      page_errors: formal?.page_errors?.length ?? null,
      failures: formal?.failures ?? [],
      click_track: clickTrack.slice(clickMark),
      json_path: formalJson,
      stdout_tail: stdout.slice(-1200),
      stderr_tail: stderr.slice(-600),
      checks: [],
    };
    await runCase('formal-producer-empty-list-negative', async () => {
      assert(exitCode === 1, `正式 producer 空列表应 exit 1，实际 ${exitCode}; stderr=${stderr.slice(0, 300)}`);
      assert(formal, '正式 producer 未写 JSON');
      const included = formal.results.filter((r) => r.overlay === 'job-modal-edit' || r.overlay === 'target-table-picker');
      assert(included.length === 4, `应覆盖 2 overlay × 2 viewport = 4 项，实际 ${included.length}`);
      assert(included.every((r) => !r.ok), '空列表下 4 项应全部失败，不能有误报成功');
      assert(included.every((r) => String(r.error || '').includes('editable-job-row-not-found')), `失败原因应含 editable-job-row-not-found: ${included.map((r) => r.error).join(' | ')}`);
      assert((formal.screenshots || []).length === 0, `空列表不应产生成功截图: ${formal.screenshots?.length}`);
      assert((formal.cleanup_errors || []).length === 0, `cleanup_errors=${JSON.stringify(formal.cleanup_errors)}`);
      assert((formal.page_errors || []).length === 0, `page_errors=${JSON.stringify(formal.page_errors)}`);
      const clicks = formalNegative.click_track;
      assert(clicks.length === 0, `空列表负向期间不应点击其它按钮，实际 click-track=${JSON.stringify(clicks)}`);
      formalNegative.checks = [
        'exit_code===1',
        '4 included results all failed with editable-job-row-not-found',
        '0 successful screenshots',
        'cleanup_errors=0, page_errors=0',
        '0 click-track (no other buttons clicked)',
      ];
      return `exit=${exitCode}; 4/4 失败含 editable-job-row-not-found; screenshots=0; cleanup=0; page_errors=0; click_track=0`;
    });
  } catch (e) {
    await runCase('selftest-internal', async () => { throw e; });
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }

  const passed = cases.filter((c) => c.ok).length;
  const failed = cases.length - passed;
  const report = {
    audit_schema: 'data2x.frontend-capture-selftest/v1',
    round: 6,
    generatedAt: new Date().toISOString(),
    mode: 'local-deterministic-fixtures + formal-producer-empty-list-negative',
    data_source: 'mock',
    mock_composition: {
      kind: 'local-http-deterministic-fixtures',
      note: '不访问 QA 18877/生产数据库；Playwright 打开本地 http://127.0.0.1:<ephemeral> fixture（group-child/loose-job/scroll/more-menu/empty/headers-only/no-edit-action/load-error）；formal producer 子进程也仅指向该本地 fixture，/api/modeling/models 返回 []，/click-track 只记录点击。',
      fixture_paths: ['/fixture/group-child', '/fixture/loose-job', '/fixture/scroll', '/fixture/more-menu', '/fixture/empty', '/fixture/headers-only', '/fixture/no-edit-action', '/fixture/load-error', '/jobs'],
      mock_endpoints: ['GET /fixture/* (HTML fixtures)', 'GET /jobs (empty-list fixture for formal producer)', 'GET /api/modeling/models -> []', 'GET /click-track?btn=... (click tracker)'],
      real_components: [],
    },
    total: cases.length,
    passed,
    failed,
    exit_code: failed ? 1 : 0,
    cases,
    formal_negative: formalNegative,
  };
  mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  writeFileSync(OUT_JSON, JSON.stringify(report, null, 2));
  console.log(`\nfrontend_capture_selftest: ${passed}/${cases.length} passed, ${failed} failed`);
  console.log('JSON: ' + OUT_JSON);
  process.exitCode = report.exit_code;
}

main().catch((e) => {
  console.error('frontend_capture_selftest fatal:', e);
  process.exitCode = 2;
});
