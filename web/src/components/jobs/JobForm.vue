<script setup lang="ts">
/**
 * 同步任务核心表单（P2-01 单一事实来源）。
 *
 * 两个入口共用这一份：
 *   - JobDialog.vue    → 弹框外壳（JobsModal + 本组件 mode="dialog"，底部操作条在 JobDialog）；
 *   - JobDesigner.vue  → 整页外壳（/jobs/new 与 /jobs/:id，mode="page"，自带底部操作条）。
 *
 * 字段、校验、对象发现、字段映射、关联、同步模式、上游依赖、调度、失败策略、预览 / DDL、
 * 保存（含试跑）全部只在这里实现一次；外壳不复制任何规则。
 *
 * 分区：1 任务与数据源 → 2 选择源表 → 每张表的写入目标与同步方式 → 3 调度与启用
 *       → 上游依赖 → 数据量 → 4 写入与失败策略。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AppIcon from '../AppIcon.vue'
import JobsModal from './JobsModal.vue'
import SourceBrowser from './SourceBrowser.vue'
import TableConfigCard from './TableConfigCard.vue'
import {
  api,
  type ColumnMapRow,
  type Connection,
  type DdlItem,
  type DepTable,
  type Job,
  type PreviewItem,
  type TableInfo,
} from '../../api'
import { confirmDialog, toast, toastError } from '../../lib/feedback'
import { copyText as copy } from '../../clipboard'
import { fmtInt } from '../../lib/format'
import {
  CRON_PRESETS,
  MANUAL_CRON_HINT,
  NOTIFY_OPTIONS,
  PARALLELISM_MAX,
  PARALLELISM_MIN,
  cronText,
  draftForCopy,
  draftFromJob,
  draftToPayload,
  emptyDraft,
  guessLinkCol,
  matchColumns,
  newTableDraft,
  validateDraft,
  type FormIssue,
  type JobDraft,
  type JobTableDraft,
} from '../../lib/jobs'

interface ExistInfo {
  matched: number
  total: number
  missing: string[]
  error?: string
}

const props = withDefaults(
  defineProps<{
    mode?: 'dialog' | 'page'
    /** 编辑已有任务时传入（来自列表的 Job 或直达路由加载的 Job）。 */
    job?: Job | null
    /** 复制任务时传入源任务（新建）。 */
    copyFrom?: Job | null
  }>(),
  { mode: 'page', job: null, copyFrom: null },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'saved', job: Job): void
}>()

const router = useRouter()
const editing = computed(() => !!props.job)
const isCopy = computed(() => !props.job && !!props.copyFrom)

const loading = ref(true)
const loadErr = ref('')
const conns = ref<Connection[]>([])
const connsErr = ref('')

const draft = reactive<JobDraft>(emptyDraft())
const baseline = ref('')
/** 初始化回填期间，watcher 不要清空/触发额外加载。 */
const hydrating = ref(true)
let disposed = false
let allowLeave = false

const sourceSchema = ref('')
const schemas = ref<string[]>([])
const schemasLoading = ref(false)
const schemasError = ref('')

const maps = reactive<Record<string, ColumnMapRow[]>>({})
const mapBusy = reactive<Record<string, boolean>>({})
const mapErrs = reactive<Record<string, string>>({})
const expanded = reactive<Record<string, boolean>>({})
const exists = reactive<Record<string, ExistInfo>>({})
const rowCounts = reactive<Record<string, number | null | undefined>>({})
const rowBusy = new Set<string>()

const targetTables = ref<TableInfo[]>([])
const targetTablesTotal = ref(0)
const targetTablesLoading = ref(false)
const targetTablesError = ref('')

const allJobs = ref<Job[]>([])
const allJobsErr = ref('')
const upstreamIds = ref<number[]>([])
const depsLoaded = ref(false)
const depsLoading = ref(false)
const depsErr = ref('')

const saving = ref(false)
const running = ref(false)
const saveErr = ref('')
const showIssues = ref(false)

const previewOpen = ref(false)
const previewItems = ref<PreviewItem[] | null>(null)
const previewBusy = ref(false)
const previewErr = ref('')
const ddlOpen = ref(false)
const ddlItems = ref<DdlItem[] | null>(null)
const ddlBusy = ref(false)
const ddlErr = ref('')

const nameInput = ref<HTMLInputElement | null>(null)
const srcSel = ref<HTMLSelectElement | null>(null)
const dstSel = ref<HTMLSelectElement | null>(null)
const targetDbInput = ref<HTMLInputElement | null>(null)
const tablesCard = ref<HTMLElement | null>(null)
const errBanner = ref<HTMLElement | null>(null)
const parallelInput = ref<HTMLInputElement | null>(null)
const slaInput = ref<HTMLInputElement | null>(null)
const alertInput = ref<HTMLInputElement | null>(null)

const busy = computed(() => saving.value || running.value)

const sourceConns = computed(() => conns.value.filter((c) => c.kind !== 'doris'))
const targetConns = computed(() => conns.value.filter((c) => c.kind === 'doris'))
const sourceConn = computed(() => conns.value.find((c) => c.id === draft.source_conn_id) || null)
const targetConn = computed(() => conns.value.find((c) => c.id === draft.target_conn_id) || null)
const sourceKindUpper = computed(() => String(sourceConn.value?.kind || '').toUpperCase())
const isHana = computed(() => sourceConn.value?.kind === 'hana')

const liveIssues = computed<FormIssue[]>(() => validateDraft(draft))
const liveIssue = computed(() => liveIssues.value[0]?.message || '')
const bannerVisible = computed(() => !!saveErr.value || (showIssues.value && liveIssues.value.length > 0))

const jobOptions = computed(() => {
  const selfId = props.job?.id ?? 0
  return allJobs.value.filter((j) => j.id !== selfId).slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
})

const selectedKeys = computed(() => draft.tables.map((t) => `${t.source_schema}.${t.source_table}`))
const totalRows = computed(() => draft.tables.reduce((sum, t) => sum + (typeof rowCounts[tKey(t)] === 'number' ? (rowCounts[tKey(t)] as number) : 0), 0))
const unknownRows = computed(() => draft.tables.some((t) => rowCounts[tKey(t)] == null))

const cronHint = computed(() => {
  const c = draft.cron.trim()
  const hit = CRON_PRESETS.find((p) => p.value === c)
  if (hit) return hit.hint
  return c ? `自定义 cron：保存时由后端校验格式（5 段：分 时 日 月 周）` : MANUAL_CRON_HINT
})
const cronSummary = computed(() => cronText(draft.cron))

/** 宽表提示：全列同步且源列 > 80 时给出实测吞吐对比。 */
const wideWarn = computed(() => {
  let worst: { name: string; n: number } | null = null
  for (const t of draft.tables) {
    if (!t.all_columns) continue
    const n = mapOf(t).length
    if (n > 80 && (!worst || n > worst.n)) worst = { name: t.source_table, n }
  }
  return worst ? `${worst.name} 有 ${worst.n} 列` : ''
})

const pageTitle = computed(() => {
  if (editing.value) return `编辑同步任务 · ${draft.name || props.job?.name || ''}`.trim()
  if (isCopy.value) return `复制同步任务 · ${draft.name || ''}`.trim()
  return '新建同步任务'
})
const pageSub = computed(() => {
  if (editing.value) return '修改后保存立即生效。任务列表弹框与直达路由编辑的是同一份配置、同一套校验规则。'
  if (isCopy.value) return '已复制原任务的表与配置（默认停用、不复制上游依赖）；保存后生成一个新任务。'
  return '选择数据源与表 → 配置每张表的字段与同步方式 → 设定调度与告警；保存后按调度自动跑。'
})

const isDirty = computed(() => !loading.value && !loadErr.value && baseline.value !== '' && snapshot() !== baseline.value)

// ── 工具 ──────────────────────────────────────────────────────────────────────
function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message || '未知错误'
  if (typeof e === 'string') return e
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message?: unknown }).message ?? '')
  return String(e ?? '未知错误')
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function tKey(t: { source_schema: string; source_table: string }): string {
  return `${t.source_schema}.${t.source_table}`
}
function mapKey(t: JobTableDraft): string {
  return `${draft.source_conn_id}|${t.source_schema}|${t.source_table}`
}
function snapshot(): string {
  try {
    return JSON.stringify(draft)
  } catch {
    return ''
  }
}
function resetCaches() {
  for (const k of Object.keys(maps)) delete maps[k]
  for (const k of Object.keys(mapBusy)) delete mapBusy[k]
  for (const k of Object.keys(mapErrs)) delete mapErrs[k]
  for (const k of Object.keys(expanded)) delete expanded[k]
  for (const k of Object.keys(exists)) delete exists[k]
  for (const k of Object.keys(rowCounts)) delete rowCounts[k]
  rowBusy.clear()
  showIssues.value = false
  saveErr.value = ''
}

