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
