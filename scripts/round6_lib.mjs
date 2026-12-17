#!/usr/bin/env node
/**
 * Round6 EVIDENCE-01 公共库：v3 strict schema、producer/validator 分离字段、统一指纹 payload 投影、
 * head_at_generation / report_commit / branch reachability 校验与 round6 路径。
 *
 * 设计目标（任务书 §8）：
 *   - 每个 strict evidence JSON 顶层是 producer 实际运行结果：status/exit_code/started_at/finished_at/
 *     command/code_head/source_fingerprint_sha256/data_source/environment_id（+ mock_signals 分类）。
 *   - validator 运行只写 runlog.validator_runs 与 manifest.evidence[] 的 validator 字段，绝不用
 *     validator exit 0 覆盖 producer exit_code/status。
 *   - 缺 producer runlog / producer 未执行 / 命令不存在 → manifest 必须 blocked（exit_code=null，不得猜 0）。
 *   - head_at_generation 必须是仓库真实 commit，code_head → evidence_head → head_at_generation → HEAD
 *     的 ancestry 与 branch reachability 由 checker 严格校验（--require-remote 时还要求已被远端 main 包含）。
 *   - report_commit：报告/manifest 首次交付 commit（由后续交付提交回填，见 docs notes）。
 *   - Round4 v2 行为保持不变：该 lib 只新增 round6 常量/工具，不修改 round4 语义。
 */
import { createHash } from 'node:crypto';
import { gitCommitExists, gitIsAncestor, gitTry, sha256Text, stableStringify } from './lib/evidence-common.mjs';

export const ROUND6_SPEC_SCHEMA = 'data2x.frontend-evidence-spec/v3';
export const ROUND6_MANIFEST_SCHEMA = 'data2x.frontend-evidence-manifest/v3';
export const ROUND6_RUNLOG_SCHEMA = 'data2x.round6-runlog/v1';
export const ROUND6_CONSISTENCY_SCHEMA = 'data2x.frontend-evidence-consistency/v3';
export const ROUND6_EVIDENCE_SCHEMA = 'data2x.round6-evidence/v1';
export const ROUND6_BLOCKED_EVIDENCE_SCHEMA = 'data2x.round6.blocked-evidence/v1';

export const DEFAULT_RUNLOG6 = 'docs/audit/frontend-evidence-runlog-round6.json';
export const DEFAULT_MANIFEST6 = 'docs/audit/frontend-remediation-round6-final.json';
export const DEFAULT_CONSISTENCY6 = 'docs/audit/frontend-evidence-consistency-round6-final.json';
export const DEFAULT_REPORT6 = 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND6_FINAL_REPORT.md';
export const DEFAULT_REPORT_CLAIMS6 = 'docs/audit/frontend-round6-report-claims.json';

export const VALID_STATUSES = ['passed', 'failed', 'blocked', 'skipped'];
export const VALID_DATA_SOURCES = ['real', 'mock', 'mixed'];

/** 统一 producer 字段（§8.1）。也是 payload projection 的排除集合（wrapper 只增补元数据，不改测量 payload）。 */
export const PRODUCER_FIELDS = [
  'status',
  'exit_code',
  'started_at',
  'finished_at',
  'command',
  'code_head',
  'source_fingerprint_sha256',
  'data_source',
  'environment_id',
];
export const METADATA_FIELDS = new Set([
  ...PRODUCER_FIELDS,
  'mock_signals',
  'mock_composition_manifest',
  'mock_composition_provenance',
  'evidence_schema',
  'evidence_mode',
  'producer_wrapper',
  'validator_status',
  'validator_exit_code',
  'validator_started_at',
  'validator_finished_at',
  'validator_command',
]);

export function isRound6Spec(spec) {
  if (!spec || typeof spec !== 'object') return false;
  // Round6 与 Round5 共用 v3 数据形状；用 round:'round6' 区分（否则 Round5 的 v3 spec 会误入）。
  return spec.round === 'round6' && (spec.spec_schema === ROUND6_SPEC_SCHEMA || spec.strict === true);
}

export function isRound6Manifest(raw) {
  if (!raw || typeof raw !== 'object') return false;
  return raw.round === 'round6' && raw.manifest_schema === ROUND6_MANIFEST_SCHEMA;
}

export function round6Paths(spec, args = {}) {
  const reportObj = spec && spec.report && typeof spec.report === 'object' ? spec.report : {};
  return {
    runlog: spec.runlog || DEFAULT_RUNLOG6,
    manifest: spec.manifest_out || spec.manifest || DEFAULT_MANIFEST6,
    consistency: spec.consistency_out || spec.consistency || DEFAULT_CONSISTENCY6,
    report: reportObj.file || (typeof spec.report === 'string' ? spec.report : null) || DEFAULT_REPORT6,
    report_claims: reportObj.claims_file || spec.report_claims_file || DEFAULT_REPORT_CLAIMS6,
  };
}

