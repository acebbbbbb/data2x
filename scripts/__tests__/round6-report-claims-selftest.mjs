#!/usr/bin/env node
/**
 * Round6 REPORT-CONSISTENCY-05 selftest.
 * Positive: Round5 revised report must bind source JSON metrics, verdict=met, after SHA=manifest code_head,
 * claims/report hash and commit chain. Negative: mutations must be detected (992 contradiction, old SHA,
 * wrong code_head row, drifted metric, report sha mismatch, claim text/value mismatch, bad commit chain).
 *
 * Usage: node scripts/__tests__/round6-report-claims-selftest.mjs [--manifest=<path>] [--report=<path>] [--claims=<path>] [--no-chain] [--require-remote]
 */
import fs from 'node:fs';
import path from 'node:path';
import { validateReportClaims, sha256Text } from '../round6_report_claims.mjs';

const ROOT = process.cwd();
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true]; }));
const manifestRel = String(args.manifest || 'docs/audit/frontend-remediation-round5-final.json');
const reportRel = String(args.report || 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND5_FINAL_REPORT.md');
const claimsRel = String(args.claims || 'docs/audit/frontend-round5-report-claims.json');
const manifest = JSON.parse(fs.readFileSync(path.resolve(ROOT, manifestRel), 'utf8'));
const reportText = fs.readFileSync(path.resolve(ROOT, reportRel), 'utf8');
const claimsSidecar = JSON.parse(fs.readFileSync(path.resolve(ROOT, claimsRel), 'utf8'));
let passCount = 0, failCount = 0;
function ok(cond, name, detail = '') { if (cond) { passCount += 1; console.log(`PASS ${name}${detail ? ' — ' + detail : ''}`); } else { failCount += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); } return !!cond; }

const afterFile = 'docs/audit/frontend-runs-inp-round5-after.json';
const baseFile = 'docs/audit/frontend-runs-inp-round5-baseline.json';
const contendedFile = 'docs/audit/frontend-runs-inp-round5-after-contended.json';
const A = JSON.parse(fs.readFileSync(afterFile, 'utf8'));
const B = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
const C = JSON.parse(fs.readFileSync(contendedFile, 'utf8'));
const smA = A.summary.search_inp_ms, smB = B.summary.search_inp_ms, smC = C.summary.search_inp_ms;
const ltA = A.summary.longtask_max_ms, ltB = B.summary.longtask_max_ms, ltC = C.summary.longtask_max_ms;
const wvA = A.summary.web_vitals_oninp_ms;
const nA = A.summary.search_inp_ms.n;

const bindings = [
  { id: 'inp-after-summary', sourceFile: afterFile, jsonPath: 'summary.search_inp_ms.median', expected: smA.median, needle: `**after median ${smA.median}ms / P95 ${smA.p95}ms / max ${smA.max}ms**` },
  { id: 'inp-baseline-summary', sourceFile: baseFile, jsonPath: 'summary.search_inp_ms.p95', expected: smB.p95, needle: `baseline search_inp median ${smB.median}ms / P95 ${smB.p95}ms / max ${smB.max}ms` },
  { id: 'inp-after-quiet-row-p95', sourceFile: afterFile, jsonPath: 'summary.search_inp_ms.p95', expected: smA.p95, needle: `| runs-1000-search INP (after, quiet final) | ${nA} | ${smA.median} | ${smA.p95} | ${smA.max} | 240 | ${ltA.max} |` },
  { id: 'inp-after-longtask', sourceFile: afterFile, jsonPath: 'summary.longtask_max_ms.max', expected: ltA.max, needle: `| search 窗口 LongTask 最大 ms [longtask_max_ms] | ${ltA.median} | ${ltA.p95} | ${ltA.max} |` },
  { id: 'inp-baseline-longtask', sourceFile: baseFile, jsonPath: 'summary.longtask_max_ms.max', expected: ltB.max, needle: `after LongTask max ${ltA.max}ms（baseline ${ltB.max}ms）` },
  { id: 'web-vitals-oninp-row', sourceFile: afterFile, jsonPath: 'summary.web_vitals_oninp_ms.p95', expected: wvA.p95, needle: `| web-vitals 6.2.3 onINP ms [web_vitals_oninp_ms] | ${wvA.median} | ${wvA.p95} | ${wvA.max} |` },
  { id: 'inp-contended-row', sourceFile: contendedFile, jsonPath: 'summary.search_inp_ms.p95', expected: smC.p95, needle: `| runs-1000-search INP (after, contended attempt — retained, NOT used for target) | ${nA} | ${smC.median} | ${smC.p95} | ${smC.max} | 240 | ${ltC.max} |` },
  { id: 'inp-target-verdict', sourceFile: afterFile, jsonPath: 'targets.verdict', expected: 'met', needle: 'targets.verdict=met' },
  { id: 'inp-target-p95-met', sourceFile: afterFile, jsonPath: 'targets.inp_p95_ms_le_500', expected: true, needle: `INP-P95: MET（baseline ${smB.p95} → after ${smA.p95} ms）` },
  { id: 'after-code-head', sourceFile: afterFile, jsonPath: 'git_head', expected: manifest.code_head, needle: `\`${manifest.code_head}\`` },
];

