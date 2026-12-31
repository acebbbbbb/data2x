/**
 * 前端角色能力（FE-05）
 *
 * 单一事实来源是后端 `crates/data2x-server/src/api/policy.rs` 的 ROUTES 表：
 * - `Access::Admin`   → 仅 admin
 * - `Access::Editor`  → admin / editor（editor 只读白名单，全为 GET）
 * - `Access::Member`  → admin / editor / viewer（仅 3 条 metrics 路由，handler 内再做表级授权）
 * - `Access::SelfOnly`→ 任意已登录角色（me/logout/password/perms-me）
 * - 未知角色：后端对任何非 Public 级别一律拒绝；前端 `can()` 同样返回 false（不臆造放行）。
 *
 * 后端矩阵要点（与本文件的 ACTION_ROLES 一一对应）：
 * - 读入口（Editor）：GET /api/overview、/api/jobs、/api/jobs/groups、/api/jobs/{id}、
 *   /api/jobs/{id}/deps|ddl|precheck、/api/runs*、/api/chains*、/api/job-graph
 *   → 只有 `/jobs`、`/runs` 可给 editor；`/`（概览）因依赖 Admin-only 的 `/api/stats/*` 与
 *   admin-only 快捷入口，整页归 admin-only（CR-005），editor 默认落地 `/jobs`。
 * - 仅 Member：GET /api/metrics、GET /api/metrics/{id}/sql、POST /api/metrics/{id}/query
 *   → 指标页 `/metric-definitions` 是 viewer 唯一可读的业务入口。
 * - 其余全部 Admin-only（写操作、连接/凭据、目录、健康、质量、物化视图、建模、通知、数据接口、
 *   用户/权限/备份/统计等），因此 11 个管理入口路由最小角色 = admin。
 * - AUTH=off（`session.mode === 'off'`）意味着后端没开鉴权：一律视为 admin。
 *
 * 路由层在「只读入口」上按页面**全部必需接口**的最小角色取交集（宁可给 403 专属卡片，
 * 也不把 viewer/editor 放进会大面积 403 的页面）：
 * - `/`（Dashboard，整页 admin-only）：虽然主数据 `GET /api/overview` = Editor，但页面每 60s
 *   轮询 4 个 Admin-only 的 `/api/stats/*`（403），且页内快捷入口直链 `/jobs/new`、`/connections`
 *   等 admin-only 路由；editor 落地首页会直接看到「巡检接口未就绪/没有权限」错误卡。
 *   故整页最小角色取 admin（与后端 stats 权限一致）；editor 落地改为 `/jobs`（CR-005）。
 * - `/jobs`（同步任务）：`GET /api/jobs/groups` = Editor；配套 `GET /api/connections` = Admin
 *   但页面用 `Promise.allSettled` 独立容错（仅连接名不可用）→ 允许 editor 只读。
 * - `/runs`（运行监控）：`GET /api/runs*` = Editor；重跑/停止写按钮 = Admin（页内按 can 禁用）。
 * - `/jobs/new`、`/jobs/:id`（JobDesigner）：任务创建/保存写操作 = Admin → 整路由 admin-only。
 * - 其余 11 个管理入口：读接口均 Admin-only → admin-only。
 *
 * 服务端仍然强制校验；前端能力只负责「不展示/禁用无权入口 + 解释原因」。
 */
import type { SessionState } from './auth'

export type Role = 'admin' | 'editor' | 'viewer'

/** 只需要能读出 user / mode 的最小会话形状（便于单测构造）。 */
export type RoleSession = Pick<SessionState, 'user' | 'mode'>

export const ROLE_LABEL: Record<Role, string> = {
  admin: '管理员',
  editor: '编辑者',
  viewer: '只读访客',
}

const ALL: readonly Role[] = ['admin', 'editor', 'viewer']
const ADMIN: readonly Role[] = ['admin']
const EDITOR_UP: readonly Role[] = ['admin', 'editor']

/**
 * 全部能力动作与最小角色集合。
 * 命名：`page.*` 对应路由入口；其余为写/关键操作。
 */
