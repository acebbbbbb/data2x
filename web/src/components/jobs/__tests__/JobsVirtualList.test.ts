// @vitest-environment happy-dom
/**
 * Round 5 JOBS-VIRTUAL 组件级测试（happy-dom）：
 * - 仅渲染可视窗口 ± overscan 的行（不渲染全部 rows），spacer 仅撑高度且 role=presentation；
 * - role=list / listitem / aria-posinset / aria-setsize / aria-level / aria-label；
 * - appendFrom 追加保持 scrollTop；appendFrom=null 全量替换回顶；
 * - 动态行高 + 锚点补偿（refreshMeasurements）；
 * - 聚焦行 pin（滚出窗口仍保留 DOM/焦点）、失焦回收、聚焦行被移除时的 fallback；
 * - ArrowDown/End/Home 按行移动焦点；window.__D2X_JOBS_VIRTUAL__.snapshot() 字段与卸载清理。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import type { Job } from '../../../api'
import type { JobVirtualRow } from '../../../lib/jobsVirtualList'
import JobsVirtualList from '../JobsVirtualList.vue'

function mkJob(id: number, extra: Partial<Job> = {}): Job {
  return {
    id,
    name: `job-${id}`,
    source_conn_id: 1,
    target_conn_id: 9,
    target_db: 'WH',
    cron: '',
    enabled: true,
    parallelism: 1,
    verify_rows: false,
    tables: [],
    created_at: '2026-12-01T10:00:00+08:00',
    ...extra,
  }
}

function looseRows(from: number, to: number): JobVirtualRow[] {
  const out: JobVirtualRow[] = []
  for (let i = from; i <= to; i += 1) out.push({ key: `j:${i}`, kind: 'loose-job', job: mkJob(i) })
  return out
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const cleanups: (() => void)[] = []

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', undefined)
  const orig = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains('jobs-vlist') ? 300 : 0
    },
  })
  cleanups.push(() => {
    if (orig) Object.defineProperty(HTMLElement.prototype, 'clientHeight', orig)
    else delete (HTMLElement.prototype as unknown as { clientHeight?: unknown }).clientHeight
  })
})

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  vi.unstubAllGlobals()
  delete (window as unknown as { __D2X_JOBS_VIRTUAL__?: unknown }).__D2X_JOBS_VIRTUAL__
})

function mountList(rows: JobVirtualRow[], version = 1, appendFrom: number | null = null) {
  const wrapper = mount(JobsVirtualList, {
    attachTo: document.body,
    props: { rows, version, appendFrom, overscanPx: 120, defaultEstimate: 60 },
    slots: {
      row: (slotProps: { row: JobVirtualRow; index: number; total: number }) =>
        h('div', { class: 'row-body' }, [
          h('span', { class: 'row-index' }, String(slotProps.index)),
          h('button', { type: 'button', class: 'row-btn' }, String(slotProps.row.job.id)),
        ]),
    },
  })
  cleanups.push(() => wrapper.unmount())
  return wrapper
}

async function settle(wrapper: VueWrapper): Promise<void> {
  await nextTick()
  await nextTick()
  await sleep(5)
  await nextTick()
  void wrapper
}

function snapshot(): Record<string, unknown> {
  const hook = (window as unknown as { __D2X_JOBS_VIRTUAL__?: { snapshot: () => Record<string, unknown> } }).__D2X_JOBS_VIRTUAL__
  expect(hook).toBeTruthy()
  return hook!.snapshot()
}

describe('JobsVirtualList — 窗口/ARIA/spacer/追加/回顶', () => {
  it('仅渲染视口±overscan 的行；spacer 撑总高且 role=presentation；list/listitem/ARIA 完整', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const scroller = wrapper.find('[data-jobs-virtual-scroll]')
    expect(scroller.exists()).toBe(true)
    expect(scroller.attributes('role')).toBe('list')
    expect(scroller.attributes('tabindex')).toBe('-1')
    expect(scroller.attributes('data-vtotal')).toBe('30')
    expect(scroller.attributes('data-vtotal-height')).toBe('1800')
    // 300 viewport + 120 overscan / 60 estimate → 7 rows（非全部 30）
    const rendered = wrapper.findAll('[data-vrow-key]')
    expect(rendered.length).toBe(7)
    expect(rendered.map((r) => r.attributes('data-vrow-key'))).toEqual(rows.slice(0, 7).map((r) => r.key))
    expect(wrapper.find('[data-vrow-key="j:8"]').exists()).toBe(false)
    expect(wrapper.find('[data-jobs-virtual-inner]').attributes('role')).toBe('presentation')
    expect(wrapper.find('[data-jobs-virtual-inner]').attributes('style')).toContain('height: 1800px')
    // 所有 listitem 都在 list 内，spacer 内没有伪 listitem
    expect(wrapper.findAll('[role="listitem"]').length).toBe(7)
    const first = rendered[0]
    expect(first.attributes('role')).toBe('listitem')
    expect(first.attributes('aria-posinset')).toBe('1')
    expect(first.attributes('aria-setsize')).toBe('30')
    expect(first.attributes('aria-level')).toBe('1')
    expect(first.attributes('aria-label')).toContain('job-1')
    expect(first.attributes('data-vrow-kind')).toBe('loose-job')
    expect(first.attributes('data-job-id')).toBe('1')
    expect(rendered[6].attributes('aria-posinset')).toBe('7')
    expect(wrapper.findAll('.row-btn').length).toBe(7)
    // 诊断快照
    const s = snapshot()
    expect(s).toMatchObject({
      virtualized: true,
      loadedEntries: 30,
      loadedRows: 30,
      renderedEntries: 7,
      renderedRows: 7,
      visibleStart: 0,
      visibleEnd: 5,
      rangeStart: 0,
      rangeEnd: 7,
      overscanPx: 120,
      scrollTop: 0,
      viewportHeight: 300,
      totalHeight: 1800,
      pinnedKey: null,
      renderedKinds: { groupHeader: 0, groupChild: 0, looseJob: 7 },
      allKinds: { groupHeader: 0, groupChild: 0, looseJob: 30 },
    })
    expect(s.rowKeys).toHaveLength(30)
    expect(s.entryKeys).toHaveLength(30)
    expect(s.renderedKeys).toEqual(rows.slice(0, 7).map((r) => r.key))
    expect((s.renderedLayout as unknown[]).length).toBe(7)
    expect((s.domNodes as number) > 0).toBe(true)
  })

  it('滚动后窗口移动；pinned 行额外保留在 DOM（renderedEntries=实际 DOM 行数）；失焦后回收', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const scroller = wrapper.find('[data-jobs-virtual-scroll]')
    const el = scroller.element as HTMLElement

    // 先滚到 600 使 j:10 在窗口内，再聚焦 j:10 行内按钮（pinned）
    el.scrollTop = 600
    el.dispatchEvent(new Event('scroll'))
    await settle(wrapper)
    const btn = wrapper.find('[data-vrow-key="j:10"] .row-btn').element as HTMLButtonElement
    btn.focus()
    await nextTick()
    expect((snapshot().pinnedKey as string)).toBe('j:10')

    // 滚到 1200 使 j:10 出窗
    el.scrollTop = 1200
    el.dispatchEvent(new Event('scroll'))
    await settle(wrapper)
    const s = snapshot()
    expect(s.scrollTop).toBe(1200)
    expect(s.visibleStart).toBe(20)
    expect(s.visibleEnd).toBe(25)
    expect(s.pinnedKey).toBe('j:10')
    // j:10 不在窗口内（rangeStart > 10），但 pin 使其仍在 DOM 且焦点保留
    expect((s.rangeStart as number) > 10).toBe(true)
    expect(wrapper.find('[data-vrow-key="j:10"]').exists()).toBe(true)
    expect(document.activeElement).toBe(btn)
    expect((s.renderedKeys as string[])).toContain('j:10')
    expect(s.renderedEntries).toBe(s.renderedRows)
    expect(s.renderedEntries).toBe((s.rangeEnd as number) - (s.rangeStart as number) + 1)
    expect(s.renderedEntries).toBe(wrapper.findAll('[data-vrow-key]').length)
    expect(wrapper.find('[data-vrow-key="j:10"]').attributes('aria-posinset')).toBe('10')

    // 失焦 → 清 pinned，pin 行被回收
    btn.blur()
    await sleep(15)
    await settle(wrapper)
    expect(snapshot().pinnedKey).toBeNull()
    expect(wrapper.find('[data-vrow-key="j:10"]').exists()).toBe(false)
  })

  it('appendFrom=旧行数：追加后保持 scrollTop/顶部可见行，总高与总行数增长；appendFrom=null 全量替换回顶', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const el = wrapper.find('[data-jobs-virtual-scroll]').element as HTMLElement
    el.scrollTop = 600
    el.dispatchEvent(new Event('scroll'))
    await settle(wrapper)
    const before = snapshot()
    expect(before.scrollTop).toBe(600)
    expect(before.visibleStart).toBe(10)

    const appended = looseRows(31, 50)
    await wrapper.setProps({ rows: [...rows, ...appended], version: 2, appendFrom: 30 })
    await settle(wrapper)
    const after = snapshot()
    expect(after.scrollTop).toBe(600)
    expect(after.visibleStart).toBe(before.visibleStart)
    expect(after.visibleEnd).toBe(before.visibleEnd)
    expect(after.renderedKeys).toEqual(before.renderedKeys)
    expect(after.loadedRows).toBe(50)
    expect(after.totalHeight).toBe(3000)
    expect(after.rowKeys).toHaveLength(50)
    expect(wrapper.find('[data-vrow-key="j:50"]').exists()).toBe(false) // 尾部新行不在窗口

    // 全量替换（筛选/刷新/操作后）：回顶、清 measured、窗口回到开头
    const filtered = looseRows(1, 5)
    await wrapper.setProps({ rows: filtered, version: 3, appendFrom: null })
    await settle(wrapper)
    const replaced = snapshot()
    expect(replaced.scrollTop).toBe(0)
    expect(replaced.rangeStart).toBe(0)
    expect(replaced.loadedRows).toBe(5)
    expect(replaced.renderedKeys).toEqual(['j:1', 'j:2', 'j:3', 'j:4', 'j:5'])
    expect(el.scrollTop).toBe(0)
  })

  it('动态高度 + 锚点补偿：滚动中实测上方行变高，scrollTop 补偿保持锚点行顶部位置', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const el = wrapper.find('[data-jobs-virtual-scroll]').element as HTMLElement
    // 滚动到 600：视口顶部锚点 j:11（index 10, offset 600）；窗口含 index 8..16
    el.scrollTop = 600
    el.dispatchEvent(new Event('scroll'))
    await settle(wrapper)
    const v = snapshot()
    expect(v.scrollTop).toBe(600)
    expect(v.visibleStart).toBe(10)
    expect(v.renderedKeys).toContain('j:9')

    // j:9 在锚点上方（overscan 窗口内且已渲染）；实测它变为 180px（+120）
    const row9 = wrapper.find('[data-vrow-key="j:9"]').element as HTMLElement
    row9.getBoundingClientRect = () => ({ height: 180, width: 800, top: 0, left: 0, right: 800, bottom: 180, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    wrapper.vm.refreshMeasurements()
    await settle(wrapper)
    const after = snapshot()
    expect(after.measuredCount).toBe(1)
    // 锚点行 index10 新 offset = 600 + 120 = 720 → scrollTop 补偿到 720；visibleStart 仍 10（锚点行顶部）
    expect(after.scrollTop).toBe(720)
    expect(el.scrollTop).toBe(720)
    expect(after.visibleStart).toBe(10)
    expect(after.totalHeight).toBe(1920)
    expect((after.renderedKeys as string[])).toContain('j:11')
    // 锚点行所在 DOM 的 offset 通过 renderedLayout 可验：j:11 top=720
    const layout = after.renderedLayout as Array<{ key: string; top: number; height: number }>
    expect(layout.find((x) => x.key === 'j:11')?.top).toBe(720)

    // append 新行保留 measured；新行（尾部，估算 60）追加后锚点行仍 720
    await wrapper.setProps({ rows: [...rows, ...looseRows(31, 35)], version: 2, appendFrom: 30 })
    await settle(wrapper)
    const appended = snapshot()
    expect(appended.measuredCount).toBe(1)
    expect(appended.scrollTop).toBe(720)
    expect(appended.visibleStart).toBe(10)
    expect(appended.totalHeight).toBe(1920 + 5 * 60)
  })

  it('键盘 ArrowDown / End / Home 按行移动焦点并滚入视口；ARIA posinset 随行号更新', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const firstBtn = wrapper.find('[data-vrow-key="j:1"] .row-btn').element as HTMLButtonElement
    firstBtn.focus()
    await nextTick()
    await firstBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await sleep(15)
    await settle(wrapper)
    let active = document.activeElement as HTMLElement | null
    expect(active?.classList.contains('row-btn')).toBe(true)
    expect(active?.closest('[data-vrow-key]')?.getAttribute('data-vrow-key')).toBe('j:2')

    // End → 最后一行（自动滚动到尾部、渲染并聚焦）
    active?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    await sleep(20)
    await settle(wrapper)
    active = document.activeElement as HTMLElement | null
    expect(active?.closest('[data-vrow-key]')?.getAttribute('data-vrow-key')).toBe('j:30')
    let s = snapshot()
    expect(s.pinnedKey).toBe('j:30')
    expect(s.visibleEnd).toBe(30)
    expect(wrapper.find('[data-vrow-key="j:30"]').attributes('aria-posinset')).toBe('30')

    // Home → 第一行并回顶
    active?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    await sleep(20)
    await settle(wrapper)
    active = document.activeElement as HTMLElement | null
    expect(active?.closest('[data-vrow-key]')?.getAttribute('data-vrow-key')).toBe('j:1')
    s = snapshot()
    expect(s.scrollTop).toBe(0)
    expect(s.visibleStart).toBe(0)

    // 输入框内不拦截方向键（不移动行焦点）
    const input = document.createElement('input')
    wrapper.find('[data-jobs-virtual-scroll]').element.appendChild(input)
    input.focus()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await settle(wrapper)
    expect(document.activeElement).toBe(input)
  })

  it('ARIA：group-header level=1 / group-child level=2 / loose level=1；labels 含总任务/属于/任务；解构 slot 正常', async () => {
    const rows: JobVirtualRow[] = [
      { key: 'j:1', kind: 'loose-job', job: mkJob(1) },
      {
        key: 'g:100',
        kind: 'group-header',
        job: mkJob(100, { name: '总组A' }),
        kids: [mkJob(101, { name: '子任务A1', parent_id: 100 })],
        parentJobId: 100,
        parentName: '总组A',
        kidCount: 1,
      },
      {
        key: 'k:100:101',
        kind: 'group-child',
        job: mkJob(101, { name: '子任务A1', parent_id: 100 }),
        parentJobId: 100,
        parentName: '总组A',
        kidCount: 1,
        childIndex: 0,
        isFirstChild: true,
        isLastChild: true,
      },
    ]
    const wrapper = mountList(rows)
    await settle(wrapper)
    const all = wrapper.findAll('[data-vrow-key]')
    expect(all.map((r) => r.attributes('data-vrow-key'))).toEqual(['j:1', 'g:100', 'k:100:101'])
    expect(all[0].attributes('aria-level')).toBe('1')
    expect(all[0].attributes('aria-label')).toContain('任务 job-1')
    expect(all[1].attributes('aria-level')).toBe('1')
    expect(all[1].attributes('aria-label')).toContain('总任务 总组A')
    expect(all[1].attributes('aria-label')).toContain('1 个子任务')
    expect(all[2].attributes('aria-level')).toBe('2')
    expect(all[2].attributes('aria-label')).toContain('子任务 子任务A1')
    expect(all[2].attributes('aria-label')).toContain('属于总任务 总组A')
    expect(all.map((r) => r.attributes('aria-posinset'))).toEqual(['1', '2', '3'])
    expect(all.map((r) => r.attributes('aria-setsize'))).toEqual(['3', '3', '3'])
    const s = snapshot()
    expect(s.allKinds).toEqual({ groupHeader: 1, groupChild: 1, looseJob: 1 })
    expect(s.entryKeys).toEqual(['j:1', 'g:100'])
    expect(s.rowKeys).toEqual(['j:1', 'g:100', 'k:100:101'])
    expect((s.domNodes as number) > 0).toBe(true)
  })

  it('聚焦行被数据替换移除：焦点兜底到滚动容器（不落 body）；外部引用/卸载清理 hook', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const btn = wrapper.find('[data-vrow-key="j:5"] .row-btn').element as HTMLButtonElement
    btn.focus()
    await nextTick()
    expect(document.activeElement).toBe(btn)
    // 模拟刷新/筛选把行整体替换（j:5 不再存在）
    await wrapper.setProps({ rows: looseRows(100, 110), version: 2, appendFrom: null })
    await sleep(20)
    await settle(wrapper)
    expect(wrapper.find('[data-vrow-key="j:5"]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.find('[data-jobs-virtual-scroll]').element)
    expect(document.activeElement).not.toBe(document.body)

    // 诊断 hook 内容只有 key/计数/范围（不含任务名/字段正文）
    const raw = JSON.stringify(snapshot())
    expect(raw).not.toContain('job-5')
    expect(raw).not.toContain('source_conn_id')
    expect(raw).not.toContain('target_db')
    // 卸载清理 hook
    wrapper.unmount()
    expect((window as unknown as { __D2X_JOBS_VIRTUAL__?: unknown }).__D2X_JOBS_VIRTUAL__).toBeUndefined()
  })

  it('键盘 End 后动态实测使底部行高增大：reveal 再次滚动，末行仍进入可视窗口（visibleEnd=末行、DOM 含最后行）', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const scroller = wrapper.find('[data-jobs-virtual-scroll]')
    ;(scroller.element as HTMLElement).focus()
    await scroller.trigger('keydown', { key: 'End', bubbles: true, cancelable: true })
    await sleep(25)
    await settle(wrapper)
    let s = snapshot()
    expect(s.visibleEnd).toBe(30)
    expect(s.renderedKeys).toContain('j:30')
    const beforeEnd = s.visibleEnd as number
    expect(beforeEnd).toBe(30)
    // 模拟 ResizeObserver 实测：当前渲染的底部 7 行实际 90px（估算 60）→ totalHeight 增大、锚点补偿
    const renderedRows = wrapper.findAll('[data-vrow-key]')
    for (const r of renderedRows) {
      ;(r.element as HTMLElement).getBoundingClientRect = () =>
        ({ height: 90, width: 800, top: 0, left: 0, right: 800, bottom: 90, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    }
    wrapper.vm.refreshMeasurements()
    await settle(wrapper)
    s = snapshot()
    expect(s.measuredCount).toBe(renderedRows.length)
    expect(s.renderedMeasuredCount).toBe(s.renderedEntries)
    expect((s.renderedUnmeasuredKeys as string[]).length).toBe(0)
    expect(s.totalHeight).toBe(23 * 60 + 7 * 90)
    // 仅靠锚点补偿 scrollTop 会停在 1560（末行 top=1920 超出视口 1860）；reveal 必须再滚到底 1710。
    expect(s.visibleEnd).toBe(30)
    expect(s.visibleStart as number).toBeLessThanOrEqual(27)
    expect(s.renderedKeys).toContain('j:30')
    expect(wrapper.find('[data-vrow-key="j:30"]').exists()).toBe(true)
    expect(s.scrollTop).toBe(1710)
  })

  it('聚焦按钮因操作变 disabled 失焦到 body → 行随后被替换：保留 lastFocusedRowKey，焦点 fallback 到滚动容器（不落 body）', async () => {
    const rows = looseRows(1, 30)
    const wrapper = mountList(rows)
    await settle(wrapper)
    const btn = wrapper.find('[data-vrow-key="j:5"] .row-btn').element as HTMLButtonElement
    btn.focus()
    await nextTick()
    expect(snapshot().pinnedKey).toBe('j:5')
    // 模拟 busyToggle 让按钮 disabled：真实浏览器把焦点移到 body；happy-dom 不自动移，这里手动派发 focusout 并移除按钮
    btn.disabled = true
    btn.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    btn.remove()
    document.body.focus()
    await sleep(20)
    expect(document.activeElement).not.toBe(btn)
    // 操作完成：列表整体替换，j:5 不在新列表
    await wrapper.setProps({ rows: looseRows(100, 110), version: 2, appendFrom: null })
    await sleep(20)
    await settle(wrapper)
    expect(wrapper.find('[data-vrow-key="j:5"]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.find('[data-jobs-virtual-scroll]').element)
    expect(document.activeElement).not.toBe(document.body)
  })
})
