<script setup lang="ts">
/**
 * 同步任务核心表单（P2-01 单一事实来源）。
 *
 * 两个入口共用这一份：
 *   - JobDialog.vue    → 弹框外壳（JobsModal + 本组件 mode="dialog"，底部操作条在 JobDialog）；
 *   - JobDesigner.vue  → 整页外壳（/jobs/new 与 /jobs/:id，mode="page"，自带底部操作条 + 路由离开守卫）。
 *
 * 字段、校验、对象发现、字段映射、关联、同步模式、上游依赖、调度、失败策略、预览 / DDL、
 * 保存（含试跑）全部只在这里实现一次；外壳不复制任何规则。
 *
 * 可靠性要点（P1-01 ~ P1-04）：
 * - dirty 快照 = 任务主体 draft（所有可持久化字段）+ 上游依赖 upstreamIds；主体 baseline 与依赖 baseline 分开维护，
 *   均只来自最近一次成功加载或成功提交的服务端状态（保存成功后用「提交时冻结的快照」推进，而不是当前 snapshot）。
 * - 上游依赖是显式状态机 idle|loading|loaded|error：只有 loaded 才可编辑；GET 失败/超时绝不用 [] 覆盖旧依赖，
 *   保存主体时跳过依赖 PUT，保留可见错误与重试入口；依赖 PUT 失败保留持久错误 + 独立「重试保存依赖」。
 * - 保存期间 formLocked 锁定全部可编辑控件；提交前冻结 payload / snapshot；主体、依赖、试跑分别反馈，互不误报。
 * - 离开保护（页面路由守卫、关闭按钮、弹框 Esc/遮罩、beforeunload）全部走 confirmLeave 这一份 policy；
 *   保存成功后的程序化跳转用「一次性放行信号」，用后即清，绝不永久 allowLeave。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AppIcon from '../AppIcon.vue'
import JobDraftBanner from './JobDraftBanner.vue'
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
import { session } from '../../lib/auth'
import {
  JOB_DRAFT_SCHEMA_VERSION,
  jobDraftScopeFor,
  jobDraftUserScope,
  serverConfigVersion,
  shouldGuardBeforeUnload,
} from '../../lib/jobDraft'
import { useJobDraftRecovery } from '../../lib/useJobDraftRecovery'
import {
  CRON_PRESETS,
  MANUAL_CRON_HINT,
  NOTIFY_OPTIONS,
  PARALLELISM_MAX,
  PARALLELISM_MIN,
  cronText,
  draftForCopy,
  draftFromJob,
  draftSnapshot,
  draftToPayload,
  emptyDraft,
  guessLinkCol,
  jobSnapshot,
  matchColumns,
  newTableDraft,
  normalizeIds,
  sameIdSet,
  validateDraft,
  type DepsLoadState,
  type FormIssue,
  type JobDraft,
  type JobSavedMeta,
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
  /** meta 分项回报主体 / 依赖 / 试跑结果；弹框与整页据此决定是否自动关闭 / 跳转。 */
  (e: 'saved', job: Job, meta: JobSavedMeta): void
}>()

const router = useRouter()
/** 本次编辑会话对应的任务 id：props.job（已有）或本次成功创建后的 savedJobId（新建任务在试跑失败后继续编辑/再保存）。 */
const savedJobId = ref<number | null>(null)
const effectiveJobId = computed<number | null>(() => props.job?.id ?? savedJobId.value ?? null)
const editing = computed(() => !!props.job || savedJobId.value != null)
const isCopy = computed(() => !editing.value && !!props.copyFrom)
/** DRAFT-01：手动「刷新服务端版本」后使用最新 GET 到的 Job（不依赖父组件重新传 props）。 */
const serverJob = ref<Job | null>(null)
const sourceJob = computed<Job | null>(() => serverJob.value ?? props.job ?? null)

const loading = ref(true)
const loadErr = ref('')
const conns = ref<Connection[]>([])
const connsErr = ref('')

const draft = reactive<JobDraft>(emptyDraft())
/** 任务主体 baseline（draft 的 JSON 快照）：最近一次成功加载或成功提交的服务端主体状态。 */
const bodyBaseline = ref('')
/** 初始化回填期间，watcher 不要清空/触发额外加载。 */
const hydrating = ref(true)
let disposed = false

/**
 * 一次性路由放行信号：只在「保存成功后的程序化跳转」/「用户确认放弃后的返回」后短暂有效（目标路径 + 2s 过期）。
 * 由 confirmLeave 消费一次即清，绝不永久 allowLeave。
 */
let leaveAllowance: { path: string; at: number } | null = null
let leaveAllowTimer: ReturnType<typeof setTimeout> | null = null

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

const allJobs = ref<Job[]>([])
const allJobsErr = ref('')
const upstreamIds = ref<number[]>([])
/** 上游依赖读取状态机（P1-03）。 */
const depsState = ref<DepsLoadState>('idle')
/** 依赖 baseline：最近一次成功 GET / PUT 的服务端依赖集合；未成功读取前为 null（未知，不等于空）。 */
const depsBaseline = ref<number[] | null>(null)
const depsErr = ref('')
const depsSaveErr = ref('')
const depsSaving = ref(false)
const depsLoading = computed(() => depsState.value === 'loading')
let depsSeq = 0
const DEPS_LOAD_TIMEOUT_MS = 10000

const saving = ref(false)
const running = ref(false)
/** 任务主体保存失败（服务端错误）。 */
const saveErr = ref('')
/** 保存并试跑：任务主体已保存，但启动运行失败（不误报成保存失败）。 */
const runErr = ref('')
/** 任务主体已保存，但上游依赖未保存 / 未读取成功的持久提示（不自动消失）。 */
const saveNotice = ref('')
/** 保存期间又出现了未包含在提交快照里的新修改（锁定失效时的兜底提示）。 */
const staleSaveNotice = ref('')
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

/** 保存中（主体 / 依赖重试 / 试跑启动）都算 busy；也只在这段时间锁定表单。 */
const busy = computed(() => saving.value || running.value || depsSaving.value)
/** DRAFT-01：只有持有写入权的标签页可编辑；blocked / stale / takeover / uncoordinated 一律只读。 */
const draftEditable = computed(() => draftLockState.value === 'held')
/** P1-04：保存期间 + 非写入实例只读，传播到所有可编辑控件 / 复合组件的锁。 */
const formLocked = computed(() => busy.value || !draftEditable.value)

const sourceConns = computed(() => conns.value.filter((c) => c.kind !== 'doris'))
const targetConns = computed(() => conns.value.filter((c) => c.kind === 'doris'))
const sourceConn = computed(() => conns.value.find((c) => c.id === draft.source_conn_id) || null)
const targetConn = computed(() => conns.value.find((c) => c.id === draft.target_conn_id) || null)
const sourceKindUpper = computed(() => String(sourceConn.value?.kind || '').toUpperCase())
const isHana = computed(() => sourceConn.value?.kind === 'hana')

const liveIssues = computed<FormIssue[]>(() => validateDraft(draft))
const liveIssue = computed(() => liveIssues.value[0]?.message || '')
const bannerVisible = computed(
  () =>
    !!saveErr.value ||
    !!runErr.value ||
    !!saveNotice.value ||
    !!staleSaveNotice.value ||
    (showIssues.value && liveIssues.value.length > 0),
)

const jobOptions = computed(() => {
  const selfId = props.job?.id ?? savedJobId.value ?? 0
  return allJobs.value.filter((j) => j.id !== selfId).slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
})

