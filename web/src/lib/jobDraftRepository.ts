// 任务草稿的 IndexedDB 存取层。只做「按 draftKey 读写一条白名单记录」；不做 UI 状态，
// 不向 localStorage / sessionStorage / 日志 / 审计 JSON 写草稿内容。
//
// 失败语义：IndexedDB 不存在 / 被禁用 / 打开或事务超时 / 配额满 → 抛 JobDraftStorageError，
// 由 useJobDraftRecovery 转成非阻断告警，绝不阻止表单编辑或服务端保存。
import {
  JOB_DRAFT_DB_NAME,
  JOB_DRAFT_DB_VERSION,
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

function runDraftTx<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T> | null,
): Promise<T | undefined> {
  return openDraftDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        let settled = false
        let value: T | undefined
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
        const fail = (err: unknown, fallback: string) => {
          finish(() =>
            reject(
              err instanceof JobDraftStorageError
                ? err
                : new JobDraftStorageError(`${fallback}：${errorText(err, 'IndexedDB 操作失败')}`, err),
            ),
          )
        }
        let tx: IDBTransaction
        try {
          tx = db.transaction(JOB_DRAFT_STORE_NAME, mode)
        } catch (e) {
          fail(e, '创建草稿事务失败')
          return
        }
        tx.oncomplete = () => finish(() => resolve(value))
        tx.onerror = () => fail(tx.error, '草稿库事务失败')
        tx.onabort = () => fail(tx.error, '草稿库事务被中止')
        try {
          const req = work(tx.objectStore(JOB_DRAFT_STORE_NAME))
          if (req) {
            req.onsuccess = () => {
              value = req.result
            }
            // 请求错误会冒泡到 tx.onerror / onabort，由上面统一 reject（含 QuotaExceededError）。
          }
        } catch (e) {
          try {
            tx.abort()
          } catch {
            /* ignore */
          }
          fail(e, '草稿库操作失败')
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
  return runDraftTx<unknown>('readonly', (store) => store.get(draftKey))
}

/** 写入一条由 buildDraftRecord 生成的记录（必须等事务 complete 才 resolve，避免「以为写了其实回滚」）。 */
export async function putJobDraft(record: JobDraftRecord): Promise<void> {
  await runDraftTx<IDBValidKey>('readwrite', (store) => store.put(record))
}

export async function deleteJobDraft(draftKey: string): Promise<void> {
  await runDraftTx<undefined>('readwrite', (store) => store.delete(draftKey))
}

/**
 * 读取并校验草稿：过期 / 非法 / 不兼容 / 篡改（key 或 userScope 不匹配）→ 安全丢弃（尽力 delete）并返回原因；
 * v0 → 迁移写回 v1；成功 → 返回白名单 record 与被忽略字段列表。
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
        await putJobDraft(parsed.record)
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
