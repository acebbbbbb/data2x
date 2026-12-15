// 数据接口的 SQL 分析：占位符发现、输出列推断、按方法取参数。
//
// 这套逻辑放在独立文件里，是为了让「编辑器提示」和「保存时的校验」用同一份实现，
// 不会出现「前端说没问题、后端 400」。

/** 引擎内置的时间占位符。与 crates/data2x-server/src/engine/params.rs 保持一致。 */
export const TIME_TOKENS = [
  'today', 'yesterday', 'tomorrow',
  'ym', 'ym_prev',
  'month_begin', 'prev_month_begin', 'next_month_begin',
  'gjahr', 'gjahr_prev', 'poper', 'poper_prev',
  'pkey', 'periods', 'months',
]

export type Found = { name: string; time: boolean }

/** 扫出 SQL 里所有 `:name`（跳过单引号字符串、双引号字符串与 `::`）。 */
export function scanPlaceholders(sql: string): Found[] {
  const chars = Array.from(sql)
  const out: Found[] = []
  const seen = new Set<string>()
  let i = 0
  let quote: string | null = null
  while (i < chars.length) {
    const c = chars[i]
    if (quote) {
      if (c === quote) {
        if (i + 1 < chars.length && chars[i + 1] === quote) {
          i += 2
          continue
        }
        quote = null
      }
      i++
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      i++
      continue
    }
    if (c === ':') {
      if (i + 1 < chars.length && chars[i + 1] === ':') {
        i += 2
        continue
      }
      let j = i + 1
      if (j < chars.length && /[A-Za-z_]/.test(chars[j])) {
        j++
        while (j < chars.length && /[A-Za-z0-9_]/.test(chars[j])) j++
        const name = chars.slice(i + 1, j).join('')
        if (!seen.has(name)) {
          seen.add(name)
          out.push({ name, time: TIME_TOKENS.includes(name) })
        }
        i = j
        continue
      }
    }
    i++
  }
  return out
}

/** 只返回非内置的占位符名（这些才是「要调用方传的参数」）。 */
export function customPlaceholders(sql: string): string[] {
  return scanPlaceholders(sql).filter(f => !f.time).map(f => f.name)
}

/** 简单类型推断：按参数名后缀猜一下，只是给个默认值，用户可以改。 */
export function guessType(name: string): 'string' | 'number' | 'date' {
  const n = name.toLowerCase()
  if (/^(since|until|from|to|date|day|ym|month|start|end|dat|datum)$/.test(n) || /date|day/.test(n)) return 'date'
  if (/(amount|amt|num|count|cnt|qty|rows|limit|id|year|poper|gjahr)$/.test(n)) return 'number'
  return 'string'
}

/**
 * 从 SELECT 列表推断输出列。SQL 解析不能靠正则做全，这里只处理
 * 「顶层 select ... from」这一段，够用且不会误伤子查询里的 from。
 */
export function guessColumns(sql: string): string[] {
  const s = stripComments(sql)
  const list = selectList(s)
  if (!list) return []
  const cols: string[] = []
  for (const part of splitTop(list)) {
    const name = columnAlias(part)
    if (name && !cols.includes(name)) cols.push(name)
  }
  return cols
}

function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
}

/** 取最外层 SELECT 与它的 FROM 之间的文本。 */
function selectList(sql: string): string | null {
  const low = sql.toLowerCase()
  const at = findKeyword(low, 'select', 0)
  if (at < 0) return null
  const fromAt = findKeyword(low, 'from', at + 6)
  if (fromAt < 0) return null
  return sql.slice(at + 6, fromAt)
}

/** 从 pos 起找关键字，跳过括号与引号内部。 */
function findKeyword(low: string, kw: string, pos: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = pos; i < low.length; i++) {
    const c = low[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      continue
    }
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (depth === 0 && low.startsWith(kw, i)) {
      const before = i === 0 ? ' ' : low[i - 1]
      const after = low[i + kw.length] ?? ' '
      if (/[^A-Za-z0-9_]/.test(before) && /[^A-Za-z0-9_]/.test(after)) return i
    }
  }
  return -1
}

function splitTop(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let cur = ''
  for (const c of list) {
    if (quote) {
      cur += c
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      cur += c
      continue
    }
    if (c === '(') depth++
    if (c === ')') depth--
    if (c === ',' && depth === 0) {
      out.push(cur.trim())
      cur = ''
      continue
    }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/** 一列表达式 -> 列名：优先 AS 别名，其次 `表.列` 的列名，`*` 返回空。 */
function columnAlias(part: string): string {
  const t = part.trim()
  if (!t || t === '*') return ''
  if (/\*$/.test(t) && !/\bas\b/i.test(t)) return ''
  const asM = t.match(/\bas\s+`?([A-Za-z_][A-Za-z0-9_]*)`?\s*$/i)
  if (asM) return asM[1]
  // 没有 AS：末尾是一个裸标识符且前面不是运算符，Doris 允许省略 AS
  const bare = t.match(/^[^A-Za-z0-9_`]?[`"]?([A-Za-z_][A-Za-z0-9_]*)`?"?\s*$/)
  if (bare) return bare[1]
  const trailing = t.match(/[)\s]`?([A-Za-z_][A-Za-z0-9_]*)`?\s*$/i)
  if (trailing && !/^(distinct|all)$/i.test(trailing[1]) && /[)\s]$/.test(t.slice(0, trailing.index! + 1))) {
    // 形如 `sum(x) total` / `x total`
    const prev = t.slice(0, trailing.index! + 1).trim()
    if (prev && !/[+\-*/]$/.test(prev)) return trailing[1]
  }
  const dotted = t.match(/\.`?([A-Za-z_][A-Za-z0-9_]*)`?$/)
  if (dotted) return dotted[1]
  return ''
}