function rowCountOf(t: JobTableDraft): number | null | undefined {
  return rowCounts[tKey(t)]
}
function mapOf(t: JobTableDraft): ColumnMapRow[] {
  return maps[mapKey(t)] || []
}
function mapBusyOf(t: JobTableDraft): boolean {
  return !!mapBusy[mapKey(t)]
}
function mapErrOf(t: JobTableDraft): string {
  return mapErrs[mapKey(t)] || ''
}
function linkTargetsFor(index: number): string[] {
  return draft.tables.filter((_, j) => j !== index).map((t) => t.source_table).filter(Boolean)
}

// ── 初始化 / 加载 ────────────────────────────────────────────────────────────
async function init() {
  hydrating.value = true
  loading.value = true
  loadErr.value = ''
  connsErr.value = ''
  allJobsErr.value = ''
  depsErr.value = ''
  depsLoaded.value = false
  upstreamIds.value = []
  allowLeave = false
  resetCaches()
  try {
    let cs: Connection[]
    try {
      cs = await api.conns.list()
    } catch (e) {
      connsErr.value = errMsg(e)
      throw new Error(`读取连接列表失败：${errMsg(e)}`)
    }
    conns.value = cs
    try {
      allJobs.value = await api.jobs.list()
    } catch (e) {
      allJobs.value = []
      allJobsErr.value = `读取任务清单失败，暂时无法选择上游依赖：${errMsg(e)}`
    }
    let d: JobDraft
    if (props.job) d = draftFromJob(props.job)
    else if (props.copyFrom) d = draftForCopy(props.copyFrom)
    else d = emptyDraft(cs)
    if (!d.source_conn_id) {
      const s = cs.find((c) => c.kind !== 'doris')
      if (s) d.source_conn_id = s.id
    }
    if (!d.target_conn_id) {
      const t = cs.find((c) => c.kind === 'doris')
      if (t) {
        d.target_conn_id = t.id
        if (!d.target_db.trim()) d.target_db = t.database || ''
      }
    }
    Object.assign(draft, d)
    sourceSchema.value = d.tables[0]?.source_schema || ''

    // 上游依赖（与主数据并行；失败不挡编辑）
    void loadDeps()

    await loadSchemas()
    if (!sourceSchema.value && schemas.value.length) {
      sourceSchema.value = schemas.value.includes('SAPHANADB') ? 'SAPHANADB' : schemas.value[0]
    }
    // 先把已选表的字段映射拉回来，再做已有表对齐与行数
    if (draft.tables.length) {
      await Promise.all(draft.tables.map((t) => loadMap(t)))
      if (draft.target_conn_id && draft.target_db.trim()) await loadTargetTables(true)
      for (const t of draft.tables) void ensureRowCount(t)
    } else if (draft.target_conn_id && draft.target_db.trim()) {
      void loadTargetTables(false)
    }
    baseline.value = snapshot()
  } catch (e) {
    loadErr.value = errMsg(e)
  } finally {
    loading.value = false
    await nextTick()
    hydrating.value = false
    if (!loadErr.value && baseline.value === '') baseline.value = snapshot()
  }
}

async function loadSchemas() {
  const connId = draft.source_conn_id
  const my = ++schemasSeq
  if (!connId) {
    schemas.value = []
    schemasError.value = ''
    schemasLoading.value = false
    return
  }
  schemasLoading.value = true
  schemasError.value = ''
  try {
    const list = await api.conns.schemas(connId)
    if (disposed || my !== schemasSeq) return
    schemas.value = Array.isArray(list) ? list : []
  } catch (e) {
    if (disposed || my !== schemasSeq) return
    schemas.value = []
    schemasError.value = errMsg(e)
  } finally {
    if (my === schemasSeq) schemasLoading.value = false
  }
}
let schemasSeq = 0

let targetSeq = 0
let targetDebounce: ReturnType<typeof setTimeout> | null = null
async function loadTargetTables(realign = false) {
  const my = ++targetSeq
  const connId = draft.target_conn_id
  const db = draft.target_db.trim()
  if (!connId || !db) {
    targetTables.value = []
    targetTablesTotal.value = 0
    targetTablesError.value = ''
    targetTablesLoading.value = false
    return
  }
  targetTablesLoading.value = true
  targetTablesError.value = ''
  try {
    const page = await api.conns.tables(connId, db, '', 1000)
    if (disposed || my !== targetSeq) return
    targetTables.value = page.items || []
    targetTablesTotal.value = Number(page.total) || targetTables.value.length
    if (realign) {
      for (const t of draft.tables) {
        if (!t.create_table && t.target_table.trim()) await applyExisting(t)
      }
    }
  } catch (e) {
    if (disposed || my !== targetSeq) return
    targetTables.value = []
    targetTablesTotal.value = 0
    targetTablesError.value = errMsg(e)
  } finally {
    if (my === targetSeq) targetTablesLoading.value = false
  }
}

// 目标库输入后（防抖）刷新目标表下拉；hydrating 期间跳过，避免覆盖回填。
watch(
  () => draft.target_db,
  () => {
    if (hydrating.value) return
    if (targetDebounce) clearTimeout(targetDebounce)
    targetDebounce = setTimeout(() => {
      targetDebounce = null
      if (disposed) return
      void loadTargetTables(true)
    }, 420)
  },
)

async function loadDeps() {
  depsErr.value = ''
  depsLoaded.value = false
  const job = props.job
  if (!job) {
    upstreamIds.value = []
    depsLoaded.value = true
    return
  }
  depsLoading.value = true
  try {
    const d = await api.jobs.deps(job.id)
    if (disposed) return
    upstreamIds.value = (d.upstream || []).map((u) => u.id)
  } catch (e) {
    const m = errMsg(e)
    depsErr.value =
      m.includes('404') || m.includes('未实现')
        ? '依赖接口未就绪（后端可能还没实现）：上游选项仍可勾选，保存时会尝试提交'
        : `上游依赖读取失败：${m}`
  } finally {
    depsLoading.value = false
    depsLoaded.value = true
  }
}

// ── 字段映射 / 目标表对齐 / 行数 ──────────────────────────────────────────────
async function loadMap(t: JobTableDraft, force = false): Promise<ColumnMapRow[]> {
  const key = mapKey(t)
  const connId = draft.source_conn_id
  if (!connId || !t.source_table) return []
  if (!force && (maps[key]?.length || 0) > 0) return maps[key]
  if (mapBusy[key]) return maps[key] || []
  mapBusy[key] = true
  delete mapErrs[key]
  try {
    const r = await api.jobs.columnMap(connId, t.source_schema, t.source_table)
    if (disposed) return []
    maps[key] = r.columns || []
    return maps[key]
  } catch (e) {
    if (!disposed) mapErrs[key] = errMsg(e)
    return maps[key] || []
  } finally {
    mapBusy[key] = false
  }
}

/** 已有表：按列名（不区分大小写）把源列对齐到目标表列；对不上的源列跳过并明说。 */
async function applyExisting(t: JobTableDraft) {
  const key = tKey(t)
  const tt = t.target_table.trim()
  if (!tt) {
    t.columns = []
    t.all_columns = false
    delete exists[key]
    return
  }
  if (!draft.target_conn_id || !draft.target_db.trim()) {
    exists[key] = { matched: 0, total: 0, missing: [], error: '先选择目标连接与目标库，才能对齐目标表字段' }
    return
  }
  const rows = mapOf(t).length ? mapOf(t) : await loadMap(t)
  if (disposed) return
  if (!rows.length) {
    exists[key] = { matched: 0, total: t.columns.length, missing: [], error: '源表字段没有读到，无法自动对齐；请点「刷新字段」重试' }
    return
  }
  try {
    const tgt = await api.conns.columns(draft.target_conn_id, draft.target_db.trim(), tt)
    if (disposed) return
    const { mapped, missing } = matchColumns(rows, tgt)
    t.columns = mapped
    t.all_columns = false
    exists[key] = { matched: mapped.length, total: rows.length, missing }
  } catch (e) {
    if (disposed) return
    exists[key] = { matched: 0, total: rows.length, missing: [], error: `读取目标表字段失败：${errMsg(e)}` }
  }
}

