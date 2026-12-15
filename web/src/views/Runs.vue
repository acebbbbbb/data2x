<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { fmtDur } from '../lib/format'
import { announce } from '../lib/live'
import { api, fmtNum, fmtTime, statusPill, type HistoryItem, type RunRow } from '../api'
import CompareSheet from '../components/CompareSheet.vue'

const rows = ref<RunRow[]>([])
const loading = ref(false)
const err = ref('')

// ---- 顶部概览：今天成功多少、失败多少、几点出的错、视图同步是否正常 ----
// 以前这里铺了 17 张物化视图卡片，占掉两屏，真正的运行记录被挤到看不到；
// 现在只留一行数字，明细全部交给下面的「同步历史」自己筛。
const viewStat = ref<{ ok: number; fail: number; slow?: HistoryItem }>({ ok: 0, fail: 0 })
async function loadViewStat() {
  const d = isoDay(new Date())
  try {
    const out = await api.runs.all(d, d, 'view', 300)
    const ok = out.items.filter(x => x.status === 'SUCCESS').length
    const fail = out.items.filter(x => x.status === 'FAILED').length
    let slow: HistoryItem | undefined
    for (const x of out.items) if (!slow || (x.ms || 0) > (slow.ms || 0)) slow = x
    viewStat.value = { ok, fail, slow: fail ? undefined : slow }
  } catch {
    /* Doris 连不上时不影响运行记录 */
  }
}

