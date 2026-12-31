<script setup lang="ts">
/**
 * 403 专属卡片（FE-05）：已登录但当前角色无权访问目标路由。
 *
 * 由 router.beforeEach 落到 /forbidden?from=<原路径>，渲染在业务外壳的内容区里：
 * - 明确显示「当前角色」「所需角色」「联系管理员」；
 * - 不重定向到登录页、不显示空白，也不复用「请检查筛选条件/稍后重试」这类无效排障文案；
 * - 提供返回可访问页面 / 重新检测权限（角色可能刚被管理员调整）/ 切换账号。
 */
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppIcon from './AppIcon.vue'
import { logout, me, session } from '../lib/auth'
import {
  ROUTE_ROLES,
  canAccessRoute,
  landingPath,
  requiredRolesText,
  roleOf,
  roleText,
  type Role,
  type RouteLike,
} from '../lib/authz'

const route = useRoute()
const router = useRouter()

const role = computed(() => roleOf(session.value))
const roleDisplay = computed(() => roleText(role.value))
const username = computed(() => session.value.user?.username || '')

function safeFrom(v: unknown): string {
  if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//')) return ''
  if (v.startsWith('/login') || v.startsWith('/forbidden')) return ''
  return v
}

const fromPath = computed(() => safeFrom(route.query.from))
const resolved = computed(() => {
  if (!fromPath.value) return null
  try {
    return router.resolve(fromPath.value)
  } catch {
    return null
  }
})
const targetTitle = computed(() => {
  const t = resolved.value?.meta?.title
  return typeof t === 'string' && t ? t : '该页面'
})
const required = computed<readonly Role[]>(() => {
  const metaRoles = resolved.value?.meta?.roles as readonly Role[] | undefined
  if (metaRoles && metaRoles.length) return metaRoles
  return ROUTE_ROLES.forbidden
})
const requiredDisplay = computed(() => requiredRolesText(required.value))

const checking = ref(false)
const checkErr = ref('')

function goHome(): void {
  void router.replace(landingPath(session.value))
}

async function recheck(): Promise<void> {
  if (checking.value) return
  checking.value = true
  checkErr.value = ''
  try {
    const u = await me()
    if (!u && session.value.mode !== 'off') {
      // 会话已失效：交回登录页（保留原目标），保持 401 行为
      await router.replace(fromPath.value ? { path: '/login', query: { next: fromPath.value } } : { path: '/login' })
      return
    }
    const target = resolved.value
    if (target && fromPath.value && canAccessRoute(target as RouteLike, session.value)) {
      await router.replace(fromPath.value)
      return
    }
    // 角色仍未变化：留在本页（role 为 computed，会自动刷新显示）
  } catch (e: unknown) {
    checkErr.value = e instanceof Error ? e.message : String(e || '重新检测权限失败')
  } finally {
    checking.value = false
  }
}

async function switchAccount(): Promise<void> {
  await logout()
  await router.replace({ path: '/login' })
}
</script>

