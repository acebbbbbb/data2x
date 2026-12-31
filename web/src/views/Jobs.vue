<script setup lang="ts">
/**
 * 同步任务列表。
 *
 * - Round 4：默认走服务端任务组级 cursor 分页 `/api/jobs/groups`（首屏只请求一页；加载更多用
 *   next_cursor；父子组不拆散）；筛选/排序/分页状态写进 URL query（q/status/source/mode/sort/page/size），
 *   page = 已加载页数（刷新/前进后退按序重放 cursor 链；cursor 不写 URL）。
 * - 旧 `/api/jobs` 全量接口仅在归组 picker 打开时懒加载候选（缓存到下次数据变更失效）。
 * - 所有操作反馈走统一反馈层 lib/feedback：成功 toast、失败 toast + 页面内可回看的错误条、
 *   删除 / 解散用 confirmDialog（不再用原生 alert / confirm）。
 * - 新建 / 编辑 / 复制任务由 JobDialog → jobs/JobForm 完成；整页入口 JobDesigner 共用同一个 JobForm（P2-01）。
 * - 建表语句、对账（CompareSheet）、归组 / 子任务管理、变更队列、总任务运行 / 启停全部保留。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppIcon from '../components/AppIcon.vue'
import CompareSheet from '../components/CompareSheet.vue'
import JobDialog from '../components/JobDialog.vue'
import JobsModal from '../components/jobs/JobsModal.vue'
import JobsVirtualList from '../components/jobs/JobsVirtualList.vue'
import JobsVirtualRow from '../components/jobs/JobsVirtualRow.vue'
import JobsSearchBox from '../components/jobs/JobsSearchBox.vue'
import type { JobsRowContext } from '../components/jobs/jobsRowContext'
import { api, type ChainOut, type Connection, type DdlItem, type Job } from '../api'
import { copyText as copy } from '../clipboard'
import { me, session } from '../lib/auth'
import {
  can,
  denyReason,
  isForbiddenText,
  requiredRolesText,
  roleOf,
  roleText,
  rolesFor,
  type Action,
} from '../lib/authz'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import { chainState, cronText, everyText, groupState } from '../lib/jobs'
import { announce } from '../lib/live'
import { useJobsListModel } from './useJobsListModel'

const route = useRoute()
const router = useRouter()

/* ------------------------------ 数据 / 列表模型 ------------------------------ */
const listRef = ref<HTMLElement | null>(null)
const chains = ref<ChainOut[]>([])
const conns = ref<Connection[]>([])
const lastState = ref<Record<number, string>>({})
const upstreamCount = ref<Record<number, number>>({})
const refreshing = ref(false)
/** 操作失败（运行 / 启停 / 队列 / 建表语句…）：页面内保留完整原因，可回看，不只是一闪而过的 toast。 */
const actionErr = ref<{ title: string; detail: string } | null>(null)

// 列表状态、cursor 请求、防抖搜索、URL 同步、加载更多/失败重试都在 useJobsListModel；
// 纯解析/合并规则在 lib/jobsGroupsCursor.ts。页面只保留数据加载编排与任务操作。
const {
  filters,
  qInput,
  rowsRef,
  rowsVersion,
  appendFrom,
  loadedEntries,
  loadedRows,
  stats,
  total,
  matchedTasks,
  counts,
  loadedPages,
  totalPages,
  hasMore,
  nextCursor,
  loading,
  loadingMore,
  loadErr,
  moreErr,
  notice,
  dirty,
  sourceOptions,
  sizeOptions,
  filteredChains,
  commitSearch,
  clearSearch,
  resetFilters,
  reload: reloadJobs,
  loadMore,
  retryMore,
  getJob,
  childrenOf,
  getDiagnostics,
} = useJobsListModel({
  route,
  router,
  chains,
  conns,
  scrollTarget: listRef,
  searchDebounceMs: 240,
})

function errText(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : String((e as { message?: unknown } | null)?.message ?? '')
  // 网络不可达（fetch reject）不要伪装成业务拒绝；与 403/4xx 区分
  if (e instanceof TypeError || /failed to fetch|networkerror|load failed|network error|连不上后端/i.test(msg)) {
    return '连不上后端，请确认后端服务正在运行后重试'
  }
  if (e instanceof Error) return e.message || '未知错误'
  if (typeof e === 'string') return e || '未知错误'
  const m = (e as { message?: unknown } | null)?.message
  return m ? String(m) : '未知错误'
}

/* ------------------------------ 角色能力（FE-05） ------------------------------ */
// 后端 policy.rs：同步任务读 = Editor（admin/editor）；所有写/触发/对账/归组 = Admin。
// 服务端仍强制校验；前端负责禁用无权按钮并解释原因，绝不把 403 包装成「检查筛选条件」。
const roleNow = computed(() => roleOf(session.value))
/** 同步任务的全部写操作（新建/编辑/删除/运行/启停/归组/对账）后端都要求 admin。 */
const canManageJobs = computed(() => can('jobs.create', session.value))
const manageDenied = computed(() => denyReason('jobs.create', session.value))
const canRunChains = computed(() => can('chains.write', session.value))
const chainDenied = computed(() => denyReason('chains.write', session.value))
/**
 * 首屏列表错误是否为「无访问权限」：优先看后端 403 文案（reasonOf(403) 固定输出 `没有权限（…）`），
 * 其次看当前角色是否连读权限都没有（jobs.read 仅 admin/editor）。不能把 403 当成筛选/网络故障。
 */
const loadForbidden = computed(() => {
  if (!loadErr.value) return false
  if (!can('jobs.read', session.value)) return true
  return isForbiddenText(loadErr.value)
})

/** 写操作统一守卫：即使按钮被绕过/角色在会话中被改动，也在前端给出明确 403 说明（服务端仍强制）。 */
function requireWrite(action: Action, what: string): boolean {
  if (can(action, session.value)) return true
  showErr(
    `无访问权限（当前角色 ${roleNow.value}）`,
    `当前角色 ${roleText(roleNow.value)} 无权${what}，需要 ${requiredRolesText(rolesFor(action))} 角色；如需权限请联系系统管理员开通。`,
  )
  return false
}

/** Round 6 JOBS-INP：搜索输入仅在轻量子组件内更新；这里只把原始文本写进 qInput 供既有 240ms debounce。 */
function onSearchInput(v: string): void {
  qInput.value = v
}

function whyHint(detail: string): string {
  if (isForbiddenText(detail) || detail.includes('角色不足')) {
    return '权限由管理员分配；当前角色不足时重试不会改变结果，请联系系统管理员开通所需角色。'
  }
  if (detail.includes('排队中')) return '同一个源库同时只允许一个同步在跑：等那次跑完再点，或把调度错开。'
  if (detail.includes('不存在')) return '刷新一下列表，确认任务还在。'
  if (detail.includes('正在运行中')) return '这个任务上一轮还没结束，等它跑完再试。'
  return ''
}

function showErr(title: string, detail: string) {
  // 403（或后端返回的权限文案）统一升级为专属权限提示：不提示「检查筛选条件/重试」这类无效排障
  if (isForbiddenText(detail)) {
    const forbiddenTitle = `无访问权限（当前角色 ${roleNow.value}）`
    actionErr.value = {
      title: forbiddenTitle,
      detail: `${detail} 如需该操作权限，请联系系统管理员为你的账号开通所需角色。`,
    }
    toastError(`${forbiddenTitle}：${detail}`)
    return
  }
  actionErr.value = { title, detail }
  toastError(`${title}：${detail}`)
}

/**
 * 首屏/刷新/操作后统一加载：
 * - 任务列表：`reloadJobs` 走 `/api/jobs/groups` cursor（首屏只请求第一页；刷新/重放按
 *   URL page=已加载页数；`resetPage` 时操作后回到第一页，不把变更记录盲目 append）；
 * - 配套数据（chains / 最近运行 / 依赖图 / 连接）仍并行请求，错误各自独立。
 * - **不再调用 `api.jobs.list()` 全量**；全量只在打开归组 picker 时懒加载（见 ensurePickerPool）。
 */
