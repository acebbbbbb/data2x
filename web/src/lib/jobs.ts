// 同步任务：纯数据层（草稿模型、默认值、回填、payload、校验、展示文案）。
// 列表页 Jobs.vue 与共用表单 JobForm.vue 都从这里取，避免两入口各写一套规则。
import type { ColumnMapRow, Connection, Job, JobTable, MappedColumn } from '../api'

export type LoadMode = 'full' | 'slice'
export type NotifyMode = '' | 'fail' | 'all' | 'none'

/** 派生列：表达式列（后端 `ExtraCol`）。 */
export interface ExtraCol {
  name: string
  expr: string
}

/**
 * 一张源表在本次任务里的完整配置。
 * 与原「全局 WHERE / 全局同步模式」不同：每张表各自一份，字段名沿用后端契约。
 * 字符串字段统一用 '' 表示空（提交时转 null），方便直接 v-model。
 */
export interface JobTableDraft {
  /** 更新已有任务时回传，用于保留/更新既有行。 */
  id?: number
  source_schema: string
  source_table: string
  target_table: string
  columns: MappedColumn[]
  all_columns: boolean
  create_table: boolean
  where_condition: string
  load_mode: LoadMode
  slice_column: string
  slice_days: number
  delete_before: boolean
  link_table: string
  link_col: string
  link_self: string
  extra_cols: ExtraCol[]
}

export interface JobDraft {
  name: string
  source_conn_id: number
  target_conn_id: number
  target_db: string
  cron: string
  enabled: boolean
  parallelism: number
  verify_rows: boolean
  sla_minutes: number
  alert_after_fails: number
  notify: NotifyMode
  truncate_before: boolean
  tables: JobTableDraft[]
}

export interface FormIssue {
  /** 粗粒度字段名，用于提示与滚动定位；不参与 payload。 */
  field: string
  message: string
}

/**
 * 上游依赖的读取状态机（P1-03）。
 * - idle：尚未开始；loading：请求中；loaded：已拿到服务端真实依赖，可编辑；error：读取失败/超时，禁止编辑。
 * 只有 loaded 才能把 `upstreamIds` 解释为“用户选择”，也只有 loaded 且相对 baseline 确有变更才 PUT 依赖。
 */
export type DepsLoadState = 'idle' | 'loading' | 'loaded' | 'error'

/**
 * 保存结果的分项回报（P1-04）：
 * 任务主体保存成功、上游依赖保存失败/被跳过、保存并试跑启动失败必须分别反馈，不能互相误报。
 */
export interface JobSavedMeta {
  /** 主体 + 依赖 + 试跑全部成功（可以安全地自动关闭弹框 / 程序化跳转）。 */
  ok: boolean
  bodySaved: boolean
  depsSaveOk: boolean
  depsSkipped: boolean
  runOk: boolean
}

export interface CronPreset {
  label: string
  value: string
  hint: string
}

export const CRON_PRESETS: CronPreset[] = [
  { label: '每 15 分钟', value: '*/15 * * * *', hint: '每小时的第 0、15、30、45 分钟各跑一次' },
  { label: '每小时整点', value: '0 * * * *', hint: '每小时的第 0 分钟跑一次' },
  { label: '每天 03:10', value: '10 3 * * *', hint: '每天凌晨 03:10 跑一次' },
  { label: '仅手动', value: '', hint: '不按时间自动跑，只在「运行」或变更队列触发时执行' },
]

export const MANUAL_CRON_HINT = '不按时间自动跑，只在「运行」或变更队列触发时执行'

export const NOTIFY_OPTIONS: { value: NotifyMode; label: string }[] = [
  { value: '', label: '按全局设置' },
  { value: 'fail', label: '仅失败时推送' },
  { value: 'all', label: '成功也推送' },
  { value: 'none', label: '这个任务不推送' },
]

export const PARALLELISM_MIN = 1
export const PARALLELISM_MAX = 32

