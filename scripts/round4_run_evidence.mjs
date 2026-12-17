#!/usr/bin/env node
/**
 * Round4 统一证据执行器（EVID-01）。
 *
 * 作用：按 round4 spec 的 `evidence[].run` 逐项执行真实命令，记录真实：
 *   exit_code / started_at / finished_at / duration_ms / command(argv, 脱敏) / stdout/stderr tail /
 *   status(passed|failed|blocked|skipped) / data_source / code_head / source_fingerprint / evidence sha256+bytes。
 * 同时采集执行前后的源码 state（docs/audit 整体排除），写入 runlog：
 *   docs/audit/frontend-evidence-runlog-round4.json（默认；可 --runlog= 覆盖）
 *
 * 用法：
 *   node scripts/round4_run_evidence.mjs --spec=data/_testtmp/round4-evidence-spec.json [--runlog=<path>]
 *        [--only=key1,key2] [--dry-run] [--force] [--allow-dirty]
 *
 * spec.evidence[] 的 run 字段：
 *   { "argv": ["node", "scripts/frontend_audit.mjs", "--json=docs/audit/...round4-final.json", ...],
 *     "timeout_ms": 1800000, "cwd": ".", "env": { "KEY": "VALUE" } }
 *   { "blocked": { "reason": "...", "next_action": "...", "argv": [ ...可选：仍尝试探测并记录 attempt_exit_code... ] } }
 *   { "skipped": { "reason": "...", "next_action": "...", "argv": [ ...可选... ] } }
 * 说明：
 *   - blocked / skipped 的 exit_code 固定为 null；尝试命令的退出码单独记在 attempt_exit_code，不冒充 passed。
 *   - blocked/skipped 的 argv 可选；若执行后仍未生成 evidence 文件，runner 会写入一份最小
 *     `data2x.round4.blocked-evidence/v1`（或 skipped）JSON 作为“未通过”的诚实证据，绝不生成通过摘要。
 *   - 必须在 clean worktree（docs/audit 输出已排除）的 code_head 上运行；否则拒绝（exit 2）。
 *   - 部分重跑：--only=key1,key2 会与已有 runlog 合并（要求 code_head 与 source fingerprint 未变；否则用 --force 重跑全部）。
 *   - 退出码：0 = runlog 已写入且无 failed；1 = 有 evidence status=failed；2 = 参数/环境/源码 state 错误。
 *   - 日志中的命令参数已脱敏（--pass/--password/--token/--secret/--api-key/--authorization）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVIDENCE_OUTPUT_EXCLUDES,
  collectSourceState,
  deriveEvidenceSummary,
  gitTry,
  repoRel,
  sha256Buffer,
  sha256Text,
} from './lib/evidence-common.mjs';
import {
  ROUND4_RUNLOG_SCHEMA,
  VALID_DATA_SOURCES,
  formatArgv,
  isRound4Spec,
  maskArgv,
  maskCommandString,
  strictSourceExcludes,
  summarizeIso,
} from './round4_lib.mjs';

const ROOT = process.env.DATA2X_EVIDENCE_ROOT
  ? path.resolve(process.env.DATA2X_EVIDENCE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SPEC = 'data/_testtmp/round4-evidence-spec.json';
const DEFAULT_RUNLOG = 'docs/audit/frontend-evidence-runlog-round4.json';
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
  console.log(
    [
      'Round4 evidence runner',
      '用法: node scripts/round4_run_evidence.mjs --spec=<round4-spec.json> [--runlog=<path>] [--only=k1,k2] [--dry-run] [--force] [--allow-dirty]',
      `默认 spec: ${DEFAULT_SPEC}；默认 runlog: ${DEFAULT_RUNLOG}`,
      '退出码: 0=已记录且无 failed；1=存在 status=failed 的证据；2=参数/环境/源码 state 错误。',
    ].join('\n'),
  );
}

function fatal(msg, code = 2) {
  console.error(`[round4-run] ERROR: ${msg}`);
  process.exit(code);
}

function tail(s, n = TAIL_CHARS) {
  if (typeof s !== 'string') return '';
  return s.length > n ? s.slice(-n) : s;
}

function nowIso() {
  return new Date().toISOString();
}

function runnerEnvironment() {
  let npm = null;
  try {
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version'], { encoding: 'utf8', timeout: 5000, shell: process.platform === 'win32', windowsHide: true });
    if (r.status === 0 && r.stdout) npm = r.stdout.trim();
  } catch {
    /* optional */
  }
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

