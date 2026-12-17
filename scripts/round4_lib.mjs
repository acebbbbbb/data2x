/**
 * Round4 EVID-01 严格证据闭环：公共常量与小工具。
 *
 * 严格模式约定（manifest_schema = data2x.frontend-evidence-manifest/v2）：
 *   - code_head      = 被测试功能代码 commit（由 runlog 在证据执行时采集）
 *   - evidence_head  = 提交全部证据 JSON/runlog/截图的 commit（最终必须非空且仓库可解析）
 *   - runlog         = scripts/round4_run_evidence.mjs 产出的真实执行记录（exit_code/started/finished/command）
 *   - manifest 的 source state 来自 runlog 执行时采集的状态（不是生成 manifest 时的状态），
 *     因此可以在证据 commit 之后、交付 commit 之前生成/重生成 manifest 而不改变 fingerprint。
 *   - 证据输出统一位于 docs/audit/，严格模式下 docs/audit 整体从源码 state 排除，避免自指。
 *
 * round2/round3 的 legacy 行为不受本文件影响。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { EVIDENCE_OUTPUT_EXCLUDES, EMPTY_SHA256, deepEqual, sha256Text, stableStringify } from './lib/evidence-common.mjs';

export const ROUND4_SPEC_SCHEMA = 'data2x.frontend-evidence-spec/v2';
export const ROUND4_MANIFEST_SCHEMA = 'data2x.frontend-evidence-manifest/v2';
export const ROUND4_RUNLOG_SCHEMA = 'data2x.round4-runlog/v1';
export const ROUND4_CONSISTENCY_SCHEMA = 'data2x.frontend-evidence-consistency/v2';
export const DEFAULT_RUNLOG = 'docs/audit/frontend-evidence-runlog-round4.json';
export const DEFAULT_MANIFEST = 'docs/audit/frontend-remediation-round4-final.json';
export const DEFAULT_CONSISTENCY = 'docs/audit/frontend-evidence-consistency-round4-final.json';
export const DEFAULT_REPORT = 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md';
export const DEFAULT_REPORT_CLAIMS = 'docs/audit/frontend-round4-report-claims.json';
export const EVIDENCE_OUTPUT_ROOT = 'docs/audit';

export const VALID_STATUSES = ['passed', 'failed', 'blocked', 'skipped'];
export const VALID_DATA_SOURCES = ['real', 'mock', 'mixed'];

export function isRound4Spec(spec) {
  return !!spec && typeof spec === 'object' && (spec.spec_schema === ROUND4_SPEC_SCHEMA || spec.strict === true || spec.round === 'round4' || spec.evidence_mode === 'round4-strict');
}

export function isRound4Manifest(raw) {
  return !!raw && typeof raw === 'object' && (raw.manifest_schema === ROUND4_MANIFEST_SCHEMA || raw.strict === true || raw.evidence_mode === 'round4-strict');
}

/** 严格模式的源码 state 排除清单：docs/audit 整个目录 + spec 额外排除 + 生成物。 */
export function strictSourceExcludes(extra = []) {
  const out = new Set(['docs/audit', ...EVIDENCE_OUTPUT_EXCLUDES]);
  for (const x of extra) {
    const s = String(x || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (s && !s.startsWith('..')) out.add(s);
  }
  return [...out].sort();
}

export function hashBytes(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function summarizeIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
}

export function maskArgv(argv) {
  const out = [];
  const secretFlag = /^--(pass|password|token|secret|authorization|api[-_]?key|access[-_]?token|refresh[-_]?token)$/i;
  const secretEq = /^(--(?:pass|password|token|secret|authorization|api[-_]?key|access[-_]?token|refresh[-_]?token))=(.*)$/i;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const m = a.match(secretEq);
    if (m) out.push(`${m[1]}=***`);
    else if (secretFlag.test(a) && i + 1 < argv.length) {
      out.push(a, '***');
      i += 1;
    } else out.push(a);
  }
  return out;
}

