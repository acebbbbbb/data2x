// 任务编辑草稿恢复控制器（组合式函数）。把「表单状态」与「IndexedDB 持久化 / 恢复 / 冲突 / 部分保存 /
// 跨标签页写入权协调 / 明确持久化状态」的连接收在一处，JobForm 只做薄集成。
//
// 关键不变量：
// - 首次服务端加载完成后才 checkAfterLoad()；loading / hydrating 期间不写草稿、不覆盖已有记录。
// - 只有持有写入权（Web Lock + 租约，或安全降级模式）的实例才写草稿；第二实例只读、不写 IDB、不静默覆盖。
// - 自动保存只写白名单快照（buildDraftRecord）；写入使用单写者队列 + 单调 revision CAS + 租约 guard，
//   事务 complete 前 persistState 绝不显示 persisted。
// - 完整保存成功 → 清理并广播 saved；主体成功 + 依赖失败 → 仅保留依赖草稿；放弃/离开 → 清理 + 广播。
// - 用户明确「放弃草稿 / 载入服务端版本」或确认离开（放弃修改）→ 清理；正常离开未处理草稿时保留。
// - IndexedDB 任何失败只变成非阻断告警，不干扰表单与保存；beforeunload 绝不写草稿。
import { computed, getCurrentScope, onScopeDispose, ref, type ComputedRef, type Ref } from 'vue'
import type { Job } from '../api'
import { draftFromJob, normalizeIds, type JobDraft } from './jobs'
import {
  buildDraftRecord,
  draftDecisionAfterSave,
  draftSaveStateForEdit,
  isDraftConflict,
  parseStoredDraft,
  readDraftDebounceMs,
  readDraftTtlMs,
  sanitizeJobDraft,
  type JobDraftPersistState,
  type JobDraftRecord,
  type JobDraftSaveState,
  type JobDraftScope,
  type JobDraftUiState,
} from './jobDraft'
import {
  JobDraftOwnershipLostError,
  JobDraftRevisionConflictError,
  deleteJobDraft,
  draftStorageErrorHint,
  getRawJobDraft,
  putJobDraftIfRevision,
  readJobDraft,
} from './jobDraftRepository'
import {
  DraftLockManager,
  draftCoordinationLiveCount,
  type DraftLockMode,
  type DraftLockSnapshot,
  type DraftLockState,
} from './draftCoordination'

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

export interface DraftLockDiagnostics {
  tabId: string
  lockState: DraftLockState
  lockMode: DraftLockMode
  lockReason: string
  heartbeatActive: boolean
  pollActive: boolean
  channelOpen: boolean
  ownsLease: boolean
  holdsWebLock: boolean
  liveCoordinators: number
  persistState: JobDraftPersistState
  revision: number
  draftKey: string
  savedAt: number | null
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
  /** DRAFT-01：本实例的跨标签页编辑权状态。 */
  lockState: Ref<DraftLockState>
  lockMode: Ref<DraftLockMode>
  lockReason: Ref<string>
  webLocksSupported: Ref<boolean>
  tabId: Ref<string>
  /** DRAFT-02：明确的草稿持久化状态（clean/dirty/saving-local/persisted/storage-error）。 */
  persistState: Ref<JobDraftPersistState>
  writeRevision: Ref<number>
  lockDiagnostics: () => DraftLockDiagnostics
  startOwnership: () => Promise<void>
  takeoverOwnership: (opts: { force: boolean }) => Promise<{ ok: boolean; reason: string }>
  resumeAfterRefresh: () => Promise<void>
  getStoredDraftBaseVersion: () => Promise<string | null>
  flushDraft: () => Promise<void>
  resetForLoad: () => void
  checkAfterLoad: () => Promise<void>
  onFormChanged: () => void
  restore: () => Promise<void>
  discard: () => Promise<void>
  loadServer: () => Promise<void>
  dismissWarning: () => void
  dismissRestored: () => void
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

