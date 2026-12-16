<script setup lang="ts">
/**
 * 同步任务列表。
 *
 * - 搜索 / 筛选 / 排序 / 分页全部写进 URL query（可刷新、可后退、可分享），见 lib/jobsList.ts（P2-05）。
 * - 所有操作反馈走统一反馈层 lib/feedback：成功 toast、失败 toast + 页面内可回看的错误条、
 *   删除 / 解散用 confirmDialog（不再用原生 alert / confirm）。
 * - 新建 / 编辑 / 复制任务由 JobDialog → jobs/JobForm 完成；整页入口 JobDesigner 共用同一个 JobForm（P2-01）。
 * - 建表语句、对账（CompareSheet）、归组 / 子任务管理、变更队列、总任务运行 / 启停全部保留。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch, watchEffect } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppIcon from '../components/AppIcon.vue'
import CompareSheet from '../components/CompareSheet.vue'
import JobDialog from '../components/JobDialog.vue'
import JobsModal from '../components/jobs/JobsModal.vue'
import JobsRow from '../components/jobs/JobsRow.vue'
import { api, type ChainOut, type Connection, type DdlItem, type Job } from '../api'
import { copyText as copy } from '../clipboard'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import { chainState, cronText, everyText, groupState } from '../lib/jobs'
import {
  DEFAULT_FILTERS,
  PAGE_SIZES,
  buildJobsQuery,
  buildJobsView,
  clampPage,
  hasActiveFilters,
  listEntries,
  pageCountOf,
  parseJobsQuery,
  sameQuery,
  type JobsFilters,
  type ListEntry,
} from '../lib/jobsList'
import { announce } from '../lib/live'

const route = useRoute()
const router = useRouter()

/* ------------------------------ 数据 ------------------------------ */
const jobs = ref<Job[]>([])
const chains = ref<ChainOut[]>([])
const conns = ref<Connection[]>([])
const lastState = ref<Record<number, string>>({})
const upstreamCount = ref<Record<number, number>>({})
const loading = ref(false)
const refreshing = ref(false)
const loadErr = ref('')
/** 操作失败（运行 / 启停 / 队列 / 建表语句…）：页面内保留完整原因，可回看，不只是一闪而过的 toast。 */
const actionErr = ref<{ title: string; detail: string } | null>(null)

function errText(e: unknown): string {
  if (e instanceof Error) return e.message || '未知错误'
  if (typeof e === 'string') return e || '未知错误'
  const m = (e as { message?: unknown } | null)?.message
  return m ? String(m) : '未知错误'
}

function whyHint(detail: string): string {
  if (detail.includes('排队中')) return '同一个源库同时只允许一个同步在跑：等那次跑完再点，或把调度错开。'
  if (detail.includes('不存在')) return '刷新一下列表，确认任务还在。'
  if (detail.includes('正在运行中')) return '这个任务上一轮还没结束，等它跑完再试。'
  return ''
}

function showErr(title: string, detail: string) {
  actionErr.value = { title, detail }
  toastError(`${title}：${detail}`)
}

async function load(silent = false) {
  if (!silent) loading.value = true
  try {
    jobs.value = await api.jobs.list()
    loadErr.value = ''
  } catch (e) {
    loadErr.value = errText(e)
    loading.value = false
    if (!silent) toastError(loadErr.value, '任务列表加载失败')
    return
  }
  const [c, r, g, cn] = await Promise.allSettled([api.chains.list(), api.runs.list(80), api.jobs.graph(), api.conns.list()])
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
  loading.value = false
}

async function refresh() {
  if (refreshing.value) return
  refreshing.value = true
  await load(true)
  refreshing.value = false
}

onMounted(() => {
  void load()
})

/* --------------------------- 筛选 / URL / 分页 --------------------------- */
const filters = reactive<JobsFilters>(parseJobsQuery(route.query))
const qInput = ref(filters.q)
let searchTimer: ReturnType<typeof setTimeout> | null = null
let syncingFromRoute = false

