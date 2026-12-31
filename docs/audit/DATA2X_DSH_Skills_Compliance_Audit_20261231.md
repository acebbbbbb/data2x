# DATA2X 项目对 `.dsh/skills` 规范符合性审查与差异总结报告

> 审查日期：2026-12-31（Asia/Shanghai）  
> 审查角色：只读代码审查 + 独立测试工程验证（未修改任何生产代码、测试代码或配置文件）  
> 特别重点：前端页面的设计与实现（`frontend-engineering` + `frontend-visual-qa`）  
> 工作区根目录：`E:\SW Upload\DATA2X Project`（下文所有代码路径均以该目录为基准的相对路径表示）
>
> **整改状态更新（2026-12-31）**：已按本报告完成复验与修复（44 fixed / 9 partial / 2 not fixed），逐项状态、改动、命令结果与证据见 `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231_REMEDIATION.md`，§12 跟踪表已同步；§1–§11 保留为审查时点（HEAD `ae5bf74` + 未提交 0.13.0 工作树）的快照，不代表当前工作树状态。

---

## 1. 审查信息

### 1.1 审查对象与基线

| 项 | 实测事实 | 证据 |
|---|---|---|
| 主审项目 | `data2x`（Vue 3.5 + Vite 6 + TypeScript 前端；Rust 2021 / Tokio / axum / sqlx 后端 workspace，6 个 crate；元数据库 SQLite；源库 HANA/MySQL，目标 Doris；兼容旧 SeaTunnel 引擎） | `data2x/Cargo.toml`、`data2x/web/package.json` |
| Base commit / branch | 已提交基线 `main` @ `ae5bf74`（`ae5bf749d9187b769f8182e075aecfe9a25c5085`）；远端基线 `origin/main` @ `107aa3c` | `git rev-parse HEAD`、`git ls-remote origin refs/heads/main` |
| Head / 被审状态 | `main` 当前工作树 = HEAD `ae5bf74` + 21 个已修改跟踪文件 + 2 个未跟踪文件（后端 0.13.0 未提交改动）；前端 `web/` 无未提交修改，故前端被审 Head 即 `ae5bf74` | `git status --short`、`git diff --stat`（`data2x/`） |
| 远端同步状态 | `origin/main` = `107aa3cfb70f6e99250665432d838e73f93f688d`（经 `git ls-remote origin refs/heads/main` 远端实时查询核实，非陈旧本地引用），本地 `main` **领先 15 个提交未 push** | `git ls-remote`、`git rev-parse origin/main` |
| 未提交工作树 | 审查时 21 个跟踪文件修改 + 2 个未跟踪文件（`data2x/crates/data2x-server/src/engine/queue.rs`、`data2x/docs/CHANGES_V0130.md`），`git diff --stat` 为 **+1027 / −338**。**前端 `data2x/web` 工作树干净**（HEAD 即 `ae5bf74`）；后端工作树属于逻辑关系网中登记的另一在途任务 `task-fd4757`（调度静默窗口/补数闸门） | `git status --short`、`data2x/.logic-map`（外层 `.logic-map/activity.json`） |
| 生产运行对照 | 远端 `http://192.168.140.59:8787/api/health` 只读 GET 实测 HTTP 200，返回 `{"ok":true,"db":"ok","role":"control","version":"0.13.0"}`。`reports/liquid-glass-formal-integration-20261223/LOGIN-BOOT-FLASH-20261231.md` 记录生产控制面镜像 `data2x:20261231-login-boot-fix` 为“`FROM data2x:20261231-r3` → 仅替换 `/app/web/dist` → 未重编 Rust” | curl 只读探测；该报告“生产部署”节 |
| 后端审查代码时点归属 | 当前磁盘上 `runner.rs`、`queue.rs`、`scheduler.rs` 最后修改时间分别为 `00:50`、`00:41`、`00:22`，`refresh_table.py` 为 `07:47:02`、`verify_sync.py` 为 `07:47:36`，均早于 `build_20261231-r3.log`（`07:48:47`）和 `CHANGES_V0130.md`（`07:55:58`）记录的三次发布。因此本报告审查的后端工作树源码与 r3 构建输入在文件时点上一致，但由于**未形成 commit**，仍无法用 git SHA 精确证明镜像内源码字节一致 | 文件 `LastWriteTime`、`data2x/docs/CHANGES_V0130.md` |

### 1.2 纳入与排除范围

- **纳入主审**：`data2x/` 当前工作树源码（明确区分“已提交 HEAD 存量问题”与“未提交 0.13.0 改动问题”）、`data2x/tools-runtime/`（受 Git 追踪且进入 Docker 镜像）、Docker/compose/quadlet 配置、`data2x/docs/`、`data2x/scripts/`、外层 `AGENTS.md`、`.logic-map` 扫描产物与工作区治理结构、`reports/` 下既有审查/验收报告。
- **不作为产品代码主审对象，但作为工作区治理问题分析**：同级 `data2x-liquid-glass-demo/`（git worktree，分支 `experiment/liquid-glass-layout-calibration`）、`backups/data2x-before-liquid-glass-20261223T065418Z/`、`data2x_baseline_r3/`、`data2x_r4_after_dist/`、`data2x_r4_baseline_dist/`。它们与当前 `main` 存在大量重复副本或无共同祖先历史，会显著干扰自动体检。
- **仅抽样、未逐行全审**：`data2x/crates/data2x-server/src/api/` 下部分治理统计模块的全部动态 SQL 细节、`native.rs` CSV/spool 底层格式与分片算法细节、`perf-core.ts`/`perf-runtime.ts` 诊断算法内部、GLSL 着色器数学、外层 `tools/` 下非镜像运维脚本、`ddl/` 历史 DDL 脚本。

### 1.3 规格基准（已全部完整读取）

已逐行读完 `.dsh/skills/` 下全部 **8 个 SKILL.md 和 5 个 references 文件**，并遵守 `AGENTS.md`：

1. `sdd-engineering-agent/SKILL.md`（v1.1.0）及 `references/{quality-gates,skill-routing,artifact-templates}.md`（其中 `artifact-templates.md` 用于核对产物约定）
2. `frontend-engineering/SKILL.md`（v1.0.0）
3. `frontend-visual-qa/SKILL.md`（含 §2 判定标准、§3–4 流程与 CSS 约束、§5 三个截图示例、§6 DoD、§7 汇报格式）
4. `code-review/SKILL.md`（v1.0.0）及 `references/review-report-template.md`
5. `test-engineering/SKILL.md` 及 `references/test-plan-template.md`
6. `rust-engineering/SKILL.md`（v1.0.0）
7. `database-engineering/SKILL.md`（v1.0.0）
8. `security-audit/SKILL.md`（v1.0.0）

补充参考了项目自身的 `data2x/docs/audit/*` 7 轮报告、`data2x/docs/CHANGES_V0130.md`、`reports/liquid-glass-formal-integration-20261223/` 与 `reports/frontend-review-20261218/` 报告（作为历史声明与证据核查对象，而非默认真相——遵循 `frontend-engineering` 与 `SDD 3.1` “以代码与可执行行为为证据，不从 README/报告推断已实现能力”）。

### 1.4 审查方式与独立性声明

- **审查组织**：1 个主 Agent 统筹并执行命令、构建和真实浏览器验证 + 3 个未参与该项目实现的子 Agent 分别做只读专项审查（前端工程/视觉 QA、后端/数据库/安全、SDD/测试/证据链）。主 Agent 对子报告中的关键结论逐条回查了原始代码行，并对所有疑似前端视觉/交互问题执行了真实浏览器复核或明确降级标注。
- **独立性限制（如实声明）**：子 Agent 与主 Agent 属于同类大模型的独立上下文实例，**不等同于人类团队复审，也不是跨模型独立审查**。本审查符合 `code-review` 与 `quality-gates` 对“独立审查者 vs 单 Agent 自检”须如实区分的要求。
- **只读边界**：未修改 `data2x` 内任何受版本控制或源码文件；未做 git 写操作；未触碰 `140.59` 生产登录、数据或容器；未对任何真实 HANA/Doris 发起同步/写操作。所有临时测试数据库、构建输出目录、截图、测试脚本与日志均隔离在 `data2x/data/_testtmp/dsh-audit-20261231/`（该目录本就为临时测试区并被 `.gitignore` 与证据指纹排除）。
- **执行过程透明说明**：审查开始时排查命令参数时曾误运行一次 `node .logic-map/audit-runner.mjs --help`（该脚本不识别 `--help`，默认执行了 `scan`），更新了 `.logic-map` 自身的快照与报告文件（未触碰产品代码）；本报告第 8 节引用的逻辑关系网数据即来自该次及后续只读核验。此外，前几次 Rust C 依赖编译失败是沙箱环境与 `cmd` 重定向引号问题，修正环境后已拿到真实编译/静态检查结果（详见第 6 节）。

---

## 2. 总体结论

- **审查结论**：**`Request changes`（不建议将当前状态视为符合 `.dsh/skills` 放行标准的基线）**
- **核心判断**：
  1. **前端基础工程能力与视觉门禁已有明显成效，但尚未形成“全站、全状态、全角色、全断点”的一致闭环。** 项目已有设计 token、`v-sheet` 弹窗指令、JobForm 草稿与多标签协调、列表 seq+Abort 防竞态、虚拟列表和软件渲染降级等扎实建设；Skill §5 点名的三个历史视觉问题（调度频率折行、Webhook 表格操作列对齐、模型工具栏）在本次**真实浏览器几何实测与截图复核中全部通过**。但独立审查与本次复测发现：**深色系统下部分草稿/错误横幅对比度低至约 1.03:1**、**弹窗双栈导致离开确认框 Esc 失效且 Shift+Tab 卡死**、**表格行 `role="button"` 吞掉内部编辑/删除按钮的键盘激活**、**多个核心表单弹窗无脏状态确认且保存中可关闭**、**403/viewer 角色无权限引导**、**断网恢复缓存中毒**、**长错误胶囊横向冲出屏幕被硬裁切**等仍实际存在。
  2. **最严重的问题在发布基线与质量门禁（流程合规维度），且直接放大代码风险。** 生产 `0.13.0`（含 SQLite schema v5 迁移、持久化资源队列、租约派发与线上 `DELETE+INSERT` 补数）据项目自身文档记录是从**未提交、未推送、未走 CI、无独立 diff 审查记录**的工作树构建上线；当前工作树源码与 r3 构建输入在文件修改时间上吻合，但 git 中没有任何提交能代表它（HEAD 的 `Cargo.toml` 仍为 `0.12.9`）。同时 `main` 与 `origin/main` 无 CI、无分支保护，历史改写与证据精简使 Round 4–7 strict 报告在当前 `main` 下无法按原路径复核。
  3. **本次在当前工作树源码中确认的多个后端/补数 High 级缺陷具有明确数据破坏或错误放行路径**（手动停止后未等线程退出即释放资源锁导致并发混写、control 越界本地派发与对账删行竞态、补数脚本源类型识别恒失效后跳过行数校验换表、`truncate_before` 误放行导致单表重灌清整表、撞 PENDING 篡改优先级绕过维护窗口等）。其中涉及的脚本进入 Docker 镜像、相关 Rust 源文件 mtime 早于 r3 构建时间，风险不是纯理论假设。
  4. **测试“不造假”的底线值得肯定，但测试覆盖结构与改动风险不匹配。** 本次实测前端 `typecheck` 通过、`vitest` 603/603 通过、隔离生产构建通过、两套项目自带 Playwright 审计自检通过、`cargo check --workspace --all-targets` 通过、`sec01_startup` 集成测试 4/4 通过；但 `cargo clippy --workspace --all-targets -- -D warnings` 和 `cargo fmt --all -- --check` 实测失败。`cargo test --workspace --lib` 实测 **exit 101（326 passed / 103 failed / 1 ignored）**，逐条 panic 归因后 101 项属于本轮沙箱环境的文件删除 I/O 拦截（94 个 `SQLITE_IOERR_DELETE` + 7 个 `os error 5 PermissionDenied`，非沙箱普通终端尚待重跑确认），其余 2 项分别暴露真实的测试隔离缺陷 `PT-10` 与清理错误吞没问题 `BE-11`。同时队列核心改动几乎只补了时间窗口纯函数测试，大量 High 级并发/集成逻辑缺陷正是测试盲区漏检的直接证据。

### 2.1 差异统计（按本报告独立 Finding 编号计数，同一根因不跨域重复计数）

| 领域 | 对应 `.dsh/skills` | Blocker | High | Medium | Low | 小计 | 审查结论 |
|---|---|---:|---:|---:|---:|---:|---|
| 前端设计与实现（FE） | `frontend-engineering`、`frontend-visual-qa`、`code-review` | 0 | 4 | 16 | 6 | **26** | Request changes |
| 流程、测试、审查、CI 与证据链（PT） | `sdd-engineering-agent`、`test-engineering`、`code-review`、`security-audit` | 1 | 3 | 4 | 2 | **10** | Request changes |
| 后端并发与 Rust 工程（BE） | `rust-engineering`、`code-review` | 0 | 3 | 5 | 3 | **11** | Request changes |
| 数据库、迁移与补数脚本（DB） | `database-engineering`、`security-audit`、`code-review` | 0 | 2 | 4 | 0 | **6** | Request changes |
| 安全暴露面与容器边界（SEC） | `security-audit` | 0 | 0 | 0 | 2 | **2** | Approve with follow-ups（专项低风险残余） |
| **合计** | | **1** | **12** | **29** | **13** | **55** | **Request changes** |

> 评级标尺统一采用 `code-review/SKILL.md` §4：Blocker = 核心流程不可用/严重数据破坏泄露/可直接利用重大安全问题或发布放行根本缺失；High = 重要功能错误、显著数据不一致、高概率严重故障；Medium = 有明确触发条件的局部功能缺陷、兼容性或显著维护风险；Low = 影响有限但有实际收益的健壮性/可维护性问题。严重级别与置信度分开标注。

---

## 3. 已确认符合规范的主要方面（证据核实，非套话）

### 3.1 前端已落地且值得保留的能力

1. **设计 token 与全局无障碍基础真实存在并被大量使用**：`data2x/web/src/styles/glass.css` 定义了约 106 个 CSS 自定义属性（控件高度 `--ctl-h`/`--ctl-h-sm`、圆角、字号、z-index 等），主样式表中 `var(--*)` 调用约 502 处；浮层 z-index 走 `--z-*` token，未发现 `z-index: 9999` 类魔法数。全站 `:focus-visible` 焦点环、`prefers-reduced-motion`、`prefers-reduced-transparency`、`forced-colors`、`html.flat`/`html.lite` 降级体系齐全（`glass.css:66-158, 944-1080, 1107-1113`）。
2. **抽查的 `outline: none` 基本都有焦点补偿（排除误报）**：`.input`、`.app-select-opt`、`.vrow`、`.sql-input`、`.dhc-combo-search input`、`.dhc-table-search input`、`.hsearch-in`、`.builder-title`、`.node` 等去掉原生 outline 后，均有对应的 `:focus-visible` 或父容器 `:focus-within` 轮廓/描边（例如 `JobsVirtualList.vue:750-753`、`glass.css:503`、`SqlEditor.vue:159`、`Lineage.vue:343`）。键盘实测桌面连续 22 步 Tab，**22/22 焦点元素均有 `outline: solid 2px` 且位于可视区内**；首步 skip-link 在 0.16s 过渡后实测落位 `top=10px`、`transform: none`（`App.vue:556-563`）。
3. **弹窗与导航可访问性基建较完善**：`v-sheet` 指令（`data2x/web/src/lib/sheetDirective.ts`）为全站 14 处弹层统一补充 `role="dialog"`、`aria-modal`、`aria-labelledby`、初始焦点、关闭焦点归还、Tab 循环和祖先路径外兄弟节点 `inert`，并特意保留 `#d2x-live` 与 `.sf-toasts` 播报/关闭能力。`JobsModal` 对**同为 JobsModal** 的嵌套预览/DDL 弹层有 `modalStack` 只响应最顶层的机制（`JobsModal.vue:23-60`）。`App.vue` 移动抽屉有焦点陷阱、跨断点焦点迁移、守卫取消时不误关抽屉、`inert` 与“跳到主要内容”链接；自绘原生 select 替代层 `selectMenu.ts` 支持 ↑↓/Home/End/PgUp/PgDn/首字母/Esc 且 Esc 不穿透外层弹框。
4. **表单/保存/草稿与离开保护在任务域做得很深**：`JobForm` 同时供整页 `JobDesigner` 与弹框 `JobDialog` 复用（单一事实来源）；草稿 key 含用户作用域与 page/dialog 模式隔离，IndexedDB 事务完成后才标记“已保存到本机”，有 Web Locks + 租约心跳 + `BroadcastChannel` 多标签协调、接管前比对服务端版本；保存冻结提交快照、主体/依赖/试跑分项结果不混报，部分成功（`meta.ok === false`）不关闭弹框（`JobDialog.vue:51-57`）。全局反馈使用 `confirmDialog` 替代原生 `confirm/alert`，全 `src` 无 `window.confirm`/`alert(` 和 `v-html`（降低存储型 XSS 面）。
5. **列表大数据、分页与防竞态主干工程扎实**：Jobs 组游标分页、虚拟列表窗口化 + `ResizeObserver` 动态行高 + 锚点补偿 + 聚焦行 pin + `aria-posinset`/`aria-setsize`；Jobs/Runs 列表有 `AbortController` + 单调 `loadSeq` generation 防过期响应（`useJobsListModel.ts`、`useRunsHistory.ts`）；Runs 明确拒绝把 503 `source_unavailable` 的部分数据伪装成完整结果。`Modeling` 有会话令牌防过期写回、保存基线只推进到提交文本、切换/新建/关闭前统一 dirty 守卫；`Settings.vue:721-729` 的“加载中/加载失败/真空”分支是良好范本。
6. **性能与渲染降级意识到位**：路由全部懒加载（`router.ts:8-27`）；内容卡保持不透明 surface 不做“玻璃套玻璃”；`rendererTier.ts` 检测软件渲染器后主动 `loseContext()` 释放探测上下文并在挂载前降级；WebGL `GlassRenderer` 按需重绘、监听 context lost 回退 CSS、`destroy()` 完整解绑（`glass/renderer.ts`、`App.vue:332-369`）。
7. **LGD 浅色主题统一与首帧防闪修复经代码和报告交叉印证**：`index.html` 静态写入 `data-ui="lgd"` 并新增 `themeBootstrap.test.ts` 回归守卫，避免挂载前先闪旧冷蓝主题；主入口 bundle（`index-BE95z9kX.js` 232,760 B、`index-DUPSWaBh.css` 60,796 B）与当前源码构建一致。

### 3.2 后端、数据库与安全已确认的有效防护

1. **Rust 代码与 panic/异步基础纪律好**：`unsafe` 全仓 **0 处**、`unreachable!` 0 处；非测试路径的 `.unwrap()` 经逐处核对仅 2 处且有明确前置非空不变量（`modeling.rs:542`、`engine/source.rs:239`）。`engine/runner.rs:527-570` 把执行放进内层 `tokio::spawn` 并在外层处理 `JoinError` 后统一清理 native 状态、running 映射、gate、租约和 permit，避免单次 panic 把任务永久卡死在“运行中”。同步 HANA 调用多数放在独立 OS 线程或 `spawn_blocking`（个别例外见 BE-09）。
2. **认证、会话、授权与内部接口边界扎实**（本次未发现服务端未授权绕过、可直接利用的 SQL 注入或 RCE；不等于证明零漏洞）：
   - `api/auth.rs:173-221` + `api/policy.rs` 集中策略表按 `MatchedPath`+方法匹配，未登记默认 403、未知角色拒绝，非 `/api/` 路由须显式 `Public` 且有测试约束；editor/viewer/admin 权限矩阵有单元测试。
   - 口令 PBKDF2-HMAC-SHA256 10 万迭代 + 16 字节随机盐 + 常数时间比较；强口令规则（≥12 字符、弱片段/连续序列/账号名检查）；会话只存 `sha256:` 摘要，改密/重置清旧会话；Cookie `HttpOnly; SameSite=Lax`；登录错误统一文案 + 不存在账号 dummy PBKDF2；限流只在显式可信代理链解析 XFF，防伪造绕过。
   - `DATA2X_AUTH=off` 被硬性限制在 `DEV_MODE=1` + 单体 + loopback，否则拒绝启动；内部令牌 `InternalAuth` 提取器在解析 body 前返回 401，且令牌强度与常量时间比较严格；CORS 默认同源、拒绝 `*`、严格校验 origin 格式。
3. **SQL 注入与凭据保护主链路可靠**：HANA 标识符双引号翻倍、Doris/MySQL 标识符反引号翻倍（`quote_ident`）、字符串字面量同时处理反斜杠/引号/NUL/CR/LF/Ctrl-Z（`sql_literal.rs`），用户参数值走 `?` 绑定或方言转义；元数据库迁移在 `BEGIN IMMEDIATE` 事务中执行、外键开启、`add_col!` 先参数化查 `pragma_table_info` 再 ALTER、拒绝降级（`db.rs:655-887`）。连接密码 AES 加密落盘、`.d2xkey` 用 `create_new(true)` 原子创建 + Unix 0600 + `sync_all` 处理多进程首启竞争。
4. **外联与数据接口安全**：源库 TLS 默认 `verify-full`；Doris Stream Load 307/308 重定向严格校验 scheme 不降级、拒绝 userinfo 欺骗、host:port 必须在 FE 或显式白名单内且重建 PUT URL 不沿用外部 path/query（`engine/doris.rs:641-753`）；Data API 强制只读账号实测校验、凭据变更使缓存 key 失效、`max_rows` 下推子查询 `LIMIT`、查询 deadline 包裹；API Key 只存 sha256，MCP 批量每条子请求独立鉴权计费；建模台模型名白名单正则防路径遍历、`Command::new().args()` 无 shell 执行且 30 分钟 kill 超时；容器非 root（UID 10001）、无 `privileged`/docker.sock 挂载。

### 3.3 测试与流程上值得肯定的诚实底线

- 前端单测无 `.skip`/`.todo` 刷绿、无 `expect(true).toBe(true)` 恒真断言；扫描到的 `if (...) return` 前置均有状态断言（TS 类型收窄惯用法）。Rust 唯一 `#[ignore]` 位于 `engine/backup.rs:2931`，是需显式指定 3 个目录环境变量的手工恢复演练，理由清晰合理。
- Round 5/6/7 报告如实保留了测试失败日志（如 `rust-round5-final-lib-test1-flake.log` 406 pass/1 fail、Round 6 隔离重跑 `dataapi` deadline 仍 1.707s 失败），明确写明“不得把最终 attempt2 pass 写成 attempt1 也 pass”，INP 指标 `NOT_MET` 也未包装成达标（`round7-ci-run.md` 如实记录 CI 因 token 无 `workflow` scope 被 GitHub 拒绝、`ci_passed=false`、分支保护 404）。
- 2026-12-24 瘦身时保留了完整本地备份：`backup/pre-slim-20261224` 分支的祖先提交 `b8f9f1f` 含 917 个 `.gz` 原始证据；仓库外 `data2x-pre-slim-20261224.bundle`（833,001,703 B）经 `git bundle verify` 通过（“records a complete history”）。历史数据**没有彻底丢失**，问题在于默认 `main` checkout 下不可直接复核（见 PT-03）。
- 近期 UI 验收报告（如 `LOGIN-BOOT-FLASH-20261231.md`）的本地证据截图/日志/JSON 在报告目录中基本齐全（25 个本地链接中除 6 个写成 `App.vue:110` 带冒号行号导致普通 Markdown 链接解析失败的链接外，其余文件均存在），并做了延迟 JS 的 A/B 因果对照、限速冷缓存、逐帧像素审计，且如实写明 SwiftShader 非物理 GPU、Firefox/Safari 未测等边界。

---

## 4. 前端页面设计与实现符合性详查（重点）

### 4.1 真实浏览器视觉验收总览（本轮实际执行）

**测试环境说明**：使用本机已有的 `data2x/target/release/data2x.exe`（2026-12-24 构建，自报版本 `0.12.9`）托管本轮从当前前端源码隔离构建的 `dist`（构建命令 `npm run build -- --outDir ...` 退出码 0，产物 hash 与现有 4173 预览服务一致）。后端配置完全隔离：`DATA2X_DB` 指向 `_testtmp/dsh-audit-20261231/db/data2x.db` 一次性空库、`DATA2X_DBT_DIR` 指向临时目录、`DATA2X_ADDR=127.0.0.1:18877`、`DATA2X_DEV_MODE=1`、`DATA2X_AUTH=off`、`DATA2X_ENABLE_CRON=off`，不连接任何真实外部数据源。浏览器为 Edge `159.0.4402.78`（headless，`--disable-gpu`，与项目自带 `frontend_audit_selftest.mjs` 相同的浏览器参数）。

> 数据填充策略：空库真实后端响应用于“初始/空态/真实错误”；对于需要有数据才能渲染的表格/工具栏/角色/慢响应/500 场景，使用 Playwright `page.route` **在浏览器内存中拦截响应**构造长文案、正常列表、403、500 与延迟响应（所有非 GET `/api` 请求在测试上下文中统一兜底 mock，不向任何真实后端写数据）。

#### 4.1.1 Skill §5 点名问题与核心布局门禁复核结果

| 检查项（Skill 条款） | 实测方法/视口 | 实测数值与结果 | 结论 |
|---|---|---|---|
| 5.1 调度频率四选项（每 15 分钟/每小时整点/每天 03:10/仅手动）不孤立掉行、选中态完整 | 整页 `/jobs/new` 视口宽 1600→390 共 23 档；弹框 `JobDialog` 视口宽 1440→360 共 19 档，读取 `getBoundingClientRect` 与 `scrollWidth/Height` | 整页默认 `display:grid` 单行 4 项；≤480px 等窄宽度为 `[2,2]` 2×2 网格（`@container ≤304px` 与断点规则生效）。弹框中 1440–1024 因 980px 弹框侧卡内宽为 300px 走明确 2×2 网格（两行 `top` 差 32px，按钮等高）；1024 以下展开单栏后容器宽 326–896px 均单行放下；390px 容器宽 306px 时四按钮宽 `[71.6, 76, 72.7, 52]` 总宽约 272px 加间距仍可单行容纳；≤380px 容器宽 ≤296px 又切回 2×2。**所有 42 档均无 3+1 孤立掉行、无按钮文本裁切（`sh=ch`、`sw=cw`）。** | **符合（已视觉/几何验收）** |
| 5.1 选中态背景/圆角/边框/焦点环不被父容器裁切 | 1440 整页聚焦首个选中 `.seg.on` | 容器 `overflow: visible`、圆角 999px；按钮外框距容器四周内缩 4px；按钮 `outline: 2px solid`、offset 2px 完整可见；`box-shadow` 完整 | **符合** |
| 5.1 “调度与启用”标题、副说明与下方控件间距 | 1440 截图 `sweep-job-new-1440x900.png` + DOM 几何 | 标题与说明文字自然流完整显示，副说明无遮挡，与分段选择器有明确间距；左侧“目标连接（Doris）”标签、下拉框、辅助说明纵向节奏一致 | **符合** |
| 5.2 Webhook 表格（当前文案为“发测试 / 停用 / 编辑 / 删除”，示例中的“发送测试”现为“发测试”） | Playwright 注入 2 行超长中文名+备注、超长 URL 渠道数据，视口 1440/1280/1024/768/390 | 4 个按钮统一 `btn btn-sm`：每行按钮高度差 **0px**、按钮间中心线一致；状态胶囊中心与按钮中心差 **0.43–0.53px**（远优于 ≤2px 阈值）；表头与数据列起点差 **0px**；URL 列 `text-overflow:ellipsis` 且带完整 `title`（长 111–112 字符），省略生效；768/390 下外层 `.tbl-scroll` `overflow:auto`（如 390 视口 `clientWidth=314, scrollWidth=860`），操作列在横向滚动区内可达，页面级 `document.documentElement` 横向溢出为 false | **符合（已视觉/几何验收）** |
| 5.2 模型工具栏（新模型名输入框 + 新建 / 构建全部 / dbt test） | 注入 `ready:true` 建模状态与模型列表，视口 1440→360 共 16 档 | 1440–820：单行 4 控件，同行高度差 **0px**、中心线差 **0px**，`flex-wrap` 计算值为 `nowrap`；≤800：明确换行为 `[1,3]`（输入框独占第一行、3 个按钮第二行），每一行内部高度差与中心线差均为 **0px**（属于有设计意图的整体分组换行，不是最后一个按钮孤立掉行）；所有 16 档页面横向溢出为 false；禁用态（`新建` 在未填名称时 disabled）正常呈现 | **符合（已视觉/几何验收）** |
| 其它分段选择器在 390 的折行 | 60 组路由×视口 sweep 中扫描 `.segmented` 多行实例 | 仅 3 处在 390 为多行：`job-new` 的 `jf-cronseg`、`runs` 的 `hseg`、`dataapi` 的 `dapi-tabs`，**三者计算样式均为 `display:grid` 且行分布均为 `[2,2]`**（明确 2×2，符合 Skill 2.6） | **符合（已验收宽度内）** |
| 全站页面级横向溢出、可见 h1、非省略文本裁切 | 15 个静态业务路由（除动态 `/jobs/:id` 与 bare `/login` 外全部）× 4 视口（1440×900、1280×800、1024×768、390×844）= **60 组**，全部加载成功 | 页面级横向溢出 **0/60**；可见 `h1` 缺失 **0/60**；带 `overflow:hidden/clip` 且无 ellipsis+title/aria-label 的非省略裁切在**空数据正常态**下为 **0 项**（注意：注入长错误/长文案后的异常态有裁切，见 FE-14、FE-15） | **部分符合（正常空态通过，异常长文案见 Findings）** |
| 工具栏同行中心线与尺寸一致性 | 7 个页面（dashboard/jobs/modeling/job-new/notify/settings/dataapi）× 1440/1280/1024，按 `top` 差 <3px 严格分“同一行”后比较 | 同行控件组中高度差 >2px 或中心线差 >2px 的组为 **0**（多行换行的组逐行分别比对，没有把跨行高度差误判为错位） | **符合（已测工具栏）** |
| 登录页响应式、短高度、125% 缩放等效视口 | 1440×900、1280×800、1024×768、1152×720（DPR 1.25 模拟 Windows 125% 缩放布局宽度）、1280×600（矮屏）、390×844、320×640 共 7 档（拦截 `/api/auth/me`、`/api/overview` 返回 401 进入真实登录页） | 7 档全部：`login-card` 底部、登录提交按钮底部、页脚底部均在首屏内可见，`.login-page` `scrollHeight === clientHeight`（无内容被固定高度压住），页面横向溢出为 false（`docW` 均等于视口宽） | **符合（已视觉/几何验收）** |
| 键盘 Tab 焦点可见性（桌面外壳） | 真实 `page.keyboard.press('Tab')` 连续 22 步读取 computed style 与 rect | 22/22 焦点元素 `outline-style: solid`、`outline-width: 2px`；skip-link 在过渡结束后完整落在 `top:10px`；无焦点掉入隐藏折叠抽屉或屏幕外不可见区 | **符合** |

