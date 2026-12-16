// P0 草稿恢复：纯逻辑单元测试（白名单 / TTL / 迁移 / 冲突 / saveState / key 隔离 / beforeunload 条件）。
import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import type { Job } from '../../api'
import {
  DEFAULT_JOB_DRAFT_TTL_MS,
  JOB_DRAFT_SCHEMA_VERSION,
  buildDraftRecord,
  draftDecisionAfterSave,
  draftKeyFor,
  draftSaveStateForEdit,
  isDraftConflict,
  jobDraftScopeFor,
  jobDraftUserScope,
  parseStoredDraft,
  resolveDraftTtlMs,
  sanitizeJobDraft,
  serverConfigVersion,
  shouldGuardBeforeUnload,
  type JobDraftRecord,
  type JobDraftSaveState,
} from '../jobDraft'
import {
  draftFromJob,
  draftSnapshot,
  draftToPayload,
  emptyDraft,
  newTableDraft,
  normalizeIds,
  type ExtraCol,
  type JobDraft,
} from '../jobs'

/** 构造一份结构完整的服务端 Job（tables 带 extra_cols：后端会返回，但 api.ts 的 JobTable 类型未声明）。 */
function makeJob(overrides: Partial<Job> = {}): Job {
  type TableWithExtras = Job['tables'][number] & { extra_cols: ExtraCol[] }
  const table: TableWithExtras = {
    id: 101,
    source_schema: 'SAPDATA',
    source_table: 'T_0001',
    target_table: 'T_0001',
    columns: [
      { src: 'MANDT', dst: 'MANDT', data_type: 'varchar(3)' },
      { src: 'MATNR', dst: 'MATNR', data_type: 'varchar(40)' },
    ],
    all_columns: false,
    create_table: true,
    where_condition: "MANDT = '100'",
    load_mode: 'full',
    slice_column: null,
    slice_days: 2,
    delete_before: true,
    link_table: null,
    link_col: null,
    link_self: null,
    extra_cols: [{ name: 'upper_matnr', expr: 'UPPER(MATNR)' }],
  }
  const base: Job = {
    id: 279,
    name: 'qa_seed_job',
    source_conn_id: 1,
    target_conn_id: 3,
    target_db: 'warehouses',
    cron: '*/15 * * * *',
    enabled: true,
    parallelism: 4,
    verify_rows: true,
    sla_minutes: 0,
    alert_after_fails: 3,
    notify: 'fail',
    parent_id: null,
    tables: [table],
    created_at: '2026-12-01T00:00:00+08:00',
  }
  return { ...base, ...overrides }
}

const NOW = 1_800_000_000_000

function editScope(jobId = 279, userScope = 'user:7') {
  return jobDraftScopeFor({ mode: 'page', userScope, jobId })
}

function makeRecord(job: Job, overrides: Partial<JobDraftRecord> = {}, userScope = 'user:7'): JobDraftRecord {
  const scope = editScope(job.id, userScope)
  return {
    ...buildDraftRecord({
      scope,
      draft: draftFromJob(job),
      deps: [],
      baseServerVersion: serverConfigVersion(job),
      baseCreatedAt: job.created_at,
      saveState: 'unsaved',
      now: NOW,
      ttlMs: DEFAULT_JOB_DRAFT_TTL_MS,
    }),
    ...overrides,
  }
}

function parseCtx(rec: Pick<JobDraftRecord, 'draftKey' | 'userScope'>, now = NOW, ttlMs = DEFAULT_JOB_DRAFT_TTL_MS) {
  return { draftKey: rec.draftKey, userScope: rec.userScope, now, ttlMs }
}

