<script setup lang="ts">
import AppIcon from '../components/AppIcon.vue'
import { announce } from '../lib/live'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api, type ChainOut, type DdlItem, type Job } from '../api'
import CompareSheet from '../components/CompareSheet.vue'
import JobDialog from '../components/JobDialog.vue'
import { copyText as copy } from '../clipboard'

const jobs = ref<Job[]>([])
const chains = ref<ChainOut[]>([])
const busyChain = ref<number | null>(null)
const err = ref('')
const router = useRouter()
const ddls = ref<DdlItem[] | null>(null)
const ddlFor = ref('')
// 按钮点下去立刻有反馈，别让人以为卡住了
const busyRun = ref<number | null>(null)
// 新建/编辑任务改成弹框：在列表上直接开一个，不跳页、不丢刚看的上下文
const jobOpen = ref(false)
const editingJob = ref<Job | null>(null)
function openNew() { editingJob.value = null; jobOpen.value = true }
function openEdit(j: Job) { editingJob.value = j; jobOpen.value = true }
async function onSaved(j: Job) {
  jobOpen.value = false
  editingJob.value = null
  await load()
  announce(`任务 ${j.name} 已保存`)
}
/**
 * 失败弹层。
 *
 * 2026-11-24 用户点「KNVP表同步」的运行，只看到一行 `HTTP 400`——真正的拒绝原因
 * （「排队中：源库#6 → SAPDATA 正被 run #1754 占用」）被丢在状态码后面。
 * `reasonOf()` 现在会把它带出来，这里再把「哪个任务、为什么、下一步怎么办」讲全。
 */
const errModal = ref<{ title: string; detail: string } | null>(null)
function showErr(title: string, detail: string) {
  errModal.value = { title, detail }
  // 同时留一行在列表顶部，关掉弹层也还能回看
  err.value = `${title}：${detail}`
}
function whyHint(detail: string) {
  if (detail.includes('排队中')) return '同一个源库同时只允许一个同步在跑，等那次跑完再点，或者把调度错开'
  if (detail.includes('不存在')) return '刷新一下列表，确认任务还在'
  if (detail.includes('正在运行中')) return '这个任务上一轮还没结束，等它跑完'
  return ''
}
const busyToggle = ref<number | null>(null)
const busyDdl = ref<number | null>(null)
const busyCmp = ref<number | null>(null)
const cmpJob = ref<Job | null>(null)
const cmpRun = ref<number | null>(null)
// job_id -> 最近一次运行状态（用来在总任务上汇总，不用再开一个「父运行」记录）
const lastState = ref<Record<number, string>>({})
// v0.9.0 任务依赖：job_id -> 上游数量。一次 /api/job-graph 拿到全量边，
// 比给每行单独调 /api/jobs/{id}/deps 省 N 次请求（列表 100 个任务时差得很明显）。
const upstreamCount = ref<Record<number, number>>({})

// 建 / 改分组用的弹层
const picker = ref<{ id: number | null; name: string; ids: number[] } | null>(null)
const pickerBusy = ref(false)

const parentIds = computed(() => new Set(jobs.value.filter(j => hasKids(j.id)).map(j => j.id)))
function hasKids(id: number) { return jobs.value.some(j => j.parent_id === id) }
const groups = computed(() => jobs.value.filter(j => hasKids(j.id)))
const loose = computed(() => jobs.value.filter(j => !j.parent_id))
function kids(g: Job) { return jobs.value.filter(j => j.parent_id === g.id) }

async function load() {
  try {
    jobs.value = await api.jobs.list()
    err.value = ''
    try { chains.value = await api.chains.list() } catch { /* 队列读不到不影响任务列表 */ }
    try {
      const runs = await api.runs.list(80)
      const m: Record<number, string> = {}
      for (const r of runs) if (!(r.job_id in m)) m[r.job_id] = r.status
      lastState.value = m
    } catch { /* 运行记录读不到不影响任务列表 */ }
    try {
      const g = await api.jobs.graph()
      const m: Record<number, number> = {}
      // 边是「上游 → 下游」：对下游（to）计数就是它的上游数量
      for (const e of g.edges || []) m[e.to] = (m[e.to] || 0) + 1
      upstreamCount.value = m
    } catch { /* 依赖图接口没上（v0.9.0 后端未实现）时列表照常，只是不显示标记 */ }
  } catch (e: any) { err.value = e.message }
}
onMounted(load)

