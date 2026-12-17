/**
 * Round7 严格 manifest 生成实现（v3；由 scripts/build_frontend_evidence_manifest.mjs 在 round7 spec 时调用）。
 * 相对 Round4：producer 与 validator 分开记录（producer 字段来自 evidence JSON / producer runlog；validator 来自
 * 独立的 validator runlog）；不再用 validator exit 0 填 producer 结果；缺 producer runlog → blocked；
 * head_at_generation 必须是真实 commit 且满足 code_head → evidence_head → head_at_generation → HEAD 的 ancestry；
 * report_commit 可回填（首次交付 report 的 commit）；mock 分类必须写入 evidence JSON 并通过核对。
 *
 * 关键差异（相对 round3）：
 *   - 源码 state / code_head / source_fingerprint 来自 runlog（真实证据执行时采集），不是生成 manifest 时的 HEAD；
 *     因此可以在证据 commit (evidence_head) 之后生成最终 manifest，同时保持 source 绑定仍是 code_head 的 clean state。
 *   - 每项 evidence 的 status/exit_code/started_at/finished_at/command 来自 runlog 的真实执行记录；evidence JSON 只提供明细/摘要。
 *   - 每项 evidence 记录 data_source(real|mock|mixed)、environment_id、code_head、source_fingerprint_sha256、declared_only。
 *   - 不写 evidence_all_exit_zero（由 checker 根据真实 exit_code 计算；manifest 声明与真实不符会被 checker 判失败）。
 *   - 最终 evidence_head 必须非空；未提交时 builder 仍可生成 draft（evidence_head=null/pending），但 strict checker 会失败。
 */
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  EVIDENCE_OUTPUT_EXCLUDES,
  EMPTY_SHA256,
  LINE_COUNT_DEFINITION,
  buildScreenshotEntry,
  collectSourceState,
  countTextLines,
  deriveEvidenceSummary,
  fmtVal,
  gitBlobText,
  gitShowSha256,
  gitTry,
  deepEqual,
  repoRel,
  sha256Buffer,
  sha256Text,
  stableStringify,
  gitCommitExists,
  gitIsAncestor,
} from './lib/evidence-common.mjs';
import {
  environmentIdentity,
  readClaimsSidecar,
  strictSourceExcludes,
} from './round4_lib.mjs';
import {
  ROUND7_MANIFEST_SCHEMA,
  ROUND7_SPEC_SCHEMA,
  ROUND7_RUNLOG_SCHEMA,
  ROUND7_EVIDENCE_SCHEMA,
  VALID_DATA_SOURCES,
  analyzeHeadFix,
  gitCurrentBranch,
  gitHead,
  isRound7Spec,
  round7Paths,
  branchesContaining,
  remoteRefsContaining,
} from './round7_lib.mjs';
import { validateMockSignals } from './round7_mock_signals.mjs';

function fatal(message) {
  console.error(`[build-manifest/round7] ERROR: ${message}`);
  process.exit(1);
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
  if (s.startsWith('data2x.frontend-jobs-cursor-round')) return 'jobs_cursor';
  if (s.startsWith('data2x.frontend-jobs-virtual-round5') || s.startsWith('data2x.frontend-jobs-virtual-round7')) return 'jobs_virtual';
  if (s.startsWith('data2x.frontend-runs-virtual-round5') || s.startsWith('data2x.frontend-runs-virtual-round7')) return 'runs_virtual';
  if (s.startsWith('data2x.frontend-runs-inp-round5') || s.startsWith('data2x.frontend-runs-inp-round7')) return 'runs_inp';
  if (s.startsWith('data2x.frontend-jobs-inp-round7')) return 'jobs_inp';
  if (s.startsWith('data2x.frontend-jobs-ime-round7')) return 'jobs_ime';
  if (s.startsWith('data2x.frontend-runs-pipeline-round7')) return 'runs_pipeline';
  if (s.startsWith('data2x.frontend-perf-round5') || s.startsWith('data2x.frontend-perf-round7')) return 'jobs_perf';
  if (s.startsWith('data2x.doris-round5') || s.startsWith('data2x.doris-round7')) return 'doris';
  if (s.startsWith('data2x.round5.blocked-evidence') || s.startsWith('data2x.round5.failed-evidence') || s.startsWith('data2x.round7.blocked-evidence') || s.startsWith('data2x.round7.failed-evidence')) return 'blocked';
  if (s.startsWith('data2x.round5.skipped-evidence') || s.startsWith('data2x.round7.skipped-evidence')) return 'skipped';
  if (s.startsWith('data2x.frontend-jobs-perf-round4')) return 'jobs_perf';
  if (s.startsWith('data2x.frontend-jobform-perf-round4')) return 'jobform_perf';
  if (s.startsWith('data2x.frontend-runs-virtual-round4')) return 'runs_virtual';
  if (s.startsWith('data2x.doris-round4-evidence')) return 'doris';
  if (s.startsWith('data2x.round4.blocked-evidence')) return 'blocked';
  if (s.startsWith('data2x.round4.skipped-evidence')) return 'skipped';
  return fallback;
}

function resolveRel(root, target, label) {
  if (typeof target !== 'string' || !target.trim()) fatal(`${label} 必须是非空字符串`);
  const rel = repoRel(target, root);
  if (!rel) fatal(`${label} 必须位于仓库内: ${target}`);
  return rel;
}

