<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { isNavigationFailure, useRoute, useRouter } from 'vue-router'
import AppIcon from './components/AppIcon.vue'
import FeedbackHost from './components/FeedbackHost.vue'
import { attachLens } from './lib/lens'
import { GlassRenderer, type LgdGlassStatus } from './glass/renderer'
import { logout, me, session } from './lib/auth'
import { canAccessPath, roleOf } from './lib/authz'
import { appVersion, loadVersion } from './lib/version'

const route = useRoute()
const router = useRouter()
const title = computed(() => (route.meta.title as string) || '概览')
/** 登录页不套主布局（侧栏 + 顶栏都不渲染） */
const bare = computed(() => Boolean(route.meta.bare))
const user = computed(() => session.value.user)
const authOff = computed(() => session.value.mode === 'off')
/** 当前有效角色：AUTH=off 视为 admin；未知角色按最小可见面展示（can 仍全部拒绝）。 */
const role = computed(() => roleOf(session.value))

type NavIcon =
  | 'overview' | 'connections' | 'jobs' | 'metrics' | 'lineage' | 'quality'
  | 'health' | 'mv' | 'catalog' | 'modeling' | 'dataapi' | 'bell' | 'runs' | 'settings'
interface NavItem { to: string; label: string; icon: NavIcon; hint: string }
interface NavGroup { id: string; label: string; items: NavItem[] }

/**
 * 导航信息架构：按业务域分组的完整 14 个入口（角色过滤前的静态定义）。
 * 分组是可折叠的 <button>；窄屏下整栏变成抽屉，组内导航本身独立滚动。
 *
 * FE-05：实际渲染的是下面的 `groups` computed —— 按 canAccessPath（对照后端 policy.rs）
 * 过滤掉当前角色无权访问的入口；被隐藏的数量/原因在侧栏底部说明与 title 中给出。
 * 不把 viewer/editor 放进会大面积 403 的页面，直达无权 URL 由路由守卫落到 403 卡片。
 */
const NAV_GROUPS: NavGroup[] = [
  {
    id: 'workspace', label: '工作台',
    items: [{ to: '/', label: '概览', icon: 'overview', hint: '同步、质量与异常的今日总览' }],
  },
  {
    id: 'assets', label: '数据资产',
    items: [
      { to: '/connections', label: '连接管理', icon: 'connections', hint: 'HANA / MySQL / Doris 连接与测试' },
      { to: '/catalog', label: '资产目录', icon: 'catalog', hint: '全库表、视图与敏感字段目录' },
      { to: '/health', label: '数据健康', icon: 'health', hint: '表健康度、波动与数据契约' },
    ],
  },
  {
    id: 'tasks', label: '任务与运行',
    items: [
      { to: '/jobs', label: '同步任务', icon: 'jobs', hint: '同步任务编排、依赖与调度' },
      { to: '/runs', label: '运行监控', icon: 'runs', hint: '运行历史、失败重跑与日志' },
      { to: '/mv', label: '物化视图', icon: 'mv', hint: '物化视图刷新与巡检' },
      { to: '/lineage', label: '血缘', icon: 'lineage', hint: '表与任务之间的上下游关系' },
    ],
  },
  {
    id: 'develop', label: '开发与服务',
    items: [
      { to: '/modeling', label: '建模台', icon: 'modeling', hint: 'dbt 模型、SQL 编辑与构建' },
      { to: '/dataapi', label: '数据接口', icon: 'dataapi', hint: '对外数据 API、密钥与调用记录' },
        { to: '/metric-definitions', label: '指标', icon: 'metrics', hint: '指标定义、维度与查询' },
    ],
  },
  {
    id: 'governance', label: '治理与系统',
    items: [
      { to: '/quality', label: '数据质量', icon: 'quality', hint: '质量检查项与结果' },
      { to: '/notify', label: '推送设置', icon: 'bell', hint: '告警渠道、模板与推送日志' },
      { to: '/settings', label: '设置', icon: 'settings', hint: '告警规则、备份、账户与系统配置' },
    ],
  },
]

