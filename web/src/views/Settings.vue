<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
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
// v0.9.0 设置：三个分区
//  1) 告警规则（stats/rules CRUD）
//  2) 备份（system/backup*）
//  3) 权限（perms 表级授权 + 列脱敏；用户来自 /api/users，表列来自 connections 浏览接口）
// 页面按分段控件切换，每块内容都是 surface（不透明），弹层是 chrome 玻璃 —— 不套玻璃。
// ---------------------------------------------------------------------------

type Tab = 'rules' | 'backup' | 'perms'
const tab = ref<Tab>('rules')
const TAB_ITEMS: { k: Tab; label: string }[] = [
  { k: 'rules', label: '告警规则' },
  { k: 'backup', label: '备份' },
  { k: 'perms', label: '权限' },
]

const err = ref('')
const flash = ref('')
function say(msg: string) { flash.value = msg; window.setTimeout(() => { if (flash.value === msg) flash.value = '' }, 4000) }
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

const conns = ref<Connection[]>([])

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

async function loadRules() {
  rulesBusy.value = true
  rulesErr.value = ''
  try {
    rules.value = await api.stats.rules()
  } catch (e: any) {
    rulesErr.value = errText(e)
    rules.value = []
  } finally {
    rulesBusy.value = false
  }
}

const ruleDlg = reactive({ open: false, editId: 0 })
const ruleForm = ref<AlertRule>(blankRule())
const ruleErr = ref('')
const ruleSaving = ref(false)