let loadSeq = 0
async function load(silent = false, opts: { resetPage?: boolean } = {}) {
  const seq = ++loadSeq
  // 任务数据可能已变更：picker 候选缓存失效（下次打开时重新懒加载）。
  invalidatePickerPool()
  const targetPage = opts.resetPage ? 1 : Math.max(1, filters.page)
  const [j, c, r, g, cn] = await Promise.allSettled([
    reloadJobs({ keepEntries: true, targetPage }),
    api.chains.list(),
    api.runs.list(80),
    api.jobs.graph(),
    api.conns.list(),
  ])
  // 并发刷新/操作后再次 load：只应用最后一次发起的结果，避免旧响应把新数据盖回去。
  if (seq !== loadSeq) return
  if (j.status === 'rejected') {
    // reloadJobs 自身会捕获错误并写入 loadErr；这里仅兜底异常 reject。
    if (!loadErr.value) loadErr.value = errText(j.reason)
  }
  if (loadErr.value && !silent) {
    if (loadForbidden.value) {
      toastError(`无访问权限（当前角色 ${roleNow.value}）：${loadErr.value}`, '任务列表读取失败')
    } else {
      toastError(loadErr.value, '任务列表加载失败')
    }
  }
  if (c.status === 'fulfilled') chains.value = c.value
  if (r.status === 'fulfilled') {
    const m: Record<number, string> = {}
    for (const x of r.value) if (!(x.job_id in m)) m[x.job_id] = x.status
    lastState.value = m
  }
  if (g.status === 'fulfilled') {
    const m: Record<number, number> = {}
    // 边是「上游 → 下游」：对下游（to）计数就是它的上游数量
    for (const e of g.value.edges || []) m[e.to] = (m[e.to] || 0) + 1
    upstreamCount.value = m
  }
  if (cn.status === 'fulfilled') conns.value = cn.value
}

async function refresh() {
  if (refreshing.value) return
  refreshing.value = true
  await load(true)
  refreshing.value = false
}

/** 403 卡片上的「重新检测权限」：角色可能刚被管理员调整，先 me() 刷新会话再按新角色加载。 */
async function retryAfterRoleRefresh() {
  if (refreshing.value) return
  refreshing.value = true
  try {
    await me()
  } catch {
    /* 网络仍不可用：保留当前 403/错误提示，由用户稍后再试 */
  } finally {
    refreshing.value = false
  }
  if (can('jobs.read', session.value)) await load()
}

onMounted(() => {
  void load()
})

/* ------------------------------ 统计 / 归组索引 ------------------------------ */
// Round 5：父子关系由会话级增量 accumulator 的 childrenByParent 索引直接 O(1) 查询（不再每次
// append 后遍历全部 jobs 重建 kidsByParent；模板也不访问兼容 computed jobs/entries）。
function kidsOf(g: Job): Job[] {
  return childrenOf(g.id)
}
function anyEnabled(g: Job): boolean {
  return kidsOf(g).some((k) => k.enabled)
}

/* ------------------------------ 操作 ------------------------------ */
const busyRun = ref<number | null>(null)
const busyToggle = ref<number | null>(null)
const busyDdl = ref<number | null>(null)
const busyCmp = ref<number | null>(null)
const busyChain = ref<number | null>(null)
const runningGroup = ref<number | null>(null)
let chainTimer: ReturnType<typeof setTimeout> | null = null

async function removeJob(j: Job) {
  if (!requireWrite('jobs.delete', `删除任务「${j.name}」`)) return
  const ok = await confirmDialog({
    title: `删除任务「${j.name}」？`,
    message: '删除后不可恢复，该任务将不再出现在同步任务列表里。',
    detail: '已有的运行历史仍会保留在「运行记录」中；由它依赖的上游关系会一并解除。',
    confirmText: '删除任务',
    cancelText: '取消',
    danger: true,
  })
  if (!ok) return
  try {
    await api.jobs.remove(j.id)
    const msg = `任务「${j.name}」已删除`
    toast(msg, 'success')
    announce(msg)
    cancelGroupRunIfNeeded()
    await load(true, { resetPage: true })
  } catch (e) {
    showErr(`「${j.name}」没能删除`, errText(e))
  }
}
function cancelGroupRunIfNeeded() {
  if (runningGroup.value != null && !getJob(runningGroup.value)) runningGroup.value = null
}
async function removeGroup(g: Job) {
  if (!requireWrite('jobs.delete', `解散总任务「${g.name}」`)) return
  const ok = await confirmDialog({
    title: `解散总任务「${g.name}」？`,
    message: '子任务不会删除，只是回到「单独任务」。',
    detail: '每个子任务仍按各自的调度与启停状态运行。',
    confirmText: '解散总任务',
    cancelText: '取消',
    danger: true,
  })
  if (!ok) return
  try {
    await api.jobs.remove(g.id)
    const msg = `总任务「${g.name}」已解散，子任务已回到单独任务`
    toast(msg, 'success')
    announce(msg)
    await load(true, { resetPage: true })
  } catch (e) {
    showErr(`总任务「${g.name}」没能解散`, errText(e))
  }
}

async function runNow(j: Job) {
  if (!requireWrite('jobs.run', `运行任务「${j.name}」`)) return
  if (busyRun.value != null || runningGroup.value != null) return
  busyRun.value = j.id
  try {
    await api.jobs.run(j.id)
    announce(`任务 ${j.name} 已开始运行`)
    void router.push('/runs')
  } catch (e) {
    showErr(`「${j.name}」没能启动`, errText(e))
  } finally {
    busyRun.value = null
  }
}

async function toggleEnabled(j: Job) {
  if (!requireWrite('jobs.update', `${j.enabled ? '暂停' : '启用'}任务「${j.name}」`)) return
  if (busyToggle.value != null) return
  busyToggle.value = j.id
  try {
    await api.jobs.setEnabled(j.id, !j.enabled)
    const msg = `${j.name} 已${j.enabled ? '暂停' : '启用'}`
    announce(msg)
    toast(msg, 'success')
    await load(true, { resetPage: true })
  } catch (e) {
    showErr(`「${j.name}」没能${j.enabled ? '暂停' : '启用'}`, errText(e))
  } finally {
    busyToggle.value = null
  }
}

async function runGroup(g: Job) {
  if (!requireWrite('jobs.run', `运行总任务「${g.name}」`)) return
  if (runningGroup.value != null || busyRun.value != null) return
  runningGroup.value = g.id
  try {
    const r = await api.jobs.run(g.id)
    const n = r?.children ?? kidsOf(g).length
    const msg = `已按顺序启动 ${n} 个子任务，前一个跑完再跑下一个`
    toast(msg, 'success')
    announce(msg)
    void router.push('/runs')
  } catch (e) {
    showErr(`「${g.name}」没能启动`, errText(e))
  } finally {
    runningGroup.value = null
  }
}

async function toggleGroup(g: Job) {
  if (!requireWrite('jobs.update', `${anyEnabled(g) ? '停用' : '启用'}总任务「${g.name}」`)) return
  if (busyToggle.value != null) return
  const on = !anyEnabled(g)
  busyToggle.value = g.id
  try {
    // 只改 enabled；整行 PUT 会把并发管理员刚保存的 cron/名称等字段覆盖回旧值。
    await api.jobs.setEnabled(g.id, on)
    const msg = `总任务「${g.name}」已${on ? '全部启用' : '全部停用'}`
    toast(msg, 'success')
    announce(msg)
    await load(true, { resetPage: true })
  } catch (e) {
    showErr(`总任务「${g.name}」没能${on ? '启用' : '停用'}`, errText(e))
  } finally {
    busyToggle.value = null
  }
}

async function runChain(c: ChainOut) {
  if (!requireWrite('chains.write', `启动变更队列「${c.name}」`)) return
  if (busyChain.value != null) return
  busyChain.value = c.id
  try {
    await api.chains.run(c.id)
    const msg = `变更队列「${c.name}」已提交，后台执行中；约 4 秒后自动刷新状态`
    toast(msg, 'success')
    announce(msg)
    if (chainTimer) clearTimeout(chainTimer)
    chainTimer = setTimeout(() => {
      chainTimer = null
      void load(true)
    }, 4000)
  } catch (e) {
    showErr(`变更队列「${c.name}」没能启动`, errText(e))
  } finally {
    busyChain.value = null
  }
}

