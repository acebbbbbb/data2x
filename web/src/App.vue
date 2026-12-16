<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppIcon from './components/AppIcon.vue'
import FeedbackHost from './components/FeedbackHost.vue'
import { attachLens } from './lib/lens'
import { logout, me, session } from './lib/auth'
import { appVersion, loadVersion } from './lib/version'

const route = useRoute()
const router = useRouter()
const title = computed(() => (route.meta.title as string) || '概览')
/** 登录页不套主布局（侧栏 + 顶栏都不渲染） */
const bare = computed(() => Boolean(route.meta.bare))
const user = computed(() => session.value.user)
const authOff = computed(() => session.value.mode === 'off')

type NavIcon =
  | 'overview' | 'connections' | 'jobs' | 'metrics' | 'lineage' | 'quality'
  | 'health' | 'mv' | 'catalog' | 'modeling' | 'dataapi' | 'bell' | 'runs' | 'settings'
interface NavItem { to: string; label: string; icon: NavIcon; hint: string }
interface NavGroup { id: string; label: string; items: NavItem[] }

/**
 * 导航信息架构：按业务域分组，但 14 个入口一个不少。
 * 分组是可折叠的 <button>；窄屏下整栏变成抽屉，组内导航本身独立滚动。
 */
const groups: NavGroup[] = [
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

const allItems = groups.flatMap((g) => g.items)

function routeMatches(to: string): boolean {
  if (to === '/') return route.path === '/'
  return route.path === to || route.path.startsWith(to + '/')
}

function groupOfPath(path: string): string | null {
  const hit = groups.find((g) => g.items.some((n) => (n.to === '/' ? path === '/' : path === n.to || path.startsWith(n.to + '/'))))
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
const railCollapsed = computed(() => collapsed.value && !isNarrow.value)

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

function openDrawer() {
  if (!isNarrow.value) return
  mobileOpen.value = true
  nextTick(() => {
    const target = railEl.value?.querySelector<HTMLElement>('.nav a.router-link-active')
      ?? railEl.value?.querySelector<HTMLElement>('.nav a')
    target?.focus({ preventScroll: true })
  })
}

function closeDrawer(restoreFocus = true) {
  if (!mobileOpen.value) return
  mobileOpen.value = false
  if (restoreFocus) nextTick(() => menuBtn.value?.focus({ preventScroll: true }))
}

function onNavClick() {
  if (mobileOpen.value) closeDrawer(false)
}

function onShellKeydown(ev: KeyboardEvent) {
  if (ev.key === 'Escape' && mobileOpen.value) {
    ev.preventDefault()
    closeDrawer()
  }
}

async function doLogout() {
  await logout()
  router.replace({ path: '/login' })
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
    mobileOpen.value = false
    nextTick(() => viewEl.value?.scrollTo({ top: 0, behavior: 'auto' }))
  },
)

// 玻璃的“折射”：canvas 位移图 + feDisplacementMap。不支持（Safari/Firefox）就退回 CSS 的磨砂。
let detach: Array<() => void> = []
let mq: MediaQueryList | null = null
function syncNarrow(e?: MediaQueryListEvent) {
  isNarrow.value = e ? e.matches : Boolean(mq?.matches)
  if (!isNarrow.value) mobileOpen.value = false
  nextTick(applyLens)
}
function applyLens() {
  detach.forEach((fn) => fn())
  detach = []
  // 顶栏故意不给折射：它背后每一帧都在变（滚动），位移图必须整块重算。
  // 折叠/窄屏侧栏尺寸会变，也不挂 canvas，直接走 CSS 磨砂。
  if (railEl.value && !railCollapsed.value && !isNarrow.value) {
    detach.push(attachLens(railEl.value, { radius: 28, bezel: 32, refract: 12 }, 4))
  }
}

watch(railCollapsed, () => nextTick(applyLens))

onMounted(() => {
  loadVersion()
  mq = window.matchMedia('(max-width: 1024px)')
  isNarrow.value = mq.matches
  mq.addEventListener('change', syncNarrow)
  nextTick(applyLens)
  // 兜底：守卫已经问过一次；这里再确认一次，避免「直接打开 #/ 之外地址」时顶栏拿不到用户名
  if (!bare.value && !session.value.checked) me().catch(() => {})
})

onBeforeUnmount(() => {
  if (mq) mq.removeEventListener('change', syncNarrow)
  detach.forEach((fn) => fn())
  detach = []
})
</script>

<template>
  <FeedbackHost />
  <RouterView v-if="bare" />
  <div
    v-else
    class="shell"
    :class="{ 'rail-collapsed': railCollapsed, narrow: isNarrow, 'drawer-open': mobileOpen }"
    @keydown="onShellKeydown"
  >
    <a class="skip-link" href="#main-view" @click.prevent="viewEl?.focus()">跳到主要内容</a>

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
      :aria-label="'主导航'"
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
        <nav id="app-nav" class="nav" aria-label="主导航">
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
                :title="railCollapsed ? `${n.label} — ${n.hint}` : n.hint"
                :exact-active-class="n.to === '/' ? 'router-link-active' : ''"
                :aria-current="routeMatches(n.to) ? 'page' : undefined"
                @click="onNavClick"
              >
                <AppIcon class="ico" :name="n.icon" :size="19" />
                <span v-if="!railCollapsed" class="nav-txt">{{ n.label }}</span>
                <span v-else class="sr-only">{{ n.label }}</span>
              </RouterLink>
            </div>
          </section>
        </nav>
      </div>

      <div class="rail-foot">
        <span class="pill ok rail-status" :title="'后端进程在本地运行'"><span class="dot" />本地运行</span>
        <span v-if="!railCollapsed" class="rail-foot-note">工作台</span>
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
        <button v-if="user" class="btn btn-sm btn-ghost logout-btn" type="button" :title="`退出 ${user.username}`" @click="doLogout">退出</button>
        <span class="pill idle version-pill" :title="`服务版本 ${appVersion || '读取中…'}`" aria-live="polite">{{ appVersion || '…' }}</span>
      </header>

      <main id="main-view" ref="viewEl" class="view" tabindex="-1">
        <RouterView v-slot="{ Component }">
          <component :is="Component" class="fade-up" />
        </RouterView>
      </main>
    </div>
  </div>
</template>

<style scoped>
.skip-link {
  position: fixed; top: 10px; left: 12px; z-index: 100;
  padding: 8px 14px; border-radius: var(--capsule);
  background: #fff; color: var(--ink); font-size: var(--fs-md); font-weight: 600;
  box-shadow: var(--shadow-float);
  transform: translateY(-160%); transition: transform 0.16s var(--ease);
}
.skip-link:focus { transform: none; outline: 2px solid var(--accent); outline-offset: 2px; }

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
  margin: 0 -6px 0 0; padding: 0 6px 8px 0;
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
.nav-group-head:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.nav-chev { color: var(--muted); transition: transform 0.18s var(--ease); }
.nav-chev.closed { transform: rotate(-90deg); }
.nav-group-items { display: flex; flex-direction: column; gap: 3px; }

.nav a { min-height: 38px; }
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
.nav-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.rail-collapsed .nav-group + .nav-group {
  margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line);
}
.rail-collapsed .nav a { justify-content: center; padding: 9px 0; gap: 0; }
.rail-collapsed .rail-foot { justify-content: center; padding: 10px 0 0; }
.rail-collapsed .rail-status { padding: 0 7px; font-size: 0; gap: 0; height: 18px; }
.rail-collapsed .rail-status .dot { width: 7px; height: 7px; }

.rail-foot-note { margin-left: auto; font-size: var(--fs-sm); color: var(--muted); letter-spacing: 0.04em; }

.topbar { min-width: 0; }
.topbar h1 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.topbar .crumb { flex: none; white-space: nowrap; }
.user-pill { flex: none; max-width: 150px; }
.user-name { overflow: hidden; text-overflow: ellipsis; }
.menu-btn { display: none; flex: none; }

.drawer-scrim {
  display: none;
  position: fixed; inset: 0; z-index: 55;
  /* 遮罩层不用 backdrop-filter（全屏模糊会拖慢弹层打开）；只做半透明压暗 */
  background: var(--overlay-bg);
}

@media (max-width: 1024px) {
  .shell { grid-template-columns: minmax(0, 1fr); gap: 0; padding: 10px; }
  .menu-btn { display: inline-grid; }
  .rail {
    position: fixed; z-index: 60;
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
  .rail-scroll { margin-right: -4px; padding-right: 4px; }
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
  .logout-btn { padding: 0 10px; }
  .version-pill { padding: 0 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .rail, .nav-chev, .rail-icon-btn, .skip-link { transition-duration: 0.001ms; }
}
</style>
