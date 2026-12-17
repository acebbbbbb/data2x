/**
 * Round6 RUNS-PIPELINE-01：Runs 同步历史「会话级增量数据管线」。
 *
 * 这是 cursor 模式历史列表唯一的 groups / virtual entries 来源：
 * - reset（新查询/筛选/legacy 过滤/fallback）一次性 O(N) 构建 groups + stable row/group entries；
 * - 正常 cursor append 只处理 incoming page（O(page)）：
 *   - 已有 key 的重复 item 直接跳过（不改变旧 entry key/ordinal/顺序）；
 *   - 页内重复 key / 乱序 / 逆序跨日 / appendFrom/rowCount/resetToken/generation 不符 → 安全 full rebuild 并记录原因；
 *   - 日期延续：只 push 最后一个 group.items + 原位更新该 group entry.count（旧 group/row entry 对象不复建）；
 *   - 新日期：只 push 新 group entry + 新 row entries；
 *   - 旧 row view 对象保持同一引用；`index/ordinal` 创建时定值；
 *     `total/ariaLabel` 为 getter，读取 session.rowTotal（列表级状态），渲染时才计算 → append 不重建旧行；
 *   - entries/items/rowKeys 为稳定数组（append 只 push，绝不 concat 复制旧键）；Vue 触发由 revision/transition 完成；
 * - expanded toggle 才做 splice（非普通 append；允许 O(N) 索引重建），reset/fallback 后清理失效 expanded；
 * - 提供真实可复算的 append 诊断（existing*=0 只在真实未触碰旧数据时出现；fallback 如实非零）。
 */
import type { HistoryItem } from '../api'
import {
  dayOf,
  historyKey,
  isoDay,
  shiftDay,
  sortHistory,
} from './runs'
import {
  RUNS_EXPANDED_ESTIMATE,
  RUNS_GROUP_ESTIMATE,
  RUNS_ROW_ESTIMATE,
  getHistoryRowBase,
  type RunsHistoryGroupEntry,
  type RunsHistoryRowBase,
  type RunsHistoryRowView,
  type RunsHistoryVirtualEntry,
} from './runsHistoryView'

export type RunsEntriesTransitionKind = 'reset' | 'append' | 'expand' | 'collapse' | 'fallback'

export interface RunsEntriesTransitionBase {
  kind: RunsEntriesTransitionKind
  revision: number
  resetToken: number
  entriesFrom: number
  entriesTo: number
  rowCount: number
  expandedKey: string | null
}
export interface RunsResetTransition extends RunsEntriesTransitionBase {
  kind: 'reset' | 'fallback'
  reason: string
  appendDiagnostics?: RunsAppendDiagnostics
}
export interface RunsAppendTransition extends RunsEntriesTransitionBase {
  kind: 'append'
  /** append 前 entries 长度（组件显式 append 边界；正常 append 的 prefixComparisons=0） */
  appendFrom: number
  rowAppendFrom: number
  appendedEntries: number
  rowEntriesCreated: number
  appendDiagnostics: RunsAppendDiagnostics
}
export interface RunsExpandTransition extends RunsEntriesTransitionBase {
  kind: 'expand' | 'collapse'
}
export type RunsEntriesTransition = RunsResetTransition | RunsAppendTransition | RunsExpandTransition

export interface RunsAppendDiagnostics {
  kind: 'append' | 'fallback'
  /** 本页原始 incoming 条数（含重复） */
  incomingItemsProcessed: number
  /** 去重后实际新增的 history rows */
  incomingRowsAdded: number
  duplicatesSkipped: number
  groupsTouched: number
  groupsCreated: number
  existingHistoryItemsScanned: number
  existingEntriesScanned: number
  existingRowViewsRebuilt: number
  existingKeysCopied: number
  prefixComparisons: number
  rowEntriesCreated: number
  groupEntriesCreated: number
  entriesAdded: number
  virtualModelUpdateMode: 'append' | 'full' | 'same'
  offsetsComputed: number
  appendDurationMs: number
  fallbackReason: string | null
  fallbackCount: number
  rowCount: number
  entriesCount: number
  groupCount: number
  revision: number
  resetToken: number
}

