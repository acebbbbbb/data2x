// 同步任务「本地草稿」纯逻辑层（P0 草稿恢复 / 刷新保护）。
//
// 负责：白名单序列化（凭证永不落库）、稳定作用域 key、服务端配置版本哈希、TTL 与过期、
// schema 迁移 / 安全丢弃、保存后的 saveState 状态迁移。这里不碰 IndexedDB、不碰网络、不记日志；
// IndexedDB 存取在 jobDraftRepository.ts，表单集成在 useJobDraftRecovery.ts + JobForm.vue。
//
// 安全边界（与整改指南 §2.2 对齐）：
// - 只持久化 JobDraft 的显式白名单字段 + 上游依赖 id；不整体序列化服务端 Job，不复制任何未知字段。
// - 连接主机 / 端口 / 用户名 / 密码 / Token / Secret / Authorization Header 等一律不进入草稿；
//   JobDraft 本身也没有这些字段。若被篡改的记录里出现未知 / 敏感字段，恢复时忽略并提示。
// - userScope 只来自登录用户 id / username 或 AUTH=off 的本地标识，绝不使用会话 token。
import type { Job, MappedColumn } from '../api'
import {
  draftFromJob,
  normalizeIds,
  type ExtraCol,
  type JobDraft,
  type JobTableDraft,
  type LoadMode,
  type NotifyMode,
} from './jobs'

/**
 * 草稿记录 schema v2：新增 `revision`（单调递增，写入 CAS）与 `writerTabId`（写入实例的随机 id，非敏感）。
 * v0 / v1 仍可读并按白名单迁移到 v2；更高版本安全丢弃。
 */
export const JOB_DRAFT_SCHEMA_VERSION = 2
export const JOB_DRAFT_LEGACY_SCHEMA_VERSION = 0
export const JOB_DRAFT_V1_SCHEMA_VERSION = 1
export const JOB_DRAFT_DB_NAME = 'd2x_job_drafts'
/** DB v2：新增跨标签页协调租约 store（`leases`），与草稿 store 同库。 */
export const JOB_DRAFT_DB_VERSION = 2
export const JOB_DRAFT_STORE_NAME = 'drafts'
export const JOB_DRAFT_LEASE_STORE_NAME = 'leases'
/** TTL 可配置：localStorage['d2x.draftTtlMs'] 或 window.__D2X_DRAFT_TTL_MS__（毫秒，正数）。 */
export const JOB_DRAFT_TTL_STORAGE_KEY = 'd2x.draftTtlMs'
export const JOB_DRAFT_TTL_WINDOW_KEY = '__D2X_DRAFT_TTL_MS__'
export const DEFAULT_JOB_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 编辑时普通输入的防抖写入间隔（毫秒）；关键边界（blur / 关闭 / hidden / pagehide 等）立即 flush。 */
export const JOB_DRAFT_DEBOUNCE_MS = 300
/** 测试可覆盖防抖间隔：window.__D2X_DRAFT_DEBOUNCE_MS__（正数毫秒）。 */
export const JOB_DRAFT_DEBOUNCE_WINDOW_KEY = '__D2X_DRAFT_DEBOUNCE_MS__'

/** 草稿记录的保存状态。`deps-pending` = 主体已保存，仅上游依赖尚未保存。 */
export type JobDraftSaveState = 'unsaved' | 'save-failed' | 'deps-pending'

/**
 * 表单根元素 data-draft-state 的取值：
 * - none        当前没有待恢复草稿（正常编辑时也是 none；自动保存由 data-draft-persisted 表达）
 * - loading     正在读取本地草稿
 * - available   发现可恢复草稿，基于当前服务端版本，等待用户选择
 * - conflict    发现可恢复草稿，但服务端配置版本已变化
 * - restored    草稿已恢复到表单（或部分保存后本地仍保留草稿）
 * - unavailable 本地草稿存储不可用 / 写入失败（非阻断告警）
 * - saved       最近一次完整保存成功并已清理草稿
 */
export type JobDraftUiState = 'none' | 'loading' | 'available' | 'conflict' | 'restored' | 'unavailable' | 'saved'

/**
 * DRAFT-02 草稿持久化状态（data-draft-persist-state）：
 * - clean         没有待写入本机的草稿修改
 * - dirty         有修改尚未写入本机（等待防抖 / 上一次写入失败后待重试）
 * - saving-local  正在写入本机 IndexedDB 事务（事务 complete 前绝不显示 persisted）
 * - persisted     当前表单快照已确认提交到 IndexedDB
 * - storage-error 本机写入 / 清理失败（或 IDB 不可用），非阻断告警 + beforeunload 继续保护
 */
