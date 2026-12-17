// JobForm 保存编排（P1-03 / P1-04）：校验 → 冻结提交 → 主体 → 依赖 → 试跑 → 分项反馈 → 草稿收尾 → 离开放行。
//
// 不改变原保存语义：
// - 提交 payload / 提交快照在请求发出前冻结；baseline 只推进到提交时快照；
// - 依赖未读取成功（loading/error）时绝不拿 [] 覆盖，跳过 PUT 并给出持久提示；
// - 主体成功但依赖失败 / 试跑失败时不重存主体、不误报、不跳转，交给外壳/错误条展示与重试；
// - 保存成功后用一次性 leave allowance 程序化跳转；部分成功留在原地并聚焦错误条。
import { nextTick, ref, type Ref } from 'vue'
import { api, type Job } from '../../api'
import { toast, toastError } from '../../lib/feedback'
import { draftSnapshot, draftToPayload, normalizeIds, sameIdSet, type JobDraft, type JobSavedMeta } from '../../lib/jobs'
import { serverConfigVersion } from '../../lib/jobDraft'
import type { BodySavedInput } from '../../lib/useJobDraftRecovery'
import type { JobDependenciesController } from './useJobDependencies'
import type { JobValidationController } from './useJobValidation'
import { errMsg } from './jobFormUtils'

export interface UseJobSaveOptions {
  mode: () => 'dialog' | 'page'
  draft: JobDraft
  deps: JobDependenciesController
  validation: Pick<JobValidationController, 'validateForSubmit'>
  bodyBaseline: Ref<string>
  savedJobId: Ref<number | null>
  draftBaseVersion: Ref<string>
  draftBaseCreatedAt: Ref<string | null>
  draftKeyRef: Readonly<Ref<string>>
  effectiveJobId: () => number | null
  isBusy: () => boolean
  isLoading: () => boolean
  isDraftEditable: () => boolean
  isPreviewBusy: () => boolean
  isDdlBusy: () => boolean
  markDraftSaveFailed: () => Promise<void>
  handleDraftBodySaved: (input: BodySavedInput) => Promise<void>
  armOneShotLeave: (targetPath: string) => void
  clearOneShotLeaveFor: (targetPath: string) => void
  errBanner: Readonly<Ref<HTMLElement | null>>
  navigate: (target: string) => Promise<unknown>
  emitSaved: (job: Job, meta: JobSavedMeta) => void
}

export interface JobSaveController {
  saving: Ref<boolean>
  running: Ref<boolean>
  saveErr: Ref<string>
  runErr: Ref<string>
  staleSaveNotice: Ref<string>
  save: (andRun?: boolean) => Promise<void>
}

