#!/usr/bin/env node
/**
 * Round6 EVIDENCE-QUALITY-06 selftest for audit assertion_records independent recomputation.
 * - With assertion_records: totals/passed/failed MUST be derived from records; declared counters/assertion_summary/
 *   failures/exit_code mismatches and malformed/duplicate records must FAIL; no "total-not-derivable" warning.
 * - Without records (Round5 historical evidence): old behavior retained (warning, no fail).
 */
import fs from 'node:fs';
import { deriveEvidenceSummary } from '../lib/evidence-common.mjs';

const SCHEMA = 'data2x.assertion-records/v1';
let pass = 0, fail = 0;
function ok(cond, name, detail = '') { if (cond) { pass += 1; console.log(`PASS ${name}${detail ? ' — ' + detail : ''}`); } else { fail += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); } }

function makeRecords() {
  const base = [
    { id: 'route|1440x900|/jobs|h1-present', scenario: 'route', viewport: '1440x900', route: '/jobs', page: '/jobs', check: 'h1-present', title: 'h1 exists', ok: true, observed: 'Jobs', expected: 'non-empty h1', message: null },
    { id: 'route|1440x900|/jobs|nav-links-count', scenario: 'route', viewport: '1440x900', route: '/jobs', page: '/jobs', check: 'nav-links-count', title: 'nav links', ok: true, observed: 5, expected: 5, message: null },
    { id: 'http-gate|1440x900|/jobs|http-5xx-GET-api-jobs-500', scenario: 'http-gate', viewport: '1440x900', route: '/jobs', page: '/jobs', check: 'http-5xx-GET-api-jobs-500', title: 'unexpected HTTP 500', ok: true, observed: [], expected: [], message: null },
  ];
  return base;
}
function summarize(records) {
  const failMsgs = records.filter((r) => r && r.ok === false).map((r) => r.message);
  const byScenario = {}, byViewport = {};
  let passed = 0, failed = 0; const ids = new Map();
  for (const r of records) {
    if (r.ok === true) passed++; else if (r.ok === false) failed++;
    if (r.id) ids.set(r.id, (ids.get(r.id) || 0) + 1);
    for (const [bucket, key] of [[byScenario, r.scenario], [byViewport, r.viewport]]) {
      if (!bucket[key]) bucket[key] = { total: 0, passed: 0, failed: 0 };
      bucket[key].total++; if (r.ok === true) bucket[key].passed++; else if (r.ok === false) bucket[key].failed++;
    }
  }
  const duplicate_ids = [...ids.entries()].filter(([, c]) => c > 1).map(([id]) => id).sort();
  return { total: records.length, passed, failed, ok: failed === 0 && records.length === passed, unique_ids: ids.size, duplicate_ids, by_scenario: byScenario, by_viewport: byViewport, failMsgs };
}
function makeAudit(records = makeRecords(), over = {}) {
  const s = summarize(records);
  const viewports = [{ name: '1440x900', routes: [{ path: '/jobs' }, { path: '/runs' }] }];
  return {
    audit_schema: 'data2x.frontend-audit/v2',
    assertion_records_schema: SCHEMA,
    assertion_records: records,
    assertion_summary: { schema: SCHEMA, total: s.total, passed: s.passed, failed: s.failed, ok: s.ok, unique_ids: s.unique_ids, duplicate_ids: s.duplicate_ids, by_scenario: s.by_scenario, by_viewport: s.by_viewport },
    total: s.total, passed: s.passed, failed: s.failed, failures: s.failMsgs, exit_code: s.failed > 0 ? 1 : 0,
    warnings: [], viewports, screenshots: [], auth: { steps: [] },
    summary: { total: s.total, passed: s.passed, failed: s.failed, ok: s.ok, warnings: 0, viewports: 1, route_checks: 2, auth_steps: 0, screenshots: 0, source_stable: true, served_stable: true },
    source_stable: true, served_stable: true,
    ...over,
  };
}
const failsOf = (j) => deriveEvidenceSummary(j, 'audit').issues.filter((i) => i.severity === 'fail').map((i) => i.code);

