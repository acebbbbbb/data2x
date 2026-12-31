// @vitest-environment happy-dom
/**
 * Catalog.vue（FE-11）组件测试：
 * - 列表乱序响应：旧请求不覆盖新结果，也不提前清掉新请求的 loading；
 * - 详情乱序响应：A 晚到不能覆盖 B 的标题/编辑表单；
 * - conn_id/schema 与 total 口径：点击 schema 时参数传给列表接口，文案显示 已显示/共。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { vSheet } from '../../lib/sheetDirective'
import { resetModalStack } from '../../components/jobs/modalStack'

const m = vi.hoisted(() => ({
  tree: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  put: vi.fn(),
  refresh: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../api', () => ({
  api: {
    catalog: {
      tree: m.tree,
      list: m.list,
      get: m.get,
      put: m.put,
      refresh: m.refresh,
    },
  },
}))

vi.mock('../../lib/feedback', () => ({
  confirmDialog: m.confirmDialog,
  toast: m.toast,
  toastError: m.toastError,
}))

import Catalog from '../Catalog.vue'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function item(over: Record<string, unknown> = {}) {
  return {
    conn_id: 1,
    schema: 'SAP',
    tbl: 'T_A',
    layer: 'ODS',
    owner: 'ownerA',
    sensitivity: 'internal',
    tags: '',
    updated_at: '',
    ...over,
  }
}

const tree = [
  {
    conn_id: '7',
    name: 'HANA 生产',
    schemas: [{ schema: 'SAP', tables: 2 }],
  },
]

let wrapper: VueWrapper | null = null
function mountView() {
  wrapper = mount(Catalog, {
    attachTo: document.body,
    global: { directives: { sheet: vSheet }, stubs: { AppIcon: true } },
  })
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  m.tree.mockResolvedValue(tree)
  m.list.mockResolvedValue({ items: [item()], total: 1 })
  m.refresh.mockResolvedValue({ ok: true, scanned: 1, added: 0, updated: 1 })
  m.get.mockResolvedValue(item())
  m.put.mockResolvedValue(item())
  m.confirmDialog.mockResolvedValue(false)
})

afterEach(() => {
  try {
    wrapper?.unmount()
  } catch {
    /* ignore */
  }
  wrapper = null
  resetModalStack()
  document.body.innerHTML = ''
})

describe('FE-11 Catalog 列表乱序与口径', () => {
  it('旧列表响应迟到不覆盖新结果，也不提前清 loading；conn_id/schema 会传给列表接口', async () => {
    const w = mountView()
    await flushPromises()
    await nextTick()
    expect(m.list).toHaveBeenCalledTimes(1)
    expect(m.list.mock.calls[0]).toEqual(['', '', 200, '', ''])

    // 点 schema 节点：picked 变化触发列表请求，携带 conn_id/schema
    m.list.mockResolvedValueOnce({ items: [item({ conn_id: 7, tbl: 'T_SCHEMA' })], total: 1 })
    await w.find('button.schema-row').trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.list).toHaveBeenCalledTimes(2)
    expect(m.list.mock.calls[1]).toEqual(['', '', 200, '7', 'SAP'])
    expect(w.text()).toContain('T_SCHEMA')

    // 清空 picked 回到全部，再制造两次 layer 切换的乱序
    m.list.mockResolvedValueOnce({ items: [item({ tbl: 'T_ALL' })], total: 1 })
    await w.findAll('.tree-head button').find((b) => b.text().trim() === '全部')!.trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.list).toHaveBeenCalledTimes(3)

    const layerSelect = w.find('select[aria-label="按图层过滤"]')
    const dOld = deferred<unknown>()
    const dNew = deferred<unknown>()
    m.list.mockReturnValueOnce(dOld.promise).mockReturnValueOnce(dNew.promise)
    await layerSelect.setValue('ODS')
    await nextTick()
    expect(m.list).toHaveBeenCalledTimes(4)
    expect(m.list.mock.calls[3]).toEqual(['', 'ODS', 200, '', ''])
    await layerSelect.setValue('DWD')
    await nextTick()
    expect(m.list).toHaveBeenCalledTimes(5)
    expect(m.list.mock.calls[4]).toEqual(['', 'DWD', 200, '', ''])

    // 先发的 ODS 先返回（过期）：不能写入结果，也不能提前清 loading
    dOld.resolve({ items: [item({ tbl: 'T_OLD_ODS' })], total: 1 })
    await flushPromises()
    await nextTick()
    expect(w.text()).not.toContain('T_OLD_ODS')
    expect(w.text()).toContain('加载中…')

    // 后发的 DWD 返回：写入并结束 loading
    dNew.resolve({ items: [item({ tbl: 'T_NEW_DWD' })], total: 1 })
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('T_NEW_DWD')
    expect(w.text()).not.toContain('加载中…')

    // 再切一轮：新响应先到、旧响应后到，旧响应不得覆盖
    const dSlow = deferred<unknown>()
    const dFast = deferred<unknown>()
    m.list.mockReturnValueOnce(dSlow.promise).mockReturnValueOnce(dFast.promise)
    await layerSelect.setValue('ODS')
    await nextTick()
    await layerSelect.setValue('DWD')
    await nextTick()
    dFast.resolve({ items: [item({ tbl: 'T_FAST_DWD' })], total: 1 })
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('T_FAST_DWD')
    dSlow.resolve({ items: [item({ tbl: 'T_SLOW_ODS' })], total: 1 })
    await flushPromises()
    await nextTick()
    expect(w.text()).toContain('T_FAST_DWD')
    expect(w.text()).not.toContain('T_SLOW_ODS')
  })

  it('total 口径：显示「已显示 shown / 共 total 条」，total 取后端返回', async () => {
    m.list.mockResolvedValueOnce({ items: [item({ tbl: 'T_A' }), item({ tbl: 'T_B' })], total: 37 })
    const w = mountView()
    await flushPromises()
    await nextTick()
    const head = w.find('.list-head').text()
    expect(head).toContain('已显示 2 / 共 37 条')
  })
})

