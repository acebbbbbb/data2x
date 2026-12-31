<script setup lang="ts">
// 推送设置：渠道 + 模板 + 场景开关 + 发送记录。
// 一个页面解决「发给谁、什么时候发、发成什么样」——分开就又要来回切。
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { api, type NotifyChannel, type NotifyChannelInput, type NotifyLog, type NotifyTemplate, fmtTime } from '../api'
import { confirmDialog, toast, toastError } from '../lib/feedback'
import { jsonFingerprint, useFormDialogGuard, useFormSnapshot } from '../lib/useFormDialogGuard'

const channels = ref<NotifyChannel[]>([])
const logs = ref<NotifyLog[]>([])
const tpl = ref<NotifyTemplate | null>(null)
const busy = ref(false) // 保存模板请求进行中
const actionErr = ref('')
const formErr = ref('')

// 区块级四态（FE-08）：三个接口并行、各自独立 loading/error/retry，互不牵连。
const channelsLoading = ref(true)
const logsLoading = ref(true)
const tplLoading = ref(true)
const channelsErr = ref('')
const logsErr = ref('')
const tplErr = ref('')

const onFail = ref(true)
const onAll = ref(false)
const onChange = ref(false)

// 编辑中的渠道
const editOpen = ref(false)
const editing = ref<Partial<NotifyChannel> & { secret?: string }>({})
const savingChannel = ref(false)
const formErrEl = ref<HTMLElement | null>(null)

const titleFail = ref('')
const bodyFail = ref('')
const titleAll = ref('')
const bodyAll = ref('')
const titleChange = ref('')
const bodyChange = ref('')
const scene = ref<'fail' | 'all' | 'change'>('fail')
const previewOut = ref('')
const previewErr = ref('')
const previewBusy = ref(false)

const KIND_NAME: Record<string, string> = {
  wecom: '企业微信群机器人',
  wecomapp: '企业微信自建应用',
  wechat: '微信公众号',
  webhook: '通用 Webhook',
}

function errMsg(e: unknown, fallback = '未知错误'): string {
  if (e instanceof Error && e.message) return e.message
  if (typeof e === 'string' && e) return e
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return fallback
}

/* ---------- 模板脏状态快照（FE-08） ---------- */
function readTpl() {
  return {
    titleFail: titleFail.value, bodyFail: bodyFail.value,
    titleAll: titleAll.value, bodyAll: bodyAll.value,
    titleChange: titleChange.value, bodyChange: bodyChange.value,
    onFail: onFail.value, onAll: onAll.value, onChange: onChange.value,
  }
}
const tplBase = ref('')
const tplNow = computed(() => jsonFingerprint(readTpl()))
const tplDirty = computed(() => tplBase.value !== '' && tplNow.value !== tplBase.value)
function markTplClean() {
  tplBase.value = jsonFingerprint(readTpl())
}

/* ---------- 渠道编辑弹窗离开守卫（FE-04） ---------- */
const chanSnap = useFormSnapshot(() => editing.value)
const { requestClose, closingBlocked } = useFormDialogGuard({
  open: () => editOpen.value,
  busy: () => savingChannel.value,
  isDirty: () => chanSnap.isDirty(),
  label: () => (editing.value.id ? '编辑渠道' : '新增渠道'),
  onClose: () => {
    editOpen.value = false
    formErr.value = ''
    chanSnap.capture()
  },
})
function focusFormErr() {
  void nextTick(() => formErrEl.value?.focus())
}

function applyTemplate(t: NotifyTemplate) {
  tpl.value = t
  titleFail.value = t.title
  bodyFail.value = t.body
  const d = t.defaults || {}
  titleAll.value = d.title_all || t.title
  bodyAll.value = d.body_all || t.body
  titleChange.value = d.title_change || ''
  bodyChange.value = d.body_change || ''
  // 场景开关直接取同一次 GET /api/notify/template 的返回，不再单独多拉 3 次。
  onFail.value = typeof t.on_fail === 'boolean' ? t.on_fail : true
  onAll.value = typeof t.on_all === 'boolean' ? t.on_all : false
  onChange.value = typeof t.on_change === 'boolean' ? t.on_change : false
  markTplClean()
}

