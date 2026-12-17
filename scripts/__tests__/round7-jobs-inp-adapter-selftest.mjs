#!/usr/bin/env node
/**
 * Round7 R7-05 selftest: Jobs INP evidence state model.
 * Evidence validation PASSED + target verdict NOT_MET must coexist for a complete producer-exit0 measurement.
 * NOT_MEASURED / insufficient samples / missing fields => measurement_incomplete (FAIL).
 * producer non-zero exit / status failed / errors / structural corruption => producer_failed (FAIL).
 */
import fs from 'node:fs';
import { analyzeJobsInpEvidence, deriveEvidenceSummary } from '../lib/evidence-common.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, detail = '') => { if (cond) { pass++; console.log(`PASS ${name}${detail ? ' — ' + detail : ''}`); } else { fail++; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); } };
const IDS = ['load-more', 'search', 'status-filter', 'reset', 'rapid-repeated-input'];
function interaction(id, verdict, over = {}) {
  return {
    id, interaction: id, verdict, n_requested: 20, n_valid: 20, n_invalid: 0,
    summary: {
      inp_proxy_ms: { n: 20, median: 280, p75: 400, p95: 600, max: 700 },
      longtask_max_ms: { n: 20, median: 0, max: 120 },
      e2e_wall_ms: { n: 20, median: 900, p95: 1500, max: 1600 },
    },
    coverage: { samples_with_interaction_id: 20, interaction_id_coverage: 1 },
    ...over,
  };
}
function makeEvidence({ verdicts = IDS.map(() => 'NOT_MET'), target = 'NOT_MET', over = {}, intOver = {} } = {}) {
  const interactions = IDS.map((id, i) => interaction(id, verdicts[i], intOver[id] || {}));
  const passed = verdicts.filter((v) => v === 'PASS').length;
  const allPass = passed === verdicts.length;
  return {
    schema: 'data2x.frontend-jobs-inp-round7/v1', status: 'passed', exit_code: 0, code_head: 'a'.repeat(40),
    data_source: 'mock', errors: [], warnings: [],
    interactions, n_interactions: interactions.length, n_interactions_passed: passed,
    targets: { 'JOBS-B-INP': { status: target, thresholds: { n: 20, median_ms: 200, p95_ms: 500, longtask_max_ms: 200 } } },
    verdict: { status: target, interactions_total: interactions.length, interactions_passed: passed, all_pass: allPass, not_met: IDS.filter((_, i) => verdicts[i] === 'NOT_MET'), not_measured: IDS.filter((_, i) => verdicts[i] === 'NOT_MEASURED') },
    ...over,
  };
}
const issuesOf = (j) => deriveEvidenceSummary(j, 'jobs_inp');
const hasFail = (j) => issuesOf(j).issues.some((i) => i.severity === 'fail');
const failCodes = (j) => issuesOf(j).issues.filter((i) => i.severity === 'fail').map((i) => i.code);

// ---------- positive: complete measurement, target NOT_MET -> evidence validation passed ----------
{
  const j = makeEvidence();
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_status === 'passed' && a.evidence_validation_state === 'target_not_met', '正向：producer exit0 + n=20×5 完整测量 + target NOT_MET → evidence validation PASSED（state=target_not_met）', JSON.stringify({ status: a.evidence_validation_status, state: a.evidence_validation_state, target: a.target_verdict }));
  ok(a.target_verdict === 'NOT_MET' && a.states.target_not_met === true && a.target_not_met === 5 && a.target_passed === 0, '正向：target verdict 仍明确为 NOT_MET（0/5 PASS）', JSON.stringify({ target_verdict: a.target_verdict, target_not_met: a.target_not_met, target_passed: a.target_passed }));
  ok(a.states.producer_failed === false && a.states.measurement_incomplete === false, '正向：producer_failed=false、measurement_incomplete=false');
  const d = issuesOf(j);
  ok(d.summary.failed === 0 && d.summary.passed === 5 && d.summary.total === 5, '正向：derived evidence failed=0 / passed=5 / total=5（证据完整性，不是 target PASS 数）', JSON.stringify(d.summary));
  ok(hasFail(j) === false, '正向：deriveEvidenceSummary 无 fail issue', failCodes(j).join(','));
  ok(d.summary.evidence_validation_status === 'passed' && d.summary.target_verdict === 'NOT_MET', '正向：derived 同时保留 evidence_validation_status=passed 与 target_verdict=NOT_MET');
  ok(d.summary.target_passed === 0 && d.summary.target_not_met === 5 && d.summary.required_n === 20, '正向：derived target_passed=0 / target_not_met=5 / required_n=20');
}
// positive: complete measurement & target PASS
{
  const j = makeEvidence({ verdicts: IDS.map(() => 'PASS'), target: 'PASS' });
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_status === 'passed' && a.target_verdict === 'PASS' && a.states.target_not_met === false, '正向：完整测量 target PASS → validation passed + target_verdict=PASS');
  ok(hasFail(j) === false && issuesOf(j).summary.failed === 0, '正向：target PASS complete measurement 无 fail');
}
// positive: mixed PASS/NOT_MET complete, target NOT_MET
{
  const j = makeEvidence({ verdicts: ['PASS', 'NOT_MET', 'NOT_MET', 'PASS', 'NOT_MET'], target: 'NOT_MET' });
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_status === 'passed' && a.target_verdict === 'NOT_MET' && a.target_passed === 2 && a.target_not_met === 3, '正向：部分 PASS + 完整测量 target NOT_MET → validation passed，target_verdict 仍 NOT_MET', JSON.stringify({ p: a.target_passed, nm: a.target_not_met }));
}

