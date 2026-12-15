<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api, type ColumnInfo, type Connection, type DdlItem, type DepTable, type HanaObject, type JobTable, type PreviewItem, type TableInfo } from '../api'
import { copyText as copy } from '../clipboard'

const router = useRouter()
const route = useRoute()
const editId = computed(() => (route.params.id ? Number(route.params.id) : null))

const conns = ref<Connection[]>([])
const schemas = ref<string[]>([])
const tables = ref<TableInfo[]>([])
const selected = ref<JobTable[]>([])
const active = ref<JobTable | null>(null)
const cols = ref<ColumnInfo[]>([])
const preview = ref<PreviewItem[] | null>(null)
const ddls = ref<DdlItem[] | null>(null)
const tQ = ref('')
const tTotal = ref(0)
const tBusy = ref(false)
let tTimer: any = null
const nameInput = ref<HTMLInputElement | null>(null)
const srcSel = ref<HTMLSelectElement | null>(null)
const dstSel = ref<HTMLSelectElement | null>(null)
const badField = ref('')
const busy = ref('')
const err = ref('')

// ---- 关联同步：本表跟着另一张主表的增量走 ----
const linkTarget = ref<JobTable | null>(null)
const linkForm = reactive({ table: '', col: '', self: '', extra: '' })
function openLink(t: JobTable) {
  linkTarget.value = t
  linkForm.table = t.link_table || ''
  linkForm.col = t.link_col || ''
  linkForm.self = t.link_self || ''
  linkForm.extra = t.where_condition || ''
}
function linkLabel(t: JobTable) {
  if (!t.link_table || !t.link_col || !t.link_self) return '—'
  return `${t.link_table}.${t.link_col} → ${t.link_self}`
}
function linkPreview() {
  const lt = linkForm.table || '主表'
  const lc = linkForm.col || '键'
  const ls = linkForm.self || '本表键'
  const pw = (selected.value.find(x => x.source_table === linkForm.table)?.where_condition || '1 = 1').trim()
  const extra = linkForm.extra.trim()
  const sub = `"${ls}" IN (SELECT "${lc}" FROM ${lt} WHERE ${pw || '1 = 1'})`
  return extra ? `(${sub}) AND (${extra})` : sub
}
function saveLink() {
  const t = linkTarget.value
  if (!t) return
  t.link_table = linkForm.table.trim() || null
  t.link_col = linkForm.col.trim() || null
  t.link_self = linkForm.self.trim() || null
  t.where_condition = linkForm.extra.trim() || null
  linkTarget.value = null
}
function clearLink(t: JobTable) {
  t.link_table = null
  t.link_col = null
  t.link_self = null
}

// ---- 视图 / 存储过程 → 自动带出它用到的基础表 ----
const objKind = ref<'table' | 'view' | 'proc'>('table')
const objects = ref<HanaObject[]>([])
const oTotal = ref(0)
const oQ = ref('')
const oBusy = ref(false)
let oTimer: any = null
const depsOf = ref('')
const deps = ref<DepTable[] | null>(null)
const depsUnresolved = ref<string[]>([])
const depsBusy = ref(false)
const depsErr = ref('')

// 列元数据缓存：HANA 上一次取列要 150ms 左右，来回切表时没必要重复请求
const colCache = new Map<string, { t: number; v: ColumnInfo[] }>()
const COL_TTL = 5 * 60 * 1000

async function fetchCols(conn: number, schema: string, table: string): Promise<ColumnInfo[]> {
  const key = `${conn}|${schema}|${table}`
  const hit = colCache.get(key)
  if (hit && Date.now() - hit.t < COL_TTL) return hit.v
  const v = await api.conns.columns(conn, schema, table)
  colCache.set(key, { t: Date.now(), v })
  return v
}

const form = reactive({
  name: '',
  source_conn_id: 0,
  target_conn_id: 0,
  target_db: '',
  cron: '',
  enabled: false,
  parallelism: 4,
  verify_rows: false,
  /** v0.8.0：SLA 分钟数（0=不检查）、连续失败几次才告警 */
  sla_minutes: 0,
  alert_after_fails: 3,
  notify: '',
})
const schema = ref('')

const src = computed(() => conns.value.find(c => c.id === form.source_conn_id))
const dst = computed(() => conns.value.find(c => c.id === form.target_conn_id))
const selectedNames = computed(() => new Set(selected.value.map(t => t.source_table)))

/** 选了目标连接就把它的默认库带进「目标库」：留空会拼出 /api//表名/_stream_load，
 *  Doris 直接 400，而旧版把错误盖成「已取消」，看上去像卡住不写数。 */
