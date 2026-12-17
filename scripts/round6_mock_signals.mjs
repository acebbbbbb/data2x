#!/usr/bin/env node
/**
 * Round6 mock signal 分类与核对（§8.1 / task-11 #4）。
 *
 * 目标：
 *   - data_source=real 不得有任何 mock 信号；mock/mixed 必须有可核对的 mock 分类；
 *   - data_source=mixed 还必须有 real 组成说明（real_components/composition_note）；
 *   - 分类包含 page.route、fixture response、synthetic DB、mock delay 等，写入 evidence JSON 的
 *     `mock_signals` 字段（由 producer wrapper 从 raw producer 输出自动扫描 + spec.mock_composition 声明合并）；
 *   - validator/checker 重新扫描 evidence JSON（忽略 wrapper 自己写的 mock_signals / 顶层 data_source），
 *     若声明与实际信号不符（real 却有 auto 信号、mock/mixed 无分类、mixed 无 real 组成、auto 分类未记录）则 FAIL。
 */
const MOCK_KEYS = new Set([
  'mocked',
  'mock',
  'mock_used',
  'mock_data_source',
  'mock_checks',
  'mock_checks_passed',
  'mock_tests',
  'mocked_responses',
  'mocked_fetch',
  'mocked_count',
  'mock_count',
  'mock_mode',
  'mock_routes',
  'page_route_mocks',
  'route_mocks',
  'fixture',
  'fixture_response',
  'fixture_responses',
  'fixture_server',
  'synthetic',
  'synthetic_db',
  'synthetic_data',
  'mock_delay',
  'mock_delay_ms',
  'mocked_delay',
  'mock_validation',
  'mock_checks_ok',
]);

function nonZeroish(v) {
  if (v === true) return true;
  if (typeof v === 'number') return v > 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s.length > 0 && !['false', '0', 'none', 'no', 'off', 'disabled', 'null'].includes(s);
  }
  return false;
}

function catFor(key, val) {
  const k = String(key).toLowerCase();
  const s = typeof val === 'string' ? val.toLowerCase() : '';
  if (k.includes('route') || s.includes('page.route') || s.includes('route.fulfill')) return 'page_route';
  if (k.includes('fixture') || s.includes('fixture')) return 'fixture_response';
  if (k.includes('synthetic') || s.includes('synthetic')) return 'synthetic_db';
  if (k.includes('delay') || s.includes('mock delay') || s.includes('mock_delay')) return 'mock_delay';
  if (s.includes('delay') && /mock|延迟/.test(s)) return 'mock_delay';
  return 'mocked_data';
}

/**
 * 扫描 raw evidence（忽略 wrapper 写出的顶层 metadata：data_source/mock_signals 等）。
 * 返回 {categories:[{category,detail,path}], realHints:[string]}。
 */
