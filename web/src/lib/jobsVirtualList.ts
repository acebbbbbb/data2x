/**
 * Round 5 JOBS-VIRTUAL：Jobs 任务组级扁平虚拟行 + 查询会话级增量 accumulator + 几何/锚点内核。
 *
 * 纯 TS、无 DOM 依赖，可单测；与 Runs 的 `lib/virtualList.ts` 完全独立（Runs 由 perf-trace 负责）。
 *
 * 设计要点：
 * - entries（服务端组级条目）只作为会话级 accumulator 的输入：首页/新查询 reset 后构建；
 *   cursor append 只遍历本页 incoming items（不扫描已有 entries/rows，existingScanned=0），
 *   纯新增时只 append 行（O(new rows)），同 entry key 的字段更新原地替换 job 引用（不丢最新字段、
 *   不新增重复行）；同 job id 跨角色冲突跳过/丢弃并计数（诊断 details 限长）。
 * - 行类型：group-header（`g:<parentId>`）/ group-child（`k:<parentId>:<childId>`）/ loose-job（`j:<jobId>`）。
 *   500 子任务的大组 = 1 header + 500 child 行，由虚拟窗口决定实际渲染数量。
 * - 几何：keys/types/estimates/heights/offsets + measured Map；appendRows 仅延长 offsets；
 *   applyHeightsWithAnchor 用锚点行 key+相对偏移补偿 scrollTop，仅从最小变化下标重算 offsets；
 *   range/visibleRange 用 offsets 二分 O(log n)。
 * - 内存：Map/Set/rows 只引用已加载 job 对象；appendHistory/conflictDetails 限长；
 *   measured 由 clearMeasured/prune 在查询重置/全量替换时清理，append 保留。
 */
import type { Job } from '../api'
import type { JobsGroupServerEntry } from './jobsGroupsCursor'

export type JobVirtualRowKind = 'group-header' | 'group-child' | 'loose-job'

export interface JobVirtualRow {
  /** 稳定行 key：g:<parentId> / k:<parentId>:<childId> / j:<jobId> */
  key: string
  kind: JobVirtualRowKind
  job: Job
  /** group-header：该组当前可见 kids（与 accumulator childrenByParent 同一数组引用） */
  kids?: Job[]
  /** group-child / group-header 的父任务 id */
  parentJobId?: number
  parentName?: string
  /** group-header：该组 kid 数；group-child：所在组 kid 数 */
  kidCount?: number
  /** group-child：在组内 0-based 序号 */
  childIndex?: number
  isFirstChild?: boolean
  isLastChild?: boolean
}

export type JobOwnerRole = 'group-parent' | 'group-child' | 'loose'

export interface JobsConflictDetail {
  kind: 'entry-role-conflict' | 'kid-role-conflict' | 'duplicate-kid' | 'empty-group'
  jobId: number
  incoming: JobOwnerRole
  existing?: JobOwnerRole
  entryKey?: string
  existingEntryKey?: string
}

export interface JobAppendStats {
  seq: number
  itemsProcessed: number
  addedEntries: number
  updatedEntries: number
  skippedEntries: number
  conflicts: number
  droppedKids: number
  addedRows: number
  updatedRows: number
  structuralChanges: number
  /** 正常 append 为 0；仅结构异常重建时 = 重建扫描的已有 entries 数 */
  existingScanned: number
  /** Map/Set 写入次数（entry/jobOwner/jobById/children/sourceCounts/rowByKey） */
  mapWrites: number
  durationMs: number
}

interface JobAppendStatsBuilder {
  itemsProcessed: number
  addedEntries: number
  updatedEntries: number
  skippedEntries: number
  conflicts: number
  droppedKids: number
  addedRows: number
  updatedRows: number
  structuralChanges: number
  existingScanned: number
}

export interface JobsAccumulatorSnapshot {
  entryCount: number
  rowCount: number
  jobCount: number
  sourceCount: number
  kindCounts: { groupHeader: number; groupChild: number; looseJob: number }
  totalAddedEntries: number
  totalUpdatedEntries: number
  totalSkippedEntries: number
  totalConflicts: number
  totalDroppedKids: number
  totalStructuralChanges: number
  lastAppend: JobAppendStats | null
  appendHistory: JobAppendStats[]
  conflictDetails: JobsConflictDetail[]
}

const APPEND_HISTORY_LIMIT = 64
const CONFLICT_DETAIL_LIMIT = 32

function clockNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

