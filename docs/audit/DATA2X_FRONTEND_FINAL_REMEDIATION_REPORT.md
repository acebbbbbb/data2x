# DATA2X 前端全量最终整改 — 最终交付报告

| 项目 | 值 |
|---|---|
| 任务书 | `DATA2X_前端全量最终整改任务书.md`（桌面，2026-12-16） |
| 基线 HEAD | `9dcf408c8973f4b61ccbd054412285ed51aebcb2`（`main`，clean；`origin/main` 同） |
| 分支 | `main`；本报告对应工作区快照 **HEAD=9dcf408 + dirty=true**（源码状态字段与 `git_diff_binary_sha256` 见 §1 与证据 JSON） |
| 交付日期 | 2026-12-16（Asia/Shanghai） |
| 工程/环境 | Windows；Node **v26.12.1**、npm **11.21.0**；Vue 3.5.x / vue-router 4.5.x / Vite 6.x / TypeScript 5.x；Playwright **1.60.0-alpha**；Microsoft Edge **159.0.4402.55**；Rust 既有套件（未改后端） |
| 新证据（不覆盖旧轮次） | `docs/audit/DATA2X_FRONTEND_FINAL_REMEDIATION_REPORT.md`（本文件）、`frontend-audit-final.json`、`frontend-behavior-final.json`、`frontend-job-safety-final.json`、`frontend-visual-metrics-final.json`、`frontend-audit-selftest.json`、`frontend-visual-review.md`、`frontend-capture-final.json`、`frontend-screenshots-final/`（75 张 = 70 路由 + 3 drawer + 2 login，另 overlays/ 18 张） |
| 历史证据（保留） | `DATA2X_FRONTEND_REMEDIATION_REPORT.md`、`frontend-audit.json`、`frontend-behavior.json`、`frontend-screenshots/` |
| 结论 | 任务书 §1.1 P1×4 与 §1.3 P2×7 全部关闭（**含新发现并修复的真实 bug**）；原 18 项全部复核无回归；`vue-tsc` / ESLint / Vite build 全绿；浏览器审计 0 failures；行为回归 **72/72**；任务编辑/目标表专项 **19/19**；HTTP/裁切自检 66/66 检查（17 场景）；视觉量测 70 路由 0 对比度失败/0 触控失败/0 硬裁切/0 横向溢出；没有部署、没有修改生产 HANA/Doris/SAP |

> 说明：任务书 §0.1 要求不自动 commit/push，但用户本轮直接指示「做完同步到GitHub」，故最终 commit/push 由 lead 按用户指示执行，SHA 见交付消息 / `git log -1`。此前本地分支 `ci-workflow-pending` 的 CI workflow 提交因令牌缺 `workflow` scope 仍未推到 GitHub（见 §12）。

---

## 1. 源码状态绑定（实测）

- 基线 `git status --short --branch`：`## main...origin/main`（clean）；`git branch --show-current` = `main`；`git rev-parse HEAD` = `9dcf408c8973f4b61ccbd054412285ed51aebcb2`；`git log -8 --oneline --decorate` 顶层 `9dcf408 feat(web): complete frontend UI/UX remediation with browser verification`。
- 最终验证在**未提交工作区**上执行：`worktree_clean=false`，`git_diff_binary_sha256`、`git_diff_sha256`、`tracked_changed_files`、`untracked_manifest_sha256`、`source_fingerprint_sha256` 均写在每份 `*-final.json` 顶层（由 `scripts/lib/audit-meta.mjs` 在测试开始/结束各采一次，`source_stable` 标识运行期间源码是否变动）。最终冻结后应 `source_stable=true`；具体值以 JSON 为准。
- **没有把旧审计数字当本轮证据**：每份 final JSON 均有新的 `generatedAt`、`command`、`exit_code`、served frontend index/assets SHA-256 与本地 `web/dist` 对比；`served_matches_local` 为 true（final）。旧 `frontend-audit.json` / `frontend-behavior.json` / `frontend-screenshots/` 保留未动。
- 全部测试只对 QA 服务（`127.0.0.1:18877`, `DATA2X_AUTH=off`，种子库 123 个任务）与临时 auth 服务（`18888`, 全新 SQLite + 临时管理员口令）执行；无生产连接。

---

## 2. 修改文件、diff、依赖

### 2.1 文件数 / diff stat

最终提交（本报告 + 本轮全部 `docs/audit/*final*` 证据 + 截图加入后）以 `git show --stat` 为准；本轮源码改动约为：

- 修改（相对 `9dcf408`）：`web/src/**` 20+ 文件、`web/package*.json`、`web/pnpm-lock.yaml`、`scripts/frontend_audit.mjs`、`scripts/frontend_behavior.mjs` 等（详见 §2.3）。
- 新增：`web/src/components/jobs/TargetTablePicker.vue`、`web/tsconfig.json`、`web/eslint.config.js`、`web/src/env.d.ts`、`scripts/lib/{audit-meta,http-audit,clip-audit}.mjs`、`scripts/frontend_audit_selftest.mjs`、`scripts/frontend_capture.mjs`、`scripts/frontend_job_safety.mjs`、`scripts/frontend_visual_metrics.mjs`、`docs/audit/*final*`、`docs/audit/frontend-visual-review.md`、`docs/audit/frontend-screenshots-final/`。
- 完整列表与最终 `git diff --stat` 将在冻结后由 `git diff --stat` / `git show --stat` 输出；本报告不预先编造数字。修改前 `git diff --stat` 为 **34 files changed, 5144 insertions(+), 779 deletions(-)**（不含 11 个 untracked 新脚本/配置/组件；加入新文件与最终证据后自然增加）。

### 2.2 新增/移除依赖（仅开发/CI，运行 bundle 0 增量）

| 包 | 版本 | 用途 |
|---|---|---|
| `vue-tsc` | 3.4.2 | `npm run typecheck`（SFC 类型检查） |
| `eslint` | 10.17.0 | `npm run lint` |
| `eslint-plugin-vue` | 10.13.0 | Vue SFC 规则（essential/strongly-recommended；`no-layout-rules` 仅裁纯排版） |
| `typescript-eslint` | 8.76.0 | TS parser/plugin（非 type-aware；类型由 vue-tsc 负责） |
| `globals` | 17.15.0 | 浏览器/Node 全局 |
| `@eslint/js` | 10.0.1 | ESLint 官方 recommended |

`package.json` 新增 scripts：`typecheck` = `vue-tsc --noEmit`；`lint` = `eslint .`；`check` = `npm run typecheck && npm run lint`；新增 `engines.node: "^20.19.0 || ^22.13.0 || >=24"`（由 eslint 10 决定；Dockerfile Node 22 需 ≥22.13）。`web/package-lock.json` 与 `web/pnpm-lock.yaml` 同步更新，`npm ci` 实测 exit 0（删 `node_modules` 重装 149 packages）；`pnpm install --lockfile-only --frozen-lockfile --ignore-scripts` 在临时副本 exit 0。运行时 `dependencies` 未变（Vue / vue-router），**运行 bundle 增量 0**；安装增量约 20.7 MB（dev-only）。

