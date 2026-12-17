#!/usr/bin/env node
/**
 * EVID-01 / round3：前端证据一致性检查器。
 *
 * 用法（任意 cwd；路径相对仓库根）：
 *   node scripts/frontend_evidence_consistency.mjs \
 *     [--manifest=docs/audit/frontend-remediation-round3-final.json] \
 *     [--json=docs/audit/frontend-evidence-consistency-round3-final.json] \
 *     [--report=<md override>] [--no-live-source] [--verbose] [--fail-on-warn]
 *
 * 输出 JSON：{ok, checks[], failures[], warnings[], summary, manifest{...}, source_meta{...}}；
 * exit 0 = 无 failure（warning 不阻塞，除非 --fail-on-warn）；exit 1 = 有 failure 或 manifest 不可读。
 *
 * 校验范围：
 *   A. manifest 结构 / schema / code_head / evidence_head（pending 明确记录；不冒充已提交）
 *   B. evidence 文件存在性、bytes、sha256；每份 evidence 的 summary/顶层聚合 vs 明细数组（独立重算）
 *   C. 每份 evidence 的 git_head / source_fingerprint / worktree_clean / source_stable /
 *      git_diff_binary_sha256 / untracked_manifest_sha256，及与 manifest 的一致性
 *   D. manifest 源码 state 自洽（clean ⇒ diff/untracked 为空；fingerprint 公式；live git 重算）
 *   E. screenshots 目录实际遍历（count/images/bytes/tree_sha256/逐文件 hash）
 *   F. report / extra artifacts 的 sha256+bytes；report_claims 的 value==total_lines 且 text 存在
 *   G. source_line_counts 与实时文件（或 code_head blob）的总行数/非空行/hash 一致
 *   H. ci 语义（不得从文件存在推断已运行；verified 必须有 workflow_in_main + Actions URL + workflow 文件）
 *   I. verification 语义（真实声明 vs evidence 中 mock 信号；real_environment_verified 需 external_evidence）
 *   J. open_items 提示性完整性（CI 阻塞/未验证环境是否有记录）
 *
 * 兼容 legacy round2 manifest（evidence 为对象映射、扁平计数、report.file、无 source_line_counts/report_claims）。
 * live source 校验默认开启：manifest 的 code_head 与当前 HEAD 相同时会重算源码 fingerprint；
 * 若已在证据 commit 之后 / 当前 HEAD 前进，则降级为 warning（无法从当前 checkout 直接重算旧 commit 的工作区）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVIDENCE_OUTPUT_EXCLUDES,
  EMPTY_SHA256,
  collectMockSignals,
  collectSourceState,
  countTextLines,
  deepEqual,
  deriveEvidenceSummary,
  fmtVal,
  gitBlobText,
  gitCommitExists,
  gitIsAncestor,
  gitShowSha256,
  gitTreePaths,
  gitWorkflowFilesAt,
  hashFile,
  listFilesSorted,
  repoRel,
  sha256Buffer,
  sha256Text,
  stableStringify,
} from './lib/evidence-common.mjs';
import { isRound4Manifest } from './round4_lib.mjs';
import { runRound4Check } from './round4_check_impl.mjs';
import { isRound5Manifest } from './round5_lib.mjs';
import { runRound5Check } from './round5_check_impl.mjs';
import { isRound6Manifest } from './round6_lib.mjs';
import { runRound6Check } from './round6_check_impl.mjs';
import { isRound7Manifest } from './round7_lib.mjs';
import { runRound7Check } from './round7_check_impl.mjs';

// 默认仓库根 = 本脚本所在仓库；DATA2X_EVIDENCE_ROOT 可指向另一 checkout/worktree（历史复核/隔离运行）。
const ROOT = process.env.DATA2X_EVIDENCE_ROOT
  ? path.resolve(process.env.DATA2X_EVIDENCE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MANIFEST = 'docs/audit/frontend-remediation-round3-final.json';
const DEFAULT_OUT = 'docs/audit/frontend-evidence-consistency-round3-final.json';
const LEGACY_KIND_BY_KEY = {
  audit: 'audit',
  audit_selftest: 'audit_selftest',
  behavior: 'behavior',
  job_safety: 'job_safety',
  draft_recovery: 'draft_recovery',
  draft_concurrency: 'draft_concurrency',
  performance: 'performance',
  perf_baseline: 'perf_baseline',
  perf_after: 'perf_after',
  perf_trace: 'perf_trace',
  visual_metrics: 'visual_metrics',
  visual_metrics_selftest: 'visual_metrics_selftest',
  review_checks: 'review',
  review: 'review',
  capture: 'capture',
  pagination: 'pagination',
};

function parseArgs(argv) {
  const a = { _: [] };
  for (const tok of argv) {
    if (tok === '--help' || tok === '-h') a.help = true;
    else if (tok === '--verbose' || tok === '-v') a.verbose = true;
    else if (tok === '--no-live-source') a.noLiveSource = true;
    else if (tok === '--no-json') a.noJson = true;
    else if (tok === '--fail-on-warn') a.failOnWarn = true;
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
      '用法: node scripts/frontend_evidence_consistency.mjs [--manifest=<json>] [--json=<json|->] [--report=<md>]',
      '       [--no-live-source] [--verbose] [--fail-on-warn] [--no-json]',
      '',
      `默认 manifest: ${DEFAULT_MANIFEST}`,
      `默认输出: ${DEFAULT_OUT}`,
      '--json=- : 完整 JSON 打到 stdout（不写文件）；--no-json: 不写输出文件。',
      '--report=<md>: 覆盖 report_claims 的文本检索目标（并校验该文件存在）。',
      '--no-live-source: 跳过 live git source state 重算（只核对 manifest/evidence 自洽）。',
      '',
      'exit: 0=无 failure（可含 warning/pending）；1=有 failure 或 manifest 不可读。',
    ].join('\n'),
  );
}

function inferKindFromSchema(json, fallback = 'unknown') {
  const s = String(json?.audit_schema || json?.schema || '');
  if (s.startsWith('data2x.frontend-audit-selftest/')) return 'audit_selftest';
  if (s.startsWith('data2x.frontend-audit/')) return 'audit';
  if (s.startsWith('data2x.frontend-behavior/')) return 'behavior';
  if (s.startsWith('data2x.frontend-job-safety/')) return 'job_safety';
  if (s.startsWith('data2x.frontend-draft-recovery/')) return 'draft_recovery';
  if (s.startsWith('data2x.frontend-draft-concurrency/')) return 'draft_concurrency';
  if (s.startsWith('data2x.frontend-performance/')) return 'performance';
  if (s.startsWith('data2x.frontend-perf-trace')) return 'perf_trace';
  if (s.startsWith('data2x.frontend-visual-metrics-selftest/')) return 'visual_metrics_selftest';
  if (s.startsWith('data2x.frontend-visual-metrics/')) return 'visual_metrics';
  if (s.startsWith('data2x.frontend-review/')) return 'review';
  if (s.startsWith('data2x.frontend-capture/')) return 'capture';
  if (s.startsWith('data2x.frontend-pagination')) return 'pagination';
  if (s.startsWith('data2x.frontend-jobs-cursor-round4')) return 'jobs_cursor';
  if (s.startsWith('data2x.frontend-jobs-perf-round4')) return 'jobs_perf';
  if (s.startsWith('data2x.frontend-jobform-perf-round4')) return 'jobform_perf';
  if (s.startsWith('data2x.frontend-runs-virtual-round4')) return 'runs_virtual';
  if (s.startsWith('data2x.doris-round4-evidence')) return 'doris';
  return fallback;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    help();
    return;
  }
  // Round4 strict manifest（manifest_schema v2 / strict=true）：委托给严格实现；
  // round2/round3 legacy 路径保持不变。
  {
    const explicit = typeof args.manifest === 'string' ? args.manifest : null;
const round4Default = 'docs/audit/frontend-remediation-round4-final.json';
const round5Default = 'docs/audit/frontend-remediation-round5-final.json';
const round6Default = 'docs/audit/frontend-remediation-round6-final.json';
const round7Default = 'docs/audit/frontend-remediation-round7-final.json';
const candidates = explicit ? [explicit] : [round7Default, round6Default, round5Default, round4Default];
    let probe = null;
    for (const c of candidates) {
      const candidate = path.resolve(ROOT, c);
      if (!existsSync(candidate)) continue;
      try { probe = JSON.parse(readFileSync(candidate, 'utf8')); } catch { probe = null; }
      if (probe) break;
    }
    if (probe && isRound7Manifest(probe)) {
      process.exitCode = runRound7Check({ ROOT, args });
      return;
    }
    if (probe && isRound6Manifest(probe)) {
      process.exitCode = runRound6Check({ ROOT, args });
      return;
    }
    if (probe && isRound5Manifest(probe)) {
      process.exitCode = runRound5Check({ ROOT, args });
      return;
    }
    if (probe && isRound4Manifest(probe)) {
      process.exitCode = runRound4Check({ ROOT, args });
      return;
    }
  if (!probe && explicit && /round7/i.test(explicit)) {
    process.exitCode = runRound7Check({ ROOT, args });
    return;
  }
  if (!probe && explicit && /round6/i.test(explicit)) {
    process.exitCode = runRound6Check({ ROOT, args });
    return;
  }
  if (!probe && explicit && /round5/i.test(explicit)) {
      process.exitCode = runRound5Check({ ROOT, args });
      return;
    }
    if (!probe && explicit && /round4/i.test(explicit)) {
      process.exitCode = runRound4Check({ ROOT, args });
      return;
    }
  }
  const manifestAbs = path.resolve(ROOT, typeof args.manifest === 'string' ? args.manifest : DEFAULT_MANIFEST);
  const manifestRel = repoRel(manifestAbs, ROOT) || manifestAbs;
  const jsonArg = args.noJson ? null : args.json === undefined ? DEFAULT_OUT : args.json;
  const jsonAbs = jsonArg === null || jsonArg === '-' || jsonArg === '' ? null : path.resolve(ROOT, jsonArg);
  const jsonRel = jsonAbs ? repoRel(jsonAbs, ROOT) || jsonAbs : null;
  const reportOverrideAbs = typeof args.report === 'string' && args.report ? path.resolve(ROOT, args.report) : null;
  const reportOverrideRel = reportOverrideAbs ? repoRel(reportOverrideAbs, ROOT) || reportOverrideAbs : null;
  const startedAt = new Date().toISOString();

  const checks = [];
  const add = (status, group, id, message, detail) => {
    const c = { id: `${group}:${id}`, group, status, message };
    if (detail !== undefined && detail !== null) c.detail = detail;
    checks.push(c);
    return c;
  };

  // ---------- 读取 manifest ----------
  let manifestBytes = null;
  let raw = null;
  let manifestSha = null;
  if (!existsSync(manifestAbs)) {
    add('fail', 'manifest', 'missing', `manifest 不存在: ${manifestRel}`);
  } else {
    try {
      manifestBytes = readFileSync(manifestAbs);
      manifestSha = sha256Buffer(manifestBytes);
      raw = JSON.parse(manifestBytes.toString('utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        add('fail', 'manifest', 'not-object', 'manifest 顶层不是 JSON 对象');
        raw = null;
      }
    } catch (e) {
      add('fail', 'manifest', 'parse', `manifest 不是合法 JSON: ${manifestRel}: ${String(e && e.message ? e.message : e).slice(0, 300)}`);
      raw = null;
    }
  }

  let liveMeta = null;
  let manifestInfo = { path: manifestRel, sha256: manifestSha, bytes: manifestBytes ? manifestBytes.length : null };

  if (raw) {
    // ---------- 归一化 ----------
    const isLegacy = raw.evidence && !Array.isArray(raw.evidence) && typeof raw.evidence === 'object';
    add('info', 'manifest', 'loaded', `manifest=${manifestRel} sha256=${manifestSha}${isLegacy ? '（legacy round2 布局）' : ''}`);
    const schema = raw.manifest_schema || raw.audit_schema || null;
    if (isLegacy) add('warn', 'manifest', 'legacy-layout', 'legacy 布局：无 manifest_schema/source_line_counts/report_claims；行数声明与报告文本不能自动核对（可先用 builder 重建 round2 manifest 再检查）');
    else if (typeof schema === 'string' && schema.startsWith('data2x.frontend-evidence-manifest/')) add('pass', 'manifest', 'schema', `manifest_schema=${schema}`);
    else add('fail', 'manifest', 'schema', `manifest_schema 缺失或未知: ${fmtVal(schema)}`);

    const codeHead = raw.code_head ?? null;
    if (typeof codeHead === 'string' && /^[0-9a-f]{40}$/.test(codeHead)) add('pass', 'manifest', 'code-head', `code_head=${codeHead}`);
    else add('fail', 'manifest', 'code-head', `code_head 不是 40 位小写 SHA: ${fmtVal(codeHead)}`);
    const branch = raw.branch ?? raw.git_branch ?? null;
    if (branch) add('pass', 'manifest', 'branch', `branch=${branch}`);
    else add('warn', 'manifest', 'branch', 'manifest 未记录 branch');

    const sourceFp = raw.source_fingerprint_sha256 ?? null;
    if (typeof sourceFp === 'string' && /^[0-9a-f]{64}$/.test(sourceFp)) add('pass', 'manifest', 'source-fingerprint', `source_fingerprint_sha256=${sourceFp}`);
    else add('fail', 'manifest', 'source-fingerprint', `source_fingerprint_sha256 不是 64 位小写 hex: ${fmtVal(sourceFp)}`);

    const worktreeClean = typeof raw.worktree_clean === 'boolean' ? raw.worktree_clean : typeof raw.evidence_worktree_clean === 'boolean' ? raw.evidence_worktree_clean : null;
    const sourceStable = typeof raw.source_stable === 'boolean' ? raw.source_stable : typeof raw.evidence_source_stable === 'boolean' ? raw.evidence_source_stable : null;
    const sourceObj = raw.source && typeof raw.source === 'object' ? raw.source : null;
    const diffSha = raw.git_diff_binary_sha256 ?? sourceObj?.git_diff_binary_sha256 ?? null;
    const untrackedSha = raw.untracked_manifest_sha256 ?? sourceObj?.untracked_manifest_sha256 ?? null;
    const untrackedFilesList = Array.isArray(raw.untracked_files) ? raw.untracked_files : Array.isArray(sourceObj?.untracked_files) ? sourceObj.untracked_files : null;
    const trackedChangedList = Array.isArray(raw.tracked_changed_files) ? raw.tracked_changed_files : Array.isArray(sourceObj?.tracked_changed_files) ? sourceObj.tracked_changed_files : null;
    const headAtGeneration = raw.head_at_generation ?? sourceObj?.git_head ?? null;

    let evidenceHead = isLegacy ? null : raw.evidence_head ?? null;
    let evidenceHeadStatus = isLegacy ? 'legacy' : raw.evidence_head_status ?? null;
    if (isLegacy) evidenceHead = raw.evidence_git_head ?? raw.evidence_head ?? null;

    manifestInfo = {
      path: manifestRel,
      sha256: manifestSha,
      bytes: manifestBytes.length,
      schema,
      round: raw.round ?? null,
      code_head: codeHead,
      evidence_head: evidenceHead,
      evidence_head_status: evidenceHeadStatus,
      branch,
      worktree_clean: worktreeClean,
      source_stable: sourceStable,
      source_fingerprint_sha256: sourceFp,
    };

    // ---------- 归一化 evidence 列表 ----------
    const rawEntries = isLegacy
      ? Object.entries(raw.evidence)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, v]) => ({ key, ...(v || {}) }))
      : (Array.isArray(raw.evidence) ? raw.evidence.slice() : []).sort((a, b) => String(a.key).localeCompare(String(b.key)));
    if (!rawEntries.length) add('fail', 'manifest', 'evidence-empty', 'manifest.evidence 为空');

    const baselineExceptions = [];
    if (Array.isArray(raw.baseline_exceptions)) baselineExceptions.push(...raw.baseline_exceptions.filter((b) => b && typeof b === 'object'));
    for (const re of rawEntries) if (re.baseline && typeof re.baseline === 'object') baselineExceptions.push(re.baseline);
    const findException = (evGit, evFp) =>
      baselineExceptions.find((b) => {
        if (!b || typeof b.reason !== 'string' || !b.reason.trim()) return false;
        const gt = b.git_head && evGit === b.git_head;
        const fp = b.source_fingerprint_sha256 && evFp === b.source_fingerprint_sha256;
        return gt || fp;
      });

    // ---------- 逐份 evidence ----------
    const evidenceFacts = [];
    const mockSignalsMap = new Map();
    let allExitZero = true;
    for (const re of rawEntries) {
      const key = String(re.key);
      const fileRel = repoRel(re.file || '', ROOT);
      if (!fileRel) {
        add('fail', 'evidence', `${key}:file`, `evidence file 缺失或不在仓库内: ${fmtVal(re.file)}`);
        continue;
      }
      const abs = path.join(ROOT, fileRel);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        add('fail', 'evidence', `${key}:exists`, `evidence 文件不存在: ${fileRel}`);
        allExitZero = false;
        continue;
      }
      const buf = readFileSync(abs);
      const actualSha = sha256Buffer(buf);
      const actualBytes = buf.length;
      if (actualBytes === re.bytes) add('pass', 'evidence', `${key}:bytes`, `${fileRel} bytes=${actualBytes}`);
      else add('fail', 'evidence', `${key}:bytes`, `${fileRel} bytes 不一致: manifest=${fmtVal(re.bytes)} 实际=${actualBytes}`);
      if (actualSha === re.sha256) add('pass', 'evidence', `${key}:sha256`, `${fileRel} sha256=${actualSha}`);
      else add('fail', 'evidence', `${key}:sha256`, `${fileRel} sha256 不一致: manifest=${fmtVal(re.sha256)} 实际=${actualSha}`);

      let json = null;
      if (/\.json$/i.test(fileRel)) {
        try {
          json = JSON.parse(buf.toString('utf8'));
        } catch (e) {
          add('fail', 'evidence', `${key}:json`, `${fileRel} 不是合法 JSON: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
          continue;
        }
      }
      if (!json || typeof json !== 'object') {
        add('warn', 'evidence', `${key}:non-json`, `${fileRel} 非 JSON 证据：仅核对文件哈希，无法派生 summary`);
        continue;
      }

      const kind = re.kind || LEGACY_KIND_BY_KEY[key] || inferKindFromSchema(json, 'unknown');
      const derived = deriveEvidenceSummary(json, kind);
      const failIssues = derived.issues.filter((i) => i.severity === 'fail');
      const warnIssues = derived.issues.filter((i) => i.severity === 'warn');
      for (const it of derived.issues) add(it.severity === 'fail' ? 'fail' : 'warn', 'summary', `${key}:${it.code}`, it.message);
      if (!failIssues.length && derived.supported !== 'none') add('pass', 'summary', `${key}:derived`, `evidence ${key} summary 与明细重算一致（derived: ${Object.keys(derived.summary).join(', ') || '无'}）`);
      if (derived.supported === 'generic') add('warn', 'summary', `${key}:generic-kind`, `kind='${kind}' 未在显式适配表中；仅核对通用 total/passed/failed/warnings/failures/exit_code，其余 summary 字段未独立验证`);
      if (derived.supported === 'none') add('warn', 'summary', `${key}:unsupported`, `kind='${kind}' 无可用派生规则`);

      // manifest 中 evidence 的 summary 与重新派生值核对
      if (!isLegacy) {
        const ms = re.summary && typeof re.summary === 'object' ? re.summary : null;
        if (!ms) {
          add('fail', 'manifest-summary', `${key}:missing`, `manifest.evidence[${key}].summary 缺失（应包含 total/passed/failed/warnings/... 派生值）`);
        } else {
          let compared = 0;
          for (const [sk, sv] of Object.entries(derived.summary)) {
            if (sk === 'metrics_verified' || sk === 'summary_verified') continue;
            if (!(sk in ms)) {
              if (['total', 'passed', 'failed', 'warnings'].includes(sk)) add('warn', 'manifest-summary', `${key}:missing-${sk}`, `manifest.evidence[${key}].summary 缺少派生字段 ${sk}=${fmtVal(sv)}`);
              continue;
            }
            compared += 1;
            if (!deepEqual(ms[sk], sv)) add('fail', 'manifest-summary', `${key}:${sk}`, `manifest.evidence[${key}].summary.${sk}=${fmtVal(ms[sk])} ≠ 明细重算值 ${fmtVal(sv)}`);
          }
          for (const sk of Object.keys(ms)) {
            if (!(sk in derived.summary)) add('warn', 'manifest-summary', `${key}:extra-${sk}`, `manifest.evidence[${key}].summary.${sk}=${fmtVal(ms[sk])} 未被明细重算覆盖（不支持/需人工核对）`);
          }
          if (!failIssues.length) add('pass', 'manifest-summary', `${key}:match`, `manifest.evidence[${key}].summary 与重新派生值一致（比较 ${compared} 字段）`);
        }
      } else {
        // legacy 扁平计数
        const flatKeys = ['total', 'passed', 'failed', 'warnings', 'warnings_count', 'failures', 'failures_count', 'scenario_total', 'scenario_passed', 'scenario_failed'];
        let any = false;
        for (const fk of flatKeys) {
          if (re[fk] === undefined) continue;
          any = true;
          if (!(fk in derived.summary)) add('warn', 'manifest-summary', `${key}:${fk}:unsupported`, `legacy manifest 声明 ${fk}=${fmtVal(re[fk])}，但该 kind 的派生未覆盖 ${fk}`);
          else if (!deepEqual(re[fk], derived.summary[fk])) add('fail', 'manifest-summary', `${key}:${fk}`, `legacy manifest ${key}.${fk}=${fmtVal(re[fk])} ≠ 明细重算值 ${fmtVal(derived.summary[fk])}`);
        }
        if (any && !failIssues.length) add('pass', 'manifest-summary', `${key}:match`, `legacy manifest 扁平计数与明细重算一致（${flatKeys.filter((k) => re[k] !== undefined).join(', ')}）`);
      }

      // exit_code
      const evExit = json.exit_code ?? null;
      const manExit = re.exit_code ?? null;
      if (manExit === null) add('warn', 'exit-code', `${key}:missing`, `manifest 未记录 evidence ${key} 的 exit_code`);
      else if (evExit === null) add('warn', 'exit-code', `${key}:evidence-missing`, `manifest exit_code=${fmtVal(manExit)}，但 evidence JSON 未记录 exit_code`);
      else if (manExit !== evExit) add('fail', 'exit-code', `${key}:mismatch`, `manifest evidence[${key}].exit_code=${fmtVal(manExit)} ≠ evidence.exit_code=${fmtVal(evExit)}`);
      else add('pass', 'exit-code', `${key}:value`, `${key} exit_code=${evExit}（manifest 与 evidence 一致）`);
      if (evExit !== 0) allExitZero = false;

      // binding：manifest 条目 vs evidence 顶层
      const evBinding = {
        git_head: json.git_head ?? null,
        git_branch: json.git_branch ?? null,
        worktree_clean: typeof json.worktree_clean === 'boolean' ? json.worktree_clean : null,
        source_stable: typeof json.source_stable === 'boolean' ? json.source_stable : null,
        source_fingerprint_sha256: json.source_fingerprint_sha256 ?? null,
        git_diff_binary_sha256: json.git_diff_binary_sha256 ?? null,
        untracked_manifest_sha256: json.untracked_manifest_sha256 ?? null,
      };
      const manBinding = isLegacy
        ? { git_head: re.git_head, worktree_clean: re.worktree_clean, source_stable: re.source_stable, source_fingerprint_sha256: re.source_fingerprint_sha256 }
        : re.binding && typeof re.binding === 'object'
          ? re.binding
          : null;
      if (!manBinding) add('warn', 'binding', `${key}:manifest-missing`, `manifest.evidence[${key}].binding 缺失`);
      else {
        for (const [bk, bv] of Object.entries(manBinding)) {
          if (bv === undefined || bv === null) continue;
          if (evBinding[bk] === undefined || evBinding[bk] === null) {
            add('warn', 'binding', `${key}:${bk}:evidence-missing`, `manifest binding.${bk}=${fmtVal(bv)}，但 evidence 未记录 ${bk}`);
          } else if (!deepEqual(bv, evBinding[bk])) {
            add('fail', 'binding', `${key}:${bk}:mismatch`, `manifest binding.${bk}=${fmtVal(bv)} ≠ evidence.${bk}=${fmtVal(evBinding[bk])}`);
          }
        }
      }

      const exception = findException(evBinding.git_head, evBinding.source_fingerprint_sha256);
      // git_head vs code_head
      if (!evBinding.git_head) add('warn', 'binding', `${key}:git-head-missing`, `evidence ${key} 未记录 git_head：commit 绑定无法验证`);
      else if (evBinding.git_head === codeHead) add('pass', 'binding', `${key}:git-head`, `evidence git_head == code_head (${codeHead})`);
      else if (exception) add('warn', 'binding', `${key}:git-head-baseline`, `evidence git_head=${evBinding.git_head} ≠ code_head=${codeHead}；按显式 baseline 例外放行（${exception.reason}）`);
      else add('fail', 'binding', `${key}:git-head`, `evidence git_head=${evBinding.git_head} ≠ manifest code_head=${codeHead}（且无 baseline 例外声明）`);

      // source_fingerprint
      if (!evBinding.source_fingerprint_sha256) add('warn', 'binding', `${key}:fingerprint-missing`, `evidence ${key} 未记录 source_fingerprint_sha256`);
      else if (evBinding.source_fingerprint_sha256 === sourceFp) add('pass', 'binding', `${key}:fingerprint`, `evidence source_fingerprint == manifest (${sourceFp})`);
      else if (exception) add('warn', 'binding', `${key}:fingerprint-baseline`, `evidence source_fingerprint=${evBinding.source_fingerprint_sha256} ≠ manifest=${sourceFp}；按显式 baseline 例外放行（${exception.reason}）`);
      else add('fail', 'binding', `${key}:fingerprint`, `evidence source_fingerprint_sha256=${evBinding.source_fingerprint_sha256} ≠ manifest=${sourceFp}`);
      if (evBinding.git_head && evBinding.git_diff_binary_sha256 && evBinding.untracked_manifest_sha256 && evBinding.source_fingerprint_sha256) {
        const recomputed = sha256Text([evBinding.git_head, evBinding.git_diff_binary_sha256, evBinding.untracked_manifest_sha256].join('\n'));
        if (recomputed === evBinding.source_fingerprint_sha256) add('pass', 'binding', `${key}:fingerprint-formula`, `${key} source_fingerprint 可由 git_head+diff+untracked 重算`);
        else add('fail', 'binding', `${key}:fingerprint-formula`, `${key} source_fingerprint 与 sha256(git_head+diff+untracked) 不一致: 重算=${recomputed} 声明=${evBinding.source_fingerprint_sha256}`);
      }

      // worktree_clean / source_stable
      if (evBinding.worktree_clean === null) add('warn', 'binding', `${key}:worktree-missing`, `evidence ${key} 未记录 worktree_clean`);
      else if (evBinding.worktree_clean === false) {
        if (exception) add('warn', 'binding', `${key}:worktree`, `evidence ${key} worktree_clean=false；按 baseline 例外放行（${exception.reason}）`);
        else add('fail', 'binding', `${key}:worktree`, `evidence ${key} worktree_clean=false：证据不是来自干净工作区`);
      } else if (evBinding.worktree_clean === true) {
        if (evBinding.git_diff_binary_sha256 !== EMPTY_SHA256) add('fail', 'binding', `${key}:clean-diff`, `evidence ${key} worktree_clean=true 但 git_diff_binary_sha256=${fmtVal(evBinding.git_diff_binary_sha256)} ≠ 空 diff sha (${EMPTY_SHA256})`);
        if (evBinding.untracked_manifest_sha256 !== EMPTY_SHA256) add('fail', 'binding', `${key}:clean-untracked`, `evidence ${key} worktree_clean=true 但 untracked_manifest_sha256=${fmtVal(evBinding.untracked_manifest_sha256)} ≠ 空 untracked sha (${EMPTY_SHA256})`);
        if (Array.isArray(json.untracked_files)) {
          if (json.untracked_files.length > 0) add('fail', 'binding', `${key}:clean-untracked-files`, `evidence ${key} worktree_clean=true 但 untracked_files 有 ${json.untracked_files.length} 项`);
        } else add('warn', 'binding', `${key}:untracked-files-missing`, `evidence ${key} 无 untracked_files 数组，clean 声明只能核对 manifest sha`);
        if (Array.isArray(json.tracked_changed_files)) {
          if (json.tracked_changed_files.length > 0) add('fail', 'binding', `${key}:clean-tracked`, `evidence ${key} worktree_clean=true 但 tracked_changed_files 有 ${json.tracked_changed_files.length} 项`);
        } else add('warn', 'binding', `${key}:tracked-files-missing`, `evidence ${key} 无 tracked_changed_files 数组`);
        if (!['fail'].includes(checks[checks.length - 1]?.status) && evBinding.git_diff_binary_sha256 === EMPTY_SHA256 && evBinding.untracked_manifest_sha256 === EMPTY_SHA256) {
          add('pass', 'binding', `${key}:clean`, `evidence ${key} worktree_clean=true：diff/untracked manifest 为空`);
        }
      }
      if (evBinding.source_stable === null) add('warn', 'binding', `${key}:stable-missing`, `evidence ${key} 未记录 source_stable`);
      else if (evBinding.source_stable === false) add('fail', 'binding', `${key}:stable`, `evidence ${key} source_stable=false：执行期间源码发生变化`);
      else add('pass', 'binding', `${key}:stable`, `evidence ${key} source_stable=true`);
      if (evBinding.git_branch && branch && evBinding.git_branch !== branch) add('warn', 'binding', `${key}:branch`, `evidence git_branch=${evBinding.git_branch} ≠ manifest branch=${branch}`);

      mockSignalsMap.set(key, collectMockSignals(json, kind));
      evidenceFacts.push({ key, kind, file: fileRel, exit_code: evExit });
    }

    // evidence_all_exit_zero
    if (typeof raw.evidence_all_exit_zero === 'boolean') {
      if (raw.evidence_all_exit_zero === allExitZero) add('pass', 'exit-code', 'all-exit-zero', `evidence_all_exit_zero=${raw.evidence_all_exit_zero} 与实际一致`);
      else add('fail', 'exit-code', 'all-exit-zero', `evidence_all_exit_zero=${raw.evidence_all_exit_zero} 但实际全部 exit_code==0 为 ${allExitZero}`);
    }

    // ---------- manifest 源码 state ----------
    if (headAtGeneration && codeHead && headAtGeneration !== codeHead) {
      if (worktreeClean === true) add('fail', 'source', 'head-vs-code', `worktree_clean=true 但 head_at_generation=${headAtGeneration} ≠ code_head=${codeHead}；源码 state 并非在 code_head 上采集`);
      else add('warn', 'source', 'head-vs-code', `生成时 HEAD=${headAtGeneration} ≠ code_head=${codeHead}（worktree 非 clean；仅当显式绑定旧 code_head 时接受，需人工确认）`);
    }
    if (sourceObj) {
      for (const [a, b, label] of [
        [raw.git_diff_binary_sha256, sourceObj.git_diff_binary_sha256, 'git_diff_binary_sha256'],
        [raw.untracked_manifest_sha256, sourceObj.untracked_manifest_sha256, 'untracked_manifest_sha256'],
        [raw.worktree_clean, sourceObj.worktree_clean, 'worktree_clean'],
        [raw.head_at_generation, sourceObj.git_head, 'head_at_generation/source.git_head'],
      ]) {
        if (a !== undefined && b !== undefined && !deepEqual(a, b)) add('fail', 'source', `alias:${label}`, `manifest 顶层 ${label}=${fmtVal(a)} ≠ source.${label}=${fmtVal(b)}`);
      }
      for (const [a, b, label] of [
        [raw.tracked_changed_files, sourceObj.tracked_changed_files, 'tracked_changed_files'],
        [raw.untracked_files, sourceObj.untracked_files, 'untracked_files'],
      ]) {
        if (Array.isArray(a) && Array.isArray(b) && !deepEqual(a, b)) add('fail', 'source', `alias:${label}`, `manifest 顶层 ${label} 与 source.${label} 不一致`);
      }
    }
    if (worktreeClean === true) {
      let cleanOk = true;
      if (diffSha !== EMPTY_SHA256) {
        cleanOk = false;
        add('fail', 'source', 'clean-diff', `worktree_clean=true 但 git_diff_binary_sha256=${fmtVal(diffSha)}（应=${EMPTY_SHA256}）`);
      }
      if (untrackedSha !== EMPTY_SHA256) {
        cleanOk = false;
        add('fail', 'source', 'clean-untracked', `worktree_clean=true 但 untracked_manifest_sha256=${fmtVal(untrackedSha)}（应=${EMPTY_SHA256}）`);
      }
      if (untrackedFilesList) {
        if (untrackedFilesList.length > 0) {
          cleanOk = false;
          add('fail', 'source', 'clean-untracked-files', `worktree_clean=true 但 untracked_files 非空（${untrackedFilesList.length} 项）: ${untrackedFilesList.slice(0, 5).map((x) => x.path || x).join(', ')}`);
        }
      } else add('warn', 'source', 'untracked-files-unknown', 'manifest 无 untracked_files 清单，无法确认 untracked 为空（仅核对 sha 为空）');
      if (trackedChangedList) {
        if (trackedChangedList.length > 0) {
          cleanOk = false;
          add('fail', 'source', 'clean-tracked', `worktree_clean=true 但 tracked_changed_files 非空（${trackedChangedList.length} 项）: ${trackedChangedList.slice(0, 5).map((x) => x.path || x).join(', ')}`);
        }
      } else add('warn', 'source', 'tracked-files-unknown', 'manifest 无 tracked_changed_files 清单');
      if (raw.git_diff_bytes !== undefined && raw.git_diff_bytes !== 0) {
        cleanOk = false;
        add('fail', 'source', 'clean-diff-bytes', `worktree_clean=true 但 git_diff_bytes=${fmtVal(raw.git_diff_bytes)} ≠ 0`);
      }
      if (cleanOk) add('pass', 'source', 'clean-claim', 'worktree_clean=true 且 git_diff/untracked manifest/untracked_files/tracked_changed 均为空');
    } else if (worktreeClean === false) {
      add('warn', 'source', 'dirty', `manifest 记录 worktree_clean=false（可接受为中间态；最终 round3 manifest 应在 clean code worktree 上生成，证据输出已排除）`);
      if (untrackedFilesList && untrackedFilesList.length) add('info', 'source', 'dirty-untracked', `untracked: ${untrackedFilesList.slice(0, 8).map((x) => x.path || x).join(', ')}${untrackedFilesList.length > 8 ? ' …' : ''}`);
      if (trackedChangedList && trackedChangedList.length) add('info', 'source', 'dirty-tracked', `tracked changed: ${trackedChangedList.slice(0, 8).map((x) => x.path || x).join(', ')}${trackedChangedList.length > 8 ? ' …' : ''}`);
    } else add('fail', 'source', 'worktree-flag', 'manifest 缺少 worktree_clean 布尔声明');

    if (sourceStable === true) add('pass', 'source', 'stable', 'manifest source_stable=true');
    else if (sourceStable === false) add('fail', 'source', 'stable', 'manifest source_stable=false：输出证据期间源码发生变化，必须重跑');
    else add('warn', 'source', 'stable-missing', 'manifest 缺少 source_stable');

    // untracked manifest sha 自洽（由 untracked_files 清单重算）
    if (untrackedFilesList) {
      const manifestText = untrackedFilesList.map((f) => `${f.sha256 || 'ERROR'}  ${f.path || f}\n`).join('');
      const recomputed = sha256Text(manifestText);
      if (recomputed === untrackedSha) add('pass', 'source', 'untracked-sha', 'untracked_manifest_sha256 可由 untracked_files 清单重算');
      else add('fail', 'source', 'untracked-sha', `untracked_manifest_sha256=${fmtVal(untrackedSha)} 与由 untracked_files 重算值 ${recomputed} 不一致`);
    }

    // source fingerprint 公式
    const fpHead = sourceObj?.git_head ?? headAtGeneration ?? raw.git_head ?? codeHead;
    if (fpHead && diffSha && untrackedSha) {
      const recomputed = sha256Text([fpHead, diffSha, untrackedSha].join('\n'));
      if (recomputed === sourceFp) add('pass', 'source', 'fingerprint-formula', `source_fingerprint_sha256 = sha256(git_head\\n diff\\n untracked) 重算一致`);
      else add('fail', 'source', 'fingerprint-formula', `source_fingerprint_sha256=${fmtVal(sourceFp)} ≠ 重算值 ${recomputed}（git_head=${fpHead}）`);
    }

    // ---------- report / artifacts 哈希 ----------
    const reportPath = raw.report ? raw.report.path ?? raw.report.file ?? null : null;
    const reportPathRel = reportPath ? repoRel(reportPath, ROOT) || reportPath : null;
    const reportCache = new Map();
    const readReportText = (relOrAbs) => {
      if (!relOrAbs) return null;
      const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(ROOT, relOrAbs);
      if (reportCache.has(abs)) return reportCache.get(abs);
      let text = null;
      if (existsSync(abs) && statSync(abs).isFile()) text = readFileSync(abs, 'utf8');
      reportCache.set(abs, text);
      return text;
    };
    let reportTextForClaims = null;
    if (raw.report && typeof raw.report === 'object') {
      const rp = reportPathRel;
      if (!rp) add('fail', 'report', 'path', `manifest.report 路径非法: ${fmtVal(reportPath)}`);
      else if (!existsSync(path.join(ROOT, rp))) add('fail', 'report', 'missing', `报告不存在: ${rp}`);
      else {
        const h = hashFile(path.join(ROOT, rp));
        const shaOk = h.sha256 === raw.report.sha256;
        const bytesOk = h.bytes === raw.report.bytes;
        if (shaOk && bytesOk) add('pass', 'report', 'hash', `${rp} sha256/bytes 与 manifest 一致 (${h.bytes} bytes)`);
        if (!shaOk) add('fail', 'report', 'sha256', `${rp} sha256=${h.sha256} ≠ manifest=${fmtVal(raw.report.sha256)}`);
        if (!bytesOk) add('fail', 'report', 'bytes', `${rp} bytes=${h.bytes} ≠ manifest=${fmtVal(raw.report.bytes)}`);
        reportTextForClaims = readReportText(rp);
      }
    } else if (isLegacy) {
      add('warn', 'report', 'legacy-report-unchecked', 'legacy manifest 无 report 字段（报告哈希未绑定；报告的 sha 可另行核对报告本身）');
    } else {
      add('warn', 'report', 'missing', 'manifest.report=null：报告尚未生成/未绑定；最终交付前应写好报告并重新生成 manifest');
    }
    if (reportOverrideAbs) {
      if (!existsSync(reportOverrideAbs)) add('fail', 'report', 'override-missing', `--report 文件不存在: ${reportOverrideRel}`);
      else {
        add('info', 'report', 'override', `--report 覆盖: ${reportOverrideRel}`);
        if (reportPathRel && reportOverrideRel && reportPathRel !== reportOverrideRel) add('warn', 'report', 'override-differs', `--report=${reportOverrideRel} 与 manifest.report=${reportPathRel} 不同；claims 以 --report 为准`);
      }
    }
    // legacy visual_review / new extra_artifacts
    const artifactRefs = [];
    if (isLegacy) {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && typeof v.file === 'string' && typeof v.sha256 === 'string' && typeof v.bytes === 'number' && !['report'].includes(k)) artifactRefs.push({ key: k, ...v });
      }
    }
    if (Array.isArray(raw.extra_artifacts)) for (const a of raw.extra_artifacts) if (a && typeof a.file === 'string') artifactRefs.push({ key: a.key || a.file, ...a });
    for (const art of artifactRefs) {
      const rel = repoRel(art.file, ROOT);
      if (!rel || !existsSync(path.join(ROOT, rel))) {
        add('fail', 'artifact', `${art.key}:exists`, `artifact 不存在: ${fmtVal(art.file)}`);
        continue;
      }
      const h = hashFile(path.join(ROOT, rel));
      if (h.sha256 === art.sha256 && h.bytes === art.bytes) add('pass', 'artifact', `${art.key}:hash`, `${rel} sha256/bytes 与 manifest 一致`);
      else add('fail', 'artifact', `${art.key}:hash`, `${rel} sha256/bytes 不一致: manifest=${fmtVal(art.sha256)}/${fmtVal(art.bytes)} 实际=${h.sha256}/${h.bytes}`);
    }

    // ---------- 截图目录 ----------
    if (Array.isArray(raw.screenshots)) {
      if (!raw.screenshots.length) add('warn', 'screenshots', 'empty', 'manifest.screenshots 为空（未声明截图目录）');
      for (const sc of raw.screenshots) {
        const dir = String(sc.dir || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        const rels = listFilesSorted(ROOT, dir, sc.recursive !== false);
        if (rels === null) {
          add('fail', 'screenshots', `${sc.key}:dir`, `截图目录不存在: ${dir}`);
          continue;
        }
        const current = rels.map((rel) => {
          const h = hashFile(path.join(ROOT, rel));
          return { path: rel, bytes: h.bytes, sha256: h.sha256 };
        });
        const images = current.filter((f) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.path)).length;
        const bytesTotal = current.reduce((n, f) => n + f.bytes, 0);
        const treeSha = sha256Text(current.map((f) => `${f.sha256}  ${f.path}\n`).join(''));
        let ok = true;
        if (sc.count !== current.length) { ok = false; add('fail', 'screenshots', `${sc.key}:count`, `截图数量不一致: manifest=${fmtVal(sc.count)} 实际=${current.length}（dir=${dir}, recursive=${sc.recursive !== false}）`); }
        if (sc.images !== undefined && sc.images !== images) { ok = false; add('fail', 'screenshots', `${sc.key}:images`, `图片数量不一致: manifest=${fmtVal(sc.images)} 实际=${images}`); }
        if (sc.bytes_total !== undefined && sc.bytes_total !== bytesTotal) { ok = false; add('fail', 'screenshots', `${sc.key}:bytes`, `截图总字节不一致: manifest=${fmtVal(sc.bytes_total)} 实际=${bytesTotal}`); }
        if (sc.tree_sha256 !== undefined && sc.tree_sha256 !== treeSha) { ok = false; add('fail', 'screenshots', `${sc.key}:tree`, `截图目录 tree_sha256 不一致: manifest=${fmtVal(sc.tree_sha256)} 实际=${treeSha}`); }
        if (Array.isArray(sc.files)) {
          if (!deepEqual(sc.files, current)) {
            ok = false;
            const list = Array.isArray(sc.files) ? sc.files : [];
            const missing = list.filter((f) => !current.some((c) => c.path === f.path)).slice(0, 4).map((f) => f.path);
            const extra = current.filter((c) => !list.some((f) => f.path === c.path)).slice(0, 4).map((c) => c.path);
            const changed = list.filter((f) => { const c = current.find((x) => x.path === f.path); return c && (c.sha256 !== f.sha256 || c.bytes !== f.bytes); }).slice(0, 4).map((f) => f.path);
            add('fail', 'screenshots', `${sc.key}:files`, `截图逐文件清单不一致: missing=[${missing.join(', ')}] extra=[${extra.join(', ')}] changed=[${changed.join(', ')}]`);
          }
        } else if (!isLegacy) add('warn', 'screenshots', `${sc.key}:files-missing`, 'manifest 截图条目无逐文件 sha256 清单，仅核对数量');
        if (ok) add('pass', 'screenshots', `${sc.key}:match`, `${dir}：${current.length} 个文件（${images} 图片, ${bytesTotal} bytes）与 manifest 一致，tree_sha256=${treeSha}`);
      }
    } else if (raw.screenshots && typeof raw.screenshots === 'object') {
      // legacy: {key:{dir, files, breakdown}}
      for (const [key, sc] of Object.entries(raw.screenshots)) {
        if (!sc || typeof sc !== 'object' || !sc.dir) continue;
        const dir = String(sc.dir).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        const rec = listFilesSorted(ROOT, dir, true);
        const nonrec = listFilesSorted(ROOT, dir, false);
        if (rec === null) {
          add('fail', 'screenshots', `${key}:dir`, `截图目录不存在: ${dir}`);
          continue;
        }
        const declared = typeof sc.files === 'number' ? sc.files : null;
        let actual = null;
        if (declared === null) actual = rec.length;
        else if (rec.length === declared) actual = rec.length;
        else if (nonrec.length === declared) actual = nonrec.length;
        if (actual === null) add('fail', 'screenshots', `${key}:count`, `截图数量不一致: manifest=${declared} 实际(递归)=${rec.length}/(仅一层)=${nonrec.length}（dir=${dir}）`);
        else add('pass', 'screenshots', `${key}:count`, `${dir}：manifest files=${declared}，实际=${actual}（legacy 无逐文件 hash；仅核对数量）`);
      }
    } else if (!isLegacy) add('warn', 'screenshots', 'missing', 'manifest 未声明 screenshots 目录');

    // ---------- source_line_counts & report_claims ----------
    const codeHeadBlob = (file) => (codeHead ? gitBlobText(ROOT, codeHead, file) : null);
    const srcCounts = Array.isArray(raw.source_line_counts) ? raw.source_line_counts : [];
    if (!srcCounts.length) {
      add('warn', 'line-counts', 'missing', isLegacy ? 'legacy manifest 无 source_line_counts：行数无法自动核对（建议用 builder 重建 round2 manifest）' : 'manifest 无 source_line_counts：行数未绑定（最终交付应包含）');
    }
    const srcCountMap = new Map();
    for (const lc of srcCounts) {
      const rel = repoRel(lc.file || '', ROOT);
      if (!rel) { add('fail', 'line-counts', `${fmtVal(lc.file)}:path`, `source_line_counts 条目路径非法: ${fmtVal(lc.file)}`); continue; }
      srcCountMap.set(rel, lc);
      const countsOf = (buf) => {
        const lines = countTextLines(buf);
        return { exists: true, total_lines: lines.total_lines, non_empty_lines: lines.non_empty_lines, bytes: buf.length, sha256: sha256Buffer(buf) };
      };
      const diffFields = (actual) => ['total_lines', 'non_empty_lines', 'bytes', 'sha256'].filter((f) => lc[f] !== undefined && lc[f] !== null && !deepEqual(lc[f], actual[f]));
      const abs = path.join(ROOT, rel);
      const liveExists = existsSync(abs) && statSync(abs).isFile();
      const liveActual = liveExists ? countsOf(readFileSync(abs)) : null;
      let actual = liveActual;
      let sourceNote = 'live';
      let mismatch = liveActual ? diffFields(liveActual) : ['<file-missing>'];
      if (mismatch.length) {
        // 历史 manifest（或证据提交后）可能对应当前 HEAD 之外的 code_head：尝试与 code_head blob 比对。
        const blob = codeHeadBlob(rel);
        if (blob !== null) {
          const blobActual = countsOf(Buffer.from(blob, 'utf8'));
          if (diffFields(blobActual).length === 0) {
            add('warn', 'line-counts', `${rel}:live-differs`, `${rel} 当前工作树与 manifest 不同，但内容与 code_head=${codeHead} blob 一致（total_lines=${blobActual.total_lines}）；行数绑定 code_head`);
            actual = blobActual;
            sourceNote = `code_head:${codeHead}`;
            mismatch = [];
          } else if (!actual) {
            actual = blobActual;
            sourceNote = `code_head:${codeHead}`;
            mismatch = diffFields(blobActual);
          }
        }
      }
      if (!actual) {
        if (lc.exists === false) add('warn', 'line-counts', `${rel}:missing`, `source 文件不存在（manifest 标 exists=false）: ${rel}`);
        else add('fail', 'line-counts', `${rel}:missing`, `source 文件不存在且 code_head 也无法读取: ${rel}`);
        continue;
      }
      if (lc.exists === false && actual.exists) {
        add('warn', 'line-counts', `${rel}:exists-flag`, `manifest 标 exists=false，但可读到文件/内容 ${rel}（manifest 可能生成于文件创建前；请重新生成）`);
      }
      if (mismatch.length) {
        for (const f of mismatch) {
          add('fail', 'line-counts', `${rel}:${f}`, `${rel} ${f}: manifest=${fmtVal(lc[f])} 实时=${fmtVal(actual[f])}（${sourceNote}）`);
        }
      } else if (lc.total_lines !== undefined) {
        add('pass', 'line-counts', `${rel}:match`, `${rel}: total_lines=${actual.total_lines}, non_empty_lines=${actual.non_empty_lines}, bytes=${actual.bytes}（${sourceNote}）`);
        if (typeof lc.non_empty_lines === 'number' && lc.non_empty_lines > lc.total_lines) add('fail', 'line-counts', `${rel}:nonempty-gt-total`, `${rel} non_empty_lines(${lc.non_empty_lines}) > total_lines(${lc.total_lines})`);
      }
      if (lc.exists === undefined) add('warn', 'line-counts', `${rel}:exists-missing`, `${rel} 条目缺 exists 字段`);
    }

    const claims = Array.isArray(raw.report_claims) ? raw.report_claims : [];
    if (!isLegacy && claims.length === 0) add('warn', 'report-claims', 'empty', 'manifest.report_claims 为空：报告中的行数声明未被自动核对（lead 应添加 {file,text,value} claims）');
    for (let i = 0; i < claims.length; i++) {
      const c = claims[i] || {};
      const cid = c.id || `claim-${i + 1}`;
      const rel = c.file ? repoRel(c.file, ROOT) : null;
      const lc = rel ? srcCountMap.get(rel) : null;
      if (!lc) {
        add('fail', 'report-claims', `${cid}:file`, `claim ${cid}: file=${fmtVal(c.file)} 不在 manifest.source_line_counts 中，无法核对行数`);
        continue;
      }
      if (lc.exists === false || lc.total_lines === null || lc.total_lines === undefined) {
        add('fail', 'report-claims', `${cid}:line-missing`, `claim ${cid}: ${rel} 的 total_lines 不可用（源码/报告缺失）`);
      } else if (c.value !== lc.total_lines) {
        add('fail', 'report-claims', `${cid}:value`, `claim ${cid}（${rel}）: 报告/claim 声明 ${fmtVal(c.value)} 行 ≠ manifest 实测 total_lines=${lc.total_lines}；text=${fmtVal(c.text)}`);
      } else {
        add('pass', 'report-claims', `${cid}:value`, `claim ${cid}（${rel}）: value=${c.value} == total_lines`);
      }
      const claimReportRel = c.report ? repoRel(c.report, ROOT) || c.report : reportOverrideRel || reportPathRel;
      const text = readReportText(claimReportRel);
      if (text === null) {
        add('warn', 'report-claims', `${cid}:report-missing`, `claim ${cid}: 找不到用于文本核对的报告（${fmtVal(claimReportRel)}），text 未核对`);
      } else if (typeof c.text !== 'string' || !c.text) {
        add('fail', 'report-claims', `${cid}:text`, `claim ${cid}: text 缺失`);
      } else if (!text.includes(c.text)) {
        add('fail', 'report-claims', `${cid}:text`, `claim ${cid}: 报告 ${claimReportRel} 中未找到文本 ${fmtVal(c.text)}`);
      } else {
        add('pass', 'report-claims', `${cid}:text`, `claim ${cid}: 报告包含文本 ${fmtVal(c.text)}`);
        if (!String(c.text).includes(String(c.value))) add('fail', 'report-claims', `${cid}:text-no-value`, `claim ${cid}: text=${fmtVal(c.text)} 未包含其 value=${c.value}（claim 自相矛盾，无法证明报告陈述的是该数字）`);
      }
    }

    // ---------- CI 语义 ----------
    const ci = raw.ci && typeof raw.ci === 'object' ? raw.ci : null;
    if (!ci) add('warn', 'ci', 'missing', 'manifest 无 ci 字段：CI 状态未声明（不能从 .github 文件存在推断已运行）');
    else {
      const status = String(ci.status ?? '').toLowerCase();
      const successClaim = ['verified', 'passed', 'success', 'ok', 'completed', '已运行', '已验证'].includes(status);
      const blockedClaim = /block|external|pending|not_configured|not_declared|disabled/.test(status);
      if (!status) add('fail', 'ci', 'status-missing', 'ci.status 缺失');
      else if (successClaim) add('info', 'ci', 'status', `ci.status=${status}（声称已运行/已验证，需证据）`);
      else if (blockedClaim) add('pass', 'ci', 'status', `ci.status=${ci.status}；workflow_in_main=${fmtVal(ci.workflow_in_main)} actions_run=${fmtVal(ci.actions_run)}`);
      else add('warn', 'ci', 'status-unknown', `ci.status 未识别: ${fmtVal(ci.status)}`);

      if (!(ci.workflow_in_main === true || ci.workflow_in_main === false || ci.workflow_in_main === null || ci.workflow_in_main === undefined)) add('fail', 'ci', 'workflow-in-main-type', `ci.workflow_in_main 必须是 bool/null: ${fmtVal(ci.workflow_in_main)}`);
      if (!(ci.actions_run === true || ci.actions_run === false || ci.actions_run === null || ci.actions_run === undefined)) add('fail', 'ci', 'actions-run-type', `ci.actions_run 必须是 bool/null: ${fmtVal(ci.actions_run)}`);
      const actionsRun = ci.actions_run === true;
      const workflowInMain = ci.workflow_in_main === true;
      if (actionsRun) {
        if (!workflowInMain) add('fail', 'ci', 'run-without-main', 'ci.actions_run=true 但 ci.workflow_in_main!==true：不得把未进 main 的 workflow 说成已运行');
        if (typeof ci.actions_url !== 'string' || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+/.test(ci.actions_url)) add('fail', 'ci', 'run-without-url', `ci.actions_run=true 但 ci.actions_url 缺失/不是 GitHub Actions run URL: ${fmtVal(ci.actions_url)}`);
        else add('pass', 'ci', 'run-url', `actions_run=true 且有 Actions run URL: ${ci.actions_url}（URL 可访问性未联网验证）`);
      } else if (ci.actions_run === false) {
        if (successClaim) add('fail', 'ci', 'run-false-success', `ci.status=${status} 声称已验证/通过，但 ci.actions_run=false`);
      } else if (ci.actions_run === null || ci.actions_run === undefined) {
        if (successClaim) add('fail', 'ci', 'run-unknown-success', `ci.status=${status} 声称已验证/通过，但 ci.actions_run=${fmtVal(ci.actions_run)}（不是 true）`);
        else add('pass', 'ci', 'not-run', `actions_run=${fmtVal(ci.actions_run)}：未声称 Actions 已运行（status=${fmtVal(ci.status)}）`);
      }
      if (workflowInMain) {
        const wf = codeHead ? gitWorkflowFilesAt(ROOT, codeHead) : [];
        if (!wf.length) add('fail', 'ci', 'workflow-not-in-code-head', `ci.workflow_in_main=true 但 code_head=${codeHead} 的 .github/workflows 下没有 workflow 文件`);
        else add('pass', 'ci', 'workflow-in-code-head', `code_head 的 workflow 文件: ${wf.join(', ')}`);
      }
      if (ci.workflow_file_pending_exists === true && workflowInMain === false && !actionsRun) {
        add('info', 'ci', 'pending-file-not-run', `pending workflow 文件存在（${ci.workflow_file_pending}）≠ 已进 main/已运行；workflow_in_main=false, actions_run=${fmtVal(ci.actions_run)}`);
      }
      if (ci.workflow_sha256 && ci.workflow_file_pending_sha256 && ci.workflow_sha256 !== ci.workflow_file_pending_sha256) add('warn', 'ci', 'workflow-sha', `ci.workflow_sha256=${ci.workflow_sha256} ≠ pending 文件 sha256=${ci.workflow_file_pending_sha256}`);
      if (successClaim) {
        if (!workflowInMain) add('fail', 'ci', 'verified-not-in-main', `ci.status=${status} 声称已验证，但 workflow_in_main!==true`);
        if (!actionsRun) add('fail', 'ci', 'verified-not-run', `ci.status=${status} 声称已验证，但 actions_run!==true`);
        if (workflowInMain && actionsRun && ci.actions_url) add('pass', 'ci', 'verified-claim', 'ci 声称 verified 满足 workflow_in_main=true + actions_run=true + Actions run URL（URL/内容真实性未联网验证）');
      }
    }

    // ---------- verification 语义 ----------
    const v = raw.verification && typeof raw.verification === 'object' ? raw.verification : null;
    if (!v) add('warn', 'verification', 'missing', 'manifest 无 verification 分类：真实/Mock 声明无法与 evidence 信号核对');
    else {
      const cls = v.classifications && typeof v.classifications === 'object' ? v.classifications : null;
      if (!cls) add('warn', 'verification', 'classifications-missing', 'verification.classifications 缺失：逐份 evidence 的真实/Mock 分类未声明');
      for (const ef of evidenceFacts) {
        const c = cls ? cls[ef.key] : null;
        const mock = mockSignalsMap.get(ef.key) || { has_mock: false, mocked_count: 0, mocked: [] };
        if (!c || typeof c !== 'object') {
          add('warn', 'verification', `${ef.key}:missing`, `evidence ${ef.key} 缺少 verification 分类（mock 信号 ${mock.has_mock ? mock.mocked_count + ' 类: ' + mock.mocked.slice(0, 2).join('; ') : '未发现'}）`);
          continue;
        }
        const cl = String(c.class ?? c.kind ?? '').toLowerCase();
        const realClaim = c.real === true || cl === 'real' || cl.startsWith('real');
        if (realClaim && mock.has_mock) {
          add('fail', 'verification', `${ef.key}:mock-as-real`, `evidence ${ef.key} 被标为 ${fmtVal(c.class)}${c.real === true ? ' real=true' : ''}，但 evidence 含 mock 信号: ${mock.mocked.slice(0, 4).join('; ')}`);
        } else if (c.mocked === false && mock.has_mock) {
          add('fail', 'verification', `${ef.key}:mocked-false`, `evidence ${ef.key} 标 mocked=false，但 evidence 含 mock 信号: ${mock.mocked.slice(0, 4).join('; ')}`);
        } else if (c.mocked === true && !mock.has_mock) {
          add('warn', 'verification', `${ef.key}:mocked-conservative`, `evidence ${ef.key} 标 mocked=true，但 evidence 中未发现 mock 信号（保守声明，建议 note 说明）`);
        }
        if (!cl || cl === 'unverified' || cl === 'unknown') add('warn', 'verification', `${ef.key}:unverified-class`, `evidence ${ef.key} verification.class=${fmtVal(c.class)}（未明确分类）`);
        else add('pass', 'verification', `${ef.key}:class`, `evidence ${ef.key}: class=${cl}${mock.has_mock ? `；mock 信号 ${mock.mocked_count} 类` : '；未发现 mock 信号'}`);
        if (!v.real_environment_verified) {
          const realEnvTopic = /real[_-]?(hana|doris|gpu|hardware|screen|touch|ime|safari|firefox|production|device)/i;
          if (realClaim && realEnvTopic.test(cl)) add('fail', 'verification', `${ef.key}:real-env-claim`, `evidence ${ef.key} class=${fmtVal(c.class)} 声称真实外部环境，但 verification.real_environment_verified 不是 true`);
        }
      }
      if (v.real_environment_verified === true) {
        const ext = Array.isArray(v.external_evidence) ? v.external_evidence : [];
        if (!ext.length) add('fail', 'verification', 'real-env-no-evidence', 'verification.real_environment_verified=true 但 external_evidence 为空：真实环境声明缺少证据');
        else {
          for (const [i, e] of ext.entries()) {
            const ef = e && typeof e === 'object' ? e.file : null;
            const rel = ef ? repoRel(ef, ROOT) : null;
            if (!rel || !existsSync(path.join(ROOT, rel))) add('fail', 'verification', `real-env-evidence-${i}`, `external_evidence[${i}] 文件缺失: ${fmtVal(ef)}`);
            else add('pass', 'verification', `real-env-evidence-${i}`, `external_evidence[${i}] 存在: ${rel}`);
          }
        }
      } else {
        if (!Array.isArray(v.not_verified) || v.not_verified.length === 0) add('warn', 'verification', 'not-verified-empty', 'real_environment_verified!=true 但 verification.not_verified 为空：应明确列出未验证的真实环境');
        else add('pass', 'verification', 'not-verified', `未验证真实环境已列出 ${v.not_verified.length} 项`);
      }
    }

    // ---------- open_items 提示性检查 ----------
    if (!Array.isArray(raw.open_items)) add('warn', 'open-items', 'missing', 'manifest 无 open_items 数组');
    else {
      const text = raw.open_items.join('\n');
      if (ci && /block|external|pending|not_declared/.test(String(ci.status ?? '').toLowerCase())) {
        if (!/(ci|github|workflow|actions|流水线|工作流)/i.test(text)) add('warn', 'open-items', 'ci-not-mentioned', 'ci.status 为阻塞/未运行，但 open_items 未提及 CI/GitHub Actions 状态');
        else add('pass', 'open-items', 'ci-mentioned', 'open_items 记录了 CI 阻塞/未运行状态');
      }
      if (v && v.real_environment_verified !== true) {
        const nv = Array.isArray(v.not_verified) ? v.not_verified.join('\n') : '';
        if (!/(真实|real|hana|doris|gpu|硬件|hardware|screen reader|屏幕阅读器|触屏|ime)/i.test(text + '\n' + nv)) add('warn', 'open-items', 'real-env-not-mentioned', '真实环境未验证，但 open_items/verification.not_verified 未提及');
        else add('pass', 'open-items', 'real-env-mentioned', 'open_items/not_verified 提及了未验证的真实环境');
      }
    }

    // ---------- evidence_head 状态 ----------
    if (!isLegacy) {
      if (evidenceHead === null || evidenceHeadStatus === 'pending') {
        if (evidenceHeadStatus !== 'pending' && evidenceHeadStatus !== null) add('fail', 'evidence-head', 'pending-status', `evidence_head 为 pending/null，但 evidence_head_status=${fmtVal(evidenceHeadStatus)}（不能冒充已提交）`);
        else {
          add('pending', 'evidence-head', 'pending', 'evidence_head=null/pending：报告/evidence/截图尚未提交（在证据提交前运行属预期；报告须记录 code_head 与后续 evidence commit，不得把 code_head 冒充 evidence commit）');
          add('warn', 'evidence-head', 'pending-warn', 'evidence_head 尚未提交；提交证据后请在报告中写明 evidence commit SHA（或更新 spec.evidence_head 重跑 builder/checker）');
        }
      } else if (typeof evidenceHead === 'string' && /^[0-9a-f]{40}$/.test(evidenceHead)) {
        if (evidenceHeadStatus === 'pending') add('fail', 'evidence-head', 'status-contradiction', `evidence_head=${evidenceHead} 但 evidence_head_status=pending`);
        if (!gitCommitExists(ROOT, evidenceHead)) {
          add('fail', 'evidence-head', 'commit-missing', `evidence_head=${evidenceHead} 不是当前仓库可解析的 commit`);
        } else {
          add('pass', 'evidence-head', 'commit', `evidence_head=${evidenceHead} 在仓库中存在`);
          let missing = 0;
          let shaBad = 0;
          let checked = 0;
          for (const re of rawEntries) {
            const rel = repoRel(re.file || '', ROOT);
            if (!rel) continue;
            checked += 1;
            const blob = gitShowSha256(ROOT, evidenceHead, rel);
            if (!blob) missing += 1;
            else if (blob.sha256 !== re.sha256) shaBad += 1;
          }
          for (const art of artifactRefs) {
            const rel = repoRel(art.file || '', ROOT);
            if (!rel) continue;
            checked += 1;
            const blob = gitShowSha256(ROOT, evidenceHead, rel);
            if (!blob) missing += 1;
            else if (blob.sha256 !== art.sha256) shaBad += 1;
          }
          if (reportPathRel) {
            if (raw.report && raw.report.sha256) {
              checked += 1;
              const blob = gitShowSha256(ROOT, evidenceHead, reportPathRel);
              if (!blob) missing += 1;
              else if (blob.sha256 !== raw.report.sha256) shaBad += 1;
            }
          }
          let screenChecked = 0;
          let screenMissing = 0;
          if (Array.isArray(raw.screenshots)) {
            for (const sc of raw.screenshots) {
              const dir = String(sc.dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
              const tree = gitTreePaths(ROOT, evidenceHead, dir);
              if (tree === null) {
                if (sc.count > 0) screenMissing += sc.count;
                continue;
              }
              const set = new Set(tree);
              for (const f of Array.isArray(sc.files) ? sc.files : []) {
                screenChecked += 1;
                if (!set.has(f.path)) screenMissing += 1;
              }
            }
          }
          if (missing || shaBad || screenMissing) add('fail', 'evidence-head', 'content', `evidence_head=${evidenceHead} 内容不一致: evidence/artifact/report 缺失 ${missing}、sha 不一致 ${shaBad}、screenshot 缺失 ${screenMissing}/${screenChecked}`);
          else add('pass', 'evidence-head', 'content', `evidence_head=${evidenceHead} 包含所列 evidence/artifact/report（${checked} 个文件 sha 一致）与 ${screenChecked} 个截图路径`);
        }
      } else add('fail', 'evidence-head', 'format', `evidence_head 格式非法: ${fmtVal(evidenceHead)}`);
    } else {
      const evHead = raw.evidence_git_head ?? null;
      if (evHead && evHead === codeHead && evidenceHeadStatus === 'legacy') {
        add('warn', 'evidence-head', 'legacy-semantics', `legacy manifest 的 evidence_git_head=${evHead} 与 code_head 相同：它记录的是证据执行时的代码 commit（evidence worktree），不是包含 evidence 文件的提交；round3 已拆分 code_head/evidence_head`);
      }
    }

    // ---------- live source 重算 ----------
    if (!args.noLiveSource) {
      try {
        const dynamicExcludes = new Set(EVIDENCE_OUTPUT_EXCLUDES);
        const addEx = (p) => {
          const rel = p ? repoRel(p, ROOT) : null;
          if (rel) dynamicExcludes.add(rel.replace(/\/+$/, ''));
        };
        for (const x of Array.isArray(sourceObj?.excluded_from_source_hash) ? sourceObj.excluded_from_source_hash : []) addEx(x);
        for (const re of rawEntries) addEx(re.file);
        for (const sc of Array.isArray(raw.screenshots) ? raw.screenshots : []) addEx(sc.dir);
        if (isLegacy && raw.screenshots && typeof raw.screenshots === 'object') for (const sc of Object.values(raw.screenshots)) if (sc && sc.dir) addEx(sc.dir);
        if (reportPathRel) addEx(reportPathRel);
        if (reportOverrideRel) addEx(reportOverrideRel);
        for (const art of artifactRefs) addEx(art.file);
        addEx(manifestRel);
        addEx(jsonRel);
        for (const c of claims) if (c.report) addEx(c.report);
        const live = collectSourceState({ cwd: ROOT, exclude: [...dynamicExcludes].sort() });
        liveMeta = {
          collected_at: new Date().toISOString(),
          git_head: live.git_head,
          branch: live.git_branch,
          worktree_clean: live.worktree_clean,
          git_diff_binary_sha256: live.git_diff_binary_sha256,
          untracked_manifest_sha256: live.untracked_manifest_sha256,
          source_fingerprint_sha256: live.source_fingerprint_sha256,
          excluded_from_source_hash: [...dynamicExcludes].sort(),
          matches_manifest: live.git_head === codeHead && live.source_fingerprint_sha256 === sourceFp,
        };
        if (live.git_head === codeHead) {
          if (live.source_fingerprint_sha256 === sourceFp) {
            add('pass', 'source-live', 'match', `live git source state 与 manifest 一致（git_head=${codeHead}, fingerprint=${sourceFp}, worktree_clean=${live.worktree_clean}）`);
          } else {
            const untrackedNow = (live.untracked_files || []).map((x) => x.path);
            const trackedNow = (live.tracked_changed_files || []).map((x) => x.path || `${x.status}:${x.path}`);
            const manUntracked = (untrackedFilesList || []).map((x) => x.path || x);
            const manTracked = (trackedChangedList || []).map((x) => x.path || `${x.status}:${x.path}`);
            add(
              'fail',
              'source-live',
              'mismatch',
              `实时源码 state 与 manifest 不一致（HEAD 同为 ${codeHead}）：manifest fingerprint=${fmtVal(sourceFp)} live=${live.source_fingerprint_sha256}；manifest worktree_clean=${fmtVal(worktreeClean)} live=${live.worktree_clean}`,
              { manifest_untracked: manUntracked.slice(0, 20), live_untracked: untrackedNow.slice(0, 20), manifest_tracked: manTracked.slice(0, 20), live_tracked: trackedNow.slice(0, 20) },
            );
            add('warn', 'source-live', 'mismatch-hint', '若证据/报告在 manifest 之后被修改，或源码/工具未提交导致 untracked 变化，请重新生成 manifest 与 evidence；最终 round3 必须在提交功能代码+工具后的 clean worktree 上重跑证据与 manifest');
          }
        } else {
          if (codeHead && !gitCommitExists(ROOT, codeHead)) add('fail', 'source-live', 'code-head-missing', `manifest code_head=${codeHead} 在当前仓库不存在`);
          else if (codeHead && live.git_head && gitIsAncestor(ROOT, codeHead, live.git_head)) {
            const extra = evidenceHead && live.git_head === evidenceHead ? `（live HEAD == evidence_head=${evidenceHead}，符合“证据提交后”状态）` : '';
            add('warn', 'source-live', 'head-advanced', `live HEAD=${live.git_head} 已前进/不同于 code_head=${codeHead}；无法直接从当前 checkout 重算 code_head 的工作区 fingerprint${extra}。manifest 绑定应为证据执行时的 code_head`);
          } else {
            add('warn', 'source-live', 'head-differs', `live HEAD=${live.git_head} 与 manifest code_head=${codeHead} 不同且非其后代；无法验证历史源码状态（请 checkout code_head 复核或重新生成 manifest）`);
          }
        }
      } catch (e) {
        add('warn', 'source-live', 'error', `live source state 重算失败: ${String(e && e.message ? e.message : e).slice(0, 240)}`);
      }
    } else {
      add('info', 'source-live', 'skipped', '--no-live-source：跳过 live git source state 重算');
    }
  }

  // ---------- finalize ----------
  const failures = checks.filter((c) => c.status === 'fail').map((c) => ({ id: c.id, message: c.message, ...(c.detail !== undefined ? { detail: c.detail } : {}) }));
  const warnings = checks.filter((c) => c.status === 'warn').map((c) => ({ id: c.id, message: c.message, ...(c.detail !== undefined ? { detail: c.detail } : {}) }));
  const ok = failures.length === 0;
  const now = new Date().toISOString();
  const report = {
    consistency_schema: 'data2x.frontend-evidence-consistency/v1',
    generatedAt: now,
    startedAt,
    ok,
    manifest: { ...manifestInfo, manifest_path: manifestInfo.path, manifest_sha256: manifestInfo.sha256 },
    source_meta: liveMeta,
    summary: {
      total_checks: checks.length,
      passed: checks.filter((c) => c.status === 'pass').length,
      failed: failures.length,
      warnings: warnings.length,
      pending: checks.filter((c) => c.status === 'pending').length,
      info: checks.filter((c) => c.status === 'info').length,
      evidence_count: manifestInfo ? (raw && Array.isArray(raw.evidence) ? raw.evidence.length : raw && raw.evidence ? Object.keys(raw.evidence).length : 0) : 0,
    },
    checks,
    failures,
    warnings,
  };

  if (jsonAbs) {
    mkdirSync(path.dirname(jsonAbs), { recursive: true });
    writeFileSync(jsonAbs, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  const printJson = jsonArg === '-';
  if (printJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (args.verbose) for (const c of checks) console.log(`[${c.status.toUpperCase()}] ${c.id} — ${c.message}`);
    else {
      for (const c of checks) if (c.status === 'fail' || c.status === 'warn' || c.status === 'pending') console.log(`[${c.status.toUpperCase()}] ${c.id} — ${c.message}`);
    }
    console.log(`\n[evidence-consistency] ${ok ? 'OK' : 'FAILED'} — checks=${checks.length} passed=${report.summary.passed} failed=${failures.length} warnings=${warnings.length} pending=${report.summary.pending}`);
    if (jsonAbs) console.log(`report: ${jsonRel}`);
  }
  process.exitCode = ok && !(args.failOnWarn && warnings.length > 0) ? 0 : 1;
}

main();