export function detectAutoMockSignals(json) {
  const categories = [];
  const realHints = [];
  const seen = new Set();
  const addCat = (cat, detail, p) => {
    const key = cat + '|' + detail;
    if (seen.has(key)) return;
    seen.add(key);
    categories.push({ category: cat, detail, path: p });
  };
  let nodes = 0;
  const MAX_NODES = 60000;
  const walk = (v, p, depth) => {
    if (nodes > MAX_NODES || depth > 8 || v === null || v === undefined) return;
    nodes += 1;
    if (Array.isArray(v)) {
      const lim = Math.min(v.length, 80);
      for (let i = 0; i < lim; i++) walk(v[i], `${p}[${i}]`, depth + 1);
      return;
    }
    if (typeof v === 'string') {
      const s = v;
      if (/page\.route|route\.fulfill|mock[ _-]?route/i.test(s)) addCat('page_route', `字符串含 page.route/mock route: ${s.slice(0, 120)}`, p);
      if (/fixture/i.test(s) && /mock|fixture[ _-]?response|fixture[ _-]?server/i.test(s)) addCat('fixture_response', `字符串含 fixture response/server: ${s.slice(0, 120)}`, p);
      if (/synthetic[ _-]?(db|database|sqlite|data)/i.test(s)) addCat(k0Db(s) ? 'synthetic_db' : 'mocked_data', `字符串含 synthetic DB/data: ${s.slice(0, 120)}`, p);
      if (/mock[ _-]?delay|artificial delay|mock delay/i.test(s)) addCat('mock_delay', `字符串含 mock delay: ${s.slice(0, 120)}`, p);
      if (/real[ _-]?qa|real[ _-]?cursor|real[ _-]?desktop|真实\s*QA/i.test(s) || /^real(\b|_)/i.test(s)) realHints.push(s.slice(0, 120));
      return;
    }
    if (typeof v !== 'object') return;
    for (const [k, val] of Object.entries(v)) {
      if (depth === 0 && k === 'mock_signals') continue; // wrapper 自己写的分类字段不算自动信号
      if (depth === 0 && k === 'mock_composition_manifest') continue; // 结构化 composition 声明（Round6）；不是 raw signal
      if (depth === 0 && k === 'data_source' && typeof val === 'string') continue; // canonical 声明（wrapper 写入的字符串）不算自动信号
      const kp = p ? `${p}.${k}` : k;
      const kl = k.toLowerCase();
      if (MOCK_KEYS.has(k) || /mock|fixture|synthetic/i.test(k)) {
        if (nonZeroish(val) && typeof val !== 'object') {
          addCat(catFor(k, val), `${kp}=${typeof val === 'string' ? val.slice(0, 100) : String(val)}`, kp);
        } else if (val && typeof val === 'object') {
          if (Array.isArray(val) && val.length) addCat(catFor(k, ''), `${kp} 数组 ${val.length} 项`, kp);
          else if (!Array.isArray(val) && Object.keys(val).length) addCat(catFor(k, ''), `${kp} 对象（${Object.keys(val).slice(0, 6).join(',')}）`, kp);
        }
      }
      if (kl === 'data_source') {
        if (typeof val === 'string') {
          const s = val.toLowerCase();
          if (s.includes('mock') || s.includes('fixture') || s.includes('synthetic')) addCat(catFor(k, s), `${kp}=${val}`, kp);
          if (s.includes('real')) realHints.push(`${kp}=${val}`);
        } else if (val && typeof val === 'object') {
          const kind = typeof val.kind === 'string' ? val.kind.toLowerCase() : '';
          if (kind.includes('mock') || kind.includes('fixture') || kind.includes('synthetic')) addCat(catFor(k, kind), `${kp}.kind=${val.kind}`, kp);
          if (kind.includes('real')) realHints.push(`${kp}.kind=${val.kind}`);
        }
      }
      if (kl === 'real_qa_checks' && typeof val === 'number' && val > 0) realHints.push(`real_qa_checks=${val}`);
      if (kl === 'real_cursor_checks' && typeof val === 'number' && val > 0) realHints.push(`real_cursor_checks=${val}`);
      if (kl === 'real_qa_data_source' && typeof val === 'string') realHints.push(`real_qa_data_source=${val.slice(0, 80)}`);
      walk(val, kp, depth + 1);
    }
  };
  function k0Db(s) {
    return /synthetic[ _-]?(db|database|sqlite)/i.test(s) || /synthetic.*(sqlite|db)/i.test(s);
  }
  walk(json, '', 0);
  return { categories, realHints: [...new Set(realHints)] };
}

function normCat(c, evidence) {
  if (typeof c === 'string') return { category: c, detail: '', evidence };
  if (c && typeof c === 'object') return { category: String(c.category || c.type || 'other'), detail: String(c.detail || c.description || c.note || ''), evidence };
  return null;
}

/**
 * producer wrapper 调用：从 raw JSON 自动扫描 + spec.mock_composition 声明合并，构造 canonical mock_signals。
 * specEntry.mock_composition: { categories:[{category,detail}] | ['page_route',...], mock?: [...], real:[{component,detail}|string], note? }
 */