export function jobsGroupHeaderKey(parentId: number): string {
  return `g:${parentId}`
}
export function jobsGroupChildKey(parentId: number, childId: number): string {
  return `k:${parentId}:${childId}`
}
export function jobsLooseRowKey(jobId: number): string {
  return `j:${jobId}`
}

export interface JobsAppendOutcome {
  /** 追加模式下为新行开始下标；全量重建/结构变化时为 null（调用方应重置虚拟几何与滚动）。 */
  appendFrom: number | null
  stats: JobAppendStats
}

export class JobsListAccumulator {
  private readonly entries: JobsGroupServerEntry[] = []
  private readonly rows: JobVirtualRow[] = []
  private readonly entryByKey = new Map<string, JobsGroupServerEntry>()
  private readonly entryIndexByKey = new Map<string, number>()
  private readonly rowByKey = new Map<string, JobVirtualRow>()
  private readonly jobOwner = new Map<number, { entryKey: string; role: JobOwnerRole }>()
  private readonly jobById = new Map<number, Job>()
  private readonly childrenByParent = new Map<number, Job[]>()
  private readonly sourceCounts = new Map<number, number>()
  private appendSeq = 0
  private writeCount = 0
  private totalAddedEntries = 0
  private totalUpdatedEntries = 0
  private totalSkippedEntries = 0
  private totalConflicts = 0
  private totalDroppedKids = 0
  private totalStructuralChanges = 0
  private appendHistory: JobAppendStats[] = []
  private lastAppend: JobAppendStats | null = null
  private readonly conflictDetails: JobsConflictDetail[] = []

  /* ------------------------------ 只读访问 ------------------------------ */

  /** 已加载 entries 的活数组（reset 时原地清空；调用方勿修改）。 */
  getEntries(): JobsGroupServerEntry[] {
    return this.entries
  }
  /** 已加载扁平虚拟行的活数组（append 时原地追加；reset 时原地清空；调用方勿修改）。 */
  getRows(): JobVirtualRow[] {
    return this.rows
  }
  getEntryCount(): number {
    return this.entries.length
  }
  getRowCount(): number {
    return this.rows.length
  }
  getJobById(): Map<number, Job> {
    return this.jobById
  }
  getChildrenByParent(): Map<number, Job[]> {
    return this.childrenByParent
  }
  getSourceIds(): number[] {
    const ids: number[] = []
    for (const [id, n] of this.sourceCounts) if (n > 0) ids.push(id)
    return ids
  }
  getJob(id: number): Job | undefined {
    return this.jobById.get(id)
  }
  hasJob(id: number): boolean {
    return this.jobById.has(id)
  }
  getRow(key: string): JobVirtualRow | undefined {
    return this.rowByKey.get(key)
  }

  getSnapshot(): JobsAccumulatorSnapshot {
    let groupHeader = 0
    let groupChild = 0
    let looseJob = 0
    for (const r of this.rows) {
      if (r.kind === 'group-header') groupHeader += 1
      else if (r.kind === 'group-child') groupChild += 1
      else looseJob += 1
    }
    return {
      entryCount: this.entries.length,
      rowCount: this.rows.length,
      jobCount: this.jobById.size,
      sourceCount: this.sourceCounts.size,
      kindCounts: { groupHeader, groupChild, looseJob },
      totalAddedEntries: this.totalAddedEntries,
      totalUpdatedEntries: this.totalUpdatedEntries,
      totalSkippedEntries: this.totalSkippedEntries,
      totalConflicts: this.totalConflicts,
      totalDroppedKids: this.totalDroppedKids,
      totalStructuralChanges: this.totalStructuralChanges,
      lastAppend: this.lastAppend ? { ...this.lastAppend } : null,
      appendHistory: this.appendHistory.map((s) => ({ ...s })),
      conflictDetails: this.conflictDetails.map((d) => ({ ...d })),
    }
  }

  /* ------------------------------ Map 写入辅助 ------------------------------ */

  private touch(): void {
    this.writeCount += 1
  }
  private addSource(id: number): void {
    const n = this.sourceCounts.get(id) ?? 0
    this.sourceCounts.set(id, n + 1)
    this.touch()
  }
  private removeSource(id: number): void {
    const n = this.sourceCounts.get(id) ?? 0
    if (n <= 1) this.sourceCounts.delete(id)
    else this.sourceCounts.set(id, n - 1)
    this.touch()
  }
  private addJobOwner(id: number, entryKey: string, role: JobOwnerRole): void {
    this.jobOwner.set(id, { entryKey, role })
    this.touch()
  }
  private setJob(id: number, job: Job): void {
    this.jobById.set(id, job)
    this.touch()
  }
  private noteConflict(detail: JobsConflictDetail): void {
    this.totalConflicts += 1
    if (this.conflictDetails.length < CONFLICT_DETAIL_LIMIT) this.conflictDetails.push(detail)
  }

