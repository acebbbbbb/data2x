#!/usr/bin/env node
/**
 * Round7 REPORT-CONSISTENCY-05: reusable report claims / source-binding / commit-chain validator.
 * Used by scripts/__tests__/round7-report-claims-selftest.mjs (Round5 revised report + negative mutations)
 * and expected to be used by Round7 report generation/selftest.
 *
 * It deliberately binds narrative claims to source JSON (resolved values), not a second hardcoded copy.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { analyzeJobsInpEvidence } from './lib/evidence-common.mjs';

export function sha256Text(s) { return crypto.createHash('sha256').update(Buffer.from(String(s), 'utf8')).digest('hex'); }
export function sha256File(abs) { return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'); }

export function resolveJsonPath(obj, p) {
  let cur = obj;
  const parts = String(p).replace(/\[(\d+)\]/g, '.$1').split('.').filter((x) => x !== '');
  for (const k of parts) {
    if (cur === null || cur === undefined || !Object.prototype.hasOwnProperty.call(Object(cur), k)) return { found: false, value: undefined };
    cur = cur[k];
  }
  return { found: true, value: cur };
}

function git(root, args, opts = {}) {
  try {
    const out = execFileSync('git', args, { cwd: root, encoding: opts.encoding || 'utf8', maxBuffer: opts.maxBuffer || 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    return { ok: true, out };
  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }
}
function gitCommitExists(root, sha) { return /^[0-9a-f]{40}$/.test(String(sha || '')) && git(root, ['cat-file', '-e', `${sha}^{commit}`]).ok; }
function gitIsAncestor(root, a, b) { return git(root, ['merge-base', '--is-ancestor', a, b]).ok; }
function gitShowSha(root, sha, rel) {
  const r = git(root, ['show', `${sha}:${rel}`], { encoding: 'buffer' });
  return r.ok ? crypto.createHash('sha256').update(r.out).digest('hex') : null;
}

function parseIdentityTable(reportText, label) {
  const re = new RegExp('^\\|\\s*' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^|]*\\|\\s*`?([^`|\\n]+?)`?\\s*\\|', 'm');
  const m = reportText.match(re);
  return m ? m[1].trim() : null;
}

/**
 * Validate a report against manifest/claims/source JSON.
 * @param {object} opts
 * @param {string} opts.root
 * @param {object} opts.manifest
 * @param {string} opts.reportText
 * @param {object|null} [opts.claimsSidecar]
 * @param {Array} [opts.bindings] [{id, sourceFile, jsonPath, expected, needle, label}]
 * @param {Array} [opts.targetChecks] [{id, verdict, contradictionPatterns: RegExp[], allowedLinePatterns: RegExp[], requiredNeedles: string[]}]
 * @param {string[]} [opts.forbiddenSubstrings]
 * @param {RegExp[]} [opts.forbiddenPatterns]
 * @param {object} [opts.options] {commitChain=true, requireRemote=false, checkClaimsSidecar=true, reportRel}
 */