const selectedKeys = computed(() => draft.tables.map((t) => `${t.source_schema}.${t.source_table}`))
const totalRows = computed(() => draft.tables.reduce((sum, t) => sum + (typeof rowCounts[tKey(t)] === 'number' ? (rowCounts[tKey(t)] as number) : 0), 0))
const unknownRows = computed(() => draft.tables.some((t) => rowCounts[tKey(t)] == null))

/** P1-02 / P1-03：主体 dirty 与依赖 dirty 分开算，任一为 true 就是有未保存修改。 */
const bodyDirty = computed(
  () => !loading.value && !loadErr.value && bodyBaseline.value !== '' && draftSnapshot(draft) !== bodyBaseline.value,
)
const depsDirty = computed(
  () => depsState.value === 'loaded' && depsBaseline.value !== null && !sameIdSet(upstreamIds.value, depsBaseline.value),
)
const isDirty = computed(() => bodyDirty.value || depsDirty.value)

// ── P0 本地草稿自动恢复（IndexedDB；白名单 / 版本冲突 / 依赖分项 / 非阻断告警） ──────────
/** 非敏感用户隔离标识：user:<id> / username / AUTH=off 的 local；绝不使用 token。 */
const draftUserScope = computed(() => jobDraftUserScope(session.value))
/** 稳定草稿作用域：job:<id>；/jobs/new = new:page；弹框新建 = new:dialog；弹框复制 = copy:<srcId>:dialog。 */
const draftScope = computed(() =>
  jobDraftScopeFor({
    mode: props.mode,
    userScope: draftUserScope.value,
    jobId: effectiveJobId.value,
    copySourceId: props.copyFrom?.id ?? null,
  }),
)
/** 当前载入（或刚保存返回）的服务端配置稳定哈希 —— 草稿 baseServerVersion 冲突判定用；新建 / 复制为 ''。 */
const draftBaseVersion = ref('')
const draftBaseCreatedAt = ref<string | null>(null)

const {
  state: draftState,
  warning: draftWarning,
  warningDismissed: draftWarningDismissed,
  details: draftDetails,
  persisted: draftPersisted,
  savedAt: draftSavedAt,
  saveState: draftSaveState,
  draftKey: draftKeyRef,
  serverVersion: draftServerVersion,
  resetForLoad: resetDraftForLoad,
  checkAfterLoad: checkDraftAfterLoad,
  onFormChanged: onDraftFormChanged,
  restore: restoreDraft,
  discard: discardDraft,
  loadServer: loadServerVersion,
  dismissWarning: dismissDraftWarning,
  dismissRestored: dismissRestoredDraft,
  discardForLeave: discardDraftForLeave,
  markSaveFailed: markDraftSaveFailed,
  handleBodySaved: handleDraftBodySaved,
  handleDepsSavedOnly: handleDraftDepsSavedOnly,
  lockState: draftLockState,
  lockMode: draftLockMode,
  lockReason: draftLockReason,
  tabId: draftTabId,
  persistState: draftPersistState,
  writeRevision: draftRevision,
  lockDiagnostics: draftLockDiagnostics,
  startOwnership: startDraftOwnership,
  takeoverOwnership: takeoverDraftOwnership,
  resumeAfterRefresh: resumeDraftAfterRefresh,
  getStoredDraftBaseVersion: getStoredDraftBaseVersion,
  flushDraft: flushDraftNow,
  cleanup: cleanupDraftRecovery,
} = useJobDraftRecovery({
  scope: draftScope,
  getDraft: () => draft,
  getDeps: () => (depsState.value === 'loaded' ? normalizeIds(upstreamIds.value) : null),
  getServerVersion: () => draftBaseVersion.value,
  getServerCreatedAt: () => draftBaseCreatedAt.value,
  canPersist: () => !loading.value && !loadErr.value && !hydrating.value && !busy.value,
  isDirty: () => isDirty.value,
  isBodyDirty: () => bodyDirty.value,
  isDepsDirty: () => depsDirty.value,
  applyDraft: (restored, deps) => applyRestoredDraft(restored, deps),
  revertToServer: () => revertFormToServerBaseline(),
})

const cronHint = computed(() => {
  const c = draft.cron.trim()
  const hit = CRON_PRESETS.find((p) => p.value === c)
  if (hit) return hit.hint
  return c ? `自定义 cron：保存时由后端校验格式（5 段：分 时 日 月 周）` : MANUAL_CRON_HINT
})
const cronSummary = computed(() => cronText(draft.cron))

