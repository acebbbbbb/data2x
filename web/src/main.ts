import { createApp } from 'vue'
import App from './App.vue'
import router from './router'
import './styles/glass.css'
import './styles/liquid-glass.css'
import { installJankWatch } from './lib/jankwatch'
import { installPerfRouter } from './lib/perf-runtime'
import { vSheet } from './lib/sheetDirective'
import { ensureLive } from './lib/live'
import { applyRenderTier } from './lib/rendererTier'
import { installSelectMenu } from './lib/selectMenu'

// Round 7 R7-04：渲染分层/降级（必须在挂载前，否则首帧仍会算一次玻璃模糊）。
// - 真实 GPU：保持 Apple glass；原有 `?flat=1` / `?lite=1` / localStorage d2x.flat / 高像素自动 lite 语义不变；
// - 明确软件渲染器（SwiftShader / llvmpipe / 软件光栅 / Microsoft Basic Render Driver）：
//   自动加 flat + lite，复用既有降级规则（glass chrome 变实色、少阴影/动画），避免每帧软件重采样；
// - `?flat=0` / `?lite=0` 可强制关闭软件自动降级；`?flat=1` / `?lite=1` 仍强制开启。
// - 诊断：window.__D2X_RENDER_TIER__ = {software,source,renderer,matched,fallbackApplied,classes,flat,lite,reason}。
// 不依赖 webdriver/headless/UA；不读取真实 GPU 之外的隐私信息。
applyRenderTier()

// 运行时性能监控（Long Tasks / LoAF / INP / 资源 / 内存 / 操作 marks；`?nojank=1` 关掉，`?perf=1` 100% 采样）
installJankWatch()
// 路由切换（含打开任务编辑器）记录 d2x:route:change measure 并更新当前路由
installPerfRouter(router)

ensureLive()
// 统一自绘下拉面板：保留原生 select 值/事件，只替换系统直角的 option 弹层（见 lib/selectMenu.ts）
installSelectMenu()

const app = createApp(App).use(router).directive('sheet', vSheet)

// 等首次导航（含登录守卫那一跳）落定再挂载：否则打开 `/` 时会先闪一下侧栏 + 顶栏，
// 等 /api/auth/me 回来才跳登录页。宁可短暂空白，也不要「布局闪一下又消失」。
router.isReady().catch(() => {}).finally(() => app.mount('#app'))
