<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { api, type CatalogItem } from '../api'
import AppIcon from '../components/AppIcon.vue'
import { toast, toastError } from '../lib/feedback'
import { useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'

// ---------------------------------------------------------------------------
// v0.9.0 资产目录
// 左：conn → schema 树（/api/catalog/tree）
// 右：表列表（/api/catalog?q=&layer=&conn_id=&schema=&limit=200），点行开右侧详情抽屉（GET/PUT /api/catalog/{conn}/{schema}/{tbl}）
// 口径（FE-11）：
//  - 后端 /api/catalog 已支持 q / layer / conn_id / schema（见 api/catalog.rs 的 ListQuery + Filter），
//    api.catalog.list 会把 conn_id / schema 一并传给后端；后端 total 与 items 使用同一组 WHERE 条件，
//    total 是「当前筛选条件下全部匹配数」，items 最多返回 limit=200 条（items.length <= total）。
//  - 页面仍保留 shown 的本地同口径过滤（与后端 WHERE 完全一致），作为旧后端/异常响应的兜底，
//    保证界面不会显示与当前连接/schema 不符的行；因此 displayed = shown.length <= total。
//  - 列表/详情请求都可能乱序返回：用单调 seq + 请求快照键核对，旧响应直接丢弃。
// ---------------------------------------------------------------------------

interface SchemaNode { schema: string; tables?: number }
interface ConnNode { conn_id: string; name: string; schemas: SchemaNode[] }

const loading = ref(true)
const loadErr = ref('')
const refreshing = ref(false)
const refreshMsg = ref('')

const tree = ref<ConnNode[]>([])
const openConns = ref<Record<string, boolean>>({})
const picked = ref<{ conn_id?: string; schema?: string }>({})

const q = ref('')
const layer = ref('')
const items = ref<CatalogItem[]>([])
const total = ref(0)
const listErr = ref('')
const listLoading = ref(false)
let qTimer: number | undefined
watch(q, () => {
  clearTimeout(qTimer)
  qTimer = window.setTimeout(() => { void loadList() }, 280)
})
watch(layer, () => { void loadList() })
watch(picked, () => { void loadList() }, { deep: true })

const shown = computed(() => {
  const c = picked.value
  return items.value.filter(
    (t) => (!c.conn_id || String(t.conn_id) === c.conn_id) && (!c.schema || t.schema === c.schema),
  )
})
const pickedLabel = computed(() => {
  const c = picked.value
  if (!c.conn_id) return '全部表'
  return c.schema ? `${c.conn_id} / ${c.schema}` : c.conn_id
})

/** 归一化树接口：兼容 [{conn_id,schemas}] / {items:[…]} / {connections:[…]} 三种形态 */
function normalizeTree(raw: any): ConnNode[] {
  const arr: any[] = Array.isArray(raw) ? raw : (raw?.items ?? raw?.connections ?? raw?.children ?? [])
  return (arr || []).map((c: any) => {
    const connId = String(c.conn_id ?? c.conn ?? c.id ?? c.name ?? '')
    const schemasRaw: any[] = c.schemas ?? c.children ?? []
    return {
      conn_id: connId,
      name: String(c.name ?? c.label ?? connId),
      schemas: (schemasRaw || []).map((s: any) => ({
        schema: String(s.schema ?? s.name ?? ''),
        tables: s.tables ?? s.table_count ?? s.count,
      })),
    }
  })
}

async function loadTree() {
  try {
    tree.value = normalizeTree(await api.catalog.tree())
    // 默认展开第一个连接
    const first = tree.value[0]
    if (first && openConns.value[first.conn_id] === undefined) openConns.value[first.conn_id] = true
  } catch (e: any) {
    loadErr.value = errText(e)
  }
}

let listSeq = 0
async function loadList() {
  const seq = ++listSeq
  // 请求发起时的筛选快照：q 的 280ms 防抖窗口内 q 可能已经变了而新请求还没发出，
  // 这时旧响应即使后到也必须丢弃（否则会把旧关键词的结果写进当前界面）。
  const key = {
    q: q.value.trim(),
    layer: layer.value,
    conn_id: picked.value.conn_id || '',
    schema: picked.value.schema || '',
  }
  listLoading.value = true
  listErr.value = ''
  try {
    const r = await api.catalog.list(key.q, key.layer, 200, key.conn_id, key.schema)
    if (seq !== listSeq) return
    // 双保险：核对当前筛选仍与发起时一致（覆盖 debounce 尚未触发新请求的窗口）。
    if (
      key.q !== q.value.trim() ||
      key.layer !== layer.value ||
      key.conn_id !== (picked.value.conn_id || '') ||
      key.schema !== (picked.value.schema || '')
    ) return
    items.value = r.items || []
    // total 来自后端同一筛选条件下的 COUNT(*)，不是本地 shown 的长度。
    total.value = r.total ?? items.value.length
  } catch (e: any) {
    if (seq !== listSeq) return
    listErr.value = errText(e)
    items.value = []
    total.value = 0
  } finally {
    if (seq === listSeq) listLoading.value = false
  }
}

function errText(e: any): string {
  const msg = String(e?.message || e)
  if (msg.includes('404') || msg.includes('not found')) return '接口还不存在（404）：后端 v0.9.0 的 /api/catalog 还没实现。'
  if (msg.includes('401')) return '登录已过期，请重新登录。'
  return msg
}

async function refreshAll() {
  refreshing.value = true
  refreshMsg.value = ''
  try {
    const r = await api.catalog.refresh()
    refreshMsg.value = `已刷新：扫描 ${(r as any)?.scanned ?? '—'} 张表，新增 ${(r as any)?.added ?? '—'}，更新 ${(r as any)?.updated ?? '—'}`
    await Promise.all([loadTree(), loadList()])
    toast(refreshMsg.value)
  } catch (e: any) {
    refreshMsg.value = errText(e)
    toastError(e, '刷新目录失败')
  } finally {
    refreshing.value = false
  }
}

function pickConn(c: ConnNode) {
  const on = !openConns.value[c.conn_id]
  openConns.value[c.conn_id] = on
  picked.value = { conn_id: c.conn_id }
}
function pickSchema(c: ConnNode, s: SchemaNode) {
  picked.value = { conn_id: c.conn_id, schema: s.schema }
}
function clearPick() { picked.value = {} }

// ------------------------------- 详情抽屉 ---------------------------------
interface RelRef { id?: number | string; name?: string; tbl?: string; label?: string }
const drawer = ref(false)
const detail = ref<any>(null)
const detailErr = ref('')
const saveErr = ref('')
const saveErrEl = ref<HTMLElement | null>(null)
const detailBusy = ref(false)
const edit = ref({ layer: '', owner: '', sensitivity: '', description: '', tags: '' })

/* ---------- 详情抽屉离开守卫（FE-04）：抽屉内可编辑元数据，脏确认 + 保存中禁止关闭 ---------- */
const detailSnap = useFormSnapshot(() => ({ ...edit.value }))
const { requestClose, closingBlocked: detailClosingBlocked } = useFormDialogGuard({
  open: () => drawer.value,
  busy: () => detailBusy.value,
  isDirty: () => detailSnap.isDirty(),
  label: () => `表详情（${detail.value?.tbl || '加载中'}）`,
  onClose: () => {
    doCloseDetail()
    detailSnap.capture()
  },
})
function focusSaveErr() {
  void nextTick(() => saveErrEl.value?.focus())
}

const layerOptions = ['ODS', 'DWD', 'DWS', 'ADS', 'MART', 'OTHER']
const sensitivityOptions = ['public', 'internal', 'sensitive', 'confidential']

function relList(v: any): RelRef[] {
  if (!Array.isArray(v)) return []
  return v.map((x: any) => (typeof x === 'string' ? { name: x } : x))
}
const relJobs = computed(() => relList(detail.value?.related_jobs ?? detail.value?.jobs))
const relMetrics = computed(() => relList(detail.value?.related_metrics ?? detail.value?.metrics))
const relQuality = computed(() => relList(detail.value?.quality ?? detail.value?.related_quality))

function itemKey(t: CatalogItem) { return `${t.conn_id}/${t.schema}/${t.tbl}` }

let detailSeq = 0
let detailKey = ''
async function openDetail(t: CatalogItem) {
  const seq = ++detailSeq
  const key = itemKey(t)
  detailKey = key
  drawer.value = true
  detail.value = null
  detailErr.value = ''
  saveErr.value = ''
  edit.value = { layer: '', owner: '', sensitivity: '', description: '', tags: '' }
  detailSnap.capture() // 加载中基线为空白；数据到达后再 capture 为真实初值
  try {
    const d = await api.catalog.get(t.conn_id, t.schema, t.tbl)
    // 乱序守卫：只有最后一次点击且抽屉仍打开时才写入详情/编辑表单。
    // 否则 A 表详情晚到会覆盖 B 表，用户可能在 A 的标题下保存 B 的数据。
    if (seq !== detailSeq || !drawer.value || detailKey !== key) return
    detail.value = d
    edit.value = {
      layer: String(d?.layer ?? t.layer ?? ''),
      owner: String(d?.owner ?? t.owner ?? ''),
      sensitivity: String(d?.sensitivity ?? t.sensitivity ?? ''),
      description: String(d?.description ?? t.description ?? ''),
      tags: Array.isArray(d?.tags ?? t.tags) ? (d?.tags ?? t.tags).join(', ') : String(d?.tags ?? t.tags ?? ''),
    }
    detailSnap.capture()
  } catch (e: any) {
    if (seq !== detailSeq || !drawer.value || detailKey !== key) return
    // 详情接口没上时，至少让抽屉显示列表里的已有字段，不要白屏
    detailErr.value = errText(e)
    detail.value = { ...t }
    edit.value = { layer: t.layer || '', owner: t.owner || '', sensitivity: t.sensitivity || '', description: t.description || '', tags: String(t.tags ?? '') }
    detailSnap.capture()
  }
}
function doCloseDetail() {
  // 真正关闭：让在途详情请求失效，避免关掉 A 后很快打开 B 时被 A 的迟到响应覆盖。
  detailSeq++
  detailKey = ''
  drawer.value = false
  detailErr.value = ''
  saveErr.value = ''
}
/** 遮罩 / Esc / 关闭 / 取消统一入口：走脏确认 + 保存中拦截。 */
function closeDetail() {
  void requestClose()
}

async function saveDetail() {
  if (!detail.value || detailBusy.value) return
  detailBusy.value = true
  saveErr.value = ''
  // 后端 catalog.tags 是逗号分隔的 TEXT 字符串（CatalogPut.tags: Option<String>），
  // 不是 string[]；按后端契约提交字符串，否则 PUT 会被 serde 拒绝。
  const tags = edit.value.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean).join(', ')
  const patch = {
    layer: edit.value.layer.trim(),
    owner: edit.value.owner.trim(),
    sensitivity: edit.value.sensitivity.trim(),
    description: edit.value.description.trim(),
    tags,
  }
  try {
    await api.catalog.put(detail.value.conn_id, detail.value.schema, detail.value.tbl, patch)
    Object.assign(detail.value, patch)
    const i = items.value.findIndex((x) => itemKey(x) === itemKey(detail.value))
    if (i >= 0) items.value[i] = { ...items.value[i], ...patch }
    doCloseDetail()
    detailSnap.capture()
    toast('元数据已保存')
  } catch (e: any) {
    saveErr.value = errText(e)
    focusSaveErr()
    toastError(e, '保存元数据失败')
  } finally {
    detailBusy.value = false
  }
}

