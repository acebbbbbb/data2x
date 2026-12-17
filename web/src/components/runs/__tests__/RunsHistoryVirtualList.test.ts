// @vitest-environment happy-dom
/**
 * Round4 RUNS-01：RunsHistoryVirtualList 组件级测试（真实挂载 SFC + happy-dom）。
 * 覆盖：可视区+overscan 渲染、诊断钩子、滚动后范围更新、动态高度测量写回、展开行/动态高度 key、
 * resetToken 回顶、卸载清理 ResizeObserver 与 window.__D2X_RUNS_VIRTUAL__。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import type { HistoryItem } from '../../../api'
import { groupHistory } from '../../../lib/runs'
import { buildRunsHistoryEntries } from '../../../lib/runsHistoryView'
import RunsHistoryVirtualList from '../RunsHistoryVirtualList.vue'

function item(id: number, extra: Partial<HistoryItem> = {}): HistoryItem {
  return {
    kind: 'table', id, job_id: id, name: `任务 ${id} · ACDOCA 同步`, status: 'SUCCEEDED',
    total: 3, ok: 3, failed: 0,
    started_at: '2026-12-16T10:00:00+08:00', finished_at: '2026-12-16T10:00:12+08:00',
    ...extra,
  }
}
function makeItems(n: number): HistoryItem[] {
  const out: HistoryItem[] = []
  for (let i = 0; i < n; i++) {
    const day = 16 - Math.floor(i / 360)
    out.push(item(100000 + i, {
      kind: i % 5 === 0 ? 'view' : i % 5 === 1 ? 'chain' : 'table',
      started_at: `2026-12-${String(day).padStart(2, '0')}T10:00:00+08:00`,
      status: i % 7 === 0 ? 'FAILED' : 'SUCCEEDED',
      name: i % 7 === 0 ? `失败任务 ${i}` : `任务 ${i}`,
    }))
  }
  return out
}

/** 稳定分组：每 perGroup 行一组，组按日期降序（append 下一页时旧组 key/日期完全不变 → entries 前缀成立）。 */
function groupedItems(total: number, perGroup = 100): HistoryItem[] {
  const out: HistoryItem[] = []
  for (let i = 0; i < total; i++) {
    const group = Math.floor(i / perGroup)
    const started = new Date(Date.UTC(2026, 11, 16) - group * 86400000).toISOString()
    out.push(item(500000 + i, {
      kind: i % 5 === 0 ? 'view' : i % 5 === 1 ? 'chain' : 'table',
      started_at: started,
      name: `任务 ${i} · ACDOCA 同步`,
      status: i % 7 === 0 ? 'FAILED' : 'SUCCEEDED',
    }))
  }
  return out
}
function groupedEntries(items: HistoryItem[], expandedKey: string | null = null) {
  const groups = groupHistory(items, new Date('2026-12-20T00:00:00+08:00'))
  return { groups, entries: buildRunsHistoryEntries(groups, expandedKey) }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  cb: ResizeObserverCallback
  observed: Element[] = []
  disconnected = false
  constructor(cb: ResizeObserverCallback) { this.cb = cb; FakeResizeObserver.instances.push(this) }
  observe(el: Element): void { this.observed.push(el) }
  unobserve(el: Element): void { this.observed = this.observed.filter((x) => x !== el) }
  disconnect(): void { this.disconnected = true; this.observed = [] }
  trigger(entries: Array<{ target: Element; height: number }>): void {
    for (const e of entries) (e.target as any).getBoundingClientRect = () => ({ height: e.height })
    this.cb(entries.map((e) => ({ target: e.target })) as unknown as ResizeObserverEntry[], this as unknown as ResizeObserver)
  }
}

let wrapper: VueWrapper<any> | null = null

beforeEach(() => {
  FakeResizeObserver.instances = []
  ;(globalThis as any).ResizeObserver = FakeResizeObserver
  delete (window as any).__D2X_RUNS_VIRTUAL__
})
afterEach(() => {
  try { wrapper?.unmount() } catch { /* ignore unmount errors after test teardown */ }
  wrapper = null
  delete (window as any).__D2X_RUNS_VIRTUAL__
})

