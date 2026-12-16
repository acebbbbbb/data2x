# DATA2X 前端 UI/UX 集中整改 — 最终报告

| 项目 | 值 |
|---|---|
| 任务书 | `DATA2X_Harness前端集中整改执行指令.md`（仓库外，上级目录） |
| 基线 | 分支 `main`；本地 HEAD **`5bceda2`**（`ci: add round-4 E2E workflow`，`origin/main` 为 `b5c0e51`，本地领先 1 个 CI 提交）；起始工作区已有上一段前端整改的未提交改动，本轮接续完成、验证并修复遗留缺陷 |
| 整改日期 | 2026-12-16（Asia/Shanghai） |
| 工程 | `data2x`：Rust workspace（`data2x-server` v0.12.9）+ `web/` Vue 3.5.13 / Vite 6.0.7 / vue-router 4.5.0（Node v26.12.1） |
| 浏览器 | Microsoft Edge **159.0.4402.55**（Playwright headless，`--disable-gpu --force-device-scale-factor=1`，`zh-CN`，`1440×900` 等 5 视口） |
| 验证数据 | QA 服务 `127.0.0.1:18877`（`DATA2X_AUTH=off`，种子库 123 个任务 / 1713 条 run / 481 条 chain_run）；认证用 `127.0.0.1:18888`（`DATA2X_AUTH=on`，全新临时 SQLite，`DATA2X_ADMIN_PASSWORD` 显式配置；验收后已停止） |
| 自动化证据 | [`docs/audit/frontend-audit.json`](frontend-audit.json)、[`docs/audit/frontend-behavior.json`](frontend-behavior.json)、[`docs/audit/frontend-screenshots/`](frontend-screenshots/)（33 张）、脚本 [`scripts/frontend_audit.mjs`](../../scripts/frontend_audit.mjs)、[`scripts/frontend_behavior.mjs`](../../scripts/frontend_behavior.mjs) |
| 结论 | 任务书 **18/18 项**逐项落实（P1 3/3、P2 12/12、P3 3/3）；`vite build` exit 0；真实浏览器审计 **0 failures**（5 视口 × 14 路由 = 70 个路由检查 + 8 步登录流程）；行为回归 **56/56**；Rust 既有门禁 fmt/clippy exit 0、**385 passed / 0 failed / 1 ignored**。**未连接或改动任何生产 HANA/Doris/SAP**；环境限制、API 缺口与未执行项见 §4 / §6 |

> 本轮在验证中定位并修复了 3 个前序未提交改动遗留的**真实功能缺陷**（任务列表翻页不切片、对象浏览器首屏不加载、SQL 编辑器等宽字体 token 写错），详见 §2。行为回归脚本已覆盖这些场景，避免回归。

---

## 1. 验证总览（实测）

工作目录：`data2x/`；前端 `web/`。以下均为本轮实际执行的命令与退出码，不是推断。

| 检查 | 命令 | 结果 / 证据 |
|---|---|---|
| 前端生产构建 | `cd web && npm run build` | **exit 0**；135 modules transformed；`✓ built in 22.73s`（`build-verify5.log`）；`dist/assets` 42 个文件 / 817 KB；无新增依赖（`web/package.json` 与锁文件未变） |
| 布局/材质/响应式/登录审计 | `node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 --auth-base=http://127.0.0.1:18888 --user=admin --pass=… --out=docs/audit/frontend-screenshots --json=docs/audit/frontend-audit.json` | **exit 0**：`5 viewports, 70 route checks, 8 auth steps, 0 failures, 70 warnings`；`auth.ok=true`；`pageErrors=0` |
| 行为回归（本轮新增） | `node scripts/frontend_behavior.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-behavior.json` | **exit 0**：`56/56 passed, 0 failed`；8 个检查组；`pageErrors=[]`；浏览器原生对话框 0 次 |
| Rust fmt | `cargo fmt --all -- --check` | **exit 0** |
| Rust clippy | `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` | **exit 0** |
| Rust 既有全量测试 | `cargo test --workspace --locked` | **exit 0**；`data2x-server` lib **381 passed / 0 failed / 1 ignored**（580.64s）；`tests/sec01_startup.rs` **4 passed / 0 failed**；合计 **385 passed / 0 failed / 1 ignored**（ignored 为既有的手工恢复演练用例） |
| 空白/行尾 | `git diff --cached --check` | **exit 0**（CRLF 文件已在 `.gitattributes` 标记 `cr-at-eol`，沿用仓库既有约定） |

**没有的检查（如实说明）**：`web/package.json` 只有 `dev / build / preview`，仓库没有前端 ESLint、TS 类型检查、单元测试或前端 E2E 脚本；没有新增或伪造这些门禁。`vite build`、两个 Playwright 脚本与 Rust 既有套件全量执行。Docker/真实 HANA/Doris 的 `scripts/e2e` 未执行（见 §6）。

### 1.1 五种视口截图

`docs/audit/frontend-screenshots/` 共 33 张（每次审计重新生成；`frontend-audit.json` 记录 `generatedAt` 与逐路由指标）：

| 视口 | 截图 |
|---|---|
| 1440×900 | dashboard、connections、catalog、health、jobs、runs、mv、modeling、dataapi、settings、login（11） |
| 1280×720 | dashboard、jobs、runs、dataapi、settings（5） |
| 1024×768 | dashboard、jobs、runs、dataapi、settings、drawer-open（6） |
| 768×1024 | dashboard、jobs、runs、dataapi、settings、drawer-open（6） |
| 390×844 | dashboard、jobs、runs、dataapi、settings、drawer-open（6） |

**布局审计指标（70 条路由检查汇总）**：`main.view` 内嵌套 `.view` 合计 0；带 `backdrop-filter` 的内容卡 0；非不透明内容卡 0；视口外溢元素 0；非主滚动区纵向滚动 0；`docScrollWidth ≤ viewport` 全部通过；顶栏高度与 `.view` 的 `padding-top` 逐路由相等（误差 ≤1px）；导航入口每个视口均为 14 个。

**70 条 warning**：全部是“<12px 文本”的**报告级提醒**——捕获到的 247 个文本节点全部是 11px（无 10px 及以下）：胶囊徽标（`pill*` 193 个）、表头 `th`（26 个）、`tag`/`hscope-tag`（10 个）、行内 `code`（5 个）、统计小字（`stat` 3 个、`b`/`mono` 3 个）与筛选标签 `ff-label`（2 个）等微信息；正文 / 表格单元格 / 表单主标签为 14px，辅助说明 12px，没有把 11px 用作常规正文。保留这 70 条提醒以维持数据密集页面的密度；它们不计入失败。

