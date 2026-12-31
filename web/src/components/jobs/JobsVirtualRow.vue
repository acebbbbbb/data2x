<script setup lang="ts">
/**
 * Round 6 JOBS-INP：虚拟行内容独立成组件。
 *
 * 目的：Jobs.vue 的频繁状态变化（loadingMore / loading / filters / qInput 等）不再通过 slot
 * 逐次重建每行的 header / JobsRow 子树；只要扁平行对象与稳定 ctx 不变，Vue 可跳过这些子组件更新。
 * 行内用到的 lastState / upstreamCount / busy* 通过 ctx 的 getter 读取，跟踪发生在子组件自己的 render
 * 中，因此这些变化只更新行组件，不触发整页（含 1900 行模板）重渲染。
 */
import AppIcon from '../AppIcon.vue'
import JobsRow from './JobsRow.vue'
import type { JobVirtualRow } from '../../lib/jobsVirtualList'
import type { JobsRowContext } from './jobsRowContext'

defineProps<{
  row: JobVirtualRow
  ctx: JobsRowContext
}>()
</script>

<template>
  <!-- 总任务头（group-header）：不再包含 .gkids；子任务由独立 group-child 行虚拟渲染 -->
  <article v-if="row.kind === 'group-header'" class="gcard gcard-head" :data-group-id="row.job.id">
    <header class="ghead">
      <span class="gicon"><AppIcon name="modeling" :size="16" /></span>
      <div class="gname-wrap">
        <div class="gname">{{ row.job.name }}</div>
        <div class="gsub">
          <span>总任务</span>
          <span>·</span>
          <span>{{ ctx.kidsOf(row.job).length }} 个子任务</span>
          <span>·</span>
          <span>子任务仍各自按自己的调度运行</span>
        </div>
      </div>
      <span class="pill" :class="ctx.groupState(ctx.kidsOf(row.job), ctx.lastState).cls" :title="'按子任务最近一次运行汇总'">
        <span class="dot" />{{ ctx.groupState(ctx.kidsOf(row.job), ctx.lastState).text }}
      </span>
      <div class="ghead-acts">
        <button
          type="button"
          class="btn btn-sm btn-primary"
          :disabled="!ctx.canManage || ctx.runningGroup === row.job.id || ctx.busyRun != null"
          :title="ctx.canManage ? '按顺序启动全部子任务' : ctx.manageDeniedReason"
          :aria-disabled="ctx.canManage ? undefined : 'true'"
          @click="ctx.runGroup(row.job)"
        >
          {{ ctx.runningGroup === row.job.id ? '启动中…' : '运行全部' }}
        </button>
        <button
          type="button"
          class="btn btn-sm btn-ghost"
          :disabled="!ctx.canManage || ctx.busyToggle === row.job.id"
          :title="ctx.canManage ? (ctx.anyEnabled(row.job) ? '停用全部子任务' : '启用全部子任务') : ctx.manageDeniedReason"
          :aria-disabled="ctx.canManage ? undefined : 'true'"
          @click="ctx.toggleGroup(row.job)"
        >
          {{ ctx.anyEnabled(row.job) ? '全部停用' : '全部启用' }}
        </button>
        <button
          type="button"
          class="btn btn-sm btn-ghost"
          :disabled="!ctx.canManage"
          :title="ctx.canManage ? '调整总任务包含哪些子任务' : ctx.manageDeniedReason"
          :aria-disabled="ctx.canManage ? undefined : 'true'"
          @click="ctx.openGroup(row.job)"
        >管理子任务</button>
        <button
          type="button"
          class="btn btn-sm btn-ghost gdanger"
          :disabled="!ctx.canManage"
          :title="ctx.canManage ? '解散总任务（子任务保留）' : ctx.manageDeniedReason"
          :aria-disabled="ctx.canManage ? undefined : 'true'"
          @click="ctx.removeGroup(row.job)"
        >解散</button>
      </div>
    </header>
  </article>

  <!-- 组内子任务（group-child）：每行独立虚拟化；.gcard.gcard-child + .gkids 保留旧选择器语义 -->
  <div
    v-else-if="row.kind === 'group-child'"
    class="gcard gcard-child"
    :class="{ 'is-first-child': row.isFirstChild, 'is-last-child': row.isLastChild }"
  >
    <div class="gkids">
      <JobsRow
        :job="row.job"
        variant="group"
        :can-manage="ctx.canManage"
        :manage-denied-reason="ctx.manageDeniedReason"
        :last-state="ctx.lastState[row.job.id] || ''"
        :upstream="ctx.upstreamCount[row.job.id] || 0"
        :busy-run-id="ctx.busyRun"
        :busy-toggle-id="ctx.busyToggle"
        :busy-ddl-id="ctx.busyDdl"
        :busy-cmp-id="ctx.busyCmp"
        @run="ctx.runNow"
        @toggle="ctx.toggleEnabled"
        @edit="ctx.openEdit"
        @copy="ctx.openCopy"
        @remove="ctx.removeJob"
      />
    </div>
  </div>

  <!-- 单独任务（loose-job） -->
  <div v-else class="jobcard">
    <JobsRow
      :job="row.job"
      variant="loose"
      :can-manage="ctx.canManage"
      :manage-denied-reason="ctx.manageDeniedReason"
      :last-state="ctx.lastState[row.job.id] || ''"
      :upstream="ctx.upstreamCount[row.job.id] || 0"
      :busy-run-id="ctx.busyRun"
      :busy-toggle-id="ctx.busyToggle"
      :busy-ddl-id="ctx.busyDdl"
      :busy-cmp-id="ctx.busyCmp"
      @run="ctx.runNow"
      @toggle="ctx.toggleEnabled"
      @ddl="ctx.showDdl"
      @compare="ctx.compare"
      @group="(j) => ctx.openGroup(undefined, j.id)"
      @copy="ctx.openCopy"
      @edit="ctx.openEdit"
      @remove="ctx.removeJob"
    />
  </div>