/** 新建任务的保守默认值（与旧版「新建任务」弹窗一致，另补 truncate_before=false）。 */
export function emptyDraft(conns: Connection[] = []): JobDraft {
  const src = conns.find((c) => c.kind !== 'doris')
  const dst = conns.find((c) => c.kind === 'doris')
  return {
    name: '',
    source_conn_id: src?.id ?? 0,
    target_conn_id: dst?.id ?? 0,
    target_db: dst?.database || '',
    cron: '*/15 * * * *',
    enabled: true,
    parallelism: 4,
    verify_rows: true,
    sla_minutes: 0,
    alert_after_fails: 3,
    notify: '',
    truncate_before: false,
    tables: [],
  }
}

function toStr(v: unknown): string {
  return v == null ? '' : String(v)
}

/** 由 JobOut 回填草稿；老任务缺失的字段按后端默认值回落。 */
export function draftFromJob(job: Job): JobDraft {
  const raw = job as any
  const tables: JobTableDraft[] = (job.tables || []).map((t: JobTable) => {
    const rt = t as any
    return {
      id: t.id,
      source_schema: t.source_schema || '',
      source_table: t.source_table || '',
      target_table: t.target_table || t.source_table || '',
      columns: (t.columns || []).map((c) => ({ src: c.src, dst: c.dst, data_type: c.data_type ?? null })),
      all_columns: !!t.all_columns,
      // 老数据缺 create_table 时按建表处理（与旧版 jobToDraft 一致）
      create_table: t.create_table !== false,
      where_condition: toStr(t.where_condition),
      load_mode: t.load_mode === 'slice' ? 'slice' : 'full',
      slice_column: toStr(t.slice_column),
      slice_days: Number(t.slice_days) > 0 ? Math.trunc(Number(t.slice_days)) : 2,
      delete_before: !!t.delete_before,
      link_table: toStr(t.link_table),
      link_col: toStr(t.link_col),
      link_self: toStr(t.link_self),
      extra_cols: Array.isArray(rt.extra_cols)
        ? rt.extra_cols.map((e: any) => ({ name: toStr(e?.name), expr: toStr(e?.expr) }))
        : [],
    }
  })
  return {
    name: job.name || '',
    source_conn_id: Number(job.source_conn_id) || 0,
    target_conn_id: Number(job.target_conn_id) || 0,
    target_db: job.target_db || '',
    cron: job.cron || '',
    enabled: !!job.enabled,
    parallelism: Number(job.parallelism) > 0 ? Math.trunc(Number(job.parallelism)) : 4,
    verify_rows: !!job.verify_rows,
    sla_minutes: Number(job.sla_minutes) > 0 ? Math.trunc(Number(job.sla_minutes)) : 0,
    alert_after_fails: Number(job.alert_after_fails) > 0 ? Math.trunc(Number(job.alert_after_fails)) : 3,
    notify: (['', 'fail', 'all', 'none'] as string[]).includes(raw.notify) ? (raw.notify as NotifyMode) : '',
    truncate_before: !!raw.truncate_before,
    tables,
  }
}

/** 复制任务：新名字 + 默认停用（避免两个同名调度同时跑），不复制上游依赖。 */
export function draftForCopy(source: Job): JobDraft {
  const d = draftFromJob(source)
  d.name = `${source.name} · 副本`
  d.enabled = false
  d.tables = d.tables.map((t) => ({ ...t, id: undefined, columns: t.columns.map((c) => ({ ...c })), extra_cols: t.extra_cols.map((e) => ({ ...e })) }))
  return d
}

/**
 * 新增一张源表的默认配置。
 * 关联同步三件套默认全空（独立取数）；普通加表不会因为只填了 link_table 而卡在校验上，
 * 需要关联时由用户在卡片上点「设为关联子表」显式启用（会带入猜测的关联列，可改）。
 */
export function newTableDraft(sourceSchema: string, sourceTable: string): JobTableDraft {
  return {
    source_schema: sourceSchema,
    source_table: sourceTable,
    target_table: sourceTable,
    columns: [],
    all_columns: true,
    create_table: true,
    where_condition: '',
    load_mode: 'full',
    slice_column: '',
    slice_days: 2,
    delete_before: true,
    link_table: '',
    link_col: '',
    link_self: '',
    extra_cols: [],
  }
}

