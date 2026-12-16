// 任务编辑草稿恢复控制器（组合式函数）。把「表单状态」与「IndexedDB 持久化 / 恢复 / 冲突 / 部分保存」
// 的连接收在一处，JobForm 只做薄集成（提供当前值、应用恢复内容、还原服务端基线）。
//
// 关键不变量：
// - 首次服务端加载完成后才 checkAfterLoad()；loading / hydrating 期间不写草稿、不覆盖已有记录。
// - 自动保存只写白名单快照（buildDraftRecord），不写凭证、不写日志、不发网络。
// - 完整保存成功 → 清理（含新建成功后从 new:* 迁移到 job:<id>）；主体成功 + 依赖失败 → 仅保留依赖草稿。
// - 用户明确「放弃草稿 / 载入服务端版本」或确认离开（放弃修改）→ 清理；正常离开未处理草稿时保留。
// - IndexedDB 任何失败只变成非阻断告警，不干扰表单与保存。
import { computed, getCurrentScope, onScopeDispose, ref, type ComputedRef, type Ref } from 'vue'
import type { Job } from '../api'
import { draftFromJob, type JobDraft } from './jobs'
import {
  JOB_DRAFT_DEBOUNCE_MS,
  buildDraftRecord,
  draftDecisionAfterSave,
  draftSaveStateForEdit,
  isDraftConflict,
  readDraftTtlMs,
  sanitizeJobDraft,
  type JobDraftRecord,
  type JobDraftSaveState,
  type JobDraftScope,
  type JobDraftUiState,
} from './jobDraft'
import { deleteJobDraft, draftStorageErrorHint, putJobDraft, readJobDraft } from './jobDraftRepository'

export interface JobDraftRecoveryHost {
  /** 当前表单作用域（保存新建任务成功后，savedJobId 变化会让它从 new:* 变成 job:<id>）。 */
  scope: ComputedRef<JobDraftScope>
  getDraft: () => JobDraft
  /** 当前依赖选择；依赖未读取成功（loading/error）时为 null → 草稿不写依赖、恢复时也不动依赖。 */
  getDeps: () => number[] | null
  getServerVersion: () => string
  getServerCreatedAt: () => string | null
  /** 是否允许自动保存：服务端加载完成、不处于 loading/error、非保存中。 */
  canPersist: () => boolean
  isDirty: () => boolean
  isBodyDirty: () => boolean
  isDepsDirty: () => boolean
  /** 把恢复的草稿写入表单；返回附加提示（例如依赖当前未能读取，未应用依赖）。 */
  applyDraft: (draft: JobDraft, deps: number[] | null) => string
  /** 把表单还原到当前服务端基线（bodyBaseline / depsBaseline）。 */
  revertToServer: () => void
}

export interface BodySavedInput {
  job: Job
  /** 保存开始前的作用域 key（新建 / 复制成功后会与 job:<id> 不同）。 */
  previousKey: string
  depsOk: boolean
  depsSkipped: boolean
  bodyDirtyAfter: boolean
  depsDirtyAfter: boolean
  runFailed: boolean
}

export interface JobDraftRecoveryController {
  state: Ref<JobDraftUiState>
  record: Ref<JobDraftRecord | null>
  warning: Ref<string>
  warningDismissed: Ref<boolean>
  details: ComputedRef<string[]>
  persisted: Ref<boolean>
  savedAt: Ref<number | null>
  saveState: Ref<JobDraftSaveState | null>
  ignoredCount: Ref<number>
  sensitiveIgnoredCount: Ref<number>
  draftKey: ComputedRef<string>
  serverVersion: ComputedRef<string>
  resetForLoad: () => void
  checkAfterLoad: () => Promise<void>
  onFormChanged: () => void
  restore: () => Promise<void>
  discard: () => Promise<void>
  loadServer: () => Promise<void>
  dismissWarning: () => void
  /** 收起已恢复提示（保留草稿与当前表单内容；之后仍会继续自动保存）。 */
  dismissRestored: () => void
  /** 确认离开（用户点了「放弃修改」）时清理当前草稿并停止后续自动保存。 */
  discardForLeave: () => Promise<void>
  markSaveFailed: () => Promise<void>
  handleBodySaved: (input: BodySavedInput) => Promise<void>
  handleDepsSavedOnly: () => Promise<void>
  cleanup: () => void
}

