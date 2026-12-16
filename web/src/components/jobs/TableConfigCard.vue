<script setup lang="ts">
// 单张源表的配置卡（每张表一份：目标表、建表/已有表、字段、WHERE、同步模式、先删后写、关联、派生列）。
// 控件直接 v-model 到父级传入的草稿表对象（响应式嵌套字段），结构性动作（增删/切换/对齐）用事件交还父级。
import { computed, getCurrentInstance, ref } from 'vue'
import AppIcon from '../AppIcon.vue'
import type { ColumnMapRow, TableInfo } from '../../api'
import type { JobTableDraft } from '../../lib/jobs'
import { fmtInt } from '../../lib/format'

interface ExistInfo {
  matched: number
  total: number
  missing: string[]
  error?: string
}

const props = withDefaults(
  defineProps<{
    table: JobTableDraft
    index: number
    isMain: boolean
    isHana: boolean
    mapRows: ColumnMapRow[]
    mapLoading: boolean
    mapError: string
    exist: ExistInfo | null
    targetTables: TableInfo[]
    targetTablesLoading: boolean
    targetTablesError: string
    targetConnName: string
    targetDb: string
    rowCount: number | null | undefined
    mapsLoading?: boolean
    openCols: boolean
    linkTargets: string[]
  }>(),
  { mapsLoading: false },
)

const emit = defineEmits<{
  (e: 'remove'): void
  (e: 'set-create', v: boolean): void
  (e: 'apply-existing'): void
  (e: 'reload-targets'): void
  (e: 'toggle-open'): void
  (e: 'toggle-col', src: string): void
  (e: 'all-cols'): void
  (e: 'no-cols'): void
  (e: 'retry-map'): void
  (e: 'set-mode', m: 'full' | 'slice'): void
  (e: 'enable-link'): void
}>()

const uid = getCurrentInstance()?.uid ?? Math.floor(Math.random() * 1e6)
const targetListId = `tc-targets-${uid}`
const sliceListId = `tc-slicecols-${uid}`
const showExtra = ref(false)

const table = computed(() => props.table)
const label = computed(() => `${props.isMain ? '主表' : `子表 ${props.index + 1}`} · ${props.table.source_table}`)
const rowText = computed(() => {
  if (props.rowCount === undefined) return '行数读取中…'
  if (props.rowCount === null) return '行数未知'
  return `源表约 ${fmtInt(props.rowCount)} 行`
})

/** 映射行：优先用 column-map 的结果；失败时回退到已保存的映射（至少能看已选字段，不能勾选）。 */
const rows = computed<ColumnMapRow[]>(() => {
  if (props.mapRows.length) return props.mapRows
  return props.table.columns.map((c) => ({
    name: c.src,
    source_type: c.data_type || '',
    doris_type: c.data_type || '',
    nullable: true,
    key: false,
  }))
})
const rowsKnown = computed(() => props.mapRows.length > 0)
const canToggle = computed(() => !props.mapLoading && !props.mapError && rows.value.length > 0 && (rowsKnown.value || !props.table.all_columns))

const picked = computed(() => new Set(props.table.columns.map((c) => c.src)))
function isPicked(name: string): boolean {
  return props.table.all_columns || picked.value.has(name)
}

const colSummary = computed(() => {
  if (props.mapLoading && !rows.value.length) return '读取字段中…'
  if (props.mapError && !rows.value.length) return '字段读取失败'
  if (!rows.value.length) return props.table.all_columns ? '全部列' : '0 列'
  if (props.table.all_columns) return `全部 ${rows.value.length} 列`
  return `${props.table.columns.length} / ${rows.value.length} 列`
})
const colHint = computed(() => {
  if (props.mapLoading) return '正在读取源表字段…'
  if (props.mapError) return props.mapRows.length ? '' : '源表字段读取失败，暂时只能保留当前映射；可重试读取。'
  if (props.table.all_columns) {
    return rowsKnown.value
      ? '当前同步全部源列；取消勾选某一列会改为「只同步勾选的列」。'
      : '当前同步全部源列。'
  }
  return '只同步勾选的列；可按需改目标列名。'
})

