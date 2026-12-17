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
import { pathToFileURL } from 'node:url';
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

/* ========================================================================== */
/* Round 6 CAPTURE-SCRIPT-04：Jobs 虚拟列表的编辑入口查找（正式唯一实现）      */
/* ========================================================================== */
/*
 * 旧实现只在 `.jobs-list .jobcard` 里找「编辑」。Jobs 改成真正的扁平虚拟列表后：
 * - 首屏/任意滚动位置实际挂载的行是 `.vrow[data-vrow-key]`，kind 可能为 group-header /
 *   group-child / loose-job；group-header 没有「编辑」入口，可编辑的是后两类；
 * - 未进入虚拟窗口 ± overscan 的行根本不在 DOM 中，不能对它们调用 locator；
 * - 因此先用只读诊断 `window.__D2X_JOBS_VIRTUAL__.snapshot()` 枚举已加载 rowKeys，
 *   优先选择「当前已渲染」的可编辑行；如果当前窗口没有可编辑行，再驱动滚动容器把最近的
 *   group-child / loose-job 滚入窗口，随后才用稳定 data-* / role 定位。
 * 负向：空列表、只有 group-header、行内没有可用「编辑」入口时，抛带 code 的明确错误，
 *       不点击任何其它按钮（不误点 运行/暂停/删除/管理子任务/新建任务）。
 */
const EDITABLE_VROW_KINDS = new Set(['group-child', 'loose-job']);
const MIN_SCREENSHOT_BYTES = 3000;

function jobVirtualRowKind(key) {
  if (typeof key !== 'string') return null;
  if (/^k:\d+:\d+$/.test(key)) return 'group-child';
  if (/^j:\d+$/.test(key)) return 'loose-job';
  if (/^g:\d+$/.test(key)) return 'group-header';
  return null;
}
function isEditableJobRowKey(key) {
  return EDITABLE_VROW_KINDS.has(jobVirtualRowKind(key));
}
function captureLocateError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}
function escapeCssAttrValue(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
function jobRowLocator(page, key) {
  return page.locator(`.jobs-list .vrow[data-vrow-key="${escapeCssAttrValue(key)}"]`).first();
}

/** 只读取可安全诊断的状态：虚拟列表 snapshot + 当前已挂载行 + 空态/错误/loading 标记。 */
async function readJobsCaptureState(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.jobs-page');
    let snap = null;
    try {
      const hook = window.__D2X_JOBS_VIRTUAL__;
      snap = hook && typeof hook.snapshot === 'function' ? hook.snapshot() : null;
    } catch {
      snap = null;
    }
    const vrows = [...document.querySelectorAll('.jobs-list .vrow[data-vrow-key]')].map((el) => ({
      key: el.getAttribute('data-vrow-key') || '',
      kind: el.getAttribute('data-vrow-kind') || '',
      jobId: Number(el.getAttribute('data-job-id') || 0),
    }));
    const emptyEl = document.querySelector('.jobs-list .empty-card, .empty-card');
    const scrollEl = document.querySelector('.jobs-vlist[data-jobs-virtual-scroll]');
    return {
      hasRoot: !!root,
      loading: root ? root.getAttribute('data-jobs-loading') === '1' : false,
      loadingMore: root ? root.getAttribute('data-jobs-loading-more') === '1' : false,
      error: root ? root.getAttribute('data-jobs-error') || '' : '',
      loadedEntries: root ? Number(root.getAttribute('data-jobs-loaded') || 0) : null,
      emptyKind: emptyEl ? emptyEl.getAttribute('data-jobs-empty') || 'empty' : '',
      renderedVrows: vrows,
      hasScroll: !!scrollEl,
      scrollTop: scrollEl ? scrollEl.scrollTop : null,
      clientHeight: scrollEl ? scrollEl.clientHeight : null,
      scrollHeight: scrollEl ? scrollEl.scrollHeight : null,
      snap: snap
        ? {
            virtualized: !!snap.virtualized,
            loadedEntries: Number(snap.loadedEntries || 0),
            loadedRows: Number(snap.loadedRows || 0),
            renderedRows: Number(snap.renderedRows || 0),
            rowKeys: Array.isArray(snap.rowKeys) ? snap.rowKeys.map(String) : [],
            renderedKeys: Array.isArray(snap.renderedKeys) ? snap.renderedKeys.map(String) : [],
            totalHeight: Number(snap.totalHeight || 0),
            scrollTop: Number(snap.scrollTop || 0),
            viewportHeight: Number(snap.viewportHeight || 0),
          }
        : null,
    };
  });
}

