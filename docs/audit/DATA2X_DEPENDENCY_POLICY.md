# DATA2X 前端依赖、锁文件与测试工具策略（本轮）

## 1. 权威包管理器 = npm

| 路径 | 选择 |
|---|---|
| 权威锁文件 | `web/package-lock.json`（唯一安装依据） |
| 安装命令 | `cd web && npm ci --no-audit --no-fund`（Dockerfile `web-builder`、CI、本地验证一致） |
| Node | `engines: "^20.19.0 || ^22.13.0 || >=24"`（ESLint 10 要求）；Docker / CI 用 Node 22；本地 Node 26.12.1 |
| pnpm 锁 | **本轮删除 `web/pnpm-lock.yaml`**。历史上 npm 与 pnpm 两套锁已多次分叉（`vue` 3.5.44 vs 3.5.45）；仓库 Docker/CI 实际只用 npm，保留 pnpm 锁只会产生漂移。若后续要用 pnpm，请从 `package-lock.json` 迁移并同步调整 Docker/CI/文档，不要双锁并存。 |

`web/.npmrc` 的 registry 指向 npmmirror（仅镜像来源，不改变锁定版本）。没有新增任何 private registry / token 配置。

## 2. 本轮新增依赖

### 运行时（进入 bundle）

| 包 | 版本 | 用途 / 取舍 |
|---|---|---|
| `web-vitals` | **6.2.3**（exact） | `onINP` 等经维护的 Web Vitals 实现（指南 §3.2 要求优先用 web-vitals，避免手写不完整 INP）。只新增 1 个 runtime 依赖；体积见最终构建报告。替代方案：自写 Event Timing 聚合（风险：INP 边界/归因易错，不采用）。 |

### 开发 / 测试（不进 runtime bundle）

| 包 | 版本 | 用途 |
|---|---|---|
| `vitest` | 5.1.2 | 单元/组件测试（纯 TS 逻辑、composables、fake-indexeddb 测试） |
| `fake-indexeddb` | 6.2.9 | 在 Node/Vitest 中测试 IndexedDB 草稿仓库（TTL、迁移、隔离、白名单） |
| `@vue/test-utils` | 2.6.0 | 组件测试（如草稿恢复条） |
| `happy-dom` | 21.0.4 | 组件测试 DOM 环境（`@vitest-environment happy-dom`） |
| `playwright` | **1.66.0**（exact） | CI 的 Playwright 依赖（fixture 自检/浏览器回归）；版本锁定避免浮动。浏览器由 `npx playwright install chromium` 固定安装 |

- 本地 E2E 脚本 `loadPlaywright()` 仍优先已装的全局 Playwright（1.60.0-alpha，经 `@playwright/mcp`）并使用系统 Edge 159；CI 无全局包时回退到 `web/node_modules/playwright`（1.66.0 + 安装的 Chromium），所以不会因 CI 环境换版本。
- `npm test` = `vitest run`。不引入 jsdom（happy-dom 更轻）；不引入 Pinia/React/新 UI 框架。
- 安装增量与 `npm ci` 实测见最终报告；devDependencies 不进入生产 bundle。

## 3. 锁文件一致性措施

1. `npm install --save-exact ...` 更新 `package-lock.json`；`npm ci --no-audit --no-fund` 作为可复现安装验证（删除 `node_modules` 后重装）。
2. 本轮 `web/pnpm-lock.yaml` 已删除；`Dockerfile` 只 `COPY web/package.json web/package-lock.json` 并 `npm ci`，`scripts/ci.md`/旧 CI 分支 `ci-workflow-pending` 旧 workflow 也明确 npm；新前端质量 workflow 同样只走 npm ci。
3. 不修改 `web/.npmrc`、不在仓库写 token；CI 的 `DATA2X_QA_BASE_URL` 使用 Environment variable（非 secret）；如需认证 QA 口令走 GitHub Secrets / Environment，脚本 argv 会脱敏。
4. `package-lock` 相对上轮的 lockfileVersion 与既有包 integrity 0 变更（npm 安装只追加新包条目）；详细校验见报告/`git diff --stat`。
