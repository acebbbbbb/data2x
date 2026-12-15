<script setup lang="ts">
/**
 * 新建 / 编辑同步任务 —— 弹框版。
 *
 * 设计来自 2026-12-02 定稿的效果图（data/mock/job-dialog.png）：
 *   左栏 = 这是一次同步"搬什么"：任务名 → 源/目标 → 主表 → 关联子表 → 条件与模式
 *   右栏 = 它"什么时候跑、跑出来多少"：调度、源表数据量、失败策略
 *
 * 为什么是弹框而不是单独一页：用户要在列表上快速开一个任务，跳到新页面会丢掉
 * "我刚看到的那张表"这一层上下文；而列映射这类低频高级配置仍然留在 /jobs/:id 页面。
 */
import { computed, reactive, ref, watch } from 'vue'
import { api, type ColumnMapRow, type Connection, type Job, type JobTable, type MappedColumn, type TableInfo } from '../api'
import { announce } from '../lib/live'
import { fmtInt } from '../lib/format'

const props = defineProps<{ open: boolean; job?: Job | null }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', j: Job): void }>()

const conns = ref<Connection[]>([])
const schemas = ref<string[]>([])
const tables = ref<TableInfo[]>([])
const tableTotal = ref(0)
const loadingTables = ref(false)
const tableQ = ref('')
const schema = ref('SAPHANADB')
const busy = ref('')
const err = ref('')
const saved = ref<Job | null>(null)

/* v0.9.0 任务依赖：上游 A → 本任务 → 下游。
   选项取 /api/jobs，必须排除自己（后端也会拒自依赖，但前端不该把这种选项摆出来）。
   保存顺序：先存任务本身拿到 id（新建也有 id），再 PUT /api/jobs/{id}/deps 整体替换上游。 */
const allJobs = ref<Job[]>([])
const upstreamIds = ref<number[]>([])
const depsErr = ref('')
const depsLoaded = ref(false)
const jobOptions = computed(() =>
  allJobs.value
    .filter(j => j.id !== props.job?.id)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN')),
)
function toggleUpstream(id: number) {
  upstreamIds.value = upstreamIds.value.includes(id)
    ? upstreamIds.value.filter(x => x !== id)
    : [...upstreamIds.value, id]
}
async function loadDeps() {
  depsErr.value = ''
  upstreamIds.value = []
  depsLoaded.value = false
  const job = props.job
  if (!job) {
    depsLoaded.value = true
    return
  }
  try {
    const d = await api.jobs.deps(job.id)
    upstreamIds.value = (d.upstream || []).map(u => u.id)
  } catch (e: any) {
    // 后端 v0.9.0 的 DAG 路由还没上时是 404：提示但别挡住任务本身的编辑
    const m = String(e?.message || e)
    depsErr.value = m.includes('404') || m.includes('未实现')
      ? '依赖接口未就绪（后端 v0.9.0 可能还没实现）：上游选项仍可勾选，保存时会尝试提交'
      : m
  } finally {
    depsLoaded.value = true
  }
}

/** selected[0] 永远是主表；后面的都是"跟着主表增量走"的关联子表 */
const selected = ref<JobTable[]>([])
const maps = ref(new Map<string, ColumnMapRow[]>())
const mapLoading = ref('')
const openCols = ref('')
const targetTables = ref<TableInfo[]>([])
const tgtLoading = ref(false)
const existsInfo = ref(new Map<string, { matched: number; total: number; missing: string[] }>())
/** loadBase 回填表单时不要让 watch 把手动选的表清掉 */
const hydrating = ref(false)
/** 换源请求序号：先发的 schemas 请求可能后到，别拿旧库的清单覆盖新库 */
let schemasSeq = 0
const childPick = ref('')
const mainPick = ref('')

/* ---- 目标表 / 建表 / 字段选择 ------------------------------------------------
   三条约束来自实际使用：
   1) 自动建表时字段从「源类型 → Doris 类型」预览里勾，不再让人猜 varchar 长度；
   2) 不建表时必须能从 Doris 里挑已有表，并按同名自动对齐字段，对不上的要明说；
   3) 源库是 MySQL 还是 HANA 决定默认 schema、过滤条件写法、以及能不能切片。 */