export function maskCommandString(command) {
  return String(command)
    .replace(/(--(?:pass|password|token|secret|authorization|api[-_]?key)=)([^\s"']+|"[^"]*"|'[^']*')/gi, '$1***')
    .replace(/(--(?:pass|password|token|secret|authorization|api[-_]?key)\s+)([^\s"']+|"[^"]*"|'[^']*')/gi, '$1***');
}

export function quoteArg(a) {
  const s = String(a);
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`;
}

export function formatArgv(argv) {
  return argv.map(quoteArg).join(' ');
}

export function commandFromRecord(rec) {
  if (!rec) return null;
  if (Array.isArray(rec.command_argv)) return rec.command_argv;
  if (Array.isArray(rec.command)) return rec.command;
  if (typeof rec.command === 'string') return rec.command;
  return null;
}

/** 从 evidence 的 environment（或 runlog 的 runner_environment）生成稳定环境标识。 */
export function compactEnvironment(env) {
  if (!env || typeof env !== 'object') return null;
  let pw = null;
  if (env.playwright && typeof env.playwright === 'object') pw = env.playwright.version ?? null;
  else if (typeof env.playwright === 'string') pw = env.playwright;
  let browser = null;
  if (env.browser && typeof env.browser === 'object') browser = [env.browser.name || '', env.browser.version || ''].join(' ').trim() || null;
  else if (typeof env.browser === 'string') browser = env.browser;
  let osv = null;
  if (env.os && typeof env.os === 'object') osv = [env.os.platform || env.os.type || '', env.os.release || env.os.version || ''].join(' ').trim() || null;
  else if (typeof env.os === 'string') osv = env.os;
  const compact = {
    node: env.node ?? null,
    npm: env.npm ?? null,
    playwright: pw,
    browser,
    os: osv,
    arch: env.os?.arch ?? env.arch ?? null,
  };
  if (!Object.values(compact).some((v) => v != null)) return null;
  return compact;
}

export function environmentIdentity(evidenceJson, runnerEnvironment) {
  let compact = compactEnvironment(evidenceJson?.environment);
  let source = 'evidence';
  if (!compact) {
    compact = compactEnvironment(runnerEnvironment);
    source = 'runlog';
  }
  if (!compact) return null;
  const id = 'env-' + sha256Text(stableStringify(compact)).slice(0, 12);
  return { id, summary: compact, source };
}

/** 由 spec + 运行参数推导各默认/覆盖路径（统一相对仓库根的 POSIX 路径）。 */
export function round4Paths(spec, args = {}) {
  const pick = (argVal, specVal, def) => {
    const v = typeof argVal === 'string' && argVal ? argVal : typeof specVal === 'string' && specVal ? specVal : def;
    return String(v).replace(/\\/g, '/').replace(/^\.\//, '');
  };
  const reportSpec = spec?.report && typeof spec.report === 'object' ? spec.report : {};
  return {
    runlog: pick(args.runlog, spec?.runlog, DEFAULT_RUNLOG),
    manifest: pick(args.out, spec?.manifest_out, DEFAULT_MANIFEST),
    consistency: pick(args.consistencyOut, spec?.consistency_out, DEFAULT_CONSISTENCY),
    report: pick(args.report, reportSpec.file ?? spec?.report_file, DEFAULT_REPORT),
    claims: pick(args.claimsOut, reportSpec.claims_file ?? spec?.report_claims_file, DEFAULT_REPORT_CLAIMS),
  };
}

/** 读取当前 git HEAD（同步、容错）。 */
export function gitHead(root, gitTry) {
  const r = gitTry(root, ['rev-parse', 'HEAD']);
  return r.ok ? r.out.trim() : null;
}

/** 严格 stale 判定：code_head → HEAD 的差异中，除证据输出外不得有任何文件；工作树也不得有非证据变更。 */
export function computeStaleState({ root, gitTry, codeHead, evidenceHead, currentHead, manifest, manifestRel, consistencyRel, extraAllowed = [] }) {
  const allowed = (p) => {
    const s = String(p || '').replace(/\\/g, '/');
    if (!s) return false;
    if (s === EVIDENCE_OUTPUT_ROOT || s.startsWith(EVIDENCE_OUTPUT_ROOT + '/')) return true;
    const exact = new Set([
      manifestRel,
      consistencyRel,
      manifest?.runlog?.path,
      manifest?.report?.path,
      manifest?.report?.file,
      manifest?.report_claims_file,
      ...extraAllowed,
    ].filter(Boolean));
    if (exact.has(s)) return true;
    for (const e of manifest?.evidence || []) if (e && e.file === s) return true;
    for (const sc of manifest?.screenshots || []) if (sc && sc.dir && (s === sc.dir || s.startsWith(sc.dir + '/'))) return true;
    for (const a of manifest?.extra_artifacts || []) if (a && a.file === s) return true;
    for (const p of manifest?.evidence_paths || []) if (p && (s === p || s.startsWith(p.replace(/\/+$/, '') + '/'))) return true;
    return false;
  };
  const result = {
    code_head: codeHead,
    evidence_head: evidenceHead,
    current_head: currentHead,
    stale: false,
    reasons: [],
    non_evidence_changed: [],
    worktree_non_evidence_changed: [],
    worktree_untracked_non_evidence: [],
    checks: [],
  };
  const addCheck = (status, id, message) => result.checks.push({ status, id, message });
  if (!codeHead) {
    result.stale = true;
    result.reasons.push('code_head missing');
    return result;
  }
  if (!gitTry(root, ['cat-file', '-e', `${codeHead}^{commit}`]).ok) {
    result.stale = true;
    result.reasons.push(`code_head ${codeHead} not found in repo`);
    return result;
  }
  if (evidenceHead) {
    if (!gitTry(root, ['cat-file', '-e', `${evidenceHead}^{commit}`]).ok) {
      result.stale = true;
      result.reasons.push(`evidence_head ${evidenceHead} not found in repo`);
      return result;
    }
    if (!gitTry(root, ['merge-base', '--is-ancestor', codeHead, evidenceHead]).ok) {
      result.stale = true;
      result.reasons.push(`code_head ${codeHead} 不是 evidence_head ${evidenceHead} 的祖先`);
    } else addCheck('pass', 'evidence-head-descends-code', `code_head 是 evidence_head 的祖先`);
    if (currentHead && gitTry(root, ['merge-base', '--is-ancestor', evidenceHead, currentHead]).ok) addCheck('pass', 'head-descends-evidence', `evidence_head 是当前 HEAD 的祖先（或相同）`);
    else {
      result.stale = true;
      result.reasons.push(`evidence_head ${evidenceHead} 不是当前 HEAD ${currentHead} 的祖先：证据提交尚未落到当前分支`);
    }
  } else {
    result.stale = true;
    result.reasons.push('evidence_head missing');
  }
  if (currentHead) {
    const d = gitTry(root, ['-c', 'core.quotepath=false', 'diff', '--name-only', codeHead, currentHead, '--']);
    if (!d.ok) {
      result.stale = true;
      result.reasons.push('git diff code_head..HEAD failed');
    } else {
      const changed = d.out.split('\n').map((s) => s.trim()).filter(Boolean);
      result.changed_since_code_head = changed;
      result.non_evidence_changed = changed.filter((p) => !allowed(p));
      if (result.non_evidence_changed.length) {
        result.stale = true;
        result.reasons.push(`code_head 之后存在非证据变更 ${result.non_evidence_changed.length} 个: ${result.non_evidence_changed.slice(0, 8).join(', ')}`);
        addCheck('fail', 'stale-source-changed', `源码在 code_head 之后发生变化: ${result.non_evidence_changed.slice(0, 8).join(', ')}`);
      } else addCheck('pass', 'no-non-evidence-changes', `code_head..HEAD 的变更全部是证据/报告/交付输出（${changed.length} 个文件）`);
    }
    // 工作树 vs code_head：非证据路径必须完全一致；未跟踪非证据文件也不允许。
    const wd = gitTry(root, ['-c', 'core.quotepath=false', 'diff', '--name-only', codeHead, '--']);
    if (wd.ok) {
      const wt = wd.out.split('\n').map((s) => s.trim()).filter(Boolean);
      result.worktree_non_evidence_changed = wt.filter((p) => !allowed(p));
      if (result.worktree_non_evidence_changed.length) {
        result.stale = true;
        result.reasons.push(`工作树相对 code_head 有非证据改动: ${result.worktree_non_evidence_changed.slice(0, 8).join(', ')}`);
      }
    }
  }
  return result;
}

/** 读取 report claims sidecar（build_round4_report 生成）。 */
export function readClaimsSidecar(root, rel) {
  if (!rel) return null;
  const abs = path.isAbsolute(rel) ? rel : path.join(root, rel);
  if (!existsSync(abs)) return null;
  try {
    const j = JSON.parse(readFileSync(abs, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

export { EMPTY_SHA256, deepEqual, sha256Text, stableStringify };
