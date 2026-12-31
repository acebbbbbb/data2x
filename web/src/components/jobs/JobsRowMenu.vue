<script setup lang="ts">
/**
 * Jobs 行「更多操作」溢出菜单（Teleport 到 body）。
 *
 * 定位 / 键盘 / 焦点都在这里；业务动作只 emit 给 JobsRow，再由 JobsRow 复用既有 emit 链
 * （JobsVirtualRow → rowCtx）触发真实请求 / 弹层，不新增任何数据或全局状态。
 *
 * - 只有菜单打开并挂载时才注册 window 级 pointerdown/scroll/resize，卸载即移除：不会给每行常驻监听。
 * - 键盘：↑/↓ 循环、Home/End 首尾、Esc 关闭并把焦点还回触发按钮、Tab 关闭后按自然顺序继续。
 * - 选中动作时先把焦点还给触发按钮再关闭：随后打开的弹层 / confirm 会以该按钮为 prevFocus，
 *   关闭弹层后焦点回到本行，而不是已经卸载的菜单项。
 * - Teleport 到 body + position: fixed：不会被 .jobcard 的 overflow: hidden 或虚拟列表裁切。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import AppIcon from '../AppIcon.vue'
import type { Job } from '../../api'

type MenuAction = 'ddl' | 'compare' | 'group' | 'copy' | 'edit' | 'remove'
type MenuItemDef = { action: MenuAction; label: string; danger?: boolean; busy?: boolean }
type MenuGroupDef = { label: string; items: MenuItemDef[] }

const props = withDefaults(
  defineProps<{
    job: Job
    variant?: 'loose' | 'group'
    anchor: HTMLElement | null
    menuId: string
    initialFocus?: 'first' | 'last'
    busyDdl?: boolean
    busyCmp?: boolean
    /** FE-05：当前角色可否执行写操作；false 时除只读「建表语句」外菜单项禁用并附原因。 */
    canManage?: boolean
    /** 无权操作的原因（禁用项 title / 菜单底部说明）。 */
    manageDeniedReason?: string
  }>(),
  { variant: 'loose', initialFocus: 'first', busyDdl: false, busyCmp: false, canManage: true, manageDeniedReason: '' },
)
const emit = defineEmits<{
  (e: 'action', action: MenuAction): void
  /** restore=把焦点还给触发按钮；auto=仅在焦点掉到 body/丢失时归还；none=交给浏览器自然 Tab 顺序。 */
  (e: 'close', mode?: 'restore' | 'auto' | 'none'): void
}>()

const menuEl = ref<HTMLElement | null>(null)
const pos = ref({ left: 8, top: 8, ready: false })

const isGroupKid = computed(() => props.variant === 'group')

/** 组内子任务与单独任务的既有能力差异：子任务只有「编辑」（其余动作原本就没有渲染/没有 ctx handler）。 */
const groups = computed<MenuGroupDef[]>(() => {
  if (isGroupKid.value) {
    return [{ label: '任务管理', items: [{ action: 'edit', label: '编辑' }] }]
  }
  return [
    {
      label: '常规',
      items: [
        { action: 'ddl', label: '建表语句', busy: props.busyDdl },
        { action: 'compare', label: '对账', busy: props.busyCmp },
      ],
    },
    {
      label: '任务管理',
      items: [
        { action: 'group', label: '归组' },
        { action: 'copy', label: '复制' },
        { action: 'edit', label: '编辑' },
      ],
    },
    {
      label: '危险操作',
      items: [{ action: 'remove', label: '删除', danger: true }],
    },
  ]
})

/* ------------------------------ 定位（fixed + 视口夹取） ------------------------------ */

