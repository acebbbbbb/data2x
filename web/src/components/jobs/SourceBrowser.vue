<script setup lang="ts">
// P2-03 源对象选择器：
// - 表 / 视图 / 存储过程 分开；表用于加入同步列表，视图 / 存储过程用于「发现依赖表并加入」；
// - 搜索走服务端（q 传给 tables / objects 接口，带 limit/offset），结果分页「加载更多」；
// - 用请求序号丢弃过期响应（快速改关键词 / 切 schema 时不会串结果）；
// - 视图 / 存储过程仅 HANA 支持（后端 objects / object-deps 接口只支持 HANA）。
// 缺口（如实告知）：后端对象接口只有 q + limit + offset，没有排序参数、没有 kind 之外的类型筛选、
// 没有「仅显示未选中」；搜索为名称包含匹配（非全文/模糊），且没有取消请求的信号。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from '../AppIcon.vue'
import { api, type DepResult, type DepTable, type HanaObject, type TableInfo } from '../../api'
import { BROWSER_PAGE_SIZE, objectsPaged, tablesPaged } from '../../lib/jobsApi'
import { fmtInt } from '../../lib/format'

type Tab = 'table' | 'view' | 'procedure'

interface BrowserRow {
  key: string
  schema: string
  name: string
  kind: Tab
  rows?: number | null
  objectType?: string
  valid?: boolean
  comment?: string | null
}

const props = withDefaults(
  defineProps<{
    connId: number
    schema: string
    /** 连接类型（大写 HANA / MYSQL / DORIS）；只有 HANA 有视图 / 存储过程。 */
    sourceKind?: string
    /** 已选表的 `${schema}.${name}` 集合。 */
    selectedKeys?: string[]
    disabled?: boolean
  }>(),
  { sourceKind: '', selectedKeys: () => [], disabled: false },
)

const emit = defineEmits<{
  (e: 'pick', t: TableInfo): void
  (e: 'unpick', t: { schema: string; name: string }): void
  (e: 'add-deps', tables: DepTable[]): void
}>()

const PAGE = BROWSER_PAGE_SIZE
const isHana = computed(() => String(props.sourceKind || '').toLowerCase() === 'hana')
const tabs = computed<{ id: Tab; label: string }[]>(() => [
  { id: 'table', label: '表' },
  ...(isHana.value ? [{ id: 'view' as Tab, label: '视图' }, { id: 'procedure' as Tab, label: '存储过程' }] : []),
])

const tab = ref<Tab>('table')
function setTab(id: Tab) {
  if (props.disabled || tab.value === id) return
  tab.value = id
}
/** tablist 键盘（对照 DataApi.vue）：←/→ 循环切换、Home/End 跳首尾，roving tabindex 对应由模板绑定。 */
function onTabKey(e: KeyboardEvent) {
  const key = e.key
  if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
  const current = e.currentTarget as HTMLElement | null
  if (!current) return
  const list = Array.from(current.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])') || [])
  const idx = list.indexOf(current as HTMLButtonElement)
  if (idx < 0 || !list.length) return
  let next: number
  if (key === 'ArrowRight') next = (idx + 1) % list.length
  else if (key === 'ArrowLeft') next = (idx - 1 + list.length) % list.length
  else if (key === 'Home') next = 0
  else next = list.length - 1
  e.preventDefault()
  const target = list[next]
  const nextId = (target?.dataset.tabId as Tab | undefined) || tabs.value[next]?.id
  if (nextId) tab.value = nextId
  target?.focus()
}
const q = ref('')
const appliedQ = ref('')
const items = ref<BrowserRow[]>([])
const total = ref(0)
const exhausted = ref(false)
const loading = ref(false)
const loadingMore = ref(false)
const err = ref('')
const moreErr = ref('')

let seq = 0
let depSeq = 0
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let disposed = false