async function waitForJobsCaptureReady(page, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const st = await readJobsCaptureState(page);
      last = st;
      if (st.error === 'load') return st;
      if (!st.loading) {
        const snapRows = st.snap && st.snap.virtualized ? st.snap.renderedRows : 0;
        if (snapRows > 0 || st.renderedVrows.length > 0 || st.emptyKind) return st;
      }
    } catch {
      /* 页面可能正在导航/重建，继续轮询直到 timeout */
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  return last;
}

/** 选择离当前渲染窗口最近的已加载可编辑行 key（优先让滚动距离最小）。 */
function nearestEditableRowKey(snap) {
  const editable = snap.rowKeys.filter(isEditableJobRowKey);
  if (!editable.length) return null;
  const indexByKey = new Map(snap.rowKeys.map((k, i) => [k, i]));
  const renderedIndices = snap.renderedKeys.map((k) => indexByKey.get(k)).filter((i) => typeof i === 'number');
  const center = renderedIndices.length
    ? (Math.min(...renderedIndices) + Math.max(...renderedIndices)) / 2
    : 0;
  let best = editable[0];
  let bestDist = Infinity;
  for (const key of editable) {
    const d = Math.abs((indexByKey.get(key) ?? 0) - center);
    if (d < bestDist) {
      best = key;
      bestDist = d;
    }
  }
  return best;
}

/**
 * 驱动虚拟滚动容器，直到有一个可编辑行（group-child/loose-job）进入 renderedKeys。
 * 使用诊断平均值估计目标 scrollTop，再按 rendered 范围小步校正；有界迭代（最多 16 次）。
 */
async function revealEditableVirtualRow(page, timeout = 8000) {
  const scroller = page.locator('.jobs-vlist[data-jobs-virtual-scroll]').first();
  if ((await scroller.count()) === 0) return false;
  const deadline = Date.now() + timeout;
  for (let attempt = 0; attempt < 16 && Date.now() < deadline; attempt += 1) {
    const st = await readJobsCaptureState(page);
    const snap = st.snap && st.snap.virtualized ? st.snap : null;
    if (!snap) return false;
    if (snap.renderedKeys.some(isEditableJobRowKey)) return true;
    const targetKey = nearestEditableRowKey(snap);
    if (!targetKey) return false;
    const indexByKey = new Map(snap.rowKeys.map((k, i) => [k, i]));
    const targetIdx = indexByKey.get(targetKey);
    const renderedIdx = snap.renderedKeys.map((k) => indexByKey.get(k)).filter((i) => typeof i === 'number');
    const minRendered = renderedIdx.length ? Math.min(...renderedIdx) : 0;
    const maxRendered = renderedIdx.length ? Math.max(...renderedIdx) : 0;
    const geom = await page.evaluate(() => {
      const el = document.querySelector('.jobs-vlist[data-jobs-virtual-scroll]');
      return el ? { top: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight } : null;
    });
    if (!geom) return false;
    const maxScroll = Math.max(0, geom.scrollHeight - geom.clientHeight);
    const full = Math.max(1, snap.totalHeight || geom.scrollHeight);
    let nextTop;
    if (attempt === 0) {
      const ratio = snap.rowKeys.length > 1 ? targetIdx / (snap.rowKeys.length - 1) : 0;
      nextTop = ratio * Math.max(0, full - geom.clientHeight);
    } else if (targetIdx > maxRendered) {
      nextTop = geom.top + Math.max(60, geom.clientHeight * 0.8);
    } else if (targetIdx < minRendered) {
      nextTop = geom.top - Math.max(60, geom.clientHeight * 0.8);
    } else {
      nextTop = geom.top + Math.max(60, geom.clientHeight * 0.4);
    }
    nextTop = Math.min(maxScroll, Math.max(0, Math.round(nextTop)));
    if (nextTop === geom.top) nextTop = Math.min(maxScroll, geom.top + Math.max(40, Math.round(geom.clientHeight * 0.8)));
    if (nextTop === geom.top) break; // 已在滚动边界且无进展
    await page.evaluate((top) => {
      const el = document.querySelector('.jobs-vlist[data-jobs-virtual-scroll]');
      if (el) el.scrollTop = top;
    }, nextTop);
    await page.waitForTimeout(120);
    const after = await readJobsCaptureState(page);
    if (after.snap && after.snap.renderedKeys.some(isEditableJobRowKey)) return true;
  }
  return false;
}

/**
 * 在虚拟 Jobs 列表中找到「真实可编辑行」的编辑入口（不依赖旧 `.jobcard` 全量假设）。
 * 返回 { editLocator, rowKey, rowKind, jobId, via, source }；失败抛带 code 的 Error。
 * 不会点击除「编辑」/明确的「更多(操作)」菜单外的任何按钮。
 */
