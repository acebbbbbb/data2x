/**
 * 目标表选择器的提示文案解析（纯函数，无 Vue / DOM 依赖）。
 *
 * 把旧模板里的 v-if / v-else-if 链收拢成「状态 → 提示描述」的纯函数：
 * 输入 create/existing 模式、当前值、目标库、精确存在性状态与错误；
 * 输出要渲染的提示种类、文案、是否带 data-tt-hint、是否显示「重新检查」等。
 * 条件优先级与旧模板逐条一致。
 */
import type { TargetTableExactState } from './targetTableApi'

export type TargetTableMode = 'create' | 'existing'

export type TargetTableHintKind =
  | 'duplicate'
  | 'missing'
  | 'unknown'
  | 'checking'
  | 'existing-empty'
  | 'create-empty'
  | 'create-missing'
  | 'existing-found'
  | 'unconfirmed'

export type TargetTableHintTag = 'duplicate' | 'missing' | 'unknown' | 'checking'

export interface TargetTableHint {
  kind: TargetTableHintKind
  /** 仅 duplicate / missing / unknown / checking 带 data-tt-hint（与旧模板一致）。 */
  dataHint?: TargetTableHintTag
  /** 是否带 role="status"（旧模板中的 live 提示区）。 */
  live: boolean
  /** 追加在 .tt-hint 上的语气 / 语义 class（不含 tt-hint 本身）。 */
  toneClass: string
  icon?: 'info' | 'warning'
  text: string
  showRecheck: boolean
}

export interface TargetTableHintInput {
  mode: TargetTableMode
  value: string
  dbName: string
  exactState: TargetTableExactState
  exactErr: string
}

function hint(
  kind: TargetTableHintKind,
  text: string,
  extra: Partial<Omit<TargetTableHint, 'kind' | 'text'>> = {},
): TargetTableHint {
  return { kind, text, live: false, toneClass: '', showRecheck: false, ...extra }
}

export function resolveTargetTableHint(input: TargetTableHintInput): TargetTableHint | null {
  const value = input.value.trim()
  const state = input.exactState

  if (state === 'found' && input.mode === 'create') {
    return hint(
      'duplicate',
      `目标库已存在同名表「${value}」。若想复用它的已有字段，请改选「写入已有表」；继续自动建表可能因表已存在而失败。`,
      { dataHint: 'duplicate', live: true, toneClass: 'tt-warn tt-dup', icon: 'info' },
    )
  }
  if (state === 'missing' && input.mode === 'existing') {
    return hint(
      'missing',
      `当前目标表「${value}」在目标库「${input.dbName}」中未找到，可能已被删除或暂不可读；配置不会被自动清空，请确认是否重新选择。`,
      { dataHint: 'missing', live: true, toneClass: 'tt-warn tt-missing', icon: 'warning' },
    )
  }
  if (state === 'unknown') {
    return hint(
      'unknown',
      `暂时无法确认目标表「${value}」是否存在${input.exactErr ? `：${input.exactErr}` : ''}；不会清空当前配置。`,
      {
        dataHint: 'unknown',
        live: true,
        toneClass: 'tt-warn tt-unknown',
        icon: 'warning',
        showRecheck: true,
      },
    )
  }
  if (state === 'checking') {
    return hint('checking', `正在确认「${value}」是否存在…`, {
      dataHint: 'checking',
      live: true,
      toneClass: 'tt-checking',
    })
  }
  if (!value && input.mode === 'existing') {
    return hint('existing-empty', '从上方搜索并选择目标库里的已有表；切换目标连接 / 库不会清空已有配置。')
  }
  if (!value) {
    return hint('create-empty', '还没填目标表名；表不存在时按源字段自动建表。')
  }
  if (state === 'missing' && input.mode === 'create') {
    return hint('create-missing', '表不存在时按下面的源字段自动建表；保存后可在任务列表看建表语句。')
  }
  if (state === 'found' && input.mode === 'existing') {
    return hint('existing-found', '已确认目标表存在；写入前需要和目标表字段对齐（改目标表会自动按列名重新对齐）。')
  }
  if (state === 'none' && value) {
    return hint('unconfirmed', '先选择目标连接与目标库后，才能确认目标表是否存在；当前配置会保留。')
  }
  return null
}