#### 4.1.2 已落盘截图（用于人工视觉复核的证据）

均位于 `data2x/data/_testtmp/dsh-audit-20261231/shots/`：
- 正常空态多页面：`sweep-dashboard-1440x900.png`、`sweep-jobs-1440x900.png`、`sweep-job-new-1440x900.png`、`sweep-jobs-390x844.png`、`sweep-job-new-390x844.png` 等（共 30 余张）。
- 缺陷与状态证据：`jobdialog-leave-confirm-before-esc.png`、`p3-err-connections.png`（长错误胶囊出屏被硬切）、`p2-viewer-jobs.png`（viewer 全菜单与空数据表象；真 403 修正复测截图为 `p4-viewer-real-403.png`）、`p2-notify-1440.png`/`p2-notify-1024.png`/`p2-notify-390.png`（Webhook 长文案）、`p2-model-tools-1440.png`/`p2-model-tools-800.png`/`p2-model-tools-390.png`（模型工具栏）、`login-390x844.png`、`login-1280x600.png`、`p2-lineage-dark.png`、`p3-dark-probes-dialog.png`。

---

### 4.2 前端 Findings（FE-01 ~ FE-26）

> 每条标注验证状态：【浏览器已复现】= 本轮真实 Edge 渲染/DOM 行为实测确认；【代码确定】= 代码路径与规则确定，未做对应浏览器场景复现或标明待复核部分。

### FE-01 — 深色系统偏好下草稿/持久化/错误横幅“深底深字”，对比度低至约 1.03:1
- **Severity**：High　**Confidence**：High　**状态**：【浏览器已复现（computed style + 正确 scoped 属性探针）】
- **Location**：`data2x/web/src/styles/liquid-glass.css:41-52`（LGD 锁浅色 token 与 `color-scheme: light`）；`data2x/web/src/components/jobs/JobDraftBanner.vue:379-405`；`data2x/web/src/components/jobs/jobForm.css:887-899`（dialog 模式 `.jf-banner`/`.jf-persist` 未被后置整页浅色规则覆盖的部分）
- **Trigger / Preconditions**：操作系统开启深色模式（`prefers-color-scheme: dark`）；JobDialog 或整页 JobForm 显示草稿冲突/锁定横幅（`.jdb`）、保存错误横幅（`.jf-banner.err`）或本地持久化状态条（`.jf-persist--dirty`）。
- **Problem**：`liquid-glass.css` 在 `html[data-ui="lgd"]` 下把 `--ink`/`--ink-2`/`--muted` 锁成浅色主题的深色字（如 `--ink: #232a25`）并设置 `color-scheme: light`，意图是“锁回浅色避免暗色漏入”。但组件 `<style scoped>` 内的 `@media (prefers-color-scheme: dark)` 规则仍把横幅背景改成深蓝/深棕/深红渐变，形成“LGD 深色字 + 组件暗色底”的错配。
- **Impact**：草稿冲突/多标签接管提示和保存失败原因几乎不可读，用户可能在未看清冲突风险的情况下覆盖或丢弃编辑内容（直接影响草稿数据安全决策）。
- **Evidence**：
  - 浏览器在 `colorScheme:'dark'` 上下文打开 `/jobs` 并挂载 `JobDialog` 加载对应 chunk CSS，用从真实 CSSOM 匹配规则提取的 `data-v-*` 属性挂载与模板同构的元素，读取真实 `getComputedStyle` 颜色与渐变 stop 合成对比度：
    - `.jdb.jdb--conflict`（背景计算值 `linear-gradient(rgba(67, 52, 24, 0.94), rgba(48, 38, 18, 0.9))`）：`.jdb-title` 文字 `rgb(35,42,37)` 对比度 **1.34–1.46:1**；`.jdb-msg` 文字 `rgb(59,71,63)` 对比度 **1.04–1.13:1**（要求 ≥4.5:1）。
    - `.jf-banner.err`（背景 `rgba(74,28,38,.92)→rgba(54,22,30,.88)`）：`.jf-banner-msg` 文字 `rgb(35,42,37)` 对比度 **1.28–1.30:1**（根元素自身文字色 `rgb(154,63,64)` 也仅 **1.70–1.73:1**）。
    - `.jf-persist.jf-persist--dirty`（背景 `rgba(67,52,24,.92)→rgba(50,39,18,.88)`）：`.jf-persist-text` **1.45–1.55:1**，说明文字色 **1.03–1.04:1**。
  - **已排除的子项误报**：fe-review 曾推测 `Runs.vue` 的 `.hsearch` 深色聚焦会出现 `#0e172b` 深底，但本轮在 `colorScheme:'dark'` 下实测 `.hsearch` 聚焦时 computed `backgroundColor` 为 `rgba(255, 255, 255, 0.06)`（在浅色 LGD 底上仍是浅底），文字 `rgb(35,42,37)` 可读，**不将 Runs `.hsearch` 列为已确认缺陷**。`DataHealthContractEditor` 的同类 dark 组合框规则属代码层风险，本轮未对带正确 `data-v` 的可见实例复测，标注“待浏览器复核”。
- **Recommended fix**：既然产品决策是 LGD 全站 light-only，应在 `html[data-ui="lgd"]` 作用域内系统清理或显式覆盖所有组件级 `@media (prefers-color-scheme: dark)` 自定义背景（使用包含真实类名的非 scoped 高优先级覆盖或移除组件内残留 dark 背景规则），而不是只覆盖 `.card/.input` 通用类；同步删除已不生效的 `glass.css` dark token 死代码，保留单一的显式暗色策略。
- **Required verification**：浏览器 `colorScheme:'dark'` 下对 Jobs 草稿冲突/接管横幅、弹框保存失败横幅、本地持久化条、契约编辑器下拉面板逐一截图，并断言实际文本合成对比度 ≥4.5:1。

### FE-02 — `JobsModal` 私有 window 捕获栈与全局 `v-sheet` 确认框栈割裂，导致 Esc 失效、Shift+Tab 焦点卡死
- **Severity**：High　**Confidence**：High　**状态**：【浏览器已复现】
- **Location**：`data2x/web/src/components/jobs/JobsModal.vue:23-69`；`data2x/web/src/components/jobs/modalStack.ts:8-23`；`data2x/web/src/lib/sheetDirective.ts:84-110`；`data2x/web/src/lib/feedback.ts:87-114`；`data2x/web/src/components/jobs/useJobLeaveGuard.ts:107-160`
- **Trigger / Preconditions**：打开任务弹框 `JobDialog`（内部是 `JobsModal`），修改任务名使其 dirty，点底部“取消”弹出“放弃未保存的修改？”确认框（此时确认框用 `v-sheet`，底层 `JobsModal` 未卸载）；或在该表单内触发“移除源表/切换源连接/接管编辑”等 `confirmDialog` 后按 Esc 或 Shift+Tab。
- **Problem**：`JobsModal` 把 `keydown` 监听器挂在 **window 捕获阶段**（`window.addEventListener('keydown', onKeydown, true)`），并且只通过私有 `modalStack` 判断 `isTopModal`。而 `confirmDialog`（`v-sheet`）从不注册进 `modalStack`，它的键盘监听挂在 overlay 元素冒泡阶段。事件捕获先于冒泡：按 Esc 时底层 `JobsModal` 先截获，`stopPropagation()` 使上层确认框根本收不到事件，转而执行 `close()` → `JobDialog.requestClose()` → `confirmLeave()`。
- **Impact**：
  1. 对当前离开确认框：`useJobLeaveGuard.ts` 的 `leavePromptOpen` 重入门闩使第二次 `confirmLeave` 直接返回 false，结果是**确认框不关闭、表单也不关闭**——用户在“放弃未保存的修改？”上按 Esc 没有任何反应，违背 `feedback.ts` 文档约定“Esc、点遮罩、点取消都是 false”，违反键盘可关闭性。
  2. 对其它非 `confirmLeave` 的 `confirmDialog`（如移除表、接管编辑确认）：若表单 dirty，按一次 Esc 会触发 `confirmLeave` 并**用“放弃未保存的修改？”替换掉原确认框**（`feedback.ts:91-95` 会把前一个 Promise 以 `false` 提前 resolve）；若表单 clean，则**直接关闭底层整个 `JobDialog`**，而 `feedbackState.confirm` 仍悬在半空（底层组件已卸载，确认回调上下文失效）。
  3. Shift+Tab 焦点陷阱被下层抢占：浏览器实测确认框内正向 Tab 4 次正常循环（继续编辑→放弃修改→…），但从“放弃修改”连续按 4 次 Shift+Tab 时，**后 3 次焦点全部停留在“放弃修改”不动**，无法反向移动到“继续编辑”（下层 `JobsModal` 捕获 Shift+Tab 后试图把焦点拉回已 `inert` 的下层按钮失败，并 `preventDefault` 吃掉了原生移动）。
- **Evidence**：浏览器实测记录：按“取消”后 `beforeEsc = {confirmVisible:true, jobModalCount:1}`，按一次 Escape 后 `afterEsc = {confirmVisible:true, jobModalCount:1}`（完全无变化）；`confirmFocusSequence` 中 ShiftTab1 到“放弃修改”，ShiftTab2/3/4 仍为“放弃修改”。截图 `shots/jobdialog-leave-confirm-before-esc.png`。
- **Recommended fix**：全站只保留**一个**弹层栈与键盘分发机制。让 `JobsModal` 直接复用 `v-sheet`（或把 `JobsModal` 与 `TargetTablePicker` 下拉、`confirmDialog` 全部注册进同一个栈管理器，由唯一的 window 捕获监听器把 Esc/Tab 交给真实最顶层弹层）；同时给 `JobsModal` 补 `inertAround` 背景冻结与 `sheetDirective.ts:136-140` 那样的“用户已主动聚焦别处则不抢焦点”守卫。
- **Required verification**：浏览器键盘测试覆盖：JobDialog 内 dirty 离开确认框按 Esc 只关确认框并还焦到“取消”；打开“移除表/接管编辑”确认框按 Esc 只关当前确认框、底层 JobDialog 与字段保持不变；确认框内 Tab/Shift+Tab 双向严格循环；嵌套预览/DDL JobsModal 按 Esc 只关最上层预览。

### FE-03 — `Metrics` 表格行 `role="button"` 吞掉内部“编辑/删除”按钮的键盘激活
- **Severity**：High　**Confidence**：High　**状态**：【浏览器已复现】
- **Location**：`data2x/web/src/views/Metrics.vue:286-297`（正面对照同仓 `data2x/web/src/views/Runs.vue:930-935` 使用 `.self`）
- **Trigger / Preconditions**：键盘用户 Tab 到指标列表某行的“编辑”或“删除”按钮，按 Enter 或 Space。
- **Problem**：`<tr tabindex="0" role="button" @click="pick(m)" @keydown.enter.prevent="pick(m)" @keydown.space.prevent="pick(m)">` 没有 `.self` 限定。内部按钮上的 keydown 冒泡到 `<tr>` 后被 `preventDefault()` 阻止了按钮默认 click 触发，并执行行选中的 `pick(m)`。此外 `<tr role="button">` 破坏表格行语义，形成 button 内嵌 button 的非法交互嵌套（ARIA 规则中 button 的后代对读屏呈 presentational）。
- **Impact**：纯键盘用户无法通过 Enter/Space 对指标执行编辑或删除，只能切换选中行；读屏用户失去表格行列语义。
- **Evidence**：Playwright mock `/api/metrics` 返回 1 条指标，聚焦行内文本为“编辑”的原生 `<button>`，实测按 `Enter` 后 `.overlay` 数量为 `0`、按 `Space` 后 `.overlay` 数量仍为 `0`（编辑弹窗均未打开）。
- **Recommended fix**：移除 `<tr>` 的 `role="button"`、`tabindex="0"`、`aria-pressed` 与行级 keydown，在行首名称单元格放真正的 `<button>` 调用 `pick(m)`（行点击可保留为鼠标增强）；不要仅靠给现有 keydown 加 `.self` 保留 `<tr role="button">` 的非法嵌套语义。
- **Required verification**：Vitest 组件测试 + Playwright 纯键盘测试：Tab 到指标名称按钮、编辑按钮、删除按钮分别按 Enter 与 Space，确认各自触发正确弹窗且不冒泡选中行；检查 Accessibility Tree 中表格行角色正确。

### FE-04 — 非任务域表单弹窗普遍无未保存脏确认，且保存中可关闭/继续编辑导致失败不可见
- **Severity**：High　**Confidence**：High　**状态**：【浏览器已复现（Connections），其余代码核实】
- **Location**：
  - 直接 `show/editOpen = false` 关闭、无 dirty 判断：`data2x/web/src/views/Connections.vue:206,214,276`；`data2x/web/src/views/Notify.vue:342,350,414-415`；`data2x/web/src/views/Quality.vue:423,431,530`；`data2x/web/src/views/Metrics.vue:397,405,449`；`data2x/web/src/views/Mv.vue:476,483,550`；`data2x/web/src/views/Catalog.vue:349,412-413`。
  - 有 busy 判断但无脏确认：`data2x/web/src/components/DataHealthContractEditor.vue:605-608`；`data2x/web/src/views/DataApi.vue:294-297`；`data2x/web/src/views/Settings.vue:1058`。
- **Trigger / Preconditions**：在上述任一弹窗修改表单（如连接地址/密码/CA 证书、Webhook secret、质量阈值表达式、权限参数）后，点击遮罩、按 Esc、点“取消/关闭”；或点“保存”后在请求返回前关闭弹窗/继续修改字段。
- **Problem**：这些弹窗没有复用 JobForm 的 dirty 快照 + `confirmDialog` 保护；`v-sheet` 的 Esc 通过合成 `el.click()` 触发 `@click.self`，同样直接执行 `show = false`。同时多数弹窗的关闭按钮、遮罩和输入框不受 `saving`/`busy` 禁用，保存请求进行中仍可关掉弹窗或改动字段；若请求随后失败，`formErr`/`saveErr` 只写入已隐藏弹窗内的状态（如 `Connections.vue:88`），用户看不到失败原因，还可能把返回后的 `show=false` 应用到新打开的弹窗上下文。
- **Impact**：用户辛苦录入的连接凭据、证书、Webhook 配置或阈值表达式因一次误点遮罩/Esc 而全部丢失（`frontend-engineering` Review priorities 明确把“表单未保存/脏状态”“数据丢失风险”列为最高优先级）；保存失败被静默吞没感。与 `JobForm`、`Modeling`、`DataHealthContractEditor`（有 dirty 确认）形成同站不一致体验。
- **Evidence**：浏览器在 `/connections` 打开“新增连接”，向“名称”输入框填入测试文字后，在遮罩左上 `(x+6, y+6)` 点击 → `.overlay` 数量变为 `0`（无任何确认框弹出，直接关闭）；重新打开填入文字后按 `Escape` → `.overlay` 数量同样变为 `0`。代码比对 `useJobLeaveGuard` 确认这些页面未引用任何 dirty guard。
- **Recommended fix**：抽出通用 `useFormDialogGuard`（快照比对初始表单 + `busy` 拦截 + `confirmDialog`），让所有弹窗的遮罩、Esc（通过统一的关闭回调而非裸 `overlay.click()` 绕过）、关闭/取消按钮统一走 `requestClose`；保存中禁用关闭/取消/遮罩及表单输入（或 `<fieldset :disabled="saving">`），失败保持弹窗打开并将焦点移到 `role="alert"` 错误框。另外 `Connections.vue` 编辑区容器不是 `<form>`，输入框按 Enter 不会触发保存，建议一并改为 `<form @submit.prevent="save">`。
- **Required verification**：Playwright 对每个弹窗做“改脏→Esc/遮罩/取消→断言弹确认且取消后值不丢”，并用延迟 500ms 的保存 mock 断言保存中弹窗不可被关闭、失败时错误框在弹窗内可见。

### FE-05 — 前端完全没有角色（viewer/editor/admin）维度能力控制，403 提示给出无效排障建议
- **Severity**：Medium　**Confidence**：High　**状态**：【浏览器已复现】
- **Location**：`data2x/web/src/router.ts:8-50`；`data2x/web/src/App.vue:29-67,493-505`；`data2x/web/src/views/Jobs.vue:634-645`（其余页面同类）；对照后端 `data2x/crates/data2x-server/src/api/policy.rs`
- **Trigger / Preconditions**：以 `viewer` 或 `editor` 角色登录，查看侧栏菜单或进入任务页。
- **Problem**：路由 `meta` 无角色声明、守卫只检查 `requireLogin()`，侧栏 `groups` 对所有角色渲染全部 14 个入口，页内“新建总任务/新建任务/运行/编辑”等按钮也不按 `session.user.role` 隐藏或禁用。后端 `policy.rs` 有 fail-closed 服务端授权（**不构成权限绕过**），但前端把 viewer 的 403 渲染成通用的“任务列表读取失败”，附带建议“请检查筛选条件或稍后重试”（筛选和重试对角色权限毫无作用）。
- **Impact**：viewer/editor 看到大量自己无权的入口和可用按钮，点击后反复遭遇报错；将“权限不足”误解为自己筛选操作问题或系统不稳定。违反 `frontend-engineering` 要求的“无权限状态”完整性。
- **Evidence**：本轮先用不精确 glob 测试时出现误差（单星号未匹配 `/api/jobs/groups` 打到了本地空库，截图 `p2-viewer-jobs.png` 显示空态，该空态结论已作废）；随后改用 pathname 前缀 `/api/jobs` 精确返回 403 复测：viewer 仍看到 `navLinkCount=14`、可见且未禁用的“新建任务”，页面错误卡片文本为“任务列表读取失败 没有权限（没有权限查看同步任务…） 没有显示任何旧数据；请检查筛选条件或稍后重试。[重试]”（`shots/p4-viewer-real-403.png`），无专属 403 权限页或联系管理员指引。
- **Recommended fix**：以 `session.user.role`（`AUTH=off` 视为 admin）建立集中 `can(action)` 能力封装与路由 `meta.roles`；菜单按角色过滤或置灰并附原因，直达 URL 显示明确的“无访问权限（当前角色 viewer）”卡片与联系管理员说明；操作按钮禁用附原因 tooltip（服务端继续强制鉴权）；API 错误文案对 403 单独分支，不再提示“检查筛选条件”。
- **Required verification**：viewer/editor/admin 三角色分别实测直达 URL、侧栏菜单与写按钮；确认 403 不被包装成通用故障、写按钮状态与后端策略矩阵一致。

### FE-06 — 冷启动网络故障把 `requireLogin` 探测缓存永久污染，后端恢复后 SPA 导航仍弹回登录页
- **Severity**：Medium　**Confidence**：High　**状态**：【浏览器已复现】
- **Location**：`data2x/web/src/lib/auth.ts:32,99-130`（尤其 `requireLogin` 的 `probe = check().catch(...)`）
- **Trigger / Preconditions**：用户在首次冷启动打开页面时后端不可达或网络瞬断；随后后端恢复在线，用户在当前已加载的 SPA 页面内继续导航（不手动整页刷新）。
- **Problem**：`requireLogin()` 在首次失败时通过 `.catch` 把 `session.value` 设成 `{ user:null, mode:'on', checked:true }` 并 resolve(false)，且 `probe` 被永久保留为 `Promise.resolve(false)`。后续 `requireLogin()` 一看到 `session.value.checked === true` 就直接返回缓存结果，再也不调用 `me()` 或重新探测；`Login.vue` 挂载时也没有重新 `me()` 恢复会话。
- **Impact**：一次短暂的启动网络抖动（或后端重启期间刷新页面）会让已登录 Cookie 的用户卡死在登录页，即使后端已经恢复也反复被路由守卫弹回 `/login?next=...`，必须手动刷新整个页面才能恢复。
- **Evidence**：浏览器隔离上下文模拟 `/api/auth/me` 与 `/api/overview` 先 `route.abort('failed')`：打开 `/jobs` 落在 `/login?next=/jobs`（`meCalls=1`）。随后将 mock 切换为正常 200 登录态（模拟后端恢复），用 `history.pushState` + `popstate` 触发 SPA 导航去 `/connections`：URL 变为 `/login?next=/connections`，**`meCalls` 仍是 1**（未重新探测）；对照执行整页 `page.goto('/connections')` 后成功进入 `/connections`，`meCalls=2`。
- **Recommended fix**：冷启动探测失败与“明确 401 未登录”分开处理：网络错误不应写入永久 `checked:true`（或失败后将 `probe` 重置为 `null` 并允许在后续导航/进入登录页时有限退避重试）；`Login.vue` `onMounted` 检测网络错误态时重新尝试 `me()`；`handleUnauthorized` 的 401 与网络不可达区分提示（“连不上后端，正在重试连接…”）。
- **Required verification**：Vitest 单测模拟 `me()` 首次 reject 后第二次 resolve 有效用户；Playwright route abort 后恢复，验证 SPA 路由点击/回退即可恢复会话无需硬刷新，且不产生无限请求风暴。

### FE-07 — `Notify` 模板预览无防抖、无过期响应守卫，失败结果伪装成正常预览正文
- **Severity**：Medium　**Confidence**：High　**状态**：【浏览器已复现】
- **Location**：`data2x/web/src/views/Notify.vue:184-193,195-200,294-302,308-310`
- **Trigger / Preconditions**：在模板标题或正文连续输入，或网络抖动时两次预览请求乱序返回；或输入触发后端模板语法错误的内容。
- **Problem**：`@input="doPreview"` 每次按键直接发 `POST /api/notify/preview`，没有防抖、没有请求序号或 `AbortController`；慢的旧请求后返回时直接覆盖 `previewOut`。`catch` 分支把错误文本写进同一个 `previewOut` 字符串，模板用普通 `<pre class="preview">` 渲染，既无 `role="alert"` 也无错误样式区分。
- **Impact**：右侧预览展示的是旧文本的渲染结果而非当前输入，用户据此修改占位符会被误导；语法错误被当成“正常渲染出来的文案”展示，用户难以及时发现模板写错。
- **Evidence**：Playwright 拦截 preview：第一次含 `OLD_SLOW` 的请求延迟 1200ms，后续快速请求延迟 80ms。先输入 `OLD_SLOW_MARKER` 隔 30ms 再输入 `FAST_NEW_VALUE`，1.6s 后 `pre.preview` 文本实测为 **`渲染结果:OLD_SLOW_MARKER`**（旧输入覆盖新输入）。再输入触发 400 `{error:'模板语法错误：未知变量 xyz'}`，实测 `<pre class="preview">` 直接显示该错误文字且 `role` 为 `null`、class 仍为普通 `preview`。
- **Recommended fix**：输入加 250–300ms 防抖 + 单调递增请求序号（或 `AbortController` 取消上一请求）；响应返回时核对序号与当前模板快照；错误单独使用 `previewErr` 与 `role="alert"` 渲染并保留上次成功预览或明确标注“预览失败”。
- **Required verification**：Vitest/Playwright 乱序响应单测断言最终预览属于最后一次输入；连续输入 20 字断言请求数远小于字符数；错误态 `role="alert"` 可见。

### FE-08 — `Notify.load` 串行瀑布与重复拉取模板（一次刷新 4 次 GET 模板），初载无 loading 且刷新覆盖未保存模板
- **Severity**：Medium　**Confidence**：High　**状态**：【部分浏览器实测（请求计数），其余代码核实】
- **Location**：`data2x/web/src/views/Notify.vue:40-68,107,120,139,154,270-272,321`
- **Trigger / Preconditions**：进入推送设置页，或保存渠道、启停渠道、删除渠道、发送测试后触发 `await load()`；编辑模板未保存时点击“刷新”。
- **Problem**：`load()` 串行 `await` 渠道 → 日志 → 模板 `t`，随后又通过 `sceneOn('fail'/'all'/'change')` 各重新 GET 一次 `/api/notify/template`，尽管返回的 `NotifyTemplate` 本身已含 `on_fail/on_all/on_change` 字段。即一次加载发 **7 个严格串行的 HTTP 请求**，其中模板接口重复拉 **4 次**。若中间的 `logs()` 失败，后续模板与场景开关不会执行，页面呈现“新渠道 + 旧模板”的撕裂状态；初次加载无 loading 标志（`channels=[]` 直接渲染“还没有渠道”空态）；“刷新”按钮直接覆盖正在编辑未保存的模板文案，模板本身也无 dirty 跟踪。
- **Impact**：慢网/跨网段下页面与操作后刷新明显变慢（7 个 RTT 串行累加）；局部接口故障造成区块数据不一致；未保存模板易被刷新覆盖。
- **Evidence**：浏览器 route 计数实测：一次进入 `/notify` 后 `/api/notify/template` GET 次数 **`templateGets = 4`**（其余 3 个串行接口由源码第 41–50 行直接确认）。
- **Recommended fix**：改为 `Promise.allSettled` 并行拉取 `channels/logs/template` 三个请求，场景开关直接从同一次返回的 `t.on_fail/on_all/on_change` 读取；每个区块独立显示加载/失败/重试；补模板 dirty 跟踪，刷新前若模板未保存需确认。
- **Required verification**：Playwright 统计一次加载与一次保存后的请求次数和并发启动时间（模板 GET 从 4 降为 1，非依赖接口并行发起）；mock `logs` 500 断言渠道与模板仍能独立更新。

### FE-09 — `DataApi` 脏跟踪漏掉 `colMeta`、缺少 `beforeunload`，单一字符串 `busy` 可被并发操作互相清空
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/views/DataApi.vue:381,503-510,512-537,662-688,1531-1539`；`data2x/web/src/lib/dataApiModel.ts`（`buildDataApiPayload` 不含 `colMeta`）
- **Trigger / Preconditions**：(a) 用户只修改输出列的列类型（`colMeta`）后离开页面或刷新浏览器；(b) 表单有未保存修改时按 F5/关闭标签页；(c) SQL 检测（`checkSql`）进行中点保存，或保存中点击新建/切换其它接口。
- **Problem**：`dirty` 仅比较 `JSON.stringify(payload())`，而 `colMeta` 不在 payload 中、只在 `save()` 成功后写 localStorage——只改列类型时 `dirty=false`，守卫直接放行且刷新后类型修改丢失。全文件无 `beforeunload` 监听（grep 确认 0 处），浏览器刷新/关闭标签页静默丢稿。互斥锁方面，`save()` 只判断 `busy.value === 'save'` 而非 `busy.value` 非空，`check` 在途点保存会把 `busy` 改成 `'save'`，先结束的 `check` 在 `finally` 中把 `busy` 清 `''`，使保存期间按钮提前恢复可点并允许重复提交；`resetBuilder`/`loadIntoForm` 也直接清 `busy.value=''`。
- **Impact**：用户修改丢失却以为有守卫保护；并发请求互相覆盖忙状态导致重复提交、上下文切换与保存回执错配。
- **Evidence**：直接读取 `DataApi.vue:505-508`（`dirty` 公式）、663（`if (busy.value === 'save') return`）与 680–686（保存成功才 `writeColMeta`），并 grep 确认组件内无 `beforeunload`（对比 `JobForm.vue:860-882` 的完整生命周期保护）。
- **Recommended fix**：将 `colMeta` 纳入 dirty 指纹与草稿快照；补 `beforeunload`（复用 `shouldGuardBeforeUnload`）；把单一字符串 `busy` 改为互斥检查 `if (busy.value) return`（或按操作独立 AbortController + 引用计数锁），所有写按钮共享同一互斥禁用条件；切换接口上下文时取消或明确提示后台进行中的保存。
- **Required verification**：单测覆盖“仅改 `colMeta` 触发路由离开确认”与“`check` 在途时 `save` 被拦截”；浏览器节流网络验证保存中切换接口、刷新页面的提示与数据一致性。

### FE-10 — `Settings` 权限编辑的 `permDirty` 只拦截切换用户，不拦截离开页面、刷新或数据重载清空
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/views/Settings.vue:39-49,308,352-358,396-430,616-619`
- **Trigger / Preconditions**：在“权限” Tab 为用户增删表授权或列脱敏后不保存，点击侧栏离开 `/settings`、浏览器后退、F5/关闭标签页，或重载用户列表导致当前用户不在新列表中。
- **Problem**：`permDirty` 只在 `onUserPick`/`onManualUser` 中调用 `agreeDiscardPermEdits` 确认，组件未挂 `onBeforeRouteLeave`、`onBeforeRouteUpdate` 或 `beforeunload`；`loadPermsBase` 在重载后发现选中用户消失时（`Settings.vue:352-358`）直接清空 `grants/masks` 不询问。页内 Tab 切换虽不立即丢数组，但离开路由后无任何提示（权限保存为整体替换语义）。
- **Impact**：管理员配置复杂表/列权限后被误导航或刷新清空，误以为配置已保存生效（权限配置属于安全敏感操作，与 `frontend-engineering` Review priorities 的“权限/数据丢失风险”相关）。
- **Evidence**：源码全文无 `onBeforeRouteLeave`/`beforeunload`（grep `Settings.vue` 0 命中），仅 `onUserPick`/`onManualUser` 引用 `agreeDiscardPermEdits`。
- **Recommended fix**：为 Settings 增加 `onBeforeRouteLeave` 与 `beforeunload` 守卫（合并 `permDirty` 与规则表单 dirty）；切页内 Tab 保留脏标识横幅并在刷新前确认；重载用户导致选中用户消失前也走确认流程。
- **Required verification**：修改权限后分别尝试侧栏跳转、浏览器后退、刷新、`loadPermsBase` 列表变化，断言未保存修改受确认保护。