async function reloadChannels() {
  channelsLoading.value = true
  channelsErr.value = ''
  try {
    channels.value = await api.notify.channels()
  } catch (e) {
    channelsErr.value = errMsg(e, '渠道读取失败')
  } finally {
    channelsLoading.value = false
  }
}

async function reloadLogs() {
  logsLoading.value = true
  logsErr.value = ''
  try {
    logs.value = await api.notify.logs()
  } catch (e) {
    logsErr.value = errMsg(e, '发送记录读取失败')
  } finally {
    logsLoading.value = false
  }
}

async function reloadTemplate() {
  tplLoading.value = true
  tplErr.value = ''
  try {
    applyTemplate(await api.notify.template())
  } catch (e) {
    tplErr.value = errMsg(e, '模板读取失败')
  } finally {
    tplLoading.value = false
  }
}

/** 三块并行加载（Promise.allSettled）：任一接口失败不影响其余区块更新。模板只 GET 一次。 */
async function load() {
  await Promise.allSettled([reloadChannels(), reloadLogs(), reloadTemplate()])
}

function openNew() {
  editing.value = { name: '', kind: 'wecom', webhook: '', enabled: true, mention: '', remark: '' }
  formErr.value = ''
  chanSnap.capture()
  editOpen.value = true
}
function openEdit(c: NotifyChannel) {
  editing.value = { ...c, secret: '' }
  formErr.value = ''
  chanSnap.capture()
  editOpen.value = true
}

async function saveChannel() {
  if (savingChannel.value) return
  const e = editing.value
  formErr.value = ''
  if (!e.name?.trim()) {
    formErr.value = '先给渠道起个名字'
    focusFormErr()
    toast('先给渠道起个名字', 'warning')
    return
  }
  savingChannel.value = true
  try {
    const body: NotifyChannelInput = {
      name: e.name,
      kind: e.kind,
      webhook: e.webhook || '',
      secret: e.secret || '',
      appid: e.appid || '',
      agent: e.agent || '',
      mention: e.mention || '',
      template: e.template || '',
      openid: e.openid || '',
      enabled: e.enabled !== false,
      remark: e.remark || '',
    }
    if (e.id) await api.notify.updateChannel(e.id, body)
    else await api.notify.createChannel(body)
    editOpen.value = false
    chanSnap.capture()
    await reloadChannels()
    toast('渠道已保存')
  } catch (x) {
    formErr.value = errMsg(x, '保存失败')
    focusFormErr()
    toastError(x, '保存失败')
  } finally {
    savingChannel.value = false
  }
}

async function toggle(c: NotifyChannel) {
  try {
    await api.notify.updateChannel(c.id, { ...c, enabled: !c.enabled, secret: '' })
    await reloadChannels()
    toast(`${c.name}：已${c.enabled ? '停用' : '启用'}`)
  } catch (e) {
    toastError(e, '切换渠道状态失败')
  }
}

async function removeChannel(c: NotifyChannel) {
  const ok = await confirmDialog({
    title: `删除渠道「${c.name}」？`,
    message: '删除后该渠道不再接收任务推送，已有的历史发送记录仍会保留；此操作不可撤销。',
    danger: true,
    confirmText: '删除',
    cancelText: '取消',
  })
  if (!ok) return
  actionErr.value = ''
  try {
    await api.notify.removeChannel(c.id)
    await reloadChannels()
    toast(`已删除渠道「${c.name}」`)
  } catch (e) {
    actionErr.value = errMsg(e, '删除失败')
    toastError(e, '删除失败')
  }
}