export interface RunsAppendCumulative {
  appendBatches: number
  fallbackBatches: number
  incomingItemsProcessed: number
  incomingRowsAdded: number
  duplicatesSkipped: number
  groupsTouched: number
  groupsCreated: number
  existingHistoryItemsScanned: number
  existingEntriesScanned: number
  existingRowViewsRebuilt: number
  existingKeysCopied: number
  prefixComparisons: number
  rowEntriesCreated: number
  groupEntriesCreated: number
  entriesAdded: number
  offsetsComputed: number
  appendDurationMs: number
}

export interface RunsSessionDiagnostics {
  revision: number
  resetToken: number
  generation: number
  rowCount: number
  entriesCount: number
  groupCount: number
  rowTotal: number
  expandedKey: string | null
  fallbackCount: number
  fallbacks: Array<{ reason: string; at: string; oldItems: number; oldEntries: number; incoming: number }>
  lastAppend: RunsAppendDiagnostics | null
  cumulative: RunsAppendCumulative
  lastTransition: RunsEntriesTransition | null
  appendBatches: number
  /** R7：结构级内存诊断（无正文/无 credentials） */
  structure: 'session-v2'
  rowViewCount: number
  rowViewsAllocated: number
  rowViewShape: 'prototype-getters'
  groupMetadataCount: number
  groupsHaveItems: false
  rowKeysLength: number
  mapSizes: {
    rowEntryIndex: number
    nodeByDay: number
    keyToOrdinal: 0
    localRowEntryIndex: 0
  }
}

export interface RunsAppendOptions {
  /** 取数前捕获的 rowCount（UI loadingMore 互斥；展开不改变 rowCount） */
  expectedRowCount?: number
  /** 取数前捕获的 session.resetToken */
  expectedResetToken?: number
  /** 取数前捕获的 query generation（histGen） */
  expectedGeneration?: number
  /** 新 group 的今天/昨天 label 计算基准（测试注入） */
  now?: Date
}

export interface RunsAppendResult {
  transition: RunsEntriesTransition
  diagnostics: RunsAppendDiagnostics
  appendedItems: HistoryItem[]
  fallbackReason: string | null
}

export interface RunsResetOptions {
  reason?: string
  expandedKey?: string | null
  queryGeneration?: number
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}
function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}
/** 与 runs.sortHistory 相同的排序戳口径（YYYY-MM-DD HH:mm:ss） */
function sortStamp(s?: string | null): string {
  return (s || '').replace('T', ' ').slice(0, 19)
}
function dayLabel(day: string, now: Date): string {
  const today = isoDay(now)
  const yest = shiftDay(today, -1)
  return day === today ? `今天 · ${day.slice(5)}` : day === yest ? `昨天 · ${day.slice(5)}` : day
}
function emptyCumulative(): RunsAppendCumulative {
  return {
    appendBatches: 0,
    fallbackBatches: 0,
    incomingItemsProcessed: 0,
    incomingRowsAdded: 0,
    duplicatesSkipped: 0,
    groupsTouched: 0,
    groupsCreated: 0,
    existingHistoryItemsScanned: 0,
    existingEntriesScanned: 0,
    existingRowViewsRebuilt: 0,
    existingKeysCopied: 0,
    prefixComparisons: 0,
    rowEntriesCreated: 0,
    groupEntriesCreated: 0,
    entriesAdded: 0,
    offsetsComputed: 0,
    appendDurationMs: 0,
  }
}

/**
 * R7-03：轻量 row view。
 * R6 的每行 `{...base, get total, get ariaLabel}` 会为每条复制 ~20 个字段并创建 2 个箭头闭包；
 * 这里 row 只持 4 个 own 槽（base / index / ordinal / session），全部展示字段与 total/ariaLabel
 * 走共享原型的 getter（`this.base.<field>` / `this.session.rowTotal`），aria 仅在读屏/模板读取时才拼。
 * `base` 仍由 runsHistoryView 的 WeakMap 按 item 缓存；旧 row 读取语义（row.name/item/total/ariaLabel/...）保持。
 */
