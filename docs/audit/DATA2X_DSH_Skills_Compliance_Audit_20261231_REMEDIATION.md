# DATA2X 合规审计整改报告（2026-12-31）

> 对应审计：`reports/DATA2X_DSH_Skills_Compliance_Audit_20261231.md`（55 个 Finding：FE 26 / PT 10 / BE 11 / DB 6 / SEC 2）
> 整改状态：**已在本机完成复验、修复、自动化测试与真实浏览器验收；未 push 远端、未部署生产、未对真实 HANA/Doris 执行写操作。**
> 工作目录：`E:\SW Upload\DATA2X Project`（仓库 `data2x/`）

## 0. 结论摘要

| 状态 | 数量 | 说明 |
|---|---:|---|
| **fixed（已修复并验证）** | **44** | FE 25（含 FE-04 全部弹窗、FE-05 角色矩阵修正）/ BE 11 / DB 5（DB-01、02、04、05、06）/ PT 3（PT-04、PT-05、PT-10） |
| **partial（部分修复，明确残余）** | **9** | PT-01、PT-02、PT-03、PT-06、PT-07、PT-08、PT-09、SEC-01、DB-03（代码兼容窗口有限，回滚依赖人工受控步骤） |
| **not fixed（未改，需决策/重构）** | **2** | FE-24（巨型组件拆分，低风险重构）、SEC-02（容器信任域/密钥分域，需部署决策与容器验证） |

- 原审计 §3 确认已符合的能力（设计 token、v-sheet、草稿协调、虚拟列表、后端鉴权/策略表、SQL 注入防护、TLS 重定向白名单等）本轮未发现回退；相关既有测试继续通过。
- **第二轮（独立审查补修）**：独立审查者发现 7 项 Medium + 3 项 Low（CR-001~CR-010），无 Blocker/High；其中 CR-001~CR-009 已全部修复并复验（CR-010 为 CSP 风格项，记录为已接受 Low；CR-004 已实现 STOPPED 等待期间续租），独立审查者已完成聚焦复审（见 `INDEPENDENT_REVIEW.md` §9 与 §3.6）。
- 全量前端门禁（最终）：**Vitest 66 files / 725 tests 全过**；`typecheck` exit 0；`lint` **0 errors / 183 warnings**（基线 206，`--max-warnings=206` exit 0）；`build`（含 `vue-tsc`）exit 0。
- 真实浏览器独立集成验收（Lead，`data2x/data/_testtmp/audit-fix-20261231/lead/final-qa.mjs`）：**55/55 断言通过**（15 条业务路由 × 1440/390、三角色、深色长错误、四态、Metrics 键盘、弹窗脏守卫、冷启动恢复、中间断点、coarse 44px、无 pageerror）。
- Rust：`cargo fmt --all -- --check` **exit 0**；`cargo check -p data2x-server --all-targets` **exit 0**（含 CR 补修后重跑）；`cargo clippy -p data2x-server --all-targets -- -D warnings` **exit 0**；队列/租约/CR 定向测试 **20 项全部通过**（含 CR-002/003/004/007/008 + BE 系列）；`engine::params` 13 项通过；`paths`/`modeling`/`system` 定向通过。
- Python：`python -m unittest discover -s tools-runtime -p "test_*.py"` **71 tests OK（1 skipped：Windows 跳过 POSIX 进程组信号用例）**；内存 stub 复现脚本 **32/32 checks PASS**。
- 逻辑关系网：已按 `AGENTS.md` 用 `begin --task-id task-ff2adc` 登记全部改动；中途代理运行的 `verify` 曾返回 1（仓库级备份/实验目录噪音），补入 54 条基线噪音忽略并以最终文件集重新登记后，最终 `verify --task-id task-ff2adc` **exit 0**（高危 0 / 中危 1 / 提示 2 / 已忽略 55，新增相关提醒 0 项；详见 §5）。

## 1. 基线、改动范围与可追溯性（PT-01 部分整改）

- **保护现场**：整改开始前把未提交的 0.13.0 工作树保存为本地提交 **`b9d6a89`**（`chore: snapshot 0.13.0 production baseline before audit remediation`），本地标签 `baseline/0.13.0-audit-20261231`；原始 diff/未跟踪文件另备份于 `data2x/data/_testtmp/audit-fix-20261231/pre-fix-*`。
- 本次全部整改位于 `b9d6a89` 之上的**未提交工作树**（未 commit/push，等待用户确认提交/推送与 CI 生效）。`origin/main` 仍为 `107aa3c`。
- `Dockerfile` 新增 `ARG GIT_REVISION=unknown` 与 `LABEL org.opencontainers.image.revision="${GIT_REVISION}"`，镜像可用 `--build-arg GIT_REVISION=$(git rev-parse HEAD)` 绑定提交（**未执行 docker build**）。
- 剩余 PT-01 动作（需用户授权/执行）：拆分提交、推送远端、打 tag、CI 生效后在 GitHub 开启分支保护。

## 2. 整改执行方式

- Lead 先完成共享地基（统一弹层栈 `modalStack.ts`、`v-sheet` 关闭回调与 inert 白名单、`FeedbackHost` Teleport、`useFormDialogGuard`），再按**互不重叠写范围**把 55 项拆成 9 个并行任务（6 前端 + 2 后端/Rust/工程 + 1 DB/脚本），每个任务独立复验 Finding 后才动手。
- 所有前端子任务加载 `frontend-visual-qa` 与 `apple-liquid-glass-ui`，用真实 Edge headless + 隔离构建 + page.route mock 验收；后端子任务以 MSVC/WinSDK 显式环境编译并跑定向测试；所有验证不连生产。
- 独立审查者（未参与实现）对 `b9d6a89 → 当前工作树` 做只读 code review，报告见 `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231_INDEPENDENT_REVIEW.md`（PT-04）。
- 每个子任务的证据在 `data2x/data/_testtmp/audit-fix-20261231/<agent>/`（含脚本、JSON、日志、截图）；这些是本地临时区，不随 Git 分发。

## 3. 逐项整改状态（55 项）

### 3.1 前端 FE-01 ~ FE-26

