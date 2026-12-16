<script setup lang="ts">
/**
 * 任务列表里的一行：单独任务（loose）与总任务下的子任务（group）共用。
 * 只负责展示 + 抛事件，所有请求 / 确认 / 刷新由 Jobs.vue 统一处理。
 * 桌面是六列栅格；≤1100px 自动折成「主信息 + 操作」的卡片式两行，390px 不横向溢出。
 */
import { computed } from 'vue'
import type { Job } from '../../api'
import { cronText, notifyText, statePill } from '../../lib/jobs'

const props = withDefaults(
  defineProps<{
    job: Job
    variant?: 'loose' | 'group'
    lastState?: string
    upstream?: number
    busyRunId?: number | null
    busyToggleId?: number | null
    busyDdlId?: number | null
    busyCmpId?: number | null
  }>(),
  {
    variant: 'loose',
    lastState: '',
    upstream: 0,
    busyRunId: null,
    busyToggleId: null,
    busyDdlId: null,
    busyCmpId: null,
  },
)
const emit = defineEmits<{
  (e: 'run', job: Job): void
  (e: 'toggle', job: Job): void
  (e: 'ddl', job: Job): void
  (e: 'compare', job: Job): void
  (e: 'group', job: Job): void
  (e: 'copy', job: Job): void
  (e: 'edit', job: Job): void
  (e: 'remove', job: Job): void
}>()

const st = computed(() => statePill(props.lastState))
const isGroupKid = computed(() => props.variant === 'group')
const busyRun = computed(() => props.busyRunId === props.job.id)
const busyToggle = computed(() => props.busyToggleId === props.job.id)
const busyDdl = computed(() => props.busyDdlId === props.job.id)
const busyCmp = computed(() => props.busyCmpId === props.job.id)
const hasMeta = computed(() => !!props.job.verify_rows || !!props.job.notify)
</script>

<template>
  <div class="jr" :class="{ kid: isGroupKid }">
    <div class="c-main">
      <div class="jr-name">
        <span class="jr-title">{{ job.name }}</span>
        <span v-if="upstream" class="tag up" :title="`有 ${upstream} 个上游依赖，上游跑完才会轮到它`">有上游 {{ upstream }}</span>
      </div>
      <div class="jr-sub">
        <span class="mono jr-id">#{{ job.id }}</span>
        <span>目标库 · {{ job.target_db || '—' }}</span>
      </div>
    </div>

    <div class="c-tables" :title="`${job.tables.length} 张表`">
      <span class="num">{{ job.tables.length }}</span>
      <span class="unit">表</span>
    </div>

    <div class="c-cron" :title="`调度：${cronText(job.cron)}`">
      <span>{{ cronText(job.cron) }}</span>
    </div>

    <div class="c-status">
      <span class="pill" :class="job.enabled ? 'ok' : 'idle'"><span class="dot" />{{ job.enabled ? '已启用' : '未启用' }}</span>
      <span class="pill" :class="st.cls" :title="`最近一次运行：${st.text}`"><span class="dot" />{{ st.text }}</span>
    </div>

    <div v-if="!isGroupKid" class="c-meta">
      <span class="meta-item" :title="`并行度 ${job.parallelism}`">并行 {{ job.parallelism }}</span>
      <span v-if="job.verify_rows" class="tiny-tag">行数校验</span>
      <span v-if="job.notify" class="tiny-tag">{{ notifyText(job.notify) }}</span>
      <span v-if="!hasMeta" class="meta-dim" title="未开启行数校验，也没有配置告警">—</span>
    </div>

    <div class="c-acts">
      <button type="button" class="btn btn-sm btn-primary jr-run" :disabled="busyRun" @click="emit('run', job)">
        {{ busyRun ? '启动中…' : '运行' }}
      </button>
      <template v-if="!isGroupKid">
        <button type="button" class="btn btn-sm btn-ghost" :disabled="busyDdl" @click="emit('ddl', job)">
          {{ busyDdl ? '生成中…' : '建表语句' }}
        </button>
        <button type="button" class="btn btn-sm btn-ghost" :disabled="busyCmp" @click="emit('compare', job)">
          {{ busyCmp ? '读取中…' : '对账' }}
        </button>
      </template>
      <button type="button" class="btn btn-sm btn-ghost" :disabled="busyToggle" @click="emit('toggle', job)">
        {{ busyToggle ? '处理中…' : job.enabled ? '暂停' : '启用' }}
      </button>
      <button v-if="!isGroupKid" type="button" class="btn btn-sm btn-ghost" @click="emit('group', job)">归组</button>
      <button v-if="!isGroupKid" type="button" class="btn btn-sm btn-ghost" @click="emit('copy', job)">复制</button>
      <button type="button" class="btn btn-sm btn-ghost" @click="emit('edit', job)">编辑</button>
      <button v-if="!isGroupKid" type="button" class="btn btn-sm btn-ghost jr-del" @click="emit('remove', job)">删除</button>
    </div>
  </div>