### 1.2 行为回归分组（56 项全部通过）

| 组 | 项数 | 覆盖 |
|---|---|---|
| P3-03 版本号动态化 | 1 | 版本徽标 = `/api/health.version`（实测 `v0.12.9`） |
| P2-01 统一任务编辑器 | 6 | 弹框与 `/jobs/new` 分区/标签一致、直达编辑回填、Esc 焦点归还、两入口真实创建（P2-01g/h） |
| P2-03 源对象浏览器与任务创建 | 7 | 首屏自动加载、服务端搜索、offset 加载更多、选表/字段展示、切 Schema 确认清空并重载 |
| P2-05 任务列表搜索与过滤 | 8 | 分页切片、页码、搜索、组合过滤、重置、空状态、清除、URL query 回填 |
| P2-04 / P2-06 运行历史详情与分页 | 10 | 表/队列/视图三类详情、键盘 Enter、Esc 焦点、按天翻页去重、状态/关键字筛选 |
| P2-11 数据契约级联选择 | 5 | 可搜索连接选择器、三级级联、切换清空+失败重试、真实创建契约（清理） |
| P2-10 长页面分区状态保持 | 3 | 按需渲染、v-show 保留 DOM 且不重拉、方向键切 Tab |
| P1-02 / P2-07 / P2-12 建模编辑安全与删除 | 16 | SQL 行号/字体/查找、关闭/遮罩/Esc/切换模型/路由离开、保存失败/成功、删除菜单键盘与确认 |
| GLOBAL | 2 | 全流程 `pageerror=0`；原生 `alert/confirm/prompt` 触发 0 次 |

---

## 2. 逐项整改（18/18）

### P1：必须解决

#### P1-01 页面容器重复包裹及滚动区域冲突 — 已解决

- **根因**：历史版本 `App.vue` 已把 `main.view` 定义为唯一滚动容器，但 `Catalog / DataHealth / Mv / Settings` 等页面根节点又用 `.view` 再包一层，叠加页面自己的滚动区。
- **修改**：`web/src/App.vue`、`web/src/styles/glass.css` 与全部 `web/src/views/*.vue`。
- **方案**：明确职责——`.shell`（grid 外壳）→ `.main` → `.topbar`（fixed/sticky chrome）+ `main.view[tabindex="-1"]`（**唯一**主滚动）；各页面根节点只保留普通内容容器（`.col` / `xxx-page`），不再使用 `.view`。路由切换时 `viewEl.scrollTo({top:0})`；顶栏高度与 `.view` 的 `padding-top` 共用同一 token；没有用负 margin、固定像素高度或 `overflow:hidden` 掩盖。登录页为 `meta.bare`，不套 shell。
- **验证**：70 路由检查 × 5 视口：嵌套 `.view` 0、非主纵向滚动 0、外溢 0；`frontend-audit.json` 的 `mainView.nestedViewCount / topbar.height / paddingTop / verticalScrollers` 均为实测值。

#### P1-02 SQL 编辑器未保存内容保护 — 已解决

- **修改**：`web/src/views/Modeling.vue`、`web/src/components/ModelingSqlEditor.vue`、`web/src/components/SqlEditor.vue`、`web/src/lib/sheetDirective.ts`、`web/src/router.ts`。
- **方案**：
  - `savedSnapshot` 保存最近一次加载/保存成功的文本，`dirty = editOpen && sql !== savedSnapshot`；SQL 之外会被丢弃的上下文（保存中、切换目标、新建/骨架替换）也统一走守卫；
  - 所有出口收口到 `requestClose('close' | 'switch' | 'new' | 'route')`：关闭按钮、取消、点遮罩、Esc、切换模型下拉、列表点另一个模型、新建/骨架替换、SPA 路由离开、`beforeunload`；
  - 统一 `confirmDialog`「放弃未保存的修改？」— `继续编辑`（取消）/ `放弃更改`；取消后焦点回编辑器，内容原样保留；
  - 保存以“点保存那一刻的文本”为基线：保存期间继续输入的内容仍是 dirty；保存失败保留输入、把错误显示在编辑器内（`.sql-error`）并 toast；成功才更新基线；
  - `asking` 防重复确认，`session` 令牌让旧保存/加载/确认回调失效；真实点击遮罩要求 `pointerdown` 也落在遮罩上，避免在编辑器拖选文本松手误关；
  - 查找条打开时 Esc 只关查找，不关编辑器。
- **验证**：行为回归 `P1-02a`–`P1-02i` 全通过——关闭按钮、Esc、遮罩、切换模型、SPA 后退路由离开、保存失败（拦截 PUT→500，输入保留、错误可见、仍 dirty）、保存成功（服务端 SQL 更新、dirty 清除）、干净状态关闭不弹确认。`beforeunload` 处理器已在代码中（dirty/saving 时 `preventDefault`），未用自动化触发浏览器原生离开弹窗（headless 下会被浏览器拦截；SPA 路由离开已实测）。

#### P1-03 登录页面默认口令提示与后端实际行为不一致 — 已解决

- **修改**：`web/src/views/Login.vue`。
- **后端事实核对**：`README.md` 与 `crates/data2x-server/src/auth.rs` 规则——首次启动仅创建管理员 `admin`；显式设置 `DATA2X_ADMIN_PASSWORD` 时强制校验强口令（≥12 字、非弱口令/非账号名/非连续），不合规拒绝启动；未设置且认证开启时**随机生成 20 位 hex**，只在本次启动日志打印一次；不再有 `admin/admin`。
- **方案**：删除 `admin/admin` 提示，改为中性说明：「账号与口令由部署方初始化，不提供公开默认口令。首次登录请查看部署启动日志中的初始凭据，或联系部署管理员。」不在前端、日志、埋点、存储中写入口令。
- **验证**：`frontend_audit.mjs` 的 8 步登录流程全部通过（全新 auth-on 库 + 显式强口令）：未登录重定向保留 `next`；登录页提示不含默认口令；错误口令显示后端原文「账号或口令不对」并留在登录页；正确口令回 `next`；刷新保持会话；退出按钮可用；退出后受保护页再次被拦截。

### P2：重要体验和功能一致性

#### P2-01 统一任务创建/编辑入口 — 已解决