async function toggleChain(c: ChainOut) {
  if (!requireWrite('chains.write', `${c.enabled ? '暂停' : '启用'}变更队列「${c.name}」`)) return
  if (busyChain.value != null) return
  busyChain.value = c.id
  try {
    await api.chains.setEnabled(c.id, !c.enabled)
    const msg = `变更队列「${c.name}」已${c.enabled ? '暂停' : '启用'}`
    toast(msg, 'success')
    announce(msg)
    await load(true)
  } catch (e) {
    showErr(`变更队列「${c.name}」没能${c.enabled ? '暂停' : '启用'}`, errText(e))
  } finally {
    busyChain.value = null
  }
}

/* ------------------------------ 建表语句 ------------------------------ */
const ddls = ref<DdlItem[]>([])
const ddlFor = ref('')
const ddlOpen = ref(false)
async function showDdl(j: Job) {
  if (!can('jobs.ddl', session.value)) {
    showErr(`无访问权限（当前角色 ${roleNow.value}）`, `当前角色 ${roleText(roleNow.value)} 无权查看建表语句，需要 ${requiredRolesText(rolesFor('jobs.ddl'))} 角色。`)
    return
  }
  if (busyDdl.value != null) return
  busyDdl.value = j.id
  try {
    const list = await api.jobs.ddl(j.id)
    ddls.value = Array.isArray(list) ? list : []
    ddlFor.value = j.name
    ddlOpen.value = true
  } catch (e) {
    showErr(`「${j.name}」建表语句生成失败`, errText(e))
  } finally {
    busyDdl.value = null
  }
}
function closeDdl() {
  ddlOpen.value = false
}
async function copyOne(text: string, what = '建表语句') {
  const ok = await copy(text)
  if (ok) toast(`${what}已复制到剪贴板`, 'success')
  else toast('复制失败：当前浏览器不允许写剪贴板，请手动选中文本复制', 'warning')
}
function copyAllDdl() {
  if (!ddls.value.length) return
  void copyOne(ddls.value.map((d) => d.ddl).join('\n\n'), `全部 ${ddls.value.length} 张表的建表语句`)
}

/* ------------------------------ 对账 ------------------------------ */
const cmpJob = ref<Job | null>(null)
const cmpRun = ref<number | null>(null)
async function compare(j: Job) {
  if (!requireWrite('jobs.compare', `对账任务「${j.name}」`)) return
  if (busyCmp.value != null) return
  busyCmp.value = j.id
  try {
    // 切片任务的 WHERE 是「相对今天」算的，事后重算会漂；有成功运行就带上那次运行 id，用当时落库的条件。
    let runId: number | null = null
    try {
      const runs = await api.runs.list(100)
      const last = runs.find((r) => r.job_id === j.id && r.status === 'SUCCEEDED')
      runId = last ? last.id : null
    } catch {
      /* 读不到运行记录就按当前配置比 */
    }
    cmpRun.value = runId
    cmpJob.value = j
  } finally {
    busyCmp.value = null
  }
}

/* ------------------------------ 归组 / 子任务 ------------------------------ */
const picker = ref<{ id: number | null; name: string; ids: number[] } | null>(null)
const pickerBusy = ref(false)
const pickerErr = ref('')
/**
 * 归组候选仍来自旧全量 `GET /api/jobs`（groups envelope 不含全部候选）：
 * 只在打开 picker 时懒加载一次并缓存；任何任务数据变更/刷新（load()）都会 invalidate，
 * 下次打开重新取；取消/关闭保留缓存（不反复请求）。
 */
const pickerPool = ref<Job[] | null>(null)
const pickerLoading = ref(false)
const pickerLoadErr = ref('')
let pickerSeq = 0
let pickerPoolPromise: Promise<void> | null = null
function invalidatePickerPool(): void {
  pickerSeq += 1
  pickerPool.value = null
  pickerLoading.value = false
  pickerLoadErr.value = ''
  pickerPoolPromise = null
}
async function ensurePickerPool(): Promise<void> {
  if (pickerPool.value) return
  if (pickerPoolPromise) return pickerPoolPromise
  const seq = ++pickerSeq
  pickerLoading.value = true
  pickerLoadErr.value = ''
  pickerPoolPromise = (async () => {
    try {
      const list = await api.jobs.list()
      if (seq !== pickerSeq) return
      pickerPool.value = Array.isArray(list) ? list : []
    } catch (e) {
      if (seq === pickerSeq) pickerLoadErr.value = errText(e)
    } finally {
      if (seq === pickerSeq) {
        pickerLoading.value = false
        pickerPoolPromise = null
      }
    }
  })()
  return pickerPoolPromise
}
function retryPickerPool(): void {
  pickerLoadErr.value = ''
  void ensurePickerPool()
}
const pickerCandidates = computed(() => {
  const p = picker.value
  const pool = pickerPool.value
  if (!p || !pool) return []
  // 一次遍历建立父 id 索引（全量候选仅在 picker 打开时使用），排除父任务自身与其它组容器。
  const parents = new Set<number>()
  for (const x of pool) if (x.parent_id != null) parents.add(x.parent_id)
  return pool.filter((x) => x.id !== p.id && !parents.has(x.id))
})
function openGroup(g?: Job, preselect?: number) {
  if (!requireWrite('jobs.group', g ? `管理总任务「${g.name}」的子任务` : '新建总任务')) return
  pickerErr.value = ''
  picker.value = {
    id: g?.id ?? null,
    name: g?.name ?? '',
    ids: g ? kidsOf(g).map((k) => k.id) : preselect ? [preselect] : [],
  }
  void ensurePickerPool()
}
function closePicker() {
  if (pickerBusy.value) return
  picker.value = null
  pickerErr.value = ''
  pickerLoadErr.value = ''
}
function togglePick(id: number) {
  const p = picker.value
  if (!p) return
  p.ids = p.ids.includes(id) ? p.ids.filter((x) => x !== id) : [...p.ids, id]
  pickerErr.value = ''
}
async function savePicker() {
  if (!requireWrite('jobs.group', '保存总任务')) return
  const p = picker.value
  if (!p || pickerBusy.value) return
  pickerErr.value = ''
  const name = p.name.trim()
  if (name.length > 80) {
    pickerErr.value = '总任务名称最多 80 个字符'
    return
  }
  if (!p.id && !name) {
    pickerErr.value = '请填写总任务名称'
    return
  }
  if (!p.ids.length) {
    pickerErr.value = p.id ? '至少保留一个子任务；如果要解散总任务，请用「解散」' : '请至少勾选一个子任务'
    return
  }
  pickerBusy.value = true
  try {
    if (p.id) await api.jobs.children(p.id, p.ids)
    else await api.jobs.group(name, p.ids)
    const msg = p.id ? `已更新总任务「${p.name || name}」的子任务` : `已创建总任务「${name}」`
    picker.value = null
    pickerErr.value = ''
    toast(msg, 'success')
    announce(msg)
    await load(true, { resetPage: true })
  } catch (e) {
    pickerErr.value = errText(e)
    toastError(pickerErr.value)
  } finally {
    pickerBusy.value = false
  }
}

/* ------------------------------ 弹框 ------------------------------ */
const jobOpen = ref(false)
const editingJob = ref<Job | null>(null)
const copyFromJob = ref<Job | null>(null)
function openNew() {
  if (!requireWrite('jobs.create', '新建任务')) return
  editingJob.value = null
  copyFromJob.value = null
  jobOpen.value = true
}
function openEdit(j: Job) {
  if (!requireWrite('jobs.update', `编辑任务「${j.name}」`)) return
  editingJob.value = j
  copyFromJob.value = null
  jobOpen.value = true
}
function openCopy(j: Job) {
  if (!requireWrite('jobs.create', `复制任务「${j.name}」`)) return
  editingJob.value = null
  copyFromJob.value = j
  jobOpen.value = true
}
function closeJobDialog() {
  jobOpen.value = false
  editingJob.value = null
  copyFromJob.value = null
}
async function onSaved(j: Job) {
  closeJobDialog()
  const msg = `任务「${j.name}」已保存`
  toast(msg, 'success')
  announce(msg)
  await load(true, { resetPage: true })
}

/**
 * Round 6 JOBS-INP：传给 JobsVirtualRow 的稳定上下文对象（恒定引用）。
 * - 用 getter 读取 ref，让响应式跟踪发生在行子组件自己的 render 中：busy*、lastState、upstream、runningGroup
 *   变化只更新可见行（通常 13-16 个），不会让 Jobs.vue 整页重新渲染。
 * - 函数引用复用 setup 中既有实现，行为与 Round5 完全一致。
 */