/** 总任务汇总：有失败=失败，有在跑=运行中，否则看是否都成功 */
function groupState(g: Job) {
  const ks = kids(g)
  const st = ks.map(k => lastState.value[k.id] || '')
  if (st.includes('FAILED')) return { text: '有失败', cls: 'err' }
  if (st.includes('RUNNING')) return { text: '运行中', cls: 'run' }
  if (st.length && st.every(s => s === 'SUCCEEDED')) return { text: '全部成功', cls: 'ok' }
  return { text: '待运行', cls: 'idle' }
}
function anyEnabled(g: Job) { return kids(g).some(k => k.enabled) }

async function remove(j: Job) {
  if (!confirm(`删除任务「${j.name}」？`)) return
  try { await api.jobs.remove(j.id); await load() } catch (e: any) { alert(e.message) }
}
async function removeGroup(g: Job) {
  if (!confirm(`解散总任务「${g.name}」？子任务不会删，只是回到「单独任务」`)) return
  try { await api.jobs.remove(g.id); await load() } catch (e: any) { alert(e.message) }
}
async function runNow(j: Job) {
  if (busyRun.value) return
  busyRun.value = j.id
  try {
    await api.jobs.run(j.id)
    router.push('/runs')
  } catch (e: any) { showErr(`「${j.name}」没能启动`, e?.message || String(e)) } finally { busyRun.value = null }
}

async function toggleEnabled(j: Job) {
  if (busyToggle.value) return
  busyToggle.value = j.id
  try {
    await api.jobs.setEnabled(j.id, !j.enabled)
    announce(`${j.name} 已${j.enabled ? '暂停' : '启用'}`)
    await load()
  } catch (e: any) { alert(e.message) } finally { busyToggle.value = null }
}

async function runChain(c: ChainOut) {
  if (busyChain.value) return
  busyChain.value = c.id
  try {
    await api.chains.run(c.id)
    // 队列是后台跑的，转一圈再读状态
    setTimeout(load, 4000)
  } catch (e: any) { alert(e.message) } finally { busyChain.value = null }
}

async function toggleChain(c: ChainOut) {
  if (busyChain.value) return
  busyChain.value = c.id
  try {
    await api.chains.setEnabled(c.id, !c.enabled)
    await load()
  } catch (e: any) { alert(e.message) } finally { busyChain.value = null }
}

function chainState(c: ChainOut) {
  const s = c.last_status || ''
  if (s === 'SUCCEEDED') return { text: '成功', cls: 'ok' }
  if (s === 'FAILED') return { text: '失败', cls: 'err' }
  if (s === 'RUNNING') return { text: '运行中', cls: 'run' }
  return { text: '待运行', cls: 'idle' }
}