export async function findEditableJobAction(page, options = {}) {
  const timeout = options.timeout ?? 15000;
  const st = await waitForJobsCaptureReady(page, timeout);
  if (!st) {
    throw captureLocateError('editable-job-row-not-found', `任务列表 ${timeout}ms 内未出现可分析状态（无 .jobs-page / 列表未就绪）`);
  }
  if (st.error === 'load') {
    throw captureLocateError('job-list-load-error', '任务列表加载失败（data-jobs-error=load），没有可编辑任务行');
  }
  const snap = st.snap && st.snap.virtualized ? st.snap : null;
  if (snap) {
    const editableKeys = snap.rowKeys.filter(isEditableJobRowKey);
    if (!editableKeys.length) {
      if (snap.loadedEntries === 0 || st.emptyKind || st.loadedEntries === 0) {
        throw captureLocateError(
          'editable-job-row-not-found',
          `任务列表为空（loadedEntries=${snap.loadedEntries}, empty=${st.emptyKind || 'none'}），没有可编辑的 group-child/loose-job 行`,
        );
      }
      throw captureLocateError(
        'editable-job-row-not-found',
        `已加载 ${snap.rowKeys.length} 个虚拟行（loadedEntries=${snap.loadedEntries}），但全部是 group-header，无 group-child/loose-job 可编辑行`,
      );
    }
    let renderedEditable = snap.renderedKeys.filter(isEditableJobRowKey);
    if (!renderedEditable.length) {
      const revealed = await revealEditableVirtualRow(page, Math.min(timeout, 8000));
      if (!revealed) {
        throw captureLocateError(
          'editable-job-row-not-found',
          `已加载 ${snap.loadedEntries} entries / ${snap.rowKeys.length} 虚拟行，但滚动后仍无可编辑行进入渲染窗口（renderedKeys=${snap.renderedKeys.join(',') || '空'}）`,
        );
      }
      const after = await readJobsCaptureState(page);
      renderedEditable = after.snap ? after.snap.renderedKeys.filter(isEditableJobRowKey) : [];
    }
    if (!renderedEditable.length) {
      throw captureLocateError('editable-job-row-not-found', '滚动后仍无 group-child/loose-job 行进入虚拟窗口');
    }
    const actionErrors = [];
    for (const key of renderedEditable) {
      const kind = jobVirtualRowKind(key);
      if (!kind || !EDITABLE_VROW_KINDS.has(kind)) continue;
      const row = jobRowLocator(page, key);
      try {
        await row.waitFor({ state: 'attached', timeout: 2500 });
      } catch {
        actionErrors.push(`${key}: 虚拟行未挂载`);
        continue;
      }
      const rowKindAttr = await row.getAttribute('data-vrow-kind');
      const rowKind = rowKindAttr || kind;
      if (!EDITABLE_VROW_KINDS.has(rowKind)) {
        actionErrors.push(`${key}: data-vrow-kind=${rowKindAttr || 'missing'} 不是可编辑行`);
        continue;
      }
      await row.scrollIntoViewIfNeeded().catch(() => {});
      const jobIdAttr = await row.getAttribute('data-job-id');
      const jobId = Number(jobIdAttr || (kind === 'loose-job' ? key.slice(2) : key.split(':')[2])) || null;
      const direct = row.getByRole('button', { name: '编辑', exact: true }).first();
      if ((await direct.count()) > 0) {
        const visible = await direct.isVisible().catch(() => false);
        const enabled = await direct.isEnabled().catch(() => false);
        if (visible && enabled) {
          return {
            editLocator: direct,
            rowKey: key,
            rowKind,
            jobId,
            via: 'row-edit-button',
            source: { row_key: key, row_kind: rowKind, job_id: jobId, via: 'row-edit-button' },
          };
        }
        actionErrors.push(`${key}: 「编辑」按钮${visible ? '被禁用' : '不可见'}`);
      }
      // 兼容未来/移动端把行内操作收进「更多操作」菜单的布局：只认明确的菜单触发器，
      // 且只点击菜单里的「编辑」项；绝不点击其它按钮。
      const more = row.getByRole('button', { name: /^(更多|更多操作|操作)$/ }).first();
      if ((await more.count()) > 0 && (await more.isVisible().catch(() => false))) {
        await more.click().catch(() => {});
        const menuEdit = page.getByRole('menuitem', { name: /^编辑$/ }).first();
        try {
          await menuEdit.waitFor({ state: 'visible', timeout: 2500 });
        } catch {
          /* 菜单中没有编辑项 → 继续尝试下一行，绝不点其它菜单项 */
        }
        if ((await menuEdit.count()) > 0 && (await menuEdit.isVisible().catch(() => false))) {
          return {
            editLocator: menuEdit,
            rowKey: key,
            rowKind,
            jobId,
            via: 'row-more-menu-edit',
            source: { row_key: key, row_kind: rowKind, job_id: jobId, via: 'row-more-menu-edit' },
          };
        }
        actionErrors.push(`${key}: 「更多」菜单中没有「编辑」项`);
      } else if ((await direct.count()) === 0) {
        actionErrors.push(`${key}: 未找到可访问名称为「编辑」的按钮（也未找到明确的「更多操作」菜单）`);
      }
    }
    throw captureLocateError(
      'editable-job-action-not-found',
      `在 ${renderedEditable.length} 个可编辑虚拟行内未找到可用的「编辑」入口；未点击其它按钮（${actionErrors.slice(0, 4).join('；')}）`,
    );
  }

  // 非虚拟/旧构建的退化路径：只在已挂载 DOM 的可编辑行里找，不假设未挂载节点存在。
  const legacy = page.locator('.jobs-list .jobcard, .jobs-list .gcard-child').filter({ has: page.getByRole('button', { name: '编辑', exact: true }) }).first();
  if ((await legacy.count()) > 0) {
    await legacy.scrollIntoViewIfNeeded().catch(() => {});
    const edit = legacy.getByRole('button', { name: '编辑', exact: true }).first();
    return {
      editLocator: edit,
      rowKey: null,
      rowKind: 'legacy',
      jobId: null,
      via: 'legacy-visible-row',
      source: { row_key: null, row_kind: 'legacy', job_id: null, via: 'legacy-visible-row' },
    };
  }
  if (st.emptyKind || st.loadedEntries === 0) {
    throw captureLocateError(
      'editable-job-row-not-found',
      `任务列表为空（loadedEntries=${st.loadedEntries ?? 'n/a'}, empty=${st.emptyKind || 'none'}），没有可编辑的 group-child/loose-job 行`,
    );
  }
  throw captureLocateError(
    'editable-job-row-not-found',
    `当前可视 DOM 中没有可编辑的 group-child/loose-job 行（renderedVrows=${st.renderedVrows.map((r) => `${r.key}:${r.kind}`).join(',') || '无'}）；未点击其它按钮`,
  );
}

