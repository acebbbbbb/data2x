import { describe, expect, it } from 'vitest'
import { resolveTargetTableHint, type TargetTableHintInput } from '../targetTableHints'
import type { TargetTableExactState } from '../targetTableApi'

function input(partial: Partial<TargetTableHintInput> = {}): TargetTableHintInput {
  return { mode: 'create', value: 'T_1800', dbName: 'warehouses', exactState: 'none', exactErr: '', ...partial }
}

describe('resolveTargetTableHint — 精确检查 / 告警（带 data-tt-hint + role=status）', () => {
  it('found + create → duplicate（info 图标，不显示重新检查）', () => {
    const h = resolveTargetTableHint(input({ mode: 'create', exactState: 'found' }))
    expect(h).toEqual({
      kind: 'duplicate',
      dataHint: 'duplicate',
      live: true,
      toneClass: 'tt-warn tt-dup',
      icon: 'info',
      text: '目标库已存在同名表「T_1800」。若想复用它的已有字段，请改选「写入已有表」；继续自动建表可能因表已存在而失败。',
      showRecheck: false,
    })
  })

  it('missing + existing → missing（warning 图标，含目标库名）', () => {
    const h = resolveTargetTableHint(input({ mode: 'existing', exactState: 'missing' }))
    expect(h).toEqual({
      kind: 'missing',
      dataHint: 'missing',
      live: true,
      toneClass: 'tt-warn tt-missing',
      icon: 'warning',
      text: '当前目标表「T_1800」在目标库「warehouses」中未找到，可能已被删除或暂不可读；配置不会被自动清空，请确认是否重新选择。',
      showRecheck: false,
    })
  })

  it('unknown（任意模式）→ 带错误原因 + 重新检查按钮', () => {
    const h = resolveTargetTableHint(input({ exactState: 'unknown', exactErr: '同名候选过多（共 250 条），无法确认精确表名' }))
    expect(h).toEqual({
      kind: 'unknown',
      dataHint: 'unknown',
      live: true,
      toneClass: 'tt-warn tt-unknown',
      icon: 'warning',
      text: '暂时无法确认目标表「T_1800」是否存在：同名候选过多（共 250 条），无法确认精确表名；不会清空当前配置。',
      showRecheck: true,
    })
    const noErr = resolveTargetTableHint(input({ mode: 'existing', exactState: 'unknown' }))
    expect(noErr?.text).toBe('暂时无法确认目标表「T_1800」是否存在；不会清空当前配置。')
    expect(noErr?.showRecheck).toBe(true)
  })

  it('checking → 带 data-tt-hint=checking、无图标、走 spinner', () => {
    const h = resolveTargetTableHint(input({ exactState: 'checking' }))
    expect(h).toEqual({
      kind: 'checking',
      dataHint: 'checking',
      live: true,
      toneClass: 'tt-checking',
      text: '正在确认「T_1800」是否存在…',
      showRecheck: false,
    })
  })
})

describe('resolveTargetTableHint — 普通提示（不带 data-tt-hint / 无 role）', () => {
  it('空值 + existing → existing-empty', () => {
    const h = resolveTargetTableHint(input({ mode: 'existing', value: '  ', exactState: 'none' }))
    expect(h).toEqual({
      kind: 'existing-empty',
      live: false,
      toneClass: '',
      text: '从上方搜索并选择目标库里的已有表；切换目标连接 / 库不会清空已有配置。',
      showRecheck: false,
    })
  })

  it('空值 + create：none / missing → create-empty；found 仍按旧顺序先命中 duplicate', () => {
    for (const state of ['none', 'missing'] as TargetTableExactState[]) {
      const h = resolveTargetTableHint(input({ mode: 'create', value: '', exactState: state }))
      expect(h?.kind).toBe('create-empty')
      expect(h?.text).toBe('还没填目标表名；表不存在时按源字段自动建表。')
    }
    const found = resolveTargetTableHint(input({ mode: 'create', value: '', exactState: 'found' }))
    expect(found?.kind).toBe('duplicate')
  })

  it('missing + create → 自动建表说明', () => {
    const h = resolveTargetTableHint(input({ mode: 'create', exactState: 'missing' }))
    expect(h).toMatchObject({
      kind: 'create-missing',
      live: false,
      toneClass: '',
      text: '表不存在时按下面的源字段自动建表；保存后可在任务列表看建表语句。',
    })
    expect(h?.dataHint).toBeUndefined()
    expect(h?.icon).toBeUndefined()
  })

  it('found + existing → 已确认存在且需对齐字段', () => {
    const h = resolveTargetTableHint(input({ mode: 'existing', exactState: 'found' }))
    expect(h).toMatchObject({
      kind: 'existing-found',
      live: false,
      toneClass: '',
      text: '已确认目标表存在；写入前需要和目标表字段对齐（改目标表会自动按列名重新对齐）。',
    })
    expect(h?.dataHint).toBeUndefined()
  })

  it('none + 有值（连接/库未选）→ 保留配置提示', () => {
    const h = resolveTargetTableHint(input({ exactState: 'none' }))
    expect(h).toMatchObject({
      kind: 'unconfirmed',
      live: false,
      toneClass: '',
      text: '先选择目标连接与目标库后，才能确认目标表是否存在；当前配置会保留。',
    })
    expect(h?.dataHint).toBeUndefined()
  })

  it('未知组合（none + 空值 → create-empty / existing-empty 已覆盖；无剩余分支时返回 null）', () => {
    // 所有合法组合都必须命中旧 v-if 链中的某一个提示，不能出现空白状态。
    const states: TargetTableExactState[] = ['none', 'checking', 'found', 'missing', 'unknown']
    for (const mode of ['create', 'existing'] as const) {
      for (const exactState of states) {
        const h = resolveTargetTableHint(input({ mode, value: '', exactState }))
        expect(h).not.toBeNull()
      }
    }
  })
})

describe('resolveTargetTableHint — 优先级与旧 v-if 链一致', () => {
  it('checking / unknown 优先于空值与 create/existing 普通提示', () => {
    expect(resolveTargetTableHint(input({ value: '', exactState: 'checking' }))?.kind).toBe('checking')
    expect(resolveTargetTableHint(input({ value: '', exactState: 'unknown' }))?.kind).toBe('unknown')
  })

  it('found + create 永远是 duplicate；found + existing 是 existing-found', () => {
    expect(resolveTargetTableHint(input({ mode: 'create', exactState: 'found' }))?.kind).toBe('duplicate')
    expect(resolveTargetTableHint(input({ mode: 'existing', exactState: 'found' }))?.kind).toBe('existing-found')
  })

  it('missing + existing 永远是 missing；missing + create 是 create-missing', () => {
    expect(resolveTargetTableHint(input({ mode: 'existing', exactState: 'missing' }))?.kind).toBe('missing')
    expect(resolveTargetTableHint(input({ mode: 'create', exactState: 'missing' }))?.kind).toBe('create-missing')
  })

  it('value 两端空白会被 trim 后再拼进文案', () => {
    const h = resolveTargetTableHint(input({ mode: 'existing', value: '  T_9  ', exactState: 'missing' }))
    expect(h?.text).toContain('当前目标表「T_9」')
    expect(h?.text).not.toContain('T_9  ')
  })
})