/** 去掉 producer/validator 元数据后的 payload 投影哈希；raw 与 wrapper 归一化后必须相等。 */
export function payloadProjection(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const k of Object.keys(obj).sort()) {
    if (METADATA_FIELDS.has(k)) continue;
    out[k] = obj[k];
  }
  return out;
}
export function payloadProjectionSha256(obj) {
  const p = payloadProjection(obj);
  return p === null ? null : sha256Text(stableStringify(p));
}

export function isValidCommitSha(x) {
  return typeof x === 'string' && /^[0-9a-f]{40}$/.test(x);
}

export function gitHead(root) {
  const r = gitTry(root, ['rev-parse', 'HEAD']);
  return r.ok ? r.out.trim() : null;
}
export function gitCurrentBranch(root) {
  const r = gitTry(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.ok ? r.out.trim() : null;
}
export function branchesContaining(root, sha) {
  const r = gitTry(root, ['for-each-ref', '--contains=' + sha, '--format=%(refname)', 'refs/heads']);
  return r.ok ? r.out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}
export function remoteRefsContaining(root, sha) {
  const r = gitTry(root, ['for-each-ref', '--contains=' + sha, '--format=%(refname)', 'refs/remotes']);
  return r.ok ? r.out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}
export function remoteMainRefs(root, branch = 'main') {
  const all = remoteRefsContaining(root, 'HEAD'); // 不用于 contains；保留空
  void all;
  const r = gitTry(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes']);
  if (!r.ok) return [];
  const names = r.out.split('\n').map((s) => s.trim()).filter(Boolean);
  return names.filter((n) => n.endsWith('/' + branch));
}

/**
 * head_at_generation 的可复核性检查（builder 写前 & checker 最终都调用）。
 * 返回结构化 checks（{status:'pass'|'fail'|'warn', id, message}）与汇总。
 * - existence：gitCommitExists（cat-file -e <sha>^{commit}）
 * - ancestry：code_head → evidence_head → head_at_generation → HEAD（均允许相等）
 * - branch：当前分支 == manifest.branch；refs/heads/<branch> 包含该 commit
 * - remote：--require-remote 时远端分支 refs/remotes/<remote>/<branch> 必须包含 code_head/evidence_head/head_at_generation；
 *           否则如远端 ref 存在但未包含 → warn（提示先 push）；不存在远端 ref → warn/info。
 */
export function analyzeHeadFix({ root, manifest, headSha, codeHead, evidenceHead, branch, headAtGeneration, requireRemote = false, role = 'head_at_generation' }) {
  const checks = [];
  const add = (status, id, message) => checks.push({ status, id: `${role}:${id}`, message });
  const head = headSha || gitHead(root);
  if (!isValidCommitSha(headAtGeneration)) {
    add('fail', 'format', `${role} 不是 40 位小写 commit SHA: ${JSON.stringify(headAtGeneration)}`);
    return { ok: false, checks };
  }
  if (!gitCommitExists(root, headAtGeneration)) {
    add('fail', 'exists', `${role}=${headAtGeneration} 在仓库对象库中不存在（未通过 git cat-file -e <sha>^{commit}）`);
    return { ok: false, checks };
  }
  add('pass', 'exists', `${role}=${headAtGeneration} 存在且为 commit`);
  if (!gitCommitExists(root, codeHead)) add('fail', 'code-head-exists', `code_head=${codeHead} 不存在`);
  else if (!gitIsAncestor(root, codeHead, headAtGeneration)) add('fail', 'code-head-ancestor', `code_head=${codeHead} 不是 ${role}=${headAtGeneration} 的祖先（要求 code_head → ... → head_at_generation）`);
  else add('pass', 'code-head-ancestor', `code_head 是 ${role} 的祖先/相等`);
  if (evidenceHead) {
    if (!gitCommitExists(root, evidenceHead)) add('fail', 'evidence-head-exists', `evidence_head=${evidenceHead} 不存在`);
    else if (!gitIsAncestor(root, evidenceHead, headAtGeneration)) add('fail', 'evidence-head-ancestor', `evidence_head=${evidenceHead} 不是 ${role}=${headAtGeneration} 的祖先（要求 code_head → evidence_head → head_at_generation）`);
    else add('pass', 'evidence-head-ancestor', `evidence_head 是 ${role} 的祖先/相等`);
  } else {
    add('fail', 'evidence-head-missing', `${role} 校验需要非空 evidence_head`);
  }
  if (head) {
    if (gitIsAncestor(root, headAtGeneration, head)) add('pass', 'ancestor-of-head', `${role} 是当前 HEAD=${head} 的祖先/相等`);
    else add('fail', 'ancestor-of-head', `${role}=${headAtGeneration} 不是当前 HEAD=${head} 的祖先（manifest 生成 commit 必须可追溯到最终 HEAD）`);
  }
  const currentBranch = gitCurrentBranch(root);
  if (!branch) add('fail', 'branch-missing', 'manifest 未记录 branch');
  else if (currentBranch && currentBranch !== branch) add('fail', 'branch-current', `manifest.branch=${branch} ≠ 当前分支 ${currentBranch}`);
  else add('pass', 'branch-current', `当前分支=${currentBranch || '(detached)'}，manifest.branch=${branch}`);
  const bContain = branchesContaining(root, headAtGeneration);
  const wantRef = `refs/heads/${branch || 'main'}`;
  if (bContain.includes(wantRef)) add('pass', 'branch-contains', `${wantRef} 包含 ${role}=${headAtGeneration}`);
  else add('fail', 'branch-contains', `${wantRef} 不包含 ${role}=${headAtGeneration}（分支不可达；${bContain.join(',') || '无分支包含'}）`);
  // 远端可达性（最终 push 复核）
  const remotes = remoteRefsContaining(root, headAtGeneration);
  const remoteMatches = remotes.filter((r) => r.endsWith('/' + (branch || 'main')));
  const remoteConfigured = gitTry(root, ['remote']).out.split('\n').map((s) => s.trim()).filter(Boolean);
  if (remoteMatches.length) add('pass', 'remote-contains', `${remoteMatches.join(', ')} 已包含 ${role}=${headAtGeneration}（push 可复核）`);
  else if (requireRemote) add('fail', 'remote-contains', `--require-remote：没有远端 ${branch || 'main'} ref 包含 ${role}=${headAtGeneration}（请先 push；远端配置: ${remoteConfigured.join(',') || '无'}）`);
  else if (remoteConfigured.length) add('warn', 'remote-not-pushed', `远端 ${branch || 'main'} 尚未包含 ${role}=${headAtGeneration}（本地交付后需 push；最终请用 --require-remote 复核）`);
  else add('warn', 'remote-absent', `仓库无 remote；${role} 的远端可复核性未验证（本地 ancestry/branch 已通过；临时仓库自测可忽略）`);
  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}

export function producerFieldsFromEvidence(json) {
  const out = {};
  for (const f of PRODUCER_FIELDS) out[f] = json && typeof json === 'object' && f in json ? json[f] : undefined;
  return out;
}

/** 生产者字段基础合法性（不依赖 runlog）；返回 {status:{...}} 形式问题列表。checker 共用。 */
export function validateProducerFieldsInJson(json) {
  const issues = [];
  const fail = (code, msg) => issues.push({ severity: 'fail', code, message: msg });
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    fail('not-object', 'evidence JSON 顶层不是对象');
    return issues;
  }
  for (const f of PRODUCER_FIELDS) if (!(f in json)) fail(`missing:${f}`, `evidence JSON 缺 producer 必需字段 ${f}`);
  if ('status' in json && !VALID_STATUSES.includes(json.status)) fail('status', `evidence JSON status 非法: ${JSON.stringify(json.status)}`);
  if ('exit_code' in json && json.exit_code !== null && !(Number.isInteger(json.exit_code))) fail('exit_code', `evidence JSON exit_code 非整数/null: ${JSON.stringify(json.exit_code)}`);
  if ('command' in json) {
    const c = json.command;
    const ok = Array.isArray(c) ? c.length > 0 && c.every((x) => typeof x === 'string') : typeof c === 'string' && c.trim().length > 0;
    if (!ok && json.status !== 'blocked' && json.status !== 'skipped') fail('command', 'evidence JSON producer.command 必须是非空字符串/字符串数组（passed/failed）');
    if (!ok && (json.status === 'blocked' || json.status === 'skipped') && c !== null && c !== undefined) fail('command', 'blocked/skipped 的 producer.command 必须为 null 或非空命令');
  }
  if ('code_head' in json && !isValidCommitSha(json.code_head)) fail('code_head', `evidence JSON code_head 非法: ${JSON.stringify(json.code_head)}`);
  if ('source_fingerprint_sha256' in json && !(typeof json.source_fingerprint_sha256 === 'string' && /^[0-9a-f]{64}$/.test(json.source_fingerprint_sha256))) fail('source_fingerprint_sha256', 'evidence JSON source_fingerprint_sha256 非法');
  if ('data_source' in json && !VALID_DATA_SOURCES.includes(json.data_source)) fail('data_source', `evidence JSON data_source 非法: ${JSON.stringify(json.data_source)}`);
  if ('environment_id' in json && !(typeof json.environment_id === 'string' && json.environment_id.length > 0)) fail('environment_id', 'evidence JSON environment_id 缺失/非法');
  if ('started_at' in json && json.started_at !== null && !Number.isFinite(Date.parse(json.started_at))) fail('started_at', 'evidence JSON started_at 非 ISO 时间');
  if ('finished_at' in json && json.finished_at !== null && !Number.isFinite(Date.parse(json.finished_at))) fail('finished_at', 'evidence JSON finished_at 非 ISO 时间');
  if (json.started_at && json.finished_at && Date.parse(json.finished_at) < Date.parse(json.started_at)) fail('time-order', 'evidence JSON finished_at < started_at');
  return issues;
}

export function sha256Hex(s) {
  return createHash('sha256').update(s).digest('hex');
}