const jview = computed(() => buildJobsView(jobs.value, chains.value, filters, lastState.value))
const entries = computed<ListEntry[]>(() => listEntries(jview.value))
const totalPages = computed(() => pageCountOf(entries.value.length, filters.size))
const safePage = computed(() => clampPage(filters.page, entries.value.length, filters.size))
const pageFrom = computed(() => (entries.value.length ? (safePage.value - 1) * filters.size + 1 : 0))
const pageTo = computed(() => Math.min(entries.value.length, safePage.value * filters.size))
/** 当前页真正渲染的条目：分页信息与列表必须共用同一份切片（否则翻页只改数字、列表还是全部）。 */
const pagedEntries = computed<ListEntry[]>(() => {
  const start = (safePage.value - 1) * filters.size
  return entries.value.slice(start, start + filters.size)
})
const dirty = computed(() => hasActiveFilters(filters) || filters.sort !== 'default')

/** 页码越界（删除了任务 / 换了每页条数 / 手改 URL）时收敛到最后一页。 */
watchEffect(() => {
  const safe = safePage.value
  if (filters.page !== safe) filters.page = safe
})

function syncUrl() {
  const next = buildJobsQuery(filters)
  if (sameQuery(next, route.query)) return
  void router.replace({ path: '/jobs', query: next }).catch(() => {})
}

// 筛选项（非搜索框）变化：回到第 1 页并写 URL。从 URL 回填时不同步，避免把 page 冲掉。
watch(
  () => [filters.status, filters.source, filters.mode, filters.sort, filters.size, filters.page],
  (nv, ov) => {
    if (syncingFromRoute) return
    const pageOnly = ov && nv[5] !== ov[5] && nv.slice(0, 5).every((v, i) => v === ov[i])
    if (!pageOnly) {
      const safe = clampPage(1, entries.value.length, filters.size)
      if (filters.page !== safe) {
        filters.page = safe
        return
      }
    }
    syncUrl()
  },
  { flush: 'sync' },
)

// 浏览器后退 / 前进 / 手改地址栏 → 回填到界面
watch(
  () => route.query,
  () => {
    if (route.name !== 'jobs') return
    const f = parseJobsQuery(route.query)
    if (sameQuery(buildJobsQuery(f), buildJobsQuery(filters))) return
    if (searchTimer) {
      clearTimeout(searchTimer)
      searchTimer = null
    }
    syncingFromRoute = true
    Object.assign(filters, f)
    syncingFromRoute = false
    qInput.value = f.q
  },
  { deep: true },
)

// 搜索框输入：240ms 防抖后再写 URL；输入过程中列表不闪。
watch(qInput, (v) => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTimer = null
    const q = v.trim()
    if (q === filters.q) return
    if (filters.page !== 1) filters.page = 1
    filters.q = q
    syncUrl()
  }, 240)
})
function commitSearch() {
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  const q = qInput.value.trim()
  if (q === filters.q) return
  if (filters.page !== 1) filters.page = 1
  filters.q = q
  syncUrl()
}
function clearSearch() {
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  qInput.value = ''
  if (!filters.q) return
  if (filters.page !== 1) filters.page = 1
  filters.q = ''
  syncUrl()
}
function resetFilters() {
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  qInput.value = ''
  syncingFromRoute = true
  Object.assign(filters, { ...DEFAULT_FILTERS, size: filters.size })
  syncingFromRoute = false
  syncUrl()
}

const sourceOptions = computed(() => {
  const m = new Map<number, string>()
  for (const c of conns.value) m.set(Number(c.id), c.name)
  for (const j of jobs.value) if (!m.has(Number(j.source_conn_id))) m.set(Number(j.source_conn_id), `连接 #${j.source_conn_id}`)
  if (filters.source !== 'all' && !m.has(Number(filters.source))) m.set(Number(filters.source), `连接 #${filters.source}`)
  return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
})

