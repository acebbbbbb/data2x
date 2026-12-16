<script setup lang="ts">
/**
 * 登录页（v0.8.0）
 *
 * 不套主布局（router meta.bare），整页只有一张 surface 卡片 —— 内容层不透明，
 * 不用 backdrop-filter；玻璃质感来自页面底色 + 卡片的白色高光边（见 glass.css 的 .card）。
 */
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { login } from '../lib/auth'

const route = useRoute()
const router = useRouter()

const username = ref('')
const password = ref('')
const err = ref('')
const busy = ref(false)

function nextPath(): string {
  const n = route.query.next
  if (typeof n !== 'string' || !n.startsWith('/') || n.startsWith('//') || n.startsWith('/login')) return '/'
  return n
}

async function submit() {
  if (busy.value) return
  err.value = ''
  if (!username.value.trim()) {
    err.value = '请输入账号'
    return
  }
  busy.value = true
  try {
    await login(username.value, password.value)
    await router.replace(nextPath())
  } catch (e: any) {
    // 直接用后端 {"error": "..."} 里的原文：账号或口令不正确 / 账号被禁用 / 会话太多…
    err.value = e?.message || '登录失败'
    password.value = ''
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="login-wrap">
    <section class="card login-card">
      <div class="brand login-brand">
        <div class="logo">2X</div>
        <div>
          <div class="name">Data2X</div>
          <div class="sub">HANA / MySQL → Doris · 控制台</div>
        </div>
      </div>

      <form class="login-form" @submit.prevent="submit">
        <label class="field">
          <span>账号</span>
          <input
            v-model="username"
            class="input"
            :class="{ bad: !!err }"
            autocomplete="username"
            placeholder="请输入账号"
            spellcheck="false"
            autocapitalize="off"
            autofocus
          />
        </label>

        <label class="field">
          <span>口令</span>
          <input
            v-model="password"
            class="input"
            :class="{ bad: !!err }"
            type="password"
            autocomplete="current-password"
            placeholder="请输入口令"
          />
        </label>

        <!-- 回车提交：form 的 submit 事件天然吃掉输入框里的 Enter；按钮也给 type=submit -->
        <div v-if="err" class="field-err login-err" role="alert">{{ err }}</div>

        <button class="btn btn-primary login-submit" type="submit" :disabled="busy">
          {{ busy ? '登录中…' : '登录' }}
        </button>

        <p class="small muted login-hint">
          账号与口令由部署方初始化，不提供公开默认口令。首次登录请查看部署启动日志中的初始凭据，或联系部署管理员。
        </p>
      </form>
    </section>
  </div>
</template>

<style scoped>
.login-wrap {
  min-height: 100%;
  display: grid;
  place-items: center;
  padding: 32px 20px;
}
.login-card {
  width: min(384px, 100%);
  padding: 26px 26px 22px;
  border-radius: var(--r-xl);
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.login-brand {
  padding: 2px 2px 4px;
  gap: 12px;
}
.login-form {
  display: flex;
  flex-direction: column;
  gap: 13px;
}
.login-err {
  margin-top: -2px;
}
.login-submit {
  height: 38px;
  margin-top: 2px;
  font-size: var(--fs-base);
}
.login-hint {
  margin: 2px 0 0;
  line-height: 1.6;
}
.login-hint b {
  color: var(--ink-2);
  font-weight: 620;
}
</style>
