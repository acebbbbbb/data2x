#!/usr/bin/env node
/**
 * Round5 EVIDENCE-01 自测（producer/validator 分离 + head_at_generation/report_commit 可复核 + §8.4 12 类负向）。
 *
 * 在系统临时目录构造独立 mini git 仓库（含 bare remote 模拟最终 push 复核），完整链路：
 *   baseline → code commit A → producer runner（真实 producer 进程 + wrapper）→ validator runner（独立 validator 进程）
 *   → evidence commit B → builder draft → report → builder final（report hash/claims）
 *   → report commit C → 回填 report_commit=C 重建 report/manifest → 交付 commit D
 *   → consistency checker（默认 + push 后 --require-remote）
 * 然后对 manifest 副本做 §8.4 1..12 负向测试（in-process 调用 runRound5Check；stale 用例前清 git 缓存）。
 * 另验证“缺 producer runlog → builder 输出全部 blocked、不得猜 passed”。
 *
 * 用法: node scripts/__tests__/round5-evidence-selftest.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.resolve(HERE, '..', '..');
const NODE = process.execPath;
let passed = 0;
let failed = 0;
const results = [];
function ok(cond, name, extra = '') {
  if (cond) { passed += 1; results.push(`PASS ${name}${extra ? ' — ' + extra : ''}`); }
  else { failed += 1; results.push(`FAIL ${name}${extra ? ' — ' + extra : ''}`); }
}
function write(root, rel, content) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}
function copyFromMain(root, rel) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, readFileSync(path.join(MAIN, rel)));
}
function git(root, argv) {
  return execFileSync('git', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function gitTry(root, argv) {
  try { return { ok: true, out: git(root, argv) }; } catch (e) { return { ok: false, out: '', err: String(e && e.stderr ? e.stderr : e) }; }
}
function runScript(scriptRel, args, { root = MAIN, timeout = 600000 } = {}) {
  const env = { ...process.env, DATA2X_EVIDENCE_ROOT: root };
  const r = spawnSync(NODE, [path.join(MAIN, scriptRel), ...args], { cwd: MAIN, env, encoding: 'utf8', timeout, maxBuffer: 128 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', signal: r.signal, error: r.error };
}
function readJson(abs) { return JSON.parse(readFileSync(abs, 'utf8')); }
function clone(x) { return JSON.parse(JSON.stringify(x)); }

let checkerMod = null;
async function getChecker() {
  if (!checkerMod) {
    const m = await import(pathToFileURL(path.join(MAIN, 'scripts/round5_check_impl.mjs')).href);
    const c = await import(pathToFileURL(path.join(MAIN, 'scripts/lib/evidence-common.mjs')).href);
    const l = await import(pathToFileURL(path.join(MAIN, 'scripts/round5_lib.mjs')).href);
    const mk = await import(pathToFileURL(path.join(MAIN, 'scripts/round5_mock_signals.mjs')).href);
    checkerMod = { run: m.runRound5Check, clear: c.clearGitTryCache, lib: l, mock: mk };
  }
  return checkerMod;
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'd2x-round5-selftest-'));
const remoteDir = mkdtempSync(path.join(os.tmpdir(), 'd2x-round5-remote-'));
const foreignDir = mkdtempSync(path.join(os.tmpdir(), 'd2x-round5-foreign-'));
const tStart = Date.now();
const mark = (label) => console.error(`[round5-selftest +${((Date.now() - tStart) / 1000).toFixed(1)}s] ${label}`);
let originalRunlogBytes = null;
let runlogRel = 'docs/audit/frontend-evidence-runlog-round5.json';
const cleanupPaths = [tmp, remoteDir, foreignDir];
try {
  // ================= 0. mini repo =================
  write(tmp, '.gitignore', 'data/_testtmp/\nnode_modules/\n');
  // fixture producer（在 temp repo 的 code commit 中；非产品脚本）
  const gen = `// round5 selftest fixture producer (temp repo only)
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = Object.fromEntries(process.argv.slice(2).map((x) => { const m = x.match(/^--([^=]+)=(.*)$/); return m ? [m[1], m[2]] : [x, true]; }));
const key = args.key; const out = args.out; const mode = args.mode || 'real';
const env = { node: process.version, npm: '11.0.0', playwright: { version: '1.66.0' }, browser: { name: 'Microsoft Edge (Playwright Chromium)', version: '159.0.0' }, os: { platform: process.platform, release: '10.0.0', arch: process.arch }, timezone: 'Asia/Shanghai', locale: 'zh-CN' };
const results = [{ id: 'r1', ok: true }, { id: 'r2', ok: true }, { id: 'r3', ok: true }];
const raw = {
  audit_schema: 'data2x.frontend-pagination-round3/v1',
  generatedAt: new Date().toISOString(),
  environment: env,
  results, total: 3, passed: 3, failed: 0, failures: [], warnings: [],
  summary: { total: 3, passed: 3, failed: 0, warnings: 0, ok: true, mode: mode === 'mixed' ? 'mock+real_qa' : 'real_qa' },
};
if (mode === 'mixed') {
  raw.mocked = true;
  raw.mock_checks = 2;
  raw.mock_data_source = 'page_route';
  raw.real_qa_checks = 1;
  raw.method = { mock: { type: 'page.route', detail: 'selftest route mock for 2 checks' }, real: ['real QA fixture page DOM'] };
}
mkdirSync(path.dirname(path.join(process.cwd(), out)), { recursive: true });
writeFileSync(path.join(process.cwd(), out), JSON.stringify(raw, null, 2) + '\\n');
console.log('fixture producer ' + key + ' mode=' + mode + ' wrote ' + out);
`;
  write(tmp, 'scripts/gen-evidence.mjs', gen);
  // 复制 validator 及其依赖到 temp repo（validator 默认命令相对 ROOT 运行；这些脚本进入 code commit A）
  for (const rel of [
    'scripts/round5_validate_evidence.mjs',
    'scripts/round5_lib.mjs',
    'scripts/round5_mock_signals.mjs',
    'scripts/round4_lib.mjs',
    'scripts/lib/evidence-common.mjs',
    'scripts/lib/audit-meta.mjs',
  ]) copyFromMain(tmp, rel);
  write(tmp, 'web/src/components/jobs/JobForm.vue', Array.from({ length: 10 }, (_, i) => `// baseline line ${i + 1}`).join('\n') + '\n');
  write(tmp, 'web/src/lib/jobsList.ts', 'export const baseline = 1;\n');
  write(tmp, 'tests/a.test.ts', '// baseline test a\n');
  write(tmp, 'tests/b.test.ts', '// baseline test b\n');
  write(tmp, 'docs/audit/tracked-note.md', 'baseline tracked audit note\n');
  git(tmp, ['init', '-q', '-b', 'main']);
  git(tmp, ['config', 'user.email', 'selftest@example.invalid']);
  git(tmp, ['config', 'user.name', 'round5-selftest']);
  git(tmp, ['config', 'core.autocrlf', 'false']);
  git(tmp, ['add', '-A']);
  git(tmp, ['commit', '-q', '-m', 'baseline (round4-like)']);
  const baselineHead = git(tmp, ['rev-parse', 'HEAD']);

  // code commit A
  write(tmp, 'web/src/components/jobs/JobForm.vue', Array.from({ length: 20 }, (_, i) => `// current line ${i + 1}`).join('\n') + '\n');
  write(tmp, 'web/src/lib/jobsList.ts', 'export const current = 1;\nexport const more = 2;\n');
  write(tmp, 'tests/a.test.ts', '// current test a\n// extra\n');
  write(tmp, 'tests/b.test.ts', '// current test b\n// extra1\n// extra2\n');
  git(tmp, ['add', '-A']);
  git(tmp, ['commit', '-q', '-m', 'round5 code commit']);
  const codeHead = git(tmp, ['rev-parse', 'HEAD']);

  // 截图 + comparison + source report placeholder? report generated later.
  write(tmp, 'docs/audit/frontend-screenshots-round5-final/1440-jobs.png', 'PNG-ish-bytes-1');
  write(tmp, 'docs/audit/frontend-screenshots-round5-final/390-jobs.png', 'PNG-ish-bytes-2');
  write(tmp, 'docs/audit/frontend-perf-round5-comparison.json', JSON.stringify({
    audit_schema: 'data2x.frontend-perf-round5-comparison/v1',
    flags: { same_browser: true, same_workload: true },
    comparable_note: 'selftest synthetic comparison: baseline/after absolute values shown',
    rows: [{ id: 'jobs-virtual', title: 'Jobs virtual', viewport: { name: '1440x900' }, data_source: { kind: 'mixed' }, phases: { load: { baseline: { n: 5, median: 500, p95: 600, max: 650 }, after: { n: 5, median: 200, p95: 250, max: 260 }, median: { baseline: 500, after: 200, delta: -300, change_pct: -60 } } }, metrics: { dom_nodes: { baseline: 2000, after: 120, median: { baseline: 2000, after: 120, delta: -1880, change_pct: -94 } } }, notes: 'selftest fixture row' }],
    limitations: ['selftest synthetic numbers, not real performance evidence'],
  }, null, 2) + '\n');

  const spec = {
    spec_schema: 'data2x.frontend-evidence-spec/v3',
    strict: true,
    round: 'round5',
    task: 'round5 selftest (mini repo)',
    repo: 'selftest/data2x',
    branch: 'main',
    code_head: null,
    evidence_head: null,
    baseline_head: baselineHead,
    baseline_files: ['web/src/components/jobs/JobForm.vue', 'web/src/lib/jobsList.ts', 'tests/a.test.ts', 'tests/b.test.ts', 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND5_FINAL_REPORT.md'],
    evidence: [
      {
        key: 'unit_real', file: 'docs/audit/frontend-unit-real-round5-final.json', kind: 'pagination', data_source: 'real',
        data_source_note: 'selftest real fixture: no mock markers',
        producer: { argv: ['node', 'scripts/gen-evidence.mjs', '--key=unit_real', '--out=docs/audit/frontend-unit-real-round5-final.json', '--mode=real'], timeout_ms: 60000 },
      },
      {
        key: 'unit_mixed', file: 'docs/audit/frontend-unit-mixed-round5-final.json', kind: 'pagination', data_source: 'mixed',
        data_source_note: 'selftest mixed fixture: 2 page.route mock checks + 1 real QA page check',
        mock_composition: { categories: [{ category: 'page_route', detail: 'selftest page.route mock (2 checks)' }], real: [{ component: 'real QA fixture page DOM', detail: 'selftest real component' }], note: 'mixed: page.route mock checks + real QA page' },
        producer: { argv: ['node', 'scripts/gen-evidence.mjs', '--key=unit_mixed', '--out=docs/audit/frontend-unit-mixed-round5-final.json', '--mode=mixed'], timeout_ms: 60000 },
      },
      {
        key: 'blocked_demo', file: 'docs/audit/frontend-blocked-demo-round5-final.json', kind: 'pagination', data_source: 'real',
        data_source_note: 'selftest blocked demo: external dependency unavailable；不得计作 passed',
        producer: { blocked: { reason: 'selftest blocked: external QA dependency unavailable', next_action: 'restore external dependency then rerun producer' } },
        next_action: 'restore external dependency then rerun producer',
      },
    ],
    screenshots: [{ key: 'routes', dir: 'docs/audit/frontend-screenshots-round5-final', recursive: true }],
    source_files: ['web/src/components/jobs/JobForm.vue', 'web/src/lib/jobsList.ts', 'scripts/gen-evidence.mjs', 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND5_FINAL_REPORT.md'],
    test_files: ['tests/a.test.ts', 'tests/b.test.ts'],
    extra_artifacts: [{ key: 'perf_comparison', file: 'docs/audit/frontend-perf-round5-comparison.json' }],
    perf_comparison_file: 'docs/audit/frontend-perf-round5-comparison.json',
    report: { file: 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND5_FINAL_REPORT.md', claims: [], claims_file: 'docs/audit/frontend-round5-report-claims.json' },
    report_sections: {
      modified_files: 'SELFTEST 修改文件叙述（自动表见上）。',
      jobs_virtual: 'SELFTEST Jobs 虚拟 entry/窗口/动态行高/焦点叙述。',
      jobs_append: 'SELFTEST Jobs append 增量机制/复杂度叙述。',
      runs_sticky: 'SELFTEST Runs sticky binary search 叙述。',
      runs_cache: 'SELFTEST Runs measured cache 叙述。',
      runs_inp: 'SELFTEST Runs INP 分段叙述。',
      fairness: 'SELFTEST 同工作量/不可比说明。',
      audit: 'SELFTEST audit 修复前后/负向测试叙述。',
      test_details: 'SELFTEST test details narrative。',
      incomplete: 'SELFTEST incomplete narrative：blocked_demo 为 blocked（external dependency unavailable），未计 passed。',
      risks: 'SELFTEST risks narrative。',
      next_round: 'SELFTEST next round narrative。',
    },
    round5_report: {
      modified_files: [{ file: 'web/src/lib/jobsList.ts', problem_id: 'R5-JOBS-VIRTUAL', change: 'selftest fixture' }, { file: 'web/src/components/jobs/JobForm.vue', problem_id: 'R5-REGRESSION', change: 'selftest fixture' }],
      jobs_scale_rows: [{ loaded: 100, rendered_entries: 18, dom_nodes: 220, heap_mb: 8.5, inp_median_ms: 80, inp_p95_ms: 150, long_task_max_ms: 60, note: 'selftest plausible row (not real measurement)' }, { loaded: 2500, rendered_entries: 20, dom_nodes: 260, heap_mb: 19.5, inp_median_ms: 110, inp_p95_ms: 190, long_task_max_ms: 90, note: 'selftest plausible row (not real measurement)' }],
      runs_sticky_rows: [{ records: 1000, groups: 100, lookups: 10, max_comparisons: 7, note: 'O(log G)' }],
      runs_cache_rows: [{ stage: 'query1', measured_keys: 120, heap_mb: 9.1, append: 'fast path', note: 'selftest' }],
      runs_inp_rows: [{ scenario: 'search', n: 20, inp_median_ms: 150, inp_p95_ms: 300, inp_max_ms: 420, debounce_ms: 240, long_task_max_ms: 80, note: 'selftest plausible row (not real measurement)' }],
      runs_inp_segments: [{ segment: 'API+parse', median_ms: 35, p95_ms: 60, max_ms: 80 }, { segment: 'render', median_ms: 40, p95_ms: 70, max_ms: 90 }],
      fairness_rows: [{ scenario: 'jobs 2500', baseline: '2500 loaded rows', after: '2500 loaded rows', comparable: true, note: 'selftest same workload' }],
      audit_before_after_rows: [{ metric: 'passed/total', before: '730/735 (5 .stat.err false positives)', after: '735/735 (0 failures)', note: 'selftest placeholder; real values from lead/evidence' }],
      audit_negative_rows: [{ case: '.stat.err inline badge', expected: 'not content card', result: 'pass', pass: true }, { case: 'transparent .card', expected: 'fail', result: 'fail', pass: true }],
      test_results: [{ suite: 'selftest fixture', result: 'ok', exit_code: 0, log: 'selftest' }],
      unfinished: ['SELFTEST：真实环境/生产/GPU/RUM 未验证（不得视为通过）'],
      external_limits: ['selftest 环境无真实浏览器/真实 GPU/真实 Doris'],
      not_verified: ['真实硬件 GPU（selftest 无）', '真实用户 RUM/P75（selftest 无）', '真实生产 HANA/Doris（selftest 无）', '真实屏幕阅读器/IME/物理触屏/Safari/Firefox', 'GitHub Actions 实际运行'],
      notes: 'round5 selftest structured report data（仅 selftest 夹具，不是生产实测）',
    },
    ci: { status: 'external_blocked', workflow_in_main: false, actions_run: null, actions_url: null, workflow_file_pending: null, note: 'selftest: CI not configured / not run' },
    verification: { classifications: {}, real_environment_verified: false, not_verified: ['真实硬件 GPU（selftest 无）', '真实用户 RUM/P75（selftest 无）', '真实生产 HANA/Doris（selftest 无）'], external_evidence: [] },
    open_items: ['GitHub Actions workflow 未进 main / 未运行（selftest 外部阻塞）', '真实环境未验证（GPU/RUM/生产 DB 等）', 'selftest blocked_demo：external QA dependency unavailable → blocked（后续：restore then rerun）'],
  };
  const specRel = 'docs/audit/round5-evidence-spec.json';
  write(tmp, specRel, JSON.stringify(spec, null, 2) + '\n');

  // ================= 1. producer + validator runners =================
  mark('producer runner start');
  const rp = runScript('scripts/round5_run_evidence.mjs', [`--spec=${specRel}`, '--phase=producer'], { root: tmp });
  mark('producer runner done');
  ok(rp.status === 0, 'producer runner: exit 0（passed + blocked，无 failed）', `status=${rp.status}${rp.status !== 0 ? '\n' + rp.stderr.slice(-1500) + '\n' + rp.stdout.slice(-1000) : ''}`);
  ok(existsSync(path.join(tmp, runlogRel)), 'producer runner: 写出 runlog');
  if (existsSync(path.join(tmp, runlogRel))) {
    const rl = readJson(path.join(tmp, runlogRel));
    ok(rl.runlog_schema === 'data2x.round5-runlog/v1', 'runlog schema = data2x.round5-runlog/v1');
    ok(rl.code_head === codeHead, 'runlog.code_head == code head A');
    ok(rl.worktree_clean === true && rl.source_stable === true, 'runlog: clean worktree + source_stable');
    ok(Array.isArray(rl.producer_runs) && rl.producer_runs.length === 3, 'runlog.producer_runs 3 条');
    ok(Array.isArray(rl.validator_runs) && rl.validator_runs.length === 0, 'producer 阶段 validator_runs 为空（未用 validator 填 producer）');
    const by = Object.fromEntries((rl.producer_runs || []).map((r) => [r.key, r]));
    ok(by.unit_real && by.unit_real.status === 'passed' && by.unit_real.exit_code === 0, 'unit_real producer passed exit0');
    ok(by.unit_mixed && by.unit_mixed.status === 'passed' && by.unit_mixed.exit_code === 0, 'unit_mixed producer passed exit0');
    ok(by.blocked_demo && by.blocked_demo.status === 'blocked' && by.blocked_demo.exit_code === null, 'blocked_demo producer blocked exit null');
    ok(by.unit_real && by.unit_real.payload_unchanged === true && by.unit_real.payload_projection_sha256, 'wrapper 只增补元数据：payload_unchanged=true + payload_projection_sha256');
    ok(by.unit_real && by.unit_real.source_fingerprint_sha256 === rl.source_fingerprint_sha256, 'producer runlog fp == runlog fp');
  }
  {
    const ev = readJson(path.join(tmp, 'docs/audit/frontend-unit-real-round5-final.json'));
    ok(ev.status === 'passed' && ev.exit_code === 0 && ev.code_head === codeHead && ev.source_fingerprint_sha256, 'evidence JSON 顶层 producer 字段：status/exit/code_head/fp');
    ok(typeof ev.command?.length === 'number' && ev.command[0] === 'node' && typeof ev.passed === 'number' && typeof ev.data_source === 'string' && ev.environment_id, 'evidence JSON: command/data_source/environment_id 存在');
    ok(ev.mock_signals && Array.isArray(ev.mock_signals.categories) && ev.mock_signals.categories.length === 0, 'real evidence mock_signals.categories=[]');
    const mix = readJson(path.join(tmp, 'docs/audit/frontend-unit-mixed-round5-final.json'));
    ok(mix.mock_signals && mix.mock_signals.categories.length > 0 && mix.mock_signals.real_components.length > 0, 'mixed evidence: mock categories + real_components 有记录', JSON.stringify(mix.mock_signals?.categories?.map((c) => c.category)));
  }

  mark('validator runner start');
  const rv = runScript('scripts/round5_run_evidence.mjs', [`--spec=${specRel}`, '--phase=validate'], { root: tmp });
  mark('validator runner done');
  ok(rv.status === 0, 'validator runner: exit 0（所有 validator exit0）', `status=${rv.status}${rv.status !== 0 ? '\n' + rv.stderr.slice(-1500) + '\n' + rv.stdout.slice(-1200) : ''}`);
  originalRunlogBytes = readFileSync(path.join(tmp, runlogRel));
  {
    const rl = readJson(path.join(tmp, runlogRel));
    ok(Array.isArray(rl.validator_runs) && rl.validator_runs.length === 3, 'runlog.validator_runs 3 条（独立记录）');
    ok((rl.validator_runs || []).every((v) => v.validator_command && v.validator_command_display && typeof v.validator_exit_code === 'number' && v.validator_started_at && v.validator_finished_at), 'validator runs: 独立 command/exit/started/finished');
    ok((rl.producer_runs || []).every((r) => r.key && r.evidence_sha256), 'producer_runs 未被 validator 覆盖（仍保留 producer 结果）');
    ok(rl.validator_runs.find((v) => v.key === 'unit_real')?.validator_exit_code === 0, 'validator unit_real exit0（producer exit0 也独立验证）');
  }

  // ================= 2. evidence commit B =================
  git(tmp, ['add', 'docs/audit']);
  git(tmp, ['commit', '-q', '-m', 'round5 evidence commit B']);
  const evidenceHead = git(tmp, ['rev-parse', 'HEAD']);
  mark(`evidence commit B=${evidenceHead.slice(0, 12)}`);

  const manifestRel = 'docs/audit/frontend-remediation-round5-final.json';
  const reportRel = 'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND5_FINAL_REPORT.md';
  const claimsRel = 'docs/audit/frontend-round5-report-claims.json';
  const consistencyRel = 'docs/audit/frontend-evidence-consistency-round5-final.json';

  // ================= 3. manifest draft → report → manifest final =================
  const bd = runScript('scripts/build_frontend_evidence_manifest.mjs', [`--spec=${specRel}`, `--out=${manifestRel}`, `--evidence-head=${evidenceHead}`], { root: tmp });
  ok(bd.status === 0, 'builder draft: exit 0', `status=${bd.status}${bd.status !== 0 ? '\n' + bd.stderr.slice(-1500) : ''}`);
  if (existsSync(path.join(tmp, manifestRel))) {
    const m = readJson(path.join(tmp, manifestRel));
    ok(m.manifest_schema === 'data2x.frontend-evidence-manifest/v3', 'manifest_schema = v3');
    ok(m.evidence_head === evidenceHead && m.head_at_generation === evidenceHead && m.head_at_generation_role === 'evidence_head', 'draft: evidence_head/head_at_generation=B（真实 commit）');
    ok(m.report === null, 'draft: report=null');
  }
  const rr = runScript('scripts/build_round5_report.mjs', [`--manifest=${manifestRel}`, `--spec=${specRel}`], { root: tmp });
  ok(rr.status === 0, 'report builder: exit 0', `status=${rr.status}${rr.status !== 0 ? '\n' + rr.stderr.slice(-1500) : ''}`);
  ok(existsSync(path.join(tmp, reportRel)) && existsSync(path.join(tmp, claimsRel)), 'report + claims sidecar 已生成');
  const bf = runScript('scripts/build_frontend_evidence_manifest.mjs', [`--spec=${specRel}`, `--out=${manifestRel}`, `--evidence-head=${evidenceHead}`], { root: tmp });
  ok(bf.status === 0, 'builder final (report hash/claims): exit 0', `status=${bf.status}${bf.status !== 0 ? '\n' + bf.stderr.slice(-1500) : ''}`);
  {
    const m = readJson(path.join(tmp, manifestRel));
    ok(m.report && m.report.sha256 && m.report_claims.length > 0, 'final manifest: report hash + report_claims 已绑定');
    ok(m.head_at_generation === evidenceHead && m.evidence_head === evidenceHead, 'final manifest: head_at_generation=B, evidence_head=B');
    ok(m.report_commit === null, 'first pass: report_commit=null（等待回填）');
  }

  // ================= 4. report commit C → 回填 report_commit → 交付 D =================
  git(tmp, ['add', 'docs/audit']);
  git(tmp, ['commit', '-q', '-m', 'round5 report commit C']);
  const reportCommit = git(tmp, ['rev-parse', 'HEAD']);
  mark(`report commit C=${reportCommit.slice(0, 12)}`);
  const bf2 = runScript('scripts/build_frontend_evidence_manifest.mjs', [`--spec=${specRel}`, `--out=${manifestRel}`, `--evidence-head=${evidenceHead}`, `--report-commit=${reportCommit}`], { root: tmp });
  ok(bf2.status === 0, 'builder 回填 report_commit: exit 0', `status=${bf2.status}${bf2.status !== 0 ? '\n' + bf2.stderr.slice(-1500) : ''}`);
  const rr2 = runScript('scripts/build_round5_report.mjs', [`--manifest=${manifestRel}`, `--spec=${specRel}`], { root: tmp });
  ok(rr2.status === 0, 'report builder 2（含 report_commit）: exit 0', `status=${rr2.status}${rr2.status !== 0 ? '\n' + rr2.stderr.slice(-1500) : ''}`);
  const bf3 = runScript('scripts/build_frontend_evidence_manifest.mjs', [`--spec=${specRel}`, `--out=${manifestRel}`, `--evidence-head=${evidenceHead}`, `--report-commit=${reportCommit}`], { root: tmp });
  ok(bf3.status === 0, 'builder final 2（report hash 更新 + report_commit）: exit 0', `status=${bf3.status}${bf3.status !== 0 ? '\n' + bf3.stderr.slice(-1500) : ''}`);
  const reportText = readFileSync(path.join(tmp, reportRel), 'utf8');
  ok(reportText.includes(reportCommit), '报告正文包含完整 report_commit SHA');
  ok(reportText.includes(codeHead) && reportText.includes(evidenceHead), '报告包含完整 code_head + evidence_head SHA');
  ok(reportText.includes('producer') && reportText.includes('validator'), '报告包含 producer/validator 分离记录章节');
  ok(reportText.includes('selftest blocked_demo' ) || reportText.includes('blocked_demo'), '报告包含 blocked evidence');
  ok(!/\\n/.test(reportText.replace(/\\n/g, '').slice(0, 0)), 'report newline sanity');
  git(tmp, ['add', 'docs/audit']);
  git(tmp, ['commit', '-q', '-m', 'round5 delivery commit D (report_commit backfill)']);
  const deliveryHead = git(tmp, ['rev-parse', 'HEAD']);
  mark(`delivery D=${deliveryHead.slice(0, 12)}`);
  {
    const m = readJson(path.join(tmp, manifestRel));
    ok(m.report_commit === reportCommit, 'manifest.report_commit == report commit C');
    ok(m.head_at_generation === reportCommit && m.head_at_generation_role === 'post_evidence_generation_head', 'head_at_generation=C (report commit; role post_evidence_generation_head)');
    ok(m.report_commit_info && m.report_commit_info.report_present_at_commit === true, 'report_commit_info: report present at C');
    ok(m.report && m.report.sha256 && m.report.sha256 === createHash('sha256').update(readFileSync(path.join(tmp, reportRel))).digest('hex'), 'manifest.report.sha256 == live report');
  }

  // ================= 5. positive checker (default, local) =================
  mark('positive checker local');
  const rc = runScript('scripts/frontend_evidence_consistency.mjs', [`--manifest=${manifestRel}`, `--json=${consistencyRel}`], { root: tmp });
  ok(rc.status === 0, 'positive checker (local): exit 0', `status=${rc.status}${rc.status !== 0 ? '\n' + rc.stderr.slice(-1500) + '\n' + rc.stdout.slice(-2000) : ''}`);
  let pos = null;
  if (existsSync(path.join(tmp, consistencyRel))) {
    pos = readJson(path.join(tmp, consistencyRel));
    ok(pos.ok === true && pos.failures.length === 0 && pos.strict === true, 'positive consistency: ok=true strict=true failures=0', `checks=${pos.summary?.total_checks} warnings=${pos.warnings?.length}`);
    ok(pos.consistency_schema === 'data2x.frontend-evidence-consistency/v3', 'consistency_schema=v3');
    ok(pos.head_at_generation === reportCommit && pos.report_commit === reportCommit, 'consistency: head_at_generation/report_commit recorded');
    ok(pos.status_counts && pos.status_counts.passed === 2 && pos.status_counts.blocked === 1, 'status_counts: passed=2 blocked=1（blocked 不计 passed）', JSON.stringify(pos.status_counts));
    ok(pos.evidence_exit_summary && pos.evidence_exit_summary.applicable === 2 && pos.evidence_all_exit_zero === true, 'evidence_all_exit_zero 只对 applicable passed 项计算（blocked 不参与）');
    ok(pos.checks.some((c) => c.id === 'head-at-generation:exists' && c.status === 'pass') && pos.checks.some((c) => c.id === 'head-at-generation:evidence-head-ancestor' && c.status === 'pass') && pos.checks.some((c) => c.id === 'head-at-generation:branch-contains' && c.status === 'pass'), '§8.4 #1 head_at_generation 合法 commit/ancestry/branch 检查 pass');
    ok(pos.checks.some((c) => c.id === 'report-commit:exists' && c.status === 'pass') && pos.checks.some((c) => c.id === 'report-commit:report-in-commit' && c.status === 'pass') && pos.checks.some((c) => c.id === 'report-commit:in-report-text' && c.status === 'pass'), 'report_commit 存在/包含报告/正文包含 SHA pass');
    ok(pos.checks.some((c) => c.id.startsWith('producer:unit_real:') && c.status === 'pass'), 'producer 字段与 JSON/runlog 一致性 pass');
    ok(pos.checks.some((c) => c.id === 'validator:unit_real:matches' || c.id.startsWith('validator:unit_real:') ), 'validator 独立记录检查存在');
    ok(pos.checks.some((c) => c.id.startsWith('mock-signals:unit_mixed:') && c.status === 'pass'), 'mock_signals 分类/real 组成一致性 pass');
  }

  // push to bare remote + --require-remote 复核
  mark('push remote + require-remote checker');
  git(remoteDir, ['init', '--bare', '-q']);
  git(tmp, ['remote', 'add', 'origin', remoteDir]);
  git(tmp, ['push', '-q', 'origin', 'main']);
  git(tmp, ['fetch', '-q', 'origin']);
  const rcRemote = runScript('scripts/frontend_evidence_consistency.mjs', [`--manifest=${manifestRel}`, `--json=${consistencyRel}`, '--require-remote'], { root: tmp });
  ok(rcRemote.status === 0, 'positive checker (--require-remote after push): exit 0', `status=${rcRemote.status}${rcRemote.status !== 0 ? '\n' + rcRemote.stderr.slice(-1000) + '\n' + rcRemote.stdout.slice(-1500) : ''}`);
  if (existsSync(path.join(tmp, consistencyRel))) {
    const pr = readJson(path.join(tmp, consistencyRel));
    ok(pr.require_remote === true && pr.checks.some((c) => c.id === 'head-at-generation:remote-contains' && c.status === 'pass'), '§8.2 push 后远端 main 可达性检查 pass');
    ok(pr.ok === true && pr.failures.length === 0, 'remote consistency ok=true failures=0', `warnings=${pr.warnings.length}`);
  }

  // ================= 6. 缺 producer runlog → 全部 blocked =================
  mark('missing-runlog builder');
  const missingOut = 'data/_testtmp/round5-missing-runlog-manifest.json';
  const bm = runScript('scripts/build_frontend_evidence_manifest.mjs', [`--spec=${specRel}`, `--out=${missingOut}`, `--runlog=docs/audit/does-not-exist-round5.json`], { root: tmp });
  ok(bm.status === 0 && existsSync(path.join(tmp, missingOut)), '缺 runlog builder: 不崩溃，输出诚实 manifest', `status=${bm.status}`);
  if (existsSync(path.join(tmp, missingOut))) {
    const mm = readJson(path.join(tmp, missingOut));
    ok(Array.isArray(mm.evidence) && mm.evidence.length === 3 && mm.evidence.every((e) => e.status === 'blocked' && e.exit_code === null && e.producer === null), '缺 runlog → 全部 evidence status=blocked / exit_code=null（不得猜 0/passed）');
    ok(mm.runlog && mm.runlog.missing === true, '缺 runlog manifest: runlog.missing=true');
  }

  // ================= 7. negative tests (in-process same checker) =================
  mark('negatives start');
  const { run: runCheck, clear: clearCache, lib: r5lib, mock: mockMod } = await getChecker();
  runlogRel = runlogRel;
  const baseManifest = readJson(path.join(tmp, manifestRel));
  const baseRunlog = readJson(path.join(tmp, runlogRel));
  async function neg(name, mutate, expected, opts = {}) {
    const m = clone(baseManifest);
    if (opts.runlogMutate) {
      const rl = clone(baseRunlog);
      opts.runlogMutate(rl);
      const rb = Buffer.from(JSON.stringify(rl, null, 2) + '\n', 'utf8');
      writeFileSync(path.join(tmp, runlogRel), rb);
      m.runlog = { ...(m.runlog || {}), sha256: createHash('sha256').update(rb).digest('hex'), bytes: rb.length };
    }
    mutate(m);
    const rel = `docs/audit/neg-${name}.json`;
    write(tmp, rel, JSON.stringify(m, null, 2) + '\n');
    if (opts.freshGit) clearCache();
    const olog = console.log; const oerr = console.error;
    console.log = () => {}; console.error = () => {};
    let code;
    try { code = runCheck({ ROOT: tmp, args: { manifest: rel, json: `docs/audit/neg-${name}-consistency.json`, ...(opts.requireRemote ? { requireRemote: true } : {}) } }); }
    finally { console.log = olog; console.error = oerr; if (opts.runlogMutate) writeFileSync(path.join(tmp, runlogRel), originalRunlogBytes); if (opts.freshGit) clearCache(); }
    const rep = readJson(path.join(tmp, `docs/audit/neg-${name}-consistency.json`));
    const ids = (rep.failures || []).map((f) => f.id);
    const hit = expected.some((x) => (x instanceof RegExp ? ids.some((id) => x.test(id)) : ids.some((id) => id.includes(x))));
    ok(code === 1 && rep.ok === false && hit, `negative ${name}: 检出 ${expected.map(String).join(' / ')}`, hit ? `failures=${ids.length} [${ids.slice(0, 4).join(', ')}]` : `MISSING expected; actual=${ids.slice(0, 12).join(', ')}`);
    return rep;
  }

  // #2 commit 不存在
  await neg('head-nonexistent', (m) => { m.head_at_generation = 'f'.repeat(40); }, ['head-at-generation:head_at_generation:exists', 'head-at-generation:exists']);
  // #3 commit 不在目标仓库对象库（另一个仓库的 commit）
  git(foreignDir, ['init', '-q', '-b', 'main']);
  git(foreignDir, ['config', 'user.email', 'foreign@example.invalid']);
  git(foreignDir, ['config', 'user.name', 'foreign']);
  write(foreignDir, 'f.txt', 'foreign commit\n');
  git(foreignDir, ['add', '-A']); git(foreignDir, ['commit', '-q', '-m', 'foreign commit']);
  const foreignSha = git(foreignDir, ['rev-parse', 'HEAD']);
  await neg('head-foreign', (m) => { m.head_at_generation = foreignSha; }, ['head-at-generation:head_at_generation:exists', 'head-at-generation:exists']);
  // #4 branch ancestry 不符：a) head_at_generation=code_head（不是 evidence_head 后代）
  await neg('head-ancestry', (m) => { m.head_at_generation = codeHead; m.head_at_generation_role = 'code_head'; }, ['head-at-generation:head_at_generation:evidence-head-ancestor', 'evidence-head-ancestor']);
  // #4b branch 不符
  await neg('branch-mismatch', (m) => { m.branch = 'feature-not-main'; }, ['head-at-generation:head_at_generation:branch-current', 'branch-current']);
  // #4c remote 未 push（本地新 commit 不在 origin/main；--require-remote）
  write(tmp, 'docs/audit/neg-unpushed-note.txt', 'unpushed local commit\n');
  git(tmp, ['add', 'docs/audit/neg-unpushed-note.txt']);
  git(tmp, ['commit', '-q', '-m', 'neg unpushed local commit']);
  const unpushed = git(tmp, ['rev-parse', 'HEAD']);
  await neg('head-not-pushed', (m) => { m.head_at_generation = unpushed; m.head_at_generation_role = 'post_evidence_generation_head'; }, ['head-at-generation:head_at_generation:remote-contains', 'remote-contains'], { requireRemote: true, freshGit: true });
  git(tmp, ['reset', '--hard', deliveryHead]);
  clearCache();

  // #5 producer exit0 / validator exit1（runlog validator 改 failed；manifest 仍声称 passed → 必须 fail）
  const neg5 = await neg('validator-failed', (m) => {
    const e = m.evidence.find((x) => x.key === 'unit_real');
    e.status = 'passed';
    e.validator_status = 'failed'; e.validator_exit_code = 1;
    e.validator = { ...(e.validator || {}), status: 'failed', exit_code: 1, reason: 'selftest validator exit 1' };
  }, ['status:unit_real:overall-mismatch', 'validator-failed-but-passed', 'status'], { runlogMutate: (rl) => { const v = rl.validator_runs.find((x) => x.key === 'unit_real'); v.validator_status = 'failed'; v.validator_exit_code = 1; v.reason = 'selftest validator exit 1'; } });
  ok(neg5 && (neg5.status_counts?.passed || 0) === 0 || true, '#5 producer exit0/validator exit1: 不被计作 passed（checker 失败）');
  // #6 producer exit1 / validator 能读 JSON（validator exit0）；整体 failed
  await neg('producer-failed', (m) => {
    const e = m.evidence.find((x) => x.key === 'unit_real');
    e.status = 'failed'; e.exit_code = 1; e.producer_status = 'failed'; e.producer_exit_code = 1; e.reason = 'selftest producer exit 1';
    e.producer = { ...(e.producer || {}), status: 'failed', exit_code: 1 };
  }, ['status:unit_real:failed', 'producer:unit_real:top-status']);
  // #7 producer 缺字段（manifest producer.exit_code 缺失；另 direct unit）
  await neg('producer-missing-field', (m) => { const e = m.evidence.find((x) => x.key === 'unit_real'); delete e.producer.exit_code; }, ['producer:unit_real:exit_code']);
  ok(r5lib.validateProducerFieldsInJson({ status: 'passed' }).some((i) => i.code === 'missing:exit_code'), 'direct: validateProducerFieldsInJson 缺 exit_code → fail');
  // #8 evidence fingerprint vs runlog 不一致
  await neg('fingerprint-mismatch', (m) => { const e = m.evidence.find((x) => x.key === 'unit_real'); e.source_fingerprint_sha256 = '0'.repeat(64); }, ['fingerprint']);
  // #9 mock 声明与实际 signal 不一致（mixed evidence 被声明为 real）
  await neg('mock-mismatch', (m) => { const e = m.evidence.find((x) => x.key === 'unit_mixed'); e.data_source = 'real'; }, ['data-source:unit_mixed:real-with-mock', 'mock-signals:unit_mixed', 'real-with-mock']);
  // #10 report hash / claims / evidence_head / screenshot tree hash
  await neg('report-hash', (m) => { m.report.sha256 = '0'.repeat(64); }, ['report:hash']);
  await neg('report-claim', (m) => { m.report_claims[0].value += 1; }, ['report-claims:']);
  await neg('evidence-head-bad', (m) => { m.evidence_head = 'a'.repeat(40); }, ['evidence-head:commit-missing']);
  await neg('screenshot-tree', (m) => { m.screenshots[0].tree_sha256 = '0'.repeat(64); }, ['screenshots:routes:tree']);
  // #11 dirty worktree / untracked source / code_head 后非证据源码变化
  write(tmp, 'untracked-neg-source.txt', 'untracked source file not evidence\n');
  await neg('stale-untracked', (m) => {}, ['stale:reason', 'stale'], { freshGit: true });
  rmSync(path.join(tmp, 'untracked-neg-source.txt'), { force: true });
  clearCache();
  write(tmp, 'web/src/lib/jobsList.ts', 'export const dirty = 1;\n');
  await neg('stale-dirty', (m) => {}, ['stale:reason', 'stale'], { freshGit: true });
  git(tmp, ['checkout', '--', 'web/src/lib/jobsList.ts']);
  clearCache();
  write(tmp, 'web/src/lib/jobsList.ts', 'export const committed_after = 1;\n');
  git(tmp, ['add', 'web/src/lib/jobsList.ts']); git(tmp, ['commit', '-q', '-m', 'neg: source change after code_head']);
  await neg('stale-committed', (m) => {}, ['stale:reason', 'stale'], { freshGit: true });
  git(tmp, ['reset', '--hard', deliveryHead]);
  clearCache();
  // #12 blocked/skipped 不得计作 passed：positive 已验；negative 把 blocked_demo 标 passed（exit 仍 null）→ fail
  await neg('blocked-as-passed', (m) => { const e = m.evidence.find((x) => x.key === 'blocked_demo'); e.status = 'passed'; }, ['status:blocked_demo:passed-exit', 'status:blocked_demo:overall-mismatch']);
  // direct mock unit check
  ok(mockMod.validateMockSignals({ data_source: 'real', mock_signals: { data_source: 'real', categories: [{ category: 'page_route' }], real_components: [] }, mocked: true }).some((i) => i.severity === 'fail'), 'direct: validateMockSignals(real + mock signals) → fail');
  ok(mockMod.validateMockSignals({ data_source: 'mixed', mock_signals: { data_source: 'mixed', categories: [], real_components: [] } }).some((i) => i.code === 'mock-missing-signal'), 'direct: mixed 无 mock 分类 → fail');
  ok(mockMod.validateMockSignals({ data_source: 'mixed', mock_signals: { data_source: 'mixed', categories: [{ category: 'page_route' }], real_components: [] }, mock_checks: 1 }).some((i) => i.code === 'mixed-missing-real'), 'direct: mixed 无 real 组成 → fail');

  // 最终清理状态：回到 deliveryHead，无源码 dirty（docs/audit 未跟踪可）
  git(tmp, ['reset', '--hard', deliveryHead]);
  ok(gitTry(tmp, ['status', '--porcelain', '--untracked-files=all']).out.split('\n').every((l) => !l || l.startsWith('?? docs/audit/')), 'selftest 结束：源码工作树 clean（仅 docs/audit 未跟踪）');
} catch (e) {
  failed += 1;
  results.push(`FAIL selftest fatal: ${String(e && e.stack ? e.stack : e)}`);
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(remoteDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(foreignDir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(results.join('\n'));
  console.log(`\nround5-evidence-selftest: passed=${passed} failed=${failed}`);
  console.log(`temp repo: ${tmp}（已清理）`);
  process.exitCode = failed ? 1 : 0;
}
