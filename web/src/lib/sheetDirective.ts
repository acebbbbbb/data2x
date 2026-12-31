import type { Directive } from 'vue'
import { isTopModal, popModal, pushModal } from '../components/jobs/modalStack'

/**
 * v-sheet —— 把任何一个 `.overlay` 变成"真的对话框"。
 *
 * 背景：全站 12 个弹层都是 `<div class="overlay" @click.self="...">` 手写的，
 * 长得一样但行为不一致：没有一个有 role="dialog"、没有 ESC 关闭、没有焦点陷阱、
 * 关闭后焦点丢在 body 上。逐个改 12 处不如把这个行为做成指令。
 *
 * 用法（弹层都是 v-if，打开即挂载）：
 *   <div v-if="open" class="overlay" v-sheet @click.self="open = false">
 *
 * 也可以传入关闭函数（有脏状态守卫的弹窗必须这样用，避免 Esc 绕过 requestClose）：
 *   <div v-if="open" class="overlay" v-sheet="requestClose" @click.self="requestClose">
 *
 * 它会做五件事：
 *  1. 补 role="dialog" / aria-modal / aria-labelledby（指向弹层里的 h2）
 *  2. 打开时把焦点移进弹层，关闭时还给原来的元素
 *  3. ESC 关闭（有回调走回调，否则合成遮罩点击，沿用各页面已有的 @click.self 逻辑）
 *  4. Tab / Shift+Tab 在弹层内循环，不会跑到背后的页面上
 *  5. 弹层打开期间给「弹层所在层级的其它兄弟节点」加 inert，读屏和 Tab 都不会跑到背景页面
 *
 * 键盘事件不再由每个弹层各自挂 window 监听：统一压入 modalStack，
 * 只有最顶层弹层响应（见 components/jobs/modalStack.ts）。
 */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

let seq = 0

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  )
}

type Inerted = { el: HTMLElement; had: boolean }
type SheetEl = HTMLElement & {
  __sheetKey?: (e: KeyboardEvent) => void
  __sheetBack?: HTMLElement | null
  __sheetInert?: Inerted[]
  __sheetClose?: () => void
}

/** 全局反馈层（toast / 确认框）不受弹层 inert 影响，否则出错 toast 读不到、确认框点不动。 */
function isFeedbackLayer(el: HTMLElement): boolean {
  return (
    el.id === 'd2x-live' ||
    el.classList.contains('sf-toasts') ||
    el.classList.contains('sf-confirm-overlay') ||
    el.classList.contains('sf-feedback')
  )
}

/**
 * 弹层是从 body > #app 起层层嵌套的，不能简单给 body 的其它子节点加 inert
 * （那样弹层自己也在 #app 里，会被一起冻住）。做法是自弹层向上走到 body，
 * 每一层只冻住"当前节点以外的兄弟"，弹层自己及其祖先路径不受影响。
 */
export function inertAround(el: HTMLElement): Inerted[] {
  const out: Inerted[] = []
  let cur: HTMLElement | null = el
  while (cur && cur !== document.body) {
    const parent: HTMLElement | null = cur.parentElement
    if (!parent) break
    for (const sib of [...parent.children] as HTMLElement[]) {
      if (sib === cur) continue
      if (sib.tagName === 'SCRIPT' || sib.tagName === 'STYLE') continue
      // 播报区必须留在外面：把 aria-live 一起冻住就不播报了。
      // `#d2x-live` 是 live.ts 的 sr-only 播报节点；`.sf-toasts` 是全局
      // FeedbackHost 的可见 toast 区；`.sf-confirm-overlay` 是全局确认框。
      // 三者都要保持可用，否则编辑弹层打开时保存失败的 toast 读不到、也点不掉，
      // 任务弹框里的「放弃未保存的修改？」确认框也会被底层弹框冻住。
      if (isFeedbackLayer(sib)) continue
      out.push({ el: sib, had: sib.hasAttribute('inert') })
      sib.setAttribute('inert', '')
    }
    cur = parent
  }
  return out
}

