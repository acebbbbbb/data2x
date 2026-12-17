// @vitest-environment happy-dom
/**
 * Round6 RUNS-PIPELINE-01 组件级：显式 append contract（不 prefix scan / 不 concat / 不重建旧 row maps）、
 * reset/expand/fallback 走 full rebuild、动态 total/ARIA getter 随 append 更新、Vue revision 触发正确、
 * session snapshot 诊断、scrollTop 保持。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import type { HistoryItem } from '../../../api'
import { RunsHistorySession } from '../../../lib/runsPipeline'
import RunsHistoryVirtualList from '../RunsHistoryVirtualList.vue'

const BASE = Date.UTC(2026, 11, 16, 12, 0, 0)
function makeItems(total: number, perDay = 1000): HistoryItem[] {
  const out: HistoryItem[] = []
  for (let i = 0; i < total; i++) {
    const dayOff = Math.floor(i / perDay)
    const ts = BASE - dayOff * 86400000 - (i % perDay) * 1000
    out.push({
      kind: 'table', id: 200000 + i, job_id: 2000 + i,
      name: `任务 ${i} · ACDOCA 同步`, job_name: `任务 ${i}`,
      status: i % 7 === 0 ? 'FAILED' : 'SUCCEEDED',
      total: 3, ok: i % 7 === 0 ? 0 : 3, failed: i % 7 === 0 ? 1 : 0,
      started_at: new Date(ts).toISOString(),
      finished_at: new Date(ts + 12000).toISOString(),
    })
  }
  return out
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  cb: ResizeObserverCallback
  observed: Element[] = []
  constructor(cb: ResizeObserverCallback) { this.cb = cb; FakeResizeObserver.instances.push(this) }
  observe(el: Element): void { this.observed.push(el) }
  unobserve(): void {}
  disconnect(): void { this.observed = [] }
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
  try { wrapper?.unmount() } catch { /* ignore */ }
  wrapper = null
  delete (window as any).__D2X_RUNS_VIRTUAL__
})

function propsOf(s: RunsHistorySession, resetToken = '1', loadedCount = s.rowCount) {
  return {
    entries: s.entries,
    entriesRevision: s.revision,
    appendInfo: s.lastTransition,
    sessionDiagnostics: s.getDiagnostics(),
    rowTotal: s.rowCount,
    loadedCount,
    hasMore: true,
    mode: 'cursor',
    expandedKey: s.expandedKey,
    activeKey: null,
    resetToken,
    fallbackViewportHeight: 560,
  }
}
function mountSession(s: RunsHistorySession, resetToken = '1') {
  const w = mount(RunsHistoryVirtualList, {
    attachTo: document.body,
    props: propsOf(s, resetToken),
    slots: {
      group: (p: any) => h('div', { class: 'hgroup', 'data-group-day': p.entry.group.day }, `${p.entry.group.label} ${p.entry.group.count}`),
      row: (p: any) => h('button', {
        class: 'hrow', type: 'button', 'data-history-key': p.entry.key,
        'aria-posinset': p.entry.row.ordinal, 'aria-setsize': p.entry.row.total, 'aria-label': p.entry.row.ariaLabel,
      }, p.entry.row.name),
      expanded: (p: any) => h('div', { class: 'hexpand' }, `expanded:${p.entry.row.key}`),
    },
  })
  wrapper = w
  return w
}
const snap = (w: VueWrapper<any>) => w.find('.v-scroll').exists() ? (window as any).__D2X_RUNS_VIRTUAL__.snapshot() : null

async function syncAppend(w: VueWrapper<any>, s: RunsHistorySession, incoming: HistoryItem[], resetToken = '1') {
  const res = s.appendPage(incoming, { expectedRowCount: s.rowCount, expectedResetToken: s.resetToken, expectedGeneration: s.generation })
  await w.setProps({ ...propsOf(s, resetToken), loadedCount: s.rowCount })
  await nextTick()
  await nextTick()
  return res
}

