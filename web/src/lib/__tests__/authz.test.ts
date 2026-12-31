// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  ACTION_ROLES,
  PATH_ROLES,
  ROUTE_ROLES,
  can,
  canAccessPath,
  canAccessRoute,
  denyReason,
  errorStatus,
  isForbiddenError,
  isForbiddenText,
  landingPath,
  requiredRolesText,
  roleOf,
  roleText,
  rolesFor,
  routeRolesForPath,
  type Action,
  type Role,
  type RoleSession,
} from '../authz'

const user = (role: string) => ({ id: 1, username: 'u', role })
const sessions = {
  admin: { user: user('admin'), mode: 'on' as const } satisfies RoleSession,
  editor: { user: user('editor'), mode: 'on' as const } satisfies RoleSession,
  viewer: { user: user('viewer'), mode: 'on' as const } satisfies RoleSession,
  off: { user: null, mode: 'off' as const } satisfies RoleSession,
  // 脏数据/拼错角色：后端 fail-closed，前端同样全部拒绝
  unknown: { user: user('root'), mode: 'on' as const } satisfies RoleSession,
  anonymous: { user: null, mode: 'on' as const } satisfies RoleSession,
}

/** viewer 唯一可读入口；editor 可读的最小集合（依据 policy.rs Access::Member / Access::Editor）。 */
const VIEWER_OK: Action[] = ['page.metrics']
const EDITOR_OK: Action[] = [
  'page.jobs',
  'page.runs',
  'page.metrics',
  'jobs.read',
  'jobs.ddl',
  'runs.read',
  'chains.read',
]

describe('roleOf(session)：AUTH=off 视为 admin', () => {
  it('admin / editor / viewer 原样识别', () => {
    expect(roleOf(sessions.admin)).toBe('admin')
    expect(roleOf(sessions.editor)).toBe('editor')
    expect(roleOf(sessions.viewer)).toBe('viewer')
  })

  it('AUTH=off（mode=off，user=null）视为 admin', () => {
    expect(roleOf(sessions.off)).toBe('admin')
    expect(can('page.settings', sessions.off)).toBe(true)
    expect(can('jobs.create', sessions.off)).toBe(true)
  })

  it('未知角色展示为 viewer，但 can() 全部拒绝（fail-closed）', () => {
    expect(roleOf(sessions.unknown)).toBe('viewer')
    expect(roleOf(sessions.anonymous)).toBe('viewer')
    expect(can('page.metrics', sessions.unknown)).toBe(false)
  })
})

describe('can(action) 角色 × 能力矩阵（viewer / editor / admin / off / 未知）', () => {
  it('覆盖全部已定义动作，admin 与 AUTH=off 全通过', () => {
    const actions = Object.keys(ACTION_ROLES) as Action[]
    expect(actions.length).toBeGreaterThan(30)
    for (const action of actions) {
      expect(can(action, sessions.admin), `admin ${action}`).toBe(true)
      expect(can(action, sessions.off), `off ${action}`).toBe(true)
    }
  })

  it('viewer 仅可读 metrics 页；其余入口/写操作全部拒绝', () => {
    const actions = Object.keys(ACTION_ROLES) as Action[]
    for (const action of actions) {
      expect(can(action, sessions.viewer), `viewer ${action}`).toBe(VIEWER_OK.includes(action))
    }
    expect(can('page.jobs', sessions.viewer)).toBe(false)
    expect(can('page.runs', sessions.viewer)).toBe(false)
    expect(can('page.settings', sessions.viewer)).toBe(false)
    expect(can('jobs.read', sessions.viewer)).toBe(false)
    expect(can('metrics.write', sessions.viewer)).toBe(false)
  })

  it('editor 可读 jobs/runs/chains/metrics；概览（依赖 Admin-only stats）与全部写操作拒绝', () => {
    const actions = Object.keys(ACTION_ROLES) as Action[]
    for (const action of actions) {
      expect(can(action, sessions.editor), `editor ${action}`).toBe(EDITOR_OK.includes(action))
    }
    for (const write of [
      'jobs.create',
      'jobs.update',
      'jobs.delete',
      'jobs.run',
      'jobs.group',
      'jobs.compare',
      'runs.write',
      'chains.write',
      'metrics.write',
      'settings.write',
      'connections.write',
      'notify.write',
      'dataapi.write',
    ] as Action[]) {
      expect(can(write, sessions.editor), `editor write ${write}`).toBe(false)
    }
    // settings / 用户管理等 admin-only 入口
    expect(can('page.dashboard', sessions.editor)).toBe(false) // CR-005：/ 整页 admin-only
    expect(can('page.connections', sessions.editor)).toBe(false)
    expect(can('page.settings', sessions.editor)).toBe(false)
    expect(can('page.dataapi', sessions.editor)).toBe(false)
    expect(can('page.job-new', sessions.editor)).toBe(false)
  })

  it('匿名 / 未知角色 / 空会话一律拒绝；未知动作也拒绝', () => {
    const actions = Object.keys(ACTION_ROLES) as Action[]
    for (const action of actions) {
      expect(can(action, sessions.anonymous)).toBe(false)
      expect(can(action, sessions.unknown)).toBe(false)
      expect(can(action, null)).toBe(false)
      expect(can(action, undefined)).toBe(false)
    }
    expect(can('not.an.action' as Action, sessions.admin)).toBe(false)
    expect(rolesFor('not.an.action' as Action)).toEqual([])
  })

  it('写操作的最小角色均为 admin（与 policy.rs 中写路由 Access::Admin 一致）', () => {
    const writes: Action[] = [
      'jobs.create',
      'jobs.update',
      'jobs.delete',
      'jobs.run',
      'jobs.group',
      'jobs.compare',
      'runs.write',
      'chains.write',
      'connections.write',
      'catalog.write',
      'health.write',
      'quality.write',
      'mv.write',
      'modeling.write',
      'notify.write',
      'dataapi.write',
      'settings.write',
      'metrics.write',
    ]
    for (const w of writes) expect(rolesFor(w), w).toEqual(['admin'])
  })
})

