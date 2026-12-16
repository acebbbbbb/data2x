<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { api, type Connection, type HealthContract, type TableInfo } from '../api'
import AppIcon from './AppIcon.vue'
import { toast, toastError } from '../lib/feedback'

/**
 * 数据契约编辑器。
 * 目标对象的三级选择（连接 → schema → 表）全部走 api.conns 的真实接口；
 * 源端行数对账（后端 SELECT COUNT(*)）同样用真实级联，且补上了旧表单缺失的源 schema。
 * 提交时 conn_id / src_conn_id 始终是数字 ID。
 */
const props = defineProps<{ contract: HealthContract }>()
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'saved', info: { created: boolean; label: string }): void
}>()

/** 单次表列表请求上限；后端支持 offset，但前端 api wrapper 没有暴露，UI 只能取前 N 条并如实提示。 */
const TABLE_LIMIT = 200
const LAG_SECONDS_MAX = 2_000_000_000

function errText(e: unknown): string {
  const x = e as { message?: string; error?: string } | null | undefined
  return x?.message || x?.error || String(e)
}

const KIND_LABEL: Record<string, string> = { hana: 'HANA', mysql: 'MySQL', doris: 'Doris' }
function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? (kind || '未知类型')
}

const init = props.contract
const form = reactive({
  id: init.id ?? null,
  kind: init.kind === 'mv' ? 'mv' : 'table',
  conn_id: Number(init.conn_id) || 0,
  schema: init.schema || '',
  tbl: init.tbl || '',
  date_col: init.date_col || '',
  key_cols: init.key_cols || '',
  row_delta_pct: init.row_delta_pct ?? 30,
  enabled: init.enabled !== false,
  note: init.note || '',
  src_conn_id: Number(init.src_conn_id) || 0,
  src_schema: init.src_schema || '',
  src_tbl: init.src_tbl || '',
})
const lagHours = ref<number | string>(Number(init.max_lag_secs ?? 0) / 3600)
const isEdit = computed(() => form.id != null)

type ErrKey = 'conn' | 'schema' | 'tbl' | 'lag' | 'delta' | 'src_schema' | 'src_tbl'
const fieldErrs = reactive<Record<ErrKey, string>>({
  conn: '', schema: '', tbl: '', lag: '', delta: '', src_schema: '', src_tbl: '',
})
const formError = ref('')
const saveErr = ref('')
const saving = ref(false)

// ────────────────────────────── 连接下拉（目标 + 源共用 api.conns.list()） ──────────────────────────────

const conns = ref<Connection[]>([])
const connsLoading = ref(false)
const connsLoaded = ref(false)
const connsErr = ref('')
let connsSeq = 0

async function loadConns(notify = false) {
  const seq = ++connsSeq
  connsLoading.value = true
  connsErr.value = ''
  try {
    const list = await api.conns.list()
    if (seq !== connsSeq) return
    conns.value = Array.isArray(list) ? list : []
    connsLoaded.value = true
  } catch (e) {
    if (seq !== connsSeq) return
    connsErr.value = errText(e)
    connsLoaded.value = false
    if (notify) toastError(e, '加载连接列表失败')
  } finally {
    if (seq === connsSeq) connsLoading.value = false
  }
}

const connById = computed(() => {
  const map = new Map<number, Connection>()
  for (const c of conns.value) map.set(c.id, c)
  return map
})
const targetConn = computed(() => connById.value.get(form.conn_id) ?? null)
const srcConn = computed(() => connById.value.get(form.src_conn_id) ?? null)

function matchConn(c: Connection, kw: string): boolean {
  if (!kw) return true
  const hay = `${c.name ?? ''} ${c.kind ?? ''} ${kindLabel(c.kind ?? '')} #${c.id} ${c.id}`.toLowerCase()
  return hay.includes(kw)
}

// —— 目标连接 combobox ——
const connOpen = ref(false)
const connQuery = ref('')
const connComboEl = ref<HTMLElement | null>(null)
const connTriggerEl = ref<HTMLButtonElement | null>(null)
const connSearchEl = ref<HTMLInputElement | null>(null)
const filteredConns = computed(() => {
  const kw = connQuery.value.trim().toLowerCase()
  return conns.value.filter((c) => matchConn(c, kw))
})
const connFoot = computed(() => {
  const kw = connQuery.value.trim()
  if (kw) return `匹配 ${filteredConns.value.length} / 共 ${conns.value.length} 个连接`
  return `共 ${conns.value.length} 个连接 · 可按名称 / 类型 / #编号过滤`
})
const connTriggerLabel = computed(() => {
  if (targetConn.value) {
    return `目标连接：${targetConn.value.name || '未命名连接'}，${kindLabel(targetConn.value.kind)}，#${targetConn.value.id}。点击更换`
  }
  if (form.conn_id) return `目标连接 #${form.conn_id}（不在当前连接列表）。点击更换`
  return '选择目标连接（必填）'
})

// —— 源连接 combobox ——
const srcConnOpen = ref(false)
const srcConnQuery = ref('')
const srcConnComboEl = ref<HTMLElement | null>(null)
const srcConnTriggerEl = ref<HTMLButtonElement | null>(null)
const srcConnSearchEl = ref<HTMLInputElement | null>(null)
const filteredSrcConns = computed(() => {
  const kw = srcConnQuery.value.trim().toLowerCase()
  return conns.value.filter((c) => matchConn(c, kw))
})
const showNoSrcOption = computed(() => !srcConnQuery.value.trim())
const srcConnFoot = computed(() => {
  const kw = srcConnQuery.value.trim()
  if (kw) return `匹配 ${filteredSrcConns.value.length} / 共 ${conns.value.length} 个连接`
  return `共 ${conns.value.length} 个连接 · 可按名称 / 类型 / #编号过滤`
})
const srcConnTriggerLabel = computed(() => {
  if (srcConn.value) {
    return `源连接：${srcConn.value.name || '未命名连接'}，${kindLabel(srcConn.value.kind)}，#${srcConn.value.id}。点击更换`
  }
  if (form.src_conn_id) return `源连接 #${form.src_conn_id}（不在当前连接列表）。点击更换`
  return '不使用源端对账。点击选择源连接'
})

function closeConnPicker(refocus = false) {
  if (!connOpen.value) return
  connOpen.value = false
  connQuery.value = ''
  if (refocus) void nextTick(() => connTriggerEl.value?.focus())
}
function openConnPicker() {
  if (connOpen.value) {
    closeConnPicker()
    return
  }
  connOpen.value = true
  connQuery.value = ''
  if (!connsLoaded.value && !connsLoading.value) void loadConns()
  void nextTick(() => connSearchEl.value?.focus())
}
function closeSrcPicker(refocus = false) {
  if (!srcConnOpen.value) return
  srcConnOpen.value = false
  srcConnQuery.value = ''
  if (refocus) void nextTick(() => srcConnTriggerEl.value?.focus())
}
function openSrcConnPicker() {
  if (srcConnOpen.value) {
    closeSrcPicker()
    return
  }
  srcConnOpen.value = true
  srcConnQuery.value = ''
  if (!connsLoaded.value && !connsLoading.value) void loadConns()
  void nextTick(() => srcConnSearchEl.value?.focus())
}

// 键盘：从触发器 ArrowDown 直接打开；Esc 只关下拉，不关整个弹层。
function onConnTriggerKey(e: KeyboardEvent) {
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (!connOpen.value) openConnPicker()
  } else if (e.key === 'Escape' && connOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeConnPicker(true)
  }
}
function onSrcTriggerKey(e: KeyboardEvent) {
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (!srcConnOpen.value) openSrcConnPicker()
  } else if (e.key === 'Escape' && srcConnOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeSrcPicker(true)
  }
}
function focusFirstOption(root: HTMLElement | null) {
  root?.querySelector<HTMLElement>('.dhc-combo-opt')?.focus()
}
function pickFirstConn() {
  const first = filteredConns.value[0]
  if (first) pickConn(first)
}
function pickFirstSrcConn() {
  const first = filteredSrcConns.value[0]
  if (first) pickSrcConn(first)
}