function pickTarget() {
  badField.value === 'dst' && (badField.value = '')
  const d = conns.value.find(c => c.id === form.target_conn_id)
  if (d && !form.target_db.trim() && d.database) form.target_db = d.database
}

/** 宽表全列同步会明显变慢：实测 328 列 ≈ 2.1k 行/秒，30 列 ≈ 10.8k 行/秒 */
const wideWarn = computed(() => {
  const wide = selected.value
    .filter(t => t.all_columns && t.columns.length > 80)
    .sort((a, b) => b.columns.length - a.columns.length)[0]
  if (!wide) return ''
  return `${wide.source_table} 有 ${wide.columns.length} 列`
})

onMounted(async () => {
  // 连接列表与任务详情互不依赖，先并行发出，少等一个 RTT
  const [cs, job] = await Promise.all([
    api.conns.list(),
    editId.value ? api.jobs.get(editId.value) : Promise.resolve(null),
  ])
  conns.value = cs
  if (!form.target_conn_id) {
    const d = cs.find(c => c.kind === 'doris')
    if (d) { form.target_conn_id = d.id; pickTarget() }
  }
  if (job) await applyJob(job)
  else if (!form.source_conn_id) {
    // 新建任务时先把源连接、Schema、表清单自动挑好，省得进来一片空白
    const s = conns.value.find(c => c.kind !== 'doris')
    if (s) {
      form.source_conn_id = s.id
      await loadSchemas()
      schema.value = schemas.value.includes('SAPHANADB') ? 'SAPHANADB' : (schemas.value[0] ?? '')
      await loadTables()
    }
  }
})

async function loadJob(id: number) {
  await applyJob(await api.jobs.get(id))
}

async function applyJob(j: any) {
  form.name = j.name
  form.source_conn_id = j.source_conn_id
  form.target_conn_id = j.target_conn_id
  form.target_db = j.target_db
  form.cron = j.cron ?? ''
  form.enabled = j.enabled
  form.parallelism = j.parallelism
  form.verify_rows = !!j.verify_rows
  form.sla_minutes = j.sla_minutes ?? 0
  form.alert_after_fails = j.alert_after_fails ?? 3
  form.notify = j.notify ?? ''
  selected.value = j.tables
  if (j.tables.length) {
    schema.value = j.tables[0].source_schema
    await loadSchemas()
    await loadTables()
  }
}

async function loadSchemas() {
  if (!form.source_conn_id) return
  busy.value = 'schemas'
  try { schemas.value = await api.conns.schemas(form.source_conn_id); err.value = '' }
  catch (e: any) { err.value = e.message }
  finally { busy.value = '' }
}
async function loadTables() {
  if (!form.source_conn_id || !schema.value) return
  busy.value = 'tables'
  tBusy.value = true
  try {
    const page = await api.conns.tables(form.source_conn_id, schema.value, tQ.value, 200)
    tables.value = page.items
    tTotal.value = page.total
    err.value = ''
  } catch (e: any) { err.value = e.message }
  finally { busy.value = ''; tBusy.value = false }
}
function searchLater() {
  clearTimeout(tTimer)
  tTimer = setTimeout(() => loadTables(), 320)
}
/** 切 Schema 时，当前页签是表就刷表，是视图/过程就刷对象 */
function onSchemaChange() {
  depsOf.value = ''
  deps.value = null
  if (objKind.value === 'table') loadTables()
  else loadObjects()
}
watch(() => form.source_conn_id, async () => { form.source_conn_id && (await loadSchemas()) })

function addTableByName(sch: string, name: string) {
  if (selected.value.some(x => x.source_table === name)) return
  selected.value.push({
    source_schema: sch, source_table: name, target_table: name,
    columns: [], all_columns: true, where_condition: '', load_mode: 'full', slice_column: null, slice_days: 2,
  })
  // 顺手把列取回来：右上角能立刻显示列数、宽表提示也才准，点开配置是瞬间的
  enqueueCols(sch, name)
}

// 取列是打到生产库 HANA 的，一次「全部加入」可能是几十张表，
// 不能一把并发出去把连接打满，这里限 3 个并发。
const colQueue: Array<() => Promise<void>> = []
let colActive = 0
function enqueueCols(sch: string, name: string) {
  colQueue.push(async () => {
    try {
      const cs = await fetchCols(form.source_conn_id, sch, name)
      const t = selected.value.find(x => x.source_table === name)
      if (t && !t.columns.length) {
        t.columns = cs.map(c => ({ src: c.name, dst: c.name, data_type: c.data_type }))
        t.all_columns = true
      }
    } catch { /* 取列失败不影响加入，点开配置时会再试 */ }
  })
  pumpCols()
}
function pumpCols() {
  while (colActive < 3 && colQueue.length) {
    const job = colQueue.shift()!
    colActive++
    job().finally(() => { colActive--; pumpCols() })
  }
}