export type JobDraftPersistState = 'clean' | 'dirty' | 'saving-local' | 'persisted' | 'storage-error'

export interface JobDraftRecord {
  /** 草稿结构版本（当前 1）。 */
  schemaVersion: number
  /** 唯一键：d2x.jobdraft::<userScope>::<scopeId>。 */
  draftKey: string
  /** 编辑已有任务时的数字 id；新建 / 复制为 null + tempId。 */
  jobId: number | null
  /** 新建 / 复制的稳定临时标识：new:page / new:dialog / copy:<srcId>:dialog。 */
  tempId: string | null
  /** 非敏感用户隔离标识：user:<id> / username:<name> / local / anon。 */
  userScope: string
  /** 草稿基线的服务端配置版本：服务端 Job 规范化配置的稳定哈希（新建为空串）。 */
  baseServerVersion: string
  /** 服务端 Job 的 created_at（辅助判断任务是否被替换重建，可为 null）。 */
  baseCreatedAt: string | null
  /** 白名单序列化后的 JobDraft JSON 字符串。 */
  bodySnapshot: string
  /** 上游依赖 id（已去重升序）；null = 依赖读取未成功，恢复时不动依赖。 */
  depsSnapshot: number[] | null
  /** 本地保存时间（ms）。 */
  savedAt: number
  /** 过期时间（ms）：savedAt + TTL。 */
  expiresAt: number
  saveState: JobDraftSaveState
  /** 草稿 revision（v2）：从 1 开始单调递增；写入时在单个 readwrite 事务内校验期望值。 */
  revision: number
  /** 写入该 revision 的编辑实例随机 id（v2，非敏感）；旧记录 / 迁移记录为 null。 */
  writerTabId: string | null
}

export interface JobDraftScope {
  /** job:<id> | new:page | new:dialog | copy:<srcId>:dialog */
  scopeId: string
  /** 实际 IndexedDB key。 */
  draftKey: string
  userScope: string
  jobId: number | null
  tempId: string | null
}

export interface JobDraftScopeInput {
  mode: 'page' | 'dialog'
  userScope: string
  jobId?: number | null
  copySourceId?: number | null
}

export interface JobDraftSessionLike {
  user?: { id?: number | null; username?: string | null } | null
  mode?: string | null
}

// ── 作用域 / 用户隔离 / key ───────────────────────────────────────────────────

function asPositiveInt(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const n = Math.trunc(v)
  return n > 0 ? n : null
}

function normalizeUserScopeValue(raw: string): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  return s || 'local'
}

/**
 * 用户隔离标识（非敏感）：优先数字 user.id，其次规范化 username；AUTH=off 用 local；
 * 尚未识别（未登录且非关闭鉴权）用 anon，避免与本地草稿串用。绝不使用 token。
 */
export function jobDraftUserScope(session: JobDraftSessionLike | null | undefined): string {
  const u = session?.user
  if (u) {
    const id = typeof u.id === 'number' && Number.isFinite(u.id) && u.id > 0 ? Math.trunc(u.id) : null
    if (id != null) return `user:${id}`
    const name = typeof u.username === 'string' ? u.username.trim().toLowerCase() : ''
    if (name) return `username:${encodeURIComponent(name)}`
  }
  return session?.mode === 'off' ? 'local' : 'anon'
}

export function draftKeyFor(userScope: string, scopeId: string): string {
  return `d2x.jobdraft::${encodeURIComponent(normalizeUserScopeValue(userScope))}::${scopeId}`
}

/**
 * 稳定作用域：编辑已有任务（含新建保存成功后的继续编辑）→ job:<id>；/jobs/new → new:page；
 * 弹框新建 → new:dialog；弹框复制 → copy:<srcId>:dialog。
 */
export function jobDraftScopeFor(input: JobDraftScopeInput): JobDraftScope {
  const userScope = normalizeUserScopeValue(input.userScope)
  const jobId = asPositiveInt(input.jobId)
  if (jobId != null) {
    const scopeId = `job:${jobId}`
    return { scopeId, draftKey: draftKeyFor(userScope, scopeId), userScope, jobId, tempId: null }
  }
  const copyId = asPositiveInt(input.copySourceId)
  const tempId = copyId != null ? `copy:${copyId}:${input.mode}` : `new:${input.mode}`
  return { scopeId: tempId, draftKey: draftKeyFor(userScope, tempId), userScope, jobId: null, tempId }
}

// ── 服务端配置版本（稳定哈希） ────────────────────────────────────────────────

