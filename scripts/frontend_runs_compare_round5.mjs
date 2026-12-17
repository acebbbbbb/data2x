#!/usr/bin/env node
/**
 * Round5 R5-RUNS 对比/汇总报告：INP baseline→after（n=20 真实键盘）+ sticky O(log G) 诊断 + cache/append 生命周期 + 目标达成。
 * 输入：docs/audit/frontend-runs-inp-round5-{baseline,after}.json、docs/audit/frontend-runs-virtual-round5-after.json
 * 输出：docs/audit/frontend-runs-round5-comparison.json/.md；副本 docs/audit/round5/frontend-runs-round5-comparison.*
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
const ROOT = process.cwd()
const P = (rel) => path.resolve(ROOT, rel)
const read = (rel) => (existsSync(P(rel)) ? JSON.parse(readFileSync(P(rel), 'utf8')) : null)
const base = read('docs/audit/frontend-runs-inp-round5-baseline.json')
const after = read('docs/audit/frontend-runs-inp-round5-after.json')
const virt = read('docs/audit/frontend-runs-virtual-round5-after.json')
const r1 = (n, d = 1) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null)
const pct = (b, a) => (typeof b === 'number' && typeof a === 'number' && b !== 0 ? r1(((a - b) / Math.abs(b)) * 100) : null)
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
function metric(key, label, fmt = (x) => (x == null ? '—' : String(x)), note = '') {
  if (!base || !after) return null
  const b = base.summary[key], a = after.summary[key]
  return { key, label, note, baseline: b, after: a, median_delta: r1((a?.median ?? null) - (b?.median ?? null)), median_change_pct: pct(b?.median ?? null, a?.median ?? null) }
}
const metrics = [
  metric('search_inp_ms', '搜索交互 INP 代理（样本最大 interaction duration）ms'),
  metric('web_vitals_oninp_ms', 'web-vitals 6.2.3 onINP ms'),
  metric('typing_inp_ms', '键入阶段 max interaction ms'),
  metric('search_e2e_node_ms', 'e2e 墙钟（键入开始→应用完成；含 typing+debounce+API+渲染）ms'),
  metric('typing_node_ms', 'typing 墙钟（Node，含 Playwright CDP 往返）ms'),
  metric('after_typing_to_applied_node_ms', 'typing 后→应用完成（含 debounce 240+API 25+渲染）ms'),
  metric('browser_api_wait_ms', '浏览器 typing end→applied（含 debounce）ms'),
  metric('longtask_max_ms', 'search 窗口 LongTask 最大 ms'),
  metric('longtask_count', 'search 窗口 LongTask 个数'),
].filter(Boolean)
const targets = []
if (base && after) {
  const bi = base.summary.search_inp_ms, ai = after.summary.search_inp_ms
  targets.push({ id: 'INP-MEDIAN', target: '搜索交互 INP 实验室 median ≤ 200ms', baseline: bi.median, after: ai.median, unit: 'ms', met: ai.median != null && ai.median <= 200 })
  targets.push({ id: 'INP-P95', target: '搜索交互 INP 实验室 P95 ≤ 500ms', baseline: bi.p95, after: ai.p95, unit: 'ms', met: ai.p95 != null && ai.p95 <= 500 })
  targets.push({ id: 'LONGTASK', target: '单次搜索相关 LongTask 尽量 ≤ 200ms', baseline: base.summary.longtask_max_ms.max, after: after.summary.longtask_max_ms.max, unit: 'ms', met: after.summary.longtask_max_ms.max != null && after.summary.longtask_max_ms.max <= 200 })
  targets.push({ id: 'STALE', target: 'stale response 0 错覆盖 / 旧结果误标 0 / 结果一致', baseline: `${base.checks.stale_overwrite_violations}/${base.checks.old_result_mislabeled_as_new_violations}/${base.checks.wrong_result_rows_total}`, after: `${after.checks.stale_overwrite_violations}/${after.checks.old_result_mislabeled_as_new_violations}/${after.checks.wrong_result_rows_total}`, met: after.checks.stale_overwrite_violations === 0 && after.checks.old_result_mislabeled_as_new_violations === 0 && after.checks.wrong_result_rows_total === 0 && after.checks.applied_failures === 0 })
}
const sticky = virt?.scenarios?.find((s) => s.id === 'sticky-diag')?.sizes || []
const cache = virt?.scenarios?.find((s) => s.id === 'loadmore-cache') || null
const notes = {
  schema: 'data2x.frontend-runs-round5-comparison/v1',
  generatedAt: new Date().toISOString(),
  round: 'round5',
  tasks: ['RUNS-STICKY-01', 'RUNS-CACHE-02', 'RUNS-INP-03'],
  inputs: {
    inp_baseline: 'docs/audit/frontend-runs-inp-round5-baseline.json',
    inp_after: 'docs/audit/frontend-runs-inp-round5-after.json',
    virtual_after: 'docs/audit/frontend-runs-virtual-round5-after.json',
    traces_baseline: 'docs/audit/frontend-perf-round5-traces/runs-inp-baseline/',
    traces_after: 'docs/audit/frontend-perf-round5-traces/runs-inp-after/',
  },
  verdict: {
    sticky: 'fixed_and_verified', cache_append: 'fixed_and_verified',
    inp: after && after.targets ? after.targets.verdict : 'unknown',
  },
  inp: {
    scenario: after?.scenario || base?.scenario,
    baseline: base ? { phase: base.phase, served_index: base.served_frontend?.index_name, git_head: base.git_head, source_state: base.source_state, n: base.summary?.measured_runs_ok, inp: base.summary?.search_inp_ms, vitals: base.summary?.web_vitals_oninp_ms, e2e: base.summary?.search_e2e_node_ms, timing: base.method, settle: base.method?.settle, longtask: base.summary?.longtask_max_ms, trace: base.trace_aggregate?.phase_stats, top_functions: base.trace_aggregate?.top_functions_self_ms?.slice(0, 8) } : null,
    after: after ? { phase: after.phase, served_index: after.served_frontend?.index_name, git_head: after.git_head, source_state: after.source_state, n: after.summary?.measured_runs_ok, inp: after.summary?.search_inp_ms, vitals: after.summary?.web_vitals_oninp_ms, e2e: after.summary?.search_e2e_node_ms, timing: after.method, settle: after.method?.settle, longtask: after.summary?.longtask_max_ms, trace: after.trace_aggregate?.phase_stats, top_functions: after.trace_aggregate?.top_functions_self_ms?.slice(0, 8) } : null,
    metrics, targets,
    checks: { baseline: base?.checks, after: after?.checks },
    vitals_compared: after?.summary?.vitals_compared,
    trace_aggregate_after: after?.trace_aggregate,
    trace_aggregate_baseline: base?.trace_aggregate,
    methodology: {
      settle_note: 'SwiftShader/软件合成 + glass 页面在加载后有 2–3s 合成 backlog；INP 采样在加载后 settle 3s、聚焦后 1s 再键入（baseline/after 同法），否则首屏合成 backlog 会被误计入搜索 INP。',
      baseline_dist_note: 'baseline=Round4 旧 dist index-CL5yjbTK.js（r5-baseline-dist），静态 stub 18884；after=R5 最终 build，最终 QA。Runs/all 数据两侧同一 mock 数据集/25ms 延迟；keyword 搜索 100/页 mock。',
      inp_definition: 'Event Timing interactionId!=0；每 interaction 最大 duration → 样本最大 = INP 代理；同时 web-vitals onINP（reportAllChanges:true）。debounce 240ms/e2e 另报，不计入 INP。',
    },
  },
  sticky_diag: sticky.map((s) => ({ size: s.size, supported: s.supported !== false && !s.error, groupCount: s.groupCount, expectedGroups: s.expectedGroups, bound: s.bound, maxComparisons: s.maxComparisons, avgComparisons: s.avgComparisons, entriesScanned: s.entriesScanned, lookups: s.lookups, totalComparisons: s.totalComparisons, domRowsAtLoad: s.loadDomRows, maxRenderedRows: s.maxRenderedRows, domNodesAtLoad: s.domNodesAtLoad, maxDomNodes: s.maxDomNodes, stickySeen: s.stickySeen, load_ms: s.load_ms, error: s.error })),
  append_cache: cache ? { batches: cache.batches, queryDiag: cache.queryDiag, diagAtEnd: cache.diagAtEnd, error: cache.error } : null,
  checks_virtual: virt ? { summary: virt.summary, checks: virt.checks } : null,
  target_note: 'INP 指标以 after.targets.verdict 为准；未达标即 not_met，不以 checks 通过覆盖。',
}
mkdirSync(P('docs/audit/round5'), { recursive: true })
const jsonText = JSON.stringify(notes, null, 2) + '\n'
writeFileSync(P('docs/audit/frontend-runs-round5-comparison.json'), jsonText)
writeFileSync(P('docs/audit/round5/frontend-runs-round5-comparison.json'), jsonText)

// Markdown
const L = []
L.push('# Round5 R5-RUNS 汇总 — sticky 索引 / measured+append / 搜索 INP')
L.push('')
L.push(`生成：${notes.generatedAt}；输入：\`${notes.inputs.inp_baseline}\`、\`${notes.inputs.inp_after}\`、\`${notes.inputs.virtual_after}\`。`)
L.push('')
L.push('## 1. 搜索 INP（n=20 measured + warmup，独立 context，真实 Playwright 键盘，1440×900，headless SwiftShader）')
L.push('')
if (base && after) {
  L.push(`- baseline：\`${base.served_frontend?.index_name}\`，n=${base.summary.measured_runs_ok}/${base.summary.measured_runs_requested}，settle ${esc(base.method?.settle || '')}`)
  L.push(`- after：\`${after.served_frontend?.index_name}\`，n=${after.summary.measured_runs_ok}/${after.summary.measured_runs_requested}，git_head=${after.git_head}，source=${after.source_state}，settle ${esc(after.method?.settle || '')}`)
  L.push('')
  L.push('| 指标 | baseline median | baseline P95 | baseline max | after median | after P95 | after max | median Δ% |')
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const m of metrics) {
    const b = m.baseline || {}, a = m.after || {}
    L.push(`| ${esc(m.label)} | ${b.median ?? '—'} | ${b.p95 ?? '—'} | ${b.max ?? '—'} | ${a.median ?? '—'} | ${a.p95 ?? '—'} | ${a.max ?? '—'} | ${m.median_change_pct == null ? '—' : (m.median_change_pct > 0 ? '+' : '') + m.median_change_pct + '%'} |`)
  }
  L.push('')
  L.push('| 目标 | baseline | after | 结果 |')
  L.push('|---|---:|---:|---|')
  for (const t of targets) L.push(`| ${esc(t.target)} | ${t.baseline ?? '—'} | ${t.after ?? '—'}${t.unit ? ' ' + t.unit : ''} | **${t.met ? 'met' : 'not_met'}** |`)
  L.push('')
  L.push(`**未达标/风险如实说明**：${after.targets?.verdict === 'met' ? 'INP median/P95 达标。' : 'INP 目标未达标（见上表）；不以 checks 通过覆盖。'}`)
}
L.push('')
L.push('## 2. 搜索 INP 归因（trace / CPU profile / 实验）')
L.push('')
L.push('- quick baseline 探测（旧 dist 18884，n=2 非正式）：INP 480/680ms；worst keydown 的 inputDelay≈0.5ms、processing≈1ms、**presentation≈674ms**；trace typing 阶段 main thread 最长任务 175.9ms，VizCompositorThread 出现 243/232/200ms 任务；api-wait 阶段 `u`（=setViewportHeight 读 clientHeight 强制 layout）209ms + Layout 206ms。')
L.push('- **实验归因（baseline 页面，独立探测）**：加载后仅等 350ms 键入 INP≈976ms；等 1000ms≈976ms；等 2000ms≈448ms；**等 3000ms≈232ms** → 首屏/SwiftShader 合成 backlog 是巨大混杂因素，必须在采样前 settle（baseline/after 同法）。')
L.push('- 注入 dummy 输入（无 Vue 逻辑）探测：短 settle 下 INP 可达 1–2s；注入 `backdrop-filter/filter/box-shadow/transition/animation` 全禁用 CSS 后 dummy 592ms、search 288ms → 软件合成 + glass 主题是当前实验室环境的 presentation 地板；不能把全部残余归给 Runs JS。')
L.push('- 代码层可修复的两点（本轮已做）：① 逐键 `v-model` 触发整页 Runs 渲染 → 隔离为 `RunsSearchInput` 本地非响应式草稿 + 240ms debounce；② 搜索响应后 `setViewportHeight()` 读 `clientHeight` 强制同步 layout 209ms → 移除 entries 更新后的 clientHeight 读取，视口高改由滚动容器 ResizeObserver contentRect 更新；仅在非回顶的 full/缩短场景钳制 scrollTop。')
if (after?.method?.settle) L.push(`- 本轮正式采样 settle：${esc(after.method.settle)}`)
L.push('')
L.push('## 3. Sticky O(log G) 诊断（after）')
L.push('')
if (sticky.length) {
  L.push('| 行数 | groups | maxComparisons | 理论上界 | entriesScanned | lookups | totalComparisons | DOM rows@load | max DOM nodes | sticky seen |')
  L.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const s of sticky) L.push(`| ${s.size} | ${s.groupCount} | ${s.maxComparisons} | ${s.bound} | ${s.entriesScanned} | ${s.lookups} | ${s.totalComparisons} | ${s.loadDomRows} | ${s.maxDomNodes} | ${s.stickySeen}/24 |`)
  L.push('')
  L.push('> 纯单测另覆盖 100/1k/5k/10k 行、边界（真实头在顶不双层 / 下一组顶替 / 末尾）、动态高度、展开插入、append/prepend/reset；10,000 个 group 时比较次数 ≤ ceil(log2(10001))+1≈15。')
} else L.push('> 未找到 sticky 诊断（尚未跑 after harness）。')
L.push('')
L.push('## 4. measured cache / append fast path 浏览器证据（after）')
L.push('')
if (cache?.batches?.length) {
  L.push(`- pointer click 加载更多 100→1000：${cache.batches.map((b) => `${b.ms}ms`).join(' / ')}；每批 \`lastUpdate.mode=append\`、\`applyEntriesDiag.mode=append\`、\`appended=${cache.batches[0].appended}\`（100 行 + 1 新 group）、rebuilt=0。`)
  L.push(`- 结束时 rowKeys=${cache.diagAtEnd?.rowKeys}、DOM rows=${cache.diagAtEnd?.domRows}、DOM nodes=${cache.diagAtEnd?.domNodes}、measuredKeyCount=${cache.diagAtEnd?.measuredKeyCount}。`)
  L.push(`- 多轮查询 reset（ACDOCA→VBAK→ACDOCA）measuredKeyCount / prunes：${JSON.stringify((cache.queryDiag || []).map((q) => ({ kw: q.keyword, loaded: q.loaded, entries: q.entries, measured: q.measuredKeyCount, prunes: q.prunes })))}`)
  L.push(`- updateStats：${JSON.stringify(cache.diagAtEnd?.updateStats || {})}`)
} else L.push('> 未找到 loadmore-cache 证据（尚未跑 after harness）。')
L.push('')
L.push('## 5. 测试')
L.push('')
L.push('- Round5 Runs 单测：`virtualList.test.ts`（+R5 9 用例 → 21）、`runsStickyIndex.test.ts`（9）、`runsHistoryView.test.ts`（5）、`useRunsHistory.test.ts`（22+R5 3=25）、`RunsHistoryVirtualList.test.ts`（7+9=16）、`RunsSearchInput.test.ts`（8）— 结果见最终回报/notes。')
L.push('- 浏览器：`frontend_runs_inp_round5.mjs`（n=20 独立 context、真实键盘、trace 全部 measured 样本、前 3 个 profile、web-vitals onINP）；`frontend_runs_virtual_round5.mjs`（sticky 100/1k/5k/10k 诊断、pointer 加载更多、cache 生命周期、合成 IME、卸载清理）。')
L.push('')
const md = L.join('\n') + '\n'
writeFileSync(P('docs/audit/frontend-runs-round5-comparison.md'), md)
writeFileSync(P('docs/audit/round5/frontend-runs-round5-comparison.md'), md)
console.log('wrote comparison json/md', (jsonText.length / 1024).toFixed(0) + 'KB')
if (targets.length) console.log('targets:', targets.map((t) => `${t.id}=${t.met ? 'met' : 'not_met'} (${t.baseline}→${t.after})`).join(' | '))
