<script setup lang="ts">
/**
 * 建模台：ODS → DWD 的最小闭环（初始化项目 → 生成 sources → 新建/编辑模型 → dbt run → 看日志）。
 *
 * 2026-12 整改（P1-02 / P2-07 / P2-12）：
 * - 未保存保护（P1-02）：关闭、取消、点遮罩、Esc、切换模型、新建/骨架替换当前模型、浏览器路由离开，
 *   全部先走 requestClose(reason)。dirty 时二选一「放弃更改 / 继续编辑」，取消后编辑器内容原样保留；
 *   保存失败不关闭；保存中关闭/切换前再确认一次，旧保存的结果只用 toast 通知，绝不覆盖新内容；
 *   保存期间继续编辑的字节算作新 dirty（基线是「点保存那一刻的文本」）。
 * - 删除入口（P2-07）：每个模型行都有可见的「更多」按钮（鼠标/触屏可直接点，键盘 Enter/Space 可开），
 *   菜单里两个大按钮「打开编辑」「删除模型…」；右键模型行仍保留同一菜单（增强，不是唯一入口）。
 * - SQL 编辑（P2-12）：共享 SqlEditor（轻量 textarea + 行号）外包 ModelingSqlEditor 提供自动换行/查找/缩进，
 *   不引入 CodeMirror/Monaco。
 *
 * 关闭守卫为什么不用 `@click.self`：v-sheet 会把 Escape 变成 overlay 的一次合成 click，
 * `@click.self` 分不清「按 Esc」和「在编辑区拖选文字、松手落在遮罩上」；这里用 isTrusted + pointerdown
 * 在遮罩自身来区分，两种来源最终都进入 requestClose('close')，不会绕过确认。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { announce } from '../lib/live'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import {
  api,
  fmtTime,
  type DbtBuild,
  type Job,
  type ModelInfo,
  type ModelingStatus,
  type MvBase,
  type MvDetail,
} from '../api'
import AppIcon from '../components/AppIcon.vue'
import ModelingSqlEditor from '../components/ModelingSqlEditor.vue'

type CloseReason = 'close' | 'switch' | 'new' | 'route'

/** 输入法确认候选的回车不是表单提交；isComposing 与 keyCode 229 都视为 IME。 */
function enterUnlessIme(e: Event, action: () => unknown) {
  const ke = e as KeyboardEvent
  if (ke.isComposing || ke.keyCode === 229) return
  ke.preventDefault()
  void action()
}

const BUILT_MSG = '构建只生成 / 更新 Doris 里的表或视图；dbt run 成功 ≠ 调度或发布完成'

const pageEl = ref<HTMLElement | null>(null)
const overlayEl = ref<HTMLElement | null>(null)
const editorRef = ref<{ focus: () => void; openFind: () => void } | null>(null)
const menuEl = ref<HTMLElement | null>(null)
const mainNewInput = ref<HTMLInputElement | null>(null)
const newInDialogInput = ref<HTMLInputElement | null>(null)
const switchSelectRef = ref<HTMLSelectElement | null>(null)

/* ---------------- 状态：项目 / 模型 / 构建 ---------------- */
const st = ref<ModelingStatus | null>(null)
const models = ref<ModelInfo[]>([])
const jobs = ref<Job[]>([])
const build = ref<DbtBuild | null>(null)
const builds = ref<DbtBuild[]>([])
const mvDetail = ref<MvDetail[]>([])
const mvOpen = ref('')
const src = ref<{ path: string; exists: boolean; content: string } | null>(null)
const srcList = ref<{ name: string; label: string }[]>([])
const srcTable = ref('')
const srcDb = ref('')
const jobId = ref<number | null>(null)
const jobIdDirty = ref(false)
const newName = ref('')
const busy = ref('')
const buildStarting = ref(false)
const loadingMv = ref(false)
const err = ref('')
const note = ref('')
const modelsErr = ref('')

/* ---------------- 状态：编辑器 + 关闭守卫 ---------------- */
const editOpen = ref(false)
const cur = ref('')
const sql = ref('')
/** 最近一次「已保存/刚打开」的文本基线；dirty = 当前文本 !== 基线 */
const savedSnapshot = ref('')
const editErr = ref('')
const saving = ref(false)
/** 当前保存请求的快照（用于保存中再次关闭/切换时的说明） */
const pendingSave = ref<{ name: string; text: string } | null>(null)
const loadingModel = ref(false)
const loadingName = ref('')
const showNewInDialog = ref(false)
const newInName = ref('')
const newInDialogErr = ref('')
const creating = ref(false)

const dirty = computed(() => editOpen.value && sql.value !== savedSnapshot.value)
const ready = computed(() => !!st.value?.ready)
const running = computed(() => build.value?.status === 'RUNNING')

/**
 * 会话令牌：每次打开/关闭编辑器都会 +1。
 * 异步操作（保存、加载模型、确认框回调、新建、删除）在 await 前后比对令牌，
 * 过期的结果只做通知，绝不写回当前编辑器状态。
 */
let session = 0
/** 关闭确认进行中：防止连点 × / 连按 Esc / 点遮罩叠出第二个确认框 */
let asking = false
/** 真实的鼠标/触摸按下是否发生在遮罩自身（用于过滤「拖选文字在遮罩上松手」的 click） */
let overlayPressed = false
let unmounted = false
let loadToken = 0
let timer = 0
let pollSeq = 0

const statusTxt = computed(() => {
  if (st.value?.running) return 'RUNNING'
  if (!st.value?.project_ready) return 'INIT'
  return 'READY'
})
const statusCls = computed(() => (statusTxt.value === 'RUNNING' ? 'run' : statusTxt.value === 'INIT' ? 'init' : 'ok'))

/* ---------------- 小工具 ---------------- */
function fmtBytes(n: number): string {
  if (!Number.isFinite(n)) return ''
  if (n < 1024) return `${n} B`
  return `${(n / 1024).toFixed(1)} KB`
}

/** 与后端 model_name_ok 同规则：字母/数字/下划线，不以 _ 开头，≤64 字符 */
function nameProblem(raw: string): string {
  const n = raw.trim()
  if (!n) return '先填模型名（字母、数字、下划线）'
  if (n.length > 64) return `模型名最多 64 个字符，现在 ${n.length} 个`
  if (n.startsWith('_')) return '模型名不能以下划线 _ 开头'
  if (!/^[A-Za-z0-9_]+$/.test(n)) return '模型名只能用字母、数字、下划线（不能有中文、空格、横线或点）'
  return ''
}

/** 从 sources.yml 的 `- name: xxx` / `table: yyy` 里粗提表名，给下拉用（只是文本解析，不解析 YAML AST） */
function parseSources(yml: string): { name: string; label: string }[] {
  const out: { name: string; label: string }[] = []
  const seen = new Set<string>()
  let name = ''
  for (const line of yml.split('\n')) {
    const m = /^\s*-\s*name:\s*([A-Za-z0-9_]+)\s*$/.exec(line)
    if (m) {
      name = m[1]
      if (!seen.has(name)) {
        seen.add(name)
        out.push({ name, label: name })
      }
    }
    const t = /^\s*table:\s*([A-Za-z0-9_]+)\s*$/.exec(line)
    if (t && name) {
      const item = out.find(x => x.name === name)
      if (item) item.label = `${name} · ${t[1]}`
    }
  }
  return out
}

function modelRunning(m: ModelInfo): boolean {
  return isModelInBuild(build.value, m.name)
}

/** 这次 dbt 执行是否可能读写到该模型：RUNNING 且不是 debug；空 select = 全部；否则按 token 比较（去 db/schema/路径前缀） */
function isModelInBuild(b: DbtBuild | null, name: string): boolean {
  if (!b || b.status !== 'RUNNING' || b.cmd === 'debug') return false
  const sel = (b.select || '').trim()
  if (!sel) return true
  return sel.split(/[\s,]+/).some(tok => {
    const t = tok.replace(/^.*[./]/, '')
    return t === name
  })
}

function findModelButton(name: string): HTMLElement | null {
  if (!pageEl.value) return null
  const all = pageEl.value.querySelectorAll<HTMLElement>('.mitem[data-model]')
  for (const el of Array.from(all)) if (el.dataset.model === name) return el
  return null
}

function moreButton(name: string): HTMLButtonElement | null {
  if (!pageEl.value) return null
  const all = pageEl.value.querySelectorAll<HTMLButtonElement>('.more-btn[data-more]')
  for (const el of Array.from(all)) if (el.dataset.more === name) return el
  return null
}

function focusModelRow(name: string) {
  nextTick(() => {
    if (unmounted || editOpen.value) return
    // 用户若已在关闭后的同一帧把焦点主动移到别处（例如另一个「更多」按钮），不要抢回焦点。
    const ae = document.activeElement
    if (ae && ae !== document.body && document.contains(ae)) return
    const target = findModelButton(name) ?? moreButton(name) ?? mainNewInput.value
    target?.focus({ preventScroll: true })
  })
}

/** 确认框取消后把焦点放回原处（通常仍留在编辑器的查找框/编辑器里） */
function restoreEditorFocus(prev: Element | null) {
  nextTick(() => {
    requestAnimationFrame(() => {
      if (unmounted || !editOpen.value) return
      // 只有原焦点是弹层里仍然存在的控件才还给它；如果是 body（例如点遮罩）或已被卸载的确认框按钮，
      // 必须把焦点放回编辑器，否则取消后 Esc / Tab 没有落点。
      if (prev && prev !== document.body && prev instanceof HTMLElement && prev.isConnected) {
        prev.focus({ preventScroll: true })
        return
      }
      editorRef.value?.focus()
    })
  })
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (saving.value || dirty.value) {
    e.preventDefault()
    e.returnValue = ''
    return ''
  }
  return undefined
}

