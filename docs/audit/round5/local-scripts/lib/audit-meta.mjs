/**
 * DATA2X 前端审计公共元数据（frontend_audit.mjs / frontend_behavior.mjs / frontend_audit_selftest.mjs）
 *
 * 目标（任务书 §1.5）：
 *   - 把每份审计 JSON 绑定到实际被测源码状态：HEAD、分支、worktree_clean、`git diff --binary HEAD` 的
 *     SHA-256，以及未跟踪文件的逐文件内容哈希清单（本轮新增脚本/组件未 commit 时，仅 diff 不足以绑定）。
 *   - 记录 Node / npm / Playwright / 浏览器 / OS 版本；视口、语言、色彩模式、DPR 由脚本记录在 context 字段。
 *   - 记录运行命令（敏感参数脱敏）、退出码、开始/结束时间。
 *   - 记录被测前端构建摘要：实际从 HTTP 服务取到的 index.html 与 assets 的 SHA-256，并与本地 web/dist 对比。
 *
 * 注意：输出证据文件本身（--json / --out 目录 / 自检 JSON）会作为“未跟踪文件”出现，若不排除它们，
 * 审计结果会自我引用导致每次指纹都变化。调用方必须通过 exclude 显式排除这些生成物。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

/**
 * 生成物（证据）不是源码：从 untracked_files / untracked_manifest 中排除，避免审计结果自我引用、
 * 也避免两个审计脚本因各自输出文件不同而得到不同的源码指纹。三个审计脚本共用同一份清单。
 */
export const EVIDENCE_OUTPUT_EXCLUDES = [
  'docs/audit/frontend-audit-final.json',
  'docs/audit/frontend-behavior-final.json',
  'docs/audit/frontend-job-safety-final.json',
  'docs/audit/frontend-audit-selftest.json',
  'docs/audit/frontend-visual-metrics-final.json',
  'docs/audit/frontend-visual-review.md',
  'docs/audit/frontend-screenshots-final',
  'docs/audit/frontend-capture-final.json',
  'docs/audit/frontend-captures-final',
  'docs/audit/DATA2X_FRONTEND_FINAL_REMEDIATION_REPORT.md',
  // 本轮（2026-12-16 收尾轮）证据输出：同样属于生成物，不参与源码指纹/clean 判定。
  'docs/audit/DATA2X_FRONTEND_REMEDIATION_FINAL_REPORT.md',
  'docs/audit/frontend-remediation-final.json',
  'docs/audit/frontend-draft-recovery-final.json',
  'docs/audit/frontend-performance-final.json',
  'docs/audit/frontend-performance-review.md',
  'docs/audit/frontend-review-final.json',
  'docs/audit/frontend-review-screenshots-final',
  'docs/audit/frontend-visual-metrics-selftest-final.json',
  'docs/audit/frontend-audit-selftest-ci.json',
  'docs/audit/frontend-visual-metrics-selftest-ci.json',
  'docs/audit/frontend-behavior-ci.json',
  'docs/audit/frontend-job-safety-ci.json',
  'docs/audit/frontend-draft-recovery-ci.json',
  'docs/audit/frontend-performance-ci.json',
  'docs/audit/frontend-visual-metrics-ci.json',
  // 2026-12-16 复审收尾轮：不改写上一轮 *-final 证据，本轮证据统一用 *-remediation-final 命名。
  'docs/audit/frontend-audit-remediation-final.json',
  'docs/audit/frontend-behavior-remediation-final.json',
  'docs/audit/frontend-job-safety-remediation-final.json',
  'docs/audit/frontend-visual-metrics-remediation-final.json',
  'docs/audit/frontend-visual-metrics-selftest-remediation-final.json',
  'docs/audit/frontend-audit-selftest-remediation-final.json',
  'docs/audit/frontend-capture-remediation-final.json',
  'docs/audit/frontend-draft-recovery-remediation-final.json',
  'docs/audit/frontend-performance-remediation-final.json',
  'docs/audit/frontend-review-remediation-final.json',
  'docs/audit/frontend-screenshots-remediation-final',
  'docs/audit/frontend-review-screenshots-remediation-final',
  'docs/audit/frontend-visual-review-remediation-final.md',
  'docs/audit/frontend-remediation-final.json',
  // 2026-12-16 第二轮复审收尾（round3）：同样只排除证据生成物，不参与源码指纹/clean 判定。
  'docs/audit/frontend-audit-round3-final.json',
  'docs/audit/frontend-audit-selftest-round3-final.json',
  'docs/audit/frontend-behavior-round3-final.json',
  'docs/audit/frontend-job-safety-round3-final.json',
  'docs/audit/frontend-draft-recovery-round3-final.json',
  'docs/audit/frontend-draft-concurrency-round3-final.json',
  'docs/audit/frontend-performance-round3-final.json',
  'docs/audit/frontend-perf-baseline-round3-final.json',
  'docs/audit/frontend-perf-after-round3-final.json',
  'docs/audit/frontend-perf-after-round3-preliminary.json',
  'docs/audit/frontend-perf-trace-round3-final.json',
  'docs/audit/frontend-perf-traces-round3',
  'docs/audit/frontend-perf-round3-comparison.json',
  'docs/audit/frontend-perf-round3-comparison.md',
  'docs/audit/frontend-perf-round3-comparison-preliminary.json',
  'docs/audit/frontend-perf-round3-comparison-preliminary.md',
  'docs/audit/frontend-visual-metrics-round3-final.json',
  'docs/audit/frontend-visual-metrics-selftest-round3-final.json',
  'docs/audit/frontend-capture-round3-final.json',
  'docs/audit/frontend-review-round3-final.json',
  'docs/audit/frontend-pagination-round3-final.json',
  'docs/audit/frontend-evidence-consistency-round3-final.json',
  'docs/audit/frontend-screenshots-round3-final',
  'docs/audit/frontend-review-screenshots-round3-final',
  'docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND3_FINAL_REPORT.md',
  'docs/audit/frontend-remediation-round3-final.json',
  // Round 4：所有 docs/audit 输出（含 manifest/报告/截图/trace/性能/上游 Doris 证据）都是
  // 生成物，不参与源码指纹/clean 判定；data/_testtmp 同样是本机临时区。
  'docs/audit',
  'data/_testtmp',
];

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

