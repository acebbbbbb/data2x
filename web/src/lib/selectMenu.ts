/**
 * 原生 <select> 的下拉面板统一增强（2026-12-18）。
 *
 * 为什么不能只改 CSS：<select> 展开后的 option 列表由操作系统/浏览器绘制，网页 CSS 改不了
 * 它的直角、蓝色高亮和行高；我们的 .select 控件是 11px 圆角、软高亮，一展开就变成系统直角白框。
 * 这里保留原生 <select>（表单语义、v-model/@change、自动化 selectOption 全不变），
 * 只在用户点开时拦截默认弹层，改由 app 自己绘制一颗和全站一致的面板：
 * - 14px 圆角、surface 底、发丝边、浮层阴影；选项 8px 圆角（14 = 6 padding + 8，同心）；
 * - 选中项 accent-soft 底 + 复选图标；hover/键盘 active 同色系；文字用 --ink 保持对比度；
 * - 宽度至少等于控件、可增长到 360px 以完整显示长选项（长 schema 名不再截断），超出视口会夹紧；
 * - 上/下方空间不足自动翻转；列表超过可视高度内部滚动；滚动/缩放/点击外部/Tab 关闭；
 * - 键盘：Enter/Space/↓/↑ 打开，↑↓ Home End PageUp PageDown 移动，Enter/Space 选中，Esc 关闭，
 *   首字母跳转；焦点仍在原生 select 上（aria-activedescendant 指向选项），不会破坏弹框焦点陷阱；
 * - 打开面板时 Esc 会被先消费，不会误关外层任务弹框。
 *
 * 兼容性：桌面 Chromium/Edge 走 mousedown 拦截；Safari/Firefox 未做真实浏览器验证（与既有报告一致）。
 * 原生下拉在键盘/脚本未经过拦截时仍可用（我们只 preventDefault，不 replace 元素）。
 */

export interface SelectMenuOption {
  index: number
  value: string
  label: string
  disabled: boolean
  selected: boolean
}

export interface MenuAnchorRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface MenuBox {
  left: number
  top: number
  width: number
  maxHeight: number
  placement: 'below' | 'above'
}

/** 从 `from` 出发（不含 from）按 step 找到下一个可用选项；找不到返回 -1。 */
export function nextEnabledIndex(
  options: readonly { disabled?: boolean }[],
  from: number,
  step: 1 | -1,
): number {
  const n = options.length
  if (!n) return -1
  for (let k = 0; k < n; k++) {
    const i = (((from + step * (k + 1)) % n) + n) % n
    if (!options[i]?.disabled) return i
  }
  return -1
}

/** 打开时默认停在已选项；没有已选项（占位）则第一个可用项。 */
export function initialEnabledIndex(options: readonly { disabled?: boolean; selected?: boolean }[]): number {
  const selected = options.findIndex((o) => o.selected && !o.disabled)
  if (selected >= 0) return selected
  return options.findIndex((o) => !o.disabled)
}

/** 面板的 fixed 几何：左右夹紧在视口内，下方不够时翻到上方，并给出内部滚动上限。 */
export function computeMenuBox(
  anchor: MenuAnchorRect,
  desiredWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
  gap = 6,
): MenuBox {
  const maxWidth = Math.max(120, viewportWidth - margin * 2)
  const width = Math.round(Math.min(maxWidth, Math.max(anchor.width, desiredWidth)))
  const left = Math.round(
    Math.min(Math.max(margin, anchor.left), Math.max(margin, viewportWidth - margin - width)),
  )
  const below = viewportHeight - margin - (anchor.bottom + gap)
  const above = anchor.top - gap - margin
  const naturalCap = Math.min(340, Math.max(96, viewportHeight - margin * 2))
  let placement: 'below' | 'above' = 'below'
  if (below < Math.min(menuHeight, 160) && above > below) placement = 'above'
  const available = placement === 'below' ? below : above
  const maxHeight = Math.round(Math.max(96, Math.min(naturalCap, available)))
  const shownHeight = Math.min(menuHeight, maxHeight)
  const top = Math.round(
    placement === 'below'
      ? anchor.bottom + gap
      : Math.max(margin, anchor.top - gap - shownHeight),
  )
  return { left, top, width, maxHeight, placement }
}

const MENU_CLASS = 'app-select-menu'
const CHECK_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9.4" opacity=".18"/><path d="M9.6 16.4 5.7 12.5l1.7-1.7 2.2 2.2 6.9-6.9 1.7 1.7z"/></svg>'

interface SavedAria {
  haspopup: string | null
  expanded: string | null
  controls: string | null
  activeDescendant: string | null
}