function toggleTable(t: TableInfo) {
  const i = selected.value.findIndex(x => x.source_table === t.name)
  if (i >= 0) selected.value.splice(i, 1)
  else addTableByName(t.schema, t.name)
}

// ---- 视图 / 存储过程 ----
function switchKind(k: 'table' | 'view' | 'proc') {
  objKind.value = k
  depsOf.value = ''
  deps.value = null
  depsErr.value = ''
  oQ.value = ''
  // 先清空，避免切页签时看到上一个页签的列表（会以为是存储过程名）
  objects.value = []
  oTotal.value = 0
  if (k === 'table') loadTables()
  else loadObjects()
}

async function loadObjects() {
  if (!form.source_conn_id || !schema.value || objKind.value === 'table') return
  oBusy.value = true
  try {
    const kind = objKind.value === 'proc' ? 'procedure' : 'view'
    const page = await api.conns.objects(form.source_conn_id, schema.value, kind, oQ.value, 200)
    objects.value = page.items
    oTotal.value = page.total
    err.value = ''
  } catch (e: any) { err.value = e.message }
  finally { oBusy.value = false }
}
function searchObjLater() {
  clearTimeout(oTimer)
  oTimer = setTimeout(() => loadObjects(), 320)
}

async function openDeps(o: HanaObject) {
  depsBusy.value = true
  depsOf.value = o.name
  deps.value = null
  depsUnresolved.value = []
  depsErr.value = ''
  try {
    const r = await api.conns.objectDeps(form.source_conn_id, schema.value, o.name)
    deps.value = r.items
    depsUnresolved.value = r.unresolved
  } catch (e: any) { depsErr.value = e.message }
  finally { depsBusy.value = false }
}

/** 把解析出来的表全部加到右边的已选表 */
function addAllDeps() {
  for (const d of deps.value ?? []) addTableByName(d.schema, d.name)
}

async function openConfig(t: JobTable) {
  active.value = t
  try {
    cols.value = await fetchCols(form.source_conn_id, t.source_schema, t.source_table)
    if (!t.columns.length) {
      t.columns = cols.value.map(c => ({ src: c.name, dst: c.name, data_type: c.data_type }))
      t.all_columns = true
    }
  } catch (e: any) { err.value = e.message }
}

function colOn(name: string) {
  return !!active.value?.columns.find(c => c.src === name)
}
function toggleCol(name: string, type: string) {
  const t = active.value!
  const i = t.columns.findIndex(c => c.src === name)
  if (i >= 0) t.columns.splice(i, 1)
  else t.columns.push({ src: name, dst: name, data_type: type })
  t.all_columns = t.columns.length === cols.value.length
}
function selectAllCols() {
  const t = active.value!
  t.columns = cols.value.map(c => ({ src: c.name, dst: c.name, data_type: c.data_type }))
  t.all_columns = true
}
function clearCols() {
  active.value!.columns = []
  active.value!.all_columns = false
}

function payload() {
  return {
    ...form,
    // v0.8.0：0 = 不检查 SLA；连续失败次数兜底 3（避免空字符串/NaN 打到后端）
    sla_minutes: Math.max(0, Number(form.sla_minutes) || 0),
    alert_after_fails: Math.max(1, Number(form.alert_after_fails) || 3),
    cron: form.cron || null,
    notify: form.notify || null,
    tables: selected.value.map(t => ({ ...t, where_condition: t.where_condition || null })),
  }
}

async function doPreview() {
  busy.value = 'preview'
  try { preview.value = await api.jobs.preview(payload()); err.value = '' }
  catch (e: any) { err.value = e.message }
  finally { busy.value = '' }
}
async function doDdl() {
  busy.value = 'ddl'
  try { ddls.value = await api.jobs.ddlPreview(payload()); err.value = '' }
  catch (e: any) { err.value = e.message }
  finally { busy.value = '' }
}
async function copyText(s: string) { await copy(s) }

/** 校验失败时把出问题的控件滚到眼前并聚焦——只弹一句话等于让人自己找 */
function flag(el: HTMLElement | null, field: string, msg: string) {
  badField.value = field
  err.value = msg
  if (el) {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setTimeout(() => el.focus({ preventScroll: true }), 120)
  }
}