/** 后端 `truncate_before`（写入前 TRUNCATE 整表）是任务级开关。 */
export function draftToPayload(draft: JobDraft) {
  return {
    name: draft.name.trim(),
    source_conn_id: draft.source_conn_id,
    target_conn_id: draft.target_conn_id,
    target_db: draft.target_db.trim(),
    cron: draft.cron.trim(),
    enabled: !!draft.enabled,
    parallelism: Math.trunc(Number(draft.parallelism) || 0),
    verify_rows: !!draft.verify_rows,
    truncate_before: !!draft.truncate_before,
    notify: draft.notify || null,
    sla_minutes: Math.trunc(Number(draft.sla_minutes) || 0),
    alert_after_fails: Math.trunc(Number(draft.alert_after_fails) || 0),
    tables: draft.tables.map((t) => ({
      ...(t.id != null ? { id: t.id } : {}),
      source_schema: t.source_schema.trim(),
      source_table: t.source_table.trim(),
      target_table: t.target_table.trim(),
      columns: t.all_columns ? [] : t.columns.map((c) => ({ src: c.src, dst: (c.dst || c.src).trim(), data_type: c.data_type ?? null })),
      all_columns: !!t.all_columns,
      create_table: !!t.create_table,
      where_condition: t.where_condition.trim() || null,
      load_mode: t.load_mode === 'slice' ? 'slice' : 'full',
      slice_column: t.load_mode === 'slice' ? t.slice_column.trim() || null : null,
      slice_days: t.load_mode === 'slice' ? Math.min(365, Math.max(1, Math.trunc(Number(t.slice_days) || 2))) : Math.max(1, Math.trunc(Number(t.slice_days) || 2)),
      delete_before: !!t.delete_before,
      link_table: t.link_table.trim() || null,
      link_col: t.link_col.trim() || null,
      link_self: t.link_self.trim() || null,
      extra_cols: (t.extra_cols || [])
        .map((c) => ({ name: c.name.trim(), expr: c.expr.trim() }))
        .filter((c) => c.name && c.expr),
    })),
  }
}

/** 源端关联列猜测（仅给默认值，用户可改）：SAP 销售单据类多为 VBELN，定价条件表为 KNUMV。 */
export function guessLinkCol(table: string): string {
  if (/^PRCD_ELEMENTS$/i.test(table)) return 'KNUMV'
  if (/^(VBAP|VBKD|VBPA|LIPS|VBRP|VBAK|VBUK|VBUP|LIKP|VBRK)$/i.test(table)) return 'VBELN'
  return ''
}

/**
 * 纯前端校验：只拦「不拦就会让后端 400 或明显写坏数据」的问题；
 * 命名规则等仍以后端报错为准（错误会原样留在表单顶部）。
 */