function mountList(n: number, extraProps: Record<string, unknown> = {}) {
  const items = makeItems(n)
  const groups = groupHistory(items, new Date('2026-12-16T12:00:00+08:00'))
  const entries = buildRunsHistoryEntries(groups, null)
  const w = mount(RunsHistoryVirtualList, {
    attachTo: document.body,
    props: {
      entries,
      loadedCount: n,
      hasMore: true,
      mode: 'cursor',
      expandedKey: null,
      activeKey: null,
      resetToken: '1',
      fallbackViewportHeight: 560,
      ...extraProps,
    },
    slots: {
      group: (p: any) => h('div', { class: 'hgroup', 'data-group-day': p.entry.group.day }, p.entry.group.label),
      row: (p: any) => h('button', { class: 'hrow', type: 'button', 'data-history-key': p.entry.key }, p.entry.row.name),
      expanded: (p: any) => h('div', { class: 'hexpand' }, `expanded:${p.entry.row.key}`),
    },
  })
  return { w, items, groups, entries }
}

function mountGrouped(total: number, perGroup = 100, extraProps: Record<string, unknown> = {}) {
  const items = groupedItems(total, perGroup)
  const { groups, entries } = groupedEntries(items)
  const w = mount(RunsHistoryVirtualList, {
    attachTo: document.body,
    props: {
      entries,
      loadedCount: items.length,
      hasMore: false,
      mode: 'cursor',
      expandedKey: null,
      activeKey: null,
      resetToken: '1',
      fallbackViewportHeight: 560,
      ...extraProps,
    },
    slots: {
      group: (p: any) => h('div', { class: 'hgroup', 'data-group-day': p.entry.group.day }, p.entry.group.label),
      row: (p: any) => h('button', { class: 'hrow', type: 'button', 'data-history-key': p.entry.key }, p.entry.row.name),
      expanded: (p: any) => h('div', { class: 'hexpand' }, `expanded:${p.entry.row.key}`),
    },
  })
  return { w, items, groups, entries }
}

function snap(): any {
  return (window as any).__D2X_RUNS_VIRTUAL__.snapshot()
}
function groupIndexListOf(entries: any[]): number[] {
  const a: number[] = []
  for (let i = 0; i < entries.length; i++) if (entries[i].type === 'group') a.push(i)
  return a
}
async function triggerRowHeight(w: VueWrapper<any>, key: string, height: number) {
  const el = w.find(`.v-item[data-vkey="${key.replace(/"/g, '\\"')}"]`).element as HTMLElement | undefined
  if (!el) throw new Error('row not rendered: ' + key)
  FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1].trigger([{ target: el, height }])
  await Promise.resolve()
  await nextTick()
  await nextTick()
}

