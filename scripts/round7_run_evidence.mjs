#!/usr/bin/env node
/**
 * Round7 统一证据执行器：producer 与 validator 分离记录（EVIDENCE-01 §8.1）。
 *
 * Producer phase（真实运行 producer 命令；wrapper 仅补标准元数据，不改测量 payload）：
 *   node scripts/round7_run_evidence.mjs --spec=<round7-spec.json> --phase=producer [--only=k1,k2] [--force] [--dry-run]
 *   - spawnSync 真实 producer 命令，记录真实 started_at/finished_at/exit_code/command/code_head/source_fingerprint；
 *   - 读取 producer 写出的原始 evidence JSON（--out），把统一 producer 字段写入 evidence JSON 顶层：
 *       status, exit_code, started_at, finished_at, command, code_head, source_fingerprint_sha256,
 *       data_source, environment_id, mock_signals（page.route/fixture/synthetic DB/mock delay 等分类）
 *     并校验 raw payload 投影哈希未变（只加元数据，不改测量数据）。
 *   - 命令不存在 / producer 未执行 / 无输出 / 无法解析：status=blocked（exit_code=null，attempt_exit_code/error 保留），
 *     不猜 exit_code=0；producer 退出码非 0：status=failed（真实 exit_code）。
 *   - runlog 写 docs/audit/frontend-evidence-runlog-round7.json 的 producer_runs。
 *
 * Validator phase（只读 validator 独立运行；不覆盖 producer 结果）：
 *   node scripts/round7_run_evidence.mjs --spec=<spec> --phase=validate [--only=k1,k2] [--dry-run]
 *   - 读取 producer 已落盘的 evidence JSON；运行 spec.evidence[].validator.argv（默认 round7_validate_evidence.mjs）；
 *   - 记录 validator_status/validator_exit_code/validator_started_at/validator_finished_at/validator_command 到
 *     runlog.validator_runs；producer exit 0 / validator exit1 → 后续 manifest 整体为 failed，不可能 passed。
 *
 * 退出码：producer 0=无 failed（blocked 允许）；1=有 producer failed；2=参数/环境/源码 state 错误。
 *         validate 0=无 validator failed；1=有 validator failed；2=环境错误。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVIDENCE_OUTPUT_EXCLUDES,
  collectSourceState,
  gitTry,
  repoRel,
  sha256Buffer,
  sha256Text,
  stableStringify,
  deepEqual,
} from './lib/evidence-common.mjs';
import {
  environmentIdentity,
  formatArgv,
  maskArgv,
  strictSourceExcludes,
} from './round4_lib.mjs';
import {
  DEFAULT_RUNLOG7,
  PRODUCER_FIELDS,
  ROUND7_BLOCKED_EVIDENCE_SCHEMA,
  ROUND7_EVIDENCE_SCHEMA,
  ROUND7_RUNLOG_SCHEMA,
  isRound7Spec,
  payloadProjection,
  payloadProjectionSha256,
} from './round7_lib.mjs';
import { buildMockSignals } from './round7_mock_signals.mjs';

const ROOT = process.env.DATA2X_EVIDENCE_ROOT ? path.resolve(process.env.DATA2X_EVIDENCE_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SPEC = 'data/_testtmp/round7-evidence-spec.json';
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const TAIL_CHARS = 6000;

function parseArgs(argv) {
  const a = { _: [] };
  for (const tok of argv) {
    if (tok === '--help' || tok === '-h') a.help = true;
    else if (tok === '--dry-run') a.dryRun = true;
    else if (tok === '--force') a.force = true;
    else if (tok === '--allow-dirty') a.allowDirty = true;
    else if (tok.startsWith('--')) {
      const i = tok.indexOf('=');
      if (i < 0) a[tok.slice(2)] = true;
      else a[tok.slice(2, i)] = tok.slice(i + 1);
    } else a._.push(tok);
  }
  return a;
}
function help() {
  console.log([
    'Round7 evidence runner (producer / validator separated)',
    '用法: node scripts/round7_run_evidence.mjs --spec=<round7-spec.json> --phase=producer|validate [--runlog=<path>] [--only=k1,k2] [--dry-run] [--force] [--allow-dirty]',
    `默认 spec: ${DEFAULT_SPEC}；默认 runlog: ${DEFAULT_RUNLOG7}`,
    'producer 退出码: 0=无 failed（blocked/skipped 允许）；1=存在 producer failed；2=参数/环境/源码 state 错误。',
    'validate 退出码: 0=所有已选 validator exit0；1=存在 validator failed；2=缺 runlog/环境错误。',
  ].join('\n'));
}
function fatal(msg, code = 2) {
  console.error(`[round7-run] ERROR: ${msg}`);
  process.exit(code);
}
function tail(s, n = TAIL_CHARS) {
  if (typeof s !== 'string') return '';
  return s.length > n ? s.slice(-n) : s;
}
function nowIso() {
  return new Date().toISOString();
}
function repoPath(p) {
  return path.resolve(ROOT, p);
}
function sha256File(abs) {
  return sha256Buffer(readFileSync(abs));
}
function runnerEnvironment() {
  let npm = null;
  try {
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version'], { encoding: 'utf8', timeout: 5000, shell: process.platform === 'win32', windowsHide: true });
    if (r.status === 0 && r.stdout) npm = r.stdout.trim();
  } catch { /* optional */ }
  return {
    node: process.version,
    npm,
    playwright: null,
    browser: null,
    os: { platform: process.platform, release: os.release(), version: os.version ? os.version() : '', arch: process.arch },
    arch: process.arch,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
    locale: Intl.DateTimeFormat().resolvedOptions().locale || null,
  };
}
function fileExists(abs) {
  try { return existsSync(abs) && statSync(abs).isFile(); } catch { return false; }
}
function loadJson(abs, label) {
  try { return JSON.parse(readFileSync(abs, 'utf8')); } catch (e) { fatal(`${label} 不是合法 JSON: ${abs}: ${String(e && e.message ? e.message : e)}`); }
}