const selectedSet = computed(() => new Set(props.selectedKeys || []))
const ready = computed(() => !!props.connId && !!props.schema)
const tabLabel = computed(() => (tab.value === 'table' ? '表' : tab.value === 'view' ? '视图' : '存储过程'))
const placeholder = computed(() =>
  tab.value === 'table' ? '搜索表名，如 VBAK（服务端搜索）' : tab.value === 'view' ? '搜索视图名，如 Z_VBAP' : '搜索存储过程名，如 Z_STOCK',
)
const hasMore = computed(() => !exhausted.value && !loading.value && !err.value && items.value.length < total.value)
const countText = computed(() => {
  if (loading.value) return '搜索中…'
  if (err.value) return ''
  if (!ready.value) return '先选择源连接与 Schema'
  if (!total.value) return '共 0 项'
  if (hasMore.value) return `共 ${total.value} 项 · 已显示 ${items.value.length} 项（每页 ${PAGE} 条，服务端分页）`
  return `共 ${total.value} 项 · 已全部显示`
})

function kindLabel(row: BrowserRow): string {
  if (row.kind === 'table') return '表'
  if (row.kind === 'view') return row.objectType ? `视图 · ${row.objectType}` : '视图'
  return row.objectType ? `存储过程 · ${row.objectType}` : '存储过程'
}

function rowSelected(row: BrowserRow): boolean {
  return selectedSet.value.has(`${row.schema}.${row.name}`)
}

function togglePick(row: BrowserRow) {
  if (props.disabled || loading.value || loadingMore.value) return
  if (rowSelected(row)) emit('unpick', { schema: row.schema, name: row.name })
  else emit('pick', { schema: row.schema, name: row.name, kind: 'table', rows: row.rows ?? null, comment: row.comment ?? '' } as TableInfo)
}

function clearTimer() {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
}

function closeDeps() {
  depSeq++
  depFor.value = null
  depRes.value = null
  depErr.value = ''
  depLoading.value = false
}

async function runSearch(reset: boolean) {
  if (!ready.value) {
    items.value = []
    total.value = 0
    err.value = ''
    loading.value = false
    loadingMore.value = false
    return
  }
  const my = ++seq
  const myTab = tab.value
  const offset = reset ? 0 : items.value.length
  if (reset) {
    loading.value = true
    loadingMore.value = false
    err.value = ''
    moreErr.value = ''
    items.value = []
    total.value = 0
  } else {
    loadingMore.value = true
    moreErr.value = ''
  }
  try {
    let rows: BrowserRow[]
    let reported = 0
    if (myTab === 'table') {
      const r = await tablesPaged(props.connId, props.schema, appliedQ.value, offset, PAGE)
      if (disposed || my !== seq) return
      rows = (r.items || []).map((t: TableInfo) => ({
        key: `${t.schema}.${t.name}`,
        schema: t.schema,
        name: t.name,
        kind: 'table' as Tab,
        rows: t.rows ?? null,
        comment: t.comment ?? '',
      }))
      reported = Number(r.total) || 0
    } else {
      const r = await objectsPaged(props.connId, props.schema, myTab, appliedQ.value, offset, PAGE)
      if (disposed || my !== seq) return
      rows = (r.items || []).map((o: HanaObject) => ({
        key: `${o.schema}.${o.name}|${myTab}`,
        schema: o.schema,
        name: o.name,
        kind: myTab,
        objectType: o.object_type || '',
        valid: o.valid,
      }))
      reported = Number(r.total) || 0
    }
    if (reset) {
      items.value = rows
      exhausted.value = rows.length < PAGE
    } else {
      // 去重（翻页期间有新对象插入时 offset 可能重叠）
      const seen = new Set(items.value.map((r) => r.key))
      const fresh = rows.filter((r) => !seen.has(r.key))
      items.value = [...items.value, ...fresh]
      exhausted.value = rows.length < PAGE || fresh.length === 0
    }
    total.value = Math.max(reported, items.value.length)
  } catch (e: any) {
    if (disposed || my !== seq) return
    if (reset) err.value = e?.message || '搜索失败'
    else moreErr.value = e?.message || '加载更多失败'
  } finally {
    if (my === seq) {
      loading.value = false
      loadingMore.value = false
    }
  }
}

function restart() {
  clearTimer()
  q.value = ''
  appliedQ.value = ''
  closeDeps()
  err.value = ''
  moreErr.value = ''
  void runSearch(true)
}