function sha256FileRel(root, rel) {
  const abs = path.join(root, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  const buf = readFileSync(abs);
  return { bytes: buf.length, sha256: sha256Buffer(buf) };
}

function collectDeclaredOnly(json, derived) {
  const out = [];
  const seen = new Set();
  for (const [field, how] of Object.entries(derived.derivation || {})) {
    if (String(how).startsWith('declared')) {
      seen.add(field);
      out.push({ field, value: derived.summary[field] ?? null, reason: String(how) });
    }
  }
  const declaredSummary = json && json.summary && typeof json.summary === 'object' && !Array.isArray(json.summary) ? json.summary : {};
  for (const [field, value] of Object.entries(declaredSummary)) {
    if (seen.has(field)) continue;
    if (field in derived.summary) continue;
    seen.add(field);
    out.push({ field, value, reason: 'checker 未独立重算该 summary 字段（declared_only；不得当作已重算）' });
  }
  return out;
}

function extractEnvironment(evidence) {
  const first = (fn) => {
    for (const e of evidence) {
      const env = e._json?.environment;
      if (!env || typeof env !== 'object') continue;
      const v = fn(env);
      if (v !== undefined && v !== null) return v;
    }
    return null;
  };
  const uniq = (arr) => [...new Set(arr.filter((v) => typeof v === 'string' && v))].sort();
  const browsers = uniq(evidence.map((e) => {
    const b = e._json?.environment?.browser;
    if (!b) return null;
    return typeof b === 'string' ? b : [b.name || '', b.version || ''].join(' ').trim() || null;
  }));
  const perEvidence = {};
  for (const e of evidence) {
    perEvidence[e.key] = {
      environment_id: e.environment_id,
      environment_source: e.environment_source,
      summary: e.environment_summary,
    };
  }
  return {
    node: first((env) => env.node),
    npm: first((env) => env.npm),
    playwright: uniq(evidence.map((e) => (typeof e._json?.environment?.playwright === 'object' ? e._json.environment.playwright?.version : e._json?.environment?.playwright))),
    browsers,
    edge: browsers.find((b) => /edge/i.test(b)) ?? null,
    os: first((env) => env.os),
    timezone: first((env) => env.timezone),
    locale: first((env) => env.locale),
    per_evidence: perEvidence,
  };
}

function normalizeCi(specCi, root, warnings) {
  const inp = specCi && typeof specCi === 'object' ? specCi : {};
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
    const rel = repoRel(inp.workflow_file_pending, root);
    if (rel) {
      out.workflow_file_pending = rel;
      const abs = path.join(root, rel);
      if (existsSync(abs)) {
        out.workflow_file_pending_exists = true;
        out.workflow_file_pending_sha256 = sha256Buffer(readFileSync(abs));
      } else {
        out.workflow_file_pending_exists = false;
        warnings.push(`ci.workflow_file_pending 不存在: ${rel}`);
      }
    }
  }
  if (out.status === 'not_declared') warnings.push('spec.ci 未提供：manifest 记录 status=not_declared（不推断运行状态）');
  return out;
}

