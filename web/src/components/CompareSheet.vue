<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { api, fmtNum, type CompareJobOut } from '../api'

const props = defineProps<{
  jobId: number
  jobName: string
  /** 给定时用那次运行落库的源端条件（切片条件按「当天」算，事后重算会漂） */
  runId?: number | null
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

const cmp = ref<CompareJobOut | null>(null)
const err = ref('')

onMounted(async () => {
  try {
    cmp.value = await api.compare.job(props.jobId, { run_id: props.runId ?? null })
  } catch (e: any) {
    err.value = e.message
  }
})

function verdictPill(v: string): { cls: string; text: string } {
  switch (v) {
    case 'OK': return { cls: 'ok', text: '一致' }
    case 'MISSING': return { cls: 'err', text: '目标缺行' }
    case 'EXTRA': return { cls: 'warn', text: '目标多行' }
    case 'DIFF': return { cls: 'err', text: '两边都有差异' }
    case 'COUNT_DIFF': return { cls: 'warn', text: '行数不等' }
    case 'COUNT_ONLY': return { cls: 'idle', text: '仅对上行数' }
    case 'ERROR': return { cls: 'err', text: '读取失败' }
    default: return { cls: 'idle', text: v }
  }
}
</script>

<template>
  <div class="overlay" v-sheet @click.self="emit('close')">
    <div class="sheet wide">
      <div class="sheet-head">
        <h2>源 / 目标对账 · {{ jobName }}</h2>
        <div class="spacer" />
        <span class="small muted" v-if="runId">按运行 #{{ runId }} 的条件</span>
        <span class="small muted" v-else>按当前任务配置</span>
        <button class="btn btn-ghost btn-sm" @click="emit('close')">关闭</button>
      </div>

      <div v-if="err" class="empty cmp-err" role="alert">
        <span class="pill err"><span class="dot" />对账失败</span>
        <p class="error-detail">{{ err }}</p>
      </div>
      <div v-else-if="!cmp" class="empty"><div class="small muted">正在比对，表的数量和大小决定耗时…</div></div>

      <div v-else class="sheet-body">
        <div class="row" style="gap:10px; flex-wrap:wrap; margin-bottom:12px">
          <span class="pill" :class="cmp.missing || cmp.extra || cmp.errors ? 'err' : 'ok'">
            <span class="dot" />{{ cmp.tables.length }} 张表 · {{ cmp.missing || cmp.extra || cmp.errors ? '有差异' : '全部一致' }}
          </span>
          <span class="tag" v-if="cmp.missing" style="font-size:var(--fs-xs)">目标缺 {{ fmtNum(cmp.missing) }} 行</span>
          <span class="tag" v-if="cmp.extra" style="font-size:var(--fs-xs)">目标多 {{ fmtNum(cmp.extra) }} 行</span>
          <span class="tag" v-if="cmp.errors" style="font-size:var(--fs-xs)">读取失败 {{ cmp.errors }}</span>
          <span class="tag" style="font-size:var(--fs-xs)">用时 {{ cmp.elapsed_ms }}ms</span>
        </div>

        <table class="tbl">
          <thead>
            <tr><th>目标表</th><th>结论</th><th>源</th><th>目标</th><th>缺</th><th>多</th><th>模式</th><th>用时</th></tr>
          </thead>
          <tbody>
            <tr v-for="t in cmp.tables" :key="t.target_table">
              <td class="mono small">{{ t.target_table }}</td>
              <td><span class="pill" :class="verdictPill(t.verdict).cls"><span class="dot" />{{ verdictPill(t.verdict).text }}</span></td>
              <td class="num">{{ fmtNum(t.src_rows) }}</td>
              <td class="num">{{ fmtNum(t.dst_rows) }}</td>
              <td class="num" :style="t.missing ? 'color:var(--err-ink);font-weight:600' : ''">{{ t.missing || '—' }}</td>
              <td class="num" :style="t.extra ? 'color:#a86400;font-weight:600' : ''">{{ t.extra || '—' }}</td>
              <td class="small muted">{{ t.mode }}</td>
              <td class="small muted num">{{ t.elapsed_ms }}ms</td>
            </tr>
          </tbody>
        </table>

        <div v-for="t in cmp.tables.filter(x => x.sample_missing.length || x.sample_extra.length || x.note || x.bucket_diffs.length)"
             :key="'d' + t.target_table" class="col" style="margin-top:14px">
          <div class="row" style="gap:8px">
            <span class="mono small">{{ t.target_table }}</span>
            <span class="tag" v-if="t.filter_src" style="font-size:var(--fs-xs)">条件 {{ t.filter_src }}</span>
          </div>
          <div v-if="t.note" class="small muted" style="margin-top:4px">{{ t.note }}</div>
          <div v-if="t.sample_missing.length" class="small" style="margin-top:6px">
            <span class="muted">目标端缺失：</span>
            <span class="mono" style="color:var(--err-ink)">{{ t.sample_missing.join('；') }}</span>
          </div>
          <div v-if="t.sample_extra.length" class="small" style="margin-top:4px">
            <span class="muted">目标端多出：</span>
            <span class="mono">{{ t.sample_extra.join('；') }}</span>
          </div>
          <div v-if="t.bucket_diffs.length" class="small" style="margin-top:6px">
            <div class="muted">差异桶（先定位范围，再把 max_keys 调小钻进去）：</div>
            <div v-for="b in t.bucket_diffs" :key="b.range" class="mono">
              {{ b.range }} → 源 {{ fmtNum(b.src) }} / 目标 {{ fmtNum(b.dst) }}
            </div>
          </div>
        </div>

        <div class="small muted" style="margin-top:14px">
          行数一致只代表「数量对得上」；缺 / 多 / 差异是按主键集合算的。
          目标端 Unique Key 会合并重复键，源端有重复键时行数本来就会不等。
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* FE-14：长错误原文不再塞进固定 22px / nowrap 的 .pill；短胶囊 + 可换行详情段落，
   长 URL / SQL 在 390 视口也能完整读到并可复制，不做硬裁切。 */
.cmp-err .error-detail {
  margin: 0;
  max-width: min(760px, 100%);
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  white-space: pre-wrap;
  line-height: 1.55;
  color: var(--err-ink);
  text-align: left;
  user-select: text;
}
</style>
