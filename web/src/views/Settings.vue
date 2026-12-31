<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import { session } from '../lib/auth'
import { shouldGuardBeforeUnload } from '../lib/jobDraft'
import { useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'
import {
  reloadUserDisposition,
  settingsLeaveNeedsConfirm,
  settingsLeaveParts,
  settingsSavingBusy,
} from '../lib/settingsGuards'
import {
  api,
  type AlertRule,
  type AppUser,
  type BackupItem,
  type Connection,
  type PermMaskGrant,
  type PermTableGrant,
} from '../api'

// ---------------------------------------------------------------------------
// 设置：三个分区按需加载（告警规则 / 备份 / 用户与权限）
//  - 告警规则：stats/rules CRUD
//  - 备份：system/backup*（删除不可恢复，必须二次确认）
//  - 权限：perms 表级授权 + 列脱敏；用户来自 /api/users，表列来自 connections 浏览接口
// 页面根节点不能用 .view（Shell 已经提供 .view 负责滚动）；内容卡是 surface，
// 只有规则弹窗是 chrome 玻璃 —— 不套玻璃、不新增 backdrop-filter、不做嵌套滚动。
// ---------------------------------------------------------------------------

type Tab = 'rules' | 'backup' | 'perms'
const TAB_ITEMS: { k: Tab; label: string }[] = [
  { k: 'rules', label: '告警规则' },
  { k: 'backup', label: '备份' },
  { k: 'perms', label: '权限' },
]
const tab = ref<Tab>('rules')
const visited = reactive<Record<Tab, boolean>>({ rules: true, backup: false, perms: false })
const tabBtnId = (k: Tab) => `settings-tab-${k}`
const tabPanelId = (k: Tab) => `settings-panel-${k}`

function ensureLoaded(k: Tab) {
  if (k === 'backup') void loadBackups()
  else if (k === 'perms') void loadPermsBase()
}
async function selectTab(k: Tab, focus = false) {
  tab.value = k
  const firstVisit = !visited[k]
  visited[k] = true
  // 先触发加载（同步置 busy），再等重渲染后聚焦，避免用户/连接区闪现“手填 ID”
  if (firstVisit) ensureLoaded(k)
  if (focus) {
    await nextTick()
    document.getElementById(tabBtnId(k))?.focus()
  }
}
function onTabKey(e: KeyboardEvent, i: number) {
  const n = TAB_ITEMS.length
  let next = -1
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % n
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + n) % n
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = n - 1
  if (next < 0) return
  e.preventDefault()
  void selectTab(TAB_ITEMS[next].k, true)
}

