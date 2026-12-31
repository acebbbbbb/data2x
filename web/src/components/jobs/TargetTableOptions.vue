<script setup lang="ts">
/**
 * 目标表选择器的下拉面板（纯展示 + 事件上抛，不持有搜索状态）。
 *
 * 负责：loading / error 块、listbox 选项行（role=option / data-table-name / 当前选中）、
 * 空态、加载更多失败提示、底部计数与「加载更多」按钮。
 * 键盘高亮、aria-activedescendant、选中/重试动作均由父级 TargetTablePicker 编排。
 */
import AppIcon from '../AppIcon.vue'
import type { TableInfo } from '../../api'
import { fmtInt } from '../../lib/format'
import { isSelectedTable } from '../../lib/targetTableList'

const props = defineProps<{
  uid: number
  listId: string
  mode: 'create' | 'existing'
  modelValue: string
  dbName: string
  listQuery: string
  items: TableInfo[]
  total: number
  loading: boolean
  loadingMore: boolean
  loadErr: string
  moreErr: string
  hasMore: boolean
  countText: string
  activeIndex: number
  locked: boolean
}>()

const emit = defineEmits<{
  (e: 'select', row: TableInfo): void
  (e: 'activate', index: number): void
  (e: 'more'): void
  (e: 'retry'): void
  (e: 'retry-more'): void
}>()
</script>

<template>
  <div class="tt-drop">
    <div v-if="props.loading" class="tt-state tt-loading" role="status" data-tt-state-block="loading">
      <span class="tt-spin" aria-hidden="true" /> 正在搜索目标表…
    </div>
    <div v-else-if="props.loadErr" class="tt-state tt-error" role="alert" data-tt-state-block="error">
      <AppIcon name="warning" :size="15" />
      <div class="tt-err-txt">
        <strong>读取目标表失败</strong>
        <span>{{ props.loadErr }}</span>
      </div>
      <button type="button" class="btn btn-sm tt-retry" :disabled="props.locked" data-tt-action="retry" @click="emit('retry')">
        重试
      </button>
    </div>
    <template v-else>
      <ul
        :id="props.listId"
        class="tt-list"
        role="listbox"
        :aria-label="props.mode === 'create' ? '目标库已有表建议' : '目标库已有表'"
      >
        <li v-for="(row, i) in props.items" :key="row.name" class="tt-li">
          <button
            :id="`tt-opt-${props.uid}-${i}`"
            type="button"
            class="tt-row"
            :class="{ on: i === props.activeIndex, selected: isSelectedTable(props.modelValue, row.name) }"
            role="option"
            tabindex="-1"
            :aria-selected="isSelectedTable(props.modelValue, row.name)"
            :data-table-name="row.name"
            :disabled="props.locked"
            @mousedown.prevent
            @click="emit('select', row)"
            @mousemove="emit('activate', i)"
          >
            <span class="tt-row-name mono">{{ row.name }}</span>
            <span class="tt-row-side">
              <span v-if="isSelectedTable(props.modelValue, row.name)" class="tt-row-sel">当前</span>
              <span v-if="row.rows != null" class="tt-row-rows">{{ fmtInt(row.rows) }} 行</span>
            </span>
          </button>
        </li>
        <li v-if="!props.items.length" class="tt-empty" role="none" data-tt-empty>
          <template v-if="props.listQuery">没有匹配「{{ props.listQuery }}」的表</template>
          <template v-else>目标库「{{ props.dbName }}」下还没有表</template>
          <span class="tt-empty-sub">{{
            props.listQuery ? '换个关键词，或清空搜索查看全部。' : '可改用「自动建表」，或先到 Doris 建表。'
          }}</span>
        </li>
      </ul>
      <div v-if="props.moreErr" class="tt-moreerr" role="alert">
        <AppIcon name="warning" :size="13" />
        <span>加载更多失败：{{ props.moreErr }}</span>
        <button type="button" class="btn btn-sm" :disabled="props.locked" data-tt-action="retry-more" @click="emit('retry-more')">
          重试
        </button>
      </div>
      <div class="tt-foot">
        <span class="tt-count" role="status" data-tt-count>{{ props.countText }}</span>
        <button
          v-if="props.hasMore"
          type="button"
          class="btn btn-sm tt-more"
          :disabled="props.locked || props.loadingMore"
          data-tt-action="more"
          @click="emit('more')"
        >
          {{ props.loadingMore ? '加载中…' : `加载更多（还有 ${Math.max(0, props.total - props.items.length)} 张）` }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.tt-spin {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: tt-spin 0.8s linear infinite;
  flex: 0 0 auto;
}
@keyframes tt-spin {
  to {
    transform: rotate(360deg);
  }
}
.tt-drop {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: var(--r-md, 12px);
  background: var(--surface, #fff);
  box-shadow: var(--shadow-content, 0 6px 18px -14px rgba(12, 24, 52, 0.35));
}
.tt-state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 8px;
  font-size: var(--fs-sm);
  color: var(--muted);
  justify-content: center;
  flex-wrap: wrap;
  text-align: center;
  min-height: 56px;
}
.tt-error {
  color: var(--err-ink);
  justify-content: flex-start;
  text-align: left;
}
.tt-err-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 120px;
  min-width: 0;
  font-size: var(--fs-sm);
}
.tt-err-txt span {
  overflow-wrap: anywhere;
  color: var(--ink-2);
  line-height: 1.5;
  font-size: var(--fs-xs);
}
.tt-list {
  list-style: none;
  margin: 0;
  padding: 3px;
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border-radius: var(--r-sm, 10px);
  background: var(--surface, #fff);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.tt-li {
  min-width: 0;
}
.tt-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 5px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  font: inherit;
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  transition: background 0.12s var(--ease);
}
.tt-row:hover:not(:disabled),
.tt-row.on:not(:disabled) {
  background: var(--hover);
}
.tt-row:active:not(:disabled) {
  transform: scale(0.995);
  background: var(--accent-soft);
}
.tt-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.tt-row:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.tt-row.selected {
  background: var(--accent-soft);
}
.tt-row-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-sm);
  font-weight: 560;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.tt-row-side {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.tt-row-sel {
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
}
.tt-row-rows {
  font-size: var(--fs-xs);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.tt-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 22px 10px;
  font-size: var(--fs-sm);
  color: var(--ink-2);
  text-align: center;
  list-style: none;
  overflow-wrap: anywhere;
}
.tt-empty-sub {
  font-size: var(--fs-xs);
  color: var(--muted);
}
.tt-moreerr {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: var(--fs-xs);
  color: var(--err-ink);
  padding: 0 2px;
}
.tt-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-height: 28px;
  padding: 0 2px 1px;
}
.tt-count {
  font-size: var(--fs-xs);
  color: var(--muted);
  line-height: 1.45;
  flex: 1 1 140px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
@media (prefers-reduced-motion: reduce) {
  .tt-drop,
  .tt-drop * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
  .tt-spin {
    animation: none;
  }
}
</style>
