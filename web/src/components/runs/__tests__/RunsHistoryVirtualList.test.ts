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