function parseSpec(specRelArg, args) {
  const specRel = repoRel(path.resolve(ROOT, typeof specRelArg === 'string' ? specRelArg : DEFAULT_SPEC), ROOT) || path.resolve(ROOT, typeof specRelArg === 'string' ? specRelArg : DEFAULT_SPEC);
  const specAbs = repoPath(specRel);
  if (!fileExists(specAbs)) fatal(`spec 不存在: ${specRel}`);
  const spec = loadJson(specAbs, 'spec');
  if (!isRound7Spec(spec)) fatal(`不是 round7 strict spec（spec_schema=${spec.spec_schema}; round=${spec.round}; strict=${spec.strict}）`);
  const runlogRel = repoRel(path.resolve(ROOT, typeof args.runlog === 'string' ? args.runlog : spec.runlog || DEFAULT_RUNLOG7), ROOT);
  const rawEvidence = Array.isArray(spec.evidence) ? spec.evidence : spec.evidence && typeof spec.evidence === 'object' ? Object.entries(spec.evidence).map(([k, v]) => ({ key: k, ...(v || {}) })) : [];
  if (!rawEvidence.length) fatal('spec.evidence 为空');
  const evs = rawEvidence.map((e, i) => {
    if (!e || typeof e !== 'object') fatal(`spec.evidence[${i}] 必须是对象`);
    const key = String(e.key || '').trim();
    if (!key) fatal(`spec.evidence[${i}].key 缺失`);
    if (!e.file) fatal(`evidence ${key} 缺 file`);
    if (!['real', 'mock', 'mixed'].includes(e.data_source)) fatal(`evidence ${key} data_source 非法: ${JSON.stringify(e.data_source)}`);
    if (!e.kind) fatal(`evidence ${key} 缺 kind`);
    return { ...e, key, file: repoRel(path.resolve(ROOT, e.file), ROOT) || e.file };
  });
  const seen = new Set();
  for (const e of evs) { if (seen.has(e.key)) fatal(`evidence key 重复: ${e.key}`); seen.add(e.key); }
  const only = typeof args.only === 'string' && args.only.trim() ? args.only.split(',').map((s) => s.trim()).filter(Boolean) : null;
  if (only) for (const k of only) if (!seen.has(k)) fatal(`--only 指定了不存在的 key: ${k}`);
  return { spec, specRel, specAbs, runlogRel, runlogAbs: repoPath(runlogRel), evs, only };
}

function checkSourceClean(source, allowDirty) {
  if (allowDirty || source.worktree_clean === true) return;
  const tr = (source.tracked_changed_files || []).map((x) => x.path || JSON.stringify(x));
  const un = (source.untracked_files || []).map((x) => x.path || JSON.stringify(x));
  fatal(`工作区不干净（docs/audit、data/_testtmp 等输出已排除）：tracked=${tr.length}${tr.length ? ' [' + tr.slice(0, 6).join(', ') + ']' : ''} untracked=${un.length}${un.length ? ' [' + un.slice(0, 6).join(', ') + ']' : ''}。请先提交源码/工具（证据输出放 docs/audit），或仅调试使用 --allow-dirty（最终 checker 会失败）。`);
}

