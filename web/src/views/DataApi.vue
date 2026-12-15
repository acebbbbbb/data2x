<script setup lang="ts">
/**
 * 数据接口台：把一条 SQL 注册成对外只读接口。
 *
 * 2026-11-20 改版的重点是「不用手写配置」：
 * - 方法选 GET / POST，参数位置随之固定（GET=query string，POST=JSON body）；
 * - SQL 里写了 :占位符，参数声明自动长出来（内置时间占位符不算参数）；
 * - SQL 里没有占位符时，参数来源改成「从查询结果里挑一列」下拉（别名过滤，不用改 SQL）；
 * - 输出列从 SELECT 列表自动识别，存不存之前先真跑一遍看结果。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { announce } from '../lib/live'
import { api, fmtNum, fmtTime, type DataApiCall, type DataApiDef, type DataApiKey, type DataApiRun, type KeyAudit } from '../api'
import { customPlaceholders, guessColumns, guessType, scanPlaceholders } from '../lib/sqlmeta'

type ParamRow = { name: string; type: string; required: boolean; default: string; desc: string }

const list = ref<DataApiDef[]>([])
const cur = ref<DataApiDef | null>(null)
const editing = ref(false)
const busy = ref('')
const err = ref('')
const note = ref('')

const form = ref({
  name: '',
  title: '',
  sql: '',
  method: 'GET',
  max_rows: 1000,
  timeout_secs: 20,
  cache_secs: 0,
  enabled: true,
})

/** 参数声明：来源一 = SQL 里的 :占位符（自动生成） */
const paramRows = ref<ParamRow[]>([])
/** 参数声明：来源二 = 结果列别名过滤（SQL 里没有占位符时用） */
const filterCol = ref('')
/** 参数声明：来源三 = 手写额外参数（内置时间占位符的默认值就填这里） */
const extraRows = ref<ParamRow[]>([])
/** 输出列（SELECT 出来的列名），可手工增删 */
const outCols = ref<string[]>([])

const tryVals = ref<Record<string, string>>({})
const runRes = ref<DataApiRun | null>(null)
const calls = ref<DataApiCall[]>([])
const keys = ref<DataApiKey[]>([])
/** DATA-02：API Key 生命周期审计（签发/改权限/启停/删除，仅元数据） */
const keyAudit = ref<KeyAudit[]>([])
/** v0.9.0：当日用量。优先用 /api/keys 返回的 used_today；缺这个字段时按 key 拉 /usage 兜底 */
const keyUsage = ref<Record<number, { used: number; quota: number }>>({})
const shownKey = ref('')
/** v0.9.0：创建密钥增加 qps（令牌桶）与 quota_per_day（日配额，0=不限） */
const keyForm = ref({ name: '', apis: '', per_minute: 60, qps: 0, quota_per_day: 0 })
/** v0.9.0：编辑已有密钥的配额/限流/启停（后端 PUT /api/keys/{id} 逐字段更新） */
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
function openKeyEdit(k: DataApiKey) {
  keyEdit.value = {
    open: true,
    id: k.id,
    name: k.name,
    apis: k.apis || '',
    per_minute: k.per_minute,
    qps: k.qps ?? 0,
    quota_per_day: k.quota_per_day ?? 0,
    enabled: k.enabled,
  }
  keyEditErr.value = ''
}
async function saveKeyEdit() {
  const f = keyEdit.value
  if (!f.name.trim()) {
    keyEditErr.value = '密钥名称不能为空'
    return
  }
  keyEditBusy.value = true
  keyEditErr.value = ''
  try {
    await api.dataapi.updateKey(f.id, {
      name: f.name.trim(),
      apis: f.apis.trim(),
      per_minute: Number(f.per_minute) || 1,
      qps: Number(f.qps) || 0,
      quota_per_day: Number(f.quota_per_day) || 0,
      enabled: f.enabled,
    })
    keyEdit.value.open = false
    await refresh()
  } catch (e: any) {
    keyEditErr.value = e?.message || String(e)
  } finally {
    keyEditBusy.value = false
  }
}

const origin = window.location.origin

/** SQL 里出现在引号外的 :name 全部（含内置时间占位符） */
const scanned = computed(() => scanPlaceholders(form.value.sql))
const owned = computed(() => scanned.value.filter(s => !s.time))
const timeUsed = computed(() => scanned.value.filter(s => s.time).map(s => s.name))
const hasPlaceholder = computed(() => owned.value.length > 0)
const inferredCols = computed(() => guessColumns(form.value.sql))

/** 真正的入参列表：占位符 + 别名过滤 + 手写额外 */
const paramPreview = computed(() => {
  const seen = new Set<string>()
  const out: ParamRow[] = []
  const push = (p: ParamRow) => {
    if (p.name && !seen.has(p.name)) {
      seen.add(p.name)
      out.push(p)
    }
  }
  paramRows.value.forEach(push)
  if (!hasPlaceholder.value && filterCol.value) {
    push({ name: filterCol.value, type: 'string', required: false, default: '', desc: '按这一列过滤' })
  }
  extraRows.value.forEach(push)
  return out
})