<template>
  <section class="forbidden-wrap" data-forbidden-page="1">
    <div class="card forbidden-card" role="alert" aria-labelledby="forbidden-title">
      <div class="forbidden-ico" aria-hidden="true">
        <AppIcon name="warning" :size="26" />
      </div>
      <p class="forbidden-kicker">访问受限</p>
      <h2 id="forbidden-title" class="forbidden-title">无访问权限</h2>
      <p class="forbidden-lead">
        当前角色 <strong class="role-strong">{{ roleDisplay }}</strong>
        <template v-if="username">（账号 {{ username }}）</template>
        无权访问「{{ targetTitle }}」。
      </p>

      <dl class="forbidden-facts">
        <div class="fact">
          <dt>当前角色</dt>
          <dd><span class="pill idle" data-forbidden-current-role="1">{{ roleDisplay }}</span></dd>
        </div>
        <div class="fact">
          <dt>所需角色</dt>
          <dd><span class="pill warn" data-forbidden-required-roles="1">{{ requiredDisplay }}</span></dd>
        </div>
        <div class="fact">
          <dt>目标页面</dt>
          <dd class="fact-path">
            <span class="mono">{{ fromPath || '—' }}</span>
            <template v-if="targetTitle !== '该页面'"> · {{ targetTitle }}</template>
          </dd>
        </div>
      </dl>

      <p class="forbidden-help">
        权限由系统管理员分配。如需访问该页面，请联系系统管理员为你的账号开通所需角色
        （{{ requiredDisplay }}）；开通后点击「重新检测权限」即可，无需刷新整页。
      </p>

      <div v-if="checkErr" class="forbidden-err" role="alert" data-forbidden-error="1">
        <AppIcon name="warning" :size="14" />
        <span>{{ checkErr }}</span>
      </div>

      <div class="forbidden-acts">
        <button type="button" class="btn btn-primary" data-forbidden-home="1" @click="goHome">
          返回可访问的页面
        </button>
        <button
          type="button"
          class="btn btn-ghost"
          data-forbidden-recheck="1"
          :disabled="checking"
          :aria-busy="checking ? 'true' : undefined"
          @click="recheck"
        >
          {{ checking ? '检测中…' : '重新检测权限' }}
        </button>
        <button type="button" class="btn btn-ghost" data-forbidden-switch="1" @click="switchAccount">
          切换账号
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.forbidden-wrap {
  display: flex;
  justify-content: center;
  padding: 12px 0 24px;
}
.forbidden-card {
  width: min(620px, 100%);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 30px 30px 26px;
  border-radius: 20px;
}
.forbidden-ico {
  width: 52px;
  height: 52px;
  display: inline-grid;
  place-items: center;
  border-radius: 16px;
  color: var(--err-ink, #9a3f40);
  background: var(--err-bg, rgba(154, 63, 64, 0.1));
  border: 1px solid rgba(154, 63, 64, 0.2);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85);
  margin-bottom: 8px;
}
.forbidden-kicker {
  margin: 0;
  color: var(--accent, #526f5d);
  font-size: 11.5px;
  font-weight: 640;
  letter-spacing: 0.09em;
  line-height: 1.4;
}
.forbidden-title {
  margin: 0;
  color: var(--ink, #232a25);
  font-size: 26px;
  font-weight: 660;
  letter-spacing: -0.03em;
  line-height: 1.3;
}
.forbidden-lead {
  margin: 6px 0 0;
  color: var(--ink-2, #3b473f);
  font-size: 14px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.role-strong {
  color: var(--ink, #232a25);
  font-weight: 640;
}
.forbidden-facts {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
  margin: 14px 0 2px;
  padding: 14px;
  border-radius: 14px;
  border: 1px solid var(--hair, rgba(38, 51, 42, 0.08));
  background: var(--surface-2, #f5f6f2);
}
.fact {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.fact dt {
  color: var(--muted, #4c584f);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  line-height: 1.4;
}
.fact dd {
  margin: 0;
  min-width: 0;
  color: var(--ink, #232a25);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.fact dd .pill {
  max-width: 100%;
  height: auto;
  min-height: 23px;
  padding: 3px 9px;
  white-space: normal;
  line-height: 1.4;
  text-align: left;
}
.fact-path {
  color: var(--ink-2, #3b473f);
}
.forbidden-help {
  margin: 10px 0 0;
  color: var(--muted, #4c584f);
  font-size: 12.5px;
  line-height: 1.7;
}
.forbidden-err {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 10px;
  padding: 9px 11px;
  border-radius: 11px;
  border: 1px solid rgba(154, 63, 64, 0.16);
  background: var(--err-bg, rgba(154, 63, 64, 0.08));
  color: var(--err-ink, #9a3f40);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.forbidden-acts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 18px;
}
.forbidden-acts .btn {
  min-height: 38px;
}
@media (max-width: 640px) {
  .forbidden-card {
    padding: 22px 18px 20px;
  }
  .forbidden-title {
    font-size: 23px;
  }
  .forbidden-acts {
    width: 100%;
  }
  .forbidden-acts .btn {
    flex: 1 1 auto;
    min-height: 44px;
  }
  /* 窄屏明确 1 + 2 布局：主操作整行，次操作两枚同排等高，避免 2+1 的孤立换行 */
  .forbidden-acts .btn:first-child {
    flex: 1 1 100%;
  }
  .forbidden-acts .btn:not(:first-child) {
    flex: 1 1 calc(50% - 4px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .forbidden-acts .btn {
    transition-duration: 0.001ms;
  }
}
</style>
