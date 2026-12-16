import { ref } from 'vue'

/**
 * 应用版本号来自后端 `/api/health` 的 `version`（Rust 侧由
 * `env!("CARGO_PKG_VERSION")` 从 Cargo.toml 取，是当前运行服务的权威版本）。
 * 不在前端重复硬编码；取不到时显示 `dev`，不影响任何业务。
 */
export const appVersion = ref('')

let pending: Promise<void> | null = null

export function loadVersion(): Promise<void> {
  if (appVersion.value) return Promise.resolve()
  if (pending) return pending
  pending = (async () => {
    try {
      const res = await fetch('/api/health', { credentials: 'include', cache: 'no-store' })
      // 即便服务不健康（503），响应体仍带 version；能解析就用。
      const data = await res.json().catch(() => null)
      const raw = data && typeof data.version === 'string' ? data.version.trim() : ''
      appVersion.value = raw ? `v${raw.replace(/^v/i, '')}` : 'dev'
    } catch {
      appVersion.value = 'dev'
    } finally {
      pending = null
    }
  })()
  return pending
}