const groups = computed<NavGroup[]>(() =>
  NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((n) => canAccessPath(n.to, session.value)),
  })).filter((g) => g.items.length > 0),
)
const totalNavCount = NAV_GROUPS.reduce((n, g) => n + g.items.length, 0)
const visibleNavCount = computed(() => groups.value.reduce((n, g) => n + g.items.length, 0))
const hiddenNavCount = computed(() => totalNavCount - visibleNavCount.value)
const roleNavNote = computed(() => {
  const base = `当前角色 ${role.value}：仅显示有权限的入口`
  if (!hiddenNavCount.value) return base
  return `${base}；另有 ${hiddenNavCount.value} 个入口需要更高角色，已隐藏。如需访问请联系系统管理员授权。`
})

function routeMatches(to: string): boolean {
  if (to === '/') return route.path === '/'
  return route.path === to || route.path.startsWith(to + '/')
}

function groupOfPath(path: string): string | null {
  const hit = NAV_GROUPS.find((g) => g.items.some((n) => (n.to === '/' ? path === '/' : path === n.to || path.startsWith(n.to + '/'))))
  return hit?.id ?? null
}

// 折叠状态只影响桌面端；窄屏始终以抽屉方式呈现。
const COLLAPSE_KEY = 'd2x.rail.collapsed'
const GROUPS_KEY = 'd2x.rail.closedGroups'
function readBool(key: string): boolean {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}
function readClosed(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(GROUPS_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
  } catch { return [] }
}

const collapsed = ref(readBool(COLLAPSE_KEY))
const closedGroups = ref<string[]>(readClosed())
const isNarrow = ref(false)
const mobileOpen = ref(false)
const railEl = ref<HTMLElement | null>(null)
const barEl = ref<HTMLElement | null>(null)
const menuBtn = ref<HTMLButtonElement | null>(null)
const drawerCloseBtn = ref<HTMLButtonElement | null>(null)
const viewEl = ref<HTMLElement | null>(null)
const glassCanvas = ref<HTMLCanvasElement | null>(null)
const railCollapsed = computed(() => collapsed.value && !isNarrow.value)
/**
 * Liquid Glass（v2.1）的 token / 环境背景作用于全部路由，包括 bare 登录页。
 * 通过 <html data-ui="lgd"> 同时覆盖 Teleport 到 body 的弹层；该属性已由 index.html 在
 * 首帧前静态声明（避免冷启动先按旧 glass.css 画一帧），这里保留挂载兜底与卸载清理。
 * 旧 glass.css 保留作历史/降级，LGD token + 外壳规则在 liquid-glass.css 内按作用域覆盖。
 * 注意：liquidUi 仍表示「当前有业务外壳」——登录页只继承主题，不挂 WebGL 侧栏/折射。
 */
const liquidUi = computed(() => !bare.value)
if (typeof document !== 'undefined') document.documentElement.dataset.ui = 'lgd'
onBeforeUnmount(() => { delete document.documentElement.dataset.ui })
/** 点击抽屉里的导航后，等路由真正落定再关抽屉并把焦点交给新页面。 */
const drawerNavPending = ref(false)

function isClosed(id: string): boolean {
  return !railCollapsed.value && closedGroups.value.includes(id)
}

