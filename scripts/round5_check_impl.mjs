/**
 * Round5 strict evidence consistency checker（v3；producer/validator 分离 + head_at_generation/report_commit 可复核）。
 * 在 Round4 strict 基础上（代码整体复用并扩展；Round4 checker 行为仍由 round4_check_impl.mjs 保持）：
 *   - manifest_schema v3；每项 evidence 的 producer 字段必须来自 producer 实际运行/evidence JSON/producer runlog；
 *   - validator 运行单独核对（validator_runs 与 manifest.validator* 一致），绝不覆盖 producer 结果；
 *     producer exit0 + validator exit1 → 整体不得 passed；producer 缺 runlog → blocked/fail；
 *   - head_at_generation：commit existence、code_head→evidence_head→head_at_generation→HEAD ancestry、
 *     branch reachability（refs/heads/main 包含；--require-remote 还要求远端 main 包含）；
 *   - report_commit：真实 commit、包含报告、为 evidence_head 后代且在当前 HEAD 历史内；报告必须含该 SHA；
 *   - mock_signals 严格核对（real 无 mock；mock/mixed 有分类；mixed 有 real 组成；auto 信号必须记录）。
 *
 * 与 round3 的区别（manifest_schema = data2x.frontend-evidence-manifest/v2 / strict=true）：
 *   - evidence_head 必须非空、可解析、是 code_head 的后代且包含所列 evidence/runlog/截图；null/pending 直接 FAIL。
 *   - 每项 evidence 的 status/exit_code/started_at/finished_at/command/code_head/source_fingerprint/
 *     data_source/environment_id 缺一不可；status 与 exit_code/明细必须一致；blocked/skipped 不得冒充 passed。
 *   - summary 必须与明细重算一致；无法重算字段必须在 declared_only 中显式列出（audit.total/passed 等）。
 *   - evidence_all_exit_zero 不由 manifest 自证：checker 按真实 exit_code/status 计算；若 manifest 声明与计算不符 → FAIL。
 *   - stale：code_head 之后不得有非证据源码变化；工作树相对 code_head 不得有非证据改动/未跟踪文件；否则 FAIL(stale)。
 *   - report：必须非空且 sha256/bytes 匹配；报告必须含 code_head/evidence_head 完整 SHA 与全部 evidence key；
 *     report_claims 非空且 value==total_lines、text 逐字出现。
 *   - test_files 必须非空并校验 sha256/bytes/total_lines（live 或 code_head blob）；baseline_line_counts 同样校验。
 *   - runlog 必须存在、hash 匹配，并与 manifest 的 evidence status/exit/time/command/sha 逐字段一致。
 *
 * 退出码：0=无 failure；1=有 failure（含 stale/evidence failed/missing 等）。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  EVIDENCE_OUTPUT_EXCLUDES,
  EMPTY_SHA256,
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
  gitTry,
  gitWorkflowFilesAt,
  hashFile,
  listFilesSorted,
  repoRel,
  sha256Buffer,
  sha256Text,
  stableStringify,
} from './lib/evidence-common.mjs';
import {
  VALID_DATA_SOURCES,
  VALID_STATUSES,
  computeStaleState,
  environmentIdentity,
  summarizeIso,
} from './round4_lib.mjs';
import {
  DEFAULT_CONSISTENCY5,
  DEFAULT_MANIFEST5,
  PRODUCER_FIELDS,
  ROUND5_CONSISTENCY_SCHEMA,
  ROUND5_MANIFEST_SCHEMA,
  ROUND5_RUNLOG_SCHEMA,
  analyzeHeadFix,
  isRound5Manifest,
  payloadProjectionSha256,
  validateProducerFieldsInJson,
} from './round5_lib.mjs';
import { validateMockSignals } from './round5_mock_signals.mjs';
import { validateRevisionContext } from './round6_revision_context.mjs';

export { isRound5Manifest };

export function runRound5Check({ ROOT, args = {} }) {
  const manifestAbs = path.resolve(ROOT, typeof args.manifest === 'string' ? args.manifest : DEFAULT_MANIFEST5);
  const manifestRel = repoRel(manifestAbs, ROOT) || manifestAbs;
  const jsonArg = args.noJson ? null : args.json === undefined ? DEFAULT_CONSISTENCY5 : args.json;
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

  // ---------- read manifest ----------
  let raw = null;
  let manifestBytes = null;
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
  let staleState = null;
  let evidenceAllExitZero = false;
  let statusCounts = { passed: 0, failed: 0, blocked: 0, skipped: 0 };
  let exitSummary = { applicable: 0, exit_zero: 0, nonzero: 0, missing_exit: 0, blocked: 0, skipped: 0 };
  let stale = false;
  let manifestInfo = { path: manifestRel, sha256: manifestSha, bytes: manifestBytes ? manifestBytes.length : null };

  if (raw) {
    const strictSchemaOk = raw.manifest_schema === ROUND5_MANIFEST_SCHEMA;
    if (strictSchemaOk) add('pass', 'manifest', 'schema', `manifest_schema=${raw.manifest_schema}；strict round5 模式（producer/validator 分离）`);
    else add('fail', 'manifest', 'schema', `manifest_schema=${fmtVal(raw.manifest_schema)} ≠ ${ROUND5_MANIFEST_SCHEMA}`);
    add('info', 'manifest', 'loaded', `manifest=${manifestRel} sha256=${manifestSha}`);

    const codeHead = raw.code_head ?? null;
    const evidenceHead = raw.evidence_head ?? null;
    const branch = raw.branch ?? null;
    const sourceFp = raw.source_fingerprint_sha256 ?? null;
    const worktreeClean = raw.worktree_clean;
    const sourceStable = raw.source_stable;
    const sourceObj = raw.source && typeof raw.source === 'object' ? raw.source : null;
    const diffSha = raw.git_diff_binary_sha256 ?? null;
    const untrackedSha = raw.untracked_manifest_sha256 ?? null;
    const untrackedFilesList = Array.isArray(raw.untracked_files) ? raw.untracked_files : null;
    const trackedChangedList = Array.isArray(raw.tracked_changed_files) ? raw.tracked_changed_files : null;
    manifestInfo = { path: manifestRel, sha256: manifestSha, bytes: manifestBytes.length, schema: raw.manifest_schema, round: raw.round ?? null, code_head: codeHead, evidence_head: evidenceHead, evidence_head_status: raw.evidence_head_status ?? null, branch, worktree_clean: worktreeClean, source_stable: sourceStable, source_fingerprint_sha256: sourceFp };

    // ---------- manifest basic fields ----------
    if (typeof codeHead === 'string' && /^[0-9a-f]{40}$/.test(codeHead)) {
      if (gitCommitExists(ROOT, codeHead)) add('pass', 'manifest', 'code-head', `code_head=${codeHead}（仓库中存在）`);
      else add('fail', 'manifest', 'code-head-missing', `code_head=${codeHead} 在仓库中不存在`);
    } else add('fail', 'manifest', 'code-head', `code_head 不是 40 位小写 SHA: ${fmtVal(codeHead)}`);
    if (branch) add('pass', 'manifest', 'branch', `branch=${branch}`);
    else add('fail', 'manifest', 'branch', 'strict manifest 必须记录 branch');
    if (typeof sourceFp === 'string' && /^[0-9a-f]{64}$/.test(sourceFp)) add('pass', 'manifest', 'source-fingerprint', `source_fingerprint_sha256=${sourceFp}`);
    else add('fail', 'manifest', 'source-fingerprint', `source_fingerprint_sha256 非法: ${fmtVal(sourceFp)}`);

    // evidence_head: strict 下缺失/无效必须 FAIL（不再只是 warning）
    if (evidenceHead === null || evidenceHead === undefined || evidenceHead === 'pending' || evidenceHead === '') {
      add('fail', 'evidence-head', 'missing', `evidence_head=${fmtVal(evidenceHead)}：round5 strict 要求真实 evidence commit SHA（不允许 null/pending）`);
    } else if (typeof evidenceHead !== 'string' || !/^[0-9a-f]{40}$/.test(evidenceHead)) {
      add('fail', 'evidence-head', 'format', `evidence_head 格式非法: ${fmtVal(evidenceHead)}`);
    } else {
      if (raw.evidence_head_status === 'pending') add('fail', 'evidence-head', 'status-pending', `evidence_head=${evidenceHead} 但 evidence_head_status=pending`);
      if (!gitCommitExists(ROOT, evidenceHead)) add('fail', 'evidence-head', 'commit-missing', `evidence_head=${evidenceHead} 不是仓库可解析的 commit`);
      else if (codeHead && gitCommitExists(ROOT, codeHead)) {
        if (evidenceHead === codeHead) add('warn', 'evidence-head', 'equals-code-head', 'evidence_head == code_head：证据与代码在同一个 commit；"code/evidence 分离"要求应分别提交（若确为同一 commit 请报告说明）');
        else if (!gitTry(ROOT, ['merge-base', '--is-ancestor', codeHead, evidenceHead]).ok) add('fail', 'evidence-head', 'not-descendant', `code_head=${codeHead} 不是 evidence_head=${evidenceHead} 的祖先`);
        else add('pass', 'evidence-head', 'relation', `code_head 是 evidence_head 的祖先（${codeHead} → ${evidenceHead}）`);
      }
    }

    // ---------- source state (from runlog; recorded at evidence execution) ----------
    if (worktreeClean === true) add('pass', 'source', 'worktree-clean', 'worktree_clean=true');
    else add('fail', 'source', 'worktree-clean', `round5 strict 要求 worktree_clean===true；实际=${fmtVal(worktreeClean)}（证据必须在 clean code worktree 上运行）`);
    if (sourceStable === true) add('pass', 'source', 'source-stable', 'source_stable=true');
    else add('fail', 'source', 'source-stable', `round5 strict 要求 source_stable===true；实际=${fmtVal(sourceStable)}`);
    if (diffSha !== EMPTY_SHA256) add('fail', 'source', 'clean-diff', `git_diff_binary_sha256=${fmtVal(diffSha)}，应为空 diff sha ${EMPTY_SHA256}`);
    if (untrackedSha !== EMPTY_SHA256) add('fail', 'source', 'clean-untracked', `untracked_manifest_sha256=${fmtVal(untrackedSha)}，应为空 untracked sha ${EMPTY_SHA256}`);
    if (untrackedFilesList && untrackedFilesList.length) add('fail', 'source', 'untracked-files', `worktree_clean=true 但 untracked_files 有 ${untrackedFilesList.length} 项`);
    if (trackedChangedList && trackedChangedList.length) add('fail', 'source', 'tracked-changed', `worktree_clean=true 但 tracked_changed_files 有 ${trackedChangedList.length} 项`);
    if (raw.git_diff_bytes !== 0) add('fail', 'source', 'diff-bytes', `git_diff_bytes=${fmtVal(raw.git_diff_bytes)} ≠ 0`);
    if (sourceObj) {
      if (!deepEqual(raw.source, sourceObj)) add('fail', 'source', 'source-alias', 'manifest 顶层 source 与 internal 不一致（不应发生）');
      for (const [a, b, label] of [
        [raw.git_diff_binary_sha256, sourceObj.git_diff_binary_sha256, 'git_diff_binary_sha256'],
        [raw.untracked_manifest_sha256, sourceObj.untracked_manifest_sha256, 'untracked_manifest_sha256'],
        [raw.worktree_clean, sourceObj.worktree_clean, 'worktree_clean'],
        [raw.source_fingerprint_sha256, sourceObj.source_fingerprint_sha256, 'source_fingerprint_sha256'],
      ]) if (!deepEqual(a, b)) add('fail', 'source', `alias:${label}`, `manifest 顶层 ${label}=${fmtVal(a)} ≠ source.${label}=${fmtVal(b)}`);
      if (sourceObj.git_head !== codeHead) add('fail', 'source', 'source-head', `source.git_head=${fmtVal(sourceObj.git_head)} ≠ code_head=${codeHead}`);
      const fpRe = sha256Text([sourceObj.git_head || '', sourceObj.git_diff_binary_sha256 || '', sourceObj.untracked_manifest_sha256 || ''].join('\n'));
      if (fpRe === sourceFp) add('pass', 'source', 'fingerprint-formula', 'source_fingerprint = sha256(git_head + diff + untracked) 重算一致');
      else add('fail', 'source', 'fingerprint-formula', `source_fingerprint_sha256=${fmtVal(sourceFp)} ≠ 重算值 ${fpRe}`);
    } else add('fail', 'source', 'missing', 'manifest 缺 source state（round5 应保存 runlog 执行时的 source）');

    // ---------- runlog ----------
    let runlog = null;
    let runlogByKey = new Map();
    let validatorByKey = new Map();
    let validatorRunlogReady = false;
    if (!raw.runlog || typeof raw.runlog !== 'object' || !raw.runlog.path) {
      add('fail', 'runlog', 'missing', 'manifest 缺 runlog 记录（严格模式必需：真实 exit_code/started/finished/command 与源码 state 来源）');
    } else {
      const rlRel = repoRel(raw.runlog.path, ROOT) || raw.runlog.path;
      const rlAbs = path.join(ROOT, rlRel);
      if (!existsSync(rlAbs)) add('fail', 'runlog', 'file-missing', `runlog 不存在: ${rlRel}`);
      else {
        try {
          const rb = readFileSync(rlAbs);
          const rsha = sha256Buffer(rb);
          if (rsha === raw.runlog.sha256 && rb.length === raw.runlog.bytes) add('pass', 'runlog', 'hash', `runlog ${rlRel} sha256/bytes 与 manifest 一致`);
          else add('fail', 'runlog', 'hash', `runlog sha256/bytes 不一致: manifest=${fmtVal(raw.runlog.sha256)}/${fmtVal(raw.runlog.bytes)} 实际=${rsha}/${rb.length}`);
          runlog = JSON.parse(rb.toString('utf8'));
          if (runlog.runlog_schema !== ROUND5_RUNLOG_SCHEMA) add('fail', 'runlog', 'schema', `runlog schema 非法: ${fmtVal(runlog.runlog_schema)}`);
          else add('pass', 'runlog', 'schema', `runlog_schema=${ROUND5_RUNLOG_SCHEMA}`);
          if (runlog.code_head !== codeHead) add('fail', 'runlog', 'code-head', `runlog.code_head=${fmtVal(runlog.code_head)} ≠ manifest code_head=${codeHead}`);
          if (runlog.source_fingerprint_sha256 !== sourceFp) add('fail', 'runlog', 'fingerprint', `runlog.source_fingerprint=${fmtVal(runlog.source_fingerprint_sha256)} ≠ manifest=${sourceFp}`);
          if (runlog.worktree_clean !== true) add('fail', 'runlog', 'worktree-clean', `runlog.worktree_clean=${fmtVal(runlog.worktree_clean)} ≠ true`);
          if (runlog.source_stable !== true) add('fail', 'runlog', 'source-stable', `runlog.source_stable=${fmtVal(runlog.source_stable)} ≠ true`);
          if (sourceObj && runlog.source && !deepEqual(runlog.source, sourceObj)) add('fail', 'runlog', 'source', 'manifest.source 与 runlog.source 不一致（源码 state 应取自 runlog 执行时）');
          if (runlog.source && runlog.source.excluded_from_source_hash && raw.excluded_from_source_hash && !deepEqual(runlog.source.excluded_from_source_hash, raw.excluded_from_source_hash)) add('warn', 'runlog', 'excludes', 'manifest.excluded_from_source_hash 与 runlog.source 不同（可接受：manifest 可能额外排除 manifest/consistency 输出）');
          const pRuns = Array.isArray(runlog.producer_runs) ? runlog.producer_runs : null;
          const vRuns = Array.isArray(runlog.validator_runs) ? runlog.validator_runs : null;
          if (!pRuns) add('fail', 'runlog', 'producer-runs-missing', 'runlog 缺 producer_runs 数组');
          if (!vRuns) add('fail', 'runlog', 'validator-runs-missing', 'runlog 缺 validator_runs 数组（validator 执行必须单独记录）');
          runlogByKey = new Map((pRuns || []).map((r) => [r.key, r]));
          validatorByKey = new Map((vRuns || []).map((r) => [r.key, r]));
          validatorRunlogReady = !!vRuns;
          add('pass', 'runlog', 'loaded', `runlog 可读：producer_runs=${runlogByKey.size}，validator_runs=${validatorByKey.size}，code_head=${runlog.code_head}`);
        } catch (e) {
          add('fail', 'runlog', 'parse', `runlog 读取/解析失败: ${String(e && e.message ? e.message : e).slice(0, 240)}`);
        }
      }
    }

    // ---------- evidence ----------
    const entries = Array.isArray(raw.evidence) ? raw.evidence : [];
    if (!entries.length) add('fail', 'manifest', 'evidence-empty', 'manifest.evidence 为空');
    const rawByKey = new Map(entries.map((e) => [e.key, e]));
    if (runlog && runlogByKey.size) {
      for (const k of runlogByKey.keys()) if (!rawByKey.has(k)) add('fail', 'evidence', `runlog-extra:${k}`, `runlog 有 evidence ${k} 的执行记录，但 manifest.evidence 未列出（不能遗漏证据）`);
    }
    if (runlog && validatorRunlogReady) {
      for (const k of validatorByKey.keys()) if (!rawByKey.has(k)) add('fail', 'evidence', `validator-runlog-extra:${k}`, `validator runlog 有 evidence ${k} 的记录，但 manifest.evidence 未列出`);
      for (const k of runlogByKey.keys()) if (!validatorByKey.has(k)) add('fail', 'runlog', `${k}:validator-record-missing`, `producer runlog 有 ${k}，但 validator_runs 缺该 evidence 的独立运行记录`);
    }
    const verification = raw.verification && typeof raw.verification === 'object' ? raw.verification : null;
    const vCls = verification && verification.classifications && typeof verification.classifications === 'object' ? verification.classifications : null;
    if (!verification) add('fail', 'verification', 'missing', 'manifest 缺 verification 分类（数据来源声明）');
    else if (!vCls) add('fail', 'verification', 'classifications-missing', 'manifest.verification.classifications 缺失');
    if (verification && verification.real_environment_verified === true) {
      const ext = Array.isArray(verification.external_evidence) ? verification.external_evidence : [];
      if (!ext.length) add('fail', 'verification', 'real-env-no-evidence', 'real_environment_verified=true 但 external_evidence 为空');
      else for (const [i, e] of ext.entries()) {
        const f = e && typeof e === 'object' ? e.file : null;
        const rel = f ? repoRel(f, ROOT) : null;
        if (!rel || !existsSync(path.join(ROOT, rel))) add('fail', 'verification', `real-env-evidence-${i}`, `external_evidence[${i}] 文件缺失: ${fmtVal(f)}`);
        else add('pass', 'verification', `real-env-evidence-${i}`, `external_evidence[${i}] 存在: ${rel}`);
      }
    }
    if (verification && verification.real_environment_verified !== true && (!Array.isArray(verification.not_verified) || !verification.not_verified.length)) {
      add('warn', 'verification', 'not-verified-empty', 'real_environment_verified!=true 但 not_verified 为空：应列出未验证的真实环境');
    }

    for (let idx = 0; idx < entries.length; idx++) {
      const e = entries[idx];
      if (!e || typeof e !== 'object' || !e.key) {
        add('fail', 'evidence', `entry-${idx}`, 'evidence 条目缺少 key');
        continue;
      }
      const key = String(e.key);
      const fileRel = repoRel(e.file || '', ROOT);
      if (!fileRel) {
        add('fail', 'evidence', `${key}:file`, `evidence file 缺失或不在仓库内: ${fmtVal(e.file)}`);
        continue;
      }
      const abs = path.join(ROOT, fileRel);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        add('fail', 'evidence', `${key}:exists`, `evidence 文件不存在: ${fileRel}`);
        continue;
      }
      const buf = readFileSync(abs);
      const actualSha = sha256Buffer(buf);
      const actualBytes = buf.length;
      if (actualSha === e.sha256 && actualBytes === e.bytes) add('pass', 'evidence', `${key}:hash`, `${fileRel} sha256/bytes 一致 (${actualBytes} bytes)`);
      else add('fail', 'evidence', `${key}:hash`, `${fileRel} sha256/bytes 不一致: manifest=${fmtVal(e.sha256)}/${fmtVal(e.bytes)} 实际=${actualSha}/${actualBytes}`);
      let json = null;
      try {
        json = JSON.parse(buf.toString('utf8'));
        if (!json || typeof json !== 'object') throw new Error('not object');
      } catch (err) {
        add('fail', 'evidence', `${key}:json`, `evidence 不是合法 JSON 对象: ${fileRel}: ${String(err && err.message ? err.message : err).slice(0, 160)}`);
        continue;
      }
      const minimalBlocked = ['data2x.round5.blocked-evidence', 'data2x.round5.skipped-evidence', 'data2x.round5.failed-evidence'].some((p) => String(json.audit_schema || '').startsWith(p));
      const kind = e.kind || 'unknown';

      // ---- required fields ----
      const required = ['status', 'exit_code', 'started_at', 'finished_at', 'command', 'code_head', 'source_fingerprint_sha256', 'data_source', 'environment_id'];
      for (const f of required) {
        if (f === 'command') continue; // passed/failed 在下面单独要求；blocked/skipped 可无 command
        if (!(f in e)) add('fail', 'evidence-fields', `${key}:${f}:missing`, `evidence ${key} 缺少必需字段 ${f}`);
      }
      if (!('command' in e)) add('fail', 'evidence-fields', `${key}:command:missing`, `evidence ${key} 缺少 command 字段`);

      // ---- status / exit_code / timestamps / command ----
      const status = e.status;
      if (!VALID_STATUSES.includes(status)) add('fail', 'status', `${key}:value`, `status 非法: ${fmtVal(status)}（允许 ${VALID_STATUSES.join('/')}）`);
      else statusCounts[status] = (statusCounts[status] || 0) + 1;
      if (status === 'passed') add('pass', 'status', `${key}:passed`, `evidence ${key} status=passed`);
      else if (status === 'blocked') add('info', 'status', `${key}:blocked`, `evidence ${key} status=blocked（不计入通过/不参与 evidence_all_exit_zero）`);
      else if (status === 'skipped') add('info', 'status', `${key}:skipped`, `evidence ${key} status=skipped`);
      else if (status === 'failed') add('fail', 'status', `${key}:failed`, `evidence ${key} status=failed：最终交付不允许有 failed 证据（修复后重跑）`);

      const hasExit = 'exit_code' in e;
      const exitCode = e.exit_code;
      if (!hasExit) add('fail', 'exit-code', `${key}:missing`, `evidence ${key} 缺 exit_code（真实进程退出码；blocked/skipped 允许 null+reason）`);
      else if (exitCode !== null && !(typeof exitCode === 'number' && Number.isInteger(exitCode))) add('fail', 'exit-code', `${key}:type`, `exit_code 非整数/null: ${fmtVal(exitCode)}`);

      const started = e.started_at;
      const finished = e.finished_at;
      const sIso = summarizeIso(started);
      const fIso = summarizeIso(finished);
      if (!sIso) add('fail', 'timestamps', `${key}:started`, `started_at 缺失或非法 ISO 时间: ${fmtVal(started)}`);
      if (!fIso) add('fail', 'timestamps', `${key}:finished`, `finished_at 缺失或非法 ISO 时间: ${fmtVal(finished)}`);
      if (sIso && fIso && Date.parse(fIso) < Date.parse(sIso)) add('fail', 'timestamps', `${key}:order`, `finished_at < started_at (${started} → ${finished})`);
      if (typeof e.duration_ms !== 'number' || e.duration_ms < 0) add('fail', 'timestamps', `${key}:duration`, `duration_ms 非法: ${fmtVal(e.duration_ms)}`);
      if (sIso && fIso && Date.parse(fIso) >= Date.parse(sIso)) add('pass', 'timestamps', `${key}:ok`, `${key} started/finished 合法 (${started} → ${finished})`);

      const cmd = e.command;
      const hasCmd = Array.isArray(cmd) ? cmd.length > 0 && cmd.every((x) => typeof x === 'string') : typeof cmd === 'string' && cmd.trim().length > 0;
      if (status === 'passed' || status === 'failed') {
        if (!hasCmd) add('fail', 'command', `${key}:missing`, `evidence ${key} status=${status} 但 command 缺失/为空（无法复现）`);
        else add('pass', 'command', `${key}:present`, `${key} command 已记录（${fmtVal(cmd, 160)}）`);
      } else if (!hasCmd && status === 'blocked' && (!e.reason || !e.next_action)) {
        add('fail', 'command', `${key}:missing`, `blocked evidence ${key} 既无 command 也无 reason+next_action`);
      }

      // status ↔ exit_code / evidence JSON 语义
      const reason = e.reason ?? e.error ?? null;
      if (status === 'passed') {
        if (exitCode !== 0) add('fail', 'status', `${key}:passed-exit`, `status=passed 要求 exit_code===0；实际=${fmtVal(exitCode)}`);
        if (exitCode === 0) add('pass', 'exit-code', `${key}:zero`, `${key} passed: exit_code=0`);
      } else if (status === 'failed') {
        if (exitCode === null && !reason) add('fail', 'status', `${key}:failed-null`, 'status=failed 且 exit_code=null 但无 error/reason 说明');
        if (exitCode === 0 && !reason) add('fail', 'status', `${key}:failed-zero`, 'status=failed 但 exit_code=0 且无 error/reason');
      } else if (status === 'blocked') {
        // Round5：blocked/skipped 不计入 passed/evidence_all_exit_zero；producer 若实际执行过（如 Doris exit 0 但 result=blocked），
        // 可保留真实 producer exit_code（整数）；未执行/缺 runlog 则 null。绝不因 exit_code=0 就计为 passed。
        if (exitCode !== null && !(typeof exitCode === 'number' && Number.isInteger(exitCode))) add('fail', 'status', `${key}:blocked-exit`, `status=blocked 的 producer exit_code 必须为整数或 null；实际=${fmtVal(exitCode)}`);
        if (!e.reason || !String(e.reason).trim()) add('fail', 'status', `${key}:blocked-reason`, 'status=blocked 必须提供非空 reason');
        if (!e.next_action || !String(e.next_action).trim()) add('fail', 'status', `${key}:blocked-next`, 'status=blocked 必须提供非空 next_action（后续动作）');
        if (e.reason && e.next_action) add('pass', 'status', `${key}:blocked-explained`, `${key} blocked 已说明 reason + next_action；不计入 passed / evidence_all_exit_zero`);
        if (json.status === 'passed' || json.status === 'ok' || json.summary?.ok === true) add('fail', 'status', `${key}:blocked-as-passed`, `status=blocked 但 evidence JSON 声称 passed/ok（blocked 不得伪装通过）`);
        if (e.status === 'passed') add('fail', 'status', `${key}:blocked-as-passed-summary`, 'blocked 项被计入 passed 汇总（不得计入 passed）');
      } else if (status === 'skipped') {
        if (exitCode !== null && !(typeof exitCode === 'number' && Number.isInteger(exitCode))) add('fail', 'status', `${key}:skipped-exit`, `status=skipped 的 producer exit_code 必须为整数或 null；实际=${fmtVal(exitCode)}`);
        if (!e.reason || !String(e.reason).trim()) add('fail', 'status', `${key}:skipped-reason`, 'status=skipped 必须提供非空 reason');
        if (json.status === 'passed' || json.summary?.ok === true) add('fail', 'status', `${key}:skipped-as-passed`, 'status=skipped 但 evidence JSON 声称 passed/ok');
      }
      if ((status === 'passed' || status === 'failed') && typeof json.exit_code === 'number' && typeof exitCode === 'number' && json.exit_code !== exitCode) {
        add('fail', 'exit-code', `${key}:vs-evidence`, `evidence JSON exit_code=${json.exit_code} ≠ 进程 exit_code=${exitCode}（status=${status}）`);
      }
      if (status === 'passed' && (json.status === 'blocked' || json.status === 'failed' || json.status === 'skipped')) add('fail', 'status', `${key}:json-contradiction`, `manifest status=passed 但 evidence JSON status=${fmtVal(json.status)}`);
      if (status === 'passed' && json.summary && typeof json.summary.ok === 'boolean' && json.summary.ok === false) add('fail', 'status', `${key}:json-not-ok`, 'manifest status=passed 但 evidence JSON summary.ok=false');

      // ---- data_source / mock signals ----
      const ds = e.data_source;
      if (VALID_DATA_SOURCES.includes(ds)) add('pass', 'data-source', `${key}:declared`, `data_source=${ds}`);
      else add('fail', 'data-source', `${key}:missing`, `data_source 缺失或非法: ${fmtVal(ds)}（必须 real|mock|mixed）`);
      // Round5：mock_signals 分类必须与 data_source/raw 实际信号一致（缺/mismatch FAIL，不是 warning）。
      const mockIssues = validateMockSignals(json);
      for (const it of mockIssues) {
        if (it.severity === 'fail') add('fail', 'mock-signals', `${key}:${it.code}`, it.message);
        else if (it.severity === 'warn') add('warn', 'mock-signals', `${key}:${it.code}`, it.message);
      }
      if (!mockIssues.some((i) => i.severity === 'fail')) add('pass', 'mock-signals', `${key}:consistent`, `data_source=${ds} 与 mock_signals 分类/raw 实际信号一致`);
      const mockCats = Array.isArray(json.mock_signals?.categories) ? json.mock_signals.categories : [];
      const mockSignals = { has_mock: mockCats.length > 0, mocked: mockCats.map((c) => (typeof c === 'string' ? c : c && (c.category + (c.detail ? ':' + c.detail : '')))).filter(Boolean) };
      if (ds === 'real' && mockSignals.has_mock) add('fail', 'data-source', `${key}:real-with-mock`, `data_source=real 但 evidence 含 mock 信号: ${mockSignals.mocked.slice(0, 4).join('; ')}`);
      else if (ds === 'real') add('pass', 'data-source', `${key}:real-consistent`, 'data_source=real 且 evidence 未发现 mock 信号（mock_signals.categories=[]）');
      const cls = vCls ? vCls[key] : null;
      if (verification && vCls) {
        if (!cls || typeof cls !== 'object') add('fail', 'verification', `${key}:missing`, `verification.classifications 缺 evidence ${key}`);
        else {
          const cl = String(cls.class ?? cls.kind ?? '').toLowerCase();
          const realClaim = cls.real === true || cl === 'real' || cl.startsWith('real');
          if (realClaim && mockSignals.has_mock) add('fail', 'verification', `${key}:mock-as-real`, `classification class=${fmtVal(cls.class)} real=${fmtVal(cls.real)} 但 evidence 含 mock 信号`);
          if (realClaim && ds !== 'real') add('fail', 'verification', `${key}:real-vs-ds`, `classification 声称 real（${fmtVal(cls.class)}）但 data_source=${fmtVal(ds)}`);
          if (cls.mocked === false && mockSignals.has_mock) add('fail', 'verification', `${key}:mocked-false`, `classification mocked=false 但 evidence 含 mock 信号`);
          if (cls.mocked === false && ds !== 'real') add('fail', 'verification', `${key}:mocked-false-vs-ds`, `classification mocked=false 但 data_source=${fmtVal(ds)}`);
          if (cls.mocked === true && ds === 'real') add('fail', 'verification', `${key}:mocked-true-vs-ds`, `classification mocked=true 但 data_source=real`);
          if (!cl) add('fail', 'verification', `${key}:class-missing`, `classification.class 缺失 for ${key}`);
        }
      }

      // ---- environment_id ----
      if (e.environment_id === undefined || e.environment_id === null || e.environment_id === '') add('fail', 'environment', `${key}:id-missing`, `evidence ${key} 缺 environment_id`);
      else {
        const reId = environmentIdentity(json, runlog?.runner_environment);
        if (!reId) add('fail', 'environment', `${key}:unverifiable`, `无法重算 environment_id（evidence.environment 与 runlog.runner_environment 均缺失）`);
        else if (reId.id !== e.environment_id) add('fail', 'environment', `${key}:id-mismatch`, `environment_id=${fmtVal(e.environment_id)} ≠ 重算值 ${reId.id}（来源 ${reId.source}）`);
        else add('pass', 'environment', `${key}:id`, `environment_id=${e.environment_id}（来源 ${reId.source}，重算一致）`);
        if (e.environment_summary && !deepEqual(e.environment_summary, reId?.summary)) add('fail', 'environment', `${key}:summary-mismatch`, 'environment_summary 与重算不一致');
      }

      // ---- summary vs detail & declared_only ----
      const derived = minimalBlocked || (status === 'blocked' || status === 'skipped') && e.summary === null
        ? { kind, supported: 'not_applicable', summary: null, derivation: {}, issues: [], notes: [] }
        : deriveEvidenceSummary(json, kind);
      const failIssues = derived.issues.filter((i) => i.severity === 'fail');
      for (const it of derived.issues) add(it.severity === 'fail' ? 'fail' : 'warn', 'summary', `${key}:${it.code}`, it.message);
      if (derived.supported === 'not_applicable') add('info', 'summary', `${key}:not-applicable`, `blocked/skipped 最小证据无结果明细：summary=null（未伪造通过）`);
      else if (!failIssues.length && derived.supported !== 'none') add('pass', 'summary', `${key}:derived`, `evidence ${key} summary 与明细重算一致（derived: ${Object.keys(derived.summary).join(', ') || '无'}）`);
      if (derived.supported === 'generic') add('warn', 'summary', `${key}:generic-kind`, `kind='${kind}' 未在显式适配表中：仅核对通用字段，其余字段需 declared_only`);
      if (derived.supported === 'none') add('fail', 'summary', `${key}:unsupported`, `kind='${kind}' 无可用派生规则（不能把 JSON 存在当通过）`);

      if (status === 'passed' || status === 'failed') {
        if (!e.summary || typeof e.summary !== 'object') add('fail', 'summary', `${key}:missing`, `status=${status} 的 evidence 必须有 summary 对象`);
        else if (derived.summary) {
          for (const need of ['total', 'passed', 'failed', 'warnings']) {
            if (typeof e.summary[need] !== 'number') add('fail', 'summary', `${key}:${need}:missing`, `manifest.evidence[${key}].summary.${need} 缺失/非数字（能派生的必需字段）`);
          }
          let compared = 0;
          for (const [sk, sv] of Object.entries(derived.summary)) {
            if (sk === 'metrics_verified' || sk === 'summary_verified') continue;
            if (!(sk in e.summary)) {
              add('fail', 'summary', `${key}:missing-${sk}`, `manifest.evidence[${key}].summary 缺少派生字段 ${sk}=${fmtVal(sv)}`);
              continue;
            }
            compared += 1;
            if (!deepEqual(e.summary[sk], sv)) add('fail', 'summary', `${key}:${sk}`, `manifest.evidence[${key}].summary.${sk}=${fmtVal(e.summary[sk])} ≠ 明细重算值 ${fmtVal(sv)}`);
          }
          if (!failIssues.length) add('pass', 'summary', `${key}:matches-manifest`, `manifest.evidence[${key}].summary 与重新派生值一致（比较 ${compared} 字段）`);
          if (status === 'passed') {
            if (typeof e.summary.failed === 'number' && e.summary.failed !== 0) add('fail', 'status', `${key}:passed-with-failed`, `status=passed 但 summary.failed=${e.summary.failed}`);
            if (typeof e.summary.failures === 'number' && e.summary.failures !== 0) add('fail', 'status', `${key}:passed-with-failures`, `status=passed 但 summary.failures=${e.summary.failures}`);
          }
        }
      }

      // declared_only coverage
      if (!minimalBlocked && !(derived.supported === 'not_applicable')) {
        const declaredSummary = json.summary && typeof json.summary === 'object' && !Array.isArray(json.summary) ? json.summary : {};
        const derivableKeys = new Set(Object.keys(derived.summary || {}));
        const expected = new Set();
        for (const k of derivableKeys) if (String(derived.derivation?.[k] || '').startsWith('declared')) expected.add(k);
        for (const k of Object.keys(declaredSummary)) if (!derivableKeys.has(k)) expected.add(k);
        const got = new Set((Array.isArray(e.declared_only) ? e.declared_only : []).map((d) => (typeof d === 'string' ? d : d && d.field)).filter(Boolean));
        const missing = [...expected].filter((k) => !got.has(k));
        const extra = [...got].filter((k) => !expected.has(k));
        if (missing.length) add('fail', 'declared-only', `${key}:missing`, `以下无法独立重算/声明字段未在 manifest.evidence[${key}].declared_only 中列出: ${missing.join(', ')}`);
        if (extra.length) add('fail', 'declared-only', `${key}:extra`, `declared_only 列出但并非“不可独立重算”的字段（可从明细重算或不存在）: ${extra.join(', ')}`);
        if (!missing.length && !extra.length) add('pass', 'declared-only', `${key}:coverage`, `declared_only 覆盖完整（${[...got].join(', ') || '无 declared_only 字段；全部可派生'}）`);
        if (Array.isArray(e.declared_only)) for (const d of e.declared_only) if (!d || typeof d !== 'object' || !d.reason) add('fail', 'declared-only', `${key}:reason`, `declared_only 条目需说明 reason（field=${fmtVal(d && d.field)}）`);
      }

      // ---- code/source binding (entry-level from runlog + evidence JSON-level) ----
      if (e.code_head !== codeHead) add('fail', 'binding', `${key}:code-head`, `evidence.code_head=${fmtVal(e.code_head)} ≠ manifest.code_head=${codeHead}`);
      else add('pass', 'binding', `${key}:code-head`, `evidence code_head=manifest code_head`);
      if (e.source_fingerprint_sha256 !== sourceFp) add('fail', 'binding', `${key}:fingerprint`, `evidence.source_fingerprint=${fmtVal(e.source_fingerprint_sha256)} ≠ manifest=${sourceFp}`);
      else add('pass', 'binding', `${key}:fingerprint`, `evidence source_fingerprint=manifest`);
      const exceptions = [...(Array.isArray(raw.baseline_exceptions) ? raw.baseline_exceptions : []), ...(e.baseline && typeof e.baseline === 'object' ? [e.baseline] : [])];
      const exception = exceptions.find((b) => b && typeof b.reason === 'string' && b.reason.trim() && ((b.git_head && b.git_head === json.git_head) || (b.source_fingerprint_sha256 && b.source_fingerprint_sha256 === json.source_fingerprint_sha256)));
      if (status === 'passed' || status === 'failed') {
        const jsonGit = json.git_head ?? json.code_head ?? null;
        const jsonFp = json.source_fingerprint_sha256 ?? json.source_fingerprint ?? null;
        // 证据脚本的 excludes 若不包含整个 docs/audit，会把其它未跟踪证据输出计入 untracked manifest → 其 JSON
        // worktree_clean=false / fingerprint 与 runlog（docs/audit 全排除）不同。若 dirty 全部在 docs/audit 下、
        // git_head 等于 code_head 且 source_stable!==false，则只作 warning（runlog clean state 为权威绑定）；
        // 其它源码 dirty/fingerprint 不一致仍 fail。
        const jsonDirty = [
          ...(Array.isArray(json.dirty_files) ? json.dirty_files : []),
          ...(Array.isArray(json.untracked_files) ? json.untracked_files.map((x) => (x && typeof x === 'object' ? x.path : x)) : []),
          ...(Array.isArray(json.tracked_changed_files) ? json.tracked_changed_files.map((x) => (x && typeof x === 'object' ? x.path : x)) : []),
        ].map((x) => String(x || '').replace(/\\/g, '/')).filter(Boolean);
        const onlyEvidenceDirty = jsonDirty.length > 0 && jsonDirty.every((f) => f === 'docs/audit' || f.startsWith('docs/audit/'));
        // 说明：严格模式以 runlog（证据执行时采集）为权威绑定，manifest.evidence 已要求 code_head/source_fingerprint；
        // evidence JSON 自身绑定字段若存在必须一致；某些脚本（如 Doris Python：code_head + worktree_clean + source_files_sha256，
        // 但没有 source_fingerprint_sha256）缺少 JSON 级 fingerprint → warning 而非 fail（runlog 已绑定 sha256+源码 state）。
        if (!jsonGit) add('warn', 'binding', `${key}:json-git-head-missing`, `evidence ${key} 的 JSON 未记录 git_head/code_head（绑定以 runlog + evidence sha256 为准）`);
        else if (jsonGit !== codeHead) {
          if (exception) add('warn', 'binding', `${key}:json-git-head-baseline`, `evidence JSON git_head=${jsonGit} ≠ code_head=${codeHead}；按 baseline 例外放行（${exception.reason}）`);
          else add('fail', 'binding', `${key}:json-git-head`, `evidence JSON git_head/code_head=${jsonGit} ≠ manifest code_head=${codeHead}`);
        }
        if (!jsonFp) add('warn', 'binding', `${key}:json-fingerprint-missing`, `evidence ${key} 的 JSON 未记录 source_fingerprint_sha256（绑定以 runlog 的 source fingerprint 为准）`);
        else if (jsonFp !== sourceFp) {
          if (exception) add('warn', 'binding', `${key}:json-fingerprint-baseline`, `evidence JSON source_fingerprint=${json.source_fingerprint_sha256} ≠ manifest=${sourceFp}；按 baseline 例外放行`);
          else if (jsonGit === codeHead && json.source_stable !== false && (json.worktree_clean === true || onlyEvidenceDirty)) add('warn', 'binding', `${key}:json-fingerprint-scope`, `evidence JSON source_fingerprint 与 runlog 不同（通常因脚本 excludes 未覆盖 docs/audit 证据输出；git_head/source_stable 一致，runlog 为准）；建议脚本显式排除 docs/audit 后重跑以消除 warning`);
          else add('fail', 'binding', `${key}:json-fingerprint`, `evidence JSON source_fingerprint=${jsonFp} ≠ manifest=${sourceFp}`);
        }
        if (json.worktree_clean === false) {
          // 某些脚本（如 Doris Python / jobs perf）的 git status 未排除 docs/audit 证据输出；若 dirty 全部在 docs/audit 下，
          // 则 JSON 级 worktree_clean=false 只是证据输出未跟踪，不否定 runlog 的 clean code state → warning。
          if (onlyEvidenceDirty) add('warn', 'binding', `${key}:json-worktree-evidence-only`, `evidence JSON worktree_clean=false 仅因 docs/audit 证据输出未跟踪（${jsonDirty.length} 项）；以 runlog clean state 为准（建议脚本排除 docs/audit 重跑消除 warning）`);
          else add('fail', 'binding', `${key}:json-worktree`, `evidence JSON worktree_clean=false${jsonDirty.length ? '（dirty: ' + jsonDirty.slice(0, 6).join(', ') + '）' : '（且无 dirty 清单）'}`);
        }
        if (json.source_stable === false) add('fail', 'binding', `${key}:json-stable`, 'evidence JSON source_stable=false');
        if (json.worktree_clean === true) {
          if (json.git_diff_binary_sha256 && json.git_diff_binary_sha256 !== EMPTY_SHA256) add('fail', 'binding', `${key}:json-clean-diff`, `evidence JSON worktree_clean=true 但 git_diff_binary_sha256 非空`);
          if (json.untracked_manifest_sha256 && json.untracked_manifest_sha256 !== EMPTY_SHA256) add('fail', 'binding', `${key}:json-clean-untracked`, `evidence JSON worktree_clean=true 但 untracked_manifest_sha256 非空`);
          if (Array.isArray(json.untracked_files) && json.untracked_files.length) add('fail', 'binding', `${key}:json-clean-files`, 'evidence JSON worktree_clean=true 但 untracked_files 非空');
        }
      } else if (json.git_head && json.git_head !== codeHead && !exception) add('fail', 'binding', `${key}:json-git-head`, `blocked/skipped evidence JSON git_head=${json.git_head} ≠ code_head=${codeHead}`);
      // runlog 记录一致性
      if (runlog) {
        const rr = runlogByKey.get(key);
        if (!rr) add('fail', 'runlog', `${key}:record-missing`, `runlog 缺少 evidence ${key} 的执行记录`);
        else {
          const pairs = [['status', e.status, rr.status], ['exit_code', e.exit_code, rr.exit_code], ['started_at', e.started_at, rr.started_at], ['finished_at', e.finished_at, rr.finished_at], ['command', e.command, rr.command_argv ?? rr.command ?? null]];
          const diff = pairs.filter(([, a, b]) => !deepEqual(a, b));
          if (diff.length) add('fail', 'runlog', `${key}:mismatch`, `manifest evidence 与 runlog 执行记录不一致: ${diff.map(([f, a, b]) => `${f}(manifest=${fmtVal(a)} runlog=${fmtVal(b)})`).join('; ')}`);
          else add('pass', 'runlog', `${key}:matches`, `manifest status/exit_code/时间/command 与 runlog 一致`);
          if (rr.evidence_file !== fileRel || rr.evidence_sha256 !== e.sha256 || rr.evidence_bytes !== e.bytes) add('fail', 'runlog', `${key}:evidence-hash`, 'runlog 记录的 evidence file/sha256/bytes 与 manifest/当前文件不一致');
        }
      }
      // ---- Round5: producer/validator separation & evidence JSON producer fields ----
      {
        const pfIssues = validateProducerFieldsInJson(json);
        for (const it of pfIssues) add(it.severity === 'fail' ? 'fail' : 'warn', 'producer-fields', `${key}:${it.code}`, it.message);
        if (!pfIssues.some((i) => i.severity === 'fail')) add('pass', 'producer-fields', `${key}:present`, 'evidence JSON producer 标准字段齐全且类型合法');
        const rrec = runlog ? runlogByKey.get(key) : null;
        const vrec = runlog ? validatorByKey.get(key) : null;
        const pe = e.producer && typeof e.producer === 'object' ? e.producer : null;
        if (!pe) add('fail', 'producer', `${key}:manifest-missing`, 'manifest.evidence.producer 对象缺失（producer 实际运行字段必须单独成组记录）');
        else {
          const exp = rrec ? {
            status: rrec.status,
            exit_code: rrec.exit_code ?? null,
            started_at: rrec.started_at ?? null,
            finished_at: rrec.finished_at ?? null,
            command: rrec.command_argv ?? rrec.command ?? null,
            code_head: rrec.code_head ?? null,
            source_fingerprint_sha256: rrec.source_fingerprint_sha256 ?? null,
            data_source: rrec.data_source ?? null,
            environment_id: rrec.environment_id ?? null,
          } : null;
          for (const f of PRODUCER_FIELDS) {
            if (!deepEqual(pe[f], json[f])) add('fail', 'producer', `${key}:${f}`, `manifest producer.${f}=${fmtVal(pe[f])} ≠ evidence JSON producer.${f}=${fmtVal(json[f])}`);
            if (exp && !deepEqual(pe[f], exp[f])) add('fail', 'producer', `${key}:runlog-${f}`, `manifest producer.${f}=${fmtVal(pe[f])} ≠ producer runlog.${f}=${fmtVal(exp[f])}`);
          }
          if (!exp) add('fail', 'producer', `${key}:runlog-missing`, 'manifest 记录了 producer 字段但 runlog 无 producer_run（缺原始 runlog → 不能 passed）');
          else if (!pfIssues.length) add('pass', 'producer', `${key}:matches`, 'manifest.producer == evidence JSON == producer runlog（status/exit/time/command/code_head/fp/data_source/environment_id）');
        }
        if (e.producer_status !== (rrec ? rrec.status : null)) add('fail', 'producer', `${key}:top-status`, `manifest.producer_status=${fmtVal(e.producer_status)} ≠ runlog=${fmtVal(rrec && rrec.status)}`);
        if (e.producer_exit_code !== (rrec ? rrec.exit_code ?? null : null)) add('fail', 'producer', `${key}:top-exit`, `manifest.producer_exit_code=${fmtVal(e.producer_exit_code)} ≠ runlog=${fmtVal(rrec && rrec.exit_code)}`);
        if (e.exit_code !== (rrec ? rrec.exit_code ?? null : null)) add('fail', 'producer', `${key}:exit-vs-producer`, `manifest.exit_code=${fmtVal(e.exit_code)} 不是 producer 真实退出码（runlog=${fmtVal(rrec && rrec.exit_code)}）；不能用 validator exit 0 填 producer 结果`);
        // validator 运行单独记录；不覆盖 producer 结果
        if (e.validator_status !== (vrec ? vrec.validator_status : null)) add('fail', 'validator', `${key}:status`, `manifest.validator_status=${fmtVal(e.validator_status)} ≠ validator runlog=${fmtVal(vrec && vrec.validator_status)}`);
        if (e.validator_exit_code !== (vrec ? vrec.validator_exit_code ?? null : null)) add('fail', 'validator', `${key}:exit`, `manifest.validator_exit_code=${fmtVal(e.validator_exit_code)} ≠ validator runlog=${fmtVal(vrec && vrec.validator_exit_code)}`);
        if (vrec) {
          for (const [f, a, b] of [['started_at', e.validator_started_at, vrec.validator_started_at], ['finished_at', e.validator_finished_at, vrec.validator_finished_at], ['command', e.validator_command, vrec.validator_command ?? null]]) {
            if (!deepEqual(a ?? null, b ?? null)) add('fail', 'validator', `${key}:${f}`, `manifest.validator_${f}=${fmtVal(a)} ≠ validator runlog=${fmtVal(b)}`);
          }
          if (vrec.evidence_sha256 !== e.sha256) add('fail', 'validator', `${key}:evidence-sha`, `validator runlog 检查的 evidence sha=${fmtVal(vrec.evidence_sha256)} ≠ manifest=${e.sha256}`);
        } else if (runlog) add('fail', 'validator', `${key}:missing`, `validator_runs 缺 ${key}：validator 未独立运行/未记录（不得把 producer passed 当 passed）`);
        if (vrec) {
          const vEqual = e.validator_status === vrec.validator_status && e.validator_exit_code === (vrec.validator_exit_code ?? null) && deepEqual(e.validator_started_at ?? null, vrec.validator_started_at ?? null) && deepEqual(e.validator_finished_at ?? null, vrec.validator_finished_at ?? null) && deepEqual(e.validator_command ?? null, vrec.validator_command ?? null);
          if (vEqual) add('pass', 'validator', `${key}:matches`, 'manifest validator* 与 validator runlog 一致（validator 独立记录，不作为 producer 结果）');
        }
        // overall status 推导：producer passed 且 validator passed/exit0 才 passed；producer passed+validator failed → failed；缺 validator → blocked
        let expectedOverall = 'blocked';
        if (!rrec) expectedOverall = 'blocked';
        else if (rrec.status === 'skipped') expectedOverall = 'skipped';
        else if (rrec.status === 'blocked') expectedOverall = 'blocked';
        else if (rrec.status === 'failed') expectedOverall = 'failed';
        else if (rrec.status === 'passed') {
          if (!vrec) expectedOverall = 'blocked';
          else if (vrec.validator_status === 'passed' && vrec.validator_exit_code === 0) expectedOverall = 'passed';
          else if (vrec.validator_status === 'blocked') expectedOverall = 'blocked';
          else expectedOverall = 'failed';
        } else expectedOverall = 'failed';
        if (e.status !== expectedOverall) add('fail', 'status', `${key}:overall-mismatch`, `manifest.status=${fmtVal(e.status)} ≠ 由 producer(${fmtVal(rrec && rrec.status)}/exit ${fmtVal(rrec && rrec.exit_code)}) + validator(${fmtVal(vrec && vrec.validator_status)}/exit ${fmtVal(vrec && vrec.validator_exit_code)}) 推导的整体状态 ${expectedOverall}`);
        if (rrec && rrec.status === 'passed' && vrec && vrec.validator_status === 'failed' && e.status === 'passed') add('fail', 'status', `${key}:validator-failed-but-passed`, 'producer exit 0 但 validator 失败 → 整体不得 passed');
        if (rrec && rrec.status === 'failed' && vrec && vrec.validator_exit_code === 0 && e.status === 'passed') add('fail', 'status', `${key}:producer-failed-but-passed`, 'producer exit!=0 但 validator 能读 JSON → 整体不得 passed');
        if (rrec && e.status === 'passed' && e.exit_code !== 0) add('fail', 'status', `${key}:passed-producer-exit`, '整体 passed 但 producer exit_code≠0');
        // payload 投影：wrapper 只增补元数据，不得改变测量 payload
        if (e.payload_projection_sha256) {
          const pp = payloadProjectionSha256(json);
          if (pp !== e.payload_projection_sha256) add('fail', 'payload', `${key}:projection`, `evidence payload 投影=${pp} ≠ manifest producer runlog payload_projection=${e.payload_projection_sha256}`);
          else add('pass', 'payload', `${key}:projection`, 'evidence payload 投影与 producer runlog 一致（wrapper 仅补元数据）');
        } else if (rrec) add('warn', 'payload', `${key}:projection-missing`, 'producer runlog 未记录 payload_projection_sha256');
      }

    }

    // ---------- Round5: head_at_generation / report_commit 可复核 ----------
    {
      const currentHead = (gitTry(ROOT, ['rev-parse', 'HEAD']).out || '').trim() || null;
      const requireRemote = args.requireRemote === true || args['require-remote'] === true || process.env.ROUND5_REQUIRE_REMOTE === '1';
      if (!raw.head_at_generation) add('fail', 'head-at-generation', 'missing', 'manifest 缺 head_at_generation');
      else {
        const hf = analyzeHeadFix({ root: ROOT, manifest: raw, headSha: currentHead, codeHead, evidenceHead, branch, headAtGeneration: raw.head_at_generation, requireRemote, role: 'head_at_generation' });
        for (const c of hf.checks) add(c.status === 'pass' ? 'pass' : c.status, 'head-at-generation', String(c.id).replace(/^head_at_generation:/, ''), c.message);
        const allowedRoles = ['code_head', 'evidence_head', 'post_evidence_generation_head', 'draft_generation_head'];
        if (!allowedRoles.includes(raw.head_at_generation_role)) add('fail', 'head-at-generation', 'role', `manifest.head_at_generation_role=${fmtVal(raw.head_at_generation_role)} 非法；须说明是 code_head / evidence_head / post_evidence_generation_head`);
        else add('pass', 'head-at-generation', 'role-declared', `head_at_generation_role=${raw.head_at_generation_role}（${raw.head_at_generation_role === 'evidence_head' ? '证据 commit' : raw.head_at_generation_role === 'code_head' ? '代码 commit' : '证据后的报告/交付生成 commit'}）`);
        if (raw.generation && raw.generation.head_at_generation && raw.generation.head_at_generation !== raw.head_at_generation) add('fail', 'head-at-generation', 'generation-mismatch', `manifest.generation.head_at_generation=${raw.generation.head_at_generation} ≠ head_at_generation=${raw.head_at_generation}`);
        if (!raw.head_at_generation_ancestry || typeof raw.head_at_generation_ancestry !== 'object') add('warn', 'head-at-generation', 'ancestry-record-missing', 'manifest 未记录 head_at_generation_ancestry（checker 已实时校验 ancestry）');
      }
      // ----- report_commit：首次交付报告/manifest 的 commit（可在后续提交回填引用） -----
      const rc = raw.report_commit;
      if (!rc) add('fail', 'report-commit', 'missing', 'manifest.report_commit 缺失：round5 要求报告包含真实 report commit；先提交 delivery report commit C，再用 --report-commit=C 重建 report/manifest 并提交后续 commit');
      else if (!/^[0-9a-f]{40}$/.test(String(rc))) add('fail', 'report-commit', 'format', `report_commit 格式非法: ${fmtVal(rc)}`);
      else if (!gitCommitExists(ROOT, rc)) add('fail', 'report-commit', 'exists', `report_commit=${rc} 在仓库对象库不存在`);
      else {
        add('pass', 'report-commit', 'exists', `report_commit=${rc} 存在且为 commit`);
        if (evidenceHead && !gitIsAncestor(ROOT, evidenceHead, rc)) add('fail', 'report-commit', 'evidence-ancestor', `evidence_head=${evidenceHead} 不是 report_commit=${rc} 的祖先`);
        else if (evidenceHead) add('pass', 'report-commit', 'evidence-ancestor', `evidence_head 是 report_commit 的祖先/相等`);
        if (currentHead && !gitIsAncestor(ROOT, rc, currentHead)) add('fail', 'report-commit', 'ancestor-of-head', `report_commit=${rc} 不是当前 HEAD=${currentHead} 的祖先/相等`);
        else add('pass', 'report-commit', 'ancestor-of-head', `report_commit 在当前 HEAD 历史内（ancestor/equal）`);
        const rcReportRel = raw.report ? repoRel(raw.report.path ?? raw.report.file ?? '', ROOT) || null : null;
        if (!rcReportRel) add('fail', 'report-commit', 'report-path-missing', 'manifest.report 缺路径，无法核对 report_commit 是否包含报告');
        else if (!gitTry(ROOT, ['cat-file', '-e', `${rc}:${rcReportRel}`]).ok) add('fail', 'report-commit', 'report-not-in-commit', `report_commit=${rc} 的 tree 中不存在 ${rcReportRel}（report commit 必须包含报告）`);
        else add('pass', 'report-commit', 'report-in-commit', `report_commit=${rc} 包含报告 ${rcReportRel}`);
        if (rcReportRel) {
          const rtxt = existsSync(path.join(ROOT, rcReportRel)) ? readFileSync(path.join(ROOT, rcReportRel), 'utf8') : null;
          if (rtxt && rtxt.includes(String(rc))) add('pass', 'report-commit', 'in-report-text', `报告正文包含完整 report_commit SHA ${rc}`);
          else add('fail', 'report-commit', 'not-in-report-text', `报告正文未包含完整 report_commit SHA ${rc}（报告必须包含 report commit）`);
        }
        if (raw.report_commit_info && raw.report_commit_info.commit && raw.report_commit_info.commit !== rc) add('fail', 'report-commit', 'info-mismatch', `report_commit_info.commit=${raw.report_commit_info.commit} ≠ report_commit=${rc}`);
        if (raw.report_commit_info && raw.report_commit_info.report_sha256_at_commit) {
          const atCommit = gitShowSha256(ROOT, rc, rcReportRel);
          if (atCommit && atCommit.sha256 !== raw.report_commit_info.report_sha256_at_commit) add('fail', 'report-commit', 'report-sha-info', `report_commit_info.report_sha256_at_commit=${raw.report_commit_info.report_sha256_at_commit} ≠ ${rc} 中实际=${atCommit.sha256}`);
          else if (atCommit) add('pass', 'report-commit', 'report-sha-info', `report_commit_info.report_sha256_at_commit 与 ${rc} 中报告 blob 一致（若后续 commit 更新报告，当前报告 hash 由 manifest.report 校验）`);
        }
      }
      if (raw.head_at_generation_role === 'code_head' || raw.head_at_generation_role === 'evidence_head' || raw.head_at_generation_role === 'post_evidence_generation_head' || raw.head_at_generation_role === 'draft_generation_head') {
        // role 语义说明已在上方记录；head_at_generation 可以是报告/manifest 后续提交（ancestor-of-head 已硬校验），不能是孤立 SHA。
      }
    }


    // ---------- evidence_all_exit_zero（checker 计算，不得采信 manifest 自证） ----------
    {
      const applicable = entries.filter((e) => e && (e.status === 'passed' || e.status === 'failed'));
      const blocked = entries.filter((e) => e && e.status === 'blocked');
      const skipped = entries.filter((e) => e && e.status === 'skipped');
      let exitZero = 0;
      let nonzero = 0;
      let missing = 0;
      for (const e of applicable) {
        if (typeof e.exit_code === 'number' && Number.isInteger(e.exit_code)) {
          if (e.exit_code === 0) exitZero += 1;
          else nonzero += 1;
        } else missing += 1;
      }
      evidenceAllExitZero = applicable.length > 0 && nonzero === 0 && missing === 0 && exitZero === applicable.length;
      exitSummary = { applicable: applicable.length, exit_zero: exitZero, nonzero, missing_exit: missing, blocked: blocked.length, skipped: skipped.length };
      if (evidenceAllExitZero) add('pass', 'exit-summary', 'all-exit-zero', `evidence_all_exit_zero=true（适用 ${applicable.length} 项全部 exit_code=0；blocked=${blocked.length} skipped=${skipped.length} 不参与）`);
      else add('warn', 'exit-summary', 'not-all-exit-zero', `evidence_all_exit_zero=false（适用 ${applicable.length} 项: exit0=${exitZero} nonzero=${nonzero} missing=${missing}；blocked=${blocked.length} skipped=${skipped.length} 不参与）`);
      if ('evidence_all_exit_zero' in raw) {
        if (raw.evidence_all_exit_zero === evidenceAllExitZero) add('pass', 'exit-summary', 'claim', `manifest.evidence_all_exit_zero=${raw.evidence_all_exit_zero} 与 checker 计算一致`);
        else add('fail', 'exit-summary', 'claim', `manifest.evidence_all_exit_zero=${fmtVal(raw.evidence_all_exit_zero)} 与 checker 按真实 exit_code 计算值 ${evidenceAllExitZero} 不符（须由 checker 计算，不能自证）`);
      } else add('pass', 'exit-summary', 'no-self-claim', 'manifest 未自证 evidence_all_exit_zero（由 checker 计算）');
      // blocked 可解释性：存在 blocked 但 open_items 无相关描述时提示
      if (blocked.length && Array.isArray(raw.open_items) && raw.open_items.length) {
        const oi = raw.open_items.join('\n');
        for (const b of blocked) {
          const mention = (b.reason && oi.includes(String(b.reason).slice(0, 24))) || /(doris|blocked|阻塞|未验证|unavailable)/i.test(oi);
          if (!mention) add('warn', 'status', `${b.key}:open-item`, `blocked evidence ${b.key} 的 reason/后续动作未在 open_items 中说明`);
        }
      }
    }

    // ---------- screenshots ----------
    if (Array.isArray(raw.screenshots)) {
      if (!raw.screenshots.length) add('warn', 'screenshots', 'empty', 'manifest.screenshots 为空（截图数为 0；若本轮有截图请检查 spec）');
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
        if (sc.count !== current.length) { ok = false; add('fail', 'screenshots', `${sc.key}:count`, `截图数量不一致: manifest=${fmtVal(sc.count)} 实际=${current.length}（${dir}）`); }
        if (sc.images !== undefined && sc.images !== images) { ok = false; add('fail', 'screenshots', `${sc.key}:images`, `图片数量不一致: ${fmtVal(sc.images)} vs ${images}`); }
        if (sc.bytes_total !== undefined && sc.bytes_total !== bytesTotal) { ok = false; add('fail', 'screenshots', `${sc.key}:bytes`, `截图总字节不一致: ${fmtVal(sc.bytes_total)} vs ${bytesTotal}`); }
        if (sc.tree_sha256 !== undefined && sc.tree_sha256 !== treeSha) { ok = false; add('fail', 'screenshots', `${sc.key}:tree`, `截图 tree_sha256 不一致: ${fmtVal(sc.tree_sha256)} vs ${treeSha}`); }
        if (Array.isArray(sc.files)) {
          if (!deepEqual(sc.files, current)) {
            ok = false;
            add('fail', 'screenshots', `${sc.key}:files`, '截图逐文件清单（path/bytes/sha256）与实时目录不一致');
          }
        } else { ok = false; add('fail', 'screenshots', `${sc.key}:files-missing`, 'strict manifest 截图条目缺逐文件 sha256 清单'); }
        if (ok) add('pass', 'screenshots', `${sc.key}:match`, `${dir}：${current.length} 文件（${images} 图片, ${bytesTotal} bytes）与 manifest 一致`);
      }
    } else add('fail', 'screenshots', 'missing', 'manifest 缺 screenshots 数组');

    // ---------- source_line_counts / baseline / test_files ----------
    const liveOrBlob = (file) => {
      const abs = path.join(ROOT, file);
      if (existsSync(abs) && statSync(abs).isFile()) {
        const buf = readFileSync(abs);
        const l = countTextLines(buf);
        return { source: 'live', total_lines: l.total_lines, non_empty_lines: l.non_empty_lines, bytes: buf.length, sha256: sha256Buffer(buf) };
      }
      if (codeHead) {
        const blob = gitBlobText(ROOT, codeHead, file);
        if (blob !== null) {
          const buf = Buffer.from(blob, 'utf8');
          const l = countTextLines(buf);
          return { source: `code_head:${codeHead}`, total_lines: l.total_lines, non_empty_lines: l.non_empty_lines, bytes: buf.length, sha256: sha256Buffer(buf) };
        }
      }
      return null;
    };
    const srcCounts = Array.isArray(raw.source_line_counts) ? raw.source_line_counts : [];
    if (!srcCounts.length) add('fail', 'line-counts', 'missing', 'manifest 无 source_line_counts：文件行数/字节数无法自动核对');
    const srcCountMap = new Map();
    for (const lc of srcCounts) {
      const rel = repoRel(lc.file || '', ROOT);
      if (!rel) { add('fail', 'line-counts', `${fmtVal(lc.file)}:path`, `source_line_counts 路径非法`); continue; }
      srcCountMap.set(rel, lc);
      const actual = liveOrBlob(rel);
      if (!actual) {
        if (lc.exists === false) add('warn', 'line-counts', `${rel}:missing`, `source 文件不存在（manifest 标 exists=false）: ${rel}`);
        else add('fail', 'line-counts', `${rel}:missing`, `source 文件不存在且 code_head blob 也无法读取: ${rel}`);
        continue;
      }
      if (lc.exists === false) add('warn', 'line-counts', `${rel}:exists-flag`, `manifest 标 exists=false，但可读到文件 ${rel}（请重新生成）`);
      let matched = true;
      for (const f of ['total_lines', 'non_empty_lines', 'bytes', 'sha256']) {
        if (lc[f] !== undefined && lc[f] !== null && !deepEqual(lc[f], actual[f])) {
          matched = false;
          add('fail', 'line-counts', `${rel}:${f}`, `${rel} ${f}: manifest=${fmtVal(lc[f])} 实际=${fmtVal(actual[f])}（${actual.source}）`);
        }
      }
      if (matched && lc.total_lines !== undefined) add('pass', 'line-counts', `${rel}:match`, `${rel}: total_lines=${actual.total_lines}, non_empty_lines=${actual.non_empty_lines}, bytes=${actual.bytes}（${actual.source}）`);
    }
    // baseline line counts（前后规模）
    if (raw.baseline_head) {
      if (!gitCommitExists(ROOT, raw.baseline_head)) add('fail', 'line-baseline', 'head-missing', `baseline_head=${raw.baseline_head} 不存在`);
      else if (!Array.isArray(raw.baseline_line_counts) || !raw.baseline_line_counts.length) add('warn', 'line-baseline', 'missing', 'manifest 有 baseline_head 但无 baseline_line_counts（前后文件规模无法自动核对）');
      else {
        for (const lc of raw.baseline_line_counts) {
          const rel = repoRel(lc.file || '', ROOT);
          if (!rel) { add('fail', 'line-baseline', `${fmtVal(lc.file)}:path`, 'baseline_line_counts 路径非法'); continue; }
          const blob = gitBlobText(ROOT, raw.baseline_head, rel);
          if (blob === null) {
            if (lc.exists === false) add('pass', 'line-baseline', `${rel}:absent`, `${rel} 在 baseline 不存在（新增文件）`);
            else add('fail', 'line-baseline', `${rel}:missing`, `baseline 中不存在 ${rel} 但 manifest 标 exists=true`);
            continue;
          }
          const buf = Buffer.from(blob, 'utf8');
          const l = countTextLines(buf);
          const actual = { total_lines: l.total_lines, non_empty_lines: l.non_empty_lines, bytes: buf.length, sha256: sha256Buffer(buf) };
          let matched = true;
          for (const f of ['total_lines', 'non_empty_lines', 'bytes', 'sha256']) if (lc[f] !== undefined && lc[f] !== null && !deepEqual(lc[f], actual[f])) { matched = false; add('fail', 'line-baseline', `${rel}:${f}`, `baseline ${f} 不一致: manifest=${fmtVal(lc[f])} 实际=${fmtVal(actual[f])}`); }
          if (matched) add('pass', 'line-baseline', `${rel}:match`, `${rel} @baseline total_lines=${actual.total_lines}`);
        }
      }
    }
    // test files
    if (!Array.isArray(raw.test_files) || !raw.test_files.length) add('fail', 'test-files', 'missing', 'manifest.test_files 为空/缺失：任务书要求保存测试文件 SHA256（spec.test_files 或 test_files_from_git_diff）');
    else {
      for (const tf of raw.test_files) {
        const rel = repoRel(tf.file || '', ROOT);
        if (!rel) { add('fail', 'test-files', `${fmtVal(tf.file)}:path`, 'test_files 路径非法'); continue; }
        const actual = liveOrBlob(rel);
        if (!actual) { add('fail', 'test-files', `${rel}:missing`, `测试文件不存在: ${rel}`); continue; }
        let matched = true;
        for (const f of ['sha256', 'bytes', 'total_lines']) if (tf[f] !== undefined && tf[f] !== null && !deepEqual(tf[f], actual[f])) { matched = false; add('fail', 'test-files', `${rel}:${f}`, `测试文件 ${f} 不一致: manifest=${fmtVal(tf[f])} 实际=${fmtVal(actual[f])}`); }
        if (matched) add('pass', 'test-files', `${rel}:match`, `${rel} sha256=${actual.sha256.slice(0, 12)}… bytes=${actual.bytes}`);
      }
    }

    // ---------- report & claims ----------
    let reportRel = null;
    if (raw.report && typeof raw.report === 'object') {
      const rp = raw.report.path ?? raw.report.file ?? null;
      reportRel = rp ? repoRel(rp, ROOT) || rp : null;
    }
    let reportText = null;
    if (!raw.report || typeof raw.report !== 'object') add('fail', 'report', 'missing', 'strict manifest 必须有 report{path,sha256,bytes}（报告未生成/未绑定）');
    else if (!reportRel) add('fail', 'report', 'path', `report 路径非法: ${fmtVal(raw.report.path ?? raw.report.file)}`);
    else if (!existsSync(path.join(ROOT, reportRel))) add('fail', 'report', 'file-missing', `报告不存在: ${reportRel}`);
    else {
      const h = hashFile(path.join(ROOT, reportRel));
      if (h.sha256 === raw.report.sha256 && h.bytes === raw.report.bytes) add('pass', 'report', 'hash', `${reportRel} sha256/bytes 与 manifest 一致 (${h.bytes} bytes)`);
      else add('fail', 'report', 'hash', `报告 sha256/bytes 不一致: manifest=${fmtVal(raw.report.sha256)}/${fmtVal(raw.report.bytes)} 实际=${h.sha256}/${h.bytes}（报告可能在 manifest 后被修改/未重新生成）`);
      reportText = readFileSync(path.join(ROOT, reportRel), 'utf8');
    }
    if (reportOverrideAbs) {
      if (!existsSync(reportOverrideAbs)) add('fail', 'report', 'override-missing', `--report 文件不存在: ${reportOverrideRel}`);
      else add('info', 'report', 'override', `--report 覆盖: ${reportOverrideRel}`);
    }
    if (reportText) {
      if (codeHead && reportText.includes(codeHead)) add('pass', 'report', 'contains-code-head', '报告包含完整 code_head SHA');
      else add('fail', 'report', 'contains-code-head', `报告未包含完整 code_head SHA (${codeHead})`);
      if (evidenceHead && typeof evidenceHead === 'string' && reportText.includes(evidenceHead)) add('pass', 'report', 'contains-evidence-head', '报告包含完整 evidence_head SHA');
      else add('fail', 'report', 'contains-evidence-head', `报告未包含完整 evidence_head SHA (${fmtVal(evidenceHead)})`);
      const missingKeys = entries.map((e) => e.key).filter((k) => !reportText.includes(String(k)));
      if (missingKeys.length) add('fail', 'report', 'contains-evidence-keys', `报告未提及以下 evidence key: ${missingKeys.join(', ')}`);
      else add('pass', 'report', 'contains-evidence-keys', `报告包含全部 ${entries.length} 个 evidence key`);
      for (const e of entries.filter((x) => x.status === 'blocked')) {
        if (e.reason && reportText.includes(String(e.reason).slice(0, Math.min(30, String(e.reason).length)))) add('pass', 'report', `blocked-reason:${e.key}`, `报告包含 blocked evidence ${e.key} 的 reason 片段`);
        else add('warn', 'report', `blocked-reason:${e.key}`, `报告未逐字包含 blocked evidence ${e.key} 的 reason 片段（需人工确认已说明阻塞原因）`);
      }
    }

    // report claims（严格模式必须非空）
    const claims = Array.isArray(raw.report_claims) ? raw.report_claims : [];
    if (!claims.length) add('fail', 'report-claims', 'empty', 'manifest.report_claims 为空：报告中的行数声明必须可机器核对（build_round5_report 自动生成 claims sidecar）');
    const readReportText = (rel) => {
      if (!rel) return null;
      const abs = path.resolve(ROOT, rel);
      return existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, 'utf8') : null;
    };
    for (let i = 0; i < claims.length; i++) {
      const c = claims[i] || {};
      const cid = c.id || `claim-${i + 1}`;
      const rel = c.file ? repoRel(c.file, ROOT) : null;
      const lc = rel ? srcCountMap.get(rel) : null;
      if (!lc) { add('fail', 'report-claims', `${cid}:file`, `claim ${cid}: file=${fmtVal(c.file)} 不在 manifest.source_line_counts 中`); continue; }
      if (lc.exists === false || lc.total_lines === null || lc.total_lines === undefined) add('fail', 'report-claims', `${cid}:line-missing`, `claim ${cid}: ${rel} 的 total_lines 不可用`);
      else if (c.value !== lc.total_lines) add('fail', 'report-claims', `${cid}:value`, `claim ${cid}（${rel}）: 声明 ${fmtVal(c.value)} 行 ≠ manifest total_lines=${lc.total_lines}；text=${fmtVal(c.text)}`);
      else add('pass', 'report-claims', `${cid}:value`, `claim ${cid}: value=${c.value} == total_lines`);
      const claimReportRel = c.report ? repoRel(c.report, ROOT) || c.report : reportOverrideRel || reportRel;
      const text = readReportText(claimReportRel);
      if (text === null) add('fail', 'report-claims', `${cid}:report-missing`, `claim ${cid}: 找不到用于文本核对的报告（${fmtVal(claimReportRel)}）`);
      else if (!c.text || !text.includes(c.text)) add('fail', 'report-claims', `${cid}:text`, `claim ${cid}: 报告 ${claimReportRel} 中未找到文本 ${fmtVal(c.text)}`);
      else {
        add('pass', 'report-claims', `${cid}:text`, `claim ${cid}: 报告包含文本 ${fmtVal(c.text)}`);
        if (!String(c.text).includes(String(c.value))) add('fail', 'report-claims', `${cid}:text-no-value`, `claim ${cid}: text 未包含 value=${c.value}（claim 自相矛盾）`);
      }
    }

    // ---------- extra artifacts ----------
    for (const art of Array.isArray(raw.extra_artifacts) ? raw.extra_artifacts : []) {
      const rel = repoRel(art.file || '', ROOT);
      if (!rel || !existsSync(path.join(ROOT, rel))) { add('fail', 'artifact', `${art.key}:exists`, `artifact 不存在: ${fmtVal(art.file)}`); continue; }
      const h = hashFile(path.join(ROOT, rel));
      if (h.sha256 === art.sha256 && h.bytes === art.bytes) add('pass', 'artifact', `${art.key}:hash`, `${rel} sha256/bytes 一致`);
      else add('fail', 'artifact', `${art.key}:hash`, `${rel} sha256/bytes 不一致`);
    }

    // ---------- CI semantics ----------
    const ci = raw.ci && typeof raw.ci === 'object' ? raw.ci : null;
    if (!ci) add('warn', 'ci', 'missing', 'manifest 无 ci 字段：CI 状态未声明（不能从 .github 文件存在推断已运行）');
    else {
      const status = String(ci.status ?? '').toLowerCase();
      const successClaim = ['verified', 'passed', 'success', 'ok', 'completed', '已运行', '已验证'].includes(status);
      const blockedClaim = /block|external|pending|not_configured|not_declared|disabled/.test(status);
      if (!status) add('fail', 'ci', 'status-missing', 'ci.status 缺失');
      else if (successClaim) add('info', 'ci', 'status', `ci.status=${status}（声称已运行/已验证，需 URL + workflow 证据）`);
      else if (blockedClaim) add('pass', 'ci', 'status', `ci.status=${ci.status}；workflow_in_main=${fmtVal(ci.workflow_in_main)} actions_run=${fmtVal(ci.actions_run)}`);
      else add('warn', 'ci', 'status-unknown', `ci.status 未识别: ${fmtVal(ci.status)}`);
      const actionsRun = ci.actions_run === true;
      const workflowInMain = ci.workflow_in_main === true;
      if (actionsRun) {
        if (!workflowInMain) add('fail', 'ci', 'run-without-main', 'ci.actions_run=true 但 workflow_in_main!==true');
        if (typeof ci.actions_url !== 'string' || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+/.test(ci.actions_url)) add('fail', 'ci', 'run-without-url', `actions_run=true 但 actions_url 缺失/非法: ${fmtVal(ci.actions_url)}`);
        else add('pass', 'ci', 'run-url', `actions_run=true 且有 run URL: ${ci.actions_url}（未联网验证 URL 可访问性）`);
      } else if (successClaim) add('fail', 'ci', 'verified-not-run', `ci.status=${status} 声称已验证，但 actions_run 不是 true`);
      else if (blockedClaim) add('pass', 'ci', 'not-run', `actions_run=${fmtVal(ci.actions_run)}：未声称 Actions 已运行`);
      if (workflowInMain) {
        const wf = codeHead ? gitWorkflowFilesAt(ROOT, codeHead) : [];
        if (!wf.length) add('fail', 'ci', 'workflow-not-in-code-head', `ci.workflow_in_main=true 但 code_head 的 .github/workflows 下没有 workflow 文件`);
        else add('pass', 'ci', 'workflow-in-code-head', `code_head workflow: ${wf.join(', ')}`);
        if (successClaim && !actionsRun) add('fail', 'ci', 'verified-not-run-main', 'ci 声称 verified 且 workflow_in_main=true，但 actions_run 不是 true');
      }
      if (ci.workflow_file_pending_exists === true && !workflowInMain && !actionsRun) add('info', 'ci', 'pending-file-not-run', `pending workflow 文件存在（${ci.workflow_file_pending}）≠ 已进 main/已运行`);
      if (ci.workflow_sha256 && ci.workflow_file_pending_sha256 && ci.workflow_sha256 !== ci.workflow_file_pending_sha256) add('warn', 'ci', 'workflow-sha', 'ci.workflow_sha256 与 pending 文件 sha256 不一致');
    }

    // ---------- open items ----------
    if (!Array.isArray(raw.open_items)) add('warn', 'open-items', 'missing', 'manifest 无 open_items 数组');
    else {
      const oi = raw.open_items.join('\n');
      if (ci && /block|external|pending|not_declared/.test(String(ci.status ?? '').toLowerCase())) {
        if (!/(ci|github|workflow|actions|流水线|工作流)/i.test(oi)) add('warn', 'open-items', 'ci-not-mentioned', 'ci.status 阻塞/未运行，但 open_items 未提及 CI/GitHub Actions');
        else add('pass', 'open-items', 'ci-mentioned', 'open_items 记录了 CI 阻塞/未运行状态');
      }
      if (verification && verification.real_environment_verified !== true) {
        const nv = Array.isArray(verification.not_verified) ? verification.not_verified.join('\n') : '';
        if (!/(真实|real|hana|doris|gpu|硬件|hardware|screen reader|屏幕阅读器|触屏|ime)/i.test(oi + '\n' + nv)) add('warn', 'open-items', 'real-env-not-mentioned', '真实环境未验证，但 open_items/not_verified 未提及');
        else add('pass', 'open-items', 'real-env-mentioned', 'open_items/not_verified 提及了未验证真实环境');
      }
    }

    // ---------- evidence_head content ----------
    if (typeof evidenceHead === 'string' && /^[0-9a-f]{40}$/.test(evidenceHead) && gitCommitExists(ROOT, evidenceHead)) {
      let missing = 0;
      let shaBad = 0;
      let checked = 0;
      const missList = [];
      const checkAtHead = (rel, expectedSha, label) => {
        checked += 1;
        const blob = gitShowSha256(ROOT, evidenceHead, rel);
        if (!blob) { missing += 1; if (missList.length < 12) missList.push(label); }
        else if (expectedSha && blob.sha256 !== expectedSha) { shaBad += 1; if (missList.length < 12) missList.push(label + '(sha)'); }
      };
      for (const e of entries) {
        const rel = repoRel(e.file || '', ROOT);
        if (rel) checkAtHead(rel, e.sha256, rel);
      }
      for (const art of Array.isArray(raw.extra_artifacts) ? raw.extra_artifacts : []) {
        const rel = repoRel(art.file || '', ROOT);
        if (rel) checkAtHead(rel, art.sha256, rel);
      }
      if (raw.runlog && raw.runlog.path) {
        const rel = repoRel(raw.runlog.path, ROOT) || raw.runlog.path;
        checkAtHead(rel, raw.runlog.sha256, rel);
      }
      if (reportRel && raw.report && raw.report.sha256) {
        const blob = gitShowSha256(ROOT, evidenceHead, reportRel);
        if (blob) { checked += 1; if (blob.sha256 !== raw.report.sha256) { shaBad += 1; missList.push(reportRel + '(sha)'); } else add('pass', 'evidence-head', 'report-in-head', `报告也在 evidence_head 中且 sha 一致: ${reportRel}`); }
        else add('info', 'evidence-head', 'report-later', `报告不在 evidence_head 中（在后续交付 commit 中；其 hash 已在 live 校验）: ${reportRel}`);
      }
      let screenChecked = 0;
      let screenMissing = 0;
      for (const sc of Array.isArray(raw.screenshots) ? raw.screenshots : []) {
        const dir = String(sc.dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
        const tree = gitTreePaths(ROOT, evidenceHead, dir);
        if (tree === null) { screenMissing += Array.isArray(sc.files) ? sc.files.length : sc.count || 0; continue; }
        const set = new Set(tree);
        for (const f of Array.isArray(sc.files) ? sc.files : []) { screenChecked += 1; if (!set.has(f.path)) screenMissing += 1; }
      }
      if (missing || shaBad || screenMissing) add('fail', 'evidence-head', 'content', `evidence_head=${evidenceHead} 内容不一致: 缺失 ${missing}、sha 不一致 ${shaBad}、截图缺失 ${screenMissing}/${screenChecked}${missList.length ? '；例: ' + missList.join(', ') : ''}`);
      else add('pass', 'evidence-head', 'content', `evidence_head=${evidenceHead} 包含所列 evidence/runlog/artifacts（${checked} 个文件 sha 一致）与 ${screenChecked} 个截图路径`);
    }

    // ---------- stale + live source ----------
    const liveExcl = strictExcludesForLive(raw, manifestRel, jsonRel, reportOverrideRel);
    const live = collectSourceState({ cwd: ROOT, exclude: liveExcl });
    liveMeta = {
      collected_at: new Date().toISOString(),
      git_head: live.git_head,
      branch: live.git_branch,
      worktree_clean: live.worktree_clean,
      git_diff_binary_sha256: live.git_diff_binary_sha256,
      untracked_manifest_sha256: live.untracked_manifest_sha256,
      source_fingerprint_sha256: live.source_fingerprint_sha256,
      excluded_from_source_hash: liveExcl,
      matches_manifest_source: live.git_head === codeHead && live.source_fingerprint_sha256 === sourceFp,
    };
    // Round5 report-only revision delivered after Round6 code commits: only explicit, exact, audited
    // revision_context may add non-evidence paths to stale's extraAllowed. Everything else stays strict.
    const revCtx = validateRevisionContext({ root: ROOT, manifest: raw, currentHead: live.git_head });
    if (revCtx.active) {
      for (const f of revCtx.failures) { const [g, ...rest] = String(f.id).split(':'); add('fail', g || 'revision-context', rest.join(':') || 'invalid', f.message); }
      for (const p of revCtx.passes) { const [g, ...rest] = String(p.id).split(':'); add('pass', g || 'revision-context', rest.join(':') || 'ok', p.message); }
      if (revCtx.ok) add('info', 'revision-context', 'summary', `Round5 report-only revision after Round6 code_head；allowed non-evidence paths=${revCtx.allowed.length}（exact git diff allowlist）；evidence_head 仍 ${raw.evidence_head}`);
    }
    staleState = computeStaleState({ root: ROOT, gitTry, codeHead, evidenceHead, currentHead: live.git_head, manifest: raw, manifestRel, consistencyRel: jsonRel || null, extraAllowed: revCtx.active && revCtx.ok ? revCtx.allowed : [] });
    // worktree must be clean excluding docs/audit + manifest/consistency/report etc.
    if (!live.worktree_clean) {
      staleState.stale = true;
      const un = (live.untracked_files || []).map((x) => x.path);
      const tr = (live.tracked_changed_files || []).map((x) => x.path || `${x.status}:${x.path}`);
      staleState.reasons.push(`工作树不干净（docs/audit 证据输出已排除）：tracked=${tr.length}${tr.length ? ' [' + tr.slice(0, 8).join(', ') + ']' : ''} untracked=${un.length}${un.length ? ' [' + un.slice(0, 8).join(', ') + ']' : ''}`);
    }
    if (live.git_head === codeHead && live.source_fingerprint_sha256 !== sourceFp) {
      staleState.stale = true;
      staleState.reasons.push(`HEAD 仍为 code_head，但 live source fingerprint=${live.source_fingerprint_sha256} ≠ manifest=${sourceFp}`);
    }
    stale = staleState.stale;
    for (const r of staleState.reasons) add('fail', 'stale', 'reason', `STALE/源码不一致: ${r}`);
    if (!stale) {
      add('pass', 'stale', 'clean', `非 stale：code_head=${codeHead} 之后无非证据源码变更；evidence_head=${evidenceHead} 在当前 HEAD 历史内；工作树干净（docs/audit 已排除）`);
      for (const c of staleState.checks) if (c.status === 'pass') add('pass', 'stale', c.id, c.message);
    } else {
      add('fail', 'stale', 'summary', `stale=true：${staleState.reasons.length} 项（${staleState.reasons.slice(0, 3).join(' | ')}）`);
    }
    if (raw.head_at_generation && live.git_head && raw.head_at_generation !== live.git_head) add('info', 'source', 'head-at-generation', `head_at_generation=${raw.head_at_generation}，当前 HEAD=${live.git_head}（允许：manifest 在证据 execute 后生成/重建）`);
    if (raw.generation && typeof raw.generation === 'object') {
      if (raw.generation.live_worktree_clean === false) add('warn', 'source', 'generation-dirty', 'manifest.generation 记录生成时工作区不干净（若只是 docs/audit 输出且现在 checker clean，可忽略）');
    }
  }

  // ---------- finalize ----------
  const failures = checks.filter((c) => c.status === 'fail').map((c) => ({ id: c.id, message: c.message, ...(c.detail !== undefined ? { detail: c.detail } : {}) }));
  const warnings = checks.filter((c) => c.status === 'warn').map((c) => ({ id: c.id, message: c.message, ...(c.detail !== undefined ? { detail: c.detail } : {}) }));
  const ok = failures.length === 0;
  const now = new Date().toISOString();
  const report = {
    consistency_schema: ROUND5_CONSISTENCY_SCHEMA,
    generatedAt: now,
    startedAt,
    strict: true,
    ok,
    manifest: { ...manifestInfo, manifest_path: manifestInfo.path, manifest_sha256: manifestInfo.sha256 },
    source_meta: liveMeta,
    round5: true,
    producer_validator_separation: true,
    head_at_generation: raw && raw.head_at_generation ? raw.head_at_generation : null,
    head_at_generation_role: raw && raw.head_at_generation_role ? raw.head_at_generation_role : null,
    report_commit: raw && raw.report_commit ? raw.report_commit : null,
    require_remote: args.requireRemote === true || args['require-remote'] === true || process.env.ROUND5_REQUIRE_REMOTE === '1',
    stale,
    stale_details: staleState ? { stale: staleState.stale, reasons: staleState.reasons, non_evidence_changed: staleState.non_evidence_changed || [], worktree_non_evidence_changed: staleState.worktree_non_evidence_changed || [], current_head: staleState.current_head, code_head: staleState.code_head, evidence_head: staleState.evidence_head } : null,
    evidence_all_exit_zero: evidenceAllExitZero,
    evidence_exit_summary: exitSummary,
    status_counts: statusCounts,
    summary: {
      total_checks: checks.length,
      passed_checks: checks.filter((c) => c.status === 'pass').length,
      failed: failures.length,
      warnings: warnings.length,
      info: checks.filter((c) => c.status === 'info').length,
      evidence_count: raw && Array.isArray(raw.evidence) ? raw.evidence.length : 0,
      evidence_status: statusCounts,
      evidence_all_exit_zero: evidenceAllExitZero,
      stale,
    },
    checks,
    failures,
    warnings,
  };
  if (jsonAbs) {
    mkdirSync(path.dirname(jsonAbs), { recursive: true });
    writeFileSync(jsonAbs, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (jsonArg === '-') console.log(JSON.stringify(report, null, 2));
  else {
    if (args.verbose) for (const c of checks) console.log(`[${c.status.toUpperCase()}] ${c.id} — ${c.message}`);
    else for (const c of checks) if (c.status === 'fail' || c.status === 'warn' || c.status === 'pending') console.log(`[${c.status.toUpperCase()}] ${c.id} — ${c.message}`);
    console.log(`\n[evidence-consistency/round5] ${ok ? 'OK' : 'FAILED'} — checks=${checks.length} passed=${report.summary.passed_checks} failed=${failures.length} warnings=${warnings.length} stale=${stale} evidence_all_exit_zero=${evidenceAllExitZero} status=${JSON.stringify(statusCounts)}`);
    if (jsonAbs) console.log(`report: ${jsonRel}`);
  }
  return ok && !(args.failOnWarn && warnings.length > 0) ? 0 : 1;
}

function strictExcludesForLive(raw, manifestRel, consistencyRel, reportOverrideRel) {
  const out = new Set(['docs/audit', ...EVIDENCE_OUTPUT_EXCLUDES]);
  const add = (p) => {
    if (!p) return;
    const s = String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (s && !s.startsWith('..')) out.add(s);
  };
  for (const p of raw.source?.excluded_from_source_hash || []) add(p);
  add(manifestRel);
  add(consistencyRel);
  add(reportOverrideRel);
  if (raw.runlog && raw.runlog.path) add(raw.runlog.path);
  if (raw.report) add(raw.report.path ?? raw.report.file);
  add(raw.report_claims_file);
  for (const e of raw.evidence || []) add(e.file);
  for (const s of raw.screenshots || []) add(s.dir);
  for (const a of raw.extra_artifacts || []) add(a.file);
  for (const p of raw.evidence_paths || []) add(p);
  return [...out].sort();
}
