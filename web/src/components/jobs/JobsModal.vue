<script setup lang="ts">
// 轻量模态外壳：Teleport 到 body，基于全局 .overlay / .sheet（chrome 层），
// 仅供任务域内的 DDL / 预览 / 选择 / 失败详情使用。Esc 关闭、焦点进入并归还、
// Tab 在弹层内循环。内容区用不透明 surface（.card / 自定义实色块），不再叠 backdrop-filter。
//
// 键盘不再自挂 window 监听：统一压入 modalStack（全站唯一 window 捕获监听），
// 只有栈顶弹层响应 Esc / Tab。这样「任务弹框里再弹出 confirmDialog（v-sheet）」时
// Esc / Tab 先到确认框，不会被底层 JobsModal 抢走（FE-02）。
// 打开期间用 inertAround 冻结弹层之外的背景（#app 等），关闭时 restoreInert 还原。
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import AppIcon from '../AppIcon.vue'
import { isTopModal, popModal, pushModal } from './modalStack'
import { inertAround, restoreInert } from '../../lib/sheetDirective'

const props = withDefaults(defineProps<{ title: string; sub?: string; wide?: boolean }>(), {
  sub: '',
  wide: false,
})
const emit = defineEmits<{ (e: 'close'): void }>()

const overlayEl = ref<HTMLElement | null>(null)
const sheetEl = ref<HTMLElement | null>(null)
let prevFocus: HTMLElement | null = null
let inerted: ReturnType<typeof inertAround> = []

function close() {
  emit('close')
}

function onKeydown(e: KeyboardEvent) {
  // 只有最上层弹层响应 Esc / Tab 陷阱；下层弹层（例如任务表单被预览层盖住）不抢事件
  if (!isTopModal(onKeydown)) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    close()
    return
  }
  if (e.key !== 'Tab' || !sheetEl.value) return
  const nodes = Array.from(
    sheetEl.value.querySelectorAll<HTMLElement>(
      'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.offsetParent !== null || el === document.activeElement)
  if (!nodes.length) {
    e.preventDefault()
    sheetEl.value.focus()
    return
  }
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  const active = document.activeElement as HTMLElement | null
  if (e.shiftKey) {
    if (active === first || active === sheetEl.value || !sheetEl.value.contains(active)) {
      e.preventDefault()
      last.focus()
    }
  } else if (active === last || !sheetEl.value.contains(active)) {
    e.preventDefault()
    first.focus()
  }
}

onMounted(() => {
  prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  inerted = overlayEl.value ? inertAround(overlayEl.value) : []
  pushModal(onKeydown)
  nextTick(() => sheetEl.value?.focus())
})

onBeforeUnmount(() => {
  popModal(onKeydown)
  restoreInert(inerted)
  inerted = []
  if (prevFocus && document.contains(prevFocus)) {
    const back = prevFocus
    nextTick(() => {
      // 与 v-sheet 一致：若用户/上层弹层已把焦点移到有效元素（例如紧接着打开的确认框），不再抢回；
      // 只有焦点仍停留在 body 或已卸载弹层时才归还给触发元素（嵌套 preview 关闭后回到外层按钮）。
      const active = document.activeElement as HTMLElement | null
      if (active && active !== document.body && active !== back && document.contains(active)) return
      if (document.contains(back)) back.focus({ preventScroll: true })
    })
  }
})

// 供 aria-labelledby 使用的稳定 id
const titleId = `jm-${Math.random().toString(36).slice(2, 9)}`
</script>

<template>
  <Teleport to="body">
    <div ref="overlayEl" class="overlay jm-overlay" @mousedown.self="close">
      <section
        ref="sheetEl"
        class="sheet jm"
        :class="{ wide: props.wide }"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        tabindex="-1"
      >
        <header class="sheet-head jm-head">
          <div class="jm-titles">
            <h2 :id="titleId" class="jm-title">{{ props.title }}</h2>
            <p v-if="props.sub" class="jm-sub">{{ props.sub }}</p>
          </div>
          <div class="jm-spacer" />
          <slot name="head-actions" />
          <button type="button" class="btn btn-sm btn-ghost jm-close" aria-label="关闭对话框" @click="close">
            <AppIcon name="close" :size="14" />
            <span>关闭</span>
          </button>
        </header>
        <div class="sheet-body jm-body"><slot /></div>
        <footer v-if="$slots.footer" class="sheet-foot jm-foot"><slot name="footer" /></footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.jm-overlay {
  padding: 24px;
  overflow-y: auto;
}
.jm {
  display: flex;
  flex-direction: column;
  width: min(680px, 100%);
  max-height: calc(100dvh - 48px);
  padding: 0;
  overflow: hidden;
}
.jm.wide {
  width: min(980px, 100%);
}
.jm-head {
  flex: 0 0 auto;
  margin: 0;
  padding: 20px 22px 14px;
  gap: 10px;
  flex-wrap: wrap;
}
.jm-titles {
  min-width: 0;
  flex: 1 1 200px;
}
.jm-title {
  margin: 0;
  font-size: var(--fs-lg);
  font-weight: 640;
  letter-spacing: -0.15px;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.jm-sub {
  margin: 4px 0 0;
  font-size: var(--fs-sm);
  color: var(--muted);
  line-height: 1.5;
}
.jm-spacer {
  flex: 1 1 0;
}
.jm-close {
  flex: 0 0 auto;
}
.jm-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px 22px 18px;
}
.jm-foot {
  flex: 0 0 auto;
  margin: 0;
  padding: 14px 22px 18px;
  border-top: 1px solid var(--line-soft, rgba(15, 23, 42, 0.08));
  flex-wrap: wrap;
}

@media (max-width: 640px) {
  .jm-overlay {
    padding: 10px;
  }
  .jm {
    width: 100%;
    max-height: calc(100dvh - 20px);
  }
  .jm-head {
    padding: 16px 16px 10px;
  }
  .jm-body {
    padding: 2px 16px 14px;
  }
  .jm-foot {
    padding: 12px 16px 14px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .jm,
  .jm-overlay {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
}
</style>