function pageList(cur: number, total: number): (number | 'l' | 'r')[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const out: (number | 'l' | 'r')[] = [1]
  const start = Math.max(2, cur - 1)
  const end = Math.min(total - 1, cur + 1)
  if (start > 2) out.push('l')
  for (let i = start; i <= end; i++) out.push(i)
  if (end < total - 1) out.push('r')
  out.push(total)
  return out
}
const pages = computed(() => pageList(safePage.value, totalPages.value))
const listRef = ref<HTMLElement | null>(null)
function goPage(p: number) {
  const next = clampPage(p, entries.value.length, filters.size)
  if (next === safePage.value) return
  filters.page = next
  syncUrl()
  listRef.value?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

/* ------------------------------ 统计 ------------------------------ */
function kidsOf(g: Job): Job[] {
  return jobs.value.filter((j) => j.parent_id === g.id)
}
const taskIds = computed(() => new Set(jobs.value.map((j) => j.id)))
function hasKids(id: number) {
  return jobs.value.some((j) => j.parent_id === id)
}
const realTasks = computed(() => jobs.value.filter((j) => !hasKids(j.id)))
const stats = computed(() => ({
  tasks: realTasks.value.length,
  enabled: realTasks.value.filter((j) => j.enabled).length,
  failed: realTasks.value.filter((j) => lastState.value[j.id] === 'FAILED').length,
  running: realTasks.value.filter((j) => lastState.value[j.id] === 'RUNNING').length,
}))
function anyEnabled(g: Job) {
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
    await load(true)
  } catch (e) {
    showErr(`「${j.name}」没能删除`, errText(e))
  }
}
function cancelGroupRunIfNeeded() {
  if (runningGroup.value != null && !jobs.value.some((j) => j.id === runningGroup.value)) runningGroup.value = null
}
async function removeGroup(g: Job) {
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
    await load(true)
  } catch (e) {
    showErr(`总任务「${g.name}」没能解散`, errText(e))
  }
}

async function runNow(j: Job) {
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
  if (busyToggle.value != null) return
  busyToggle.value = j.id
  try {
    await api.jobs.setEnabled(j.id, !j.enabled)
    const msg = `${j.name} 已${j.enabled ? '暂停' : '启用'}`
    announce(msg)
    toast(msg, 'success')
    await load(true)
  } catch (e) {
    showErr(`「${j.name}」没能${j.enabled ? '暂停' : '启用'}`, errText(e))
  } finally {
    busyToggle.value = null
  }
}

async function runGroup(g: Job) {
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
  if (busyToggle.value != null) return
  const on = !anyEnabled(g)
  busyToggle.value = g.id
  try {
    await api.jobs.update(g.id, { ...g, enabled: on })
    const msg = `总任务「${g.name}」已${on ? '全部启用' : '全部停用'}`
    toast(msg, 'success')
    announce(msg)
    await load(true)
  } catch (e) {
    showErr(`总任务「${g.name}」没能${on ? '启用' : '停用'}`, errText(e))
  } finally {
    busyToggle.value = null
  }
}

async function runChain(c: ChainOut) {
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
const pickerCandidates = computed(() => {
  const p = picker.value
  if (!p) return []
  return jobs.value.filter((x) => x.id !== p.id && !hasKids(x.id))
})
function openGroup(g?: Job, preselect?: number) {
  pickerErr.value = ''
  picker.value = {
    id: g?.id ?? null,
    name: g?.name ?? '',
    ids: g ? kidsOf(g).map((k) => k.id) : preselect ? [preselect] : [],
  }
}
function closePicker() {
  if (pickerBusy.value) return
  picker.value = null
  pickerErr.value = ''
}
function togglePick(id: number) {
  const p = picker.value
  if (!p) return
  p.ids = p.ids.includes(id) ? p.ids.filter((x) => x !== id) : [...p.ids, id]
  pickerErr.value = ''
}
async function savePicker() {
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
    await load(true)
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
  editingJob.value = null
  copyFromJob.value = null
  jobOpen.value = true
}
function openEdit(j: Job) {
  editingJob.value = j
  copyFromJob.value = null
  jobOpen.value = true
}
function openCopy(j: Job) {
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
  await load(true)
}

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer)
  if (chainTimer) clearTimeout(chainTimer)
})
</script>

