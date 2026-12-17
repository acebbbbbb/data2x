#!/usr/bin/env node
/**
 * DATA2X 关键弹层/交互态截图（任务书 §7）
 *
 * 与 frontend_audit.mjs 的 14 路由 × 5 视口静态截图互补：本脚本逐个打开关键弹层并截图：
 *   - 任务新建 modal（.jm）、任务编辑 modal（.jm）
 *   - 目标表 picker（[data-target-picker], job-core 新组件；若当前构建没有该 DOM 会记录为失败/未就绪）
 *   - 运行详情（.run-sheet）、HistoryDetail（.hd-sheet）
 *   - SQL 编辑器（.model-sheet，临时模型 qa_capture_probe，结束清理）
 *   - Confirm（.sf-confirm，由建模删除菜单触发，取消不删除）
 *   - DataHealth 契约编辑器（.dhc-sheet）
 *   - Modeling 删除菜单（#modeling-row-menu）
 *
 * 默认输出：`docs/audit/frontend-screenshots-final/overlays/`，清单 JSON：`docs/audit/frontend-capture-final.json`。
 * 每个弹层在 1440×900 与 390×844 各截一张；每个弹层/视口使用独立 page 上下文隔离，失败不污染后续。
 * 安全：只操作本地 QA 库；临时模型 qa_capture_probe 创建后 finally 删除，残留会写入 cleanup_errors 并使退出码非 0。
 *
 * 用法：node scripts/frontend_capture.mjs --base=http://127.0.0.1:18877 \
 *         --out=docs/audit/frontend-screenshots-final/overlays --json=docs/audit/frontend-capture-final.json
 * 退出码：0 全部截图成功；1 有未完成弹层/清理失败；2 环境错误。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  loadPlaywright,
  collectEnvironment,
  collectSourceState,
  sourceReportFields,
  commandInfo,
  normalizeRepoRel,
  EVIDENCE_OUTPUT_EXCLUDES,
} from './lib/audit-meta.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)];
  }),
);
const BASE = (args.base || process.env.DATA2X_UI_BASE || 'http://127.0.0.1:18877').replace(/\/$/, '');
const OUT = path.resolve(args.out || 'docs/audit/frontend-screenshots-final/overlays');
const JSON_OUT = path.resolve(args.json || 'docs/audit/frontend-capture-final.json');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
];
const MODEL_NAME = 'qa_capture_probe';
const CONTEXT = { locale: 'zh-CN', color_scheme: 'light', device_scale_factor: 1, reduced_motion: 'no-preference', headless: true };

const pwInfo = loadPlaywright();
const pw = pwInfo.pw;

async function api(method, pathname, body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${text.slice(0, 160)}`);
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

function repoRel(p) {
  return normalizeRepoRel(p, process.cwd()) || p;
}

async function ensureTempModel() {
  try {
    await api('DELETE', `/api/modeling/models/${MODEL_NAME}`);
  } catch {
    /* 不存在 */
  }
  await api('POST', '/api/modeling/models', {
    name: MODEL_NAME,
    sql: `-- QA capture: SQL 编辑器弹层截图\nselect 1 as id, 'demo' as name\n`,
  });
}

async function cleanupTempModel() {
  try {
    const list = await api('GET', '/api/modeling/models');
    const exists = Array.isArray(list) && list.some((m) => m && m.name === MODEL_NAME);
    if (!exists) return null; // 不存在视为已清理（避免把“已删除”记成 cleanup 失败）
    await api('DELETE', `/api/modeling/models/${MODEL_NAME}`);
    return null;
  } catch (e) {
    return String(e && e.message ? e.message : e).slice(0, 200);
  }
}

/** 打开建模行的“更多”菜单：先键盘（focus+Enter），未出现则回退点击并重试（移动端偶发焦点被异步刷新抢走）。 */
async function openModelRowMenu(page) {
  const more = page.locator(`.more-btn[data-more="${MODEL_NAME}"]`);
  await more.waitFor({ timeout: 25000 });
  await more.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(500);
  await more.focus().catch(() => {});
  await page.keyboard.press('Enter');
  try {
    await page.waitForSelector('#modeling-row-menu', { timeout: 3500 });
    return;
  } catch {
    /* 回退：直接点击 */
  }
  await more.click();
  await page.waitForSelector('#modeling-row-menu', { timeout: 6000 });
}

const go = async (page, url, waitSel) => {
  await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (waitSel) await page.waitForSelector(waitSel, { timeout: 25000 });
};

