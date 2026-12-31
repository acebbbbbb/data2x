<script setup lang="ts">
/**
 * 输出列弹层（添加 / 编辑）：替代原生 prompt。
 * 列名 + 类型 + 行内校验；Esc / 取消 / 点遮罩都走同一脏守卫（改了列名或类型先确认再关闭）。
 * v-sheet 负责 aria-modal、焦点陷阱与关闭后把焦点还给「加一列 / 列名」按钮。
 */
import { computed, nextTick, onMounted, ref } from 'vue'
import AppIcon from './AppIcon.vue'
import { useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'

type ColType = 'string' | 'number' | 'date'

const props = defineProps<{
  mode: 'add' | 'edit'
  initialName?: string
  initialType?: ColType
  /** 除正在编辑的那一列之外的已有列名，用于重名校验 */
  existing: string[]
}>()
const emit = defineEmits<{
  (e: 'confirm', value: { name: string; type: ColType }): void
  (e: 'cancel'): void
}>()

const TYPE_OPTIONS: { value: ColType; label: string }[] = [
  { value: 'string', label: '文本' },
  { value: 'number', label: '数字' },
  { value: 'date', label: '日期' },
]

const name = ref(props.mode === 'edit' ? (props.initialName || '') : '')
const type = ref<ColType>(props.initialType || 'string')
const touched = ref(false)
const attempted = ref(false)
const nameEl = ref<HTMLInputElement | null>(null)

// FE-04：列名 / 类型改动后，Esc、点遮罩、取消、右上角关闭统一走脏确认；取消后输入值保留。
const snap = useFormSnapshot(() => ({ name: name.value, type: type.value }))
const { requestClose } = useFormDialogGuard({
  open: () => true,
  isDirty: () => snap.isDirty(),
  label: () => (props.mode === 'edit' ? '编辑输出列' : '添加输出列'),
  onClose: () => emit('cancel'),
})

/** 是否含 ASCII 控制字符（\u0000-\u001f 与 \u007f）；用字符码扫描，避免把控制字符写进正则字面量。 */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f) return true
  }
  return false
}

const nameError = computed(() => {
  if (!touched.value && !attempted.value) return ''
  const raw = name.value
  const v = raw.trim()
  if (!v) return '请填写列名（就是 SELECT 的结果列名或别名）'
  if (hasControlChar(raw)) return '列名不能包含换行或控制字符'
  if (v.length > 64) return '列名最多 64 个字符'
  if (props.existing.includes(v)) return `已经有名为「${v}」的输出列了，换一个名字，或直接编辑已有列`
  return ''
})

async function submit() {
  attempted.value = true
  await nextTick()
  if (nameError.value) {
    nameEl.value?.focus()
    return
  }
  emit('confirm', { name: name.value.trim(), type: type.value })
}

onMounted(() => {
  // v-sheet 在首帧 rAF 里聚焦第一个可聚焦元素（这里是右上角关闭按钮）；
  // 再排一帧把焦点落到列名输入框，键盘用户可以直接开始输入。
  nextTick(() => {
    requestAnimationFrame(() => {
      nameEl.value?.focus()
      if (props.mode === 'edit' && name.value) nameEl.value?.select()
    })
  })
})
</script>

<template>
  <div class="overlay" v-sheet="requestClose" @click.self="requestClose">
    <form class="sheet col-sheet" novalidate @submit.prevent="submit">
      <div class="sheet-head">
        <div>
          <h2>{{ mode === 'add' ? '添加输出列' : '编辑输出列' }}</h2>
          <p class="sub">输出列是响应体 JSON 里的列名提示，也是「按列过滤」的候选。</p>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-sm btn-ghost btn-icon" aria-label="关闭" title="关闭" @click="requestClose">
          <AppIcon name="close" :size="14" />
        </button>
      </div>

      <div class="sheet-body">
        <div class="col-form">
          <div class="field">
            <label for="dapi-col-name">列名 <span class="req" aria-hidden="true">*</span></label>
            <input
              id="dapi-col-name"
              ref="nameEl"
              v-model="name"
              class="input mono"
              :class="{ bad: !!nameError }"
              type="text"
              placeholder="例如 order_no / 订单金额"
              autocomplete="off"
              spellcheck="false"
              :aria-invalid="!!nameError"
              :aria-describedby="nameError ? 'dapi-col-name-hint dapi-col-name-err' : 'dapi-col-name-hint'"
              @blur="touched = true"
            />
            <span id="dapi-col-name-hint" class="fhint">就是 SELECT 的结果列名或别名，区分大小写；已识别出的列也可以直接改这里改名。</span>
            <span v-if="nameError" id="dapi-col-name-err" class="field-err" role="alert">{{ nameError }}</span>
          </div>

          <div class="field">
            <span id="dapi-col-type-label" class="flabel">类型</span>
            <div class="segmented col-types" role="radiogroup" aria-labelledby="dapi-col-type-label">
              <label v-for="opt in TYPE_OPTIONS" :key="opt.value" class="seg seg-radio" :class="{ on: type === opt.value }">
                <input v-model="type" class="sr-only" type="radio" name="dapi-col-type" :value="opt.value" />
                {{ opt.label }}
              </label>
            </div>
            <span class="fhint">类型只用于本页的展示提示与试跑参数推断：不会改动 SQL、不会改变后端返回的数据结构；只记在本机浏览器，不写入接口配置。</span>
          </div>

          <div v-if="mode === 'edit'" class="col-note">
            <AppIcon name="info" :size="14" />
            <span>改名只更新输出列清单，<strong>不会改写 SQL</strong>；如果 SQL 仍返回旧列名，请同步修改 SELECT 的别名。</span>
          </div>
        </div>
      </div>

      <div class="sheet-foot">
        <button type="button" class="btn" @click="requestClose">取消</button>
        <button type="submit" class="btn btn-primary">{{ mode === 'add' ? '添加输出列' : '保存修改' }}</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.col-sheet {
  width: min(480px, calc(100vw - 48px));
  margin: 0;
}
.sheet-head {
  align-items: flex-start;
}
.sheet-head h2 {
  margin: 0;
}
.sheet-head .sub {
  margin: 4px 0 0;
  font-size: var(--fs-sm);
  color: var(--muted);
  line-height: 1.55;
}
.col-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.field > label,
.field > .flabel {
  font-size: var(--fs-sm);
  color: var(--muted);
  letter-spacing: 0.02em;
  line-height: 1.4;
}
.req {
  color: var(--err-ink);
}
.fhint {
  font-size: var(--fs-sm);
  color: var(--muted);
  line-height: 1.55;
}
.field-err {
  margin-top: 0;
}
.col-types {
  display: flex;
  width: 100%;
}
.seg-radio {
  position: relative;
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  cursor: pointer;
  user-select: none;
}
.seg-radio:has(input:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.seg-radio:active {
  transform: scale(0.985);
}
.col-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--ink-2);
  font-size: var(--fs-sm);
  line-height: 1.55;
}
.col-note :deep(svg) {
  flex: none;
  margin-top: 2px;
  color: var(--accent);
}
.sheet-foot {
  justify-content: flex-end;
  margin-top: 18px;
}
@media (prefers-reduced-motion: reduce) {
  .seg-radio:active {
    transform: none;
  }
}
</style>