describe('草稿白名单序列化', () => {
  it('draft / table / column / extra_col 上注入的 password/token/secret/authorization 全部被丢弃', () => {
    const job = makeJob()
    const draft = draftFromJob(job) as JobDraft & Record<string, unknown>
    const tainted = {
      ...draft,
      password: 'P@ssw0rd-draft',
      token: 'tok-draft-123',
      secret: 'secret-draft-456',
      authorization: 'Bearer draft-auth-789',
      headers: { authorization: 'Bearer nested-header' },
      tables: draft.tables.map((t) => ({
        ...t,
        password: 'P@ssw0rd-table',
        token: 'tok-table',
        columns: t.columns.map((c) => ({ ...c, secret: 'secret-column', token: 'tok-column' })),
        extra_cols: t.extra_cols.map((e) => ({ ...e, authorization: 'Bearer extra-col' })),
      })),
    }
    const sanitized = sanitizeJobDraft(tainted)
    expect(sanitized).not.toBeNull()
    const text = JSON.stringify(sanitized!.draft)
    for (const bad of [
      'P@ssw0rd-draft',
      'tok-draft-123',
      'secret-draft-456',
      'Bearer draft-auth-789',
      'nested-header',
      'P@ssw0rd-table',
      'tok-table',
      'secret-column',
      'tok-column',
      'Bearer extra-col',
    ]) {
      expect(text).not.toContain(bad)
    }
    expect(text).not.toMatch(/password|token|secret|authorization|headers/i)
    // 被忽略字段路径 + 敏感字段计数用于「已忽略未知/敏感字段」提示
    expect(sanitized!.ignoredFields).toEqual(
      expect.arrayContaining([
        'password',
        'token',
        'secret',
        'authorization',
        'headers',
        'tables[0].password',
        'tables[0].token',
        'tables[0].columns[0].secret',
        'tables[0].extra_cols[0].authorization',
      ]),
    )
    expect(sanitized!.sensitiveFields).toEqual(
      expect.arrayContaining(['password', 'token', 'secret', 'authorization', 'tables[0].password']),
    )
    // 合法字段仍完整保留
    expect(sanitized!.draft.name).toBe(job.name)
    expect(sanitized!.draft.tables[0].columns).toHaveLength(2)
    expect(sanitized!.draft.tables[0].extra_cols).toEqual([{ name: 'upper_matnr', expr: 'UPPER(MATNR)' }])
  })

  it('buildDraftRecord 生成的 JSON 只含白名单字段与值，不含注入的凭证；record 级未知字段也不被复制', () => {
    const job = makeJob()
    const tainted = {
      ...draftFromJob(job),
      password: 'rec-level-pass',
      token: 'rec-level-token',
      secret: 'rec-level-secret',
      authorization: 'Bearer rec-level-auth',
    } as unknown as JobDraft
    const rec = buildDraftRecord({
      scope: editScope(),
      draft: tainted,
      deps: [11, 2, 11],
      baseServerVersion: serverConfigVersion(job),
      baseCreatedAt: job.created_at,
      saveState: 'unsaved',
      now: NOW,
      ttlMs: DEFAULT_JOB_DRAFT_TTL_MS,
    })
    const text = JSON.stringify(rec)
    for (const bad of ['rec-level-pass', 'rec-level-token', 'rec-level-secret', 'Bearer rec-level-auth']) {
      expect(text).not.toContain(bad)
    }
    expect(text).not.toMatch(/password|token|secret|authorization/i)
    expect(Object.keys(rec).sort()).toEqual(
      [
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
      ].sort(),
    )
    expect(rec.depsSnapshot).toEqual([2, 11])
    expect(rec.expiresAt).toBe(NOW + DEFAULT_JOB_DRAFT_TTL_MS)

    // 被篡改的整条记录：顶层额外 password / token / headers 不被带进解析结果
    const tampered = { ...rec, password: 'top-pass', token: 'top-token', headers: { authorization: 'Bearer top' } }
    const parsed = parseStoredDraft(tampered, parseCtx(rec))
    expect(parsed.status).toBe('ok')
    if (parsed.status === 'ok') {
      const out = JSON.stringify(parsed.record)
      for (const bad of ['top-pass', 'top-token', 'Bearer top']) expect(out).not.toContain(bad)
      expect(parsed.ignoredFields).toEqual(expect.arrayContaining(['password', 'token', 'headers']))
      expect(parsed.sensitiveFields).toEqual(expect.arrayContaining(['password', 'token']))
    }
  })

  it('结构不可信（非对象 / tables 非数组 / 列项不是对象）→ 返回 null，调用方整条丢弃', () => {
    expect(sanitizeJobDraft(null)).toBeNull()
    expect(sanitizeJobDraft('text')).toBeNull()
    expect(sanitizeJobDraft([])).toBeNull()
    expect(sanitizeJobDraft({ name: 'x', tables: 'nope' })).toBeNull()
    expect(sanitizeJobDraft({ name: 'x', tables: [{ source_schema: 'S', source_table: 'T', columns: 'bad' }] })).toBeNull()
    expect(sanitizeJobDraft({ name: 'x', tables: [{ source_schema: 'S', source_table: 'T', extra_cols: [42] }] })).toBeNull()
  })

  it('恢复后与服务端 baseline 逐字节一致（键顺序稳定）→ 只恢复主体不会误报 dirty', () => {
    const job = makeJob()
    const serverDraft = draftFromJob(job)
    const baseline = draftSnapshot(serverDraft)
    const rec = buildDraftRecord({
      scope: editScope(),
      draft: serverDraft,
      deps: [3, 1],
      baseServerVersion: serverConfigVersion(job),
      baseCreatedAt: job.created_at,
      saveState: 'unsaved',
      now: NOW,
      ttlMs: DEFAULT_JOB_DRAFT_TTL_MS,
    })
    const parsed = JSON.parse(rec.bodySnapshot) as unknown
    const sanitized = sanitizeJobDraft(parsed)
    expect(sanitized).not.toBeNull()
    expect(draftSnapshot(sanitized!.draft)).toBe(baseline)
    // 模拟 JobForm：reactive(emptyDraft) 经 Object.assign 回填服务端数据，再 Object.assign 恢复草稿
    const live = reactive(draftFromJob(job))
    Object.assign(live, sanitized!.draft)
    expect(draftSnapshot(live)).toBe(baseline)
    expect(draftToPayload(live)).toEqual(draftToPayload(draftFromJob(job)))
  })

  it('新建任务的空表草稿（无 id 的新表 / 多张表）也能稳定往返', () => {
    const draft = emptyDraft()
    draft.name = 'new-draft'
    const t1 = newTableDraft('SAPDATA', 'VBAP')
    t1.columns = [{ src: 'VBELN', dst: 'VBELN', data_type: 'varchar(10)' }]
    t1.extra_cols = [{ name: 'k', expr: "'x'" }]
    const t2 = newTableDraft('SAPDATA', 'VBAK')
    draft.tables = [t1, t2]
    const baseline = draftSnapshot(draft)
    const rec = buildDraftRecord({
      scope: jobDraftScopeFor({ mode: 'page', userScope: 'local', jobId: null, copySourceId: null }),
      draft,
      deps: null,
      baseServerVersion: '',
      baseCreatedAt: null,
      saveState: 'unsaved',
      now: NOW,
      ttlMs: DEFAULT_JOB_DRAFT_TTL_MS,
    })
    const restored = sanitizeJobDraft(JSON.parse(rec.bodySnapshot) as unknown)!.draft
    expect(draftSnapshot(restored)).toBe(baseline)
    expect(restored.tables[0].id).toBeUndefined()
    expect(restored.tables[1].id).toBeUndefined()
  })
})