function applyNow() {
  if (props.disabled || !ready.value) return
  clearTimer()
  const nq = q.value.trim()
  if (nq === appliedQ.value && !err.value && !loading.value) return
  appliedQ.value = nq
  closeDeps()
  void runSearch(true)
}

function clearQ() {
  if (props.disabled) return
  q.value = ''
  applyNow()
}

function retry() {
  if (err.value) {
    void runSearch(true)
  } else if (moreErr.value) {
    void runSearch(false)
  }
}

watch(q, (v) => {
  clearTimer()
  const nq = v.trim()
  if (nq === appliedQ.value && !err.value) return
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    if (disposed) return
    appliedQ.value = nq
    closeDeps()
    void runSearch(true)
  }, 240)
})

// 切连接 / 切 schema / 切对象类型：重置关键词、列表与依赖面板，再按新条件搜索。
watch(
  () => [props.connId, props.schema, tab.value] as const,
  () => {
    if (!isHana.value && tab.value !== 'table') {
      tab.value = 'table'
      return
    }
    restart()
  },
)

// 源连接类型变化时，非 HANA 回落到「表」页签。
watch(isHana, (v) => {
  if (!v && tab.value !== 'table') tab.value = 'table'
})

// ── 视图 / 存储过程 → 依赖发现（后端 object-deps，仅 HANA） ─────────────────
const depFor = ref<BrowserRow | null>(null)
const depRes = ref<DepResult | null>(null)
const depLoading = ref(false)
const depErr = ref('')

async function loadDeps(row: BrowserRow) {
  const my = ++depSeq
  depLoading.value = true
  depErr.value = ''
  depRes.value = null
  try {
    const r = await api.conns.objectDeps(props.connId, row.schema, row.name)
    if (disposed || my !== depSeq) return
    depRes.value = r
  } catch (e: any) {
    if (disposed || my !== depSeq) return
    depErr.value = e?.message || '读取依赖失败'
  } finally {
    if (my === depSeq) depLoading.value = false
  }
}

function openDeps(row: BrowserRow) {
  if (props.disabled) return
  if (depFor.value?.key === row.key) {
    closeDeps()
    return
  }
  depFor.value = row
  void loadDeps(row)
}

function depSelected(d: DepTable): boolean {
  return selectedSet.value.has(`${d.schema}.${d.name}`)
}

function addDep(d: DepTable) {
  if (depSelected(d)) return
  emit('add-deps', [d])
}

function addAllDeps() {
  const list = (depRes.value?.items || []).filter((d) => !depSelected(d))
  if (list.length) emit('add-deps', list)
}

// 这个组件在「源连接 + Schema 都已选」后才由 v-else 挂载：挂载时 props 已经是最终值，
// 不会触发下面的 watch。必须在 onMounted 主动拉第一页，否则首屏永远是「共 0 项」。
onMounted(() => {
  if (ready.value) restart()
})

onBeforeUnmount(() => {
  disposed = true
  seq++
  depSeq++
  clearTimer()
})
</script>

