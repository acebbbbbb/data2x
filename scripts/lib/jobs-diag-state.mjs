// Round 5 Jobs 虚拟列表 E2E 适配：只读诊断快照的 Node 侧校验/推导工具。
//
// 设计口径（pagination-web 契约）：
// - `data-jobs-loaded` / `snapshot.loadedEntries` 是已加载 **entries**（组 + loose）数；
// - `snapshot.loadedRows` / `rowKeys` 是扁平虚拟行（group-header + group-child + loose-job）；
// - `snapshot.renderedKeys` 只包含当前 DOM 实际渲染的行（可视 + overscan + pinned）；
// - `entryKeys` 与 `rowKeys` 必须能互相推导：rowKeys 去掉 group-child 就是 entryKeys。
// 这里不弱化旧 E2E 的“无重无漏 / 组完整”语义，只把全量 DOM 断言换成诊断全量 + 可视 DOM 校验。

/** 解析稳定行 key；非法 key 返回 null（由 summarizeRowKeys 报错）。 */
export function parseJobRowKey(key) {
  if (typeof key !== 'string') return null
  if (key.startsWith('g:')) {
    const id = Number(key.slice(2))
    if (!Number.isInteger(id) || id <= 0) return null
    return { kind: 'group-header', key, jobId: id, parentId: id }
  }
  if (key.startsWith('k:')) {
    const parts = key.slice(2).split(':')
    if (parts.length !== 2) return null
    const parentId = Number(parts[0])
    const jobId = Number(parts[1])
    if (!Number.isInteger(parentId) || parentId <= 0 || !Number.isInteger(jobId) || jobId <= 0) return null
    return { kind: 'group-child', key, jobId, parentId }
  }
  if (key.startsWith('j:')) {
    const id = Number(key.slice(2))
    if (!Number.isInteger(id) || id <= 0) return null
    return { kind: 'loose-job', key, jobId: id }
  }
  return null
}

/** 由 entries（服务端组级条目）推导期望的 entryKeys / 完整 rowKeys（含组内 kids 顺序）。 */
export function expectedKeysFromEntries(entries) {
  const entryKeys = []
  const rowKeys = []
  for (const e of entries || []) {
    if (!e || !e.job || !Number.isFinite(Number(e.job.id))) throw new Error('fixture entry 缺少 job.id')
    if (e.kind === 'group') {
      const pid = Number(e.job.id)
      entryKeys.push(`g:${pid}`)
      rowKeys.push(`g:${pid}`)
      for (const kid of e.kids || []) {
        if (!kid || !Number.isFinite(Number(kid.id))) throw new Error(`fixture group ${pid} kids 缺少 id`)
        rowKeys.push(`k:${pid}:${Number(kid.id)}`)
      }
    } else {
      const id = Number(e.job.id)
      entryKeys.push(`j:${id}`)
      rowKeys.push(`j:${id}`)
    }
  }
  return { entryKeys, rowKeys }
}

/** rowKeys 去掉 group-child 行即为 entryKeys 顺序（组 header 是 entry，kids 不是）。 */
export function deriveEntryKeysFromRowKeys(rowKeys) {
  return (rowKeys || []).filter((key) => typeof key === 'string' && !key.startsWith('k:'))
}

