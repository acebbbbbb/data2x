// JobForm 依赖加载 / 级联 / 字段映射 / 上游依赖状态机。
//
// 负责：
// - 连接与全部任务清单（上游依赖候选）加载；
// - 源 Schema、字段映射（按源连接+schema+表缓存，force 可刷新）、目标表对齐、行数；
// - 上游依赖显式状态机 idle|loading|loaded|error：只有加载成功才可编辑，失败/超时绝不把 [] 当「想清空」；
// - 依赖保存重试（只 PUT 依赖）与保存后的依赖 baseline 推进；
// - 已选表卡片的缓存失效（resetDataCaches / refreshDraftDerivedCaches）。
//
// 所有异步函数都检查 isDisposed()/序号，旧响应不得覆盖新请求，卸载后不再写状态。
import { computed, reactive, ref } from 'vue'
import { api, type ColumnMapRow, type Connection, type Job } from '../../api'
import { toast, toastError } from '../../lib/feedback'
import {
  matchColumns,
  normalizeIds,
  sameIdSet,
  type DepsLoadState,
  type JobDraft,
  type JobTableDraft,
} from '../../lib/jobs'
import { errMsg, mapKeyFor, tKey } from './jobFormUtils'

export interface ExistInfo {
  matched: number
  total: number
  missing: string[]
  error?: string
}

export interface JobsSourceOption {
  id: number
  name: string
}

export interface UseJobDependenciesOptions {
  draft: JobDraft
  /** 当前服务端任务（props.job 或刷新后的 serverJob）；新建/复制为 null。 */
  getSourceJob: () => Job | null
  /** 当前编辑会话任务 id（保存新建后为 savedJobId）。 */
  getEffectiveJobId: () => number | null
  /** 上游依赖候选要排除的自身任务 id。 */
  getSelfJobId: () => number | null
  isDisposed: () => boolean
  isFormLocked: () => boolean
  isBusy: () => boolean
  isLoading: () => boolean
  /** 仅保存依赖时若还没有任务 id：回到完整保存流程（与原 retrySaveDeps 相同）。 */
  onNeedCreate: () => void
  /** 依赖单独保存成功后推进草稿收尾（原 handleDraftDepsSavedOnly）。 */
  onDepsSavedOnly: () => Promise<void>
}

export type JobDependenciesController = ReturnType<typeof useJobDependencies>

const DEPS_LOAD_TIMEOUT_MS = 10000