const rowCtx: JobsRowContext = {
  get canManage() {
    return canManageJobs.value
  },
  get manageDeniedReason() {
    return manageDenied.value
  },
  get lastState() {
    return lastState.value
  },
  get upstreamCount() {
    return upstreamCount.value
  },
  get busyRun() {
    return busyRun.value
  },
  get busyToggle() {
    return busyToggle.value
  },
  get busyDdl() {
    return busyDdl.value
  },
  get busyCmp() {
    return busyCmp.value
  },
  get runningGroup() {
    return runningGroup.value
  },
  kidsOf,
  anyEnabled,
  runGroup,
  toggleGroup,
  openGroup,
  removeGroup,
  runNow,
  toggleEnabled,
  openEdit,
  openCopy,
  removeJob,
  showDdl,
  compare,
  groupState,
}

onBeforeUnmount(() => {
  if (chainTimer) clearTimeout(chainTimer)
  pickerSeq += 1
})
</script>

<template>
  <div
    class="jobs-page"
    :data-jobs-loaded="loadedEntries"
    :data-jobs-total="total ?? ''"
    :data-jobs-matched-tasks="matchedTasks"
    :data-jobs-total-rows="loadedRows"
    :data-jobs-has-more="hasMore ? '1' : '0'"
    :data-jobs-next="nextCursor || ''"
    :data-jobs-loaded-pages="loadedPages"
    :data-jobs-loading="loading ? '1' : '0'"
    :data-jobs-loading-more="loadingMore ? '1' : '0'"
    :data-jobs-error="loadErr ? 'load' : moreErr ? 'more' : ''"
  >
    <!-- 页头 -->
    <section class="card jobs-hero" aria-labelledby="jobs-title">
      <div class="hero-main">
        <div class="hero-eyebrow">
          <AppIcon name="jobs" :size="14" />
          <span>调度与同步</span>
        </div>
        <!-- 顶栏 h1 已是「同步任务」；页内标题改为功能性副标题，避免首屏重复同一文案。 -->
        <h2 id="jobs-title" class="hero-title">任务编排与调度</h2>
        <p class="hero-sub">一个任务包含多张表；可以把若干任务收进「总任务」统管，子任务仍各自按自己的调度与启停状态运行。</p>
        <div v-if="stats.tasks" class="hero-stats" aria-label="任务统计">
          <span class="stat"><b>{{ stats.tasks }}</b> 个任务</span>
          <span class="stat"><b>{{ stats.enabled }}</b> 已启用</span>
          <span v-if="stats.running" class="stat run"><span class="dot" />{{ stats.running }} 运行中</span>
          <span v-if="stats.failed" class="stat err"><span class="dot" />{{ stats.failed }} 最近失败</span>
          <span v-if="chains.length" class="stat">变更队列 {{ chains.length }}</span>
        </div>
      </div>
    </section>

    <!-- 操作失败：完整原因保留在页面内，可回看；toast 只是补充播报 -->
    <div v-if="actionErr" class="action-err" role="alert">
      <AppIcon name="warning" :size="16" />
      <div class="action-err-txt">
        <strong>{{ actionErr.title }}</strong>
        <p>{{ actionErr.detail }}</p>
        <p v-if="whyHint(actionErr.detail)" class="action-err-hint">{{ whyHint(actionErr.detail) }}</p>
      </div>
      <button type="button" class="btn btn-sm btn-ghost" @click="actionErr = null">知道了</button>
    </div>

    <!-- 搜索 / 筛选 -->
    <section class="card jobs-filter" aria-label="搜索与筛选任务">
      <!-- Liquid Glass v2.1：唯一主 CTA 与刷新/总任务入口放进列表工具条（与 Demo 一致）；
           真实的刷新 / 建组 / 新建逻辑与 aria 名称保持不变。 -->
      <div class="jobs-toolbar">
        <div class="jobs-toolbar-lead">
          <span class="jobs-toolbar-title">同步任务</span>
          <span class="jobs-toolbar-count">{{ dirty ? `命中 ${matchedTasks} 个任务` : `共 ${stats.tasks} 个任务` }}</span>
          <span
            v-if="!canManageJobs"
            class="pill idle jobs-role-pill"
            :title="manageDenied"
            data-jobs-readonly="1"
          >只读 · {{ roleNow }}</span>
        </div>
        <div class="jobs-toolbar-actions">
          <button type="button" class="btn btn-ghost jobs-refresh-btn" :disabled="refreshing || loading" aria-label="刷新任务列表" @click="refresh">
            <span class="spin" :class="{ on: refreshing }" aria-hidden="true" />
            {{ refreshing ? '刷新中…' : '刷新' }}
          </button>
          <button
            type="button"
            class="btn"
            :disabled="!canManageJobs"
            :title="canManageJobs ? '把若干任务收进一个总任务统管' : manageDenied"
            :aria-disabled="canManageJobs ? undefined : 'true'"
            data-jobs-new-group="1"
            @click="openGroup()"
          >
            <AppIcon name="plus" :size="14" />
            新建总任务
          </button>
          <button
            type="button"
            class="btn btn-primary jobs-new-primary"
            :disabled="!canManageJobs"
            :title="canManageJobs ? '新建一个同步任务' : manageDenied"
            :aria-disabled="canManageJobs ? undefined : 'true'"
            data-jobs-new="1"
            @click="openNew()"
          >
            <AppIcon name="plus" :size="14" />
            新建任务
          </button>
        </div>
      </div>
      <div class="search-row">
        <JobsSearchBox :value="filters.q" @input="onSearchInput" @commit="commitSearch" @clear="clearSearch" />
        <button v-if="dirty" type="button" class="btn btn-sm btn-ghost reset-btn" @click="resetFilters">
          重置筛选
        </button>
      </div>
      <div class="filter-grid">
        <label class="ff">
          <span class="ff-label">状态</span>
          <select v-model="filters.status" class="select ff-inp" aria-label="按状态筛选">
            <option value="all">全部状态</option>
            <option value="enabled">已启用</option>
            <option value="disabled">未启用</option>
            <option value="failed">最近失败</option>
            <option value="running">运行中</option>
          </select>
        </label>
        <label class="ff">
          <span class="ff-label">数据源</span>
          <select v-model="filters.source" class="select ff-inp" aria-label="按数据源筛选">
            <option value="all">全部数据源</option>
            <option v-for="s in sourceOptions" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </label>
        <label class="ff">
          <span class="ff-label">同步模式</span>
          <select v-model="filters.mode" class="select ff-inp" aria-label="按同步模式筛选">
            <option value="all">全部模式</option>
            <option value="full">全量任务</option>
            <option value="slice">含按列切片</option>
          </select>
        </label>
        <label class="ff">
          <span class="ff-label">排序</span>
          <select v-model="filters.sort" class="select ff-inp" aria-label="排序方式">
            <option value="default">默认顺序</option>
            <option value="name">按名称</option>
            <option value="tables">按表数（多 → 少）</option>
          </select>
        </label>
      </div>
      <div class="filter-foot">
        <span class="small muted" aria-live="polite">
          <template v-if="loading && !loadedEntries && !stats.tasks">正在读取任务…</template>
          <template v-else-if="loading && !loadedEntries">正在读取任务…（共 {{ stats.tasks }} 个任务）</template>
          <template v-else-if="dirty">命中 {{ matchedTasks }} 个任务 · 全部 {{ stats.tasks }} 个</template>
          <template v-else>共 {{ stats.tasks }} 个任务</template>
          <template v-if="dirty"> · 筛选条件已写入地址栏，可刷新 / 分享</template>
        </span>
      </div>
    </section>

    <!-- 加载失败 -->
    <section
      v-if="loadErr && !loadedEntries"
      class="card state-card"
      role="alert"
      data-jobs-error="load"
      :data-jobs-forbidden="loadForbidden ? '1' : undefined"
    >
      <!-- FE-05：403 走专属无权限卡片（当前角色 / 所需角色 / 联系管理员），不提示「检查筛选条件或重试」 -->
      <template v-if="loadForbidden">
        <div class="state-ico err"><AppIcon name="warning" :size="20" /></div>
        <div class="state-txt">
          <strong data-jobs-forbidden-title="1">无访问权限（当前角色 {{ roleNow }}）</strong>
          <p>{{ loadErr }}</p>
          <p class="small muted">
            当前账号无权访问同步任务（需要 {{ requiredRolesText(rolesFor('jobs.read')) }} 角色）。
            权限由系统管理员分配；如需访问，请联系系统管理员为你的账号开通相应角色。
          </p>
        </div>
        <button
          type="button"
          class="btn btn-primary btn-sm"
          :disabled="refreshing"
          data-jobs-forbidden-recheck="1"
          @click="retryAfterRoleRefresh"
        >{{ refreshing ? '检测中…' : '重新检测权限' }}</button>
      </template>
      <template v-else>
        <div class="state-ico err"><AppIcon name="warning" :size="20" /></div>
        <div class="state-txt">
          <strong>任务列表读取失败</strong>
          <p>{{ loadErr }}</p>
          <p class="small muted">没有显示任何旧数据；请确认后端/网络状态后重试。</p>
        </div>
        <button type="button" class="btn btn-primary btn-sm" :disabled="loading" @click="load()">{{ loading ? '重试中…' : '重试' }}</button>
      </template>
    </section>

    <!-- 列表 -->
    <section v-else ref="listRef" class="jobs-list" aria-label="同步任务列表">
      <div v-if="loadErr && loadedEntries" class="inline-warn" role="alert" data-jobs-error="refresh">
        <AppIcon name="warning" :size="14" />
        <template v-if="loadForbidden">
          <span>无访问权限（当前角色 {{ roleNow }}）：{{ loadErr }}（当前显示的是上一次的数据；如权限刚被调整可重新检测）</span>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="refreshing" @click="retryAfterRoleRefresh">{{ refreshing ? '检测中…' : '重新检测权限' }}</button>
        </template>
        <template v-else>
          <span>刷新失败：{{ loadErr }}（当前显示的是上一次的数据）</span>
          <button type="button" class="btn btn-sm btn-ghost" @click="refresh">重试</button>
        </template>
      </div>

      <div v-if="notice" class="inline-warn jobs-notice" role="status" data-jobs-notice="1">
        <AppIcon name="info" :size="14" />
        <span>{{ notice }}</span>
      </div>

      <div v-if="loading && loadedEntries" class="jobs-loading-note small muted" role="status" data-jobs-loading-note="1">
        <span class="spin on" aria-hidden="true" />
        正在刷新任务列表…
      </div>

      <div v-if="loading && !loadedEntries" class="card state-card" role="status" data-jobs-loading-state="1">
        <span class="spin on big" aria-hidden="true" />
        <div class="state-txt"><strong>正在读取任务…</strong></div>
      </div>

      <div v-else-if="!loadedEntries && !dirty" class="card state-card empty-card" data-jobs-empty="all">
        <div class="empty-ico"><AppIcon name="jobs" :size="26" /></div>
        <div class="state-txt">
          <strong>还没有同步任务</strong>
          <p>新建任务后选择源连接与表，平台会自动生成同步配置；也可以把几个已有任务收进「总任务」。</p>
          <p v-if="!canManageJobs" class="small muted" data-jobs-empty-readonly="1">
            当前角色 {{ roleNow }} 为只读，新建任务需要 {{ requiredRolesText(rolesFor('jobs.create')) }} 角色；请联系系统管理员授权。
          </p>
        </div>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="!canManageJobs"
          :title="canManageJobs ? '新建第一个同步任务' : manageDenied"
          :aria-disabled="canManageJobs ? undefined : 'true'"
          @click="openNew()"
        >
          <AppIcon name="plus" :size="14" />
          新建第一个任务
        </button>
      </div>

      <div v-else-if="!loadedEntries" class="card state-card empty-card" data-jobs-empty="filtered">
        <div class="empty-ico"><AppIcon name="search" :size="24" /></div>
        <div class="state-txt">
          <strong>没有符合筛选条件的任务</strong>
          <p>已由服务端按当前关键词 / 状态 / 数据源 / 同步模式筛选，没有命中；试试放宽条件。</p>
        </div>
        <button type="button" class="btn btn-primary" @click="resetFilters">清除全部筛选</button>
      </div>

      <template v-else>
        <!-- Round 5：组级/子任务级真正虚拟化。entries → 扁平行（group-header / group-child / loose-job），
             仅可视窗口 ± overscan（+ 聚焦 pin 行）进入 DOM；500 子任务的大组也只渲染可视子任务。 -->
        <JobsVirtualList
          v-memo="[rowsRef, rowsVersion, appendFrom, loadedEntries, loadedRows, matchedTasks]"
          :rows="rowsRef"
          :version="rowsVersion"
          :append-from="appendFrom"
          :diagnostics="getDiagnostics"
          :matched-tasks="matchedTasks"
          :overscan-px="420"
          aria-label="同步任务列表（虚拟滚动）"
        >
          <template #row="{ row }">
            <!-- Round 6 JOBS-INP：行内容独立子组件（稳定 row/ctx → 无关状态变化跳过每行子树更新） -->
            <JobsVirtualRow :row="row" :ctx="rowCtx" />
          </template>
        </JobsVirtualList>

        <!-- 分页（服务端任务组级 cursor）：已加载数量 / 可信 total / 加载更多 / 末页 / 失败重试 -->
        <div
          class="card pager jobs-cursor-pager"
          aria-label="分页"
          :data-jobs-loaded="loadedEntries"
          :data-jobs-total="total ?? ''"
          :data-jobs-matched-tasks="matchedTasks"
          :data-jobs-has-more="hasMore ? '1' : '0'"
          :data-jobs-next="nextCursor || ''"
          :data-jobs-loaded-pages="loadedPages"
          :data-jobs-loading-more="loadingMore ? '1' : '0'"
        >
          <div class="pager-info" aria-live="polite">
            已加载 <b>{{ loadedEntries }}</b> 个条目<template v-if="total !== null"> / 共 <b>{{ total }}</b> 个条目</template><template v-else>（总数未知）</template>
            · 命中 {{ matchedTasks }} 个任务
            <span class="pager-sub">
              （全部 {{ stats.tasks }} 个任务 · {{ stats.enabled }} 已启用 · {{ counts.groups }} 个总任务 · {{ loadedRows }} 行 · 已加载 {{ loadedPages }} 页<template v-if="totalPages !== null"> / 共 {{ totalPages }} 页</template>）
            </span>
          </div>
          <div v-if="moreErr" class="inline-warn jobs-more-err" role="alert" data-jobs-more-error="1">
            <AppIcon name="warning" :size="14" />
            <span>
              加载更多失败：{{ moreErr }}<template v-if="loadedEntries">（已保留已加载的 {{ loadedEntries }} 个条目与下一页游标）</template>
            </span>
            <button type="button" class="btn btn-sm btn-ghost" data-jobs-retry-more="1" :disabled="loadingMore || loading" @click="retryMore">重试</button>
          </div>
          <div class="pager-ctrl">
            <button
              v-if="hasMore"
              type="button"
              class="btn btn-sm btn-more jobs-load-more"
              data-jobs-load-more="1"
              :disabled="loadingMore || loading"
              :aria-busy="loadingMore"
              @click="loadMore"
            >
              <AppIcon v-if="!loadingMore" name="chevron-down" :size="15" />
              {{ loadingMore ? '正在加载更多…' : '加载更多' }}
            </button>
            <span v-else class="hmore-done jobs-end" data-jobs-end="1">
              <AppIcon name="check" :size="14" />
              已加载全部（服务端 has_more=false）· 共 {{ loadedEntries }} 个条目
            </span>
            <span v-if="hasMore" class="small muted hmore-hint">
              每页 {{ filters.size }} 个条目；按服务端 next_cursor 继续加载，不重复请求已加载页。
            </span>
            <select v-model="filters.size" class="select size-sel" aria-label="每页显示条数" :disabled="loading">
              <option v-for="s in sizeOptions" :key="s" :value="s">{{ s }} 条/页{{ s === 8 || s === 12 || s === 24 ? '（旧版）' : '' }}</option>
            </select>
          </div>
        </div>
      </template>

      <!-- 变更队列 -->
      <article v-if="filteredChains.length" class="card chains" data-jobs-chains>
        <header class="chains-head">
          <div class="chains-title">
            <span class="gicon"><AppIcon name="runs" :size="16" /></span>
            <div>
              <div class="gname">变更队列</div>
              <div class="gsub">扫变更字段拿单据号，再按单据号同步明细表；{{ filteredChains.length }} 条</div>
            </div>
          </div>
        </header>
        <div class="chain-list">
          <div v-for="c in filteredChains" :key="'c' + c.id" class="chain">
            <div class="chain-main">
              <div class="chain-name">{{ c.name }}</div>
              <div class="chain-sub">
                <span>参数 · {{ c.param_name }}</span>
                <span>单批 {{ c.batch_size }}</span>
                <span>触发任务 · {{ c.target_job_name || '#' + c.target_job_id }}</span>
              </div>
            </div>
            <div class="chain-meta">
              <span class="chain-kv"><i>间隔</i>{{ everyText(c.interval_secs) }}</span>
              <span class="chain-kv"><i>水位</i><span class="mono">{{ c.last_watermark || '—' }}</span></span>
              <span class="pill" :class="chainState(c.last_status).cls"><span class="dot" />{{ chainState(c.last_status).text }}</span>
              <span v-if="c.last_message" class="chain-msg">{{ c.last_message }}</span>
            </div>
            <div class="chain-acts">
              <button
                type="button"
                class="btn btn-sm btn-primary"
                :disabled="busyChain === c.id || !canRunChains"
                :title="canRunChains ? '立即提交一轮变更队列' : chainDenied"
                :aria-disabled="canRunChains ? undefined : 'true'"
                @click="runChain(c)"
              >
                {{ busyChain === c.id ? '提交中…' : '立即跑一轮' }}
              </button>
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                :disabled="busyChain === c.id || !canRunChains"
                :title="canRunChains ? (c.enabled ? '暂停变更队列' : '启用变更队列') : chainDenied"
                :aria-disabled="canRunChains ? undefined : 'true'"
                @click="toggleChain(c)"
              >
                {{ c.enabled ? '暂停' : '启用' }}
              </button>
            </div>
          </div>
        </div>
      </article>
    </section>

    <!-- 建表语句 -->
    <JobsModal v-if="ddlOpen" :title="`建表语句 · ${ddlFor}`" sub="平台不会自动建表；请复制后在目标库手动执行" wide @close="closeDdl">
      <div v-if="!ddls.length" class="state-txt ddl-empty"><p>这个任务还没有表，暂时没有建表语句。</p></div>
      <template v-else>
        <div class="ddl-top">
          <span class="small muted">共 {{ ddls.length }} 张表</span>
          <div class="spacer" />
          <button type="button" class="btn btn-sm" @click="copyAllDdl">全部复制</button>
        </div>
        <div class="ddl-list">
          <div v-for="d in ddls" :key="d.table" class="ddl-item">
            <div class="ddl-head">
              <span class="mono ddl-name">{{ d.table }}</span>
              <span v-for="n in d.notes" :key="n" class="tiny-tag">{{ n }}</span>
              <div class="spacer" />
              <button type="button" class="btn btn-sm btn-ghost" @click="copyOne(d.ddl, d.table + ' 建表语句')">复制</button>
            </div>
            <pre class="code ddl-code">{{ d.ddl }}</pre>
          </div>
        </div>
      </template>
    </JobsModal>

    <!-- 归组 / 管理子任务 -->
    <JobsModal
      v-if="picker"
      :title="picker.id ? '管理子任务' : '新建总任务'"
      :sub="picker.id ? '调整这个总任务包含哪些子任务；子任务仍按各自调度运行' : '把若干任务收进一个总任务统一运行 / 启停；子任务仍按自己的调度跑'"
      @close="closePicker"
    >
      <div class="pick-body">
        <div v-if="pickerErr" class="inline-err" role="alert">
          <AppIcon name="warning" :size="14" />
          <span>{{ pickerErr }}</span>
        </div>
        <label class="fld">
          <span class="ff-label">总任务名称</span>
          <input
            v-model="picker.name"
            type="text"
            class="input"
            maxlength="80"
            placeholder="例如：BSEG 表同步"
            :disabled="!!picker.id"
            @input="pickerErr = ''"
          />
          <span v-if="picker.id" class="small muted">名称创建后不可修改</span>
        </label>
        <div class="pick-hint">
          <span>勾选要放进这个总任务的子任务</span>
          <span class="small muted">已选 {{ picker.ids.length }} 个</span>
        </div>
        <div v-if="pickerLoadErr" class="inline-err" role="alert" data-jobs-picker-error="1">
          <AppIcon name="warning" :size="14" />
          <span>候选任务加载失败：{{ pickerLoadErr }}</span>
          <button type="button" class="btn btn-sm btn-ghost" data-jobs-picker-retry="1" @click="retryPickerPool">重试</button>
        </div>
        <div v-else-if="pickerLoading && !pickerPool" class="pick-empty" role="status" data-jobs-picker-loading="1">
          <span class="spin on" aria-hidden="true" /> 正在加载全部候选任务（仅打开归组时懒加载一次）…
        </div>
        <div v-else-if="!pickerCandidates.length" class="pick-empty">暂时没有可归入总任务的任务；先新建几个单独任务。</div>
        <div v-else class="picklist" role="group" aria-label="选择子任务">
          <label v-for="j in pickerCandidates" :key="j.id" class="pick" :class="{ on: picker.ids.includes(j.id) }">
            <input type="checkbox" :checked="picker.ids.includes(j.id)" @change="togglePick(j.id)" />
            <span class="pick-check" aria-hidden="true"><AppIcon v-if="picker.ids.includes(j.id)" name="check" :size="12" /></span>
            <span class="pick-main">
              <span class="pname">{{ j.name }}</span>
              <span class="pick-sub">#{{ j.id }} · {{ j.tables.length }} 表 · {{ cronText(j.cron) }}</span>
            </span>
            <span v-if="j.parent_id" class="tiny-tag">已属其他总任务</span>
          </label>
        </div>
      </div>
      <template #footer>
        <div class="modal-foot">
          <span class="small muted">名称与勾选均为必填</span>
          <div class="spacer" />
          <button type="button" class="btn" :disabled="pickerBusy" @click="closePicker">取消</button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="pickerBusy || pickerLoading || !canManageJobs"
            :title="canManageJobs ? undefined : manageDenied"
            :aria-disabled="canManageJobs ? undefined : 'true'"
            @click="savePicker"
          >
            {{ pickerBusy ? '保存中…' : picker.id ? '保存子任务' : '创建总任务' }}
          </button>
        </div>
      </template>
    </JobsModal>

    <CompareSheet
      v-if="cmpJob"
      :job-id="cmpJob.id"
      :job-name="cmpJob.name"
      :run-id="cmpRun"
      @close="cmpJob = null"
    />

    <JobDialog v-if="jobOpen" :job="editingJob" :copy-from="copyFromJob" @close="closeJobDialog" @saved="onSaved" />
  </div>