/** 把调用方给的路径（相对 cwd 或绝对）归一化为相对仓库根的 POSIX 路径；越界返回 null。 */
export function normalizeRepoRel(target, cwd = process.cwd()) {
  if (!target) return null;
  const abs = path.isAbsolute(String(target)) ? path.resolve(String(target)) : path.resolve(cwd, String(target));
  const rel = toPosix(path.relative(cwd, abs));
  if (!rel || rel === '..' || rel.startsWith('../')) return null;
  return rel.replace(/^\.\//, '');
}

/** 判断 rel 是否被 exclude（文件本身或其目录前缀）命中。 */
function isExcluded(rel, excludes) {
  for (const ex of excludes) {
    if (!ex) continue;
    if (rel === ex || rel.startsWith(ex.endsWith('/') ? ex : ex + '/')) return true;
  }
  return false;
}

function git(cwd, gitArgs, opts = {}) {
  return execFileSync('git', gitArgs, {
    cwd,
    encoding: opts.binary ? 'buffer' : 'utf8',
    maxBuffer: opts.maxBuffer || 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** 解析 `git status --porcelain=v1 -z --untracked-files=all` 的条目（处理 rename 的第二个路径）。 */
function parsePorcelainZ(buf) {
  const parts = buf.toString('utf8').split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.length < 4) continue;
    const xy = p.slice(0, 2);
    entries.push({ xy, path: toPosix(p.slice(3)), orig: null });
    // rename/copy 在 -z 模式下紧跟一个“原路径”字段
    if (xy[0] === 'R' || xy[0] === 'C') {
      const orig = parts[++i];
      if (orig) entries[entries.length - 1].orig = toPosix(orig);
    }
  }
  return entries;
}

function hashFile(abs) {
  const st = statSync(abs);
  return { bytes: st.size, sha256: sha256Hex(readFileSync(abs)) };
}

/**
 * 采集源码状态。
 * @param {{cwd?: string, exclude?: string[]}} opts exclude 为相对/绝对路径（文件或目录），输出证据必须排除。
 */
export function collectSourceState(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  // 所有已知证据生成物永远不属于源码：即使某个脚本只传入自己的输出路径，
  // 也不应因其它同轮证据文件（未提交）而把 clean worktree 误判成 dirty。
  // 调用方仍可追加额外排除路径；显式传入的 exclude 与全局清单取并集。
  const exclude = [...new Set([...(opts.exclude || []), ...EVIDENCE_OUTPUT_EXCLUDES])]
    .map((p) => {
      const n = normalizeRepoRel(p, cwd);
      if (!n) {
        // 输出在仓库外：不可能出现在 git untracked 清单中，忽略即可
        return null;
      }
      return n.replace(/\/+$/, '');
    })
    .filter(Boolean);

  let git_head = null;
  let git_branch = null;
  let git_error = null;
  try {
    git_head = git(cwd, ['rev-parse', 'HEAD']).trim();
    try {
      git_branch = git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).trim();
    } catch {
      git_branch = null; // detached HEAD
    }
  } catch (e) {
    git_error = String(e && e.message ? e.message : e).slice(0, 500);
  }

  let statusEntries = [];
  let diffRaw = Buffer.alloc(0);
  let untrackedPaths = [];
  if (git_head) {
    try {
      const statusBuf = git(cwd, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { binary: true });
      statusEntries = parsePorcelainZ(statusBuf).filter((e) => !isExcluded(e.path, exclude));
    } catch (e) {
      git_error = git_error || String(e && e.message ? e.message : e).slice(0, 500);
    }
    try {
      diffRaw = git(cwd, ['-c', 'core.quotepath=false', 'diff', '--binary', 'HEAD'], { binary: true });
    } catch (e) {
      git_error = git_error || String(e && e.message ? e.message : e).slice(0, 500);
    }
    try {
      const out = git(cwd, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], { binary: true });
      untrackedPaths = out
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
        .map(toPosix)
        .filter((p) => !isExcluded(p, exclude));
    } catch (e) {
      git_error = git_error || String(e && e.message ? e.message : e).slice(0, 500);
    }
  }

  const untrackedFiles = [];
  for (const rel of [...new Set(untrackedPaths)].sort()) {
    const abs = path.join(cwd, rel);
    try {
      const h = hashFile(abs);
      untrackedFiles.push({ path: rel, bytes: h.bytes, sha256: h.sha256 });
    } catch (e) {
      untrackedFiles.push({ path: rel, bytes: null, sha256: null, error: String(e && e.message ? e.message : e).slice(0, 200) });
    }
  }
  const untrackedManifest = untrackedFiles.map((f) => `${f.sha256 || 'ERROR'}  ${f.path}\n`).join('');
  const untracked_manifest_sha256 = sha256Hex(untrackedManifest);

  const trackedChanged = statusEntries.filter((e) => e.xy !== '??');
  const statusUntracked = statusEntries.filter((e) => e.xy === '??').map((e) => e.path);
  const worktreeClean = statusEntries.length === 0;
  const diffSha = sha256Hex(diffRaw);

  const source = {
    collected_at: new Date().toISOString(),
    git_head,
    git_branch,
    worktree_clean: worktreeClean,
    source_state: worktreeClean ? 'clean' : 'dirty',
    git_diff_binary_sha256: diffSha,
    git_diff_sha256: diffSha, // alias，便于报告直接引用
    git_diff_bytes: diffRaw.length,
    tracked_changed_files: trackedChanged.map((e) => ({ status: e.xy.trim() || e.xy, path: e.path, orig: e.orig })),
    untracked_files_count: untrackedFiles.length,
    untracked_files: untrackedFiles,
    untracked_manifest_sha256,
    untracked_manifest_definition: 'sha256( 按 path 排序的 `${sha256}  ${path}\\n` 拼接 )',
    excluded_from_source_hash: exclude,
    git_error: git_error || undefined,
  };
  source.source_fingerprint_sha256 = sha256Hex(
    [source.git_head || '', source.git_diff_binary_sha256, source.untracked_manifest_sha256].join('\n'),
  );
  return source;
}