/** FNV-1a 64-bit（UTF-16 code units），输出 16 位十六进制；用于同源配置变更判定，不是安全摘要。 */
export function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * 服务端 Job 规范化配置的稳定哈希（baseServerVersion）。
 * 只纳入会影响任务配置的字段（经 draftFromJob 规范化，避免 null/''、字段顺序等误报），
 * 再补上 id / created_at / parent_id，防止任务被删除重建后同 id 复用造成误判。
 */
export function serverConfigVersion(job: Job): string {
  const draft = draftFromJob(job)
  const canonical = {
    format: 1,
    id: Number.isFinite(Number(job.id)) ? Math.trunc(Number(job.id)) : 0,
    createdAt: typeof job.created_at === 'string' ? job.created_at : '',
    parentId: typeof job.parent_id === 'number' && Number.isFinite(job.parent_id) ? Math.trunc(job.parent_id) : null,
    draft,
  }
  return `jobv1-${fnv1a64(JSON.stringify(canonical))}`
}

/** 草稿基线与当前服务端版本是否冲突：仅编辑已有任务才有服务端基线；新建 / 复制永远不冲突。 */
export function isDraftConflict(record: JobDraftRecord, scope: JobDraftScope, currentServerVersion: string): boolean {
  if (scope.jobId == null) return record.jobId != null
  if (record.jobId !== scope.jobId) return true
  return record.baseServerVersion !== currentServerVersion
}

// ── 白名单序列化 ──────────────────────────────────────────────────────────────

interface DropReport {
  ignored: Set<string>
  sensitive: Set<string>
}

const MAX_REPORTED_KEYS = 40

/** 敏感字段命名（仅用于「被忽略字段」提示，不作为过滤依据——过滤永远靠白名单）。 */
export const JOB_DRAFT_SENSITIVE_KEY_PATTERN =
  /pass(?:word|wd)?|pwd|secret|token|authori[sz]ation|bearer|cookie|credential|private[-_]?key|api[-_]?key|access[-_]?key|session[-_]?id/i

export function isSensitiveDraftKey(key: string): boolean {
  return JOB_DRAFT_SENSITIVE_KEY_PATTERN.test(key)
}

const DRAFT_KEYS = [
  'name',
  'source_conn_id',
  'target_conn_id',
  'target_db',
  'cron',
  'enabled',
  'parallelism',
  'verify_rows',
  'sla_minutes',
  'alert_after_fails',
  'notify',
  'truncate_before',
  'tables',
] as const

const TABLE_KEYS = [
  'id',
  'source_schema',
  'source_table',
  'target_table',
  'columns',
  'all_columns',
  'create_table',
  'where_condition',
  'load_mode',
  'slice_column',
  'slice_days',
  'delete_before',
  'link_table',
  'link_col',
  'link_self',
  'extra_cols',
] as const

const COLUMN_KEYS = ['src', 'dst', 'data_type'] as const
const EXTRA_COL_KEYS = ['name', 'expr'] as const

const RECORD_KEYS = [
  'schemaVersion',
  'draftKey',
  'jobId',
  'tempId',
  'userScope',
  'baseServerVersion',
  'baseCreatedAt',
  'bodySnapshot',
  'depsSnapshot',
  'savedAt',
  'expiresAt',
  'saveState',
  'revision',
  'writerTabId',
] as const

/** v1 记录没有 revision / writerTabId。 */
const V1_RECORD_KEYS = RECORD_KEYS.filter((k) => k !== 'revision' && k !== 'writerTabId')

const LEGACY_RECORD_KEYS = [...V1_RECORD_KEYS, 'draft', 'upstreamIds', 'baseUpdatedAt'] as const

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function addReport(report: DropReport, key: string): void {
  if (report.ignored.size >= MAX_REPORTED_KEYS) return
  report.ignored.add(key)
  if (isSensitiveDraftKey(key)) report.sensitive.add(key)
}

/** 记录所有不在白名单里的键（不复制值）；名为敏感字段的单独计数，仅用于提示。 */
function collectExtraKeys(input: Record<string, unknown>, allowed: readonly string[], prefix: string, report: DropReport): void {
  for (const k of Object.keys(input)) {
    if (allowed.includes(k)) continue
    addReport(report, prefix ? `${prefix}.${k}` : k)
  }
}

function strOr(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback
}

/** 数字字段：接受有限 number 或可解析的数字字符串（v-model.number 清空时会变 '' → 用 fallback）。 */
function intOr(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return Math.trunc(n)
  }
  return fallback
}

function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

function notifyOr(v: unknown): NotifyMode {
  return v === 'fail' || v === 'all' || v === 'none' ? v : ''
}