// 焦点移出 / 点空白处关闭下拉。
function onConnFocusOut() {
  window.setTimeout(() => {
    if (!connOpen.value) return
    const a = document.activeElement
    if (!a || !connComboEl.value?.contains(a)) closeConnPicker()
  }, 0)
}
function onSrcConnFocusOut() {
  window.setTimeout(() => {
    if (!srcConnOpen.value) return
    const a = document.activeElement
    if (!a || !srcConnComboEl.value?.contains(a)) closeSrcPicker()
  }, 0)
}
function onDocPointerDown(e: PointerEvent) {
  const t = e.target as Node | null
  if (connOpen.value && t && !connComboEl.value?.contains(t)) closeConnPicker()
  if (srcConnOpen.value && t && !srcConnComboEl.value?.contains(t)) closeSrcPicker()
}

// ────────────────────────────── 目标级联：schema → table ──────────────────────────────

const cascadeMsg = ref('')
const schemas = ref<string[]>([])
const schemasLoading = ref(false)
const schemasErr = ref('')
let schemasSeq = 0

const tables = ref<TableInfo[]>([])
const tableTotal = ref(0)
const tablesLoading = ref(false)
const tablesErr = ref('')
const tableQuery = ref('')
let tablesSeq = 0
let tableDebounce: number | undefined

const schemaOptions = computed(() => {
  const list = schemas.value.slice()
  if (form.schema && !list.includes(form.schema)) list.unshift(form.schema)
  return list
})
const schemaPlaceholder = computed(() => {
  if (!form.conn_id) return '先选择连接'
  if (schemasLoading.value) return '正在加载 schema…'
  if (schemasErr.value) return 'schema 加载失败'
  if (!schemaOptions.value.length) return '这个连接下没有 schema'
  return '请选择 schema'
})
const schemaDisabled = computed(
  () => !form.conn_id || schemasLoading.value || !!schemasErr.value || !schemaOptions.value.length,
)

const tableOptions = computed(() => {
  const list = tables.value.map((t) => ({ name: t.name, comment: t.comment ?? '' }))
  if (form.tbl && !list.some((t) => t.name === form.tbl)) list.unshift({ name: form.tbl, comment: '' })
  return list
})
const tablePlaceholder = computed(() => {
  if (!form.schema) return '先选择 schema'
  if (tablesLoading.value) return '正在读取表…'
  if (tablesErr.value) return '表列表加载失败，请重试'
  if (!tableOptions.value.length) return '没有可选择的表'
  return '请选择要巡检的表'
})
const tableDisabled = computed(
  () => !form.schema || tablesLoading.value || !!tablesErr.value || !tableOptions.value.length,
)
const tableHint = computed(() => {
  if (!form.schema || tablesLoading.value || tablesErr.value || tableTotal.value <= 0) return ''
  const q = tableQuery.value.trim()
  if (tableTotal.value > tables.value.length) {
    return `匹配 ${tableTotal.value} 张表，仅显示前 ${tables.value.length} 张（单次上限 ${TABLE_LIMIT} 张）${q ? '；可继续输入关键词缩小范围。' : '；可输入关键词缩小范围。'}`
  }
  return q ? `匹配 ${tableTotal.value} 张表` : `共 ${tableTotal.value} 张表`
})

function clearTargetTableState() {
  tablesSeq++
  window.clearTimeout(tableDebounce)
  tables.value = []
  tableTotal.value = 0
  tablesLoading.value = false
  tablesErr.value = ''
}

async function loadSchemas(connId: number, notify = false) {
  const seq = ++schemasSeq
  schemasErr.value = ''
  if (!connId) {
    schemas.value = []
    schemasLoading.value = false
    return
  }
  schemasLoading.value = true
  try {
    const list = await api.conns.schemas(connId)
    if (seq !== schemasSeq) return
    schemas.value = Array.isArray(list) ? list : []
  } catch (e) {
    if (seq !== schemasSeq) return
    schemas.value = []
    schemasErr.value = errText(e)
    if (notify) toastError(e, '加载 schema 失败')
  } finally {
    if (seq === schemasSeq) schemasLoading.value = false
  }
}

async function loadTables(notify = false) {
  const seq = ++tablesSeq
  const connId = form.conn_id
  const schema = form.schema
  const q = tableQuery.value.trim()
  tablesErr.value = ''
  if (!connId || !schema) {
    tables.value = []
    tableTotal.value = 0
    tablesLoading.value = false
    return
  }
  tablesLoading.value = true
  try {
    const r = await api.conns.tables(connId, schema, q, TABLE_LIMIT)
    if (seq !== tablesSeq) return
    tables.value = Array.isArray(r?.items) ? r.items : []
    tableTotal.value = Number.isFinite(Number(r?.total)) ? Number(r.total) : tables.value.length
  } catch (e) {
    if (seq !== tablesSeq) return
    tables.value = []
    tableTotal.value = 0
    tablesErr.value = errText(e)
    if (notify) toastError(e, '加载表列表失败')
  } finally {
    if (seq === tablesSeq) tablesLoading.value = false
  }
}

function retrySchemas() {
  if (!form.conn_id || schemasLoading.value) return
  void loadSchemas(form.conn_id, true)
}
function retryTables() {
  if (!form.conn_id || !form.schema || tablesLoading.value) return
  void loadTables(true)
}

function pickConn(c: Connection) {
  closeConnPicker()
  if (c.id === form.conn_id) return
  const hadDownstream = !!(form.schema || form.tbl)
  form.conn_id = c.id
  form.schema = ''
  form.tbl = ''
  fieldErrs.conn = ''
  fieldErrs.schema = ''
  fieldErrs.tbl = ''
  formError.value = ''
  // 旧请求一律作废：先清空 schema 与表，再拉新连接的 schema。
  schemasSeq++
  schemas.value = []
  schemasLoading.value = false
  schemasErr.value = ''
  tableQuery.value = ''
  clearTargetTableState()
  cascadeMsg.value = ''
  if (hadDownstream) {
    const msg = `已切换到连接「${c.name || '未命名连接'}」，原 schema 与表已清空，请重新选择。`
    cascadeMsg.value = msg
    toast(msg, 'info')
  }
  void loadSchemas(c.id)
}

// 这两个 handler 在 v-model 已更新 form.schema / form.tbl 之后触发；先取旧表再清空。
function onSchemaChange() {
  const hadTbl = !!form.tbl
  const next = form.schema
  form.tbl = ''
  fieldErrs.schema = ''
  fieldErrs.tbl = ''
  formError.value = ''
  tableQuery.value = ''
  clearTargetTableState()
  cascadeMsg.value = next && hadTbl ? `已切换 schema 为「${next}」，原表已清空，请重新选择表。` : ''
  if (next) void loadTables()
}
function onTableChange() {
  fieldErrs.tbl = ''
  if (form.tbl) cascadeMsg.value = ''
}
function onTableQueryInput(e: Event) {
  tableQuery.value = (e.target as HTMLInputElement).value
  window.clearTimeout(tableDebounce)
  tableDebounce = window.setTimeout(() => {
    if (form.conn_id && form.schema) void loadTables()
  }, 280)
}
function runTableSearchNow() {
  window.clearTimeout(tableDebounce)
  if (form.conn_id && form.schema) void loadTables()
}
function clearTableSearch() {
  tableQuery.value = ''
  runTableSearchNow()
}

// ────────────────────────────── 源端级联：源连接 → 源 schema → 源表 ──────────────────────────────

const srcCascadeMsg = ref('')
const srcSchemas = ref<string[]>([])
const srcSchemasLoading = ref(false)
const srcSchemasErr = ref('')
let srcSchemasSeq = 0