export type Action =
  // —— 14 个侧栏入口 + 2 个任务编辑路由 ——
  | 'page.dashboard'
  | 'page.connections'
  | 'page.jobs'
  | 'page.job-new'
  | 'page.job-edit'
  | 'page.metrics'
  | 'page.lineage'
  | 'page.quality'
  | 'page.health'
  | 'page.mv'
  | 'page.catalog'
  | 'page.settings'
  | 'page.modeling'
  | 'page.notify'
  | 'page.dataapi'
  | 'page.runs'
  // —— 同步任务 ——
  | 'jobs.read'
  | 'jobs.ddl'
  | 'jobs.create'
  | 'jobs.update'
  | 'jobs.delete'
  | 'jobs.run'
  | 'jobs.group'
  | 'jobs.compare'
  // —— 运行 / 变更队列 ——
  | 'runs.read'
  | 'runs.write'
  | 'chains.read'
  | 'chains.write'
  // —— 其它域的写操作（后端全部 Access::Admin） ——
  | 'connections.write'
  | 'catalog.write'
  | 'health.write'
  | 'quality.write'
  | 'mv.write'
  | 'modeling.write'
  | 'notify.write'
  | 'dataapi.write'
  | 'settings.write'
  | 'metrics.write'

export const ACTION_ROLES: Record<Action, readonly Role[]> = {
  // 14 个入口：按后端 policy.rs 的读接口最低角色
  'page.dashboard': ADMIN, // 整页 admin-only：/api/stats/* = Admin；快捷入口 /jobs/new、/connections 也是 Admin
  'page.connections': ADMIN, // GET /api/connections = Admin
  'page.jobs': EDITOR_UP, // GET /api/jobs/groups = Editor
  'page.job-new': ADMIN, // POST /api/jobs = Admin（写界面）
  'page.job-edit': ADMIN, // PUT /api/jobs/{id} = Admin（写界面；GET 单任务为 Editor）
  'page.metrics': ALL, // GET /api/metrics = Member（handler 内表级授权）
  'page.lineage': ADMIN, // GET /api/lineage = Admin
  'page.quality': ADMIN, // GET /api/quality/* = Admin
  'page.health': ADMIN, // GET /api/datahealth/* = Admin
  'page.mv': ADMIN, // GET /api/mv* = Admin
  'page.catalog': ADMIN, // GET /api/catalog* = Admin
  'page.settings': ADMIN, // GET /api/users、/api/perms、/api/stats/rules、/api/system/backups = Admin
  'page.modeling': ADMIN, // GET /api/modeling/* = Admin
  'page.notify': ADMIN, // GET /api/notify/* = Admin
  'page.dataapi': ADMIN, // GET /api/dataapis、/api/keys = Admin
  'page.runs': EDITOR_UP, // GET /api/runs* = Editor

  // 同步任务：读 = Editor；所有写/触发/对账 = Admin
  'jobs.read': EDITOR_UP, // GET /api/jobs, /api/jobs/groups, /api/jobs/{id}
  'jobs.ddl': EDITOR_UP, // GET /api/jobs/{id}/ddl = Editor
  'jobs.create': ADMIN, // POST /api/jobs, POST /api/jobs/preview, POST /api/jobs/ddl, POST /api/jobs/column-map
  'jobs.update': ADMIN, // PUT /api/jobs/{id}, PUT /api/jobs/{id}/enabled
  'jobs.delete': ADMIN, // DELETE /api/jobs/{id}
  'jobs.run': ADMIN, // POST /api/jobs/{id}/run, POST /api/jobs/{id}/run-downstream
  'jobs.group': ADMIN, // POST /api/jobs/groups, PUT /api/jobs/{id}/children
  'jobs.compare': ADMIN, // POST /api/compare/job/{id}, POST /api/compare/table

  // 运行 / 变更队列
  'runs.read': EDITOR_UP, // GET /api/runs* = Editor
  'runs.write': ADMIN, // POST /api/runs/{id}/retry|stop, POST /api/runs/tables/{rt_id}/retry
  'chains.read': EDITOR_UP, // GET /api/chains* = Editor
  'chains.write': ADMIN, // POST /api/chains/{id}/run, PUT /api/chains/{id}/enabled, POST/PUT/DELETE /api/chains

  // 其它域写操作：policy.rs 中均为 Access::Admin
  'connections.write': ADMIN,
  'catalog.write': ADMIN,
  'health.write': ADMIN,
  'quality.write': ADMIN,
  'mv.write': ADMIN,
  'modeling.write': ADMIN,
  'notify.write': ADMIN,
  'dataapi.write': ADMIN,
  'settings.write': ADMIN,
  'metrics.write': ADMIN, // POST/PUT/DELETE /api/metrics, POST /api/metrics/preview
}