/** DRAFT-02：持久化状态中文文案。saving-local / dirty / storage-error 绝不显示“已保存到本机”。 */
const persistText = computed(() => {
  switch (draftPersistState.value) {
    case 'dirty':
      return '尚未写入本机（等待自动保存）'
    case 'saving-local':
      return '正在写入本机…'
    case 'persisted':
      return '已保存到本机'
    case 'storage-error':
      return '本机保存失败（仍可继续编辑与保存到服务器）'
    default:
      return '没有待写入本机的草稿修改'
  }
})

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
/** 完整可持久化快照：任务主体 draft + 上游依赖 upstreamIds（只改依赖也会变）。 */
function snapshot(): string {
  try {
    return jobSnapshot(draft, upstreamIds.value)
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
  runErr.value = ''
}

/** 草稿恢复 / 还原后刷新只读派生缓存：源 schema 列表、字段候选、行数（不写服务端）。 */
function refreshDraftDerivedCaches() {
  sourceSchema.value = draft.tables[0]?.source_schema || ''
  void loadSchemas()
  for (const t of draft.tables) {
    void loadMap(t)
    void ensureRowCount(t)
  }
}

/**
 * 把恢复的草稿写入表单。baseline（bodyBaseline / depsBaseline）保持为当前服务端状态，
 * 因此 bodyDirty / depsDirty 自然反映「恢复出来的内容相对服务端是否未保存」。
 * 返回附加提示（依赖未读取成功时不会把草稿依赖悄悄套到未知状态上）。
 */
function applyRestoredDraft(restored: JobDraft, deps: number[] | null): string {
  Object.assign(draft, restored)
  resetCaches()
  saveNotice.value = ''
  staleSaveNotice.value = ''
  depsSaveErr.value = ''
  refreshDraftDerivedCaches()
  let extra = ''
  if (deps !== null) {
    if (depsState.value === 'loaded') {
      upstreamIds.value = normalizeIds(deps)
    } else {
      extra = '上游依赖当前尚未读取成功，草稿中的依赖选择没有应用；请先重试读取依赖，再核对并保存依赖。'
    }
  }
  return extra
}

/** 放弃草稿 / 载入服务端版本：把表单还原到当前服务端基线（不重新请求、不改服务端）。 */
function revertFormToServerBaseline() {
  const parsed = ((): JobDraft | null => {
    try {
      return JSON.parse(bodyBaseline.value) as JobDraft
    } catch {
      return null
    }
  })()
  if (parsed && Array.isArray(parsed.tables)) {
    Object.assign(draft, parsed)
  }
  resetCaches()
  saveNotice.value = ''
  staleSaveNotice.value = ''
  depsSaveErr.value = ''
  if (depsState.value === 'loaded' && depsBaseline.value !== null) {
    upstreamIds.value = [...depsBaseline.value]
  }
  refreshDraftDerivedCaches()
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
  await flushDraftNow()
  hydrating.value = true
  loading.value = true
  resetDraftForLoad()
  loadErr.value = ''
  connsErr.value = ''
  allJobsErr.value = ''
  depsErr.value = ''
  depsSaveErr.value = ''
  saveNotice.value = ''
  staleSaveNotice.value = ''
  runErr.value = ''
  bodyBaseline.value = ''
  savedJobId.value = null
  clearOneShotLeave()
  depsSeq++
  depsState.value = 'idle'
  depsBaseline.value = null
  upstreamIds.value = []
  resetCaches()
  try {
    let cs: Connection[]
    try {
      cs = await api.conns.list()
    } catch (e) {
      connsErr.value = errMsg(e)
      throw new Error(`读取连接列表失败：${errMsg(e)}`, { cause: e })
    }
    conns.value = cs
    try {
      allJobs.value = await api.jobs.list()
    } catch (e) {
      allJobs.value = []
      allJobsErr.value = `读取任务清单失败，暂时无法选择上游依赖：${errMsg(e)}`
    }
    let d: JobDraft
    const baseJob = sourceJob.value
    if (baseJob) d = draftFromJob(baseJob)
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

    // 上游依赖与主体数据并行加载（同步置为 loading/loaded，失败只影响依赖区状态，不挡主体编辑）
    const depsPromise = loadDeps()

    await loadSchemas()
    if (!sourceSchema.value && schemas.value.length) {
      sourceSchema.value = schemas.value.includes('SAPHANADB') ? 'SAPHANADB' : schemas.value[0]
    }
    // 先把已选表的字段映射拉回来，再做已有表的字段对齐与行数
    if (draft.tables.length) {
      await Promise.all(draft.tables.map((t) => loadMap(t)))
      if (draft.target_conn_id && draft.target_db.trim()) {
        // 仅初始化回填时按目标表对齐一次；只覆盖字段对齐结果，不改 target_table
        for (const t of draft.tables) {
          if (!t.create_table && t.target_table.trim()) await applyExisting(t)
        }
      }
      for (const t of draft.tables) void ensureRowCount(t)
    }
    // 主体 baseline：只包含 draft（依赖 baseline 由 loadDeps 单独维护，互不串扰）
    bodyBaseline.value = draftSnapshot(draft)
    draftBaseVersion.value = baseJob ? serverConfigVersion(baseJob) : ''
    draftBaseCreatedAt.value = baseJob?.created_at || null
    // 首次服务端加载完成后才读取 / 比较草稿；等依赖读取落定（最多 1.5s；超时不阻塞页面，恢复时依赖未能应用会明确提示）。
    await Promise.race([depsPromise, new Promise<void>((resolve) => setTimeout(resolve, 1500))])
    if (disposed) return
    await checkDraftAfterLoad()
  } catch (e) {
    loadErr.value = errMsg(e)
  } finally {
    loading.value = false
    await nextTick()
    hydrating.value = false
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

// ── 上游依赖状态机（P1-03） ────────────────────────────────────────────────────
/**
 * 读取上游依赖：
 * - 新建 / 复制：从 loaded + 空依赖开始（不复制原任务的依赖）；
 * - 编辑旧任务：只有 GET 成功才进入 loaded 并设置 baseline；失败/超时进入 error，保留 upstreamIds（不拿 [] 当“想清空”）。
 * 注意：finally 绝不无条件置 loaded；只有成功分支才 loaded。
 */
async function loadDeps() {
  const my = ++depsSeq
  const job = sourceJob.value
  depsErr.value = ''
  depsSaveErr.value = ''
  if (!job) {
    upstreamIds.value = []
    depsBaseline.value = []
    depsState.value = 'loaded'
    return
  }
  depsState.value = 'loading'
  depsBaseline.value = null
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const d = await Promise.race([
      api.jobs.deps(job.id),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('__deps_timeout__')), DEPS_LOAD_TIMEOUT_MS)
      }),
    ])
    if (disposed || my !== depsSeq) return
    const ids = normalizeIds((d?.upstream || []).map((u) => Number(u?.id)))
    upstreamIds.value = ids
    depsBaseline.value = [...ids]
    depsState.value = 'loaded'
    // 读取重试成功后，之前“依赖未读取/未保存”的跳过提示不再需要；若仍有依赖 PUT 错误则保留
    if (saveNotice.value.startsWith('任务主体已保存，但上游依赖') && !depsSaveErr.value) saveNotice.value = ''
    depsErr.value = ''
  } catch (e) {
    if (disposed || my !== depsSeq) return
    const m = errMsg(e)
    if (m === '__deps_timeout__') {
      depsErr.value = `上游依赖读取超时（${Math.round(DEPS_LOAD_TIMEOUT_MS / 1000)} 秒），请重试；读取成功前不会改动依赖。`
    } else if (m.includes('404') || m.includes('未实现')) {
      depsErr.value = '依赖接口未就绪（后端可能还没实现）；读取成功前不能编辑依赖，本次保存也不会覆盖现有依赖。'
    } else {
      depsErr.value = `上游依赖读取失败：${m}`
    }
    depsState.value = 'error'
    depsBaseline.value = null
    // 关键：失败时保留 upstreamIds 原值，不改 depsBaseline，也不把 [] 当成用户想清空
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function retryLoadDeps() {
  if (busy.value || loading.value || depsState.value === 'loading') return
  void loadDeps()
}

/**
 * 仅重试保存上游依赖（不重存任务主体）。
 * 只有依赖读取成功（loaded）且任务已有 id 时可用；成功后才推进 depsBaseline，失败则保持 dirty + 持久错误。
 */
async function retrySaveDeps() {
  if (busy.value || loading.value || depsState.value !== 'loaded') return
  const id = effectiveJobId.value
  if (id == null) {
    void save(false)
    return
  }
  if (depsBaseline.value !== null && sameIdSet(upstreamIds.value, depsBaseline.value) && !depsSaveErr.value) return
  const my = ++depsSeq
  const target = normalizeIds(upstreamIds.value)
  depsSaving.value = true
  depsSaveErr.value = ''
  let depsSavedOk = false
  try {
    await api.jobs.saveDeps(id, target)
    if (disposed || my !== depsSeq) return
    depsBaseline.value = [...target]
    depsSaveErr.value = ''
    if (depsState.value === 'loaded' && sameIdSet(upstreamIds.value, target)) {
      // 当前依赖与本次保存一致 → dirty 清除；若用户在保存期间又改了依赖（正常情况下被锁定），则仍保持 dirty
      saveNotice.value = ''
    }
    toast('上游依赖已保存', 'success')
    depsSavedOk = true
  } catch (e) {
    if (disposed || my !== depsSeq) return
    const m = errMsg(e)
    depsSaveErr.value = `上游依赖保存失败：${m}`
    saveNotice.value = `任务主体已保存，但上游依赖仍未保存：${m}。可点「重试保存依赖」单独重试，不需要重新保存整个任务。`
    toastError(e, '上游依赖保存失败，请重试')
  } finally {
    if (my === depsSeq) depsSaving.value = false
  }
  // 依赖单独保存成功：若主体也已无未保存内容 → 完整收尾清理草稿；否则按新依赖基线刷新草稿。
  if (depsSavedOk && !disposed) await handleDraftDepsSavedOnly()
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
  if (formLocked.value) return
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
  if (formLocked.value) return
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
  if (formLocked.value) return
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
  if (formLocked.value) return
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
  if (formLocked.value) return
  const t = draft.tables.find((x) => x.source_schema === p.schema && x.source_table === p.name)
  if (t) void removeTable(t)
}

async function clearAllTables() {
  if (formLocked.value) return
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
  if (formLocked.value || t.create_table === v) return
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
    // 切到「写入已有表」：保留已填的 target_table（不静默清空）；有值就按它重新对齐字段
    if (t.target_table.trim()) void applyExisting(t)
  }
}

function setMode(t: JobTableDraft, m: 'full' | 'slice') {
  if (formLocked.value) return
  if (m === 'slice' && !isHana.value) {
    toast('按列切片仅支持 HANA 源', 'info')
    return
  }
  t.load_mode = m
}

