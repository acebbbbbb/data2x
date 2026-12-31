<script setup lang="ts">
/**
 * 任务列表里的一行：单独任务（loose）与总任务下的子任务（group）共用。
 * 只负责展示 + 抛事件，所有请求 / 确认 / 刷新由 Jobs.vue 统一处理。
 *
 * Phase 2（LGD 行级版式）：桌面六列栅格对齐 Demo 的 job-row —— 任务 / 表数 / 调度·模式 /
 * 状态 / 运行策略 / 操作；操作列收敛为「开关 + 运行主按钮 + 更多菜单」。更多菜单收拢
 * DDL / 对账 / 归组 / 复制 / 编辑 / 删除（子任务仅编辑，与既有 loose/group 能力差异一致），
 * 由 JobsRowMenu Teleport 到 body 呈现。事件名与参数保持不变，JobsVirtualRow → rowCtx 无需改动。
 * 窄屏沿用正式 1100 / 640 断点：≤1100 折成三段式行卡，≤640 两列（信息在左、操作在右），390 不横向溢出。
 */
import { computed, nextTick, ref, useId } from 'vue'
import AppIcon from '../AppIcon.vue'
import JobsRowMenu from './JobsRowMenu.vue'
import type { Job } from '../../api'
import { cronText, notifyText, statePill } from '../../lib/jobs'

