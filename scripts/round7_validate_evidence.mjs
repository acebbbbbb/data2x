#!/usr/bin/env node
/**
 * Round7 通用只读 validator（producer runlog + evidence JSON 交叉核对）。
 * 由 round7_run_evidence.mjs --phase=validate 作为独立 validator 进程运行；只读，不修改 evidence/runlog。
 *
 * 用法: node scripts/round7_validate_evidence.mjs --key=<k> --kind=<kind> --file=<evidence.json> --runlog=<runlog.json>
 * 退出码: 0 = evidence producer 字段/raw 投影/summary/mock/环境 与 producer runlog 一致且结构合法；1 = 发现问题。
 * 注意：validator 的 exit 0 只表示“证据自洽”；producer 是否 passed/exit0 由 producer 运行记录决定，绝不覆盖。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deepEqual,
  deriveEvidenceSummary,
  analyzeJobsInpEvidence,
  gitCommitExists,
  sha256Buffer,
} from './lib/evidence-common.mjs';
import { environmentIdentity } from './round4_lib.mjs';
import {
  ROUND7_RUNLOG_SCHEMA,
  isValidCommitSha,
  payloadProjectionSha256,
  validateProducerFieldsInJson,
} from './round7_lib.mjs';
import { validateMockSignals } from './round7_mock_signals.mjs';

const ROOT = process.env.DATA2X_EVIDENCE_ROOT ? path.resolve(process.env.DATA2X_EVIDENCE_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const args = Object.fromEntries(argv.map((tok) => { if (tok.startsWith('--')) { const i = tok.indexOf('='); return i < 0 ? [tok.slice(2), true] : [tok.slice(2, i), tok.slice(i + 1)]; } return [tok, true]; }));

function failOut(key, issues) {
  console.error(`[round7-validate] FAIL key=${key} issues=${issues.length}`);
  for (const it of issues) console.error(`  - [${it.severity || 'fail'}] ${it.code}: ${it.message}`);
  process.exit(1);
}

function main() {
  const key = typeof args.key === 'string' ? args.key : null;
  const kind = typeof args.kind === 'string' ? args.kind : null;
  const file = typeof args.file === 'string' ? args.file : null;
  const runlogRel = typeof args.runlog === 'string' ? args.runlog : null;
  if (!key || !kind || !file || !runlogRel) failOut(key || '?', [{ severity: 'fail', code: 'args', message: '需要 --key --kind --file --runlog' }]);
  const abs = path.resolve(ROOT, file);
  const rlAbs = path.resolve(ROOT, runlogRel);
  const issues = [];
  const fail = (code, message) => issues.push({ severity: 'fail', code, message });
  const warn = (code, message) => issues.push({ severity: 'warn', code, message });
  if (!existsSync(abs)) fail('evidence-missing', `evidence 文件不存在: ${file}`);
  if (!existsSync(rlAbs)) fail('runlog-missing', `producer runlog 不存在: ${runlogRel}`);
  if (issues.length) failOut(key, issues);
  let json, runlog;
  try { json = JSON.parse(readFileSync(abs, 'utf8')); } catch (e) { fail('evidence-json', `evidence 不是合法 JSON: ${String(e && e.message ? e.message : e)}`); }
  try { runlog = JSON.parse(readFileSync(rlAbs, 'utf8')); } catch (e) { fail('runlog-json', `runlog 不是合法 JSON: ${String(e && e.message ? e.message : e)}`); }
  if (!json || typeof json !== 'object' || Array.isArray(json)) fail('evidence-object', 'evidence 顶层不是对象');
  if (!runlog || runlog.runlog_schema !== ROUND7_RUNLOG_SCHEMA) fail('runlog-schema', `runlog schema 非法: ${runlog && runlog.runlog_schema}`);
  if (issues.length) failOut(key, issues);

  const rec = (Array.isArray(runlog.producer_runs) ? runlog.producer_runs : []).find((r) => r && r.key === key);
  if (!rec) { fail('producer-runlog-missing', `producer runlog 缺少 evidence ${key} 的 producer 运行记录（缺原始 runlog → 必须 blocked，不能当 passed）`); failOut(key, issues); }
  const fileBuf = readFileSync(abs);
  const fileSha = sha256Buffer(fileBuf);
  const fileBytes = fileBuf.length;

  for (const it of validateProducerFieldsInJson(json)) issues.push(it);
  // producer 实际运行字段必须与 producer runlog 完全一致（validator 是独立执行，不能在 evidence JSON 中改）
  const pairs = [
    ['status', json.status, rec.status],
    ['exit_code', json.exit_code, rec.exit_code],
    ['started_at', json.started_at, rec.started_at],
    ['finished_at', json.finished_at, rec.finished_at],
    ['command', json.command, rec.command_argv ?? rec.command ?? null],
    ['code_head', json.code_head, rec.code_head],
    ['source_fingerprint_sha256', json.source_fingerprint_sha256, rec.source_fingerprint_sha256],
    ['data_source', json.data_source, rec.data_source],
    ['environment_id', json.environment_id, rec.environment_id],
  ];
  for (const [label, a, b] of pairs) if (!deepEqual(a, b)) fail(`producer-field:${label}`, `evidence JSON producer.${label}=${JSON.stringify(a)} ≠ producer runlog ${JSON.stringify(b)}`);
  if (!deepEqual(json.code_head, runlog.code_head)) fail('runlog-code-head', `evidence code_head=${json.code_head} ≠ runlog.code_head=${runlog.code_head}`);
  if (!deepEqual(json.source_fingerprint_sha256, runlog.source_fingerprint_sha256)) fail('runlog-fingerprint', `evidence source_fingerprint=${json.source_fingerprint_sha256} ≠ runlog=${runlog.source_fingerprint_sha256}`);
  if (isValidCommitSha(json.code_head) && !gitCommitExists(ROOT, json.code_head)) fail('code-head-missing', `code_head=${json.code_head} 不在仓库对象库`);
  if (rec.evidence_file !== file) fail('runlog-evidence-file', `producer runlog evidence_file=${rec.evidence_file} ≠ validator --file=${file}`);
  if (rec.evidence_sha256 !== fileSha || rec.evidence_bytes !== fileBytes) fail('evidence-sha', `evidence sha/bytes=${fileSha}/${fileBytes} ≠ producer runlog=${rec.evidence_sha256}/${rec.evidence_bytes}（producer 后被修改或 runlog 不一致）`);
  if (rec.payload_projection_sha256) {
    const pp = payloadProjectionSha256(json);
    if (pp !== rec.payload_projection_sha256) fail('payload-projection', `evidence payload 投影=${pp} ≠ producer runlog=${rec.payload_projection_sha256}（wrapper/后续修改了 payload，不只是元数据）`);
  } else warn('payload-projection-missing', 'producer runlog 未记录 payload_projection_sha256');
  if (rec.payload_unchanged === false) fail('payload-unchanged', 'producer runlog payload_unchanged=false（wrapper 修改了 payload）');
  if (rec.raw_source_fingerprint_sha256 !== undefined && rec.raw_source_fingerprint_sha256 !== null && rec.raw_fp_matches_runlog === false) fail('raw-fingerprint-mismatch', `producer raw evidence source_fingerprint=${rec.raw_source_fingerprint_sha256} ≠ runlog=${runlog.source_fingerprint_sha256}`);
  if (rec.raw_exit_code !== undefined && rec.raw_exit_code !== null && rec.exit_code !== null && rec.raw_exit_code !== rec.exit_code) warn('raw-exit-code-diff', `producer raw evidence declared exit_code=${rec.raw_exit_code} ≠ 实际进程 exit_code=${rec.exit_code}；以实际进程退出码为准`);
  if (rec.error) warn('producer-error', `producer runlog error: ${rec.error}`);

  // evidence 自身 summary/明细（不信任 evidence JSON；“JSON 存在=通过”不成立）
  const minimalBlocked = String(json.audit_schema || '').startsWith('data2x.round7.blocked-evidence') || String(json.audit_schema || '').startsWith('data2x.round7.skipped-evidence') || String(json.audit_schema || '').startsWith('data2x.round7.failed-evidence');
  if (!(minimalBlocked && (json.status === 'blocked' || json.status === 'skipped'))) {
    const d = deriveEvidenceSummary(json, kind);
    const failIssues = d.issues.filter((i) => i.severity === 'fail');
    for (const it of failIssues) fail(`summary:${it.code}`, it.message);
    for (const it of d.issues.filter((i) => i.severity === 'warn')) warn(`summary:${it.code}`, it.message);
    if (json.status === 'passed') {
      if (typeof d.summary.failed === 'number' && d.summary.failed !== 0) fail('summary-failed', `producer status=passed 但明细重算 failed=${d.summary.failed}`);
      if (json.summary && typeof json.summary === 'object' && json.summary.ok === false) fail('summary-ok', 'producer status=passed 但 evidence summary.ok=false');
    }
  }
  if (json.status === 'passed' && json.exit_code !== 0) fail('passed-exit', `status=passed 要求 producer exit_code=0；实际=${JSON.stringify(json.exit_code)}`);
  if (json.status === 'failed' && json.exit_code === null && !(rec.reason || json.reason || rec.error)) fail('failed-no-reason', 'status=failed 且 exit_code=null 但无 reason/error');
  if ((json.status === 'blocked' || json.status === 'skipped') && !(rec.reason || json.reason || rec.error)) fail('blocked-no-reason', `status=${json.status} 但 producer runlog/evidence 无 reason`);
  if (json.status === 'blocked' || json.status === 'skipped') {
    if (json.summary && typeof json.summary === 'object' && json.summary.ok === true) fail('blocked-as-passed', `status=${json.status} 但 evidence summary.ok=true`);
  }

  // mock signal 声明 vs 实际信号
  for (const it of validateMockSignals(json)) issues.push(it);

  // environment_id 重算（raw environment 或 runner_environment）
  const env = environmentIdentity(json, runlog.runner_environment);
  if (!env) fail('environment-unverifiable', '无法重算 environment_id');
  else if (env.id !== json.environment_id) fail('environment-id', `environment_id=${json.environment_id} ≠ 重算值 ${env.id}（来源 ${env.source}）`);

  // timestamps / status 语义
  if (json.started_at !== null && json.started_at !== undefined && !Number.isFinite(Date.parse(json.started_at))) fail('started-at', `started_at 非法: ${JSON.stringify(json.started_at)}`);
  if (json.finished_at !== null && json.finished_at !== undefined && !Number.isFinite(Date.parse(json.finished_at))) fail('finished-at', `finished_at 非法: ${JSON.stringify(json.finished_at)}`);
  if (json.started_at && json.finished_at && Date.parse(json.finished_at) < Date.parse(json.started_at)) fail('time-order', 'finished_at < started_at');
  if (json.status === 'passed' || json.status === 'failed') {
    const c = json.command;
    const ok = Array.isArray(c) ? c.length > 0 && c.every((x) => typeof x === 'string') : typeof c === 'string' && c.trim().length > 0;
    if (!ok) fail('command-missing', `status=${json.status} 但 producer command 缺失`);
  }

  const fails = issues.filter((i) => i.severity === 'fail');
  const warns = issues.filter((i) => i.severity === 'warn');
  if (fails.length) failOut(key, [...fails, ...warns]);
  if (kind === 'jobs_inp') {
    const a = analyzeJobsInpEvidence(json);
    console.log(`[round7-validate] OK key=${key} kind=${kind} producer_status=${json.status} exit=${json.exit_code} code_head=${json.code_head.slice(0, 12)} fp=${json.source_fingerprint_sha256.slice(0, 12)} env=${json.environment_id} mock=${json.data_source} evidence_validation_status=${a.evidence_validation_status} target_verdict=${a.target_verdict} measured_complete=${a.measured_complete}/${a.interactions_total} target_passed=${a.target_passed}/${a.interactions_total}${warns.length ? ' warnings=' + warns.map((w) => w.code).join(',') : ''}`);
  } else {
    console.log(`[round7-validate] OK key=${key} kind=${kind} producer_status=${json.status} exit=${json.exit_code} code_head=${json.code_head.slice(0, 12)} fp=${json.source_fingerprint_sha256.slice(0, 12)} env=${json.environment_id} mock=${json.data_source}${warns.length ? ' warnings=' + warns.map((w) => w.code).join(',') : ''}`);
  }
  return 0;
}
try { process.exitCode = main(); } catch (e) { console.error(`[round7-validate] ERROR: ${String(e && e.stack ? e.stack : e)}`); process.exitCode = 1; }