/** SQL 一改就把占位符同步成参数行，已有设置（类型/必填/默认/说明）保留 */
watch(
  () => form.value.sql,
  () => {
    const names = owned.value.map(o => o.name)
    const byName = new Map(paramRows.value.map(p => [p.name, p]))
    paramRows.value = names.map(n => {
      const old = byName.get(n)
      return old ?? { name: n, type: guessType(n), required: true, default: '', desc: '' }
    })
    for (const c of inferredCols.value) {
      if (!outCols.value.includes(c)) outCols.value.push(c)
    }
    const live = new Set(paramPreview.value.map(p => p.name))
    for (const k of Object.keys(tryVals.value)) if (!live.has(k)) delete tryVals.value[k]
  },
)

watch(
  () => filterCol.value,
  v => {
    if (v && !tryVals.value[v]) tryVals.value[v] = ''
  },
)

async function refresh() {
  try {
    const [apis, callList, keyList, auditList] = await Promise.all([
      api.dataapi.list(),
      api.dataapi.calls(30),
      api.dataapi.keys(),
      api.dataapi.keyAudit(30),
    ])
    list.value = apis
    calls.value = callList
    keys.value = keyList
    keyAudit.value = auditList
    err.value = ''
    void fillUsage(keyList)
  } catch (e: any) {
    err.value = e?.message || String(e)
  }
}

/** 逐个 key 拉 7 天用量，只取最后一天当「今日」；后端没这个接口时静默跳过，列表照常能用 */
async function fillUsage(list: DataApiKey[]) {
  keyUsage.value = {}
  const need = list.filter((k) => k.used_today === undefined)
  for (let i = 0; i < need.length; i += 4) {
    await Promise.allSettled(
      need.slice(i, i + 4).map(async (k) => {
        const u = await api.dataapi.keyUsage(k.id, 7)
        const last = u?.days?.[u.days.length - 1]
        keyUsage.value = {
          ...keyUsage.value,
          [k.id]: { used: last?.used ?? 0, quota: u?.quota_per_day ?? k.quota_per_day ?? 0 },
        }
      }),
    )
  }
}

function closeEditor() {
  editing.value = false
  cur.value = null
  err.value = ''
}

function blank() {
  cur.value = null
  editing.value = true
  runRes.value = null
  tryVals.value = {}
  filterCol.value = ''
  extraRows.value = []
  outCols.value = []
  form.value = {
    name: '',
    title: '',
    sql: 'select AREA,\n       count(*) as cnt,\n       round(sum(NETWR), 2) as amt\nfrom SAPDATA.ZTBI_FICO_BILLING_ALL_OPT\nwhere FKDAT >= :since\ngroup by AREA\norder by amt desc',
    method: 'GET',
    max_rows: 1000,
    timeout_secs: 20,
    cache_secs: 0,
    enabled: true,
  }
  paramRows.value = []
  note.value = ''
  err.value = ''
  // 触发一次同步，把 since 变成参数行、把 AREA/cnt/amt 变成输出列
  form.value.sql = form.value.sql + ' '
  form.value.sql = form.value.sql.trim()
}

