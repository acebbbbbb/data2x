<script setup lang="ts">
/**
 * 物化视图（v0.12.0）
 *
 * 之前 MV 的调度只存在于 Doris 里，DATA2X 只能「看状态」，改频率得登服务器手敲 SQL——
 * 这页把 Doris 的原生调度整个搬到界面上：
 *   GET  /api/mv                                  列表（含调度、作业状态、上次刷新、行数）
 *   POST /api/mv/{name}/refresh                   立刻刷新（auto / complete）
 *   POST /api/mv/{name}/pause | resume            暂停 / 恢复作业
 *   PUT  /api/mv/{name}/schedule   {every_minutes} 改调度（Doris: ALTER ... REFRESH AUTO ON SCHEDULE）
 *   GET  /api/mv/{name}/tasks?hours=&limit=        刷新历史（Doris tasks('type'='mv')）
 *
 * 调度源只有一个：Doris 自己。DATA2X 不跑 cron、不缓存「我以为是几点」，
 * 所以重启、换机器、多实例都不会让两边不一致。
 */
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { api, type MvTask, type MvView } from '../api'
import { toast, toastError } from '../lib/feedback'
import { useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'

const db = ref('SAPDATA')
const views = ref<MvView[]>([])
const at = ref('')
// 四态（FE-15）：首次挂载即 loading，避免首帧把空数组当成空态；失败时用 initialLoaded 区分
// 「真的没有 MV」和「还没成功拿到过数据」，KPI 在无数据时显示「—」而不是 0。
const loading = ref(true)
const initialLoaded = ref(false)
const loadedDb = ref('')
const err = ref('')
// FE-13：按 "name:action" 键控的忙碌 Set；同一 MV 的任意行内动作互斥，finally 只删自己的 key。
const busy = ref<Set<string>>(new Set())
const resumeAllBusy = ref(false)
const actionErr = ref('')
let poll: number | undefined
let loadGeneration = 0

const histOpen = ref(false)
const histName = ref('')
const histRows = ref<MvTask[]>([])
const histLoading = ref(false)
const histHours = ref(168)
const histErr = ref('')
let histGeneration = 0

/* ── 物化视图作业设置（Phase MV-settings）：Doris 可在线 ALTER 的功能参数 ── */
const setOpen = ref(false)
const setName = ref('')
const setView = ref<MvView | null>(null)
const setErr = ref('')
const setSaving = ref(false)
const setRefreshing = ref(false)
const setRefreshMode = ref<'auto' | 'complete'>('auto')
const setForm = ref({
  refresh_method: 'AUTO' as 'AUTO' | 'COMPLETE',
  every_minutes: 60,
  refresh_partition_num: 1,
  grace_period: 0,
  use_for_rewrite: true,
})

/* ---------- 设置弹窗离开守卫（FE-04）：脏确认 + 保存/刷新中禁止关闭 + 失败错误聚焦 ---------- */
const setErrEl = ref<HTMLElement | null>(null)
const setSnap = useFormSnapshot(() => ({ ...setForm.value, refreshMode: setRefreshMode.value }))
const { requestClose: requestCloseSettings, closingBlocked: settingsBlocked } = useFormDialogGuard({
  open: () => setOpen.value,
  busy: () => setSaving.value || setRefreshing.value,
  isDirty: () => setSnap.isDirty(),
  label: () => `物化视图设置（${setName.value || setView.value?.name || ''}）`,
  onClose: () => {
    setOpen.value = false
    setErr.value = ''
    setSnap.capture()
  },
})
function focusSetErr() {
  void nextTick(() => setErrEl.value?.focus())
}

const counts = computed(() => {
  const c = { total: views.value.length, running: 0, paused: 0, bad: 0, synced: 0 }
  for (const v of views.value) {
    if ((v.job_status || '').toUpperCase() === 'PAUSED') c.paused++
    else c.running++
    if ((v.refresh_state || '').toUpperCase() !== 'SUCCESS') c.bad++
    if (v.in_sync) c.synced++
  }
  return c
})

const PRESETS = [
  { label: '5 分钟', mins: 5 },
  { label: '15 分钟', mins: 15 },
  { label: '30 分钟', mins: 30 },
  { label: '1 小时', mins: 60 },
  { label: '2 小时', mins: 120 },
  { label: '6 小时', mins: 360 },
  { label: '12 小时', mins: 720 },
  { label: '24 小时', mins: 1440 },
  { label: '3 天', mins: 4320 },
  { label: '7 天', mins: 10080 },
]

/** 从 `EVERY 1 HOUR STARTS ...` 里读出分钟数，用于把下拉框回显成当前值 */
function everyMinutes(schedule: string): number {
  const m = /EVERY\s+(\d+)\s+(MINUTE|HOUR|DAY)/i.exec(schedule || '')
  if (!m) return 0
  const n = Number(m[1])
  const unit = m[2].toUpperCase()
  return unit === 'HOUR' ? n * 60 : unit === 'DAY' ? n * 1440 : n
}

/** 当前分钟数不在快捷预设里（如 EVERY 45 MINUTE / EVERY 2 DAY）：下拉需要动态补一个可见 option（FE-20）。 */
function isCustomEvery(mins: number): boolean {
  return Number.isFinite(mins) && mins > 0 && !PRESETS.some(p => p.mins === mins)
}

function busyKey(name: string, kind: string): string {
  return `${name}:${kind}`
}
/** 同一 MV 的任一动作在途（或正在批量恢复）时，该行所有写动作与调度下拉都互斥。 */
function mvBusy(name: string): boolean {
  for (const k of busy.value) {
    if (k === name || k.startsWith(`${name}:`)) return true
  }
  return false
}
const hasKpiData = computed(() => initialLoaded.value || views.value.length > 0)
function kpi(v: number): number | string {
  return hasKpiData.value ? v : '—'
}
function errMsg(e: unknown, fallback = '未知错误'): string {
  if (e instanceof Error && e.message) return e.message
  if (typeof e === 'string' && e) return e
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return fallback
}

async function load(quiet = false) {
  const generation = ++loadGeneration
  const requestDb = db.value
  if (!quiet) loading.value = true
  err.value = ''
  try {
    const r = await api.mv.list(requestDb)
    if (generation !== loadGeneration) return
    views.value = [...r.views].sort((a, b) => a.name.localeCompare(b.name))
    at.value = r.at
    loadedDb.value = requestDb
    initialLoaded.value = true
  } catch (e) {
    if (generation !== loadGeneration) return
    err.value = errMsg(e)
  } finally {
    if (generation === loadGeneration) loading.value = false
  }
}

async function act(v: MvView, kind: 'refresh' | 'pause' | 'resume', mode: 'auto' | 'complete' = 'auto') {
  // FE-13：入口拦截。同一 MV 已有动作在途时直接忽略，避免连点「刷新 + 暂停」并发提交。
  if (mvBusy(v.name) || resumeAllBusy.value) return
  const key = busyKey(v.name, kind)
  busy.value.add(key)
  actionErr.value = ''
  try {
    if (kind === 'refresh') await api.mv.refresh(v.name, db.value, mode)
    else if (kind === 'pause') await api.mv.pause(v.name, db.value)
    else await api.mv.resume(v.name, db.value)
    toast(`${v.name}：${kind === 'refresh' ? '已提交刷新' : kind === 'pause' ? '已暂停' : '已恢复'}`)
    await load(true)
  } catch (e) {
    actionErr.value = `${v.name}：${errMsg(e)}`
    toastError(e, `${v.name}：操作失败`)
  } finally {
    busy.value.delete(key)
  }
}

async function changeSchedule(v: MvView, ev: Event) {
  const el = ev.target as HTMLSelectElement
  const mins = Number(el.value)
  if (!mins) return
  if (mvBusy(v.name) || resumeAllBusy.value) {
    // 该行正忙：下拉已先被 DOM 改了值，这里拨回后端当前值，避免显示一个没提交的成功假象。
    try { el.value = String(everyMinutes(v.schedule)) } catch { /* noop */ }
    return
  }
  const key = busyKey(v.name, 'schedule')
  busy.value.add(key)
  actionErr.value = ''
  try {
    const r = await api.mv.schedule(v.name, mins, db.value)
    toast(`${v.name}：调度改为 ${r.every}（Doris 原生，立即生效）`)
    await load(true)
  } catch (e) {
    actionErr.value = `${v.name}：${errMsg(e)}`
    toastError(e, `${v.name}：改调度失败`)
    // 保存失败时把下拉框拨回后端当前值，避免界面显示一个并未生效的频率
    try { el.value = String(everyMinutes(v.schedule)) } catch { /* noop */ }
  } finally {
    busy.value.delete(key)
  }
}

function partitionLabel(p?: string): string {
  if (p === 'FOLLOW_BASE_TABLE') return 'FOLLOW_BASE_TABLE · 跟随基表分区'
  if (p === 'SELF_MANAGE') return 'SELF_MANAGE · 单分区/自管理'
  return p || '—'
}

/** 表格列较窄，只显示短标签；原始枚举在 title 里，完整说明在「设置」弹层。 */
function partitionShort(p?: string): string {
  if (p === 'FOLLOW_BASE_TABLE') return '跟随基表分区'
  if (p === 'SELF_MANAGE') return '单分区/自管理'
  return p || '—'
}

function openSettings(v: MvView) {
  setErr.value = ''
  setName.value = v.name
  setView.value = v
  setRefreshMode.value = 'auto'
  const every = everyMinutes(v.schedule) || 60
  setForm.value = {
    refresh_method: (v.refresh_method || 'AUTO').toUpperCase() === 'COMPLETE' ? 'COMPLETE' : 'AUTO',
    every_minutes: every,
    refresh_partition_num: Number(v.refresh_partition_num ?? 1),
    grace_period: Number(v.grace_period ?? 0),
    use_for_rewrite: v.use_for_rewrite !== false,
  }
  setSnap.capture()
  setOpen.value = true
}

async function saveSettings() {
  const v = setView.value
  if (!v || setSaving.value) return
  setErr.value = ''
  const f = setForm.value
  if (!Number.isFinite(f.every_minutes) || f.every_minutes < 5 || f.every_minutes > 10080) {
    setErr.value = '调度频率必须在 5 分钟到 7 天之间'
    focusSetErr()
    return
  }
  if (!Number.isInteger(f.refresh_partition_num) || f.refresh_partition_num < 1 || f.refresh_partition_num > 64) {
    setErr.value = '单次刷新分区数必须是 1–64 的整数'
    focusSetErr()
    return
  }
  if (!Number.isFinite(f.grace_period) || f.grace_period < 0 || f.grace_period > 86400) {
    setErr.value = '查询改写宽限期必须在 0–86400 秒之间'
    focusSetErr()
    return
  }
  setSaving.value = true
  try {
    const r = await api.mv.settings(v.name, db.value, {
      refresh_method: f.refresh_method === 'COMPLETE' ? 'complete' : 'auto',
      every_minutes: Math.round(f.every_minutes),
      refresh_partition_num: Math.round(f.refresh_partition_num),
      grace_period: Math.round(f.grace_period),
      use_for_rewrite: f.use_for_rewrite,
    })
    const applied = r.applied && r.applied.length ? `已应用：${r.applied.join(' / ')}` : '无变化（已是当前值）'
    toast(`${v.name}：设置已保存（${applied}）`)
    setOpen.value = false
    setSnap.capture()
    await load(true)
  } catch (e) {
    setErr.value = errMsg(e)
    focusSetErr()
    toastError(e, `${v.name}：保存设置失败`)
  } finally {
    setSaving.value = false
  }
}

async function quickRefreshInSettings() {
  const v = setView.value
  if (!v || setRefreshing.value) return
  setErr.value = ''
  setRefreshing.value = true
  try {
    await api.mv.refresh(v.name, db.value, setRefreshMode.value)
    toast(`${v.name}：已提交 ${setRefreshMode.value === 'complete' ? '整表 COMPLETE' : '自动 AUTO'} 刷新`)
    await load(true)
    const fresh = views.value.find((x) => x.name === v.name)
    if (fresh) setView.value = fresh
  } catch (e) {
    setErr.value = errMsg(e)
    focusSetErr()
    toastError(e, `${v.name}：提交刷新失败`)
  } finally {
    setRefreshing.value = false
  }
}

/** 一键把当前所有 PAUSED 的物化视图作业恢复为 RUNNING（逐条 RESUME，避免并发压住 Doris jobs 表）。 */
async function resumeAllPaused() {
  const paused = views.value.filter((v) => (v.job_status || '').toUpperCase() === 'PAUSED')
  if (!paused.length || resumeAllBusy.value || busy.value.size) return
  resumeAllBusy.value = true
  actionErr.value = ''
  try {
    const ok: string[] = []
    const failed: string[] = []
    for (const v of paused) {
      try {
        await api.mv.resume(v.name, db.value)
        ok.push(v.name)
      } catch (e) {
        failed.push(`${v.name}：${errMsg(e)}`)
      }
    }
    if (failed.length) actionErr.value = `已恢复 ${ok.length} 个；失败 ${failed.length} 个：${failed.join('；')}`
    toast(`物化视图作业：已恢复 ${ok.length} 个${failed.length ? `，失败 ${failed.length} 个` : ''}`)
    await load(true)
  } catch (e) {
    actionErr.value = errMsg(e)
    toastError(e, '批量恢复失败')
  } finally {
    resumeAllBusy.value = false
  }
}

async function openHistory(v: MvView) {
  histOpen.value = true
  histName.value = v.name
  histRows.value = []
  await loadHistory()
}

async function loadHistory() {
 // FE-13：每次请求快照 (histName, db, histHours) + 单调 seq。旧响应既不写 histRows/histErr，
  // 也不能在 finally 里把新请求仍处于 loading 的状态提前清掉。
  const generation = ++histGeneration
  const snap = { name: histName.value, db: db.value, hours: histHours.value }
  const isCurrent = () =>
    generation === histGeneration &&
    histName.value === snap.name &&
    db.value === snap.db &&
    histHours.value === snap.hours
  histLoading.value = true
  histErr.value = ''
  try {
    const r = await api.mv.tasks(snap.name, snap.db, snap.hours, 100)
    if (!isCurrent()) return
    histRows.value = r.items || []
  } catch (e) {
    if (!isCurrent()) return
    histErr.value = errMsg(e)
    toastError(e, '历史读取失败')
  } finally {
    if (generation === histGeneration) histLoading.value = false
  }
}

function toned(v: MvView): string {
  // 只看「刷新是否成功 / 状态是否正常」；in_sync=0 在小时级刷新下是常态
  // （两次刷新之间基表一直在变），不能当异常。
  if ((v.refresh_state || '').toUpperCase() !== 'SUCCESS' || (v.state || '').toUpperCase() !== 'NORMAL') return 'err'
  return 'ok'
}
function jobTone(v: MvView): string {
  return (v.job_status || '').toUpperCase() === 'PAUSED' ? 'idle' : 'run'
}
function fmtRows(n: number): string {
  if (n < 0) return '—'
  return n.toLocaleString('zh-CN')
}
function fmtDur(ms: number): string {
  if (!ms) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} 分 ${s % 60} 秒` : `${Math.floor(m / 60)} 时 ${m % 60} 分`
}
function fmtTime(t: string): string {
  if (!t) return '—'
  return t.length >= 19 ? t.slice(5, 19).replace('T', ' ') : t
}
function modeLabel(m: string): string {
  const u = (m || '').toUpperCase()
  if (u === 'PARTIAL') return '分区增量'
  if (u === 'COMPLETE') return '整表重算'
  if (u === 'NOT_REFRESH') return '无需刷新'
  return m || '—'
}

onMounted(() => {
  load()
  // 30 秒轮询，刷新状态由后端做 20 秒快照缓存，不会把 Doris 打穿
  poll = window.setInterval(() => load(true), 30_000)
})
onUnmounted(() => {
  if (poll) window.clearInterval(poll)
})
</script>

<template>
  <div class="page mv-page">
    <div class="row wrap mv-head" style="gap: 10px; margin-bottom: 12px">
      <div class="grow">
        <h2 class="page-title" style="margin: 0">Doris 物化视图作业</h2>
        <div class="small muted" style="margin-top: 4px">
          调度、刷新、暂停全部直接作用于 Doris 的原生作业（<code>ALTER MATERIALIZED VIEW … ON SCHEDULE</code>），
          这里看到的计划就是 Doris 真正会执行的计划；刷新历史来自 <code>tasks('type'='mv')</code>。
        </div>
      </div>
      <label class="small muted" style="display: flex; align-items: center; gap: 6px">
        库
        <input v-model.trim="db" class="input input-sm" style="width: 130px" @change="load()" />
      </label>
      <button
        v-if="counts.paused > 0"
        type="button"
        class="btn btn-primary"
        :disabled="resumeAllBusy"
        @click="resumeAllPaused()"
      >
        {{ resumeAllBusy ? '恢复中…' : `全部恢复（${counts.paused}）` }}
      </button>
      <button class="btn" :disabled="loading" @click="load()">{{ loading ? '加载中…' : '刷新列表' }}</button>
    </div>

    <div v-if="err" class="banner err small" role="alert">
      <div class="banner-row">
        <span class="pill err"><span class="dot" />加载失败</span>
        <p class="error-detail">{{ err }}{{ views.length ? `（以下为上次成功加载的数据${loadedDb && loadedDb !== db ? `，来自库 ${loadedDb}` : ''}）` : '' }}</p>
        <button type="button" class="btn btn-sm" :disabled="loading" @click="load()">{{ loading ? '重试中…' : '重试' }}</button>
      </div>
    </div>
    <div v-if="actionErr" class="banner err" role="alert" style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
      <span class="grow">{{ actionErr }}</span>
      <button type="button" class="btn btn-sm btn-ghost" @click="actionErr = ''">知道了</button>
    </div>

    <div class="kpis">
      <div class="card stat kpi">
        <div class="k">物化视图</div>
        <div class="v">{{ kpi(counts.total) }}</div>
        <div class="d">Doris {{ db }}</div>
      </div>
      <div class="card stat kpi">
        <div class="k">运行中作业</div>
        <div class="v">{{ kpi(counts.running) }}</div>
        <div class="d">按调度自动刷新</div>
      </div>
      <div class="card stat kpi">
        <div class="k">已暂停</div>
        <div class="v" :class="{ danger: hasKpiData && counts.paused > 0 }">{{ kpi(counts.paused) }}</div>
        <div class="d">不会自动刷新</div>
      </div>
      <div class="card stat kpi">
        <div class="k">刷新异常</div>
        <div class="v" :class="{ danger: hasKpiData && counts.bad > 0 }">{{ kpi(counts.bad) }}</div>
        <div class="d">RefreshState ≠ SUCCESS</div>
      </div>
      <div class="card stat kpi">
        <div class="k">与基表同步</div>
        <div class="v">{{ kpi(counts.synced) }}</div>
        <div class="d">SyncWithBaseTables = 1</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">视图列表</div>
        <div class="card-sub" v-if="at">快照 {{ fmtTime(at) }}</div>
      </div>
      <div v-if="loading && !initialLoaded" class="empty small" role="status">正在加载物化视图…</div>
      <div v-else-if="err && !views.length" class="empty" role="alert">
        <div class="big">物化视图列表读取失败</div>
        <p class="error-detail small">{{ err }}</p>
        <button type="button" class="btn btn-sm" :disabled="loading" @click="load()">{{ loading ? '重试中…' : '重试' }}</button>
      </div>
      <div v-else-if="!views.length" class="empty small">没有物化视图，或当前库名不对。</div>
      <div v-else class="tbl-wrap">
        <table class="tbl mv-tbl">
          <thead>
            <tr>
              <th>视图</th>
              <th>调度（Doris 原生）</th>
              <th>状态</th>
              <th class="num">行数</th>
              <th>上次刷新 / 耗时</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="v in views" :key="v.name">
              <td>
                <div class="mono">{{ v.name }}</div>
                <div v-if="v.error" class="small err-ink" :title="v.error">
                  {{ v.error.slice(0, 60) }}{{ v.error.length > 60 ? '…' : '' }}
                </div>
              </td>
              <td>
                <select
                  class="input input-sm"
                  :value="everyMinutes(v.schedule)"
                  :disabled="mvBusy(v.name) || resumeAllBusy"
                  :aria-label="`${v.name} 的调度频率`"
                  @change="changeSchedule(v, $event)"
                >
                  <option v-if="!everyMinutes(v.schedule)" :value="0">手动触发</option>
                  <option v-if="isCustomEvery(everyMinutes(v.schedule))" :value="everyMinutes(v.schedule)">当前：每 {{ everyMinutes(v.schedule) }} 分钟</option>
                  <option v-for="p in PRESETS" :key="p.mins" :value="p.mins">{{ p.label }}</option>
                </select>
                <div class="schedule-meta" :title="`${v.refresh_method || 'AUTO'} · ${v.partition_type || ''}`">
                  {{ (v.refresh_method || 'AUTO').toUpperCase() }} · {{ partitionShort(v.partition_type) }}
                </div>
              </td>
              <td>
                <div class="mv-status">
                  <span class="pill" :class="jobTone(v)"><span class="dot" />{{ v.job_status || '—' }}</span>
                  <span class="pill" :class="toned(v)">{{ v.refresh_state || '—' }}</span>
                  <span class="pill" :class="v.in_sync ? 'ok' : 'idle'">{{ v.in_sync ? '已同步' : '待刷新' }}</span>
                </div>
              </td>
              <td class="num mono">{{ fmtRows(v.rows) }}</td>
              <td class="small mv-last">
                <div>{{ fmtTime(v.last_start) }}</div>
                <div class="muted">{{ fmtDur(v.last_duration_ms) }}</div>
              </td>
              <td>
                <div class="mv-acts">
                  <button
                    type="button"
                    class="btn btn-sm"
                    :disabled="mvBusy(v.name) || resumeAllBusy"
                    @click="act(v, 'refresh')"
                  >
                    {{ busy.has(`${v.name}:refresh`) ? '提交中' : '刷新' }}
                  </button>
                  <button
                    v-if="(v.job_status || '').toUpperCase() === 'PAUSED'"
                    type="button"
                    class="btn btn-sm"
                    :disabled="mvBusy(v.name) || resumeAllBusy"
                    @click="act(v, 'resume')"
                  >
                    恢复
                  </button>
                  <button
                    v-else
                    type="button"
                    class="btn btn-sm btn-ghost"
                    :disabled="mvBusy(v.name) || resumeAllBusy"
                    @click="act(v, 'pause')"
                  >
                    暂停
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    :aria-label="`设置 ${v.name} 的作业参数`"
                    @click="openSettings(v)"
                  >
                    设置
                  </button>
                  <button type="button" class="btn btn-sm btn-ghost" :aria-label="`查看 ${v.name} 的刷新历史`" @click="openHistory(v)">历史</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 作业设置：只开放 Doris 可在线 ALTER 的功能参数；重建级参数只读展示。 -->
    <div v-if="setOpen && setView" class="overlay" v-sheet="requestCloseSettings" @click.self="requestCloseSettings">
      <form class="sheet mv-settings-sheet" aria-labelledby="mv-settings-title" novalidate @submit.prevent="saveSettings">
        <div class="sheet-head mv-settings-head">
          <div class="grow">
            <h2 id="mv-settings-title">物化视图作业设置</h2>
            <div class="sub mono">{{ setName }} · Doris {{ db }}</div>
          </div>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="settingsBlocked()" @click="requestCloseSettings">关闭</button>
        </div>
        <div class="sheet-body">
          <div v-if="setErr" ref="setErrEl" class="banner err small set-err" role="alert" tabindex="-1">{{ setErr }}</div>
          <div class="set-grid">
            <label class="set-field">
              <span>调度频率</span>
              <select v-model.number="setForm.every_minutes" class="input" aria-label="调度频率" :disabled="setSaving || setRefreshing">
                <option v-if="isCustomEvery(setForm.every_minutes)" :value="setForm.every_minutes">当前：每 {{ setForm.every_minutes }} 分钟</option>
                <option v-for="p in PRESETS" :key="p.mins" :value="p.mins">{{ p.label }}</option>
              </select>
              <small v-if="isCustomEvery(setForm.every_minutes)" class="custom-hint">当前为非预设频率：每 {{ setForm.every_minutes }} 分钟（保存时按该值提交）。</small>
              <small>保存后按 Doris 原行为重设 STARTS（从保存时刻起算）；改调度会把 PAUSED 作业恢复为 RUNNING。</small>
            </label>
            <label class="set-field">
              <span>刷新方式</span>
              <select v-model="setForm.refresh_method" class="input" aria-label="刷新方式" :disabled="setSaving || setRefreshing">
                <option value="AUTO">AUTO · 自动（按基表变化选择增量/全量）</option>
                <option value="COMPLETE">COMPLETE · 每次整表重算</option>
              </select>
              <small>AUTO 在分区条件满足时才走 PARTIAL；SELF_MANAGE 通常仍会整表刷新。改成 COMPLETE 会让分区 MV 退化为全量。</small>
            </label>
            <label class="set-field">
              <span>单次刷新分区数</span>
              <input v-model.number="setForm.refresh_partition_num" type="number" min="1" max="64" step="1" class="input" aria-label="单次刷新分区数" :disabled="setSaving || setRefreshing" />
              <small>Doris refresh_partition_num（1–64，默认 1）。只对 FOLLOW_BASE_TABLE 分区 MV 有意义；越大单次 INSERT 的分区越多、内存越高。</small>
            </label>
            <label class="set-field">
              <span>查询改写宽限期（秒）</span>
              <input v-model.number="setForm.grace_period" type="number" min="0" max="86400" step="1" class="input" aria-label="查询改写宽限期（秒）" :disabled="setSaving || setRefreshing" />
              <small>Doris grace_period（0–86400）：允许透明改写在基表刚变化后的宽限时间内继续使用物化视图；0 表示不使用宽限。</small>
            </label>
            <label class="set-check">
              <input type="checkbox" v-model="setForm.use_for_rewrite" :disabled="setSaving || setRefreshing" />
              <div>
                <span>允许参与 Doris 透明查询改写</span>
                <small>对应 use_for_rewrite；关闭后只用于直查，不再参与查询改写，不影响调度刷新。</small>
              </div>
            </label>
          </div>
          <div class="set-readonly">
            <div class="set-ro-title">Doris 当前配置（只读）</div>
            <div class="set-ro-grid">
              <div><span>分区策略</span><b>{{ partitionLabel(setView.partition_type) }}</b></div>
              <div><span>工作组</span><b class="mono">{{ setView.workload_group || '—' }}</b></div>
              <div><span>不确定函数</span><b>{{ setView.enable_nondeterministic_function ? '允许（true）' : '不允许（false）' }}</b></div>
              <div class="span2"><span>Doris RefreshInfo</span><code>{{ setView.refresh_info || '—' }}</code></div>
            </div>
            <p>
              分区策略、Query SQL、列定义与 INCREMENTAL 等属于重建级变更，Doris 不支持在线 ALTER；
              本页只读展示，<b>不会自动重建 MV</b>。需要调整这些参数时必须先重建物化视图。
            </p>
          </div>
          <div class="set-refresh">
            <div class="grow">
              <b>立即刷新</b>
              <small>手动触发一次（不改变上面的设置）</small>
            </div>
            <select v-model="setRefreshMode" class="input" aria-label="立即刷新方式" :disabled="setSaving || setRefreshing">
              <option value="auto">AUTO</option>
              <option value="complete">COMPLETE</option>
            </select>
            <button type="button" class="btn" :disabled="setRefreshing || setSaving" @click="quickRefreshInSettings">
              {{ setRefreshing ? '提交中…' : '立即刷新' }}
            </button>
          </div>
        </div>
        <div class="sheet-foot set-foot">
          <span class="small muted grow">保存会直接修改 Doris 原生物化视图作业；仅 admin 可操作。</span>
          <button type="button" class="btn btn-ghost" :disabled="settingsBlocked()" @click="requestCloseSettings">取消</button>
          <button type="submit" class="btn btn-primary" :disabled="setSaving || setRefreshing">
            {{ setSaving ? '保存中…' : '保存设置' }}
          </button>
        </div>
      </form>
    </div>

    <!-- 刷新历史：overlay + v-sheet（焦点捕获 / Esc / 焦点归还 / aria-modal 由指令统一提供）。
         之前是表格后面的行内 .drawer，在 900px 视口里 y=1278，点“历史”后什么都看不见。 -->
    <div v-if="histOpen" class="overlay" v-sheet @click.self="histOpen = false">
      <div class="sheet wide mv-history-sheet">
        <div class="sheet-head mv-history-head">
          <div class="grow">
            <h2>刷新历史</h2>
            <div class="sub mono">{{ histName }}</div>
          </div>
          <select v-model.number="histHours" class="input input-sm" aria-label="历史时间范围" @change="loadHistory()">
            <option :value="24">近 24 小时</option>
            <option :value="72">近 3 天</option>
            <option :value="168">近 7 天</option>
            <option :value="720">近 30 天</option>
          </select>
          <button type="button" class="btn btn-sm" @click="histOpen = false">关闭</button>
        </div>
        <div class="sheet-body">
          <div v-if="histErr" class="banner err small" role="alert">
            <div class="banner-row">
              <span class="pill err"><span class="dot" />历史读取失败</span>
              <p class="error-detail">{{ histErr }}{{ histRows.length ? '（以下为上次成功读取的记录）' : '' }}</p>
              <button type="button" class="btn btn-sm" :disabled="histLoading" @click="loadHistory()">{{ histLoading ? '重试中…' : '重试' }}</button>
            </div>
          </div>
          <div v-if="histLoading" class="small muted" role="status">读取中…</div>
          <div v-else-if="histErr && !histRows.length" class="small muted">历史读取失败，未显示任何记录。</div>
          <div v-else-if="!histRows.length" class="small muted">这段时间没有刷新记录。</div>
          <div v-else class="tbl-wrap small-wrap">
            <table class="tbl">
              <thead>
                <tr>
                  <th>开始</th>
                  <th>状态</th>
                  <th>方式</th>
                  <th class="num">耗时</th>
                  <th>分区</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in histRows" :key="t.task_id">
                  <td class="small">{{ fmtTime(t.start_time || t.create_time) }}</td>
                  <td>
                    <span class="pill" :class="t.status === 'SUCCESS' ? 'ok' : 'err'">{{ t.status }}</span>
                  </td>
                  <td class="small">{{ modeLabel(t.refresh_mode) }}</td>
                  <td class="num small">{{ fmtDur(t.duration_ms) }}</td>
                  <td class="small">
                    <span v-if="t.need_partitions && t.need_partitions !== '[]'" class="mono">
                      {{ t.need_partitions.slice(0, 40) }}
                    </span>
                    <span v-else class="muted">全表</span>
                    <div v-if="t.error" class="err-ink" :title="t.error">{{ t.error.slice(0, 80) }}</div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.banner {
  padding: 9px 12px;
  border-radius: var(--r-md);
  background: rgba(82, 111, 93, .07);
  border: 1px solid rgba(82, 111, 93, .16);
  color: var(--ink-2);
  margin-bottom: 10px;
}
.banner.err { background: rgba(192, 54, 44, .07); border-color: rgba(192, 54, 44, .22); color: var(--err-ink, #c0362c); }
/* 5 张 KPI 卡横排；窄屏两列，避免把页面横向撑开 */
.kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; margin-bottom: 14px; }
.kpi { padding: 14px 16px; min-width: 0; }
.kpi .v.danger { color: var(--err-ink, #c0362c); }
.tbl-wrap { overflow-x: auto; }
/* 表在卡片内；纵向滚动由外层 main.view 负责，表头不能吸到浮动顶栏下面 */
.tbl th { position: static; }
.mv-tbl { table-layout: fixed; }
.mv-tbl th:nth-child(1) { width: 22%; }
.mv-tbl th:nth-child(2) { width: 18%; }
.mv-tbl th:nth-child(3) { width: 18%; }
.mv-tbl th:nth-child(4) { width: 10%; }
.mv-tbl th:nth-child(5) { width: 11%; }
.mv-tbl th:nth-child(6) { width: 21%; }
.mv-tbl td { min-width: 0; overflow-wrap: anywhere; }
.mv-tbl .mono { font-size: 12.5px; }
.mv-tbl td.num { white-space: nowrap; overflow-wrap: normal; font-variant-numeric: tabular-nums; }
.mv-status { display: flex; flex-wrap: wrap; gap: 4px 5px; }
.mv-last { white-space: nowrap; line-height: 1.55; }
.mv-acts { display: flex; align-items: center; gap: 5px; flex-wrap: nowrap; }
.mv-acts .btn { padding-left: 9px; padding-right: 9px; white-space: nowrap; }
.mv-history-head { flex-wrap: wrap; row-gap: 8px; align-items: center; }
.mv-history-head .sub { margin-top: 2px; font-size: var(--fs-sm); color: var(--muted); overflow-wrap: anywhere; }
.mv-history-head .grow { flex: 1 1 220px; min-width: 0; }
/* .input 全站是 width:100%；在弹层标题行里要按内容宽（否则会把「关闭」挤到第三行）。 */
.mv-history-head .input-sm { width: 150px; flex: 0 0 150px; }
.mv-history-head .btn { flex: none; }
.mv-history-sheet .sheet-body { min-height: 120px; }
@media (max-width: 1180px) {
  .kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 720px) {
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  /* 390 下标题 + 说明与“库 / 刷新列表”并排会只剩 186px 宽：标题断成“Doris 物化视图作 / 业”，
     说明被压成 6 行。窄屏让标题区独占一行，库与刷新按钮落到下一行。 */
  .mv-head > .grow { flex: 1 1 100%; }
  .mv-head > label { flex: 1 1 auto; }
  .mv-head > .btn { margin-left: auto; }
  .mv-history-head .grow { flex: 1 1 100%; }
  .mv-history-head .input-sm { flex: 1 1 140px; width: auto; }
}
.input-sm {
  height: var(--ctl-h-sm);
  font-size: var(--fs-sm);
  padding: 0 10px;
  border-radius: var(--capsule);
  background: var(--surface-2, rgba(255, 255, 255, 0.9));
}
@media (max-width: 1024px) {
  .input-sm { height: 40px; }
}
/* FE-16：coarse 44px 规则必须写在 .input-sm 基础规则与 ≤1024 规则之后（同特异性靠后生效），
   否则 1366 触屏下会被 height: var(--ctl-h-sm) 覆盖成 28px。 */
@media (pointer: coarse), (max-width: 640px) {
  .input-sm { height: 44px; }
}
.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.err-ink {
  color: var(--err-ink);
}
.banner-row { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
.banner-row .btn { flex: none; }
.error-detail {
  margin: 0; flex: 1 1 240px; min-width: 0;
  overflow-wrap: anywhere; word-break: break-word; white-space: normal;
  line-height: 1.55; color: var(--err-ink);
}
.empty .error-detail { flex: 0 1 auto; max-width: min(760px, 100%); text-align: center; }
.custom-hint { color: var(--warn-ink, #8a5a00) !important; }
.set-err:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.small-wrap {
  max-height: calc(100vh - 260px);
  overflow: auto;
}
.schedule-meta {
  margin-top: 4px;
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.mv-settings-sheet {
  width: min(720px, 100%);
  max-height: calc(100dvh - 60px);
  display: flex;
  flex-direction: column;
}
.mv-settings-head { flex-wrap: wrap; row-gap: 8px; align-items: center; }
.mv-settings-head .sub { margin-top: 2px; font-size: var(--fs-sm); color: var(--muted); overflow-wrap: anywhere; }
.mv-settings-head .grow { flex: 1 1 220px; min-width: 0; }
.mv-settings-sheet .sheet-body { overflow: auto; padding-top: 14px; display: flex; flex-direction: column; gap: 14px; }
.set-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 16px; }
.set-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.set-field > span { font-size: 12px; font-weight: 600; color: var(--ink); }
.set-field .input { width: 100%; height: 38px; font-size: 12.5px; border-radius: var(--r-input, 11px); }
.set-field small { font-size: 10.5px; line-height: 1.55; color: var(--muted); }
.set-check {
  grid-column: 1 / -1;
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px 12px;
  border: 1px solid var(--line-soft);
  border-radius: 12px;
  background: var(--surface-2);
  cursor: pointer;
}
.set-check input { margin-top: 2px; width: 16px; height: 16px; accent-color: var(--accent); }
.set-check div { display: flex; flex-direction: column; gap: 3px; }
.set-check span { font-size: 12px; font-weight: 600; }
.set-check small { font-size: 10.5px; line-height: 1.5; color: var(--muted); }
.set-readonly { border: 1px solid var(--line-soft); border-radius: 14px; background: var(--surface-2); padding: 12px 14px; }
.set-ro-title { font-size: 11px; font-weight: 650; color: var(--muted); margin-bottom: 8px; letter-spacing: 0.02em; }
.set-ro-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 16px; }
.set-ro-grid > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.set-ro-grid .span2 { grid-column: 1 / -1; }
.set-ro-grid span { font-size: 10.5px; color: var(--muted); }
.set-ro-grid b { font-size: 11.5px; font-weight: 600; overflow-wrap: anywhere; }
.set-ro-grid code { font-size: 10.5px; line-height: 1.55; color: var(--ink-2); overflow-wrap: anywhere; white-space: pre-wrap; }
.set-readonly p { margin: 10px 0 0; padding-top: 8px; border-top: 1px solid var(--line-soft); font-size: 10.5px; line-height: 1.6; color: var(--muted); }
.set-refresh {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  border-top: 1px solid var(--line-soft);
  padding-top: 12px;
}
.set-refresh .grow { flex: 1 1 180px; display: flex; flex-direction: column; gap: 2px; }
.set-refresh b { font-size: 12px; }
.set-refresh small { color: var(--muted); font-size: 10.5px; }
.set-refresh .input { width: 130px; height: 34px; font-size: 12px; }
.set-foot { flex-wrap: wrap; gap: 8px; }
@media (max-width: 640px) {
  .set-grid { grid-template-columns: 1fr; }
  .set-check { grid-column: auto; }
  .set-ro-grid { grid-template-columns: 1fr; }
  .set-ro-grid .span2 { grid-column: auto; }
  .set-refresh .input { flex: 1 1 120px; width: auto; }
  .set-refresh .btn { flex: 1 1 100%; }
}
</style>