const srcTables = ref<TableInfo[]>([])
const srcTableTotal = ref(0)
const srcTablesLoading = ref(false)
const srcTablesErr = ref('')
const srcTableQuery = ref('')
let srcTablesSeq = 0
let srcTableDebounce: number | undefined

const srcSchemaOptions = computed(() => {
  const list = srcSchemas.value.slice()
  if (form.src_schema && !list.includes(form.src_schema)) list.unshift(form.src_schema)
  return list
})
const srcSchemaPlaceholder = computed(() => {
  if (!form.src_conn_id) return '先选择源连接'
  if (srcSchemasLoading.value) return '正在加载源 schema…'
  if (srcSchemasErr.value) return '源 schema 加载失败'
  if (!srcSchemaOptions.value.length) return '这个连接下没有 schema'
  return '请选择源 schema'
})
const srcSchemaDisabled = computed(
  () => !form.src_conn_id || srcSchemasLoading.value || !!srcSchemasErr.value || !srcSchemaOptions.value.length,
)

const srcTableOptions = computed(() => {
  const list = srcTables.value.map((t) => ({ name: t.name, comment: t.comment ?? '' }))
  if (form.src_tbl && !list.some((t) => t.name === form.src_tbl)) list.unshift({ name: form.src_tbl, comment: '' })
  return list
})
const srcTablePlaceholder = computed(() => {
  if (!form.src_schema) return '先选择源 schema'
  if (srcTablesLoading.value) return '正在读取源表…'
  if (srcTablesErr.value) return '源表列表加载失败，请重试'
  if (!srcTableOptions.value.length) return '没有可选择的源表'
  return '请选择用于对账的源表'
})
const srcTableDisabled = computed(
  () => !form.src_schema || srcTablesLoading.value || !!srcTablesErr.value || !srcTableOptions.value.length,
)
const srcTableHint = computed(() => {
  if (!form.src_schema || srcTablesLoading.value || srcTablesErr.value || srcTableTotal.value <= 0) return ''
  const q = srcTableQuery.value.trim()
  if (srcTableTotal.value > srcTables.value.length) {
    return `匹配 ${srcTableTotal.value} 张表，仅显示前 ${srcTables.value.length} 张（单次上限 ${TABLE_LIMIT} 张）；可输入关键词缩小范围。`
  }
  return q ? `匹配 ${srcTableTotal.value} 张表` : `共 ${srcTableTotal.value} 张表`
})

function clearSrcTableState() {
  srcTablesSeq++
  window.clearTimeout(srcTableDebounce)
  srcTables.value = []
  srcTableTotal.value = 0
  srcTablesLoading.value = false
  srcTablesErr.value = ''
}

async function loadSrcSchemas(connId: number, notify = false) {
  const seq = ++srcSchemasSeq
  srcSchemasErr.value = ''
  if (!connId) {
    srcSchemas.value = []
    srcSchemasLoading.value = false
    return
  }
  srcSchemasLoading.value = true
  try {
    const list = await api.conns.schemas(connId)
    if (seq !== srcSchemasSeq) return
    srcSchemas.value = Array.isArray(list) ? list : []
  } catch (e) {
    if (seq !== srcSchemasSeq) return
    srcSchemas.value = []
    srcSchemasErr.value = errText(e)
    if (notify) toastError(e, '加载源 schema 失败')
  } finally {
    if (seq === srcSchemasSeq) srcSchemasLoading.value = false
  }
}

async function loadSrcTables(notify = false) {
  const seq = ++srcTablesSeq
  const connId = form.src_conn_id
  const schema = form.src_schema
  const q = srcTableQuery.value.trim()
  srcTablesErr.value = ''
  if (!connId || !schema) {
    srcTables.value = []
    srcTableTotal.value = 0
    srcTablesLoading.value = false
    return
  }
  srcTablesLoading.value = true
  try {
    const r = await api.conns.tables(connId, schema, q, TABLE_LIMIT)
    if (seq !== srcTablesSeq) return
    srcTables.value = Array.isArray(r?.items) ? r.items : []
    srcTableTotal.value = Number.isFinite(Number(r?.total)) ? Number(r.total) : srcTables.value.length
  } catch (e) {
    if (seq !== srcTablesSeq) return
    srcTables.value = []
    srcTableTotal.value = 0
    srcTablesErr.value = errText(e)
    if (notify) toastError(e, '加载源表列表失败')
  } finally {
    if (seq === srcTablesSeq) srcTablesLoading.value = false
  }
}

function retrySrcSchemas() {
  if (!form.src_conn_id || srcSchemasLoading.value) return
  void loadSrcSchemas(form.src_conn_id, true)
}
function retrySrcTables() {
  if (!form.src_conn_id || !form.src_schema || srcTablesLoading.value) return
  void loadSrcTables(true)
}

function pickSrcConn(c: Connection | null) {
  closeSrcPicker()
  const id = c ? c.id : 0
  if (id === form.src_conn_id) return
  const hadDown = !!(form.src_conn_id && (form.src_schema || form.src_tbl))
  form.src_conn_id = id
  form.src_schema = ''
  form.src_tbl = ''
  fieldErrs.src_schema = ''
  fieldErrs.src_tbl = ''
  formError.value = ''
  srcSchemasSeq++
  srcSchemas.value = []
  srcSchemasLoading.value = false
  srcSchemasErr.value = ''
  srcTableQuery.value = ''
  clearSrcTableState()
  srcCascadeMsg.value = ''
  if (id) {
    if (hadDown) {
      srcCascadeMsg.value = `已切换源连接「${c?.name || '未命名连接'}」，源 schema 与源表已清空，请重新选择。`
    }
    void loadSrcSchemas(id)
  } else if (hadDown) {
    srcCascadeMsg.value = '已关闭源端对账，原源 schema 与源表已清空。'
  }
}

function onSrcSchemaChange() {
  const hadTbl = !!form.src_tbl
  const next = form.src_schema
  form.src_tbl = ''
  fieldErrs.src_schema = ''
  fieldErrs.src_tbl = ''
  formError.value = ''
  srcTableQuery.value = ''
  clearSrcTableState()
  srcCascadeMsg.value = next && hadTbl ? `已切换源 schema 为「${next}」，源表已清空，请重新选择。` : ''
  if (next) void loadSrcTables()
}
function onSrcTableChange() {
  fieldErrs.src_tbl = ''
  if (form.src_tbl) srcCascadeMsg.value = ''
}
function onSrcTableQueryInput(e: Event) {
  srcTableQuery.value = (e.target as HTMLInputElement).value
  window.clearTimeout(srcTableDebounce)
  srcTableDebounce = window.setTimeout(() => {
    if (form.src_conn_id && form.src_schema) void loadSrcTables()
  }, 280)
}
function runSrcTableSearchNow() {
  window.clearTimeout(srcTableDebounce)
  if (form.src_conn_id && form.src_schema) void loadSrcTables()
}
function clearSrcTableSearch() {
  srcTableQuery.value = ''
  runSrcTableSearchNow()
}

// ────────────────────────────── 校验 / 保存 ──────────────────────────────