function loadOrInitRunlog({ runlogAbs, runlogRel, spec, specRel, sourceStart, head, branch, force, args }) {
  let existing = null;
  if (existsSync(runlogAbs) && !force) {
    try { existing = JSON.parse(readFileSync(runlogAbs, 'utf8')); } catch (e) { fatal(`已有 runlog 不是合法 JSON: ${runlogRel}: ${String(e && e.message ? e.message : e)}`); }
    if (existing.runlog_schema !== ROUND7_RUNLOG_SCHEMA) fatal(`已有 runlog schema 不匹配: ${existing.runlog_schema}`);
    if (existing.code_head !== head) fatal(`已有 runlog code_head=${existing.code_head} ≠ 当前 HEAD=${head}；不得跨 code_head 合并。请清空旧 runlog 或 --force（会重跑全部）`);
    if (existing.source_fingerprint_sha256 !== sourceStart.source_fingerprint_sha256) fatal(`已有 runlog source_fingerprint=${existing.source_fingerprint_sha256} ≠ 当前 clean source=${sourceStart.source_fingerprint_sha256}（源码/配置变化）；请清空旧 runlog 或 --force`);
    if (!args.only && !args.force) {
      // 全量 phase 重写自己的 section 时保留另一 phase 记录；由调用方决定是否丢弃。
    }
  }
  if (existing) {
    return {
      ...existing,
      producer_runs: Array.isArray(existing.producer_runs) ? existing.producer_runs.slice() : [],
      validator_runs: Array.isArray(existing.validator_runs) ? existing.validator_runs.slice() : [],
    };
  }
  return {
    runlog_schema: ROUND7_RUNLOG_SCHEMA,
    round: 'round7',
    evidence_mode: 'round7-strict',
    generatedAt: nowIso(),
    spec: { path: specRel, sha256: sha256File(path.resolve(ROOT, specRel)) },
    code_head: head,
    branch,
    source_fingerprint_sha256: sourceStart.source_fingerprint_sha256,
    worktree_clean: sourceStart.worktree_clean === true,
    source_state: sourceStart.source_state,
    source_stable: null,
    source_start_fingerprint_sha256: sourceStart.source_fingerprint_sha256,
    source_end_fingerprint_sha256: null,
    git_diff_binary_sha256: sourceStart.git_diff_binary_sha256,
    git_diff_bytes: sourceStart.git_diff_bytes,
    untracked_manifest_sha256: sourceStart.untracked_manifest_sha256,
    tracked_changed_files: sourceStart.tracked_changed_files || [],
    untracked_files: sourceStart.untracked_files || [],
    excluded_from_source_hash: sourceStart.excluded_from_source_hash || [],
    source: sourceStart,
    source_end: null,
    started_at: nowIso(),
    finished_at: null,
    execution_order: [],
    validator_execution_order: [],
    runner_environment: runnerEnvironment(),
    producer_runs: [],
    validator_runs: [],
  };
}

function writeRunlog(runlogAbs, runlogRel, runlog) {
  runlog.updatedAt = nowIso();
  mkdirSync(path.dirname(runlogAbs), { recursive: true });
  writeFileSync(runlogAbs, JSON.stringify(runlog, null, 2) + '\n', 'utf8');
  console.log(`[round7-run] wrote ${runlogRel} — producer_runs=${runlog.producer_runs.length} validator_runs=${runlog.validator_runs.length}`);
}

function normalizeArgv(block) {
  if (!block || typeof block !== 'object') return null;
  if (Array.isArray(block.argv)) {
    if (!block.argv.length || block.argv.some((x) => typeof x !== 'string')) fatal('argv 必须是非空字符串数组');
    return { argv: block.argv.slice(), shell: false };
  }
  if (typeof block.argv === 'string' && block.argv.trim()) return { argv: [block.argv], commandString: block.argv, shell: true };
  if (typeof block.command === 'string' && block.command.trim()) return { argv: [block.command], commandString: block.command, shell: true };
  return null;
}

function spawnCapture({ argv, shell, cwd, env, timeoutMs }) {
  const masked = maskArgv(argv);
  const started = nowIso();
  const t0 = Date.now();
  let useShell = !!shell;
  let execArgv = argv.slice();
  if (useShell) execArgv = [argv.join(' ')];
  else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(execArgv[0])) { useShell = true; execArgv = [argv.join(' ')]; }
  const r = spawnSync(execArgv[0], execArgv.slice(1), {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
    shell: useShell,
  });
  const finished = nowIso();
  let exitCode = typeof r.status === 'number' ? r.status : null;
  let error = null;
  if (r.error) error = r.error.code === 'ETIMEDOUT' ? `timeout after ${timeoutMs}ms` : String(r.error.message || r.error).slice(0, 500);
  if (r.signal) error = `${error ? error + '; ' : ''}signal=${r.signal}`;
  return {
    command_argv: masked,
    command_display: formatArgv(masked),
    started_at: started,
    finished_at: finished,
    duration_ms: Date.now() - t0,
    exit_code: exitCode,
    error,
    stdout: typeof r.stdout === 'string' ? r.stdout : r.stdout ? String(r.stdout) : '',
    stderr: typeof r.stderr === 'string' ? r.stderr : r.stderr ? String(r.stderr) : '',
  };
}

