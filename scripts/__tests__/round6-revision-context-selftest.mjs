#!/usr/bin/env node
/**
 * Round6 REPORT-CONSISTENCY-05 support selftest: revision_context allowlist for a Round5 report-only revision
 * delivered after Round6 code commits. Tests exact diff matching (missing/extra/duplicate/docs path), kind,
 * pinned code_head/evidence_head, delivered head ancestry, and that computeStaleState stays strict without it.
 * Uses an isolated temp git repo; no workspace mutation.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateRevisionContext } from '../round6_revision_context.mjs';
import { computeStaleState } from '../round4_lib.mjs';
import { gitTry } from '../lib/evidence-common.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd2x-r6-revctx-'));
let pass = 0, fail = 0;
const ok = (cond, name, detail = '') => { if (cond) { pass++; console.log(`PASS ${name}${detail ? ' — ' + detail : ''}`); } else { fail++; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); } };
const git = (args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
const write = (rel, s) => { const p = path.join(tmp, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const commit = (msg) => { git(['add', '-A']); git(['commit', '-q', '-m', msg]); return git(['rev-parse', 'HEAD']); };
try {
  git(['init', '-q']);
  git(['config', 'user.email', 'selftest@example.invalid']);
  git(['config', 'user.name', 'selftest']);
  git(['config', 'core.autocrlf', 'false']);
  const MAIN_BRANCH = git(['symbolic-ref', '--short', 'HEAD']);
  write('src/app.js', 'export const v = 1;\n');
  const A = commit('code head (simulated 06d2cee)');
  write('docs/audit/evidence.json', '{"evidence":1}\n');
  const E = commit('evidence head (simulated e0b4d9f)');
  write('src/app.js', 'export const v = 2; // Round6 change\n');
  write('scripts/round6_new.mjs', 'export const x = 1;\n');
  const X = commit('Round6 code commit');
  write('docs/audit/manifest.json', '{"revised":true}\n');
  const Y = commit('Round5 revision docs commit only');
  const allowed = ['scripts/round6_new.mjs', 'src/app.js'].sort();
  const baseManifest = () => ({ code_head: A, evidence_head: E, revision_context: { kind: 'round5-report-revision', code_head: A, evidence_head: E, delivered_after_code_head: X, allowed_non_evidence_paths: allowed.slice(), note: 'Round5 report-only revision delivered after Round6 code commit; evidence still bound to code_head/evidence_head.' } });
  const opts = (m, head = Y) => ({ root: tmp, manifest: m, currentHead: head, expectedCodeHead: A, expectedEvidenceHead: E });
  const v = validateRevisionContext(opts(baseManifest()));
  ok(v.active === true && v.ok === true && v.allowed.length === 2, '正向：exact revision_context（2 个非证据路径）通过', v.failures.map((x) => x.id).join(','));
  ok(validateRevisionContext(opts(baseManifest(), X)).ok === true, '正向：currentHead=delivered_after_code_head（相等）通过');
  ok(validateRevisionContext(opts({ code_head: A, evidence_head: E })).active === false && validateRevisionContext(opts({ code_head: A, evidence_head: E })).ok === true, '无 revision_context：helper 不激活（checker 走原 strict stale）');

  const staleNo = computeStaleState({ root: tmp, gitTry, codeHead: A, evidenceHead: E, currentHead: Y, manifest: { evidence: [], extra_artifacts: [] }, manifestRel: 'docs/audit/manifest.json', consistencyRel: null });
  ok(staleNo.stale === true && staleNo.non_evidence_changed.length === 2, 'stale 基线：无 revision_context 时 Round6 源码变更被严格判 stale', staleNo.reasons.join(' | ').slice(0, 160));
  const staleWith = computeStaleState({ root: tmp, gitTry, codeHead: A, evidenceHead: E, currentHead: Y, manifest: { evidence: [], extra_artifacts: [] }, manifestRel: 'docs/audit/manifest.json', consistencyRel: null, extraAllowed: v.allowed });
  ok(staleWith.stale === false, 'stale + validated revision_context allowed 列表：仅列出的 Round6 源码变更被允许 → stale=false', staleWith.reasons.join(' | ').slice(0, 160));

  const neg = (name, mut, pred) => { const m = baseManifest(); mut(m); const r = validateRevisionContext(opts(m)); ok(r.ok === false && r.failures.some((f) => pred(f.id)), `负向：${name}`, r.failures.map((f) => f.id).slice(0, 4).join(', ')); };
  neg('allowed 少一项（missing src/app.js）', (m) => { m.revision_context.allowed_non_evidence_paths = ['scripts/round6_new.mjs']; }, (id) => id === 'revision-context:allowed-equals-diff');
  neg('allowed 多一项（extra 未变更路径）', (m) => { m.revision_context.allowed_non_evidence_paths = [...allowed, 'src/extra.js']; }, (id) => id === 'revision-context:allowed-equals-diff');
  neg('allowed 含 docs/audit 路径', (m) => { m.revision_context.allowed_non_evidence_paths = [...allowed, 'docs/audit/manifest.json']; }, (id) => id === 'revision-context:allowed-docs');
  neg('allowed 重复路径', (m) => { m.revision_context.allowed_non_evidence_paths = [...allowed, 'src/app.js']; }, (id) => id === 'revision-context:allowed-duplicate');
  neg('kind 伪造（round6-report-revision）', (m) => { m.revision_context.kind = 'round6-report-revision'; }, (id) => id === 'revision-context:kind');
  neg('manifest.code_head 不是 06d2cee（改成别的 commit）', (m) => { m.code_head = X; }, (id) => id === 'revision-context:manifest-code-head');
  neg('manifest.evidence_head 被改', (m) => { m.evidence_head = X; }, (id) => id === 'revision-context:manifest-evidence-head');
  neg('context.code_head 与 manifest 不一致', (m) => { m.revision_context.code_head = E; }, (id) => id === 'revision-context:context-code-head');
  neg('delivered_after_code_head 不存在', (m) => { m.revision_context.delivered_after_code_head = '0'.repeat(40); }, (id) => id === 'revision-context:delivered-head');
  // non-ancestor delivered commit on another branch
  git(['checkout', '-q', '-b', 'other', A]);
  write('src/other.js', 'export const other = 1;\n');
  const Z = commit('other branch commit');
  git(['checkout', '-q', MAIN_BRANCH]);
  neg('delivered_after_code_head 不是当前 HEAD 祖先（另一分支 commit）', (m) => { m.revision_context.delivered_after_code_head = Z; }, (id) => id === 'revision-context:delivered-ancestor');
  ok(validateRevisionContext({ root: tmp, manifest: baseManifest(), currentHead: Z, expectedCodeHead: A, expectedEvidenceHead: E }).ok === false, '负向：currentHead=另一分支时 delivered/HEAD ancestry 不通过');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(`\nround6-revision-context-selftest: passed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
