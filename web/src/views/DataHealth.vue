<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  api,
  type Anomaly,
  type AnomalySummary,
  type HealthContract,
  type HealthObject,
  type HealthOverview,
  type HealthPoint,
  type ImpactResult,
} from '../api'
import { errText } from '../lib/runs'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import AppIcon from '../components/AppIcon.vue'
import DataHealthContractEditor from '../components/DataHealthContractEditor.vue'

/**
 * 数据健康。
 *
 * 根节点是一块普通内容（不再是 `.view`）：整页只有 Shell 的 main.view 在滚动，
 * 页面里没有写死高度 / 纵向 overflow，表格只在自身容器里横向滚动。
 * 四个分区（对象 / 异常 / 契约 / 影响）都用 v-show 保留，切走再回来输入与已加载数据都在；
 * 每个分区各自加载、各自报错重试，任何一个接口失败都不会把整页打空。
 */

type TabId = 'objects' | 'anomalies' | 'contracts' | 'impact'
type Busy = '' | 'seed' | 'scan' | 'sample'

const TAB_IDS: TabId[] = ['objects', 'anomalies', 'contracts', 'impact']
const tab = ref<TabId>('objects')

const busy = ref<Busy>('')
const actionErr = ref('')

/* ------------------------------ 健康总览 ------------------------------ */
const overview = ref<HealthOverview | null>(null)
const overviewLoading = ref(true)
const overviewErr = ref('')
let ovSeq = 0

const counts = computed(() => overview.value?.counts ?? { red: 0, yellow: 0, green: 0, mvs: 0, tables: 0 })

async function loadOverview(notify = false) {
  const seq = ++ovSeq
  overviewLoading.value = true
  overviewErr.value = ''
  try {
    const r = await api.datahealth.overview()
    if (seq !== ovSeq) return
    overview.value = r
  } catch (e) {
    if (seq !== ovSeq) return
    overviewErr.value = errText(e)
    if (notify) toastError(e, '加载健康总览失败')
  } finally {
    if (seq === ovSeq) overviewLoading.value = false
  }
}

/* ------------------------------ 巡检对象 ------------------------------ */
const items = ref<HealthObject[]>([])
const total = ref(0)
const kind = ref('')
const status = ref('')
const q = ref('')
let qTimer: number | undefined
const listLoading = ref(true)
const listLoaded = ref(false)
const listErr = ref('')
let listSeq = 0

const hasObjectFilter = computed(() => !!(q.value.trim() || kind.value || status.value))

async function loadObjects(notify = false) {
  const seq = ++listSeq
  listLoading.value = true
  listErr.value = ''
  try {
    const r = await api.datahealth.objects({
      kind: kind.value || undefined,
      status: status.value || undefined,
      q: q.value.trim() || undefined,
      limit: 300,
    })
    if (seq !== listSeq) return
    items.value = r.items
    total.value = r.total
    listLoaded.value = true
  } catch (e) {
    if (seq !== listSeq) return
    listErr.value = `巡检对象加载失败：${errText(e)}`
    if (notify) toastError(e, '加载巡检对象失败')
  } finally {
    if (seq === listSeq) listLoading.value = false
  }
}

function onQueryInput(e: Event) {
  q.value = (e.target as HTMLInputElement).value
  window.clearTimeout(qTimer)
  qTimer = window.setTimeout(() => {
    void loadObjects()
  }, 280)
}
function reloadObjects() {
  window.clearTimeout(qTimer)
  void loadObjects()
}
function runObjectSearchNow() {
  window.clearTimeout(qTimer)
  void loadObjects()
}
function clearObjectQuery() {
  q.value = ''
  window.clearTimeout(qTimer)
  void loadObjects()
}
function clearObjectFilters() {
  kind.value = ''
  status.value = ''
  q.value = ''
  window.clearTimeout(qTimer)
  void loadObjects()
}

function objKey(o: HealthObject) {
  return `${o.kind}:${o.conn_id}:${o.schema}.${o.tbl}`
}

/* ------------------------- 展开行：最近 24h 走势 ------------------------- */
const openKey = ref('')
const hist = ref<HealthPoint[]>([])
const histLoading = ref(false)
const histErr = ref('')
let histSeq = 0

const spark = computed(() => {
  const h = hist.value
  if (h.length < 2) return ''
  const vals = h.map((p) => Number(p.rows) || 0)
  const min = Math.min(...vals)
  const span = Math.max(...vals) - min || 1
  return vals
    .map((v, i) => {
      const x = ((i / (vals.length - 1)) * 100).toFixed(1)
      const y = (26 - ((v - min) / span) * 22).toFixed(1)
      return `${i === 0 ? 'M' : 'L'}${x},${y}`
    })
    .join(' ')
})

async function fetchHistory(o: HealthObject) {
  const seq = ++histSeq
  const k = objKey(o)
  histLoading.value = true
  histErr.value = ''
  try {
    const rows = await api.datahealth.history({
      kind: o.kind,
      conn_id: o.conn_id,
      schema: o.schema,
      tbl: o.tbl,
      hours: 24,
    })
    if (seq !== histSeq || openKey.value !== k) return
    hist.value = Array.isArray(rows) ? rows : []
  } catch (e) {
    if (seq !== histSeq || openKey.value !== k) return
    histErr.value = `走势读取失败：${errText(e)}`
  } finally {
    if (seq === histSeq) histLoading.value = false
  }
}

function toggleHistory(o: HealthObject) {
  const k = objKey(o)
  if (openKey.value === k) {
    openKey.value = ''
    return
  }
  openKey.value = k
  hist.value = []
  histErr.value = ''
  histLoading.value = true
  void fetchHistory(o)
}

/* ------------------------------ 异常检测 ------------------------------ */
const anomalies = ref<Anomaly[]>([])
const anoSummary = ref<AnomalySummary | null>(null)
const anoLoading = ref(false)
const anoLoaded = ref(false)
const anoErr = ref('')
const anoScanErr = ref('')
let anoSeq = 0

const anoChips = computed(() => {
  const s = anoSummary.value
  if (!s) return false
  return (
    Number(s.by_level?.error ?? 0) > 0 ||
    Number(s.by_level?.warn ?? 0) > 0 ||
    Object.keys(s.by_method ?? {}).length > 0
  )
})