export function useJobDependencies(opts: UseJobDependenciesOptions) {
  const { draft } = opts

  // ── 连接 / 上游候选 ──────────────────────────────────────────────────────────
  const conns = ref<Connection[]>([])
  const connsErr = ref('')
  const allJobs = ref<Job[]>([])
  const allJobsErr = ref('')
  const sourceConns = computed(() => conns.value.filter((c) => c.kind !== 'doris'))
  const targetConns = computed(() => conns.value.filter((c) => c.kind === 'doris'))
  const sourceConn = computed(() => conns.value.find((c) => c.id === draft.source_conn_id) || null)
  const targetConn = computed(() => conns.value.find((c) => c.id === draft.target_conn_id) || null)
  const sourceKindUpper = computed(() => String(sourceConn.value?.kind || '').toUpperCase())
  const isHana = computed(() => sourceConn.value?.kind === 'hana')
  const jobOptions = computed<Job[]>(() => {
    const selfId = opts.getSelfJobId() ?? 0
    return allJobs.value.filter((j) => j.id !== selfId).slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  })

  async function loadConnectionsAndJobs(): Promise<void> {
    connsErr.value = ''
    allJobsErr.value = ''
    try {
      const list = await api.conns.list()
      if (opts.isDisposed()) return
      conns.value = list
    } catch (e) {
      connsErr.value = errMsg(e)
      throw new Error(`读取连接列表失败：${errMsg(e)}`, { cause: e })
    }
    try {
      const list = await api.jobs.list()
      if (opts.isDisposed()) return
      allJobs.value = list
    } catch (e) {
      if (opts.isDisposed()) return
      allJobs.value = []
      allJobsErr.value = `读取任务清单失败，暂时无法选择上游依赖：${errMsg(e)}`
    }
  }

  // ── 源 Schema ────────────────────────────────────────────────────────────────
  const sourceSchema = ref('')
  const schemas = ref<string[]>([])
  const schemasLoading = ref(false)
  const schemasError = ref('')
  let schemasSeq = 0

  async function loadSchemas(): Promise<void> {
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
      if (opts.isDisposed() || my !== schemasSeq) return
      schemas.value = Array.isArray(list) ? list : []
    } catch (e) {
      if (opts.isDisposed() || my !== schemasSeq) return
      schemas.value = []
      schemasError.value = errMsg(e)
    } finally {
      if (my === schemasSeq) schemasLoading.value = false
    }
  }

  // ── 字段映射 / 目标表对齐 / 行数缓存 ──────────────────────────────────────────
  const maps = reactive<Record<string, ColumnMapRow[]>>({})
  const mapBusy = reactive<Record<string, boolean>>({})
  const mapErrs = reactive<Record<string, string>>({})
  const expanded = reactive<Record<string, boolean>>({})
  const exists = reactive<Record<string, ExistInfo>>({})
  const rowCounts = reactive<Record<string, number | null | undefined>>({})
  const rowBusy = new Set<string>()
  /** 每个字段映射 key 的在途请求序号：resetDataCaches 后旧请求不得写缓存或清掉新请求的 busy。 */
  const mapSeq: Record<string, number> = {}
  /** 每张表的「写入已有表」对齐请求序号：同一表 key 单调递增，旧响应不得覆盖新目标配置。 */
  const applySeq: Record<string, number> = {}

  function mapKey(t: JobTableDraft): string {
    return mapKeyFor(draft.source_conn_id, t)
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

  function resetDataCaches() {
    // 已有表对齐 / 字段映射的在途响应一律作废：推进序号，使旧请求的 finally 不再清 busy。
    for (const k of Object.keys(mapSeq)) mapSeq[k]++
    for (const k of Object.keys(applySeq)) applySeq[k]++
    for (const k of Object.keys(maps)) delete maps[k]
    for (const k of Object.keys(mapBusy)) delete mapBusy[k]
    for (const k of Object.keys(mapErrs)) delete mapErrs[k]
    for (const k of Object.keys(expanded)) delete expanded[k]
    for (const k of Object.keys(exists)) delete exists[k]
    for (const k of Object.keys(rowCounts)) delete rowCounts[k]
    rowBusy.clear()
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

  async function loadMap(t: JobTableDraft, force = false): Promise<ColumnMapRow[]> {
    const key = mapKey(t)
    const connId = draft.source_conn_id
    if (!connId || !t.source_table) return []
    if (!force && (maps[key]?.length || 0) > 0) return maps[key]
    if (mapBusy[key]) return maps[key] || []
    const my = (mapSeq[key] || 0) + 1
    mapSeq[key] = my
    mapBusy[key] = true
    delete mapErrs[key]
    try {
      const r = await api.jobs.columnMap(connId, t.source_schema, t.source_table)
      if (opts.isDisposed() || mapSeq[key] !== my) return maps[key] || []
      maps[key] = r.columns || []
      return maps[key]
    } catch (e) {
      if (!opts.isDisposed() && mapSeq[key] === my) mapErrs[key] = errMsg(e)
      return maps[key] || []
    } finally {
      // 只有当前请求仍是该 key 的最新请求时才清 busy；resetDataCaches/新请求之后旧请求不得误清。
      if (mapSeq[key] === my) mapBusy[key] = false
    }
  }

  /** 已有表：按列名（不区分大小写）把源列对齐到目标表列；对不上的源列跳过并明说。 */
  async function applyExisting(t: JobTableDraft) {
    const key = tKey(t)
    const my = (applySeq[key] || 0) + 1
    applySeq[key] = my
    // 一次性快照本次对齐依赖的全部上下文：后续 await 返回后若序号或上下文任一项变化，本次结果作废。
    // （旧实现只在入口快照了 tt，connId/db 在 await 后才读，会把旧请求拼到新目标配置上。）
    const targetConnId = draft.target_conn_id
    const targetDb = draft.target_db.trim()
    const tt = t.target_table.trim()
    const sourceConnId = draft.source_conn_id
    const sourceKey = mapKeyFor(sourceConnId, t)
    const isStale = (): boolean =>
      opts.isDisposed() ||
      applySeq[key] !== my ||
      draft.target_conn_id !== targetConnId ||
      draft.target_db.trim() !== targetDb ||
      draft.source_conn_id !== sourceConnId ||
      t.target_table.trim() !== tt ||
      mapKeyFor(draft.source_conn_id, t) !== sourceKey
    if (!tt) {
      t.columns = []
      t.all_columns = false
      delete exists[key]
      return
    }
    if (!targetConnId || !targetDb) {
      exists[key] = { matched: 0, total: 0, missing: [], error: '先选择目标连接与目标库，才能对齐目标表字段' }
      return
    }
    const cachedRows = maps[sourceKey]
    const rows = cachedRows?.length ? cachedRows : await loadMap(t)
    if (isStale()) return
    if (!rows.length) {
      exists[key] = { matched: 0, total: t.columns.length, missing: [], error: '源表字段没有读到，无法自动对齐；请点「刷新字段」重试' }
      return
    }
    try {
      const tgt = await api.conns.columns(targetConnId, targetDb, tt)
      if (isStale()) return
      const { mapped, missing } = matchColumns(rows, tgt)
      t.columns = mapped
      t.all_columns = false
      exists[key] = { matched: mapped.length, total: rows.length, missing }
    } catch (e) {
      if (isStale()) return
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
      if (opts.isDisposed()) return
      const hit = (page.items || []).find((x) => x.name.toLowerCase() === t.source_table.toLowerCase())
      rowCounts[key] = hit ? hit.rows ?? null : null
    } catch {
      if (!opts.isDisposed()) rowCounts[key] = null
    } finally {
      rowBusy.delete(key)
    }
  }

  // ── 上游依赖状态机（P1-03） ──────────────────────────────────────────────────
  const upstreamIds = ref<number[]>([])
  /** 上游依赖读取状态机（P1-03）。 */
  const depsState = ref<DepsLoadState>('idle')
  /** 依赖 baseline：最近一次成功 GET / PUT 的服务端依赖集合；未成功读取前为 null（未知，不等于空）。 */
  const depsBaseline = ref<number[] | null>(null)
  const depsErr = ref('')
  const depsSaveErr = ref('')
  const depsSaving = ref(false)
  const depsLoading = computed(() => depsState.value === 'loading')
  /** 任务主体已保存，但上游依赖未保存 / 未读取成功的持久提示（不自动消失）。 */
  const saveNotice = ref('')
  let depsSeq = 0

  /** 初始化 / 重新加载前：作废旧依赖读取与旧 schema 请求，把依赖状态机复位为 idle。 */
  function resetForInit() {
    depsSeq++
    depsState.value = 'idle'
    depsBaseline.value = null
    upstreamIds.value = []
  }

  /** 卸载时：让仍在途的 schema / 依赖响应全部因序号不匹配而丢弃。 */
  function cancelPendingLoads() {
    schemasSeq++
    depsSeq++
  }

  /**
   * 读取上游依赖：
   * - 新建 / 复制：从 loaded + 空依赖开始（不复制原任务的依赖）；
   * - 编辑旧任务：只有 GET 成功才进入 loaded 并设置 baseline；失败/超时进入 error，保留 upstreamIds（不拿 [] 当“想清空”）。
   * 注意：finally 绝不无条件置 loaded；只有成功分支才 loaded。
   */
  async function loadDeps(): Promise<void> {
    const my = ++depsSeq
    const job = opts.getSourceJob()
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
      if (opts.isDisposed() || my !== depsSeq) return
      const ids = normalizeIds((d?.upstream || []).map((u) => Number(u?.id)))
      upstreamIds.value = ids
      depsBaseline.value = [...ids]
      depsState.value = 'loaded'
      // 读取重试成功后，之前“依赖未读取/未保存”的跳过提示不再需要；若仍有依赖 PUT 错误则保留
      if (saveNotice.value.startsWith('任务主体已保存，但上游依赖') && !depsSaveErr.value) saveNotice.value = ''
      depsErr.value = ''
    } catch (e) {
      if (opts.isDisposed() || my !== depsSeq) return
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
    if (opts.isBusy() || opts.isLoading() || depsState.value === 'loading') return
    void loadDeps()
  }

  /**
   * 仅重试保存上游依赖（不重存任务主体）。
   * 只有依赖读取成功（loaded）且任务已有 id 时可用；成功后才推进 depsBaseline，失败则保持 dirty + 持久错误。
   */
  async function retrySaveDeps() {
    if (opts.isBusy() || opts.isLoading() || depsState.value !== 'loaded') return
    const id = opts.getEffectiveJobId()
    if (id == null) {
      opts.onNeedCreate()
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
      if (opts.isDisposed() || my !== depsSeq) return
      depsBaseline.value = [...target]
      depsSaveErr.value = ''
      if (depsState.value === 'loaded' && sameIdSet(upstreamIds.value, target)) {
        // 当前依赖与本次保存一致 → dirty 清除；若用户在保存期间又改了依赖（正常情况下被锁定），则仍保持 dirty
        saveNotice.value = ''
      }
      toast('上游依赖已保存', 'success')
      depsSavedOk = true
    } catch (e) {
      if (opts.isDisposed() || my !== depsSeq) return
      const m = errMsg(e)
      depsSaveErr.value = `上游依赖保存失败：${m}`
      saveNotice.value = `任务主体已保存，但上游依赖仍未保存：${m}。可点「重试保存依赖」单独重试，不需要重新保存整个任务。`
      toastError(e, '上游依赖保存失败，请重试')
    } finally {
      if (my === depsSeq) depsSaving.value = false
    }
    // 依赖单独保存成功：若主体也已无未保存内容 → 完整收尾清理草稿；否则按新依赖基线刷新草稿。
    if (depsSavedOk && !opts.isDisposed()) await opts.onDepsSavedOnly()
  }

  function toggleUpstream(id: number, ev?: Event) {
    if (opts.isFormLocked() || depsState.value !== 'loaded') {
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

  return {
    conns,
    connsErr,
    allJobs,
    allJobsErr,
    sourceConns,
    targetConns,
    sourceConn,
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
    maps,
    mapBusy,
    mapErrs,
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
  }
}