describe('FE-11 Catalog 详情乱序', () => {
  it('A 详情晚到不覆盖 B 的抽屉标题与编辑表单', async () => {
    m.list.mockResolvedValueOnce({
      items: [item({ tbl: 'T_A' }), item({ tbl: 'T_B', layer: 'DWD', owner: 'ownerB' })],
      total: 2,
    })
    const w = mountView()
    await flushPromises()
    await nextTick()

    const btns = w.findAll('button.tname-btn')
    expect(btns.length).toBe(2)
    const dA = deferred<unknown>()
    const dB = deferred<unknown>()
    m.get.mockReturnValueOnce(dA.promise).mockReturnValueOnce(dB.promise)

    await btns[0].trigger('click')
    await nextTick()
    expect(m.get).toHaveBeenCalledWith(1, 'SAP', 'T_A')
    expect(w.find('.overlay').exists()).toBe(true)

    await btns[1].trigger('click')
    await nextTick()
    expect(m.get).toHaveBeenCalledWith(1, 'SAP', 'T_B')

    // B 先返回
    dB.resolve({
      tbl: 'T_B',
      conn_id: 1,
      schema: 'SAP',
      layer: 'DWD',
      owner: 'ownerB',
      sensitivity: 'sensitive',
      description: 'desc B',
      tags: 'b1',
      related_jobs: [],
    })
    await flushPromises()
    await nextTick()
    expect(w.find('.drawer h2').text()).toBe('T_B')
    expect((w.find('input[placeholder="例如 data-eng"]').element as HTMLInputElement).value).toBe('ownerB')

    // A 详情迟到：不得覆盖 B
    dA.resolve({
      tbl: 'T_A',
      conn_id: 1,
      schema: 'SAP',
      layer: 'ODS',
      owner: 'ownerA',
      sensitivity: 'internal',
      description: 'desc A',
      tags: 'a1',
      related_jobs: [],
    })
    await flushPromises()
    await nextTick()
    expect(w.find('.drawer h2').text()).toBe('T_B')
    expect((w.find('input[placeholder="例如 data-eng"]').element as HTMLInputElement).value).toBe('ownerB')
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toBe('desc B')

    // 关闭后再让一个在途请求返回：不得重新写入/打开
    const dC = deferred<unknown>()
    m.get.mockReturnValueOnce(dC.promise)
    await w.findAll('button.tname-btn')[0].trigger('click')
    await nextTick()
    await w.findAll('.sheet-foot button').find((b) => b.text().trim() === '取消')!.trigger('click')
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
    dC.resolve({ tbl: 'T_A', conn_id: 1, schema: 'SAP', owner: 'late' })
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)
  })
})