/**
 * 会话的有效角色；未知/脏角色返回 null（fail-closed：`can()` 全为 false）。
 * AUTH=off 视为 admin。
 */
function effectiveRole(s: RoleSession | null | undefined): Role | null {
  if (!s) return null
  if (s.mode === 'off') return 'admin'
  const raw = s.user?.role
  return raw === 'admin' || raw === 'editor' || raw === 'viewer' ? raw : null
}

/** 展示当前角色用：AUTH=off → admin；未知角色按最小可见面 viewer 展示（`can()` 仍全拒绝）。 */
export function roleOf(s: RoleSession | null | undefined): Role {
  return effectiveRole(s) ?? 'viewer'
}

/** 某动作的最小角色集合（未知 action 返回空 = 拒绝）。 */
export function rolesFor(action: Action): readonly Role[] {
  return ACTION_ROLES[action] ?? []
}

/** 当前会话是否具备某能力。未知角色 / 未知动作 / 空会话一律拒绝（fail-closed）。 */
export function can(action: Action, s: RoleSession | null | undefined): boolean {
  const role = effectiveRole(s)
  if (!role) return false
  return rolesFor(action).includes(role)
}

/** 角色中文展示：`viewer（只读访客）`。 */
export function roleText(role: Role): string {
  return `${role}（${ROLE_LABEL[role]}）`
}

/** 所需角色展示：`admin（管理员）或 editor（编辑者）`。 */
export function requiredRolesText(roles: readonly Role[] | undefined): string {
  if (!roles || !roles.length) return '管理员（admin）'
  return roles.map((r) => roleText(r)).join(' 或 ')
}

/** 写按钮禁用原因（tooltip / aria 说明用）。 */
export function denyReason(action: Action, s: RoleSession | null | undefined): string {
  const roles = rolesFor(action)
  if (!roles.length) return '当前账号没有该操作权限'
  return `需要 ${requiredRolesText(roles)} 角色；当前角色 ${roleText(roleOf(s))}，请联系系统管理员授权`
}

/** 路由名 → 最小角色集合（与 router.ts 的 meta.roles 保持一致）。 */
export const ROUTE_ROLES = {
  login: ALL,
  forbidden: ALL,
  dashboard: ACTION_ROLES['page.dashboard'],
  connections: ACTION_ROLES['page.connections'],
  jobs: ACTION_ROLES['page.jobs'],
  'job-new': ACTION_ROLES['page.job-new'],
  'job-edit': ACTION_ROLES['page.job-edit'],
  metrics: ACTION_ROLES['page.metrics'],
  lineage: ACTION_ROLES['page.lineage'],
  quality: ACTION_ROLES['page.quality'],
  health: ACTION_ROLES['page.health'],
  mv: ACTION_ROLES['page.mv'],
  catalog: ACTION_ROLES['page.catalog'],
  settings: ACTION_ROLES['page.settings'],
  modeling: ACTION_ROLES['page.modeling'],
  notify: ACTION_ROLES['page.notify'],
  dataapi: ACTION_ROLES['page.dataapi'],
  runs: ACTION_ROLES['page.runs'],
} as const satisfies Record<string, readonly Role[]>