  reset(): void {
    this.entries.length = 0
    this.rows.length = 0
    this.entryByKey.clear()
    this.entryIndexByKey.clear()
    this.rowByKey.clear()
    this.jobOwner.clear()
    this.jobById.clear()
    this.childrenByParent.clear()
    this.sourceCounts.clear()
    this.appendSeq = 0
    this.writeCount = 0
    this.totalAddedEntries = 0
    this.totalUpdatedEntries = 0
    this.totalSkippedEntries = 0
    this.totalConflicts = 0
    this.totalDroppedKids = 0
    this.totalStructuralChanges = 0
    this.appendHistory = []
    this.lastAppend = null
    this.conflictDetails.length = 0
  }

  private rebuildAllRows(): void {
    this.rows.length = 0
    this.rowByKey.clear()
    this.entryByKey.clear()
    this.entryIndexByKey.clear()
    this.jobOwner.clear()
    this.jobById.clear()
    this.childrenByParent.clear()
    this.sourceCounts.clear()
    for (let ei = 0; ei < this.entries.length; ei += 1) {
      const entry = this.entries[ei]
      if (entry.kind === 'group') {
        const parent = entry.job
        const entryKey = jobsGroupHeaderKey(parent.id)
        this.entries[ei] = entry
        this.entryByKey.set(entryKey, entry)
        this.entryIndexByKey.set(entryKey, ei)
        this.touch()
        this.addJobOwner(parent.id, entryKey, 'group-parent')
        this.setJob(parent.id, parent)
        this.addSource(parent.source_conn_id)
        const kids = entry.kids
        this.childrenByParent.set(parent.id, kids)
        this.touch()
        this.pushRow({ key: entryKey, kind: 'group-header', job: parent, kids, parentJobId: parent.id, parentName: parent.name, kidCount: kids.length })
        for (let ki = 0; ki < kids.length; ki += 1) {
          const kid = kids[ki]
          const kidKey = jobsGroupChildKey(parent.id, kid.id)
          this.addJobOwner(kid.id, entryKey, 'group-child')
          this.setJob(kid.id, kid)
          this.addSource(kid.source_conn_id)
          this.pushRow({
            key: kidKey,
            kind: 'group-child',
            job: kid,
            parentJobId: parent.id,
            parentName: parent.name,
            kidCount: kids.length,
            childIndex: ki,
            isFirstChild: ki === 0,
            isLastChild: ki === kids.length - 1,
          })
        }
      } else {
        const job = entry.job
        const entryKey = jobsLooseRowKey(job.id)
        this.entryByKey.set(entryKey, entry)
        this.entryIndexByKey.set(entryKey, ei)
        this.touch()
        this.addJobOwner(job.id, entryKey, 'loose')
        this.setJob(job.id, job)
        this.addSource(job.source_conn_id)
        this.pushRow({ key: entryKey, kind: 'loose-job', job })
      }
    }
  }

  private pushRow(row: JobVirtualRow): void {
    this.rows.push(row)
    this.rowByKey.set(row.key, row)
    this.touch()
  }

  /* ------------------------------ 字段更新 ------------------------------ */

  private updateLooseEntry(existing: JobsGroupServerEntry, incoming: Job, stats: JobAppendStatsBuilder): void {
    if (existing.kind !== 'job') return
    const entryKey = jobsLooseRowKey(existing.job.id)
    const old = existing.job
    existing.job = incoming
    const idx = this.entryIndexByKey.get(entryKey)
    if (idx !== undefined) this.entries[idx] = existing
    const row = this.rowByKey.get(entryKey)
    if (row) row.job = incoming
    this.setJob(incoming.id, incoming)
    if (old.source_conn_id !== incoming.source_conn_id) {
      this.removeSource(old.source_conn_id)
      this.addSource(incoming.source_conn_id)
    }
    stats.updatedEntries += 1
    stats.updatedRows += 1
  }