<template>
  <div class="sb" :aria-busy="loading || loadingMore" :data-sb-disabled="props.disabled ? '1' : '0'">
    <div class="sb-top">
      <div class="segmented sb-tabs" role="tablist" aria-label="源对象类型">
        <button
          v-for="t in tabs"
          :id="`sb-tab-${t.id}`"
          :key="t.id"
          type="button"
          role="tab"
          class="seg"
          :class="{ on: tab === t.id }"
          :aria-selected="tab === t.id"
          :aria-controls="`sb-panel-${t.id}`"
          :tabindex="tab === t.id ? 0 : -1"
          :disabled="props.disabled"
          :data-tab-id="t.id"
          @click="setTab(t.id)"
          @keydown="onTabKey"
        >
          {{ t.label }}
        </button>
      </div>
      <span v-if="!isHana" class="sb-tip">视图 / 存储过程依赖发现仅支持 HANA 源</span>
    </div>

    <div :id="`sb-panel-${tab}`" class="sb-panel" role="tabpanel" :aria-labelledby="`sb-tab-${tab}`">
    <form class="sb-search" role="search" @submit.prevent="applyNow">
      <span class="sb-search-ico" aria-hidden="true"><AppIcon name="search" :size="15" /></span>
      <input
        v-model="q"
        class="sb-input"
        type="search"
        autocomplete="off"
        spellcheck="false"
        :placeholder="placeholder"
        :aria-label="`搜索${tabLabel}`"
        :disabled="!ready || props.disabled"
      />
      <button v-if="q" type="button" class="sb-clear" aria-label="清空搜索" :disabled="props.disabled" @click="clearQ">
        <AppIcon name="close" :size="12" />
      </button>
    </form>

    <!-- 加载中（首次 / 切换条件） -->
    <div v-if="loading" class="sb-state" role="status">
      <span class="sb-spin" aria-hidden="true" />
      正在搜索{{ tabLabel }}…
    </div>

    <!-- 搜索失败：保留错误原文 + 重试；不静默展示空列表 -->
    <div v-else-if="err" class="sb-state sb-err" role="alert">
      <AppIcon name="warning" :size="16" />
      <div class="sb-err-txt">
        <strong>搜索失败</strong>
        <span>{{ err }}</span>
      </div>
      <button type="button" class="btn btn-sm" @click="retry">重试</button>
    </div>

    <template v-else>
      <ul class="sb-list" role="list" :aria-label="`${tabLabel}搜索结果`">
        <li v-for="row in items" :key="row.key" class="sb-li">
          <!-- 表：点击即加入 / 移出同步列表 -->
          <button
            v-if="row.kind === 'table'"
            type="button"
            class="sb-row"
            :class="{ on: rowSelected(row) }"
            :aria-pressed="rowSelected(row)"
            :disabled="props.disabled"
            :title="rowSelected(row) ? '点击从同步列表移出' : '点击加入同步列表'"
            @click="togglePick(row)"
          >
            <span class="sb-check" aria-hidden="true">
              <AppIcon v-if="rowSelected(row)" name="check" :size="12" />
            </span>
            <span class="sb-main">
              <span class="sb-name">{{ row.name }}</span>
              <span class="sb-meta">
                <span class="sb-kind">{{ kindLabel(row) }}</span>
                <template v-if="row.comment"> · {{ row.comment }}</template>
              </span>
            </span>
            <span class="sb-side">
              <span v-if="rowSelected(row)" class="sb-sel">已选</span>
              <span v-if="row.rows != null" class="sb-rows">{{ fmtInt(row.rows) }} 行</span>
            </span>
          </button>

          <!-- 视图 / 存储过程：点击展开依赖表 -->
          <template v-else>
            <button
              type="button"
              class="sb-row sb-obj"
              :class="{ open: depFor?.key === row.key }"
              :aria-expanded="depFor?.key === row.key"
              :disabled="props.disabled"
              :title="depFor?.key === row.key ? '收起依赖' : '查看它引用的表'"
              @click="openDeps(row)"
            >
              <span class="sb-caret" aria-hidden="true">
                <AppIcon :name="depFor?.key === row.key ? 'chevron-down' : 'chevron-right'" :size="13" />
              </span>
              <span class="sb-main">
                <span class="sb-name">{{ row.name }}</span>
                <span class="sb-meta">
                  <span class="sb-kind">{{ kindLabel(row) }}</span>
                  <template v-if="row.valid === false"> · <span class="sb-invalid">无效对象</span></template>
                </span>
              </span>
              <span class="sb-side"><span class="sb-link">{{ depFor?.key === row.key ? '收起' : '查看依赖' }}</span></span>
            </button>

            <div v-if="depFor?.key === row.key" class="sb-deps" role="region" :aria-label="`${row.name} 的依赖`">
              <div v-if="depLoading" class="sb-deps-state" role="status">
                <span class="sb-spin" aria-hidden="true" /> 正在解析 {{ row.name }} 的依赖…
              </div>
              <div v-else-if="depErr" class="sb-deps-state sb-err" role="alert">
                <AppIcon name="warning" :size="15" />
                <div class="sb-err-txt"><strong>依赖读取失败</strong><span>{{ depErr }}</span></div>
                <button type="button" class="btn btn-sm" @click="loadDeps(row)">重试</button>
              </div>
              <template v-else-if="depRes">
                <div class="sb-deps-head">
                  <div class="sb-deps-title">
                    依赖表 <span class="sb-deps-n">{{ depRes.items?.length || 0 }} 张</span>
                    <span v-if="!depRes.items?.length" class="sb-muted">没有发现可加入的依赖表</span>
                  </div>
                  <button
                    v-if="depRes.items?.length"
                    type="button"
                    class="btn btn-sm"
                    :disabled="props.disabled || !depRes.items.some((d) => !depSelected(d))"
                    @click="addAllDeps"
                  >
                    <AppIcon name="plus" :size="13" /> 全部加入
                  </button>
                </div>
                <ul v-if="depRes.items?.length" class="sb-dep-list" role="list">
                  <li v-for="d in depRes.items" :key="`${d.schema}.${d.name}`" class="sb-dep">
                    <span class="sb-dep-name mono">{{ d.schema }}.{{ d.name }}</span>
                    <span class="sb-dep-meta">
                      <span v-if="d.kind" class="sb-kind">{{ d.kind }}</span>
                      <span v-if="d.rows != null" class="sb-rows">{{ fmtInt(d.rows) }} 行</span>
                    </span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      :disabled="props.disabled || depSelected(d)"
                      :aria-label="depSelected(d) ? `${d.name} 已在同步列表` : `加入 ${d.name}`"
                      @click="addDep(d)"
                    >
                      {{ depSelected(d) ? '已选' : '加入' }}
                    </button>
                  </li>
                </ul>
                <p v-if="depRes.unresolved?.length" class="sb-unresolved">
                  <AppIcon name="warning" :size="13" />
                  无法解析（未列为依赖）：<span class="mono">{{ depRes.unresolved.join('、') }}</span>
                </p>
                <p class="sb-deps-note">依赖来自 HANA 对象定义；动态 SQL（EXEC / EXECUTE IMMEDIATE）里的表无法静态发现，请人工核对。</p>
              </template>
            </div>
          </template>
        </li>

        <li v-if="!items.length" class="sb-empty">
          <template v-if="appliedQ">没有匹配「{{ appliedQ }}」的{{ tabLabel }}</template>
          <template v-else>当前 Schema 下没有{{ tabLabel }}</template>
          <span class="sb-empty-sub">{{ appliedQ ? '换个关键词，或清空搜索查看全部。' : '可在上方切换 Schema 后重试。' }}</span>
        </li>
      </ul>

      <div v-if="moreErr" class="sb-moreerr" role="alert">
        <AppIcon name="warning" :size="14" />
        <span>加载更多失败：{{ moreErr }}</span>
        <button type="button" class="btn btn-sm" @click="retry">重试</button>
      </div>

      <div class="sb-foot">
        <span class="sb-count" role="status">{{ countText }}</span>
        <button v-if="hasMore" type="button" class="btn btn-sm" :disabled="loadingMore || props.disabled" @click="runSearch(false)">
          {{ loadingMore ? '加载中…' : `加载更多（还有 ${Math.max(0, total - items.length)} 项）` }}
        </button>
      </div>
    </template>
    </div>
  </div>