/* ---------------- 数据加载 ---------------- */
async function refresh() {
  try {
    const [s, ms, bs] = await Promise.all([
      api.modeling.status(),
      api.modeling.models(),
      api.modeling.sources().catch(() => null),
    ])
    st.value = s
    models.value = ms
    if (bs) {
      src.value = bs
      srcList.value = parseSources(bs.content)
    }
    if (s.running) {
      if (!build.value || build.value.id !== s.running.id || build.value.status !== 'SUCCESS' || s.running.status === 'RUNNING') {
        build.value = s.running
      }
      if (s.running.status === 'RUNNING' && !timer) poll(s.running.id)
    }
    err.value = ''
  } catch (e: any) {
    err.value = e?.message || '刷新建模台状态失败'
  }
}

async function loadJobs() {
  try {
    const r: any = await api.jobs.list()
    jobs.value = Array.isArray(r) ? r : r?.jobs || r?.items || []
    if (!jobIdDirty.value && jobId.value == null && jobs.value.length) jobId.value = jobs.value[0].id
  } catch {
    /* 没同步任务也不挡建模；生成 sources 时可手动填库名 */
  }
}

/**
 * 打开一个模型到编辑器。
 * 只在编辑器未打开（或调用方已 requestClose）时调用；令牌只应用最后一次请求。
 */
async function loadModel(name: string) {
  const token = ++loadToken
  modelsErr.value = ''
  loadingModel.value = true
  loadingName.value = name
  try {
    const r = await api.modeling.model(name)
    if (token !== loadToken || unmounted) return
    session++
    asking = false
    pendingSave.value = null
    saving.value = false
    editErr.value = ''
    cur.value = name
    sql.value = r.sql
    savedSnapshot.value = r.sql
    overlayPressed = false
    showNewInDialog.value = false
    newInName.value = ''
    newInDialogErr.value = ''
    err.value = ''
    editOpen.value = true
    loadingModel.value = false
    loadingName.value = ''
    announce(`已打开模型 ${name}，${r.sql.split('\n').length} 行 SQL，可编辑`)
    // 焦点移进编辑器（v-sheet 的 rAF 会先落到第一个可聚焦控件；我们在它之后再落一次）。
    // 只有焦点在弹层里，Esc 才会走到 v-sheet 的 keydown → 合成点击遮罩 → 统一关闭守卫。
    nextTick(() => {
      requestAnimationFrame(() => {
        if (unmounted || token !== loadToken || !editOpen.value) return
        editorRef.value?.focus()
      })
    })
  } catch (e: any) {
    if (token !== loadToken || unmounted) return
    loadingModel.value = false
    loadingName.value = ''
    const msg = `打开模型 ${name} 失败：${e?.message || e}`
    if (editOpen.value) editErr.value = msg
    else modelsErr.value = msg
    toastError(e, `打开模型 ${name} 失败`)
    announce(msg)
  }
}

/**
 * 统一关闭/切换守卫。
 * - saving：再确认一次「仍要关闭」；确认后立即关闭并让旧保存结果只走 toast（不写回新上下文）
 * - dirty：确认「放弃更改 / 继续编辑」；取消 → 焦点回编辑器，内容原样
 * - clean：switch/new 直接关；close 关闭并把焦点还给原模型行；route 交给路由
 * 返回 true 表示可以继续（已关闭或本来就干净），false 表示用户取消或仍在等待。
 */
async function requestClose(reason: CloseReason = 'close', target?: string): Promise<boolean> {
  if (!editOpen.value && !saving.value) return true
  if (asking) return false
  const sid = session
  const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const modelName = cur.value
  const targetName = reason === 'switch' && target && target !== modelName ? target : ''
  asking = true
  try {
    if (saving.value) {
      const okSave = await confirmDialog({
        title: '保存还没结束，仍要关闭吗？',
        message:
          '保存请求已经发出，还在等服务端结果。现在关闭，这次保存的结果只会用提示条告诉你，不再显示在编辑器里；保存期间新输入的内容不会被保存。',
        detail: `模型 ${pendingSave.value?.name || modelName}`,
        confirmText: '仍然关闭',
        cancelText: '继续等待',
        danger: true,
      })
      if (unmounted || sid !== session) return !editOpen.value
      if (!okSave) {
        restoreEditorFocus(prev)
        return false
      }
      closeEditorNow(reason === 'close')
      return true
    }

    if (dirty.value) {
      const ok = await confirmDialog({
        title: '放弃未保存的修改？',
        message:
          reason === 'route'
            ? '当前模型有还没保存的修改。离开这个页面后，这些修改会丢失。'
            : targetName
              ? '当前模型有还没保存的修改。切换到另一个模型后，这些修改会丢失。'
              : '当前模型有还没保存的修改。关闭或切换后，这些修改会丢失。',
        detail: `模型 ${modelName}.sql${targetName ? ` → ${targetName}.sql` : ''} · 已修改，未保存`,
        confirmText: '放弃更改',
        cancelText: '继续编辑',
        danger: true,
      })
      if (unmounted || sid !== session) return !editOpen.value
      if (!ok) {
        restoreEditorFocus(prev)
        return false
      }
      closeEditorNow(reason === 'close')
      return true
    }

    // 干净状态
    if (reason === 'route') return true
    // switch / new：先关旧上下文再加载/新建，避免加载期间的输入被随后到达的响应覆盖
    closeEditorNow(reason === 'close')
    return true
  } finally {
    asking = false
  }
}

/** 立即关闭并递增会话令牌，让所有在途的保存/加载/确认回调过期。 */
function closeEditorNow(refocus: boolean) {
  const name = cur.value
  session++
  asking = false
  pendingSave.value = null
  saving.value = false
  editErr.value = ''
  editOpen.value = false
  loadingModel.value = false
  loadingName.value = ''
  showNewInDialog.value = false
  newInDialogErr.value = ''
  cur.value = ''
  sql.value = ''
  savedSnapshot.value = ''
  overlayPressed = false
  if (name) announce(`已关闭模型 ${name} 的编辑器`)
  if (refocus && name) focusModelRow(name)
}

/* ---------------- 保存 ---------------- */
async function save(): Promise<boolean> {
  if (saving.value) {
    toast('正在保存，请稍候', 'info')
    return false
  }
  const name = cur.value
  if (!name || !editOpen.value) return false
  const sid = session
  const text = sql.value
  editErr.value = ''
  saving.value = true
  pendingSave.value = { name, text }
  try {
    await api.modeling.saveModel(name, text)
    if (sid !== session) {
      toast(`模型 ${name} 已在后台保存`, 'success')
      return true
    }
    // 基线是「点保存那一刻的文本」：保存期间继续输入的内容仍算未保存
    savedSnapshot.value = text
    if (sql.value !== text) {
      note.value = `已保存模型 ${name}.sql（${text.length} 字符）。保存期间你又改了内容，那些新修改还没保存。`
      toast('已保存点保存时的版本；保存期间的新修改还没保存', 'info')
    } else {
      note.value = `已保存模型 ${name}.sql（${text.length} 字符）；dbt 模型文件，不是 Doris 表`
      toast(`已保存模型 ${name}`, 'success')
    }
    return true
  } catch (e: any) {
    const msg = `保存模型 ${name} 失败：${e?.message || e}`
    if (sid === session) {
      editErr.value = msg
      note.value = msg
      toastError(e, `保存模型 ${name} 失败`)
    } else {
      toastError(e, `模型 ${name} 保存失败`)
    }
    return false
  } finally {
    if (sid === session) {
      saving.value = false
      pendingSave.value = null
      // 「保存」按钮在保存期间被禁用，Chrome 会把焦点丢到 body；此时 Esc 到不了遮罩上的 v-sheet / onEditKey。
      // 若用户没有把焦点移到 toast、确认框等别处（焦点仍在 body），保存结束后把焦点放回编辑器。
      await nextTick()
      if (editOpen.value && sid === session) {
        const ae = document.activeElement
        if (!ae || ae === document.body) editorRef.value?.focus()
      }
    }
  }
}

// 用户重新编辑时清掉旧的保存错误提示（错误文字本身不参与 dirty 计算）
watch(sql, () => {
  if (editErr.value && editOpen.value && !saving.value) editErr.value = ''
})

/* ---------------- 构建 ---------------- */
function stopPoll() {
  clearTimeout(timer)
  timer = 0
  pollSeq++
}

async function runBuild(cmd: string, select = ''): Promise<boolean> {
  if (buildStarting.value) return false
  buildStarting.value = true
  try {
    const b = await api.modeling.run({ cmd, select })
    build.value = b
    note.value = `已开始 dbt ${b.cmd}${b.select ? `（${b.select}）` : ''}，日志在页面下方实时刷新…`
    if (b.status === 'RUNNING') poll(b.id)
    return true
  } catch (e: any) {
    const msg = `启动 dbt ${cmd} 失败：${e?.message || e}`
    if (editOpen.value) editErr.value = msg
    else err.value = msg
    toastError(e, `启动 dbt ${cmd} 失败`)
    return false
  } finally {
    buildStarting.value = false
  }
}

/** 在编辑器里点「构建这个模型」/ Ctrl+Enter：先保存（若 dirty 且未保存中），再只构建当前模型 */
async function buildCurrent() {
  if (saving.value) {
    toast('正在保存，请稍候再构建', 'info')
    return
  }
  const sid = session
  if (dirty.value) {
    const ok = await save()
    if (!ok || sid !== session) return
    if (dirty.value) {
      toast('保存期间又有新修改，本次没有构建；请再次点「保存并构建」', 'info')
      return
    }
  }
  if (unmounted || sid !== session || !editOpen.value) return
  const name = cur.value
  if (!name) return
  if (running.value) {
    toast('已有 dbt 任务在执行，等它结束再构建', 'info')
    return
  }
  const ok = await runBuild('run', name)
  if (ok && sid === session) note.value = `已开始构建模型 ${name}，结果会用提示条通知，日志在页面下方`
}

