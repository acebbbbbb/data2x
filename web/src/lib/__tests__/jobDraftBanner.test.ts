// @vitest-environment happy-dom
// P0 草稿恢复条组件测试：状态可见性、稳定 data-* 选择器与按钮事件（恢复 / 放弃 / 载入服务端 / 收起 / 告警关闭）。
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import JobDraftBanner from '../../components/jobs/JobDraftBanner.vue'

const savedAt = new Date(2026, 11, 16, 10, 30).getTime()

describe('JobDraftBanner', () => {
  it('available：显示恢复/放弃；不显示冲突/载入服务端；点击抛 restore / discard', async () => {
    const w = mount(JobDraftBanner, {
      props: {
        state: 'available',
        savedAt,
        saveState: 'unsaved',
        details: ['草稿只保存在本机浏览器、不会上传服务端，也不包含连接密码、Token、Authorization 等凭证；恢复后如涉及连接或凭证，请重新选择 / 输入。'],
      },
    })
    const banner = w.find('[data-draft-recovery]')
    expect(banner.exists()).toBe(true)
    expect(banner.attributes('data-draft-state')).toBe('available')
    expect(banner.attributes('data-draft-save-state')).toBe('unsaved')
    expect(banner.attributes('role')).toBe('status')
    expect(w.find('[data-draft-conflict]').exists()).toBe(false)
    expect(banner.text()).toContain('发现未保存的本地草稿')
    expect(banner.text()).toContain('12月16日 10:30')
    expect(banner.text()).toContain('不会上传服务端')
    expect(banner.text()).toContain('不包含连接密码、Token、Authorization')
    expect(w.find('[data-draft-action="restore"]').exists()).toBe(true)
    expect(w.find('[data-draft-action="discard"]').exists()).toBe(true)
    expect(w.find('[data-draft-action="load-server"]').exists()).toBe(false)
    await w.find('[data-draft-action="restore"]').trigger('click')
    await w.find('[data-draft-action="discard"]').trigger('click')
    expect(w.emitted('restore')).toHaveLength(1)
    expect(w.emitted('discard')).toHaveLength(1)
    expect(w.find('[data-draft-warning]').exists()).toBe(false)
  })

  it('conflict：显示冲突提示 / 恢复仅填入表单 / 载入服务端版本 / 放弃草稿', async () => {
    const w = mount(JobDraftBanner, {
      props: { state: 'conflict', savedAt, saveState: 'unsaved', details: [], warning: '', warningDismissed: false },
    })
    const banner = w.find('[data-draft-recovery]')
    expect(banner.exists()).toBe(true)
    expect(banner.attributes('data-draft-conflict')).toBeDefined()
    expect(banner.attributes('role')).toBe('alert')
    expect(banner.text()).toContain('服务端配置已更新')
    expect(banner.text()).toContain('不会自动覆盖服务端')
    expect(w.find('[data-draft-action="restore"]').text()).toContain('仅填入表单')
    expect(w.find('[data-draft-action="load-server"]').exists()).toBe(true)
    expect(w.find('[data-draft-action="discard"]').exists()).toBe(true)
    await w.find('[data-draft-action="load-server"]').trigger('click')
    await w.find('[data-draft-action="discard"]').trigger('click')
    await w.find('[data-draft-action="restore"]').trigger('click')
    expect(w.emitted('load-server')).toHaveLength(1)
    expect(w.emitted('discard')).toHaveLength(1)
    expect(w.emitted('restore')).toHaveLength(1)
  })

  it('restored + deps-pending：只提示依赖草稿待保存；放弃 / 收起事件', async () => {
    const w = mount(JobDraftBanner, {
      props: { state: 'restored', savedAt, saveState: 'deps-pending', details: ['任务主体已在服务端保存，草稿里只保留尚未保存的上游依赖。'] },
    })
    const banner = w.find('[data-draft-recovery]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('仅上游依赖草稿待保存')
    expect(banner.attributes('data-draft-state')).toBe('restored')
    expect(banner.attributes('data-draft-save-state')).toBe('deps-pending')
    expect(w.find('[data-draft-action="discard"]').exists()).toBe(true)
    expect(w.find('[data-draft-action="dismiss"]').exists()).toBe(true)
    expect(w.find('[data-draft-action="restore"]').exists()).toBe(false)
    await w.find('[data-draft-action="dismiss"]').trigger('click')
    await w.find('[data-draft-action="discard"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    expect(w.emitted('discard')).toHaveLength(1)
  })

  it('unavailable / warning：非阻断告警可关闭；关闭后不渲染；已忽略字段提示显示', async () => {
    const w = mount(JobDraftBanner, {
      props: {
        state: 'unavailable',
        warning: '本地草稿暂存不可用：浏览器本地存储空间不足（配额已满）。可继续编辑和保存；刷新或关闭页面前仍会弹出浏览器确认。',
        warningDismissed: false,
        details: [],
      },
    })
    expect(w.find('[data-draft-recovery]').exists()).toBe(false)
    const warning = w.find('[data-draft-warning]')
    expect(warning.exists()).toBe(true)
    expect(warning.text()).toContain('本地草稿暂存不可用')
    expect(warning.text()).toContain('仍会弹出浏览器确认')
    await w.find('[data-draft-warning] [data-draft-action="dismiss"]').trigger('click')
    expect(w.emitted('dismiss-warning')).toHaveLength(1)

    await w.setProps({ warningDismissed: true })
    expect(w.find('[data-draft-warning]').exists()).toBe(false)

    // restored 时 details 中的忽略字段提示要显示
    const withIgnored = mount(JobDraftBanner, {
      props: {
        state: 'restored',
        savedAt,
        saveState: 'unsaved',
        details: ['已忽略草稿中 2 个未知或敏感字段（其中 2 个为敏感字段），它们不会写入表单。'],
      },
    })
    expect(withIgnored.find('[data-draft-recovery]').text()).toContain('已忽略草稿中 2 个未知或敏感字段')
  })
})