function setCreate(v: boolean) {
  if (v === props.table.create_table) return
  emit('set-create', v)
}

function setMode(m: 'full' | 'slice') {
  if (m === 'slice' && !props.isHana) return
  if (m === props.table.load_mode) return
  emit('set-mode', m)
}

const targetTableNames = computed(() => props.targetTables.map((t) => t.name))
const currentTargetMissing = computed(
  () =>
    props.table.create_table &&
    !!props.table.target_table.trim() &&
    targetTableNames.value.some((n) => n.toLowerCase() === props.table.target_table.trim().toLowerCase()),
)
const existingOptionMissing = computed(
  () => !props.table.create_table && !!props.table.target_table && !targetTableNames.value.includes(props.table.target_table),
)

function onTargetExistingChange(ev: Event) {
  props.table.target_table = (ev.target as HTMLSelectElement).value
  if (props.table.target_table) emit('apply-existing')
}

const linkFilled = computed(() => {
  const f = [props.table.link_table, props.table.link_col, props.table.link_self].filter((s) => s && s.trim()).length
  return f
})
const linkPartial = computed(() => linkFilled.value !== 0 && linkFilled.value !== 3)

const whereSelectWarn = computed(
  () =>
    props.table.delete_before &&
    props.table.load_mode !== 'slice' &&
    !props.table.link_table.trim() &&
    /select/i.test(props.table.where_condition),
)

const deleteHint = computed(() => {
  if (props.table.load_mode === 'slice') return '按列切片模式不使用「先删后写」（切片按区间自行处理旧数据）。'
  if (!props.table.delete_before) return ''
  if (props.table.link_table.trim()) return '关联子表写入前会先按关联条件（后端自动拼成 IN 子查询，已包含本表关联列）删除目标旧行，再写入。'
  if (props.table.where_condition.trim()) return '写入前先按同一个 WHERE 删除目标表旧行，再写入（避免源端删行后目标残留）。'
  return props.table.create_table
    ? 'WHERE 为空：写入前会清空目标表整表再重灌（新建的表首次为空，无影响）。'
    : 'WHERE 为空：写入前会清空目标表整表再重灌——请确认这是你要的「全量覆盖」。'
})
const deleteDanger = computed(
  () =>
    props.table.delete_before &&
    props.table.load_mode !== 'slice' &&
    !props.table.link_table.trim() &&
    !props.table.where_condition.trim(),
)
</script>