let installed = false
let openSelect: HTMLSelectElement | null = null
let menuEl: HTMLDivElement | null = null
let scrollEl: HTMLDivElement | null = null
let optionEls: HTMLDivElement[] = []
let optionData: SelectMenuOption[] = []
let activeIndex = -1
let savedAria: SavedAria | null = null
let menuSeq = 0
let typeBuffer = ''
let typeTimer: ReturnType<typeof setTimeout> | undefined

function isEnhancedSelect(t: EventTarget | null): t is HTMLSelectElement {
  return (
    t instanceof HTMLSelectElement &&
    !t.disabled &&
    !t.matches(':disabled') && // fieldset disabled 不会反映到 select.disabled 属性
    !t.multiple &&
    t.getAttribute('data-native-select') !== 'true'
  )
}

function readOptions(sel: HTMLSelectElement): SelectMenuOption[] {
  return Array.from(sel.options).map((o, index) => ({
    index,
    value: o.value,
    label: (o.label || o.textContent || '').replace(/\s+/g, ' ').trim(),
    disabled: o.disabled,
    selected: index === sel.selectedIndex,
  }))
}

function menuLabel(sel: HTMLSelectElement): string {
  const aria = sel.getAttribute('aria-label')?.trim()
  if (aria) return aria
  const by = sel.getAttribute('aria-labelledby')?.trim()
  if (by) {
    const txt = by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() || '')
      .filter(Boolean)
      .join(' ')
    if (txt) return txt
  }
  const label = sel.closest('label')
  if (label) {
    const clone = label.cloneNode(true) as HTMLElement
    clone.querySelectorAll('select, option, input, button, textarea').forEach((n) => n.remove())
    const txt = clone.textContent?.replace(/\s+/g, ' ').replace(/[*＊]/g, '').trim()
    if (txt) return txt
  }
  return sel.getAttribute('title')?.trim() || '选择选项'
}

function scrollOptionIntoView(index: number) {
  const view = scrollEl ?? menuEl
  if (!view) return
  const el = optionEls[index]
  if (!el) return
  const mr = view.getBoundingClientRect()
  const rr = el.getBoundingClientRect()
  // 面板入场动画有 0.985 缩放；getBoundingClientRect 会受缩放影响，直接用 rect 差会算少几像素，
  // 导致已选项底部仍被裁。先按 offsetHeight 还原比例，再换算成滚动坐标，并留 8px 内边距。
  const scale = view.offsetHeight > 0 ? mr.height / view.offsetHeight : 1
  const itemTop = (rr.top - mr.top) / scale + view.scrollTop
  const itemBottom = (rr.bottom - mr.top) / scale + view.scrollTop
  const viewTop = view.scrollTop
  const viewBottom = viewTop + view.clientHeight
  const pad = 8
  if (itemTop < viewTop + pad) view.scrollTop = Math.max(0, itemTop - pad)
  else if (itemBottom > viewBottom - pad) view.scrollTop = itemBottom - view.clientHeight + pad
}

function setActive(index: number) {
  if (index < 0 || index >= optionEls.length || optionData[index]?.disabled) return
  activeIndex = index
  optionEls.forEach((el, i) => el.classList.toggle('is-active', i === index))
  if (openSelect && optionEls[index]) {
    openSelect.setAttribute('aria-activedescendant', optionEls[index].id)
  }
  scrollOptionIntoView(index)
}

function restoreAria() {
  if (!openSelect || !savedAria) return
  const s = openSelect
  const apply = (name: string, value: string | null) => {
    if (value === null) s.removeAttribute(name)
    else s.setAttribute(name, value)
  }
  apply('aria-haspopup', savedAria.haspopup)
  apply('aria-expanded', savedAria.expanded)
  apply('aria-controls', savedAria.controls)
  apply('aria-activedescendant', savedAria.activeDescendant)
}

function closeMenu(restoreFocus = false) {
  if (typeTimer) {
    clearTimeout(typeTimer)
    typeTimer = undefined
  }
  typeBuffer = ''
  const select = openSelect
  restoreAria()
  if (select) select.removeAttribute('data-select-open')
  if (menuEl) menuEl.remove()
  menuEl = null
  scrollEl = null
  optionEls = []
  optionData = []
  savedAria = null
  openSelect = null
  activeIndex = -1
  if (restoreFocus && select && document.contains(select)) select.focus({ preventScroll: true })
}