</template>

<style scoped>
/* Round 5/6：任务行/组卡视觉边界（从 Jobs.vue scoped 移入行子组件，保持同样外观与响应式） */
.jobcard {
  background: var(--surface-1);
  border: 1px solid var(--hair);
  border-radius: var(--r-card, 20px);
  overflow: hidden;
  box-shadow: var(--shadow-1, 0 1px 2px rgba(15, 23, 42, 0.04));
}
.gcard {
  background: var(--surface-1);
  border: 1px solid var(--hair);
  border-radius: var(--r-card, 20px);
  overflow: hidden;
  box-shadow: var(--shadow-1, 0 1px 2px rgba(15, 23, 42, 0.04));
}
.ghead {
  display: flex;
  align-items: center;
  gap: 8px 10px;
  flex-wrap: wrap;
  padding: 10px 16px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--line-soft, var(--hair));
}
.gicon {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  color: var(--accent);
  background: var(--surface-1);
  border: 1px solid var(--hair);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85);
}
.gname-wrap {
  min-width: 0;
  flex: 1 1 180px;
}
.gname {
  color: var(--ink);
  font-weight: 630;
  font-size: 13.5px;
  letter-spacing: -0.008em;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.gsub {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.45;
}
.ghead > .pill {
  flex: none;
  height: 23px;
  padding: 0 8px;
  gap: 4px;
  font-size: 10.5px;
  line-height: 1;
}
.ghead > .pill .dot {
  width: 5px;
  height: 5px;
}
.ghead-acts {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  flex: 1 1 100%;
  justify-content: flex-start;
  padding-top: 8px;
  margin-top: 2px;
  border-top: 1px dashed var(--hair);
}
.ghead-acts .btn {
  height: 32px;
  padding: 0 11px;
  font-size: 11.5px;
}
.ghead-acts .btn.gdanger {
  color: var(--err-ink);
}
@media (min-width: 1100px) {
  .ghead-acts {
    flex: 0 1 auto;
    flex-wrap: wrap;
    justify-content: flex-end;
    flex-basis: auto;
    padding-top: 0;
    margin-top: 0;
    border-top: 0;
  }
}
.gkids {
  background: var(--surface-1);
}
.gcard-head {
  border-radius: var(--r-card, 20px) var(--r-card, 20px) 0 0;
}
.gcard-head .ghead {
  border-bottom: 1px solid var(--hair);
}
.gcard-child {
  border-radius: 0;
  border-top: 0;
  box-shadow: none;
}
.gcard-child.is-last-child {
  border-radius: 0 0 var(--r-card, 20px) var(--r-card, 20px);
  box-shadow: var(--shadow-1, 0 1px 2px rgba(15, 23, 42, 0.04));
}
.gcard-child:not(.is-first-child) :deep(.jr) {
  border-top: 1px solid var(--line-soft, rgba(38, 51, 42, 0.065));
}
@media (max-width: 640px) {
  .ghead {
    padding: 10px 12px;
  }
  .ghead-acts .btn {
    flex: 1 1 auto;
  }
}
</style>