type RowMenuAction = 'ddl' | 'compare' | 'group' | 'copy' | 'edit' | 'remove'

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
    /** FE-05：当前角色可否执行写操作（后端 PUT/POST/DELETE /api/jobs* 均为 Admin）；false 时禁用并给原因。 */
    canManage?: boolean
    /** 无权写操作时的 title / aria 说明。 */
    manageDeniedReason?: string
  }>(),
  {
    variant: 'loose',
    lastState: '',
    upstream: 0,
    busyRunId: null,
    busyToggleId: null,
    busyDdlId: null,
    busyCmpId: null,
    canManage: true,
    manageDeniedReason: '',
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
const manageBlocked = computed(() => !props.canManage)
const manageReason = computed(() => props.manageDeniedReason || '当前角色无权执行该写操作，请联系系统管理员授权')
const hasMeta = computed(() => !!props.job.verify_rows || !!props.job.notify)
const cronLabel = computed(() => cronText(props.job.cron))
/** 与 Demo modeOfJob 同规则：任一表按列切片 → 按列切片；否则全量。 */
const modeLabel = computed(() => ((props.job.tables ?? []).some((t) => t.load_mode === 'slice') ? '按列切片' : '全量'))
const enabledLabel = computed(() => (props.job.enabled ? '已启用' : '未启用'))

/* ------------------------------ 行内更多菜单（仅本行，不升到全局状态） ------------------------------ */
const moreBtn = ref<HTMLButtonElement | null>(null)
const menuOpen = ref(false)
const menuInitialFocus = ref<'first' | 'last'>('first')
const menuId = `jobs-row-menu-${useId()}`

function openMenu(which: 'first' | 'last' = 'first'): void {
  menuInitialFocus.value = which
  menuOpen.value = true
}
function toggleMenu(): void {
  if (menuOpen.value) closeMenu('restore')
  else openMenu('first')
}
function openMenuByKey(which: 'first' | 'last'): void {
  if (menuOpen.value) return
  openMenu(which)
}
function closeMenu(mode: 'restore' | 'auto' | 'none' = 'auto'): void {
  if (!menuOpen.value) return
  menuOpen.value = false
  if (mode === 'none') return
  // 等菜单从 body 移除、行内「更多」按钮仍在 DOM 时再处理焦点：
  // - restore：Esc / resize / 点触发按钮收起 → 明确还给触发按钮；
  // - auto：选中动作 / 点外部 / 滚动 → 若焦点掉到 body（例如被移除的菜单项带走了焦点）就还给触发按钮，
  //   但如果随后打开的弹层已经把焦点接走（或用户点了别的可聚焦控件），绝不抢回来。
  void nextTick(() => {
    const btn = moreBtn.value
    if (!btn || !btn.isConnected) return
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (mode === 'restore') {
      if (active !== btn) btn.focus({ preventScroll: true })
      return
    }
    if (!active || active === document.body) btn.focus({ preventScroll: true })
  })
}
function onMenuAction(action: RowMenuAction): void {
  // 子任务的菜单只有「编辑」；即便收到别的 action 也不越权触发不存在的 ctx 回调。
  if (isGroupKid.value && action !== 'edit') return
  switch (action) {
    case 'ddl':
      emit('ddl', props.job)
      break
    case 'compare':
      emit('compare', props.job)
      break
    case 'group':
      emit('group', props.job)
      break
    case 'copy':
      emit('copy', props.job)
      break
    case 'edit':
      emit('edit', props.job)
      break
    case 'remove':
      emit('remove', props.job)
      break
  }
}
</script>

<template>
  <div class="jr" :class="{ kid: isGroupKid, 'is-menu-open': menuOpen }">
    <div class="c-main">
      <div class="jr-name">
        <span class="jr-title" :title="job.name">{{ job.name }}</span>
        <span v-if="upstream" class="tag up" :title="`有 ${upstream} 个上游依赖，上游跑完才会轮到它`">有上游 {{ upstream }}</span>
      </div>
      <div class="jr-sub" :title="`#${job.id} · 目标库 ${job.target_db || '—'}`">
        <span class="mono jr-id">#{{ job.id }}</span>
        <span class="dot-sep" aria-hidden="true">·</span>
        <span class="jr-db">目标库 {{ job.target_db || '—' }}</span>
      </div>
    </div>

    <!-- 表数 + 调度/模式：桌面分别占第 2、3 列（display: contents），窄屏合并成 facts 一组 -->
    <div class="c-facts">
      <div class="c-tables" :title="`${job.tables.length} 张表`">
        <span class="num">{{ job.tables.length }}</span>
        <span class="unit">表</span>
      </div>
      <div class="c-cron" :title="`调度：${cronLabel} · 模式：${modeLabel}`">
        <span class="cron-main">{{ cronLabel }}</span>
        <span class="cron-mode">{{ modeLabel }}</span>
      </div>
    </div>

    <div class="c-status">
      <span class="pill" :class="job.enabled ? 'ok' : 'idle'"><span class="dot" />{{ enabledLabel }}</span>
      <span class="pill" :class="st.cls" :title="`最近一次运行：${st.text}`"><span class="dot" />{{ st.text }}</span>
    </div>

    <div class="c-meta">
      <span class="meta-item" :title="`并行度 ${job.parallelism}`">并行 {{ job.parallelism }}</span>
      <span v-if="job.verify_rows" class="tiny-tag">行数校验</span>
      <span v-if="job.notify" class="tiny-tag">{{ notifyText(job.notify) }}</span>
      <span v-if="!hasMeta" class="meta-dim" title="未开启行数校验，也没有配置告警">—</span>
    </div>

    <div class="c-acts">
      <!-- 开关：role=switch + aria-checked，可访问名称沿用「启用 / 暂停」前缀并带上任务名 -->
      <button
        type="button"
        role="switch"
        class="jr-switch"
        :class="{ 'is-on': job.enabled }"
        :aria-checked="job.enabled"
        :aria-label="`${job.enabled ? '暂停' : '启用'}调度：${job.name}`"
        :aria-busy="busyToggle ? 'true' : undefined"
        :title="manageBlocked ? manageReason : busyToggle ? '处理中…' : job.enabled ? '暂停调度' : '启用调度'"
        :disabled="busyToggle || manageBlocked"
        :aria-disabled="manageBlocked ? 'true' : undefined"
        :data-toggle-job="job.id"
        @click="emit('toggle', job)"
      >
        <span class="jr-switch-track" aria-hidden="true"><span class="jr-switch-knob" /></span>
      </button>

      <button
        type="button"
        class="btn btn-sm btn-primary jr-run"
        :disabled="busyRun || manageBlocked"
        :aria-busy="busyRun ? 'true' : undefined"
        :aria-label="`运行 ${job.name}`"
        :title="manageBlocked ? manageReason : `运行 ${job.name}`"
        :aria-disabled="manageBlocked ? 'true' : undefined"
        :data-run-job="job.id"
        @click="emit('run', job)"
      >
        <span v-if="busyRun" class="jr-spin" aria-hidden="true" />
        <svg v-else class="jr-play" width="11" height="11" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M8 5.2c0-1.1 1.2-1.8 2.1-1.2l10.4 6.8a1.4 1.4 0 0 1 0 2.4L10.1 20c-.9.6-2.1-.1-2.1-1.2V5.2Z" fill="currentColor" />
        </svg>
        <span>{{ busyRun ? '启动中…' : '运行' }}</span>
      </button>

      <button
        ref="moreBtn"
        type="button"
        class="btn btn-sm btn-ghost jr-more"
        :aria-label="`更多操作：${job.name}`"
        :title="`更多操作：${job.name}`"
        aria-haspopup="menu"
        :aria-expanded="menuOpen"
        :aria-controls="menuOpen ? menuId : undefined"
        :data-more-job="job.id"
        @click="toggleMenu"
        @keydown.down.prevent="openMenuByKey('first')"
        @keydown.up.prevent="openMenuByKey('last')"
      >
        <AppIcon name="more" :size="17" />
      </button>
    </div>

    <!-- 菜单自身 Teleport 到 body；关闭时不挂载、不注册任何全局监听 -->
    <JobsRowMenu
      v-if="menuOpen"
      :job="job"
      :variant="variant"
      :anchor="moreBtn"
      :menu-id="menuId"
      :initial-focus="menuInitialFocus"
      :busy-ddl="busyDdl"
      :busy-cmp="busyCmp"
      :can-manage="canManage"
      :manage-denied-reason="manageDeniedReason"
      @action="onMenuAction"
      @close="closeMenu"
    />
  </div>
</template>

<style scoped>
/* ── Desktop: one six-track row, columns shared with Demo's job-row ───── */
.jr {
  --jr-cols: minmax(250px, 1.55fr) 54px 112px 146px 184px 148px;
  display: grid;
  grid-template-columns: var(--jr-cols);
  align-items: center;
  column-gap: 12px;
  min-height: 58px;
  padding: 9px 16px;
  border-top: 1px solid var(--line-soft, rgba(38, 51, 42, 0.065));
  min-width: 0;
  background-color: transparent;
  transition: background-color 140ms ease;
}
.jr:first-child {
  border-top: 0;
}
.jr:hover,
.jr:focus-within,
.jr.is-menu-open {
  background-color: rgba(243, 247, 244, 0.76);
}
.jr.kid {
  /* 子任务归属提示：不额外缩进整行，六列仍与单独任务对齐；只在主信息列加一条柔和的分支竖线。 */
  background-image: linear-gradient(90deg, rgba(82, 111, 93, 0.05), rgba(82, 111, 93, 0) 190px);
}

.c-main {
  min-width: 0;
}
.jr.kid .c-main {
  position: relative;
  padding-left: 14px;
}
.jr.kid .c-main::before {
  content: '';
  position: absolute;
  left: 1px;
  top: 3px;
  bottom: 3px;
  width: 2px;
  border-radius: 2px;
  background: linear-gradient(180deg, rgba(82, 111, 93, 0.34), rgba(82, 111, 93, 0.1));
}
.jr-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.jr-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--ink, #232a25);
  font-size: 13.5px;
  font-weight: 630;
  letter-spacing: -0.008em;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jr-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  margin-top: 2px;
  overflow: hidden;
  color: var(--muted, #4c584f);
  font-size: 11.5px;
  line-height: 1.4;
  white-space: nowrap;
}
.jr-id {
  flex: none;
  color: var(--muted, #4c584f);
  font-size: 10.5px;
  opacity: 0.9;
}
.dot-sep {
  flex: none;
  opacity: 0.55;
}
.jr-db {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tag.up {
  display: inline-flex;
  align-items: center;
  flex: none;
  height: 20px;
  padding: 0 7px;
  border: 1px solid var(--accent-line, rgba(78, 108, 89, 0.22));
  border-radius: 999px;
  background: var(--accent-soft, rgba(78, 108, 89, 0.105));
  color: var(--accent-strong, #3e5948);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.6);
  font-size: 10.5px;
  font-weight: 560;
  line-height: 1;
  white-space: nowrap;
}

/* 桌面把表数 / 调度拆成第 2、3 个 grid item；窄屏时用 grid-area: facts 合并成一组 */
.c-facts {
  display: contents;
}

.c-tables {
  display: flex;
  align-items: baseline;
  justify-content: flex-end;
  gap: 2px;
  min-width: 0;
  color: var(--ink-2, #3b473f);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.c-tables .num {
  color: var(--ink, #232a25);
  font-size: 13px;
  font-weight: 620;
  line-height: 1.2;
}
.c-tables .unit {
  color: var(--muted, #4c584f);
  font-size: 11px;
}

.c-cron {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  min-width: 0;
}
.cron-main {
  max-width: 100%;
  overflow: hidden;
  color: var(--ink-2, #3b473f);
  font-size: 12px;
  font-weight: 560;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cron-mode {
  color: var(--muted, #4c584f);
  font-size: 10.5px;
  line-height: 1.35;
  white-space: nowrap;
}

.c-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}
.c-status .pill {
  height: 23px;
  padding: 0 8px;
  gap: 4px;
  font-size: 10.5px;
  line-height: 1;
}
.c-status .pill .dot {
  width: 5px;
  height: 5px;
  box-shadow: 0 0 0 2px color-mix(in srgb, currentColor 14%, transparent);
}

.c-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
  color: var(--muted, #4c584f);
  font-size: 10.5px;
  line-height: 1.4;
}
.meta-item {
  margin-right: 1px;
  white-space: nowrap;
}
.meta-dim {
  opacity: 0.55;
}
.tiny-tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 6px;
  border: 1px solid var(--line-soft, rgba(38, 51, 42, 0.065));
  border-radius: 999px;
  background: var(--surface-2, #f5f6f2);
  color: var(--ink-2, #3b473f);
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
}

/* ── Actions: switch + primary run + quiet overflow ──────────────────── */
.c-acts {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  min-width: 0;
  flex-wrap: nowrap;
}
.c-acts .btn {
  height: 32px;
  padding: 0 10px;
  font-size: 11.5px;
}
.jr-run {
  min-width: 62px;
  gap: 4px;
  padding: 0 10px;
}
.jr-play {
  flex: none;
  color: currentColor;
}
.jr-spin {
  width: 11px;
  height: 11px;
  flex: none;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: jr-spin 0.7s linear infinite;
}
@keyframes jr-spin {
  to {
    transform: rotate(360deg);
  }
}
.jr-more {
  width: 32px;
  min-width: 32px;
  padding: 0;
  color: var(--ink-2, #3b473f);
}
.jr-more:hover:not(:disabled),
.jr-more[aria-expanded='true'] {
  background: rgba(64, 82, 73, 0.065);
  color: var(--ink, #232a25);
}
.jr-more[aria-expanded='true'] {
  box-shadow: inset 0 1px 3px rgba(28, 42, 34, 0.14);
}

.jr-switch {
  flex: none;
  width: 36px;
  height: 32px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    box-shadow 140ms ease,
    transform 140ms ease;
}
.jr-switch:hover:not(:disabled) {
  border-color: var(--line-soft, rgba(38, 51, 42, 0.065));
  background: rgba(64, 82, 73, 0.06);
}
.jr-switch:active:not(:disabled) {
  transform: scale(0.985);
  background: var(--surface-3, #eef1ec);
  box-shadow: inset 0 1px 3px rgba(28, 42, 34, 0.14);
}
.jr-switch:focus-visible {
  outline: 2px solid var(--focus, var(--accent, #3f6a52));
  outline-offset: 2px;
}
.jr-switch:disabled {
  cursor: progress;
  opacity: 0.6;
}
.jr-switch-track {
  display: block;
  width: 36px;
  height: 20px;
  border: 1px solid rgba(46, 62, 54, 0.14);
  border-radius: 999px;
  background: rgba(80, 96, 89, 0.22);
  box-shadow: inset 0 1px 2px rgba(28, 42, 35, 0.16);
  transition:
    background 150ms ease,
    border-color 150ms ease;
}
.jr-switch-knob {
  display: block;
  width: 16px;
  height: 16px;
  margin: 1px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(23, 37, 29, 0.3);
  transition: transform 150ms var(--ease, cubic-bezier(0.2, 0.8, 0.2, 1));
}
.jr-switch.is-on .jr-switch-track {
  border-color: rgba(255, 255, 255, 0.2);
  background: linear-gradient(180deg, #617e6b, #4e6b59);
  box-shadow: inset 0 1px 2px rgba(24, 45, 32, 0.25);
}
.jr-switch.is-on .jr-switch-knob {
  transform: translateX(16px);
}

/* ── Responsive 1: tighten six tracks before hiding the policy column ── */
@media (min-width: 1321px) and (max-width: 1380px) {
  .jr {
    --jr-cols: minmax(240px, 1fr) 42px 94px 134px 184px 148px;
    column-gap: 10px;
  }
}
@media (max-width: 1320px) and (min-width: 1101px) {
  .jr {
    --jr-cols: minmax(0, 1.55fr) 46px 104px 142px 148px;
    column-gap: 10px;
  }
  .c-meta {
    display: none;
  }
}

/* ── Responsive 2 (formal 1100 breakpoint): three-line row card ──────── */
@media (max-width: 1100px) {
  .jr {
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-areas:
      'main main main'
      'facts status acts'
      'policy policy policy';
    align-items: center;
    column-gap: 10px;
    row-gap: 6px;
    min-height: 0;
    padding: 11px 14px 12px;
  }
  .c-main {
    grid-area: main;
  }
  .c-facts {
    grid-area: facts;
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .c-tables {
    justify-content: flex-start;
  }
  .c-cron {
    flex-direction: row;
    align-items: baseline;
    gap: 5px;
  }
  .cron-mode::before {
    content: '·';
    margin-right: 4px;
    color: var(--muted, #4c584f);
  }
  .c-status {
    grid-area: status;
    flex-wrap: nowrap;
    justify-self: start;
  }
  .c-meta {
    grid-area: policy;
    display: flex;
  }
  .c-acts {
    grid-area: acts;
    justify-content: flex-end;
  }
}

/* ── Responsive 3 (formal 640 breakpoint): 2-column mobile row ───────── */
@media (max-width: 640px) {
  .jr {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      'main main'
      'facts acts'
      'status acts'
      'policy policy';
  }
  .c-status {
    flex-wrap: wrap;
  }
  .c-acts {
    align-self: center;
  }
}

/* Narrow phones (<380): let facts use the full row, keep status + actions on one line. */
@media (max-width: 379px) {
  .jr {
    grid-template-areas:
      'main main'
      'facts facts'
      'status acts'
      'policy policy';
    column-gap: 6px;
  }
  .c-status .pill {
    padding: 0 6px;
  }
  .jr-run {
    min-width: 56px;
    padding: 0 7px;
  }
  .c-acts {
    gap: 2px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .jr,
  .jr-switch,
  .jr-switch-track,
  .jr-switch-knob {
    transition: none;
  }
  .jr-spin {
    animation: none;
  }
}
</style>