function poll(id: number, attempt = 0) {
  clearTimeout(timer)
  const seq = ++pollSeq
  timer = window.setTimeout(async () => {
    timer = 0
    if (seq !== pollSeq || unmounted) return
    try {
      const b = await api.modeling.build(id)
      if (seq !== pollSeq || unmounted) return
      build.value = b
      if (b.status === 'RUNNING') {
        poll(id)
        return
      }
      const started = Date.parse(b.started_at || '')
      const finished = Date.parse(b.finished_at || '')
      const secs = Number.isFinite(started) && Number.isFinite(finished) && finished > started ? (finished - started) / 1000 : 0
      const log = (b.log || '').trim()
      let tail = ''
      if (log) {
        const lines = log.split('\n')
        tail = lines[lines.length - 1].trim()
        if (tail.length > 140) tail = '…' + tail.slice(-140)
      }
      const label = `dbt ${b.cmd}${b.select ? `（${b.select}）` : ''}`
      const took = secs ? `，用时 ${secs.toFixed(1)} 秒` : ''
      if (b.status === 'SUCCESS') {
        const msg = `${label} 完成${took}`
        note.value = msg + (tail ? `：${tail}` : '')
        toast(msg, 'success')
      } else {
        const reason = tail || '请查看页面下方的 dbt 日志'
        const msg = `${label} 失败${took}：${reason}`
        note.value = msg
        err.value = msg
        if (editOpen.value) editErr.value = `${label} 失败：${reason}`
        toastError(new Error(reason), `dbt ${b.cmd} 失败${took}`)
      }
      // 刷新构建列表、模型与物化视图状态（失败了不影响主提示）
      const [bs, ms, mv] = await Promise.all([
        api.modeling.builds().catch(() => null),
        api.modeling.models().catch(() => null),
        api.mv.base().then(r => r.views).catch(() => null),
      ])
      if (unmounted) return
      if (bs) builds.value = bs
      if (ms) models.value = ms
      if (mv) mvDetail.value = mv
    } catch (e: any) {
      if (seq !== pollSeq || unmounted) return
      if (attempt < 8) {
        note.value = `读取 dbt 执行状态失败：${e?.message || e}，稍后重试…`
        poll(id, attempt + 1)
      } else {
        note.value = `读取 dbt 执行状态失败：${e?.message || e}；已停止自动刷新，请稍后手动刷新页面`
      }
    }
  }, 1500)
}

/* ---------------- 新建 / 骨架 ---------------- */
async function doCreate(raw: string, source: 'main' | 'dialog') {
  if (creating.value) return
  const name = raw.trim()
  creating.value = true
  if (source === 'dialog') newInDialogErr.value = ''
  try {
    const m = await api.modeling.createModel({ name })
    newName.value = ''
    modelsErr.value = ''
    note.value = `已新建模型 ${m.name}.sql，正在打开…`
    toast(`已新建模型 ${m.name}`, 'success')
    await refresh()
    if (unmounted) return
    await loadModel(m.name)
  } catch (e: any) {
    const msg = `新建模型 ${name} 失败：${e?.message || e}`
    // 名称类错误可以直接改；失败时把名字放回主输入框（内联表单一关就看不到它了）
    newName.value = name
    modelsErr.value = msg
    if (source === 'dialog' && editOpen.value) newInDialogErr.value = msg
    toastError(e, `新建模型 ${name} 失败`)
  } finally {
    creating.value = false
  }
}

/** 主区的「新建」 */
async function createModel() {
  if (creating.value) return
  const prob = nameProblem(newName.value)
  if (prob) {
    modelsErr.value = prob
    toast(prob, 'warning')
    mainNewInput.value?.focus()
    return
  }
  if (editOpen.value || saving.value) {
    const ok = await requestClose('new')
    if (!ok || unmounted) return
  }
  if (models.value.some(m => m.name === newName.value.trim())) {
    const msg = `模型 ${newName.value.trim()} 已经存在`
    modelsErr.value = msg
    toast(msg, 'warning')
    mainNewInput.value?.focus()
    return
  }
  await doCreate(newName.value, 'main')
}

/** 弹层头部的「创建并打开」（先过当前模型的 dirty/saving 守卫） */
async function createFromDialog() {
  if (creating.value) return
  const raw = newInName.value.trim()
  const prob = nameProblem(raw)
  if (prob) {
    newInDialogErr.value = prob
    nextTick(() => newInDialogInput.value?.focus())
    return
  }
  if (models.value.some(m => m.name === raw)) {
    newInDialogErr.value = `模型 ${raw} 已经存在`
    nextTick(() => newInDialogInput.value?.focus())
    return
  }
  if (saving.value) {
    newInDialogErr.value = '保存还没结束，等它完成或先关闭当前模型再新建'
    return
  }
  if (dirty.value) {
    const ok = await requestClose('new')
    if (!ok || unmounted) return
  }
  if (unmounted) return
  await doCreate(raw, 'dialog')
}

function toggleNewInDialog() {
  showNewInDialog.value = !showNewInDialog.value
  newInDialogErr.value = ''
  if (showNewInDialog.value) {
    newInName.value = ''
    nextTick(() => newInDialogInput.value?.focus())
  } else {
    nextTick(() => switchSelectRef.value?.focus())
  }
}

function closeNewInDialog() {
  showNewInDialog.value = false
  newInDialogErr.value = ''
  nextTick(() => switchSelectRef.value?.focus())
}

/** 弹层头部的模型切换下拉：和点列表一样先守卫，取消后下拉显示仍停在当前模型（:value=cur） */
async function onSwitchSelect(e: Event) {
  const sel = e.target as HTMLSelectElement
  const name = sel.value
  if (!name || name === cur.value) return
  const wasOpen = editOpen.value || saving.value
  if (wasOpen) {
    const ok = await requestClose('switch', name)
    if (!ok || unmounted) {
      // 受控 :value 未变，Vue 不会自动重渲染；手动把 DOM 拨回当前模型
      if (switchSelectRef.value) switchSelectRef.value.value = cur.value
      return
    }
  }
  await loadModel(name)
}

/** 生成 dbt sources：job_id 给定时表清单和库名都从同步任务里取 */
async function genSources(opts: { silent?: boolean } = {}) {
  if (busy.value) return
  busy.value = 'sources'
  err.value = ''
  try {
    const j = jobId.value != null ? jobs.value.find(x => x.id === jobId.value) : null
    const r = await api.modeling.genSources({
      job_id: j?.id,
      tables: j ? undefined : srcTable.value.split(/[\s,]+/).map(s => s.trim()).filter(Boolean),
      database: j ? undefined : srcDb.value.trim() || undefined,
    })
    src.value = r
    srcList.value = parseSources(r.content)
    note.value = `sources.yml 已${r.exists ? '更新' : '生成'}：${r.path}`
    await refresh()
    if (!opts.silent) toast(`sources.yml 已${r.exists ? '更新' : '生成'}`, 'success')
  } catch (e: any) {
    const msg = `生成 sources.yml 失败：${e?.message || e}`
    // 自动尝试（silent）失败不能变成整页红色错误条：只有用户主动点「生成 sources」才展示原因。
    if (!opts.silent) {
      err.value = msg
      toastError(e, '生成 sources.yml 失败')
    }
  } finally {
    busy.value = ''
  }
}

/** 从 ODS 表生成 select 列骨架；有未保存内容时和新建一样先守卫 */
async function scaffold() {
  if (creating.value) return
  const table = srcTable.value.trim()
  if (!table) {
    toast('先选一张表，或填 库.表 再生成骨架', 'warning')
    return
  }
  if (editOpen.value || saving.value) {
    const ok = await requestClose('new')
    if (!ok || unmounted) return
  }
  if (unmounted) return
  creating.value = true
  try {
    const r = await api.modeling.scaffold({
      table,
      name: newName.value.trim() || undefined,
      database: srcDb.value.trim() || undefined,
    })
    srcTable.value = ''
    modelsErr.value = ''
    note.value = `已生成骨架模型 ${r.name}.sql，正在打开…`
    toast(`已生成骨架模型 ${r.name}`, 'success')
    await refresh()
    if (unmounted) return
    await loadModel(r.name)
  } catch (e: any) {
    modelsErr.value = `生成模型骨架失败：${e?.message || e}`
    toastError(e, '生成模型骨架失败')
  } finally {
    creating.value = false
  }
}

/** 初始化 dbt 项目骨架 + 按 Doris 连接写 profiles.yml */
async function projectInit() {
  if (busy.value) return
  busy.value = 'init'
  err.value = ''
  try {
    const s = await api.modeling.init({})
    st.value = s
    note.value = 'dbt 项目骨架已就绪，profiles.yml 已按 Doris 连接生成'
    toast('dbt 项目已初始化', 'success')
    await refresh()
  } catch (e: any) {
    err.value = e?.message || '初始化 dbt 项目失败'
    toastError(e, '初始化 dbt 项目失败')
  } finally {
    busy.value = ''
  }
}

function onJobPick() {
  jobIdDirty.value = true
  srcTable.value = ''
}

/* ---------------- 模型列表：打开 / 更多菜单 / 删除 ---------------- */
const menuFor = ref('')
const menuPos = ref({ top: -9999, left: -9999 })
const removing = ref('')

