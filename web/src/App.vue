<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppIcon from './components/AppIcon.vue'
import { attachLens } from './lib/lens'
import { logout, me, session } from './lib/auth'

const route = useRoute()
const router = useRouter()
const title = computed(() => (route.meta.title as string) || '概览')
/** 登录页不套主布局（侧栏 + 顶栏都不渲染） */
const bare = computed(() => Boolean(route.meta.bare))
const user = computed(() => session.value.user)
const authOff = computed(() => session.value.mode === 'off')

const nav = [
  { to: '/', label: '概览', icon: 'overview' as const },
  { to: '/connections', label: '连接管理', icon: 'connections' as const },
  { to: '/jobs', label: '同步任务', icon: 'jobs' as const },
  { to: '/metrics', label: '指标', icon: 'metrics' as const },
  { to: '/lineage', label: '血缘', icon: 'lineage' as const },
  { to: '/quality', label: '数据质量', icon: 'quality' as const },
  { to: '/health', label: '数据健康', icon: 'health' as const },
  { to: '/mv', label: '物化视图', icon: 'mv' as const },
  { to: '/catalog', label: '资产目录', icon: 'catalog' as const },
  { to: '/modeling', label: '建模台', icon: 'modeling' as const },
  { to: '/dataapi', label: '数据接口', icon: 'dataapi' as const },
  { to: '/notify', label: '推送设置', icon: 'bell' as const },
  { to: '/runs', label: '运行监控', icon: 'runs' as const },
  { to: '/settings', label: '设置', icon: 'settings' as const },
]

async function doLogout() {
  await logout()
  router.replace({ path: '/login' })
}

// 玻璃的“折射”：canvas 位移图 + feDisplacementMap。不支持（Safari/Firefox）就退回 CSS 的磨砂。
const railEl = ref<HTMLElement | null>(null)
const barEl = ref<HTMLElement | null>(null)
let detach: Array<() => void> = []

onMounted(() => {
  if (railEl.value) detach.push(attachLens(railEl.value, { radius: 28, bezel: 32, refract: 12 }, 4))
  // 顶栏故意不给折射：它背后每一帧都在变（滚动），位移图必须整块重算 ——
  // 实测滚动 p95 30ms → 51ms。折射只留给背后静止的侧栏。
  // if (barEl.value) detach.push(attachLens(barEl.value, { radius: 20, bezel: 24, refract: 10 }, 6))
  // 兜底：守卫已经问过一次；这里再确认一次，避免「直接打开 #/ 之外地址」时顶栏拿不到用户名
  if (!bare.value && !session.value.checked) me().catch(() => {})
})

onBeforeUnmount(() => {
  detach.forEach(fn => fn())
  detach = []
})
</script>

<template>
  <RouterView v-if="bare" />
  <div v-else class="shell">
    <aside ref="railEl" class="rail glass">
      <div class="brand">
        <div class="logo">2X</div>
        <div>
          <div class="name">Data2X</div>
          <div class="sub">HANA / MySQL → Doris</div>
        </div>
      </div>

      <div class="nav-label">工作台</div>
      <nav class="nav">
        <RouterLink v-for="n in nav" :key="n.to" :to="n.to" :exact-active-class="n.to === '/' ? 'router-link-active' : ''">
          <AppIcon class="ico" :name="n.icon" :size="19" />
          {{ n.label }}
        </RouterLink>
      </nav>

      <div class="rail-foot">
        <span class="pill ok"><span class="dot" />本地运行</span>
      </div>
    </aside>

    <div class="main">
      <header ref="barEl" class="topbar glass">
        <h1>{{ title }}</h1>
        <span class="crumb" v-if="route.name === 'job-new'">任务设计器</span>
        <span class="crumb" v-else-if="route.name === 'job-edit'">编辑任务</span>
        <div class="spacer" />
        <span v-if="user" class="pill ok" :title="`当前登录：${user.username}（${user.role}）`">
          <span class="dot" />{{ user.username }}
        </span>
        <span v-else-if="authOff" class="pill idle" title="后端 DATA2X_AUTH=off，没有登录态">本地模式</span>
        <button v-if="user" class="btn btn-sm btn-ghost" type="button" @click="doLogout">退出</button>
        <span class="pill idle">v0.1</span>
      </header>

      <main class="view">
        <RouterView v-slot="{ Component }">
          <component :is="Component" class="fade-up" />
        </RouterView>
      </main>
    </div>
  </div>
</template>

<style scoped>
/* 顶栏里的用户名/退出按钮之间留一点呼吸，别把 spacer 挤成 0 */
.topbar .btn-sm {
  margin-left: 2px;
}
</style>