// ---- 同步历史：表同步 / 视图同步 / 变更队列，按时间段筛 ----
function isoDay(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function isoClock(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}
type Kind = 'all' | 'table' | 'view' | 'chain'
const histKind = ref<Kind>('all')
const histFrom = ref(isoDay(new Date(Date.now() - 6 * 86400000)))
const histTo = ref(isoDay(new Date()))
const hist = ref<HistoryItem[]>([])
const histBusy = ref(false)
const histLoaded = ref(false)
// 这个浏览器窗口打开之后，有表同步真的开始或结束过（轮询时发现 id/状态变了）。
// 同步历史只在三个时候重拉：进入页面、改筛选、以及这个信号为真——
// 定时轮询重拉会和顶部概览条互相拖慢，还会让滚动位置跳。
const syncBusy = ref(false)
const syncDirty = ref(false)

// 筛选条件写进 URL（kind/from/to）：刷新、收藏、把链接发给同事都能保住当前视图。
// 以前刷新一下就回到「全部 / 近 7 天」，翻到第几屏也白翻了。
const route = useRoute()
const router = useRouter()
{
  const q = route.query
  const kinds: Kind[] = ['all', 'table', 'view', 'chain']
  if (typeof q.kind === 'string' && kinds.includes(q.kind as Kind)) histKind.value = q.kind as Kind
  if (typeof q.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) histFrom.value = q.from
  if (typeof q.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) histTo.value = q.to
}
function syncUrl() {
  const q: Record<string, string> = {}
  for (const [k, v] of Object.entries(route.query)) if (typeof v === 'string') q[k] = v
  if (q.kind === histKind.value && q.from === histFrom.value && q.to === histTo.value) return
  q.kind = histKind.value
  q.from = histFrom.value
  q.to = histTo.value
  void router.replace({ query: q })
}

async function loadHist() {
  histBusy.value = true
  try {
    hist.value = (await api.runs.all(histFrom.value, histTo.value, histKind.value, 300)).items
    histLoaded.value = true
    err.value = ''
    syncUrl()
    // 筛选/查询是异步的，读屏用户需要一个"结果出来了"的提示
    announce(`同步历史：${hist.value.length} 条，${histKind.value === 'all' ? '全部类型' : histKind.value === 'table' ? '表同步' : histKind.value === 'view' ? '视图同步' : '变更队列'}`)
  } catch (e: any) {
    err.value = e.message
  } finally {
    histBusy.value = false
  }
}
/** 快捷区间：今天是哪一个自然日由这里算，后端缺省值与它保持一致 */
function quick(days: number) {
  histTo.value = isoDay(new Date())
  histFrom.value = isoDay(new Date(Date.now() - (days - 1) * 86400000))
  void loadHist()
}
const isToday = computed(() => histFrom.value === isoDay(new Date()) && histTo.value === isoDay(new Date()))
/** 当前生效的是不是某个快捷区间（1 / 7 / 30），用来点亮对应的胶囊 */
const quickOn = computed(() => {
  const today = isoDay(new Date())
  if (histTo.value !== today) return 0
  for (const d of [1, 7, 30]) {
    if (histFrom.value === isoDay(new Date(Date.now() - (d - 1) * 86400000))) return d
  }
  return 0
})

/** 从日期框换到快捷区间时，不要同时亮两个胶囊 */
function pickQuick(days: number) {
  quick(days)
}

function histTime(s?: string | null) {
  if (!s) return '—'
  return s.replace('T', ' ').replace(/\.\d+/, '').replace(/([+-]\d\d:\d\d|Z)$/, '')
}
function histClock(s?: string | null) {
  const t = histTime(s)
  return t.length >= 16 ? t.slice(5, 16) : t
}
/** 「开始」列只显示时分秒，日期由分组标题承担，避免每行重复 11-27 */
function histTimeOnly(s?: string | null) {
  const t = histTime(s)
  return t.length >= 16 ? t.slice(11, 16) : t
}
/** 秒数 → 人话。同步历史与运行记录共用同一套写法，
    以前历史表写「13 分 45 秒」、下面运行表写「2m13s」，同一屏两种格式最显乱。
    紧凑写法留给表格列：138 → 2m18s，避免「2 分 18 秒」把列撑开换行。 */
function durText(sec: number) {
  return fmtDur(sec)
}
/** 长耗时给一句人话解释，鼠标悬停可见 */
function durTitle(sec: number) {
  if (sec < 60) return sec + ' 秒'
  const m = Math.floor(sec / 60)
  if (m < 60) return m + ' 分 ' + (sec % 60) + ' 秒'
  return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分'
}
function histDur(h: HistoryItem) {
  const sec = histDurSec(h)
  return sec < 0 ? '—' : durText(sec)
}
function histDurSec(h: HistoryItem) {
  if (h.kind === 'view' && h.ms) return Math.round(h.ms / 1000)
  if (!h.finished_at) return -1
  const a = Date.parse(h.started_at.replace(' ', 'T'))
  const b = Date.parse(h.finished_at.replace(' ', 'T'))
  if (isNaN(a) || isNaN(b) || b < a) return -1
  return Math.round((b - a) / 1000)
}
function histStatus(h: HistoryItem) {
  const t = statusPill(h.status)
  // 中文里「成功」比 SUCCESS 好认，但表同步的接口返回的是英文枚举
  const cn: Record<string, string> = {
    SUCCESS: '成功', SUCCEEDED: '成功', FAILED: '失败', RUNNING: '运行中',
    PENDING: '排队', STOPPED: '已停止', PARTIAL: '部分成功', SKIPPED: '已跳过',
  }
  return { cls: t.cls, text: cn[h.status] || t.text }
}
/** 视图行要显示「刷了多少行」，但 tasks() 里没有行数 —— 这里只说耗时与结果 */
function histNote(h: HistoryItem) {
  if (h.kind === 'chain') return h.window ? `${h.total} 单 · ${h.window}` : `${h.total} 单`
  if (h.kind === 'table') return h.total ? `${h.ok}/${h.total} 表成功` : ''
  return ''
}
/** 只有表同步能点进运行明细；变更队列点进去看的是它触发的那次运行 */
function histOpen(h: HistoryItem) {
  if (h.kind === 'table') open({ id: h.id } as RunRow)
  else if (h.kind === 'chain' && h.job_id) open({ id: h.job_id } as RunRow)
}

const counts = computed(() => {
  const c = { table: 0, view: 0, chain: 0 }
  for (const h of hist.value) c[h.kind]++
  return c
})

/** 按「日期 + 小时」分组：同一次同步触发的一批记录天然落在同一块里，
    比一条条平铺好读得多，也省掉了每行重复的日期。 */
type HistGroup = { key: string; label: string; hour: string; items: HistoryItem[] }
const histGroups = computed<HistGroup[]>(() => {
  const out: HistGroup[] = []
  const today = isoDay(new Date())
  const yest = isoDay(new Date(Date.now() - 86400000))
  for (const h of hist.value) {
    const t = histTime(h.started_at)
    const day = t.slice(0, 10)
    // 视图刷新是 Doris 自己按计划触发的，17 张会在同一分钟各跑一次；
    // 按小时分组会把 08:32–08:36 这一批切成「昨天 08:00」一块，看不出批次边界。
    // 所以视图按「日期」分，表同步与队列仍按「日期+小时」分。
    const slot = h.kind === 'view' ? day : day + ' ' + t.slice(11, 13)
    const dayLabel = day === today ? '今天' : day === yest ? '昨天' : day.slice(5)
    let g = out[out.length - 1]
    if (!g || g.key !== slot) {
      // 同一小时里可能同时有「表同步」和「变更队列」，只写 21:00 会出现两个一模一样的组头
      const kindLabel = h.kind === 'chain' ? '变更队列' : '表同步'
      g = {
        key: slot,
        label: dayLabel,
        hour: h.kind === 'view' ? '视图同步' : t.slice(11, 13) + ':00 · ' + kindLabel,
        items: [],
      }
      out.push(g)
    }
    g.items.push(h)
  }
  return out
})

/** 每条记录的「说明」列：给出能帮人判断的信息，而不是一个破折号 */
function histWhat(h: HistoryItem) {
  if (h.kind === 'chain') return h.window ? `${fmtNum(h.total)} 单 · ${h.window}` : `${fmtNum(h.total)} 单`
  if (h.kind === 'table') {
    if (h.status === 'FAILED' && h.message) return h.message
    if (h.total) return `${fmtNum(h.ok || 0)}/${fmtNum(h.total)} 表成功`
  }
  // 视图刷新没有行数与表数，能说的是「多久刷一次」——从名字推不出来，只能留空
  return ''
}
function fmtNum(n: number) {
  return (n || 0).toLocaleString('zh-CN')
}

// ---- 运行记录 ----
const detail = ref<any>(null)
const cmpRun = ref<RunRow | null>(null)
const detailRow = ref<RunRow | null>(null)
// 弹层开没开，必须是**独立**的一个开关。
// 之前只靠 detail 是否为 null 判断，关掉时把 detail 置空、detailRow 留着，
// 结果 2 秒后的轮询看到 detailRow 还在，又把 detail 拉回来 —— 弹层自己重新打开，
// 关一次开一次，永远关不掉。
const detailOpen = ref(false)
const tab = ref<'tables' | 'log'>('tables')
const busy = ref('')

const failedCount = computed(() =>
  detail.value ? detail.value.tables.filter((t: any) => t.status === 'FAILED' || t.status === 'STOPPED').length : 0,
)

// 轮询回来的数据如果和上一次「看得见的内容」完全一样，就不要替换数组：
// 换数组会让 Vue 重新 diff 整张表，长任务一批跑十几分钟时每 2 秒来一次，很浪费。
let lastSig = ''
function sigOf(list: RunRow[]) {
  return list.map(r => `${r.id}:${r.status}:${r.ok_tables}:${r.failed_tables}:${r.finished_at}`).join('|')
}
async function load() {
  loading.value = true
  try {
    const next = await api.runs.list(100)
    const sig = sigOf(next)
    if (sig !== lastSig) {
      // 有新的运行、或有运行换了状态 —— 同步历史该跟上
      const prev = new Map(rows.value.map(r => [r.id, r.status]))
      const changed = next.some(r => prev.get(r.id) !== r.status)
      if (changed) syncDirty.value = true
      rows.value = next
      lastSig = sig
    }
    err.value = ''
  } catch (e: any) {
    err.value = e.message
  } finally {
    loading.value = false
    // 每次拉完都重新决定要不要继续轮询（stop / 重跑之后状态会变）
    if (typeof maybePoll === 'function') maybePoll()
  }
}
// 有运行中的记录时每 3 秒自动刷新，全跑完就停。
let timer: ReturnType<typeof setTimeout> | null = null
let viewTimer: ReturnType<typeof setInterval> | null = null
let histTimer: ReturnType<typeof setInterval> | null = null
function maybePoll() {
  if (timer) { clearTimeout(timer); timer = null }
  if (rows.value.some(r => r.status === 'RUNNING')) timer = setTimeout(tick, 3000)
}
async function tick() {
  // 浏览器最小化 / 切到别的标签页时别再拉数据：
  // 页面看不见还在每 2 秒解析 JSON、重排表格，回来时反而更卡。
  if (document.visibilityState === 'hidden') { maybePoll(); return }
  await load()
  // 只在弹层真的开着时刷新它 —— 这就是那个「关了又自己打开」的根因
  if (detailOpen.value && detailRow.value) {
    const fresh = rows.value.find(x => x.id === detailRow.value!.id)
    if (fresh) detailRow.value = fresh
    try { detail.value = await api.runs.detail(detailRow.value.id) } catch { /* 忽略瞬时错误 */ }
  }
  maybePoll()
}
function onVisible() {
  if (document.visibilityState === 'visible') {
    maybePoll()
    void loadViewStat()
    // 切回来时补一次：离开期间很可能有同步跑完了
    if (syncDirty.value || syncBusy.value) { void loadHist(); void load() }
  }
}
onMounted(() => {
  void loadViewStat()
  void loadHist()
  load().then(maybePoll)
  document.addEventListener('visibilitychange', onVisible)
  // 视图同步统计是 Doris 自己在刷，跟运行记录无关，自己每分钟看一眼
  viewTimer = setInterval(() => {
    if (document.visibilityState === 'visible') void loadViewStat()
  }, 60000)
  // 同步历史跟着「有运行开始 / 结束」走：跑着时每 15 秒看一眼，跑完再补一次，
  // 空闲时不重拉（否则一个开着不管的页面每分钟都打三次接口，还让滚动位置乱跳）。
  histTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return
    const busyNow = rows.value.some(r => r.status === 'RUNNING')
    if (busyNow || syncDirty.value) {
      syncBusy.value = busyNow
      syncDirty.value = false
      void loadHist()
    } else if (syncBusy.value) {
      syncBusy.value = false
      void loadHist()
    }
  }, 15000)
})
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
  if (viewTimer) clearInterval(viewTimer)
  if (histTimer) clearInterval(histTimer)
  document.removeEventListener('visibilitychange', onVisible)
})