function errText(e: any): string {
  const msg = String(e?.message || e)
  if (msg.includes('404') || msg.includes('not found')) return '接口还不存在（404）：后端 v0.9.0 对应接口还没实现。'
  if (msg.includes('401')) return '登录已过期，请重新登录。'
  if (msg.includes('403')) return '没有权限执行这个操作。'
  return msg
}
function fmtBytes(n?: number): string {
  if (!n || n < 0) return '—'
  const u = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`
}
function fmtTs(v: any): string {
  if (v === undefined || v === null || v === '') return '—'
  const n = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : Date.parse(String(v))
  if (!Number.isFinite(n)) return String(v)
  const d = new Date(n)
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

// 各分区独立失败：某块加载失败只在本块提示，不清空其它区已加载的数据。
const conns = ref<Connection[]>([])
const connsFail = ref(false)

// ============================ 1. 告警规则 =================================
const METRICS: { v: string; label: string }[] = [
  { v: 'proc.rss_mb', label: '进程内存（MB）' },
  { v: 'proc.cpu_pct', label: '进程 CPU（%）' },
  { v: 'host.load1', label: '主机 load1' },
  { v: 'host.mem_avail_mb', label: '主机可用内存（MB）' },
  { v: 'run.running', label: '正在跑的任务数' },
  { v: 'run.queued', label: '排队任务数' },
  { v: 'sync.rows_total', label: '今日写入行数' },
  { v: 'sync.fail_1h', label: '近 1 小时失败数' },
  { v: 'hana.pool_idle', label: 'HANA 空闲连接数' },
]
const metricLabel = (m: string) => METRICS.find((x) => x.v === m)?.label || m

const rules = ref<AlertRule[]>([])
const rulesBusy = ref(false)
const rulesErr = ref('')
const ruleToggling = ref(0)

async function loadRules() {
  rulesBusy.value = true
  rulesErr.value = ''
  try {
    rules.value = await api.stats.rules()
  } catch (e: any) {
    // 保留旧列表；错误提示留在本区顶部
    rulesErr.value = errText(e)
    toastError(e, '读取告警规则失败')
  } finally {
    rulesBusy.value = false
  }
}

const ruleDlg = reactive({ open: false, editId: 0 })
const ruleForm = ref<AlertRule>(blankRule())
const ruleErr = ref('')
const ruleSaving = ref(false)
const ruleErrEl = ref<HTMLElement | null>(null)

function blankRule(): AlertRule {
  return { name: '', metric: 'proc.rss_mb', op: 'gt', threshold: 0, for_secs: 300, cooldown: 900, channels: '', message: '', enabled: true }
}
// FE-04：规则弹窗的脏状态 / 保存中守卫；Esc、遮罩、取消都走 requestCloseRule。
const ruleSnap = useFormSnapshot(() => ({ ...ruleForm.value }))
const ruleDirty = computed(() => {
  if (!ruleDlg.open) return false
  return ruleSnap.isDirty()
})
const { requestClose: requestCloseRule, closingBlocked: ruleClosingBlocked } = useFormDialogGuard({
  open: () => ruleDlg.open,
  busy: () => ruleSaving.value,
  isDirty: () => ruleSnap.isDirty(),
  label: () => (ruleDlg.editId ? '编辑告警规则' : '新建告警规则'),
  onClose: () => {
    ruleDlg.open = false
  },
})
function openRule(r?: AlertRule) {
  ruleErr.value = ''
  ruleDlg.editId = r?.id ?? 0
  ruleForm.value = r ? { ...r } : blankRule()
  ruleSnap.capture()
  ruleDlg.open = true
}
/** 校验/保存失败时把错误写进弹窗内 role=alert 并把焦点移过去，保证键盘与读屏用户看得到。 */
async function showRuleErr(msg: string) {
  ruleErr.value = msg
  await nextTick()
  ruleErrEl.value?.focus()
}
async function saveRule() {
  if (ruleSaving.value) return
  const f = ruleForm.value
  if (!f.name.trim()) { await showRuleErr('规则名称不能为空'); return }
  if (String(f.threshold ?? '').trim() === '' || !Number.isFinite(Number(f.threshold))) {
    await showRuleErr('阈值不能为空，且必须是数字')
    return
  }
  const editId = ruleDlg.editId
  ruleSaving.value = true
  ruleErr.value = ''
  const body: AlertRule = {
    ...f,
    name: f.name.trim(),
    label: f.label || metricLabel(f.metric),
    threshold: Number(f.threshold),
    for_secs: Math.max(0, Number(f.for_secs) || 0),
    cooldown: Math.max(0, Number(f.cooldown) || 0),
    channels: (f.channels || '').trim(),
    message: (f.message || '').trim(),
  }
  try {
    if (editId) await api.stats.updateRule(editId, body)
    else await api.stats.createRule(body)
    ruleDlg.open = false
    toast(editId ? '规则已更新' : '规则已创建')
    await loadRules()
  } catch (e: any) {
    await showRuleErr(errText(e))
    toastError(e, '保存规则失败')
  } finally {
    ruleSaving.value = false
  }
}
async function toggleRule(r: AlertRule) {
  if (!r.id || ruleToggling.value) return
  ruleToggling.value = r.id
  rulesErr.value = ''
  const next = !r.enabled
  try {
    await api.stats.updateRule(r.id, { ...r, enabled: next })
    toast(next ? `已启用「${r.name}」` : `已停用「${r.name}」`)
    await loadRules()
  } catch (e: any) {
    rulesErr.value = errText(e)
    toastError(e, next ? '启用规则失败' : '停用规则失败')
  } finally {
    ruleToggling.value = 0
  }
}
async function dropRule(r: AlertRule) {
  if (!r.id) return
  const ok = await confirmDialog({
    title: '删除告警规则',
    message: `删除规则「${r.name}」？`,
    detail: '删除后不再按这条规则触发告警或通知，且无法恢复。',
    confirmText: '删除规则',
    cancelText: '保留',
    danger: true,
  })
  if (!ok) return
  rulesErr.value = ''
  try {
    await api.stats.removeRule(r.id)
    toast('规则已删除')
    await loadRules()
  } catch (e: any) {
    rulesErr.value = errText(e)
    toastError(e, '删除规则失败')
  }
}

// ================================ 2. 备份 =================================
const backups = ref<BackupItem[]>([])
const backupsBusy = ref(false)
const backupsErr = ref('')
const backing = ref(false)

async function loadBackups() {
  backupsBusy.value = true
  backupsErr.value = ''
  try {
    backups.value = await api.system.backups(50)
  } catch (e: any) {
    backupsErr.value = errText(e)
    toastError(e, '读取备份列表失败')
  } finally {
    backupsBusy.value = false
  }
}
async function backupNow() {
  if (backing.value) return
  backing.value = true
  backupsErr.value = ''
  try {
    const r = await api.system.backup()
    toast(`备份完成：${r.file || '—'}（${fmtBytes(r.bytes)}，完整性 ${r.integrity || '未知'}）`)
    await loadBackups()
  } catch (e: any) {
    backupsErr.value = errText(e)
    toastError(e, '备份失败')
  } finally {
    backing.value = false
  }
}
async function dropBackup(b: BackupItem) {
  const ok = await confirmDialog({
    title: '删除备份',
    message: `删除备份「${b.file}」？`,
    detail: '此操作不可恢复：备份文件会从服务端数据目录中永久删除，之后无法下载或还原。需要时只能重新执行备份。',
    confirmText: '永久删除',
    cancelText: '保留备份',
    danger: true,
  })
  if (!ok) return
  backupsErr.value = ''
  try {
    await api.system.removeBackup(b.file)
    toast('备份已删除')
    await loadBackups()
  } catch (e: any) {
    backupsErr.value = errText(e)
    toastError(e, '删除备份失败')
  }
}
function downloadBackup(b: BackupItem) {
  const a = document.createElement('a')
  a.href = api.system.downloadUrl(b.file)
  a.download = b.file
  document.body.appendChild(a)
  a.click()
  a.remove()
}
function integrityCls(s?: string): string {
  if (s === 'ok') return 'ok'
  if (s === 'failed') return 'err'
  return 'idle'
}

// ================================ 3. 权限 =================================
const users = ref<AppUser[]>([])
// /api/users 还没上时（v0.9.0 早期后端）允许手填用户 ID，权限接口本身照常可用
const usersFail = ref(false)
const me = ref<{ role: string; all?: boolean } | null>(null)
const permUser = ref(0)
const permsLoading = ref(false)
const permsSaving = ref(false)
const permsBusy = computed(() => permsLoading.value || permsSaving.value)
const permsErr = ref('')
const permsBaseBusy = ref(false)
const permsBaseLoaded = ref(false)
/** 本地 AUTH=off：没有登录态，/api/users 与 /api/perms/me 会 401；权限管理在本模式下不可用。 */
const authOffMode = computed(() => session.value.mode === 'off')
const permLoaded = ref(false)
const permSnapshot = ref('')
const grants = ref<PermTableGrant[]>([])
const masks = ref<PermMaskGrant[]>([])

const ACTIONS = ['read', 'write']
const MASK_KINDS = ['full', 'phone', 'id', 'amount', 'hash']

/** 权限清单的规范化指纹：只关心授权语义，不关心对象属性顺序，用于判断是否有未保存修改。 */
function permsFingerprint(): string {
  return JSON.stringify({
    tables: grants.value.map((g) => [g.conn_id, g.schema, g.tbl, g.action]),
    masks: masks.value.map((m) => [m.conn_id, m.schema, m.tbl, m.column, m.mask]),
  })
}
const permDirty = computed(() => !!permUser.value && permLoaded.value && permsFingerprint() !== permSnapshot.value)
const permUserLabel = computed(() => users.value.find((u) => u.id === permUser.value)?.username || '—')

/** 用户、连接、当前账号角色：三者互相独立，任何一个失败不阻塞权限编辑（用户列表失败可手填 ID）。 */
async function loadPermsBase() {
  if (permsBaseBusy.value || permsSaving.value) return
  permsBaseBusy.value = true
  if (authOffMode.value) {
    // 不请求必然 401 的接口；连接列表仍可用，保留给只读展示/后续开启认证后的重试。
    users.value = []
    usersFail.value = false
    me.value = null
    try {
      conns.value = (await api.conns.list()) || []
      connsFail.value = false
    } catch {
      connsFail.value = true
    }
    permsBaseLoaded.value = true
    permsBaseBusy.value = false
    return
  }
  try {
    const [cs, us, ms] = await Promise.allSettled([api.conns.list(), api.users.list(), api.perms.me()])
    if (cs.status === 'fulfilled') {
      conns.value = cs.value || []
      connsFail.value = false
    } else {
      connsFail.value = true
    }
    if (us.status === 'fulfilled') {
      users.value = us.value || []
      usersFail.value = false
    } else {
      users.value = []
      usersFail.value = true
    }
    if (ms.status === 'fulfilled') {
      const m: any = ms.value
      me.value = { role: m?.role || '', all: !!m?.all }
    } else {
      me.value = null
    }
    // 刷新后当前选中用户已不在列表里（FE-10）：
    // 未保存修改为空时直接清空，避免误把旧清单保存到不存在的用户上；
    // 有未保存修改（权限保存是整体替换语义）时必须先确认，取消则保留选中用户与草稿。
    const disposition = reloadUserDisposition({
      users: users.value,
      permUser: permUser.value,
      permDirty: permDirty.value,
    })
    if (disposition === 'clear') {
      clearPermSelection()
    } else if (disposition === 'confirm') {
      const ok = await confirmDialog({
        title: '重新加载后当前用户不在列表中',
        message: `用户 #${permUser.value} 已不在最新的用户列表里；继续会清空尚未保存的权限修改。`,
        detail: '想保留修改，请点「留在此处」：当前选中用户与编辑内容都会保留，可先保存或复制后再切换。',
        confirmText: '放弃修改并清空',
        cancelText: '留在此处',
        danger: true,
      })
      if (ok) clearPermSelection()
    }
  } finally {
    permsBaseLoaded.value = true
    permsBaseBusy.value = false
  }
}
/** 清空当前选中用户与权限草稿（重新加载用户列表后用户消失时使用）。 */
function clearPermSelection() {
  permUser.value = 0
  grants.value = []
  masks.value = []
  permLoaded.value = false
  permSnapshot.value = permsFingerprint()
}
async function reloadPermsBase() {
  if (permsBaseBusy.value || permsLoading.value) return
  if (permsSaving.value) {
    toast('权限正在保存，请稍候再重新加载', 'info')
    return
  }
  permsBaseLoaded.value = false
  await loadPermsBase()
}