</template>

<style scoped>
.sb {
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.sb-top {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.sb-tabs {
  align-self: flex-start;
}
.sb-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.sb-tip {
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.4;
}
.sb-search {
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: var(--r-sm);
  background: var(--surface);
  border: 1px solid var(--line-strong);
  padding: 0 8px 0 10px;
  min-height: 36px;
  transition: border-color 0.15s var(--ease), box-shadow 0.15s var(--ease);
}
.sb-search:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.sb-search-ico {
  display: inline-flex;
  color: var(--muted);
  flex: 0 0 auto;
}
.sb-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  height: 34px;
  font: inherit;
  font-size: var(--fs-sm);
  color: var(--ink);
}
.sb-input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 6px;
}
.sb-input::-webkit-search-cancel-button {
  display: none;
}
.sb-clear {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--capsule);
  background: var(--hover);
  color: var(--ink-2);
  display: grid;
  place-items: center;
  cursor: pointer;
}
.sb-clear:hover {
  background: var(--line-strong);
}
.sb-clear:active {
  transform: scale(0.94);
}
.sb-clear:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.sb-state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 16px 10px;
  font-size: var(--fs-sm);
  color: var(--muted);
  min-height: 96px;
  justify-content: center;
  flex-wrap: wrap;
  text-align: center;
}
.sb-err {
  color: var(--err-ink);
  justify-content: flex-start;
  text-align: left;
}
.sb-err-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 120px;
  min-width: 0;
  font-size: var(--fs-sm);
}
.sb-err-txt span {
  overflow-wrap: anywhere;
  color: var(--ink-2);
  line-height: 1.5;
}
.sb-spin {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: sb-spin 0.8s linear infinite;
  flex: 0 0 auto;
}
@keyframes sb-spin {
  to {
    transform: rotate(360deg);
  }
}
.sb-list {
  list-style: none;
  margin: 0;
  padding: 4px;
  max-height: 300px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border-radius: var(--r-sm);
  background: var(--surface);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sb-li {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.sb-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 40px;
  padding: 6px 8px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  font: inherit;
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  transition: background 0.12s var(--ease), transform 0.12s var(--ease);
}
.sb-row:hover:not(:disabled) {
  background: var(--hover);
}
.sb-row:active:not(:disabled) {
  transform: scale(0.985);
  background: var(--accent-soft);
}
.sb-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.sb-row:disabled {
  opacity: 0.6;
  cursor: default;
}
.sb-row.on {
  background: var(--accent-soft);
}
.sb-check,
.sb-caret {
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  color: var(--accent);
}
.sb-check {
  border: 1.5px solid var(--line-strong);
  background: var(--surface);
}
.sb-row.on .sb-check {
  border-color: transparent;
  background: var(--accent);
  color: #fff;
}
.sb-caret {
  color: var(--muted);
}
.sb-row.sb-obj.open .sb-caret {
  color: var(--accent);
}
.sb-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.sb-name {
  font-size: var(--fs-sm);
  font-weight: 560;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.sb-meta {
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.sb-kind {
  display: inline-block;
  padding: 0 6px;
  border-radius: var(--capsule);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--ink-2);
  font-size: 11px;
  line-height: 17px;
  white-space: nowrap;
}
.sb-invalid {
  color: var(--err-ink);
}
.sb-side {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  white-space: nowrap;
}
.sb-rows {
  font-size: var(--fs-xs);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.sb-sel {
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
}
.sb-link {
  font-size: var(--fs-xs);
  color: var(--accent);
  font-weight: 560;
}
.sb-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 26px 12px;
  font-size: var(--fs-sm);
  color: var(--ink-2);
  text-align: center;
  list-style: none;
}
.sb-empty-sub {
  font-size: var(--fs-xs);
  color: var(--muted);
}
.sb-deps {
  margin: 2px 4px 6px 28px;
  padding: 10px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.sb-deps-state {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-sm);
  color: var(--muted);
  padding: 6px 2px;
  flex-wrap: wrap;
}
.sb-deps-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sb-deps-title {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.sb-deps-n {
  font-weight: 500;
  color: var(--muted);
  font-size: var(--fs-xs);
}
.sb-muted {
  color: var(--muted);
  font-weight: 400;
  font-size: var(--fs-xs);
}
.sb-dep-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sb-dep {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 3px 2px;
  flex-wrap: wrap;
}
.sb-dep-name {
  flex: 1 1 120px;
  min-width: 0;
  font-size: var(--fs-xs);
  color: var(--ink);
  overflow-wrap: anywhere;
}
.sb-dep-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.sb-unresolved {
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--warn-ink);
  line-height: 1.5;
  display: flex;
  align-items: flex-start;
  gap: 5px;
  overflow-wrap: anywhere;
}
.sb-deps-note {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--muted);
}
.sb-moreerr {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: var(--fs-xs);
  color: var(--err-ink);
  padding: 0 2px;
}
.sb-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-height: 30px;
  padding: 0 2px;
}
.sb-count {
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.45;
  flex: 1 1 140px;
  min-width: 0;
}
@media (max-width: 420px) {
  .sb-list {
    max-height: 260px;
  }
  .sb-deps {
    margin-left: 4px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sb,
  .sb * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
  .sb-spin {
    animation: none;
  }
  .sb-row:active:not(:disabled) {
    transform: none;
  }
}
</style>