function writeMinimalEvidence(abs, { schema, status, exitCode, started, finished, command, codeHead, sourceFp, dataSource, envId, mockSignals, reason, nextAction, attemptExitCode, error, extra = {} }) {
  const obj = {
    audit_schema: schema,
    evidence_schema: ROUND7_EVIDENCE_SCHEMA,
    status,
    exit_code: exitCode === undefined ? null : exitCode,
    started_at: started || null,
    finished_at: finished || null,
    command: command || null,
    code_head: codeHead,
    source_fingerprint_sha256: sourceFp,
    data_source: dataSource,
    environment_id: envId,
    mock_signals: mockSignals,
    ...(reason ? { reason } : {}),
    ...(nextAction ? { next_action: nextAction } : {}),
    ...(attemptExitCode !== undefined ? { attempt_exit_code: attemptExitCode } : {}),
    ...(error ? { error } : {}),
    summary: null,
    ...extra,
  };
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  const buf = readFileSync(abs);
  return { obj, sha256: sha256Buffer(buf), bytes: buf.length };
}

function rawStatusOf(raw, exitCode) {
  const declared = String((raw && raw.result && raw.result.status) || (raw && raw.status) || '').toLowerCase();
  if (declared === 'blocked' || declared === 'skipped' || declared === 'failed') return { status: declared, reason: `producer JSON declares status=${declared}` };
  if (exitCode !== 0) return { status: 'failed', reason: `producer exit_code=${exitCode}` };
  const s = raw && raw.summary && typeof raw.summary === 'object' ? raw.summary : {};
  const failures = Array.isArray(raw && raw.failures) ? raw.failures.length : 0;
  const failedNum = typeof s.failed === 'number' ? s.failed : 0;
  const resultsFail = Array.isArray(raw && raw.results) && raw.results.some((x) => x && x.ok === false);
  if (failures > 0 || failedNum > 0 || resultsFail) return { status: 'failed', reason: `producer JSON reports failures (failures=${failures}, summary.failed=${failedNum}, resultsFail=${resultsFail})` };
  return { status: 'passed', reason: null };
}