async function findEditButton(page) {
  const card = page.locator('.jobs-list .gcard-child, .jobs-list .jobcard').first();
  await card.waitFor({ timeout: 15000 });
  const edit = card.getByRole('button', { name: '编辑', exact: true });
  if ((await edit.count()) > 0) return edit;
  // 兼容移动端行内操作收进“更多”菜单的布局（若存在）
  const more = card.locator('button[aria-label*="更多"], .more-btn, button[has-text="更多"]').first();
  if ((await more.count()) > 0) {
    await more.click();
    await page.waitForTimeout(200);
    const menuEdit = page.getByRole('menuitem', { name: /编辑/ }).first();
    if ((await menuEdit.count()) > 0) return menuEdit;
  }
  throw new Error('找不到任务编辑入口（可视 .gcard-child/.jobcard 内「编辑」按钮）');
}

const OVERLAYS = [
  {
    id: 'job-modal-new',
    label: '任务新建 modal',
    async run(page, shot) {
      await go(page, '/jobs', '.jobs-filter');
      await page.waitForSelector('.jobs-list .gcard-child, .jobs-list .jobcard', { timeout: 15000 }).catch(() => {});
      await page.getByRole('button', { name: '新建任务', exact: true }).first().click();
      await page.waitForSelector('.jm .jf', { timeout: 15000 });
      await page.waitForSelector('.jm .jf-card', { timeout: 15000 });
      await page.waitForTimeout(450);
      await shot('job-modal-new', { page: '/jobs' });
    },
  },
  {
    id: 'job-modal-edit',
    label: '任务编辑 modal',
    async run(page, shot) {
      await go(page, '/jobs', '.jobs-filter');
      const edit = await findEditButton(page);
      await edit.click();
      await page.waitForSelector('.jm .jf', { timeout: 20000 });
      await page.waitForSelector('.jm .jf-card', { timeout: 20000 });
      await page.waitForTimeout(650);
      await shot('job-modal-edit', { page: '/jobs' });
    },
  },
  {
    id: 'target-table-picker',
    label: '目标表 picker',
    async run(page, shot) {
      await go(page, '/jobs', '.jobs-filter');
      const edit = await findEditButton(page);
      await edit.click();
      await page.waitForSelector('.jm .jf', { timeout: 20000 });
      await page.waitForSelector('.jm .jf-card', { timeout: 20000 });
      // job-core 稳定钩子：.tt[data-target-picker] / button.tt-toggle / .tt-list > li > button.tt-row
      const picker = page.locator('[data-target-picker]').first();
      await picker.waitFor({ timeout: 20000 });
      const toggle = picker.locator('button.tt-toggle').first();
      if ((await toggle.count()) > 0) await toggle.click();
      else await picker.locator('input.tt-input').first().click();
      await page.waitForSelector('[data-target-picker].tt--open, [data-target-picker] .tt-drop', { timeout: 8000 });
      await page.waitForFunction(() => {
        const p = document.querySelector('[data-target-picker]');
        if (!p) return false;
        const st = p.getAttribute('data-tt-state');
        return st && st !== 'loading';
      }, null, { timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(500);
      await shot('target-table-picker', { page: '/jobs' });
    },
  },
  {
    id: 'run-detail',
    label: '运行详情',
    async run(page, shot) {
      await go(page, '/runs?kind=table&from=2026-11-22&to=2026-11-27', 'main.view');
      await page.waitForSelector('.hrow', { timeout: 30000 });
      await page.locator('.hrow').first().click();
      await page.waitForSelector('.run-sheet', { timeout: 15000 });
      await page.waitForFunction(() => (document.querySelector('.run-sheet')?.textContent || '').length > 20, null, { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(900);
      await shot('run-detail', { page: '/runs' });
    },
  },
  {
    id: 'history-detail',
    label: 'HistoryDetail',
    async run(page, shot) {
      await go(page, '/runs?kind=chain&from=2026-11-25&to=2026-11-27', 'main.view');
      await page.waitForSelector('.hrow', { timeout: 30000 });
      await page.locator('.hrow').first().click();
      await page.waitForSelector('.hd-sheet', { timeout: 15000 });
      await page.waitForFunction(() => (document.querySelector('.hd-sheet')?.textContent || '').includes('队列名称'), null, { timeout: 15000 });
      await page.waitForTimeout(500);
      await shot('history-detail', { page: '/runs' });
    },
  },
  {
    id: 'sql-editor',
    label: 'SQL 编辑器（Modeling）',
    needsModel: true,
    async run(page, shot) {
      await go(page, '/modeling', 'main.view');
      await page.waitForSelector(`.mitem[data-model="${MODEL_NAME}"]`, { timeout: 25000 });
      await page.locator(`.mitem[data-model="${MODEL_NAME}"]`).click();
      await page.waitForSelector('.model-sheet textarea.sql-input', { timeout: 15000 });
      // 关闭自动换行显示行号栏（更完整的 SQL 编辑器视图；不修改 SQL、不算 dirty）。
      const wrapBtn = page.locator('.model-sheet .mse-tools button', { hasText: '自动换行' });
      if ((await wrapBtn.count()) > 0) {
        await wrapBtn.first().click().catch(() => {});
        await page.waitForSelector('.model-sheet .sql-gutter .sql-ln', { timeout: 3000 }).catch(() => {});
      }
      await page.waitForTimeout(450);
      await shot('sql-editor', { page: '/modeling' });
    },
  },
  {
    id: 'modeling-delete-menu',
    label: 'Modeling 删除菜单',
    needsModel: true,
    async run(page, shot) {
      await go(page, '/modeling', 'main.view');
      await openModelRowMenu(page);
      await page.waitForTimeout(300);
      await shot('modeling-delete-menu', { page: '/modeling' });
    },
  },
  {
    id: 'confirm-model-delete',
    label: 'Confirm（建模删除确认）',
    needsModel: true,
    async run(page, shot) {
      await go(page, '/modeling', 'main.view');
      await openModelRowMenu(page);
      await page.locator('#modeling-row-menu').getByRole('menuitem', { name: /删除模型/ }).click();
      await page.waitForSelector('.sf-confirm', { timeout: 8000 });
      await page.waitForTimeout(400);
      await shot('confirm-model-delete', { page: '/modeling' });
    },
  },
  {
    id: 'datahealth-contract-editor',
    label: 'DataHealth 契约编辑器',
    async run(page, shot) {
      await go(page, '/health', 'main.view');
      await page.waitForSelector('#dh-tab-contracts', { timeout: 25000 });
      await page.locator('#dh-tab-contracts').click();
      const add = page.getByRole('button', { name: '新增契约', exact: true }).first();
      await add.waitFor({ timeout: 15000 });
      await add.click();
      await page.waitForSelector('.dhc-sheet', { timeout: 15000 });
      await page.waitForSelector('#dhc-conn-trigger', { timeout: 15000 });
      await page.waitForTimeout(600);
      await shot('datahealth-contract-editor', { page: '/health' });
    },
  },
];

async function captureOne(browser, vp, overlay, report) {
  const started = Date.now();
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    locale: 'zh-CN',
    colorScheme: 'light',
    deviceScaleFactor: 1,
    reducedMotion: 'no-preference',
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 500)));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300));
  });
  const result = { viewport: vp.name, overlay: overlay.id, label: overlay.label, ok: false, ms: null, error: null, screenshots: [] };
  let modelCreated = false;
  try {
    if (overlay.needsModel) {
      await ensureTempModel();
      modelCreated = true;
    }
    if (!args.only || args.only.split(',').map((s) => s.trim()).includes(overlay.id)) {
      const shot = async (id, extra = {}) => {
        const file = path.join(OUT, `${vp.name}-${id}.png`);
        await page.screenshot({ path: file });
        const entry = {
          viewport: vp.name,
          overlay: id,
          label: overlay.label,
          page: extra.page || '',
          file: repoRel(file),
          width: vp.width,
          height: vp.height,
          bytes: (() => {
            try {
              return statSync(file).size;
            } catch {
              return null;
            }
          })(),
        };
        report.screenshots.push(entry);
        result.screenshots.push(entry);
      };
      await overlay.run(page, shot, context);
      result.ok = result.screenshots.length > 0;
      if (!result.ok) result.error = 'overlay 未产生截图';
    } else {
      result.skipped = true;
      result.ok = true;
    }
  } catch (e) {
    result.error = String(e && e.message ? e.message : e).slice(0, 500);
    try {
      const diag = await page.evaluate(() => ({
        url: location.pathname + location.search,
        title: document.title,
        body: (document.body?.innerText || '').slice(0, 300),
      }));
      result.diag = diag;
      const failFile = path.join(OUT, `${vp.name}-${overlay.id}-FAILED.png`);
      await page.screenshot({ path: failFile });
      result.failure_screenshot = repoRel(failFile);
    } catch {
      /* page may be closed */
    }
  } finally {
    if (modelCreated) {
      const ce = await cleanupTempModel();
      if (ce) {
        result.cleanup_error = ce;
        report.cleanup_errors.push(`${vp.name}/${overlay.id}: ${ce}`);
      }
    }
    result.page_errors = pageErrors;
    if (pageErrors.length) report.page_errors.push(...pageErrors.map((m) => `${vp.name}/${overlay.id}: ${m}`));
    if (consoleErrors.length) report.console_errors.push(...consoleErrors.map((m) => `${vp.name}/${overlay.id}: ${m}`));
    await context.close().catch(() => {});
  }
  result.ms = Date.now() - started;
  report.results.push(result);
  console.log(`${result.ok ? 'PASS' : 'FAIL'} ${vp.name} ${overlay.id}${result.skipped ? ' (skipped)' : ''}${result.error ? ': ' + result.error : ''}`);
  return result;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(path.dirname(JSON_OUT), { recursive: true });
  const startedAt = new Date().toISOString();
  const excludes = [...EVIDENCE_OUTPUT_EXCLUDES, OUT, JSON_OUT];
  const sourceStart = collectSourceState({ exclude: excludes });
  const report = {
    audit_schema: 'data2x.frontend-capture/v1',
    generatedAt: startedAt,
    started_at: startedAt,
    completed_at: null,
    base: BASE,
    context: { ...CONTEXT, viewports: VIEWPORTS },
    overlays_requested: OVERLAYS.map((o) => ({ id: o.id, label: o.label })),
    screenshots: [],
    results: [],
    failures: [],
    cleanup_errors: [],
    page_errors: [],
    console_errors: [],
    exit_code: null,
  };
  const browser = await pw.chromium.launch({
    headless: true,
    executablePath: existsSync(EDGE) ? EDGE : undefined,
    args: ['--disable-gpu', '--force-device-scale-factor=1'],
  });
  report.environment = {
    ...collectEnvironment(pwInfo),
    browser: { name: browser.browserType().name(), version: browser.version(), executable: existsSync(EDGE) ? EDGE : 'playwright-default', headless: true },
    context: { ...CONTEXT, viewports: VIEWPORTS },
  };
  try {
    for (const vp of VIEWPORTS) {
      for (const overlay of OVERLAYS) {
        await captureOne(browser, vp, overlay, report);
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  // 清理可能残留的临时模型
  const residual = await cleanupTempModel();
  if (residual) report.cleanup_errors.push(`最终清理: ${residual}`);
  const failedResults = report.results.filter((r) => !r.ok);
  for (const r of failedResults) report.failures.push(`${r.viewport} ${r.overlay}: ${r.error || 'failed'}`);
  for (const c of report.cleanup_errors) report.failures.push(`cleanup: ${c}`);
  const sourceEnd = collectSourceState({ exclude: excludes });
  Object.assign(report, sourceReportFields(sourceStart, sourceEnd));
  report.warnings = [];
  if (!report.source_stable) report.warnings.push('源码在截图执行期间发生变化（source_start ≠ source_end）；建议冻结后重跑');
  report.completed_at = new Date().toISOString();
  report.generatedAt = report.completed_at;
  report.command = commandInfo(process.argv);
  report.exit_code = report.failures.length ? 1 : 0;
  report.summary = {
    total_results: report.results.length,
    passed: report.results.filter((r) => r.ok).length,
    failed: failedResults.length,
    screenshots: report.screenshots.length,
    requested_overlays: OVERLAYS.length,
    viewports: VIEWPORTS.length,
    cleanup_errors: report.cleanup_errors.length,
    page_errors: report.page_errors.length,
    console_errors: report.console_errors.length,
    ok: report.failures.length === 0,
  };
  writeFileSync(JSON_OUT, JSON.stringify(report, null, 2));
  console.log(`\nfrontend_capture: ${report.summary.passed}/${report.summary.total_results} overlay captures passed, ${report.screenshots.length} screenshots, ${failedResults.length} failed`);
  console.log('JSON: ' + JSON_OUT);
  console.log('screenshots: ' + OUT);
  process.exitCode = report.exit_code;
}

main().catch((e) => {
  console.error('frontend_capture fatal:', e);
  process.exitCode = 2;
});