export function buildMockSignals(json, kind, specEntry = {}) {
  const ds = specEntry.data_source;
  const auto = detectAutoMockSignals(json);
  const declared = specEntry.mock_composition && typeof specEntry.mock_composition === 'object' ? specEntry.mock_composition : {};
  const cats = [];
  const pushCat = (c) => {
    if (!c) return;
    const key = c.category + '|' + c.detail;
    if (!cats.some((x) => x.category + '|' + x.detail === key)) cats.push(c);
  };
  for (const c of auto.categories) pushCat(normCat(c, 'auto'));
  const declaredCats = [...(Array.isArray(declared.categories) ? declared.categories : []), ...(Array.isArray(declared.mock) ? declared.mock : [])];
  for (const c of declaredCats) pushCat(normCat(c, 'spec'));
  const real = [];
  const pushReal = (r, evidence) => {
    const obj = typeof r === 'string' ? { component: r, detail: '' } : r && typeof r === 'object' ? { component: String(r.component || r.name || r.scope || 'real'), detail: String(r.detail || r.description || r.note || '') } : null;
    if (!obj) return;
    if (!real.some((x) => x.component === obj.component && x.detail === obj.detail)) real.push({ ...obj, evidence });
  };
  for (const r of declared.real || declared.real_components || []) pushReal(r, 'spec');
  for (const h of auto.realHints) pushReal({ component: h, detail: 'raw evidence 标记' }, 'auto');
  if (ds === 'real' && cats.length > 0) {
    // 保留 auto/声明分类，交给 validator/checker 判 FAIL（不掩盖 mismatch）
  }
  return {
    data_source: ds,
    categories: cats,
    real_components: real,
    composition_note: declared.note ?? specEntry.data_source_note ?? null,
    auto_detected_categories: auto.categories.map((c) => c.category),
    source: 'round6 producer wrapper（raw evidence 自动扫描 + spec.mock_composition 声明）',
  };
}

/**
 * validator / checker 共用：核对 evidence JSON 的 data_source 与 mock_signals 分类、实际 raw 信号。
 * 返回 issues：[{severity:'fail'|'warn', code, message}]。
 */