function runProducerPhase(ctx, args) {
  const { spec, specRel, specAbs, runlogRel, runlogAbs, evs, only } = ctx;
  const head = (gitTry(ROOT, ['rev-parse', 'HEAD']).out || '').trim();
  if (!/^[0-9a-f]{40}$/.test(head)) fatal('无法解析 git HEAD');
  if (spec.code_head && spec.code_head !== head) fatal(`spec.code_head=${spec.code_head} ≠ 当前 HEAD=${head}`);
  const curBranch = (gitTry(ROOT, ['symbolic-ref', '--short', '-q', 'HEAD']).out || '').trim() || null;
  if (spec.branch && curBranch && spec.branch !== curBranch) fatal(`spec.branch=${spec.branch} ≠ 当前分支=${curBranch}`);
  const branch = spec.branch || curBranch;
  const excludes = strictSourceExcludes([...(Array.isArray(spec.exclude) ? spec.exclude : []), specRel]);
  const collect = () => collectSourceState({ cwd: ROOT, exclude: excludes });
  const sourceStart = collect();
  if (sourceStart.git_head !== head) fatal(`collectSourceState.head=${sourceStart.git_head} ≠ HEAD=${head}`);
  checkSourceClean(sourceStart, args.allowDirty);
  const runlog = loadOrInitRunlog({ runlogAbs, runlogRel, spec, specRel, sourceStart, head, branch, force: !!args.force, args });
  const selected = only ? evs.filter((e) => only.includes(e.key)) : evs;
  if (args.dryRun) {
    console.log(`[round7-run] DRY RUN producer — code_head=${head} branch=${branch} source_fingerprint=${sourceStart.source_fingerprint_sha256} worktree_clean=${sourceStart.worktree_clean}`);
    for (const es of selected) {
      const p = es.producer || es.run || {};
      if (p.blocked || p.skipped) console.log(`  [blocked/skipped] ${es.key}: ${(p.blocked || p.skipped).reason || '(no reason)'}`);
      else {
        const n = normalizeArgv(p);
        console.log(`  [producer] ${es.key} -> ${es.file}: ${n ? formatArgv(maskArgv(n.argv)) : '(no argv!)'}`);
      }
      const v = es.validator || {};
      console.log(`  [validator] ${es.key}: ${Array.isArray(v.argv) ? formatArgv(maskArgv(v.argv)) : '(default round7_validate_evidence.mjs)'}`);
    }
    return 0;
  }
  const runnerEnv = runlog.runner_environment || runnerEnvironment();
  const order = [];
  let anyFailed = false;
  if (!only) { runlog.producer_runs = []; runlog.validator_runs = []; } // 全量 producer 重跑 → validator 记录全部失效
  for (const es of selected) {
    const key = es.key;
    const p = es.producer || es.run || {};
    const abs = repoPath(es.file);
    const kind = es.kind;
    const blockObj = p.blocked || p.skipped || null;
    const declaredBlocked = blockObj ? (p.blocked ? 'blocked' : 'skipped') : null;
    let rec = {
      key,
      evidence_file: es.file,
      kind,
      data_source: es.data_source,
      started_at: nowIso(),
      finished_at: nowIso(),
      duration_ms: 0,
      command_argv: null,
      command_display: null,
      cwd: ROOT,
      code_head: head,
      source_fingerprint_sha256: sourceStart.source_fingerprint_sha256,
      environment_id: null,
      status: 'blocked',
      exit_code: null,
      attempt_exit_code: null,
      error: null,
      reason: null,
      next_action: es.next_action || null,
      evidence_sha256: null,
      evidence_bytes: null,
      evidence_schema: ROUND7_EVIDENCE_SCHEMA,
      raw_evidence_sha256: null,
      payload_projection_sha256: null,
      payload_unchanged: null,
      stdout_tail: '',
      stderr_tail: '',
    };
    try {
      if (blockObj || !normalizeArgv(p)) {
        const reason = (blockObj && blockObj.reason) || (p.blocked && p.blocked.reason) || es.blocked?.reason || 'producer command missing / not executed (blocked, exit_code=null)';
        const nextAction = (blockObj && blockObj.next_action) || es.next_action || '补齐 producer 命令/原始 runlog 后重跑 runner';
        let attemptExit = null;
        let started = nowIso();
        let finished = started;
        let cmdArgv = null;
        if (blockObj && (blockObj.argv || blockObj.command)) {
          const n = normalizeArgv(blockObj);
          const r = spawnCapture({ argv: n.argv, shell: n.shell, cwd: ROOT, env: { ...process.env, ...(p.env || {}) }, timeoutMs: p.timeout_ms || DEFAULT_TIMEOUT_MS });
          attemptExit = r.exit_code; started = r.started_at; finished = r.finished_at; cmdArgv = r.command_argv;
        }
        const mockSignals = buildMockSignals({}, kind, es);
        const envId = environmentIdentity({}, runnerEnv).id;
        const min = writeMinimalEvidence(abs, {
          schema: declaredBlocked === 'skipped' ? 'data2x.round7.skipped-evidence/v1' : ROUND7_BLOCKED_EVIDENCE_SCHEMA,
          status: declaredBlocked || 'blocked',
          exitCode: null,
          started, finished,
          command: cmdArgv,
          codeHead: head,
          sourceFp: sourceStart.source_fingerprint_sha256,
          dataSource: es.data_source,
          envId,
          mockSignals,
          reason,
          nextAction,
          attemptExitCode: attemptExit,
        });
        rec = {
          ...rec,
          status: declaredBlocked || 'blocked',
          exit_code: null,
          attempt_exit_code: attemptExit,
          started_at: started,
          finished_at: finished,
          duration_ms: Date.parse(finished) - Date.parse(started),
          command_argv: cmdArgv,
          command_display: cmdArgv ? formatArgv(cmdArgv) : null,
          environment_id: envId,
          reason,
          next_action: nextAction,
          evidence_sha256: min.sha256,
          evidence_bytes: min.bytes,
          payload_projection_sha256: payloadProjectionSha256(min.obj),
          payload_unchanged: true,
          evidence_schema: min.obj.evidence_schema,
          raw_evidence_sha256: null,
        };
      } else {
        const n = normalizeArgv(p);
        // 删除旧的同路径 evidence，避免 producer 未写出时误读陈旧文件
        try { if (existsSync(abs)) unlinkSync(abs); } catch { /* ignore */ }
        const r = spawnCapture({ argv: n.argv, shell: n.shell, cwd: ROOT, env: { ...process.env, ...(p.env || {}) }, timeoutMs: p.timeout_ms || DEFAULT_TIMEOUT_MS });
        const rawExists = fileExists(abs);
        let raw = null;
        let rawParseErr = null;
        let rawBytes = null;
        if (rawExists) {
          try { rawBytes = readFileSync(abs); raw = JSON.parse(rawBytes.toString('utf8')); if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { rawParseErr = 'raw evidence 顶层不是对象'; raw = null; } } catch (e) { rawParseErr = String(e && e.message ? e.message : e); }
        }
        if (r.error && r.exit_code === null) {
          // 命令不存在/超时/未执行 → blocked，exit_code=null，绝不猜 0
          const reason = `producer 未执行/启动失败: ${r.error}`;
          const nextAction = es.next_action || '修复 producer 命令后重跑 producer runner（blocked，不能以 exit 0 冒充通过）';
          const mockSignals = buildMockSignals({}, kind, es);
          const envId = environmentIdentity({}, runnerEnv).id;
          const min = writeMinimalEvidence(abs, { schema: ROUND7_BLOCKED_EVIDENCE_SCHEMA, status: 'blocked', exitCode: null, started: r.started_at, finished: nil(r.finished_at), command: r.command_argv, codeHead: head, sourceFp: sourceStart.source_fingerprint_sha256, dataSource: es.data_source, envId, mockSignals, reason, nextAction, attemptExitCode: null, error: r.error });
          rec = { ...rec, status: 'blocked', exit_code: null, started_at: r.started_at, finished_at: r.finished_at, duration_ms: r.duration_ms, command_argv: r.command_argv, command_display: r.command_display, error: r.error, reason, next_action: nextAction, environment_id: envId, evidence_sha256: min.sha256, evidence_bytes: min.bytes, payload_projection_sha256: payloadProjectionSha256(min.obj), payload_unchanged: true, evidence_schema: min.obj.evidence_schema, stdout_tail: tail(r.stdout), stderr_tail: tail(r.stderr) };
        } else if (!raw) {
          const status = r.exit_code === 0 ? 'blocked' : 'failed';
          const reason = !rawExists ? `producer 未写出 evidence 文件: ${es.file}${r.exit_code === 0 ? '（exit 0 也不能算 passed）' : ''}` : `producer evidence 不是合法 JSON: ${String(rawParseErr).slice(0, 200)}`;
          const nextAction = es.next_action || '检查 producer 输出路径/JSON 后重跑 producer runner';
          const mockSignals = buildMockSignals({}, kind, es);
          const envId = environmentIdentity({}, runnerEnv).id;
          const min = writeMinimalEvidence(abs, { schema: status === 'blocked' ? ROUND7_BLOCKED_EVIDENCE_SCHEMA : 'data2x.round7.failed-evidence/v1', status, exitCode: r.exit_code === 0 ? null : r.exit_code, started: r.started_at, finished: r.finished_at, command: r.command_argv, codeHead: head, sourceFp: sourceStart.source_fingerprint_sha256, dataSource: es.data_source, envId, mockSignals, reason, nextAction, attemptExitCode: r.exit_code, error: r.error });
          rec = { ...rec, status, exit_code: r.exit_code === 0 ? null : r.exit_code, attempt_exit_code: r.exit_code, started_at: r.started_at, finished_at: r.finished_at, duration_ms: r.duration_ms, command_argv: r.command_argv, command_display: r.command_display, error: r.error, reason, next_action: nextAction, environment_id: envId, evidence_sha256: min.sha256, evidence_bytes: min.bytes, payload_projection_sha256: payloadProjectionSha256(min.obj), payload_unchanged: true, evidence_schema: min.obj.evidence_schema, stdout_tail: tail(r.stdout), stderr_tail: tail(r.stderr) };
        } else {
          const rawBefore = JSON.parse(JSON.stringify(raw));
          const st = rawStatusOf(raw, r.exit_code);
          const mockSignals = buildMockSignals(rawBefore, kind, es);
          const envIdObj = environmentIdentity(rawBefore, runnerEnv);
          const envId = envIdObj.id;
          const payloadBefore = payloadProjectionSha256(rawBefore);
          const rawCmd = rawBefore.command ?? null;
          const rawFp = rawBefore.source_fingerprint_sha256 ?? rawBefore.source?.source_fingerprint_sha256 ?? null;
          // 仅补/归一化标准 producer 元数据；测量 payload 不应改变。
          raw.status = st.status;
          raw.exit_code = r.exit_code; // 真实 producer 进程退出码
          raw.started_at = r.started_at;
          raw.finished_at = r.finished_at;
          raw.command = r.command_argv; // 实际 producer 命令（脱敏）
          raw.code_head = head;
          raw.source_fingerprint_sha256 = sourceStart.source_fingerprint_sha256;
          raw.data_source = es.data_source;
          raw.environment_id = envId;
          raw.mock_signals = mockSignals;
          raw.evidence_schema = ROUND7_EVIDENCE_SCHEMA;
          const payloadAfter = payloadProjectionSha256(raw);
          if (payloadBefore !== payloadAfter) fatal(`内部错误：producer wrapper 改变了 ${key} 的 payload 投影（${payloadBefore} → ${payloadAfter}）`);
          const finish = r.finished_at;
          writeFileSync(abs, JSON.stringify(raw, null, 2) + '\n', 'utf8');
          const finalBuf = readFileSync(abs);
          rec = {
            ...rec,
            status: st.status,
            exit_code: r.exit_code,
            started_at: r.started_at,
            finished_at: finish,
            duration_ms: r.duration_ms,
            command_argv: r.command_argv,
            command_display: r.command_display,
            error: r.error,
            reason: st.reason,
            next_action: es.next_action || (st.status === 'blocked' || st.status === 'skipped' ? es.next_action || '补齐原始 producer runlog / 重跑' : null),
            environment_id: envId,
            evidence_sha256: sha256Buffer(finalBuf),
            evidence_bytes: finalBuf.length,
            raw_evidence_sha256: rawBytes ? sha256Buffer(rawBytes) : null,
            payload_projection_sha256: payloadBefore,
            payload_unchanged: payloadBefore === payloadAfter,
            evidence_schema: ROUND7_EVIDENCE_SCHEMA,
            raw_status: rawBefore.status ?? null,
            raw_exit_code: typeof rawBefore.exit_code === 'number' ? rawBefore.exit_code : null,
            raw_started_at: rawBefore.started_at ?? null,
            raw_finished_at: rawBefore.finished_at ?? rawBefore.completed_at ?? null,
            raw_command: rawCmd,
            raw_source_fingerprint_sha256: rawFp,
            raw_fp_matches_runlog: rawFp === null ? null : rawFp === sourceStart.source_fingerprint_sha256,
            stdout_tail: tail(r.stdout),
            stderr_tail: tail(r.stderr),
            artifact_schema: rawBefore.audit_schema || rawBefore.schema || null,
          };
        }
      }
    } catch (e) {
      rec.status = 'failed';
      rec.error = `runner internal error: ${String(e && e.message ? e.message : e).slice(0, 500)}`;
      rec.reason = rec.error;
    }
    if (rec.status === 'failed') anyFailed = true;
    // merge out old records for same key
    runlog.producer_runs = runlog.producer_runs.filter((x) => x && x.key !== key);
    runlog.validator_runs = runlog.validator_runs.filter((x) => x && x.key !== key);
    runlog.producer_runs.push(rec);
    if (!order.includes(key)) order.push(key);
    console.log(`[round7-run] producer ${key}: status=${rec.status} exit=${rec.exit_code ?? 'null'} attempt=${rec.attempt_exit_code ?? '-'} duration=${rec.duration_ms ?? '?'}ms evidence=${rec.evidence_sha256 ? rec.evidence_sha256.slice(0, 12) : 'MISSING'}${rec.error ? ' error=' + rec.error.slice(0, 120) : ''}`);
  }
  // source end + stability
  const sourceEnd = collect();
  runlog.source_end = sourceEnd;
  runlog.source_end_fingerprint_sha256 = sourceEnd.source_fingerprint_sha256;
  runlog.source_stable = sourceEnd.source_fingerprint_sha256 === sourceStart.source_fingerprint_sha256 && sourceStart.worktree_clean === true && sourceEnd.worktree_clean === true;
  runlog.worktree_clean = sourceStart.worktree_clean === true && sourceEnd.worktree_clean === true;
  runlog.finished_at = nowIso();
  runlog.generatedAt = runlog.generatedAt || nowIso();
  runlog.spec = { path: specRel, sha256: sha256File(specAbs) };
  const oldOrder = Array.isArray(runlog.execution_order) ? runlog.execution_order : [];
  runlog.execution_order = [...oldOrder.filter((k) => !order.includes(k)), ...order];
  // Keep only producer records for spec keys? Keep them all; extra keys checked by builder/checker.
  writeRunlog(runlogAbs, runlogRel, runlog);
  if (!runlog.source_stable) console.error('[round7-run] WARNING: source_stable=false（producer 运行期间源码/worktree 发生变化；checker 会失败，请冻结后重跑）');
  console.log(`[round7-run] producer done — code_head=${head} fingerprint=${sourceStart.source_fingerprint_sha256} clean=${runlog.worktree_clean} stable=${runlog.source_stable} failed=${runlog.producer_runs.filter((x) => x.status === 'failed').length} blocked=${runlog.producer_runs.filter((x) => x.status === 'blocked').length}`);
  return anyFailed ? 1 : 0;
}