  const lockState = ref<DraftLockState>('blocked')
  const lockMode = ref<DraftLockMode>('none')
  const lockReason = ref('initializing')
  const webLocksSupported = ref(true)
  const tabId = ref('')
  const persistState = ref<JobDraftPersistState>('clean')
  const writeRevision = ref(0)

  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let activeKey = host.scope.value.draftKey
  let suspendPersist = false
  let restoredSession = false
  let lock: DraftLockManager | null = null
  let lockKeyBound = ''
  let writeLoop: Promise<void> | null = null
  let pendingChanges = false
  let changeSeq = 0
  let knownRevision = 0
  let generation = 0
  /**
   * 刚取得 / 重新取得写入权、但尚未通过 checkAfterLoad() 对齐 knownRevision 时为 true。
   * 此窗口内（典型：点击「接管编辑」按钮后按钮消失触发 focusout / blur flush）禁止任何写入，
   * 否则会用旧 knownRevision 触发 revision 冲突并误让出刚取得的写入权。
   */
  let aligningRevision = false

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

  /** 仅诊断：记录状态/写入关键事件（无草稿正文/凭证），上限 240 条；供 E2E/排障读取。 */
  function diagEvent(state: string, reason: string): void {
    try {
      if (typeof window === 'undefined') return
      const w = window as unknown as { __D2X_DRAFT_EVENTS__?: Array<{ at: number; tabId: string; state: string; reason: string }> }
      if (!Array.isArray(w.__D2X_DRAFT_EVENTS__)) w.__D2X_DRAFT_EVENTS__ = []
      if (w.__D2X_DRAFT_EVENTS__.length < 240) w.__D2X_DRAFT_EVENTS__.push({ at: Date.now(), tabId: tabId.value, state, reason })
    } catch {
      /* ignore */
    }
  }

  function handleLockSnapshot(s: DraftLockSnapshot): void {
    const prev = lockState.value
    lockState.value = s.state
    lockMode.value = s.mode
    lockReason.value = s.reason
    webLocksSupported.value = s.webLocksSupported
    if (s.state !== 'held' && prev === 'held') {
      // 写入权丢失：立即停止后续写入；未持久化的修改如实标记为 dirty（绝不显示 persisted）。
      aligningRevision = false
      clearTimer()
      if (pendingChanges || state.value === 'restored') {
        if (pendingChanges) persistState.value = 'dirty'
      }
    } else if (s.state === 'held' && prev !== 'held') {
      // 等待调用方 checkAfterLoad() 对齐草稿 revision 后再允许写入。
      aligningRevision = true
    }
    // 注意：重新取得写入权（takeover）时不在快照回调里直接排写入——调用方会先 checkAfterLoad() 读取
    // 现有草稿与 revision（对齐 knownRevision），再决定是否 flush 当前表单，避免旧快照以旧 revision 覆盖原草稿。
  }

  function ensureManager(scope: JobDraftScope): DraftLockManager {
    if (lock && lockKeyBound === scope.draftKey) return lock
    if (lock) {
      const old = lock
      lock = null
      void old.dispose({ broadcast: true })
    }
    lockKeyBound = scope.draftKey
    const mgr = new DraftLockManager({
      draftKey: scope.draftKey,
      userScope: scope.userScope,
      onSnapshot: handleLockSnapshot,
    })
    lock = mgr
    tabId.value = mgr.tabId
    return mgr
  }

  function lockDiagnostics(): DraftLockDiagnostics {
    const d = lock?.diagnostics()
    return {
      tabId: tabId.value,
      lockState: lockState.value,
      lockMode: lockMode.value,
      lockReason: lockReason.value,
      heartbeatActive: d?.heartbeatActive ?? false,
      pollActive: d?.pollActive ?? false,
      channelOpen: d?.channelOpen ?? false,
      ownsLease: d?.ownsLease ?? false,
      holdsWebLock: d?.holdsWebLock ?? false,
      liveCoordinators: draftCoordinationLiveCount(),
      persistState: persistState.value,
      revision: writeRevision.value,
      draftKey: activeKey,
      savedAt: savedAt.value,
    }
  }

  function currentWriter(): boolean {
    return lock !== null && lock.isWriter() && lockState.value === 'held'
  }

  function markUnavailable(e: unknown): void {
    warning.value = `本地草稿暂存不可用：${draftStorageErrorHint(e)}。可继续编辑和保存；刷新或关闭页面前仍会弹出浏览器确认。`
    warningDismissed.value = false
    state.value = 'unavailable'
    persisted.value = false
    persistState.value = 'storage-error'
  }

  function dismissWarning(): void {
    warningDismissed.value = true
  }

  function dismissRestored(): void {
    if (state.value === 'restored') state.value = 'none'
  }

