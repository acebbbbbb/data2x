// 任务草稿 / 跨标签页租约的 IndexedDB 存取层。
//
// - 草稿：按 draftKey 读写一条白名单记录；写入用 `putJobDraftIfRevision` 在单个 readwrite 事务内做 revision CAS，
//   并可同时校验租约 owner/fence（同一事务读 leases → 读 drafts → put），防止被接管后的旧写回覆盖新写。
// - 租约：`claimDraftLease` / `renewDraftLease` / `releaseDraftLease` 全部在单个 readwrite 事务内原子校验，
//   带随机 owner/fence、TTL、过期接管、force 接管、重复释放幂等；不做「先读再无条件 put」。
// - 失败语义：IndexedDB 不存在 / 被禁用 / 打开或事务超时 / 配额满 → 抛 JobDraftStorageError，
//   由 useJobDraftRecovery 转成非阻断告警，绝不阻止表单编辑或服务端保存。
import {
  JOB_DRAFT_DB_NAME,
  JOB_DRAFT_DB_VERSION,
  JOB_DRAFT_LEASE_STORE_NAME,
  JOB_DRAFT_STORE_NAME,
  parseStoredDraft,
  type DraftParseContext,
  type DraftReadResult,
  type JobDraftRecord,
} from './jobDraft'

const OPEN_TIMEOUT_MS = 2000
const OP_TIMEOUT_MS = 4000

export class JobDraftStorageError extends Error {
  readonly reason: unknown

  constructor(message: string, reason?: unknown) {
    super(message)
    this.name = 'JobDraftStorageError'
    this.reason = reason
  }
}

/** 写入期望的 revision 与当前记录不符：拒绝旧写，不覆盖更新的草稿。 */
export class JobDraftRevisionConflictError extends JobDraftStorageError {
  readonly expectedRevision: number
  readonly actualRevision: number

  constructor(expectedRevision: number, actualRevision: number) {
    super(`本地草稿已被更新（期望 revision ${expectedRevision}，实际 ${actualRevision}），已拒绝旧写覆盖`)
    this.name = 'JobDraftRevisionConflictError'
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

/** 写入携带的编辑权（租约 owner/fence）已失效：本标签页已被接管或租约过期。 */
export class JobDraftOwnershipLostError extends JobDraftStorageError {
  constructor(message = '本标签页已失去草稿写入权（租约已过期或被其他标签页接管），已拒绝写入') {
    super(message)
    this.name = 'JobDraftOwnershipLostError'
  }
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  try {
    return String(err ?? fallback)
  } catch {
    return fallback
  }
}

function errorName(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err) {
    const n = (err as { name?: unknown }).name
    if (typeof n === 'string') return n
  }
  return ''
}

/** 把底层异常转成用户能理解的非阻断提示（不包含任何草稿内容）。 */
export function draftStorageErrorHint(err: unknown): string {
  const name = errorName(err)
  const text = errorText(err, 'IndexedDB 不可用')
  if (name === 'QuotaExceededError' || /quota|disk|空间|容量|配额/i.test(text)) return '浏览器本地存储空间不足（配额已满）'
  if (/不可用|undefined|not available|security|blocked|denied|disabled|不支持|禁用/i.test(text)) {
    return '当前浏览器环境禁用了 IndexedDB 或不允许本地存储'
  }
  return text
}

function getFactory(): IDBFactory {
  let factory: IDBFactory | undefined
  try {
    factory = typeof indexedDB !== 'undefined' ? indexedDB : undefined
  } catch (e) {
    throw new JobDraftStorageError('IndexedDB 不可用', e)
  }
  if (!factory) throw new JobDraftStorageError('IndexedDB 不可用')
  return factory
}

function openDraftDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let factory: IDBFactory
    try {
      factory = getFactory()
    } catch (e) {
      reject(e)
      return
    }
    let req: IDBOpenDBRequest
    try {
      req = factory.open(JOB_DRAFT_DB_NAME, JOB_DRAFT_DB_VERSION)
    } catch (e) {
      reject(new JobDraftStorageError(`无法打开草稿库：${errorText(e, 'IndexedDB 不可用')}`, e))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new JobDraftStorageError('草稿库打开超时（IndexedDB 可能被禁用或被其他页面阻塞）'))
    }, OPEN_TIMEOUT_MS)
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    req.onupgradeneeded = () => {
      try {
        const db = req.result
        if (!db.objectStoreNames.contains(JOB_DRAFT_STORE_NAME)) {
          db.createObjectStore(JOB_DRAFT_STORE_NAME, { keyPath: 'draftKey' })
        }
        if (!db.objectStoreNames.contains(JOB_DRAFT_LEASE_STORE_NAME)) {
          db.createObjectStore(JOB_DRAFT_LEASE_STORE_NAME, { keyPath: 'lockKey' })
        }
      } catch {
        /* 结构创建失败会让 open 事务 abort，由 onerror 统一处理 */
      }
    }
    req.onerror = () => {
      finish(() =>
        reject(new JobDraftStorageError(`草稿库打开失败：${errorText(req.error, 'IndexedDB 不可用')}`, req.error)),
      )
    }
    req.onblocked = () => {
      finish(() => reject(new JobDraftStorageError('草稿库被其他页面占用，暂时无法访问')))
    }
    req.onsuccess = () => {
      const db = req.result
      if (settled) {
        try {
          db.close()
        } catch {
          /* ignore */
        }
        return
      }
      db.onversionchange = () => {
        try {
          db.close()
        } catch {
          /* ignore */
        }
      }
      finish(() => resolve(db))
    }
  })
}

