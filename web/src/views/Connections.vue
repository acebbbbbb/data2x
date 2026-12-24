<script setup lang="ts">
import AppIcon from '../components/AppIcon.vue'
import { computed, onMounted, reactive, ref } from 'vue'
import { api, type Connection } from '../api'
import { confirmDialog, toast, toastError } from '../lib/feedback'

const list = ref<Connection[]>([])
const err = ref('')
const actionErr = ref('')
const show = ref(false)
const editing = ref<Connection | null>(null)
const formErr = ref('')
const testing = ref<number | null>(null)
const saving = ref(false)
const testMsg = ref<Record<number, { ok: boolean; text: string }>>({})
const schemas = ref<{ conn: Connection; names: string[] } | null>(null)

const blank = () => ({
  name: '', kind: 'hana', host: '', port: 30015, database: '', username: '', password: '', remark: '',
  // Doris 目标端安全配置（DATA-01/SEC-04）：默认 HTTPS + 校验证书；明文 HTTP 必须显式选择。
  doris_scheme: 'https', doris_tls_verify: true, doris_be_hosts: '', doris_ca_pem: '',
  // DATA-02：Data API 只读边界 = 启用开关 + 独立只读凭据（不复用同步主账号）。
  data_readonly: false, data_ro_username: '', data_ro_password: '',
})
const form = reactive(blank())

const kindMeta: Record<string, { label: string; port: number; color: string }> = {
  hana: { label: 'SAP HANA', port: 30015, color: '#526f5d' },
  mysql: { label: 'MySQL', port: 3306, color: '#b87500' },
  doris: { label: 'Doris', port: 9030, color: '#0f9d68' },
}

async function load() {
  try {
    list.value = await api.conns.list()
    err.value = ''
  } catch (e: any) { err.value = e.message }
}
onMounted(load)

function openNew() {
  editing.value = null
  Object.assign(form, blank())
  formErr.value = ''
  show.value = true
}
function openEdit(c: Connection) {
  editing.value = c
  formErr.value = ''
  Object.assign(form, {
    name: c.name, kind: c.kind, host: c.host, port: c.port,
    database: c.database ?? '', username: c.username, password: '', remark: c.remark ?? '',
    doris_scheme: c.doris_scheme ?? 'https',
    doris_tls_verify: c.doris_tls_verify ?? true,
    doris_be_hosts: c.doris_be_hosts ?? '',
    doris_ca_pem: c.doris_ca_pem ?? '',
    data_readonly: c.data_readonly ?? false,
    data_ro_username: c.data_ro_username ?? '',
    data_ro_password: '',
  })
  show.value = true
}
function onKind() {
  form.port = kindMeta[form.kind]?.port ?? 3306
}
async function save() {
  if (saving.value) return
  formErr.value = ''
  saving.value = true
  try {
    const body = {
      ...form,
      database: form.database || null,
      remark: form.remark || null,
      // 空串 = 显式清空（PUT 里 null/缺省表示“不修改”，所以这里必须发空串）。
      doris_be_hosts: form.doris_be_hosts || '',
      doris_ca_pem: form.doris_ca_pem || '',
      data_ro_username: form.data_ro_username.trim(),
      // 空口令 = 不修改已保存口令；没有用户名时一并清空口令。
      data_ro_password: form.data_ro_username.trim() ? (form.data_ro_password || undefined) : '',
    }
    if (editing.value) await api.conns.update(editing.value.id, body)
    else await api.conns.create(body)
    show.value = false
    await load()
    toast(editing.value ? '连接已更新' : '连接已创建')
  } catch (e: any) {
    formErr.value = e?.message || '保存失败'
    toastError(e, '保存失败')
  } finally {
    saving.value = false
  }
}
async function remove(c: Connection) {
  const ok = await confirmDialog({
    title: `删除连接「${c.name}」？`,
    message: '删除后，引用该连接的任务与 Data API 只读访问将无法再使用这个数据源；此操作不可撤销。',
    detail: '如果还有同步任务在使用它，请先把任务改到其它连接再删除。',
    danger: true,
    confirmText: '删除',
    cancelText: '取消',
  })
  if (!ok) return
  actionErr.value = ''
  try {
    await api.conns.remove(c.id)
    await load()
    toast(`已删除连接「${c.name}」`)
  } catch (e: any) {
    actionErr.value = e?.message || '删除失败'
    toastError(e, '删除失败')
  }
}
async function test(c: Connection) {
  testing.value = c.id
  testMsg.value[c.id] = { ok: true, text: '连接中…' }
  try {
    const r = await api.conns.test(c.id)
    testMsg.value[c.id] = { ok: r.ok, text: r.ok ? `${r.server} · ${r.elapsed_ms}ms` : r.message }
  } catch (e: any) {
    testMsg.value[c.id] = { ok: false, text: e.message }
  } finally { testing.value = null }
}
async function browse(c: Connection) {
  actionErr.value = ''
  try {
    const names = await api.conns.schemas(c.id)
    schemas.value = { conn: c, names }
  } catch (e: any) {
    actionErr.value = e?.message || '读取 Schema 失败'
    toastError(e, '读取 Schema 失败')
  }
}
const count = computed(() => list.value.length)
/** 当前表单处于不安全的 Doris 传输配置（明文 HTTP 或关闭证书校验）时给出醒目提示。 */
const dorisRisk = computed(() => {
  if (form.kind !== 'doris') return ''
  const risks: string[] = []
  if (form.doris_scheme === 'http') risks.push('明文 HTTP：Stream Load 的账号、密码与数据会以明文在网络上传输')
  if (!form.doris_tls_verify) risks.push('已关闭证书校验：无法识别伪造/中间人节点（仅限开发自签调试）')
  return risks.length ? `⚠ ${risks.join('；')}。生产环境请使用 HTTPS 并开启证书校验。` : ''
})
</script>

