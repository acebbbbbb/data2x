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
  DEFAULT_MANIFEST7,
  DEFAULT_REPORT7,
  DEFAULT_REPORT_CLAIMS7,
  isRound7Manifest,
  round7Paths,
} from './round7_lib.mjs';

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
      'Round7 report builder',
      '用法: node scripts/build_round7_report.mjs --manifest=<round7 manifest> [--spec=<round7 spec>] [--out=<md>] [--claims-out=<json>]',
      `默认 manifest: ${DEFAULT_MANIFEST7}；默认报告: ${DEFAULT_REPORT7}；默认 claims: ${DEFAULT_REPORT_CLAIMS7}`,
      'spec.report_sections 可用键: summary, modified_files, jobs_virtual, jobs_append, jobs_scale, runs_sticky, runs_cache, runs_inp, fairness, audit, test_details, incomplete, risks, next_round, notes（字符串或字符串数组）。',
      'spec.round7_report 结构化数据键: modified_files, jobs_virtual_points, jobs_append_rows, jobs_scale_rows, runs_sticky_rows, runs_cache_rows, runs_inp_rows, runs_inp_segments, fairness_rows, audit_before_after_rows, audit_negative_rows, test_results, unfinished, external_limits, not_verified, notes。',
    ].join('\n'),
  );
}