/** 还原 inertAround 记录：只移除自己加上去的（原本就有的保留）。 */
export function restoreInert(list: Inerted[] | undefined): void {
  for (const it of list ?? []) {
    if (!it.had) it.el.removeAttribute('inert')
  }
}

function open(el: HTMLElement, closeValue?: boolean | (() => void)) {
  if (el.getAttribute('role') === 'dialog') return // 已经处理过（重复挂载保护）
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-modal', 'true')

  const title = el.querySelector<HTMLElement>('.sheet-head h2, .sheet h2, h2')
  if (title) {
    if (!title.id) title.id = `sheet-title-${++seq}`
    el.setAttribute('aria-labelledby', title.id)
  }

  const back = document.activeElement as HTMLElement | null
  const self = el as SheetEl
  self.__sheetBack = back
  self.__sheetClose = typeof closeValue === 'function' ? closeValue : undefined

  // 焦点先进弹层：优先第一个可聚焦控件，没有就落在 sheet 本身
  const box = (el.querySelector<HTMLElement>('.sheet') ?? el) as HTMLElement
  if (!box.hasAttribute('tabindex')) box.setAttribute('tabindex', '-1')
  requestAnimationFrame(() => {
    const first = focusables(el)[0]
    ;(first ?? box).focus({ preventScroll: true })
  })

  const onKey = (ev: KeyboardEvent) => {
    // 只响应弹层栈顶：上层确认框 / 嵌套弹层打开时，本层不抢 Esc / Tab
    if (!isTopModal(onKey)) return
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      const cb = self.__sheetClose
      if (typeof cb === 'function') cb()
      // 各页面的关闭逻辑都挂在遮罩的 @click.self 上，合成一次点击最省事
      else el.click()
      return
    }
    if (ev.key !== 'Tab') return
    const list = focusables(el)
    if (!list.length) {
      ev.preventDefault()
      box.focus({ preventScroll: true })
      return
    }
    const first = list[0]
    const last = list[list.length - 1]
    const active = document.activeElement as HTMLElement | null
    if (ev.shiftKey && (active === first || !el.contains(active))) {
      ev.preventDefault()
      last.focus()
    } else if (!ev.shiftKey && (active === last || !el.contains(active))) {
      ev.preventDefault()
      first.focus()
    }
  }
  pushModal(onKey)
  self.__sheetKey = onKey
  self.__sheetInert = inertAround(el)
}

function close(el: HTMLElement) {
  const self = el as SheetEl
  if (self.__sheetKey) popModal(self.__sheetKey)
  self.__sheetKey = undefined
  restoreInert(self.__sheetInert)
  self.__sheetInert = undefined
  const back = self.__sheetBack
  if (back && document.contains(back)) {
    // 关闭后把焦点还给触发按钮，键盘用户不会"掉回页面顶部"。
    // 但如果用户已经在这帧之前主动把焦点移到了别的可交互元素（如紧接着点了另一个菜单按钮），
    // 不能再抢回来——迟到的焦点还原会打断刚打开的菜单（P2-07a 偶发回跳行按钮的根因）。
    requestAnimationFrame(() => {
      const active = document.activeElement as HTMLElement | null
      // 帧被延迟期间，用户/其它浮层已把焦点移到弹层之外的有效元素（如刚打开的「更多」菜单）：
      // 不要再抢回来。若焦点仍在已卸载弹层/body 上，则正常归还给 back。
      if (active && active !== document.body && active !== el && document.contains(active) && !el.contains(active)) return
      if (document.contains(back)) back.focus({ preventScroll: true })
    })
  }
}

export const vSheet: Directive<HTMLElement, boolean | (() => void) | undefined> = {
  mounted(el, binding) {
    open(el, binding.value)
  },
  updated(el, binding) {
    const self = el as SheetEl
    self.__sheetClose = typeof binding.value === 'function' ? binding.value : undefined
    if (!el.getAttribute('role')) open(el, binding.value)
  },
  beforeUnmount(el) {
    close(el)
  },
}