<template>
  <div class="col">
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">数据源连接 · {{ count }}</div>
          <div class="card-sub">HANA 与 MySQL 作为源端，Doris 作为目标端；密码仅存本机 SQLite</div>
        </div>
        <div class="spacer" />
        <button class="btn btn-primary" @click="openNew">
          <AppIcon name="plus" :size="14" />
          新增连接
        </button>
      </div>

      <div v-if="actionErr" class="notice-inline err" role="alert">
        <span class="pill err"><span class="dot" />操作失败</span>
        <span class="small">{{ actionErr }}</span>
        <button type="button" class="btn btn-sm btn-ghost" @click="actionErr = ''">知道了</button>
      </div>

      <div v-if="err" class="empty"><span class="pill err"><span class="dot" />{{ err }}</span></div>

      <div class="grid grid-3" v-else-if="list.length">
        <div v-for="c in list" :key="c.id" class="card" style="padding:16px">
          <div class="row" style="gap:9px">
            <span class="dot-lg" aria-hidden="true" :style="{ background: kindMeta[c.kind]?.color }" />
            <div class="grow">
              <div style="font-weight:600">{{ c.name }}</div>
              <div class="small muted">{{ kindMeta[c.kind]?.label }} · {{ c.host }}:{{ c.port }}</div>
            </div>
            <span class="tag">{{ c.database || '—' }}</span>
            <span v-if="c.data_readonly" class="tag" title="Data API 只使用该连接的专属只读账号；同步任务仍用主账号">Data API 只读</span>
            <span v-if="c.data_readonly && !c.data_ro_username" class="pill err" title="已勾选启用但缺少专属只读账号；Data API 会拒绝此连接">缺只读凭据</span>
            <span v-if="c.kind === 'doris' && c.doris_scheme === 'http'" class="pill err" title="该连接显式使用明文 HTTP 做 Stream Load">HTTP 明文</span>
            <span v-else-if="c.kind === 'doris' && c.doris_tls_verify === false" class="pill warn" title="该连接关闭了 HTTPS 证书校验（仅限开发）">不校验证书</span>
          </div>

          <div class="small muted" style="margin:10px 0 12px; min-height:16px" aria-live="polite">
            <span v-if="testMsg[c.id]" :style="{ color: testMsg[c.id].ok ? 'var(--ok-ink)' : 'var(--err-ink)' }">{{ testMsg[c.id].text }}</span>
            <span v-else>{{ c.username }}{{ c.data_readonly ? ` · 只读账号 ${c.data_ro_username || '未配置'}` : '' }}{{ c.remark ? ' · ' + c.remark : '' }}</span>
          </div>

          <div class="row" style="gap:6px">
            <button class="btn btn-sm" :disabled="testing === c.id" @click="test(c)">{{ testing === c.id ? '…' : '测试' }}</button>
            <button class="btn btn-sm btn-ghost" @click="browse(c)">Schema</button>
            <div class="spacer" />
            <button class="btn btn-sm btn-ghost" @click="openEdit(c)">编辑</button>
            <button class="btn btn-sm btn-ghost" style="color:var(--err-ink)" @click="remove(c)">删除</button>
          </div>
        </div>
      </div>

      <div v-else class="empty">
        <div class="big">还没有数据源</div>
        <div class="small">先添加一个 HANA 或 MySQL 连接，平台会自动读取 Schema / 表 / 字段</div>
        <button class="btn btn-primary btn-sm" style="margin-top:8px" @click="openNew">添加第一个连接</button>
      </div>
    </section>

    <!-- 新增 / 编辑 -->
    <div v-if="show" class="overlay" v-sheet @click.self="show = false">
      <div class="sheet wide">
        <div class="sheet-head">
          <div>
            <h2>{{ editing ? '编辑连接' : '新增连接' }}</h2>
            <p class="sub">保存后会立刻读一次 Schema / 表 / 字段，读不到会告诉你缺什么</p>
          </div>
          <div class="spacer" />
          <button class="btn btn-ghost btn-sm" @click="show = false">关闭</button>
        </div>
        <div class="sheet-body">
        <div class="grid grid-2">
          <label class="field"><span>名称</span><input class="input" v-model="form.name" placeholder="H4P 生产库" /></label>
          <label class="field"><span>类型</span>
            <select class="select" v-model="form.kind" @change="onKind">
              <option value="hana">SAP HANA</option>
              <option value="mysql">MySQL</option>
              <option value="doris">Doris</option>
            </select>
          </label>
          <label class="field"><span>主机</span><input class="input" v-model="form.host" placeholder="192.168.180.6" /></label>
          <label class="field"><span>端口</span><input class="input" type="number" v-model.number="form.port" /></label>
          <label class="field"><span>默认库 / Schema</span><input class="input" v-model="form.database" placeholder="可留空" /></label>
          <label class="field"><span>用户名</span><input class="input" v-model="form.username" /></label>
          <label class="field"><span>密码</span><input class="input" type="password" v-model="form.password" :placeholder="editing ? '留空表示不修改' : ''" /></label>
          <label class="field"><span>备注</span><input class="input" v-model="form.remark" placeholder="可选" /></label>
        </div>
      <div class="row" style="margin-top:14px; gap:10px; align-items:flex-start; padding:10px 12px; border-radius:14px; background:var(--sunken)">
          <input id="conn-data-readonly" type="checkbox" v-model="form.data_readonly" style="margin-top:3px" />
          <label for="conn-data-readonly" class="grow" style="cursor:pointer">
            <span style="font-weight:600">启用 Data API 只读访问（使用下方专属只读账号）</span>
            <div class="small muted" style="margin-top:3px">Data API（<span class="mono">/open</span>、试跑、MCP 只读）只会使用带此标记且配置了独立只读凭据的连接，未勾选或缺少只读凭据一律拒绝（HTTP 400）。同步任务仍用上面的主账号/密码，不受影响。只读边界最终由数据库权限兜底：执行前会校验该只读账号的 <span class="mono">SHOW GRANTS</span>，出现任何写/管理权限即拒绝。</div>
          </label>
        </div>
        <div v-if="form.data_readonly" class="col" style="margin-top:12px; gap:10px">
          <div class="small muted">Data API 专属只读数据库账号（与同步主账号分开；请先在数据库侧创建只授予 SELECT / SHOW VIEW 的账号）</div>
          <div class="grid grid-2">
            <label class="field"><span>只读用户名</span><input class="input" v-model="form.data_ro_username" autocomplete="off" placeholder="如 data2x_ro" /></label>
            <label class="field"><span>只读密码</span><input class="input" type="password" v-model="form.data_ro_password" autocomplete="new-password" :placeholder="editing?.has_data_ro_password ? '已保存，留空表示不修改' : '请输入只读账号密码'" /></label>
          </div>
          <div class="small muted">只读账号复用本连接的主机、端口与默认库。若不使用 Data API，请不要勾选上面的启用项。</div>
        </div>
        <div v-if="form.kind === 'doris'" class="col" style="margin-top:14px; gap:10px">
          <div class="small muted">Doris Stream Load 传输安全</div>
          <div class="grid grid-2">
            <label class="field"><span>协议</span>
              <select class="select" v-model="form.doris_scheme">
                <option value="https">HTTPS（默认，推荐）</option>
                <option value="http">HTTP（仅显式选择才允许明文）</option>
              </select>
            </label>
            <label class="field"><span>证书校验</span>
              <select class="select" v-model="form.doris_tls_verify">
                <option :value="true">校验证书链与主机名（默认）</option>
                <option :value="false">关闭校验（仅开发自签调试，危险）</option>
              </select>
            </label>
            <label class="field" style="grid-column: 1 / -1"><span>允许 307/308 跳转的 BE 主机 / IP（可选）</span>
              <textarea class="textarea" rows="2" v-model="form.doris_be_hosts" placeholder="逗号 / 空格 / 换行分隔，如 be1.internal, 10.0.0.21；FE 主机始终允许，未列出的 BE 一律拒绝"></textarea>
            </label>
            <label v-if="form.doris_scheme === 'https'" class="field" style="grid-column: 1 / -1"><span>额外信任的 CA 证书 PEM（可选，仅 HTTPS）</span>
              <textarea class="textarea mono" rows="3" v-model="form.doris_ca_pem" placeholder="-----BEGIN CERTIFICATE-----&#10;…&#10;-----END CERTIFICATE-----"></textarea>
            </label>
          </div>
          <div v-if="dorisRisk" class="pill err" role="alert" style="height:auto; white-space:normal; border-radius:14px; padding:10px 12px; align-items:flex-start; line-height:1.5">{{ dorisRisk }}</div>
          <div v-else class="small muted">FE 返回的 307/308 Location 只允许跳到 FE 主机或上面显式列出的 BE 主机/IP；HTTPS 不会降级为 HTTP。Location 的 userinfo 仅在 URL 解码后与当前连接配置完全一致时才接受；跳转只取 Location 的主机和端口，实际 PUT 仍使用连接配置里的凭据。</div>
        </div>
        <div v-if="formErr" class="field-err" role="alert" style="margin-top:12px">{{ formErr }}</div>
        </div>
        <div class="sheet-foot">
          <button class="btn" @click="show = false">取消</button>
          <button class="btn btn-primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>

    <!-- Schema 浏览 -->
    <div v-if="schemas" class="overlay" v-sheet @click.self="schemas = null">
      <div class="sheet">
        <div class="sheet-head">
          <h2>{{ schemas.conn.name }} · Schema</h2>
          <div class="spacer" />
          <button class="btn btn-ghost btn-sm" @click="schemas = null">关闭</button>
        </div>
        <div class="sheet-body">
        <div class="row wrap" style="gap:8px">
          <span v-for="s in schemas.names" :key="s" class="tag mono">{{ s }}</span>
          <span v-if="!schemas.names.length" class="muted small">（空）</span>
        </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dot-lg { width: 10px; height: 10px; border-radius: 50%; box-shadow: 0 0 12px currentColor; flex: 0 0 auto; }
.notice-inline {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 10px 12px; border-radius: var(--r-md);
  background: var(--surface-2); border: 1px solid var(--line); margin-bottom: 12px;
}
.notice-inline.err { border-color: rgba(220, 60, 60, 0.28); }
</style>
