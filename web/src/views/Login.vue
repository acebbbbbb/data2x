<script setup lang="ts">
/**
 * 登录页
 *
 * 不套主布局（router meta.bare），但同样使用 Liquid Glass v2.1 的 token 与环境背景
 * （<html data-ui="lgd"> 由 App.vue 设置）。左侧是品牌/能力说明，右侧是一张不透明的
 * surface 卡片：内容层不用 backdrop-filter，层次来自环境底色、发丝线与高光边。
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
  <div class="login-page">
    <main class="login-main">
      <section class="login-intro" aria-labelledby="login-hero-title">
        <div class="brand login-brand">
          <div class="logo" aria-hidden="true">2X</div>
          <div class="brand-txt">
            <div class="name">Data2X</div>
            <div class="sub">HANA / MySQL → Doris</div>
          </div>
        </div>

        <div class="login-lede">
          <p class="login-eyebrow">数据同步与治理控制台</p>
          <h1 id="login-hero-title">数据同步，<br />清晰可控。</h1>
          <p class="login-desc">
            统一管理 HANA / MySQL → Doris 的同步任务、运行监控与数据质量。
          </p>
        </div>

        <ul class="login-traits" aria-label="平台能力">
          <li>同步任务</li>
          <li>运行监控</li>
          <li>数据质量</li>
          <li>血缘追溯</li>
        </ul>
      </section>

      <section class="card login-card" aria-labelledby="login-title">
        <div class="login-card-head">
          <p class="login-kicker">账号登录</p>
          <h2 id="login-title">欢迎回来</h2>
          <p>使用部署方提供的账号与口令继续。</p>
        </div>

        <form class="login-form" :aria-busy="busy" @submit.prevent="submit">
          <label class="field login-field">
            <span>账号</span>
            <input
              v-model="username"
              class="input login-input"
              :class="{ bad: !!err }"
              autocomplete="username"
              placeholder="请输入账号"
              spellcheck="false"
              autocapitalize="off"
              :aria-invalid="err ? 'true' : undefined"
              :aria-describedby="err ? 'login-error' : undefined"
              autofocus
            />
          </label>

          <label class="field login-field">
            <span>口令</span>
            <input
              v-model="password"
              class="input login-input"
              :class="{ bad: !!err }"
              type="password"
              autocomplete="current-password"
              placeholder="请输入口令"
              :aria-invalid="err ? 'true' : undefined"
              :aria-describedby="err ? 'login-error' : undefined"
            />
          </label>

          <!-- 回车提交：form 的 submit 事件天然吃掉输入框里的 Enter；按钮也给 type=submit -->
          <div v-if="err" id="login-error" class="field-err login-err" role="alert">{{ err }}</div>

          <button class="btn btn-primary login-submit" type="submit" :disabled="busy">
            <span v-if="busy" class="login-spinner" aria-hidden="true"></span>
            <span>{{ busy ? '登录中…' : '登录' }}</span>
          </button>

          <p class="small muted login-hint">
            账号与口令由部署方初始化，不提供公开默认口令。首次登录请查看部署启动日志中的初始凭据，或联系部署管理员。
          </p>
        </form>
      </section>
    </main>

    <footer class="login-foot">
      <span>Data2X · 数据同步与治理控制台</span>
      <span class="login-foot-note">HANA / MySQL → Doris</span>
    </footer>
  </div>
</template>

<style scoped>
.login-page {
  position: relative;
  isolation: isolate;
  height: 100dvh;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  padding: 32px clamp(24px, 5vw, 72px) 22px;
  overflow-x: hidden;
  overflow-y: auto;
  background:
    radial-gradient(42% 50% at 8% 84%, rgba(82, 111, 93, 0.14), transparent 72%),
    radial-gradient(38% 44% at 82% 12%, rgba(255, 248, 229, 0.64), transparent 72%);
}
.login-main {
  flex: 1 0 auto;
  width: min(1160px, 100%);
  margin: 0 auto;
  padding: 28px 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(360px, 420px);
  align-items: center;
  gap: clamp(40px, 7vw, 96px);
}
.login-intro {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 32px;
  animation: login-rise 0.42s var(--ease) both;
}
.login-intro .login-brand {
  padding: 0;
  gap: 12px;
}
.login-intro .login-brand .logo {
  width: 44px;
  height: 44px;
  border-radius: 15px;
  font-size: 16px;
}
.login-intro .login-brand .name {
  font-size: 18px;
  font-weight: 680;
  letter-spacing: -0.02em;
  line-height: 1.3;
}
.login-intro .login-brand .sub {
  margin-top: 2px;
  font-size: 12px;
  letter-spacing: 0.01em;
  color: var(--muted);
}
.login-lede {
  min-width: 0;
}
.login-eyebrow {
  margin: 0 0 14px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--accent);
  font-size: 12px;
  font-weight: 640;
  letter-spacing: 0.04em;
  line-height: 1.5;
}
.login-eyebrow::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 4px rgba(82, 111, 93, 0.1);
}
.login-lede h1 {
  margin: 0;
  color: var(--ink);
  font-size: clamp(36px, 3.6vw, 52px);
  font-weight: 680;
  letter-spacing: -0.035em;
  line-height: 1.16;
  text-wrap: balance;
}
.login-desc {
  max-width: 36em;
  margin: 18px 0 0;
  color: var(--ink-2);
  font-size: 14px;
  line-height: 1.75;
  text-wrap: pretty;
}
.login-traits {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--ink-2);
  font-size: 12px;
  font-weight: 560;
  line-height: 1.5;
}
.login-traits li {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}
.login-traits li::before {
  content: "";
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
  opacity: 0.72;
}
.login-main .login-card {
  width: 100%;
  max-width: 420px;
  justify-self: end;
  display: flex;
  flex-direction: column;
  gap: 22px;
  padding: 32px 32px 24px;
  border-radius: 28px;
  border: 1px solid rgba(255, 255, 255, 0.94);
  background: linear-gradient(180deg, #fffefb 0%, #f7f8f3 100%);
  box-shadow:
    0 40px 90px -48px rgba(31, 46, 37, 0.5),
    0 12px 28px -24px rgba(31, 46, 37, 0.22),
    0 0 0 1px rgba(38, 51, 42, 0.05),
    inset 0 1px 0 rgba(255, 255, 255, 0.98);
  animation: login-rise 0.48s var(--ease) 0.04s both;
}
.login-card-head {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}
.login-kicker {
  margin: 0 0 7px;
  color: var(--accent);
  font-size: 11.5px;
  font-weight: 640;
  letter-spacing: 0.09em;
  line-height: 1.4;
}
.login-card-head h2 {
  margin: 0;
  color: var(--ink);
  font-size: 26px;
  font-weight: 660;
  letter-spacing: -0.03em;
  line-height: 1.36;
}
.login-card-head p:last-child {
  margin: 6px 0 0;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.65;
}
.login-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.login-form .login-field {
  gap: 7px;
  color: var(--ink-2);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0;
}
.login-form .login-input {
  height: 46px;
  padding: 0 14px;
  border-radius: 11px;
  font-size: 14px;
  font-weight: 400;
  line-height: 1.4;
}
.login-form .login-input::placeholder {
  color: var(--muted);
  font-weight: 400;
}
.login-form .login-input.bad {
  border-color: rgba(154, 63, 64, 0.5);
  box-shadow:
    0 0 0 1px rgba(154, 63, 64, 0.32),
    0 0 0 4px rgba(154, 63, 64, 0.1),
    inset 0 1px 2px rgba(30, 50, 42, 0.04);
}
.login-form .login-input.bad:focus {
  border-color: rgba(154, 63, 64, 0.56);
  box-shadow:
    0 0 0 1px rgba(154, 63, 64, 0.44),
    0 0 0 4px rgba(154, 63, 64, 0.12),
    inset 0 1px 2px rgba(30, 50, 42, 0.04);
}
.login-form .login-input.bad:focus-visible {
  outline-color: var(--err-ink);
}
.login-form .login-err {
  margin-top: -2px;
  padding: 9px 11px;
  border: 1px solid rgba(154, 63, 64, 0.16);
  border-radius: 11px;
  background: var(--err-bg);
  color: var(--err-ink);
  font-size: 12px;
  line-height: 1.55;
}
.login-form .login-err::before {
  width: 5px;
  height: 5px;
  background: currentColor;
}
.login-main .login-submit {
  width: 100%;
  height: 46px;
  margin-top: 4px;
  padding: 0 18px;
  gap: 8px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  border-radius: 999px;
  background: linear-gradient(180deg, #5f7d68 0%, #526e5b 54%, #435d4b 100%);
  color: #fffefb;
  font-size: 14px;
  font-weight: 630;
  letter-spacing: 0.04em;
  line-height: 1;
  box-shadow:
    0 16px 28px -18px rgba(41, 68, 48, 0.62),
    inset 0 1px 0 rgba(255, 255, 255, 0.34),
    inset 0 -1px 0 rgba(30, 52, 37, 0.28);
  transition:
    transform 0.16s var(--ease),
    filter 0.18s var(--ease),
    box-shadow 0.18s var(--ease);
}
.login-main .login-submit:hover {
  filter: brightness(1.04);
}
.login-main .login-submit:active {
  transform: scale(0.985);
  box-shadow:
    inset 0 2px 6px rgba(24, 45, 31, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.28),
    0 1px 1px rgba(30, 50, 38, 0.15);
}
.login-main .login-submit:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 3px;
}
.login-main .login-submit:disabled,
.login-main .login-submit:disabled:hover,
.login-main .login-submit:disabled:active {
  cursor: progress;
  opacity: 0.74;
  color: #fffefb;
  background: linear-gradient(180deg, #5f7d68 0%, #526e5b 54%, #435d4b 100%);
  border-color: rgba(255, 255, 255, 0.24);
  filter: saturate(0.72);
  transform: none;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.22),
    inset 0 -1px 0 rgba(30, 52, 37, 0.2);
}
.login-spinner {
  width: 13px;
  height: 13px;
  flex: none;
  border: 1.8px solid rgba(255, 255, 255, 0.36);
  border-top-color: #fffefb;
  border-radius: 50%;
  animation: login-spin 0.8s linear infinite;
}
.login-hint {
  margin: 0;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.7;
}
.login-foot {
  flex: none;
  width: min(1160px, 100%);
  margin: 0 auto;
  padding-top: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
  letter-spacing: 0.02em;
}
.login-foot-note {
  white-space: nowrap;
  letter-spacing: 0.01em;
}
@keyframes login-rise {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: none; }
}
@keyframes login-spin {
  to { transform: rotate(360deg); }
}

@media (max-width: 960px) {
  .login-page {
    padding: 24px 22px 18px;
  }
  .login-main {
    width: min(440px, 100%);
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
    align-content: center;
    gap: 24px;
    padding: 20px 0 18px;
  }
  .login-intro {
    align-items: center;
    gap: 0;
  }
  .login-intro .login-brand {
    justify-content: center;
  }
  .login-lede,
  .login-traits,
  .login-foot-note {
    display: none;
  }
  .login-main .login-card {
    justify-self: center;
  }
  .login-foot {
    justify-content: center;
    padding-top: 10px;
  }
}
@media (max-width: 420px) {
  .login-page {
    padding: 20px 16px 16px;
  }
  .login-main {
    gap: 20px;
    padding: 14px 0;
  }
  .login-main .login-card {
    padding: 26px 22px 20px;
    border-radius: 24px;
  }
  .login-card-head h2 {
    font-size: 24px;
  }
  .login-form {
    gap: 12px;
  }
  .login-intro .login-brand .logo {
    width: 40px;
    height: 40px;
    border-radius: 14px;
    font-size: 15px;
  }
}
@media (max-height: 720px) and (min-width: 961px) {
  .login-main {
    padding: 16px 0;
  }
  .login-intro {
    gap: 22px;
  }
  .login-lede h1 {
    font-size: clamp(34px, 3.3vw, 45px);
  }
  .login-main .login-card {
    padding-top: 28px;
    padding-bottom: 20px;
    gap: 18px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .login-intro,
  .login-main .login-card {
    animation: none;
  }
  .login-spinner {
    animation-duration: 0.001ms;
    animation-iteration-count: 1;
  }
  .login-main .login-submit {
    transition-duration: 0.001ms;
  }
}
@media (prefers-contrast: more) {
  .login-main .login-card {
    border-color: var(--line-strong);
  }
  .login-form .login-input {
    border-color: var(--line-strong);
  }
  .login-main .login-submit {
    background: #3f5b48;
  }
}
</style>
