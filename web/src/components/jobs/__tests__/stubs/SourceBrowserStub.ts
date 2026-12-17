// JobForm 组件测试用 SourceBrowser 替身：只暴露「选一张表」的 pick 事件，避免真实对象浏览器请求。
import { defineComponent, h } from 'vue'

export const NEW_TABLE_PICK = { schema: 'SAPHANADB', name: 'ACDOCA', kind: 'TABLE', rows: 120 }

export const SourceBrowserStub = defineComponent({
  name: 'SourceBrowser',
  emits: ['pick', 'unpick', 'add-deps'],
  setup(_, { emit }) {
    return () =>
      h(
        'button',
        {
          type: 'button',
          'data-test-pick': '',
          onClick: () => emit('pick', NEW_TABLE_PICK),
        },
        'pick table',
      )
  },
})
