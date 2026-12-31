<script setup lang="ts">
/**
 * 数据质量（v0.8.0）
 *
 *   GET    /api/quality/checks            检查项
 *   POST   /api/quality/checks            新建
 *   PUT    /api/quality/checks/{id}       编辑
 *   DELETE /api/quality/checks/{id}       删除
 *   POST   /api/quality/checks/{id}/run   立即执行
 *   GET    /api/quality/results?limit=100 最近结果
 *   GET    /api/quality/summary           每个检查项最近一次结果（顶部「不通过 N」）
 *
 * kind 与 params 的约定见 docs/CHANGES_V080.md：
 *   row_count        {min, max}
 *   not_null         {column}
 *   unique           {columns:[...]}
 *   accepted_values  {column, values:[...]}
 *   freshness        {column, max_lag_days}
 */
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { api, fmtTime, type QualityCheck, type QualityResult, type QualitySummary } from '../api'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import { useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'

const checks = ref<QualityCheck[]>([])
const results = ref<QualityResult[]>([])
const summary = ref<QualitySummary | null>(null)
// 四态（FE-15）：首次挂载即为 loading，避免首帧把 [] 当成「还没有检查项」；
// checksErr/resultsErr/summaryErr 分开记录，某个接口失败时其余区块仍展示成功数据。
const loading = ref(true)
const initialLoaded = ref(false)
const checksErr = ref('')
const resultsErr = ref('')
const summaryErr = ref('')
const loadErr = computed(() => [checksErr.value, resultsErr.value, summaryErr.value].filter(Boolean).join('；'))
/** 至少成功拿到过一次检查项：KPI 的 total/启用数才允许退回用 checks 计算，否则显示「—」而不是 0。 */
const checksLoadedOnce = ref(false)
const actionErr = ref('')
const runningId = ref<number | null>(null)

const KINDS = [
  { v: 'row_count', label: '行数（row_count）' },
  { v: 'not_null', label: '非空（not_null）' },
  { v: 'unique', label: '唯一（unique）' },
  { v: 'accepted_values', label: '枚举值（accepted_values）' },
  { v: 'freshness', label: '新鲜度（freshness）' },
]
const SEVERITIES = [
  { v: 'error', label: '严重（error）' },
  { v: 'warn', label: '警告（warn）' },
  { v: 'info', label: '提示（info）' },
]
function kindLabel(k: string) {
  return KINDS.find(x => x.v === k)?.label.replace(/（.*）/, '') || k
}
function sevLabel(s?: string | null) {
  return SEVERITIES.find(x => x.v === (s || ''))?.label.replace(/（.*）/, '') || s || '警告'
}
function sevPill(s?: string | null) {
  const v = s || 'warn'
  return v === 'error' ? 'err' : v === 'warn' ? 'warn' : 'idle'
}

/* ---------- 顶部汇总：后端 shape 可能有差异，这里做兜底 ---------- */
const stats = computed(() => {
  const s: any = summary.value
  // 后端真实形态：{ items: [{ check_id, name, last_ok: true|false|null, last_at, … }] }
  // 兼容另外两种：裸数组 / { checks: [] }（last_ok 为 null 表示「还没跑过」）
  const arr: any[] = Array.isArray(s) ? s : (s?.items || s?.checks || [])
  const okOf = (c: any) => (c && 'last_ok' in c ? c.last_ok : c?.ok !== undefined ? c.ok : c?.passed)
  const nOk = arr.filter(c => okOf(c) === true).length
  const nBad = arr.filter(c => okOf(c) === false).length
  const known = nOk + nBad
  const num = (v: unknown) => (typeof v === 'number' && !Number.isNaN(v) ? v : undefined)
  return {
    total: num(s?.total) ?? (checksLoadedOnce.value ? (checks.value.length || arr.length) : undefined),
    failing: num(s?.failing) ?? num(s?.failed) ?? (arr.length ? nBad : undefined),
    passed: num(s?.passed) ?? num(s?.passing) ?? num(s?.ok) ?? (arr.length ? nOk : undefined),
    unrun: num(s?.unrun) ?? num(s?.unknown) ?? num(s?.not_run) ?? (arr.length ? arr.length - known : undefined),
  }
})
const kpiReady = computed(() => checksLoadedOnce.value || summary.value !== null)
/** 汇总未就绪（加载中/失败且无旧数据）一律显示「—」，不把失败伪装成 0。 */
function kpi(v: number | undefined): number | string {
  return kpiReady.value && v !== undefined ? v : '—'
}

/* ---------- 列表 ---------- */
async function load() {
  loading.value = true
  checksErr.value = ''
  resultsErr.value = ''
  summaryErr.value = ''
  try {
    const [c, r, s] = await Promise.allSettled([api.quality.checks(), api.quality.results(100), api.quality.summary()])
    if (c.status === 'fulfilled') {
      checks.value = c.value
      checksLoadedOnce.value = true
    } else {
      checksErr.value = `检查项：${errText(c.reason)}`
    }
    if (r.status === 'fulfilled') results.value = r.value
    else resultsErr.value = `最近结果：${errText(r.reason)}`
    if (s.status === 'fulfilled') {
      summary.value = s.value
    } else {
      summary.value = null // summary 挂了不影响主表；KPI 显示「—」并在这里给出原因
      summaryErr.value = `汇总：${errText(s.reason)}`
    }
  } finally {
    initialLoaded.value = true
    loading.value = false
  }
}

function errText(e: any): string {
  const m = String(e?.message || e || '未知错误')
  if (m.includes('404')) return `接口不存在（HTTP 404）：后端 v0.8.0 的 /api/quality 可能还没实现`
  return m
}

function checkName(id: number): string {
  return checks.value.find(c => c.id === id)?.name || `#${id}`
}

/* ---------- params 的展示与解析 ---------- */
function asObj(v: unknown): Record<string, any> {
  if (!v) return {}
  if (typeof v === 'object') return v as Record<string, any>
  if (typeof v === 'string') {
    try {
      const o = JSON.parse(v)
      return o && typeof o === 'object' ? o : {}
    } catch {
      return {}
    }
  }
  return {}
}
function paramsBrief(c: QualityCheck): string {
  const o = asObj(c.params)
  const parts: string[] = []
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined || v === '') continue
    parts.push(`${k}=${Array.isArray(v) ? v.join('/') : String(v)}`)
  }
  return parts.join(' ') || '—'
}