function menuItems(): HTMLButtonElement[] {
  if (!menuEl.value) return []
  return Array.from(menuEl.value.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
}

function closeMenu() {
  menuFor.value = ''
}

function openMenu(m: ModelInfo, opts: { focus?: 'first' | 'last'; at?: { x: number; y: number } } = {}) {
  const btn = moreButton(m.name)
  const rect = btn?.getBoundingClientRect()
  const anchor = opts.at ?? (rect ? { x: rect.right, y: rect.bottom } : { x: 24, y: 24 })
  menuPos.value = { top: -9999, left: -9999 }
  menuFor.value = m.name
  nextTick(() => {
    if (menuFor.value !== m.name) return
    const el = menuEl.value
    if (!el) return
    const w = el.offsetWidth || 260
    const h = el.offsetHeight || 210
    let left = opts.at ? anchor.x : anchor.x - w
    let top = anchor.y + 4
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8))
    if (top + h > window.innerHeight - 8) top = Math.max(8, anchor.y - h - 4)
    menuPos.value = { top, left }
    if (unmounted) return
    const items = menuItems()
    if (opts.focus === 'last') (items[items.length - 1] ?? el).focus({ preventScroll: true })
    else (items[0] ?? el).focus({ preventScroll: true })
    // Esc / Tab 关菜单后回到触发它的控件；右键打开则回到被右键的模型行（menuOpenedByContext）。
    menuReturnModel = m.name
  })
}

/** Esc / Tab 关菜单后焦点回到触发它的「更多」按钮；右键打开则回到被右键的模型行 */
let menuReturnModel = ''
let menuOpenedByContext = false

function onMoreClick(m: ModelInfo) {
  if (menuFor.value === m.name) {
    closeMenu()
    moreButton(m.name)?.focus()
    return
  }
  menuOpenedByContext = false
  openMenu(m, { focus: 'first' })
}

function onMoreKeydown(e: KeyboardEvent, m: ModelInfo) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    menuOpenedByContext = false
    openMenu(m, { focus: e.key === 'ArrowDown' ? 'first' : 'last' })
  }
}

function onRowContext(e: MouseEvent, m: ModelInfo) {
  e.preventDefault()
  menuOpenedByContext = true
  openMenu(m, { focus: 'first', at: { x: e.clientX, y: e.clientY } })
}

function returnFocusFromMenu() {
  const name = menuReturnModel
  if (!name) return
  nextTick(() => {
    if (unmounted || editOpen.value || asking) return
    if (menuOpenedByContext) {
      const target = findModelButton(name) ?? moreButton(name)
      target?.focus({ preventScroll: true })
    } else {
      moreButton(name)?.focus({ preventScroll: true })
    }
    menuOpenedByContext = false
  })
}

function onMenuKeydown(e: KeyboardEvent) {
  const items = menuItems()
  if (!items.length) return
  const idx = items.indexOf(document.activeElement as HTMLButtonElement)
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
    e.preventDefault()
    e.stopPropagation()
    let next = 0
    if (e.key === 'ArrowDown') next = (idx + 1 + items.length) % items.length
    else if (e.key === 'ArrowUp') next = (idx - 1 + items.length) % items.length
    else if (e.key === 'End') next = items.length - 1
    items[next].focus()
    return
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    closeMenu()
    returnFocusFromMenu()
    return
  }
  if (e.key === 'Tab') {
    // 菜单项 tabindex=-1；Tab 直接把焦点还给触发按钮，不让页面上其它控件被 Tab 顺序「跳过」得莫名其妙
    e.preventDefault()
    closeMenu()
    returnFocusFromMenu()
  }
}

function openFromMenu(name: string) {
  const m = models.value.find(x => x.name === name)
  if (!m) return
  closeMenu()
  menuOpenedByContext = false
  void pick(m)
}

function onDocPointerDown(e: PointerEvent) {
  if (!menuFor.value) return
  const t = e.target as Node | null
  if (t && menuEl.value?.contains(t)) return
  if (t instanceof Element && t.closest('[data-more]')) return
  closeMenu()
  menuOpenedByContext = false
}

function onDocKeydown(e: KeyboardEvent) {
  const inConfirm = !!document.querySelector('.sf-confirm')
  // 焦点在遮罩外（典型：点「保存」后按钮被禁用，Chrome 把焦点丢到 body）时按键到不了遮罩上的
  // @keydown / v-sheet；这里兜底弹层外的 Ctrl/⌘+S 与 Esc。焦点在弹层内时仍由 v-sheet / onEditKey 处理，不重复触发。
  if (editOpen.value && !inConfirm) {
    const t = e.target instanceof Node ? e.target : null
    const inOverlay = !!(t && overlayEl.value && overlayEl.value.contains(t))
    if (!inOverlay) {
      const mod = e.ctrlKey || e.metaKey
      if (mod && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S') && !e.defaultPrevented) {
        onEditKey(e)
        return
      }
    }
  }
  if (e.key !== 'Escape') return
  if (menuFor.value) {
    // 焦点在菜单内时菜单自己的 keydown 已处理（并 stopPropagation）；这里是兜底（比如焦点被鼠标点到别处）
    closeMenu()
    if (!menuOpenedByContext) returnFocusFromMenu()
    return
  }
  if (!editOpen.value || inConfirm) return
  const ae = document.activeElement
  const ov = overlayEl.value
  if (ae && ae !== document.body && ov && ov.contains(ae)) return
  if (showNewInDialog.value) {
    // 与新建行内输入框上的 Esc 行为一致：只收起新建行，不关编辑器
    closeNewInDialog()
    return
  }
  e.preventDefault()
  void requestClose('close')
}

function onDocScroll(e: Event) {
  if (!menuFor.value) return
  if (e.target instanceof Node && menuEl.value?.contains(e.target)) return
  closeMenu()
  menuOpenedByContext = false
}

/** 点击模型行：若已有打开/保存中的上下文，先走统一守卫；取消则原样留在当前编辑器 */
async function pick(m: ModelInfo) {
  const wasOpen = editOpen.value || saving.value
  if (wasOpen) {
    const ok = await requestClose('switch', m.name)
    if (!ok || unmounted) {
      focusModelRow(cur.value || m.name)
      return
    }
  }
  if (unmounted) return
  await loadModel(m.name)
}

/**
 * 删除模型：确认框说明「只删 dbt 文件、Doris 已构建对象保留、不可恢复」。
 * 成功 → 更新列表并把焦点放到下一行；取消 → 焦点回「更多」；失败 → 可见错误（行内 + toast + 编辑器内）。
 */
async function deleteFromMenu(name: string) {
  if (removing.value) {
    if (removing.value !== name) toast('正在删除另一个模型，请稍候', 'info')
    moreButton(removing.value)?.focus()
    return
  }
  closeMenu()
  menuOpenedByContext = false
  const m = models.value.find(x => x.name === name)
  if (!m) return
  const b = running.value ? build.value : null
  if (b && isModelInBuild(b, name)) {
    const msg = `模型 ${name} 正在参与 dbt ${b.cmd}（${b.select || '全部模型'}），等这次执行结束后再删除。`
    modelsErr.value = msg
    toast(msg, 'warning')
    nextTick(() => moreButton(name)?.focus())
    return
  }
  const idx = models.value.findIndex(x => x.name === name)
  const ok = await confirmDialog({
    title: `删除模型「${name}」？`,
    message:
      '将删除 dbt 的模型文件，并把它从建模台移除。Doris 中已经构建出的表或视图不会自动删除，仍会保留；模型文件删除后不可恢复。',
    detail: `models/${name}.sql · ${fmtBytes(m.bytes)}${m.materialized ? ` · ${m.materialized}` : ''}`,
    confirmText: '删除模型',
    cancelText: '取消',
    danger: true,
  })
  if (unmounted) return
  if (!ok) {
    nextTick(() => moreButton(name)?.focus({ preventScroll: true }))
    return
  }
  removing.value = name
  modelsErr.value = ''
  try {
    await api.modeling.removeModel(name)
    if (unmounted) return
    // 正常情况下删除时编辑器是关着的（菜单在弹层打开时不可达）；防御性地处理「删的正是当前模型」。
    if (cur.value === name) closeEditorNow(false)
    note.value = `已删除模型 ${name}.sql（Doris 里已构建的表/视图没有被改动）`
    toast(`已删除模型 ${name}`, 'success')
    await refresh()
    if (unmounted) return
    await nextTick()
    // 编辑器开着（删的是另一个模型）就别抢焦点
    if (unmounted || editOpen.value || asking) return
    const rows = Array.from(pageEl.value?.querySelectorAll<HTMLElement>('.mitem') ?? [])
    const target = rows[Math.min(Math.max(idx, 0), rows.length - 1)] ?? mainNewInput.value
    target?.focus({ preventScroll: true })
  } catch (e: any) {
    if (unmounted) return
    const raw = e?.message || String(e || '未知错误')
    const perm = /没有权限|权限|403/.test(raw)
    const msg = perm
      ? `无法删除模型 ${name}：需要管理员权限。${raw ? `（${raw}）` : ''}`
      : `删除模型 ${name} 失败：${raw}`
    modelsErr.value = msg
    if (editOpen.value && cur.value === name) editErr.value = msg
    toastError(e, `删除模型 ${name} 失败`)
    nextTick(() => moreButton(name)?.focus({ preventScroll: true }))
  } finally {
    if (removing.value === name) removing.value = ''
  }
}

/* ---------------- 物化视图 ---------------- */
async function loadMv(force = false) {
  if (loadingMv.value || (mvDetail.value.length && !force)) return
  loadingMv.value = true
  try {
    const r = await api.mv.base()
    mvDetail.value = r.views
  } catch {
    /* 旧的兼容接口不在也不影响建模台 */
  } finally {
    loadingMv.value = false
  }
}
function toggleMv(name: string) {
  mvOpen.value = mvOpen.value === name ? '' : name
}
function baseCls(b: MvBase) {
  if (b.job_id == null) return 'none'
  return b.enabled ? 'live' : 'off'
}
function baseTxt(b: MvBase) {
  if (b.job_id == null) return '尚未接入同步任务'
  return `${b.enabled ? '运行中' : '已暂停'} · 任务 #${b.job_id} · 最近一次 ${b.last_status || '无记录'} · ${fmtTime(b.last_at || '')}`
}