async function open(r: RunRow) {
  detailRow.value = r
  tab.value = 'tables'
  detailOpen.value = true
  try { detail.value = await api.runs.detail(r.id) } catch (e: any) { close(); alert(e.message) }
}
function close() {
  detailOpen.value = false
  detailRow.value = null
  detail.value = null
  tab.value = 'tables'
}
async function refreshDetail() {
  if (detailOpen.value && detailRow.value) {
    await load()
    const fresh = rows.value.find(x => x.id === detailRow.value!.id)
    if (fresh) detailRow.value = fresh
    try { detail.value = await api.runs.detail(detailRow.value!.id) } catch { /* ignore */ }
  }
}
async function stop(r: RunRow) {
  if (!confirm(`停止运行 #${r.id}？会同时终止正在执行的同步`)) return
  try { await api.runs.stop(r.id); await load(); if (detailRow.value) await open(detailRow.value) }
  catch (e: any) { alert(e.message) }
}
async function retryAll() {
  const r = detailRow.value
  if (!r) return
  if (!confirm(`重跑 #${r.id} 里失败/停止的 ${failedCount.value} 张表？会新建一次运行`)) return
  busy.value = 'retry'
  try {
    const res = await api.runs.retry(r.id)
    alert(`已新建运行 #${res.run_id}`)
    await refreshDetail()
  } catch (e: any) { alert(e.message) } finally { busy.value = '' }
}
async function retryOne(t: any) {
  busy.value = 'retry-' + t.id
  try {
    const res = await api.runs.retryTable(t.id)
    alert(`已新建运行 #${res.run_id}，只跑 ${t.target_table}`)
    await refreshDetail()
  } catch (e: any) { alert(e.message) } finally { busy.value = '' }
}
function dur(r: RunRow) {
  if (!r.finished_at) return '—'
  return durText(Math.max(0, Math.round((+new Date(r.finished_at) - +new Date(r.started_at)) / 1000)))
}

