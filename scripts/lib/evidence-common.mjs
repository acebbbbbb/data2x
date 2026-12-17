/**
 * EVID-01 公共工具：证据明细派生、行数口径、截图目录摘要、性能/视觉指标重算、mock 信号。
 *
 * 设计原则：
 *   - 摘要必须优先从明细数组派生；无法从明细独立重算的字段标记为 declared / warn，不假通过。
 *   - 所有哈希使用小写 hex SHA-256；目录摘要按相对仓库路径排序，保证确定性。
 *   - 仅使用 Node 内置模块，不引入依赖；不修改任何证据/源码文件。
 *
 * 行数口径（全项目统一，报告数字必须引用 total_lines）：
 *   total_lines = 按字节计 LF (0x0A) 的个数（CRLF 视为一个换行）；
 *                 若文件非空且末尾没有换行，补计最后一行（即 wc -l 的常用语义）。
 *                 包含空行。
 *   non_empty_lines = 去掉仅含空白字符的行后的行数，仅作附加说明，不得用于对外“行数”。
 *   与本仓库 LF 结尾的源文件对比时，total_lines 与 Python str.splitlines() 的长度一致。
 *
 * 注意：recomputePerfMetrics / recomputeVisualSummary 是
 *   scripts/frontend_performance.mjs#aggregateMetrics 与 scripts/frontend_visual_metrics.mjs
 *   summary 派生逻辑的独立镜像（那些脚本不导出纯函数）。若上游派生逻辑变更，需同步更新此处，
 *   否则 consistency checker 会报 derived mismatch（这是预期的提醒）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { EVIDENCE_OUTPUT_EXCLUDES, collectSourceState, sha256Hex, toPosix } from './audit-meta.mjs';

export { EVIDENCE_OUTPUT_EXCLUDES, collectSourceState, sha256Hex, toPosix };

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const LINE_COUNT_DEFINITION =
  'total_lines = LF(0x0A) 字节数（CRLF 计 1 行；非空且末尾无换行时补计最后一行，等价于 wc -l 常用语义），包含空行；non_empty_lines 仅作附加说明，报告必须引用 total_lines。';
export const INP_GOOD_MS = 200;
export const INP_POOR_MS = 500;

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(text) {
  return sha256Buffer(Buffer.from(String(text), 'utf8'));
}

export function hashFile(abs) {
  const buf = readFileSync(abs);
  return { bytes: buf.length, sha256: sha256Buffer(buf) };
}

/** 统一总行数口径（见文件头注释）。 */
export function countTextLines(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  let lf = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) lf += 1;
  const endsWithNewline = buf.length > 0 && buf[buf.length - 1] === 0x0a;
  const total = lf + (buf.length > 0 && !endsWithNewline ? 1 : 0);
  const text = buf.toString('utf8');
  const lines = text.split(/\r\n|\n|\r/);
  const nonEmpty = lines.filter((l) => l.trim().length > 0).length;
  return { total_lines: total, non_empty_lines: nonEmpty, ends_with_newline: endsWithNewline };
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map((v) => stableStringify(v)).join(',') + ']';
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

export function fmtVal(value, max = 240) {
  let s;
  try {
    s = typeof value === 'string' ? JSON.stringify(value) : stableStringify(value);
  } catch {
    s = String(value);
  }
  if (s === undefined) s = 'undefined';
  return s.length > max ? s.slice(0, max) + `…(${s.length} chars)` : s;
}

/** 规范化为仓库相对 POSIX 路径；绝对/越界返回 null。 */
export function repoRel(target, root) {
  const abs = path.isAbsolute(String(target)) ? path.resolve(String(target)) : path.resolve(root, String(target));
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (!rel || rel === '..' || rel.startsWith('../')) return null;
  return rel;
}

/** 递归（或仅一层）列出目录下普通文件，返回仓库相对 POSIX 路径升序数组。 */
export function listFilesSorted(root, dirRel, recursive = true) {
  const absDir = path.join(root, dirRel);
  if (!existsSync(absDir)) return null;
  const out = [];
  const visit = (abs, relPrefix) => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const childAbs = path.join(abs, ent.name);
      const childRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (recursive) visit(childAbs, childRel);
      } else if (ent.isFile()) {
        out.push(childRel);
      }
    }
  };
  visit(absDir, dirRel.replace(/^\.\//, '').replace(/\/+$/, ''));
  return out.sort();
}

export function buildScreenshotEntry(root, specEntry) {
  const dir = String(specEntry.dir).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const recursive = specEntry.recursive !== false;
  const rels = listFilesSorted(root, dir, recursive);
  if (rels === null) return { key: specEntry.key, dir, recursive, note: specEntry.note ?? null, exists: false, count: 0, images: 0, bytes_total: 0, tree_sha256: EMPTY_SHA256, files: [] };
  const files = rels.map((rel) => {
    const st = statSync(path.join(root, rel));
    const h = hashFile(path.join(root, rel));
    return { path: rel, bytes: st.size, sha256: h.sha256 };
  });
  const images = files.filter((f) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.path)).length;
  const treeSha = sha256Text(files.map((f) => `${f.sha256}  ${f.path}\n`).join(''));
  return {
    key: specEntry.key,
    dir,
    recursive,
    note: specEntry.note ?? null,
    exists: true,
    count: files.length,
    images,
    bytes_total: files.reduce((n, f) => n + f.bytes, 0),
    tree_sha256: treeSha,
    files,
  };
}

/* ------------------------------------------------------------------ *
 *  证据明细派生
 * ------------------------------------------------------------------ */

export function isOkItem(item) {
  if (!item || typeof item !== 'object') return undefined;
  for (const k of ['ok', 'passed', 'success']) if (typeof item[k] === 'boolean') return item[k];
  return undefined;
}

export function countOutcomes(arr) {
  let passed = 0;
  let failed = 0;
  let unknown = 0;
  for (const it of arr) {
    const o = isOkItem(it);
    if (o === true) passed += 1;
    else if (o === false) failed += 1;
    else unknown += 1;
  }
  return { total: arr.length, passed, failed, unknown };
}