/* ---------------- 弹层内按键 / 遮罩点击 ---------------- */
function onEditKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault()
    if (e.repeat) return
    if (saving.value) {
      toast('正在保存，请稍候', 'info')
      return
    }
    if (dirty.value) void save()
    return
  }
}

function onOverlayPointerDown(e: PointerEvent) {
  // 只有按在遮罩自身（而不是弹层里）才算「点遮罩」的起点；拖选文字时按在 textarea 里 → false
  overlayPressed = e.target === e.currentTarget
}

/**
 * v-sheet 的 Escape 会执行 overlay.click()（isTrusted=false），用于关闭弹层。
 * 这里统一拦截：合成 click 直接走 requestClose('close')；真实的鼠标/触摸点击则要求按下也发生在遮罩上，
 * 避免在编辑器里拖选文本、松手落在遮罩上时被当成「点遮罩关闭」。
 */
function onOverlayClick(e: MouseEvent) {
  if (!editOpen.value) return
  if (e.target !== e.currentTarget) return
  if (e.isTrusted && !overlayPressed) {
    overlayPressed = false
    return
  }
  overlayPressed = false
  void requestClose('close')
}

function onOverlayPointerCancel() {
  overlayPressed = false
}

/* ---------------- 生命周期 / 路由守卫 ---------------- */
onMounted(async () => {
  window.addEventListener('beforeunload', onBeforeUnload)
  document.addEventListener('pointerdown', onDocPointerDown, true)
  window.addEventListener('keydown', onDocKeydown)
  window.addEventListener('scroll', onDocScroll, true)
  window.addEventListener('resize', onDocScroll)
  await refresh()
  if (unmounted) return
  void loadJobs()
  void loadMv()
})

onBeforeUnmount(() => {
  unmounted = true
  session++
  stopPoll()
  window.removeEventListener('beforeunload', onBeforeUnload)
  document.removeEventListener('pointerdown', onDocPointerDown, true)
  window.removeEventListener('keydown', onDocKeydown)
  window.removeEventListener('scroll', onDocScroll, true)
  window.removeEventListener('resize', onDocScroll)
})

onBeforeRouteLeave(async () => {
  if (unmounted) return true
  return await requestClose('route')
})
</script>