- **修改/新增**：`web/src/components/jobs/JobForm.vue`（新建，唯一事实来源）、`JobDialog.vue`、`views/JobDesigner.vue`、`views/Jobs.vue`；`jobs/JobsModal.vue`、`JobsRow.vue`、`SourceBrowser.vue`、`TableConfigCard.vue`、`modalStack.ts`；`lib/jobs.ts`、`lib/jobsApi.ts`、`lib/jobsList.ts`。
- **方案**：`JobForm` 承载全部字段、校验（`validateDraft`）、对象发现、字段映射、每表写入配置（目标表/自动建表或写已有表/字段/WHERE/同步模式/切片/先删后写/关联子表/派生列）、调度与启用、上游依赖、并行度/SLA/告警、预览/建表语句、保存/试跑/复制回填与未保存确认。`JobDialog`（列表弹框）与 `JobDesigner`（`/jobs/new`、`/jobs/:id` 整页）只是外壳；`Jobs.vue` 的新建/编辑/复制都打开同一 `JobDialog`；`lib/jobs.ts` 负责 draft/校验/快照，避免复制业务规则。旧连接不存在时下拉保留“连接 #id（已不存在）”，不静默重置。
- **验证**：`P2-01a–f`：列表弹框与 `/jobs/new` 的卡片分区、字段标签逐项完全一致；`/jobs/new` 新建态；`/jobs/279` 直达回填任务名并显示编辑态；返回列表。`P2-01g/h`：在 Mock 元数据下，**整页入口与弹框入口各真实创建一条任务**（写 QA SQLite 后在 `finally` 删除），都成功保存并出现在任务列表。

#### P2-02 导航信息架构和小屏导航 — 已解决

- **修改**：`web/src/App.vue`、`components/AppIcon.vue`、`styles/glass.css`、`router.ts`。
- **方案**：14 个入口一个不少，归为 5 组——工作台（概览）；数据资产（连接管理、资产目录、数据健康）；任务与运行（同步任务、运行监控、物化视图、血缘）；开发与服务（建模台、数据接口、指标）；治理与系统（数据质量、推送设置、设置）。组标题是可折叠 `<button>`（`aria-expanded/controls`）；桌面侧栏可折叠到 76px，图标带 `aria-label`/`title` 和 `sr-only` 名称；`rail-scroll` 独立滚动，底部状态不挤占导航；≤1024px 变抽屉（遮罩、打开/关闭按钮、Esc、焦点进入与归还、点导航自动关闭、关闭的抽屉 `inert`）；当前路由 `aria-current="page"`、所在分组自动展开；折叠/分组偏好写 localStorage；顶部 skip-link。
- **验证**：审计在所有 5 视口验证 14 个链接；桌面折叠后 grid 为 `76px`、可展开；窄屏打开抽屉→点“运行监控”跳转并自动关闭→Esc 关闭且焦点回「打开导航」；快照见 `*-drawer-open.png`。

#### P2-03 数据源表/视图选择器支持完整对象浏览 — 已解决

- **修改**：`web/src/components/jobs/SourceBrowser.vue`、`web/src/lib/jobsApi.ts`、`JobForm.vue`、`TableConfigCard.vue`。
- **接口核对**：后端 `crates/data2x-server/src/api/meta.rs` 已支持 `q`、`limit`（1–1000）、`offset`（`tables` 与 `objects` 都支持），返回 `{total, items}`。**不是 API 缺口**；只是 `api.ts` 里的旧封装没暴露 `offset`，因此新增 `lib/jobsApi.ts` 直接调用真实端点（路径、cookie、错误文案与 `api.ts` 同口径）。
- **方案**：`BROWSER_PAGE_SIZE=30`；首屏自动加载（本轮补 `onMounted`），服务端 `q` 搜索 + `offset` 加载更多；显示「共 N 项 · 已显示 M 项（每页 30 条，服务端分页）」与「加载更多（还有 K 项）」；`total`、`exhausted`、错误/重试、加载中、空结果；选中/移出/已选高亮；`seq`/销毁守卫防过期响应；240ms 搜索防抖；HANA 才有视图/存储过程页签（非 HANA 显示仅支持 HANA 的说明）；切换源连接/Schema 先确认、清空已选表、重置搜索并重新加载、toast 提示；`TableConfigCard` 读取 `column-map`，可展开看字段。
- **验证**：`P2-03a–e`：选中源连接后自动加载 30/250 条；加载更多带 `offset=30` 且总数/计数更新为 60，显示还有 190 项；`q=T045` 服务端搜索收窄为 1、清空恢复 30；点表加入已选并看到字段 `MATNR`（列数据 mock）；切 Schema 弹确认、清空已选、自动加载新 Schema 的 `MARA/BSEG`。**元数据由 Playwright route 返回确定性数据（真实 HANA 不可达）**，但请求 URL、query 参数与页面状态是真实浏览器行为。

#### P2-04 运行历史中视图同步记录缺少详情交互 — 已解决

- **修改**：`web/src/views/Runs.vue`、`web/src/components/HistoryDetail.vue`（新建）、`web/src/lib/runs.ts`。
- **方案**：统一历史行全部改为语义化 `<button class="hrow">`，`aria-label` 带“查看详情：名称/类型/状态/时间”；`histOpen` 对 table 走既有运行详情弹层，对 view/chain 打开 `HistoryDetail`（调用真实 `GET /api/runs/all/{kind}/{id}`）；`HistoryDetail` 按后端实际字段展示——视图（任务名称、开始/结束时间、耗时 ms），队列（队列名称、触发任务、水位窗口、单据数、关联运行、样品，缺失字段明确「暂无数据」），表同步复用运行详情；Esc/关闭/焦点归还走 `v-sheet`。
- **验证**：`P2-04a/b` 表同步行点击弹运行详情；`P2-04c` 队列行；`P2-04d/e` 视图行（键盘聚焦 + Enter）→ 任务名称/开始/结束/耗时 `12s（12,000 ms）`，Esc 关闭。**QA 种子库只有 table/chain 运行记录且 Doris `tasks()` 不可达**，视图记录用与 `runs.rs` 相同形状的响应通过 `page.route` 注入；真实 Doris 视图任务详情未在本环境验证（见 §6）。

#### P2-05 任务列表搜索、过滤和定位能力 — 已解决（含本轮修复）