function mapKey(t: JobTable) {
  return `${form.source_conn_id}|${t.source_schema}|${t.source_table}`
}
function mapOf(t: JobTable): ColumnMapRow[] {
  return maps.value.get(mapKey(t)) ?? []
}
function mapBusy(t: JobTable) {
  return mapLoading.value === mapKey(t)
}
async function loadMap(t: JobTable): Promise<ColumnMapRow[]> {
  const k = mapKey(t)
  if (!form.source_conn_id) return []
  mapLoading.value = k
  try {
    const r = await api.jobs.columnMap(form.source_conn_id, t.source_schema, t.source_table)
    maps.value.set(k, r.columns)
    return r.columns
  } catch (e: any) {
    err.value = `读 ${t.source_table} 的字段失败：${e?.message || e}`
    return []
  } finally {
    if (mapLoading.value === k) mapLoading.value = ''
  }
}
function colCountText(t: JobTable) {
  const all = mapOf(t).length
  if (t.all_columns) return all ? `全部 ${all} 列` : '全部列'
  return `${t.columns.length} / ${all || '?'} 列`
}
function colPicked(t: JobTable, name: string) {
  if (t.all_columns) return true
  return t.columns.some(c => c.src === name)
}
function rebuildCols(t: JobTable, picked: ColumnMapRow[]) {
  t.columns = picked.map(c => ({ src: c.name, dst: c.name, data_type: c.doris_type }))
  t.all_columns = false
}
function toggleCol(t: JobTable, name: string) {
  const rows = mapOf(t)
  const cur = new Set<string>()
  if (t.all_columns) for (const c of rows) cur.add(c.name)
  else for (const c of t.columns) cur.add(c.src)
  if (cur.has(name)) cur.delete(name)
  else cur.add(name)
  rebuildCols(t, rows.filter(c => cur.has(c.name)))
}
function allCols(t: JobTable) {
  const rows = mapOf(t)
  if (!rows.length) return
  rebuildCols(t, rows)
}
function noCols(t: JobTable) {
  t.columns = []
  t.all_columns = false
}
async function toggleCols(t: JobTable) {
  const k = mapKey(t)
  openCols.value = openCols.value === k ? '' : k
  if (openCols.value && !mapOf(t).length) await loadMap(t)
}
/** 切「自动建表 / 写入已有表」：两边要清的东西不一样，别互相污染 */
async function setCreate(t: JobTable, v: boolean) {
  t.create_table = v
  openCols.value = ''
  if (v) {
    if (!t.target_table) t.target_table = t.source_table
    t.all_columns = true
    t.columns = []
    await loadMap(t)
  } else {
    t.all_columns = false
    t.columns = []
    await loadTargetTables()
    if (t.target_table && !targetTables.value.some(x => x.name === t.target_table)) t.target_table = ''
    existsInfo.value.delete(mapKey(t))
  }
}
async function loadTargetTables() {
  if (!form.target_conn_id || !form.target_db) {
    targetTables.value = []
    return
  }
  tgtLoading.value = true
  try {
    const page = await api.conns.tables(form.target_conn_id, form.target_db, '', 800)
    targetTables.value = page.items
  } catch (e: any) {
    targetTables.value = []
    err.value = `读 Doris 目标表失败：${e?.message || e}`
  } finally {
    tgtLoading.value = false
  }
}
/** 已有表：按列名（不区分大小写）对齐，对不上的源列跳过并计数 */
async function applyExisting(t: JobTable, name?: string) {
  // 从 change 事件直接取值：v-model 与 @change 的触发顺序不保证，读 t.target_table 可能还是旧值
  if (name) t.target_table = name
  if (!t.target_table) {
    t.columns = []
    existsInfo.value.delete(mapKey(t))
    return
  }
  const rows = mapOf(t).length ? mapOf(t) : await loadMap(t)
  try {
    const tgt = await api.conns.columns(form.target_conn_id, form.target_db, t.target_table)
    const byName = new Map(tgt.map(c => [c.name.toUpperCase(), c.name]))
    const picked: MappedColumn[] = []
    const missing: string[] = []
    for (const c of rows) {
      const hit = byName.get(c.name.toUpperCase())
      if (hit) picked.push({ src: c.name, dst: hit, data_type: c.doris_type })
      else missing.push(c.name)
    }
    t.columns = picked
    t.all_columns = false
    existsInfo.value.set(mapKey(t), { matched: picked.length, total: rows.length, missing })
  } catch (e: any) {
    err.value = `读目标表 ${t.target_table} 的字段失败：${e?.message || e}`
  }
}
function matchText(t: JobTable) {
  const i = existsInfo.value.get(mapKey(t))
  if (!t.target_table) return '还没选目标表'
  if (!i) return '选好目标表后自动按同名对齐字段'
  if (!i.missing.length) return `同名对齐 ${i.matched}/${i.total} 列，全部对上了`
  const head = i.missing.slice(0, 4).join('、')
  return `同名对齐 ${i.matched}/${i.total} 列；目标表缺 ${i.missing.length} 列（${head}${i.missing.length > 4 ? '…' : ''}），这些列不会同步`
}
function matchCls(t: JobTable) {
  const i = existsInfo.value.get(mapKey(t))
  return i && i.missing.length ? 'warn' : 'muted'
}

const form = reactive({
  name: '',
  source_conn_id: 0,
  target_conn_id: 0,
  target_db: '',
  cron: '*/15 * * * *',
  enabled: true,
  parallelism: 4,
  verify_rows: true,
  /** v0.8.0：SLA 分钟数（0=不检查）、连续失败几次才告警 */
  sla_minutes: 0,
  alert_after_fails: 3,
  notify: '',
  where: '',
  load_mode: 'full' as 'full' | 'slice',
  slice_column: '',
  slice_days: 30,
  delete_before: true,
})

const CRONS = [
  { label: '每 15 分钟', v: '*/15 * * * *' },
  { label: '每小时', v: '0 * * * *' },
  { label: '每天 03:10', v: '10 3 * * *' },
  { label: '仅手动', v: '' },
]

