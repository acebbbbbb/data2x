<script setup lang="ts">
/**
 * 建模台：ODS → DWD 的最小闭环。
 *
 * 分工写在标题里：DATA2X 只负责把 HANA/MySQL 的表同步成 Doris 的 ODS，
 * dbt 负责 ODS 之上建视图/增量表。这个页面就是 dbt 项目的三件套：
 * 生成 sources.yml → 改模型 SQL → 点构建看日志。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { announce } from '../lib/live'
import { api, fmtTime, type DbtBuild, type Job, type ModelInfo, type ModelingStatus } from '../api'

const st = ref<ModelingStatus | null>(null)
const jobs = ref<Job[]>([])
const jobId = ref<number | null>(null)
const src = ref<{ path: string; exists: boolean; content: string } | null>(null)
const models = ref<ModelInfo[]>([])
// ---- 视图同步（Doris 物化视图 + 它依赖的表有没有表同步任务）----
const mvDetail = ref<MvDetail[]>([])
const mvBusy = ref(false)
const mvOpen = ref<string>('')
async function loadMvDetail() {
  mvBusy.value = true
  try {
    mvDetail.value = (await api.mv.base()).views
  } catch { mvDetail.value = [] }
  mvBusy.value = false
}
function toggleMv(n: string) { mvOpen.value = mvOpen.value === n ? '' : n }
function baseCls(b: { job_id?: number | null; enabled?: boolean | null }) {
  if (!b.job_id) return 'none'
  return b.enabled ? 'live' : 'off'
}
function baseTxt(b: { job_id?: number | null; job_name?: string | null; enabled?: boolean | null }) {
  if (!b.job_id) return '没有表同步任务'
  return `${b.enabled ? '在同步' : '已暂停'} · ${b.job_name || ('#' + b.job_id)}`
}
const err = ref('')
const note = ref('')
const busy = ref('')

const cur = ref('')
const editOpen = ref(false)
const sql = ref('')
const srcTable = ref('')
/** 写 sources.yml 时临时覆盖库名（留空就用任务自己的目标库） */
const srcDb = ref('')
/** sources.yml 里现有的每个 source：用于界面上一行小标签 */
const srcList = ref<{ name: string; schema: string; tables: string[] }[]>([])
/** CRM 库对应的 source 名（SAP 库之外的库名小写，和建模台后端一致） */
const crmSource = computed(() => srcList.value.find(s => s.schema !== 'SAPDATA' && s.schema !== 'warehouses')?.name || 'crm')
const dirty = ref(false)
const build = ref<DbtBuild | null>(null)
const newName = ref('')

const ready = computed(() => !!st.value?.ready)
const running = computed(() => build.value?.status === 'RUNNING')
const srcJob = computed(() => jobs.value.find(j => j.id === jobId.value) || null)

let timer: ReturnType<typeof setInterval> | undefined

function stopPoll() {
  if (timer) { clearInterval(timer); timer = undefined }
}

function poll(id: number) {
  stopPoll()
  timer = setInterval(async () => {
    try {
      const b = await api.modeling.build(id)
      build.value = b
      if (b.status !== 'RUNNING') {
        stopPoll()
        await refresh()
        note.value = b.status === 'SUCCESS' ? `构建完成（${b.cmd}）` : `构建失败（${b.cmd}），看下面日志最后几行`
        announce(b.status === 'SUCCESS' ? '模型构建完成' : '模型构建失败，请看日志')
      }
    } catch {
      stopPoll()
    }
  }, 1500)
}

async function refresh() {
  try {
    const [s, ms, bs] = await Promise.all([
      api.modeling.status(),
      api.modeling.models().catch(() => [] as ModelInfo[]),
      api.modeling.sources().catch(() => null),
    ])
    st.value = s
    models.value = ms
    if (bs) { src.value = bs; srcList.value = parseSources(bs.content) }
    if (!build.value && s.running) {
      build.value = s.running
      poll(s.running.id)
    }
    err.value = ''
  } catch (e: any) {
    err.value = e.message
  }
}

