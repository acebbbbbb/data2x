<script setup lang="ts">
import AppIcon from '../components/AppIcon.vue'
import { computed, onMounted, reactive, ref } from 'vue'
import { api, type Connection } from '../api'

const list = ref<Connection[]>([])
const err = ref('')
const show = ref(false)
const editing = ref<Connection | null>(null)
const testing = ref<number | null>(null)
const testMsg = ref<Record<number, { ok: boolean; text: string }>>({})
const schemas = ref<{ conn: Connection; names: string[] } | null>(null)

const blank = () => ({ name: '', kind: 'hana', host: '', port: 30015, database: '', username: '', password: '', remark: '' })
const form = reactive(blank())

const kindMeta: Record<string, { label: string; port: number; color: string }> = {
  hana: { label: 'SAP HANA', port: 30015, color: '#2f6bff' },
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
  show.value = true
}
function openEdit(c: Connection) {
  editing.value = c
  Object.assign(form, {
    name: c.name, kind: c.kind, host: c.host, port: c.port,
    database: c.database ?? '', username: c.username, password: '', remark: c.remark ?? '',
  })
  show.value = true
}
function onKind() {
  form.port = kindMeta[form.kind]?.port ?? 3306
}
async function save() {
  try {
    const body = { ...form, database: form.database || null, remark: form.remark || null }
    if (editing.value) await api.conns.update(editing.value.id, body)
    else await api.conns.create(body)
    show.value = false
    await load()
  } catch (e: any) { alert(e.message) }
}
async function remove(c: Connection) {
  if (!confirm(`删除连接「${c.name}」？`)) return
  try { await api.conns.remove(c.id); await load() } catch (e: any) { alert(e.message) }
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
  try {
    const names = await api.conns.schemas(c.id)
    schemas.value = { conn: c, names }
  } catch (e: any) { alert(e.message) }
}
const count = computed(() => list.value.length)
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

      <div v-if="err" class="empty"><span class="pill err"><span class="dot" />{{ err }}</span></div>

      <div class="grid grid-3" v-else-if="list.length">
        <div v-for="c in list" :key="c.id" class="card" style="padding:16px">
          <div class="row" style="gap:9px">
            <span class="dot-lg" :style="{ background: kindMeta[c.kind]?.color }" />
            <div class="grow">
              <div style="font-weight:600">{{ c.name }}</div>
              <div class="small muted">{{ kindMeta[c.kind]?.label }} · {{ c.host }}:{{ c.port }}</div>
            </div>
            <span class="tag">{{ c.database || '—' }}</span>
          </div>

          <div class="small muted" style="margin:10px 0 12px; min-height:16px">
            <span v-if="testMsg[c.id]" :style="{ color: testMsg[c.id].ok ? 'var(--ok-ink)' : 'var(--err-ink)' }">{{ testMsg[c.id].text }}</span>
            <span v-else>{{ c.username }}{{ c.remark ? ' · ' + c.remark : '' }}</span>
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
        </div>
        <div class="sheet-foot">
          <button class="btn" @click="show = false">取消</button>
          <button class="btn btn-primary" @click="save">保存</button>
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
</style>