### 2.3 源码改动要点

- **任务编辑**：`JobForm.vue`、`TargetTablePicker.vue`（新）、`TableConfigCard.vue`、`SourceBrowser.vue`、`JobDesigner.vue`、`JobDialog.vue`、`lib/jobs.ts`、`lib/jobsApi.ts`。
- **质量门禁**：`web/package.json`、两个 lock、`web/tsconfig.json`、`web/eslint.config.js`、`web/src/env.d.ts`；25 个 lint error 清零（含 17 个 TS error）；修复 `lib/jobs.ts` `PillInfo.label→text`（模板读 `.text`，状态胶囊之前是空文本）、`Catalog.vue` `tags` 与后端字符串契约、`Notify.vue`/`api.ts` secret 写模型等真实类型问题。
- **审计/证据**：`scripts/frontend_audit.mjs`（HTTP/裁切/证据/截图全面升级）、`scripts/frontend_behavior.mjs`（原 56 + AUDIT 3 + DRAWER 13 = 72）、`scripts/lib/*`、`scripts/frontend_audit_selftest.mjs`（17 场景/66 检查）、`scripts/frontend_capture.mjs`（17 弹层截图）、`scripts/frontend_job_safety.mjs`（19 组 JOB-SAFE/TARGET）、`scripts/frontend_visual_metrics.mjs`（对比度/触控/标题/对齐）。
- **视觉**：`styles/glass.css`（token/z-index/对比度/触控/字号）、`App.vue`（抽屉焦点陷阱/语义/焦点落点/字体 token 使用）、`Dashboard.vue`（去 glow/空值语义/常用操作/表格横滚）、`Jobs.vue`/`Runs.vue`/`Notify.vue`/`Settings.vue`/`Modeling.vue`/`Mv.vue`/`DataHealth.vue`/`Catalog.vue`/`Lineage.vue` 等视觉与响应式修复（详见 `frontend-visual-review.md`）。
- **Settings AUTH=off**：权限分区在本地模式下显示不可用提示，不再调用必然 401 的 `/api/users`、`/api/perms/me`（这是为了让行为回归不出现 401）。
- **焦点竞态**：`lib/sheetDirective.ts` 的关闭焦点归还不抢用户新焦点；`Modeling.focusModelRow` 同样保护（P2-07a 偶发根因）。
- **未改后端**：`crates/`、数据库 schema、同步引擎、生产数据均未改。

---

## 3. 任务书 §1 复审问题逐项状态

### 3.1 P1（§1.1）— 4/4 已关闭，全部有自动化回归

| 编号 | 结论 | 实现 / 证据 |
|---|---|---|
| **P1-01 整页任务编辑器侧栏导航绕过 dirty guard** | **已修复** | `JobDesigner.vue` 注册 `onBeforeRouteLeave` + `onBeforeRouteUpdate`（仅任务会话切换时；同任务 query/hash 不拦）→ `JobForm.confirmLeave(to.fullPath)` 唯一 policy。覆盖侧栏导航、浏览器后退（`history.back`）、`router.push/replace`、`/jobs/A→/jobs/B`、new↔edit、返回列表按钮；保存成功用 2s 过期、按目标路径匹配、**消费一次即清** 的 leaveAllowance 放行，不弹二次确认、不永久放行；取消后 URL/表单/已选对象/依赖/scrollTop/焦点保持。弹框 Esc/遮罩/关闭走同一 `confirmLeave`。证据：`JOB-SAFE-01..04/06/07`、`BACK-BTN`、`DIALOG-01`、`DRAWER-11..13` 全 PASS。 |
| **P1-02 上游依赖未纳入 dirty 快照** | **已修复** | `jobSnapshot(draft, upstreamIds)` / `draftSnapshot` / `depsSnapshot`；`bodyBaseline` 与 `depsBaseline` 分开；`dirty = bodyDirty || depsDirty`；只有 `depsState=loaded` 才可能 depsDirty；baseline 只来自成功加载/成功提交。仅改 upstreamIds 也 dirty，关闭/Esc/遮罩/侧栏/后退/抽屉全部弹统一确认；取消保留勾选、滚动(180)、焦点；放弃 0 写请求；保存成功后重新打开勾选态 = 服务端。证据：`JOB-SAFE-05/06/10/11/15/17`。 |
| **P1-03 读取依赖失败后保存可能以空数组覆盖** | **已修复** | 显式 `depsState: idle→loading→loaded|error`；旧任务只有 loaded 才可编辑；GET 500 / 10s 超时 → error、控件禁用、保留原 upstreamIds、`depsBaseline=null`、持久错误 + `重试读取依赖`（`data-deps-action="retry-load"`）；迟到响应按 seq 丢弃；保存时若 `submittedDeps===null` → 主体可保存、**不 PUT 依赖**、旧依赖保持、提示“请先重试读取依赖”。合法加载后显式清空才 PUT `{"upstream":[]}`；新增/删除回读一致。证据：`JOB-SAFE-08/09/10/11`。 |
| **P1-04 保存期间输入/按钮仍可用、双提交竞态** | **已修复** | `formLocked = busy = saving||running||depsSaving` 显式传播到全部原生字段、cron 预设、启停/SLA/告警/并行度、SourceBrowser（`:disabled`）、清空/移除、TableConfigCard（`:locked`，含写入方式/目标表 picker/字段/WHERE/切片/关联/派生列/按钮）、上游 checkbox、预览/DDL/保存/保存并试跑。保存前冻结 `submittedDraftSnapshot`/`submittedPayload`/`submittedDeps`；成功只把 bodyBaseline 推进到 submitted snapshot（不是当前）；保存延迟 2.5s 实测 17 类控件全禁用；程序化并发改名后仍 dirty、不跳转、服务端=提交快照；改回提交值→clean、再改→dirty；保存 500 保留输入/dirty/错误持久；保存并试跑 POST 仅 1 次、再次保存变 PUT；run 失败提示“任务已保存，但启动运行失败”、不重复创建。证据：`JOB-SAFE-13/14/15/16`。 |

### 3.2 P2（§1.3）+ 原 18 项 UI/UX 复核