<template>
  <article class="card tc" :class="{ main: props.isMain }" :aria-label="label">
    <header class="tc-head">
      <div class="tc-title">
        <span class="tc-role" :class="{ main: props.isMain }">{{ props.isMain ? '主表' : `子表 ${props.index + 1}` }}</span>
        <span class="tc-src mono">{{ table.source_schema }}.{{ table.source_table }}</span>
        <span class="tc-meta">{{ rowText }}</span>
      </div>
      <button
        type="button"
        class="btn btn-sm btn-ghost tc-remove"
        :aria-label="`移除 ${props.isMain ? '主表' : '子表'} ${table.source_table}`"
        @click="emit('remove')"
      >
        <AppIcon name="trash" :size="14" />
        <span>移除</span>
      </button>
    </header>

    <!-- 写入方式 -->
    <div class="tc-block">
      <div class="tc-row">
        <span class="tc-label">写入方式</span>
        <div class="segmented" role="group" aria-label="写入方式">
          <button type="button" class="seg" :class="{ on: table.create_table }" :aria-pressed="table.create_table" @click="setCreate(true)">自动建表</button>
          <button type="button" class="seg" :class="{ on: !table.create_table }" :aria-pressed="!table.create_table" @click="setCreate(false)">写入已有表</button>
        </div>
      </div>

      <label v-if="table.create_table" class="tcf tc-target">
        <span class="tcf-l">目标表名<span class="tc-req" aria-hidden="true">*</span></span>
        <input
          v-model="table.target_table"
          class="input"
          type="text"
          list="tc-target-list"
          placeholder="Doris 里的目标表名，默认同名"
          autocomplete="off"
          spellcheck="false"
        />
        <datalist :id="targetListId" />
        <span v-if="currentTargetMissing" class="tc-warn tc-inline-warn">
          <AppIcon name="info" :size="13" />
          目标库已存在同名表「{{ table.target_table.trim() }}」。若想复用它的已有字段，请改选「写入已有表」；继续自动建表可能因表已存在而失败。
        </span>
        <span v-else class="tc-hint">表不存在时按下面的源字段自动建表；保存后可在任务列表看建表语句。</span>
      </label>
      <label v-else class="tcf tc-target">
        <span class="tcf-l">目标已有表<span class="tc-req" aria-hidden="true">*</span></span>
        <select class="select" :value="table.target_table" :disabled="targetTablesLoading" @change="onTargetExistingChange">
          <option value="">{{ targetTablesLoading ? '正在读取目标表…' : '请选择 Doris 里的已有表' }}</option>
          <option v-for="n in targetTableNames" :key="n" :value="n">{{ n }}</option>
          <option v-if="existingOptionMissing" :value="table.target_table">{{ table.target_table }}（当前值，可能已被删）</option>
        </select>
        <span v-if="targetTablesError" class="tc-warn tc-inline-warn">
          <AppIcon name="warning" :size="13" />
          读取目标表失败：{{ targetTablesError }}
          <button type="button" class="btn btn-sm btn-ghost" @click="emit('reload-targets')">重试</button>
        </span>
        <span v-else-if="!targetTablesLoading && !targetTableNames.length" class="tc-hint">
          目标库「{{ props.targetDb || '未选' }}」下还没有表：先建表，或改用「自动建表」。
        </span>
        <span v-else class="tc-hint">写入前需要和目标表字段对齐；改目标表会自动按列名重新对齐。</span>
      </label>

      <!-- 已有表：对齐结果 -->
      <div v-if="!table.create_table" class="tc-exist">
        <template v-if="props.exist">
          <span v-if="props.exist.error" class="tc-warn">{{ props.exist.error }}</span>
          <template v-else>
            <span class="tc-exist-ok">
              <AppIcon name="check" :size="13" />
              已按列名对齐：命中 {{ props.exist.matched }} / {{ props.exist.total }} 列
            </span>
            <span v-if="props.exist.missing.length" class="tc-warn" :title="props.exist.missing.join('、')">
              目标表缺 {{ props.exist.missing.length }} 列（{{ props.exist.missing.slice(0, 5).join('、') }}{{ props.exist.missing.length > 5 ? ' 等' : '' }}），这些列不会同步
            </span>
          </template>
        </template>
        <span v-else-if="props.targetTablesLoading" class="tc-hint">正在读取目标表字段…</span>
        <span v-else-if="table.target_table" class="tc-hint">目标表字段读取中…（若一直停在这里，可点「重新对齐字段」）</span>
        <button
          v-if="!table.all_columns || props.exist?.error"
          type="button"
          class="btn btn-sm tc-realign"
          :disabled="!table.target_table"
          @click="emit('apply-existing')"
        >
          重新对齐字段
        </button>
      </div>
    </div>

    <!-- 同步字段 -->
    <div class="tc-block tc-colblock">
      <div class="tc-colsbar">
        <button
          type="button"
          class="btn btn-sm tc-coltoggle"
          :aria-expanded="props.openCols"
          :aria-controls="`tc-cols-${uid}`"
          @click="emit('toggle-open')"
        >
          <AppIcon :name="props.openCols ? 'chevron-down' : 'chevron-right'" :size="13" />
          同步字段
          <span class="tc-count">{{ colSummary }}</span>
        </button>
        <div class="tc-colacts">
          <template v-if="table.create_table">
            <button type="button" class="btn btn-sm btn-ghost" :disabled="props.mapLoading" @click="emit('all-cols')">全选</button>
            <button type="button" class="btn btn-sm btn-ghost" :disabled="props.mapLoading" @click="emit('no-cols')">清空</button>
          </template>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="props.mapLoading" @click="emit('retry-map')">刷新字段</button>
        </div>
      </div>

      <div v-if="props.openCols" :id="`tc-cols-${uid}`" class="tc-cols">
        <div v-if="props.mapLoading && !rows.length" class="tc-state" role="status">
          <span class="tc-spin" aria-hidden="true" /> 正在读取源表字段…
        </div>
        <div v-else-if="props.mapError && !rows.length" class="tc-state tc-warn" role="alert">
          <AppIcon name="warning" :size="14" />
          <span class="tc-state-txt">源表字段读取失败：{{ props.mapError }}</span>
          <button type="button" class="btn btn-sm" @click="emit('retry-map')">重试</button>
        </div>
        <div v-else-if="!rows.length" class="tc-state">源表没有可同步的字段。</div>
        <template v-else>
          <p class="tc-hint tc-cols-hint">
            {{ colHint }}
            <span v-if="props.mapError" class="tc-warn">（字段列表读取失败，当前显示的是已保存的映射）</span>
          </p>
          <ul class="tc-colgrid" role="list">
            <li v-for="c in rows" :key="c.name">
              <label class="tc-col" :class="{ on: isPicked(c.name), off: !canToggle }">
                <input
                  type="checkbox"
                  :checked="isPicked(c.name)"
                  :disabled="!canToggle"
                  :aria-label="`同步字段 ${c.name}`"
                  @change="emit('toggle-col', c.name)"
                />
                <span class="tc-col-main">
                  <span class="tc-col-name mono">{{ c.name }}</span>
                  <span class="tc-col-type">{{ c.doris_type || c.source_type || '未标注类型' }}<template v-if="c.source_type && c.doris_type && c.source_type !== c.doris_type"> · 源 {{ c.source_type }}</template></span>
                </span>
                <span class="tc-col-tags">
                  <span v-if="c.key" class="tc-coltag">键</span>
                  <span v-if="c.nullable === false" class="tc-coltag">非空</span>
                </span>
              </label>
            </li>
          </ul>
          <p v-if="props.table.all_columns && rowsKnown" class="tc-hint tc-cols-hint">全部列（{{ rows.length }} 列）都会同步；取消勾选任何一个即切换为手工选择。</p>
        </template>
      </div>
    </div>

    <!-- WHERE 条件 -->
    <label class="tcf tc-where">
      <span class="tcf-l">WHERE 条件 <span class="tc-opt">（源表过滤，可留空）</span></span>
      <textarea
        v-model="table.where_condition"
        class="textarea tc-where-input"
        rows="2"
        spellcheck="false"
        placeholder="只写 WHERE 后面的条件，例如 MANDT = '100' AND ERDAT >= '20240101'"
      />
      <span v-if="whereSelectWarn" class="tc-warn tc-inline-warn">
        <AppIcon name="warning" :size="13" />
        条件里含子查询：开了「先删后写」时，普通表后端会跳过删除、旧行可能残留。请改用关联子表，或关掉「先删后写」。
      </span>
      <span v-else class="tc-hint">只写条件本身，不要带 WHERE 关键字。切片模式下每个切片都会叠加这段条件。</span>
    </label>

    <!-- 同步模式 -->
    <div class="tc-block">
      <div class="tc-row">
        <span class="tc-label">同步模式</span>
        <div class="segmented" role="group" aria-label="同步模式">
          <button type="button" class="seg" :class="{ on: table.load_mode === 'full' }" :aria-pressed="table.load_mode === 'full'" @click="setMode('full')">全量</button>
          <button
            type="button"
            class="seg"
            :class="{ on: table.load_mode === 'slice' }"
            :aria-pressed="table.load_mode === 'slice'"
            :disabled="!props.isHana"
            :title="props.isHana ? '按切片列把大表分成多段抽取（HANA 大表）' : '按列切片仅支持 HANA 源'"
            @click="setMode('slice')"
          >
            按列切片
          </button>
        </div>
        <span class="tc-hint tc-modehint">{{ table.load_mode === 'slice' ? '把大表按切片列分成多段，每段单独取数，降低单次查询压力。' : '每次按 WHERE 条件整表抽取。' }}</span>
      </div>
      <div v-if="table.load_mode === 'slice'" class="tc-grid2 tc-slice">
        <label class="tcf">
          <span class="tcf-l">切片列<span class="tc-req" aria-hidden="true">*</span></span>
          <input
            v-model="table.slice_column"
            class="input"
            type="text"
            :list="sliceListId"
            placeholder="日期 / 数字等可比较的列，如 ERDAT"
            autocomplete="off"
            spellcheck="false"
          />
          <datalist :id="sliceListId">
            <option v-for="c in rows" :key="c.name" :value="c.name" />
          </datalist>
        </label>
        <label class="tcf">
          <span class="tcf-l">每次切几天<span class="tc-req" aria-hidden="true">*</span></span>
          <input v-model.number="table.slice_days" class="input" type="number" min="1" max="365" step="1" inputmode="numeric" />
        </label>
      </div>
      <p v-if="table.load_mode === 'slice' && !props.isHana" class="tc-warn tc-inline-warn">
        <AppIcon name="warning" :size="13" />
        当前源连接不是 HANA，不能按列切片。请改回「全量」。
      </p>
      <p v-if="!props.isHana" class="tc-hint">按列切片、视图 / 存储过程依赖发现仅支持 HANA 源。</p>
    </div>

    <!-- 先删后写 -->
    <div class="tc-block">
      <label class="tcf tc-check">
        <input v-model="table.delete_before" type="checkbox" :disabled="table.load_mode === 'slice'" />
        <span class="tc-check-txt">
          <span class="tc-check-t">先删后写</span>
          <span class="tc-opt">按同一个 WHERE 先删除目标表旧行，再写入（避免源端删行后目标残留）</span>
        </span>
      </label>
      <p v-if="deleteHint" class="tc-inline-hint" :class="{ 'tc-warn': deleteDanger }">
        <AppIcon v-if="deleteDanger" name="warning" :size="13" />
        {{ deleteHint }}
      </p>
    </div>

    <!-- 关联同步（非主表） -->
    <div v-if="!props.isMain" class="tc-block tc-link">
      <div class="tc-linkhead">
        <span class="tc-label">关联同步</span>
        <span class="tc-hint">子表只取主表关联列命中的数据：主表关联列 IN（本表关联列）。三件套全填或全空。</span>
        <button v-if="linkFilled === 0" type="button" class="btn btn-sm btn-ghost" @click="emit('enable-link')">
          设为关联子表
        </button>
      </div>
      <div class="tc-grid3">
        <label class="tcf">
          <span class="tcf-l">关联主表</span>
          <select v-model="table.link_table" class="select">
            <option value="">不关联（独立取数）</option>
            <option v-for="n in props.linkTargets" :key="n" :value="n">{{ n }}</option>
            <option v-if="table.link_table && !props.linkTargets.includes(table.link_table)" :value="table.link_table">{{ table.link_table }}（当前值）</option>
          </select>
        </label>
        <label class="tcf">
          <span class="tcf-l">主表关联列</span>
          <input v-model="table.link_col" class="input" type="text" placeholder="如 VBELN" autocomplete="off" spellcheck="false" />
        </label>
        <label class="tcf">
          <span class="tcf-l">本表关联列</span>
          <input v-model="table.link_self" class="input" type="text" placeholder="如 VBELN" autocomplete="off" spellcheck="false" />
        </label>
      </div>
      <p v-if="linkPartial" class="tc-warn tc-inline-warn">
        <AppIcon name="warning" :size="13" />
        关联同步三件套（关联主表 + 主表关联列 + 本表关联列）要么都填，要么都留空。
      </p>
    </div>

    <!-- 派生列（表达式列） -->
    <div class="tc-extra">
      <button type="button" class="btn btn-sm btn-ghost" :aria-expanded="showExtra" @click="showExtra = !showExtra">
        <AppIcon :name="showExtra ? 'chevron-down' : 'chevron-right'" :size="13" />
        派生列（表达式）
        <span class="tc-count">{{ table.extra_cols.length }}</span>
      </button>
      <div v-if="showExtra" class="tc-extra-body">
        <p class="tc-hint">在目标表里追加表达式列：填目标列名 + 源端 SQL 表达式（只允许列名 / 函数 / 字面量，不允许分号与注释；列名不能与已映射的目标列重名）。</p>
        <div v-for="(e, i) in table.extra_cols" :key="i" class="tc-extra-row">
          <input v-model="e.name" class="input" type="text" placeholder="目标列名，如 src_sys" :aria-label="`第 ${i + 1} 个派生列的目标列名`" autocomplete="off" spellcheck="false" />
          <input v-model="e.expr" class="input" type="text" placeholder="表达式，如 'SAP' 或 CURRENT_TIMESTAMP" :aria-label="`第 ${i + 1} 个派生列的表达式`" autocomplete="off" spellcheck="false" />
          <button type="button" class="btn btn-sm btn-ghost tc-rm-extra" :aria-label="`删除第 ${i + 1} 个派生列`" @click="table.extra_cols.splice(i, 1)">
            <AppIcon name="trash" :size="14" />
          </button>
        </div>
        <button type="button" class="btn btn-sm" @click="table.extra_cols.push({ name: '', expr: '' })">
          <AppIcon name="plus" :size="13" /> 添加派生列
        </button>
      </div>
    </div>
  </article>
