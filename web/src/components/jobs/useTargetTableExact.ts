/**
 * 目标表「精确存在性」检查状态机（无模板、无 DOM 依赖，可单测）。
 *
 * 输入：连接 / 库 / 当前目标表值 getter + 可注入 fetcher。
 * 输出：exactState（none/checking/found/missing/unknown）、exactErr、检查/调度/作废动作。
 *
 * 关键保证（与拆分前一致）：
 * - 始终用 `q=精确表名` 独立查询（最多 4 页 × 50 条），不依赖首屏/已加载列表；
 * - 每次检查递增精确序号；值变化、连接/库变化、重新检查、卸载都会让旧结果作废；
 * - 请求异常 → unknown + 可读错误（保留当前配置，不静默清空）；
 * - 防抖节点：值变化 260ms、切换连接/库 180ms、切模式 0ms、挂载 120ms、选中后 0ms。
 */
import { ref, type Ref } from 'vue'
import {
  lookupExactTable,
  targetTableErrorMessage,
  targetTablesFetcher,
  type TargetTableExactState,
  type TargetTablesFetcher,
} from '../../lib/targetTableApi'

export interface TargetTableExactOptions {
  connId: () => number
  db: () => string
  modelValue: () => string
  fetcher?: TargetTablesFetcher
}

export interface TargetTableExactController {
  exactState: Ref<TargetTableExactState>
  exactErr: Ref<string>
  /** 立即发起一次精确检查（作废上一次检查）；「重新检查」按钮使用。 */
  checkExact: () => Promise<void>
  /** 仅在 delay 后检查，不改变当前 exactState（挂载 / 选中后使用）。 */
  scheduleExact: (ms: number) => void
  /** 当前值 / 连接 / 库刚变化：作废旧检查、清错误，立刻进入 checking（或 none），再延迟检查。 */
  queueCheck: (ms: number) => void
  /** 卸载：作废在途检查并取消防抖计时器。 */
  dispose: () => void
}

export function useTargetTableExact(options: TargetTableExactOptions): TargetTableExactController {
  const fetcher = options.fetcher ?? targetTablesFetcher
  const exactState = ref<TargetTableExactState>('none')
  const exactErr = ref('')

  let exactSeq = 0
  let exactTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const readDb = (): string => (options.db() || '').trim()
  const readValue = (): string => (options.modelValue() || '').trim()
  const ready = (): boolean => !!options.connId() && !!readDb()

  function clearExactTimer(): void {
    if (exactTimer) {
      clearTimeout(exactTimer)
      exactTimer = null
    }
  }

  function invalidate(): void {
    exactSeq++
    clearExactTimer()
  }

  function scheduleExact(ms: number): void {
    clearExactTimer()
    exactTimer = setTimeout(() => {
      exactTimer = null
      if (disposed) return
      void checkExact()
    }, ms)
  }

  /** 当前值变化 / 上下文切换：立即进入 checking（或 none），旧结果立刻失效。 */
  function queueCheck(ms: number): void {
    invalidate()
    exactErr.value = ''
    if (!readValue() || !ready()) {
      exactState.value = 'none'
      return
    }
    exactState.value = 'checking'
    scheduleExact(ms)
  }

  async function checkExact(): Promise<void> {
    if (disposed) return
    const name = readValue()
    const my = ++exactSeq
    exactErr.value = ''
    if (!name || !ready()) {
      exactState.value = 'none'
      return
    }
    exactState.value = 'checking'
    const conn = options.connId()
    const db = readDb()
    try {
      const result = await lookupExactTable({
        fetcher,
        connId: conn,
        db,
        name,
        isCurrent: () =>
          !disposed &&
          my === exactSeq &&
          name === readValue() &&
          conn === options.connId() &&
          db === readDb(),
      })
      if (disposed || my !== exactSeq || result.kind === 'stale') return
      if (result.kind === 'found') {
        exactState.value = 'found'
        return
      }
      if (result.kind === 'missing') {
        exactState.value = 'missing'
        return
      }
      exactState.value = 'unknown'
      exactErr.value = result.reason
    } catch (e) {
      if (disposed || my !== exactSeq) return
      exactState.value = 'unknown'
      exactErr.value = targetTableErrorMessage(e)
    }
  }

  function dispose(): void {
    disposed = true
    invalidate()
  }

  return { exactState, exactErr, checkExact, scheduleExact, queueCheck, dispose }
}