/** 解析/校验完整 rowKeys：组 header 后必须紧跟同 parent 的 kids，无重复 key、无空组、任务 id 不重复。 */
export function summarizeJobRowKeys(rowKeys) {
  const errors = []
  const list = Array.isArray(rowKeys) ? rowKeys : []
  const seenKeys = new Set()
  const seenTaskIds = new Set()
  const groups = []
  const headerIds = []
  const looseIds = []
  const taskIds = []
  let current = null
  for (let i = 0; i < list.length; i += 1) {
    const key = list[i]
    if (seenKeys.has(key)) errors.push(`重复 row key「${key}」@${i}`)
    seenKeys.add(key)
    const p = parseJobRowKey(key)
    if (!p) {
      errors.push(`非法 row key「${String(key)}」@${i}`)
      current = null
      continue
    }
    if (p.kind === 'group-header') {
      current = { parentId: p.parentId, startIndex: i, kidIds: [] }
      groups.push(current)
      if (headerIds.includes(p.parentId)) errors.push(`重复组 header g:${p.parentId}`)
      headerIds.push(p.parentId)
      continue
    }
    if (p.kind === 'group-child') {
      if (!current || current.parentId !== p.parentId) {
        errors.push(`group-child「${key}」未紧跟所属组 header（当前组=${current ? current.parentId : '无'}）`)
        current = null
      } else {
        if (current.kidIds.includes(p.jobId)) errors.push(`组 g:${p.parentId} 内重复 kid ${p.jobId}`)
        current.kidIds.push(p.jobId)
      }
      if (seenTaskIds.has(p.jobId)) errors.push(`任务 id ${p.jobId} 在已加载行中重复（${key}）`)
      seenTaskIds.add(p.jobId)
      taskIds.push(p.jobId)
      continue
    }
    // loose-job：结束当前组上下文（后续再出现 k: 会被判为未紧跟 header）
    current = null
    if (seenTaskIds.has(p.jobId)) errors.push(`任务 id ${p.jobId} 在已加载行中重复（${key}）`)
    seenTaskIds.add(p.jobId)
    taskIds.push(p.jobId)
    looseIds.push(p.jobId)
  }
  for (const g of groups) {
    if (g.kidIds.length === 0) errors.push(`组 g:${g.parentId} 没有 kid 行（空组应隐藏）`)
  }
  const parentSet = new Set(headerIds)
  for (const id of looseIds) {
    if (parentSet.has(id)) errors.push(`任务 id ${id} 同时出现在 group header 与 loose 行`)
  }
  const kindCounts = {
    groupHeader: headerIds.length,
    groupChild: taskIds.length - looseIds.length,
    looseJob: looseIds.length,
  }
  return { errors, groups, headerIds, looseIds, taskIds, kindCounts, parsed: list.map(parseJobRowKey) }
}

function normalizeKinds(v) {
  if (!v || typeof v !== 'object') return null
  return {
    groupHeader: Number(v.groupHeader ?? v['group-header'] ?? 0),
    groupChild: Number(v.groupChild ?? v['group-child'] ?? 0),
    looseJob: Number(v.looseJob ?? v['loose-job'] ?? 0),
  }
}

/**
 * 校验 rootState 中的虚拟列表诊断与 DOM 可视窗口一致。失败抛 Error（由 check 捕获记 FAIL）。
 * 返回 rowKeys 结构化摘要，便于调用方继续断言组完整 / 顺序 / 无重。
 */
