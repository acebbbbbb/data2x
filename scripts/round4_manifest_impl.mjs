/**
 * Round4 严格 manifest 生成实现（由 scripts/build_frontend_evidence_manifest.mjs 在 round4 spec 时调用）。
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
  collectMockSignals,
  collectSourceState,
  countTextLines,
  deriveEvidenceSummary,
  gitBlobText,
  gitTry,
  repoRel,
  sha256Buffer,
  sha256Text,
  stableStringify,
} from './lib/evidence-common.mjs';
import {
  DEFAULT_CONSISTENCY,
  DEFAULT_MANIFEST,
  DEFAULT_REPORT,
  DEFAULT_REPORT_CLAIMS,
  DEFAULT_RUNLOG,
  ROUND4_MANIFEST_SCHEMA,
  ROUND4_SPEC_SCHEMA,
  VALID_DATA_SOURCES,
  environmentIdentity,
  isRound4Spec,
  readClaimsSidecar,
  round4Paths,
  strictSourceExcludes,
} from './round4_lib.mjs';

function fatal(message) {
  console.error(`[build-manifest/round4] ERROR: ${message}`);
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
  if (s.startsWith('data2x.frontend-jobs-cursor-round4')) return 'jobs_cursor';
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

export function buildRound4Manifest({ ROOT, spec, specPath, args = {} }) {
  if (!isRound4Spec(spec)) fatal('不是 round4 严格 spec');
  const warnings = [];
  const paths = round4Paths(spec, args);
  const runlogRel = resolveRel(ROOT, typeof args.runlog === 'string' ? args.runlog : paths.runlog, 'runlog');
  const outRel = resolveRel(ROOT, typeof args.out === 'string' ? args.out : paths.manifest, 'out');
  const reportRel = spec.report && typeof spec.report === 'object' ? resolveRel(ROOT, paths.report, 'report') : spec.report ? resolveRel(ROOT, spec.report, 'report') : resolveRel(ROOT, paths.report, 'report');
  const claimsRaw = args['claims-out'] ?? args.claimsOut ?? (spec.report && typeof spec.report === 'object' ? spec.report.claims_file : null) ?? spec.report_claims_file ?? null;
  const claimsRel = claimsRaw ? resolveRel(ROOT, claimsRaw, 'report claims file') : null;

  // ---------- runlog ----------
  const runlogAbs = path.join(ROOT, runlogRel);
  if (!existsSync(runlogAbs)) fatal(`runlog 不存在: ${runlogRel}。请先运行 scripts/round4_run_evidence.mjs --spec=<spec>（严格模式必须由 runner 采集真实 exit_code/时间/命令/源码 state）`);
  let runlog;
  try {
    runlog = JSON.parse(readFileSync(runlogAbs, 'utf8'));
  } catch (e) {
    fatal(`runlog 不是合法 JSON: ${runlogRel}: ${String(e && e.message ? e.message : e)}`);
  }
  if (!runlog || runlog.runlog_schema !== 'data2x.round4-runlog/v1') fatal(`runlog schema 不匹配: ${runlogRel} (${runlog && runlog.runlog_schema})`);
  const runlogBytes = readFileSync(runlogAbs);
  const runlogInfo = { path: runlogRel, sha256: sha256Buffer(runlogBytes), bytes: runlogBytes.length, generatedAt: runlog.generatedAt ?? null, started_at: runlog.started_at ?? null, finished_at: runlog.finished_at ?? null, code_head: runlog.code_head ?? null, source_fingerprint_sha256: runlog.source_fingerprint_sha256 ?? null, worktree_clean: runlog.worktree_clean ?? null, source_stable: runlog.source_stable ?? null };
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
  const runsByKey = new Map((Array.isArray(runlog.runs) ? runlog.runs : []).map((r) => [r.key, r]));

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
    const run = runsByKey.get(es.key);
    if (!run) fatal(`runlog 缺少 evidence ${es.key} 的执行记录；请用 runner 全量运行或 --only 补跑`);
    if (run.evidence_file !== es.file) fatal(`runlog evidence_file（${run.evidence_file}）≠ spec file（${es.file}） for ${es.key}`);
    const abs = path.join(ROOT, es.file);
    if (!existsSync(abs) || !statSync(abs).isFile()) fatal(`evidence 文件不存在: ${es.file}（key=${es.key}）`);
    const buf = readFileSync(abs);
    const sha = sha256Buffer(buf);
    const bytes = buf.length;
    if (run.evidence_sha256 !== sha || run.evidence_bytes !== bytes) {
      fatal(`evidence ${es.key} 自 runlog 记录后被修改（runlog sha=${run.evidence_sha256}/${run.evidence_bytes}, 当前=${sha}/${bytes}）；请重跑 runner`);
    }
    let json = null;
    if (/\.json$/i.test(es.file)) {
      try {
        json = JSON.parse(buf.toString('utf8'));
      } catch (e) {
        fatal(`evidence 不是合法 JSON: ${es.file}: ${String(e && e.message ? e.message : e)}`);
      }
    }
    if (!json || typeof json !== 'object') fatal(`strict round4 要求 evidence 为 JSON 对象: ${es.file}`);
    const minimalBlocked = String(json.audit_schema || '').startsWith('data2x.round4.blocked-evidence') || String(json.audit_schema || '').startsWith('data2x.round4.skipped-evidence');
    const kind = es.kind || inferKindFromSchema(json, 'unknown');
    const status = run.status;
    if (!['passed', 'failed', 'blocked', 'skipped'].includes(status)) fatal(`runlog run ${es.key} status 非法: ${JSON.stringify(status)}`);
    const skipDerive = (status === 'blocked' || status === 'skipped') && minimalBlocked;
    let derived;
    if (skipDerive) {
      derived = { kind, supported: 'not_applicable', summary: null, derivation: {}, issues: [], notes: ['blocked/skipped 最小证据：无结果明细，summary=null（不伪造通过）'] };
    } else {
      derived = deriveEvidenceSummary(json, kind);
    }
    const declaredOnly = skipDerive ? [] : collectDeclaredOnly(json, derived);
    if (Array.isArray(es.declared_only)) {
      for (const f of es.declared_only) if (typeof f === 'string' && !declaredOnly.some((d) => d.field === f)) declaredOnly.push({ field: f, value: json?.summary?.[f] ?? null, reason: 'spec.declared_only 显式声明' });
    }
    const mock = collectMockSignals(json, kind);
    const envId = environmentIdentity(json, runlog.runner_environment);
    if (!envId) fatal(`evidence ${es.key} 无法确定 environment_id（evidence.environment 与 runlog.runner_environment 均无可用信息）`);
    const evidenceBinding = {
      git_head: json.git_head ?? json.code_head ?? null,
      git_branch: json.git_branch ?? null,
      worktree_clean: typeof json.worktree_clean === 'boolean' ? json.worktree_clean : null,
      source_stable: typeof json.source_stable === 'boolean' ? json.source_stable : null,
      source_fingerprint_sha256: json.source_fingerprint_sha256 ?? null,
      git_diff_binary_sha256: json.git_diff_binary_sha256 ?? null,
      untracked_manifest_sha256: json.untracked_manifest_sha256 ?? null,
    };
    // 绑定交叉校验（写入 build_warnings；最终以 checker 为准）
    if ((json.git_head ?? json.code_head) && (json.git_head ?? json.code_head) !== codeHead) warnings.push(`evidence ${es.key} 的 git_head/code_head=${json.git_head ?? json.code_head} ≠ code_head=${codeHead}`);
    if (json.source_fingerprint_sha256 && json.source_fingerprint_sha256 !== sourceFp) warnings.push(`evidence ${es.key} 的 source_fingerprint=${json.source_fingerprint_sha256} ≠ runlog=${sourceFp}`);
    if (json.worktree_clean === false) warnings.push(`evidence ${es.key} 的 worktree_clean=false`);
    if (json.source_stable === false) warnings.push(`evidence ${es.key} 的 source_stable=false`);
    if (status === 'passed' && run.exit_code !== 0) warnings.push(`evidence ${es.key} status=passed 但 exit_code=${run.exit_code}`);
    if (status === 'blocked' && run.exit_code !== null) warnings.push(`evidence ${es.key} status=blocked 但 exit_code=${run.exit_code}（应为 null）`);
    if (status === 'skipped' && run.exit_code !== null) warnings.push(`evidence ${es.key} status=skipped 但 exit_code=${run.exit_code}（应为 null）`);
    if (es.data_source === 'real' && mock.has_mock) warnings.push(`evidence ${es.key} data_source=real 但发现 mock 信号: ${mock.mocked.slice(0, 3).join('; ')}`);
    if (derived.issues.some((i) => i.severity === 'fail')) warnings.push(`evidence ${es.key} 存在明细/摘要不一致: ${derived.issues.filter((i) => i.severity === 'fail').map((i) => i.code).join(', ')}`);
    const entry = {
      key: es.key,
      file: es.file,
      kind,
      sha256: sha,
      bytes,
      status,
      exit_code: run.exit_code ?? null,
      reason: run.reason ?? null,
      next_action: run.next_action ?? null,
      attempt_exit_code: run.attempt_exit_code ?? null,
      error: run.error ?? null,
      started_at: run.started_at ?? null,
      finished_at: run.finished_at ?? null,
      duration_ms: run.duration_ms ?? null,
      command: run.command_argv ?? run.command ?? null,
      command_display: run.command_display ?? null,
      cwd: run.cwd ?? null,
      code_head: codeHead,
      source_fingerprint_sha256: sourceFp,
      data_source: es.data_source,
      data_source_note: es.data_source_note ?? null,
      environment_id: envId.id,
      environment_summary: envId.summary,
      environment_source: envId.source,
      summary: derived.summary,
      summary_supported: derived.supported,
      derivation: derived.derivation,
      declared_only: declaredOnly,
      derivation_issues: derived.issues,
      mock_signals: mock,
      binding: evidenceBinding,
      claims: es.claims ?? null,
      ...(es.baseline && typeof es.baseline === 'object' ? { baseline: es.baseline } : {}),
    };
    evidence.push({ ...entry, _json: json });
    if (run.evidence_summary_derived && run.evidence_summary_derived.fail_issues && run.evidence_summary_derived.fail_issues.length && status === 'passed') {
      warnings.push(`evidence ${es.key} 在 runner 执行时已发现摘要不一致（${run.evidence_summary_derived.fail_issues.join(', ')}）`);
    }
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
    warnings.push('report claims sidecar 的 report.sha256 与当前报告不一致（报告可能在 sidecar 生成后被修改）；请重新运行 build_round4_report.mjs');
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
    warnings.push('evidence_head=null/pending（draft）：round4 strict checker 要求 evidence_head 为真实 commit SHA；请提交证据 commit 后用 --evidence-head=<sha> 重新生成本 manifest');
  } else if (typeof headArg === 'string' && /^[0-9a-f]{40}$/.test(headArg)) {
    evidenceHead = headArg;
    evidenceHeadStatus = 'declared';
    if (!gitTry(ROOT, ['cat-file', '-e', `${evidenceHead}^{commit}`]).ok) warnings.push(`evidence_head=${evidenceHead} 当前仓库无法解析`);
  } else fatal(`evidence_head 必须是 null/pending 或 40 位小写 SHA: ${JSON.stringify(headArg)}`);

  // ---------- 当前 checkout 与 runlog 的关系（generation metadata；不改 source 绑定） ----------
  const excludeForLive = strictSourceExcludes([...(Array.isArray(spec.exclude) ? spec.exclude : []), specPath, runlogRel, outRel, paths.consistency, reportRel, claimsRel, ...evidencePaths].filter(Boolean));
  const live = collectSourceState({ cwd: ROOT, exclude: excludeForLive });
  const headAtGeneration = live.git_head;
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

  const branch = spec.branch || runlog.branch || runlog.source?.git_branch || live.git_branch || null;
  const source = runlog.source;
  if (!source || typeof source !== 'object') fatal('runlog 缺少 source（执行时源码 state）');

  const manifest = {
    manifest_schema: ROUND4_MANIFEST_SCHEMA,
    evidence_mode: 'round4-strict',
    strict: true,
    spec_schema: spec.spec_schema || ROUND4_SPEC_SCHEMA,
    round: spec.round || 'round4',
    task: spec.task || null,
    repo: spec.repo || null,
    branch,
    code_head: codeHead,
    evidence_head: evidenceHead,
    evidence_head_status: evidenceHeadStatus,
    evidence_head_note:
      evidenceHeadStatus === 'pending'
        ? 'DRAFT：evidence_head=null/pending；最终 round4 交付不允许 pending。提交证据 commit 后，用 --evidence-head=<sha> 重新生成 manifest 并跑 strict checker。'
        : `evidence_head=${evidenceHead} 由 spec/--evidence-head 声明；strict checker 会验证 commit 存在、为 code_head 后代、包含所列 evidence/runlog/截图，且其后无非证据源码变更。`,
    head_at_generation: headAtGeneration,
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
  console.log(`[build-manifest/round4] wrote ${outRel} (${outBytes} bytes)`);
  console.log(`  code_head=${codeHead} evidence_head=${evidenceHead ?? 'pending'} worktree_clean=${manifest.worktree_clean} source_stable=${manifest.source_stable}`);
  console.log(`  evidence=${evidence.length} (${evidence.map((e) => `${e.key}:${e.status}${e.exit_code === null ? '' : '/' + e.exit_code}`).join(', ')}) screenshots=${screenshots.reduce((n, s) => n + s.count, 0)} line_files=${sourceLineCounts.length} test_files=${testFiles.length} report=${report ? report.path : 'MISSING'} claims=${reportClaims.length}`);
  if (warnings.length) {
    console.log(`  build_warnings (${warnings.length}):`);
    for (const w of warnings) console.log(`    - ${w}`);
  }
  return 0;
}