| ID | 状态 | 改动与验证证据（摘要） |
|---|---|---|
| FE-01 | fixed | 删除 `glass.css` 整段 dark token 与组件级 `@media (prefers-color-scheme: dark)` 深色背景（JobDraftBanner / jobForm.css / DataHealthContractEditor / Notify / Runs / App 导航）；`index.html` `color-scheme=light`。深色系统实测对比度：持久化条 7.21、错误横幅 6.01、冲突/接管 8.99/8.81、契约下拉 7.13、Notify 9.73–14.69、Runs 5.98–14.69；页面底 `rgb(238,241,240)` 浅色。证据 `fe-jobform/browser-verify.json`、`fe-views-a/verify-result.json`、`fe-css/fe-css-verification.json`、`lead/final-qa.json`。 |
| FE-02 | fixed | `JobsModal` 去掉自挂 window 监听 → `pushModal/popModal`；补 `inertAround/restoreInert`；`TargetTablePicker` 去掉自挂监听；`v-sheet` 统一栈 + 回调 + Tab 对称回绕；`FeedbackHost` Teleport。浏览器 17/17：确认框 Esc 只关确认框、JobDialog 保留、焦点回取消、Shift+Tab 双向循环、嵌套预览/移除表 Esc 正确。证据 `fe-modal/`。 |
| FE-03 | fixed | Metrics 移除 `<tr role=button tabindex aria-pressed @keydown>`；名称列真 `<button>` 调 `pick`；编辑/删除 `@click.stop`。浏览器纯键盘：编辑 Enter/Space 打开正确弹窗、删除 Enter 打开确认、不改变选中。证据 `fe-views-a/verify-result.json`、`lead/final-qa.json`。 |
| FE-04 | fixed | Connections / Notify / Quality / Metrics / DataApi（keyEdit）/ Settings（ruleDlg）/ DataApiColumnDialog / Mv 设置弹窗 / Catalog 详情抽屉 全部接入 `useFormDialogGuard + useFormSnapshot`：`v-sheet="requestClose"`、遮罩/取消/关闭同一守卫、保存中禁用关闭与输入、失败 `role=alert` 保持打开并聚焦；Connections 改 `<form>` 支持 Enter 提交。Vitest 4 页守卫 + fe-views-b 14 用例 + fe-views-a 守卫；浏览器 fe-views-b 87/87、fe-views-a 42/42、lead 55/55（Esc 弹确认 + 继续编辑保留值）。 |
| FE-05 | fixed | 新增 `lib/authz.ts`（按 `policy.rs` 真实矩阵：viewer=仅 `/metric-definitions` 读；editor=概览/jobs/runs/metrics 读；其余 11 入口 admin-only；写操作 admin-only；AUTH=off→admin）；`router.ts` `meta.roles` + `/forbidden` + `ForbiddenCard.vue`；`App.vue` 菜单按角色过滤（1/4/14）并说明隐藏原因；Jobs 工具栏/行内/菜单、Metrics/Runs 写按钮按能力禁用 + title 原因；403 专属卡片/错误条，不再提示检查筛选条件。浏览器 fe-auth 57/57 + lead QA。 |
| FE-06 | fixed | `auth.ts` 网络错误不再写 `checked:true`（`checked:false, netError:true`），区分 401/5xx/网络；`requireLogin` 退避（首次+2 次即时重试，随后 1s→…→15s，冷却内不发请求）；`Login.vue` onMounted 恢复探测与有限重试；`resetAuthState/authRetryState`。浏览器：abort→`/login?next=/jobs`，恢复后仅 SPA 导航进入目标页（meCalls=3，有界）；lead QA 同场景通过。 |
| FE-07 | fixed | Notify 预览 280ms 防抖 + 单调 seq + 当前模板快照核对；错误独立 `previewErr`（`role=alert`），保留上次成功预览并标注。Vitest：20 字仅 1 次请求、旧响应不覆盖、错误保留上次结果；浏览器乱序/防抖通过。证据 `fe-views-a/`。 |
| FE-08 | fixed | Notify `load()` 改 `Promise.allSettled` 并行 channels/logs/template；模板只 GET 1 次（原 4 次）；三区块独立 loading/error/retry；模板 dirty + 刷新确认。浏览器：模板 GET=1、并发间隔 1ms、logs 失败隔离。 |
| FE-09 | fixed | DataApi dirty 指纹含 `{payload, colMeta}`、草稿快照同构；`useFormDialogGuard` 注册 beforeunload + 路由离开确认；`busy` 改单令牌互斥（check 在途拦 save；save 在途拦 check/新建/切换/还原/列编辑；finally 只释放自己令牌）；写按钮共享禁用。Vitest 3 文件 14 用例 + 浏览器 87/87。证据 `fe-views-b/`。 |
| FE-10 | fixed | Settings 新增 `lib/settingsGuards.ts`；`permDirty`+规则弹窗 dirty 合并接入 `onBeforeRouteLeave` + `beforeunload`；脏横幅跨 Tab 保留并带「回到权限」；重载用户消失前确认（取消保留离群用户/草稿）；保存中禁用选择/重载/编辑。Vitest + 浏览器通过。 |
| FE-11 | fixed | Catalog `loadList`/`openDetail` 单调 seq + 请求快照核对；关闭抽屉使在途失效；注释澄清 `conn_id/schema` 与 total/items 口径；UI 改「已显示 shown / 共 total 条」。Vitest 乱序 list/detail/关闭迟到/口径通过。 |
| FE-12 | fixed | `useJobDependencies.applyExisting` 入口一次快照 `(connId, db, tt, sourceKey)` + 表 key 单调序号；每次 await 后核对序号与上下文；`mapSeq` 防止旧请求写缓存/清 `mapBusy`。新增 5 单测（target_db/target_table/连接变化、后发先返、reset 后旧请求）。 |
| FE-13 | fixed | Mv `loadHistory` seq + `(histName,db,histHours)` 快照；行级 `busy` 改 `Set<string>` 按 key 清理、同 MV 互斥、`act/changeSchedule` 入口拦截。Vitest 乱序/互斥/跨 MV 通过。 |
| FE-14 | fixed | Connections 改「短状态胶囊 + `p.error-detail`（overflow-wrap:anywhere）」；Dashboard「后端未连接/巡检未就绪」与 CompareSheet 改短胶囊 + 可换行详情。300+ 字含长 URL/SQL 在 1440/1024/390 实测完整可读、无横向溢出、可复制（`fe-css` 81/81、`fe-views-a`、`lead` 5.85:1 对比度）。 |
| FE-15 | fixed | Connections/Quality/Mv 显式 `loading/initialLoaded/loadErr` 四态：慢响应不显示空态、500 显示原因+重试、不与「还没有…」同屏、有旧数据标注「上次成功加载」、KPI 失败无数据显示「—」。Vitest + 浏览器延迟/500 验证。 |
| FE-16 | fixed | `liquid-glass.css` 末尾 `@media (pointer: coarse), (max-width: 640px)` 高特异性补偿 Jobs 工具栏/搜索/select/topbar/rail/nav/行内操作；Mv `.input-sm` coarse 规则后置；Runs `.date` coarse 44px。触屏 1366/390 实测：Jobs 工具栏 44、搜索 44、select 44、nav 44、rail 44×44、行内更多 44；Mv 44；Runs 44；非触屏 1440 保持 34。证据 `fe-css/`、`fe-views-a/`、`lead`。 |
| FE-17 | fixed | Lineage 5 类节点压深：source `#0e7a5e` 5.30、model `#526f5d` 5.54、mv `#5a6b52` 5.74、metric `#9a6410` 4.99、other `#57617a` 6.18；节点增高并加文字类型副行（源表/模型/视图/指标/其它）；focus-visible = 外扩 `--focus` 3px + 内白 2px 环，与 `.sel` 深色单环可同时分辨且不裁切。 |
| FE-18 | fixed | JobForm 新增 `fieldErrors` 映射，7 个标红控件绑定 `:aria-invalid` / `:aria-describedby`，字段下稳定 id 错误文本（`role=alert`）。组件测试 + 浏览器实测 `aria-invalid=true`、`aria-describedby=jf-err-name`。 |
| FE-19 | fixed | `TargetTableOptions` option `tabindex=-1`、空态 `role=none`；`TargetTablePicker`/`DataHealthContractEditor` combobox（`aria-activedescendant`、↑↓/Home/End、Enter 选中回焦、Esc 关闭、Tab 离开）；`SourceBrowser` tabs 补 id/aria-controls/roving/方向键/panel；`Runs.vue` 运行详情 tablist 补 ARIA/roving/←→/Home/End。Vitest + 浏览器通过。 |
| FE-20 | fixed | Mv 行内与设置弹窗对非预设分钟数动态渲染「当前：每 N 分钟」option 并提示自定义；保存 payload 与 `every_minutes` 一致。Vitest 45/2880 + 浏览器 45 回显通过。 |
| FE-21 | fixed | Runs `.hseg` 改 ≤680 明确 2×2；DataApi `dapi-tabs`/DataHealth `dh-tabs` 改 nowrap + 横向滚动（保留 ≤420/≤380 的 2×2）。实测 380–1024 × 1 位/4 位徽标无 3+1；lead QA 400–640 三页无 3+1。 |
| FE-22 | fixed（保守） | `html[data-ui="lgd"] .topbar.glass` 去掉全部 `!important`，常态靠特异性透明，flat/lite/reduced-transparency/无 backdrop-filter 由 `glass.css` 降级规则接管为实色；死 dark token 已清理。模式×视口矩阵对比度 ≥4.5（最低 7.25）。 |
| FE-23 | fixed | 生成同画面 WebP（1920×1200 q90，13,328B，PSNR≈49.2dB）作主源；PNG 回退/WebGL 纹理优化为 960×600 128 色 190,923B（原 1,408,933B；原图备份在 `fe-css/assets-lab/`）；CSS `image-set` + `background-attachment: scroll`；flat/lite/reduced-transparency/高对比降级为纯渐变且网络层 0 个环境图请求；index.html 内联脚本按 flat/lite/存储/4K/减透明条件化 preload（仅非降级插入，取 webp）；App.vue WebGL 纹理改 `.webp`。正常档环境图请求 ~204KB（原 1.41MB，降约 85.5%）。 |
| FE-24 | **not fixed** | 巨型单文件组件（DataApi/Jobs/Modeling 等）未做结构性拆分：属低风险可维护性重构，改动面与回归半径大，本轮不做，留待单独迭代（建议按页内 Tab 拆懒挂载子组件）。 |
| FE-25 | fixed | 全仓活动代码 grep 确认无引用后删除 `web/src/lib/lensDirective.ts`；`lens.ts`/`v-sheet` 保留。 |
| FE-26 | fixed | `useJobFormDraft` 诊断按实例 key 存 `window.__D2X_DRAFT_DIAG__[instanceId]`，卸载只删自己 key；保留旧顶层 `snapshot()` 兼容读取。双实例单测：卸载一方另一方仍可读。 |

