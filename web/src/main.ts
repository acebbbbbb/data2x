import { createApp } from 'vue'
import App from './App.vue'
import router from './router'
import './styles/glass.css'
import { installJankWatch } from './lib/jankwatch'
import { installPerfRouter } from './lib/perf-runtime'
import { vSheet } from './lib/sheetDirective'
import { ensureLive } from './lib/live'

// `?flat=1` 走全实色降级（关掉所有 backdrop-filter），用于排查「窗口发卡」类问题。
// 必须在挂载前加 class，否则首帧仍会算一次模糊。
try {
  const q = new URLSearchParams(location.search)
  if (q.get('flat') === '1' || localStorage.getItem('d2x.flat') === '1') {
    document.documentElement.classList.add('flat')
  }
} catch {
  /* 无痕模式下 localStorage 可能抛错，忽略即可 */
}

// 运行时性能监控（Long Tasks / LoAF / INP / 资源 / 内存 / 操作 marks；`?nojank=1` 关掉，`?perf=1` 100% 采样）
installJankWatch()
// 路由切换（含打开任务编辑器）记录 d2x:route:change measure 并更新当前路由
installPerfRouter(router)

// 「高像素负载」自动降级（`?lite=1` 强制开、`?lite=0` 强制关）。
// 4K + 175% 缩放时设备像素宽度约 7168，玻璃每帧重采样把合成器拖到几百毫秒一帧，
// 表现为「窗口点不动、最小化没反应」。判断依据是设备像素，不是 CSS 宽度。
function pickLite(): boolean {
  try {
    const q = new URLSearchParams(location.search)
    const forced = q.get('lite')
    if (forced === '1') return true
    if (forced === '0') return false
    const w = Math.max(window.innerWidth, window.screen?.width ?? 0) * (window.devicePixelRatio || 1)
    return w >= 5000
  } catch {
    return false
  }
}
try {
  if (pickLite()) document.documentElement.classList.add('lite')
} catch {
  /* 忽略 */
}

ensureLive()

const app = createApp(App).use(router).directive('sheet', vSheet)

// 等首次导航（含登录守卫那一跳）落定再挂载：否则打开 `/` 时会先闪一下侧栏 + 顶栏，
// 等 /api/auth/me 回来才跳登录页。宁可短暂空白，也不要「布局闪一下又消失」。
router.isReady().catch(() => {}).finally(() => app.mount('#app'))
