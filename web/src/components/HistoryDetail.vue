<script setup lang="ts">
/**
 * 同步历史里「视图同步」「变更队列」记录的详情弹层。
 *
 * 旧版只给表同步（和带关联运行的队列记录）开了详情；视图同步是纯文本行、点不动，
 * 变更队列没有关联运行（job_id 为 0）时也点不动。这里统一调用
 * `GET /api/runs/all/{kind}/{id}`，按后端**真实**返回的字段展示：
 *   - 表同步：走的是 Runs.vue 里原有的运行详情（有重跑/停止/表级明细），不重复实现；
 *   - 视图同步：name / status / started_at / finished_at / message / ms；
 *   - 变更队列：name / status / started_at / job_name / window / docs / sample / run_id。
 * 后端没有给的字段（例如队列的结束时间、视图的行数）不编造，明确写「暂无数据」。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { api, fmtNum as fmtInt, statusPill, type HistoryItem } from '../api'
import { KIND_ICON, KIND_LABEL, errText, histDurSec, histStatus, histTime, triggerLabel } from '../lib/runs'

const props = defineProps<{
  kind: HistoryItem['kind']
  item: HistoryItem
}>()
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open-run', runId: number, jobName: string): void
}>()

const data = ref<any>(null)
const loading = ref(true)
const err = ref('')
/** 弹层本体：加载/重试后把焦点留回来，Escape 与 Tab 循环才继续生效 */
const sheetEl = ref<HTMLElement | null>(null)
let seq = 0
let alive = true

async function load() {
  const my = ++seq
  err.value = ''
  // 视图任务 ID 解析失败时后端会返回 0：查不到任何东西，直接说明原因
  if (!props.item.id) {
    loading.value = false
    data.value = null
    err.value = '这条记录缺少可用的任务编号（后端未能从视图任务名解析出 TaskId），无法查询详情。'
    return
  }
  loading.value = true
  try {
    const out = await api.notify.historyDetail(props.kind, props.item.id)
    if (!alive || my !== seq) return
    data.value = out && typeof out === 'object' ? out : {}
  } catch (e) {
    if (!alive || my !== seq) return
    data.value = null
    err.value = errText(e, '详情加载失败，请稍后重试')
  } finally {
    if (alive && my === seq) {
      loading.value = false
      // 点「重试」后按钮被 loading 态替换，焦点会掉到 body：sheetDirective 的 Esc/Tab
      // 监听挂在 overlay 上，焦点不在里面就收不到键盘事件。内容落定后把焦点收回弹层。
      void nextTick(() => {
        const el = sheetEl.value
        if (!alive || my !== seq || !el) return
        const active = document.activeElement
        if (!el.contains(active)) el.focus({ preventScroll: true })
      })
    }
  }
}

/** 焦点意外落在 body 上的兜底关闭：焦点在弹层内时指令已处理并阻止冒泡，这里不会触发 */
function onDocKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented) return
  emit('close')
}

onMounted(() => {
  void load()
  document.addEventListener('keydown', onDocKey)
})
onBeforeUnmount(() => {
  alive = false
  seq++
  document.removeEventListener('keydown', onDocKey)
})
watch(
  () => [props.kind, props.item.id, props.item.started_at] as const,
  () => { void load() },
)

const title = computed(() => {
  const d = data.value
  return String((d && (d.name || d.job_name)) || props.item.name || '未命名记录')
})
const pill = computed(() => histStatus({ status: (data.value && data.value.status) || props.item.status }))
const table = computed<any[]>(() => (Array.isArray(data.value?.tables) ? data.value!.tables : []))
const events = computed<any[]>(() => (Array.isArray(data.value?.events) ? data.value!.events : []))
const chainRunId = computed<number>(() => {
  const d = data.value
  const n = Number(d?.run_id ?? props.item.job_id ?? 0)
  return Number.isFinite(n) && n > 0 ? n : 0
})
const chainJobName = computed(() => String((data.value && (data.value.job_name || data.value.name)) || props.item.job_name || ''))

