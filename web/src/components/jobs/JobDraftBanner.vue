<script setup lang="ts">
/**
 * 任务编辑本地草稿恢复条 / 告警条（P0 草稿恢复）。
 *
 * 只在两种时机出现：
 *  - 首次加载完成后发现可恢复草稿（available / conflict），或用户恢复后（restored）；
 *  - IndexedDB 不可用 / 写入失败 / 清理失败时的非阻断告警（warning）。
 * 只负责展示与抛事件，状态与持久化由 useJobDraftRecovery 管理；不写网络、不写日志。
 * 设计：内容层不透明 surface（实色渐变 + 发丝线），不叠 backdrop-filter；按钮沿用全站胶囊 .btn。
 */
import { computed } from 'vue'
import AppIcon from '../AppIcon.vue'
import type { JobDraftPersistState, JobDraftSaveState, JobDraftUiState } from '../../lib/jobDraft'
import type { DraftLockMode, DraftLockState } from '../../lib/draftCoordination'

const props = withDefaults(
  defineProps<{
    state: JobDraftUiState
    savedAt?: number | null
    saveState?: JobDraftSaveState | null
    warning?: string
    warningDismissed?: boolean
    details?: string[]
    /** DRAFT-01：跨标签页编辑权状态；held 时不渲染占用提示。 */
    lockState?: DraftLockState
    lockReason?: string
    lockMode?: DraftLockMode
    webLocksSupported?: boolean
    /** DRAFT-02：明确的本机草稿持久化状态（由 JobForm 状态条展示；这里只用于读屏摘要）。 */
    persistState?: JobDraftPersistState
  }>(),
  {
    savedAt: null,
    saveState: null,
    warning: '',
    warningDismissed: false,
    details: () => [],
    lockState: 'held',
    lockReason: '',
    lockMode: 'weblocks+lease',
    webLocksSupported: true,
    persistState: 'clean',
  },
)

const emit = defineEmits<{
  (e: 'restore'): void
  (e: 'discard'): void
  (e: 'load-server'): void
  (e: 'dismiss-warning'): void
  (e: 'dismiss'): void
  (e: 'takeover'): void
  (e: 'refresh-server'): void
  (e: 'close-editor'): void
}>()

const recoveryVisible = computed(() => props.state === 'available' || props.state === 'conflict' || props.state === 'restored')
const showWarning = computed(() => !!props.warning && !props.warningDismissed)

const lockNoticeVisible = computed(
  () => props.lockState !== 'held' && props.lockReason !== 'saved-self',
)
const lockTitle = computed(() => {
  if (props.lockState === 'blocked') return '此任务已在其他标签页编辑'
  if (props.lockState === 'takeover') return '可以接管编辑'
  if (props.lockState === 'stale') return '其他标签页已保存，此页内容可能已过期'
  if (props.lockState === 'uncoordinated') return '无法协调多标签页编辑'
  return ''
})
const lockMessage = computed(() => {
  if (props.lockState === 'blocked') {
    if (props.lockReason === 'storage-unavailable') {
      return '另一个标签页正在编辑此任务，但本机草稿存储暂不可用，无法确认对方租约状态。本页保持只读，不会写入本地草稿或覆盖服务器。'
    }
    return '当前标签页为只读查看：不会写入本地草稿，也不会自动保存或覆盖服务端。需要继续编辑时，请先接管写入权（接管前会重新检查服务端版本）。'
  }
  if (props.lockState === 'takeover') {
    if (props.lockReason === 'lease-expired' || props.lockReason === 'expired') {
      return '原编辑标签页的租约已过期（页面可能被休眠、冻结或异常退出）。接管前会重新检查服务端版本；若服务端已更新，会先刷新并要求再次确认。'
    }
    if (props.lockReason === 'heartbeat-lost') {
      return '本页无法继续续约本机编辑租约，已暂停自动保存。请检查本机存储后重新接管；接管前会重新检查服务端版本。'
    }
    return '原编辑标签页已释放编辑权（关闭、崩溃或租约过期）。接管前会重新检查服务端版本；若服务端已更新，会先刷新并要求再次确认。'
  }
  if (props.lockState === 'stale') {
    return '其他标签页已成功保存此任务，本页不会再把旧内容写回本地草稿或服务器。请先刷新服务端版本（重新拉取任务与依赖并更新基线），再决定是否继续编辑，或关闭本页。'
  }
  if (props.lockState === 'uncoordinated') {
    return '当前浏览器同时禁用了 Web Locks 与本机 IndexedDB 存储，无法保证多个标签页不会互相覆盖。为避免并发覆盖，本页已暂停编辑与本地草稿写入；请只在一个标签页打开此任务，或更换/升级浏览器后重试。'
  }
  return ''
})
const lockCoordNote = computed(() => {
  if (props.lockMode === 'lease-only') {
    return '浏览器不支持 Web Locks：已降级为本机租约协调（随机编辑实例 + TTL 心跳；租约过期后其他标签页可接管）。'
  }
  if (props.lockMode === 'weblocks-only') {
    return '本机草稿存储不可用：已用 Web Locks 阻止其他标签页同时编辑；页面崩溃后锁会自动释放，但本机草稿无法保存。'
  }
  return ''
})
const canTakeover = computed(() => props.lockState === 'blocked' || props.lockState === 'takeover')