const targetChecks = [{
  id: 'RUNS-INP', verdict: A.targets.verdict,
  contradictionPatterns: [
    /Runs\s*INP[^\n]{0,140}(?:未达标|未达(?!标项)|not_met|NOT_MET)/i,
    /P95[^\n]{0,40}\b992\s*ms\b/i,
    /\b992\s*ms\b/,
  ],
  allowedLinePatterns: [
    /targets\.verdict=met/i, /未达标项如实列出/, /未达标项\s*无/, /JOBS-B-INP/, /Jobs B/, /contended/i,
    /另存/, /web_vitals_oninp_ms/, /不同 scope/i, /RUNS-INP=PASS/, /a\s*场景未采集/i, /baseline[^\n]*not_met/i,
  ],
  requiredNeedles: ['targets.verdict=met', 'RUNS-INP=PASS', 'INP-P95: MET'],
}];

const baseOpts = {
  root: ROOT, manifest, reportText, claimsSidecar, bindings, targetChecks,
  forbiddenSubstrings: ['8f7add8', 'index-6A3gVbxm'],
  forbiddenPatterns: [/\b992\s*ms\b/, /Runs INP P95[^\n]*992/],
  options: { commitChain: args['no-chain'] !== true, requireRemote: args['require-remote'] === true, reportRel },
};
const positive = validateReportClaims(baseOpts);
ok(positive.ok, `正向 Round5 修订报告 claims/source/commit 校验（bindings=${bindings.length}, targetChecks=${targetChecks.length}）`, `passes=${positive.passes.length} failures=${positive.failures.length}`);
if (!positive.ok) for (const f of positive.failures.slice(0, 20)) console.log('  FAIL', f.id, f.message);

const hasFail = (r, pred) => r.failures.some((f) => pred(f.id, f.message));
function neg(name, fn, pred) {
  let r;
  try { r = fn(); } catch (e) { r = { ok: false, failures: [{ id: 'exception', message: String(e && e.stack ? e.stack : e) }] }; }
  ok(r.ok === false && hasFail(r, pred), `负向: ${name}`, r.ok ? 'UNEXPECTED PASS' : r.failures.map((x) => x.id).slice(0, 3).join(', '));
}

// 1) re-inject the Round5 contradiction (992ms / 未达标) into a met report
neg('注入 “Runs INP P95 992ms 未达标” 矛盾', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, reportText: reportText + '\nRuns INP P95：本轮 after median 64ms 达标但 P95 992ms 未达标；下一轮优先定位尾部。\n' }), (id) => id === 'target:RUNS-INP:met-contradiction' || id === 'after-sha:forbidden-pattern');
// 2) old after SHA 8f7add8
neg('注入旧 after SHA 8f7add8', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, reportText: reportText + '\n- baseline 使用 old dist；after 为 clean 8f7add8 + 最终 build。\n' }), (id) => id === 'after-sha:forbidden');
// 3) identity table code_head edited to another SHA
const wrongHeadText = reportText.replace(`| code_head（被测源码 commit） | \`${manifest.code_head}\` |`, `| code_head（被测源码 commit） | \`${'1'.repeat(40)}\` |`);
neg('报告 §1 code_head 行 ≠ manifest.code_head', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, reportText: wrongHeadText }), (id) => id === 'after-sha:table');
// 4) metric drift: 176 -> 199
const driftText = reportText.replace('P95 176ms / max 240ms', 'P95 199ms / max 240ms');
neg('报告指标漂移（176→199ms）与 source JSON 不再绑定', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, reportText: driftText }), (id) => id.startsWith('binding:') && (id.endsWith(':report') || id.endsWith(':expected')));
// 5) source binding expectation drift (as if hardcoded copy not matching source)
neg('绑定期望与 source JSON 不一致', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, bindings: [{ ...bindings[0], expected: smA.median + 1 }] }), (id) => id === 'binding:inp-after-summary:expected');
// 6) report sha mismatch
neg('manifest.report.sha256 不匹配当前报告', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, manifest: { ...manifest, report: { ...manifest.report, sha256: '0'.repeat(64) } } }), (id) => id === 'report:sha');
// 7) claim text mutated
const badClaimsText = JSON.parse(JSON.stringify(claimsSidecar));
const lc0 = badClaimsText.claims.find((c) => c.id === 'line-01');
if (lc0) lc0.text = '`__not_in_report__` | 483';
neg('claims 文本在报告中不存在', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, claimsSidecar: badClaimsText }), (id) => id.startsWith('claims:') && id.endsWith(':text'));
// 8) manifest.report_claims mutated value
const badManifestClaims = JSON.parse(JSON.stringify(manifest));
if (badManifestClaims.report_claims && badManifestClaims.report_claims[0]) badManifestClaims.report_claims[0].value = 999999;
neg('manifest.report_claims value 与 total_lines 不一致', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, manifest: badManifestClaims }), (id) => id.startsWith('claims:') && id.endsWith(':value'));
// 9) bad commit chain: report_commit nonexistent
neg('report_commit 不是真实 commit（commit chain）', () => validateReportClaims({ ...baseOpts, manifest: { ...manifest, report_commit: '0'.repeat(40) } }), (id) => id === 'chain:report_commit:exists' || id === 'chain:report-in-commit');
// 10) after SHA manifest mismatch: manifest.code_head changed to old 8f7add8 while report still 06d2cee
neg('manifest.code_head 改成 8f7add8 而报告仍 06d2cee', () => validateReportClaims({ ...baseOpts, options: { commitChain: false }, manifest: { ...manifest, code_head: '8f7add8c957ee1749a5b7fb2641b5396c3bf71a0' } }), (id) => id === 'after-sha:table' || id.startsWith('binding:after-code-head'));

console.log(`\nround6-report-claims-selftest: passed=${passCount} failed=${failCount}`);
process.exit(failCount ? 1 : 0);