function toggleGroup(id: string) {
  if (railCollapsed.value) return
  const next = new Set(closedGroups.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  closedGroups.value = [...next]
  try { localStorage.setItem(GROUPS_KEY, JSON.stringify(closedGroups.value)) } catch { /* 无痕模式忽略 */ }
}

function toggleCollapsed() {
  collapsed.value = !collapsed.value
  try { localStorage.setItem(COLLAPSE_KEY, collapsed.value ? '1' : '0') } catch { /* 忽略 */ }
}

function drawerFocusables(): HTMLElement[] {
  const root = railEl.value
  if (!root) return []
  return [...root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((el) => el.offsetParent !== null || el === document.activeElement)
}

/** 把焦点交到新页面：优先内容区可见 h1（临时 tabindex=-1），否则退回 main.view。 */
async function focusPageAfterDrawer() {
  await nextTick()
  const view = viewEl.value
  if (!view) return
  const heading = [...view.querySelectorAll<HTMLElement>('h1, .page-title, .hero-title, .dh-title')].find((el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none'
  })
  const target = heading ?? view
  if (target === heading && !heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1')
  target.focus({ preventScroll: true })
}

function openDrawer() {
  if (!isNarrow.value || mobileOpen.value) return
  mobileOpen.value = true
  drawerNavPending.value = false
  nextTick(() => {
    const target = railEl.value?.querySelector<HTMLElement>('.nav a.router-link-active')
      ?? railEl.value?.querySelector<HTMLElement>('.nav a')
    target?.focus({ preventScroll: true })
  })
}

/**
 * 关闭抽屉。
 * @param restoreFocus true 时把焦点还给「打开导航」按钮（Esc / 遮罩 / 关闭按钮）
 * @param focusPage    true 时把焦点交给新页面标题（点导航完成跳转后）
 */
function closeDrawer(restoreFocus = true, focusPage = false) {
  if (!mobileOpen.value && !drawerNavPending.value) return
  mobileOpen.value = false
  drawerNavPending.value = false
  if (restoreFocus) nextTick(() => menuBtn.value?.focus({ preventScroll: true }))
  if (focusPage) void focusPageAfterDrawer()
}

function onNavClick(ev: MouseEvent, to: string) {
  if (!mobileOpen.value) return
  // 新标签页/中键/带修饰键的点击交给浏览器，不按 SPA 抽屉处理。
  if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return
  if (route.path === to) {
    // 点的是当前页：没有路由变化可等，直接关抽屉并把焦点给页面标题。
    closeDrawer(false, true)
    return
  }
  // 其余情况等 route.fullPath 的 watch 落定后再关抽屉/交焦点：导航被 dirty guard
  // 取消时抽屉应保持打开、焦点仍留在触发链接上，不能提前 inert 掉。
  drawerNavPending.value = true
}

function onShellKeydown(ev: KeyboardEvent) {
  if (!mobileOpen.value) return
  if (ev.key === 'Escape') {
    ev.preventDefault()
    ev.stopPropagation()
    closeDrawer()
    return
  }
  if (ev.key !== 'Tab') return
  const list = drawerFocusables()
  const root = railEl.value
  if (!root || !list.length) {
    ev.preventDefault()
    drawerCloseBtn.value?.focus({ preventScroll: true })
    return
  }
  const first = list[0]
  const last = list[list.length - 1]
  const active = document.activeElement as HTMLElement | null
  const inside = !!active && root.contains(active)
  if (ev.shiftKey) {
    if (!inside || active === first) {
      ev.preventDefault()
      last.focus({ preventScroll: true })
    }
  } else if (!inside || active === last) {
    ev.preventDefault()
    first.focus({ preventScroll: true })
  }
}

async function doLogout() {
  // Route leave guards (e.g. an unsaved task form) must run BEFORE the
  // server session is destroyed. Temporarily hide the local user from the
  // auth guard so /login is reachable; restore it if navigation was cancelled.
  const previousUser = session.value.user
  session.value = { ...session.value, user: null }
  const failure = await router.replace({ path: '/login' })
  if (isNavigationFailure(failure)) {
    session.value = { ...session.value, user: previousUser }
    return
  }
  await logout()
}

// 当前路由所在分组若被折叠，自动展开，保证「我在哪」始终可见。
watch(
  () => route.fullPath,
  () => {
    const gid = groupOfPath(route.path)
    if (gid && closedGroups.value.includes(gid)) {
      closedGroups.value = closedGroups.value.filter((x) => x !== gid)
      try { localStorage.setItem(GROUPS_KEY, JSON.stringify(closedGroups.value)) } catch { /* 忽略 */ }
    }
    const cameFromDrawer = mobileOpen.value || drawerNavPending.value
    mobileOpen.value = false
    drawerNavPending.value = false
    nextTick(() => {
      viewEl.value?.scrollTo({ top: 0, behavior: 'auto' })
      if (cameFromDrawer) void focusPageAfterDrawer()
    })
  },
)

// 玻璃的“折射”：canvas 位移图 + feDisplacementMap。不支持（Safari/Firefox）就退回 CSS 的磨砂。
let detach: Array<() => void> = []
// Liquid Glass WebGL rail（Demo GlassRenderer 适配版）：仅在真实 GPU / 非 flat 档位启用；
// 软件渲染、4K 自动 lite/flat、用户 ?flat=1 时继续走正式仓原有 CSS + SVG lens 兜底。
let glassRenderer: GlassRenderer | null = null
let glassRendererActive = false
// 环境底图：优先用 13KB 的 WebP（原 PNG 191KB）；旧浏览器不支持时仍由 CSS 兜底。
// fe-css 已生成 webp 并保留 png 回退资源，WebGL 纹理/图片请求统一走 webp。
const LGD_ENV_URL = '/assets/lgd-environment.webp'
let mq: MediaQueryList | null = null
function syncNarrow(e?: MediaQueryListEvent) {
  const next = e ? e.matches : Boolean(mq?.matches)
  const prev = isNarrow.value
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const hadDrawer = mobileOpen.value || drawerNavPending.value
  const inRail = !!active && !!railEl.value?.contains(active)
  isNarrow.value = next
  mobileOpen.value = false
  drawerNavPending.value = false
  if (next && prev !== next && inRail) {
    // 桌面 → 窄屏：原侧栏立刻变 inert，焦点必须迁到新出现的「打开导航」。
    nextTick(() => menuBtn.value?.focus({ preventScroll: true }))
  } else if (!next && prev !== next && (hadDrawer || inRail)) {
    // 窄屏 → 桌面：抽屉关闭按钮消失、抽屉状态清掉；焦点若丢了，落到当前导航或主内容。
    nextTick(() => {
      const ae = document.activeElement
      if (!ae || ae === document.body || !document.contains(ae)) {
        const target = railEl.value?.querySelector<HTMLElement>('.nav a.router-link-active')
          ?? railEl.value?.querySelector<HTMLElement>('.nav a')
          ?? viewEl.value
        target?.focus({ preventScroll: true })
      }
    })
  }
  nextTick(applyLens)
}
function applyLens() {
  detach.forEach((fn) => fn())
  detach = []
  glassRenderer?.refreshFor(360)
  if (glassRendererActive) return
  // 顶栏故意不给折射：它背后每一帧都在变（滚动），位移图必须整块重算。
  // 折叠/窄屏侧栏尺寸会变，也不挂 canvas，直接走 CSS 磨砂。
  if (railEl.value && !railCollapsed.value && !isNarrow.value) {
    detach.push(attachLens(railEl.value, { radius: 28, bezel: 32, refract: 12 }, 4))
  }
}

watch(railCollapsed, () => nextTick(applyLens))
watch(mobileOpen, () => nextTick(() => { glassRenderer?.refreshFor(360) }))

function setGlassRendererActive(active: boolean) {
  if (glassRendererActive === active) return
  glassRendererActive = active
  if (active) {
    document.documentElement.dataset.lgdWebgl = 'on'
    detach.forEach((fn) => fn())
    detach = []
  } else {
    delete document.documentElement.dataset.lgdWebgl
    nextTick(applyLens)
  }
}

function onLgdGlassStatus(s: LgdGlassStatus) {
  setGlassRendererActive(s.effective === 'full' || s.effective === 'lite')
}

function syncGlassPanels() {
  if (!glassRenderer || !railEl.value) return
  const radius = parseFloat(getComputedStyle(railEl.value).borderTopLeftRadius) || 28
  glassRenderer.registerPanels([{ key: 'rail', kind: 'rail', el: railEl.value, radius }])
  glassRenderer.refreshFor(320)
}

async function initLgdWebgl() {
  if (glassRenderer || !glassCanvas.value || !railEl.value) return
  const root = document.documentElement
  // 软件渲染 / 4K 自动降级 / 用户 ?flat=1 或 ?lite=1：flat 档不启用 WebGL，保留 CSS+lens 兜底。
  if (root.classList.contains('flat')) return
  if (typeof WebGLRenderingContext === 'undefined') return
  if (window.matchMedia('(prefers-reduced-transparency: reduce)').matches || window.matchMedia('(prefers-contrast: more)').matches) return
  const selected: 'full' | 'lite' = root.classList.contains('lite') ? 'lite' : 'full'
  const renderer = new GlassRenderer({
    canvas: glassCanvas.value,
    envUrl: LGD_ENV_URL,
    selected,
    onStatus: onLgdGlassStatus,
  })
  glassRenderer = renderer
  try {
    await renderer.init()
  } catch {
    glassRenderer = null
    setGlassRendererActive(false)
    return
  }
  if (glassRenderer !== renderer) return
  const st = renderer.getState() as { effective?: string }
  if (st.effective !== 'full' && st.effective !== 'lite') {
    renderer.destroy()
    glassRenderer = null
    setGlassRendererActive(false)
    return
  }
  syncGlassPanels()
}

function teardownLgdWebgl() {
  glassRenderer?.destroy()
  glassRenderer = null
  glassRendererActive = false
  delete document.documentElement.dataset.lgdWebgl
}

// 登出进入 bare 登录页时销毁 WebGL renderer；重新登录/回到业务壳时再初始化。
watch(liquidUi, (on) => {
  if (!on) {
    teardownLgdWebgl()
    return
  }
  nextTick(() => {
    applyLens()
    void initLgdWebgl()
  })
})

onMounted(() => {
  loadVersion()
  mq = window.matchMedia('(max-width: 1024px)')
  isNarrow.value = mq.matches
  mq.addEventListener('change', syncNarrow)
  nextTick(() => {
    applyLens()
    void initLgdWebgl()
  })
  // 兜底：守卫已经问过一次；这里再确认一次，避免「直接打开 #/ 之外地址」时顶栏拿不到用户名
  if (!bare.value && !session.value.checked) me().catch(() => {})
})

onBeforeUnmount(() => {
  if (mq) mq.removeEventListener('change', syncNarrow)
  detach.forEach((fn) => fn())
  detach = []
  teardownLgdWebgl()
})
</script>

<template>
  <FeedbackHost />
  <RouterView v-if="bare" />
  <div
    v-else
    class="shell"
    :class="{ 'rail-collapsed': railCollapsed, narrow: isNarrow, 'drawer-open': mobileOpen }"
    :data-role="role"
    @keydown="onShellKeydown"
  >
    <canvas ref="glassCanvas" class="lgd-glass-canvas" aria-hidden="true" />
    <a
      class="skip-link"
      href="#main-view"
      :inert="mobileOpen ? true : undefined"
      @click.prevent="viewEl?.focus()"
    >跳到主要内容</a>

    <div
      v-if="isNarrow && mobileOpen"
      class="drawer-scrim"
      aria-hidden="true"
      @click="closeDrawer()"
    />

    <aside
      id="app-rail"
      ref="railEl"
      class="rail glass"
      :role="isNarrow && mobileOpen ? 'dialog' : undefined"
      :aria-modal="isNarrow && mobileOpen ? 'true' : undefined"
      :aria-label="isNarrow ? '主导航抽屉' : undefined"
      :inert="isNarrow && !mobileOpen ? true : undefined"
    >
      <div class="rail-head">
        <div class="brand">
          <div class="logo" aria-hidden="true">2X</div>
          <div v-if="!railCollapsed" class="brand-txt">
            <div class="name">Data2X</div>
            <div class="sub">HANA / MySQL → Doris</div>
          </div>
        </div>
        <button
          v-if="isNarrow"
          ref="drawerCloseBtn"
          type="button"
          class="rail-icon-btn"
          aria-label="关闭导航"
          title="关闭导航"
          @click="closeDrawer()"
        >
          <AppIcon name="close" :size="16" />
        </button>
        <button
          v-else
          type="button"
          class="rail-icon-btn"
          :aria-label="railCollapsed ? '展开侧栏导航' : '折叠侧栏导航'"
          :title="railCollapsed ? '展开侧栏' : '折叠侧栏'"
          :aria-expanded="!railCollapsed"
          aria-controls="app-nav"
          @click="toggleCollapsed"
        >
          <AppIcon :name="railCollapsed ? 'menu' : 'arrow-left'" :size="16" />
        </button>
      </div>

      <div class="rail-scroll">
        <nav id="app-nav" class="nav" aria-label="主导航" :data-nav-role="role">
          <section v-for="g in groups" :key="g.id" class="nav-group" :aria-labelledby="`nav-g-${g.id}`">
            <button
              v-if="!railCollapsed"
              :id="`nav-g-${g.id}`"
              type="button"
              class="nav-group-head"
              :aria-expanded="!isClosed(g.id)"
              :aria-controls="`nav-group-${g.id}`"
              @click="toggleGroup(g.id)"
            >
              <span>{{ g.label }}</span>
              <AppIcon class="nav-chev" :class="{ closed: isClosed(g.id) }" name="chevron-down" :size="13" />
            </button>
            <div
              v-show="!isClosed(g.id)"
              :id="`nav-group-${g.id}`"
              class="nav-group-items"
              role="group"
              :aria-label="g.label"
            >
              <RouterLink
                v-for="n in g.items"
                :key="n.to"
                :to="n.to"
                :title="railCollapsed ? `${n.label} — ${n.hint}（当前角色 ${role} 可访问）` : `${n.hint}（当前角色 ${role} 可访问）`"
                :exact-active-class="n.to === '/' ? 'router-link-active' : ''"
                :aria-current="routeMatches(n.to) ? 'page' : undefined"
                @click="onNavClick($event, n.to)"
              >
                <AppIcon class="ico" :name="n.icon" :size="19" />
                <span v-if="!railCollapsed" class="nav-txt">{{ n.label }}</span>
                <span v-else class="sr-only">{{ n.label }}</span>
              </RouterLink>
            </div>
          </section>
          <p
            v-if="hiddenNavCount > 0"
            class="nav-role-note"
            :title="roleNavNote"
            data-nav-hidden-count
          >
            <AppIcon name="warning" :size="13" />
            <span v-if="!railCollapsed">另有 {{ hiddenNavCount }} 个入口需更高角色</span>
            <span v-else class="sr-only">另有 {{ hiddenNavCount }} 个入口需要更高角色，已隐藏</span>
          </p>
        </nav>
      </div>

      <div class="rail-foot">
        <span class="pill ok rail-status" :title="'后端进程在本地运行'"><span class="dot" />本地运行</span>
        <span v-if="!railCollapsed" class="rail-foot-note" :title="roleNavNote" data-rail-role="1">{{ role }}</span>
        <span v-else class="sr-only">当前角色 {{ role }}</span>
      </div>
    </aside>

    <div class="main" :inert="mobileOpen ? true : undefined">
      <header ref="barEl" class="topbar glass">
        <button
          v-if="isNarrow"
          ref="menuBtn"
          type="button"
          class="btn btn-icon btn-ghost menu-btn"
          aria-label="打开导航"
          title="打开导航"
          aria-controls="app-rail"
          :aria-expanded="mobileOpen"
          @click="openDrawer"
        >
          <AppIcon name="menu" :size="19" />
        </button>
        <h1 :title="title">{{ title }}</h1>
        <span class="crumb" v-if="route.name === 'job-new'">任务设计器</span>
        <span class="crumb" v-else-if="route.name === 'job-edit'">编辑任务</span>
        <div class="spacer" />
        <span v-if="user" class="pill ok user-pill" :title="`当前登录：${user.username}（${user.role}）`">
          <span class="dot" /><span class="user-name">{{ user.username }}</span>
        </span>
        <span v-else-if="authOff" class="pill idle" title="后端 DATA2X_AUTH=off，没有登录态">本地模式</span>
        <span v-if="user" class="pill idle role-pill" :title="`当前角色：${role}（AUTH=off 时视为 admin）`" data-topbar-role="1">{{ role }}</span>
        <button v-if="user" class="btn btn-sm btn-ghost logout-btn" type="button" :title="`退出 ${user.username}`" @click="doLogout">退出</button>
        <span class="pill idle version-pill" :title="`服务版本 ${appVersion || '读取中…'}`" aria-live="polite">{{ appVersion || '…' }}</span>
      </header>

      <div class="lgd-scroll-frame">
        <main id="main-view" ref="viewEl" class="view" :class="{ 'lgd-content--jobs': route.name === 'jobs' }" tabindex="-1">
          <RouterView v-slot="{ Component }">
            <component :is="Component" class="fade-up" />
          </RouterView>
        </main>
      </div>
    </div>
  </div>
</template>

<style scoped>
.skip-link {
  position: fixed; top: 10px; left: 12px; z-index: var(--z-skip);
  padding: 8px 14px; border-radius: var(--capsule);
  background: var(--surface); color: var(--ink); font-size: var(--fs-md); font-weight: 600;
  box-shadow: var(--shadow-float);
  transform: translateY(-160%); transition: transform 0.16s var(--ease);
}
.skip-link:focus { transform: none; outline: 2px solid var(--accent); outline-offset: 2px; }

/* 抽屉导航完成后焦点落在内容区 h1（tabindex=-1 的程序化焦点）：给出与全站一致的可见焦点。 */
:deep(main.view h1:focus),
:deep(main.view .page-title:focus),
:deep(main.view .hero-title:focus),
:deep(main.view .dh-title:focus) {
  outline: 2px solid var(--focus);
  outline-offset: 4px;
  border-radius: 6px;
}

.shell.rail-collapsed { grid-template-columns: 76px minmax(0, 1fr); }

.rail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; }
.rail-head .brand { flex: 1; min-width: 0; padding: 4px 4px 16px 8px; }
.rail-collapsed .rail-head { flex-direction: column; align-items: center; gap: 8px; }
.rail-collapsed .brand { padding: 4px 0 0; justify-content: center; }
.rail-icon-btn {
  flex: none; width: 30px; height: 30px; padding: 0;
  display: inline-grid; place-items: center;
  border-radius: var(--capsule); border: 1px solid transparent;
  background: transparent; color: var(--muted); cursor: pointer;
  transition: background 0.16s, color 0.16s, transform 0.16s;
}
.rail-icon-btn:hover { background: rgba(255, 255, 255, 0.6); color: var(--ink); }
.rail-icon-btn:active { transform: scale(0.94); box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14); }
.rail-icon-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.rail-collapsed .rail-icon-btn { margin-top: 0; }

.rail-scroll {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
  /* 左右各留 6px：负 margin 把滚动容器外扩，padding 把内容拉回原对齐位，
     这样 nav 链接 2px outline + 2px offset 的焦点环左侧不会被 overflow-x:hidden 裁掉。 */
  margin: 0 -6px; padding: 0 6px 8px;
  scrollbar-width: thin; scrollbar-color: rgba(96, 112, 148, 0.32) transparent;
  overscroll-behavior: contain;
}
.rail-scroll::-webkit-scrollbar { width: 6px; }
.rail-scroll::-webkit-scrollbar-thumb { background: rgba(96, 112, 148, 0.3); border-radius: 999px; }

.nav-group + .nav-group { margin-top: 2px; }
.nav-group-head {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 6px;
  padding: 11px 10px 5px; margin: 0; border: 0; border-radius: var(--r-sm);
  background: transparent; color: var(--muted);
  font-family: inherit; font-size: var(--fs-sm); font-weight: 600;
  letter-spacing: 0.12em; text-transform: uppercase; text-align: left; cursor: pointer;
  transition: color 0.16s, background 0.16s;
}
.nav-group-head:hover { color: var(--ink-2); background: rgba(255, 255, 255, 0.34); }
.nav-group-head:active {
  color: var(--ink);
  background: rgba(15, 23, 42, 0.07);
  box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14);
  transform: scale(0.985);
}
.nav-group-head:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.nav-chev { color: var(--muted); transition: transform 0.18s var(--ease); }
.nav-chev.closed { transform: rotate(-90deg); }
.nav-group-items { display: flex; flex-direction: column; gap: 3px; }