function loadModeOr(v: unknown): LoadMode {
  return v === 'slice' ? 'slice' : 'full'
}

function sanitizeColumns(raw: unknown, prefix: string, report: DropReport): MappedColumn[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const out: MappedColumn[] = []
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (!isPlainObject(c)) return null
    collectExtraKeys(c, COLUMN_KEYS, `${prefix}[${i}]`, report)
    if (typeof c.src !== 'string') return null
    const dst = typeof c.dst === 'string' ? c.dst : c.src
    const dataType = typeof c.data_type === 'string' ? c.data_type : null
    out.push({ src: c.src, dst, data_type: dataType })
  }
  return out
}

function sanitizeExtraCols(raw: unknown, prefix: string, report: DropReport): ExtraCol[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const out: ExtraCol[] = []
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i]
    if (!isPlainObject(e)) return null
    collectExtraKeys(e, EXTRA_COL_KEYS, `${prefix}[${i}]`, report)
    out.push({ name: strOr(e.name, ''), expr: strOr(e.expr, '') })
  }
  return out
}

function sanitizeTable(input: unknown, prefix: string, report: DropReport): JobTableDraft | null {
  if (!isPlainObject(input)) return null
  collectExtraKeys(input, TABLE_KEYS, prefix, report)
  if (typeof input.source_schema !== 'string' || typeof input.source_table !== 'string') return null
  const columns = sanitizeColumns(input.columns, `${prefix}.columns`, report)
  if (columns === null) return null
  const extraCols = sanitizeExtraCols(input.extra_cols, `${prefix}.extra_cols`, report)
  if (extraCols === null) return null
  const sourceTable = input.source_table
  const id = asPositiveInt(input.id)

  // 键顺序必须与 draftFromJob / newTableDraft 一致：恢复后的 draftSnapshot 才能与服务端 baseline 逐字节相等。
  const table: JobTableDraft = {
    ...(id != null ? { id } : {}),
    source_schema: input.source_schema,
    source_table: sourceTable,
    target_table: strOr(input.target_table, sourceTable),
    columns,
    all_columns: boolOr(input.all_columns, true),
    create_table: boolOr(input.create_table, true),
    where_condition: strOr(input.where_condition, ''),
    load_mode: loadModeOr(input.load_mode),
    slice_column: strOr(input.slice_column, ''),
    slice_days: intOr(input.slice_days, 2),
    delete_before: boolOr(input.delete_before, true),
    link_table: strOr(input.link_table, ''),
    link_col: strOr(input.link_col, ''),
    link_self: strOr(input.link_self, ''),
    extra_cols: extraCols,
  }
  return table
}

export interface SanitizedJobDraft {
  draft: JobDraft
  /** 被忽略的未知 / 敏感字段路径（最多 40 条）。 */
  ignoredFields: string[]
  /** 上述被忽略字段中命名敏感的字段路径。 */
  sensitiveFields: string[]
}

/**
 * 白名单反序列化：只取允许的 JobDraft / JobTableDraft / Column / ExtraCol 字段，其余全部忽略。
 * 返回 null = 结构不可信（非对象、tables 非数组、表项/列项类型不对），调用方应丢弃整条记录。
 * 未知字段不会进入返回的 draft，因此也不会在后续自动保存时被再次写入。
 */
export function sanitizeJobDraft(input: unknown): SanitizedJobDraft | null {
  if (!isPlainObject(input)) return null
  const report: DropReport = { ignored: new Set(), sensitive: new Set() }
  collectExtraKeys(input, DRAFT_KEYS, '', report)
  if (!Array.isArray(input.tables)) return null
  const tables: JobTableDraft[] = []
  for (let i = 0; i < input.tables.length; i++) {
    const t = sanitizeTable(input.tables[i], `tables[${i}]`, report)
    if (!t) return null
    tables.push(t)
  }
  const draft: JobDraft = {
    name: strOr(input.name, ''),
    source_conn_id: intOr(input.source_conn_id, 0),
    target_conn_id: intOr(input.target_conn_id, 0),
    target_db: strOr(input.target_db, ''),
    cron: strOr(input.cron, ''),
    enabled: boolOr(input.enabled, false),
    parallelism: intOr(input.parallelism, 4),
    verify_rows: boolOr(input.verify_rows, false),
    sla_minutes: intOr(input.sla_minutes, 0),
    alert_after_fails: intOr(input.alert_after_fails, 3),
    notify: notifyOr(input.notify),
    truncate_before: boolOr(input.truncate_before, false),
    tables,
  }
  return { draft, ignoredFields: [...report.ignored], sensitiveFields: [...report.sensitive] }
}