function chooseOption(index: number) {
  const select = openSelect
  const opt = optionData[index]
  if (!select || !opt || opt.disabled) return
  const before = select.selectedIndex
  closeMenu()
  if (document.contains(select)) select.focus({ preventScroll: true })
  if (before !== opt.index) {
    select.selectedIndex = opt.index
    select.dispatchEvent(new Event('input', { bubbles: true }))
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
}

function moveActive(delta: number) {
  if (!optionData.length) return
  const next = nextEnabledIndex(optionData, activeIndex, delta > 0 ? 1 : -1)
  if (next >= 0) setActive(next)
}

function jumpActive(edge: 'first' | 'last') {
  if (!optionData.length) return
  if (edge === 'first') {
    const i = optionData.findIndex((o) => !o.disabled)
    if (i >= 0) setActive(i)
  } else {
    for (let i = optionData.length - 1; i >= 0; i--) {
      if (!optionData[i]?.disabled) {
        setActive(i)
        break
      }
    }
  }
}

function typeahead(ch: string) {
  typeBuffer += ch.toLocaleLowerCase()
  if (typeTimer) clearTimeout(typeTimer)
  typeTimer = setTimeout(() => {
    typeBuffer = ''
    typeTimer = undefined
  }, 650)
  const chars = typeBuffer
  if (!optionData.length) return
  const start = activeIndex < 0 ? 0 : activeIndex
  for (let k = 1; k <= optionData.length; k++) {
    const i = (start + k) % optionData.length
    const o = optionData[i]
    if (!o || o.disabled) continue
    if (o.label.toLocaleLowerCase().startsWith(chars)) {
      setActive(i)
      return
    }
  }
}

function applyBox(select: HTMLSelectElement) {
  if (!menuEl) return
  const rect = select.getBoundingClientRect()
  if (!rect.width || !rect.height) {
    closeMenu()
    return
  }
  const cs = getComputedStyle(select)
  const canvas = document.createElement('canvas')
  const cx = canvas.getContext('2d')
  let maxLabel = 140
  if (cx) {
    cx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    for (const o of optionData) maxLabel = Math.max(maxLabel, cx.measureText(o.label).width)
  }
  const desiredWidth = Math.max(rect.width, Math.min(360, maxLabel + 58))
  // 先按自然高度量一次，再决定朝下/朝上以及内部滚动上限。
  menuEl.style.maxHeight = 'none'
  menuEl.style.width = `${Math.round(Math.min(360, desiredWidth))}px`
  const naturalHeight = menuEl.offsetHeight
  const box = computeMenuBox(rect, desiredWidth, naturalHeight, window.innerWidth, window.innerHeight)
  menuEl.style.left = `${box.left}px`
  menuEl.style.top = `${box.top}px`
  menuEl.style.width = `${box.width}px`
  menuEl.style.maxHeight = `${box.maxHeight}px`
  menuEl.dataset.placement = box.placement
  menuEl.style.visibility = 'visible'
}

function openMenu(select: HTMLSelectElement, move: 'none' | 'down' | 'up' = 'none') {
  if (!isEnhancedSelect(select)) return
  if (openSelect === select && menuEl) return
  if (menuEl) closeMenu()
  const rect = select.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const options = readOptions(select)
  if (!options.length) return

  optionData = options
  openSelect = select
  savedAria = {
    haspopup: select.getAttribute('aria-haspopup'),
    expanded: select.getAttribute('aria-expanded'),
    controls: select.getAttribute('aria-controls'),
    activeDescendant: select.getAttribute('aria-activedescendant'),
  }
  menuSeq += 1
  const menuId = `app-select-menu-${menuSeq}`
  const menu = document.createElement('div')
  menu.className = MENU_CLASS
  menu.id = menuId
  menu.setAttribute('role', 'listbox')
  menu.setAttribute('tabindex', '-1')
  menu.setAttribute('aria-label', menuLabel(select))
  menu.style.visibility = 'hidden'
  menu.style.position = 'fixed'
  menu.style.left = '0px'
  menu.style.top = '0px'
  // 外层负责 14px 圆角/边框/阴影并用 overflow:hidden 裁掉滚动条在四角的溢出；
  // 内层才是滚动容器（滚动条若画在外层自身，会盖住圆角，出现“有滚动条就没圆角”）。
  const scroll = document.createElement('div')
  scroll.className = 'app-select-scroll'
  optionEls = []
  options.forEach((o) => {
    const row = document.createElement('div')
    row.className = 'app-select-opt'
    row.id = `${menuId}-opt-${o.index}`
    row.dataset.index = String(o.index)
    row.setAttribute('role', 'option')
    row.setAttribute('aria-selected', o.selected ? 'true' : 'false')
    if (o.disabled) row.setAttribute('aria-disabled', 'true')
    row.classList.toggle('is-selected', o.selected)
    row.classList.toggle('is-disabled', o.disabled)
    if (!o.disabled) row.tabIndex = -1
    const label = document.createElement('span')
    label.className = 'app-select-opt-label'
    label.textContent = o.label
    row.title = o.label
    const check = document.createElement('span')
    check.className = 'app-select-check'
    check.setAttribute('aria-hidden', 'true')
    check.innerHTML = CHECK_SVG
    row.append(label, check)
    scroll.appendChild(row)
    optionEls.push(row)
  })
  menu.appendChild(scroll)
  menu.addEventListener('mousedown', (e) => e.preventDefault())
  menu.addEventListener('mousemove', (e) => {
    const t = e.target instanceof Element ? e.target.closest('[role="option"]') : null
    if (!(t instanceof HTMLElement)) return
    const i = optionEls.indexOf(t as HTMLDivElement)
    if (i >= 0 && i !== activeIndex && !optionData[i]?.disabled) setActive(i)
  })
  menu.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target.closest('[role="option"]') : null
    if (!(t instanceof HTMLElement)) return
    const i = optionEls.indexOf(t as HTMLDivElement)
    if (i >= 0) chooseOption(i)
  })
  document.body.appendChild(menu)
  menuEl = menu
  scrollEl = menu.querySelector<HTMLDivElement>('.app-select-scroll')

  select.setAttribute('aria-haspopup', 'listbox')
  select.setAttribute('aria-expanded', 'true')
  select.setAttribute('aria-controls', menuId)
  select.setAttribute('data-select-open', '')

  let idx = initialEnabledIndex(options)
  if (move === 'down') idx = nextEnabledIndex(options, idx, 1)
  if (move === 'up') idx = nextEnabledIndex(options, idx, -1)
  if (idx < 0) idx = initialEnabledIndex(options)
  activeIndex = -1
  setActive(idx)
  applyBox(select)
  // 定位/限高之后菜单的可视窗口才最终确定；再对齐一次，确保高索引的已选项（如长 Schema 列表）在可视区。
  if (activeIndex >= 0) scrollOptionIntoView(activeIndex)
}

