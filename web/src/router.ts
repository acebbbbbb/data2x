import { createRouter, createWebHistory } from 'vue-router'
import { requireLogin, session, setUnauthorizedHandler } from './lib/auth'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    // 登录页是 bare：App.vue 看到 meta.bare 就只渲染 RouterView，不套侧栏 + 顶栏
    { path: '/login', name: 'login', component: () => import('./views/Login.vue'), meta: { title: '登录', bare: true } },
    { path: '/', name: 'dashboard', component: () => import('./views/Dashboard.vue'), meta: { title: '概览' } },
    { path: '/connections', name: 'connections', component: () => import('./views/Connections.vue'), meta: { title: '连接管理' } },
    { path: '/jobs', name: 'jobs', component: () => import('./views/Jobs.vue'), meta: { title: '同步任务' } },
    { path: '/jobs/new', name: 'job-new', component: () => import('./views/JobDesigner.vue'), meta: { title: '新建任务' } },
    { path: '/jobs/:id', name: 'job-edit', component: () => import('./views/JobDesigner.vue'), meta: { title: '编辑任务' } },
  // 注意：后端 GET /metrics 是 Prometheus 文本抓取端点（非 /api 前缀，Public）。
  // 如果这里继续用 /metrics，浏览器刷新/直达会被后端拦截并显示纯文本指标。
  // 因此语义层指标页使用独立路径；Prometheus 采集契约保持不变。
  { path: '/metric-definitions', name: 'metrics', component: () => import('./views/Metrics.vue'), meta: { title: '指标（语义层）' } },
    { path: '/lineage', name: 'lineage', component: () => import('./views/Lineage.vue'), meta: { title: '血缘' } },
    { path: '/quality', name: 'quality', component: () => import('./views/Quality.vue'), meta: { title: '数据质量' } },
    { path: '/health', name: 'health', component: () => import('./views/DataHealth.vue'), meta: { title: '数据健康' } },
    { path: '/mv', name: 'mv', component: () => import('./views/Mv.vue'), meta: { title: '物化视图' } },
    { path: '/catalog', name: 'catalog', component: () => import('./views/Catalog.vue'), meta: { title: '资产目录' } },
    { path: '/settings', name: 'settings', component: () => import('./views/Settings.vue'), meta: { title: '设置' } },
    { path: '/modeling', name: 'modeling', component: () => import('./views/Modeling.vue'), meta: { title: '建模台' } },
    { path: '/notify', name: 'notify', component: () => import('./views/Notify.vue'), meta: { title: '推送设置' } },
    { path: '/dataapi', name: 'dataapi', component: () => import('./views/DataApi.vue'), meta: { title: '数据接口' } },
    { path: '/runs', name: 'runs', component: () => import('./views/Runs.vue'), meta: { title: '运行监控' } },
  ],
})

/** ?next= 只接受站内绝对路径，避免被当成开放跳转 */
function safeNext(v: unknown): string | null {
  if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//')) return null
  if (v.startsWith('/login')) return null
  return v
}

router.beforeEach(async (to) => {
  const ok = await requireLogin()
  if (to.meta.bare) {
    // 已经登录还去登录页：直接送回目标页
    if (ok && session.value.user) return safeNext(to.query.next) || '/'
    return true
  }
  if (!ok) {
    if (to.fullPath === '/') return { path: '/login' }
    return { path: '/login', query: { next: to.fullPath } }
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