describe('TTL 与过期', () => {
  it('默认 7 天；window 覆盖 > localStorage > 默认；非法值忽略', () => {
    expect(DEFAULT_JOB_DRAFT_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000)
    expect(resolveDraftTtlMs()).toBe(DEFAULT_JOB_DRAFT_TTL_MS)
    expect(resolveDraftTtlMs({ localStorageValue: '60000' })).toBe(60000)
    expect(resolveDraftTtlMs({ windowValue: 12345, localStorageValue: '60000' })).toBe(12345)
    expect(resolveDraftTtlMs({ localStorageValue: 'not-a-number' })).toBe(DEFAULT_JOB_DRAFT_TTL_MS)
    expect(resolveDraftTtlMs({ windowValue: -1, localStorageValue: '-5' })).toBe(DEFAULT_JOB_DRAFT_TTL_MS)
    expect(resolveDraftTtlMs({ windowValue: 0, localStorageValue: '0' })).toBe(DEFAULT_JOB_DRAFT_TTL_MS)
    expect(resolveDraftTtlMs({ windowValue: Number.NaN })).toBe(DEFAULT_JOB_DRAFT_TTL_MS)
  })

  it('savedAt + TTL 之前可恢复，之后 expired；调短 TTL 立即生效', () => {
    const job = makeJob()
    const rec = makeRecord(job, {}, 'user:7')
    expect(rec.expiresAt).toBe(NOW + DEFAULT_JOB_DRAFT_TTL_MS)
    expect(parseStoredDraft(rec, parseCtx(rec, NOW + DEFAULT_JOB_DRAFT_TTL_MS - 1)).status).toBe('ok')
    expect(parseStoredDraft(rec, parseCtx(rec, NOW + DEFAULT_JOB_DRAFT_TTL_MS + 1)).status).toBe('expired')
    // 当前配置 TTL 缩短到 1 秒：即便记录里 expiresAt 还在 7 天后，也立即过期
    expect(parseStoredDraft(rec, parseCtx(rec, NOW + 1001, 1000)).status).toBe('expired')
    expect(parseStoredDraft(rec, parseCtx(rec, NOW + 999, 1000)).status).toBe('ok')
  })

  it('缺少 expiresAt 的旧记录按 savedAt + ttl 兜底；savedAt 非法 → invalid', () => {
    const job = makeJob()
    const rec = makeRecord(job)
    const { expiresAt: _drop, ...withoutExpiry } = rec
    expect(parseStoredDraft(withoutExpiry, parseCtx(rec, NOW + 1000, 2000)).status).toBe('ok')
    expect(parseStoredDraft(withoutExpiry, parseCtx(rec, NOW + 2001, 2000)).status).toBe('expired')
    expect(parseStoredDraft({ ...rec, savedAt: 0 }, parseCtx(rec)).status).toBe('invalid')
    expect(parseStoredDraft({ ...rec, savedAt: 'yesterday' }, parseCtx(rec)).status).toBe('invalid')
  })
})