const testing = ref(0)
async function sendTest(c: NotifyChannel, status: string) {
  testing.value = c.id
  try {
    const r = await api.notify.testChannel(c.id, status)
    if (r.ok) toast(`测试消息已发送到 ${c.name}（${r.ms}ms）`)
    else toast(`没发成功（${c.name}）：${r.response.slice(0, 120)}`, 'error')
    await Promise.allSettled([reloadChannels(), reloadLogs()])
  } catch (e) {
    toastError(e, '发送失败')
  } finally {
    testing.value = 0
  }
}

async function saveTpl() {
  if (busy.value || tplLoading.value || !tpl.value) return
  busy.value = true
  try {
    await api.notify.saveTemplate({
      title_fail: titleFail.value,
      body_fail: bodyFail.value,
      title_all: titleAll.value,
      body_all: bodyAll.value,
      title_change: titleChange.value,
      body_change: bodyChange.value,
      on_fail: onFail.value,
      on_all: onAll.value,
      on_change: onChange.value,
    })
    markTplClean()
    toast('模板已保存，下一轮就生效')
  } catch (e) {
    toastError(e, '保存失败')
  } finally {
    busy.value = false
  }
}

/** 模板 dirty 时刷新/重读模板前确认（FE-08） */
async function confirmDiscardTpl(): Promise<boolean> {
  if (!tplDirty.value) return true
  return confirmDialog({
    title: '放弃未保存的模板修改？',
    message: '重新读取会覆盖你还没保存的模板内容与场景开关。',
    detail: '已修改，未保存',
    confirmText: '放弃并刷新',
    cancelText: '继续编辑',
    danger: true,
  })
}

async function refreshAll() {
  if (!(await confirmDiscardTpl())) return
  await load()
}

async function refreshTemplate() {
  if (!(await confirmDiscardTpl())) return
  await reloadTemplate()
}

/* ---------- 预览：280ms 防抖 + 单调 seq + 快照核对（FE-07） ---------- */
const PREVIEW_DEBOUNCE_MS = 280
let previewTimer: number | undefined
let previewSeq = 0

function previewInput() {
  const s = scene.value
  if (s === 'fail') return { title: titleFail.value, body: bodyFail.value, status: 'FAILED' }
  if (s === 'all') return { title: titleAll.value, body: bodyAll.value, status: 'SUCCEEDED' }
  return { title: titleChange.value, body: bodyChange.value, status: 'SUCCEEDED' }
}

/** 输入/切场景/插占位符统一走 280ms 防抖；新输入会取消尚未发出的旧预览。 */
function schedulePreview(delay = PREVIEW_DEBOUNCE_MS) {
  previewErr.value = ''
  if (previewTimer !== undefined) clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => {
    previewTimer = undefined
    void runPreview()
  }, delay)
}

/**
 * 预览请求防乱序：
 *  - 单调 seq：只有最后一次发出的请求能写 previewOut / previewErr / previewBusy；
 *  - 返回时再核对当前模板快照：途中继续输入/切场景时旧结果直接丢弃；
 *  - 失败写进独立的 previewErr（role=alert），保留上一次成功的 previewOut 并标注「上次成功预览」。
 */
async function runPreview() {
  const seq = ++previewSeq
  const snapshot = previewInput()
  previewBusy.value = true
  try {
    const r = await api.notify.preview(snapshot.title, snapshot.body, snapshot.status)
    if (seq !== previewSeq) return
    const now = previewInput()
    if (now.title !== snapshot.title || now.body !== snapshot.body || now.status !== snapshot.status) return
    previewOut.value = r.rendered
    previewErr.value = ''
  } catch (e) {
    if (seq !== previewSeq) return
    previewErr.value = errMsg(e, '预览失败')
  } finally {
    if (seq === previewSeq) previewBusy.value = false
  }
}

function onPreviewInput() {
  schedulePreview()
}

function selectScene(s: 'fail' | 'all' | 'change') {
  scene.value = s
  previewErr.value = ''
  schedulePreview()
}

function insertToken(tk: string) {
  if (scene.value === 'fail') bodyFail.value += tk
  else if (scene.value === 'all') bodyAll.value += tk
  else bodyChange.value += tk
  schedulePreview()
}

