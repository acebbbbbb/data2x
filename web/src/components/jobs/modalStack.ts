/**
 * 全站统一的弹层键盘栈（v-sheet / JobsModal / 自绘下拉共用）。
 *
 * 规则：整个页面只安装 **一个** window 捕获阶段的 keydown 监听；
 * 事件只交给栈顶（最后压入、尚未卸载）的弹层处理。
 * 这样「任务弹框（JobsModal）里再弹出 confirmDialog（v-sheet）」时，
 * Esc / Tab 一定先到确认框，不会被下层弹框在捕获阶段截走。
 *
 * 处理函数拿到事件后自行 `preventDefault()` / `stopPropagation()`。
 */
export type ModalKeyHandler = (e: KeyboardEvent) => void

const stack: ModalKeyHandler[] = []
let installed = false

function onWindowKeydown(e: KeyboardEvent): void {
  const top = stack[stack.length - 1]
  if (!top) return
  top(e)
}

function ensureListener(): void {
  if (installed || typeof window === 'undefined') return
  window.addEventListener('keydown', onWindowKeydown, true)
  installed = true
}

function releaseListener(): void {
  if (!installed || stack.length > 0) return
  window.removeEventListener('keydown', onWindowKeydown, true)
  installed = false
}

export function pushModal(handler: ModalKeyHandler): void {
  const i = stack.indexOf(handler)
  if (i >= 0) stack.splice(i, 1)
  stack.push(handler)
  ensureListener()
}

export function popModal(handler: ModalKeyHandler): void {
  const i = stack.indexOf(handler)
  if (i >= 0) stack.splice(i, 1)
  releaseListener()
}

export function isTopModal(handler: ModalKeyHandler): boolean {
  return stack.length > 0 && stack[stack.length - 1] === handler
}

/** 当前栈顶处理函数（测试/诊断用）。 */
export function topModalHandler(): ModalKeyHandler | null {
  return stack.length ? stack[stack.length - 1] : null
}

/** 清空弹层栈并卸载监听（仅测试隔离用，业务代码不要调用）。 */
export function resetModalStack(): void {
  stack.length = 0
  releaseListener()
}
