<script setup lang="ts">
/**
 * 同步任务整页设计器（/jobs/new 与 /jobs/:id）。
 *
 * 只做路由参数 → 任务加载 → 渲染 JobForm（mode="page"）。所有表单字段、校验、
 * 对象发现、字段映射、调度、依赖、预览 / DDL、保存与试跑都在 jobs/JobForm.vue，
 * 与任务列表的弹框入口 JobDialog.vue 共用同一组件（P2-01）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'
import AppIcon from '../components/AppIcon.vue'
import JobForm from '../components/jobs/JobForm.vue'
import { api, type Job } from '../api'

const route = useRoute()
const router = useRouter()

const jobId = computed<number | null>(() => {
  const raw = route.params.id
  const n = Number(Array.isArray(raw) ? raw[0] : raw)
  return Number.isFinite(n) && n > 0 ? n : null
})

const job = ref<Job | null>(null)
// 初始就处于“读取中”：直达 /jobs/:id 时不要先闪一个 job=null 的新建表单（会多发一轮请求）
const loading = ref(true)
const err = ref('')
const nonce = ref(0)
let seq = 0
/** 当前整页编辑会话的 JobForm 实例：路由守卫通过它复用同一份 dirty / confirm policy。 */
const formRef = ref<InstanceType<typeof JobForm> | null>(null)

/** 整页表单的 key：路由切换（:id ↔ new、不同 :id）或手动重试时重建，避免沿用上一条任务的状态。 */
const formKey = computed(() => `${jobId.value ?? 'new'}:${nonce.value}`)

function errText(e: unknown): string {
  if (e instanceof Error) return e.message || '未知错误'
  return typeof e === 'string' ? e : String((e as { message?: unknown })?.message ?? e ?? '未知错误')
}

async function load() {
  const id = jobId.value
  const my = ++seq
  err.value = ''
  if (!id) {
    job.value = null
    loading.value = false
    return
  }
  loading.value = true
  try {
    const j = await api.jobs.get(id)
    if (my !== seq) return
    job.value = j
  } catch (e) {
    if (my !== seq) return
    job.value = null
    err.value = errText(e)
  } finally {
    if (my === seq) loading.value = false
  }
}

function backToList() {
  router.push('/jobs')
}

function onSaved(j: Job) {
  // JobForm 在整页模式下自己会跳转（/jobs 或 /runs）；这里只同步本地对象，避免短暂显示旧值
  job.value = j
}

/** 路由 → 编辑会话 key：'/jobs/new' 与 '/jobs/:id' 各是一条独立会话（同一条任务仅 query/hash 变化不算切会话）。 */
function taskKeyOf(r: { name?: unknown; params?: Record<string, unknown> }): string {
  if (r.name !== 'job-new' && r.name !== 'job-edit') return String(r.name ?? '')
  const raw = r.params?.id
  const n = Number(Array.isArray(raw) ? raw[0] : raw)
  return r.name === 'job-edit' && Number.isFinite(n) && n > 0 ? `edit:${n}` : 'new'
}

// 只在任务会话真的切换（new ↔ edit、不同 :id）时重建表单；旧任务回包由 load() 的 seq 丢弃。
watch(jobId, () => {
  nonce.value++
  void load()
})

/**
 * P1-01 整页路由离开保护。
 * - onBeforeRouteLeave：侧栏导航 / 面包屑 / 浏览器前进后退 / router.push·replace / 返回列表 都经过这里；
 * - onBeforeRouteUpdate：'/'jobs/:id' → '/jobs/:other'、'/jobs/new' ↔ 编辑路由（同组件复用）也经过确认，不能直接重建；
 * - 两者都只调用 JobForm 暴露的 confirmLeave（与弹框关闭、Esc、遮罩、关闭按钮共用同一份 dirty / confirm policy）。
 * 取消 → 守卫返回 false：URL、表单、已选对象、滚动位置、焦点都保持不动；确认 → 才放行。
 * 保存成功后的程序化跳转由 JobForm 预置「一次性放行信号」，这里消费一次即清，不会二次确认，也不会永久放行。
 */
onBeforeRouteLeave(async (to) => {
  const f = formRef.value
  if (!f) return true
  return await f.confirmLeave(to.fullPath)
})

onBeforeRouteUpdate(async (to, from) => {
  // 同一条任务的 query / hash 变化不算离开编辑会话，不打扰用户
  if (taskKeyOf(to) === taskKeyOf(from)) return true
  const f = formRef.value
  if (!f) return true
  return await f.confirmLeave(to.fullPath)
})

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="jd-page">
    <div v-if="loading" class="card jd-state jd-state-loading" role="status">
      <span class="jd-state-icon jd-state-icon--loading" aria-hidden="true"><span class="jd-spin" /></span>
      <span class="jd-state-loading-txt">正在读取任务配置…</span>
    </div>

    <div v-else-if="err" class="card jd-state jd-state-err" role="alert">
      <span class="jd-state-icon jd-state-icon--err" aria-hidden="true"><AppIcon name="warning" :size="21" /></span>
      <div class="jd-state-txt">
        <strong>任务读取失败</strong>
        <p>{{ err }}</p>
      </div>
      <div class="jd-state-acts">
        <button type="button" class="btn btn-sm" @click="load">重试</button>
        <button type="button" class="btn btn-sm btn-ghost" @click="backToList">返回任务列表</button>
      </div>
    </div>

    <JobForm v-else ref="formRef" :key="formKey" mode="page" :job="job" @saved="onSaved" @close="backToList" />
  </div>
</template>

<style scoped>
.jd-page {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.jd-state {
  display: flex;
  align-items: center;
  gap: 13px;
  flex-wrap: wrap;
  padding: 22px;
  color: var(--muted);
  font-size: var(--fs-md);
  text-align: left;
}
.jd-state-icon {
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  border-radius: 14px;
  border: 1px solid var(--line-soft);
  background: var(--surface-2);
  color: var(--accent);
}
.jd-state-icon--err {
  border-color: rgba(154, 63, 64, 0.2);
  background: var(--err-bg);
  color: var(--err-ink);
}
.jd-state-loading-txt {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--muted);
}
.jd-state.jd-state-err {
  justify-content: flex-start;
  text-align: left;
  border-color: rgba(154, 63, 64, 0.22);
}
.jd-state-txt {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.jd-state-txt strong {
  color: var(--ink);
  font-size: 15px;
  font-weight: 630;
  letter-spacing: -0.012em;
}
.jd-state-txt p {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.65;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.jd-state-acts {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-left: auto;
}
.jd-spin {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: jd-spin 0.8s linear infinite;
  flex: 0 0 auto;
}
@keyframes jd-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (max-width: 520px) {
  .jd-state-acts {
    width: 100%;
    margin-left: 0;
  }
  .jd-state-acts .btn {
    flex: 1 1 auto;
    padding: 0 10px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .jd-spin {
    animation: none;
  }
}
</style>