function validate(): string {
  if (!form.conn_id) fieldErrs.conn = '请选择目标连接'
  if (!form.schema) fieldErrs.schema = '请选择 schema'
  if (!form.tbl) fieldErrs.tbl = '请选择要巡检的表'

  const lagRaw = String(lagHours.value ?? '').trim()
  if (lagRaw !== '') {
    const lagNum = Number(lagRaw)
    if (!Number.isFinite(lagNum) || lagNum < 0) {
      fieldErrs.lag = '请填写不小于 0 的小时数，或留空表示不限制'
    } else if (Math.round(lagNum * 3600) > LAG_SECONDS_MAX) {
      fieldErrs.lag = '滞后上限过大，请填写更小的小时数'
    }
  }

  const deltaRaw = String(form.row_delta_pct ?? '').trim()
  const deltaNum = Number(deltaRaw)
  if (deltaRaw === '' || !Number.isFinite(deltaNum) || deltaNum < 0 || deltaNum > 100) {
    fieldErrs.delta = '请填写 0–100 之间的跌幅百分比'
  }

  if (form.src_conn_id > 0) {
    if (!form.src_schema) fieldErrs.src_schema = '启用源端对账时，请选择源 schema'
    if (!form.src_tbl) fieldErrs.src_tbl = '启用源端对账时，请选择源表'
  }

  const order: [ErrKey, string][] = [
    ['conn', 'dhc-conn-trigger'],
    ['schema', 'dhc-schema'],
    ['tbl', 'dhc-tbl'],
    ['lag', 'dhc-lag'],
    ['delta', 'dhc-delta'],
    ['src_schema', 'dhc-src-schema'],
    ['src_tbl', 'dhc-src-tbl'],
  ]
  for (const [k, id] of order) {
    if (fieldErrs[k]) return id
  }
  return ''
}

function buildPayload(): Partial<HealthContract> {
  const lagRaw = String(lagHours.value ?? '').trim()
  const lagNum = lagRaw === '' ? 0 : Number(lagRaw)
  return {
    kind: form.kind === 'mv' ? 'mv' : 'table',
    conn_id: Number(form.conn_id),
    schema: form.schema.trim(),
    tbl: form.tbl,
    date_col: form.date_col.trim(),
    key_cols: form.key_cols.trim(),
    max_lag_secs: Math.round(lagNum * 3600),
    row_delta_pct: Number(form.row_delta_pct),
    src_conn_id: form.src_conn_id ? Number(form.src_conn_id) : 0,
    src_schema: form.src_conn_id ? form.src_schema : '',
    src_tbl: form.src_conn_id ? form.src_tbl : '',
    enabled: !!form.enabled,
    note: form.note.trim(),
  }
}

async function save() {
  if (saving.value) return
  formError.value = ''
  saveErr.value = ''
  for (const k of Object.keys(fieldErrs) as ErrKey[]) fieldErrs[k] = ''
  const firstInvalid = validate()
  if (firstInvalid) {
    formError.value = '还有必填项未完成或格式不正确，请检查标红的字段后再保存。'
    toast('请先补全数据契约的必填项。', 'warning')
    await nextTick()
    document.getElementById(firstInvalid)?.focus()
    return
  }
  const payload = buildPayload()
  const created = !isEdit.value
  saving.value = true
  try {
    if (created) await api.datahealth.createContract(payload)
    else await api.datahealth.updateContract(Number(form.id), payload)
    emit('saved', { created, label: `${payload.schema}.${payload.tbl}` })
  } catch (e) {
    saveErr.value = `保存失败：${errText(e)}`
    toastError(e, '保存数据契约失败')
  } finally {
    saving.value = false
  }
}

function requestClose() {
  if (saving.value) return
  emit('close')
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown)
  void loadConns()
  // 编辑已有契约：自动加载当前连接下的 schema 与表，并把当前值作为兜底选项保留。
  if (form.conn_id) {
    void loadSchemas(form.conn_id)
    if (form.schema) void loadTables()
  }
  if (form.src_conn_id) {
    void loadSrcSchemas(form.src_conn_id)
    if (form.src_schema) void loadSrcTables()
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown)
  window.clearTimeout(tableDebounce)
  window.clearTimeout(srcTableDebounce)
  connsSeq++
  schemasSeq++
  tablesSeq++
  srcSchemasSeq++
  srcTablesSeq++
})
</script>