### 3.2 流程/测试/证据 PT-01 ~ PT-10

| ID | 状态 | 改动与验证证据（摘要） |
|---|---|---|
| PT-01 | **partial** | 已固定本地基线提交 `b9d6a89` + tag + 原始 patch 备份；Dockerfile 加 OCI revision label；`docs/CHANGES_V0130.md` 补真实验证/回滚记录。**未做**：拆分提交、push 远端、远端 tag、远端 `git status` 干净验证——需用户授权后执行。 |
| PT-02 | **partial** | 已新增唯一 `data2x/.github/workflows/ci.yml`（rust fmt/check/clippy --workspace --all-targets --all-features/test --workspace + web check/test/build + gitleaks v8.28.0 全历史 + ci_selfcheck）；重写 `docs/ci.md` 如实说明「未 push、GitHub 无 check run、无分支保护」；`ci_selfcheck.py` 与文档一致（无 PyYAML exit 2，有 PyYAML 61 PASS/0 FAIL）。**未做**：push、远端真实 check run、分支保护（需 workflow scope 的管理员）。 |
| PT-03 | **partial** | 从 `b8f9f1f` 恢复 `docs/audit` 下 121 个 JSON（114 个小体积 strict/manifest/runlog/结果 ~5.7MB + Round7 7 个结果 ~24.5MB，合计 30.2MB）；新增 `COMMIT_REWRITE_MAP.md` 与本地标签 `archive/pre-rewrite-main`、`archive/evidence-b8f9f1f`；更新 `RAW_EVIDENCE_REMOVED.md`；修正 `FINAL-REPORT.md` patch 字节数（218,924B/31 files）。**剩余**：55 个大型 trace JSON（~334MB）、917 个 `.gz`、741 张截图、Round7 引用的 21 张截图仍只在本地备份分支/bundle；完整旧→新 SHA 映射未生成；外层报告绝对路径链接未批量改写。 |
| PT-04 | fixed | 新增独立审查报告 `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231_INDEPENDENT_REVIEW.md`（独立上下文审查者，非实现者；含基线、范围、Finding、四值结论与复审表）；本整改报告给出 55 项追踪矩阵。**残余**：原 CR-01~15 旧报告跟踪状态未回写、跨模型独立审查仍有限。 |
| PT-05 | fixed | `web/package.json`：`build` = `vue-tsc --noEmit && vite build`；`lint` = `eslint . --max-warnings=206`（实测 0 errors/183 warnings）。`api/dataapi.rs` needless_borrow、`api/mv.rs` items_after_test_module 已修；`cargo fmt --all -- --check` exit 0；`cargo clippy -p data2x-server --all-targets -- -D warnings` exit 0；`cargo check -p data2x-server --all-targets` exit 0。Dockerfile `RUST_VERSION=1.101` + revision label；CI actions 固定 commit SHA。**残余/未验证**：`--workspace --all-features` clippy 与全量 workspace test 未跑；无 MSRV 强制字段（成员未继承会被 cargo 报 unused，已如实写入 docs）；cargo/npm audit 未设门禁。 |
| PT-06 | **partial** | 前端测试 603→719（65 files），新增队列/租约/补数/ARIA/竞态/守卫测试；Python 49→58；Rust 队列 13 + lease 7 + params 13 等定向通过；CI 含完整 `--workspace` 测试（未在 CI 实跑）。**未做**：`dataapi.rs` 墙钟 sleep flake 未改 `start_paused`/注入时钟；失配旧 Playwright 脚本未退役/更新；`frontend_visual_metrics.mjs` 渐变/opacity 近似未改（仅作粗筛）；全量 `cargo test --workspace` 本轮未跑（沙箱 TEMP/文件删除限制 + 耗时）。 |
| PT-07 | **partial** | README 顶部加审计整改状态；`tools/verify_sync.py` 等失配路径改 `tools-runtime/`；`CHANGES_V0130.md` 补回滚/升级前置/验证记录；本整改报告提供 55 项「Finding → 修复 → 测试/证据」矩阵。**未做**：外层两份任务书顶部未回写实施状态；未新建 `docs/changes/` 轻量变更记录（沿用本报告+CHANGES）；随机抽 5 条声明的全链路证据未逐条人工复核。 |
| PT-08 | **partial** | 关系网 `naming-todo` 已为 0（用户已确认命名）；向 `.logic-map/audit-ignore.json` 追加 54 条「历史备份/实验 worktree/构建产物/临时测试目录」问题指纹（保留 3 条主仓低风险 + 1 条版本提示），并补本地 `archive/*` 标签。**未做**：扫描器无路径级排除配置（只能指纹忽略）；`backups/`、`data2x-liquid-glass-demo/`、`*_dist` 目录未移动（需用户确认）；外层日志未统一迁移；`verify` 仍因主仓低风险/新文件提醒返回 1（见 §5）。 |
| PT-09 | **partial** | `examples/sql.rs` 去内网 IP/root 默认 DSN，改 `DATA2X_SQL_DSN` 或位置参数，未提供打印用法 exit 2；CI 加入 gitleaks 全历史扫描。**未做**：本机无 gitleaks，未执行全历史 secret scan；历史旧 commit 对象仍在远端可见（需仓库/凭据策略决策）。 |
| PT-10 | fixed | `paths.rs` 拆纯函数 `dbt_dir_from(env_val, work_dir)`；crate 级 `TEST_ENV_LOCK` 统一 `system.rs`/`auth.rs` 9 处 env 改动用锁。`paths::tests` 4 passed、system env 用例通过；全量并行 3 连跑未做。 |