/** 以开始/结束两次源码快照得到报告顶层字段，并给出 source_stable。 */
export function sourceReportFields(sourceStart, sourceEnd) {
  const sourceStable = !sourceEnd || sourceStart.source_fingerprint_sha256 === sourceEnd.source_fingerprint_sha256;
  const out = {
    git_head: sourceStart.git_head,
    git_branch: sourceStart.git_branch,
    worktree_clean: sourceStart.worktree_clean,
    source_state: sourceStart.source_state,
    git_diff_binary_sha256: sourceStart.git_diff_binary_sha256,
    git_diff_sha256: sourceStart.git_diff_sha256,
    git_diff_bytes: sourceStart.git_diff_bytes,
    tracked_changed_files: sourceStart.tracked_changed_files,
    untracked_manifest_sha256: sourceStart.untracked_manifest_sha256,
    untracked_files: sourceStart.untracked_files,
    source_fingerprint_sha256: sourceStart.source_fingerprint_sha256,
    source_stable: sourceStable,
    source: sourceStart,
  };
  if (sourceEnd) {
    out.source_end = {
      collected_at: sourceEnd.collected_at,
      git_head: sourceEnd.git_head,
      git_branch: sourceEnd.git_branch,
      worktree_clean: sourceEnd.worktree_clean,
      source_state: sourceEnd.source_state,
      git_diff_binary_sha256: sourceEnd.git_diff_binary_sha256,
      untracked_manifest_sha256: sourceEnd.untracked_manifest_sha256,
      source_fingerprint_sha256: sourceEnd.source_fingerprint_sha256,
      untracked_files_count: sourceEnd.untracked_files_count,
    };
  }
  return out;
}

