<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  api,
  fmtNum,
  fmtTime,
  statusPill,
  type Overview,
  type StatsOverview,
  type StatsSeries,
} from '../api'

const data = ref<Overview | null>(null)
const err = ref('')
const loading = ref(true)

/* ============================ v0.9.0 可观测 ============================ */
/* 每 60 秒拉一次：/api/stats/overview（卡片 + 两张 TOP 表）+
   /api/stats/series（三条 sparkline，近 6 小时、5 分钟一个点）。
   三条曲线互不依赖，用 allSettled 分开兜底：某一条 404 时另外两条照常显示。 */

const stats = ref<StatsOverview | null>(null)
const stErr = ref('')

interface SparkLine {
  key: string
  title: string
  unit: string
  latest: string
  count: number
  line: string
  max: number
  /** 后端 404 / 空序列时画平线并标「暂无数据」 */
  empty: boolean
  note: string
}

const sparks = ref<SparkLine[]>([])

/** 手写 sparkline：把 [ts, value] 归一化到 width×height 的 polyline 点串。
    不引图表库——三条曲线加起来 20 行，装 ECharts 是拿 300KB 换 20 行。 */
function buildSpark(
  key: string,
  title: string,
  unit: string,
  series: StatsSeries | null,
  fallbackNote = '',
): SparkLine {
  const W = 260
  const H = 64
  const pad = 6
  const pts = (series?.points || []).filter(
    (p): p is [number, number] => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[1]),
  )
  const empty = pts.length === 0
  if (empty) {
    const y = H - pad
    return {
      key,
      title,
      unit,
      latest: '—',
      count: 0,
      line: `${pad},${y} ${W - pad},${y}`,
      max: 0,
      empty: true,
      note: fallbackNote || '暂无数据',
    }
  }
  const values = pts.map(p => p[1])
  const max = Math.max(...values, 0)
  const min = Math.min(...values, 0)
  const span = max - min
  const n = pts.length
  const coords = pts.map((p, i) => {
    const x = n === 1 ? W / 2 : pad + ((W - 2 * pad) * i) / (n - 1)
    // 全平（span=0）时画在中间高度，避免除以 0，也避免贴底像「归零」
    const y = span < 1e-9 ? H / 2 : H - pad - ((p[1] - min) / span) * (H - 2 * pad)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const last = values[values.length - 1]
  const latestText = unit === 'MB' ? `${last.toFixed(1)} MB` : unit === 'ms' ? `${fmtNum(last)} ms` : fmtNum(last)
  return {
    key,
    title,
    unit,
    latest: latestText,
    count: n,
    line: coords.join(' '),
    max,
    empty: false,
    note: `${n} 个点 · 5 分钟粒度`,
  }
}

const SPARK_DEFS: { key: string; title: string; unit: string }[] = [
  { key: 'proc.rss_mb', title: '进程内存 RSS', unit: 'MB' },
  { key: 'run.running', title: '正在运行任务', unit: '' },
  { key: 'sync.rows_total', title: '累计写入行数', unit: '' },
]

async function loadStats() {
  const now = Math.floor(Date.now() / 1000)
  const from = now - 6 * 3600
  const errs: string[] = []
  const [ov, ...series] = await Promise.allSettled([
    api.stats.overview(),
    ...SPARK_DEFS.map(d => api.stats.series(d.key, from, now, 300)),
  ])
  if (ov.status === 'fulfilled') {
    stats.value = ov.value
  } else {
    stats.value = null
    errs.push(`概览：${errText(ov.reason)}`)
  }
  sparks.value = SPARK_DEFS.map((d, i) => {
    const r = series[i]
    if (r && r.status === 'fulfilled') {
      return buildSpark(d.key, d.title, d.unit, r.value)
    }
    errs.push(`${d.key}：${errText(r?.reason)}`)
    return buildSpark(d.key, d.title, d.unit, null, '暂无数据')
  })
  if (!errs.length) { stErr.value = ''; return }
  // 只显示第一条：接口多半一起缺席，堆 5 条长 URL 会把卡片撑出横向滚动
  stErr.value = errs.length > 1 ? `${errs[0]}（另有 ${errs.length - 1} 个接口不可用）` : errs[0]
}

function errText(e: any): string {
  const m = String(e?.message || e || '未知错误')
  if (m.includes('404') || m.includes('未实现')) return '接口不存在或未实现（后端 v0.9.0 未就绪）'
  return m
}

/** 今日成功率（0 次运行时不显示 0%，显示 —，避免「全挂了」的错觉） */
const okRate = computed(() => {
  const t = stats.value?.today
  if (!t || !t.runs) return '—'
  return `${Math.round((t.ok / t.runs) * 100)}%`
})
const rssText = computed(() =>
  stats.value ? `${stats.value.proc.rss_mb.toFixed(1)} MB` : '—',
)
const cpuText = computed(() =>
  stats.value ? `CPU ${stats.value.proc.cpu_pct.toFixed(1)}%` : '—',
)
const memAvailText = computed(() =>
  stats.value ? `可用 ${fmtNum(stats.value.host.mem_avail_mb)} MB` : '',
)
const slowTop = computed(() => (stats.value?.slow_top || []).slice(0, 5))
const failTop = computed(() => (stats.value?.fail_top || []).slice(0, 5))

function p95Text(ms: number): string {
  if (!Number.isFinite(ms)) return '—'
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}
function failRate(f: { fails: number; runs: number }): string {
  if (!f.runs) return '—'
  return `${Math.round((f.fails / f.runs) * 100)}%`
}

/* ============================ 原有概览 ============================ */

async function load() {
  try {
    data.value = await api.overview()
    err.value = ''
  } catch (e: any) {
    err.value = e.message
  } finally {
    loading.value = false
  }
}

/** 一个 interval 同时刷概览 + 可观测；onUnmounted 必须清，不然路由切走还在打接口 */
let timer: ReturnType<typeof setInterval> | null = null
function tick() {
  load()
  loadStats()
}
onMounted(() => {
  tick()
  timer = setInterval(tick, 60_000)
})
onUnmounted(() => {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
})
</script>
<template>
  <div class="col">
    <div v-if="err" class="card notice-card" role="alert">
      <span class="pill err"><span class="dot" />后端未连接</span>
      <p class="error-detail">{{ err }}</p>
    </div>

    <div class="row wrap" style="gap:8px" v-if="data">
      <span class="pill" :class="data.st_ok ? 'ok' : 'err'">
        <span class="dot" />{{ data.engine === 'native' ? '原生直连引擎 · 就绪' : 'SeaTunnel ' + (data.st_ok ? '已连接' : '不可用') }}
      </span>
      <span class="pill idle mono" style="font-size:var(--fs-xs)">{{
        data.engine === 'native' ? 'HANA/MySQL → Doris stream load' : data.st_url
      }}</span>
    </div>

    <nav class="dash-quick" aria-label="常用操作">
      <span class="dash-quick-label">常用操作</span>
      <RouterLink to="/jobs/new" class="btn btn-primary btn-sm">新建同步任务</RouterLink>
      <RouterLink to="/runs" class="btn btn-sm">运行监控</RouterLink>
      <RouterLink to="/connections" class="btn btn-sm">连接管理</RouterLink>
      <RouterLink to="/jobs" class="btn btn-sm btn-ghost">任务列表</RouterLink>
    </nav>

    <!-- ==================== v0.9.0 巡检指标 ==================== -->
    <div v-if="stErr" class="card notice-card" role="alert">
      <span class="pill warn"><span class="dot" />巡检接口未就绪</span>
      <p class="error-detail warn">{{ stErr }}</p>
    </div>

    <div class="grid grid-4">
      <div class="stat">
        <div class="k">今日运行</div>
        <div class="v">{{ stats?.today.runs ?? '—' }}</div>
        <div v-if="stats" class="d">
          成功 {{ stats?.today.ok ?? 0 }} · 失败 {{ stats?.today.failed ?? 0 }} · 成功率 {{ okRate }}
        </div>
        <div v-else class="d">暂无数据（统计接口未返回）</div>
      </div>
      <div class="stat">
        <div class="k">今日写入行数</div>
        <div class="v">{{ stats ? fmtNum(stats.today.rows) : '—' }}</div>
        <div class="d">{{ stats ? '所有表同步累计' : '暂无数据（统计接口未返回）' }}</div>
      </div>
      <div class="stat">
        <div class="k">正在跑</div>
        <div class="v">{{ stats?.now.running ?? '—' }}</div>
        <div v-if="stats" class="d">排队 {{ stats.now.queued }} 个 · 视图失败 {{ stats.mv_fail }}</div>
        <div v-else class="d">暂无数据（统计接口未返回）</div>
      </div>
      <div class="stat">
        <div class="k">进程内存</div>
        <div class="v">{{ rssText }}</div>
        <div class="d">{{ cpuText }}<template v-if="memAvailText"> · {{ memAvailText }}</template></div>
      </div>
    </div>

    <section class="card">
      <div class="card-head">
        <div>
          <div class="card-title">近 6 小时趋势</div>
          <div class="card-sub">手写 SVG polyline（无图表库），5 分钟一个采样点；按各自峰值归一化，看形状不看绝对值</div>
        </div>
      </div>
      <div class="sparks">
        <div v-for="s in sparks" :key="s.key" class="spark">
          <div class="spark-head">
            <span class="spark-title">{{ s.title }}</span>
            <span class="spark-val mono">{{ s.latest }}</span>
          </div>
          <svg class="spark-svg" viewBox="0 0 260 64" preserveAspectRatio="none" role="img" :aria-label="`${s.title}最近 6 小时走势`">
            <line x1="6" y1="58" x2="254" y2="58" class="spark-base" />
            <polyline :points="s.line" class="spark-line" />
          </svg>
          <div class="spark-foot">
            <span class="mono">{{ s.note }}</span>
            <span v-if="s.empty" class="muted">暂无数据</span>
            <span v-else class="muted mono">峰值 {{ s.unit === 'MB' ? s.max.toFixed(1) + ' MB' : fmtNum(s.max) }}</span>
          </div>
        </div>
      </div>
    </section>

    <div class="grid grid-2">
      <section class="card">
        <div class="card-head">
          <div>
            <div class="card-title">最慢 5 个任务</div>
            <div class="card-sub">近 7 天 p95 耗时（从 run 表现算，不额外采样）</div>
          </div>
          <div class="spacer" />
          <RouterLink to="/runs" class="btn btn-ghost btn-sm">运行监控 →</RouterLink>
        </div>
        <div v-if="slowTop.length" class="tbl-scroll">
          <table class="tbl">
            <thead>
              <tr><th>任务</th><th class="num">p95</th><th class="num">运行次数</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in slowTop" :key="r.job_id">
                <td>{{ r.job_name }}</td>
                <td class="num mono">{{ p95Text(r.p95_ms) }}</td>
                <td class="num mono">{{ fmtNum(r.runs) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">
          <div class="big">暂无数据</div>
          <div class="small">近 7 天还没有可统计的运行记录</div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <div class="card-title">最易失败 5 个任务</div>
            <div class="card-sub">按失败次数排序，旁边给失败率，避免「跑得多所以失败多」误伤</div>
          </div>
        </div>
        <div v-if="failTop.length" class="tbl-scroll">
          <table class="tbl">
            <thead>
              <tr><th>任务</th><th class="num">失败</th><th class="num">失败率</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in failTop" :key="r.job_id">
                <td>{{ r.job_name }}</td>
                <td class="num mono">{{ fmtNum(r.fails) }}</td>
                <td class="num mono">{{ failRate(r) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">
          <div class="big">暂无数据</div>
          <div class="small">近 7 天没有失败记录，或接口还没实现</div>
        </div>
      </section>
    </div>

    <div class="grid grid-4">
      <div class="stat">
        <div class="k">数据源连接</div>
        <div class="v">{{ data?.connections ?? '—' }}</div>
        <div class="d">HANA / MySQL / Doris</div>
      </div>
      <div class="stat">
        <div class="k">同步任务</div>
        <div class="v">{{ data?.jobs ?? '—' }}</div>
        <div class="d">{{ data ? `已启用 ${data.jobs_enabled} 个` : '暂无数据（概览接口未返回）' }}</div>
      </div>
      <div class="stat">
        <div class="k">今日运行</div>
        <div class="v">{{ data?.runs_today ?? '—' }}</div>
        <div class="d">{{ data ? `成功 ${data.ok_today}` : '暂无数据（概览接口未返回）' }}</div>
      </div>
      <div class="stat">
        <div class="k">今日失败</div>
        <div class="v">{{ data?.failed_today ?? '—' }}</div>
        <div class="d">需要关注</div>
      </div>
    </div>

    <section class="card">
      <div class="card-head">
        <div class="card-title">最近运行</div>
        <div class="spacer" />
        <RouterLink to="/runs" class="btn btn-ghost btn-sm">全部记录 →</RouterLink>
      </div>

      <div v-if="loading && !data" class="empty">
        <div class="small">正在读取概览…</div>
      </div>
      <div v-else-if="data?.recent?.length" class="tbl-scroll">
        <table class="tbl">
          <thead>
            <tr><th>任务</th><th>触发</th><th>状态</th><th>表数</th><th>开始时间</th></tr>
          </thead>
          <tbody>
            <tr v-for="r in data.recent" :key="r.id">
              <td>{{ r.job_name }}</td>
              <td class="muted small">{{ r.trigger === 'cron' ? '定时' : '手动' }}</td>
              <td><span class="pill" :class="statusPill(r.status).cls"><span class="dot" />{{ statusPill(r.status).text }}</span></td>
              <td class="num">{{ fmtNum(r.total_tables) }}</td>
              <td class="muted small">{{ fmtTime(r.started_at) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else-if="err" class="empty">
        <div class="big">概览数据暂不可用</div>
        <div class="small">上方已显示错误原因；可稍后刷新页面重试</div>
      </div>
      <div v-else class="empty">
        <div class="big">还没有运行记录</div>
        <div class="small">先创建连接，再建一个同步任务</div>
        <RouterLink to="/connections" class="btn btn-primary btn-sm" style="margin-top:8px">去添加连接</RouterLink>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* 只补本页布局；卡片/表格/按钮一律用 styles/glass.css 的全局类（surface 不模糊） */
.notice-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 16px;
  min-width: 0;
}
/* FE-14：胶囊只放「后端未连接 / 巡检接口未就绪」这类短状态词（固定 22px 自然适配）；
   任意长度的错误原文（含 URL / SQL）放到普通段落里自然换行，可完整阅读与复制。 */
.notice-card .pill {
  flex: none;
}
.error-detail {
  margin: 0;
  flex: 1 1 240px;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  white-space: normal;
  line-height: 1.55;
  color: var(--err-ink);
}
.error-detail.warn {
  color: var(--warn-ink);
}
.dash-quick {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dash-quick-label {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink-2);
  margin-right: 2px;
}
.sparks {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 1120px) {
  .sparks {
    grid-template-columns: minmax(0, 1fr);
  }
}
.spark {
  padding: 12px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--line);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8);
}
.spark-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 8px;
}
.spark-title {
  font-size: var(--fs-sm);
  color: var(--ink-2);
  font-weight: 600;
}
.spark-val {
  margin-left: auto;
  font-size: var(--fs-md);
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.spark-svg {
  display: block;
  width: 100%;
  height: 64px;
  overflow: visible;
}
.spark-base {
  stroke: var(--line);
  stroke-width: 1;
  stroke-dasharray: 3 4;
}
.spark-line {
  fill: none;
  stroke: var(--accent);
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.spark-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
  font-size: var(--fs-xs);
  color: var(--muted);
}
.spark-foot .muted {
  margin-left: auto;
}
.tbl-scroll {
  position: relative; /* 避免某些 Chromium 版本把内部可滚动表的 scrollWidth 汇总到 main.view */
  max-width: 100%;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
}
@media (prefers-reduced-motion: reduce) {
  .spark-line {
    transition: none;
  }
}
</style>