function nil(x) { return x === undefined ? null : x; }

function defaultValidatorArgv(es, runlogRel, spec) {
  const rel = repoRel(path.resolve(ROOT, 'scripts/round7_validate_evidence.mjs'), ROOT) || 'scripts/round7_validate_evidence.mjs';
  const kind = es.kind;
  return ['node', rel, `--key=${es.key}`, `--kind=${kind}`, `--file=${es.file}`, `--runlog=${runlogRel}`];
}

function runValidatorPhase(ctx, args) {
  const { spec, specAbs, specRel, runlogRel, runlogAbs, evs, only } = ctx;
  if (!existsSync(runlogAbs)) fatal(`runlog 不存在: ${runlogRel}。请先运行 --phase=producer（不得只跑 validator 就宣称通过）`);
  let runlog;
  try { runlog = JSON.parse(readFileSync(runlogAbs, 'utf8')); } catch (e) { fatal(`runlog 不是合法 JSON: ${runlogRel}`); }
  if (runlog.runlog_schema !== ROUND7_RUNLOG_SCHEMA) fatal(`runlog schema 不匹配: ${runlog.runlog_schema}`);
  const selected = only ? evs.filter((e) => only.includes(e.key)) : evs;
  if (args.dryRun) {
    console.log(`[round7-run] DRY RUN validate — runlog=${runlogRel} producer_runs=${(runlog.producer_runs || []).length}`);
    for (const es of selected) {
      const v = es.validator || {};
      const argv = Array.isArray(v.argv) ? v.argv : defaultValidatorArgv(es, runlogRel, spec);
      console.log(`  [validator] ${es.key}: ${formatArgv(maskArgv(argv))}`);
    }
    return 0;
  }
  const now = nowIso();
  runlog.validator_runs = Array.isArray(runlog.validator_runs) ? runlog.validator_runs.slice() : [];
  const order = [];
  if (!only) runlog.validator_runs = [];
  let anyFailed = false;
  for (const es of selected) {
    const key = es.key;
    const prod = (runlog.producer_runs || []).find((r) => r && r.key === key);
    const evidenceAbs = repoPath(es.file);
    const v = es.validator || {};
    const argv = Array.isArray(v.argv) && v.argv.length ? v.argv.slice() : defaultValidatorArgv(es, runlogRel, spec);
    let rec = {
      key,
      evidence_file: es.file,
      validator_status: 'failed',
      validator_exit_code: null,
      validator_started_at: now,
      validator_finished_at: now,
      validator_duration_ms: 0,
      validator_command: argv,
      validator_command_display: formatArgv(maskArgv(argv)),
      cwd: ROOT,
      evidence_sha256: fileExists(evidenceAbs) ? sha256File(evidenceAbs) : null,
      evidence_bytes: fileExists(evidenceAbs) ? statSync(evidenceAbs).size : null,
      reason: null,
      error: null,
      stdout_tail: '',
      stderr_tail: '',
    };
    if (!prod) {
      rec = { ...rec, validator_status: 'blocked', reason: 'producer runlog record 缺失（producer 未执行 → blocked；validator 不运行）', validator_exit_code: null, validator_started_at: null, validator_finished_at: null };
      runlog.validator_runs = runlog.validator_runs.filter((x) => x && x.key !== key);
      runlog.validator_runs.push(rec);
      order.push(key);
      console.log(`[round7-run] validator ${key}: blocked (no producer runlog record)`);
      continue;
    }
    if (prod.evidence_file !== es.file) rec.reason = `producer runlog evidence_file=${prod.evidence_file} ≠ spec=${es.file}`;
    if (!fileExists(evidenceAbs)) rec.reason = `evidence 文件不存在: ${es.file}（无法验证 producer 输出）`;
    if (rec.evidence_sha256 && prod.evidence_sha256 && rec.evidence_sha256 !== prod.evidence_sha256) rec.reason = `evidence 自 producer runlog 后被修改: runlog=${prod.evidence_sha256} 当前=${rec.evidence_sha256}`;
    // 即使 producer failed/blocked 也独立运行 validator（能读 JSON 就记录；不得覆盖 producer 结果）
    const r = spawnCapture({ argv, shell: false, cwd: ROOT, env: { ...process.env, ...(v.env || {}) }, timeoutMs: v.timeout_ms || 5 * 60 * 1000 });
    const passed = r.exit_code === 0 && !r.error;
    rec = {
      ...rec,
      validator_status: passed ? 'passed' : 'failed',
      validator_exit_code: r.exit_code,
      validator_started_at: r.started_at,
      validator_finished_at: r.finished_at,
      validator_duration_ms: r.duration_ms,
      validator_command: r.command_argv,
      validator_command_display: r.command_display,
      error: r.error,
      reason: rec.reason || (passed ? null : `validator exit_code=${r.exit_code}${r.error ? ' error=' + r.error : ''}`),
      stdout_tail: tail(r.stdout),
      stderr_tail: tail(r.stderr),
    };
    if (!passed) anyFailed = true;
    runlog.validator_runs = runlog.validator_runs.filter((x) => x && x.key !== key);
    runlog.validator_runs.push(rec);
    if (!order.includes(key)) order.push(key);
    console.log(`[round7-run] validator ${key}: status=${rec.validator_status} exit=${rec.validator_exit_code ?? 'null'} duration=${rec.validator_duration_ms ?? '?'}ms${rec.error ? ' error=' + rec.error.slice(0, 100) : ''}`);
  }
  const oldOrd = Array.isArray(runlog.validator_execution_order) ? runlog.validator_execution_order : [];
  runlog.validator_execution_order = [...oldOrd.filter((k) => !order.includes(k)), ...order];
  runlog.validator_phase_finished_at = nowIso();
  writeRunlog(runlogAbs, runlogRel, runlog);
  const vf = runlog.validator_runs.filter((x) => x.validator_status === 'failed').length;
  console.log(`[round7-run] validate done — validator_runs=${runlog.validator_runs.length} failed=${vf}`);
  return anyFailed ? 1 : 0;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { help(); return; }
  const phase = typeof args.phase === 'string' ? args.phase : 'producer';
  if (!['producer', 'validate', 'all'].includes(phase)) fatal(`--phase 必须是 producer|validate|all: ${phase}`);
  const ctx = parseSpec(args.spec, args);
  if (phase === 'producer' || phase === 'all') {
    const rc = runProducerPhase(ctx, args);
    if (rc !== 0 || phase === 'producer') { process.exitCode = rc; return; }
  }
  if (phase === 'validate' || phase === 'all') {
    process.exitCode = runValidatorPhase(ctx, args);
  }
}
main();