/**
 * 读取选中用户的权限。
 * 失败时置 permLoaded=false：不显示可编辑列表、禁用保存，避免把空清单误覆盖到服务端。
 */
async function pickUser() {
  if (permsLoading.value) return
  permsErr.value = ''
  grants.value = []
  masks.value = []
  permLoaded.value = false
  permSnapshot.value = permsFingerprint()
  if (!permUser.value) return
  permsLoading.value = true
  try {
    const p = await api.perms.get(permUser.value)
    grants.value = p.tables || []
    masks.value = p.masks || []
    permLoaded.value = true
  } catch (e: any) {
    permsErr.value = errText(e)
    toastError(e, '读取用户权限失败')
  } finally {
    permSnapshot.value = permsFingerprint()
    permsLoading.value = false
  }
}
async function agreeDiscardPermEdits(): Promise<boolean> {
  if (!permDirty.value) return true
  return confirmDialog({
    title: '当前修改尚未保存',
    message: '切换用户会载入对方的权限配置，当前尚未保存的修改将丢失。',
    detail: '想保留修改，请先点「留在此处」，再点「保存权限」。',
    confirmText: '放弃修改并切换',
    cancelText: '留在此处',
    danger: true,
  })
}
async function onUserPick(e: Event) {
  const sel = e.target as HTMLSelectElement
  const next = Number(sel.value) || 0
  if (next === permUser.value) return
  if (!(await agreeDiscardPermEdits())) {
    sel.value = String(permUser.value || 0)
    return
  }
  permUser.value = next
  await pickUser()
}
/** /api/users 缺席时的兜底：手填 ID 后照常拉该用户的授权 */
async function onManualUser(e: Event) {
  const inp = e.target as HTMLInputElement
  const raw = Number(inp.value)
  const next = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
  if (next === permUser.value) return
  if (!(await agreeDiscardPermEdits())) {
    inp.value = permUser.value ? String(permUser.value) : ''
    return
  }
  permUser.value = next
  await pickUser()
}

// 表授权：conn/schema/表勾选
const gp = reactive({ conn_id: 0, schema: '', tbls: [] as string[] })
const gpSchemas = ref<string[]>([])
const gpTables = ref<string[]>([])
const gpLoading = ref(false)
const gpFilter = ref('')
const PICK_PAGE = 36
const gpLimit = ref(PICK_PAGE)
let gpSeq = 0
watch(gpFilter, () => { gpLimit.value = PICK_PAGE })

async function gpLoadSchemas() {
  const req = ++gpSeq
  gp.schema = ''
  gp.tbls = []
  gpSchemas.value = []
  gpTables.value = []
  gpFilter.value = ''
  gpLimit.value = PICK_PAGE
  const c = gp.conn_id
  if (!c) { gpLoading.value = false; return }
  gpLoading.value = true
  try {
    const list = await api.conns.schemas(c)
    if (req !== gpSeq) return
    gpSchemas.value = list || []
    if (gpSchemas.value.length) {
      gp.schema = gpSchemas.value[0]
      await gpLoadTables()
    }
  } catch (e: any) {
    if (req !== gpSeq) return
    permsErr.value = errText(e)
    toastError(e, '读取 schema 失败')
  } finally {
    if (req === gpSeq) gpLoading.value = false
  }
}
async function gpLoadTables() {
  const req = ++gpSeq
  gp.tbls = []
  gpTables.value = []
  gpFilter.value = ''
  gpLimit.value = PICK_PAGE
  if (!gp.conn_id || !gp.schema) { gpLoading.value = false; return }
  gpLoading.value = true
  try {
    const r = await api.conns.tables(gp.conn_id, gp.schema, '', 500)
    if (req !== gpSeq) return
    gpTables.value = (r.items || []).map((t: any) => t.tbl ?? t.name ?? String(t))
  } catch (e: any) {
    if (req !== gpSeq) return
    permsErr.value = errText(e)
    toastError(e, '读取表列表失败')
  } finally {
    if (req === gpSeq) gpLoading.value = false
  }
}
const gpFiltered = computed(() => {
  const q = gpFilter.value.trim().toLowerCase()
  return q ? gpTables.value.filter((t) => t.toLowerCase().includes(q)) : gpTables.value
})
const gpVisible = computed(() => gpFiltered.value.slice(0, gpLimit.value))
function gpShowMore() { gpLimit.value += PICK_PAGE }
function gpToggle(t: string) {
  const i = gp.tbls.indexOf(t)
  if (i >= 0) gp.tbls.splice(i, 1)
  else gp.tbls.push(t)
}
/** 全选“当前筛选结果”（包含尚未展开显示的）；保留此前已勾选但被筛选隐藏的表。 */
function gpAll() {
  const set = new Set(gp.tbls)
  gpFiltered.value.forEach((t) => set.add(t))
  gp.tbls = [...set]
}
function gpNone() { gp.tbls = [] }
function addGrants(action: string) {
  if (!gp.conn_id || !gp.schema || !gp.tbls.length) return
  for (const tbl of gp.tbls) {
    const hit = grants.value.find((g) => g.conn_id === gp.conn_id && g.schema === gp.schema && g.tbl === tbl)
    if (hit) hit.action = action
    else grants.value.push({ conn_id: gp.conn_id, schema: gp.schema, tbl, action })
  }
  gp.tbls = []
}
function dropGrant(i: number) { grants.value.splice(i, 1) }

// 列脱敏：conn/schema/表/列/mask
const mp = reactive({ conn_id: 0, schema: '', tbl: '', column: '', mask: 'full' })
const mpSchemas = ref<string[]>([])
const mpTables = ref<string[]>([])
const mpColumns = ref<string[]>([])
const mpLoading = ref(false)
let mpSeq = 0