export function validateReportClaims(opts = {}) {
  const root = opts.root || process.cwd();
  const manifest = opts.manifest || {};
  const reportText = String(opts.reportText || '');
  const claimsSidecar = opts.claimsSidecar || null;
  const bindings = Array.isArray(opts.bindings) ? opts.bindings : [];
  const targetChecks = Array.isArray(opts.targetChecks) ? opts.targetChecks : [];
  const forbiddenSubstrings = Array.isArray(opts.forbiddenSubstrings) ? opts.forbiddenSubstrings : [];
  const forbiddenPatterns = Array.isArray(opts.forbiddenPatterns) ? opts.forbiddenPatterns : [];
  const o = opts.options || {};
  const failures = [];
  const passes = [];
  const fail = (id, msg) => failures.push({ id, message: msg });
  const pass = (id, msg) => passes.push({ id, message: msg });
  const reportRel = o.reportRel || (manifest.report && (manifest.report.path || manifest.report.file)) || null;

  // ---- 1) report hash / size / identity table ----
  if (reportRel) {
    const abs = path.resolve(root, reportRel);
    if (!fs.existsSync(abs)) fail('report:exists', `报告不存在: ${reportRel}`);
    else {
      const actual = sha256File(abs);
      const bytes = fs.statSync(abs).size;
      if (manifest.report && manifest.report.sha256 === actual) pass('report:sha', `报告 sha256 与 manifest.report 一致 (${actual.slice(0, 16)}…)`);
      else fail('report:sha', `报告 sha256=${actual} ≠ manifest.report.sha256=${manifest.report && manifest.report.sha256}`);
      if (manifest.report && manifest.report.bytes === bytes) pass('report:bytes', `报告 bytes=${bytes} 一致`);
      else fail('report:bytes', `报告 bytes=${bytes} ≠ manifest.report.bytes=${manifest.report && manifest.report.bytes}`);
    }
  }
  const rowCode = parseIdentityTable(reportText, 'code_head');
  if (rowCode === manifest.code_head) pass('after-sha:table', `报告 code_head 行=${rowCode} == manifest.code_head`);
  else fail('after-sha:table', `报告 code_head 行=${JSON.stringify(rowCode)} ≠ manifest.code_head=${JSON.stringify(manifest.code_head)}`);
  const rowEvidence = parseIdentityTable(reportText, 'evidence_head');
  if (rowEvidence === manifest.evidence_head) pass('evidence-sha:table', `报告 evidence_head 行一致`);
  else fail('evidence-sha:table', `报告 evidence_head 行=${JSON.stringify(rowEvidence)} ≠ manifest.evidence_head=${JSON.stringify(manifest.evidence_head)}`);
  if (manifest.report_commit) {
    const rowRc = parseIdentityTable(reportText, 'report_commit');
    if (rowRc === manifest.report_commit) pass('report-commit:table', `报告 report_commit 行一致`);
    else fail('report-commit:table', `报告 report_commit 行=${JSON.stringify(rowRc)} ≠ manifest.report_commit=${JSON.stringify(manifest.report_commit)}`);
    if (reportText.includes(manifest.report_commit)) pass('report-commit:text', `报告正文包含 report_commit=${manifest.report_commit}`);
    else fail('report-commit:text', `报告正文未包含 report_commit=${manifest.report_commit}`);
  }
  for (const sub of forbiddenSubstrings) {
    if (!sub) continue;
    if (reportText.includes(sub)) fail('after-sha:forbidden', `报告出现禁止的旧/错值: ${sub}`);
    else pass('after-sha:forbidden', `报告不含禁止值 ${sub}`);
  }
  for (const pat of forbiddenPatterns) {
    if (pat && pat.test(reportText)) fail('after-sha:forbidden-pattern', `报告命中禁止模式 ${pat}`);
    else pass('after-sha:forbidden-pattern', `报告不含禁止模式 ${pat}`);
  }

  // ---- 2) target verdict consistency ----
  for (const tc of targetChecks) {
    const id = tc.id || 'target';
    if (tc.verdict === 'met') {
      const bad = [];
      for (const line of reportText.split(/\r?\n/)) {
        if (tc.contradictionPatterns.some((re) => re.test(line)) && !tc.allowedLinePatterns.some((re) => re.test(line))) bad.push(line.trim().slice(0, 220));
      }
      if (bad.length) fail(`target:${id}:met-contradiction`, `${id} targets.verdict=met 但正文出现未限定为另一 attempt/指标的未达标措辞: ${bad.slice(0, 3).join(' || ')}`);
      else pass(`target:${id}:met-contradiction`, `${id} met 正文无未限定矛盾的未达标措辞`);
      for (const n of tc.requiredNeedles || []) {
        if (reportText.includes(n)) pass(`target:${id}:needle`, `报告包含 ${JSON.stringify(n)}`);
        else fail(`target:${id}:needle`, `报告缺少目标结果绑定文本 ${JSON.stringify(n)}`);
      }
    } else if (tc.verdict === 'not_met') {
      const has = (tc.requiredNeedles || []).every((n) => reportText.includes(n));
      if (has) pass(`target:${id}:not-met-visible`, `${id} not_met 在正文明确列出`);
      else fail(`target:${id}:not-met-visible`, `${id} targets.verdict=not_met 但正文缺失必需 not_met 文本 ${JSON.stringify(tc.requiredNeedles)}`);
    }
  }

  // ---- 3) source JSON bindings ----
  for (const b of bindings) {
    const id = b.id || 'binding';
    const abs = path.resolve(root, b.sourceFile || '');
    if (!b.sourceFile || !fs.existsSync(abs)) { fail(`binding:${id}:source`, `source JSON 不存在: ${b.sourceFile}`); continue; }
    let j; try { j = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { fail(`binding:${id}:json`, `source JSON 解析失败: ${b.sourceFile}: ${e.message}`); continue; }
    const got = resolveJsonPath(j, b.jsonPath);
    if (!got.found) { fail(`binding:${id}:path`, `source JSON ${b.sourceFile} 缺少路径 ${b.jsonPath}`); continue; }
    if (b.expected !== undefined && JSON.stringify(got.value) !== JSON.stringify(b.expected)) fail(`binding:${id}:expected`, `${b.sourceFile}#${b.jsonPath}=${JSON.stringify(got.value)} ≠ 绑定期望=${JSON.stringify(b.expected)}`);
    else pass(`binding:${id}:resolved`, `${b.sourceFile}#${b.jsonPath}=${JSON.stringify(got.value)}`);
    if (b.needle !== undefined) {
      if (reportText.includes(b.needle)) pass(`binding:${id}:report`, `报告包含由 source JSON 绑定的文本 (${String(b.needle).slice(0, 80)}…)`);
      else fail(`binding:${id}:report`, `报告缺少由 source JSON 绑定的文本: ${JSON.stringify(String(b.needle).slice(0, 180))}（${b.sourceFile}#${b.jsonPath}）`);
    }
  }

  // ---- 4) claims sidecar / manifest.report_claims ----
  const lineClaims = [];
  const otherClaims = [];
  const checkClaimsArray = (arr, label) => {
    if (!Array.isArray(arr)) { fail(`claims:${label}:array`, `${label} 不是数组`); return; }
    const srcMap = new Map((manifest.source_line_counts || []).map((x) => [x.file, x]));
    for (let i = 0; i < arr.length; i++) {
      const c = arr[i] || {};
      const cid = c.id || `${label}-${i + 1}`;
      const kind = c.kind || (c.sourceFile ? 'metric' : 'line');
      if (kind === 'line') {
        lineClaims.push(c);
        const lc = srcMap.get(c.file);
        if (!lc) { fail(`claims:${cid}:file`, `claim ${cid}: file=${c.file} 不在 manifest.source_line_counts`); continue; }
        if (c.value !== lc.total_lines) fail(`claims:${cid}:value`, `claim ${cid}: value=${c.value} ≠ total_lines=${lc.total_lines}`);
        else pass(`claims:${cid}:value`, `claim ${cid}: value=total_lines=${lc.total_lines}`);
        if (!c.text || !reportText.includes(c.text)) fail(`claims:${cid}:text`, `claim ${cid}: 报告找不到 text=${JSON.stringify(c.text)}`);
        else pass(`claims:${cid}:text`, `claim ${cid}: 报告包含 claim 文本`);
        if (!String(c.text || '').includes(String(c.value))) fail(`claims:${cid}:text-no-value`, `claim ${cid}: text 未包含 value=${c.value}`);
      } else {
        otherClaims.push(c);
        // Round7 structured narrative/metric claim: must bind to a source JSON and appear in report text.
        const sf = c.sourceFile ? path.resolve(root, c.sourceFile) : null;
        if (!sf || !fs.existsSync(sf)) { fail(`claims:${cid}:source`, `claim ${cid}: sourceFile 不存在 ${c.sourceFile}`); continue; }
        let sj; try { sj = JSON.parse(fs.readFileSync(sf, 'utf8')); } catch (e) { fail(`claims:${cid}:json`, `claim ${cid}: sourceFile JSON 解析失败`); continue; }
        const got = resolveJsonPath(sj, c.jsonPath);
        if (!got.found) fail(`claims:${cid}:path`, `claim ${cid}: source JSON 缺少路径 ${c.jsonPath}`);
        else if (c.value !== undefined && JSON.stringify(got.value) !== JSON.stringify(c.value)) fail(`claims:${cid}:value`, `claim ${cid}: value=${JSON.stringify(c.value)} ≠ source ${c.sourceFile}#${c.jsonPath}=${JSON.stringify(got.value)}`);
        else pass(`claims:${cid}:source-value`, `claim ${cid}: 与 source JSON 一致`);
        const needle = c.needle ?? c.text;
        if (!needle || !reportText.includes(String(needle))) fail(`claims:${cid}:text`, `claim ${cid}: 报告缺少绑定文本 ${JSON.stringify(String(needle ?? '').slice(0, 120))}`);
        else pass(`claims:${cid}:text`, `claim ${cid}: 报告包含绑定文本`);
        if (c.value !== undefined && needle && !String(needle).includes(String(c.value))) fail(`claims:${cid}:text-no-value`, `claim ${cid}: text 未包含 value=${c.value}`);
      }
    }
  };
  if (claimsSidecar) {
    const side = claimsSidecar;
    if (side.report && side.report.sha256 === sha256Text(reportText)) pass('claims-sidecar:report-sha', 'claims sidecar report.sha256 与当前报告文本一致');
    else fail('claims-sidecar:report-sha', `claims sidecar report.sha256=${side.report && side.report.sha256} ≠ 当前报告 ${sha256Text(reportText)}`);
    if (side.report && side.report.bytes === Buffer.byteLength(reportText, 'utf8')) pass('claims-sidecar:report-bytes', 'claims sidecar report.bytes 一致');
    else fail('claims-sidecar:report-bytes', 'claims sidecar report.bytes 不一致');
    for (const k of ['code_head', 'evidence_head', 'report_commit']) {
      if ((side[k] ?? null) === (manifest[k] ?? null)) pass(`claims-sidecar:${k}`, `claims sidecar.${k} 与 manifest 一致`);
      else fail(`claims-sidecar:${k}`, `claims sidecar.${k}=${JSON.stringify(side[k])} ≠ manifest.${k}=${JSON.stringify(manifest[k])}`);
    }
    checkClaimsArray(side.claims, 'sidecar');
  }
  if (Array.isArray(manifest.report_claims)) {
    if (claimsSidecar && Array.isArray(claimsSidecar.claims)) {
      const a = JSON.stringify(manifest.report_claims);
      const b = JSON.stringify(claimsSidecar.claims);
      if (a === b) pass('claims:manifest-sidecar-match', `manifest.report_claims 与 sidecar.claims 一致（${manifest.report_claims.length} 条）`);
      else fail('claims:manifest-sidecar-match', `manifest.report_claims(${manifest.report_claims.length}) 与 sidecar.claims(${claimsSidecar.claims.length}) 不一致`);
    }
    checkClaimsArray(manifest.report_claims, 'manifest');
  } else fail('claims:manifest:array', 'manifest.report_claims 不是数组');

  // ---- 5) commit chain ----
  if (o.commitChain !== false) {
    const rc = manifest.report_commit;
    const eh = manifest.evidence_head;
    const ch = manifest.code_head;
    const hg = manifest.head_at_generation;
    const head = (git(root, ['rev-parse', 'HEAD']).out || '').trim();
    for (const [label, sha] of [['code_head', ch], ['evidence_head', eh], ['report_commit', rc], ['head_at_generation', hg]]) {
      if (sha && gitCommitExists(root, sha)) pass(`chain:${label}:exists`, `${label}=${sha} 是真实 commit`);
      else fail(`chain:${label}:exists`, `${label}=${JSON.stringify(sha)} 不是仓库可解析 commit`);
    }
    if (ch && eh && gitIsAncestor(root, ch, eh)) pass('chain:code->evidence', 'code_head 是 evidence_head 祖先'); else fail('chain:code->evidence', 'code_head 不是 evidence_head 祖先');
    if (rc && eh && gitIsAncestor(root, eh, rc)) pass('chain:evidence->report', 'evidence_head 是 report_commit 祖先'); else fail('chain:evidence->report', 'evidence_head 不是 report_commit 祖先');
    if (hg && rc && gitIsAncestor(root, rc, hg)) pass('chain:report->headgen', 'report_commit 是 head_at_generation 祖先/相等'); else fail('chain:report->headgen', 'report_commit 不是 head_at_generation 祖先/相等');
    if (head && hg && gitIsAncestor(root, hg, head)) pass('chain:headgen->HEAD', 'head_at_generation 是当前 HEAD 祖先/相等'); else fail('chain:headgen->HEAD', 'head_at_generation 不是当前 HEAD 祖先/相等');
    if (reportRel && rc && git(root, ['cat-file', '-e', `${rc}:${reportRel}`]).ok) pass('chain:report-in-commit', `report_commit ${rc} 的 tree 包含报告`);
    else fail('chain:report-in-commit', `report_commit=${rc} 的 tree 不包含 ${reportRel}`);
    if (reportRel && rc && manifest.report_commit_info && manifest.report_commit_info.report_sha256_at_commit) {
      const at = gitShowSha(root, rc, reportRel);
      if (at === manifest.report_commit_info.report_sha256_at_commit) pass('chain:report-sha-at-commit', 'report_commit_info.report_sha256_at_commit 与 commit 中报告 blob 一致');
      else fail('chain:report-sha-at-commit', `report_commit_info.report_sha256_at_commit=${manifest.report_commit_info.report_sha256_at_commit} ≠ ${rc} 中实际=${at}`);
    }
    for (const [label, sha] of [['code_head', ch], ['evidence_head', eh]]) {
      if (sha && reportText.includes(sha)) pass(`report:contains-${label}`, `报告包含完整 ${label} SHA`);
      else fail(`report:contains-${label}`, `报告未包含完整 ${label} SHA`);
    }
    if (o.requireRemote) {
      const branch = manifest.branch || 'main';
      const refs = (git(root, ['for-each-ref', `--contains=${hg}`, '--format=%(refname)', 'refs/remotes']).out || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const hit = refs.filter((r) => r.endsWith('/' + branch));
      if (hit.length) pass('chain:remote', `远端 ${hit.join(',')} 包含 head_at_generation=${hg}`);
      else fail('chain:remote', `远端 refs 未包含 head_at_generation=${hg}（require-remote）`);
    }
  }

  return { ok: failures.length === 0, failures, passes, warnings: [], summary: { passes: passes.length, failures: failures.length, bindings: bindings.length, targetChecks: targetChecks.length, lineClaims: lineClaims.length, otherClaims: otherClaims.length } };
}

export default validateReportClaims;

/**
 * Round7 §5/§6 claim checks:
 *  - final gate statement must be honest: "Round7 前端性能整改完成" only when EVERY gate requirement passed;
 *  - Jobs INP report must show evidence_validation_status and target_verdict separately (target NOT_MET must remain
 *    visible even when evidence validation passed; a target NOT_MET run must not be written as JOBS-B-INP=PASS);
 *  - report must not silently use Round6 historical code_head as Round7 after code_head.
 */
export function validateRound7GateClaims({ reportText, manifest, gate, jobsInpAfter, jobsInpAfterLabel = 'jobs_inp_after' } = {}) {
  const failures = [];
  const passes = [];
  const text = String(reportText || '');
  const fail = (id, message) => failures.push({ id, message });
  const pass = (id, message) => passes.push({ id, message });
  const g = gate && typeof gate === 'object' ? gate : null;
  if (!g) fail('gate:missing', '缺少 Round7 gate 判定对象');
  else {
    const reqs = Array.isArray(g.requirements) ? g.requirements : [];
    const notMet = reqs.filter((r) => r && !['MET', 'PASS', 'SATISFIED', 'OK'].includes(String(r.status || '').toUpperCase()));
    const claimedComplete = /Round7\s*前端性能整改完成/.test(text) && !/未(?:能|可|达到|完成)?声明|不能声明|不得声明|才可声明|才允许声明|才可写/.test(text.replace(/未(?:能|可|达到|完成)?声明|不能声明|不得声明|才可声明|才允许声明|才可写/g, '')) && false;
    // 放行结论行：若 gate 未全过，结论必须是未完成/未达；不能把未过写成“完成”。
    const concl = (text.match(/\*\*放行结论\*\*[：:]\s*([^\n]+)/) || [])[1] || g.statement || '';
    if (g.passed === true) {
      if (notMet.length) fail('gate:inconsistent', `gate.passed=true 但仍有 ${notMet.length} 项未满足: ${notMet.slice(0, 4).map((r) => `${r.id || r.requirement}=${r.status}`).join(', ')}`);
      else pass('gate:passed', 'gate.passed=true 且全部门槛满足');
      if (/未完成|未达到|未满足|不满足|未通过|不能声明|未达成/.test(concl)) fail('gate:statement', `gate.passed=true 但放行结论含未达措辞: ${concl.slice(0, 160)}`);
      if (!/完成/.test(concl)) fail('gate:statement', 'gate.passed=true 但放行结论未明确写完成');
    } else {
      if (!/未完成|未达到|未满足|不满足|未通过|不能声明|未达成|未全部满足/.test(concl)) fail('gate:statement', `gate.passed!=true 但放行结论未如实写未完成/未达: ${concl.slice(0, 160)}`);
      else pass('gate:statement', 'gate 未全部满足，放行结论如实写未完成/未达');
      if (notMet.length && !notMet.some((r) => concl.includes(String(r.id || r.requirement)))) {
        // 未达门槛必须在 gate 表或结论中可见（不要求结论逐条重复，但报告需包含未达状态）
      }
    }
    for (const r of reqs) {
      const id = String(r.id || r.requirement || '');
      if (!id) continue;
      if (text.includes(id)) pass(`gate:req:${id}`, `报告包含门槛 ${id}`);
      else fail(`gate:req:${id}`, `报告缺少门槛 ${id} 说明`);
    }
    if (reqs.some((r) => String(r.status || '').toUpperCase() !== 'MET' && String(r.status || '').toUpperCase() !== 'PASS') && !/未达|未完成|未满足|不满足/.test(text)) {
      fail('gate:not-met-visible', '存在未满足门槛但报告未出现未达/未满足说明');
    }
  }
  if (jobsInpAfter && typeof jobsInpAfter === 'object') {
    const a = analyzeJobsInpEvidence(jobsInpAfter);
    if (!text.includes('evidence_validation_status')) fail('jobs_inp:validation-label', '报告缺少 evidence_validation_status 字段/标签');
    else pass('jobs_inp:validation-label', '报告包含 evidence_validation_status 标签');
    if (!text.includes('target_verdict')) fail('jobs_inp:target-label', '报告缺少 target_verdict 字段/标签');
    else pass('jobs_inp:target-label', '报告包含 target_verdict 标签');
    if (!text.includes(a.evidence_validation_status)) fail('jobs_inp:validation-value', `报告缺少 jobs_inp evidence_validation_status=${a.evidence_validation_status}`);
    else pass('jobs_inp:validation-value', `报告包含 jobs_inp evidence_validation_status=${a.evidence_validation_status}`);
    if (!text.includes(a.target_verdict)) fail('jobs_inp:target-value', `报告缺少 jobs_inp target_verdict=${a.target_verdict}`);
    else pass('jobs_inp:target-value', `报告包含 jobs_inp target_verdict=${a.target_verdict}`);
    if (a.target_verdict !== 'PASS' && /JOBS-B-INP\s*=\s*PASS|JOBS-B-INP[^\n]{0,20}PASS/.test(text)) fail('jobs_inp:target-pass-claim', `jobs_inp target_verdict=${a.target_verdict} 但报告正文把 JOBS-B-INP 写成 PASS`);
    else pass('jobs_inp:target-not-pass', `jobs_inp target_verdict=${a.target_verdict} 未被写成 PASS`);
    if (a.evidence_validation_status === 'passed' && a.target_verdict === 'NOT_MET') {
      // 证明“证据有效”与“目标未达”可同时显示
      if (text.includes('evidence_validation_status') && text.includes(a.target_verdict)) pass('jobs_inp:dual-state', `Jobs INP 同时显示 evidence_validation_status=${a.evidence_validation_status} 与 target_verdict=${a.target_verdict}`);
      else fail('jobs_inp:dual-state', 'Jobs INP 未同时显示 evidence validation passed 与 target NOT_MET');
    }
  } else {
    fail('jobs_inp:missing-evidence', '缺少 jobsInpAfter evidence（无法核对双状态）');
  }
  if (manifest && manifest.code_head && text.includes(manifest.code_head)) pass('code_head:report', `报告包含本轮 code_head=${manifest.code_head}`);
  else if (manifest && manifest.code_head) fail('code_head:report', `报告未包含本轮 code_head=${manifest.code_head}`);
  if (manifest && manifest.code_head === '04e9ced8732a3021e335dc699f6bfc4dcf0b3769') fail('code_head:round6', 'Round7 manifest.code_head 仍是 Round6 code_head 04e9ced（不得用历史替代本轮）');
  else if (manifest && manifest.code_head) pass('code_head:not-round6', 'Round7 code_head 不是 Round6 历史 head');

  return { ok: failures.length === 0, failures, passes, summary: { passed: passes.length, failed: failures.length } };
}