export function useJobSave(opts: UseJobSaveOptions): JobSaveController {
  const { draft, deps } = opts
  const saving = ref(false)
  const running = ref(false)
  /** 任务主体保存失败（服务端错误）。 */
  const saveErr = ref('')
  /** 保存并试跑：任务主体已保存，但启动运行失败（不误报成保存失败）。 */
  const runErr = ref('')
  /** 保存期间又出现了未包含在提交快照里的新修改（锁定失效时的兜底提示）。 */
  const staleSaveNotice = ref('')

  /**
   * 保存（P1-03 / P1-04）。
   * 顺序：校验 → 冻结提交 payload / 提交快照 → 锁表单 → 保存主体 → 按需保存依赖 → 按需试跑 →
   *      分项更新 baseline（主体 = 提交时快照；依赖 = 本次提交的依赖快照）→ 分项反馈 → 全成功才跳转。
   */
  async function save(andRun = false): Promise<void> {
    if (opts.isBusy() || opts.isLoading() || opts.isPreviewBusy() || opts.isDdlBusy()) return
    if (!opts.isDraftEditable()) {
      toast('当前标签页为只读（此任务正在其他标签页编辑或被接管），请先接管编辑权', 'info')
      return
    }
    saveErr.value = ''
    runErr.value = ''
    deps.saveNotice.value = ''
    staleSaveNotice.value = ''
    if (!(await opts.validation.validateForSubmit())) return

    // 1) 冻结提交：payload 与提交快照都取此刻的草稿；响应回来后 baseline 只推进到这份快照
    const submittedDraftSnapshot = draftSnapshot(draft)
    const submittedPayload = draftToPayload(draft)
    const submittedDeps: number[] | null = deps.depsState.value === 'loaded' ? normalizeIds(deps.upstreamIds.value) : null
    const depsBaselineAtSubmit: number[] | null = deps.depsBaseline.value ? [...deps.depsBaseline.value] : null
    const depsChanged =
      submittedDeps !== null && depsBaselineAtSubmit !== null && !sameIdSet(submittedDeps, depsBaselineAtSubmit)
    const bodyId = opts.effectiveJobId()
    const wasCreate = bodyId == null
    /** 保存开始前的草稿作用域 key（新建 / 复制成功后需要从 new:* / copy:* 迁到 job:<id>）。 */
    const draftKeyAtSubmit = opts.draftKeyRef.value

    saving.value = true
    let job: Job
    let depsSaveOk = true
    let depsSkipped = false
    let runOk = true
    try {
      // 2) 任务主体
      try {
        job = bodyId == null ? await api.jobs.create(submittedPayload) : await api.jobs.update(bodyId, submittedPayload)
      } catch (e) {
        saveErr.value = errMsg(e)
        toastError(e, '保存失败，请检查填写内容')
        await nextTick()
        opts.errBanner.value?.focus()
        // 保存失败：保留输入；把本地草稿标记为 save-failed（仍以原服务端版本为基线）。
        await opts.markDraftSaveFailed()
        return
      }
      opts.savedJobId.value = job.id
      // 保存成功后，服务端基线版本推进为本次返回的 Job（部分成功时草稿要基于新版本继续）。
      opts.draftBaseVersion.value = serverConfigVersion(job)
      opts.draftBaseCreatedAt.value = job.created_at || null
      // 3) 主体 baseline 只推进到本次实际提交的 draft 快照（不是当前 snapshot）
      opts.bodyBaseline.value = submittedDraftSnapshot

      // 4) 上游依赖：仅「读取成功 + 相对 deps baseline 确有变更」才 PUT；
      //    读取失败 / 超时 / 仍在读 → 绝不拿 [] 覆盖，跳过依赖 PUT 并保留可见错误 + 重试入口
      if (submittedDeps === null) {
        depsSkipped = true
        if (deps.depsState.value === 'error') {
          deps.saveNotice.value =
            '任务主体已保存，但上游依赖读取失败，本次没有改动依赖关系。请先在「上游依赖」里点「重试读取依赖」，读取成功后再确认依赖。'
        } else {
          deps.saveNotice.value = '任务主体已保存，但上游依赖仍在读取中，本次没有改动依赖关系；读取完成后可再保存依赖。'
        }
      } else if (depsChanged) {
        deps.depsSaving.value = true
        try {
          await api.jobs.saveDeps(job.id, submittedDeps)
          deps.depsBaseline.value = [...submittedDeps]
          deps.depsSaveErr.value = ''
          if (deps.saveNotice.value.startsWith('任务主体已保存，但上游依赖')) deps.saveNotice.value = ''
        } catch (e) {
          depsSaveOk = false
          const m = errMsg(e)
          deps.depsSaveErr.value = `上游依赖保存失败：${m}`
          deps.saveNotice.value = `任务主体已保存，但上游依赖尚未保存：${m}。可点「重试保存依赖」单独重试，不需要重新保存整个任务。`
        } finally {
          deps.depsSaving.value = false
        }
      } else {
        // 读取成功且依赖未变：不调用依赖 PUT
        deps.depsSaveErr.value = ''
      }

      // 5) 保存并试跑：只有主体保存成功后才启动运行；run 失败绝不重新 POST/PUT 任务主体
      if (andRun) {
        running.value = true
        try {
          const r = await api.jobs.run(job.id)
          toast(r.group ? '已按顺序开始运行整组子任务' : `任务「${job.name}」已开始运行`, 'success')
        } catch (e) {
          runOk = false
          const m = errMsg(e)
          runErr.value = `任务已保存，但启动运行失败：${m}`
          toastError(e, `任务已保存，但启动运行失败：${m}`)
        } finally {
          running.value = false
        }
      }

      // 6) 分项反馈（主体 / 依赖 / 运行 不互相误报）
      if (!andRun) {
        if (depsSkipped) {
          toast(
            wasCreate ? `任务「${job.name}」已创建，请留意上游依赖状态` : `任务主体「${job.name}」已保存，请留意上游依赖状态`,
            'info',
          )
        } else if (depsSaveOk) {
          toast(wasCreate ? `任务「${job.name}」已创建` : `任务「${job.name}」已保存`, 'success')
        }
      }

      // 8) 兜底竞态：baseline 只推进到提交快照；若保存期间仍有新修改（例如未来解除锁定策略），
      //    当前内容仍保持 dirty，不自动跳转/关弹框，也不把它误标成已保存。
      const bodyDirtyAfter = draftSnapshot(draft) !== opts.bodyBaseline.value
      const depsDirtyAfter =
        deps.depsState.value === 'loaded' &&
        deps.depsBaseline.value !== null &&
        !sameIdSet(deps.upstreamIds.value, deps.depsBaseline.value)
      const stillDirty = bodyDirtyAfter || depsDirtyAfter
      if (stillDirty && runOk && depsSaveOk && !depsSkipped) {
        staleSaveNotice.value = '保存期间检测到新的修改（未包含在本次提交中），当前内容仍是未保存状态，请确认后再次保存。'
      }

      // 9) 草稿收尾（P0）：完整成功 → 清理；主体成功 + 依赖失败 / 仍有未保存内容 → 只保留未保存部分并推进基线。
      await opts.handleDraftBodySaved({
        job,
        previousKey: draftKeyAtSubmit,
        depsOk: depsSaveOk,
        depsSkipped,
        bodyDirtyAfter,
        depsDirtyAfter,
        runFailed: !runOk,
      })

      const ok = runOk && depsSaveOk && !depsSkipped && !stillDirty
      const meta: JobSavedMeta = { ok, bodySaved: true, depsSaveOk, depsSkipped, runOk }
      // 7) 分项结果交给外壳：整页成功才跳转；弹框仅全部成功才自动关闭；部分成功留在原地展示错误/重试
      opts.emitSaved(job, meta)

      if (opts.mode() === 'page') {
        if (ok) {
          const target = andRun ? '/runs' : '/jobs'
          // 一次性放行本次程序化跳转（目标路径 + 2s 过期；被守卫消费一次即清）
          opts.armOneShotLeave(target)
          try {
            await opts.navigate(target)
          } finally {
            // 路由若被别的守卫拦下 / 失败，不留下放行信号（下一次离开仍要确认）
            opts.clearOneShotLeaveFor(target)
          }
        } else {
          await nextTick()
          opts.errBanner.value?.focus()
        }
      }
    } finally {
      saving.value = false
    }
  }

  return { saving, running, saveErr, runErr, staleSaveNotice, save }
}