function everyText(sec: number) {
  if (sec % 3600 === 0) return `每 ${sec / 3600} 小时`
  if (sec % 60 === 0) return `每 ${sec / 60} 分钟`
  return `每 ${sec} 秒`
}
async function runGroup(g: Job) {
  if (busyRun.value) return
  busyRun.value = g.id
  try {
    const r = await api.jobs.run(g.id)
    alert(`已按顺序启动 ${r.children ?? kids(g).length} 个子任务，前一个跑完再跑下一个`)
    router.push('/runs')
  } catch (e: any) { showErr(`「${g.name}」没能启动`, e?.message || String(e)) } finally { busyRun.value = null }
}
/** 总任务启停：一次把名下子任务全打开或全关掉 */
async function toggleGroup(g: Job) {
  const on = !anyEnabled(g)
  try {
    await api.jobs.update(g.id, { ...g, enabled: on })
    await load()
  } catch (e: any) { alert(e.message) }
}
async function showDdl(j: Job) {
  if (busyDdl.value) return
  busyDdl.value = j.id
  try {
    ddlFor.value = j.name
    ddls.value = await api.jobs.ddl(j.id)
  } catch (e: any) { alert(e.message) } finally { busyDdl.value = null }
}
async function copyText(s: string) { await copy(s) }
function copyAll() {
  if (ddls.value) copyText(ddls.value.map(d => d.ddl).join('\n\n'))
}
async function compare(j: Job) {
  if (busyCmp.value) return
  busyCmp.value = j.id
  cmpRun.value = null
  try {
    // 切片任务的 WHERE 是「相对今天」算的，事后重算会漂；
    // 有成功运行就带上那次运行 id，用当时落库的条件。
    let runId: number | null = null
    try {
      const runs = await api.runs.list(100)
      const last = runs.find(r => r.job_id === j.id && r.status === 'SUCCEEDED')
      runId = last ? last.id : null
    } catch { /* 读不到运行记录就按当前配置比 */ }
    cmpRun.value = runId
    cmpJob.value = j
  } finally {
    busyCmp.value = null
  }
}

function openGroup(g?: Job, preselect?: number) {
  picker.value = {
    id: g?.id ?? null,
    name: g?.name ?? '',
    ids: g ? kids(g).map(k => k.id) : (preselect ? [preselect] : []),
  }
}
function togglePick(id: number) {
  const p = picker.value
  if (!p) return
  p.ids = p.ids.includes(id) ? p.ids.filter(x => x !== id) : [...p.ids, id]
}
async function savePicker() {
  const p = picker.value
  if (!p || pickerBusy.value) return
  pickerBusy.value = true
  try {
    if (p.id) await api.jobs.children(p.id, p.ids)
    else await api.jobs.group(p.name.trim(), p.ids)
    picker.value = null
    await load()
  } catch (e: any) { alert(e.message) } finally { pickerBusy.value = false }
}

function cronText(c?: string | null) {
  if (!c) return '手动'
  if (c === '*/10 * * * *') return '每 10 分钟'
  if (c === '*/15 * * * *') return '每 15 分钟'
  if (c === '*/30 * * * *') return '每 30 分钟'
  if (c === '0 * * * *') return '每小时'
  if (c === '20 * * * *') return '每小时 :20'
  if (c === '25 * * * *') return '每小时 :25'
  return c
}
function notifyText(n?: string | null) {
  if (!n) return ''
  return n === 'all' ? '成功也告警' : n === 'none' ? '不告警' : '仅失败告警'
}
function statePill(s?: string) {
  if (!s) return { text: '未运行', cls: 'idle' }
  if (s === 'SUCCEEDED') return { text: '成功', cls: 'ok' }
  if (s === 'FAILED') return { text: '失败', cls: 'err' }
  if (s === 'RUNNING') return { text: '运行中', cls: 'run' }
  if (s === 'STOPPED') return { text: '已停止', cls: 'warn' }
  return { text: s, cls: 'idle' }
}
</script>

