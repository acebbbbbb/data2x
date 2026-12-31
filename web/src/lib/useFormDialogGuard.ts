/**
 * 表单弹窗通用「脏状态 + 保存中」离开守卫。
 *
 * 解决的问题（合规审计 FE-04 / FE-09 / FE-10）：
 *  - 改脏后点遮罩 / 按 Esc / 点取消/关闭，直接关闭弹窗，录入内容全部丢失；
 *  - 保存请求进行中仍可关闭弹窗或继续编辑，失败原因写进已隐藏的弹窗里看不见；
 *  - 浏览器刷新 / 关闭标签页时没有任何提示。
 *
 * 用法（在 `<script setup>` 中）：
 *   const snap = useFormSnapshot(() => ({ ...form })) // 打开弹窗时 snap.capture()
 *   const { requestClose, closingBlocked } = useFormDialogGuard({
 *     open: () => show.value,
 *     busy: () => saving.value,
 *     isDirty: () => snap.isDirty(),
 *     label: () => (editing.value ? '编辑连接' : '新增连接'),
 *     onClose: () => { show.value = false },
 *   })
 *
 * 模板：
 *   <div v-if="show" class="overlay" v-sheet="requestClose" @click.self="requestClose">
 *   <button ... :disabled="closingBlocked()" @click="requestClose">取消</button>
 *
 * 约定：
 *  - `requestClose()` 在保存中返回 false 并提示，不关闭；dirty 时走全局 confirmDialog；
 *  - 用户确认放弃才调用 onClose；取消则什么都不动；
 *  - `beforeunload` 仅在「弹窗打开 且（dirty 或 busy）」时提示；
 *  - `v-sheet="requestClose"` 让 Esc 也走同一守卫，而不是绕过它直接合成遮罩点击。
 */
import { onBeforeUnmount, onMounted } from 'vue'
import { confirmDialog, toast } from './feedback'

/** 稳定 JSON 指纹（键顺序由对象字面量/响应式对象自身保证；只用于相等比较）。 */
export function jsonFingerprint(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

export interface FormSnapshot {
  /** 记录当前值作为「未修改」基线（打开/重置弹窗时调用）。 */
  capture(): void
  /** 当前值是否与基线不同。 */
  isDirty(): boolean
}

/** 表单脏状态快照：打开弹窗时 capture()，之后 isDirty() 比较。 */
export function useFormSnapshot<T>(read: () => T): FormSnapshot {
  let base = jsonFingerprint(read())
  return {
    capture() {
      base = jsonFingerprint(read())
    },
    isDirty() {
      return jsonFingerprint(read()) !== base
    },
  }
}

export interface FormDialogGuardOptions {
  /** 弹窗是否处于打开状态（beforeunload 只在打开时保护）。 */
  open: () => boolean
  /** 保存/测试等请求进行中：拦截关闭，避免失败回执写进已隐藏的弹窗。 */
  busy?: () => boolean
  /** 当前表单是否与打开时的初始快照不同。 */
  isDirty: () => boolean
  /** 弹窗名称，用于确认文案（如「编辑连接」）。 */
  label?: () => string
  /** 真正关闭弹窗（重置错误等）。 */
  onClose: () => void
}

export interface FormDialogGuard {
  /** 统一的关闭入口：遮罩、Esc、取消、关闭按钮都走它。 */
  requestClose: () => Promise<boolean>
  /** 保存中应禁用的关闭/取消按钮状态。 */
  closingBlocked: () => boolean
}

export function useFormDialogGuard(opts: FormDialogGuardOptions): FormDialogGuard {
  let promptOpen = false

  function closingBlocked(): boolean {
    return Boolean(opts.busy?.())
  }

  async function requestClose(): Promise<boolean> {
    if (!opts.open()) return true
    if (opts.busy?.()) {
      toast('正在保存，请稍候再关闭', 'info')
      return false
    }
    if (!opts.isDirty()) {
      opts.onClose()
      return true
    }
    if (promptOpen) return false
    promptOpen = true
    try {
      const name = opts.label?.() || '表单'
      const ok = await confirmDialog({
        title: '放弃未保存的修改？',
        message: `「${name}」里有还没保存的修改，关闭后会丢失。`,
        detail: '已修改，未保存',
        confirmText: '放弃修改',
        cancelText: '继续编辑',
        danger: true,
      })
      if (!ok) return false
      opts.onClose()
      return true
    } finally {
      promptOpen = false
    }
  }

  function onBeforeUnload(e: BeforeUnloadEvent) {
    if (!opts.open()) return
    if (!opts.busy?.() && !opts.isDirty()) return
    e.preventDefault()
    e.returnValue = ''
  }

  onMounted(() => window.addEventListener('beforeunload', onBeforeUnload))
  onBeforeUnmount(() => window.removeEventListener('beforeunload', onBeforeUnload))

  return { requestClose, closingBlocked }
}