describe('RunsHistoryVirtualList — 可视区渲染与诊断钩子', () => {
  it('1,000 条：只渲染可视+overscan（远小于 1,000），并暴露只读 snapshot', async () => {
    const { w, entries: all } = mountList(1000)
    wrapper = w
    await nextTick()
    const rows = w.findAll('.hrow')
    expect(rows.length).toBeGreaterThan(8)
    expect(rows.length).toBeLessThan(60)
    expect(w.findAll('.v-item').length).toBe(rows.length + w.findAll('.v-group').length)
    const d = (window as any).__D2X_RUNS_VIRTUAL__
    expect(d).toBeTruthy()
    expect(d.virtualized).toBe(true)
    const snap = d.snapshot()
    expect(snap.loadedCount).toBe(1000)
    expect(snap.rowKeys.length).toBe(1000)
    expect(new Set(snap.rowKeys).size).toBe(1000)
    expect(snap.renderedRows).toBe(rows.length)
    expect(snap.renderedKeys.length).toBe(snap.renderedRows + w.findAll('.v-group').length)
    expect(snap.renderedRows).toBeLessThan(60)
    expect(snap.visibleStart).toBeGreaterThanOrEqual(0)
    expect(snap.visibleEnd).toBeGreaterThanOrEqual(snap.visibleStart)
    expect(snap.visibleEnd).toBeLessThan(1000)
    expect(typeof snap.scrollTop).toBe('number')
    expect(snap.viewportHeight).toBe(560)
    expect(snap.hasMore).toBe(true)
    expect(snap.mode).toBe('cursor')
    expect(snap.expandedKeys).toEqual([])
    expect(typeof snap.rowHeights).toBe('object')
    expect(snap.rowKeys).toEqual(all.filter((e) => e.type === 'row').map((e) => e.key))
  })

  it('5,000 条：DOM 行数 ≤ 80（不随总数增长）；scroll 后渲染窗口移动且仍有界', async () => {
    const { w } = mountList(5000)
    wrapper = w
    await nextTick()
    const d = (window as any).__D2X_RUNS_VIRTUAL__
    const first = d.snapshot()
    expect(first.loadedCount).toBe(5000)
    expect(first.rowKeys.length).toBe(5000)
    expect(first.renderedRows).toBeLessThanOrEqual(80)
    const n0 = w.findAll('.hrow').length
    const sc = w.find('.v-scroll').element as HTMLElement
    sc.scrollTop = 120000
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    const second = d.snapshot()
    expect(second.scrollTop).toBe(120000)
    expect(second.renderedStart).toBeGreaterThan(500)
    expect(second.renderedRows).toBeLessThanOrEqual(80)
    expect(second.renderedRows).toBe(w.findAll('.hrow').length)
    expect(n0).toBeLessThanOrEqual(80)
    // 视口内行号落在 scrollTop 附近
    expect(second.visibleStart).toBeGreaterThan(1000)
    expect(second.visibleStart).toBeLessThan(2500)
  })

  it('resetToken 变化回顶；scrollTop 归零', async () => {
    const { w } = mountList(1000)
    wrapper = w
    await nextTick()
    const sc = w.find('.v-scroll').element as HTMLElement
    sc.scrollTop = 9000
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    expect(((window as any).__D2X_RUNS_VIRTUAL__.snapshot()).scrollTop).toBe(9000)
    await w.setProps({ resetToken: '2' })
    await nextTick()
    expect(sc.scrollTop).toBe(0)
    expect(((window as any).__D2X_RUNS_VIRTUAL__.snapshot()).scrollTop).toBe(0)
    expect(((window as any).__D2X_RUNS_VIRTUAL__.snapshot()).renderedStart).toBe(0)
  })
})