  /**
   * 已存在 group（同 entry key）：按 kid id 原地更新字段；不丢弃已有 kids；
   * 若 incoming 多出未知 kid（结构变化）→ 返回 true，由调用方全量重建 rows（罕见异常路径）。
   */
  private updateExistingGroup(existing: JobsGroupServerEntry, incoming: JobsGroupServerEntry, stats: JobAppendStatsBuilder): boolean {
    if (existing.kind !== 'group' || incoming.kind !== 'group') return false
    const parentId = existing.job.id
    const entryKey = jobsGroupHeaderKey(parentId)
    let structural = false
    const kids = existing.kids.slice()
    const kidIndexById = new Map<number, number>()
    for (let i = 0; i < kids.length; i += 1) kidIndexById.set(kids[i].id, i)
    for (const inKid of incoming.kids) {
      const at = kidIndexById.get(inKid.id)
      if (at !== undefined) {
        const oldKid = kids[at]
        kids[at] = inKid
        const kidKey = jobsGroupChildKey(parentId, inKid.id)
        const row = this.rowByKey.get(kidKey)
        if (row) row.job = inKid
        this.setJob(inKid.id, inKid)
        if (oldKid.source_conn_id !== inKid.source_conn_id) {
          this.removeSource(oldKid.source_conn_id)
          this.addSource(inKid.source_conn_id)
        }
        stats.updatedRows += 1
        continue
      }
      const owner = this.jobOwner.get(inKid.id)
      if (owner) {
        // 同一 job id 已在别处（或同组但索引不一致）：丢弃并诊断
        stats.droppedKids += 1
        this.totalDroppedKids += 1
        this.noteConflict({
          kind: 'kid-role-conflict',
          jobId: inKid.id,
          incoming: 'group-child',
          existing: owner.role,
          entryKey,
          existingEntryKey: owner.entryKey,
        })
        stats.conflicts += 1
        continue
      }
      // 已存在 group 的新 kid：保持 entries/owner 一致，然后整表重建 rows（罕见）。
      kids.push(inKid)
      kidIndexById.set(inKid.id, kids.length - 1)
      this.addJobOwner(inKid.id, entryKey, 'group-child')
      this.setJob(inKid.id, inKid)
      this.addSource(inKid.source_conn_id)
      structural = true
      stats.structuralChanges += 1
    }
    const oldParent = existing.job
    existing.job = incoming.job
    existing.kids = kids
    const idx = this.entryIndexByKey.get(entryKey)
    if (idx !== undefined) this.entries[idx] = existing
    const header = this.rowByKey.get(entryKey)
    if (header) {
      header.job = incoming.job
      header.kids = kids
      header.kidCount = kids.length
    }
    this.childrenByParent.set(parentId, kids)
    this.touch()
    this.setJob(parentId, incoming.job)
    if (oldParent.source_conn_id !== incoming.job.source_conn_id) {
      this.removeSource(oldParent.source_conn_id)
      this.addSource(incoming.job.source_conn_id)
    }
    stats.updatedEntries += 1
    stats.updatedRows += 1
    return structural
  }

  /* ------------------------------ append ------------------------------ */