async function mpLoadSchemas() {
  const req = ++mpSeq
  mp.schema = ''
  mp.tbl = ''
  mp.column = ''
  mpSchemas.value = []
  mpTables.value = []
  mpColumns.value = []
  if (!mp.conn_id) { mpLoading.value = false; return }
  mpLoading.value = true
  try {
    const list = await api.conns.schemas(mp.conn_id)
    if (req !== mpSeq) return
    mpSchemas.value = list || []
    if (mpSchemas.value.length) {
      mp.schema = mpSchemas.value[0]
      await mpLoadTables()
    }
  } catch (e: any) {
    if (req !== mpSeq) return
    permsErr.value = errText(e)
    toastError(e, '读取 schema 失败')
  } finally {
    if (req === mpSeq) mpLoading.value = false
  }
}
async function mpLoadTables() {
  const req = ++mpSeq
  mp.tbl = ''
  mp.column = ''
  mpTables.value = []
  mpColumns.value = []
  if (!mp.conn_id || !mp.schema) { mpLoading.value = false; return }
  mpLoading.value = true
  try {
    const r = await api.conns.tables(mp.conn_id, mp.schema, '', 500)
    if (req !== mpSeq) return
    mpTables.value = (r.items || []).map((t: any) => t.tbl ?? t.name ?? String(t))
  } catch (e: any) {
    if (req !== mpSeq) return
    permsErr.value = errText(e)
    toastError(e, '读取表列表失败')
  } finally {
    if (req === mpSeq) mpLoading.value = false
  }
}
async function mpLoadColumns() {
  const req = ++mpSeq
  mp.column = ''
  mpColumns.value = []
  if (!mp.conn_id || !mp.schema || !mp.tbl) { mpLoading.value = false; return }
  mpLoading.value = true
  try {
    const cols = await api.conns.columns(mp.conn_id, mp.schema, mp.tbl)
    if (req !== mpSeq) return
    mpColumns.value = (cols || []).map((c: any) => c.column ?? c.name ?? String(c))
  } catch (e: any) {
    if (req !== mpSeq) return
    permsErr.value = errText(e)
    toastError(e, '读取列列表失败')
  } finally {
    if (req === mpSeq) mpLoading.value = false
  }
}
function addMask() {
  if (!mp.conn_id || !mp.schema || !mp.tbl || !mp.column) return
  const dup = masks.value.find((m) => m.conn_id === mp.conn_id && m.schema === mp.schema && m.tbl === mp.tbl && m.column === mp.column)
  if (dup) dup.mask = mp.mask
  else masks.value.push({ conn_id: mp.conn_id, schema: mp.schema, tbl: mp.tbl, column: mp.column, mask: mp.mask })
  mp.column = ''
}
function dropMask(i: number) { masks.value.splice(i, 1) }

async function savePerms() {
  if (!permUser.value || !permLoaded.value || permsSaving.value) return
  permsSaving.value = true
  permsErr.value = ''
  // 整体替换语义：以提交那一刻的清单指纹作为“已保存”基线，而不是 await 回来后的实时数组；
  // 保存期间编辑区已被 fieldset[disabled] 锁定、用户切换也被禁用，这里再加一层防御。
  const submittedUser = permUser.value
  const submittedFingerprint = permsFingerprint()
  try {
    const r = await api.perms.put(submittedUser, { tables: grants.value, masks: masks.value })
    if (permUser.value !== submittedUser) return
    permSnapshot.value = submittedFingerprint
    toast(`权限已保存：表授权 ${r.tables} 条，列脱敏 ${r.masks} 条`)
  } catch (e: any) {
    permsErr.value = errText(e)
    toastError(e, '保存权限失败')
  } finally {
    permsSaving.value = false
  }
}

// ───────────── 页面级离开保护（FE-10）：路由离开 / 浏览器刷新都确认 ─────────────
const settingsBusy = computed(() =>
  settingsSavingBusy({ permsSaving: permsSaving.value, ruleSaving: ruleSaving.value }),
)
const settingsDirty = computed(() =>
  settingsLeaveNeedsConfirm({ permDirty: permDirty.value, ruleDirty: ruleDirty.value }),
)

function settingsLeaveMessage(): string {
  const parts = settingsLeaveParts({ permDirty: permDirty.value, ruleDirty: ruleDirty.value })
  if (parts.length > 1) return '用户权限与告警规则都有尚未保存的修改，离开后会丢失。'
  if (parts.includes('perms')) return '当前用户的权限修改尚未保存；权限保存会整体替换该用户的配置。'
  return '告警规则还有尚未保存的修改。'
}

async function confirmLeaveSettings(): Promise<boolean> {
  if (!settingsDirty.value) return true
  return await confirmDialog({
    title: '离开设置页？',
    message: settingsLeaveMessage(),
    detail: '想保留修改，请点「留在此页」：切回对应分区即可继续编辑与保存。',
    confirmText: '放弃修改并离开',
    cancelText: '留在此页',
    danger: true,
  })
}

onBeforeRouteLeave(async () => {
  if (settingsBusy.value) {
    toast(permsSaving.value ? '权限正在保存，请稍候再离开' : '告警规则正在保存，请稍候再离开', 'info')
    return false
  }
  return await confirmLeaveSettings()
})

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (!shouldGuardBeforeUnload({ dirty: settingsDirty.value, busy: settingsBusy.value, hasLeaveAllowance: false })) return
  e.preventDefault()
  e.returnValue = ''
}

onMounted(() => {
  window.addEventListener('beforeunload', onBeforeUnload)
  // 只加载首屏可见的告警规则；备份 / 权限首次切换过去时才加载。
  void loadRules()
})
onBeforeUnmount(() => window.removeEventListener('beforeunload', onBeforeUnload))
</script>

