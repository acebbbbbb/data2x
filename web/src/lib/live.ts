// 屏幕阅读器播报：异步结果（触发运行、保存、发送测试…）只改页面上的文字，
// 读屏用户听不到。这里维护一个全局的 aria-live 区域，调用 announce() 即可。
//
// 注意：live region 必须在 DOM 里"一直存在"，内容变化才会被播报；
// 所以第一次调用时创建，之后只改 textContent。

let el: HTMLElement | null = null

function ensure(): HTMLElement {
  if (el && document.body.contains(el)) return el
  el = document.getElementById('d2x-live')
  if (!el) {
    el = document.createElement('div')
    el.id = 'd2x-live'
    el.className = 'sr-only'
    el.setAttribute('aria-live', 'polite')
    el.setAttribute('aria-atomic', 'true')
    document.body.appendChild(el)
  }
  return el
}

/** 让播报区在应用启动时就挂在 DOM 里：读屏软件只播报"已经存在"的区域的内容变化。 */
export function ensureLive(): void {
  ensure()
}

/** 播报一句话（polite，不打断当前朗读）。同样的文案连续调用会先清空再写入，保证能重复播报。 */
export function announce(msg: string): void {
  const node = ensure()
  node.textContent = ''
  // 清空后下一帧再写入，部分读屏实现否则会忽略"内容没变"的更新
  requestAnimationFrame(() => {
    node.textContent = msg
  })
}