describe('路由权限函数与 meta.roles', () => {
  it('ROUTE_ROLES 与后端策略一致', () => {
    expect(ROUTE_ROLES.dashboard).toEqual(['admin']) // CR-005：/api/stats/* 为 Admin-only
    expect(ROUTE_ROLES.jobs).toEqual(['admin', 'editor'])
    expect(ROUTE_ROLES.runs).toEqual(['admin', 'editor'])
    expect(ROUTE_ROLES.metrics).toEqual(['admin', 'editor', 'viewer'])
    for (const name of [
      'connections',
      'lineage',
      'quality',
      'health',
      'mv',
      'catalog',
      'settings',
      'modeling',
      'notify',
      'dataapi',
    ] as const) {
      expect(ROUTE_ROLES[name], name).toEqual(['admin'])
    }
    expect(ROUTE_ROLES['job-new']).toEqual(['admin'])
    expect(ROUTE_ROLES['job-edit']).toEqual(['admin'])
  })

  it('canAccessRoute：admin 全通过；editor 可进 jobs/runs/metrics（不可进 / 概览）；viewer 仅 metrics', () => {
    const route = (name: keyof typeof ROUTE_ROLES) => ({ name, meta: { roles: ROUTE_ROLES[name] } })
    const all = Object.keys(ROUTE_ROLES) as (keyof typeof ROUTE_ROLES)[]
    const editorOk = ['jobs', 'runs', 'metrics', 'forbidden', 'login']
    const viewerOk = ['metrics', 'forbidden', 'login']
    for (const name of all) {
      expect(canAccessRoute(route(name), sessions.admin), `admin ${name}`).toBe(true)
      expect(canAccessRoute(route(name), sessions.off), `off ${name}`).toBe(true)
      expect(canAccessRoute(route(name), sessions.editor), `editor ${name}`).toBe(editorOk.includes(name))
      expect(canAccessRoute(route(name), sessions.viewer), `viewer ${name}`).toBe(viewerOk.includes(name))
    }
    // CR-005：editor 直达 / 必须被路由权限函数拒绝 → 由守卫落到 403 专属卡片
    expect(canAccessRoute(route('dashboard'), sessions.editor)).toBe(false)
    expect(canAccessRoute(route('dashboard'), sessions.admin)).toBe(true)
  })

  it('bare 登录页与 public 路由对匿名放行', () => {
    expect(canAccessRoute({ name: 'login', meta: { bare: true, roles: ROUTE_ROLES.login } }, sessions.anonymous)).toBe(true)
    expect(canAccessRoute({ name: 'login', meta: { bare: true } }, null)).toBe(true)
    expect(canAccessRoute({ name: 'open', meta: { public: true } }, sessions.anonymous)).toBe(true)
  })

  it('fail-closed：未声明 rows 的已匹配路由拒绝；未知角色访问 forbidden 由 guard 特判', () => {
    expect(canAccessRoute({ name: 'x', meta: {} }, sessions.admin)).toBe(false)
    expect(canAccessRoute({ name: 'x', meta: { roles: [] } }, sessions.admin)).toBe(false)
    expect(canAccessRoute({ name: 'forbidden', meta: { roles: ROUTE_ROLES.forbidden } }, sessions.unknown)).toBe(false)
  })

  it('canAccessPath：侧栏 14 入口 + 动态 /jobs/:id', () => {
    expect(Object.keys(PATH_ROLES).length).toBe(15)
    expect(canAccessPath('/', sessions.editor)).toBe(false) // CR-005
    expect(canAccessPath('/', sessions.admin)).toBe(true)
    expect(canAccessPath('/', sessions.viewer)).toBe(false)
    expect(canAccessPath('/jobs', sessions.editor)).toBe(true)
    expect(canAccessPath('/jobs', sessions.viewer)).toBe(false)
    expect(canAccessPath('/runs', sessions.editor)).toBe(true)
    expect(canAccessPath('/metric-definitions', sessions.viewer)).toBe(true)
    expect(canAccessPath('/metric-definitions', sessions.editor)).toBe(true)
    expect(canAccessPath('/settings', sessions.editor)).toBe(false)
    expect(canAccessPath('/settings', sessions.admin)).toBe(true)
    expect(canAccessPath('/jobs/new', sessions.editor)).toBe(false)
    expect(canAccessPath('/jobs/new', sessions.admin)).toBe(true)
    expect(canAccessPath('/jobs/42', sessions.editor)).toBe(false)
    expect(canAccessPath('/jobs/42', sessions.admin)).toBe(true)
    expect(canAccessPath('/does-not-exist', sessions.admin)).toBe(false)
    expect(routeRolesForPath('/jobs/42')).toEqual(['admin'])
    expect(routeRolesForPath('/nope')).toBeUndefined()
  })

  it('landingPath：admin/off → /，editor → /jobs，viewer → 指标页，未知角色 → /forbidden', () => {
    expect(landingPath(sessions.admin)).toBe('/')
    expect(landingPath(sessions.off)).toBe('/')
    expect(landingPath(sessions.editor)).toBe('/jobs') // CR-005：/ 为 admin-only，editor 落地任务页
    expect(landingPath(sessions.viewer)).toBe('/metric-definitions')
    expect(landingPath(sessions.unknown)).toBe('/forbidden')
    expect(landingPath(sessions.anonymous)).toBe('/forbidden')
  })
})