<template>
  <div class="col settings-page">
    <div class="settings-bar">
      <div class="segmented" role="tablist" aria-label="设置分区" aria-orientation="horizontal">
        <button
          v-for="(t, i) in TAB_ITEMS"
          :id="tabBtnId(t.k)"
          :key="t.k"
          type="button"
          class="seg"
          :class="{ on: tab === t.k }"
          role="tab"
          :aria-selected="tab === t.k"
          :aria-controls="tabPanelId(t.k)"
          :tabindex="tab === t.k ? 0 : -1"
          @click="selectTab(t.k)"
          @keydown="onTabKey($event, i)"
        >
          {{ t.label }}
        </button>
      </div>
      <p class="small muted settings-note">告警规则、备份与用户权限分区管理。分区按需加载，切换分区不会丢失当前输入或已加载的数据。</p>
    </div>
    <!-- FE-10：权限脏标识横幅放在分区之外，切到告警规则 / 备份 Tab 时仍然可见。 -->
    <div v-if="permDirty" class="banner warn settings-dirty" role="status">
      <span class="dot" aria-hidden="true" />
      <span class="settings-dirty-text">用户权限有未保存的修改；切换分区不会丢失，离开本页前会先确认。</span>
      <button v-if="tab !== 'perms'" type="button" class="btn btn-sm" @click="selectTab('perms')">回到权限</button>
    </div>

    <!-- ============================ 告警规则 ============================ -->
    <section
      v-if="visited.rules"
      v-show="tab === 'rules'"
      :id="tabPanelId('rules')"
      class="card sect"
      role="tabpanel"
      :aria-labelledby="tabBtnId('rules')"
      :aria-busy="rulesBusy"
    >
      <header class="sect-head">
        <div class="sect-title-wrap">
          <h2 class="sect-title">告警规则</h2>
          <p class="small muted sect-desc">指标越过阈值并持续 for_secs 秒后触发；同一规则在 cooldown 秒内不重复通知。启用、停用或删除会立即生效。</p>
        </div>
        <div class="sect-actions">
          <button type="button" class="btn btn-sm" :disabled="rulesBusy" :aria-busy="rulesBusy" @click="loadRules()">{{ rulesBusy ? '刷新中…' : '刷新' }}</button>
          <button type="button" class="btn btn-sm btn-primary" @click="openRule()">新建规则</button>
        </div>
      </header>
      <div v-if="rulesErr" class="banner err sect-banner" role="alert">{{ rulesErr }}</div>

      <div v-if="rules.length" class="tblwrap">
        <table class="tbl rules-tbl">
          <colgroup>
            <col />
            <col style="width: 32%" />
            <col style="width: 15%" />
            <col style="width: 92px" />
            <col style="width: 144px" />
          </colgroup>
          <thead>
            <tr>
              <th>规则</th>
              <th>触发条件</th>
              <th>通知渠道</th>
              <th>状态</th>
              <th class="col-actions"><span class="sr-only">操作</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rules" :key="r.id">
              <td>
                <div class="rule-name">{{ r.name }}</div>
                <div v-if="r.message" class="small muted ellip rule-msg" :title="r.message">{{ r.message }}</div>
              </td>
              <td>
                <div class="small rule-cond"><span class="mono cond-val">{{ r.op === 'gt' ? '>' : '<' }} {{ r.threshold }}</span><span class="muted"> · {{ r.label || metricLabel(r.metric) }}</span></div>
                <div class="small muted">持续 {{ r.for_secs }}s · 冷却 {{ r.cooldown }}s</div>
              </td>
              <td class="small chan">{{ r.channels || '默认渠道' }}</td>
              <td>
                <button
                  type="button"
                  class="pill state-toggle"
                  :class="r.enabled ? 'ok' : 'idle'"
                  :disabled="ruleToggling !== 0"
                  :aria-busy="ruleToggling === r.id"
                  :aria-label="`${r.name}：${r.enabled ? '已启用，点击停用' : '已停用，点击启用'}`"
                  :title="r.enabled ? '点击停用' : '点击启用'"
                  @click="toggleRule(r)"
                >
                  <span class="dot" />{{ r.enabled ? '启用' : '停用' }}
                </button>
              </td>
              <td class="col-actions">
                <div class="row-actions">
                  <button type="button" class="btn btn-sm btn-ghost" @click="openRule(r)">编辑</button>
                  <button type="button" class="btn btn-sm btn-ghost act-del" @click="dropRule(r)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="settings-empty" role="status">
        {{
          rulesBusy
            ? '正在读取告警规则…'
            : rulesErr
              ? '告警规则暂时不可用，请检查服务状态后点「刷新」重试。'
              : '还没有告警规则。点「新建规则」添加第一条，例如：进程内存 > 800MB，持续 300 秒。'
        }}
      </div>
    </section>

    <!-- ============================== 备份 ============================== -->
    <section
      v-if="visited.backup"
      v-show="tab === 'backup'"
      :id="tabPanelId('backup')"
      class="card sect"
      role="tabpanel"
      :aria-labelledby="tabBtnId('backup')"
      :aria-busy="backupsBusy || backing"
    >
      <header class="sect-head">
        <div class="sect-title-wrap">
          <h2 class="sect-title">数据库备份</h2>
          <p class="small muted sect-desc">备份 = VACUUM INTO + integrity_check 校验，文件保存在服务端数据目录，大库可能需要几十秒。<b class="warn-text">删除备份不可恢复</b>，需要时只能重新执行备份。</p>
        </div>
        <div class="sect-actions">
          <button type="button" class="btn btn-sm" :disabled="backupsBusy || backing" :aria-busy="backupsBusy" @click="loadBackups()">{{ backupsBusy ? '刷新中…' : '刷新' }}</button>
          <button type="button" class="btn btn-sm btn-primary" :disabled="backing" :aria-busy="backing" title="大库可能需要几十秒" @click="backupNow()">{{ backing ? '备份中…' : '立即备份' }}</button>
        </div>
      </header>
      <div v-if="backupsErr" class="banner err sect-banner" role="alert">{{ backupsErr }}</div>

      <div v-if="backups.length" class="tblwrap">
        <table class="tbl backup-tbl">
          <colgroup>
            <col />
            <col style="width: 92px" />
            <col style="width: 150px" />
            <col style="width: 108px" />
            <col style="width: 140px" />
          </colgroup>
          <thead>
            <tr>
              <th>备份文件</th>
              <th class="num">大小</th>
              <th>备份时间</th>
              <th>完整性</th>
              <th class="col-actions"><span class="sr-only">操作</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in backups" :key="b.file">
              <td>
                <div class="mono small file-name">{{ b.file }}</div>
                <div class="small muted">触发方式：{{ b.trigger || '—' }}</div>
              </td>
              <td class="num mono small nowrap">{{ fmtBytes(b.bytes) }}</td>
              <td class="small muted tm">{{ fmtTs(b.at) }}</td>
              <td>
                <span class="pill" :class="integrityCls(b.integrity)"><span class="dot" />{{ b.integrity || 'unknown' }}</span>
              </td>
              <td class="col-actions">
                <div class="row-actions">
                  <button type="button" class="btn btn-sm btn-ghost" @click="downloadBackup(b)">下载</button>
                  <button type="button" class="btn btn-sm btn-ghost act-del" @click="dropBackup(b)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="settings-empty" role="status">
        {{
          backupsBusy
            ? '正在读取备份列表…'
            : backupsErr
              ? '备份列表暂时不可用，请检查服务状态后点「刷新」重试。'
              : '还没有备份。点「立即备份」生成第一份。'
        }}
      </div>
    </section>

    <!-- ============================ 用户与权限 ============================ -->
    <section
      v-if="visited.perms"
      v-show="tab === 'perms'"
      :id="tabPanelId('perms')"
      class="card sect"
      role="tabpanel"
      :aria-labelledby="tabBtnId('perms')"
      :aria-busy="permsBusy || permsBaseBusy"
    >
      <header class="sect-head">
        <div class="sect-title-wrap">
          <h2 class="sect-title">用户与权限</h2>
          <p class="small muted sect-desc">
            选择用户后编辑表级授权与列脱敏；「保存权限」会用当前清单整体替换该用户的配置。
            <span v-if="me?.all" class="tag role-tag">你当前是 {{ me.role }}（全量权限）</span>
            <span v-else-if="me?.role" class="tag role-tag">你的角色：{{ me.role }}</span>
          </p>
        </div>
        <div class="sect-actions perms-actions">
          <template v-if="authOffMode">
            <span class="tag" title="DATA2X_AUTH=off 时没有登录用户，无法配置用户级权限">本地模式 · 不可用</span>
          </template>
          <template v-else-if="permsBaseBusy && !permsBaseLoaded">
            <span class="small muted" role="status">正在加载用户与连接…</span>
          </template>
          <template v-else>
            <button v-if="usersFail || connsFail" type="button" class="btn btn-sm btn-ghost" :disabled="permsBaseBusy || permsBusy" :aria-busy="permsBaseBusy" @click="reloadPermsBase">{{ permsBaseBusy ? '加载中…' : '重试加载用户与连接' }}</button>
            <select v-if="users.length" :value="permUser" class="select user-pick" aria-label="选择用户" :disabled="permsBusy" @change="onUserPick">
              <option :value="0">选择用户…</option>
              <option v-if="permUser && !users.some(u => u.id === permUser)" :value="permUser">用户 #{{ permUser }}（不在当前列表）</option>
              <option v-for="u in users" :key="u.id" :value="u.id">{{ u.username }}（{{ u.role }}）</option>
            </select>
            <template v-else>
              <input :value="permUser || ''" class="input user-pick" type="number" min="1" step="1" inputmode="numeric" placeholder="用户 ID" aria-label="用户 ID" title="用户列表不可用，可直接填用户 ID" :disabled="permsBusy" @change="onManualUser" />
              <span v-if="usersFail" class="tag">用户列表不可用 · 手填 ID</span>
            </template>
            <button type="button" class="btn btn-sm btn-primary" :disabled="!permUser || !permLoaded || permsBusy" :aria-busy="permsSaving" @click="savePerms">{{ permsSaving ? '保存中…' : '保存权限' }}</button>
          </template>
        </div>
      </header>
      <div v-if="authOffMode" class="banner sect-banner" role="status">
        本地模式（AUTH=off）未启用用户与权限管理；开启 DATA2X_AUTH 并以管理员登录后可在此配置表级授权与列脱敏。
      </div>
      <div v-if="permsErr" class="banner err sect-banner" role="alert">{{ permsErr }}</div>

      <div v-if="permUser && permLoaded" class="perm-status">
        <span>正在编辑：<b>{{ permUserLabel }}</b></span>
        <span class="muted">表授权 {{ grants.length }} 条 · 列脱敏 {{ masks.length }} 条</span>
        <span v-if="permDirty" class="pill warn" role="status"><span class="dot" />有未保存的修改</span>
        <span v-else class="pill ok"><span class="dot" />与服务端一致</span>
      </div>

      <div v-if="!permUser" class="empty" role="status">
        <template v-if="authOffMode">
          <div class="empty-title">本地模式没有登录用户</div>
          <div class="small muted">此模式仅用于本机联调；用户级权限与列脱敏不可用。</div>
        </template>
        <template v-else-if="permsBaseBusy && !permsBaseLoaded">正在加载用户与连接…</template>
        <template v-else>先在上方选择一个用户，再配置表授权与列脱敏。</template>
      </div>
      <div v-else-if="permsLoading" class="empty" role="status">正在读取该用户的权限…</div>
      <div v-else-if="!permLoaded" class="empty">
        <div class="empty-title">读取该用户的权限配置失败</div>
        <div class="small muted">当前未显示可编辑的授权列表，避免误保存覆盖现有配置。</div>
        <button type="button" class="btn btn-sm" @click="pickUser()">重新读取</button>
      </div>

      <fieldset v-else class="plain-fieldset" :disabled="permsBusy">
        <div class="split2">
          <!-- 表授权 -->
          <div class="subpanel">
            <div class="sub-head">
              <h3 class="sub-title">表授权</h3>
              <p class="small muted sub-desc">从连接和 schema 中勾选表，批量加为只读（read）或读写（write）；已有授权可在下方逐条调整。</p>
            </div>
            <div class="pickbar">
              <select v-model.number="gp.conn_id" class="select" aria-label="表授权：连接" @change="gpLoadSchemas">
                <option :value="0">连接…</option>
                <option v-for="c in conns" :key="c.id" :value="c.id">{{ c.name }}</option>
              </select>
              <select v-model="gp.schema" class="select" aria-label="表授权：schema" @change="gpLoadTables">
                <option value="">schema…</option>
                <option v-for="s in gpSchemas" :key="s" :value="s">{{ s }}</option>
              </select>
              <input v-model="gpFilter" class="input" placeholder="过滤表名…" aria-label="过滤表名" />
            </div>
            <div v-if="connsFail" class="small hint-warn">
              连接列表暂时不可用，无法选择新表；已有授权仍可编辑和保存。
              <button type="button" class="btn btn-sm btn-ghost" :disabled="permsBaseBusy || permsBusy" @click="reloadPermsBase">重新加载连接</button>
            </div>
            <div class="pick-toolbar">
              <button type="button" class="btn btn-sm btn-ghost" :disabled="!gpFiltered.length" @click="gpAll">全选筛选结果</button>
              <button type="button" class="btn btn-sm btn-ghost" :disabled="!gp.tbls.length" @click="gpNone">清空已选</button>
              <span class="small muted" role="status">已选 {{ gp.tbls.length }} 张{{ gpFiltered.length ? ` · 筛选命中 ${gpFiltered.length} 张` : '' }}</span>
            </div>
            <div class="tblpick" :class="{ dim: gpLoading }">
              <div v-if="gpLoading && !gpTables.length" class="pick-empty small muted" role="status">加载中…</div>
              <template v-else>
                <label v-for="t in gpVisible" :key="t" class="opt" :title="t">
                  <input type="checkbox" :checked="gp.tbls.includes(t)" @change="gpToggle(t)" />
                  <span class="mono ellip">{{ t }}</span>
                </label>
                <div v-if="!gpFiltered.length" class="pick-empty small muted">
                  {{ gp.conn_id ? (gp.schema ? (gpFilter.trim() ? '没有匹配的表' : '当前 schema 下没有可用的表') : '先选择 schema') : '先选择连接和 schema' }}
                </div>
                <div v-else-if="gpFiltered.length > gpVisible.length" class="pick-more">
                  <span class="small muted">已显示 {{ gpVisible.length }} / {{ gpFiltered.length }} 张</span>
                  <button type="button" class="btn btn-sm btn-ghost" @click="gpShowMore">再显示 {{ Math.min(PICK_PAGE, gpFiltered.length - gpVisible.length) }} 张</button>
                </div>
              </template>
            </div>
            <div class="addbar">
              <button type="button" class="btn btn-sm" :disabled="!gp.tbls.length" @click="addGrants('read')">加为只读 read（{{ gp.tbls.length }}）</button>
              <button type="button" class="btn btn-sm" :disabled="!gp.tbls.length" @click="addGrants('write')">加为读写 write（{{ gp.tbls.length }}）</button>
            </div>
            <div class="inner-hint small muted">加入下方清单只是草稿；点右上角「保存权限」后才会写入服务端。</div>

            <div class="tblwrap inner-tblwrap">
              <table class="tbl inner-tbl">
                <thead>
                  <tr>
                    <th>已授权表</th>
                    <th style="width: 96px">动作</th>
                    <th style="width: 64px"><span class="sr-only">移除</span></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(g, i) in grants" :key="`${g.conn_id}/${g.schema}/${g.tbl}`">
                    <td class="mono small"><span class="path-text">{{ g.conn_id }} · {{ g.schema }}.{{ g.tbl }}</span></td>
                    <td>
                      <select v-model="g.action" class="select select-sm" aria-label="授权动作">
                        <option v-for="a in ACTIONS" :key="a" :value="a">{{ a }}</option>
                      </select>
                    </td>
                    <td class="num"><button type="button" class="btn btn-sm btn-ghost" @click="dropGrant(i)">移除</button></td>
                  </tr>
                  <tr v-if="!grants.length">
                    <td colspan="3" class="empty empty-sm">还没有表授权。在上方勾选表，再点「加为只读 / 读写」。</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <!-- 列脱敏 -->
          <div class="subpanel">
            <div class="sub-head">
              <h3 class="sub-title">列脱敏</h3>
              <p class="small muted sub-desc">按列配置脱敏方式；已脱敏列可在下方调整方式或移除。添加或修改后点右上角「保存权限」生效。</p>
            </div>
            <div class="pickbar maskbar">
              <select v-model.number="mp.conn_id" class="select" aria-label="列脱敏：连接" @change="mpLoadSchemas">
                <option :value="0">连接…</option>
                <option v-for="c in conns" :key="c.id" :value="c.id">{{ c.name }}</option>
              </select>
              <select v-model="mp.schema" class="select" aria-label="列脱敏：schema" @change="mpLoadTables">
                <option value="">schema…</option>
                <option v-for="s in mpSchemas" :key="s" :value="s">{{ s }}</option>
              </select>
              <select v-model="mp.tbl" class="select" aria-label="列脱敏：表" @change="mpLoadColumns">
                <option value="">表…</option>
                <option v-for="t in mpTables" :key="t" :value="t">{{ t }}</option>
              </select>
              <select v-model="mp.column" class="select" aria-label="列脱敏：列">
                <option value="">列…</option>
                <option v-for="c in mpColumns" :key="c" :value="c">{{ c }}</option>
              </select>
              <select v-model="mp.mask" class="select narrow" aria-label="列脱敏：脱敏方式">
                <option v-for="k in MASK_KINDS" :key="k" :value="k">{{ k }}</option>
              </select>
              <button type="button" class="btn btn-sm" :disabled="!mp.column || !mp.tbl" @click="addMask">添加</button>
            </div>
            <div v-if="mpLoading" class="small muted pick-hint" role="status">正在加载可选项…</div>
            <div v-if="connsFail" class="small hint-warn">连接列表暂时不可用，无法选择新的脱敏列；已有脱敏仍可编辑和保存。</div>
            <div class="inner-hint small muted">full = 整体遮掉；phone / id / amount = 保留结构局部遮；hash = 稳定哈希替换。</div>

            <div class="tblwrap inner-tblwrap">
              <table class="tbl inner-tbl">
                <thead>
                  <tr>
                    <th>已脱敏列</th>
                    <th style="width: 92px">方式</th>
                    <th style="width: 64px"><span class="sr-only">移除</span></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(m, i) in masks" :key="`${m.conn_id}/${m.schema}/${m.tbl}/${m.column}`">
                    <td class="mono small"><span class="path-text">{{ m.conn_id }} · {{ m.schema }}.{{ m.tbl }}.{{ m.column }}</span></td>
                    <td>
                      <select v-model="m.mask" class="select select-sm" aria-label="脱敏方式">
                        <option v-for="k in MASK_KINDS" :key="k" :value="k">{{ k }}</option>
                      </select>
                    </td>
                    <td class="num"><button type="button" class="btn btn-sm btn-ghost" @click="dropMask(i)">移除</button></td>
                  </tr>
                  <tr v-if="!masks.length">
                    <td colspan="3" class="empty empty-sm">还没有列脱敏。在上方选好连接、表、列与方式后点「添加」。</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </fieldset>
    </section>

    <!-- 规则弹窗：chrome 玻璃壳 + 内部 surface 表单（沿用全局 v-sheet：焦点捕获 / Esc / 焦点归还） -->
    <div v-if="ruleDlg.open" class="overlay" v-sheet="requestCloseRule" @click.self="requestCloseRule">
      <div class="sheet">
        <div class="sheet-head">
          <div>
            <h2>{{ ruleDlg.editId ? '编辑告警规则' : '新建告警规则' }}</h2>
            <p class="sub">指标持续越过阈值 for_secs 秒才触发；cooldown 内不重复发送。</p>
          </div>
        </div>
        <div class="sheet-body">
          <div v-if="ruleErr" ref="ruleErrEl" class="field-err rule-err" role="alert" tabindex="-1">{{ ruleErr }}</div>
          <fieldset class="plain-fieldset" :disabled="ruleSaving">
          <div class="grid2">
            <label class="field"><span>规则名称</span>
              <input v-model="ruleForm.name" class="input" placeholder="例如 进程内存过高" />
            </label>
            <label class="field"><span>指标</span>
              <select v-model="ruleForm.metric" class="select">
                <option v-for="m in METRICS" :key="m.v" :value="m.v">{{ m.label }}（{{ m.v }}）</option>
              </select>
            </label>
            <label class="field"><span>条件</span>
              <div class="row" style="gap: 8px">
                <select v-model="ruleForm.op" class="select" style="width: 96px" aria-label="比较符">
                  <option value="gt">大于 &gt;</option>
                  <option value="lt">小于 &lt;</option>
                </select>
                <input v-model.number="ruleForm.threshold" class="input mono" type="number" step="any" aria-label="阈值" />
              </div>
            </label>
            <label class="field"><span>持续秒数 for_secs</span>
              <input v-model.number="ruleForm.for_secs" class="input mono" type="number" min="0" step="30" />
            </label>
            <label class="field"><span>冷却秒数 cooldown</span>
              <input v-model.number="ruleForm.cooldown" class="input mono" type="number" min="0" step="60" />
            </label>
            <label class="field"><span>通知渠道（逗号分隔，空=默认）</span>
              <input v-model="ruleForm.channels" class="input mono" placeholder="wecom,email" />
            </label>
          </div>
          <label class="field" style="margin-top: 10px"><span>告警文案</span>
            <textarea v-model="ruleForm.message" class="textarea" rows="2" placeholder="例如：服务进程内存 {value}MB 超过阈值 {threshold}MB" />
          </label>
          <label class="sw" style="margin-top: 10px">
            <input v-model="ruleForm.enabled" type="checkbox" />
            <span>创建后立即启用</span>
          </label>
          </fieldset>
        </div>
        <div class="sheet-foot">
          <button type="button" class="btn" :disabled="ruleClosingBlocked()" @click="requestCloseRule">取消</button>
          <button type="button" class="btn btn-primary" :disabled="ruleSaving" :aria-busy="ruleSaving" @click="saveRule">{{ ruleSaving ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-page { gap: 12px; }
.settings-bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px;
  padding: 2px 2px 0;
}
.settings-note { margin: 0; flex: 1 1 260px; min-width: 0; line-height: 1.55; }

.banner {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 12px;
  border-radius: var(--r-md);
  background: rgba(82, 111, 93, .07);
  border: 1px solid rgba(82, 111, 93, .16);
  color: var(--ink-2);
}
.banner.err { background: rgba(163, 36, 58, .07); border-color: rgba(163, 36, 58, .22); color: var(--err-ink, #a3243a); }
.banner.warn { background: rgba(184, 117, 0, .10); border-color: rgba(184, 117, 0, .22); color: var(--warn-ink, #7d5100); }
.settings-dirty { margin: 0; padding: 8px 12px; line-height: 1.55; }
.settings-dirty .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
.settings-dirty-text { flex: 1 1 220px; min-width: 0; }
.sect-banner { margin: 10px 14px 0; line-height: 1.55; }

/* 内容卡：沿用全局 .card（surface 实色渐变），这里只负责去掉卡片内边距并管理内部结构。
   不设 overflow:hidden，避免裁掉键盘焦点环；表格只在自身 .tblwrap 内横向滚动。 */
.sect { padding: 0 0 6px; }
.sect-head {
  display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap;
  gap: 10px 16px;
  padding: 16px 16px 13px;
  border-bottom: 1px solid var(--line);
}
.sect-title-wrap { flex: 1 1 340px; min-width: 0; }
.sect-title { margin: 0 0 4px; font-size: var(--fs-lg); letter-spacing: -.01em; }
.sect-desc { margin: 0; line-height: 1.55; }
.role-tag { margin-left: 3px; vertical-align: 1px; }
.sect-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 0 1 auto; }
.perms-actions { justify-content: flex-end; }
.user-pick { width: 210px; max-width: 100%; }

/* 表格：全局 .tbl th 是 sticky（给普通整页表格用）；这里的表在卡片内、上方有标题栏，
   必须 static，否则滚动时表头会钻到浮动的 topbar 下方。滚动的只有 .tblwrap 的横向方向。 */
.tblwrap { position: relative; overflow-x: auto; overscroll-behavior-x: contain; -webkit-overflow-scrolling: touch; }
.tbl th { position: static; }
.tbl td { padding-top: 9px; padding-bottom: 9px; vertical-align: middle; }
.tbl td.empty { display: table-cell; padding: 34px 16px; height: auto; color: var(--muted); text-align: center; }
/* 空态不放进带 min-width 的宽表：否则 390 下提示会被 820px 表宽带出屏幕，只剩半句。 */
.settings-empty {
  padding: 34px 16px;
  color: var(--muted);
  text-align: center;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.rules-tbl { min-width: 820px; table-layout: fixed; }
.rules-tbl th:nth-child(4) { padding-left: 10px; padding-right: 10px; }
.backup-tbl { min-width: 680px; table-layout: fixed; }
.col-actions { text-align: right; }
.row-actions { display: flex; align-items: center; justify-content: flex-end; gap: 2px; white-space: nowrap; }
.row-actions .btn-sm { padding-left: 9px; padding-right: 9px; }
.rule-name { font-weight: 540; overflow-wrap: anywhere; }
.rule-msg { max-width: 100%; margin-top: 2px; }
.rule-cond { overflow-wrap: anywhere; }
.cond-val { font-weight: 600; color: var(--ink-2); white-space: nowrap; }
.chan { overflow-wrap: anywhere; }
.file-name { overflow-wrap: anywhere; line-height: 1.45; }
.tm { font-variant-numeric: tabular-nums; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.act-del { color: var(--err-ink, #a3243a); }
.act-del:hover { color: var(--err-ink, #a3243a); background: rgba(163, 36, 58, .08); }
.act-del:active { background: rgba(163, 36, 58, .14); }
.warn-text { color: var(--warn-ink, #7d5100); font-weight: 560; }

/* 状态 pill 作为按钮：保留 pill 的颜色与胶囊形状，补齐四态 */
.state-toggle {
  border: 0; cursor: pointer; height: 26px; padding: 0 11px;
  font: inherit; font-size: var(--fs-xs);
  transition: transform .14s ease, box-shadow .14s ease, filter .14s ease;
}
.state-toggle:hover:not(:disabled) { filter: brightness(.97); box-shadow: 0 1px 4px rgba(15, 23, 42, .14); }
.state-toggle:active:not(:disabled) { transform: scale(.96); filter: brightness(.92); box-shadow: inset 0 1px 3px rgba(15, 23, 42, .2); }
.state-toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.state-toggle:disabled { cursor: progress; opacity: .62; }

.empty-title { font-weight: 560; color: var(--ink-2); font-size: var(--fs-base); }
.empty-sm { padding: 18px 10px; }
.plain-fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }

/* 权限：状态条 + 两列内嵌面板（实色 surface-2，不是玻璃，也没有内部滚动容器） */
.perm-status {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px;
  padding: 10px 16px 0;
}
.perm-status b { color: var(--ink); font-weight: 600; }
.split2 {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px;
  padding: 14px 16px 16px;
}
.subpanel {
  min-width: 0;
  padding: 14px;
  border-radius: var(--r-md);
  background: var(--surface-2, #f7f9fd);
  border: 1px solid var(--line);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .8);
}
.sub-head { margin-bottom: 10px; }
.sub-title { margin: 0 0 3px; font-size: var(--fs-base); font-weight: 620; color: var(--ink); letter-spacing: -.005em; }
.sub-desc { margin: 0; line-height: 1.55; }

.pickbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.pickbar .select,
.pickbar .input { flex: 1 1 128px; width: auto; min-width: 108px; }
.maskbar .select { flex: 1 1 104px; min-width: 100px; }
.maskbar .select.narrow { flex: 0 1 96px; min-width: 84px; }
.hint-warn { margin-top: 8px; line-height: 1.55; color: var(--warn-ink, #7d5100); }
.hint-warn .btn { margin-left: 4px; }
.pick-hint { margin-top: 6px; }
.pick-toolbar,
.addbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin-top: 8px; }
.pick-toolbar .btn-sm,
.addbar .btn-sm { padding-left: 10px; padding-right: 10px; }
.inner-hint { margin-top: 6px; line-height: 1.55; }

/* 表选择：网格平铺 + 分页展开，替代原来的 max-height:240px;overflow:auto 嵌套滚动 */
.tblpick {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 2px 4px;
  margin-top: 8px;
  padding: 5px;
  border-radius: var(--r-sm);
  background: #fff;
  border: 1px solid var(--line);
  box-shadow: inset 0 1px 2px rgba(30, 50, 90, .05);
}
.tblpick.dim { opacity: .6; }
.opt {
  display: flex; align-items: center; gap: 8px;
  min-width: 0;
  padding: 6px 8px; border-radius: 8px;
  font-size: var(--fs-sm); cursor: pointer;
  transition: background .12s ease, color .12s ease;
}
.opt:hover { background: var(--hover, rgba(15, 23, 42, .05)); }
.opt input {
  flex: 0 0 auto; width: 15px; height: 15px; margin: 0;
  accent-color: var(--accent); cursor: pointer;
}
.opt input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.opt:has(input:checked) { color: var(--accent); background: var(--accent-soft, rgba(82, 111, 93, .1)); }
.opt .ellip { flex: 1 1 auto; min-width: 0; }
.pick-empty { grid-column: 1 / -1; padding: 10px 8px; line-height: 1.5; }
.pick-more {
  grid-column: 1 / -1;
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
  margin-top: 2px; padding: 5px 4px 2px;
  border-top: 1px solid var(--line-soft);
}
.pick-more .btn-sm { padding-left: 10px; padding-right: 10px; }

.inner-tblwrap { margin-top: 10px; }
.inner-tbl { margin-top: 0; }
.inner-tbl th {
  height: 32px; padding: 0 10px;
  font-size: var(--fs-xs); background: rgba(15, 23, 42, .035);
  border-bottom: 1px solid var(--line);
}
.inner-tbl td { height: auto; padding: 7px 10px; font-size: var(--fs-sm); }
.inner-tbl td.empty { padding: 16px 10px; }
.inner-tbl .btn-sm { height: 28px; padding-left: 9px; padding-right: 9px; }
.select-sm { width: auto; height: 30px; padding: 3px 8px; font-size: var(--fs-sm); }
.path-text { overflow-wrap: anywhere; word-break: break-word; }

/* 规则弹窗表单 */
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.sw { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); color: var(--ink-2); cursor: pointer; }
.sw input { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; }
.sw input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.sub { margin: 4px 0 0; color: var(--muted); font-size: var(--fs-sm); }
.rule-err { margin: 0 0 10px; padding: 8px 10px; border-radius: var(--r-sm, 10px); background: rgba(163, 36, 58, .07); border: 1px solid rgba(163, 36, 58, .2); }
.rule-err:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

@media (max-width: 860px) {
  .split2 { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 640px) {
  .settings-note { flex-basis: 100%; }
  .sect-head { padding: 14px 12px 12px; }
  .sect-actions { width: 100%; }
  .perms-actions .user-pick { flex: 1 1 150px; width: auto; min-width: 0; }
  .sect-banner { margin: 10px 12px 0; }
  .perm-status { padding: 10px 12px 0; }
  .split2 { padding: 12px; gap: 12px; }
  .subpanel { padding: 12px; }
  .grid2 { grid-template-columns: 1fr; }
}
@media (pointer: coarse), (max-width: 640px) {
  /* 表格内联/行内控件有 scoped 的 26–30px；触屏下全部抬到 44px。 */
  .state-toggle { height: 44px; padding: 0 14px; }
  .inner-tbl .btn-sm { height: 44px; }
  .select-sm { height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
}
</style>