async function save() {
  badField.value = ''
  if (!form.name.trim()) return flag(nameInput.value, 'name', '请填写任务名称')
  if (!form.source_conn_id) return flag(srcSel.value, 'src', '请选择源连接')
  if (!form.target_conn_id) return flag(dstSel.value, 'dst', '请选择目标连接（Doris）')
  if (!selected.value.length) return flag(null, 'tables', '至少选择一张要同步的表')
  busy.value = 'save'
  try {
    if (editId.value) await api.jobs.update(editId.value, payload())
    else await api.jobs.create(payload())
    router.push('/jobs')
  } catch (e: any) { err.value = e.message; alert(e.message) }
  finally { busy.value = '' }
}
</script>

<template>
  <div class="col">
    <div v-if="err" class="card"><span class="pill err"><span class="dot" />{{ err }}</span></div>

    <!-- 任务名称放在最上面：它是保存的前置条件，埋在「目标与调度」里会让人找不到
         （窗口一矮就滚出视口，点保存只弹一句「请填写任务名称」） -->
    <section class="card">
      <div class="row" style="gap:14px; align-items:flex-end; flex-wrap:wrap">
        <label class="field" style="flex:1 1 320px; max-width:520px">
          <span>任务名称</span>
          <input
            ref="nameInput"
            class="input"
            :class="{ bad: badField === 'name' }"
            v-model="form.name"
            placeholder="HANA 主数据同步"
            @input="badField === 'name' && (badField = '')"
          />
        </label>
        <div class="small muted" style="padding-bottom:8px">
          一个任务可包含多张表；表之间互不依赖，失败可单表重跑
        </div>
      </div>
      <div v-if="badField === 'name'" class="field-err">请填写任务名称</div>
    </section>

    <div class="grid" style="grid-template-columns: 330px minmax(0,1fr); align-items:start">
      <!-- 源 -->
      <section class="card">
        <div class="card-title" style="margin-bottom:12px">源端</div>
        <div class="col">
          <label class="field"><span>源连接</span>
            <select ref="srcSel" class="select" :class="{ bad: badField === 'src' }" v-model.number="form.source_conn_id" @change="badField === 'src' && (badField = '')">
              <option :value="0" disabled>选择连接</option>
              <option v-for="c in conns.filter(c => c.kind !== 'doris')" :key="c.id" :value="c.id">{{ c.name }} · {{ c.host }}</option>
            </select>
          </label>
          <label class="field"><span>Schema</span>
            <select class="select" v-model="schema" @change="onSchemaChange" :disabled="!schemas.length">
              <option value="" disabled>{{ busy === 'schemas' ? '加载中…' : '选择 Schema' }}</option>
              <option v-for="s in schemas" :key="s" :value="s">{{ s }}</option>
            </select>
          </label>

          <div class="hr" />
          <div class="segmented" v-if="src && src.kind === 'hana'">
            <button :class="['seg', objKind === 'table' ? 'on' : '']" @click="switchKind('table')">表</button>
            <button :class="['seg', objKind === 'view' ? 'on' : '']" @click="switchKind('view')">视图</button>
            <button :class="['seg', objKind === 'proc' ? 'on' : '']" @click="switchKind('proc')">存储过程</button>
          </div>

          <!-- 表：直接勾选 -->
          <template v-if="objKind === 'table'">
            <input class="input" v-model="tQ" @input="searchLater" aria-label="搜索表名" placeholder="搜索表名，如 T001 或 /SAPAPO/" style="height:32px" />
            <div class="row"><span class="small muted">共 {{ tTotal.toLocaleString() }} 张，显示前 {{ tables.length }}</span><div class="spacer" /><span v-if="busy === 'tables'" class="small muted">加载中…</span></div>
            <div class="tbl-scroll">
              <div v-for="t in tables" :key="t.name" class="tbl-row" :class="{ on: selectedNames.has(t.name) }" @click="toggleTable(t)">
                <span class="check" :class="{ on: selectedNames.has(t.name) }" />
                <span class="grow mono" style="font-size:var(--fs-md)">{{ t.name }}</span>
                <span class="small muted">{{ t.rows != null ? t.rows.toLocaleString() : '' }}</span>
              </div>
              <div v-if="!tables.length" class="small muted" style="padding:10px 4px">{{ src ? (tQ ? '没有匹配的表' : '选择 Schema 后加载表') : '先选择源连接' }}</div>
            </div>
          </template>

          <!-- 视图 / 存储过程：点一个对象，列出它用到的基础表 -->
          <template v-else>
            <template v-if="!depsOf">
              <input class="input" v-model="oQ" @input="searchObjLater" aria-label="搜索对象名" :placeholder="objKind === 'view' ? '搜索视图名，如 ZTBI_' : '搜索存储过程名'" style="height:32px" />
              <div class="row"><span class="small muted">共 {{ oTotal.toLocaleString() }} 个，显示前 {{ objects.length }}</span><div class="spacer" /><span v-if="oBusy" class="small muted">加载中…</span></div>
              <div class="tbl-scroll">
                <div v-for="o in objects" :key="o.name" class="tbl-row" @click="openDeps(o)">
                  <span class="grow mono" style="font-size:var(--fs-sm); word-break:break-all">{{ o.name }}</span>
                  <span class="small muted">›</span>
                </div>
                <div v-if="!objects.length" class="small muted" style="padding:10px 4px">{{ src ? (oQ ? '没有匹配的对象' : '选择 Schema 后加载') : '先选择源连接' }}</div>
              </div>
            </template>

            <template v-else>
              <div class="row" style="margin-bottom:4px">
                <button class="btn btn-sm btn-ghost" @click="depsOf = ''">‹ 返回</button>
                <div class="spacer" />
                <span v-if="depsBusy" class="small muted">解析依赖中…</span>
              </div>
              <div class="small mono" style="font-size:var(--fs-sm); word-break:break-all; color:var(--ink-2)">{{ depsOf }}</div>
              <template v-if="deps">
                <div class="row" style="margin:6px 0 2px">
                  <span class="small muted">用到 {{ deps.length }} 张表</span>
                  <div class="spacer" />
                  <button class="btn btn-sm btn-primary" :disabled="!deps.length" @click="addAllDeps">全部加入</button>
                </div>
                <div class="tbl-scroll" style="max-height:300px">
                  <div v-for="d in deps" :key="d.name" class="tbl-row" :class="{ on: selectedNames.has(d.name) }" @click="addTableByName(d.schema, d.name)">
                    <span class="check" :class="{ on: selectedNames.has(d.name) }" />
                    <span class="grow mono" style="font-size:var(--fs-md)">{{ d.name }}</span>
                    <span class="small muted">{{ d.rows != null ? d.rows.toLocaleString() : '' }}</span>
                  </div>
                  <div v-if="!deps.length" class="small muted" style="padding:10px 4px">没有查到依赖（可能是计算视图 / 动态 SQL），请在「表」页签手动选</div>
                </div>
                <div v-if="depsUnresolved.length" class="small muted" style="margin-top:6px">另有 {{ depsUnresolved.length }} 个中间对象没有记录依赖，已跳过</div>
              </template>
              <div v-if="depsErr" class="small" style="color:var(--err-ink); margin-top:6px">{{ depsErr }}</div>
            </template>
          </template>
        </div>
      </section>

      <!-- 配置 -->
      <div class="col">
        <section class="card">
          <div class="card-head">
            <div>
              <div class="card-title">已选表 · {{ selected.length }}</div>
              <div class="card-sub">每张表独立同步、独立进度，失败可单独重跑</div>
            </div>
          </div>

          <div class="sel-scroll" v-if="selected.length">
            <table class="tbl">
              <thead><tr><th>源表</th><th>目标表</th><th>字段</th><th>模式</th><th>关联</th><th>过滤</th><th></th></tr></thead>
              <tbody>
                <tr v-for="t in selected" :key="t.source_table">
                  <td class="mono" style="font-size:var(--fs-md)">{{ t.source_table }}</td>
                  <td><input class="input" style="height:28px" v-model="t.target_table" aria-label="目标表名" /></td>
                  <td class="num">{{ t.columns.length }}<span class="muted" v-if="t.all_columns"> · 全部</span></td>
                  <td class="small muted">{{ t.load_mode === 'full' ? '全量' : '切片' }}</td>
                  <td class="small mono" style="max-width:190px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap">
                    <span :class="{ muted: !t.link_table }">{{ linkLabel(t) }}</span>
                  </td>
                  <td class="small muted mono" style="max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap">{{ t.where_condition || '—' }}</td>
                  <td style="text-align:right">
                    <button class="btn btn-sm" @click="openConfig(t)">配置字段</button>
                    <button class="btn btn-sm btn-ghost" @click="openLink(t)">关联</button>
                    <button class="btn btn-sm btn-ghost" style="color:var(--err-ink)" @click="selected.splice(selected.indexOf(t), 1)">移除</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="wide-tip" v-if="wideWarn">
            <b>宽表提示</b>
            <span>{{ wideWarn }} 全列同步，每行 JSON 体积大、写入慢。实测：328 列约 2,100 行/秒，只带 30 列约 10,800 行/秒（差 5 倍）。</span>
            <span class="muted">建议点「配置字段」只勾真正用到的列。</span>
          </div>
          <div v-else class="empty"><div class="big">左侧勾选要同步的表</div><div class="small">支持一次选多张，字段与过滤逐表配置</div></div>
        </section>

        <section class="card">
          <div class="card-title" style="margin-bottom:12px">目标与调度</div>
          <div class="grid grid-3">
            <label class="field"><span>目标连接（Doris）</span>
              <select ref="dstSel" class="select" :class="{ bad: badField === 'dst' }" v-model.number="form.target_conn_id" @change="pickTarget">
                <option :value="0" disabled>选择连接</option>
                <option v-for="c in conns.filter(c => c.kind === 'doris')" :key="c.id" :value="c.id">{{ c.name }}</option>
              </select>
            </label>
            <label class="field">
              <span>目标库</span>
              <input class="input" v-model="form.target_db" aria-label="目标库" :placeholder="dst?.database || 'SAPDATA'" />
            </label>
            <label class="field"><span>调度表达式（5 段 cron）</span><input class="input mono" v-model="form.cron" placeholder="*/10 * * * *  留空=仅手动" /></label>
            <label class="field"><span>并行度</span><input class="input" type="number" v-model.number="form.parallelism" min="1" max="32" /></label>
            <label class="field">
              <span>SLA 分钟数</span>
              <input class="input mono" type="number" v-model.number="form.sla_minutes" min="0" step="5" placeholder="0" />
              <span class="small muted">超过这个时长还没跑完就告警；0 = 不检查</span>
            </label>
            <label class="field">
              <span>连续失败告警次数</span>
              <input class="input mono" type="number" v-model.number="form.alert_after_fails" min="1" max="99" placeholder="3" />
              <span class="small muted">连续失败达到这个次数才推送，默认 3</span>
            </label>
            <label class="field"><span>运行后校验行数</span>
              <div class="row" style="height:34px">
                <button class="btn btn-sm" :class="form.verify_rows ? 'btn-primary' : ''" @click="form.verify_rows = !form.verify_rows">{{ form.verify_rows ? '已开启' : '未开启' }}</button>
                <span class="small muted">对源/目标各做一次 COUNT(*)</span>
              </div>
            </label>
            <label class="field"><span>推送策略</span>
              <select class="select" v-model="form.notify">
                <option value="">按全局开关</option>
                <option value="fail">仅失败时推</option>
                <option value="all">成功也推</option>
                <option value="none">这个任务不推</option>
              </select>
              <span class="small muted">渠道与消息样式在「推送设置」页配；这里只决定这个任务推不推</span>
            </label>
            <label class="field"><span>启用调度</span>
              <div class="row" style="height:34px">
                <button class="btn btn-sm" :class="form.enabled ? 'btn-primary' : ''" @click="form.enabled = !form.enabled">{{ form.enabled ? '已启用' : '未启用' }}</button>
                <span class="small muted">启用后按 cron 自动运行</span>
              </div>
            </label>
          </div>
        </section>

        <div class="row action-bar">
          <button class="btn" @click="router.push('/jobs')">取消</button>
          <button class="btn" :disabled="busy === 'preview' || !selected.length" @click="doPreview">{{ busy === 'preview' ? '生成中…' : '预览配置' }}</button>
          <button class="btn" :disabled="busy === 'ddl' || !selected.length" @click="doDdl">{{ busy === 'ddl' ? '生成中…' : '生成建表语句' }}</button>
          <button class="btn btn-primary" :disabled="busy === 'save'" @click="save">{{ editId ? '保存修改' : '创建任务' }}</button>
        </div>
      </div>
    </div>

    <!-- 字段配置 -->
    <div v-if="active" class="overlay" v-sheet @click.self="active = null">
      <div class="sheet wide">
        <div class="sheet-head">
          <h2 class="mono" style="font-size:var(--fs-base)">{{ active.source_schema }}.{{ active.source_table }}</h2>
          <div class="spacer" />
          <button class="btn btn-ghost btn-sm" @click="active = null">完成</button>
        </div>

        <div class="grid grid-2" style="align-items:start">
          <div>
            <div class="row" style="margin-bottom:8px">
              <span class="small muted">字段 · {{ active.columns.length }} / {{ cols.length }}</span>
              <div class="spacer" />
              <button class="btn btn-sm btn-ghost" @click="selectAllCols">全选</button>
              <button class="btn btn-sm btn-ghost" @click="clearCols">清空</button>
            </div>
            <div class="col-scroll">
              <div v-for="c in cols" :key="c.name" class="col-row" @click="toggleCol(c.name, c.data_type)">
                <span class="check" :class="{ on: colOn(c.name) }" />
                <span class="mono grow" style="font-size:var(--fs-md)">{{ c.name }}</span>
                <span class="small muted">{{ c.data_type }}</span>
                <span v-if="c.key" class="tag" style="font-size:var(--fs-xs)">KEY</span>
              </div>
            </div>
          </div>

          <div class="col">
            <label class="field"><span>目标表名</span><input class="input" v-model="active.target_table" /></label>
            <label class="field"><span>WHERE 过滤</span>
              <textarea class="textarea" v-model="active.where_condition" placeholder="MANDT = '800'   （SAP 表通常需要）" />
            </label>
            <div class="grid grid-2">
              <label class="field"><span>同步模式</span>
                <select class="select" v-model="active.load_mode">
                  <option value="full">全量（每次整表 upsert）</option>
                  <option value="slice">切片（按日期回看）</option>
                </select>
              </label>
              <label class="field"><span>切片列</span>
                <select class="select" v-model="active.slice_column" :disabled="active.load_mode !== 'slice'">
                  <option :value="null">选择列</option>
                  <option v-for="c in cols" :key="c.name" :value="c.name">{{ c.name }}</option>
                </select>
              </label>
            </div>
            <label class="field" v-if="active.load_mode === 'slice'"><span>回看天数</span>
              <input class="input" type="number" v-model.number="active.slice_days" aria-label="切片天数" min="1" max="90" />
            </label>
            <div class="small muted">切片模式会生成 <span class="mono">WHERE {{ active.slice_column || '列' }} &gt;= 今天-{{ active.slice_days }}天</span> 的条件，配合 Unique Key 表实现幂等重跑。</div>
          </div>
        </div>
      </div>
    </div>

    <!-- 关联同步 -->
    <div v-if="linkTarget" class="overlay" v-sheet @click.self="linkTarget = null">
      <div class="sheet">
        <div class="sheet-head">
          <h2>关联同步 · {{ linkTarget.source_table }}</h2>
          <div class="spacer" />
          <button class="btn btn-ghost btn-sm" @click="linkTarget = null">关闭</button>
        </div>
        <div class="col">
          <div class="small muted">
            选一张主表：主表这次同步到哪些行，本表就跟着同步这些行。
            过滤条件不会再受「IN 最多 1024 个」限制，因为条件是在源端用子查询算的。
          </div>
          <label class="field"><span>主表（同一任务内）</span>
            <select class="select" v-model="linkForm.table">
              <option value="">不关联（按自己的过滤条件同步）</option>
              <option v-for="o in selected.filter(x => x.source_table !== linkTarget!.source_table)" :key="o.source_table" :value="o.source_table">{{ o.source_table }}</option>
            </select>
          </label>
          <div class="grid grid-3">
            <label class="field"><span>主表字段</span>
              <input class="input mono" v-model="linkForm.col" aria-label="主表关联字段" placeholder="VBELN" />
            </label>
            <label class="field"><span>本表字段</span>
              <input class="input mono" v-model="linkForm.self" aria-label="本表关联字段" placeholder="VBELN" />
            </label>
            <label class="field"><span>本表附加过滤（可选）</span>
              <input class="input mono" v-model="linkForm.extra" aria-label="附加过滤条件" placeholder="&quot;MANDT&quot; = '800'" />
            </label>
          </div>
          <div class="small muted">生成的条件：</div>
          <pre class="code">{{ linkPreview() }}</pre>
          <div class="row">
            <button class="btn btn-sm btn-ghost" v-if="linkTarget.link_table" @click="clearLink(linkTarget); linkTarget = null">取消关联</button>
            <div class="spacer" />
            <button class="btn btn-sm btn-ghost" @click="linkTarget = null">取消</button>
            <button class="btn btn-sm btn-primary" @click="saveLink">保存</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 建表语句 -->
    <div v-if="ddls" class="overlay" v-sheet @click.self="ddls = null">
      <div class="sheet wide">
        <div class="sheet-head">
          <h2>Doris 建表语句 · {{ ddls.length }}</h2>
          <div class="spacer" />
          <span class="small muted">平台不会自动建表，请复制到 Doris 执行</span>
          <button class="btn btn-ghost btn-sm" @click="ddls = null">关闭</button>
        </div>
        <div class="col">
          <div v-for="d in ddls" :key="d.table">
            <div class="row">
              <span class="small mono">{{ d.table }}</span>
              <div class="spacer" />
              <span v-for="n in d.notes" :key="n" class="tag" style="font-size:var(--fs-xs)">{{ n }}</span>
              <button class="btn btn-sm btn-ghost" @click="copyText(d.ddl)">复制</button>
            </div>
            <pre class="code">{{ d.ddl }}</pre>
          </div>
        </div>
      </div>
    </div>

    <!-- 预览 -->
    <div v-if="preview" class="overlay" v-sheet @click.self="preview = null">
      <div class="sheet wide">
        <div class="sheet-head">
          <h2>生成的同步配置 · {{ preview.length }}</h2>
          <div class="spacer" />
          <button class="btn btn-ghost btn-sm" @click="preview = null">关闭</button>
        </div>
        <div class="col">
          <div v-for="p in preview" :key="p.table">
            <div class="small muted mono" style="margin-bottom:6px">{{ p.table }}</div>
            <pre class="code">{{ p.config }}</pre>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wide-tip {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px;
  margin: 12px 0 2px; padding: 10px 13px;
  border-radius: var(--r-md);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.9), rgba(184, 117, 0, 0.12));
  border: 1px solid rgba(184, 117, 0, 0.22);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8);
  color: var(--warn-ink); font-size: var(--fs-md); line-height: 1.6;
}
.wide-tip b { font-weight: 650; }
.wide-tip .muted { color: var(--ink-2); }
.tbl-scroll { max-height: 380px; overflow: auto; margin: 0 -6px; padding: 0 6px; }
.tbl-row { display: flex; align-items: center; gap: 9px; padding: 6px 8px; border-radius: var(--capsule); cursor: pointer; transition: background 0.15s var(--ease); }
.tbl-row:hover { background: var(--hover); }
.tbl-row.on { background: rgba(47, 107, 255, 0.10); box-shadow: inset 0 0 0 1px rgba(47, 107, 255, 0.18); }
.col-scroll { max-height: 460px; overflow: auto; padding-right: 4px; }
.col-row { display: flex; align-items: center; gap: 9px; padding: 5px 8px; border-radius: var(--capsule); cursor: pointer; }
.col-row:hover { background: var(--hover); }
/* 勾选框：小圆角方块（squircle），选中是强调色玻璃 */
.check {
  width: 16px; height: 16px; border-radius: var(--r-xs);
  border: 1px solid var(--hairline);
  background: linear-gradient(180deg, #fff, rgba(255, 255, 255, 0.82));
  box-shadow: var(--edge), inset 0 1px 0 #fff;
  flex: 0 0 auto; position: relative; transition: border-color .15s var(--ease), background-color .15s var(--ease);
}
.check.on {
  background: linear-gradient(180deg, rgba(104, 156, 255, 0.98), rgba(47, 107, 255, 0.96));
  border-color: rgba(255, 255, 255, 0.55);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.55),
    0 4px 12px -6px rgba(47, 107, 255, 0.9);
}
.check.on::after {
  content: ""; position: absolute; left: 4.5px; top: 1.5px;
  width: 5px; height: 9px;
  border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg);
}
/* 分段控件：轨道是凹进去的玻璃槽，选中段是浮起来的高光胶囊 */

/* 43 张表也不能把页面顶到看不见按钮：表格自己滚，表头吸顶（底色由全局 .tbl th 给） */
.sel-scroll { max-height: min(42vh, 460px); overflow: auto; margin: 0 -4px; padding: 0 4px; }
/* 吸底操作栏是 chrome：玻璃材质，压在内容之上 */
.action-bar {
  position: sticky; bottom: 0; z-index: 6;
  justify-content: flex-end;
  margin-top: 2px; padding: 10px 12px;
  border: 1px solid var(--hairline);
  border-radius: var(--r-md);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.84), rgba(255, 255, 255, 0.7));
  backdrop-filter: blur(8px) saturate(190%);
  -webkit-backdrop-filter: blur(8px) saturate(190%);
  box-shadow:
    var(--edge),
    0 -14px 30px -26px rgba(12, 24, 52, 0.5),
    inset 0 1px 0 rgba(255, 255, 255, 0.95);
}
</style>