/** 定位并加载 Playwright（沿用原脚本的候选列表），同时返回包版本。 */
export function loadPlaywright() {
  const candidates = [
    'playwright',
    'playwright-core',
    path.join(process.env.APPDATA || '', 'npm/node_modules/@playwright/mcp/node_modules/playwright'),
    path.join(process.env.APPDATA || '', 'npm/node_modules/playwright'),
    path.join(process.env.APPDATA || '', 'npm/node_modules/playwright-core'),
    // CI：web/package.json 的 devDependency（锁定版本，npm ci 安装）；本机仍优先用已装的全局 Playwright。
    path.join(process.cwd(), 'web/node_modules/playwright'),
    path.join(process.cwd(), 'node_modules/playwright'),
    path.join(process.cwd(), 'web/node_modules/playwright-core'),
  ];
  const tried = [];
  for (const c of candidates) {
    try {
      const resolved = require.resolve(c);
      const pw = require(c);
      let version = null;
      try {
        version = require(path.join(path.dirname(resolved), 'package.json')).version || null;
      } catch {
        /* version optional */
      }
      return { pw, version, module: c, resolved };
    } catch {
      tried.push(c);
    }
  }
  throw new Error(`找不到 playwright 模块（已尝试：${tried.join(' | ')}）：请 npm i -D playwright 或设置 NODE_PATH`);
}

/** Node / npm / OS / Playwright 版本。npm 版本用一次同步子进程读取，失败为 null。 */
export function collectEnvironment(playwrightInfo) {
  let npm = null;
  try {
    // 新版 Node 在 Windows 上不允许无 shell 直接 spawn .cmd（EINVAL），统一经 cmd.exe 读取版本。
    const out =
      process.platform === 'win32'
        ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm --version'], {
            encoding: 'utf8',
            timeout: 15000,
            windowsHide: true,
          })
        : execFileSync('npm', ['--version'], { encoding: 'utf8', timeout: 15000 });
    npm = out.trim();
  } catch {
    try {
      const ua = process.env.npm_config_user_agent || '';
      const m = ua.match(/npm\/([^\s]+)/);
      npm = m ? m[1] : null;
    } catch {
      npm = null;
    }
  }
  return {
    node: process.version,
    npm,
    playwright: playwrightInfo ? { version: playwrightInfo.version || null, module: playwrightInfo.module } : null,
    os: {
      platform: process.platform,
      type: os.type(),
      release: os.release(),
      version: os.version ? os.version() : null,
      arch: os.arch(),
      cpus: os.cpus().length,
      total_memory_mb: Math.round(os.totalmem() / 1048576),
    },
    timezone: (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
      } catch {
        return null;
      }
    })(),
    locale: Intl.DateTimeFormat().resolvedOptions().locale || null,
    cwd: process.cwd(),
  };
}