describe('schema 迁移 / 非法记录安全丢弃', () => {
  it('v0 旧 schema 记录按白名单迁移为 v1；缺 baseServerVersion 的编辑草稿进入冲突（不静默覆盖）', () => {
    const job = makeJob()
    const rec = makeRecord(job)
    const legacy = {
      schemaVersion: 0,
      draftKey: rec.draftKey,
      jobId: job.id,
      userScope: rec.userScope,
      savedAt: NOW - 1000,
      draft: { ...draftFromJob(job), password: 'legacy-password', token: 'legacy-token' },
      upstreamIds: [5, 2, 5],
      password: 'legacy-top-secret',
    }
    const parsed = parseStoredDraft(legacy, parseCtx(rec, NOW))
    expect(parsed.status).toBe('ok')
    if (parsed.status !== 'ok') return
    expect(parsed.migratedFrom).toBe(0)
    expect(parsed.record.schemaVersion).toBe(JOB_DRAFT_SCHEMA_VERSION)
    expect(parsed.record.baseServerVersion).toBe('')
    expect(parsed.record.depsSnapshot).toEqual([2, 5])
    expect(JSON.stringify(parsed.record)).not.toMatch(/legacy-password|legacy-token|legacy-top-secret/)
    expect(parsed.ignoredFields).toEqual(expect.arrayContaining(['password', 'token']))
    // 缺失基线版本的编辑草稿必须冲突，提示用户选择，而不是直接套用
    expect(isDraftConflict(parsed.record, editScope(job.id, rec.userScope), serverConfigVersion(job))).toBe(true)
  })

  it('v0 带 baseUpdatedAt 时迁移为 legacy:<值>（仍与当前版本冲突，只用于展示）/ 带 baseServerVersion 时保留', () => {
    const job = makeJob()
    const rec = makeRecord(job)
    const v0 = {
      schemaVersion: 0,
      draftKey: rec.draftKey,
      jobId: job.id,
      userScope: rec.userScope,
      savedAt: NOW - 1000,
      draft: draftFromJob(job),
      upstreamIds: [],
      baseUpdatedAt: '2026-12-01T00:00:00+08:00',
    }
    const migrated = parseStoredDraft(v0, parseCtx(rec, NOW))
    expect(migrated.status).toBe('ok')
    if (migrated.status === 'ok') {
      expect(migrated.record.baseServerVersion).toBe('legacy:2026-12-01T00:00:00+08:00')
      expect(isDraftConflict(migrated.record, editScope(job.id, rec.userScope), serverConfigVersion(job))).toBe(true)
    }
    const withBase = parseStoredDraft({ ...v0, baseServerVersion: rec.baseServerVersion }, parseCtx(rec, NOW))
    expect(withBase.status).toBe('ok')
    if (withBase.status === 'ok') {
      expect(withBase.record.baseServerVersion).toBe(rec.baseServerVersion)
      expect(isDraftConflict(withBase.record, editScope(job.id, rec.userScope), serverConfigVersion(job))).toBe(false)
    }
  })

  it('非法 JSON / 结构不合法 / 缺失关键字段 / 未来 schema / 负 schema 各自安全拒绝，不抛异常', () => {
    const job = makeJob()
    const rec = makeRecord(job)
    const ctx = parseCtx(rec)
    expect(parseStoredDraft({ ...rec, bodySnapshot: '{not-json' }, ctx)).toMatchObject({ status: 'invalid', reason: 'body-json' })
    expect(parseStoredDraft({ ...rec, bodySnapshot: JSON.stringify({ name: 'x', tables: 'bad' }) }, ctx)).toMatchObject({
      status: 'invalid',
      reason: 'body-shape',
    })
    expect(parseStoredDraft({ ...rec, bodySnapshot: 42 }, ctx)).toMatchObject({ status: 'invalid', reason: 'body-json' })
    expect(parseStoredDraft({ ...rec, schemaVersion: JOB_DRAFT_SCHEMA_VERSION + 1 }, ctx)).toMatchObject({ status: 'incompatible' })
    expect(parseStoredDraft({ ...rec, schemaVersion: -1 }, ctx)).toMatchObject({ status: 'invalid' })
    expect(parseStoredDraft({ ...rec, schemaVersion: '1' }, ctx)).toMatchObject({ status: 'invalid' })
    expect(parseStoredDraft('{bad}', ctx)).toMatchObject({ status: 'invalid' })
    expect(parseStoredDraft({ ...rec, draftKey: 'other-key' }, ctx)).toMatchObject({ status: 'invalid', reason: 'draft-key-mismatch' })
    expect(parseStoredDraft({ ...rec, userScope: 'user:8' }, ctx)).toMatchObject({ status: 'invalid', reason: 'user-scope-mismatch' })
    expect(parseStoredDraft({ ...rec, jobId: null, tempId: null }, ctx)).toMatchObject({ status: 'invalid', reason: 'scope' })
    // 把 job 279 的记录内容套到 job 280 的 key：scope-key 不一致
    const otherKey = draftKeyFor('user:7', 'job:280')
    expect(parseStoredDraft({ ...rec, draftKey: otherKey }, { ...ctx, draftKey: otherKey })).toMatchObject({
      status: 'invalid',
      reason: 'scope-key',
    })
    expect(parseStoredDraft(rec, { ...ctx, now: rec.expiresAt + 1 })).toMatchObject({ status: 'expired' })
  })

  it('saveState 未知值回落为 unsaved；合法值保留', () => {
    const job = makeJob()
    const rec = makeRecord(job, { saveState: 'deps-pending' })
    const keep = parseStoredDraft(rec, parseCtx(rec))
    expect(keep.status).toBe('ok')
    if (keep.status === 'ok') expect(keep.record.saveState).toBe('deps-pending')
    const fallback = parseStoredDraft({ ...rec, saveState: 'weird-state' }, parseCtx(rec))
    expect(fallback.status).toBe('ok')
    if (fallback.status === 'ok') expect(fallback.record.saveState).toBe('unsaved')
  })
})

