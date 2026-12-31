<script setup lang="ts">
/**
 * 同步任务核心表单（P2-01 单一事实来源）。
 *
 * 两个入口共用这一份：
 *   - JobDialog.vue    → 弹框外壳（JobsModal + 本组件 mode="dialog"，底部操作条在 JobDialog）；
 *   - JobDesigner.vue  → 整页外壳（/jobs/new 与 /jobs/:id，mode="page"，自带底部操作条 + 路由离开守卫）。
 *
 * 职责分工（JOBFORM-01 拆分后）：
 *   - useJobDependencies：连接/任务清单/Schema/字段映射/行数/上游依赖状态机与重试；
 *   - useJobValidation：validateDraft 派生、错误显示与聚焦；
 *   - useJobSave：保存顺序、提交快照/baseline、部分成功、防重复提交；
 *   - useJobLeaveGuard：dirty/busy 判断、一次性 leave allowance、beforeunload、确认离开；
 *   - useJobFormDraft：只包装既有 useJobDraftRecovery + DRAFT-01 接管/刷新/诊断接线（草稿规则不变）；
 *   - useJobPreview：预览配置 / 建表语句的只读弹层；
 *   - 本组件只保留表单结构、子组件组合、少量 UI 状态（表选择/连接切换确认等）与生命周期编排。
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
import type { DepTable, Job, TableInfo } from '../../api'
import { confirmDialog, toast } from '../../lib/feedback'
import { fmtInt } from '../../lib/format'
import { JOB_DRAFT_SCHEMA_VERSION, serverConfigVersion } from '../../lib/jobDraft'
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
  emptyDraft,
  guessLinkCol,
  jobSnapshot,
  newTableDraft,
  normalizeIds,
  sameIdSet,
  type JobDraft,
  type JobSavedMeta,
  type JobTableDraft,
} from '../../lib/jobs'
import { useJobDependencies } from './useJobDependencies'
import { useJobFormDraft } from './useJobFormDraft'
import { useJobLeaveGuard } from './useJobLeaveGuard'
import { useJobPreview } from './useJobPreview'
import { useJobSave } from './useJobSave'
import { useJobValidation } from './useJobValidation'
import { errMsg, tKey } from './jobFormUtils'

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
const draft = reactive<JobDraft>(emptyDraft())
/** 任务主体 baseline（draft 的 JSON 快照）：最近一次成功加载或成功提交的服务端主体状态。 */
const bodyBaseline = ref('')
/** 初始化回填期间，watcher 不要清空/触发额外加载。 */
const hydrating = ref(true)
let disposed = false

/** 当前载入（或刚保存返回）的服务端配置稳定哈希 —— 草稿 baseServerVersion 冲突判定用；新建 / 复制为 ''。 */
const draftBaseVersion = ref('')
const draftBaseCreatedAt = ref<string | null>(null)

const nameInput = ref<HTMLInputElement | null>(null)
const srcSel = ref<HTMLSelectElement | null>(null)
const dstSel = ref<HTMLSelectElement | null>(null)
const targetDbInput = ref<HTMLInputElement | null>(null)
const tablesCard = ref<HTMLElement | null>(null)
const errBanner = ref<HTMLElement | null>(null)
const parallelInput = ref<HTMLInputElement | null>(null)
const slaInput = ref<HTMLInputElement | null>(null)
const alertInput = ref<HTMLInputElement | null>(null)

// ── 校验：draft → liveIssues / 错误聚焦 ────────────────────────────────────────
const validation = useJobValidation({
  draft,
  focus: {
    name: nameInput,
    sourceConn: srcSel,
    targetConn: dstSel,
    targetDb: targetDbInput,
    tables: tablesCard,
    parallelism: parallelInput,
    sla: slaInput,
    alert: alertInput,
    banner: errBanner,
  },
})
const { liveIssues, liveIssue, showIssues } = validation

// FE-18：基于校验结果派生字段级错误映射。提交失败（showIssues=true）后，
// 标红控件通过 aria-invalid / aria-describedby 关联到字段下方稳定 id 的错误文本节点。
const fieldErrors = computed<Record<string, string>>(() => {
  const out: Record<string, string> = {}
  if (!showIssues.value) return out
  for (const it of liveIssues.value) {
    if (!(it.field in out)) out[it.field] = it.message
  }
  return out
})
function fieldErrId(field: string): string {
  return `jf-err-${field.replace(/[^a-z0-9_-]/gi, '-')}`
}