/** 旧调用名保留：返回编辑入口 locator（self-test / 外部脚本可直接调用 findEditableJobAction 取来源）。 */
export async function findEditButton(page) {
  return (await findEditableJobAction(page)).editLocator;
}

const OVERLAYS = [
  {
    id: 'job-modal-new',
    label: '任务新建 modal',
    async run(page, shot) {
      await go(page, '/jobs', '.jobs-filter');
      await page.waitForSelector('.jobs-list .vrow[data-vrow-key], .jobs-list .jobcard, .jobs-list .gcard', { timeout: 15000 }).catch(() => {});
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
      const entry = await findEditableJobAction(page);
      await entry.editLocator.click();
      await page.waitForSelector('.jm .jf', { timeout: 20000 });
      await page.waitForSelector('.jm .jf-card', { timeout: 20000 });
      await page.waitForTimeout(650);
      await shot('job-modal-edit', { page: '/jobs', opened_via: entry.source });
    },
  },
  {
    id: 'target-table-picker',
    label: '目标表 picker',
    async run(page, shot) {
      await go(page, '/jobs', '.jobs-filter');
      const entry = await findEditableJobAction(page);
      await entry.editLocator.click();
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
      await shot('target-table-picker', { page: '/jobs', opened_via: entry.source });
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
        let bytes = null;
        try {
          bytes = statSync(file).size;
        } catch {
          bytes = null;
        }
        if (!bytes || bytes < MIN_SCREENSHOT_BYTES) {
          throw new Error(`screenshot-blank-suspect: ${repoRel(file)} 仅 ${bytes ?? 0} bytes（< ${MIN_SCREENSHOT_BYTES}），拒绝记作成功截图`);
        }
        const entry = {
          viewport: vp.name,
          overlay: id,
          overlay_identity: id,
          label: overlay.label,
          page: extra.page || '',
          ...(extra.opened_via ? { opened_via: extra.opened_via } : {}),
          file: repoRel(file),
          width: vp.width,
          height: vp.height,
          bytes,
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

const invokedAsMain = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
  : false;
if (invokedAsMain) {
  main().catch((e) => {
    console.error('frontend_capture fatal:', e);
    process.exitCode = 2;
  });
}
