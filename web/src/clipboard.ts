/**
 * 复制文本。
 * 局域网用 http://192.168.x.x 打开时不是安全上下文，navigator.clipboard 不可用，
 * 这里退回 textarea + execCommand，保证「复制」按钮在别的电脑上也能用。
 */
export async function copyText(s: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(s)
      return true
    }
  } catch { /* 落到下面的兜底 */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = s
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-1000px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}