describe('403 判定与提示文案', () => {
  it('isForbiddenText 识别后端 403 文案，不误伤 500/网络错误', () => {
    expect(isForbiddenText('没有权限（没有权限查看同步任务）')).toBe(true)
    expect(isForbiddenText('无访问权限（当前角色 viewer）')).toBe(true)
    expect(isForbiddenText('无权限')).toBe(true)
    expect(isForbiddenText('Forbidden')).toBe(true)
    expect(isForbiddenText('服务端出错（HTTP 500）')).toBe(false)
    expect(isForbiddenText('连不上后端（Failed to fetch）')).toBe(false)
    expect(isForbiddenText('')).toBe(false)
    expect(isForbiddenText(null)).toBe(false)
  })

  it('isForbiddenError / errorStatus：优先 status=403，401 不算 403', () => {
    expect(isForbiddenError({ status: 403, message: 'x' })).toBe(true)
    expect(isForbiddenError({ status: 500, message: 'boom' })).toBe(false)
    expect(isForbiddenError(new Error('没有权限查看该资源'))).toBe(true)
    expect(isForbiddenError(new Error('Failed to fetch'))).toBe(false)
    expect(isForbiddenError({ status: 401, message: '未登录' })).toBe(false)
    expect(errorStatus({ status: 403 })).toBe(403)
    expect(errorStatus(new Error('x'))).toBeNull()
    expect(errorStatus('403')).toBeNull()
  })

  it('roleText / requiredRolesText / denyReason 给出当前角色与所需角色', () => {
    expect(roleText('viewer')).toBe('viewer（只读访客）')
    expect(roleText('editor')).toBe('editor（编辑者）')
    expect(requiredRolesText(['admin'])).toBe('admin（管理员）')
    expect(requiredRolesText(['admin', 'editor'])).toContain('admin（管理员）')
    expect(requiredRolesText(['admin', 'editor'])).toContain('editor（编辑者）')
    expect(requiredRolesText(undefined)).toContain('admin')

    const forViewer = denyReason('jobs.create', sessions.viewer)
    expect(forViewer).toContain('当前角色 viewer')
    expect(forViewer).toContain('admin')
    expect(forViewer).toContain('联系系统管理员')
    const forEditor = denyReason('jobs.update', sessions.editor)
    expect(forEditor).toContain('当前角色 editor')
    expect(forEditor).toContain('admin（管理员）')
    expect(denyReason('jobs.create', sessions.admin)).toContain('当前角色 admin')
  })

  it('矩阵完整性：admin-only 入口均不是 viewer/editor 可读', () => {
    const adminOnlyPages: Role[] = ['admin']
    for (const [name, roles] of Object.entries(ROUTE_ROLES)) {
      if (['login', 'forbidden', 'metrics', 'jobs', 'runs'].includes(name)) continue
      expect([...roles]).toEqual(adminOnlyPages)
    }
  })
})
