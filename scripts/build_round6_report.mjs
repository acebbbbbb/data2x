#!/usr/bin/env node
/**
 * Round4 最终报告自动生成器（EVID-01 §5.E / 任务书 §8）。
 *
 * 从 round4 strict manifest + 各 evidence JSON（+ 可选 spec 的 report_sections 叙述）生成：
 *   docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md
 * 并输出 claims sidecar（由生成器从同一份数据自动生成，供 manifest.report_claims 引用）：
 *   docs/audit/frontend-round4-report-claims.json
 *
 * 报告中的数字（SHA、文件行数/字节数、测试数、pass/fail/warning/blocked、截图数、性能前后绝对值、
 * Mock/real、Doris 状态、环境、CI）全部来自 manifest/evidence 的自动汇总，不读取人工抄写的数字；
 * 叙述性文字（设计、职责、风险、下一轮建议）来自 spec.report_sections，可自由撰写但不得覆盖自动区块。
 *
 * 用法：
 *   node scripts/build_round4_report.mjs --manifest=docs/audit/frontend-remediation-round4-final.json \
 *     [--spec=data/_testtmp/round4-evidence-spec.json] \
 *     [--out=docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md] \
 *     [--claims-out=docs/audit/frontend-round4-report-claims.json]
 *
 * 推荐流程（证据 commit B 之后、交付 commit C 之前）：
 *   1) runner 运行证据（code_head A 的 clean worktree）→ runlog
 *   2) 提交证据 + runlog → 得到 evidence commit B
 *   3) builder --evidence-head=B （报告缺失时 report=null  draft）
 *   4) build_round4_report（生成报告 + claims sidecar）
 *   5) 重新 builder --evidence-head=B（纳入 report hash + claims）
 *   6) 提交 manifest + report + claims + consistency 输出 → commit C
 *   7) strict checker（live 校验 stale/head/content/report/claims）
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countTextLines, gitTry, repoRel, sha256Buffer } from './lib/evidence-common.mjs';
import {
  DEFAULT_MANIFEST6,
  DEFAULT_REPORT6,
  DEFAULT_REPORT_CLAIMS6,
  isRound6Manifest,
  round6Paths,
} from './round6_lib.mjs';

const ROOT = process.env.DATA2X_EVIDENCE_ROOT
  ? path.resolve(process.env.DATA2X_EVIDENCE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const a = { _: [] };
  for (const tok of argv) {
    if (tok === '--help' || tok === '-h') a.help = true;
    else if (tok.startsWith('--')) {
      const i = tok.indexOf('=');
      if (i < 0) a[tok.slice(2)] = true;
      else a[tok.slice(2, i)] = tok.slice(i + 1);
    } else a._.push(tok);
  }
  return a;
}

function help() {
  console.log(
    [
      'Round6 report builder',
      '用法: node scripts/build_round6_report.mjs --manifest=<round6 manifest> [--spec=<round6 spec>] [--out=<md>] [--claims-out=<json>]',
      `默认 manifest: ${DEFAULT_MANIFEST6}；默认报告: ${DEFAULT_REPORT6}；默认 claims: ${DEFAULT_REPORT_CLAIMS6}`,
      'spec.report_sections 可用键: summary, modified_files, jobs_virtual, jobs_append, jobs_scale, runs_sticky, runs_cache, runs_inp, fairness, audit, test_details, incomplete, risks, next_round, notes（字符串或字符串数组）。',
      'spec.round6_report 结构化数据键: modified_files, jobs_virtual_points, jobs_append_rows, jobs_scale_rows, runs_sticky_rows, runs_cache_rows, runs_inp_rows, runs_inp_segments, fairness_rows, audit_before_after_rows, audit_negative_rows, test_results, unfinished, external_limits, not_verified, notes。',
    ].join('\n'),
  );
}

function fail(msg) {
  console.error(`[build-round6-report] ERROR: ${msg}`);
  process.exit(1);
}

function mdCell(value, max = 0) {
  let s = value === null || value === undefined ? '—' : String(value);
  if (max && s.length > max) s = s.slice(0, max) + '…';
  // 不转义反引号：行数 claims 需逐字出现在报告中（`file` | total），且 Markdown 表格允许 inline code。
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function code(s) {
  const v = String(s ?? '—');
  if (v.includes('`')) return '`` ' + v + ' ``';
  return '`' + v + '`';
}

function sectionText(sections, key, fallback) {
  const v = sections && sections[key];
  if (Array.isArray(v)) return v.length ? v.map((x) => String(x)).join('\n') : fallback;
  if (typeof v === 'string' && v.trim()) return v.trim();
  return fallback;
}

function fmtNum(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
}

function fmtPct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return (v > 0 ? '+' : '') + (Math.round(v * 10) / 10) + '%';
}

function fmtTime(iso) {
  return typeof iso === 'string' ? iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '—';
}

function loadJson(abs) {
  try {
    return JSON.parse(readFileSync(abs, 'utf8'));
  } catch {
    return null;
  }
}

function findPerfComparison(root, manifest, spec) {
  const candidates = [];
  if (spec && typeof spec.perf_comparison_file === 'string') candidates.push(spec.perf_comparison_file);
  if (manifest.perf_comparison_file) candidates.push(manifest.perf_comparison_file);
  for (const a of manifest.extra_artifacts || []) if (/perf.*compar|compar.*perf|perf.*diff/i.test(`${a.key} ${a.file}`)) candidates.push(a.file);
  for (const e of manifest.evidence || []) if (/perf.*compar|compar.*perf/i.test(`${e.key} ${e.kind} ${e.file}`)) candidates.push(e.file);
  // fallback: docs/audit 下唯一/最新的 perf*compar*.json（字典序最后）
  try {
    const dir = path.join(root, 'docs/audit');
    if (existsSync(dir)) {
      const files = readdirSync(dir).filter((f) => /perf.*compar.*\.json$/i.test(f)).sort();
      if (files.length) candidates.push(`docs/audit/${files[files.length - 1]}`);
    }
  } catch {
    /* ignore */
  }
  for (const c of candidates) {
    const rel = repoRel(c, root);
    if (!rel) continue;
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    const j = loadJson(abs);
    if (j && Array.isArray(j.rows)) return { rel, json: j };
  }
  return null;
}