// ── TTL ───────────────────────────────────────────────────────────────────────

export interface DraftTtlSources {
  windowValue?: unknown
  localStorageValue?: string | null
}

/** 解析 TTL：window 覆盖 > localStorage 'd2x.draftTtlMs' > 默认 7 天；非正数 / 非数字忽略。 */
export function resolveDraftTtlMs(sources: DraftTtlSources = {}): number {
  const w = sources.windowValue
  if (typeof w === 'number' && Number.isFinite(w) && w > 0) return Math.trunc(w)
  const raw = sources.localStorageValue
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return Math.trunc(n)
  }
  return DEFAULT_JOB_DRAFT_TTL_MS
}

/** 浏览器环境读取 TTL 配置（localStorage 访问异常 / 隐私模式一律安全回落默认值）。 */
export function readDraftTtlMs(): number {
  let windowValue: unknown
  let localStorageValue: string | null = null
  try {
    if (typeof window !== 'undefined') {
      windowValue = (window as Window & { __D2X_DRAFT_TTL_MS__?: unknown })[JOB_DRAFT_TTL_WINDOW_KEY]
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof localStorage !== 'undefined') localStorageValue = localStorage.getItem(JOB_DRAFT_TTL_STORAGE_KEY)
  } catch {
    /* ignore */
  }
  return resolveDraftTtlMs({ windowValue, localStorageValue })
}

/** 读取防抖间隔：仅允许 window 测试覆盖（正数毫秒），否则用默认 300ms。 */
export function readDraftDebounceMs(): number {
  try {
    if (typeof window !== 'undefined') {
      const w = (window as Window & { __D2X_DRAFT_DEBOUNCE_MS__?: unknown })[JOB_DRAFT_DEBOUNCE_WINDOW_KEY]
      if (typeof w === 'number' && Number.isFinite(w) && w > 0) return Math.trunc(w)
    }
  } catch {
    /* ignore */
  }
  return JOB_DRAFT_DEBOUNCE_MS
}

// ── 记录解析 / 旧 schema 迁移 / 过期丢弃 ─────────────────────────────────────

export interface DraftParseContext {
  draftKey: string
  userScope: string
  now: number
  ttlMs: number
}

export type DraftReadResult =
  | {
      status: 'ok'
      record: JobDraftRecord
      ignoredFields: string[]
      sensitiveFields: string[]
      /** 非 null = 本次从该旧 schema 迁移而来（随后应写回新 schema）。 */
      migratedFrom: number | null
    }
  | { status: 'none' }
  | { status: 'expired' }
  | { status: 'invalid'; reason: string }
  | { status: 'incompatible'; reason: string }

function normalizeSaveState(v: unknown): JobDraftSaveState {
  return v === 'save-failed' || v === 'deps-pending' || v === 'unsaved' ? v : 'unsaved'
}

interface DerivedScope {
  scopeId: string
  jobId: number | null
  tempId: string | null
}

const TEMP_ID_PATTERN = /^(?:new:(?:page|dialog)|copy:\d+:(?:page|dialog))$/

function deriveScope(jobIdRaw: unknown, tempIdRaw: unknown): DerivedScope | null {
  const jobId = asPositiveInt(jobIdRaw)
  if (jobId != null) {
    if (tempIdRaw != null && tempIdRaw !== '') return null
    return { scopeId: `job:${jobId}`, jobId, tempId: null }
  }
  if (typeof tempIdRaw === 'string' && TEMP_ID_PATTERN.test(tempIdRaw)) {
    return { scopeId: tempIdRaw, jobId: null, tempId: tempIdRaw }
  }
  return null
}

function effectiveExpiresAt(savedAt: number, rawExpiresAt: unknown, ttlMs: number): number {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.trunc(ttlMs) : DEFAULT_JOB_DRAFT_TTL_MS
  const byTtl = savedAt + ttl
  const stored =
    typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0 ? Math.trunc(rawExpiresAt) : byTtl
  // 存储的过期时间只能比当前 TTL 更早（调短 TTL 立即生效；调长不回活旧记录）。
  return Math.min(stored, byTtl)
}