<template>
  <div class="jobs-page">
    <!-- 页头 -->
    <section class="card jobs-hero" aria-labelledby="jobs-title">
      <div class="hero-main">
        <div class="hero-eyebrow">
          <AppIcon name="jobs" :size="14" />
          <span>调度与同步</span>
        </div>
        <h1 id="jobs-title" class="hero-title">同步任务</h1>
        <p class="hero-sub">一个任务包含多张表；可以把若干任务收进「总任务」统管，子任务仍各自按自己的调度与启停状态运行。</p>
        <div v-if="jobs.length" class="hero-stats" aria-label="任务统计">
          <span class="stat"><b>{{ stats.tasks }}</b> 个任务</span>
          <span class="stat"><b>{{ stats.enabled }}</b> 已启用</span>
          <span v-if="stats.running" class="stat run"><span class="dot" />{{ stats.running }} 运行中</span>
          <span v-if="stats.failed" class="stat err"><span class="dot" />{{ stats.failed }} 最近失败</span>
          <span v-if="chains.length" class="stat">变更队列 {{ chains.length }}</span>
        </div>
      </div>
      <div class="hero-acts">
        <button type="button" class="btn btn-ghost" :disabled="refreshing || loading" aria-label="刷新任务列表" @click="refresh">
          <span class="spin" :class="{ on: refreshing }" aria-hidden="true" />
          {{ refreshing ? '刷新中…' : '刷新' }}
        </button>
        <button type="button" class="btn" @click="openGroup()">
          <AppIcon name="plus" :size="14" />
          新建总任务
        </button>
        <button type="button" class="btn btn-primary" @click="openNew()">
          <AppIcon name="plus" :size="14" />
          新建任务
        </button>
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
      <div class="search-row">
        <label class="searchbox">
          <AppIcon name="search" :size="15" />
          <input
            v-model="qInput"
            type="search"
            class="search-inp"
            placeholder="搜索任务名、#ID、源表 / 目标表、目标库…"
            aria-label="搜索任务"
            autocomplete="off"
            spellcheck="false"
            @keydown.enter.prevent="commitSearch"
            @keydown.esc.prevent="clearSearch"
          />
          <button v-if="qInput" type="button" class="search-clear" aria-label="清空搜索" @click="clearSearch">
            <AppIcon name="close" :size="12" />
          </button>
        </label>
        <button v-if="dirty" type="button" class="btn btn-sm btn-ghost reset-btn" @click="resetFilters">
          重置筛选
        </button>
      </div>
      <div class="filter-grid">
        <label class="ff">
          <span class="ff-label">状态</span>
          <select v-model="filters.status" class="inp ff-inp" aria-label="按状态筛选">
            <option value="all">全部状态</option>
            <option value="enabled">已启用</option>
            <option value="disabled">未启用</option>
            <option value="failed">最近失败</option>
            <option value="running">运行中</option>
          </select>
        </label>
        <label class="ff">
          <span class="ff-label">数据源</span>
          <select v-model="filters.source" class="inp ff-inp" aria-label="按数据源筛选">
            <option value="all">全部数据源</option>
            <option v-for="s in sourceOptions" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </label>
        <label class="ff">
          <span class="ff-label">同步模式</span>
          <select v-model="filters.mode" class="inp ff-inp" aria-label="按同步模式筛选">
            <option value="all">全部模式</option>
            <option value="full">全量任务</option>
            <option value="slice">含按列切片</option>
          </select>
        </label>
        <label class="ff">
          <span class="ff-label">排序</span>
          <select v-model="filters.sort" class="inp ff-inp" aria-label="排序方式">
            <option value="default">默认顺序</option>
            <option value="name">按名称</option>
            <option value="tables">按表数（多 → 少）</option>
          </select>
        </label>
      </div>
      <div class="filter-foot">
        <span class="small muted" aria-live="polite">
          <template v-if="loading && !jobs.length">正在读取任务…</template>
          <template v-else-if="dirty">命中 {{ jview.matchedTasks }} 个任务 · 全部 {{ stats.tasks }} 个</template>
          <template v-else>共 {{ stats.tasks }} 个任务</template>
          <template v-if="dirty"> · 筛选条件已写入地址栏，可刷新 / 分享</template>
        </span>
      </div>
    </section>

    <!-- 加载失败 -->
    <section v-if="loadErr && !jobs.length" class="card state-card" role="alert">
      <div class="state-ico err"><AppIcon name="warning" :size="20" /></div>
      <div class="state-txt">
        <strong>任务列表读取失败</strong>
        <p>{{ loadErr }}</p>
      </div>
      <button type="button" class="btn btn-primary btn-sm" :disabled="loading" @click="load()">{{ loading ? '重试中…' : '重试' }}</button>
    </section>

    <!-- 列表 -->
    <section v-else ref="listRef" class="jobs-list" aria-label="同步任务列表">
      <div v-if="loadErr && jobs.length" class="inline-warn" role="alert">
        <AppIcon name="warning" :size="14" />
        <span>刷新失败：{{ loadErr }}（当前显示的是上一次的数据）</span>
        <button type="button" class="btn btn-sm btn-ghost" @click="refresh">重试</button>
      </div>

      <div v-if="loading && !jobs.length" class="card state-card" role="status">
        <span class="spin on big" aria-hidden="true" />
        <div class="state-txt"><strong>正在读取任务…</strong></div>
      </div>

      <div v-else-if="!jobs.length" class="card state-card empty-card">
        <div class="empty-ico"><AppIcon name="jobs" :size="26" /></div>
        <div class="state-txt">
          <strong>还没有同步任务</strong>
          <p>新建任务后选择源连接与表，平台会自动生成同步配置；也可以把几个已有任务收进「总任务」。</p>
        </div>
        <button type="button" class="btn btn-primary" @click="openNew()">
          <AppIcon name="plus" :size="14" />
          新建第一个任务
        </button>
      </div>

      <div v-else-if="!entries.length" class="card state-card empty-card">
        <div class="empty-ico"><AppIcon name="search" :size="24" /></div>
        <div class="state-txt">
          <strong>没有符合筛选条件的任务</strong>
          <p>试试换个关键词，或放宽状态 / 数据源 / 同步模式条件。</p>
        </div>
        <button type="button" class="btn btn-primary" @click="resetFilters">清除全部筛选</button>
      </div>

      <template v-else>
        <template v-for="e in pagedEntries" :key="e.kind === 'group' ? 'g' + e.group.job.id : 'j' + e.job.id">
          <!-- 总任务卡 -->
          <article v-if="e.kind === 'group'" class="gcard">
            <header class="ghead">
              <span class="gicon"><AppIcon name="modeling" :size="16" /></span>
              <div class="gname-wrap">
                <div class="gname">{{ e.group.job.name }}</div>
                <div class="gsub">
                  <span>总任务</span>
                  <span>·</span>
                  <span>{{ e.group.kids.length }} 个子任务</span>
                  <span>·</span>
                  <span>子任务仍各自按自己的调度运行</span>
                </div>
              </div>
              <span class="pill" :class="groupState(e.group.kids, lastState).cls" :title="'按子任务最近一次运行汇总'">
                <span class="dot" />{{ groupState(e.group.kids, lastState).text }}
              </span>
              <div class="ghead-acts">
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  :disabled="runningGroup === e.group.job.id || busyRun != null"
                  @click="runGroup(e.group.job)"
                >
                  {{ runningGroup === e.group.job.id ? '启动中…' : '运行全部' }}
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-ghost"
                  :disabled="busyToggle === e.group.job.id"
                  @click="toggleGroup(e.group.job)"
                >
                  {{ anyEnabled(e.group.job) ? '全部停用' : '全部启用' }}
                </button>
                <button type="button" class="btn btn-sm btn-ghost" @click="openGroup(e.group.job)">管理子任务</button>
                <button type="button" class="btn btn-sm btn-ghost gdanger" @click="removeGroup(e.group.job)">解散</button>
              </div>
            </header>
            <div class="gkids">
              <JobsRow
                v-for="k in e.group.kids"
                :key="k.id"
                :job="k"
                variant="group"
                :last-state="lastState[k.id] || ''"
                :upstream="upstreamCount[k.id] || 0"
                :busy-run-id="busyRun"
                :busy-toggle-id="busyToggle"
                :busy-ddl-id="busyDdl"
                :busy-cmp-id="busyCmp"
                @run="runNow"
                @toggle="toggleEnabled"
                @edit="openEdit"
                @copy="openCopy"
                @remove="removeJob"
              />
            </div>
          </article>

          <!-- 单独任务 -->
          <div v-else class="jobcard">
            <JobsRow
              :job="e.job"
              variant="loose"
              :last-state="lastState[e.job.id] || ''"
              :upstream="upstreamCount[e.job.id] || 0"
              :busy-run-id="busyRun"
              :busy-toggle-id="busyToggle"
              :busy-ddl-id="busyDdl"
              :busy-cmp-id="busyCmp"
              @run="runNow"
              @toggle="toggleEnabled"
              @ddl="showDdl"
              @compare="compare"
              @group="(j) => openGroup(undefined, j.id)"
              @copy="openCopy"
              @edit="openEdit"
              @remove="removeJob"
            />
          </div>
        </template>

        <!-- 分页 -->
        <div class="card pager" aria-label="分页">
          <div class="pager-info">
            第 {{ pageFrom }}–{{ pageTo }} 条 · 共 {{ entries.length }} 条
            <span class="pager-sub">（{{ stats.tasks }} 个任务 · {{ jview.groups.length }} 个总任务）</span>
          </div>
          <div class="pager-ctrl">
            <button type="button" class="btn btn-sm btn-ghost pager-arrow" :disabled="safePage <= 1" aria-label="上一页" @click="goPage(safePage - 1)">
              <AppIcon name="arrow-left" :size="13" />
              <span class="pager-arrow-txt">上一页</span>
            </button>
            <template v-for="(p, i) in pages" :key="typeof p === 'number' ? 'p' + p : 'e' + i">
              <span v-if="p === 'l' || p === 'r'" class="page-gap" aria-hidden="true">…</span>
              <button
                v-else
                type="button"
                class="page-num"
                :class="{ on: p === safePage }"
                :aria-current="p === safePage ? 'page' : undefined"
                :aria-label="`第 ${p} 页`"
                @click="goPage(p)"
              >
                {{ p }}
              </button>
            </template>
            <button type="button" class="btn btn-sm btn-ghost pager-arrow" :disabled="safePage >= totalPages" aria-label="下一页" @click="goPage(safePage + 1)">
              <span class="pager-arrow-txt">下一页</span>
              <AppIcon name="chevron-right" :size="13" />
            </button>
            <select v-model="filters.size" class="inp size-sel" aria-label="每页显示条数">
              <option v-for="s in PAGE_SIZES" :key="s" :value="s">{{ s }} 条/页</option>
            </select>
          </div>
        </div>
      </template>

      <!-- 变更队列 -->
      <article v-if="jview.chains.length" class="card chains">
        <header class="chains-head">
          <div class="chains-title">
            <span class="gicon"><AppIcon name="runs" :size="16" /></span>
            <div>
              <div class="gname">变更队列</div>
              <div class="gsub">扫变更字段拿单据号，再按单据号同步明细表；{{ jview.chains.length }} 条</div>
            </div>
          </div>
        </header>
        <div class="chain-list">
          <div v-for="c in jview.chains" :key="'c' + c.id" class="chain">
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
              <button type="button" class="btn btn-sm btn-primary" :disabled="busyChain === c.id" @click="runChain(c)">
                {{ busyChain === c.id ? '提交中…' : '立即跑一轮' }}
              </button>
              <button type="button" class="btn btn-sm btn-ghost" :disabled="busyChain === c.id" @click="toggleChain(c)">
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
            class="inp"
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
        <div v-if="!pickerCandidates.length" class="pick-empty">暂时没有可归入总任务的任务；先新建几个单独任务。</div>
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
          <button type="button" class="btn btn-primary" :disabled="pickerBusy" @click="savePicker">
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
  font-size: clamp(20px, 2.2vw, 26px);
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
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--muted);
  letter-spacing: 0.01em;
}
.ff-inp {
  width: 100%;
  min-width: 0;
  height: 36px;
  font-size: var(--fs-sm);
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
  height: 32px;
  padding: 0 8px;
  font-size: var(--fs-xs);
  border-radius: 999px;
  margin-left: 4px;
  width: auto;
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
  font-size: var(--fs-xs);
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
.fld .inp {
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
  font-size: 11px;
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
    font-size: 11px;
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
    min-width: 30px;
    height: 30px;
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
    font-size: 11px;
  }
}
</style>