interface TxControl<T> {
  tx: IDBTransaction
  setResult: (value: T) => void
  reject: (err: unknown) => void
}

/**
 * 在单个 IDB 事务内执行 work（可在 get 的 onsuccess 里继续发 put/delete，事务保持活动）。
 * 只有 tx.oncomplete 才 resolve —— 写入类调用方据此才能确认「已提交」。
 */
function runJobDraftTx<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  work: (ctrl: TxControl<T>) => void,
): Promise<T | undefined> {
  return openDraftDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        let settled = false
        let hasResult = false
        let resultValue: T | undefined
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          reject(new JobDraftStorageError('草稿库操作超时（IndexedDB 无响应）'))
        }, OP_TIMEOUT_MS)
        const finish = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          fn()
        }
        const rejectWith = (err: unknown, fallback = '草稿库操作失败') => {
          if (settled) return
          const wrapped =
            err instanceof JobDraftStorageError ? err : new JobDraftStorageError(`${fallback}：${errorText(err, 'IndexedDB 操作失败')}`, err)
          finish(() => reject(wrapped))
        }
        let tx: IDBTransaction
        try {
          tx = db.transaction(stores, mode)
        } catch (e) {
          rejectWith(e, '创建草稿事务失败')
          try {
            db.close()
          } catch {
            /* ignore */
          }
          return
        }
        tx.oncomplete = () => {
          finish(() => {
            if (hasResult) resolve(resultValue)
            else if (mode === 'readonly') resolve(undefined)
            else reject(new JobDraftStorageError('草稿库事务完成但没有返回结果'))
          })
        }
        tx.onerror = () => rejectWith(tx.error, '草稿库事务失败')
        tx.onabort = () =>
          rejectWith(tx.error ?? new JobDraftStorageError('草稿库事务被中止（可能被其他页面阻塞或存储配额不足）'), '草稿库事务被中止')
        const ctrl: TxControl<T> = {
          tx,
          setResult: (value: T) => {
            hasResult = true
            resultValue = value
          },
          reject: (err: unknown) => {
            rejectWith(err, '草稿库操作失败')
            try {
              tx.abort()
            } catch {
              /* ignore */
            }
          },
        }
        try {
          work(ctrl)
        } catch (e) {
          ctrl.reject(e)
        }
      }).finally(() => {
        try {
          db.close()
        } catch {
          /* ignore */
        }
      }),
  )
}

/** 读取原始记录（未校验）；不存在返回 undefined。存储故障时抛 JobDraftStorageError。 */
export async function getRawJobDraft(draftKey: string): Promise<unknown> {
  return runJobDraftTx<unknown>(JOB_DRAFT_STORE_NAME, 'readonly', ({ tx, setResult, reject }) => {
    try {
      const req = tx.objectStore(JOB_DRAFT_STORE_NAME).get(draftKey)
      req.onsuccess = () => setResult(req.result)
      req.onerror = () => reject(req.error)
    } catch (e) {
      reject(e)
    }
  })
}