</template>

<style scoped>
.tc {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  padding: 16px;
}
.tc.main {
  border-color: var(--accent-soft);
}
.tc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.tc-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1 1 180px;
}
.tc-role {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 9px;
  border-radius: var(--capsule);
  background: var(--surface-2);
  border: 1px solid var(--line);
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--ink-2);
  white-space: nowrap;
}
.tc-role.main {
  background: var(--accent-soft);
  border-color: transparent;
  color: var(--accent);
}
.tc-src {
  font-size: var(--fs-sm);
  font-weight: 620;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.tc-meta {
  font-size: var(--fs-xs);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tc-remove {
  flex: 0 0 auto;
  color: var(--err-ink);
}
.tc-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.tc-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.tc-label {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
}
.tc-modehint {
  flex: 1 1 160px;
  min-width: 0;
}
.tcf {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.tcf-l {
  font-size: var(--fs-xs);
  font-weight: 560;
  color: var(--ink-2);
  line-height: 1.4;
}
.tc-req {
  color: var(--err-ink);
  margin-left: 2px;
}
.tc-opt {
  font-weight: 400;
  color: var(--muted);
  font-size: var(--fs-xs);
}
.tc-hint {
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.5;
  margin: 0;
  overflow-wrap: anywhere;
}
.tc-warn {
  font-size: var(--fs-xs);
  color: var(--warn-ink);
  line-height: 1.5;
}
.tc-inline-warn {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  flex-wrap: wrap;
}
.tc-inline-warn :deep(svg),
.tc-inline-hint :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
}
.tc-inline-warn .btn {
  margin-left: 2px;
}
.tc-inline-hint {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.5;
}
.tc-target {
  position: relative;
}
.tc-exist {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  min-width: 0;
}
.tc-exist-ok {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--fs-xs);
  font-weight: 560;
  color: var(--ok-ink);
  white-space: nowrap;
}
.tc-realign {
  margin-left: auto;
}
.tc-colblock {
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
  padding: 8px;
  gap: 6px;
}
.tc-colsbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  justify-content: space-between;
}
.tc-coltoggle {
  gap: 5px;
}
.tc-count {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 7px;
  border-radius: var(--capsule);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.tc-colacts {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-wrap: wrap;
}
.tc-cols {
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--line);
  padding: 9px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.tc-state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 6px;
  font-size: var(--fs-sm);
  color: var(--muted);
  justify-content: center;
  flex-wrap: wrap;
  text-align: center;
}
.tc-state-txt {
  flex: 1 1 140px;
  color: var(--ink-2);
  text-align: left;
  overflow-wrap: anywhere;
}
.tc-spin {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: tc-spin 0.8s linear infinite;
  flex: 0 0 auto;
}
@keyframes tc-spin {
  to {
    transform: rotate(360deg);
  }
}
.tc-hint.tc-cols-hint {
  margin: 0;
}
.tc-colgrid {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(172px, 1fr));
  gap: 3px;
  max-height: 238px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.tc-col {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 6px 7px;
  border-radius: 8px;
  cursor: pointer;
  min-width: 0;
  transition: background 0.12s var(--ease);
}
.tc-col:hover {
  background: var(--hover);
}
.tc-col.on {
  background: var(--accent-soft);
}
.tc-col.off {
  cursor: default;
  opacity: 0.75;
}
.tc-col.off:hover {
  background: transparent;
}
.tc-col input[type='checkbox'] {
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  margin: 2px 0 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.tc-col input[type='checkbox']:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.tc-col-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1 1 auto;
}
.tc-col-name {
  font-size: var(--fs-xs);
  font-weight: 560;
  color: var(--ink);
  overflow-wrap: anywhere;
  line-height: 1.35;
}
.tc-col-type {
  font-size: 11px;
  color: var(--muted);
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.tc-col-tags {
  display: flex;
  flex-direction: column;
  gap: 2px;
  align-items: flex-end;
  flex: 0 0 auto;
}
.tc-coltag {
  font-size: 10px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: var(--capsule);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--ink-2);
  white-space: nowrap;
}
.tc-where {
  gap: 5px;
}
.tc-where-input {
  resize: vertical;
  min-height: 58px;
  font-family: var(--mono);
  font-size: var(--fs-xs);
  line-height: 1.55;
}
.tc-grid2 {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 10px;
}
.tc-grid3 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
}
.tc-slice {
  padding: 9px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.tc-check {
  flex-direction: row;
  align-items: flex-start;
  gap: 8px;
  cursor: pointer;
}
.tc-check input[type='checkbox'] {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin: 2px 0 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.tc-check input[type='checkbox']:disabled {
  cursor: not-allowed;
}
.tc-check input[type='checkbox']:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.tc-check-txt {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.tc-check-t {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink);
}
.tc-link {
  padding: 10px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.tc-linkhead {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.tc-linkhead .tc-hint {
  flex: 1 1 200px;
  min-width: 0;
}
.tc-extra {
  border-top: 1px solid var(--line-soft);
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tc-extra-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  min-width: 0;
}
.tc-extra-row {
  display: grid;
  grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.4fr) auto;
  gap: 6px;
  align-items: center;
}
.tc-rm-extra {
  color: var(--err-ink);
}
.tc .seg:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (max-width: 520px) {
  .tc {
    padding: 12px;
  }
  .tc-grid2 {
    grid-template-columns: minmax(0, 1fr);
  }
  .tc-extra-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .tc-extra-row > input:nth-child(2) {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .tc-extra-row > .tc-rm-extra {
    grid-column: 2;
    grid-row: 1;
  }
  .tc-colgrid {
    grid-template-columns: minmax(0, 1fr);
  }
  .tc-realign {
    margin-left: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .tc,
  .tc * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
  .tc-spin {
    animation: none;
  }
}
</style>
