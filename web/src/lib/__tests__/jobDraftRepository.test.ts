// P0 草稿恢复：IndexedDB 存取层测试（fake-indexeddb）：写读删、过期/非法记录安全丢弃、v0 迁移写回、失败语义。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import fakeIndexedDB from 'fake-indexeddb'
import type { Job } from '../../api'
import {
  JOB_DRAFT_DB_NAME,
  buildDraftRecord,
  draftKeyFor,
  jobDraftScopeFor,
  serverConfigVersion,
  type JobDraftRecord,
} from '../jobDraft'
import { draftFromJob } from '../jobs'
import {
  JobDraftStorageError,
  deleteJobDraft,
  draftStorageErrorHint,
  getRawJobDraft,
  putJobDraft,
  readJobDraft,
} from '../jobDraftRepository'

const NOW = 1_800_000_000_000
const TTL = 60_000

function makeJob(jobId = 7): Job {
  return {
    id: jobId,
    name: `qa_draft_job_${jobId}`,
    source_conn_id: 1,
    target_conn_id: 3,
    target_db: 'warehouses',
    cron: '*/15 * * * *',
    enabled: false,
    parallelism: 4,
    verify_rows: true,
    sla_minutes: 0,
    alert_after_fails: 3,
    notify: null,
    parent_id: null,
    tables: [
      {
        id: 100 + jobId,
        source_schema: 'SAPDATA',
        source_table: 'T_0001',
        target_table: 'T_0001',
        columns: [{ src: 'MANDT', dst: 'MANDT', data_type: 'varchar(3)' }],
        all_columns: false,
        create_table: true,
        where_condition: null,
        load_mode: 'full',
        slice_column: null,
        slice_days: 2,
        delete_before: true,
        link_table: null,
        link_col: null,
        link_self: null,
      },
    ],
    created_at: '2026-12-01T00:00:00+08:00',
  }
}

function makeRecord(opts: { userScope?: string; jobId?: number; now?: number; ttlMs?: number } = {}): JobDraftRecord {
  const job = makeJob(opts.jobId ?? 7)
  const userScope = opts.userScope ?? 'user:1'
  const scope = jobDraftScopeFor({ mode: 'page', userScope, jobId: job.id })
  return buildDraftRecord({
    scope,
    draft: { ...draftFromJob(job), name: '草稿中的名字' },
    deps: [3],
    baseServerVersion: serverConfigVersion(job),
    baseCreatedAt: job.created_at,
    saveState: 'unsaved',
    now: opts.now ?? NOW,
    ttlMs: opts.ttlMs ?? TTL,
  })
}

let originalFactory: PropertyDescriptor | undefined

async function wipeDb(): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(JOB_DRAFT_DB_NAME)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

beforeAll(() => {
  originalFactory = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDB, configurable: true, writable: true })
})

afterAll(() => {
  if (originalFactory) Object.defineProperty(globalThis, 'indexedDB', originalFactory)
  else Reflect.deleteProperty(globalThis, 'indexedDB')
})

beforeEach(async () => {
  await wipeDb()
})