const src = computed(() => conns.value.find(c => c.id === form.source_conn_id))
const dst = computed(() => conns.value.find(c => c.id === form.target_conn_id))
/** 源库种类决定界面：默认 schema、过滤条件提示、能否切片 */
const isHana = computed(() => src.value?.kind === 'hana')
const isMysql = computed(() => src.value?.kind === 'mysql')
const srcKindText = computed(() => (src.value?.kind || '').toUpperCase())
const whereHint = computed(() =>
  isHana.value
    ? '写 HANA 的 WHERE，不要带 WHERE 关键字；可用 :since / :yesterday 等时间占位符，必须写在引号外'
    : isMysql.value
      ? '写 MySQL 的 WHERE，不要带 WHERE 关键字；可用 :since / :yesterday 占位符，必须写在引号外'
      : '写源库的 WHERE，不要带 WHERE 关键字；可用 :since / :yesterday 占位符',
)
const wherePlaceholder = computed(() =>
  isHana.value
    ? 'MANDT = \'800\' AND ZUPDTIMESTAMP >= TO_TIMESTAMP(:since, \'YYYYMMDDHH24MISS\')'
    : 'MANDT = \'800\' AND updated_at >= :since',
)
const mainRow = computed(() => selected.value[0] ?? null)
const children = computed(() => selected.value.slice(1))
const rowFallback = ref(new Map<string, number | null>())
const rowOf = computed(() => {
  const m = new Map<string, number | null>(rowFallback.value)
  for (const t of tables.value) m.set(t.name, t.rows ?? null)
  return m
})
/** 编辑已有任务时，选中的表未必在"前 300 条"清单里，按名字单独查一次行数 */
async function loadRowCounts() {
  const want = selected.value.map(t => t.source_table).filter(n => !rowOf.value.has(n))
  const next = new Map(rowFallback.value)
  await Promise.all(want.map(async name => {
    try {
      const page = await api.conns.tables(form.source_conn_id, schema.value, name, 5)
      const hit = page.items.find(x => x.name === name)
      next.set(name, hit?.rows ?? null)
    } catch { next.set(name, null) }
  }))
  rowFallback.value = next
}
/** 关联子表可以选哪些：同 schema 下除掉已在用的表 */
const freeTables = computed(() => {
  const used = new Set(selected.value.map(t => t.source_table))
  return tables.value.filter(t => !used.has(t.name))
})
const totalRows = computed(() => {
  let n = 0
  for (const t of selected.value) n += rowOf.value.get(t.source_table) ?? 0
  return n
})
const totalUnknown = computed(() => selected.value.some(t => rowOf.value.get(t.source_table) == null))
const cronText = computed(() => {
  const hit = CRONS.find(c => c.v === form.cron.trim())
  if (hit) return hit.label
  return form.cron.trim() ? `自定义：${form.cron.trim()}` : '仅手动触发'
})
/** 保存前的硬校验：每张表都要有目标表；写已有表时必须至少对齐一列 */
const saveIssue = computed(() => {
  if (!form.name.trim()) return '任务名不能为空'
  if (!form.source_conn_id || !form.target_conn_id) return '源/目标连接没选全'
  if (!selected.value.length) return '先选一张主表'
  for (const t of selected.value) {
    if (!t.target_table.trim()) return `${t.source_table} 还没填目标表名`
    if (!t.create_table && !t.all_columns && !t.columns.length) return `${t.source_table} 选了写入已有表，但字段一列都没对上`
  }
  return ''
})
const canSave = computed(() => !saveIssue.value)

function newRow(t: TableInfo, link?: { table: string; col: string; self: string }): JobTable {
  return {
    source_schema: schema.value,
    source_table: t.name,
    target_table: t.name,
    columns: [],
    all_columns: true,
    // 新表默认「自动建表」：这是这条链路以前唯一能跑通的方式，别让它退化
    create_table: true,
    where_condition: link ? null : null,
    load_mode: form.load_mode,
    slice_column: form.slice_column || null,
    slice_days: form.slice_days,
    delete_before: form.delete_before,
    link_table: link?.table ?? null,
    link_col: link?.col ?? null,
    link_self: link?.self ?? null,
  }
}

async function loadBase() {
  busy.value = 'init'
  hydrating.value = true
  err.value = ''
  try {
    if (!conns.value.length) conns.value = await api.conns.list()
    if (!allJobs.value.length) {
      try {
        allJobs.value = await api.jobs.list()
      } catch {
        /* 任务清单读不到只影响「上游依赖」选项，不挡主流程 */
      }
    }
    const s = conns.value.find(c => c.kind !== 'doris')
    const d = conns.value.find(c => c.kind === 'doris')
    if (!form.source_conn_id && s) form.source_conn_id = s.id
    if (!form.target_conn_id && d) {
      form.target_conn_id = d.id
      if (d.database) form.target_db = d.database
    }
    const job = props.job
    if (job) {
      form.name = job.name
      form.source_conn_id = job.source_conn_id
      form.target_conn_id = job.target_conn_id
      form.target_db = job.target_db
      form.cron = job.cron ?? ''
      form.enabled = job.enabled
      form.parallelism = job.parallelism
      form.verify_rows = !!job.verify_rows
      // 老后端（v0.7.x）的 JobOut 还没有这两个字段 → 回落到默认值，不显示 undefined
      form.sla_minutes = job.sla_minutes ?? 0
      form.alert_after_fails = job.alert_after_fails ?? 3
      form.notify = job.notify ?? ''
      selected.value = job.tables.map(t => ({ ...t }))
      if (job.tables.length) {
        schema.value = job.tables[0].source_schema
        form.where = job.tables[0].where_condition ?? ''
        form.delete_before = !!job.tables[0].delete_before
        form.load_mode = job.tables[0].load_mode
      }
    } else {
      selected.value = []
      form.name = ''
    }
    if (form.source_conn_id) await loadSchemas()
    if (form.target_conn_id) await loadTargetTables()
    mainPick.value = selected.value[0]?.source_table ?? ''
    if (selected.value.length) {
      // 字段先拉回来：自动建表要显示列数，已有表要显示同名对齐结果
      await Promise.all(selected.value.map(t => loadMap(t)))
      await Promise.all(selected.value.filter(t => !t.create_table && t.target_table).map(t => applyExisting(t)))
      await loadRowCounts()
    }
    // 依赖读失败不挡「编辑任务」主流程：depsErr 会在弹层里单独提示
    await loadDeps()
  } catch (e: any) {
    err.value = e.message
  } finally {
    hydrating.value = false
    busy.value = ''
  }
}