function positionMenu(): void {
  const el = menuEl.value
  const anchor = props.anchor
  if (!el || !anchor || !anchor.isConnected) {
    pos.value = { left: 8, top: 8, ready: true }
    return
  }
  const r = anchor.getBoundingClientRect()
  // 用 offsetWidth/Height 而不是 getBoundingClientRect：入场动画带 scale(0.985)，
  // 入场首帧的 rect 会偏小 ~1.5%，导致菜单右边缘 / 上翻位置差几个像素。
  const mw = el.offsetWidth
  const mh = el.offsetHeight
  const vw = window.innerWidth
  const vh = window.innerHeight
  const margin = 8
  const gap = 8
  // 右边缘对齐「更多」按钮；空间不足时左右夹取，下方放不下就翻到按钮上方。
  let left = r.right - mw
  left = Math.min(Math.max(margin, left), Math.max(margin, vw - mw - margin))
  let top = r.bottom + gap
  if (top + mh > vh - margin) top = r.top - gap - mh
  top = Math.min(Math.max(margin, top), Math.max(margin, vh - mh - margin))
  pos.value = { left: Math.round(left), top: Math.round(top), ready: true }
}

/* ------------------------------ 焦点 / 键盘 ------------------------------ */

function menuItems(): HTMLElement[] {
  const el = menuEl.value
  if (!el) return []
  return Array.from(el.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'))
}

function focusItem(which: 'first' | 'last' | number): void {
  const items = menuItems()
  if (!items.length) {
    menuEl.value?.focus({ preventScroll: true })
    return
  }
  const target =
    typeof which === 'number'
      ? items[Math.min(Math.max(0, which), items.length - 1)]
      : which === 'last'
        ? items[items.length - 1]
        : items[0]
  target?.focus({ preventScroll: true })
}

function onKeydown(ev: KeyboardEvent): void {
  if (ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey) return
  if (ev.key === 'Escape') {
    ev.preventDefault()
    ev.stopPropagation()
    emit('close', 'restore')
    return
  }
  if (ev.key === 'Tab') {
    // 不 preventDefault：关掉菜单后让浏览器把焦点交给下一个自然 Tab 目标（不抢回触发按钮）。
    emit('close', 'none')
    return
  }
  const items = menuItems()
  if (!items.length) return
  const active = document.activeElement as HTMLElement | null
  const idx = active ? items.indexOf(active) : -1
  switch (ev.key) {
    case 'ArrowDown':
      ev.preventDefault()
      ev.stopPropagation()
      focusItem(idx < 0 ? 0 : (idx + 1) % items.length)
      break
    case 'ArrowUp':
      ev.preventDefault()
      ev.stopPropagation()
      focusItem(idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length)
      break
    case 'Home':
      ev.preventDefault()
      ev.stopPropagation()
      focusItem(0)
      break
    case 'End':
      ev.preventDefault()
      ev.stopPropagation()
      focusItem(items.length - 1)
      break
    default:
      break
  }
}

function choose(action: MenuAction): void {
  // 禁用项（无权限）即便被程序化触发也不上报，避免绕过禁用态
  if (deniedOf(action)) return
  // 先把焦点还给触发按钮：稍后挂载的弹层会记录它作为 prevFocus，关闭弹层后焦点可回到本行。
  const anchor = props.anchor
  if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true })
  emit('action', action)
  emit('close', 'auto')
}

/**
 * FE-05：当前角色对该菜单项是否无权（返回原因，空串=可用）。
 * 只有「建表语句」是只读接口（GET /api/jobs/{id}/ddl = Editor），editor 仍可用；
 * 对账（POST /api/compare/job）、归组、复制、编辑、删除后端都要求 Admin。
 */
function deniedOf(action: MenuAction): string {
  if (props.canManage || action === 'ddl') return ''
  return props.manageDeniedReason || '当前角色无权执行该操作，请联系系统管理员授权'
}

/* ------------------------------ 全局关闭（仅挂载期间） ------------------------------ */

const INTERACTIVE_SELECTOR =
  'a[href],button,input,select,textarea,summary,[contenteditable="true"],[tabindex]:not([tabindex="-1"])'