- **修改**：`web/src/views/Jobs.vue`、`web/src/components/jobs/JobsRow.vue`、`web/src/lib/jobsList.ts`。
- **方案**：`/api/jobs` 返回全量数组、无服务端搜索/分页（缺口见 §4），因此在全量数组上做客户端筛选/排序/分页：搜索任务名、`#ID`/纯 ID、目标库、源表、目标表、源 schema；过滤状态（全部/已启用/未启用/最近失败/运行中）、数据源、同步模式（全量/含切片）、排序（默认/名称/表数）；条件可组合；筛选变化回第 1 页；一键重置；空状态说明并给「清除全部筛选」；分页 8/12/24 条/页；全部状态写入 URL query（`q/status/source/mode/sort/page/size`），刷新/前进后退可回填；搜索输入 240ms 防抖，不逐字发请求；路由回填时避免条件互相覆盖。
- **本轮修复的缺陷**：模板此前 `v-for="e in entries"` 渲染了全量（分页区只改 “第 x–y 条” 文案，翻页列表不变）。新增 `pagedEntries` 切片并用于渲染；`P2-05b` 现在验证第 2 页确实显示第 9–16 条、首项变化，且 `P2-05h` 的 `size=24` 回填有效。
- **验证**：`P2-05a–h` 全通过（搜索 `ACDOCA` 命中收窄、`q+status` 同时保留、重置、`zzzz_no_such_job_2026` 空状态、清除恢复、`?q=…&status=disabled&size=24` 回填）。

#### P2-06 运行记录分页与筛选 — 已解决（在 API 限制内）

- **修改**：`web/src/views/Runs.vue`、`web/src/lib/runs.ts`。
- **接口核对**：`/api/runs/all` 支持 `from/to/kind/limit`（limit 1–1000，无 offset/cursor/total/status/q；`from/to` 只到天；`kind=all` 不含 chain）；`/api/runs?limit` 只支持 limit（≤500）。
- **方案**：不伪造 offset，也不把 limit 调大。用 **按天回退游标**：每类每批最多 100 条；满页时把最旧一天整天补全（单日单类上限 1000）后把游标推到前一天；`mergeHistory` 按 `kind|id|started_at|name` 去重；`histPages`/`histHasMore`/`histCaps` 明确显示“第 N 批 / 已到范围起点 / 某日记录超过后端单日上限 1000 翻不到”；「加载更早记录（第 N+1 批）」；失败保留已加载记录并可重试；切换筛选/范围递增 `histGen` 丢弃过期响应；翻阅多批时暂停自动刷新并提示，避免列表跳动；`kind` 分三类并发查询再合并（因为 `kind=all` 不含 chain）；状态/关键字只过滤**已加载记录**并在界面与 `<details>` 中明确口径；范围写 URL（`kind/from/to`）。运行记录表仍展示最近 100 条（接口限制），更早记录通过上方“同步历史 · 表同步”按日期查看，界面明示。
- **验证**：`P2-04a/06a–e`：范围 `2026-11-22..27` 首批加载 **250 条** → 加载更早（补全更旧日期）后 **384 条**，`data-history-key` 去重后无重复且“已加载 384 条”与行数一致；`2026-11-25..27` 96 条下状态=失败筛出 2 条、说明“筛选仅针对已加载记录”；关键字 `ACDOCA` 筛选后 80 条，清除后恢复 96 条。

#### P2-07 Modeling 模型删除操作可发现且可访问 — 已解决

- **修改**：`web/src/views/Modeling.vue`（保留右键菜单作为快捷方式）。
- **方案**：每个模型行增加可见「更多」按钮（触屏/鼠标可点，`aria-haspopup="menu"`、`aria-expanded`、`aria-controls`、明确 `aria-label`）；菜单 Teleport 到 body、`role="menu"`/`menuitem`，Enter/Space/ArrowDown 打开并聚焦首项、方向键/Home/End 导航、Esc 关闭并还原焦点、点击外部/滚动关闭；删除走 `confirmDialog`，标题含模型名，说明「只删 dbt `.sql` 文件不可恢复；Doris 里已构建的表/视图不会自动删除」；取消/确认/Esc 行为明确；删除中禁用按钮、失败行内错误 + toast，成功更新列表并把焦点移到下一行；正在参与构建的模型禁止删除并提示。
- **验证**：`P2-07a–d`：键盘打开/关闭菜单与焦点归还；删除确认框焦点进入、Esc 取消不删除、显式取消不删除、确认后模型从列表与 `/api/modeling/models` 移除并出现成功 toast。构建中/权限不足/接口失败分支未逐一模拟（代码路径存在，见 §6）。

#### P2-08 统一全局反馈组件，减少原生 alert/confirm/prompt — 已解决

- **修改/新增**：`web/src/lib/feedback.ts`、`web/src/components/FeedbackHost.vue`、`web/src/components/DataApiColumnDialog.vue`（新建），以及 `views/` 下 `DataApi / DataHealth / Modeling / Settings / Quality / Metrics / Mv / Jobs / Runs / Catalog / Connections / Notify` 等。
- **方案**：
  - 全站统一 `toast()`（success/info/warning/error，aria-live、最多 4 条、错误停留更久）、`toastError()`、`confirmDialog()`（Promise<boolean>，Esc/遮罩/取消为 false，危险按钮语义，`v-sheet` 焦点管理）；
  - 静态扫描 `web/src/**/*.{vue,ts}` 的 `alert(` / `confirm(` / `prompt(`（含 `window.` 前缀）：**0 处**；
  - DataApi 添加/编辑输出列从原生 prompt 改为 `DataApiColumnDialog`：列名（必填、控制字符/长度/重名校验）+ 类型（文本/数字/日期）+ 帮助说明 + Esc/取消/遮罩 + 焦点管理；
  - 重要错误保留在表单/页面内（`.inline-err` / `.sql-error` / `.notice-inline` / Banner），Toast 只做补充播报；不展示 API 原始堆栈。
- **验证**：`GLOBAL-2` 在 56 项真实交互流程中浏览器原生对话框触发 0 次；`P1-02`、`P2-07`、`P2-11`、`P2-03` 中实际触发的是自定义 `.sf-confirm` 弹层并验证 Esc/取消/确认；静态扫描 0 处原生调用。

#### P2-09 键盘可访问性和语义化交互 — 已解决