describe('RunsHistoryVirtualList — 动态高度 / 展开行 / 清理', () => {
  it('ResizeObserver 实测高度写回：rowHeights 记录实测值并进入总高', async () => {
    const { w, entries } = mountList(100)
    wrapper = w
    await nextTick()
    const d = (window as any).__D2X_RUNS_VIRTUAL__
    const firstRow = entries.find((e) => e.type === 'row')!
    const itemEl = w.find(`.v-item[data-vkey="${firstRow.key}"]`).element as HTMLElement
    const ro = FakeResizeObserver.instances[0]
    expect(ro).toBeTruthy()
    expect(ro.observed).toContain(itemEl)
    const before = d.snapshot()
    ro.trigger([{ target: itemEl, height: 87.5 }])
    await nextTick(); await nextTick()
    const after = d.snapshot()
    expect(after.measuredKeyCount).toBeGreaterThanOrEqual(1)
    expect(after.rowHeights[firstRow.key]).toBe(87.5)
    expect(after.totalHeight).toBeGreaterThan(before.totalHeight)
  })

  it('展开行：expandedKey 产生 x: 条目与 .hexpand；滚动离开再回来仍展开；收起移除', async () => {
    const { w, entries, groups } = mountList(1000)
    wrapper = w
    await nextTick()
    const d = (window as any).__D2X_RUNS_VIRTUAL__
    const firstRow = entries.find((e) => e.type === 'row')!
    await w.setProps({ entries: buildRunsHistoryEntries(groups, firstRow.key), expandedKey: firstRow.key })
    await nextTick()
    expect(w.findAll('.hexpand').length).toBe(1)
    expect(w.findAll('.hrow').length).toBeLessThan(60)
    let snap = d.snapshot()
    expect(snap.expandedKeys).toEqual([firstRow.key])
    expect(snap.renderedKeys).toContain(`x:${firstRow.key}`)
    // 观察者应观察到展开行
    await nextTick()
    const xEl = w.find(`.v-item[data-vkey="x:${firstRow.key}"]`).element as HTMLElement
    expect(FakeResizeObserver.instances[0].observed).toContain(xEl)
    // 滚远再回来：expandedKey 仍生效（x 行重新渲染）
    const sc = w.find('.v-scroll').element as HTMLElement
    sc.scrollTop = 20000
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    expect(w.findAll('.hexpand').length).toBe(0)
    sc.scrollTop = 0
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    expect(w.findAll('.hexpand').length).toBe(1)
    // 收起
    await w.setProps({ entries: buildRunsHistoryEntries(groups, null), expandedKey: null })
    await nextTick()
    expect(w.findAll('.hexpand').length).toBe(0)
    snap = d.snapshot()
    expect(snap.expandedKeys).toEqual([])
    expect(snap.renderedKeys).not.toContain(`x:${firstRow.key}`)
  })

  it('卸载：disconnect ResizeObserver、删除 window.__D2X_RUNS_VIRTUAL__；重复挂载不泄漏旧 observer', async () => {
    const { w } = mountList(200)
    wrapper = w
    await nextTick()
    const ro1 = FakeResizeObserver.instances[0]
    expect(ro1.disconnected).toBe(false)
    expect((window as any).__D2X_RUNS_VIRTUAL__).toBeTruthy()
    w.unmount()
    wrapper = null
    expect(ro1.disconnected).toBe(true)
    expect(ro1.observed.length).toBe(0)
    expect((window as any).__D2X_RUNS_VIRTUAL__).toBeUndefined()
    // 再挂载一个新实例
    const { w: w2 } = mountList(50)
    wrapper = w2
    await nextTick()
    expect(FakeResizeObserver.instances.length).toBe(2)
    expect((window as any).__D2X_RUNS_VIRTUAL__).toBeTruthy()
    expect(((window as any).__D2X_RUNS_VIRTUAL__.snapshot()).loadedCount).toBe(50)
  })

  it('键盘：ArrowDown 在已渲染行间移动焦点；End 滚动并聚焦最后一行（虚拟化后仍可达）', async () => {
    const { w } = mountList(500)
    wrapper = w
    await nextTick()
    const rows = w.findAll('.hrow')
    expect(rows.length).toBeGreaterThan(2)
    ;(rows[0].element as HTMLElement).focus()
    await w.find('.v-scroll').trigger('keydown', { key: 'ArrowDown' })
    await nextTick(); await nextTick()
    const activeKey = document.activeElement?.getAttribute('data-history-key')
    expect(activeKey).toBeTruthy()
    expect(activeKey).not.toBe(rows[0].attributes('data-history-key'))
    // End → 最后一行（需滚动到未渲染区再 focus）
    await w.find('.v-scroll').trigger('keydown', { key: 'End' })
    await nextTick(); await nextTick(); await nextTick()
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
    const endKey = document.activeElement?.getAttribute('data-history-key')
    const lastKey = ((window as any).__D2X_RUNS_VIRTUAL__.snapshot()).rowKeys.slice(-1)[0]
    expect(endKey).toBe(lastKey)
    expect(document.activeElement?.classList.contains('hrow')).toBe(true)
  })
})

