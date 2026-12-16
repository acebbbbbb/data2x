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
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { api, type MvTask, type MvView } from '../api'
import { toast, toastError } from '../lib/feedback'

const db = ref('SAPDATA')
const views = ref<MvView[]>([])
const at = ref('')
const loading = ref(false)
const err = ref('')
const busy = ref('')          // "name:action" 形式的行内忙碌标记
const actionErr = ref('')
let poll: number | undefined

const histOpen = ref(false)
const histName = ref('')
const histRows = ref<MvTask[]>([])
const histLoading = ref(false)
const histHours = ref(168)
const histErr = ref('')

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
]

/** 从 `EVERY 1 HOUR STARTS ...` 里读出分钟数，用于把下拉框回显成当前值 */
function everyMinutes(schedule: string): number {
  const m = /EVERY\s+(\d+)\s+(MINUTE|HOUR|DAY)/i.exec(schedule || '')
  if (!m) return 0
  const n = Number(m[1])
  const unit = m[2].toUpperCase()
  return unit === 'HOUR' ? n * 60 : unit === 'DAY' ? n * 1440 : n
}

async function load(quiet = false) {
  if (!quiet) loading.value = true
  err.value = ''
  try {
    const r = await api.mv.list(db.value)
    views.value = [...r.views].sort((a, b) => a.name.localeCompare(b.name))
    at.value = r.at
  } catch (e: any) {
    err.value = e?.message || String(e)
  } finally {
    loading.value = false
  }
}

async function act(v: MvView, kind: 'refresh' | 'pause' | 'resume', mode: 'auto' | 'complete' = 'auto') {
  busy.value = `${v.name}:${kind}`
  actionErr.value = ''
  try {
    if (kind === 'refresh') await api.mv.refresh(v.name, db.value, mode)
    else if (kind === 'pause') await api.mv.pause(v.name, db.value)
    else await api.mv.resume(v.name, db.value)
    toast(`${v.name}：${kind === 'refresh' ? '已提交刷新' : kind === 'pause' ? '已暂停' : '已恢复'}`)
    await load(true)
  } catch (e: any) {
    actionErr.value = `${v.name}：${e?.message || e}`
    toastError(e, `${v.name}：操作失败`)
  } finally {
    busy.value = ''
  }
}

async function changeSchedule(v: MvView, ev: Event) {
  const mins = Number((ev.target as HTMLSelectElement).value)
  if (!mins) return
  busy.value = `${v.name}:schedule`
  actionErr.value = ''
  try {
    const r = await api.mv.schedule(v.name, mins, db.value)
    toast(`${v.name}：调度改为 ${r.every}（Doris 原生，立即生效）`)
    await load(true)
  } catch (e: any) {
    actionErr.value = `${v.name}：${e?.message || e}`
    toastError(e, `${v.name}：改调度失败`)
    // 保存失败时把下拉框拨回后端当前值，避免界面显示一个并未生效的频率
    try { (ev.target as HTMLSelectElement).value = String(everyMinutes(v.schedule)) } catch { /* noop */ }
  } finally {
    busy.value = ''
  }
}

async function openHistory(v: MvView) {
  histOpen.value = true
  histName.value = v.name
  histRows.value = []
  await loadHistory()
}