async function ensureRowCount(t: JobTableDraft) {
  const key = tKey(t)
  if (key in rowCounts || rowBusy.has(key)) return
  const connId = draft.source_conn_id
  if (!connId) {
    rowCounts[key] = null
    return
  }
  rowBusy.add(key)
  try {
    // 只需要这一张表的行数：服务端 q 搜索 + 小 limit，足够精确命中（按名字再核对一次）
    const page = await api.conns.tables(connId, t.source_schema, t.source_table, 20)
    if (disposed) return
    const hit = (page.items || []).find((x) => x.name.toLowerCase() === t.source_table.toLowerCase())
    rowCounts[key] = hit ? hit.rows ?? null : null
  } catch {
    if (!disposed) rowCounts[key] = null
  } finally {
    rowBusy.delete(key)
  }
}

// ── 加表 / 删表 / 模式切换 / 字段选择 ────────────────────────────────────────
function addTable(t: TableInfo) {
  const key = `${t.schema}.${t.name}`
  if (draft.tables.some((x) => tKey(x) === key)) return
  const row = newTableDraft(t.schema, t.name)
  draft.tables.push(row)
  if (t.rows !== undefined) rowCounts[key] = t.rows ?? null
  else void ensureRowCount(row)
  void loadMap(row)
  showIssues.value = false
}

function addDeps(list: DepTable[]) {
  let added = 0
  let skipped = 0
  for (const d of list) {
    if (draft.tables.some((x) => x.source_schema === d.schema && x.source_table === d.name)) {
      skipped++
      continue
    }
    const row = newTableDraft(d.schema, d.name)
    draft.tables.push(row)
    added++
    if (d.rows !== undefined) rowCounts[`${d.schema}.${d.name}`] = d.rows ?? null
    else void ensureRowCount(row)
    void loadMap(row)
  }
  if (added) toast(`已加入 ${added} 张依赖表${skipped ? `（${skipped} 张已在列表中）` : ''}`, 'success')
  else if (skipped) toast('这些依赖表已经在同步列表里了', 'info')
  if (added) showIssues.value = false
}

function isCustomized(t: JobTableDraft): boolean {
  return (
    !!t.where_condition.trim() ||
    t.columns.length > 0 ||
    t.extra_cols.length > 0 ||
    !!t.link_table ||
    t.load_mode === 'slice' ||
    !t.create_table ||
    t.target_table.trim() !== t.source_table
  )
}

async function removeTable(t: JobTableDraft) {
  if (isCustomized(t)) {
    const ok = await confirmDialog({
      title: '移除这张源表？',
      message: `「${t.source_table}」的字段 / 过滤 / 关联等配置会一起丢弃（点保存后才生效）。`,
      detail: '如果只是取消勾选，可再点一次搜索列表里的这张表重新加入（配置需重做）。',
      confirmText: '移除',
      cancelText: '保留',
      danger: true,
    })
    if (!ok) return
  }
  removeTableNow(t)
}

function removeTableNow(t: JobTableDraft) {
  const i = draft.tables.indexOf(t)
  if (i < 0) return
  const name = t.source_table
  draft.tables.splice(i, 1)
  for (const other of draft.tables) {
    if (other.link_table === name) {
      other.link_table = ''
      other.link_col = ''
      other.link_self = ''
    }
  }
  delete exists[tKey(t)]
  delete expanded[mapKey(t)]
  showIssues.value = false
}

function unpick(p: { schema: string; name: string }) {
  const t = draft.tables.find((x) => x.source_schema === p.schema && x.source_table === p.name)
  if (t) void removeTable(t)
}

async function clearAllTables() {
  if (!draft.tables.length) return
  const ok = await confirmDialog({
    title: '清空已选表？',
    message: `将移除全部 ${draft.tables.length} 张表及其字段 / 过滤 / 关联配置（点保存后才生效）。`,
    confirmText: '清空',
    cancelText: '取消',
    danger: true,
  })
  if (!ok) return
  draft.tables = []
  for (const k of Object.keys(exists)) delete exists[k]
  for (const k of Object.keys(expanded)) delete expanded[k]
  showIssues.value = false
  toast('已清空已选表（保存后生效）', 'info')
}

async function setCreate(t: JobTableDraft, v: boolean) {
  if (t.create_table === v) return
  t.create_table = v
  delete expanded[mapKey(t)]
  delete exists[tKey(t)]
  if (v) {
    if (!t.target_table.trim()) t.target_table = t.source_table
    t.all_columns = true
    t.columns = []
    void loadMap(t)
  } else {
    t.all_columns = false
    t.columns = []
    if (!targetTables.value.length && !targetTablesLoading.value) await loadTargetTables(false)
    const listComplete = targetTablesError.value === '' && targetTablesTotal.value <= targetTables.value.length
    if (t.target_table && listComplete && !targetTables.value.some((x) => x.name === t.target_table)) {
      t.target_table = ''
    }
  }
}

function setMode(t: JobTableDraft, m: 'full' | 'slice') {
  if (m === 'slice' && !isHana.value) {
    toast('按列切片仅支持 HANA 源', 'info')
    return
  }
  t.load_mode = m
}

function toggleOpen(t: JobTableDraft) {
  const k = mapKey(t)
  expanded[k] = !expanded[k]
  if (expanded[k] && !(maps[k]?.length > 0)) void loadMap(t)
}

function toggleCol(t: JobTableDraft, name: string) {
  const rows = mapOf(t)
  if (!rows.length) return
  if (t.all_columns) {
    // 从「全部列」切到手工勾选：先按全部列映射，再扣掉这一次取消的列
    t.columns = rows.filter((r) => r.name !== name).map((r) => ({ src: r.name, dst: r.name, data_type: r.doris_type || null }))
    t.all_columns = t.columns.length === rows.length
    return
  }
  const i = t.columns.findIndex((c) => c.src === name)
  if (i >= 0) t.columns.splice(i, 1)
  else {
    const r = rows.find((x) => x.name === name)
    if (r) t.columns.push({ src: r.name, dst: r.name, data_type: r.doris_type || null })
  }
  t.all_columns = t.columns.length === rows.length && rows.length > 0
}

function allCols(t: JobTableDraft) {
  if (!t.create_table) {
    void applyExisting(t)
    return
  }
  if (!mapOf(t).length) return
  t.all_columns = true
  t.columns = []
}

function noCols(t: JobTableDraft) {
  t.columns = []
  t.all_columns = false
}

function enableLink(t: JobTableDraft) {
  const main = draft.tables.find((x) => x !== t)
  if (!main) {
    toast('先添加另一张表作为关联主表，再把当前表设为关联子表', 'info')
    return
  }
  t.link_table = main.source_table
  t.link_col = guessLinkCol(main.source_table)
  t.link_self = guessLinkCol(t.source_table)
  toast(`已设为关联子表：${main.source_table} → ${t.source_table}，请确认两侧关联列`, 'info')
}

// ── 源连接 / Schema / 目标连接切换（清理无效选择并提示） ────────────────────
function clearSelectionState() {
  draft.tables = []
  resetCaches()
}

async function onSourceChange(ev: Event) {
  const el = ev.target as HTMLSelectElement
  const next = Number(el.value) || 0
  const prev = draft.source_conn_id
  if (next === prev) return
  if (draft.tables.length) {
    const ok = await confirmDialog({
      title: '切换源连接？',
      message: `已选的 ${draft.tables.length} 张源表来自其他连接，切换后会全部清空（含字段 / 过滤 / 关联配置）。`,
      confirmText: '切换并清空',
      cancelText: '保留当前',
      danger: true,
    })
    if (!ok) {
      el.value = String(prev)
      return
    }
  }
  draft.source_conn_id = next
  sourceSchema.value = ''
  schemas.value = []
  clearSelectionState()
  await loadSchemas()
  if (!sourceSchema.value && schemas.value.length) {
    sourceSchema.value = schemas.value.includes('SAPHANADB') ? 'SAPHANADB' : schemas.value[0]
  }
  if (draft.tables.length === 0) toast('已切换源连接，已清空原来的已选表', 'info')
}