export function validateDraft(d: JobDraft): FormIssue[] {
  const out: FormIssue[] = []
  if (!d.name.trim()) out.push({ field: 'name', message: '任务名不能为空' })
  if (!d.source_conn_id) out.push({ field: 'source_conn_id', message: '请选择源连接' })
  if (!d.target_conn_id) out.push({ field: 'target_conn_id', message: '请选择目标 Doris 连接' })
  if (!d.target_db.trim()) out.push({ field: 'target_db', message: '请填写目标库' })
  if (!d.tables.length) out.push({ field: 'tables', message: '还没有选表：至少选择一张源表作为主表' })
  d.tables.forEach((t, i) => {
    const label = t.source_table ? `表「${t.source_table}」` : `第 ${i + 1} 张表`
    if (!t.target_table.trim()) {
      out.push({ field: `table-${i}`, message: `${label}：还没填目标表名` })
    }
    if (!t.create_table && !t.all_columns && !t.columns.length) {
      out.push({ field: `table-${i}`, message: `${label}：写入已有表，但一列都没对上（点「重新对齐字段」或先开启自动建表）` })
    }
    if (t.load_mode === 'slice') {
      if (!t.slice_column.trim()) out.push({ field: `table-${i}`, message: `${label}：同步模式是「按列切片」，需要填切片列` })
      if (!(Number(t.slice_days) >= 1)) out.push({ field: `table-${i}`, message: `${label}：每次切片天数至少 1 天` })
    }
    const lt = t.link_table.trim()
    const lc = t.link_col.trim()
    const ls = t.link_self.trim()
    // 后端只对「非切片、未开 truncate、非关联子表」的先删后写拒绝含 SELECT 的 WHERE；
    // 关联子表由后端把关联条件拼成 IN (SELECT …)，不受此限。
    if (t.delete_before && t.load_mode !== 'slice' && !lt && /select/i.test(t.where_condition)) {
      out.push({ field: `table-${i}`, message: `${label}：开了「先删后写」时，普通表的 WHERE 不能含子查询（后端会跳过删除，旧行可能残留）；可改用关联子表，或关掉「先删后写」` })
    }
    const filled = (lt ? 1 : 0) + (lc ? 1 : 0) + (ls ? 1 : 0)
    if (filled !== 0 && filled !== 3) {
      out.push({ field: `table-${i}`, message: `${label}：关联同步需要同时填「关联主表 + 主表关联列 + 本表关联列」，或三个都留空` })
    }
    for (const e of t.extra_cols || []) {
      const n = e.name.trim()
      const x = e.expr.trim()
      if (!n && !x) continue
      if (!n || !x) {
        out.push({ field: `table-${i}`, message: `${label}：派生列的名称和表达式要么都填，要么都删掉` })
        break
      }
    }
  })
  const p = Number(d.parallelism)
  if (!Number.isFinite(p) || p < PARALLELISM_MIN || p > PARALLELISM_MAX || p !== Math.trunc(p)) {
    out.push({ field: 'parallelism', message: `并行度需为 ${PARALLELISM_MIN}–${PARALLELISM_MAX} 的整数` })
  }
  if (!Number.isFinite(Number(d.sla_minutes)) || Number(d.sla_minutes) < 0) {
    out.push({ field: 'sla_minutes', message: 'SLA 分钟数不能为负（0 表示不检查）' })
  }
  const a = Number(d.alert_after_fails)
  if (!Number.isFinite(a) || a < 1 || a !== Math.trunc(a)) {
    out.push({ field: 'alert_after_fails', message: '连续失败告警次数至少为 1' })
  }
  return out
}

// ── dirty 快照（P1-02） ───────────────────────────────────────────────────────
// 所有会写入后端任务配置的字段都在这里：任务主体 draft（含每张表的字段映射/过滤/切片/关联/派生列、
// 调度、启停、并行度、SLA、告警、推送、TRUNCATE）与上游依赖 upstreamIds。
// `sourceSchema` 只是源对象浏览器的 UI 定位状态，不会随任务保存，因此不纳入快照。
// 行数 / 字段候选 / exist 对齐缓存都是只读派生数据，也不纳入。

/** 规范化依赖 id：去重、数字、升序（比较时不受勾选顺序影响）。 */
export function normalizeIds(ids: Iterable<number>): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  for (const raw of ids) {
    const n = Math.trunc(Number(raw))
    if (!Number.isFinite(n) || n <= 0 || seen.has(n)) continue
    seen.add(n)
    out.push(n)
  }
  return out.sort((a, b) => a - b)
}

/** 两个依赖集合是否等价（与勾选顺序无关）。 */
export function sameIdSet(a: Iterable<number>, b: Iterable<number>): boolean {
  const x = normalizeIds(a)
  const y = normalizeIds(b)
  if (x.length !== y.length) return false
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false
  return true
}

/** 任务主体（draft）快照：键顺序稳定的 JSON 文本。 */
export function draftSnapshot(d: JobDraft): string {
  try {
    return JSON.stringify(d)
  } catch {
    return ''
  }
}

/** 上游依赖快照：排序后的 id 数组 JSON（只改依赖也会改变它）。 */
export function depsSnapshot(ids: Iterable<number>): string {
  return JSON.stringify(normalizeIds(ids))
}

/** 完整可持久化快照（任务主体 + 上游依赖）。dirty 判定 / 调试用；baseline 分开维护。 */
export function jobSnapshot(d: JobDraft, upstreamIds: Iterable<number>): string {
  return JSON.stringify({ draft: d, upstreamIds: normalizeIds(upstreamIds) })
}

// ── 展示文案（列表页 / 表单共用） ──────────────────────────────────────────

export function cronText(cron?: string | null): string {
  const c = (cron || '').trim()
  if (!c) return '仅手动'
  const hit = CRON_PRESETS.find((p) => p.value === c)
  return hit ? hit.label : c
}

export function notifyText(n?: string | null): string {
  const hit = NOTIFY_OPTIONS.find((o) => o.value === (n || ''))
  return hit ? hit.label : n || '按全局设置'
}