function onDocPointerDown(ev: PointerEvent): void {
  const target = ev.target as Node | null
  if (!target) return
  if (menuEl.value?.contains(target)) return
  if (props.anchor?.contains(target)) return
  const el = target instanceof Element ? target : null
  const interactive = !!el?.closest(INTERACTIVE_SELECTOR)
  // 点空白 / 非可聚焦区域：把焦点还给触发按钮；点另一个可聚焦控件则让浏览器按默认把焦点交给它。
  // pointerdown 之后的 mousedown 默认行为可能把焦点交给带 tabindex=-1 的祖先（如 #main-view），
  // 所以挂一个一次性的 click 捕获回调，在本轮点击落定后再归还焦点。
  if (!interactive && props.anchor && props.anchor.isConnected) {
    const anchor = props.anchor
    const restore = (): void => {
      window.removeEventListener('click', restore, true)
      if (anchor.isConnected && document.activeElement !== anchor) anchor.focus({ preventScroll: true })
    }
    window.addEventListener('click', restore, true)
    window.setTimeout(() => window.removeEventListener('click', restore, true), 600)
  }
  emit('close', 'auto')
}

function onDocScroll(ev: Event): void {
  const target = ev.target as Node | null
  if (target && menuEl.value?.contains(target)) return
  // 列表滚动（行可能被虚拟化卸载）或页面滚动：直接关，不把焦点拉回可能已经滚走的行。
  emit('close', 'auto')
}

function onWindowResize(): void {
  emit('close', 'restore')
}

onMounted(() => {
  positionMenu()
  window.addEventListener('pointerdown', onDocPointerDown, true)
  window.addEventListener('scroll', onDocScroll, true)
  window.addEventListener('resize', onWindowResize)
  void nextTick(() => {
    // 弹层在 onMounted 里先以 visibility: hidden 完成测量，再显形并聚焦；preventScroll 不改列表滚动位置。
    positionMenu()
    focusItem(props.initialFocus)
  })
})

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onDocPointerDown, true)
  window.removeEventListener('scroll', onDocScroll, true)
  window.removeEventListener('resize', onWindowResize)
})
</script>

<template>
  <Teleport to="body">
    <div
      :id="menuId"
      ref="menuEl"
      class="row-menu"
      role="menu"
      :aria-label="`「${job.name}」的更多操作`"
      :style="{ left: pos.left + 'px', top: pos.top + 'px', visibility: pos.ready ? 'visible' : 'hidden' }"
      tabindex="-1"
      data-jobs-row-menu="1"
      @keydown="onKeydown"
      @contextmenu.prevent
    >
      <div class="row-menu-head" aria-hidden="true">
        <span class="row-menu-eyebrow">任务操作</span>
        <span class="row-menu-name">{{ job.name }}</span>
      </div>

      <template v-for="(group, gi) in groups" :key="group.label">
        <div v-if="gi > 0" class="row-menu-sep" role="separator" />
        <div class="row-menu-group" role="group" :aria-label="group.label">
          <div class="row-menu-group-label" aria-hidden="true">{{ group.label }}</div>
          <button
            v-for="item in group.items"
            :key="item.action"
            type="button"
            role="menuitem"
            class="row-menu-item"
            :class="{ 'row-menu-item--danger': !!item.danger, 'is-busy': !!item.busy }"
            :disabled="!!item.busy || !!deniedOf(item.action)"
            :aria-busy="item.busy ? 'true' : undefined"
            :aria-disabled="deniedOf(item.action) ? 'true' : undefined"
            :title="deniedOf(item.action) || undefined"
            :data-menu-action="item.action"
            tabindex="-1"
            @click="choose(item.action)"
          >
            <span class="row-menu-ico" aria-hidden="true">
              <span v-if="item.busy" class="row-menu-spin" />
              <svg v-else-if="item.action === 'ddl'" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <rect x="4.2" y="3" width="15.6" height="18" rx="3.6" opacity=".34" />
                <rect x="7.4" y="7" width="9.2" height="2.2" rx="1.1" />
                <rect x="7.4" y="11.2" width="6.4" height="2.2" rx="1.1" opacity=".82" />
                <rect x="7.4" y="15.4" width="4.2" height="2.2" rx="1.1" opacity=".62" />
              </svg>
              <svg v-else-if="item.action === 'compare'" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <rect x="3" y="4.4" width="7.6" height="15.2" rx="2.6" opacity=".38" />
                <rect x="13.4" y="4.4" width="7.6" height="15.2" rx="2.6" opacity=".72" />
                <rect x="9.4" y="8.4" width="5.2" height="2.2" rx="1.1" />
                <rect x="9.4" y="13.4" width="5.2" height="2.2" rx="1.1" opacity=".7" />
              </svg>
              <svg v-else-if="item.action === 'copy'" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <rect x="8.6" y="3.4" width="11.8" height="13.6" rx="3.4" opacity=".4" />
                <rect x="3.6" y="7" width="11.8" height="13.6" rx="3.4" />
                <rect x="6.4" y="11.2" width="6.2" height="2.2" rx="1.1" opacity=".5" />
              </svg>
              <svg v-else-if="item.action === 'edit'" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M15.6 3.7a2.2 2.2 0 0 1 3.1 0l1.6 1.6a2.2 2.2 0 0 1 0 3.1L9.4 19.3 3 21l1.7-6.4L15.6 3.7Z" />
                <path d="m13.3 6 4.7 4.7-1.7 1.7-4.7-4.7 1.7-1.7Z" opacity=".38" />
                <rect x="2.6" y="19.4" width="8.4" height="2.2" rx="1.1" opacity=".42" />
              </svg>
              <AppIcon v-else-if="item.action === 'group'" name="modeling" :size="16" />
              <AppIcon v-else name="trash" :size="16" />
            </span>
            <span class="row-menu-label">{{ item.label }}</span>
            <span v-if="item.busy" class="row-menu-busy">{{ item.action === 'ddl' ? '生成中…' : '读取中…' }}</span>
          </button>
        </div>
      </template>

      <div v-if="!canManage" class="row-menu-note" data-row-menu-denied="1">
        {{ manageDeniedReason || '当前角色为只读：写操作需要管理员（admin）授权。' }}
      </div>
      <div class="row-menu-foot" aria-hidden="true">↑↓ 选择 · Esc 关闭</div>
    </div>
  </Teleport>