async function loadAnomalies(notify = false) {
  const seq = ++anoSeq
  anoLoading.value = true
  anoErr.value = ''
  try {
    const [list, sum] = await Promise.all([
      api.anomalies.list({ hours: 72, limit: 100 }),
      api.anomalies.summary(72),
    ])
    if (seq !== anoSeq) return
    anomalies.value = list.items
    anoSummary.value = sum
    anoLoaded.value = true
  } catch (e) {
    if (seq !== anoSeq) return
    anoErr.value = `异常检测加载失败：${errText(e)}`
    if (notify) toastError(e, '加载异常检测失败')
  } finally {
    if (seq === anoSeq) anoLoading.value = false
  }
}

/* ------------------------------ 数据契约 ------------------------------ */
const contracts = ref<HealthContract[]>([])
const contractLoading = ref(false)
const contractsLoaded = ref(false)
const contractErr = ref('')
const contractActErr = ref('')
const removingId = ref<number | null>(null)
const editing = ref<HealthContract | null>(null)
let contractSeq = 0

async function loadContracts(notify = false) {
  const seq = ++contractSeq
  contractLoading.value = true
  contractErr.value = ''
  try {
    const list = await api.datahealth.contracts()
    if (seq !== contractSeq) return
    contracts.value = list
    contractsLoaded.value = true
  } catch (e) {
    if (seq !== contractSeq) return
    contractErr.value = `数据契约加载失败：${errText(e)}`
    if (notify) toastError(e, '加载数据契约失败')
  } finally {
    if (seq === contractSeq) contractLoading.value = false
  }
}

function isContractOff(c: HealthContract) {
  return c.enabled === false || (c.enabled as unknown) === 0
}
function lagLimit(secs: number | undefined | null) {
  return Number(secs) > 0 ? fmtDur(Number(secs)) : '不限制'
}

function newContract() {
  editing.value = {
    kind: 'table',
    conn_id: 0,
    schema: '',
    tbl: '',
    date_col: '',
    key_cols: '',
    max_lag_secs: 36 * 3600,
    row_delta_pct: 30,
    src_conn_id: 0,
    src_schema: '',
    src_tbl: '',
    enabled: true,
    note: '',
  }
}
function editContract(c: HealthContract) {
  editing.value = { ...c }
}

async function removeContract(c: HealthContract) {
  if (c.id === undefined || removingId.value !== null) return
  const id = c.id
  const ok = await confirmDialog({
    title: '删除数据契约',
    message: `将删除契约 ${c.schema}.${c.tbl}。删除后不再按这条契约的阈值告警，巡检对象本身不受影响。`,
    detail: c.note ? `备注：${c.note}` : undefined,
    confirmText: '删除契约',
    cancelText: '保留',
    danger: true,
  })
  if (!ok) return
  contractActErr.value = ''
  removingId.value = id
  try {
    await api.datahealth.removeContract(id)
    toast(`已删除契约 ${c.schema}.${c.tbl}`, 'success')
    await loadContracts(true)
  } catch (e) {
    contractActErr.value = `删除契约失败：${errText(e)}`
    toastError(e, '删除数据契约失败')
  } finally {
    removingId.value = null
  }
}

function onContractSaved(info: { created: boolean; label: string }) {
  editing.value = null
  toast(info.created ? `已创建契约 ${info.label}` : `已保存契约 ${info.label}`, 'success')
  void loadContracts(true)
}

/* ------------------------------ 变更影响 ------------------------------ */
const impactSchema = ref('SAPDATA')
const impactTable = ref('')
const impact = ref<ImpactResult | null>(null)
const impactErr = ref('')
const impactLoading = ref(false)
const impactSchemaEl = ref<HTMLInputElement | null>(null)
const impactTableEl = ref<HTMLInputElement | null>(null)

async function checkImpact() {
  if (impactLoading.value) return
  const schema = impactSchema.value.trim()
  const tbl = impactTable.value.trim()
  impactErr.value = ''
  if (!schema) {
    impactErr.value = '先填 schema，例如 SAPDATA'
    await nextTick()
    impactSchemaEl.value?.focus()
    return
  }
  if (!tbl) {
    impactErr.value = '先填表名，例如 VBAK'
    await nextTick()
    impactTableEl.value?.focus()
    return
  }
  impactLoading.value = true
  impact.value = null
  try {
    impact.value = await api.impact(schema, tbl)
  } catch (e) {
    impactErr.value = `查询变更影响失败：${errText(e)}`
    toastError(e, '查询变更影响失败')
  } finally {
    impactLoading.value = false
  }
}

/* ------------------------------ 顶层动作 ------------------------------ */
async function seedContracts() {
  if (busy.value) return
  busy.value = 'seed'
  actionErr.value = ''
  try {
    const r = await api.datahealth.seed()
    const created = Number(r?.created ?? 0)
    // 直接切到契约区再加载：不用 selectTab 是为了避免它和下面这次显式加载重复发请求。
    tab.value = 'contracts'
    if (created > 0) toast(`已按任务生成 ${created} 条契约，可在「数据契约」中调整阈值。`, 'success')
    else toast('所有任务目标表都已有契约，没有新增。', 'info')
    await loadContracts(true)
  } catch (e) {
    actionErr.value = `按任务生成契约失败：${errText(e)}`
    toastError(e, '按任务生成契约失败')
  } finally {
    busy.value = ''
  }
}

async function sampleNow() {
  if (busy.value) return
  busy.value = 'sample'
  actionErr.value = ''
  try {
    const r = await api.datahealth.sample()
    const sampled = Number(r?.sampled ?? 0)
    const alerts = Number(r?.alerts ?? 0)
    toast(`巡检完成：采样 ${sampled} 个对象，触发 ${alerts} 条告警。`, alerts > 0 ? 'warning' : 'success')
    // 巡检改变的是对象状态与总览；契约本身不变，异常列表等用户扫描时再拉。
    await Promise.all([loadOverview(true), loadObjects(true)])
  } catch (e) {
    actionErr.value = `巡检失败：${errText(e)}`
    toastError(e, '立即巡检失败')
  } finally {
    busy.value = ''
  }
}

async function scanAnomalies() {
  if (busy.value) return
  busy.value = 'scan'
  anoScanErr.value = ''
  try {
    const r = await api.anomalies.scan()
    const found = Number(r?.found ?? 0)
    toast(
      found > 0 ? `本轮发现 ${found} 条异常` : '本轮没有发现异常（窗口内序列正常）',
      found > 0 ? 'warning' : 'success',
    )
    await loadAnomalies(true)
  } catch (e) {
    anoScanErr.value = `异常扫描失败：${errText(e)}`
    toastError(e, '异常扫描失败')
  } finally {
    busy.value = ''
  }
}

