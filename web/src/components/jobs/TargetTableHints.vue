<script setup lang="ts">
/**
 * 目标表精确存在性 / 同名提示区（纯展示 + recheck 事件上抛）。
 *
 * 文案与条件由 lib/targetTableHints.ts 的纯函数 resolveTargetTableHint 决定；
 * 本组件只负责把提示描述渲染成原来的 DOM（data-tt-hint / role=status / 图标 / 重新检查按钮）。
 */
import AppIcon from '../AppIcon.vue'
import type { TargetTableHint } from '../../lib/targetTableHints'

const props = defineProps<{
  hint: TargetTableHint | null
  locked: boolean
}>()

const emit = defineEmits<{
  (e: 'recheck'): void
}>()
</script>

<template>
  <div
    v-if="props.hint"
    class="tt-hint"
    :class="props.hint.toneClass"
    :data-tt-hint="props.hint.dataHint"
    :role="props.hint.live ? 'status' : undefined"
  >
    <AppIcon v-if="props.hint.icon" :name="props.hint.icon" :size="13" />
    <span v-if="props.hint.kind === 'checking'" class="tt-spin" aria-hidden="true" />
    <span>{{ props.hint.text }}</span>
    <button
      v-if="props.hint.showRecheck"
      type="button"
      class="btn btn-sm tt-recheck"
      :disabled="props.locked"
      data-tt-action="recheck"
      @click="emit('recheck')"
    >
      重新检查
    </button>
  </div>
</template>

<style scoped>
.tt-hint {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  flex-wrap: wrap;
  margin: 0;
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.tt-hint :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
}
.tt-warn {
  color: var(--warn-ink);
}
.tt-checking {
  align-items: center;
  gap: 6px;
}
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
.tt-recheck {
  margin-left: 2px;
}
@media (prefers-reduced-motion: reduce) {
  .tt-hint,
  .tt-hint * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
  .tt-spin {
    animation: none;
  }
}
</style>