async function onSchemaChange(ev: Event) {
  const el = ev.target as HTMLSelectElement
  const next = el.value
  const prev = sourceSchema.value
  if (next === prev) return
  if (draft.tables.length) {
    const ok = await confirmDialog({
      title: '切换 Schema？',
      message: `已选的 ${draft.tables.length} 张表来自「${prev || '当前 Schema'}」，切换后会全部清空（含字段 / 过滤 / 关联配置）。`,
      confirmText: '切换并清空',
      cancelText: '保留当前',
      danger: true,
    })
    if (!ok) {
      el.value = prev
      return
    }
  }
  sourceSchema.value = next
  clearSelectionState()
  toast('已切换 Schema，已清空原来的已选表', 'info')
}

async function onTargetChange(ev: Event) {
  const next = Number((ev.target as HTMLSelectElement).value) || 0
  const prev = draft.target_conn_id
  if (next === prev) return
  const oldConn = conns.value.find((c) => c.id === prev)
  const newConn = conns.value.find((c) => c.id === next)
  draft.target_conn_id = next
  const db = draft.target_db.trim()
  if (newConn && (!db || db === (oldConn?.database || '').trim())) {
    draft.target_db = newConn.database || ''
  }
  await loadTargetTables(true)
}

// ── 上游依赖 ──────────────────────────────────────────────────────────────────
function toggleUpstream(id: number) {
  const i = upstreamIds.value.indexOf(id)
  if (i >= 0) upstreamIds.value.splice(i, 1)
  else upstreamIds.value.push(id)
}

// ── 校验定位 / 保存 / 关闭 ────────────────────────────────────────────────────
async function focusIssue(first: FormIssue) {
  await nextTick()
  const f = first.field
  let el: HTMLElement | null = null
  if (f === 'name') el = nameInput.value
  else if (f === 'source_conn_id') el = srcSel.value
  else if (f === 'target_conn_id') el = dstSel.value
  else if (f === 'target_db') el = targetDbInput.value
  else if (f === 'tables' || f.startsWith('table-')) el = tablesCard.value
  else if (f === 'parallelism') el = parallelInput.value
  else if (f === 'sla_minutes') el = slaInput.value
  else if (f === 'alert_after_fails') el = alertInput.value
  if (el) {
    el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    try {
      el.focus({ preventScroll: true })
    } catch {
      /* ignore */
    }
  } else {
    errBanner.value?.focus()
  }
}

function dismissBanner() {
  saveErr.value = ''
  showIssues.value = false
}

async function save(andRun = false): Promise<void> {
  if (busy.value || loading.value) return
  saveErr.value = ''
  showIssues.value = true
  const list = validateDraft(draft)
  if (list.length) {
    await focusIssue(list[0])
    return
  }
  saving.value = true
  try {
    const payload = draftToPayload(draft)
    const j = props.job ? await api.jobs.update(props.job.id, payload) : await api.jobs.create(payload)
    let depsWarn = ''
    if (depsLoaded.value) {
      try {
        await api.jobs.saveDeps(j.id, upstreamIds.value)
      } catch (e) {
        depsWarn = `任务已保存，但上游依赖没有写入：${errMsg(e)}`
      }
    }
    allowLeave = true
    baseline.value = snapshot()
    if (depsWarn) toast(depsWarn, 'warning')
    else toast(props.job ? `任务「${j.name}」已保存` : `任务「${j.name}」已创建`, 'success')

    let runOk = true
    if (andRun) {
      running.value = true
      try {
        const r = await api.jobs.run(j.id)
        toast(r.group ? '已按顺序开始运行整组子任务' : `任务「${j.name}」已开始运行`, 'success')
      } catch (e) {
        runOk = false
        const m = errMsg(e)
        saveErr.value = `任务已保存，但启动运行失败：${m}`
        toastError(e, `任务已保存，但启动运行失败：${m}`)
      } finally {
        running.value = false
      }
    }
    emit('saved', j)
    if (props.mode === 'page') {
      if (runOk) await router.push(andRun ? '/runs' : '/jobs')
      else await nextTick().then(() => errBanner.value?.focus())
    }
  } catch (e) {
    saveErr.value = errMsg(e)
    toastError(e, '保存失败，请检查填写内容')
    await nextTick()
    errBanner.value?.focus()
  } finally {
    saving.value = false
  }
}

async function requestClose() {
  if (busy.value) return
  if (isDirty.value) {
    const ok = await confirmDialog({
      title: '放弃未保存的修改？',
      message: '表单里有还没保存的修改，关闭后会丢失。',
      confirmText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    })
    if (!ok) return
  }
  allowLeave = true
  emit('close')
}

// ── 预览配置 / 建表语句 ───────────────────────────────────────────────────────
async function fetchPreview() {
  previewBusy.value = true
  previewErr.value = ''
  previewItems.value = null
  try {
    previewItems.value = await api.jobs.preview(draftToPayload(draft))
  } catch (e) {
    previewErr.value = errMsg(e)
  } finally {
    previewBusy.value = false
  }
}

async function openPreview() {
  if (previewBusy.value || busy.value) return
  saveErr.value = ''
  showIssues.value = true
  const list = validateDraft(draft)
  if (list.length) {
    await focusIssue(list[0])
    return
  }
  previewOpen.value = true
  await fetchPreview()
}

async function fetchDdl() {
  ddlBusy.value = true
  ddlErr.value = ''
  ddlItems.value = null
  try {
    ddlItems.value = await api.jobs.ddlPreview(draftToPayload(draft))
  } catch (e) {
    ddlErr.value = errMsg(e)
  } finally {
    ddlBusy.value = false
  }
}

async function openDdl() {
  if (ddlBusy.value || busy.value) return
  saveErr.value = ''
  showIssues.value = true
  const list = validateDraft(draft)
  if (list.length) {
    await focusIssue(list[0])
    return
  }
  ddlOpen.value = true
  await fetchDdl()
}

async function copyBlock(text: string, label = '内容') {
  const ok = await copy(text)
  if (ok) toast(`${label}已复制`, 'success')
  else toastError(new Error('当前浏览器不允许写入剪贴板，请手动选中后复制'), '复制失败')
}

async function copyAllDdl() {
  if (!ddlItems.value?.length) return
  await copyBlock(ddlItems.value.map((d) => d.ddl).join('\n\n'), '全部建表语句')
}

// ── 生命周期 / 离开提醒 ───────────────────────────────────────────────────────
function onBeforeUnload(e: BeforeUnloadEvent) {
  if (props.mode === 'page' && isDirty.value && !allowLeave) {
    e.preventDefault()
    e.returnValue = ''
  }
}

watch(
  () => props.job,
  (j) => {
    if (props.mode === 'dialog') {
      // 弹框里 job 变化通常意味着重新打开，由 v-if 重建；这里兜底重新初始化
      if (j && !loading.value) void init()
    }
  },
)

onMounted(() => {
  window.addEventListener('beforeunload', onBeforeUnload)
  void init()
})

onBeforeUnmount(() => {
  disposed = true
  schemasSeq++
  targetSeq++
  if (targetDebounce) clearTimeout(targetDebounce)
  window.removeEventListener('beforeunload', onBeforeUnload)
})

defineExpose({ save, openPreview, openDdl, requestClose, saving, running, busy, loading, liveIssue })
</script>