function onMouseDown(e: MouseEvent) {
  if (e.button !== 0) return
  const targetSel = e.target instanceof Element ? e.target.closest('select') : null
  const insideMenu = !!(menuEl && e.target instanceof Node && menuEl.contains(e.target))
  if (menuEl && !insideMenu) {
    if (!(targetSel instanceof HTMLSelectElement) || !isEnhancedSelect(targetSel) || targetSel !== openSelect) {
      closeMenu()
    }
  }
  if (!(targetSel instanceof HTMLSelectElement) || !isEnhancedSelect(targetSel)) return
  // 关键：阻止系统原生弹层（它无法被 CSS 圆角化）；焦点与表单值仍由原生 select 持有。
  e.preventDefault()
  targetSel.focus({ preventScroll: true })
  if (openSelect === targetSel && menuEl) {
    closeMenu()
    return
  }
  openMenu(targetSel, 'none')
}

function onKeyDown(e: KeyboardEvent) {
  if (menuEl && openSelect) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      closeMenu(true)
      return
    }
    if (e.key === 'Tab') {
      closeMenu()
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      moveActive(e.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      e.stopPropagation()
      jumpActive(e.key === 'Home' ? 'first' : 'last')
      return
    }
    if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault()
      e.stopPropagation()
      for (let k = 0; k < 6; k++) moveActive(e.key === 'PageDown' ? 1 : -1)
      return
    }
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault()
      e.stopPropagation()
      if (activeIndex >= 0) chooseOption(activeIndex)
      return
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      typeahead(e.key)
      return
    }
    return
  }
  const sel = e.target instanceof HTMLSelectElement && isEnhancedSelect(e.target) ? e.target : null
  if (!sel) return
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    e.stopPropagation()
    sel.focus({ preventScroll: true })
    openMenu(sel, e.key === 'ArrowDown' ? 'down' : e.key === 'ArrowUp' ? 'up' : 'none')
  }
}

function onViewportChange(e: Event) {
  if (!menuEl) return
  if (e.type === 'scroll' && e.target instanceof Node && menuEl.contains(e.target)) return
  closeMenu()
}

function onWindowBlur() {
  if (menuEl) closeMenu()
}

/** 安装一次（main.ts 启动时调用）。返回清理函数，主要给测试/热更新用。 */
export function installSelectMenu(): () => void {
  if (installed) return () => {}
  installed = true
  window.addEventListener('mousedown', onMouseDown, true)
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('scroll', onViewportChange, { capture: true, passive: true })
  window.addEventListener('resize', onViewportChange, { passive: true })
  window.addEventListener('blur', onWindowBlur)
  return () => {
    installed = false
    window.removeEventListener('mousedown', onMouseDown, true)
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('scroll', onViewportChange, true)
    window.removeEventListener('resize', onViewportChange)
    window.removeEventListener('blur', onWindowBlur)
    closeMenu()
  }
}