// positive: 3 records, all pass
{
  const j = makeAudit();
  const d = deriveEvidenceSummary(j, 'audit');
  ok(d.issues.filter((i) => i.severity === 'fail').length === 0, '正向：3 pass records 独立重算无 fail', d.issues.filter((i) => i.severity === 'fail').map((i) => i.code).join(','));
  ok(d.summary.total === 3 && d.summary.passed === 3 && d.summary.failed === 0, '正向：total/passed/failed=3/3/0 来自 records', JSON.stringify({ total: d.summary.total, passed: d.summary.passed, failed: d.summary.failed }));
  ok(!d.issues.some((i) => i.code === 'audit:total-not-derivable'), '正向：records 存在时不再出现 total-not-derivable warning');
}
// positive: one failed record (exit=1, failures=[message]) must be accepted and computed failed=1
{
  const records = makeRecords();
  records[1].ok = false; records[1].message = 'nav links mismatch: expected 5 got 4'; records[1].observed = 4;
  const j = makeAudit(records);
  const d = deriveEvidenceSummary(j, 'audit');
  ok(d.issues.filter((i) => i.severity === 'fail').length === 0, '正向：1 failed record（exit=1/failures 一致）无 fail', d.issues.filter((i) => i.severity === 'fail').map((i) => i.code).join(','));
  ok(d.summary.failed === 1 && d.summary.passed === 2, '正向：failed=1/passed=2 从 records 重算', JSON.stringify(d.summary));
}
// negative mutations
function neg(name, mutate, pred) {
  const j = makeAudit(); mutate(j);
  const d = deriveEvidenceSummary(j, 'audit');
  const codes = d.issues.filter((i) => i.severity === 'fail').map((i) => i.code);
  ok(codes.some(pred), `负向：${name}`, codes.slice(0, 6).join(', '));
}
neg('top-level total 篡改（records 3，total 4）', (j) => { j.total = 4; }, (c) => c === 'audit:top-total-vs-records');
neg('summary.passed 篡改', (j) => { j.summary.passed = 2; }, (c) => c === 'audit:summary-passed-vs-records');
neg('assertion_summary.failed 篡改', (j) => { j.assertion_summary.failed = 1; }, (c) => c === 'audit:assertion-summary-failed');
neg('翻转一条 record ok→false 但计数未更新', (j) => { j.assertion_records[0].ok = false; j.assertion_records[0].message = 'flipped'; }, (c) => c === 'audit:top-failed-vs-records' || c === 'audit:summary-failed-vs-records' || c === 'audit:failures-vs-records');
neg('重复 assertion id', (j) => { j.assertion_records[1].id = j.assertion_records[0].id; }, (c) => c === 'audit:assertion-record-duplicates' || c === 'audit:assertion-summary-duplicate-ids');
neg('缺 observed', (j) => { delete j.assertion_records[0].observed; }, (c) => c === 'audit:assertion-record-observed');
neg('缺 expected', (j) => { delete j.assertion_records[0].expected; }, (c) => c === 'audit:assertion-record-expected');
neg('ok 非 boolean', (j) => { j.assertion_records[0].ok = 'true'; }, (c) => c === 'audit:assertion-record-ok' || c === 'audit:assertion-records-unknown-ok');
neg('failures 与 failed records.message 不一致', (j) => { j.failures = ['different']; j.assertion_records[0].ok = false; j.assertion_records[0].message = 'real failure'; }, (c) => c === 'audit:failures-vs-records' || c === 'audit:failed-vs-failures');
neg('failures 内容不一致但计数/exit 一致', (j) => {
  const recs = j.assertion_records; recs[0].ok = false; recs[0].message = 'real failure';
  const s = summarize(recs);
  j.failed = s.failed; j.passed = s.passed; j.failures = ['different']; j.exit_code = 1;
  j.summary = { ...j.summary, failed: s.failed, passed: s.passed, ok: s.ok };
  j.assertion_summary = { ...j.assertion_summary, total: s.total, passed: s.passed, failed: s.failed, ok: s.ok, unique_ids: s.unique_ids, duplicate_ids: s.duplicate_ids, by_scenario: s.by_scenario, by_viewport: s.by_viewport };
}, (c) => c === 'audit:failures-vs-records' || c === 'audit:failed-vs-failures');
neg('assertion_records_schema 错', (j) => { j.assertion_records_schema = 'wrong/v0'; }, (c) => c === 'audit:assertion-records-schema');
neg('exit_code 与 failed>0 矛盾', (j) => { j.assertion_records[0].ok = false; j.assertion_records[0].message = 'x'; j.failures = ['x']; j.failed = 1; j.passed = 2; j.summary = { ...j.summary, failed: 1, passed: 2, ok: false }; j.assertion_summary = summarize(j.assertion_records); j.exit_code = 0; }, (c) => c === 'audit:exit-code');
neg('id 非稳定派生', (j) => { j.assertion_records[0].id = 'arbitrary-id'; }, (c) => c === 'audit:assertion-record-id');
neg('assertion_summary 缺失', (j) => { delete j.assertion_summary; }, (c) => c === 'audit:assertion-summary-missing');

// legacy Round5 evidence without records: must keep old warning and no fail (backward compatible)
{
  const old = { audit_schema: 'data2x.frontend-audit/v2', total: 5, passed: 5, failed: 0, failures: [], warnings: [], exit_code: 0, viewports: [], screenshots: [], auth: { steps: [] }, http: { totals: {} }, summary: { total: 5, passed: 5, failed: 0, ok: true, warnings: 0, viewports: 0, route_checks: 0, auth_steps: 0, screenshots: 0 } };
  const d = deriveEvidenceSummary(old, 'audit');
  ok(d.issues.some((i) => i.severity === 'warn' && i.code === 'audit:total-not-derivable'), '兼容：无 records 的 Round5 旧 audit 保留 total-not-derivable warning');
  ok(d.issues.filter((i) => i.severity === 'fail').length === 0, '兼容：无 records 的 Round5 旧 audit 不 fail');
}

console.log(`\nround6-audit-records-selftest: passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