</template>

<style scoped>
.jobs-page {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* ---------- 页头 ---------- */
.jobs-hero {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 18px;
  flex-wrap: wrap;
  padding: 18px 20px;
}
.hero-main {
  flex: 1 1 320px;
  min-width: 0;
}
.hero-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-xs);
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--accent);
  margin-bottom: 4px;
}
.hero-title {
  margin: 0;
  font-size: 22px;
  font-weight: 680;
  letter-spacing: -0.02em;
  line-height: 1.25;
}
.hero-sub {
  margin: 5px 0 0;
  max-width: 62ch;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--muted);
}
.hero-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}
.stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--hair);
  font-size: var(--fs-xs);
  color: var(--ink-2);
  white-space: nowrap;
}
.stat b {
  font-weight: 650;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.stat.run {
  color: var(--accent);
}
.stat.err {
  color: var(--err-ink);
  background: var(--err-bg, rgba(163, 36, 58, 0.08));
}
.hero-acts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex: 0 1 auto;
}

/* ---------- 操作失败条 ---------- */
.jobs-role-pill {
  flex: none;
  height: 24px;
  padding: 0 9px;
  font-size: var(--fs-xs);
  white-space: nowrap;
}
.action-err {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 14px;
  border-radius: var(--r-card, 18px);
  background: var(--err-bg, rgba(163, 36, 58, 0.08));
  border: 1px solid rgba(208, 59, 87, 0.28);
  color: var(--err-ink);
}
.action-err-txt {
  flex: 1 1 auto;
  min-width: 0;
}
.action-err-txt strong {
  display: block;
  font-size: var(--fs-md);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.action-err-txt p {
  margin: 3px 0 0;
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--ink-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}
.action-err-txt .action-err-hint {
  margin-top: 6px;
  padding: 6px 10px;
  border-radius: var(--r-sm, 10px);
  background: var(--surface-2);
  color: var(--ink-2);
}

/* ---------- 筛选 ---------- */
.jobs-filter {
  padding: 12px 14px;
}
.search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.searchbox {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 42px;
  padding: 0 6px 0 13px;
  border-radius: 14px;
  background: var(--surface-2);
  border: 1px solid var(--hair);
  color: var(--muted);
  transition:
    border-color 0.16s ease,
    background 0.16s ease;
}
.searchbox:focus-within {
  border-color: var(--accent);
  background: var(--surface-1);
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.search-inp {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-md);
  font-family: inherit;
}
.search-inp::placeholder {
  color: var(--muted);
}
.search-inp::-webkit-search-cancel-button {
  display: none;
}
.search-clear {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.search-clear:hover {
  background: var(--hover);
  color: var(--ink);
}
.search-clear:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.filter-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px 10px;
  margin-top: 10px;
}
.ff {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.ff-label {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--muted);
  letter-spacing: 0.01em;
}
.ff-inp {
  width: 100%;
  min-width: 0;
  text-overflow: ellipsis;
}
.filter-foot {
  margin-top: 8px;
  line-height: 1.5;
}
.reset-btn {
  flex: 0 0 auto;
  min-height: 36px;
}

/* ---------- 状态卡 ---------- */
.state-card {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 26px 20px;
}
.state-card.empty-card {
  flex-direction: column;
  text-align: center;
  gap: 8px;
  padding: 40px 20px;
}
.state-ico {
  width: 42px;
  height: 42px;
  border-radius: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-2);
  color: var(--muted);
  flex: 0 0 auto;
}
.state-ico.err {
  color: var(--err-ink);
  background: var(--err-bg, rgba(163, 36, 58, 0.08));
}
.empty-ico {
  width: 56px;
  height: 56px;
  border-radius: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-2);
  color: var(--accent);
}
.state-txt {
  flex: 1 1 240px;
  min-width: 0;
}
.state-card.empty-card .state-txt {
  flex: 0 1 auto;
}
.state-txt strong {
  display: block;
  font-size: var(--fs-md);
  font-weight: 620;
}
.state-txt p {
  margin: 4px 0 0;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.inline-warn {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: var(--r-card, 18px);
  background: var(--warn-bg, rgba(176, 122, 20, 0.1));
  color: var(--warn-ink, #7a5a12);
  font-size: var(--fs-sm);
  line-height: 1.5;
}

/* ---------- 列表 ---------- */
.jobs-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  scroll-margin-top: 14px;
}
.jobcard {
  background: var(--surface-1);
  border: 1px solid var(--hair);
  border-radius: var(--r-card, 20px);
  overflow: hidden;
  box-shadow: var(--shadow-1, 0 1px 2px rgba(15, 23, 42, 0.04));
}
.gcard {
  background: var(--surface-1);
  border: 1px solid var(--hair);
  border-radius: var(--r-card, 20px);
  overflow: hidden;
  box-shadow: var(--shadow-1, 0 1px 2px rgba(15, 23, 42, 0.04));
}
.ghead {
  display: flex;
  align-items: center;
  gap: 8px 10px;
  flex-wrap: wrap;
  padding: 12px 16px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--hair);
}
.gicon {
  width: 30px;
  height: 30px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  color: var(--accent);
  background: var(--surface-1);
  border: 1px solid var(--hair);
}
.gname-wrap {
  min-width: 0;
  flex: 1 1 180px;
}
.gname {
  font-weight: 640;
  font-size: var(--fs-md);
  letter-spacing: -0.01em;
  overflow-wrap: anywhere;
}
.gsub {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 1px;
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.5;
}
.ghead-acts {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  flex: 1 1 100%;
  justify-content: flex-start;
  padding-top: 8px;
  margin-top: 2px;
  border-top: 1px dashed var(--hair);
}
.ghead-acts .btn {
  height: 32px;
  padding: 0 11px;
  font-size: var(--fs-sm);
}
.gdanger {
  color: var(--err-ink);
}
@media (min-width: 1100px) {
  .ghead-acts {
    flex: 0 1 auto;
    flex-wrap: wrap;
    justify-content: flex-end;
    flex-basis: auto;
    padding-top: 0;
    margin-top: 0;
    border-top: 0;
  }
}
.gkids {
  background: var(--surface-1);
}

