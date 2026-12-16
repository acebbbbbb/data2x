#!/usr/bin/env node
/**
 * DATA2X PERF-01 Round 3 — baseline vs after 对比（仅读两份 frontend_perf_trace_round3 报告，不改源码）。
 *
 * 输入：
 *   docs/audit/frontend-perf-baseline-round3-final.json
 *   docs/audit/frontend-perf-after-round3-final.json
 * 输出：
 *   docs/audit/frontend-perf-round3-comparison.json（结构化对比 + 口径/限制）
 *   stdout 打印 Markdown 表格，可直接贴入 notes/最终报告。
 *
 * 口径：
 *   - 每个场景取 measured 样本的 median（以及 max），change_pct = (after-baseline)/baseline*100（负=降低）；
 *   - 同时给出阶段墙钟（load/search/filter/load-more/...）、INP(onINP 与 per-sample max interaction)、
 *     longtask max/total、LoAF blocking、API 数量、DOM 节点数、CPU profile top（应用代码，按 traced 样本聚合）；
 *   - 仅当两边 served bundle / environment / backend 说明一致时才标 comparable=true；否则标出差异但保留数字。
 *   - n=3、headless 软件渲染、共享机器：P95≈max，绝对值不是真实用户 P75。
 *
 * 用法：node scripts/frontend_perf_compare_round3.mjs [--baseline=...] [--after=...] [--json=...] [--md=...]
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
    return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true]
  }),
)
const REPO = process.cwd()
const BASELINE = path.resolve(String(args.baseline || 'docs/audit/frontend-perf-baseline-round3-final.json'))
const AFTER = path.resolve(String(args.after || 'docs/audit/frontend-perf-after-round3-final.json'))
const OUT = path.resolve(String(args.json || 'docs/audit/frontend-perf-round3-comparison.json'))
const MD = args.md ? path.resolve(String(args.md)) : null

function readJson(p, label) {
  if (!existsSync(p)) throw new Error(`${label} 不存在：${p}`)
  return JSON.parse(readFileSync(p, 'utf8'))
}
const round = (n, d = 2) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n)

const base = readJson(BASELINE, 'baseline')
const after = readJson(AFTER, 'after')

const cmpMetric = (b, a) => {
  if (typeof b !== 'number' || typeof a !== 'number' || !Number.isFinite(b) || !Number.isFinite(a)) return null
  return { baseline: round(b), after: round(a), delta: round(a - b), change_pct: b !== 0 ? round(((a - b) / b) * 100, 1) : null }
}
const cmpStats = (bs, as) => {
  if (!bs || !as) return null
  return {
    baseline: { n: bs.n, median: bs.median, p75: bs.p75, p95: bs.p95, max: bs.max },
    after: { n: as.n, median: as.median, p75: as.p75, p95: as.p95, max: as.max },
    median: cmpMetric(bs.median, as.median),
    p75: cmpMetric(bs.p75, as.p75),
    max: cmpMetric(bs.max, as.max),
  }
}
function pick(obj, p) {
  return p.split('.').reduce((o, k) => (o == null ? null : o[k]), obj)
}

const afterById = new Map((after.scenarios || []).map((s) => [s.id, s]))
const rows = []
for (const b of base.scenarios || []) {
  const a = afterById.get(b.id)
  if (!a) {
    rows.push({ id: b.id, title: b.title, viewport: b.viewport, missing_in_after: true })
    continue
  }
  const phases = {}
  for (const [name, bs] of Object.entries(b.phase_stats || {})) {
    const as = a.phase_stats && a.phase_stats[name]
    if (as) phases[name] = cmpStats(bs, as)
    else phases[name] = { baseline: bs, after: null, missing_in_after: true }
  }
  for (const [name, as] of Object.entries(a.phase_stats || {})) {
    if (!(name in phases)) phases[name] = { baseline: null, after: as, new_in_after: true }
  }
  const metric = (p) => {
    const bv = pick(b, p)
    const av = pick(a, p)
    return { baseline: bv ?? null, after: av ?? null, median: cmpMetric(bv, av) }
  }
  rows.push({
    id: b.id,
    title: b.title,
    viewport: b.viewport,
    data_source: b.data_source,
    phases,
    metrics: {
      web_vitals_onINP_median: metric('inp.web_vitals_onINP.median'),
      per_sample_max_interaction_median: metric('inp.per_sample_max_interaction_ms.median'),
      interaction_event_median: metric('inp.all_interaction_event_durations_ms.median'),
      long_task_count_median: metric('long_tasks.count.median'),
      long_task_max_median: metric('long_tasks.max_ms.median'),
      long_task_max_of_max: metric('long_tasks.max_ms.max'),
      long_task_total_median: metric('long_tasks.total_ms.median'),
      loaf_max_median: metric('loaf.max_ms.median'),
      loaf_blocking_max_median: metric('loaf.blocking_max_ms.median'),
      api_count_median: metric('network.api_count.median'),
      load_api_wait_sum_median: metric('network.load_api_wait_sum_ms.median'),
      dom_nodes_median: metric('dom_nodes.median'),
      memory_used_mb_median: metric('memory_used_mb.median'),
    },
    after_measured_ok: `${a.measured_runs_ok}/${a.measured_runs_completed}`,
    baseline_measured_ok: `${b.measured_runs_ok}/${b.measured_runs_completed}`,
    after_trace_files: (a.trace && a.trace.files) || [],
    baseline_trace_files: (b.trace && b.trace.files) || [],
    notes: a.after_notes || null,
  })
}

const env = {
  baseline: {
    git_head: base.git_head,
    source_state: base.source_state,
    source_stable: base.source_stable,
    served_index: base.served_frontend && base.served_frontend.index_name,
    served_index_sha256: base.served_frontend && base.served_frontend.served_end && base.served_frontend.served_end.index_sha256,
    served_assets_stable: base.served_frontend && base.served_frontend.served_assets_stable,
    rendering: base.environment && base.environment.rendering,
    gpu_verified: base.environment && base.environment.gpu_verified,
    browser: base.environment && base.environment.browser && base.environment.browser.version,
    dpr: base.environment && base.environment.dpr,
    base_url: base.base,
  },
  after: {
    git_head: after.git_head,
    source_state: after.source_state,
    source_stable: after.source_stable,
    served_index: after.served_frontend && after.served_frontend.index_name,
    served_index_sha256: after.served_frontend && after.served_frontend.served_end && after.served_frontend.served_end.index_sha256,
    served_assets_stable: after.served_frontend && after.served_frontend.served_assets_stable,
    rendering: after.environment && after.environment.rendering,
    gpu_verified: after.environment && after.environment.gpu_verified,
    browser: after.environment && after.environment.browser && after.environment.browser.version,
    dpr: after.environment && after.environment.dpr,
    base_url: after.base,
  },
}
const flags = {
  same_browser: env.baseline.browser === env.after.browser,
  same_rendering: env.baseline.rendering === env.after.rendering,
  same_dpr: env.baseline.dpr === env.after.dpr,
  baseline_source_stable: env.baseline.source_stable,
  after_source_stable: env.after.source_stable,
  baseline_served_assets_stable: env.baseline.served_assets_stable,
  after_served_assets_stable: env.after.served_assets_stable,
  same_served_index: env.baseline.served_index === env.after.served_index,
  baseline_index_note: 'baseline 旧 dist 被覆盖，改用 git archive HEAD(b80b104) 仓外重建的旧前端 + 18879 反代到旧后端；基线 served_index 是重建产物，与旧 QA index-BKlIusGy.js 同源码同字节数（内容 hash 可能因构建非确定性不同）。',
}
flags.comparable = flags.same_browser && flags.same_rendering && flags.same_dpr && flags.baseline_served_assets_stable && flags.after_served_assets_stable && !flags.same_served_index

const report = {
  audit_schema: 'data2x.frontend-perf-round3-comparison/v1',
  generatedAt: new Date().toISOString(),
  baseline_file: path.relative(REPO, BASELINE).replace(/\\/g, '/'),
  after_file: path.relative(REPO, AFTER).replace(/\\/g, '/'),
  environment: env,
  flags,
  comparable_note: flags.comparable
    ? '同一浏览器/同一软件渲染/同一 DPR/两边 served assets 稳定/前后 bundle 不同 → 可作为同环境前后对比；仍为 headless 软件渲染实验室数据，不是真实用户 P75。'
    : '环境或资产稳定性不完全一致，见 flags；数字仅作实验室参考，不能宣称严格受控对比。',
  metric_notes: {
    phase_stats: '阶段墙钟（ms）：load=导航到列表/表单就绪；search-input=点击搜索框→键入→防抖/URL/重渲染完成；status-filter=select 切换→URL/重渲染；load-more-N=点「加载更早」→第 N+1 批 DOM 完成；keyword-search=在历史输入框键入关键词；status-filter(Runs)=点状态 chip。',
    inp: 'web_vitals_onINP=window.__d2xPerf.snapshot().inp.value；per_sample_max_interaction=Event Timing(interactionId!=0) 每样本最大 duration（inputDelay+processing+presentation）；均来自真实可执行交互。',
    long_tasks: 'Long Tasks API（浏览器 PerformanceObserver longtask）；trace 中另一个口径为顶层 RunTask(ThreadControllerImpl::RunTask) + BlinkScheduler_PerformMicrotaskCheckpoint 的 >=50ms 任务，见各场景 trace。',
    api_wait: 'load_api_wait_sum_ms=load 阶段内所有 /api/* 请求 duration 之和（Node 侧，不含 /api/diag），不等于墙钟；并发时 sum 可大于墙钟。',
    cpu_profile: 'V8 CPU Profiler 1ms 采样，仅每场景第 1 个 measured 样本（与 trace 同一样本）；详细 top_self/by_phase 在各报告 scenarios[].cpu_profile。',
    samples: '每场景 warmup 1 + measured 3（全新 context 冷缓存）；n=3 时 P95=max；P75/P95 仅作实验室参考。',
  },
  limitations: [
    'headless 软件渲染（gpu_verified=false），不是真实 GPU 性能；不代表生产用户 P75。',
    'Mock 数据（Jobs 2000 条、Doris 2500/120 张表）与真实 QA 数据分场景标注；不代表真实 Doris/HANA 延迟。',
    '390×844 为视口模拟，不是真实触屏/移动 CPU。',
    'baseline 为 b80b104 HEAD 重建的旧前端 + 18879 反代旧后端；旧 QA dist 在采集前被其他 agent 的 build 覆盖，无法原样重放旧 bundle（同源码重建）。baseline 采集期间主工作区有其它 agent 未提交改动，故 worktree_clean/source_stable=false；基线 served assets 自身稳定（served_assets_stable=true）。',
    'after 若后端仍是旧二进制，/api/runs/all cursor 请求会得到旧响应并自动回退 legacy 按天分页，Runs 的 API 数量/长任务未必体现 cursor 收益；需在 after 证据的 backend/qa 字段核对。',
    '共享机器上其它 agent 构建/测试会带来噪声；每场景保留全部原始 samples（见两份 JSON）。',
  ],
  rows,
}
mkdirSync(path.dirname(OUT), { recursive: true })
writeFileSync(OUT, JSON.stringify(report, null, 2))

// ---------------- Markdown 输出 ----------------
const fmtPct = (v) => (v == null ? '—' : `${v > 0 ? '+' : ''}${v}%`)
const lines = []
lines.push('# DATA2X PERF-01 Round 3 — baseline → after 对比（自动生成）')
lines.push('')
lines.push(`生成：${report.generatedAt}；baseline：\`${report.baseline_file}\`；after：\`${report.after_file}\`；对比 JSON：\`${path.relative(REPO, OUT).replace(/\\/g, '/')}\``)
lines.push('')
lines.push(`环境：browser ${env.baseline.browser} → ${env.after.browser}；rendering ${env.baseline.rendering} → ${env.after.rendering}；gpu_verified ${env.baseline.gpu_verified}/${env.after.gpu_verified}；DPR ${env.baseline.dpr}/${env.after.dpr}；served index ${env.baseline.served_index} → ${env.after.served_index}；**comparable=${flags.comparable}**。`)
lines.push('')
lines.push(`- ${report.comparable_note}`)
lines.push('- n=3（warmup 1 + measured 3，全新 context）；P95=max；headless 软件渲染实验室数据 ≠ 真实用户 P75。')
lines.push('')
for (const r of rows) {
  lines.push(`## ${r.id} · ${r.viewport && r.viewport.name}（${r.viewport && r.viewport.width}×${r.viewport && r.viewport.height}）`)
  if (r.missing_in_after) { lines.push('_after 报告缺少该场景_'); lines.push(''); continue }
  lines.push(`- 数据源：${r.data_source && r.data_source.kind}；measured ok：baseline ${r.baseline_measured_ok} / after ${r.after_measured_ok}`)
  lines.push('')
  lines.push('| 阶段/指标 | baseline median | after median | change | baseline max | after max |')
  lines.push('|---|---:|---:|---:|---:|---:|')
  for (const [name, p] of Object.entries(r.phases || {})) {
    if (!p || !p.median) { lines.push(`| ${name} | ${p && p.baseline ? p.baseline.median : '—'} | ${p && p.after ? p.after.median : '—'} | — | — | — |`); continue }
    lines.push(`| phase: ${name} | ${p.baseline.median} ms | ${p.after.median} ms | ${fmtPct(p.median && p.median.change_pct)} | ${p.baseline.max} | ${p.after.max} |`)
  }
  const mrows = [
    ['INP(onINP) median', 'web_vitals_onINP_median'],
    ['per-sample max interaction median', 'per_sample_max_interaction_median'],
    ['LongTask max (median of per-sample max)', 'long_task_max_median'],
    ['LongTask max (worst sample)', 'long_task_max_of_max'],
    ['LongTask total (median)', 'long_task_total_median'],
    ['LoAF blocking max (median)', 'loaf_blocking_max_median'],
    ['API count (median)', 'api_count_median'],
    ['DOM nodes (median)', 'dom_nodes_median'],
    ['JS heap used MB (median)', 'memory_used_mb_median'],
  ]
  for (const [label, key] of mrows) {
    const v = r.metrics[key]
    if (!v || !v.median) continue
    lines.push(`| ${label} | ${v.median.baseline} | ${v.median.after} | ${fmtPct(v.median.change_pct)} | — | — |`)
  }
  lines.push('')
  lines.push(`trace：baseline ${r.baseline_trace_files.map((f) => f.file && f.file.name).filter(Boolean).join(', ') || '—'}；after ${r.after_trace_files.map((f) => f.file && f.file.name).filter(Boolean).join(', ') || '—'}`)
  lines.push('')
}
lines.push('## 限制')
for (const l of report.limitations) lines.push(`- ${l}`)
const md = lines.join('\n') + '\n'
if (MD) {
  mkdirSync(path.dirname(MD), { recursive: true })
  writeFileSync(MD, md)
}
console.log(md)
console.log(`\ncomparison JSON -> ${path.relative(REPO, OUT)}${MD ? ` ; markdown -> ${path.relative(REPO, MD)}` : ''}`)