  append(items: readonly JobsGroupServerEntry[]): JobsAppendOutcome {
    const started = clockNow()
    const seq = ++this.appendSeq
    const beforeRowCount = this.rows.length
    const w0 = this.writeCount
    let structural = false

    const stats: JobAppendStatsBuilder = {
      itemsProcessed: 0,
      addedEntries: 0,
      updatedEntries: 0,
      skippedEntries: 0,
      conflicts: 0,
      droppedKids: 0,
      addedRows: 0,
      updatedRows: 0,
      structuralChanges: 0,
      existingScanned: 0,
    }

    const addNewLoose = (job: Job): boolean => {
      const entryKey = jobsLooseRowKey(job.id)
      const owner = this.jobOwner.get(job.id)
      if (owner) {
        stats.skippedEntries += 1
        stats.conflicts += 1
        this.noteConflict({
          kind: 'entry-role-conflict',
          jobId: job.id,
          incoming: 'loose',
          existing: owner.role,
          entryKey,
          existingEntryKey: owner.entryKey,
        })
        return false
      }
      const entry: JobsGroupServerEntry = { kind: 'job', job }
      this.entryIndexByKey.set(entryKey, this.entries.length)
      this.entryByKey.set(entryKey, entry)
      this.entries.push(entry)
      this.touch()
      this.addJobOwner(job.id, entryKey, 'loose')
      this.setJob(job.id, job)
      this.addSource(job.source_conn_id)
      this.pushRow({ key: entryKey, kind: 'loose-job', job })
      stats.addedEntries += 1
      stats.addedRows += 1
      return true
    }

    const addNewGroup = (parent: Job, incomingKids: readonly Job[]): boolean => {
      const entryKey = jobsGroupHeaderKey(parent.id)
      const parentOwner = this.jobOwner.get(parent.id)
      if (parentOwner) {
        stats.skippedEntries += 1
        stats.conflicts += 1
        this.noteConflict({
          kind: 'entry-role-conflict',
          jobId: parent.id,
          incoming: 'group-parent',
          existing: parentOwner.role,
          entryKey,
          existingEntryKey: parentOwner.entryKey,
        })
        return false
      }
      const seenIncoming = new Set<number>()
      const kept: Job[] = []
      for (const kid of incomingKids) {
        if (kid.id === parent.id) {
          // 同一 job id 同时当父任务与子任务：冲突，丢弃该 kid，不覆盖父任务 owner。
          stats.droppedKids += 1
          stats.conflicts += 1
          this.totalDroppedKids += 1
          this.noteConflict({
            kind: 'kid-role-conflict',
            jobId: kid.id,
            incoming: 'group-child',
            existing: 'group-parent',
            entryKey,
            existingEntryKey: entryKey,
          })
          continue
        }
        if (seenIncoming.has(kid.id)) {
          stats.droppedKids += 1
          stats.conflicts += 1
          this.totalDroppedKids += 1
          this.noteConflict({ kind: 'duplicate-kid', jobId: kid.id, incoming: 'group-child', entryKey })
          continue
        }
        seenIncoming.add(kid.id)
        const owner = this.jobOwner.get(kid.id)
        if (owner) {
          stats.droppedKids += 1
          stats.conflicts += 1
          this.totalDroppedKids += 1
          this.noteConflict({
            kind: 'kid-role-conflict',
            jobId: kid.id,
            incoming: 'group-child',
            existing: owner.role,
            entryKey,
            existingEntryKey: owner.entryKey,
          })
          continue
        }
        kept.push(kid)
      }
      if (kept.length === 0) {
        this.noteConflict({ kind: 'empty-group', jobId: parent.id, incoming: 'group-parent', entryKey })
        stats.skippedEntries += 1
        return false
      }
      const entry: JobsGroupServerEntry = { kind: 'group', job: parent, kids: kept }
      this.entryIndexByKey.set(entryKey, this.entries.length)
      this.entryByKey.set(entryKey, entry)
      this.entries.push(entry)
      this.touch()
      this.addJobOwner(parent.id, entryKey, 'group-parent')
      this.setJob(parent.id, parent)
      this.addSource(parent.source_conn_id)
      this.childrenByParent.set(parent.id, kept)
      this.touch()
      this.pushRow({ key: entryKey, kind: 'group-header', job: parent, kids: kept, parentJobId: parent.id, parentName: parent.name, kidCount: kept.length })
      stats.addedEntries += 1
      stats.addedRows += 1
      for (let ki = 0; ki < kept.length; ki += 1) {
        const kid = kept[ki]
        const kidKey = jobsGroupChildKey(parent.id, kid.id)
        this.addJobOwner(kid.id, entryKey, 'group-child')
        this.setJob(kid.id, kid)
        this.addSource(kid.source_conn_id)
        this.pushRow({
          key: kidKey,
          kind: 'group-child',
          job: kid,
          parentJobId: parent.id,
          parentName: parent.name,
          kidCount: kept.length,
          childIndex: ki,
          isFirstChild: ki === 0,
          isLastChild: ki === kept.length - 1,
        })
        stats.addedRows += 1
      }
      return true
    }

    for (const item of items) {
      stats.itemsProcessed += 1
      if (!item || !item.job || typeof item.job.id !== 'number') {
        stats.skippedEntries += 1
        continue
      }
      if (item.kind === 'group') {
        const entryKey = jobsGroupHeaderKey(item.job.id)
        const existing = this.entryByKey.get(entryKey)
        if (existing) {
          if (existing.kind !== 'group') {
            stats.skippedEntries += 1
            stats.conflicts += 1
            continue
          }
          const didStructural = this.updateExistingGroup(existing, item, stats)
          if (didStructural) structural = true
        } else {
          addNewGroup(item.job, item.kids)
        }
      } else {
        const entryKey = jobsLooseRowKey(item.job.id)
        const existing = this.entryByKey.get(entryKey)
        if (existing) {
          if (existing.kind !== 'job') {
            stats.skippedEntries += 1
            stats.conflicts += 1
            continue
          }
          this.updateLooseEntry(existing, item.job, stats)
        } else {
          addNewLoose(item.job)
        }
      }
    }

    let appendFrom: number | null = beforeRowCount
    if (structural) {
      // 罕见异常：已存在 group 新增了 kid，扁平行中间需要插入 → 全量重建 rows（保持正确顺序/索引）。
      stats.existingScanned = this.entries.length
      this.rebuildAllRows()
      appendFrom = null
    }

    const durationMs = clockNow() - started
    const mapWrites = this.writeCount - w0
    const full: JobAppendStats = {
      seq,
      itemsProcessed: stats.itemsProcessed,
      addedEntries: stats.addedEntries,
      updatedEntries: stats.updatedEntries,
      skippedEntries: stats.skippedEntries,
      conflicts: stats.conflicts,
      droppedKids: stats.droppedKids,
      addedRows: stats.addedRows,
      updatedRows: stats.updatedRows,
      structuralChanges: stats.structuralChanges,
      existingScanned: stats.existingScanned,
      mapWrites,
      durationMs,
    }
    this.totalAddedEntries += stats.addedEntries
    this.totalUpdatedEntries += stats.updatedEntries
    this.totalSkippedEntries += stats.skippedEntries
    this.totalDroppedKids += 0
    this.totalStructuralChanges += stats.structuralChanges
    this.appendHistory.push(full)
    if (this.appendHistory.length > APPEND_HISTORY_LIMIT) this.appendHistory.splice(0, this.appendHistory.length - APPEND_HISTORY_LIMIT)
    this.lastAppend = full
    return { appendFrom, stats: full }
  }
}