interface Fact { label: string; value: string; mono?: boolean; wrap?: boolean }

function orNone(v: unknown): string {
  if (v === null || v === undefined) return '暂无数据'
  const s = String(v).trim()
  return s ? s : '暂无数据'
}
function orDash(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—'
  return String(v)
}
function eventTs(e: any): string {
  const s = String(e?.ts || e?.at || '')
  return s.replace('T', ' ').slice(11, 19) || '--:--:--'
}
function eventTarget(e: any): string {
  return String(e?.target || e?.table || '')
}

const facts = computed<Fact[]>(() => {
  const d = data.value || {}
  const out: Fact[] = []
  if (props.kind === 'view') {
    out.push({ label: '任务名称', value: orNone(d.name ?? props.item.name), wrap: true })
    out.push({ label: '开始时间', value: orDash(histTime(d.started_at ?? props.item.started_at)) })
    out.push({ label: '结束时间', value: d.finished_at ? histTime(d.finished_at) : '暂无数据（未记录结束时间）' })
    const sec = histDurSec({ kind: 'view', ms: d.ms, started_at: d.started_at || '', finished_at: d.finished_at || null })
    out.push({
      label: '耗时',
      value: sec < 0 ? '暂无数据' : (d.ms != null ? `${sec}s（${fmtInt(Number(d.ms))} ms）` : `${sec}s`),
    })
    return out
  }
  if (props.kind === 'chain') {
    out.push({ label: '队列名称', value: orNone(d.name ?? props.item.name), wrap: true })
    out.push({ label: '触发任务', value: d.job_name ? String(d.job_name) : '暂无数据', wrap: true })
    out.push({ label: '开始时间', value: orDash(histTime(d.started_at ?? props.item.started_at)) })
    // 变更队列只记开始时间：后端没有 finished_at，不要拿别的字段冒充
    out.push({ label: '结束时间', value: '暂无数据（队列运行不记录）' })
    out.push({ label: '水位窗口', value: d.window ? String(d.window) : '暂无数据', mono: true, wrap: true })
    out.push({ label: '单据数', value: d.docs != null ? `${fmtInt(Number(d.docs))} 单` : '暂无数据' })
    out.push({ label: '关联运行', value: chainRunId.value ? `#${chainRunId.value}` : '暂无数据（未关联表同步运行）' })
    return out
  }
  if (props.kind === 'table') {
    out.push({ label: '同步任务', value: orNone(d.name ?? props.item.job_name), wrap: true })
    out.push({ label: '开始时间', value: orDash(histTime(d.started_at ?? props.item.started_at)) })
    out.push({ label: '结束时间', value: d.finished_at ? histTime(d.finished_at) : '暂无数据（未记录结束时间）' })
    const sec = histDurSec({ kind: 'table', ms: undefined, started_at: d.started_at || '', finished_at: d.finished_at || null })
    out.push({ label: '耗时', value: sec < 0 ? '暂无数据' : `${sec}s` })
    out.push({ label: '触发方式', value: triggerLabel(d.trigger) })
    out.push({ label: '表结果', value: `${fmtInt(Number(d.tables?.length ?? 0))} 张表有明细 · 成功 ${fmtInt(table.value.filter(t => t.status === 'SUCCEEDED' || t.status === 'SUCCESS').length)} · 失败 ${fmtInt(table.value.filter(t => t.status === 'FAILED').length)}` })
    return out
  }
  return out
})

const banner = computed<{ tone: 'err' | 'info'; text: string } | null>(() => {
  const d = data.value
  if (!d) return null
  const msg = String(d.message ?? '').trim()
  if (msg) return { tone: (d.status === 'FAILED' || d.status === 'PARTIAL') ? 'err' : 'info', text: msg }
  if (d.status === 'FAILED') return { tone: 'err', text: '这次同步失败了，但后端没有记录具体原因。' }
  return null
})