/** 对 argv 中的口令/token 类参数脱敏（--pass=... / --pass ... / --token 等），保留其它参数原文。 */
export function maskArgv(argv) {
  const secretFlags = new Set(['pass', 'password', 'pwd', 'token', 'secret', 'api-key', 'apikey', 'api_key', 'auth-token']);
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const m = a.match(/^--([^=]+)=(.*)$/s);
    if (m) {
      if (secretFlags.has(m[1].toLowerCase())) out.push(`--${m[1]}=***`);
      else out.push(a.replace(/([?&](?:password|pass|pwd|token|secret|api[_-]?key)=)[^&\s]+/gi, '$1***').replace(/(\/\/[^/@:\s]+:)[^/@\s]+@/g, '$1***@'));
      continue;
    }
    if (/^--(.+)$/.test(a) && secretFlags.has(a.slice(2).toLowerCase())) {
      out.push(a);
      if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
        out.push('***');
        i++;
      }
      continue;
    }
    out.push(a.replace(/([?&](?:password|pass|pwd|token|secret|api[_-]?key)=)[^&\s]+/gi, '$1***').replace(/(\/\/[^/@:\s]+:)[^/@\s]+@/g, '$1***@'));
  }
  return out;
}

export function commandInfo(argv = process.argv) {
  const rel = normalizeRepoRel(argv[1] || '', process.cwd());
  return {
    script: rel || argv[1] || null,
    argv: maskArgv(argv),
    argv_masked: true,
    cwd: process.cwd(),
  };
}

function extractAssetUrls(html) {
  const urls = new Set();
  const re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const u = m[1];
    if (u.startsWith('/assets/') || u.startsWith('/static/') || u.startsWith('/favicon')) urls.add(u);
  }
  return [...urls];
}

