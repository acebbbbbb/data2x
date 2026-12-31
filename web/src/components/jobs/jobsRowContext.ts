import type { Job } from '../../api'

/**
 * Round 6 JOBS-INP：JobsVirtualRow 的稳定上下文类型。
 * 所有频繁变化的字段用 getter 暴露，使响应式跟踪发生在行子组件 render 中；Jobs.vue 只在 setup 时创建一次
 * 同一对象引用，传给 slot 行组件，因此 loadingMore/filters/qInput 等父级状态变化不会重建每行子树。
 */
export interface JobsRowContext {
  /** FE-05：当前角色能否执行同步任务写操作（新建/编辑/删除/运行/启停/归组/对账；后端均为 Admin）。 */
  readonly canManage: boolean
  /** 无权写操作的说明（按钮禁用时的 title / aria 原因）。 */
  readonly manageDeniedReason: string
  readonly lastState: Record<number, string>
  readonly upstreamCount: Record<number, number>
  readonly busyRun: number | null
  readonly busyToggle: number | null
  readonly busyDdl: number | null
  readonly busyCmp: number | null
  readonly runningGroup: number | null
  kidsOf(g: Job): Job[]
  anyEnabled(g: Job): boolean
  runGroup(g: Job): unknown
  toggleGroup(g: Job): unknown
  openGroup(g?: Job, preselect?: number): unknown
  removeGroup(g: Job): unknown
  runNow(j: Job): unknown
  toggleEnabled(j: Job): unknown
  openEdit(j: Job): unknown
  openCopy(j: Job): unknown
  removeJob(j: Job): unknown
  showDdl(j: Job): unknown
  compare(j: Job): unknown
  groupState(kids: Job[], lastState: Record<number, string>): { cls: string; text: string }
}
