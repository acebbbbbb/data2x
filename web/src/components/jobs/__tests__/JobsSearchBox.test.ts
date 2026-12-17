// @vitest-environment happy-dom
/** Round 6 JOBS-INP：轻量搜索输入组件 —— 本地输入只更新自身，debounce/提交/清空/外部回填语义保持。 */
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import JobsSearchBox from '../JobsSearchBox.vue'

describe('JobsSearchBox（Round 6 输入隔离）', () => {
  it('逐键输入只 emit input 并更新本地输入框；不要求父级重渲染；Enter/Esc/清空事件正确', async () => {
    const wrapper = mount(JobsSearchBox, { props: { value: '' } })
    const inp = wrapper.find('.search-inp')
    expect(wrapper.find('.search-clear').exists()).toBe(false)
    await inp.setValue('M')
    await inp.setValue('Mo')
    await inp.setValue('Mock')
    expect(wrapper.emitted('input')).toEqual([['M'], ['Mo'], ['Mock']])
    expect((inp.element as HTMLInputElement).value).toBe('Mock')
    expect(wrapper.find('.search-clear').exists()).toBe(true)

    await inp.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('commit')).toHaveLength(1)

    await inp.trigger('keydown', { key: 'Escape' })
    expect(wrapper.emitted('clear')).toHaveLength(1)
    expect((inp.element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('.search-clear').exists()).toBe(false)
  })

  it('点击清空按钮 emit clear 并清空本地值；props.value 应用/重置/回填时同步输入框', async () => {
    const wrapper = mount(JobsSearchBox, { props: { value: '' } })
    const inp = wrapper.find('.search-inp')
    await inp.setValue('Mock')
    await wrapper.find('.search-clear').trigger('click')
    expect(wrapper.emitted('clear')).toHaveLength(1)
    expect((inp.element as HTMLInputElement).value).toBe('')

    // debounce 应用后 props.value 变为已应用值（本地已有相同文本）→ 不重复覆盖/不丢焦点
    await inp.setValue('ACDOCA')
    await wrapper.setProps({ value: 'ACDOCA' })
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('ACDOCA')

    // 外部 reset / URL 回填 / 清空：props.value 变化 → 本地同步
    await wrapper.setProps({ value: '' })
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('')
    await wrapper.setProps({ value: '订单' })
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('订单')
    expect(wrapper.find('.search-clear').exists()).toBe(true)
  })
})