const okCount = computed(() => logs.value.filter(l => l.ok).length)
onMounted(load)
onBeforeUnmount(() => {
  if (previewTimer !== undefined) clearTimeout(previewTimer)
  previewSeq++
})
</script>

<template>
  <div class="card">
    <div class="card-head">
      <div>
        <div class="card-title">推送设置</div>
        <div class="card-sub">任务跑完把结果推到企业微信、微信公众号或任意 webhook。改完立即生效，不用重启。</div>
      </div>
      <button class="btn btn-primary" @click="openNew">新增渠道</button>
    </div>

    <div v-if="actionErr" class="warn-box err-box" role="alert">
      <span class="pill err"><span class="dot" />操作失败</span>
      <p class="error-detail small">{{ actionErr }}</p>
      <button type="button" class="btn btn-sm btn-ghost" @click="actionErr = ''">知道了</button>
    </div>

    <!-- 渠道列表 -->
    <div v-if="channelsErr && channels.length" class="warn-box err-box" role="alert">
      <span class="pill err"><span class="dot" />刷新失败</span>
      <p class="error-detail small">{{ channelsErr }}（以下为上次成功加载的渠道）</p>
      <button type="button" class="btn btn-sm" :disabled="channelsLoading" @click="reloadChannels">{{ channelsLoading ? '重试中…' : '重试' }}</button>
    </div>
    <div v-if="channelsLoading && !channels.length" class="channel-empty" role="status">正在读取渠道…</div>
    <div v-else-if="channelsErr && !channels.length" class="channel-empty err-box" role="alert">
      <span class="pill err"><span class="dot" />加载失败</span>
      <p class="error-detail small">{{ channelsErr }}</p>
      <button type="button" class="btn btn-sm" :disabled="channelsLoading" @click="reloadChannels">重试</button>
    </div>
    <div v-else-if="channels.length" class="tbl-scroll">
      <table class="tbl notify-table">
        <colgroup>
          <col style="width: 178px" />
          <col style="width: 154px" />
          <col />
          <col style="width: 80px" />
          <col style="width: 270px" />
        </colgroup>
        <thead>
          <tr><th>名称</th><th>类型</th><th>地址</th><th>状态</th><th>操作</th></tr>
        </thead>
        <tbody>
        <tr v-for="c in channels" :key="c.id">
          <td>
            <div>{{ c.name }}</div>
            <div class="small muted">{{ c.remark }}</div>
          </td>
          <td>{{ KIND_NAME[c.kind] || c.kind }}</td>
          <td class="mono small">
            <span class="url-clip" :title="c.webhook || c.appid || '—'">{{ c.webhook || c.appid || '—' }}</span>
          </td>
          <td>
            <span class="pill" :class="c.enabled ? 'ok' : 'idle'">{{ c.enabled ? '启用' : '停用' }}</span>
          </td>
          <td>
            <!-- 不要把 flex 直接放在 td 上：那会让 td 脱离 table-cell 的 vertical-align:middle，
                 按钮贴顶，而状态胶囊仍居中（实测中心线差 10.5px）。td 保持表格语义，内层 .ops 做 flex。 -->
            <div class="ops">
              <button class="btn btn-sm" :disabled="testing === c.id" @click="sendTest(c, 'FAILED')">发测试</button>
              <button class="btn btn-sm" @click="toggle(c)">{{ c.enabled ? '停用' : '启用' }}</button>
              <button class="btn btn-sm" @click="openEdit(c)">编辑</button>
              <button class="btn btn-sm danger" @click="removeChannel(c)">删除</button>
            </div>
          </td>
        </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="channel-empty" role="status">
      还没有渠道。企业微信群里加一个「群机器人」，把它的 Webhook 地址粘过来就行。
    </div>
  </div>

  <!-- 模板 -->
  <div class="card">
    <div class="card-head">
      <div>
        <div class="card-title">
          推送内容
          <span v-if="tplDirty" class="pill warn dirty-pill" role="status">有未保存修改</span>
        </div>
        <div class="card-sub">占位符用大括号，发出去时替换成这次运行的真实数据。</div>
      </div>
      <button type="button" class="btn btn-primary" :disabled="busy || tplLoading || !tpl" @click="saveTpl">{{ busy ? '保存中…' : '保存模板' }}</button>
    </div>

    <div v-if="tplErr" class="warn-box err-box" role="alert">
      <span class="pill err"><span class="dot" />模板读取失败</span>
      <p class="error-detail small">{{ tplErr }}{{ tpl ? '（下面仍显示上次成功读取的模板，可能是旧值）' : '' }}</p>
      <button type="button" class="btn btn-sm" :disabled="tplLoading" @click="refreshTemplate">{{ tplLoading ? '重试中…' : '重试' }}</button>
    </div>

    <div v-if="tplLoading && !tpl" class="channel-empty" role="status">正在读取模板…</div>

    <template v-else-if="tpl">
    <!-- 场景开关：直接取同一次 GET /api/notify/template 返回的 on_fail/on_all/on_change -->
    <div class="scenes">
      <label class="sw"><input type="checkbox" v-model="onFail" /><span>运行失败时推送</span></label>
      <label class="sw"><input type="checkbox" v-model="onAll" /><span>成功后也推送</span></label>
      <label class="sw"><input type="checkbox" v-model="onChange" /><span>变更队列抓到单据时推送</span></label>
      <span class="small muted">任务详情里还能单独选择「仅失败 / 成功也发 / 不发送」，任务上的设置优先。</span>
    </div>

    <div class="segmented">
      <button class="seg" type="button" :class="{ on: scene === 'fail' }" :aria-pressed="scene === 'fail'" @click="selectScene('fail')">失败通知</button>
      <button class="seg" type="button" :class="{ on: scene === 'all' }" :aria-pressed="scene === 'all'" @click="selectScene('all')">成功通知</button>
      <button class="seg" type="button" :class="{ on: scene === 'change' }" :aria-pressed="scene === 'change'" @click="selectScene('change')">变更通知</button>
    </div>

    <div class="grid2">
      <div>
        <label class="field"><span>标题</span>
          <input v-if="scene === 'fail'" class="input" v-model="titleFail" @input="onPreviewInput" />
          <input v-else-if="scene === 'all'" class="input" v-model="titleAll" @input="onPreviewInput" />
          <input v-else class="input" v-model="titleChange" @input="onPreviewInput" />
        </label>
        <label class="field"><span>正文</span>
          <textarea v-if="scene === 'fail'" class="textarea" rows="9" v-model="bodyFail" @input="onPreviewInput" />
          <textarea v-else-if="scene === 'all'" class="textarea" rows="9" v-model="bodyAll" @input="onPreviewInput" />
          <textarea v-else class="textarea" rows="9" v-model="bodyChange" @input="onPreviewInput" />
        </label>
        <div class="tokens">
          <button v-for="t in tpl?.tokens || []" :key="t[0]" class="tok" :title="t[1]" @click="insertToken(t[0])">{{ t[0] }}</button>
        </div>
      </div>
      <div>
        <div class="preview-head">
          预览（用一条假的运行数据渲染）
          <span v-if="previewBusy" class="small muted" role="status">正在更新…</span>
        </div>
        <!-- FE-07：错误单独成块 role=alert，不写进 previewOut 冒充正常预览正文 -->
        <div v-if="previewErr" class="preview-err" role="alert">
          <span class="pill err"><span class="dot" />预览失败</span>
          <p class="error-detail small">{{ previewErr }}</p>
        </div>
        <div v-if="previewOut" class="preview-label small muted">
          {{ previewErr ? '上次成功的预览（当前输入没有渲染成功）' : '预览结果' }}
        </div>
        <pre class="preview" :class="{ stale: !!previewErr }" :aria-busy="previewBusy">{{ previewOut || (previewErr ? '暂无可用的成功预览' : '改动左侧内容后会在这里实时预览') }}</pre>
      </div>
    </div>
    </template>
  </div>

  <!-- 发送记录 -->
  <div class="card">
    <div class="card-head">
      <div>
        <div class="card-title">发送记录</div>
        <div class="card-sub">最近 100 次，成功 {{ logsErr && !logs.length ? '—' : okCount }} 条。推送失败不会影响同步本身。</div>
      </div>
      <button type="button" class="btn" :disabled="logsLoading || tplLoading || channelsLoading" @click="refreshAll">{{ logsLoading || tplLoading || channelsLoading ? '刷新中…' : '刷新' }}</button>
    </div>
    <div v-if="logsErr && logs.length" class="warn-box err-box" role="alert">
      <span class="pill err"><span class="dot" />刷新失败</span>
      <p class="error-detail small">{{ logsErr }}（以下为上次成功加载的发送记录）</p>
      <button type="button" class="btn btn-sm" :disabled="logsLoading" @click="reloadLogs">{{ logsLoading ? '重试中…' : '重试' }}</button>
    </div>
    <div class="tbl-scroll">
      <table class="tbl">
        <thead><tr><th>时间</th><th>渠道</th><th>事件</th><th>结果</th><th>耗时</th><th>返回</th></tr></thead>
        <tbody>
          <tr v-if="logsLoading && !logs.length"><td colspan="6" class="empty" role="status">正在读取发送记录…</td></tr>
          <tr v-else-if="logsErr && !logs.length"><td colspan="6" class="empty" role="alert">
            发送记录读取失败：{{ logsErr }}
            <button type="button" class="btn btn-sm" :disabled="logsLoading" @click="reloadLogs">重试</button>
          </td></tr>
          <tr v-else-if="!logs.length"><td colspan="6" class="empty">还没有发送记录</td></tr>
          <template v-else>
            <tr v-for="l in logs" :key="l.id">
              <td class="small">{{ fmtTime(l.at) }}</td>
              <td>{{ l.channel }}</td>
              <td class="small">{{ l.event === 'run' ? '任务结束' : l.event === 'change' ? '变更队列' : '测试' }}</td>
              <td><span class="pill" :class="l.ok ? 'ok' : 'err'">{{ l.ok ? '成功' : '失败' }}</span></td>
              <td class="small">{{ l.ms }}ms</td>
              <td class="small clip" :title="l.body">{{ l.body }}</td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </div>

  <!-- 渠道编辑弹层 -->
  <div v-if="editOpen" class="overlay" v-sheet="requestClose" @click.self="requestClose">
    <div class="sheet wide">
      <div class="sheet-head">
        <div>
          <h2>{{ editing.id ? '编辑渠道' : '新增渠道' }}</h2>
          <p class="sub">保存后可以点「发送测试」验证，失败原因会原样显示在页面顶部</p>
        </div>
        <div class="spacer" />
        <button type="button" class="btn btn-ghost btn-sm" :disabled="closingBlocked()" @click="requestClose">关闭</button>
      </div>
      <div class="sheet-body">
      <fieldset class="plain-fieldset" :disabled="savingChannel">
      <div class="grid2">
        <label class="field"><span>名称</span>
          <input class="input" v-model="editing.name" placeholder="例如：财务-数据同步群" />
        </label>
        <label class="field"><span>类型</span>
          <select class="select" v-model="editing.kind">
            <option value="wecom">企业微信群机器人（推荐，最简单）</option>
            <option value="wecomapp">企业微信自建应用</option>
            <option value="wechat">微信公众号</option>
            <option value="webhook">通用 Webhook（钉钉 / 飞书 / 自建）</option>
          </select>
        </label>
      </div>

      <label v-if="['wecom', 'webhook'].includes(editing.kind || '')" class="field">
        <span>Webhook 地址</span>
        <input class="input" v-model="editing.webhook" placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..." />
      </label>

      <template v-if="editing.kind === 'wecomapp' || editing.kind === 'wechat'">
        <div class="grid2">
          <label class="field"><span>{{ editing.kind === 'wechat' ? 'AppID' : '企业 ID（corpID）' }}</span>
            <input class="input" v-model="editing.appid" />
          </label>
          <label class="field"><span>{{ editing.kind === 'wechat' ? 'AppSecret' : '应用 Secret' }}</span>
            <input class="input" type="password" v-model="editing.secret" :placeholder="editing.has_secret ? '已保存，留空表示不修改' : ''" />
          </label>
        </div>
        <div class="grid2">
          <label class="field" v-if="editing.kind === 'wecomapp'"><span>AgentId</span>
            <input class="input" v-model="editing.agent" placeholder="1000002" />
          </label>
          <label class="field" v-if="editing.kind === 'wecomapp'"><span>接收人（企业微信 userid）</span>
            <input class="input" v-model="editing.openid" placeholder="留空 = 应用可见范围内所有人" />
          </label>
          <label class="field" v-if="editing.kind === 'wechat'"><span>模板 ID</span>
            <input class="input" v-model="editing.template" placeholder="公众号后台的模板 id" />
          </label>
          <label class="field" v-if="editing.kind === 'wechat'"><span>接收人 openid</span>
            <input class="input" v-model="editing.openid" />
          </label>
        </div>
        <div class="small muted" style="margin:-4px 0 10px">
          公众号要事先在后台建一个模板，字段用 first / keyword1 / keyword2 / remark 四个，
          分别对应「标题 / 状态 / 摘要 / 正文」。
        </div>
      </template>

      <label class="field" v-if="editing.kind === 'wecom'"><span>@ 提醒</span>
        <input class="input" v-model="editing.mention" placeholder="填 @all 提醒所有人，或填 userid 多个用逗号分隔" />
      </label>

      <label class="field"><span>备注</span>
        <input class="input" v-model="editing.remark" placeholder="写给自己看，比如这个群由谁维护" />
      </label>

      <label class="sw"><input type="checkbox" :checked="editing.enabled !== false" @change="editing.enabled = ($event.target as HTMLInputElement).checked" /><span>启用这个渠道</span></label>
      </fieldset>
      <div v-if="formErr" ref="formErrEl" class="field-err form-err" role="alert" tabindex="-1">{{ formErr }}</div>
      </div>

      <div class="sheet-foot">
        <button type="button" class="btn" :disabled="closingBlocked()" @click="requestClose">取消</button>
        <button type="button" class="btn btn-primary" :disabled="savingChannel" @click="saveChannel">{{ savingChannel ? '保存中…' : '保存' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.card { margin-bottom: 16px; }
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 12px; }
.card-title { font-size: var(--fs-lg); font-weight: 650; color: var(--ink-1); }
.card-sub { font-size: var(--fs-md); color: var(--ink-3); margin-top: 3px; max-width: 720px; }

.scenes { display: flex; flex-wrap: wrap; align-items: center; gap: 18px; padding: 12px 14px; margin-bottom: 12px;
  border-radius: var(--r-panel, 14px); background: var(--surface-2, #f7f8fc); border: 1px solid var(--line, #e6e8f0); }
.sw { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); color: var(--ink-2); cursor: pointer; }
.sw input { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }
.sw input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.tbl { width: 100%; border-collapse: separate; border-spacing: 0 6px; }
.tbl th { text-align: left; color: var(--ink-3); }
.tbl td { background: var(--surface-2, #f7f8fc); color: var(--ink-1); }
.tbl tbody tr { transition: transform .12s ease; }
.tbl tbody tr:hover td { background: var(--surface-3, #eef1f8); }
.tbl tbody tr:active { transform: scale(.997); }
.empty { text-align: center; color: var(--ink-3); padding: 26px 10px !important; }
.mono { font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
.clip { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.notify-table .ops { flex-wrap: nowrap; }
.notify-table { table-layout: fixed; }
.notify-table td:nth-child(2),
.notify-table td:nth-child(4) { white-space: nowrap; }
.url-clip { display: block; max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.channel-empty { padding: 30px 12px; text-align: center; color: var(--muted); line-height: 1.7; overflow-wrap: anywhere; }
.tbl-scroll {
  position: relative; /* 防止内部横滚表的 scrollWidth 汇总到 main.view */
  max-width: 100%;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
}
.small { font-size: var(--fs-sm); }
.muted { color: var(--ink-3); }
.ops { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
/* 768/390 的可用宽只有 676/314：给表格一个列宽预算，让类型/状态/操作保持单行，
   需要时在 .tbl-scroll 内横滚，而不是把中文列压成每行一个字（行高 162px）。 */
@media (max-width: 900px) {
  .notify-table { min-width: 860px; }
}


.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
@media (max-width: 900px) { .grid2 { grid-template-columns: 1fr; } }
.field { display: block; margin-bottom: 12px; }
.field > span { display: block; font-size: var(--fs-md); color: var(--ink-3); margin-bottom: 6px; }
.textarea { width: 100%; font-family: inherit; font-size: var(--fs-md); line-height: 1.6; padding: 10px 12px;
  border-radius: var(--r-input, 11px); border: 1px solid var(--line, #e2e6ef); background: #fff; color: var(--ink-1); resize: vertical; }
.textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

.tokens { display: flex; flex-wrap: wrap; gap: 6px; }
.tok { border: 1px solid var(--line, #e2e6ef); background: #fff; border-radius: var(--r-capsule); padding: 3px 10px; font-size: var(--fs-sm);
  color: var(--ink-2); cursor: pointer; transition: background-color .14s ease, color .14s ease, box-shadow .14s ease; }
.tok:hover { border-color: var(--accent); color: var(--accent); }
.tok:active { transform: scale(.97); }
.tok:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.preview-head { font-size: var(--fs-md); color: var(--ink-3); margin-bottom: 6px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.preview-label { margin-bottom: 4px; }
.preview-err {
  display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap;
  margin-bottom: 8px; padding: 9px 11px; border-radius: var(--r-md, 14px);
  background: rgba(208, 59, 87, 0.07); border: 1px solid rgba(208, 59, 87, 0.22);
}
.preview-err .error-detail { flex: 1 1 200px; }
.preview { margin: 0; min-height: 220px; max-height: 320px; overflow: auto; padding: 12px 14px; font-size: var(--fs-md); line-height: 1.7;
  border-radius: var(--r-panel, 14px); background: var(--surface-2, #f7f8fc); border: 1px solid var(--line, #e6e8f0);
  color: var(--ink-1); font-family: inherit; white-space: pre-wrap; }
.preview.stale { border-style: dashed; }

.warn-box { padding: 10px 12px; border-radius: var(--r-md); background: #fff4f2; color: #9b2c2c; font-size: var(--fs-md); margin-bottom: 12px; }
.warn-box.err-box { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
.warn-box.err-box .btn { flex: none; }
.error-detail {
  margin: 0; flex: 1 1 240px; min-width: 0;
  overflow-wrap: anywhere; word-break: break-word; white-space: normal;
  line-height: 1.55; color: var(--err-ink);
}
.dirty-pill { margin-left: 6px; vertical-align: middle; }
.plain-fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.form-err {
  align-items: flex-start; line-height: 1.5; overflow-wrap: anywhere;
  white-space: normal; padding: 8px 10px; border-radius: 10px;
  background: rgba(208, 59, 87, 0.07); border: 1px solid rgba(208, 59, 87, 0.2);
}
.form-err:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  * { animation-duration: .001ms !important; transition-duration: .001ms !important; }
}
/* FE-01：LGD 恒浅色，这里不再保留 @media (prefers-color-scheme: dark) 深色背景覆盖；
   深色系统偏好下仍使用上面的浅色基础样式（白底深字），避免“深底深字”。 */
@media (max-width: 1024px) {
  .tok { min-height: 34px; padding-top: 7px; padding-bottom: 7px; }
}
</style>