async function loadHistory() {
  histLoading.value = true
  histErr.value = ''
  try {
    const r = await api.mv.tasks(histName.value, db.value, histHours.value, 100)
    histRows.value = r.items
  } catch (e: any) {
    histErr.value = e?.message || String(e)
    toastError(e, '历史读取失败')
  } finally {
    histLoading.value = false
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
    <div class="row wrap" style="gap: 10px; margin-bottom: 12px">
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
      <button class="btn" :disabled="loading" @click="load()">{{ loading ? '加载中…' : '刷新列表' }}</button>
    </div>

    <div v-if="err" class="banner err small" role="alert">{{ err }}</div>
    <div v-if="actionErr" class="banner err" role="alert" style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
      <span class="grow">{{ actionErr }}</span>
      <button type="button" class="btn btn-sm btn-ghost" @click="actionErr = ''">知道了</button>
    </div>

    <div class="kpis">
      <div class="card stat kpi">
        <div class="k">物化视图</div>
        <div class="v">{{ counts.total }}</div>
        <div class="d">Doris {{ db }}</div>
      </div>
      <div class="card stat kpi">
        <div class="k">运行中作业</div>
        <div class="v">{{ counts.running }}</div>
        <div class="d">按调度自动刷新</div>
      </div>
      <div class="card stat kpi">
        <div class="k">已暂停</div>
        <div class="v" :class="{ danger: counts.paused > 0 }">{{ counts.paused }}</div>
        <div class="d">不会自动刷新</div>
      </div>
      <div class="card stat kpi">
        <div class="k">刷新异常</div>
        <div class="v" :class="{ danger: counts.bad > 0 }">{{ counts.bad }}</div>
        <div class="d">RefreshState ≠ SUCCESS</div>
      </div>
      <div class="card stat kpi">
        <div class="k">与基表同步</div>
        <div class="v">{{ counts.synced }}</div>
        <div class="d">SyncWithBaseTables = 1</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">视图列表</div>
        <div class="card-sub" v-if="at">快照 {{ fmtTime(at) }}</div>
      </div>
      <div v-if="!views.length && !loading" class="small muted">没有物化视图，或当前库名不对。</div>
      <div v-else class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>视图</th>
              <th>调度（Doris 原生）</th>
              <th>作业</th>
              <th>刷新</th>
              <th>同步</th>
              <th class="num">行数</th>
              <th>上次刷新</th>
              <th class="num">耗时</th>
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
                  :disabled="busy === `${v.name}:schedule`"
                  :aria-label="`${v.name} 的调度频率`"
                  @change="changeSchedule(v, $event)"
                >
                  <option v-if="!everyMinutes(v.schedule)" :value="0">手动触发</option>
                  <option v-for="p in PRESETS" :key="p.mins" :value="p.mins">{{ p.label }}</option>
                </select>
              </td>
              <td><span class="pill" :class="jobTone(v)"><span class="dot" />{{ v.job_status || '—' }}</span></td>
              <td><span class="pill" :class="toned(v)">{{ v.refresh_state || '—' }}</span></td>
              <td>
                <span class="pill" :class="v.in_sync ? 'ok' : 'idle'">{{ v.in_sync ? '已同步' : '待刷新' }}</span>
              </td>
              <td class="num mono">{{ fmtRows(v.rows) }}</td>
              <td class="small">{{ fmtTime(v.last_start) }}</td>
              <td class="num small">{{ fmtDur(v.last_duration_ms) }}</td>
              <td>
                <div class="row" style="gap: 6px; flex-wrap: nowrap">
                  <button
                    type="button"
                    class="btn btn-sm"
                    :disabled="busy === `${v.name}:refresh`"
                    @click="act(v, 'refresh')"
                  >
                    {{ busy === `${v.name}:refresh` ? '提交中' : '刷新' }}
                  </button>
                  <button
                    v-if="(v.job_status || '').toUpperCase() === 'PAUSED'"
                    type="button"
                    class="btn btn-sm"
                    :disabled="busy === `${v.name}:resume`"
                    @click="act(v, 'resume')"
                  >
                    恢复
                  </button>
                  <button
                    v-else
                    type="button"
                    class="btn btn-sm btn-ghost"
                    :disabled="busy === `${v.name}:pause`"
                    @click="act(v, 'pause')"
                  >
                    暂停
                  </button>
                  <button type="button" class="btn btn-sm btn-ghost" :aria-label="`查看 ${v.name} 的刷新历史`" @click="openHistory(v)">历史</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 刷新历史 -->
    <div v-if="histOpen" class="drawer card" role="dialog" aria-label="刷新历史">
      <div class="card-head">
        <div class="card-title mono grow">{{ histName }}</div>
        <select v-model.number="histHours" class="input input-sm" aria-label="历史时间范围" @change="loadHistory()">
          <option :value="24">近 24 小时</option>
          <option :value="72">近 3 天</option>
          <option :value="168">近 7 天</option>
          <option :value="720">近 30 天</option>
        </select>
        <button type="button" class="btn btn-sm" @click="histOpen = false">关闭</button>
      </div>
      <div v-if="histErr" class="banner err small" role="alert">历史读取失败：{{ histErr }}</div>
      <div v-if="histLoading" class="small muted">读取中…</div>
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
</template>

<style scoped>
.banner {
  padding: 9px 12px;
  border-radius: var(--r-md);
  background: rgba(47, 107, 255, .07);
  border: 1px solid rgba(47, 107, 255, .16);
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
.drawer { margin-top: 14px; }
@media (max-width: 1180px) {
  .kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 720px) {
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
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
.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.err-ink {
  color: var(--err-ink);
}
.small-wrap {
  max-height: calc(100vh - 260px);
  overflow: auto;
}
</style>