/* ---------- 新建 / 编辑 ---------- */
const editOpen = ref(false)
const busy = ref(false)
const formErr = ref('')
const form = reactive({
  id: 0,
  name: '',
  kind: 'not_null',
  table_name: '',
  column_name: '',
  uniqueColumns: '',
  valuesText: '',
  maxLagDays: 2,
  minRows: 0,
  maxRows: '' as string,
  severity: 'warn',
  enabled: true,
  intervalMins: 0,
})

/* ---------- 弹窗离开守卫（FE-04） ---------- */
const formErrEl = ref<HTMLElement | null>(null)
const snap = useFormSnapshot(() => ({ ...form }))
const { requestClose, closingBlocked } = useFormDialogGuard({
  open: () => editOpen.value,
  busy: () => busy.value,
  isDirty: () => snap.isDirty(),
  label: () => (form.id ? '编辑检查项' : '新建检查项'),
  onClose: () => {
    editOpen.value = false
    formErr.value = ''
    snap.capture()
  },
})
function focusFormErr() {
  void nextTick(() => formErrEl.value?.focus())
}

function resetParams(kind: string) {
  form.column_name = ''
  form.uniqueColumns = ''
  form.valuesText = ''
  form.maxLagDays = 2
  form.minRows = 0
  form.maxRows = ''
  form.kind = kind
}
function onKindChange() {
  // 换类型时参数没有意义了，清掉旧的，避免把 row_count 的 min 提交给 freshness
  resetParams(form.kind)
}

function openNew() {
  formErr.value = ''
  form.id = 0
  form.name = ''
  form.table_name = ''
  form.severity = 'warn'
  form.enabled = true
  form.intervalMins = 0
  resetParams('not_null')
  snap.capture()
  editOpen.value = true
}