export function useJobDraftRecovery(host: JobDraftRecoveryHost): JobDraftRecoveryController {
  const state = ref<JobDraftUiState>('none')
  const record = ref<JobDraftRecord | null>(null)
  const warning = ref('')
  const warningDismissed = ref(false)
  const persisted = ref(false)
  const savedAt = ref<number | null>(null)
  const saveState = ref<JobDraftSaveState | null>(null)
  const ignoredCount = ref(0)
  const sensitiveIgnoredCount = ref(0)
  const extraNotice = ref('')

  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let activeKey = host.scope.value.draftKey
  let suspendPersist = false
  let restoredSession = false

  const draftKey = computed(() => host.scope.value.draftKey)
  const serverVersion = computed(() => host.getServerVersion())

  const details = computed<string[]>(() => {
    const out: string[] = []
    if (state.value === 'available' || state.value === 'conflict' || state.value === 'restored') {
      out.push('草稿只保存在本机浏览器、不会上传服务端，也不包含连接密码、Token、Authorization 等凭证；恢复后如涉及连接或凭证，请重新选择 / 输入。')
      if (ignoredCount.value > 0) {
        const sens = sensitiveIgnoredCount.value > 0 ? `（其中 ${sensitiveIgnoredCount.value} 个为敏感字段）` : ''
        out.push(`已忽略草稿中 ${ignoredCount.value} 个未知或敏感字段${sens}，它们不会写入表单。`)
      }
      if (saveState.value === 'deps-pending') out.push('任务主体已在服务端保存，草稿里只保留尚未保存的上游依赖。')
      if (saveState.value === 'save-failed') out.push('上一次向服务端保存没有成功，草稿中的修改仍未保存。')
      if (extraNotice.value) out.push(extraNotice.value)
    }
    return out
  })

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function markUnavailable(e: unknown): void {
    warning.value = `本地草稿暂存不可用：${draftStorageErrorHint(e)}。可继续编辑和保存；刷新或关闭页面前仍会弹出浏览器确认。`
    warningDismissed.value = false
    state.value = 'unavailable'
    persisted.value = false
  }

  function dismissWarning(): void {
    warningDismissed.value = true
  }

  function dismissRestored(): void {
    if (state.value === 'restored') state.value = 'none'
  }

  function resetForLoad(): void {
    clearTimer()
    activeKey = host.scope.value.draftKey
    suspendPersist = false
    restoredSession = false
    record.value = null
    persisted.value = false
    savedAt.value = null
    saveState.value = null
    ignoredCount.value = 0
    sensitiveIgnoredCount.value = 0
    extraNotice.value = ''
    warning.value = ''
    warningDismissed.value = false
    state.value = 'none'
  }

  async function checkAfterLoad(): Promise<void> {
    if (disposed) return
    clearTimer()
    const scopeAtRead = host.scope.value
    activeKey = scopeAtRead.draftKey
    state.value = 'loading'
    try {
      const result = await readJobDraft(scopeAtRead.draftKey, {
        userScope: scopeAtRead.userScope,
        now: Date.now(),
        ttlMs: readDraftTtlMs(),
      })
      if (disposed) return
      if (host.scope.value.draftKey !== scopeAtRead.draftKey) {
        // 读取期间作用域已变化（正常不会发生）：不把旧草稿套到新作用域上。
        state.value = 'none'
        return
      }
      if (result.status === 'ok') {
        const rec = result.record
        record.value = rec
        persisted.value = true
        savedAt.value = rec.savedAt
        saveState.value = rec.saveState
        ignoredCount.value = result.ignoredFields.length
        sensitiveIgnoredCount.value = result.sensitiveFields.length
        state.value = isDraftConflict(rec, scopeAtRead, host.getServerVersion()) ? 'conflict' : 'available'
      } else {
        record.value = null
        persisted.value = false
        savedAt.value = null
        saveState.value = null
        ignoredCount.value = 0
        sensitiveIgnoredCount.value = 0
        state.value = 'none'
      }
    } catch (e) {
      if (!disposed) markUnavailable(e)
    }
  }

  function scheduleTimer(): void {
    if (disposed || suspendPersist) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void persistNow()
    }, JOB_DRAFT_DEBOUNCE_MS)
  }

  async function persistNow(): Promise<void> {
    if (disposed || suspendPersist) return
    if (!host.canPersist()) return
    if (host.scope.value.draftKey !== activeKey) return
    if (!host.isDirty()) return
    const scopeAtWrite = host.scope.value
    let rec: JobDraftRecord
    try {
      rec = buildDraftRecord({
        scope: scopeAtWrite,
        draft: host.getDraft(),
        deps: host.getDeps(),
        baseServerVersion: host.getServerVersion(),
        baseCreatedAt: host.getServerCreatedAt(),
        saveState: draftSaveStateForEdit({ bodyDirty: host.isBodyDirty(), depsDirty: host.isDepsDirty() }),
        now: Date.now(),
        ttlMs: readDraftTtlMs(),
      })
    } catch (e) {
      markUnavailable(e)
      return
    }
    try {
      await putJobDraft(rec)
    } catch (e) {
      if (!disposed) markUnavailable(e)
      return
    }
    if (disposed || host.scope.value.draftKey !== scopeAtWrite.draftKey) return
    record.value = rec
    persisted.value = true
    savedAt.value = rec.savedAt
    saveState.value = rec.saveState
    if (state.value === 'unavailable') state.value = restoredSession ? 'restored' : 'none'
    if (warning.value !== '') {
      warning.value = ''
      warningDismissed.value = false
    }
    if (state.value === 'available' || state.value === 'conflict') state.value = 'none'
  }

  /** 表单值变化（由 JobForm 的 watcher 调用）：脏 → 防抖写；恢复后改回与服务器一致 → 清理。 */
  function onFormChanged(): void {
    if (disposed || suspendPersist) return
    if (!host.canPersist()) return
    if (host.scope.value.draftKey !== activeKey) return
    if (host.isDirty()) {
      if (state.value === 'available' || state.value === 'conflict') {
        // 用户没有点恢复 / 放弃，而是在服务端内容上直接编辑：按当前表单为准，后续自动保存覆盖旧本地草稿。
        record.value = null
        savedAt.value = null
        saveState.value = null
        ignoredCount.value = 0
        sensitiveIgnoredCount.value = 0
        extraNotice.value = ''
        persisted.value = false
        state.value = 'none'
      } else if (state.value === 'saved') {
        state.value = 'none'
        restoredSession = false
      }
      scheduleTimer()
      return
    }
    // clean：已恢复 / 已收起但仍保留本地草稿时，用户把修改全部撤销回服务端值 → 没有可恢复差异，清掉草稿。
    // available / conflict 是待用户决定的已有草稿，即便当前表单 clean 也绝不能清。
    if ((state.value === 'restored' || state.value === 'none') && persisted.value) {
      clearTimer()
      const key = host.scope.value.draftKey
      void deleteJobDraft(key).then(
        () => {
          if (disposed) return
          if (host.isDirty()) return
          if (state.value !== 'restored' && state.value !== 'none') return
          record.value = null
          persisted.value = false
          savedAt.value = null
          saveState.value = null
          ignoredCount.value = 0
          sensitiveIgnoredCount.value = 0
          extraNotice.value = ''
          restoredSession = false
          state.value = 'none'
        },
        (e: unknown) => {
          if (disposed) return
          warning.value = `本地草稿清理失败：${draftStorageErrorHint(e)}。可继续编辑，稍后重新打开时请选择「放弃草稿」。`
          warningDismissed.value = false
        },
      )
    }
  }

  async function restore(): Promise<void> {
    const rec = record.value
    if (!rec || (state.value !== 'available' && state.value !== 'conflict')) return
    let restoredDraft: JobDraft | null
    try {
      const parsed: unknown = JSON.parse(rec.bodySnapshot)
      restoredDraft = sanitizeJobDraft(parsed)?.draft ?? null
    } catch {
      restoredDraft = null
    }
    if (!restoredDraft) {
      await discard()
      return
    }
    clearTimer()
    suspendPersist = false
    let extra: string
    try {
      extra = host.applyDraft(restoredDraft, rec.depsSnapshot)
    } catch (e) {
      warning.value = `恢复草稿失败：${e instanceof Error ? e.message : String(e)}`
      warningDismissed.value = false
      return
    }
    extraNotice.value = extra
    restoredSession = true
    state.value = 'restored'
    saveState.value = rec.saveState
    savedAt.value = rec.savedAt
    if (host.isDirty()) {
      // 恢复后仍是未保存状态：刷新草稿时间，同时保持 baseline = 当前服务端状态（body / deps 各自比较）。
      scheduleTimer()
    } else if (!extra) {
      // 草稿内容与当前服务端完全一致（没有可恢复差异）：直接清理，避免出现空的恢复条。
      await discardInternal(false)
    }
  }

  async function discardInternal(revert: boolean): Promise<void> {
    clearTimer()
    const key = host.scope.value.draftKey
    // 先停止后续自动保存 / 清理 watcher 误判，但把 state 的切换放到「删除 + 还原表单」完成之后：
    // 这样外部看到 state=none 时，表单已经真的回到服务端基线（不会出现短暂仍是草稿值的竞态）。
    record.value = null
    persisted.value = false
    savedAt.value = null
    saveState.value = null
    ignoredCount.value = 0
    sensitiveIgnoredCount.value = 0
    extraNotice.value = ''
    restoredSession = false
    let delErr: unknown = null
    try {
      await deleteJobDraft(key)
    } catch (e) {
      delErr = e
    }
    if (revert) host.revertToServer()
    if (delErr) {
      // 删除失败：表单仍按用户选择还原，但如实告知本地记录可能还在。
      warning.value = `本地草稿删除失败：${draftStorageErrorHint(delErr)}。下次打开如再次提示，请再选择一次「放弃草稿」。`
      warningDismissed.value = false
      state.value = 'unavailable'
    } else {
      state.value = 'none'
    }
  }

  async function discard(): Promise<void> {
    if (state.value === 'loading') return
    await discardInternal(state.value === 'restored')
  }

  async function loadServer(): Promise<void> {
    if (state.value === 'loading') return
    // 忽略本地草稿并显式回到服务端基线（表单此刻通常已是服务端内容；restored 时也保证还原）。
    await discardInternal(true)
  }

  async function discardForLeave(): Promise<void> {
    // 用户已在离开确认里明确点了「放弃修改」：清理当前作用域草稿，并暂停后续自动保存，避免离开途中又被写回。
    clearTimer()
    suspendPersist = true
    const key = host.scope.value.draftKey
    record.value = null
    persisted.value = false
    savedAt.value = null
    saveState.value = null
    ignoredCount.value = 0
    sensitiveIgnoredCount.value = 0
    extraNotice.value = ''
    restoredSession = false
    state.value = 'none'
    try {
      await deleteJobDraft(key)
    } catch {
      /* 离开时删除失败不阻塞导航；本地记录最多导致下次出现恢复提示，可再放弃 */
    }
  }

  async function markSaveFailed(): Promise<void> {
    clearTimer()
    if (disposed) return
    if (host.scope.value.draftKey !== activeKey) return
    if (!host.isDirty()) return
    try {
      const rec = buildDraftRecord({
        scope: host.scope.value,
        draft: host.getDraft(),
        deps: host.getDeps(),
        baseServerVersion: host.getServerVersion(),
        baseCreatedAt: host.getServerCreatedAt(),
        saveState: 'save-failed',
        now: Date.now(),
        ttlMs: readDraftTtlMs(),
      })
      await putJobDraft(rec)
      if (disposed) return
      record.value = rec
      persisted.value = true
      savedAt.value = rec.savedAt
      saveState.value = 'save-failed'
      if (state.value === 'unavailable') state.value = restoredSession ? 'restored' : 'none'
      if (warning.value !== '') {
        warning.value = ''
        warningDismissed.value = false
      }
    } catch (e) {
      if (!disposed) markUnavailable(e)
    }
  }

  async function handleBodySaved(input: BodySavedInput): Promise<void> {
    clearTimer()
    if (disposed) return
    const prevKey = input.previousKey
    const newScope = host.scope.value
    const pendingDepsSnapshot = record.value?.depsSnapshot ?? null
    const decision = draftDecisionAfterSave({
      bodySaved: true,
      depsOk: input.depsOk,
      depsSkipped: input.depsSkipped,
      bodyDirtyAfter: input.bodyDirtyAfter,
      depsDirtyAfter: input.depsDirtyAfter,
      hasPendingDepsSnapshot: pendingDepsSnapshot !== null,
      runFailed: input.runFailed,
    })
    activeKey = newScope.draftKey
    if (decision.action === 'clear') {
      let delFailed = false
      try {
        await deleteJobDraft(prevKey)
      } catch {
        delFailed = true
      }
      if (newScope.draftKey !== prevKey) {
        try {
          await deleteJobDraft(newScope.draftKey)
        } catch {
          delFailed = true
        }
      }
      record.value = null
      persisted.value = false
      savedAt.value = null
      saveState.value = null
      ignoredCount.value = 0
      sensitiveIgnoredCount.value = 0
      extraNotice.value = ''
      restoredSession = false
      state.value = 'saved'
      if (delFailed) {
        warning.value = `本地草稿清理失败：${draftStorageErrorHint(null)}。草稿已在本次会话中失效，刷新后如再次提示请选择「放弃草稿」。`
        warningDismissed.value = false
      } else if (warning.value !== '') {
        warning.value = ''
        warningDismissed.value = false
      }
      return
    }

    // keep：主体已保存，但仍有未保存内容（依赖失败 / 依赖未读取且有待保留依赖 / 保存期间又有新修改）。
    // 草稿基线推进到本次返回的 Job；新建 / 复制从 new:* 迁移到 job:<id>。
    const depsForDraft = input.depsSkipped ? pendingDepsSnapshot : host.getDeps()
    // 主体已保存且无新主体修改时，用「返回的 Job」规整后的 draft 作为草稿 body：
    // 后端 PUT 可能重建 job_table 行导致表行 id 变化；若沿用表单里旧 id，刷新后 bodyDirty 会假阳性。
    const bodyForDraft = input.bodyDirtyAfter ? host.getDraft() : draftFromJob(input.job)
    let rec: JobDraftRecord
    try {
      rec = buildDraftRecord({
        scope: newScope,
        draft: bodyForDraft,
        deps: depsForDraft,
        baseServerVersion: host.getServerVersion(),
        baseCreatedAt: input.job.created_at || host.getServerCreatedAt(),
        saveState: decision.saveState ?? 'unsaved',
        now: Date.now(),
        ttlMs: readDraftTtlMs(),
      })
    } catch (e) {
      markUnavailable(e)
      return
    }
    try {
      await putJobDraft(rec)
      if (prevKey !== newScope.draftKey) {
        try {
          await deleteJobDraft(prevKey)
        } catch {
          /* 旧作用域记录清理尽力而为；下次按旧 key 若读到，base 版本不匹配会进入冲突提示，不会静默覆盖 */
        }
      }
      if (disposed) return
      record.value = rec
      persisted.value = true
      savedAt.value = rec.savedAt
      saveState.value = rec.saveState
      restoredSession = true
      // 当前表单保留未保存内容（已有 deps 错误 / 重试入口提示）；恢复条同步展示「仅依赖待保存」并可放弃。
      state.value = 'restored'
      if (warning.value !== '') {
        warning.value = ''
        warningDismissed.value = false
      }
    } catch (e) {
      if (!disposed) markUnavailable(e)
    }
  }

  async function handleDepsSavedOnly(): Promise<void> {
    clearTimer()
    if (disposed) return
    if (host.scope.value.draftKey !== activeKey) return
    if (host.isDirty()) {
      // 依赖已同步，但主体仍有未保存内容：立即按新的依赖基线刷新草稿（基线仍是当前服务端主体版本）。
      restoredSession = state.value === 'restored'
      await persistNow()
      return
    }
    try {
      await deleteJobDraft(activeKey)
    } catch (e) {
      record.value = null
      persisted.value = false
      savedAt.value = null
      saveState.value = null
      ignoredCount.value = 0
      sensitiveIgnoredCount.value = 0
      extraNotice.value = ''
      restoredSession = false
      state.value = 'saved'
      warning.value = `本地草稿清理失败：${draftStorageErrorHint(e)}。下次打开如再次提示请选择「放弃草稿」。`
      warningDismissed.value = false
      return
    }
    record.value = null
    persisted.value = false
    savedAt.value = null
    saveState.value = null
    ignoredCount.value = 0
    sensitiveIgnoredCount.value = 0
    extraNotice.value = ''
    restoredSession = false
    state.value = 'saved'
    if (warning.value !== '') {
      warning.value = ''
      warningDismissed.value = false
    }
  }

  function cleanup(): void {
    disposed = true
    clearTimer()
  }

  if (getCurrentScope()) onScopeDispose(cleanup)

  return {
    state,
    record,
    warning,
    warningDismissed,
    details,
    persisted,
    savedAt,
    saveState,
    ignoredCount,
    sensitiveIgnoredCount,
    draftKey,
    serverVersion,
    resetForLoad,
    checkAfterLoad,
    onFormChanged,
    restore,
    discard,
    loadServer,
    dismissWarning,
    dismissRestored,
    discardForLeave,
    markSaveFailed,
    handleBodySaved,
    handleDepsSavedOnly,
    cleanup,
  }
}