export function validateMockSignals(json) {
  const issues = [];
  const fail = (code, message) => issues.push({ severity: 'fail', code, message });
  const warn = (code, message) => issues.push({ severity: 'warn', code, message });
  if (!json || typeof json !== 'object') return [{ severity: 'fail', code: 'not-object', message: 'not object' }];
  const ds = json.data_source;
  if (!['real', 'mock', 'mixed'].includes(ds)) fail('data_source', `data_source 缺失/非法: ${JSON.stringify(ds)}`);
  const ms = json.mock_signals;
  if (!ms || typeof ms !== 'object' || Array.isArray(ms)) {
    fail('mock_signals-missing', 'evidence JSON 缺 mock_signals 分类对象（producer wrapper 必须写入；data_source=real 也需空分类）');
    return issues;
  }
  if (ms.data_source !== undefined && ms.data_source !== ds) fail('mock_signals-ds', `mock_signals.data_source=${JSON.stringify(ms.data_source)} ≠ data_source=${JSON.stringify(ds)}`);
  const cats = Array.isArray(ms.categories) ? ms.categories : null;
  const real = Array.isArray(ms.real_components) ? ms.real_components : null;
  if (!cats) fail('mock_signals-categories', 'mock_signals.categories 缺失/非数组');
  if (!real) fail('mock_signals-real', 'mock_signals.real_components 缺失/非数组');
  const auto = detectAutoMockSignals(json);
  const autoCats = [...new Set(auto.categories.map((c) => c.category))];
  const recCats = (cats || []).map((c) => (typeof c === 'string' ? c : c && c.category)).filter(Boolean);
  const recSet = new Set(recCats);

  // Round6 EVIDENCE-QUALITY-06: explicit structured composition manifest
  // (schema data2x.mock-composition/v1) is independently validated; when valid it replaces the
  // opaque "spec-only" warning with a structured pass. Missing/invalid structure still fails.
  let structuredComposition = false;
  const comp = json.mock_composition_manifest;
  if (comp !== undefined && comp !== null) {
    let compOk = true;
    const cf = (code, msg) => { compOk = false; fail(`composition-${code}`, msg); };
    if (!comp || typeof comp !== 'object' || Array.isArray(comp)) cf('object', 'mock_composition_manifest 不是对象');
    else {
      if (comp.schema !== 'data2x.mock-composition/v1') cf('schema', `mock_composition_manifest.schema=${JSON.stringify(comp.schema)} ≠ data2x.mock-composition/v1`);
      if (comp.data_source !== ds) cf('data-source', `mock_composition_manifest.data_source=${JSON.stringify(comp.data_source)} ≠ data_source=${JSON.stringify(ds)}`);
      const cc = Array.isArray(comp.categories) ? comp.categories : null;
      const cr = Array.isArray(comp.real_components) ? comp.real_components : null;
      const eps = Array.isArray(comp.endpoints) ? comp.endpoints : null;
      if (!cc) cf('categories-missing', 'mock_composition_manifest.categories 缺失/非数组');
      if (!cr) cf('real-missing', 'mock_composition_manifest.real_components 缺失/非数组');
      if (!eps || eps.length === 0) cf('endpoints-missing', 'mock_composition_manifest.endpoints 缺失/为空（需逐 endpoint/fixture 标明来源）');
      const allowedCats = ['page_route', 'fixture_response', 'synthetic_db', 'mock_delay', 'mocked_data'];
      for (const c of cc || []) {
        if (!c || typeof c !== 'object') { cf('category-item', 'composition.categories[] 元素不是对象'); continue; }
        if (!allowedCats.includes(c.category)) cf('category-value', `composition.categories[].category 非法: ${JSON.stringify(c.category)}`);
        if (!(typeof c.detail === 'string' && c.detail.trim())) cf('category-detail', `composition.categories[${c.category || '?'}].detail 缺失`);
      }
      for (const r of cr || []) {
        if (!r || typeof r !== 'object') { cf('real-item', 'composition.real_components[] 元素不是对象'); continue; }
        if (!(typeof (r.component || r.name) === 'string' && String(r.component || r.name).trim())) cf('real-component', 'composition.real_components[].component 缺失');
      }
      let mockEp = 0, realEp = 0;
      for (const e of eps || []) {
        if (!e || typeof e !== 'object') { cf('endpoint-item', 'composition.endpoints[] 元素不是对象'); continue; }
        if (!(typeof e.endpoint === 'string' && e.endpoint.trim())) cf('endpoint-name', 'composition.endpoints[].endpoint 缺失');
        if (!['mock', 'real'].includes(e.source)) cf('endpoint-source', `composition.endpoints[${e.endpoint || '?'}].source 必须是 mock|real，实际 ${JSON.stringify(e.source)}`);
        else if (e.source === 'mock') mockEp += 1; else realEp += 1;
      }
      if (ds === 'mixed' && (mockEp === 0 || realEp === 0)) cf('mixed-endpoints', `data_source=mixed 的 composition.endpoints 必须同时含 mock 与 real 来源（实际 mock=${mockEp}, real=${realEp}）`);
      if (ds === 'mock' && mockEp === 0) cf('mock-endpoints', 'data_source=mock 的 composition.endpoints 至少需 1 个 mock source');
      if (ds === 'real' && realEp === 0) cf('real-endpoints', 'data_source=real 的 composition.endpoints 至少需 1 个 real source');
      if (ds === 'real') {
        if ((cc || []).length > 0) cf('real-with-mock', 'data_source=real 但 composition.categories 非空');
        if (eps && eps.some((e) => e && e.source === 'mock')) cf('real-has-mock-endpoint', 'data_source=real 但 composition.endpoints 含 source=mock');
      }
      if (ds === 'mock' || ds === 'mixed') {
        if (!cc || cc.length === 0) cf('mock-missing-categories', `data_source=${ds} 但 composition.categories 为空`);
        const compCats = [...new Set((cc || []).map((c) => c && c.category).filter(Boolean))];
        // mock_signals declarations must carry exactly the structured manifest categories (no hidden category, no undeclared).
        const missingInSignals = compCats.filter((c) => !recSet.has(c));
        const extraInSignals = recCats.filter((c) => !compCats.includes(c));
        if (missingInSignals.length) cf('categories-not-in-signals', `composition.categories 未在 mock_signals.categories 记录: ${missingInSignals.join(',')}`);
        if (extraInSignals.length) cf('signals-not-in-composition', `mock_signals.categories 未在 composition.categories 声明: ${extraInSignals.join(',')}`);
        for (const c of autoCats) if (!compCats.includes(c)) cf('auto-not-in-composition', `raw 自动检测到 mock 分类 ${c}，但 composition.categories 未声明`);
        if (ds === 'mixed') {
          if (!cr || cr.length === 0) cf('mixed-missing-real', 'data_source=mixed 但 composition.real_components 为空');
          const compRealNames = (cr || []).map((r) => r && String(r.component || r.name || '').trim()).filter(Boolean);
          const sigRealNames = (real || []).map((r) => r && String(r.component || r.name || (typeof r === 'string' ? r : '') || '').trim()).filter(Boolean);
          if (sigRealNames.length === 0) cf('mixed-signals-no-real', 'data_source=mixed 的 mock_signals.real_components 为空（必须列出真实 QA/页面/API 组成）');
          if (compRealNames.length === 0) cf('composition-no-real', 'data_source=mixed 的 composition.real_components 无有效 component');
        }
      }
      if (!(typeof comp.provenance === 'string' && comp.provenance.trim())) cf('provenance-missing', 'composition.provenance 缺失（需标明 owner raw / adopt-structured-from-spec / 来源文件）');
      if (!(typeof comp.note === 'string' && comp.note.trim())) cf('note-missing', 'composition.note 缺失');
      if (compOk) {
        structuredComposition = true;
        issues.push({ severity: 'pass', code: 'composition-consistent', message: `structured composition manifest 独立校验通过（categories=${recCats.join(',')}；endpoints；provenance=${comp.provenance}）` });
      }
    }
  }
  if (ds === 'real') {
    if ((cats || []).length > 0) fail('real-with-mock', `data_source=real 但 mock_signals.categories 非空: ${recCats.join(',')}`);
    if (autoCats.length > 0) fail('real-auto-mock', `data_source=real 但 raw evidence 检测到 mock 信号: ${autoCats.join(',')}（${auto.categories.slice(0, 3).map((c) => c.path).join(', ')}）`);
    if ((cats || []).length === 0 && autoCats.length === 0) issues.push({ severity: 'pass', code: 'real-consistent', message: 'data_source=real 且无 mock 信号' });
  } else if (ds === 'mock' || ds === 'mixed') {
    if (!cats || cats.length === 0) fail('mock-missing-signal', `data_source=${ds} 但 mock_signals.categories 为空（必须声明可核对的 mock 分类）`);
    for (const c of autoCats) if (!recSet.has(c)) fail('mock-auto-unrecorded', `raw evidence 自动检测到 mock 分类 ${c}，但 evidence.mock_signals.categories 未包含（声明与实际不符）`);
    if (ds === 'mixed') {
      if (!real || real.length === 0) fail('mixed-missing-real', 'data_source=mixed 但 mock_signals.real_components 为空（必须提供可核对的 real 组成说明）');
      if (!(typeof ms.composition_note === 'string' && ms.composition_note.trim()) && !(typeof json.data_source_note === 'string' && json.data_source_note.trim())) {
        warn('mixed-no-note', 'data_source=mixed 无 composition_note/data_source_note 说明');
      }
    }
    if (autoCats.length === 0 && cats && cats.length > 0 && !structuredComposition) warn('mock-signals-spec-only', `data_source=${ds} 的 mock 分类来自 spec/声明配置（raw 自动扫描未命中，且无结构化 composition manifest 可独立核对）；已按 producer 配置记录`);
    if (cats && cats.length > 0 && recCats.length > 0) issues.push({ severity: 'pass', code: 'mock-consistent', message: `data_source=${ds} 分类=${recCats.join(',')} real_components=${(real || []).length}` });
  }
  return issues;
}

export function mockSignalsForManifest(json) {
  return json && json.mock_signals && typeof json.mock_signals === 'object' ? json.mock_signals : null;
}