describe('用户 / 任务 / 新建任务 key 隔离与稳定', () => {
  it('userScope 只来自 user.id / username / AUTH=off local；未识别用 anon；不含 token', () => {
    expect(jobDraftUserScope({ user: { id: 42, username: 'Alice' }, mode: 'on' })).toBe('user:42')
    expect(jobDraftUserScope({ user: { id: null, username: ' Alice ' }, mode: 'on' })).toBe('username:alice')
    expect(jobDraftUserScope({ user: { id: 0, username: 'bob' }, mode: 'on' })).toBe('username:bob')
    expect(jobDraftUserScope({ user: null, mode: 'off' })).toBe('local')
    expect(jobDraftUserScope({ user: null, mode: 'on' })).toBe('anon')
    expect(jobDraftUserScope({ user: null, mode: 'unknown' })).toBe('anon')
    expect(jobDraftUserScope(null)).toBe('anon')
    // 即使会话对象上意外带了 token 字段，也不会进入 userScope / key
    const withToken = { user: { id: 42, username: 'Alice' }, mode: 'on', token: 'super-secret-token' }
    const scope = jobDraftScopeFor({ mode: 'page', userScope: jobDraftUserScope(withToken), jobId: 279 })
    expect(JSON.stringify(scope)).not.toContain('super-secret-token')
    expect(scope.userScope).toBe('user:42')
  })

  it('job / user / 入口维度互相隔离且同一入口 key 稳定', () => {
    const a1 = jobDraftScopeFor({ mode: 'page', userScope: 'user:1', jobId: 279 })
    const a2 = jobDraftScopeFor({ mode: 'page', userScope: 'user:1', jobId: 279 })
    expect(a1).toEqual(a2)
    expect(a1.scopeId).toBe('job:279')
    expect(a1.tempId).toBeNull()
    const b = jobDraftScopeFor({ mode: 'page', userScope: 'user:2', jobId: 279 })
    expect(b.draftKey).not.toBe(a1.draftKey)
    const otherJob = jobDraftScopeFor({ mode: 'page', userScope: 'user:1', jobId: 280 })
    expect(otherJob.draftKey).not.toBe(a1.draftKey)
    // 同一任务从整页 / 弹框编辑共享同一个 key（刷新 / 换入口都能恢复）
    const viaDialog = jobDraftScopeFor({ mode: 'dialog', userScope: 'user:1', jobId: 279 })
    expect(viaDialog.draftKey).toBe(a1.draftKey)

    const newPage = jobDraftScopeFor({ mode: 'page', userScope: 'local', jobId: null })
    const newDialog = jobDraftScopeFor({ mode: 'dialog', userScope: 'local', jobId: null })
    expect(newPage).toMatchObject({ scopeId: 'new:page', tempId: 'new:page', jobId: null })
    expect(newDialog).toMatchObject({ scopeId: 'new:dialog', tempId: 'new:dialog', jobId: null })
    expect(newPage.draftKey).not.toBe(newDialog.draftKey)
    expect(jobDraftScopeFor({ mode: 'page', userScope: 'local', jobId: null }).draftKey).toBe(newPage.draftKey)
    const copyDialog = jobDraftScopeFor({ mode: 'dialog', userScope: 'local', jobId: null, copySourceId: 279 })
    expect(copyDialog).toMatchObject({ scopeId: 'copy:279:dialog', tempId: 'copy:279:dialog', jobId: null })
    expect(copyDialog.draftKey).toBe(jobDraftScopeFor({ mode: 'dialog', userScope: 'local', jobId: null, copySourceId: 279 }).draftKey)
    expect(copyDialog.draftKey).not.toBe(newDialog.draftKey)
    expect(draftKeyFor('user:1', 'job:279')).toBe(a1.draftKey)
    // 编辑已有任务优先于 copySourceId
    expect(jobDraftScopeFor({ mode: 'dialog', userScope: 'local', jobId: 12, copySourceId: 279 }).scopeId).toBe('job:12')
  })

  it('另一用户的记录内容无法用本用户 key / ctx 解析', () => {
    const job = makeJob()
    const recA = makeRecord(job, {}, 'user:1')
    const ctxB = { draftKey: draftKeyFor('user:2', `job:${job.id}`), userScope: 'user:2', now: NOW, ttlMs: DEFAULT_JOB_DRAFT_TTL_MS }
    expect(parseStoredDraft(recA, ctxB)).toMatchObject({ status: 'invalid' })
  })
})

