<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from './AppIcon.vue'
import { answerConfirm, dismissToast, feedbackState } from '../lib/feedback'

const confirm = computed(() => feedbackState.confirm)

const kindLabel: Record<string, string> = {
  success: '成功',
  error: '错误',
  info: '提示',
  warning: '注意',
}

function iconOf(kind: string): 'check' | 'warning' | 'info' | 'close' {
  if (kind === 'success') return 'check'
  if (kind === 'error') return 'warning'
  if (kind === 'warning') return 'warning'
  return 'info'
}
</script>

<template>
  <!-- 整层 Teleport 到 body：v-sheet / JobsModal 会把 #app 设为 inert，
       反馈层若留在 #app 内，确认框会点不动、toast 播报区也会被冻住。 -->
  <Teleport to="body">
  <!-- 全局确认框：与业务弹层同一套 material + v-sheet 焦点/ESC 行为 -->
  <div
    v-if="confirm"
    class="overlay sf-confirm-overlay"
    v-sheet
    @click.self="answerConfirm(false)"
  >
    <div class="sheet sf-confirm" role="document">
      <div class="sheet-head">
        <span class="sf-confirm-mark" :class="{ danger: confirm.danger }" aria-hidden="true">
          <AppIcon :name="confirm.danger ? 'warning' : 'info'" :size="22" />
        </span>
        <div>
          <h2>{{ confirm.title }}</h2>
          <p v-if="confirm.message" class="sub">{{ confirm.message }}</p>
        </div>
      </div>
      <div v-if="confirm.detail" class="sf-confirm-detail">{{ confirm.detail }}</div>
      <div class="sheet-foot">
        <button type="button" class="btn btn-ghost" @click="answerConfirm(false)">
          {{ confirm.cancelText || '取消' }}
        </button>
        <button
          type="button"
          class="btn"
          :class="confirm.danger ? 'btn-danger' : 'btn-primary'"
          @click="answerConfirm(true)"
        >
          {{ confirm.confirmText || (confirm.danger ? '确认执行' : '确认') }}
        </button>
      </div>
    </div>
  </div>

  <!-- Toast 播报区：固定且不参与主布局；aria-live 独立于对话框 inert 区域 -->
  <div class="sf-toasts" aria-live="polite" aria-atomic="false">
    <TransitionGroup name="sf-toast">
      <div
        v-for="t in feedbackState.toasts"
        :key="t.id"
        class="sf-toast"
        :class="[t.kind]"
        :role="t.kind === 'error' ? 'alert' : 'status'"
      >
        <span class="sf-toast-ico" aria-hidden="true">
          <AppIcon :name="iconOf(t.kind)" :size="17" />
        </span>
        <span class="sf-toast-txt">
          <span class="sr-only">{{ kindLabel[t.kind] || '提示' }}：</span>{{ t.message }}
        </span>
        <button
          type="button"
          class="sf-toast-x"
          :aria-label="`关闭${kindLabel[t.kind] || '提示'}`"
          @click="dismissToast(t.id)"
        >
          <AppIcon name="close" :size="12" />
        </button>
      </div>
    </TransitionGroup>
  </div>
  </Teleport>
</template>

<style scoped>
.sf-confirm-overlay { z-index: var(--z-confirm); }
.sf-confirm {
  width: min(460px, calc(100vw - 32px));
  padding: 22px;
}
.sf-confirm .sheet-head { align-items: flex-start; gap: 12px; margin-bottom: 12px; }
.sf-confirm .sheet-head .sub { margin-top: 5px; overflow-wrap: anywhere; }
.sf-confirm-mark {
  width: 38px; height: 38px; flex: 0 0 auto;
  display: grid; place-items: center;
  border-radius: var(--r-md);
  color: var(--accent);
  background: rgba(82, 111, 93, 0.1);
  border: 1px solid rgba(82, 111, 93, 0.2);
}
.sf-confirm-mark.danger { color: var(--err-ink); background: rgba(208, 59, 87, 0.1); border-color: rgba(208, 59, 87, 0.24); }
.sf-confirm-detail {
  margin: 0 0 16px; padding: 11px 13px;
  border-radius: var(--r-md);
  background: var(--sunken);
  border: 1px solid var(--line);
  color: var(--ink-2); font-size: var(--fs-md); line-height: var(--line-h);
  overflow-wrap: anywhere;
  max-height: 220px; overflow: auto;
}
.sf-confirm .sheet-foot { margin-top: 4px; }

.sf-toasts {
  position: fixed; top: 20px; right: 20px; z-index: var(--z-toast);
  display: flex; flex-direction: column; align-items: flex-end; gap: 9px;
  width: min(390px, calc(100vw - 28px));
  pointer-events: none;
}
.sf-toast {
  pointer-events: auto;
  display: flex; align-items: flex-start; gap: 9px;
  max-width: 100%;
  padding: 10px 10px 10px 12px;
  border-radius: var(--r-md);
  /* 内容面：不透明实色 + 发丝线 + 贴地影；不使用 backdrop-filter */
  background: #fff;
  border: 1px solid var(--line-strong);
  box-shadow: 0 14px 34px -18px rgba(15, 23, 42, 0.5), 0 2px 6px rgba(15, 23, 42, 0.06);
  color: var(--ink); font-size: var(--fs-md); line-height: 1.5;
}
.sf-toast-ico { display: grid; place-items: center; margin-top: 2px; color: var(--accent); flex: none; }
.sf-toast.error { border-color: rgba(208, 59, 87, 0.32); }
.sf-toast.error .sf-toast-ico { color: var(--err-ink); }
.sf-toast.warning .sf-toast-ico { color: var(--warn-ink); }
.sf-toast.success .sf-toast-ico { color: var(--ok-ink); }
.sf-toast-txt { flex: 1; min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.sf-toast-x {
  flex: none; display: grid; place-items: center;
  width: 24px; height: 24px; padding: 0;
  border: 0; border-radius: var(--capsule);
  background: transparent; color: var(--muted); cursor: pointer;
}
.sf-toast-x:hover { background: var(--sunken); color: var(--ink); }
.sf-toast-x:active {
  background: var(--sunken-strong, rgba(15, 23, 42, 0.065));
  box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14);
  transform: scale(0.94);
}
.sf-toast-x:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.sf-toast-enter-active, .sf-toast-leave-active { transition: opacity 0.18s var(--ease), transform 0.18s var(--ease); }
.sf-toast-enter-from, .sf-toast-leave-to { opacity: 0; transform: translateY(-6px) scale(0.98); }

@media (max-width: 640px) {
  .sf-toasts { top: 12px; right: 12px; width: min(360px, calc(100vw - 24px)); }
  .sf-confirm { padding: 18px; }
  /* 触控目标至少 44×44：关闭按钮的视觉圆点仍居中，但可点区域放大。 */
  .sf-toast-x { width: 44px; height: 44px; margin: -10px -8px -10px 0; }
}
@media (prefers-reduced-motion: reduce) {
  .sf-toast-enter-active, .sf-toast-leave-active { transition-duration: 0.001ms; }
}
</style>