function fail(msg) {
  console.error(`[build-round7-report] ERROR: ${msg}`);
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
  if (!perf) return '> 未找到可用的性能对比 JSON（可在 spec.perf_comparison_file 或 manifest.extra_artifacts 指定 round7 comparison JSON）；本节只列证据中的性能测试状态。\n';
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
  const manifestRel = repoRel(path.resolve(ROOT, typeof args.manifest === 'string' ? args.manifest : DEFAULT_MANIFEST7), ROOT);
  if (!manifestRel) fail('manifest 必须在仓库内');
  const manifestAbs = path.join(ROOT, manifestRel);
  if (!existsSync(manifestAbs)) fail(`manifest 不存在: ${manifestRel}`);
  const manifest = loadJson(manifestAbs);
  if (!manifest || !isRound7Manifest(manifest)) fail(`不是 round7 strict manifest（manifest_schema 需为 v3）: ${manifestRel}`);

  let spec = null;
  let specRel = null;
  if (typeof args.spec === 'string') {
    specRel = repoRel(path.resolve(ROOT, args.spec), ROOT);
    if (!specRel) fail('--spec 必须在仓库内');
    spec = loadJson(path.join(ROOT, specRel));
    if (!spec) fail(`spec 无法读取: ${specRel}`);
  }
  const paths = round7Paths(spec || {}, {});
  const outRel = repoRel(path.resolve(ROOT, typeof args.out === 'string' ? args.out : paths.report || DEFAULT_REPORT7), ROOT);
  if (!outRel) fail('--out 必须在仓库内');
  const claimsRel = repoRel(path.resolve(ROOT, typeof args['claims-out'] === 'string' ? args['claims-out'] : (manifest.report_claims_file || paths.report_claims || DEFAULT_REPORT_CLAIMS7)), ROOT);
  if (!claimsRel) fail('--claims-out 必须在仓库内');
  const sections = spec && spec.report_sections && typeof spec.report_sections === 'object' ? spec.report_sections : {};
  const rd = spec && spec.round7_report && typeof spec.round7_report === 'object' ? spec.round7_report : (spec && spec.report_data && typeof spec.report_data === 'object' ? spec.report_data : {});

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
  L.push('# DATA2X 前端第七轮整改最终报告（Round 7）');
  L.push('');
  L.push('> 本报告由 `scripts/build_round7_report.mjs` 根据 round7 strict manifest（producer/validator 分离）、各 evidence JSON、runlog 与 spec.round7_report 自动生成；');
  L.push('> SHA、producer/validator 命令/exit/时间、证据状态、行数/字节、测试计数、截图数、性能前后值、Mock/real、Doris/audit 状态、环境、CI 等自动区块不得人工改写。');
  L.push('> 叙述性章节来自 spec.report_sections；本轮结构化数据来自 spec.round7_report。修改报告后必须重新运行生成器与 manifest（report hash 绑定）。');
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
  L.push('## 2. 代码改动清单与每个改动对应的问题 ID（自动表 + 叙述）');
  L.push('');
  if (Array.isArray(rd.modified_files) && rd.modified_files.length) {
    const rows = rd.modified_files.map((m) => typeof m === 'string' ? [m, '—', '—'] : [m.file || m.file_path || '—', m.problem_id || m.problem || m.id || '—', m.change || m.change_summary || m.summary || '—']);
    L.push(...table(['文件', '问题 ID', '修改说明'], rows));
  } else {
    L.push('> spec.round7_report.modified_files 未提供：完整修改文件清单见 git diff code_head 与任务书问题 ID 对应；本报告不编造。');
  }
  L.push('');
  L.push(sectionText(sections, 'modified_files', ''));
  L.push('');

  // ===== 3 =====
  L.push('## 3. Round7 逐项问题清单（ID / 严重级别 / 文件行号 / 根因 / 修复方案 / owner / 状态）');
  L.push('');
  L.push(sectionText(sections, 'issues', ''));
  L.push('');
  if (Array.isArray(rd.issues) && rd.issues.length) {
    L.push(...table(['ID', '严重', '文件/行号', '根因', '修复方案', 'owner', '状态', '说明'], rd.issues.map((r) => [r.id ?? '—', r.severity ?? '—', r.files ?? r.file ?? r.location ?? '—', r.root_cause ?? r.cause ?? '—', r.fix ?? r.solution ?? '—', r.owner ?? '—', r.status ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.issues 未提供：逐项问题清单缺失；本报告不编造。');
    L.push('');
  }

  // ===== 4 =====
  L.push('## 4. Jobs B INP（baseline / after；evidence_validation_status 与 target_verdict 分离）');
  L.push('');
  L.push(sectionText(sections, 'jobs_inp', '（spec.report_sections.jobs_inp 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.jobs_inp_summary_rows) && rd.jobs_inp_summary_rows.length) {
    L.push(...table(['变体', 'evidence_validation_status', 'evidence_validation_state', 'target_verdict', 'target PASS/total', 'measured complete', 'required n', 'producer exit', '说明'], rd.jobs_inp_summary_rows.map((r) => [r.variant ?? '—', r.evidence_validation_status ?? '—', r.evidence_validation_state ?? '—', r.target_verdict ?? '—', `${r.target_passed ?? '—'}/${r.interactions_total ?? '—'}`, `${r.measured_complete ?? '—'}/${r.interactions_total ?? '—'}`, r.required_n ?? '—', r.exit_code ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.jobs_inp_rows) && rd.jobs_inp_rows.length) {
    L.push(...table(['变体', '交互', 'n_valid / n_req', 'INP median ms', 'INP P75 ms', 'INP P95 ms', 'INP max ms', 'LongTask max ms', '有效 interactionId', 'verdict', 'evidence_validation_status', 'target_verdict', '备注'], rd.jobs_inp_rows.map((r) => [r.variant ?? r.phase ?? '—', r.interaction ?? r.id ?? '—', `${r.n_valid ?? '—'}/${r.n_requested ?? '—'}`, r.inp_median_ms ?? r.median_ms ?? '—', r.inp_p75_ms ?? r.p75_ms ?? '—', r.inp_p95_ms ?? r.p95_ms ?? '—', r.inp_max_ms ?? r.max_ms ?? '—', r.long_task_max_ms ?? '—', r.valid_interaction_id_count ?? r.valid_interactions ?? '—', r.verdict ?? '—', r.evidence_validation_status ?? '—', r.target_verdict ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.jobs_inp_rows 未提供（需每交互 n/median/P75/P95/max/LongTask/有效 interactionId/wall-clock 与 evidence validation/target verdict；本报告不编造）。');
    L.push('');
  }
  const jiSummary = rd.jobs_inp_validation || {};
  L.push(`**Jobs INP 双状态口径（R7-05）**：evidence_validation_status=\`${jiSummary.evidence_validation_status ?? (jiSummary.after && jiSummary.after.evidence_validation_status) ?? '—'}\` 与 target_verdict=\`${jiSummary.target_verdict ?? (jiSummary.after && jiSummary.after.target_verdict) ?? '—'}\` 分开显示；**证据有效 ≠ 目标达标**。合法完整测量（producer exit0、n_valid≥required）即使 target NOT_MET 也允许 evidence validator passed，但 target verdict 仍必须写 NOT_MET；样本不足/NOT_MEASURED 必须是 measurement_incomplete（evidence validation failed），不写成 valid。`);
  L.push('');
  if (rd.presentation_summary && rd.presentation_summary.conclusions) {
    L.push('#### R7-04 Jobs presentation 成本归因（诊断矩阵，非 n=20 目标证据；small-sample n=3/cell）');
    L.push('');
    const pc = rd.presentation_summary.conclusions;
    L.push(`- primary：${pc.primary || '—'}`);
    if (pc.jobs_scoped) L.push(`- jobs_scoped：${pc.jobs_scoped}`);
    if (pc.system_fix) L.push(`- system_fix：${pc.system_fix}`);
    if (pc.remaining) L.push(`- remaining：${pc.remaining}`);
    if (Array.isArray(rd.presentation_rows) && rd.presentation_rows.length) {
      L.push('');
      L.push(...table(['variant', 'interaction', 'n', 'INP median', 'INP P95', 'pre median', 'proc median', 'LongTask max', 'LoAF max'], rd.presentation_rows.map((r) => [r.variant ?? '—', r.interaction ?? '—', r.n ?? '—', r.inp_median ?? '—', r.inp_p95 ?? '—', r.pre_median ?? '—', r.proc_median ?? '—', r.lt_max ?? '—', r.loaf_max ?? '—'])));
      L.push('');
    }
  }

  // ===== 5 =====
  L.push('## 5. R7-01 Jobs 搜索中文 IME composition 正确性（真实浏览器 composition 事件）');
  L.push('');
  L.push(sectionText(sections, 'ime', '（spec.report_sections.ime 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.ime_summary_rows) && rd.ime_summary_rows.length) {
    L.push(...table(['变体', 'checks passed/total', 'failed', 'verdict', 'exit_code', 'evidence_validation_status', '说明'], rd.ime_summary_rows.map((r) => [r.variant ?? '—', `${r.passed ?? '—'}/${r.total ?? '—'}`, r.failed ?? '—', r.target_verdict ?? r.verdict ?? '—', r.exit_code ?? '—', r.evidence_validation_status ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.ime_rows) && rd.ime_rows.length) {
    L.push(...table(['变体', 'case', 'check', 'ok', '说明'], rd.ime_rows.map((r) => [r.variant ?? '—', r.case ?? r.name ?? '—', r.check ?? '—', r.ok === true ? 'PASS' : (r.ok === false ? 'FAIL' : '—'), r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.ime_rows 未提供（需列 compositionstart 中间态不 emit、组合态 Enter 不 commit、组合态 Escape 不 clear、compositionend 只应用一次、之后 Enter 可提交、props/reset 不破坏输入/焦点等用例；不能只用普通 setValue 替代）。');
    L.push('');
  }

  // ===== 6 =====
  L.push('## 6. Runs 关键交互 INP（本轮 n≥20 baseline / after；evidence validation 与 target verdict 分离）');
  L.push('');
  L.push(sectionText(sections, 'runs_inp', '（spec.report_sections.runs_inp 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.runs_inp_summary_rows) && rd.runs_inp_summary_rows.length) {
    L.push(...table(['变体', 'evidence_validation_status', 'evidence_validation_state', 'target_verdict', 'target PASS/total', 'measured complete', 'required n', 'producer exit', '说明'], rd.runs_inp_summary_rows.map((r) => [r.variant ?? '—', r.evidence_validation_status ?? '—', r.evidence_validation_state ?? '—', r.target_verdict ?? '—', `${r.target_passed ?? '—'}/${r.interactions_total ?? '—'}`, `${r.measured_complete ?? '—'}/${r.interactions_total ?? '—'}`, r.required_n ?? '—', r.exit_code ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.runs_inp_rows) && rd.runs_inp_rows.length) {
    L.push(...table(['变体', '交互', 'n_valid / n_req', 'INP median ms', 'INP P75 ms', 'INP P95 ms', 'INP max ms', 'LongTask max ms', '有效 interactionId', 'verdict', 'evidence_validation_status', 'target_verdict', '备注'], rd.runs_inp_rows.map((r) => [r.variant ?? r.phase ?? '—', r.interaction ?? r.scenario ?? r.id ?? '—', `${r.n_valid ?? r.n ?? '—'}/${r.n_requested ?? '—'}`, r.inp_median_ms ?? r.median_ms ?? r.median ?? '—', r.inp_p75_ms ?? r.p75_ms ?? r.p75 ?? '—', r.inp_p95_ms ?? r.p95_ms ?? r.p95 ?? '—', r.inp_max_ms ?? r.max_ms ?? r.max ?? '—', r.long_task_max_ms ?? r.lt_max_ms ?? '—', r.valid_interaction_id_count ?? r.valid_interactions ?? '—', r.verdict ?? '—', r.evidence_validation_status ?? '—', r.target_verdict ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.runs_inp_rows 未提供（需 Runs search/status/reset/load-more 等本轮独立 INP n≥20 baseline/after 原始值；不得用 Round5 历史数字替代）。');
    L.push('');
  }
  if (Array.isArray(rd.runs_inp_segments) && rd.runs_inp_segments.length) {
    L.push('Runs INP 分段（Event Timing / inputDelay / processing / presentation / API / render / layout / paint；median/P95/max）：');
    L.push('');
    L.push(...table(['分段', 'median ms', 'P95 ms', 'max ms', '说明'], rd.runs_inp_segments.map((r) => [r.segment ?? r.name ?? '—', r.median_ms ?? r.median ?? '—', r.p95_ms ?? r.p95 ?? '—', r.max_ms ?? r.max ?? '—', r.note ?? ''])));
    L.push('');
  }

  // ===== 7 =====
  L.push('## 7. Runs mobile 390×844 专项回归（首次加载/滚动/加载更多/展开/快速反向/连续筛选重置；real wheel 与旧 rAF probe 分开）');
  L.push('');
  L.push(sectionText(sections, 'runs_mobile', '（spec.report_sections.runs_mobile 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.runs_mobile_rows) && rd.runs_mobile_rows.length) {
    L.push(...table(['场景', '方法（real-wheel / old-rAF-probe / load 等）', '指标', 'baseline', 'after', 'Δ%', '说明'], rd.runs_mobile_rows.map((r) => [r.scenario ?? r.id ?? '—', r.method ?? r.kind ?? '—', r.metric ?? '—', r.baseline ?? '—', r.after ?? '—', r.delta_pct ?? r.delta ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.runs_mobile_rows 未提供（390×844 本轮 baseline/after 首次加载、滚动、加载更多、展开、快速反向、连续筛选重置；real wheel 与旧 probe 分开；不能把视口模拟称真实移动设备通过）。');
    L.push('');
  }
  if (Array.isArray(rd.runs_mobile_targets) && rd.runs_mobile_targets.length) {
    L.push(...table(['target', 'status', '说明'], rd.runs_mobile_targets.map((r) => [r.id ?? r.target ?? '—', r.status ?? '—', r.note ?? r.evidence ?? ''])));
    L.push('');
  }

  // ===== 8 =====
  L.push('## 8. Runs memory（1k / 5k / 10k / 25k heap、measuredKeyCount、entries/rowViews/Map size、DOM nodes、生命周期）');
  L.push('');
  L.push(sectionText(sections, 'runs_memory', '（spec.report_sections.runs_memory 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.runs_memory_rows) && rd.runs_memory_rows.length) {
    L.push(...table(['loaded', '视口', 'heap baseline MB', 'heap after MB', 'Δ%', 'measuredKeys baseline/after', 'entries', 'rowViews', 'Map sizes', 'DOM nodes', '说明'], rd.runs_memory_rows.map((r) => [r.loaded ?? r.rows ?? '—', r.viewport ?? '—', r.heap_mb_baseline ?? r.baseline_heap_mb ?? '—', r.heap_mb_after ?? r.after_heap_mb ?? '—', r.heap_delta_pct ?? r.delta_pct ?? '—', `${r.measured_keys_baseline ?? '—'}/${r.measured_keys_after ?? '—'}`, r.entries ?? r.entries_after ?? '—', r.row_views ?? r.row_views_after ?? '—', r.map_sizes ?? r.maps ?? '—', r.dom_nodes ?? r.dom_nodes_after ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.runs_memory_rows 未提供（需 1k/5k/10k/25k heap、measuredKeyCount、entries/rowViews/Map size、DOM nodes；不得只报总 heap）。');
    L.push('');
  }
  if (Array.isArray(rd.runs_memory_lifecycle_rows) && rd.runs_memory_lifecycle_rows.length) {
    L.push(...table(['生命周期场景', '结果', '说明'], rd.runs_memory_lifecycle_rows.map((r) => [r.scenario ?? r.name ?? '—', r.result ?? '—', r.note ?? ''])));
    L.push('');
  }

  // ===== 9 =====
  L.push('## 9. Runs pipeline（8/8 combos 1k/5k/10k/25k × 50/100 baseline/after；append 复杂度与动态高度测量复杂度分开）');
  L.push('');
  L.push(sectionText(sections, 'runs_pipeline', '（spec.report_sections.runs_pipeline 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.runs_pipeline_summary_rows) && rd.runs_pipeline_summary_rows.length) {
    L.push(...table(['变体', 'scenarios/checks', 'combos', '覆盖', 'evidence_validation_status', 'target_verdict', '说明'], rd.runs_pipeline_summary_rows.map((r) => [r.variant ?? '—', r.scenarios ?? r.summary ?? '—', r.combos ?? '—', r.coverage ?? '—', r.evidence_validation_status ?? '—', r.target_verdict ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.runs_pipeline_rows) && rd.runs_pipeline_rows.length) {
    L.push(...table(['变体', 'loaded', 'batch/pageSize', 'incoming', 'existing scanned', 'rowviews rebuilt', 'keys copied', 'prefix', 'fallback', 'row entries', 'duration ms', 'heap MB', 'DOM rows', '说明'], rd.runs_pipeline_rows.map((r) => [r.variant ?? '—', r.loaded ?? '—', r.batch ?? r.pageSize ?? '—', r.incoming ?? '—', r.existing_scanned ?? '—', r.existing_rowviews_rebuilt ?? '—', r.existing_keys_copied ?? '—', r.prefix_comparisons ?? '—', r.fallback ?? '—', r.row_entries_created ?? '—', r.duration_ms ?? '—', r.heap_mb ?? '—', r.dom_rows ?? '—', r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.runs_pipeline_rows 未提供（需 25k@50 与 25k@100 完整 browser pipeline、8/8 combos baseline/after 原始值）。');
    L.push('');
  }
  if (Array.isArray(rd.runs_dynamic_rows) && rd.runs_dynamic_rows.length) {
    L.push('#### R7-02 动态高度 offsets 数据结构复杂度（独立于 append pipeline；真实结构计数，不以复杂度宣称/总耗时替代）');
    L.push('');
    L.push(...table(['loaded', '更新类型（头/中/尾/批量）', 'updates', 'nodes visited', 'nodes updated', 'offset rebuilds', 'suffix recomputed', 'duration ms', 'oracle 一致', '说明'], rd.runs_dynamic_rows.map((r) => [r.loaded ?? '—', r.update_kind ?? r.kind ?? '—', r.updates ?? '—', r.nodes_visited ?? '—', r.nodes_updated ?? '—', r.offset_rebuilds ?? '—', r.suffix_recomputed ?? '—', r.duration_ms ?? '—', r.oracle_match === false ? 'FAIL' : (r.oracle_match === true ? 'PASS' : '—'), r.note ?? ''])));
    L.push('');
  } else {
    L.push('> spec.round7_report.runs_dynamic_rows 未提供（需单条/批量高度更新的真实 nodes visited/updated、offset rebuilds、suffix recomputed 与 O(log N)/O(k log N) 上界及 oracle 一致性；.append pipeline existing*=0 不能替代动态测量复杂度）。');
    L.push('');
  }
  if (Array.isArray(rd.regression_disposition_rows) && rd.regression_disposition_rows.length) {
    L.push('#### Round6/R7 回归逐项 disposition（绝对值与 Δ 同时给出；未解决/回退如实保留）');
    L.push('');
    L.push(...table(['regression/指标', 'scenario', 'before', 'after', 'Δ%', 'disposition', '说明'], rd.regression_disposition_rows.map((r) => [r.metric ?? r.id ?? '—', r.scenario ?? '—', r.before ?? '—', r.after ?? '—', r.delta_pct ?? '—', r.disposition ?? '—', r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.runs_pipeline_targets) && rd.runs_pipeline_targets.length) {
    L.push(...table(['target', 'status', 'evidence'], rd.runs_pipeline_targets.map((r) => [r.id ?? r.target ?? '—', r.status ?? '—', r.evidence ?? r.note ?? ''])));
    L.push('');
  }
  if (Array.isArray(rd.real_cursor_rows) && rd.real_cursor_rows.length) {
    L.push('#### 真实后端 cursor 集成（R7-06；不是 mock；真实 QA 18877 data2x-server + SQLite，明确证据类）');
    L.push('');
    L.push(...table(['ID', 'evidence class', '检查', 'ok', '明细'], rd.real_cursor_rows.map((r) => [r.id ?? '—', r.segment ?? '—', r.name ?? '—', r.ok === true ? 'PASS' : 'FAIL', r.detail ?? ''])));
    L.push('');
    if (rd.real_cursor_summary) L.push(`真实 cursor 集成 summary：${JSON.stringify(rd.real_cursor_summary)}`);
    L.push('');
  }
  if (Array.isArray(rd.fairness_rows) && rd.fairness_rows.length) {
    L.push(...table(['场景', 'baseline 工作量', 'after 工作量', '是否同工作量可比', '说明'], rd.fairness_rows.map((r) => [r.scenario ?? '—', r.baseline ?? r.baseline_work ?? '—', r.after ?? r.after_work ?? '—', r.comparable === false ? '否（不可比）' : '是', r.note ?? ''])));
    L.push('');
  }
  const perf = findPerfComparison(ROOT, manifest, spec);
  L.push(renderPerfComparison(perf));
  L.push('');
  if (rd.fairness_note) { L.push(rd.fairness_note); L.push(''); }

  // ===== 10 =====
  L.push('## 10. Audit records / 负向测试 / capture / warnings disposition（R7-08）');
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
    L.push(...table(['指标/阶段', '修复前（Round4 clean audit）', '修复后（Round7 audit）', '说明'], rd.audit_before_after_rows.map((r) => [r.metric ?? r.name ?? '—', r.before ?? '—', r.after ?? '—', r.note ?? ''])));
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
  if (Array.isArray(rd.warnings_disposition_rows) && rd.warnings_disposition_rows.length) {
    L.push('#### Warnings disposition（Web check + audit；逐类 owner/处置/期限；不静默删 warning）');
    L.push('');
    L.push(...table(['来源', '规则/类别', '数量', '新增/历史', '分类（可修复/例外/已清理）', 'owner', '处置/抑制理由', '清理期限'], rd.warnings_disposition_rows.map((r) => [r.source ?? r.suite ?? '—', r.rule ?? r.category ?? '—', r.count ?? r.n ?? '—', r.origin ?? r.new_or_history ?? '—', r.classification ?? r.status ?? '—', r.owner ?? '—', r.disposition ?? r.rationale ?? '—', r.deadline ?? r.due ?? '—'])));
    L.push('');
  }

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
  L.push('## 12. 新增/更新单元测试、组件测试、浏览器 E2E 与测试明细 / 测试文件 SHA256');
  L.push('');
  L.push(sectionText(sections, 'test_details', '（spec.report_sections.test_details 未提供叙述。）'));
  L.push('');
  if (Array.isArray(rd.new_tests) && rd.new_tests.length) {
    L.push('#### R7 新增/更新测试（单元 / 组件 / 浏览器 E2E；对应问题 ID）');
    L.push('');
    L.push(...table(['类型', '测试文件/脚本', '覆盖内容', '对应问题', '命令/结果', '说明'], rd.new_tests.map((r) => [r.type ?? r.kind ?? '—', r.file ?? r.name ?? '—', r.covers ?? r.description ?? '—', r.problem_id ?? r.ids ?? '—', r.result ?? r.command ?? '—', r.note ?? ''])));
    L.push('');
  }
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
  if (Array.isArray(rd.unfinished) && rd.unfinished.length) { L.push('未完成/未达标项（spec.round7_report.unfinished）：'); for (const x of rd.unfinished) L.push(`- ${x}`); L.push(''); }
  if (Array.isArray(manifest.open_items) && manifest.open_items.length) { L.push('Open items（manifest.open_items）：'); for (const oi of manifest.open_items) L.push(`- ${oi}`); L.push(''); }
  if (Array.isArray(rd.external_limits) && rd.external_limits.length) { L.push('外部环境限制（spec.round7_report.external_limits）：'); for (const x of rd.external_limits) L.push(`- ${x}`); L.push(''); }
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
  L.push('## 14. CI 运行记录、环境、commit SHA、source fingerprint、截图与未验证事项');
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
    if (ci.run_id || ci.run_url || ci.conclusion) L.push(`CI run 明细：run_id=\`${ci.run_id ?? '—'}\`，url=\`${ci.run_url ?? '—'}\`，conclusion=\`${ci.conclusion ?? '—'}\`，head_sha=\`${ci.head_sha ?? '—'}\`，event=\`${ci.event ?? '—'}\`，workflow=\`${ci.workflow ?? '—'}\`。`);
    if (Array.isArray(rd.ci_jobs_rows) && rd.ci_jobs_rows.length) {
      L.push('');
      L.push(...table(['CI job', 'status', 'conclusion', '关键步骤/备注'], rd.ci_jobs_rows.map((r) => [r.name ?? r.job ?? '—', r.status ?? '—', r.conclusion ?? '—', r.note ?? r.steps ?? ''])));
    }
    if (rd.ci_evidence_note) { L.push(''); L.push(rd.ci_evidence_note); }
    if (Array.isArray(rd.environment_rows) && rd.environment_rows.length) {
      L.push('');
      L.push(...table(['环境项', '值'], rd.environment_rows.map((r) => [r.item ?? r.name ?? '—', r.value ?? '—'])));
    }
    if (Array.isArray(rd.screenshot_disposition_rows) && rd.screenshot_disposition_rows.length) {
      L.push('');
      L.push(...table(['截图/目录', '数量/状态', '说明'], rd.screenshot_disposition_rows.map((r) => [r.dir ?? r.name ?? '—', r.count ?? r.status ?? '—', r.note ?? ''])));
    }
    L.push('');
    L.push('未验证真实环境/外部限制：生产数据库（HANA/Doris 生产）、真实硬件 GPU、真实用户 RUM/P75、物理触屏/真实 Android/iOS 设备、屏幕阅读器、真实中文 IME（浏览器 composition 事件不等同全部真实 IME）、Safari/Firefox、GitHub Actions（如未实际成功）等均未验证，不能描述为通过；mock/QA/headless 证据不得描述成生产/真实 GPU/RUM。');
    L.push('未验证真实环境/外部限制：生产数据库（HANA/Doris 生产）、真实 GPU、真实用户 RUM/P75、屏幕阅读器、IME、物理触屏、Safari/Firefox、GitHub Actions 实际运行等均未验证，不能描述为通过；mock/QA/headless 证据不得描述成生产/真实 GPU/RUM。');
    L.push('');
  }

  // ===== 15 =====
  L.push('## 15. Round7 放行门槛判定 与 下一轮建议');
  L.push('');
  if (Array.isArray(rd.gate_rows) && rd.gate_rows.length) {
    L.push('#### 最终放行门槛（全部满足才可声明“Round7 前端性能整改完成”；否则如实列未达）');
    L.push('');
    L.push(...table(['门槛', '状态', '证据/说明'], rd.gate_rows.map((r) => [r.requirement ?? r.gate ?? '—', r.status ?? '—', r.evidence ?? r.note ?? ''])));
    L.push('');
  }
  if (rd.gate_statement) { L.push(`**放行结论**：${rd.gate_statement}`); L.push(''); }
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
  L.push('- strict checker：`node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round7-final.json --json=docs/audit/frontend-evidence-consistency-round7-final.json`（push 后追加 `--require-remote` 复核远端可达性）。');
  L.push('- 复核顺序：producer runner → validator runner → evidence commit B → manifest draft → report → manifest final → report commit C → 回填 report_commit 重建 report/manifest → 交付 commit D → consistency。');
  L.push('');
  L.push('> 本报告自动数值区块未手工统计；均可由 `scripts/frontend_evidence_consistency.mjs` 对照 manifest/evidence/runlog/源码重算。叙述/结构化数据来自 spec.report_sections / spec.round7_report（lead 提供，报告生成器不编造未提供的实测值）。');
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
      console.error(`[build-round7-report] WARNING: 自动 claim 文本未在报告中出现（不应发生）: ${text}`);
      return;
    }
    claimSeq += 1;
    claims.push({ id: `line-${String(claimSeq).padStart(2, '0')}`, file: lc.file, text, value: lc.total_lines, report: outRel, note: 'auto: total_lines（含空行；报告行数与 manifest.sha256 绑定）' });
  });
  const sidecar = {
    claims_schema: 'data2x.round7-report-claims/v1',
    report: { path: outRel, sha256: reportSha, bytes: Buffer.byteLength(reportText, 'utf8') },
    code_head: manifest.code_head,
    evidence_head: manifest.evidence_head,
    report_commit: manifest.report_commit ?? null,
    claims,
    note: '自动生成：由 build_round7_report.mjs 从 manifest.source_line_counts 与同一份报告文本产出；重新生成报告后需重新运行 manifest builder。',
  };
  const claimsAbs = path.join(ROOT, claimsRel);
  mkdirSync(path.dirname(claimsAbs), { recursive: true });
  writeFileSync(claimsAbs, JSON.stringify(sidecar, null, 2) + '\n', 'utf8');

  console.log(`[build-round7-report] wrote ${outRel} (${Buffer.byteLength(reportText, 'utf8')} bytes, sha256=${reportSha})`);
  console.log(`[build-round7-report] wrote ${claimsRel} (${claims.length} auto line-count claims)`);
  console.log(`  evidence=${ev.length} status=${JSON.stringify(statusCounts)} totalTests=${totalTests} warnings=${totalWarnings} screenshots=${screenshotCount} perfComparison=${perf ? perf.rel : 'none'}`);
  console.log('  next: rerun build_frontend_evidence_manifest.mjs (with report_commit when applicable) to embed report hash/claims, then strict checker. Do NOT hand-edit the generated report.');
}


main();
