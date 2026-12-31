<script setup lang="ts">
/**
 * 指标 · 语义层（v0.8.0）
 *
 * 左边列表做管理（增删改），右边是「试算」：选维度 + 日期区间 → 后端生成 SQL 并返回数据。
 * 约定见 docs/CHANGES_V080.md：
 *   GET  /api/metrics                     列表
 *   POST /api/metrics   PUT/DELETE ...    增删改
 *   POST /api/metrics/{id}/query          {dims, from:"YYYYMMDD", to:"YYYYMMDD", filters}
 *                                          → {sql, columns, rows, ms}
 */
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { api, metricDims, type Metric, type MetricQueryOut } from '../api'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import { useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'
import { session } from '../lib/auth'
import { can, denyReason } from '../lib/authz'

const metrics = ref<Metric[]>([])
const loading = ref(false)
const loadErr = ref('')

// FE-05：指标页是 viewer 唯一可读业务页；写操作（POST/PUT/DELETE /api/metrics 与 /preview）为 Admin-only。
// 试算/查询（POST /api/metrics/{id}/query、GET /api/metrics/{id}/sql）是 Member，viewer 仍可用，不在此禁用。
const canWriteMetrics = computed(() => can('metrics.write', session.value))
const metricsWriteDeny = computed(() => (canWriteMetrics.value ? '' : denyReason('metrics.write', session.value)))

const trialId = ref<number | null>(null)
const trialMetric = computed(() => metrics.value.find(m => m.id === trialId.value) || null)
const trialDims = computed(() => metricDims(trialMetric.value))
const picked = ref<string[]>([])
const fromDay = ref(defaultDay(-7))
const toDay = ref(defaultDay(0))
const probing = ref(false)
const probeErr = ref('')
const result = ref<MetricQueryOut | null>(null)

const editOpen = ref(false)
const busy = ref(false)
const formErr = ref('')
const actionErr = ref('')
const editing = reactive({
  id: 0,
  name: '',
  title: '',
  model: '',
  expr: '',
  dimsText: '',
  dateCol: '',
  format: '',
  remark: '',
  enabled: true,
  filters: null as Record<string, string> | null,
})

/* ---------- 弹窗离开守卫（FE-04）：脏确认 + 保存中禁止关闭/编辑 + 失败错误聚焦 ---------- */
const formErrEl = ref<HTMLElement | null>(null)
const snap = useFormSnapshot(() => ({ ...editing }))
const { requestClose, closingBlocked } = useFormDialogGuard({
  open: () => editOpen.value,
  busy: () => busy.value,
  isDirty: () => snap.isDirty(),
  label: () => (editing.id ? '编辑指标' : '新建指标'),
  onClose: () => {
    editOpen.value = false
    formErr.value = ''
    snap.capture()
  },
})
function focusFormErr() {
  void nextTick(() => formErrEl.value?.focus())
}
function failForm(msg: string) {
  formErr.value = msg
  focusFormErr()
}

/* ---------- 日期 ---------- */
function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function defaultDay(offset: number): string {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return ymd(d)
}
/** 输入框的 2025-12-01 → 契约里的 20251201 */
function compact(day: string): string {
  return day.replace(/-/g, '')
}

/* ---------- 列表 ---------- */
async function load() {
  loading.value = true
  loadErr.value = ''
  try {
    metrics.value = await api.metrics.list()
    if (trialId.value && !metrics.value.some(m => m.id === trialId.value)) trialId.value = null
    if (!trialId.value && metrics.value.length) pick(metrics.value[0])
  } catch (e) {
    metrics.value = []
    loadErr.value = errText(e)
  } finally {
    loading.value = false
  }
}

function errText(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === 'object' && e && 'message' in e ? (e as { message?: unknown }).message : e
  const m = String(raw || '未知错误')
  if (m.includes('404')) return `接口不存在（HTTP 404）：后端 v0.8.0 的 /api/metrics 可能还没实现`
  return m
}

function pick(m: Metric) {
  if (trialId.value === m.id) return
  probeGeneration++
  probing.value = false
  trialId.value = m.id
  picked.value = metricDims(m)
  result.value = null
  probeErr.value = ''
}

/* ---------- 新建 / 编辑 ---------- */
function openNew() {
  if (!canWriteMetrics.value) return
  formErr.value = ''
  editing.id = 0
  editing.name = ''
  editing.title = ''
  editing.model = ''
  editing.expr = ''
  editing.dimsText = ''
  editing.dateCol = ''
  editing.format = ''
  editing.remark = ''
  editing.enabled = true
  editing.filters = null
  snap.capture()
  editOpen.value = true
}
function openEdit(m: Metric) {
  if (!canWriteMetrics.value) return
  formErr.value = ''
  editing.id = m.id
  editing.name = m.name
  editing.title = m.title || ''
  editing.model = m.model
  editing.expr = m.expr
  editing.dimsText = metricDims(m).join(', ')
  editing.dateCol = m.date_col || ''
  editing.format = m.format || ''
  editing.remark = m.remark || ''
  editing.enabled = m.enabled
  editing.filters = m.filters && typeof m.filters === 'object' ? m.filters : null
  snap.capture()
  editOpen.value = true
}

async function save() {
  if (busy.value) return
  if (!canWriteMetrics.value) {
    failForm(metricsWriteDeny.value)
    return
  }
  formErr.value = ''
  const name = editing.name.trim()
  const model = editing.model.trim()
  const expr = editing.expr.trim()
  if (!name) return failForm('名称必填（接口里用它引用这个指标）')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return failForm('名称只能字母/数字/下划线，且不能以数字开头（会拼进 SQL 的 AS 别名）')
  if (!model) return failForm('模型必填（表名或视图名）')
  if (!expr) return failForm('表达式必填，例如 SUM(NETWR)')
  const dims = editing.dimsText.split(',').map(s => s.trim()).filter(Boolean)
  busy.value = true
  try {
    const body = {
      name,
      title: editing.title.trim(),
      model,
      expr,
      dims,
      // 后端 filters 是 BTreeMap（不接受 null），空也要给 {}
      filters: editing.filters && Object.keys(editing.filters).length ? editing.filters : {},
      // 后端 format/remark/date_col 是 String（不接受 null），空值给空串
      date_col: editing.dateCol.trim(),
      format: editing.format.trim(),
      remark: editing.remark.trim(),
      enabled: editing.enabled,
    }
    if (editing.id) await api.metrics.update(editing.id, body)
    else await api.metrics.create(body)
    editOpen.value = false
    snap.capture()
    await load()
    toast(editing.id ? '指标已更新' : '指标已创建')
  } catch (e) {
    failForm(errText(e))
  } finally {
    busy.value = false
  }
}

async function remove(m: Metric) {
  if (!canWriteMetrics.value) return
  const ok = await confirmDialog({
    title: `删除指标「${m.title || m.name}」？`,
    message: '删除后，Data API、问数等下游将无法再引用这个指标；此操作不可撤销。',
    danger: true,
    confirmText: '删除',
    cancelText: '取消',
  })
  if (!ok) return
  actionErr.value = ''
  try {
    await api.metrics.remove(m.id)
    if (trialId.value === m.id) {
      trialId.value = null
      result.value = null
    }
    await load()
    toast('指标已删除')
  } catch (e) {
    actionErr.value = errText(e)
    toastError(e, '删除失败')
  }
}

/* ---------- 试算 ---------- */
let probeGeneration = 0
async function probe() {
  const m = trialMetric.value
  if (!m) return
  probeErr.value = ''
  result.value = null
  if (!fromDay.value || !toDay.value) {
    probeErr.value = '请选择日期区间'
    return
  }
  if (compact(fromDay.value) > compact(toDay.value)) {
    probeErr.value = '开始日期不能晚于结束日期'
    return
  }
  probing.value = true
  const generation = ++probeGeneration
  try {
    const r = await api.metrics.query(m.id, {
      dims: picked.value,
      from: compact(fromDay.value),
      to: compact(toDay.value),
    })
    if (generation !== probeGeneration) return
    result.value = r
  } catch (e) {
    if (generation !== probeGeneration) return
    probeErr.value = errText(e)
  } finally {
    if (generation === probeGeneration) probing.value = false
  }
}

function cell(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('zh-CN') : Number(v).toFixed(2)
  if (typeof v === 'boolean') return v ? '是' : '否'
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** 后端契约是 rows: [[…]]；也兼容 [{col: val}] 的对象行，按表头列名取值 */
function colVal(row: unknown, col: string, j: number): unknown {
  if (Array.isArray(row)) return row[j]
  if (row && typeof row === 'object') return (row as Record<string, unknown>)[col]
  return row
}

const resultCols = computed(() => result.value?.columns ?? [])
const resultRows = computed(() => result.value?.rows ?? [])

onMounted(load)
</script>

<template>
  <div class="col">
    <div class="mecols">
      <!-- 列表 + 管理 -->
      <section class="card">
        <div class="card-head">
          <div>
            <div class="card-title">指标 · 语义层</div>
            <div class="card-sub">指标 = 模型 + 表达式 + 维度。下游的 Data API / 问数都引用这里的 name，改口径只改一处。</div>
          </div>
          <div class="spacer" />
          <button class="btn btn-sm" :disabled="loading" @click="load">{{ loading ? '加载中…' : '刷新' }}</button>
          <button type="button" class="btn btn-primary btn-sm" :disabled="!canWriteMetrics" :title="metricsWriteDeny" @click="openNew">新建指标</button>
        </div>

        <div v-if="actionErr" class="notice-inline err" role="alert">
          <span class="pill err"><span class="dot" />操作失败</span>
          <span class="small">{{ actionErr }}</span>
          <button type="button" class="btn btn-sm btn-ghost" @click="actionErr = ''">知道了</button>
        </div>
        <div v-if="loadErr" class="notice-inline err">
          <span class="pill err"><span class="dot" />取不到指标列表</span>
          <span class="small">{{ loadErr }}</span>
        </div>
        <div v-else-if="!metrics.length && !loading" class="empty">
          <div class="big">还没有指标</div>
          <div class="small">点右上角「新建指标」。例子：name=<b class="mono">sales_amount</b>，model=<b class="mono">dwd_sales</b>，
            expr=<b class="mono">SUM(netwr)</b>，dims=<b class="mono">vkorg, kunnr</b>。</div>
        </div>

        <table v-else class="tbl">
          <thead>
            <tr>
              <th>名称</th>
              <th>标题</th>
              <th>模型</th>
              <th>表达式</th>
              <th>维度</th>
              <th>启用</th>
              <th class="num">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="m in metrics"
              :key="m.id"
              class="pickrow"
              :class="{ on: trialId === m.id }"
              @click="pick(m)"
            >
              <td class="mono">
                <!-- FE-03：行不再 role=button/tabindex/keydown；名称是真正的按钮，Enter/Space 由原生按钮触发，
                     不会吞掉同行「编辑/删除」按钮的键盘激活，也保留表格行/列语义。 -->
                <button
                  type="button"
                  class="metric-name-btn"
                  :aria-pressed="trialId === m.id"
                  @click.stop="pick(m)"
                >{{ m.name }}</button>
              </td>
              <td>{{ m.title || '—' }}</td>
              <td class="mono">{{ m.model }}</td>
              <td class="mono"><div class="ellip" :title="m.expr">{{ m.expr }}</div></td>
              <td>
                <template v-if="metricDims(m).length">
                  <span v-for="d in metricDims(m)" :key="d" class="tag">{{ d }}</span>
                </template>
                <span v-else class="muted small">—</span>
              </td>
              <td>
                <span class="pill" :class="m.enabled ? 'ok' : 'idle'"><span class="dot" />{{ m.enabled ? '启用' : '停用' }}</span>
              </td>
              <td class="num nowrap" @click.stop>
                <button type="button" class="btn btn-sm btn-ghost" :disabled="!canWriteMetrics" :title="metricsWriteDeny" @click.stop="openEdit(m)">编辑</button>
                <button type="button" class="btn btn-sm btn-danger" :disabled="!canWriteMetrics" :title="metricsWriteDeny" @click.stop="remove(m)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <!-- 试算 -->
      <section class="card trial">
        <div class="card-head">
          <div>
            <div class="card-title">试算</div>
            <div class="card-sub">
              <template v-if="trialMetric">
                {{ trialMetric.title || trialMetric.name }} · <span class="mono">{{ trialMetric.model }}</span>
              </template>
              <template v-else>先在左边点一个指标</template>
            </div>
          </div>
        </div>

        <div v-if="!trialMetric" class="empty">
          <div class="big">没有选中指标</div>
          <div class="small">选好指标后在这里挑维度、选日期，点「试算」会同时给出数据与生成的 SQL。</div>
        </div>

        <template v-else>
          <div class="field">
            <span>维度（留空 = 只出汇总值）</span>
            <div class="dims">
              <label v-for="d in trialDims" :key="d" class="chipbox">
                <input v-model="picked" type="checkbox" :value="d" />
                <span>{{ d }}</span>
              </label>
              <span v-if="!trialDims.length" class="small muted">这个指标没配维度</span>
            </div>
          </div>

          <div class="grid2">
            <label class="field"><span>开始日期</span>
              <input v-model="fromDay" class="input" type="date" />
            </label>
            <label class="field"><span>结束日期</span>
              <input v-model="toDay" class="input" type="date" />
            </label>
          </div>

          <div class="row trial-act">
            <button class="btn btn-primary btn-sm" :disabled="probing" @click="probe">
              {{ probing ? '试算中…' : '试算' }}
            </button>
            <span class="small muted">发到后端的是 <span class="mono">{{ compact(fromDay) }} ~ {{ compact(toDay) }}</span></span>
          </div>

          <div v-if="probeErr" class="notice-inline err">
            <span class="pill err"><span class="dot" />试算失败</span>
            <span class="small">{{ probeErr }}</span>
          </div>

          <template v-if="result">
            <div class="resmeta small muted">
              {{ resultRows.length }} 行 · {{ result.ms != null ? `${result.ms} ms` : '耗时未知' }}
              <span v-if="!resultRows.length"> · 这个区间没数据</span>
            </div>
            <div class="reswrap">
              <table class="tbl">
                <thead>
                  <tr><th v-for="c in resultCols" :key="c">{{ c }}</th></tr>
                </thead>
                <tbody>
                  <tr v-for="(r, i) in resultRows" :key="i">
                    <td v-for="(c, j) in resultCols" :key="j">{{ cell(colVal(r, c, j)) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="sqlhead small muted">生成的 SQL</div>
            <pre class="code sqlbox">{{ result.sql }}</pre>
          </template>
        </template>
      </section>
    </div>

    <!-- 新建 / 编辑 -->
    <div v-if="editOpen" class="overlay" v-sheet="requestClose" @click.self="requestClose">
      <div class="sheet">
        <div class="sheet-head">
          <div>
            <h2>{{ editing.id ? '编辑指标' : '新建指标' }}</h2>
            <p class="sub">name 是给下游引用用的稳定标识，建好后尽量别改；口径改在 expr 里。</p>
          </div>
          <div class="spacer" />
          <button type="button" class="btn btn-ghost btn-sm" :disabled="closingBlocked()" @click="requestClose">关闭</button>
        </div>

        <div class="sheet-body">
          <fieldset class="plain-fieldset" :disabled="busy">
          <div class="grid2">
            <label class="field"><span>名称 name</span>
              <input v-model="editing.name" class="input mono" placeholder="sales_amount" spellcheck="false" />
            </label>
            <label class="field"><span>标题 title</span>
              <input v-model="editing.title" class="input" placeholder="销售额（含税）" />
            </label>
          </div>

          <label class="field"><span>模型 model</span>
            <input v-model="editing.model" class="input mono" placeholder="dwd_sales" spellcheck="false" />
          </label>

          <label class="field"><span>表达式 expr</span>
            <input v-model="editing.expr" class="input mono" placeholder="SUM(netwr)" spellcheck="false" />
          </label>

          <label class="field"><span>维度 dims</span>
            <input v-model="editing.dimsText" class="input mono" placeholder="vkorg, kunnr（逗号分隔，可留空）" spellcheck="false" />
          </label>

          <label class="field"><span>时间列 date_col（可选）</span>
            <input v-model="editing.dateCol" class="input mono" placeholder="erdat（YYYYMMDD 字符串列，留空则日期区间不生效）" spellcheck="false" />
          </label>

          <div class="grid2">
            <label class="field"><span>格式化 format（可选）</span>
              <input v-model="editing.format" class="input mono" placeholder="0.00 / ¥#,##0" />
            </label>
            <label class="field"><span>备注 remark（可选）</span>
              <input v-model="editing.remark" class="input" placeholder="口径说明、负责人…" />
            </label>
          </div>

          <label class="sw"><input v-model="editing.enabled" type="checkbox" /><span>启用这个指标</span></label>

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
.mecols {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(330px, 1fr);
  gap: var(--gap-page);
  align-items: start;
}
@media (max-width: 1120px) {
  .mecols { grid-template-columns: minmax(0, 1fr); }
}
.card { margin-bottom: 16px; }
/* 卡片/表头/表单这些物料直接用 styles/glass.css 的全局类，这里只补本页布局，避免出现第二套卡片样式 */
.ellip { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pickrow { cursor: pointer; }
.pickrow:hover td { background: var(--hover); }
.pickrow.on td { background: rgba(82, 111, 93, 0.07); }
.metric-name-btn {
  max-width: 100%; padding: 2px 4px; margin: -2px -4px;
  border: 0; border-radius: 6px; background: transparent;
  color: inherit; font: inherit; text-align: left; cursor: pointer;
  overflow-wrap: anywhere;
}
.metric-name-btn:hover { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.metric-name-btn:active { opacity: .72; }
.metric-name-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.metric-name-btn[aria-pressed="true"] { font-weight: 640; }
.plain-fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.form-err {
  align-items: flex-start; line-height: 1.5; overflow-wrap: anywhere;
  white-space: normal; padding: 8px 10px; border-radius: 10px;
  background: rgba(208, 59, 87, 0.07); border: 1px solid rgba(208, 59, 87, 0.2);
}
.form-err:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.nowrap { white-space: nowrap; }
.nowrap .btn + .btn { margin-left: 6px; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 620px) { .grid2 { grid-template-columns: 1fr; } }
.sw { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); color: var(--ink-2); cursor: pointer; margin: 2px 0 6px; }
.sw input { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; }
.sw input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.dims { display: flex; flex-wrap: wrap; gap: 6px; }
.chipbox {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 11px; border-radius: 999px;
  background: var(--surface-2); border: 1px solid var(--line);
  font-size: var(--fs-sm); color: var(--ink-2); cursor: pointer;
  transition: background 0.15s var(--ease), border-color 0.15s var(--ease), transform 0.12s var(--ease);
}
.chipbox:hover { background: var(--hover); border-color: var(--line-strong); }
.chipbox:active { transform: scale(0.985); }
.chipbox:has(input:checked) { background: rgba(82, 111, 93, 0.1); border-color: rgba(82, 111, 93, 0.34); color: var(--accent); }
.chipbox input { width: 13px; height: 13px; accent-color: var(--accent); cursor: pointer; }
.chipbox input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.trial-act { display: flex; align-items: center; gap: 10px; margin: 4px 0 12px; }
.resmeta { margin-bottom: 6px; }
.reswrap { max-height: 300px; overflow: auto; border-radius: var(--r-md); border: 1px solid var(--line); }
.reswrap .tbl th { background: var(--surface-2); }
.sqlhead { margin: 14px 0 6px; }
.sqlbox { max-height: 220px; overflow: auto; margin: 0; white-space: pre-wrap; word-break: break-word; }
.notice-inline {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 10px 12px; border-radius: var(--r-md);
  background: var(--surface-2); border: 1px solid var(--line); margin-bottom: 12px;
}
.notice-inline.err { border-color: rgba(220, 60, 60, 0.28); }
</style>