### 3.3 后端 BE-01 ~ BE-11（Rust 队列/并发）

| ID | 状态 | 改动与验证证据（摘要） |
|---|---|---|
| BE-01 | fixed | runner STOPPED 分支先 cancel/stop 再 `abort_orphan_work` 有界等待（默认 30s，`DATA2X_STOP_WAIT_SECS`）；未确认则 `StopUnconfirmed`，继续持有 gate/租约/permit/running，确认后才 release 并派发；lease `reconcile_tx` 保留未过期 STOPPED 租约。测试 `be01_stopped_run_keeps_lease_until_confirmed_and_blocks_same_resource`、`lease::stopped_run_keeps_unexpired_lease_until_expiry` 通过（13 项队列测试）。**未验证**：真实慢 native 上传线程集成测试。 |
| BE-02 | fixed | backfill/reconcile 发起同步走 `remote::start_sync`（支持 tables/params/priority）；`runner` 新增 `local_execution_allowed = is_reclaim_role(role) && executor_url.is_none()`，`dispatch_pending`/`spawn_dispatcher`/`boot` 门禁；`start_with_priority` 只入队 + 本地 Notify 或远端 `wake_executor`（新 `/internal/sync/wake`）；reconcile 写/巡检改查共享 DB `run IN ('RUNNING','PENDING')`。测试 `be02_control_role_never_dispatches_global_pending_locally`。**未验证**：mock executor HTTP 端到端。 |
| BE-03 | fixed | 入队改 `BEGIN IMMEDIATE` 内查 active + INSERT；撞 RUNNING/PENDING 绝不改旧行（删除 `UPDATE priority=MAX`），返回 `StartError::job_active{existing_run_id, existing_status}` → HTTP 409 JSON `{"error":..., "code":"job_active","existing_run_id":...}`。测试 `be03_conflict_never_bumps_or_rewrites_existing_pending_run`、`sync_start_job_active_returns_409_structured_contract`。`refresh_table.trigger_run` 已适配 409/`existing_run_id`（见 DB 节）。 |
| BE-04 | fixed | 新增 `queue::{start_error,is_job_active,active_conflict_run_id,start_error_to_api}`；backfill 按 `retryable_conflict` 等待重试；chain 记 SKIPPED；`run_now` 等 `existing_run_id` 终态重试一次；`wait_idle` 查共享 DB。测试 `drive_waits_on_job_active_and_eventually_succeeds`、`job_active_is_skipped_not_failed`。 |
| BE-05 | fixed | `dispatch_pending` 删除 `LIMIT 50 + !started break`，改 keyset 分页（每页 200）扫到队尾或派发满；`start_with_priority` 不再内联 dispatch，只入队 + Notify 非阻塞唤醒。测试 `be05_51st_maintenance_run_behind_50_blocked_pending_is_dispatched`。 |
| BE-06 | fixed | 跨进程去重靠 `BEGIN IMMEDIATE` 串行化（未加部分唯一索引，避免迁移清重复风险）；测试 `be06_concurrent_enqueue_from_two_pools_creates_single_active_run`（两连接池并发仅 1 条活动 run）。残余：滚动升级期旧二进制仍写库理论上有窗口（文档要求 5 服务同时升级）。 |
| BE-07 | fixed | `api/runs.rs` stop 先收集全部非终态 `run_table` 的 `(id, st_job_id)`，再标 STOPPED、调用 `st.stop`/`native.cancel`，最后统一 UPDATE；`stopped_jobs` 按实际回执。测试 `be07_stop_calls_seatunnel_stop_for_every_running_table_before_update`。 |
| BE-08 | fixed | `table_of` 改 `Result`：`columns`/`extra_cols` 非空非法 JSON → 该表 FAILED 写明字段；`parse_run_tables` 仅 SQL NULL 表全表，非法 JSON/空串/空数组派发阶段 `fail_queued` FAILED（不抢租约、不执行 IO）。测试 `be08_corrupt_run_tables_fails_run_without_acquiring_lease`、`be08_invalid_columns_fails_table_before_any_source_or_target_io`。 |
| BE-09 | fixed | `auth.rs` 增 `hash_password_async/verify_password_async`；`api/auth.rs` 登录（含 dummy PBKDF2）/改密/建用户走 `spawn_blocking`；`ensure_admin` 弱口令扫描移入 blocking；`incremental::analyze` 按 `conn.kind` 分 HANA(`spawn_blocking`) / MySQL·Doris(`meta::columns`)。**未验证**：32 路并发压测、真实 MySQL 增量集成。 |
| BE-10 | fixed | `db.rs` 纯加法可空列 `run.queued_at`（不提升 `SCHEMA_VERSION`，仍 5；幂等补列 + 回填旧行）；入队写 queued_at，promote 时 `started_at=now()`；`runs::detail` 增 queued_at/priority/tables；对账 fix_missing 返回 `QUEUED`/`RESYNC_QUEUED` 并后台回填终态；jobs “运行中”筛选 `IN ('RUNNING','PENDING')`。测试含 `v5_additive_queued_at_keeps_schema_version_stable_for_rolling_upgrade`。**未验证**：resync tracker 端到端、HTTP 列表筛选实测。 |
| BE-11 | fixed | `modeling.rs` 新增 `remove_tmp_file_retry`（3 次短退避）与 `fail_with_tmp_cleanup`：清理失败 `tracing::warn!(path=…)` 不打印内容 + 清理失败 context 并入错误；写/rename 失败统一走。单测：目录模拟 + Windows 独占句柄占用，断言错误含「临时文件清理失败+路径」且不含内容；`tmp_cleanup` 2 passed、`write_profiles_0600_atomic_and_failure_cleans_tmp` 1 passed。 |

