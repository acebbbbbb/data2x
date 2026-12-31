<script setup lang="ts">
/**
 * 血缘（v0.8.0）
 *
 * GET /api/lineage → { nodes:[{id,name,kind}], edges:[{from,to}], hint? }
 * 用 SVG 画简易分层 DAG：按依赖深度分列（最长路径），列内按名字排序、垂直居中；
 * 节点按 kind 着色；点节点高亮它（传递闭包意义上的）上下游，其余压暗。
 * 没有数据时不画空白，直接把后端返回的 hint 显示出来（比如「没找到 dbt manifest.json」）。
 */
import { computed, onMounted, ref } from 'vue'
import { api, type LineageNode, type LineageOut } from '../api'

const data = ref<LineageOut | null>(null)
const loading = ref(false)
const err = ref('')
const selected = ref<string | null>(null)

/* ---------- 常量：节点尺寸 / 间距（改这里就够，别在模板里散落数字） ---------- */
const W = 158
const H = 48
const GX = 78
const GY = 16
const PAD = 20

const KIND: Record<string, { label: string; cls: string }> = {
  source: { label: '源表', cls: 'k-source' },
  model: { label: '模型', cls: 'k-model' },
  mv: { label: '视图', cls: 'k-mv' },
  metric: { label: '指标', cls: 'k-metric' },
  other: { label: '其它', cls: 'k-other' },
}
function kindCls(k: string) {
  return KIND[k]?.cls || 'k-other'
}
function kindLabel(k: string) {
  return KIND[k]?.label || '其它'
}
const presentKinds = computed(() => {
  const set = new Set((data.value?.nodes || []).map(n => n.kind))
  return [...set]
})

interface PNode extends LineageNode { x: number; y: number; depth: number }
interface PEdge { from: string; to: string; d: string }