.nav a { min-height: 38px; }
.nav a:active {
  transform: scale(0.985);
  background: rgba(15, 23, 42, 0.07);
  box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14);
}
.nav a[aria-current="page"] {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.96), rgba(255, 255, 255, 0.7));
  border-color: rgba(255, 255, 255, 0.92);
  color: var(--ink); font-weight: 600;
  box-shadow:
    inset 0 1px 0 #fff,
    inset 0 -1px 0 rgba(255, 255, 255, 0.45),
    0 10px 24px -18px rgba(16, 32, 64, 0.55),
    0 1px 2px rgba(16, 32, 64, 0.06);
}
.nav a[aria-current="page"] .ico { color: var(--accent); opacity: 1; }
.nav a[aria-current="page"]:active {
  box-shadow:
    inset 0 2px 5px rgba(15, 23, 42, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.55),
    0 1px 2px rgba(16, 32, 64, 0.08);
}
.nav-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.rail-collapsed .nav-group + .nav-group {
  margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line);
}
.rail-collapsed .nav a { justify-content: center; padding: 9px 0; gap: 0; }
.rail-collapsed .rail-foot { justify-content: center; padding: 10px 0 0; }
.rail-collapsed .rail-status { padding: 0 7px; font-size: 0; gap: 0; height: 18px; }
.rail-collapsed .rail-status .dot { width: 7px; height: 7px; }