| 编号 / 原项 | 结论 | 实现 / 证据 |
|---|---|---|
| **P2-1.2 移动抽屉可访问性** | **已修复** | `App.vue`：抽屉 `role=dialog`/`aria-modal`/`aria-label=主导航抽屉`；打开时焦点进活动链接；Tab/Shift+Tab 在 `#app-rail` 内循环（含关闭按钮/组按钮/链接/底部）；Esc/遮罩关闭并把焦点还「打开导航」；背景 `.main` + `.skip-link` inert；点击导航等路由落定后关闭抽屉并把焦点交给新页可见标题（`.page-title/.hero-title/.dh-title`）或 `main.view`；窄↔桌面切换清理 drawer/scrim/inert 并迁移焦点；抽屉 dirty 任务导航走 JobForm 统一确认，不绕过保护。证据：`DRAWER-01..13` 全 PASS。 |
| **P2-1.3 目标 Doris 表 picker（>1000/2500 可搜可选）** | **已修复** | 旧 `api.conns.tables(conn, db, '', 1000)` + datalist 已删除；新建 `TargetTablePicker.vue`（create/existing 双模式，服务端 `q&limit=40&offset` 分页/搜索/加载更多/总数/空态/错误重试/键盘 combobox）；当前值存在性另发 `q=精确表名&limit=50` 最多 4 页核对（不受首屏 40 限制）；切换连接/库 old requests 作废、清 results/search/page 但**保留 target_table 与字段映射**；接口失败显示错误+重试且全程保留配置；`create` 同名存在给出提示，`existing` 缺失给出“可能已删除/无法确认”；精确第 1800 张 `T_1800`、2500 张分页（40→80→120 无重）、切连接 999、500 重试均 PASS；`locked` 时全禁用。证据：`JOB-SAFE TARGET-*` 与 `frontend-job-safety-final.json`。 |
| **P2-1.4 HTTP 500/404 漏检与审计误报** | **已修复** | 删除 `consoleErrors.filter(/401|Failed to load resource/)` 式吞错；新增 `scripts/lib/http-audit.mjs`：`response`（method/path/status/query/body 摘要/route/group）+ `requestfailed`（区分 abort/navigation-unload 与真实失败）+ console + pageerror；5xx/4xx 默认全部失败；白名单按 method+path+query+status+bodyIncludes 精确匹配，带 reason/kind/expected_hits；只有显式 `--qa-allow-unreachable-doris` 才启用 QA Doris 白名单；console error 仅当能关联到白名单响应/已失败 HTTP 才不重复计，否则失败。证据：audit-final HTTP 明细见 §6；`frontend-audit-selftest.json` 17 场景全过（普通 API 500 必 fail、仅 AUTH=off `GET /api/auth/me` 401 可过、其它 401 fail、API 404、真实 requestfailed、显式 abort 不误报、console 独立）。 |
| **P2-1.5 证据不可信 / 无源码绑定** | **已修复** | `scripts/lib/audit-meta.mjs`：`git_head`、`git_branch`、`worktree_clean`、`git diff --binary HEAD` SHA-256、`git_diff_sha256`、`tracked_changed_files`、`untracked_files`+`untracked_manifest_sha256`、`source_fingerprint_sha256`（start/end，`source_stable`）、Node/npm/Playwright/OS/时区/locale、视口/语言/色彩/DPR、served frontend index/assets SHA-256 与本地 `web/dist` 对比、`command`（`--pass` 等脱敏）、`generatedAt`、`exit_code`、总数/通过/失败、HTTP 4xx/5xx 明细、白名单命中、requestfailed、pageerror。audit-final/behavior-final/job-safety-final 都带对应字段；selftest 也写入源码状态。 |
| **P2-1.6 裁切审计误报/漏报** | **已修复** | `scripts/lib/clip-audit.mjs`：`textClip`（Range.getClientRects × clip 链，区分 `ellipsisWithFullValue`/`ellipsisNoFullValue`/`hardClip`）、`boxOverflow`、`tableHScroll`、`decorativeOverflow` 等；`.stat .glow` 移除（审计 `decorativeOverflow=0`）；`.rail-scroll` 可滚动内容不算硬裁切；`.sr-only` 不算 boxOverflow；KPI small-v 加 title（`ellipsisNoFullValue=0`）。fixture 自检覆盖 KPI glow 不误报、真硬裁切必检、ellipsis 有/无 title 两类、表格横滚允许。证据：audit-final 裁切字段 + selftest。 |
| **P2-1.7 TypeScript / ESLint / 构建门禁** | **已修复** | 见 §2.2 / §9：`vue-tsc --noEmit` exit 0（基线 17 errors/8 files→0）；`eslint .` exit 0（基线 25 errors/148 warnings→0 errors/148 历史 `no-explicit-any` warnings，按约定降 warn 并在报告列出）；`npm run check` exit 0；`npm ci` + Vite build exit 0。不大量新增 any/ignore/eslint-disable（未用 `@ts-ignore`/`eslint-disable`）。 |
| 原 P1-01 页面容器重复/滚动冲突 | 复核通过 | 70 路由：嵌套 `.view`=0、非主纵向滚动=0、外溢=0；final audit 通过；`main.view` 在 390 各路由 `scrollWidth==clientWidth`（本轮修复 4 页横滚）。 |
| 原 P1-02 SQL 未保存保护 | 复核通过 | 原 `P1-02a–i` 行为回归保留并 9/9 PASS（关闭/遮罩/Esc/切模型/路由/保存失败/成功/干净关闭）。 |
| 原 P1-03 登录页口令提示 | 复核通过 | auth 8 步全过（提示无默认口令、错口令、登录、刷新、退出、拦截）；无默认口令泄露。 |
| 原 P2-01 统一任务编辑器 | 复核通过 + 修复 | JobForm 单一事实来源；P2-01a–h 保留并通过（含整页与弹框真实创建）；此时保存已加锁/提交快照/路由守卫。 |
| 原 P2-02 导航信息架构 | 复核通过 | 审计 5 视口 14 导航、折叠 76px、抽屉；DRAWER-01..13。 |
| 原 P2-03 对象选择器 | 复核通过 | `P2-03a–e` 仍通过；新增全局 metadata mock 避免真实 HANA 500 噪声；`SourceBrowser` 首屏加载修复保留。 |
| 原 P2-04 三类运行历史详情 | 复核通过 | `P2-04a–e` 仍通过（view 用同形状 mock）；裁切/对比度无回归。 |
| 原 P2-05 列表搜索/过滤/分页 | 复核通过 | `P2-05a–h` 仍通过；分页切片修复保留；`PillInfo.text` 修复后状态胶囊不再为空。 |
| 原 P2-06 运行历史分页/筛选 | 复核通过 | `P2-06a–e` 仍通过；API 限制照旧明示；旧证据保留。 |
| 原 P2-07 模型删除可发现 | 复核通过 + 竞态修复 | `P2-07a–d` 通过；P2-07a 偶发焦点回跳根因已修（`sheetDirective`/`focusModelRow` 不抢焦点）。 |
| 原 P2-08 统一反馈 | 复核通过 | 原生 alert/confirm/prompt 静态 0；行为原生对话框 0；`AUDIT-CONSOLE-1`；`FeedbackHost` token 化；Settings AUTH=off 不再制造 401。 |
| 原 P2-09 键盘/语义化 | 复核通过 + 增强 | `DRAWER-01..13`、focus trap、焦点归还、heading 落点、菜单/历史/弹框 Esc、方向键 Tab；skip-link inert；v-sheet。 |
| 原 P2-10 复杂页面分区 | 复核通过 | Settings/DataHealth/DataApi 分区；`P2-10a–c` 通过；AUTH=off 权限页签有真实不可用说明。 |
| 原 P2-11 契约级联 | 复核通过 | `P2-11a–e` 仍通过（含真实创建+清理）。 |
| 原 P2-12 SQL 编辑 | 复核通过 | `P2-12a` 通过；等宽字体 token 修复；find/行号/Tab 保留。 |
| 原 P3-01 视觉层次/材质 | 复核 + 精修 | 审计材质 0 违规；对比度 0；glow 减少；token 真实化；截图 new。 |
| 原 P3-02 字体 | 复核 + 精修 | 7 档字号；表头 11→12、去 uppercase/放大字距；11px 仅微元；70 条 meta warnings 保留记录。 |
| 原 P3-03 版本动态化 | 复核通过 | 版本仍来自 `/api/health`；无改动需求。 |

