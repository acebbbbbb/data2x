/**
 * Round 6 EVIDENCE-QUALITY-06：逐条 assertion records 的 schema / recorder / 独立重算与校验 helper。
 *
 * 设计目标（任务书 §7）：
 *   - producer（scripts/frontend_audit.mjs）为每条断言输出稳定 id、ok、observed、expected 与
 *     scenario/viewport/route/page/check 作用域；pass 与 fail 都进 records；
 *   - total/passed/failed 可由 assertion_records 独立重算（不信任 runtime counter）；
 *   - id 由 scenario/viewport/route/check 稳定派生，不含序号/时间（极少数同 scope 同 check 重复
 *     才追加 `~2` 后缀以保证唯一，用于批量重复失败；正常通过路径不会出现）；
 *   - selftest 用同一个 recorder/重算/校验函数验证 schema 完整性、id 唯一/稳定、计数一致、
 *     人为翻转 ok / 篡改 id 能被校验器检出；checker（evidence-consistency）另做独立实现。
 *
 * 该模块是纯 JS（无浏览器/Node IO 依赖），audit producer 与 selftest 共用；不读取外部文件。
 */

export const ASSERTION_RECORDS_SCHEMA = 'data2x.assertion-records/v1';

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const nonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

/** 把路由 path 规范化成稳定 route 段（去掉 query/hash；route 用于 id，page 保留完整 path）。 */
export function routePathOf(pagePath) {
  const s = String(pagePath == null ? '' : pagePath);
  const q = s.indexOf('?');
  const h = s.indexOf('#');
  let end = s.length;
  if (q >= 0) end = Math.min(end, q);
  if (h >= 0) end = Math.min(end, h);
  return s.slice(0, end) || s;
}

/** 稳定 id：由 scenario + viewport + route + check 派生；不包含序号/时间。 */
export function stableAssertionId({ scenario, viewport, route, check } = {}) {
  const part = (v) => String(v == null ? '' : v).replace(/\|/g, '/').trim();
  return [scenario, viewport, route, check].map(part).join('|');
}