const title = computed(() => {
  if (props.state === 'conflict') return '发现本地草稿，但服务端配置已更新'
  if (props.state === 'available') return '发现未保存的本地草稿'
  if (props.saveState === 'deps-pending') return '任务主体已保存，仅上游依赖草稿待保存'
  if (props.saveState === 'save-failed') return '已恢复本地草稿（上次保存失败）'
  return '已恢复本地草稿，尚未保存到服务器'
})

const restoredMessage = computed(() => {
  if (props.saveState === 'deps-pending') {
    return '任务主体已在服务端保存，草稿里只有尚未保存的上游依赖；核对后可点「仅保存依赖」，或放弃草稿还原为服务端版本。'
  }
  if (props.saveState === 'save-failed') {
    return '上次向服务端保存没有成功，草稿里的修改仍未保存；请核对后重新保存。'
  }
  return '已把草稿内容填入表单，目前尚未保存到服务器；直接继续编辑或保存即可。'
})

const timeText = computed(() => {
  const ts = props.savedAt
  if (ts == null || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
})
</script>

<template>
  <div v-if="recoveryVisible || showWarning || lockNoticeVisible || lockCoordNote" class="jdb-stack">
    <section
      v-if="lockNoticeVisible"
      class="jdb jdb--lock"
      :class="[`jdb--lock-${lockState}`, { 'jdb--conflict': lockState === 'blocked' || lockState === 'stale' }]"
      role="alert"
      aria-live="assertive"
      data-draft-lock-notice
      :data-draft-lock-state="lockState"
      :data-draft-lock-reason="lockReason"
      :data-draft-lock-mode="lockMode"
    >
      <AppIcon :name="lockState === 'takeover' ? 'info' : 'warning'" :size="18" />
      <div class="jdb-body">
        <div class="jdb-head">
          <strong class="jdb-title">{{ lockTitle }}</strong>
        </div>
        <p class="jdb-msg">{{ lockMessage }}</p>
        <p v-if="lockCoordNote" class="jdb-msg jdb-coord-note" data-draft-lock-coordination-note>{{ lockCoordNote }}</p>
        <div class="jdb-actions">
          <button v-if="canTakeover" type="button" class="btn btn-sm btn-primary" data-draft-action="takeover" @click="emit('takeover')">
            接管编辑
          </button>
          <button v-if="lockState !== 'uncoordinated'" type="button" class="btn btn-sm" data-draft-action="refresh-server" @click="emit('refresh-server')">
            刷新服务端版本
          </button>
          <button type="button" class="btn btn-sm btn-ghost" data-draft-action="close-editor" @click="emit('close-editor')">关闭</button>
        </div>
      </div>
    </section>
    <div v-else-if="lockCoordNote" class="jdb jdb--coord" role="status" data-draft-lock-coordination-note :data-draft-lock-mode="lockMode">
      <AppIcon name="info" :size="16" />
      <div class="jdb-body">
        <p class="jdb-msg">{{ lockCoordNote }}</p>
      </div>
    </div>

    <section
      v-if="recoveryVisible"
      class="jdb"
      :class="[`jdb--${state}`, { 'jdb--warn': state === 'conflict' }]"
      :role="state === 'conflict' ? 'alert' : 'status'"
      :aria-live="state === 'conflict' ? 'assertive' : 'polite'"
      data-draft-recovery
      :data-draft-state="state"
      :data-draft-save-state="saveState || ''"
      :data-draft-conflict="state === 'conflict' ? '' : undefined"
    >
      <AppIcon :name="state === 'conflict' ? 'warning' : 'info'" :size="18" />
      <div class="jdb-body">
        <div class="jdb-head">
          <strong class="jdb-title">{{ title }}</strong>
          <span v-if="timeText" class="jdb-time">保存于 {{ timeText }}</span>
        </div>
        <p v-if="state === 'conflict'" class="jdb-msg">
          服务端任务配置在你保存这份草稿之后发生了变化。恢复本地草稿只会填入表单、不会自动覆盖服务端；请核对后再保存，或直接载入服务端版本。
        </p>
        <p v-else-if="state === 'available'" class="jdb-msg">这份草稿基于当前服务端版本，尚未保存；恢复后需由你确认保存才会写入服务端。</p>
        <p v-else class="jdb-msg">{{ restoredMessage }}</p>
        <ul v-if="details.length" class="jdb-details">
          <li v-for="(d, i) in details" :key="i">{{ d }}</li>
        </ul>
        <div class="jdb-actions">
          <template v-if="state === 'available' || state === 'conflict'">
            <button type="button" class="btn btn-sm btn-primary" data-draft-action="restore" @click="emit('restore')">
              {{ state === 'conflict' ? '恢复本地草稿（仅填入表单）' : '恢复草稿' }}
            </button>
            <button v-if="state === 'conflict'" type="button" class="btn btn-sm" data-draft-action="load-server" @click="emit('load-server')">
              载入服务端版本
            </button>
            <button type="button" class="btn btn-sm btn-ghost" data-draft-action="discard" @click="emit('discard')">放弃草稿</button>
          </template>
          <template v-else>
            <button type="button" class="btn btn-sm btn-ghost" data-draft-action="discard" @click="emit('discard')">
              放弃草稿并还原
            </button>
            <button type="button" class="btn btn-sm btn-ghost" data-draft-action="dismiss" @click="emit('dismiss')">收起</button>
          </template>
        </div>
      </div>
    </section>

    <div v-if="showWarning" class="jdb jdb--warning" role="status" data-draft-warning>
      <AppIcon name="warning" :size="16" />
      <div class="jdb-body">
        <p class="jdb-msg">{{ warning }}</p>
      </div>
      <button type="button" class="btn btn-sm btn-ghost jdb-warn-dismiss" data-draft-action="dismiss" @click="emit('dismiss-warning')">
        知道了
      </button>
    </div>
  </div>
</template>

<style scoped>
.jdb-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.jdb {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--r-md);
  border: 1px solid rgba(82, 111, 93, 0.22);
  background: linear-gradient(180deg, #f7faff, #eef4ff);
  color: var(--ink);
  font-size: var(--fs-sm);
  line-height: 1.55;
  min-width: 0;
}
.jdb > :deep(svg) {
  flex: 0 0 auto;
  margin-top: 1px;
  color: var(--accent);
}
.jdb--conflict,
.jdb--warning {
  border-color: rgba(184, 117, 0, 0.28);
  background: linear-gradient(180deg, #fffaf0, #fff5e2);
}
.jdb--conflict > :deep(svg),
.jdb--warning > :deep(svg) {
  color: var(--warn-ink);
}
.jdb--restored {
  border-color: rgba(15, 157, 104, 0.24);
  background: linear-gradient(180deg, #f6fdf9, #eefaf4);
}
.jdb--restored > :deep(svg) {
  color: var(--ok-ink);
}
.jdb--lock-takeover {
  border-color: rgba(82, 111, 93, 0.22);
  background: linear-gradient(180deg, #f7faff, #eef4ff);
}
.jdb--lock-takeover > :deep(svg) {
  color: var(--accent);
}
.jdb--coord {
  border-color: rgba(184, 117, 0, 0.22);
  background: linear-gradient(180deg, #fffdf7, #fff8ea);
}
.jdb--coord > :deep(svg) {
  color: var(--warn-ink);
}
.jdb-coord-note {
  font-size: var(--fs-xs);
  color: var(--muted);
}
.jdb-body {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.jdb-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.jdb-title {
  font-size: var(--fs-md);
  font-weight: 640;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.jdb-time {
  font-size: var(--fs-xs);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.jdb-msg {
  margin: 0;
  color: var(--ink-2);
  overflow-wrap: anywhere;
  user-select: text;
}
.jdb-details {
  margin: 2px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: var(--muted);
  overflow-wrap: anywhere;
  user-select: text;
}
.jdb-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.jdb-actions .btn {
  min-height: 32px;
  height: auto;
  padding: 4px 12px;
  white-space: normal;
  text-align: left;
  line-height: 1.35;
}
.jdb-actions .btn:focus-visible,
.jdb-warn-dismiss:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.jdb-warn-dismiss {
  flex: 0 0 auto;
  min-height: 32px;
  height: auto;
}
@media (max-width: 640px) {
  .jdb {
    flex-wrap: wrap;
    padding: 11px 12px;
  }
  .jdb-actions {
    width: 100%;
  }
  .jdb-actions .btn,
  .jdb-warn-dismiss {
    min-height: 40px;
  }
  .jdb-actions .btn {
    flex: 1 1 auto;
    justify-content: center;
    text-align: center;
  }
  .jdb-warn-dismiss {
    margin-left: auto;
  }
}
@media (pointer: coarse), (max-width: 640px) {
  .jdb-actions .btn,
  .jdb-warn-dismiss {
    min-height: 44px;
  }
}
@media (prefers-color-scheme: dark) {
  /* 这里原先是浅色渐变：浅色字放在浅奶油底上，在 JobDialog 深色模式下几乎不可读
     （2026-12-18 用户截图暴露）。按同一语义分别给 info / warn / ok 的暗色实底。 */
  .jdb {
    border-color: rgba(82, 111, 93, 0.30);
    background: linear-gradient(180deg, rgba(28, 45, 82, 0.94), rgba(22, 36, 66, 0.90));
    color: var(--ink);
  }
  .jdb--conflict,
  .jdb--warning,
  .jdb--coord {
    border-color: rgba(228, 167, 60, 0.36);
    background: linear-gradient(180deg, rgba(67, 52, 24, 0.94), rgba(48, 38, 18, 0.90));
  }
  .jdb--restored {
    border-color: rgba(48, 199, 145, 0.30);
    background: linear-gradient(180deg, rgba(24, 53, 46, 0.94), rgba(18, 44, 38, 0.90));
  }
  .jdb--lock-takeover {
    border-color: rgba(82, 111, 93, 0.30);
    background: linear-gradient(180deg, rgba(28, 45, 82, 0.94), rgba(22, 36, 66, 0.90));
  }
  .jdb-title { color: var(--ink); }
  .jdb-msg { color: var(--ink-2); }
  .jdb-coord-note { color: var(--ink-2); }
  .jdb-details, .jdb-time { color: var(--muted); }
}
@media (prefers-contrast: more) {
  .jdb {
    border-color: var(--ink);
    background: var(--surface);
  }
}
@media (prefers-reduced-motion: reduce) {
  .jdb,
  .jdb * {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
}
</style>