### 3.3 P3（视觉精修）

任务书 §3 的视觉精修全部体现在 `styles/glass.css` 与 `frontend-visual-review.md`：真实 token（颜色/圆角/间距/z-index/状态）、两套材质、对比度修正、发光收敛、空值语义、标题层级、触控、抽屉/弹层焦点；逐页改动见视觉复核文件 §2；未解决项见 §5（无图像输入、仅浅色主题、桌面紧凑按钮、mock 元数据）。

---

## 4. 任务表单状态机 / dirty / 路由守卫 / 依赖保存设计

### 4.1 Dirty 快照

- 可持久化字段 = `draft` 全字段（name/连接/schema/target_db/cron/enabled/parallelism/SLA/alert/notify/verify_rows/truncate_before + tables 的 source_schema/source_table/target_table/columns/all_columns/create_table/where/load_mode/slice/delete_before/link_*/extra_cols）+ `upstreamIds`；**`sourceSchema` 只是 UI 定位，不入快照**；行数、字段候选、exist 等只读缓存不入快照。
- `bodyBaseline`（draft JSON string）与 `depsBaseline: number[]|null` 分开；`bodyDirty = draftSnapshot(draft) !== bodyBaseline`；`depsDirty = depsState==='loaded' && depsBaseline!==null && !sameIdSet(upstreamIds,depsBaseline)`；`isDirty = bodyDirty || depsDirty`。
- baseline 只在 `init()` 成功加载或 `save()` 成功提交时推进：保存前冻结 `submittedDraftSnapshot`/`submittedPayload`/`submittedDeps`；主体成功后 `bodyBaseline = submittedDraftSnapshot`；依赖 PUT 成功后 `depsBaseline = submittedDeps`。保存后再检查 `stillDirty`；若等待期间有新改动 → 不跳转、不关弹框、保持 dirty 并显示 `[data-residual-notice]`。
- 描述文案区分“仅主体 / 仅依赖 / 主体+依赖”；弹框/整页/侧栏/浏览器后退/抽屉统一 `confirmLeave`。

### 4.2 依赖状态机

```
idle --（旧任务 init）--> loading --(GET 成功, 含 []）--> loaded
                               \--(GET 失败 / 10s 超时)--> error
新建/复制：直接 loaded + []；重试读取：error -> loading -> loaded|error
```

- 仅 `loaded`：可编辑 checkbox、可把 `upstreamIds` 作为提交依赖；`error`：保留原 upstreamIds（不改成 []）、基线 null、checkbox 禁用、显示持久错误 + `重试读取依赖`；`loading`：禁用，不把数组当 pending 依据。
- `depsSeq`/Abort：超时或切任务后迟到响应丢弃。
- 保存：`submittedDeps = depsState==='loaded' ? normalizeIds(upstreamIds) : null`；`depsChanged = submittedDeps && depsBaseline && !sameIdSet(...)`。仅 `depsChanged` 才 PUT；`submittedDeps===null` → 主体保存但 skip 依赖、持久 `saveNotice`；`depsBaseline` 不变，下次再保存/重试才提交。
- 依赖 PUT 失败：`depsSaveErr` 持久 + 顶部 `saveNotice`，主体 baseline 已推进、deps 仍 dirty；提供 `[data-deps-action="retry-save"]`（“重试保存依赖”）只 PUT 依赖、不重存主体；成功后 `depsBaseline=submittedDeps`，dirty 清除；`JobDialog` 在分项未全部成功时不关闭/不向列表发 `saved`。
- 显式清空：用户全部取消勾选，保存 PUT `{"upstream":[]}`；迁移/回读：新增 C→[B,C]、删 B→[C]；重开与服务端一致。
- 保存顺序：校验 → 冻结提交 → `saving=true`(formLocked) → 主体 POST/PUT（`effectiveJobId = props.job?.id ?? savedJobId`；新建后再次保存自动 PUT，不重复 POST）→ bodyBaseline=提交快照 → 按需 deps PUT → 按需 run → `stillDirty` 检查 + `meta{ok,bodySaved,depsSaveOk,depsSkipped,runOk}` → emit saved → 仅 ok 才：整页一次性放行 + `router.push('/jobs'|'/runs')`，弹框关闭；`runOk=false` 留在页面显示“任务已保存，但启动运行失败”；`saveErr` 500 保留输入、不跳转。

### 4.3 路由守卫

- `JobDesigner.vue`：
  - `onBeforeRouteLeave(async to => formRef.value ? formRef.value.confirmLeave(to.fullPath) : true)`
  - `onBeforeRouteUpdate(async (to,from) => taskKeyOf(to) === taskKeyOf(from) ? true : formRef.value.confirmLeave(to.fullPath))`
- `JobForm.confirmLeave(targetPath?)`：先消费 `leaveAllowance`（`{path, at}`，目标匹配 + 2s 过期，消费一次清）；`busy` 时拒绝并 toast；`!dirty` 直接 true；`leavePromptOpen` 防并发/抢弹框；否则 `confirmDialog`（按 dirty 类型文案）→ 取消：`nextTick` 恢复 `prevFocus`（`preventScroll:true`），URL/表单/对象/滚动不动；确认：返回 true。
- `armOneShotLeave(target)` 只由保存成功跳转 / `requestClose` 确认后发起；`router.push` finally 在未消费或失败时清除，不会永久 allow；`requestClose → emit close → backToList router.push` 的二次确认由一次性放行解决；`/jobs/A→/jobs/B` 与 new↔edit 经 `onBeforeRouteUpdate`；`beforeunload` 在 `mode==='page' && isDirty && !allowance` 时 `preventDefault`。
- 弹框模式：`JobDialog.requestClose → JobForm.requestClose → confirmLeave`；`JobDesigner` 不负责弹框。未写全局 `App.vue` RouterLink 拦截。

