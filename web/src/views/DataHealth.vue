<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  api,
  type Anomaly,
  type AnomalySummary,
  type HealthContract,
  type HealthObject,
  type HealthOverview,
  type HealthPoint,
  type HealthStatus,
  type ImpactResult,
} from '../api'
import { fmtInt } from '../lib/format'
import AppIcon from '../components/AppIcon.vue'

// ---------------------------------------------------------------------------
// v0.10.0 数据健康
// 三个能力对应三块界面：
//   1) 巡检列表：Doris 的 MV + 同步目标表，红黄绿 + 明细（15 分钟自动跑一轮）
//   2) 变更影响：改某张表之前查「会打断谁」，命中分区 MV 直接标红
//   3) 数据契约：给表定阈值（滞后/环比），越界才告警，避免告警洪水
// 说明：`/api/datahealth/objects` 返回的是「每个对象最新一行」，历史曲线单独拉 history。
// ---------------------------------------------------------------------------

const loading = ref(true)
const err = ref('')
const busy = ref('')
const msg = ref('')

const overview = ref<HealthOverview | null>(null)
const items = ref<HealthObject[]>([])
const total = ref(0)

const kind = ref('')
const status = ref('')
const q = ref('')
let qTimer: number | undefined

const rowErr = ref('')
const listLoading = ref(false)

/** 展开中的对象（历史曲线） */
const openKey = ref('')
const hist = ref<HealthPoint[]>([])
const histLoading = ref(false)

/** 变更影响查询 */
const impactSchema = ref('SAPDATA')
const impactTable = ref('')
const impact = ref<ImpactResult | null>(null)
const impactErr = ref('')
const impactLoading = ref(false)

/** 契约 */
const contracts = ref<HealthContract[]>([])
const contractErr = ref('')
const editing = ref<HealthContract | null>(null)
const saving = ref(false)

function errText(e: any): string {
  return e?.message || e?.error || String(e)
}

function objKey(o: { kind: string; schema: string; tbl: string }): string {
  return `${o.kind}:${o.schema}.${o.tbl}`
}

function statusCls(s: HealthStatus | string): string {
  return s === 'red' ? 'err' : s === 'yellow' ? 'warn' : 'ok'
}

function statusLabel(s: HealthStatus | string): string {
  return s === 'red' ? '异常' : s === 'yellow' ? '注意' : '正常'
}