### 3.4 数据库/迁移/补数脚本 DB-01 ~ DB-06

| ID | 状态 | 改动与验证证据（摘要） |
|---|---|---|
| DB-01 | fixed | `refresh_table.py` 正确解包 `(status, body)`，兼容裸数组/`{items}`（已核对后端返回裸数组）；缺 id/kind/未知连接/非数组/HTTP 500 显式报错且零 SQL；MySQL 源计数用反引号；删除「n_src 为 None 跳过校验」分支：换表与 window_mode 在发出任何破坏性 SQL 前强制开跑前计数+当前计数+区间校验，否则非零退出且线上零改动；`verify_sync.py` 同类默认 hana 问题也改 fail-closed。stub 复现 32/32（MySQL 两种契约、None 计数 0 次 DELETE/INSERT/REPLACE）。 |
| DB-02 | fixed | `safe_inplace` 去掉 `job.truncate_before`，仅保留行级 `delete_before` 且 full 模式；`repair_filtered` 双重拒绝 truncate_before；`truncate_before=1` 过滤任务走 window_mode（探针+同窗口 DELETE/INSERT），不发单表 run/TRUNCATE。复现 `PASS DB02`。 |
| DB-03 | fixed | `queued_at` 纯加法不提升版本；v5 旧库/旧实例兼容打开测试；`docs/CHANGES_V0130.md` 新增 5 服务升级前置、停写/备份/清队列、回滚到 0.13.0 与 0.12.9 的受控步骤与验证 SQL，明确「未在生产五容器演练」。 |
| DB-04 | fixed | `docker-compose.split.yml` `DATA2X_VERIFY_JOBS` 默认改 `all`；`docker compose -f docker-compose.split.yml config` exit 0 且解析为 `all`（临时占位 token）。 |
| DB-05 | fixed | Rust `params::to_doris` 与 Python `_d2x_params.to_doris` 统一 token/状态机：`A||B||C`、混合引号、字符串字面量不替换、括号/嵌套、已有 CONCAT 扁平化、`TO_TIMESTAMP`→`STR_TO_DATE`、去 `SAPHANADB.`、双引号→反引号；共享 31 条向量 + 幂等 + reject 向量；window_mode 在 t1 固化条件并写死诊断任务，探针/计数/DELETE 同一快照，不再 t2 重算；INSERT 失败一次非破坏性补偿，仍失败告警返回 4。`engine::params` 13 passed。**未验证**：真实 HANA/Doris 双端一致性（未连生产）；不认识的 HANA 函数保守保留（fail-loud）。 |
| DB-06 | fixed | `wait_run` 可配超时（`DATA2X_WAIT_RUN_TIMEOUT_SECONDS`，默认 7200）超时 stop + 非零退出；`verify_sync.sync_one` Popen + `DATA2X_SYNC_TIMEOUT_SECONDS` 超时杀进程组（Unix killpg / Windows taskkill /T）；`cron-run.sh` 锁忙持锁超 `DATA2X_LOCK_STALE_SECONDS` 输出 `[cron][ALERT] stale-lock` 并 exit 1，未超阈值仍 skip+0；`scheduler.py` 超时 SIGTERM→SIGKILL 整组回收。**未验证**：真实 flock（Git Bash 无 flock，用 stub 验证锁忙分支 + `bash -n`）；POSIX 进程组用例在 Windows skipped。 |

