// @vitest-environment happy-dom
/**
 * JobDesigner 路由 guard 接线测试（P1-01）：
 * - onBeforeRouteLeave / onBeforeRouteUpdate 都复用 JobForm 暴露的同一份 confirmLeave；
 * - 取消返回 false 阻止导航；确认返回 true 放行；
 * - 同一任务的 query/hash 变化不打扰用户；new ↔ edit / 不同 :id 进入确认；
 * - 表单尚未挂载（加载中）时直接放行。
 *
 * 只 mock JobForm 为暴露 confirmLeave 的替身（其行为已由 JobForm.test.ts 覆盖），不测真实表单。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Job } from '../../api'

type RouteLike = { fullPath?: string; name?: string; params?: Record<string, unknown> }
type Guard = (to: RouteLike, from?: RouteLike) => unknown

const mocks = vi.hoisted(() => ({
  leaveGuards: [] as unknown[],
  updateGuards: [] as unknown[],
  push: vi.fn(),
  route: { name: 'job-new', params: {} as Record<string, unknown>, query: {}, fullPath: '/jobs/new' },
  jobGet: vi.fn(),
  confirmLeave: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRoute: () => mocks.route,
  useRouter: () => ({ push: mocks.push }),
  onBeforeRouteLeave: (fn: Guard) => {
    mocks.leaveGuards.push(fn)
  },
  onBeforeRouteUpdate: (fn: Guard) => {
    mocks.updateGuards.push(fn)
  },
}))

vi.mock('../../api', () => ({
  api: { jobs: { get: mocks.jobGet } },
}))

vi.mock('../../components/jobs/JobForm.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'JobForm',
      setup(_, { expose }) {
        expose({ confirmLeave: mocks.confirmLeave })
        return () => h('div', { 'data-test-job-form-stub': '' })
      },
    }),
  }
})

import JobDesigner from '../JobDesigner.vue'

let wrapper: VueWrapper | null = null

function guardAt(list: unknown[], index = 0): Guard {
  const fn = list[index] as Guard | undefined
  if (!fn) throw new Error('guard 未注册')
  return fn
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.leaveGuards.length = 0
  mocks.updateGuards.length = 0
  mocks.route.name = 'job-new'
  mocks.route.params = {}
  mocks.route.fullPath = '/jobs/new'
  mocks.jobGet.mockResolvedValue({ id: 9, name: '示例任务' } as unknown as Job)
  mocks.confirmLeave.mockResolvedValue(true)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('JobDesigner 路由离开守卫（复用 JobForm.confirmLeave）', () => {
  it('挂载后注册 onBeforeRouteLeave / onBeforeRouteUpdate 两个守卫；离开守卫透传 fullPath 并尊重取消/确认', async () => {
    wrapper = mount(JobDesigner, { global: { stubs: { AppIcon: true } } })
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-test-job-form-stub]').exists()).toBe(true)
    expect(mocks.leaveGuards).toHaveLength(1)
    expect(mocks.updateGuards).toHaveLength(1)

    const leave = guardAt(mocks.leaveGuards)
    mocks.confirmLeave.mockResolvedValueOnce(false)
    await expect(leave({ fullPath: '/runs' })).resolves.toBe(false)
    expect(mocks.confirmLeave).toHaveBeenLastCalledWith('/runs')

    mocks.confirmLeave.mockResolvedValueOnce(true)
    await expect(leave({ fullPath: '/jobs' })).resolves.toBe(true)
    expect(mocks.confirmLeave).toHaveBeenLastCalledWith('/jobs')

    // 导航取消时 router.push 不应由守卫触发（守卫只返回 false）
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('onBeforeRouteUpdate：同任务 query/hash 变化直接放行不确认；切换不同 :id / new↔edit 都走 confirmLeave', async () => {
    wrapper = mount(JobDesigner, { global: { stubs: { AppIcon: true } } })
    await flushPromises()
    await nextTick()
    const update = guardAt(mocks.updateGuards)

    // 同一条任务：仅 query/hash 变化（同 name + 同 id）→ 不打扰
    await expect(
      update(
        { fullPath: '/jobs/5?tab=tables', name: 'job-edit', params: { id: '5' } },
        { name: 'job-edit', params: { id: '5' } },
      ),
    ).resolves.toBe(true)
    expect(mocks.confirmLeave).not.toHaveBeenCalled()

    // 不同 :id → 确认；取消时返回 false 阻止路由更新
    mocks.confirmLeave.mockResolvedValueOnce(false)
    await expect(
      update({ fullPath: '/jobs/6', name: 'job-edit', params: { id: '6' } }, { name: 'job-edit', params: { id: '5' } }),
    ).resolves.toBe(false)
    expect(mocks.confirmLeave).toHaveBeenLastCalledWith('/jobs/6')

    // new → edit（任务会话切换）→ 确认；确认后放行
    mocks.confirmLeave.mockResolvedValueOnce(true)
    await expect(
      update({ fullPath: '/jobs/5', name: 'job-edit', params: { id: '5' } }, { name: 'job-new', params: {} }),
    ).resolves.toBe(true)
    expect(mocks.confirmLeave).toHaveBeenLastCalledWith('/jobs/5')

    // edit → new 同样确认
    mocks.confirmLeave.mockResolvedValueOnce(false)
    await expect(
      update({ fullPath: '/jobs/new', name: 'job-new', params: {} }, { name: 'job-edit', params: { id: '5' } }),
    ).resolves.toBe(false)
    expect(mocks.confirmLeave).toHaveBeenLastCalledWith('/jobs/new')
  })

  it('编辑路由加载中（JobForm 尚未挂载）：两个守卫都直接放行、不调用 confirmLeave；加载完成后再走确认', async () => {
    mocks.route.name = 'job-edit'
    mocks.route.params = { id: '9' }
    mocks.route.fullPath = '/jobs/9'
    let release!: (j: Job) => void
    mocks.jobGet.mockReturnValueOnce(new Promise<Job>((resolve) => { release = resolve }))

    wrapper = mount(JobDesigner, { global: { stubs: { AppIcon: true } } })
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-test-job-form-stub]').exists()).toBe(false)
    const leave = guardAt(mocks.leaveGuards)
    const update = guardAt(mocks.updateGuards)
    await expect(leave({ fullPath: '/jobs' })).resolves.toBe(true)
    await expect(update({ fullPath: '/jobs/10', name: 'job-edit', params: { id: '10' } }, { name: 'job-edit', params: { id: '9' } })).resolves.toBe(true)
    expect(mocks.confirmLeave).not.toHaveBeenCalled()

    release({ id: 9, name: '示例任务' } as unknown as Job)
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-test-job-form-stub]').exists()).toBe(true)
    mocks.confirmLeave.mockResolvedValueOnce(false)
    await expect(leave({ fullPath: '/jobs' })).resolves.toBe(false)
    expect(mocks.confirmLeave).toHaveBeenLastCalledWith('/jobs')
  })
})