/** 无条件写入（仅用于测试 / 迁移前；正式草稿写入走 putJobDraftIfRevision）。等待 tx complete 才 resolve。 */
export async function putJobDraft(record: JobDraftRecord): Promise<void> {
  await runJobDraftTx<IDBValidKey>(JOB_DRAFT_STORE_NAME, 'readwrite', ({ tx, setResult, reject }) => {
    try {
      const req = tx.objectStore(JOB_DRAFT_STORE_NAME).put(record)
      req.onsuccess = () => setResult(req.result)
      req.onerror = () => reject(req.error)
    } catch (e) {
      reject(e)
    }
  })
}

export async function deleteJobDraft(draftKey: string): Promise<void> {
  await runJobDraftTx<undefined>(JOB_DRAFT_STORE_NAME, 'readwrite', ({ tx, setResult, reject }) => {
    try {
      const req = tx.objectStore(JOB_DRAFT_STORE_NAME).delete(draftKey)
      req.onsuccess = () => setResult(undefined)
      req.onerror = () => reject(req.error)
    } catch (e) {
      reject(e)
    }
  })
}

function rawRevisionOf(raw: unknown): number {
  if (raw && typeof raw === 'object' && 'revision' in raw) {
    const r = (raw as { revision?: unknown }).revision
    if (typeof r === 'number' && Number.isFinite(r) && r >= 0) return Math.trunc(r)
  }
  return 0
}

export interface DraftWriteLeaseGuard {
  lockKey: string
  ownerTabId: string
  fence: string
}

/**
 * 原子 CAS 写入：
 * - 同一个 readwrite 事务内先读现有草稿，`rawRevision !== expectedRevision` → 抛 JobDraftRevisionConflictError 并 abort；
 * - 带 guard 时同一事务再读租约，owner/fence 不匹配 → 抛 JobDraftOwnershipLostError 并 abort（被接管后的旧写不能落地）；
 * - 校验通过后 put，等事务 complete 才 resolve。
 */
export async function putJobDraftIfRevision(
  record: JobDraftRecord,
  expectedRevision: number,
  guard?: DraftWriteLeaseGuard,
): Promise<JobDraftRecord> {
  const stores = guard ? [JOB_DRAFT_STORE_NAME, JOB_DRAFT_LEASE_STORE_NAME] : JOB_DRAFT_STORE_NAME
  const result = await runJobDraftTx<JobDraftRecord>(stores, 'readwrite', ({ tx, setResult, reject }) => {
    try {
      const drafts = tx.objectStore(JOB_DRAFT_STORE_NAME)
      const leases = guard ? tx.objectStore(JOB_DRAFT_LEASE_STORE_NAME) : null
      const getDraft = drafts.get(record.draftKey)
      getDraft.onerror = () => reject(getDraft.error)
      getDraft.onsuccess = () => {
        const actual = rawRevisionOf(getDraft.result)
        if (actual !== expectedRevision) {
          reject(new JobDraftRevisionConflictError(expectedRevision, actual))
          return
        }
        const doPut = () => {
          try {
            const put = drafts.put(record)
            put.onsuccess = () => setResult(record)
            put.onerror = () => reject(put.error)
          } catch (e) {
            reject(e)
          }
        }
        if (!leases || !guard) {
          doPut()
          return
        }
        const getLease = leases.get(guard.lockKey)
        getLease.onerror = () => reject(getLease.error)
        getLease.onsuccess = () => {
          const lease = parseLease(getLease.result)
          if (!lease || lease.ownerTabId !== guard.ownerTabId || lease.fence !== guard.fence) {
            reject(new JobDraftOwnershipLostError())
            return
          }
          doPut()
        }
      }
    } catch (e) {
      reject(e)
    }
  })
  if (!result) throw new JobDraftStorageError('草稿库写入未返回记录')
  return result
}

/**
 * 读取并校验草稿：过期 / 非法 / 不兼容 / 篡改（key 或 userScope 不匹配）→ 安全丢弃（尽力 delete）并返回原因；
 * v0 / v1 → 迁移写回 v2（CAS，避免覆盖并发新写）；成功 → 返回白名单 record 与被忽略字段列表。
 * 只有 IndexedDB 本身不可用 / 读写失败才抛 JobDraftStorageError。
 */