  function snapshotMatchesRecord(rec: JobDraftRecord): boolean {
    try {
      const cur = sanitizeJobDraft(host.getDraft())
      if (!cur) return false
      if (JSON.stringify(cur.draft) !== rec.bodySnapshot) return false
      const deps = host.getDeps()
      const recDeps = rec.depsSnapshot === null ? null : normalizeIds(rec.depsSnapshot)
      if (deps === null) return rec.depsSnapshot === null
      if (recDeps === null) return false
      return JSON.stringify(normalizeIds(deps)) === JSON.stringify(recDeps)
    } catch {
      return false
    }
  }

  function resetForLoad(): void {
    clearTimer()
    generation++
    pendingChanges = false
    changeSeq++
    knownRevision = 0
    writeRevision.value = 0
    writeLoop = null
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
    persistState.value = 'clean'
  }

  async function startOwnership(): Promise<void> {
    if (disposed) return
    const scope = host.scope.value
    const mgr = ensureManager(scope)
    await mgr.start()
  }

  async function takeoverOwnership(opts: { force: boolean }): Promise<{ ok: boolean; reason: string }> {
    if (disposed) return { ok: false, reason: 'disposed' }
    const scope = host.scope.value
    const mgr = ensureManager(scope)
    const res = await mgr.takeover({ force: opts.force })
    // 注意：接管成功后不在这里直接落盘旧表单——先由调用方 checkAfterLoad() 读取当前草稿与 revision，
    // 避免 blocked 标签页里残留的表单快照以旧 knownRevision 覆盖原编辑者的草稿。
    return res
  }

  async function resumeAfterRefresh(): Promise<void> {
    if (disposed) return
    await lock?.resumeAfterRefresh()
  }

  async function getStoredDraftBaseVersion(): Promise<string | null> {
    if (disposed) return null
    try {
      const scope = host.scope.value
      const raw = await getRawJobDraft(scope.draftKey)
      if (raw === undefined) return null
      const parsed = parseStoredDraft(raw, {
        draftKey: scope.draftKey,
        userScope: scope.userScope,
        now: Date.now(),
        ttlMs: readDraftTtlMs(),
      })
      return parsed.status === 'ok' ? parsed.record.baseServerVersion : null
    } catch {
      return null
    }
  }

  async function checkAfterLoad(): Promise<void> {
    if (disposed) return
    clearTimer()
    diagEvent('load', `start writer=${currentWriter()}`)
    const scopeAtRead = host.scope.value
    activeKey = scopeAtRead.draftKey
    // 非写入实例（blocked / stale / takeover / uncoordinated）不读取也不套用草稿，避免第二实例覆盖第一实例。
    if (!currentWriter()) {
      aligningRevision = false
      record.value = null
      persisted.value = false
      savedAt.value = null
      saveState.value = null
      ignoredCount.value = 0
      sensitiveIgnoredCount.value = 0
      state.value = 'none'
      persistState.value = 'clean'
      return
    }
    state.value = 'loading'
    try {
      const result = await readJobDraft(scopeAtRead.draftKey, {
        userScope: scopeAtRead.userScope,
        now: Date.now(),
        ttlMs: readDraftTtlMs(),
      })
      if (disposed) return
      if (host.scope.value.draftKey !== scopeAtRead.draftKey) {
        state.value = 'none'
        return
      }
      if (result.status === 'ok') {
        const rec = result.record
        diagEvent('load', `ok rev=${rec.revision}`)
        record.value = rec
        knownRevision = rec.revision
        writeRevision.value = rec.revision
        lock?.setRevision(rec.revision)
        persisted.value = true
        savedAt.value = rec.savedAt
        saveState.value = rec.saveState
        ignoredCount.value = result.ignoredFields.length
        sensitiveIgnoredCount.value = result.sensitiveFields.length
        state.value = isDraftConflict(rec, scopeAtRead, host.getServerVersion()) ? 'conflict' : 'available'
        persistState.value = 'clean'
      } else {
        record.value = null
        persisted.value = false
        savedAt.value = null
        saveState.value = null
        ignoredCount.value = 0
        sensitiveIgnoredCount.value = 0
        knownRevision = 0
        state.value = 'none'
        persistState.value = 'clean'
      }
    } catch (e) {
      if (!disposed) markUnavailable(e)
    } finally {
      aligningRevision = false
    }
  }