</template>

<style scoped>
/* Chrome 层：浮在内容之上的菜单，半透明 + backdrop-filter + 白色高光边（不做玻璃套玻璃）。 */
.row-menu {
  position: fixed;
  z-index: var(--z-menu, 70);
  width: 236px;
  max-width: calc(100vw - 16px);
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px;
  border: 1px solid rgba(255, 255, 255, 0.86);
  border-radius: 17px;
  background:
    linear-gradient(145deg, rgba(255, 255, 255, 0.5), rgba(255, 255, 255, 0.07) 46%),
    rgba(253, 254, 251, 0.93);
  -webkit-backdrop-filter: blur(24px) saturate(1.35);
  backdrop-filter: blur(24px) saturate(1.35);
  color: var(--ink, #232a25);
  font-family: inherit;
  box-shadow:
    var(--shadow-float, 0 34px 80px -38px rgba(35, 50, 39, 0.5), 0 12px 28px -18px rgba(35, 50, 39, 0.2)),
    inset 0 1px 0 rgba(255, 255, 255, 0.95),
    0 0 0 1px rgba(43, 60, 48, 0.09);
  transform-origin: top right;
  animation: jr-menu-in 140ms var(--ease, cubic-bezier(0.2, 0.8, 0.2, 1)) both;
  outline: none;
}
@keyframes jr-menu-in {
  from {
    opacity: 0;
    transform: translateY(-4px) scale(0.985);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

.row-menu-head {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 7px 10px 8px;
}
.row-menu-eyebrow {
  color: var(--muted, #4c584f);
  font-size: 10px;
  font-weight: 620;
  letter-spacing: 0.1em;
}
.row-menu-name {
  color: var(--ink, #232a25);
  font-size: 12px;
  font-weight: 610;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.row-menu-group {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.row-menu-group-label {
  padding: 4px 10px 3px;
  color: var(--muted, #4c584f);
  font-size: 9.5px;
  font-weight: 620;
  letter-spacing: 0.065em;
  line-height: 1.4;
  user-select: none;
}
.row-menu-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  color: var(--ink-2, #3b473f);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 520;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 110ms ease,
    border-color 110ms ease,
    color 110ms ease,
    box-shadow 110ms ease,
    transform 110ms ease;
}
.row-menu-ico {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
  color: var(--muted, #4c584f);
  opacity: 0.82;
}
.row-menu-label {
  flex: 1 1 auto;
  min-width: 0;
}
.row-menu-busy {
  flex: none;
  color: var(--muted, #4c584f);
  font-size: 10px;
}
.row-menu-spin {
  width: 12px;
  height: 12px;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: jr-menu-spin 0.7s linear infinite;
}
@keyframes jr-menu-spin {
  to {
    transform: rotate(360deg);
  }
}

.row-menu-item:hover,
.row-menu-item:focus-visible {
  outline: none;
  background: rgba(255, 255, 255, 0.76);
  border-color: rgba(255, 255, 255, 0.9);
  color: var(--ink, #232a25);
  box-shadow:
    0 4px 10px -8px rgba(40, 60, 45, 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
.row-menu-item:hover .row-menu-ico,
.row-menu-item:focus-visible .row-menu-ico {
  opacity: 1;
  color: var(--accent, #526f5d);
}
.row-menu-item:focus-visible {
  outline: 2px solid var(--focus, var(--accent, #3f6a52));
  outline-offset: -2px;
}
.row-menu-item:active:not(:disabled) {
  transform: scale(0.985);
  background: var(--surface-3, #eef1ec);
  box-shadow: inset 0 2px 4px rgba(38, 55, 42, 0.14);
}
.row-menu-item:disabled,
.row-menu-item.is-busy {
  cursor: progress;
  opacity: 0.62;
}
/* FE-05：因角色不足而禁用（非请求中）——给 not-allowed 而非 progress */
.row-menu-item[aria-disabled="true"]:not(.is-busy) {
  cursor: not-allowed;
}
.row-menu-item--danger {
  color: var(--err-ink, #9a3f40);
}
.row-menu-item--danger .row-menu-ico {
  color: var(--err-ink, #9a3f40);
  opacity: 0.9;
}
.row-menu-item--danger:hover,
.row-menu-item--danger:focus-visible {
  color: #7e2f31;
  background: #fff6f5;
  border-color: rgba(154, 63, 64, 0.18);
}
.row-menu-item--danger:hover .row-menu-ico,
.row-menu-item--danger:focus-visible .row-menu-ico {
  color: var(--err-ink, #9a3f40);
}
.row-menu-sep {
  height: 1px;
  margin: 5px 8px;
  background: var(--line-soft, rgba(38, 51, 42, 0.065));
}
.row-menu-note {
  margin: 5px 6px 0;
  padding: 7px 9px;
  border-radius: 11px;
  border: 1px solid var(--line-soft, rgba(38, 51, 42, 0.065));
  background: var(--surface-2, #f5f6f2);
  color: var(--muted, #4c584f);
  font-size: 10.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.row-menu-foot {
  margin-top: 5px;
  padding: 7px 10px 4px;
  border-top: 1px solid var(--line-soft, rgba(38, 51, 42, 0.065));
  color: var(--muted, #4c584f);
  font-size: 10px;
  letter-spacing: 0.02em;
}

@media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
  .row-menu {
    background: var(--surface, #fffefb);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    border-color: var(--line, rgba(38, 51, 42, 0.105));
  }
}
@media (prefers-reduced-motion: reduce) {
  .row-menu,
  .row-menu-item {
    animation: none;
    transition: none;
  }
  .row-menu-spin {
    animation: none;
  }
}
@media (forced-colors: active) {
  .row-menu {
    border: 1px solid CanvasText;
    background: Canvas;
    box-shadow: none;
  }
  .row-menu-item:focus-visible {
    outline: 2px solid Highlight;
  }
}
</style>