### 3.5 安全 SEC-01 ~ SEC-02

| ID | 状态 | 改动与验证证据（摘要） |
|---|---|---|
| SEC-01 | **partial** | `api/stats.rs` `/metrics` 新增可选令牌保护：设置 `DATA2X_METRICS_TOKEN` 后匿名抓取返回 401，需 `Authorization: Bearer` 或 `x-d2x-token`（常量时间比较，query 不接受）；未设置保持兼容公开抓取（建议反向代理限来源）。新增纯函数单测 `metrics_token_auth_is_optional_and_constant_time_compared`。**未做**：`/api/health` 匿名仍返回 version/role（前端版本号展示依赖 version；最小化需同步前端并评估编排健康检查，未改）；未改 nginx/quadlet 网络限制。 |
| SEC-02 | **not fixed** | 五容器同 UID 共享 `/data`/`.d2xkey`、未显式 `cap_drop: [ALL]`/`no-new-privileges`、服务间明文 token：属部署信任域/密钥分域改造，需容器运行时验证与用户对部署拓扑的决策，本轮未改（保持原状并在风险清单登记）。 |

### 3.6 第二轮：独立审查发现（CR-001 ~ CR-010）与补修

独立审查者（未参与实现）对 `b9d6a89 → 13:43 工作树` 给出 **Request changes**（无 Blocker/High，7 Medium + 3 Low），见 `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231_INDEPENDENT_REVIEW.md`。补修结果：

| CR | 级别 | 状态 | 修复与复验 |
|---|---|---|---|
| CR-001 | Medium | fixed | `refresh_table.api()` 对 HTTPError 错误体先 JSON 解析（非 JSON 仍字符串）；`trigger_run` 兼容 dict/JSON 字符串读取 `code`/`existing_run_id`。新增真实 `HTTPError(409, JSON)` 路径测试 + 字符串路径测试；`test_refresh_table` 29 通过。 |
| CR-002 | Medium | fixed | `ApiError` 增可选 `existing_status`；`run_now` 仅当 `existing_status=="RUNNING"` 短等待 5s 后重试一次，PENDING/UNKNOWN 立即返回 409（`existing_run_id` 不阻塞）。测试 `cr002_run_now_pending_conflict_returns_409_without_blocking`（<2s）、`cr002_run_now_running_tail_still_retries_and_succeeds`。 |
| CR-003 | Medium | fixed | reconcile 新增 `active_run_for_job`（共享 DB RUNNING/PENDING）；`fix_extra` 在 `delete_keys` 前紧邻复查、`fix_missing` 在 `start_sync` 前复查，命中则 SKIPPED 且 0 DELETE；查询失败 fail-closed。测试 `cr003_active_run_appearing_during_compare_is_detected_before_delete`。 |
| CR-004 | Medium | fixed（最小可落地） | `lease::refresh_stopped_lease` 在 `BEGIN IMMEDIATE` 内续 `run.lease_until/heartbeat_at`（仅 STOPPED+owner 匹配）与 `resource_lease.lease_until`；`launch_run` 在 StopUnconfirmed 等待循环按心跳间隔续租，失败记 error 并继续持有 gate。测试 `lease::cr004_refresh_stopped_lease_extends_beyond_original_expiry`、`runner::cr004_refreshed_stopped_lease_blocks_other_executor_dispatch`。残余：若续租持续失败（租约被外部删除/接管），跨进程锁保护会退化（已告警）；真实慢 native 线程仍无注入点。 |
| CR-005 | Medium | fixed | `ACTION_ROLES['page.dashboard']=ADMIN`，`landingPath`：admin→`/`、editor→`/jobs`、viewer→`/metric-definitions`；`ROUTE_ROLES.dashboard=['admin']`，authz 测试更新；fe-auth Playwright **58/58**（editor 落地 `/jobs`、直达 `/` 显示 403 卡片、侧栏 3 项/隐藏 11 项）。 |
| CR-006 | Medium | fixed | `DataHealthContractEditor.vue` 接入 `useFormDialogGuard + useFormSnapshot`：快照基线、`v-sheet="requestClose"`、遮罩/Esc/关闭/取消统一守卫、保存中禁用字段/关闭（`<fieldset :disabled>`）、失败 `role=alert` 保持打开、成功重置基线。新增 `DataHealthContractEditor.guard.test.ts` 2 用例通过；typecheck/eslint 通过。 |
| CR-007 | Medium/Low | fixed | Python `to_doris(sql, source_kind="hana")`：HANA 才做 `||`→CONCAT/TO_TIMESTAMP/双引号→反引号；MySQL/MariaDB/Doris/StarRocks 原样返回；未知 kind 抛 `DorisTranslateError`（fail-closed）；`refresh_table`/`verify_sync` 传源 kind；共享向量新增 10 条 `mysql_vectors`。Rust `where_for_doris_delete(src_kind, cond)` 仅 HANA 源翻译；测试 `cr007_delete_where_only_translates_hana_sources`。真实 HANA/Doris 对照未跑。 |
| CR-008 | Low | fixed | `resync_failure_status`（0→`ERROR`，>0→`DELETE_DONE_RESYNC_FAILED`）、`resync_skipped_status`、`is_error_status` 计入 `Out.errors`；`fix_missing` 启动失败/复查失败不再报 `FIXED`；测试 `cr008_resync_failures_are_error_states_never_fixed`。 |
| CR-009 | Low | fixed | `safe_inplace` 排除 job 级 `truncate_before`：`delete_before+truncate_before` 过滤任务走 window_mode（探针+同窗口 DELETE/INSERT，无 TRUNCATE/单表 run）；保留纯行级 `delete_before` 的 `repair_filtered` 路径；单测覆盖。 |
| CR-010 | Low | **已接受（不改）** | `index.html` 条件 preload 用内联 `document.write`，当前仓库无 CSP 配置；如后续启用 `script-src 'self'` 需改为非内联实现。已在风险清单登记。 |

