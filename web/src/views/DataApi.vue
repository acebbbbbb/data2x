<script setup lang="ts">
/**
 * 数据接口台：把一条 SQL 注册成对外只读接口。
 *
 * 页面按任务分成 4 个分区（接口列表 / 接口编排 / 调用密钥 / 最近调用），用页内 Tabs 切换：
 * - 切换分区只切 v-show，草稿、参数、试跑结果都保留；当前分区写入 URL ?tab=，刷新/分享能回到原分区；
 * - 接口编排内联在本页，整页只有 main.view 一个纵向滚动容器；
 * - 接口列表、密钥、审计、调用记录各自按需加载、各自报错重试，任何一个区失败都不会拖垮整页；
 * - SQL 里写 :占位符，参数声明自动长出来；没有占位符时可从输出列里挑一列做等值过滤；
 * - 输出列可手工添加/改名/设类型（弹层表单，取代 prompt）；类型只做本页提示，保存在本机浏览器；
 * - 删除接口/密钥一律走 confirmDialog，保留「已发出的密钥不受影响」「会立刻开始返回 401」等警示。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import {
  api,
  fmtNum,
  fmtTime,
  type DataApiCall,
  type DataApiDef,
  type DataApiKey,
  type DataApiRun,
  type KeyAudit,
} from '../api'
import { copyText } from '../clipboard'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import { customPlaceholders, guessColumns, guessType, scanPlaceholders } from '../lib/sqlmeta'
import { useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'
import {
  buildCurlExample,
  buildDataApiPayload,
  mergeParamPreview,
  parseKeyLimits,
  validateApiName,
  validateApiNumberFields,
  validateApiSql,
  validateExtraParamRows,
  type ApiColType as ColType,
  type ApiFormState,
  type ApiParamRow as ParamRow,
} from '../lib/dataApiModel'
import AppIcon from '../components/AppIcon.vue'
import SqlEditor from '../components/SqlEditor.vue'
import DataApiColumnDialog from '../components/DataApiColumnDialog.vue'

type TabKey = 'apis' | 'builder' | 'keys' | 'calls'
type ColDlgState = { mode: 'add' | 'edit'; name: string; type: ColType; existing: string[] }

const TAB_DEFS: { key: TabKey; label: string }[] = [
  { key: 'apis', label: '接口列表' },
  { key: 'builder', label: '接口编排' },
  { key: 'keys', label: '调用密钥' },
  { key: 'calls', label: '最近调用' },
]

const BLANK_SQL = [
  'select AREA,',
  '       count(*) as cnt,',
  '       round(sum(NETWR), 2) as amt',
  'from SAPDATA.ZTBI_FICO_BILLING_ALL_OPT',
  'where FKDAT >= :since',
  'group by AREA',
  'order by amt desc',
].join('\n')

const origin = window.location.origin
const route = useRoute()
const router = useRouter()

function normalizeTab(v: unknown): TabKey {
  return v === 'builder' || v === 'keys' || v === 'calls' ? v : 'apis'
}

const tab = ref<TabKey>(normalizeTab(route.query.tab))

function msgOf(e: any, fallback = '操作失败'): string {
  const m = e && typeof e === 'object' && 'message' in e ? String((e as any).message || '') : ''
  return m || fallback
}

// ───────────────────────── 接口列表 ─────────────────────────
const list = ref<DataApiDef[]>([])
const apiLoaded = ref(false)
const apiLoading = ref(false)
const apiErr = ref('')

async function loadApis() {
  if (apiLoading.value) return
  apiLoading.value = true
  apiErr.value = ''
  try {
    const items = await api.dataapi.list()
    list.value = Array.isArray(items) ? items : []
    apiLoaded.value = true
  } catch (e: any) {
    apiErr.value = msgOf(e, '请稍后重试')
  } finally {
    apiLoading.value = false
  }
}

// ───────────────────────── 最近调用 ─────────────────────────
const calls = ref<DataApiCall[]>([])
const callsLoaded = ref(false)
const callsLoading = ref(false)
const callsErr = ref('')

async function loadCalls() {
  if (callsLoading.value) return
  callsLoading.value = true
  callsErr.value = ''
  try {
    const items = await api.dataapi.calls(30)
    calls.value = Array.isArray(items) ? items : []
    callsLoaded.value = true
  } catch (e: any) {
    callsErr.value = msgOf(e, '请稍后重试')
  } finally {
    callsLoading.value = false
  }
}

// ───────────────────────── 调用密钥 / 审计 ─────────────────────────
const keys = ref<DataApiKey[]>([])
const keysLoaded = ref(false)
const keysLoading = ref(false)
const keysErr = ref('')
const keyActionErr = ref('')
const keyUsage = ref<Record<number, { used: number; quota: number }>>({})
const keyAudit = ref<KeyAudit[]>([])
const auditLoaded = ref(false)
const auditLoading = ref(false)
const auditErr = ref('')

async function loadAudit() {
  if (auditLoading.value) return
  auditLoading.value = true
  auditErr.value = ''
  try {
    const items = await api.dataapi.keyAudit(30)
    keyAudit.value = Array.isArray(items) ? items : []
    auditLoaded.value = true
  } catch (e: any) {
    auditErr.value = msgOf(e, '请稍后重试')
  } finally {
    auditLoading.value = false
  }
}

async function loadKeys() {
  if (keysLoading.value) return
  keysLoading.value = true
  keysErr.value = ''
  try {
    const items = await api.dataapi.keys()
    keys.value = Array.isArray(items) ? items : []
    keysLoaded.value = true
    void fillUsage(keys.value)
  } catch (e: any) {
    keysErr.value = msgOf(e, '请稍后重试')
  } finally {
    keysLoading.value = false
  }
}

/** 逐个 key 拉 7 天用量，只取最后一天当「今日」；后端没这个接口时静默跳过，列表照常能用 */
async function fillUsage(rows: DataApiKey[]) {
  keyUsage.value = {}
  const need = rows.filter(k => k.used_today === undefined)
  for (let i = 0; i < need.length; i += 4) {
    await Promise.allSettled(
      need.slice(i, i + 4).map(async k => {
        try {
          const u: any = await api.dataapi.keyUsage(k.id, 7)
          const last = Array.isArray(u?.days) && u.days.length ? u.days[u.days.length - 1] : null
          keyUsage.value = {
            ...keyUsage.value,
            [k.id]: { used: last?.used ?? 0, quota: u?.quota_per_day ?? k.quota_per_day ?? 0 },
          }
        } catch {
          /* 单个 key 的用量只是锦上添花，失败不打断列表 */
        }
      }),
    )
  }
}

function usedOf(k: DataApiKey): number {
  return keyUsage.value[k.id]?.used ?? k.used_today ?? 0
}
function quotaOf(k: DataApiKey): number {
  return keyUsage.value[k.id]?.quota ?? k.quota_per_day ?? 0
}
function usedText(k: DataApiKey): string {
  const used = usedOf(k)
  const quota = quotaOf(k)
  return quota ? `${used} / ${quota}` : `${used} / 不限`
}
function quotaPct(k: DataApiKey): number {
  const quota = quotaOf(k)
  if (!quota) return 0
  return Math.min(100, Math.round((usedOf(k) / quota) * 100))
}
function quotaCls(k: DataApiKey): string {
  const p = quotaPct(k)
  return p >= 100 ? 'err' : p >= 80 ? 'warn' : 'ok'
}

// ───────────────────────── 密钥签发 ─────────────────────────
const keyForm = ref({ name: '', apis: '', per_minute: 60, qps: 0, quota_per_day: 0 })
const keyCreating = ref(false)
const keyErr = ref('')
const keyNameErr = ref('')
const keyNameInput = ref<HTMLInputElement | null>(null)
const shownKey = ref('')
const shownKeyBox = ref<HTMLElement | null>(null)

async function makeKey() {
  keyErr.value = ''
  keyNameErr.value = ''
  const name = keyForm.value.name.trim()
  if (!name) {
    keyNameErr.value = '密钥要有个名字，方便以后知道是谁在用'
    await nextTick()
    keyNameInput.value?.focus()
    return
  }
  const limits = parseKeyLimits(keyForm.value)
  if (!limits.ok) {
    keyErr.value = limits.error
    return
  }
  keyCreating.value = true
  try {
    const r = await api.dataapi.createKey({
      name,
      apis: keyForm.value.apis.trim(),
      ...limits.value,
    })
    shownKey.value = r.key
    keyForm.value = { name: '', apis: '', per_minute: 60, qps: 0, quota_per_day: 0 }
    toast('密钥已生成：明文只显示这一次，请现在复制保存')
    await nextTick()
    shownKeyBox.value?.focus()
    await loadKeys()
    void loadAudit()
  } catch (e: any) {
    keyErr.value = `生成密钥失败：${msgOf(e, '请稍后重试')}`
    toastError(e, '生成密钥失败')
  } finally {
    keyCreating.value = false
  }
}

async function copyShownKey() {
  if (!shownKey.value) return
  const ok = await copyText(shownKey.value)
  if (ok) toast('新密钥已复制，请妥善保存')
  else toast('浏览器不允许写剪贴板，请手动选中复制', 'warning')
}

// ───────────────────────── 密钥编辑弹层 ─────────────────────────
const keyEdit = ref({
  open: false,
  id: 0,
  name: '',
  apis: '',
  per_minute: 60,
  qps: 0,
  quota_per_day: 0,
  enabled: true,
})
const keyEditBusy = ref(false)
const keyEditErr = ref('')
const keyEditAttempted = ref(false)
const keyEditNameInput = ref<HTMLInputElement | null>(null)
const keyEditErrEl = ref<HTMLElement | null>(null)
const keyEditNameErr = computed(() => (keyEditAttempted.value && !keyEdit.value.name.trim() ? '密钥名称不能为空' : ''))

// FE-04：密钥编辑弹窗的脏状态 / 保存中守卫。Esc、遮罩、右上角关闭、取消都走 requestCloseKeyEdit。
const keyEditSnap = useFormSnapshot(() => ({
  name: keyEdit.value.name,
  apis: keyEdit.value.apis,
  per_minute: keyEdit.value.per_minute,
  qps: keyEdit.value.qps,
  quota_per_day: keyEdit.value.quota_per_day,
  enabled: keyEdit.value.enabled,
}))
const { requestClose: requestCloseKeyEdit, closingBlocked: keyEditClosingBlocked } = useFormDialogGuard({
  open: () => keyEdit.value.open,
  busy: () => keyEditBusy.value,
  isDirty: () => keyEditSnap.isDirty(),
  label: () => `编辑密钥「${keyEdit.value.name.trim() || '未命名'}」`,
  onClose: () => {
    keyEdit.value.open = false
  },
})

function openKeyEdit(k: DataApiKey) {
  keyEdit.value = {
    open: true,
    id: k.id,
    name: k.name,
    apis: k.apis || '',
    per_minute: k.per_minute ?? 60,
    qps: k.qps ?? 0,
    quota_per_day: k.quota_per_day ?? 0,
    enabled: !!k.enabled,
  }
  keyEditSnap.capture()
  keyEditBusy.value = false
  keyEditErr.value = ''
  keyEditAttempted.value = false
}

async function saveKeyEdit() {
  if (keyEditBusy.value) return
  keyEditErr.value = ''
  keyEditAttempted.value = true
  await nextTick()
  if (keyEditNameErr.value) {
    keyEditNameInput.value?.focus()
    return
  }
  const f = keyEdit.value
  const limits = parseKeyLimits(f)
  if (!limits.ok) {
    keyEditErr.value = limits.error
    return
  }
  keyEditBusy.value = true
  try {
    await api.dataapi.updateKey(f.id, {
      name: f.name.trim(),
      apis: f.apis.trim(),
      ...limits.value,
      enabled: f.enabled,
    })
    keyEdit.value.open = false
    toast(`密钥「${f.name.trim()}」已更新`)
    await loadKeys()
    void loadAudit()
  } catch (e: any) {
    keyEditErr.value = `保存密钥失败：${msgOf(e, '请稍后重试')}`
    toastError(e, '保存密钥失败')
    // 失败时把焦点移进弹窗内的错误提示（role=alert），键盘/读屏用户能立即看到原因。
    await nextTick()
    keyEditErrEl.value?.focus()
  } finally {
    keyEditBusy.value = false
  }
}