  function scheduleTimer(): void {
    if (disposed || suspendPersist) return
    diagEvent('timer', 'scheduled')
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void persistNow()
    }, readDraftDebounceMs())
  }

  async function waitForActiveWrite(): Promise<void> {
    const current = writeLoop
    if (!current) return
    try {
      await current
    } catch {
      /* loop never rejects; defensive */
    }
  }

  function buildRecordForWrite(scopeAtWrite: JobDraftScope, revision: number, saveStateOverride?: JobDraftSaveState): JobDraftRecord {
    return buildDraftRecord({
      scope: scopeAtWrite,
      draft: host.getDraft(),
      deps: host.getDeps(),
      baseServerVersion: host.getServerVersion(),
      baseCreatedAt: host.getServerCreatedAt(),
      saveState: saveStateOverride ?? draftSaveStateForEdit({ bodyDirty: host.isBodyDirty(), depsDirty: host.isDepsDirty() }),
      now: Date.now(),
      ttlMs: readDraftTtlMs(),
      revision,
      writerTabId: lock?.tabId ?? null,
    })
  }

  async function writeCurrentOnce(myGen: number, saveStateOverride?: JobDraftSaveState): Promise<boolean> {
    if (disposed || suspendPersist || myGen !== generation) return false
    if (aligningRevision) {
      pendingChanges = false
      return false
    }
    if (host.scope.value.draftKey !== activeKey) return false
    if (lockState.value !== 'held' || !lock) return false
    if (!saveStateOverride) {
      if (!host.canPersist()) return false
      if (!host.isDirty()) return false
    }
    const scopeAtWrite = host.scope.value
    const expected = knownRevision
    let rec: JobDraftRecord
    try {
      rec = buildRecordForWrite(scopeAtWrite, expected + 1, saveStateOverride)
    } catch (e) {
      markUnavailable(e)
      pendingChanges = false
      return false
    }
    const seqAtStart = changeSeq
    diagEvent('write', `start expected=${expected} rev=${expected + 1}`)
    persistState.value = 'saving-local'
    try {
      const saved = await putJobDraftIfRevision(rec, expected, lock.writeGuard() ?? undefined)
      if (disposed || myGen !== generation || host.scope.value.draftKey !== scopeAtWrite.draftKey) return false
      knownRevision = saved.revision
      writeRevision.value = saved.revision
      lock.setRevision(saved.revision)
      record.value = saved
      persisted.value = true
      savedAt.value = saved.savedAt
      saveState.value = saved.saveState
      if (warning.value !== '') {
        warning.value = ''
        warningDismissed.value = false
      }
      if (state.value === 'unavailable') state.value = restoredSession ? 'restored' : 'none'
      if (state.value === 'available' || state.value === 'conflict') state.value = 'none'
      if (saveStateOverride) {
        pendingChanges = false
        persistState.value = 'persisted'
      } else if (changeSeq === seqAtStart && snapshotMatchesRecord(saved)) {
        pendingChanges = false
        persistState.value = 'persisted'
      } else {
        pendingChanges = true
        persistState.value = 'dirty'
      }
      return true
    } catch (e) {
      if (disposed || myGen !== generation) return false
      if (e instanceof JobDraftOwnershipLostError) {
        warning.value = '本地草稿写入被中止：本页已失去编辑权（被其他标签页接管或租约过期）。当前修改尚未写入本机。'
        warningDismissed.value = false
        pendingChanges = true
        persistState.value = 'dirty'
        void lock.yieldOwnership('ownership-lost')
        return false
      }
      if (e instanceof JobDraftRevisionConflictError) {
        diagEvent('write', `revision-conflict expected=${e.expectedRevision} actual=${e.actualRevision}`)
        warning.value = '本地草稿已被其他编辑写入（revision 冲突），已停止保存旧内容；请刷新服务端版本，或在其他标签页退出后重新接管。'
        warningDismissed.value = false
        pendingChanges = false
        persistState.value = 'storage-error'
        void lock.yieldOwnership('revision-conflict')
        return false
      }
      pendingChanges = true
      markUnavailable(e)
      return false
    }
  }

  function runWriteLoop(saveStateOverride?: JobDraftSaveState): Promise<void> {
    if (writeLoop) {
      pendingChanges = true
      return writeLoop
    }
    const myGen = generation
    const box: { p: Promise<void> | null } = { p: null }
    const p = (async () => {
      let override = saveStateOverride
      try {
        while (myGen === generation && !disposed && !suspendPersist) {
          const ok = await writeCurrentOnce(myGen, override)
          if (!ok) break
          override = undefined
          if (!pendingChanges) break
        }
      } finally {
        if (writeLoop === box.p) writeLoop = null
        if (myGen === generation && !disposed && persistState.value === 'saving-local') {
          persistState.value = pendingChanges ? 'dirty' : persisted.value ? 'persisted' : 'clean'
        }
      }
    })()
    box.p = p
    writeLoop = p
    return p
  }

  async function persistNow(): Promise<void> {
    if (disposed || suspendPersist || aligningRevision) return
    if (host.scope.value.draftKey !== activeKey) return
    if (lockState.value !== 'held') return
    if (!host.canPersist()) return
    if (!host.isDirty()) return
    clearTimer()
    pendingChanges = true
    await runWriteLoop()
  }

  /** DRAFT-02：立即 flush（blur / 关闭 / 切换 / hidden / pagehide 等关键边界调用）。幂等，可等待落盘。 */
  async function flushDraft(): Promise<void> {
    if (disposed) return
    diagEvent('flush', `enter dirty=${host.isDirty()} lock=${lockState.value} can=${host.canPersist()}`)
    if (aligningRevision) return
    clearTimer()
    if (suspendPersist) return
    if (host.scope.value.draftKey !== activeKey) return
    if (lockState.value !== 'held' || !host.canPersist() || !host.isDirty()) {
      await waitForActiveWrite()
      return
    }
    pendingChanges = true
    await runWriteLoop()
  }

  /** 表单值变化（由 JobForm 的 watcher 调用）：脏 → 防抖写；恢复后改回与服务器一致 → 清理。 */
  function onFormChanged(): void {
    if (disposed || suspendPersist) return
    if (aligningRevision) return
    if (host.scope.value.draftKey !== activeKey) return
    if (!host.canPersist()) return
    if (host.isDirty()) {
      if (lockState.value !== 'held') {
        // 非写入实例：即使表单被程序化改动也不写 IDB、不标记本机已保存。
        diagEvent('form', `dirty-but-${lockState.value}`)
        clearTimer()
        return
      }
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
      if (state.value === 'restored' && record.value && snapshotMatchesRecord(record.value)) {
        pendingChanges = false
        persistState.value = 'persisted'
        clearTimer()
        return
      }
      changeSeq++
      pendingChanges = true
      diagEvent('form', 'dirty-held')
      if (persistState.value !== 'saving-local') persistState.value = 'dirty'
      scheduleTimer()
      return
    }
    // clean：已恢复 / 已收起但仍保留本地草稿时，用户把修改全部撤销回服务端值 → 没有可恢复差异，清掉草稿。
    // available / conflict 是待用户决定的已有草稿，即便当前表单 clean 也绝不能清。
    if ((state.value === 'restored' || state.value === 'none') && (persisted.value || persistState.value === 'storage-error')) {
      clearTimer()
      pendingChanges = false
      const key = host.scope.value.draftKey
      const myGen = generation
      void (async () => {
        await waitForActiveWrite()
        if (disposed || myGen !== generation) return
        try {
          await deleteJobDraft(key)
        } catch (e) {
          if (disposed) return
          warning.value = `本地草稿清理失败：${draftStorageErrorHint(e)}。可继续编辑，稍后重新打开时请选择「放弃草稿」。`
          warningDismissed.value = false
          return
        }
        if (disposed || myGen !== generation) return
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
        knownRevision = 0
        writeRevision.value = 0
        persistState.value = 'clean'
      })()
    } else if (state.value !== 'available' && state.value !== 'conflict' && persistState.value !== 'storage-error') {
      persistState.value = 'clean'
    }
  }

  async function restore(): Promise<void> {
    const rec = record.value
    if (!rec || (state.value !== 'available' && state.value !== 'conflict')) return
    if (lockState.value !== 'held') return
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
    pendingChanges = false
    changeSeq++
    if (host.isDirty()) {
      if (snapshotMatchesRecord(rec)) {
        persistState.value = 'persisted'
        pendingChanges = false
      } else {
        pendingChanges = true
        persistState.value = 'dirty'
        scheduleTimer()
      }
    } else if (!extra) {
      await discardInternal(false)
    } else {
      persistState.value = 'clean'
    }
  }

  async function discardInternal(revert: boolean): Promise<void> {
    clearTimer()
    const key = host.scope.value.draftKey
    const wasHeld = lockState.value === 'held'
    const myGen = ++generation
    pendingChanges = false
    suspendPersist = true
    await waitForActiveWrite()
    if (disposed || myGen !== generation) return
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
    if (disposed || myGen !== generation) return
    if (revert) host.revertToServer()
    knownRevision = 0
    writeRevision.value = 0
    persistState.value = delErr ? 'storage-error' : 'clean'
    if (delErr) {
      warning.value = `本地草稿删除失败：${draftStorageErrorHint(delErr)}。下次打开如再次提示，请再选择一次「放弃草稿」。`
      warningDismissed.value = false
      state.value = 'unavailable'
    } else {
      state.value = 'none'
      if (warning.value !== '') {
        warning.value = ''
        warningDismissed.value = false
      }
      if (wasHeld) lock?.notifyDiscarded()
    }
    suspendPersist = false
  }

  async function discard(): Promise<void> {
    if (state.value === 'loading') return
    await discardInternal(state.value === 'restored')
  }

  async function loadServer(): Promise<void> {
    if (state.value === 'loading') return
    await discardInternal(true)
  }

  async function discardForLeave(): Promise<void> {
    clearTimer()
    const key = host.scope.value.draftKey
    const wasHeld = lockState.value === 'held'
    generation++
    pendingChanges = false
    suspendPersist = true
    await waitForActiveWrite()
    record.value = null
    persisted.value = false
    savedAt.value = null
    saveState.value = null
    ignoredCount.value = 0
    sensitiveIgnoredCount.value = 0
    extraNotice.value = ''
    restoredSession = false
    state.value = 'none'
    persistState.value = 'clean'
    knownRevision = 0
    writeRevision.value = 0
    try {
      await deleteJobDraft(key)
    } catch {
      /* 离开时删除失败不阻塞导航；本地记录最多导致下次出现恢复提示，可再放弃 */
    }
    if (wasHeld) lock?.notifyDiscarded()
  }

  async function markSaveFailed(): Promise<void> {
    clearTimer()
    if (disposed) return
    if (host.scope.value.draftKey !== activeKey) return
    if (!host.isDirty()) return
    if (lockState.value !== 'held') return
    await waitForActiveWrite()
    if (disposed) return
    pendingChanges = true
    await runWriteLoop('save-failed')
  }

  async function handleBodySaved(input: BodySavedInput): Promise<void> {
    clearTimer()
    if (disposed) return
    await waitForActiveWrite()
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
    const lastRevision = knownRevision
    const myGen = ++generation
    pendingChanges = false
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
      if (disposed || myGen !== generation) return
      record.value = null
      persisted.value = false
      savedAt.value = null
      saveState.value = null
      ignoredCount.value = 0
      sensitiveIgnoredCount.value = 0
      extraNotice.value = ''
      restoredSession = false
      state.value = 'saved'
      persistState.value = 'clean'
      knownRevision = 0
      writeRevision.value = 0
      if (delFailed) {
        warning.value = `本地草稿清理失败：${draftStorageErrorHint(null)}。草稿已在本次会话中失效，刷新后如再次提示请选择「放弃草稿」。`
        warningDismissed.value = false
      } else if (warning.value !== '') {
        warning.value = ''
        warningDismissed.value = false
      }
      // 只有「完整成功且一定会离开编辑器」的保存才释放写入权并广播 saved。
      // 依赖读取失败被跳过（主体保存成功但留在页面等待重试）或试跑失败（保存并试跑，
      // 任务已保存但留在页面）时，decision 仍可能 clear 本地草稿，但用户还要继续编辑/重试；
      // 此时保持本页 lock held（或把新建/复制的新 key 重新拿到写入权），不能把表单变成只读。
      const completeSave = input.depsOk && !input.depsSkipped && !input.runFailed
      if (lock) {
        if (completeSave) {
          await lock.notifySaved(lastRevision)
          if (prevKey === newScope.draftKey) lock.setRevision(0)
        } else if (prevKey !== newScope.draftKey) {
          // 新建/复制保存成功但试跑失败：旧 key 通知并释放，再在新 job:<id> 上重新取得写入权。
          await lock.notifySaved(0)
          lock = null
          lockKeyBound = ''
          if (disposed || myGen !== generation) return
          const fresh = ensureManager(newScope)
          await fresh.start()
          if (disposed || myGen !== generation) return
        } else {
          // 同 key 的部分成功（依赖跳过/试跑失败）：继续持有锁；草稿已清空，revision 对齐到 0。
          lock.setRevision(0)
        }
      }
      return
    }

    // keep：主体已保存，但仍有未保存内容（依赖失败 / 依赖未读取且有待保留依赖 / 保存期间又有新修改）。
    const depsForDraft = input.depsSkipped ? pendingDepsSnapshot : host.getDeps()
    const bodyForDraft = input.bodyDirtyAfter ? host.getDraft() : draftFromJob(input.job)
    const sameKey = prevKey === newScope.draftKey
    const expected = sameKey ? knownRevision : 0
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
        revision: expected + 1,
        writerTabId: lock?.tabId ?? null,
      })
    } catch (e) {
      markUnavailable(e)
      return
    }
    persistState.value = 'saving-local'
    try {
      const saved = await putJobDraftIfRevision(rec, expected, sameKey ? (lock?.writeGuard() ?? undefined) : undefined)
      if (prevKey !== newScope.draftKey) {
        try {
          await deleteJobDraft(prevKey)
        } catch {
          /* 旧作用域记录清理尽力而为；下次按旧 key 若读到，base 版本不匹配会进入冲突提示，不会静默覆盖 */
        }
        // 新建 / 复制保存成功后迁移到 job:<id>：在旧 key 上通知并释放，再在新 key 上重新取得写入权。
        if (lock) {
          await lock.notifySaved(0)
          lock = null
          lockKeyBound = ''
        }
        if (disposed || myGen !== generation) return
        const fresh = ensureManager(newScope)
        await fresh.start()
        if (disposed || myGen !== generation) return
      }
      knownRevision = saved.revision
      writeRevision.value = saved.revision
      if (lock) lock.setRevision(saved.revision)
      record.value = saved
      persisted.value = true
      savedAt.value = saved.savedAt
      saveState.value = saved.saveState
      restoredSession = true
      pendingChanges = false
      persistState.value = 'persisted'
      state.value = 'restored'
      if (warning.value !== '') {
        warning.value = ''
        warningDismissed.value = false
      }
    } catch (e) {
      if (disposed || myGen !== generation) return
      markUnavailable(e)
      state.value = 'unavailable'
    }
  }

  async function handleDepsSavedOnly(): Promise<void> {
    clearTimer()
    if (disposed) return
    if (host.scope.value.draftKey !== activeKey) return
    await waitForActiveWrite()
    if (disposed) return
    if (host.isDirty()) {
      restoredSession = state.value === 'restored'
      pendingChanges = true
      await runWriteLoop()
      return
    }
    const lastRevision = knownRevision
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
      persistState.value = 'storage-error'
      warning.value = `本地草稿清理失败：${draftStorageErrorHint(e)}。下次打开如再次提示请选择「放弃草稿」。`
      warningDismissed.value = false
      return
    }
    if (disposed) return
    record.value = null
    persisted.value = false
    savedAt.value = null
    saveState.value = null
    ignoredCount.value = 0
    sensitiveIgnoredCount.value = 0
    extraNotice.value = ''
    restoredSession = false
    state.value = 'saved'
    persistState.value = 'clean'
    pendingChanges = false
    knownRevision = 0
    writeRevision.value = 0
    if (warning.value !== '') {
      warning.value = ''
      warningDismissed.value = false
    }
    if (lock) {
      await lock.notifySaved(lastRevision)
      lock.setRevision(0)
    }
  }

  function cleanup(): void {
    if (disposed) return
    disposed = true
    clearTimer()
    const mgr = lock
    lock = null
    const loop = writeLoop
    void (async () => {
      try {
        if (loop) await loop
      } catch {
        /* ignore */
      }
      try {
        await mgr?.dispose({ broadcast: true })
      } catch {
        /* ignore */
      }
    })()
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
    lockState,
    lockMode,
    lockReason,
    webLocksSupported,
    tabId,
    persistState,
    writeRevision,
    lockDiagnostics,
    startOwnership,
    takeoverOwnership,
    resumeAfterRefresh,
    getStoredDraftBaseVersion,
    flushDraft,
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