/** schema v0（旧版单对象）→ v1：同样走白名单，缺 baseServerVersion 的编辑草稿会进入冲突提示而不是静默覆盖。 */
function migrateLegacyRecord(raw: Record<string, unknown>, ctx: DraftParseContext): DraftReadResult {
  const report: DropReport = { ignored: new Set(), sensitive: new Set() }
  collectExtraKeys(raw, LEGACY_RECORD_KEYS, '', report)
  if (typeof raw.draftKey !== 'string' || raw.draftKey !== ctx.draftKey) return { status: 'invalid', reason: 'draft-key-mismatch' }
  if (typeof raw.userScope !== 'string' || raw.userScope !== ctx.userScope) return { status: 'invalid', reason: 'user-scope-mismatch' }
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt) || raw.savedAt <= 0) {
    return { status: 'invalid', reason: 'saved-at' }
  }
  const savedAt = Math.trunc(raw.savedAt)
  if (ctx.now > effectiveExpiresAt(savedAt, raw.expiresAt, ctx.ttlMs)) return { status: 'expired' }
  let bodyRaw: unknown = raw.draft
  if (bodyRaw === undefined && typeof raw.bodySnapshot === 'string') {
    try {
      bodyRaw = JSON.parse(raw.bodySnapshot)
    } catch {
      return { status: 'invalid', reason: 'body-json' }
    }
  }
  const sanitized = sanitizeJobDraft(bodyRaw)
  if (!sanitized) return { status: 'invalid', reason: 'body-shape' }
  for (const f of sanitized.ignoredFields) addReport(report, f)
  for (const f of sanitized.sensitiveFields) addReport(report, f)
  const scope = deriveScope(raw.jobId, raw.tempId)
  if (!scope) return { status: 'invalid', reason: 'scope' }
  if (draftKeyFor(ctx.userScope, scope.scopeId) !== ctx.draftKey) return { status: 'invalid', reason: 'scope-key' }

  const depsRaw = raw.upstreamIds !== undefined ? raw.upstreamIds : raw.depsSnapshot
  const deps = Array.isArray(depsRaw) ? normalizeIds(depsRaw.filter((x): x is number => typeof x === 'number')) : null
  const legacyBase =
    typeof raw.baseServerVersion === 'string'
      ? raw.baseServerVersion
      : typeof raw.baseUpdatedAt === 'string'
        ? `legacy:${raw.baseUpdatedAt}`
        : ''
  const record: JobDraftRecord = {
    schemaVersion: JOB_DRAFT_SCHEMA_VERSION,
    draftKey: ctx.draftKey,
    jobId: scope.jobId,
    tempId: scope.tempId,
    userScope: ctx.userScope,
    baseServerVersion: legacyBase,
    baseCreatedAt: typeof raw.baseCreatedAt === 'string' ? raw.baseCreatedAt : null,
    bodySnapshot: JSON.stringify(sanitized.draft),
    depsSnapshot: deps,
    savedAt,
    expiresAt: effectiveExpiresAt(savedAt, raw.expiresAt, ctx.ttlMs),
    saveState: normalizeSaveState(raw.saveState),
    revision: 0,
    writerTabId: null,
  }
  return {
    status: 'ok',
    record,
    ignoredFields: [...report.ignored],
    sensitiveFields: [...report.sensitive],
    migratedFrom: JOB_DRAFT_LEGACY_SCHEMA_VERSION,
  }
}

/**
 * 解析 IDB 里读出的原始值：
 * - 非对象 / 缺字段 / key 或 userScope 不匹配 / 非法 JSON / 结构不合法 → invalid（调用方丢弃记录）
 * - schemaVersion 更高（未来版本）→ incompatible（安全丢弃，不尝试解释）
 * - v0 / v1 → 白名单迁移为 v2；过期 → expired。
 * 永不抛异常（JSON.parse 失败也被捕获），不崩溃编辑页。
 */
