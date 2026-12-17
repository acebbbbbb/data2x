#!/usr/bin/env node
/**
 * EVID-01 / round3：构建前端证据 manifest（确定性、可从明细重算）。
 *
 * 用法（在仓库根目录或任意目录执行均可；路径相对仓库根）：
 *   node scripts/build_frontend_evidence_manifest.mjs \
 *     [--spec=data/_testtmp/round3-evidence-spec.json] \
 *     [--out=docs/audit/frontend-remediation-round3-final.json] [--strict]
 *
 * 行为：
 *   - 显式 --spec 时读取该 JSON；未指定时若 data/_testtmp/round3-evidence-spec.json 存在则使用它，
 *     否则使用内置默认 round3 路径（只纳入实际存在的已知 round3 证据文件）。
 *   - 不修改任何 evidence；生成物（evidence/截图/报告/manifest/consistency 输出/spec）从源码
 *     source state 中排除（与 audit-meta.mjs 的 EVIDENCE_OUTPUT_EXCLUDES 约定一致），
 *     因此 code worktree 干净时 manifest.worktree_clean=true 且 git_diff/untracked 为空。
 *   - 确定性：证据按 key 排序、源码文件按路径排序、截图文件按路径排序；不写 wall-clock 时间戳
 *     （仅当 spec.generatedAt 提供时原样写入）。source state 中 collectSourceState 的
 *     collected_at 被剥离，source_fingerprint 本身已由 git_head + diff + untracked 决定。
 *   - exit code：0=已生成；1=结构/文件错误；2=仅 --strict 且源码不干净/不稳定或绑定未通过。
 *
 * spec schema 详见 data/_testtmp/evidence-fixtures/round3-evidence-spec.template.json 与
 * data/_testtmp/evidence-consistency-notes.md。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVIDENCE_OUTPUT_EXCLUDES,
  EMPTY_SHA256,
  LINE_COUNT_DEFINITION,
  buildScreenshotEntry,
  collectMockSignals,
  collectSourceState,
  countTextLines,
  deriveEvidenceSummary,
  gitBlobText,
  gitTry,
  repoRel,
  sha256Buffer,
  sha256Text,
} from './lib/evidence-common.mjs';
import { buildRound4Manifest } from './round4_manifest_impl.mjs';
import { isRound4Spec } from './round4_lib.mjs';
import { buildRound5Manifest } from './round5_manifest_impl.mjs';
import { isRound5Spec } from './round5_lib.mjs';
import { buildRound6Manifest } from './round6_manifest_impl.mjs';
import { isRound6Spec } from './round6_lib.mjs';
import { buildRound7Manifest } from './round7_manifest_impl.mjs';
import { isRound7Spec } from './round7_lib.mjs';

// 默认仓库根 = 本脚本所在仓库；DATA2X_EVIDENCE_ROOT 可指向另一 checkout/worktree（历史复核/隔离运行）。
const ROOT = process.env.DATA2X_EVIDENCE_ROOT
  ? path.resolve(process.env.DATA2X_EVIDENCE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SPEC = 'data/_testtmp/round3-evidence-spec.json';
const DEFAULT_OUT = 'docs/audit/frontend-remediation-round3-final.json';
const DEFAULT_CONSISTENCY_OUT = 'docs/audit/frontend-evidence-consistency-round3-final.json';
const DEFAULT_REPORT = 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND3_FINAL_REPORT.md';

const DEFAULT_EVIDENCE = [
  ['audit', 'docs/audit/frontend-audit-round3-final.json', 'audit'],
  ['audit_selftest', 'docs/audit/frontend-audit-selftest-round3-final.json', 'audit_selftest'],
  ['behavior', 'docs/audit/frontend-behavior-round3-final.json', 'behavior'],
  ['job_safety', 'docs/audit/frontend-job-safety-round3-final.json', 'job_safety'],
  ['draft_recovery', 'docs/audit/frontend-draft-recovery-round3-final.json', 'draft_recovery'],
  ['draft_concurrency', 'docs/audit/frontend-draft-concurrency-round3-final.json', 'draft_concurrency'],
  ['performance', 'docs/audit/frontend-performance-round3-final.json', 'performance'],
  ['perf_baseline', 'docs/audit/frontend-perf-baseline-round3-final.json', 'perf_baseline'],
  ['perf_after', 'docs/audit/frontend-perf-after-round3-final.json', 'perf_after'],
  ['perf_trace', 'docs/audit/frontend-perf-trace-round3-final.json', 'perf_trace'],
  ['visual_metrics', 'docs/audit/frontend-visual-metrics-round3-final.json', 'visual_metrics'],
  ['visual_metrics_selftest', 'docs/audit/frontend-visual-metrics-selftest-round3-final.json', 'visual_metrics_selftest'],
  ['review_checks', 'docs/audit/frontend-review-round3-final.json', 'review'],
  ['capture', 'docs/audit/frontend-capture-round3-final.json', 'capture'],
  ['pagination', 'docs/audit/frontend-pagination-round3-final.json', 'pagination'],
];

const DEFAULT_SOURCE_FILES = [
  'web/src/components/jobs/JobForm.vue',
  'web/src/components/jobs/TargetTablePicker.vue',
  'web/src/components/jobs/JobDraftBanner.vue',
  'web/src/components/jobs/TargetTableField.vue',
  'web/src/components/jobs/TargetTableHints.vue',
  'web/src/components/jobs/TargetTableOptions.vue',
  'web/src/components/jobs/useTargetTableSearch.ts',
  'web/src/components/jobs/useTargetTableExact.ts',
  'web/src/components/jobs/targetTableKeyboard.ts',
  'web/src/components/DataHealthContractEditor.vue',
  'web/src/views/Jobs.vue',
  'web/src/views/DataApi.vue',
  'web/src/views/useJobsListModel.ts',
  'web/src/lib/jobDraft.ts',
  'web/src/lib/useJobDraftRecovery.ts',
  'web/src/lib/jobDraftRepository.ts',
  'web/src/lib/jobsList.ts',
  'web/src/lib/listPagination.ts',
  'web/src/lib/dataApiModel.ts',
  'web/src/lib/dataHealthContract.ts',
  'web/src/lib/targetTableApi.ts',
  'web/src/lib/targetTableList.ts',
  'web/src/lib/targetTableHints.ts',
  'scripts/frontend_performance.mjs',
  'scripts/frontend_evidence_consistency.mjs',
  'scripts/build_frontend_evidence_manifest.mjs',
  'scripts/lib/evidence-common.mjs',
  DEFAULT_REPORT,
];

function parseArgs(argv) {
  const a = { _: [] };
  for (const tok of argv) {
    if (tok === '--help' || tok === '-h') a.help = true;
    else if (tok === '--strict') a.strict = true;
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
      '用法: node scripts/build_frontend_evidence_manifest.mjs [--spec=<json>] [--out=<json>] [--strict]',
      '',
      `默认 spec: ${DEFAULT_SPEC}（存在则使用，否则用内置 round3 路径）`,
      `默认输出: ${DEFAULT_OUT}`,
      '',
      'spec 顶层字段: round, task, repo, branch, code_head|null, evidence_head|null, evidence[], screenshots[],',
      '  source_files[], report{file,claims[]}, extra_artifacts[], baseline_exceptions[], ci{}, environment{},',
      '  verification{classifications{}, real_environment_verified, not_verified[], external_evidence[]},',
      '  open_items[], generatedAt?, exclude[]。',
      'evidence[]: {key, file, kind, claims?, baseline?}; kind 使用 audit/audit_selftest/behavior/job_safety/',
      '  draft_recovery/performance/visual_metrics/visual_metrics_selftest/review/capture，或交给通用派生。',
      'report.claims[]: {file, text, value, report?, note?}；file 为源码路径，value 为报告声明的总行数，',
      '  text 为报告中必须出现的字面片段（应包含 value）；checker 会核对 value===实时 total_lines 且 text 存在。',
      '',
      '--strict: 源码不干净/不稳定或证据未绑定 code_head 时退出码 2（默认仅告警，仍生成）。',
    ].join('\n'),
  );
}

function fatal(message) {
  console.error(`[build-manifest] ERROR: ${message}`);
  process.exit(1);
}

function normalizeFile(target, label) {
  if (typeof target !== 'string' || !target.trim()) fatal(`${label} 必须是非空字符串`);
  const rel = repoRel(target, ROOT);
  if (!rel) fatal(`${label} 必须位于仓库内: ${target}`);
  return rel;
}

function inferKindFromSchema(json, fallback = 'unknown') {
  const s = String(json?.audit_schema || '');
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
  return fallback;
}

function builtinSpec() {
  const evidence = DEFAULT_EVIDENCE.filter(([, file]) => existsSync(path.join(ROOT, file))).map(([key, file, kind]) => ({ key, file, kind }));
  const screenshots = [
    { key: 'route_and_overlays', dir: 'docs/audit/frontend-screenshots-round3-final', recursive: true },
    { key: 'review_selects', dir: 'docs/audit/frontend-review-screenshots-round3-final', recursive: true },
  ].filter((s) => existsSync(path.join(ROOT, s.dir)));
  return {
    spec_schema: 'data2x.frontend-evidence-spec/v1',
    round: 'round3',
    task: 'DATA2X frontend remediation round-3 (EVID-01 evidence consistency)',
    repo: 'acebbbbbb/data2x',
    branch: null,
    code_head: null,
    evidence_head: null,
    evidence,
    screenshots,
    source_files: DEFAULT_SOURCE_FILES,
    report: { file: DEFAULT_REPORT, claims: [] },
    extra_artifacts: [],
    baseline_exceptions: [],
    ci: {},
    environment: {},
    verification: {},
    open_items: [],
  };
}

function normalizeEvidenceSpec(spec) {
  const ev = spec.evidence;
  if (Array.isArray(ev)) return ev;
  if (ev && typeof ev === 'object') return Object.entries(ev).map(([key, v]) => ({ key, ...(v || {}) }));
  return [];
}

function normalizeCi(x, warnings) {
  const inp = x && typeof x === 'object' ? x : {};
  const out = { ...inp };
  out.status = typeof inp.status === 'string' ? inp.status : 'not_declared';
  out.workflow_in_main = typeof inp.workflow_in_main === 'boolean' ? inp.workflow_in_main : null;
  out.actions_run = typeof inp.actions_run === 'boolean' ? inp.actions_run : null;
  out.actions_url = typeof inp.actions_url === 'string' ? inp.actions_url : null;
  out.workflow_file_pending = null;
  out.workflow_file_pending_exists = null;
  out.workflow_file_pending_sha256 = null;
  out.workflow_sha256 = typeof inp.workflow_sha256 === 'string' ? inp.workflow_sha256 : null;
  out.note = inp.note ?? null;
  out.presence_is_not_execution = true;
  if (inp.workflow_file_pending) {
    const rel = repoRel(inp.workflow_file_pending, ROOT);
    if (rel) {
      out.workflow_file_pending = rel;
      const abs = path.join(ROOT, rel);
      if (existsSync(abs)) {
        out.workflow_file_pending_exists = true;
        out.workflow_file_pending_sha256 = sha256Buffer(readFileSync(abs));
      } else {
        out.workflow_file_pending_exists = false;
        warnings.push(`ci.workflow_file_pending 不存在: ${rel}`);
      }
    }
  }
  if (out.status === 'not_declared') warnings.push('spec.ci 未提供：manifest 记录 status=not_declared，workflow_in_main/actions_run=null（不推断）');
  return out;
}

function extractEnvironment(evList, override) {
  const first = (fn) => {
    for (const e of evList) {
      const env = e.json?.environment;
      if (!env || typeof env !== 'object') continue;
      const v = fn(env);
      if (v !== undefined && v !== null) return v;
    }
    return null;
  };
  const uniq = (arr) => [...new Set(arr.filter((v) => typeof v === 'string' && v))].sort();
  const perEvidence = {};
  for (const e of evList) {
    const env = e.json?.environment;
    if (!env || typeof env !== 'object') continue;
    perEvidence[e.key] = {
      node: env.node ?? null,
      npm: env.npm ?? null,
      playwright_version: env.playwright?.version ?? null,
      browser: env.browser && (env.browser.name || env.browser.version) ? `${env.browser.name || ''} ${env.browser.version || ''}`.trim() : null,
      os_platform: env.os?.platform ?? null,
      os_version: env.os?.version ?? null,
      timezone: env.timezone ?? null,
      locale: env.locale ?? null,
    };
  }
  const browsers = uniq(evList.map((e) => {
    const b = e.json?.environment?.browser;
    return b && (b.name || b.version) ? `${b.name || ''} ${b.version || ''}`.trim() : null;
  }));
  const extracted = {
    node: first((env) => env.node),
    npm: first((env) => env.npm),
    playwright: uniq(evList.map((e) => e.json?.environment?.playwright?.version)),
    browsers,
    edge: browsers.find((b) => /edge/i.test(b)) ?? null,
    os: first((env) => env.os),
    timezone: first((env) => env.timezone),
    locale: first((env) => env.locale),
    per_evidence: perEvidence,
  };
  return override && typeof override === 'object' ? { ...extracted, ...override } : extracted;
}

function normalizeVerification(specV, evList, warnings) {
  const v = specV && typeof specV === 'object' ? specV : {};
  const explicit = v.classifications && typeof v.classifications === 'object' ? v.classifications : {};
  const classifications = {};
  for (const e of evList) {
    const c = explicit[e.key];
    if (typeof c === 'string') classifications[e.key] = { class: c, mocked: null, real: null, note: null };
    else if (c && typeof c === 'object') {
      classifications[e.key] = {
        class: typeof c.class === 'string' ? c.class : typeof c.kind === 'string' ? c.kind : null,
        mocked: typeof c.mocked === 'boolean' ? c.mocked : null,
        real: typeof c.real === 'boolean' ? c.real : null,
        note: c.note ?? null,
      };
    } else {
      classifications[e.key] = { class: 'unverified', mocked: null, real: null, note: 'spec 未声明分类' };
      warnings.push(`verification.classifications 缺少 ${e.key}；记录为 unverified`);
    }
  }
  return {
    classifications,
    real_environment_verified: v.real_environment_verified === true,
    not_verified: Array.isArray(v.not_verified) ? v.not_verified.slice() : [],
    external_evidence: Array.isArray(v.external_evidence) ? v.external_evidence.slice() : [],
    note: v.note ?? null,
  };
}

function stripSource(s) {
  const out = { ...s };
  delete out.collected_at;
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    help();
    return;
  }
  const warnings = [];
  let specPath = null;
  let spec;
  if (typeof args.spec === 'string') {
    specPath = repoRel(args.spec, ROOT);
    if (!specPath) fatal(`--spec 路径必须在仓库内: ${args.spec}`);
    if (!existsSync(path.join(ROOT, specPath))) fatal(`spec 不存在: ${specPath}`);
    try {
      spec = JSON.parse(readFileSync(path.join(ROOT, specPath), 'utf8'));
    } catch (e) {
      fatal(`spec 不是合法 JSON: ${specPath}: ${String(e && e.message ? e.message : e)}`);
    }
  } else if (existsSync(path.join(ROOT, DEFAULT_SPEC))) {
    specPath = DEFAULT_SPEC;
    try {
      spec = JSON.parse(readFileSync(path.join(ROOT, DEFAULT_SPEC), 'utf8'));
    } catch (e) {
      fatal(`默认 spec 不是合法 JSON: ${DEFAULT_SPEC}: ${String(e && e.message ? e.message : e)}`);
    }
  } else {
    spec = builtinSpec();
    warnings.push(`未找到 ${DEFAULT_SPEC}，使用内置默认 round3 路径（仅纳入实际存在的已知 round3 证据文件）；建议显式提供 spec`);
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) fatal('spec 顶层必须是 JSON 对象');

// Round7（round:'round7'；沿用 v3 数据形状 + round7 工具链）：先于 round6 判定（共享 v3 schema）。
if (isRound7Spec(spec) || args.round7) {
  if (!isRound7Spec(spec)) fatal('--round7 需要 round7 spec（round:"round7" + strict=true / spec_schema v3）');
  process.exitCode = buildRound7Manifest({ ROOT, spec, specPath: specPath || null, args });
  process.exit(process.exitCode || 0);
}
// Round6（round:'round6'；沿用 v3 数据形状 + round6 工具链）：先于 round5 判定（共享 v3 schema）。
if (isRound6Spec(spec) || args.round6) {
  if (!isRound6Spec(spec)) fatal('--round6 需要 round6 spec（round:"round6" + strict=true / spec_schema v3）');
  process.exitCode = buildRound6Manifest({ ROOT, spec, specPath: specPath || null, args });
  process.exit(process.exitCode || 0);
}
// Round4 严格模式（manifest_schema v2）：走独立实现，legacy round2/round3 路径保持不变。
if (isRound5Spec(spec) || args.round5) {
    if (!isRound5Spec(spec)) fatal('--round5 需要 round5 spec（spec_schema=data2x.frontend-evidence-spec/v3 或 round=round5 / strict=true）');
    process.exitCode = buildRound5Manifest({ ROOT, spec, specPath: specPath || null, args });
    return;
  }
  if (isRound4Spec(spec) || args.round4) {
    if (!isRound4Spec(spec)) fatal('--round4 需要 round4 spec（spec_schema=data2x.frontend-evidence-spec/v2 或 round=round4 / strict=true）');
    process.exitCode = buildRound4Manifest({ ROOT, spec, specPath: specPath || null, args });
    return;
  }

  const rawEvidence = normalizeEvidenceSpec(spec);
  if (!rawEvidence.length) fatal('spec.evidence 为空：没有可绑定的 evidence（可先写 spec 或按默认 round3 文件命名产出证据）');

  // 归一化 evidence 列表并按 key 排序（确定性）
  const evSpecs = rawEvidence.map((e, idx) => {
    if (!e || typeof e !== 'object') fatal(`spec.evidence[${idx}] 必须是对象`);
    const key = String(e.key || '').trim();
    if (!key) fatal(`spec.evidence[${idx}].key 缺失`);
    const file = normalizeFile(e.file, `spec.evidence[${idx}].file`);
    return { ...e, key, file };
  });
  const keys = new Set();
  for (const e of evSpecs) {
    if (keys.has(e.key)) fatal(`spec.evidence key 重复: ${e.key}`);
    keys.add(e.key);
  }
  evSpecs.sort((a, b) => a.key.localeCompare(b.key));

  const rawScreens = Array.isArray(spec.screenshots) ? spec.screenshots : [];
  const screenSpecs = rawScreens.map((s, i) => {
    if (!s || typeof s !== 'object' || !s.key || !s.dir) fatal(`spec.screenshots[${i}] 需要 {key, dir, recursive?}`);
    return { ...s, key: String(s.key), dir: normalizeFile(s.dir, `spec.screenshots[${i}].dir`) };
  });
  screenSpecs.sort((a, b) => a.key.localeCompare(b.key));
  {
    const ks = new Set();
    for (const s of screenSpecs) {
      if (ks.has(s.key)) fatal(`spec.screenshots key 重复: ${s.key}`);
      ks.add(s.key);
    }
  }

  const reportSpec = typeof spec.report === 'string' ? { file: spec.report, claims: [] } : spec.report && typeof spec.report === 'object' ? spec.report : { file: null, claims: [] };
  const reportRel = reportSpec.file ? normalizeFile(reportSpec.file, 'spec.report.file') : null;
  const rawClaims = [...(Array.isArray(reportSpec.claims) ? reportSpec.claims : []), ...(Array.isArray(spec.report_claims) ? spec.report_claims : [])];
  const reportClaims = rawClaims.map((c, i) => {
    if (!c || typeof c !== 'object') fatal(`report claim[${i}] 必须是对象`);
    if (typeof c.file !== 'string' || !c.file) fatal(`report claim[${i}].file 缺失`);
    if (typeof c.text !== 'string' || !c.text) fatal(`report claim[${i}].text 缺失`);
    if (typeof c.value !== 'number' || !Number.isFinite(c.value)) fatal(`report claim[${i}].value 必须是数字`);
    return {
      id: c.id ?? `claim-${i + 1}`,
      file: normalizeFile(c.file, `report claim[${i}].file`),
      text: c.text,
      value: c.value,
      report: c.report ? normalizeFile(c.report, `report claim[${i}].report`) : reportRel,
      note: c.note ?? null,
    };
  });

  const srcSet = new Set((Array.isArray(spec.source_files) ? spec.source_files : []).map((f) => normalizeFile(f, 'spec.source_files[]')));
  for (const c of reportClaims) srcSet.add(c.file);
  if (reportRel) srcSet.add(reportRel);
  const sourceFiles = [...srcSet].sort();

  const extraSpecs = (Array.isArray(spec.extra_artifacts) ? spec.extra_artifacts : []).map((a, i) => {
    if (!a || typeof a !== 'object' || !a.key || !a.file) fatal(`spec.extra_artifacts[${i}] 需要 {key, file}（可选 note）`);
    return { ...a, key: String(a.key), file: normalizeFile(a.file, `spec.extra_artifacts[${i}].file`) };
  });
  extraSpecs.sort((a, b) => a.key.localeCompare(b.key));

  const baselineExceptions = (Array.isArray(spec.baseline_exceptions) ? spec.baseline_exceptions : []).map((b, i) => {
    if (!b || typeof b !== 'object') fatal(`spec.baseline_exceptions[${i}] 必须是对象`);
    if (!b.reason || typeof b.reason !== 'string') fatal(`spec.baseline_exceptions[${i}].reason 必填（显式声明旧基线/例外原因）`);
    return {
      git_head: typeof b.git_head === 'string' ? b.git_head : null,
      source_fingerprint_sha256: typeof b.source_fingerprint_sha256 === 'string' ? b.source_fingerprint_sha256 : null,
      worktree_clean: typeof b.worktree_clean === 'boolean' ? b.worktree_clean : null,
      reason: b.reason,
    };
  });

  const outArg = typeof args.out === 'string' ? args.out : typeof spec.out === 'string' ? spec.out : DEFAULT_OUT;
  const outAbs = path.isAbsolute(outArg) ? path.resolve(outArg) : path.resolve(ROOT, outArg);
  const outRel = repoRel(outAbs, ROOT);
  if (!outRel) fatal(`--out 必须在仓库内: ${outArg}`);

  // 生成物排除清单：不把证据/报告/本 manifest/consistency 输出算进源码 state。
  const excludes = new Set(EVIDENCE_OUTPUT_EXCLUDES);
  const addEx = (p) => {
    const rel = p ? repoRel(p, ROOT) : null;
    if (rel) excludes.add(rel.replace(/\/+$/, ''));
  };
  for (const e of evSpecs) addEx(e.file);
  for (const s of screenSpecs) addEx(s.dir);
  for (const a of extraSpecs) addEx(a.file);
  if (reportRel) addEx(reportRel);
  addEx(outRel);
  addEx(typeof args.consistencyOut === 'string' ? args.consistencyOut : DEFAULT_CONSISTENCY_OUT);
  if (specPath) addEx(specPath);
  if (spec.ci && typeof spec.ci === 'object' && spec.ci.workflow_file_pending) addEx(spec.ci.workflow_file_pending);
  for (const x of Array.isArray(spec.exclude) ? spec.exclude : []) addEx(x);
  const excludeList = [...excludes].sort();

  const sourceStart = collectSourceState({ cwd: ROOT, exclude: excludeList });
  let sourceRev = null;
  if (spec.source_rev) {
    if (typeof spec.source_rev !== 'string') fatal('spec.source_rev 必须是 git ref/SHA 字符串');
    const r = gitTry(ROOT, ['rev-parse', '--verify', `${spec.source_rev}^{commit}`]);
    if (!r.ok) fatal(`spec.source_rev 无法解析为 commit: ${spec.source_rev}`);
    sourceRev = r.out.trim();
  }

  // 读取 evidence（不修改原文件）
  const evidence = [];
  for (const es of evSpecs) {
    const abs = path.join(ROOT, es.file);
    if (!existsSync(abs) || !statSync(abs).isFile()) fatal(`evidence 不存在: ${es.file} (key=${es.key})`);
    const buf = readFileSync(abs);
    const sha256 = sha256Buffer(buf);
    const bytes = buf.length;
    let json = null;
    if (/\.json$/i.test(es.file)) {
      try {
        json = JSON.parse(buf.toString('utf8'));
      } catch (e) {
        fatal(`evidence 不是合法 JSON: ${es.file}: ${String(e && e.message ? e.message : e)}`);
      }
    }
    const kind = es.kind || (json ? inferKindFromSchema(json, 'unknown') : 'unknown');
    const derived = json ? deriveEvidenceSummary(json, kind) : { kind, supported: 'none', summary: {}, derivation: {}, issues: [], notes: ['非 JSON 证据，无法派生摘要'] };
    const exitCode = json && json.exit_code !== undefined ? json.exit_code : null;
    const binding = json
      ? {
          git_head: json.git_head ?? null,
          git_branch: json.git_branch ?? null,
          worktree_clean: typeof json.worktree_clean === 'boolean' ? json.worktree_clean : null,
          source_stable: typeof json.source_stable === 'boolean' ? json.source_stable : null,
          source_fingerprint_sha256: json.source_fingerprint_sha256 ?? null,
          git_diff_binary_sha256: json.git_diff_binary_sha256 ?? null,
          untracked_manifest_sha256: json.untracked_manifest_sha256 ?? null,
        }
      : null;
    const base = { key: es.key, file: es.file, kind, claims: es.claims ?? null, sha256, bytes, exit_code: exitCode, summary: derived.summary, summary_supported: derived.supported, derivation: derived.derivation, derivation_issues: derived.issues, binding, mock_signals: json ? collectMockSignals(json, kind) : null };
    if (es.baseline && typeof es.baseline === 'object') base.baseline = es.baseline;
    evidence.push(base);
    if (exitCode !== 0) warnings.push(`evidence ${es.key} exit_code=${exitCode}（非 0）`);
    if (derived.issues.some((i) => i.severity === 'fail')) warnings.push(`evidence ${es.key} 存在明细/摘要不一致: ${derived.issues.filter((i) => i.severity === 'fail').map((i) => i.code).join(', ')}（详见 consistency checker 输出）`);
  }
  if (!evidence.some((e) => e.exit_code !== null)) warnings.push('所有 evidence 均无 exit_code 字段');
  const evidenceAllExitZero = evidence.length > 0 && evidence.every((e) => e.exit_code === 0);

  // 截图目录（实际遍历）
  const screenshots = [];
  for (const sc of screenSpecs) {
    const entry = buildScreenshotEntry(ROOT, sc);
    if (!entry.exists) fatal(`截图目录不存在: ${sc.dir} (key=${sc.key})`);
    if (entry.count === 0) warnings.push(`截图目录为空: ${sc.dir} (key=${sc.key})`);
    screenshots.push(entry);
  }

  // 源码/脚本/报告：统一总行数口径（默认读当前工作树；spec.source_rev 可固定为历史 commit 的 blob，
  // 用于复核 round2 等历史报告的行数声明；round3 最终 manifest 不设置 source_rev，即工作树==code_head）。
  const sourceLineCounts = [];
  for (const file of sourceFiles) {
    const abs = path.join(ROOT, file);
    let buf = null;
    let fromRev = null;
    if (sourceRev) {
      const blob = gitBlobText(ROOT, sourceRev, file);
      if (blob !== null) {
        buf = Buffer.from(blob, 'utf8');
        fromRev = sourceRev;
      } else if (existsSync(abs) && statSync(abs).isFile()) {
        // source_rev 时尚不存在（例如本轮新增的报告/工具）：回退到当前工作树并显式记录。
        buf = readFileSync(abs);
        fromRev = 'worktree-fallback';
      }
    } else if (existsSync(abs) && statSync(abs).isFile()) {
      buf = readFileSync(abs);
    }
    if (!buf) {
      warnings.push(`source_files 不存在: ${file}`);
      sourceLineCounts.push({ file, exists: false, total_lines: null, non_empty_lines: null, bytes: null, sha256: null });
      continue;
    }
    const lines = countTextLines(buf);
    const entry = { file, exists: true, total_lines: lines.total_lines, non_empty_lines: lines.non_empty_lines, bytes: buf.length, sha256: sha256Buffer(buf) };
    if (fromRev) entry.source_rev = fromRev === 'worktree-fallback' ? 'worktree-fallback' : fromRev;
    sourceLineCounts.push(entry);
  }

  // 报告
  let report = null;
  if (reportRel && existsSync(path.join(ROOT, reportRel))) {
    const buf = readFileSync(path.join(ROOT, reportRel));
    report = { path: reportRel, sha256: sha256Buffer(buf), bytes: buf.length };
  } else if (reportRel) {
    warnings.push(`报告尚不存在: ${reportRel}；manifest.report=null（报告写好后重新生成 manifest 并运行 consistency checker）`);
  }

  // 其它 artifact（哈希绑定）
  const extraArtifacts = [];
  for (const a of extraSpecs) {
    const abs = path.join(ROOT, a.file);
    if (!existsSync(abs) || !statSync(abs).isFile()) fatal(`extra_artifacts 文件不存在: ${a.file} (key=${a.key})`);
    const buf = readFileSync(abs);
    extraArtifacts.push({ key: a.key, file: a.file, sha256: sha256Buffer(buf), bytes: buf.length, note: a.note ?? null });
  }

  const ci = normalizeCi(spec.ci, warnings);
  const environment = extractEnvironment(evidence, spec.environment);
  const verification = normalizeVerification(spec.verification, evidence, warnings);
  const openItems = Array.isArray(spec.open_items) ? spec.open_items.slice() : [];

  const headAtGeneration = sourceStart.git_head;
  const codeHead = typeof spec.code_head === 'string' && spec.code_head ? spec.code_head : headAtGeneration;
  if (!/^[0-9a-f]{40}$/.test(String(codeHead || ''))) fatal(`code_head 不是 40 位小写 SHA: ${codeHead}`);
  if (headAtGeneration && codeHead !== headAtGeneration) warnings.push(`spec.code_head=${codeHead} ≠ 生成时 git HEAD ${headAtGeneration}：源码 state 来自 ${headAtGeneration}；unless 工作区是同一提交，evidence 绑定会不一致`);
  let evidenceHead = null;
  let evidenceHeadStatus = 'pending';
  if (spec.evidence_head === null || spec.evidence_head === undefined || spec.evidence_head === 'pending' || spec.evidence_head === '') {
    evidenceHead = null;
    evidenceHeadStatus = 'pending';
  } else if (typeof spec.evidence_head === 'string' && /^[0-9a-f]{40}$/.test(spec.evidence_head)) {
    evidenceHead = spec.evidence_head;
    evidenceHeadStatus = 'declared';
  } else {
    fatal(`spec.evidence_head 必须是 null/'pending' 或 40 位小写 SHA: ${String(spec.evidence_head)}`);
  }

  const sourceEnd = collectSourceState({ cwd: ROOT, exclude: excludeList });
  const sourceStable = sourceStart.source_fingerprint_sha256 === sourceEnd.source_fingerprint_sha256;
  if (!sourceStable) warnings.push('source state 在 manifest 生成期间发生变化（source_start ≠ source_end）；请冻结后重新生成');
  if (!sourceStart.worktree_clean) warnings.push(`源码工作区不干净（tracked_changed=${sourceStart.tracked_changed_files.length}, untracked=${sourceStart.untracked_files.length}）。最终 round3 manifest 必须在提交功能代码与工具后的 clean worktree 上重新生成（证据输出已排除）`);

  const manifest = {
    manifest_schema: 'data2x.frontend-evidence-manifest/v1',
    spec_schema: spec.spec_schema || 'data2x.frontend-evidence-spec/v1',
    round: spec.round || 'round3',
    task: spec.task || null,
    repo: spec.repo || null,
    branch: spec.branch || sourceStart.git_branch || null,
    ...(spec.generatedAt ? { generatedAt: spec.generatedAt } : {}),
    code_head: codeHead,
    evidence_head: evidenceHead,
    evidence_head_status: evidenceHeadStatus,
    evidence_head_note:
      evidenceHeadStatus === 'pending'
        ? '证据/报告尚未提交：evidence_head=null,pending。manifest 在 code_head 的 clean worktree 上生成；提交证据后请在报告中记录 evidence commit SHA（或更新 spec.evidence_head 后重跑 builder/checker）。不得把 code_head 冒充 evidence commit。'
        : `evidence_head=${evidenceHead} 由 spec 声明；应由 consistency checker 验证该 commit 存在且包含所列 evidence/report。`,
    head_at_generation: headAtGeneration,
    source_fingerprint_sha256: sourceStart.source_fingerprint_sha256,
    worktree_clean: sourceStart.worktree_clean,
    source_state: sourceStart.source_state,
    source_stable: sourceStable,
    git_diff_binary_sha256: sourceStart.git_diff_binary_sha256,
    git_diff_bytes: sourceStart.git_diff_bytes,
    untracked_manifest_sha256: sourceStart.untracked_manifest_sha256,
    tracked_changed_files: sourceStart.tracked_changed_files,
    untracked_files: sourceStart.untracked_files,
    evidence_all_exit_zero: evidenceAllExitZero,
    evidence,
    screenshots,
    source_line_counts: sourceLineCounts,
    line_count_definition: LINE_COUNT_DEFINITION,
    line_count_source: sourceRev ? `git:${sourceRev}` : 'worktree',
    report,
    report_claims: reportClaims,
    extra_artifacts: extraArtifacts,
    baseline_exceptions: baselineExceptions,
    ci,
    environment,
    verification,
    open_items: openItems,
    build_warnings: warnings,
    source: stripSource(sourceStart),
  };

  mkdirSync(path.dirname(outAbs), { recursive: true });
  writeFileSync(outAbs, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  console.log(`[build-manifest] wrote ${outRel} (${Buffer.byteLength(JSON.stringify(manifest, null, 2) + '\n', 'utf8')} bytes)`);
  console.log(`  round=${manifest.round} code_head=${manifest.code_head} evidence_head=${manifest.evidence_head ?? 'pending'} worktree_clean=${manifest.worktree_clean} source_stable=${manifest.source_stable}`);
  console.log(`  evidence=${evidence.length} screenshots=${screenshots.reduce((n, s) => n + s.count, 0)} line_count_files=${sourceLineCounts.length} report=${report ? report.path : 'MISSING'} report_claims=${reportClaims.length}`);
  if (warnings.length) {
    console.log(`  warnings (${warnings.length}):`);
    for (const w of warnings) console.log(`    - ${w}`);
  }
  if (args.strict) {
    const strictErrors = [];
    if (!manifest.worktree_clean) strictErrors.push('worktree_clean=false');
    if (!manifest.source_stable) strictErrors.push('source_stable=false');
    if (!report) strictErrors.push('report missing');
    for (const e of evidence) {
      if (e.binding?.git_head !== manifest.code_head) strictErrors.push(`${e.key}: git_head ${e.binding?.git_head} != code_head`);
      if (e.binding?.source_fingerprint_sha256 !== manifest.source_fingerprint_sha256) strictErrors.push(`${e.key}: source_fingerprint mismatch`);
      if (e.binding?.worktree_clean !== true) strictErrors.push(`${e.key}: evidence worktree_clean != true`);
      if (e.summary_supported === 'none') strictErrors.push(`${e.key}: summary not derivable`);
    }
    if (reportClaims.length === 0) strictErrors.push('report_claims empty');
    if (strictErrors.length) {
      console.error(`[build-manifest] --strict failed (${strictErrors.length}):`);
      for (const x of strictErrors) console.error(`    - ${x}`);
      process.exit(2);
    }
  }
}

main();
