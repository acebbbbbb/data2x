#!/usr/bin/env node
/** Round7 adapter selftest: Runs INP R7 schema (evidence validation vs target) + Jobs IME R7 schema. */
import { analyzeJobsInpEvidence, deriveEvidenceSummary } from '../lib/evidence-common.mjs';
let pass = 0, fail = 0;
const ok = (c, n, d = '') => { if (c) { pass++; console.log(`PASS ${n}${d ? ' — ' + d : ''}`); } else { fail++; console.log(`FAIL ${n}${d ? ' — ' + d : ''}`); } };
const failCodes = (j, k) => deriveEvidenceSummary(j, k).issues.filter((i) => i.severity === 'fail').map((i) => i.code);

// ---------- Runs INP round7 ----------
const R_IDS = ['search', 'status-filter', 'reset', 'load-more'];
function runsInp(over = {}, intOver = {}) {
  const interactions = R_IDS.map((id) => ({
    id, interaction: id, verdict: 'NOT_MET', n_requested: 20, n_valid: 20,
    summary: { inp_proxy_ms: { n: 20, median: 320, p75: 450, p95: 650, max: 800 }, longtask_max_ms: { n: 20, max: 180 }, e2e_wall_ms: { n: 20, median: 1200, p95: 2000, max: 2200 } },
    coverage: { n_requested: 20, n_valid: 20, interaction_id_present: 20, interaction_id_coverage: 1 },
    ...(intOver[id] || {}),
  }));
  const passed = interactions.filter((x) => x.verdict === 'PASS').length;
  return {
    schema: 'data2x.frontend-runs-inp-round7/v1', suite: 'runs-inp', phase: 'after', status: 'ok', exit_code: 0,
    data_source: { kind: 'mock-cursor' }, errors: [], warnings: [],
    interactions, summary: { interactions_total: interactions.length, interactions_passed: passed, interactions_not_met: interactions.length - passed, total_valid: 80, failures: 0 },
    targets: { 'RUNS-INP': { status: passed === interactions.length ? 'PASS' : 'NOT_MET', thresholds: { n_valid_min: 20, median_ms: 200, p95_ms: 500, longtask_max_ms: 200 } } },
    ...over,
  };
}
{
  const j = runsInp();
  const a = analyzeJobsInpEvidence(j);
  const d = deriveEvidenceSummary(j, 'runs_inp');
  ok(a.target_key === 'RUNS-INP' && a.evidence_validation_status === 'passed' && a.target_verdict === 'NOT_MET', 'Runs INP R7：完整 n=20×4 测量 target NOT_MET → validation passed + target NOT_MET', JSON.stringify({ s: a.evidence_validation_status, t: a.target_verdict }));
  ok(d.summary.failed === 0 && d.summary.passed === 4 && d.summary.target_verdict === 'NOT_MET' && d.summary.evidence_validation_status === 'passed', 'Runs INP R7：derived failed=0/target_verdict=NOT_MET/evidence_validation_status=passed');
  ok(failCodes(j, 'runs_inp').length === 0, 'Runs INP R7：valid NOT_MET 无 fail issue');
}
{
  const j = runsInp({}, { search: { n_valid: 19, coverage: { n_requested: 20, n_valid: 19, interaction_id_present: 19, interaction_id_coverage: 0.95 } } });
  const a = analyzeJobsInpEvidence(j); const d = deriveEvidenceSummary(j, 'runs_inp');
  ok(a.evidence_validation_status === 'failed' && a.evidence_validation_state === 'measurement_incomplete', 'Runs INP R7：search n_valid=19 → measurement_incomplete FAIL');
  ok(d.summary.failed === 1 && failCodes(j, 'runs_inp').some((c) => c.includes('measurement-incomplete')), 'Runs INP R7：derived failed=1 且有 measurement-incomplete fail');
}
{
  const j = runsInp({ exit_code: 1, status: 'failed' });
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_status === 'failed' && a.evidence_validation_state === 'producer_failed', 'Runs INP R7：producer exit1/status failed → producer_failed FAIL');
}
{
  const ids = R_IDS;
  const j = runsInp({}, {});
  j.targets['RUNS-INP'].status = 'PASS'; j.targets['RUNS-INP'].status = 'PASS';
  // all verdicts NOT_MET but target PASS → structure error
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_state === 'producer_failed' && a.structure_errors.length > 0, 'Runs INP R7：target PASS 但全部 NOT_MET → structure FAIL');
}

// ---------- Jobs IME round7 ----------
function ime(cases, over = {}) {
  const checks = [];
  for (const c of cases) for (const [k, v] of Object.entries(c.checks || {})) checks.push({ case: c.case, check: k, ok: v === true });
  const passed = checks.filter((c) => c.ok).length; const failed = checks.length - passed;
  return { schema: 'data2x.frontend-jobs-ime-round7/v1', status: 'passed', exit_code: 0, errors: [], warnings: [], cases, summary: { total_checks: checks.length, passed, failed, checks }, verdict: { status: failed === 0 ? 'PASS' : 'FAIL', checks_passed: passed, checks_total: checks.length }, ...over };
}
{
  const j = ime([{ case: 'a', checks: { x: true, y: true } }, { case: 'b', checks: { z: true } }]);
  const d = deriveEvidenceSummary(j, 'jobs_ime');
  ok(d.summary.total === 3 && d.summary.passed === 3 && d.summary.failed === 0 && failCodes(j, 'jobs_ime').length === 0, 'Jobs IME R7：3/3 checks → total3/passed3/failed0 no fail');
}
{
  const j = ime([{ case: 'a', checks: { x: false, y: true } }]);
  const d = deriveEvidenceSummary(j, 'jobs_ime');
  ok(d.summary.total === 2 && d.summary.passed === 1 && d.summary.failed === 1 && failCodes(j, 'jobs_ime').length === 0, 'Jobs IME R7：有失败 check 时 prior 语义 failed=1（validator summary-failed 会拦截）', JSON.stringify(d.summary));
  const bad = JSON.parse(JSON.stringify(j)); bad.verdict.status = 'PASS';
  ok(deriveEvidenceSummary(bad, 'jobs_ime').issues.some((i) => i.severity === 'fail' && i.code === 'jobs_ime:verdict-status'), 'Jobs IME R7：verdict PASS 与 failed checks 矛盾 → fail');
}
console.log(`\nround7-evidence-adapters-selftest: passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