### 4.4 目标表 picker / API 契约

- 后端核对：`crates/data2x-server/src/api/meta.rs` 的 `tables`/`objects` 支持 `q`（包含匹配）、`limit`（1..1000，默认 200）、`offset≥0`，返回 `{total, items}`；`lib/jobsApi.ts` 的 `tablesPaged` 走真实 `GET /api/connections/{id}/schemas/{db}/tables?q&limit=40&offset`。**前端不再 `limit=1000`、不再从首屏数组判断存在性、清空 target_table**。
- `TargetTablePicker.vue`：`mode=create|existing`；`input.tt-input role=combobox` + `listbox/option` + `aria-activedescendant`；create 模式可自由输入，focus/输入显示已有表真实建议（200ms 防抖服务端过滤），可选中；existing 模式输入即搜索、加载更多（offset=已加载数、名称去重）、`[data-tt-selected]` 显示当前值；精确存在性单独 `q=目标表名&limit=50` 逐页（≤4 页）核对并回 `found/missing/unknown`；`create+found`→同名提示；`existing+missing`→“可能已删除/无法确认”，**不清空值/映射**；切连接/切库 → 清 items/搜索/页码、seq 作废旧请求、重发第一页、但保留 modelValue 与 columns；接口失败 → 保留配置 + 错误 + 重试；`locked` 关下拉/禁用全部；Esc 关闭下拉时作为 modalStack 顶层不关外层弹层。
- 证据：`TARGET-01/02/08/09/10`、`TARGET-03/04/05/06/07`（2500 张首屏 40；T_1800；精确同名；加载更多 40→80→120 无重；无结果；切库+旧慢响应不覆盖；500 重试保留配置）。

---

## 5. 自动化审计口径

### 5.1 HTTP 响应审计

- 监听 `page.on('response')`、`page.on('requestfailed')`、`page.on('console')`、`page.on('pageerror')`，按 route/group 关联。
- 默认失败：任何 5xx、任何 4xx（包括 401/403/404/409/422/429）、任何真实 requestfailed（非显式 abort / 非导航卸载）、任何未关联到白名单响应/已失败 HTTP 的 console.error、任何 pageerror。
- 精确白名单（`scripts/lib/http-audit.mjs`，每条含 id/kind/method/path/query/status/bodyIncludes/reason/expected_hits）：
  - `auth-off-me-401`：仅 QA `--auth-mode=off` 下 `GET /api/auth/me` 401（空 query，body 含登录提示）；其它 401 一律失败。
  - `qa-doris-mv-list` / `qa-doris-mv-base`：仅显式 `--qa-allow-unreachable-doris` 时，精确匹配 QA HANA/Doris 不可达时真实返回 500 的 `GET /api/mv?db=SAPDATA`（body 含 SSL 文案）与 `GET /api/mv/base`（同）；**默认不启用**。
  - auth-flow 四步（仅在 `--auth-base` 登录流程的 **unauth 阶段**）：未登录时 `GET /api/auth/me`、`POST /api/auth/login` 错口令、`GET /api/overview`、`POST /api/diag/jank` 的 401（精确 method/path/status/body + phase=unauth）；authed 阶段任何 401 仍 fail。
  - behavior fixtures：`GET /api/connections/1/schemas` 500（模拟 schema 失败）与 `PUT /api/modeling/models/qa_ui_probe` 500（模拟保存失败），带 expected_hits=1；缺/多命中都会 fail。
- 结果均输出：`http.responses`（逐条 method/path/status/query 摘要/route/group/allowlisted/mocked+pattern）、`http.failed_responses`、`http.requestfailed.{failed,canceled}`、`http.allowlist_hits`、`http.totals`（responses/4xx/5xx/allowlisted/mocked/failed/console_total/unexpected/correlated）；JSON 不保存口令（argv 脱敏 `--pass=***`）。
- **QA 真实 5xx**（仅 `--qa-allow-unreachable-doris`）：`GET /api/mv?db=SAPDATA` ×5、`GET /api/mv/base` ×5（共 10）；另有 auth-flow 4 条 401；全部在白名单明细里。**其它情况 5xx 一定 fail**。
- 自检：`scripts/frontend_audit_selftest.mjs` 真实 Playwright + 本地 fixture：17 场景 / 66 检查全过（普通 API 500 fail、仅 auth/me 401 可过、其它 401 fail、API 404、真实 requestfailed、显式 abort 不误报、console 独立、白名单 expected_hits 校验等）。

### 5.2 裁切审计分类

`clip-audit.mjs` 输出 `hardClip` / `ellipsisNoFullValue` / `ellipsisWithFullValue` / `boxOverflow` / `tableHScroll` / `decorativeOverflow` / `hScrollOther`，按 Range 矩形与 clip 链判断；`.rail-scroll` 正常滚动、`.sr-only`、`.stat .glow` 等不误报；真实 `overflow:hidden` 裁字、ellipsis 无 title/aria/详情入口 fail；允许表格局部横滚；`ellipsisWithFullValue` 记 warning。Fixture 自检覆盖 KPI glow、窄标题硬裁切、ellipsis 有/无 title、表格横滚。最终 audit 的裁切统计见 §6。

---

## 6. 验证结果（最终实际命令 / 退出码 / 统计）

> 最终数字以 `docs/audit/frontend-audit-final.json`、`frontend-behavior-final.json`、`frontend-job-safety-final.json`、`frontend-visual-metrics-final.json`、`frontend-audit-selftest.json` 为准。以下为冻结后最终运行结果。

### 6.1 工程门禁

| 命令（`web/`） | 结果 |
|---|---|
| `npm ci --no-audit --no-fund`（清 `node_modules` 重装） | exit 0，149 packages；之后 `npm run build` / `check` 成功 |
| `npm run typecheck`（`vue-tsc --noEmit`） | **exit 0，0 errors**（基线 17 errors / 8 files） |
| `npm run lint`（`eslint .`） | **exit 0，0 errors / 148 warnings**（基线 25 errors / 148 warnings；warnings 全部为历史 `@typescript-eslint/no-explicit-any`，按约定 warn，不阻断；无 `eslint-disable`/`@ts-ignore`） |
| `npm run check` | exit 0（typecheck + lint，约 2–3 分钟视负载） |
| `npm run build`（最终） | exit 0（Vite 6；最终 dist 见证据 JSON `served_frontend`） |

