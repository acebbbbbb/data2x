// @vitest-environment happy-dom
/**
 * FE-18 回归：JobForm 校验失败后，标红输入/select 必须带 aria-invalid="true"，
 * aria-describedby 指向真实存在、带稳定 id 的字段级错误文本节点（role="alert"）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Connection } from '../../../api'
import { JobDraftBannerStub } from './stubs/JobDraftBannerStub'
import { SourceBrowserStub } from './stubs/SourceBrowserStub'

const mocks = vi.hoisted(() => ({
  connsList: vi.fn(),
  schemas: vi.fn(),
  tables: vi.fn(),
  columns: vi.fn(),
  jobsList: vi.fn(),
  deps: vi.fn(),
  columnMap: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  saveDeps: vi.fn(),
  run: vi.fn(),
  preview: vi.fn(),
  ddlPreview: vi.fn(),
  get: vi.fn(),
  push: vi.fn(),
  toast: vi.fn(),
  toastError: vi.fn(),
  confirm: vi.fn(),
  copyText: vi.fn(),
}))

vi.mock('../../../api', () => ({
  api: {
    conns: { list: mocks.connsList, schemas: mocks.schemas, tables: mocks.tables, columns: mocks.columns },
    jobs: {
      list: mocks.jobsList,
      deps: mocks.deps,
      columnMap: mocks.columnMap,
      create: mocks.create,
      update: mocks.update,
      saveDeps: mocks.saveDeps,
      run: mocks.run,
      preview: mocks.preview,
      ddlPreview: mocks.ddlPreview,
      get: mocks.get,
    },
  },
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
}))

vi.mock('../../../lib/feedback', () => ({
  toast: mocks.toast,
  toastError: mocks.toastError,
  confirmDialog: mocks.confirm,
}))

vi.mock('../../../clipboard', () => ({
  copyText: mocks.copyText,
}))

vi.mock('../../../lib/useJobDraftRecovery', async () => {
  const { computed, ref } = await import('vue')
  return {
    useJobDraftRecovery: vi.fn(() => {
      const lockState = ref('held')
      const state = ref('none')
      return {
        state,
        record: ref(null),
        warning: ref(''),
        warningDismissed: ref(false),
        details: computed(() => [] as string[]),
        persisted: ref(false),
        savedAt: ref<number | null>(null),
        saveState: ref<null | 'ok'>(null),
        ignoredCount: ref(0),
        sensitiveIgnoredCount: ref(0),
        draftKey: computed(() => 'test:draft-key'),
        serverVersion: computed(() => ''),
        lockState,
        lockMode: ref('web-lock'),
        lockReason: ref(''),
        webLocksSupported: ref(true),
        tabId: ref('test-tab'),
        persistState: ref('clean'),
        writeRevision: ref(0),
        lockDiagnostics: vi.fn(() => ({
          tabId: 'test-tab',
          lockState: lockState.value,
          lockMode: 'web-lock',
          lockReason: '',
          draftKey: 'test:draft-key',
          savedAt: null,
        })),
        startOwnership: vi.fn(async () => {}),
        takeoverOwnership: vi.fn(async () => ({ ok: true, reason: '' })),
        resumeAfterRefresh: vi.fn(async () => {}),
        getStoredDraftBaseVersion: vi.fn(async () => null),
        flushDraft: vi.fn(async () => {}),
        resetForLoad: vi.fn(),
        checkAfterLoad: vi.fn(async () => {}),
        onFormChanged: vi.fn(),
        restore: vi.fn(async () => {}),
        discard: vi.fn(async () => {}),
        loadServer: vi.fn(async () => {}),
        dismissWarning: vi.fn(),
        dismissRestored: vi.fn(),
        discardForLeave: vi.fn(async () => {}),
        markSaveFailed: vi.fn(async () => {}),
        handleBodySaved: vi.fn(async () => {}),
        handleDepsSavedOnly: vi.fn(async () => {}),
        cleanup: vi.fn(),
      }
    }),
  }
})

import JobForm from '../JobForm.vue'

function conn(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 1,
    name: 'HANA 主库',
    kind: 'hana',
    host: 'h',
    port: 39015,
    database: 'SAPHANADB',
    username: 'u',
    created_at: '',
    ...overrides,
  }
}

const CONNS: Connection[] = [
  conn(),
  conn({ id: 9, name: 'Doris 仓库', kind: 'doris', port: 8030, database: 'warehouses' }),
]

interface JobFormExposed {
  save(andRun?: boolean): Promise<void>
  liveIssue: string
}

let wrapper: VueWrapper | null = null

function vm(): JobFormExposed {
  if (!wrapper) throw new Error('wrapper 未挂载')
  return wrapper.vm as unknown as JobFormExposed
}

async function waitFor(cond: () => boolean, timeout = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function mountReady(): Promise<VueWrapper> {
  wrapper = mount(JobForm, {
    props: { mode: 'page', job: null },
    global: {
      stubs: {
        AppIcon: true,
        SourceBrowser: SourceBrowserStub,
        TableConfigCard: true,
        JobDraftBanner: JobDraftBannerStub,
        JobsModal: true,
      },
    },
    attachTo: document.body,
  })
  await waitFor(() => wrapper!.find('[data-job-form]').exists() && wrapper!.find('.jf-grid').exists(), 4000)
  await flushPromises()
  await nextTick()
  return wrapper
}

function installApiDefaults() {
  mocks.connsList.mockResolvedValue(CONNS)
  mocks.schemas.mockResolvedValue(['SAPHANADB'])
  mocks.jobsList.mockResolvedValue([])
  mocks.deps.mockResolvedValue({ job_id: 1, upstream: [], downstream: [] })
  mocks.columnMap.mockResolvedValue({ columns: [], key_columns: [] })
  mocks.tables.mockResolvedValue({ total: 1, items: [{ schema: 'SAPHANADB', name: 'ACDOCA', kind: 'TABLE', rows: 120 }] })
  mocks.columns.mockResolvedValue([])
  mocks.confirm.mockResolvedValue(true)
}

beforeEach(() => {
  vi.clearAllMocks()
  document.body.innerHTML = ''
  installApiDefaults()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('FE-18 JobForm 字段级错误 ARIA', () => {
  it('提交失败：标红的任务名输入带 aria-invalid=true，aria-describedby 指向真实错误节点；未出错字段不标', async () => {
    const w = await mountReady()
    await vm().save(false)
    expect(mocks.create).not.toHaveBeenCalled()

    const name = w.find('input[maxlength="120"]')
    expect(name.classes()).toContain('bad')
    expect(name.attributes('aria-invalid')).toBe('true')
    const desc = name.attributes('aria-describedby')
    expect(desc).toBe('jf-err-name')
    const node = document.getElementById(desc!)
    expect(node).toBeTruthy()
    expect(node!.textContent).toContain('任务名不能为空')
    expect(node!.getAttribute('role')).toBe('alert')
    expect(node!.classList.contains('jf-field-err')).toBe(true)

    // 源连接 / 目标连接 / 目标库已由默认连接填好：不出现 aria-invalid / 错误节点
    const selects = w.findAll('select')
    expect(selects[0].attributes('aria-invalid')).toBeUndefined()
    expect(selects[0].attributes('aria-describedby')).toBeUndefined()
    expect(document.getElementById('jf-err-source_conn_id')).toBeNull()
  })

  it('输入与 select 各自映射：目标库、并行度、目标连接错误节点存在且 id 稳定；修正后节点移除、ARIA 清理', async () => {
    const w = await mountReady()
    await w.find('input[maxlength="120"]').setValue('新建任务A')
    await w.find('[data-test-pick]').trigger('click')
    await nextTick()

    const targetDb = w.find('input[placeholder="例如 SAPDATA"]')
    const parallel = w.find('input[type="number"][max="32"]')
    await targetDb.setValue('')
    await parallel.setValue('99')
    // 目标连接改成 0（触发“请选择目标 Doris 连接”）
    const targetConnSel = w.findAll('select')[2]
    ;(targetConnSel.element as HTMLSelectElement).value = '0'
    await targetConnSel.trigger('change')
    await nextTick()

    await vm().save(false)
    expect(mocks.create).not.toHaveBeenCalled()

    expect(targetDb.attributes('aria-invalid')).toBe('true')
    expect(targetDb.attributes('aria-describedby')).toBe('jf-err-target_db')
    const dbNode = document.getElementById('jf-err-target_db')
    expect(dbNode?.textContent).toContain('请填写目标库')
    expect(dbNode?.getAttribute('role')).toBe('alert')

    expect(parallel.attributes('aria-invalid')).toBe('true')
    expect(parallel.attributes('aria-describedby')).toBe('jf-err-parallelism')
    const pNode = document.getElementById('jf-err-parallelism')
    expect(pNode?.textContent).toContain('并行度需为 1–32 的整数')
    expect(pNode?.getAttribute('role')).toBe('alert')

    expect(targetConnSel.attributes('aria-invalid')).toBe('true')
    expect(targetConnSel.attributes('aria-describedby')).toBe('jf-err-target_conn_id')
    const connNode = document.getElementById('jf-err-target_conn_id')
    expect(connNode?.textContent).toContain('请选择目标 Doris 连接')
    expect(connNode?.getAttribute('role')).toBe('alert')

    // 修正字段：错误文本与 aria-invalid / aria-describedby 自动消失
    await targetDb.setValue('warehouses')
    await parallel.setValue('4')
    ;(targetConnSel.element as HTMLSelectElement).value = '9'
    await targetConnSel.trigger('change')
    await nextTick()
    expect(targetDb.attributes('aria-invalid')).toBeUndefined()
    expect(targetDb.attributes('aria-describedby')).toBeUndefined()
    expect(parallel.attributes('aria-invalid')).toBeUndefined()
    expect(parallel.attributes('aria-describedby')).toBeUndefined()
    expect(targetConnSel.attributes('aria-invalid')).toBeUndefined()
    expect(targetConnSel.attributes('aria-describedby')).toBeUndefined()
    expect(document.getElementById('jf-err-target_db')).toBeNull()
    expect(document.getElementById('jf-err-parallelism')).toBeNull()
    expect(document.getElementById('jf-err-target_conn_id')).toBeNull()
  })
})