function blankRule(): AlertRule {
  return { name: '', metric: 'proc.rss_mb', op: 'gt', threshold: 0, for_secs: 300, cooldown: 900, channels: '', message: '', enabled: true }
}
function openRule(r?: AlertRule) {
  ruleErr.value = ''
  ruleDlg.editId = r?.id ?? 0
  ruleForm.value = r ? { ...r } : blankRule()
  ruleDlg.open = true
}
async function saveRule() {
  const f = ruleForm.value
  if (!f.name.trim()) { ruleErr.value = '规则名称不能为空'; return }
  if (!Number.isFinite(Number(f.threshold))) { ruleErr.value = '阈值必须是数字'; return }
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
    if (ruleDlg.editId) await api.stats.updateRule(ruleDlg.editId, body)
    else await api.stats.createRule(body)
    ruleDlg.open = false
    say(ruleDlg.editId ? '规则已更新' : '规则已创建')
    await loadRules()
  } catch (e: any) {
    ruleErr.value = errText(e)
  } finally {
    ruleSaving.value = false
  }
}
async function toggleRule(r: AlertRule) {
  if (!r.id) return
  try {
    await api.stats.updateRule(r.id, { ...r, enabled: !r.enabled })
    await loadRules()
  } catch (e: any) { say(errText(e)) }
}
async function dropRule(r: AlertRule) {
  if (!r.id) return
  if (!window.confirm(`删除告警规则「${r.name}」？`)) return
  try {
    await api.stats.removeRule(r.id)
    say('规则已删除')
    await loadRules()
  } catch (e: any) { say(errText(e)) }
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
    backups.value = []
  } finally {
    backupsBusy.value = false
  }
}
async function backupNow() {
  backing.value = true
  backupsErr.value = ''
  try {
    const r = await api.system.backup()
    say(`备份完成：${r.file || '—'}（${fmtBytes(r.bytes)}，integrity=${r.integrity || '—'}）`)
    await loadBackups()
  } catch (e: any) {
    backupsErr.value = errText(e)
  } finally {
    backing.value = false
  }
}
async function dropBackup(b: BackupItem) {
  if (!window.confirm(`删除备份「${b.file}」？此操作不可恢复。`)) return
  try {
    await api.system.removeBackup(b.file)
    say('备份已删除')
    await loadBackups()
  } catch (e: any) { say(errText(e)) }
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
const permsBusy = ref(false)
const permsErr = ref('')
const grants = ref<PermTableGrant[]>([])
const masks = ref<PermMaskGrant[]>([])

const ACTIONS = ['read', 'write']
const MASK_KINDS = ['full', 'phone', 'id', 'amount', 'hash']

// 表授权：conn/schema/表勾选
const gp = reactive({ conn_id: 0, schema: '', tbls: [] as string[] })
const gpSchemas = ref<string[]>([])
const gpTables = ref<string[]>([])
const gpLoading = ref(false)
const gpFilter = ref('')

async function loadUsers() {
  try {
    users.value = await api.users.list()
    usersFail.value = false
  } catch {
    users.value = []
    usersFail.value = true
  }
  try {
    const m: any = await api.perms.me()
    me.value = { role: m?.role || '', all: !!m?.all }
  } catch { me.value = null }
}
/** /api/users 缺席时的兜底：手填 ID 后照常拉该用户的授权 */
function onManualUser(e: Event) {
  const v = Number((e.target as HTMLInputElement).value)
  permUser.value = Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
  pickUser()
}
async function pickUser() {
  permsErr.value = ''
  grants.value = []
  masks.value = []
  if (!permUser.value) return
  permsBusy.value = true
  try {
    const p = await api.perms.get(permUser.value)
    grants.value = p.tables || []
    masks.value = p.masks || []
  } catch (e: any) {
    permsErr.value = errText(e)
  } finally {
    permsBusy.value = false
  }
}
async function gpLoadSchemas() {
  gp.schema = ''
  gp.tbls = []
  gpSchemas.value = []
  gpTables.value = []
  const c = gp.conn_id
  if (!c) return
  gpLoading.value = true
  try {
    gpSchemas.value = await api.conns.schemas(c)
    if (gpSchemas.value.length) {
      gp.schema = gpSchemas.value[0]
      await gpLoadTables()
    }
  } catch (e: any) { permsErr.value = errText(e) } finally { gpLoading.value = false }
}
async function gpLoadTables() {
  gp.tbls = []
  gpTables.value = []
  if (!gp.conn_id || !gp.schema) return
  gpLoading.value = true
  try {
    const r = await api.conns.tables(gp.conn_id, gp.schema, '', 500)
    gpTables.value = (r.items || []).map((t: any) => t.tbl ?? t.name ?? String(t))
  } catch (e: any) { permsErr.value = errText(e) } finally { gpLoading.value = false }
}
const gpFiltered = computed(() => gpFilter.value ? gpTables.value.filter((t) => t.toLowerCase().includes(gpFilter.value.toLowerCase())) : gpTables.value)
function gpToggle(t: string) {
  const i = gp.tbls.indexOf(t)
  if (i >= 0) gp.tbls.splice(i, 1)
  else gp.tbls.push(t)
}
function gpAll() { gp.tbls = [...gpFiltered.value] }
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

async function mpLoadSchemas() {
  mp.schema = ''; mp.tbl = ''; mp.column = ''
  mpSchemas.value = []; mpTables.value = []; mpColumns.value = []
  if (!mp.conn_id) return
  mpLoading.value = true
  try {
    mpSchemas.value = await api.conns.schemas(mp.conn_id)
    if (mpSchemas.value.length) { mp.schema = mpSchemas.value[0]; await mpLoadTables() }
  } catch (e: any) { permsErr.value = errText(e) } finally { mpLoading.value = false }
}
async function mpLoadTables() {
  mp.tbl = ''; mp.column = ''
  mpTables.value = []; mpColumns.value = []
  if (!mp.conn_id || !mp.schema) return
  mpLoading.value = true
  try {
    const r = await api.conns.tables(mp.conn_id, mp.schema, '', 500)
    mpTables.value = (r.items || []).map((t: any) => t.tbl ?? t.name ?? String(t))
  } catch (e: any) { permsErr.value = errText(e) } finally { mpLoading.value = false }
}
async function mpLoadColumns() {
  mp.column = ''; mpColumns.value = []
  if (!mp.conn_id || !mp.schema || !mp.tbl) return
  mpLoading.value = true
  try {
    const cols = await api.conns.columns(mp.conn_id, mp.schema, mp.tbl)
    mpColumns.value = (cols || []).map((c: any) => c.column ?? c.name ?? String(c))
  } catch (e: any) { permsErr.value = errText(e) } finally { mpLoading.value = false }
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
  if (!permUser.value) return
  permsBusy.value = true
  permsErr.value = ''
  try {
    const r = await api.perms.put(permUser.value, { tables: grants.value, masks: masks.value })
    say(`权限已保存：表授权 ${r.tables} 条，列脱敏 ${r.masks} 条`)
  } catch (e: any) {
    permsErr.value = errText(e)
  } finally {
    permsBusy.value = false
  }
}
const permUserLabel = computed(() => users.value.find((u) => u.id === permUser.value)?.username || '—')

onMounted(async () => {
  try { conns.value = await api.conns.list() } catch { conns.value = [] }
  await Promise.all([loadRules(), loadBackups(), loadUsers()])
})
</script>

<template>
  <div class="view">
    <div class="row wrap" style="gap: 10px; margin-bottom: 14px; align-items: flex-end">
      <div class="grow">
        <h1 style="margin: 0">设置</h1>
        <div class="small muted" style="margin-top: 4px">告警规则、数据库备份、行列级权限。所有改动立即生效。</div>
      </div>
      <div class="segmented" role="tablist" aria-label="设置分区">
        <button v-for="t in TAB_ITEMS" :key="t.k" class="seg" :class="{ on: tab === t.k }" role="tab"
          :aria-selected="tab === t.k" @click="tab = t.k">{{ t.label }}</button>
      </div>
    </div>

    <div v-if="flash" class="banner small">{{ flash }}</div>

    <!-- ============================ 告警规则 ============================ -->
    <section v-if="tab === 'rules'" class="card sect">
      <div class="sect-head">
        <div>
          <h2 class="sect-title">告警规则</h2>
          <div class="small muted">指标越过阈值并持续 for_secs 秒后触发；同一规则 cooldown 秒内不重复通知。</div>
        </div>
        <div class="row" style="gap: 8px">
          <button class="btn btn-sm" :disabled="rulesBusy" @click="loadRules">{{ rulesBusy ? '刷新中…' : '刷新' }}</button>
          <button class="btn btn-sm btn-primary" @click="openRule()">新建规则</button>
        </div>
      </div>
      <div v-if="rulesErr" class="banner err small" style="margin: 0 14px 10px">{{ rulesErr }}</div>
      <table class="tbl">
        <thead>
          <tr>
            <th>规则</th>
            <th>指标</th>
            <th>条件</th>
            <th class="num">持续</th>
            <th class="num">冷却</th>
            <th>渠道</th>
            <th>状态</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in rules" :key="r.id">
            <td>
              <div style="font-weight: 540">{{ r.name }}</div>
              <div v-if="r.message" class="small muted ellip" :title="r.message">{{ r.message }}</div>
            </td>
            <td class="small" :title="r.metric">{{ r.label || metricLabel(r.metric) }}</td>
            <td class="mono small">{{ r.op === 'gt' ? '>' : '<' }} {{ r.threshold }}</td>
            <td class="num mono small">{{ r.for_secs }}s</td>
            <td class="num mono small">{{ r.cooldown }}s</td>
            <td class="small">{{ r.channels || '—' }}</td>
            <td>
              <button class="pill" :class="r.enabled ? 'ok' : 'idle'" style="border: 0; cursor: pointer"
                :title="r.enabled ? '点击停用' : '点击启用'" @click="toggleRule(r)">
                <span class="dot" />{{ r.enabled ? '启用' : '停用' }}
              </button>
            </td>
            <td class="num" style="white-space: nowrap">
              <button class="btn btn-sm btn-ghost" @click="openRule(r)">编辑</button>
              <button class="btn btn-sm btn-ghost" style="color: var(--err-ink, #c0362c)" @click="dropRule(r)">删除</button>
            </td>
          </tr>
          <tr v-if="!rules.length">
            <td colspan="8" class="empty">
              {{ rulesErr ? '规则接口还没就绪，先看到的是空列表。' : '还没有告警规则。点「新建规则」加第一条（例如 proc.rss_mb > 800 持续 300s）。' }}
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- ============================== 备份 ============================== -->
    <section v-if="tab === 'backup'" class="card sect">
      <div class="sect-head">
        <div>
          <h2 class="sect-title">数据库备份</h2>
          <div class="small muted">备份 = VACUUM INTO + integrity_check 校验，落在服务端数据目录；删除不可恢复。</div>
        </div>
        <div class="row" style="gap: 8px">
          <button class="btn btn-sm" :disabled="backupsBusy" @click="loadBackups">{{ backupsBusy ? '刷新中…' : '刷新' }}</button>
          <button class="btn btn-sm btn-primary" :disabled="backing" @click="backupNow">{{ backing ? '备份中…（大库可能要几十秒）' : '立即备份' }}</button>
        </div>
      </div>
      <div v-if="backupsErr" class="banner err small" style="margin: 0 14px 10px">{{ backupsErr }}</div>
      <table class="tbl">
        <thead>
          <tr>
            <th>文件</th>
            <th class="num">大小</th>
            <th>时间</th>
            <th>完整性</th>
            <th>触发方式</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="b in backups" :key="b.file">
            <td class="mono small">{{ b.file }}</td>
            <td class="num mono small">{{ fmtBytes(b.bytes) }}</td>
            <td class="small muted">{{ fmtTs(b.at) }}</td>
            <td><span class="pill" :class="integrityCls(b.integrity)"><span class="dot" />{{ b.integrity || 'unknown' }}</span></td>
            <td class="small">{{ b.trigger || '—' }}</td>
            <td class="num" style="white-space: nowrap">
              <button class="btn btn-sm btn-ghost" @click="downloadBackup(b)">下载</button>
              <button class="btn btn-sm btn-ghost" style="color: var(--err-ink, #c0362c)" @click="dropBackup(b)">删除</button>
            </td>
          </tr>
          <tr v-if="!backups.length">
            <td colspan="6" class="empty">{{ backupsErr ? '备份接口还没就绪。' : '还没有备份。点「立即备份」生成第一份。' }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- ============================== 权限 ============================== -->
    <div v-if="tab === 'perms'" class="perms">
      <section class="card sect">
        <div class="sect-head">
          <div>
            <h2 class="sect-title">行列权限</h2>
            <div class="small muted">
              选择用户后编辑表级授权与列脱敏，保存时整体替换该用户当前配置。
              <span v-if="me?.all" class="tag" style="margin-left: 6px">你当前是 {{ me?.role }}（全量权限）</span>
              <span v-else-if="me?.role" class="tag" style="margin-left: 6px">你的角色：{{ me.role }}</span>
            </div>
          </div>
          <div class="row" style="gap: 8px; align-items: center">
            <select
              v-if="users.length"
              v-model.number="permUser"
              class="select"
              style="width: 190px"
              aria-label="选择用户"
              @change="pickUser"
            >
              <option :value="0">选择用户…</option>
              <option v-for="u in users" :key="u.id" :value="u.id">{{ u.username }}（{{ u.role }}）</option>
            </select>
            <template v-else>
              <input
                :value="permUser || ''"
                class="input"
                type="number"
                min="1"
                placeholder="用户 ID"
                style="width: 132px"
                aria-label="用户 ID"
                title="用户列表接口不可用，直接填用户 ID"
                @change="onManualUser"
              />
              <span v-if="usersFail" class="tag">用户列表不可用 · 手填 ID</span>
            </template>
            <button class="btn btn-sm btn-primary" :disabled="!permUser || permsBusy" @click="savePerms">
              {{ permsBusy ? '处理中…' : '保存权限' }}
            </button>
          </div>
        </div>
        <div v-if="permsErr" class="banner err small" style="margin: 0 14px 10px">{{ permsErr }}</div>
        <div v-if="!permUser" class="empty">先在上方选择一个用户。</div>
        <template v-else>
          <div class="split2">
            <!-- 表授权编辑 -->
            <div class="panel inner">
              <div class="inner-title">表授权 · 勾选表后加为 read / write</div>
              <div class="row wrap" style="gap: 8px">
                <select v-model.number="gp.conn_id" class="select" style="width: 170px" aria-label="连接" @change="gpLoadSchemas">
                  <option :value="0">连接…</option>
                  <option v-for="c in conns" :key="c.id" :value="c.id">{{ c.name }}</option>
                </select>
                <select v-model="gp.schema" class="select" style="width: 150px" aria-label="schema" @change="gpLoadTables">
                  <option value="">schema…</option>
                  <option v-for="s in gpSchemas" :key="s" :value="s">{{ s }}</option>
                </select>
                <input v-model="gpFilter" class="input" style="width: 150px" placeholder="过滤表名…" aria-label="过滤表名" />
                <button class="btn btn-sm btn-ghost" @click="gpAll">全选</button>
                <button class="btn btn-sm btn-ghost" @click="gpNone">清空</button>
              </div>
              <div class="tblpick" :class="{ dim: gpLoading }">
                <label v-for="t in gpFiltered" :key="t" class="opt">
                  <input type="checkbox" :checked="gp.tbls.includes(t)" @change="gpToggle(t)" />
                  <span class="mono ellip">{{ t }}</span>
                </label>
                <div v-if="!gpFiltered.length" class="small muted" style="padding: 10px">
                  {{ gp.conn_id ? (gpLoading ? '加载表…' : '没有匹配的表') : '先选连接和 schema' }}
                </div>
              </div>
              <div class="row" style="gap: 8px; margin-top: 8px">
                <button class="btn btn-sm" :disabled="!gp.tbls.length" @click="addGrants('read')">加为只读（{{ gp.tbls.length }}）</button>
                <button class="btn btn-sm" :disabled="!gp.tbls.length" @click="addGrants('write')">加为读写（{{ gp.tbls.length }}）</button>
              </div>
              <table class="tbl" style="margin-top: 10px">
                <thead><tr><th>表</th><th style="width: 110px">动作</th><th /></tr></thead>
                <tbody>
                  <tr v-for="(g, i) in grants" :key="`${g.conn_id}/${g.schema}/${g.tbl}`">
                    <td class="mono small">{{ g.conn_id }} · {{ g.schema }}.{{ g.tbl }}</td>
                    <td>
                      <select v-model="g.action" class="select" style="width: 92px" aria-label="动作">
                        <option v-for="a in ACTIONS" :key="a" :value="a">{{ a }}</option>
                      </select>
                    </td>
                    <td class="num"><button class="btn btn-sm btn-ghost" @click="dropGrant(i)">移除</button></td>
                  </tr>
                  <tr v-if="!grants.length"><td colspan="3" class="empty">还没有表授权。</td></tr>
                </tbody>
              </table>
            </div>

            <!-- 列脱敏编辑 -->
            <div class="panel inner">
              <div class="inner-title">列脱敏 · 指定列的 mask 方式</div>
              <div class="row wrap" style="gap: 8px">
                <select v-model.number="mp.conn_id" class="select" style="width: 150px" aria-label="连接" @change="mpLoadSchemas">
                  <option :value="0">连接…</option>
                  <option v-for="c in conns" :key="c.id" :value="c.id">{{ c.name }}</option>
                </select>
                <select v-model="mp.schema" class="select" style="width: 130px" aria-label="schema" @change="mpLoadTables">
                  <option value="">schema…</option>
                  <option v-for="s in mpSchemas" :key="s" :value="s">{{ s }}</option>
                </select>
                <select v-model="mp.tbl" class="select" style="width: 160px" aria-label="表" @change="mpLoadColumns">
                  <option value="">表…</option>
                  <option v-for="t in mpTables" :key="t" :value="t">{{ t }}</option>
                </select>
                <select v-model="mp.column" class="select" style="width: 150px" aria-label="列">
                  <option value="">列…</option>
                  <option v-for="c in mpColumns" :key="c" :value="c">{{ c }}</option>
                </select>
                <select v-model="mp.mask" class="select" style="width: 110px" aria-label="脱敏方式">
                  <option v-for="m in MASK_KINDS" :key="m" :value="m">{{ m }}</option>
                </select>
                <button class="btn btn-sm" :disabled="!mp.column" @click="addMask">添加</button>
              </div>
              <div class="small muted" style="margin: 6px 0 2px">
                full=整体遮掉，phone/id/amount=保留结构局部遮，hash=稳定哈希替换。
              </div>
              <table class="tbl" style="margin-top: 8px">
                <thead><tr><th>列</th><th style="width: 100px">mask</th><th /></tr></thead>
                <tbody>
                  <tr v-for="(m, i) in masks" :key="`${m.conn_id}/${m.schema}/${m.tbl}/${m.column}`">
                    <td class="mono small">{{ m.conn_id }} · {{ m.schema }}.{{ m.tbl }}.{{ m.column }}</td>
                    <td>
                      <select v-model="m.mask" class="select" style="width: 92px" aria-label="脱敏方式">
                        <option v-for="k in MASK_KINDS" :key="k" :value="k">{{ k }}</option>
                      </select>
                    </td>
                    <td class="num"><button class="btn btn-sm btn-ghost" @click="dropMask(i)">移除</button></td>
                  </tr>
                  <tr v-if="!masks.length"><td colspan="3" class="empty">还没有列脱敏。</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </template>
      </section>
    </div>

    <!-- 规则弹窗：chrome 玻璃壳 + 内部 surface 表单 -->
    <div v-if="ruleDlg.open" class="overlay" v-sheet @click.self="ruleDlg.open = false">
      <div class="sheet">
        <div class="sheet-head">
          <div>
            <h2>{{ ruleDlg.editId ? '编辑告警规则' : '新建告警规则' }}</h2>
            <p class="sub">指标持续越过阈值 for_secs 秒才触发；cooldown 内不重复发送。</p>
          </div>
        </div>
        <div class="sheet-body">
          <div v-if="ruleErr" class="field-err">{{ ruleErr }}</div>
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
        </div>
        <div class="sheet-foot">
          <button class="btn" @click="ruleDlg.open = false">取消</button>
          <button class="btn btn-primary" :disabled="ruleSaving" @click="saveRule">{{ ruleSaving ? '保存中…' : '保存' }}</button>
        </div>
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
.banner.err { background: rgba(192, 54, 44, .07); border-color: rgba(192, 54, 44, .22); color: var(--err-ink, #c0362c); margin: 0 14px 10px; }
.sect { padding: 0 0 4px; overflow: hidden; }
.sect-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  padding: 14px 16px 12px; border-bottom: 1px solid var(--hairline); flex-wrap: wrap;
}
.sect-title { margin: 0 0 4px; font-size: var(--fs-lg); letter-spacing: -.01em; }
.perms { display: flex; flex-direction: column; gap: 14px; }
.split2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; padding: 12px 16px 16px; }
.inner { padding: 12px; }
.inner-title { font-size: var(--fs-sm); font-weight: 600; color: var(--ink-2); margin-bottom: 10px; }
.tblpick {
  margin-top: 8px; max-height: 240px; overflow: auto;
  border-radius: var(--r-md);
  background: var(--surface-2, #f7f8fb);
  border: 1px solid var(--hair, rgba(15, 23, 42, .07));
  padding: 4px;
}
.tblpick.dim { opacity: .6; }
.opt {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 9px; border-radius: var(--r-sm); cursor: pointer;
  font-size: var(--fs-sm);
}
.opt:hover { background: var(--hover, rgba(15, 23, 42, .05)); }
.opt input { width: 14px; height: 14px; accent-color: var(--accent); cursor: pointer; }
.opt:has(input:checked) { color: var(--accent); background: rgba(47, 107, 255, .07); }
.sw { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); color: var(--ink-2); cursor: pointer; }
.sw input { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; }
.sw input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.sub { margin: 4px 0 0; color: var(--muted); font-size: var(--fs-sm); }
.ellip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dim { opacity: .6; }

@media (max-width: 1080px) {
  .split2 { grid-template-columns: 1fr; }
}
@media (max-width: 640px) {
  .grid2 { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
}
</style>