.rail-foot-note { margin-left: auto; font-size: var(--fs-sm); color: var(--muted); letter-spacing: 0.04em; }

.nav-role-note {
  display: flex; align-items: flex-start; gap: 6px;
  margin: 10px 2px 0; padding: 7px 9px;
  border-radius: 11px;
  border: 1px solid var(--hair, rgba(38, 51, 42, 0.08));
  background: var(--surface-2, rgba(245, 246, 242, 0.75));
  color: var(--muted);
  font-size: 11px; line-height: 1.5;
}
.nav-role-note .app-ico { flex: none; margin-top: 1px; }
.rail-collapsed .nav-role-note { justify-content: center; padding: 7px 0; margin-left: 4px; margin-right: 4px; }
.rail-collapsed .nav-role-note .app-ico { margin-top: 0; }

.topbar { min-width: 0; }
.topbar h1 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.topbar .crumb { flex: none; white-space: nowrap; }
.user-pill { flex: none; max-width: 150px; }
.user-name { overflow: hidden; text-overflow: ellipsis; }
.role-pill { flex: none; }
.menu-btn { display: none; flex: none; }

.drawer-scrim {
  display: none;
  position: fixed; inset: 0; z-index: var(--z-scrim);
  /* 遮罩层不用 backdrop-filter（全屏模糊会拖慢弹层打开）；只做半透明压暗 */
  background: var(--overlay-bg);
}