export function buildRound7Manifest({ ROOT, spec, specPath, args = {} }) {
  if (!isRound7Spec(spec)) fatal('不是 round7 严格 spec');
  const warnings = [];
  const paths = round7Paths(spec, args);
  const runlogRel = resolveRel(ROOT, typeof args.runlog === 'string' ? args.runlog : paths.runlog, 'runlog');
  const outRel = resolveRel(ROOT, typeof args.out === 'string' ? args.out : paths.manifest, 'out');
  const reportRel = spec.report && typeof spec.report === 'object' ? resolveRel(ROOT, paths.report, 'report') : spec.report ? resolveRel(ROOT, spec.report, 'report') : resolveRel(ROOT, paths.report, 'report');
  const claimsRaw = args['claims-out'] ?? args.claimsOut ?? (spec.report && typeof spec.report === 'object' ? spec.report.claims_file : null) ?? spec.report_claims_file ?? null;
  const claimsRel = claimsRaw ? resolveRel(ROOT, claimsRaw, 'report claims file') : null;

  // ---------- runlog ----------
  const runlogAbs = path.join(ROOT, runlogRel);
  if (!existsSync(runlogAbs)) {
    // 缺原始 producer runlog：绝不猜 exit_code=0 / passed；生成全 blocked 的 manifest 交 checker 判定（checker 会失败）。
    return buildMissingRunlogManifest({ ROOT, spec, specPath, args, paths, outRel, reportRel, claimsRel, runlogRel, warnings });
  }
  let runlog;
  try {
    runlog = JSON.parse(readFileSync(runlogAbs, 'utf8'));
  } catch (e) {
    fatal(`runlog 不是合法 JSON: ${runlogRel}: ${String(e && e.message ? e.message : e)}`);
  }
  if (!runlog || runlog.runlog_schema !== ROUND7_RUNLOG_SCHEMA) fatal(`runlog schema 不匹配: ${runlogRel} (${runlog && runlog.runlog_schema})`);
  const runlogBytes = readFileSync(runlogAbs);
  const runlogInfo = { path: runlogRel, sha256: sha256Buffer(runlogBytes), bytes: runlogBytes.length, generatedAt: runlog.generatedAt ?? null, started_at: runlog.started_at ?? null, finished_at: runlog.finished_at ?? null, code_head: runlog.code_head ?? null, source_fingerprint_sha256: runlog.source_fingerprint_sha256 ?? null, worktree_clean: runlog.worktree_clean ?? null, source_stable: runlog.source_stable ?? null, producer_runs: Array.isArray(runlog.producer_runs) ? runlog.producer_runs.length : 0, validator_runs: Array.isArray(runlog.validator_runs) ? runlog.validator_runs.length : 0 };
  const codeHead = spec.code_head || runlog.code_head;
  if (!/^[0-9a-f]{40}$/.test(String(codeHead || ''))) fatal(`code_head 非法: ${JSON.stringify(codeHead)}`);
  if (runlog.code_head !== codeHead) fatal(`runlog.code_head=${runlog.code_head} ≠ spec/manifest code_head=${codeHead}`);
  if (runlog.worktree_clean !== true) warnings.push(`runlog.worktree_clean=${runlog.worktree_clean}（证据执行时工作区不干净；strict checker 会失败，请提交源码/工具后重跑证据）`);
  if (runlog.source_stable !== true) warnings.push('runlog.source_stable=false（证据执行期间源码发生变化；必须冻结后重跑）');
  const sourceFp = runlog.source_fingerprint_sha256;
  if (!/^[0-9a-f]{64}$/.test(String(sourceFp || ''))) fatal('runlog.source_fingerprint_sha256 非法');
  // fingerprint 公式校验
  const fpFormula = sha256Text([runlog.code_head || '', runlog.git_diff_binary_sha256 || '', runlog.untracked_manifest_sha256 || ''].join('\n'));
  if (fpFormula !== sourceFp) warnings.push(`runlog source fingerprint 与公式重算不一致（${sourceFp} ≠ ${fpFormula}）`);
  const producerByKey = new Map((Array.isArray(runlog.producer_runs) ? runlog.producer_runs : []).map((r) => [r.key, r]));
  const validatorByKey = new Map((Array.isArray(runlog.validator_runs) ? runlog.validator_runs : []).map((r) => [r.key, r]));

  // ---------- spec evidence ----------
  const rawEvidence = Array.isArray(spec.evidence) ? spec.evidence : spec.evidence && typeof spec.evidence === 'object' ? Object.entries(spec.evidence).map(([key, v]) => ({ key, ...(v || {}) })) : [];
  if (!rawEvidence.length) fatal('spec.evidence 为空');
  const evSpecs = rawEvidence.map((e, idx) => {
    if (!e || typeof e !== 'object') fatal(`spec.evidence[${idx}] 必须是对象`);
    const key = String(e.key || '').trim();
    if (!key) fatal(`spec.evidence[${idx}].key 缺失`);
    const file = resolveRel(ROOT, e.file, `spec.evidence[${idx}].file`);
    if (!VALID_DATA_SOURCES.includes(e.data_source)) fatal(`evidence ${key} 缺少合法 data_source（real|mock|mixed）: ${JSON.stringify(e.data_source)}`);
    return { ...e, key, file };
  });
  evSpecs.sort((a, b) => a.key.localeCompare(b.key));
  const seenKeys = new Set();
  for (const e of evSpecs) {
    if (seenKeys.has(e.key)) fatal(`spec.evidence key 重复: ${e.key}`);
    seenKeys.add(e.key);
  }

  // ---------- evidence entries ----------
  const evidence = [];
  for (const es of evSpecs) {
    const run = producerByKey.get(es.key) || null;
    const val = validatorByKey.get(es.key) || null;
    const abs = path.join(ROOT, es.file);
    let json = null, sha = null, bytes = null, parseError = null;
    if (existsSync(abs) && statSync(abs).isFile()) {
      const buf = readFileSync(abs);
      sha = sha256Buffer(buf);
      bytes = buf.length;
      try { json = JSON.parse(buf.toString('utf8')); } catch (e) { parseError = String(e && e.message ? e.message : e); }
    }
    const kind = es.kind || (json ? inferKindFromSchema(json, 'unknown') : 'unknown');
    const producer = json ? {
      status: json.status ?? null,
      exit_code: json.exit_code ?? null,
      started_at: json.started_at ?? null,
      finished_at: json.finished_at ?? null,
      command: json.command ?? null,
      code_head: json.code_head ?? null,
      source_fingerprint_sha256: json.source_fingerprint_sha256 ?? null,
      data_source: json.data_source ?? null,
      environment_id: json.environment_id ?? null,
    } : null;
    const validatorObj = val ? {
      status: val.validator_status ?? null,
      exit_code: val.validator_exit_code ?? null,
      started_at: val.validator_started_at ?? null,
      finished_at: val.validator_finished_at ?? null,
      command: val.validator_command ?? null,
      command_display: val.validator_command_display ?? null,
      duration_ms: val.validator_duration_ms ?? null,
      error: val.error ?? null,
      reason: val.reason ?? null,
      evidence_sha256: val.evidence_sha256 ?? null,
    } : null;
    // 整体状态由 producer + validator 独立决定；validator exit 0 绝不覆盖 producer 结果。
    let overall = 'blocked';
    let reason = null;
    let nextAction = null;
    if (!run) {
      overall = 'blocked';
      reason = 'producer runlog missing：缺 producer 实际运行记录（producer 未执行/原始 runlog 缺失）→ blocked，不得猜 exit_code=0';
      nextAction = es.next_action || '先运行 scripts/round7_run_evidence.mjs --phase=producer 生成真实 producer runlog，再运行 --phase=validate 与 builder';
    } else if (run.status === 'skipped') { overall = 'skipped'; reason = run.reason || 'producer skipped'; }
    else if (run.status === 'blocked') { overall = 'blocked'; reason = run.reason || 'producer blocked'; }
    else if (run.status === 'failed') { overall = 'failed'; reason = run.reason || `producer exit_code=${run.exit_code}`; }
    else if (run.status === 'passed') {
      if (!validatorObj) { overall = 'blocked'; reason = 'validator runlog missing：producer passed 但 validator 未独立运行 → 不得 passed'; nextAction = es.next_action || '运行 round7_run_evidence.mjs --phase=validate'; }
      else if (validatorObj.status === 'passed' && validatorObj.exit_code === 0) overall = 'passed';
      else if (validatorObj.status === 'blocked') { overall = 'blocked'; reason = validatorObj.reason || 'validator blocked'; }
      else { overall = 'failed'; reason = validatorObj.reason || `validator exit_code=${validatorObj.exit_code}`; }
    } else { overall = 'failed'; reason = 'producer runlog status 非法'; }
    if (overall !== 'passed' && !nextAction) nextAction = es.next_action || run?.next_action || (overall === 'blocked' ? '补齐 producer/validator 运行记录并重跑' : null);
    const skipDerive = !json || (overall === 'blocked' || overall === 'skipped') && (
      String(json.audit_schema || '').startsWith('data2x.round7.blocked-evidence') ||
      String(json.audit_schema || '').startsWith('data2x.round7.skipped-evidence') ||
      String(json.audit_schema || '').startsWith('data2x.round7.failed-evidence') ||
      !run
    );
    let derived;
    if (skipDerive) derived = { kind, supported: 'not_applicable', summary: null, derivation: {}, issues: [], notes: ['blocked/skipped 或无 producer runlog：summary=null（不伪造通过）'] };
    else derived = deriveEvidenceSummary(json, kind);
    const declaredOnly = skipDerive ? [] : collectDeclaredOnly(json, derived);
    if (Array.isArray(es.declared_only)) {
      for (const f of es.declared_only) if (typeof f === 'string' && !declaredOnly.some((d) => d.field === f)) declaredOnly.push({ field: f, value: json?.summary?.[f] ?? null, reason: 'spec.declared_only 显式声明' });
    }
    const mockIssues = json ? validateMockSignals(json) : [{ severity: 'fail', code: 'evidence-missing', message: `evidence 文件不存在: ${es.file}` }];
    for (const it of mockIssues) if (it.severity === 'fail') warnings.push(`evidence ${es.key} mock signal 核对失败（${it.code}）: ${it.message}`);
    const envId = json ? environmentIdentity(json, runlog.runner_environment) : null;
    const entry = {
      key: es.key,
      file: es.file,
      kind,
      sha256: sha,
      bytes,
      status: overall,
      producer_status: run ? run.status : null,
      producer_exit_code: run ? (run.exit_code ?? null) : null,
      validator_status: validatorObj ? validatorObj.status : null,
      validator_exit_code: validatorObj ? validatorObj.exit_code : null,
      exit_code: run ? (run.exit_code ?? null) : null,
      reason: reason ?? null,
      next_action: nextAction ?? null,
      attempt_exit_code: run?.attempt_exit_code ?? null,
      error: run?.error ?? null,
      started_at: run?.started_at ?? null,
      finished_at: run?.finished_at ?? null,
      duration_ms: run?.duration_ms ?? null,
      command: run?.command_argv ?? run?.command ?? null,
      command_display: run?.command_display ?? null,
      cwd: run?.cwd ?? null,
      validator_started_at: validatorObj ? validatorObj.started_at : null,
      validator_finished_at: validatorObj ? validatorObj.finished_at : null,
      validator_command: validatorObj ? validatorObj.command : null,
      validator_command_display: validatorObj ? validatorObj.command_display : null,
      validator_duration_ms: validatorObj ? validatorObj.duration_ms : null,
      producer,
      validator: validatorObj,
      code_head: run?.code_head ?? json?.code_head ?? null,
      source_fingerprint_sha256: run?.source_fingerprint_sha256 ?? json?.source_fingerprint_sha256 ?? null,
      data_source: json?.data_source ?? es.data_source,
      data_source_note: es.data_source_note ?? null,
      environment_id: json?.environment_id ?? envId?.id ?? null,
      environment_summary: envId?.summary ?? null,
      environment_source: envId?.source ?? null,
      summary: derived.summary,
      summary_supported: derived.supported,
      derivation: derived.derivation,
      declared_only: declaredOnly,
      derivation_issues: derived.issues,
      mock_signals: json?.mock_signals ?? null,
      mock_signal_issues: mockIssues,
      binding: json ? {
        git_head: json.git_head ?? json.code_head ?? null,
        git_branch: json.git_branch ?? null,
        worktree_clean: typeof json.worktree_clean === 'boolean' ? json.worktree_clean : null,
        source_stable: typeof json.source_stable === 'boolean' ? json.source_stable : null,
        source_fingerprint_sha256: json.source_fingerprint_sha256 ?? null,
        git_diff_binary_sha256: json.git_diff_binary_sha256 ?? null,
        untracked_manifest_sha256: json.untracked_manifest_sha256 ?? null,
      } : null,
      payload_projection_sha256: run?.payload_projection_sha256 ?? null,
      raw_evidence_sha256: run?.raw_evidence_sha256 ?? null,
      claims: es.claims ?? null,
      ...(es.baseline && typeof es.baseline === 'object' ? { baseline: es.baseline } : {}),
    };
    if (run && json) {
      const cmpPairs = [
        ['status', json.status, run.status],
        ['exit_code', json.exit_code, run.exit_code],
        ['started_at', json.started_at, run.started_at],
        ['finished_at', json.finished_at, run.finished_at],
        ['command', json.command, run.command_argv ?? run.command ?? null],
        ['code_head', json.code_head, run.code_head],
        ['source_fingerprint_sha256', json.source_fingerprint_sha256, run.source_fingerprint_sha256],
        ['data_source', json.data_source, run.data_source],
        ['environment_id', json.environment_id, run.environment_id],
      ];
      const diffs = cmpPairs.filter(([, a, b]) => !deepEqual(a, b));
      if (diffs.length) warnings.push(`evidence ${es.key} JSON producer 字段与 runlog 不一致: ${diffs.map(([f]) => f).join(',')}`);
      if (run.evidence_sha256 !== sha || run.evidence_bytes !== bytes) warnings.push(`evidence ${es.key} 自 producer runlog 后被修改（runlog=${run.evidence_sha256}/${run.evidence_bytes}, 当前=${sha}/${bytes}）`);
    }
    evidence.push({ ...entry, _json: json });
  }

  // ---------- screenshots ----------
  const rawScreens = Array.isArray(spec.screenshots) ? spec.screenshots : [];
  const screenSpecs = rawScreens.map((s, i) => {
    if (!s || typeof s !== 'object' || !s.key || !s.dir) fatal(`spec.screenshots[${i}] 需要 {key, dir, recursive?}`);
    return { ...s, key: String(s.key), dir: resolveRel(ROOT, s.dir, `spec.screenshots[${i}].dir`) };
  }).sort((a, b) => a.key.localeCompare(b.key));
  const screenshots = [];
  for (const sc of screenSpecs) {
    const entry = buildScreenshotEntry(ROOT, sc);
    if (!entry.exists) fatal(`截图目录不存在: ${sc.dir}（key=${sc.key}）`);
    if (entry.count === 0) warnings.push(`截图目录为空: ${sc.dir}`);
    screenshots.push({ ...entry, note: sc.note ?? null });
  }
  if (!screenshots.length) warnings.push('spec.screenshots 为空：manifest screenshots=[]；报告截图数为 0');

  // ---------- source/test/baseline line counts ----------
  const srcSet = new Set((Array.isArray(spec.source_files) ? spec.source_files : []).map((f) => resolveRel(ROOT, f, 'spec.source_files[]')));
  if (reportRel) srcSet.add(reportRel);
  // 报告 claims 的 file 会自动加入 source_line_counts（兼容 report_claims 独立于 sidecar 的情况）
  const rawClaims = [];
  if (spec.report && typeof spec.report === 'object' && Array.isArray(spec.report.claims)) rawClaims.push(...spec.report.claims);
  if (Array.isArray(spec.report_claims)) rawClaims.push(...spec.report_claims);
  let claimsSidecar = null;
  if (claimsRel) {
    claimsSidecar = readClaimsSidecar(ROOT, claimsRel);
    if (claimsSidecar && Array.isArray(claimsSidecar.claims) && rawClaims.length === 0) rawClaims.push(...claimsSidecar.claims);
  } else if (spec.report && typeof spec.report === 'object' && spec.report.claims_file) {
    const rel = resolveRel(ROOT, spec.report.claims_file, 'report.claims_file');
    claimsSidecar = readClaimsSidecar(ROOT, rel);
    if (claimsSidecar && Array.isArray(claimsSidecar.claims) && rawClaims.length === 0) rawClaims.push(...claimsSidecar.claims);
  }
  for (const c of rawClaims) if (c && typeof c.file === 'string') srcSet.add(resolveRel(ROOT, c.file, 'report claim file'));
  const sourceFiles = [...srcSet].sort();

  const readCount = (file, fromRev) => {
    if (fromRev) {
      const blob = gitBlobText(ROOT, fromRev, file);
      if (blob !== null) return { buf: Buffer.from(blob, 'utf8'), source_rev: fromRev };
    }
    const abs = path.join(ROOT, file);
    if (existsSync(abs) && statSync(abs).isFile()) return { buf: readFileSync(abs), source_rev: fromRev ? 'worktree-fallback' : null };
    return null;
  };
  const sourceLineCounts = [];
  for (const file of sourceFiles) {
    const r = readCount(file, null);
    if (!r) {
      warnings.push(`source_files 不存在: ${file}`);
      sourceLineCounts.push({ file, exists: false, total_lines: null, non_empty_lines: null, bytes: null, sha256: null });
      continue;
    }
    const lines = countTextLines(r.buf);
    sourceLineCounts.push({ file, exists: true, total_lines: lines.total_lines, non_empty_lines: lines.non_empty_lines, bytes: r.buf.length, sha256: sha256Buffer(r.buf) });
  }

  // baseline（前后文件规模）：spec.baseline_head + baseline_files（默认 source_files 中在 baseline 存在的）
  let baselineHead = null;
  let baselineLineCounts = null;
  if (spec.baseline_head) {
    const rr = gitTry(ROOT, ['rev-parse', '--verify', `${spec.baseline_head}^{commit}`]);
    if (!rr.ok) warnings.push(`spec.baseline_head 无法解析: ${spec.baseline_head}`);
    else {
      baselineHead = rr.out.trim();
      const files = (Array.isArray(spec.baseline_files) ? spec.baseline_files : sourceFiles).map((f) => resolveRel(ROOT, f, 'baseline_files[]')).sort();
      baselineLineCounts = [];
      for (const file of files) {
        const blob = gitBlobText(ROOT, baselineHead, file);
        if (blob === null) {
          baselineLineCounts.push({ file, exists: false, total_lines: null, non_empty_lines: null, bytes: null, sha256: null });
          continue;
        }
        const buf = Buffer.from(blob, 'utf8');
        const lines = countTextLines(buf);
        baselineLineCounts.push({ file, exists: true, total_lines: lines.total_lines, non_empty_lines: lines.non_empty_lines, bytes: buf.length, sha256: sha256Buffer(buf) });
      }
    }
  }

  // test files：显式 spec.test_files ∪ baseline..code_head 间新增/修改的测试文件（spec.test_files_from_git_diff）
  const testSet = new Set((Array.isArray(spec.test_files) ? spec.test_files : []).map((f) => resolveRel(ROOT, f, 'spec.test_files[]')));
  let testDiffInfo = null;
  if (spec.test_files_from_git_diff) {
    const cfg = typeof spec.test_files_from_git_diff === 'object' ? spec.test_files_from_git_diff : {};
    const baseRef = cfg.baseline_head || spec.baseline_head || spec.baseline;
    if (baseRef) {
      const rr = gitTry(ROOT, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
      if (!rr.ok) warnings.push(`test_files_from_git_diff.baseline_head 无法解析: ${baseRef}`);
      else {
        const d = gitTry(ROOT, ['-c', 'core.quotepath=false', 'diff', '--name-only', rr.out.trim(), codeHead, '--']);
        if (d.ok) {
          const pat = cfg.patterns ? new RegExp(cfg.patterns, 'i') : /(\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$)|((^|\/)__tests__\/)|(^scripts\/.*(selftest|test).*\.mjs$)/i;
          const list = d.out.split('\n').map((s) => s.trim()).filter(Boolean).filter((f) => pat.test(f));
          for (const f of list) testSet.add(f);
          testDiffInfo = { baseline_head: rr.out.trim(), code_head: codeHead, matched: list.length };
        }
      }
    }
  }
  const testFiles = [];
  for (const file of [...testSet].sort()) {
    const r = readCount(file, null);
    if (!r) {
      warnings.push(`test_files 不存在: ${file}`);
      testFiles.push({ file, exists: false, sha256: null, bytes: null, total_lines: null });
      continue;
    }
    const lines = countTextLines(r.buf);
    testFiles.push({ file, exists: true, sha256: sha256Buffer(r.buf), bytes: r.buf.length, total_lines: lines.total_lines });
  }
  if (!testFiles.length) warnings.push('test_files 为空：严格 checker 会失败（需 spec.test_files 或 test_files_from_git_diff.baseline_head）');

  // ---------- report / claims ----------
  let report = null;
  if (existsSync(path.join(ROOT, reportRel))) {
    const b = readFileSync(path.join(ROOT, reportRel));
    report = { path: reportRel, sha256: sha256Buffer(b), bytes: b.length };
  } else {
    warnings.push(`报告尚不存在: ${reportRel}；manifest.report=null（先 build manifest draft → build report → 重建 manifest → checker）`);
  }
  if (claimsSidecar && report && claimsSidecar.report && claimsSidecar.report.sha256 && claimsSidecar.report.sha256 !== report.sha256) {
    warnings.push('report claims sidecar 的 report.sha256 与当前报告不一致（报告可能在 sidecar 生成后被修改）；请重新运行 build_round7_report.mjs');
  }
  const reportClaims = rawClaims.map((c, i) => {
    if (!c || typeof c !== 'object') fatal(`report claim[${i}] 必须是对象`);
    if (typeof c.file !== 'string' || !c.file) fatal(`report claim[${i}].file 缺失`);
    if (typeof c.text !== 'string' || !c.text) fatal(`report claim[${i}].text 缺失`);
    if (typeof c.value !== 'number' || !Number.isFinite(c.value)) fatal(`report claim[${i}].value 必须是数字`);
    return {
      id: c.id ?? `claim-${i + 1}`,
      file: resolveRel(ROOT, c.file, `report claim[${i}].file`),
      text: c.text,
      value: c.value,
      report: c.report ? resolveRel(ROOT, c.report, `report claim[${i}].report`) : reportRel,
      note: c.note ?? null,
    };
  });

  // ---------- extra artifacts / baseline exceptions / evidence paths ----------
  const extraArtifacts = (Array.isArray(spec.extra_artifacts) ? spec.extra_artifacts : []).map((a, i) => {
    if (!a || typeof a !== 'object' || !a.key || !a.file) fatal(`spec.extra_artifacts[${i}] 需要 {key, file}`);
    const file = resolveRel(ROOT, a.file, `spec.extra_artifacts[${i}].file`);
    const abs = path.join(ROOT, file);
    if (!existsSync(abs) || !statSync(abs).isFile()) fatal(`extra_artifacts 文件不存在: ${file} (key=${a.key})`);
    const buf = readFileSync(abs);
    return { key: String(a.key), file, sha256: sha256Buffer(buf), bytes: buf.length, note: a.note ?? null };
  }).sort((a, b) => a.key.localeCompare(b.key));
  const baselineExceptions = (Array.isArray(spec.baseline_exceptions) ? spec.baseline_exceptions : []).map((b, i) => {
    if (!b || typeof b !== 'object' || !b.reason || typeof b.reason !== 'string') fatal(`spec.baseline_exceptions[${i}] 需要 reason`);
    return { git_head: b.git_head ?? null, source_fingerprint_sha256: b.source_fingerprint_sha256 ?? null, worktree_clean: typeof b.worktree_clean === 'boolean' ? b.worktree_clean : null, reason: b.reason };
  });
  const evidencePaths = (Array.isArray(spec.evidence_paths) ? spec.evidence_paths : []).map((p) => resolveRel(ROOT, p, 'spec.evidence_paths[]'));

  // ---------- ci / environment / verification ----------
  const ci = normalizeCi(spec.ci, ROOT, warnings);
  const environment = { ...extractEnvironment(evidence), ...(spec.environment && typeof spec.environment === 'object' ? spec.environment : {}) };
  for (const e of evidence) delete e._json;
  const explicitVer = spec.verification && typeof spec.verification === 'object' ? spec.verification : {};
  const explicitCls = explicitVer.classifications && typeof explicitVer.classifications === 'object' ? explicitVer.classifications : {};
  const classifications = {};
  for (const e of evidence) {
    const ex = explicitCls[e.key];
    if (ex && typeof ex === 'object') {
      classifications[e.key] = {
        class: typeof ex.class === 'string' ? ex.class : typeof ex.kind === 'string' ? ex.kind : e.data_source,
        mocked: typeof ex.mocked === 'boolean' ? ex.mocked : e.data_source !== 'real',
        real: typeof ex.real === 'boolean' ? ex.real : e.data_source === 'real',
        note: ex.note ?? e.data_source_note ?? null,
      };
    } else if (typeof ex === 'string') {
      classifications[e.key] = { class: ex, mocked: e.data_source !== 'real', real: e.data_source === 'real', note: e.data_source_note ?? null };
    } else {
      classifications[e.key] = { class: e.data_source, mocked: e.data_source !== 'real', real: e.data_source === 'real', note: e.data_source_note ?? null };
    }
  }
  const verification = {
    classifications,
    real_environment_verified: explicitVer.real_environment_verified === true,
    not_verified: Array.isArray(explicitVer.not_verified) ? explicitVer.not_verified.slice() : [],
    external_evidence: Array.isArray(explicitVer.external_evidence) ? explicitVer.external_evidence.slice() : [],
    note: explicitVer.note ?? null,
  };
  if (verification.real_environment_verified === true && !verification.external_evidence.length) warnings.push('verification.real_environment_verified=true 但 external_evidence 为空');
  const openItems = Array.isArray(spec.open_items) ? spec.open_items.slice() : [];

  // ---------- evidence_head ----------
  const headArg = args['evidence-head'] ?? args.evidenceHead ?? spec.evidence_head ?? null;
  let evidenceHead = null;
  let evidenceHeadStatus = 'pending';
  if (headArg === null || headArg === undefined || headArg === '' || headArg === 'pending') {
    evidenceHead = null;
    evidenceHeadStatus = 'pending';
    warnings.push('evidence_head=null/pending（draft）：round7 strict checker 要求 evidence_head 为真实 commit SHA；请提交证据 commit 后用 --evidence-head=<sha> 重新生成本 manifest');
  } else if (typeof headArg === 'string' && /^[0-9a-f]{40}$/.test(headArg)) {
    evidenceHead = headArg;
    evidenceHeadStatus = 'declared';
    if (!gitCommitExists(ROOT, evidenceHead)) fatal(`evidence_head=${evidenceHead} 在仓库对象库中不存在（git cat-file -e <sha>^{commit} 失败）；不能生成不可复核的 manifest`);
    if (codeHead && !gitIsAncestor(ROOT, codeHead, evidenceHead)) fatal(`evidence_head=${evidenceHead} 不是 code_head=${codeHead} 的后代；code_head → evidence_head 关系非法`);
  } else fatal(`evidence_head 必须是 null/pending 或 40 位小写 SHA: ${JSON.stringify(headArg)}`);

  // ---------- 当前 checkout 与 runlog 的关系（generation metadata；不改 source 绑定） ----------
  const excludeForLive = strictSourceExcludes([...(Array.isArray(spec.exclude) ? spec.exclude : []), specPath, runlogRel, outRel, paths.consistency, reportRel, claimsRel, ...evidencePaths].filter(Boolean));
  const live = collectSourceState({ cwd: ROOT, exclude: excludeForLive });
  const branch = spec.branch || runlog.branch || runlog.source?.git_branch || live.git_branch || null;
  const headAtGeneration = live.git_head;
  if (!headAtGeneration || !gitCommitExists(ROOT, headAtGeneration)) fatal(`head_at_generation=${fmtVal(headAtGeneration)} 在仓库对象库中不存在；refuse to write unresolved SHA`);
  if (codeHead && !gitIsAncestor(ROOT, codeHead, headAtGeneration)) fatal(`head_at_generation=${headAtGeneration} 不是 code_head=${codeHead} 的后代/相等；ancestry 非法`);
  if (evidenceHead && !gitIsAncestor(ROOT, evidenceHead, headAtGeneration)) fatal(`head_at_generation=${headAtGeneration} 不是 evidence_head=${evidenceHead} 的后代/相等；请先提交证据/报告或改用正确 HEAD`);
  const generationBranch = gitCurrentBranch(ROOT);
  if (branch && generationBranch && branch !== generationBranch) fatal(`manifest.branch=${branch} ≠ 当前分支=${generationBranch}；请切回 main 或修正 spec.branch`);
  const remoteContainsGen = remoteRefsContaining(ROOT, headAtGeneration);
  if (args['require-remote'] === true && !remoteContainsGen.some((r) => r.endsWith('/' + (branch || 'main')))) fatal(`--require-remote：远端 ${branch || 'main'} 尚未包含 head_at_generation=${headAtGeneration}（请先 push 再生成）`);
  const headAtGenerationRole = evidenceHead && headAtGeneration === evidenceHead ? 'evidence_head' : codeHead && headAtGeneration === codeHead ? 'code_head' : evidenceHead ? 'post_evidence_generation_head' : 'draft_generation_head';
  const headAtGenerationAncestry = {
    code_head_ancestor: gitIsAncestor(ROOT, codeHead, headAtGeneration),
    evidence_head_ancestor: evidenceHead ? gitIsAncestor(ROOT, evidenceHead, headAtGeneration) : null,
    is_current_head: true,
    current_head: live.git_head,
    branch: generationBranch,
    branch_contains: branchesContaining(ROOT, headAtGeneration).includes(`refs/heads/${branch || generationBranch}`),
    remote_refs_containing: remoteContainsGen,
  };
  // ---------- report commit（首次交付 report/manifest 的 commit；可在后续提交回填） ----------
  const reportCommitArg = args['report-commit'] ?? args.reportCommit ?? spec.report_commit ?? null;
  let reportCommit = null;
  let reportCommitInfo = null;
  if (reportCommitArg !== null && reportCommitArg !== undefined && reportCommitArg !== '') {
    if (typeof reportCommitArg !== 'string' || !/^[0-9a-f]{40}$/.test(reportCommitArg)) fatal(`report_commit 非法（需 40 位小写 SHA）: ${JSON.stringify(reportCommitArg)}`);
    if (!gitCommitExists(ROOT, reportCommitArg)) fatal(`report_commit=${reportCommitArg} 在仓库对象库中不存在`);
    if (evidenceHead && !gitIsAncestor(ROOT, evidenceHead, reportCommitArg)) fatal(`report_commit=${reportCommitArg} 不是 evidence_head=${evidenceHead} 的后代`);
    if (!gitIsAncestor(ROOT, reportCommitArg, headAtGeneration)) fatal(`report_commit=${reportCommitArg} 不是当前生成 HEAD=${headAtGeneration} 的祖先/相等（report commit 必须已在历史中）`);
    const reportAtCommit = gitTry(ROOT, ['cat-file', '-e', `${reportCommitArg}:${reportRel}`]).ok;
    if (!reportAtCommit) fatal(`report_commit=${reportCommitArg} 的 tree 中不存在 report 文件 ${reportRel}（report commit 必须是首次包含报告的提交）`);
    reportCommit = reportCommitArg;
    reportCommitInfo = {
      commit: reportCommitArg,
      report_present_at_commit: true,
      report_sha256_at_commit: gitShowSha256(ROOT, reportCommitArg, reportRel)?.sha256 ?? null,
      evidence_head_ancestor: evidenceHead ? gitIsAncestor(ROOT, evidenceHead, reportCommitArg) : null,
      ancestor_of_head_at_generation: true,
      role: 'report_commit（首次交付报告/manifest 的 commit；最终报告/manifest 可在其后提交中回填引用它）',
    };
  } else {
    warnings.push('report_commit 未回填：最终 round7 strict checker 要求 report_commit 为包含报告的真实 commit（先提交 delivery commit C=report commit，再用 --report-commit=C 重建 report/manifest → 后续 commit D 提交并运行 checker）');
  }
  let genDiff = { ok: false, non_evidence_changed: [] };
  if (live.git_head && codeHead) {
    const d = gitTry(ROOT, ['-c', 'core.quotepath=false', 'diff', '--name-only', codeHead, live.git_head, '--']);
    if (d.ok) {
      const changed = d.out.split('\n').map((s) => s.trim()).filter(Boolean);
      genDiff = { ok: true, non_evidence_changed: changed.filter((p) => !(p === 'docs/audit' || p.startsWith('docs/audit/'))) };
    }
  }
  const generation = {
    head_at_generation: headAtGeneration,
    live_head_matches_code_head: live.git_head === codeHead,
    live_source_fingerprint_sha256: live.source_fingerprint_sha256,
    live_worktree_clean: live.worktree_clean,
    live_matches_runlog_source: live.git_head === codeHead ? live.source_fingerprint_sha256 === sourceFp : null,
    non_evidence_changed_since_code_head: genDiff.non_evidence_changed,
  };
  if (live.git_head === codeHead && live.source_fingerprint_sha256 !== sourceFp) warnings.push('当前 HEAD 仍为 code_head，但 live source fingerprint ≠ runlog（工作树/未跟踪文件有变化）；证据已 stale，请清理或重跑');
  if (live.git_head !== codeHead && genDiff.non_evidence_changed.length) warnings.push(`code_head 之后存在非证据源码变更: ${genDiff.non_evidence_changed.slice(0, 8).join(', ')}（checker 会判 stale）`);
  if (!live.worktree_clean) warnings.push(`生成 manifest 时工作区（docs/audit 排除后）不干净：tracked=${(live.tracked_changed_files || []).length}, untracked=${(live.untracked_files || []).length}（若只是 docs/audit 输出应已被排除；否则 checker 会判 stale）`);

  const source = runlog.source;
  if (!source || typeof source !== 'object') fatal('runlog 缺少 source（执行时源码 state）');

  const manifest = {
    manifest_schema: ROUND7_MANIFEST_SCHEMA,
    evidence_mode: 'round7-strict',
    strict: true,
    spec_schema: spec.spec_schema || ROUND7_SPEC_SCHEMA,
    round: spec.round || 'round7',
    producer_validator_separation: true,
    evidence_schema: ROUND7_EVIDENCE_SCHEMA,
    task: spec.task || null,
    repo: spec.repo || null,
    branch,
    code_head: codeHead,
    evidence_head: evidenceHead,
    evidence_head_status: evidenceHeadStatus,
    evidence_head_note:
      evidenceHeadStatus === 'pending'
        ? 'DRAFT：evidence_head=null/pending；最终 round7 交付不允许 pending。提交证据 commit 后，用 --evidence-head=<sha> 重新生成 manifest 并跑 strict checker。'
        : `evidence_head=${evidenceHead} 由 spec/--evidence-head 声明；strict checker 会验证 commit 存在、为 code_head 后代、包含所列 evidence/runlog(producer_runs+validator_runs)/截图/extra，且其后无非证据源码变更。`,
    head_at_generation: headAtGeneration,
    head_at_generation_role: headAtGenerationRole,
    head_at_generation_ref: generationBranch,
    head_at_generation_ancestry: headAtGenerationAncestry,
    report_commit: reportCommit,
    report_commit_info: reportCommitInfo,
    generation,
    source_fingerprint_sha256: sourceFp,
    worktree_clean: runlog.worktree_clean === true,
    source_state: runlog.source_state,
    source_stable: runlog.source_stable === true,
    git_diff_binary_sha256: runlog.git_diff_binary_sha256,
    git_diff_bytes: runlog.git_diff_bytes,
    untracked_manifest_sha256: runlog.untracked_manifest_sha256,
    tracked_changed_files: runlog.tracked_changed_files,
    untracked_files: runlog.untracked_files,
    excluded_from_source_hash: runlog.excluded_from_source_hash || runlog.source?.excluded_from_source_hash || excludeForLive,
    evidence_paths: evidencePaths,
    runlog: runlogInfo,
    evidence,
    screenshots,
    source_line_counts: sourceLineCounts,
    line_count_definition: LINE_COUNT_DEFINITION,
    line_count_source: 'worktree',
    baseline_head: baselineHead,
    baseline_line_counts: baselineLineCounts,
    test_files: testFiles,
    test_files_from_git_diff: testDiffInfo,
    report,
    report_claims: reportClaims,
    report_claims_file: claimsRel,
    report_claims_sidecar_sha256: claimsSidecar && claimsRel ? sha256FileRel(ROOT, claimsRel)?.sha256 ?? null : null,
    extra_artifacts: extraArtifacts,
    baseline_exceptions: baselineExceptions,
    ci,
    environment,
    verification,
    open_items: openItems,
    exit_zero_policy: 'computed_by_checker_only',
    build_warnings: warnings,
    source,
  };

  const outAbs = path.join(ROOT, outRel);
  mkdirSync(path.dirname(outAbs), { recursive: true });
  writeFileSync(outAbs, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const outBytes = Buffer.byteLength(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`[build-manifest/round7] wrote ${outRel} (${outBytes} bytes)`);
  console.log(`  code_head=${codeHead} evidence_head=${evidenceHead ?? 'pending'} head_at_generation=${headAtGeneration}(${headAtGenerationRole}) report_commit=${reportCommit ?? 'null'} worktree_clean=${manifest.worktree_clean} source_stable=${manifest.source_stable}`);
  console.log(`  evidence=${evidence.length} (${evidence.map((e) => `${e.key}:${e.status}${e.exit_code === null ? '' : '/' + e.exit_code}`).join(', ')}) screenshots=${screenshots.reduce((n, s) => n + s.count, 0)} line_files=${sourceLineCounts.length} test_files=${testFiles.length} report=${report ? report.path : 'MISSING'} claims=${reportClaims.length}`);
  if (warnings.length) {
    console.log(`  build_warnings (${warnings.length}):`);
    for (const w of warnings) console.log(`    - ${w}`);
  }
  return 0;
}

/**
 * 缺 producer runlog 时的诚实 manifest：所有 evidence 一律 blocked / exit_code=null，绝不猜 passed。
 * checker 会因 runlog 缺失而失败（这是预期：该 manifest 不是可交付闭环）；此函数只保证 builder 不崩溃、
 * 且不会伪造通过摘要。
 */
function buildMissingRunlogManifest({ ROOT, spec, specPath, args, paths, outRel, reportRel, claimsRel, runlogRel, warnings }) {
  const head = (spec.code_head || gitHead(ROOT) || '').trim();
  const branch = spec.branch || gitCurrentBranch(ROOT) || 'main';
  let live = null;
  try { live = collectSourceState({ cwd: ROOT, exclude: strictSourceExcludes([...(Array.isArray(spec.exclude) ? spec.exclude : []), specPath, runlogRel, outRel]) }); } catch { /* best effort */ }
  const sourceFp = live?.source_fingerprint_sha256 || null;
  const rawEvidence = Array.isArray(spec.evidence) ? spec.evidence : spec.evidence && typeof spec.evidence === 'object' ? Object.entries(spec.evidence).map(([k, v]) => ({ key: k, ...(v || {}) })) : [];
  const evidence = rawEvidence.map((e) => {
    let file = e.file || ''; try { file = resolveRel(ROOT, file, 'file'); } catch { /* keep */ }
    let sha = null, bytes = null, kind = e.kind || 'unknown';
    try { const abs = path.join(ROOT, file); if (existsSync(abs) && statSync(abs).isFile()) { const b = readFileSync(abs); sha = sha256Buffer(b); bytes = b.length; } } catch { /* ignore */ }
    return {
      key: String(e.key || ''), file, kind, sha256: sha, bytes,
      status: 'blocked', producer_status: null, producer_exit_code: null,
      validator_status: null, validator_exit_code: null, exit_code: null,
      reason: 'producer runlog missing：缺原始 producer runlog（producer 未执行/未落盘）→ blocked，不得猜 exit_code=0',
      next_action: e.next_action || '按顺序运行 round7_run_evidence.mjs --phase=producer 与 --phase=validate，生成真实 producer/validator runlog 后重新生成 manifest',
      attempt_exit_code: null, error: null,
      started_at: null, finished_at: null, duration_ms: null, command: null, command_display: null, cwd: null,
      validator_started_at: null, validator_finished_at: null, validator_command: null, validator_command_display: null, validator_duration_ms: null,
      producer: null, validator: null,
      code_head: head, source_fingerprint_sha256: sourceFp,
      data_source: e.data_source || null, data_source_note: e.data_source_note ?? null,
      environment_id: null, environment_summary: null, environment_source: null,
      summary: null, summary_supported: 'not_applicable', derivation: {}, declared_only: [], derivation_issues: [], notes: ['缺 producer runlog：不得伪造通过'],
      mock_signals: null, mock_signal_issues: [{ severity: 'fail', code: 'runlog-missing', message: 'producer runlog missing' }],
      binding: null, payload_projection_sha256: null, raw_evidence_sha256: null, claims: e.claims ?? null,
    };
  });
  const manifest = {
    manifest_schema: ROUND7_MANIFEST_SCHEMA,
    evidence_mode: 'round7-strict',
    strict: true,
    spec_schema: spec.spec_schema || ROUND7_SPEC_SCHEMA,
    round: 'round7',
    producer_validator_separation: true,
    evidence_schema: ROUND7_EVIDENCE_SCHEMA,
    task: spec.task || null,
    repo: spec.repo || null,
    branch,
    code_head: head,
    evidence_head: args['evidence-head'] ?? args.evidenceHead ?? spec.evidence_head ?? null,
    evidence_head_status: args['evidence-head'] || spec.evidence_head ? 'declared' : 'pending',
    head_at_generation: live?.git_head || null,
    head_at_generation_role: 'unresolved_runlog_missing',
    report_commit: null,
    report_commit_info: null,
    generation: live ? { head_at_generation: live.git_head, live_worktree_clean: live.worktree_clean, live_source_fingerprint_sha256: live.source_fingerprint_sha256 } : null,
    source_fingerprint_sha256: sourceFp,
    worktree_clean: live?.worktree_clean === true,
    source_state: live?.source_state || 'dirty',
    source_stable: false,
    git_diff_binary_sha256: live?.git_diff_binary_sha256 || null,
    git_diff_bytes: live?.git_diff_bytes ?? null,
    untracked_manifest_sha256: live?.untracked_manifest_sha256 || null,
    tracked_changed_files: live?.tracked_changed_files || [],
    untracked_files: live?.untracked_files || [],
    excluded_from_source_hash: live?.excluded_from_source_hash || strictSourceExcludes(),
    evidence_paths: [],
    runlog: { path: runlogRel, missing: true, sha256: null, bytes: null, producer_runs: 0, validator_runs: 0 },
    evidence,
    screenshots: [],
    source_line_counts: [],
    baseline_head: spec.baseline_head || null,
    baseline_line_counts: null,
    test_files: [],
    report: existsSync(path.join(ROOT, reportRel)) ? { path: reportRel, sha256: sha256Buffer(readFileSync(path.join(ROOT, reportRel))), bytes: statSync(path.join(ROOT, reportRel)).size } : null,
    report_claims: [],
    report_claims_file: claimsRel || null,
    report_claims_sidecar_sha256: null,
    extra_artifacts: [],
    baseline_exceptions: [],
    ci: { status: 'not_declared' },
    environment: {},
    verification: { classifications: {}, real_environment_verified: false, not_verified: [], external_evidence: [] },
    open_items: [],
    exit_zero_policy: 'computed_by_checker_only',
    build_warnings: ['producer runlog 不存在：所有 evidence blocked；不得交付为 passed', ...warnings],
    source: live || { git_head: head, worktree_clean: false, source_fingerprint_sha256: sourceFp, excluded_from_source_hash: strictSourceExcludes() },
  };
  const outAbs = path.join(ROOT, outRel);
  mkdirSync(path.dirname(outAbs), { recursive: true });
  writeFileSync(outAbs, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.error(`[build-manifest/round7] WARNING: producer runlog 不存在 (${runlogRel}) → 全部 evidence blocked；这是不可交付的诚实草稿。请先运行 round7_run_evidence.mjs --phase=producer/validate`);
  console.log(`[build-manifest/round7] wrote ${outRel} (missing runlog; evidence=${evidence.length} all blocked)`);
  return 0;
}