function renderPerfComparison(perf) {
  if (!perf) return '> 未找到可用的性能对比 JSON（可在 spec.perf_comparison_file 或 manifest.extra_artifacts 指定 round6 comparison JSON）；本节只列证据中的性能测试状态。\n';
  const { rel, json } = perf;
  const lines = [];
  lines.push(`性能对比原始文件：\`${rel}\`（自动渲染；绝对值与变化率同时给出，不以百分比替代绝对值）。`);
  if (json.flags && typeof json.flags === 'object') {
    lines.push(`\n对比环境标志：\`${JSON.stringify(json.flags)}\``);
  }
  const rows = json.rows || [];
  lines.push(`\n#### 阶段耗时（baseline → after；median / P95 / max，单位 ms）\n`);
  lines.push('| 场景 | 视口 | 数据源 | 阶段 | baseline median | baseline p95 | baseline max | after median | after p95 | after max | median Δ% |');
  lines.push('|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
  let phaseCount = 0;
  for (const r of rows) {
    const dsKind = r.data_source && typeof r.data_source === 'object' ? r.data_source.kind : r.data_source;
    for (const [phase, p] of Object.entries(r.phases || {})) {
      if (!p || !p.baseline || !p.after) continue;
      phaseCount += 1;
      lines.push(`| ${mdCell(r.id || r.title)} | ${mdCell(r.viewport?.name || r.viewport)} | ${mdCell(dsKind)} | ${mdCell(phase)} | ${fmtNum(p.baseline.median)} | ${fmtNum(p.baseline.p95)} | ${fmtNum(p.baseline.max)} | ${fmtNum(p.after.median)} | ${fmtNum(p.after.p95)} | ${fmtNum(p.after.max)} | ${fmtPct(p.median?.change_pct)} |`);
    }
  }
  if (!phaseCount) lines.push('| — | — | — | — | — | — | — | — | — | — | — |');
  lines.push(`\n#### 其它指标（baseline → after；自动）\n`);
  lines.push('| 场景 | 视口 | 指标 | baseline | after | Δ% |');
  lines.push('|---|---|---|---:|---:|---:|');
  let metricCount = 0;
  for (const r of rows) {
    for (const [name, m] of Object.entries(r.metrics || {})) {
      if (!m || typeof m !== 'object') continue;
      metricCount += 1;
      lines.push(`| ${mdCell(r.id || r.title)} | ${mdCell(r.viewport?.name || r.viewport)} | ${mdCell(name)} | ${fmtNum(m.baseline)} | ${fmtNum(m.after)} | ${fmtPct(m.median?.change_pct)} |`);
    }
  }
  if (!metricCount) lines.push('| — | — | — | — | — | — |');
  const notes = rows.map((r) => r.notes).filter(Boolean);
  if (notes.length) lines.push(`\n场景备注：\n` + notes.map((n) => `- ${String(n)}`).join('\n'));
  if (json.comparable_note) lines.push(`\n> ${json.comparable_note}`);
  if (Array.isArray(json.limitations) && json.limitations.length) lines.push(`\n对比限制：\n` + json.limitations.map((x) => `- ${x}`).join('\n'));
  return lines.join('\n') + '\n';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    help();
    return;
  }
  const manifestRel = repoRel(path.resolve(ROOT, typeof args.manifest === 'string' ? args.manifest : DEFAULT_MANIFEST6), ROOT);
  if (!manifestRel) fail('manifest 必须在仓库内');
  const manifestAbs = path.join(ROOT, manifestRel);
  if (!existsSync(manifestAbs)) fail(`manifest 不存在: ${manifestRel}`);
  const manifest = loadJson(manifestAbs);
  if (!manifest || !isRound6Manifest(manifest)) fail(`不是 round6 strict manifest（manifest_schema 需为 v3）: ${manifestRel}`);

  let spec = null;
  let specRel = null;
  if (typeof args.spec === 'string') {
    specRel = repoRel(path.resolve(ROOT, args.spec), ROOT);
    if (!specRel) fail('--spec 必须在仓库内');
    spec = loadJson(path.join(ROOT, specRel));
    if (!spec) fail(`spec 无法读取: ${specRel}`);
  }
  const paths = round6Paths(spec || {}, {});
  const outRel = repoRel(path.resolve(ROOT, typeof args.out === 'string' ? args.out : paths.report || DEFAULT_REPORT6), ROOT);
  if (!outRel) fail('--out 必须在仓库内');
  const claimsRel = repoRel(path.resolve(ROOT, typeof args['claims-out'] === 'string' ? args['claims-out'] : (manifest.report_claims_file || paths.report_claims || DEFAULT_REPORT_CLAIMS6)), ROOT);
  if (!claimsRel) fail('--claims-out 必须在仓库内');
  const sections = spec && spec.report_sections && typeof spec.report_sections === 'object' ? spec.report_sections : {};
  const rd = spec && spec.round6_report && typeof spec.round6_report === 'object' ? spec.round6_report : (spec && spec.report_data && typeof spec.report_data === 'object' ? spec.report_data : {});

  const ev = manifest.evidence || [];
  const statusCounts = { passed: 0, failed: 0, blocked: 0, skipped: 0 };
  let totalTests = 0, totalPassed = 0, totalFailed = 0, totalWarnings = 0, totalFailures = 0;
  for (const e of ev) {
    statusCounts[e.status] = (statusCounts[e.status] || 0) + 1;
    if (e.summary && typeof e.summary === 'object') {
      if (typeof e.summary.total === 'number') totalTests += e.summary.total;
      if (typeof e.summary.passed === 'number') totalPassed += e.summary.passed;
      if (typeof e.summary.failed === 'number') totalFailed += e.summary.failed;
      if (typeof e.summary.warnings === 'number') totalWarnings += e.summary.warnings;
      if (typeof e.summary.failures === 'number') totalFailures += e.summary.failures;
    }
  }
  const blocked = ev.filter((e) => e.status === 'blocked');
  const failed = ev.filter((e) => e.status === 'failed');
  const skipped = ev.filter((e) => e.status === 'skipped');
  const screenshotCount = (manifest.screenshots || []).reduce((n, s) => n + (s.count || 0), 0);
  const screenshotImages = (manifest.screenshots || []).reduce((n, s) => n + (s.images || 0), 0);
  const lineByFile = new Map((manifest.source_line_counts || []).map((x) => [x.file, x]));
  const baseByFile = new Map((manifest.baseline_line_counts || []).map((x) => [x.file, x]));
  const claims = [];
  const table = (headers, rows) => {
    const L2 = [];
    L2.push(`| ${headers.join(' | ')} |`);
    L2.push(`|${headers.map((h) => (h.includes('---') ? '---' : '---')).join('|')}|`);
    for (const r of rows) L2.push(`| ${r.map((x) => mdCell(x)).join(' | ')} |`);
    return L2;
  };
  const cmdText = (c) => (Array.isArray(c) ? c.join(' ') : c || '—');

  const L = [];
  L.push('# DATA2X 前端第六轮整改最终报告（Round 6）');
  L.push('');
  L.push('> 本报告由 `scripts/build_round6_report.mjs` 根据 round6 strict manifest（producer/validator 分离）、各 evidence JSON、runlog 与 spec.round6_report 自动生成；');
  L.push('> SHA、producer/validator 命令/exit/时间、证据状态、行数/字节、测试计数、截图数、性能前后值、Mock/real、Doris/audit 状态、环境、CI 等自动区块不得人工改写。');
  L.push('> 叙述性章节来自 spec.report_sections；本轮结构化数据来自 spec.round6_report。修改报告后必须重新运行生成器与 manifest（report hash 绑定）。');
  L.push('');
  L.push(`- manifest：\`${manifestRel}\`（schema \`${manifest.manifest_schema}\`，mode \`${manifest.evidence_mode}\`）`);
  L.push(`- code_head \`${manifest.code_head}\`；evidence_head \`${manifest.evidence_head}\`；report_commit \`${manifest.report_commit ?? '—'}\`；branch \`${manifest.branch ?? '—'}\``);
  if (manifest.runlog) L.push(`- runlog：\`${manifest.runlog.path}\`（sha256 \`${manifest.runlog.sha256}\`；producer_runs=${manifest.runlog.producer_runs ?? '—'}，validator_runs=${manifest.runlog.validator_runs ?? '—'}）`);
  L.push('');

  // ===== 1 =====
  L.push('## 1. 本轮 code_head / evidence_head / report_commit / branch / source fingerprint（自动）');
  L.push('');
  L.push(...table(['项', '值'], [
    ['code_head（被测源码 commit）', `\`${manifest.code_head}\``],
    ['evidence_head（证据 commit；含 evidence/runlog/截图/extra）', `\`${manifest.evidence_head ?? '—'}\``],
    ['report_commit（首次交付报告/manifest 的 commit）', `\`${manifest.report_commit ?? '—'}\``],
    ['head_at_generation（manifest 生成时 HEAD）', `\`${manifest.head_at_generation ?? '—'}\`（role=${manifest.head_at_generation_role ?? '—'}）`],
    ['branch', `\`${manifest.branch ?? '—'}\``],
    ['source_fingerprint_sha256', `\`${manifest.source_fingerprint_sha256}\``],
    ['worktree_clean / source_stable', `${manifest.worktree_clean} / ${manifest.source_stable}`],
    ['git_diff_binary_sha256', `\`${manifest.git_diff_binary_sha256}\``],
    ['untracked_manifest_sha256', `\`${manifest.untracked_manifest_sha256}\``],
    ['baseline_head（同工作量/文件规模基线）', `\`${manifest.baseline_head ?? '—'}\``],
    ['report sha256（本报告）', '见 manifest.report（提交后由 checker 校验；报告不自引用自身 hash）'],
  ]));
  L.push('');
  L.push('链关系（strict checker 硬校验）：`code_head → evidence_head → head_at_generation → 当前 HEAD`；`evidence_head → report_commit → 当前 HEAD`（report_commit 的 tree 必须包含本报告）。`head_at_generation` 存在性用 `git cat-file -e <sha>^{commit}`，并要求被 `refs/heads/<branch>` 包含；`--require-remote` 时还要求远端 main 已包含（push 后复核）。证据 commit 之后只允许 `docs/audit/` 变更，否则 stale。');
  L.push('');
  L.push('源码绑定说明：worktree_clean/source_fingerprint 来自 producer runlog 在**证据执行时**（`code_head`）采集的 clean state；`docs/audit` 与 `data/_testtmp` 从源码指纹排除（避免证据/报告自指），不得排除源码/测试/配置/生产脚本。');
  L.push('');

  // ===== 2 =====
  L.push('## 2. 修改文件清单与对应问题 ID（自动表 + 叙述）');
  L.push('');
  if (Array.isArray(rd.modified_files) && rd.modified_files.length) {
    const rows = rd.modified_files.map((m) => typeof m === 'string' ? [m, '—', '—'] : [m.file || m.file_path || '—', m.problem_id || m.problem || m.id || '—', m.change || m.change_summary || m.summary || '—']);
    L.push(...table(['文件', '问题 ID', '修改说明'], rows));
  } else {
    L.push('> spec.round6_report.modified_files 未提供：完整修改文件清单见 git diff code_head 与任务书问题 ID 对应；本报告不编造。');
  }
  L.push('');
  L.push(sectionText(sections, 'modified_files', ''));
  L.push('');

  // ===== 3 =====
  L.push('## 3. Jobs 虚拟 entry 结构、窗口范围算法、动态行高与键盘焦点策略');
  L.push('');
  L.push(sectionText(sections, 'jobs_virtual', '（spec.report_sections.jobs_virtual 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.jobs_virtual_points) && rd.jobs_virtual_points.length) { for (const p of rd.jobs_virtual_points) L.push(`- ${p}`); L.push(''); }
  {
    const rel = ev.filter((e) => /jobs.*virtual|jobs.*cursor|pagination/i.test(`${e.key} ${e.kind} ${e.file}`));
    if (rel.length) {
      L.push('Jobs 相关证据（自动）：');
      L.push('');
      L.push(...table(['key', 'kind', 'producer status/exit', 'validator status/exit', 'total/passed/failed', 'warnings'], rel.map((e) => [e.key, e.kind, `${e.producer_status ?? '—'}/${e.producer_exit_code ?? '—'}`, `${e.validator_status ?? '—'}/${e.validator_exit_code ?? '—'}`, `${fmtNum(e.summary?.total)}/${fmtNum(e.summary?.passed)}/${fmtNum(e.summary?.failed)}`, fmtNum(e.summary?.warnings)])));
      L.push('');
    }
  }

  // ===== 4 =====
  L.push('## 4. Runs history append 架构、显式 append 契约、fallback 条件与复杂度说明');
  L.push('');
  L.push(sectionText(sections, 'jobs_append', '（spec.report_sections.jobs_append 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.append_scale_rows) && rd.append_scale_rows.length) {
    L.push(...table(['loaded', 'batch', 'incoming', 'existing scanned', 'rowviews rebuilt', 'keys copied', 'prefix comparisons', 'row entries created', 'mode', 'fallback', 'duration ms', 'heap MB', 'DOM rows', '说明'], rd.append_scale_rows.map((r) => [r.loaded ?? '—', r.batch ?? r.pages ?? '—', r.incoming ?? r.incoming_items ?? '—', r.existing_scanned ?? r.existing_items_scanned ?? '—', r.existing_rowviews_rebuilt ?? r.rebuilt_row_views ?? '—', r.existing_keys_copied ?? r.keys_copied ?? '—', r.prefix_comparisons ?? '—', r.row_entries_created ?? '—', r.mode ?? r.transition_kind ?? '—', r.fallback ?? r.fallback_reason ?? '—', r.duration_ms ?? '—', r.heap_mb ?? '—', r.dom_rows ?? '—', r.note ?? ''])));
    L.push('');
  } else if (Array.isArray(rd.jobs_append_rows) && rd.jobs_append_rows.length) {
    L.push(...table(['pages/loaded', 'entries processed', 'set updates', 'main-thread ms', 'heap MB', '说明'], rd.jobs_append_rows.map((r) => [r.pages ?? r.loaded ?? '—', r.entries_processed ?? r.processed ?? '—', r.set_updates ?? '—', r.main_thread_ms ?? r.ms ?? '—', r.heap_mb ?? '—', r.note ?? ''])));
    L.push('');
  }

  // ===== 5 =====
  L.push('## 5. Runs append pipeline scale report（1000 / 5000 / 10000 / 25000）');
  L.push('');
  L.push(sectionText(sections, 'jobs_scale', ''));
  L.push('');
  if (Array.isArray(rd.append_scale_rows) && rd.append_scale_rows.length) {
    L.push(...table(['loaded', 'batch/pages', 'incoming', 'existing scanned', 'existing rowviews rebuilt', 'existing keys copied', 'prefix comparisons', 'row entries created', 'groups touched/created', 'offsets computed', 'mode', 'fallback', 'duration ms', 'heap MB', 'DOM rows/nodes', '说明'], rd.append_scale_rows.map((r) => [r.loaded ?? '—', r.batch ?? r.pages ?? '—', r.incoming ?? r.incoming_items ?? '—', r.existing_scanned ?? r.existing_items_scanned ?? '—', r.existing_rowviews_rebuilt ?? r.rebuilt_row_views ?? '—', r.existing_keys_copied ?? r.keys_copied ?? '—', r.prefix_comparisons ?? '—', r.row_entries_created ?? '—', r.groups_touched_created ?? r.groups_touched ?? '—', r.offsets_computed ?? '—', r.mode ?? r.transition_kind ?? '—', r.fallback ?? r.fallback_reason ?? '—', r.duration_ms ?? '—', r.heap_mb ?? '—', r.dom_rows ?? r.dom_nodes ?? '—', r.note ?? ''])));
    L.push('');
  } else if (Array.isArray(rd.jobs_scale_rows) && rd.jobs_scale_rows.length) {
    L.push(...table(['已加载条数', 'rendered entries', 'DOM nodes', 'JS heap MB', 'INP median ms', 'INP P95 ms', 'Long Task max ms', '备注'], rd.jobs_scale_rows.map((r) => [r.loaded ?? r.rows_loaded ?? r.records ?? '—', r.rendered_entries ?? r.rendered ?? '—', r.dom_nodes ?? r.dom ?? '—', r.heap_mb ?? r.heap_mb_median ?? '—', r.inp_median_ms ?? r.inp_median ?? '—', r.inp_p95_ms ?? r.inp_p95 ?? '—', r.long_task_max_ms ?? r.lt_max_ms ?? '—', r.note ?? ''])));
  } else {
    L.push('> spec.round6_report.jobs_scale_rows 未提供；请以 `frontend-jobs-virtual-round6-final` 等证据的 DOM/INP/LongTask 原始值与 perf comparison 为准（本报告不编造数值）。');
  }
  L.push('');
  if (rd.jobs_scale_note) { L.push(rd.jobs_scale_note); L.push(''); }

  // ===== 6 =====
  L.push('## 6. Runs sticky / measured cache 诊断（回归保护）与 scroll report');
  L.push('');
  L.push(sectionText(sections, 'runs_sticky', '（spec.report_sections.runs_sticky 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.runs_sticky_rows) && rd.runs_sticky_rows.length) {
    L.push(...table(['records', 'groups', 'lookup 次数', '最大比较次数', '复杂度/说明'], rd.runs_sticky_rows.map((r) => [r.records ?? r.rows ?? '—', r.groups ?? '—', r.lookups ?? r.lookup_count ?? '—', r.max_comparisons ?? r.comparisons ?? '—', r.note ?? r.complexity ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round6_report.runs_sticky_rows 未提供（需给出 1000/5000/10000 时 lower/upper-bound 比较次数与 O(log G) 证据）。');
    L.push('');
  }
  if (Array.isArray(rd.scroll_rows) && rd.scroll_rows.length) {
    L.push('#### Runs scroll report（真实 Playwright wheel / pointer click / 键盘；n≥10 独立 context；1440×900 + 390×844）');
    L.push('');
    L.push(...table(['场景', '视口', 'loaded', 'n', 'blank frames', 'blank ratio', 'frame gap median', 'frame gap P95', 'frame gap max', 'LongTask max', 'script self ms', 'trace', '说明'], rd.scroll_rows.map((r) => [r.scenario ?? '—', r.viewport ?? '—', r.loaded ?? '—', r.n ?? '—', r.blank_frames ?? r.scroll_blank_frames ?? '—', r.blank_ratio ?? '—', r.frame_gap_median_ms ?? '—', r.frame_gap_p95_ms ?? '—', r.frame_gap_max_ms ?? '—', r.long_task_max_ms ?? '—', r.script_self_ms ?? '—', r.trace ?? '—', r.note ?? ''])));
    L.push('');
  }

  // ===== 7 =====
  L.push('## 7. Jobs B INP 各交互 report（load-more / search / status / reset / rapid repeated input；n≥20）');
  L.push('');
  L.push(sectionText(sections, 'runs_cache', '（spec.report_sections.runs_cache 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.jobs_inp_rows) && rd.jobs_inp_rows.length) {
    L.push(...table(['交互', 'n_valid', 'INP median ms', 'INP P75 ms', 'INP P95 ms', 'INP max ms', 'LongTask max ms', '有效 interaction 数', 'wall median ms', 'wall P95 ms', 'valid interactionId', 'verdict', '说明'], rd.jobs_inp_rows.map((r) => [r.interaction ?? r.scenario ?? '—', r.n_valid ?? r.n ?? '—', r.inp_median_ms ?? '—', r.inp_p75_ms ?? r.p75_ms ?? '—', r.inp_p95_ms ?? '—', r.inp_max_ms ?? '—', r.long_task_max_ms ?? '—', r.valid_interactions ?? '—', r.wall_median_ms ?? '—', r.wall_p95_ms ?? '—', r.valid_interaction_id_count ?? r.valid_interaction_id ?? '—', r.verdict ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round6_report.jobs_inp_rows 未提供（需每交互 n/median/P95/max/LongTask/有效 interaction count/wall-clock；无有效 interactionId 不得 passed）。');
    L.push('');
  }
  if (Array.isArray(rd.runs_cache_rows) && rd.runs_cache_rows.length) {
    L.push(...table(['阶段/查询序列', 'measured keys', 'heap MB', 'append 行为', '说明'], rd.runs_cache_rows.map((r) => [r.stage ?? r.query ?? '—', r.measured_keys ?? r.keys ?? '—', r.heap_mb ?? '—', r.append ?? r.append_behavior ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round6_report.runs_cache_rows 未提供（需给出 reset 前/后、同查询加载更多保留、跨多次查询 key 数有界与内存数据）。');
    L.push('');
  }

  // ===== 8 =====
  L.push('## 8. Runs 搜索/筛选完整 INP、Event Timing、trace、API、render、layout 分段结果');
  L.push('');
  L.push(sectionText(sections, 'runs_inp', '（spec.report_sections.runs_inp 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.runs_inp_rows) && rd.runs_inp_rows.length) {
    L.push('INP/交互样本（n、median、P95、max；真实 Playwright 键盘输入；分 debounce 与 INP）：');
    L.push('');
    L.push(...table(['场景', 'n', 'INP median ms', 'INP P95 ms', 'INP max ms', 'debounce ms', 'Long Task max ms', '备注'], rd.runs_inp_rows.map((r) => [r.scenario ?? r.name ?? '—', r.n ?? r.samples ?? '—', r.inp_median_ms ?? r.median ?? '—', r.inp_p95_ms ?? r.p95 ?? '—', r.inp_max_ms ?? r.max ?? '—', r.debounce_ms ?? '—', r.long_task_max_ms ?? r.lt_max_ms ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.runs_inp_segments) && rd.runs_inp_segments.length) {
    L.push('INP 分段（Event Timing/API/JSON parse/normalize/render/layout/paint 等，median/P95/max ms）：');
    L.push('');
    L.push(...table(['分段', 'median ms', 'P95 ms', 'max ms', '说明'], rd.runs_inp_segments.map((r) => [r.segment ?? r.name ?? '—', r.median_ms ?? r.median ?? '—', r.p95_ms ?? r.p95 ?? '—', r.max_ms ?? r.max ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (!(rd.runs_inp_rows || rd.runs_inp_segments)) L.push('> spec.round6_report.runs_inp_rows / runs_inp_segments 未提供（不得只给 overall test passed；需原始值、trace 路径与分段）。\n');

  // ===== 9 =====
  L.push('## 9. baseline/after 同工作量说明、不可比较场景说明与性能前后对比');
  L.push('');
  L.push(sectionText(sections, 'fairness', '（spec.report_sections.fairness 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.fairness_rows) && rd.fairness_rows.length) {
    L.push(...table(['场景', 'baseline 工作量', 'after 工作量', '是否同工作量可比', '说明'], rd.fairness_rows.map((r) => [r.scenario ?? '—', r.baseline ?? r.baseline_work ?? '—', r.after ?? r.after_work ?? '—', r.comparable === false ? '否（不可比）' : '是', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.regression_disposition_rows) && rd.regression_disposition_rows.length) {
    L.push('#### Round5 所列 regressions 逐项 disposition（自动表；须保留未解决/回退项）');
    L.push('');
    L.push(...table(['regression/指标', 'scenario', 'before', 'after', 'Δ%', 'disposition', '说明'], rd.regression_disposition_rows.map((r) => [r.metric ?? r.id ?? '—', r.scenario ?? '—', r.before ?? '—', r.after ?? '—', r.delta_pct ?? '—', r.disposition ?? '—', r.note ?? ''])));
    L.push('');
  }
  const perf = findPerfComparison(ROOT, manifest, spec);
  L.push(renderPerfComparison(perf));
  L.push('');
  if (rd.fairness_note) { L.push(rd.fairness_note); L.push(''); }

  // ===== 10 =====
  L.push('## 10. Legacy audit records/误报修复前后、负向测试结果、capture 18/18');
  L.push('');
  L.push(sectionText(sections, 'audit', '（spec.report_sections.audit 未提供叙述。）'));
  L.push('');
  {
    const auditEv = ev.filter((e) => /audit/i.test(`${e.key} ${e.kind} ${e.file}`));
    if (auditEv.length) {
      L.push('Audit / audit-selftest 严格证据（自动，producer/validator 分离）：');
      L.push('');
      L.push(...table(['key', 'kind', 'producer status/exit', 'validator status/exit', 'total/passed/failed', 'warnings'], auditEv.map((e) => [e.key, e.kind, `${e.producer_status ?? '—'}/${e.producer_exit_code ?? '—'}`, `${e.validator_status ?? '—'}/${e.validator_exit_code ?? '—'}`, `${fmtNum(e.summary?.total)}/${fmtNum(e.summary?.passed)}/${fmtNum(e.summary?.failed)}`, fmtNum(e.summary?.warnings)])));
      L.push('');
    }
  }
  if (Array.isArray(rd.audit_before_after_rows) && rd.audit_before_after_rows.length) {
    L.push('修复前后（自动表）：');
    L.push('');
    L.push(...table(['指标/阶段', '修复前（Round4 clean audit）', '修复后（Round6 audit）', '说明'], rd.audit_before_after_rows.map((r) => [r.metric ?? r.name ?? '—', r.before ?? '—', r.after ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.audit_negative_rows) && rd.audit_negative_rows.length) {
    L.push('负向测试（自动表）：');
    L.push('');
    L.push(...table(['负向用例', '期望', '实际结果', '通过'], rd.audit_negative_rows.map((r) => [r.case ?? r.name ?? '—', r.expected ?? '—', r.result ?? r.actual ?? '—', r.pass === false ? 'FAIL' : 'PASS'])));
    L.push('');
  }
  if (Array.isArray(rd.capture_rows) && rd.capture_rows.length) {
    L.push('#### Capture 结果（正式 scripts/frontend_capture.mjs；双视口 overlay 18/18）');
    L.push('');
    L.push(...table(['视口', 'overlay', '截图', '结果', '说明'], rd.capture_rows.map((r) => [r.viewport ?? '—', r.overlay ?? r.name ?? '—', r.screenshot ?? '—', r.ok === false ? 'FAIL' : (r.result ?? 'PASS'), r.note ?? ''])));
    L.push('');
  }
  if (rd.audit_note) { L.push(rd.audit_note); L.push(''); }

  // ===== 11 =====
  L.push('## 11. strict evidence 每项 producer 与 validator 的实际 command / exit code / 时间（自动）');
  L.push('');
  L.push('每项证据的 producer 字段来自实际 producer 运行（写入 evidence JSON 顶层并经 producer runlog 校验）；validator 运行单独记录在 runlog.validator_runs 与 manifest.validator*；**不得用 validator exit 0 填 producer 结果**。producer passed + validator failed → 整体 failed；缺 producer/validator runlog → blocked/failed，不猜 passed。');
  L.push('');
  L.push(...table(['key', 'producer status/exit', 'producer started → finished (UTC)', 'producer command', 'validator status/exit', 'validator started → finished (UTC)', 'validator command', 'overall'], ev.map((e) => [e.key, `${e.producer_status ?? '—'} / ${e.producer_exit_code === null || e.producer_exit_code === undefined ? 'null' : e.producer_exit_code}`, `${fmtTime(e.started_at)} → ${fmtTime(e.finished_at)}`, mdCell(cmdText(e.command), 220), `${e.validator_status ?? '—'} / ${e.validator_exit_code === null || e.validator_exit_code === undefined ? 'null' : e.validator_exit_code}`, `${fmtTime(e.validator_started_at)} → ${fmtTime(e.validator_finished_at)}`, mdCell(cmdText(e.validator_command), 220), e.status])));
  L.push('');
  L.push('自动汇总：' + `evidence ${ev.length} 项 —— **passed ${statusCounts.passed} / failed ${statusCounts.failed} / blocked ${statusCounts.blocked} / skipped ${statusCounts.skipped}**；测试断言合计 ${totalPassed}/${totalTests}（failed 断言 ${totalFailed}）；warning 对象合计 ${totalWarnings}；failure 对象合计 ${totalFailures}。` + ' `evidence_all_exit_zero` 由 strict checker 按 producer 真实 exit_code 计算（blocked/skipped 不参与；manifest 不自证）。');
  L.push('');
  L.push('#### 全部 evidence 明细摘要（自动）');
  L.push('');
  L.push(...table(['key', 'kind', 'status', 'exit_code', 'total/passed/failed/warnings/failures', 'data_source', 'declared_only'], ev.map((e) => { const sm = e.summary && typeof e.summary === 'object' ? `${fmtNum(e.summary.total)}/${fmtNum(e.summary.passed)}/${fmtNum(e.summary.failed)}/${fmtNum(e.summary.warnings)}/${fmtNum(e.summary.failures)}` : '—'; return [e.key, e.kind, e.status, e.exit_code === null || e.exit_code === undefined ? 'null' : e.exit_code, sm, e.data_source || '—', (e.declared_only || []).map((d) => d.field).join(', ') || '—']; })));
  L.push('');
  L.push('> `declared_only` 字段无法由 checker 从逐条明细独立重算，已在 manifest 中显式标注；其余可由明细重算的字段均由 checker 重算。');
  L.push('');

  // ===== 12 =====
  L.push('## 12. 前端/后端测试明细与测试文件 SHA256');
  L.push('');
  L.push(sectionText(sections, 'test_details', '（spec.report_sections.test_details 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.test_results) && rd.test_results.length) {
    L.push(...table(['套件/命令', '结果', '退出码', '日志/证据'], rd.test_results.map((r) => [r.suite ?? r.name ?? '—', r.result ?? r.summary ?? '—', r.exit_code ?? '—', r.log ?? r.evidence ?? '—'])));
    L.push('');
  }
  L.push('测试文件 SHA256（自动，checker 会重算核对）：');
  L.push('');
  if (Array.isArray(manifest.test_files) && manifest.test_files.length) {
    L.push(...table(['测试文件', 'total_lines', 'bytes', 'sha256'], manifest.test_files.map((tf) => [`\`${tf.file}\``, tf.exists === false ? '—' : tf.total_lines, tf.exists === false ? '—' : tf.bytes, `\`${tf.sha256 ?? '—'}\``])));
  } else L.push('> **manifest.test_files 为空**：本轮未绑定测试文件 SHA256（严格 checker 会失败）。\n');
  L.push('');

  // ===== 13 =====
  L.push('## 13. 未完成项、blocked 项、warning、外部环境限制');
  L.push('');
  L.push(sectionText(sections, 'incomplete', '（spec.report_sections.incomplete 未提供叙述。）'));
  L.push('');
  if (blocked.length || skipped.length) {
    L.push(...table(['证据 key', '状态', 'producer exit', '原因', '后续动作'], [...blocked, ...skipped].map((e) => [e.key, e.status, e.exit_code === null || e.exit_code === undefined ? 'null' : e.exit_code, e.reason ?? '—', e.next_action ?? '—'])));
    L.push('');
  }
  if (failed.length) { L.push(`**注意：存在 failed 证据（最终交付不应有 failed）**：${failed.map((e) => `\`${e.key}\``).join('、')}。`); L.push(''); }
  if (Array.isArray(rd.unfinished) && rd.unfinished.length) { L.push('未完成/未达标项（spec.round6_report.unfinished）：'); for (const x of rd.unfinished) L.push(`- ${x}`); L.push(''); }
  if (Array.isArray(manifest.open_items) && manifest.open_items.length) { L.push('Open items（manifest.open_items）：'); for (const oi of manifest.open_items) L.push(`- ${oi}`); L.push(''); }
  if (Array.isArray(rd.external_limits) && rd.external_limits.length) { L.push('外部环境限制（spec.round6_report.external_limits）：'); for (const x of rd.external_limits) L.push(`- ${x}`); L.push(''); }
  {
    const warns = [];
    for (const e of ev) {
      if (Array.isArray(e.derivation_issues)) for (const i of e.derivation_issues.filter((x) => x.severity === 'warn')) warns.push(`${e.key}: ${i.code} — ${i.message}`);
      if (Array.isArray(e.mock_signal_issues)) for (const i of e.mock_signal_issues.filter((x) => x.severity === 'warn')) warns.push(`${e.key}: mock:${i.code} — ${i.message}`);
    }
    if (warns.length) { L.push('Evidence 派生 warning（逐项保留，不隐藏；warning≠failure）：'); for (const w of warns) L.push(`- ${w}`); L.push(''); }
    if (Array.isArray(manifest.build_warnings) && manifest.build_warnings.length) { L.push('Manifest build_warnings：'); for (const w of manifest.build_warnings) L.push(`- ${w}`); L.push(''); }
  }
  L.push(sectionText(sections, 'risks', ''));
  L.push('');

  // ===== 14 =====
  L.push('## 14. 未执行/未验证事项（不得写成通过）与 CI 状态');
  L.push('');
  {
    const nv = Array.isArray(manifest.verification?.not_verified) ? manifest.verification.not_verified.slice() : [];
    for (const x of rd.not_verified || []) if (!nv.includes(x)) nv.push(x);
    if (nv.length) { for (const x of nv) L.push(`- 未验证：${x}`); L.push(''); }
    else L.push('- manifest.verification.not_verified 为空：按 checker 规则需说明；未执行事项绝不能写成通过。');
    L.push('');
    const ci = manifest.ci || {};
    L.push(`CI 状态（自动）：status=\`${ci.status ?? '—'}\`，workflow_in_main=\`${ci.workflow_in_main}\`，actions_run=\`${ci.actions_run}\`，actions_url=\`${ci.actions_url ?? '—'}\`；pending 文件=\`${ci.workflow_file_pending ?? '—'}\`（exists=${ci.workflow_file_pending_exists}）；**pending 文件存在 ≠ 已进 main / 已运行**。`);
    if (ci.note) L.push(`CI note：${ci.note}`);
    L.push('');
    L.push('未验证真实环境/外部限制：生产数据库（HANA/Doris 生产）、真实 GPU、真实用户 RUM/P75、屏幕阅读器、IME、物理触屏、Safari/Firefox、GitHub Actions 实际运行等均未验证，不能描述为通过；mock/QA/headless 证据不得描述成生产/真实 GPU/RUM。');
    L.push('');
  }

  // ===== 15 =====
  L.push('## 15. 下一轮建议');
  L.push('');
  L.push(sectionText(sections, 'next_round', '（spec.report_sections.next_round 未提供叙述。）'));
  L.push('');

  // ===== 附录 =====
  L.push('## 附录 A：源码/脚本/报告行数与字节（自动，total_lines 口径）');
  L.push('');
  L.push(...table(['文件', 'total_lines', 'non_empty_lines（参考）', 'bytes', 'sha256'], (manifest.source_line_counts || []).filter((lc) => lc.file !== outRel).map((lc) => [`\`${lc.file}\``, lc.exists === false ? '—（缺失）' : lc.total_lines, lc.exists === false ? '—' : lc.non_empty_lines, lc.exists === false ? '—' : lc.bytes, lc.exists === false ? '—' : `\`${lc.sha256}\``])));
  L.push(`| \`${outRel}\`（本报告自身） | 见 manifest.source_line_counts | — | — | 由 checker 校验 live 值（不进入正文表，避免自指） |`);
  L.push('');
  L.push('## 附录 B：截图（自动遍历目录）');
  L.push('');
  L.push(`截图合计 **${screenshotCount}** 个文件（其中图片 ${screenshotImages} 个），目录：`);
  L.push('');
  for (const s of manifest.screenshots || []) L.push(`- \`${s.dir}\`：${s.count} 个（图片 ${s.images}；${s.bytes_total} bytes；tree_sha256 \`${s.tree_sha256}\`）`);
  if (!(manifest.screenshots || []).length) L.push('- （manifest.screenshots 为空）');
  L.push('');
  L.push('## 附录 C：环境与 CI（自动）');
  L.push('');
  const env = manifest.environment || {};
  L.push(`- node: \`${env.node ?? '—'}\`；npm: \`${env.npm ?? '—'}\`；playwright: ${Array.isArray(env.playwright) && env.playwright.length ? env.playwright.map((x) => '`' + x + '`').join('、') : '—'}`);
  L.push(`- browsers: ${Array.isArray(env.browsers) && env.browsers.length ? env.browsers.map((x) => '`' + x + '`').join('、') : '—'}；edge: \`${env.edge ?? '—'}\``);
  L.push(`- os: \`${env.os ? JSON.stringify(env.os) : '—'}\`；timezone: \`${env.timezone ?? '—'}\`；locale: \`${env.locale ?? '—'}\``);
  L.push(`- per-evidence environment_id：${Object.entries(env.per_evidence || {}).map(([k, v]) => `${k}=\`${v.environment_id}\`(${v.environment_source})`).join('、') || '—'}`);
  L.push('');
  L.push('## 附录 D：manifest 验证/一致性与复核命令');
  L.push('');
  L.push('- producer/validator 分离：evidence JSON 顶层为 producer 实际运行字段；validator 运行单独记录于 runlog.validator_runs 与 manifest.evidence[].validator*；manifest 记录 head_at_generation/report_commit 的 ancestry 关系。');
  L.push('- strict checker：`node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round6-final.json --json=docs/audit/frontend-evidence-consistency-round6-final.json`（push 后追加 `--require-remote` 复核远端可达性）。');
  L.push('- 复核顺序：producer runner → validator runner → evidence commit B → manifest draft → report → manifest final → report commit C → 回填 report_commit 重建 report/manifest → 交付 commit D → consistency。');
  L.push('');
  L.push('> 本报告自动数值区块未手工统计；均可由 `scripts/frontend_evidence_consistency.mjs` 对照 manifest/evidence/runlog/源码重算。叙述/结构化数据来自 spec.report_sections / spec.round6_report（lead 提供，报告生成器不编造未提供的实测值）。');
  L.push('');

  const reportText = L.join('\n') + '\n';
  const outAbs = path.join(ROOT, outRel);
  mkdirSync(path.dirname(outAbs), { recursive: true });
  writeFileSync(outAbs, reportText, 'utf8');
  const reportSha = sha256Buffer(Buffer.from(reportText, 'utf8'));

  // claims：每个 source_line_counts 行的 total_lines（text 含 `file` | total 字面片段）
  let claimSeq = 0;
  (manifest.source_line_counts || []).forEach((lc) => {
    if (lc.exists === false || typeof lc.total_lines !== 'number') return;
    if (lc.file === outRel) return;
    const text = `\`${lc.file}\` | ${lc.total_lines}`;
    if (!reportText.includes(text)) {
      console.error(`[build-round6-report] WARNING: 自动 claim 文本未在报告中出现（不应发生）: ${text}`);
      return;
    }
    claimSeq += 1;
    claims.push({ id: `line-${String(claimSeq).padStart(2, '0')}`, file: lc.file, text, value: lc.total_lines, report: outRel, note: 'auto: total_lines（含空行；报告行数与 manifest.sha256 绑定）' });
  });
  const sidecar = {
    claims_schema: 'data2x.round6-report-claims/v1',
    report: { path: outRel, sha256: reportSha, bytes: Buffer.byteLength(reportText, 'utf8') },
    code_head: manifest.code_head,
    evidence_head: manifest.evidence_head,
    report_commit: manifest.report_commit ?? null,
    claims,
    note: '自动生成：由 build_round6_report.mjs 从 manifest.source_line_counts 与同一份报告文本产出；重新生成报告后需重新运行 manifest builder。',
  };
  const claimsAbs = path.join(ROOT, claimsRel);
  mkdirSync(path.dirname(claimsAbs), { recursive: true });
  writeFileSync(claimsAbs, JSON.stringify(sidecar, null, 2) + '\n', 'utf8');

  console.log(`[build-round6-report] wrote ${outRel} (${Buffer.byteLength(reportText, 'utf8')} bytes, sha256=${reportSha})`);
  console.log(`[build-round6-report] wrote ${claimsRel} (${claims.length} auto line-count claims)`);
  console.log(`  evidence=${ev.length} status=${JSON.stringify(statusCounts)} totalTests=${totalTests} warnings=${totalWarnings} screenshots=${screenshotCount} perfComparison=${perf ? perf.rel : 'none'}`);
  console.log('  next: rerun build_frontend_evidence_manifest.mjs (with report_commit when applicable) to embed report hash/claims, then strict checker. Do NOT hand-edit the generated report.');
}


main();