### FE-11 — `Catalog` 搜索/筛选列表与详情加载缺少序号守卫，乱序响应可覆盖当前选择
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定（竞态窗口清晰），可用延迟 mock 复现】
- **Location**：`data2x/web/src/views/Catalog.vue:34-46,81-101,157-177,302,323-325`
- **Trigger / Preconditions**：快速连续输入搜索词、切换图层筛选，或在抽屉中快速点击表 A 后立刻点击表 B。
- **Problem**：`loadList()` 没有递增序号或 `AbortController`（`q` 的防抖、layer watch、`picked` deep watch 都会并发调用 `api.catalog.list`），较慢的旧响应后到会覆盖 `items`/`total`。`openDetail` 同样无 seq/Abort，表 A 的详情请求若比表 B 晚返回，会覆盖 `detail` 和 `edit` 内容——抽屉标题或编辑表单内容与用户当前点击的对象错配。另外源码注释称“接口只支持 q/layer，本地过滤不额外发请求”，但实现向接口传了 `conn_id/schema` 并做本地二次过滤（第 89–90 行），注释与实现矛盾，`total` 口径可能不一致。
- **Impact**：用户看到的是旧搜索词结果，或在 A 表抽屉中编辑保存了错误表的信息（详情错配若触发保存会修改非预期对象，具体取决于 `saveDetail` 取 `edit` 还是当前行 id，需重点复核）。
- **Evidence**：源码 `loadList`/`openDetail` 均为直接 `const r = await api...; items.value = ...` / `detail.value = ...` 无序号比对（对比同项目 `useJobsListModel` 与 `Modeling.vue` 的 `seq`/`editGeneration` 守卫）。
- **Recommended fix**：为 `loadList` 和 `openDetail` 分别加递增请求序号 + `AbortController`（或上下文 key 核对），响应只在仍是最新请求时写入；核实后端 `/api/catalog` 是否支持 `conn_id/schema` 参数并统一注释、`total` 与本地 `shown` 过滤口径。
- **Required verification**：单测/Playwright route mock 让 A 请求比 B 晚 1s 返回，断言列表和详情最终只显示 B；核对分页 `total` 与筛选条件一致。

### FE-12 — `JobForm` 已有表字段对齐 `applyExisting` 跨 `await` 无序号与上下文核对，旧字段映射可覆盖新目标表配置
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/components/jobs/useJobDependencies.ts:175-194,197-227`；触发点 `data2x/web/src/components/jobs/JobForm.vue:653-669,809-826,1218-1236`
- **Trigger / Preconditions**：表行切到“写入已有表”并触发 `applyExisting`（初始化时也会循环调用），在字段请求未返回时用户修改目标 Doris 连接、目标库或目标表名并触发新一次对齐。
- **Problem**：函数只在入口保存了 `tt`（目标表名快照），但目标连接 `draft.target_conn_id`、目标库 `draft.target_db` 在两次 `await` **之后**才读取（第 217 行），且没有按表 key 的请求序号校验。旧请求返回时可能把“新连接/新库的上下文 + 旧表 `tt`”拼在一起读取或写入列映射；`loadMap` 的 `finally { mapBusy[key] = false }`（第 192 行）也无条件清忙碌标志，`resetDataCaches` 清空 `mapBusy` 后旧请求完成会把新请求的忙碌标志提前抹掉。
- **Impact**：字段映射被旧配置覆盖错配，保存后按错误列映射同步（可能导致写入列错位或目标列缺失报错）。
- **Evidence**：阅读 `useJobDependencies.ts:197-227`：快照只有 `tt`，`draft.target_conn_id`/`draft.target_db` 在 await 后动态读取，无 per-key seq。
- **Recommended fix**：调用 `applyExisting` 时一次性快照 `(connId, db, tt, sourceKey)` 并分配按表 key 单调递增的序号；每次 `await` 后同时核对序号与当前 `draft`/`t.target_table` 未变再写 `t.columns`；`mapBusy` 清理同样校验请求身份。
- **Required verification**：为 `useJobDependencies` 增加 Vitest 用例：第一次 `columns` 请求挂起，期间改 `target_db`/`target_table` 发起第二次，先返回第二次再返回第一次，断言第一次结果被丢弃且 `mapBusy` 正确。

### FE-13 — `Mv` 刷新历史请求无序号守卫，行级操作单一字符串 `busy` 可互相覆盖并发执行
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/views/Mv.vue:104-119,121-138,254-273,567`
- **Trigger / Preconditions**：(a) 在 MV 刷新历史弹窗内快速切换时间范围下拉（24h/72h/168h/720h，`@change="loadHistory()"`），或关闭 A 的历史立刻打开 B；(b) 对同一行或另一行连续点击“刷新”和“暂停/恢复/改调度”。
- **Problem**：`loadHistory` 无 seq/Abort，直接写共享 `histRows/histLoading/histErr`，旧请求晚到会覆盖新范围/新视图的历史数据并提前把 `histLoading` 置 false。行级 `act()` 入口没有 `if (busy.value) return`，直接覆盖 `busy.value = "${v.name}:${kind}"`，而按钮禁用条件是 `busy === "${v.name}:refresh"` 等精确相等——点击第二个动作后第一个按钮立刻恢复可点，先完成的请求在 `finally` 中清空 `busy` 导致两个操作并发重入。
- **Impact**：历史列表展示的时间范围与下拉选择不一致；对同一 MV 并发下发互斥动作（刷新与暂停同时执行），状态与 Doris 实际状态错乱。
- **Evidence**：`Mv.vue:104-119`（`act` 入口无 busy 守卫）、`254-273`（`loadHistory` 无 seq）源码确认。
- **Recommended fix**：`loadHistory` 加 seq + 记录 `(histName, db, histHours)` 快照核对；行操作 busy 改为 `Set<string>`（按 `conn:db:name:action` 键控）或对同一 MV 的所有写动作共用一个互斥 busy，并在 `act` 入口加非空拦截。
- **Required verification**：mock 乱序响应测试切换 hours 与切换 MV 后历史一致性；节流网络下连点同行“刷新/暂停”断言不会并发提交。

### FE-14 — 固定 `height:22px; white-space:nowrap` 的 `.pill` 用于承载任意长度错误原文，冲出屏幕被硬切断
- **Severity**：Medium　**Confidence**：High　**状态**：【浏览器已复现并截图确认】
- **Location**：`data2x/web/src/styles/glass.css:579-585`；`data2x/web/src/views/Connections.vue:166`（同类用法另见 `data2x/web/src/views/Dashboard.vue:194`、`data2x/web/src/components/CompareSheet.vue:49`；`Dashboard.vue` 的 `.notice-card .pill` 改换行但未改固定高度见下）
- **Trigger / Preconditions**：接口返回包含长 URL、SQL、超时地址或详细原因的错误信息（如 200+ 字符）。
- **Problem**：全局 `.pill` 固定 `height: 22px`、`white-space: nowrap`、`inline-flex`，本是给短状态词设计的胶囊，却被直接用于显示完整 `{{ err }}` 长错误。`Connections.vue:166` 未加换行或省略样式，长错误把胶囊撑到超过视口宽度，受外层滚动/裁切容器限制，末尾文字在屏幕边缘被硬切断且无省略号、无 tooltip/展开查看完整原因入口。
- **Impact**：运维人员看不到错误末尾最关键的主机/SQL/参数信息，违反 `frontend-visual-qa` 2.2（不允许无提示硬裁切字段值/说明文字）。
- **Evidence**：浏览器 mock `/api/connections` 返回 280 字符错误，实测该 `.pill` 外框宽 **1628.5px**（另一次为右边缘 `rectRight = 1790.7px`），`height=22px`、`white-space=nowrap`，右边缘超出 `innerWidth=1440`；截图 `shots/p3-err-connections.png` 清晰显示粉色胶囊冲出右侧卡片与窗口边缘，文字在 `detail_de...` 处被截断。补充说明：经正确 alpha 合成后该 `.pill` 的文字对比度为 **5.63–5.80:1**（合格，不要误报对比度问题）。另外 `Dashboard.vue:400-406` 的 `.notice-card .pill` 设了 `white-space: normal` 却漏设 `height: auto`（本轮用 mock 长 `/api/overview` 500 未触发到带长文的 `.pill` 实例，该子项为代码层待复核风险）。
- **Recommended fix**：错误展示统一拆成“短状态胶囊（如 `加载失败`，固定短文案）+ 外部普通段落 `<p class="error-detail">`（`overflow-wrap:anywhere`、自然行高）”；若必须用胶囊展示可变文本，新增 `.pill-wrap { height:auto; min-height:22px; white-space:normal; overflow-wrap:anywhere; }` 并配详情弹层或 `title`/复制入口。
- **Required verification**：注入 300 字带 URL/SQL 的错误在 1440/1024/390 截图与几何检查，确认 `scrollWidth <= clientWidth`、`scrollHeight <= clientHeight` 且完整错误可读可复制。

### FE-15 — 多处加载/空/失败状态不完整：假空态闪现、500 与“还没有数据”并存、缺重试按钮
- **Severity**：Medium　**Confidence**：High　**状态**：【浏览器已复现】
- **Location**：`data2x/web/src/views/Connections.vue:33-39,166,198-202`；`data2x/web/src/views/Quality.vue:27,75-88,342-345`；`data2x/web/src/views/Mv.vue:53-62,86-101,343,382`
- **Trigger / Preconditions**：首次进入页面且接口响应较慢；或首载接口返回 500/网络错误。
- **Problem**：
  - `Connections` 没有 `loading` 变量，首载完成前列表为 `[]` 直接显示“还没有数据源”，且加载失败只显示一条错误胶囊、**无重试按钮**（只能手动刷新浏览器）。
  - `Quality` 与 `Mv` 的空态 `v-if` 是 `!checks.length && !loading` / `!views.length && !loading`，**没有排除错误状态 `loadErr`/`err`**。首载 500 后页面在错误横幅下方同时渲染“还没有检查项”或“没有物化视图，或当前库名不对”，且同样无重试按钮；`Mv` 顶部 5 个 KPI 卡从空 `views` 数组计算，失败时全部显示 `0` 而不是 `—`。
- **Impact**：用户把“接口坏了/没权限”误读成“系统里本来就没配置/库名不对”，可能做出重复新建或错误排查决策（`frontend-engineering` 明确将“空状态误导”“错误反馈不完整”列为重点风险）。违反项目自身在 `Settings.vue:721-729` 已树立的四态分离范式。
- **Evidence**：浏览器 route 分别延迟 1.5s 与返回 500 实测：
  - `Connections` 慢响应 450ms 时：`bodyHasEmptyText = true`（已显示“还没有数据源”）且 `hasSpinnerOrLoadingText = false`；500 后无重试按钮。
  - `Quality` 500 后：`hasEmptyText = true`（“还没有检查项”与 HTTP 500 错误同屏），`hasRetryButton = false`。
  - `Mv` 500 后：`hasEmptyText = true`（“没有物化视图…”与错误同屏），`hasRetryButton = false`。
  - 对照：`Lineage` 在慢响应时正确显示加载提示、500 后 `hasEmptyText = false`（该页状态处理合格）；`Quality`/`Mv` 在慢响应 450ms 时 `onMounted` 已把 `loading=true` 生效，450ms 观测点未观察到空态文本（仅首帧同步渲染风险，不夸大为明显闪烁）。截图 `shots/p3-err-quality.png`、`p3-err-mv.png`。
- **Recommended fix**：所有列表页增加显式 `loading`/`initialLoaded` 与 `loadErr` 状态，统一四态模板：`loading && !loaded` → 加载占位；`loadErr` → 错误原因 + “重试”按钮（有旧数据时标注“以下为上次成功加载的数据”）→ 真空态（仅 `!loadErr && loaded && !items.length`）→ 数据。KPI 在 `!data && err` 时显示 `—` 而非 `0`。
- **Required verification**：Playwright 对 4 个页面分别 mock 延迟 2s 和 500，断言延迟期间无空态文案，500 后无“还没有”空态、有可用“重试”按钮（点击触发重新请求）。

### FE-16 — 局部高特异性尺寸覆盖全局触屏 44px 规则，部分控件在 `pointer:coarse` 下只有 28–38px
- **Severity**：Medium　**Confidence**：High　**状态**：【浏览器已复现（模拟触屏环境）】
- **Location**：`data2x/web/src/styles/glass.css:1107-1113`（全局 44px 规则）；`data2x/web/src/styles/liquid-glass.css:485-486,537-548`；`data2x/web/src/views/Mv.vue:668-680`（coarse 媒体规则写在 `.input-sm` 基础规则**之前**，被后置同特异性规则覆盖）；`data2x/web/src/views/Runs.vue:1257,1545-1551`（`.date` scoped `height:32px`，coarse 补偿漏了 `.date`）
- **Trigger / Preconditions**：触屏笔记本、平板或移动设备（`pointer: coarse`），尤其宽度 >1024px 的触屏设备；或 ≤640px 窄屏。
- **Problem**：`liquid-glass.css` 中 `html[data-ui="lgd"] .jobs-toolbar-actions .btn` 特异性为 (0,3,1)，高于全局 `.btn` (0,1,0)，把 Jobs 工具栏按钮压回 34px 且未加 coarse 覆盖；`Mv.vue` 媒体查询书写顺序颠倒使 `.input-sm` 回到 `--ctl-h-sm`（28px）；`Runs.vue` scoped `.date` 未被 coarse 媒体块覆盖。这违反 `frontend-visual-qa` 2.4（同组控件尺寸规范与共享 token）与项目自身的 44px 触控目标规则（`visual_metrics.mjs` 也把触控尺寸作为检查项）。
- **Impact**：手指点按误差增大、易误触相邻删除/运行按钮。
- **Evidence**：Playwright `hasTouch:true, isMobile:true`（启用 `pointer: coarse`）实测：Jobs 工具栏“刷新/新建总任务/新建任务”在 390 与 1366 视口下高度**均为 34px**（同组按钮之间彼此一致，但低于 44px 触控规范）；`Runs` 的 `input.date` 在 1366 触屏下为 **32px**；`Mv` 可见的 `.input-sm` 在 1366 触屏下为 **28px**。
- **Recommended fix**：在 `liquid-glass.css` 和各页面 `<style>` 末尾统一放 `@media (pointer: coarse), (max-width: 640px)` 补偿规则，并保证选择器特异性不低于前面的桌面尺寸规则；修正 `Mv.vue` 媒体查询与基础规则的先后顺序。
- **Required verification**：在 `hasTouch` + 1366/390/768 断点下用项目自带的触控尺寸指标脚本或自定义断言检查所有可交互控件高度 ≥44px。

### FE-17 — 血缘图节点文字对比度不达标、键盘焦点环与选中态完全相同、类型仅靠颜色区分
- **Severity**：Medium　**Confidence**：High　**状态**：【对比度浏览器实测，焦点/编码 CSS 核实】
- **Location**：`data2x/web/src/views/Lineage.vue:25-36,243-274,317-343`
- **Trigger / Preconditions**：查看血缘图节点（源表、指标、其它类型等）或用 Tab 键聚焦节点。
- **Problem**：
  1. SVG 节点统一用白色文字（`.node .label { fill:#fff; font-size:12px }`）配浅色高亮填充块，12px 小字要求对比度 ≥4.5:1，多种节点底色达不到。
  2. `.node:focus-visible .box` 的描边是 `#0f172a`、2.4px（`Lineage.vue:343`），与 `.node.sel .box`（`337-339`）颜色、宽度**完全相同**——选中一个节点后 Tab 焦点移到该节点上没有任何视觉差异。
  3. 节点类型（源表/模型/MV/指标/其它）只通过填充色区分，节点文本只有表名/对象名，色觉障碍用户难以分辨类型（`<title>` 悬停提示对键盘用户不友好）。
- **Impact**：低视力用户看不清节点名称；键盘用户分不清焦点位置与当前选中项，违反 `frontend-engineering`“不能只依赖颜色表达状态”与对比度规则。
- **Evidence**：Playwright mock `/api/lineage` 注入 5 类 `kind` 节点后读取浏览器 computed SVG `fill` 并计算 WCAG 相对亮度：
  - source：底色 `rgb(18,180,138)`（`#12b48a`）白字 → **2.65:1**（FAIL）
  - metric：底色 `rgb(240,160,32)`（`#f0a020`）白字 → **2.15:1**（FAIL）
  - other：底色 `rgb(138,147,168)`（`#8a93a8`）白字 → **3.08:1**（FAIL）
  - mv：底色 `rgb(111,127,104)`（`#6f7f68`）白字 → **4.28:1**（FAIL）
  - model：底色 `rgb(82,111,93)` 白字 → **5.54:1**（PASS）
  截图 `shots/p2-lineage-dark.png`。
- **Recommended fix**：节点填充色压深至白字对比度 ≥4.5（或浅底深字并同步调整类型色板）；`.node:focus-visible` 改为与选中态明显区分的外扩双层高对比环（例如外侧 `--focus` 粗环 + 内白环）；在节点副行或角标加入文字类型标识（“源表/模型/视图/指标”）。
- **Required verification**：脚本对全部 5 类 `kind` 断言对比度 ≥4.5；截图对比同时处于 `sel` 与 `focus-visible` 的节点能明确分辨焦点位置。

### FE-18 — `JobForm` 字段校验失败只有 `.bad` 红框，缺少 `aria-invalid` 与字段级错误文本关联
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/components/jobs/JobForm.vue:1054-1144,1389-1436,1030-1033`
- **Trigger / Preconditions**：任务表单校验失败（如任务名为空、目标库未填）显示标红字段。
- **Problem**：输入控件绑定了 `:class="{ bad: ... }"` 视觉红框，但未绑定 `:aria-invalid` 和指向字段错误的 `aria-describedby`；具体错误只汇总在顶部 banner 的 `<ul class="jf-issues">`（且只列前 6 条），字段旁边没有独立错误说明文本。对比同仓 `Login.vue:94-110` 已有 `:aria-invalid` + `:aria-describedby`，`JobForm` 未拉齐这一标准。
- **Impact**：读屏用户 Tab 到标红字段时，屏幕阅读器不会播报“该字段无效”及具体原因；颜色（红框）成为唯一就地错误信号（违反 `frontend-engineering` 的颜色非唯一表达与表单错误关联要求）。
- **Evidence**：代码 grep `JobForm.vue` 中输入区 `:aria-invalid` 绑定缺失，仅有 `.bad` class 和顶部 issues 列表。
- **Recommended fix**：基于 `useJobValidation` 派生字段级错误映射，给各输入/select 绑定 `:aria-invalid="hasFieldError(key)"` 与 `:aria-describedby="fieldErrId(key)"`，在字段下方渲染稳定 id 的错误文本节点（提交失败后可设 `role="alert"`）。
- **Required verification**：Vitest 断言提交失败后对应字段 `aria-invalid="true"` 且 `aria-describedby` 指向存在的错误节点；浏览器 Accessibility Tree 检查字段 description 包含错误原因。

### FE-19 — 自绘下拉 listbox 所有 option 都是可 Tab 的 `<button>` 且不支持列表内 ↑↓ 遍历；部分 tablist ARIA 不完整
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/components/jobs/TargetTableOptions.vue:58-90`；`data2x/web/src/components/jobs/TargetTablePicker.vue:177-205`；`data2x/web/src/components/DataHealthContractEditor.vue:178-180,755-778`；tablist ARIA：`data2x/web/src/components/jobs/SourceBrowser.vue:319-330`、`data2x/web/src/views/Runs.vue:1037-1042`（正面对照 `DataApi.vue:956-974,1014-1031` 已写好 roving tabindex/方向键）
- **Trigger / Preconditions**：键盘用户展开目标表搜索下拉（最多渲染 40 个 option）或数据契约的连接下拉，按 Tab、ArrowDown 或尝试跨页签方向键移动。
- **Problem**：`role="option"` 直接放在原生 `<button>` 上且未设 `tabindex="-1"`，Tab 会逐个穿过最多 40 个 option；契约连接下拉从搜索框按 ↓ 能聚焦第一个 option，但 option 按钮本身没有 ↑↓ 键盘处理，且输入框缺少 `role="combobox"`/`aria-activedescendant` 关联（列表内空态 `<li>` 在 `role="listbox"` 下未标 `role="none"`）。部分 `role="tablist"` 缺 `id/aria-controls`/roving tabindex 与左右键切换（对比项目全局 `selectMenu.ts` 对原生 select 的下拉替代实现做得相当规范，自绘 listbox 未拉齐）。
- **Impact**：键盘用户穿过 40 个选项才能离开下拉，Tab 焦点冗长；读屏用户无法通过组合框标准提示获知当前高亮项。
- **Evidence**：`TargetTableOptions.vue:58-83` option 元素为 `<button role="option">` 且无 `tabindex` 属性；`SourceBrowser.vue` tabs 无 roving tabindex（grep 确认）。
- **Recommended fix**：统一采用 combobox `aria-activedescendant` 模式（option 全部 `tabindex="-1"`，焦点留在 combobox input，↑↓/Home/End 移动高亮并 `scrollIntoView`，Enter 选中，Esc 关闭，Tab 关闭下拉直接到下一字段）；或直接复用项目已规范的 `selectMenu` 思路收敛自绘下拉。为 tablist 补齐 `id/aria-controls/tabindex` 与左右方向键。
- **Required verification**：纯键盘实测：↓ 展开 → 连续 ↓ 5 次高亮移动 → Enter 选中焦点回输入框 → 按一次 Tab 直接跳到下一个表单控件（不穿 option）；ARIA 属性经 Accessibility Tree 核验。

### FE-20 — `Mv` 非预设调度频率在下拉框中无匹配 `<option>`，回显空白且保存不可见值
- **Severity**：Medium　**Confidence**：High　**状态**：【代码确定，可直接用 route mock 复现】
- **Location**：`data2x/web/src/views/Mv.vue:78-84,158-165,404-413,488-493`
- **Trigger / Preconditions**：Doris 中某 MV 的调度间隔不是代码写死的 10 个 `PRESETS`（例如 `EVERY 45 MINUTE` 或 `EVERY 2 DAY`=2880 分钟）。
- **Problem**：行内 `<select :value="everyMinutes(v.schedule)">` 和设置弹窗 `<select v-model.number="setForm.every_minutes">` 的 `<option>` 只来自固定 `PRESETS`。非预设分钟数在 DOM 中无对应 option：原生 `<select>` 会显示空白（或错误停留在首项），而设置弹窗的 `setForm.every_minutes` 内部值仍是实际分钟数；用户不改动下拉直接保存其它参数时，会把一个**在界面上看不见**的间隔值一并提交。`changeSchedule` 失败回拨 `el.value = String(everyMinutes(...))` 同样拨不到有效选项。
- **Impact**：用户被误导当前调度间隔（例如以为是 5 分钟，实际保存提交 45 分钟），或误改生产刷新频率。
- **Evidence**：`Mv.vue:71-82` 固定 `PRESETS`（5/15/30/60/120/360/720/1440/4320/10080）与 `everyMinutes` 正则解析逻辑直接对照选项渲染代码。
- **Recommended fix**：当解析出的 `mins > 0` 且不在 `PRESETS` 中时动态渲染 `<option :value="mins">当前：每 {{ mins }} 分钟</option>`（并在设置弹窗显示明确的自定义值提示）。
- **Required verification**：mock `schedule: 'EVERY 45 MINUTE'` 检查列表 select 与设置弹窗 select 显示值均为 45 且保存 payload 一致。

### FE-21 — 部分分段 Tab 在 380–680px 中间断点仍使用自然 `flex-wrap`，存在 3+1 孤立掉行条件（待特定宽度复核）
- **Severity**：Low　**Confidence**：Medium　**状态**：【代码层条件存在；本轮已测的 390 与 1024 通过，中间窄区间未逐宽度实测】
- **Location**：`data2x/web/src/views/Runs.vue` `.hseg`（仅 ≤520px 转 2×2）；`data2x/web/src/views/DataApi.vue` `dapi-tabs`（仅 ≤420px 转 2×2）；`data2x/web/src/views/DataHealth.vue` `dh-tabs`（仅 ≤380px 转 2×2）
- **Trigger / Preconditions**：视口宽度落在“装不下 4 个标签但尚未触发 2×2 媒体查询”的中间区间（尤其 `DataHealth` 显示较大的 `.dh-tab-n` 计数徽标时，381–560px 区间）。
- **Problem**：基础样式 `flex-wrap: wrap` 且胶囊外框为 `border-radius:999px`，在第 4 项被挤到第二行时可能形成 3+1 孤立掉行（违反 `frontend-visual-qa` 2.6 的“无设计意图自然折行”）。
- **Impact**：窄屏平板上分段控件排布不规则，选中胶囊与外框视觉不协调。
- **Evidence**：CSS 媒体断点与 `flex-wrap` 规则静态核实；本轮浏览器已确认 390px 下 Runs/DataApi 为 `[2,2]` grid、1024px 单行正常，**未实测 381–520 / 521–680 中间区间**，故降级标 Low + Confidence Medium，不作为已复现视觉缺陷。
- **Recommended fix**：仿照 `JobForm` `.jf-cronseg` 使用容器查询（`@container`）在真实放不下 4 项的宽度就切 2×2 grid 或改 `nowrap` + 横向滚动，消除视口与容器宽度脱节。
- **Required verification**：浏览器在 380/400/430/460/500/530/560/640 视口（含计数徽标为 1 位数与 4 位数两种状态）测 `getBoundingClientRect` 行分布无 3+1。

### FE-22 — 双主题样式表层叠与 `!important` 互相压制，提高后续维护回归风险
- **Severity**：Low　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/main.ts:4-5`（先 `glass.css` 后 `liquid-glass.css`）；`data2x/web/src/styles/glass.css:962-1080`；`data2x/web/src/styles/liquid-glass.css:32-37,213-221`
- **Trigger / Preconditions**：切换 `html.flat`/`html.lite` 软件渲染降级档位、系统减少透明度/高对比偏好或后续修改全局组件样式时。
- **Problem**：`glass.css` 与 `liquid-glass.css` 有 **35 个同名 class 选择器重叠**；`glass.css` 的 75 个 `!important` 多数用于 `flat`/减少透明度/减少动态效果降级（这些场景用 `!important` 合理），但 `liquid-glass.css:213-221` 为了让 LGD 顶栏保持透明，又用更高特异性的 `!important` 反向覆盖 `html.flat` 对 `.glass` 的实色降级规则，使 `.topbar.glass` 在软件渲染 `flat` 档位下仍维持透明（如果顶栏后续改为吸顶或覆盖滚动内容，需警惕文字压背景可读性）。同时 LGD 全局锁浅色使 `glass.css` 的 dark token 成为死代码，而组件局部 dark 规则残留（直接酿成 FE-01）。
- **Impact**：样式优先级变成军备竞赛，排查“为什么改了样式没生效”困难；降级模式与主题模式叠加时出现边角不可控。
- **Evidence**：`liquid-glass.css:213-214` 注释明确承认“正式仓在软件渲染/4K 自动 flat/lite 时用 !important 把 .glass 改为实色；LGD 顶栏……必须在任何渲染档位下保持透明”。本轮未在硬件 GPU 非 flat 档位实测顶栏透明重叠（见第 7 节环境限制）。
- **Recommended fix**：逐步把 LGD 收敛为单一主题 token 文件（仅保留当前生效的一套 `:root`/主题变量），降级规则只控制阴影/模糊/动画，不用 `background:... !important` 跨层互盖；清理死 token 与未使用的旧主题分支。
- **Required verification**：在 flat/lite/reduced-transparency/dark-os 四种模式组合下做全站截图回归，确保无对比度回退。

### FE-23 — 1.4MB 环境底图全路由无条件高优先级 preload 与 `background-attachment: fixed`，降级模式也全量加载
- **Severity**：Low　**Confidence**：Medium（资源字节数确定；帧率影响未做前后 benchmark）　**状态**：【代码/文件大小确定，性能影响待测】
- **Location**：`data2x/web/index.html:9-10`；`data2x/web/src/styles/liquid-glass.css:141-151`；`data2x/web/public/assets/lgd-environment.png`（实测 1,408,933 B，约 1.4MB）
- **Trigger / Preconditions**：首次访问任何路由（含 `/jobs/new` 直达）、移动端 390px、`?flat=1`/`?lite=1` 降级档位或 `prefers-reduced-transparency`。
- **Problem**：`<link rel="preload" as="image" fetchpriority="high">` 让 1.4MB PNG 以高优先级与首屏 JS/字体争抢带宽，且没有 WebP/AVIF 或小屏尺寸变体；CSS 背景使用 `background-attachment: fixed`（移动端浏览器常引起大面积重绘/合成开销）。同时 `html.flat`/`html.lite` 降级只关了卡片毛玻璃，未把背景替换成轻量纯色/渐变（已有报告 `LOGIN-BOOT-FLASH` 自己也记录了 2Mbps 限速下图片 6.5s 才下载完）。
- **Impact**：弱网首访带宽压力（为消除首帧闪烁付出的 preload 代价合理，但 1.4MB 原图规格过重）；低端设备滚动合成负担。注意：按 `rust-engineering`/SDD 性能规则，未做同环境前后 benchmark 前**不声称可提升多少帧率/LCP**。
- **Evidence**：文件字节数实测与 `liquid-glass.css` 背景声明；无 `html.flat` 下的 `background-image: none` 覆盖规则（grep 核实）。
- **Recommended fix**：将底图转为 AVIF/WebP（目标 100–250KB）并提供移动端尺寸或响应式 `image-set`；在 `html.flat`、`html.lite`、`prefers-reduced-transparency: reduce` 下用纯 CSS 渐变替代环境大图。
- **Required verification**：用项目已有 `scripts/frontend_performance.mjs` 在相同网络限速与数据量下对比优化前后的 LCP、INP 与传输字节数（保留 baseline 数据）。

### FE-24 — 多个巨型单文件组件职责膨胀，局部样式块规模庞大
- **Severity**：Low　**Confidence**：High　**状态**：【代码/构建产物事实确定】
- **Location**：`data2x/web/src/views/DataApi.vue`（3119 行）、`data2x/web/src/views/Jobs.vue`（1976 行）、`data2x/web/src/views/Modeling.vue`（1836 行）、`data2x/web/src/components/DataHealthContractEditor.vue`（约 1802 行）、`data2x/web/src/views/DataHealth.vue`（1785 行）、`data2x/web/src/components/jobs/jobForm.css`（1746 行）、`data2x/web/src/components/jobs/JobForm.vue`（1538 行）
- **Trigger / Preconditions**：日常功能迭代、多 Agent/多人并行修改同一页面。
- **Problem**：尽管 JobForm 已拆出多个 composable（方向正确，值得肯定），`DataApi.vue` 仍把接口列表、编排表单、列类型编辑、调用密钥、调用记录/审计、多个弹窗集中在单文件；40 个 Vue 文件带 `<style>` 共约 8809 行局部样式（视图与组件 `<style>` 中硬编码 hex/rgba 字面量分别有 340 和 266 处，虽部分属于局部语义色，但增加了绕过 token 的空间）。构建产物 `JobForm` JS chunk min 后达 178.25 KB（gzip 56.99 KB）、`DataApi` JS 67.61 KB（gzip 21.54 KB）。
- **Impact**：单文件跨多个独立业务域状态耦合，局部修改易引发整组件重渲染、合并冲突与回归半径扩大（SDD `code-review` §3 可维护性条目仅报告实质维护影响的问题，本条符合）。
- **Evidence**：`wc -l`、静态颜色统计与本轮 Vite 隔离构建输出。
- **Recommended fix**：优先按页内 Tab 把 `DataApi.vue` 的密钥管理、调用审计拆成懒挂载子组件（复用现有 composables，不为抽象而抽象）；把新增样式尽量收敛到组件 token 与共享类。
- **Required verification**：拆分时运行 `npm run typecheck && npm run lint && npm test` 及浏览器回归，确保 props/emits 行为不变。

### FE-25 — 存在已无任何引用的死代码文件 `lensDirective.ts`
- **Severity**：Low　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/lib/lensDirective.ts`；对照 `data2x/web/src/main.ts:8,31`（只注册了 `v-sheet`，未注册 `v-lens`）
- **Trigger / Preconditions**：后续维护者误以为项目有两套折射指令或尝试修改 `lensDirective` 期望生效。
- **Problem**：全 `src` 搜索无任何 `import` 或模板 `v-lens` 使用，属于遗留死代码（实际折射逻辑在 `lib/lens.ts` 中由 `App.vue` 直接 `attachLens` 调用）。
- **Impact**：误导维护者、增加无效代码阅读与静态分析节点负担（本轮 `naming-todo` 与关系网也会扫描它）。
- **Evidence**：全仓 grep 零引用确认。
- **Recommended fix**：确认外部自动化脚本没有字符串引用后删除该文件。
- **Required verification**：`npm run typecheck` 与 `npm test` 通过。