### 6.2 浏览器审计（`frontend-audit-final.json`）

`node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 --auth-base=http://127.0.0.1:18888 --user=admin --pass=*** --qa-allow-unreachable-doris --out=docs/audit/frontend-screenshots-final --json=docs/audit/frontend-audit-final.json`

- 命令：`node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 --auth-base=<临时18888> --user=admin --pass=*** --qa-allow-unreachable-doris --out=docs/audit/frontend-screenshots-final --json=docs/audit/frontend-audit-final.json`
- **exit 0**；`total=735 / passed=735 / failed=0`；5 视口；70 路由检查；8 个 auth 步骤；**75 张截图**（70 路由 + 3 drawer-open + 2 login）；75 warnings（70 条 `<12px` 微标签 + 5 条 `ellipsisWithFullValue` 合并记录）。
- HTTP：`responses=1061`（ok 971、4xx 80、5xx 10）；`allowlisted=90`（auth-off-me 401 ×75、qa-doris-mv-list 500 ×5、qa-doris-mv-base 500 ×5、auth-flow 401 ×5）；`failed_responses=0`；`requestfailed_total=0`（failed 0 / canceled 0）；`console_errors_total=90` 全部关联白名单、`unexpected=0`；`page_errors=0`；`mocked_responses=0`。
- QA 真实 5xx 仅限 `GET /api/mv?db=SAPDATA`×5 与 `GET /api/mv/base`×5（HANA/Doris 不可达，SSL 文案），仅 `--qa-allow-unreachable-doris` 下按 method/path/status/body 精确放行；不传该 flag 时 selftest 证明同类 500 全部 fail。auth-flow 在 unauth 阶段的 401 共 5 次（me ×2、login 错口令 ×1、overview ×2；diag 本次未触发）；authed 阶段 401 仍 fail。无其它 allowlist 命中。
- auth 登录流程 8 步全过（无默认口令提示、错口令提示、登录、刷新仍登录、退出、未登录拦截）；无口令写入 JSON（argv 脱敏 `--pass=***`）。
- 裁切：`hardClip=0`、`ellipsisNoFullValue=0`、`boxOverflow=0`、`hScrollOther=0`、`decorativeOverflow=0`、`tableHScroll=7`（表格局部横滚允许）、`ellipsisWithFullValue=10`（Runs 的 `.small.muted.ell`，均有 `title`，合并为 5 条 warning）。`textClip` 仅这 10 个已带完整值的 ellipsis。
- 4 页横滚修复后复测：390 的 `/` `/modeling` `/notify` `/settings` 与 768 `/settings` 的 `main.view.scrollWidth==clientWidth`；`hScrollOther=0`。70 路由布局/材质/滚动容器/顶栏对齐/可访问性断言全部通过。
- 证据稳定：`source_stable=true`、`served_stable=true`、`served_matches_local=true`（index + assets manifest 全同）；`worktree_clean=false`（待提交）、`git_head=9dcf408c8973f4b61ccbd054412285ed51aebcb2`、`source_fingerprint_sha256=8913072f19ffd9293bb9803be6c2842f2d273ebabb83bcff2b86e7ea967f232b`、`git_diff_binary_sha256=066b390b061ce92cd6fa6fdec998d0795d78e32128c634ea5cc307a03ee849bd`。
- 7 条 auth-flow fixture 规则仅在 auth 登录流程使用；`qa-doris-mv-list`/`base` 仅在显式 flag 下启用；`auth-off-me` 仅 `AUTH=off` 空 query GET `/api/auth/me` 401。

### 6.3 行为回归（`frontend-behavior-final.json`）

`node scripts/frontend_behavior.mjs --base=http://127.0.0.1:18877 --qa-allow-unreachable-doris=1 --json=docs/audit/frontend-behavior-final.json`

- **exit 0**；`total=72 / passed=72 / failed=0`（legacy 69/69 = 原 56 项 + DRAWER 13 项；audit 检查 3/3：AUDIT-HTTP-1/2、AUDIT-CONSOLE-1）。
- HTTP：`requests=425 / responses=419`（ok 397、4xx 18、5xx 4）；`allowlisted=22`（auth-off-me 401 ×18、qa-doris-mv-base 500 ×2、fixture schema 500 ×1、fixture modeling-save 500 ×1）；`failed_responses=0`；`requestfailed_total=6` 全为 navigation-unload cancel（failed 0）；`console_errors_total=22` 全部关联白名单、`unexpected=0`；`page_errors=0`；`mocked_responses=43`（用同形状 route mock 的 HANA/Doris 元数据与 view 历史，均如实标 `mocked=true`，不计为真实成功）。
- 原 **56 项全部保留并通过**（P3-03、P2-01a–h、P2-03a–e、P2-04a–e、P2-05a–h、P2-06a–e、P2-10a–c、P2-11a–e、P2-12a、P1-02a–i、P2-07a–d、P2-01g/h 等；含真实创建 + 清理）；新增 DRAWER-01..13 全过（dialog 语义/焦点进入/Tab trap/Esc/遮罩/导航落点/断点切换/dirty 任务统一确认/取消保留/放弃跳转）；P2-07a 焦点竞态修复后通过。
- 唯一 warning 是“`qa-doris-mv-list` 白名单规则本次未命中”（该接口行为流程未访问，规则记录在案；无害）。
- `source_stable=true`、`served_stable=true`、`served_matches_local=true`、`worktree_clean=false`、`git_head=9dcf408…`；结束 QA 无临时任务残留。

### 6.4 任务编辑可靠性 + 目标表专项（`frontend-job-safety-final.json`）

`node scripts/frontend_job_safety.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-job-safety-final.json`