export async function readJobDraft(
  draftKey: string,
  context: Omit<DraftParseContext, 'draftKey'>,
): Promise<DraftReadResult> {
  const raw = await getRawJobDraft(draftKey)
  if (raw === undefined) return { status: 'none' }
  const parsed = parseStoredDraft(raw, { ...context, draftKey })
  if (parsed.status === 'ok') {
    if (parsed.migratedFrom !== null) {
      try {
        await putJobDraftIfRevision(parsed.record, rawRevisionOf(raw))
      } catch {
        /* 迁移写回失败不阻塞本次恢复；下次自动保存会用新 schema 覆盖 */
      }
    }
    return parsed
  }
  try {
    await deleteJobDraft(draftKey)
  } catch {
    /* 丢弃失败也不阻塞页面；下次读取会再次被判定并忽略 */
  }
  return parsed
}

// ── 跨标签页编辑租约（与草稿同库，v2 起） ──────────────────────────────────────

export interface DraftLease {
  /** 同 `draftLockName(draftKey)`；包含 userScope + draftKey。 */
  lockKey: string
  draftKey: string
  /** 随机编辑实例 id（绝非 token）。 */
  ownerTabId: string
  /** 随机 fence：每次取得 / 接管生成新值；写入与续约都校验 owner + fence。 */
  fence: string
  acquiredAt: number
  renewedAt: number
  expiresAt: number
  /** 取得租约时是否同时持有 Web Lock（用于区分「持锁页面崩溃」与「无锁租约模式」）。 */
  webLockHeld: boolean
  /** 可选的用户隔离标识（非敏感）。 */
  userScope: string
}

function parseLease(raw: unknown): DraftLease | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.lockKey !== 'string' ||
    typeof r.draftKey !== 'string' ||
    typeof r.ownerTabId !== 'string' ||
    typeof r.fence !== 'string' ||
    typeof r.expiresAt !== 'number' ||
    !Number.isFinite(r.expiresAt) ||
    typeof r.acquiredAt !== 'number' ||
    typeof r.renewedAt !== 'number'
  ) {
    return null
  }
  return {
    lockKey: r.lockKey,
    draftKey: r.draftKey,
    ownerTabId: r.ownerTabId,
    fence: r.fence,
    acquiredAt: r.acquiredAt,
    renewedAt: r.renewedAt,
    expiresAt: r.expiresAt,
    webLockHeld: r.webLockHeld === true,
    userScope: typeof r.userScope === 'string' ? r.userScope : '',
  }
}

export interface DraftLeaseClaimInput {
  lockKey: string
  draftKey: string
  ownerTabId: string
  fence: string
  ttlMs: number
  now: number
  webLockHeld: boolean
  webLockFree: boolean
  /** true = 用户明确接管（即使原租约仍活跃也覆盖；原持有者续约时会发现 owner/fence 变化而退出）。 */
  force?: boolean
  userScope: string
}

export interface DraftLeaseClaimResult {
  acquired: boolean
  lease: DraftLease | null
  /** 当前持有者（acquired=false 时为对方；acquired=true 时为自己）。 */
  holder: DraftLease | null
}

/** 在单个 readwrite 事务内原子 claim：读取 → 校验（活跃他人/过期/持锁崩溃/force）→ 写入新租约。 */
export async function claimDraftLease(input: DraftLeaseClaimInput): Promise<DraftLeaseClaimResult> {
  const ttl = Math.max(1, Math.trunc(input.ttlMs))
  const now = Math.trunc(input.now)
  const result = await runJobDraftTx<DraftLeaseClaimResult>(JOB_DRAFT_LEASE_STORE_NAME, 'readwrite', ({ tx, setResult, reject }) => {
    try {
      const store = tx.objectStore(JOB_DRAFT_LEASE_STORE_NAME)
      const get = store.get(input.lockKey)
      get.onerror = () => reject(get.error)
      get.onsuccess = () => {
        try {
          const existing = parseLease(get.result)
          const other = existing && existing.ownerTabId !== input.ownerTabId ? existing : null
          if (other) {
            const active = other.expiresAt > now
            const crashedHoldingWebLock = other.webLockHeld && input.webLockFree
            if (active && !crashedHoldingWebLock && !input.force) {
              setResult({ acquired: false, lease: null, holder: other })
              return
            }
          }
          const lease: DraftLease = {
            lockKey: input.lockKey,
            draftKey: input.draftKey,
            ownerTabId: input.ownerTabId,
            fence: input.fence,
            acquiredAt: existing && existing.ownerTabId === input.ownerTabId ? existing.acquiredAt : now,
            renewedAt: now,
            expiresAt: now + ttl,
            webLockHeld: input.webLockHeld,
            userScope: input.userScope,
          }
          const put = store.put(lease)
          put.onsuccess = () => setResult({ acquired: true, lease, holder: lease })
          put.onerror = () => reject(put.error)
        } catch (e) {
          reject(e)
        }
      }
    } catch (e) {
      reject(e)
    }
  })
  return result ?? { acquired: false, lease: null, holder: null }
}