/* ------------------------------ 分区切换 ------------------------------ */
function selectTab(id: TabId) {
  tab.value = id
  if (id === 'anomalies' && !anoLoaded.value && !anoLoading.value) void loadAnomalies()
  if (id === 'contracts' && !contractsLoaded.value && !contractLoading.value) void loadContracts()
}

function onTabKey(e: KeyboardEvent) {
  const idx = TAB_IDS.indexOf(tab.value)
  let next = -1
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % TAB_IDS.length
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + TAB_IDS.length) % TAB_IDS.length
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = TAB_IDS.length - 1
  if (next < 0 || next === idx) return
  e.preventDefault()
  const id = TAB_IDS[next] ?? 'objects'
  selectTab(id)
  void nextTick(() => document.getElementById(`dh-tab-${id}`)?.focus())
}

/* ------------------------------ 格式化 ------------------------------ */
function fmtInt(n: number | null | undefined) {
  if (n === null || n === undefined) return '—'
  const v = Number(n)
  if (!Number.isFinite(v)) return '—'
  return Math.round(v).toLocaleString('en-US')
}
function fmtDur(secs: number | null | undefined) {
  if (secs === null || secs === undefined) return '—'
  const s = Math.floor(Number(secs))
  if (!Number.isFinite(s) || s < 0) return '—'
  if (s < 60) return `${s} 秒`
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return h > 0 ? `${d} 天 ${h} 小时` : `${d} 天`
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`
  return `${m} 分钟`
}
function fmtAgo(secs: number | null | undefined) {
  if (secs === null || secs === undefined) return '还没跑过'
  const s = Number(secs)
  if (!Number.isFinite(s) || s < 0) return '还没跑过'
  return `${fmtDur(s)}前`
}
function fmtTime(ts: number | null | undefined) {
  if (!ts) return '—'
  const d = new Date(Number(ts) * 1000)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
function methodLabel(m: string) {
  return m === 'flatline' ? '停更' : m === 'mad' ? '突刺' : m === 'cusum' ? '漂移' : m
}
function metricLabel(m: string) {
  return m === 'rows' ? '行数' : m === 'freshness_secs' ? '新鲜度' : m
}
function riskCls(risk: string) {
  if (risk === 'critical') return 'err'
  if (risk === 'high') return 'warn'
  if (risk === 'medium') return 'run'
  return 'ok'
}

onMounted(() => {
  void loadOverview()
  void loadObjects()
})
onBeforeUnmount(() => {
  window.clearTimeout(qTimer)
})
</script>

<template>
  <div class="dh-page">
    <!-- 页头 -->
    <div class="dh-hero">
      <div class="dh-hero-text">
          <h2 class="dh-title">巡检总览与数据契约</h2>
        <p class="dh-hero-desc">
          每 15 分钟巡检一次：Doris 物化视图的刷新状态与新鲜度、同步目标表的行数 / 主键 / 滞后；越界按契约阈值告警。
        </p>
      </div>
      <div class="dh-actions">
        <button type="button" class="btn" :disabled="!!busy" :aria-busy="busy === 'seed'" @click="seedContracts">
          {{ busy === 'seed' ? '生成中…' : '按任务生成契约' }}
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="!!busy"
          :aria-busy="busy === 'sample'"
          @click="sampleNow"
        >
          {{ busy === 'sample' ? '巡检中…' : '立即巡检' }}
        </button>
      </div>
    </div>

    <!-- 顶层动作失败：留在页面上，不只是一闪而过的 toast -->
    <div v-if="actionErr" class="dh-alert err" role="alert">
      <AppIcon name="warning" :size="16" aria-hidden="true" />
      <span class="dh-alert-text">{{ actionErr }}</span>
      <button type="button" class="btn btn-sm" @click="actionErr = ''">关闭</button>
    </div>

    <!-- 总览失败：保住下方各分区，只让 KPI 区退化 + 可重试 -->
    <div v-if="overviewErr" class="dh-alert err" role="alert">
      <AppIcon name="warning" :size="16" aria-hidden="true" />
      <span class="dh-alert-text">
        健康总览加载失败：{{ overviewErr }}<template v-if="overview">（下面显示的是上一次成功读取的数据）</template>
      </span>
      <button type="button" class="btn btn-sm" :disabled="overviewLoading" @click="loadOverview(true)">
        {{ overviewLoading ? '重试中…' : '重试' }}
      </button>
    </div>

    <div v-if="overviewLoading && !overview" class="dh-loading dh-overview-loading" role="status">正在读取健康总览…</div>

    <!-- KPI -->
    <div class="dh-kpis" :aria-busy="overviewLoading">
      <div class="card stat kpi dh-kpi">
        <div class="k">异常</div>
        <div class="v" :class="{ danger: !!overview && counts.red > 0, mutedv: !overview }">
          {{ overview ? counts.red : '—' }}
        </div>
        <div class="d">需要立刻处理</div>
      </div>
      <div class="card stat kpi dh-kpi">
        <div class="k">注意</div>
        <div class="v" :class="{ mutedv: !overview }">{{ overview ? counts.yellow : '—' }}</div>
        <div class="d">滞后 / 波动，观察中</div>
      </div>
      <div class="card stat kpi dh-kpi">
        <div class="k">正常</div>
        <div class="v" :class="{ mutedv: !overview }">{{ overview ? counts.green : '—' }}</div>
        <div class="d">最近一轮全部达标</div>
      </div>
      <div class="card stat kpi dh-kpi">
        <div class="k">巡检对象</div>
        <div class="v" :class="{ mutedv: !overview }">{{ overview ? counts.mvs + counts.tables : '—' }}</div>
        <div class="d">{{ overview ? `${counts.mvs} 个 MV · ${counts.tables} 张表` : '物化视图 + 同步表' }}</div>
      </div>
      <div class="card stat kpi dh-kpi">
        <div class="k">最近巡检</div>
        <div
          class="v small-v"
          :class="{ mutedv: !overview }"
          :title="overview ? fmtAgo(overview.sampled_ago_secs) : '暂无巡检数据'"
        >
          {{ overview ? fmtAgo(overview.sampled_ago_secs) : '—' }}
        </div>
        <div class="d">{{ overview ? fmtTime(overview.sampled_at) : '等待巡检数据' }}</div>
      </div>
    </div>

    <!-- 分区 -->
    <div class="segmented dh-tabs" role="tablist" aria-label="数据健康分区">
      <button
        id="dh-tab-objects"
        type="button"
        class="seg"
        :class="{ on: tab === 'objects' }"
        role="tab"
        :aria-selected="tab === 'objects'"
        aria-controls="dh-panel-objects"
        :tabindex="tab === 'objects' ? 0 : -1"
        @click="selectTab('objects')"
        @keydown="onTabKey"
      >
        对象健康
        <span v-if="listLoaded && total > 0" class="dh-tab-n">{{ total }}</span>
      </button>
      <button
        id="dh-tab-anomalies"
        type="button"
        class="seg"
        :class="{ on: tab === 'anomalies' }"
        role="tab"
        :aria-selected="tab === 'anomalies'"
        aria-controls="dh-panel-anomalies"
        :tabindex="tab === 'anomalies' ? 0 : -1"
        @click="selectTab('anomalies')"
        @keydown="onTabKey"
      >
        异常检测
        <span v-if="anoLoaded && anomalies.length > 0" class="dh-tab-n">{{ anomalies.length }}</span>
      </button>
      <button
        id="dh-tab-contracts"
        type="button"
        class="seg"
        :class="{ on: tab === 'contracts' }"
        role="tab"
        :aria-selected="tab === 'contracts'"
        aria-controls="dh-panel-contracts"
        :tabindex="tab === 'contracts' ? 0 : -1"
        @click="selectTab('contracts')"
        @keydown="onTabKey"
      >
        数据契约
        <span v-if="contractsLoaded && contracts.length > 0" class="dh-tab-n">{{ contracts.length }}</span>
      </button>
      <button
        id="dh-tab-impact"
        type="button"
        class="seg"
        :class="{ on: tab === 'impact' }"
        role="tab"
        :aria-selected="tab === 'impact'"
        aria-controls="dh-panel-impact"
        :tabindex="tab === 'impact' ? 0 : -1"
        @click="selectTab('impact')"
        @keydown="onTabKey"
      >
        变更影响
      </button>
    </div>

    <!-- ============ 对象健康 ============ -->
    <section
      v-show="tab === 'objects'"
      id="dh-panel-objects"
      class="card dh-panel"
      role="tabpanel"
      aria-labelledby="dh-tab-objects"
    >
      <div class="dh-panel-head">
        <div class="dh-panel-heading">
          <h2 class="dh-panel-title">巡检对象</h2>
          <p class="dh-panel-sub">
            每 15 分钟采样一轮：物化视图看刷新状态与新鲜度，同步表看行数 / 主键 / 滞后。点「走势」看最近 24 小时。
          </p>
        </div>
      </div>

      <div class="dh-toolbar">
        <label class="dh-search">
          <AppIcon name="search" :size="15" class="dh-search-ico" aria-hidden="true" />
          <input
            type="text"
            class="input dh-search-input"
            :value="q"
            placeholder="搜索表名或 schema…"
            aria-label="搜索巡检对象（表名或 schema）"
            autocomplete="off"
            @input="onQueryInput"
            @keydown.enter.prevent="runObjectSearchNow"
          />
          <button v-if="q" type="button" class="dh-clear" aria-label="清除搜索" @click="clearObjectQuery">
            <AppIcon name="close" :size="12" aria-hidden="true" />
          </button>
        </label>
        <select v-model="kind" class="select dh-filter" aria-label="按类型筛选巡检对象" @change="reloadObjects">
          <option value="">全部类型</option>
          <option value="mv">物化视图</option>
          <option value="table">同步表</option>
        </select>
        <select v-model="status" class="select dh-filter" aria-label="按状态筛选巡检对象" @change="reloadObjects">
          <option value="">全部状态</option>
          <option value="red">异常</option>
          <option value="yellow">注意</option>
          <option value="green">正常</option>
        </select>
        <span class="dh-count" role="status" aria-live="polite">
          <template v-if="listLoaded">{{ items.length }} / {{ total }}</template>
          <template v-else-if="listLoading">加载中…</template>
          <span v-if="listLoaded && listLoading" class="dh-count-loading"> · 刷新中…</span>
        </span>
      </div>

      <div v-if="listErr" class="dh-alert err dh-inset" role="alert">
        <AppIcon name="warning" :size="16" aria-hidden="true" />
        <span class="dh-alert-text">
          {{ listErr }}<template v-if="listLoaded">（下面为上一次成功加载的结果）</template>
        </span>
        <button type="button" class="btn btn-sm" :disabled="listLoading" @click="loadObjects(true)">
          {{ listLoading ? '重试中…' : '重试' }}
        </button>
      </div>
      <div v-if="listLoading && !listLoaded" class="dh-loading dh-inset" role="status">正在读取巡检对象…</div>

      <template v-else-if="listLoaded">
        <div v-if="items.length" class="dh-tablewrap">
          <table class="tbl dh-tbl dh-objtbl">
            <thead>
              <tr>
                <th>对象</th>
                <th>状态</th>
                <th class="num">行数</th>
                <th class="num">新鲜度</th>
                <th>说明</th>
                <th class="dh-rowtail">走势</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="o in items" :key="objKey(o)">
                <tr class="dh-pickrow" :class="{ expanded: openKey === objKey(o) }" @click="toggleHistory(o)">
                  <td>
                    <div class="dh-tname mono">{{ o.tbl }}</div>
                    <div class="dh-rowmeta">{{ o.kind === 'mv' ? '物化视图' : '同步表' }} · {{ o.schema }}</div>
                  </td>
                  <td>
                    <span class="pill" :class="o.status === 'red' ? 'err' : o.status === 'yellow' ? 'warn' : 'ok'">
                      <span class="dot" />
                      {{ o.status === 'red' ? '异常' : o.status === 'yellow' ? '注意' : '正常' }}
                    </span>
                  </td>
                  <td class="num">{{ fmtInt(o.rows) }}</td>
                  <td class="num">{{ fmtDur(o.freshness_secs) }}</td>
                  <td class="small dh-detail">{{ o.detail || '—' }}</td>
                  <td class="dh-rowtail">
                    <button
                      type="button"
                      class="btn btn-sm btn-ghost dh-histbtn"
                      :aria-expanded="openKey === objKey(o)"
                      :aria-controls="openKey === objKey(o) ? 'dh-hist-row' : undefined"
                      :aria-label="
                        (openKey === objKey(o) ? '收起 ' : '查看 ') + o.schema + '.' + o.tbl + ' 最近 24 小时走势'
                      "
                      @click.stop="toggleHistory(o)"
                    >
                      {{ openKey === objKey(o) ? '收起' : '走势' }}
                      <AppIcon
                        name="chevron-down"
                        :size="13"
                        class="dh-histchev"
                        :class="{ flip: openKey === objKey(o) }"
                        aria-hidden="true"
                      />
                    </button>
                  </td>
                </tr>
                <tr v-if="openKey === objKey(o)" id="dh-hist-row" class="dh-histrow">
                  <td colspan="6">
                    <div class="dh-hist">
                      <div v-if="histLoading" class="dh-histstate" role="status">
                        <span class="dh-inline-spin" aria-hidden="true" />读取最近 24 小时样本…
                      </div>
                      <div v-else-if="histErr" class="dh-alert err" role="alert">
                        <AppIcon name="warning" :size="15" aria-hidden="true" />
                        <span class="dh-alert-text">{{ histErr }}</span>
                        <button type="button" class="btn btn-sm" @click="fetchHistory(o)">重试</button>
                      </div>
                      <div v-else-if="hist.length < 2" class="dh-histstate">
                        最近 24 小时只有 {{ hist.length }} 个样本，曲线上至少要 2 个点。巡检每 15 分钟一次，稍后再看。
                      </div>
                      <template v-else>
                        <svg
                          class="dh-spark"
                          viewBox="0 0 100 28"
                          preserveAspectRatio="none"
                          role="img"
                          :aria-label="
                            `最近 24 小时行数走势：${fmtInt(hist[0]?.rows)} 到 ${fmtInt(hist[hist.length - 1]?.rows)}，共 ${hist.length} 个样本`
                          "
                        >
                          <path
                            :d="spark"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.7"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            vector-effect="non-scaling-stroke"
                          />
                        </svg>
                        <div class="dh-hist-meta small muted">
                          24h 行数 {{ fmtInt(hist[0]?.rows) }} → {{ fmtInt(hist[hist.length - 1]?.rows) }} ·
                          {{ hist.length }} 个样本 · 最新 {{ fmtTime(hist[hist.length - 1]?.ts) }}
                        </div>
                      </template>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>

        <div v-else class="empty dh-empty">
          <template v-if="hasObjectFilter">
            <div class="big">当前筛选下没有巡检对象</div>
            <div class="small">换个关键词，或清空类型 / 状态筛选再看。</div>
            <button type="button" class="btn btn-sm" @click="clearObjectFilters">清除筛选</button>
          </template>
          <template v-else>
            <div class="big">还没有巡检数据</div>
            <div class="small">点「立即巡检」跑一轮；第一次会顺带为启用中的任务生成契约。</div>
            <button type="button" class="btn btn-primary" :disabled="!!busy" @click="sampleNow">
              {{ busy === 'sample' ? '巡检中…' : '立即巡检' }}
            </button>
          </template>
        </div>

        <div v-if="items.length && total > items.length" class="dh-footnote">
          仅显示前 {{ items.length }} 条，共 {{ total }} 条；请用搜索或筛选缩小范围。
        </div>
      </template>
    </section>

    <!-- ============ 异常检测 ============ -->
    <section
      v-show="tab === 'anomalies'"
      id="dh-panel-anomalies"
      class="card dh-panel"
      role="tabpanel"
      aria-labelledby="dh-tab-anomalies"
    >
      <div class="dh-panel-head">
        <div class="dh-panel-heading">
          <h2 class="dh-panel-title">异常检测</h2>
          <p class="dh-panel-sub">
            对最近 72 小时的巡检序列做稳健统计：停更（连续不变）、突刺（MAD 稳健 Z）、漂移（CUSUM）。窗口不足 8
            个点不下结论，同一对象 2 小时内只记一条。
          </p>
        </div>
        <button type="button" class="btn btn-sm" :disabled="!!busy" :aria-busy="busy === 'scan'" @click="scanAnomalies">
          {{ busy === 'scan' ? '扫描中…' : '立即扫描' }}
        </button>
      </div>

      <div class="dh-panel-body">
        <div v-if="anoScanErr" class="dh-alert err" role="alert">
          <AppIcon name="warning" :size="15" aria-hidden="true" />
          <span class="dh-alert-text">{{ anoScanErr }}</span>
          <button type="button" class="btn btn-sm" @click="anoScanErr = ''">关闭</button>
        </div>
        <div v-if="anoErr" class="dh-alert err" role="alert">
          <AppIcon name="warning" :size="15" aria-hidden="true" />
          <span class="dh-alert-text">
            {{ anoErr }}<template v-if="anoLoaded">（下面为上一次成功加载的结果）</template>
          </span>
          <button type="button" class="btn btn-sm" :disabled="anoLoading" @click="loadAnomalies(true)">
            {{ anoLoading ? '重试中…' : '重试' }}
          </button>
        </div>

        <div v-if="anoLoading && !anoLoaded" class="dh-loading" role="status">正在读取最近 72 小时的异常…</div>

        <template v-else-if="anoLoaded">
          <div v-if="anoChips && anoSummary" class="dh-chips">
            <span v-if="Number(anoSummary.by_level?.error ?? 0) > 0" class="pill err">
              <span class="dot" />严重 {{ anoSummary.by_level.error }}
            </span>
            <span v-if="Number(anoSummary.by_level?.warn ?? 0) > 0" class="pill warn">
              <span class="dot" />注意 {{ anoSummary.by_level.warn }}
            </span>
            <span v-for="(n, m) in anoSummary.by_method ?? {}" :key="m" class="pill idle">
              {{ methodLabel(String(m)) }} {{ n }}
            </span>
          </div>

          <div v-if="anomalies.length" class="dh-tablewrap">
            <table class="tbl dh-tbl dh-anotbl">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>对象</th>
                  <th>指标</th>
                  <th>检测</th>
                  <th>级别</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="a in anomalies" :key="a.id">
                  <td class="mono small dh-nowrap">{{ a.at }}</td>
                  <td class="mono small dh-objcell">{{ a.object }}</td>
                  <td class="dh-nowrap">{{ metricLabel(a.metric) }}</td>
                  <td>
                    <span class="pill" :class="a.method === 'flatline' ? 'warn' : 'idle'">
                      {{ methodLabel(a.method) }}
                    </span>
                  </td>
                  <td>
                    <span class="pill" :class="a.level === 'error' ? 'err' : 'warn'">
                      <span class="dot" />{{ a.level === 'error' ? '严重' : '注意' }}
                    </span>
                  </td>
                  <td class="small dh-detail">{{ a.detail }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-else class="empty dh-empty">
            <div class="big">最近 72 小时没有检测到异常</div>
            <div class="small">巡检会持续采样；发现明显偏离时会在这里按严重 / 注意分级列出。</div>
          </div>
        </template>
      </div>
    </section>

    <!-- ============ 数据契约 ============ -->
    <section
      v-show="tab === 'contracts'"
      id="dh-panel-contracts"
      class="card dh-panel"
      role="tabpanel"
      aria-labelledby="dh-tab-contracts"
    >
      <div class="dh-panel-head">
        <div class="dh-panel-heading">
          <h2 class="dh-panel-title">数据契约</h2>
          <p class="dh-panel-sub">
            阈值越界才告警：滞后上限、行数环比跌幅、源端行数对账。契约只匹配同一连接下的 schema.表。
          </p>
        </div>
        <button type="button" class="btn btn-sm" @click="newContract">
          <AppIcon name="plus" :size="13" aria-hidden="true" />
          新增契约
        </button>
      </div>

      <div class="dh-panel-body">
        <div v-if="contractActErr" class="dh-alert err" role="alert">
          <AppIcon name="warning" :size="15" aria-hidden="true" />
          <span class="dh-alert-text">{{ contractActErr }}</span>
          <button type="button" class="btn btn-sm" @click="contractActErr = ''">关闭</button>
        </div>
        <div v-if="contractErr" class="dh-alert err" role="alert">
          <AppIcon name="warning" :size="15" aria-hidden="true" />
          <span class="dh-alert-text">
            {{ contractErr }}<template v-if="contractsLoaded">（下面为上一次成功加载的结果）</template>
          </span>
          <button type="button" class="btn btn-sm" :disabled="contractLoading" @click="loadContracts(true)">
            {{ contractLoading ? '重试中…' : '重试' }}
          </button>
        </div>

        <div v-if="contractLoading && !contractsLoaded" class="dh-loading" role="status">正在读取数据契约…</div>

        <template v-else-if="contractsLoaded">
          <div v-if="contracts.length" class="dh-tablewrap">
            <table class="tbl dh-tbl dh-contracttbl">
              <thead>
                <tr>
                  <th>对象</th>
                  <th>连接</th>
                  <th class="num">滞后上限</th>
                  <th class="num">环比跌幅</th>
                  <th>源端对账</th>
                  <th class="dh-actcol">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in contracts" :key="c.id ?? `${c.kind}:${c.conn_id}:${c.schema}.${c.tbl}`">
                  <td>
                    <div class="dh-tname mono">{{ c.tbl }}</div>
                    <div class="dh-rowmeta">
                      {{ c.kind === 'mv' ? 'MV' : '表' }} · {{ c.schema }}
                      <span v-if="isContractOff(c)" class="dh-off">已停用</span>
                    </div>
                  </td>
                  <td><span class="mono small dh-connref">#{{ c.conn_id }}</span></td>
                  <td class="num">{{ lagLimit(c.max_lag_secs) }}</td>
                  <td class="num">{{ c.row_delta_pct ?? 0 }}%</td>
                  <td class="dh-src-cell">
                    <template v-if="c.src_conn_id && c.src_tbl">
                      <span class="mono small dh-srcname">{{ c.src_schema ? `${c.src_schema}.${c.src_tbl}` : c.src_tbl }}</span>
                      <span class="dh-rowmeta">源连接 #{{ c.src_conn_id }}</span>
                    </template>
                    <span v-else class="muted">—</span>
                  </td>
                  <td class="dh-actcol">
                    <div class="dh-rowacts">
                      <button
                        type="button"
                        class="btn btn-sm btn-ghost"
                        :disabled="removingId !== null"
                        :aria-label="`编辑契约 ${c.schema}.${c.tbl}`"
                        @click="editContract(c)"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-ghost dh-danger"
                        :disabled="removingId !== null"
                        :aria-label="removingId === c.id ? `正在删除契约 ${c.schema}.${c.tbl}` : `删除契约 ${c.schema}.${c.tbl}`"
                        @click="removeContract(c)"
                      >
                        {{ removingId === c.id ? '删除中…' : '删除' }}
                      </button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-else class="empty dh-empty">
            <div class="big">还没有数据契约</div>
            <div class="small">点右上角「按任务生成契约」自动为任务目标表生成，或点「新增契约」手动添加一条。</div>
            <button type="button" class="btn btn-sm" @click="newContract">
              <AppIcon name="plus" :size="13" aria-hidden="true" />
              新增契约
            </button>
          </div>
        </template>
      </div>
    </section>

    <!-- ============ 变更影响 ============ -->
    <section
      v-show="tab === 'impact'"
      id="dh-panel-impact"
      class="card dh-panel"
      role="tabpanel"
      aria-labelledby="dh-tab-impact"
    >
      <div class="dh-panel-head">
        <div class="dh-panel-heading">
          <h2 class="dh-panel-title">变更影响</h2>
          <p class="dh-panel-sub">改表结构 / 换分区之前先查：会打断哪些物化视图和任务。</p>
        </div>
      </div>

      <div class="dh-panel-body">
        <form class="dh-impact-form" novalidate @submit.prevent="checkImpact">
          <label class="dh-field-inline dh-impact-schema-field">
            <span class="dh-inline-label">schema</span>
            <input
              ref="impactSchemaEl"
              v-model="impactSchema"
              type="text"
              class="input dh-impact-schema mono"
              placeholder="如 SAPDATA"
              autocomplete="off"
              spellcheck="false"
              @input="impactErr = ''"
            />
          </label>
          <label class="dh-field-inline dh-impact-table-field">
            <span class="dh-inline-label">表名</span>
            <input
              ref="impactTableEl"
              v-model="impactTable"
              type="text"
              class="input dh-impact-table mono"
              placeholder="表名，如 VBAK"
              autocomplete="off"
              spellcheck="false"
              @input="impactErr = ''"
            />
          </label>
          <button type="submit" class="btn" :disabled="impactLoading" :aria-busy="impactLoading">
            {{ impactLoading ? '查询中…' : '查影响' }}
          </button>
        </form>

        <div v-if="impactErr" class="dh-alert err dh-gap-top" role="alert">
          <AppIcon name="warning" :size="15" aria-hidden="true" />
          <span class="dh-alert-text">{{ impactErr }}</span>
        </div>

        <div v-else-if="impact" class="dh-impact">
          <div class="dh-impact-top">
            <span class="pill" :class="riskCls(impact.risk)"><span class="dot" />风险 {{ impact.risk }}</span>
            <span class="mono small muted">{{ impact.schema }}.{{ impact.table }}</span>
          </div>

          <div v-if="impact.partitioned_mvs?.length" class="dh-impact-row">
            <b>分区 MV（改基表结构会让它变 SCHEMA_CHANGE 且不自愈）：</b>
            <div class="dh-tags">
              <span v-for="m in impact.partitioned_mvs" :key="m" class="tag mono">{{ m }}</span>
            </div>
          </div>
          <div v-if="impact.mvs?.length" class="dh-impact-row">
            <b>引用它的 MV：</b>
            <div class="dh-tags">
              <span v-for="m in impact.mvs" :key="m" class="tag mono">{{ m }}</span>
            </div>
          </div>
          <div v-if="impact.jobs?.length" class="dh-impact-row">
            <b>写入它的任务：</b>
            <div class="dh-tags">
              <span v-for="j in impact.jobs" :key="j[0]" class="tag mono">#{{ j[0] }} {{ j[1] }}</span>
            </div>
          </div>

          <div
            v-if="!impact.partitioned_mvs?.length && !impact.mvs?.length && !impact.jobs?.length"
            class="dh-impact-none"
          >
            未查到引用它的物化视图，也没有写入它的任务。如果表名可能有拼写差异，请先核对 schema.表名。
          </div>

          <ul v-if="impact.advice?.length" class="dh-advice small">
            <li v-for="(a, i) in impact.advice" :key="i">{{ a }}</li>
          </ul>
        </div>

        <div v-else class="empty dh-impact-empty">
          <div class="big">先确认要改哪张表</div>
          <div class="small">输入 schema 与表名后点「查影响」；只读查询，不会修改任何对象。</div>
        </div>
      </div>
    </section>

    <!-- 契约编辑器：真实 API 级联（连接 → schema → 表）；提交时连接 ID 仍是数字 -->
    <DataHealthContractEditor
      v-if="editing"
      :key="editing.id ?? 'new'"
      :contract="editing"
      @close="editing = null"
      @saved="onContractSaved"
    />
  </div>
</template>

<style scoped>
.dh-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  width: 100%;
}

/* 页头 */
.dh-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px 20px;
}
.dh-hero-text {
  min-width: 0;
  flex: 1 1 420px;
}
.dh-hero .dh-title {
  margin: 0;
  font-size: 22px;
  font-weight: 680;
  letter-spacing: -0.01em;
  color: var(--ink);
}
.dh-hero-desc {
  margin: 5px 0 0;
  font-size: var(--fs-md);
  line-height: 1.6;
  color: var(--muted);
  max-width: 78ch;
}
.dh-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

/* 提示条 */
.dh-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 12px;
  border-radius: var(--r-md);
  font-size: var(--fs-sm);
  line-height: 1.55;
  overflow-wrap: anywhere;
  border: 1px solid transparent;
}
.dh-alert.err {
  background: rgba(208, 59, 87, 0.07);
  color: var(--err-ink);
  border-color: rgba(208, 59, 87, 0.2);
}
.dh-alert > :first-child {
  flex: none;
  margin-top: 2px;
}
.dh-alert-text {
  flex: 1 1 auto;
  min-width: 0;
}
.dh-alert .btn {
  flex: none;
}
.dh-inset {
  margin: 0 18px 12px;
}
.dh-panel-body .dh-alert {
  margin-bottom: 12px;
}
.dh-gap-top {
  margin-top: 12px;
}

/* 加载 */
.dh-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 22px 18px;
  font-size: var(--fs-md);
  color: var(--muted);
}
.dh-loading::before {
  content: '';
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: dh-spin 0.8s linear infinite;
}
.dh-overview-loading {
  padding: 2px 4px;
  font-size: var(--fs-sm);
}

/* KPI */
.dh-kpis {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
}
.dh-kpi {
  min-width: 0;
}
.dh-kpi .v {
  transition: color 0.18s var(--ease);
}
.dh-kpi .v.danger {
  color: var(--err-ink);
}
.dh-kpi .v.small-v {
  font-size: 19px;
  line-height: 1.25;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dh-kpi .v.mutedv {
  color: var(--muted);
}

/* 分区 Tab */
.dh-tabs {
  display: flex;
  /* FE-21：中间视口（380–680）保持单行，放不下时横向滚动，不再自然 flex-wrap 出 3+1。
     ≤380 由下方媒体查询切为明确的 2×2 网格；≤520 仍保留等宽撑满（放不下时自动转为滚动）。 */
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  min-width: 0;
  padding: 4px;
  border-radius: var(--capsule);
  align-self: flex-start;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
}
.dh-tabs::-webkit-scrollbar {
  display: none;
}
.dh-tabs .seg {
  height: 34px;
  padding: 0 14px;
  gap: 6px;
  font-size: var(--fs-md);
  white-space: nowrap;
  flex: 0 0 auto;
}
.dh-tab-n {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.08);
  color: var(--ink-2);
  font-size: var(--fs-xs);
  font-weight: 640;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}
.dh-tabs .seg.on .dh-tab-n {
  background: var(--accent-soft);
  color: var(--run-ink);
}

/* 面板 */
.dh-panel {
  padding: 0;
  min-width: 0;
  border-radius: var(--r-lg);
}
.dh-panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 16px;
  padding: 16px 18px 12px;
}
.dh-panel-heading {
  min-width: 0;
  flex: 1 1 320px;
}
.dh-panel-title {
  margin: 0;
  font-size: var(--fs-base);
  font-weight: 650;
  color: var(--ink);
}
.dh-panel-sub {
  margin: 4px 0 0;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--muted);
  max-width: 86ch;
}
.dh-panel-body {
  padding: 0 18px 16px;
}

/* 对象工具栏 */
.dh-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 0 18px 12px;
}
.dh-search {
  position: relative;
  flex: 1 1 220px;
  min-width: 0;
  display: block;
  margin: 0;
}
.dh-search-ico {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted);
  pointer-events: none;
}
.dh-search-input {
  width: 100%;
  padding-left: 32px;
  padding-right: 32px;
}
.dh-clear {
  position: absolute;
  right: 5px;
  top: 50%;
  transform: translateY(-50%);
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.dh-clear:hover {
  background: var(--hover);
  color: var(--ink);
}
.dh-filter {
  width: 118px;
  flex: none;
}
.dh-count {
  margin-left: auto;
  font-size: var(--fs-sm);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dh-count-loading {
  color: var(--accent);
}

/* 表格 */
.dh-tablewrap {
  overflow-x: auto;
  max-width: 100%;
  overscroll-behavior-x: contain;
}
.dh-tbl {
  width: 100%;
}
.dh-tbl .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dh-objtbl {
  min-width: 820px;
}
.dh-anotbl {
  min-width: 860px;
}
.dh-contracttbl {
  min-width: 900px;
}
.dh-nowrap {
  white-space: nowrap;
}
.dh-objcell {
  overflow-wrap: anywhere;
  min-width: 140px;
}
.dh-tname {
  font-weight: 570;
  font-size: var(--fs-md);
  color: var(--ink);
  overflow-wrap: anywhere;
}
.dh-rowmeta {
  font-size: var(--fs-sm);
  color: var(--muted);
  margin-top: 2px;
  overflow-wrap: anywhere;
}
.dh-detail {
  color: var(--ink-2);
  min-width: 220px;
  max-width: 460px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.dh-rowtail {
  text-align: right;
  white-space: nowrap;
}
.dh-actcol {
  text-align: right;
  white-space: nowrap;
}
.dh-rowacts {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
}
.dh-pickrow {
  cursor: pointer;
}
.dh-pickrow:hover > td {
  background: rgba(82, 111, 93, 0.045);
}
.dh-pickrow.expanded > td {
  background: rgba(82, 111, 93, 0.04);
}
.dh-histbtn {
  gap: 3px;
}
.dh-histchev {
  transition: transform 0.18s var(--ease);
}
.dh-histchev.flip {
  transform: rotate(180deg);
}
.dh-histrow > td {
  height: auto;
  padding: 12px 16px 14px;
  background: rgba(82, 111, 93, 0.04);
  white-space: normal;
}
.dh-hist {
  padding: 2px 0;
}
.dh-spark {
  display: block;
  width: 100%;
  height: 56px;
  color: var(--accent);
}
.dh-hist-meta {
  margin-top: 5px;
  line-height: 1.55;
}
.dh-histstate {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-sm);
  color: var(--muted);
  line-height: 1.55;
  min-height: 24px;
}
.dh-inline-spin {
  flex: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: dh-spin 0.8s linear infinite;
}

/* 标签 / 小状态 */
.dh-off {
  display: inline-block;
  margin-left: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--sunken);
  color: var(--ink-2);
  font-size: var(--fs-xs);
  vertical-align: 1px;
}
.dh-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.dh-connref {
  color: var(--ink-2);
  white-space: nowrap;
}
.dh-src-cell {
  min-width: 170px;
}
.dh-srcname {
  display: block;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.dh-danger {
  color: var(--err-ink);
}
.dh-danger:hover:not(:disabled) {
  background: rgba(208, 59, 87, 0.08);
}
.dh-footnote {
  padding: 10px 18px 14px;
  font-size: var(--fs-sm);
  color: var(--muted);
  border-top: 1px solid var(--line-soft);
}

/* 空态 */
.dh-empty {
  padding: 40px 16px;
}
.dh-empty .small {
  max-width: 52ch;
  text-align: center;
  line-height: 1.6;
}

/* 变更影响 */
.dh-impact-form {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px 12px;
}
.dh-field-inline {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  margin: 0;
  font-size: var(--fs-sm);
  font-weight: 560;
  color: var(--ink-2);
}
.dh-inline-label {
  padding-left: 2px;
  line-height: 1.2;
}
.dh-impact-schema-field {
  flex: 0 1 180px;
  min-width: 130px;
}
.dh-impact-table-field {
  flex: 1 1 240px;
  min-width: 160px;
}
.dh-impact-schema,
.dh-impact-table {
  width: 100%;
}
.dh-impact {
  margin-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.dh-impact-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dh-impact-row {
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.dh-impact-row b {
  display: block;
  font-weight: 600;
  color: var(--ink);
}
.dh-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 5px;
}
.dh-impact-none {
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--ink-2);
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: var(--surface-2);
  overflow-wrap: anywhere;
}
.dh-advice {
  margin: 2px 0 0;
  padding: 10px 12px 10px 28px;
  border-radius: var(--r-sm);
  background: var(--surface-2);
  color: var(--ink-2);
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.dh-advice li + li {
  margin-top: 2px;
}
.dh-impact-empty {
  margin-top: 14px;
  padding: 28px 16px;
  background: var(--surface-2);
  border-radius: var(--r-md);
}

@keyframes dh-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 响应式 */
@media (max-width: 1180px) {
  .dh-kpis {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@media (max-width: 760px) {
  .dh-page {
    gap: 12px;
  }
  .dh-hero {
    align-items: flex-start;
  }
  .dh-hero-text {
    flex-basis: 100%;
  }
  .dh-kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  .dh-panel-head {
    padding: 14px 14px 10px;
  }
  .dh-panel-body {
    padding: 0 14px 14px;
  }
  .dh-toolbar {
    padding: 0 14px 10px;
  }
  .dh-inset {
    margin: 0 14px 10px;
  }
  .dh-footnote {
    padding: 10px 14px 12px;
  }
  .dh-tabs .seg {
    height: 36px;
    padding: 0 12px;
  }
  .dh-empty {
    padding: 32px 12px;
  }
}
@media (max-width: 520px) {
  .dh-kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .dh-kpi:last-child {
    grid-column: 1 / -1;
  }
  .dh-actions {
    width: 100%;
  }
  .dh-actions .btn {
    flex: 1 1 auto;
    justify-content: center;
  }
  .dh-search {
    flex-basis: 100%;
  }
  .dh-filter {
    flex: 1 1 120px;
    width: auto;
  }
  .dh-count {
    margin-left: 0;
  }
  .dh-tabs {
    width: 100%;
  }
  .dh-tabs .seg {
    flex: 1 1 auto;
    justify-content: center;
    padding: 0 9px;
    font-size: var(--fs-sm);
  }
  .dh-impact-schema-field {
    flex: 1 1 100%;
  }
  .dh-impact-table-field {
    flex: 1 1 100%;
  }
  .dh-impact-form > .btn {
    width: 100%;
    justify-content: center;
  }
}
/* 360px 下“对象健康 / 异常检测 / 数据契约 / 变更影响”单行放不下；明确改为 2×2 网格。 */
@media (max-width: 380px) {
  .dh-tabs {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
    width: 100%;
    border-radius: var(--r-grid, 18px);
  }
  .dh-tabs .seg {
    flex: none;
    justify-content: center;
    padding: 0 6px;
  }
}
@media (pointer: coarse), (max-width: 640px) {
  /* 全局 .seg 的 44px 被 .dh-tabs .seg 的 scoped 36px 覆盖；这里补回。 */
  .dh-tabs .seg { height: 44px; }
}

@media (prefers-reduced-motion: reduce) {
  .dh-loading::before,
  .dh-inline-spin {
    animation-duration: 0.001ms;
    animation-iteration-count: 1;
  }
  .dh-histchev,
  .dh-kpi .v {
    transition-duration: 0.001ms;
  }
}
</style>
