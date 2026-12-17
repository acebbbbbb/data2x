// JobForm 预览配置 / 建表语句：只负责这两个只读弹层的数据加载、错误与复制。
// 校验仍复用 useJobValidation.validateForSubmit；保存错误由调用方传入 ref 清理。
import { ref, type Ref } from 'vue'
import { api, type DdlItem, type PreviewItem } from '../../api'
import { copyText } from '../../clipboard'
import { toast, toastError } from '../../lib/feedback'
import { draftToPayload, type JobDraft } from '../../lib/jobs'
import { errMsg } from './jobFormUtils'

export interface UseJobPreviewOptions {
  draft: JobDraft
  saveErr: Ref<string>
  isBusy: () => boolean
  validateForSubmit: () => Promise<boolean>
}

export interface JobPreviewController {
  previewOpen: Ref<boolean>
  previewItems: Ref<PreviewItem[] | null>
  previewBusy: Ref<boolean>
  previewErr: Ref<string>
  ddlOpen: Ref<boolean>
  ddlItems: Ref<DdlItem[] | null>
  ddlBusy: Ref<boolean>
  ddlErr: Ref<string>
  fetchPreview: () => Promise<void>
  openPreview: () => Promise<void>
  fetchDdl: () => Promise<void>
  openDdl: () => Promise<void>
  copyBlock: (text: string, label?: string) => Promise<void>
  copyAllDdl: () => Promise<void>
}

export function useJobPreview(opts: UseJobPreviewOptions): JobPreviewController {
  const previewOpen = ref(false)
  const previewItems = ref<PreviewItem[] | null>(null)
  const previewBusy = ref(false)
  const previewErr = ref('')
  const ddlOpen = ref(false)
  const ddlItems = ref<DdlItem[] | null>(null)
  const ddlBusy = ref(false)
  const ddlErr = ref('')

  async function fetchPreview() {
    previewBusy.value = true
    previewErr.value = ''
    previewItems.value = null
    try {
      previewItems.value = await api.jobs.preview(draftToPayload(opts.draft))
    } catch (e) {
      previewErr.value = errMsg(e)
    } finally {
      previewBusy.value = false
    }
  }

  async function openPreview() {
    if (previewBusy.value || opts.isBusy()) return
    opts.saveErr.value = ''
    if (!(await opts.validateForSubmit())) return
    previewOpen.value = true
    await fetchPreview()
  }

  async function fetchDdl() {
    ddlBusy.value = true
    ddlErr.value = ''
    ddlItems.value = null
    try {
      ddlItems.value = await api.jobs.ddlPreview(draftToPayload(opts.draft))
    } catch (e) {
      ddlErr.value = errMsg(e)
    } finally {
      ddlBusy.value = false
    }
  }

  async function openDdl() {
    if (ddlBusy.value || opts.isBusy()) return
    opts.saveErr.value = ''
    if (!(await opts.validateForSubmit())) return
    ddlOpen.value = true
    await fetchDdl()
  }

  async function copyBlock(text: string, label = '内容') {
    const ok = await copyText(text)
    if (ok) toast(`${label}已复制`, 'success')
    else toastError(new Error('当前浏览器不允许写入剪贴板，请手动选中后复制'), '复制失败')
  }

  async function copyAllDdl() {
    if (!ddlItems.value?.length) return
    await copyBlock(ddlItems.value.map((d) => d.ddl).join('\n\n'), '全部建表语句')
  }

  return {
    previewOpen,
    previewItems,
    previewBusy,
    previewErr,
    ddlOpen,
    ddlItems,
    ddlBusy,
    ddlErr,
    fetchPreview,
    openPreview,
    fetchDdl,
    openDdl,
    copyBlock,
    copyAllDdl,
  }
}