function toggleOpen(t: JobTableDraft) {
  if (formLocked.value) return
  const k = mapKey(t)
  expanded[k] = !expanded[k]
  if (expanded[k] && !(maps[k]?.length > 0)) void loadMap(t)
}

function toggleCol(t: JobTableDraft, name: string) {
  if (formLocked.value) return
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
  if (formLocked.value) return
  if (!t.create_table) {
    void applyExisting(t)
    return
  }
  if (!mapOf(t).length) return
  t.all_columns = true
  t.columns = []
}

function noCols(t: JobTableDraft) {
  if (formLocked.value) return
  t.columns = []
  t.all_columns = false
}

function enableLink(t: JobTableDraft) {
  if (formLocked.value) return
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

/** 目标连接 / 目标库变化时，旧的“字段对齐结果”不再可信；但 target_table 与字段映射一律保留。 */
function clearExistsForExistingTables() {
  for (const t of draft.tables) {
    if (!t.create_table) delete exists[tKey(t)]
  }
}

async function onSourceChange(ev: Event) {
  const el = ev.target as HTMLSelectElement
  const next = Number(el.value) || 0
  const prev = draft.source_conn_id
  if (next === prev) return
  if (formLocked.value) {
    el.value = String(prev)
    return
  }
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
  if (formLocked.value) {
    el.value = prev
    return
  }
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

function onTargetChange(ev: Event) {
  const next = Number((ev.target as HTMLSelectElement).value) || 0
  const prev = draft.target_conn_id
  if (next === prev) return
  if (formLocked.value) {
    ;(ev.target as HTMLSelectElement).value = String(prev)
    return
  }
  const oldConn = conns.value.find((c) => c.id === prev)
  const newConn = conns.value.find((c) => c.id === next)
  draft.target_conn_id = next
  const db = draft.target_db.trim()
  if (newConn && (!db || db === (oldConn?.database || '').trim())) {
    draft.target_db = newConn.database || ''
  }
  // 只清掉旧的对齐展示；target_table 与字段映射由用户明确决定是否更改
  clearExistsForExistingTables()
}

// 目标库输入变化：旧的字段对齐结果失效，但绝不自动清空 target_table / 字段映射
watch(
  () => draft.target_db,
  () => {
    if (hydrating.value) return
    clearExistsForExistingTables()
  },
)

// ── 上游依赖 ──────────────────────────────────────────────────────────────────
function toggleUpstream(id: number, ev?: Event) {
  if (formLocked.value || depsState.value !== 'loaded') {
    // 禁用期间（读取中/失败/保存中）拒绝修改；把原生复选框状态回滚
    const el = ev?.target as HTMLInputElement | undefined
    if (el) el.checked = upstreamIds.value.includes(id)
    return
  }
  const i = upstreamIds.value.indexOf(id)
  if (i >= 0) upstreamIds.value.splice(i, 1)
  else upstreamIds.value.push(id)
  // 如果用户把依赖改回了服务端 baseline，就不再有待保存依赖：清掉过期的依赖保存错误
  if (depsBaseline.value !== null && sameIdSet(upstreamIds.value, depsBaseline.value)) {
    depsSaveErr.value = ''
    if (saveNotice.value.startsWith('任务主体已保存，但上游依赖')) saveNotice.value = ''
  }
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

/** 收起顶部提示条：deps 卡片的持久错误/重试入口不受影响。 */
function dismissBanner() {
  saveErr.value = ''
  runErr.value = ''
  saveNotice.value = ''
  staleSaveNotice.value = ''
  showIssues.value = false
}

/**
 * 保存（P1-03 / P1-04）。
 * 顺序：校验 → 冻结提交 payload / 提交快照 → 锁表单 → 保存主体 → 按需保存依赖 → 按需试跑 →
 *      分项更新 baseline（主体 = 提交时快照；依赖 = 本次提交的依赖快照）→ 分项反馈 → 全成功才跳转。
 */
async function save(andRun = false): Promise<void> {
  if (busy.value || loading.value || previewBusy.value || ddlBusy.value) return
  if (!draftEditable.value) {
    toast('当前标签页为只读（此任务正在其他标签页编辑或被接管），请先接管编辑权', 'info')
    return
  }
  saveErr.value = ''
  runErr.value = ''
  saveNotice.value = ''
  staleSaveNotice.value = ''
  showIssues.value = true
  const list = validateDraft(draft)
  if (list.length) {
    await focusIssue(list[0])
    return
  }

  // 1) 冻结提交：payload 与提交快照都取此刻的草稿；响应回来后 baseline 只推进到这份快照
  const submittedDraftSnapshot = draftSnapshot(draft)
  const submittedPayload = draftToPayload(draft)
  const submittedDeps: number[] | null = depsState.value === 'loaded' ? normalizeIds(upstreamIds.value) : null
  const depsBaselineAtSubmit: number[] | null = depsBaseline.value ? [...depsBaseline.value] : null
  const depsChanged =
    submittedDeps !== null && depsBaselineAtSubmit !== null && !sameIdSet(submittedDeps, depsBaselineAtSubmit)
  const bodyId = effectiveJobId.value
  const wasCreate = bodyId == null
  /** 保存开始前的草稿作用域 key（新建 / 复制成功后需要从 new:* / copy:* 迁到 job:<id>）。 */
  const draftKeyAtSubmit = draftKeyRef.value

  saving.value = true
  let job: Job
  let depsSaveOk = true
  let depsSkipped = false
  let runOk = true
  try {
    // 2) 任务主体
    try {
      job = bodyId == null ? await api.jobs.create(submittedPayload) : await api.jobs.update(bodyId, submittedPayload)
    } catch (e) {
      saveErr.value = errMsg(e)
      toastError(e, '保存失败，请检查填写内容')
      await nextTick()
      errBanner.value?.focus()
      // 保存失败：保留输入；把本地草稿标记为 save-failed（仍以原服务端版本为基线）。
      await markDraftSaveFailed()
      return
    }
    savedJobId.value = job.id
    // 保存成功后，服务端基线版本推进为本次返回的 Job（部分成功时草稿要基于新版本继续）。
    draftBaseVersion.value = serverConfigVersion(job)
    draftBaseCreatedAt.value = job.created_at || null
    // 3) 主体 baseline 只推进到本次实际提交的 draft 快照（不是当前 snapshot）
    bodyBaseline.value = submittedDraftSnapshot

    // 4) 上游依赖：仅「读取成功 + 相对 deps baseline 确有变更」才 PUT；
    //    读取失败 / 超时 / 仍在读 → 绝不拿 [] 覆盖，跳过依赖 PUT 并保留可见错误 + 重试入口
    if (submittedDeps === null) {
      depsSkipped = true
      if (depsState.value === 'error') {
        saveNotice.value =
          '任务主体已保存，但上游依赖读取失败，本次没有改动依赖关系。请先在「上游依赖」里点「重试读取依赖」，读取成功后再确认依赖。'
      } else {
        saveNotice.value = '任务主体已保存，但上游依赖仍在读取中，本次没有改动依赖关系；读取完成后可再保存依赖。'
      }
    } else if (depsChanged) {
      depsSaving.value = true
      try {
        await api.jobs.saveDeps(job.id, submittedDeps)
        depsBaseline.value = [...submittedDeps]
        depsSaveErr.value = ''
        if (saveNotice.value.startsWith('任务主体已保存，但上游依赖')) saveNotice.value = ''
      } catch (e) {
        depsSaveOk = false
        const m = errMsg(e)
        depsSaveErr.value = `上游依赖保存失败：${m}`
        saveNotice.value = `任务主体已保存，但上游依赖尚未保存：${m}。可点「重试保存依赖」单独重试，不需要重新保存整个任务。`
      } finally {
        depsSaving.value = false
      }
    } else {
      // 读取成功且依赖未变：不调用依赖 PUT
      depsSaveErr.value = ''
    }

    // 5) 保存并试跑：只有主体保存成功后才启动运行；run 失败绝不重新 POST/PUT 任务主体
    if (andRun) {
      running.value = true
      try {
        const r = await api.jobs.run(job.id)
        toast(r.group ? '已按顺序开始运行整组子任务' : `任务「${job.name}」已开始运行`, 'success')
      } catch (e) {
        runOk = false
        const m = errMsg(e)
        runErr.value = `任务已保存，但启动运行失败：${m}`
        toastError(e, `任务已保存，但启动运行失败：${m}`)
      } finally {
        running.value = false
      }
    }

    // 6) 分项反馈（主体 / 依赖 / 运行 不互相误报）
    if (!andRun) {
      if (depsSkipped) {
        toast(
          wasCreate ? `任务「${job.name}」已创建，请留意上游依赖状态` : `任务主体「${job.name}」已保存，请留意上游依赖状态`,
          'info',
        )
      } else if (depsSaveOk) {
        toast(wasCreate ? `任务「${job.name}」已创建` : `任务「${job.name}」已保存`, 'success')
      }
    }

    // 8) 兜底竞态：baseline 只推进到提交快照；若保存期间仍有新修改（例如未来解除锁定策略），
    //    当前内容仍保持 dirty，不自动跳转/关弹框，也不把它误标成已保存。
    const bodyDirtyAfter = draftSnapshot(draft) !== bodyBaseline.value
    const depsDirtyAfter =
      depsState.value === 'loaded' && depsBaseline.value !== null && !sameIdSet(upstreamIds.value, depsBaseline.value)
    const stillDirty = bodyDirtyAfter || depsDirtyAfter
    if (stillDirty && runOk && depsSaveOk && !depsSkipped) {
      staleSaveNotice.value = '保存期间检测到新的修改（未包含在本次提交中），当前内容仍是未保存状态，请确认后再次保存。'
    }

    // 9) 草稿收尾（P0）：完整成功 → 清理；主体成功 + 依赖失败 / 仍有未保存内容 → 只保留未保存部分并推进基线。
    await handleDraftBodySaved({
      job,
      previousKey: draftKeyAtSubmit,
      depsOk: depsSaveOk,
      depsSkipped,
      bodyDirtyAfter,
      depsDirtyAfter,
      runFailed: !runOk,
    })

    const ok = runOk && depsSaveOk && !depsSkipped && !stillDirty
    const meta: JobSavedMeta = { ok, bodySaved: true, depsSaveOk, depsSkipped, runOk }
    // 7) 分项结果交给外壳：整页成功才跳转；弹框仅全部成功才自动关闭；部分成功留在原地展示错误/重试
    emit('saved', job, meta)

    if (props.mode === 'page') {
      if (ok) {
        const target = andRun ? '/runs' : '/jobs'
        // 一次性放行本次程序化跳转（目标路径 + 2s 过期；被守卫消费一次即清）
        armOneShotLeave(target)
        try {
          await router.push(target)
        } finally {
          // 路由若被别的守卫拦下 / 失败，不留下放行信号（下一次离开仍要确认）
          if (leaveAllowance && leaveAllowance.path === target) clearOneShotLeave()
        }
      } else {
        await nextTick()
        errBanner.value?.focus()
      }
    }
  } finally {
    saving.value = false
  }
}

// ── 统一离开保护 policy（路由守卫 / 关闭按钮 / 弹框 Esc·遮罩 / beforeunload 共用） ──
function armOneShotLeave(targetPath: string) {
  if (leaveAllowTimer) clearTimeout(leaveAllowTimer)
  leaveAllowance = { path: targetPath, at: Date.now() }
  leaveAllowTimer = setTimeout(() => {
    leaveAllowance = null
    leaveAllowTimer = null
  }, 2000)
}

function clearOneShotLeave() {
  if (leaveAllowTimer) {
    clearTimeout(leaveAllowTimer)
    leaveAllowTimer = null
  }
  leaveAllowance = null
}

function consumeLeaveAllowance(targetPath?: string): boolean {
  if (!leaveAllowance) return false
  if (Date.now() - leaveAllowance.at > 2000) {
    clearOneShotLeave()
    return false
  }
  // 目标路径不同（例如用户已改点其他导航）不算本次放行
  if (targetPath && leaveAllowance.path && targetPath !== leaveAllowance.path) return false
  clearOneShotLeave()
  return true
}

/** dirty 文案：区分「只有依赖未保存」「主体 + 依赖」「只有主体」。 */
function describeDirty(): { message: string; detail: string } {
  const taskName = draft.name.trim() || props.job?.name || '未命名任务'
  if (depsDirty.value && !bodyDirty.value) {
    return {
      message: '上游依赖的修改还没保存，离开后这次改动会丢失。',
      detail: `任务「${taskName}」· 上游依赖未保存`,
    }
  }
  if (depsDirty.value && bodyDirty.value) {
    return {
      message: '表单和上游依赖都有还没保存的修改，离开后会丢失。',
      detail: `任务「${taskName}」· 任务主体与上游依赖未保存`,
    }
  }
  return {
    message: '表单里有还没保存的修改，离开后会丢失。',
    detail: `任务「${taskName}」· 已修改，未保存`,
  }
}

let leavePromptOpen = false

/**
 * 统一的 dirty / confirm policy。返回 true = 可以离开 / 关闭；false = 用户取消或当前不允许离开。
 * 由 JobDesigner 的路由守卫（onBeforeRouteLeave / onBeforeRouteUpdate）、JobForm.requestClose、
 * JobDialog（Esc / 遮罩 / 关闭按钮）与 JobForm.requestClose 共用；JobDialog 模式也走这里。
 */
async function confirmLeave(targetPath?: string): Promise<boolean> {
  // 一次性放行（保存成功后的程序化跳转 / 用户刚确认放弃后的返回）：优先消费，之后立即恢复保护
  if (consumeLeaveAllowance(targetPath)) return true
  if (busy.value) {
    toast('正在保存，请稍候再离开', 'info')
    return false
  }
  // DRAFT-02：显式关闭 / 取消 / 路由离开前立即 flush 最后一次输入（等待事务 complete，不用等防抖）。
  await flushDraftNow()
  if (!isDirty.value) return true
  if (leavePromptOpen) return false
  leavePromptOpen = true
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  try {
    const info = describeDirty()
    const ok = await confirmDialog({
      title: '放弃未保存的修改？',
      message: info.message,
      detail: info.detail,
      confirmText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    })
    if (!ok) {
      // 取消离开：URL / 表单 / 已选对象 / 依赖状态 / 滚动位置都不动；把焦点还给触发前元素（不滚动）
      await nextTick()
      if (prevFocus && document.contains(prevFocus)) {
        try {
          prevFocus.focus({ preventScroll: true })
        } catch {
          /* ignore */
        }
      }
      return false
    }
    // 用户明确确认「放弃修改」= 明确放弃草稿：清理当前作用域的本地草稿并暂停自动保存（离开途中不再写回）。
    await discardDraftForLeave()
    return true
  } finally {
    leavePromptOpen = false
  }
}

async function requestClose() {
  if (busy.value) {
    toast('正在保存，请稍候再离开', 'info')
    return
  }
  await flushDraftNow()
  const ok = await confirmLeave()
  if (!ok) return
  if (props.mode === 'page') {
    // 走整页外壳的 backToList → router.push('/jobs')；给紧接着的这次路由跳转放行一次
    armOneShotLeave('/jobs')
    emit('close')
  } else {
    emit('close')
  }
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

// ── DRAFT-01：接管 / 刷新服务端版本 / 诊断 ────────────────────────────────────
/** 记录本次「接管前发现服务端更新并已刷新」的版本，避免旧草稿基线导致重复刷新死循环。 */
let takeoverRefreshedVersion = ''

/** 重新 GET 服务端 Job（如有 id）并重建表单与基线；不改变跨标签页写入权状态。 */
async function refreshFromServer(): Promise<boolean> {
  if (loading.value || busy.value) return false
  const id = effectiveJobId.value
  if (id != null) {
    try {
      const latest = await api.jobs.get(id)
      if (disposed) return false
      serverJob.value = latest
    } catch (e) {
      toastError(e, '刷新服务端版本失败')
      return false
    }
  }
  await init()
  return !disposed
}

/** 点击「刷新服务端版本」：重新拉取 Job / 依赖并更新基线；不写旧草稿、不静默覆盖服务器。 */
async function onDraftRefreshServer(): Promise<void> {
  if (loading.value || busy.value) return
  if (draftLockState.value === 'held' && isDirty.value) {
    const ok = await confirmDialog({
      title: '用服务端版本覆盖当前修改？',
      message: '刷新会重新拉取服务端任务与依赖并替换当前表单；当前未保存的修改不会写入本机草稿或服务器。',
      confirmText: '刷新服务端版本',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
  }
  takeoverRefreshedVersion = ''
  const ok = await refreshFromServer()
  if (ok && !disposed) {
    await resumeDraftAfterRefresh()
    toast('已刷新服务端版本', 'success')
  }
}

/** 点击「接管编辑」：先按用户意图（active other 时确认），再重新 GET 服务端 Job 比较基线；服务端更新则先刷新，不取得写入权。 */
async function onDraftTakeover(): Promise<void> {
  if (loading.value || busy.value) return
  const st = draftLockState.value
  if (st !== 'blocked' && st !== 'takeover') return
  const activeOther = st === 'blocked' && draftLockReason.value !== 'storage-unavailable'
  if (activeOther) {
    const ok = await confirmDialog({
      title: '接管其他标签页的编辑？',
      message: '另一个标签页仍在编辑此任务。接管后对方将失去写入权并转为只读；本页在接管前会重新检查服务端版本。',
      confirmText: '继续接管',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
  }
  const id = effectiveJobId.value
  if (id != null) {
    let latest: Job
    try {
      latest = await api.jobs.get(id)
    } catch (e) {
      toastError(e, '无法检查服务端版本，暂不能接管')
      return
    }
    if (disposed) return
    const latestVersion = serverConfigVersion(latest)
    const localBase = draftBaseVersion.value
    const storedBase = await getStoredDraftBaseVersion()
    if (disposed) return
    const localMismatch = localBase !== '' && localBase !== latestVersion
    const storedMismatch =
      storedBase !== null && storedBase !== '' && storedBase !== latestVersion && takeoverRefreshedVersion !== latestVersion
    if (localMismatch || storedMismatch) {
      // 冲突处理：先刷新到最新服务端版本并更新基线；本次不取得写入权、不写草稿、不写服务器。
      takeoverRefreshedVersion = latestVersion
      serverJob.value = latest
      await init()
      if (disposed) return
      await resumeDraftAfterRefresh()
      toast('检测到服务端任务已更新：已先刷新到最新服务端版本，未接管；请确认最新内容后再次点击「接管编辑」', 'info')
      return
    }
    serverJob.value = latest
  }
  const res = await takeoverDraftOwnership({ force: activeOther })
  if (disposed) return
  if (!res.ok) {
    if (res.reason === 'stale-refresh-required') toast('请先刷新服务端版本', 'info')
    return
  }
  takeoverRefreshedVersion = ''
  // 接管成功后重新读取本机草稿（如有）：与当前服务端基线一致的草稿可恢复，旧基线草稿进入冲突提示。
  await checkDraftAfterLoad()
  if (!disposed && isDirty.value && draftState.value === 'none') {
    // 没有可恢复草稿、但本页仍有未保存编辑（例如原持有者重新接管）：按已对齐的 revision 立即持久化。
    await flushDraftNow()
  }
  toast('已接管编辑权', 'success')
}

async function onDraftCloseEditor(): Promise<void> {
  await requestClose()
}

// 诊断对象：仅暴露随机 tabId / 状态 / 计数，不含草稿正文或凭证；卸载时移除。
type DraftDiagWindow = Window & { __D2X_DRAFT_DIAG__?: { snapshot: () => Record<string, unknown> } }
function installDraftDiagnostics(): void {
  try {
    ;(window as DraftDiagWindow).__D2X_DRAFT_DIAG__ = {
      snapshot: () => ({
        ...draftLockDiagnostics(),
        dirty: isDirty.value,
        persisted: draftPersisted.value,
      }),
    }
  } catch {
    /* ignore */
  }
}
function removeDraftDiagnostics(): void {
  try {
    const w = window as DraftDiagWindow
    if (w.__D2X_DRAFT_DIAG__) delete w.__D2X_DRAFT_DIAG__
  } catch {
    /* ignore */
  }
}

// ── 生命周期 / 离开提醒 ───────────────────────────────────────────────────────
function onBeforeUnload(e: BeforeUnloadEvent) {
  // 浏览器刷新 / 关闭：SPA 路由守卫覆盖不到，页面与弹窗两种模式都靠它；一次性放行信号只在导航瞬间存在。
  // 条件 = 确实有未保存内容（主体或依赖 dirty）或关键保存请求进行中（saving / running / depsSaving），且没有一次性放行。
  // 注意：这里绝不写草稿（beforeunload 里异步 IndexedDB 不保证完成）；草稿由编辑期间的防抖自动保存负责。
  if (shouldGuardBeforeUnload({ dirty: isDirty.value, busy: busy.value, hasLeaveAllowance: !!leaveAllowance })) {
    e.preventDefault()
    e.returnValue = ''
  }
}

/** DRAFT-02：页面进入后台（隐藏）时立即 flush 最后一次输入；不依赖 beforeunload 写草稿。 */
function onVisibilityChange(): void {
  try {
    if (document.visibilityState === 'hidden') void flushDraftNow()
  } catch {
    /* ignore */
  }
}

/** DRAFT-02：pagehide 时 best-effort flush（不保证浏览器一定等待异步事务；beforeunload 仍保护）。 */
function onPageHide(): void {
  void flushDraftNow()
}

/** DRAFT-02：字段失焦（focusout 冒泡）立即 flush，不等 300ms 防抖。 */
function onDraftFocusOut(): void {
  void flushDraftNow()
}

watch(
  () => props.job,
  (j) => {
    if (props.mode === 'dialog') {
      // 弹框里 job 变化通常意味着重新打开，由 v-if 重建；这里兜底重新初始化
      if (j && !loading.value) {
        serverJob.value = null
        void init()
      }
    }
  },
)

// P0：编辑中持续写本地草稿（防抖 300ms；blur / 关闭 / hidden / pagehide 等关键边界立即 flush）。
watch(
  () => [
    draftSnapshot(draft),
    JSON.stringify(normalizeIds(upstreamIds.value)),
    depsState.value,
    isDirty.value,
    bodyDirty.value,
    depsDirty.value,
    loading.value,
    hydrating.value,
    loadErr.value,
  ],
  () => {
    onDraftFormChanged()
  },
)

onMounted(() => {
  window.addEventListener('beforeunload', onBeforeUnload)
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', onPageHide)
  installDraftDiagnostics()
  void (async () => {
    await startDraftOwnership()
    if (!disposed) await init()
  })()
})

onBeforeUnmount(() => {
  // 卸载前 best-effort flush（已排队的写入会继续完成；先 flush 再交给 cleanup 等待写入后释放锁）。
  if (!busy.value && !loading.value) void flushDraftNow()
  disposed = true
  schemasSeq++
  depsSeq++
  clearOneShotLeave()
  window.removeEventListener('beforeunload', onBeforeUnload)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pagehide', onPageHide)
  removeDraftDiagnostics()
  cleanupDraftRecovery()
})

defineExpose({
  save,
  openPreview,
  openDdl,
  requestClose,
  confirmLeave,
  snapshot,
  saving,
  running,
  busy,
  formLocked,
  draftEditable,
  lockState: draftLockState,
  persistState: draftPersistState,
  loading,
  liveIssue,
  isDirty,
  bodyDirty,
  depsDirty,
  depsState,
})
</script>


<template>
  <div
    class="jf"
    :class="`jf--${props.mode}`"
    data-job-form
    :data-mode="props.mode"
    :data-dirty="isDirty ? '1' : '0'"
    :data-body-dirty="bodyDirty ? '1' : '0'"
    :data-deps-dirty="depsDirty ? '1' : '0'"
    :data-deps-state="depsState"
    :data-form-locked="formLocked ? '1' : '0'"
    :data-saving="saving ? '1' : '0'"
    :data-running="running ? '1' : '0'"
    :data-deps-saving="depsSaving ? '1' : '0'"
    :data-job-id="effectiveJobId ?? ''"
    :data-draft-state="draftState"
    :data-draft-key="draftKeyRef"
    :data-draft-version="draftServerVersion"
    :data-draft-schema-version="JOB_DRAFT_SCHEMA_VERSION"
    :data-draft-persisted="draftPersisted ? '1' : '0'"
    :data-draft-saved-at="draftSavedAt ?? ''"
    :data-draft-save-state="draftSaveState ?? ''"
    :data-draft-persist-state="draftPersistState"
    :data-draft-revision="draftRevision"
    :data-draft-lock-state="draftLockState"
    :data-draft-lock-mode="draftLockMode"
    :data-draft-lock-reason="draftLockReason"
    :data-draft-tab-id="draftTabId"
    @focusout="onDraftFocusOut"
  >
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
        <span v-if="isDirty" class="tag jf-dirty" data-dirty-tag>有未保存修改</span>
        <span v-if="saving" class="tag" data-saving-tag>保存中…</span>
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
        <button type="button" class="btn btn-sm btn-ghost" @click="requestClose">返回</button>
      </div>
    </div>

    <template v-else>
      <!-- DRAFT-02：明确的草稿持久化状态（事务 complete 前绝不显示“已保存到本机”） -->
      <div
        class="jf-persist"
        :class="`jf-persist--${draftPersistState}`"
        role="status"
        aria-live="polite"
        data-draft-persist-status
        :data-draft-persist-state="draftPersistState"
      >
        <span class="jf-persist-dot" aria-hidden="true" />
        <span class="jf-persist-text">{{ persistText }}</span>
        <span class="jf-persist-note">仅保存在本机浏览器，不含凭证；刷新或关闭页面前仍会保护未保存修改</span>
      </div>

      <!-- P0 本地草稿：可恢复提示 / 冲突处理 / 恢复结果 / IndexedDB 非阻断告警（两入口共用） -->
      <JobDraftBanner
        :state="draftState"
        :saved-at="draftSavedAt"
        :save-state="draftSaveState"
        :warning="draftWarning"
        :warning-dismissed="draftWarningDismissed"
        :details="draftDetails"
        :lock-state="draftLockState"
        :lock-reason="draftLockReason"
        :lock-mode="draftLockMode"
        :web-locks-supported="draftLockState === 'uncoordinated' ? false : undefined"
        :persist-state="draftPersistState"
        @restore="restoreDraft"
        @discard="discardDraft"
        @load-server="loadServerVersion"
        @dismiss-warning="dismissDraftWarning"
        @dismiss="dismissRestoredDraft"
        @takeover="onDraftTakeover"
        @refresh-server="onDraftRefreshServer"
        @close-editor="onDraftCloseEditor"
      />

      <!-- 错误 / 校验汇总：始终放在表单顶部，保存失败后聚焦 -->
      <div
        v-if="bannerVisible"
        ref="errBanner"
        class="jf-banner"
        :class="saveErr || runErr ? 'err' : 'warn'"
        role="alert"
        tabindex="-1"
        data-form-banner
      >
        <AppIcon :name="saveErr || runErr ? 'warning' : 'info'" :size="17" />
        <div class="jf-banner-body">
          <strong v-if="saveErr">保存没有成功</strong>
          <strong v-else-if="runErr">启动运行失败（任务主体已保存）</strong>
          <strong v-else-if="saveNotice">任务主体已保存，依赖尚未完成</strong>
          <strong v-else-if="staleSaveNotice">保存期间检测到新的修改（未保存）</strong>
          <strong v-else>还有 {{ liveIssues.length }} 项没填完 / 需要修正</strong>
          <p v-if="saveErr" class="jf-banner-msg">{{ saveErr }}</p>
          <p v-if="runErr" class="jf-banner-msg" data-run-error>{{ runErr }}</p>
          <p v-if="saveNotice" class="jf-banner-msg" data-save-notice>{{ saveNotice }}</p>
          <p v-if="staleSaveNotice" class="jf-banner-msg" data-residual-notice>{{ staleSaveNotice }}</p>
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
                  :disabled="formLocked"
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
                  :disabled="formLocked"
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
                  :disabled="formLocked || !draft.source_conn_id || schemasLoading || (!schemas.length && !schemasError)"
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
                  <button type="button" class="jf-linkbtn" :disabled="formLocked" @click="loadSchemas">重试</button>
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
                  :disabled="formLocked"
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
                  :disabled="formLocked"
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
              :disabled="loading || formLocked"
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
                <button type="button" class="btn btn-sm btn-ghost jf-remove-txt" :disabled="formLocked" @click="clearAllTables">清空已选</button>
              </div>
              <ul class="jf-chips" aria-label="已选源表">
                <li v-for="(t, i) in draft.tables" :key="tKey(t)" class="jf-chip" :class="{ main: i === 0 }">
                  <span class="jf-chip-role">{{ i === 0 ? '主表' : `子表 ${i + 1}` }}</span>
                  <span class="jf-chip-name mono">{{ t.source_schema }}.{{ t.source_table }}</span>
                  <button type="button" class="jf-chip-x" :aria-label="`移除 ${t.source_table}`" :title="`移除 ${t.source_table}`" :disabled="formLocked" @click="removeTable(t)">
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
              :target-conn-id="draft.target_conn_id"
              :target-conn-name="targetConn?.name || ''"
              :target-db="draft.target_db.trim()"
              :row-count="rowCountOf(t)"
              :open-cols="!!expanded[mapKey(t)]"
              :link-targets="linkTargetsFor(i)"
              :locked="formLocked"
              @remove="removeTable(t)"
              @set-create="(v: boolean) => setCreate(t, v)"
              @apply-existing="applyExisting(t)"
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
                :disabled="formLocked"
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
                :disabled="formLocked"
              />
              <span class="jf-hint"><b class="jf-hint-strong">{{ cronSummary }}</b> · {{ cronHint }}</span>
            </label>
            <label class="jf-check jf-gap">
              <input v-model="draft.enabled" type="checkbox" :disabled="formLocked" />
              <span>
                <b>启用调度</b>
                <span class="jf-hint-inline">启用后按 cron 自动运行；关闭则只能手动运行 / 被变更队列触发</span>
              </span>
            </label>
          </section>

          <!-- 上游依赖（显式状态机 idle|loading|loaded|error；读取成功前禁止编辑；错误持久可见 + 独立重试） -->
          <section class="card jf-card" :data-deps-state="depsState">
            <div class="card-head jf-cardhead">
              <div>
                <div class="card-title">上游依赖 <span v-if="depsState === 'loaded' && upstreamIds.length" class="jf-count">{{ upstreamIds.length }}</span></div>
                <div class="card-sub">上游全部成功后才触发本任务；不选 = 无上游，按自己的调度跑</div>
              </div>
            </div>
            <div v-if="depsState === 'error'" class="jf-deps-err" role="alert" tabindex="-1" data-deps-error>
              <AppIcon name="warning" :size="14" />
              <div class="jf-deps-err-body">
                <span>{{ depsErr }}</span>
                <span class="jf-deps-err-hint">读取成功后才能编辑上游依赖；本次保存不会覆盖现有依赖。</span>
              </div>
              <button type="button" class="btn btn-sm" :disabled="formLocked || depsLoading" data-deps-action="retry-load" @click="retryLoadDeps">
                重试读取依赖
              </button>
            </div>
            <div v-if="depsSaveErr" class="jf-deps-err" role="alert" tabindex="-1" data-deps-save-error>
              <AppIcon name="warning" :size="14" />
              <div class="jf-deps-err-body">
                <span>{{ depsSaveErr }}</span>
                <span class="jf-deps-err-hint">任务主体已保存，依赖仍未保存；重试只提交依赖，不会重存任务。</span>
              </div>
            </div>
            <div v-if="allJobsErr" class="jf-deps-err"><AppIcon name="warning" :size="14" /><span>{{ allJobsErr }}</span></div>
            <div v-if="depsLoading" class="jf-hint" role="status">正在读取已有依赖…（读取成功后才能编辑）</div>
            <div v-else-if="!jobOptions.length" class="jf-hint">{{ allJobs.length ? '没有其他可选任务（已排除自身）' : '还没有其他任务可选' }}</div>
            <div v-else class="jf-deps" :class="{ 'jf-deps--locked': depsState !== 'loaded' || formLocked }">
              <label
                v-for="o in jobOptions"
                :key="o.id"
                class="jf-dep"
                :class="{ on: depsState === 'loaded' && upstreamIds.includes(o.id), off: depsState !== 'loaded' || formLocked }"
              >
                <input
                  type="checkbox"
                  :checked="depsState === 'loaded' && upstreamIds.includes(o.id)"
                  :disabled="formLocked || depsState !== 'loaded'"
                  :data-upstream-id="o.id"
                  @change="toggleUpstream(o.id, $event)"
                />
                <span class="jf-dep-name">{{ o.name }} <span class="jf-dep-id">#{{ o.id }}</span></span>
                <span class="pill" :class="o.enabled ? 'ok' : 'idle'"><span class="dot" />{{ o.enabled ? '启用' : '停用' }}</span>
              </label>
            </div>
            <div v-if="depsState === 'loaded' && depsDirty && effectiveJobId != null" class="jf-deps-actions">
              <button type="button" class="btn btn-sm" :disabled="formLocked" data-deps-action="retry-save" @click="retrySaveDeps">
                {{ depsSaving ? '依赖保存中…' : depsSaveErr ? '重试保存依赖' : '仅保存依赖' }}
              </button>
              <span class="jf-hint">只提交上游依赖，不会重存任务主体。</span>
            </div>
            <p class="jf-hint jf-gap">依赖在任务保存后单独写入；写入失败不会回滚任务本身，会保留错误与重试入口。</p>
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
              <input v-model="draft.truncate_before" type="checkbox" :disabled="formLocked" />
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
                  :disabled="formLocked"
                />
                <span class="jf-hint">同一任务内并发写入表的数量（{{ PARALLELISM_MIN }}–{{ PARALLELISM_MAX }}）</span>
              </label>
              <label class="jf-f">
                <span class="jf-l">推送策略</span>
                <select v-model="draft.notify" class="select" :disabled="formLocked">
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
                  :disabled="formLocked"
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
                  :disabled="formLocked"
                />
                <span class="jf-hint">连续失败达到这个次数才推送，默认 3</span>
              </label>
            </div>
            <label class="jf-check jf-gap">
              <input v-model="draft.verify_rows" type="checkbox" :disabled="formLocked" />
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
          <button type="button" class="btn btn-ghost" :disabled="busy || previewBusy || ddlBusy" @click="requestClose">取消</button>
          <button type="button" class="btn" :disabled="busy || !draftEditable || ddlBusy || !draft.tables.length || previewBusy" @click="openPreview">
            {{ previewBusy ? '生成中…' : '预览配置' }}
          </button>
          <button type="button" class="btn" :disabled="busy || !draftEditable || previewBusy || !draft.tables.length || ddlBusy" @click="openDdl">
            {{ ddlBusy ? '生成中…' : '生成建表语句' }}
          </button>
          <button type="button" class="btn" :disabled="busy || !draftEditable || previewBusy || ddlBusy" data-action="save" @click="save(false)">
            {{ saving ? '保存中…' : editing ? '保存修改' : '创建任务' }}
          </button>
          <button type="button" class="btn btn-primary" :disabled="busy || !draftEditable || previewBusy || ddlBusy" data-action="save-run" @click="save(true)">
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
  flex-wrap: wrap;
  padding: 8px 9px;
  border-radius: 9px;
  background: rgba(184, 117, 0, 0.08);
  color: var(--warn-ink);
  font-size: var(--fs-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.jf-deps-err:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.jf-deps-err-body {
  flex: 1 1 160px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.jf-deps-err-hint {
  color: var(--ink-2);
}
.jf-deps-err .btn {
  flex: 0 0 auto;
  margin-left: auto;
}
.jf-deps-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 8px;
}
.jf-deps--locked .jf-dep,
.jf-dep.off {
  cursor: not-allowed;
  opacity: 0.66;
}
.jf-deps--locked .jf-dep:hover,
.jf-dep.off:hover {
  background: transparent;
}
.jf-dep input[type='checkbox']:disabled {
  cursor: not-allowed;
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
.jf-persist {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  padding: 7px 12px;
  border-radius: var(--r-md);
  border: 1px solid rgba(15, 157, 104, 0.2);
  background: linear-gradient(180deg, #f8fdfb, #f1fbf6);
  color: var(--ink-2);
  font-size: var(--fs-xs);
  line-height: 1.5;
}
.jf-persist-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--ok-ink);
  flex: 0 0 auto;
}
.jf-persist-text {
  font-weight: 620;
  color: var(--ink);
}
.jf-persist-note {
  color: var(--muted);
  overflow-wrap: anywhere;
}
.jf-persist--dirty {
  border-color: rgba(184, 117, 0, 0.24);
  background: linear-gradient(180deg, #fffdf7, #fff8ea);
}
.jf-persist--dirty .jf-persist-dot,
.jf-persist--saving-local .jf-persist-dot,
.jf-persist--storage-error .jf-persist-dot {
  background: var(--warn-ink);
}
.jf-persist--saving-local {
  border-color: rgba(36, 88, 230, 0.22);
  background: linear-gradient(180deg, #f7faff, #eef4ff);
}
.jf-persist--saving-local .jf-persist-dot {
  background: var(--accent);
}
.jf-persist--storage-error {
  border-color: rgba(208, 59, 87, 0.28);
  background: linear-gradient(180deg, #fff8f9, #fff0f3);
}
@media (prefers-contrast: more) {
  .jf-persist {
    border-color: var(--ink);
    background: var(--surface);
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
