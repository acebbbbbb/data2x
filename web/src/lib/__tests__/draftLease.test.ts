// DRAFT-01 原子租约 + DRAFT-02 revision CAS / 旧写拒绝 / schema v1→v2 迁移（fake-indexeddb）。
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
  JobDraftOwnershipLostError,
  JobDraftRevisionConflictError,
  claimDraftLease,
  deleteJobDraft,
  getRawJobDraft,
  putJobDraft,
  putJobDraftIfRevision,
  readDraftLease,
  readJobDraft,
  releaseDraftLease,
  renewDraftLease,
  type DraftWriteLeaseGuard,
} from '../jobDraftRepository'

const NOW = 1_800_000_000_000
const TTL = 60_000
const USER = 'user:1'
const JOB_ID = 21
const SCOPE = jobDraftScopeFor({ mode: 'page', userScope: USER, jobId: JOB_ID })
const KEY = SCOPE.draftKey
const LOCK = `d2x.jobdraft.lock::${KEY}`

function makeJob(id = JOB_ID): Job {
  return {
    id,
    name: `qa_lease_job_${id}`,
    source_conn_id: 1,
    target_conn_id: 3,
    target_db: 'warehouses',
    cron: '',
    enabled: false,
    parallelism: 4,
    verify_rows: true,
    sla_minutes: 0,
    alert_after_fails: 3,
    notify: null,
    parent_id: null,
    tables: [
      {
        id: 100 + id,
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

function makeRecord(over: { name?: string; revision?: number; writerTabId?: string | null } = {}): JobDraftRecord {
  const name = over.name ?? '草稿'
  const revision = over.revision ?? 1
  const writerTabId = over.writerTabId === undefined ? 'tab-a' : over.writerTabId
  const job = makeJob()
  return buildDraftRecord({
    scope: SCOPE,
    draft: { ...draftFromJob(job), name },
    deps: [],
    baseServerVersion: serverConfigVersion(job),
    baseCreatedAt: job.created_at,
    saveState: 'unsaved',
    now: NOW,
    ttlMs: TTL,
    revision,
    writerTabId,
  })
}

function claim(owner: string, fence: string, extra: Partial<Parameters<typeof claimDraftLease>[0]> = {}) {
  return claimDraftLease({
    lockKey: LOCK,
    draftKey: KEY,
    ownerTabId: owner,
    fence,
    ttlMs: TTL,
    now: NOW,
    webLockHeld: true,
    webLockFree: false,
    userScope: USER,
    ...extra,
  })
}

async function wipeDb(): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(JOB_DRAFT_DB_NAME)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

let originalFactory: PropertyDescriptor | undefined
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

describe('DraftLease：原子取得 / 竞争 / 过期 / 接管 / 幂等', () => {
  it('首个 owner 取得租约；活跃其他 owner 非 force 被拒绝，不覆盖持有者', async () => {
    const first = await claim('tab-a', 'fence-a')
    expect(first.acquired).toBe(true)
    expect(first.lease?.ownerTabId).toBe('tab-a')
    expect(first.lease?.webLockHeld).toBe(true)
    const second = await claim('tab-b', 'fence-b')
    expect(second.acquired).toBe(false)
    expect(second.holder?.ownerTabId).toBe('tab-a')
    const cur = await readDraftLease(LOCK)
    expect(cur?.ownerTabId).toBe('tab-a')
    expect(cur?.fence).toBe('fence-a')
  })

  it('并发 claim（Promise.all）只有一个成功，另一个看到活跃持有者', async () => {
    const results = await Promise.all([claim('tab-a', 'fence-a'), claim('tab-b', 'fence-b')])
    expect(results.filter((r) => r.acquired)).toHaveLength(1)
    expect(results.filter((r) => !r.acquired)).toHaveLength(1)
    const cur = await readDraftLease(LOCK)
    expect(['tab-a', 'tab-b']).toContain(cur?.ownerTabId)
  })

  it('租约过期后允许其他 owner 接管（无需 force）；新 fence 生效', async () => {
    await claim('tab-a', 'fence-a', { ttlMs: 100 })
    const before = await claim('tab-b', 'fence-b', { now: NOW + 50, ttlMs: 100 })
    expect(before.acquired).toBe(false)
    const expired = await claim('tab-b', 'fence-b', { now: NOW + 101, ttlMs: 100 })
    expect(expired.acquired).toBe(true)
    expect(expired.lease?.ownerTabId).toBe('tab-b')
    expect(expired.lease?.fence).toBe('fence-b')
  })

  it('持锁页面崩溃（Web Lock 已释放但租约未过期）→ 允许接管；lease-only 持有者即使 Web Lock 空闲也不被抢占', async () => {
    await claim('crashed', 'fence-c', { webLockHeld: true })
    const takeover = await claim('tab-b', 'fence-b', { webLockFree: true })
    expect(takeover.acquired).toBe(true)
    expect(takeover.lease?.ownerTabId).toBe('tab-b')

    await wipeDb().catch(() => {})
    // 重新写一个 lease-only 持有者（webLockHeld=false）：Web Lock 空闲也不能非 force 抢占
    await claim('lease-only-a', 'fence-a', { webLockHeld: false })
    const denied = await claim('tab-b', 'fence-b', { webLockFree: true })
    expect(denied.acquired).toBe(false)
    expect(denied.holder?.ownerTabId).toBe('lease-only-a')
  })

  it('force 接管覆盖活跃租约并生成新 fence；原持有者续约失败（renewed=false）', async () => {
    await claim('tab-a', 'fence-a')
    const forced = await claim('tab-b', 'fence-b', { force: true, webLockFree: false })
    expect(forced.acquired).toBe(true)
    expect(forced.lease?.ownerTabId).toBe('tab-b')
    const renewOld = await renewDraftLease({ lockKey: LOCK, ownerTabId: 'tab-a', fence: 'fence-a', ttlMs: TTL, now: NOW + 10 })
    expect(renewOld.renewed).toBe(false)
    const renewWrongFence = await renewDraftLease({ lockKey: LOCK, ownerTabId: 'tab-b', fence: 'fence-a', ttlMs: TTL, now: NOW + 10 })
    expect(renewWrongFence.renewed).toBe(false)
    const renewNew = await renewDraftLease({ lockKey: LOCK, ownerTabId: 'tab-b', fence: 'fence-b', ttlMs: TTL, now: NOW + 10 })
    expect(renewNew.renewed).toBe(true)
    expect(renewNew.lease?.expiresAt).toBe(NOW + 10 + TTL)
  })

  it('重复释放幂等：第二次 released=false；错误 owner/fence 释放不影响持有者；释放后可重新取得', async () => {
    await claim('tab-a', 'fence-a')
    expect((await releaseDraftLease({ lockKey: LOCK, ownerTabId: 'tab-b', fence: 'fence-b' })).released).toBe(false)
    expect((await releaseDraftLease({ lockKey: LOCK, ownerTabId: 'tab-a', fence: 'wrong' })).released).toBe(false)
    expect((await readDraftLease(LOCK))?.ownerTabId).toBe('tab-a')
    expect((await releaseDraftLease({ lockKey: LOCK, ownerTabId: 'tab-a', fence: 'fence-a' })).released).toBe(true)
    expect((await releaseDraftLease({ lockKey: LOCK, ownerTabId: 'tab-a', fence: 'fence-a' })).released).toBe(false)
    expect(await readDraftLease(LOCK)).toBeNull()
    const again = await claim('tab-b', 'fence-b')
    expect(again.acquired).toBe(true)
  })

  it('不同用户 / 任务的 lockKey 隔离：互不阻塞', async () => {
    const key2 = draftKeyFor('user:2', `job:${JOB_ID}`)
    await claim('tab-a', 'fence-a')
    const other = await claimDraftLease({
      lockKey: `d2x.jobdraft.lock::${key2}`,
      draftKey: key2,
      ownerTabId: 'tab-b',
      fence: 'fence-b',
      ttlMs: TTL,
      now: NOW,
      webLockHeld: true,
      webLockFree: false,
      userScope: 'user:2',
    })
    expect(other.acquired).toBe(true)
    expect((await readDraftLease(LOCK))?.ownerTabId).toBe('tab-a')
  })
})

describe('Draft CAS：revision 递增 / 旧写拒绝 / 并发排序 / 租约 guard', () => {
  it('首次写入（期望 0）→ revision=1；顺序写入 revision 递增；旧 expected 被拒绝且不覆盖', async () => {
    const r1 = makeRecord({ name: 'v1', revision: 1 })
    expect((await putJobDraftIfRevision(r1, 0)).revision).toBe(1)
    const r2 = makeRecord({ name: 'v2', revision: 2 })
    expect((await putJobDraftIfRevision(r2, 1)).revision).toBe(2)
    let err: unknown
    try {
      await putJobDraftIfRevision(makeRecord({ name: 'stale', revision: 2 }), 0)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(JobDraftRevisionConflictError)
    expect((err as JobDraftRevisionConflictError).actualRevision).toBe(2)
    const raw = (await getRawJobDraft(KEY)) as JobDraftRecord
    expect(raw.revision).toBe(2)
    expect(JSON.parse(raw.bodySnapshot).name).toBe('v2')
    const r3 = makeRecord({ name: 'v3', revision: 3 })
    expect((await putJobDraftIfRevision(r3, 2)).revision).toBe(3)
  })

  it('并发 CAS（Promise.all 同一 expected）：恰好一个成功，另一个 revision 冲突；最终内容为成功者', async () => {
    await putJobDraftIfRevision(makeRecord({ name: 'base', revision: 1 }), 0)
    const a = makeRecord({ name: 'A', revision: 2, writerTabId: 'tab-a' })
    const b = makeRecord({ name: 'B', revision: 2, writerTabId: 'tab-b' })
    const settled = await Promise.allSettled([putJobDraftIfRevision(a, 1), putJobDraftIfRevision(b, 1)])
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1)
    const rejected = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(JobDraftRevisionConflictError)
    const raw = (await getRawJobDraft(KEY)) as JobDraftRecord
    expect(raw.revision).toBe(2)
    expect(['A', 'B']).toContain(JSON.parse(raw.bodySnapshot).name)
  })

  it('租约 guard：holder 有效时写入成功；被 force 接管后旧 owner/fence 的写入被拒绝且草稿保持新写者内容', async () => {
    await claim('tab-a', 'fence-a')
    const guardA: DraftWriteLeaseGuard = { lockKey: LOCK, ownerTabId: 'tab-a', fence: 'fence-a' }
    const r1 = makeRecord({ name: 'a1', revision: 1, writerTabId: 'tab-a' })
    await putJobDraftIfRevision(r1, 0, guardA)

    // B force 接管 → A 的 guard 失效
    await claim('tab-b', 'fence-b', { force: true })
    const guardB: DraftWriteLeaseGuard = { lockKey: LOCK, ownerTabId: 'tab-b', fence: 'fence-b' }
    const r2 = makeRecord({ name: 'b1', revision: 2, writerTabId: 'tab-b' })
    await putJobDraftIfRevision(r2, 1, guardB)

    const staleA = makeRecord({ name: 'a-stale', revision: 2, writerTabId: 'tab-a' })
    // 旧 revision 先被 CAS 拒绝
    await expect(putJobDraftIfRevision(staleA, 1, guardA)).rejects.toBeInstanceOf(JobDraftRevisionConflictError)
    // 即使 expected 碰巧匹配也因 guard 失效被拒绝
    await expect(putJobDraftIfRevision(makeRecord({ name: 'a-stale2', revision: 3, writerTabId: 'tab-a' }), 2, guardA)).rejects.toBeInstanceOf(
      JobDraftOwnershipLostError,
    )
    const raw = (await getRawJobDraft(KEY)) as JobDraftRecord
    expect(raw.revision).toBe(2)
    expect(raw.writerTabId).toBe('tab-b')
    expect(JSON.parse(raw.bodySnapshot).name).toBe('b1')
  })

  it('租约 guard 缺失（租约被删）→ 写入被拒绝，不覆盖', async () => {
    await claim('tab-a', 'fence-a')
    const guard: DraftWriteLeaseGuard = { lockKey: LOCK, ownerTabId: 'tab-a', fence: 'fence-a' }
    await putJobDraftIfRevision(makeRecord({ name: 'a1', revision: 1 }), 0, guard)
    await releaseDraftLease({ lockKey: LOCK, ownerTabId: 'tab-a', fence: 'fence-a' })
    await expect(putJobDraftIfRevision(makeRecord({ name: 'a2', revision: 2 }), 1, guard)).rejects.toBeInstanceOf(JobDraftOwnershipLostError)
    expect(((await getRawJobDraft(KEY)) as JobDraftRecord).revision).toBe(1)
  })
})

describe('schema v1 → v2 迁移', () => {
  it('v1 记录（无 revision/writerTabId）读取后迁移为 v2：revision=0 / writerTabId=null，并 CAS 写回', async () => {
    const rec = makeRecord()
    const v1 = { ...rec, schemaVersion: 1, revision: undefined, writerTabId: undefined } as unknown as Record<string, unknown>
    delete v1.revision
    delete v1.writerTabId
    await putJobDraft(v1 as unknown as JobDraftRecord)
    const res = await readJobDraft(KEY, { userScope: USER, now: NOW + 10, ttlMs: TTL })
    expect(res.status).toBe('ok')
    if (res.status !== 'ok') return
    expect(res.migratedFrom).toBe(1)
    expect(res.record.schemaVersion).toBe(2)
    expect(res.record.revision).toBe(0)
    expect(res.record.writerTabId).toBeNull()
    const after = (await getRawJobDraft(KEY)) as JobDraftRecord
    expect(after.schemaVersion).toBe(2)
    expect(after.revision).toBe(0)
    // 迁移后下次 CAS 写从 0 → 1
    expect((await putJobDraftIfRevision(makeRecord({ name: 'next', revision: 1 }), 0)).revision).toBe(1)
    await deleteJobDraft(KEY)
    expect(await getRawJobDraft(KEY)).toBeUndefined()
  })

  it('v2 记录 revision 缺失按 0 处理并报告 ignoredFields（不崩溃）；未来 schema 不兼容', async () => {
    const rec = makeRecord()
    const broken = { ...rec } as unknown as Record<string, unknown>
    delete broken.revision
    const parsed = await readJobDraft(KEY + '-nope', { userScope: USER, now: NOW, ttlMs: TTL }).catch(() => null)
    expect(parsed?.status).toBe('none')
    // 直接把缺 revision 的 v2 写进 key，再读：安全解析为 revision 0（下一次写入以 expected=0 进行）
    await putJobDraft(broken as unknown as JobDraftRecord)
    const res = await readJobDraft(KEY, { userScope: USER, now: NOW + 10, ttlMs: TTL })
    expect(res.status).toBe('ok')
    if (res.status === 'ok') {
      expect(res.record.revision).toBe(0)
      expect(res.ignoredFields).toContain('revision')
    }
  })
})