<template>
  <div ref="pageEl" class="col modeling-page">
    <!-- 1. 建模台状态 -->
    <section class="card">
      <div class="card-head">
        <div class="grow">
          <div class="card-title">dbt 建模台</div>
          <div class="card-sub">
            初始化 dbt 项目 → 从同步任务生成 <span class="mono">sources.yml</span> → 新建 / 编辑模型 →
            <span class="mono">dbt run</span> 生成 Doris 表或视图
          </div>
        </div>
        <div class="spacer" />
        <button
          v-if="st && !st.project_ready"
          type="button"
          class="btn btn-primary btn-sm"
          :disabled="busy === 'init'"
          @click="projectInit"
        >{{ busy === 'init' ? '初始化中…' : '初始化 dbt 项目' }}</button>
        <button type="button" class="btn btn-sm" :disabled="running || buildStarting" @click="runBuild('debug')">
          {{ running && build?.cmd === 'debug' ? 'debug 中…' : 'dbt debug' }}
        </button>
      </div>
      <div class="pills">
        <span class="pill" :class="statusCls">{{ statusTxt }}</span>
        <span class="pill">dbt 二进制：{{ st?.dbt_exists ? `就绪（${st.dbt}）` : '未找到' }}</span>
        <span class="pill">项目骨架：{{ st?.project_ready ? '已生成' : '未生成' }}</span>
        <span class="pill">profiles.yml：{{ st?.profiles ? '已生成' : '未生成' }}</span>
        <span class="pill">sources.yml：{{ st?.sources ? '已生成' : '未生成' }}</span>
        <span class="pill">模型文件：{{ st?.models?.length ?? 0 }} 个</span>
        <span v-if="st" class="pill mono">{{ st.project }}</span>
        <span v-if="st" class="pill mono">{{ st.dbt }}</span>
      </div>
      <div v-if="st && !ready" class="init-hint" role="note">
        <span class="small muted">
          点「初始化 dbt 项目」会在服务端生成 dbt 项目骨架，并按当前 Doris 连接写 <span class="mono">profiles.yml</span>。
        </span>
      </div>
      <div v-if="err" class="inline-err" role="alert">
        <AppIcon name="warning" :size="14" /><span>{{ err }}</span>
      </div>
      <div v-else-if="note" class="small muted note-line">{{ note }}</div>
    </section>

    <!-- 2. 生成 sources.yml -->
    <section class="card">
      <div class="card-head">
        <div class="grow">
          <div class="card-title">数据源 sources.yml</div>
          <div class="card-sub">从同步任务生成 sources.yml；或手动填表 / 库名。生成 sources 只写文件，不会构建任何模型。</div>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-sm" :disabled="busy === 'sources'" @click="genSources()">
          {{ busy === 'sources' ? '生成中…' : '生成 sources' }}
        </button>
      </div>
      <div class="row wrap src-row">
        <div class="field">
          <label class="field-label" for="modeling-src-job">同步任务</label>
          <select id="modeling-src-job" v-model.number="jobId" class="select" @change="onJobPick">
            <option :value="null">不选，手动填表 / 库名</option>
            <option v-for="j in jobs" :key="j.id" :value="j.id">#{{ j.id }} {{ j.name || '未命名任务' }}</option>
          </select>
        </div>
        <div class="field grow">
          <label class="field-label" for="modeling-src-table">表名（可多张，逗号/空格分隔）</label>
          <input
            id="modeling-src-table"
            v-model="srcTable"
            class="input"
            :disabled="jobId != null"
            list="modeling-src-tables"
            placeholder="不选任务时填写，如 dwd_order, dwd_user"
            autocomplete="off"
            spellcheck="false"
            @keyup.enter="enterUnlessIme($event, genSources)"
          />
          <datalist id="modeling-src-tables">
            <option v-for="t in srcList" :key="t.name" :value="t.name">{{ t.label }}</option>
          </datalist>
        </div>
        <div class="field">
          <label class="field-label" for="modeling-src-db">库名（可空）</label>
          <input
            id="modeling-src-db"
            v-model="srcDb"
            class="input"
            :disabled="jobId != null"
            placeholder="默认当前 Doris 库"
            autocomplete="off"
            spellcheck="false"
            @keyup.enter="enterUnlessIme($event, genSources)"
          />
        </div>
        <button type="button" class="btn" :disabled="creating || !srcTable.trim()" @click="scaffold">
          {{ creating ? '处理中…' : '生成骨架模型' }}
        </button>
      </div>
      <div v-if="srcList.length" class="srclist" aria-label="sources.yml 里的表">
        <button
          v-for="t in srcList"
          :key="t.name"
          type="button"
          class="srcpill"
          :class="{ on: srcTable === t.name }"
          :aria-pressed="srcTable === t.name"
          :title="`把 ${t.name} 填进表名（生成骨架时用）`"
          @click="srcTable = t.name"
        >{{ t.label }}</button>
      </div>
      <p v-if="src?.exists && src.path" class="small muted src-path">
        sources.yml 路径：<span class="mono">{{ src.path }}</span>
      </p>
    </section>

    <!-- 3. 模型列表（打开 / 更多菜单 / 删除） -->
    <section class="card">
      <div class="card-head">
        <div class="grow">
          <div class="card-title">模型</div>
          <div class="card-sub">
            点模型名打开编辑器改 SQL → 保存 → 构建。每行右侧的「更多」里可以删除模型（右键模型行也能打开同一菜单）。
          </div>
        </div>
        <div class="spacer" />
        <div class="model-tools">
          <input
            ref="mainNewInput"
            v-model="newName"
            class="input new-name-input"
            aria-label="新模型名"
            placeholder="例如 dwd_order"
            title="新模型名，如 dwd_order"
            autocomplete="off"
            spellcheck="false"
            @keyup.enter="enterUnlessIme($event, createModel)"
          />
          <button type="button" class="btn btn-ghost" :disabled="creating || !newName.trim()" @click="createModel">
            {{ creating ? '创建中…' : '新建' }}
          </button>
          <button type="button" class="btn btn-primary" :disabled="running || buildStarting" @click="runBuild('run')">
            {{ running && build?.cmd === 'run' ? '构建中…' : '构建全部' }}
          </button>
          <button type="button" class="btn" :disabled="running || buildStarting" @click="runBuild('test')">
            {{ running && build?.cmd === 'test' ? '测试中…' : 'dbt test' }}
          </button>
        </div>
      </div>

      <div v-if="modelsErr" class="inline-err" role="alert">
        <AppIcon name="warning" :size="14" /><span>{{ modelsErr }}</span>
      </div>

      <div class="mlist" :aria-busy="loadingModel ? 'true' : undefined" aria-label="模型列表">
        <div v-if="loadingModel" class="small muted loading-row" role="status">
          <span class="spinner" aria-hidden="true" />正在读取 {{ loadingName }}.sql…
        </div>
        <div
          v-for="m in models"
          :key="m.name"
          class="mrow"
          :class="{ on: cur === m.name && editOpen }"
          @contextmenu="onRowContext($event, m)"
        >
          <button
            type="button"
            class="mitem"
            :data-model="m.name"
            :title="`${m.name} · ${fmtBytes(m.bytes)} · 修改于 ${m.modified}${m.materialized ? ` · ${m.materialized}` : ''} · 点击打开编辑`"
            :aria-label="`打开模型 ${m.name} 编辑`"
            @click="pick(m)"
          >
            <span class="mono mname">{{ m.name }}</span>
            <span v-if="m.materialized" class="tag">{{ m.materialized }}</span>
            <span v-if="modelRunning(m)" class="tag run">构建中</span>
            <span class="msize">{{ fmtBytes(m.bytes) }}</span>
          </button>
          <button
            type="button"
            class="more-btn"
            :data-more="m.name"
            :aria-label="`模型 ${m.name} 的更多操作（含删除）`"
            :title="`模型 ${m.name} 的更多操作（含删除）`"
            aria-haspopup="menu"
            :aria-expanded="menuFor === m.name"
            :aria-controls="menuFor === m.name ? 'modeling-row-menu' : undefined"
            :disabled="removing === m.name"
            @click="onMoreClick(m)"
            @keydown="onMoreKeydown($event, m)"
          >
            <AppIcon name="more" :size="15" /><span class="more-txt">{{ removing === m.name ? '删除中…' : '更多' }}</span>
          </button>
        </div>
        <div v-if="!models.length && !loadingModel" class="small muted empty-row">
          还没有模型文件。右上角填名字点「新建」，或选一张表点「生成骨架模型」。
        </div>
      </div>
    </section>

    <!-- 4. 物化视图依赖（只读） -->
    <section class="card">
      <div class="card-head">
        <div class="grow">
          <div class="card-title">物化视图依赖</div>
          <div class="card-sub">每个物化视图依赖的基础表（只读）。删除模型不会自动改动这里的任务或 Doris 里的对象。</div>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-sm btn-ghost" :disabled="loadingMv" @click="loadMv(true)">
          {{ loadingMv ? '读取中…' : '刷新' }}
        </button>
      </div>
      <div v-if="mvDetail.length" class="mv">
        <div v-for="mv in mvDetail" :key="mv.name" class="mvbody">
          <button
            type="button"
            class="mvhead"
            :aria-expanded="mvOpen === mv.name"
            :aria-controls="`modeling-mv-${mv.name}`"
            @click="toggleMv(mv.name)"
          >
            <span class="mono grow">{{ mv.name }}</span>
            <span class="tag">调度 {{ mv.schedule }}</span>
            <span class="small muted">{{ mv.bases.length }} 张基础表</span>
            <AppIcon :name="mvOpen === mv.name ? 'chevron-down' : 'chevron-right'" :size="16" />
          </button>
          <ul v-if="mvOpen === mv.name" :id="`modeling-mv-${mv.name}`" class="baselist">
            <li v-for="b in mv.bases" :key="`${mv.name}-${b.table}`" class="baserow">
              <span class="mono">{{ b.table }}</span>
              <span class="tag" :class="baseCls(b)">{{ baseCls(b) === 'none' ? '未接入' : baseCls(b) === 'live' ? '启用' : '暂停' }}</span>
              <span class="small muted">{{ baseTxt(b) }}</span>
            </li>
          </ul>
        </div>
      </div>
      <div v-else class="small muted">
        {{ loadingMv ? '正在读取物化视图依赖…' : '暂无物化视图数据（或当前环境未启用物化视图）' }}
      </div>
    </section>

    <!-- 5. dbt 构建日志 -->
    <section class="card">
      <div class="card-head">
        <div class="grow">
          <div class="card-title">dbt 构建日志</div>
          <div class="card-sub">
            {{ BUILT_MSG }}。一次 <span class="mono">run</span> 会按依赖顺序执行所有模型；日志在下方实时刷新。
          </div>
        </div>
        <div class="spacer" />
        <button
          v-if="build"
          type="button"
          class="btn btn-sm"
          :disabled="running || buildStarting"
          :title="`只构建 ${'dwd'} 模型测一下`"
          @click="build && build.select ? runBuild('run', build.select) : runBuild('run')"
        >再跑一次</button>
      </div>
      <div v-if="build" class="row wrap build-meta">
        <span class="tag" :class="{ good: build.status === 'SUCCESS', bad: build.status === 'FAILED', run: build.status === 'RUNNING' }">
          {{ build.status }}
        </span>
        <span class="small muted">
          dbt {{ build.cmd }}{{ build.select ? `（${build.select}）` : '' }} · 开始 {{ fmtTime(build.started_at) }}
          <template v-if="build.finished_at"> · 结束 {{ fmtTime(build.finished_at) }}</template>
        </span>
        <span class="small muted mono logpath">{{ build.log_path }}</span>
      </div>
      <pre v-if="build" class="sqllog" tabindex="0" aria-label="dbt 构建日志">{{ build.log || '（还没有日志输出）' }}</pre>
      <div v-else class="small muted">还没有 dbt 执行记录。点「dbt debug」检查连接，或点「构建全部」运行所有模型。</div>
      <details v-if="builds.length" class="history">
        <summary class="small muted">最近 {{ builds.length }} 次执行记录</summary>
        <ul class="hist-list">
          <li v-for="b in builds.slice(0, 12)" :key="b.id" class="hist-row">
            <span class="tag" :class="{ good: b.status === 'SUCCESS', bad: b.status === 'FAILED', run: b.status === 'RUNNING' }">{{ b.status }}</span>
            <button type="button" class="histbtn mono" :disabled="running || buildStarting" @click="runBuild(b.cmd, b.select)">dbt {{ b.cmd }}{{ b.select ? `（${b.select}）` : '' }}</button>
            <span class="small muted">{{ fmtTime(b.started_at) }}</span>
          </li>
        </ul>
      </details>
    </section>

    <!-- 模型编辑弹层 -->
    <div
      v-if="editOpen"
      ref="overlayEl"
      class="overlay"
      v-sheet
      @pointerdown="onOverlayPointerDown"
      @pointercancel="onOverlayPointerCancel"
      @click="onOverlayClick"
      @keydown="onEditKey"
    >
      <!-- role="dialog" / aria-modal / aria-labelledby / 焦点陷阱由 v-sheet 加在 .overlay 上；
           这里不再嵌套第二层 role="dialog"（否则读屏会报两个嵌套对话框）。 -->
      <div class="sheet model-sheet" tabindex="-1">
        <div class="sheet-head model-head">
          <div class="model-head-main">
            <h2 id="modeling-editor-title">{{ cur }}.sql</h2>
            <p class="sub">Ctrl/⌘ + S 保存 · Ctrl/⌘ + Enter 保存并构建这个模型 · Esc 关闭前会先问未保存修改</p>
          </div>
          <div class="model-switch" role="group" aria-label="切换或新建模型">
            <label class="model-switch-label" for="modeling-switch-select">当前模型</label>
            <select
              id="modeling-switch-select"
              ref="switchSelectRef"
              class="select model-switch-select"
              :value="cur"
              aria-label="切换到其他模型（有未保存修改会先询问）"
              @change="onSwitchSelect"
            >
              <option v-for="m in models" :key="m.name" :value="m.name">{{ m.name }}</option>
              <option v-if="cur && !models.some(m => m.name === cur)" :value="cur">{{ cur }}</option>
            </select>
            <button
              type="button"
              class="btn btn-sm btn-ghost"
              :aria-expanded="showNewInDialog"
              aria-controls="modeling-new-inline"
              @click="toggleNewInDialog"
            >
              <AppIcon name="plus" :size="14" /><span>新建模型…</span>
            </button>
          </div>
          <span v-if="dirty" class="tag unsaved-tag" title="当前编辑内容还没有保存成功"><span class="unsaved-dot" aria-hidden="true" />未保存</span>
          <span v-if="saving" class="tag save-tag" role="status">保存中…</span>
          <button type="button" class="btn btn-sm btn-ghost" @click="requestClose('close')">关闭</button>
        </div>

        <div v-if="showNewInDialog" id="modeling-new-inline" class="model-new-inline">
          <div class="model-new-inline-row">
            <label class="model-new-label" for="modeling-new-name">新建模型并打开</label>
            <input
              id="modeling-new-name"
              ref="newInDialogInput"
              v-model="newInName"
              class="input"
              placeholder="新模型名，如 dwd_order"
              autocomplete="off"
              spellcheck="false"
              :aria-invalid="newInDialogErr ? 'true' : undefined"
              :aria-describedby="newInDialogErr ? 'modeling-new-hint modeling-new-err' : 'modeling-new-hint'"
              @keydown.enter="enterUnlessIme($event, createFromDialog)"
              @keydown.esc.prevent.stop="closeNewInDialog"
            />
            <button type="button" class="btn btn-sm btn-primary" :disabled="creating || !newInName.trim()" @click="createFromDialog">
              {{ creating ? '创建中…' : '创建并打开' }}
            </button>
            <button type="button" class="btn btn-sm btn-ghost" :disabled="creating" @click="closeNewInDialog">取消</button>
          </div>
          <p id="modeling-new-hint" class="small muted new-hint">
            模型名只能用字母、数字、下划线（不能以 _ 开头，最长 64 个字符）。新模型默认内容是
            <code class="mono">select 1 as id</code>；若当前有未保存修改，会先问你是否放弃，取消则什么都不变。
            （不想新建？按 Esc 只收起这一行，不会关掉编辑器。）
          </p>
          <p v-if="newInDialogErr" id="modeling-new-err" class="small inline-err" role="alert">
            <AppIcon name="warning" :size="14" /><span>{{ newInDialogErr }}</span>
          </p>
        </div>

        <div class="sheet-body model-body">
          <ModelingSqlEditor
            ref="editorRef"
            v-model="sql"
            label="模型 SQL"
            aria-label="模型 SQL"
            placeholder="-- 先新建一个模型"
            :error="editErr"
            :default-wrap="true"
            @run="buildCurrent"
          />
          <p v-if="saving" class="small muted model-saving-hint" role="status">
            正在保存 {{ cur }}.sql，请稍候；此时再改的内容会算作新的未保存修改。
          </p>
        </div>

        <div class="sheet-foot model-foot">
          <span class="small muted model-foot-note">关闭、点遮罩、Esc、切换或新建前，只要还有未保存的修改就会先问你</span>
          <div class="spacer" />
          <button type="button" class="btn" @click="requestClose('close')">取消</button>
          <button
            type="button"
            class="btn"
            :disabled="!cur || !dirty || saving"
            :title="dirty ? '保存到 dbt 模型文件（不构建）' : '没有需要保存的修改'"
            @click="save()"
          >{{ saving ? '保存中…' : '保存' }}</button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="!cur || running || saving"
            :title="dirty ? '先保存当前修改，再 dbt run 当前模型' : 'dbt run 当前模型，会写入 Doris'"
            @click="buildCurrent"
          >{{ running ? '构建中…' : saving ? '保存中…' : dirty ? '保存并构建' : '构建这个模型' }}</button>
        </div>
      </div>
    </div>

    <!-- 行级「更多」菜单（Teleport 到 body，避免被 .mlist 的 overflow / 卡片的层叠上下文裁掉） -->
    <Teleport to="body">
      <div
        v-if="menuFor"
        id="modeling-row-menu"
        ref="menuEl"
        class="mrow-menu"
        role="menu"
        :aria-label="`模型 ${menuFor} 的操作`"
        tabindex="-1"
        :style="{ top: menuPos.top + 'px', left: menuPos.left + 'px' }"
        @keydown="onMenuKeydown"
        @contextmenu.prevent
      >
        <div class="mrow-menu-head">
          <span class="mono mrow-menu-name">{{ menuFor }}</span>
          <span class="mrow-menu-sub">模型操作</span>
        </div>
        <button type="button" role="menuitem" tabindex="-1" class="mrow-mi" @click="openFromMenu(menuFor)">
          <AppIcon name="modeling" :size="16" /><span>打开编辑</span>
        </button>
        <button type="button" role="menuitem" tabindex="-1" class="mrow-mi is-danger" @click="deleteFromMenu(menuFor)">
          <AppIcon name="trash" :size="16" /><span>删除模型…</span>
        </button>
        <div class="mrow-menu-note">
          删除只移除 dbt 的 <span class="mono">.sql</span> 文件；Doris 里已构建的表或视图<strong>不会自动删除</strong>，删除后不可恢复。
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.modeling-page { min-width: 0; }
.modeling-page .card { min-width: 0; }
.modeling-page .card-head { flex-wrap: wrap; row-gap: 8px; }
.modeling-page .card-head > .spacer { display: none; }
/* 去掉 spacer 的一半占位后，标题/说明拿到剩余全部宽度；基准 240px 让窄一点的行优先换到下一行，
   而不是把“模型”卡说明压成 119px（768px 视口时仍会 6 行）。 */