### FE-26 — 草稿诊断信息写入全局单键，多实例并存/卸载时互相覆盖或误删
- **Severity**：Low　**Confidence**：High　**状态**：【代码确定】
- **Location**：`data2x/web/src/components/jobs/useJobFormDraft.ts:223-243`
- **Trigger / Preconditions**：同一页面/测试中同时挂载两个 JobForm 实例（例如弹窗与页面测试并存或未来对比视图），卸载其中一个实例时。
- **Problem**：每个实例 `installDraftDiagnostics` 都覆写同一个 `window.__D2X_DRAFT_DIAG__`；实例卸载 `removeDraftDiagnostics` 时不校验当前全局对象是不是自己安装的，直接 `delete`，会把另一个仍在运行实例的诊断对象删掉。
- **Impact**：主要影响线上排障与性能/草稿自动化诊断的可信度（`frontend_audit`/`draft_concurrency` 脚本若读取该全局变量，可能拿到错误实例或丢失数据），不影响核心草稿业务逻辑本身，故评 Low。
- **Evidence**：源码安装时无条件赋值、清理时无条件 `delete` 的全局单键逻辑。
- **Recommended fix**：按实例 `draftTabId`/key 存入 `window.__D2X_DRAFT_DIAG__[instanceId]`；卸载时只删除自己的 key。
- **Required verification**：单测挂载两个不同 key 的草稿 composable，卸载其中一个后断言另一个的诊断信息仍可读。

---

## 5. SDD、测试工程、代码审查、CI 与证据链差异（PT-01 ~ PT-10）

> 说明：`.dsh/skills/sdd-engineering-agent` 与 `test-engineering` 大量规范约束的是 **AI/开发团队的交付流程与证据行为**。由于我们无法直接观察每次会话内部的提示词或口头汇报，本节只评估**可在仓库、git 历史、CI 配置、落盘文件与实际执行结果中客观核实的差异**；不把“没有按默认布局建 `specs/` 目录”机械判为违规（SDD §7 明确默认布局非强制迁移、应复用项目既有约定）。

### PT-01 — 【Blocker】生产 `0.13.0` 从未提交、未推送、未走 CI 的脏工作树多次构建上线，发布基线无法由 Git 复现
- **Severity**：Blocker（针对“已验证发布/交付基线”放行；不是指代码已导致线上宕机）　**Confidence**：High
- **Location**：`data2x/Cargo.toml:13`（工作树为 `0.13.0`，`HEAD` 中为 `0.12.9`）；`data2x/crates/data2x-server/src/engine/queue.rs`（未跟踪）、`data2x/docs/CHANGES_V0130.md`（未跟踪）；`data2x/crates/data2x-server/src/engine/runner.rs` 等 21 个未提交修改文件；`reports/liquid-glass-formal-integration-20261223/LOGIN-BOOT-FLASH-20261231.md`“生产部署”表
- **Trigger / Preconditions**：任何人按 Git 提交（`HEAD` 或 `origin/main`）检出代码去复现线上 `0.13.0` 行为、定位线上问题或回滚；或当前工作树被清理/重置/覆盖；多 Agent 并发修改同一工作树导致构建混入未预期改动。
- **Problem**：`docs/CHANGES_V0130.md`（本身未提交）自述了 `02:23`、`07:23`、`07:55` 三次生产发布（含 schema v5 迁移、`run.priority`/`run.tables` 持久化队列、租约原子抢锁变更、04:00 对账口径以及 07:55 对生产数据执行 `verify_sync.py --jobs all --sync` 自动修复 3 张表）。但 `git status` 显示 `0.13.0` 版本号和全部相关实现至今未 commit；HEAD 的 `Cargo.toml` 仍是 `0.12.9`，生产 `/api/health` 实测 `version=0.13.0`。此外本地 `main` 领先远端 `origin/main` **15 个提交**（连已提交的 5 服务 crate 拆分、LGD 登录页、首帧闪烁修复等也只存在于本机）。
- **Impact**：已上线的生产二进制无法通过 git 标签/提交重建，事故回滚或 hotfix 只能回到包含大量未提交实验的中间工作树；若本机磁盘/工作树损坏或被他人清理，线上运行的精确源码将永久丢失；违反 SDD Gate 0（分支/基线确认）、Gate 4（任务状态反映已验证现实）、Gate 6（收敛）以及 `security-audit` 对发布链路与构建产物可追溯的要求。这也使任何代码审查无法给出确定的 `base/head`。
- **Evidence**：
  - 实测 `git diff Cargo.toml` 为 `version = "0.12.9"` → `0.13.0`；`git show HEAD:Cargo.toml` 为 `0.12.9`；远端实时 `git ls-remote` 显示 `origin/main` 为 `107aa3c`（12-24），比本地 `ae5bf74` 落后 15 个提交。
  - `data2x/docs/CHANGES_V0130.md` 全文检索 `cargo test`、`clippy`、`cargo fmt`、`vitest`、`typecheck`、`npm run check` 命中均为 **0**，即变更说明详细记录了生产操作，却没有任何测试命令/退出码/计数记录。
  - 检索根目录日志与 `data/` 下 2026-12-31 修改的 `.log/.txt`，未找到新增测试 `acquire_and_start_promotes_only_pending_runs` 或 `queue::tests::parses_windows` 的落盘 `test result:` 记录（**不排除交互终端跑过未重定向落盘**，如实说明）；未跟踪的 `queue.rs` 静态只有 4 个时间窗口纯函数测试。
  - 本地 `build_0.13.0.run.log`、`build_20261231-r2.run.log`、`build_20261231-r3.run.log` 只有 docker buildx/save 命令，无测试阶段；未找到给镜像打 `org.opencontainers.image.revision` commit 标签的证据。
  - 源码文件 mtime 均早于 `build_20261231-r3.log` 时间（见 §1.1），佐证当前磁盘内容与 r3 输入高度接近，但缺少 commit 绑定这一根本保证。
- **Recommended fix**：
  1. **立即保护现场**：不要对当前工作树执行 `git reset --hard`、`git clean` 或覆盖式格式化；将未提交改动备份到独立分支/WIP 提交（在本机完成，推送远端前确认敏感信息与用户授权）。
  2. 把 0.13.0 改动拆成可审查的小提交（schema v5 / 持久化队列与租约 / 调度窗口 / Python 补数脚本 / 部署配置分离），每个提交对应明确需求与测试。
  3. 在独立干净 `git worktree` 中执行完整 Rust 测试、clippy、fmt 与审查后再推送 `origin`，给已上线基线打上可追溯 tag，并为 Docker 镜像加 `org.opencontainers.image.revision=<commit>` label。
  4. 补写 `CHANGES_V0130.md` 的真实验证记录（已跑的写命令/结果，未跑的明确标未运行），制定“禁止从未提交工作树直接发生产”的硬规则。
- **Required verification**：在另一目录从远端 clone（或 `git archive <tag>`）构建出的镜像与生产镜像代码一致；`git status` 干净；镜像 label revision 与 `/api/health` 版本、git tag 一一对应。

### PT-02 — 【High】CI 在 `main` 完全不存在且无分支保护，多份互相冲突的“待装 CI”与 CI 文档状态严重失真
- **Severity**：High　**Confidence**：High
- **Location**：`data2x/.github/workflows/`（不存在）；`data2x/docs/audit/frontend-quality-ci-pending.yml`；`data2x/docs/audit/round7-ci-workflow-pending.yml`；本地分支 `ci-workflow-pending` 中的 `.github/workflows/{ci.yml,frontend-quality.yml}`；`data2x/docs/ci.md:1-25,151`；`data2x/scripts/e2e/ci_selfcheck.py:31-32,104-110`；`data2x/docs/audit/round7-ci-run.md:1-28`
- **Trigger / Preconditions**：后续向远端 `main` push 15 个提交或直接合并 PR；维护者按 `docs/ci.md` 或运行 `ci_selfcheck.py` 检查 CI 健康度；误以为 pending yml 已是当前门禁。
- **Problem**：
  1. `main` 与 `origin/main` 均无 `.github` 目录，`round7-ci-run.md` 记录 `gh workflow list`/`gh run list` 为空、`main` 分支保护 API 404、token scopes 缺 `workflow`（GitHub 拒绝推送 workflow）——从 12-17 记录至今（14 天）一直未解决。同时 GitHub `main` 未开启禁止 force push（历史已被 `filter-branch` 强推改写一次）。
  2. 三处 CI 定义互不相同且互不兼容：
     - 本地分支 `ci-workflow-pending`（commit `9af45a2`）中的 `.github/workflows/ci.yml` 与当前 `main` **没有共同祖先**（因 filter-branch 改写历史），其 web job 只跑 `npm run build`（不含 typecheck/lint/vitest）。
     - `frontend-quality-ci-pending.yml` 的 `static` job 较完整（`npm run check`、`npm test`、`npm run build`、fixture selftest），但 `qa-e2e` 仅 `workflow_dispatch` 手动触发且需配置 `vars.DATA2X_QA_BASE_URL`（PR 不跑任何浏览器 E2E）。
     - `round7-ci-workflow-pending.yml` 的 Rust 测试只跑 `--lib`（漏掉 `crates/data2x-server/tests/sec01_startup.rs` 集成测试），clippy 不带 `--all-targets`。
  3. 文档与工具行为矛盾：`docs/ci.md` 仍把 `.github/workflows/ci.yml` 写成现有入口并称 `ci_selfcheck.py` 通过 80 项、`docs/ci.md:151` 声称无 PyYAML 时“SKIP（不计失败）”，但源码 `ci_selfcheck.py:31-32` 实测无 PyYAML 直接打印 `[FAIL] ci_selfcheck 需要 PyYAML` 并 `sys.exit(2)`（本机子 Agent 运行核实；外层 shell 因接 `| tail` 掩盖了退出码，代码 `sys.exit(2)` 已确证非 SKIP）。即便装了 PyYAML，`ci_selfcheck.py:108` 检查 workflow 文件存在也会 FAIL。
- **Impact**：所有提交（包括 schema 迁移、鉴权策略、SQL 拼接、队列并发改动）合入与发布均无远端自动质量门禁；文档让维护者误以为 CI 已覆盖构建/测试，给高风险变更提供虚假安全感。本次实测 `clippy -D warnings` 与 `fmt --check` 在已提交代码上失败，正是无 CI 门禁的直接后果（见 PT-05）。
- **Evidence**：`git ls-files` 中仅有两份 `docs/audit/*pending.yml` 无 `.github`；`git merge-base HEAD ci-workflow-pending` 退出码 1；`git show ci-workflow-pending:.github/workflows/ci.yml` 内容核对；本机 `python scripts/e2e/ci_selfcheck.py` 打印 `[FAIL]`。
- **Recommended fix**：获得具备 `workflow` scope 的授权流程后，从**当前新 `main`** 拉分支合入唯一一份主 CI（覆盖 Rust `fmt --check`、`check --all-targets`、`clippy --all-targets --all-features -- -D warnings`、完整 `cargo test --workspace`（含 `tests/` 集成测试）、前端 `npm run check`、`npm test`、构建、secret scan）；废弃冲突的 pending 文件并将无共同祖先的旧 `ci-workflow-pending` 分支重建或归档删除；修正 `docs/ci.md` 状态说明；管理员开启 required status checks、禁止 force push 与要求 PR 审查。
- **Required verification**：`git ls-tree -r origin/main .github` 非空；GitHub 上有真实成功的 check run；`gh api .../branches/main/protection` 返回 required checks；隔离 venv 安装 PyYAML 后 `ci_selfcheck.py` exit 0。

### PT-03 — 【High】历史改写与“一刀切删 JSON”使 Round 4–7 strict 证据链在当前 `main` 失效，12-24 后证据外置仓库之外
- **Severity**：High　**Confidence**：High
- **Location**：`data2x/docs/audit/RAW_EVIDENCE_REMOVED.md:15-17`；`data2x/docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND{4,5,6,7}_FINAL_REPORT.md`；提交 `107aa3c` 及旧历史 `997ab43`/`b8f9f1f`；`reports/liquid-glass-formal-integration-20261223/FINAL-REPORT.md:3-5,128`
- **Trigger / Preconditions**：新 clone 用户、CI runner 或复审者按报告引用的 manifest/JSON/截图路径核验 Round 4–7 结论，或对报告记录的 `code_head`/`evidence_head` 运行 `git merge-base --is-ancestor` 校验；跨机器访问报告中的绝对路径链接。
- **Problem**：
  1. `RAW_EVIDENCE_REMOVED.md` 说明移除的是“性能 trace、压缩运行日志”类原始数据，并保留“审计结论以各 md 报告为准……需要时用保留脚本重新采集”。但实际 176 个被删 JSON 中包含约 **99 个 strict manifest、producer runlog、测试与报告声明 JSON**（这些正是用来机器校验“报告声明与原始记录一致 + 文件哈希未被篡改 + commit 祖先链正确”的小体积关键证据，并不是大体积 trace）。
  2. `107aa3c` 用 `git filter-branch` 重写了从根提交开始的全部历史并 force push。Round 4–7 报告中的旧 commit SHA（例如 Round 7 报告中的 `d93c3e9`、`de53d23`）在当前本地对象库虽存在（指向旧历史），但实测 `git merge-base --is-ancestor <sha> HEAD` **全部返回非 0**（不属于当前 `main` 祖先链）。报告仍写着“strict checker 硬校验、SHA 绑定可复核”，在默认 checkout 下无法成立。
  3. “需要时用脚本重新采集”不能验证**历史报告**的真实性：重新运行脚本产生的是新机器、新代码、新时点的数据，哈希与旧报告快照不可能相等。
  4. 12-23 之后的 Liquid Glass 接入和登录页 QA 证据（截图、QA JSON、脚本、日志、833MB 备份 bundle）全部放在**外层 `reports/`，不被 `data2x/.git` 追踪、不随 GitHub 仓库分发**；`FINAL-REPORT.md` 使用 `<E:/SW Upload/...>` 绝对盘符链接，换一台机器或换用户名即失效。
- **Impact**：报告的可复核性与防篡改机制在当前分支事实上失效；外部评审者无法区分“当时确实测过”与“事后文本未同步”，违背 `test-engineering` 的证据可追溯要求与 `SDD Gate 5/6`（证据必须支持声明，且位置可访问）。需要肯定的是：原始大文件在本地备份分支祖先 `b8f9f1f` 与本地 bundle 中**确实存在且 bundle 校验完整**，属于“索引/分发断裂”而非“物理数据全丢”。
- **Evidence**（脚本实测）：
  - 当前 `data2x/docs/audit` 下 `.json` 文件数 **0**（git 追踪文件仅 md 53、log 41、mjs 10、yml 2）。
  - 对比 `b8f9f1f` 的 176 个 JSON 与当前磁盘：99 个名称匹配 manifest/runlog/final/test-results 的 JSON 已消失。
  - 抽取 `DATA2X_FRONTEND_REMEDIATION_ROUND7_FINAL_REPORT.md` 中文件型引用（`.json/.png/.log/.gz/.zip`）去重 56 个：仅 **5 个** `.log` 在磁盘存在，其余 **51 个**（如 `docs/audit/frontend-remediation-round7-final.json`、`frontend-evidence-runlog-round7.json`、`round7-warnings-disposition.json`、各 producer JSON 与截图目录）路径不存在。
  - `git merge-base --is-ancestor d93c3e9 HEAD` 与 `de53d23 HEAD` 均 exit 1；`git merge-base d93c3e9 HEAD` 无共同祖先；当前 `main` root 为 `dc861ea`，旧历史 root 为 `2fdb88f`。
  - `FINAL-REPORT.md:128` 写 `final-changes-web-src.patch` 为 195,636 B / 30 files，实测文件大小为 **218,924 B**（manifest 中为 25 改 + 6 新 = 31 项，与 line 125 的 31 项一致、与 line 128 文字不符）。
- **Recommended fix**：
  1. 从备份提交 `b8f9f1f` 中把**小体积的 strict manifest/runlog/结果 JSON**（不含 `.gz` trace 和批量截图）提取并重新提交到当前 `main`（或使用 GitHub Release 附件分发并给仓库内放 SHA-256 清单）。
  2. 提供 `docs/audit/COMMIT_REWRITE_MAP.md`（旧 SHA → 新重写后 SHA 对照表，可通过 `git log --cherry` 或 commit message/时间戳匹配生成），并在报告中明确 strict 链校验应指向哪个历史 ref（如打 `archive/pre-rewrite-main` 标签保留旧历史锚点）。
  3. 修正 `RAW_EVIDENCE_REMOVED.md`：“重新采集只能验证当前行为，不能替代历史哈希证据”；把对外交付报告引用的关键截图/QA JSON 纳入 Git 或 Release 资产，去除绝对盘符路径；修正 `FINAL-REPORT.md:128` 字节数。
- **Required verification**：干净目录 clone 后跑脚本检查报告引用的 manifest/JSON 存在率 100%；`git cat-file -e <ref>` 与祖先/标签映射校验通过；在没有 `E:` 盘的相对路径环境下链接检查无失效。

### PT-04 — 【High】12-24 后多个 High-assurance 变更缺乏符合 `code-review` 规范的独立 diff 审查与 Blocker/High 复审闭环
- **Severity**：High　**Confidence**：High
- **Location**：外层 `reports/DATA2X-代码与架构审查及AI整改指南.md:1-3,174-177`（未入库、审查基线为 12-23 未提交工作树）；`data2x/docs/business-boundary-review.md`；提交 `32fe15a`、`ac2b04a`、`a530566`、`5b20a77`、`5ae246c`、`edb3f29`、`c5ff221`、`1fc4bc1`、`aa84deb`、`ae5bf74` 与当前未提交队列 diff
- **Trigger / Preconditions**：将上述提交或当前工作树视为“已通过独立审查可合入/发布”。
- **Problem**：
  - 项目仅有一份较完整的 `CR-01~15` 审查报告（有行号、置信度、T01~T15 验收和复审跟踪，且诚实声明了模型独立上下文审查边界——这点肯定），但它位于仓库外 `reports/` 未随 Git 入库，审查对象写的是 12-23 未提交工作树，跟踪状态未随后续入库收敛（例如报告 line 174-177 仍写 `selectMenu.ts`/`selectMenu.test.ts` “仍是未跟踪文件”，实际两文件已在 `32fe15a` 提交入库）。
  - 12-24 之后的大型变更（`32fe15a` 把全站换肤 + `JobsRowMenu` 重写 + 后端 MV 设置 301 行 + `runner.rs` 374 行改动等打成一个混合大提交；`ac2b04a` 36 文件安全/SQL/备份/runner 修复；5 个服务边界与 crate 拆分重构；登录页 552 行重写；以及当前未提交的 +1027/−338 队列改动）没有找到基于具体 `base/head` diff、使用 `code-review` 四种标准结论（`Request changes` / `Approve with follow-ups` / `Approve` / `Needs more evidence`）的审查报告和 Blocker/High 修复后复审记录。
- **Impact**：多文件、跨权限/租约/迁移/部署边界的高风险变更主要靠开发者自检、构建和 `--lib` 测试就直接发布；本轮在后端工作树源码中一次发现 5 项 High 级数据/并发缺陷，反向印证“自检+测试通过”替代不了独立 diff 审查（`code-review` §1：“不得因测试通过就跳过代码审查”）。
- **Evidence**：在 `data2x/docs/**/*.md`、README、外层任务书和 LGD 报告 `.md` 集合中检索 `Request changes`、`Approve with follow-ups`、`Needs more evidence` 命中数均为 **0**；指定提交短 SHA（`32fe15a`、`ac2b04a`、`5b20a77` 等）在文档中提及为 0 或仅出现在部署/QA 记录里；`git show --stat` 与 `git show --name-only` 证实提交规模与 CR-14 状态过时。
- **Recommended fix**：将审查报告归档到仓库内统一目录（如 `data2x/docs/reviews/`，创建前与用户确认目录约定）；为当前未提交队列改动和 12-24 后未审的关键提交补做基于真实 diff 的审查报告（使用本报告模板字段与 4 值结论），对 High 及以上修复保留新 diff 复审记录或明确的授权风险接受人；更新 CR-14 等过时状态；避免把全站 UI 换肤与后端同步引擎/DDL 改动混在一个巨型提交。
- **Required verification**：报告中含可核对的 `git rev-parse` 解析得到的 base/head SHA、4 值结论之一、Finding 全字段与复审表；抽查报告中“未跟踪/未提交”描述与当前 `git ls-files` 一致。

### PT-05 — 【Medium】静态检查与构建门禁可被绕过：typecheck 不在 build 中、lint 警告无上限且净增、clippy `-D warnings` 与 `fmt --check` 在 HEAD 实测失败
- **Severity**：Medium（叠加发布语境是重要流程缺口；就本地构建配置本身定 Medium）　**Confidence**：High
- **Location**：`data2x/web/package.json`（`scripts.build`）；`data2x/Dockerfile:28,30,45-47`；`data2x/web/eslint.config.js:53-54`；`data2x/web/src/views/Mv.vue`；`data2x/Cargo.toml`、`data2x/Dockerfile:28-30`；`data2x/crates/data2x-server/src/api/dataapi.rs:1685`、`data2x/crates/data2x-server/src/api/mv.rs:418`、`data2x/crates/data2x-server/src/api/mv.rs`（fmt）
- **Trigger / Preconditions**：开发者或 Docker 直接执行 `npm run build` / `docker build` 作为“可发布验证”；提交新增 `any` 或 clippy 风格问题；系统 Rust 工具链升级。
- **Problem 与 Evidence（本轮实跑结果）**：
  1. **`typecheck` 不在构建中**：`package.json` 的 `"build": "vite build"` 不执行 `vue-tsc`（另有 `check` 脚本才串 `typecheck && lint`，但日常 build 不调用）；`Dockerfile:45-47` 为 `npm ci --no-audit --no-fund` + `npm run build`；本地分支 `ci.yml` web job 也只跑 `npm run build`。类型错误不能阻断生产前端构建。
  2. **lint 警告无上限且逆势增长**：`eslint.config.js` 将 `@typescript-eslint/no-explicit-any` 降为 `warn` 且脚本无 `--max-warnings` 上限。本轮 `npm run lint` 实测 exit 0，**0 error / 206 warnings**（其中 `no-explicit-any` **204** 处，另有 `vue/require-default-prop` **2** 处在 `data2x/web/src/components/jobs/JobsVirtualList.vue:29,34`）。对比 Round 7 日志 `web-check-round7-final.log` 为 `202 problems`（其中 any 200）：净增 4 个 any 全在 `Mv.vue`（4→8），来自 `32fe15a` 新增的 `catch (e: any)`。而 `round7-warnings-disposition.md` 承诺清理目标且期限 `R8-01` 正是今天 **2026-12-31**，现状与承诺方向相反。
  3. **Clippy `-D warnings` 实测在干净 HEAD 文件上失败**：本轮加载正确 MSVC INCLUDE/LIB 后运行 `cargo clippy --workspace --all-targets -- -D warnings` 退出码 **101**（162s），报 2 个 lint：
     - `clippy::needless_borrow`：`data2x/crates/data2x-server/src/api/dataapi.rs:1685:69`（`out.push_str(&crate::sql_literal::mysql_literal(&v))` 多一层 `&`）；该行由 `git log -S` 定位到 **`ac2b04a`（2026-12-24）**引入，文件相对当前 HEAD 干净。
     - `clippy::items_after_test_module`：`data2x/crates/data2x-server/src/api/mv.rs:418:1`（`mod tests` 后仍有 `struct BaseTable` 等业务定义，`lib test` 报 2 个错误）；`mv.rs` 相对当前 HEAD 也干净（最后修改提交为 `32fe15a`）。
     历史 Round 7 遗留的 `r7-rust-final-clippy.log` 只有一行 `Finished dev profile ... in 10.58s`，且 Round 7 报告中 grep `cargo clippy` 命令为 0 命中，无法证明其用了 `--workspace --all-targets -- -D warnings` 口径；12-24 后无 CI 拦截导致 lint 回归长期存活。
  4. **`cargo fmt --all -- --check` 实测 exit 1**（211 行 diff，8 个文件）：其中 7 个属于当前未提交/未跟踪改动（`jobs.rs`、`pagination_tests.rs`、`runs.rs`、`db.rs`、`lease.rs`、`runner.rs` 及新文件 `queue.rs`），但 **`crates/data2x-server/src/api/mv.rs` 相对 Git HEAD 干净**，属于已提交代码自身的格式违规（按 `rust-engineering` 格式门禁口径 HEAD 不过）。
  5. **工具链与供应链审计未固化**：无 `rust-toolchain.toml`，`Cargo.toml` 无 `rust-version` MSRV；`Dockerfile:30` 为 `ARG RUST_VERSION=1`（浮动大版本，1.100→1.101 会使 clippy 新规则直接让构建飘红）；基础镜像 `node:22-bookworm-slim`、`debian:bookworm-slim` 等未 pin digest；CI 文件里 `uses: actions/...@v4` 为可变 tag 非 commit SHA；`npm ci --no-audit` 且无 `cargo audit` 门禁（详见第 7 节本轮依赖审计也未成功获取数据）。
- **Impact**：门禁宽松使“检查全绿”的报告表述与严格工程口径出现偏差（例如只跑无 `-D warnings` 的 clippy 就说静态检查通过）；类型回归可随 `vite build` 进入生产；工具链漂移随时打破发布构建。
- **Recommended fix**：`build` 改为 `vue-tsc --noEmit && vite build` 或在 CI/Docker 中显式先跑 `npm run check && npm test`；给 lint 加 `--max-warnings=<当前基线数>` 并逐步收紧到 0，立即把 `Mv.vue` 4 个 `catch (e:any)` 改 `catch (e: unknown)` 并修正 `JobsVirtualList` props 默认值或类型声明；清理 `dataapi.rs` 多余借用、`mv.rs` test 模块位置与已提交 `mv.rs` 格式问题；固定 `rust-toolchain.toml`/`rust-version`（或 Docker `RUST_VERSION` 精确到小版本如 `1.101`）、actions 固定 commit SHA、补离线/联网 `cargo audit` 与 `npm audit` 门禁。
- **Required verification**：在干净 checkout 执行 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`npm run check`（带 `--max-warnings=206` 初始上限）全部 exit 0；故意制造一个 TS 类型错误确认 `npm run build` 失败。