function openRun() {
  if (chainRunId.value) emit('open-run', chainRunId.value, chainJobName.value)
}
</script>

<template>
  <div class="overlay hd-overlay" v-sheet @click.self="emit('close')">
    <div class="sheet wide hd-sheet" ref="sheetEl">
      <div class="sheet-head hd-head">
        <span class="hd-badge" :class="'k-' + kind" aria-hidden="true">
          <AppIcon :name="KIND_ICON[kind]" :size="16" />
        </span>
        <div class="hd-title">
          <h2 class="hd-h2" :title="title">{{ title }}</h2>
          <div class="hd-sub">
            {{ KIND_LABEL[kind] }} · #{{ item.id || '—' }}<template v-if="item.job_name && kind !== 'table'"> · 任务 {{ item.job_name }}</template>
          </div>
        </div>
        <span class="pill hd-pill" :class="pill.cls"><span class="dot" />{{ pill.text }}</span>
        <div class="spacer" />
        <button type="button" class="btn btn-sm btn-ghost" @click="emit('close')">关闭</button>
      </div>

      <div class="sheet-body hd-body">
        <div v-if="loading && !data" class="hd-state" role="status" aria-live="polite">
          <span class="hd-spin" aria-hidden="true" />
          <span>正在加载详情…</span>
        </div>

        <div v-else-if="err" class="hd-state hd-err" role="alert">
          <AppIcon name="warning" :size="24" />
          <div class="hd-errtext">{{ err }}</div>
          <div class="row wrap hd-errbtns">
            <button type="button" class="btn btn-sm" @click="load">重试</button>
            <button type="button" class="btn btn-sm btn-ghost" @click="emit('close')">关闭</button>
          </div>
        </div>

        <template v-else-if="data">
          <div v-if="loading" class="hd-refreshing small muted" role="status">正在刷新…</div>

          <div v-if="banner" class="hd-banner" :class="'is-' + banner.tone" :role="banner.tone === 'err' ? 'alert' : 'status'">
            <AppIcon :name="banner.tone === 'err' ? 'warning' : 'info'" :size="16" />
            <span class="hd-bannertext">{{ banner.text }}</span>
          </div>

          <dl class="hd-facts">
            <div v-for="f in facts" :key="f.label" class="hd-fact">
              <dt>{{ f.label }}</dt>
              <dd :class="{ mono: f.mono, 'hd-wrap': f.wrap }">{{ f.value }}</dd>
            </div>
          </dl>

          <!-- 表同步：表级明细 + 过程日志（详情来自 /api/runs/all/table/{id}，没有行列比对与重跑，重跑请进运行详情） -->
          <template v-if="kind === 'table'">
            <section class="hd-sec">
              <h3 class="hd-h3">表明细 <span class="hd-count">{{ table.length }}</span></h3>
              <div v-if="table.length" class="hd-tblwrap" role="region" aria-label="表明细，可横向滚动" tabindex="0">
                <table class="tbl hd-tbl">
                  <thead><tr><th>目标表</th><th>状态</th><th class="num">写入行数</th><th>说明</th></tr></thead>
                  <tbody>
                    <tr v-for="(t, i) in table" :key="(t.table || 't') + '-' + i">
                      <td class="hd-tname">{{ orDash(t.table) }}</td>
                      <td><span class="pill pill-sm" :class="statusPill(t.status).cls"><span class="dot" />{{ statusPill(t.status).text }}</span></td>
                      <td class="num">{{ t.rows != null ? fmtInt(Number(t.rows)) : '—' }}</td>
                      <td class="small muted hd-tmsg">{{ t.message || '—' }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div v-else class="hd-none">这次运行没有表级明细（旧版本产生的记录，或还没开始写表）。</div>
            </section>

            <section class="hd-sec">
              <h3 class="hd-h3">过程日志 <span class="hd-count">{{ events.length }}</span></h3>
              <div v-if="events.length" class="log-box hd-log" role="region" aria-label="过程日志" tabindex="0">
                <div v-for="(e, i) in events" :key="i" class="log-row">
                  <span class="log-ts mono">{{ eventTs(e) }}</span>
                  <span class="log-lv" :class="'lv-' + (e.level || 'info')">{{ e.level || 'info' }}</span>
                  <span v-if="eventTarget(e)" class="log-tg mono">{{ eventTarget(e) }}</span>
                  <span class="log-msg">{{ e.message || '' }}</span>
                </div>
              </div>
              <div v-else class="hd-none">这次运行没有过程日志（旧版本产生的记录）。</div>
            </section>

            <div class="hd-foot small muted">
              这里展示的是历史接口返回的摘要；行数比对、单表重跑与停止请到下方「运行记录」里打开同一编号的运行详情。
            </div>
          </template>

          <!-- 变更队列 -->
          <template v-if="kind === 'chain'">
            <section v-if="data.sample" class="hd-sec">
              <h3 class="hd-h3">单据样例</h3>
              <pre class="hd-sample">{{ data.sample }}</pre>
            </section>
            <div v-else class="hd-none hd-sec">后端没有返回单据样例（可能未开启采样，或这次没有可用单据）。</div>

            <div class="hd-actions">
              <button v-if="chainRunId" type="button" class="btn btn-sm" @click="openRun">
                <AppIcon name="runs" :size="16" />
                查看关联运行 #{{ chainRunId }}
              </button>
              <span v-else class="small muted">这次队列运行没有触发可查看的表同步运行。</span>
            </div>
          </template>

          <!-- 视图同步 -->
          <template v-if="kind === 'view'">
            <div class="hd-note">
              <AppIcon name="info" :size="16" />
              <span>视图同步由 Doris 的物化视图任务自行调度，后端只记录任务名、状态、起止时间与耗时；没有表级明细与行数。</span>
            </div>
          </template>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hd-head { align-items: flex-start; flex-wrap: wrap; row-gap: 8px; margin-bottom: 14px; }
.hd-badge {
  flex: 0 0 auto; width: 36px; height: 36px; border-radius: 12px;
  display: grid; place-items: center;
  background: rgba(15, 23, 42, .06); color: var(--ink-2);
}
.hd-badge.k-view { background: rgba(10, 132, 255, .11); color: #0a6bd0; }
.hd-badge.k-chain { background: rgba(147, 51, 234, .10); color: #7c3aed; }
.hd-title { min-width: 0; flex: 1 1 220px; }
.hd-h2 {
  margin: 0; font-size: var(--fs-lg); font-weight: 650; letter-spacing: -.01em;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%;
}
.hd-sub { margin-top: 3px; font-size: var(--fs-sm); color: var(--ink-3); overflow-wrap: anywhere; }
.hd-pill { flex: 0 0 auto; margin-top: 5px; }

.hd-body { display: flex; flex-direction: column; gap: 14px; }
.hd-refreshing { text-align: right; }

.hd-state {
  display: grid; place-items: center; gap: 12px; text-align: center;
  padding: 44px 12px; color: var(--ink-2); font-size: var(--fs-md);
}
.hd-errtext { color: var(--ink-1); max-width: 46ch; overflow-wrap: anywhere; line-height: 1.6; }
.hd-err { color: var(--err-ink); }
.hd-errbtns { justify-content: center; gap: 8px; }
.hd-spin {
  width: 22px; height: 22px; border-radius: 50%;
  border: 2.5px solid rgba(15, 23, 42, .12); border-top-color: var(--accent, #0a84ff);
  animation: hd-spin .8s linear infinite;
}
@keyframes hd-spin { to { transform: rotate(360deg); } }

.hd-banner {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 10px 12px; border-radius: var(--r-md, 14px);
  font-size: var(--fs-md); line-height: 1.55;
  background: rgba(10, 132, 255, .07); color: var(--ink-1);
  border: 1px solid rgba(10, 132, 255, .16);
}
.hd-banner > :first-child { flex: 0 0 auto; margin-top: 2px; }
.hd-banner.is-err { background: rgba(208, 59, 87, .08); color: var(--err-ink); border-color: rgba(208, 59, 87, .2); }
.hd-bannertext { overflow-wrap: anywhere; }

.hd-facts {
  margin: 0; display: grid; gap: 0;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  border-radius: var(--r-md, 14px); overflow: hidden;
  background: rgba(15, 23, 42, .025);
  border: 1px solid var(--line-soft, rgba(15, 23, 42, .07));
}
.hd-fact {
  display: flex; flex-direction: column; gap: 3px;
  padding: 10px 14px; min-width: 0;
  border-bottom: 1px solid var(--line-soft, rgba(15, 23, 42, .06));
}
.hd-fact dt { font-size: var(--fs-sm); color: var(--ink-3); }
.hd-fact dd {
  margin: 0; font-size: var(--fs-md); color: var(--ink-1); font-weight: 520;
  font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
}
.hd-fact dd.hd-wrap { word-break: break-word; }
.hd-fact dd.mono { font-family: var(--mono); font-size: var(--fs-sm); font-weight: 500; }

.hd-sec { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.hd-h3 {
  margin: 0; font-size: var(--fs-md); font-weight: 640; color: var(--ink-1);
  display: flex; align-items: center; gap: 8px;
}
.hd-count {
  font-size: var(--fs-xs); font-weight: 560; color: var(--ink-3);
  padding: 1px 8px; border-radius: var(--r-capsule); background: rgba(15, 23, 42, .055);
  font-variant-numeric: tabular-nums;
}
.hd-tblwrap { overflow: auto; max-width: 100%; border-radius: var(--r-md, 14px); border: 1px solid var(--line-soft, rgba(15, 23, 42, .07)); }
.hd-tblwrap:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.hd-tbl { min-width: 560px; margin: 0; }
.hd-tbl td { padding: 9px 12px; height: auto; vertical-align: top; }
.hd-tbl th { padding: 8px 12px; }
.hd-tname { font-size: var(--fs-md); color: var(--ink-1); font-weight: 540; overflow-wrap: anywhere; }
.hd-tmsg { min-width: 150px; max-width: 340px; overflow-wrap: anywhere; }
.hd-none {
  padding: 14px; border-radius: var(--r-md, 14px);
  background: rgba(15, 23, 42, .025); color: var(--ink-3); font-size: var(--fs-md); line-height: 1.6;
}

.hd-log { max-height: 340px; font-size: var(--fs-sm); }
.hd-log .log-row { padding: 1px 0; }

.hd-sample {
  margin: 0; padding: 10px 12px; border-radius: var(--r-md, 14px);
  background: var(--code-bg); color: var(--code-ink);
  border: 1px solid var(--line);
  font-family: var(--mono); font-size: var(--fs-sm); line-height: 1.7;
  white-space: pre-wrap; overflow-wrap: anywhere; max-height: 280px; overflow: auto;
}
.hd-sample:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.hd-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.hd-note {
  display: flex; align-items: flex-start; gap: 8px;
  font-size: var(--fs-sm); color: var(--ink-3); line-height: 1.6;
  padding: 10px 12px; border-radius: var(--r-md, 14px);
  background: rgba(15, 23, 42, .025);
}
.hd-note > :first-child { flex: 0 0 auto; margin-top: 2px; }
.hd-foot { line-height: 1.6; }

@media (max-width: 640px) {
  .hd-overlay { padding: 68px 10px 10px; }
  .hd-sheet { padding: 16px; border-radius: 24px; }
  .hd-badge { width: 32px; height: 32px; border-radius: 10px; }
  .hd-facts { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  .hd-spin { animation-duration: 1.5s; }
}
</style>