- **修改**：`web/src/lib/sheetDirective.ts`、`components/jobs/JobsModal.vue`、`App.vue`、各弹层/列表视图。
- **方案**：`v-sheet` 指令统一给 `.overlay` 加 `role="dialog"` / `aria-modal` / `aria-labelledby`，打开时焦点进弹层、Tab/Shift+Tab 循环、Esc 等价关闭、背景兄弟节点 `inert`（保留 `#d2x-live` 与 `.sf-toasts` 的播报），关闭后 rAF 归还焦点给触发元素；多弹层用 `modalStack` 只让最上层响应 Esc/Tab。非交互 `div @click` 改为语义 `<button>`（历史行、Runs 表行保留 `tabindex=0` + Enter/Space 并有“查看详情/按回车查看详情”可访问名）；图标按钮 `aria-label`/`title`；表单 label 关联；错误 `role=alert`/`aria-invalid`/`aria-describedby`；状态 pill 用图标/文字 + 颜色，不只靠颜色；skip-link 直达主内容；筛选/排序/分页/菜单/Tab 均支持键盘。
- **验证**：审计验证抽屉键盘打开/Esc/焦点归还；行为回归验证菜单 Enter/Esc 焦点、历史行 Enter、运行详情 Esc 后焦点回到 `.hrow`、确认框焦点进入与 Esc、任务弹框 Esc 后焦点回「新建任务」、Tab 箭头切设置分区；全流程 `pageerror=0`。

#### P2-10 复杂页面分区，降低信息密度和认知负担 — 已解决

- **修改**：`web/src/views/DataHealth.vue`、`Settings.vue`、`DataApi.vue`、`components/DataHealthContractEditor.vue`。
- **方案**：
  - DataHealth：对象健康 / 异常检测 / 数据契约 / 变更影响 4 个 `role=tablist` 分区，`v-show` 保留状态；契约编辑器独立弹层；概览与对象列表按需加载；
  - Settings：告警规则 / 备份 / 权限 3 个 Tab（`v-show` + `visited` 按需首次加载，切回不重拉、不重建 DOM），方向键/Home/End 切 Tab，长表格各自局部横向滚动；
  - DataApi：接口列表 / 接口编排 / 调用密钥 / 最近调用 4 个分区（`v-show` + `?tab=` 可直达，Tab 键盘导航，草稿/参数/试跑结果保留）；
  - 分区不嵌套纵向滚动；未修改的行用 `v-memo`（Runs）等降低数据密集页重渲染成本。
- **验证**：`P2-10a–c`：首屏只有当前分区；切到备份→权限→回告警规则，`/api/stats/rules` 请求次数不增加、原 `.rules-tbl` DOM 标记仍在（v-show 保留），方向键切换正确。DataHealth 契约分区在 `P2-11` 走通；DataApi 分区未单独做输入保持行为用例（同模式实现，布局审计通过）。

#### P2-11 数据契约表单改进连接与对象选择 — 已解决

- **修改**：`web/src/views/DataHealth.vue`、`web/src/components/DataHealthContractEditor.vue`（新建）。
- **方案**：目标连接（以及可选源端连接）从 `api.conns.list()` 加载的可搜索下拉选择（展示名称/类型/#ID，支持清理搜索、空/错误/重试）；选中连接后加载 schema（真实 `api.conns.schemas`），选中 schema 后再加载表（`api.conns.tables` 带 `q` 搜索与上限提示），形成三级级联；每级有 loading/空/错误重试；切换连接/schema 立即清空下游并 toast 提示，旧配置回填时若连接不在列表显示「连接 #id（不在当前列表）」；提交仍使用数字 `conn_id`；不把连接对象缓存在跨用户全局。
- **验证**：`P2-11a–e`：表单有可搜索连接选择器且无“手填连接 ID”；选连接→schema→表；切连接原 schema/表清空并提示，首个 schema 请求 500 时显示错误 + 重试，重试成功后级联；点击「创建契约」后 `POST /api/datahealth/contracts` 成功、列表出现 `SRC.VBAK` 且 `conn_id=2`（真实数字 ID），随后清理。元数据用 route mock（真实 HANA/Doris 不可达），SQLite 落库为真实调用。

#### P2-12 SQL 编辑体验评估和优化 — 已解决（保留原生 textarea + 增强；未引入编辑器依赖）

- **修改**：`web/src/components/SqlEditor.vue`（新建，共享）、`web/src/components/ModelingSqlEditor.vue`（新建）、`web/src/views/Modeling.vue`、`web/src/views/DataApi.vue`。
- **评估**：场景为运维/SQL 编辑，核心需求是中文输入法、粘贴、大文本、保存与找错；CodeMirror 6 / Monaco 会带来可观体积与初始化成本，而项目没有 SQL dialect 元数据，做假补全有害。结论：**不引入依赖**，保留原生 textarea 的 IME/撤销/可访问性优势，增强编辑体验。
- **方案**：共享 `SqlEditor`：行号栏（折行模式自动隐藏避免错位，可切换）、等宽字体、Tab（移动焦点，不劫持）、Ctrl/⌘+Enter 运行、字数/行数/错误行高亮、错误文本 `aria-describedby`；`ModelingSqlEditor`：查找条（Ctrl/⌘+F、Enter/Shift+Enter 跳转、匹配计数、Esc 只关查找不关弹窗）、Tab/Shift+Tab 对多行缩进/反缩进（不改 IME 组合输入）、自动换行开关（默认开）；DataApi 复用同一 `SqlEditor`。**本轮修复**：`--font-mono` 未定义导致 SQL 编辑区实际渲染为界面 sans 字体——统一改为 `var(--mono)`。
- **验证**：`P2-12a`：关闭自动换行后出现行号，`getComputedStyle(textarea).fontFamily` 含等宽族，Ctrl+F 打开查找并显示匹配，Esc 只关查找；无新增依赖（package.json/lock 未变）；dist assets 817 KB（42 文件；`index` 145.90 KB / gzip 55.40 KB，`Modeling` 44.56 KB、`DataApi` 67.09 KB、`JobForm` 80.08 KB）。大文本/真实中文输入法组合事件未用 IME 自动化（保留了原生 textarea 行为，不拦截 `composition*`）。

### P3：统一视觉与细节质量

#### P3-01 视觉层次和材质效果收敛 — 已解决

