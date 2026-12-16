/**
 * 任务域弹层栈：Esc / Tab 捕获只交给最上层弹层处理。
 * 用于「新建/编辑任务」弹框里再打开「预览配置 / 建表语句」时，
 * 按 Esc 只关最上面的预览层，不会把下面的任务表单一起关掉。
 */
export type ModalKeyHandler = (e: KeyboardEvent) => void

const stack: ModalKeyHandler[] = []

export function pushModal(handler: ModalKeyHandler): void {
  const i = stack.indexOf(handler)
  if (i >= 0) stack.splice(i, 1)
  stack.push(handler)
}

export function popModal(handler: ModalKeyHandler): void {
  const i = stack.indexOf(handler)
  if (i >= 0) stack.splice(i, 1)
}

export function isTopModal(handler: ModalKeyHandler): boolean {
  return stack.length > 0 && stack[stack.length - 1] === handler
}