- **exit 0**；`total=19 / passed=19 / failed=0`；`audit_schema=data2x.frontend-job-safety/v1`；19 组结果 ID：`JOB-SAFE-01`、`02`、`03`、`04`、`05/06`、`08`、`09`、`10`、`11`、`12`、`13/15`、`14`、`18`、`15/17`、`16`、`BACK-BTN`、`DIALOG-01`、`TARGET-01/02/08/09/10`、`TARGET-03/04/05/06/07`。
- 覆盖与实测要点（全部在最终 build 上）：侧栏/浏览器后退/router.push·replace/A→B/new↔edit/返回按钮仅弹一次确认 + 非永久放行；仅 upstreamIds dirty；取消保留勾选/scrollTop=180/焦点、放弃 0 写请求；依赖 GET 500 与 10s 超时（迟到响应忽略）→ error/禁用/重试、主体保存但依赖 PUT 0 次且旧依赖保持；显式清空才 PUT `[]`；单项增删回读 `[B,C]→[C]`；依赖 PUT 失败 → 双提示 + 持久错误 + 重试保存依赖（只 PUT 依赖、不重存主体）；PUT 延迟 2.5s 时 17 类控件全禁 + 并发改名仍 dirty + 服务端=提交快照；保存 500 输入/dirty 保留；保存成功 baseline；创建并试跑 run 500 → “任务已保存，但启动运行失败”、留在 `/jobs/new`、POST 仅 1 次、再保存变 PUT；beforeunload clean=false/dirty=true；弹框 Esc/遮罩同一确认；TARGET 首屏 40/2500、`T_1800` 第 1800 张精确命中、existing 搜索选中、切连接 999 保留配置并 missing、加载更多 40→80→120 无重、切库清搜索+旧慢响应不覆盖、500 重试保留配置。
- 清理：`leftoverIds=[]`、`pageErrors=[]`、`nativeDialogs=[]`、`browserDialogs` 仅 2 条 `beforeunload`；`source_stable=true`、`worktree_clean=false`、`git_head=9dcf408…`。
- 元数据：`sourceReportFields`（git_head/branch/worktree_clean/diff binary SHA/untracked manifest/source指纹/source_stable）、`command`、`environment`（Node/npm/Playwright 版本、OS、Edge 版本）、`exit_code`、`passed/failed/total`。

### 6.5 审计/裁切自检（`frontend-audit-selftest.json`）

- **exit 0**；`total=66 / passed=66 / failed=0`；`scenario_total=17 / scenario_passed=17`；`source_stable=true`。覆盖：普通 API 500 必 fail；仅 AUTH=off `GET /api/auth/me` 401 可过，其它 401 fail；API 404；真实 requestfailed；显式 abort 不误报；console 独立；`qa-doris` 白名单 flag-off 时同样 500 全 fail；flag-on 精确放行；`expected_hits` 不符即 fail；pageerror 独立；裁切 fixture 11 检查（glow 装饰溢出不误报、硬裁切、ellipsis 有/无完整值、boxOverflow、tableHScroll）；干净页 HTTP 通过、exitCode=0。

### 6.6 视觉量测（`frontend-visual-metrics-final.json`）

`node scripts/frontend_visual_metrics.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-visual-metrics-final.json`

- **70/70 路由检查**（14 路由 × 5 视口）；`contrast bad=0`；`touch bad（≤1024）=0`；`h1 missing=0`、`h1 duplicate=0`；`align mismatch=0`；`overflow=0`；`touchBadMobile=[]`。
- 桌面（1440/1280）`desktopCompactControls=192`（28–30px 行内/工具按钮，informational；非触控视口不计失败）。
- 说明：脚本对 74 个旧对比度失败（白字 `.btn-primary` 2.61:1）已清 0；主按钮渐变修复后 5.09–6.63:1，hover ≥4.63:1；触控修复后 1024/768/390 三档 0 不达标。

### 6.7 截图

- `docs/audit/frontend-screenshots-final/`：**75 张** = 14 路由 × 5 视口 **70 张**（`<viewport>-<route>.png`）+ 3 张 `drawer-open`（1024/768/390）+ 2 张 `login`（1440×900、390×844）；另 `overlays/` 下关键弹层 **18 张**（9 类 × 1440×900 + 390×844：job-modal-new、job-modal-edit、target-table-picker、run-detail、history-detail、sql-editor、modeling-delete-menu、confirm-model-delete、datahealth-contract-editor；`frontend-capture-final.json` 18/18 passed、cleanup_errors=0、临时模型 `qa_capture_probe` 已清空）。
- 逐页复核记录见 `frontend-visual-review.md`（说明：当前模型不支持图像输入，未伪报人工看图；以 DOM/几何/对比度/裁切/触控量测替代，截图存盘供人工复核）。

---

## 7. 逐项验收中“已满足但未改动”的项

- 原 18 项中本轮未发现回归的项（见 §3.2）：P2-02 导航信息架构、P2-04 三类运行历史详情、P2-06 运行历史分页、P2-11 数据契约级联、P2-12 SQL 编辑器基础、P3-03 版本动态化 —— 均经行为/审计回归复核通过，仅按新要求补自动化或视觉 token，不重复重写。
- 未删除任何页面/入口/字段；没有通过降低安全校验或吞异常通过。

---

## 8. 无障碍与键盘验收

- 自动：`frontend_audit`（语义/aria/抽屉/焦点/对比度/材质/裁切）、`frontend_behavior`（DRAWER 13 项、P1-02 9 项、P2-07 4 项、菜单/历史/弹框/键盘 Enter/Esc/Tab）、视觉对比度 70 路由 0 失败；selftest 的 fixture 覆盖关闭行为。
- 手动（键盘自动化）：390/768 抽屉打开焦点进入、48/40 次 Tab/Shift+Tab 不逃逸、Esc/遮罩回菜单按钮、点导航焦点落新页标题/main、断点切换焦点迁移、dirty 抽屉导航弹统一确认→取消保留/放弃跳转；设置 Tab 方向键；任务弹框/模型编辑器/运行详情 Esc；模型「更多」菜单 Enter/Esc；目标表 picker ↑↓/Enter/Esc（JobForm 自测与 capture）。
- 未做：真实屏幕阅读器（NVDA/VoiceOver）、真实中文 IME、真实手机触屏（仅 Playwright 模拟视口/键盘/点击）。见 §12。

---

## 9. API 缺口清单（与上一轮相同结论 + 本轮核对）

1. **`GET /api/jobs` 无服务端搜索/过滤/排序/分页**：当前返回全部数组。前端在已加载全量（123 任务）上做客户端筛选/排序/分页并同步 URL query；输入 240ms 防抖，无逐字请求。建议：`GET /api/jobs?q&status&source_id&mode&sort&page&page_size` → `{items,total,page,page_size}`；百级任务可用，千级需后端。
2. **`GET /api/runs/all` 只有 `from/to/kind/limit`**（limit 1–1000、天粒度、无 offset/cursor/total/status/q；`kind=all` 不含 chain）：前端按天回退（每类每批 100、单日单类上限 1000）并去重，状态/关键字仅筛已加载；界面明确标注；建议游标/总数/状态/关键字。**单日单类 >1000 翻不到**。
3. **`GET /api/runs?limit`** 只有 limit（≤500），运行记录卡只显示最近 100，更早看“同步历史”；建议分页/日期/状态/总数。
4. **Doris 视图数据源不可达无法区分“无记录/不可用”**：`/api/mv`、`/api/runs/all?kind=view` 在 Doris 不可达时 500/空；前端概览显示“暂不可用”，历史详情无法判定。建议后端返回 `source_status: ok|degraded`。QA 实测 `GET /api/mv?db=SAPDATA`、`GET /api/mv/base` 500（SSL 文案），已在 `--qa-allow-unreachable-doris` 下精确白名单并审计可见。
5. **`api.ts` 旧封装未暴露 `offset`（非后端缺口）**：`lib/jobsApi.ts` 直接调用已有 `q/limit/offset` 端点（meta.rs 确认支持）；后续可合并进 api.ts。
6. 运行详情 `/api/runs/all/{kind}/{id}` 已支持 table/view/chain；`/api/health.version` 可用；连接/schema/表/对象接口已有；数据契约创建/删除已有 → 无缺口。

