import type { Directive } from 'vue'
import { attachLens } from './lens'

type Opts = { radius?: number; bezel?: number; refract?: number; blur?: number }

/**
 * v-lens：给需要折射的玻璃挂上位移滤镜（弹层、抽屉这类压在内容上的面）。
 * 卸载时自动摘掉并断开 ResizeObserver。
 */
export const vLens: Directive<HTMLElement, Opts | undefined> = {
  mounted(el, binding) {
    const b = binding.value || {}
    const detach = attachLens(
      el,
      { radius: b.radius ?? 28, bezel: b.bezel ?? 28, refract: b.refract ?? 16 },
      b.blur ?? 12,
    )
    ;(el as unknown as { __lensDetach?: () => void }).__lensDetach = detach
  },
  unmounted(el) {
    ;(el as unknown as { __lensDetach?: () => void }).__lensDetach?.()
  },
}