<template>
  <div class="col">
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">同步任务 · {{ jobs.length }}</div>
          <div class="card-sub">一个任务包含多张表；可以把若干任务收进「总任务」统管，子任务仍各自按自己的调度跑</div>
        </div>
        <div class="spacer" />
        <button class="btn" @click="openGroup()">
          <AppIcon name="plus" :size="14" />
          新建总任务
        </button>
        <button class="btn btn-primary" @click="openNew()">
          <AppIcon name="plus" :size="14" />
          新建任务
        </button>
      </div>

      <div v-if="err" class="empty"><span class="pill err"><span class="dot" />{{ err }}</span></div>

      <template v-else>
        <div v-for="g in groups" :key="'g' + g.id" class="gcard">
          <div class="ghead">
            <AppIcon name="modeling" :size="16" />
            <div class="gname">{{ g.name }}</div>
            <span class="tag">{{ kids(g).length }} 个子任务</span>
            <span class="pill" :class="groupState(g).cls"><span class="dot" />{{ groupState(g).text }}</span>
            <div class="spacer" />
            <button class="btn btn-sm btn-primary" :disabled="busyRun === g.id" @click="runGroup(g)">
              {{ busyRun === g.id ? '启动中…' : '运行全部' }}
            </button>
            <button class="btn btn-sm btn-ghost" @click="toggleGroup(g)">{{ anyEnabled(g) ? '全部停用' : '全部启用' }}</button>
            <button class="btn btn-sm btn-ghost" @click="openGroup(g)">管理子任务</button>
            <button class="btn btn-sm btn-ghost" style="color:var(--err-ink)" @click="removeGroup(g)">解散</button>
          </div>
          <table class="tbl gtbl">
            <thead>
              <tr><th>子任务</th><th>表数</th><th>调度</th><th>状态</th><th>最近运行</th><th></th></tr>
            </thead>
            <tbody>
              <tr v-for="k in kids(g)" :key="k.id">
                <td><div style="font-weight:520">{{ k.name }}
                  <span v-if="upstreamCount[k.id]" class="tag up" :title="`有 ${upstreamCount[k.id]} 个上游依赖`">有上游 {{ upstreamCount[k.id] }}</span>
                </div></td>
                <td class="num">{{ k.tables.length }}</td>
                <td class="muted small">{{ cronText(k.cron) }}</td>
                <td>
                  <span class="pill" :class="k.enabled ? 'ok' : 'idle'"><span class="dot" />{{ k.enabled ? '已启用' : '未启用' }}</span>
                </td>
                <td>
                  <span class="pill" :class="statePill(lastState[k.id]).cls"><span class="dot" />{{ statePill(lastState[k.id]).text }}</span>
                </td>
                <td style="text-align:right; white-space:nowrap">
                  <button class="btn btn-sm" :disabled="busyRun === k.id" @click="runNow(k)">{{ busyRun === k.id ? '启动中…' : '运行' }}</button>
                  <button class="btn btn-sm btn-ghost" :disabled="busyToggle === k.id" @click="toggleEnabled(k)">
                    {{ k.enabled ? '暂停' : '启用' }}
                  </button>
                  <button class="btn btn-sm btn-ghost" @click="openEdit(k)">编辑</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="chains.length" class="sect">
          <span class="small muted">变更队列 · {{ chains.length }}（扫变更字段拿单据号，再按单据号同步明细表）</span>
        </div>

        <table class="tbl ctbl" v-if="chains.length">
          <thead>
            <tr><th>队列</th><th>触发任务</th><th>间隔</th><th>水位</th><th>最近</th><th></th></tr>
          </thead>
          <tbody>
            <tr v-for="c in chains" :key="'c' + c.id">
              <td>
                <div style="font-weight:560">{{ c.name }}</div>
                <div class="small muted">参数 · {{ c.param_name }} · 单批 {{ c.batch_size }}</div>
              </td>
              <td class="small">{{ c.target_job_name || ('#' + c.target_job_id) }}</td>
              <td class="muted small">{{ everyText(c.interval_secs) }}</td>
              <td class="muted small">{{ c.last_watermark || '—' }}</td>
              <td>
                <span class="pill" :class="chainState(c).cls"><span class="dot" />{{ chainState(c).text }}</span>
                <div class="small muted" v-if="c.last_message" style="margin-top:4px">{{ c.last_message }}</div>
              </td>
              <td style="text-align:right; white-space:nowrap">
                <button class="btn btn-sm" :disabled="busyChain === c.id" @click="runChain(c)">{{ busyChain === c.id ? '提交中…' : '立即跑一轮' }}</button>
                <button class="btn btn-sm btn-ghost" :disabled="busyChain === c.id" @click="toggleChain(c)">
                  {{ c.enabled ? '暂停' : '启用' }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>

        <div v-if="loose.length" class="sect">
          <span class="small muted">单独任务 · {{ loose.length }}</span>
        </div>

        <table class="tbl" v-if="loose.length">
          <thead>
            <tr><th>任务</th><th>表数</th><th>调度</th><th>状态</th><th>并行度</th><th>校验 / 告警</th><th></th></tr>
          </thead>
          <tbody>
            <tr v-for="j in loose" :key="j.id">
              <td>
                <div style="font-weight:560">{{ j.name }}
                  <span v-if="upstreamCount[j.id]" class="tag up" :title="`有 ${upstreamCount[j.id]} 个上游依赖`">有上游 {{ upstreamCount[j.id] }}</span>
                </div>
                <div class="small muted">目标库 · {{ j.target_db }}</div>
              </td>
              <td class="num">{{ j.tables.length }}</td>
              <td class="muted small">{{ cronText(j.cron) }}</td>
              <td>
                <span class="pill" :class="j.enabled ? 'ok' : 'idle'"><span class="dot" />{{ j.enabled ? '已启用' : '未启用' }}</span>
              </td>
              <td class="num">{{ j.parallelism }}</td>
              <td class="small muted">
                <span class="tag" v-if="j.verify_rows" style="font-size:var(--fs-xs)">行数校验</span>
                <span class="tag" v-if="j.notify" style="font-size:var(--fs-xs)">{{ notifyText(j.notify) }}</span>
                <span v-if="!j.verify_rows && !j.notify">—</span>
              </td>
              <td style="text-align:right; white-space:nowrap">
                <button class="btn btn-sm" :disabled="busyRun === j.id" @click="runNow(j)">{{ busyRun === j.id ? '启动中…' : '运行' }}</button>
                <button class="btn btn-sm btn-ghost" :disabled="busyDdl === j.id" @click="showDdl(j)">{{ busyDdl === j.id ? '生成中…' : '建表语句' }}</button>
                <button class="btn btn-sm btn-ghost" :disabled="busyCmp === j.id" @click="compare(j)">{{ busyCmp === j.id ? '对账中…' : '对账' }}</button>
                <button class="btn btn-sm btn-ghost" :disabled="busyToggle === j.id" @click="toggleEnabled(j)">
                  {{ j.enabled ? '暂停' : '启用' }}
                </button>
                <button class="btn btn-sm btn-ghost" @click="openGroup(undefined, j.id)">归组</button>
                <button class="btn btn-sm btn-ghost" @click="openEdit(j)">编辑</button>
                <button class="btn btn-sm btn-ghost" style="color:var(--err-ink)" @click="remove(j)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>

        <div v-if="!jobs.length" class="empty">
          <div class="big">还没有同步任务</div>
          <div class="small">新建任务后，选择源连接与表，平台会自动生成同步配置</div>
          <button class="btn btn-primary btn-sm" style="margin-top:8px" @click="openNew()">新建第一个任务</button>
        </div>
      </template>
    </section>

    <div v-if="ddls" class="overlay" v-sheet @click.self="ddls = null">
      <div class="sheet wide">
        <div class="sheet-head">
          <h2>建表语句 · {{ ddlFor }}</h2>
          <div class="spacer" />
          <span class="small muted">平台不会自动建表</span>
          <button class="btn btn-sm btn-ghost" @click="copyAll">全部复制</button>
          <button class="btn btn-ghost btn-sm" @click="ddls = null">关闭</button>
        </div>
        <div class="sheet-body">
          <div class="col">
            <div v-for="d in ddls" :key="d.table">
              <div class="row">
                <span class="small mono">{{ d.table }}</span>
                <div class="spacer" />
                <span v-for="n in d.notes" :key="n" class="tag" style="font-size:var(--fs-xs)">{{ n }}</span>
                <button class="btn btn-sm btn-ghost" @click="copyText(d.ddl)">复制</button>
              </div>
              <pre class="code">{{ d.ddl }}</pre>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-if="picker" class="overlay" v-sheet @click.self="picker = null">
      <div class="sheet">
        <div class="sheet-head">
          <h2>{{ picker.id ? '管理子任务' : '新建总任务' }}</h2>
          <div class="spacer" />
          <button class="btn btn-ghost btn-sm" @click="picker = null">取消</button>
          <button class="btn btn-primary btn-sm" :disabled="pickerBusy" @click="savePicker">{{ pickerBusy ? '保存中…' : '保存' }}</button>
        </div>
        <div class="sheet-body">
          <div class="col">
            <label class="fld">
              <span class="small muted">总任务名称</span>
              <input v-model="picker.name" class="inp" placeholder="例如：BSEG 表同步" :disabled="!!picker.id" />
            </label>
            <div class="small muted" style="margin-top:6px">勾选要放进这个总任务的子任务（它们仍按各自的调度运行）</div>
            <div class="picklist">
              <label v-for="j in jobs.filter(x => x.id !== picker!.id && !hasKids(x.id))" :key="j.id" class="pick">
                <input type="checkbox" :checked="picker!.ids.includes(j.id)" @change="togglePick(j.id)" />
                <span class="pname">{{ j.name }}</span>
                <span class="tag" style="font-size:var(--fs-xs)">{{ cronText(j.cron) }}</span>
                <span class="small muted">{{ j.tables.length }} 表</span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 启动失败的详情：原来的 alert 只有一行 HTTP 400，原因全丢了 -->
    <div v-if="errModal" class="overlay" v-sheet @click.self="errModal = null">
      <div class="sheet failsheet">
        <div class="sheet-head">
          <h2>{{ errModal.title }}</h2>
          <div class="spacer" />
          <button class="btn btn-ghost btn-sm" @click="errModal = null">关闭</button>
        </div>
        <div class="sheet-body">
          <div class="col">
            <div class="failbox">{{ errModal.detail }}</div>
            <div v-if="whyHint(errModal.detail)" class="failhint">{{ whyHint(errModal.detail) }}</div>
            <div class="small muted">完整信息也留在列表顶上，关掉这个窗口还能回看。</div>
          </div>
        </div>
      </div>
    </div>

    <CompareSheet
      v-if="cmpJob"
      :job-id="cmpJob.id"
      :job-name="cmpJob.name"
      :run-id="cmpRun"
      @close="cmpJob = null"
    />
  </div>
    <JobDialog :open="jobOpen" :job="editingJob" @close="jobOpen = false" @saved="onSaved" />
  </template>

<style scoped>
.gcard {
  margin-top: 14px;
  border-radius: var(--r-card, 20px);
  background: var(--surface-2, #f7f8fb);
  border: 1px solid var(--hair, rgba(15, 23, 42, .07));
  overflow: hidden;
}
.ghead {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  background: var(--surface-1, #fff);
  border-bottom: 1px solid var(--hair, rgba(15, 23, 42, .07));
}
.gname { font-weight: 600; letter-spacing: -.01em; }
.gtbl { background: transparent; }
.gtbl th { font-size: var(--fs-xs); }
.sect { margin: 18px 0 8px; }
.picklist {
  margin-top: 8px;
  max-height: 320px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pick {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: var(--r-sm);
  cursor: pointer;
}
.pick:hover { background: var(--hover, rgba(15, 23, 42, .04)); }
.pick input { accent-color: var(--accent, #3b6ef6); }
.pname { font-weight: 520; }
.fld { display: flex; flex-direction: column; gap: 6px; }
/* v0.9.0：任务名后面的「有上游 N」小标记（胶囊，跟 tag 同族但不抢眼） */
.tag.up {
  margin-left: 6px;
  font-size: var(--fs-xs);
  color: var(--accent);
  background: rgba(47, 107, 255, 0.09);
  border-color: rgba(47, 107, 255, 0.28);
  vertical-align: 1px;
}
.failsheet { max-width: 620px; }
/* 失败原因原文：等宽、可选中复制，长句自动换行不撑破弹层 */
.failbox {
  padding: 12px 14px;
  border-radius: var(--r-md);
  background: var(--err-bg, rgba(163, 36, 58, .09));
  color: var(--err-ink, #b4231c);
  font-size: var(--fs-md);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}
.failhint {
  padding: 10px 14px;
  border-radius: var(--r-md);
  background: var(--hover, rgba(15, 23, 42, .04));
  font-size: var(--fs-md);
  line-height: 1.6;
}
</style>