- **修改**：`web/src/styles/glass.css`、`web/src/App.vue`、全部 `views/*.vue`、`components/AppIcon.vue`。
- **方案**：补齐此前“假令牌”（`--r-card/--r-panel/--r-input` 等引用未定义、靠 fallback）并建立真实 token：同心圆角 28/20/14/11、胶囊、间距 4 阶、控件/行高、三档阴影、语义颜色（ok/err/warn/run 的深色文字）；两种物料——chrome（侧栏/顶栏/弹层）才用 `backdrop-filter`，内容卡一律不透明实色 + 白高光 + 发丝线 + 贴地影；弹层遮罩不用全屏模糊；统一按钮四态（hover/active 压光/`focus-visible` 2px/disabled）；`prefers-reduced-transparency: reduce` 与 `prefers-contrast: more` 去掉模糊、改实色；`prefers-reduced-motion: reduce` 压到 0.001ms；图标库补齐 `more/trash/search...` 的分层形状。
- **验证**：审计 70 路由检查：`glassyCards=0`、`transparentCards=0`、无全屏 backdrop；截图 33 张（5 视口 + 登录）。材质/对比度仅通过计算样式与截图人工复核，未做独立 WCAG 对比度自动化全套扫描（既有 `glass.css` 的对比度 token 已收敛）。

#### P3-02 字体和数据密集页面可读性 — 已解决（70 条微标签 warning 保留）

- **修改**：`web/src/styles/glass.css` 及全部视图的局部样式。
- **方案**：字号阶梯收敛为 7 档：11 / 12 / 14 / 15 / 17 / 21 / 32px；正文/表格内容/控件默认 14px，辅助说明 12px，页面/弹层标题 17px；11px 仅用于胶囊徽标、表头、时间戳、行内 code、统计小字与筛选标签等微信息；行高 `--line-h:1.55`，数字 `tabular-nums`；去掉半像素字号与大多数散落的内联字号（仅保留少量语义微标签的显式 10–11px，见 `web/src/components/jobs/*`）。审计导出的 70 条 warning 已逐条统计：捕获的 247 个文本节点全部为 11px（pill 193 / th 26 / tag 与 hscope-tag 10 / code 5 / stat 3 / 其他 10），未把 11px 用作常规正文；正文在 1280×720、1440×900 实测可读、无横向溢出。

#### P3-03 版本号动态化 — 已解决

- **修改**：`web/src/lib/version.ts`（新建）、`web/src/App.vue`。
- **方案**：`loadVersion()` 请求同源 `GET /api/health`（后端 `env!("CARGO_PKG_VERSION")` 的权威 version），显示 `v{version}`；请求失败/字段缺失显示 `dev` 占位（不阻断主应用）；不硬编码、不写多个来源；`onMounted` 调用，`aria-live=polite`。
- **验证**：`P3-03`：`/api/health` 返回 `0.12.9`，页面 `.version-pill` 实测显示 `v0.12.9`。

---

## 3. 本轮验证中发现并修复的遗留缺陷

这三项是上一段未提交改动里遗留的真实缺陷，由新增的行为回归发现；此前仅布局审计（不打开任务设计器、不翻页）不会暴露。

| # | 缺陷（现象） | 根因 | 修复 | 回归证据 |
|---|---|---|---|---|
| 1 | 任务列表翻到第 2 页，URL/pager 显示“第 9–16 条”，但列表仍显示全部 100 条 | `Jobs.vue` 分页只算 `pageFrom/pageTo/safePage`，模板 `v-for="e in entries"` 没有使用分页切片 | 新增 `pagedEntries = entries.slice((safePage-1)*size, safePage*size)`，模板改用它 | `P2-05b`（第 2 页首项变化）、`P2-05h`（size=24 回填） |
| 2 | 在新建任务页选定源连接+Schema 后，表浏览器显示“当前 Schema 下没有表 / 共 0 项”，搜索/切换也不回填 | `SourceBrowser` 只在“连接+Schema 都已有值”时被 `v-else` 挂载，而加载逻辑挂在非 immediate 的 `watch([connId,schema,tab])` 上；挂载时不触发 | `SourceBrowser.vue` 增加 `onMounted(() => ready && restart())` | `P2-03a`（首屏 30 条）、`P2-03b–e`、`P2-01g/h` 真实创建任务成功 |
| 3 | SQL 编辑器/行号显示的不是等宽字体 | CSS 写 `font-family: var(--font-mono)`，但 `glass.css` 定义的 token 是 `--mono`，`--font-mono` 未定义 → 回退到页面 sans | `SqlEditor.vue` 两处、`ModelingSqlEditor.vue` 一处改为 `var(--mono)` | `P2-12a` 对 `getComputedStyle(textarea).fontFamily` 断言包含等宽族并通过 |

另：`Runs.vue` 历史行增加 `data-history-key`（`historyKey` 的只读镜像）用于“翻页无重复”断言；它不是功能变更。

---

## 4. API 缺口清单

> 本轮**未改后端**（无 `crates/` 改动）。以下为前端只读调用核对结果；缺口项均给出当前临时行为与限制，未把假分页/加大 limit 冒充完整方案。

### 4.1 任务列表：无服务端搜索/过滤/分页

- **当前调用**：`GET /api/jobs` → `Job[]` 全量数组（无 `q/status/source/mode/sort/page/page_size/total`）。
- **缺失能力**：服务端按名称/ID/源表/目标表搜索、状态/数据源/同步模式过滤、排序、分页与总数。
- **建议契约**：`GET /api/jobs?q=&status=enabled|disabled|failed|running&source_id=&mode=full|slice&sort=default|name|tables&page=1&page_size=8` → `{ items: Job[], total, page, page_size }`；响应可保留现有全量模式以兼容。
- **当前临时行为/限制**：前端对全量数组做客户端筛选/排序/分页，状态写 URL query；输入防抖且不发额外请求；123 个任务实测正常。任务数增长到数千时首屏体积与筛选成本会上升，需要后端分页。

### 4.2 统一运行历史：只有 from/to/kind/limit，无游标/总数/状态/关键字

- **当前调用**：`GET /api/runs/all?from=YYYY-MM-DD&to=YYYY-MM-DD&kind=table|view|chain|all&limit=100`（limit 1–1000；`from/to` 天粒度；`kind=all` 不含 chain）。
- **缺失能力**：`offset/cursor` 或稳定的下一页令牌、`total`、`status`、`q`、`job_id`；按天分页需要额外请求补全最旧一天。
- **建议契约**：增加 `before_cursor`（或 `before=<started_at,id>`）与 `status/q/job_id` 过滤并返回 `next_cursor/total`；或在 `/api/runs/all` 响应中提供 `has_more` 与稳定排序键。`kind=all` 建议包含 chain 或在文档明确。
- **当前临时行为/限制**：`lib/runs.ts` 按天回退游标：每类每批 100、满页补全最旧一天（单日单类 ≤1000）、按 `kind|id|started_at|name` 去重；界面明示“已加载 N 条 / 第 N 批 / 某日超过上限翻不到”；状态/关键字只过滤已加载记录；一次筛选切换最多 3 类并发请求。**已实测** 384 条（2 批）无重复；单日单类 >1000 的记录仍翻不到，需后端游标。

