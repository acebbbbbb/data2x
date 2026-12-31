// JobForm 草稿接线层：**只**包装既有 useJobDraftRecovery + DRAFT-01 接管/刷新/诊断接线。
//
// 草稿白名单 / TTL / scope / 版本冲突 / 锁租约 / fencing / 跨标签页协调规则全部留在
// lib/useJobDraftRecovery、lib/jobDraft、lib/draftCoordination 中，本文件不复制、不改写；
// 这里只负责：把 JobForm 的响应式状态接到 host 回调，并把 DRAFT-01 的接管/刷新流程与
// window 诊断对象从组件里挪出来，保持行为逐段一致。
import { computed, watch, type Ref } from 'vue'
import { api, type Job } from '../../api'
import { confirmDialog, toast, toastError } from '../../lib/feedback'
import { session } from '../../lib/auth'
import { jobDraftScopeFor, jobDraftUserScope, serverConfigVersion } from '../../lib/jobDraft'
import { useJobDraftRecovery } from '../../lib/useJobDraftRecovery'
import { normalizeIds, type DepsLoadState, type JobDraft } from '../../lib/jobs'

export interface UseJobFormDraftOptions {
  mode: () => 'dialog' | 'page'
  draft: JobDraft
  getEffectiveJobId: () => number | null
  getCopySourceId: () => number | null
  serverJob: Ref<Job | null>
  draftBaseVersion: Ref<string>
  draftBaseCreatedAt: Ref<string | null>
  getDepsState: () => DepsLoadState
  /** 当前上游依赖选择（仅在 getDepsState()==='loaded' 时读取）。 */
  getDeps: () => number[]
  applyDraft: (restored: JobDraft, deps: number[] | null) => string
  revertToServer: () => void
  canPersist: () => boolean
  isDirty: () => boolean
  isBodyDirty: () => boolean
  isDepsDirty: () => boolean
  isBusy: () => boolean
  isLoading: () => boolean
  isDisposed: () => boolean
  init: () => Promise<void>
  requestClose: () => Promise<void>
  watchSources: () => unknown[]
}

export type JobFormDraftController = ReturnType<typeof useJobFormDraft>

type DraftDiagSnapshot = () => Record<string, unknown>
/**
 * 诊断注册表：按实例 key 存放 `{ snapshot }`，同时保留旧版顶层 `snapshot()` 读取入口
 * （单实例页面 / 既有 frontend_draft_concurrency 脚本仍可读到当前活跃实例）。
 */
interface DraftDiagEntry {
  snapshot: DraftDiagSnapshot
}
type DraftDiagRegistry = Record<string, unknown> & {
  snapshot?: DraftDiagSnapshot
}
type DraftDiagWindow = Window & { __D2X_DRAFT_DIAG__?: DraftDiagRegistry }

interface ActiveDraftDiag {
  key: string
  entry: DraftDiagEntry
}
/** 当前存活实例的诊断登记（按挂载顺序）；卸载时只移除自己这一项。 */
const activeDraftDiags = new Map<symbol, ActiveDraftDiag>()