<template>
  <div class="overlay" v-sheet @click.self="requestClose">
    <div class="sheet dhc-sheet">
      <div class="sheet-head dhc-head">
        <div class="dhc-head-text">
          <h2>{{ isEdit ? '编辑数据契约' : '新增数据契约' }}</h2>
          <p class="sub">
            为一张表设定健康阈值。连接、schema、表与源表都取自真实连接；阈值留空或填 0 表示不限制。
          </p>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-icon dhc-close"
          aria-label="关闭契约编辑"
          :disabled="saving"
          @click="requestClose"
        >
          <AppIcon name="close" :size="16" />
        </button>
      </div>

      <div class="sheet-body dhc-body">
        <div v-if="formError || saveErr" class="dhc-alert" role="alert">
          <AppIcon name="warning" :size="16" aria-hidden="true" />
          <span>{{ formError || saveErr }}</span>
          <button
            v-if="saveErr"
            type="button"
            class="btn btn-sm"
            :disabled="saving"
            @click="save"
          >重试保存</button>
        </div>

        <form id="dhc-form" class="dhc-form" novalidate @submit.prevent="save">
          <!-- 目标对象 -->
          <section class="dhc-section" aria-labelledby="dhc-sec-target">
            <div class="dhc-section-head">
              <span id="dhc-sec-target" class="dhc-section-title">目标对象</span>
              <span class="dhc-section-sub">连接 → schema → 表，逐级从真实连接读取。</span>
            </div>

            <div class="dhc-row-2">
              <div class="dhc-field">
                <label class="dhc-label" for="dhc-kind">对象类型</label>
                <select id="dhc-kind" v-model="form.kind" class="select">
                  <option value="table">表（同步表 / 数据库表）</option>
                  <option value="mv">物化视图（MV）</option>
                </select>
              </div>

              <div class="dhc-field">
                <div class="dhc-label" id="dhc-conn-label">
                  目标连接 <span class="dhc-req" aria-hidden="true">*</span>
                </div>
                <div
                  ref="connComboEl"
                  class="dhc-combo"
                  @focusout="onConnFocusOut"
                >
                  <button
                    id="dhc-conn-trigger"
                    ref="connTriggerEl"
                    type="button"
                    class="dhc-combo-btn"
                    :class="{ open: connOpen, bad: !!fieldErrs.conn }"
                    aria-haspopup="listbox"
                    :aria-expanded="connOpen"
                    :aria-controls="connOpen ? 'dhc-conn-list' : undefined"
                    :aria-label="connTriggerLabel"
                    :aria-invalid="!!fieldErrs.conn"
                    @click="openConnPicker"
                    @keydown="onConnTriggerKey"
                  >
                    <span v-if="targetConn" id="dhc-conn-value" class="dhc-combo-value">
                      <span class="dhc-opt-name">{{ targetConn.name || '未命名连接' }}</span>
                      <span class="dhc-kind">{{ kindLabel(targetConn.kind) }}</span>
                      <span class="dhc-id">#{{ targetConn.id }}</span>
                    </span>
                    <span v-else-if="form.conn_id" id="dhc-conn-value" class="dhc-combo-value">
                      <span class="dhc-opt-name">连接 #{{ form.conn_id }}</span>
                      <span class="dhc-id">不在当前列表</span>
                    </span>
                    <span v-else id="dhc-conn-value" class="dhc-combo-value dhc-placeholder">搜索并选择连接…</span>
                    <AppIcon name="chevron-down" :size="15" class="dhc-chev" :class="{ flip: connOpen }" aria-hidden="true" />
                  </button>

                  <div
                    v-if="connOpen"
                    class="dhc-combo-panel"
                    @keydown.esc.stop.prevent="closeConnPicker(true)"
                  >
                    <div class="dhc-combo-search">
                      <AppIcon name="search" :size="15" aria-hidden="true" />
                      <input
                        ref="connSearchEl"
                        v-model="connQuery"
                        type="text"
                        placeholder="搜索连接：名称 / 类型 / #编号"
                        aria-label="搜索连接（名称、类型或编号）"
                        autocomplete="off"
                        @keydown.down.prevent="focusFirstOption(connComboEl)"
                        @keydown.enter.prevent="pickFirstConn"
                      />
                    </div>

                    <div v-if="connsLoading && !connsLoaded" class="dhc-combo-state" role="status">
                      正在读取连接列表…
                    </div>
                    <div v-else-if="connsErr" class="dhc-combo-state err" role="alert">
                      <span>连接列表加载失败：{{ connsErr }}</span>
                      <button
                        type="button"
                        class="btn btn-sm"
                        :disabled="connsLoading"
                        @click="loadConns(true)"
                      >{{ connsLoading ? '重试中…' : '重试' }}</button>
                    </div>
                    <template v-else>
                      <ul
                        v-if="filteredConns.length"
                        id="dhc-conn-list"
                        class="dhc-combo-list"
                        role="listbox"
                        aria-label="连接列表"
                      >
                        <li v-for="c in filteredConns" :key="c.id" role="none">
                          <button
                            type="button"
                            role="option"
                            class="dhc-combo-opt"
                            :class="{ on: c.id === form.conn_id }"
                            :aria-selected="c.id === form.conn_id"
                            @click="pickConn(c)"
                          >
                            <span class="dhc-opt-main">
                              <span class="dhc-opt-name">{{ c.name || '未命名连接' }}</span>
                              <span class="dhc-kind">{{ kindLabel(c.kind) }}</span>
                              <span class="dhc-id">#{{ c.id }}</span>
                            </span>
                            <AppIcon v-if="c.id === form.conn_id" name="check" :size="14" aria-hidden="true" />
                          </button>
                        </li>
                      </ul>
                      <div v-if="!conns.length" class="dhc-combo-state">
                        还没有配置连接。请先到「连接管理」创建连接，再回来选择。
                      </div>
                      <div v-else-if="!filteredConns.length" class="dhc-combo-state">
                        <span>没有匹配「{{ connQuery.trim() }}」的连接。</span>
                        <button type="button" class="dhc-linkbtn" @click="connQuery = ''">清除搜索</button>
                      </div>
                      <div v-if="conns.length" class="dhc-combo-foot">{{ connFoot }}</div>
                    </template>
                  </div>
                </div>
                <div v-if="fieldErrs.conn" class="field-err" role="alert">{{ fieldErrs.conn }}</div>
                <div v-if="cascadeMsg" class="dhc-notice" role="status">
                  <AppIcon name="info" :size="14" aria-hidden="true" />
                  <span>{{ cascadeMsg }}</span>
                </div>
              </div>
            </div>

            <div class="dhc-row-eq">
              <div class="dhc-field">
                <label class="dhc-label" for="dhc-schema">schema <span class="dhc-req" aria-hidden="true">*</span></label>
                <select
                  id="dhc-schema"
                  v-model="form.schema"
                  class="select"
                  :class="{ bad: !!fieldErrs.schema }"
                  :disabled="schemaDisabled"
                  :aria-invalid="!!fieldErrs.schema"
                  @change="onSchemaChange"
                >
                  <option value="" disabled>{{ schemaPlaceholder }}</option>
                  <option v-for="s in schemaOptions" :key="s" :value="s">{{ s }}</option>
                </select>
                <div v-if="schemasErr" class="dhc-inline-err" role="alert">
                  <span>schema 加载失败：{{ schemasErr }}</span>
                  <button
                    type="button"
                    class="btn btn-sm btn-ghost"
                    :disabled="schemasLoading"
                    @click="retrySchemas"
                  >{{ schemasLoading ? '重试中…' : '重试' }}</button>
                </div>
                <div v-else-if="fieldErrs.schema" class="field-err" role="alert">{{ fieldErrs.schema }}</div>
                <div v-else-if="schemasLoading" class="dhc-hint" role="status">正在读取 schema…</div>
                <div v-else-if="form.conn_id && !schemas.length && !schemaOptions.length" class="dhc-hint">
                  这个连接下没有可选 schema，请换一个连接。
                </div>
              </div>

              <div class="dhc-field">
                <label class="dhc-label" for="dhc-tbl">表 <span class="dhc-req" aria-hidden="true">*</span></label>
                <div class="dhc-table-search" :class="{ disabled: !form.schema }">
                  <AppIcon name="search" :size="14" aria-hidden="true" />
                  <input
                    type="text"
                    :value="tableQuery"
                    placeholder="搜索表名（可选）"
                    aria-label="搜索当前 schema 下的表"
                    autocomplete="off"
                    :disabled="!form.schema"
                    @input="onTableQueryInput($event)"
                    @keydown.enter.prevent="runTableSearchNow"
                  />
                  <button
                    v-if="tableQuery"
                    type="button"
                    class="dhc-clear"
                    aria-label="清除表搜索"
                    @click="clearTableSearch"
                  >
                    <AppIcon name="close" :size="12" aria-hidden="true" />
                  </button>
                </div>
                <select
                  id="dhc-tbl"
                  v-model="form.tbl"
                  class="select"
                  :class="{ bad: !!fieldErrs.tbl }"
                  :disabled="tableDisabled"
                  :aria-invalid="!!fieldErrs.tbl"
                  @change="onTableChange"
                >
                  <option value="" disabled>{{ tablePlaceholder }}</option>
                  <option v-for="t in tableOptions" :key="t.name" :value="t.name">
                    {{ t.name }}{{ t.comment ? ` · ${t.comment}` : '' }}
                  </option>
                </select>
                <div v-if="fieldErrs.tbl" class="field-err" role="alert">{{ fieldErrs.tbl }}</div>
                <div v-else-if="tablesErr" class="dhc-inline-err" role="alert">
                  <span>表列表加载失败：{{ tablesErr }}</span>
                  <button
                    type="button"
                    class="btn btn-sm btn-ghost"
                    :disabled="tablesLoading"
                    @click="retryTables"
                  >{{ tablesLoading ? '重试中…' : '重试' }}</button>
                </div>
                <div v-else-if="tablesLoading" class="dhc-hint" role="status">正在读取表列表…</div>
                <div v-else-if="form.schema && !tables.length" class="dhc-hint dhc-empty-hint">
                  <span v-if="tableQuery.trim()">没有匹配「{{ tableQuery.trim() }}」的表。</span>
                  <span v-else>这个 schema 下暂未读到可选的表。</span>
                  <button v-if="tableQuery.trim()" type="button" class="dhc-linkbtn" @click="clearTableSearch">
                    清除搜索
                  </button>
                  <button v-else type="button" class="dhc-linkbtn" @click="retryTables">重新加载</button>
                </div>
                <div v-else-if="tableHint" class="dhc-hint">{{ tableHint }}</div>
                <div v-else-if="!form.schema" class="dhc-hint">先选连接与 schema，再搜索并选择表。</div>
              </div>
            </div>
          </section>

          <!-- 阈值 -->
          <section class="dhc-section" aria-labelledby="dhc-sec-threshold">
            <div class="dhc-section-head">
              <span id="dhc-sec-threshold" class="dhc-section-title">告警阈值</span>
              <span class="dhc-section-sub">越界才告警；留空或填 0 表示不限制。</span>
            </div>
            <div class="dhc-row-eq">
              <div class="dhc-field">
                <label class="dhc-label" for="dhc-lag">
                  滞后上限 <span class="dhc-unit">小时</span>
                </label>
                <input
                  id="dhc-lag"
                  v-model.number="lagHours"
                  class="input"
                  :class="{ bad: !!fieldErrs.lag }"
                  type="number"
                  min="0"
                  step="0.5"
                  inputmode="decimal"
                  placeholder="如 36（留空不限制）"
                  :aria-invalid="!!fieldErrs.lag"
                  @input="fieldErrs.lag = ''"
                />
                <div v-if="fieldErrs.lag" class="field-err" role="alert">{{ fieldErrs.lag }}</div>
                <div v-else class="dhc-hint">最近一次成功巡检距今超过该值即告警；保存时换算为秒。</div>
              </div>
              <div class="dhc-field">
                <label class="dhc-label" for="dhc-delta">
                  行数环比跌幅 <span class="dhc-unit">%</span>
                </label>
                <input
                  id="dhc-delta"
                  v-model.number="form.row_delta_pct"
                  class="input"
                  :class="{ bad: !!fieldErrs.delta }"
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  inputmode="decimal"
                  placeholder="如 30"
                  :aria-invalid="!!fieldErrs.delta"
                  @input="fieldErrs.delta = ''"
                />
                <div v-if="fieldErrs.delta" class="field-err" role="alert">{{ fieldErrs.delta }}</div>
                <div v-else class="dhc-hint">与上一周期相比，行数下降超过该百分比即告警（0–100）。</div>
              </div>
            </div>
          </section>

          <!-- 源端对账 -->
          <section class="dhc-section" aria-labelledby="dhc-sec-source">
            <div class="dhc-section-head">
              <span id="dhc-sec-source" class="dhc-section-title">源端行数对账 <span class="dhc-opt">（可选）</span></span>
              <span class="dhc-section-sub">启用后后端会按「源 schema.源表」执行 SELECT COUNT(*) 对账，请选齐三级。</span>
            </div>

            <div class="dhc-field">
              <div class="dhc-label" id="dhc-src-conn-label">源连接</div>
              <div ref="srcConnComboEl" class="dhc-combo" @focusout="onSrcConnFocusOut">
                <button
                  id="dhc-src-conn-trigger"
                  ref="srcConnTriggerEl"
                  type="button"
                  class="dhc-combo-btn"
                  :class="{ open: srcConnOpen }"
                  aria-haspopup="listbox"
                  :aria-expanded="srcConnOpen"
                  :aria-controls="srcConnOpen ? 'dhc-src-conn-list' : undefined"
                  :aria-label="srcConnTriggerLabel"
                  @click="openSrcConnPicker"
                  @keydown="onSrcTriggerKey"
                >
                  <span v-if="srcConn" class="dhc-combo-value">
                    <span class="dhc-opt-name">{{ srcConn.name || '未命名连接' }}</span>
                    <span class="dhc-kind">{{ kindLabel(srcConn.kind) }}</span>
                    <span class="dhc-id">#{{ srcConn.id }}</span>
                  </span>
                  <span v-else-if="form.src_conn_id" class="dhc-combo-value">
                    <span class="dhc-opt-name">连接 #{{ form.src_conn_id }}</span>
                    <span class="dhc-id">不在当前列表</span>
                  </span>
                  <span v-else class="dhc-combo-value dhc-placeholder">不使用源端对账（只检查滞后与环比）</span>
                  <AppIcon name="chevron-down" :size="15" class="dhc-chev" :class="{ flip: srcConnOpen }" aria-hidden="true" />
                </button>

                <div
                  v-if="srcConnOpen"
                  class="dhc-combo-panel"
                  @keydown.esc.stop.prevent="closeSrcPicker(true)"
                >
                  <div class="dhc-combo-search">
                    <AppIcon name="search" :size="15" aria-hidden="true" />
                    <input
                      ref="srcConnSearchEl"
                      v-model="srcConnQuery"
                      type="text"
                      placeholder="搜索源连接：名称 / 类型 / #编号"
                      aria-label="搜索源连接（名称、类型或编号）"
                      autocomplete="off"
                      @keydown.down.prevent="focusFirstOption(srcConnComboEl)"
                      @keydown.enter.prevent="pickFirstSrcConn"
                    />
                  </div>

                  <div v-if="connsLoading && !connsLoaded" class="dhc-combo-state" role="status">
                    正在读取连接列表…
                  </div>
                  <div v-else-if="connsErr" class="dhc-combo-state err" role="alert">
                    <span>连接列表加载失败：{{ connsErr }}</span>
                    <button type="button" class="btn btn-sm" :disabled="connsLoading" @click="loadConns(true)">
                      {{ connsLoading ? '重试中…' : '重试' }}
                    </button>
                  </div>
                  <template v-else>
                    <ul id="dhc-src-conn-list" class="dhc-combo-list" role="listbox" aria-label="源连接列表">
                      <li v-if="showNoSrcOption" role="none">
                        <button
                          type="button"
                          role="option"
                          class="dhc-combo-opt"
                          :class="{ on: !form.src_conn_id }"
                          :aria-selected="!form.src_conn_id"
                          @click="pickSrcConn(null)"
                        >
                          <span class="dhc-opt-main">
                            <span class="dhc-opt-name">不使用源端对账</span>
                            <span class="dhc-id">只检查滞后与环比</span>
                          </span>
                          <AppIcon v-if="!form.src_conn_id" name="check" :size="14" aria-hidden="true" />
                        </button>
                      </li>
                      <li v-for="c in filteredSrcConns" :key="c.id" role="none">
                        <button
                          type="button"
                          role="option"
                          class="dhc-combo-opt"
                          :class="{ on: c.id === form.src_conn_id }"
                          :aria-selected="c.id === form.src_conn_id"
                          @click="pickSrcConn(c)"
                        >
                          <span class="dhc-opt-main">
                            <span class="dhc-opt-name">{{ c.name || '未命名连接' }}</span>
                            <span class="dhc-kind">{{ kindLabel(c.kind) }}</span>
                            <span class="dhc-id">#{{ c.id }}</span>
                          </span>
                          <AppIcon v-if="c.id === form.src_conn_id" name="check" :size="14" aria-hidden="true" />
                        </button>
                      </li>
                    </ul>
                    <div v-if="!conns.length" class="dhc-combo-state">
                      还没有配置连接；可以保持「不使用源端对账」，只填阈值保存。
                    </div>
                    <div v-else-if="srcConnQuery.trim() && !filteredSrcConns.length" class="dhc-combo-state">
                      <span>没有匹配「{{ srcConnQuery.trim() }}」的连接。</span>
                      <button type="button" class="dhc-linkbtn" @click="srcConnQuery = ''">清除搜索</button>
                    </div>
                    <div v-if="conns.length" class="dhc-combo-foot">{{ srcConnFoot }}</div>
                  </template>
                </div>
              </div>
              <div v-if="srcCascadeMsg" class="dhc-notice" role="status">
                <AppIcon name="info" :size="14" aria-hidden="true" />
                <span>{{ srcCascadeMsg }}</span>
              </div>
              <div v-if="!form.src_conn_id" class="dhc-hint">
                不填源端时只检查滞后与行数环比，不做源端行数对账。
              </div>
            </div>

            <template v-if="form.src_conn_id">
              <div class="dhc-row-eq">
                <div class="dhc-field">
                  <label class="dhc-label" for="dhc-src-schema">
                    源 schema <span class="dhc-req" aria-hidden="true">*</span>
                  </label>
                  <select
                    id="dhc-src-schema"
                    v-model="form.src_schema"
                    class="select"
                    :class="{ bad: !!fieldErrs.src_schema }"
                    :disabled="srcSchemaDisabled"
                    :aria-invalid="!!fieldErrs.src_schema"
                    @change="onSrcSchemaChange"
                  >
                    <option value="" disabled>{{ srcSchemaPlaceholder }}</option>
                    <option v-for="s in srcSchemaOptions" :key="s" :value="s">{{ s }}</option>
                  </select>
                  <div v-if="srcSchemasErr" class="dhc-inline-err" role="alert">
                    <span>源 schema 加载失败：{{ srcSchemasErr }}</span>
                    <button
                      type="button"
                      class="btn btn-sm btn-ghost"
                      :disabled="srcSchemasLoading"
                      @click="retrySrcSchemas"
                    >{{ srcSchemasLoading ? '重试中…' : '重试' }}</button>
                  </div>
                  <div v-else-if="fieldErrs.src_schema" class="field-err" role="alert">{{ fieldErrs.src_schema }}</div>
                  <div v-else-if="srcSchemasLoading" class="dhc-hint" role="status">正在读取源 schema…</div>
                  <div v-else-if="!srcSchemas.length && !srcSchemaOptions.length" class="dhc-hint">
                    这个连接下没有可选 schema，请换一个源连接。
                  </div>
                </div>

                <div class="dhc-field">
                  <label class="dhc-label" for="dhc-src-tbl">
                    源表 <span class="dhc-req" aria-hidden="true">*</span>
                  </label>
                  <div class="dhc-table-search" :class="{ disabled: !form.src_schema }">
                    <AppIcon name="search" :size="14" aria-hidden="true" />
                    <input
                      type="text"
                      :value="srcTableQuery"
                      placeholder="搜索源表名（可选）"
                      aria-label="搜索当前源 schema 下的源表"
                      autocomplete="off"
                      :disabled="!form.src_schema"
                      @input="onSrcTableQueryInput($event)"
                      @keydown.enter.prevent="runSrcTableSearchNow"
                    />
                    <button
                      v-if="srcTableQuery"
                      type="button"
                      class="dhc-clear"
                      aria-label="清除源表搜索"
                      @click="clearSrcTableSearch"
                    >
                      <AppIcon name="close" :size="12" aria-hidden="true" />
                    </button>
                  </div>
                  <select
                    id="dhc-src-tbl"
                    v-model="form.src_tbl"
                    class="select"
                    :class="{ bad: !!fieldErrs.src_tbl }"
                    :disabled="srcTableDisabled"
                    :aria-invalid="!!fieldErrs.src_tbl"
                    @change="onSrcTableChange"
                  >
                    <option value="" disabled>{{ srcTablePlaceholder }}</option>
                    <option v-for="t in srcTableOptions" :key="t.name" :value="t.name">
                      {{ t.name }}{{ t.comment ? ` · ${t.comment}` : '' }}
                    </option>
                  </select>
                  <div v-if="fieldErrs.src_tbl" class="field-err" role="alert">{{ fieldErrs.src_tbl }}</div>
                  <div v-else-if="srcTablesErr" class="dhc-inline-err" role="alert">
                    <span>源表列表加载失败：{{ srcTablesErr }}</span>
                    <button
                      type="button"
                      class="btn btn-sm btn-ghost"
                      :disabled="srcTablesLoading"
                      @click="retrySrcTables"
                    >{{ srcTablesLoading ? '重试中…' : '重试' }}</button>
                  </div>
                  <div v-else-if="srcTablesLoading" class="dhc-hint" role="status">正在读取源表列表…</div>
                  <div v-else-if="form.src_schema && !srcTables.length" class="dhc-hint dhc-empty-hint">
                    <span v-if="srcTableQuery.trim()">没有匹配「{{ srcTableQuery.trim() }}」的源表。</span>
                    <span v-else>这个源 schema 下暂未读到可选的表。</span>
                    <button v-if="srcTableQuery.trim()" type="button" class="dhc-linkbtn" @click="clearSrcTableSearch">
                      清除搜索
                    </button>
                    <button v-else type="button" class="dhc-linkbtn" @click="retrySrcTables">重新加载</button>
                  </div>
                  <div v-else-if="srcTableHint" class="dhc-hint">{{ srcTableHint }}</div>
                  <div v-else-if="!form.src_schema" class="dhc-hint">先选源 schema，再搜索并选择源表。</div>
                </div>
              </div>
            </template>
          </section>

          <!-- 补充信息 -->
          <section class="dhc-section" aria-labelledby="dhc-sec-extra">
            <div class="dhc-section-head">
              <span id="dhc-sec-extra" class="dhc-section-title">补充信息</span>
              <span class="dhc-section-sub">日期列与主键列可选；多个主键列用英文逗号分隔。</span>
            </div>
            <div class="dhc-row-eq">
              <div class="dhc-field">
                <label class="dhc-label" for="dhc-date">日期列 <span class="dhc-opt">可选</span></label>
                <input
                  id="dhc-date"
                  v-model="form.date_col"
                  class="input dhc-mono"
                  type="text"
                  placeholder="如 ERDAT"
                  autocomplete="off"
                />
              </div>
              <div class="dhc-field">
                <label class="dhc-label" for="dhc-keys">主键列 <span class="dhc-opt">可选</span></label>
                <input
                  id="dhc-keys"
                  v-model="form.key_cols"
                  class="input dhc-mono"
                  type="text"
                  placeholder="如 MANDT,VBELN"
                  autocomplete="off"
                />
              </div>
            </div>
            <div class="dhc-field">
              <label class="dhc-label" for="dhc-note">备注 <span class="dhc-opt">可选</span></label>
              <textarea
                id="dhc-note"
                v-model="form.note"
                class="textarea"
                rows="2"
                placeholder="给这条契约留一句说明，例如：财务月结表，允许周末滞后。"
              ></textarea>
            </div>
            <label class="dhc-check">
              <input v-model="form.enabled" type="checkbox" />
              <span class="dhc-check-body">
                <span class="dhc-check-title">启用这条契约</span>
                <span class="dhc-hint">停用后保留配置，但巡检不再据此告警。</span>
              </span>
            </label>
          </section>
        </form>
      </div>

      <div class="sheet-foot dhc-foot">
        <button type="button" class="btn" :disabled="saving" @click="requestClose">取消</button>
        <button type="submit" form="dhc-form" class="btn btn-primary" :disabled="saving">
          {{ saving ? '保存中…' : isEdit ? '保存修改' : '创建契约' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 弹层本身是 chrome（.sheet 的模糊来自 glass.css）；以下只做排版与内部控件，
   任何卡片/面板都不再叠加 backdrop-filter。 */
.dhc-sheet {
  width: min(720px, 100%);
  padding: 22px 22px 18px;
}
.dhc-head {
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 12px;
}
.dhc-head-text {
  flex: 1;
  min-width: 0;
}
.dhc-head-text .sub {
  margin-top: 4px;
  line-height: 1.55;
}
.dhc-close {
  flex: none;
  margin: -4px -6px 0 0;
}
.dhc-body {
  padding: 2px 3px 6px 1px;
  overscroll-behavior: contain;
}
.dhc-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.dhc-section {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-width: 0;
}
.dhc-section + .dhc-section {
  padding-top: 16px;
  border-top: 1px solid var(--line-soft);
}
.dhc-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
}
.dhc-section-title {
  font-size: var(--fs-md);
  font-weight: 640;
  color: var(--ink);
  letter-spacing: 0.01em;
}
.dhc-section-sub {
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--muted);
}
.dhc-row-2 {
  display: grid;
  grid-template-columns: minmax(0, 0.78fr) minmax(0, 1.6fr);
  gap: 12px 14px;
  align-items: start;
}
.dhc-row-eq {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 14px;
  align-items: start;
}
.dhc-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dhc-label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-height: 18px;
  font-size: var(--fs-sm);
  font-weight: 560;
  color: var(--ink-2);
  letter-spacing: 0.02em;
  line-height: 1.4;
}
.dhc-req {
  color: var(--err);
  font-weight: 700;
}
.dhc-opt {
  font-weight: 450;
  color: var(--muted);
  font-size: var(--fs-sm);
}
.dhc-unit {
  font-weight: 450;
  color: var(--muted);
}
.dhc-hint {
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.dhc-empty-hint {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.dhc-mono {
  font-family: var(--mono);
}

/* ── 连接 combobox ── */
.dhc-combo {
  position: relative;
  min-width: 0;
}
.dhc-combo-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  height: var(--ctl-h);
  padding: 0 11px;
  border: 1px solid rgba(255, 255, 255, 0.9);
  border-radius: var(--r-sm);
  background: #fff;
  color: var(--ink);
  font-size: var(--fs-md);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  box-shadow:
    0 0 0 1px rgba(17, 24, 39, 0.06),
    inset 0 1px 2px rgba(30, 50, 90, 0.06),
    inset 0 -1px 0 rgba(255, 255, 255, 0.7);
  transition: box-shadow 0.18s, background 0.18s, transform 0.12s var(--ease);
}
.dhc-combo-btn:hover {
  background: #fff;
  box-shadow:
    0 0 0 1px rgba(17, 24, 39, 0.14),
    inset 0 1px 2px rgba(30, 50, 90, 0.05);
}
.dhc-combo-btn:active {
  transform: scale(0.992);
  box-shadow:
    0 0 0 1px rgba(17, 24, 39, 0.14),
    inset 0 2px 4px rgba(30, 50, 90, 0.1);
}
.dhc-combo-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.dhc-combo-btn.open {
  box-shadow:
    0 0 0 1px rgba(47, 107, 255, 0.5),
    0 0 0 4px rgba(47, 107, 255, 0.14);
}
.dhc-combo-btn.bad {
  box-shadow:
    0 0 0 1px rgba(208, 59, 87, 0.4),
    0 0 0 4px rgba(208, 59, 87, 0.12);
}
.dhc-combo-value {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  min-width: 0;
}
.dhc-opt-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 540;
  min-width: 0;
}
.dhc-placeholder {
  color: var(--muted);
  font-weight: 450;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dhc-kind {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border-radius: var(--capsule);
  background: var(--sunken);
  color: var(--ink-2);
  font-size: var(--fs-sm);
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.dhc-id {
  flex: none;
  font-family: var(--mono);
  font-size: var(--fs-sm);
  color: var(--muted);
  white-space: nowrap;
}
.dhc-chev {
  flex: none;
  color: var(--muted);
  transition: transform 0.18s var(--ease);
}
.dhc-chev.flip {
  transform: rotate(180deg);
}
.dhc-combo-panel {
  position: absolute;
  z-index: 30;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  padding: 8px;
  border-radius: var(--r-md);
  background: linear-gradient(180deg, #ffffff 0%, #f8fafd 100%);
  border: 1px solid var(--hairline);
  box-shadow:
    0 0 0 1px rgba(15, 23, 42, 0.08),
    0 28px 56px -26px rgba(12, 24, 52, 0.5),
    0 8px 18px -10px rgba(12, 24, 52, 0.18);
  animation: dhc-pop 0.14s var(--ease);
}
@keyframes dhc-pop {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: none; }
}
.dhc-combo-search {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 10px;
  margin-bottom: 6px;
  border-radius: var(--r-sm);
  background: var(--surface-2);
  box-shadow: inset 0 0 0 1px var(--line);
  color: var(--muted);
}
.dhc-combo-search:focus-within {
  box-shadow: inset 0 0 0 1.5px var(--accent);
}
.dhc-combo-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-md);
  font-family: inherit;
  outline: none;
  box-shadow: none;
}
.dhc-combo-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 232px;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dhc-combo-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 38px;
  padding: 7px 9px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-md);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.16s var(--ease), box-shadow 0.16s var(--ease), transform 0.1s ease;
}
.dhc-combo-opt:hover {
  background: var(--hover);
}
.dhc-combo-opt:active {
  background: var(--sunken-strong);
  transform: scale(0.99);
}
.dhc-combo-opt:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.dhc-combo-opt.on {
  background: var(--accent-soft);
  color: var(--run-ink);
  font-weight: 600;
}
.dhc-opt-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}
.dhc-combo-state {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 8px;
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.dhc-combo-state.err {
  align-items: flex-start;
  color: var(--err-ink);
}
.dhc-combo-state.err > span {
  flex: 1;
  min-width: 0;
}
.dhc-combo-foot {
  margin-top: 4px;
  padding: 7px 8px 2px;
  border-top: 1px solid var(--line-soft);
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--muted);
}
.dhc-linkbtn {
  flex: none;
  padding: 0;
  border: 0;
  background: none;
  color: var(--run-ink);
  font-family: inherit;
  font-size: var(--fs-sm);
  font-weight: 600;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
  border-radius: 4px;
}
.dhc-linkbtn:hover {
  color: var(--accent);
}
.dhc-linkbtn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* ── 提示 / 错误 ── */
.dhc-notice {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 10px;
  background: rgba(47, 107, 255, 0.08);
  color: var(--run-ink);
  font-size: var(--fs-sm);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dhc-notice > :first-child {
  flex: none;
  margin-top: 1px;
}
.dhc-inline-err {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  padding: 7px 10px;
  border-radius: 10px;
  background: rgba(208, 59, 87, 0.07);
  color: var(--err-ink);
  font-size: var(--fs-sm);
  line-height: 1.5;
}
.dhc-inline-err > span {
  flex: 1;
  min-width: 120px;
  overflow-wrap: anywhere;
}
.dhc-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 12px;
  padding: 9px 11px;
  border-radius: 12px;
  background: rgba(208, 59, 87, 0.08);
  color: var(--err-ink);
  font-size: var(--fs-sm);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dhc-alert > :first-child {
  flex: none;
  margin-top: 2px;
}
.dhc-alert > span {
  flex: 1;
  min-width: 0;
}

/* ── 表搜索 ── */
.dhc-table-search {
  display: flex;
  align-items: center;
  gap: 7px;
  height: var(--ctl-h);
  padding: 0 9px 0 10px;
  border: 1px solid rgba(255, 255, 255, 0.9);
  border-radius: var(--r-sm);
  background: #fff;
  color: var(--muted);
  box-shadow:
    0 0 0 1px rgba(17, 24, 39, 0.06),
    inset 0 1px 2px rgba(30, 50, 90, 0.06),
    inset 0 -1px 0 rgba(255, 255, 255, 0.7);
  transition: box-shadow 0.18s;
}
.dhc-table-search:focus-within {
  box-shadow:
    0 0 0 1px rgba(47, 107, 255, 0.5),
    0 0 0 4px rgba(47, 107, 255, 0.14);
}
.dhc-table-search.disabled {
  background: var(--surface-2);
  box-shadow: inset 0 0 0 1px var(--line);
}
.dhc-table-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-md);
  font-family: inherit;
  outline: none;
  box-shadow: none;
}
.dhc-table-search input::placeholder {
  color: #7b8499;
}
.dhc-table-search input:disabled {
  cursor: not-allowed;
}
.dhc-clear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--capsule);
  background: var(--sunken);
  color: var(--ink-2);
  cursor: pointer;
  transition: background 0.16s, transform 0.1s ease;
}
.dhc-clear:hover {
  background: var(--sunken-strong);
}
.dhc-clear:active {
  transform: scale(0.94);
}
.dhc-clear:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* 复选框行 */
.dhc-check {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: var(--surface-2);
  box-shadow: inset 0 0 0 1px var(--line-soft);
  cursor: pointer;
  transition: background 0.16s, box-shadow 0.16s;
}
.dhc-check:hover {
  background: #f1f5fb;
}
.dhc-check:focus-within {
  box-shadow: inset 0 0 0 1.5px var(--accent);
}
.dhc-check input {
  flex: none;
  margin: 2px 0 0;
}
.dhc-check-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dhc-check-title {
  font-size: var(--fs-md);
  font-weight: 560;
  color: var(--ink);
  line-height: 1.45;
}

.dhc-foot {
  flex: none;
  margin-top: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--line-soft);
}
.dhc-foot .btn {
  min-width: 86px;
}

@media (max-width: 640px) {
  .dhc-sheet {
    padding: 18px 16px 14px;
  }
  .dhc-row-2,
  .dhc-row-eq {
    grid-template-columns: minmax(0, 1fr);
  }
  .dhc-combo-opt {
    min-height: 44px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dhc-sheet *,
  .dhc-sheet *::before,
  .dhc-sheet *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}
</style>