export function parseStoredDraft(raw: unknown, ctx: DraftParseContext): DraftReadResult {
  if (raw === undefined || raw === null) return { status: 'none' }
  if (!isPlainObject(raw)) return { status: 'invalid', reason: 'record-not-object' }
  const versionRaw = raw.schemaVersion
  if (typeof versionRaw !== 'number' || !Number.isFinite(versionRaw)) return { status: 'invalid', reason: 'schema-version' }
  const version = Math.trunc(versionRaw)
  if (version === JOB_DRAFT_LEGACY_SCHEMA_VERSION) return migrateLegacyRecord(raw, ctx)
  if (version > JOB_DRAFT_SCHEMA_VERSION) return { status: 'incompatible', reason: `schema-${version}` }
  if (version !== JOB_DRAFT_V1_SCHEMA_VERSION && version !== JOB_DRAFT_SCHEMA_VERSION) {
    return { status: 'invalid', reason: 'schema-version' }
  }

  const report: DropReport = { ignored: new Set(), sensitive: new Set() }
  collectExtraKeys(raw, version === JOB_DRAFT_SCHEMA_VERSION ? RECORD_KEYS : V1_RECORD_KEYS, '', report)
  if (typeof raw.draftKey !== 'string' || raw.draftKey !== ctx.draftKey) return { status: 'invalid', reason: 'draft-key-mismatch' }
  if (typeof raw.userScope !== 'string' || raw.userScope !== ctx.userScope) {
    return { status: 'invalid', reason: 'user-scope-mismatch' }
  }
  const scope = deriveScope(raw.jobId, raw.tempId)
  if (!scope) return { status: 'invalid', reason: 'scope' }
  if (draftKeyFor(ctx.userScope, scope.scopeId) !== ctx.draftKey) return { status: 'invalid', reason: 'scope-key' }
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt) || raw.savedAt <= 0) {
    return { status: 'invalid', reason: 'saved-at' }
  }
  const savedAt = Math.trunc(raw.savedAt)
  if (ctx.now > effectiveExpiresAt(savedAt, raw.expiresAt, ctx.ttlMs)) return { status: 'expired' }
  if (typeof raw.bodySnapshot !== 'string') return { status: 'invalid', reason: 'body-json' }
  let body: unknown
  try {
    body = JSON.parse(raw.bodySnapshot)
  } catch {
    return { status: 'invalid', reason: 'body-json' }
  }
  const sanitized = sanitizeJobDraft(body)
  if (!sanitized) return { status: 'invalid', reason: 'body-shape' }
  for (const f of sanitized.ignoredFields) addReport(report, f)
  for (const f of sanitized.sensitiveFields) addReport(report, f)

  let deps: number[] | null = null
  if (Array.isArray(raw.depsSnapshot)) {
    deps = normalizeIds(raw.depsSnapshot.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)))
  } else if (raw.depsSnapshot !== null && raw.depsSnapshot !== undefined) {
    addReport(report, 'depsSnapshot')
  }
  if (typeof raw.baseServerVersion !== 'string') {
    // 缺失基线版本时用空串：编辑草稿会被判定为冲突，让用户显式选择，绝不静默覆盖。
    addReport(report, 'baseServerVersion')
  }
  let revision = 0
  let writerTabId: string | null = null
  if (version === JOB_DRAFT_SCHEMA_VERSION) {
    if (typeof raw.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0) {
      revision = Math.trunc(raw.revision)
    } else {
      addReport(report, 'revision')
    }
    if (typeof raw.writerTabId === 'string' && raw.writerTabId.trim() !== '') writerTabId = raw.writerTabId.trim().slice(0, 128)
    else if (raw.writerTabId !== null && raw.writerTabId !== undefined) addReport(report, 'writerTabId')
  }
  const record: JobDraftRecord = {
    schemaVersion: JOB_DRAFT_SCHEMA_VERSION,
    draftKey: ctx.draftKey,
    jobId: scope.jobId,
    tempId: scope.tempId,
    userScope: ctx.userScope,
    baseServerVersion: typeof raw.baseServerVersion === 'string' ? raw.baseServerVersion : '',
    baseCreatedAt: typeof raw.baseCreatedAt === 'string' ? raw.baseCreatedAt : null,
    bodySnapshot: JSON.stringify(sanitized.draft),
    depsSnapshot: deps,
    savedAt,
    expiresAt: effectiveExpiresAt(savedAt, raw.expiresAt, ctx.ttlMs),
    saveState: normalizeSaveState(raw.saveState),
    revision,
    writerTabId,
  }
  return {
    status: 'ok',
    record,
    ignoredFields: [...report.ignored],
    sensitiveFields: [...report.sensitive],
    migratedFrom: version === JOB_DRAFT_V1_SCHEMA_VERSION ? JOB_DRAFT_V1_SCHEMA_VERSION : null,
  }
}

// ── 写入记录（再次保证字段白名单） ───────────────────────────────────────────

export interface BuildDraftRecordInput {
  scope: JobDraftScope
  draft: JobDraft
  deps: number[] | null
  baseServerVersion: string
  baseCreatedAt: string | null
  saveState: JobDraftSaveState
  now: number
  ttlMs: number
  /** v2：新 revision（默认 1）；调用方在 CAS 写入时传入 previous + 1。 */
  revision?: number
  /** v2：写入实例随机 id（非敏感）。 */
  writerTabId?: string | null
}

/**
 * 构造要写入 IndexedDB 的记录：只包含 JobDraftRecord 的固定字段，body 经白名单序列化。
 * 绝不展开/保留调用方对象上的其他属性；不会带上任何凭证。
 */