export function assertJobDiagConsistency(st, label = '') {
  const errors = []
  const prefix = label ? `${label}: ` : ''
  if (!st || !st.virtualized || !st.diagAvailable) {
    throw new Error(`${prefix}缺少 window.__D2X_JOBS_VIRTUAL__.snapshot().virtualized=true（Round5 虚拟列表诊断未启用/未挂载）`)
  }
  if (st.loaded !== st.loadedEntries) errors.push(`data-jobs-loaded(${st.loaded}) !== snapshot.loadedEntries(${st.loadedEntries})`)
  if (st.loadedEntries !== st.entryKeys.length) errors.push(`loadedEntries(${st.loadedEntries}) !== entryKeys.length(${st.entryKeys.length})`)
  if (st.loadedRows !== st.rowKeys.length) errors.push(`loadedRows(${st.loadedRows}) !== rowKeys.length(${st.rowKeys.length})`)
  if (st.renderedEntries !== st.renderedRows) errors.push(`renderedEntries(${st.renderedEntries}) !== renderedRows(${st.renderedRows})`)
  if (st.renderedRows !== st.renderedKeys.length) errors.push(`renderedRows(${st.renderedRows}) !== renderedKeys.length(${st.renderedKeys.length})`)
  if (st.domRows !== st.renderedRows) errors.push(`DOM .vrow 数(${st.domRows}) !== snapshot.renderedRows(${st.renderedRows})`)
  if (st.domCards !== st.renderedRows) errors.push(`DOM .jobcard/.gcard 数(${st.domCards}) !== snapshot.renderedRows(${st.renderedRows})`)
  if (Array.isArray(st.domRowKeys) && st.domRowKeys.join('|') !== st.renderedKeys.join('|')) {
    errors.push(`DOM .vrow[data-vrow-key] 顺序(${st.domRowKeys.length}) 与 snapshot.renderedKeys(${st.renderedKeys.length}) 不一致`)
  }

  if (new Set(st.entryKeys).size !== st.entryKeys.length) errors.push('entryKeys 有重复')
  if (new Set(st.rowKeys).size !== st.rowKeys.length) errors.push('rowKeys 有重复')
  const sum = summarizeJobRowKeys(st.rowKeys)
  errors.push(...sum.errors)
  const derived = deriveEntryKeysFromRowKeys(st.rowKeys)
  if (derived.join('|') !== st.entryKeys.join('|')) errors.push(`entryKeys 与 rowKeys 推导顺序不一致（entryKeys=${st.entryKeys.length}, derived=${derived.length}）`)

  // renderedKeys：必须都在已加载 rowKeys 中，且按 row index 升序；pinned 行若存在也必须在 renderedKeys 中。
  const indexByKey = new Map(st.rowKeys.map((k, i) => [k, i]))
  let prevIdx = -1
  for (const k of st.renderedKeys) {
    const idx = indexByKey.get(k)
    if (idx === undefined) {
      errors.push(`renderedKey「${k}」不在 rowKeys 中`)
      continue
    }
    if (idx <= prevIdx) errors.push(`renderedKeys 非严格升序（「${k}」index=${idx} 前一个=${prevIdx}）`)
    prevIdx = idx
  }
  if (st.pinnedKey && !st.renderedKeys.includes(st.pinnedKey)) errors.push(`pinnedKey「${st.pinnedKey}」不在 renderedKeys 中`)

  const acc = st.acc
  if (acc) {
    if (Number(acc.entryCount) !== st.loadedEntries) errors.push(`acc.entryCount(${acc.entryCount}) !== loadedEntries(${st.loadedEntries})`)
    if (Number(acc.rowCount) !== st.loadedRows) errors.push(`acc.rowCount(${acc.rowCount}) !== loadedRows(${st.loadedRows})`)
    const ak = normalizeKinds(acc.kindCounts)
    if (ak) {
      for (const [k, v] of Object.entries(sum.kindCounts)) {
        if (ak[k] !== v) errors.push(`acc.kindCounts.${k}=${ak[k]}，rowKeys 推导=${v}`)
      }
    }
  }
  if (st.renderedKinds) {
    const rk = normalizeKinds(st.renderedKinds)
    const expected = { groupHeader: 0, groupChild: 0, looseJob: 0 }
    for (const k of st.renderedKeys) {
      const p = parseJobRowKey(k)
      if (!p) continue
      if (p.kind === 'group-header') expected.groupHeader += 1
      else if (p.kind === 'group-child') expected.groupChild += 1
      else expected.looseJob += 1
    }
    if (rk) {
      for (const [k, v] of Object.entries(expected)) {
        if (rk[k] !== v) errors.push(`renderedKinds.${k}=${rk[k]}，renderedKeys 推导=${v}`)
      }
    }
  }
  if (errors.length) throw new Error(`${prefix}虚拟列表诊断不一致：${errors.slice(0, 6).join('；')}${errors.length > 6 ? ` …共 ${errors.length} 项` : ''}`)
  return sum
}

/** 已加载行中的任务 id（group-child + loose，不含 group header 父任务本身）。 */
export function loadedTaskIdsFromRowKeys(rowKeys) {
  return (rowKeys || [])
    .map(parseJobRowKey)
    .filter((p) => p && p.kind !== 'group-header')
    .map((p) => p.jobId)
}