function prepareArgv(run) {
  if (!run || typeof run !== 'object') return null;
  if (Array.isArray(run.argv)) {
    if (!run.argv.length || run.argv.some((x) => typeof x !== 'string')) fatal('run.argv 必须是非空字符串数组');
    return { argv: run.argv.slice(), shell: false };
  }
  if (typeof run.argv === 'string' && run.argv.trim()) return { commandString: run.argv, shell: true };
  if (typeof run.command === 'string' && run.command.trim()) return { commandString: run.command, shell: true };
  return null;
}

function executeArgv({ argv, shell, cwd, env, timeoutMs }) {
  const masked = maskArgv(argv);
  const started = nowIso();
  const t0 = Date.now();
  let execArgv = argv.slice();
  let useShell = shell;
  if (!useShell && process.platform === 'win32' && /\.(cmd|bat)$/i.test(execArgv[0])) useShell = true;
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
  let exitCode = null;
  let error = null;
  if (r.error) {
    error = r.error.code === 'ETIMEDOUT' ? `timeout after ${timeoutMs}ms` : String(r.error.message || r.error).slice(0, 400);
  }
  if (typeof r.status === 'number') exitCode = r.status;
  if (r.signal) error = `${error ? error + '; ' : ''}signal=${r.signal}`;
  const stdout = typeof r.stdout === 'string' ? r.stdout : r.stdout ? String(r.stdout) : '';
  const stderr = typeof r.stderr === 'string' ? r.stderr : r.stderr ? String(r.stderr) : '';
  return {
    command_argv: masked,
    command_display: formatArgv(masked),
    cwd,
    started_at: started,
    finished_at: finished,
    duration_ms: Date.now() - t0,
    exit_code: exitCode,
    error,
    stdout,
    stderr,
  };
}

function executeCommandString({ commandString, cwd, env, timeoutMs }) {
  const masked = maskCommandString(commandString);
  const started = nowIso();
  const t0 = Date.now();
  const r = spawnSync(commandString, { cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024, windowsHide: true, shell: true });
  const finished = nowIso();
  let exitCode = null;
  let error = null;
  if (r.error) error = r.error.code === 'ETIMEDOUT' ? `timeout after ${timeoutMs}ms` : String(r.error.message || r.error).slice(0, 400);
  if (typeof r.status === 'number') exitCode = r.status;
  if (r.signal) error = `${error ? error + '; ' : ''}signal=${r.signal}`;
  const stdout = typeof r.stdout === 'string' ? r.stdout : r.stdout ? String(r.stdout) : '';
  const stderr = typeof r.stderr === 'string' ? r.stderr : r.stderr ? String(r.stderr) : '';
  return {
    command_argv: null,
    command: masked,
    command_display: masked,
    cwd,
    started_at: started,
    finished_at: finished,
    duration_ms: Date.now() - t0,
    exit_code: exitCode,
    error,
    stdout,
    stderr,
  };
}

function runOne(entry, run, { cwd, env, timeoutMs }) {
  const prepared = prepareArgv(run);
  if (!prepared) return { blocked: true, error: 'run 既无 argv 也无 command' };
  if (prepared.commandString !== undefined) return executeCommandString({ commandString: prepared.commandString, cwd, env, timeoutMs });
  return executeArgv({ argv: prepared.argv, shell: prepared.shell, cwd, env, timeoutMs });
}

