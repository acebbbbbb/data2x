#!/usr/bin/env node
/**
 * Round6 EVIDENCE-QUALITY-06 selftest: structured mock_composition_manifest validation.
 * - Valid structured manifest + matching mock_signals -> no "mock-signals-spec-only" warning, composition-consistent pass.
 * - Invalid/missing structure still yields fail or (without manifest) the original spec-only warning — never silent pass.
 */
import { validateMockSignals } from '../round6_mock_signals.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, detail = '') => { if (cond) { pass++; console.log(`PASS ${name}${detail ? ' — ' + detail : ''}`); } else { fail++; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); } };
const cats = [{ category: 'page_route', detail: 'page.route /api/auth/me for LOCK-06' }, { category: 'mocked_data', detail: 'synthetic auth user for LOCK-06' }];
const real = [{ component: '真实 QA 18877 页面/IndexedDB 租约', detail: 'real page + IndexedDB lease flow' }];
const base = () => ({
  data_source: 'mixed', data_source_note: 'real QA page + LOCK-06 page.route mock',
  mock_signals: { data_source: 'mixed', categories: cats.map((c) => ({ ...c, evidence: 'structured' })), real_components: real.map((r) => ({ ...r })), composition_note: 'mixed LOCK-06 auth mock only' },
  mock_composition_manifest: {
    schema: 'data2x.mock-composition/v1', data_source: 'mixed', categories: cats.map((c) => ({ ...c })), real_components: real.map((r) => ({ ...r })),
    endpoints: [
      { endpoint: '/api/auth/me', source: 'mock', mechanism: 'page.route', detail: 'LOCK-06 双用户模拟' },
      { endpoint: '/api/jobs/groups', source: 'real', mechanism: 'QA read-only', detail: '真实 QA SQLite 只读' },
    ],
    fixtures: [{ fixture: 'LOCK-06 synthetic auth user', source: 'mock', detail: 'page.route' }],
    note: 'mixed：真实 QA 页面/IDB 租约 + LOCK-06 auth endpoint mock', provenance: 'owner raw mock signal (draft_concurrency)', evidence_refs: ['/api/auth/me', 'LOCK-06'],
  },
});
const codes = (j) => validateMockSignals(j).map((i) => `${i.severity}:${i.code}`);
const hasFail = (j) => validateMockSignals(j).some((i) => i.severity === 'fail');

// positive
{
  const j = base(); const cs = codes(j);
  ok(!hasFail(j), '正向：valid structured composition manifest 无 fail', cs.filter((x) => x.startsWith('fail')).join(','));
  ok(!cs.includes('warn:mock-signals-spec-only'), '正向：valid structured manifest 不再出现 spec-only warning');
  ok(cs.includes('pass:composition-consistent'), '正向：出现 composition-consistent pass（不是删 warning，而是结构化校验）');
}
// negative mutations
const neg = (name, mut, code) => { const j = base(); mut(j); const cs = codes(j); ok(cs.some((x) => x.startsWith('fail:') && (x.endsWith(':' + code) || x === 'fail:' + code)), `负向：${name}`, cs.filter((x) => x.startsWith('fail:')).slice(0, 4).join(', ')); };
neg('缺 endpoints', (j) => { delete j.mock_composition_manifest.endpoints; }, 'composition-endpoints-missing');
neg('schema 错', (j) => { j.mock_composition_manifest.schema = 'x/v0'; }, 'composition-schema');
neg('data_source 不一致', (j) => { j.mock_composition_manifest.data_source = 'real'; }, 'composition-data-source');
neg('mixed 缺 real_components', (j) => { j.mock_composition_manifest.real_components = []; j.mock_signals.real_components = []; }, 'composition-mixed-missing-real');
neg('mixed endpoints 无 real 来源', (j) => { j.mock_composition_manifest.endpoints = j.mock_composition_manifest.endpoints.filter((e) => e.source === 'mock'); }, 'composition-mixed-endpoints');
neg('composition categories 与 mock_signals 不一致', (j) => { j.mock_signals.categories.push({ category: 'mock_delay', detail: 'undeclared' }); }, 'composition-signals-not-in-composition');
neg('非法 mock category', (j) => { j.mock_composition_manifest.categories[0].category = 'some_magic'; }, 'composition-category-value');
neg('缺 provenance', (j) => { delete j.mock_composition_manifest.provenance; }, 'composition-provenance-missing');
neg('缺 note', (j) => { delete j.mock_composition_manifest.note; }, 'composition-note-missing');
neg('real 带 mock endpoint', (j) => { j.data_source = 'real'; j.mock_signals = { data_source: 'real', categories: [], real_components: real.map((r) => ({ ...r })) }; j.mock_composition_manifest.data_source = 'real'; j.mock_composition_manifest.categories = []; j.mock_composition_manifest.real_components = real.map((r) => ({ ...r })); j.mock_composition_manifest.endpoints = [{ endpoint: '/api/auth/me', source: 'mock', detail: 'mock' }]; }, 'composition-real-has-mock-endpoint');
// no manifest: spec-only warning must be retained (not silently passed)
{
  const j = base(); delete j.mock_composition_manifest; j.data_source_note = 'real QA page + LOCK-06 auth substitute'; j.mock_signals.composition_note = 'structured composition'; const cs = codes(j);
  ok(!hasFail(j) && cs.includes('warn:mock-signals-spec-only'), '无 manifest：仍保留 spec-only warning（不删 warning 冒充 pass）', cs.join(','));
}
// mismatched mock_signals categories without manifest still fail
{
  const j = { data_source: 'mixed', mock_signals: { data_source: 'mixed', categories: [{ category: 'page_route', detail: 'x' }], real_components: [] }, data_source_note: 'x' }; const cs = codes(j);
  ok(cs.includes('fail:mixed-missing-real'), '无 manifest：mixed 缺 real_components 仍 fail', cs.join(','));
}

console.log(`\nround6-mock-composition-selftest: passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