---

## 10. 未解决项 / 环境限制 / 风险

| 项 | 状态 / 证据 |
|---|---|
| 真实 HANA/Doris 元数据 | QA 环境连接 1/6（HANA）空密码、3（Doris）SSL 拒绝；对象/metadata/视图记录用 Playwright route mock（与后端同形状）；真实 HANA/Doris 未验证。`GET /api/mv*` 500 为 QA 真实响应（白名单）。任务/模型/契约的写操作仍真实写 QA SQLite 并在 finally 清理（任务回到 123、模型 0、契约 0）。 |
| 真实 view 运行记录 | QA 种子无 view 运行记录；用 `page.route` 注入 `kind=view` + `/api/runs/all/view/900001`（对齐 runs.rs）验证 UI；真实 Doris 任务详情未验证。 |
| 今日统计 | 种子数据为 2026-11 历史；今日概览为 0/服务不可用，未做业务数值验收。 |
| 真实 Docker/Compose E2E、GitHub Actions | 未执行（`scripts/e2e` 需真实数据库/Docker）；CI workflow 提交仍在本地 `ci-workflow-pending`（令牌缺 workflow scope；见 §12）。 |
| 图像主观复核 | 模型无图像输入 → 自动量测+截图存盘；未伪报人工看图（详见 `frontend-visual-review.md` §0）。 |
| 浏览器 | 仅 Edge 159/Chromium；Safari/Firefox 未实机；仅浅色主题；真实读屏/IME/触屏未做。 |
| 弹框模式 | 名称 dirty 的 Esc/遮罩/取消/放弃；弹框内依赖 PUT 失败/重试与 `retrySaveDeps` 共用代码但未单独 E2E；弹框部分成功时不自动关闭，列表页不立刻刷新（取舍）。 |
| 目标表 picker | 真实表 2500 为 mock；真实表删除等价“切连接 missing”未单独；每 TableConfigCard 独立 picker（挂载/切库各 1 首页 + 1 精确检查，无跨卡片缓存）；picker 在 1440/390 有截图，其他视口有审计。 |
| 保存并试跑成功 | 失败路径（run 500）已 E2E；成功后跳 `/runs` 未单独 E2E（普通保存成功跳 `/jobs` 已测）。 |
| 其他 | 原生 beforeunload 浏览器弹框仅以 defaultPrevented 验证；router.push 用例通过 Vue router 实例触发（与侧栏/链接同为 SPA 守卫路径）。lint 148 warnings 为历史 any（不阻断）。 |

**没做的事**：未部署、未发布、未连接/改动生产 HANA/Doris/SAP、未改后端业务语义/数据库结构；未删除功能/隐藏入口/造假分页/吞异常。

---

## 11. 完成定义核对（DoD）

| DoD | 结果 |
|---|---|
| 第 1 章复审发现逐项关闭（P1-01..04） | 通过：JOB-SAFE 19/19、DRAWER、代码与证据见 §3.1 |
| 原 18 项复核无回归 | 通过：原 56 项保留并全过（+ audit/drawer 新用例 72/72） |
| 全页视觉精修 + 5 视口截图复核 | 自动量测 70/70、0 对比度失败、0 触控(≤1024)失败、0 硬裁切/0 溢出；75 张截图 + overlays 18 张；**主观/图像人工复核未做**（模型无图像输入，已声明） |
| 抽屉/弹窗/popover/SQL 查找/嵌套确认 焦点键盘 | 通过：DRAWER-01..13、P1-02、P2-07、P2-04b、P2-12a、JOB-SAFE/Dialog |
| 目标 Doris 表 >1000/2500 可搜可选 | 通过：TARGET-*（2500 mock；第 1800 精确定位；切库/失败/旧响应） |
| HTTP 500/404/requestfailed 不被吞；白名单精确 | 通过：audit-final HTTP 0 failed（仅精确白名单命中）；selftest 17 场景 |
| 自动化报告带源码版本/dirty/diff hash/环境/原始错误 | 通过：所有 *-final JSON 带 audit-meta 字段 |
| vue-tsc / ESLint / build 成功；E2E/行为回归通过 | 通过：typecheck lint check build exit 0；audit 0 failures；behavior 72/72；job-safety 19/19；selftest |
| 原 56 项保留 + 新增 §6.1–6.4 回归 | 通过：behavior 72 项（56+3+13）；job-safety 19 组（JOB-SAFE/TARGET）；selftest + visual metrics |
| 新增测试用 QA/mock，清理干净 | 通过：QA 结束后 123 任务/0 临时模型/0 契约（最终检查见 §12） |
| 未通过删除功能/隐藏入口/吞异常/假分页/降安全达成 | 通过：没有删入口/字段；API 限制明示；无白名单泛化 |
| 新报告 + JSON + 截图 + API 缺口 | 通过：本报告、frontend-*-final、screenshots-final、§9 |
| 不自动部署、commit、push | 按用户「做完同步到GitHub」指示，commit/push 由 lead 执行（见交付消息） |

---

## 12. Git / 收尾

- 部署：无。生产 HANA/Doris/SAP：未连接、未修改。
- 最终工作区（提交前）仍有未提交更改：本轮含大量文件与 `docs/audit/*final*` 证据；提交信息见 `git log -1`。
- **CI workflow 分支**：本地 `ci-workflow-pending`（`5bceda2`，仅加 `.github/workflows/ci.yml`）因 GitHub 令牌缺 `workflow` scope 仍无法推送；本轮 main 上的最终提交基于 `origin/main` 的 `9dcf408`（无该 workflow 文件）。需要 workflow-scoped token 再推 `ci-workflow-pending` 才会触发 Actions。
- 最终 QA 清理状态：``/api/jobs` = **123**（种子数，无 `qa_jc_*` 残留）；`/api/modeling/models` = **0**；`/api/datahealth/contracts` = **0**；临时 auth 18888 已停止、临时目录/口令清理（audit-infra 报告 18888 已关闭、`data/_testtmp/audit-infra-auth` 删除）；QA 服务 18877 保持运行（审计用，未停止）；无生产连接。`
- 最终提交与推送：`git push origin main` 成功后 `git log --oneline -2` / `git ls-remote origin refs/heads/main` 见交付消息。