async function dropKey(k: DataApiKey) {
  const ok = await confirmDialog({
    title: `删除密钥「${k.name}」？`,
    message: '用它调用的系统会立刻开始返回 401，且此操作不可撤销。',
    detail: '密钥明文只在创建时显示一次，删除后无法找回。如果只是想暂时停用，请点「编辑」关闭启用开关。',
    confirmText: '删除密钥',
    cancelText: '取消',
    danger: true,
  })
  if (!ok) return
  keyActionErr.value = ''
  try {
    await api.dataapi.removeKey(k.id)
    toast(`已删除密钥「${k.name}」，使用它的调用会开始返回 401`)
    keys.value = keys.value.filter(x => x.id !== k.id)
    await loadKeys()
    void loadAudit()
  } catch (e: any) {
    keyActionErr.value = `删除密钥失败：${msgOf(e, '请稍后重试')}`
    toastError(e, '删除密钥失败')
  }
}

// ───────────────────────── 接口编排：表单与派生状态 ─────────────────────────
function freshForm(): ApiFormState {
  return {
    name: '',
    title: '',
    sql: BLANK_SQL,
    method: 'GET',
    max_rows: 1000,
    timeout_secs: 20,
    cache_secs: 0,
    enabled: true,
  }
}

const cur = ref<DataApiDef | null>(null)
let editGeneration = 0
const form = ref(freshForm())
const paramRows = ref<ParamRow[]>([])
const filterCol = ref('')
const extraRows = ref<ParamRow[]>([])
const outCols = ref<string[]>([])
const tryVals = ref<Record<string, string>>({})
const missingTry = ref('')
const runRes = ref<DataApiRun | null>(null)
type BuilderOp = 'save' | 'check' | 'try' | 'del'
/**
 * 接口编排区的互斥忙碌标志（FE-09）：同一时刻只允许一个请求在途。
 * - check 在途时 save / del / try / 新建 / 切换接口全部拦截；
 * - save 在途时 check / try / del / 新建 / 切换接口全部拦截；
 * - 忙碌标志由「占用令牌」释放：只有发起该次请求的操作才能清空，
 *   过期请求 / resetBuilder / loadIntoForm 都不能直接把它置空。
 */
const busy = ref<'' | BuilderOp>('')
let busyToken = 0
function claimBusy(op: BuilderOp): number | null {
  if (busy.value) return null
  busy.value = op
  return ++busyToken
}
function releaseBusy(token: number): void {
  if (token === busyToken) busy.value = ''
}
function busyText(): string {
  switch (busy.value) {
    case 'save':
      return '接口正在保存'
    case 'check':
      return 'SQL 正在检测'
    case 'try':
      return '正在试跑'
    case 'del':
      return '接口正在删除'
    default:
      return ''
  }
}
/** 有请求在途时拦截新的操作并给出明确提示；返回 true 表示已被拦截。 */
function blockIfBusy(action: string): boolean {
  if (!busy.value) return false
  toast(`${busyText()}，请稍候再${action}`, 'info')
  return true
}
const builderErr = ref('')
const tryErr = ref('')
const tryNote = ref('')
const colDlg = ref<ColDlgState | null>(null)
const colMeta = ref<Record<string, ColType>>({})

const nameInput = ref<HTMLInputElement | null>(null)
const sqlWrap = ref<HTMLElement | null>(null)
const builderTitleEl = ref<HTMLElement | null>(null)
const extrasWrap = ref<HTMLElement | null>(null)
const tryInputs = new Map<string, HTMLInputElement>()
function setTryInput(name: string, el: any) {
  if (el) tryInputs.set(name, el as HTMLInputElement)
  else tryInputs.delete(name)
}

const savedSnapshot = ref('')
const saveAttempted = ref(false)
const touched = reactive({ name: false })

/** SQL 里出现在引号外的 :name 全部（含内置时间占位符） */
const scanned = computed(() => scanPlaceholders(form.value.sql))
const owned = computed(() => scanned.value.filter(s => !s.time))
const timeUsed = computed(() => scanned.value.filter(s => s.time).map(s => s.name))
const hasPlaceholder = computed(() => owned.value.length > 0)
const inferredCols = computed(() => guessColumns(form.value.sql))

/** 真正的入参列表：占位符 + 别名过滤 + 手写额外 */
const paramPreview = computed(() => {
  return mergeParamPreview(paramRows.value, extraRows.value, filterCol.value, hasPlaceholder.value)
})