function openEdit(c: QualityCheck) {
  formErr.value = ''
  form.id = c.id
  form.name = c.name
  form.table_name = c.table_name
  form.severity = c.severity || 'warn'
  form.enabled = c.enabled
  form.intervalMins = c.interval_mins || 0
  resetParams(c.kind)
  const o = asObj(c.params)
  form.column_name = String(o.column || c.column_name || '')
  form.uniqueColumns = Array.isArray(o.columns) ? o.columns.join(', ') : ''
  form.valuesText = Array.isArray(o.values) ? o.values.join(', ') : ''
  form.maxLagDays = typeof o.max_lag_days === 'number' ? o.max_lag_days : 2
  form.minRows = typeof o.min === 'number' ? o.min : 0
  form.maxRows = typeof o.max === 'number' ? String(o.max) : ''
  snap.capture()
  editOpen.value = true
}

function buildParams(): Record<string, any> | null {
  const k = form.kind
  if (k === 'row_count') {
    const p: Record<string, any> = { min: Number(form.minRows) || 0 }
    if (form.maxRows.trim()) p.max = Number(form.maxRows)
    return p
  }
  if (k === 'not_null') return { column: form.column_name.trim() }
  if (k === 'unique') return { columns: form.uniqueColumns.split(',').map(s => s.trim()).filter(Boolean) }
  if (k === 'accepted_values') {
    return {
      column: form.column_name.trim(),
      values: form.valuesText.split(',').map(s => s.trim()).filter(Boolean),
    }
  }
  if (k === 'freshness') return { column: form.column_name.trim(), max_lag_days: Number(form.maxLagDays) || 0 }
  return {}
}

function validate(): string {
  if (!form.name.trim()) return '名称必填'
  if (!form.table_name.trim()) return '表名必填（例如 DWD_SALES）'
  const k = form.kind
  if ((k === 'not_null' || k === 'accepted_values' || k === 'freshness') && !form.column_name.trim())
    return '这种检查要靠列名，请填列名'
  if (k === 'unique' && !form.uniqueColumns.trim()) return '唯一性检查至少要一列（多列用逗号分隔，表示联合唯一）'
  if (k === 'accepted_values' && !form.valuesText.trim()) return '枚举值检查至少要给一个允许值'
  if (k === 'freshness' && !(Number(form.maxLagDays) > 0)) return '新鲜度检查的 max_lag_days 要大于 0'
  return ''
}

async function save() {
  if (busy.value) return
  formErr.value = ''
  const invalid = validate()
  if (invalid) {
    formErr.value = invalid
    focusFormErr()
    return
  }
  busy.value = true
  try {
    const body = {
      name: form.name.trim(),
      kind: form.kind,
      table_name: form.table_name.trim(),
      // 后端 column_name 是 String（不接受 null），用空串表示「这种检查不需要列」
      column_name:
        form.kind === 'unique' || form.kind === 'row_count' ? '' : form.column_name.trim(),
      params: buildParams() as Record<string, any>,
      severity: form.severity,
      enabled: form.enabled,
      interval_mins: Number(form.intervalMins) || 0,
    }
    if (form.id) await api.quality.updateCheck(form.id, body)
    else await api.quality.createCheck(body)
    editOpen.value = false
    snap.capture()
    await load()
    toast(form.id ? '检查项已更新' : '检查项已创建')
  } catch (e: any) {
    formErr.value = errText(e)
    focusFormErr()
  } finally {
    busy.value = false
  }
}

async function remove(c: QualityCheck) {
  const ok = await confirmDialog({
    title: `删除检查项「${c.name}」？`,
    message: '删除后该检查项不再执行，它的历史执行结果也会一并清除；此操作不可撤销。',
    danger: true,
    confirmText: '删除',
    cancelText: '取消',
  })
  if (!ok) return
  actionErr.value = ''
  try {
    await api.quality.removeCheck(c.id)
    await load()
    toast('检查项已删除')
  } catch (e: any) {
    actionErr.value = errText(e)
    toastError(e, '删除失败')
  }
}

/* ---------- 立即执行 ---------- */
async function runNow(c: QualityCheck) {
  if (runningId.value !== null) return
  runningId.value = c.id
  actionErr.value = ''
  try {
    const r = await api.quality.run(c.id)
    const ok = r?.ok !== false
    toast(`${c.name}：${ok ? '通过' : '不通过'}${r?.message ? ` · ${r.message}` : ''}`, ok ? 'success' : 'error')
    await load()
  } catch (e: any) {
    actionErr.value = errText(e)
    toastError(e, '执行失败')
  } finally {
    runningId.value = null
  }
}

onMounted(load)
</script>