/** 导出给测试/侧栏使用的路由名类型。 */
export type RouteName = keyof typeof ROUTE_ROLES

/** 侧栏入口 path → 最小角色集合（与 router.ts 静态路由对应）。 */
export const PATH_ROLES: Record<string, readonly Role[]> = {
  '/': ROUTE_ROLES.dashboard,
  '/connections': ROUTE_ROLES.connections,
  '/jobs': ROUTE_ROLES.jobs,
  '/jobs/new': ROUTE_ROLES['job-new'],
  '/metric-definitions': ROUTE_ROLES.metrics,
  '/lineage': ROUTE_ROLES.lineage,
  '/quality': ROUTE_ROLES.quality,
  '/health': ROUTE_ROLES.health,
  '/mv': ROUTE_ROLES.mv,
  '/catalog': ROUTE_ROLES.catalog,
  '/settings': ROUTE_ROLES.settings,
  '/modeling': ROUTE_ROLES.modeling,
  '/notify': ROUTE_ROLES.notify,
  '/dataapi': ROUTE_ROLES.dataapi,
  '/runs': ROUTE_ROLES.runs,
}

/** 路径 → 最小角色；支持 `/jobs/:id` 动态任务编辑路由（admin-only）。 */
export function routeRolesForPath(path: string): readonly Role[] | undefined {
  if (PATH_ROLES[path]) return PATH_ROLES[path]
  if (/^\/jobs\/[^/]+$/.test(path)) return ROUTE_ROLES['job-edit']
  return undefined
}

export function canAccessPath(path: string, s: RoleSession | null | undefined): boolean {
  const roles = routeRolesForPath(path)
  const role = effectiveRole(s)
  if (!roles || !role) return false
  return roles.includes(role)
}

/** vue-router 路由对象里与权限有关的最小形状（便于单测）。 */
export interface RouteLike {
  name?: string | symbol | null
  path?: string
  meta?: {
    roles?: readonly Role[]
    bare?: boolean
    public?: boolean
    title?: unknown
  }
}

/**
 * 路由权限判定（fail-closed）：
 * - bare（登录页）/ public：直接放行（登录守卫另管）；
 * - 声明了 meta.roles：仅当有效角色在集合内才放行；
 * - 未声明 roles 的已匹配路由：拒绝（新增路由必须显式声明角色，避免默认放开）。
 */
export function canAccessRoute(to: RouteLike, s: RoleSession | null | undefined): boolean {
  if (to.meta?.bare || to.meta?.public) return true
  const roles = to.meta?.roles
  const role = effectiveRole(s)
  if (!roles || !roles.length || !role) return false
  return roles.includes(role)
}

/** 登录后默认落地页：第一个可访问的业务入口。 */
export function landingPath(s: RoleSession | null | undefined): string {
  if (can('page.dashboard', s)) return '/'
  if (can('page.jobs', s)) return '/jobs'
  if (can('page.metrics', s)) return '/metric-definitions'
  return '/forbidden'
}

/** 从错误对象里读取 HTTP status（ApiHttpError / AuthHttpError / 任意带 status 的错误）。 */
export function errorStatus(e: unknown): number | null {
  if (e && typeof e === 'object') {
    const st = (e as { status?: unknown }).status
    if (typeof st === 'number' && Number.isFinite(st)) return st
  }
  return null
}

/** 文本是否在表达「无权限/403」（后端 reasonOf(403) 固定输出 `没有权限（…）`）。 */
export function isForbiddenText(text: unknown): boolean {
  const t = String(text ?? '')
  return /没有权限|无访问权限|无权访问|无权限|forbidden/i.test(t)
}

/** 错误是否为 403（优先看 status 属性，退化看文案；401 不算）。 */
export function isForbiddenError(e: unknown): boolean {
  if (errorStatus(e) === 403) return true
  if (e && typeof e === 'object') {
    const msg = (e as { message?: unknown; raw?: unknown }).message ?? (e as { raw?: unknown }).raw
    return isForbiddenText(msg)
  }
  return isForbiddenText(e)
}