/* Round 5：扁平虚拟行下 group-header / group-child 是独立行（各自被虚拟窗口挂载），
   用圆角/边框/阴影衔接成同一张「组卡」的视觉边界；loose 行仍是独立 .jobcard。 */
.gcard-head {
  border-radius: var(--r-card, 20px) var(--r-card, 20px) 0 0;
}
.gcard-head .ghead {
  border-bottom: 1px solid var(--hair);
}
.gcard-child {
  border-radius: 0;
  border-top: 0;
  box-shadow: none;
}
.gcard-child.is-last-child {
  border-radius: 0 0 var(--r-card, 20px) var(--r-card, 20px);
  box-shadow: var(--shadow-1, 0 1px 2px rgba(15, 23, 42, 0.04));
}
:deep(.gcard-child:not(.is-first-child) .jr) {
  border-top: 1px solid var(--line-soft, rgba(38, 51, 42, 0.065));
}

/* ---------- 分页 ---------- */
.pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  flex-wrap: wrap;
  padding: 10px 14px;
}
.pager-info {
  font-size: var(--fs-sm);
  color: var(--ink-2);
  line-height: 1.5;
}
.pager-sub {
  color: var(--muted);
  font-size: var(--fs-xs);
}
.pager-ctrl {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  margin-left: auto;
}
.pager-arrow {
  height: 32px;
  padding: 0 9px;
  font-size: var(--fs-sm);
  gap: 3px;
}
.page-num {
  min-width: 32px;
  height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--ink-2);
  font-size: var(--fs-sm);
  font-family: inherit;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition:
    background 0.15s ease,
    color 0.15s ease;
}
.page-num:hover {
  background: var(--hover);
  color: var(--ink);
}
.page-num:active {
  transform: scale(0.96);
}
.page-num:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.page-num.on {
  background: var(--accent);
  color: #fff;
  font-weight: 650;
}
.page-gap {
  width: 18px;
  text-align: center;
  color: var(--muted);
  font-size: var(--fs-sm);
}
.size-sel {
  padding: 0 8px;
  font-size: var(--fs-xs);
  border-radius: 999px;
  margin-left: 4px;
  width: auto;
}
.jobs-cursor-pager .pager-info b {
  font-variant-numeric: tabular-nums;
}
.jobs-cursor-pager {
  /* 2026-12-18：原来 flex 换行把左侧统计文本垂直居中到右列 3 行控件（按钮/右对齐提示/下拉）的中间，
     左文与右侧提示同一行、按钮与下拉各占一行，视觉错位。现在用 3 列网格：
     第一行 = 统计 | 加载更多 | 每页条数；第二行 = 说明文字（左对齐通栏）。 */
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  column-gap: 10px;
  row-gap: 8px;
  padding: 12px 16px;
}
.jobs-cursor-pager .pager-info {
  grid-column: 1;
  grid-row: 1;
  min-width: 0;
}
.jobs-cursor-pager .pager-ctrl {
  display: contents; /* 按钮 / 提示 / 条数下拉直接成为网格项，统一对齐 */
}
.jobs-cursor-pager .jobs-load-more {
  grid-column: 2;
  grid-row: 1;
  justify-self: end;
  align-self: center;
}
.jobs-cursor-pager .jobs-end {
  grid-column: 2;
  grid-row: 1;
  justify-self: end;
  align-self: center;
}
.jobs-cursor-pager .size-sel {
  grid-column: 3;
  grid-row: 1;
  justify-self: end;
  align-self: center;
  margin-left: 0;
}
.jobs-load-more {
  gap: 4px;
}
.jobs-end {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ink-2);
  font-size: var(--fs-sm);
}
.jobs-cursor-pager .hmore-hint {
  grid-column: 1 / -1;
  grid-row: 2;
  flex-basis: auto;
  text-align: left;
}
.jobs-cursor-pager .jobs-more-err {
  grid-column: 1 / -1;
  margin: 0;
}
.jobs-loading-note {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 2px 6px;
}
.jobs-notice {
  margin: 0 0 6px;
}