const layout = computed(() => {
  const nodes = data.value?.nodes ?? []
  const edges = data.value?.edges ?? []
  if (!nodes.length) return { nodes: [] as PNode[], edges: [] as PEdge[], width: 0, height: 0, cols: 0 }

  const byId = new Map(nodes.map(n => [n.id, n]))
  const es = edges.filter(e => byId.has(e.from) && byId.has(e.to))

  // Kahn 拓扑 + 最长路径定深度：一条链上越靠后越右移，分叉自然铺开
  const indeg = new Map<string, number>()
  const outs = new Map<string, string[]>()
  nodes.forEach(n => {
    indeg.set(n.id, 0)
    outs.set(n.id, [])
  })
  es.forEach(e => {
    indeg.set(e.to, (indeg.get(e.to) || 0) + 1)
    outs.get(e.from)!.push(e.to)
  })

  const depth = new Map<string, number>()
  nodes.forEach(n => depth.set(n.id, 0))

  const queue = nodes.filter(n => (indeg.get(n.id) || 0) === 0).map(n => n.id)
  const done = new Set<string>()
  while (queue.length) {
    const id = queue.shift()!
    done.add(id)
    for (const to of outs.get(id) || []) {
      depth.set(to, Math.max(depth.get(to) || 0, (depth.get(id) || 0) + 1))
      const left = (indeg.get(to) || 0) - 1
      indeg.set(to, left)
      if (left === 0) queue.push(to)
    }
  }
  // 有环时剩下的节点拓扑排不到：顺延到最后几列，别让它们从图上消失
  if (done.size < nodes.length) {
    let maxD = 0
    depth.forEach(v => (maxD = Math.max(maxD, v)))
    nodes
      .filter(n => !done.has(n.id))
      .forEach((n, i) => depth.set(n.id, maxD + 1 + Math.floor(i / 6)))
  }

  const cols = new Map<number, LineageNode[]>()
  nodes.forEach(n => {
    const d = depth.get(n.id) || 0
    if (!cols.has(d)) cols.set(d, [])
    cols.get(d)!.push(n)
  })
  const keys = [...cols.keys()].sort((a, b) => a - b)
  const maxRows = Math.max(...keys.map(k => cols.get(k)!.length))

  const pos = new Map<string, { x: number; y: number }>()
  keys.forEach((k, ci) => {
    const arr = cols.get(k)!.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    // 列内垂直居中：短列不会被顶到画布最上面，连线的斜率好看很多
    const off = ((maxRows - arr.length) * (H + GY)) / 2
    arr.forEach((n, ri) => pos.set(n.id, { x: PAD + ci * (W + GX), y: PAD + off + ri * (H + GY) }))
  })

  const pnodes: PNode[] = nodes.map(n => {
    const p = pos.get(n.id) || { x: PAD, y: PAD }
    return { ...n, x: p.x, y: p.y, depth: depth.get(n.id) || 0 }
  })
  const pmap = new Map(pnodes.map(n => [n.id, n]))
  const pedges: PEdge[] = es.map(e => {
    const a = pmap.get(e.from)!
    const b = pmap.get(e.to)!
    const x1 = a.x + W
    const y1 = a.y + H / 2
    const x2 = b.x
    const y2 = b.y + H / 2
    const dx = Math.max(30, Math.min(96, (x2 - x1) / 2))
    return { from: e.from, to: e.to, d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}` }
  })

  return {
    nodes: pnodes,
    edges: pedges,
    width: PAD * 2 + keys.length * W + (keys.length - 1) * GX,
    height: PAD * 2 + maxRows * H + (maxRows - 1) * GY,
    cols: keys.length,
  }
})

/* ---------- 点击高亮：上下游传递闭包 ---------- */
const related = computed<Set<string> | null>(() => {
  const sel = selected.value
  if (!sel || !data.value) return null
  const outs = new Map<string, string[]>()
  const ins = new Map<string, string[]>()
  data.value.nodes.forEach(n => {
    outs.set(n.id, [])
    ins.set(n.id, [])
  })
  for (const e of data.value.edges) {
    outs.get(e.from)?.push(e.to)
    ins.get(e.to)?.push(e.from)
  }
  const seen = new Set<string>([sel])
  const walk = (m: Map<string, string[]>) => {
    const q = [sel]
    while (q.length) {
      const id = q.shift()!
      for (const nx of m.get(id) || []) {
        if (!seen.has(nx)) {
          seen.add(nx)
          q.push(nx)
        }
      }
    }
  }
  walk(outs)
  walk(ins)
  return seen
})

function nodeState(n: PNode): string {
  if (!related.value) return ''
  if (n.id === selected.value) return 'sel'
  return related.value.has(n.id) ? 'rel' : 'dim'
}
function edgeState(e: PEdge): string {
  if (!related.value) return ''
  return related.value.has(e.from) && related.value.has(e.to) ? 'hot' : 'dim'
}
function toggle(id: string) {
  selected.value = selected.value === id ? null : id
}
function shortName(s: string): string {
  return s.length > 24 ? s.slice(0, 23) + '…' : s
}

/* ---------- 数据 ---------- */
async function load() {
  loading.value = true
  err.value = ''
  try {
    data.value = await api.lineage.get()
    if (selected.value && !(data.value.nodes || []).some(n => n.id === selected.value)) selected.value = null
  } catch (e: any) {
    data.value = null
    const m = String(e?.message || e || '未知错误')
    err.value = m.includes('404')
      ? `接口不存在（HTTP 404）：后端 v0.8.0 的 /api/lineage 可能还没实现`
      : m
  } finally {
    loading.value = false
  }
}

const nodeCount = computed(() => data.value?.nodes?.length || 0)
const edgeCount = computed(() => data.value?.edges?.length || 0)

onMounted(load)
</script>

<template>
  <div class="col">
    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">血缘</div>
          <div class="card-sub">
            数据从哪来、到哪去：按依赖深度从左到右分列。点节点高亮它的上下游，再点一次取消。
            <template v-if="nodeCount">共 {{ nodeCount }} 个节点 / {{ edgeCount }} 条依赖。</template>
          </div>
        </div>
        <div class="spacer" />
        <button class="btn btn-sm" :disabled="loading" @click="load">{{ loading ? '加载中…' : '刷新' }}</button>
      </div>

      <div v-if="err" class="notice-inline err">
        <span class="pill err"><span class="dot" />取不到血缘</span>
        <span class="small">{{ err }}</span>
      </div>

      <template v-else-if="nodeCount">
        <div v-if="data?.hint" class="notice-inline">
          <span class="pill idle"><span class="dot" />后端提示</span>
          <span class="small">{{ data.hint }}</span>
        </div>

        <div class="legend">
          <span v-for="k in presentKinds" :key="k" class="lg">
            <span class="swatch" :class="kindCls(k)" />{{ kindLabel(k) }}
          </span>
          <span class="spacer" />
          <span class="small muted">画布宽 {{ Math.round(layout.width) }}px，窄了可以横向滚</span>
        </div>

        <div class="dagwrap">
          <svg
            class="dag"
            :width="layout.width"
            :height="layout.height"
            :viewBox="`0 0 ${layout.width} ${layout.height}`"
            role="img"
            aria-label="数据血缘图"
            @click="selected = null"
          >
            <g class="edges">
              <path
                v-for="(e, i) in layout.edges"
                :key="`${e.from}->${e.to}-${i}`"
                class="edge"
                :class="edgeState(e)"
                :d="e.d"
                fill="none"
              >
                <title>{{ e.from }} → {{ e.to }}</title>
              </path>
            </g>
            <g
              v-for="n in layout.nodes"
              :key="n.id"
              class="node"
              :class="[kindCls(n.kind), nodeState(n)]"
              :transform="`translate(${n.x} ${n.y})`"
              role="button"
              tabindex="0"
              @click.stop="toggle(n.id)"
              @keydown.enter.prevent="toggle(n.id)"
              @keydown.space.prevent="toggle(n.id)"
            >
              <title>{{ n.name }}（{{ kindLabel(n.kind) }}）</title>
              <!-- FE-17：键盘焦点环用独立外扩层，避免和 .sel 的选中单环混淆；画布四周 PAD=20 不会裁切 -->
              <rect class="focus-ring" x="-5" y="-5" :width="W + 10" :height="H + 10" rx="18" />
              <rect class="box" :width="W" :height="H" rx="13" />
              <text class="label" :x="W / 2" :y="H / 2 - 4" text-anchor="middle">{{ shortName(n.name) }}</text>
              <text class="kind-tag" :x="W / 2" :y="H / 2 + 13" text-anchor="middle">{{ kindLabel(n.kind) }}</text>
            </g>
          </svg>
        </div>
      </template>

      <div v-else-if="!loading" class="empty">
        <div class="big">没有血缘数据</div>
        <div class="small">
          {{ data?.hint || '后端还没读到 dbt manifest.json（把 DATA2X_DBT_MANIFEST 指到 manifest.json 的路径，或先跑一次 dbt docs generate）。' }}
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* 卡片/表头/表单用 styles/glass.css 的全局类，本页只补血缘图自己的样式 */
.notice-inline {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 10px 12px; border-radius: var(--r-md);
  background: var(--surface-2); border: 1px solid var(--line); margin-bottom: 12px;
}
.notice-inline.err { border-color: rgba(220, 60, 60, 0.28); }

.legend { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; margin: 2px 0 10px; font-size: var(--fs-sm); color: var(--ink-2); }
.lg { display: inline-flex; align-items: center; gap: 7px; }
.swatch { width: 11px; height: 11px; border-radius: 4px; display: inline-block; }
.swatch.k-source { background: #0e7a5e; }
.swatch.k-model { background: #526f5d; }
.swatch.k-mv { background: #5a6b52; }
.swatch.k-metric { background: #9a6410; }
.swatch.k-other { background: #57617a; }

.dagwrap {
  overflow: auto;
  max-height: calc(100vh - 300px);
  min-height: 220px;
  border-radius: var(--r-lg);
  border: 1px solid var(--line);
  background: var(--surface-2);
}
.dag { display: block; }

.edge { stroke: #b9c2d6; stroke-width: 1.6; }
.edge.hot { stroke: var(--accent); stroke-width: 2.4; }
.edge.dim { stroke: #d5dae6; }

.node { cursor: pointer; }
.node .box {
  stroke: rgba(255, 255, 255, 0.85);
  stroke-width: 1;
  filter: drop-shadow(0 6px 12px rgba(15, 23, 42, 0.14));
}
.node .label { fill: #fff; font-size: 12px; font-weight: 600; letter-spacing: 0.2px; pointer-events: none; }
/* FE-17：类型副行用文字标识（源表/模型/视图/指标/其它），不只靠填充色区分。 */
.node .kind-tag { fill: #fff; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; pointer-events: none; }
/* 焦点外扩环平时不画，仅 :focus-visible 显示；不参与命中区域。 */
.node .focus-ring { fill: none; stroke: transparent; stroke-width: 0; pointer-events: none; }

/* FE-17：5 类节点填充色压深，白字对比度全部 ≥ 4.5:1（实测见 FE-17 证据）。 */
.node.k-source .box { fill: #0e7a5e; }
.node.k-model .box { fill: #526f5d; }
.node.k-mv .box { fill: #5a6b52; }
.node.k-metric .box { fill: #9a6410; }
.node.k-other .box { fill: #57617a; }

.node.rel .box { stroke: #0f172a; stroke-width: 1.6; }
.node.sel .box {
  stroke: #0f172a;
  stroke-width: 2.4;
  filter: drop-shadow(0 8px 18px rgba(15, 23, 42, 0.3));
}
.node.dim { opacity: 0.32; }
/* FE-17：键盘焦点 = 外扩 --focus 粗环 + 节点内白环；选中态保持上面的深色单环，两者可同时存在且可分辨。 */
.node:focus-visible { outline: none; }
.node:focus-visible .box { stroke: #fff; stroke-width: 2; }
.node:focus-visible .focus-ring { stroke: var(--focus); stroke-width: 3; }
</style>