### 4.3 运行记录列表：仅最近 N 条

- **当前调用**：`GET /api/runs?limit=100`（后端上限 500）；无日期范围、状态过滤、分页、总数。
- **当前临时行为**：运行记录卡只展示最近 100 条；更早记录通过“同步历史 · 表同步”按日期范围/按天翻页查看；界面已明示。
- **建议**：与 4.2 共用游标/过滤契约，或新增 `GET /api/runs?from&to&status&cursor&limit`。

### 4.4 视图同步数据源：Doris 不可达时无法区分“没有记录”与“数据源不可用”

- **当前调用**：`/api/runs/all?kind=view…` 与 `/api/mv` 相关 Doris `tasks()`；后端在 Doris 不可达时只记日志并返回空/失败。
- **缺失能力**：返回数据源健康/降级标记（例如 `source_status: ok|degraded` / `warnings`），或单独的视图数据源状态端点。
- **当前临时行为**：Runs 概览在取数失败时显示「暂不可用」，但同步历史视图类在 `kind=view` 得到空集时只能提示“范围内没有记录”，`<details>` 中已注明“Doris 不可达时后端……未必是真的没有记录”。**建议后端补充降级标记**。

### 4.5 非缺口（核对结论）

- 对象浏览：`/api/connections/{id}/schemas/{schema}/tables` 与 `/api/connections/{id}/objects` 已支持 `q` + `limit(1..1000)` + `offset`（`meta.rs`），前端已正确使用；仅 `web/src/api.ts` 旧封装未暴露 `offset`，新增 `lib/jobsApi.ts` 调用真实端点。后续可把 `offset` 合并回 `api.ts` 以去重。
- 运行详情：`GET /api/runs/all/{kind}/{id}` 已支持 table/view/chain（`runs.rs`）；前端按真实字段展示。
- 版本：`/api/health.version` 已提供；无缺口。
- 数据契约：连接列表/schema/表接口均为既有真实接口；无缺口。

---

## 5. 测试环境、口径与未验证项（必读）

### 5.1 已执行

1. `npm run build`（web/，见 §1）。
2. `scripts/frontend_audit.mjs`（Playwright + Edge 159）：5 视口 × 14 路由，共 70 个路由检查 + 8 步认证流；截图 33 张；`docs/audit/frontend-audit.json`。检查项包括：无嵌套 `.view`、唯一主滚动、无纵向嵌套滚动、无横向溢出、文本不溢出视口、内容卡不透明无 `backdrop-filter`、顶栏高度对齐、14 导航、桌面折叠 76px、移动抽屉/Esc/焦点归还、`pageerror=0`、认证 8 步（含提示不含默认口令、错误口令、登录/刷新/退出/拦截）。
3. `scripts/frontend_behavior.mjs`（真实浏览器；数据源不可用处用 `page.route` 返回与后端同形状的确定性 mock）：56 项全部通过；产出 `docs/audit/frontend-behavior.json`。脚本只使用 QA 库；创建的任务/模型/契约在结束时删除（实测结束后 123 个任务、0 个 `qa_ui_probe*` 模型、0 条契约）。
4. Rust 既有门禁：fmt / clippy（`-D warnings`）/ `cargo test --workspace --locked`；385 passed / 0 failed / 1 ignored（既有 ignored）。
5. `git diff --cached --check` exit 0。

### 5.2 未执行 / 环境限制（不得视为已验收）

| 项 | 状态与原因 |
|---|---|
| 真实 HANA / Doris 元数据 | QA 环境内 `GET /api/connections/1/schemas`、`/api/connections/3/schemas/warehouses/tables` 等实测 HTTP 500（内网数据库不可达）。因此 **P2-03 的对象分页/搜索、P2-11 的连接→schema→表级联、P2-01 的对象选择** 在真实浏览器中用 route mock（返回结构与后端一致）验证；请求路径/参数与页面行为为真实，真实数据库返回未验证。P2-01 的保存仍写入了真实 QA SQLite 并删除。 |
| 真实视图同步运行详情（P2-04） | QA 种子库没有 view 类型运行记录，且 Doris `tasks()` 不可达。用 `page.route` 注入 `kind=view` 记录与 `/api/runs/all/view/900001` 详情（字段与 `runs.rs` 的 `one_item` 对齐）验证了列表、键盘 Enter、详情字段、耗时格式与 Esc；**真实 Doris 视图任务详情未验证**。 |
| 今日运行/概览统计 | QA 种子数据为 2026-11 的历史数据、非今日；`/api/runs?limit` 为最近记录；概览“今日”为零/部分不可用（Doris 不可达）。因此“今天”实时统计未做业务数值验收。 |
| 真实数据库/Docker E2E | `scripts/e2e`（真实 MySQL/Doris/HANA、拆分 compose）未执行；与上一轮报告相同限制。CI workflow 已存在但未在 GitHub Actions 实跑。 |
| Web lint / TS 类型检查 / 前端单测 / 前端 E2E 脚本 | 仓库无这些 scripts（`web/package.json` 只有 `dev/build/preview`），未伪造；Vite 构建 + 两个 Playwright 脚本 + Rust 套件已执行。 |
| 浏览器兼容 | 仅 Edge 159（Chromium 内核）。`prefers-reduced-transparency/contrast/motion`、`forced-colors` 样式已在 CSS 中存在，但未在 Safari/Firefox 实机验证。 |
| 真实触屏/IME/读屏 | 未用真实手机触屏或屏幕阅读器；键盘/焦点/Tab 秩序列通过 Playwright 键盘与 DOM 断言覆盖；中文 IME 组合输入保留原生 textarea 未拦截，但未用真实 IME 事件自动化。 |
| 权限不足/失败分支 | Modeling 删除构建中/权限不足、DataHealth 保存失败、Jobs 慢请求乱序等代码路径已有处理，但未逐一用真实权限或慢网络模拟；已实测的失败路径：保存失败（PUT 500）、schema 加载失败+重试、空结果、Esc 取消、无原生对话框。 |
| 70 条审计 warning | 全部为 11px 微标签（pill/表头/筛选标签）提醒，非失败；没有通过提高全局字号/缩放来掩盖。 |