**复审结论（独立审查者 §9，Approve with follow-ups）**：无 Blocker/High/Medium 遗留；CR-001、CR-002、CR-003、CR-004、CR-006、CR-007（Python+Rust）、CR-009 改判 fixed；CR-005、CR-008 主体 fixed；CR-010 维持 Low/follow-up。复审实测：Python 71 tests OK（1 skipped），真实 `HTTPError(409)` 解析为 `type=dict, code=job_active, existing=123`，`to_doris('status = "active" || 1','mysql')` 原样返回；前端 authz 18 + guard 2 = 20 passed；Rust `cargo check -p data2x-server --all-targets --locked` exit 0（工作区 TEMP/TMP）、`cargo test --lib --locked cr0` 7 passed。**仍建议 follow-up（Low，非阻断）**：① `reconcile.rs` 的 `is_error_status` 未计 `DELETE_DONE_RESYNC_SKIPPED`（删后因活动运行跳过补数时 `Out.errors=0`）；② `Jobs.vue` editor 仍无条件请求 Admin-only `api.conns.list()`（每加载静默 403 一次，建议按能力跳过）；③ CR-010 CSP 写法。**尚未独立执行**：`cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`、`cargo test --workspace --locked`、GitHub Actions（CI 未 push）、真实浏览器/HANA/Doris/五服务验证。

## 4. 验证证据汇总（可复跑命令）

| 验证 | 命令 / 位置 | 实际结果 |
|---|---|---|
| 前端全量单测 | `cd data2x/web && npm test` | **exit 0，66 files / 725 tests passed**（`lead/vitest-final.log`；CR-005/006 补修后复跑） |
| 前端类型 | `npm run typecheck` | exit 0（`lead/typecheck.log`） |
| 前端 lint | `npm run lint`（`--max-warnings=206`） | exit 0，**0 errors / 183 warnings**（`lead/lint.log`） |
| 前端生产构建 | `npm run build -- --outDir ../data/_testtmp/audit-fix-20261231/lead/dist --emptyOutDir` | exit 0（vue-tsc + vite built，`lead/build.log`） |
| Lead 独立浏览器集成验收 | `node data2x/data/_testtmp/audit-fix-20261231/lead/final-qa.mjs` | **55/55 passed**，0 pageerror（`lead/final-qa.json`、`lead/shots/`） |
| 弹层专项（代理） | `fe-modal/run-fe02-verify.mjs` + `run-fe02-visual.mjs` | 17/17 断言 + 3 视口几何通过（`fe-modal/FE02-verification.md`、`shots/`） |
| 角色/认证（代理） | `fe-auth/run-playwright.mjs` | 57/57（菜单 1/4/14、8 组 403、冷启动恢复、离线 12 导航 me=6 有界） |
| 业务视图 A（代理） | `fe-views-a/verify.mjs` | 42/42（长错误/键盘/防抖/四态/断点/coarse/角色） |
| 业务视图 B（代理） | `fe-views-b/verify.mjs` | 87/87（弹窗脏守卫/保存中/失败聚焦/10 宽度 tabs） |
| 样式/资源（代理） | `fe-css/verify-fe-css.mjs` | 81/81（深色对比度/FE-17 对比度/FE-14 长错误/FE-16/FE-22 模式矩阵/FE-23 网络请求） |
| 任务表单域（代理） | `fe-jobform/verify.mjs` | 8/8（深色横幅对比度 6.01–8.99、aria-invalid、combobox） |
| 静态视觉指标自检 | `node scripts/frontend_visual_metrics_selftest.mjs` | exit 0，5/5 scenarios、21/21 checks（Lead 复跑） |
| Rust 格式 | `cargo fmt --all -- --check` | **exit 0** |
| Rust 编译 | `cargo check -p data2x-server --all-targets` | **exit 0**（Lead 终检 32s；MSVC 14.44.35207 + WinSDK 10.0.26100.0） |
| Rust clippy | `cargo clippy -p data2x-server --all-targets -- -D warnings` | **exit 0**（be-misc 隔离 target 全新编译 9m01s） |
| Rust 队列/租约/CR 定向测试 | `cargo test -p data2x-server --lib --no-fail-fast -- cr002_ cr003_ cr004_ cr007_ cr008_ be03_ be06_ be01_ be08_ be02_ be05_ stopped_run_keeps drive_waits job_active_is_skipped be07_ sync_start_job_active v5_additive` | **20 passed; 0 failed**（`be-queue-cr-tests.log` + `be-queue-cr007.log`）；`engine::lease::` 7 passed；queue 4 / scheduler 2 / resource 2 / db 6 通过 |
| Rust params 测试 | `cargo test -p data2x-server --lib engine::params` | **13 passed; 0 failed**（`db-scripts/cargo-test-params.log`） |
| Rust 建模/路径/系统测试 | `paths::tests` 4 passed；`tmp_cleanup` 2 passed；`write_profiles_0600_atomic_and_failure_cleans_tmp` 1 passed；system 2 用例各通过 | `be-misc` 报告（TEMP/TMP 需指向工作区临时目录，沙箱系统 TEMP 有 os error 5 限制） |
| Python 单测 | `python -m unittest discover -s tools-runtime -p "test_*.py"` | **71 tests OK（1 skipped）**，Lead 复跑 exit 0（`db-scripts/python-unittest.log`） |
| 补数内存 stub 复现 | `python data2x/data/_testtmp/audit-fix-20261231/db-scripts/repro_refresh_table.py` | **32/32 checks PASS**，Lead 复跑 exit 0 |
| Compose 配置 | `docker compose -f docker-compose.split.yml config` | exit 0，`DATA2X_VERIFY_JOBS: all` |
| CI 自检 | `python scripts/e2e/ci_selfcheck.py` | 无 PyYAML exit 2（fail 明确）；有 PyYAML 61 PASS/0 FAIL exit 0 |
| 独立审查 | `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231_INDEPENDENT_REVIEW.md` | 首轮 Request changes（7 Medium + 3 Low，无 Blocker/High）；CR-001~009 补修后聚焦复审见该报告 §9（PT-04） |
| 独立审查补修复验 | 各代理日志：`fe-auth/`（58/58）、`fe-jobform` guard.test 2/2、`db-scripts/python-unittest.log`（71 OK）、`be-queue-cr-*.log`（20 passed + check exit 0） | 见 §3.6 |