.modeling-page .card-head > .grow { flex: 1 1 240px; min-width: 0; }

/* 顶部状态 */
.pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
/* 项目/dbt 的绝对路径可能很长：允许在胶囊内换行，不能把整个主滚动区撑出横向滚动。 */
.pills .pill { max-width: 100%; height: auto; min-height: 22px; padding-top: 3px; padding-bottom: 3px; white-space: normal; overflow-wrap: anywhere; line-height: 1.45; }
.pill.run { background: var(--accent-soft); color: var(--run-ink); }
.pill.ok { background: rgba(15, 157, 104, 0.12); color: var(--ok-ink, #07714c); }
.pill.init { background: rgba(184, 117, 0, 0.12); color: var(--warn-ink, #7d5100); }
.init-hint { margin-top: 10px; }
.note-line { margin-top: 10px; overflow-wrap: anywhere; }

.inline-err {
  display: flex; align-items: flex-start; gap: 6px;
  margin-top: 10px; padding: 8px 12px;
  border-radius: var(--r-sm);
  background: rgba(208, 59, 87, 0.09);
  color: var(--err-ink, #a3243a);
  font-size: var(--fs-sm);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.inline-err :deep(.app-ico), .inline-err .app-ico { flex: none; margin-top: 2px; }
.inline-err + .note-line { margin-top: 8px; }
.mlist + .inline-err { margin-top: 0; }

/* 表单行 */
.src-row { align-items: flex-end; gap: 10px; margin-top: 10px; }
.field { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 180px; }
.field-label { font-size: var(--fs-xs); color: var(--muted); font-weight: 600; padding-left: 4px; }
.src-row .field.grow { flex: 2 1 240px; }
.src-row .btn { flex: none; }
/* 输入与按钮共用 --ctl-h（桌面 34 / ≤1024 40）：不再单独把输入抬到 38px 造成中心线差 2px。 */

.srclist { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.srcpill {
  appearance: none; border: 1px solid var(--line); background: var(--surface-2); color: var(--ink-2);
  border-radius: var(--capsule); padding: 5px 12px; min-height: 30px;
  font: inherit; font-size: var(--fs-xs); font-weight: 600; cursor: pointer;
  transition: transform 0.16s var(--ease), background 0.16s var(--ease), box-shadow 0.16s var(--ease), color 0.16s var(--ease);
}
.srcpill:hover { background: var(--surface); color: var(--ink); box-shadow: 0 1px 4px rgba(15, 23, 42, 0.08); }
.srcpill:active { transform: scale(0.985); box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14); }
.srcpill:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.srcpill.on { background: var(--accent-soft); color: var(--run-ink); border-color: rgba(82, 111, 93, 0.28); }
.src-path { margin: 10px 0 0; overflow-wrap: anywhere; }

/* 模型列表 */
.model-tools { display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; }
.new-name-input { width: 168px; max-width: 100%; border-radius: var(--capsule); padding-left: 14px; padding-right: 14px; }
.mlist { display: flex; flex-direction: column; gap: 4px; max-height: 380px; overflow: auto; margin-top: 10px; min-width: 0; }
.loading-row { display: flex; align-items: center; gap: 8px; padding: 8px 10px; }
.spinner {
  width: 13px; height: 13px; flex: none; border-radius: 50%;
  border: 2px solid rgba(82, 111, 93, 0.22); border-top-color: var(--accent);
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.empty-row { padding: 10px; }
.mrow {
  display: flex; align-items: stretch; gap: 4px; min-width: 0;
  border-radius: var(--r-sm);
}
.mitem {
  flex: 1 1 auto; min-width: 0; min-height: 40px;
  appearance: none; border: 1px solid transparent; background: transparent; color: var(--ink);
  font: inherit; text-align: left; cursor: pointer;
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 7px 12px; border-radius: var(--r-sm);
  transition: transform 0.16s var(--ease), background 0.16s var(--ease), box-shadow 0.16s var(--ease), color 0.16s var(--ease);
}
.mitem:hover { background: var(--hover); }
.mitem:active { transform: scale(0.985); box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.12); }
.mitem:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.mrow.on .mitem { background: var(--accent-soft); color: var(--run-ink); }
.mrow.on .mitem:hover { background: rgba(82, 111, 93, 0.16); }
.mname { font-weight: 600; overflow-wrap: anywhere; }
.msize { margin-left: auto; flex: none; font-size: var(--fs-xs); color: var(--muted); padding-left: 4px; }
.mrow .tag { flex: none; }
.mrow .tag.run { background: var(--accent-soft); color: var(--run-ink); }

.more-btn {
  flex: none; display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  min-height: 40px; padding: 6px 12px;
  appearance: none; border: 1px solid var(--line); border-radius: var(--capsule);
  background: var(--surface-2); color: var(--ink-2);
  font: inherit; font-size: var(--fs-xs); font-weight: 600; white-space: nowrap; cursor: pointer;
  transition: transform 0.16s var(--ease), background 0.16s var(--ease), box-shadow 0.16s var(--ease), color 0.16s var(--ease), border-color 0.16s var(--ease);
}
.more-btn:hover { background: var(--surface); color: var(--ink); border-color: var(--line-strong, rgba(15, 23, 42, 0.14)); box-shadow: 0 1px 5px rgba(15, 23, 42, 0.08); }
.more-btn:active { transform: scale(0.985); box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.16); }
.more-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.more-btn[aria-expanded="true"] { background: var(--accent-soft); color: var(--run-ink); border-color: rgba(82, 111, 93, 0.28); }
.more-btn:disabled { opacity: 0.55; cursor: progress; }
.more-txt { line-height: 1; }

/* 行级「更多」菜单（Teleport 到 body；scoped 属性仍会打在这个模板的元素上） */
.mrow-menu {
  position: fixed; z-index: var(--z-menu);
  width: 268px; max-width: calc(100vw - 16px);
  padding: 8px;
  display: flex; flex-direction: column; gap: 4px;
  border-radius: 18px;
  background: var(--surface, #fff);
  border: 1px solid var(--line-soft, rgba(15, 23, 42, 0.06));
  box-shadow: var(--shadow-float, 0 18px 40px rgba(15, 23, 42, 0.18)), 0 2px 8px rgba(15, 23, 42, 0.08);
  color: var(--ink);
  outline: none;
  animation: menupop 0.14s var(--ease, ease-out);
}
@keyframes menupop { from { opacity: 0; transform: translateY(-4px) scale(0.98); } to { opacity: 1; transform: none; } }
.mrow-menu-head { display: flex; align-items: baseline; gap: 6px; padding: 6px 10px 4px; min-width: 0; }
.mrow-menu-name { font-size: var(--fs-sm); font-weight: 700; overflow-wrap: anywhere; min-width: 0; }
.mrow-menu-sub { margin-left: auto; flex: none; font-size: var(--fs-xs); color: var(--muted); }
.mrow-mi {
  appearance: none; width: 100%; min-height: 42px;
  display: flex; align-items: center; gap: 9px;
  padding: 9px 12px; border: 0; border-radius: 12px;
  background: transparent; color: var(--ink);
  font: inherit; font-size: var(--fs-sm); font-weight: 600; text-align: left; cursor: pointer;
  transition: transform 0.16s var(--ease), background 0.16s var(--ease), box-shadow 0.16s var(--ease);
}
.mrow-mi:hover { background: var(--hover); }
.mrow-mi:active { transform: scale(0.985); box-shadow: inset 0 1px 3px rgba(15, 23, 42, 0.14); }
.mrow-mi:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.mrow-mi.is-danger { color: var(--err-ink, #a3243a); }
.mrow-mi.is-danger:hover { background: rgba(208, 59, 87, 0.09); }
.mrow-menu-note {
  margin: 4px 2px 2px; padding: 8px 10px;
  border-radius: 12px; background: var(--surface-2, #f7f9fd);
  font-size: var(--fs-xs); line-height: 1.55; color: var(--muted);
  overflow-wrap: anywhere;
}
.mrow-menu-note strong { color: var(--ink-2); }

/* 物化视图依赖（保留原样） */
.mv { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; }
.mvbody { border-bottom: 1px solid var(--line-soft, rgba(15, 23, 42, 0.05)); }
.mvbody:last-child { border-bottom: 0; }
.mvhead {
  appearance: none; width: 100%; border: 0; background: transparent; color: var(--ink);
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 9px 6px; min-height: 40px; font: inherit; text-align: left; cursor: pointer;
  border-radius: var(--r-sm);
  transition: background 0.16s var(--ease), transform 0.16s var(--ease);
}
.mvhead:hover { background: var(--hover); }
.mvhead:active { transform: scale(0.985); }
.mvhead:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.baselist { list-style: none; margin: 0 0 8px; padding: 0 0 0 18px; display: flex; flex-direction: column; gap: 6px; }
.baserow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 4px 0; font-size: var(--fs-sm); }
.baserow .tag.none { opacity: 0.65; }
.baserow .tag.live { background: rgba(15, 157, 104, 0.12); color: var(--ok-ink, #07714c); }
.baserow .tag.off { background: rgba(184, 117, 0, 0.12); color: var(--warn-ink, #7d5100); }

/* 构建日志 */
.build-meta { margin-top: 8px; }
.build-meta .tag.run { background: var(--accent-soft); color: var(--run-ink); }
.build-meta .tag.good { background: rgba(15, 157, 104, 0.12); color: var(--ok-ink, #07714c); }
.build-meta .tag.bad { background: rgba(208, 59, 87, 0.10); color: var(--err-ink, #a3243a); }
.logpath { overflow-wrap: anywhere; margin-left: auto; }
.sqllog {
  margin: 10px 0 0; padding: 12px 14px;
  max-height: 340px; overflow: auto;
  border-radius: var(--r-sm);
  background: var(--surface-2, #f7f9fd);
  border: 1px solid var(--line-soft, rgba(15, 23, 42, 0.05));
  font-family: var(--mono); font-size: var(--fs-xs, 12px); line-height: 1.6;
  white-space: pre-wrap; word-break: break-word;
  color: var(--ink-2);
}
.sqllog:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.history { margin-top: 10px; }
.history summary { cursor: pointer; padding: 4px 0; border-radius: 6px; }
.history summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.hist-list { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.hist-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: var(--fs-sm); }
.hist-row .tag.good { background: rgba(15, 157, 104, 0.12); color: var(--ok-ink, #07714c); }
.hist-row .tag.bad { background: rgba(208, 59, 87, 0.10); color: var(--err-ink, #a3243a); }
.hist-row .tag.run { background: var(--accent-soft); color: var(--run-ink); }
.histbtn {
  appearance: none; border: 0; background: transparent; padding: 4px 6px; border-radius: 8px;
  font-family: var(--mono); font-size: var(--fs-sm); color: var(--run-ink); cursor: pointer; text-align: left;
}
.histbtn:hover { background: var(--accent-soft); }
.histbtn:active { transform: scale(0.985); }
.histbtn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.histbtn:disabled { opacity: 0.5; cursor: not-allowed; }

/* 编辑弹层 */
.model-sheet { width: min(920px, 100%); min-width: 0; }
.model-head { flex-wrap: wrap; row-gap: 8px; margin-bottom: 12px; align-items: flex-start; }
.model-head-main { flex: 1 1 250px; min-width: 0; }
.model-head-main h2 { margin: 0; font-size: var(--fs-lg); font-weight: 640; line-height: 1.35; overflow-wrap: anywhere; }
.model-head-main .sub { margin: 4px 0 0; font-size: var(--fs-xs); color: var(--muted); line-height: 1.5; }
.model-switch { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.model-switch-label { font-size: var(--fs-xs); color: var(--muted); font-weight: 600; white-space: nowrap; }
.model-switch-select {
  width: auto; min-width: 128px; max-width: 210px;
  height: 36px; min-height: 36px; padding: 4px 30px 4px 14px;
  border-radius: var(--capsule); font-size: var(--fs-sm);
}
.model-head > .btn { min-height: 36px; }
.unsaved-tag { display: inline-flex; align-items: center; gap: 5px; background: rgba(184, 117, 0, 0.12); color: var(--warn-ink, #7d5100); border-color: transparent; }
.unsaved-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.save-tag { background: var(--accent-soft); color: var(--run-ink); border-color: transparent; }

.model-new-inline {
  margin: 0 0 12px; padding: 12px 14px;
  border-radius: var(--r-md, 14px);
  background: var(--surface-2, #f7f9fd);
  border: 1px solid var(--line-soft, rgba(15, 23, 42, 0.05));
  display: flex; flex-direction: column; gap: 8px;
}
.model-new-inline-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.model-new-label { font-size: var(--fs-xs); font-weight: 600; color: var(--ink-2); }
.model-new-inline-row .input { flex: 1 1 190px; max-width: 280px; min-height: 36px; border-radius: var(--r-sm); }
.new-hint { margin: 0; line-height: 1.55; overflow-wrap: anywhere; }
.new-hint code { font-size: 0.95em; background: var(--sunken, rgba(15, 23, 42, 0.045)); padding: 1px 5px; border-radius: 6px; }
.model-new-inline .inline-err { margin-top: 0; }

.model-body { display: flex; flex-direction: column; gap: 8px; min-height: 0; overflow: auto; }
.model-saving-hint { margin: 0; }

.model-foot { flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line-soft, rgba(15, 23, 42, 0.05)); }
.model-foot-note { flex: 1 1 220px; min-width: 0; line-height: 1.45; }
.model-foot .btn { min-height: 38px; }

/* 800 以下：标题/说明独占一行，操作区另起一行；768 与 390 一视同仁，避免模型卡标题被压成 6 行。 */
@media (max-width: 800px) {
  .modeling-page .card-head { flex-direction: column; align-items: stretch; }
  .modeling-page .card-head > .grow { flex: none; width: 100%; }
  .modeling-page .card-head > .btn { align-self: flex-start; }
  .model-tools { width: 100%; flex-wrap: wrap; }
  .model-tools .new-name-input { flex: 1 1 100%; width: 100%; }
  .model-tools .btn { flex: 1 1 auto; }
}

/* 窄屏：五视口可用，不横向溢出；按钮保持可点 */
@media (max-width: 720px) {
  /* 标题/说明独占一行，操作区另起一行：之前 .grow 被压到 30px，说明成一字一行。 */
  .modeling-page .card-head { flex-direction: column; align-items: stretch; }
  .modeling-page .card-head > .spacer { display: none; }
  .modeling-page .card-head > .grow { flex: none; width: 100%; }
  .modeling-page .card-head > .btn { align-self: flex-start; }
  .model-tools { width: 100%; flex-wrap: wrap; }
  .model-tools .new-name-input { flex: 1 1 100%; width: 100%; }
  .model-tools .btn { flex: 1 1 auto; }
  .mlist { max-height: 320px; }
  .more-btn { padding: 6px 11px; min-height: 44px; }
  .mitem { min-height: 44px; }
  .logpath { margin-left: 0; }
  .model-head-main h2 { font-size: var(--fs-md, 16px); }
  .model-foot-note { flex-basis: 100%; order: 3; }
}
@media (max-width: 520px) {
  .model-sheet { padding: 16px; }
  .model-switch { width: 100%; }
  .model-switch-select { flex: 1 1 120px; max-width: none; }
  .model-new-inline { padding: 10px 12px; }
  .model-new-inline-row .input { max-width: none; flex-basis: 100%; }
  .model-foot .btn { flex: 1 1 auto; }
  .mrow-menu { width: min(280px, calc(100vw - 16px)); }
}

@media (prefers-reduced-motion: reduce) {
  .spinner { animation-duration: 2.4s; }
  .mrow-menu { animation: none; }
  .srcpill, .mitem, .more-btn, .mrow-mi, .mvhead, .histbtn { transition-duration: 0.001ms; }
  .srcpill:active, .mitem:active, .more-btn:active, .mrow-mi:active, .mvhead:active, .histbtn:active { transform: none; }
}
@media (prefers-contrast: more) {
  .more-btn, .srcpill { border-color: var(--ink); }
  .mrow-menu { border-color: var(--ink); box-shadow: 0 6px 18px rgba(0, 0, 0, 0.3); }
  .mrow-mi.is-danger { color: #8a1226; }
  .mrow-menu-note { background: #fff; border: 1px solid var(--ink); }
}
</style>