export class SessionRowView implements RunsHistoryRowView {
  readonly ordinal: number
  constructor(
    private readonly base: RunsHistoryRowBase,
    readonly index: number,
    private readonly owner: RunsHistorySession,
  ) {
    this.ordinal = index + 1
  }
  get key(): string { return this.base.key }
  get item(): HistoryItem { return this.base.item }
  get kind(): HistoryItem['kind'] { return this.base.kind }
  get kindLabel(): string { return this.base.kindLabel }
  get kindShort(): string { return this.base.kindShort }
  get icon(): RunsHistoryRowBase['icon'] { return this.base.icon }
  get name(): string { return this.base.name }
  get statusText(): string { return this.base.statusText }
  get statusCls(): string { return this.base.statusCls }
  get clock(): string { return this.base.clock }
  get startedFull(): string { return this.base.startedFull }
  get finishedFull(): string { return this.base.finishedFull }
  get durationText(): string { return this.base.durationText }
  get durationTitle(): string { return this.base.durationTitle }
  get what(): string { return this.base.what }
  get jobName(): string { return this.base.jobName }
  get windowText(): string { return this.base.windowText }
  get messageText(): string { return this.base.messageText }
  get countsText(): string { return this.base.countsText }
  get day(): string { return this.base.day }
  get safeId(): string { return this.base.safeId }
  get total(): number { return this.owner.rowTotal }
  get ariaLabel(): string {
    const n = this.owner.rowTotal
    return `查看详情：${this.base.name || '未命名'}，${this.base.kindLabel}，${this.base.statusText}，${this.base.clock}（第 ${this.ordinal}/${n} 条）`
  }
}

export class RunsHistorySession {
  /** 稳定数组：正常 append 只 push；reset/fallback 才换新数组（旧数组不再使用） */
  items: HistoryItem[] = []
  /** R7：轻量 group 元数据（与 group entry 共享同一对象）；不再保存 groups[].items 全量 item 引用数组 */
  groups: RunsHistoryGroupEntry[] = []
  entries: RunsHistoryVirtualEntry[] = []
  rowKeys: string[] = []
  expandedKey: string | null = null
  resetToken = 0
  generation = 0
  revision = 0
  lastTransition: RunsEntriesTransition | null = null
  lastAppend: RunsAppendDiagnostics | null = null

  /** R7：唯一 key→entryIndex 索引（hasKey / dedupe / ordinal 派生）；不再维护第二份 keyToOrdinal Map */
  rowEntryIndex = new Map<string, number>()
  private nodeByDay = new Map<string, RunsHistoryGroupEntry>()
  private expandedEntryIndex = -1
  private lastSortStamp = ''
  private fallbackCount = 0
  private fallbacks: RunsSessionDiagnostics['fallbacks'] = []
  private cumulative: RunsAppendCumulative = emptyCumulative()
  private appendBatches = 0

  get rowCount(): number { return this.rowKeys.length }
  get rowTotal(): number { return this.rowKeys.length }
  get groupCount(): number { return this.groups.length }
  get entriesCount(): number { return this.entries.length }
  get rowViewCount(): number { return this.rowKeys.length }
  get mapSizes(): RunsSessionDiagnostics['mapSizes'] {
    return { rowEntryIndex: this.rowEntryIndex.size, nodeByDay: this.nodeByDay?.size ?? 0, keyToOrdinal: 0, localRowEntryIndex: 0 }
  }

  hasKey(key: string): boolean {
    return this.rowEntryIndex.has(key)
  }
  /** 1-based ordinal（row.ordinal）；O(1) 由 rowEntryIndex→entries[row.index] 派生 */
  ordinalOf(key: string): number | null {
    const idx = this.rowEntryIndex.get(key)
    if (idx === undefined) return null
    const e = this.entries[idx]
    return e && e.type === 'row' ? e.row.index + 1 : null
  }
  entryIndexOfRow(key: string): number | undefined { return this.rowEntryIndex.get(key) }
  rowKeyAt(ordinal0: number): string | undefined { return this.rowKeys[ordinal0] }
  /** 0-based row index → entries 下标（键盘/scrollToIndex 用）；O(1) */
  entryIndexOfOrdinal(ordinal0: number): number | undefined {
    const k = this.rowKeys[ordinal0]
    return k === undefined ? undefined : this.rowEntryIndex.get(k)
  }
  /** 渲染/诊断只读 entries 的当前长度 */
  getEntries(): RunsHistoryVirtualEntry[] { return this.entries }

