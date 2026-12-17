// @vitest-environment happy-dom
/**
 * Round5 RUNS-INP-03：搜索输入隔离组件测试。
 * 覆盖：本地 draft 不向上逐键 emit、240ms debounce 只 emit 一次、flush 立即应用、外部清空/回填同步并取消旧 timer、
 * IME compositionstart/update 期间不发请求、compositionend 后仅 1 次、待应用状态轻量反馈、卸载清 timer。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import RunsSearchInput from '../RunsSearchInput.vue'

let wrapper: VueWrapper<any> | null = null
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  try { wrapper?.unmount() } catch { /* already unmounted */ }
  wrapper = null
  vi.useRealTimers()
})

function mountInput(props: Record<string, unknown> = {}) {
  const w = mount(RunsSearchInput, {
    props: { modelValue: '', placeholder: '搜任务', ariaLabel: '搜索同步历史', debounceMs: 240, ...props },
  })
  wrapper = w
  return w
}
async function inputValue(w: VueWrapper<any>, value: string, extra: Record<string, unknown> = {}) {
  const el = w.find('input').element as HTMLInputElement
  el.value = value
  await w.find('input').trigger('input', extra)
  await nextTick()
}

describe('RunsSearchInput — 真实 input/debounce（不逐键上抛）', () => {
  it('连续键入 6 字符：每个 input 只改本地 draft（无 emit），240ms 后只 emit 一次最终值', async () => {
    const w = mountInput()
    for (const v of ['A', 'AC', 'ACD', 'ACDO', 'ACDOC', 'ACDOCA']) {
      await inputValue(w, v)
      expect(w.emitted('search')).toBeUndefined() // 未到防抖点不 emit → 父级不请求/不重渲染
      expect(w.find('.hsearch-pending').exists()).toBe(true) // 轻量即时反馈（sr-only + spinner）
      expect(w.find('.hsearch-pending').attributes('data-hist-filtering')).toBe('1')
      expect(w.find('.hsearch-pending').attributes('role')).toBe('status')
    }
    expect(w.find('input').element.value).toBe('ACDOCA')
    await vi.advanceTimersByTimeAsync(239)
    expect(w.emitted('search')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(w.emitted('search')).toEqual([['ACDOCA']])
    // 父级应用后 modelValue 回填 → pending 消失
    await w.setProps({ modelValue: 'ACDOCA' })
    await nextTick()
    expect(w.find('.hsearch-pending').exists()).toBe(false)
    expect(w.find('.hsearch-spin').exists()).toBe(false)
    // 再等也不重复 emit
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('search')).toHaveLength(1)
  })

  it('fill()（value+input）与 paste 同理：240ms 后一次 emit；trim 后比较/上抛', async () => {
    const w = mountInput()
    await inputValue(w, '  VBAK  ')
    await vi.advanceTimersByTimeAsync(240)
    expect(w.emitted('search')).toEqual([['VBAK']])
    // 输入与已应用值相同（仅空白差异）→ 不 emit
    await w.setProps({ modelValue: 'VBAK' })
    await inputValue(w, 'VBAK')
    await vi.advanceTimersByTimeAsync(300)
    expect(w.emitted('search')).toHaveLength(1)
  })

  it('Enter/Esc 不被拦截（保持原生 type=search 行为；无自定义 keydown preventDefault）', async () => {
    const w = mountInput()
    const inp = w.find('input')
    expect(inp.attributes('type')).toBe('search')
    expect(inp.attributes('autocomplete')).toBe('off')
    expect(inp.attributes('aria-label')).toBe('搜索同步历史')
    expect(inp.attributes('placeholder')).toBe('搜任务')
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    inp.element.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(false)
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    inp.element.dispatchEvent(esc)
    expect(esc.defaultPrevented).toBe(false)
  })

  it('flush()：切换状态/类型/日期前 capture 调用 → 立即 emit 尚未防抖的草稿；旧 timer 被取消不重复', async () => {
    const w = mountInput()
    await inputValue(w, 'ACDOCA')
    ;(w.vm as any).flush()
    expect(w.emitted('search')).toEqual([['ACDOCA']])
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('search')).toHaveLength(1)
    // 无草稿差异时 flush 不 emit
    await w.setProps({ modelValue: 'ACDOCA' })
    ;(w.vm as any).flush()
    expect(w.emitted('search')).toHaveLength(1)
  })

  it('外部清空/重置/回填：立即同步 input.value 并取消 pending timer（旧草稿不再发请求）', async () => {
    const w = mountInput({ modelValue: '旧词' }) // 父级已应用旧词
    await inputValue(w, 'ACDOCA')
    expect(w.find('.hsearch-pending').exists()).toBe(true)
    await w.setProps({ modelValue: '' }) // 清筛选/重置（旧词→''，watch 触发）
    await nextTick()
    expect(w.find('input').element.value).toBe('')
    expect(w.find('.hsearch-pending').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('search')).toBeUndefined() // 旧草稿 timer 已取消
    // 回填（例如父级从 URL 恢复）→ draft 同步
    await w.setProps({ modelValue: 'VBAK' })
    await nextTick()
    expect(w.find('input').element.value).toBe('VBAK')
    ;(w.vm as any).clear()
    await nextTick()
    expect(w.find('input').element.value).toBe('')
  })

  it('busy prop（父级请求在途）：持续显示轻量 pending，直到响应结束返回 false；不产生额外 emit/请求', async () => {
    const w = mountInput({ modelValue: 'ACDOCA', busy: true })
    await nextTick()
    expect(w.find('.hsearch-pending').exists()).toBe(true)
    expect(w.find('.hsearch-spin').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('search')).toBeUndefined()
    await w.setProps({ busy: false })
    await nextTick()
    expect(w.find('.hsearch-pending').exists()).toBe(false)
    expect(w.find('.hsearch-spin').exists()).toBe(false)
  })
})