describe('服务端版本哈希与冲突判定', () => {
  it('相同规范化配置 → 相同哈希；改任意可保存字段 → 不同哈希', () => {
    const base = makeJob()
    const same = makeJob()
    expect(serverConfigVersion(base)).toBe(serverConfigVersion(same))
    expect(serverConfigVersion(base)).toMatch(/^jobv1-[0-9a-f]{16}$/)

    // null / undefined / '' 的等价规范化不应造成误报
    const normalized = makeJob({
      notify: 'fail',
      tables: base.tables.map((t) => ({
        ...t,
        where_condition: "MANDT = '100'",
        create_table: undefined,
        slice_column: null,
        link_table: null,
        link_col: null,
        link_self: null,
      })),
    })
    expect(serverConfigVersion(normalized)).toBe(serverConfigVersion(base))
    expect(serverConfigVersion(makeJob({ notify: null }))).toBe(serverConfigVersion(makeJob({ notify: '' })))
    expect(
      serverConfigVersion(makeJob({ tables: base.tables.map((t) => ({ ...t, where_condition: null })) })),
    ).toBe(serverConfigVersion(makeJob({ tables: base.tables.map((t) => ({ ...t, where_condition: '' })) })))

    // 真实配置变化必须改变版本
    expect(serverConfigVersion(makeJob({ name: 'renamed' }))).not.toBe(serverConfigVersion(base))
    expect(serverConfigVersion(makeJob({ enabled: false }))).not.toBe(serverConfigVersion(base))
    expect(serverConfigVersion(makeJob({ cron: '0 0 * * *' }))).not.toBe(serverConfigVersion(base))
    expect(serverConfigVersion(makeJob({ parallelism: 8 }))).not.toBe(serverConfigVersion(base))
    expect(serverConfigVersion(makeJob({ target_db: 'other_db' }))).not.toBe(serverConfigVersion(base))
    expect(serverConfigVersion(makeJob({ created_at: '2026-12-02T00:00:00+08:00' }))).not.toBe(serverConfigVersion(base))
    const changedTables = makeJob({
      tables: base.tables.map((t) => ({ ...t, where_condition: "MANDT = '200'" })),
    })
    expect(serverConfigVersion(changedTables)).not.toBe(serverConfigVersion(base))
    const changedColumns = makeJob({
      tables: base.tables.map((t) => ({ ...t, columns: [{ src: 'MANDT', dst: 'MANDT_X', data_type: 'varchar(3)' }] })),
    })
    expect(serverConfigVersion(changedColumns)).not.toBe(serverConfigVersion(base))
    // extra_cols（api.ts 未声明但后端返回）也进入版本哈希
    const changedExtra = makeJob({
      tables: base.tables.map((t) => ({
        ...t,
        extra_cols: [{ name: 'other', expr: 'LOWER(MATNR)' }],
      })),
    })
    expect(serverConfigVersion(changedExtra)).not.toBe(serverConfigVersion(base))
  })

  it('isDraftConflict：同版本不冲突；旧基线 / 任务不匹配 / 缺基线冲突；新建 / 复制永不冲突', () => {
    const job = makeJob()
    const rec = makeRecord(job)
    const scope = editScope(job.id, rec.userScope)
    const current = serverConfigVersion(job)
    expect(isDraftConflict(rec, scope, current)).toBe(false)
    expect(isDraftConflict({ ...rec, baseServerVersion: 'jobv1-old' }, scope, current)).toBe(true)
    expect(isDraftConflict({ ...rec, baseServerVersion: '' }, scope, current)).toBe(true)
    expect(isDraftConflict({ ...rec, jobId: 280 }, scope, current)).toBe(true)

    const newScope = jobDraftScopeFor({ mode: 'dialog', userScope: 'user:7', jobId: null })
    const newRec = buildDraftRecord({
      scope: newScope,
      draft: draftFromJob(job),
      deps: [],
      baseServerVersion: '',
      baseCreatedAt: null,
      saveState: 'unsaved',
      now: NOW,
      ttlMs: DEFAULT_JOB_DRAFT_TTL_MS,
    })
    expect(isDraftConflict(newRec, newScope, 'whatever-server-version')).toBe(false)
    // 新建作用域里出现 jobId 的记录（不应发生）按冲突处理
    expect(isDraftConflict({ ...newRec, jobId: 279 }, newScope, '')).toBe(true)
  })
})