function fileHash(root, rel) {
  const abs = path.join(root, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  const buf = readFileSync(abs);
  return { bytes: buf.length, sha256: sha256Buffer(buf) };
}

function writeMinimalBlockedEvidence(root, entry, record, kind) {
  const rel = entry.file;
  const abs = path.join(root, rel);
  if (existsSync(abs)) return;
  mkdirSync(path.dirname(abs), { recursive: true });
  const payload = {
    audit_schema: `data2x.round4.${kind}-evidence/v1`,
    key: entry.key,
    status: kind,
    reason: record.reason ?? null,
    next_action: record.next_action ?? null,
    attempt: record.attempt_exit_code !== undefined || record.command_argv || record.command
      ? {
          command: record.command_argv ?? record.command ?? null,
          exit_code: record.attempt_exit_code ?? null,
          started_at: record.started_at ?? null,
          finished_at: record.finished_at ?? null,
          error: record.attempt_error ?? null,
        }
      : null,
    recorded_by: 'scripts/round4_run_evidence.mjs',
    recorded_at: nowIso(),
    note: 'Runner-generated minimal evidence for a blocked/skipped item. It does not claim any test passed; no total/passed summary is fabricated.',
  };
  writeFileSync(abs, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    help();
    return;
  }
  const specArg = typeof args.spec === 'string' ? args.spec : DEFAULT_SPEC;
  const specAbs = path.resolve(ROOT, specArg);
  const specRel = repoRel(specAbs, ROOT);
  if (!specRel || !existsSync(specAbs)) fatal(`spec 不存在或不在仓库内: ${specArg}`);
  let spec;
  try {
    spec = JSON.parse(readFileSync(specAbs, 'utf8'));
  } catch (e) {
    fatal(`spec 不是合法 JSON: ${String(e && e.message ? e.message : e)}`);
  }
  if (!isRound4Spec(spec)) fatal('spec 不是 round4 严格 spec（需要 spec_schema=data2x.frontend-evidence-spec/v2 或 round=round4 / strict=true）');
  const evSpecs = Array.isArray(spec.evidence) ? spec.evidence.slice().sort((a, b) => String(a.key).localeCompare(String(b.key))) : [];
  if (!evSpecs.length) fatal('spec.evidence 为空');
  const keys = new Set();
  for (const e of evSpecs) {
    if (!e || typeof e !== 'object' || !e.key || !e.file) fatal('spec.evidence[] 需要 {key,file,run,...}');
    if (keys.has(e.key)) fatal(`spec.evidence key 重复: ${e.key}`);
    keys.add(e.key);
    if (!VALID_DATA_SOURCES.includes(e.data_source)) fatal(`evidence ${e.key} 缺少合法 data_source（real|mock|mixed）: ${JSON.stringify(e.data_source)}`);
    if (!e.run || typeof e.run !== 'object') fatal(`evidence ${e.key} 缺少 run（argv/blocked/skipped）`);
  }
  let only = null;
  if (typeof args.only === 'string') {
    only = args.only.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = only.filter((k) => !keys.has(k));
    if (unknown.length) fatal(`--only 含未知 key: ${unknown.join(', ')}`);
  }
  const runlogRel = repoRel(path.resolve(ROOT, typeof args.runlog === 'string' ? args.runlog : spec.runlog ?? DEFAULT_RUNLOG), ROOT);
  if (!runlogRel) fatal('runlog 路径必须在仓库内');
  const runlogAbs = path.join(ROOT, runlogRel);
  const specExcludes = strictSourceExcludes([...(Array.isArray(spec.exclude) ? spec.exclude : []), specRel]);
  const collect = () => collectSourceState({ cwd: ROOT, exclude: specExcludes });
  const stripSource = (s) => {
    const o = { ...s };
    delete o.collected_at;
    return o;
  };

  const sourceStart = collect();
  const head = sourceStart.git_head;
  if (!head) fatal('无法解析当前 git HEAD');
  if (spec.code_head && spec.code_head !== head) fatal(`spec.code_head=${spec.code_head} ≠ 当前 HEAD=${head}；请 checkout 到被测 code_head 后再运行证据`);
  if (!sourceStart.worktree_clean && !args.allowDirty) {
    const un = (sourceStart.untracked_files || []).map((x) => x.path);
    const tr = (sourceStart.tracked_changed_files || []).map((x) => x.path || `${x.status}:${x.path}`);
    fatal(
      `工作区不干净（docs/audit 已排除）：tracked_changed=${tr.length}${tr.length ? ' [' + tr.slice(0, 8).join(', ') + ']' : ''}, untracked=${un.length}${un.length ? ' [' + un.slice(0, 8).join(', ') + ']' : ''}。` +
        ' 请先提交功能代码/工具/被测脚本（证据输出放 docs/audit），或在确认后使用 --allow-dirty（不推荐，最终 checker 会失败）。',
    );
  }

  let existing = null;
  if (existsSync(runlogAbs) && !args.force && !args.dryRun) {
    try {
      existing = JSON.parse(readFileSync(runlogAbs, 'utf8'));
    } catch (e) {
      fatal(`已有 runlog 不是合法 JSON: ${runlogRel}: ${String(e && e.message ? e.message : e)}；用 --force 覆盖`);
    }
    if (existing.runlog_schema !== ROUND4_RUNLOG_SCHEMA) fatal(`已有 runlog schema 不匹配: ${existing.runlog_schema}; 用 --force 覆盖`);
    if (existing.code_head !== head) fatal(`已有 runlog 的 code_head=${existing.code_head} ≠ 当前 HEAD=${head}；源码已变，不能合并，请 --force 重跑全部证据`);
    if (existing.source_fingerprint_sha256 !== sourceStart.source_fingerprint_sha256) fatal(`已有 runlog 的 source_fingerprint 与当前不符（源码/未跟踪文件变化）；请清理后 --force 重跑全部证据`);
  }

  const toRun = evSpecs.filter((e) => (only ? only.includes(e.key) : true));
  const existingByKey = new Map((existing?.runs || []).map((r) => [r.key, r]));
  if (only && existing) {
    // 保留未在 --only 中的已有记录；--only 中的条目重新执行
  }
  const dry = !!args.dryRun;
  if (dry) {
    console.log(`[round4-run] DRY RUN — code_head=${head} source_fingerprint=${sourceStart.source_fingerprint_sha256} worktree_clean=${sourceStart.worktree_clean}`);
    for (const e of toRun) {
      const run = e.run;
      if (run.blocked) {
        const prep = prepareArgv(run.blocked);
        console.log(`  [blocked] ${e.key}: ${run.blocked.reason}${prep ? ' | attempt: ' + (prep.argv ? formatArgv(maskArgv(prep.argv)) : maskCommandString(prep.commandString)) : ' | (no attempt command)'}`);
      } else if (run.skipped) {
        console.log(`  [skipped] ${e.key}: ${run.skipped.reason}`);
      } else {
        const prep = prepareArgv(run);
        console.log(`  [run] ${e.key}: ${prep ? (prep.argv ? formatArgv(maskArgv(prep.argv)) : maskCommandString(prep.commandString)) : '(invalid run)'}`);
      }
    }
    return;
  }

  const runnerEnv = runnerEnvironment();
  const runs = new Map(existing ? existingByKey : []);
  const executionOrder = existing?.execution_order ? existing.execution_order.slice() : [];
  let anyFailed = false;
  for (const entry of toRun) {
    if (executionOrder.includes(entry.key)) executionOrder.splice(executionOrder.indexOf(entry.key), 1);
    executionOrder.push(entry.key);
    const run = entry.run;
    const cwd = run.cwd ? path.resolve(ROOT, run.cwd) : ROOT;
    const timeoutMs = typeof run.timeout_ms === 'number' && run.timeout_ms > 0 ? run.timeout_ms : DEFAULT_TIMEOUT_MS;
    const env = { ...process.env, ...(run.env && typeof run.env === 'object' ? run.env : {}) };
    const rec = {
      key: entry.key,
      evidence_file: entry.file,
      kind: entry.kind ?? null,
      data_source: entry.data_source,
      status: null,
      exit_code: null,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      command_argv: null,
      command: null,
      command_display: null,
      cwd,
      reason: null,
      next_action: null,
      error: null,
      attempt_exit_code: null,
      attempt_command_argv: null,
      attempt_error: null,
      stdout_tail: '',
      stderr_tail: '',
      evidence_sha256: null,
      evidence_bytes: null,
      evidence_exists: false,
      evidence_declared_exit_code: null,
      evidence_summary_derived: null,
    };
    const execOne = (specRun, label) => {
      const t0 = Date.now();
      const r = runOne(entry, specRun, { cwd, env, timeoutMs });
      const dt = Date.now() - t0;
      if (r.blocked) {
        rec.started_at = nowIso();
        rec.finished_at = rec.started_at;
        rec.duration_ms = 0;
        rec.error = r.error;
        return { r: null, dt };
      }
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      console.log(`[round4-run] ${label} ${entry.key}: exit=${r.exit_code}${r.error ? ' error=' + r.error : ''} duration=${r.duration_ms}ms`);
      return { r, dt };
    };

    if (run.blocked || run.skipped) {
      const kind = run.blocked ? 'blocked' : 'skipped';
      const cfg = run.blocked || run.skipped;
      rec.status = kind;
      rec.reason = cfg.reason ?? null;
      rec.next_action = cfg.next_action ?? null;
      const prep = prepareArgv(cfg);
      if (prep) {
        const { r } = execOne(cfg, `attempt(${kind})`);
        rec.command_argv = r.command_argv;
        rec.command = r.command_argv ?? r.command ?? null;
        rec.command_display = r.command_display;
        rec.started_at = r.started_at;
        rec.finished_at = r.finished_at;
        rec.duration_ms = r.duration_ms;
        rec.attempt_exit_code = r.exit_code;
        rec.attempt_command_argv = r.command_argv;
        rec.attempt_error = r.error;
        rec.error = r.error;
        rec.stdout_tail = tail(r.stdout);
        rec.stderr_tail = tail(r.stderr);
      } else {
        rec.started_at = nowIso();
        rec.finished_at = rec.started_at;
        rec.duration_ms = 0;
      }
      // 证据文件：若 probe 已生成则用；否则写一份最小 blocked/skipped 证据（不伪造通过）。
      writeMinimalBlockedEvidence(ROOT, entry, rec, kind);
    } else {
      const { r } = execOne(run, 'run');
      rec.command_argv = r.command_argv;
      rec.command = r.command_argv ?? r.command ?? null;
      rec.command_display = r.command_display;
      rec.started_at = r.started_at;
      rec.finished_at = r.finished_at;
      rec.duration_ms = r.duration_ms;
      rec.exit_code = r.exit_code;
      rec.error = r.error;
      rec.stdout_tail = tail(r.stdout);
      rec.stderr_tail = tail(r.stderr);
      rec.status = r.exit_code === 0 && !r.error ? 'passed' : 'failed';
      if (r.exit_code === 0 && r.error) rec.status = 'failed';
    }

    const h = fileHash(ROOT, entry.file);
    if (h) {
      rec.evidence_exists = true;
      rec.evidence_sha256 = h.sha256;
      rec.evidence_bytes = h.bytes;
      try {
        const j = JSON.parse(readFileSync(path.join(ROOT, entry.file), 'utf8'));
        if (j && typeof j === 'object') {
          rec.evidence_declared_exit_code = typeof j.exit_code === 'number' ? j.exit_code : null;
          // 证据 JSON 自身声明 blocked/skipped/failed（例如 Doris 脚本探测后写 result.status=blocked 且进程仍 exit 0）：
          // 不能因为进程 exit 0 就把 blocked 记成 passed；真实进程退出码保留在 attempt_exit_code，blocked 的 exit_code=null。
          if (rec.status === 'passed' || rec.status === 'failed') {
            const evStatus = typeof j.result?.status === 'string' ? j.result.status : typeof j.status === 'string' ? j.status : null;
            const declaresBlocked = evStatus === 'blocked' || evStatus === 'skipped' || (rec.status === 'passed' && j.summary && typeof j.summary.blocked === 'number' && j.summary.blocked > 0 && !(typeof j.summary.failed === 'number' && j.summary.failed > 0));
            if (declaresBlocked) {
              const kind = evStatus === 'skipped' ? 'skipped' : 'blocked';
              rec.attempt_exit_code = rec.exit_code;
              rec.exit_code = null;
              rec.status = kind;
              const blockedIds = Array.isArray(j.summary?.blocked_case_ids) ? j.summary.blocked_case_ids : [];
              rec.reason = rec.reason || (blockedIds.length ? `evidence-declared blocked cases: ${blockedIds.slice(0, 8).join(', ')}${blockedIds.length > 8 ? ' …' : ''}` : j.blocked_reason || `evidence JSON reports ${kind} (result.status=${evStatus ?? 'n/a'})`);
              rec.next_action = rec.next_action || entry.next_action || j.next_action || 'restore the blocked environment/dependency and rerun this evidence command';
              if (rec.command_argv === null && rec.command === null) rec.command = null;
            } else if (evStatus === 'failed' && rec.status === 'passed') {
              rec.status = 'failed';
              rec.error = rec.error || 'evidence JSON reports failed while process exit_code=0';
            }
          }
          if (rec.status === 'passed' || rec.status === 'failed') {
            const d = deriveEvidenceSummary(j, entry.kind || 'unknown');
            rec.evidence_summary_derived = {
              total: d.summary.total ?? null,
              passed: d.summary.passed ?? null,
              failed: d.summary.failed ?? null,
              warnings: d.summary.warnings ?? null,
              failures: d.summary.failures ?? null,
              supported: d.supported,
              fail_issues: d.issues.filter((i) => i.severity === 'fail').map((i) => i.code),
            };
          }
        }
      } catch {
        /* checker will flag invalid JSON if applicable */
      }
    } else {
      if (rec.status === 'passed') {
        rec.status = 'failed';
        rec.error = `${rec.error ? rec.error + '; ' : ''}evidence file missing after exit 0: ${entry.file}`;
      } else if (rec.status === 'blocked' || rec.status === 'skipped') {
        rec.error = `${rec.error ? rec.error + '; ' : ''}evidence file missing: ${entry.file}`;
      }
    }
    if (rec.status === 'failed') anyFailed = true;
    runs.set(entry.key, rec);
    // 增量写 runlog，避免中途崩溃丢失已完成记录（source_end 在结束时补）
    if (existing) {
      existing.runs = [...runs.values()].sort((a, b) => a.key.localeCompare(b.key));
      existing.execution_order = executionOrder;
      existing.finished_at = nowIso();
      mkdirSync(path.dirname(runlogAbs), { recursive: true });
      writeFileSync(runlogAbs, JSON.stringify(existing, null, 2) + '\n', 'utf8');
    }
  }

  // 未在 --only 中且已有 runlog 的记录保留；全新运行中缺失的 key 不应存在。
  const finalRuns = [...runs.values()].sort((a, b) => a.key.localeCompare(b.key));
  if (!existing) {
    const missing = evSpecs.filter((e) => !runs.has(e.key)).map((e) => e.key);
    if (missing.length) {
      // 只可能出现在 --only 且无已有 runlog 的情况：明确报错，避免生成不完整 runlog。
      fatal(`--only=${only ? only.join(',') : ''} 且没有已有 runlog：缺少未执行条目 ${missing.join(', ')}。请去掉 --only 全量运行，或先全量运行。`);
    }
  }

  const sourceEnd = collect();
  const sourceStable = sourceEnd.source_fingerprint_sha256 === sourceStart.source_fingerprint_sha256;
  const startedAt = existing?.started_at || sourceStart.collected_at || nowIso();
  const runlog = {
    runlog_schema: ROUND4_RUNLOG_SCHEMA,
    generatedAt: nowIso(),
    tool: { name: 'scripts/round4_run_evidence.mjs', node: process.version },
    spec: { path: specRel, sha256: sha256Buffer(readFileSync(specAbs)) },
    code_head: head,
    branch: sourceStart.git_branch,
    source_fingerprint_sha256: sourceStart.source_fingerprint_sha256,
    worktree_clean: sourceStart.worktree_clean,
    source_state: sourceStart.source_state,
    source_stable: sourceStable,
    source_start_fingerprint_sha256: sourceStart.source_fingerprint_sha256,
    source_end_fingerprint_sha256: sourceEnd.source_fingerprint_sha256,
    git_diff_binary_sha256: sourceStart.git_diff_binary_sha256,
    git_diff_bytes: sourceStart.git_diff_bytes,
    untracked_manifest_sha256: sourceStart.untracked_manifest_sha256,
    tracked_changed_files: sourceStart.tracked_changed_files,
    untracked_files: sourceStart.untracked_files,
    excluded_from_source_hash: specExcludes,
    source: stripSource(sourceStart),
    source_end: stripSource(sourceEnd),
    started_at: startedAt,
    finished_at: nowIso(),
    execution_order: executionOrder,
    runner_environment: runnerEnv,
    runs: finalRuns,
  };
  mkdirSync(path.dirname(runlogAbs), { recursive: true });
  writeFileSync(runlogAbs, JSON.stringify(runlog, null, 2) + '\n', 'utf8');

  const counts = { passed: 0, failed: 0, blocked: 0, skipped: 0 };
  for (const r of finalRuns) counts[r.status] = (counts[r.status] || 0) + 1;
  console.log(`\n[round4-run] wrote ${runlogRel} — runs=${finalRuns.length} passed=${counts.passed} failed=${counts.failed} blocked=${counts.blocked} skipped=${counts.skipped}`);
  console.log(`[round4-run] code_head=${head} source_fingerprint=${sourceStart.source_fingerprint_sha256} worktree_clean=${sourceStart.worktree_clean} source_stable=${sourceStable}`);
  if (!sourceStable) console.error('[round4-run] WARNING: source state changed during evidence execution; runlog.source_stable=false —— 必须冻结源码后重跑');
  if (!sourceStart.worktree_clean) console.error('[round4-run] WARNING: worktree was dirty (--allow-dirty); final manifest/checker 会失败');
  if (counts.failed) console.error(`[round4-run] ${counts.failed} evidence item(s) status=failed —— 修复后重跑对应 key（--only=…）或全量。`);
  process.exitCode = counts.failed > 0 ? 1 : !sourceStable || !sourceStart.worktree_clean ? 2 : 0;
}

main();