<template>
  <div class="jf" :class="`jf--${props.mode}`">
    <!-- 整页模式：页头；弹框模式由 JobDialog 的 JobsModal 提供标题 -->
    <header v-if="props.mode === 'page'" class="jf-pagehead">
      <div class="jf-pagehead-main">
        <button type="button" class="btn btn-sm btn-ghost jf-back" @click="requestClose">
          <AppIcon name="arrow-left" :size="14" /> 返回任务列表
        </button>
        <h2 class="jf-title">{{ pageTitle }}</h2>
        <p class="jf-sub">{{ pageSub }}</p>
      </div>
      <div class="jf-pagehead-side">
        <span class="tag">{{ editing ? '编辑现有任务' : isCopy ? '复制为新任务' : '新建任务' }}</span>
        <span v-if="isDirty" class="tag jf-dirty">有未保存修改</span>
      </div>
    </header>

    <div v-if="loading" class="card jf-state" role="status">
      <span class="jf-spin" aria-hidden="true" />
      正在读取连接与任务配置…
    </div>

    <div v-else-if="loadErr" class="card jf-state jf-state-err" role="alert">
      <AppIcon name="warning" :size="18" />
      <div class="jf-state-txt">
        <strong>加载失败</strong>
        <p>{{ loadErr }}</p>
      </div>
      <div class="jf-state-acts">
        <button type="button" class="btn btn-sm" @click="init">重试</button>
        <button type="button" class="btn btn-sm btn-ghost" @click="emit('close')">返回</button>
      </div>
    </div>

    <template v-else>
      <!-- 错误 / 校验汇总：始终放在表单顶部，保存失败后聚焦 -->
      <div v-if="bannerVisible" ref="errBanner" class="jf-banner" :class="saveErr ? 'err' : 'warn'" role="alert" tabindex="-1">
        <AppIcon :name="saveErr ? 'warning' : 'info'" :size="17" />
        <div class="jf-banner-body">
          <strong v-if="saveErr">保存没有成功</strong>
          <strong v-else>还有 {{ liveIssues.length }} 项没填完 / 需要修正</strong>
          <p v-if="saveErr" class="jf-banner-msg">{{ saveErr }}</p>
          <ul v-if="showIssues && liveIssues.length" class="jf-issues">
            <li v-for="(it, i) in liveIssues.slice(0, 6)" :key="i">{{ it.message }}</li>
            <li v-if="liveIssues.length > 6" class="jf-issues-more">…还有 {{ liveIssues.length - 6 }} 项，修正上面的后会自动消失</li>
          </ul>
          <p v-if="saveErr && !liveIssues.length" class="jf-banner-msg">上面的自检已通过，问题出在服务端校验；请按错误原文修正后重试。</p>
        </div>
        <button type="button" class="btn btn-sm btn-ghost" aria-label="收起错误提示" @click="dismissBanner">收起</button>
      </div>

      <div class="jf-grid">
        <!-- 主列 -->
        <div class="jf-main">
          <!-- 1 任务与数据源 -->
          <section class="card jf-card">
            <div class="card-head jf-cardhead">
              <div>
                <div class="card-title">任务与数据源</div>
                <div class="card-sub">任务名、源连接与 Schema、目标 Doris 连接与库；先确定数据从哪来到哪去</div>
              </div>
              <span class="jf-step" aria-hidden="true">1</span>
            </div>
            <div class="jf-fieldgrid">
              <label class="jf-f jf-f-wide">
                <span class="jf-l">任务名称 <em class="jf-req" aria-hidden="true">*</em></span>
                <input
                  ref="nameInput"
                  v-model="draft.name"
                  class="input"
                  :class="{ bad: showIssues && liveIssues.some((i) => i.field === 'name') }"
                  type="text"
                  maxlength="120"
                  placeholder="例如：VBAK 销售订单增量"
                  autocomplete="off"
                  @input="saveErr = ''"
                />
                <span class="jf-hint">列表、运行记录与告警里都用这个名字；复制 / 编辑时保持可辨识</span>
              </label>

              <label class="jf-f">
                <span class="jf-l">源连接 <em class="jf-req" aria-hidden="true">*</em></span>
                <select
                  ref="srcSel"
                  class="select"
                  :class="{ bad: showIssues && liveIssues.some((i) => i.field === 'source_conn_id') }"
                  :value="draft.source_conn_id"
                  @change="onSourceChange"
                >
                  <option :value="0" disabled>选择源连接（HANA / MySQL）</option>
                  <option v-for="c in sourceConns" :key="c.id" :value="c.id">{{ c.name }} · {{ c.kind.toUpperCase() }}</option>
                  <option v-if="draft.source_conn_id && !sourceConns.some((c) => c.id === draft.source_conn_id)" :value="draft.source_conn_id">
                    连接 #{{ draft.source_conn_id }}（已不存在）
                  </option>
                </select>
                <span v-if="connsErr" class="jf-hint jf-warn">{{ connsErr }}</span>
                <span v-else class="jf-hint">切换源连接会清空已选表（会先确认）</span>
              </label>

              <label class="jf-f">
                <span class="jf-l">源 Schema / 库 <em class="jf-req" aria-hidden="true">*</em></span>
                <select
                  class="select"
                  :value="sourceSchema"
                  :disabled="!draft.source_conn_id || schemasLoading || (!schemas.length && !schemasError)"
                  @change="onSchemaChange"
                >
                  <option value="">
                    {{ schemasLoading ? '读取 Schema 中…' : !draft.source_conn_id ? '先选源连接' : schemasError ? 'Schema 读取失败' : '选择 Schema' }}
                  </option>
                  <option v-for="s in schemas" :key="s" :value="s">{{ s }}</option>
                  <option v-if="sourceSchema && !schemas.some((s) => s === sourceSchema)" :value="sourceSchema">{{ sourceSchema }}（当前）</option>
                </select>
                <span v-if="schemasError" class="jf-hint jf-warn">
                  Schema 读取失败：{{ schemasError }}
                  <button type="button" class="jf-linkbtn" @click="loadSchemas">重试</button>
                </span>
                <span v-else class="jf-hint">对象搜索与选表都以这个 Schema 为准；切换会清空已选表（会先确认）</span>
              </label>

              <label class="jf-f">
                <span class="jf-l">目标连接（Doris） <em class="jf-req" aria-hidden="true">*</em></span>
                <select
                  ref="dstSel"
                  class="select"
                  :class="{ bad: showIssues && liveIssues.some((i) => i.field === 'target_conn_id') }"
                  :value="draft.target_conn_id"
                  @change="onTargetChange"
                >
                  <option :value="0" disabled>选择目标 Doris 连接</option>
                  <option v-for="c in targetConns" :key="c.id" :value="c.id">{{ c.name }}{{ c.database ? ` · ${c.database}` : '' }}</option>
                  <option v-if="draft.target_conn_id && !targetConns.some((c) => c.id === draft.target_conn_id)" :value="draft.target_conn_id">
                    连接 #{{ draft.target_conn_id }}（已不存在）
                  </option>
                </select>
                <span class="jf-hint">每张表最终写入这里选中的 Doris</span>
              </label>

              <label class="jf-f">
                <span class="jf-l">目标库 <em class="jf-req" aria-hidden="true">*</em></span>
                <input
                  ref="targetDbInput"
                  v-model="draft.target_db"
                  class="input mono"
                  :class="{ bad: showIssues && liveIssues.some((i) => i.field === 'target_db') }"
                  type="text"
                  placeholder="例如 SAPDATA"
                  autocomplete="off"
                  spellcheck="false"
                />
                <span class="jf-hint">Doris 里的数据库名；留空会回落到目标连接的默认库</span>
              </label>
            </div>
          </section>

          <!-- 2 选择源表 -->
          <section ref="tablesCard" class="card jf-card" tabindex="-1" aria-label="选择源表">
            <div class="card-head jf-cardhead">
              <div>
                <div class="card-title">选择源表</div>
                <div class="card-sub">服务端搜索 + 分页浏览当前 Schema 下的表；HANA 源还可从视图 / 存储过程发现依赖表</div>
              </div>
              <span class="jf-step" aria-hidden="true">2</span>
            </div>

            <div v-if="!draft.source_conn_id" class="jf-pad jf-hint">先选择源连接。</div>
            <div v-else-if="!sourceSchema" class="jf-pad jf-hint">先选择源 Schema{{ schemasLoading ? '（读取中…）' : '' }}。</div>
            <SourceBrowser
              v-else
              :conn-id="draft.source_conn_id"
              :schema="sourceSchema"
              :source-kind="sourceKindUpper"
              :selected-keys="selectedKeys"
              :disabled="loading"
              @pick="addTable"
              @unpick="unpick"
              @add-deps="addDeps"
            />

            <div v-if="draft.tables.length" class="jf-chosen">
              <div class="jf-chosen-head">
                <span class="jf-chosen-title">
                  已选 <b>{{ draft.tables.length }}</b> 张源表
                  <span class="jf-hint">首张为主表；其余可设为关联子表或独立同步</span>
                </span>
                <button type="button" class="btn btn-sm btn-ghost jf-remove-txt" @click="clearAllTables">清空已选</button>
              </div>
              <ul class="jf-chips" aria-label="已选源表">
                <li v-for="(t, i) in draft.tables" :key="tKey(t)" class="jf-chip" :class="{ main: i === 0 }">
                  <span class="jf-chip-role">{{ i === 0 ? '主表' : `子表 ${i + 1}` }}</span>
                  <span class="jf-chip-name mono">{{ t.source_schema }}.{{ t.source_table }}</span>
                  <button type="button" class="jf-chip-x" :aria-label="`移除 ${t.source_table}`" :title="`移除 ${t.source_table}`" @click="removeTable(t)">
                    <AppIcon name="close" :size="11" />
                  </button>
                </li>
              </ul>
              <div v-if="wideWarn" class="jf-wide">
                <AppIcon name="warning" :size="15" />
                <div>
                  <b>宽表提示：</b>{{ wideWarn }} 全列同步，每行 JSON 体积大、写入慢。实测：328 列约 2,100 行/秒，只带 30 列约 10,800 行/秒（约 5 倍差距）。建议在下方对应表里只勾选真正用到的列。
                </div>
              </div>
            </div>
            <div v-else class="jf-empty">
              <div class="jf-empty-t">还没有选表</div>
              <div class="jf-hint">在上面的搜索结果里点表名即可加入；至少需要一张主表。视图 / 存储过程可先「查看依赖」，再把依赖表加入。</div>
            </div>
          </section>

          <!-- 每张表配置 -->
          <section v-if="draft.tables.length" class="jf-tables" aria-label="已选表配置">
            <div class="jf-tables-head">
              <div class="jf-tables-title">每张表的写入目标与同步方式</div>
              <div class="card-sub">共 {{ draft.tables.length }} 张表，逐张独立配置：目标表、字段、过滤条件、同步模式、关联与派生列</div>
            </div>
            <TableConfigCard
              v-for="(t, i) in draft.tables"
              :key="tKey(t)"
              :table="t"
              :index="i"
              :is-main="i === 0"
              :is-hana="isHana"
              :map-rows="mapOf(t)"
              :map-loading="mapBusyOf(t)"
              :map-error="mapErrOf(t)"
              :exist="exists[tKey(t)] || null"
              :target-tables="targetTables"
              :target-tables-loading="targetTablesLoading"
              :target-tables-error="targetTablesError"
              :target-conn-name="targetConn?.name || ''"
              :target-db="draft.target_db.trim()"
              :row-count="rowCountOf(t)"
              :open-cols="!!expanded[mapKey(t)]"
              :link-targets="linkTargetsFor(i)"
              @remove="removeTable(t)"
              @set-create="(v: boolean) => setCreate(t, v)"
              @apply-existing="applyExisting(t)"
              @reload-targets="loadTargetTables(true)"
              @toggle-open="toggleOpen(t)"
              @toggle-col="(name: string) => toggleCol(t, name)"
              @all-cols="allCols(t)"
              @no-cols="noCols(t)"
              @retry-map="loadMap(t, true)"
              @set-mode="(m: 'full' | 'slice') => setMode(t, m)"
              @enable-link="enableLink(t)"
            />
          </section>
        </div>

        <!-- 侧列 -->
        <aside class="jf-side">
          <!-- 3 调度 -->
          <section class="card jf-card">
            <div class="card-head jf-cardhead">
              <div>
                <div class="card-title">调度与启用</div>
                <div class="card-sub">任务什么时候跑；cron 留空 = 仅手动（还可被变更队列触发）</div>
              </div>
              <span class="jf-step" aria-hidden="true">3</span>
            </div>
            <div class="segmented jf-cronseg" role="group" aria-label="调度预设">
              <button
                v-for="p in CRON_PRESETS"
                :key="p.label"
                type="button"
                class="seg"
                :class="{ on: draft.cron.trim() === p.value }"
                :aria-pressed="draft.cron.trim() === p.value"
                :title="p.hint"
                @click="draft.cron = p.value"
              >
                {{ p.label }}
              </button>
            </div>
            <label class="jf-f jf-gap">
              <span class="jf-l">cron 表达式（5 段）</span>
              <input
                v-model="draft.cron"
                class="input mono"
                type="text"
                placeholder="*/15 * * * *；留空 = 仅手动"
                autocomplete="off"
                spellcheck="false"
              />
              <span class="jf-hint"><b class="jf-hint-strong">{{ cronSummary }}</b> · {{ cronHint }}</span>
            </label>
            <label class="jf-check jf-gap">
              <input v-model="draft.enabled" type="checkbox" />
              <span>
                <b>启用调度</b>
                <span class="jf-hint-inline">启用后按 cron 自动运行；关闭则只能手动运行 / 被变更队列触发</span>
              </span>
            </label>
          </section>

          <!-- 上游依赖 -->
          <section class="card jf-card">
            <div class="card-head jf-cardhead">
              <div>
                <div class="card-title">上游依赖 <span v-if="upstreamIds.length" class="jf-count">{{ upstreamIds.length }}</span></div>
                <div class="card-sub">上游全部成功后才触发本任务；不选 = 无上游，按自己的调度跑</div>
              </div>
            </div>
            <div v-if="depsErr" class="jf-deps-err"><AppIcon name="warning" :size="14" /><span>{{ depsErr }}</span></div>
            <div v-if="allJobsErr" class="jf-deps-err"><AppIcon name="warning" :size="14" /><span>{{ allJobsErr }}</span></div>
            <div v-if="depsLoading" class="jf-hint">正在读取已有依赖…</div>
            <div v-else-if="!jobOptions.length" class="jf-hint">{{ allJobs.length ? '没有其他可选任务（已排除自身）' : '还没有其他任务可选' }}</div>
            <div v-else class="jf-deps">
              <label v-for="o in jobOptions" :key="o.id" class="jf-dep" :class="{ on: upstreamIds.includes(o.id) }">
                <input type="checkbox" :checked="upstreamIds.includes(o.id)" @change="toggleUpstream(o.id)" />
                <span class="jf-dep-name">{{ o.name }} <span class="jf-dep-id">#{{ o.id }}</span></span>
                <span class="pill" :class="o.enabled ? 'ok' : 'idle'"><span class="dot" />{{ o.enabled ? '启用' : '停用' }}</span>
              </label>
            </div>
            <p class="jf-hint jf-gap">依赖在任务保存后单独写入；写入失败不会回滚任务本身，会给出提示。</p>
          </section>

          <!-- 数据量 -->
          <section class="card jf-card">
            <div class="card-head jf-cardhead">
              <div>
                <div class="card-title">涉及的数据量</div>
                <div class="card-sub">源表当前总行数（估算）；实际写入量由过滤条件决定</div>
              </div>
            </div>
            <div v-if="draft.tables.length" class="jf-rows">
              <div v-for="t in draft.tables" :key="tKey(t)" class="jf-rowline">
                <span class="jf-rowname mono">{{ t.source_table }}</span>
                <span class="jf-rownum">
                  {{ rowCountOf(t) != null ? `${fmtInt(rowCountOf(t) as number)} 行` : rowCountOf(t) === null ? '未知' : '读取中…' }}
                </span>
              </div>
              <div class="jf-rowline total">
                <span>源表合计</span>
                <span>{{ unknownRows ? '部分未知' : `${fmtInt(totalRows)} 行` }}</span>
              </div>
            </div>
            <div v-else class="jf-hint">先选主表，这里会显示源表行数。</div>
          </section>

          <!-- 4 写入与失败策略 -->
          <section class="card jf-card">
            <div class="card-head jf-cardhead">
              <div>
                <div class="card-title">写入与失败策略</div>
                <div class="card-sub">全量覆盖、告警与校验；改动保存后生效</div>
              </div>
              <span class="jf-step" aria-hidden="true">4</span>
            </div>
            <label class="jf-check jf-gap jf-danger-check">
              <input v-model="draft.truncate_before" type="checkbox" />
              <span>
                <b>写入前清空目标表（TRUNCATE · 全量覆盖）</b>
                <span class="jf-hint-inline">每张非切片表写入前先 TRUNCATE 目标表。只在你确定要整表重灌时开启；切片表不参与 TRUNCATE。</span>
              </span>
            </label>
            <div class="jf-fieldgrid2 jf-gap">
              <label class="jf-f">
                <span class="jf-l">并行度</span>
                <input
                  ref="parallelInput"
                  v-model.number="draft.parallelism"
                  class="input mono"
                  :class="{ bad: showIssues && liveIssues.some((i) => i.field === 'parallelism') }"
                  type="number"
                  :min="PARALLELISM_MIN"
                  :max="PARALLELISM_MAX"
                  step="1"
                />
                <span class="jf-hint">同一任务内并发写入表的数量（{{ PARALLELISM_MIN }}–{{ PARALLELISM_MAX }}）</span>
              </label>
              <label class="jf-f">
                <span class="jf-l">推送策略</span>
                <select v-model="draft.notify" class="select">
                  <option v-for="o in NOTIFY_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
                </select>
                <span class="jf-hint">渠道与消息样式在「推送设置」页配；这里只决定这个任务推不推</span>
              </label>
              <label class="jf-f">
                <span class="jf-l">SLA 分钟数 <span class="jf-opt">（0 = 不检查）</span></span>
                <input
                  ref="slaInput"
                  v-model.number="draft.sla_minutes"
                  class="input mono"
                  :class="{ bad: showIssues && liveIssues.some((i) => i.field === 'sla_minutes') }"
                  type="number"
                  min="0"
                  step="5"
                />
                <span class="jf-hint">超过这个时长还没跑完就告警</span>
              </label>
              <label class="jf-f">
                <span class="jf-l">连续失败告警次数</span>
                <input
                  ref="alertInput"
                  v-model.number="draft.alert_after_fails"
                  class="input mono"
                  :class="{ bad: showIssues && liveIssues.some((i) => i.field === 'alert_after_fails') }"
                  type="number"
                  min="1"
                  max="99"
                  step="1"
                />
                <span class="jf-hint">连续失败达到这个次数才推送，默认 3</span>
              </label>
            </div>
            <label class="jf-check jf-gap">
              <input v-model="draft.verify_rows" type="checkbox" />
              <span>
                <b>运行后校验行数</b>
                <span class="jf-hint-inline">对源 / 目标各做一次 COUNT(*)，结果写进运行记录，便于发现丢行</span>
              </span>
            </label>
          </section>
        </aside>
      </div>

      <!-- 整页模式底部操作条 -->
      <footer v-if="props.mode === 'page'" class="jf-actionbar">
        <div class="jf-actionbar-hint" :class="{ warn: !!liveIssue }">
          <template v-if="liveIssue"><AppIcon name="info" :size="14" /><span>{{ liveIssue }}</span></template>
          <template v-else><AppIcon name="check" :size="14" /><span>必填项已就绪，可保存{{ draft.tables.length ? ` · ${draft.tables.length} 张表` : '' }}</span></template>
        </div>
        <div class="jf-actionbar-btns">
          <button type="button" class="btn btn-ghost" :disabled="busy" @click="requestClose">取消</button>
          <button type="button" class="btn" :disabled="busy || !draft.tables.length || previewBusy" @click="openPreview">
            {{ previewBusy ? '生成中…' : '预览配置' }}
          </button>
          <button type="button" class="btn" :disabled="busy || !draft.tables.length || ddlBusy" @click="openDdl">
            {{ ddlBusy ? '生成中…' : '生成建表语句' }}
          </button>
          <button type="button" class="btn" :disabled="busy" @click="save(false)">
            {{ saving ? '保存中…' : editing ? '保存修改' : '创建任务' }}
          </button>
          <button type="button" class="btn btn-primary" :disabled="busy" @click="save(true)">
            {{ running ? '启动中…' : editing ? '保存并试跑' : '创建并试跑' }}
          </button>
        </div>
      </footer>

      <!-- 预览配置 -->
      <JobsModal
        v-if="previewOpen"
        :title="`生成的同步配置${previewItems ? ` · ${previewItems.length}` : ''}`"
        sub="保存前预览每张表实际会执行的同步配置（只读，不会触发运行）"
        wide
        @close="previewOpen = false"
      >
        <template #head-actions>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="previewBusy" @click="fetchPreview">刷新</button>
        </template>
        <div v-if="previewBusy" class="jf-state" role="status"><span class="jf-spin" aria-hidden="true" /> 正在生成配置…</div>
        <div v-else-if="previewErr" class="jf-state jf-state-err" role="alert">
          <AppIcon name="warning" :size="16" />
          <div class="jf-state-txt"><strong>生成预览失败</strong><p>{{ previewErr }}</p></div>
          <button type="button" class="btn btn-sm" @click="fetchPreview">重试</button>
        </div>
        <div v-else-if="previewItems && !previewItems.length" class="jf-state">没有可预览的配置。</div>
        <div v-else class="jf-modal-list">
          <div v-for="p in previewItems || []" :key="p.table" class="jf-modal-item">
            <div class="jf-modal-head">
              <span class="mono jf-modal-name">{{ p.table }}</span>
              <button type="button" class="btn btn-sm btn-ghost" @click="copyBlock(p.config, '配置')">复制</button>
            </div>
            <pre class="jf-pre">{{ p.config }}</pre>
          </div>
        </div>
      </JobsModal>

      <!-- 建表语句 -->
      <JobsModal
        v-if="ddlOpen"
        :title="`Doris 建表语句${ddlItems ? ` · ${ddlItems.length}` : ''}`"
        sub="平台不会自动建表：请复制到 Doris 执行后再启用任务"
        wide
        @close="ddlOpen = false"
      >
        <template #head-actions>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="ddlBusy || !ddlItems?.length" @click="copyAllDdl">全部复制</button>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="ddlBusy" @click="fetchDdl">刷新</button>
        </template>
        <div v-if="ddlBusy" class="jf-state" role="status"><span class="jf-spin" aria-hidden="true" /> 正在生成建表语句…</div>
        <div v-else-if="ddlErr" class="jf-state jf-state-err" role="alert">
          <AppIcon name="warning" :size="16" />
          <div class="jf-state-txt"><strong>生成建表语句失败</strong><p>{{ ddlErr }}</p></div>
          <button type="button" class="btn btn-sm" @click="fetchDdl">重试</button>
        </div>
        <div v-else-if="ddlItems && !ddlItems.length" class="jf-state">当前配置不需要生成建表语句（例如都写已有表）。</div>
        <div v-else class="jf-modal-list">
          <div v-for="d in ddlItems || []" :key="d.table" class="jf-modal-item">
            <div class="jf-modal-head">
              <span class="mono jf-modal-name">{{ d.table }}</span>
              <span class="jf-modal-notes">
                <span v-for="n in d.notes" :key="n" class="tag">{{ n }}</span>
              </span>
              <button type="button" class="btn btn-sm btn-ghost" @click="copyBlock(d.ddl, '建表语句')">复制</button>
            </div>
            <pre class="jf-pre">{{ d.ddl }}</pre>
          </div>
        </div>
      </JobsModal>
    </template>
  </div>