// 今日概览：直接从前 100 条运行里数，不再单独发请求
const today = computed(() => {
  const d = isoDay(new Date())
  const list = rows.value.filter(r => (r.started_at || '').slice(0, 10) === d)
  const fail = list.filter(r => r.status === 'FAILED').length
  const running = rows.value.filter(r => r.status === 'RUNNING').length
  const last = list[0]
  return {
    ok: list.length - fail,
    fail,
    running,
    last: last ? `${histClock(last.started_at)} · ${last.job_name}` : '还没有跑过',
  }
})
</script>

<template>
  <div class="col">
    <!-- 概览：一行说清「今天怎么样」 -->
    <section class="card">
      <div class="ovrow">
        <div class="ovitem">
          <span class="ovlabel">今日表同步</span>
          <span class="ovnum ok">{{ today.ok }}</span>
          <span class="ovsub">成功</span>
          <span class="ovnum" :class="today.fail ? 'err' : ''">{{ today.fail }}</span>
          <span class="ovsub">失败</span>
        </div>
        <div class="ovitem">
          <span class="ovlabel">正在运行</span>
          <span class="ovnum" :class="today.running ? 'run' : ''">{{ today.running }}</span>
        </div>
        <div class="ovitem">
          <span class="ovlabel">今日视图同步</span>
          <span class="ovnum ok">{{ viewStat.ok }}</span>
          <span class="ovsub">成功</span>
          <span class="ovnum" :class="viewStat.fail ? 'err' : ''">{{ viewStat.fail }}</span>
          <span class="ovsub">失败</span>
        </div>
        <div class="ovitem grow">
          <span class="ovlabel">最近一次</span>
          <span class="ovtext">{{ today.last }}</span>
        </div>
        <button class="btn btn-sm btn-ghost" :disabled="loading" @click="load">
          {{ loading ? '刷新中…' : '刷新' }}
        </button>
      </div>
    </section>

    <!-- 同步历史：三个标签页共用一条时间线，不再铺满卡的物化视图 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">同步历史</div>
          <div class="card-sub">
            表同步、视图同步、变更队列放在同一条时间线上；点一行看明细
            <span class="muted" v-if="histLoaded">
              （本段：表 {{ counts.table }} · 视图 {{ counts.view }} · 队列 {{ counts.chain }}）
            </span>
          </div>
        </div>
      </div>

      <div class="hbar">
        <div class="segmented">
          <button class="seg" :class="{ on: histKind === 'all' }" @click="histKind = 'all'; loadHist()">
            全部<span class="seg-n">{{ counts.table + counts.view + counts.chain }}</span>
          </button>
          <button class="seg" :class="{ on: histKind === 'table' }" @click="histKind = 'table'; loadHist()">
            表同步<span class="seg-n">{{ counts.table }}</span>
          </button>
          <button class="seg" :class="{ on: histKind === 'view' }" @click="histKind = 'view'; loadHist()">
            视图同步<span class="seg-n">{{ counts.view }}</span>
          </button>
          <button class="seg" :class="{ on: histKind === 'chain' }" @click="histKind = 'chain'; loadHist()">
            变更队列<span class="seg-n">{{ counts.chain }}</span>
          </button>
        </div>
        <div class="spacer" />
        <div class="rangeset">
          <button class="chip" :class="{ on: quickOn === 1 }" @click="pickQuick(1)">今天</button>
          <button class="chip" :class="{ on: quickOn === 7 }" @click="pickQuick(7)">近 7 天</button>
          <button class="chip" :class="{ on: quickOn === 30 }" @click="pickQuick(30)">近 30 天</button>
        </div>
        <div class="daterange">
          <input class="input date" type="date" v-model="histFrom" @change="loadHist" aria-label="起始日期" />
          <span class="arrow">→</span>
          <input class="input date" type="date" v-model="histTo" @change="loadHist" aria-label="结束日期" />
        </div>
        <button class="btn btn-sm btn-icon" :disabled="histBusy" :title="histBusy ? '查询中' : '重新查询'" @click="loadHist">
          <svg v-if="!histBusy" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" style="display:block">
            <path d="M20 12a8 8 0 1 1-2.34-5.66" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M20 4.5V10h-5.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span v-else>…</span>
        </button>
      </div>

      <!-- 按「日期 + 小时」分组：一次触发的一批记录落在同一块，日期只在组头出现一次 -->
      <div class="scroll" v-if="hist.length">
        <div class="hgroup" v-for="g in histGroups" :key="g.key">
          <div class="hgroup-h">
            <span class="hgroup-day">{{ g.label }}</span>
            <span class="hgroup-hour">{{ g.hour }}</span>
            <span class="hgroup-n">{{ g.items.length }} 条</span>
          </div>
          <div class="hrow" v-for="(h, i) in g.items" :key="h.kind + '-' + h.id + '-' + i"
               :class="{ clickable: h.kind === 'table' || (h.kind === 'chain' && h.job_id) }"
               @click="histOpen(h)">
            <span class="ktype" :class="'k-' + h.kind">{{ h.kind === 'table' ? '表' : h.kind === 'view' ? '视图' : '队列' }}</span>
            <span class="hname" :title="h.name">{{ h.name || '—' }}</span>
            <span v-if="h.kind === 'chain' && h.job_name" class="hsub" :title="'触发任务：' + h.job_name">{{ h.job_name }}</span>
            <span class="hspacer" />
            <span class="hwhat" :title="h.message || histWhat(h)">{{ histWhat(h) }}</span>
            <span class="hstart">{{ histTimeOnly(h.started_at) }}</span>
            <span class="hdur" :title="durTitle(histDurSec(h))">{{ histDur(h) }}</span>
            <span class="pill pill-sm" :class="histStatus(h).cls"><span class="dot" />{{ histStatus(h).text }}</span>
          </div>
        </div>
      </div>
      <div v-else class="hwait">
        <div v-if="histBusy" class="small muted">查询中…</div>
        <template v-else>
          <div class="small">这个时间段里没有记录</div>
          <div class="tiny muted">
            先确认起止日期；再看是不是筛了单一类型（当前：
            {{ histKind === 'all' ? '全部' : histKind === 'table' ? '表同步' : histKind === 'view' ? '视图同步' : '变更队列' }}）
          </div>
        </template>
      </div>
    </section>

    <!-- 运行记录：每次调度 / 手动触发一行 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">运行记录</div>
          <div class="card-sub">每次调度 / 手动触发都会产生一条运行，点开可看每张表的明细与过程日志</div>
        </div>
        <div class="spacer" />
        <button class="btn btn-sm" @click="load" :disabled="loading">{{ loading ? '刷新中…' : '刷新' }}</button>
      </div>

      <div v-if="err" class="empty"><span class="pill err"><span class="dot" />{{ err }}</span></div>

      <table class="tbl" v-else-if="rows.length">
        <thead>
          <tr>
            <th>#</th><th>任务</th><th>状态</th><th>表（成功/失败/总数）</th><th>触发</th><th>开始</th><th>耗时</th><th></th>
          </tr>
        </thead>
        <tbody>
          <!-- v-memo：每次轮询都会换一个新数组，不 memo 的话 100 行 × ~18 个节点每次全量
               diff，实测单次 longtask 100–180ms（同步跑起来时更明显）。这里只拿真正影响这一行
               显示的几个字段做记忆键，没变化的行整棵子树跳过。 -->
          <tr
            v-for="r in rows"
            :key="r.id"
            v-memo="[r.id, r.job_name, r.status, r.ok_tables, r.failed_tables, r.total_tables, r.started_at, r.finished_at, r.message]"
            style="cursor:pointer"
            @click="open(r)"
          >
            <td class="num muted">{{ r.id }}</td>
            <td>
              <div>{{ r.job_name }}</div>
              <!-- 失败原因就写在列表里：以前只有「失败」两个字，得点进去才知道为什么 -->
              <div
                v-if="r.status !== 'SUCCEEDED' && r.message"
                class="small muted ell"
                style="max-width:340px"
                :title="r.message"
              >{{ r.message }}</div>
            </td>
            <td><span class="pill" :class="statusPill(r.status).cls"><span class="dot" />{{ statusPill(r.status).text }}</span></td>
            <td class="num">
              <span style="color:var(--ok-ink)">{{ r.ok_tables }}</span>
              <span class="muted"> / </span>
              <span style="color:var(--err-ink)">{{ r.failed_tables }}</span>
              <span class="muted"> / {{ r.total_tables }}</span>
            </td>
            <td class="muted small">{{ r.trigger === 'cron' ? '定时' : r.trigger === 'retry' ? '重跑' : '手动' }}</td>
            <td class="rstart">{{ r.started_at ? r.started_at.replace('T', ' ').slice(0, 16) : '—' }}</td>
            <td class="rdur">{{ dur(r) }}</td>
            <td style="text-align:right">
              <button v-if="r.status === 'RUNNING'" class="btn btn-sm btn-danger" @click.stop="stop(r)">停止</button>
              <button v-if="r.status !== 'RUNNING'" class="btn btn-sm btn-ghost" @click.stop="cmpRun = r">对账</button>
            </td>
          </tr>
        </tbody>
      </table>

      <div v-else class="empty">
        <div class="big">暂无运行记录</div>
        <div class="small">在「同步任务」里点“运行”，这里会实时出现</div>
      </div>
    </section>

    <div v-if="detailOpen && detail" class="overlay" v-sheet @click.self="close">
      <div class="sheet wide">
        <div class="sheet-head">
          <h2>运行 #{{ detail.run.id }} · {{ detailRow?.job_name }}</h2>
          <span class="pill" :class="statusPill(detail.run.status).cls"><span class="dot" />{{ statusPill(detail.run.status).text }}</span>
          <div class="spacer" />
          <button v-if="failedCount" class="btn btn-sm" :disabled="!!busy" @click="retryAll">重跑失败表（{{ failedCount }}）</button>
          <button v-if="detail.run.status === 'RUNNING'" class="btn btn-sm btn-danger" @click="stop(detailRow!)">停止</button>
          <button class="btn btn-ghost btn-sm" @click="close">关闭</button>
        </div>

        <div class="row wrap small muted" style="margin-bottom:10px; gap:16px">
          <span>开始 {{ fmtTime(detail.run.started_at) }}</span>
          <span>结束 {{ fmtTime(detail.run.finished_at) }}</span>
          <span>表：成功 {{ detail.run.ok_tables }} / 失败 {{ detail.run.failed_tables }} / 共 {{ detail.run.total_tables }}</span>
          <span>触发 {{ detail.run.trigger }}</span>
          <span v-if="detail.run.message" style="color:var(--err-ink)">{{ detail.run.message }}</span>
        </div>

        <div class="tabs">
          <button class="tab" :class="{ on: tab === 'tables' }" @click="tab = 'tables'">表明细 · {{ detail.tables.length }}</button>
          <button class="tab" :class="{ on: tab === 'log' }" @click="tab = 'log'">过程日志 · {{ detail.events?.length || 0 }}</button>
        </div>

        <div class="sheet-body">
        <table v-if="tab === 'tables'" class="tbl">
          <thead><tr><th>目标表</th><th>状态</th><th>写入行数</th><th>源/目标行数</th><th>说明</th><th></th></tr></thead>
          <tbody>
            <tr v-for="t in detail.tables" :key="t.id" v-memo="[t.status, t.row_count, t.finished_at, t.message]">
              <td class="hname">{{ t.target_table }}</td>
              <td><span class="pill" :class="statusPill(t.status).cls"><span class="dot" />{{ statusPill(t.status).text }}</span></td>
              <td class="num">{{ t.rows_written != null ? fmtNum(t.rows_written) : '—' }}</td>
              <td class="num small">
                <template v-if="t.src_rows != null || t.dst_rows != null">
                  <span :style="{ color: t.src_rows === t.dst_rows ? 'var(--ok-ink)' : 'var(--warn-ink)' }">
                    {{ fmtNum(t.src_rows) }} / {{ fmtNum(t.dst_rows) }}
                  </span>
                </template>
                <span v-else class="muted">—</span>
              </td>
              <td class="small muted" style="max-width:380px">{{ t.message || '' }}</td>
              <td style="text-align:right">
                <button
                  v-if="detail.run.status !== 'RUNNING' && (t.status === 'FAILED' || t.status === 'STOPPED')"
                  class="btn btn-sm"
                  :disabled="busy === 'retry-' + t.id"
                  @click="retryOne(t)"
                >重跑</button>
              </td>
            </tr>
          </tbody>
        </table>

        <div v-else class="log-box">
          <div v-for="(e, i) in detail.events" :key="i" class="log-row">
            <span class="log-ts mono">{{ (e.ts || '').slice(11, 19) }}</span>
            <span class="log-lv" :class="'lv-' + e.level">{{ e.level }}</span>
            <span class="log-tg mono" v-if="e.target">{{ e.target }}</span>
            <span class="log-msg">{{ e.message }}</span>
          </div>
          <div v-if="!detail.events?.length" class="small muted">这次运行没有过程日志（旧版本产生的记录）</div>
        </div>
        </div>
      </div>
    </div>
    <CompareSheet
      v-if="cmpRun"
      :job-id="cmpRun.job_id"
      :job-name="cmpRun.job_name"
      :run-id="cmpRun.id"
      @close="cmpRun = null"
    />
  </div>