describe('RunsHistoryVirtualList — Round5 sticky 索引 O(log G) 诊断', () => {
  for (const [total, perGroup] of [[100, 10], [1000, 100], [5000, 100]] as const) {
    it(`${total} 行 / ${Math.ceil(total / perGroup)} 组：sticky lookup 比较次数 ≤ log G 且不扫描 entries；边界不双层/到下一组顶替`, async () => {
      const { w, entries } = mountGrouped(total, perGroup)
      wrapper = w
      await nextTick()
      const groupIdx = groupIndexListOf(entries)
      const G = groupIdx.length
      const groupH = 33
      const rowH = 60
      const sc = w.find('.v-scroll').element as HTMLElement
      const bound = Math.ceil(Math.log2(G + 1)) + 1
      for (const g of [0, Math.floor(G / 2), G - 1]) {
        const off = g * (groupH + perGroup * rowH)
        // 1) 真实 group 头刚到顶部 → 不显示 sticky 克隆、不双层
        sc.scrollTop = off
        await w.find('.v-scroll').trigger('scroll')
        await nextTick()
        let s = snap()
        expect(s.stickyVisible).toBe(false)
        expect(w.find('.v-sticky').exists()).toBe(false)
        expect(s.sticky.lastResult).toBe(g === 0 ? 'top-zero' : 'none')
        // 2) 头滚出自身高度 → 显示本组 sticky
        sc.scrollTop = off + groupH
        await w.find('.v-scroll').trigger('scroll')
        await nextTick()
        s = snap()
        expect(s.stickyVisible).toBe(true)
        expect(w.find('.v-sticky').exists()).toBe(true)
        expect(s.sticky.lastResult).toBe('sticky')
        expect(s.sticky.lastEntryIndex).toBe(groupIdx[g])
        expect(s.sticky.lastComparisons).toBeLessThanOrEqual(bound)
        expect(s.sticky.lastVisitedGroups).toBeLessThanOrEqual(bound + 1)
        expect(s.sticky.groupCount).toBe(G)
        expect(s.groupEntryIndicesLength).toBe(G)
        expect(s.sticky.entriesScanned).toBe(0)
        // 3) 下一组前一刻仍本组；到达下一组 offset 时立即顶替
        if (g + 1 < G) {
          const nextOff = (g + 1) * (groupH + perGroup * rowH)
          sc.scrollTop = nextOff - 1
          await w.find('.v-scroll').trigger('scroll')
          await nextTick()
          expect(snap().sticky.lastEntryIndex).toBe(groupIdx[g])
          sc.scrollTop = nextOff
          await w.find('.v-scroll').trigger('scroll')
          await nextTick()
          expect(snap().stickyVisible).toBe(false) // 下一组头自身在顶部，不双层
          sc.scrollTop = nextOff + groupH
          await w.find('.v-scroll').trigger('scroll')
          await nextTick()
          expect(snap().sticky.lastEntryIndex).toBe(groupIdx[g + 1])
        }
      }
      const st = snap().sticky
      expect(st.totalComparisons).toBeGreaterThan(0)
      expect(st.maxComparisons).toBeLessThanOrEqual(bound)
      expect(st.entriesScanned).toBe(0)
      w.unmount()
      wrapper = null
    })
  }

  it('动态高度：展开行/实测高度改变 grupo offset 后 sticky 仍正确（offset 实时来自 model）', async () => {
    const { w, entries } = mountGrouped(1000, 100) // 10 groups
    wrapper = w
    await nextTick()
    const groupIdx = groupIndexListOf(entries)
    const sc = w.find('.v-scroll').element as HTMLElement
    const off1 = 1 * (33 + 100 * 60)
    // group1 的 offset 远大于 overscan，滚到 group1 中间并展开第 105 行
    sc.scrollTop = off1 + 33 + 5 * 60
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    const rowEntry = entries.filter((e) => e.type === 'row')[5]
    // 展开当前组内一行 → 插入 x: 条目；sticky 仍应是 group1，entry 下标随之后移
    const expandedEntries = buildRunsHistoryEntries(
      groupHistory(groupedItems(1000, 100), new Date('2026-12-20T00:00:00+08:00')),
      rowEntry.key,
    )
    await w.setProps({ entries: expandedEntries, expandedKey: rowEntry.key })
    await nextTick()
    const giAfter = groupIndexListOf(expandedEntries)[1]
    expect(giAfter).toBeGreaterThan(groupIdx[1])
    // 先滚到展开行附近（x 行在 group0 row5 之后），实测展开行高度 200（比估计 140 高 60）
    sc.scrollTop = 300
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    const xKey = `x:${rowEntry.key}`
    await triggerRowHeight(w, xKey, 200)
    // group1 的 offset 随展开行实测实时 +60 后，再到 group1 内定位：sticky 仍应命中 group1（新下标）
    const newGroup1Off = 1 * (33 + 100 * 60) + 200
    sc.scrollTop = newGroup1Off + 33 + 5 * 60
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    const s = snap()
    expect(s.stickyVisible).toBe(true)
    expect(s.sticky.lastEntryIndex).toBe(giAfter)
    expect(s.sticky.lastComparisons).toBeLessThanOrEqual(5)
    expect(s.sticky.entriesScanned).toBe(0)
    w.unmount()
    wrapper = null
  })
})