<template>
  <div class="col">
    <!-- 顶部：汇总 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">数据质量</div>
          <div class="card-sub">检查项定时跑，或点行末「立即执行」手动跑一次。结果落到 quality_result，最近 100 条在下面。</div>
        </div>
        <div class="spacer" />
        <button class="btn btn-sm" :disabled="loading" @click="load">{{ loading ? '加载中…' : '刷新' }}</button>
      </div>
      <div class="grid grid-3">
        <div class="stat">
          <div class="k">检查项</div>
          <div class="v">{{ kpi(stats.total) }}</div>
          <div class="d">启用 {{ checksLoadedOnce ? checks.filter(c => c.enabled).length : '—' }} 个</div>
        </div>
        <div class="stat">
          <div class="k">不通过</div>
          <div class="v" :class="{ bad: kpiReady && (stats.failing || 0) > 0 }">{{ kpi(stats.failing) }}</div>
          <div class="d">按每个检查项最近一次结果算</div>
        </div>
        <div class="stat">
          <div class="k">通过 / 未跑</div>
          <div class="v">{{ kpi(stats.passed) }} <span class="muted small">/ {{ kpi(stats.unrun) }}</span></div>
          <div class="d">未跑 = 还没结果</div>
        </div>
      </div>
      <div v-if="loadErr" class="notice-inline err load-err" role="alert" style="margin-top: 12px">
        <span class="pill err"><span class="dot" />加载不全</span>
        <p class="error-detail small">{{ loadErr }}</p>
        <button type="button" class="btn btn-sm" :disabled="loading" @click="load">{{ loading ? '重试中…' : '重试' }}</button>
      </div>
    </section>

    <!-- 检查项 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">检查项 · {{ checks.length }}</div>
          <div class="card-sub">严重级别只影响告警文案；是否拦截发布由下游消费结果时决定。</div>
        </div>
        <div class="spacer" />
        <button class="btn btn-primary btn-sm" @click="openNew">新建检查项</button>
      </div>

      <div v-if="actionErr" class="notice-inline err" role="alert" style="margin-bottom: 12px">
        <span class="pill err"><span class="dot" />操作失败</span>
        <span class="small">{{ actionErr }}</span>
        <button type="button" class="btn btn-sm btn-ghost" @click="actionErr = ''">知道了</button>
      </div>

      <div v-if="checksErr && checks.length" class="notice-inline err stale-note" role="alert" style="margin-bottom: 12px">
        <span class="pill err"><span class="dot" />刷新失败</span>
        <p class="error-detail small">检查项刷新失败：{{ checksErr }}（以下为上次成功加载的检查项）</p>
        <button type="button" class="btn btn-sm" :disabled="loading" @click="load">{{ loading ? '重试中…' : '重试' }}</button>
      </div>

      <div v-if="loading && !checks.length" class="empty" role="status">
        <div class="small">正在读取检查项…</div>
      </div>
      <div v-else-if="checksErr && !checks.length" class="empty" role="alert">
        <div class="big">检查项读取失败</div>
        <p class="error-detail small">{{ checksErr }}</p>
        <button type="button" class="btn btn-sm" :disabled="loading" @click="load">重试</button>
      </div>
      <div v-else-if="!checks.length" class="empty">
        <div class="big">还没有检查项</div>
        <div class="small">点「新建检查项」。最常用的三个：行数不为 0、主键非空、主键唯一。</div>
      </div>

      <table v-else class="tbl">
        <thead>
          <tr>
            <th>名称</th>
            <th>类型</th>
            <th>表</th>
            <th>参数</th>
            <th>严重级别</th>
            <th>定时</th>
            <th>启用</th>
            <th class="num">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in checks" :key="c.id">
            <td>{{ c.name }}</td>
            <td>{{ kindLabel(c.kind) }}</td>
            <td class="mono">{{ c.table_name }}</td>
            <td class="mono"><div class="ellip" :title="paramsBrief(c)">{{ paramsBrief(c) }}</div></td>
            <td><span class="pill" :class="sevPill(c.severity)"><span class="dot" />{{ sevLabel(c.severity) }}</span></td>
            <td class="mono">{{ c.interval_mins ? `${c.interval_mins} 分钟` : '—' }}</td>
            <td>
              <span class="pill" :class="c.enabled ? 'ok' : 'idle'"><span class="dot" />{{ c.enabled ? '启用' : '停用' }}</span>
            </td>
            <td class="num nowrap">
              <button class="btn btn-sm" :disabled="runningId !== null" @click="runNow(c)">
                {{ runningId === c.id ? '执行中…' : '立即执行' }}
              </button>
              <button class="btn btn-sm btn-ghost" @click="openEdit(c)">编辑</button>
              <button class="btn btn-sm btn-danger" @click="remove(c)">删除</button>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- 最近结果 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">最近结果</div>
          <div class="card-sub">GET /api/quality/results?limit=100</div>
        </div>
        <div class="spacer" />
      </div>

      <div v-if="resultsErr && results.length" class="notice-inline err stale-note" role="alert" style="margin-bottom: 12px">
        <span class="pill err"><span class="dot" />刷新失败</span>
        <p class="error-detail small">最近结果刷新失败：{{ resultsErr }}（以下为上次成功加载的结果）</p>
        <button type="button" class="btn btn-sm" :disabled="loading" @click="load">{{ loading ? '重试中…' : '重试' }}</button>
      </div>

      <div v-if="loading && !results.length" class="empty" role="status">
        <div class="small">正在读取最近结果…</div>
      </div>
      <div v-else-if="resultsErr && !results.length" class="empty" role="alert">
        <div class="big">最近结果读取失败</div>
        <p class="error-detail small">{{ resultsErr }}</p>
        <button type="button" class="btn btn-sm" :disabled="loading" @click="load">重试</button>
      </div>
      <div v-else-if="!results.length && initialLoaded" class="empty">
        <div class="big">还没有执行结果</div>
        <div class="small">点上面任意检查项的「立即执行」，结果会出现在这里。</div>
      </div>

      <table v-else class="tbl">
        <thead>
          <tr>
            <th>时间</th>
            <th>检查项</th>
            <th>结果</th>
            <th>实测值</th>
            <th>期望</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(r, i) in results" :key="r.id ?? i">
            <td class="mono">{{ fmtTime(r.at) }}</td>
            <td>{{ r.check_name || checkName(r.check_id) }}</td>
            <td><span class="pill" :class="r.ok ? 'ok' : 'err'"><span class="dot" />{{ r.ok ? '通过' : '不通过' }}</span></td>
            <td class="mono">{{ r.value ?? '—' }}</td>
            <td class="mono"><div class="ellip" :title="r.expect || ''">{{ r.expect || '—' }}</div></td>
            <td><div class="ellip" :title="r.message || ''">{{ r.message || '—' }}</div></td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- 新建 / 编辑 -->
    <div v-if="editOpen" class="overlay" v-sheet="requestClose" @click.self="requestClose">
      <div class="sheet">
        <div class="sheet-head">
          <div>
            <h2>{{ form.id ? '编辑检查项' : '新建检查项' }}</h2>
            <p class="sub">表名按数据仓库里的物理名填（Doris 里通常是大写）；参数会以 JSON 存进 quality_check.params。</p>
          </div>
          <div class="spacer" />
          <button type="button" class="btn btn-ghost btn-sm" :disabled="closingBlocked()" @click="requestClose">关闭</button>
        </div>

        <div class="sheet-body">
          <fieldset class="plain-fieldset" :disabled="busy">
          <div class="grid2">
            <label class="field"><span>名称</span>
              <input v-model="form.name" class="input" placeholder="DWD_SALES 行数不为 0" />
            </label>
            <label class="field"><span>类型</span>
              <select v-model="form.kind" class="select" @change="onKindChange">
                <option v-for="k in KINDS" :key="k.v" :value="k.v">{{ k.label }}</option>
              </select>
            </label>
          </div>

          <label class="field"><span>表名</span>
            <input v-model="form.table_name" class="input mono" placeholder="DWD_SALES" spellcheck="false" />
          </label>

          <!-- 按类型给不同的参数输入，避免让人手写 JSON -->
          <template v-if="form.kind === 'row_count'">
            <div class="grid2">
              <label class="field"><span>最少行数 min</span>
                <input v-model.number="form.minRows" class="input mono" type="number" min="0" />
              </label>
              <label class="field"><span>最多行数 max（留空 = 不限）</span>
                <input v-model="form.maxRows" class="input mono" type="number" min="0" placeholder="不限" />
              </label>
            </div>
          </template>

          <template v-else-if="form.kind === 'not_null'">
            <label class="field"><span>列名</span>
              <input v-model="form.column_name" class="input mono" placeholder="VBELN" spellcheck="false" />
            </label>
          </template>

          <template v-else-if="form.kind === 'unique'">
            <label class="field"><span>列名（多列用逗号分隔 = 联合唯一）</span>
              <input v-model="form.uniqueColumns" class="input mono" placeholder="VBELN, POSNR" spellcheck="false" />
            </label>
          </template>

          <template v-else-if="form.kind === 'accepted_values'">
            <div class="grid2">
              <label class="field"><span>列名</span>
                <input v-model="form.column_name" class="input mono" placeholder="MANDT" spellcheck="false" />
              </label>
              <label class="field"><span>允许的值（逗号分隔）</span>
                <input v-model="form.valuesText" class="input mono" placeholder="800, 900" spellcheck="false" />
              </label>
            </div>
          </template>

          <template v-else-if="form.kind === 'freshness'">
            <div class="grid2">
              <label class="field"><span>时间列</span>
                <input v-model="form.column_name" class="input mono" placeholder="ERDAT" spellcheck="false" />
              </label>
              <label class="field"><span>允许滞后（天）</span>
                <input v-model.number="form.maxLagDays" class="input mono" type="number" min="1" />
              </label>
            </div>
          </template>

          <div class="grid2">
            <label class="field"><span>定时执行（分钟）</span>
              <input v-model.number="form.intervalMins" class="input mono" type="number" min="0" step="5" />
              <span class="hint">0 = 只在任务跑完后执行；最小 5 分钟</span>
            </label>
            <div class="field">
              <span>当前节奏</span>
              <div class="small muted" style="padding-top: 8px">
                {{ form.intervalMins > 0 ? `每 ${form.intervalMins} 分钟自动执行一次` : '不定时：跟随任务' }}
              </div>
            </div>
          </div>

          <div class="grid2">
            <label class="field"><span>严重级别</span>
              <select v-model="form.severity" class="select">
                <option v-for="s in SEVERITIES" :key="s.v" :value="s.v">{{ s.label }}</option>
              </select>
            </label>
            <div class="field">
              <span>启用</span>
              <label class="sw"><input v-model="form.enabled" type="checkbox" /><span>参与定时检查</span></label>
            </div>
          </div>

          <div class="small muted">
            提交的 params：
            <span class="mono">{{ JSON.stringify(buildParams()) }}</span>
          </div>

          </fieldset>
          <div v-if="formErr" ref="formErrEl" class="field-err form-err" role="alert" tabindex="-1">{{ formErr }}</div>
        </div>

        <div class="sheet-foot">
          <button type="button" class="btn" :disabled="closingBlocked()" @click="requestClose">取消</button>
          <button type="button" class="btn btn-primary" :disabled="busy" @click="save">{{ busy ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>

  </div>
</template>

<style scoped>
/* 卡片/表头/表格/表单用 styles/glass.css 的全局类，本页只补自己的小部件样式 */
.card { margin-bottom: 16px; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 620px) { .grid2 { grid-template-columns: 1fr; } }
.ellip { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.nowrap .btn + .btn { margin-left: 6px; }
.stat .v.bad { color: var(--err-ink); }
.sw { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); color: var(--ink-2); cursor: pointer; padding-top: 6px; }
.sw input { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; }
.sw input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.notice-inline {
  display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap;
  padding: 10px 12px; border-radius: var(--r-md);
  background: var(--surface-2); border: 1px solid var(--line);
}
.notice-inline.err { border-color: rgba(220, 60, 60, 0.28); }
.notice-inline .btn { flex: none; }
.error-detail {
  margin: 0; flex: 1 1 240px; min-width: 0;
  overflow-wrap: anywhere; word-break: break-word; white-space: normal;
  line-height: 1.55; color: var(--err-ink);
}
.empty .error-detail { flex: 0 1 auto; max-width: min(760px, 100%); text-align: center; }
.plain-fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.form-err {
  align-items: flex-start; line-height: 1.5; overflow-wrap: anywhere;
  white-space: normal; padding: 8px 10px; border-radius: 10px;
  background: rgba(208, 59, 87, 0.07); border: 1px solid rgba(208, 59, 87, 0.2);
}
.form-err:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