  private makeRow(base: RunsHistoryRowBase, index: number): RunsHistoryRowView {
    // R7：轻量 class（4 own 槽 + 共享原型 getter；无每行闭包、无 spread 复制）
    return new SessionRowView(base, index, this)
  }

  private groupOfDay(day: string, label: string): RunsHistoryGroupEntry {
    return { key: day, day, label, count: 0 }
  }

  /** 新查询 / 过滤 reset：一次性 O(N) 构建；返回 transition（kind reset/fallback） */
  reset(items: readonly HistoryItem[], opts: RunsResetOptions = {}): RunsResetTransition {
    const reason = opts.reason || 'reset'
    return this.resetCore(items, reason, opts.expandedKey ?? null, opts.queryGeneration, false, null)
  }

  /** legacy 本地过滤同步 / 外部全量替换用：同样走 reset；保持 generation 参数可选 */
  resetFiltered(items: readonly HistoryItem[], reason = 'legacy-filter', expandedKey: string | null = null): RunsResetTransition {
    return this.resetCore(items, reason, expandedKey, this.generation, false, null)
  }

  private resetCore(
    items: readonly HistoryItem[],
    reason: string,
    expandedKey: string | null,
    queryGeneration: number | undefined,
    _isFallback: boolean,
    fallbackDiag: RunsAppendDiagnostics | null,
  ): RunsResetTransition {
    const oldEntries = this.entries.length
    const oldRows = this.rowKeys.length
    const oldItems = this.items.length
    if (queryGeneration !== undefined) this.generation = queryGeneration
    // dedupe，保持首次出现顺序（cursor 首屏 = 服务端顺序；legacy = 已排序顺序）
    const seen = new Set<string>()
    const unique: HistoryItem[] = []
    let dups = 0
    for (const item of items) {
      const k = historyKey(item)
      if (seen.has(k)) { dups += 1; continue }
      seen.add(k)
      unique.push(item)
    }
    const now = new Date()
    const groups: RunsHistoryGroupEntry[] = []
    const entries: RunsHistoryVirtualEntry[] = []
    const rowKeys: string[] = []
    const rowEntryIndex = new Map<string, number>()
    const nodeByDay = new Map<string, RunsHistoryGroupEntry>()
    let expandedAt = -1
    for (const item of unique) {
      const base = getHistoryRowBase(item)
      const day = dayOf(item.started_at) || '未知日期'
      let g = groups.length ? groups[groups.length - 1] : null
      if (!g || g.day !== day) {
        g = this.groupOfDay(day, dayLabel(day, now))
        groups.push(g)
        nodeByDay.set(day, g)
        entries.push({ key: `g:${day}`, type: 'group', estimatedHeight: RUNS_GROUP_ESTIMATE, group: g })
      }
      g.count += 1
      const ordinalIndex = rowKeys.length
      const row = this.makeRow(base, ordinalIndex)
      rowKeys.push(row.key)
      rowEntryIndex.set(row.key, entries.length)
      entries.push({ key: row.key, type: 'row', estimatedHeight: RUNS_ROW_ESTIMATE, row })
      if (expandedKey && row.key === expandedKey) {
        expandedAt = entries.length
        entries.push({ key: `x:${row.key}`, type: 'expanded', estimatedHeight: RUNS_EXPANDED_ESTIMATE, row })
      }
    }
    this.items = unique
    this.groups = groups
    this.entries = entries
    this.rowKeys = rowKeys
    this.rowEntryIndex = rowEntryIndex
    this.nodeByDay = nodeByDay
    this.expandedEntryIndex = expandedAt
    this.expandedKey = expandedAt >= 0 ? expandedKey : null
    this.lastSortStamp = unique.length ? sortStamp(unique[unique.length - 1].started_at) : ''
    this.resetToken += 1
    this.revision += 1
    const tr: RunsResetTransition = {
      kind: _isFallback ? 'fallback' : 'reset',
      reason,
      revision: this.revision,
      resetToken: this.resetToken,
      entriesFrom: oldEntries,
      entriesTo: entries.length,
      rowCount: this.rowCount,
      expandedKey: this.expandedKey,
      ...(fallbackDiag ? { appendDiagnostics: fallbackDiag } : {}),
    }
    this.lastTransition = tr
    void oldRows
    void oldItems
    void dups
    return tr
  }