</template>

<style scoped>
.jf {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.jf--page {
  padding-bottom: 14px;
}
.jf--dialog {
  gap: 12px;
}

/* 页头（整页模式） */
.jf-pagehead {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 2px 2px 2px;
}
.jf-pagehead-main {
  min-width: 0;
  flex: 1 1 420px;
}
.jf-back {
  margin-bottom: 4px;
  padding-left: 4px;
  gap: 4px;
}
.jf-title {
  margin: 2px 0 0;
  font-size: var(--fs-xl);
  font-weight: 650;
  letter-spacing: -0.2px;
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.jf-sub {
  margin: 5px 0 0;
  font-size: var(--fs-sm);
  color: var(--muted);
  line-height: 1.55;
}
.jf-pagehead-side {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-bottom: 4px;
}
.jf-dirty {
  color: var(--warn-ink);
  background: rgba(184, 117, 0, 0.1);
  border-color: rgba(184, 117, 0, 0.22);
}

/* 状态 */
.jf-state {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 28px 18px;
  font-size: var(--fs-md);
  color: var(--muted);
  justify-content: center;
  text-align: center;
}
.jf-state-err {
  justify-content: flex-start;
  text-align: left;
  color: var(--err-ink);
  border-color: rgba(208, 59, 87, 0.25);
}
.jf-state-txt {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.jf-state-txt strong {
  color: var(--err-ink);
  font-size: var(--fs-base);
}
.jf-state-txt p {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--fs-sm);
  line-height: 1.55;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.jf-state-acts {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.jf-spin {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: jf-spin 0.8s linear infinite;
  flex: 0 0 auto;
}
@keyframes jf-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 错误 / 校验横幅 */
.jf-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--r-md);
  border: 1px solid rgba(184, 117, 0, 0.25);
  background: linear-gradient(180deg, #fffaf0, #fff5e2);
  color: var(--warn-ink);
  font-size: var(--fs-sm);
  line-height: 1.55;
  scroll-margin-top: 90px;
}
.jf-banner.err {
  border-color: rgba(208, 59, 87, 0.28);
  background: linear-gradient(180deg, #fff7f8, #fff0f2);
  color: var(--err-ink);
}
.jf-banner:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.jf-banner > :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
}
.jf-banner-body {
  flex: 1 1 200px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.jf-banner-body strong {
  font-size: var(--fs-md);
  font-weight: 640;
}
.jf-banner-msg {
  margin: 0;
  color: var(--ink);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  user-select: text;
}
.jf-issues {
  margin: 2px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.jf-issues-more {
  color: var(--muted);
  list-style: none;
  margin-left: -14px;
}

/* 主体两列 */
.jf-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(300px, 0.9fr);
  gap: 14px;
  align-items: start;
}
.jf-main,
.jf-side {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
.jf-card {
  min-width: 0;
}
.jf-cardhead {
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.jf-step {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  border-radius: var(--capsule);
  display: grid;
  place-items: center;
  font-size: var(--fs-xs);
  font-weight: 650;
  color: var(--accent);
  background: var(--accent-soft);
  border: 1px solid transparent;
}
.jf-tables {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.jf-tables-head {
  padding: 4px 2px 0;
}
.jf-tables-title {
  font-size: var(--fs-base);
  font-weight: 620;
  letter-spacing: 0.15px;
}

/* 表单字段 */
.jf-fieldgrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 12px;
}
.jf-fieldgrid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 10px;
}
.jf-f {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.jf-f-wide {
  grid-column: 1 / -1;
}
.jf-l {
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--ink-2);
  line-height: 1.4;
  letter-spacing: 0.01em;
}
.jf-req {
  color: var(--err-ink);
  font-style: normal;
  margin-left: 2px;
}
.jf-opt {
  font-weight: 400;
  color: var(--muted);
  font-size: 11px;
}
.jf-hint {
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.jf-hint-strong {
  color: var(--ink-2);
  font-weight: 600;
}
.jf-warn {
  color: var(--warn-ink);
}
.jf-linkbtn {
  border: 0;
  padding: 0 2px;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: var(--fs-xs);
  font-weight: 600;
  cursor: pointer;
  border-radius: 4px;
}
.jf-linkbtn:hover {
  text-decoration: underline;
}
.jf-linkbtn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.jf-gap {
  margin-top: 10px;
}
.jf-pad {
  padding: 8px 2px;
}
.jf-empty {
  margin-top: 10px;
  padding: 16px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px dashed var(--line-strong);
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: flex-start;
}
.jf-empty-t {
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--ink-2);
}

/* 已选表 chips */
.jf-chosen {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.jf-chosen-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.jf-chosen-title {
  font-size: var(--fs-sm);
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.jf-chosen-title b {
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.jf-chosen-title .jf-hint {
  margin-left: 4px;
}
.jf-chips {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.jf-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-height: 28px;
  padding: 2px 4px 2px 8px;
  border-radius: var(--capsule);
  background: var(--surface-2);
  border: 1px solid var(--line);
  font-size: var(--fs-xs);
  color: var(--ink-2);
  min-width: 0;
}
.jf-chip.main {
  background: var(--accent-soft);
  border-color: transparent;
  color: var(--ink);
}
.jf-chip-role {
  font-size: 10px;
  font-weight: 650;
  color: var(--accent);
  white-space: nowrap;
}
.jf-chip-name {
  font-size: var(--fs-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.jf-chip-x {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--muted);
  display: grid;
  place-items: center;
  cursor: pointer;
  transition: background 0.12s var(--ease), color 0.12s var(--ease), transform 0.12s var(--ease);
}
.jf-chip-x:hover {
  background: var(--hover);
  color: var(--err-ink);
}
.jf-chip-x:active {
  transform: scale(0.9);
  background: var(--line);
}
.jf-chip-x:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.jf-wide {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 9px 11px;
  border-radius: var(--r-md);
  background: linear-gradient(180deg, #fffaf0, rgba(255, 244, 222, 0.75));
  border: 1px solid rgba(184, 117, 0, 0.22);
  color: var(--warn-ink);
  font-size: var(--fs-xs);
  line-height: 1.55;
}
.jf-wide > :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
}
.jf-wide b {
  font-weight: 650;
}

/* 调度 */
.jf-cronseg {
  display: flex;
  flex-wrap: wrap;
  max-width: 100%;
  row-gap: 2px;
}
.jf-cronseg .seg {
  height: 28px;
  padding: 0 10px;
  font-size: var(--fs-sm);
}

/* 复选框行 */
.jf-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  cursor: pointer;
  min-width: 0;
}
.jf-check input[type='checkbox'] {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin: 2px 0 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.jf-check input[type='checkbox']:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.jf-check > span {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.jf-check b {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink);
  line-height: 1.45;
}
.jf-hint-inline {
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.jf-danger-check b {
  color: var(--warn-ink);
}
.jf-count {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 7px;
  margin-left: 4px;
  border-radius: var(--capsule);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  vertical-align: 1px;
}

/* 上游依赖 */
.jf-deps {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 220px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px;
  border-radius: 10px;
}
.jf-dep {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 5px 8px;
  border-radius: 9px;
  border: 1px solid transparent;
  cursor: pointer;
  transition: background 0.12s var(--ease), border-color 0.12s var(--ease);
  min-width: 0;
}
.jf-dep:hover {
  background: var(--hover);
}
.jf-dep.on {
  background: var(--accent-soft);
  border-color: rgba(47, 107, 255, 0.24);
}
.jf-dep input[type='checkbox'] {
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
  cursor: pointer;
}
.jf-dep input[type='checkbox']:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.jf-dep-name {
  flex: 1 1 100px;
  min-width: 0;
  font-size: var(--fs-sm);
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jf-dep-id {
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.jf-deps-err {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 9px;
  border-radius: 9px;
  background: rgba(184, 117, 0, 0.08);
  color: var(--warn-ink);
  font-size: var(--fs-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.jf-deps-err > :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
}

/* 数据量 */
.jf-rows {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.jf-rowline {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--fs-sm);
  color: var(--ink-2);
  min-width: 0;
}
.jf-rowline.total {
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  color: var(--ink);
  font-weight: 650;
}
.jf-rowname {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  font-size: var(--fs-xs);
}
.jf-rownum {
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
  font-size: var(--fs-xs);
  color: var(--ink-2);
  white-space: nowrap;
}

/* 底部操作条：内容层吸底（surface，不加 backdrop-filter） */
.jf-actionbar {
  position: sticky;
  bottom: 0;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 11px 14px;
  border-radius: var(--r-md);
  background: linear-gradient(180deg, #ffffff, #f8fafd);
  border: 1px solid var(--line);
  box-shadow: 0 -14px 28px -24px rgba(12, 24, 52, 0.38), var(--shadow-content);
  margin-top: 2px;
}
.jf-actionbar-hint {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  flex: 1 1 220px;
  min-width: 0;
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--ok-ink);
  overflow-wrap: anywhere;
}
.jf-actionbar-hint.warn {
  color: var(--warn-ink);
}
.jf-actionbar-hint > :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
}
.jf-actionbar-btns {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  flex: 0 1 auto;
}

/* 预览 / DDL 弹层内容 */
.jf-modal-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.jf-modal-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.jf-modal-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.jf-modal-name {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink);
  overflow-wrap: anywhere;
  flex: 1 1 140px;
  min-width: 0;
}
.jf-modal-notes {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.jf-pre {
  margin: 0;
  padding: 12px 14px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--ink);
  font-family: var(--mono);
  font-size: var(--fs-xs);
  line-height: 1.6;
  white-space: pre;
  overflow: auto;
  max-height: 340px;
  overscroll-behavior: contain;
}

/* 响应式：1024 / 768 / 390 */
@media (max-width: 1120px) {
  .jf-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .jf-side {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: start;
    gap: 14px;
  }
  .jf-side > .jf-card:first-child {
    grid-column: 1 / -1;
  }
}
@media (max-width: 760px) {
  .jf-side {
    display: flex;
  }
  .jf-fieldgrid {
    grid-template-columns: minmax(0, 1fr);
  }
  .jf-title {
    font-size: var(--fs-lg);
  }
}
@media (max-width: 520px) {
  .jf-fieldgrid2 {
    grid-template-columns: minmax(0, 1fr);
  }
  .jf-pagehead {
    align-items: flex-start;
  }
  .jf-actionbar {
    padding: 10px;
    gap: 8px;
  }
  .jf-actionbar-btns {
    width: 100%;
    justify-content: stretch;
  }
  .jf-actionbar-btns .btn {
    flex: 1 1 auto;
    padding: 0 10px;
  }
  .jf-cronseg .seg {
    padding: 0 8px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .jf,
  .jf * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
    scroll-behavior: auto !important;
  }
  .jf-spin {
    animation: none;
  }
}
</style>