async function loadSchemas() {
  const seq = ++schemasSeq
  try {
    const list = await api.conns.schemas(form.source_conn_id)
    if (seq !== schemasSeq) return // 已经换到别的源了，这份清单作废
    schemas.value = list
    // 默认库按源类型走：HANA 是 SAPHANADB，MySQL 优先连接里配的那个库
    const wantDb = src.value?.database || ''
    const fallback = isHana.value && schemas.value.includes('SAPHANADB')
      ? 'SAPHANADB'
      : (wantDb && schemas.value.includes(wantDb) ? wantDb : (schemas.value[0] ?? ''))
    if (!schemas.value.includes(schema.value)) schema.value = fallback
    await loadTables()
  } catch (e: any) {
    err.value = e.message
  }
}

let tTimer: any = null
function laterLoad() {
  clearTimeout(tTimer)
  tTimer = setTimeout(() => loadTables(), 320)
}
async function loadTables() {
  if (!form.source_conn_id || !schema.value) return
  busy.value = 'tables'
  loadingTables.value = true
  try {
    const page = await api.conns.tables(form.source_conn_id, schema.value, tableQ.value, 300)
    tables.value = page.items
    tableTotal.value = page.total
  } catch (e: any) {
    err.value = e.message
  } finally {
    busy.value = ''
    loadingTables.value = false
  }
}

/** 换源连接/换 schema，已选的表就不成立了 —— 直接清空并提示 */
function resetPicked() {
  if (!selected.value.length) return
  selected.value = []
  mainPick.value = ''
  childPick.value = ''
}

function setMain(name: string) {
  const t = tables.value.find(x => x.name === name)
  if (!t) return
  const oldLink = mainRow.value
  const row = newRow(t)
  row.where_condition = oldLink?.where_condition ?? (form.where || null)
  if (oldLink) row.delete_before = oldLink.delete_before
  selected.value = [row, ...selected.value.slice(1)]
  form.where = row.where_condition ?? ''
  void loadMap(row)
}

function addChild() {
  const t = tables.value.find(x => x.name === childPick.value)
  const parent = mainRow.value
  if (!t || !parent) return
  // 关联字段给个能直接用的默认：SAP 单据明细最常见的键就是 VBELN / KNUMV / MATNR
  const guess = /^(VBAP|VBKD|VBPA|LIPS|VBRP)$/.test(t.name) ? 'VBELN' : /^PRCD_ELEMENTS$/.test(t.name) ? 'KNUMV' : 'VBELN'
  const row = newRow(t, { table: parent.source_table, col: guess, self: guess })
  selected.value = [...selected.value, row]
  void loadMap(row)
  childPick.value = ''
}

function removeChild(i: number) {
  const rows = [...selected.value]
  rows.splice(i + 1, 1)
  selected.value = rows
}

function payload() {
  const tablesOut: JobTable[] = selected.value.map((t, i) => ({
    ...t,
    where_condition: i === 0 ? (form.where.trim() || null) : (t.where_condition ?? null),
    load_mode: form.load_mode,
    slice_column: form.load_mode === 'slice' ? (form.slice_column.trim() || null) : null,
    slice_days: form.slice_days,
    delete_before: form.delete_before,
  }))
  return {
    name: form.name.trim(),
    source_conn_id: form.source_conn_id,
    target_conn_id: form.target_conn_id,
    target_db: form.target_db.trim(),
    cron: form.cron.trim(),
    enabled: form.enabled,
    parallelism: form.parallelism,
    verify_rows: form.verify_rows,
    // v0.8.0 字段：0=不做 SLA 检查；连续失败次数至少 1
    sla_minutes: Math.max(0, Number(form.sla_minutes) || 0),
    alert_after_fails: Math.max(1, Number(form.alert_after_fails) || 3),
    notify: form.notify || null,
    tables: tablesOut,
  }
}

async function save(andRun = false) {
  const issue = saveIssue.value
  if (issue) {
    err.value = issue
    return
  }
  if (form.delete_before && form.load_mode !== 'slice' && /select/i.test(form.where)) {
    err.value = '开了「先删除再写入」时 WHERE 不能含子查询（拼不出安全的删除条件）；用关联子表代替'
    return
  }
  busy.value = andRun ? 'run' : 'save'
  err.value = ''
  try {
    const j = props.job ? await api.jobs.update(props.job.id, payload()) : await api.jobs.create(payload())
    saved.value = j
    // 依赖单独一个接口（后端整体替换上游）；失败不回滚任务本身，只提示
    let depsWarn = ''
    if (depsLoaded.value) {
      try {
        await api.jobs.saveDeps(j.id, upstreamIds.value)
      } catch (e: any) {
        depsWarn = `任务已保存，但上游依赖没存上：${e?.message || String(e)}`
      }
    }
    announce(depsWarn || (props.job ? `任务 ${j.name} 已保存` : `任务 ${j.name} 已创建`))
    emit('saved', j)
    if (andRun) {
      const r = await api.jobs.run(j.id)
      announce(r.group ? '已按顺序开始运行整组子任务' : `任务 ${j.name} 已开始运行`)
    }
    emit('close')
  } catch (e: any) {
    err.value = e.message
  } finally {
    busy.value = ''
  }
}