### PT-06 — 【Medium】测试覆盖结构与新改动风险不匹配，时间敏感 flake 未根治、脆弱 sleep 与失配旧脚本较多
- **Severity**：Medium　**Confidence**：High
- **Location**：`data2x/web/src/**/__tests__/`；`data2x/crates/data2x-server/tests/sec01_startup.rs`；`data2x/crates/data2x-server/src/api/dataapi.rs:5642-5715`；未提交 `runner.rs`/`scheduler.rs`/`queue.rs`/`lease.rs`；`data2x/scripts/frontend_*.mjs`；`data2x/scripts/frontend_visual_metrics.mjs`（对比度算法）；`data2x/docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND5_FINAL_REPORT.md:739,768`、Round 6 报告 `:455-467`
- **Trigger / Preconditions**：高并发/多执行器/崩溃重启场景上线；并行跑全量 Rust 测试；后来者直接复跑旧 Playwright 脚本验证改版后 UI。
- **Problem 与 Evidence**：
  1. **单测结构偏纯函数**：本轮实测 Vitest 44 个文件 603 用例全过，但静态统计 **35/44** 个测试文件是纯函数/composable 测试，使用 `@vue/test-utils` `mount` 的 9 个文件中，页面级 view 挂载测试只有 `views/__tests__/JobDesigner.test.ts` 1 个文件（静态 3 个 `it` 用例）；`Jobs.vue`、`Notify.vue`、`Quality.vue`、`Metrics.vue`、`DataApi.vue`、`Connections.vue` 的页面级行为主要依赖 `scripts/` 下未接入 CI/npm test 的外部 Playwright 脚本。这也是 FE-03、FE-07、FE-09 等缺陷能通过 603 个单测的原因。
  2. **新队列并发核心改动测试极少**：`runner.rs`（diff 约 456 行变更区）、`scheduler.rs`（约 98 行变更区）没有新增 `#[tokio::test]` 并发/恢复测试，只有 `queue.rs` 4 个时间窗口纯函数测试和 `lease.rs` 1 个 `acquire_and_start` 测试。Rust 测试几乎全在 lib 内部（299 `#[test]` + 137 `#[tokio::test]`），`crates/*/tests/` 集成测试目录只有 `sec01_startup.rs` 一个文件（4 用例），且 `round7-ci-workflow-pending.yml` 跑 `--lib` 会把它排除。第 6 节中多条后端 High（PENDING 优先级篡改、队头饥饿、跨进程去重）本可由集成测试直接拦截。
  3. **真实墙钟 sleep 阈值测试导致反复 flake 而靠重跑处置**：`dataapi.rs:5664-5705` 用 `Sleep(3000ms)`/`Sleep(700ms)` 配合 `Instant::now()` 与 `elapsed < 1600ms` 墙钟断言。Round 5 日志显示 `407` 用例规模下跑 1 fail（822s）后隔离重跑通过，Round 6 隔离重跑仍失败（1.707s > 1.6s）——报告如实记录未粉饰（值得肯定），但未改用 `tokio::test(start_paused = true)` 或注入时钟根治，造成每次全量 lib 测试耗时 **823 秒（约 13.7 分钟）** 且易假失败。
  4. **Playwright 脚本固定 sleep 多、部分旧脚本已失配未退役**：静态扫描 40 个 `scripts/frontend_*.mjs` 有 `sleep(>=100ms)` 字面调用 **189** 处、`waitForTimeout(>=100ms)` **72** 处（含故意等待，非全部缺陷，但比例偏高）。`FINAL-REPORT.md:104` 自己承认 `scripts/frontend_jobs_virtual_round5.mjs` 等历史脚本仍直接点击行内“编辑/建表语句”按钮，而 UI 已把这些操作收进 Overflow 菜单，“需要先开菜单……本轮未更新所有历史脚本”。
  5. **视觉指标检测工具的精度局限**：`scripts/frontend_visual_metrics.mjs` 的对比度背景函数对 `backgroundImage` 渐变只取第一个 `rgba` stop 近似（代码注释自述“渐变取首色近似”）、忽略背景图片本身（环境图！）与相邻背景图像素差异，并跳过祖先 `opacity < 0.98` 的元素（意味着半透明容器内文字整批不查对比度）。它的 selftest 能验证代码按规则触发，但不能把“脚本 0 低对比度”等同于严格 WCAG 对比度达标（例如 FE-01 在渐变半透明场景下用逐 stop 精确计算才发现）。
- **Impact**：高并发队列回归缺乏自动化护栏；测试套件慢且 timing flake 消耗重跑成本；脚本与 UI 漂移后产生误导性失败或假绿；近似对比度检查给出过度乐观结论。
- **Recommended fix**：为 `dispatch_pending`/`acquire_and_start` 增加多进程/多 state 临时 SQLite 并发抢锁、维护窗口 50+ 队头饥饿、取消/崩溃恢复、`run.tables` 损坏 fail-closed 的集成测试；用 `start_paused` 或可控时钟替代 deadline 测试的墙钟 sleep；为关键组件与页面补基于 `@vue/test-utils` + mock API 的状态测试（loading/empty/error/403/dirty）；将有效 Playwright 脚本接入统一入口并标注环境前提，退役或更新已失配的 round5 旧脚本；`visual_metrics.mjs` 跳过 opacity 折减元素的策略改为按有效透明度合成对比，或明确声明仅作为粗筛工具。
- **Required verification**：新并发集成测试连续运行 5 次全部通过（含正常负载与满载）；`sec01_startup` 在 CI 中实际执行；保留的浏览器脚本在 CI 或定期 smoke 中有最近一次通过记录。

### PT-07 — 【Medium】12-24 后 High-assurance 工作缺少需求→验收→测试→证据收敛矩阵，文档出现路径与任务状态漂移
- **Severity**：Medium　**Confidence**：High
- **Location**：`data2x/README.md`（270KB，含未提交改动段）、`data2x/docs/CHANGES_V0130.md`；外层两份任务书 `DATA2X_安全与数据一致性整改任务书.md`、`DATA2X_一次性完整审计与集中整改任务书.md`；对照 `data2x/docs/audit/DATA2X_REMEDIATION_PLAN.md`（早期良好约定）
- **Trigger / Preconditions**：新接手的 AI 或工程师只依据 README/CHANGES/外层任务书判断“哪些已实现并验证、哪些只在生产临时改过、哪些被后续用户确认修改过”。
- **Problem**：
  - **按 SDD §7，缺 `docs/engineering/constitution.md` 或 `specs/` 目录本身不构成违规**（项目有自己的 `docs/` + 任务书 + PLAN/REPORT 约定，早期用 `SEC-01`、`P1-10`、`R7-01` 等稳定编号也符合追踪精神）。真正的问题是 **12-24 之后**的 High-assurance 变更（schema v5、资源队列、5 服务拆分、LGD 换肤与多次生产发布）退化为 README/CHANGES 追加式记录：缺少可客观判定通过/失败的验收标准（AC）与测试/证据的对应表、缺少 SDD Phase 9 要求的 `Verified / Partially verified / Not implemented / Blocked` 收敛状态分类。脚本在项目文档与报告中检索 `FR-`/`NFR-`/`AC-` 标准编号与“追踪矩阵/traceability”为 0（说明：项目自有 `SEC/P1/R7` 编号本身可替代 FR，关键是要有验收标准与测试证据映射）。
  - 外层两份任务书原文都明令“不要自动部署、不自动 push”，至今文件本身未回写“经后续用户确认已执行部署/上线”的状态与指向最新报告的索引，只读任务书会得到与生产现状相反的结论（`docs/business-boundary-review.md` 对首页边界有单独记录用户确认修订，是好的局部例子，但未形成统一约定）。
  - 路径漂移：`data2x/README.md`（未提交 diff 附近约 2391 行）仍引用 `tools/verify_sync.py`，但 `git ls-files tools | wc -l` = **0**（`data2x/.gitignore:31` 忽略 `tools/`），正式受 Git 追踪并打入镜像的脚本是 `data2x/tools-runtime/verify_sync.py`（`Dockerfile` `COPY tools-runtime`）。干净 clone 的用户按 README 找不到 `tools/verify_sync.py`。
- **Impact**：规格意图、用户中途确认的范围变更与最终实现之间的差异散落在数十个报告和未提交文件中，易把“线上观察到一次成功”误认为“需求已验收收敛”。
- **Evidence**：上述 git 跟踪统计与全文检索命令结果（见 PT-01、PT-04 交叉核实）。
- **Recommended fix**：沿用项目现有 `docs/` 体系不另起炉灶，为每个 High-assurance 变更写一份轻量 `docs/changes/YYYYMMDD-<slug>.md`（含风险分级、稳定需求/验收编号、base commit、任务状态 verified/partial/blocked、测试→证据表、生产变更与回滚记录）；在外层任务书顶部补一行“实施状态与后续用户批准变更索引”；修正 README 脚本路径为 `tools-runtime/verify_sync.py`。
- **Required verification**：随机抽 5 条 CHANGES/README 的“已修复/已验证”声明，能顺链找到验收条件 → 具体测试文件:用例 → 含命令与退出码的执行记录；README 中所有仓库内相对脚本路径均存在。

### PT-08 — 【Medium】外层多副本/临时产物/无共同祖先分支污染关系网，`begin/verify` 门禁因基线噪音被习惯性忽略
- **Severity**：Medium　**Confidence**：High
- **Location**：外层 `AGENTS.md`、`.logic-map/audit-report.json`、`.logic-map/audit-ignore.json`、`.logic-map/changelog.md`、`.logic-map/naming-todo.json`；同级 `backups/`、`data2x_baseline_r3/`、`data2x_r4_*_dist/`、`data2x-liquid-glass-demo/`；`data2x/data/_testtmp/`、`data2x/*.log`、外层根 `*.log`
- **Trigger / Preconditions**：AI 按 `AGENTS.md` 运行关系网扫描、`begin`/`verify`；新成员在目录树或 `git branch` 中选择工作副本或合并分支。
- **Problem 与 Evidence**（解析本轮 `.logic-map/audit-report.json` 及子 Agent 复核）：
  - 关系网本次扫描登记 `sourceFiles = 6282`、结构告警 **54 项（高危 32、中危 1、低/提示 21）**。但主仓正式源码相关的告警只有 **2 个 low 孤立节点**（`data2x/_apply_docs.py` 文档拼接脚本与 round4/5 本地脚本节点）；2 个 `source_cycle` 高危分别落在 `backups/.../api/jobs.rs` 和 `data2x-liquid-glass-demo/.../api/jobs.rs`（属 Rust 模块互引的静态扫描判定，非运行时初始化崩溃）；30 个 `source_issue`（断链 import）**全部在 `_testtmp` 临时测试目录**（15 个在 `backups/.../data/_testtmp`，15 个在主仓 `data2x/data/_testtmp`）。
  - 独立源码复核主仓前端：`web/src` 144 个模块跑 Tarjan SCC，唯一环组 `jobsList.ts ↔ jobsGroupsCursor.ts ↔ api.ts` 的回边都是 `import type`（TypeScript 编译期擦除，**不产生运行时循环依赖**）；3 个“断链”均为 `?raw` 后缀资源导入（文件实际存在）。主仓 Rust 确有 `api/jobs.rs:1794` 调 `api::jobs_groups::list_groups` 而 `api/jobs_groups.rs:24` 引用 `api::jobs` 的模块互引，但 Rust 模块间类型/函数互引本身可编译，不夸大为运行时 bug（作为代码结构 Low 建议共享类型下沉到叶子模块）。
  - `data/_testtmp/` 累计 **4,985 个文件 / 约 1.64 GB**；`data2x` 根目录散落 **59 个 `.log`** 及 `_apply_docs.py`、`.qa-orig.txt`（127 KB）、`_cov_tmp/`、`target-next/`、0 字节 `data2x-0.5.tar.gz`；外层根目录另有 **76 个 `.log`**。（核查更正：`data2x/tools-runtime/` 当前只有 8 个条目，**没有**遗留 `_queue*.log`，未把旧目录快照当作当前事实。）这些大多被 `.gitignore` 忽略未污染 Git tree，但污染本地 Gate 0 与扫描器。
  - `audit-ignore.json` 只按指纹忽略了 4 个特定节点，未在目录层面排除 `backups/`、`**/data/_testtmp/`、构建产物 `dist/assets`，导致 `.logic-map/naming-todo.json` 出现 **19 个待起中文业务名模块**，其中包含打包后的 `data2x_r4_after_dist/assets`（`api-BtAKAApc.js` 等哈希 bundle）、`data2x_r4_baseline_dist/assets`、`backups/...` 和 demo 目录（给压缩/哈希产物起中文业务名没有意义，治本应是排除扫描）。
  - `.logic-map/changelog.md` 中“未通过 begin 登记”的外部写入计数达 **2077** 次；多份部署报告（如 `LOGIN-LGD-20261227.md:120`、`LOGIN-BOOT-FLASH-20261231.md:94`）如实记录了 `logic-map verify` 返回 **1**（归因于基线噪音）随后仍 commit 并部署。说明 `verify` 门禁在当前工作区已因噪音沦为“解释后忽略非零”。
  - 本地分支 `ci-workflow-pending`、`experiment/liquid-glass-layout-calibration`、`backup/pre-slim-20261224` 经 `git merge-base` 实测与当前 `main` 均无共同祖先（exit 1），误把 `ci-workflow-pending` 合并进 `main` 会拉入旧历史结构。
  - **本报告自身收尾的 `verify` 实测再次印证**：本次只登记并只改了一个 Markdown 报告文件（`task-62f280`），收尾运行 `verify` 仍返回 **exit 1**（31.91s），报“新增 33 项相关提醒”，而这 33 项**全部**落在 `backups/data2x-before-liquid-glass-...`、`data2x-liquid-glass-demo/`、`data2x_baseline_r3`、`data2x_r4_*_dist` 的循环依赖/失效相对引用/孤立节点上（0 项指向主仓 `data2x` 源码或本报告）。此外在 Git Bash 下运行 `verify` 还会因 `process.cwd()` 盘符为小写 `e:` 而 `activity.json` 登记为大写 `E:` 被判定“找不到此 `--task-id`”（改用大写盘符 PowerShell 后才进入真实扫描）。这说明当前 `verify` 结论已无法区分“本次改动引入的问题”与“外层非源码目录基线噪音”。
- **Impact**：关系网高危告警失真（32 高危里 31 个来自备份/临时目录/demo），真正主仓风险被淹没；`begin/verify` 与 `AGENTS.md` 规则流于形式；多副本目录与无祖先分支增加改错代码、合错分支的风险。
- **Recommended fix**：把 `backups/` 与历史 `*_dist`/baseline 快照移到工作区外的归档目录（先确认无人引用）；在关系网忽略配置中按路径排除 `backups/`、`**/data/_testtmp/`、`target/`、`**/dist/assets/`、同级实验 worktree（而非只按指纹忽略单个节点）；为 3 个无共同祖先的归档分支加 `archive/` 前缀并在 README 标明禁止直接 merge 进 main；将日志与临时产物重定向到系统 temp 或统一忽略的 `tmp/` 目录；明确 `AGENTS.md` 中 `begin` 登记只针对源码/文档编辑，不把自动化测试生成物算作违规写入。
- **Required verification**：更新忽略规则后重跑扫描，`sourceFiles` 显著下降，`source_issue`/`source_cycle` 高危只反映主仓正式源码；`naming-todo.json` 不再包含 dist 哈希产物与临时目录；`verify` 在干净改动上能稳定返回 0。

### PT-09 — 【Low】示例代码含内网 IP/`root` 默认账号，公开仓库历史对象仍可访问且未跑过全历史 secret scan
- **Severity**：Low　**Confidence**：High（当前文件与公开设置事实）/ Medium（历史是否含真实口令的残余风险）
- **Location**：`data2x/crates/data2x-server/examples/sql.rs:17`；`reports/liquid-glass-formal-integration-20261223/GITHUB-SLIM-20261224.md:3,37`（公开仓库 `https://github.com/acebbbbbb/data2x`）
- **Trigger / Preconditions**：公网访问者查看公开仓库源码或按旧 SHA 读取 GitHub 未 GC 的历史 commit 对象。
- **Problem**：`examples/sql.rs:17` 的示例默认 DSN 含内网主机地址 `192.168.140.57` 与 `root` 用户（不含口令）；公开部署文档中也公开了生产入口 `http://192.168.140.59:8787`（我们本轮也可直接访问其 `/api/health`）。`filter-branch` + force push 后，旧 commit SHA 在 GitHub 仍返回 200（`GITHUB-SLIM` 自述），而 gitleaks 从未在 GitHub Actions 实际运行过。
- **Impact**：暴露内网拓扑与默认管理账号习惯（`root`），为针对内网的社工/探测提供信息。当前源码抽查中 `password` 字面量均为 `#[cfg(test)]` 测试值或防泄漏负向测试合成串（如 `qa_body_token_value`），**未发现当前代码硬编码真实生产口令**；但未做全历史离线 secret scan，不能断言历史提交从未泄露过凭据（明确区分“当前抽查未见”与“已充分覆盖”）。
- **Evidence**：`examples/sql.rs:17` 源码、远端 GET 健康检查 200、`GITHUB-SLIM-20261224.md` 自述记录。
- **Recommended fix**：示例改为无内网默认 IP/用户（未传参数时提示通过环境变量传 DSN）；在本地离线安装 gitleaks 对当前 `main` 全历史与 `b8f9f1f` 旧历史做一次扫描，若发现真实历史凭据按安全事件**轮换凭据**（只删历史不够）；非技术公开分享场景考虑将文档内网 IP 泛化或改为私有仓库。
- **Required verification**：本地 gitleaks 报告 0 个未处理真实凭据 finding；`grep -rn "192.168.140" data2x/crates/data2x-server/examples/` 无命中。

### PT-10 — 【Low】测试使用模块私有 `ENV_LOCK` 改进程级 `DATA2X_DBT_DIR`，并行测试污染 `paths::tests`
- **Severity**：Low　**Confidence**：High（已捕获并行运行断言失败现场，单独重跑与串行小集合均通过）
- **Location**：`data2x/crates/data2x-server/src/api/system.rs:554-585,631,1102`；`data2x/crates/data2x-server/src/paths.rs:10-18,29-36`
- **Trigger / Preconditions**：`cargo test -p data2x-server --lib` 多线程并行运行时，`api::system::tests` 中 `download_rejects_oversize_and_missing_with_audit`（`Fixture::new("limits", ...)`）等测试持有本模块私有 `ENV_LOCK` 设置 `DATA2X_DBT_DIR` 的同时，`paths::tests::dbt_dir_follows_work_dir_parent_and_default` 并发执行（它不持有该锁，也不做 env 隔离）。
- **Problem**：`std::env::set_var` 修改的是整个测试进程共享的全局环境变量。`ENV_LOCK` 只序列化了 `api::system::tests` 模块内部的测试，无法约束模块外的 `paths::tests`；而 `paths::dbt_dir()` 每次调用都实时读取 `DATA2X_DBT_DIR`，没有任何同步保护。本轮 `cargo test --workspace --lib` 中该用例断言失败的 `left` 值精确为 `...\\tmp\\data2x-system-12116-limits-4-1798684916991965300\\data\\dbt`（正是 `Fixture::new("limits", ...)` 创建的临时 dbt 目录），`right` 为 `"data/dbt"`。
- **Impact**：并行单测出现随机失败（flake），违反 `test-engineering` “测试相互隔离、不依赖执行顺序与并发时序”的要求；开发者容易用盲目重跑或全局 `--test-threads=1` 掩盖它，既拖慢测试又可能掩盖真正的回归。
- **Evidence**：`cargo-test-lib.log` 中 `paths.rs:34:9` panic 的 `left` 路径含 `data2x-system-12116-limits-4-...`；`system.rs` 的 `EnvGuard` 只锁本模块 `static ENV_LOCK`；复测时改用系统默认 TEMP 单独跑 3 个失败用例、以及 `--test-threads=1` 跑 5 个失败用例，`paths` 用例**均通过**，确认非 `dbt_dir` 产品函数逻辑错误。
- **Recommended fix**：将 `paths::dbt_dir` 拆出纯函数 `fn dbt_dir_from(env_val: Option<&OsStr>, work_dir: &str) -> PathBuf` 供单测直接测纯逻辑（治本）；必须改进程级 env 的测试统一使用 crate 级共享锁（如 `#[cfg(test)] pub(crate) static TEST_ENV_LOCK`）替代各模块私有锁，或在独立集成测试 target 中隔离。
- **Required verification**：默认多线程并行下连续执行 3 次 `cargo test -p data2x-server --lib`，`paths::tests` 与 `api::system::tests` 均无交叉污染失败；静态检查所有写 `DATA2X_DBT_DIR`/`DATA2X_DB` 的测试均使用同一共享锁。

---

## 6. Rust 工程、数据库与脚本、安全专项差异

> 归属说明：本节 `data2x/tools-runtime/` 是受 Git 追踪且打入生产镜像的运行脚本；未提交工作树改动已在第 5 节 PT-01 单独定责（Blocker 发布流程问题），本节只评价代码/脚本逻辑本身的正确性缺陷，不重复给“未提交”定级。后端 High 并发缺陷基于**确定性代码路径与状态机推演**确认（非概率猜测），本轮未在真实 HANA+Doris 环境做破坏性并发复现（遵循 `security-audit` 与 `SDD 3.4` 边界）。

### 6.1 后端并发与 Rust 工程（BE-01 ~ BE-11）

#### BE-01 — 手动停止 RUNNING 运行未等待底层 native 线程退出即释放资源锁并立即派发下一任务，可并发写同表/混写 spool
- **Severity**：High　**Confidence**：High　**归属**：存量停止逻辑 + 未提交队列即时派发叠加放大（当前磁盘源码，mtime 早于 r3 构建）
- **Location**：`data2x/crates/data2x-server/src/api/runs.rs:218-246`；`data2x/crates/data2x-server/src/engine/native.rs:971-978,986-990`；`data2x/crates/data2x-server/src/engine/runner.rs:47-62,557-570,1442-1472,1648-1653,2400-2409`；`data2x/crates/data2x-server/src/engine/lease.rs:205-214`
- **Trigger / Preconditions**：native 引擎（默认）长任务 A 正在 RUNNING，队列中有同资源（同一 HANA→同一 Doris 库）PENDING 任务 B；用户调用 `POST /api/runs/{id}/stop` 停止 A。
- **Problem**：`runs.rs:218` 立即把 `run.status` 改为 `STOPPED`，`native.cancel()` 只设置 `AtomicBool`（底层 reader/uploader 只在分片边界检查该标志，`done` 在线程全部结束后才置 true）。`runner.rs:1442-1472` 轮询看到 STOPPED 后只做一次 `cancel`、更新 `run_table` 状态就 `break`，随后 `stopped_by_user` 直接跳出并返回（第 1651 行）——**没有像租约丢失路径 `abort_orphan_work`（第 47–62 行）那样等待句柄 `done`**。外层 `launch_run` 立即 `gate.release`、`release_run`（删 `resource_lease`）并调用 `dispatch_pending`（`runner.rs:558-570`）；同时 `lease.rs:206-214` 的 `reconcile_tx` 也会因 `run_id NOT IN (SELECT id FROM run WHERE status='RUNNING')` 在租约未到期前提前删掉 A 的资源锁。此外 spool 目录键不含 `run_id`（`runner.rs:2400-2409`），B 启动时可能检测到同 `spool_sig` 的未确认分片走“断点续灌”跳过 TRUNCATE 重放。
- **Impact**：A 的在途上传线程仍在写目标表，B 已拿到资源锁开始写同一目标表（或同时读写同一批 spool part 文件），造成目标数据重复、错乱、部分覆盖；与用户看到“已停止”的预期相反，违背 `database-engineering` 数据正确性与并发写边界要求。
- **Evidence**：主 Agent 逐行回查 `runs.rs:218-246` 与 `runner.rs:1442-1472,1651-1653`：STOPPED 分支确实无 `done` 等待逻辑（对比同文件第 47–62 行孤儿恢复分支明确等待句柄完成）。代码路径闭合。
- **Recommended fix**：`stopped_by_user` 分支退出前调用与租约丢失一致的 `abort_orphan_work`（或有界等待所有 `native_key` 的 `done`），超时未退出前保留租约至自然过期并记录告警；`reconcile_tx` 清理非 RUNNING 运行租约时对 `STOPPED` 未确认退出的任务保留租约/加宽限期；`release_run`/`gate.release` 只在确认底层线程结束后执行。
- **Required verification**：Rust 集成测试用可控 mock 慢上传任务 A（cancel 后最后一批 PUT 延迟 5s 完成），预置同资源 PENDING B，调用 stop → 断言 A 句柄 `done` 前 B 不得变 RUNNING、`resource_lease` 不被他人获取，两批上传时间窗不重叠。

#### BE-02 — 拆分部署下对账/回填绕过 `executor_url` 在 control 本地执行，且 control 会偷跑全局 PENDING 队列、对账运行中保护失效
- **Severity**：High　**Confidence**：High　**归属**：存量旁路（`reconcile`/`backfill` 直调 `start_with`）+ 未提交队列派发无角色门禁扩大
- **Location**：`data2x/crates/data2x-server/src/engine/reconcile.rs:339-351,489-494`；`data2x/crates/data2x-server/src/engine/backfill.rs:167-176`；`data2x/crates/data2x-server/src/engine/runner.rs:211-293,321`（`dispatch_pending` 内无 role 判断）；`data2x/crates/data2x-server/src/boot.rs:218-245`
- **Trigger / Preconditions**：生产五服务拆分模式（`role=control`，配置了 `DATA2X_EXECUTOR_URL`），触发 `POST /api/backfill`、`/api/incremental` 转回填、`POST /api/jobs/{id}/reconcile`（`fix_missing=true`）或自动对账 sweep。
- **Problem**：
  1. 正常 `runner::start` 会经 `remote::start_sync` 走 HTTP 发给 executor；但 `backfill.rs:167` 与 `reconcile.rs:339` 直接调用本地 `runner::start_with` → `start_with_priority`（`runner.rs:292`）无条件在本进程调用 `dispatch_pending(&state)`，而 `dispatch_pending`（`runner.rs:321`）**没有检查进程 role**。
  2. `dispatch_pending` 查询共享 SQLite 中**全部** PENDING（不只本次触发的那一条），由当前 control 进程 `acquire_and_start` 把 owner 写为 control 后在本进程 `launch_run` 执行 HANA→Doris 搬数。结果一次对账触发会把本应给 executor 的全局高优先级队列任务抢到 control 容器里跑（control 与 executor 各自的 `MAX_RUNS` 并发额度独立，总并发翻倍且消耗控制面资源）。
  3. `reconcile::sweep` 的“正在跑的任务不动它”只检查 `state.running`（本进程内存锁，`reconcile.rs:489`），而拆分部署下同步实际运行在 **executor** 进程，control 的 `state.running` 为空——于是 control 上的对账照样执行 `DELETE FROM` 删键（`fix_extra=true`）和补灌。
- **Impact**：重 IO 同步负载进入控制面进程、跨角色抢队列；对账在 executor 仍写数据时删除目标行（源码注释自己写明“边同步边删行，结果谁也解释不清”），造成数据误删或不一致。对照生产拓扑：文档确认 `140.59` 是五服务拆分 quadlet 架构，且 reconcile 路由挂在 control。
- **Evidence**：回查 `runner.rs:318-335`（`dispatch_pending` 签名与循环内无 role 判断）、`reconcile.rs:337-352`（直接 `runner::start_with`）与 `reconcile.rs:486-494`（仅查 `state.running`），调用链闭合。
- **Recommended fix**：`backfill` 和 `reconcile` 发起同步统一走 `remote::start_sync`（支持传 tables 子集的远端封装），尊重 `executor_url`；在 `runner::start_with_priority` 与 `dispatch_pending` 内加角色硬门禁（非 `all|executor` 角色绝不本地 `launch_run`/抢租约，只入队并 HTTP 通知 executor 唤醒派发）；对账写模式的“运行中检查”改为查共享 DB `run WHERE job_id=? AND status IN ('RUNNING','PENDING')`（同时检查 PENDING，避免刚入队未开跑时被并发对账写入）。
- **Required verification**：构造 `role="control"` + 非空 `executor_url` 指向 mock executor HTTP 服务的 AppState → 触发 backfill/reconcile `fix_missing` → 断言请求发往 executor、control 本地 native 执行计数为 0、`dispatch_pending` 直接返回；DB 预置该 job RUNNING 记录后调对账写模式断言 0 条 DELETE。

#### BE-03 — 撞已有 PENDING 时“抬旧行优先级到 100 再报错跳过”篡改维护窗口豁免范围并丢弃本次请求参数
- **Severity**：High　**Confidence**：High　**归属**：本次未提交改动引入
- **Location**：`data2x/crates/data2x-server/src/engine/runner.rs:224-258`；`data2x/crates/data2x-server/src/engine/queue.rs:21-23`；`data2x/crates/data2x-server/src/engine/scheduler.rs`（普通 cron 入队 `PRIO_NORMAL`）；`data2x/tools-runtime/refresh_table.py:199-213`
- **Trigger / Preconditions**：目标 job 已有一条 `PENDING` 运行（例如调度器按 cron 正常入队的 `priority=0, tables=NULL` 全任务运行），此时维护/补数请求以 `priority=100`、指定 `tables` 子集触发同一 job。
- **Problem**：`start_with_priority` 发现 active 为 PENDING 且 `priority > PRIO_NORMAL` 时，先把**旧的那条 PENDING 行**执行 `UPDATE run SET priority = MAX(priority, 100)`，然后 `bail!("任务已有未结束的运行（run #id PENDING），本次跳过")`（`runner.rs:257`）。它**既不更新旧行的 `tables`/`params`**（旧行仍是全表/普通 cron 参数），也不创建带本次 tables 的新运行。而维护窗口放行条件 `allowed_during_reserved` 只认 `priority >= 100`（`queue.rs:21-23`）。
- **Impact**：
  1. 一条本应在 04:00 维护窗口内继续静默排队的普通 cron 任务被抬成 `priority=100`，立刻获得维护窗口豁免提前执行——**维护窗口静默保护被旁路**。
  2. 补数脚本收到含“未结束”的报错后（`refresh_table.py:199-213`）每 10s 重试直到 1800s 超时；期望的“只跑指定表”在本次运行根本没发生（跑的是全表普通参数），后续重试成功后又可能再补跑一次，单表被重灌两遍且补数延迟可达数十分钟。
- **Evidence**：主 Agent 回查 `runner.rs:224-258`：`UPDATE run SET priority = MAX(priority, ?)` 与紧接着的 `bail!` 原文确认；参数 `tables`/`params` 全程未写入旧行。
- **Recommended fix**：撞 PENDING 时**绝不修改原 run 行**；仅当规范化后的 `tables` 与 `params` 与原 run 完全一致时才允许考虑合并/抬优先级，否则保持原行不变并返回结构化 HTTP 409 + 稳定错误码（如 `job_active`）与 `existing_run_id`；补数脚本按 `existing_run_id` 等待终态或把自己的补数意图作为独立队列项登记（独立 run 或明确的任务合并表），不靠改别人的优先级。
- **Required verification**：集成测试预置 `priority=0, tables=NULL` PENDING → 以 `priority=100, tables=[指定表]` 调用 → 断言原 run 的 `priority` 仍为 0、`tables` 未变；在维护窗口内断言原 run 不被派发、调用方收到结构化冲突而非文本匹配。