export interface DraftLeaseRenewInput {
  lockKey: string
  ownerTabId: string
  fence: string
  ttlMs: number
  now: number
  webLockHeld?: boolean
}

export interface DraftLeaseRenewResult {
  renewed: boolean
  lease: DraftLease | null
}

/** 原子续约：仅当 owner 与 fence 均匹配才更新过期时间；否则返回 renewed=false（调用方必须退出写入权）。 */
export async function renewDraftLease(input: DraftLeaseRenewInput): Promise<DraftLeaseRenewResult> {
  const ttl = Math.max(1, Math.trunc(input.ttlMs))
  const now = Math.trunc(input.now)
  const result = await runJobDraftTx<DraftLeaseRenewResult>(JOB_DRAFT_LEASE_STORE_NAME, 'readwrite', ({ tx, setResult, reject }) => {
    try {
      const store = tx.objectStore(JOB_DRAFT_LEASE_STORE_NAME)
      const get = store.get(input.lockKey)
      get.onerror = () => reject(get.error)
      get.onsuccess = () => {
        try {
          const existing = parseLease(get.result)
          if (!existing || existing.ownerTabId !== input.ownerTabId || existing.fence !== input.fence) {
            setResult({ renewed: false, lease: existing })
            return
          }
          const lease: DraftLease = {
            ...existing,
            renewedAt: now,
            expiresAt: now + ttl,
            webLockHeld: typeof input.webLockHeld === 'boolean' ? input.webLockHeld : existing.webLockHeld,
          }
          const put = store.put(lease)
          put.onsuccess = () => setResult({ renewed: true, lease })
          put.onerror = () => reject(put.error)
        } catch (e) {
          reject(e)
        }
      }
    } catch (e) {
      reject(e)
    }
  })
  return result ?? { renewed: false, lease: null }
}

/** 原子释放：仅当 owner 与 fence 均匹配才删除；不存在 / 已被接管 / 重复释放 → released=false（幂等、不报错）。 */
export async function releaseDraftLease(input: { lockKey: string; ownerTabId: string; fence: string }): Promise<{ released: boolean }> {
  const result = await runJobDraftTx<{ released: boolean }>(JOB_DRAFT_LEASE_STORE_NAME, 'readwrite', ({ tx, setResult, reject }) => {
    try {
      const store = tx.objectStore(JOB_DRAFT_LEASE_STORE_NAME)
      const get = store.get(input.lockKey)
      get.onerror = () => reject(get.error)
      get.onsuccess = () => {
        try {
          const existing = parseLease(get.result)
          if (!existing || existing.ownerTabId !== input.ownerTabId || existing.fence !== input.fence) {
            setResult({ released: false })
            return
          }
          const del = store.delete(input.lockKey)
          del.onsuccess = () => setResult({ released: true })
          del.onerror = () => reject(del.error)
        } catch (e) {
          reject(e)
        }
      }
    } catch (e) {
      reject(e)
    }
  })
  return result ?? { released: false }
}

/** 读取当前租约（不存在 / 结构非法返回 null；IDB 故障抛 JobDraftStorageError）。 */
export async function readDraftLease(lockKey: string): Promise<DraftLease | null> {
  const raw = await runJobDraftTx<unknown>(JOB_DRAFT_LEASE_STORE_NAME, 'readonly', ({ tx, setResult, reject }) => {
    try {
      const req = tx.objectStore(JOB_DRAFT_LEASE_STORE_NAME).get(lockKey)
      req.onsuccess = () => setResult(req.result)
      req.onerror = () => reject(req.error)
    } catch (e) {
      reject(e)
    }
  })
  return parseLease(raw)
}