// -------------------------------- 小工具 ----------------------------------
function fmtTs(v: any): string {
  if (v === undefined || v === null || v === '') return '—'
  const n = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : Date.parse(String(v))
  if (!Number.isFinite(n)) return String(v)
  const d = new Date(n)
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
function tagsOf(t: CatalogItem): string[] {
  const v: any = t.tags
  if (Array.isArray(v)) return v.map(String)
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim())
  return []
}
function sensCls(v?: string): string {
  const s = String(v || '').toLowerCase()
  if (!s) return 'idle'
  if (['confidential', 'secret', '机密', '高'].includes(s)) return 'err'
  if (['sensitive', '敏感', '中'].includes(s)) return 'warn'
  return 'ok'
}
function layerCls(v?: string): string {
  switch (String(v || '').toUpperCase()) {
    case 'ODS': return 'k-ods'
    case 'DWD': return 'k-dwd'
    case 'DWS': return 'k-dws'
    case 'ADS': return 'k-ads'
    default: return 'k-other'
  }
}

onMounted(async () => {
  loading.value = true
  await Promise.all([loadTree(), loadList()])
  loading.value = false
})
</script>

<template>
  <div class="page catalog-page">
    <div class="row wrap" style="gap: 10px; margin-bottom: 12px">
      <div class="grow">
        <h2 class="page-title" style="margin: 0">表资产与治理</h2>
        <div class="small muted" style="margin-top: 4px">
          按连接 / schema 浏览全库表元数据；点表可维护图层、负责人、敏感度和标签，并查看关联任务、指标与质量结果。
        </div>
      </div>
      <button class="btn btn-primary" :disabled="refreshing" @click="refreshAll">
        {{ refreshing ? '刷新中…' : '刷新目录' }}
      </button>
    </div>

    <div v-if="refreshMsg" class="banner small" role="status">{{ refreshMsg }}</div>
    <div v-if="loadErr || listErr" class="banner err small" role="alert">{{ loadErr || listErr }}</div>

    <div class="split">
      <!-- 左：连接 → schema 树 -->
      <aside class="card tree">
        <div class="tree-head">
          <span class="tree-title">数据源</span>
          <button type="button" class="btn btn-sm btn-ghost" :aria-pressed="!picked.conn_id" @click="clearPick">全部</button>
        </div>
        <div v-if="loading && !tree.length" class="empty small" role="status">正在读取目录树…</div>
        <div v-else-if="loadErr && !tree.length" class="empty small" role="alert">目录树读取失败：{{ loadErr }}。可点右上角「刷新目录」重试。</div>
        <div v-else-if="!tree.length" class="empty small">目录为空。先点右上角「刷新目录」扫描一次。</div>
        <div v-else class="tree-body">
          <div v-for="c in tree" :key="c.conn_id" class="conn">
            <button type="button" class="conn-row" :class="{ on: picked.conn_id === c.conn_id && !picked.schema }"
              :aria-pressed="picked.conn_id === c.conn_id && !picked.schema" @click="pickConn(c)">
              <AppIcon name="connections" :size="15" />
              <span class="grow ellip">{{ c.name }}</span>
              <span class="cnt">{{ c.schemas.length }}</span>
            </button>
            <div v-if="openConns[c.conn_id]" class="schemas">
              <button v-for="s in c.schemas" :key="s.schema" type="button" class="schema-row"
                :class="{ on: picked.conn_id === c.conn_id && picked.schema === s.schema }"
                :aria-pressed="picked.conn_id === c.conn_id && picked.schema === s.schema" @click="pickSchema(c, s)">
                <span class="grow ellip mono">{{ s.schema }}</span>
                <span v-if="s.tables !== undefined" class="cnt">{{ s.tables }}</span>
              </button>
              <div v-if="!c.schemas.length" class="small muted" style="padding: 4px 10px">没有 schema</div>
            </div>
          </div>
        </div>
      </aside>

      <!-- 右：表列表 -->
      <section class="card list">
        <div class="list-head">
          <label class="srch">
            <AppIcon name="search" :size="15" class="ico" />
            <input v-model="q" class="input" placeholder="搜索表名 / 描述…" aria-label="搜索表" />
          </label>
          <select v-model="layer" class="select" style="width: 132px" aria-label="按图层过滤">
            <option value="">全部图层</option>
            <option v-for="l in layerOptions" :key="l" :value="l">{{ l }}</option>
          </select>
          <span class="small muted" :title="`当前筛选下共 ${total} 条；页面最多加载 200 条，已显示 ${shown.length} 条`">{{ pickedLabel }} · 已显示 {{ shown.length }} / 共 {{ total }} 条</span>
        </div>

        <div v-if="listLoading" class="empty small">加载中…</div>
        <div v-else class="tbl-wrap">
          <table class="tbl">
            <thead>
              <tr>
                <th>表</th>
                <th>图层</th>
                <th>负责人</th>
                <th>敏感度</th>
                <th>标签</th>
                <th>更新时间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in shown" :key="itemKey(t)" class="pickrow" @click="openDetail(t)">
                <td>
                  <button type="button" class="tname-btn mono" :aria-label="`查看 ${t.tbl} 的元数据`" @click.stop="openDetail(t)">{{ t.tbl }}</button>
                  <div class="small muted ellip">{{ t.conn_id }} · {{ t.schema }}</div>
                </td>
                <td><span class="tag" :class="layerCls(t.layer)">{{ t.layer || '—' }}</span></td>
                <td class="small">{{ t.owner || '—' }}</td>
                <td><span class="pill" :class="sensCls(t.sensitivity)"><span class="dot" />{{ t.sensitivity || '未标注' }}</span></td>
                <td class="small">
                  <span v-for="tg in tagsOf(t).slice(0, 3)" :key="tg" class="tag mini-tag">{{ tg }}</span>
                  <span v-if="!tagsOf(t).length" class="muted">—</span>
                </td>
                <td class="small muted">{{ fmtTs(t.updated_at) }}</td>
              </tr>
              <tr v-if="!shown.length">
                <td colspan="6" class="empty">
                  {{ listErr ? '列表读取失败，未显示任何表数据。' : (q || picked.conn_id ? '没有匹配的表。' : '还没有任何表元数据。点右上角「刷新目录」扫描。') }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <!-- 详情抽屉：chrome 玻璃 + 内部 surface 表单，禁止玻璃套玻璃 -->
    <div v-if="drawer" class="overlay" v-sheet="requestClose" @click.self="requestClose">
      <aside class="sheet drawer">
        <div class="sheet-head">
          <div>
            <h2 class="mono" style="font-size: var(--fs-lg)">{{ detail?.tbl || '表详情' }}</h2>
            <p class="sub mono">{{ detail?.conn_id }} · {{ detail?.schema }}</p>
          </div>
          <div class="spacer" />
          <button type="button" class="btn btn-ghost btn-sm" :disabled="detailClosingBlocked()" @click="closeDetail">关闭</button>
        </div>
        <div class="sheet-body">
          <div v-if="detailErr" class="banner err small" role="alert">{{ detailErr }}（展示的是列表已有字段，可能不是最新）</div>
          <div v-if="saveErr" ref="saveErrEl" class="banner err small save-err" role="alert" tabindex="-1">{{ saveErr }}</div>

          <div class="panel sec">
            <div class="sec-title">元数据</div>
            <fieldset class="plain-fieldset" :disabled="detailBusy">
            <div class="grid2">
              <label class="field"><span>图层</span>
                <select v-model="edit.layer" class="select">
                  <option value="">未标注</option>
                  <option v-for="l in layerOptions" :key="l" :value="l">{{ l }}</option>
                </select>
              </label>
              <label class="field"><span>负责人</span>
                <input v-model="edit.owner" class="input" placeholder="例如 data-eng" />
              </label>
              <label class="field"><span>敏感度</span>
                <input v-model="edit.sensitivity" class="input" list="sens-list" placeholder="public / internal / sensitive / confidential" />
                <datalist id="sens-list">
                  <option v-for="s in sensitivityOptions" :key="s" :value="s" />
                </datalist>
              </label>
              <label class="field"><span>标签（逗号分隔）</span>
                <input v-model="edit.tags" class="input" placeholder="核心, 财务, 日更" />
              </label>
            </div>
            <label class="field" style="margin-top: 10px"><span>描述</span>
              <textarea v-model="edit.description" class="textarea" rows="3" placeholder="这张表是什么、口径、更新节奏…" />
            </label>
            </fieldset>
          </div>

          <div class="panel sec">
            <div class="sec-title">关联任务</div>
            <div v-if="relJobs.length" class="chips">
              <span v-for="j in relJobs" :key="String(j.id ?? j.name)" class="tag">{{ j.name || j.label || ('#' + j.id) }}</span>
            </div>
            <div v-else class="small muted">没有任务数据流经这张表。</div>
          </div>

          <div class="panel sec">
            <div class="sec-title">关联指标</div>
            <div v-if="relMetrics.length" class="chips">
              <span v-for="m in relMetrics" :key="String(m.id ?? m.name)" class="tag">{{ m.name || m.label || ('#' + m.id) }}</span>
            </div>
            <div v-else class="small muted">没有指标建在这张表上。</div>
          </div>

          <div class="panel sec">
            <div class="sec-title">质量结果</div>
            <div v-if="relQuality.length" class="chips">
              <span v-for="qq in relQuality" :key="String(qq.id ?? qq.name)" class="tag">{{ qq.name || qq.label || ('#' + qq.id) }}</span>
            </div>
            <div v-else class="small muted">没有质量检查绑定这张表。</div>
          </div>
        </div>
        <div class="sheet-foot">
          <button type="button" class="btn" :disabled="detailClosingBlocked()" @click="closeDetail">取消</button>
          <button class="btn btn-primary" :disabled="detailBusy" @click="saveDetail">{{ detailBusy ? '保存中…' : '保存元数据' }}</button>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.banner {
  padding: 9px 12px;
  border-radius: var(--r-md);
  background: rgba(82, 111, 93, .07);
  border: 1px solid rgba(82, 111, 93, .16);
  color: var(--ink-2);
  margin-bottom: 10px;
}
.banner.err { background: rgba(192, 54, 44, .07); border-color: rgba(192, 54, 44, .22); color: var(--err-ink, #c0362c); }

.split { display: grid; grid-template-columns: 286px minmax(0, 1fr); gap: 14px; align-items: start; }
.tree { padding: 10px; position: sticky; top: 88px; max-height: calc(100vh - 120px); display: flex; flex-direction: column; }
.tree-head { display: flex; align-items: center; padding: 2px 4px 8px; }
.tree-title { font-size: var(--fs-sm); font-weight: 600; color: var(--ink-2); letter-spacing: .02em; }
.tree-body { overflow: auto; padding-right: 2px; }
.conn { margin-bottom: 2px; }
.conn-row, .schema-row {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 8px 10px; border: 0; background: transparent; cursor: pointer;
  border-radius: var(--r-sm); text-align: left; color: var(--ink); font-size: var(--fs-md);
}
.conn-row:hover, .schema-row:hover { background: var(--hover, rgba(15, 23, 42, .05)); }
.conn-row.on, .schema-row.on { background: rgba(82, 111, 93, .1); color: var(--accent); }
.conn-row:active, .schema-row:active { transform: scale(.985); box-shadow: inset 0 1px 2px rgba(15, 23, 42, .12); }
.conn-row:focus-visible, .schema-row:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.conn-row { font-weight: 560; }
.schemas { margin-left: 10px; padding-left: 8px; border-left: 1px solid var(--line, rgba(15, 23, 42, .1)); }
.schema-row { font-size: var(--fs-sm); padding: 6px 9px; }
.cnt { font-size: var(--fs-xs); color: var(--muted); font-variant-numeric: tabular-nums; }
.ellip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.list { padding: 0; overflow: hidden; }
.list-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--hairline); flex-wrap: wrap; }
.srch { position: relative; flex: 1; min-width: 180px; }
.srch .ico { position: absolute; left: 11px; top: 50%; transform: translateY(-50%); color: var(--muted); font-size: 15px; }
.srch .input { padding-left: 30px; }
.tbl-wrap { overflow-x: auto; }
/* 空状态放在 <td> 里：保持 table-cell（不要沿用全局 .empty 的 grid），留出上下呼吸空间。 */
.tbl td.empty { padding: 28px 14px; height: auto; color: var(--muted); text-align: center; line-height: 1.6; }
/* 纵向滚动已交给外层 main.view：表在卡片内、上方有标题栏，表头若仍 sticky 会钻到浮动顶栏下方（同 Settings） */
.tbl th { position: static; }
.pickrow { cursor: pointer; }
.pickrow:hover td { background: var(--hover, rgba(15, 23, 42, .03)); }
.tname-btn {
  display: block; max-width: 100%; padding: 0; border: 0; background: transparent;
  color: var(--ink); font-weight: 540; font-size: var(--fs-md); line-height: inherit;
  text-align: left; cursor: pointer; border-radius: 5px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.tname-btn:hover { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.tname-btn:active { opacity: .72; }
.tname-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.mini-tag { font-size: var(--fs-xs); margin-right: 4px; }
.tag.k-ods { color: #0f9d68; background: rgba(15, 157, 104, .1); border-color: rgba(15, 157, 104, .25); }
.tag.k-dwd { color: #526f5d; background: rgba(82, 111, 93, .1); border-color: rgba(82, 111, 93, .25); }
.tag.k-dws { color: #6f7f68; background: rgba(138, 123, 92, .1); border-color: rgba(138, 123, 92, .25); }
.tag.k-ads { color: #b45309; background: rgba(180, 83, 9, .1); border-color: rgba(180, 83, 9, .25); }
.tag.k-other { color: var(--ink-2); background: var(--surface-3, rgba(15, 23, 42, .06)); border-color: var(--line); }

.drawer { position: fixed; right: 14px; top: 14px; bottom: 14px; width: min(560px, calc(100vw - 28px)); max-height: none; display: flex; flex-direction: column; animation: none; }
.plain-fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.save-err:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.sec { margin-bottom: 12px; padding: 12px; }
.sec-title { font-size: var(--fs-sm); font-weight: 600; color: var(--ink-2); margin-bottom: 10px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.sub { margin: 4px 0 0; font-size: var(--fs-sm); color: var(--muted); }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

@media (max-width: 980px) {
  .split { grid-template-columns: 1fr; }
  .tree { position: static; max-height: 260px; }
}
@media (max-width: 620px) {
  .grid2 { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
}
</style>
