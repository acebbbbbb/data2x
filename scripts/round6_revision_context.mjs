#!/usr/bin/env node
/**
 * Round5 revision context validator (REPORT-CONSISTENCY-05 follow-up after Round6 code commit).
 *
 * Round5 evidence remains bound to code_head=06d2cee and evidence_head=e0b4d9f. A later Round5
 * report-only revision (docs/audit commits) may be delivered after Round6 code commits; the
 * code_head..HEAD diff then contains Round6 product/tool changes. This module makes that exception
 * explicit and auditable:
 *   - kind === 'round5-report-revision'
 *   - code_head still 06d2cee, evidence_head still e0b4d9f (manifest and context agree)
 *   - delivered_after_code_head is a real commit and ancestor/equal of current HEAD
 *   - allowed_non_evidence_paths is EXACTLY the non-docs/audit path set of git diff code_head..HEAD
 *     (no missing, no extra, no duplicate, no docs/audit entries)
 * If anything is off, validation fails and the stale check gets no extra allowlist.
 */
import { execFileSync } from 'node:child_process';
import { gitCommitExists, gitIsAncestor } from './lib/evidence-common.mjs';

export const ROUND5_REVISION_CODE_HEAD = '06d2cee78a2141832fa5028ef75a3fa773f8b1a6';
export const ROUND5_REVISION_EVIDENCE_HEAD = 'e0b4d9f8a33734c86e53efb2abb38943557683e0';

function git(root, args) {
  try {
    const out = execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    return { ok: true, out };
  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }
}

/**
 * @param {{root:string, manifest:object, currentHead:string, expectedCodeHead?:string, expectedEvidenceHead?:string}} opts
 */
export function validateRevisionContext(opts) {
  const { root, manifest, currentHead } = opts;
  const expectedCodeHead = opts.expectedCodeHead || ROUND5_REVISION_CODE_HEAD;
  const expectedEvidenceHead = opts.expectedEvidenceHead || ROUND5_REVISION_EVIDENCE_HEAD;
  const failures = [];
  const passes = [];
  const fail = (id, msg) => failures.push({ id: `revision-context:${id}`, message: msg });
  const pass = (id, msg) => passes.push({ id: `revision-context:${id}`, message: msg });
  const raw = manifest && manifest.revision_context;
  if (raw === undefined || raw === null) return { active: false, ok: true, allowed: [], failures, passes };
  if (typeof raw !== 'object' || Array.isArray(raw)) { fail('object', 'revision_context 不是对象'); return { active: true, ok: false, allowed: [], failures, passes }; }
  if (raw.kind !== 'round5-report-revision') fail('kind', `revision_context.kind=${JSON.stringify(raw.kind)} ≠ round5-report-revision`);
  else pass('kind', 'kind=round5-report-revision');
  if (manifest.code_head !== expectedCodeHead) fail('manifest-code-head', `manifest.code_head=${manifest.code_head} ≠ Round5 期望 ${expectedCodeHead}（revision 不得改 code_head）`);
  else pass('manifest-code-head', `manifest.code_head 仍为 ${expectedCodeHead}`);
  if (manifest.evidence_head !== expectedEvidenceHead) fail('manifest-evidence-head', `manifest.evidence_head=${manifest.evidence_head} ≠ Round5 期望 ${expectedEvidenceHead}（revision 不得覆盖 evidence_head）`);
  else pass('manifest-evidence-head', `manifest.evidence_head 仍为 ${expectedEvidenceHead}`);
  if (raw.code_head !== manifest.code_head) fail('context-code-head', `revision_context.code_head=${raw.code_head} ≠ manifest.code_head=${manifest.code_head}`);
  if (raw.evidence_head !== manifest.evidence_head) fail('context-evidence-head', `revision_context.evidence_head=${raw.evidence_head} ≠ manifest.evidence_head=${manifest.evidence_head}`);
  const delivered = raw.delivered_after_code_head;
  if (!/^[0-9a-f]{40}$/.test(String(delivered || '')) || !gitCommitExists(root, delivered)) fail('delivered-head', `revision_context.delivered_after_code_head=${JSON.stringify(delivered)} 不是真实 commit`);
  else if (!gitIsAncestor(root, delivered, currentHead)) fail('delivered-ancestor', `delivered_after_code_head=${delivered} 不是当前 HEAD=${currentHead} 的祖先/相等`);
  else if (!gitIsAncestor(root, manifest.code_head, delivered)) fail('delivered-descends-code', `delivered_after_code_head=${delivered} 不是 code_head=${manifest.code_head} 的后代`);
  else pass('delivered-head', `delivered_after_code_head=${delivered} 为真实 commit 且在当前 HEAD 历史内`);
  const list = Array.isArray(raw.allowed_non_evidence_paths) ? raw.allowed_non_evidence_paths : null;
  let allowed = [];
  if (!list) fail('allowed-missing', 'revision_context.allowed_non_evidence_paths 缺失/非数组');
  else {
    const norm = [];
    let badItem = false;
    for (const p of list) {
      if (typeof p !== 'string' || !p.trim()) { fail('allowed-item', `allowed_non_evidence_paths 含非字符串/空项: ${JSON.stringify(p)}`); badItem = true; continue; }
      const s = p.replace(/\\/g, '/').trim();
      if (s.startsWith('docs/audit/') || s === 'docs/audit') { fail('allowed-docs', `allowed_non_evidence_paths 不应包含 docs/audit 路径: ${s}（docs/audit 已默认允许）`); badItem = true; continue; }
      norm.push(s);
    }
    const sorted = [...norm].sort();
    if (new Set(sorted).size !== sorted.length) fail('allowed-duplicate', 'allowed_non_evidence_paths 含重复路径');
    allowed = sorted;
    const d = git(root, ['-c', 'core.quotepath=false', 'diff', '--name-only', manifest.code_head, currentHead, '--']);
    if (!d.ok || badItem) { if (!d.ok) fail('diff-failed', `git diff ${manifest.code_head}..${currentHead} 失败: ${d.error}`); }
    else {
      const actual = [...new Set(d.out.split('\n').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean).filter((p) => !(p === 'docs/audit' || p.startsWith('docs/audit/'))))].sort();
      const missing = actual.filter((p) => !allowed.includes(p));
      const extra = allowed.filter((p) => !actual.includes(p));
      if (missing.length || extra.length) fail('allowed-equals-diff', `allowed_non_evidence_paths 必须精确等于 git diff ${manifest.code_head}..${currentHead} 的非 docs/audit 路径集合；缺少 ${missing.length} 项: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}；多余 ${extra.length} 项: ${extra.slice(0, 8).join(', ')}${extra.length > 8 ? ' …' : ''}`);
      else pass('allowed-equals-diff', `allowed_non_evidence_paths == git diff ${manifest.code_head}..${currentHead} 非 docs/audit 路径集合（${actual.length} 项）`);
    }
  }
  return { active: true, ok: failures.length === 0, allowed: failures.length === 0 ? allowed : [], failures, passes };
}

export default validateRevisionContext;