describe('IndexedDB 草稿存取', () => {
  it('put → read 成功；读取只返回白名单 record；delete 后为 none', async () => {
    const rec = makeRecord()
    await putJobDraft(rec)
    const raw = await getRawJobDraft(rec.draftKey)
    expect(raw).toBeTruthy()
    const result = await readJobDraft(rec.draftKey, { userScope: 'user:1', now: NOW + 1000, ttlMs: TTL })
    expect(result.status).toBe('ok')
    if (result.status === 'ok') {
      expect(result.record).toEqual(rec)
      expect(result.migratedFrom).toBeNull()
      expect(result.ignoredFields).toEqual([])
    }
    await deleteJobDraft(rec.draftKey)
    expect(await getRawJobDraft(rec.draftKey)).toBeUndefined()
    expect((await readJobDraft(rec.draftKey, { userScope: 'user:1', now: NOW, ttlMs: TTL })).status).toBe('none')
  })

  it('过期记录 → expired 且被安全删除', async () => {
    const rec = makeRecord()
    await putJobDraft(rec)
    const result = await readJobDraft(rec.draftKey, { userScope: 'user:1', now: NOW + TTL + 1, ttlMs: TTL })
    expect(result.status).toBe('expired')
    expect(await getRawJobDraft(rec.draftKey)).toBeUndefined()
  })

  it('无效 JSON / 非法结构 → invalid 且被安全删除（页面不会拿到坏草稿）', async () => {
    const rec = makeRecord()
    await putJobDraft({ ...rec, bodySnapshot: '{not-json' })
    const badJson = await readJobDraft(rec.draftKey, { userScope: 'user:1', now: NOW + 1, ttlMs: TTL })
    expect(badJson).toMatchObject({ status: 'invalid', reason: 'body-json' })
    expect(await getRawJobDraft(rec.draftKey)).toBeUndefined()

    await putJobDraft({ ...rec, bodySnapshot: JSON.stringify({ name: 'x', tables: 'oops' }) })
    const badShape = await readJobDraft(rec.draftKey, { userScope: 'user:1', now: NOW + 1, ttlMs: TTL })
    expect(badShape).toMatchObject({ status: 'invalid', reason: 'body-shape' })
    expect(await getRawJobDraft(rec.draftKey)).toBeUndefined()

    // 未来 schema → incompatible，同样丢弃
    await putJobDraft({ ...rec, schemaVersion: 99 })
    const future = await readJobDraft(rec.draftKey, { userScope: 'user:1', now: NOW + 1, ttlMs: TTL })
    expect(future).toMatchObject({ status: 'incompatible' })
    expect(await getRawJobDraft(rec.draftKey)).toBeUndefined()
  })

  it('v0 旧 schema：白名单迁移为 v1 并写回；sensitive 字段被丢弃', async () => {
    const job = makeJob(7)
    const rec = makeRecord()
    const legacy = {
      schemaVersion: 0,
      draftKey: rec.draftKey,
      jobId: 7,
      userScope: 'user:1',
      savedAt: NOW - 1000,
      draft: { ...draftFromJob(job), password: 'legacy-pass', token: 'legacy-token' },
      upstreamIds: [9, 2, 9],
      baseUpdatedAt: '2026-12-01T00:00:00+08:00',
      password: 'legacy-record-pass',
    }
    await putJobDraft(legacy as unknown as JobDraftRecord)
    const result = await readJobDraft(rec.draftKey, { userScope: 'user:1', now: NOW, ttlMs: TTL })
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return
    expect(result.migratedFrom).toBe(0)
    expect(result.record.schemaVersion).toBe(2)
    expect(result.record.baseServerVersion).toBe('legacy:2026-12-01T00:00:00+08:00')
    expect(result.record.depsSnapshot).toEqual([2, 9])
    expect(JSON.stringify(result.record)).not.toMatch(/legacy-pass|legacy-token|legacy-record-pass/)
    expect(result.ignoredFields).toEqual(expect.arrayContaining(['password', 'token']))
    // 迁移结果已写回 IDB（新 schema）
    const after = (await getRawJobDraft(rec.draftKey)) as JobDraftRecord
    expect(after.schemaVersion).toBe(2)
    expect(after.bodySnapshot).toBe(result.record.bodySnapshot)
  })

  it('用户 / 任务 key 隔离：user A 的草稿在 user B 或另一个任务的 key 下读不到', async () => {
    const recA = makeRecord({ userScope: 'user:1', jobId: 7 })
    await putJobDraft(recA)
    const keyB = draftKeyFor('user:2', 'job:7')
    const keyOtherJob = draftKeyFor('user:1', 'job:8')
    expect(keyB).not.toBe(recA.draftKey)
    expect(keyOtherJob).not.toBe(recA.draftKey)
    expect((await readJobDraft(keyB, { userScope: 'user:2', now: NOW, ttlMs: TTL })).status).toBe('none')
    expect((await readJobDraft(keyOtherJob, { userScope: 'user:1', now: NOW, ttlMs: TTL })).status).toBe('none')
    // 原记录不受影响
    expect((await readJobDraft(recA.draftKey, { userScope: 'user:1', now: NOW, ttlMs: TTL })).status).toBe('ok')
    // 用错误 userScope 读同一个 key：按篡改拒绝并丢弃
    expect(await readJobDraft(recA.draftKey, { userScope: 'user:2', now: NOW, ttlMs: TTL })).toMatchObject({
      status: 'invalid',
      reason: 'user-scope-mismatch',
    })
  })

  it('新建 / 复制临时作用域记录可独立存取，与编辑 key 互不干扰', async () => {
    const newScope = jobDraftScopeFor({ mode: 'dialog', userScope: 'local', jobId: null })
    const rec = buildDraftRecord({
      scope: newScope,
      draft: draftFromJob(makeJob(1)),
      deps: null,
      baseServerVersion: '',
      baseCreatedAt: null,
      saveState: 'deps-pending',
      now: NOW,
      ttlMs: TTL,
    })
    await putJobDraft(rec)
    const result = await readJobDraft(rec.draftKey, { userScope: 'local', now: NOW + 10, ttlMs: TTL })
    expect(result.status).toBe('ok')
    if (result.status === 'ok') {
      expect(result.record.tempId).toBe('new:dialog')
      expect(result.record.jobId).toBeNull()
      expect(result.record.depsSnapshot).toBeNull()
      expect(result.record.saveState).toBe('deps-pending')
    }
    expect((await readJobDraft(draftKeyFor('local', 'new:page'), { userScope: 'local', now: NOW, ttlMs: TTL })).status).toBe('none')
  })
})