/** 校验单份 evidence 内部 summary/顶层聚合与明细数组是否一致。 */
export function deriveEvidenceSummary(json, kind) {
  const k = kind || 'unknown';
  const issues = [];
  const notes = [];
  const summary = {};
  const derivation = {};
  const fail = (code, message) => issues.push({ severity: 'fail', code: `${k}:${code}`, message });
  const warn = (code, message) => issues.push({ severity: 'warn', code: `${k}:${code}`, message });
  const derive = (key, value, how) => {
    summary[key] = value;
    derivation[key] = how;
  };
  const check = (code, label, declared, expected, opts = {}) => {
    if (declared === undefined || declared === null) {
      if (!opts.optional) warn(`${code}:missing`, `${label} 未声明，无法核对（明细值 ${fmtVal(expected)}）`);
      return false;
    }
    if (deepEqual(declared, expected)) return true;
    fail(code, `${label} 声明值 ${fmtVal(declared)} ≠ 明细重算值 ${fmtVal(expected)}`);
    return false;
  };

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    fail('not-object', 'evidence JSON 顶层不是对象，无法派生摘要');
    return { kind: k, supported: 'none', summary, derivation, issues, notes };
  }

  const warningsArr = Array.isArray(json.warnings) ? json.warnings : null;
  const failuresArr = Array.isArray(json.failures) ? json.failures : null;
  const s = json.summary && typeof json.summary === 'object' && !Array.isArray(json.summary) ? json.summary : null;
  let expectedExit = null;
  let supported = 'explicit';

  const setWarnings = (scalars = []) => {
    if (warningsArr) {
      derive('warnings', warningsArr.length, 'warnings.length');
      for (const [label, val] of scalars) if (val !== undefined && val !== null) check('warnings', label, val, warningsArr.length);
    } else {
      const numeric = scalars.filter(([, v]) => typeof v === 'number');
      if (numeric.length) {
        derive('warnings', numeric[0][1], `declared ${numeric[0][0]}（无 warnings 数组）`);
        if (numeric[0][1] > 0) warn('warnings-not-derivable', `${numeric[0][0]}=${numeric[0][1]}，但 evidence 无 warnings 数组，无法独立重算`);
      } else {
        derive('warnings', 0, 'warnings 数组与标量均缺失，按 0 记录');
      }
    }
  };
  const setFailures = () => {
    if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
  };
  const finalizeExit = () => {
    const evExit = json.exit_code ?? (json.result && typeof json.result.exit_code === 'number' ? json.result.exit_code : undefined);
    if (evExit === undefined || evExit === null) {
      warn('exit-code-missing', 'evidence 无 exit_code，无法核对退出码');
      return;
    }
    if (expectedExit === null) return;
    if (evExit !== expectedExit) fail('exit-code', `exit_code 声明值 ${fmtVal(evExit)} ≠ 由明细推导值 ${expectedExit}（0=failures 为 0，1=有失败）`);
  };

  // 共用：http 聚合与明细数组核对（audit / behavior 的 http 结构一致）
  const checkHttp = () => {
    const http = json.http;
    if (!http || typeof http !== 'object' || !http.totals) {
      if (s && s.http) warn('http-missing', 'evidence 声明了 summary.http，但没有 http.totals 明细可核对');
      return;
    }
    if (s && s.http) check('summary-http', 'summary.http vs http.totals', s.http, http.totals);
    const t = http.totals;
    const rf = http.requestfailed;
    if (rf && typeof rf === 'object') {
      const fLen = Array.isArray(rf.failed) ? rf.failed.length : undefined;
      const cLen = Array.isArray(rf.canceled) ? rf.canceled.length : undefined;
      if (typeof rf.total === 'number' && fLen !== undefined && cLen !== undefined) {
        check('requestfailed-total', 'http.requestfailed.total', rf.total, fLen + cLen);
      }
      if (t.requestfailed_total !== undefined && typeof rf.total === 'number') check('totals-requestfailed-total', 'http.totals.requestfailed_total', t.requestfailed_total, rf.total);
      if (t.requestfailed_failed !== undefined && fLen !== undefined) check('totals-requestfailed-failed', 'http.totals.requestfailed_failed', t.requestfailed_failed, fLen);
      if (t.canceled !== undefined && cLen !== undefined) check('totals-canceled', 'http.totals.canceled', t.canceled, cLen);
      if (s && s.requestfailed_failed !== undefined && fLen !== undefined) check('summary-requestfailed-failed', 'summary.requestfailed_failed', s.requestfailed_failed, fLen);
      if (s && s.requestfailed_canceled !== undefined && cLen !== undefined) check('summary-requestfailed-canceled', 'summary.requestfailed_canceled', s.requestfailed_canceled, cLen);
    }
    const pairs = [
      ['responses_4xx', 'http_4xx'],
      ['responses_5xx', 'http_5xx'],
      ['console_errors_total', 'console_errors'],
      ['page_errors', 'page_errors'],
      ['failed_responses', 'failed_responses'],
      ['allowlisted', 'allowlist_hits'],
      ['requestfailed_total', 'requestfailed'],
    ];
    for (const [tk, ak] of pairs) {
      if (ak === 'requestfailed') continue; // 上面已核对
      if (Array.isArray(http[ak]) && typeof t[tk] === 'number') check(`totals-${tk}`, `http.totals.${tk}`, t[tk], http[ak].length);
    }
    if (s && s.allowlist_hits !== undefined && Array.isArray(http.allowlist_hits)) check('summary-allowlist-hits', 'summary.allowlist_hits', s.allowlist_hits, http.allowlist_hits.length);
  };

  switch (k) {
    case 'audit': {
      const sm = s || {};
      const failures = failuresArr ? failuresArr.length : null;
      const records = Array.isArray(json.assertion_records) ? json.assertion_records : null;
      let total, passed, failed;
      if (records) {
        // Round6 EVIDENCE-QUALITY-06: independently recompute counters from per-assertion records (do NOT trust declared totals).
        if (json.assertion_records_schema !== 'data2x.assertion-records/v1') fail('assertion-records-schema', `assertion_records_schema=${fmtVal(json.assertion_records_schema)} ≠ data2x.assertion-records/v1`);
        let rp = 0, rf = 0, rUnknown = 0;
        const idMap = new Map();
        const byScenario = {}, byViewport = {};
        const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
        for (let i = 0; i < records.length; i++) {
          const r = records[i];
          const tag = r && nonEmpty(r.id) ? r.id : `#${i}`;
          if (!r || typeof r !== 'object' || Array.isArray(r)) { fail('assertion-record-object', `assertion_records[${i}] 不是对象`); continue; }
          for (const k of ['id', 'scenario', 'viewport', 'route', 'page', 'check', 'title']) {
            if (!nonEmpty(r[k])) fail(`assertion-record-${k}`, `${tag}: 缺少非空字符串字段 ${k}`);
          }
          if (typeof r.ok !== 'boolean') { rUnknown += 1; fail('assertion-record-ok', `${tag}: ok 不是 boolean (${JSON.stringify(r.ok)})`); }
          else if (r.ok === true) rp += 1; else rf += 1;
          if (!Object.prototype.hasOwnProperty.call(r, 'observed') || r.observed === undefined) fail('assertion-record-observed', `${tag}: 缺少 observed`);
          if (!Object.prototype.hasOwnProperty.call(r, 'expected') || r.expected === undefined) fail('assertion-record-expected', `${tag}: 缺少 expected`);
          if (r.ok === false && !nonEmpty(r.message)) fail('assertion-record-message', `${tag}: fail record 缺少 message`);
          if (nonEmpty(r.id)) idMap.set(r.id, (idMap.get(r.id) || 0) + 1);
          // Stable id = scenario|viewport|route|check (+ ~N occurrence suffix only for duplicates in same scope)
          if (nonEmpty(r.id) && nonEmpty(r.scenario) && nonEmpty(r.viewport) && nonEmpty(r.route) && nonEmpty(r.check)) {
            const part = (v) => String(v == null ? '' : v).replace(/\|/g, '/').trim();
            const base = [r.scenario, r.viewport, r.route, r.check].map(part).join('|');
            const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (!(r.id === base || new RegExp('^' + esc + '~\\d+$').test(r.id))) fail('assertion-record-id', `${tag}: id 不能由 scenario|viewport|route|check 稳定派生（期望 ${base} 或 ~N）`);
          }
          for (const [bucket, key] of [[byScenario, r.scenario], [byViewport, r.viewport]]) {
            if (!nonEmpty(key)) continue;
            if (!bucket[key]) bucket[key] = { total: 0, passed: 0, failed: 0 };
            bucket[key].total += 1;
            if (r.ok === true) bucket[key].passed += 1;
            else if (r.ok === false) bucket[key].failed += 1;
          }
        }
        const duplicateIds = [...idMap.entries()].filter(([, c]) => c > 1).map(([id]) => id).sort();
        if (duplicateIds.length) fail('assertion-record-duplicates', `assertion id 重复: ${duplicateIds.slice(0, 8).join(', ')}${duplicateIds.length > 8 ? ' …' : ''}`);
        if (rUnknown) fail('assertion-records-unknown-ok', `${rUnknown} 条 record 的 ok 非 boolean，计数不完整`);
        total = records.length; passed = rp; failed = rf;
        derive('total', total, 'assertion_records.length');
        derive('passed', passed, 'assertion_records[].ok===true');
        derive('failed', failed, 'assertion_records[].ok===false');
        derive('unique_ids', idMap.size, 'new Set(assertion_records[].id).size');
        derive('duplicate_ids', duplicateIds, 'duplicate assertion_records[].id');
        check('top-total-vs-records', 'top-level total vs assertion_records 重算', json.total, total);
        check('top-passed-vs-records', 'top-level passed vs assertion_records 重算', json.passed, passed);
        check('top-failed-vs-records', 'top-level failed vs assertion_records 重算', json.failed, failed);
        check('summary-total-vs-records', 'summary.total vs assertion_records 重算', sm.total, total);
        check('summary-passed-vs-records', 'summary.passed vs assertion_records 重算', sm.passed, passed);
        check('summary-failed-vs-records', 'summary.failed vs assertion_records 重算', sm.failed, failed);
        check('summary-ok-vs-records', 'summary.ok vs assertion_records 重算', sm.ok, failed === 0);
        const as = json.assertion_summary && typeof json.assertion_summary === 'object' ? json.assertion_summary : null;
        if (!as) fail('assertion-summary-missing', '缺少 assertion_summary（records 重算摘要）');
        else {
          check('assertion-summary-total', 'assertion_summary.total', as.total, total);
          check('assertion-summary-passed', 'assertion_summary.passed', as.passed, passed);
          check('assertion-summary-failed', 'assertion_summary.failed', as.failed, failed);
          check('assertion-summary-ok', 'assertion_summary.ok', as.ok, failed === 0);
          check('assertion-summary-unique-ids', 'assertion_summary.unique_ids', as.unique_ids, idMap.size);
          check('assertion-summary-duplicate-ids', 'assertion_summary.duplicate_ids', as.duplicate_ids, duplicateIds);
          check('assertion-summary-by-scenario', 'assertion_summary.by_scenario', as.by_scenario, byScenario);
          check('assertion-summary-by-viewport', 'assertion_summary.by_viewport', as.by_viewport, byViewport);
        }
        if (failuresArr) {
          check('failed-vs-records', 'failed vs assertion_records failed', json.failed, failed);
          const recFailMsgs = records.filter((r) => r && r.ok === false).map((r) => r.message);
          if (failuresArr.length !== recFailMsgs.length) fail('failures-vs-records', `failures.length=${failuresArr.length} ≠ failed records=${recFailMsgs.length}`);
          else if (JSON.stringify(failuresArr) !== JSON.stringify(recFailMsgs)) fail('failures-vs-records', 'failures 数组与 failed records 的 message 顺序/内容不一致');
          else check('failures-vs-records', 'failures ↔ failed records.message', failuresArr, recFailMsgs);
        }
        notes.push(`assertion_records independently recomputed: total=${total}, passed=${passed}, failed=${failed}, unique_ids=${idMap.size}`);
      } else {
        total = json.total ?? sm.total;
        passed = json.passed ?? sm.passed;
        failed = json.failed ?? sm.failed;
        check('top-vs-summary-total', 'top-level total vs summary.total', json.total, sm.total);
        check('top-vs-summary-passed', 'top-level passed vs summary.passed', json.passed, sm.passed);
        check('top-vs-summary-failed', 'top-level failed vs summary.failed', json.failed, sm.failed);
        derive('total', total, 'declared（运行时断言计数器，无逐条断言明细；已核对代数关系）');
        derive('passed', passed, 'declared；核对 === total - failed');
        derive('failed', failed, 'declared；核对 === failures.length');
        warn('total-not-derivable', `total=${fmtVal(total)}/passed=${fmtVal(passed)} 为运行时断言计数器，JSON 未保存逐条断言，无法独立重算；已核对 total=passed+failed、failed=failures.length`);
        if (typeof total === 'number' && typeof passed === 'number' && typeof failed === 'number') {
          if (passed + failed !== total) fail('total-algebra', `passed(${passed}) + failed(${failed}) ≠ total(${total})`);
        }
      }
      if (failures !== null) {
        derive('failures', failures, 'failures.length');
        check('failed-vs-failures', 'failed vs failures.length', failed, failures);
      } else {
        warn('failures-missing', '无顶层 failures 数组，failed 无法用 failures.length 核对');
      }
      setWarnings([['summary.warnings', sm.warnings]]);
      check('summary-viewports', 'summary.viewports', sm.viewports, Array.isArray(json.viewports) ? json.viewports.length : undefined);
      check('summary-screenshots', 'summary.screenshots', sm.screenshots, Array.isArray(json.screenshots) ? json.screenshots.length : undefined);
      const routeChecks = Array.isArray(json.viewports) ? json.viewports.reduce((n, v) => n + (Array.isArray(v.routes) ? v.routes.length : 0), 0) : undefined;
      check('summary-route-checks', 'summary.route_checks', sm.route_checks, routeChecks);
      const authSteps = json.auth && Array.isArray(json.auth.steps) ? json.auth.steps.length : 0;
      check('summary-auth-steps', 'summary.auth_steps', sm.auth_steps, authSteps);
      checkHttp();
      check('summary-ok', 'summary.ok', sm.ok, failures === 0);
      check('summary-source-stable', 'summary.source_stable', sm.source_stable, json.source_stable, { optional: true });
      check('summary-served-stable', 'summary.served_stable', sm.served_stable, json.served_stable, { optional: true });
      derive('ok', failures === 0, 'failures.length===0');
      derive('route_checks', routeChecks, 'sum(viewports[].routes.length)');
      derive('auth_steps', authSteps, 'auth.steps.length');
      derive('viewports', Array.isArray(json.viewports) ? json.viewports.length : undefined, 'viewports.length');
      derive('screenshots', Array.isArray(json.screenshots) ? json.screenshots.length : undefined, 'screenshots.length');
      expectedExit = failures === null ? null : failures > 0 ? 1 : 0;
      break;
    }

    case 'audit_selftest': {
      const sm = s || {};
      const scenarios = Array.isArray(json.scenarios) ? json.scenarios : [];
      const checks = scenarios.flatMap((sc) => (Array.isArray(sc.checks) ? sc.checks : []));
      const c = countOutcomes(checks);
      const scOut = countOutcomes(scenarios);
      if (c.unknown) warn('unknown-ok', `scenarios[].checks 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total', c.total, 'scenarios[].checks.length');
      derive('passed', c.passed, 'scenarios[].checks[].ok===true');
      derive('failed', c.failed, 'scenarios[].checks[].ok===false');
      check('total', 'top-level total', json.total, c.total);
      check('passed', 'top-level passed', json.passed, c.passed);
      check('failed', 'top-level failed', json.failed, c.failed);
      check('summary-total', 'summary.total', sm.total, c.total);
      check('summary-passed', 'summary.passed', sm.passed, c.passed);
      check('summary-failed', 'summary.failed', sm.failed, c.failed);
      derive('scenario_total', scenarios.length, 'scenarios.length');
      derive('scenario_passed', scOut.passed, 'scenarios[].ok===true');
      derive('scenario_failed', scOut.failed, 'scenarios[].ok===false');
      check('scenario-total', 'top-level scenario_total', json.scenario_total, scenarios.length);
      check('scenario-passed', 'top-level scenario_passed', json.scenario_passed, scOut.passed);
      check('scenario-failed', 'top-level scenario_failed', json.scenario_failed, scOut.failed);
      check('summary-scenario-total', 'summary.scenario_total', sm.scenario_total, scenarios.length);
      check('summary-scenario-passed', 'summary.scenario_passed', sm.scenario_passed, scOut.passed);
      check('summary-scenario-failed', 'summary.scenario_failed', sm.scenario_failed, scOut.failed);
      for (const sc of scenarios) {
        if (!Array.isArray(sc.checks)) continue;
        const allOk = sc.checks.every((x) => x.ok === true);
        const anyBad = sc.checks.some((x) => x.ok === false);
        if (sc.ok === true && anyBad) fail('scenario-ok', `scenario ${sc.id || sc.name || '?'} 的 ok=true 但存在失败 check`);
        if (sc.ok === false && !anyBad && allOk) warn('scenario-ok', `scenario ${sc.id || sc.name || '?'} 的 ok=false 但所有 check 均 ok（可能是 http/fixture 失败，需看明细）`);
      }
      setFailures();
      setWarnings([]);
      check('summary-ok', 'summary.ok', sm.ok, failuresArr ? failuresArr.length === 0 && c.failed === 0 && scOut.failed === 0 : undefined, { optional: true });
      derive('ok', c.failed === 0 && scOut.failed === 0 && (!failuresArr || failuresArr.length === 0), 'checks/scenarios/failures 全通过');
      expectedExit = c.failed > 0 || scOut.failed > 0 || (failuresArr && failuresArr.length > 0) ? 1 : 0;
      break;
    }

    case 'behavior': {
      const sm = s || {};
      const results = Array.isArray(json.results) ? json.results : [];
      const c = countOutcomes(results);
      if (c.unknown) warn('unknown-ok', `results 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total', c.total, 'results.length');
      derive('passed', c.passed, 'results[].ok===true');
      derive('failed', c.failed, 'results[].ok===false');
      check('top-total', 'top-level total', json.total, c.total);
      check('top-passed', 'top-level passed', json.passed, c.passed);
      check('top-failed', 'top-level failed', json.failed, c.failed);
      check('summary-total', 'summary.total', sm.total, c.total);
      check('summary-passed', 'summary.passed', sm.passed, c.passed);
      check('summary-failed', 'summary.failed', sm.failed, c.failed);
      if (typeof sm.legacy_total === 'number' && typeof sm.audit_checks_total === 'number') {
        if (sm.legacy_total + sm.audit_checks_total !== c.total) fail('legacy-total-sum', `legacy_total(${sm.legacy_total}) + audit_checks_total(${sm.audit_checks_total}) ≠ total(${c.total})`);
        if (typeof sm.legacy_passed === 'number' && typeof sm.audit_checks_passed === 'number' && sm.legacy_passed + sm.audit_checks_passed !== c.passed) {
          fail('legacy-passed-sum', `legacy_passed(${sm.legacy_passed}) + audit_checks_passed(${sm.audit_checks_passed}) ≠ passed(${c.passed})`);
        }
        notes.push('behavior 的 legacy_total / audit_checks_total 是分类计数，未在 JSON 中保存可独立重算的分类标签；已核对两类之和 === results 总数/通过数');
        derive('legacy_total', sm.legacy_total, 'declared（已核对 legacy+audit===total）');
        derive('legacy_passed', sm.legacy_passed, 'declared（已核对 legacy+audit===passed）');
        derive('audit_checks_total', sm.audit_checks_total, 'declared');
        derive('audit_checks_passed', sm.audit_checks_passed, 'declared');
      }
      if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
      check('failed-vs-failures', 'failed vs failures.length', json.failed, failuresArr ? failuresArr.length : undefined, { optional: !failuresArr });
      setWarnings([['summary.warnings', sm.warnings]]);
      checkHttp();
      check('summary-ok', 'summary.ok', sm.ok, failuresArr ? failuresArr.length === 0 : undefined, { optional: true });
      check('summary-source-stable', 'summary.source_stable', sm.source_stable, json.source_stable, { optional: true });
      check('summary-served-stable', 'summary.served_stable', sm.served_stable, json.served_stable, { optional: true });
      derive('ok', (failuresArr ? failuresArr.length : 0) === 0 && c.failed === 0, 'failures/results 全通过');
      expectedExit = (failuresArr ? failuresArr.length : 0) > 0 || c.failed > 0 ? 1 : 0;
      break;
    }

    case 'performance': {
      const sm = s || {};
      const scenarios = Array.isArray(json.scenarios) ? json.scenarios : [];
      const c = countOutcomes(scenarios);
      if (c.unknown) warn('unknown-ok', `scenarios 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total_scenarios', c.total, 'scenarios.length');
      derive('passed', c.passed, 'scenarios[].ok===true');
      derive('failed', c.failed, 'scenarios[].ok===false');
      derive('total', c.total, 'scenarios.length（同 total_scenarios）');
      check('summary-total-scenarios', 'summary.total_scenarios', sm.total_scenarios, c.total);
      check('summary-passed', 'summary.passed', sm.passed, c.passed);
      check('summary-failed', 'summary.failed', sm.failed, c.failed);
      if (c.passed + c.failed !== c.total && c.unknown === 0) fail('total-algebra', `passed(${c.passed}) + failed(${c.failed}) ≠ total(${c.total})`);
      // warnings / failures：先汇总场景级再派生；summary 必须与最终顶层数组一致
      if (warningsArr) {
        derive('warnings', warningsArr.length, 'warnings.length（顶层 + scenarios[].warnings 汇总后的 warning 对象数）');
        derive('warnings_count', warningsArr.length, 'warnings.length');
        const scenarioWarn = scenarios.reduce((n, sc) => n + (Array.isArray(sc.warnings) ? sc.warnings.length : 0), 0);
        if (warningsArr.length < scenarioWarn) warn('warnings-flatten-incomplete', `顶层 warnings(${warningsArr.length}) < scenarios[].warnings 合计(${scenarioWarn})，可能未合并场景级 warning`);
        check('summary-warnings-count', 'summary.warnings_count vs warnings.length', sm.warnings_count, warningsArr.length);
      } else {
        warn('warnings-missing', 'performance evidence 无顶层 warnings 数组，warnings_count 无法从明细核对');
        if (typeof sm.warnings_count === 'number') derive('warnings_count', sm.warnings_count, 'declared（无 warnings 数组）');
      }
      if (failuresArr) {
        derive('failures', failuresArr.length, 'failures.length');
        derive('failures_count', failuresArr.length, 'failures.length');
        const scenarioFail = scenarios.reduce((n, sc) => n + (Array.isArray(sc.failures) ? sc.failures.length : 0), 0);
        if (failuresArr.length < scenarioFail) warn('failures-flatten-incomplete', `顶层 failures(${failuresArr.length}) < scenarios[].failures 合计(${scenarioFail})，可能未合并场景级 failure`);
        check('summary-failures-count', 'summary.failures_count vs failures.length', sm.failures_count, failuresArr.length);
      } else {
        warn('failures-missing', 'performance evidence 无顶层 failures 数组，failures_count 无法核对');
        if (typeof sm.failures_count === 'number') derive('failures_count', sm.failures_count, 'declared（无 failures 数组）');
      }
      // diag 汇总
      const diag = {
        summary_posts: scenarios.reduce((n, sc) => n + (Array.isArray(sc.diag_requests) ? sc.diag_requests.filter((d) => d && d.kind === 'perf-summary').length : 0), 0),
        legacy_posts: scenarios.reduce((n, sc) => n + (Array.isArray(sc.diag_requests) ? sc.diag_requests.filter((d) => d && d.kind && d.kind !== 'perf-summary').length : 0), 0),
        non_200: scenarios.reduce((n, sc) => n + (Array.isArray(sc.diag_requests) ? sc.diag_requests.filter((d) => d && d.status !== 200).length : 0), 0),
      };
      if (sm.diag !== undefined) check('summary-diag', 'summary.diag', sm.diag, diag);
      derive('diag', diag, 'scenarios[].diag_requests');
      // modes / viewports / goto
      if (Array.isArray(json.modes)) {
        const modes = json.modes.map((m) => ({ mode: m.mode, rendering: m.rendering, gpu_verified: m.gpu_verified, webgl_renderer: m.webgl_renderer }));
        if (sm.modes !== undefined) check('summary-modes', 'summary.modes', sm.modes, modes);
        derive('modes', modes, 'modes[] 投影');
      }
      if (Array.isArray(json.requested_viewports)) {
        if (sm.viewports !== undefined) check('summary-viewports', 'summary.viewports', sm.viewports, json.requested_viewports);
        derive('viewports', json.requested_viewports, 'requested_viewports');
      } else if (sm.viewports !== undefined) {
        notes.push('requested_viewports 缺失，summary.viewports 无法独立重算');
      }
      if (Array.isArray(json.goto_retry_events)) {
        const gotoRetries = json.goto_retry_events.filter((e) => e && e.event === 'error').length;
        const recovered = json.goto_retry_events.some((e) => e && e.event === 'recovered');
        if (sm.goto_retries !== undefined) check('summary-goto-retries', 'summary.goto_retries', sm.goto_retries, gotoRetries);
        if (sm.goto_recovered_after_retry !== undefined) check('summary-goto-recovered', 'summary.goto_recovered_after_retry', sm.goto_recovered_after_retry, recovered);
        derive('goto_retries', gotoRetries, 'goto_retry_events.filter(error).length');
      }
      // metrics：完整镜像 aggregateMetrics 重算
      if (sm.metrics !== undefined) {
        try {
          const recomputed = recomputePerfMetrics(scenarios);
          if (deepEqual(sm.metrics, recomputed)) {
            notes.push('summary.metrics 已由 scenarios 明细完整重算并一致（含 inp/long_tasks/loaf/resources/memory/operations）');
            derive('metrics_verified', true, 'scenarios[].snapshot 完整重算');
          } else {
            const diffKeys = [];
            for (const key of new Set([...Object.keys(sm.metrics || {}), ...Object.keys(recomputed || {})])) {
              if (!deepEqual(sm.metrics?.[key], recomputed?.[key])) diffKeys.push(key);
            }
            fail('summary-metrics', `summary.metrics 与 scenarios 明细重算不一致；差异字段: ${diffKeys.join(', ')}`);
          }
        } catch (e) {
          warn('summary-metrics-recompute-failed', `summary.metrics 无法重算: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
        }
      }
      expectedExit = failuresArr ? (failuresArr.length > 0 || c.failed > 0 ? 1 : 0) : null;
      break;
    }

    case 'visual_metrics': {
      const sm = s || {};
      const allRoutes = Array.isArray(json.viewports) ? json.viewports.flatMap((v) => (Array.isArray(v.routes) ? v.routes.map((r) => ({ ...r, viewport: v.viewport })) : [])) : [];
      derive('route_checks', allRoutes.length, 'sum(viewports[].routes.length)');
      derive('total', allRoutes.length, 'route checks 总数（同 legacy manifest total=routeChecks）');
      derive('failed', failuresArr ? failuresArr.length : 0, 'failures.length');
      derive('passed', allRoutes.length - (failuresArr ? failuresArr.length : 0), 'route_checks - failures.length');
      if (typeof json.route_checks === 'number') check('top-route-checks', 'route_checks vs sum(viewports[].routes)', json.route_checks, allRoutes.length);
      if (typeof json.route_checks_expected === 'number') {
        check('route-checks-expected', 'route_checks_expected', json.route_checks_expected, allRoutes.length);
        derive('route_checks_expected', json.route_checks_expected, 'declared; checked === route_checks');
      }
      derive('failures', failuresArr ? failuresArr.length : 0, 'failures.length');
      setWarnings([]);
      try {
        const recomputed = recomputeVisualSummary(allRoutes);
        let ok = true;
        for (const key of Object.keys(recomputed)) {
          if (!deepEqual(sm[key], recomputed[key])) {
            ok = false;
            fail(`summary-${key}`, `summary.${key} 声明值 ${fmtVal(sm[key])} ≠ 明细重算值 ${fmtVal(recomputed[key])}`);
          }
        }
        if (ok) derive('summary_verified', true, 'viewports[].routes 完整重算');
      } catch (e) {
        warn('summary-recompute-failed', `visual summary 无法重算: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
      }
      expectedExit = failuresArr ? (failuresArr.length > 0 ? 1 : 0) : null;
      break;
    }

    case 'visual_metrics_selftest': {
      const checks = Array.isArray(json.checks) ? json.checks : [];
      const scenarios = Array.isArray(json.scenarios) ? json.scenarios : [];
      const c = countOutcomes(checks);
      const scOut = countOutcomes(scenarios);
      if (c.unknown) warn('unknown-ok', `checks 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total', c.total, 'checks.length');
      derive('passed', c.passed, 'checks[].ok===true');
      derive('failed', c.failed, 'checks[].ok===false');
      derive('scenario_total', scenarios.length, 'scenarios.length');
      derive('scenario_passed', scOut.passed, 'scenarios[].ok===true');
      derive('scenario_failed', scOut.failed, 'scenarios[].ok===false');
      check('top-total', 'top-level total', json.total, c.total);
      check('top-passed', 'top-level passed', json.passed, c.passed);
      check('top-failed', 'top-level failed', json.failed, c.failed);
      check('top-scenario-total', 'top-level scenario_total', json.scenario_total, scenarios.length);
      check('top-scenario-passed', 'top-level scenario_passed', json.scenario_passed, scOut.passed);
      check('top-scenario-failed', 'top-level scenario_failed', json.scenario_failed, scOut.failed);
      setFailures();
      setWarnings([]);
      expectedExit = c.failed > 0 || scOut.failed > 0 ? 1 : 0;
      break;
    }

    case 'review':
    case 'review_checks': {
      const checks = Array.isArray(json.checks) ? json.checks : [];
      const c = countOutcomes(checks);
      if (c.unknown) warn('unknown-ok', `checks 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total', c.total, 'checks.length');
      derive('passed', c.passed, 'checks[].ok===true');
      derive('failed', c.failed, 'checks[].ok===false');
      check('top-total', 'top-level total', json.total, c.total);
      check('top-passed', 'top-level passed', json.passed, c.passed);
      check('top-failed', 'top-level failed', json.failed, c.failed);
      setFailures();
      setWarnings([]);
      check('failed-vs-failures', 'failed vs failures.length', json.failed, failuresArr ? failuresArr.length : undefined, { optional: !failuresArr });
      expectedExit = c.failed > 0 || (failuresArr && failuresArr.length > 0) ? 1 : 0;
      break;
    }

    case 'capture': {
      const sm = s || {};
      const results = Array.isArray(json.results) ? json.results : [];
      const c = countOutcomes(results);
      if (c.unknown) warn('unknown-ok', `results 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total_results', c.total, 'results.length');
      derive('total', c.total, 'results.length（同 total_results）');
      derive('passed', c.passed, 'results[].ok===true');
      derive('failed', c.failed, 'results[].ok===false');
      check('summary-total-results', 'summary.total_results', sm.total_results, c.total);
      check('summary-passed', 'summary.passed', sm.passed, c.passed);
      check('summary-failed', 'summary.failed', sm.failed, c.failed);
      if (Array.isArray(json.screenshots)) {
        check('summary-screenshots', 'summary.screenshots', sm.screenshots, json.screenshots.length);
        derive('screenshots', json.screenshots.length, 'screenshots.length');
      }
      if (Array.isArray(json.overlays_requested)) {
        check('summary-requested-overlays', 'summary.requested_overlays', sm.requested_overlays, json.overlays_requested.length);
        derive('requested_overlays', json.overlays_requested.length, 'overlays_requested.length');
      } else if (sm.requested_overlays !== undefined) notes.push('overlays_requested 缺失，summary.requested_overlays 无法重算');
      if (results.length) {
        const vps = [...new Set(results.map((r) => r.viewport).filter((v) => v != null))];
        if (vps.length) {
          if (typeof sm.viewports === 'number') check('summary-viewports', 'summary.viewports', sm.viewports, vps.length);
          derive('viewports', vps.length, 'unique(results[].viewport)');
        }
      }
      for (const [field, arrKey] of [
        ['cleanup_errors', 'cleanup_errors'],
        ['page_errors', 'page_errors'],
        ['console_errors', 'console_errors'],
      ]) {
        if (Array.isArray(json[arrKey]) && typeof sm[field] === 'number') check(`summary-${field}`, `summary.${field}`, sm[field], json[arrKey].length);
      }
      setFailures();
      setWarnings([]);
      check('summary-ok', 'summary.ok', sm.ok, failuresArr ? failuresArr.length === 0 && c.failed === 0 : undefined, { optional: true });
      derive('ok', (failuresArr ? failuresArr.length : 0) === 0 && c.failed === 0, 'failures/results 全通过');
      expectedExit = failuresArr ? (failuresArr.length > 0 || c.failed > 0 ? 1 : 0) : null;
      break;
    }

    case 'jobs_cursor':
    case 'jobs_virtual':
    case 'pagination': {
      const sm = s || {};
      const results = Array.isArray(json.results) ? json.results : [];
      const c = countOutcomes(results);
      if (c.unknown) warn('unknown-ok', `results 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total', c.total, 'results.length');
      derive('passed', c.passed, 'results[].ok===true');
      derive('failed', c.failed, 'results[].ok===false');
      check('top-total', 'top-level total', json.total, c.total);
      check('top-passed', 'top-level passed', json.passed, c.passed);
      check('top-failed', 'top-level failed', json.failed, c.failed);
      check('summary-total', 'summary.total', sm.total, c.total);
      check('summary-passed', 'summary.passed', sm.passed, c.passed);
      check('summary-failed', 'summary.failed', sm.failed, c.failed);
      if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
      check('failed-vs-failures', 'failed vs failures.length', json.failed, failuresArr ? failuresArr.length : undefined, { optional: !failuresArr });
      setWarnings([['summary.warnings', sm.warnings]]);
      check('summary-ok', 'summary.ok', sm.ok, (failuresArr ? failuresArr.length : 0) === 0 && c.failed === 0, { optional: true });
      if (typeof sm.ok === 'boolean') derive('ok', (failuresArr ? failuresArr.length : 0) === 0 && c.failed === 0, 'failures/results 全通过');
      check('summary-source-stable', 'summary.source_stable', sm.source_stable, json.source_stable, { optional: true });
      check('summary-served-stable', 'summary.served_stable', sm.served_stable, json.served_stable, { optional: true });
      expectedExit = (failuresArr ? failuresArr.length : 0) > 0 || c.failed > 0 ? 1 : 0;
      break;
    }

    case 'job_safety':
    case 'draft_recovery':
    case 'draft_concurrency': {
      // 这些脚本的结构一致：results[] 每项 {id,name,ok,detail,ms}；无 summary 对象；exit_code = failed>0?1:0。
      const results = Array.isArray(json.results) ? json.results : [];
      const c = countOutcomes(results);
      if (c.unknown) warn('unknown-ok', `results 有 ${c.unknown}/${c.total} 项无布尔 ok`);
      derive('total', c.total, 'results.length');
      derive('passed', c.passed, 'results[].ok===true');
      derive('failed', c.failed, 'results[].ok===false');
      check('top-total', 'top-level total', json.total, c.total);
      check('top-passed', 'top-level passed', json.passed, c.passed);
      check('top-failed', 'top-level failed', json.failed, c.failed);
      if (s) {
        for (const [label, v] of [['summary.total', s.total], ['summary.passed', s.passed], ['summary.failed', s.failed]]) if (v !== undefined) check(`summary-${label.split('.')[1]}`, label, v, label.endsWith('total') ? c.total : label.endsWith('passed') ? c.passed : c.failed);
      }
      setFailures();
      setWarnings([['summary.warnings', s?.warnings], ['summary.warnings_count', s?.warnings_count]]);
      expectedExit = c.failed > 0 || (failuresArr && failuresArr.length > 0) ? 1 : 0;
      break;
    }

    case 'perf_trace':
    case 'perf_baseline':
    case 'perf_after': {
      // scripts/frontend_perf_trace_round3.mjs：summary={scenario_count,measured_samples_total,measured_ok_total,source_stable,served_assets_stable}；
      // 无顶层 total/passed/failed（canonical total/passed/failed 取 measured samples）；脚本当前不写 exit_code（缺失时只 warn）。
      const sm = s || {};
      const scenarios = Array.isArray(json.scenarios) ? json.scenarios : [];
      const samplesTotal = scenarios.reduce((n, sc) => n + (typeof sc.measured_runs_completed === 'number' ? sc.measured_runs_completed : 0), 0);
      const samplesOk = scenarios.reduce((n, sc) => n + (typeof sc.measured_runs_ok === 'number' ? sc.measured_runs_ok : 0), 0);
      derive('total_scenarios', scenarios.length, 'scenarios.length');
      derive('total', samplesTotal, 'sum(scenarios[].measured_runs_completed)（measured samples）');
      derive('passed', samplesOk, 'sum(scenarios[].measured_runs_ok)');
      derive('failed', Math.max(0, samplesTotal - samplesOk), 'measured_samples_total - measured_ok_total');
      check('summary-scenario-count', 'summary.scenario_count', sm.scenario_count, scenarios.length);
      check('summary-samples-total', 'summary.measured_samples_total', sm.measured_samples_total, samplesTotal);
      check('summary-samples-ok', 'summary.measured_ok_total', sm.measured_ok_total, samplesOk);
      check('summary-source-stable', 'summary.source_stable', sm.source_stable, json.source_stable, { optional: true });
      check('summary-served-stable', 'summary.served_assets_stable', sm.served_assets_stable, json.served_frontend?.served_assets_stable, { optional: true });
      if (failuresArr) {
        derive('failures', failuresArr.length, 'failures.length');
        if (typeof sm.failures_count === 'number') check('summary-failures-count', 'summary.failures_count', sm.failures_count, failuresArr.length);
      } else warn('failures-missing', 'perf trace evidence 无顶层 failures 数组');
      setWarnings([['summary.warnings_count', sm.warnings_count], ['summary.warnings', sm.warnings]]);
      if (json.exit_code === undefined || json.exit_code === null) {
        notes.push('该脚本当前不输出 exit_code（仅失败样本计入 failed samples / failures 数组）；consistency 记录 warning，不伪造 exit_code');
      } else {
        expectedExit = (failuresArr ? failuresArr.length : 0) > 0 || samplesOk < samplesTotal ? 1 : 0;
      }
      break;
    }

    case 'jobs_perf':
    case 'jobform_perf': {
      // scripts/frontend_jobs_perf_round4.mjs / frontend_jobform_perf_round4.mjs：
      // summary={phase,scenarios,expected_scenarios,warmup_runs,measured_runs,valid_measured_samples,anomalies,rows,trace_files}
      // 无顶层 total/passed/failed；canonical total=scenarios.length，failed=失败场景数（failures[].scenario 去重），passed=total-failed。
      const sm = s || {};
      const scenarios = Array.isArray(json.scenarios) ? json.scenarios : [];
      const failures = failuresArr || [];
      const failScenarios = new Set(failures.map((f) => f && f.scenario).filter(Boolean));
      const failedScenarios = failScenarios.size || failures.length;
      derive('total', scenarios.length, 'scenarios.length');
      derive('failed', failedScenarios, 'unique(failures[].scenario).size（无 scenario 时 failures.length）');
      derive('passed', Math.max(0, scenarios.length - failedScenarios), 'scenarios.length - failed');
      check('summary-scenarios', 'summary.scenarios', sm.scenarios, scenarios.length);
      check('summary-expected-scenarios', 'summary.expected_scenarios', sm.expected_scenarios, scenarios.length);
      derive('expected_scenarios', sm.expected_scenarios, 'declared');
      if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
      if (warningsArr) derive('warnings', warningsArr.length, 'warnings.length');
      else { derive('warnings', 0, 'warnings 数组缺失，按 0 记录'); }
      setWarnings([['summary.warnings_count', sm.warnings_count], ['summary.warnings', sm.warnings]]);
      if (typeof sm.valid_measured_samples === 'number') notes.push('summary.valid_measured_samples / anomalies / rows / trace_files 来自脚本统计，未独立重算 → builder 会列入 declared_only');
      // 场景级 measured_ok 与 failures 的交叉核对：failures 非空时不应所有场景都 measured_ok==requested
      expectedExit = failures.length > 0 || failedScenarios > 0 ? 1 : 0;
      break;
    }

    case 'runs_virtual': {
      // scripts/frontend_runs_virtual_round4.mjs：schema 字段为 json.schema；summary={scenario_count,measured_samples_total,measured_ok_total,source_stable,served_assets_stable,checks_total,checks_passed,checks_failed}
      const r5RunsVirtual = String(json.schema || '').startsWith('data2x.frontend-runs-virtual-round5');
      if (r5RunsVirtual) {
        // Round5 scripts/frontend_runs_virtual_round5.mjs：checks[] 为断言数组（checks_total/passed/failed），
        // scenarios[] 为场景诊断；无 measured_runs_* 时 canonical total/passed/failed 取 checks。
        const sm5 = s || {};
        const scenarios5 = Array.isArray(json.scenarios) ? json.scenarios : [];
        const checks5 = Array.isArray(json.checks) ? json.checks : [];
        const cTotal = checks5.length;
        const cPassed = checks5.filter((c) => c && c.pass === true).length;
        derive('total', cTotal, 'checks.length');
        derive('passed', cPassed, 'checks[].pass===true');
        derive('failed', cTotal - cPassed, 'checks.length - checks_passed');
        derive('checks_total', cTotal, 'checks.length');
        derive('checks_passed', cPassed, 'checks[].pass===true');
        derive('checks_failed', cTotal - cPassed, 'checks.length - checks_passed');
        derive('scenario_count', scenarios5.length, 'scenarios.length');
        check('summary-checks-total', 'summary.checks_total', sm5.checks_total, cTotal);
        check('summary-checks-passed', 'summary.checks_passed', sm5.checks_passed, cPassed);
        check('summary-checks-failed', 'summary.checks_failed', sm5.checks_failed, cTotal - cPassed);
        if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
        if (warningsArr) derive('warnings', warningsArr.length, 'warnings.length');
        else { derive('warnings', 0, 'warnings 数组缺失，按 0 记录'); }
        expectedExit = cTotal - cPassed > 0 ? 1 : 0;
        break;
      }
      const sm = s || {};
      const scenarios = Array.isArray(json.scenarios) ? json.scenarios : [];
      const samplesTotal = scenarios.reduce((n, sc) => n + (typeof sc.measured_runs_completed === 'number' ? sc.measured_runs_completed : 0), 0);
      const samplesOk = scenarios.reduce((n, sc) => n + (typeof sc.measured_runs_ok === 'number' ? sc.measured_runs_ok : 0), 0);
      derive('scenario_count', scenarios.length, 'scenarios.length');
      derive('total', samplesTotal, 'sum(scenarios[].measured_runs_completed)');
      derive('passed', samplesOk, 'sum(scenarios[].measured_runs_ok)');
      derive('failed', Math.max(0, samplesTotal - samplesOk), 'measured_samples_total - measured_ok_total');
      check('summary-scenario-count', 'summary.scenario_count', sm.scenario_count, scenarios.length);
      check('summary-samples-total', 'summary.measured_samples_total', sm.measured_samples_total, samplesTotal);
      check('summary-samples-ok', 'summary.measured_ok_total', sm.measured_ok_total, samplesOk);
      const checks = Array.isArray(json.checks) ? json.checks : null;
      if (checks) {
        const cTotal = checks.length;
        const cPassed = checks.filter((c) => c && c.pass === true).length;
        check('summary-checks-total', 'summary.checks_total', sm.checks_total, cTotal);
        check('summary-checks-passed', 'summary.checks_passed', sm.checks_passed, cPassed);
        check('summary-checks-failed', 'summary.checks_failed', sm.checks_failed, cTotal - cPassed);
        derive('checks_total', cTotal, 'checks.length');
        derive('checks_passed', cPassed, 'checks[].pass===true');
        derive('checks_failed', cTotal - cPassed, 'checks.length - checks_passed');
      } else if (typeof sm.checks_total === 'number') notes.push('checks 数组缺失；summary.checks_* 为声明值');
      if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
      setWarnings([['summary.warnings_count', sm.warnings_count], ['summary.warnings', sm.warnings]]);
      check('summary-source-stable', 'summary.source_stable', sm.source_stable, json.source_stable, { optional: true });
      check('summary-served-stable', 'summary.served_assets_stable', sm.served_assets_stable, json.served_frontend?.served_assets_stable, { optional: true });
      expectedExit = (failuresArr ? failuresArr.length : 0) > 0 || (checks ? checks.some((c) => c && c.pass === false) : false) ? 1 : 0;
      break;
    }

    case 'doris': {
      // scripts/doris_round4_integration.py（schema 字段为 json.schema；顶层 code_head 而非 git_head）：
      // cases[].status ∈ passed|failed|blocked|skipped；summary={total_cases,passed,failed,blocked,skipped,failed_case_ids,blocked_case_ids,exit_code}；result.status/exit_code
      const sm = s || {};
      const cases = Array.isArray(json.cases) ? json.cases : [];
      const st = (x) => String(x || '');
      const passed = cases.filter((c) => st(c.status) === 'passed').length;
      const failed = cases.filter((c) => st(c.status) === 'failed').length;
      const blocked = cases.filter((c) => st(c.status) === 'blocked').length;
      const skipped = cases.filter((c) => !['passed', 'failed', 'blocked'].includes(st(c.status))).length;
      derive('total', cases.length, 'cases.length');
      derive('passed', passed, 'cases[].status===passed');
      derive('failed', failed, 'cases[].status===failed');
      derive('blocked', blocked, 'cases[].status===blocked');
      derive('skipped', skipped, 'cases[].status not in passed/failed/blocked');
      check('summary-total-cases', 'summary.total_cases', sm.total_cases, cases.length);
      check('summary-passed', 'summary.passed', sm.passed, passed);
      check('summary-failed', 'summary.failed', sm.failed, failed);
      check('summary-blocked', 'summary.blocked', sm.blocked, blocked);
      check('summary-skipped', 'summary.skipped', sm.skipped, skipped);
      if (Array.isArray(sm.failed_case_ids)) check('summary-failed-ids', 'summary.failed_case_ids', sm.failed_case_ids, cases.filter((c) => st(c.status) === 'failed').map((c) => c.id));
      if (Array.isArray(sm.blocked_case_ids)) check('summary-blocked-ids', 'summary.blocked_case_ids', sm.blocked_case_ids, cases.filter((c) => st(c.status) === 'blocked').map((c) => c.id));
      if (json.result && typeof json.result === 'object') {
        const expectedStatus = failed > 0 || json.fatal_error ? 'failed' : blocked > 0 ? 'blocked' : 'passed';
        check('result-status', 'result.status', json.result.status, expectedStatus);
      }
      setWarnings([['summary.warnings_count', sm.warnings_count], ['summary.warnings', sm.warnings]]);
      if (Array.isArray(json.warnings) === false && Array.isArray(json.notes)) notes.push('Doris 证据的 notes 不是 warnings；未计入 warnings');
      expectedExit = failed > 0 || json.fatal_error ? 1 : 0;
      break;
    }

    case 'runs_inp': {
      // scripts/frontend_runs_inp_round5.mjs：schema=data2x.frontend-runs-inp-round5/v1
      // summary={measured_runs_requested,measured_runs_completed,measured_runs_ok,search_inp_ms,...}；top-level samples[]/failures[]。
      const sm = s || {};
      const samples = Array.isArray(json.samples) ? json.samples : [];
      const measured = samples.filter((x) => x && x.measured === true);
      const okSamples = measured.filter((x) => !x.error);
      const totalN = measured.length || (typeof sm.measured_runs_completed === 'number' ? sm.measured_runs_completed : 0);
      const passedN = measured.length ? okSamples.length : (typeof sm.measured_runs_ok === 'number' ? sm.measured_runs_ok : 0);
      derive('total', totalN, 'samples[].measured===true（否则 summary.measured_runs_completed）');
      derive('passed', passedN, 'measured samples 中无 error（否则 summary.measured_runs_ok）');
      derive('failed', Math.max(0, totalN - passedN), 'total - passed');
      if (typeof sm.measured_runs_completed === 'number') check('summary-completed', 'summary.measured_runs_completed', sm.measured_runs_completed, totalN);
      if (typeof sm.measured_runs_ok === 'number') check('summary-ok', 'summary.measured_runs_ok', sm.measured_runs_ok, passedN);
      if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
      if (warningsArr) derive('warnings', warningsArr.length, 'warnings.length');
      else { derive('warnings', 0, 'warnings 数组缺失，按 0 记录'); }
      setWarnings([]);
      expectedExit = (failuresArr ? failuresArr.length : 0) > 0 || passedN < totalN ? 1 : 0;
      break;
    }

    case 'jobs_inp': {
      // Round6 scripts/frontend_jobs_inp_round6.mjs: schema=data2x.frontend-jobs-inp-round6/v1
      // interactions[] each {id, verdict:'PASS'|'NOT_MET'|'NOT_MEASURED', summary{inp_proxy_ms{...},...}}；targets['JOBS-B-INP']。
      const sm = s || {};
      const ints = Array.isArray(json.interactions) ? json.interactions : [];
      const passedN = ints.filter((x) => x && x.verdict === 'PASS').length;
      const failedN = ints.length - passedN;
      const errorsN = Array.isArray(json.errors) ? json.errors.length : 0;
      derive('total', ints.length, 'interactions.length');
      derive('passed', passedN, 'interactions[].verdict===PASS');
      derive('failed', failedN, 'interactions.length - PASS');
      if (json.verdict && typeof json.verdict === 'object') {
        check('verdict-total', 'verdict.interactions_total', json.verdict.interactions_total, ints.length, { optional: true });
        check('verdict-passed', 'verdict.interactions_passed', json.verdict.interactions_passed, passedN, { optional: true });
        if (json.verdict.all_pass === true && failedN > 0) fail('verdict-all-pass', `verdict.all_pass=true 但 interactions 有 ${failedN} 个非 PASS`);
        if (json.verdict.all_pass === false && failedN === 0) fail('verdict-all-pass', 'verdict.all_pass=false 但全部 interactions 为 PASS');
      }
      if (typeof json.n_interactions === 'number') check('n-interactions', 'n_interactions', json.n_interactions, ints.length);
      if (typeof json.n_interactions_passed === 'number') check('n-interactions-passed', 'n_interactions_passed', json.n_interactions_passed, passedN);
      const tgt = json.targets && typeof json.targets === 'object' ? json.targets['JOBS-B-INP'] : null;
      if (tgt && typeof tgt === 'object') {
        const st = typeof tgt === 'object' ? tgt.status : tgt;
        if (st === 'PASS' && failedN > 0) fail('target-pass', `targets['JOBS-B-INP'].status=PASS 但 interactions 有 ${failedN} 个非 PASS`);
        if (st !== 'PASS' && failedN === 0 && errorsN === 0) fail('target-not-pass', `全部 interactions PASS 但 targets['JOBS-B-INP'].status=${fmtVal(st)}`);
      } else warn('targets-missing', '缺少 targets["JOBS-B-INP"]，无法核对总体 target');
      if (errorsN) derive('errors', errorsN, 'errors.length');
      if (warningsArr) derive('warnings', warningsArr.length, 'warnings.length');
      else { derive('warnings', 0, 'warnings 数组缺失，按 0 记录'); }
      setWarnings([]);
      // Note: frontend_jobs_inp_round6 exits 0 for a completed measurement even when some interaction
      // targets are NOT_MET (target verdict is reported separately; baseline is 0/5 NOT_MET with exit 0).
      // Only fatal/run errors may set exit 1. Do not treat a target miss as a producer crash.
      expectedExit = errorsN > 0 ? (json.exit_code === 0 ? 0 : 1) : 0;
      break;
    }

    case 'runs_pipeline': {
      // Round6 scripts/frontend_runs_pipeline_round6.mjs: schema=data2x.frontend-runs-pipeline-round6/v1
      // scenarios[] each {checks:[{id,pass,detail}], ...}; summary{scenarios_total,scenarios_ok,scenarios_with_failed_checks,checks_total,checks_passed,checks_failed}。
      const sm = s || {};
      const sc = Array.isArray(json.scenarios) ? json.scenarios : [];
      const allChecks = sc.flatMap((s) => (s && Array.isArray(s.checks) ? s.checks : []));
      const cPassed = allChecks.filter((c) => c && c.pass === true).length;
      const cFailed = allChecks.length - cPassed;
      const badScenarios = sc.filter((s) => s && (s.error || (Array.isArray(s.checks) && s.checks.some((c) => c && c.pass === false)))).length;
      const okScenarios = sc.filter((s) => s && !s.error).length;
      derive('total', sc.length, 'scenarios.length');
      derive('passed', sc.length - badScenarios, 'scenarios 无 error 且 checks 全 pass');
      derive('failed', badScenarios, 'scenarios error 或存在 failed check');
      derive('checks_total', allChecks.length, 'scenarios[].checks.length');
      derive('checks_passed', cPassed, 'scenarios[].checks[].pass===true');
      derive('checks_failed', cFailed, 'checks_total - checks_passed');
      if (typeof sm.scenarios_total === 'number') check('summary-scenarios-total', 'summary.scenarios_total', sm.scenarios_total, sc.length);
      if (typeof sm.scenarios_ok === 'number') check('summary-scenarios-ok', 'summary.scenarios_ok', sm.scenarios_ok, okScenarios);
      if (typeof sm.scenarios_with_failed_checks === 'number') check('summary-scenarios-failed-checks', 'summary.scenarios_with_failed_checks', sm.scenarios_with_failed_checks, badScenarios);
      if (typeof sm.checks_total === 'number') check('summary-checks-total', 'summary.checks_total', sm.checks_total, allChecks.length);
      if (typeof sm.checks_passed === 'number') check('summary-checks-passed', 'summary.checks_passed', sm.checks_passed, cPassed);
      if (typeof sm.checks_failed === 'number') check('summary-checks-failed', 'summary.checks_failed', sm.checks_failed, cFailed);
      if (failuresArr) derive('failures', failuresArr.length, 'failures.length');
      if (warningsArr) derive('warnings', warningsArr.length, 'warnings.length');
      else { derive('warnings', 0, 'warnings 数组缺失，按 0 记录'); }
      setWarnings([]);
      expectedExit = badScenarios > 0 || cFailed > 0 || (failuresArr ? failuresArr.length : 0) > 0 ? 1 : 0;
      break;
    }

    default: {
      // 未知/新 kind：尽力从 results/checks/scenarios 派生；未覆盖字段明确标 warning，不假通过。
      supported = 'generic';
      const candidates = ['results', 'checks', 'scenarios'].filter((name) => Array.isArray(json[name]) && json[name].length > 0);
      const primaryName = candidates.find((name) => json[name].some((it) => isOkItem(it) !== undefined)) || null;
      if (primaryName) {
        const arr = json[primaryName];
        const c = countOutcomes(arr);
        if (c.unknown) warn('unknown-ok', `${primaryName} 有 ${c.unknown}/${c.total} 项无布尔 ok`);
        derive('total', c.total, `${primaryName}.length`);
        derive('passed', c.passed, `${primaryName}[].ok===true`);
        derive('failed', c.failed, `${primaryName}[].ok===false`);
        for (const alias of ['total', 'total_scenarios', 'total_results']) if (typeof json[alias] === 'number' || typeof s?.[alias] === 'number') {
          check(`top-${alias}`, `top-level/summary ${alias}`, json[alias] ?? s?.[alias], c.total);
        }
        check('top-passed', 'top-level/summary passed', json.passed ?? s?.passed, c.passed);
        check('top-failed', 'top-level/summary failed', json.failed ?? s?.failed, c.failed);
        expectedExit = failuresArr ? (failuresArr.length > 0 || c.failed > 0 ? 1 : 0) : c.failed > 0 ? 1 : 0;
      } else {
        warn('unsupported-shape', `kind='${k}' 没有可识别的明细数组（results/checks/scenarios），summary 数字无法独立重算；仅记录声明值`);
        for (const alias of ['total', 'total_scenarios', 'total_results']) {
          const v = json[alias] ?? s?.[alias];
          if (typeof v === 'number') derive('total', v, `declared（${alias}）`);
        }
        for (const alias of ['passed', 'failed']) {
          const v = json[alias] ?? s?.[alias];
          if (typeof v === 'number') derive(alias, v, `declared（${alias}）`);
        }
      }
      if (failuresArr) {
        derive('failures', failuresArr.length, 'failures.length');
        for (const [label, v] of [['summary.failures_count', s?.failures_count], ['summary.failures', s?.failures]]) if (v !== undefined) check('failures-count', label, v, failuresArr.length);
        expectedExit = failuresArr.length > 0 || (summary.failed || 0) > 0 ? 1 : 0;
      }
      setWarnings([['summary.warnings_count', s?.warnings_count], ['summary.warnings', s?.warnings]]);
      if (expectedExit !== null && json.exit_code !== undefined) check('exit-code', 'exit_code', json.exit_code, expectedExit);
      if (expectedExit === null && failuresArr === null && failuresArr !== undefined) expectedExit = null;
      notes.push(`kind='${k}' 未在显式适配表中；已按通用规则核对 total/passed/failed/warnings/failures/exit_code，其余 summary/派生字段未独立验证`);
      break;
    }
  }

  finalizeExit();
  if (notes.length) for (const n of notes) derivation.notes = [...(derivation.notes || []), n];
  return { kind: k, supported, summary, derivation, issues, notes };
}

/* ------------------------------------------------------------------ *
 *  完整重算：前端性能实验室 aggregateMetrics（镜像 scripts/frontend_performance.mjs）
 * ------------------------------------------------------------------ */
function round2(n, d = 2) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n;
}

export function recomputePerfMetrics(scenarios) {
  const inpValues = [];
  const ltRuns = [];
  const loafRuns = [];
  const memRuns = [];
  const resRuns = [];
  const measureStats = new Map();

  for (const s of scenarios) {
    const snap = s.snapshot;
    if (!snap) continue;
    if (snap.inp && snap.inp.available && typeof snap.inp.value_ms === 'number') {
      inpValues.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, value_ms: snap.inp.value_ms, rating: snap.inp.rating, input_delay_ms: snap.inp.input_delay_ms, processing_ms: snap.inp.processing_ms, presentation_ms: snap.inp.presentation_ms });
    }
    if (snap.longTasks && snap.longTasks.available) {
      ltRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, count: snap.longTasks.count, max_ms: snap.longTasks.max_ms, total_ms: snap.longTasks.total_ms });
    }
    if (snap.loaf && snap.loaf.available) {
      loafRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, count: snap.loaf.count, max_ms: snap.loaf.max_ms, blocking_max_ms: snap.loaf.blocking_max_ms, blocking_total_ms: snap.loaf.blocking_total_ms });
    }
    if (snap.memory) {
      memRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, available: snap.memory.available, used_mb: snap.memory.used_mb, total_mb: snap.memory.total_mb, limit_mb: snap.memory.limit_mb });
    }
    if (snap.resources && snap.resources.available) {
      resRuns.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, count: snap.resources.count, transfer_size: snap.resources.transfer_size, encoded_body_size: snap.resources.encoded_body_size, decoded_body_size: snap.resources.decoded_body_size, duration_max_ms: snap.resources.duration_max_ms });
    }
    for (const m of snap.measures || []) {
      const key = m.name;
      if (!measureStats.has(key)) measureStats.set(key, { name: key, samples: [], ok: 0, failed: 0, routes: new Set() });
      const st = measureStats.get(key);
      st.samples.push({ mode: s.mode, viewport: s.viewport, scenario: s.id, duration_ms: m.duration_ms, ok: m.ok, endpoint: (m.meta && m.meta.endpoint) || null, method: (m.meta && m.meta.method) || null, status: (m.meta && m.meta.status) ?? null });
      if (m.ok) st.ok += 1;
      else st.failed += 1;
      if (m.route) st.routes.add(m.route);
    }
  }

  const nums = (arr) => arr.filter((x) => typeof x === 'number' && Number.isFinite(x));
  const median = (arr) => {
    const a = nums(arr).sort((x, y) => x - y);
    if (!a.length) return null;
    const mid = Math.floor(a.length / 2);
    return round2(a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2);
  };
  const stat = (arr) => {
    const a = nums(arr);
    if (!a.length) return { count: 0, min_ms: null, median_ms: null, max_ms: null, avg_ms: null };
    return { count: a.length, min_ms: round2(Math.min(...a)), median_ms: median(a), max_ms: round2(Math.max(...a)), avg_ms: round2(a.reduce((s, x) => s + x, 0) / a.length) };
  };

  const operations = {};
  for (const [name, st] of [...measureStats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const s = stat(st.samples.map((x) => x.duration_ms));
    operations[name] = {
      samples: st.samples.length,
      ok: st.ok,
      failed: st.failed,
      ...s,
      routes: [...st.routes],
      sample_durations_ms: st.samples.slice(0, 12),
    };
  }

  const inpStat = stat(inpValues.map((x) => x.value_ms));
  return {
    inp: {
      available_runs: inpValues.length,
      ...inpStat,
      over_good_target_200: inpValues.filter((x) => x.value_ms > INP_GOOD_MS).length,
      over_poor_500: inpValues.filter((x) => x.value_ms > INP_POOR_MS).length,
      ratings: inpValues.reduce((acc, x) => {
        acc[x.rating || 'unknown'] = (acc[x.rating || 'unknown'] || 0) + 1;
        return acc;
      }, {}),
      values: inpValues,
      component_medians_ms: {
        input_delay: median(inpValues.map((x) => x.input_delay_ms)),
        processing: median(inpValues.map((x) => x.processing_ms)),
        presentation: median(inpValues.map((x) => x.presentation_ms)),
      },
    },
    long_tasks: {
      runs_with_data: ltRuns.length,
      runs_with_tasks: ltRuns.filter((x) => x.count > 0).length,
      total_count: ltRuns.reduce((n, x) => n + (x.count || 0), 0),
      max_of_max_ms: ltRuns.length ? round2(Math.max(...ltRuns.map((x) => x.max_ms || 0))) : null,
      by_run: ltRuns,
    },
    loaf: {
      runs_with_data: loafRuns.length,
      runs_with_loaf: loafRuns.filter((x) => x.count > 0).length,
      total_count: loafRuns.reduce((n, x) => n + (x.count || 0), 0),
      max_of_max_ms: loafRuns.length ? round2(Math.max(...loafRuns.map((x) => x.max_ms || 0))) : null,
      max_blocking_ms: loafRuns.length ? round2(Math.max(...loafRuns.map((x) => x.blocking_max_ms || 0))) : null,
      by_run: loafRuns,
    },
    resources: {
      runs: resRuns.length,
      count_min: resRuns.length ? Math.min(...resRuns.map((x) => x.count)) : null,
      count_max: resRuns.length ? Math.max(...resRuns.map((x) => x.count)) : null,
      transfer_size_total_max: resRuns.length ? Math.max(...resRuns.map((x) => x.transfer_size || 0)) : null,
      by_run: resRuns,
    },
    memory: {
      runs: memRuns.length,
      available_runs: memRuns.filter((x) => x.available).length,
      used_mb_min: memRuns.length ? Math.min(...memRuns.filter((x) => x.available).map((x) => x.used_mb)) : null,
      used_mb_max: memRuns.length ? Math.max(...memRuns.filter((x) => x.available).map((x) => x.used_mb)) : null,
      by_run: memRuns,
    },
    operations,
  };
}

/* ------------------------------------------------------------------ *
 *  完整重算：视觉指标 summary（镜像 scripts/frontend_visual_metrics.mjs）
 * ------------------------------------------------------------------ */
export function recomputeVisualSummary(allRoutes) {
  const touchViewports = new Set(['1024x768', '768x1024', '390x844']);
  return {
    routeChecks: allRoutes.length,
    contrastBadTotal: allRoutes.reduce((n, r) => n + r.contrast.badCount, 0),
    touchBadTotal: allRoutes.filter((r) => touchViewports.has(r.viewport)).reduce((n, r) => n + r.touch.badCount, 0),
    desktopCompactControls: allRoutes.filter((r) => !touchViewports.has(r.viewport)).reduce((n, r) => n + r.touch.badCount, 0),
    h1Missing: allRoutes.filter((r) => r.headings.h1Count === 0).map((r) => `${r.viewport} ${r.route}`),
    h1Duplicate: allRoutes.filter((r) => r.headings.h1Count > 1).map((r) => `${r.viewport} ${r.route}`),
    alignMismatch: allRoutes.filter((r) => r.align.delta != null && Math.abs(r.align.delta) > 1).map((r) => `${r.viewport} ${r.route}: delta=${r.align.delta}`),
    overflow: allRoutes
      .filter((r) => r.docScrollWidth > r.innerWidth + 1 || (r.viewScrollWidth != null && r.viewClientWidth != null && r.viewScrollWidth > r.viewClientWidth + 1))
      .map((r) => {
        const parts = [];
        if (r.docScrollWidth > r.innerWidth + 1) parts.push(`doc ${r.docScrollWidth}>${r.innerWidth}`);
        if (r.viewScrollWidth != null && r.viewClientWidth != null && r.viewScrollWidth > r.viewClientWidth + 1) parts.push(`view ${r.viewScrollWidth}>${r.viewClientWidth}`);
        return `${r.viewport} ${r.route}: ${parts.join('; ')}`;
      }),
    touchBadMobile: allRoutes
      .filter((r) => r.viewport === '390x844' || r.viewport === '768x1024')
      .flatMap((r) => r.touch.sample.map((x) => `${r.viewport} ${r.route}: ${x.sel} ${x.w}x${x.h} ${x.text}`)),
    contrastTop: (() => {
      const m = new Map();
      for (const r of allRoutes) for (const x of r.contrast.sample) {
        const key = `${x.sel}|${x.fg}|${x.bg}|${x.text}`;
        if (!m.has(key)) m.set(key, { ...x, seen: [] });
        m.get(key).seen.push(`${r.viewport} ${r.route}`);
      }
      return [...m.values()].sort((a, b) => a.ratio - b.ratio).slice(0, 30);
    })(),
  };
}

/* ------------------------------------------------------------------ *
 *  mock / 真实数据信号（用于 verification 语义核对）
 * ------------------------------------------------------------------ */
export function collectMockSignals(json, kind) {
  const mocked = [];
  const dataSourceKinds = [];
  let mockedResponses = 0;
  if (!json || typeof json !== 'object') return { has_mock: false, mocked_count: 0, mocked: [], data_source_kinds: [], mocked_responses: 0 };
  const httpTotals = json.summary?.http || json.http?.totals || null;
  if (httpTotals && typeof httpTotals.mocked_responses === 'number') {
    mockedResponses = Math.max(mockedResponses, httpTotals.mocked_responses);
    if (httpTotals.mocked_responses > 0) mocked.push(`http.mocked_responses=${httpTotals.mocked_responses}`);
  }
  if (typeof json.mocked_responses === 'number') {
    mockedResponses = Math.max(mockedResponses, json.mocked_responses);
    if (json.mocked_responses > 0) mocked.push(`mocked_responses=${json.mocked_responses}`);
  }
  if (json.mocked === true) mocked.push('top-level mocked=true');
  if (Array.isArray(json.scenarios)) {
    for (const sc of json.scenarios) {
      if (!sc || typeof sc !== 'object') continue;
      if (sc.mocked === true) mocked.push(`scenario ${sc.mode || ''}/${sc.viewport || ''}/${sc.id || ''} mocked=true`);
      const ds = sc.data_source;
      if (ds && typeof ds === 'object') {
        const dk = ds.kind;
        if (typeof dk === 'string') {
          dataSourceKinds.push(dk);
          if (dk === 'mocked' || dk === 'mock') mocked.push(`scenario ${sc.mode}/${sc.viewport}/${sc.id} data_source.kind=${dk}`);
        }
      } else if (typeof ds === 'string') {
        dataSourceKinds.push(ds);
        if (/mock|synthetic|fake/i.test(ds)) mocked.push(`scenario ${sc.id} data_source=${ds}`);
      }
    }
  }
  const dsTop = json.data_source;
  if (dsTop && typeof dsTop === 'object' && typeof dsTop.kind === 'string') {
    dataSourceKinds.push(dsTop.kind);
    if (dsTop.kind === 'mocked' || dsTop.kind === 'mock') mocked.push(`data_source.kind=${dsTop.kind}`);
  }
  // 状态里明确的 mocked / mock_fields 计数（例如某些脚本用 mocked 标记）
  if (typeof json.mocked_count === 'number' && json.mocked_count > 0) mocked.push(`mocked_count=${json.mocked_count}`);
  const uniqMocked = [...new Set(mocked)];
  return {
    has_mock: uniqMocked.length > 0,
    mocked_count: uniqMocked.length,
    mocked: uniqMocked.slice(0, 30),
    data_source_kinds: [...new Set(dataSourceKinds)].sort(),
    mocked_responses: mockedResponses,
  };
}

/* ------------------------------------------------------------------ *
 *  git 小工具（checker 用）
 * ------------------------------------------------------------------ */
const __gitTryCache = new Map();
export function clearGitTryCache() {
  __gitTryCache.clear();
}
export function gitTry(cwd, args, opts = {}) {
  // 进程内只读 git 查询缓存（checker/builder 单进程内仓库状态不变；避免重复 spawn 拖慢 Windows 自测/负向用例）。
  const cacheKey = opts.noCache ? null : `${cwd}\u0000${JSON.stringify(args)}\u0000${opts.binary ? 'b' : 's'}`;
  if (cacheKey && __gitTryCache.has(cacheKey)) return __gitTryCache.get(cacheKey);
  let result;
  try {
    const out = execFileSync('git', args, { cwd, encoding: opts.binary ? 'buffer' : 'utf8', maxBuffer: opts.maxBuffer || 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    result = { ok: true, out };
  } catch (e) {
    result = { ok: false, error: String(e && e.message ? e.message : e).slice(0, 400) };
  }
  if (cacheKey) __gitTryCache.set(cacheKey, result);
  return result;
}

export function gitCommitExists(root, sha) {
  return gitTry(root, ['cat-file', '-e', `${sha}^{commit}`]).ok;
}

export function gitBlobText(root, rev, file) {
  const r = gitTry(root, ['show', `${rev}:${file}`]);
  return r.ok ? r.out : null;
}

export function gitIsAncestor(root, ancestor, descendant) {
  return gitTry(root, ['merge-base', '--is-ancestor', ancestor, descendant]).ok;
}

export function gitWorkflowFilesAt(root, rev) {
  const r = gitTry(root, ['ls-tree', '-r', '--name-only', rev, '--', '.github/workflows']);
  if (!r.ok) return [];
  return r.out.split('\n').map((x) => x.trim()).filter(Boolean);
}

export function gitShowSha256(root, rev, file) {
  const r = gitTry(root, ['show', `${rev}:${file}`], { binary: true });
  if (!r.ok) return null;
  return { bytes: r.out.length, sha256: sha256Buffer(r.out) };
}

export function gitTreePaths(root, rev, dir) {
  const r = gitTry(root, ['ls-tree', '-r', '--name-only', rev, '--', dir]);
  if (!r.ok) return null;
  return r.out.split('\n').map((x) => x.trim()).filter(Boolean);
}