async function fetchWithTimeout(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 采集“浏览器实际拿到的前端构建摘要”+ /api/health。
 * served.index_sha256 与 served.assets[].sha256 是对 HTTP 原始 body 字节的 SHA-256。
 */
export async function collectServedFrontend(base, opts = {}) {
  const timeoutMs = opts.timeoutMs || 15000;
  const out = {
    base,
    checked_at: new Date().toISOString(),
    health: null,
    health_status: null,
    index_status: null,
    index_sha256: null,
    index_bytes: null,
    assets: [],
    assets_manifest_sha256: null,
    asset_paths_source: 'index-html + local-web-dist',
    errors: [],
  };
  try {
    const r = await fetchWithTimeout(base + '/api/health', timeoutMs);
    out.health_status = r.status;
    const text = await r.text();
    if (r.ok) {
      try {
        out.health = JSON.parse(text);
      } catch {
        out.errors.push(`GET /api/health 非 JSON: ${text.slice(0, 120)}`);
      }
    } else {
      out.errors.push(`GET /api/health -> ${r.status}`);
    }
  } catch (e) {
    out.errors.push(`GET /api/health 失败: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
  }
  try {
    const r = await fetchWithTimeout(base + '/', timeoutMs);
    out.index_status = r.status;
    const buf = Buffer.from(await r.arrayBuffer());
    out.index_sha256 = sha256Hex(buf);
    out.index_bytes = buf.length;
    const html = buf.toString('utf8');
    // index.html 只引用入口 JS/CSS；懒加载 chunk 在 JS 里。为了把“实际服务返回的全部 assets”都绑定到摘要，
    // 调用方可传入本地 web/dist 的全部 asset 路径（assetPaths），这里逐个从 HTTP 取回并哈希；
    // 再与本地 dist 对比即可发现“服务仍在用旧构建 / 内嵌 dist”的情况。
    const wanted = new Map();
    for (const u of extractAssetUrls(html)) {
      try {
        const uu = new URL(u, base);
        wanted.set(uu.pathname, uu.toString());
      } catch {
        /* ignore */
      }
    }
    for (const p of opts.assetPaths || []) {
      try {
        if (typeof p !== 'string' || !p.startsWith('/')) continue;
        wanted.set(p, new URL(p, base).toString());
      } catch {
        /* ignore */
      }
    }
    const fetchOne = async (pathname, url) => {
      try {
        const ar = await fetchWithTimeout(url, timeoutMs);
        const abuf = Buffer.from(await ar.arrayBuffer());
        return { url, path: pathname, status: ar.status, bytes: abuf.length, sha256: sha256Hex(abuf) };
      } catch (e) {
        return { url, path: pathname, status: null, error: String(e && e.message ? e.message : e).slice(0, 160) };
      }
    };
    const list = [...wanted.entries()];
    const chunks = [];
    for (let i = 0; i < list.length; i += 8) chunks.push(list.slice(i, i + 8));
    for (const ch of chunks) {
      const got = await Promise.all(ch.map(([pathname, url]) => fetchOne(pathname, url)));
      out.assets.push(...got);
    }
    // 与 collectLocalWebDist 使用相同的纯字典序（不能用 localeCompare：大小写/符号顺序不同
    // 会让内容完全一致的 served/local 清单摘要不相等）。
    out.assets.sort((a, b) => (String(a.path) < String(b.path) ? -1 : String(a.path) > String(b.path) ? 1 : 0));
    out.assets_manifest_sha256 = sha256Hex(out.assets.map((a) => `${a.sha256 || 'ERROR'}  ${a.path || a.url}\n`).join(''));
  } catch (e) {
    out.errors.push(`GET / 失败: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
  }
  return out;
}

/** 本地 web/dist 构建摘要（若存在），供与 served 对比。 */
export function collectLocalWebDist(cwd = process.cwd()) {
  const dist = path.join(cwd, 'web', 'dist');
  const out = { dir: normalizeRepoRel(dist, cwd), exists: existsSync(dist), index_sha256: null, assets: [], manifest_sha256: null, mtime: null };
  try {
    if (!out.exists) return out;
    const indexPath = path.join(dist, 'index.html');
    if (existsSync(indexPath)) {
      const buf = readFileSync(indexPath);
      out.index_sha256 = sha256Hex(buf);
      out.mtime = statSync(indexPath).mtime.toISOString();
    }
    const assetsDir = path.join(dist, 'assets');
    if (existsSync(assetsDir)) {
      const files = readdirSync(assetsDir).sort();
      for (const f of files) {
        const abs = path.join(assetsDir, f);
        if (!statSync(abs).isFile()) continue;
        const buf = readFileSync(abs);
        out.assets.push({ path: `/assets/${f}`, bytes: buf.length, sha256: sha256Hex(buf) });
      }
      out.manifest_sha256 = sha256Hex(out.assets.map((a) => `${a.sha256}  ${a.path}\n`).join(''));
    }
  } catch (e) {
    out.error = String(e && e.message ? e.message : e).slice(0, 200);
  }
  return out;
}

/** 对比 served / local dist，返回差异提示（不改写原对象）。 */
export function compareServedToLocal(served, local) {
  if (!served || !local || !local.exists) return { comparable: false };
  const servedMap = new Map((served.assets || []).filter((a) => a.path && a.status === 200 && a.sha256).map((a) => [a.path, a.sha256]));
  const localMap = new Map((local.assets || []).map((a) => [a.path, a.sha256]));
  const onlyServed = [...servedMap.keys()].filter((k) => !localMap.has(k));
  const onlyLocal = [...localMap.keys()].filter((k) => !servedMap.has(k));
  const changed = [...servedMap.keys()].filter((k) => localMap.has(k) && servedMap.get(k) !== localMap.get(k));
  return {
    comparable: true,
    index_matches: served.index_sha256 === local.index_sha256,
    assets_manifest_matches: served.assets_manifest_sha256 === local.manifest_sha256,
    only_served: onlyServed,
    only_local: onlyLocal,
    changed_assets: changed,
  };
}

/** 审计 JSON 顶层的通用生成信息（generatedAt 在脚本里保留旧字段）。 */
export function baseReportFields({ argv = process.argv, playwrightInfo, browserInfo, context } = {}) {
  return {
    command: commandInfo(argv),
    environment: {
      ...collectEnvironment(playwrightInfo),
      browser: browserInfo || null,
      context: context || null,
    },
  };
}