#### BE-04 — 冲突错误文案改变导致回填重试、链式队列 `SKIPPED` 与手动运行尾部重试三处字符串匹配失效
- **Severity**：Medium　**Confidence**：High　**归属**：本次未提交改动直接引起的回归（消息字符串接口未同步更新调用方）
- **Location**：`data2x/crates/data2x-server/src/engine/runner.rs:257`；`data2x/crates/data2x-server/src/engine/backfill.rs:175-188`；`data2x/crates/data2x-server/src/engine/chain.rs:180-190`；`data2x/crates/data2x-server/src/api/jobs.rs:1654-1669`；`data2x/crates/data2x-server/src/engine/runner.rs:2738-2747`（`wait_idle` 只查本地 `state.running`）
- **Trigger / Preconditions**：回填分段执行或链式变更触发时，目标 job 已有 RUNNING/PENDING 运行而返回新文案。
- **Problem**：新文案为 `"任务已有未结束的运行（run #{id} {st}），本次跳过"`，而 `backfill.rs:181-185` 只匹配 `"正在运行中"` / `"排队中"` / `"已达并发上限"`，新文案**三个都不含**；`chain.rs:183` 只匹配 `"排队中"`；`jobs.rs:1654` 也只匹配旧词。另外 `jobs.rs` 匹配后的 `wait_idle` 只查当前进程的 `state.running`（在 control 上查 executor 运行的 job 恒为 false 立即返回）。
- **Impact**：回填段遇到正常并发冲突不再 sleep 20s 重试，而是直接把整张回填单判 `failed`；变更链正常避让被记成 `FAILED` 并写入 `chain_run.last_status='FAILED'`（引发虚假失败告警噪音，水位不推进）；手动运行入口的尾部重试逻辑成为永不执行的死代码。
- **Evidence**：主 Agent 并排回读 `runner.rs:257` 字符串字面量与 `backfill.rs:181-185`、`chain.rs:183` 的 `contains(...)` 条件，字面量完全不包含所需子串，100% 确定匹配失败。
- **Recommended fix**：废除“用中文错误子串做控制流”，为冲突返回结构化错误（`ApiError` 409 + 稳定 `code="job_active"` 或 Rust 自定义错误枚举），`backfill`/`chain`/`run_now` 按类型或错误码分支处理；`wait_idle` 在拆分模式下改查共享 DB 的 `run` 状态。
- **Required verification**：Rust 测试模拟目标 job 已有 PENDING 与 RUNNING：断言 backfill `drive` 不标 failed 而是等待后重试成功；chain 触发返回 `SKIPPED` 且不写失败状态。

#### BE-05 — `dispatch_pending` 的 `LIMIT 50` 与“未启动即 break”造成确定性队头饥饿；HTTP 内联同步派发留下超时幽灵 PENDING
- **Severity**：Medium　**Confidence**：High　**归属**：本次未提交改动引入
- **Location**：`data2x/crates/data2x-server/src/engine/runner.rs:292,321-394,464-466`；`data2x/crates/data2x-server/src/engine/remote.rs:85-90`（30s HTTP 超时）
- **Trigger / Preconditions**：队列中前 50 个候选（按 `priority DESC, id ASC`）因处于维护窗口禁跑或争抢同一忙资源而全部 `continue` 未启动，但第 51 个候选是允许跑的维护任务或独立空闲资源任务；或 HTTP `/internal/sync/start` 在 SQLite 锁繁忙时同步执行完整 dispatch 超过 30s。
- **Problem**：
  1. `dispatch_pending` 每轮只取 `ORDER BY r.priority DESC, r.id ASC LIMIT 50`，循环中遇到窗口拦截/gate 占用/Busy 全部 `continue`；当这 50 行没启动任何一条时，第 464–466 行 `if !started { break; }` 直接退出，**不再扫描第 51 行以后**。确定性例：维护窗口内有 ≥50 条 `priority=0` 普通 PENDING 排在前面，一条名称 `刷新·*`（虽被 `allowed_during_reserved` 显式放行）或 `priority=100` 但排在 50 名之外的维护项整窗不会被检查；同理前 50 条都抢同一忙资源 A 时，后面完全空闲资源 B 的任务被无限压后。
  2. `start_with_priority` 在 HTTP handler 里内联 `await dispatch_pending` 并持有进程级 `DISPATCH_LOCK`（tokio Mutex 跨 SQLite `BEGIN IMMEDIATE` 写事务，busy_timeout 10s）。而 `create_pending_run` 在派发前已经把 PENDING 行**提交入库**——一旦派发慢导致远端 30s HTTP 超时或客户端断开取消 handler future，库里已留下 PENDING 记录，后台派发器稍后仍会把它跑掉（调用方却以为触发失败/超时，重试又触发冲突）。
- **Impact**：特定任务可无限期饥饿；调用方收到超时但任务稍后“幽灵执行”，重试引发更多冲突与运维困惑。
- **Evidence**：主 Agent 读取 `runner.rs:321-335` 的 `LIMIT 50` SQL 与子报告标注的 `!started break`、先提交 PENDING 再 dispatch 的顺序核实一致。
- **Recommended fix**：候选扫描改为 keyset 分页循环直到扫完队列或成功派发足够任务（或把“同资源无 RUNNING、窗口放行”条件下推到 SQL `WHERE` 过滤后再 `LIMIT`）；把 `start_with_priority` 改为**只入队 + `tokio::sync::Notify` 非阻塞唤醒后台派发循环**，不在 HTTP 请求内同步跑完整 dispatch。
- **Required verification**：插入 50 条普通 PENDING + 1 条第 51 位的可放行维护任务（或独立空闲资源任务），单次触发后断言第 51 条已被启动；模拟远端慢响应断言入队语义明确（返回已受理的 run_id 而非超时假象）。

#### BE-06 — 跨进程入队去重非原子（`ENQUEUE_LOCK` 仅进程内），多执行者并发可插入重复 PENDING 背靠背各跑一次
- **Severity**：Medium　**Confidence**：Medium　**归属**：本次未提交改动引入（潜在并发风险）
- **Location**：`data2x/crates/data2x-server/src/engine/runner.rs:224-274`（`ENQUEUE_LOCK` 为进程内 `static` Mutex）
- **Trigger / Preconditions**：BE-02 的 control 本地旁路触发与 executor 触发并发，或未来部署多个 executor 进程同时触发同一 `job_id`。
- **Problem**：`ENQUEUE_LOCK` 只锁当前进程。两个进程可同时读到 `active = None` 并各自 INSERT 一条 PENDING run。`resource_lease` 能保证这两条 run 不会**同时**占用同一资源并发跑，但不能阻止它们释放锁后**背靠背各跑一次**。
- **Impact**：若目标表为 DUPLICATE KEY 模型且无 `delete_before`/`truncate` 覆盖保护，同一份源数据可能被重复追加两次；即使幂等也造成双倍资源消耗。
- **Evidence**：代码确认去重检查（`SELECT ... WHERE status IN ('RUNNING','PENDING')`）与 INSERT PENDING 不在跨进程 SQLite 写事务或唯一约束保护下。
- **Recommended fix**：给 SQLite 加部分唯一索引（如 `CREATE UNIQUE INDEX ... ON run(job_id) WHERE status IN ('RUNNING','PENDING')`，迁移需先清理/确认无历史重复），或把“查 active + 插 PENDING”放进同一 `BEGIN IMMEDIATE` 事务并捕获唯一冲突返回结构化 `job_active`。
- **Required verification**：两个独立 AppState/连接池并发 barrier 后同时触发同一 job，断言数据库最多产生 1 条活动 run。

#### BE-07 — `POST /api/runs/{id}/stop` 先把 `run_table` 改成 STOPPED 再按 RUNNING 查 `st_job_id`，导致 SeaTunnel 远端作业永远停不掉
- **Severity**：Medium（若部署切回 `DATA2X_ENGINE=seatunnel` 则升级为 High）　**Confidence**：High　**归属**：已提交存量代码缺陷
- **Location**：`data2x/crates/data2x-server/src/api/runs.rs:218-260`
- **Trigger / Preconditions**：使用 SeaTunnel 引擎的运行处于 RUNNING（`run_table` 行状态为 RUNNING 且 `st_job_id` 非空），用户调用停止接口。
- **Problem**：接口第 218 行先把 `run` 置 STOPPED；第 228 行查出 RUNNING 的 `native_ids`；第 238–246 行 `if !native_ids.is_empty()` 把所有 `RUNNING` 的 `run_table` 更新为 `status='STOPPED'`；随后第 249–255 行才执行 `SELECT st_job_id FROM run_table WHERE run_id = ? AND status = 'RUNNING' AND st_job_id IS NOT NULL`——查询条件 `status='RUNNING'` 已被上一步更新破坏，**永远查不到任何行**，`st.st.stop(&sid)` 一次也不执行。第 217 行注释写着“运行中会把 SeaTunnel 作业一起停掉”，与实际执行顺序矛盾。返回 JSON 的 `stopped_jobs` 计数也不含 SeaTunnel 停止数。
- **Impact**：SeaTunnel 远端 Spark/引擎作业继续从 HANA 拉数并写 Doris，而平台界面和租约已显示 STOPPED（与 BE-01 叠加后无人再管理它）。
- **Evidence**：主 Agent 逐行读取 `runs.rs:214-262`，UPDATE 在 SELECT `st_job_id` 之前且条件同为 `status='RUNNING'`，逻辑上恒返回空集（除非 `native_ids` 为空——若 SeaTunnel 的 `run_table` 也是 RUNNING 则 `native_ids` 非空必触发 UPDATE）。
- **Recommended fix**：在任何 UPDATE 之前一次性查出该 run 非终态的 `(id, st_job_id, native_key)`，先调用 `st.stop` 与 `native.cancel`，再统一更新 DB 状态；`stopped_jobs` 按实际停止回执计数。
- **Required verification**：mock `StClient` 记录 `stop` 调用，插入带 `st_job_id` 的 RUNNING `run_table` 行 → 调用 stop handler → 断言每个 `sid` 的 `st.stop` 被调用且计数准确。

#### BE-08 — 队列 `tables`、字段 `columns`/`extra_cols` JSON 解析失败静默降级为“全表/全列”，把局部任务放大成全局同步
- **Severity**：Medium　**Confidence**：High　**归属**：存量解析容错模式与新增 `run.tables` 队列范围字段叠加
- **Location**：`data2x/crates/data2x-server/src/engine/runner.rs:85-88,105-107,446-448,793-798,2222`
- **Trigger / Preconditions**：队列 `run.tables` 字段（新加的表子集范围）或 `job_table.columns` 因并发写入/手工修库/版本序列化问题变成非法 JSON。
- **Problem**：`runner.rs:446-448` 对 `run.tables`（`Option<String>`，SQL NULL 表示全任务，字符串应为表 id JSON 数组）写 `.and_then(|s| serde_json::from_str(&s).ok())`——解析失败折成 `None`，而下游把 `tables=None` 当作“执行该任务**全部表**”。同理 `job_table.columns` 解析失败 `unwrap_or_default()` 得到空 `Vec`，而 `native_spec` 在 `if ri.all_columns || ri.columns.is_empty()` 把空列映射当成“全选列”同步全部源字段；`extra_cols` 解析失败也静默丢派生列。
- **Impact**：一条原本是“只刷某一张表”或“只同步部分安全列”的任务记录一旦字段损坏，会静默放大成整任务全表覆盖（若带 `truncate_before` 还会清表）或把管理员特意排除的敏感源列一并同步建表——典型的 fail-open 吞错（违反 `rust-engineering` 不吞错误与 `database-engineering` 数据最小边界）。
- **Evidence**：`runner.rs:446-448` `.ok()`、`85-88` `unwrap_or_default` 与 `2222` 行 `columns.is_empty()` 分支组合逻辑确定。
- **Recommended fix**：`Some(s)` 非空字符串解析失败时把该队列 run 标为 `FAILED` 并写明原因（只有 SQL `NULL` 才代表全表）；`columns`/`extra_cols` 在字段非空但解析失败时 `fail_table` 报错退出，绝不按全选列继续。
- **Required verification**：负向单测/集成测试把 `run.tables` 置为 `'["bad"'`、`columns` 置非法 JSON → 派发后断言 run/表立即 FAILED 且对源/目标执行 0 次查询与写入。

#### BE-09 — 10 万次 PBKDF2 在 tokio worker 同步计算；5 个服务启动都同步阻塞扫描弱口令；增量分析 async 内直接调同步 HANA 函数
- **Severity**：Low　**Confidence**：High　**归属**：存量代码
- **Location**：`data2x/crates/data2x-server/src/api/auth.rs:417,426,511`；`data2x/crates/data2x-server/src/auth.rs:112-145,225-265`；`data2x/crates/data2x-server/src/boot.rs:188`；`data2x/crates/data2x-server/src/engine/incremental.rs:157`
- **Trigger / Preconditions**：并发登录请求（每次失败含 dummy PBKDF2）；5 个拆分容器同时启动挂载同一 SQLite/卷；增量分析触发列元数据读取。
- **Problem**：`hash_password`/`verify_password`（10 万次纯软件 SHA256 PBKDF2，源码注释自述 debug 下单次可达 10–20s、release 约 30ms）在 async handler 中直接同步执行，未用 `tokio::task::spawn_blocking`；启动 `ensure_admin` 在全部 5 个角色服务中都执行 20 个弱口令字典的 PBKDF2 校验并用 `std::thread::scope` 阻塞当前 async 线程（`auth.rs:238-264`）。另 `incremental::analyze`（async fn）直接同步调用 HANA `columns_with_pk` 未 `spawn_blocking`，且未先判断源连接是否为 HANA（MySQL 源可能误走 HANA 元数据查询而失败）。
- **Impact**：并发登录或慢速请求下占用 tokio 工作线程、拉高健康检查与其他 API 的尾延迟；多容器同时冷启动产生不必要的 CPU 峰值；MySQL 源增量分析元数据路径错误风险（标待实测确认连接分支）。
- **Evidence**：`auth.rs` 同步哈希函数与 `std::thread::scope` 代码、`boot.rs:188` 无条件调用核对。
- **Recommended fix**：所有 PBKDF2 哈希/验证用 `spawn_blocking` 包裹；启动弱口令体检限制在 `role in (all, control)` 并放到 `spawn_blocking` 后台执行；`incremental::analyze` 先按 `conn.kind` 分支并用 `spawn_blocking` 执行同步驱动调用。
- **Required verification**：32 路并发登录压测时记录 `/api/health` p99 延迟并断言不因 PBKDF2 阻塞大幅抖动；MySQL 源跑增量分析用例不调用 HANA 目录 SQL。

#### BE-10 — 新队列状态下的筛选与状态回执口径不一致（“运行中”不含排队、入队即报“已修复”、入队时间当开始时间）
- **Severity**：Low　**Confidence**：High　**归属**：本次未提交队列改动
- **Location**：`data2x/crates/data2x-server/src/api/jobs.rs:570`；`data2x/crates/data2x-server/src/engine/reconcile.rs:348-350,502`；`data2x/crates/data2x-server/src/engine/runner.rs:685-693`
- **Trigger / Preconditions**：任务已入队为 PENDING 尚未被调度执行；或对账 `fix_missing` 提交补数到队列。
- **Problem**：(a) 任务列表“运行中”筛选只查最新一条 `run.status = 'RUNNING'` 不含 `PENDING`（排队中的任务在“运行中”筛选里消失，`stats.rs` 虽已单独计 `queued` 但筛选口径未对齐）；(b) `reconcile` 调 `start_with` 只代表成功创建/排队了 run（PENDING），代码立刻把对账输出 `status` 写成 `"FIXED"` 并计入 `resynced`（第 502 行）——后续任务若失败或取消，对账记录仍是“已修复”；(c) `create_pending_run` 在入队时写 `started_at = now()`，长时间排队后 `started_at` 是入队时刻而非开跑时刻，影响按 `started_at` 排序与运行时长/SLA 观感。
- **Impact**：运维误判任务未在跑、误判对账缺漏“已修好”，运行时长统计失真（早期发现需人工核对运行详情）。
- **Evidence**：上述三处源码行对照确认（`start_with` 入队语义见 BE-05 `create_pending_run` 提交位置）。
- **Recommended fix**：明确区分 `queued_at` 与真正 promote 为 RUNNING 时的 `started_at`；对账输出状态改为 `QUEUED`/`RESYNC_QUEUED` 并后台跟踪终态回填 `reconcile_log`；“运行中”筛选口径要么改为 `IN ('PENDING','RUNNING')` 并在 UI 标“含排队”，要么单独加“排队中”筛选。
- **Required verification**：集成测试断言入队 PENDING 时任务筛选与对账状态返回 `QUEUED` 而非 `FIXED`，promote 为 RUNNING 时才写实际开始时间。

#### BE-11 — `write_private_atomic` 原子替换失败时用 `let _ =` 吞掉临时文件清理错误，违反“失败不留残留”契约
- **Severity**：Low　**Confidence**：High（代码与文档契约矛盾事实明确；本轮该测试失败同时叠加了沙箱文件删除拦截因素，未据此夸大生产触发率）
- **Location**：`data2x/crates/data2x-server/src/modeling.rs:329-334,379-381`（第 380 行 `let _ = std::fs::remove_file(&tmp);`）；对应测试断言位于 `modeling.rs:1471-1478`
- **Trigger / Preconditions**：写敏感建模配置（`profiles.yml`）时 `rename` 原子替换失败（如目标路径是目录、目标被占用、权限或磁盘异常），随后清理 `.profiles.yml.tmp-<pid>-<rand>` 临时文件时 `remove_file` 也失败（如句柄未释放、外部过滤驱动/杀毒占用或权限变化）。
- **Problem**：`write_private_atomic` 上方注释明确承诺“写/收紧权限/rename 任一步失败都会清理临时文件，不留下半成品”，但失败分支写的是 `let _ = std::fs::remove_file(&tmp);`：直接丢弃 `remove_file` 的 `Result`，不重试、不告警、不把清理失败并入返回给调用方的错误上下文，调用方和日志完全不知道临时文件未删掉。项目单测 `write_profiles_0600_atomic_and_failure_cleans_tmp` 正是断言“目标 `profiles.yml` 设为目录使 rename 失败后，`tmp_leftovers(&bad_dir).is_empty()`”。
- **Impact**：`profiles.yml` 含明文 dbt 专用或 Doris 只读账号口令（`render_profiles` 中 `password: ...`，已核实**不含同步主账号口令**）。虽然 Unix 以 0600 创建、Windows 写入内容前已用 `icacls` 收紧为仅当前用户 + SYSTEM（权限控制本身合格），异常清理静默失败仍会让含口令临时副本长期遗留磁盘，在目录打包备份或账号权限漂移时扩大暴露面；同时“失败已清理”的单测契约不可靠。
- **Evidence**：`modeling.rs:380` 源码与 `329-334` 注释对照；本轮 `cargo test --workspace --lib` 中 `modeling::tests::write_profiles_0600_atomic_and_failure_cleans_tmp` 在 `modeling.rs:1478` 断言 `失败后不应残留临时文件` 失败（日志中文因编码显示为乱码，已回读源码核对原文）。注意：103 个失败中有 101 个都是文件删除类 I/O 错误，说明本轮这个残留**主要也受同一沙箱删除拦截环境因素影响**，故定 Low 而非 Medium。
- **Recommended fix**：清理失败时输出 `tracing::warn!` 记录临时文件路径（不打印文件内容），并把原始错误与清理失败一并包装进 `anyhow::Error` 返回（如附加 `临时文件清理失败，请手工删除: <path>`）；删除前确保文件句柄已关闭，必要时做 2–3 次短退避重试；顺手排查全仓其它 `let _ = std::fs::remove_file` 是否也吞掉清理错误。
- **Required verification**：补充单测用可控句柄占用使首次 `remove_file` 失败，断言返回错误显式包含清理失败信息而非静默通过；在普通非沙箱 Windows PowerShell 中复跑 `cargo test -p data2x-server --lib modeling::tests::write_profiles_0600_atomic_and_failure_cleans_tmp` 通过。

### 6.2 数据库、迁移与补数脚本（DB-01 ~ DB-06）

#### DB-01 — `refresh_table.py` 迭代 `(status, body)` 元组使连接类型表恒空，MySQL 源计数失败后“跳过校验仍换表/先改线上再报错”（已动态复现）
- **Severity**：High　**Confidence**：High　**归属**：`tools-runtime/` 受 Git 追踪进入镜像；当前工作树版本 mtime `07:47:02` 早于 r3 构建 `07:48:47`
- **Location**：`data2x/tools-runtime/refresh_table.py:80-88,154-180,296-300,426-464,481`（对照同目录正确解包写法 `verify_sync.py:227-230`）
- **Trigger / Preconditions**：对 MySQL 源任务（如 `CHANGES_V0130` 提到的 9 个 MySQL 源 SRM 任务）执行单表刷新；或对任意任务源端 `/api/probe/rows` 返回失败/超时。
- **Problem**：
  1. `api()` 返回的是二元组 `(r.status, parsed)`（第 85 行）；但第 296–298 行写 `for c in api("/api/connections")`——迭代元组只产出两个元素：`int`（HTTP 状态码）和整个响应体（`dict` 或 `list`），`isinstance(c, dict)` 对状态码为 False，对响应体若是 `list` 也为 False、若是 `{"items":[...]}` 的包装 dict 则 `c.get("id")` 为 None。无论哪种形式，结果都是 **`kinds = {}`**（不抛异常所以 `except` 也不触发）→ **`SRC_KIND` 恒为 `"hana"`**。
  2. 于是 MySQL 源也拼 HANA 双引号 SQL `select count(*) from "<schema>"."<table>"` 发给 `/api/probe/rows`：MySQL 默认把双引号当字符串字面量导致 SQL 报错，被 `except Exception` 吞掉返回 `None`（第 178–180 行）。
  3. 后续安全保护反而被静默绕过：探针/换表路径（第 427–439 行）发现源计数 `n_src is None` 后走 `else: 跳过行数校验`，第 481 行**照常执行 `ALTER TABLE ... REPLACE WITH TABLE ...`**，把未做行数验证的探针表直接替换线上好表；`window_mode` 路径（第 447–457 行）**先执行了线上 `DELETE` 和 `INSERT`**，之后第 461 行才因 `n_src_now is None` 返回退出码 3（线上数据已被改动但外部收到失败码）。
- **Impact**：本次改动声称新增的“让源端计数支持 MySQL 源”实际 100% 失效；MySQL 表补数要么跳过行数保护直接换表（部分窗口数据/错误数据灌入线上且无保护拦截），要么先把线上窗口删写一遍再报失败。违背 `database-engineering` “生产数据变更前验证、失败保护、行数/不变量核对”要求。
- **Evidence**：
  - 静态回读 `refresh_table.py:80-88` 的 `return r.status, (...)` 与第 296–300 行 `for c in api(...)`，确认 `verify_sync.py` 使用解包写法而本文件未用。
  - **全内存 stub 动态执行项目原函数复现**（脚本与原始输出落盘于 `data/_testtmp/dsh-audit-20261231/repro_refresh_table.py` 和 `repro-refresh-results.json`，不访问网络、不执行真实 SQL）：
    - **场景 A（非过滤 MySQL 源，`--swap-only --replace`）**：`api("/api/connections")` 按真实元组契约返回 `(200, [{"id":7,"kind":"mysql"}])`，`main()` 跑完退出码 **`0`**、全局变量实测 **`SRC_KIND_after == "hana"`**（应为 `"mysql"`），发往源端探针的 SQL 实测为 `select count(*) from "SRM"."ZT_ORDER"`（双引号 HANA 语法导致 mock MySQL 报语法错误返回 `None`），最终 Doris 出口实际收到 **`ALTER TABLE \`SRMDATA\`.\`SRM_ORDER\` REPLACE WITH TABLE \`SRMDATA\`.\`SRM_ORDER__probe\``**——无行数校验却成功换表！
    - **场景 B（窗口模式 `--swap-only --replace`，源计数同样失败）**：`main()` 最终返回退出码 **`3`**，但在返回 3 之前，Doris SQL 出口已按顺序实际收到 **`DELETE FROM \`SRMDATA\`.\`SRM_FILTER\` WHERE ...`** 和 **`INSERT INTO \`SRMDATA\`.\`SRM_FILTER\` SELECT * FROM ...__probe`**——线上表已被删写后才报失败！
- **Recommended fix**：改为 `st, conns = api("/api/connections")`，确认 `st == 200` 且列表结构后构造 `kinds`（若响应是 `{items:[...]}` 则取对应数组），无法识别源类型时显式报错或拒绝非 HANA 默认假设；**删除“拿不到源端计数就跳过校验”的放行分支**——换表与 `window_mode` 在发出任何破坏性 SQL 之前必须先拿到有效源端计数与预期区间，拿不到一律 fail-closed 非零退出且线上表零改动。
- **Required verification**：Python 单元测试 stub `api` 返回 `(200, [{"id":7,"kind":"mysql"}])` 与 `(200, {"items":[...]})` 两种契约 → 断言 `SRC_KIND=="mysql"` 且 SQL 用反引号；stub 源端计数返回 `None` → 断言 0 次 `DELETE`/`INSERT`/`REPLACE` 调用且返回非零。

#### DB-02 — 带过滤任务因 `job.truncate_before=1` 被判为“原位安全”，单表重灌先 `TRUNCATE` 整张线上表却只灌过滤窗口（已动态复现分流）
- **Severity**：High　**Confidence**：High　**归属**：当前工作树 `refresh_table.py` 逻辑 + 服务端 `truncate_before` 执行语义
- **Location**：`data2x/tools-runtime/refresh_table.py:190-196,232-246,314-321`；`data2x/crates/data2x-server/src/engine/runner.rs:721,1095-1101`
- **Trigger / Preconditions**：某 job 设置了 `truncate_before=1`，且目标表行配置了 `where_condition`（或 `load_mode != 'full'` / 关联主表过滤）——线上目标表存有窗口外历史数据；对该表执行单表刷新（直接调脚本或由 `verify_sync.py` 自动修复调起）。
- **Problem**：`refresh_table.py:318` 计算 `safe_inplace = bool(job.get("truncate_before")) or (...)` 把 **job 级 `truncate_before=1` 当成单表原位重灌不会丢窗口外数据的充分条件**；`repair_filtered`（第 241 行附近）也放行并只请求单表 `{"tables":[row["id"]]}`。但服务端 `truncate_before` 是 job 级开关，`runner.rs:1095` 直接执行 `TRUNCATE TABLE target_db.target`（没有判断本次只选了一张表子集，也没有 WHERE 保护），然后只灌回这一张表的过滤后窗口。
- **Impact**：线上目标表窗口外的全部历史数据被 `TRUNCATE` 清空，只留下过滤窗口数据——这正是 `CHANGES_V0130.md` 声称本版本要避免/已修复的“历史行被删”同类事故的遗漏分支（源码注释自己写着“不碰窗口外的历史行”，实现却相反）。
- **Evidence**：`refresh_table.py` 第 318 行 `safe_inplace` 条件与 `runner.rs:1095` `TRUNCATE TABLE` 无子集判断的逻辑闭合；并经上述同一全内存 stub 脚本动态执行确认：对 `truncate_before=True` + `where_condition="BUDAT >= '20260101'"` 的表调用 `main()`，脚本**未拒绝也未走窗口替换**，而是进入 `repair_filtered` 发出 `POST /api/jobs/203/run`，请求体实测为 `{"tables": [503], "priority": 100}` 且返回 `exit 0`，stdout 输出“完成：ACDOCA_T 已按任务口径重灌窗口内数据（历史行未动）”——而后端 `runner.rs:721,1095` 收到这个单表请求时仍会按 job 级 `truncate_before=1` 执行整表 `TRUNCATE`（前后端行为拼合导致“声称没动历史行、实际清空整表”）。
- **Recommended fix**：过滤任务（`is_filtered_job`）判定 `safe_inplace` 时**严禁包含 `job.truncate_before`**，只保留行级 `delete_before`（且确认服务端单表 delete 是按本行 `where_condition` 删窗口而非整表清）与关联保护；凡 `truncate_before=1` 的过滤任务一律走 `window_mode`（探针 + 同窗口 DELETE/INSERT）或拒绝自动执行并要求人工确认。
- **Required verification**：Python 单测构造 `truncate_before=True, delete_before=False, where_condition='BUDAT>=...'` 的 job → 断言不进入 `repair_filtered`、不发 `TRUNCATE`，走窗口替换或明确拒绝。

#### DB-03 — schema v5 纯加法迁移受“高于版本即拒启动”门禁阻断所有 5 个服务的滚动升级与回滚重启
- **Severity**：Medium　**Confidence**：High　**归属**：未提交迁移 v5 与存量版本门禁策略交互（部署兼容窗口缺陷）
- **Location**：`data2x/crates/data2x-server/src/db.rs:581,648-687,849-870`；`data2x/crates/data2x-server/src/boot.rs:157`；`data2x/docs/CHANGES_V0130.md`
- **Trigger / Preconditions**：任一 0.13.0 容器先把共享 SQLite 元数据库升到 `schema_migration=5` 后，未升级的旧版（v0.12.9，`SCHEMA_VERSION=4`）任一服务容器重启，或将生产二进制回滚到 0.12.9。
- **Problem**：v5 迁移本身只是加法（`run.priority`、`run.tables` 带默认值列 + `idx_run_queue` 索引），旧版 SQL 按列名访问完全可以兼容；但 `db.rs:683-687` 对所有 `current > SCHEMA_VERSION` 一律 bail“拒绝降级启动”，且 **5 个服务（control/executor/notify/dataapi/modeling）启动都会经过 `db::open` → `run_migrations`**。一旦 v5 落库，4 个尚未同步升级的 v0.12.9 容器只要重启就会失败，回滚到旧镜像同样无法启动。`CHANGES_V0130.md` 只提醒“同时升级 control 与 executor”，遗漏了另外 3 个服务也过同一版本闸。
- **Impact**：五服务拆分架构下丧失滚动升级与秒级二进制回滚能力；一旦新版队列上线后发现问题需要回滚旧镜像，必须先手工改库版本号（有破坏性风险）或恢复备份（丢回滚窗口内新元数据）。
- **Evidence**：`db.rs:581` `SCHEMA_VERSION = 5`、`683-687` 比较语句原文核实。
- **Recommended fix**：对纯加法 schema 变更采用 expand-migrate-contract 兼容窗口（例如次版本 minor 加法列允许旧程序带警告启动，或采用 `user_version` 主版本兼容号 + 子版本标记分离）；短期必须在 runbook/`CHANGES_V0130.md` 写明全部 5 个服务的升级/回滚前置条件和受控回滚脚本（先备份、验证无新版独占数据语义后受控处理版本记录），并演练验证。
- **Required verification**：在隔离临时 SQLite 副本上执行 v5 迁移后，用 v0.12.9 的 schema 检查逻辑验证兼容窗口行为（或演练文档化回滚步骤可成功启动 5 个服务且行数一致）。