describe('RunsHistoryVirtualList — Round5 measured prune / append-only / RO batch / 卸载', () => {
  it('append-only：加载更多保留 measured + scrollTop；applyEntries/model 都走 append；不 prune', async () => {
    const { w, entries } = mountGrouped(1000, 100) // 10 groups ×100
    wrapper = w
    await nextTick()
    const rows = entries.filter((e) => e.type === 'row')
    const key0 = rows[0].key
    const key50 = rows[50].key
    const sc = w.find('.v-scroll').element as HTMLElement
    // 测 row0
    await triggerRowHeight(w, key0, 90)
    expect(snap().measuredKeyCount).toBe(1)
    // 滚到 row50 附近测 row50 → 再滚回顶部
    sc.scrollTop = 50 * 60 - 150
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    await triggerRowHeight(w, key50, 70)
    sc.scrollTop = 0
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    expect(snap().measuredKeyCount).toBe(2)
    // 滚出视口（row50 不再渲染）→ measured 不能被 prune
    sc.scrollTop = 40 * 60
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    expect(snap().measuredKeyCount).toBe(2)
    sc.scrollTop = 1200
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    const scrollBefore = snap().scrollTop
    expect(scrollBefore).toBe(1200)
    const totalBefore = snap().totalHeight
    // append 到 2000（同 perGroup=100 → 前 10 组/1000 行 entries 完全为前缀）
    const items2 = groupedItems(2000, 100)
    const { entries: entries2 } = groupedEntries(items2)
    await w.setProps({ entries: entries2, loadedCount: items2.length })
    await nextTick(); await nextTick()
    const s = snap()
    expect(s.applyEntriesDiag.mode).toBe('append')
    expect(s.lastUpdate.mode).toBe('append')
    expect(s.lastUpdate.appended).toBe(1000 + 10) // 1000 行 + 10 个新 group entry
    expect(s.lastUpdate.rebuiltEntries).toBe(0)
    expect(s.entriesCount).toBe(2000 + 20)
    expect(s.rowKeys.length).toBe(2000)
    expect(s.measuredKeyCount).toBe(2) // 同查询 append 不 prune
    expect(s.scrollTop).toBe(scrollBefore) // 保留滚动位置
    // 总高 = 旧总高 + 新增（1000 行*60 + 10 组*33）—— 原 measured 高度保留
    expect(s.totalHeight).toBeCloseTo(totalBefore + 1000 * 60 + 10 * 33, 1)
    // 回到 row0/row50 仍用实测高度
    sc.scrollTop = 0
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    expect(snap().rowHeights[key0]).toBe(90)
    sc.scrollTop = 50 * 60 + 30 - 150
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    expect(snap().rowHeights[key50]).toBe(70)
    // 同查询（token 不变）再次 setProps 同 entries → 不 prune、不丢
    await w.setProps({ entries: entries2 })
    await nextTick()
    expect(snap().measuredKeyCount).toBe(2)
    expect(snap().rowKeys.length).toBe(2000)
    w.unmount()
    wrapper = null
  })

  it('resetToken 变化：只保留新查询仍存在的 measured key；旧 key 删除；scrollTop 回顶；同 token 不重复 prune', async () => {
    const { w, items, entries } = mountGrouped(1000, 100)
    wrapper = w
    await nextTick()
    const rows = entries.filter((e) => e.type === 'row')
    const key0 = rows[0].key
    const key50 = rows[50].key
    await triggerRowHeight(w, key0, 90)
    const sc = w.find('.v-scroll').element as HTMLElement
    sc.scrollTop = 50 * 60 - 150
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    await triggerRowHeight(w, key50, 70)
    sc.scrollTop = 900
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    expect(snap().measuredKeyCount).toBe(2)
    const prunesBefore = snap().updateStats.prunes
    // 新查询 B：保留旧的第 0..29 行（key0 仍在，key50 不在）+ 300 条新数据
    const fresh = groupedItems(300, 100).map((it, i) => ({ ...it, id: 900000 + i, name: `新查询任务 ${i}` }))
    // 新查询使用更早的日期，使分组排在旧 group0 之后（groupHistory 输入顺序不影响按日分组）
    const itemsB = [
      ...items.slice(0, 30),
      ...fresh.map((it, i) => ({ ...it, started_at: new Date(Date.UTC(2026, 10, 1) - i * 0).toISOString() })),
    ]
    const { entries: entriesB } = groupedEntries(itemsB)
    const keysB = new Set(entriesB.map((e) => e.key))
    expect(keysB.has(key0)).toBe(true)
    expect(keysB.has(key50)).toBe(false)
    await w.setProps({ entries: entriesB, loadedCount: itemsB.length, resetToken: '2' })
    await nextTick(); await nextTick()
    let s = snap()
    expect(s.scrollTop).toBe(0) // reset 回顶
    expect(s.updateStats.prunes).toBe(prunesBefore + 1)
    expect(s.measuredKeyCount).toBe(1) // key0 保留；key50 删除
    expect(s.rowKeys).toContain(key0)
    expect(s.rowKeys).not.toContain(key50)
    // key0 的实测高度保留（row0 在顶部渲染）
    expect(s.rowHeights[key0]).toBe(90)
    // 同 token 再来一次同 entries → 不重复 prune、不丢 measured
    await w.setProps({ entries: entriesB })
    await nextTick()
    expect(snap().updateStats.prunes).toBe(prunesBefore + 1)
    expect(snap().measuredKeyCount).toBe(1)
    expect(snap().rowHeights[key0]).toBe(90)
    // 再切新查询 C（无任何旧 key）→ measured 全部清空
    const itemsC = groupedItems(200, 100).map((it, i) => ({ ...it, id: 950000 + i, name: `第三次查询 ${i}` }))
    const { entries: entriesC } = groupedEntries(itemsC)
    await w.setProps({ entries: entriesC, loadedCount: itemsC.length, resetToken: '3' })
    await nextTick(); await nextTick()
    s = snap()
    expect(s.measuredKeyCount).toBe(0)
    expect(s.updateStats.prunes).toBe(prunesBefore + 2)
    w.unmount()
    wrapper = null
  })

  it('ResizeObserver：同一微任务多次回调合并成一次高度结构更新（heightFlushCount=1）', async () => {
    const { w, entries } = mountGrouped(1000, 100)
    wrapper = w
    await nextTick()
    const rows = entries.filter((e) => e.type === 'row')
    const el0 = w.find(`.v-item[data-vkey="${rows[0].key}"]`).element as HTMLElement
    const el1 = w.find(`.v-item[data-vkey="${rows[1].key}"]`).element as HTMLElement
    const ro = FakeResizeObserver.instances[0]
    expect(ro).toBeTruthy()
    expect(snap().heightFlushCount).toBe(0)
    // 同一 JS turn 内两次 RO 回调 → 合并
    ro.trigger([{ target: el0, height: 90 }])
    ro.trigger([{ target: el1, height: 80 }])
    expect(snap().heightFlushCount).toBe(0) // 尚未 flush
    await Promise.resolve()
    await nextTick(); await nextTick()
    const s = snap()
    expect(s.heightFlushCount).toBe(1)
    expect(s.lastHeightBatch.entries).toBe(2)
    expect(s.lastHeightBatch.changed).toBe(true)
    expect(s.measuredKeyCount).toBe(2)
    expect(s.rowHeights[rows[0].key]).toBe(90)
    expect(s.rowHeights[rows[1].key]).toBe(80)
    expect(s.updateStats.heightBatches).toBe(1)
    // 再触发一次 RO → 第二次 flush
    ro.trigger([{ target: el0, height: 105 }])
    await Promise.resolve(); await nextTick(); await nextTick()
    expect(snap().heightFlushCount).toBe(2)
    expect(snap().rowHeights[rows[0].key]).toBe(105)
    expect(snap().updateStats.heightBatches).toBe(2)
    w.unmount()
    wrapper = null
  })

  it('锚点补偿：上方已渲染行实测增高（60→120）时 scrollTop 同步 +60，内容不跳', async () => {
    const { w } = mountGrouped(1000, 100)
    wrapper = w
    await nextTick()
    const sc = w.find('.v-scroll').element as HTMLElement
    sc.scrollTop = 1200
    await w.find('.v-scroll').trigger('scroll')
    await nextTick(); await nextTick()
    expect(snap().scrollTop).toBe(1200)
    // 首个已渲染 row（位于视口锚点之上，因为 overscan）从 60 实测到 120 → +60
    const firstRowEl = w.find('.v-item[data-vtype="row"]').element as HTMLElement
    const key = firstRowEl.getAttribute('data-vkey')!
    const ro = FakeResizeObserver.instances[0]
    ro.trigger([{ target: firstRowEl, height: 120 }])
    await Promise.resolve()
    await nextTick(); await nextTick(); await nextTick()
    const s = snap()
    expect(s.scrollTop).toBe(1260) // 锚点补偿 +60
    expect(sc.scrollTop).toBe(1260)
    expect(s.rowHeights[key]).toBe(120)
    // 第二个 row 锚点前的补偿：偏移量累加为 +60
    expect(s.measuredKeyCount).toBe(1)
    w.unmount()
    wrapper = null
  })

  it('卸载：清 pending 微任务/RO/索引/model 缓存/window 钩子；卸载后的 RO 触发不抛错、不更新', async () => {
    const { w, entries } = mountGrouped(1000, 100)
    wrapper = w
    await nextTick()
    const rows = entries.filter((e) => e.type === 'row')
    const el0 = w.find(`.v-item[data-vkey="${rows[0].key}"]`).element as HTMLElement
    const ro = FakeResizeObserver.instances[0]
    // 卸载前留下 pending 微任务
    ro.trigger([{ target: el0, height: 99 }])
    w.unmount()
    wrapper = null
    expect(ro.disconnected).toBe(true)
    expect((window as any).__D2X_RUNS_VIRTUAL__).toBeUndefined()
    // pending 微任务在卸载后执行：不能抛错/再次写 window
    await Promise.resolve()
    await nextTick()
    expect((window as any).__D2X_RUNS_VIRTUAL__).toBeUndefined()
    // 卸载后再次触发（若 stub 未检查）也不应导致未捕获错误
    expect(() => ro.trigger([{ target: el0, height: 130 }])).not.toThrow()
    await Promise.resolve()
    await nextTick()
    expect((window as any).__D2X_RUNS_VIRTUAL__).toBeUndefined()
  })
})
