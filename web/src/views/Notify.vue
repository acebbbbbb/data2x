<script setup lang="ts">
// 推送设置：渠道 + 模板 + 场景开关 + 发送记录。
// 一个页面解决「发给谁、什么时候发、发成什么样」——分开就又要来回切。
import { computed, onMounted, ref } from 'vue'
import { api, type NotifyChannel, type NotifyLog, type NotifyTemplate, fmtTime } from '../api'
import { confirmDialog, toast, toastError } from '../lib/feedback'

const channels = ref<NotifyChannel[]>([])
const logs = ref<NotifyLog[]>([])
const tpl = ref<NotifyTemplate | null>(null)
const busy = ref(false)
const err = ref('')
const actionErr = ref('')
const formErr = ref('')

const onFail = ref(true)
const onAll = ref(false)
const onChange = ref(false)

// 编辑中的渠道
const editOpen = ref(false)
const editing = ref<Partial<NotifyChannel> & { secret?: string }>({})

const titleFail = ref('')
const bodyFail = ref('')
const titleAll = ref('')
const bodyAll = ref('')
const titleChange = ref('')
const bodyChange = ref('')
const scene = ref<'fail' | 'all' | 'change'>('fail')
const previewOut = ref('')

const KIND_NAME: Record<string, string> = {
  wecom: '企业微信群机器人',
  wecomapp: '企业微信自建应用',
  wechat: '微信公众号',
  webhook: '通用 Webhook',
}

async function load() {
  err.value = ''
  try {
    channels.value = await api.notify.channels()
    logs.value = await api.notify.logs()
    const t = await api.notify.template()
    tpl.value = t
    titleFail.value = t.title
    bodyFail.value = t.body
    const d = t.defaults || {}
    titleAll.value = d.title_all || t.title
    bodyAll.value = d.body_all || t.body
    titleChange.value = d.title_change || ''
    bodyChange.value = d.body_change || ''
    onFail.value = await sceneOn('fail')
    onAll.value = await sceneOn('all')
    onChange.value = await sceneOn('change')
  } catch (e: any) {
    err.value = e?.message || String(e)
  }
}

/** 场景开关存在 setting 表里，get 模板接口顺手回传（没有就按默认） */
async function sceneOn(k: string): Promise<boolean> {
  const t: any = await api.notify.template()
  const v = t[`on_${k}`]
  if (typeof v === 'boolean') return v
  return k === 'fail'
}

function openNew() {
  editing.value = { name: '', kind: 'wecom', webhook: '', enabled: true, mention: '', remark: '' }
  formErr.value = ''
  editOpen.value = true
}
function openEdit(c: NotifyChannel) {
  editing.value = { ...c, secret: '' }
  formErr.value = ''
  editOpen.value = true
}

async function saveChannel() {
  const e = editing.value
  formErr.value = ''
  if (!e.name?.trim()) {
    formErr.value = '先给渠道起个名字'
    toast('先给渠道起个名字', 'warning')
    return
  }
  busy.value = true
  try {
    const body: any = {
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
    await load()
    toast('渠道已保存')
  } catch (x: any) {
    formErr.value = x?.message || '保存失败'
    toastError(x, '保存失败')
  } finally {
    busy.value = false
  }
}

async function toggle(c: NotifyChannel) {
  try {
    await api.notify.updateChannel(c.id, { ...c, enabled: !c.enabled, secret: '' })
    await load()
    toast(`${c.name}：已${c.enabled ? '停用' : '启用'}`)
  } catch (e: any) {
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
    await load()
    toast(`已删除渠道「${c.name}」`)
  } catch (e: any) {
    actionErr.value = e?.message || '删除失败'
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
    await load()
  } catch (e: any) {
    toastError(e, '发送失败')
  } finally {
    testing.value = 0
  }
}

async function saveTpl() {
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
    toast('模板已保存，下一轮就生效')
  } catch (e: any) {
    toastError(e, '保存失败')
  } finally {
    busy.value = false
  }
}

async function doPreview() {
  const t = scene.value === 'fail' ? titleFail.value : scene.value === 'all' ? titleAll.value : titleChange.value
  const b = scene.value === 'fail' ? bodyFail.value : scene.value === 'all' ? bodyAll.value : bodyChange.value
  try {
    const r = await api.notify.preview(t, b, scene.value === 'fail' ? 'FAILED' : 'SUCCEEDED')
    previewOut.value = r.rendered
  } catch (e: any) {
    previewOut.value = e?.message || '预览失败'
  }
}

function insertToken(tk: string) {
  if (scene.value === 'fail') bodyFail.value += tk
  else if (scene.value === 'all') bodyAll.value += tk
  else bodyChange.value += tk
  doPreview()
}