export function useJobFormDraft(opts: UseJobFormDraftOptions) {
  const { draft } = opts

  // ── P0 本地草稿自动恢复（IndexedDB；白名单 / 版本冲突 / 依赖分项 / 非阻断告警） ──────────
  /** 非敏感用户隔离标识：user:<id> / username / AUTH=off 的 local；绝不使用 token。 */
  const draftUserScope = computed(() => jobDraftUserScope(session.value))
  /** 稳定草稿作用域：job:<id>；/jobs/new = new:page；弹框新建 = new:dialog；弹框复制 = copy:<srcId>:dialog。 */
  const draftScope = computed(() =>
    jobDraftScopeFor({
      mode: opts.mode(),
      userScope: draftUserScope.value,
      jobId: opts.getEffectiveJobId(),
      copySourceId: opts.getCopySourceId(),
    }),
  )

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
    getStoredDraftBaseVersion,
    flushDraft: flushDraftNow,
    cleanup: cleanupDraftRecovery,
  } = useJobDraftRecovery({
    scope: draftScope,
    getDraft: () => draft,
    getDeps: () => (opts.getDepsState() === 'loaded' ? normalizeIds(opts.getDeps()) : null),
    getServerVersion: () => opts.draftBaseVersion.value,
    getServerCreatedAt: () => opts.draftBaseCreatedAt.value,
    canPersist: opts.canPersist,
    isDirty: opts.isDirty,
    isBodyDirty: opts.isBodyDirty,
    isDepsDirty: opts.isDepsDirty,
    applyDraft: opts.applyDraft,
    revertToServer: opts.revertToServer,
  })

  // P0：编辑中持续写本地草稿（防抖 300ms；blur / 关闭 / hidden / pagehide 等关键边界立即 flush）。
  watch(opts.watchSources, () => {
    onDraftFormChanged()
  })

  // ── DRAFT-01：接管 / 刷新服务端版本 / 诊断 ────────────────────────────────────
  /** 记录本次「接管前发现服务端更新并已刷新」的版本，避免旧草稿基线导致重复刷新死循环。 */
  let takeoverRefreshedVersion = ''

  /** 重新 GET 服务端 Job（如有 id）并重建表单与基线；不改变跨标签页写入权状态。 */
  async function refreshFromServer(): Promise<boolean> {
    if (opts.isLoading() || opts.isBusy()) return false
    const id = opts.getEffectiveJobId()
    if (id != null) {
      try {
        const latest = await api.jobs.get(id)
        if (opts.isDisposed()) return false
        opts.serverJob.value = latest
      } catch (e) {
        toastError(e, '刷新服务端版本失败')
        return false
      }
    }
    await opts.init()
    return !opts.isDisposed()
  }

  /** 点击「刷新服务端版本」：重新拉取 Job / 依赖并更新基线；不写旧草稿、不静默覆盖服务器。 */
  async function onDraftRefreshServer(): Promise<void> {
    if (opts.isLoading() || opts.isBusy()) return
    if (draftLockState.value === 'held' && opts.isDirty()) {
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
    if (ok && !opts.isDisposed()) {
      await resumeDraftAfterRefresh()
      toast('已刷新服务端版本', 'success')
    }
  }

  /** 点击「接管编辑」：先按用户意图（active other 时确认），再重新 GET 服务端 Job 比较基线；服务端更新则先刷新，不取得写入权。 */
  async function onDraftTakeover(): Promise<void> {
    if (opts.isLoading() || opts.isBusy()) return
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
    const id = opts.getEffectiveJobId()
    if (id != null) {
      let latest: Job
      try {
        latest = await api.jobs.get(id)
      } catch (e) {
        toastError(e, '无法检查服务端版本，暂不能接管')
        return
      }
      if (opts.isDisposed()) return
      const latestVersion = serverConfigVersion(latest)
      const localBase = opts.draftBaseVersion.value
      const storedBase = await getStoredDraftBaseVersion()
      if (opts.isDisposed()) return
      const localMismatch = localBase !== '' && localBase !== latestVersion
      const storedMismatch =
        storedBase !== null && storedBase !== '' && storedBase !== latestVersion && takeoverRefreshedVersion !== latestVersion
      if (localMismatch || storedMismatch) {
        // 冲突处理：先刷新到最新服务端版本并更新基线；本次不取得写入权、不写草稿、不写服务器。
        takeoverRefreshedVersion = latestVersion
        opts.serverJob.value = latest
        await opts.init()
        if (opts.isDisposed()) return
        await resumeDraftAfterRefresh()
        toast('检测到服务端任务已更新：已先刷新到最新服务端版本，未接管；请确认最新内容后再次点击「接管编辑」', 'info')
        return
      }
      opts.serverJob.value = latest
    }
    const res = await takeoverDraftOwnership({ force: activeOther })
    if (opts.isDisposed()) return
    if (!res.ok) {
      if (res.reason === 'stale-refresh-required') toast('请先刷新服务端版本', 'info')
      return
    }
    takeoverRefreshedVersion = ''
    // 接管成功后重新读取本机草稿（如有）：与当前服务端基线一致的草稿可恢复，旧基线草稿进入冲突提示。
    await checkDraftAfterLoad()
    if (!opts.isDisposed() && opts.isDirty() && draftState.value === 'none') {
      // 没有可恢复草稿、但本页仍有未保存编辑（例如原持有者重新接管）：按已对齐的 revision 立即持久化。
      await flushDraftNow()
    }
    toast('已接管编辑权', 'success')
  }

  async function onDraftCloseEditor(): Promise<void> {
    await opts.requestClose()
  }

  // 诊断对象：仅暴露随机 tabId / 状态 / 计数，不含草稿正文或凭证；按实例 key 隔离，卸载只删自己的 key。
  const diagToken = Symbol('draft-diag')
  function draftDiagBaseKey(): string {
    return String(draftTabId.value || draftKeyRef.value || 'instance')
  }
  function installDraftDiagnostics(): void {
    try {
      const w = window as DraftDiagWindow
      const reg: DraftDiagRegistry =
        w.__D2X_DRAFT_DIAG__ && typeof w.__D2X_DRAFT_DIAG__ === 'object' ? w.__D2X_DRAFT_DIAG__ : {}
      w.__D2X_DRAFT_DIAG__ = reg
      // 同一 key 已被另一个仍存活的实例占用时追加序号，避免同名实例互相覆盖。
      const base = draftDiagBaseKey()
      let key = base
      let n = 2
      while (Array.from(activeDraftDiags.values()).some((d) => d.key === key)) key = `${base}#${n++}`
      const entry: DraftDiagEntry = {
        snapshot: () => ({
          ...draftLockDiagnostics(),
          dirty: opts.isDirty(),
          persisted: draftPersisted.value,
        }),
      }
      activeDraftDiags.set(diagToken, { key, entry })
      reg[key] = entry
      // 旧字段兼容：顶层 snapshot() 指向最近安装且仍存活的实例。
      reg.snapshot = entry.snapshot
    } catch {
      /* ignore */
    }
  }
  function removeDraftDiagnostics(): void {
    try {
      const own = activeDraftDiags.get(diagToken)
      if (!own) return
      activeDraftDiags.delete(diagToken)
      const w = window as DraftDiagWindow
      const reg = w.__D2X_DRAFT_DIAG__
      if (!reg || typeof reg !== 'object') return
      // 只删自己登记的 key（且值仍是自己安装的对象），绝不误删其他实例。
      if (reg[own.key] === own.entry) delete reg[own.key]
      const remaining = Array.from(activeDraftDiags.values())
      if (remaining.length) {
        const latest = remaining[remaining.length - 1]
        if (reg.snapshot === own.entry.snapshot || !reg.snapshot) reg.snapshot = latest.entry.snapshot
      } else {
        if (reg.snapshot === own.entry.snapshot) delete reg.snapshot
        if (Object.keys(reg).length === 0) delete w.__D2X_DRAFT_DIAG__
      }
    } catch {
      /* ignore */
    }
  }

  // ── DRAFT-02 边界立即 flush ──────────────────────────────────────────────────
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

  return {
    // 模板 / 状态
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
    // 草稿恢复动作
    resetDraftForLoad,
    checkDraftAfterLoad,
    restoreDraft,
    discardDraft,
    loadServerVersion,
    dismissDraftWarning,
    dismissRestoredDraft,
    discardDraftForLeave,
    markDraftSaveFailed,
    handleDraftBodySaved,
    handleDraftDepsSavedOnly,
    flushDraftNow,
    // 生命周期 / 接管
    startDraftOwnership,
    resumeDraftAfterRefresh,
    cleanupDraftRecovery,
    onDraftRefreshServer,
    onDraftTakeover,
    onDraftCloseEditor,
    installDraftDiagnostics,
    removeDraftDiagnostics,
    onVisibilityChange,
    onPageHide,
    onDraftFocusOut,
  }
}