/* ========================================================================== */
/* 虚拟几何：动态行高 + 锚点补偿 + 二分查找                                      */
/* ========================================================================== */

export interface JobsVirtualAnchor {
  key: string
  index: number
  /** scrollTop 相对该行顶部的偏移（0..height） */
  delta: number
}

export interface JobsVirtualRange {
  /** 首个渲染行（含 overscan） */
  start: number
  /** 末个渲染行的下一个（exclusive） */
  end: number
}

export interface JobsVirtualGeometryOptions {
  defaultEstimate?: number
  overscanPx?: number
}

export interface JobsHeightUpdate {
  key?: string
  index?: number
  height: number
}

export class JobsVirtualGeometry {
  private keys: string[] = []
  private types: JobVirtualRowKind[] = []
  private estimates: number[] = []
  private heights: number[] = []
  private offsets: number[] = [0]
  private total = 0
  private keyIndex = new Map<string, number>()
  private measured = new Map<string, number>()
  defaultEstimate: number
  overscanPx: number

  constructor(opts: JobsVirtualGeometryOptions = {}) {
    this.defaultEstimate = opts.defaultEstimate ?? 68
    this.overscanPx = opts.overscanPx ?? 420
  }

  get count(): number {
    return this.keys.length
  }
  get totalHeight(): number {
    return this.total
  }
  get measuredCount(): number {
    return this.measured.size
  }
  /** 某行是否已有实测高度（用于诊断/等待测量完成；不暴露高度正文）。 */
  hasMeasured(key: string): boolean {
    return this.measured.has(key)
  }

  /**
   * 全量设置行（新查询/全量替换/结构异常回退）。O(n + measured pruning)；
   * `clearMeasured`（默认 true）会清空旧 measured，避免跨查询累积失效 key；
   * 否则按新 keys 修剪 measured，保留仍存在的 key 已测高度。
   */
  setRows(rows: readonly Pick<JobVirtualRow, 'key' | 'kind'>[], opts: { clearMeasured?: boolean } = {}): void {
    if (opts.clearMeasured !== false) this.measured.clear()
    this.keys = rows.map((r) => r.key)
    this.types = rows.map((r) => r.kind)
    this.estimates = rows.map(() => this.defaultEstimate)
    this.keyIndex = new Map()
    for (let i = 0; i < this.keys.length; i += 1) {
      const k = this.keys[i]
      if (this.keyIndex.has(k)) throw new Error(`JobsVirtualGeometry: duplicate row key ${k}`)
      this.keyIndex.set(k, i)
    }
    if (opts.clearMeasured === false) {
      for (const k of [...this.measured.keys()]) if (!this.keyIndex.has(k)) this.measured.delete(k)
    }
    this.heights = this.keys.map((k, i) => {
      const m = this.measured.get(k)
      return typeof m === 'number' && m > 0 ? m : this.estimates[i]
    })
    this.offsets = new Array(this.keys.length + 1)
    this.offsets[0] = 0
    for (let i = 0; i < this.keys.length; i += 1) this.offsets[i + 1] = this.offsets[i] + Math.max(0, this.heights[i])
    this.total = this.offsets[this.keys.length] || 0
  }

