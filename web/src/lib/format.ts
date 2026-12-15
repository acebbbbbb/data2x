// 统一的数字 / 时间格式化：以前 fmtNum 写死 'en-US'、fmtTime 手拼字符串，
// 换语言或换时区就错，这里全部走 Intl。
const NF = new Intl.NumberFormat('zh-CN')

const DTF = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})
const DTF_SHORT = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})
const DTF_DAY = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
})

function toDate(s?: string | null): Date | null {
  if (!s) return null
  const d = new Date(s)
  return isNaN(d.getTime()) ? null : d
}

/** 千分位整数；null/undefined 显示破折号 */
export function fmtInt(n?: number | null): string {
  if (n === null || n === undefined || !isFinite(n)) return '—'
  return NF.format(n)
}

/** 12-01 20:56:29（本地时区，取到秒） */
export function fmtShort(s?: string | null): string {
  const d = toDate(s)
  if (!d) return s || '—'
  const p = DTF_SHORT.formatToParts(d)
  const g = (t: string) => p.find(x => x.type === t)?.value ?? ''
  return `${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`
}

/** 2026-12-01 20:56:29 */
export function fmtFull(s?: string | null): string {
  const d = toDate(s)
  if (!d) return s || '—'
  const p = DTF.formatToParts(d)
  const g = (t: string) => p.find(x => x.type === t)?.value ?? ''
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`
}

/** 2026-12-01 */
export function fmtDay(s?: string | Date | null): string {
  const d = s instanceof Date ? s : toDate(s as string)
  if (!d) return '—'
  const p = DTF_DAY.formatToParts(d)
  const g = (t: string) => p.find(x => x.type === t)?.value ?? ''
  return `${g('year')}-${g('month')}-${g('day')}`
}

/** 秒数 → 人话时长：5s / 2m32s / 1h5m */
export function fmtDur(sec?: number | null): string {
  if (sec === null || sec === undefined || !isFinite(sec) || sec < 0) return '—'
  const s = Math.round(sec)
  if (s < 60) return `${s}s`
  if (s < 3600) {
    const m = Math.floor(s / 60)
    const r = s % 60
    return r ? `${m}m${r}s` : `${m}m`
  }
  const h = Math.floor(s / 3600)
  const m = Math.round((s % 3600) / 60)
  return m ? `${h}h${m}m` : `${h}h`
}