function fmtDur(secs?: number | null): string {
  if (secs === undefined || secs === null || secs < 0) return '—'
  if (secs < 60) return `${secs} 秒`
  const d = Math.floor(secs / 86400)
  const h = Math.floor((secs % 86400) / 3600)
  const m = Math.floor((secs % 3600) / 60)
  if (d > 0) return h > 0 ? `${d} 天 ${h} 小时` : `${d} 天`
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`
  return `${m} 分钟`
}

function fmtAgo(secs?: number | null): string {
  if (secs === undefined || secs === null || secs < 0) return '还没跑过'
  return `${fmtDur(secs)}前`
}

function fmtTime(ts?: number | null): string {
  if (!ts || ts <= 0) return '—'
  const d = new Date(ts * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function loadOverview() {
  overview.value = await api.datahealth.overview()
}

async function loadObjects() {
  listLoading.value = true
  rowErr.value = ''
  try {
    const r = await api.datahealth.objects({
      kind: kind.value || undefined,
      status: status.value || undefined,
      q: q.value.trim() || undefined,
      limit: 300,
    })
    items.value = r.items
    total.value = r.total
  } catch (e: any) {
    rowErr.value = errText(e)
  } finally {
    listLoading.value = false
  }
}

async function loadContracts() {
  contractErr.value = ''
  try {
    contracts.value = await api.datahealth.contracts()
  } catch (e: any) {
    contractErr.value = errText(e)
  }
}

/** 异常检测：对巡检序列做稳健统计，结果按级别/算法聚合 */
const anomalies = ref<Anomaly[]>([])
const anoSummary = ref<AnomalySummary | null>(null)
const anoErr = ref('')

async function loadAnomalies() {
  anoErr.value = ''
  try {
    const [list, sum] = await Promise.all([api.anomalies.list({ hours: 72, limit: 100 }), api.anomalies.summary(72)])
    anomalies.value = list.items
    anoSummary.value = sum
  } catch (e: any) {
    anoErr.value = errText(e)
  }
}

async function scanAnomalies() {
  busy.value = 'scan'
  msg.value = ''
  try {
    const r = await api.anomalies.scan()
    await loadAnomalies()
    msg.value = r.found > 0 ? `本轮发现 ${r.found} 条异常` : '本轮没有发现异常（窗口内序列正常）'
  } catch (e: any) {
    anoErr.value = errText(e)
  } finally {
    busy.value = ''
  }
}

/** 检测方法的中文名：给运维看的是「停更 / 突刺 / 漂移」，不是 flatline/mad/cusum */
function methodLabel(m: string): string {
  return m === 'flatline' ? '停更' : m === 'mad' ? '突刺' : m === 'cusum' ? '漂移' : m
}
function metricLabel(m: string): string {
  return m === 'rows' ? '行数' : m === 'freshness_secs' ? '新鲜度' : m
}

async function loadAll() {
  loading.value = true
  err.value = ''
  try {
    await Promise.all([loadOverview(), loadObjects(), loadContracts(), loadAnomalies()])
  } catch (e: any) {
    err.value = errText(e)
  } finally {
    loading.value = false
  }
}

watch(kind, () => void loadObjects())
watch(status, () => void loadObjects())
watch(q, () => {
  clearTimeout(qTimer)
  qTimer = window.setTimeout(() => void loadObjects(), 280)
})

async function sampleNow() {
  busy.value = 'sample'
  msg.value = ''
  try {
    const r = await api.datahealth.sample()
    msg.value = `巡检完成：采样 ${r.sampled} 个对象，触发 ${r.alerts} 条告警。`
    await Promise.all([loadOverview(), loadObjects()])
  } catch (e: any) {
    msg.value = `巡检失败：${errText(e)}`
  } finally {
    busy.value = ''
  }
}

async function seedContracts() {
  busy.value = 'seed'
  msg.value = ''
  try {
    const r = await api.datahealth.seed()
    msg.value = r.created > 0 ? `已按任务生成 ${r.created} 条契约，可在下方调整阈值。` : '所有任务目标表都已有契约，没有新增。'
    await loadContracts()
  } catch (e: any) {
    msg.value = `生成失败：${errText(e)}`
  } finally {
    busy.value = ''
  }
}

async function toggleHistory(o: HealthObject) {
  const k = objKey(o)
  if (openKey.value === k) {
    openKey.value = ''
    return
  }
  openKey.value = k
  hist.value = []
  histLoading.value = true
  try {
    hist.value = await api.datahealth.history({
      kind: o.kind,
      conn_id: o.conn_id,
      schema: o.schema,
      tbl: o.tbl,
      hours: 24,
    })
  } catch (e: any) {
    rowErr.value = errText(e)
  } finally {
    histLoading.value = false
  }
}

async function checkImpact() {
  const tbl = impactTable.value.trim()
  if (!tbl) {
    impactErr.value = '先填表名，例如 VBAK'
    return
  }
  impactLoading.value = true
  impactErr.value = ''
  impact.value = null
  try {
    impact.value = await api.impact(impactSchema.value.trim(), tbl)
  } catch (e: any) {
    impactErr.value = errText(e)
  } finally {
    impactLoading.value = false
  }
}

function riskCls(r?: string): string {
  return r === 'critical' ? 'err' : r === 'high' ? 'warn' : r === 'medium' ? 'run' : 'ok'
}

function newContract() {
  editing.value = {
    kind: 'table',
    conn_id: 3,
    schema: 'SAPDATA',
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

async function saveContract() {
  const c = editing.value
  if (!c) return
  if (!c.tbl.trim()) {
    contractErr.value = '表名不能为空'
    return
  }
  saving.value = true
  contractErr.value = ''
  try {
    if (c.id) await api.datahealth.updateContract(c.id, c)
    else await api.datahealth.createContract(c)
    editing.value = null
    await Promise.all([loadContracts(), loadObjects()])
  } catch (e: any) {
    contractErr.value = errText(e)
  } finally {
    saving.value = false
  }
}

async function removeContract(c: HealthContract) {
  if (!c.id) return
  saving.value = true
  contractErr.value = ''
  try {
    await api.datahealth.removeContract(c.id)
    await loadContracts()
  } catch (e: any) {
    contractErr.value = errText(e)
  } finally {
    saving.value = false
  }
}

/** 迷你曲线：行数走势（缺数据点直接跳过，不连线） */
const spark = computed(() => {
  const pts = hist.value
  if (pts.length < 2) return ''
  const vals = pts.map((p) => p.rows)
  const max = Math.max(...vals)
  const min = Math.min(...vals)
  const span = max - min || 1
  return pts
    .map((p, i) => {
      const x = (i / (pts.length - 1)) * 100
      const y = 26 - ((p.rows - min) / span) * 22
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
})

const counts = computed(() => overview.value?.counts ?? { red: 0, yellow: 0, green: 0, mvs: 0, tables: 0 })

onMounted(loadAll)
</script>

<template>
  <div class="view">
    <div class="row wrap" style="gap: 10px; margin-bottom: 12px">
      <div class="grow">
        <h1 style="margin: 0">数据健康</h1>
        <div class="small muted" style="margin-top: 4px">
          每 15 分钟巡检一次：Doris 物化视图的刷新状态与新鲜度、同步目标表的行数/主键/滞后；越界按契约阈值告警。
        </div>
      </div>
      <button class="btn" :disabled="busy === 'seed'" @click="seedContracts">
        {{ busy === 'seed' ? '生成中…' : '按任务生成契约' }}
      </button>
      <button class="btn btn-primary" :disabled="busy === 'sample'" @click="sampleNow">
        {{ busy === 'sample' ? '巡检中…' : '立即巡检' }}
      </button>
    </div>

    <div v-if="err" class="banner err small">{{ err }}</div>
    <div v-if="msg" class="banner small">{{ msg }}</div>

    <!-- KPI -->
    <div class="kpis">
      <div class="card stat kpi">
        <div class="k">异常</div>
        <div class="v" :class="{ danger: counts.red > 0 }">{{ counts.red }}</div>
        <div class="d">需要立刻处理</div>
      </div>
      <div class="card stat kpi">
        <div class="k">注意</div>
        <div class="v">{{ counts.yellow }}</div>
        <div class="d">滞后 / 波动，观察中</div>
      </div>
      <div class="card stat kpi">
        <div class="k">正常</div>
        <div class="v">{{ counts.green }}</div>
        <div class="d">最近一轮全部达标</div>
      </div>
      <div class="card stat kpi">
        <div class="k">巡检对象</div>
        <div class="v">{{ counts.mvs + counts.tables }}</div>
        <div class="d">{{ counts.mvs }} 个 MV · {{ counts.tables }} 张表</div>
      </div>
      <div class="card stat kpi">
        <div class="k">最近巡检</div>
        <div class="v small-v">{{ fmtAgo(overview?.sampled_ago_secs) }}</div>
        <div class="d">{{ fmtTime(overview?.sampled_at) }}</div>
      </div>
    </div>

    <!-- 异常检测：对巡检序列做稳健统计，回答「这次数值是不是不正常」 -->
    <section class="card ano">
      <div class="list-head">
        <div class="grow">
          <div class="ano-title">异常检测</div>
          <div class="small muted">
            对最近 72 小时的巡检序列做稳健统计：停更（连续不变）、突刺（MAD 稳健 Z）、漂移（CUSUM）。
            窗口不足 8 个点不下结论，同一对象 2 小时内只记一条。
          </div>
        </div>
        <button class="btn btn-sm" :disabled="busy === 'scan'" @click="scanAnomalies">
          {{ busy === 'scan' ? '扫描中…' : '立即扫描' }}
        </button>
      </div>

      <div v-if="anoErr" class="banner err small" style="margin: 10px 14px">{{ anoErr }}</div>
      <div class="ano-chips">
        <span v-if="anoSummary?.by_level?.error" class="pill err">严重 {{ anoSummary.by_level.error }}</span>
        <span v-if="anoSummary?.by_level?.warn" class="pill warn">注意 {{ anoSummary.by_level.warn }}</span>
        <span v-for="(n, m) in anoSummary?.by_method ?? {}" :key="m" class="pill idle">
          {{ methodLabel(String(m)) }} {{ n }}
        </span>
        <span v-if="!anomalies.length" class="small muted">最近 72 小时没有检测到异常</span>
      </div>

      <div v-if="anomalies.length" class="tbl-wrap">
        <table class="tbl">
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
              <td class="mono small">{{ a.at }}</td>
              <td class="mono">{{ a.object }}</td>
              <td>{{ metricLabel(a.metric) }}</td>
              <td><span class="pill" :class="a.method === 'flatline' ? 'warn' : 'idle'">{{ methodLabel(a.method) }}</span></td>
              <td><span class="pill" :class="a.level === 'error' ? 'err' : 'warn'">{{ a.level === 'error' ? '严重' : '注意' }}</span></td>
              <td class="small detail">{{ a.detail }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 列表 -->
    <section class="card list">
      <div class="list-head">
        <label class="srch">
          <span class="ico">⌕</span>
          <input v-model="q" class="input" placeholder="搜索表名…" aria-label="搜索对象" />
        </label>
        <select v-model="kind" class="select" style="width: 116px" aria-label="按类型过滤">
          <option value="">全部类型</option>
          <option value="mv">物化视图</option>
          <option value="table">同步表</option>
        </select>
        <select v-model="status" class="select" style="width: 116px" aria-label="按状态过滤">
          <option value="">全部状态</option>
          <option value="red">异常</option>
          <option value="yellow">注意</option>
          <option value="green">正常</option>
        </select>
        <span class="small muted">{{ items.length }} / {{ total }}</span>
      </div>

      <div v-if="listLoading" class="empty small">加载中…</div>
      <div v-else-if="rowErr" class="banner err small" style="margin: 10px 14px">{{ rowErr }}</div>
      <div v-else class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>对象</th>
              <th>状态</th>
              <th class="num">行数</th>
              <th class="num">新鲜度</th>
              <th>说明</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <template v-for="o in items" :key="objKey(o)">
              <tr class="pickrow" tabindex="0" @click="toggleHistory(o)" @keydown.enter="toggleHistory(o)">
                <td>
                  <div class="tname mono">{{ o.tbl }}</div>
                  <div class="small muted">{{ o.kind === 'mv' ? '物化视图' : '同步表' }} · {{ o.schema }}</div>
                </td>
                <td>
                  <span class="pill" :class="statusCls(o.status)"><span class="dot" />{{ statusLabel(o.status) }}</span>
                </td>
                <td class="num">{{ fmtInt(o.rows) }}</td>
                <td class="num small">{{ fmtDur(o.freshness_secs) }}</td>
                <td class="small detail">{{ o.detail || '—' }}</td>
                <td class="small muted" style="white-space: nowrap">{{ openKey === objKey(o) ? '收起' : '走势' }}</td>
              </tr>
              <tr v-if="openKey === objKey(o)" class="histrow">
                <td colspan="6">
                  <div v-if="histLoading" class="small muted">读取最近 24 小时样本…</div>
                  <div v-else-if="hist.length < 2" class="small muted">
                    最近 24 小时只有 {{ hist.length }} 个样本，曲线上至少要 2 个点。巡检每 15 分钟一次，稍后再看。
                  </div>
                  <div v-else class="hist">
                    <svg viewBox="0 0 100 28" preserveAspectRatio="none" class="spark" aria-hidden="true">
                      <path :d="spark" fill="none" stroke="currentColor" stroke-width="1.2" vector-effect="non-scaling-stroke" />
                    </svg>
                    <div class="hist-meta small muted">
                      24h 行数 {{ fmtInt(hist[0].rows) }} → {{ fmtInt(hist[hist.length - 1].rows) }} ·
                      {{ hist.length }} 个样本 · 最新 {{ fmtTime(hist[hist.length - 1].ts) }}
                    </div>
                  </div>
                </td>
              </tr>
            </template>
            <tr v-if="!items.length">
              <td colspan="6" class="empty">
                还没有巡检数据。点右上角「立即巡检」跑一轮；第一次会顺带为启用中的任务生成契约。
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div class="two-col">
      <!-- 变更影响 -->
      <section class="card sec">
        <div class="card-head">
          <div class="grow">
            <div class="card-title">变更影响</div>
            <div class="card-sub">改表结构 / 换分区之前先查：会打断哪些物化视图和任务。</div>
          </div>
        </div>
        <div class="row wrap" style="gap: 8px">
          <input v-model="impactSchema" class="input" style="width: 132px" placeholder="schema" aria-label="schema" />
          <input
            v-model="impactTable"
            class="input"
            style="width: 160px"
            placeholder="表名，如 VBAK"
            aria-label="表名"
            @keydown.enter="checkImpact"
          />
          <button class="btn" :disabled="impactLoading" @click="checkImpact">
            {{ impactLoading ? '查询中…' : '查影响' }}
          </button>
        </div>
        <div v-if="impactErr" class="banner err small" style="margin-top: 10px">{{ impactErr }}</div>
        <div v-else-if="impact" class="impact">
          <div class="row wrap" style="gap: 8px; margin-bottom: 8px">
            <span class="pill" :class="riskCls(impact.risk)">
              <span class="dot" />风险 {{ impact.risk }}
            </span>
            <span class="small muted mono">{{ impact.schema }}.{{ impact.table }}</span>
          </div>
          <div class="small" v-if="impact.partitioned_mvs.length">
            <b>分区 MV（改基表结构会让它变 SCHEMA_CHANGE 且不自愈）：</b>
            <span v-for="m in impact.partitioned_mvs" :key="m" class="tag mono" style="margin-right: 4px">{{ m }}</span>
          </div>
          <div class="small" v-if="impact.mvs.length">
            <b>引用它的 MV：</b>
            <span v-for="m in impact.mvs" :key="m" class="tag mono" style="margin-right: 4px">{{ m }}</span>
          </div>
          <div class="small" v-if="impact.jobs.length">
            <b>写入它的任务：</b>
            <span v-for="j in impact.jobs" :key="j[0]" class="tag" style="margin-right: 4px">#{{ j[0] }} {{ j[1] }}</span>
          </div>
          <ul class="advice small">
            <li v-for="(a, i) in impact.advice" :key="i">{{ a }}</li>
          </ul>
        </div>
      </section>

      <!-- 契约 -->
      <section class="card sec">
        <div class="card-head">
          <div class="grow">
            <div class="card-title">数据契约</div>
            <div class="card-sub">阈值越界才告警：滞后上限、行数环比跌幅、源端行数对账。</div>
          </div>
          <button class="btn btn-sm" @click="newContract">新增</button>
        </div>
        <div v-if="contractErr" class="banner err small">{{ contractErr }}</div>
        <div class="tbl-wrap small-wrap">
          <table class="tbl compact">
            <thead>
              <tr>
                <th>对象</th>
                <th class="num">滞后上限</th>
                <th class="num">环比</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in contracts" :key="c.id">
                <td>
                  <div class="mono small">{{ c.tbl }}</div>
                  <div class="small muted">
                    {{ c.kind === 'mv' ? 'MV' : '表' }} · {{ c.schema }}
                    <span v-if="!c.enabled"> · 已停用</span>
                  </div>
                </td>
                <td class="num small">{{ fmtDur(c.max_lag_secs) }}</td>
                <td class="num small">{{ c.row_delta_pct }}%</td>
                <td class="row" style="gap: 4px">
                  <button class="btn btn-sm btn-ghost" @click="editContract(c)">改</button>
                  <button class="btn btn-sm btn-ghost" :disabled="saving" @click="removeContract(c)">删</button>
                </td>
              </tr>
              <tr v-if="!contracts.length">
                <td colspan="4" class="empty">
                  还没有契约。点上方「按任务生成契约」，或手动新增一条。
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <!-- 契约编辑抽屉 -->
    <div v-if="editing" class="drawer card" role="dialog" aria-label="编辑数据契约">
      <div class="card-head">
        <div class="grow">
          <div class="card-title">{{ editing.id ? '编辑契约' : '新增契约' }}</div>
          <div class="card-sub">留空表示不限制；源端对账要填源连接与源表。</div>
        </div>
        <button class="btn btn-sm btn-ghost" @click="editing = null">关闭</button>
      </div>
      <div class="form">
        <label class="field"><span>类型</span>
          <select v-model="editing.kind" class="select">
            <option value="table">同步表</option>
            <option value="mv">物化视图</option>
          </select>
        </label>
        <div class="grid2">
          <label class="field"><span>连接 ID</span><input v-model.number="editing.conn_id" class="input" type="number" /></label>
          <label class="field"><span>schema</span><input v-model="editing.schema" class="input" /></label>
        </div>
        <label class="field"><span>表名</span><input v-model="editing.tbl" class="input" placeholder="VBAK" /></label>
        <div class="grid2">
          <label class="field"><span>日期列（算新鲜度）</span><input v-model="editing.date_col" class="input" placeholder="ERDAT" /></label>
          <label class="field"><span>主键列（查重复）</span><input v-model="editing.key_cols" class="input" placeholder="MANDT,VBELN" /></label>
        </div>
        <div class="grid2">
          <label class="field"><span>滞后上限（小时）</span>
            <input :value="Math.round((editing.max_lag_secs || 0) / 3600)" class="input" type="number" min="0"
              @input="editing.max_lag_secs = Number(($event.target as HTMLInputElement).value || 0) * 3600" />
          </label>
          <label class="field"><span>行数环比跌幅（%）</span>
            <input v-model.number="editing.row_delta_pct" class="input" type="number" min="0" max="100" />
          </label>
        </div>
        <div class="grid2">
          <label class="field"><span>源连接 ID（对账）</span><input v-model.number="editing.src_conn_id" class="input" type="number" /></label>
          <label class="field"><span>源表</span><input v-model="editing.src_tbl" class="input" placeholder="VBAK" /></label>
        </div>
        <label class="field"><span>备注</span><input v-model="editing.note" class="input" placeholder="为什么这么定阈值" /></label>
        <label class="check">
          <input v-model="editing.enabled" type="checkbox" />
          <span>启用</span>
        </label>
      </div>
      <div class="row" style="gap: 8px; justify-content: flex-end; margin-top: 12px">
        <button class="btn btn-ghost" @click="editing = null">取消</button>
        <button class="btn btn-primary" :disabled="saving" @click="saveContract">{{ saving ? '保存中…' : '保存' }}</button>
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

.kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; margin-bottom: 14px; }
.kpi { padding: 14px 16px; position: relative; overflow: hidden; }
.kpi .v.danger { color: var(--err-ink, #c0362c); }
.kpi .small-v { font-size: var(--fs-xl); }

.list { padding: 0; overflow: hidden; margin-bottom: 14px; }
.list-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--hairline); flex-wrap: wrap; }
.srch { position: relative; flex: 1; min-width: 180px; }
.srch .ico { position: absolute; left: 11px; top: 50%; transform: translateY(-50%); color: var(--muted); font-size: 15px; }
.srch .input { padding-left: 30px; }
.tbl-wrap { overflow: auto; max-height: calc(100vh - 420px); }
.tbl .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.pickrow { cursor: pointer; }
.pickrow:hover td { background: var(--hover, rgba(15, 23, 42, .03)); }
.pickrow:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.tname { font-weight: 540; font-size: var(--fs-md); }
.detail { color: var(--ink-2); max-width: 420px; }
.histrow td { background: rgba(47, 107, 255, .04); }
.hist { padding: 4px 2px 8px; }
.spark { width: 100%; height: 56px; color: var(--accent); display: block; }
.hist-meta { margin-top: 4px; }

.two-col { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 14px; align-items: start; }
.sec { padding: 14px 16px; }
.impact { margin-top: 10px; display: flex; flex-direction: column; gap: 6px; }
.advice { margin: 6px 0 0; padding: 9px 11px 9px 26px; border-radius: var(--r-sm); background: var(--surface-3, rgba(15, 23, 42, .05)); color: var(--ink-2); line-height: 1.6; }
.advice li { margin: 2px 0; }

.compact td, .compact th { padding-top: 7px; padding-bottom: 7px; }
.small-wrap { max-height: 300px; }

.drawer { position: fixed; right: 14px; top: 14px; bottom: 14px; width: min(500px, calc(100vw - 28px)); display: flex; flex-direction: column; overflow: auto; z-index: 40; }
.form { display: flex; flex-direction: column; gap: 10px; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.field { display: flex; flex-direction: column; gap: 5px; font-size: var(--fs-sm); color: var(--muted); }
.check { display: flex; align-items: center; gap: 8px; font-size: var(--fs-sm); color: var(--ink-2); }

@media (max-width: 1180px) {
  .kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .two-col { grid-template-columns: 1fr; }
}
@media (max-width: 720px) {
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .tbl-wrap { max-height: none; }
}

.ano { margin-bottom: 14px; }
.ano-title { font-weight: 600; }
.ano-chips { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 14px; }
.ano .detail { max-width: 720px; }
</style>