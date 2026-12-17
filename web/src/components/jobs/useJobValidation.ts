// JobForm 校验职责：把 lib/jobs.validateDraft 的纯规则接到表单状态与错误聚焦上。
//
// - liveIssues / liveIssue：随 draft 实时派生（不暴露给用户直到 showIssues=true）；
// - focusIssue：按 FormIssue.field 找到对应输入/卡片并滚动聚焦（保持原手势与可访问性）；
// - validateForSubmit：保存 / 预览 / 建表前的统一校验入口（显示问题并聚焦第一个错误）。
import { computed, nextTick, ref, type ComputedRef, type Ref } from 'vue'
import { validateDraft, type FormIssue, type JobDraft } from '../../lib/jobs'
import { prefersReducedMotion } from './jobFormUtils'

export interface JobValidationFocusRefs {
  name: Readonly<Ref<HTMLElement | null>>
  sourceConn: Readonly<Ref<HTMLElement | null>>
  targetConn: Readonly<Ref<HTMLElement | null>>
  targetDb: Readonly<Ref<HTMLElement | null>>
  tables: Readonly<Ref<HTMLElement | null>>
  parallelism: Readonly<Ref<HTMLElement | null>>
  sla: Readonly<Ref<HTMLElement | null>>
  alert: Readonly<Ref<HTMLElement | null>>
  banner: Readonly<Ref<HTMLElement | null>>
}

export interface UseJobValidationOptions {
  draft: JobDraft
  focus: JobValidationFocusRefs
}

export interface JobValidationController {
  liveIssues: ComputedRef<FormIssue[]>
  liveIssue: ComputedRef<string>
  showIssues: Ref<boolean>
  focusIssue: (first: FormIssue) => Promise<void>
  validateForSubmit: () => Promise<boolean>
}

export function useJobValidation(opts: UseJobValidationOptions): JobValidationController {
  const showIssues = ref(false)
  const liveIssues = computed<FormIssue[]>(() => validateDraft(opts.draft))
  const liveIssue = computed(() => liveIssues.value[0]?.message || '')

  async function focusIssue(first: FormIssue): Promise<void> {
    await nextTick()
    const f = first.field
    let el: HTMLElement | null = null
    if (f === 'name') el = opts.focus.name.value
    else if (f === 'source_conn_id') el = opts.focus.sourceConn.value
    else if (f === 'target_conn_id') el = opts.focus.targetConn.value
    else if (f === 'target_db') el = opts.focus.targetDb.value
    else if (f === 'tables' || f.startsWith('table-')) el = opts.focus.tables.value
    else if (f === 'parallelism') el = opts.focus.parallelism.value
    else if (f === 'sla_minutes') el = opts.focus.sla.value
    else if (f === 'alert_after_fails') el = opts.focus.alert.value
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
      try {
        el.focus({ preventScroll: true })
      } catch {
        /* ignore */
      }
    } else {
      opts.focus.banner.value?.focus()
    }
  }

  /** 提交前校验：显示问题并聚焦第一个错误；返回是否通过。 */
  async function validateForSubmit(): Promise<boolean> {
    showIssues.value = true
    const list = liveIssues.value
    if (!list.length) return true
    await focusIssue(list[0])
    return false
  }

  return { liveIssues, liveIssue, showIssues, focusIssue, validateForSubmit }
}