export function buildDraftRecord(input: BuildDraftRecordInput): JobDraftRecord {
  const sanitized = sanitizeJobDraft(input.draft)
  if (!sanitized) throw new Error('无法序列化任务草稿：表单结构无效')
  const ttl = Number.isFinite(input.ttlMs) && input.ttlMs > 0 ? Math.trunc(input.ttlMs) : DEFAULT_JOB_DRAFT_TTL_MS
  const now = Number.isFinite(input.now) ? Math.trunc(input.now) : Date.now()
  const revision =
    typeof input.revision === 'number' && Number.isFinite(input.revision) && input.revision > 0 ? Math.trunc(input.revision) : 1
  const writerTabId =
    typeof input.writerTabId === 'string' && input.writerTabId.trim() !== '' ? input.writerTabId.trim().slice(0, 128) : null
  return {
    schemaVersion: JOB_DRAFT_SCHEMA_VERSION,
    draftKey: input.scope.draftKey,
    jobId: input.scope.jobId,
    tempId: input.scope.tempId,
    userScope: input.scope.userScope,
    baseServerVersion: typeof input.baseServerVersion === 'string' ? input.baseServerVersion : '',
    baseCreatedAt: typeof input.baseCreatedAt === 'string' ? input.baseCreatedAt : null,
    bodySnapshot: JSON.stringify(sanitized.draft),
    depsSnapshot: input.deps === null ? null : normalizeIds(input.deps),
    savedAt: now,
    expiresAt: now + ttl,
    saveState: input.saveState,
    revision,
    writerTabId,
  }
}

// ── 保存后的 saveState 状态迁移 ───────────────────────────────────────────────

export interface DraftSaveOutcome {
  bodySaved: boolean
  /** 依赖已同步：未变更 / PUT 成功（depsSkipped 时可能为 true）。 */
  depsOk: boolean
  depsSkipped: boolean
  bodyDirtyAfter: boolean
  depsDirtyAfter: boolean
  /** 本地是否已有待保留的依赖快照（例如恢复出来但本次依赖未能读取/保存）。 */
  hasPendingDepsSnapshot: boolean
  runFailed?: boolean
}

export interface DraftSaveDecision {
  action: 'clear' | 'keep'
  /** keep 时草稿的新 saveState；clear 时为 null。 */
  saveState: JobDraftSaveState | null
  /** 主体是否已保存到服务端（true 时草稿基线应推进到本次返回的 Job）。 */
  rebase: boolean
}

/**
 * 一次保存完成后的草稿处置：
 * - 主体失败 → 保留原基线草稿，saveState = save-failed；
 * - 主体成功但依赖失败 / 仍有未保存内容 → 保留（或仅保留依赖）草稿，基线推进到返回的 Job；
 * - 主体 + 依赖全部成功且无新修改 → 清理草稿（试跑失败不影响草稿，因为任务配置已全部保存）；
 * - 依赖被跳过（读取失败）且没有待保留的依赖快照 → 没有已知未保存内容，清理草稿。
 */
export function draftDecisionAfterSave(o: DraftSaveOutcome): DraftSaveDecision {
  if (!o.bodySaved) return { action: 'keep', saveState: 'save-failed', rebase: false }
  if (o.bodyDirtyAfter) return { action: 'keep', saveState: 'unsaved', rebase: true }
  if (o.depsSkipped) {
    return o.hasPendingDepsSnapshot
      ? { action: 'keep', saveState: 'deps-pending', rebase: true }
      : { action: 'clear', saveState: null, rebase: true }
  }
  if (o.depsDirtyAfter || !o.depsOk) return { action: 'keep', saveState: 'deps-pending', rebase: true }
  // runFailed 只影响试跑，不影响任务配置是否已保存。
  return { action: 'clear', saveState: null, rebase: true }
}

/** 编辑中自动保存时的 saveState：主体有改动 → unsaved；只有依赖未保存 → deps-pending。 */
export function draftSaveStateForEdit(input: { bodyDirty: boolean; depsDirty: boolean }): JobDraftSaveState {
  return input.bodyDirty ? 'unsaved' : input.depsDirty ? 'deps-pending' : 'unsaved'
}

/**
 * 浏览器 beforeunload 原生确认的触发条件（页面模式与弹窗模式共用，不再看 props.mode）：
 * 有未保存内容（主体 / 依赖 dirty）或关键保存请求进行中（saving / running / depsSaving → busy），
 * 且没有一次性放行信号（保存成功后的程序化跳转等）。保存完成 / 未修改 / 明确放弃后都不应触发。
 */
export function shouldGuardBeforeUnload(input: { dirty: boolean; busy: boolean; hasLeaveAllowance: boolean }): boolean {
  return !input.hasLeaveAllowance && (input.dirty || input.busy)
}