---

## 6. 修改文件与 Git 状态

### 6.1 基线 / 分支

- 分支：`main`；起始 HEAD：`5bceda2`（`ci: add round-4 E2E workflow`）；`origin/main`：`b5c0e51`（起始时本地领先 1 个 CI workflow 提交）。
- 本轮未使用 `reset/checkout` 覆盖用户改动；在既有前端未提交工作区上接续完成，并修复 §3 的 3 个缺陷、补齐行为测试与报告。
- 新增依赖：**无**（`web/package.json`、`web/package-lock.json`、`pnpm-lock.yaml` 未变）。
- 推送处理：当前 GitHub 令牌只有 `repo`/`gist`/`read:org`，没有 `workflow` scope；直接 `git push` 被 GitHub 拒绝（`refusing to allow an OAuth App to create or update workflow '.github/workflows/ci.yml' without 'workflow' scope`）。因此把前端提交 rebase 到 `origin/main`（`b5c0e51`）后推送成功；只含 CI workflow 的提交 `5bceda2` 原样保留在本地分支 `ci-workflow-pending`，待具备 `workflow` scope 的令牌再推送（本地 `main` 已不包含该提交；GitHub Actions 因此尚未被触发）。最终提交见交付消息 / `git log -1`；提交内包含本报告、审计 JSON 与 33 张截图。`.qa-orig.txt` 已加入 `.gitignore`，不入库；`tools/` 仍按仓库原约定忽略（审计脚本已落在受版本控制的 `scripts/`）。

### 6.2 文件清单

**修改（tracked，20 个前端文件 + 2 个配置）**

- 配置：`.gitattributes`（为 `Metrics.vue` / `Quality.vue` / `.gitignore` 的 CRLF 行尾追加 `cr-at-eol`）、`.gitignore`（忽略本地 `.qa-orig.txt`）
- 全局：`web/src/App.vue`、`web/src/router.ts`、`web/src/styles/glass.css`、`web/src/components/AppIcon.vue`、`web/src/lib/sheetDirective.ts`
- 视图：`web/src/views/{Catalog,Connections,DataApi,DataHealth,JobDesigner,Jobs,Login,Metrics,Modeling,Mv,Notify,Quality,Runs,Settings}.vue`；`web/src/components/JobDialog.vue`

**新增（前端 18 个源文件）**

- 组件：`web/src/components/{DataApiColumnDialog,DataHealthContractEditor,FeedbackHost,HistoryDetail,ModelingSqlEditor,SqlEditor}.vue`
- 任务域：`web/src/components/jobs/{JobForm.vue,JobsModal.vue,JobsRow.vue,SourceBrowser.vue,TableConfigCard.vue,modalStack.ts}`
- 库：`web/src/lib/{feedback.ts,jobs.ts,jobsApi.ts,jobsList.ts,runs.ts,version.ts}`

**新增（验证与报告）**

- `scripts/frontend_audit.mjs`（布局/材质/响应式/登录审计）、`scripts/frontend_behavior.mjs`（56 项行为回归）
- `docs/audit/frontend-audit.json`、`docs/audit/frontend-behavior.json`、`docs/audit/DATA2X_FRONTEND_REMEDIATION_REPORT.md`
- `docs/audit/frontend-screenshots/`（33 张 PNG，约 13.6 MB）

### 6.3 `git diff --stat`（`b5c0e51..HEAD`，最终提交）

```
 78 files changed, 28147 insertions(+), 5739 deletions(-)
```

（含 `docs/audit/frontend-audit.json` 4634 行、`docs/audit/frontend-behavior.json` 463 行、本报告与 33 张截图；以最终提交 `git show --stat` 为准。`ci-workflow-pending` 分支上的 `.github/workflows/ci.yml` 提交不在 `main` 的本次提交范围内。）

### 6.4 逐项状态核对（任务书 Definition of Done）

| 编号 | 名称 | 状态 | 主要证据 |
|---|---|---|---|
| P1-01 | 页面容器/滚动区域 | 已解决 | 70 路由审计：嵌套 `.view`=0、非主滚动=0 |
| P1-02 | SQL 未保存保护 | 已解决 | P1-02a–i（9 项），关闭/遮罩/Esc/切换/路由/保存失败/成功 |
| P1-03 | 登录提示一致 | 已解决 | auth 8/8 步；Login.vue 中性提示 |
| P2-01 | 任务编辑器统一 | 已解决 | P2-01a–h（含两入口真实创建） |
| P2-02 | 导航分组/小屏抽屉 | 已解决 | 审计全视口（14 链接、折叠、抽屉、Esc、焦点） |
| P2-03 | 对象完整浏览 | 已解决 | P2-03a–e（mock 元数据，真实分页参数/UI）；后端 offset 已核对 |
| P2-04 | 三类历史详情 | 已解决 | P2-04a–e（view 用 mock 数据） |
| P2-05 | 列表搜索/过滤/分页 | 已解决（含本轮修复） | P2-05a–h；修复分页切片 |
| P2-06 | 运行历史分页/筛选 | 已解决（API 限制内） | P2-06a–e；按天游标去重；缺口见 §4.2 |
| P2-07 | 模型删除可发现/可访问 | 已解决 | P2-07a–d |
| P2-08 | 统一反馈/去原生对话框 | 已解决 | 静态扫描 0；GLOBAL-2=0；DataApiColumnDialog |
| P2-09 | 键盘/语义化 | 已解决 | v-sheet/焦点/Enter/Esc 回归；skip-link；语义按钮 |
| P2-10 | 复杂页面分区 | 已解决 | P2-10a–c；DataHealth/DataApi 分区；DataApi 未单独做输入保持用例 |
| P2-11 | 契约连接/schema/table 级联 | 已解决 | P2-11a–e（含真实创建） |
| P2-12 | SQL 编辑体验 | 已解决 | P2-12a；无新依赖；修复等宽字体 token |
| P3-01 | 视觉层次/材质收敛 | 已解决 | 审计：glassyCards=0/transparentCards=0；33 截图 |
| P3-02 | 字体与可读性 | 已解决 | 7 档字号；70 条均为 11px 微标签提醒 |
| P3-03 | 版本号动态化 | 已解决 | P3-03；实测 v0.12.9 |

**结论**：18/18 项在本环境可达范围内完成并验证；未执行/受环境限制的项目已在 §5.2 明确列出，不把 mock/静态检查当作真实数据库或跨浏览器验收。