describe('RunsSearchInput — IME composition', () => {
  it('compositionstart/update 期间不调度请求；compositionend 后仅 1 次（组合中不把拼音发出去）', async () => {
    const w = mountInput()
    const inp = w.find('input')
    await inp.trigger('compositionstart')
    // 拼音组合中的 input 事件（isComposing=true）→ 只更新 draft/pending，不调度
    await inputValue(w, 'z', { isComposing: true })
    await inputValue(w, 'zhong', { isComposing: true })
    await inp.trigger('compositionupdate', { data: 'zhong' })
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('search')).toBeUndefined()
    expect(w.find('.hsearch-pending').exists()).toBe(true)
    // 组合结束（最终中文/关键词），240ms 后只 emit 一次
    ;(inp.element as HTMLInputElement).value = 'ACDOCA'
    await inp.trigger('compositionend', { data: 'ACDOCA' })
    await nextTick()
    await vi.advanceTimersByTimeAsync(239)
    expect(w.emitted('search')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(w.emitted('search')).toEqual([['ACDOCA']])
    await w.setProps({ modelValue: 'ACDOCA' })
    await nextTick()
    // 若 compositionend 后浏览器再补一个 input（常见）→ clear/reschedule，仍只 1 次
    await inputValue(w, 'ACDOCA')
    await vi.advanceTimersByTimeAsync(300)
    expect(w.emitted('search')).toHaveLength(1)
  })

  it('已有 pending timer 时开始新 composition：取消旧 timer，不会在组合中途发出旧查询', async () => {
    const w = mountInput()
    const inp = w.find('input')
    await inputValue(w, 'AC')
    await vi.advanceTimersByTimeAsync(100) // 距 emit 还有 140ms
    await inp.trigger('compositionstart')
    await vi.advanceTimersByTimeAsync(400)
    expect(w.emitted('search')).toBeUndefined()
    await inp.trigger('compositionend')
    await vi.advanceTimersByTimeAsync(240)
    // draft 仍为 'AC'，modelValue '' → emit 'AC' 一次
    expect(w.emitted('search')).toEqual([['AC']])
  })

  it('compositionupdate 期间只更新本地 draft；pending 不产生误请求；卸载清理 timer', async () => {
    const w = mountInput()
    const inp = w.find('input')
    await inp.trigger('compositionstart')
    ;(inp.element as HTMLInputElement).value = 'shan'
    await inp.trigger('compositionupdate', { data: 'shan' })
    await nextTick()
    expect((w.vm as any).getDraft()).toBe('shan')
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('search')).toBeUndefined()
    await inputValue(w, 'shanxi')
    w.unmount()
    wrapper = null
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('search')).toBeUndefined() // 卸载后 timer 已清
  })
})
