import type { Directive } from 'vue'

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
 * 它会做四件事：
 *  1. 补 role="dialog" / aria-modal / aria-labelledby（指向弹层里的 h2）
 *  2. 打开时把焦点移进弹层，关闭时还给原来的元素
 *  3. ESC 关闭（等价于点遮罩，沿用各页面已有的 @click.self 逻辑）
 *  4. Tab / Shift+Tab 在弹层内循环，不会跑到背后的页面上
 *  5. 弹层打开期间给「弹层所在层级的其它兄弟节点」加 inert，读屏和 Tab 都不会跑到背景页面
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

/**
 * 弹层是从 body > #app 起层层嵌套的，不能简单给 body 的其它子节点加 inert
 * （那样弹层自己也在 #app 里，会被一起冻住）。做法是自弹层向上走到 body，
 * 每一层只冻住"当前节点以外的兄弟"，弹层自己及其祖先路径不受影响。
 */
function inertAround(el: HTMLElement): Inerted[] {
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
      // FeedbackHost 的可见 toast 区（含可点的关闭按钮）。两者都要保持可用，
      // 否则编辑弹层打开时保存失败的 toast 读不到、也点不掉。
      if (sib.id === 'd2x-live' || sib.classList.contains('sf-toasts')) continue
      out.push({ el: sib, had: sib.hasAttribute('inert') })
      sib.setAttribute('inert', '')
    }
    cur = parent
  }
  return out
}

function open(el: HTMLElement) {
  if (el.getAttribute('role') === 'dialog') return // 已经处理过（重复挂载保护）
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-modal', 'true')

  const title = el.querySelector<HTMLElement>('.sheet-head h2, .sheet h2, h2')
  if (title) {
    if (!title.id) title.id = `sheet-title-${++seq}`
    el.setAttribute('aria-labelledby', title.id)
  }

  const back = document.activeElement as HTMLElement | null
  ;(el as HTMLElement & { __sheetBack?: HTMLElement | null }).__sheetBack = back

  // 焦点先进弹层：优先第一个可聚焦控件，没有就落在 sheet 本身
  const box = (el.querySelector<HTMLElement>('.sheet') ?? el) as HTMLElement
  if (!box.hasAttribute('tabindex')) box.setAttribute('tabindex', '-1')
  requestAnimationFrame(() => {
    const first = focusables(el)[0]
    ;(first ?? box).focus({ preventScroll: true })
  })

  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      // 各页面的关闭逻辑都挂在遮罩的 @click.self 上，合成一次点击最省事
      el.click()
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
    } else if (!ev.shiftKey && active === last) {
      ev.preventDefault()
      first.focus()
    }
  }
  el.addEventListener('keydown', onKey)
  const self = el as HTMLElement & {
    __sheetKey?: (e: KeyboardEvent) => void
    __sheetInert?: Inerted[]
  }
  self.__sheetKey = onKey
  self.__sheetInert = inertAround(el)
}

function close(el: HTMLElement) {
  const self = el as HTMLElement & {
    __sheetKey?: (e: KeyboardEvent) => void
    __sheetBack?: HTMLElement | null
    __sheetInert?: Inerted[]
  }
  if (self.__sheetKey) el.removeEventListener('keydown', self.__sheetKey)
  for (const it of self.__sheetInert ?? []) {
    if (!it.had) it.el.removeAttribute('inert')
  }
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

export const vSheet: Directive<HTMLElement, boolean | undefined> = {
  mounted(el) {
    open(el)
  },
  updated(el) {
    if (!el.getAttribute('role')) open(el)
  },
  beforeUnmount(el) {
    close(el)
  },
}