// ── 依赖：连接 / 任务清单 / Schema / 字段映射 / 行数 / 上游依赖状态机 ────────────
const deps = useJobDependencies({
  draft,
  getSourceJob: () => sourceJob.value,
  getEffectiveJobId: () => effectiveJobId.value,
  getSelfJobId: () => props.job?.id ?? savedJobId.value ?? null,
  isDisposed: () => disposed,
  isFormLocked: () => formLocked.value,
  isBusy: () => busy.value,
  isLoading: () => loading.value,
  onNeedCreate: () => {
    void save(false)
  },
  onDepsSavedOnly: () => draftCtl.handleDraftDepsSavedOnly(),
})
const {
  conns,
  connsErr,
  allJobs,
  allJobsErr,
  sourceConns,
  targetConns,
  targetConn,
  sourceKindUpper,
  isHana,
  jobOptions,
  loadConnectionsAndJobs,
  sourceSchema,
  schemas,
  schemasLoading,
  schemasError,
  loadSchemas,
  expanded,
  exists,
  rowCounts,
  mapKey,
  rowCountOf,
  mapOf,
  mapBusyOf,
  mapErrOf,
  resetDataCaches,
  refreshDraftDerivedCaches,
  loadMap,
  applyExisting,
  ensureRowCount,
  upstreamIds,
  depsState,
  depsBaseline,
  depsErr,
  depsSaveErr,
  depsSaving,
  depsLoading,
  saveNotice,
  loadDeps,
  retryLoadDeps,
  retrySaveDeps,
  toggleUpstream,
  resetForInit,
  cancelPendingLoads,
} = deps

/** P1-02 / P1-03：主体 dirty 与依赖 dirty 分开算，任一为 true 就是有未保存修改。 */
const bodyDirty = computed(
  () => !loading.value && !loadErr.value && bodyBaseline.value !== '' && draftSnapshot(draft) !== bodyBaseline.value,
)
const depsDirty = computed(
  () => depsState.value === 'loaded' && depsBaseline.value !== null && !sameIdSet(upstreamIds.value, depsBaseline.value),
)
const isDirty = computed(() => bodyDirty.value || depsDirty.value)

const selectedKeys = computed(() => draft.tables.map((t) => `${t.source_schema}.${t.source_table}`))
const totalRows = computed(() =>
  draft.tables.reduce((sum, t) => sum + (typeof rowCountOf(t) === 'number' ? (rowCountOf(t) as number) : 0), 0),
)
const unknownRows = computed(() => draft.tables.some((t) => rowCountOf(t) == null))