  /** 清空（reset 加载中/错误/卸载）；释放数组与 Map，重置 token/revision */
  clear(reason = 'clear'): RunsResetTransition {
    return this.resetCore([], reason, null, undefined, false, null)
  }

  /** 卸载释放：清空全部引用（不更新 token；该 session 不再使用） */
  release(): void {
    this.items.length = 0
    this.groups.length = 0
    this.entries.length = 0
    this.rowKeys.length = 0
    this.rowEntryIndex.clear()
    this.nodeByDay.clear()
    this.expandedKey = null
    this.expandedEntryIndex = -1
    this.lastSortStamp = ''
    this.lastTransition = null
  }

  /**
   * 显式 cursor append。正常路径只处理 incoming page，不触碰旧 items/entries/rowKeys（existing*=0）。
   * 任何契约异常 → 安全 full rebuild（记录 fallbackReason/fallbackCount；不污染列表）。
   */
  appendPage(incoming: readonly HistoryItem[], opts: RunsAppendOptions = {}): RunsAppendResult {
    const t0 = nowMs()
    const oldEntriesLen = this.entries.length
    const oldRowCount = this.rowKeys.length
    const oldItemsCount = this.items.length
    const oldGroupCount = this.groups.length
    let duplicatesSkipped = 0

    // ---- 1) 显式 append contract 校验：generation / resetToken / rowCount ----
    let contractReason = ''
    if (opts.expectedGeneration !== undefined && opts.expectedGeneration !== this.generation) contractReason = 'query-generation-mismatch'
    else if (opts.expectedResetToken !== undefined && opts.expectedResetToken !== this.resetToken) contractReason = 'reset-token-mismatch'
    else if (opts.expectedRowCount !== undefined && opts.expectedRowCount !== oldRowCount) contractReason = 'append-row-count-mismatch'
    if (contractReason) {
      const rejectIncoming = contractReason === 'query-generation-mismatch' || contractReason === 'reset-token-mismatch'
      return this.fallbackAppend(contractReason, incoming, rejectIncoming, duplicatesSkipped, oldItemsCount, oldEntriesLen, oldRowCount, oldGroupCount, t0)
    }

    // ---- 2) 预检 incoming（只看本页 + O(1) key 预查；不扫描旧数据）----
    const inPageKeys = new Set<string>()
    const unique: HistoryItem[] = []
    let duplicateInPage = false
    let orderReason = ''
    const lastExistingStamp = this.lastSortStamp
    let lastNewStamp = ''
    let lastDay = this.groups.length ? this.groups[this.groups.length - 1].day : ''
    const seenDays = this.nodeByDay
    for (const item of incoming) {
      const key = historyKey(item)
      if (inPageKeys.has(key)) {
        duplicateInPage = true
        duplicatesSkipped += 1
        continue
      }
      inPageKeys.add(key)
      if (this.rowEntryIndex.has(key)) {
        // 跨页边界重复：正常去重（保留旧 item/key/ordinal；不改变顺序）
        duplicatesSkipped += 1
        continue
      }
      const stamp = sortStamp(item.started_at)
      if (lastExistingStamp && stamp > lastExistingStamp) { orderReason = 'incoming-newer-than-tail'; break }
      if (lastNewStamp && stamp > lastNewStamp) { orderReason = 'incoming-out-of-order'; break }
      const day = dayOf(item.started_at) || '未知日期'
      // 日期必须单调更早；同日必须与当前最后一组同日或新的一天
      if (lastDay) {
        if (day > lastDay) { orderReason = 'day-order-violation'; break }
        if (day !== lastDay && seenDays.has(day)) { orderReason = 'day-order-violation'; break }
      }
      unique.push(item)
      lastNewStamp = stamp
      lastDay = day
    }
    if (duplicateInPage || orderReason) {
      return this.fallbackAppend(
        duplicateInPage ? 'duplicate-key-in-page' : orderReason,
        incoming,
        false,
        duplicatesSkipped,
        oldItemsCount,
        oldEntriesLen,
        oldRowCount,
        oldGroupCount,
        t0,
      )
    }

    // ---- 3) 正常 append：只 push 新 group/row entries；旧 entry/row 对象不复建 ----
    const now = opts.now || new Date()
    let incomingRowsAdded = 0
    let groupsCreated = 0
    let rowEntriesCreated = 0
    let groupEntriesCreated = 0
    const touchedDays = new Set<string>()
    const appendedItems: HistoryItem[] = []
    for (const item of unique) {
      const base = getHistoryRowBase(item)
      const day = dayOf(item.started_at) || '未知日期'
      let g = this.groups.length ? this.groups[this.groups.length - 1] : null
      if (!g || g.day !== day) {
        g = this.groupOfDay(day, dayLabel(day, now))
        this.groups.push(g)
        groupsCreated += 1
        this.nodeByDay.set(day, g)
        this.entries.push({ key: `g:${day}`, type: 'group', estimatedHeight: RUNS_GROUP_ESTIMATE, group: g })
        groupEntriesCreated += 1
      }
      touchedDays.add(day)
      // 原位更新 group metadata（与 group entry 同一对象；不重建 group entry / 旧 rows）
      g.count += 1
      const ordinalIndex = this.rowKeys.length
      const row = this.makeRow(base, ordinalIndex)
      const entryIndex = this.entries.length
      this.entries.push({ key: row.key, type: 'row', estimatedHeight: RUNS_ROW_ESTIMATE, row })
      this.rowKeys.push(row.key)
      this.rowEntryIndex.set(row.key, entryIndex)
      this.items.push(item)
      appendedItems.push(item)
      incomingRowsAdded += 1
      rowEntriesCreated += 1
      this.lastSortStamp = sortStamp(item.started_at)
    }
    const addedEntries = rowEntriesCreated + groupEntriesCreated
    this.revision += 1
    const diag: RunsAppendDiagnostics = {
      kind: 'append',
      incomingItemsProcessed: incoming.length,
      incomingRowsAdded,
      duplicatesSkipped,
      groupsTouched: touchedDays.size,
      groupsCreated,
      // 正常 append 的真实值：没有读取/遍历旧 items/entries/rowKeys
      existingHistoryItemsScanned: 0,
      existingEntriesScanned: 0,
      existingRowViewsRebuilt: 0,
      existingKeysCopied: 0,
      prefixComparisons: 0,
      rowEntriesCreated,
      groupEntriesCreated,
      entriesAdded: addedEntries,
      virtualModelUpdateMode: addedEntries > 0 ? 'append' : 'same',
      offsetsComputed: addedEntries,
      appendDurationMs: round3(nowMs() - t0),
      fallbackReason: null,
      fallbackCount: this.fallbackCount,
      rowCount: this.rowCount,
      entriesCount: this.entries.length,
      groupCount: this.groups.length,
      revision: this.revision,
      resetToken: this.resetToken,
    }
    this.appendBatches += 1
    this.applyCumulative(diag)
    this.lastAppend = diag
    const tr: RunsAppendTransition = {
      kind: 'append',
      revision: this.revision,
      resetToken: this.resetToken,
      appendFrom: oldEntriesLen,
      rowAppendFrom: oldRowCount,
      appendedEntries: addedEntries,
      rowEntriesCreated,
      entriesFrom: oldEntriesLen,
      entriesTo: this.entries.length,
      rowCount: this.rowCount,
      expandedKey: this.expandedKey,
      appendDiagnostics: diag,
    }
    this.lastTransition = tr
    return { transition: tr, diagnostics: diag, appendedItems, fallbackReason: null }
  }