export type PillKind = 'ok' | 'err' | 'run' | 'warn' | 'idle'

export interface PillInfo {
  cls: PillKind
  /** 模板（Jobs.vue / JobsRow.vue）里读取的是 `.text`，这里与调用方保持一致。 */
  text: string
}

export function statePill(state?: string | null): PillInfo {
  switch (state) {
    case 'SUCCEEDED':
      return { cls: 'ok', text: '成功' }
    case 'FAILED':
      return { cls: 'err', text: '失败' }
    case 'RUNNING':
      return { cls: 'run', text: '运行中' }
    case 'PENDING':
    case 'QUEUED':
      return { cls: 'warn', text: '排队中' }
    case 'SKIPPED':
      return { cls: 'idle', text: '已跳过' }
    case 'CANCELLED':
      return { cls: 'idle', text: '已取消' }
    default:
      return { cls: 'idle', text: state || '未运行' }
  }
}

/** 总任务（父任务）的状态：任一子任务失败→有失败，运行中→运行中，全成功→全部成功，否则待运行。 */
export function groupState(kids: Job[], lastState: Record<number, string>): PillInfo {
  if (kids.some((k) => lastState[k.id] === 'FAILED')) return { cls: 'err', text: '有失败' }
  if (kids.some((k) => lastState[k.id] === 'RUNNING')) return { cls: 'run', text: '运行中' }
  if (kids.length && kids.every((k) => lastState[k.id] === 'SUCCEEDED')) return { cls: 'ok', text: '全部成功' }
  return { cls: 'idle', text: '待运行' }
}

export function chainState(last?: string | null): PillInfo {
  switch (last) {
    case 'SUCCEEDED':
      return { cls: 'ok', text: '成功' }
    case 'FAILED':
      return { cls: 'err', text: '失败' }
    case 'RUNNING':
      return { cls: 'run', text: '运行中' }
    default:
      return { cls: 'idle', text: last || '待运行' }
  }
}

/** 变更队列轮询间隔：整小时 / 整分钟 / 秒。 */
export function everyText(sec?: number | null): string {
  const s = Math.max(1, Math.trunc(Number(sec) || 0))
  if (s % 3600 === 0) return `每 ${s / 3600} 小时`
  if (s % 60 === 0) return `每 ${s / 60} 分钟`
  return `每 ${s} 秒`
}

/** 把后端失败原因翻译成可行动的建议；认不出时返回空串，不硬猜。 */
export function whyHint(detail?: string | null): string {
  const t = detail || ''
  if (t.includes('排队中')) return '同一源库同时只允许一个同步在跑。等前一个跑完，或到「同步记录」里确认有没有卡住的任务。'
  if (t.includes('不存在')) return '对象可能已经被删除或改名。先刷新页面/重新选表，再试一次。'
  if (t.includes('正在运行中')) return '上一轮还没结束，当前这次无法启动。等它跑完再试，或者到「同步记录」里看它卡在哪。'
  return ''
}

/** 表数统计文案：按列切片时标记。 */
export function tableCountText(tables: Pick<JobTable, 'load_mode'>[]): string {
  const n = tables.length
  const slice = tables.filter((t) => t.load_mode === 'slice').length
  if (!n) return '0 张'
  return slice > 0 ? `${n} 张（${slice} 张切片）` : `${n} 张`
}

/** 目标列自动对齐：按目标表列名（忽略大小写）与源列同名匹配，返回映射结果和缺失列。 */
export function matchColumns(rows: ColumnMapRow[], targetColumns: { name: string }[]): { mapped: MappedColumn[]; missing: string[] } {
  const byUpper = new Map<string, string>()
  for (const c of targetColumns) {
    if (c.name && !byUpper.has(c.name.toUpperCase())) byUpper.set(c.name.toUpperCase(), c.name)
  }
  const mapped: MappedColumn[] = []
  const missing: string[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const upper = r.name.toUpperCase()
    if (seen.has(upper)) continue
    seen.add(upper)
    const hit = byUpper.get(upper)
    if (hit) mapped.push({ src: r.name, dst: hit, data_type: r.doris_type || null })
    else missing.push(r.name)
  }
  return { mapped, missing }
}
