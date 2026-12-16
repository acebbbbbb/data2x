import { reactive } from 'vue'

/**
 * 全站统一的轻量反馈层。
 *
 * - `toast()`：成功 / 提示 / 失败的一次性播报（由 FeedbackHost 渲染在 aria-live 区域）。
 * - `confirmDialog()`：替代原生 window.confirm，返回 Promise<boolean>；
 *   Esc、点遮罩、点取消都是 false，只有明确的危险/确认按钮才是 true。
 *
 * 约定：失败反馈优先留在表单/页面内（inline error），Toast 只是补充播报；
 * 重要错误不能让用户只看到一个会自动消失的提示。
 */
export type ToastKind = 'success' | 'error' | 'info' | 'warning'

export interface ToastItem {
  id: number
  kind: ToastKind
  message: string
}

export interface ConfirmOptions {
  title: string
  message?: string
  detail?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}

export interface ConfirmState extends ConfirmOptions {
  resolve: (ok: boolean) => void
}

export const feedbackState = reactive<{
  toasts: ToastItem[]
  confirm: ConfirmState | null
}>({
  toasts: [],
  confirm: null,
})

let toastSeq = 0
const timers = new Map<number, ReturnType<typeof setTimeout>>()

export function dismissToast(id: number) {
  const i = feedbackState.toasts.findIndex((t) => t.id === id)
  if (i >= 0) feedbackState.toasts.splice(i, 1)
  const timer = timers.get(id)
  if (timer) {
    clearTimeout(timer)
    timers.delete(id)
  }
}

export function toast(message: string, kind: ToastKind = 'success', durationMs?: number) {
  const text = (message ?? '').toString().trim()
  if (!text) return
  const id = ++toastSeq
  feedbackState.toasts.push({ id, kind, message: text })
  // 成功/提示短暂停留；失败内容更值得看一眼，留更久。
  const ttl = durationMs ?? (kind === 'error' ? 6500 : kind === 'warning' ? 5500 : 3800)
  timers.set(
    id,
    setTimeout(() => dismissToast(id), ttl),
  )
  // 同时只保留最近 4 条，避免连续失败时刷屏挡住操作。
  while (feedbackState.toasts.length > 4) {
    const first = feedbackState.toasts[0]
    if (!first) break
    dismissToast(first.id)
  }
}

/** 统一的错误提示入口：优先使用调用方给出的兜底文案，避免把空错误显示成空白。 */
export function toastError(err: unknown, fallback = '操作失败，请稍后重试') {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: unknown }).message ?? '')
          : ''
  toast(msg.trim() || fallback, 'error')
}

/**
 * 全局确认框。返回 false 的路径：取消、Esc、点遮罩。
 * 同一时间只允许一个确认框；后来的请求会先以 false 结束前一个。
 */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  if (feedbackState.confirm) {
    const prev = feedbackState.confirm
    feedbackState.confirm = null
    prev.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    feedbackState.confirm = {
      ...opts,
      resolve: (ok: boolean) => {
        if (feedbackState.confirm && feedbackState.confirm.resolve === resolve) {
          feedbackState.confirm = null
        }
        resolve(ok)
      },
    }
  })
}

export function answerConfirm(ok: boolean) {
  const cur = feedbackState.confirm
  feedbackState.confirm = null
  cur?.resolve(ok)
}