const okCount = computed(() => logs.value.filter(l => l.ok).length)
onMounted(load)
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

    <div v-if="err" class="warn-box" role="alert">{{ err }}</div>
    <div v-if="actionErr" class="warn-box" role="alert">
      {{ actionErr }}
      <button type="button" class="btn btn-sm btn-ghost" style="margin-left:8px" @click="actionErr = ''">知道了</button>
    </div>

    <!-- 场景开关 -->
    <div class="scenes">
      <label class="sw"><input type="checkbox" v-model="onFail" /><span>运行失败时推送</span></label>
      <label class="sw"><input type="checkbox" v-model="onAll" /><span>成功后也推送</span></label>
      <label class="sw"><input type="checkbox" v-model="onChange" /><span>变更队列抓到单据时推送</span></label>
      <span class="small muted">任务详情里还能单独选择「仅失败 / 成功也发 / 不发送」，任务上的设置优先。</span>
    </div>

    <!-- 渠道列表 -->
    <div v-if="channels.length" class="tbl-scroll">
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
        <div class="card-title">推送内容</div>
        <div class="card-sub">占位符用大括号，发出去时替换成这次运行的真实数据。</div>
      </div>
      <button class="btn btn-primary" :disabled="busy" @click="saveTpl">保存模板</button>
    </div>

    <div class="segmented">
      <button class="seg" type="button" :class="{ on: scene === 'fail' }" :aria-pressed="scene === 'fail'" @click="scene = 'fail'; doPreview()">失败通知</button>
      <button class="seg" type="button" :class="{ on: scene === 'all' }" :aria-pressed="scene === 'all'" @click="scene = 'all'; doPreview()">成功通知</button>
      <button class="seg" type="button" :class="{ on: scene === 'change' }" :aria-pressed="scene === 'change'" @click="scene = 'change'; doPreview()">变更通知</button>
    </div>

    <div class="grid2">
      <div>
        <label class="field"><span>标题</span>
          <input v-if="scene === 'fail'" class="input" v-model="titleFail" @input="doPreview" />
          <input v-else-if="scene === 'all'" class="input" v-model="titleAll" @input="doPreview" />
          <input v-else class="input" v-model="titleChange" @input="doPreview" />
        </label>
        <label class="field"><span>正文</span>
          <textarea v-if="scene === 'fail'" class="textarea" rows="9" v-model="bodyFail" @input="doPreview" />
          <textarea v-else-if="scene === 'all'" class="textarea" rows="9" v-model="bodyAll" @input="doPreview" />
          <textarea v-else class="textarea" rows="9" v-model="bodyChange" @input="doPreview" />
        </label>
        <div class="tokens">
          <button v-for="t in tpl?.tokens || []" :key="t[0]" class="tok" :title="t[1]" @click="insertToken(t[0])">{{ t[0] }}</button>
        </div>
      </div>
      <div>
        <div class="preview-head">预览（用一条假的运行数据渲染）</div>
        <pre class="preview">{{ previewOut || '改动左侧内容后会在这里实时预览' }}</pre>
      </div>
    </div>
  </div>

  <!-- 发送记录 -->
  <div class="card">
    <div class="card-head">
      <div>
        <div class="card-title">发送记录</div>
        <div class="card-sub">最近 100 次，成功 {{ okCount }} 条。推送失败不会影响同步本身。</div>
      </div>
      <button class="btn" @click="load">刷新</button>
    </div>
    <div class="tbl-scroll">
      <table class="tbl">
        <thead><tr><th>时间</th><th>渠道</th><th>事件</th><th>结果</th><th>耗时</th><th>返回</th></tr></thead>
        <tbody>
          <tr v-if="!logs.length"><td colspan="6" class="empty">还没有发送记录</td></tr>
          <tr v-for="l in logs" :key="l.id">
            <td class="small">{{ fmtTime(l.at) }}</td>
            <td>{{ l.channel }}</td>
            <td class="small">{{ l.event === 'run' ? '任务结束' : l.event === 'change' ? '变更队列' : '测试' }}</td>
            <td><span class="pill" :class="l.ok ? 'ok' : 'err'">{{ l.ok ? '成功' : '失败' }}</span></td>
            <td class="small">{{ l.ms }}ms</td>
            <td class="small clip" :title="l.body">{{ l.body }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- 渠道编辑弹层 -->
  <div v-if="editOpen" class="overlay" v-sheet @click.self="editOpen = false">
    <div class="sheet wide">
      <div class="sheet-head">
        <div>
          <h2>{{ editing.id ? '编辑渠道' : '新增渠道' }}</h2>
          <p class="sub">保存后可以点「发送测试」验证，失败原因会原样显示在页面顶部</p>
        </div>
        <div class="spacer" />
        <button class="btn btn-ghost btn-sm" @click="editOpen = false">关闭</button>
      </div>
      <div class="sheet-body">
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
      <div v-if="formErr" class="field-err" role="alert">{{ formErr }}</div>
      </div>

      <div class="sheet-foot">
        <button class="btn" @click="editOpen = false">取消</button>
        <button class="btn btn-primary" :disabled="busy" @click="saveChannel">保存</button>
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

.preview-head { font-size: var(--fs-md); color: var(--ink-3); margin-bottom: 6px; }
.preview { margin: 0; min-height: 220px; max-height: 320px; overflow: auto; padding: 12px 14px; font-size: var(--fs-md); line-height: 1.7;
  border-radius: var(--r-panel, 14px); background: var(--surface-2, #f7f8fc); border: 1px solid var(--line, #e6e8f0);
  color: var(--ink-1); font-family: inherit; white-space: pre-wrap; }

.warn-box { padding: 10px 12px; border-radius: var(--r-md); background: #fff4f2; color: #9b2c2c; font-size: var(--fs-md); margin-bottom: 12px; }
@media (prefers-reduced-motion: reduce) {
  * { animation-duration: .001ms !important; transition-duration: .001ms !important; }
}
@media (prefers-color-scheme: dark) {
  .textarea { background: #0e172b; color: var(--ink); border-color: rgba(255, 255, 255, 0.14); }
  .tok { background: rgba(255, 255, 255, 0.07); border-color: var(--line); color: var(--ink-2); }
  .tok:hover { border-color: var(--accent); color: var(--accent); }
  .preview { background: var(--surface); color: var(--ink); border-color: var(--line); }
  .warn-box { background: rgba(255, 112, 136, 0.12); color: var(--err-ink); }
}
@media (max-width: 1024px) {
  .tok { min-height: 34px; padding-top: 7px; padding-bottom: 7px; }
}
</style>