/* ---------- 变更队列 ---------- */
.chains {
  padding: 0;
  overflow: hidden;
}
.chains-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--hair);
}
.chains-title {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.chain {
  display: flex;
  align-items: center;
  gap: 8px 14px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-top: 1px solid var(--hair);
}
.chain:first-child {
  border-top: 0;
}
.chain-main {
  flex: 1 1 210px;
  min-width: 0;
}
.chain-name {
  font-weight: 600;
  font-size: var(--fs-md);
  overflow-wrap: anywhere;
}
.chain-sub {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 10px;
  margin-top: 2px;
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.5;
}
.chain-meta {
  display: flex;
  align-items: center;
  gap: 5px 10px;
  flex-wrap: wrap;
  flex: 1 1 260px;
  min-width: 0;
  font-size: var(--fs-sm);
}
.chain-kv {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ink-2);
  white-space: nowrap;
}
.chain-kv i {
  font-style: normal;
  font-size: var(--fs-xs);
  color: var(--muted);
}
.chain-msg {
  flex: 1 1 100%;
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.chain-acts {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  margin-left: auto;
}
@media (max-width: 720px) {
  .chain-acts {
    flex: 1 1 100%;
    margin-left: 0;
  }
  .chain-acts .btn {
    flex: 1 1 auto;
  }
}

/* ---------- 弹层内容 ---------- */
.spacer {
  flex: 1 1 0;
}
.ddl-top {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  padding: 0 2px;
  flex-wrap: wrap;
}
.ddl-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.ddl-item {
  border-radius: var(--r-md, 14px);
  border: 1px solid var(--hair);
  background: var(--surface-2);
  overflow: hidden;
  min-width: 0;
}
.ddl-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-bottom: 1px solid var(--hair);
  background: var(--surface-1);
}
.ddl-name {
  font-weight: 600;
  font-size: var(--fs-sm);
  overflow-wrap: anywhere;
}
.ddl-code {
  margin: 0;
  padding: 11px 12px;
  max-height: 300px;
  overflow: auto;
  font-size: var(--fs-sm);
  line-height: 1.6;
  white-space: pre;
  tab-size: 2;
  -webkit-overflow-scrolling: touch;
}
.ddl-empty {
  padding: 18px 4px;
}
.pick-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.fld {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.fld .input {
  height: 40px;
  font-size: var(--fs-md);
}
.pick-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink-2);
}
.pick-empty {
  padding: 20px 14px;
  border-radius: var(--r-md, 14px);
  border: 1px dashed var(--hair);
  background: var(--surface-2);
  color: var(--muted);
  font-size: var(--fs-sm);
  text-align: center;
  line-height: 1.6;
}
.picklist {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: min(46vh, 360px);
  overflow-y: auto;
  padding: 4px;
  border-radius: var(--r-md, 14px);
  background: var(--surface-2);
  border: 1px solid var(--hair);
}
.pick {
  position: relative;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 10px;
  border-radius: 12px;
  cursor: pointer;
  background: transparent;
  transition: background 0.14s ease;
  min-width: 0;
}
.pick:hover {
  background: var(--hover);
}
.pick.on {
  background: var(--surface-1);
  box-shadow: inset 0 0 0 1px rgba(47, 107, 255, 0.28);
}
.pick input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  pointer-events: none;
}
.pick-check {
  width: 20px;
  height: 20px;
  flex: 0 0 auto;
  border-radius: 7px;
  border: 1.5px solid var(--line-strong, rgba(15, 23, 42, 0.22));
  background: var(--surface-1);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  transition:
    background 0.14s ease,
    border-color 0.14s ease;
}
.pick.on .pick-check {
  background: var(--accent);
  border-color: var(--accent);
}
.pick input:focus-visible + .pick-check {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.pick-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.pname {
  font-weight: 560;
  font-size: var(--fs-sm);
  overflow-wrap: anywhere;
}
.pick-sub {
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.pick .tiny-tag {
  flex: 0 0 auto;
}
.tiny-tag {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: var(--fs-xs);
  line-height: 1;
  color: var(--ink-2);
  background: var(--surface-2);
  border: 1px solid var(--hair);
  white-space: nowrap;
}
.inline-err {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 9px 11px;
  border-radius: var(--r-md, 14px);
  background: var(--err-bg, rgba(163, 36, 58, 0.08));
  border: 1px solid rgba(208, 59, 87, 0.25);
  color: var(--err-ink);
  font-size: var(--fs-sm);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.modal-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
}

/* ---------- 刷新 spinner ---------- */
.spin {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid var(--line-strong, rgba(15, 23, 42, 0.18));
  border-top-color: var(--accent);
  display: inline-block;
  flex: 0 0 auto;
}
.spin.on {
  animation: jobs-spin 0.8s linear infinite;
}
.spin.big {
  width: 20px;
  height: 20px;
  border-width: 2.5px;
}
@keyframes jobs-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .spin.on {
    animation: none;
  }
  .page-num,
  .pick,
  .searchbox {
    transition: none;
  }
}

/* ---------- 响应式 ---------- */
@media (max-width: 980px) {
  .filter-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 640px) {
  .jobs-hero {
    padding: 14px 14px;
  }
  .hero-acts {
    flex: 1 1 100%;
  }
  .hero-acts .btn {
    flex: 1 1 auto;
    justify-content: center;
    min-height: 38px;
  }
  .jobs-filter {
    padding: 10px 10px;
  }
  .filter-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
.ff-label {
  font-size: var(--fs-sm);
}
  .search-row {
    flex-wrap: wrap;
  }
  .searchbox {
    flex: 1 1 100%;
    height: 40px;
  }
  .reset-btn {
    flex: 1 1 100%;
  }
  .ghead {
    padding: 11px 12px;
  }
  .ghead-acts .btn {
    flex: 1 1 auto;
  }
  .pager {
    padding: 10px;
  }
  .pager-ctrl {
    width: 100%;
    margin-left: 0;
    justify-content: flex-start;
  }
  .pager-arrow-txt {
    display: none;
  }
  .size-sel {
    margin-left: auto;
  }
  .page-num {
    min-width: 36px;
    height: 36px;
  }
  .chain {
    padding: 11px 12px;
  }
  .chains-head {
    padding: 11px 12px;
  }
  .modal-foot .btn {
    flex: 1 1 auto;
  }
  .action-err {
    flex-wrap: wrap;
  }
.ddl-code {
  max-height: 240px;
  font-size: var(--fs-sm);
}
}
@media (pointer: coarse), (max-width: 640px) {
  .ghead-acts .btn { height: 44px; }
  .page-num { min-width: 44px; height: 44px; }
}
/* 分页窄屏：统计占满一行 → 按钮/下拉一行两端对齐 → 提示再下一行；不再让左文悬在右侧多行的中间。 */
@media (max-width: 760px) {
  .jobs-cursor-pager {
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: 8px;
    row-gap: 8px;
    padding: 10px 12px;
  }
  .jobs-cursor-pager .pager-info {
    grid-column: 1 / -1;
    grid-row: 1;
  }
  .jobs-cursor-pager .jobs-load-more {
    grid-column: 1;
    grid-row: 2;
    justify-self: start;
  }
  .jobs-cursor-pager .size-sel {
    grid-column: 2;
    grid-row: 2;
    justify-self: end;
  }
  .jobs-cursor-pager .hmore-hint {
    grid-column: 1 / -1;
    grid-row: 3;
    text-align: left;
  }
  /* 已加载全部时没有「加载更多」，结束语占整行，条数下拉另起一行靠右，避免与长结束语相撞。 */
  .jobs-cursor-pager:has(.jobs-end) .jobs-end {
    grid-column: 1 / -1;
    grid-row: 2;
    justify-self: start;
  }
  .jobs-cursor-pager:has(.jobs-end) .size-sel {
    grid-column: 1 / -1;
    grid-row: 3;
    justify-self: end;
  }
}
</style>
