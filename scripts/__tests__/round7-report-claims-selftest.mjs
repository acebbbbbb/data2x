#!/usr/bin/env node
/** Round7 report gate/dual-state claims selftest (validateRound7GateClaims). */
import { validateRound7GateClaims } from '../round7_report_claims.mjs';

let pass = 0, fail = 0;
const ok = (c, n, d = '') => { if (c) { pass++; console.log(`PASS ${n}${d ? ' — ' + d : ''}`); } else { fail++; console.log(`FAIL ${n}${d ? ' — ' + d : ''}`); } };
const IDS = ['load-more', 'search', 'status-filter', 'reset', 'rapid-repeated-input'];
const jobsAfter = {
  schema: 'data2x.frontend-jobs-inp-round7/v1', status: 'passed', exit_code: 0, errors: [], warnings: [],
  interactions: IDS.map((id) => ({ id, verdict: 'NOT_MET', n_requested: 20, n_valid: 20, summary: { inp_proxy_ms: { n: 20, median: 300, p75: 450, p95: 650, max: 700 }, longtask_max_ms: { n: 20, max: 250 } }, coverage: { samples_with_interaction_id: 20 } })),
  n_interactions: 5, n_interactions_passed: 0,
  targets: { 'JOBS-B-INP': { status: 'NOT_MET', thresholds: { n: 20 } } },
  verdict: { status: 'NOT_MET', interactions_total: 5, interactions_passed: 0, all_pass: false, not_met: IDS, not_measured: [] },
};
const manifest = { code_head: 'b'.repeat(40), evidence_head: 'c'.repeat(40) };
const gateNotMet = { passed: false, statement: 'Round7 前端性能整改未完成 —— G1:NOT_MET', requirements: [{ id: 'G1', status: 'NOT_MET' }, { id: 'G5', status: 'MET' }] };
const baseReport = [
  '# Round7 报告', `code_head \`${manifest.code_head}\``,
  '| 变体 | evidence_validation_status | target_verdict |', '| after | passed | NOT_MET |',
  '**放行结论**：Round7 前端性能整改未完成 —— G1:NOT_MET；不是完成。',
  '门槛摘录：G1:NOT_MET；G5:MET。',
  'Jobs B INP target_verdict=NOT_MET（evidence_validation_status=passed）。',
].join('\n');
const run = (over = {}) => validateRound7GateClaims({ reportText: baseReport, manifest, gate: gateNotMet, jobsInpAfter: jobsAfter, ...over });

{
  const r = run();
  ok(r.ok === true, '正向：gate 未过 + 报告如实未完成 + 双状态显示 → pass', r.failures.map((f) => f.id).join(','));
  ok(r.passes.some((p) => p.id === 'jobs_inp:dual-state'), '正向：jobs_inp evidence_validation_status=passed 与 target_verdict=NOT_MET 同时显示');
}
const neg = (name, over, pred) => { const r = run(over); ok(r.ok === false && r.failures.some((f) => pred(f.id, f.message)), `负向：${name}`, r.failures.map((f) => f.id).slice(0, 4).join(',')); };
neg('gate 未过但报告写“完成”', { reportText: baseReport.replace('**放行结论**：Round7 前端性能整改未完成 —— G1:NOT_MET；不是完成。', '**放行结论**：Round7 前端性能整改完成。') }, (id) => id === 'gate:statement');
neg('gate.passed=true 但有未满足 requirement', { gate: { passed: true, statement: 'Round7 前端性能整改完成', requirements: [{ id: 'G1', status: 'NOT_MET' }] }, reportText: baseReport.replace('**放行结论**：Round7 前端性能整改未完成 —— G1:NOT_MET；不是完成。', '**放行结论**：Round7 前端性能整改完成。') }, (id) => id === 'gate:inconsistent');
neg('target NOT_MET 但报告把 JOBS-B-INP 写成 PASS', { reportText: baseReport + '\nJOBS-B-INP=PASS' }, (id) => id === 'jobs_inp:target-pass-claim');
neg('报告缺 evidence_validation_status 标签', { reportText: baseReport.replaceAll('evidence_validation_status', 'xxx') }, (id) => id === 'jobs_inp:validation-label');
neg('报告缺 target_verdict 值 NOT_MET', { reportText: baseReport.replaceAll('NOT_MET', 'PASS') }, (id) => id === 'jobs_inp:target-value');
neg('Round7 manifest.code_head 仍是 Round6 04e9ced', { manifest: { ...manifest, code_head: '04e9ced8732a3021e335dc699f6bfc4dcf0b3769' }, reportText: baseReport.replace(manifest.code_head, '04e9ced8732a3021e335dc699f6bfc4dcf0b3769') }, (id) => id === 'code_head:round6');
neg('缺 jobsInpAfter evidence', { jobsInpAfter: null }, (id) => id === 'jobs_inp:missing-evidence');
console.log(`\nround7-report-claims-selftest: passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