/** JSON 安全复制，保证 observed/expected 原样进入 JSON 且不含 undefined。 */
function jsonClone(value, label) {
  if (value === undefined) throw new Error(`assertion record ${label} 不得为 undefined`);
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/**
 * @param {{onFail?: (message: string, record: object) => void}} opts
 */
export function createAssertionRecorder(opts = {}) {
  const onFail = typeof opts.onFail === 'function' ? opts.onFail : null;
  const records = [];
  const usedBaseIds = new Map();

  /**
   * 追加一条 assertion record。
   * 必填：scenario, viewport, route, page, check, title, ok(boolean), observed, expected。
   * fail 时 message 必填（缺省用 title）。
   */
  function record(input) {
    const it = input || {};
    for (const k of ['scenario', 'viewport', 'route', 'page', 'check', 'title']) {
      if (!nonEmptyString(it[k])) throw new Error(`assertion record 缺少非空字符串字段 ${k} (check=${String(it.check)})`);
    }
    if (typeof it.ok !== 'boolean') throw new Error(`assertion record ${it.check}: ok 必须是 boolean`);
    if (!hasOwn(it, 'observed') || it.observed === undefined) throw new Error(`assertion record ${it.check}: 缺少 observed`);
    if (!hasOwn(it, 'expected') || it.expected === undefined) throw new Error(`assertion record ${it.check}: 缺少 expected`);
    const observed = jsonClone(it.observed, 'observed');
    const expected = jsonClone(it.expected, 'expected');
    const baseId = stableAssertionId({ scenario: it.scenario, viewport: it.viewport, route: it.route, check: it.check });
    const n = (usedBaseIds.get(baseId) || 0) + 1;
    usedBaseIds.set(baseId, n);
    const id = n === 1 ? baseId : `${baseId}~${n}`;
    const message = it.ok ? null : nonEmptyString(it.message) ? it.message : it.title;
    const rec = {
      id,
      scenario: it.scenario,
      viewport: it.viewport,
      route: it.route,
      page: it.page,
      check: it.check,
      title: it.title,
      ok: it.ok,
      observed,
      expected,
      message,
    };
    records.push(rec);
    if (!it.ok && onFail) onFail(message, rec);
    return rec;
  }

  return {
    record,
    records,
    summary: () => summarizeAssertionRecords(records),
    validate: (opts2 = {}) => validateAssertionRecords(records, opts2),
  };
}

/**
 * 从 records 独立重算 total/passed/failed/unique ids/维度计数。checker 可照此实现。
 * 注意：invalid record（ok 非 boolean）不计入 passed/failed，但 total 仍为数组长度，并由 validate 报错。
 */
export function summarizeAssertionRecords(records) {
  const arr = Array.isArray(records) ? records : [];
  let passed = 0;
  let failed = 0;
  const idCounts = new Map();
  const byScenario = {};
  const byViewport = {};
  for (const r of arr) {
    if (!r || typeof r !== 'object') continue;
    if (nonEmptyString(r.id)) idCounts.set(r.id, (idCounts.get(r.id) || 0) + 1);
    if (r.ok === true) passed++;
    else if (r.ok === false) failed++;
    for (const [bucket, key] of [
      [byScenario, r.scenario],
      [byViewport, r.viewport],
    ]) {
      if (!nonEmptyString(key)) continue;
      if (!bucket[key]) bucket[key] = { total: 0, passed: 0, failed: 0 };
      bucket[key].total++;
      if (r.ok === true) bucket[key].passed++;
      else if (r.ok === false) bucket[key].failed++;
    }
  }
  const dup = [];
  for (const [id, c] of idCounts) if (c > 1) dup.push(id);
  dup.sort();
  return {
    schema: ASSERTION_RECORDS_SCHEMA,
    total: arr.length,
    passed,
    failed,
    ok: failed === 0 && arr.length === passed,
    unique_ids: idCounts.size,
    duplicate_ids: dup,
    by_scenario: byScenario,
    by_viewport: byViewport,
  };
}

/**
 * 校验 records 完整性并可选地与声明值/ failures 数组交叉核对。
 *
 * @param {Array} records
 * @param {{
 *   declared?: {total?:number, passed?:number, failed?:number, ok?:boolean, unique_ids?:number, duplicate_ids?:string[]},
 *   failures?: string[],
 *   exit_code?: number|null,
 *   requirePassMessageNull?: boolean,
 * }} opts
 * @returns {{ok:boolean, errors:string[], recomputed:object}}
 */
export function validateAssertionRecords(records, opts = {}) {
  const errors = [];
  if (!Array.isArray(records)) {
    return { ok: false, errors: ['assertion_records 不是数组'], recomputed: summarizeAssertionRecords([]) };
  }
  const seen = new Map();
  records.forEach((r, i) => {
    const tag = r && r.id ? r.id : `#${i}`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      errors.push(`${tag}: record 不是对象`);
      return;
    }
    for (const k of ['id', 'scenario', 'viewport', 'route', 'page', 'check', 'title']) {
      if (!nonEmptyString(r[k])) errors.push(`${tag}: 缺少非空字符串字段 ${k}`);
    }
    if (typeof r.ok !== 'boolean') errors.push(`${tag}: ok 不是 boolean (${JSON.stringify(r.ok)})`);
    if (!hasOwn(r, 'observed') || r.observed === undefined) errors.push(`${tag}: 缺少 observed`);
    if (!hasOwn(r, 'expected') || r.expected === undefined) errors.push(`${tag}: 缺少 expected`);
    if (r.ok === false && !nonEmptyString(r.message)) errors.push(`${tag}: fail record 缺少 message`);
    if (r.ok === true && opts.requirePassMessageNull && r.message != null) errors.push(`${tag}: pass record message 应为 null`);
    if (nonEmptyString(r.id) && nonEmptyString(r.scenario) && nonEmptyString(r.viewport) && nonEmptyString(r.route) && nonEmptyString(r.check)) {
      const base = stableAssertionId({ scenario: r.scenario, viewport: r.viewport, route: r.route, check: r.check });
      if (!(r.id === base || new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}~\\d+$`).test(r.id))) {
        errors.push(`${tag}: id 不能由 scenario/viewport/route/check 稳定派生（期望 ${base} 或 ${base}~N）`);
      }
    }
    if (nonEmptyString(r.id)) seen.set(r.id, (seen.get(r.id) || 0) + 1);
  });
  const duplicates = [...seen.entries()].filter(([, c]) => c > 1).map(([id]) => id);
  if (duplicates.length) errors.push(`assertion id 重复: ${duplicates.slice(0, 5).join(', ')}${duplicates.length > 5 ? ' …' : ''}`);

  const recomputed = summarizeAssertionRecords(records);
  const declared = opts.declared || null;
  if (declared) {
    for (const k of ['total', 'passed', 'failed']) {
      if (typeof declared[k] === 'number' && declared[k] !== recomputed[k]) {
        errors.push(`declared.${k}=${declared[k]} 与 records 重算值 ${recomputed[k]} 不一致`);
      }
    }
    if (typeof declared.ok === 'boolean' && declared.ok !== recomputed.ok) {
      errors.push(`declared.ok=${declared.ok} 与 records 重算值 ${recomputed.ok} 不一致`);
    }
    if (typeof declared.unique_ids === 'number' && declared.unique_ids !== recomputed.unique_ids) {
      errors.push(`declared.unique_ids=${declared.unique_ids} 与 records 重算值 ${recomputed.unique_ids} 不一致`);
    }
    if (Array.isArray(declared.duplicate_ids)) {
      const a = [...declared.duplicate_ids].sort().join('\n');
      const b = [...recomputed.duplicate_ids].sort().join('\n');
      if (a !== b) errors.push(`declared.duplicate_ids 与 records 重算值不一致`);
    }
  }
  if (Array.isArray(opts.failures)) {
    if (opts.failures.length !== recomputed.failed) {
      errors.push(`failures.length=${opts.failures.length} 与 records.failed=${recomputed.failed} 不一致`);
    }
    const recFailMsgs = records.filter((r) => r && r.ok === false).map((r) => r.message);
    for (let i = 0; i < Math.min(recFailMsgs.length, opts.failures.length); i++) {
      if (recFailMsgs[i] !== opts.failures[i]) {
        errors.push(`failures[${i}] 与 fail record.message 不一致`);
        break;
      }
    }
  }
  if (typeof opts.exit_code === 'number' && opts.exit_code !== 2) {
    const expectedExit = recomputed.failed > 0 ? 1 : 0;
    if (opts.exit_code !== expectedExit) errors.push(`exit_code=${opts.exit_code} 与 records 推导值 ${expectedExit} 不一致`);
  }
  return { ok: errors.length === 0, errors, recomputed };
}