  /**
   * 仅追加尾部新行：只处理 newRows（O(newRows)），只延长 offsets，不扫描旧 keys/offsets；
   * 保留 measured/旧行高度；重复 key 直接抛错（调用方 invariant）。
   */
  appendRows(newRows: readonly Pick<JobVirtualRow, 'key' | 'kind'>[]): number {
    const oldN = this.keys.length
    if (newRows.length === 0) return 0
    for (let j = 0; j < newRows.length; j += 1) {
      const row = newRows[j]
      if (this.keyIndex.has(row.key)) throw new Error(`JobsVirtualGeometry: duplicate append key ${row.key}`)
      const idx = oldN + j
      this.keyIndex.set(row.key, idx)
      this.keys.push(row.key)
      this.types.push(row.kind)
      this.estimates.push(this.defaultEstimate)
      const m = this.measured.get(row.key)
      const h = typeof m === 'number' && m > 0 ? m : this.defaultEstimate
      this.heights.push(h)
      const base = this.offsets[idx] ?? this.total
      this.offsets.push(base + Math.max(0, h))
    }
    this.total = this.offsets[this.keys.length] || 0
    return newRows.length
  }

  clearMeasured(): void {
    this.measured.clear()
  }

  keyAt(index: number): string | null {
    return index >= 0 && index < this.keys.length ? this.keys[index] : null
  }
  typeAt(index: number): JobVirtualRowKind | null {
    return index >= 0 && index < this.types.length ? this.types[index] : null
  }
  heightAt(index: number): number {
    return index >= 0 && index < this.heights.length ? this.heights[index] : 0
  }
  offsetAt(index: number): number {
    if (index <= 0) return 0
    if (index >= this.offsets.length) return this.total
    return this.offsets[index]
  }
  indexOfKey(key: string): number {
    const i = this.keyIndex.get(key)
    return i === undefined ? -1 : i
  }
  indexAtOffset(offset: number): number {
    const n = this.keys.length
    if (!n) return 0
    if (offset <= 0) return 0
    if (offset >= this.total) return n - 1
    let lo = 0
    let hi = n - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.offsets[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /** 视口 ± overscan 的渲染范围（exclusive end）。 */
  range(scrollTop: number, viewportHeight: number, overscanPx = this.overscanPx): JobsVirtualRange {
    const n = this.keys.length
    if (!n) return { start: 0, end: 0 }
    const vh = Math.max(1, viewportHeight)
    const os = Math.max(0, overscanPx)
    const top = Math.max(0, Math.min(this.total, scrollTop - os))
    const bottom = Math.min(this.total, Math.max(top + 1, scrollTop + vh + os))
    const start = Math.min(n - 1, this.indexAtOffset(top))
    let end = Math.min(n, this.indexAtOffset(Math.max(0, bottom - 0.001)) + 1)
    if (end <= start) end = Math.min(n, start + 1)
    return { start, end }
  }

  /** 真正落在视口内（不含 overscan）的行范围，用于诊断 visibleStart/visibleEnd。 */
  visibleRange(scrollTop: number, viewportHeight: number): JobsVirtualRange {
    const n = this.keys.length
    if (!n) return { start: 0, end: 0 }
    const vh = Math.max(1, viewportHeight)
    const top = Math.max(0, Math.min(this.total, scrollTop))
    const bottom = Math.min(this.total, top + vh)
    const start = Math.min(n - 1, this.indexAtOffset(top))
    let end = Math.min(n, this.indexAtOffset(Math.max(0, bottom - 0.001)) + 1)
    if (end <= start) end = Math.min(n, start + 1)
    return { start, end }
  }

  captureAnchor(scrollTop: number): JobsVirtualAnchor | null {
    const n = this.keys.length
    if (!n) return null
    const sc = Math.max(0, Math.min(this.total, scrollTop))
    const idx = this.indexAtOffset(sc)
    return { key: this.keys[idx], index: idx, delta: sc - this.offsets[idx] }
  }

  restoreAnchor(anchor: JobsVirtualAnchor): number | null {
    const idx = this.keyIndex.get(anchor.key)
    if (idx === undefined) return null
    return Math.max(0, Math.min(this.total, this.offsets[idx] + anchor.delta))
  }

  /**
   * 写入 ResizeObserver 实测高度并只从最小变化下标起重算 offsets（尾部追加测量时 O(new)）；
   * 返回 changed=false 表示高度无变化（但 measured 缓存可能新增）。
   */
  applyHeights(updates: readonly JobsHeightUpdate[]): { changed: boolean; minChanged: number } {
    let changed = false
    let minChanged = -1
    for (const u of updates) {
      let idx = -1
      if (typeof u.key === 'string') idx = this.keyIndex.get(u.key) ?? -1
      else if (typeof u.index === 'number') idx = u.index
      if (idx < 0 || idx >= this.keys.length) continue
      if (!Number.isFinite(u.height) || u.height <= 0) continue
      const h = Math.round(u.height * 100) / 100
      const key = this.keys[idx]
      const prevMeasured = this.measured.get(key)
      if (prevMeasured === undefined || Math.abs(prevMeasured - h) >= 0.25) this.measured.set(key, h)
      if (Math.abs(this.heights[idx] - h) >= 0.25) {
        this.heights[idx] = h
        changed = true
        if (minChanged < 0 || idx < minChanged) minChanged = idx
      }
    }
    if (changed && minChanged >= 0) {
      this.rebuildOffsetsFrom(minChanged)
      return { changed: true, minChanged }
    }
    return { changed: false, minChanged: -1 }
  }

  /**
   * 动态高度 + 锚点补偿：测量前记录视口锚点行及相对偏移，applyHeights 后用新 offsets 恢复锚点
   * 视觉位置（返回应设置的新 scrollTop）；纯函数，组件负责写入滚动容器。
   */
  applyHeightsWithAnchor(
    updates: readonly JobsHeightUpdate[],
    scrollTop: number,
  ): { changed: boolean; scrollTop: number; minChanged: number } {
    const anchor = this.captureAnchor(scrollTop)
    const res = this.applyHeights(updates)
    if (!res.changed) return { changed: false, scrollTop, minChanged: res.minChanged }
    if (!anchor) return { changed: true, scrollTop, minChanged: res.minChanged }
    const target = this.restoreAnchor(anchor)
    return {
      changed: true,
      scrollTop: target === null ? scrollTop : Math.max(0, Math.min(this.total, target)),
      minChanged: res.minChanged,
    }
  }

  private rebuildOffsetsFrom(fromIndex: number): void {
    const n = this.keys.length
    const from = Math.max(0, Math.min(n, fromIndex))
    if (from === 0) this.offsets[0] = 0
    for (let i = from; i < n; i += 1) this.offsets[i + 1] = this.offsets[i] + Math.max(0, this.heights[i] || 0)
    this.total = this.offsets[n] || 0
  }
}

/* ========================================================================== */
/* ARIA / 诊断辅助                                                             */
/* ========================================================================== */

export interface JobsRowAria {
  role: 'listitem'
  'aria-posinset': number
  'aria-setsize': number
  'aria-level': number
  'aria-label': string
}

export function jobsVirtualRowAria(row: JobVirtualRow, index: number, total: number): JobsRowAria {
  const level = row.kind === 'group-child' ? 2 : 1
  let label: string
  if (row.kind === 'group-header') {
    label = `总任务 ${row.job.name}，${row.kidCount ?? row.kids?.length ?? 0} 个子任务`
  } else if (row.kind === 'group-child') {
    label = `子任务 ${row.job.name}，属于总任务 ${row.parentName || `#${row.parentJobId ?? ''}`}`
  } else {
    label = `任务 ${row.job.name}`
  }
  return {
    role: 'listitem',
    'aria-posinset': index + 1,
    'aria-setsize': total,
    'aria-level': level,
    'aria-label': label,
  }
}

/** 纯函数：给定 rows + 窗口，返回应渲染的下标（含 pin；按 index 升序、去重）。 */
export function jobsVirtualRenderIndices(
  range: JobsVirtualRange,
  pinnedIndex: number,
  count: number,
): number[] {
  const out: number[] = []
  const start = Math.max(0, Math.min(count, range.start))
  const end = Math.max(start, Math.min(count, range.end))
  for (let i = start; i < end; i += 1) out.push(i)
  if (pinnedIndex >= 0 && pinnedIndex < count && (pinnedIndex < start || pinnedIndex >= end)) {
    const at = out.findIndex((i) => i > pinnedIndex)
    if (at < 0) out.push(pinnedIndex)
    else out.splice(at, 0, pinnedIndex)
  }
  return out
}