// ───── 输出列类型（本机提示） ─────
const COL_META_KEY = 'd2x.dataapi.colmeta.v1'
function safeGuess(c: string): ColType {
  const g = guessType(c)
  return g === 'number' || g === 'date' ? g : 'string'
}
function readColMeta(id: number): Record<string, ColType> {
  try {
    const all = JSON.parse(localStorage.getItem(COL_META_KEY) || '{}')
    const m = all && typeof all === 'object' ? all[String(id)] : null
    if (!m || typeof m !== 'object') return {}
    const out: Record<string, ColType> = {}
    for (const [k, v] of Object.entries(m)) {
      if (v === 'string' || v === 'number' || v === 'date') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}
function writeColMeta(id: number, meta: Record<string, ColType>) {
  try {
    const all = JSON.parse(localStorage.getItem(COL_META_KEY) || '{}')
    const obj = all && typeof all === 'object' ? all : {}
    obj[String(id)] = meta
    localStorage.setItem(COL_META_KEY, JSON.stringify(obj))
  } catch {
    /* 仅本页提示：写不进 localStorage 也不影响接口保存 */
  }
}
function dropColMeta(id: number) {
  try {
    const all = JSON.parse(localStorage.getItem(COL_META_KEY) || '{}')
    if (all && typeof all === 'object') {
      delete all[String(id)]
      localStorage.setItem(COL_META_KEY, JSON.stringify(all))
    }
  } catch {
    /* ignore */
  }
}
function initColMeta(cols: string[], saved: Record<string, ColType> = {}) {
  const m: Record<string, ColType> = {}
  for (const c of cols) m[c] = saved[c] || safeGuess(c)
  colMeta.value = m
}
function syncColMeta(cols: string[]) {
  const m: Record<string, ColType> = {}
  for (const c of cols) m[c] = colMeta.value[c] || safeGuess(c)
  colMeta.value = m
}
function colTypeLabel(c: string): string {
  const t = colMeta.value[c] || safeGuess(c)
  return t === 'number' ? '数字' : t === 'date' ? '日期' : '文本'
}

/** SQL 一改就把占位符同步成参数行，已有设置（类型/必填/默认/说明）保留；新推断出的列补进输出列 */
function syncFromSql() {
  const names = owned.value.map(o => o.name)
  const byName = new Map(paramRows.value.map(p => [p.name, p]))
  paramRows.value = names.map(n => byName.get(n) ?? ({ name: n, type: guessType(n), required: true, default: '', desc: '' } as ParamRow))
  for (const c of inferredCols.value) {
    if (!outCols.value.includes(c)) {
      outCols.value.push(c)
      if (!colMeta.value[c]) colMeta.value = { ...colMeta.value, [c]: safeGuess(c) }
    }
  }
  const live = new Set(paramPreview.value.map(p => p.name))
  for (const k of Object.keys(tryVals.value)) if (!live.has(k)) delete tryVals.value[k]
}
watch(() => form.value.sql, syncFromSql)
watch(
  () => filterCol.value,
  v => {
    if (v && !tryVals.value[v]) tryVals.value[v] = ''
  },
)

// ───── 校验 ─────
const nameErr = computed(() => validateApiName(form.value.name))
const sqlErr = computed(() => validateApiSql(form.value.sql))
const numErr = computed(() => validateApiNumberFields(form.value))
const extrasErr = computed(() => validateExtraParamRows(extraRows.value))
const nameErrShown = computed(() => (touched.name || saveAttempted.value ? nameErr.value : ''))
const sqlErrShown = computed(() => (saveAttempted.value ? sqlErr.value : ''))
const numErrShown = computed(() => (saveAttempted.value ? numErr.value : ''))
const extrasErrShown = computed(() => (saveAttempted.value ? extrasErr.value : ''))

// ───── 草稿快照 / 脏检查 / 草稿切换 ─────
function payload() {
  return buildDataApiPayload(form.value, paramPreview.value, outCols.value)
}
/**
 * 草稿指纹 = 接口配置 payload + 输出列类型 colMeta。
 * colMeta 不进入保存接口的 payload（只写本机 localStorage），若只比 payload，
 * 仅改列类型时 dirty=false，刷新/离开会静默丢失类型修改（FE-09）。
 */
function draftFingerprint(): string {
  return JSON.stringify({ payload: payload(), colMeta: colMeta.value })
}
const dirty = computed(() => savedSnapshot.value !== '' && draftFingerprint() !== savedSnapshot.value)
function snapshotDraft() {
  savedSnapshot.value = draftFingerprint()
}

function resetBuilder() {
  editGeneration++
  // 注意：这里不直接清 busy —— 忙碌标志只能由持有令牌的请求在 finally 释放。
  // 调用方（新建/切换/删除成功等）必须自行确认当前没有请求在途。
  cur.value = null
  form.value = freshForm()
  paramRows.value = []
  filterCol.value = ''
  extraRows.value = []
  outCols.value = []
  colMeta.value = {}
  tryVals.value = {}
  missingTry.value = ''
  runRes.value = null
  builderErr.value = ''
  tryErr.value = ''
  tryNote.value = ''
  syncFromSql()
  tryVals.value = {}
  for (const p of paramPreview.value) if (p.default) tryVals.value[p.name] = p.default
}

function loadIntoForm(d: DataApiDef) {
  editGeneration++
  // 注意：这里不直接清 busy —— 切换接口在前置守卫里已被 busy 拦截；
  // 旧请求即使返回也只会因 generation 不匹配被丢弃，不会影响忙碌标志。
  cur.value = d
  runRes.value = null
  missingTry.value = ''
  builderErr.value = ''
  tryErr.value = ''
  tryNote.value = ''
  form.value = {
    name: d.name,
    title: d.title || '',
    sql: d.sql,
    method: (d.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
    max_rows: d.max_rows,
    timeout_secs: d.timeout_secs,
    cache_secs: d.cache_secs,
    enabled: !!d.enabled,
  }
  const saved = ((d.params || []) as unknown as Partial<ParamRow>[])
  const names = customPlaceholders(d.sql)
  const builtin = scanPlaceholders(d.sql).filter(s => s.time).map(s => s.name)
  const norm = (p: Partial<ParamRow>): ParamRow => ({
    name: String(p.name || ''),
    type: p.type || 'string',
    required: !!p.required,
    default: p.default ?? '',
    desc: p.desc ?? '',
  })
  // 占位符参数归位，其余（含内置时间占位符的默认值、别名过滤）归到 extras
  paramRows.value = names.map(n => {
    const hit = saved.find(p => p.name === n)
    return hit ? norm(hit) : { name: n, type: guessType(n), required: true, default: '', desc: '' }
  })
  const rest = saved.filter(p => p.name && !names.includes(p.name)).map(norm)
  filterCol.value = ''
  extraRows.value = []
  outCols.value = (d.columns || []).length ? [...d.columns] : guessColumns(d.sql)
  for (const r of rest) {
    if (builtin.includes(r.name)) extraRows.value.push(r)
    else extraRows.value.push(r)
  }
  initColMeta(outCols.value, readColMeta(d.id))
  syncFromSql()
  tryVals.value = {}
  for (const p of paramPreview.value) if (p.default) tryVals.value[p.name] = p.default
}

async function settleDraft() {
  await nextTick()
  snapshotDraft()
  saveAttempted.value = false
  touched.name = false
}

async function confirmDiscard(confirmText: string): Promise<boolean> {
  if (!dirty.value) return true
  return await confirmDialog({
    title: '放弃当前未保存的修改？',
    message: cur.value ? `接口「${cur.value.name}」还有未保存的修改。` : '新接口草稿里还有未保存的内容。',
    detail: '继续会丢弃这些修改；只是切换分区不会丢，已保存的接口配置也不受影响。',
    confirmText,
    cancelText: '继续编辑',
    danger: true,
  })
}

// 页面级 beforeunload：复用共享守卫，在「有未保存修改（含仅改输出列类型）或请求在途」时触发浏览器原生确认。
useFormDialogGuard({
  open: () => true,
  busy: () => !!busy.value,
  isDirty: () => dirty.value,
  onClose: () => {},
})

onBeforeRouteLeave(async () => {
  if (busy.value) {
    toast(`${busyText()}，请稍候完成后再离开`, 'info')
    return false
  }
  if (!dirty.value) return true
  return await confirmDiscard('放弃并离开')
})

async function startNew() {
  if (blockIfBusy('新建接口')) return
  if (!(await confirmDiscard('放弃并新建'))) return
  resetBuilder()
  setTab('builder')
  await settleDraft()
  await nextTick()
  builderTitleEl.value?.focus()
}

async function open(d: DataApiDef) {
  if (cur.value?.id === d.id) {
    setTab('builder')
    return
  }
  if (blockIfBusy('切换接口')) return
  if (!(await confirmDiscard('放弃并打开'))) return
  loadIntoForm(d)
  setTab('builder')
  await settleDraft()
  await nextTick()
  builderTitleEl.value?.focus()
}

async function resetDraft() {
  const d = cur.value
  if (blockIfBusy(d ? '还原修改' : '清空草稿')) return
  if (dirty.value) {
    const ok = await confirmDialog({
      title: d ? '还原到上次保存的内容？' : '清空新接口草稿？',
      message: d ? `接口「${d.name}」里未保存的修改会丢失。` : '草稿里填写的内容会恢复成默认示例。',
      detail: '已保存的接口配置不受影响。',
      confirmText: d ? '还原修改' : '清空草稿',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
  }
  if (d) loadIntoForm(d)
  else resetBuilder()
  await settleDraft()
  toast(d ? '已还原为上次保存的内容' : '已清空新接口草稿')
}

// ───── 保存 / 删除 ─────
function focusFirstInvalid() {
  if (nameErr.value) {
    nameInput.value?.focus()
  } else if (sqlErr.value) {
    sqlWrap.value?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
  } else if (numErr.value) {
    document.getElementById('dapi-max-rows')?.focus()
  } else if (extrasErr.value) {
    const inputs = extrasWrap.value?.querySelectorAll<HTMLInputElement>('.extra-name-input') || []
    const blank = Array.from(inputs).find(el => !el.value.trim())
    ;(blank || inputs[0])?.focus()
  }
}

async function save() {
  if (busy.value === 'save') return
  if (blockIfBusy('保存接口')) return
  builderErr.value = ''
  saveAttempted.value = true
  await nextTick()
  if (nameErr.value || sqlErr.value || numErr.value || extrasErr.value) {
    toast('还有标红的内容需要先修正', 'warning')
    focusFirstInvalid()
    return
  }
  const token = claimBusy('save')
  if (token === null) {
    blockIfBusy('保存接口')
    return
  }
  const generation = editGeneration
  const targetId = cur.value?.id
  const body = payload()
  const submittedColMeta = { ...colMeta.value }
  const submittedSnapshot = JSON.stringify({ payload: body, colMeta: submittedColMeta })
  try {
    const d = targetId ? await api.dataapi.update(targetId, body) : await api.dataapi.create(body)
    if (generation !== editGeneration) {
      void loadApis()
      return
    }
    cur.value = d
    writeColMeta(d.id, submittedColMeta)
    toast(`接口「${d.name}」已保存`)
    await nextTick()
    savedSnapshot.value = submittedSnapshot
    saveAttempted.value = false
    touched.name = false
    void loadApis()
  } catch (e: any) {
    if (generation !== editGeneration) return
    builderErr.value = `保存失败：${msgOf(e, '请稍后重试')}`
    toastError(e, '保存接口失败')
  } finally {
    releaseBusy(token)
  }
}

async function del() {
  const d = cur.value
  if (!d || busy.value === 'del') return
  if (blockIfBusy('删除接口')) return
  const ok = await confirmDialog({
    title: `删除接口「${d.name}」？`,
    message: '删除后这个接口的公开地址会立即失效，调用方会收到 404；此操作不可撤销。',
    detail: '已经发出的密钥不受影响：密钥仍然有效，只是不能再调用这个接口。',
    confirmText: '删除接口',
    cancelText: '取消',
    danger: true,
  })
  if (!ok) return
  // 确认框打开期间上下文可能已被其它路径改变；仅在仍是同一个接口时继续删除。
  if (!cur.value || cur.value.id !== d.id) return
  const token = claimBusy('del')
  if (token === null) {
    blockIfBusy('删除接口')
    return
  }
  builderErr.value = ''
  const generation = editGeneration
  try {
    await api.dataapi.remove(d.id)
    dropColMeta(d.id)
    toast(`已删除接口「${d.name}」`)
    list.value = list.value.filter(x => x.id !== d.id)
    if (generation !== editGeneration) {
      void loadApis()
      return
    }
    resetBuilder()
    await settleDraft()
    setTab('apis')
    void loadApis()
  } catch (e: any) {
    if (generation !== editGeneration) return
    builderErr.value = `删除失败：${msgOf(e, '请稍后重试')}`
    toastError(e, '删除接口失败')
  } finally {
    releaseBusy(token)
  }
}

// ───── 试跑 / 检测 ─────
function validateTry(action: string): boolean {
  missingTry.value = ''
  for (const p of paramPreview.value) {
    const v = tryVals.value[p.name] || p.default || ''
    if (!v && p.required) {
      missingTry.value = p.name
      const msg = `参数 ${p.name} 还没有值，先填上再${action}`
      tryErr.value = msg
      toast(msg, 'warning')
      nextTick(() => tryInputs.get(p.name)?.focus())
      return false
    }
  }
  return true
}

/** 存之前先真跑一遍：SQL 能不能跑、列名对不对、有没有数据 */
async function checkSql() {
  if (busy.value === 'check') return
  if (blockIfBusy('检测 SQL')) return
  builderErr.value = ''
  tryErr.value = ''
  tryNote.value = ''
  if (!validateTry('检测')) return
  const token = claimBusy('check')
  if (token === null) {
    blockIfBusy('检测 SQL')
    return
  }
  const generation = editGeneration
  try {
    const params: Record<string, string> = {}
    for (const p of paramPreview.value) {
      const v = tryVals.value[p.name] || p.default || ''
      if (v) params[p.name] = v
    }
    let sql = form.value.sql
    // 别名过滤：不动 SQL，只在外面再包一层
    if (!hasPlaceholder.value && filterCol.value && params[filterCol.value]) {
      sql = `select * from (\n${sql}\n) _d2x_f where \`${filterCol.value}\` = :${filterCol.value}`
    }
    const r = await api.dataapi.test({
      sql,
      params,
      conn_id: cur.value?.conn_id || undefined,
      max_rows: form.value.max_rows,
    })
    if (generation !== editGeneration) return
    runRes.value = r
    outCols.value = [...r.columns]
    syncColMeta(r.columns)
    tryNote.value = `SQL 正常：${r.rows} 行 / ${r.ms} ms / ${r.columns.length} 列`
  } catch (e: any) {
    if (generation !== editGeneration) return
    tryErr.value = msgOf(e, '检测失败')
    runRes.value = null
    toastError(e, '检测 SQL 失败')
  } finally {
    releaseBusy(token)
  }
}

async function runTry() {
  if (!cur.value || busy.value === 'try') return
  if (blockIfBusy('试跑')) return
  builderErr.value = ''
  tryErr.value = ''
  tryNote.value = ''
  if (!validateTry('试跑')) return
  const token = claimBusy('try')
  if (token === null) {
    blockIfBusy('试跑')
    return
  }
  const generation = editGeneration
  try {
    const r = await api.dataapi.tryRun(cur.value.id, { ...tryVals.value })
    if (generation !== editGeneration) return
    runRes.value = r
    tryNote.value = `试跑完成：${runRes.value.rows} 行 / ${runRes.value.ms} ms`
  } catch (e: any) {
    if (generation !== editGeneration) return
    tryErr.value = msgOf(e, '试跑失败')
    runRes.value = null
    toastError(e, '试跑失败')
  } finally {
    releaseBusy(token)
  }
}

// ───── curl 示例 ─────
function curlOf(d: { name: string; method?: string }) {
  return buildCurlExample({
    name: d.name,
    method: d.method || form.value.method,
    origin,
    params: paramPreview.value,
    tryVals: tryVals.value,
    filterCol: filterCol.value,
    hasPlaceholder: hasPlaceholder.value,
  })
}
const curlText = computed(() => curlOf(cur.value ?? { name: form.value.name || '<接口名>', method: form.value.method }))

async function copyCurl() {
  const ok = await copyText(curlText.value)
  if (ok) toast('curl 已复制（把 <你的密钥> 换成真 key）')
  else toast('浏览器不允许写剪贴板，请手动选中复制', 'warning')
}

// ───── 输出列弹层 ─────
function openAddCol() {
  if (blockIfBusy('编辑输出列')) return
  colDlg.value = { mode: 'add', name: '', type: 'string', existing: [...outCols.value] }
}
function openEditCol(c: string) {
  if (!outCols.value.includes(c)) return
  if (blockIfBusy('编辑输出列')) return
  colDlg.value = {
    mode: 'edit',
    name: c,
    type: colMeta.value[c] || safeGuess(c),
    existing: outCols.value.filter(x => x !== c),
  }
}
function onColConfirm(v: { name: string; type: ColType }) {
  const dlg = colDlg.value
  if (!dlg) return
  const name = v.name.trim()
  if (!name) return
  if (dlg.mode === 'add') {
    if (!outCols.value.includes(name)) outCols.value.push(name)
    colMeta.value = { ...colMeta.value, [name]: v.type }
  } else {
    const old = dlg.name
    if (old !== name) {
      outCols.value = outCols.value.map(x => (x === old ? name : x))
      if (filterCol.value === old) filterCol.value = name
      const m = { ...colMeta.value }
      delete m[old]
      m[name] = v.type
      colMeta.value = m
    } else {
      colMeta.value = { ...colMeta.value, [name]: v.type }
    }
  }
  colDlg.value = null
}
function dropCol(c: string) {
  if (blockIfBusy('编辑输出列')) return
  outCols.value = outCols.value.filter(x => x !== c)
  if (colMeta.value[c]) {
    const m = { ...colMeta.value }
    delete m[c]
    colMeta.value = m
  }
  if (filterCol.value === c) filterCol.value = ''
}
function addExtra() {
  if (blockIfBusy('添加参数')) return
  extraRows.value.push({ name: '', type: 'string', required: false, default: '', desc: '' })
  nextTick(() => {
    const inputs = extrasWrap.value?.querySelectorAll<HTMLInputElement>('.extra-name-input')
    inputs?.[inputs.length - 1]?.focus()
  })
}

// ───── 展示辅助 ─────
function paramNames(d: DataApiDef): string {
  const ps = (d.params || []) as unknown as { name?: string }[]
  return ps.map(p => p?.name).filter(Boolean).join(', ') || '—'
}
const auditOpLabel: Record<string, string> = { create: '签发', update: '修改', enable: '启用', disable: '停用', delete: '删除' }
function auditOp(op: string): string {
  return auditOpLabel[op] ?? op
}
function auditScope(scope: string | null): string {
  return scope === null ? '—' : scope === '' ? '全部' : scope
}
function auditEnabled(v: boolean | null): string {
  return v === null ? '—' : v ? '启用' : '停用'
}
function statusText(c: DataApiCall): string {
  if (c.status === 200) return '成功'
  if (c.status === 400) return '参数错'
  if (c.status === 401) return '未授权'
  if (c.status === 403) return '无权限'
  if (c.status === 404) return '不存在'
  if (c.status === 405) return '方法不对'
  if (c.status === 429) return '超配额'
  if (c.status === 504) return '超时'
  return String(c.status)
}
function statusPill(c: DataApiCall): string {
  return c.status === 200 ? 'ok' : c.status >= 500 ? 'err' : 'warn'
}

// ───────────────────────── Tabs 与 URL 状态 ─────────────────────────
const tabItems = computed(() =>
  TAB_DEFS.map(t => {
    let n: number | null = null
    if (t.key === 'apis' && apiLoaded.value) n = list.value.length
    if (t.key === 'keys' && keysLoaded.value) n = keys.value.length
    if (t.key === 'calls' && callsLoaded.value) n = calls.value.length
    return { ...t, n }
  }),
)

function ensureTabData(k: TabKey) {
  if (k === 'keys') {
    if (!keysLoaded.value && !keysLoading.value) void loadKeys()
    if (!auditLoaded.value && !auditLoading.value) void loadAudit()
  }
  if (k === 'calls' && !callsLoaded.value && !callsLoading.value) void loadCalls()
}

function setTab(k: TabKey) {
  if (tab.value !== k) {
    tab.value = k
    if (normalizeTab(route.query.tab) !== k) {
      const q: Record<string, any> = { ...route.query }
      if (k === 'apis') delete q.tab
      else q.tab = k
      void router.replace({ path: route.path, query: q }).catch(() => {
        /* 地址栏同步失败不影响页内切换 */
      })
    }
  }
  ensureTabData(k)
}

function onTabKey(e: KeyboardEvent) {
  const key = e.key
  if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
  const current = e.currentTarget as HTMLElement | null
  if (!current) return
  const btns = Array.from(current.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || [])
  const idx = btns.indexOf(current as HTMLButtonElement)
  if (idx < 0 || !btns.length) return
  let next = idx
  if (key === 'ArrowRight') next = (idx + 1) % btns.length
  else if (key === 'ArrowLeft') next = (idx - 1 + btns.length) % btns.length
  else if (key === 'Home') next = 0
  else if (key === 'End') next = btns.length - 1
  e.preventDefault()
  const target = btns[next]
  const def = TAB_DEFS[next]
  if (def) setTab(def.key)
  target?.focus()
}

watch(
  () => route.query.tab,
  v => {
    const k = normalizeTab(v)
    if (k !== tab.value) {
      tab.value = k
      ensureTabData(k)
    }
  },
)

// ───────────────────────── 初始化 ─────────────────────────
resetBuilder()
onMounted(async () => {
  void loadApis()
  ensureTabData(tab.value)
  await settleDraft()
})
</script>

<template>
  <div class="dapi">
    <header class="dapi-head">
      <div class="dapi-head-copy">
        <h2 class="dapi-title">对外数据服务</h2>
        <p class="dapi-lead">
          一条只读 SQL 就是一个 HTTP 接口：在这里编排接口与入参、试跑验证，签发调用密钥，并从调用记录里排查失败。
        </p>
      </div>
      <div class="dapi-head-actions">
        <button type="button" class="btn btn-primary" :disabled="!!busy" @click="startNew">
          <AppIcon name="plus" :size="15" />
          新建接口
        </button>
      </div>
    </header>

    <div class="dapi-nav">
      <div class="segmented dapi-tabs" role="tablist" aria-label="数据接口分区">
        <button
          v-for="t in tabItems"
          :id="`dapi-tab-${t.key}`"
          :key="t.key"
          type="button"
          role="tab"
          class="seg"
          :class="{ on: tab === t.key }"
          :aria-selected="tab === t.key"
          :aria-controls="`dapi-panel-${t.key}`"
          :tabindex="tab === t.key ? 0 : -1"
          @click="setTab(t.key)"
          @keydown="onTabKey"
        >
          {{ t.label }}
          <span v-if="t.n !== null" class="seg-n">{{ t.n }}</span>
        </button>
      </div>
      <span v-if="dirty && tab !== 'builder'" class="dapi-dirty" role="status">
        <span class="dot" aria-hidden="true" />接口编排有未保存的修改，切换分区不会丢失
      </span>
    </div>

    <!-- ══════════════════════════ 接口列表 ══════════════════════════ -->
    <section
      id="dapi-panel-apis"
      v-show="tab === 'apis'"
      class="card dapi-panel"
      role="tabpanel"
      aria-labelledby="dapi-tab-apis"
    >
      <div class="card-head">
        <div>
            <h2 class="card-title">已发布接口</h2>
          <p class="card-sub">
            一条只读 SQL = 一个 HTTP 接口。行数下推、超时、每分钟配额、调用审计都由服务端兜底；停用的接口对外返回 403。点接口名进入「接口编排」。
          </p>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-sm btn-ghost" :disabled="apiLoading" @click="loadApis">
          {{ apiLoading ? '刷新中…' : '刷新' }}
        </button>
      </div>

      <div v-if="apiErr" class="dapi-alert err" role="alert">
        <AppIcon name="warning" :size="16" />
        <div class="grow"><strong>接口列表加载失败</strong>：{{ apiErr }}</div>
        <button type="button" class="btn btn-sm" :disabled="apiLoading" @click="loadApis">重试</button>
      </div>

      <div v-if="apiLoading && !apiLoaded" class="dapi-loading" role="status">
        <span class="spinner" aria-hidden="true" />正在加载接口…
      </div>
      <template v-else-if="apiLoaded">
        <div v-if="list.length" class="tbl-scroll" tabindex="0" role="region" aria-label="数据接口列表，可横向滚动">
          <table class="tbl apitbl">
            <thead>
              <tr>
                <th scope="col">接口</th>
                <th scope="col" class="col-method">方法</th>
                <th scope="col" class="col-path">路径</th>
                <th scope="col" class="col-params">参数</th>
                <th scope="col" class="num col-limit">上限</th>
                <th scope="col" class="num col-timeout">超时</th>
                <th scope="col">状态</th>
                <th scope="col" class="num"><span class="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="d in list" :key="d.id" :class="{ on: cur?.id === d.id }" @click="open(d)">
                <td>
                  <button
                    type="button"
                    class="row-open"
                    :aria-label="`编辑接口 ${d.title || d.name}（${d.name}）`"
                    :disabled="!!busy"
                    @click.stop="open(d)"
                  >{{ d.title || d.name }}</button>
                  <div class="mini mono muted row-name">{{ d.name }}</div>
                </td>
                <td class="col-method">
                  <span class="verb" :class="(d.method || 'GET') === 'POST' ? 'post' : 'get'">{{ d.method || 'GET' }}</span>
                </td>
                <td class="col-path mono mini">/open/{{ d.name }}</td>
                <td class="col-params mini paramnames">{{ paramNames(d) }}</td>
                <td class="num mono col-limit">{{ fmtNum(d.max_rows) }}</td>
                <td class="num mono col-timeout">{{ d.timeout_secs }}s</td>
                <td>
                  <span class="pill" :class="d.enabled ? 'ok' : 'idle'">
                    <span class="dot" aria-hidden="true" />{{ d.enabled ? '启用' : '停用' }}
                  </span>
                </td>
                <td class="num">
                  <button type="button" class="btn btn-sm btn-ghost" :disabled="!!busy" @click.stop="open(d)">编辑</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty dapi-empty">
          <div class="big">还没有数据接口</div>
          <p class="small empty-copy">
            把一条只读 SELECT / WITH 查询注册成 HTTP 接口，配好入参、输出列与密钥后，调用方就能通过 <code>/open/&lt;接口名&gt;</code> 访问。
          </p>
          <button type="button" class="btn btn-primary" :disabled="!!busy" @click="startNew">
            <AppIcon name="plus" :size="15" />
            新建接口
          </button>
        </div>
      </template>
    </section>

    <!-- ══════════════════════════ 接口编排 ══════════════════════════ -->
    <section
      id="dapi-panel-builder"
      v-show="tab === 'builder'"
      class="card builder"
      role="tabpanel"
      aria-labelledby="dapi-tab-builder"
    >
      <div class="card-head builder-head">
        <div class="builder-head-copy">
          <div class="builder-kicker">
            <h2 ref="builderTitleEl" tabindex="-1" class="card-title builder-title">接口编排</h2>
            <span class="pill" :class="cur ? (form.enabled ? 'ok' : 'idle') : 'idle'">
              <span class="dot" aria-hidden="true" />{{ cur ? `编辑中 · ${cur.name}` : '新接口草稿' }}
            </span>
            <span v-if="dirty" class="pill warn"><span class="dot" aria-hidden="true" />有未保存的修改</span>
          </div>
          <p class="card-sub">
            一条 SQL → 一个有配额、有审计的 HTTP 接口。SQL 只允许 SELECT / WITH；占位符写 <code>:name</code> 且别放在引号里。切换分区不会丢失这里的草稿。
          </p>
        </div>
      </div>

      <div v-if="builderErr" class="dapi-alert err" role="alert">
        <AppIcon name="warning" :size="16" />
        <div class="grow">{{ builderErr }}</div>
        <button type="button" class="btn btn-sm btn-ghost btn-icon" aria-label="关闭错误提示" @click="builderErr = ''">
          <AppIcon name="close" :size="12" />
        </button>
      </div>

      <!-- 1 基础信息 -->
      <section class="bsec" aria-labelledby="dapi-bsec-basic">
        <div class="bsec-head">
          <span class="bsec-num" aria-hidden="true">1</span>
          <h3 id="dapi-bsec-basic" class="bsec-title">基础信息</h3>
          <p class="bsec-hint">接口名进入公开地址：<code>/open/&lt;接口名&gt;</code>；保存后调用方用这个地址访问。</p>
        </div>
        <div class="fgrid fgrid-basic">
          <div class="field">
            <label for="dapi-name">接口名（进 URL）<span class="req" aria-hidden="true">*</span></label>
            <input
              id="dapi-name"
              ref="nameInput"
              v-model="form.name"
              class="input mono"
              :class="{ bad: !!nameErrShown }"
              type="text"
              placeholder="billing_by_area"
              autocomplete="off"
              spellcheck="false"
              :aria-invalid="!!nameErrShown"
              :aria-describedby="nameErrShown ? 'dapi-name-err dapi-name-hint' : 'dapi-name-hint'"
              @blur="touched.name = true"
            />
            <span v-if="nameErrShown" id="dapi-name-err" class="field-err" role="alert">{{ nameErrShown }}</span>
            <span v-else id="dapi-name-hint" class="fhint">1–64 位字母、数字、下划线或短横线；调用地址示例：/open/{{ form.name.trim() || 'billing_by_area' }}</span>
          </div>
          <div class="field">
            <label for="dapi-title">标题</label>
            <input id="dapi-title" v-model="form.title" class="input" type="text" placeholder="账单按地区汇总" autocomplete="off" />
            <span class="fhint">列表里展示给人看的名字；留空时显示接口名。</span>
          </div>
          <div class="field">
            <span id="dapi-method-label" class="flabel">调用方法</span>
            <div class="segmented method-seg" role="group" aria-labelledby="dapi-method-label">
              <button type="button" class="seg" :class="{ on: form.method === 'GET' }" :aria-pressed="form.method === 'GET'" @click="form.method = 'GET'">GET · query</button>
              <button type="button" class="seg" :class="{ on: form.method === 'POST' }" :aria-pressed="form.method === 'POST'" @click="form.method = 'POST'">POST · JSON</button>
            </div>
            <span class="fhint">{{ form.method === 'GET' ? 'GET：参数写在 URL 的 query string 里' : 'POST：参数放在 JSON body 里' }}</span>
          </div>
        </div>
      </section>

      <!-- 2 SQL -->
      <section class="bsec" aria-labelledby="dapi-bsec-sql">
        <div class="bsec-head">
          <span class="bsec-num" aria-hidden="true">2</span>
          <h3 id="dapi-bsec-sql" class="bsec-title">SQL 查询</h3>
          <p class="bsec-hint">只读查询；占位符写 <code>:name</code>（别放在引号里），不要写分号。Ctrl / ⌘ + Enter 可直接检测。</p>
        </div>
        <div ref="sqlWrap" class="sql-wrap">
          <SqlEditor v-model="form.sql" label="查询语句" :rows="9" :error="sqlErrShown" @run="checkSql" />
        </div>
        <div class="hintrow">
          <span v-if="hasPlaceholder" class="chipinfo">
            检测到 {{ owned.length }} 个占位符：{{ owned.map(o => ':' + o.name).join(' ') }} —— 已自动加进参数
          </span>
          <span v-else class="chipinfo quiet">SQL 里没有 :占位符</span>
          <span v-if="timeUsed.length" class="chipinfo time">
            内置时间占位符：{{ timeUsed.map(n => ':' + n).join(' ') }}（不用声明，调用时自动取当天）
          </span>
        </div>
      </section>

      <!-- 3 入参 -->
      <section class="bsec" aria-labelledby="dapi-bsec-params">
        <div class="bsec-head">
          <span class="bsec-num" aria-hidden="true">3</span>
          <h3 id="dapi-bsec-params" class="bsec-title">入参</h3>
          <p class="bsec-hint">{{ form.method === 'GET' ? 'GET：参数写在 URL 的 query string 里' : 'POST：参数放在 JSON body 里' }}</p>
        </div>

        <div v-if="hasPlaceholder" class="paramgrid" role="group" aria-label="占位符参数">
          <div class="prow phead" aria-hidden="true">
            <span>参数</span><span>类型</span><span>必填</span><span>默认值</span><span>说明</span>
          </div>
          <div v-for="p in paramRows" :key="p.name" class="prow">
            <div class="pcell pcell-name">
              <span class="plabel">参数</span>
              <span class="pname mono">{{ p.name }}</span>
            </div>
            <label class="pcell pcell-type">
              <span class="plabel">类型</span>
              <select v-model="p.type" class="input input-sm" :aria-label="`${p.name} 的类型`">
                <option value="string">文本</option>
                <option value="number">数字</option>
                <option value="date">日期</option>
              </select>
            </label>
            <label class="pcell pcell-chk">
              <span class="plabel">必填</span>
              <input v-model="p.required" type="checkbox" class="chk" :aria-label="`${p.name} 是否必填`" />
            </label>
            <label class="pcell pcell-def">
              <span class="plabel">默认值</span>
              <input v-model="p.default" class="input input-sm mono" type="text" placeholder="可空" :aria-label="`${p.name} 的默认值`" autocomplete="off" />
            </label>
            <label class="pcell pcell-desc">
              <span class="plabel">说明</span>
              <input v-model="p.desc" class="input input-sm" type="text" placeholder="给调用方看" :aria-label="`${p.name} 的说明`" autocomplete="off" />
            </label>
          </div>
        </div>

        <div v-else class="pickbox">
          <div class="field pickfield">
            <label for="dapi-filter-col">入参来源</label>
            <div class="pickline">
              <select id="dapi-filter-col" v-model="filterCol" class="input pickselect">
                <option value="">不要入参</option>
                <option v-for="c in outCols" :key="c" :value="c">按 {{ c }} 过滤</option>
              </select>
              <span class="fhint">选了就按这一列做等值过滤，SQL 不用改（服务端在外面套一层）；候选来自「输出列」。</span>
            </div>
          </div>
        </div>

        <div class="extras">
          <div class="subhead">
            <h4 class="subhead-title">其它参数（可选）</h4>
            <span class="mini muted">内置时间占位符的默认值、或额外的手写参数</span>
            <div class="spacer" />
            <button type="button" class="btn btn-sm btn-ghost" :disabled="!!busy" @click="addExtra">加一个参数</button>
          </div>
          <div v-if="extraRows.length" ref="extrasWrap" class="paramgrid has-del" role="group" aria-label="其它参数">
            <div class="prow phead" aria-hidden="true">
              <span>参数</span><span>类型</span><span>必填</span><span>默认值</span><span>说明</span><span />
            </div>
            <div v-for="(p, i) in extraRows" :key="i" class="prow">
              <label class="pcell pcell-name">
                <span class="plabel">参数名</span>
                <input
                  v-model="p.name"
                  class="input input-sm mono extra-name-input"
                  type="text"
                  placeholder="yesterday"
                  :aria-label="`第 ${i + 1} 个其它参数的名称`"
                  autocomplete="off"
                  spellcheck="false"
                />
              </label>
              <label class="pcell pcell-type">
                <span class="plabel">类型</span>
                <select v-model="p.type" class="input input-sm" :aria-label="`其它参数 ${p.name || i + 1} 的类型`">
                  <option value="string">文本</option>
                  <option value="number">数字</option>
                  <option value="date">日期</option>
                </select>
              </label>
              <label class="pcell pcell-chk">
                <span class="plabel">必填</span>
                <input v-model="p.required" type="checkbox" class="chk" :aria-label="`其它参数 ${p.name || i + 1} 是否必填`" />
              </label>
              <label class="pcell pcell-def">
                <span class="plabel">默认值</span>
                <input v-model="p.default" class="input input-sm mono" type="text" :aria-label="`其它参数 ${p.name || i + 1} 的默认值`" autocomplete="off" />
              </label>
              <label class="pcell pcell-desc">
                <span class="plabel">说明</span>
                <input v-model="p.desc" class="input input-sm" type="text" :aria-label="`其它参数 ${p.name || i + 1} 的说明`" autocomplete="off" />
              </label>
              <div class="pcell pcell-del">
                <button
                  type="button"
                  class="btn btn-sm btn-ghost extra-del"
                  :aria-label="`删除其它参数 ${p.name || '第 ' + (i + 1) + ' 行'}`"
                  title="删除这一行"
                  :disabled="!!busy"
                  @click="extraRows.splice(i, 1)"
                >
                  <AppIcon name="trash" :size="14" />
                </button>
              </div>
            </div>
          </div>
          <div v-if="extrasErrShown" class="field-err" role="alert">{{ extrasErrShown }}</div>
        </div>
      </section>

      <!-- 4 输出列 -->
      <section class="bsec" aria-labelledby="dapi-bsec-cols">
        <div class="bsec-head">
          <span class="bsec-num" aria-hidden="true">4</span>
          <h3 id="dapi-bsec-cols" class="bsec-title">输出列</h3>
          <p class="bsec-hint">从 SELECT 自动识别，也可以手工加删、改列名与类型；响应体固定是 JSON 数组（columns + data）。</p>
        </div>
        <div class="colbar">
          <div class="colchips" role="list" aria-label="输出列">
            <span v-for="c in outCols" :key="c" class="colchip" :class="{ guess: inferredCols.includes(c) }" role="listitem">
              <span class="coltype">{{ colTypeLabel(c) }}</span>
              <button
                type="button"
                class="colname-btn mono"
                :title="`${c} · 点击编辑列名或类型`"
                :aria-label="`编辑输出列 ${c}（当前类型：${colTypeLabel(c)}）`"
                :disabled="!!busy"
                @click="openEditCol(c)"
              >{{ c }}</button>
              <button type="button" class="colx" title="移除这一列" :aria-label="`移除输出列 ${c}`" :disabled="!!busy" @click="dropCol(c)">
                <AppIcon name="close" :size="11" />
              </button>
            </span>
            <span v-if="!outCols.length" class="mini muted">还没识别出列：点下方「检测 SQL」跑一次，服务端会返回真实列名。</span>
          </div>
          <button type="button" class="btn btn-sm" :disabled="!!busy" @click="openAddCol">
            <AppIcon name="plus" :size="13" />
            加一列
          </button>
        </div>
        <p class="fhint colhint">
          列类型只影响本页的展示与试跑提示，不会改动 SQL；保存在本机浏览器，不会写入接口配置。点列名可改列名 / 类型，点 × 移除。
        </p>
      </section>

      <!-- 5 运行策略 -->
      <section class="bsec" aria-labelledby="dapi-bsec-run">
        <div class="bsec-head">
          <span class="bsec-num" aria-hidden="true">5</span>
          <h3 id="dapi-bsec-run" class="bsec-title">运行策略</h3>
          <p class="bsec-hint">服务端兜底：行数下推、超时中断、结果缓存与启停。</p>
        </div>
        <div class="fgrid fgrid-run">
          <div class="field">
            <label for="dapi-max-rows">最多返回行数 <span class="req" aria-hidden="true">*</span></label>
            <input
              id="dapi-max-rows"
              v-model.number="form.max_rows"
              class="input mono"
              :class="{ bad: !!numErrShown }"
              type="number"
              inputmode="numeric"
              min="1"
              max="10000"
              step="1"
              :aria-invalid="!!numErrShown"
              aria-describedby="dapi-num-err dapi-max-hint"
            />
            <span id="dapi-max-hint" class="fhint">1–10000 行，超出截断</span>
          </div>
          <div class="field">
            <label for="dapi-timeout">超时（秒）<span class="req" aria-hidden="true">*</span></label>
            <input
              id="dapi-timeout"
              v-model.number="form.timeout_secs"
              class="input mono"
              :class="{ bad: !!numErrShown }"
              type="number"
              inputmode="numeric"
              min="1"
              max="60"
              step="1"
              :aria-invalid="!!numErrShown"
              aria-describedby="dapi-num-err dapi-timeout-hint"
            />
            <span id="dapi-timeout-hint" class="fhint">1–60 秒</span>
          </div>
          <div class="field">
            <label for="dapi-cache">缓存（秒，0 = 不缓存）</label>
            <input
              id="dapi-cache"
              v-model.number="form.cache_secs"
              class="input mono"
              :class="{ bad: !!numErrShown }"
              type="number"
              inputmode="numeric"
              min="0"
              max="3600"
              step="1"
              :aria-invalid="!!numErrShown"
              aria-describedby="dapi-num-err dapi-cache-hint"
            />
            <span id="dapi-cache-hint" class="fhint">0–3600 秒</span>
          </div>
          <div class="field">
            <span id="dapi-enabled-label" class="flabel">接口状态</span>
            <label class="switch">
              <input v-model="form.enabled" type="checkbox" role="switch" aria-label="启用这个接口" />
              <span class="switch-track" aria-hidden="true" />
              <span class="switch-text">{{ form.enabled ? '启用' : '停用' }}</span>
            </label>
            <span class="fhint">{{ form.enabled ? '对外可调用' : '停用后对外返回 403' }}</span>
          </div>
        </div>
        <div v-if="numErrShown" id="dapi-num-err" class="field-err" role="alert">{{ numErrShown }}</div>
      </section>

      <!-- 6 试跑 -->
      <section class="bsec" aria-labelledby="dapi-bsec-try">
        <div class="bsec-head">
          <span class="bsec-num" aria-hidden="true">6</span>
          <h3 id="dapi-bsec-try" class="bsec-title">试跑与调用示例</h3>
          <p class="bsec-hint">存之前就能跑；不写审计、不吃配额。「用已保存的配置试跑」测试当前线上版本，未保存的改动不生效。</p>
        </div>
        <div class="trybox">
          <div class="row wrap try-actions">
            <button type="button" class="btn btn-primary" :disabled="!!busy" :aria-busy="busy === 'check'" @click="checkSql">
              {{ busy === 'check' ? '检测中…' : '检测 SQL' }}
            </button>
            <button
              v-if="cur"
              type="button"
              class="btn btn-sm"
              :disabled="!!busy"
              :aria-busy="busy === 'try'"
              @click="runTry"
            >{{ busy === 'try' ? '试跑中…' : '用已保存的配置试跑' }}</button>
            <span class="fhint">检测 = 用当前 SQL + 下面的参数值跑一次（不保存）；试跑 = 以已保存的接口配置为准。</span>
          </div>
          <div class="tryvals">
            <label v-for="p in paramPreview" :key="p.name" class="field tryfield">
              <span class="mono trylabel">{{ p.name }} <span v-if="p.required" class="req" aria-hidden="true">*</span></span>
              <input
                :ref="el => setTryInput(p.name, el)"
                v-model="tryVals[p.name]"
                class="input mono"
                :class="{ bad: missingTry === p.name }"
                type="text"
                :placeholder="p.default || p.desc || ''"
                :aria-label="`试跑参数 ${p.name}${p.required ? '（必填）' : ''}`"
                autocomplete="off"
                spellcheck="false"
                @input="missingTry = ''"
              />
            </label>
            <div v-if="!paramPreview.length" class="fhint noargs">这个接口不需要入参，可以直接检测。</div>
          </div>
          <div class="curl-head">
            <span class="fhint">调用示例（把 <code>&lt;你的密钥&gt;</code> 换成真 key；参数值取自上面的试跑输入）</span>
            <button type="button" class="btn btn-sm btn-ghost" @click="copyCurl">复制 curl</button>
          </div>
          <div class="curlbox"><code class="mono">{{ curlText }}</code></div>

          <div v-if="tryErr" class="dapi-alert err try-alert" role="alert">
            <AppIcon name="warning" :size="16" />
            <div class="grow">{{ tryErr }}</div>
          </div>
          <p v-if="tryNote" class="dapi-note" role="status">{{ tryNote }}</p>

          <div v-if="runRes" class="reswrap">
            <div class="row wrap resmeta">
              <span class="pill" :class="runRes.truncated ? 'warn' : 'ok'">
                <span class="dot" aria-hidden="true" />{{ runRes.truncated ? '已按上限截断' : '返回成功' }}
              </span>
              <span class="small muted"><span class="mono">{{ runRes.rows }}</span> 行</span>
              <span class="small muted"><span class="mono">{{ runRes.ms }}</span> ms</span>
              <span class="small muted">列：{{ runRes.columns.length }} 列</span>
              <div class="spacer" />
              <button type="button" class="btn btn-sm btn-ghost" @click="runRes = null">收起结果</button>
            </div>
            <div
              v-if="runRes.columns.length"
              class="tbl-scroll res-scroll"
              tabindex="0"
              role="region"
              aria-label="试跑结果预览，可横向滚动"
            >
              <table class="tbl restbl">
                <thead>
                  <tr>
                    <th v-for="c in runRes.columns" :key="c" scope="col" class="mono">{{ c }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(r, i) in runRes.data || []" :key="i">
                    <td v-for="(v, j) in r" :key="j" class="mono">{{ v === null || v === undefined ? 'NULL' : v }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-else class="fhint">查询执行成功，但没有返回列。</div>
            <div v-if="!runRes.data || !runRes.data.length" class="fhint res-empty">查询成功，但这次没有返回任何行。</div>
          </div>
        </div>
      </section>

      <div class="builder-foot">
        <button v-if="cur" type="button" class="btn btn-danger" :disabled="!!busy" :aria-busy="busy === 'del'" @click="del">
          {{ busy === 'del' ? '删除中…' : '删除接口' }}
        </button>
        <span v-if="cur" class="fhint foot-saved">上次保存：{{ fmtTime(cur.updated_at || cur.created_at) }}</span>
        <div class="spacer" />
        <button type="button" class="btn btn-ghost" :disabled="!!busy" @click="resetDraft">{{ cur ? '还原修改' : '清空草稿' }}</button>
        <button type="button" class="btn btn-primary" :disabled="!!busy" :aria-busy="busy === 'save'" @click="save">
          {{ busy === 'save' ? '保存中…' : '保存接口' }}
        </button>
      </div>
    </section>

    <!-- ══════════════════════════ 调用密钥 ══════════════════════════ -->
    <div id="dapi-panel-keys" v-show="tab === 'keys'" class="dapi-stack" role="tabpanel" aria-labelledby="dapi-tab-keys">
      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">调用密钥</h2>
            <p class="card-sub">只存 sha256；明文只在创建时显示一次。配额按分钟滑窗，另有 QPS 令牌桶与日配额兜底。</p>
          </div>
          <div class="spacer" />
          <button type="button" class="btn btn-sm btn-ghost" :disabled="keysLoading" @click="loadKeys">
            {{ keysLoading ? '刷新中…' : '刷新' }}
          </button>
        </div>

        <div class="keybox">
          <h3 class="sub-title">签发新密钥</h3>
          <p class="sub-lead">填写名称与权限范围；生成后明文只显示这一次，离开或刷新后无法再查看。</p>
          <form class="keyform" novalidate @submit.prevent="makeKey">
            <div class="fgrid fgrid-key">
              <div class="field">
                <label for="dapi-key-name">名称 <span class="req" aria-hidden="true">*</span></label>
                <input
                  id="dapi-key-name"
                  ref="keyNameInput"
                  v-model="keyForm.name"
                  class="input"
                  :class="{ bad: !!keyNameErr }"
                  type="text"
                  placeholder="看板 / 张三 / 采购系统"
                  autocomplete="off"
                  :aria-invalid="!!keyNameErr"
                  :aria-describedby="keyNameErr ? 'dapi-key-name-err' : undefined"
                />
                <span v-if="keyNameErr" id="dapi-key-name-err" class="field-err" role="alert">{{ keyNameErr }}</span>
              </div>
              <div class="field">
                <label for="dapi-key-apis">允许接口（逗号分隔，空 = 全部）</label>
                <input
                  id="dapi-key-apis"
                  v-model="keyForm.apis"
                  class="input mono"
                  type="text"
                  placeholder="billing_by_area,sales_by_dept"
                  autocomplete="off"
                  spellcheck="false"
                />
              </div>
            </div>
            <div class="fgrid fgrid-key-nums">
              <div class="field">
                <label for="dapi-key-permin">每分钟次数 <span class="req" aria-hidden="true">*</span></label>
                <input id="dapi-key-permin" v-model.number="keyForm.per_minute" class="input mono" type="number" inputmode="numeric" min="1" step="1" />
              </div>
              <div class="field">
                <label for="dapi-key-qps">QPS（0 = 不限）</label>
                <input id="dapi-key-qps" v-model.number="keyForm.qps" class="input mono" type="number" inputmode="decimal" min="0" step="0.5" />
              </div>
              <div class="field">
                <label for="dapi-key-quota">日配额（0 = 不限）</label>
                <input id="dapi-key-quota" v-model.number="keyForm.quota_per_day" class="input mono" type="number" inputmode="numeric" min="0" step="1" />
              </div>
              <div class="field keyform-submit">
                <button type="submit" class="btn btn-primary" :disabled="keyCreating" :aria-busy="keyCreating">
                  {{ keyCreating ? '生成中…' : '生成密钥' }}
                </button>
              </div>
            </div>
          </form>
          <details class="dapi-details">
            <summary>给 AI / MCP 客户端使用？看「允许接口」的两种特殊写法</summary>
            <p>
              给 AI 用（MCP）：填 <code>mcp</code> = 只读（查连接 / 表 / 字段 / 任务 / 运行、预览建表语句）；填 <code>mcp:write</code> = 还能建 / 改 / 删任务、跑任务、启停。客户端连 <code>http://本机地址:8787/mcp</code>，鉴权头 <code>Authorization: Bearer &lt;这把密钥&gt;</code>。
            </p>
          </details>
          <div v-if="keyErr" class="dapi-alert err key-err" role="alert">
            <AppIcon name="warning" :size="16" />
            <div class="grow">{{ keyErr }}</div>
            <button type="button" class="btn btn-sm btn-ghost btn-icon" aria-label="关闭错误提示" @click="keyErr = ''">
              <AppIcon name="close" :size="12" />
            </button>
          </div>
        </div>

        <div v-if="shownKey" ref="shownKeyBox" class="newkey" tabindex="-1" role="status" aria-live="assertive">
          <div class="newkey-head">
            <div class="newkey-title"><AppIcon name="check" :size="16" /> 新密钥已生成</div>
            <span class="newkey-warn">只显示这一次，请现在复制并妥善保存</span>
          </div>
          <code class="newkey-code mono">{{ shownKey }}</code>
          <div class="row wrap newkey-actions">
            <button type="button" class="btn btn-sm btn-primary" @click="copyShownKey">复制密钥</button>
            <button type="button" class="btn btn-sm" @click="shownKey = ''">我已保存，关闭</button>
          </div>
        </div>

        <h3 class="sub-title list-title">
          已有密钥
          <span v-if="keysLoaded" class="sub-count">{{ keys.length }} 把</span>
        </h3>

        <div v-if="keysErr" class="dapi-alert err" role="alert">
          <AppIcon name="warning" :size="16" />
          <div class="grow"><strong>密钥列表加载失败</strong>：{{ keysErr }}</div>
          <button type="button" class="btn btn-sm" :disabled="keysLoading" @click="loadKeys">重试</button>
        </div>
        <div v-if="keyActionErr" class="dapi-alert err" role="alert">
          <AppIcon name="warning" :size="16" />
          <div class="grow">{{ keyActionErr }}</div>
          <button type="button" class="btn btn-sm btn-ghost btn-icon" aria-label="关闭错误提示" @click="keyActionErr = ''">
            <AppIcon name="close" :size="12" />
          </button>
        </div>

        <div v-if="keysLoading && !keysLoaded" class="dapi-loading" role="status">
          <span class="spinner" aria-hidden="true" />正在加载密钥…
        </div>
        <template v-else-if="keysLoaded">
          <div v-if="keys.length" class="tbl-scroll" tabindex="0" role="region" aria-label="调用密钥列表，可横向滚动">
            <table class="tbl keytbl">
              <thead>
                <tr>
                  <th scope="col">名称</th>
                  <th scope="col" class="k-col-prefix">前缀</th>
                  <th scope="col" class="k-col-scope">允许接口</th>
                  <th scope="col" class="k-col-rate">限流</th>
                  <th scope="col" class="num">今日用量 / 日配额</th>
                  <th scope="col" class="k-col-last">最近使用</th>
                  <th scope="col" class="num"><span class="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="k in keys" :key="k.id">
                  <td>
                    <span class="key-name">{{ k.name }}</span>
                    <span v-if="!k.enabled" class="pill idle key-off"><span class="dot" aria-hidden="true" />已停用</span>
                  </td>
                  <td class="mono mini k-col-prefix">d2x_{{ k.prefix }}…</td>
                  <td class="mono mini k-col-scope key-scope">{{ k.apis || '全部' }}</td>
                  <td class="mini k-col-rate">{{ k.per_minute }}/分 · {{ k.qps ? k.qps + ' QPS' : 'QPS 不限' }}</td>
                  <td class="num">
                    <div class="mono mini">{{ usedText(k) }}</div>
                    <div v-if="quotaOf(k)" class="qbar" :class="quotaCls(k)" aria-hidden="true"><i :style="{ width: quotaPct(k) + '%' }" /></div>
                  </td>
                  <td class="mini k-col-last">{{ k.last_used_at ? fmtTime(k.last_used_at) : '从未' }}</td>
                  <td class="num">
                    <div class="ops">
                      <button type="button" class="btn btn-sm btn-ghost" @click="openKeyEdit(k)">编辑</button>
                      <button type="button" class="btn btn-sm btn-ghost" @click="dropKey(k)">删除</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="empty dapi-empty">
            <div class="big">还没有密钥</div>
            <p class="small empty-copy">没有密钥，任何 <code>/open</code> 请求都会返回 401。签发第一把密钥，把明文交给调用方。</p>
          </div>
        </template>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">密钥生命周期审计</h2>
            <p class="card-sub">
              签发、修改允许接口、启停、删除都在同一事务里落库；只记元数据，不记明文、前缀或哈希。最近 30 条。
            </p>
          </div>
          <div class="spacer" />
          <button type="button" class="btn btn-sm btn-ghost" :disabled="auditLoading" @click="loadAudit">
            {{ auditLoading ? '刷新中…' : '刷新' }}
          </button>
        </div>
        <div v-if="auditErr" class="dapi-alert err" role="alert">
          <AppIcon name="warning" :size="16" />
          <div class="grow"><strong>审计记录加载失败</strong>：{{ auditErr }}</div>
          <button type="button" class="btn btn-sm" :disabled="auditLoading" @click="loadAudit">重试</button>
        </div>
        <div v-if="auditLoading && !auditLoaded" class="dapi-loading" role="status">
          <span class="spinner" aria-hidden="true" />正在加载审计记录…
        </div>
        <template v-else-if="auditLoaded">
          <div v-if="keyAudit.length" class="tbl-scroll" tabindex="0" role="region" aria-label="密钥审计记录，可横向滚动">
            <table class="tbl audittbl">
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  <th scope="col" class="a-col-actor">操作者</th>
                  <th scope="col">操作</th>
                  <th scope="col">密钥</th>
                  <th scope="col">允许接口（旧 → 新）</th>
                  <th scope="col" class="a-col-state">状态（旧 → 新）</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="a in keyAudit" :key="a.id">
                  <td class="mini mono">{{ fmtTime(a.at) }}</td>
                  <td class="mini a-col-actor">{{ a.actor }}</td>
                  <td><span class="tag">{{ auditOp(a.operation) }}</span></td>
                  <td class="mini">{{ a.key_name || '#' + a.key_id }}</td>
                  <td class="mono mini audit-scope">{{ auditScope(a.old_scope) }} → {{ auditScope(a.new_scope) }}</td>
                  <td class="mini a-col-state">{{ auditEnabled(a.old_enabled) }} → {{ auditEnabled(a.new_enabled) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="small muted audit-empty">暂无审计记录。</div>
        </template>
      </section>
    </div>

    <!-- ══════════════════════════ 最近调用 ══════════════════════════ -->
    <section
      id="dapi-panel-calls"
      v-show="tab === 'calls'"
      class="card"
      role="tabpanel"
      aria-labelledby="dapi-tab-calls"
    >
      <div class="card-head">
        <div>
          <h2 class="card-title">最近调用</h2>
          <p class="card-sub">每次 /open 都写一行，失败也写——排障先看这张表。最近 30 条。</p>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-sm btn-ghost" :disabled="callsLoading" @click="loadCalls">
          {{ callsLoading ? '刷新中…' : '刷新' }}
        </button>
      </div>

      <div v-if="callsErr" class="dapi-alert err" role="alert">
        <AppIcon name="warning" :size="16" />
        <div class="grow"><strong>调用记录加载失败</strong>：{{ callsErr }}</div>
        <button type="button" class="btn btn-sm" :disabled="callsLoading" @click="loadCalls">重试</button>
      </div>

      <div v-if="callsLoading && !callsLoaded" class="dapi-loading" role="status">
        <span class="spinner" aria-hidden="true" />正在加载调用记录…
      </div>
      <template v-else-if="callsLoaded">
        <div v-if="calls.length" class="tbl-scroll" tabindex="0" role="region" aria-label="最近调用记录，可横向滚动">
          <table class="tbl calltbl">
            <thead>
              <tr>
                <th scope="col">时间</th>
                <th scope="col">接口</th>
                <th scope="col" class="c-col-key">密钥</th>
                <th scope="col">结果</th>
                <th scope="col" class="num c-col-dur">耗时</th>
                <th scope="col" class="num c-col-rows">行数</th>
                <th scope="col">说明</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in calls" :key="c.id">
                <td class="mono mini call-time">{{ fmtTime(c.at) }}</td>
                <td class="mono mini call-api">{{ c.api }}</td>
                <td class="mini c-col-key">{{ c.key_name || '—' }}</td>
                <td>
                  <span class="pill" :class="statusPill(c)"><span class="dot" aria-hidden="true" />{{ statusText(c) }}</span>
                </td>
                <td class="num mono c-col-dur">{{ c.ms }} ms</td>
                <td class="num mono c-col-rows">{{ fmtNum(c.rows) }}</td>
                <td class="mini muted call-err">{{ c.error || '' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty dapi-empty">
          <div class="big">还没有调用记录</div>
          <p class="small empty-copy">等第一个 <code>/open</code> 请求到达，成功的、失败的都会出现在这里。</p>
        </div>
      </template>
    </section>

    <!-- ══════════════════════════ 编辑密钥弹层 ══════════════════════════ -->
    <div v-if="keyEdit.open" class="overlay" v-sheet="requestCloseKeyEdit" @click.self="requestCloseKeyEdit">
      <form class="sheet key-sheet" novalidate @submit.prevent="saveKeyEdit">
        <div class="sheet-head">
          <div>
            <h2>编辑密钥 · {{ keyEdit.name || '未命名' }}</h2>
            <p class="sub">明文只在创建时显示一次；这里只能改名称、允许接口、配额与启停，不能重看 key。</p>
          </div>
          <div class="spacer" />
          <button type="button" class="btn btn-sm btn-ghost btn-icon" aria-label="关闭编辑密钥" title="关闭" :disabled="keyEditClosingBlocked()" @click="requestCloseKeyEdit">
            <AppIcon name="close" :size="14" />
          </button>
        </div>
        <div class="sheet-body">
          <div v-if="keyEditErr" ref="keyEditErrEl" class="dapi-alert err" role="alert" tabindex="-1">
            <AppIcon name="warning" :size="16" />
            <div class="grow">{{ keyEditErr }}</div>
          </div>
          <fieldset class="dapi-fieldset" :disabled="keyEditBusy">
          <div class="fgrid fgrid-keyedit">
            <div class="field">
              <label for="dapi-key-edit-name">名称 <span class="req" aria-hidden="true">*</span></label>
              <input
                id="dapi-key-edit-name"
                ref="keyEditNameInput"
                v-model="keyEdit.name"
                class="input"
                :class="{ bad: !!keyEditNameErr }"
                type="text"
                autocomplete="off"
                :aria-invalid="!!keyEditNameErr"
                :aria-describedby="keyEditNameErr ? 'dapi-key-edit-name-err' : undefined"
              />
              <span v-if="keyEditNameErr" id="dapi-key-edit-name-err" class="field-err" role="alert">{{ keyEditNameErr }}</span>
            </div>
            <div class="field">
              <label for="dapi-key-edit-apis">允许接口（逗号分隔，空 = 全部）</label>
              <input id="dapi-key-edit-apis" v-model="keyEdit.apis" class="input mono" type="text" autocomplete="off" spellcheck="false" />
            </div>
            <div class="field">
              <label for="dapi-key-edit-permin">每分钟次数</label>
              <input id="dapi-key-edit-permin" v-model.number="keyEdit.per_minute" class="input mono" type="number" inputmode="numeric" min="1" step="1" />
            </div>
            <div class="field">
              <label for="dapi-key-edit-qps">QPS（0 = 不限，令牌桶）</label>
              <input id="dapi-key-edit-qps" v-model.number="keyEdit.qps" class="input mono" type="number" inputmode="decimal" min="0" step="0.5" />
            </div>
            <div class="field">
              <label for="dapi-key-edit-quota">日配额（0 = 不限）</label>
              <input id="dapi-key-edit-quota" v-model.number="keyEdit.quota_per_day" class="input mono" type="number" inputmode="numeric" min="0" step="1" />
            </div>
            <div class="field">
              <span class="flabel">状态</span>
              <label class="switch">
                <input v-model="keyEdit.enabled" type="checkbox" role="switch" aria-label="启用这个密钥" />
                <span class="switch-track" aria-hidden="true" />
                <span class="switch-text">{{ keyEdit.enabled ? '启用' : '停用' }}</span>
              </label>
            </div>
          </div>
          <p class="small muted keyedit-hint">日配额用完返回 429（带 Retry-After）；QPS 超限同样 429。改完对下一次调用立即生效。</p>
          </fieldset>
        </div>
        <div class="sheet-foot">
          <button type="button" class="btn" :disabled="keyEditClosingBlocked()" @click="requestCloseKeyEdit">取消</button>
          <button type="submit" class="btn btn-primary" :disabled="keyEditBusy" :aria-busy="keyEditBusy">
            {{ keyEditBusy ? '保存中…' : '保存' }}
          </button>
        </div>
      </form>
    </div>

    <DataApiColumnDialog
      v-if="colDlg"
      :mode="colDlg.mode"
      :initial-name="colDlg.name"
      :initial-type="colDlg.type"
      :existing="colDlg.existing"
      @cancel="colDlg = null"
      @confirm="onColConfirm"
    />
  </div>
</template>

<style scoped>
/* ───────────── 页面骨架：根不是 .view，纵向滚动只由 App 的 main.view 承担 ───────────── */
.dapi {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  min-width: 0;
}
.dapi-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px 20px;
  flex-wrap: wrap;
  padding: 2px 2px 0;
}
.dapi-head-copy {
  min-width: 0;
}
.dapi-title {
  margin: 0;
  font-size: 24px;
  line-height: 1.25;
  font-weight: 680;
  letter-spacing: -0.01em;
  color: var(--ink);
}
.dapi-lead {
  margin: 6px 0 0;
  max-width: 76ch;
  font-size: var(--fs-md);
  line-height: 1.6;
  color: var(--ink-2);
}
.dapi-head-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.dapi-nav {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
}
.dapi-tabs {
  /* FE-21：中间视口（380–680）不允许自然 flex-wrap 出 3+1。
     四项放不下时整条保持单行并横向滚动；≤420 由下方媒体查询切为明确的 2×2 网格。 */
  flex-wrap: nowrap;
  gap: 2px;
  max-width: 100%;
  min-width: 0;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
}
.dapi-tabs::-webkit-scrollbar {
  display: none;
}
.dapi-tabs .seg {
  flex: 0 0 auto;
}
.dapi-dirty {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--capsule);
  font-size: var(--fs-sm);
  color: var(--warn-ink);
  background: rgba(184, 117, 0, 0.1);
  border: 1px solid rgba(184, 117, 0, 0.22);
}
.dapi-dirty .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.dapi-stack {
  display: flex;
  flex-direction: column;
  gap: var(--gap-page, 16px);
  min-width: 0;
}

/* ───────────── 卡片与文字 ───────────── */
.dapi .card {
  padding: 20px;
  min-width: 0;
}
.card-title {
  margin: 0;
}
.card-head {
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 8px 14px;
}
.card-head > div:first-child {
  min-width: 0;
}
.card-sub {
  margin: 4px 0 0;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--muted);
}
.card-sub code,
.fhint code,
.bsec-hint code,
.empty-copy code,
.dapi-details code {
  font-family: var(--mono);
  font-size: 0.94em;
  background: var(--sunken);
  color: var(--ink-2);
  padding: 1px 5px;
  border-radius: 6px;
  overflow-wrap: anywhere;
}
.fhint {
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--muted);
}
.req {
  color: var(--err-ink);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.field > label,
.field > .flabel {
  font-size: var(--fs-sm);
  line-height: 1.4;
  letter-spacing: 0.02em;
  color: var(--muted);
}
.field > .field-err {
  margin-top: 0;
}

/* ───────────── 提示条 / 加载 / 空状态 ───────────── */
.dapi-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0 0 12px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  font-size: var(--fs-sm);
  line-height: 1.55;
}
.dapi-alert.err {
  color: var(--err-ink);
  background: rgba(208, 59, 87, 0.08);
  border: 1px solid rgba(208, 59, 87, 0.22);
}
.dapi-alert :deep(svg) {
  flex: none;
  margin-top: 2px;
}
.dapi-alert .grow {
  min-width: 0;
  overflow-wrap: anywhere;
}
.dapi-alert .btn {
  flex: none;
}
.dapi-note {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: var(--r-md);
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--ok-ink);
  background: rgba(15, 157, 104, 0.08);
  border: 1px solid rgba(15, 157, 104, 0.2);
}
.dapi-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 30px 12px;
  color: var(--muted);
  font-size: var(--fs-sm);
}
.spinner {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid rgba(82, 111, 93, 0.2);
  border-top-color: var(--accent);
  animation: dapi-spin 0.8s linear infinite;
  flex: none;
}
@keyframes dapi-spin {
  to {
    transform: rotate(360deg);
  }
}
.dapi-empty {
  padding: 42px 16px;
}
.empty-copy {
  margin: 0;
  max-width: 54ch;
  line-height: 1.65;
}

/* ───────────── 表格 ───────────── */
.tbl-scroll {
  width: 100%;
  overflow-x: auto;
  border-radius: var(--r-md);
  outline: none;
}
.tbl-scroll:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.dapi .tbl th {
  white-space: nowrap;
}
.dapi .tbl td {
  padding-top: 8px;
  padding-bottom: 8px;
  vertical-align: middle;
  height: auto;
  min-height: 48px;
}
.dapi .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.apitbl tbody tr {
  cursor: pointer;
  transition: background-color 0.15s ease;
}
.apitbl tbody tr:hover {
  background: rgba(82, 111, 93, 0.045);
}
.apitbl tbody tr.on {
  background: rgba(82, 111, 93, 0.07);
}
.row-open {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  max-width: 100%;
  margin: 0;
  padding: 4px 0;
  border: 0;
  border-radius: 8px;
  background: none;
  font: inherit;
  font-weight: 620;
  line-height: 1.4;
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.row-open:hover {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.row-open:active {
  opacity: 0.7;
}
.row-open:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.row-name {
  margin-top: 2px;
  overflow-wrap: anywhere;
}
.paramnames {
  max-width: 210px;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.verb {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  padding: 0 9px;
  border-radius: var(--capsule);
  font-size: var(--fs-xs);
  font-weight: 650;
  letter-spacing: 0.03em;
}
.verb.get {
  background: rgba(82, 111, 93, 0.1);
  color: #365f6d;
}
.verb.post {
  background: rgba(138, 123, 92, 0.09);
  color: #80643f;
}
.key-name {
  font-weight: 600;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.key-off {
  margin-left: 6px;
  font-size: var(--fs-xs);
}
.key-scope {
  max-width: 230px;
  overflow-wrap: anywhere;
  color: var(--ink-2);
}
.ops {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 2px;
  justify-content: flex-end;
}
.ops .btn-sm {
  padding: 0 10px;
}
.qbar {
  height: 4px;
  margin: 5px 0 0 auto;
  max-width: 120px;
  border-radius: var(--capsule);
  background: rgba(15, 23, 42, 0.08);
  overflow: hidden;
}
.qbar > i {
  display: block;
  height: 100%;
  border-radius: var(--capsule);
  background: var(--ok);
}
.qbar.warn > i {
  background: var(--warn-ink);
}
.qbar.err > i {
  background: var(--err-ink);
}
.audit-scope {
  overflow-wrap: anywhere;
}
.audit-empty {
  padding: 6px 0 2px;
}
.call-time {
  white-space: nowrap;
}
.call-api {
  overflow-wrap: anywhere;
}
.call-err {
  max-width: 360px;
  overflow-wrap: anywhere;
}

/* ───────────── 接口编排 ───────────── */
.builder-head {
  margin-bottom: 4px;
}
.builder-head-copy {
  min-width: 0;
}
.builder-kicker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.builder-title {
  border-radius: 8px;
}
.builder-title:focus {
  outline: none;
}
.builder-title:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.bsec {
  margin-top: 4px;
  padding: 16px 0 14px;
  border-top: 1px solid var(--line-soft);
}
.bsec-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  margin-bottom: 12px;
}
.bsec-num {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  flex: none;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-xs);
  font-weight: 700;
}
.bsec-title {
  margin: 0;
  font-size: var(--fs-base);
  font-weight: 650;
  color: var(--ink);
}
.bsec-hint {
  margin: 0;
  flex: 1 1 240px;
  min-width: 0;
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--muted);
}
.fgrid {
  display: grid;
  gap: 10px 12px;
  align-items: start;
}
.fgrid-basic {
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1.05fr) minmax(250px, 0.9fr);
}
.method-seg {
  width: fit-content;
  max-width: 100%;
}
.sql-wrap {
  min-width: 0;
}
.hintrow {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-top: 8px;
}
.chipinfo {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 3px 10px;
  border-radius: var(--capsule);
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: #365f6d;
  background: rgba(82, 111, 93, 0.08);
  border: 1px solid rgba(82, 111, 93, 0.2);
  overflow-wrap: anywhere;
}
.chipinfo.quiet {
  color: var(--muted);
  background: var(--sunken);
  border-color: var(--line);
}
.chipinfo.time {
  color: #0b6b52;
  background: rgba(18, 180, 138, 0.08);
  border-color: rgba(18, 180, 138, 0.22);
}

/* 入参 / 其它参数：可自适应堆叠的网格行，窄屏不出现横向滚动 */
.paramgrid {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.prow {
  display: grid;
  grid-template-columns: minmax(84px, 0.9fr) 92px 52px minmax(80px, 0.85fr) minmax(110px, 1.3fr);
  grid-template-areas: "name type chk def desc";
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.paramgrid.has-del .prow {
  grid-template-columns: minmax(84px, 0.9fr) 92px 52px minmax(80px, 0.85fr) minmax(100px, 1.3fr) 34px;
  grid-template-areas: "name type chk def desc del";
}
.prow.phead {
  padding: 0 0 2px;
  font-size: var(--fs-xs);
  letter-spacing: 0.04em;
  color: var(--muted);
}
.pcell {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  min-width: 0;
}
.pcell-name {
  grid-area: name;
}
.pcell-type {
  grid-area: type;
}
.pcell-chk {
  grid-area: chk;
  align-items: center;
}
.pcell-def {
  grid-area: def;
}
.pcell-desc {
  grid-area: desc;
}
.pcell-del {
  grid-area: del;
  align-items: flex-end;
}
.plabel {
  display: none;
  font-size: var(--fs-xs);
  letter-spacing: 0.02em;
  color: var(--muted);
}
.pname {
  font-size: var(--fs-md);
  font-weight: 600;
  line-height: 28px;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.input-sm {
  height: 28px;
  padding: 0 8px;
  font-size: var(--fs-sm);
}
.chk {
  width: 18px;
  height: 18px;
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.chk:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.extra-del {
  width: 28px;
  padding: 0;
  color: var(--muted);
}
.extra-del:hover {
  color: var(--err-ink);
}
.pickbox {
  padding: 12px 14px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.pickline {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
}
.pickselect {
  flex: 0 1 280px;
  width: min(280px, 100%);
}
.pickline .fhint {
  flex: 1 1 240px;
  min-width: 0;
}
.extras {
  margin-top: 16px;
}
.subhead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  margin: 0 0 8px;
}
.subhead-title {
  margin: 0;
  font-size: var(--fs-md);
  font-weight: 620;
  color: var(--ink-2);
}

/* 输出列 chips */
.colbar {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 10px;
}
.colchips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: 1 1 320px;
  min-width: 0;
  min-height: 34px;
}
.colchip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  height: 34px;
  padding: 0 4px 0 10px;
  border-radius: var(--capsule);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.colchip.guess {
  background: rgba(82, 111, 93, 0.06);
  border-color: rgba(82, 111, 93, 0.22);
}
.coltype {
  flex: none;
  padding: 1px 6px;
  border-radius: var(--capsule);
  font-size: var(--fs-xs);
  color: var(--muted);
  background: rgba(15, 23, 42, 0.055);
}
.colchip.guess .coltype {
  color: #365f6d;
  background: rgba(82, 111, 93, 0.1);
}
.colname-btn {
  max-width: 220px;
  margin: 0;
  padding: 7px 4px;
  border: 0;
  border-radius: 7px;
  background: none;
  font-family: var(--mono);
  font-size: var(--fs-sm);
  font-weight: 560;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.colname-btn:hover {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.colname-btn:active {
  transform: scale(0.985);
}
.colname-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.colx {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.colx:hover {
  color: var(--err-ink);
  background: rgba(208, 59, 87, 0.1);
}
.colx:active {
  transform: scale(0.93);
  box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14);
}
.colx:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.colbar > .btn {
  flex: none;
}
.colhint {
  margin: 8px 0 0;
}

/* 运行策略 */
.fgrid-run {
  grid-template-columns: repeat(3, minmax(120px, 1fr)) minmax(170px, 1fr);
}

/* 自定义开关（role=switch 的 checkbox + 轨道） */
.switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: var(--ctl-h);
  width: fit-content;
  cursor: pointer;
  user-select: none;
}
.switch input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.switch-track {
  position: relative;
  flex: none;
  width: 38px;
  height: 22px;
  border-radius: var(--capsule);
  background: rgba(15, 23, 42, 0.16);
  box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.16);
  transition: background 0.18s ease;
}
.switch-track::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: linear-gradient(180deg, #ffffff, #f1f4fa);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.28);
  transition: transform 0.18s ease;
}
.switch input:checked + .switch-track {
  background: var(--accent);
}
.switch input:checked + .switch-track::after {
  transform: translateX(16px);
}
.switch:has(input:focus-visible) .switch-track {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.switch-text {
  font-size: var(--fs-md);
  color: var(--ink-2);
  min-width: 2.2em;
}

/* 试跑 */
.trybox {
  padding: 14px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.try-actions {
  gap: 8px;
  margin-bottom: 12px;
}
.try-actions .fhint {
  flex: 1 1 260px;
  min-width: 0;
}
.tryvals {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}
.trylabel {
  font-family: var(--mono);
  font-size: var(--fs-sm);
  color: var(--ink-2);
}
.noargs {
  margin: 2px 0 0;
}
.curl-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-bottom: 6px;
}
.curl-head .fhint {
  flex: 1 1 240px;
  min-width: 0;
}
.curlbox {
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: #ffffff;
  border: 1px solid var(--line);
}
.curlbox code {
  display: block;
  font-family: var(--mono);
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--ink-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.try-alert {
  margin: 10px 0 0;
}
.reswrap {
  margin-top: 12px;
}
.resmeta {
  gap: 6px 12px;
  margin-bottom: 8px;
}
.res-scroll {
  background: #ffffff;
  border: 1px solid var(--line);
}
.restbl th {
  white-space: nowrap;
}
.restbl td {
  font-size: var(--fs-sm);
  vertical-align: top;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-width: 360px;
}
.res-empty {
  margin-top: 6px;
}

/* 底部操作条 */
.builder-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}
.builder-foot .spacer {
  flex: 1 1 auto;
}
.foot-saved {
  min-width: 0;
  overflow-wrap: anywhere;
}

/* ───────────── 密钥 ───────────── */
.keybox {
  margin-bottom: 16px;
  padding: 14px 16px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.sub-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: var(--fs-base);
  font-weight: 640;
  color: var(--ink);
}
.sub-lead {
  margin: 4px 0 12px;
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--muted);
}
.sub-count {
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--muted);
}
.keyform {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fgrid-key {
  grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr);
}
.fgrid-key-nums {
  grid-template-columns: minmax(120px, 0.8fr) minmax(120px, 0.8fr) minmax(130px, 0.9fr) auto;
  align-items: end;
}
.keyform-submit {
  justify-content: flex-end;
}
.keyform-submit .btn {
  height: var(--ctl-h);
}
.dapi-details {
  margin-top: 10px;
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--muted);
}
.dapi-details summary {
  width: fit-content;
  max-width: 100%;
  padding: 4px 0;
  border-radius: 8px;
  font-weight: 560;
  color: var(--ink-2);
  cursor: pointer;
}
.dapi-details summary:hover {
  color: var(--accent);
}
.dapi-details summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.dapi-details p {
  margin: 6px 0 0;
}
.key-err {
  margin: 10px 0 0;
}
.newkey {
  margin: 0 0 16px;
  padding: 14px 16px;
  border-radius: var(--r-md);
  background: linear-gradient(180deg, #fffaf0, #fff6e3);
  border: 1px solid rgba(184, 117, 0, 0.28);
  outline: none;
}
.newkey:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.newkey-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  margin-bottom: 8px;
}
.newkey-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-md);
  font-weight: 640;
  color: var(--warn-ink);
}
.newkey-warn {
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--warn-ink);
}
.newkey-code {
  display: block;
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: #ffffff;
  border: 1px solid rgba(184, 117, 0, 0.25);
  font-family: var(--mono);
  font-size: var(--fs-md);
  color: var(--ink);
  word-break: break-all;
  user-select: all;
}
.newkey-actions {
  gap: 8px;
  margin-top: 10px;
}
.list-title {
  margin: 16px 0 8px;
}

/* 编辑密钥弹层 */
.key-sheet {
  width: min(620px, calc(100vw - 48px));
  margin: 0;
}
.key-sheet .sheet-head {
  align-items: flex-start;
}
.key-sheet .sheet-head h2 {
  margin: 0;
}
.key-sheet .sheet-head .sub {
  margin: 4px 0 0;
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--muted);
}
.key-sheet .sheet-body {
  padding-bottom: 2px;
}
.key-sheet .dapi-alert {
  margin-bottom: 12px;
}
.key-sheet .sheet-foot {
  margin-top: 16px;
}
.fgrid-keyedit {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}
.keyedit-hint {
  margin: 12px 0 0;
  line-height: 1.6;
}
.dapi-fieldset {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
}

/* ───────────── 响应式：隐藏低优先级列＋表格自身横向滚动兜底 ───────────── */
@media (max-width: 1240px) {
  .k-col-last {
    display: none;
  }
}
@media (max-width: 1100px) {
  .k-col-prefix {
    display: none;
  }
  .col-path {
    display: none;
  }
  .c-col-key {
    display: none;
  }
}
@media (max-width: 960px) {
  .fgrid-basic {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .fgrid-basic > .field:nth-child(3) {
    grid-column: 1 / -1;
  }
  .fgrid-run {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .fgrid-key {
    grid-template-columns: minmax(0, 1fr);
  }
  .fgrid-key-nums {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .keyform-submit {
    grid-column: 1 / -1;
    justify-content: flex-start;
  }
  .c-col-dur,
  .c-col-rows {
    display: none;
  }
  .a-col-actor {
    display: none;
  }
}
@media (max-width: 920px) {
  .k-col-scope {
    display: none;
  }
}
@media (max-width: 900px) {
  .col-params {
    display: none;
  }
}
@media (max-width: 760px) {
  .col-limit,
  .col-timeout {
    display: none;
  }
  .k-col-rate {
    display: none;
  }
  .a-col-state {
    display: none;
  }
  .calltbl {
    min-width: 620px;
  }
  .audittbl {
    min-width: 560px;
  }
  .dapi .tbl th,
  .dapi .tbl td {
    padding-left: 10px;
    padding-right: 10px;
  }
  /* 参数行变成小卡片：标签常显，2 列排布，不再挤成 5 列 */
  .paramgrid {
    gap: 0;
  }
  .paramgrid .prow,
  .paramgrid.has-del .prow {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 8px 10px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--r-md);
    background: var(--surface-2);
  }
  .paramgrid .prow {
    grid-template-areas:
      "name type"
      "chk def"
      "desc desc";
  }
  .paramgrid.has-del .prow {
    grid-template-areas:
      "name name"
      "type chk"
      "def desc"
      "del del";
  }
  .paramgrid .prow + .prow {
    margin-top: 8px;
  }
  .prow.phead {
    display: none;
  }
  .plabel {
    display: block;
  }
  .pcell-chk {
    align-items: flex-start;
  }
  .pcell-chk .chk {
    margin-top: 2px;
  }
  .pcell-del {
    flex-direction: row;
    justify-content: flex-end;
  }
  .bsec {
    padding: 14px 0 12px;
  }
  .bsec-hint {
    flex-basis: 100%;
  }
}
@media (max-width: 700px) {
  .dapi .card {
    padding: 14px;
  }
  .fgrid-keyedit {
    grid-template-columns: minmax(0, 1fr);
  }
  .foot-saved {
    display: none;
  }
}
@media (max-width: 560px) {
  .col-method {
    display: none;
  }
  .dapi-title {
    font-size: 21px;
  }
  .dapi-head {
    align-items: flex-start;
  }
  .dapi .tbl th,
  .dapi .tbl td {
    padding-left: 8px;
    padding-right: 8px;
  }
  .ops .btn-sm {
    padding: 0 8px;
  }
  .dapi .card {
    padding: 12px;
  }
  .builder-foot .btn {
    flex: 1 1 auto;
  }
  .builder-foot .spacer {
    display: none;
  }
  .key-sheet,
  .col-sheet {
    width: calc(100vw - 32px);
  }
  .trybox,
  .keybox {
    padding: 12px;
  }
}
/* 四项胶囊 Tab 在 390/360 单行放不下（需要约 353px）；改成明确的 2×2 网格，
   外层胶囊圆角同步降到 18px，避免把最后一个“最近调用”孤立到第二行。 */
@media (max-width: 420px) {
  .dapi-tabs {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
    width: 100%;
    border-radius: var(--r-grid, 18px);
  }
  .dapi-tabs .seg {
    justify-content: center;
    padding: 0 8px;
  }
}
@media (pointer: coarse), (max-width: 640px) {
  .dapi-tabs .seg { height: 44px; }
  .input-sm { height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  .spinner {
    animation: none;
  }
}
</style>