function close() {
  if (busy.value === 'save' || busy.value === 'run') return
  emit('close')
}

// 打开才加载：不在 App 里常驻做无用请求
watch(() => props.open, v => {
  if (v) {
    err.value = ''
    void loadBase()
  }
}, { immediate: true })

// 换源连接 = 换了一整个源库：schema 清单、已选表、字段映射全部作废
watch(() => form.source_conn_id, () => {
  if (!props.open || hydrating.value) return
  resetPicked()
  maps.value.clear()
  existsInfo.value.clear()
  schema.value = ''
  if (form.source_conn_id) void loadSchemas()
})

// 换目标连接/目标库：已有表的下拉要跟着换
watch([() => form.target_conn_id, () => form.target_db], () => {
  if (!props.open || hydrating.value) return
  targetTables.value = []
  if (form.target_conn_id && form.target_db) void loadTargetTables()
})

// MySQL 源没有切片计划：切过去就退回按条件全量，别留一个跑不通的模式
watch([isHana, () => form.load_mode], ([hana, mode]) => {
  if (hydrating.value) return
  if (!hana && mode === 'slice') form.load_mode = 'full'
})

// 换 schema：已选的表和字段都作废
watch(schema, (a, b) => {
  if (!props.open || hydrating.value || a === b) return
  resetPicked()
  maps.value.clear()
  existsInfo.value.clear()
  void loadTables()
})
</script>