describe('RunsHistoryVirtualList R6 — 显式 append contract', () => {
  it('cursor append：explicitAppend=true、prefixComparisons=0、existing* = 0；旧 row 不重建；aria-setsize/label 动态更新；scrollTop 保持', async () => {
    const all = makeItems(20, 20)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 12), { reason: 'query', queryGeneration: 1 })
    const w = mountSession(s)
    expect(snap(w).applyEntriesDiag.mode).toBe('full')
    expect(snap(w).applyEntriesDiag.explicitAppend).toBe(false)
    expect(snap(w).rowKeys).toHaveLength(12)
    // 首行 DOM aria 初始值
    const firstEl = () => w.findAll('.hrow')[0].element as HTMLElement
    expect(firstEl().getAttribute('aria-setsize')).toBe('12')
    expect(firstEl().getAttribute('aria-label')).toContain('第 1/12 条')
    // 滚动到非零位置，append 后不应回顶
    const scroller = w.find('.v-scroll')
    ;(scroller.element as HTMLElement).scrollTop = 80
    await scroller.trigger('scroll')
    await nextTick()
    expect(snap(w).scrollTop).toBe(80)

    const res = await syncAppend(w, s, all.slice(12, 15))
    expect(res.fallbackReason).toBeNull()
    const sp = snap(w)
    expect(sp.applyEntriesDiag.explicitAppend).toBe(true)
    expect(sp.applyEntriesDiag.mode).toBe('append')
    expect(sp.applyEntriesDiag.prefixComparisons).toBe(0)
    expect(sp.applyEntriesDiag.appendFrom).toBe(13) // 1 group + 12 rows
    expect(sp.applyEntriesDiag.appendedEntries).toBe(3)
    expect(sp.applyEntriesDiag.existingEntriesScanned).toBe(0)
    expect(sp.applyEntriesDiag.existingRowViewsRebuilt).toBe(0)
    expect(sp.applyEntriesDiag.existingKeysCopied).toBe(0)
    expect(sp.applyEntriesDiag.virtualModelUpdateMode).toBe('append')
    expect(sp.applyEntriesDiag.modelPrefixComparisons).toBe(0)
    expect(sp.applyEntriesDiag.modelOffsetsComputed).toBe(3)
    expect(sp.applyEntriesDiag.modelLastMode).toBe('append')
    expect(sp.rowKeys).toHaveLength(15)
    expect(sp.rowTotal).toBe(15)
    expect(sp.entriesRevision).toBe(s.revision)
    expect(sp.session?.lastAppend?.prefixComparisons).toBe(0)
    expect(sp.session?.lastAppend?.existingKeysCopied).toBe(0)
    // 旧首行 DOM 未重建；aria-setsize/aria-label 通过动态 total getter 更新
    expect(firstEl().getAttribute('aria-setsize')).toBe('15')
    expect(firstEl().getAttribute('aria-label')).toContain('第 1/15 条')
    expect(firstEl().getAttribute('aria-label')).toContain('任务 0')
    expect(w.find('.hgroup').text()).toContain('15')
    // append 不回顶
    expect(sp.scrollTop).toBe(80)
    expect(w.emitted()).toBeTruthy()
  })

  it('reset（新查询）：显式 reset transition → full rebuild（explicitAppend=false, prefix=0）、回顶、旧 keys 清空', async () => {
    const all = makeItems(20, 20)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 12), { reason: 'query', queryGeneration: 1 })
    const w = mountSession(s, '1')
    ;(w.find('.v-scroll').element as HTMLElement).scrollTop = 90
    await w.find('.v-scroll').trigger('scroll')
    await nextTick()
    expect(snap(w).scrollTop).toBe(90)
    s.reset(all.slice(12, 15), { reason: 'query', queryGeneration: 2 })
    await w.setProps({ ...propsOf(s, '2'), loadedCount: s.rowCount })
    await nextTick()
    await nextTick()
    const sp = snap(w)
    expect(sp.applyEntriesDiag.explicitAppend).toBe(false)
    expect(sp.applyEntriesDiag.mode).toBe('full')
    expect(sp.applyEntriesDiag.prefixComparisons).toBe(0)
    expect(sp.applyEntriesDiag.rebuiltEntries).toBe(s.entries.length)
    expect(sp.applyEntriesDiag.existingEntriesScanned).toBe(s.entries.length) // 全量 rebuild 的真实读取数
    expect(sp.applyEntriesDiag.modelLastMode).toBe('full')
    expect(sp.rowKeys).toEqual(s.rowKeys)
    expect(sp.rowKeys).toHaveLength(3)
    // resetToken 变化 → 回顶
    expect(sp.scrollTop).toBe(0)
    expect(w.findAll('.hrow')[0].element.getAttribute('aria-setsize')).toBe('3')
  })

  it('expand / collapse：session splice → 组件 full rebuild（非 append）；expanded 渲染；row keys 不变', async () => {
    const all = makeItems(8, 8)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 6), { reason: 'query', queryGeneration: 1 })
    const w = mountSession(s)
    const key = s.rowKeys[1]
    s.setExpandedKey(key)
    await w.setProps({ ...propsOf(s, '1'), expandedKey: s.expandedKey })
    await nextTick(); await nextTick()
    let sp = snap(w)
    expect(sp.applyEntriesDiag.explicitAppend).toBe(false)
    expect(sp.applyEntriesDiag.mode).toBe('full')
    expect(sp.applyEntriesDiag.fallbackReason).toBeNull()
    expect(sp.expandedKeys).toEqual([key])
    expect(w.find('.hexpand').exists()).toBe(true)
    expect(w.find('.hexpand').text()).toContain(key)
    expect(sp.rowKeys).toHaveLength(6)
    // collapse
    s.setExpandedKey(null)
    await w.setProps({ ...propsOf(s, '1'), expandedKey: null })
    await nextTick(); await nextTick()
    sp = snap(w)
    expect(sp.expandedKeys).toEqual([])
    expect(w.find('.hexpand').exists()).toBe(false)
    expect(sp.rowKeys).toHaveLength(6)
    expect(sp.applyEntriesDiag.mode).toBe('full')
  })

  it('fallback：session 页内重复/乱序触发 fallback → 组件 full rebuild 且记 fallbackReason；列表无重复/顺序正确', async () => {
    const all = makeItems(10, 10)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 4), { reason: 'query', queryGeneration: 1 })
    const w = mountSession(s)
    const res = await syncAppend(w, s, [all[4], all[4], all[5]])
    expect(res.fallbackReason).toBe('duplicate-key-in-page')
    const sp = snap(w)
    expect(sp.applyEntriesDiag.explicitAppend).toBe(false)
    expect(sp.applyEntriesDiag.mode).toBe('full')
    expect(sp.applyEntriesDiag.fallbackReason).toBe('duplicate-key-in-page')
    expect(sp.rowKeys).toHaveLength(6)
    expect(new Set(sp.rowKeys).size).toBe(6)
    expect(sp.rowKeys).toEqual(s.rowKeys)
    expect(sp.session?.fallbackCount).toBe(1)
    expect(sp.session?.fallbacks?.[0]?.reason).toBe('duplicate-key-in-page')
    expect(sp.session?.lastAppend?.existingHistoryItemsScanned).toBe(4)
    expect(sp.session?.lastAppend?.existingEntriesScanned).toBe(5)
    expect(w.findAll('.hrow')).toHaveLength(6)
  })

  it('snapshot 兼容旧字段并新增 session / applyEntriesDiag R6 / scrollProfile 计数', async () => {
    const all = makeItems(6, 6)
    const s = new RunsHistorySession()
    s.reset(all.slice(0, 3), { reason: 'query', queryGeneration: 1 })
    const w = mountSession(s)
    const sp = snap(w)
    // 旧字段仍在
    for (const k of ['virtualized', 'loadedCount', 'entriesCount', 'rowKeys', 'renderedRows', 'renderedKeys', 'measuredKeyCount', 'sticky', 'stickyVisible', 'lastUpdate', 'updateStats', 'applyEntriesDiag', 'heightFlushCount', 'lastHeightBatch', 'domNodes']) {
      expect(sp).toHaveProperty(k)
    }
    expect(sp.session).toBeTruthy()
    expect(sp.session.rowCount).toBe(3)
    expect(sp.session.cumulative.appendBatches).toBe(0)
    expect(sp.scrollProfile).toBeTruthy()
    expect(typeof sp.scrollProfile.renderedEvaluations).toBe('number')
    expect(sp.applyEntriesDiag).toHaveProperty('explicitAppend')
    expect(sp.applyEntriesDiag).toHaveProperty('existingKeysCopied')
    expect(sp.applyEntriesDiag).toHaveProperty('modelOffsetsComputed')
  })
})