@media (max-width: 1024px) {
  .shell { grid-template-columns: minmax(0, 1fr); gap: 0; padding: 10px; }
  .menu-btn { display: inline-grid; }
.rail {
  position: fixed; z-index: var(--z-rail);
    top: 10px; left: 10px; bottom: 10px;
    width: min(86vw, 304px);
    transform: translateX(calc(-100% - 18px));
    transition: transform 0.24s var(--ease);
    box-shadow: var(--shadow-float);
    will-change: transform;
  }
  .shell.drawer-open .rail { transform: none; }
  .shell.drawer-open .drawer-scrim { display: block; }
  .rail-collapsed .rail-head { flex-direction: row; align-items: flex-start; }
  .rail-collapsed .brand { padding: 4px 4px 16px 8px; justify-content: flex-start; }
  .rail-scroll { margin-left: -4px; margin-right: -4px; padding-left: 4px; padding-right: 4px; }
  .nav a { min-height: 44px; }
  .rail-icon-btn { width: 38px; height: 38px; }
}
@media (max-width: 640px) {
  .shell { padding: 8px; }
  .rail { top: 8px; left: 8px; bottom: 8px; }
  .topbar { gap: 8px; }
  .menu-btn { width: 40px; height: 40px; }
  .topbar .crumb { display: none; }
  .user-pill { display: none; }
  .role-pill { padding: 0 8px; }
  .logout-btn { padding: 0 10px; }
  .version-pill { padding: 0 8px; }
}
/* 触控目标 ≥44px：折叠按钮、分组头、移动端菜单按钮。 */
@media (pointer: coarse), (max-width: 640px) {
  .rail-icon-btn { width: 44px; height: 44px; }
  .menu-btn { width: 44px; height: 44px; }
  .nav-group-head { min-height: 44px; align-items: center; padding-top: 8px; padding-bottom: 8px; }
}
/* LGD 恒浅色：原先这里有一整段 @media (prefers-color-scheme: dark) 导航覆盖（深色底 + 浅色
   token 错配），与 LGD token 冲突，已删除（FE-01 / FE-05）。 */
@media (prefers-reduced-motion: reduce) {
  .rail, .nav-chev, .rail-icon-btn, .skip-link { transition-duration: 0.001ms; }
}
</style>