<template>
  <div v-if="open" class="overlay" v-sheet @click.self="close">
    <div class="sheet wide jd">
      <div class="sheet-head">
        <div>
          <h2>{{ job ? `编辑 · ${job.name}` : '新建同步任务' }}</h2>
          <p class="sub">先选主表，再定每张表写进 Doris 的方式（自动建表 / 已有表）；保存后按调度自动跑</p>
        </div>
        <div class="spacer" />
        <button class="btn btn-sm btn-ghost" @click="close">关闭</button>
      </div>

      <div class="sheet-body">
        <div v-if="err" class="small errline">{{ err }}</div>

        <div class="jdgrid">
          <!-- 左栏：搬什么 -->
          <div class="col" style="gap: 14px">
            <label class="field"><span>任务名</span>
              <input v-model="form.name" class="input" placeholder="例如：VBAK 销售订单增量" />
            </label>

            <div class="grid2">
              <label class="field"><span>源连接</span>
                <select v-model.number="form.source_conn_id" class="select">
                  <option :value="0" disabled>选择源库</option>
                  <option v-for="c in conns.filter(x => x.kind !== 'doris')" :key="c.id" :value="c.id">{{ c.name }} · {{ c.kind.toUpperCase() }}</option>
                </select>
              </label>
              <label class="field"><span>{{ isMysql ? '源库（database）' : '源 schema' }}</span>
                <select v-model="schema" class="select" :disabled="!form.source_conn_id">
                  <option v-if="!schemas.length" value="">{{ !form.source_conn_id ? '先选源连接' : '读取库清单…' }}</option>
                  <option v-for="s in schemas" :key="s" :value="s">{{ s }}</option>
                </select>
              </label>
            </div>

            <div class="grid2">
              <label class="field"><span>目标连接</span>
                <select v-model.number="form.target_conn_id" class="select">
                  <option :value="0" disabled>选择目标库</option>
                  <option v-for="c in conns.filter(x => x.kind === 'doris')" :key="c.id" :value="c.id">{{ c.name }}</option>
                </select>
              </label>
              <label class="field"><span>目标库</span>
                <input v-model="form.target_db" class="input mono" :placeholder="conns.find(c => c.id === form.target_conn_id)?.database || 'SAPDATA'" />
              </label>
            </div>

            <div class="field">
              <span>主表 <em class="mini muted">{{ loadingTables ? '读取中…' : `共 ${fmtInt(tableTotal)} 张，搜名字缩小范围` }}</em></span>
              <div class="pickrow">
                <input v-model="tableQ" class="input" placeholder="过滤表名，如 VBAK" @input="laterLoad" />
                <select v-model="mainPick" class="select" :disabled="loadingTables" @change="setMain(($event.target as HTMLSelectElement).value)">
                  <option value="">{{ loadingTables ? '读取表清单…' : (mainRow ? `已选 ${mainRow.source_table}` : '选择主表') }}</option>
                  <option v-if="mainRow && !tables.some(t => t.name === mainRow!.source_table)" :value="mainRow.source_table">{{ mainRow.source_table }}</option>
                  <option v-for="t in tables" :key="t.name" :value="t.name">
                    {{ t.name }}{{ t.rows != null ? ` · ${fmtInt(t.rows)} 行` : '' }}
                  </option>
                </select>
              </div>
            </div>

            <div class="field">
              <span>关联子表 <em class="mini muted">跟着主表的增量一起搬（主表一变，按关联键捞这些表）</em></span>
              <div v-if="children.length" class="ctbl">
                <div v-for="(c, i) in children" :key="c.source_table" class="crow">
                  <span class="nm">{{ c.source_table }}</span>
                  <input v-model="c.link_col" class="input mono mini" placeholder="主表字段" aria-label="主表关联字段" />
                  <span class="arrow">→</span>
                  <input v-model="c.link_self" class="input mono mini" placeholder="本表字段" aria-label="本表关联字段" />
                  <span class="rows mono">{{ rowOf.get(c.source_table) != null ? fmtInt(rowOf.get(c.source_table)!) + ' 行' : '未知' }}</span>
                  <button class="btn btn-sm btn-ghost" @click="removeChild(i)">移除</button>
                </div>
              </div>
              <div class="pickrow addrow">
                <select v-model="childPick" class="select" :disabled="loadingTables || !mainRow">
                  <option value="">{{ !mainRow ? '先选主表' : (loadingTables ? '读取表清单…' : '添加关联子表…') }}</option>
                  <option v-for="t in freeTables" :key="t.name" :value="t.name">{{ t.name }}</option>
                </select>
                <button class="btn btn-sm" :disabled="!childPick" @click="addChild">添加</button>
              </div>
            </div>

            <!-- 每张表单独定目标：自动建表挑字段，或写进 Doris 已有表 -->
            <div v-if="selected.length" class="field">
              <span>目标表与字段
                <em class="mini muted">每张表单独设；自动建表会按源类型换算 Doris 类型，已有表按同名对齐</em>
              </span>
              <div class="tgtlist">
                <div v-for="t in selected" :key="t.source_table" class="tgtcard">
                  <div class="tgtrow">
                    <span class="nm mono" :title="t.source_table">{{ t.source_table }}</span>
                    <div class="segmented sm">
                      <button class="seg" :class="{ on: !!t.create_table }" @click="setCreate(t, true)">自动建表</button>
                      <button class="seg" :class="{ on: !t.create_table }" @click="setCreate(t, false)">写入已有表</button>
                    </div>
                  </div>

                  <div v-if="t.create_table" class="tgtbody">
                    <label class="field tight"><span>目标表名</span>
                      <input v-model="t.target_table" class="input mono" :placeholder="t.source_table" />
                    </label>
                    <div class="colbar">
                      <button class="btn btn-sm" @click="toggleCols(t)">
                        {{ openCols === mapKey(t) ? '收起字段' : '选择同步字段' }} · {{ colCountText(t) }}
                      </button>
                      <span class="mini muted">{{ mapBusy(t) ? '读字段中…' : (mapOf(t).length ? srcKindText + ' → Doris 类型已换算' : '点开加载字段') }}</span>
                    </div>
                    <div v-if="openCols === mapKey(t)" class="colpick">
                      <div class="coltools">
                        <button class="btn btn-sm btn-ghost" @click="allCols(t)">全选</button>
                        <button class="btn btn-sm btn-ghost" @click="noCols(t)">清空</button>
                        <span class="spacer" />
                        <span class="mini muted">{{ t.columns.length }}/{{ mapOf(t).length }}</span>
                      </div>
                      <div v-if="mapBusy(t)" class="small muted">读字段中…</div>
                      <div v-else-if="!mapOf(t).length" class="small muted">这张表没有读到字段</div>
                      <label v-for="c in mapOf(t)" :key="c.name" class="colrow">
                        <input type="checkbox" :checked="colPicked(t, c.name)" @change="toggleCol(t, c.name)" />
                        <span class="nm mono">{{ c.name }}</span>
                        <span class="src mono">{{ c.source_type }}</span>
                        <span class="arrow">→</span>
                        <span class="dst mono">{{ c.doris_type }}</span>
                        <span v-if="c.key" class="pill ok" style="font-size:var(--fs-xs)">主键</span>
                        <span v-else-if="!c.nullable" class="pill idle" style="font-size:var(--fs-xs)">非空</span>
                      </label>
                    </div>
                  </div>

                  <div v-else class="tgtbody">
                    <label class="field tight"><span>Doris 目标表</span>
                      <select v-model="t.target_table" class="select" :disabled="tgtLoading" @change="applyExisting(t, ($event.target as HTMLSelectElement).value)">
                        <option value="">{{ tgtLoading ? '读取目标库…' : `选择 ${form.target_db || '目标库'} 里的表` }}</option>
                        <option v-if="t.target_table && !targetTables.some(x => x.name === t.target_table)" :value="t.target_table">{{ t.target_table }}</option>
                        <option v-for="x in targetTables" :key="x.name" :value="x.name">{{ x.name }}</option>
                      </select>
                    </label>
                    <div class="small" :class="matchCls(t)">{{ matchText(t) }}</div>
                  </div>
                </div>
              </div>
            </div>

            <label class="field">
              <span>过滤条件 <em class="mini muted">{{ whereHint }}</em></span>
              <textarea v-model="form.where" class="input mono" style="height: 78px" :placeholder="wherePlaceholder" />
            </label>

            <div class="grid2">
              <div class="field">
                <span>同步模式</span>
                <div class="segmented">
                  <button class="seg" :class="{ on: form.load_mode === 'full' }" @click="form.load_mode = 'full'">按条件全量</button>
                  <button v-if="isHana" class="seg" :class="{ on: form.load_mode === 'slice' }" @click="form.load_mode = 'slice'">按列切片</button>
                </div>
                <div v-if="!isHana" class="small muted" style="margin-top:6px">切片计划目前只对 HANA 源实现；{{ srcKindText || '当前源' }} 源按条件全量同步</div>
              </div>
              <label class="sw" style="margin-top: 26px">
                <input v-model="form.delete_before" type="checkbox" :checked="form.delete_before" @change="form.delete_before = ($event.target as HTMLInputElement).checked" />
                <span>先删同条件旧行再写入</span>
              </label>
            </div>
            <div v-if="form.load_mode === 'slice'" class="grid2">
              <label class="field"><span>切片列</span><input v-model="form.slice_column" class="input mono" placeholder="例如 BUDAT" /></label>
              <label class="field"><span>每次切几天</span><input v-model.number="form.slice_days" class="input mono" type="number" min="1" max="365" /></label>
            </div>
          </div>

          <!-- 右栏：什么时候跑、量有多大 -->
          <div class="col" style="gap: 14px">
            <section class="card">
              <div class="card-head"><div class="card-title">调度</div></div>
              <div class="segmented wrap">
                <button v-for="c in CRONS" :key="c.label" class="seg" :class="{ on: form.cron.trim() === c.v }" @click="form.cron = c.v">{{ c.label }}</button>
              </div>
              <label class="field" style="margin-top: 12px"><span>cron 表达式</span>
                <input v-model="form.cron" class="input mono" placeholder="*/15 * * * *" />
              </label>
              <div class="small muted">{{ cronText }}</div>
              <label class="sw" style="margin-top: 10px">
                <input v-model="form.enabled" type="checkbox" :checked="form.enabled" @change="form.enabled = ($event.target as HTMLInputElement).checked" />
                <span>创建后立即启用</span>
              </label>
            </section>

            <section class="card">
              <div class="card-head">
                <div class="card-title">上游依赖</div>
                <div class="spacer" />
                <span class="tag" v-if="upstreamIds.length" style="font-size:var(--fs-xs)">已选 {{ upstreamIds.length }}</span>
              </div>
              <div class="small muted" style="margin-bottom: 8px">
                上游全部成功后才触发本任务；不选 = 没有上游，按自己的调度跑
              </div>
              <div v-if="depsErr" class="small deperr">{{ depsErr }}</div>
              <!-- 依赖接口读不到也要能勾选：选项来自 /api/jobs，跟 deps 接口是两件事 -->
              <div v-if="!jobOptions.length" class="small muted">还没有其他任务可选</div>
              <div v-else class="depbox">
                <label
                  v-for="o in jobOptions"
                  :key="o.id"
                  class="depopt"
                  :class="{ on: upstreamIds.includes(o.id) }"
                >
                  <input
                    type="checkbox"
                    :checked="upstreamIds.includes(o.id)"
                    @change="toggleUpstream(o.id)"
                  />
                  <span class="nm">{{ o.name }}</span>
                  <span class="pill" :class="o.enabled ? 'ok' : 'idle'" style="font-size: var(--fs-xs)">
                    <span class="dot" />{{ o.enabled ? '启用' : '停用' }}
                  </span>
                </label>
              </div>
            </section>

            <section class="card">
              <div class="card-head"><div class="card-title">涉及的数据量</div></div>
              <div v-if="selected.length" class="rowslist">
                <div v-for="t in selected" :key="t.source_table" class="rowline">
                  <span class="nm mono">{{ t.source_table }}</span>
                  <span class="rows mono">{{ rowOf.get(t.source_table) != null ? fmtInt(rowOf.get(t.source_table)!) : '—' }}</span>
                </div>
                <div class="rowline total">
                  <span class="nm">源表合计</span>
                  <span class="rows mono">{{ totalUnknown ? '部分未知' : `${fmtInt(totalRows)} 行` }}</span>
                </div>
              </div>
              <div v-else class="small muted">先选主表。</div>
              <div class="small muted" style="margin-top: 8px">
                这是源表当前总行数；实际写入量由过滤条件决定。
              </div>
            </section>

            <section class="card">
              <div class="card-head"><div class="card-title">失败怎么办</div></div>
              <label class="field"><span>推送</span>
                <select v-model="form.notify" class="select">
                  <option value="">按全局开关</option>
                  <option value="fail">仅失败时推</option>
                  <option value="all">成功也推</option>
                  <option value="none">这个任务不推</option>
                </select>
              </label>
              <label class="field"><span>并行度</span>
                <input v-model.number="form.parallelism" class="input mono" type="number" min="1" max="8" />
              </label>
              <div class="sla2">
                <label class="field"><span>SLA 分钟数（0=不检查）</span>
                  <input v-model.number="form.sla_minutes" class="input mono" type="number" min="0" step="5" placeholder="0" />
                </label>
                <label class="field"><span>连续失败告警次数</span>
                  <input v-model.number="form.alert_after_fails" class="input mono" type="number" min="1" max="99" placeholder="3" />
                </label>
              </div>
              <div class="small muted" style="margin:-4px 0 8px">
                超过 SLA 分钟还没跑完、或连续失败达到这个次数时推送告警（0 = 不检查 SLA）。
              </div>
              <label class="sw">
                <input v-model="form.verify_rows" type="checkbox" :checked="form.verify_rows" @change="form.verify_rows = ($event.target as HTMLInputElement).checked" />
                <span>写完校验行数</span>
              </label>
            </section>
          </div>
        </div>
      </div>

      <div class="sheet-foot">
        <span v-if="saveIssue" class="foot-hint">{{ saveIssue }}</span>
        <button class="btn" @click="close">取消</button>
        <button class="btn" :disabled="!canSave || !!busy" @click="save(false)">{{ props.job ? '保存' : '创建' }}</button>
        <button class="btn btn-primary" :disabled="!canSave || !!busy" @click="save(true)">{{ busy === 'run' ? '创建并运行中…' : (props.job ? '保存并试跑一轮' : '创建并试跑一轮') }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 底栏是吸底的 chrome：内容区留出呼吸，别让最后一行控件贴着按钮 */
.sheet-body { padding-bottom: 16px; }
.foot-hint {
  margin-right: auto;
  align-self: center;
  font-size: var(--fs-sm);
  color: var(--warn-ink);
  max-width: 62ch;
}
.jdgrid {
  display: grid;
  grid-template-columns: minmax(0, 1.32fr) minmax(0, 1fr);
  gap: 18px;
  align-items: start;
}
@media (max-width: 900px) {
  .jdgrid { grid-template-columns: minmax(0, 1fr); }
}
.sub { margin: 4px 0 0; font-size: var(--fs-sm); color: var(--ink-2); }
.ctbl { display: flex; flex-direction: column; gap: 6px; }
.crow {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr) 16px minmax(0, 0.9fr) 76px auto;
  gap: 8px;
  align-items: center;
}
.crow .nm { font-size: var(--fs-md); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.crow .arrow { color: var(--ink-3); text-align: center; }
.crow .rows { font-size: var(--fs-sm); color: var(--ink-2); text-align: right; }
.rowslist { display: flex; flex-direction: column; gap: 6px; }
.rowline { display: flex; justify-content: space-between; gap: 10px; font-size: var(--fs-md); }
.rowline.total { border-top: 1px solid var(--line); margin-top: 4px; padding-top: 8px; font-weight: 600; }
.segmented.wrap { flex-wrap: wrap; }
.pickrow { display: grid; grid-template-columns: minmax(0, 190px) minmax(0, 1fr); gap: 8px; }
.pickrow.addrow { grid-template-columns: minmax(0, 1fr) auto; margin-top: 8px; }
.sla2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
@media (max-width: 760px) { .sla2 { grid-template-columns: minmax(0, 1fr); } }
/* 上游依赖：可滚动的勾选列表。行是内嵌面板（14），里面不再套玻璃 */
.depbox {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 196px;
  overflow: auto;
  padding: 2px;
}
.depopt {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  background: var(--surface-2);
  font-size: var(--fs-md);
  color: var(--ink-2);
  cursor: pointer;
  transition: background 0.15s var(--ease), border-color 0.15s var(--ease), transform 0.12s var(--ease);
}
.depopt:hover { background: var(--hover); border-color: var(--line-strong); }
.depopt:active { transform: scale(0.985); }
.depopt:has(input:checked) { background: rgba(47, 107, 255, 0.09); border-color: rgba(47, 107, 255, 0.34); color: var(--ink); }
.depopt .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.depopt input { width: 14px; height: 14px; accent-color: var(--accent); cursor: pointer; flex: none; }
.depopt input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.deperr { color: var(--warn-ink); }
/* 目标表卡片：内容层，实色 surface（不是玻璃）；外壳 14 / 内嵌面板 11 / 行 8 */
.tgtlist { display: flex; flex-direction: column; gap: 10px; }
.tgtcard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  border: 1px solid var(--line);
  background: var(--surface-2);
}
.tgtrow { display: flex; align-items: center; gap: 10px; }
.tgtrow .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fs-md); }
.tgtbody { display: grid; gap: 8px; }
.segmented.sm .seg { padding: 4px 10px; font-size: var(--fs-xs); }
.field.tight { gap: 4px; }
.colbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.colpick {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 232px;
  overflow: auto;
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  background: var(--surface);
}
.coltools { display: flex; align-items: center; gap: 6px; padding: 0 2px 6px; }
.colrow {
  display: grid;
  grid-template-columns: 14px minmax(0, 1.15fr) minmax(0, 0.85fr) 14px minmax(0, 0.9fr) auto;
  gap: 6px;
  align-items: center;
  padding: 4px 6px;
  border-radius: var(--r-xs);
  cursor: pointer;
  font-size: var(--fs-sm);
  transition: background 0.15s var(--ease);
}
.colrow:hover { background: var(--hover); }
.colrow:active { transform: scale(0.995); }
.colrow input { width: 13px; height: 13px; accent-color: var(--accent); cursor: pointer; }
.colrow input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.colrow .nm, .colrow .src, .colrow .dst { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.colrow .src { color: var(--ink-2); }
.colrow .dst { color: var(--ink); }
.colrow .arrow { color: var(--ink-3); text-align: center; }
.small.warn { color: var(--warn-ink); }
@media (max-width: 760px) {
  .colrow { grid-template-columns: 14px minmax(0, 1fr) minmax(0, 0.8fr) 12px minmax(0, 0.8fr); }
  .colrow .pill { display: none; }
}
</style>