describe('FE-04 Catalog 详情抽屉守卫', () => {
  it('编辑改脏后 Esc/关闭/取消走确认，继续编辑保留值；确认放弃后关闭', async () => {
    m.list.mockResolvedValueOnce({ items: [item({ tbl: 'T_A', owner: 'ownerA' })], total: 1 })
    const w = mountView()
    await flushPromises()
    await nextTick()

    await w.findAll('button.tname-btn')[0].trigger('click')
    await flushPromises()
    await nextTick()
    const owner = w.find('input[placeholder="例如 data-eng"]')
    expect((owner.element as HTMLInputElement).value).toBe('ownerA')
    await owner.setValue('owner-changed')

    // Esc 走 v-sheet="requestClose"
    m.confirmDialog.mockResolvedValueOnce(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(1)
    expect(m.confirmDialog.mock.calls[0][0].title).toBe('放弃未保存的修改？')
    expect(m.confirmDialog.mock.calls[0][0].message).toContain('表详情（T_A）')
    expect(w.find('.overlay').exists()).toBe(true)
    expect((owner.element as HTMLInputElement).value).toBe('owner-changed')

    // 头部「关闭」按钮同样走守卫
    m.confirmDialog.mockResolvedValueOnce(false)
    await w.findAll('.drawer .sheet-head button').find((b) => b.text().trim() === '关闭')!.trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(2)
    expect(w.find('.overlay').exists()).toBe(true)
    expect((owner.element as HTMLInputElement).value).toBe('owner-changed')

    // 取消按钮走守卫；确认放弃后才关闭
    m.confirmDialog.mockResolvedValueOnce(true)
    await w.findAll('.sheet-foot button').find((b) => b.text().trim() === '取消')!.trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).toHaveBeenCalledTimes(3)
    expect(w.find('.overlay').exists()).toBe(false)
  })

  it('保存中禁用关闭/取消/编辑且遮罩不可关；失败保持打开、错误 role=alert 并聚焦；成功后重置基线', async () => {
    m.list.mockResolvedValueOnce({ items: [item({ tbl: 'T_A' })], total: 1 })
    const w = mountView()
    await flushPromises()
    await nextTick()
    const openDrawer = async () => {
      await w.findAll('button.tname-btn')[0].trigger('click')
      await flushPromises()
      await nextTick()
    }
    const btnByText = (scope: string, text: string) => {
      const b = w.find(scope).findAll('button').find((x) => x.text().trim() === text)
      if (!b) throw new Error(`未找到按钮：${text}`)
      return b
    }
    await openDrawer()
    await w.find('input[placeholder="例如 data-eng"]').setValue('owner-new')

    const d = deferred<unknown>()
    m.put.mockReturnValueOnce(d.promise)
    await btnByText('.sheet-foot', '保存元数据').trigger('click')
    await nextTick()
    expect(m.put).toHaveBeenCalledTimes(1)
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeDefined()
    expect(btnByText('.drawer .sheet-head', '关闭').attributes('disabled')).toBeDefined()
    expect(btnByText('.sheet-foot', '取消').attributes('disabled')).toBeDefined()

    m.toast.mockClear()
    await w.find('.overlay').trigger('click')
    await flushPromises()
    expect(m.toast).toHaveBeenCalledWith('正在保存，请稍候再关闭', 'info')
    expect(w.find('.overlay').exists()).toBe(true)

    d.reject(new Error('保存元数据失败：权限不足'))
    await flushPromises()
    await nextTick()
    await nextTick()
    const errEl = w.find('.save-err')
    expect(errEl.exists()).toBe(true)
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text()).toContain('保存元数据失败：权限不足')
    expect(document.activeElement).toBe(errEl.element)
    expect(w.find('.overlay').exists()).toBe(true)
    expect(w.find('fieldset.plain-fieldset').attributes('disabled')).toBeUndefined()

    // 保存成功：关闭并重置基线
    m.put.mockResolvedValueOnce(item({ tbl: 'T_A', owner: 'owner-new' }))
    await btnByText('.sheet-foot', '保存元数据').trigger('click')
    await flushPromises()
    await nextTick()
    expect(w.find('.overlay').exists()).toBe(false)

    // 重新打开后直接取消：不弹确认（基线已重置）
    m.confirmDialog.mockClear()
    await openDrawer()
    await btnByText('.sheet-foot', '取消').trigger('click')
    await flushPromises()
    await nextTick()
    expect(m.confirmDialog).not.toHaveBeenCalled()
    expect(w.find('.overlay').exists()).toBe(false)
  })
})
