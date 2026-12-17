#!/usr/bin/env node
/**
 * Round4 EVIDENCE 自测（严格模式 + legacy 回归）。
 *
 * 在系统临时目录创建一个独立 mini git 仓库，完整走一遍：
 *   code commit A → runner（真实命令 exit_code/started/finished/command + 源码 state）
 *   → evidence commit B → manifest draft → build_round4_report（自动报告 + claims）
 *   → manifest final（report hash + claims）→ delivery commit C → strict checker PASS
 * 然后在同一临时仓库上构造负向 manifest（不破坏基线）验证：
 *   evidence_head 缺失 / exit_code 缺失 / summary 不一致 / stale(源码变化) / data_source 缺失 /
 *   blocked 伪装 passed / evidence_all_exit_zero 自称与真实不符 / declared_only 缺失 /
 *   report 被篡改 / runlog 被篡改 / environment_id 不一致。
 * 另验证主仓库 round3/round2 legacy manifest 仍可被同一 checker 检查（不回归）。
 *
 * 用法：node scripts/__tests__/round4-evidence-selftest.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.resolve(HERE, '../..');
const NODE = process.execPath;
let passed = 0;
let failed = 0;
const results = [];
function ok(cond, name, extra = '') {
  if (cond) {
    passed += 1;
    results.push(`PASS ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    failed += 1;
    results.push(`FAIL ${name}${extra ? ' — ' + extra : ''}`);
  }
}
function write(root, rel, content) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}
function git(root, argv) {
  return execFileSync('git', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function runScript(scriptRel, args, { root = MAIN, timeout = 300000 } = {}) {
  const env = { ...process.env, DATA2X_EVIDENCE_ROOT: root };
  const r = spawnSync(NODE, [path.join(MAIN, scriptRel), ...args], { cwd: MAIN, env, encoding: 'utf8', timeout, maxBuffer: 128 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', signal: r.signal, error: r.error };
}
function readJson(abs) {
  return JSON.parse(readFileSync(abs, 'utf8'));
}
let checkerMod = null;
async function getChecker() {
  if (!checkerMod) {
    const m = await import(pathToFileURL(path.join(MAIN, 'scripts/round4_check_impl.mjs')).href);
    const c = await import(pathToFileURL(path.join(MAIN, 'scripts/lib/evidence-common.mjs')).href);
    checkerMod = { run: m.runRound4Check, clear: c.clearGitTryCache };
  }
  return checkerMod;
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'd2x-round4-selftest-'));
let cleanup = true;
let legacyWt = null;
const tStart = Date.now();
const mark = (label) => console.error(`[selftest +${((Date.now() - tStart) / 1000).toFixed(1)}s] ${label}`);
try {
  // ---------- 0. 构造 mini git 仓库 ----------
  write(tmp, '.gitignore', 'data/_testtmp/\nnode_modules/\n');
  const fixtureGen = `// round4 selftest evidence generator (lives in temp repo; committed at code_head)
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { collectSourceState } from ${JSON.stringify(pathToFileURL(path.join(MAIN, 'scripts/lib/evidence-common.mjs')).href)};
const args = Object.fromEntries(process.argv.slice(2).map((x) => { const m = x.match(/^--([^=]+)=(.*)$/); return m ? [m[1], m[2]] : [x, true]; }));
const key = args.key; const out = args.out; const kind = args.kind;
const src = collectSourceState({ cwd: process.cwd(), exclude: ['docs/audit'] });
const env = { node: process.version, npm: '11.0.0', playwright: { version: '1.66.0' }, browser: { name: 'Microsoft Edge (Playwright Chromium)', version: '159.0.0' }, os: { platform: process.platform, release: '10.0.0', arch: process.arch }, timezone: 'Asia/Shanghai', locale: 'zh-CN' };
const base = { generatedAt: new Date().toISOString(), git_head: src.git_head, git_branch: src.git_branch, worktree_clean: src.worktree_clean, source_state: src.source_state, source_stable: true, git_diff_binary_sha256: src.git_diff_binary_sha256, git_diff_bytes: src.git_diff_bytes, untracked_manifest_sha256: src.untracked_manifest_sha256, tracked_changed_files: src.tracked_changed_files, untracked_files: src.untracked_files, source_fingerprint_sha256: src.source_fingerprint_sha256, source: src, environment: env, exit_code: 0, failures: [] };
let j;
if (kind === 'unit_tests') {
  j = { audit_schema: 'data2x.fixture.unit/v1', ...base, total: 3, passed: 3, failed: 0, results: [{ id: 'u1', ok: true }, { id: 'u2', ok: true }, { id: 'u3', ok: true }], warnings: ['fixture warning: mock unit run'], mocked: true, summary: { total: 3, passed: 3, failed: 0, warnings: 1, extra_declared: 42 } };
} else {
  j = { audit_schema: 'data2x.fixture.e2e/v1', ...base, total: 2, passed: 2, failed: 0, checks: [{ id: 'e1', ok: true }, { id: 'e2', ok: true }], warnings: [], summary: { total: 2, passed: 2, failed: 0, warnings: 0 } };
}
mkdirSync(path.dirname(path.join(process.cwd(), out)), { recursive: true });
writeFileSync(path.join(process.cwd(), out), JSON.stringify(j, null, 2) + '\\n');
console.log('fixture evidence ' + key + ' written ' + out);
`;
  write(tmp, 'scripts/gen-evidence.mjs', fixtureGen);
  write(tmp, 'web/src/components/jobs/JobForm.vue', Array.from({ length: 10 }, (_, i) => `// baseline line ${i + 1}`).join('\n') + '\n');
  write(tmp, 'web/src/lib/jobsList.ts', 'export const baseline = 1;\n');
  write(tmp, 'tests/a.test.ts', '// baseline test a\n');
  write(tmp, 'tests/b.test.ts', '// baseline test b\n');
  write(tmp, 'docs/audit/tracked-note.md', 'baseline tracked audit note\n');
  git(tmp, ['init', '-q']);
  git(tmp, ['config', 'user.email', 'selftest@example.invalid']);
  git(tmp, ['config', 'user.name', 'round4-selftest']);
  git(tmp, ['config', 'core.autocrlf', 'false']);
  git(tmp, ['add', '-A']);
  git(tmp, ['commit', '-q', '-m', 'baseline (round3-like)']);
  const baselineHead = git(tmp, ['rev-parse', 'HEAD']);

  // code commit A：修改源码/测试（形成 baseline→current 行数差）
  write(tmp, 'web/src/components/jobs/JobForm.vue', Array.from({ length: 20 }, (_, i) => `// current line ${i + 1}`).join('\n') + '\n');
  write(tmp, 'web/src/lib/jobsList.ts', 'export const current = 1;\nexport const more = 2;\n');
  write(tmp, 'tests/a.test.ts', '// current test a\n// extra\n');
  write(tmp, 'tests/b.test.ts', '// current test b\n// extra1\n// extra2\n');
  git(tmp, ['add', '-A']);
  git(tmp, ['commit', '-q', '-m', 'round4 code commit']);
  const codeHead = git(tmp, ['rev-parse', 'HEAD']);

  // 截图 + perf comparison（docs/audit 输出；在执行证据前/后都可被排除）
  write(tmp, 'docs/audit/frontend-screenshots-round4-final/1440-jobs.png', 'PNG-ish-bytes-1');
  write(tmp, 'docs/audit/frontend-screenshots-round4-final/390-jobs.png', 'PNG-ish-bytes-2');
  write(tmp, 'docs/audit/frontend-perf-round4-comparison.json', JSON.stringify({
    audit_schema: 'data2x.frontend-perf-round4-comparison/v1',
    flags: { same_browser: true, same_rendering: true },
    comparable_note: 'selftest comparison: baseline/after absolute values shown',
    rows: [{
      id: 'jobs-list', title: 'Jobs list', viewport: { name: '1440x900' }, data_source: { kind: 'mixed' },
      phases: { load: { baseline: { n: 3, median: 500, p95: 600, max: 650 }, after: { n: 3, median: 200, p95: 250, max: 260 }, median: { baseline: 500, after: 200, delta: -300, change_pct: -60 } } },
      metrics: { api_count_median: { baseline: 4, after: 2, median: { baseline: 4, after: 2, delta: -2, change_pct: -50 } } },
      notes: 'selftest fixture row',
    }],
    limitations: ['selftest synthetic numbers, not real performance evidence'],
  }, null, 2) + '\n');

  // round4 spec（放在 docs/audit；docs/audit 整体排除）
  const spec = {
    spec_schema: 'data2x.frontend-evidence-spec/v2',
    strict: true,
    round: 'round4',
    task: 'round4 selftest (mini repo)',
    repo: 'selftest/data2x',
    branch: 'main',
    code_head: null,
    evidence_head: null,
    baseline_head: baselineHead,
    baseline_files: ['web/src/components/jobs/JobForm.vue', 'web/src/lib/jobsList.ts', 'tests/a.test.ts', 'tests/b.test.ts', 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md'],
    evidence: [
      { key: 'unit', file: 'docs/audit/frontend-unit-round4-final.json', kind: 'unit_tests', data_source: 'mock', data_source_note: 'selftest fixture uses synthetic/mock unit results', run: { argv: ['node', 'scripts/gen-evidence.mjs', '--key=unit', '--out=docs/audit/frontend-unit-round4-final.json', '--kind=unit_tests'], timeout_ms: 60000 } },
      { key: 'e2e', file: 'docs/audit/frontend-e2e-round4-final.json', kind: 'e2e', data_source: 'real', data_source_note: 'selftest fixture: real process, no recorded mocks', run: { argv: ['node', 'scripts/gen-evidence.mjs', '--key=e2e', '--out=docs/audit/frontend-e2e-round4-final.json', '--kind=e2e'], timeout_ms: 60000 } },
      { key: 'doris', file: 'docs/audit/frontend-doris-round4-final.json', kind: 'doris', data_source: 'real', data_source_note: 'Doris QA unavailable in selftest', run: { blocked: { reason: 'Doris QA unreachable in selftest environment', next_action: 'restore reachable Doris QA then rerun scripts/doris probe' } } },
    ],
    screenshots: [{ key: 'routes', dir: 'docs/audit/frontend-screenshots-round4-final', recursive: true }],
    source_files: ['web/src/components/jobs/JobForm.vue', 'web/src/lib/jobsList.ts', 'scripts/gen-evidence.mjs', 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md'],
    test_files: ['tests/a.test.ts', 'tests/b.test.ts'],
    extra_artifacts: [{ key: 'perf_comparison', file: 'docs/audit/frontend-perf-round4-comparison.json' }],
    report: { file: 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md', claims: [], claims_file: 'docs/audit/frontend-round4-report-claims.json' },
    report_sections: {
      completed: 'SELFTEST completed narrative（自动证据状态见上表）。',
      incomplete: 'SELFTEST incomplete narrative：Doris blocked（QA 不可达）。',
      jobs: 'SELFTEST Jobs pagination design narrative.',
      runs: 'SELFTEST Runs virtual list narrative.',
      jobform: 'SELFTEST JobForm split narrative.',
      doris: 'SELFTEST Doris BLOCKED narrative：真实 Doris 不可达，未验证，不视为通过。',
      perf: 'SELFTEST perf narrative（前后绝对值见自动表）。',
      test_details: 'SELFTEST test details narrative.',
      data_sources: 'SELFTEST data source narrative.',
      risks: 'SELFTEST risks narrative.',
      next_round: 'SELFTEST next round narrative.',
    },
    ci: { status: 'external_blocked', workflow_in_main: false, actions_run: null, actions_url: null, workflow_file_pending: null, note: 'selftest: CI not configured / not run' },
    verification: { classifications: {}, real_environment_verified: false, not_verified: ['真实 Doris（selftest 不可达）', '真实硬件 GPU（selftest 无）'], external_evidence: [] },
    open_items: ['GitHub Actions workflow 未进 main / 未运行（selftest 外部阻塞）', 'Doris QA 不可达 → BLOCKED（后续：恢复 QA 后重跑）', '真实环境未验证（Doris/GPU 等）'],
  };
  const specRel = 'docs/audit/round4-evidence-spec.json';
  write(tmp, specRel, JSON.stringify(spec, null, 2) + '\n');

  // ---------- 1. runner ----------
  mark('runner start');
  const r1 = runScript('scripts/round4_run_evidence.mjs', [`--spec=${specRel}`], { root: tmp });
  mark('runner done');
  ok(r1.status === 0, 'runner: exit 0（passed + blocked，无 failed）', `status=${r1.status}${r1.status !== 0 ? '\nSTDERR:\n' + r1.stderr.slice(-1200) + '\nSTDOUT:\n' + r1.stdout.slice(-1200) : ''}`);
  const runlogRel = 'docs/audit/frontend-evidence-runlog-round4.json';
  ok(existsSync(path.join(tmp, runlogRel)), 'runner: 写出 runlog');
  if (existsSync(path.join(tmp, runlogRel))) {
    const rl = readJson(path.join(tmp, runlogRel));
    ok(rl.runlog_schema === 'data2x.round4-runlog/v1', 'runner: runlog schema');
    ok(rl.code_head === codeHead, 'runner: runlog.code_head == code commit A', `${rl.code_head}`);
    ok(rl.worktree_clean === true && rl.source_stable === true, 'runner: clean worktree + source_stable', `clean=${rl.worktree_clean} stable=${rl.source_stable}`);
    const byKey = Object.fromEntries(rl.runs.map((r) => [r.key, r]));
    ok(byKey.unit && byKey.unit.status === 'passed' && byKey.unit.exit_code === 0, 'runner: unit passed exit_code=0');
    ok(byKey.e2e && byKey.e2e.status === 'passed' && byKey.e2e.exit_code === 0, 'runner: e2e passed exit_code=0');
    ok(byKey.doris && byKey.doris.status === 'blocked' && byKey.doris.exit_code === null && !!byKey.doris.reason && !!byKey.doris.next_action, 'runner: doris blocked + exit_code=null + reason + next_action');
    ok(!!byKey.unit.started_at && !!byKey.unit.finished_at && Array.isArray(byKey.unit.command_argv), 'runner: started/finished/command recorded');
    ok(Object.values(byKey).every((r) => r.exit_code === null || Number.isInteger(r.exit_code)), 'runner: 真实整数 exit_code 或 blocked/skipped null');
    ok(existsSync(path.join(tmp, 'docs/audit/frontend-doris-round4-final.json')), 'runner: blocked 无脚本时写出最小 blocked evidence（不伪造 passed）');
    const dorisJ = readJson(path.join(tmp, 'docs/audit/frontend-doris-round4-final.json'));
    ok(dorisJ.status === 'blocked' && !('passed' in dorisJ) && !('summary' in dorisJ), 'runner: blocked evidence JSON 无 passed/summary 伪造');
  }

  // ---------- 2. 提交证据 → evidence commit B ----------
  git(tmp, ['add', '-A']);
  git(tmp, ['commit', '-q', '-m', 'round4 evidence commit']);
  const evidenceHead = git(tmp, ['rev-parse', 'HEAD']);
  mark('evidence commit B done');

  // ---------- 3. builder draft（report 尚不存在） ----------
  const manifestRel = 'docs/audit/frontend-remediation-round4-final.json';
  const r2 = runScript('scripts/build_frontend_evidence_manifest.mjs', [`--spec=${specRel}`, `--evidence-head=${evidenceHead}`, `--out=${manifestRel}`], { root: tmp });
  mark('builder draft done');
  ok(r2.status === 0, 'builder draft: exit 0', `status=${r2.status}${r2.status !== 0 ? '\nSTDERR:\n' + r2.stderr.slice(-1500) + '\nSTDOUT:\n' + r2.stdout.slice(-1500) : ''}`);
  const draft = readJson(path.join(tmp, manifestRel));
  ok(draft.manifest_schema === 'data2x.frontend-evidence-manifest/v2' && draft.strict === true && draft.evidence_mode === 'round4-strict', 'builder: v2 strict schema');
  ok(draft.code_head === codeHead && draft.evidence_head === evidenceHead && draft.evidence_head !== draft.code_head, 'builder: code_head/evidence_head 分离且正确');
  ok(draft.source_fingerprint_sha256 === draft.source.source_fingerprint_sha256 && draft.worktree_clean === true && draft.source_stable === true, 'builder: source binding 来自 runlog clean state');
  ok(draft.report === null, 'builder draft: report 缺失时为 null（待报告生成）');
  ok(!('evidence_all_exit_zero' in draft), 'builder: 不自证 evidence_all_exit_zero（由 checker 计算）');
  const unitE = draft.evidence.find((e) => e.key === 'unit');
  const dorisE = draft.evidence.find((e) => e.key === 'doris');
  ok(unitE && unitE.status === 'passed' && unitE.exit_code === 0 && !!unitE.started_at && !!unitE.finished_at && Array.isArray(unitE.command), 'builder: unit run metadata 来自 runlog');
  ok(dorisE && dorisE.status === 'blocked' && dorisE.exit_code === null && dorisE.exit_code !== 0 && !!dorisE.next_action, 'builder: doris blocked exit_code=null（非 0）');
  ok(Array.isArray(unitE.declared_only) && unitE.declared_only.some((d) => d.field === 'extra_declared'), 'builder: declared_only 自动覆盖 extra_declared', JSON.stringify(unitE.declared_only));
  ok(draft.test_files.length === 2 && draft.test_files.every((t) => /^[0-9a-f]{64}$/.test(t.sha256)), 'builder: test_files SHA256 已保存');
  ok(Array.isArray(draft.baseline_line_counts) && draft.baseline_line_counts.find((x) => x.file === 'web/src/components/jobs/JobForm.vue')?.total_lines === 10, 'builder: baseline_line_counts 来自 baseline commit（JobForm=10）');
  ok(draft.source_line_counts.find((x) => x.file === 'web/src/components/jobs/JobForm.vue')?.total_lines === 20, 'builder: current source_line_counts（JobForm=20）');
  const dorisMock = dorisE.mock_signals;
  ok(dorisMock && dorisMock.has_mock === false, 'builder: doris mock_signals 无 mock');

  // ---------- 4. report builder ----------
  const reportRel = 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND4_FINAL_REPORT.md';
  const claimsRel = 'docs/audit/frontend-round4-report-claims.json';
  const r3 = runScript('scripts/build_round4_report.mjs', [`--manifest=${manifestRel}`, `--spec=${specRel}`], { root: tmp });
  mark('report builder done');
  ok(r3.status === 0, 'report builder: exit 0', `status=${r3.status}\nSTDERR:${r3.stderr.slice(-1200)}`);
  ok(existsSync(path.join(tmp, reportRel)) && existsSync(path.join(tmp, claimsRel)), 'report builder: 写出报告 + claims sidecar');
  const reportText = readFileSync(path.join(tmp, reportRel), 'utf8');
  const claimsJson = readJson(path.join(tmp, claimsRel));
  ok(reportText.includes(codeHead) && reportText.includes(evidenceHead), 'report: 包含完整 code_head + evidence_head SHA');
  ok(reportText.includes('BLOCKED') && reportText.includes('Doris QA unreachable in selftest environment'), 'report: 包含 Doris BLOCKED 原因');
  ok(reportText.includes('| baseline median | baseline p95 | baseline max | after median |') && reportText.includes('| 500 | 600 | 650 | 200 | 250 | 260 |'), 'report: 性能对比含前后绝对值（median/p95/max）');
  ok(reportText.includes('`web/src/components/jobs/JobForm.vue` | 20') && reportText.includes('`web/src/components/jobs/JobForm.vue` | 10 | 20 | +10'), 'report: 自动行数表/基线差');
  ok(claimsJson.claims.length >= 3 && claimsJson.claims.every((c) => reportText.includes(c.text)), 'report: claims sidecar 与报告文本一致', `${claimsJson.claims.length} claims`);
  ok(reportText.includes('CI：status=`external_blocked`') && reportText.includes('actions_run=`null`') && reportText.includes('pending 文件存在 ≠ 已进 main / 已运行'), 'report: CI 状态自动生成且不把 pending 文件当成已运行');
  ok(reportText.includes('SELFTEST completed narrative') && reportText.includes('SELFTEST next round narrative'), 'report: 叙述 sections 已嵌入');
  ok(!reportText.includes('DRAFT') && reportText.includes(`| evidence_head（证据 commit） | \`${evidenceHead}\` |`), 'report: 非 draft（evidence_head 为真实 SHA）');

  // ---------- 5. builder final（纳入 report hash + claims） ----------
  const r4 = runScript('scripts/build_frontend_evidence_manifest.mjs', [`--spec=${specRel}`, `--evidence-head=${evidenceHead}`, `--out=${manifestRel}`], { root: tmp });
  mark('builder final done');
  ok(r4.status === 0, 'builder final: exit 0', `status=${r4.status}\nSTDERR:${r4.stderr.slice(-1000)}`);
  const manifest = readJson(path.join(tmp, manifestRel));
  ok(manifest.report && manifest.report.path === reportRel && /^[0-9a-f]{64}$/.test(manifest.report.sha256), 'builder final: report hash/bytes 已绑定');
  ok(manifest.report_claims.length === claimsJson.claims.length && manifest.report_claims.length >= 3, 'builder final: report_claims 来自 sidecar');
  ok(manifest.report_claims_file === claimsRel, 'builder final: report_claims_file 记录');

  // ---------- 6. delivery commit C ----------
  git(tmp, ['add', '-A']);
  git(tmp, ['commit', '-q', '-m', 'round4 report + manifest delivery']);
  const deliveryHead = git(tmp, ['rev-parse', 'HEAD']);
  mark('delivery commit C done');

  // ---------- 7. strict checker（正向） ----------
  const consistencyRel = 'docs/audit/frontend-evidence-consistency-round4-final.json';
  const rc = runScript('scripts/frontend_evidence_consistency.mjs', [`--manifest=${manifestRel}`, `--json=${consistencyRel}`], { root: tmp });
  mark('positive checker done');
  ok(rc.status === 0, 'checker positive: exit 0', `status=${rc.status}\nSTDOUT:\n${rc.stdout.slice(-2500)}\nSTDERR:\n${rc.stderr.slice(-1000)}`);
  let cr = existsSync(path.join(tmp, consistencyRel)) ? readJson(path.join(tmp, consistencyRel)) : null;
  ok(!!cr && cr.ok === true && cr.strict === true, 'checker positive: ok=true strict=true');
  if (cr) {
    ok(cr.failures.length === 0, 'checker positive: failures=0', JSON.stringify(cr.failures.slice(0, 5)));
    ok(cr.stale === false, 'checker positive: stale=false');
    ok(cr.evidence_all_exit_zero === true, 'checker positive: evidence_all_exit_zero=true（blocked 不参与）');
    ok(cr.status_counts.passed === 2 && cr.status_counts.blocked === 1 && cr.status_counts.failed === 0 && cr.status_counts.skipped === 0, 'checker positive: status_counts 2 passed / 1 blocked', JSON.stringify(cr.status_counts));
    ok(cr.evidence_exit_summary.applicable === 2 && cr.evidence_exit_summary.blocked === 1, 'checker positive: applicable/blocked 分开统计');
    ok(cr.checks.some((c) => c.id === 'declared-only:unit:coverage' && c.status === 'pass'), 'checker positive: declared_only coverage pass');
    ok(cr.checks.some((c) => c.id === 'runlog:unit:matches' && c.status === 'pass'), 'checker positive: runlog 执行记录与 manifest 一致');
    ok(cr.checks.some((c) => c.id === 'evidence-head:content' && c.status === 'pass'), 'checker positive: evidence_head 内容校验 pass');
    ok(cr.checks.some((c) => c.id === 'report-claims:line-01:value' && c.status === 'pass'), 'checker positive: report claim 行数校验 pass');
    ok(cr.checks.some((c) => c.id === 'test-files:tests/a.test.ts:match' && c.status === 'pass'), 'checker positive: test_files 校验 pass');
    ok(cr.checks.some((c) => c.id === 'line-baseline:web/src/components/jobs/JobForm.vue:match' && c.status === 'pass'), 'checker positive: baseline 行数校验 pass');
    ok(cr.source_meta && cr.source_meta.git_head === deliveryHead && cr.source_meta.worktree_clean === true, 'checker positive: source_meta 记录 live HEAD/worktree');
  }

  // ---------- 8. negative fixtures（manifest 副本放在 docs/audit，不影响基线） ----------
  mark('negatives start');
  const base = manifest;
  const clone = () => JSON.parse(JSON.stringify(base));
  const neg = async (name, mutate, expectIds, opts = {}) => {
    // Negative 用例在进程内调用同一 strict checker 实现（避免每个用例重复 Node 启动 + 重复 git 查询；git 只读缓存
    // 在非 stale 用例间复用；stale 用例 freshGit 清缓存）。CLI 退出码由 positive / legacy / stale-committed 覆盖。
    const { run, clear } = await getChecker();
    const m = clone();
    mutate(m);
    const rel = `docs/audit/neg-${name}.json`;
    write(tmp, rel, JSON.stringify(m, null, 2) + '\n');
    if (opts.before) opts.before();
    if (opts.freshGit) clear();
    const outRel = `docs/audit/neg-${name}-consistency.json`;
    const olog = console.log;
    const oerr = console.error;
    console.log = () => {};
    console.error = () => {};
    let code;
    try {
      code = run({ ROOT: tmp, args: { manifest: rel, json: outRel } });
    } finally {
      console.log = olog;
      console.error = oerr;
    }
    const outAbs = path.join(tmp, outRel);
    const rep = existsSync(outAbs) ? readJson(outAbs) : null;
    const ids = rep ? rep.failures.map((f) => f.id) : [];
    const missing = expectIds.filter((id) => !ids.includes(id));
    ok(code === 1 && rep && rep.ok === false && missing.length === 0, `negative ${name}: 检出 ${expectIds.join(', ')}`, missing.length ? `missing=${missing.join(',')} actual=${ids.slice(0, 12).join(',')}` : `fails=${ids.length}`);
    if (opts.cleanup) {
      opts.cleanup();
      if (opts.freshGit) clear();
    }
    return rep;
  };

  await neg('evidence-head-missing', (m) => { m.evidence_head = null; m.evidence_head_status = 'pending'; }, ['evidence-head:missing']);
  await neg('evidence-head-pending', (m) => { m.evidence_head = null; m.evidence_head_status = 'pending'; m.evidence_head_note = 'draft'; }, ['evidence-head:missing']);
  await neg('exit-code-missing', (m) => { delete m.evidence.find((e) => e.key === 'e2e').exit_code; }, ['evidence-fields:e2e:exit_code:missing']);
  await neg('summary-mismatch', (m) => { m.evidence.find((e) => e.key === 'unit').summary.passed = 2; }, ['summary:unit:passed']);
  await neg('data-source-missing', (m) => { delete m.evidence.find((e) => e.key === 'unit').data_source; }, ['data-source:unit:missing']);
  await neg('blocked-as-passed', (m) => { const d = m.evidence.find((e) => e.key === 'doris'); d.status = 'passed'; d.exit_code = 0; d.command = ['node', 'scripts/gen-evidence.mjs']; d.summary = { total: 1, passed: 1, failed: 0, warnings: 0 }; d.declared_only = []; }, ['status:doris:json-contradiction']);
  await neg('all-exit-zero-claim', (m) => { m.evidence_all_exit_zero = false; }, ['exit-summary:claim']);
  await neg('all-exit-zero-claim-true', (m) => { m.evidence_all_exit_zero = true; m.evidence.find((e) => e.key === 'unit').exit_code = 1; m.evidence.find((e) => e.key === 'unit').status = 'failed'; }, ['exit-summary:claim', 'status:unit:failed']);
  await neg('declared-only-missing', (m) => { const u = m.evidence.find((e) => e.key === 'unit'); u.declared_only = []; }, ['declared-only:unit:missing']);
  await neg('report-hash-tamper', (m) => { m.report.sha256 = '0'.repeat(64); }, ['report:hash']);
  await neg('report-claim-tamper', (m) => { m.report_claims[0].value += 1; }, ['report-claims:line-01:value']);
  await neg('runlog-tamper', (m) => { m.runlog.sha256 = '0'.repeat(64); }, ['runlog:hash']);
  await neg('env-id-tamper', (m) => { m.evidence.find((e) => e.key === 'e2e').environment_id = 'env-000000000000'; }, ['environment:e2e:id-mismatch']);
  await neg('test-files-missing', (m) => { m.test_files = []; }, ['test-files:missing']);
  await neg('stale-uncommitted-source', (m) => {}, ['stale:reason'], {
    freshGit: true,
    before: () => write(tmp, 'web/src/components/jobs/JobForm.vue', '// changed after evidence\n'),
    cleanup: () => { try { execFileSync('git', ['checkout', '--', 'web/src/components/jobs/JobForm.vue'], { cwd: tmp }); } catch {} },
  });
  // committed source change after delivery commit → stale
  write(tmp, 'web/src/components/jobs/JobForm.vue', '// committed change after evidence\n');
  git(tmp, ['add', '-A']);
  git(tmp, ['commit', '-q', '-m', 'source change after evidence (should be stale)']);
  {
    const outRel = 'docs/audit/neg-stale-committed-consistency.json';
    const r = runScript('scripts/frontend_evidence_consistency.mjs', [`--manifest=${manifestRel}`, `--json=${outRel}`], { root: tmp });
    const rep = existsSync(path.join(tmp, outRel)) ? readJson(path.join(tmp, outRel)) : null;
    const ids = rep ? rep.failures.map((f) => f.id) : [];
    ok(r.status === 1 && rep && rep.stale === true && ids.includes('stale:reason'), 'negative stale-committed: 提交源码变更后检出 stale', `stale=${rep && rep.stale} ids=${ids.slice(0, 6).join(',')}`);
  }
  git(tmp, ['reset', '--hard', '-q', deliveryHead]);
  ok(git(tmp, ['rev-parse', 'HEAD']) === deliveryHead, 'selftest: 临时仓库 reset 回 delivery commit');

  // 正向复测：reset 后 checker 仍 OK
  {
    const outRel = 'docs/audit/consistency-positive-recheck.json';
    const r = runScript('scripts/frontend_evidence_consistency.mjs', [`--manifest=${manifestRel}`, `--json=${outRel}`], { root: tmp });
    ok(r.status === 0, 'checker positive recheck after reset: exit 0', `status=${r.status}\n${r.stdout.slice(-800)}`);
  }

  // ---------- 9. legacy 回归（主仓库 round3 / round2 manifest） ----------
  mark('legacy start');
  // round3：直接在主仓库工作树跑（只读，--no-live-source）。注意：round4 并行 agent 正在修改 round3 manifest
  // 中的源码文件（JobForm/Runs/Jobs/crates 等），旧轮 manifest 的 line-counts 相对 live 文件必然过期——
  // 这是预期的 stale-source 提示，不是 legacy 逻辑回归；断言除 line-counts 外无任何 failure（尤其 evidence hash/
  // summary/report/claims/binding 均须通过）。
  {
    const tmpOut = path.join(tmp, 'legacy-round3.json');
    const r = runScript('scripts/frontend_evidence_consistency.mjs', ['--manifest=docs/audit/frontend-remediation-round3-final.json', `--json=${tmpOut}`, '--no-live-source'], { root: MAIN, timeout: 300000 });
    const j = existsSync(tmpOut) ? readJson(tmpOut) : null;
    const ids = j ? j.failures.map((f) => f.id) : [];
    const nonLine = ids.filter((id) => !id.startsWith('line-counts:'));
    const otherFails = j ? j.checks.filter((c) => c.status === 'fail' && c.group !== 'line-counts').length : -1;
    ok(!!j && nonLine.length === 0 && otherFails === 0, 'legacy round3: 无逻辑回归（除并行 round4 改动造成的 line-counts 过期外 0 failures）', j ? `checks=${j.checks.length} line-count stale=${ids.length} non-line failures=${nonLine.length}${nonLine.length ? ' [' + nonLine.slice(0, 6).join(',') + ']' : ''}` : `status=${r.status}\n${r.stderr.slice(-800)}`);
    mark('legacy round3 done');
  }
  {
    const tmpOut = path.join(tmp, 'legacy-round2.json');
    const r = runScript('scripts/frontend_evidence_consistency.mjs', ['--manifest=docs/audit/frontend-remediation-final.json', `--json=${tmpOut}`, '--no-live-source'], { root: MAIN, timeout: 300000 });
    const j = existsSync(tmpOut) ? readJson(tmpOut) : null;
    const ids = j ? j.failures.map((f) => f.id) : [];
    ok(r.status === 1 && j && j.ok === false && ids.length === 1 && ids[0] === 'summary:performance:performance:summary-warnings-count', 'legacy round2: 仍只检出已知 perf warnings_count 不一致', `ids=${ids.join(',')}`);
    mark('legacy round2 done');
  }

  console.log(results.join('\n'));
  console.log(`\nround4-evidence-selftest: passed=${passed} failed=${failed}`);
  console.log(`temp repo: ${tmp}${cleanup ? '（将删除）' : ''}`);
  process.exitCode = failed ? 1 : 0;
} catch (e) {
  console.error('SELFTEST CRASH:', e && e.stack ? e.stack : e);
  console.error(`temp repo kept for diagnosis: ${tmp}`);
  cleanup = false;
  process.exitCode = 2;
} finally {
  if (typeof legacyWt !== 'undefined' && legacyWt) {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', legacyWt], { cwd: MAIN, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      /* best effort */
    }
  }
  if (cleanup) {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