async function loadJobs() {
  try { jobs.value = await api.jobs.list() } catch { /* 任务列表拿不到不影响建模 */ }
  if (jobId.value === null && jobs.value.length) jobId.value = jobs.value[0].id
}

onMounted(async () => {
  loadMvDetail()
  // loadJobs 与 refresh 拿的是两拨互不依赖的接口，串行会白等一个 RTT
  await Promise.all([loadJobs(), refresh()])
})

onBeforeUnmount(stopPoll)

async function initProject() {
  busy.value = 'init'
  err.value = ''
  try {
    st.value = await api.modeling.init({})
    note.value = '项目已初始化，profiles.yml 按 Doris 连接生成'
  } catch (e: any) { err.value = e.message } finally { busy.value = '' }
}

async function genSources() {
  if (!jobId.value) { err.value = '先选一个同步任务'; return }
  busy.value = 'src'
  err.value = ''
  try {
    const r = await api.modeling.genSources({
      job_id: jobId.value,
      database: srcDb.value.trim() || undefined,
    })
    src.value = r
    srcList.value = parseSources(r.content)
    note.value = `sources.yml 已写入（任务「${srcJob.value?.name ?? jobId.value}」，${srcJob.value?.tables.length ?? 0} 张表）；文件里现有 ${srcList.value.length} 个 source`
    await refresh()
  } catch (e: any) { err.value = e.message } finally { busy.value = '' }
}