describe('JobsSearchBox（Round 7 R7-01 IME composition）', () => {
  function keydown(el: HTMLInputElement, init: { key: string; isComposing?: boolean; keyCode?: number }): KeyboardEvent {
    const ev = new KeyboardEvent('keydown', { key: init.key, bubbles: true, cancelable: true, isComposing: !!init.isComposing })
    if (init.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: init.keyCode })
    el.dispatchEvent(ev)
    return ev
  }
  it('compositionstart 后中间态 input 不发父级；compositionend 最终文本只 emit 一次；随后最终 input 不重复', async () => {
    const wrapper = mount(JobsSearchBox, { props: { value: '' } })
    const inp = wrapper.find('.search-inp')
    await inp.trigger('compositionstart')
    await inp.setValue('tong')
    await inp.setValue('tongbu')
    expect(wrapper.emitted('input')).toBeUndefined()
    expect((inp.element as HTMLInputElement).value).toBe('tongbu')
    // 浏览器先 compositionend 更新为最终中文
    ;(inp.element as HTMLInputElement).value = '同步'
    await inp.trigger('compositionend', { data: '同步' })
    expect(wrapper.emitted('input')).toEqual([['同步']])
    // Chrome/Safari 可能在 compositionend 之后再发一次最终 input（同值）→ 必须吞掉，不重复 emit
    await inp.trigger('input')
    expect(wrapper.emitted('input')).toEqual([['同步']])
    // 之后正常输入不同值 → 照常 emit
    await inp.setValue('同步2')
    expect(wrapper.emitted('input')).toEqual([['同步'], ['同步2']])
  })

  it('组合态 Enter 不 commit、Escape 不 clear，且不 preventDefault（不阻断 IME 候选）；keyCode229/isComposing 同样 guard', async () => {
    const wrapper = mount(JobsSearchBox, { props: { value: '旧查询' } })
    const inp = wrapper.find('.search-inp')
    await inp.trigger('compositionstart')
    ;(inp.element as HTMLInputElement).value = '旧查询tongbu'
    await inp.trigger('input')
    const evEnter = keydown(inp.element as HTMLInputElement, { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(wrapper.emitted('commit')).toBeUndefined()
    expect(evEnter.defaultPrevented).toBe(false)
    const evEsc = keydown(inp.element as HTMLInputElement, { key: 'Escape', isComposing: true, keyCode: 229 })
    expect(wrapper.emitted('clear')).toBeUndefined()
    expect(evEsc.defaultPrevented).toBe(false)
    expect((inp.element as HTMLInputElement).value).toBe('旧查询tongbu')

    // 即使 composing 标志仍 true，普通 keydown Enter/Escape 也不得应用层 commit/clear/preventDefault
    const evEnter2 = keydown(inp.element as HTMLInputElement, { key: 'Enter' })
    expect(wrapper.emitted('commit')).toBeUndefined()
    expect(evEnter2.defaultPrevented).toBe(false)
    // isComposing/keyCode229（即使没有 compositionstart 标记）也不得 commit/clear
    ;(inp.element as HTMLInputElement).value = '旧查询'
    await inp.trigger('compositionend', { data: '旧查询' })
    // 上面的 compositionend 最终值与已应用值相同 → 不 emit（避免无变化重复应用）
    expect(wrapper.emitted('input')).toBeUndefined()
    const inp2 = mount(JobsSearchBox, { props: { value: '' } }).find('.search-inp')
    keydown(inp2.element as HTMLInputElement, { key: 'Enter', isComposing: true })
    keydown(inp2.element as HTMLInputElement, { key: 'Escape', keyCode: 229 })
    expect((inp2.element as HTMLInputElement).value).toBe('')
  })

  it('compositionend 后正常 Enter 提交、普通 Escape/clear 仍工作', async () => {
    const wrapper = mount(JobsSearchBox, { props: { value: '' } })
    const inp = wrapper.find('.search-inp')
    await inp.trigger('compositionstart')
    ;(inp.element as HTMLInputElement).value = '同步'
    await inp.trigger('compositionend', { data: '同步' })
    expect(wrapper.emitted('input')).toEqual([['同步']])
    const ev = keydown(inp.element as HTMLInputElement, { key: 'Enter' })
    expect(wrapper.emitted('commit')).toHaveLength(1)
    expect(ev.defaultPrevented).toBe(true)
    const evEsc = keydown(inp.element as HTMLInputElement, { key: 'Escape' })
    expect(wrapper.emitted('clear')).toHaveLength(1)
    expect(evEsc.defaultPrevented).toBe(true)
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('')
  })

  it('外部 props 回填/reset 不覆盖正在编辑（含组合中）的本地值；失焦后才同步；reset 清空输入', async () => {
    const wrapper = mount(JobsSearchBox, { props: { value: '旧值' } })
    const inp = wrapper.find('.search-inp')
    await inp.trigger('focusin')
    await inp.setValue('正在编辑')
    await wrapper.setProps({ value: '外部回填' })
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('正在编辑')
    await inp.trigger('compositionstart')
    ;(inp.element as HTMLInputElement).value = '正在编辑zhong'
    await inp.trigger('input')
    await wrapper.setProps({ value: '' }) // reset/外部清空也不应打断组合编辑
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('正在编辑zhong')
    expect(wrapper.emitted('clear')).toBeUndefined()
    // 组合取消/失焦后，外部 props 才可回填/重置（真实浏览器 blur 前会先 compositionend）
    ;(inp.element as HTMLInputElement).value = '正在编辑'
    await inp.trigger('compositionend', { data: '正在编辑' })
    await inp.trigger('focusout')
    await wrapper.setProps({ value: '外部回填' })
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('外部回填')
    await wrapper.setProps({ value: '' })
    await nextTick()
    expect((inp.element as HTMLInputElement).value).toBe('')
  })

  it('浏览器顺序差异：isComposing=false 的 beforeinput/input 作为最终确认只 emit 一次；Escape 仅清空 composition 时恢复原值且不 clear', async () => {
    const dispatchInputLike = (el: HTMLInputElement, type: 'beforeinput' | 'input', value: string, isComposing: boolean) => {
      el.value = value
      const ev = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'isComposing', { value: isComposing })
      Object.defineProperty(ev, 'inputType', { value: isComposing ? 'insertCompositionText' : 'insertFromComposition' })
      el.dispatchEvent(ev)
      return ev
    }
    // (a) 部分 Chromium/CDP 路径：Enter 确认组合只发非组合 beforeinput + input（无 compositionend）
    const w1 = mount(JobsSearchBox, { props: { value: '' } })
    const i1 = w1.find('.search-inp').element as HTMLInputElement
    await w1.find('.search-inp').trigger('compositionstart')
    dispatchInputLike(i1, 'input', '同步', true) // 组合中间态：不 emit
    expect(w1.emitted('input')).toBeUndefined()
    dispatchInputLike(i1, 'beforeinput', '同步', false) // 最终确认：按最终文本 emit 一次
    expect(w1.emitted('input')).toEqual([['同步']])
    dispatchInputLike(i1, 'input', '同步', false) // 随后最终 input 同值：去重
    await w1.find('.search-inp').trigger('compositionend', { data: '同步' }) // 若还有 compositionend 同值：不再重复
    expect(w1.emitted('input')).toEqual([['同步']])
    // (b) Escape 取消组合后浏览器仅发非组合 input('')（无 compositionend）：恢复组合前文本，不 clear，且后续普通输入恢复可用
    const w2 = mount(JobsSearchBox, { props: { value: '已应用' } })
    const i2 = w2.find('.search-inp').element as HTMLInputElement
    await w2.find('.search-inp').trigger('focusin')
    await w2.find('.search-inp').trigger('compositionstart')
    dispatchInputLike(i2, 'input', '已应用tongbu', true)
    expect(w2.emitted('input')).toBeUndefined()
    dispatchInputLike(i2, 'input', '', false) // Escape 取消：浏览器清空组合内容但不发 compositionend
    await nextTick()
    expect(w2.emitted('clear')).toBeUndefined()
    expect(i2.value).toBe('已应用')
    await w2.find('.search-inp').setValue('继续输入') // composing 已复位，后续普通输入照常 emit
    expect(w2.emitted('input')).toEqual([['继续输入']])
  })

  it('Escape 取消组合只发“普通 Event input("")（无 isComposing 字段）”：恢复组合前界面文本、不 clear、后续输入恢复', async () => {
    const wrapper = mount(JobsSearchBox, { props: { value: '已应用' } })
    const el = wrapper.find('.search-inp').element as HTMLInputElement
    await wrapper.find('.search-inp').trigger('focusin')
    await wrapper.find('.search-inp').trigger('compositionstart')
    el.value = '已应用tongbu'
    const compInput = new Event('input', { bubbles: true })
    Object.defineProperty(compInput, 'isComposing', { value: true })
    el.dispatchEvent(compInput)
    expect(wrapper.emitted('input')).toBeUndefined()
    // composing 中的 Escape：guard 不 preventDefault；Chromium 随后用普通 Event input('') 取消候选（无 isComposing 字段）
    const esc = keydown(el, { key: 'Escape', isComposing: true, keyCode: 229 })
    expect(esc.defaultPrevented).toBe(false)
    el.value = ''
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(wrapper.emitted('clear')).toBeUndefined()
    expect(wrapper.emitted('input')).toBeUndefined()
    expect(el.value).toBe('已应用')
    await wrapper.find('.search-inp').setValue('后续')
    expect(wrapper.emitted('input')).toEqual([['后续']])
  })
})
