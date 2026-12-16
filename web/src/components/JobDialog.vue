<script setup lang="ts">
/**
 * 新建 / 编辑 / 复制同步任务 —— 弹框入口。
 *
 * 这里只做弹框外壳（JobsModal）与底部操作条；表单字段、校验、对象发现、字段映射、
 * 调度、依赖、预览 / DDL、保存与试跑全部由 jobs/JobForm.vue 提供（P2-01 单一事实来源），
 * 与整页的 JobDesigner.vue 共用同一组件、同一套规则。
 */
import { computed, ref } from 'vue'
import JobForm from './jobs/JobForm.vue'
import JobsModal from './jobs/JobsModal.vue'
import type { Job } from '../api'
import type { JobSavedMeta } from '../lib/jobs'

const props = withDefaults(
  defineProps<{
    job?: Job | null
    copyFrom?: Job | null
  }>(),
  { job: null, copyFrom: null },
)
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'saved', job: Job): void
}>()

const formRef = ref<InstanceType<typeof JobForm> | null>(null)

const title = computed(() => {
  if (props.job) return `编辑任务 · ${props.job.name}`
  if (props.copyFrom) return `复制任务 · ${props.copyFrom.name}`
  return '新建同步任务'
})
const sub = computed(() => {
  if (props.job) return '修改后保存立即生效；与「任务设计器」整页入口共用同一套表单、校验与保存逻辑'
  if (props.copyFrom) return '已复制原任务的表与配置（默认停用、不复制上游依赖）；保存后生成一个新任务'
  return '快速新建：选源表 → 配置每张表写入方式 → 设调度；保存后按调度自动跑'
})

const busy = computed(() => !!formRef.value?.busy)
const loading = computed(() => formRef.value?.loading !== false)
const readOnly = computed(() => formRef.value?.draftEditable === false)

/** 关闭弹框：走表单的未保存确认；没有脏数据时直接关闭。 */
function requestClose() {
  const f = formRef.value
  if (f && typeof f.requestClose === 'function') f.requestClose()
  else emit('close')
}

function onSaved(job: Job, meta?: JobSavedMeta) {
  // 部分成功（任务主体已保存，但依赖未保存 / 试跑启动失败）：留在弹框里显示持久错误与重试入口，
  // 不把 saved 交给列表页（列表页会关闭弹框并统一提示“已保存”，会掩盖未完成的分项）。
  if (meta && meta.ok === false) return
  emit('saved', job)
  emit('close')
}

function save(andRun = false) {
  void formRef.value?.save(andRun)
}

function openPreview() {
  void formRef.value?.openPreview()
}

function openDdl() {
  void formRef.value?.openDdl()
}

const liveIssue = computed(() => formRef.value?.liveIssue || '')
const saving = computed(() => !!formRef.value?.saving)
const running = computed(() => !!formRef.value?.running)
</script>

<template>
  <JobsModal :title="title" :sub="sub" wide @close="requestClose">
    <JobForm ref="formRef" mode="dialog" :job="props.job" :copy-from="props.copyFrom" @saved="onSaved" @close="emit('close')" />

    <template #footer>
      <div class="jd-foot">
        <div class="jd-hint" :class="{ warn: !!liveIssue }">
          <template v-if="loading">正在读取任务配置…</template>
          <template v-else-if="readOnly">当前标签页为只读（未持有编辑权），请先接管编辑</template>
          <template v-else-if="liveIssue">{{ liveIssue }}</template>
          <template v-else>必填项已就绪，可保存</template>
        </div>
        <div class="jd-btns">
          <button type="button" class="btn btn-ghost" :disabled="busy" @click="requestClose">取消</button>
          <button type="button" class="btn" :disabled="busy || loading || readOnly" @click="openPreview">预览配置</button>
          <button type="button" class="btn" :disabled="busy || loading || readOnly" @click="openDdl">建表语句</button>
          <button type="button" class="btn" :disabled="busy || loading || readOnly" @click="save(false)">
            {{ saving ? '保存中…' : props.job ? '保存修改' : '创建任务' }}
          </button>
          <button type="button" class="btn btn-primary" :disabled="busy || loading || readOnly" @click="save(true)">
            {{ running ? '启动中…' : props.job ? '保存并试跑' : '创建并试跑' }}
          </button>
        </div>
      </div>
    </template>
  </JobsModal>
</template>

<style scoped>
.jd-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  width: 100%;
  min-width: 0;
}
.jd-hint {
  flex: 1 1 200px;
  min-width: 0;
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.jd-hint.warn {
  color: var(--warn-ink);
}
.jd-btns {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
  flex: 0 1 auto;
}
@media (max-width: 640px) {
  .jd-btns {
    width: 100%;
    justify-content: stretch;
  }
  .jd-btns .btn {
    flex: 1 1 auto;
    padding: 0 10px;
  }
}
</style>
