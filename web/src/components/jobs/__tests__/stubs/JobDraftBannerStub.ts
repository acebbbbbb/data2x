// JobForm 组件测试用 JobDraftBanner 替身：渲染恢复/丢弃/接管等事件按钮，验证 JobForm → 草稿控制器的接线。
import { defineComponent, h } from 'vue'

type BannerEvent = 'restore' | 'discard' | 'load-server' | 'dismiss-warning' | 'dismiss' | 'takeover' | 'refresh-server' | 'close-editor'

export const JobDraftBannerStub = defineComponent({
  name: 'JobDraftBanner',
  emits: ['restore', 'discard', 'load-server', 'dismiss-warning', 'dismiss', 'takeover', 'refresh-server', 'close-editor'],
  setup(_, { emit }) {
    const btn = (name: string, event: BannerEvent) =>
      h('button', { type: 'button', [`data-banner-${name}`]: '', onClick: () => emit(event) }, name)
    return () =>
      h('div', { 'data-test-draft-banner': '' }, [
        btn('restore', 'restore'),
        btn('discard', 'discard'),
        btn('load-server', 'load-server'),
        btn('dismiss-warning', 'dismiss-warning'),
        btn('dismiss', 'dismiss'),
        btn('takeover', 'takeover'),
        btn('refresh-server', 'refresh-server'),
        btn('close-editor', 'close-editor'),
      ])
  },
})