/** 从 sources.yml 里认出每个 source 的名字与它的表数，只用来在界面上显示一行小标签。 */
function parseSources(text: string) {
  const out: { name: string; schema: string; tables: string[] }[] = []
  let cur: { name: string; schema: string; tables: string[] } | null = null
  let inTables = false
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (line.startsWith('  - name: ')) {
      cur = { name: t.slice(8).replace(/'/g, ''), schema: '', tables: [] }
      out.push(cur); inTables = false; continue
    }
    if (!cur) continue
    if (t.startsWith('schema: ')) cur.schema = t.slice(8).replace(/'/g, '')
    if (t === 'tables:') { inTables = true; continue }
    if (inTables && line.startsWith('      - name: ')) cur.tables.push(t.slice(8).replace(/'/g, ''))
  }
  return out
}

async function pick(m: ModelInfo) {
  cur.value = m.name
  try {
    const r = await api.modeling.model(m.name)
    sql.value = r.sql
    dirty.value = false
    err.value = ''
    editOpen.value = true
  } catch (e: any) { err.value = e.message }
}

function closeEdit() { editOpen.value = false }

async function createModel() {
  const name = newName.value.trim()
  if (!name) return
  try {
    await api.modeling.createModel({ name })
    newName.value = ''
    await refresh()
    const m = models.value.find(x => x.name === name)
    if (m) await pick(m)
    note.value = `已建模型 ${name}（默认 select 1 as id，改成你的 SQL）`
  } catch (e: any) { err.value = e.message }
}

async function scaffold() {
  const t = srcTable.value.trim()
  if (!t) return
  try {
    const r = await api.modeling.scaffold({ table: t })
    await refresh()
    const m = models.value.find(x => x.name === r.name)
    if (m) await pick(m)
    note.value = `已从 ODS 表 ${t} 生成模型 ${r.name}，删掉不要的字段后点「构建」`
  } catch (e: any) { err.value = e.message }
}

async function save() {
  if (!cur.value) return
  try {
    await api.modeling.saveModel(cur.value, sql.value)
    dirty.value = false
    note.value = `已保存 ${cur.value}.sql`
    await refresh()
  } catch (e: any) { err.value = e.message }
}

async function runBuild(cmd: string, select = '') {
  err.value = ''
  try {
    const b = await api.modeling.run({ cmd, select })
    build.value = b
    note.value = cmd === 'run' ? `已提交：dbt run ${select || '（全部）'}` : `已提交：dbt ${cmd}`
    poll(b.id)
  } catch (e: any) { err.value = e.message }
}

async function buildCurrent() {
  if (!cur.value) { err.value = '先选一个模型'; return }
  if (dirty.value) await save()
  await runBuild('run', cur.value)
}

async function removeModel(m: ModelInfo) {
  if (!confirm(`删除模型 ${m.name}.sql？`)) return
  try {
    await api.modeling.removeModel(m.name)
    if (cur.value === m.name) { cur.value = ''; sql.value = ''; dirty.value = false }
    await refresh()
  } catch (e: any) { err.value = e.message }
}

function onKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save() }
}
const statusCls = (s?: string) => (s === 'SUCCESS' ? 'ok' : s === 'FAILED' ? 'err' : s === 'RUNNING' ? 'run' : 'idle')
const statusTxt = (s?: string) => (s === 'SUCCESS' ? '成功' : s === 'FAILED' ? '失败' : s === 'RUNNING' ? '运行中' : s || '—')
</script>

<template>
  <div class="col">
    <!-- 项目状态 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">dbt 建模台</div>
          <div class="card-sub">ODS 由同步任务写进 Doris；DWD 在这里用 dbt 建模，构建就是把 SQL 落到 Doris 上</div>
        </div>
        <div class="spacer" />
        <button class="btn btn-sm" :disabled="busy === 'init'" @click="initProject">
          {{ st?.project_ready ? '重写 profiles' : '初始化项目' }}
        </button>
        <button class="btn btn-sm btn-ghost" :disabled="running" @click="runBuild('debug')">dbt debug</button>
      </div>

      <div class="row wrap" style="gap:8px">
        <span class="pill" :class="ready ? 'ok' : 'warn'"><span class="dot" />{{ ready ? '就绪' : '未就绪' }}</span>
        <span class="tag mono">{{ st?.project || '—' }}</span>
        <span class="tag" :class="{ bad: !st?.dbt_exists }">dbt {{ st?.dbt_exists ? 'OK' : '缺失' }}</span>
        <span class="tag" :class="{ bad: !st?.profiles }">profiles {{ st?.profiles ? 'OK' : '缺' }}</span>
        <span class="tag" :class="{ bad: !st?.sources }">sources {{ st?.sources ? 'OK' : '缺' }}</span>
        <span class="tag">{{ models.length }} 个模型</span>
      </div>

      <div v-if="err" class="small" style="color: var(--err-ink); margin-top:10px">{{ err }}</div>
      <div v-else-if="note" class="small muted" style="margin-top:10px">{{ note }}</div>
    </section>

    <!-- ODS 来源 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">ODS 来源 · sources.yml</div>
          <div class="card-sub">
            选一个同步任务，把它同步的表写进 dbt 的 source。模型里用 source('ods', '表名') 引用 SAP 库，
            CRM 库的表用 source('{{ crmSource }}', '表名')，一条 SQL 里可以同时用两个库
          </div>
        </div>
        <div class="spacer" />
        <select class="select" style="width:230px" aria-label="选择要生成 sources 的同步任务" v-model.number="jobId">
          <option v-for="j in jobs" :key="j.id" :value="j.id">{{ j.name }}（{{ j.tables.length }} 表）</option>
        </select>
        <input class="input" style="width:120px" v-model="srcDb" aria-label="目标库名" placeholder="库名（可选）" />
        <button class="btn btn-sm btn-primary" :disabled="busy === 'src'" @click="genSources">生成 sources.yml</button>
      </div>
      <div class="row wrap" style="gap:6px; margin-bottom:8px" v-if="srcList.length">
        <span v-for="s in srcList" :key="s.name" class="tag mono">
          {{ s.name }} → {{ s.schema }} · {{ s.tables.length }} 表
        </span>
      </div>
      <pre v-if="src?.content" class="code sqllog">{{ src.content }}</pre>
      <div v-else class="small muted">还没有 sources.yml：选任务，点「生成 sources.yml」。</div>
    </section>

    <!-- 模型 + 构建 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">模型</div>
          <div class="card-sub">点模型名打开编辑弹框 → 改 SQL → Ctrl+S 保存 → 构建（dbt run --select 模型名）</div>
        </div>
        <div class="spacer" />
        <input class="input" style="width:150px" v-model="newName" aria-label="新模型名" placeholder="新模型名" @keyup.enter="createModel" />
        <button class="btn btn-sm btn-ghost" :disabled="!newName.trim()" @click="createModel">新建</button>
        <input class="input" style="width:130px" v-model="srcTable" aria-label="ODS 表名" placeholder="ODS 表名" @keyup.enter="scaffold" />
        <button class="btn btn-sm btn-ghost" :disabled="!srcTable.trim()" @click="scaffold">生成骨架</button>
        <button class="btn btn-sm" :disabled="running" @click="runBuild('run')">构建全部</button>
        <button class="btn btn-sm btn-ghost" :disabled="running" @click="runBuild('test')">dbt test</button>
      </div>

      <div class="mlist">
          <button
            v-for="m in models" :key="m.name" class="mitem" :class="{ on: cur === m.name }"
            @click="pick(m)" @contextmenu.prevent="removeModel(m)"
            :title="`${m.bytes} 字节 · ${m.modified}${m.materialized ? ' · ' + m.materialized : ''}（右键删除）`"
          >
            <span class="grow mono">{{ m.name }}</span>
            <span class="tag" v-if="m.materialized">{{ m.materialized }}</span>
          </button>
          <div v-if="!models.length" class="small muted" style="padding:8px">还没有模型，右上角新建一个</div>
      </div>
    </section>

    <!-- 模型编辑弹框 -->
    <div v-if="editOpen" class="overlay" v-sheet @click.self="closeEdit">
      <div class="sheet wide">
        <div class="sheet-head">
          <div>
            <h2>{{ cur ? cur + '.sql' : '模型' }}</h2>
            <p class="sub">Ctrl+S 保存；「构建这个模型」= dbt run --select 模型名，会写进 Doris 并打印日志</p>
          </div>
          <div class="spacer" />
          <span v-if="dirty" class="tag">未保存</span>
          <button class="btn btn-ghost btn-sm" @click="closeEdit">关闭</button>
        </div>
        <div class="sheet-body">
          <textarea
            class="textarea sqledit" spellcheck="false" aria-label="模型 SQL" v-model="sql"
            placeholder="-- 先新建一个模型" @input="dirty = true" @keydown="onKey"
          />
        </div>
        <div class="sheet-foot">
          <button class="btn" @click="closeEdit">取消</button>
          <button class="btn" :disabled="!cur || !dirty" @click="save">保存</button>
          <button class="btn btn-primary" :disabled="!cur || running" @click="buildCurrent">
            {{ running ? '构建中…' : '构建这个模型' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 视图同步 -->
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">视图同步 · {{ mvDetail.length }}</div>
          <div class="card-sub">Doris 物化视图是建模的一部分；点开能看到它依赖的每张表有没有表同步任务</div>
        </div>
        <div class="spacer" />
        <button class="btn btn-sm" :disabled="mvBusy" @click="loadMvDetail">{{ mvBusy ? '读取中…' : '刷新' }}</button>
      </div>

      <div class="col" style="gap:8px" v-if="mvDetail.length">
        <div v-for="v in mvDetail" :key="v.name" class="mv">
          <button class="mvhead" @click="toggleMv(v.name)">
            <span class="grow mono">{{ v.name }}</span>
            <span class="tag" v-if="v.schedule">{{ v.schedule }}</span>
            <span class="small muted">{{ v.bases.length }} 张底表</span>
          </button>
          <div class="mvbody" v-if="mvOpen === v.name">
            <div v-for="b in v.bases" :key="b.table" class="baserow">
              <span class="mono">{{ b.table }}</span>
              <span v-if="b.is_view" class="tag" style="font-size:var(--fs-xs)">视图</span>
              <div class="spacer" />
              <span class="bst" :class="baseCls(b)">{{ baseTxt(b) }}</span>
              <span v-if="b.last_status" class="small muted">{{ b.last_status }} · {{ fmtTime(b.last_at || '') }}</span>
            </div>
            <div v-if="!v.bases.length" class="small muted">没有解析出底表（这个视图的 SQL 没写全限定名）</div>
          </div>
        </div>
      </div>
      <div v-else class="small muted" style="padding:8px">还没有读到物化视图，检查 Doris 连接是否可用</div>
    </section>

    <!-- 构建日志 -->
    <section class="card" v-if="build">
      <div class="card-head">
        <div>
          <div class="card-title">构建记录</div>
          <div class="card-sub">{{ build.cmd }} {{ build.select || '（全部）' }} · 起 {{ fmtTime(build.started_at) }}<span v-if="build.finished_at"> · 完 {{ fmtTime(build.finished_at) }}</span></div>
        </div>
        <div class="spacer" />
        <span class="pill" :class="statusCls(build.status)"><span class="dot" />{{ statusTxt(build.status) }}</span>
      </div>
      <pre class="code sqllog">{{ build.log || '（还没输出）' }}</pre>
      <div class="small muted mono">{{ build.log_path }}</div>
    </section>
  </div>
</template>

<style scoped>
.sqledit { min-height: 48vh; font-family: var(--mono); font-size: var(--fs-sm); line-height: 1.65; }
.mv { border: 1px solid var(--hair); border-radius: var(--r-md); overflow: hidden; background: var(--surface, #fff) }
.mvhead {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 9px 12px; background: none; border: 0; cursor: pointer; text-align: left;
  transition: background .16s ease;
}
.mvhead:hover { background: rgba(0, 0, 0, .03) }
.mvhead:focus-visible { outline: 2px solid var(--accent, #0a84ff); outline-offset: 2px }
.mvbody { padding: 4px 12px 10px; border-top: 1px solid var(--hair) }
.baserow { display: flex; align-items: center; gap: 8px; padding: 5px 0; border-bottom: 1px dashed var(--hair) }
.baserow:last-child { border-bottom: 0 }
.bst { font-size: var(--fs-sm); padding: 2px 8px; border-radius: var(--r-capsule); border: 1px solid var(--hair) }
.bst.live { color: #0a7d33; border-color: rgba(10, 125, 51, .3); background: rgba(10, 125, 51, .08) }
.bst.off { color: #8a6a00; border-color: rgba(138, 106, 0, .3); background: rgba(184, 117, 0, .10) }
.bst.none { color: var(--muted, #7b7b82) }
@media (prefers-reduced-motion: reduce) { .mvhead { transition: none } }

.split { display: grid; grid-template-columns: 210px 1fr; gap: 14px; }
@media (max-width: 900px) { .split { grid-template-columns: 1fr; } }

.mlist { display: flex; flex-direction: column; gap: 3px; max-height: 340px; overflow: auto; }
.mitem {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px; border: 0; border-radius: var(--r-sm);
  background: transparent; color: var(--ink-2);
  font: inherit; text-align: left; cursor: pointer;
  transition: background 160ms var(--ease), color 160ms var(--ease), transform 120ms var(--ease);
}
.mitem:hover { background: var(--hover); }
.mitem.on { background: var(--accent-soft); color: var(--accent); }
.mitem:active { transform: scale(0.985); }
.mitem:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.tag.bad { color: var(--err-ink); }
.sqllog { max-height: 340px; overflow: auto; margin: 0; white-space: pre-wrap; word-break: break-word; }

@media (prefers-reduced-motion: reduce) {
  .mitem { transition-duration: 0.001ms; }
  .mitem:active { transform: none; }
}
</style>