// ---------- negative: measurement_incomplete ----------
function negIncomplete(name, mut, over = {}) {
  const j = makeEvidence({ ...over }); mut(j);
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_status === 'failed' && a.states.measurement_incomplete === true && a.states.producer_failed === false, `负向 ${name} → measurement_incomplete（failed）`, `state=${a.evidence_validation_state}; reasons=${a.incomplete_reasons.slice(0, 2).join(' | ')}`);
  ok(hasFail(j), `负向 ${name} → deriveEvidenceSummary 有 fail issue`, failCodes(j).slice(0, 3).join(','));
}
negIncomplete('load-more n_valid=19 < required 20', (j) => { j.interactions[0].n_valid = 19; j.interactions[0].coverage.samples_with_interaction_id = 19; j.targets['JOBS-B-INP'].thresholds.n = 20; });
negIncomplete('n_requested=19 < required 20', (j) => { j.interactions[0].n_requested = 19; j.interactions[0].n_valid = 19; j.interactions[0].coverage.samples_with_interaction_id = 19; });
negIncomplete('interactionId coverage 19/20（样本数够但有效 interactionId 不足）', (j) => { j.interactions[1].coverage.samples_with_interaction_id = 19; });
negIncomplete('verdict NOT_MEASURED', (j) => { j.interactions[2].verdict = 'NOT_MEASURED'; j.verdict.interactions_passed = 0; j.verdict.not_met = ['load-more', 'search', 'reset', 'rapid-repeated-input']; j.verdict.not_measured = ['status-filter']; j.verdict.all_pass = false; });
negIncomplete('summary.inp_proxy_ms 缺失', (j) => { delete j.interactions[0].summary.inp_proxy_ms; });
negIncomplete('summary.longtask_max_ms.max 缺失', (j) => { delete j.interactions[0].summary.longtask_max_ms.max; });
negIncomplete('coverage 缺失', (j) => { delete j.interactions[0].coverage; });
negIncomplete('target NOT_MEASURED', (j) => { j.targets['JOBS-B-INP'].status = 'NOT_MEASURED'; j.verdict.status = 'NOT_MEASURED'; });
// baseline-like: all NOT_MET with 19/20 on one interaction is incomplete (not valid evidence)
{
  const j = makeEvidence({ verdicts: IDS.map(() => 'NOT_MET'), target: 'NOT_MET' }); j.interactions[0].n_valid = 19; j.interactions[0].coverage.samples_with_interaction_id = 19;
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_status === 'failed' && a.evidence_validation_state === 'measurement_incomplete' && a.target_verdict === 'NOT_MET', '负向：target NOT_MET 但 load-more 19/20 → evidence validation FAIL（target 仍 NOT_MET；valid != target met）');
}

// ---------- negative: producer_failed ----------
function negProducer(name, mut) {
  const j = makeEvidence(); mut(j);
  const a = analyzeJobsInpEvidence(j);
  ok(a.evidence_validation_status === 'failed' && a.states.producer_failed === true, `负向 ${name} → producer_failed（failed）`, `state=${a.evidence_validation_state}; reasons=${[...a.producer_failed_reasons, ...a.structure_errors].slice(0, 2).join(' | ')}`);
  ok(hasFail(j), `负向 ${name} → deriveEvidenceSummary 有 fail issue`, failCodes(j).slice(0, 3).join(','));
}
negProducer('producer exit_code=1', (j) => { j.exit_code = 1; });
negProducer('producer status=failed', (j) => { j.status = 'failed'; });
negProducer('errors 非空', (j) => { j.errors = ['fatal:boom']; });
negProducer('interactions 缺失', (j) => { delete j.interactions; });
negProducer('interactions 为空数组', (j) => { j.interactions = []; });
negProducer('verdict.interactions_passed 与明细矛盾', (j) => { j.verdict.interactions_passed = 3; });
negProducer('n_interactions 与明细矛盾', (j) => { j.n_interactions = 4; });
negProducer('targets.status=PASS 但 interactions 全 NOT_MET', (j) => { j.targets['JOBS-B-INP'].status = 'PASS'; });
negProducer('targets["JOBS-B-INP"] 缺失', (j) => { delete j.targets; });
negProducer('interactions 元素不是对象', (j) => { j.interactions[0] = null; });

// ---------- R6 historical evidence: load-more 19/20 => measurement_incomplete under R7 rule ----------
{
  const p = 'docs/audit/frontend-jobs-inp-round6-after.json';
  if (fs.existsSync(p)) {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const a = analyzeJobsInpEvidence(j);
    ok(a.target_verdict === 'NOT_MET' && a.evidence_validation_status === 'failed' && a.evidence_validation_state === 'measurement_incomplete', 'R6 历史 after 在 R7 规则下：target NOT_MET + load-more 19/20 → measurement_incomplete FAIL（不是 valid）', `state=${a.evidence_validation_state}; ${a.incomplete_reasons[0] || ''}`);
  }
}

console.log(`\nround7-jobs-inp-adapter-selftest: passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