  private applyCumulative(d: RunsAppendDiagnostics): void {
    const c = this.cumulative
    c.appendBatches += 1
    c.incomingItemsProcessed += d.incomingItemsProcessed
    c.incomingRowsAdded += d.incomingRowsAdded
    c.duplicatesSkipped += d.duplicatesSkipped
    c.groupsTouched += d.groupsTouched
    c.groupsCreated += d.groupsCreated
    c.existingHistoryItemsScanned += d.existingHistoryItemsScanned
    c.existingEntriesScanned += d.existingEntriesScanned
    c.existingRowViewsRebuilt += d.existingRowViewsRebuilt
    c.existingKeysCopied += d.existingKeysCopied
    c.prefixComparisons += d.prefixComparisons
    c.rowEntriesCreated += d.rowEntriesCreated
    c.groupEntriesCreated += d.groupEntriesCreated
    c.entriesAdded += d.entriesAdded
    c.offsetsComputed += d.offsetsComputed
    c.appendDurationMs = round3(c.appendDurationMs + d.appendDurationMs)
    if (d.kind === 'fallback') c.fallbackBatches += 1
  }

  /** 契约异常 → 安全全量 rebuild；记录原因/次数/真实扫描计数，不污染列表 */
  private fallbackAppend(
    reason: string,
    incoming: readonly HistoryItem[],
    rejectIncoming: boolean,
    duplicatesSkippedIn: number,
    oldItemsCount: number,
    oldEntriesLen: number,
    oldRowCount: number,
    oldGroupCount: number,
    t0: number,
  ): RunsAppendResult {
    const oldExpanded = this.expandedKey
    // 合并旧 items + incoming（仅 fallback 才触碰旧数据），去重后按 started_at DESC 稳定排序
    let merged: HistoryItem[] = [...this.items]
    const seen = new Set<string>(this.rowEntryIndex.keys())
    let duplicates = 0
    for (const item of incoming) {
      const k = historyKey(item)
      if (seen.has(k)) { duplicates += 1; continue }
      seen.add(k)
      if (!rejectIncoming) merged.push(item)
    }
    if (!rejectIncoming) merged = sortHistory(merged)
    void duplicatesSkippedIn
    // 全量 rebuild（复制旧键/重建旧 row wrappers 是真实发生的；诊断如实记录）
    const tr = this.resetCore(merged, reason, oldExpanded, undefined, true, null)
    const newRowCount = this.rowCount
    const newEntriesCount = this.entries.length
    const newGroupCount = this.groups.length
    const fallbackDiag: RunsAppendDiagnostics = {
      kind: 'fallback',
      incomingItemsProcessed: incoming.length,
      incomingRowsAdded: Math.max(0, newRowCount - oldRowCount),
      duplicatesSkipped: duplicates,
      groupsTouched: newGroupCount,
      groupsCreated: Math.max(0, newGroupCount - oldGroupCount),
      existingHistoryItemsScanned: oldItemsCount,
      existingEntriesScanned: oldEntriesLen,
      existingRowViewsRebuilt: oldRowCount,
      existingKeysCopied: oldRowCount,
      prefixComparisons: 0,
      rowEntriesCreated: newRowCount,
      groupEntriesCreated: newGroupCount,
      entriesAdded: newEntriesCount,
      virtualModelUpdateMode: 'full',
      offsetsComputed: newEntriesCount,
      appendDurationMs: round3(nowMs() - t0),
      fallbackReason: reason,
      fallbackCount: this.fallbackCount + 1,
      rowCount: newRowCount,
      entriesCount: newEntriesCount,
      groupCount: newGroupCount,
      revision: this.revision,
      resetToken: this.resetToken,
    }
    this.fallbackCount += 1
    this.fallbacks.push({
      reason,
      at: new Date().toISOString(),
      oldItems: oldItemsCount,
      oldEntries: oldEntriesLen,
      incoming: incoming.length,
    })
    this.appendBatches += 1
    this.applyCumulative(fallbackDiag)
    this.lastAppend = fallbackDiag
    // resetCore 里已经记录 lastTransition；补上 fallback diagnostics
    const fallbackTr: RunsResetTransition = {
      ...tr,
      kind: 'fallback',
      reason,
      appendDiagnostics: fallbackDiag,
    }
    this.lastTransition = fallbackTr
    return { transition: fallbackTr, diagnostics: fallbackDiag, appendedItems: [], fallbackReason: reason }
  }