</template>

<style scoped>
.jr {
  display: grid;
  grid-template-columns: minmax(160px, 1.5fr) 44px 120px minmax(118px, 0.9fr) minmax(96px, 0.7fr) minmax(0, auto);
  align-items: center;
  gap: 8px 14px;
  padding: 12px 16px;
  border-top: 1px solid var(--hair);
  min-width: 0;
}
.jr:first-child {
  border-top: 0;
}
.jr.kid {
  padding-left: 26px;
  background: var(--surface-2);
}
.jr:hover {
  background: var(--hover);
}
.c-main {
  min-width: 0;
}
.jr-name {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.jr-title {
  font-weight: 600;
  font-size: var(--fs-md);
  letter-spacing: -0.01em;
  overflow-wrap: anywhere;
}
.jr-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 2px;
  font-size: var(--fs-xs);
  color: var(--muted);
  overflow-wrap: anywhere;
}
.jr-id {
  opacity: 0.75;
}
.tag.up {
  font-size: var(--fs-xs);
  color: var(--accent);
  background: rgba(47, 107, 255, 0.09);
  border-color: rgba(47, 107, 255, 0.28);
}
.c-tables {
  display: flex;
  align-items: baseline;
  gap: 2px;
  font-variant-numeric: tabular-nums;
}
.c-tables .num {
  font-weight: 600;
  font-size: var(--fs-md);
}
.c-tables .unit {
  font-size: var(--fs-xs);
  color: var(--muted);
}
.c-cron {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-sm);
  color: var(--ink-2);
  min-width: 0;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.c-ico {
  flex: 0 0 auto;
  color: var(--muted);
}
.c-status {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.c-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  font-size: var(--fs-xs);
  color: var(--muted);
  min-width: 0;
}
.meta-item {
  white-space: nowrap;
}
.meta-dim {
  opacity: 0.6;
}
.tiny-tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1;
  color: var(--ink-2);
  background: var(--surface-2);
  border: 1px solid var(--hair);
  white-space: nowrap;
}
.c-acts {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  flex-wrap: wrap;
  min-width: 0;
}
.c-acts .btn {
  padding: 0 8px;
  height: 28px;
  font-size: var(--fs-xs);
}
.c-acts .jr-run {
  min-width: 54px;
}
.jr-del {
  color: var(--err-ink);
}

/* 窄屏：卡片式两行布局（主信息 + 操作占满整行），不再依赖横向滚动 */
@media (max-width: 1100px) {
  .jr {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px 12px;
    padding: 12px 14px;
  }
  .jr.kid {
    padding-left: 18px;
  }
  .c-main {
    flex: 1 1 200px;
  }
  .c-tables {
    order: 1;
  }
  .c-cron {
    order: 2;
    flex: 0 1 auto;
  }
  .c-status {
    order: 3;
  }
  .c-meta {
    order: 4;
    flex: 1 1 100%;
  }
  .c-acts {
    order: 5;
    flex: 1 1 100%;
    justify-content: flex-start;
    gap: 5px;
    margin-top: 2px;
    padding-top: 8px;
    border-top: 1px dashed var(--hair);
  }
  .c-acts .btn {
    height: 32px;
    padding: 0 11px;
    font-size: var(--fs-sm);
  }
}
@media (max-width: 640px) {
  .c-acts .btn {
    flex: 1 1 auto;
    min-width: 64px;
  }
  .c-acts .jr-run {
    flex: 1.4 1 auto;
  }
}
</style>