#### DB-04 — `docker-compose.split.yml` 默认对账任务列表覆盖 crontab 的新默认 `all`，导致 compose 拆分部署只核对旧的 18 个硬编码任务 ID
- **Severity**：Medium　**Confidence**：High　**归属**：本次未提交 `docker/crontab` 默认改为 `all` 与未同步修改的 compose 变量冲突
- **Location**：`data2x/docker/crontab:14,25`；`data2x/docker-compose.split.yml:83`
- **Trigger / Preconditions**：使用 `docker-compose.split.yml` 部署且运维人员未在外部环境显式设置 `DATA2X_VERIFY_JOBS`。
- **Problem**：`docker/crontab:25` 已改为 `--jobs "${DATA2X_VERIFY_JOBS:-all}"`（注释第 14 行也写默认 `all`）；但 `docker-compose.split.yml:83` 仍硬编码环境变量默认值 `DATA2X_VERIFY_JOBS: "${DATA2X_VERIFY_JOBS:-179,...,392}"`（18 个特定任务号）。compose 注入的容器环境变量优先于 shell 默认值，导致 crontab 里的 `:-all` 永远不会生效（quadlet 的 `internal.env` 未设此项时才走到 `all`）。
- **Impact**：compose split 部署下 04:00 对账静默只检查旧写死的 18 个任务（含已删除或不适用新口径的任务），新增任务不在自动对账范围内，与文档声明的“全量对账”不一致。
- **Evidence**：两处行号原文对照，shell 参数展开规则明确（已设非空 env 不取默认值）。
- **Recommended fix**：将 `docker-compose.split.yml:83` 默认值改为 `all` 或直接删掉该行让 crontab 默认值生效，并检查生产 quadlet `internal.env` 是否也残留旧 ID 列表。
- **Required verification**：执行 `docker compose -f data2x/docker-compose.split.yml config` 确认未设外部变量时 `DATA2X_VERIFY_JOBS` 解析为 `all`。

#### DB-05 — HANA `||` 拼接 / `TO_TIMESTAMP` 到 Doris 翻译在服务端 `delete_before` 缺失、Python 正则处理不完整且三处口径不一致；窗口模式重算时间与非原子删写
- **Severity**：Medium　**Confidence**：High（代码语义确定）　**归属**：服务端存量翻译缺口 + Python 工作树修补不完整
- **Location**：`data2x/crates/data2x-server/src/engine/params.rs:322-352`、`engine/runner.rs:1267-1279`（`delete_before` 的 Doris DELETE 使用 `params::to_doris`）；`data2x/tools-runtime/_d2x_params.py:71-96`；`data2x/tools-runtime/refresh_table.py:441-464`
- **Trigger / Preconditions**：任务 `where_condition` 含 HANA 字符串拼接 `||`（例如 `GJAHR || POPER`）或 `TO_TIMESTAMP`：(a) 开了 `delete_before=1` 走服务端 DELETE；(b) 在补数脚本探针/窗口模式跑 WHERE；(c) 拼接为三段链 `A || B || C` 或混合 `"A" || B`；或长任务跨午夜时探针先跑完再执行 `window_mode`。
- **Problem**：
  1. `CHANGES_V0130.md` 自己记录过 HANA `||` 被 Doris 当作逻辑 OR 导致计数从百万级错算成几十的案例。但服务端 `params::to_doris`（`params.rs:322-352`）只把双引号换反引号，未把 `||` 转成 `CONCAT(...)`、未转换 `TO_TIMESTAMP`；而 `runner.rs:1277` 的 `delete_before` Doris `DELETE FROM target WHERE ...` 直接用它翻译源端 WHERE——若用户开启 `delete_before` 且 WHERE 含 `||`，在 Doris 上会按**逻辑 OR** 删除远超出预期的行（或语法报错）。
  2. Python `_d2x_params.py` 用 `_CONCAT_QUOTED` / `_CONCAT_BARE` 两个单次非重叠正则替换二元 `||`：遇到 `A || B || C` 只会把前两段换成 `CONCAT(A,B) || C` 残留末尾 `||`（逻辑 OR 仍在）；`"A" || B` 混合引号形式也不匹配。且 Python `to_doris` 去双引号、Rust `to_doris` 改反引号，导致 Python 对账/窗口 DELETE 与 Rust `delete_before` 三处口径各不相同。
  3. `window_mode` 的探针表在运行开始 `t1` 由服务端渲染时间占位符（如 `:yesterday`）灌入，但第 442 行在探针跑完后的 `t2` 用 Python `datetime.now()` 重新 render 生成 DELETE WHERE 去删线上表，随后非事务地先 DELETE 再 INSERT。跨午夜/分区边界漂移时会删掉 `t2` 新窗口的数据却灌入 `t1` 旧窗口数据，失败时提示依赖“下一轮普通小时任务重灌”恢复。
- **Impact**：条件外数据被误删（安全级数据正确性风险，尤其 `delete_before` 生产自动路径）或对账计数口径不一致导致误修复；跨边界窗口产生短暂数据空洞。
- **Evidence**：`params.rs:322-352` 函数体与 `_d2x_params.py` 正则表达式静态核对；`runner.rs` `delete_before` 调用点与 Python `refresh_table.py:441-461` 时间重算顺序确认。
- **Recommended fix**：避免对 SQL 做二次正则猜测——探针运行时服务端已把实际渲染后的源端条件存入 `run_table.src_where`（`db.rs` 已有该列），`window_mode` 直接读取该 run 实际使用的 `src_where` 生成对应目标端 DELETE（同一快照条件，不再用 `t2` 重新 render）；`||` 转换统一写成共享的词法/token 级循环拼接（识别字符串字面量与嵌套括号，输出 `CONCAT(a,b,c)`），并让 Rust 与 Python 共用同一套测试向量；`delete_before` 对含未支持函数/拼接的 WHERE 拒绝自动 DELETE 或先完成翻译转换验证。删写之间记录补偿任务并在失败时立即告警与自动同窗口重灌。
- **Required verification**：参数化 SQL 向量（`A || B || C`、`"A" || B`、`'a||b'` 字符串内含竖线不替换、`TO_TIMESTAMP`、括号函数）在 HANA 与 Doris 双端对同一数据集 `SELECT count(*)` 结果一致；模拟探针后时间跨天断言 DELETE 条件与探针快照条件一致。

#### DB-06 — 补数脚本、子进程与容器 cron 调度均无执行超时，锁忙直接 `exit 0` 可让每日 04:00 对账永久静默停摆
- **Severity**：Medium　**Confidence**：High　**归属**：存量运维脚本可靠性缺口（本次队列饥饿问题会放大其触发概率）
- **Location**：`data2x/tools-runtime/refresh_table.py:216-229`（`wait_run` 无限 `while True`）；`data2x/tools-runtime/verify_sync.py:158-166`（`subprocess.run` 无 `timeout`）；`data2x/docker/scheduler.py:213`（`Popen` 无超时回收）；`data2x/docker/cron-run.sh`（flock 锁忙 `exit 0`）
- **Trigger / Preconditions**：某次补数触发长期停在 PENDING（例如 BE-05 队头饥饿）或长期 RUNNING 卡住（心跳仍正常续租不会被 reaper 清理），子进程永不退出。
- **Problem**：`refresh_table.py` 的 `wait_run` 每 20s 无限轮询无截止时间；`verify_sync.py` 调用子进程 `subprocess.run` 无超时兜底；外层 `cron-run.sh` 用 `flock -n` 防并发，锁被占时打印 `skip ... lock busy` 并 `exit 0`。
- **Impact**：一次卡死的 run 会长期持有 `/data/.locks/verify.lock`，此后每天 04:00 定时对账拿不到锁都**以退出码 0 “正常跳过”**，不触发 cron_notify 失败告警，每日对账与自动修复在无人察觉的情况下无限停摆（`database-engineering` 要求可靠恢复与真实告警）。
- **Evidence**：上述文件行号中的无界循环、`subprocess.run` 参数列表与锁忙退出码核实。
- **Recommended fix**：`wait_run` 加可配置截止时间（默认如 3600–7200s），超时主动调 `POST /api/runs/{id}/stop` 后返回非零；`verify_sync.py` `subprocess.run` 加 `timeout` 并在超时杀进程组后非零退出；`cron-run.sh` 锁忙时若持有锁的任务已超阈值时长则上报告警/健康异常而非一律 `exit 0`。
- **Required verification**：HTTP stub 让 `/api/runs/{id}` 永远返回 RUNNING → 断言 `wait_run` 在短超时配置下按时退出非零并释放进程；验证锁忙超阈值时监控能收到告警。

### 6.3 安全暴露面与容器边界（SEC-01 ~ SEC-02）

> 本节仅列低风险残余项；关键安全控制（认证、会话、默认拒绝策略表、TLS、Doris 重定向白名单、命令注入防护、路径遍历防护）均已在 §3.2 确认符合。

#### SEC-01 — `/metrics`（非 `/api/` 前缀且 `Public`）与 `/api/health` 匿名暴露精确版本、角色与业务吞吐画像
- **Severity**：Low　**Confidence**：High
- **Location**：`data2x/crates/data2x-server/src/api/stats.rs:47,719-727`；`api/policy.rs:266`；`engine/stats.rs:580-625`；`api/health.rs:74-83`；`README.md`（默认 `DATA2X_ADDR` 为 `0.0.0.0:8787`）
- **Trigger / Preconditions**：内网或能访问 8787 端口但无登录会话的访问者发起匿名 GET `/metrics` 或 `/api/health`。
- **Problem**：`/metrics` 不以 `/api/` 开头绕过 session 守卫且策略表标 `Public`，输出最近采样的指标（label 含 job/表维度信息、同步行数、失败数及主机磁盘/内存负载）；`/api/health` 公开返回精确 `version` 和 `role`（本轮匿名只读 GET 生产 `/api/health` 即返回 `version:0.13.0, role:control`）。
- **Impact**：攻击者无需认证即可精确识别版本（定向匹配已知漏洞）并绘制企业核心表同步吞吐与失败画像（信息泄露面；属 Prometheus 抓取常见取舍，故定 Low）。
- **Recommended fix**：默认在 nginx/quadlet 或 compose 层限制 `/metrics` 仅监控网段/本机可达；支持可选 `DATA2X_METRICS_AUTH` 要求 token；公网暴露时 `/api/health` 最小化为 `{"ok":true}`，详细版本与依赖拓扑放到鉴权详情接口。
- **Required verification**：开启限制后匿名请求 `/metrics` 返回 401/403 或连接不可达，Prometheus 抓取端仍正常。

#### SEC-02 — 拆分容器共享信任域与权限收敛细节残余风险（同 UID 共享密钥文件、未配 cap_drop、服务间明文 token）
- **Severity**：Low（部分属文档已明确接受的信任域取舍）　**Confidence**：High
- **Location**：`data2x/docker-compose.split.yml:39-42`（`data2x-data:/data` 挂给全部 5 个容器）；`data2x/Dockerfile` 与 `data2x/docker/quadlet/*.container`
- **Trigger / Preconditions**：攻击者通过供应链或模型 SQL/宏执行漏洞攻陷攻击面最大的 modeling 容器（Python/dbt 外部依赖较多）或对外的 dataapi 容器。
- **Problem**：5 个容器均以 UID `10001:10001` 运行且共享挂载同一 `/data` 卷——`.d2xkey` 虽是 0600，但属主同为 10001，**任意一个容器被攻破都可读取 `.d2xkey` 并离线解密全部 HANA/Doris 连接密码**，也能直接读写核心 `data2x.db`。另容器安全加固未显式声明 `cap_drop: [ALL]` 与 `security_opt: [no-new-privileges:true]`（好基础是已是非 root、无 privileged、无 docker.sock）；服务间 HTTP 通过容器内网明文传递 `x-d2x-token`（同宿主机 bridge 网络窃听需较高权限，风险有限）。
- **Impact**：单容器突破的爆炸半径扩大到全部源库凭据（纵深防御可进一步加强；代码注释已承认同信任域取舍，不夸大为立即可利用漏洞）。
- **Recommended fix**：将密钥文件放到独立卷或 secret 文件，仅挂载给确实需要解密连接凭据的角色（评估 modeling/dataapi 是否可只持有专用密钥副本或经内部代理代执行）；补充 `cap_drop: [ALL]` 和 `no-new-privileges:true` 并做回归验证（注意容器内无 root 写权限需求）。
- **Required verification**：容器内检查 `/proc/self/status` CapEff 为 0、不可访问未授权密钥路径，且五服务健康检查与核心功能回归通过。

---

## 7. 已实际执行的检查、命令与证据记录

### 7.1 本次实际执行且已检查退出码的检查

| 检查项 | 实际执行命令 / 方式 | 退出码与结果 | 耗时与说明 | 证据位置（均在 `data2x/data/_testtmp/dsh-audit-20261231/` 除注明外） |
|---|---|---|---|---|
| 前端类型检查 | `cd data2x/web && npm run typecheck` | **0**，`vue-tsc --noEmit` 通过 | 40s | `typecheck.log` |
| 前端 ESLint | `npm run lint` | **0**（0 errors / **206 warnings**：204 `no-explicit-any` + 2 `vue/require-default-prop`） | 64s | `lint.log` |
| 前端 Vitest 单测/组件测试 | `npm test`（`vitest run`） | **0**，**44 files passed / 603 tests passed** | 总耗时 49s（测试 Duration 34s；`runsPipeline` 单文件约 24.5s） | `vitest.log` |
| 前端隔离生产构建 | `npm run build -- --outDir ../data/_testtmp/dsh-audit-20261231/dist --emptyOutDir` | **0**，构建成功；产物 hash 与现有 `web/dist`/4173 预览一致（`index-BE95z9kX.js`、`index-DUPSWaBh.css`） | 58s（Vite 39.35s）；未覆盖现有 4173 服务的 `dist` 目录 | `build.log` |
| 项目 HTTP/裁切/卡片/防篡改自检 | `node scripts/frontend_audit_selftest.mjs --json=<tmp>` | **0**，**26/26 scenarios passed, 127/127 checks passed** | 真实 Playwright + 本地 fixture 服务 | `selftest-audit.log`、`frontend-audit-selftest.json` |
| 项目视觉指标自检 | `node scripts/frontend_visual_metrics_selftest.mjs --json=<tmp>` | **0**，**5/5 scenarios, 21/21 checks passed**（正向通过 + 注入对比度/触控/溢出异常均被检出） | 验证检测器本身有效 | `selftest-visual.log`、`frontend-visual-selftest.json` |
| Rust 格式检查 | `cargo fmt --all -- --check` | **1（失败）**：211 行 diff，8 文件（7 个属未提交/未跟踪改动；`api/mv.rs` 为已提交 HEAD 干净文件漂移） | 9s | `cargo-fmt.log` |
| Rust 全 target 编译检查 | `cargo check --workspace --all-targets`（显式设置 MSVC 14.44 + WinSDK 10.0.26100.0 的 `INCLUDE`/`LIB`） | **0（通过）**，`Finished dev profile` | **224s** | `cargo-check-final.log`、`cargo-run-final-summary.txt` |
| Rust Clippy 严格门禁 | `cargo clippy --workspace --all-targets -- -D warnings`（同上 MSVC 环境） | **101（失败）**：`needless_borrow`（`api/dataapi.rs:1685`）使 lib 失败；`items_after_test_module`（`api/mv.rs:418`）叠加使其 lib test 报 2 个错误失败；两处均为 HEAD 干净代码 | 162s | `cargo-clippy-final.log` |
| Rust `sec01_startup` 集成测试 | `cargo test -p data2x-server --test sec01_startup` | **0（通过）**，4 passed / 0 failed / 0 ignored（生产无 token 拒启、token 强度拒绝、拆分角色禁用 dev 临时 token 等） | 414s（其中测试编译链接 6m52s，测试本体仅 1.02s） | `cargo-test-sec01.log` |
| Python 补数脚本内存 stub 动态复现 | `PYTHONIOENCODING=utf-8 python data/_testtmp/dsh-audit-20261231/repro_refresh_table.py`（全内存替换 `api`/`sql`/`_d2x_auth.urlopen`，驱动项目真实 `main()`/`hana_count`/`repair_filtered`，0 网络 0 真实 SQL） | **3/3 复现预期缺陷路径**（详见 DB-01/DB-02 证据与 `repro-refresh-results.json`） | <1s | `repro-refresh-results.json` |
| Rust 全 workspace lib 测试 | `cargo test --workspace --lib`（显式设置 MSVC `INCLUDE`/`LIB`/`PATH`，`TEMP`/`TMP` 指向工作区临时目录） | **101（未通过）**：`data2x-server` lib **326 passed; 103 failed; 1 ignored**（测试本体 109.24s）；cargo 默认 fail-fast 使其余 5 个 crate 的 lib 测试未执行 | 总耗时 431s；103 项失败逐条归因见表后专项说明（101 项文件删除 I/O 环境错误 + PT-10 + BE-11） | `cargo-test-lib.log`、`cargo-test-summary.txt` |
| 生产健康状态只读探测 | `curl -m 5 http://192.168.140.59:8787/api/health` | HTTP 200，`{"ok":true,"db":"ok","role":"control","version":"0.13.0"}` | 0.014s，仅一次只读 GET | 本报告记录 |
| 逻辑关系网收尾 `verify` 与记忆提交 | `audit-runner.mjs verify --task-id task-62f280 ... --memory-stdin`；随后 `memory --task-id task-62f280` 补交 | **`verify` exit 1**：33 项提醒全部位于备份/实验/产物目录（详见 PT-08）；补交 `memory` 亦 exit 1，提示“**项目记忆未开启，摘要未保存**”（按规则仅用户可开启，未代开）；任务完成后以 `end --task-id task-62f280` 释放文件登记（`end` 仅移除活动任务登记，不删除文件） | verify 扫描耗时 31.91s；如实记录非零退出，不宣称关系网复检通过 | `.logic-map/activity.json`、终端输出记录 |
| 远端 Git 分支只读查询 | `git ls-remote origin refs/heads/main` | `origin/main` = `107aa3cfb70f...` | 确认非本地 stale ref | 本报告记录 |
| 静态脚本检查（只读） | Python/Node 统计测试 skip/断言、CSS 字面量、markdown/文件引用存在性、Tarjan SCC | 各项统计值已写入对应 Finding 证据段 | 全程只读 | 本报告与临时 JSON |
| 浏览器验收脚本（自研，本轮执行） | Edge 159 + Playwright（`--disable-gpu`），60 组路由×视口 sweep + 多轮定点行为/深色/键盘/mock 场景 | sweep **60/60** 成功；定点复现结果详见各 FE Finding | 生成 50+ 张截图与 4 份 JSON 原始结果 | `browser-audit-results.json`、`browser-part2-results.json`、`browser-part3-results.json`、`login-focus-results.json`、`shots/` |

#### Rust lib 测试 103 项失败的逐条归因（绝不笼统写成“全过”或“全是环境”）

对 `cargo-test-lib.log` 全部 103 个失败 panic 块逐一聚类（程序实测精确计数，非估算）：

| 归因类别 | 数量 | 具体证据 | 定责结论 |
|---|---:|---|---|
| SQLite `BEGIN IMMEDIATE` 删 journal 报扩展码 `2570`（`SQLITE_IOERR_DELETE` = `10 \| (10<<8)`） | **94** | panic 均指向 SQLite 事务开启/提交时 `code: 2570` 删除 `-journal` 失败 | 沙箱内测试子进程删除临时文件被外部句柄/过滤层拦截（高置信环境归因）；非 SQL 业务逻辑断言失败 |
| `PermissionDenied`（`code: 5` / `os error 5`，删除文件或目录失败） | **7** | 集中于 `engine::spool::tests`（5 项）及清理/备份文件删除路径（2 项），错误码均为 OS 5 权限拒绝 | 同上：文件删除 I/O 环境拦截（与上面合计 **101** 项） |
| 进程级环境变量并行污染 | **1** | `paths::tests::dbt_dir_follows_work_dir_parent_and_default`，`left` 精确为 `api::system::tests` `limits` fixture 的临时目录；单测/串行复测通过 | **真实测试隔离缺陷**，已编号 **PT-10** |
| 失败清理临时文件断言失败 | **1** | `modeling::tests::write_profiles_0600_atomic_and_failure_cleans_tmp`（`modeling.rs:1478`），`let _ = remove_file` 未报告清理失败 | 本轮触发叠加环境删除拦截，但 `let _ =` 吞清理错误为**真实代码问题**，已编号 **BE-11** |

佐证环境归因的对照实验：用同版本 `rustc` 独立编译的最小 Rust 探针在临时目录执行创建 + `sync_all` + `remove_file` 普通 `.csv`/`.json` 文件成功；Python 原生 SQLite（WAL 模式双连接）执行 `BEGIN IMMEDIATE` 正常；历史 `data2x/docs/audit/rust-round7-final-lib-test.log` 记录过 `407 passed; 1 ignored`（当时基线不同，仅作该测试集历史上可全过的旁证）。**限制声明**：本轮所有命令均在当前安全沙箱内执行，未能跳出沙箱验证那 101 项删除失败全部消失，因此不能宣称“Rust lib 测试已通过”。建议在普通（非沙箱）Windows PowerShell 终端执行以下命令复测（已在本机核实 MSVC 路径存在，`--no-fail-fast` 可让其余 5 个 crate 也跑完）：

```powershell
$msvc = "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207"
$sdk  = "C:\Program Files (x86)\Windows Kits\10"
$v    = "10.0.26100.0"
$env:INCLUDE = "$msvc\include;$sdk\Include\$v\ucrt;$sdk\Include\$v\um;$sdk\Include\$v\shared;$sdk\Include\$v\winrt"
$env:LIB     = "$msvc\lib\x64;$sdk\Lib\$v\ucrt\x64;$sdk\Lib\$v\um\x64"
$env:PATH    = "$msvc\bin\Hostx64\x64;$sdk\bin\$v\x64;" + $env:PATH
cargo test --workspace --lib --no-fail-fast
```

### 7.2 执行过程中遇到的非项目代码环境阻碍（已排除或如实保留，不计为项目测试失败）

为避免把环境失败误报成“项目不过”，列出排障过程与最终结论：
1. **MSVC 环境缺失与沙箱拦截 `reg.exe`**：
   - 直接在 Git Bash 裸跑 cargo 时 `cl.exe` 返回 exit 2 导致 `libz-sys`/`ring`/`libsqlite3-sys` C 编译失败，因为 `INCLUDE` 为空。
   - 尝试 dot-source 项目 `scripts/env.ps1` 时，被 Windows PowerShell **执行策略（未签名本地脚本 PSSecurityException）**拒绝加载；改为内联导入 `vcvars64.bat` 后，`vcvarsall.bat` 内部调用 `reg.exe` 被**沙箱 Program Blacklist 拦截**（提示明确禁止重试/绕过 `reg.exe`），导致 `INCLUDE` 只含 MSVC 头文件而缺 UCRT 路径，C 文件找不到标准头仍 exit 2。未尝试绕过该安全策略。
   - 最终**不调用 `vcvars`/`reg.exe`**，直接显式设置磁盘上实际存在的 MSVC `14.44.35207` 与 WinSDK `10.0.26100.0` 的 `INCLUDE`/`LIB` 路径后，`adler32.c` 手动 `cl.exe` 编译成功（exit 0），随后 `cargo check` 与 `cargo clippy` 均进入真实 Rust 编译阶段并给出第 7.1 节的真实结果。
2. **PowerShell 重定向与路径空格**：
   - Windows PowerShell 的 `>` / `*>` 会把原生日志写成 UTF-16LE 并把 stderr 包装成 `NativeCommandError` 记录（摘要里首行带 `cargo.exe :` 字样），所以统一改用 `Out-File -Encoding utf8` 并按 `$LASTEXITCODE` 判定结果（检查输出时注意过滤 PowerShell 包装头）。
   - 有一次 `cmd /c` 内部重定向目标含 `SW Upload` 空格未加引号，报“拒绝访问”（写到了截断路径 `E:\SW`），属于脚本引号错误，已弃用该次结果。
3. **自研浏览器脚本自身的三处脚本错误（已修正并说明哪些结果作废）**：
   - `waitForSelector('#app *')` 默认等 `visible` 但第一个匹配是隐藏 SVG/画布节点，改为 `state:'attached'` 后正常。
   - 首轮 `collectGeometry` 在浏览器内引用外层闭包辅助函数 `shortSel`（Playwright evaluate 不序列化闭包），导致部分页面抛 `ReferenceError`，将函数移入 evaluate 内后完整重跑成功。
   - 首轮 `viewer` 测试 glob `**/api/jobs*` 单星号不跨 `/`，漏匹配 `/api/jobs/groups` 导致误打到本地空后端；已用 pathname 正则前缀重新实测真 403 并更正结论（作废 `p2-viewer-jobs.png` 的“403 变空态”解读）。
   - 深色探针第一次手造 DOM 未带 `data-v-*` scoped 属性导致规则未命中，第二次遍历 CSSOM 又因 Chrome 新版 `CSSStyleRule` 也有 `cssRules` 空列表而跳过；最终以 `r.cssRules.length > 0` 遍历并从真实匹配规则提取 `data-v-*` 后得到 §FE-01 的有效数据（前两次无效探针结果不采用）。
   - 全站 sweep 脚本首轮在后续 Notify 专项因 `tbody tr` 未限定渠道表、匹配到日志表无 `.ops` 行而中断（退出码为脚本 finally 输出后的非零，非页面错误）；后续已用独立的 part2/part3 脚本跑完全部专项并校验完成。

### 7.3 尝试但未成功获取数据的检查（明确标为信息缺口，不推断通过或无漏洞）

- **依赖漏洞扫描**：
  - `cargo audit --version` 返回 `error: no such command: audit`（本机未安装 `cargo-audit`）→ **未执行** Rust 依赖漏洞库检查，不声称 `Cargo.lock` 无已知 CVE/RustSec 公告。
  - 在 `data2x/web` 执行 `timeout 45 npm audit --omit=dev --json` 返回 exit 1，但输出的 JSON 中 `error` 的 `summary` 和 `detail` 均为空字符串，未获得 npm advisory 数据（疑似 registry 网络/代理或离线限制，非代码测试失败）→ **未获取 npm 漏洞数据**。结合 `Cargo.lock`/`package-lock.json` 存在且仓库无 CI 审计门禁，列为信息缺口。
- **Gitleaks 全历史 secret scan**：未在本机执行（未见已安装工具与配置确认），当前仅有脚本/子 Agent 的正则抽查（未发现真实口令原文，但历史旧 commit 未覆盖）→ 标“部分静态抽查、未完成全历史工具扫描”。
- **真实 HANA/Doris 端到端迁移回滚与备份恢复演练**：唯一手工恢复演练测试 `backup.rs:2931` 为 `#[ignore]`，需指定真实备份目录与恢复目标，本次未运行（合理隔离，不在生产或共享数据上做破坏性演练）→ 数据库备份“已配置”不等于本次“已验证可恢复”。

---

## 8. 规范未覆盖范围、环境限制与残余风险（如实披露）

1. **后端二进制版本差异对本地浏览器联调的限制**：本轮本地隔离后端使用 `target/release/data2x.exe`（12-24 构建、v0.12.9），前端用当前 `ae5bf74` 源码构建。两者在已存在的常规页面 API 上兼容良好（60 组路由全部渲染出真实后端数据/空态），但 v0.13.0 新增的队列优先级、持久化队列查询参数等 API 行为未在该本地旧二进制上联调验证。新后端代码的正确性通过静态路径核验、check 编译和 cargo 测试（第 7.1 节结果）佐证。
2. **未完成物理 GPU / Full WebGL 玻璃折射渲染复测**：本轮 headless Edge 使用 `--disable-gpu`，`rendererTier` 走软件渲染/`flat`/`lite` 降级路径（这本身验证了软件降级路径可正常渲染）。真实物理显卡下的 WebGL rail 玻璃折射、pointer 移动重绘帧率未在本轮复测；历史 `FINAL-REPORT.md` 声称做过强制 Full WebGL 测试（有截图证据在本地报告目录），但那属于历史证据而非本次实测。125% 缩放采用 `1152×720 CSS 视口 + DPR 1.25` 等效模拟 Windows 显示缩放，不是人工在浏览器菜单里切换缩放档位。
3. **未覆盖的动态路由与弹窗全组合**：
   - `/jobs/:id`（编辑已有任务整页路由）因本地隔离库没有真实任务，未单独做 4 视口 sweep（JobForm 组件本身在 `/jobs/new` 与 `JobDialog` 两种模式已覆盖大量布局）。
   - 长文案、满数据量（如 5000 条非虚拟普通表格）只针对 Notify/Webhook 与 Modeling 等做了重点注入，未对所有页面的所有表格都灌满极端数据复测（例如 `Quality`/`Metrics` 表格在 FE-15 验证了 500 与空态，fe-review 提出的“Quality/Metrics 表格未包横向滚动容器在窄屏被裁”——`Quality.vue:347-380`、`Metrics.vue:273-317`、`liquid-glass.css` `.view` 的 `overflow-x`——本轮未注入宽行表格数据实测最后一列能否滚到，因此列为**待浏览器复核的潜在 Medium 风险**，未计入上面 26 条已核 Finding 或单独编号；建议修复其它表格时顺手核实）。
   - `FE-14` 的 `Dashboard.vue` `.notice-card .pill` 固定高度 + 多行文本组合为代码层待复核风险（mock `/api/overview` 未触发目标 DOM 分支）。
4. **未执行的辅助工具验证**：`cargo clippy` 只按默认 workspace feature 组合跑（未对每个 `svc_*` feature 组合单独跑 clippy，历史上文档称 feature 最小构建已通过，本轮未重跑 5 组 feature matrix）；未跑 Firefox、Safari 真实浏览器；未跑读屏软件（NVDA/JAWS/VoiceOver）实际语音播报（键盘与 DOM/ARIA 属性已测）；未做物理触屏设备测试（用 Playwright `hasTouch`/`isMobile` 模拟 `pointer:coarse`）。
5. **生产环境未登录验证**：遵守高影响操作边界，未使用任何生产账号登录 `192.168.140.59`、未探测其业务数据或触发运行，对生产只做了 `/api/health` 匿名只读探测与公开文档交叉核对。生产线上 `executor`/`modeling` 等其余容器当前具体镜像 digest 未通过 `podman inspect` 核实（文档自述 `login-boot-fix` 仅替换 control 的 dist，其余容器 ID 未变）。
6. **单工作树并发变动风险**：审查期间外层 `.logic-map` 记录 `task-fd4757` 处于编辑中，本报告的行号与未提交统计对应审查时点快照；由于这些文件 mtime 在审查开始前已稳定（早于 r3 构建或 07:47），审查主体未发生中途覆写，但后续开发者继续编辑后行号可能漂移。