describe('保存后 saveState 状态迁移与 beforeunload 条件', () => {
  const base = {
    bodySaved: true,
    depsOk: true,
    depsSkipped: false,
    bodyDirtyAfter: false,
    depsDirtyAfter: false,
    hasPendingDepsSnapshot: false,
  }

  it('主体失败 → 保留原基线（save-failed）；主体成功依赖失败 → 仅保留依赖（deps-pending，rebase）', () => {
    expect(draftDecisionAfterSave({ ...base, bodySaved: false })).toEqual({ action: 'keep', saveState: 'save-failed', rebase: false })
    expect(draftDecisionAfterSave({ ...base, depsOk: false, depsDirtyAfter: true })).toEqual({
      action: 'keep',
      saveState: 'deps-pending',
      rebase: true,
    })
    // 即便 depsDirtyAfter 因状态原因没算出来，!depsOk 仍保留 deps-pending
    expect(draftDecisionAfterSave({ ...base, depsOk: false })).toMatchObject({ action: 'keep', saveState: 'deps-pending' })
  })

  it('主体+依赖全部成功 → 清理（试跑失败不影响）；保存期间又有主体修改 → 保留 unsaved', () => {
    expect(draftDecisionAfterSave(base)).toEqual({ action: 'clear', saveState: null, rebase: true })
    expect(draftDecisionAfterSave({ ...base, runFailed: true })).toEqual({ action: 'clear', saveState: null, rebase: true })
    expect(draftDecisionAfterSave({ ...base, bodyDirtyAfter: true })).toEqual({ action: 'keep', saveState: 'unsaved', rebase: true })
    expect(draftDecisionAfterSave({ ...base, bodyDirtyAfter: true, depsOk: false, depsDirtyAfter: true })).toMatchObject({
      action: 'keep',
      saveState: 'unsaved',
    })
  })

  it('依赖被跳过：没有待保留依赖快照 → 清理；有待保留依赖快照 → deps-pending', () => {
    expect(draftDecisionAfterSave({ ...base, depsSkipped: true, depsOk: true })).toEqual({
      action: 'clear',
      saveState: null,
      rebase: true,
    })
    expect(draftDecisionAfterSave({ ...base, depsSkipped: true, depsOk: true, hasPendingDepsSnapshot: true })).toEqual({
      action: 'keep',
      saveState: 'deps-pending',
      rebase: true,
    })
  })

  it('编辑中自动保存的 saveState：主体 dirty → unsaved；仅依赖 dirty → deps-pending', () => {
    expect(draftSaveStateForEdit({ bodyDirty: true, depsDirty: false })).toBe('unsaved')
    expect(draftSaveStateForEdit({ bodyDirty: true, depsDirty: true })).toBe('unsaved')
    expect(draftSaveStateForEdit({ bodyDirty: false, depsDirty: true })).toBe('deps-pending')
    const valid: JobDraftSaveState[] = ['unsaved', 'save-failed', 'deps-pending']
    expect(valid).toContain(draftSaveStateForEdit({ bodyDirty: false, depsDirty: true }))
  })

  it('beforeunload 条件：dirty 或 busy 且无一次性放行才拦截；页面/弹窗模式不再区分', () => {
    expect(shouldGuardBeforeUnload({ dirty: false, busy: false, hasLeaveAllowance: false })).toBe(false)
    expect(shouldGuardBeforeUnload({ dirty: true, busy: false, hasLeaveAllowance: false })).toBe(true)
    expect(shouldGuardBeforeUnload({ dirty: false, busy: true, hasLeaveAllowance: false })).toBe(true)
    expect(shouldGuardBeforeUnload({ dirty: true, busy: true, hasLeaveAllowance: false })).toBe(true)
    expect(shouldGuardBeforeUnload({ dirty: true, busy: false, hasLeaveAllowance: true })).toBe(false)
    expect(shouldGuardBeforeUnload({ dirty: false, busy: true, hasLeaveAllowance: true })).toBe(false)
    expect(shouldGuardBeforeUnload({ dirty: true, busy: true, hasLeaveAllowance: true })).toBe(false)
  })

  it('normalizeIds 去重升序（依赖快照稳定）', () => {
    expect(normalizeIds([5, 2, 5, 0, -1, 3.9])).toEqual([2, 3, 5])
  })
})