describe('IndexedDB 不可用 / 配额失败的非阻断失败语义', () => {
  it('indexedDB.open 同步抛错 → 抛 JobDraftStorageError（调用方转非阻断告警）', async () => {
    const rec = makeRecord()
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    const throwing = {
      open: () => {
        throw new Error('IndexedDB disabled by policy')
      },
    } as unknown as IDBFactory
    Object.defineProperty(globalThis, 'indexedDB', { value: throwing, configurable: true, writable: true })
    try {
      await expect(getRawJobDraft(rec.draftKey)).rejects.toBeInstanceOf(JobDraftStorageError)
      await expect(putJobDraft(rec)).rejects.toBeInstanceOf(JobDraftStorageError)
      await expect(deleteJobDraft(rec.draftKey)).rejects.toBeInstanceOf(JobDraftStorageError)
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', original ?? { value: fakeIndexedDB, configurable: true, writable: true })
    }
  })

  it('配额错误（QuotaExceededError）→ 包装为 JobDraftStorageError，提示为本地空间不足', async () => {
    const rec = makeRecord()
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    const quotaError = Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })
    const fakeReq = {
      error: quotaError,
      result: undefined,
      onerror: null as ((this: IDBRequest, ev: Event) => unknown) | null,
      onsuccess: null,
      onupgradeneeded: null,
      onblocked: null,
    } as unknown as IDBOpenDBRequest
    const fakeFactory = {
      open: () => {
        setTimeout(() => fakeReq.onerror?.(new Event('error')), 0)
        return fakeReq
      },
    } as unknown as IDBFactory
    Object.defineProperty(globalThis, 'indexedDB', { value: fakeFactory, configurable: true, writable: true })
    try {
      let caught: unknown
      try {
        await putJobDraft(rec)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(JobDraftStorageError)
      expect(draftStorageErrorHint((caught as JobDraftStorageError).reason)).toContain('配额')
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', original ?? { value: fakeIndexedDB, configurable: true, writable: true })
    }
  })
})