</template>

<style scoped>
/* ---------- 概览条：一行数字，不占版面 ---------- */
.ovrow { display: flex; align-items: center; gap: 26px; flex-wrap: wrap; }
.ovitem { display: flex; align-items: baseline; gap: 7px; }
.ovitem.grow { flex: 1 1 220px; min-width: 0; }
.ovlabel { font-size: var(--fs-md); color: var(--ink-3); }
.ovnum { font-size: var(--fs-xl); font-weight: 640; font-variant-numeric: tabular-nums; color: var(--ink-1); letter-spacing: -0.02em; }
.ovnum.ok { color: var(--ok-ink); }
.ovnum.err { color: var(--err-ink); }
.ovnum.run { color: var(--run-ink); }
.ovsub { font-size: var(--fs-sm); color: var(--ink-3); margin-right: 6px; }
.ovtext { font-size: var(--fs-md); color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---------- 历史面板 ---------- */
.hbar {
  display: flex; align-items: center; gap: 10px 12px; flex-wrap: wrap;
  padding: 10px 0 12px; margin-bottom: 2px;
  border-bottom: 1px solid var(--line-soft, rgba(15, 23, 42, .08));
}
.date { height: 32px; font-size: var(--fs-md); padding: 0 10px; border-radius: var(--r-capsule); }
/* 快捷区间：一组独立的胶囊，跟类型分段控件视觉上分开，避免两个胶囊组连成一片 */
.rangeset { display: inline-flex; gap: 4px; margin-left: auto; }
.daterange { display: inline-flex; align-items: center; gap: 6px; }
.arrow { color: var(--ink-3); font-size: var(--fs-sm); }
.btn-icon { padding: 0; border-radius: var(--capsule); font-size: var(--fs-lg); line-height: 1; }
/* 分段控件：胶囊凹槽 + 浮起的高光块，和设计器里同一套材质 */
/* 快捷区间胶囊 */
.chip {
  border-radius: var(--r-capsule); border: 1px solid var(--line-soft, rgba(15, 23, 42, .1));
  background: rgba(255, 255, 255, .72); color: var(--ink-2);
  padding: 5px 13px; font: inherit; font-size: var(--fs-md); cursor: pointer;
  transition: background .18s, color .15s, box-shadow .18s, transform .12s;
}
.chip:hover { color: var(--ink-1); background: #fff; box-shadow: 0 2px 8px -4px rgba(15, 23, 42, .3); }
.chip:active { transform: scale(.985); box-shadow: inset 0 1px 3px rgba(15, 23, 42, .14); }
.chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.chip.on { color: #0a5bd0; border-color: rgba(10, 132, 255, .34); background: rgba(10, 132, 255, .1); }

.scroll { max-height: 560px; overflow: auto; border-radius: var(--r-md, 14px); }

/* ---------- 分组时间线 ---------- */
.hgroup {
  padding-top: 4px;
  /* 同步历史最多 300 行，一次全量布局会出 1 秒级 longtask；
     让屏幕外的批次跳过布局与绘制，高度先用估值占位，渲染过后自动记住真实高度。 */
  content-visibility: auto;
  contain-intrinsic-size: auto 220px;
}
.hgroup + .hgroup { margin-top: 2px; }
.hgroup-h {
  position: sticky; top: 0; z-index: 2;
  display: flex; align-items: baseline; gap: 8px;
  padding: 7px 10px 6px;
  background: linear-gradient(180deg, #fbfcfe, #f7f9fc);
  border-bottom: 1px solid var(--line-soft, rgba(15, 23, 42, .06));
  backdrop-filter: none;
}
.hgroup-day { font-size: var(--fs-sm); font-weight: 620; color: var(--ink-1); font-variant-numeric: tabular-nums; }
.hgroup-hour { font-size: var(--fs-sm); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.hgroup-n { font-size: var(--fs-sm); color: var(--ink-3); margin-left: auto; }

/* 一条记录 = 一行，没有竖线：靠斑马底色与悬停高亮分隔，比表格线干净 */
.hrow {
  display: grid;
  grid-template-columns: 40px minmax(120px, 1fr) minmax(0, 1.1fr) 42px 52px 74px;
  align-items: center; gap: 10px;
  padding: 8px 10px;
  border-radius: var(--r-xs);
  transition: background .15s var(--ease);
}
.hrow.clickable { cursor: pointer; }
.hrow.clickable:hover { background: rgba(10, 132, 255, .055); }
.hrow.clickable:active { background: rgba(10, 132, 255, .09); }
.hrow:focus-within { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (max-width: 820px) {
  .hrow { grid-template-columns: 40px minmax(90px, 1fr) 42px 52px 74px; }
  .hwhat, .hsub { display: none; }
}

.hname {
  font-size: var(--fs-md); color: var(--ink-1); letter-spacing: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  min-width: 0;
}
.hsub { font-size: var(--fs-sm); color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 200px; }
.hspacer { display: none; }
/* 说明列宽但不抢位：数字用 tabular 对齐，文字超长省略 —— 以前这里全是破折号，
   而真正有用的信息（表成功数、单据数）反而藏在悬停里 */
.hwhat {
  justify-self: end;
  font-size: var(--fs-md); color: var(--ink-3);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  max-width: 100%; min-width: 0;
}
.hstart, .hdur {
  font-size: var(--fs-md); color: var(--ink-2);
  font-variant-numeric: tabular-nums; white-space: nowrap;
  font-family: inherit; text-align: right;
}
.hrow .hstart { justify-self: end; }
.hrow .hdur { justify-self: end; }
.pill-sm { font-size: var(--fs-xs); padding: 1px 8px 1px 6px; }
.pill-sm .dot { width: 5px; height: 5px; }
/* 运行记录表跟同步历史用同一套：正文继承界面字体，时间/耗时 tabular 数字且不换行 */
.rstart { font-size: var(--fs-md); color: var(--ink-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
.rdur { font-size: var(--fs-md); color: var(--ink-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
/* 行内边距由全局 .tbl td 统一定义 */
.ktype {
  display: inline-block; font-size: var(--fs-xs); padding: 1px 8px; border-radius: var(--r-capsule);
  background: rgba(15, 23, 42, .06); color: var(--ink-2); font-weight: 560;
}
.ktype.k-view { background: rgba(10, 132, 255, .10); color: #0a6bd0; }
.ktype.k-chain { background: rgba(147, 51, 234, .10); color: #7c3aed; }
/* 分段控件里的小计数：让人一眼知道这一段有多少条，不用先点进去再看 */
.seg.on .seg-n { color: #0a6bd0; }
.ell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 460px; display: block; }
.hwait { display: grid; place-items: center; gap: 4px; padding: 34px 0 30px; text-align: center; }
.tiny { font-size: var(--fs-sm); }

/* 标签切换：和设计器里的分段控件同一套材质（凹槽 + 浮起的高光胶囊） */
.tabs {
  display: inline-flex; gap: 3px; padding: 3px; margin: 4px 0 12px;
  border-radius: var(--capsule, 999px);
  background: rgba(15, 23, 42, 0.055);
  border: 1px solid rgba(255, 255, 255, 0.7);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.07), inset 0 -1px 0 rgba(255, 255, 255, 0.6);
}
.tab {
  border: 0; background: transparent; color: var(--ink-2);
  border-radius: var(--r-capsule); padding: 5px 14px;
  font: inherit; font-size: var(--fs-md); cursor: pointer;
  transition: color 0.15s var(--ease), background 0.18s, box-shadow 0.18s;
}
.tab:hover { color: var(--ink); }
.tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.tab.on {
  color: var(--ink); font-weight: 600;
  background: linear-gradient(180deg, #fff, rgba(255, 255, 255, 0.82));
  box-shadow:
    inset 0 1px 0 #fff,
    inset 0 -1px 0 rgba(15, 23, 42, 0.04),
    0 2px 6px -3px rgba(15, 23, 42, 0.3);
}
/* 日志区是内容面（不是玻璃）：浅色代码底 + 发丝线，字色用 --code-ink 保证可读 */
.log-box {
  max-height: 460px; overflow: auto; border-radius: var(--r-md, 14px);
  background: var(--code-bg); border: 1px solid var(--line);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.04);
  padding: 10px 12px;
  font-family: var(--mono); font-size: var(--fs-md); line-height: 1.75; color: var(--code-ink);
}
.log-row { display: flex; gap: 10px; align-items: baseline; }
.log-ts { color: var(--muted); font-size: var(--fs-sm); flex: 0 0 auto; font-variant-numeric: tabular-nums; }
.log-lv {
  flex: 0 0 auto; font-size: var(--fs-xs); padding: 0 7px; border-radius: var(--r-capsule);
  background: rgba(15, 23, 42, 0.07); color: var(--ink-2);
}
.log-lv.lv-warn { color: var(--warn-ink); background: rgba(184, 117, 0, 0.12); }
.log-lv.lv-error { color: var(--err-ink); background: rgba(208, 59, 87, 0.12); }
.log-tg { color: var(--run-ink); flex: 0 0 auto; font-size: var(--fs-sm); }
.log-msg { color: var(--code-ink); word-break: break-word; }

@media (prefers-reduced-motion: reduce) {
  .seg, .chip, .tab, .hist tbody tr { transition: none; }
  .seg:active, .chip:active { transform: none; }
}
</style>