---

## 9. 已核实排除的疑似误报清单（防止把合格代码冤枉成缺陷）

这部分专门记录“审查中一度怀疑或子报告初判，但经主 Agent 浏览器/代码复核后确认**不是问题**或**证据不成立**”的条目，体现审查的对抗性自我校验：

1. **Skill 5.1 / 5.2 三处历史截图问题不是未修复缺陷**：调度频率分段在页面与弹框全宽度实测无 3+1（均为单行或明确 2×2）；Webhook 表格四按钮与状态胶囊中心线差 0.43–0.53px、URL 有 ellipsis+title、窄屏横向滚动可达；模型工具栏单行 0 偏差、≤800 为明确 `1+3` 布局而非最后一按钮孤立掉行。
2. **`outline:none` 不是普遍焦点丢失**：抽查的输入框/编辑器/行均有 `:focus-visible` 或 `:focus-within` 替代焦点环；连续 22 次 Tab 实测全部有 2px 实线 outline。
3. **Skip-link 首帧 offscreen 是过渡中截图而非缺陷**：`.skip-link` 有 `transition: transform 0.16s`，Tab 按下瞬间 top=-25px，350ms 后实测 `top=10px` 完全进入屏幕。
4. **Jobs sticky 底部操作条不是“永久遮挡最后表单字段”**：虽然 sweep 检测到 `.jf-grid` 与 `footer.jf-actionbar` 中段相交（sticky 设计特性），但滚到底部实测最下方控件底边比操作条上缘还高 **64.5px**（`overlapPx=-64.5`），不存在滚到底仍被挡住点不到的问题。截图 `shots/p2-jobnew-bottom-390.png`。
5. **viewer 403 不是“错误被吞成假空列表”**：修正 mock 路径匹配后，viewer 收到真 403 时 Jobs 页确实显示 `任务列表读取失败` 错误卡片、`没有权限` 详情和“重试”按钮及 error toast（真实问题只是菜单/按钮不做角色过滤、文案建议“检查筛选条件”不当——见 FE-05）。
6. **Runs 搜索框在深色系统下不是已确认“深底深字”**：实测 `colorScheme:'dark'` 下聚焦时 computed 背景为浅白半透明 `rgba(255,255,255,0.06)` 在浅底上，文字深色可读（不列入 FE-01 已确认部分）。
7. **连接错误胶囊文字对比度本身是达标的**：`.pill.err` 前景 `#9a3f40` 与 `rgba(174,77,77,0.1)` 在浅卡底 alpha 合成后的背景对比度为 5.63–5.80:1（早期探针未做 alpha 合成算出 1.26 是错误的，已更正）；真正的问题是 22px nowrap 横向溢出裁切（FE-14）。
8. **概览“常用操作”胶囊并非内边距挤压文字**：实测 `<RouterLink class="btn btn-sm">` 左右 `padding` 均为 11px，`scrollWidth == clientWidth` 无溢出（截图上只是中文视觉紧凑感）。
9. **前端 Tarjan 检出的唯一模块环是编译期类型环**：`jobsList.ts`/`jobsGroupsCursor.ts` 回指 `api.ts` 的均为 `import type`，不产生运行时循环初始化问题；`?raw` 导入也是 Vite 合法资源语法而非断链。
10. **`.logic-map` 中 32 个高危绝大多数不是主仓正式源码问题**：30 个断链引用全在 `_testtmp`，2 个循环依赖在备份/demo 目录——把它们全算到主项目头上是不准确的（本报告归入工作区与扫描配置治理 PT-08）。
11. **非测试路径 `.unwrap()` 虽多，但绝大多数在 `#[cfg(test)]` 中**：后端 `.unwrap()` 总数看起来有 891 处，剔除测试后仅 2 处且有前置非空保护——不能按原始 grep 数字下结论。
12. **JobsModal 之间嵌套 Esc 并非无人管**：`modalStack` 对同为 `JobsModal` 的预览/DDL 弹层确实只让最顶层响应；冲突只发生在它与外部 `v-sheet`/`confirmDialog` 之间（FE-02）。

---

## 10. 视觉验收汇报（按 `frontend-visual-qa` §7 五要素）

由于本次用户要求是**只读审查并形成差异总结文档**，没有修改生产 UI（符合 `code-review` 默认只读边界与 `AGENTS.md` 前端视觉规则中“修复后视觉验收”的前提区分），以下按 Skill 要求的结构汇报本次视觉检查本身：

1. **缺陷根因（精确到容器/组件/样式层）**：
   - 主题根因：`liquid-glass.css` 以 `html[data-ui="lgd"]` 锁浅色文字 token，但组件 scoped `@media dark` 背景仍存活（FE-01）。
   - 弹层根因：两套独立的键盘事件栈（`JobsModal` window 捕获 + 私有数组 vs `v-sheet` 元素冒泡 + DOM `inert`），无统一最顶层仲裁（FE-02）。
   - 裁切根因：全局 `.pill` 固定 `height:22px` + `nowrap` 被复用于无界错误字符串，外层又受 `overflow` 限制（FE-14）。
   - 触控尺寸根因：局部高特异性尺寸规则（`html[data-ui=lgd] ...` 或 scoped 属性选择器）与媒体查询书写顺序覆盖全局 coarse 44px token（FE-16）。
   - 表格键盘根因：`<tr role="button">` 上的非 `.self` keydown 拦截（FE-03）。
2. **修复内容**：本次**未修改任何前端代码或 CSS**（只读审查）。报告中各 Finding 已给出最小修复方向（优先修共享 token/组件边界与统一弹层栈，反对用负 margin、`translateY` 或调高 z-index 糊表面）。
3. **验证范围**：实际检查的视口包括 `1440×900`、`1280×800`、`1024×768`、`390×844`（60 组 sweep），外加模型工具栏 16 档宽度、调度分段整页 23 档与弹框 19 档宽度、登录页 7 档视口（含 320×640 与 1280×600 矮屏）、1152×720+DPR1.25 模拟 125% 缩放；覆盖了空态、慢加载、500 长错误、403 viewer、乱序响应、深色系统、触屏 coarse、键盘 Tab/Shift+Tab/Esc/Enter/Space 等状态。**已完成上述范围内截图人工看图 + DOM 几何/行为验证。**
4. **验证证据位置**：
   - 汇总数据 JSON：`data2x/data/_testtmp/dsh-audit-20261231/browser-audit-results.json`、`browser-part2-results.json`、`browser-part3-results.json`、`login-focus-results.json`。
   - 截图目录：`data2x/data/_testtmp/dsh-audit-20261231/shots/`（关键截图文件名见 §4.1.2）。
   - 构建与测试日志：`data2x/data/_testtmp/dsh-audit-20261231/{typecheck,lint,vitest,build,cargo-check-final,cargo-clippy-final,cargo-fmt}.log`。
   - 注意：以上证据在 `_testtmp` 本地临时目录中（**不在 git 追踪内**），若需长期作为整改回归基线保存，建议由用户确认后把精选前后对比截图与小体积 JSON 移入受版本管理的审查附件目录或 Release artifact。
5. **遗留视觉风险（不得宣称“全部 UI 已完成视觉验收”）**：
   - **未完成**真实物理 GPU 下 Full WebGL 折射层的视觉复核；**未完成** `/jobs/:id` 已有任务整页路由、以及 `Quality`/`Metrics` 在满行长表格下最后一列操作可达性的浏览器实测；**未完成** DataHealth 契约编辑器下拉面板、FE-21 中间窄宽度（381–680px）分段折行、Dashboard 多行错误胶囊高度溢出等特定场景的浏览器复核（已在对应条目标注“待浏览器复核/代码层风险”）。
   - **未完成** Firefox/Safari、iOS/Android 物理设备、真实读屏软件播报与 125% 人工浏览器菜单缩放的验证；`1440` 以上的超宽屏（如 1920/2560/4K）未在本轮 sweep 实测（历史报告有 1652/4K 相关测试，本轮未重跑）。

---

## 11. 分阶段整改路线图（按风险与依赖顺序，可直接转成任务）

### P0 — 立即止血与固定现场（今天内，先于任何新功能或生产重发）
1. **保护并固定未提交源码基线**（PT-01）：禁止清理/reset 当前 `data2x` 工作树；备份后把 0.13.0 改动拆分提交到独立分支，在干净 worktree 跑测试，确认后推远端并打 tag（关联 `CHANGES_V0130.md` 的三次上线）。补 Docker 镜像 commit label。
2. **修复补数脚本两个直接毁数据的 High**（DB-01、DB-02）：
   - 修正 `api()` 元组解包 + 无法识别源类型时报错；
   - 取消“拿不到源端计数跳过校验”分支（先校验再换表/先拿有效计数再动线上）；
   - 从 filtered `safe_inplace` 去掉 `job.truncate_before`。
   - 修复后、未验证前，暂停生产上自动调用 `verify_sync.py --sync` 对 MySQL/过滤表的自动破坏性修复（改为 dry-run/只报告），具体线上操作须由用户确认授权。
3. **复核生产队列相关后端 High 是否已在运行**（BE-01、BE-02、BE-03 + BE-04 回归）：停止不等 native done 释放租约、control 本地 `start_with` 派发全局队列并对账只看本地 `state.running`、PENDING 抬优先级旁路维护窗口。建议按最小修复补丁验证后尽快发布；发布前必须绑定 commit。
4. **补齐只读审查闭环**（PT-04）：对本节 P0/P1 的修复 diff 做独立代码审查（`Request changes`/复审通过）与针对性负向测试。

### P1 — 数据与交互高优先修复（本周内）
- 后端队列与迁移：
  - 修复 SeaTunnel `st_job_id` 先更新后查询顺序（BE-07）与 `run.tables`/`columns` 解析失败 fail-open 扩范围（BE-08）。
  - 修 backfill/chain 改用结构化冲突码而非中文子串（BE-04）；修 `dispatch_pending` `LIMIT 50` 队头饥饿与 HTTP 内联同步派发（BE-05）。
  - 处理 schema v5 回滚兼容窗口（或补全 5 服务回滚 runbook 并演练）与 compose `DATA2X_VERIFY_JOBS` 默认 `all`（DB-03、DB-04）。
  - 统一 `||`/`TO_TIMESTAMP` SQL 翻译及 `src_where` 快照删除条件（DB-05），给对账链路加超时与卡死告警（DB-06）。
- 前端可用性与数据安全：
  - 统一弹层栈，修复确认框 Esc/Shift+Tab（FE-02）。
  - 清除 LGD 浅色 token 与组件 dark 背景冲突（FE-01）。
  - 修 `Metrics` 行 `role="button"` 键盘吞事件（FE-03）。
  - 为非任务域表单弹窗接入统一 dirty/busy 关闭守卫（FE-04）。

### P2 — 状态完整性、竞态、无障碍与工程门禁收敛（后续迭代，带验收矩阵）
- 前端：角色能力 `can()` 与 403 专属文案（FE-05）、auth 断网缓存恢复（FE-06）、Notify 预览竞态与并行加载（FE-07/08）、DataApi/Settings 脏保护（FE-09/10）、Catalog/JobForm/Mv 请求 seq 与 busy（FE-11/12/13）、长错误 `.pill` 与四态空态模板（FE-14/15）、coarse 44px 补偿（FE-16）、血缘对比度/焦点区分/类型文字（FE-17）、`aria-invalid`/combobox ARIA（FE-18/19）、MV 非预设频率 option（FE-20）及 Low 项。
- CI 与测试门禁（PT-02、PT-05、PT-06）：
  - 先清理 HEAD 已存在的 clippy 两处 lint 和 `mv.rs` fmt，再把统一 CI 合入当前 `main` 并开启分支保护 required checks。
  - `build` 纳入 typecheck；lint 设 `--max-warnings` 基线；`rust-toolchain.toml`/MSRV 固定；离线或联网跑 `cargo audit`/`npm audit`/gitleaks 消除信息缺口。
  - 为新队列补并发/多进程/饥饿/损坏字段集成测试，改造墙钟 sleep flake 测试；更新或退役失配 Playwright 旧脚本。
- SDD 与证据链（PT-03、PT-07）：恢复/归档小体积 strict JSON 与 commit 映射表、修正证据删除说明和 README 脚本路径；为 High-assurance 变更建立轻量 `FR/AC → 测试 → 证据` 追踪与 Verified/Partial/Blocked 状态回写（复用项目 `docs/` 约定）。
- 工作区治理（PT-08、PT-09、SEC-01、SEC-02）：排除 `backups/`、`**/data/_testtmp/`、`dist` 产物扫描并清理工作区副本分布（需用户确认后再移动目录）；降低 `/metrics` 暴露、补容器 `cap_drop` 与密钥分域；本地跑一次全历史 secret scan。

---

## 12. 修复与复审跟踪表（按 `code-review` 模板 §6）

> 本次为只读审查，未修改生产代码，下表所有项初始状态均为待修复/未复审。后续开发者每修复一项应在本表登记修复提交、实际运行的回归测试命令与结果，并对 Blocker/High 执行独立复审。

| Finding ID | 标题 | 修复提交/变更 | 回归测试证据 | 复审结果 | 当前状态 |
|---|---|---|---|---|---|
| FE-01 | 深色系统偏好下草稿/持久化/错误横幅“深底深字”，对比度低至约 1.03:1 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-02 | `JobsModal` 私有 window 捕获栈与全局 `v-sheet` 确认框栈割裂，导致 Esc 失效、Shift+Tab 焦点卡死 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-03 | `Metrics` 表格行 `role="button"` 吞掉内部“编辑/删除”按钮的键盘激活 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-04 | 非任务域表单弹窗普遍无未保存脏确认，且保存中可关闭/继续编辑导致失败不可见 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-05 | 前端完全没有角色（viewer/editor/admin）维度能力控制，403 提示给出无效排障建议 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-06 | 冷启动网络故障把 `requireLogin` 探测缓存永久污染，后端恢复后 SPA 导航仍弹回登录页 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-07 | `Notify` 模板预览无防抖、无过期响应守卫，失败结果伪装成正常预览正文 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-08 | `Notify.load` 串行瀑布与重复拉取模板（一次刷新 4 次 GET 模板），初载无 loading 且刷新覆盖未保存模板 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-09 | `DataApi` 脏跟踪漏掉 `colMeta`、缺少 `beforeunload`，单一字符串 `busy` 可被并发操作互相清空 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-10 | `Settings` 权限编辑的 `permDirty` 只拦截切换用户，不拦截离开页面、刷新或数据重载清空 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-11 | `Catalog` 搜索/筛选列表与详情加载缺少序号守卫，乱序响应可覆盖当前选择 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-12 | `JobForm` 已有表字段对齐 `applyExisting` 跨 `await` 无序号与上下文核对，旧字段映射可覆盖新目标表配置 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-13 | `Mv` 刷新历史请求无序号守卫，行级操作单一字符串 `busy` 可互相覆盖并发执行 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-14 | 固定 `height:22px; white-space:nowrap` 的 `.pill` 用于承载任意长度错误原文，冲出屏幕被硬切断 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-15 | 多处加载/空/失败状态不完整：假空态闪现、500 与“还没有数据”并存、缺重试按钮 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-16 | 局部高特异性尺寸覆盖全局触屏 44px 规则，部分控件在 `pointer:coarse` 下只有 28–38px | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-17 | 血缘图节点文字对比度不达标、键盘焦点环与选中态完全相同、类型仅靠颜色区分 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-18 | `JobForm` 字段校验失败只有 `.bad` 红框，缺少 `aria-invalid` 与字段级错误文本关联 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-19 | 自绘下拉 listbox 所有 option 都是可 Tab 的 `<button>` 且不支持列表内 ↑↓ 遍历；部分 tablist ARIA 不完整 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-20 | `Mv` 非预设调度频率在下拉框中无匹配 `<option>`，回显空白且保存不可见值 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-21 | 部分分段 Tab 在 380–680px 中间断点仍使用自然 `flex-wrap`，存在 3+1 孤立掉行条件（待特定宽度复核） | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-22 | 双主题样式表层叠与 `!important` 互相压制，提高后续维护回归风险 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-23 | 1.4MB 环境底图全路由无条件高优先级 preload 与 `background-attachment: fixed`，降级模式也全量加载 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-24 | 多个巨型单文件组件职责膨胀，局部样式块规模庞大 | 未修复（见整改报告 §3 说明） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 未复审/待决策 | 未修复（见整改报告 §3 说明） |
| FE-25 | 存在已无任何引用的死代码文件 `lensDirective.ts` | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| FE-26 | 草稿诊断信息写入全局单键，多实例并存/卸载时互相覆盖或误删 | 已修复（工作树，基于基线 b9d6a89；未 push） | 前端 Vitest 66 files/725 tests · typecheck/lint/build 0 · lead final-qa 55/55 · 代理 Playwright 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| PT-01 | 生产 `0.13.0` 从未提交、未推送、未走 CI 的脏工作树多次构建上线，发布基线无法由 Git 复现 | 部分修复（残余见整改报告 §3） | 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 独立审查：INDEPENDENT_REVIEW.md | 部分修复（残余见整改报告 §3） |
| PT-02 | CI 在 `main` 完全不存在且无分支保护，多份互相冲突的“待装 CI”与 CI 文档状态严重失真 | 部分修复（残余见整改报告 §3） | 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 独立审查：INDEPENDENT_REVIEW.md | 部分修复（残余见整改报告 §3） |
| PT-03 | 历史改写与“一刀切删 JSON”使 Round 4–7 strict 证据链在当前 `main` 失效，12-24 后证据外置仓库之外 | 部分修复（残余见整改报告 §3） | 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 独立审查：INDEPENDENT_REVIEW.md | 部分修复（残余见整改报告 §3） |
| PT-04 | 12-24 后多个 High-assurance 变更缺乏符合 `code-review` 规范的独立 diff 审查与 Blocker/High 复审闭环 | 已修复（工作树，基于基线 b9d6a89；未 push） | 见整改报告 §4：fmt/clippy/check/ci_selfcheck/定向测试 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| PT-05 | 静态检查与构建门禁可被绕过：typecheck 不在 build 中、lint 警告无上限且净增、clippy `-D warnings` 与 `fmt --check` 在 HEAD 实测失败 | 已修复（工作树，基于基线 b9d6a89；未 push） | 见整改报告 §4：fmt/clippy/check/ci_selfcheck/定向测试 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| PT-06 | 测试覆盖结构与新改动风险不匹配，时间敏感 flake 未根治、脆弱 sleep 与失配旧脚本较多 | 部分修复（残余见整改报告 §3） | 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 未复审/待决策 | 部分修复（残余见整改报告 §3） |
| PT-07 | 12-24 后 High-assurance 工作缺少需求→验收→测试→证据收敛矩阵，文档出现路径与任务状态漂移 | 部分修复（残余见整改报告 §3） | 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 未复审/待决策 | 部分修复（残余见整改报告 §3） |
| PT-08 | 外层多副本/临时产物/无共同祖先分支污染关系网，`begin/verify` 门禁因基线噪音被习惯性忽略 | 部分修复（残余见整改报告 §3） | 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 未复审/待决策 | 部分修复（残余见整改报告 §3） |
| PT-09 | 示例代码含内网 IP/`root` 默认账号，公开仓库历史对象仍可访问且未跑过全历史 secret scan | 部分修复（残余见整改报告 §3） | 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 未复审/待决策 | 部分修复（残余见整改报告 §3） |
| PT-10 | 测试使用模块私有 `ENV_LOCK` 改进程级 `DATA2X_DBT_DIR`，并行测试污染 `paths::tests` | 已修复（工作树，基于基线 b9d6a89；未 push） | 见整改报告 §4：fmt/clippy/check/ci_selfcheck/定向测试 本地证据见整改报告 §3/§4（远端/历史类需用户授权） | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-01 | 手动停止 RUNNING 运行未等待底层 native 线程退出即释放资源锁并立即派发下一任务，可并发写同表/混写 spool | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-02 | 拆分部署下对账/回填绕过 `executor_url` 在 control 本地执行，且 control 会偷跑全局 PENDING 队列、对账运行中保护失效 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-03 | 撞已有 PENDING 时“抬旧行优先级到 100 再报错跳过”篡改维护窗口豁免范围并丢弃本次请求参数 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-04 | 冲突错误文案改变导致回填重试、链式队列 `SKIPPED` 与手动运行尾部重试三处字符串匹配失效 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-05 | `dispatch_pending` 的 `LIMIT 50` 与“未启动即 break”造成确定性队头饥饿；HTTP 内联同步派发留下超时幽灵 PENDING | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-06 | 跨进程入队去重非原子（`ENQUEUE_LOCK` 仅进程内），多执行者并发可插入重复 PENDING 背靠背各跑一次 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-07 | `POST /api/runs/{id}/stop` 先把 `run_table` 改成 STOPPED 再按 RUNNING 查 `st_job_id`，导致 SeaTunnel 远端作业永远停不掉 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-08 | 队列 `tables`、字段 `columns`/`extra_cols` JSON 解析失败静默降级为“全表/全列”，把局部任务放大成全局同步 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-09 | 10 万次 PBKDF2 在 tokio worker 同步计算；5 个服务启动都同步阻塞扫描弱口令；增量分析 async 内直接调同步 HANA 函数 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-10 | 新队列状态下的筛选与状态回执口径不一致（“运行中”不含排队、入队即报“已修复”、入队时间当开始时间） | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| BE-11 | `write_private_atomic` 原子替换失败时用 `let _ =` 吞掉临时文件清理错误，违反“失败不留残留”契约 | 已修复（工作树，基于基线 b9d6a89；未 push） | cargo fmt/check/clippy 0 · 队列/CR 20+lease7 通过 · 见整改报告 §4 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| DB-01 | `refresh_table.py` 迭代 `(status, body)` 元组使连接类型表恒空，MySQL 源计数失败后“跳过校验仍换表/先改线上再报错” | 已修复（工作树，基于基线 b9d6a89；未 push） | Python 71 tests OK · stub 32/32 · params 13 · compose config 0 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| DB-02 | 带过滤任务因 `job.truncate_before=1` 被判为“原位安全”，单表重灌先 `TRUNCATE` 整张线上表却只灌过滤窗口 | 已修复（工作树，基于基线 b9d6a89；未 push） | Python 71 tests OK · stub 32/32 · params 13 · compose config 0 | 独立审查：INDEPENDENT_REVIEW.md | 已修复（工作树，基于基线 b9d6a89；未 push） |
| DB-03 | schema v5 纯加法迁移受“高于版本即拒启动”门禁阻断所有 5 个服务的滚动升级与回滚重启 | 部分修复（0.13.0 兼容+回滚手册；0.12.9 打开 v5 仍拒启，见整改报告 §3.6） | Python 71 tests OK · stub 32/32 · params 13 · compose config 0 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| DB-04 | `docker-compose.split.yml` 默认对账任务列表覆盖 crontab 的新默认 `all`，导致 compose 拆分部署只核对旧的 18 个硬编码任务 ID | 已修复（工作树，基于基线 b9d6a89；未 push） | Python 71 tests OK · stub 32/32 · params 13 · compose config 0 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| DB-05 | HANA `\| 已修复（工作树，基于基线 b9d6a89；未 push） | Python 71 tests OK · stub 32/32 · params 13 · compose config 0 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| DB-06 | 补数脚本、子进程与容器 cron 调度均无执行超时，锁忙直接 `exit 0` 可让每日 04:00 对账永久静默停摆 | 已修复（工作树，基于基线 b9d6a89；未 push） | Python 71 tests OK · stub 32/32 · params 13 · compose config 0 | 按范围复验/抽查通过 | 已修复（工作树，基于基线 b9d6a89；未 push） |
| SEC-01 | `/metrics`（非 `/api/` 前缀且 `Public`）与 `/api/health` 匿名暴露精确版本、角色与业务吞吐画像 | 部分修复（残余见整改报告 §3） | stats 令牌鉴单纯函数测试；未实跑认证抓取 | 未复审/待决策 | 部分修复（残余见整改报告 §3） |
| SEC-02 | 拆分容器共享信任域与权限收敛细节残余风险（同 UID 共享密钥文件、未配 cap_drop、服务间明文 token） | 未修复（见整改报告 §3 说明） | 未验证/未改（见整改报告 §6） | 未复审/待决策 | 未修复（见整改报告 §3 说明） |

---

## 13. 附录：逻辑关系网 `naming-todo.json` 待命名模块处理建议（遵循 `AGENTS.md`）

审查扫描时 `.logic-map/naming-todo.json` **非空（19 项）**。按 `AGENTS.md` 规则，汇报时主动列出了模块、建议中文业务名与一句话说明供用户选择。

> **处理结果更新（2026-12-31，用户已确认）**：用户回复「**确定**」后，已将 19 个模块的中文命名合并写入 `.logic-map/labels.json`（原文件 11 个既有标签完整保留，`nodes` 共 30 项；改前备份见 `data2x/data/_testtmp/dsh-audit-20261231/labels.before-confirm.json`）并执行 `node .logic-map/audit-runner.mjs apply-labels`（**退出码 0**，输出“已应用 30 个节点的中文业务命名并自动刷新网页（剩余未命名：0）”）。实际写入时把下表第 4 列括号内的处置建议从短标题中拆出放入 `description`（如第 8/10 项实际 `label` 分别为 `R4 整改后构建产物包`、`R4 基线构建产物包`），保证图谱节点标题简洁干净。复核 `naming-todo.json` 当前剩余 **0** 项。注意：命名标签只改变图谱显示名，**未改变**扫描包含范围；若后续重新全量扫描且未排除备份/产物目录，新出现的哈希或副本模块仍可能再次进入待命名清单。

> 重要专业建议：这 19 项里有 **12 项以上其实是历史备份、临时对比目录、打包压缩后的哈希 bundle（如 `api-BtAKAApc.js`）或实验 worktree 副本**。给构建哈希产物起业务名会让它们继续留在图谱里制造“同名待核对/断链”噪音。**更推荐先选择「取消/暂不起名」，先按路径排除非源码目录（`backups/`、`_testtmp/`、`**/dist/`、同级实验 worktree）后重新 scan，再只对剩余的正式源码模块命名。** 若你仍希望先把这 19 个名字登记上，建议名称如下：

| # | 当前模块 `currentLabel` | 实际性质（已核查） | 建议中文业务名 |
|---:|---|---|---|
| 1 | `backups/data2x-before-liquid-glass-20261223T065418Z` | 液态玻璃改造前整仓备份脚本/临时文件 | 历史备份·LGD 前仓库副本（建议移出扫描） |
| 2 | `data/_testtmp` | 对比度计算临时脚本目录 | 临时测试区·对比度计算脚本（建议排除扫描） |
| 3 | `data2x/tools-runtime` | 打入生产镜像的 Python 同步/对账/鉴权运行脚本 | 生产同步运维脚本集（值得正式命名） |
| 4 | `data2x/scripts` | 前端审计/证据打包/构建与实验脚本 | 前端审计与验证脚本集（建议命名，但内混多领域） |
| 5 | `data2x_baseline_r3` | 基线 r3 静态服务脚本 | 历史基线服务·R3 版本（建议移出主工作区扫描） |
| 6 | `data2x_baseline_r3/web` | 基线 r3 旧前端源码副本 | 历史基线前端·R3 快照（建议排除） |
| 7 | `data2x_r4_after_dist` | R4 整改后构建产物静态服务 | R4 整改后产物预览服务（构建产物，建议排除） |
| 8 | `data2x_r4_after_dist/assets` | 压缩混淆后的 JS bundle（含哈希文件名） | 无业务命名价值·R4 构建哈希产物（建议排除而非命名） |
| 9 | `data2x_r4_baseline_dist` | R4 基线构建产物静态服务 | R4 基线产物预览服务（构建产物，建议排除） |
| 10 | `data2x_r4_baseline_dist/assets` | 基线压缩哈希 JS bundle | 无业务命名价值·R4 基线哈希产物（建议排除而非命名） |
| 11 | `data2x-liquid-glass-demo/crates` | 实验 worktree 的旧后端 crate 副本 | LGD 实验副本·后端服务模块（worktree 副本，建议按目录隔离标注） |
| 12 | `data2x-liquid-glass-demo/experiments` | LGD 独立视觉实验前端 | LGD 视觉实验·原型页面（实验目录，建议标注为原型） |
| 13 | `data2x-liquid-glass-demo/tools-runtime` | 实验 worktree 的旧 Python 运行脚本副本 | LGD 实验副本·运维脚本（副本，建议排除重复扫描） |
| 14 | `data2x-liquid-glass-demo/web` | 实验 worktree 的旧前端副本 | LGD 实验副本·前端页面（副本，建议排除重复扫描） |
| 15 | `data2x-liquid-glass-demo/scripts` | 实验 worktree 的旧验证脚本副本 | LGD 实验副本·验证脚本（副本，建议排除重复扫描） |
| 16 | `data2x-liquid-glass-demo/docker` | 实验 worktree 的旧部署脚本副本 | LGD 实验副本·部署配置（副本，建议排除重复扫描） |
| 17 | `data2x-liquid-glass-demo/docs` | 实验 worktree 的旧审查脚本副本（round4 文档目录内脚本） | LGD 实验副本·历史验证脚本（副本，建议排除） |
| 18 | `reports/frontend-review-20261218` | 2026-12-18 前端审查报告附带的分析脚本 | 前端审查归档·12-18 复验脚本（建议排除非产品代码） |
| 19 | `reports/liquid-glass-formal-integration-20261223` | LGD 接入验收报告目录内的截图/QA 脚本 | LGD 接入验收归档·QA 脚本（建议排除非产品代码） |

~~请回复你的选择：「确定」/「取消」/「自行修改」~~（用户已于 2026-12-31 回复「**确定**」，上述 19 项命名已按本节开头“处理结果更新”完成写入与应用）。后续如希望减少备份/产物目录对图谱的干扰，仍可再确认调整扫描忽略目录。

---

*报告完。本报告未修改任何生产代码、测试或配置（仅在用户明确回复「确定」后按 `AGENTS.md` 流程更新了逻辑关系网标签元数据 `.logic-map/labels.json` 并运行 `apply-labels`）；所有结论均区分了已提交代码、未提交工作树、仓库外归档证据与本轮实测环境边界。*