  /**
   * 展开/收起：只在此处做 entries splice（非普通 append；允许 O(N) 索引重建），
   * 保持旧 row entry/row 对象稳定；reset/fallback 后失效 expanded 由 resetCore 清理。
   */
  setExpandedKey(key: string | null): RunsExpandTransition | null {
    const target = key && this.rowEntryIndex.has(key) ? key : null
    if (target === this.expandedKey) return null
    const oldEntries = this.entries.length
    // 移除旧 expanded entry
    if (this.expandedEntryIndex >= 0 && this.entries[this.expandedEntryIndex]?.type === 'expanded') {
      this.entries.splice(this.expandedEntryIndex, 1)
    }
    this.expandedEntryIndex = -1
    this.expandedKey = null
    // 先重建 rowEntryIndex（移除旧 expanded 后旧下标可能偏移；toggle 才做，O(N)，非 append 路径）
    this.rowEntryIndex.clear()
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]
      if (e.type === 'row') this.rowEntryIndex.set(e.key, i)
    }
    let kind: 'expand' | 'collapse' = target ? 'expand' : 'collapse'
    if (target) {
      // 找到 row entry 位置（只在 toggle 时 O(N) 重建索引；正常 append 不走这里）
      const rowEntryPos = this.rowEntryIndex.get(target)
      if (rowEntryPos !== undefined) {
        const rowEntry = this.entries[rowEntryPos]
        if (rowEntry && rowEntry.type === 'row') {
          this.entries.splice(rowEntryPos + 1, 0, {
            key: `x:${target}`,
            type: 'expanded',
            estimatedHeight: RUNS_EXPANDED_ESTIMATE,
            row: rowEntry.row,
          })
          this.expandedEntryIndex = rowEntryPos + 1
          this.expandedKey = target
        } else {
          kind = 'collapse'
        }
      } else {
        kind = 'collapse'
      }
    }
    // 插入新 expanded 后再重建一次 rowEntryIndex（后续 append/expand 需要准确下标）
    this.rowEntryIndex.clear()
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]
      if (e.type === 'row') this.rowEntryIndex.set(e.key, i)
    }
    this.revision += 1
    const tr: RunsExpandTransition = {
      kind,
      revision: this.revision,
      resetToken: this.resetToken,
      entriesFrom: oldEntries,
      entriesTo: this.entries.length,
      rowCount: this.rowCount,
      expandedKey: this.expandedKey,
    }
    this.lastTransition = tr
    return tr
  }

  getDiagnostics(): RunsSessionDiagnostics {
    return {
      revision: this.revision,
      resetToken: this.resetToken,
      generation: this.generation,
      rowCount: this.rowCount,
      entriesCount: this.entries.length,
      groupCount: this.groups.length,
      rowTotal: this.rowTotal,
      expandedKey: this.expandedKey,
      fallbackCount: this.fallbackCount,
      fallbacks: this.fallbacks.map((f) => ({ ...f })),
      lastAppend: this.lastAppend ? { ...this.lastAppend } : null,
      cumulative: { ...this.cumulative },
      lastTransition: this.lastTransition ? { ...this.lastTransition } : null,
      appendBatches: this.appendBatches,
      structure: 'session-v2',
      rowViewCount: this.rowViewCount,
      rowViewsAllocated: this.rowViewCount,
      rowViewShape: 'prototype-getters',
      groupMetadataCount: this.groups.length,
      groupsHaveItems: false,
      rowKeysLength: this.rowKeys.length,
      mapSizes: this.mapSizes,
    }
  }

  /** 最近一次 append 诊断（无则 null）——供 scale harness 直接读取 */
  getLastAppend(): RunsAppendDiagnostics | null {
    return this.lastAppend ? { ...this.lastAppend } : null
  }
}