function open(d: DataApiDef) {
  cur.value = d
  editing.value = true
  runRes.value = null
  err.value = ''
  note.value = ''
  form.value = {
    name: d.name,
    title: d.title,
    sql: d.sql,
    method: (d.method || 'GET').toUpperCase(),
    max_rows: d.max_rows,
    timeout_secs: d.timeout_secs,
    cache_secs: d.cache_secs,
    enabled: d.enabled,
  }
  const saved = (d.params || []) as ParamRow[]
  const names = customPlaceholders(d.sql)
  const builtin = scanPlaceholders(d.sql).filter(s => s.time).map(s => s.name)
  const norm = (p: any): ParamRow => ({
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
  const rest = saved.filter(p => !names.includes(p.name)).map(norm)
  filterCol.value = ''
  extraRows.value = []
  outCols.value = (d.columns || []).length ? [...d.columns] : guessColumns(d.sql)
  // 存下来的参数里，不属于占位符的那些：内置时间占位符的默认值归 extras，
  // 其余（SQL 没有占位符时用到的「别名过滤」列）回到下拉里。
  for (const r of rest) {
    if (builtin.includes(r.name)) extraRows.value.push(r)
    else if (!names.length) filterCol.value = r.name
    else extraRows.value.push(r)
  }
  tryVals.value = {}
  for (const p of paramPreview.value) {
    if (p.default) tryVals.value[p.name] = p.default
  }
}

function payload() {
  const params = paramPreview.value.map(p => ({
    name: p.name,
    type: p.type || 'string',
    required: !!p.required,
    default: p.default || undefined,
    desc: p.desc || undefined,
  }))
  return {
    name: form.value.name.trim(),
    title: form.value.title,
    sql: form.value.sql,
    params,
    method: form.value.method,
    columns: outCols.value,
    max_rows: form.value.max_rows,
    timeout_secs: form.value.timeout_secs,
    cache_secs: form.value.cache_secs,
    enabled: form.value.enabled,
  }
}

async function save() {
  err.value = ''
  note.value = ''
  busy.value = 'save'
  try {
    const body = payload()
    const d = cur.value ? await api.dataapi.update(cur.value.id, body) : await api.dataapi.create(body)
    cur.value = d
    note.value = `已保存 ${d.name}`
    announce(`接口 ${d.name} 已保存`)
    await refresh()
  } catch (e: any) {
    err.value = e?.message || String(e)
  } finally {
    busy.value = ''
  }
}

/** 存之前先真跑一遍：SQL 能不能跑、列名对不对、有没有数据 */
async function checkSql() {
  err.value = ''
  note.value = ''
  busy.value = 'check'
  try {
    const params: Record<string, string> = {}
    for (const p of paramPreview.value) {
      const v = tryVals.value[p.name] || p.default || ''
      if (!v && p.required) {
        err.value = `参数 ${p.name} 还没有值，先填上再检测`
        return
      }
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
    runRes.value = r
    outCols.value = r.columns
    note.value = `SQL 正常：${r.rows} 行 / ${r.ms} ms / ${r.columns.length} 列`
  } catch (e: any) {
    err.value = e?.message || String(e)
    runRes.value = null
  } finally {
    busy.value = ''
  }
}

async function del() {
  if (!cur.value) return
  if (!confirm(`删除接口 ${cur.value.name}？已经发出的密钥不受影响。`)) return
  busy.value = 'del'
  try {
    await api.dataapi.remove(cur.value.id)
    cur.value = null
    editing.value = false
    runRes.value = null
    await refresh()
  } catch (e: any) {
    err.value = e?.message || String(e)
  } finally {
    busy.value = ''
  }
}

async function runTry() {
  if (!cur.value) return
  err.value = ''
  busy.value = 'try'
  try {
    runRes.value = await api.dataapi.tryRun(cur.value.id, tryVals.value)
    note.value = `试跑完成：${runRes.value.rows} 行 / ${runRes.value.ms} ms`
  } catch (e: any) {
    err.value = e?.message || String(e)
    runRes.value = null
  } finally {
    busy.value = ''
  }
}

function queryOf(name: string) {
  return paramPreview.value
    .filter(p => p.name !== filterCol.value || hasPlaceholder.value)
    .map(p => `${p.name}=${encodeURIComponent(tryVals.value[p.name] || p.default || '…')}`)
    .join('&')
}

function bodyOf() {
  const o: Record<string, string> = {}
  for (const p of paramPreview.value) {
    o[p.name] = tryVals.value[p.name] || p.default || ''
  }
  return JSON.stringify(o)
}

function curlOf(d: { name: string; method?: string }) {
  const isPost = (d.method || form.value.method).toUpperCase() === 'POST'
  if (isPost) {
    return `curl -X POST -H "Authorization: Bearer <你的密钥>" -H "Content-Type: application/json" -d '${bodyOf()}' "${origin}/open/${d.name}"`
  }
  const q = queryOf(d.name)
  return `curl -H "Authorization: Bearer <你的密钥>" "${origin}/open/${d.name}${q ? '?' + q : ''}"`
}

const curlText = computed(() => curlOf(cur.value ?? { name: form.value.name || '<接口名>', method: form.value.method }))

async function copyCurl() {
  try {
    await navigator.clipboard.writeText(curlText.value)
    note.value = 'curl 已复制（把 <你的密钥> 换成真 key）'
  } catch {
    note.value = '浏览器不允许写剪贴板，手动选中复制'
  }
}

function addCol() {
  const v = prompt('输出列名（就是 SELECT 的别名）')
  if (v && !outCols.value.includes(v.trim())) outCols.value.push(v.trim())
}

function dropCol(c: string) {
  outCols.value = outCols.value.filter(x => x !== c)
}

function addExtra() {
  extraRows.value.push({ name: '', type: 'string', required: false, default: '', desc: '' })
}

async function makeKey() {
  err.value = ''
  shownKey.value = ''
  if (!keyForm.value.name.trim()) {
    err.value = '密钥要有个名字，方便以后知道是谁在用'
    return
  }
  busy.value = 'key'
  try {
    const r = await api.dataapi.createKey({
      name: keyForm.value.name.trim(),
      apis: keyForm.value.apis.trim(),
      per_minute: keyForm.value.per_minute,
      qps: Number(keyForm.value.qps) || 0,
      quota_per_day: Number(keyForm.value.quota_per_day) || 0,
    })
    shownKey.value = r.key
    keyForm.value = { name: '', apis: '', per_minute: 60, qps: 0, quota_per_day: 0 }
    await refresh()
  } catch (e: any) {
    err.value = e?.message || String(e)
  } finally {
    busy.value = ''
  }
}

async function dropKey(k: DataApiKey) {
  if (!confirm(`删除密钥「${k.name}」？用它调用的系统会立刻开始 401。`)) return
  try {
    await api.dataapi.removeKey(k.id)
    await refresh()
  } catch (e: any) {
    err.value = e?.message || String(e)
  }
}

/** v0.9.0：今日用量文案与配额占比（quota=0 表示不限） */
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

/** 审计展示辅助：不把 null 误显示成「全部」，空串才代表旧语义的「全部接口」。 */
const auditOpLabel: Record<string, string> = { create: '签发', update: '修改', enable: '启用', disable: '停用', delete: '删除' }
function auditOp(op: string): string { return auditOpLabel[op] ?? op }
function auditScope(scope: string | null): string { return scope === null ? '—' : (scope === '' ? '全部' : scope) }
function auditEnabled(v: boolean | null): string { return v === null ? '—' : (v ? '启用' : '停用') }

function statusText(c: DataApiCall) {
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

onMounted(refresh)
</script>

<template>
  <div class="col">
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">数据接口</div>
          <div class="card-sub">
            一条只读 SQL = 一个 HTTP 接口。行数下推、超时、每分钟配额、调用审计都由服务端兜底
          </div>
        </div>
        <div class="spacer" />
        <button class="btn btn-primary" @click="blank">新建接口</button>
        <button class="btn btn-sm btn-ghost" :disabled="busy === 'refresh'" @click="refresh">刷新</button>
      </div>
      <div v-if="err" class="small errline">{{ err }}</div>
      <div v-else-if="note" class="small muted noteline">{{ note }}</div>

      <table class="tbl apitbl">
        <thead>
          <tr>
            <th>接口</th>
            <th>方法</th>
            <th>路径</th>
            <th>参数</th>
            <th class="num">上限</th>
            <th class="num">超时</th>
            <th>状态</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in list" :key="d.id" :class="{ on: cur?.id === d.id }" @click="open(d)">
            <td>
              <div class="nm">{{ d.title || d.name }}</div>
              <div class="mini mono">{{ d.name }}</div>
            </td>
            <td><span class="verb" :class="(d.method || 'GET') === 'POST' ? 'post' : 'get'">{{ d.method || 'GET' }}</span></td>
            <td class="mono mini">/open/{{ d.name }}</td>
            <td class="mini">{{ (d.params || []).map(p => p.name).join(', ') || '—' }}</td>
            <td class="num mono">{{ fmtNum(d.max_rows) }}</td>
            <td class="num mono">{{ d.timeout_secs }}s</td>
            <td>
              <span class="pill" :class="d.enabled ? 'ok' : 'idle'">
                <span class="dot" />{{ d.enabled ? '启用' : '停用' }}
              </span>
            </td>
            <td class="num"><button class="btn btn-sm btn-ghost" @click.stop="open(d)">编辑</button></td>
          </tr>
          <tr v-if="!list.length">
            <td colspan="8" class="empty">还没有接口。点右上角「新建接口」。</td>
          </tr>
        </tbody>
      </table>
      <div class="row" style="margin:18px 0 8px; gap:8px">
        <div>
          <div style="font-weight:600">密钥生命周期审计 · 最近 30 条</div>
          <div class="small muted">签发、修改允许接口、启停、删除都在同一事务里落库；只记元数据，不记明文、前缀或哈希。</div>
        </div>
      </div>
      <table class="tbl" v-if="keyAudit.length">
        <thead>
          <tr>
            <th>时间</th>
            <th>操作者</th>
            <th>操作</th>
            <th>密钥</th>
            <th>允许接口（旧 → 新）</th>
            <th>状态（旧 → 新）</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="a in keyAudit" :key="a.id">
            <td class="mini">{{ fmtTime(a.at) }}</td>
            <td class="mini">{{ a.actor }}</td>
            <td><span class="tag">{{ auditOp(a.operation) }}</span></td>
            <td class="mini">{{ a.key_name || ('#' + a.key_id) }}</td>
            <td class="mono mini">{{ auditScope(a.old_scope) }} → {{ auditScope(a.new_scope) }}</td>
            <td class="mini">{{ auditEnabled(a.old_enabled) }} → {{ auditEnabled(a.new_enabled) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-else class="small muted" style="padding:6px 0 2px">暂无审计记录。</div>
    </section>

    <div v-if="editing" class="overlay" v-sheet @click.self="closeEditor">
      <div class="sheet wide">
        <div class="sheet-head">
          <div>
            <h2>{{ cur ? `编辑 · ${cur.name}` : '新建数据接口' }}</h2>
            <p class="sub">一条 SQL → 一个有配额、有审计的 HTTP 接口；SQL 只允许 select / with，占位符写 :name 且别放在引号里</p>
          </div>
          <div class="spacer" />
          <button class="btn btn-sm btn-ghost" @click="copyCurl">复制 curl</button>
          <button class="btn btn-sm btn-ghost" @click="closeEditor">关闭</button>
        </div>

        <div class="sheet-body">
          <div class="dapigrid">
            <div class="col" style="gap: 12px">
              <div class="grid3">

        <label class="f">
          <span>接口名（进 URL）</span>
          <input v-model="form.name" class="input mono" placeholder="billing_by_area" />
        </label>
        <label class="f">
          <span>标题</span>
          <input v-model="form.title" class="input" placeholder="账单按地区汇总" />
        </label>
        <div class="f">
          <span>调用方法</span>
          <div class="segmented">
            <button class="seg" :class="{ on: form.method === 'GET' }" @click="form.method = 'GET'">GET · query</button>
            <button class="seg" :class="{ on: form.method === 'POST' }" @click="form.method = 'POST'">POST · JSON</button>
          </div>
        </div>
      </div>

      <label class="f">
        <span>SQL</span>
        <textarea v-model="form.sql" class="textarea mono sql" spellcheck="false" />
      </label>

      <div class="hintrow">
        <span v-if="hasPlaceholder" class="chipinfo">
          检测到 {{ owned.length }} 个占位符：{{ owned.map(o => ':' + o.name).join(' ') }} —— 已自动加进参数
        </span>
        <span v-else class="chipinfo quiet">SQL 里没有 :占位符</span>
        <span v-if="timeUsed.length" class="chipinfo time">
          内置时间占位符：{{ timeUsed.map(n => ':' + n).join(' ') }}（不用声明，调用时自动取当天）
        </span>
      </div>

      <div class="subhead">
        <span>入参</span>
        <span class="mini muted">
          {{ form.method === 'GET' ? 'GET：参数写在 URL 的 query string 里' : 'POST：参数放在 JSON body 里' }}
        </span>
      </div>

      <table v-if="hasPlaceholder" class="tbl paramtbl">
        <thead>
          <tr>
            <th>参数</th>
            <th>类型</th>
            <th>必填</th>
            <th>默认值</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in paramRows" :key="p.name">
            <td class="mono">{{ p.name }}</td>
            <td>
              <select v-model="p.type" class="input input-sm">
                <option value="string">文本</option>
                <option value="number">数字</option>
                <option value="date">日期</option>
              </select>
            </td>
            <td><input v-model="p.required" type="checkbox" /></td>
            <td><input v-model="p.default" class="input input-sm mono" placeholder="可空" /></td>
            <td><input v-model="p.desc" class="input input-sm" placeholder="给调用方看" /></td>
          </tr>
        </tbody>
      </table>

      <div v-else class="pickbox">
        <div class="f">
          <span>入参来源</span>
          <div class="pickline">
            <select v-model="filterCol" class="input input-sm" style="max-width: 280px">
              <option value="">不要入参</option>
              <option v-for="c in outCols" :key="c" :value="c">按 {{ c }} 过滤</option>
            </select>
            <span class="mini muted">
              选了就按这一列做等值过滤，SQL 不用改（服务端在外面套一层）
            </span>
          </div>
        </div>
      </div>

      <div class="subhead">
        <span>输出列</span>
        <span class="mini muted">从 SELECT 自动识别，也可以手工加删；响应体固定是 JSON 数组（columns + data）</span>
        <div class="spacer" />
        <button class="btn btn-sm btn-ghost" @click="addCol">加一列</button>
      </div>
      <div class="colchips">
        <span v-for="c in outCols" :key="c" class="colchip" :class="{ guess: inferredCols.includes(c) }">
          {{ c }}
          <button class="x" title="移除" @click="dropCol(c)">×</button>
        </span>
        <span v-if="!outCols.length" class="mini muted">还没识别出列：点「检测 SQL」跑一次，服务端会返回真实列名</span>
      </div>

      <div class="subhead">
        <span>其它参数（可选）</span>
        <span class="mini muted">内置时间占位符的默认值、或额外的手写参数</span>
        <div class="spacer" />
        <button class="btn btn-sm btn-ghost" @click="addExtra">加一个</button>
      </div>
      <table v-if="extraRows.length" class="tbl paramtbl">
        <thead>
          <tr>
            <th>参数</th>
            <th>类型</th>
            <th>必填</th>
            <th>默认值</th>
            <th>说明</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="(p, i) in extraRows" :key="i">
            <td><input v-model="p.name" class="input input-sm mono" placeholder="yesterday" /></td>
            <td>
              <select v-model="p.type" class="input input-sm">
                <option value="string">文本</option>
                <option value="number">数字</option>
                <option value="date">日期</option>
              </select>
            </td>
            <td><input v-model="p.required" type="checkbox" /></td>
            <td><input v-model="p.default" class="input input-sm mono" /></td>
            <td><input v-model="p.desc" class="input input-sm" /></td>
            <td class="num">
              <button class="btn btn-sm btn-ghost" @click="extraRows.splice(i, 1)">删</button>
            </td>
          </tr>
        </tbody>
      </table>
            </div>
            <div class="col" style="gap: 14px">
<div class="grid4">
        <label class="f">
          <span>最多返回行数</span>
          <input v-model.number="form.max_rows" class="input mono" type="number" min="1" max="10000" />
        </label>
        <label class="f">
          <span>超时（秒）</span>
          <input v-model.number="form.timeout_secs" class="input mono" type="number" min="1" max="60" />
        </label>
        <label class="f">
          <span>缓存（秒，0=不缓存）</span>
          <input v-model.number="form.cache_secs" class="input mono" type="number" min="0" max="3600" />
        </label>
        <label class="f chk">
          <span>状态</span>
          <label class="toggle"><input v-model="form.enabled" type="checkbox" /> 启用</label>
        </label>
      </div>

      <div class="trybox">
        <div class="subhead" style="margin-top: 10px">
          <span>试跑</span>
          <span class="mini muted">存之前就能跑；不写审计、不吃配额</span>
          <div class="spacer" />
          <button class="btn btn-primary" :disabled="busy === 'check'" @click="checkSql">检测 SQL</button>
          <button v-if="cur" class="btn btn-sm btn-ghost" :disabled="busy === 'try'" @click="runTry">用已保存的配置试跑</button>
        </div>
        <div class="row wrap" style="gap: 10px">
          <label v-for="p in paramPreview" :key="p.name" class="f" style="min-width: 180px">
            <span class="mono">{{ p.name }}{{ p.required ? ' *' : '' }}</span>
            <input v-model="tryVals[p.name]" class="input mono" :placeholder="p.default || p.desc || ''" />
          </label>
          <div v-if="!paramPreview.length" class="f" style="min-width: 180px">
            <span>参数</span>
            <div class="mini muted" style="height: 34px; display: flex; align-items: center">这个接口不需要入参</div>
          </div>
        </div>
        <div class="curlbox">
          <code class="mono">{{ curlText }}</code>
        </div>
        <div v-if="runRes" class="reswrap">
          <div class="row wrap small muted" style="gap: 12px">
            <span>{{ runRes.rows }} 行</span>
            <span>{{ runRes.ms }} ms</span>
            <span v-if="runRes.truncated" class="warn">已按上限截断</span>
          </div>
          <table class="tbl restbl">
            <thead>
              <tr>
                <th v-for="c in runRes.columns" :key="c" class="mono">{{ c }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(r, i) in runRes.data" :key="i">
                <td v-for="(v, j) in r" :key="j" class="mono">{{ v }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
            </div>
          </div>
        </div>

        <div class="sheet-foot">
          <button v-if="cur" class="btn btn-sm btn-danger" :disabled="busy === 'del'" @click="del">删除</button>
          <button class="btn" @click="closeEditor">取消</button>
          <button class="btn btn-ghost" :disabled="busy === 'check'" @click="checkSql">{{ busy === 'check' ? '检测中…' : '检测 SQL' }}</button>
          <button class="btn btn-primary" :disabled="busy === 'save'" @click="save">检测并保存</button>
        </div>
      </div>
    </div>

    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">调用密钥</div>
          <div class="card-sub">只存 sha256；明文只在创建时显示一次。配额按分钟滑窗</div>
        </div>
      </div>
      <div class="row wrap" style="gap: 10px; align-items: flex-end">
        <label class="f" style="min-width: 200px">
          <span>名称</span>
          <input v-model="keyForm.name" class="input" placeholder="看板 / 张三 / 采购系统" />
        </label>
        <label class="f" style="min-width: 220px">
          <span>允许接口（逗号分隔，空=全部）</span>
          <input v-model="keyForm.apis" class="input mono" placeholder="billing_by_area,sales_by_dept" />
        </label>
        <p class="hint">
          给 AI 用（MCP）：填 <code>mcp</code> = 只读（查连接 / 表 / 字段 / 任务 / 运行、预览建表语句）；
          填 <code>mcp:write</code> = 还能建 / 改 / 删任务、跑任务、启停。客户端连
          <code>http://本机地址:8787/mcp</code>，鉴权头 <code>Authorization: Bearer &lt;这把密钥&gt;</code>。
        </p>
        <label class="f" style="width: 150px">
          <span>每分钟次数</span>
          <input v-model.number="keyForm.per_minute" class="input mono" type="number" min="1" />
        </label>
        <label class="f" style="width: 140px">
          <span>QPS（0=不限）</span>
          <input v-model.number="keyForm.qps" class="input mono" type="number" min="0" step="0.5" />
        </label>
        <label class="f" style="width: 160px">
          <span>日配额（0=不限）</span>
          <input v-model.number="keyForm.quota_per_day" class="input mono" type="number" min="0" />
        </label>
        <button class="btn btn-sm btn-primary" :disabled="busy === 'key'" @click="makeKey">生成密钥</button>
      </div>
      <div v-if="shownKey" class="newkey">
        <div class="small">新密钥（只显示这一次，复制走）：</div>
        <code class="mono">{{ shownKey }}</code>
      </div>
      <table class="tbl">
        <thead>
          <tr>
            <th>名称</th>
            <th>前缀</th>
            <th>允许接口</th>
            <th class="num">每分钟</th>
            <th class="num">QPS</th>
            <th class="num">今日用量 / 日配额</th>
            <th>最近使用</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="k in keys" :key="k.id">
            <td>
              {{ k.name }}
              <span v-if="!k.enabled" class="pill idle" style="font-size: var(--fs-xs); margin-left: 6px"><span class="dot" />已停用</span>
            </td>
            <td class="mono mini">d2x_{{ k.prefix }}…</td>
            <td class="mono mini">{{ k.apis || '全部' }}</td>
            <td class="num mono">{{ k.per_minute }}/分</td>
            <td class="num mono">{{ k.qps ? k.qps + ' /s' : '不限' }}</td>
            <td class="num">
              <div class="mono mini">{{ usedText(k) }}</div>
              <div v-if="k.quota_per_day" class="qbar" :class="quotaCls(k)">
                <i :style="{ width: quotaPct(k) + '%' }" />
              </div>
            </td>
            <td class="mini">{{ k.last_used_at ? fmtTime(k.last_used_at) : '从未' }}</td>
            <td class="num" style="white-space: nowrap">
              <button class="btn btn-sm btn-ghost" @click="openKeyEdit(k)">编辑</button>
              <button class="btn btn-sm btn-ghost" @click="dropKey(k)">删除</button>
            </td>
          </tr>
          <tr v-if="!keys.length">
            <td colspan="8" class="empty">还没有密钥。没有密钥任何 /open 请求都是 401。</td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- v0.9.0：编辑密钥（配额 / 限流 / 启停）。弹层是 chrome（玻璃），里面只有表单 surface -->
    <div v-if="keyEdit.open" class="overlay" v-sheet @click.self="keyEdit.open = false">
      <div class="sheet">
        <div class="sheet-head">
          <div>
            <h2>编辑密钥 · {{ keyEdit.name }}</h2>
            <p class="sub">明文只在创建时显示一次；这里只能改名称、允许接口和配额，不能重看 key。</p>
          </div>
        </div>
        <div class="sheet-body">
          <div v-if="keyEditErr" class="field-err">{{ keyEditErr }}</div>
          <div class="grid2">
            <label class="field"><span>名称</span>
              <input v-model="keyEdit.name" class="input" />
            </label>
            <label class="field"><span>允许接口（逗号分隔，空=全部）</span>
              <input v-model="keyEdit.apis" class="input mono" />
            </label>
            <label class="field"><span>每分钟次数</span>
              <input v-model.number="keyEdit.per_minute" class="input mono" type="number" min="1" />
            </label>
            <label class="field"><span>QPS（0=不限，令牌桶）</span>
              <input v-model.number="keyEdit.qps" class="input mono" type="number" min="0" step="0.5" />
            </label>
            <label class="field"><span>日配额（0=不限）</span>
              <input v-model.number="keyEdit.quota_per_day" class="input mono" type="number" min="0" />
            </label>
            <label class="sw" style="margin-top: 24px">
              <input v-model="keyEdit.enabled" type="checkbox" :checked="keyEdit.enabled" @change="keyEdit.enabled = ($event.target as HTMLInputElement).checked" />
              <span>启用这个密钥</span>
            </label>
          </div>
          <div class="small muted" style="margin-top: 10px">
            日配额用完返回 429（带 Retry-After）；QPS 超限同样 429。改完对下一次调用立即生效。
          </div>
        </div>
        <div class="sheet-foot">
          <button class="btn" @click="keyEdit.open = false">取消</button>
          <button class="btn btn-primary" :disabled="keyEditBusy" @click="saveKeyEdit">{{ keyEditBusy ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>

    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">最近调用</div>
          <div class="card-sub">每次 /open 都写一行，失败也写——排障先看这张表</div>
        </div>
        <div class="spacer" />
        <button class="btn btn-sm btn-ghost" @click="refresh">刷新</button>
      </div>
      <table class="tbl">
        <thead>
          <tr>
            <th>时间</th>
            <th>接口</th>
            <th>密钥</th>
            <th>结果</th>
            <th class="num">耗时</th>
            <th class="num">行数</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in calls" :key="c.id">
            <td class="mono mini">{{ fmtTime(c.at) }}</td>
            <td class="mono mini">{{ c.api }}</td>
            <td class="mini">{{ c.key_name || '—' }}</td>
            <td>
              <span class="pill" :class="c.status === 200 ? 'ok' : c.status >= 500 ? 'err' : 'warn'">
                <span class="dot" />{{ statusText(c) }}
              </span>
            </td>
            <td class="num mono">{{ c.ms }} ms</td>
            <td class="num mono">{{ fmtNum(c.rows) }}</td>
            <td class="mini muted">{{ c.error || '' }}</td>
          </tr>
          <tr v-if="!calls.length">
            <td colspan="7" class="empty">还没有调用记录。</td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>

<style scoped>
/* 弹框内保持单列：这个编辑器的字段（占位符表、输出列、试跑结果）比"新建任务"更宽，
   两栏会把参数表和试跑结果挤成横向滚动。宁可让 body 纵向滚动，也不要横向溢出。 */
.dapigrid { display: flex; flex-direction: column; gap: 14px; }
.dapigrid > .col { gap: 12px !important; }
.dapigrid .sheet-foot { position: sticky; }
.col { display: flex; flex-direction: column; gap: 14px; }
.spacer { flex: 1; }
.small { font-size: var(--fs-sm); }
.muted { color: var(--muted); }
.mini { font-size: var(--fs-sm); }
.errline { color: var(--err-ink); margin-bottom: 8px; }
.noteline { margin-bottom: 8px; }
.hint { margin: -4px 0 10px; }
.num { text-align: right; }
.empty { text-align: center; color: var(--muted); padding: 18px 0; }

.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.grid3 { display: grid; grid-template-columns: 1fr 1fr 260px; gap: 10px; }
.grid4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.f { display: flex; flex-direction: column; gap: 5px; }
.f > span { font-size: var(--fs-sm); color: var(--muted); }
.f.chk { justify-content: flex-end; }
.toggle { display: flex; align-items: center; gap: 6px; font-size: var(--fs-md); height: 34px; }


.input-sm { padding: 4px 8px; font-size: var(--fs-sm); height: 28px; }

.subhead {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 8px;
  font-size: var(--fs-md);
  font-weight: 600;
}
.subhead .mini { font-weight: 400; }

.hintrow { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 4px; }
.chipinfo {
  font-size: var(--fs-sm);
  padding: 3px 9px;
  border-radius: var(--r-capsule);
  background: rgba(15, 157, 104, 0.1);
  color: #0f7a52;
  border: 1px solid rgba(15, 157, 104, 0.2);
}
.chipinfo.quiet { background: rgba(17, 24, 39, 0.05); color: var(--muted); border-color: var(--hair); }
.chipinfo.time { background: rgba(37, 99, 235, 0.08); color: #1d4ed8; border-color: rgba(37, 99, 235, 0.2); }

.paramtbl { margin-bottom: 4px; }
.paramtbl td { vertical-align: middle; }

.pickbox {
  padding: 10px 12px;
  border-radius: var(--r-panel, 14px);
  border: 1px dashed var(--hair);
  background: rgba(17, 24, 39, 0.015);
}
.pickline { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

.colchips { display: flex; flex-wrap: wrap; gap: 6px; }
.colchip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 6px 3px 10px;
  border-radius: var(--r-capsule);
  font-size: var(--fs-sm);
  background: rgba(17, 24, 39, 0.05);
  border: 1px solid var(--hair);
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.colchip.guess { background: rgba(37, 99, 235, 0.07); border-color: rgba(37, 99, 235, 0.2); }
.colchip .x {
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  border-radius: var(--r-capsule);
  width: 16px;
  height: 16px;
  line-height: 1;
  padding: 0;
}
.colchip .x:hover { color: var(--err-ink); background: rgba(17, 24, 39, 0.06); }

.sql { height: 190px; }
.code, .sql { font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace); }

.verb {
  display: inline-block;
  padding: 1px 8px;
  border-radius: var(--r-capsule);
  font-size: var(--fs-xs);
  font-weight: 600;
  letter-spacing: 0.02em;
}
.verb.get { background: rgba(37, 99, 235, 0.1); color: #1d4ed8; }
.verb.post { background: rgba(147, 51, 234, 0.1); color: #7e22ce; }

.apitbl tbody tr { cursor: pointer; }
.apitbl tbody tr.on { background: rgba(17, 24, 39, 0.045); }
.nm { font-weight: 600; }

.trybox { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--hair); }
.reswrap { margin-top: 10px; }
.restbl { max-height: 300px; }

.curlbox {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: var(--r-input, 11px);
  background: rgba(17, 24, 39, 0.035);
  border: 1px solid var(--hair);
  overflow-x: auto;
}
.curlbox code { font-size: var(--fs-sm); white-space: pre; }

.newkey {
  margin: 10px 0;
  padding: 10px 12px;
  border-radius: var(--r-input, 11px);
  background: rgba(15, 157, 104, 0.08);
  border: 1px solid rgba(15, 157, 104, 0.24);
}
.newkey code { display: block; margin-top: 4px; word-break: break-all; font-size: var(--fs-md); }

.warn { color: var(--warn-ink, #b45309); }

/* v0.9.0：密钥用量条（surface 内嵌面板半径 14，不许玻璃） */
.qbar {
  margin-top: 5px;
  width: 96px;
  height: 5px;
  border-radius: var(--capsule);
  background: var(--surface-3, rgba(15, 23, 42, .08));
  overflow: hidden;
}
.qbar > i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--ok-ink, #0f9d68);
  transition: width .3s var(--ease, ease);
}
.qbar.warn > i { background: var(--warn-ink, #b45309); }
.qbar.err > i { background: var(--err-ink, #c0362c); }

/* 勾选框行（编辑密钥弹层里的「启用」） */
.sw {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-md);
  color: var(--ink-2);
  cursor: pointer;
}
.sw input { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; }
.sw input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

@media (max-width: 1100px) {
  .grid3 { grid-template-columns: 1fr 1fr; }
}
@media (max-width: 900px) {
  .grid2, .grid3, .grid4 { grid-template-columns: 1fr; }
}

@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
}
</style>
