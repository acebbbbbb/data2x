import { createRouter, createWebHistory } from 'vue-router'
import { requireLogin, session, setUnauthorizedHandler } from './lib/auth'
import { ROUTE_ROLES, canAccessRoute, landingPath } from './lib/authz'

/**
 * 路由表。
 *
 * `meta.roles` 是 FE-05 的前端最小角色声明，逐条对照后端 policy.rs 的读接口策略
 * （详细依据见 lib/authz.ts 顶部注释）：
 * - 概览（Dashboard）= admin-only：页面轮询 Admin-only 的 /api/stats/*，快捷入口也直链
 *   admin-only 路由（CR-005）；editor 落地 /jobs。
 * - 同步任务 / 运行监控 = admin + editor（分别读 /api/jobs/groups、/api/runs*）；
 * - 指标（语义层）= 三角色（GET /api/metrics 为 Member，viewer 由 handler 按表级授权）；
 * - 其余管理入口与任务编辑页 = admin-only。
 * 服务端仍强制鉴权；前端只负责菜单可达性与 403 专属页面。
 */
const router = createRouter({
  history: createWebHistory(),
  routes: [
    // 登录页是 bare：App.vue 看到 meta.bare 就只渲染 RouterView，不套侧栏 + 顶栏
    {
      path: '/login',
      name: 'login',
      component: () => import('./views/Login.vue'),
      meta: { title: '登录', bare: true, roles: ROUTE_ROLES.login },
    },
    // 已登录但角色不足时由 beforeEach 落到这里：专属 403 卡片（不跳登录页、不显示空白）
    {
      path: '/forbidden',
      name: 'forbidden',
      component: () => import('./components/ForbiddenCard.vue'),
      meta: { title: '无访问权限', roles: ROUTE_ROLES.forbidden },
    },
    {
      path: '/',
      name: 'dashboard',
      component: () => import('./views/Dashboard.vue'),
      meta: { title: '概览', roles: ROUTE_ROLES.dashboard },
    },
    {
      path: '/connections',
      name: 'connections',
      component: () => import('./views/Connections.vue'),
      meta: { title: '连接管理', roles: ROUTE_ROLES.connections },
    },
    {
      path: '/jobs',
      name: 'jobs',
      component: () => import('./views/Jobs.vue'),
      meta: { title: '同步任务', roles: ROUTE_ROLES.jobs },
    },
    {
      path: '/jobs/new',
      name: 'job-new',
      component: () => import('./views/JobDesigner.vue'),
      meta: { title: '新建任务', roles: ROUTE_ROLES['job-new'] },
    },
    {
      path: '/jobs/:id',
      name: 'job-edit',
      component: () => import('./views/JobDesigner.vue'),
      meta: { title: '编辑任务', roles: ROUTE_ROLES['job-edit'] },
    },
    // 注意：后端 GET /metrics 是 Prometheus 文本抓取端点（非 /api 前缀，Public）。
    // 如果这里继续用 /metrics，浏览器刷新/直达会被后端拦截并显示纯文本指标。
    // 因此语义层指标页使用独立路径；Prometheus 采集契约保持不变。
    {
      path: '/metric-definitions',
      name: 'metrics',
      component: () => import('./views/Metrics.vue'),
      meta: { title: '指标（语义层）', roles: ROUTE_ROLES.metrics },
    },
    {
      path: '/lineage',
      name: 'lineage',
      component: () => import('./views/Lineage.vue'),
      meta: { title: '血缘', roles: ROUTE_ROLES.lineage },
    },
    {
      path: '/quality',
      name: 'quality',
      component: () => import('./views/Quality.vue'),
      meta: { title: '数据质量', roles: ROUTE_ROLES.quality },
    },
    {
      path: '/health',
      name: 'health',
      component: () => import('./views/DataHealth.vue'),
      meta: { title: '数据健康', roles: ROUTE_ROLES.health },
    },
    {
      path: '/mv',
      name: 'mv',
      component: () => import('./views/Mv.vue'),
      meta: { title: '物化视图', roles: ROUTE_ROLES.mv },
    },
    {
      path: '/catalog',
      name: 'catalog',
      component: () => import('./views/Catalog.vue'),
      meta: { title: '资产目录', roles: ROUTE_ROLES.catalog },
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('./views/Settings.vue'),
      meta: { title: '设置', roles: ROUTE_ROLES.settings },
    },
    {
      path: '/modeling',
      name: 'modeling',
      component: () => import('./views/Modeling.vue'),
      meta: { title: '建模台', roles: ROUTE_ROLES.modeling },
    },
    {
      path: '/notify',
      name: 'notify',
      component: () => import('./views/Notify.vue'),
      meta: { title: '推送设置', roles: ROUTE_ROLES.notify },
    },
    {
      path: '/dataapi',
      name: 'dataapi',
      component: () => import('./views/DataApi.vue'),
      meta: { title: '数据接口', roles: ROUTE_ROLES.dataapi },
    },
    {
      path: '/runs',
      name: 'runs',
      component: () => import('./views/Runs.vue'),
      meta: { title: '运行监控', roles: ROUTE_ROLES.runs },
    },
  ],
})

/** ?next= 只接受站内绝对路径，避免被当成开放跳转 */
function safeNext(v: unknown): string | null {
  if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//')) return null
  if (v.startsWith('/login')) return null
  return v
}

router.beforeEach(async (to) => {
  // 登录页本身不做探测：Login.vue 挂载时会按会话状态恢复探测（网络错误下避免一次跳转打两轮 me）。
  // 已经明确登录的用户访问 /login：送回 ?next= 或按角色落地页。
  if (to.meta.bare) {
    if (session.value.checked && session.value.user) {
      return safeNext(to.query.next) || landingPath(session.value)
    }
    return true
  }

  const ok = await requireLogin()
  if (!ok) {
    if (to.fullPath === '/') return { path: '/login' }
    return { path: '/login', query: { next: to.fullPath } }
  }

  // 已登录：角色不足 → 专属 403 卡片（不重定向到登录页，不丢会话）。
  // forbidden 页本身对任意已登录会话可见（含未知角色，避免重定向循环）。
  if (to.name === 'forbidden') return true
  if (to.matched.length === 0) return true
  if (!canAccessRoute(to, session.value)) {
    return { name: 'forbidden', query: { from: to.fullPath } }
  }
  return true
})

// 任何 /api/* 的 401 都回到登录页（带 ?next= 记住原位置）；已在登录页/鉴权关闭时不跳
let redirecting = false
setUnauthorizedHandler(() => {
  if (redirecting) return
  const cur = router.currentRoute.value
  if (cur.path === '/login') return
  redirecting = true
  const next = cur.fullPath
  router.replace(next && next !== '/' ? { path: '/login', query: { next } } : { path: '/login' }).finally(() => {
    redirecting = false
  })
})

export default router