// ── 草稿接线（只包装既有 useJobDraftRecovery + DRAFT-01 接管/刷新/诊断） ──────────
const draftCtl = useJobFormDraft({
  mode: () => props.mode,
  draft,
  getEffectiveJobId: () => effectiveJobId.value,
  getCopySourceId: () => props.copyFrom?.id ?? null,
  serverJob,
  draftBaseVersion,
  draftBaseCreatedAt,
  getDepsState: () => depsState.value,
  getDeps: () => upstreamIds.value,
  applyDraft: applyRestoredDraft,
  revertToServer: revertFormToServerBaseline,
  canPersist: () => !loading.value && !loadErr.value && !hydrating.value && !busy.value,
  isDirty: () => isDirty.value,
  isBodyDirty: () => bodyDirty.value,
  isDepsDirty: () => depsDirty.value,
  isBusy: () => busy.value,
  isLoading: () => loading.value,
  isDisposed: () => disposed,
  init,
  requestClose: () => requestClose(),
  watchSources: () => [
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
})
const {
  draftState,
  draftWarning,
  draftWarningDismissed,
  draftDetails,
  draftPersisted,
  draftSavedAt,
  draftSaveState,
  draftKeyRef,
  draftServerVersion,
  draftLockState,
  draftLockMode,
  draftLockReason,
  draftTabId,
  draftPersistState,
  draftRevision,
  resetDraftForLoad,
  checkDraftAfterLoad,
  restoreDraft,
  discardDraft,
  loadServerVersion,
  dismissDraftWarning,
  dismissRestoredDraft,
  flushDraftNow,
  startDraftOwnership,
  cleanupDraftRecovery,
  onDraftTakeover,
  onDraftRefreshServer,
  onDraftCloseEditor,
  installDraftDiagnostics,
  removeDraftDiagnostics,
  onVisibilityChange,
  onPageHide,
  onDraftFocusOut,
} = draftCtl

const draftEditable = computed(() => draftLockState.value === 'held')

// ── 离开保护：路由守卫（JobDesigner 调 expose.confirmLeave）/ 关闭 / beforeunload 共用 ──
const leave = useJobLeaveGuard({
  draft,
  mode: () => props.mode,
  jobName: () => props.job?.name || '',
  isBusy: () => busy.value,
  isDirty: () => isDirty.value,
  isBodyDirty: () => bodyDirty.value,
  isDepsDirty: () => depsDirty.value,
  flushDraftNow,
  discardDraftForLeave: draftCtl.discardDraftForLeave,
  onClose: () => emit('close'),
})
const { confirmLeave, requestClose, onBeforeUnload, clearOneShotLeave } = leave

// ── 保存编排 ──────────────────────────────────────────────────────────────────
const { saving, running, saveErr, runErr, staleSaveNotice, save } = useJobSave({
  mode: () => props.mode,
  draft,
  deps,
  validation,
  bodyBaseline,
  savedJobId,
  draftBaseVersion,
  draftBaseCreatedAt,
  draftKeyRef,
  effectiveJobId: () => effectiveJobId.value,
  isBusy: () => busy.value,
  isLoading: () => loading.value,
  isDraftEditable: () => draftEditable.value,
  isPreviewBusy: () => previewBusy.value,
  isDdlBusy: () => ddlBusy.value,
  markDraftSaveFailed: draftCtl.markDraftSaveFailed,
  handleDraftBodySaved: draftCtl.handleDraftBodySaved,
  armOneShotLeave: leave.armOneShotLeave,
  clearOneShotLeaveFor: leave.clearOneShotLeaveFor,
  errBanner,
  navigate: (target) => router.push(target),
  emitSaved: (job, meta) => emit('saved', job, meta),
})

/** 保存中（主体 / 依赖重试 / 试跑启动）都算 busy；也只在这段时间锁定表单。 */
const busy = computed(() => saving.value || running.value || depsSaving.value)
/** P1-04：保存期间 + 非写入实例只读，传播到所有可编辑控件 / 复合组件的锁。 */
const formLocked = computed(() => busy.value || !draftEditable.value)

// ── 预览配置 / 建表语句 ────────────────────────────────────────────────────────
const {
  previewOpen,
  previewItems,
  previewBusy,
  previewErr,
  fetchPreview,
  openPreview,
  ddlOpen,
  ddlItems,
  ddlBusy,
  ddlErr,
  fetchDdl,
  openDdl,
  copyBlock,
  copyAllDdl,
} = useJobPreview({
  draft,
  saveErr,
  isBusy: () => busy.value,
  validateForSubmit: validation.validateForSubmit,
})

const bannerVisible = computed(
  () =>
    !!saveErr.value ||
    !!runErr.value ||
    !!saveNotice.value ||
    !!staleSaveNotice.value ||
    (showIssues.value && liveIssues.value.length > 0),
)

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
/** 完整可持久化快照：任务主体 draft + 上游依赖 upstreamIds（只改依赖也会变）。 */
function snapshot(): string {
  try {
    return jobSnapshot(draft, upstreamIds.value)
  } catch {
    return ''
  }
}
function resetCaches() {
  resetDataCaches()
  showIssues.value = false
  saveErr.value = ''
  runErr.value = ''
}
function linkTargetsFor(index: number): string[] {
  return draft.tables.filter((_, j) => j !== index).map((t) => t.source_table).filter(Boolean)
}

/**
 * 把恢复的草稿写入表单。baseline（bodyBaseline / depsBaseline）保持为当前服务端状态，
 * 因此 bodyDirty / depsDirty 自然反映「恢复出来的内容相对服务端是否未保存」。
 * 返回附加提示（依赖未读取成功时不会把草稿依赖悄悄套到未知状态上）。
 */
function applyRestoredDraft(restored: JobDraft, restoredDeps: number[] | null): string {
  Object.assign(draft, restored)
  resetCaches()
  saveNotice.value = ''
  staleSaveNotice.value = ''
  depsSaveErr.value = ''
  refreshDraftDerivedCaches()
  let extra = ''
  if (restoredDeps !== null) {
    if (depsState.value === 'loaded') {
      upstreamIds.value = normalizeIds(restoredDeps)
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

// ── 初始化 / 加载 ────────────────────────────────────────────────────────────
async function init() {
  await flushDraftNow()
  hydrating.value = true
  loading.value = true
  resetDraftForLoad()
  loadErr.value = ''
  depsErr.value = ''
  depsSaveErr.value = ''
  saveNotice.value = ''
  staleSaveNotice.value = ''
  runErr.value = ''
  bodyBaseline.value = ''
  savedJobId.value = null
  clearOneShotLeave()
  resetForInit()
  resetCaches()
  try {
    await loadConnectionsAndJobs()
    if (disposed) return
    const cs = conns.value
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
    if (disposed) return
    if (!sourceSchema.value && schemas.value.length) {
      sourceSchema.value = schemas.value.includes('SAPHANADB') ? 'SAPHANADB' : schemas.value[0]
    }
    // 先把已选表的字段映射拉回来，再做已有表的字段对齐与行数
    if (draft.tables.length) {
      await Promise.all(draft.tables.map((t) => loadMap(t)))
      if (disposed) return
      if (draft.target_conn_id && draft.target_db.trim()) {
        // 仅初始化回填时按目标表对齐一次；只覆盖字段对齐结果，不改 target_table
        for (const t of draft.tables) {
          if (!t.create_table && t.target_table.trim()) await applyExisting(t)
          if (disposed) return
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
    if (!disposed) loadErr.value = errMsg(e)
  } finally {
    if (!disposed) {
      loading.value = false
      await nextTick()
      if (!disposed) hydrating.value = false
    }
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
  if (expanded[k] && !(mapOf(t).length > 0)) void loadMap(t)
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

/** 收起顶部提示条：deps 卡片的持久错误/重试入口不受影响。 */
function dismissBanner() {
  saveErr.value = ''
  runErr.value = ''
  saveNotice.value = ''
  staleSaveNotice.value = ''
  showIssues.value = false
}

// ── 生命周期 / 草稿边界 / 离开提醒 ─────────────────────────────────────────────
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
  cancelPendingLoads()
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
                  :class="{ bad: !!fieldErrors.name }"
                  :aria-invalid="fieldErrors.name ? 'true' : undefined"
                  :aria-describedby="fieldErrors.name ? fieldErrId('name') : undefined"
                  type="text"
                  maxlength="120"
                  placeholder="例如：VBAK 销售订单增量"
                  autocomplete="off"
                  :disabled="formLocked"
                  @input="saveErr = ''"
                />
                <span class="jf-hint">列表、运行记录与告警里都用这个名字；复制 / 编辑时保持可辨识</span>
                <span v-if="fieldErrors.name" :id="fieldErrId('name')" class="jf-field-err" role="alert">{{ fieldErrors.name }}</span>
              </label>

              <label class="jf-f">
                <span class="jf-l">源连接 <em class="jf-req" aria-hidden="true">*</em></span>
                <select
                  ref="srcSel"
                  class="select"
                  :title="sourceConns.find((c) => c.id === draft.source_conn_id)?.name || '选择源连接'"
                  :class="{ bad: !!fieldErrors.source_conn_id }"
                  :aria-invalid="fieldErrors.source_conn_id ? 'true' : undefined"
                  :aria-describedby="fieldErrors.source_conn_id ? fieldErrId('source_conn_id') : undefined"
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
                <span v-if="fieldErrors.source_conn_id" :id="fieldErrId('source_conn_id')" class="jf-field-err" role="alert">{{ fieldErrors.source_conn_id }}</span>
              </label>

              <label class="jf-f">
                <span class="jf-l">源 Schema / 库 <em class="jf-req" aria-hidden="true">*</em></span>
                <select
                  class="select"
                  :title="sourceSchema || '选择 Schema'"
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
                  :title="targetConn ? `${targetConn.name}${targetConn.database ? ` · ${targetConn.database}` : ''}` : '选择目标 Doris 连接'"
                  :class="{ bad: !!fieldErrors.target_conn_id }"
                  :aria-invalid="fieldErrors.target_conn_id ? 'true' : undefined"
                  :aria-describedby="fieldErrors.target_conn_id ? fieldErrId('target_conn_id') : undefined"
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
                <span v-if="fieldErrors.target_conn_id" :id="fieldErrId('target_conn_id')" class="jf-field-err" role="alert">{{ fieldErrors.target_conn_id }}</span>
              </label>

              <label class="jf-f">
                <span class="jf-l">目标库 <em class="jf-req" aria-hidden="true">*</em></span>
                <input
                  ref="targetDbInput"
                  v-model="draft.target_db"
                  class="input mono"
                  :class="{ bad: !!fieldErrors.target_db }"
                  :aria-invalid="fieldErrors.target_db ? 'true' : undefined"
                  :aria-describedby="fieldErrors.target_db ? fieldErrId('target_db') : undefined"
                  type="text"
                  placeholder="例如 SAPDATA"
                  autocomplete="off"
                  spellcheck="false"
                  :disabled="formLocked"
                />
                <span class="jf-hint">Doris 里的数据库名；留空会回落到目标连接的默认库</span>
                <span v-if="fieldErrors.target_db" :id="fieldErrId('target_db')" class="jf-field-err" role="alert">{{ fieldErrors.target_db }}</span>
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
            <div class="jf-cronseg-wrap">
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
                    <span class="jf-dep-name" :title="`${o.name} #${o.id}`">{{ o.name }} <span class="jf-dep-id">#{{ o.id }}</span></span>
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
                  :class="{ bad: !!fieldErrors.parallelism }"
                  :aria-invalid="fieldErrors.parallelism ? 'true' : undefined"
                  :aria-describedby="fieldErrors.parallelism ? fieldErrId('parallelism') : undefined"
                  type="number"
                  :min="PARALLELISM_MIN"
                  :max="PARALLELISM_MAX"
                  step="1"
                  :disabled="formLocked"
                />
                <span class="jf-hint">同一任务内并发写入表的数量（{{ PARALLELISM_MIN }}–{{ PARALLELISM_MAX }}）</span>
                <span v-if="fieldErrors.parallelism" :id="fieldErrId('parallelism')" class="jf-field-err" role="alert">{{ fieldErrors.parallelism }}</span>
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
                  :class="{ bad: !!fieldErrors.sla_minutes }"
                  :aria-invalid="fieldErrors.sla_minutes ? 'true' : undefined"
                  :aria-describedby="fieldErrors.sla_minutes ? fieldErrId('sla_minutes') : undefined"
                  type="number"
                  min="0"
                  step="5"
                  :disabled="formLocked"
                />
                <span class="jf-hint">超过这个时长还没跑完就告警</span>
                <span v-if="fieldErrors.sla_minutes" :id="fieldErrId('sla_minutes')" class="jf-field-err" role="alert">{{ fieldErrors.sla_minutes }}</span>
              </label>
              <label class="jf-f">
                <span class="jf-l">连续失败告警次数</span>
                <input
                  ref="alertInput"
                  v-model.number="draft.alert_after_fails"
                  class="input mono"
                  :class="{ bad: !!fieldErrors.alert_after_fails }"
                  :aria-invalid="fieldErrors.alert_after_fails ? 'true' : undefined"
                  :aria-describedby="fieldErrors.alert_after_fails ? fieldErrId('alert_after_fails') : undefined"
                  type="number"
                  min="1"
                  max="99"
                  step="1"
                  :disabled="formLocked"
                />
                <span class="jf-hint">连续失败达到这个次数才推送，默认 3</span>
                <span v-if="fieldErrors.alert_after_fails" :id="fieldErrId('alert_after_fails')" class="jf-field-err" role="alert">{{ fieldErrors.alert_after_fails }}</span>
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
      <footer v-if="props.mode === 'page'" class="jf-actionbar" aria-label="任务操作栏">
        <div class="jf-actionbar-hint" :class="{ warn: !!liveIssue }" role="status" aria-live="polite">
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

<style scoped src="./jobForm.css"></style>
