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
import { DEFAULT_REPORT, DEFAULT_REPORT_CLAIMS, DEFAULT_MANIFEST, isRound4Manifest, round4Paths } from './round4_lib.mjs';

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
      'Round4 report builder',
      '用法: node scripts/build_round4_report.mjs --manifest=<round4 manifest> [--spec=<round4 spec>] [--out=<md>] [--claims-out=<json>]',
      `默认 manifest: ${DEFAULT_MANIFEST}；默认报告: ${DEFAULT_REPORT}；默认 claims: ${DEFAULT_REPORT_CLAIMS}`,
      'spec.report_sections 可用键: summary, completed, incomplete, jobs, runs, jobform, doris, perf, test_details, data_sources, risks, next_round, notes（字符串或字符串数组）。',
    ].join('\n'),
  );
}

function fail(msg) {
  console.error(`[build-round4-report] ERROR: ${msg}`);
  process.exit(1);
}

function mdCell(value, max = 0) {
  let s = value === null || value === undefined ? '—' : String(value);
  if (max && s.length > max) s = s.slice(0, max) + '…';
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/`/g, '\\`');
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
  if (!perf) return '> 未找到可用的性能对比 JSON（可在 spec.perf_comparison_file 或 manifest.extra_artifacts 指定 `frontend-perf-round4-comparison.json`）；本节只列证据中的性能测试状态。\n';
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
  const manifestRel = repoRel(path.resolve(ROOT, typeof args.manifest === 'string' ? args.manifest : DEFAULT_MANIFEST), ROOT);
  if (!manifestRel) fail('manifest 必须在仓库内');
  const manifestAbs = path.join(ROOT, manifestRel);
  if (!existsSync(manifestAbs)) fail(`manifest 不存在: ${manifestRel}`);
  const manifest = loadJson(manifestAbs);
  if (!manifest || !isRound4Manifest(manifest)) fail(`不是 round4 strict manifest（manifest_schema 需为 v2）: ${manifestRel}`);

  let spec = null;
  let specRel = null;
  if (typeof args.spec === 'string') {
    specRel = repoRel(path.resolve(ROOT, args.spec), ROOT);
    if (!specRel) fail('--spec 必须在仓库内');
    spec = loadJson(path.join(ROOT, specRel));
    if (!spec) fail(`spec 无法读取: ${specRel}`);
  }
  const paths = round4Paths(spec || {}, {});
  const outRel = repoRel(path.resolve(ROOT, typeof args.out === 'string' ? args.out : paths.report || DEFAULT_REPORT), ROOT);
  if (!outRel) fail('--out 必须在仓库内');
  const claimsRel = repoRel(path.resolve(ROOT, typeof args['claims-out'] === 'string' ? args['claims-out'] : (manifest.report_claims_file || paths.claims || DEFAULT_REPORT_CLAIMS)), ROOT);
  if (!claimsRel) fail('--claims-out 必须在仓库内');
  const reportDirRel = path.posix.dirname(outRel);
  const sections = spec && spec.report_sections && typeof spec.report_sections === 'object' ? spec.report_sections : {};

  const ev = manifest.evidence || [];
  const byKey = new Map(ev.map((e) => [e.key, e]));
  const statusCounts = { passed: 0, failed: 0, blocked: 0, skipped: 0 };
  let totalTests = 0;
  let totalPassed = 0;
  let totalFailed = 0;
  let totalWarnings = 0;
  let totalFailures = 0;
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

  const L = [];
  L.push('# DATA2X 前端第四轮整改最终报告（Round 4）');
  L.push('');
  L.push('> 本报告由 `scripts/build_round4_report.mjs` 根据 round4 strict manifest、各 evidence JSON 与 runlog 自动生成；');
  L.push('> 数字区块（SHA、行数/字节、测试计数、warning/blocked、截图数、性能前后值、Mock/real、Doris 状态、环境、CI）不得人工改写，');
  L.push('> 修改报告后必须重新运行生成器并重新生成 manifest（report sha256 绑定）。叙述性章节来自 spec.report_sections。');
  L.push('');
  L.push(`- manifest：\`${manifestRel}\`（schema \`${manifest.manifest_schema}\`，mode \`${manifest.evidence_mode}\`）`);
  L.push(`- 报告生成输入：code_head \`${manifest.code_head}\`，evidence_head \`${manifest.evidence_head}\`，branch \`${manifest.branch ?? '—'}\``);
  if (manifest.runlog) L.push(`- runlog：\`${manifest.runlog.path}\`（sha256 \`${manifest.runlog.sha256}\`；执行窗口 ${fmtTime(manifest.runlog.started_at)} → ${fmtTime(manifest.runlog.finished_at)}）`);
  L.push('');

  // 1. SHA / source binding
  L.push('## 1. 本轮代码提交和证据提交 SHA（自动）');
  L.push('');
  L.push('| 项 | 值 |');
  L.push('|---|---|');
  L.push(`| code_head（被测源码 commit） | \`${manifest.code_head}\` |`);
  L.push(`| evidence_head（证据 commit） | \`${manifest.evidence_head ?? '—'}\` |`);
  L.push(`| branch | \`${manifest.branch ?? '—'}\` |`);
  L.push(`| source_fingerprint_sha256 | \`${manifest.source_fingerprint_sha256}\` |`);
  L.push(`| worktree_clean / source_stable | ${manifest.worktree_clean} / ${manifest.source_stable} |`);
  L.push(`| git_diff_binary_sha256 | \`${manifest.git_diff_binary_sha256}\` |`);
  L.push(`| untracked_manifest_sha256 | \`${manifest.untracked_manifest_sha256}\` |`);
  L.push(`| manifest 生成时 HEAD（head_at_generation） | \`${manifest.head_at_generation ?? '—'}\` |`);
  L.push(`| baseline_head（前后规模对比基线） | \`${manifest.baseline_head ?? '—'}\` |`);
  L.push(`| report sha256 | 见 manifest.report（提交后由 checker 校验，报告不自引用自身 hash） |`);
  L.push('');
  L.push('源码绑定说明：worktree_clean/source_fingerprint 来自 runlog 在**证据执行时**（`code_head`）采集的 clean state；`docs/audit/` 整体从源码指纹排除（避免报告/证据自指）。证据 commit 之后的变更只允许出现在 `docs/audit/`（证据/报告/交付输出），否则 checker 判 stale。');
  L.push('');

  // 2. 实际完成项
  L.push('## 2. 实际完成项（自动状态 + 叙述）');
  L.push('');
  L.push(`自动汇总：evidence ${ev.length} 项 —— **passed ${statusCounts.passed} / failed ${statusCounts.failed} / blocked ${statusCounts.blocked} / skipped ${statusCounts.skipped}**；测试断言合计 ${totalPassed}/${totalTests}（failed 断言 ${totalFailed}）；warning 对象合计 ${totalWarnings}；failure 对象合计 ${totalFailures}。`);
  L.push('');
  L.push(sectionText(sections, 'completed', `- 通过（passed）证据：${ev.filter((e) => e.status === 'passed').map((e) => `\`${e.key}\``).join('、') || '无'}${blocked.length ? `；blocked：${blocked.map((e) => `\`${e.key}\``).join('、')}` : ''}${skipped.length ? `；skipped：${skipped.map((e) => `\`${e.key}\``).join('、')}` : ''}${failed.length ? `；failed：${failed.map((e) => `\`${e.key}\``).join('、')}` : ''}。`));
  L.push('');

  // 3. 未完成项及原因
  L.push('## 3. 未完成项及原因（blocked/skipped/open_items 自动 + 叙述）');
  L.push('');
  if (blocked.length || skipped.length) {
    L.push('| 证据 key | 状态 | exit_code | 原因 | 后续动作 | 尝试命令退出码 |');
    L.push('|---|---|---|---|---|---|');
    for (const e of [...blocked, ...skipped]) L.push(`| ${mdCell(e.key)} | ${e.status} | ${fmtNum(e.exit_code)} | ${mdCell(e.reason)} | ${mdCell(e.next_action)} | ${e.attempt_exit_code === null || e.attempt_exit_code === undefined ? '—' : e.attempt_exit_code} |`);
    L.push('');
  }
  if (failed.length) {
    L.push(`**注意：存在 failed 证据（最终交付不应有 failed）**：${failed.map((e) => `\`${e.key}\``).join('、')}。`);
    L.push('');
  }
  if (Array.isArray(manifest.open_items) && manifest.open_items.length) {
    L.push('Open items（manifest.open_items）：');
    for (const oi of manifest.open_items) L.push(`- ${oi}`);
    L.push('');
  }
  L.push(sectionText(sections, 'incomplete', '（spec.report_sections.incomplete 未提供：以上为自动列出的 blocked/skipped/open_items。）'));
  L.push('');

  // Evidence 总表
  L.push('### 2.1 / 9.1 全部 evidence 执行状态（自动，来自 runlog）');
  L.push('');
  L.push('| key | kind | status | exit_code | 结果摘要 | data_source | 开始 → 结束 (UTC) | 耗时 ms |');
  L.push('|---|---|---|---:|---|---|---|---:|');
  for (const e of ev) {
    const sm = e.summary && typeof e.summary === 'object' ? `total ${fmtNum(e.summary.total)} / passed ${fmtNum(e.summary.passed)} / failed ${fmtNum(e.summary.failed)} / warnings ${fmtNum(e.summary.warnings)}${typeof e.summary.failures === 'number' ? ' / failures ' + e.summary.failures : ''}` : '—（blocked/skipped 无结果摘要）';
    L.push(`| ${mdCell(e.key)} | ${mdCell(e.kind)} | ${e.status} | ${e.exit_code === null ? 'null' : e.exit_code} | ${mdCell(sm)} | ${mdCell(e.data_source)} | ${fmtTime(e.started_at)} → ${fmtTime(e.finished_at)} | ${fmtNum(e.duration_ms)} |`);
  }
  L.push('');
  L.push('#### 可复现命令（自动，来自 runlog；敏感参数已脱敏）');
  L.push('');
  for (const e of ev) {
    const cmd = Array.isArray(e.command) ? e.command : e.command ? [e.command] : null;
    L.push(`- **${e.key}**（${e.status}${e.exit_code === null ? '' : `, exit ${e.exit_code}`}）：${cmd ? '`' + cmd.map((x) => String(x).replace(/`/g, '\\`')).join(' ') + '`' : '—' + (e.reason ? `（${e.reason}）` : '')}`);
  }
  L.push('');

  // 4. Jobs
  L.push('## 4. Jobs 分页设计和测试结果');
  L.push('');
  L.push(sectionText(sections, 'jobs', '（spec.report_sections.jobs 未提供叙述；以下为自动证据摘要。）'));
  L.push('');
  {
    const relJob = ev.filter((e) => /pagination|jobs/i.test(`${e.key} ${e.kind} ${e.file}`));
    if (relJob.length) {
      L.push('相关证据（自动）：');
      L.push('');
      L.push('| key | status | exit_code | total/passed/failed | warnings |');
      L.push('|---|---|---:|---|---:|');
      for (const e of relJob) L.push(`| ${mdCell(e.key)} | ${e.status} | ${e.exit_code === null ? 'null' : e.exit_code} | ${fmtNum(e.summary?.total)}/${fmtNum(e.summary?.passed)}/${fmtNum(e.summary?.failed)} | ${fmtNum(e.summary?.warnings)} |`);
      L.push('');
    } else L.push('> manifest 未列出 key/kind 含 pagination/jobs 的 evidence（请检查 spec.evidence）。\n');
    const jobsFiles = [...lineByFile.keys()].filter((f) => /Jobs\.vue|useJobsListModel|jobsCursor|jobsList|pagination/i.test(f));
    if (jobsFiles.length) {
      L.push('相关文件规模（自动，total_lines 含空行）：');
      for (const f of jobsFiles) {
        const cur = lineByFile.get(f);
        const b = baseByFile.get(f);
        L.push(`- \`${f}\`: ${b && b.total_lines !== null ? `baseline ${b.total_lines} → ` : ''}当前 ${cur.total_lines} 行（${cur.bytes} bytes）`);
      }
      L.push('');
    }
  }

  // 5. Runs
  L.push('## 5. Runs 虚拟列表设计和性能结果');
  L.push('');
  L.push(sectionText(sections, 'runs', '（spec.report_sections.runs 未提供叙述；以下为自动证据摘要。）'));
  L.push('');
  {
    const relRuns = ev.filter((e) => /runs|perf|trace/i.test(`${e.key} ${e.kind} ${e.file}`));
    if (relRuns.length) {
      L.push('相关证据（自动）：');
      L.push('');
      L.push('| key | status | exit_code | 摘要 |');
      L.push('|---|---|---:|---|');
      for (const e of relRuns) L.push(`| ${mdCell(e.key)} | ${e.status} | ${e.exit_code === null ? 'null' : e.exit_code} | ${mdCell(e.summary ? `total ${fmtNum(e.summary.total)} / passed ${fmtNum(e.summary.passed)} / failed ${fmtNum(e.summary.failed)} / warnings ${fmtNum(e.summary.warnings)}` : '—')} |`);
      L.push('');
    } else L.push('> manifest 未列出 key/kind 含 runs/perf/trace 的 evidence（请检查 spec.evidence）。\n');
    const runsFiles = [...lineByFile.keys()].filter((f) => /Runs\.vue|useRunsHistory|virtual|runs\.ts/i.test(f));
    if (runsFiles.length) {
      L.push('相关文件规模（自动）：');
      for (const f of runsFiles) {
        const cur = lineByFile.get(f);
        const b = baseByFile.get(f);
        L.push(`- \`${f}\`: ${b && b.total_lines !== null ? `baseline ${b.total_lines} → ` : ''}当前 ${cur.total_lines} 行（${cur.bytes} bytes）`);
      }
      L.push('');
    }
  }

  // 6. JobForm 规模
  L.push('## 6. JobForm 拆分前后职责与文件规模（自动行数/字节 + 叙述）');
  L.push('');
  L.push(sectionText(sections, 'jobform', '（spec.report_sections.jobform 未提供叙述；以下为自动规模表。）'));
  L.push('');
  {
    // 报告自身不进入报告内的行数表（避免生成时的“报告尚不存在”自指行）；报告 live 行数/字节/hash 记录在 manifest 并由 checker 校验。
    const rows = (manifest.source_line_counts || []).filter((x) => x.file !== outRel && x.exists && x.total_lines !== null);
    L.push(`行数口径：\`${manifest.line_count_definition || 'total_lines = LF 数（含空行；末尾无换行补计）'}\`。以下为自动生成（报告引用必须使用 total_lines）。`);
    L.push('');
    L.push('| 文件 | baseline total_lines | 当前 total_lines | Δ行数 | non_empty_lines（仅参考） | bytes |');
    L.push('|---|---:|---:|---:|---:|---:|');
    for (const cur of rows) {
      const b = baseByFile.get(cur.file);
      const bv = b && b.exists && typeof b.total_lines === 'number' ? b.total_lines : null;
      const delta = bv !== null ? cur.total_lines - bv : null;
      L.push(`| \`${cur.file}\` | ${bv === null ? '—' : bv} | ${cur.total_lines} | ${delta === null ? '—' : (delta > 0 ? '+' : '') + delta} | ${cur.non_empty_lines} | ${cur.bytes} |`);
    }
    L.push('');
    if (manifest.baseline_head) L.push(`baseline commit：\`${manifest.baseline_head}\`（自动从 git blob 计算；checker 会重算核对）。\n`);
  }

  // 7. Doris
  L.push('## 7. Doris 真实验证结果 / BLOCKED 说明（自动 + 叙述）');
  L.push('');
  {
    const dorisEv = ev.filter((e) => /doris/i.test(`${e.key} ${e.kind} ${e.file} ${e.data_source_note || ''}`));
    if (dorisEv.length) {
      L.push('| key | status | exit_code | data_source | 说明 |');
      L.push('|---|---|---:|---|---|');
      for (const e of dorisEv) {
        let detail = e.status === 'blocked' ? `BLOCKED：${e.reason || '—'}；后续：${e.next_action || '—'}` : e.status === 'passed' ? `自动摘要：total ${fmtNum(e.summary?.total)} / passed ${fmtNum(e.summary?.passed)} / failed ${fmtNum(e.summary?.failed)}` : e.status === 'failed' ? `FAILED：${e.error || e.reason || '见证据'}` : `skipped：${e.reason || '—'}`;
        if (e.attempt_exit_code !== null && e.attempt_exit_code !== undefined) detail += `；探测命令退出码 ${e.attempt_exit_code}`;
        L.push(`| ${mdCell(e.key)} | ${e.status} | ${e.exit_code === null ? 'null' : e.exit_code} | ${mdCell(e.data_source)} | ${mdCell(detail)} |`);
      }
      L.push('');
    } else {
      L.push('> **未列出 Doris evidence 条目**：本轮 manifest 中没有 key/kind 含 "doris" 的证据，Doris 真实验证状态为“未验证/未提供证据”（不得视为通过）。');
      L.push('');
    }
    L.push(sectionText(sections, 'doris', '（spec.report_sections.doris 未提供叙述。）'));
    L.push('');
  }

  // 8. 性能前后对比
  L.push('## 8. 前后性能对比（自动渲染 comparison JSON）');
  L.push('');
  L.push(sectionText(sections, 'perf', '（spec.report_sections.perf 未提供叙述；以下为自动对比表。）'));
  L.push('');
  const perf = findPerfComparison(ROOT, manifest, spec);
  L.push(renderPerfComparison(perf));
  L.push('');

  // 9. 测试明细/测试文件
  L.push('## 9. 前端/后端测试明细');
  L.push('');
  L.push(sectionText(sections, 'test_details', '（spec.report_sections.test_details 未提供叙述；以下为自动证据明细与测试文件 SHA256。）'));
  L.push('');
  L.push('### 9.1 各 evidence 明细摘要（自动）');
  L.push('');
  L.push('| key | total | passed | failed | warnings | failures | 其它派生字段 | declared_only |');
  L.push('|---|---:|---:|---:|---:|---:|---|---|');
  for (const e of ev) {
    const sm = e.summary && typeof e.summary === 'object' ? e.summary : null;
    if (!sm) {
      L.push(`| ${mdCell(e.key)} | — | — | — | — | — | ${e.status} | — |`);
      continue;
    }
    const extras = Object.entries(sm).filter(([k]) => !['total', 'passed', 'failed', 'warnings', 'failures', 'total_scenarios', 'total_results', 'route_checks', 'metrics_verified', 'summary_verified'].includes(k) && typeof sm[k] !== 'object').map(([k, v]) => `${k}=${v}`).join('; ');
    const decl = (e.declared_only || []).map((d) => d.field).join(', ') || '—';
    L.push(`| ${mdCell(e.key)} | ${fmtNum(sm.total)} | ${fmtNum(sm.passed)} | ${fmtNum(sm.failed)} | ${fmtNum(sm.warnings)} | ${fmtNum(sm.failures)} | ${mdCell(extras || '—', 160)} | ${mdCell(decl)} |`);
  }
  L.push('');
  L.push('> `declared_only` 字段无法由 checker 从逐条明细独立重算，已在 manifest 中显式标注（例如 audit 的运行时断言计数 total/passed）；其余字段均由 checker 重算。');
  L.push('');
  L.push('### 9.2 测试文件 SHA256（自动；checker 会重算核对）');
  L.push('');
  if (Array.isArray(manifest.test_files) && manifest.test_files.length) {
    L.push('| 测试文件 | total_lines | bytes | sha256 |');
    L.push('|---|---:|---:|---|');
    for (const tf of manifest.test_files) L.push(`| \`${tf.file}\` | ${tf.exists === false ? '—' : tf.total_lines} | ${tf.exists === false ? '—' : tf.bytes} | \`${tf.sha256 ?? '—'}\` |`);
    L.push('');
  } else L.push('> **manifest.test_files 为空**：本轮未绑定测试文件 SHA256（严格 checker 会失败）。\n');

  // 10. Mock/real
  L.push('## 10. Mock/real 数据来源声明（自动）');
  L.push('');
  L.push('| key | data_source | classification | 记录到的 mock 信号 | 说明 |');
  L.push('|---|---|---|---|---|');
  for (const e of ev) {
    const cls = manifest.verification?.classifications?.[e.key];
    const sig = e.mock_signals && e.mock_signals.has_mock ? `${e.mock_signals.mocked_count} 类（mocked_responses=${e.mock_signals.mocked_responses}；data_source.kind=${(e.mock_signals.data_source_kinds || []).join('/') || '—'}）` : '未发现';
    L.push(`| ${mdCell(e.key)} | ${e.data_source || '—'} | ${mdCell(cls ? `${cls.class}${cls.mocked === true ? ' / mocked=true' : cls.mocked === false ? ' / mocked=false' : ''}` : '—')} | ${mdCell(sig)} | ${mdCell(e.data_source_note || cls?.note || '—')} |`);
  }
  L.push('');
  if (manifest.verification?.not_verified?.length) {
    L.push('**未验证的真实环境（不得视为通过）：**');
    for (const x of manifest.verification.not_verified) L.push(`- ${x}`);
    L.push('');
  }
  L.push(`real_environment_verified = **${manifest.verification?.real_environment_verified === true}**（true 需 external_evidence 文件，checker 会核对）。`);
  L.push('');

  // 11. 风险
  L.push('## 11. 已知风险');
  L.push('');
  {
    const autoRisks = [];
    for (const w of manifest.verification?.not_verified || []) autoRisks.push(`未验证：${w}`);
    for (const e of blocked) autoRisks.push(`blocked：${e.key} — ${e.reason || '无原因'}（后续：${e.next_action || '—'}）`);
    for (const e of failed) autoRisks.push(`failed：${e.key} — ${e.error || e.reason || '见证据'}`);
    for (const k of Object.keys(statusCounts)) if (statusCounts[k]) autoRisks.push(`evidence 状态统计：${k}=${statusCounts[k]}`);
    if (totalWarnings > 0) autoRisks.push(`warning 对象合计 ${totalWarnings}（warning 不同于 failure，但已保留在 evidence 明细中，不得隐藏；例如 audit 微标签/性能 INP 诊断等）`);
    {
      const declared = ev.flatMap((e) => (e.declared_only || []).map((d) => `${e.key}.${d.field}`));
      if (declared.length) autoRisks.push(`declared_only（无法独立重算，仅声明值）：${declared.join('、')}`);
    }
    if (manifest.ci) autoRisks.push(`CI：status=${manifest.ci.status}，workflow_in_main=${manifest.ci.workflow_in_main}，actions_run=${manifest.ci.actions_run}`);
    L.push(sectionText(sections, 'risks', '（spec.report_sections.risks 未提供叙述。）'));
    L.push('');
    if (autoRisks.length) {
      L.push('自动风险提示：');
      for (const r of autoRisks) L.push(`- ${r}`);
      L.push('');
    }
  }

  // 12. 下一轮
  L.push('## 12. 下一轮建议');
  L.push('');
  L.push(sectionText(sections, 'next_round', '（spec.report_sections.next_round 未提供叙述。）'));
  L.push('');

  // 附录：源码行数、截图、环境、CI、claims
  L.push('## 附录 A：源码/脚本/报告行数与字节（自动，total_lines 口径）');
  L.push('');
  L.push('| 文件 | total_lines | non_empty_lines（参考） | bytes | sha256 |');
  L.push('|---|---:|---:|---:|---|');
  for (const lc of manifest.source_line_counts || []) {
    if (lc.file === outRel) continue;
    if (lc.exists === false) L.push(`| \`${lc.file}\` | —（缺失） | — | — | — |`);
    else L.push(`| \`${lc.file}\` | ${lc.total_lines} | ${lc.non_empty_lines} | ${lc.bytes} | \`${lc.sha256}\` |`);
  }
  L.push(`| \`${outRel}\`（本报告自身） | 见 manifest.source_line_counts | — | — | 由 checker 校验 live 值（不进入报告正文表，避免自指） |`);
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
  const ci = manifest.ci || {};
  L.push(`- CI：status=\`${ci.status ?? '—'}\`，workflow_in_main=\`${ci.workflow_in_main}\`，actions_run=\`${ci.actions_run}\`，actions_url=\`${ci.actions_url ?? '—'}\`；pending 文件：\`${ci.workflow_file_pending ?? '—'}\`（exists=${ci.workflow_file_pending_exists}）；**pending 文件存在 ≠ 已进 main / 已运行**。`);
  if (ci.note) L.push(`- CI note：${ci.note}`);
  L.push(`- evidence_all_exit_zero：由 strict checker 按真实 exit_code 计算（manifest 不自证；blocked/skipped 不参与）。`);
  L.push('');
  if (manifest.build_warnings && manifest.build_warnings.length) {
    L.push('## 附录 D：manifest build_warnings（自动）');
    L.push('');
    for (const w of manifest.build_warnings) L.push(`- ${w}`);
    L.push('');
  }
  L.push('## 附录 E：交付与复核命令');
  L.push('');
  L.push('```powershell');
  L.push('node scripts/build_frontend_evidence_manifest.mjs --spec=<spec> --out=docs/audit/frontend-remediation-round4-final.json --evidence-head=<evidence-commit>');
  L.push('node scripts/build_round4_report.mjs --manifest=docs/audit/frontend-remediation-round4-final.json --spec=<spec>');
  L.push('# 重新运行 build_frontend_evidence_manifest.mjs（纳入 report hash + report_claims）');
  L.push('node scripts/frontend_evidence_consistency.mjs --manifest=docs/audit/frontend-remediation-round4-final.json --json=docs/audit/frontend-evidence-consistency-round4-final.json');
  L.push('```');
  L.push('');
  L.push('> 本报告没有手工统计数字；所有数值可由 `scripts/frontend_evidence_consistency.mjs` 对照 manifest/evidence/runlog/源码重算。');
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
    // 报告文件自身不进 report_claims：避免“报告行数包含 claim 自身”造成的自指抖动；
    // manifest.source_line_counts 仍记录报告 live 行数/字节/hash 并由 checker 校验。
    if (lc.file === outRel) return;
    const text = `\`${lc.file}\` | ${lc.total_lines}`;
    if (!reportText.includes(text)) {
      console.error(`[build-round4-report] WARNING: 自动 claim 文本未在报告中出现（不应发生）: ${text}`);
      return;
    }
    claimSeq += 1;
    claims.push({ id: `line-${String(claimSeq).padStart(2, '0')}`, file: lc.file, text, value: lc.total_lines, report: outRel, note: 'auto: total_lines（含空行；报告行数与 manifest.sha256 绑定）' });
  });
  const sidecar = {
    claims_schema: 'data2x.round4-report-claims/v1',
    report: { path: outRel, sha256: reportSha, bytes: Buffer.byteLength(reportText, 'utf8') },
    code_head: manifest.code_head,
    evidence_head: manifest.evidence_head,
    claims,
    note: '自动生成：由 build_round4_report.mjs 从 manifest.source_line_counts 与同一份报告文本产出；重新生成报告后需重新运行 manifest builder。',
  };
  const claimsAbs = path.join(ROOT, claimsRel);
  mkdirSync(path.dirname(claimsAbs), { recursive: true });
  writeFileSync(claimsAbs, JSON.stringify(sidecar, null, 2) + '\n', 'utf8');

  console.log(`[build-round4-report] wrote ${outRel} (${Buffer.byteLength(reportText, 'utf8')} bytes, sha256=${reportSha})`);
  console.log(`[build-round4-report] wrote ${claimsRel} (${claims.length} auto line-count claims)`);
  console.log(`  evidence=${ev.length} status=${JSON.stringify(statusCounts)} totalTests=${totalTests} warnings=${totalWarnings} screenshots=${screenshotCount} perfComparison=${perf ? perf.rel : 'none'}`);
  console.log('  next: rerun build_frontend_evidence_manifest.mjs --evidence-head=<sha> to embed report hash/claims, then strict checker. Do NOT hand-edit the generated report.');
}

main();