## 5. 逻辑关系网收尾（如实记录）

- 已用根任务 `task-ff2adc`（`begin`）登记全部修改/新增/恢复文件（含证据 JSON 与 `.logic-map/audit-ignore.json`）；新增文件由各代理先 `begin --task-id task-ff2adc` 补报。
- 多个代理中途运行过 `verify --task-id task-ff2adc`，返回 **exit 1**：报 36 项提醒，全部位于 `backups/`、`data2x-liquid-glass-demo/`、`data/_testtmp/be-misc-venv` 等备份/实验/临时目录（循环依赖、孤立节点、失效相对引用），无一项指向本次新增/修改的主仓源码缺陷；另有 1 条提示性权限条件（`boot.rs` 的 `ensure_admin` 角色门禁，人工确认符合 BE-09）。
- 已向 `.logic-map/audit-ignore.json` 追加 54 条上述「非正式源码目录」的指纹忽略（保留主仓 2 条 low 孤立节点与 1 条 medium 版本升级提示）；扫描器本身仍不支持路径级排除（这是 PT-08 的剩余项）。
- **最终收尾（14:20）**：以最终文件集（265 个）重新 `begin` 后执行 `verify --task-id task-ff2adc` → **exit 0**（67.44s；体检等级：中危；高危 0 / 中危 1 / 提示 2 / 已忽略 55；已解决 31 项、新增相关提醒 0 项；日志 `data2x/data/_testtmp/audit-fix-20261231/lead/logicmap-verify-final.log`）。中危 1 项为工具版本升级提示，提示 2 项为主仓历史低风险孤立节点（`data2x/_apply_docs.py` 与 `docs/audit/round4-5` 本地脚本），非本次改动引入。
- `naming-todo.json` 当前为 0（用户已确认 19 项命名）。后续若重新全量扫描并出现新的未命名模块，按 `AGENTS.md` 主动列出并请用户选择。

## 6. 未完成/未验证清单与风险（交付边界）

1. **未 push / 未部署 / 未在远端 CI 运行**：PT-01/PT-02 的远端部分需要用户授权（含 GitHub token 的 `workflow` scope 与分支保护）。本次所有结果均为本机验证；生产 140.59 未触碰。
2. **未对真实 HANA/Doris/SQLite 生产数据执行**任何补数、换表、对账、迁移或并发破坏性场景；BE/DB 的并发、SQL 翻译、回滚步骤基于代码路径、单元/集成/stub 验证与文档推演。真实慢上传线程、mock executor HTTP 端到端、生产五容器回滚演练未做。
3. **Rust 全量验证未完成**：`cargo test --workspace` 全量、`cargo clippy --workspace --all-targets --all-features`、`cargo audit`、`docker build` 未在本轮运行（时间/共享 target 锁/沙箱 TEMP 文件删除限制；`dataapi.rs` 墙钟 sleep flake 未改）。定向测试与 `-p data2x-server --all-targets` 门禁通过。
4. **前端范围**：浏览器验收为 Edge/Chromium headless（软件渲染 flat/lite，未走物理 GPU WebGL 折射），未测 Firefox/Safari/真实移动设备/读屏软件/125% 人工缩放；`/jobs/:id` 已有任务整页路由与 Quality/Metrics 满行宽表在 390 的最后一列可达性未单独回归（审计 §8 原有边界）；24（巨型组件拆分）未做。
5. **SEC**：`/api/health` 仍匿名暴露 version/role；`/metrics` 默认未设 `DATA2X_METRICS_TOKEN` 时仍公开（需部署层限制或设置令牌）；容器共享 `/data`/`.d2xkey`、cap_drop/no-new-privileges 未改；未跑 gitleaks 全历史扫描（工具未安装），旧历史凭据风险仍在。
6. **测试与工具**：`frontend_visual_metrics.mjs` 渐变/opacity 近似算法未改；历史 Playwright 脚本未全部退役；逻辑关系网 `verify` 仍非 0（§5）。
7. **文件恢复**：`docs/audit` 恢复的 JSON 为当前工作树未跟踪文件（约 30.2MB），需随本次提交一并 `git add`；未 commit 前不会进入 Git 历史。
8. **独立复审的 Low 级 follow-up**：① `reconcile.rs` 的 `is_error_status` 未计 `DELETE_DONE_RESYNC_SKIPPED`（删后因活动运行跳过补数时 `Out.errors=0`）；② `Jobs.vue` editor 仍无条件请求 Admin-only `api.conns.list()`（每次加载静默 403 一次，建议按能力跳过）；③ `index.html` 条件 preload 的 `document.write` 在启用 CSP 前需迁移/加 hash（CR-010）。三者均不阻断，但建议下一迭代处理。

## 7. 复审跟踪表

55 项逐条状态见 §3；原审计报告 §12 跟踪表已同步为「修复提交/回归测试证据/复审结果/当前状态」的指向本报告摘要。独立审查：首轮 Request changes（无 Blocker/High，7 Medium + 3 Low）→ CR-001~009 补修后复审 **Approve with follow-ups**（仅 CR-010 与 2 项 Low 附注、以及环境未覆盖项为 follow-up），详见 `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231_INDEPENDENT_REVIEW.md` §4/§5/§9。

逻辑关系网最终收尾（2026-12-31 14:20 复跑）：`begin --task-id task-ff2adc` 登记 265 个文件后执行 `verify --task-id task-ff2adc` → **exit 0**（体检等级：中危 · 高危 0 / 中危 1 / 提示 2 / 已忽略 55；已解决 31 项 · 新增相关提醒 0 项；耗时 67.44s，已记入 `.logic-map/changelog.md`；日志 `data2x/data/_testtmp/audit-fix-20261231/lead/logicmap-verify-final.log`）。注：此前代理中途运行 verify 的 exit 1 记录仍如实保留；最终复检通过是因为补齐了 `.logic-map/audit-ignore.json` 的 54 条基线噪音忽略并以最终文件集重新登记；主仓 2 条 low 孤立节点与 1 条 medium 版本提示作为非阻断提醒保留（其中 1 条为 `boot.rs` 的 `ensure_admin` 角色门禁，人工确认符合 BE-09）。
