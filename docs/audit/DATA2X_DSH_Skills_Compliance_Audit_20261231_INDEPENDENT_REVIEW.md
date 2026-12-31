# DATA2X 审计整改独立代码审查报告（2026-12-31）

> 审查员：独立代码审查者（未参与本次任何实现）
> 审查方式：只读审查；除本报告外未修改任何代码、配置或测试，未执行 `git commit/push`
> 审查快照时间：2026-12-31 13:43（Asia/Shanghai）。整改期间多个代理并行修改工作树；本报告中的 finding 均已在 13:43 前后按最新磁盘内容复核（Mv/Catalog 的 FE-04 补漏、Python 测试增补等已纳入）。

---

## 1. 审查基准与范围

### 1.1 审查对象

| 项 | 值 |
|---|---|
| 仓库 | `data2x/`（HEAD = `b9d6a8931f131ec94391712d9e7f3d03aecff9c6`，分支 `main`） |
| 基线 | `b9d6a89` = tag `baseline/0.13.0-audit-20261231`（`chore: snapshot 0.13.0 production baseline before audit remediation`） |
| 待审变更 | 当前**未提交工作树**相对 `b9d6a89` 的 diff（`git status` 约 240 项：82 个已跟踪文件修改 + 大量未跟踪新测试/证据 JSON；`docs/audit/*.json` 恢复属 PT-03，按任务要求未逐行审） |
| 规格基准 | `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231.md` 的 55 个 Finding；`code-review`、`security-audit`、`database-engineering`、`frontend-engineering` 规范 |
| 变更规模 | `git diff --stat b9d6a89`：82 files changed，约 +7883 / −1782（未计未跟踪测试与 `.github/`、新前端 composable 等） |

### 1.2 审查范围（按风险优先级）

1. Rust 队列/并发：`engine/{runner,queue,scheduler,lease,backfill,chain,reconcile,remote,params}.rs`、`api/{runs,jobs,internal}.rs`、`boot.rs`、`db.rs`、`auth.rs`、`modeling.rs`（BE-01~11、DB-03）。
2. 补数脚本：`tools-runtime/{refresh_table,verify_sync,_d2x_params}.py`、`test_*.py`、`docker/{cron-run.sh,scheduler.py,crontab}`、`docker-compose.split.yml`（DB-01/02/04/05/06）。
3. 前端弹层/认证/角色：`JobsModal.vue`、`modalStack.ts`、`sheetDirective.ts`、`FeedbackHost.vue`、`lib/auth.ts`、`router.ts`、`lib/authz.ts`、`App.vue`（FE-02/05/06）。
4. 前端行为修复：`Connections/Notify/Quality/Metrics/Mv/Catalog/Runs/DataApi/Settings`、`DataHealthContractEditor`、`useFormDialogGuard`、`useJobDependencies`、`JobForm`、`Lineage`、`Dashboard`、`CompareSheet`、`index.html`、全局样式。
5. 工程门禁：`.github/workflows/ci.yml`、`docs/ci.md`、`scripts/e2e/ci_selfcheck.py`、`web/package.json`、`Dockerfile`。
6. 新测试与证据抽查：重点核对是否覆盖原 Finding、是否存在恒真/弱断言或 mock 与真实契约不一致。

### 1.3 未覆盖范围

- 未在真实 Edge/Chromium 中做视觉/键盘 E2E 复测（仅运行 Vitest 组件/单测并做代码审查）；FE-16/17/21/23 的像素/触控/性能指标未独立实测。
- 未连接真实 HANA / Doris / 五服务拆分环境；后端并发、SQL 翻译、对账与停止流程为静态推演 + 单测/逻辑复核，未做破坏性并发复现。
- 未执行 `docker build`、`docker compose config`、GitHub Actions、gitleaks 全历史扫描、`cargo audit` / `npm audit`。
- Rust 编译/测试/workspace clippy 未能独立运行（见 §3.1 环境限制）；仅以 `cargo fmt`、代码阅读和现有测试代码评估。
- 未逐行审 `docs/audit/*.json` 恢复文件、未复审外层 `backups/`/`data2x_*_dist` 与 PT-08 关系网噪音。

### 1.4 独立性与工作树变化声明

审查员未参与实现，未修改被审代码。整改期间工作树持续变化（例如 `web/src/views/Mv.vue`、`Catalog.vue` 于 13:35 才补上 FE-04 守卫，`refresh_table.py` 最后修改 13:22，后端核心文件最后修改 12:24–12:59）。本报告结论对应 13:43 快照；若之后还有代码变更，需按 §8 复验。

---

## 2. 总体结论

**结论：Request changes（要求修改）**。

- 未发现可确认的 Blocker 或 High 级缺陷；原审计 5 个 High 级后端 Finding（BE-01/02/03、DB-01/02）与 High 级前端/流程 Finding 的主体修复均已落地，并有针对性新测试。
- 但仍有 **7 项 Medium**、**3 项 Low** 遗留/新引入问题（见 §4），其中多项属于原 Finding 的 **partial**：
  - 对账写模式的活动运行检查存在 TOCTOU（BE-02 残留，数据一致性）；
  - `run_now` 对 PENDING 也等待 60s（BE-04 行为回归/可用性）；
  - `refresh_table.trigger_run` 在真实 HTTP 409 下拿不到 `existing_run_id`（BE-04/DB-01 契约与单测 mock 不一致，已动态复现）；
  - 停止等待期间心跳已停，租约到期后多执行器仍可能抢锁（BE-01 残留）；
  - editor 进入 `/` 会稳定触发 4 个 Admin-only 403（FE-05 残留）；
  - 契约编辑器仍未加脏确认（FE-04 残留）；
  - `to_doris` 方言翻译被无条件用于 MySQL 源（DB-05 残留）。
- 这些 Medium 与“只低风险遗留”不相符，因此不采用 `Approve with follow-ups`。若负责人明确接受其中风险并建任务，可降级为 `Approve with follow-ups`；在此之前建议 **Request changes**。
- Rust workspace 编译/clippy/全量测试未由本审查独立执行（环境限制，见 §3.1），相关结论为 **未验证**，不构成“已通过”的证据。

---

## 3. 已执行检查与验证证据

### 3.1 本审查实际运行的命令与结果

| # | 检查 | 命令 | 结果 |
|---|---|---|---|
| 1 | 工作树/基线 | `git rev-parse HEAD`、`git status --short`、`git diff --stat b9d6a89` | HEAD=`b9d6a89…`；约 240 项未提交/未跟踪；diff 82 文件 +7883/−1782 |
| 2 | Rust 格式门禁 | `cargo fmt --all -- --check` | **exit 0**（无输出） |
| 3 | Rust 编译检查 | `cargo check --workspace --all-targets --locked`（两次：默认环境；按 `docs/ci.md` 显式设置 MSVC `INCLUDE/LIB/PATH`） | **exit 101**，均在 `cc-rs` 编译 `libsqlite3-sys`/`libz-sys` 时失败：`cl.exe … error D8050: 无法执行 c1.dll: 未能将命令行放入调试记录中`。属本机 MSVC/cc-rs 环境问题，未能进入项目 Rust 代码编译阶段；**未验证**，不等于代码失败 |
| 4 | Python 翻译向量单测 | `cd tools-runtime && python -m unittest test_d2x_params` | **9 passed** |
| 5 | Python 补数脚本单测 | `cd tools-runtime && python -m unittest test_refresh_table` | **29 passed** |
| 6 | 前端定向单测 | `npx vitest run auth/authz/useFormDialogGuard/modalStack/Mv/Catalog/Metrics/Notify 测试` | **8 files / 72 tests passed** |
| 7 | 前端全量单测 | `cd web && npm test` | **65 files / 723 tests passed**（53.12s，13:37–13:38） |
| 8 | 真实 409 契约复现 | 脚本将 `refresh_table._d2x_auth.urlopen` 替换为抛 `urllib.error.HTTPError(409, body=JSON{code:"job_active",existing_run_id:123})`，调用 `refresh_table.api()` | 得到 `status=409, type=str, body=...`，`payload.get("code")` 与 `existing_run_id` 均为 `None`（详见 CR-001） |
| 9 | 关键行号/快照复核 | `Get-Item` 查看关键文件 LastWriteTime、`Select-String` 复核 v-sheet/requestClose/role 矩阵/状态 | 13:43 快照下 CR-001~CR-010 仍可在当前磁盘代码定位 |

### 3.2 未由本审查执行的检查（如实声明）

- `cargo check/clippy/test --workspace --all-features --locked`：受本机 MSVC 环境阻断，**未执行成功**。`docs/ci.md` §7 记录整改代理曾以隔离 target 跑通 `cargo clippy -p data2x-server --all-targets -- -D warnings` 与定向单测，但明确未跑 workspace clippy / `cargo test --workspace`；因此 CI 的 Rust job 在 GitHub runner 上能否通过仍是未验证项。
- `npm run typecheck`、`npm run lint`、`npm run build`：本审查未复跑（`docs/ci.md` §7 记录 13:15 快照通过；`npm test` 已通过）。
- 真实浏览器视觉/键盘 E2E、触控 44px 量测、对比度脚本、WebGL/首帧性能、Docker build、compose config、gitleaks 全历史扫描、真实 HANA/Doris 数据验证：均未执行。

### 3.3 新测试/证据抽查结论

- 新增 Rust 测试覆盖了 BE-03（不抬旧行/不改 tables）、BE-06（两连接池并发只产生 1 条活动 run）、BE-05（第 51 条维护任务突破前 50 条）、BE-08（损坏 `run.tables`/`columns` fail-closed）、BE-02 角色门禁、BE-07（SeaTunnel stop 调用）、BE-10（queued_at/started_at）、DB-03（v5 库补 `queued_at` 不升版本）等，断言有实际状态校验，非恒真。
- **测试与真实契约不一致的具体例子**：`test_refresh_table.py:107-113` 的 `fake_api` 直接返回 `(409, {dict})`，而生产 `api()` 对 `HTTPError` 返回 `(code, str)`；因此 `test_trigger_run_409_job_active_waits_existing_run_then_retries` 等 6 个用例虽通过，却不能覆盖真实路径（CR-001）。
- **覆盖缺口**：BE-01 的测试（`runner.rs:3368`）只验证 dispatch 不会在租约存在时启动下一任务及手动 `release_run` 后可启动，没有模拟“底层线程超过租约期限仍未退出、期间 reaper 清理 STOPPED 租约”的场景（CR-004）；BE-02 测试只验证“预置 RUNNING 时对账跳过”，不覆盖对账比对期间新 run 入队的 TOCTOU（CR-003）；FE-04 没有针对 `DataHealthContractEditor` 的脏守卫测试（CR-006）。
- 前端新增测试覆盖面较好：`auth.test.ts`（14）、`authz.test.ts`（18）、`modalStack.test.ts`（7）、`useFormDialogGuard.test.ts`（8）及 6 个 view 测试文件，均实际挂载组件/模拟 API 验证行为（全量 723 用例通过）。

---

## 4. 审查发现（按严重度排序）

> 无 Blocker / High。以下 Medium 与 Low 按风险排序。每条含文件:行、触发、影响、证据、修复建议与置信度。

### CR-001（Medium，置信度 High）— `refresh_table.trigger_run` 真实 409 下取不到 `existing_run_id`，结构化冲突契约在脚本侧失效

- **位置**：`data2x/tools-runtime/refresh_table.py:90-98`（`api()` 的 `HTTPError` 分支）、`refresh_table.py:286-317`（`trigger_run` 解析 `payload`）。
- **问题**：`api()` 对非 2xx 捕获 `urllib.error.HTTPError` 后返回 `(e.code, e.read().decode(...))`，响应体是**字符串**；`trigger_run` 只在 `isinstance(out, dict)` 时构造 `payload`，因此 409 时 `payload={}`，`payload.get("code")` 与 `existing_run_id` 永远为 `None`。
- **触发条件**：`POST /api/jobs/{id}/run` 返回真实 409（`code=job_active` + `existing_run_id`），例如 `repair_filtered` 触发原任务而原任务有 RUNNING/PENDING 运行。
- **影响**：
  1. 设计好的“按 `existing_run_id` 轮询旧 run 到终态再重试”分支永不执行，退化为“sleep 10s 后重复 POST”；与 `docs/CHANGES_V0130.md:200-209` 的声明不符。
  2. 每次重复 POST 在服务端 `run_now` 中还会阻塞等待（见 CR-002），使脚本侧等待被放大为每轮约 60s+10s，`DATA2X_QUEUE_WAIT_SECS`（默认 1800s）内的有效重试次数被大幅压缩；对长 PENDING 任务更易误报失败。
  3. 真实 400+`job_active`（部分兼容路径）同样丢失 `code`，只能依赖文案兜底。
- **证据**：本审查用 `HTTPError(409, body=JSON)` 替换 `_d2x_auth.urlopen` 实测：`status=409 type=str body={"error":"task active","code":"job_active","existing_run_id":123}`，`payload code/existing = None None`；`test_refresh_table.py:107-113` 的 `fake_api` 返回 dict，掩盖了真实传输层。
- **建议修复**：在 `api()` 的 `HTTPError` 分支对响应体尝试 `json.loads`（或新增 `api_json()` 统一解析错误 JSON），确保 409 返回 dict；同时给 `trigger_run` 增加针对**真实 `api()`**（mock `urlopen` 抛 HTTPError）的测试；`_wait_existing_run` 之外也记录总等待预算与最终状态。
- **验证建议**：在 `test_refresh_table.py` 新增用例，mock `_d2x_auth.urlopen` 抛 `HTTPError(409, body=...)` 而非 mock `api`，断言 `existing_run_polls` 非空、只调用一次旧 run 轮询、不触发 sleep 兜底；并断言 `code=job_active` 的 400 旧路径可用。

### CR-002（Medium，置信度 High）— 手动触发遇到 PENDING 队列时 `run_now` 阻塞 HTTP 最长 60 秒才返回 409

- **位置**：`data2x/crates/data2x-server/src/api/jobs.rs:1648-1663`；`crates/data2x-server/src/engine/runner.rs:3055-3086`（`wait_idle`，60s deadline，每 200ms 查库 + 内存标记）。
- **问题**：`run_now` 对**所有** `is_job_active` 错误都执行 `wait_idle(..., 60s)` 再重试一次。`is_job_active` 同时覆盖 `RUNNING` 与 `PENDING`（`queue.rs:StartError::job_active`）。因此当目标任务只是排队中（PENDING，可能因同资源长任务/维护窗口等待数小时）时，`POST /api/jobs/{id}/run` 最坏挂起 60s 后才返回 409 + `existing_run_id`。
- **触发条件**：CI/脚本/页面手动触发一个已有 PENDING 运行的任务（例如 04:00 维护窗口内普通任务被留在队列、同资源上一任务仍在运行）。
- **影响**：
  1. 调用方体验回归：旧代码只在文案含“正在运行中”（即 RUNNING 尾部竞态）时等待；PENDING 场景原本会快速返回冲突错误。现在单次请求最多占用一个 HTTP 连接/工作线程 60s，且 `wait_idle` 每 200ms 查一次库（约 300 次查询/请求）；反向代理/客户端若 30s 超时会先断开，随后用户重试再触发冲突，放大请求与困惑。
  2. 与 `refresh_table` 的“重复 POST 轮询”叠加后（CR-001），补数脚本单次重试周期被拉长到 60s 级。
- **证据**：代码路径 `run_now` → `is_job_active`（含 PENDING）→ `wait_idle` 60s → 再次 `start_sync_priority`；`wait_idle` 的 deadline 固定 `Duration::from_secs(60)`（`runner.rs:3056`），未区分活动状态；`docs/CHANGES_V0130.md:207` 亦写明“`run_now` 等 `existing_run_id` 终态后重试一次”。
- **建议修复**：读取 `StartError.existing_status`：仅当 `existing_status == "RUNNING"`（或明确是刚结束的尾部竞态）才短等待（如 ≤2–5s）；`PENDING` 直接返回 409 + `existing_run_id`，由调用方决定是否等待。或给 `wait_idle` 传入状态/短 deadline，并把它移出请求关键路径。
- **验证建议**：集成测试预置 PENDING 运行 → `POST /api/jobs/{id}/run` 应在远小于 60s（如 <1s）内返回 409 且带 `existing_run_id`；预置 RUNNING 且即将结束的尾部场景仍能重试成功；记录请求耗时断言。

### CR-003（Medium，置信度 High）— 对账写模式仅入口查一次活动运行，存在 TOCTOU：比对期间新 run 入队后仍会执行 DELETE

- **位置**：`data2x/crates/data2x-server/src/engine/reconcile.rs:149-181`（`run()` 开头的活动运行检查）；`reconcile.rs:353-367`（`fix_extra` 直接 `delete_keys`）；`reconcile.rs:373-400`（`start_sync` 补数）。
- **问题**：BE-02 的修复在 `run()` 入口查 `run WHERE job_id=? AND status IN ('RUNNING','PENDING')`，但查询发生在 `one_table` 的源/目标计数与 `compare::diff_keys` **之前**。对于大表，比对可能耗时数十秒；这期间调度器（cron）、手动触发、变更链或回填都可能在共享队列中新建 PENDING run（甚至被 executor 提升为 RUNNING）。随后 `fix_extra` 的 `DELETE` 与 `fix_missing` 的补数不再复查活动运行，仍会在同步进行时删目标行。
- **触发条件**：`POST /api/jobs/{id}/reconcile`（`fix_extra=true`）或 `sweep` 对某任务开始对账；在 `diff_keys` 完成前该任务被 cron/手动入队并开始执行。
- **影响**：在 executor 正在 stream load 写同一目标表时执行按主键 DELETE，造成并发写/删交错、部分行被误删或最终结果不确定（正是原 BE-02 要求消除的事故模式；现在从“确定性必现”降为“时序窗口内可达”）。`fix_missing` 若撞 `job_active` 还会落入 CR-008 的状态误导。
- **证据**：`reconcile.rs:149-181` 的 guard 只在函数入口；`one_table` 内 `compare::diff_keys`（`reconcile.rs:335`）之后 `delete_keys`（`:359-360`）前没有任何活动运行/租约检查；`start_sync` 在 `:380` 才提交（会触发 job_active，但为时已晚，DELETE 已发生）。
- **建议修复**：在任何破坏性操作（`delete_keys`、补数入队）**紧前**用共享 DB 再查一次 `RUNNING/PENDING`（fail-closed 跳过并写 `SKIPPED`），或把 per-job 排他锁/租约纳入对账写事务（与入队使用同一 `BEGIN IMMEDIATE` 原子校验，或对账前先占一个短租约标记）。补数入队与 `DELETE` 最好同属一个可回滚的意图记录，失败时明确标注“已删未补”。
- **验证建议**：mock `compare::diff_keys` 挂起；期间向 `run` 插入该 job 的 PENDING 记录；恢复比对后断言 `fix_extra` 零 DELETE、状态为 `SKIPPED`（不能只有入口预置用例）。

### CR-004（Medium，置信度 Medium）— BE-01 停止等待期间心跳任务已被中止，租约 120s 到期后被 reaper 清理，多执行器下旧 native 线程未退出即可被抢资源

- **位置**：`data2x/crates/data2x-server/src/engine/runner.rs:820-866`（`hb.abort()` 在未确认等待循环之前）；`runner.rs:798-834`（StopUnconfirmed 分支）；`crates/data2x-server/src/engine/lease.rs:205-213`（reaper 对 `STOPPED` 租约仅在过期后删除，但不再续租）；`lease.rs` 默认 `DEFAULT_RUN_LEASE_SECS=120`、`DEFAULT_HEARTBEAT_SECS=30`。
- **问题**：用户停止后，`execute` 在 `abort_orphan_work` 内最多等 30s（`DATA2X_STOP_WAIT_SECS`）；若 native 线程仍未退出，返回 `StopUnconfirmed`，`launch_run` 继续持有进程内 `gate`/`running`/permit 并循环等待 done。但 `hb` 已在 820 行被 abort，租约不再续期；120s 到期后 reaper 的 `DELETE FROM resource_lease WHERE lease_until <= ?` 会删除该 STOPPED 运行的资源租约。另一个执行器进程（或共享同一 SQLite 的其他可执行实例）的 `dispatch_pending` 即可 `acquire_and_start` 同资源 PENDING 任务，在旧 native 线程仍写同一目标表时开始写。
- **触发条件**：停止一个 native 长任务，其上传线程阻塞/慢退出超过 30s；同库接入了第二个 `executor`（或存在其他可执行角色进程，如无 executor_url 的 `all`/本地调试实例）；等待超过租约到期（默认最多约 120s）。
- **影响**：A 的在途上传线程与 B 同时写同一目标表/混写 spool（原 BE-01 事故模式在“多执行器 + 长时间未退出”下仍可复现）；同进程单执行器时 `state.gate` 仍会阻塞本地派发，因此风险主要在跨进程/多执行器配置。
- **证据**：`runner.rs:820` 无条件 `hb.abort()` 后才进入 `if let Some(keys) = unconfirmed { loop { … } }`；等待循环只轮询 `state.native.get(*k)`，没有任何租约续期调用；`lease.rs:210-213` 只保留未过期的 STOPPED 租约，过期即删；`be01_stopped_run_keeps_lease_until_confirmed_and_blocks_same_resource`（`runner.rs:3368`）只测了“租约未过期时派发被挡 + 手动 release 后放行”，未覆盖过期+线程仍在跑的场景。
- **建议修复**：在 `unconfirmed` 等待循环期间保留心跳/显式续租（把 `hb.abort()` 移到等待结束之后，或单独循环调用 `heartbeat_run`）；若线程长期不退出，宁可让租约持续到确认 done（并有上限告警/人工介入），不要把“自然过期”作为释放依据。若架构上明确只允许单执行器，应在文档与启动校验中硬性保证并记录该前提。
- **验证建议**：多实例集成测试（两个 AppState/连接池共享临时 SQLite，executor 角色）：任务 A 停止后 native 句柄 mock 超过租约时长仍为 running；推进/等待租约过期；断言 B 的 `dispatch_pending` 在 A done 之前不得将同资源 PENDING 提升为 RUNNING、`resource_lease` 不被 B 获取（或验证续租使 lease_until 持续后移）。

### CR-005（Medium，置信度 High）— FE-05 残留：editor 被放进入口 `/`，但首页每 60s 稳定请求 4 个 Admin-only 接口并展示权限错误卡，快捷入口仍指向无权页面

- **位置**：`web/src/lib/authz.ts:100`（`'page.dashboard': EDITOR_UP`，注释自认 `/api/stats/* = Admin`）、`authz.ts:277-282`（`landingPath` 对 editor 返回 `/`）；`web/src/views/Dashboard.vue:102-127`（`loadStats` 调 `api.stats.overview()` + 3×`api.stats.series`）、`:164-184`（60s `tick`）、`:217-220`（`stErr` 显示“巡检接口未就绪”）、`:208-214`（快捷操作含 `/jobs/new`、`/connections`）；后端 `crates/data2x-server/src/api/policy.rs:241-247` 中 `/api/stats/*` 全部为 `Access::Admin`。
- **问题**：角色矩阵把 `page.dashboard` 设为 admin/editor，并让 editor 登录后默认落地 `/`；但 Dashboard 的“巡检指标”区块固定调用 `GET /api/stats/overview` 与 3 条 `GET /api/stats/series`，这些接口在 `policy.rs` 是 Admin-only。`Promise.allSettled` 只是不抛出异常，`stErr` 仍会被赋值并在页面顶部渲染成错误卡，KPI 退为 `—`。快捷入口也不按角色过滤，editor 直接看到并点击 admin-only 的“新建同步任务/连接管理”，然后落到 403 卡片。
- **触发条件**：以 `editor` 登录（非 AUTH=off），任何时刻进入 `/` 并停留。
- **影响**：editor 的默认落地页持续出现“巡检接口未就绪 / 概览：没有权限（…）（另有 3 个接口不可用）”权限错误，每 60 秒产生 4 个必然 403（日志/限流/排障噪音）；给人“系统故障”而非“角色无权”的错误印象。这直接违背本任务要求“不要把 editor/viewer 放进必然 403 的页面”，也把 FE-05 的 403 降噪目标打了折扣。
- **证据**：`Dashboard.vue:102-127` 的 `loadStats` 无 `can()` 判断；`App.vue` 的 `groups` 已按角色过滤，但 Dashboard 页内区块与快捷链接没有；后端策略表 `policy.rs:241-247` 明示 Admin；`authz.ts` 注释亦承认 `/api/stats/* = Admin（页内独立降级）`，但“降级”在 UI 上表现为错误卡。
- **建议修复（二选一）**：
  - A. 将 `page.dashboard` 收窄为 `ADMIN`（`landingPath` 对 editor 改为 `/jobs`，viewer 保持 `/metric-definitions`）；或
  - B. 保留 editor 可读概览，但在 `Dashboard.vue` 用 `can('page.settings', session)` 等能力判断隐藏巡检区块、跳过 `loadStats` 请求，并在 `onMounted`/定时器中不再轮询 Admin 接口；同时按角色过滤快捷操作链接。
- **验证建议**：新增 `Dashboard` 组件测试，用 editor 会话挂载并 mock `api.stats` 抛 403，断言不渲染“巡检接口未就绪”、不调用 stats 接口、不显示 `/jobs/new`/`/connections` 链接；viewer 登录只用 `/metric-definitions`。

### CR-006（Medium，置信度 High）— FE-04 残留：`DataHealthContractEditor` 仍无未保存脏确认，Esc/遮罩/关闭/取消会静默丢弃契约编辑内容

- **位置**：`web/src/components/DataHealthContractEditor.vue:753-756`（`requestClose()` 仅 `if (saving.value) return; emit('close')`）、`:786`（`v-sheet @click.self="requestClose"`）、`:798-801`（关闭按钮）、`:1382`（取消按钮）；父级 `web/src/views/DataHealth.vue:1120-1124`（`@close="editing = null"`，无脏判断）。
- **问题**：原审计 FE-04 点名“有 busy 判断但无脏确认”的三个位置中，DataApi 主表单、Settings 规则弹窗已修；`DataHealthContractEditor` 仍只有 `saving` 拦截，没有初始快照/dirty 比较与 `confirmDialog`。修改任何阈值、schema/表、告警配置后，按 Esc、点遮罩、点“关闭”或“取消”直接 `emit('close')` → 父组件清空 `editing`，修改全部丢失。保存中虽然 `requestClose` 直接 return，但输入区与遮罩的禁用/焦点行为也未按 `useFormDialogGuard` 统一（`fieldset`/输入锁定情况未加）。
- **触发条件**：在 `/health`（数据健康）打开“新建/编辑数据契约”，修改任一字段后按 Esc/点遮罩/点关闭/取消。
- **影响**：管理员录入的契约阈值/告警配置被静默丢弃，无确认、无法撤销；与同站其他弹窗（Connections/Metrics/Notify/Quality/Mv/Catalog/Settings/DataApi 密钥）已统一脏守卫的行为不一致。FE-04 的验收要求“每个弹窗改脏→Esc/遮罩/取消→断言弹确认且取消后值不丢”对该组件仍不满足。
- **证据**：`DataHealthContractEditor.vue` 全文无 `dirty`/`useFormDialogGuard`/`confirmDialog`/`beforeunload` 引用（grep 仅命中 `requestClose` 与 `saving`）；`DataHealth.vue` 仅以 `@close="editing = null"` 接收关闭。
- **建议修复**：按 `useFormDialogGuard` + `useFormSnapshot` 接入：打开时 `capture()`，`requestClose` 挂在 `v-sheet="requestClose"`、`@click.self="requestClose"`、右上角关闭、取消；`saving` 期间禁用关闭/取消/输入与遮罩关闭，失败时错误框 `role=alert` 聚焦；父组件可保留 `@close`，仅在守卫放行后触发。
- **验证建议**：参考 `Connections.test.ts` / `Mv.test.ts` 的 FE-04 用例，为 `DataHealthContractEditor` 增加组件测试：改脏→Esc/遮罩/关闭/取消→确认框出现；取消保留输入；确认后关闭；保存中不可关；失败时错误可见并聚焦。

### CR-007（Medium，置信度 Medium）— DB-05 方言边界：`to_doris` 无条件按 HANA 语义重写 WHERE，MySQL 源任务里的 `||`/双引号字符串会被改写

- **位置**：`data2x/crates/data2x-server/src/engine/runner.rs:1549-1554`（`delete_before` 的 `DELETE` 无条件 `params::to_doris(&c)`）；`crates/data2x-server/src/engine/params.rs:322-1004`（`to_doris` 不接收源类型，`||` 一律转 `CONCAT`、双引号一律转反引号）；`tools-runtime/refresh_table.py:716-725`（窗口模式无条件 `_d2x_params.to_doris(window_where)`），`:418-456`（`build_window_where` 对 `mysql/doris/starrocks/mariadb` 源已用反引号）；`tools-runtime/verify_sync.py:88`（Doris 计数无条件 `to_doris`）。
- **问题**：`to_doris` 的规则（`"X"`→`` `X` ``、`||`→`CONCAT`、`TO_TIMESTAMP`→`STR_TO_DATE`）是 HANA 方言翻译；但同一个函数被用于所有源类型的 `where_condition`。对 MySQL 源（任务 `source_conn_id` 指向 mysql，代码已明确支持 MySQL 源计数与窗口模式）：
  - 用户 WHERE 中的 `||` 在 MySQL 默认是**逻辑 OR**（除非启用 `PIPES_AS_CONCAT`），会被改写成字符串拼接 `CONCAT(...)`，过滤语义改变；
  - 双引号字符串字面量（如 `status = "active"`，MySQL 默认允许）会被当作 HANA 标识符转换成 `` `active` ``，可能变成列引用导致报错或匹配到完全不同的列值。
- **触发条件**：MySQL/Doris/StarRocks/MariaDB 源任务的 `job_table.where_condition` 含 `||` 或双引号字符串，且该任务开启 `delete_before=1`（服务端 DELETE）或走 `refresh_table` 的窗口模式 DELETE / `verify_sync` 的 Doris 计数。
- **影响**：Doris DELETE 条件与源端口径不一致，可能删除超出预期的行（数据正确性）或让对账/补数失败；与 DB-05 “三处口径一致、翻译正确”的目标相悖。审计提到的 9 个 MySQL 源 SRM 任务属于潜在受影响面；实际是否命中取决于其 WHERE 写法（未取得生产配置，故置信度 Medium）。
- **证据**：`to_doris` 签名仅 `fn to_doris(sql: &str)`（`params.rs:1004`），无源类型参数；调用点 `runner.rs:1553` 在 `delete_before` 分支对任意源统一执行；`refresh_table.py:721` 对 `window_mode`（包括 mysql 源）统一调用；测试向量 `test_doris_vectors.json` 全部是 HANA 写法，未覆盖 MySQL 源方言。
- **建议修复**：按 `src_kind` 分流：仅 HANA 源调用 `to_doris`（HANA→Doris）；MySQL/StarRocks 源（本身与 Doris 方言接近）跳过 HANA 专用改写，或仅做最小的标识符确认（保留反引号与字符串原样，`||` 不转换）。Rust/Python 两侧接口同步增加 `src_kind` 参数并补 MySQL 源向量（`"a" || "b"` 保持逻辑 OR/或拒绝、`status = "active"` 保持字符串、`A || B` 在 MySQL 源下不转 CONCAT）；未知源类型 fail-closed。
- **验证建议**：为 MySQL 源构造 `where_condition` 含 `||`、双引号字符串、反引号标识符的测试向量，断言 `runner`/`refresh_table`/`verify_sync` 生成的 Doris SQL 与 MySQL 语义一致；在测试 Doris/HANA 上对同一数据执行计数与 DELETE 条件比对。

### CR-008（Low，置信度 High）— 对账 `fix_missing` 启动失败时状态可能仍为 `FIXED` 且不计入 errors

- **位置**：`data2x/crates/data2x-server/src/engine/reconcile.rs:354-367`（删除成功后 `out.status = "FIXED"`）；`:373-400`（`start_sync` 失败只追加 `out.note`，不修改 status）；`:213-215`（`run()` 仅在 `t.status == "ERROR"` 时 `out.errors += 1`）。
- **问题**：写模式对账先 `fix_extra` 删行成功 → status=FIXED；随后 `fix_missing` 的 `start_sync` 因 `job_active` 竞态或 executor 不可达失败时，只把错误追加入 `note`，`status` 保持 `FIXED`、`resync_run=0`、`errors` 不增加。对账记录/自动 sweep 统计会显示“已修复”，实际缺行未被补数。
- **触发条件**：同时开启 `fix_extra` 与 `fix_missing`；在入口检查后、`start_sync` 前有同 job 活动运行/executor 不可用（与 CR-003 同一竞态窗口）。
- **影响**：对账报告与 UI 误报已修复，运维误判数据已收敛；`resynced` 不计数但 `FIXED` 状态可能误导自动化/人工。属 BE-10 “入队即报已修复”的边角残留。
- **证据**：`:365` 写 `FIXED`，`:399` 仅 `out.note = format!(...)`；`:213` 只统计 `ERROR`；`:210-212` 只在 `resync_run > 0` 时计入 `resynced`。
- **建议修复**：`start_sync` 失败时把状态降级为 `ERROR`（或 `DELETE_DONE_RESYNC_FAILED`）并 `errors += 1`；如保留 `FIXED` 语义，应明确拆成“删多完成/补缺失败”两个字段，且 sweep 不把它当作完全修复。
- **验证建议**：单测构造 `fix_extra=true, fix_missing=true` + 删除成功 + `start_sync` 返回 job_active/网络错误，断言 `status != FIXED`、`errors == 1`、报告含明确未补数说明。

### CR-009（Low，置信度 High）— `refresh_table` 的 `safe_inplace` 未排除 job 级 `truncate_before`，导致 `truncate_before+delete_before` 过滤任务被错误拒绝且提示误导

- **位置**：`data2x/tools-runtime/refresh_table.py:542`（`safe_inplace = bool(row.get("delete_before")) and mode == "full" and (not subq or linked)`，未检查 `job.truncate_before`）；`:390-393`（`repair_filtered` 内才检查 `job.truncate_before` 并返回 2，提示“请去掉 --swap-only 走窗口模式”）。
- **问题**：代码注释与 DB-02 修复目标都是“任务级 truncate_before 绝不算原位安全，过滤任务应走窗口模式”。但 `safe_inplace` 只含行级 `delete_before`，因此同时有 `job.truncate_before=1` 和 `row.delete_before=1` 的过滤任务会进入 `repair_filtered` 分支，再被拒绝退出（返回 2），而不是走 `window_mode`；提示还建议“去掉 --swap-only 走窗口模式”，但该路径并不涉及 `--swap-only`，且当前分流下无法自动进入窗口模式。
- **触发条件**：对 `truncate_before=1`、`delete_before=1` 且带 WHERE/关联/非 full 的行执行 `refresh_table.py <表> --replace`（或由 `verify_sync --sync` 自动修复调起）。
- **影响**：无数据破坏（fail-closed 拒绝），但自动补数对这类任务静默不可用、返回码 2，可能被运维误读为“数据不一致未修复”；提示误导排障。与 DB-02 的“拒绝或走窗口模式”中的“明确拒绝”尚可算合格，故列 Low。
- **证据**：`:542` 未引用 `job.truncate_before`；`:390-393` 在 `repair_filtered` 内拒绝；`test_filtered_truncate_before_never_routes_to_repair_filtered` 只覆盖 `delete_before=False` 的情况（`test_refresh_table.py:317`）。
- **建议修复**：`safe_inplace` 增加 `and not bool(job.get("truncate_before"))`，使此类任务落入 `window_mode`（如窗口模式适用）或给出指向正确的拒绝/人工处理说明；补对应测试。
- **验证建议**：构造 `truncate_before=True, delete_before=True, where_condition!=空` 的 job，断言不进入 `repair_filtered`、不发 `TRUNCATE`，走窗口 DELETE/INSERT 或明确拒绝且提示正确。

### CR-010（Low，置信度 Medium）— `index.html` 用 `document.write` 注入条件 preload，属 CSP 不友好写法

- **位置**：`data2x/web/index.html:16-35`（内联脚本，`:31` `document.write('<link rel="preload" …>')`）。
- **问题**：为按 `flat/lite/prefers-reduced-transparency` 条件决定是否预加载环境图，在 `<head>` 内联脚本里用 `document.write` 写 `<link rel="preload">`。当前仓库与后端未配置 CSP，因此功能可用；但一旦按安全建议加 `Content-Security-Policy: script-src 'self'`（内联脚本会先被拦，需 nonce/hash），这段脚本会被阻断，首帧 preload 优化失效（且需同步改 Vite 构建的内联处理）。
- **触发条件**：将来在 nginx/应用层启用严格 CSP（不含 `'unsafe-inline'` 或该脚本 hash）；或浏览器/安全扫描对 `document.write` 发出告警。
- **影响**：当前不影响功能与安全边界；属可维护性/CSP 兼容性遗留，且 `document.write` 在生产页属于不推荐 API。`type="image/webp"` + `imagesrcset` 未带 `imagesizes`，旧浏览器 fallback 行为未在真实浏览器验证。
- **证据**：`index.html:16-35` 源码；仓库检索 `Content-Security-Policy`/`script-src` 无命中（后端/容器配置均未设置 CSP）。
- **建议修复**：若接受内联脚本，至少为其加固定 hash/nonce 方案或把 tier 判定 + preload 注入移到外部 module 脚本（Vite 入口，`<script type="module">` 已存在）；同时补 `imagesizes`/回退说明，并在 CSP 上线时做回归。
- **验证建议**：在带 `script-src 'self' …` 的响应头下打开 `/jobs`，确认无 CSP 报错、首帧预加载与 `flat/lite` 降级仍正确；低端/禁用 WebP 浏览器确认回退 PNG 可加载。

---

## 5. 原审计 High / Medium Finding 复审结论

> 状态：fixed = 修复已确认（代码/测试/文档证据充分）；partial = 主问题已修但有明确残留或未验证项；not fixed = 未见有效改动；regression = 修复引入新问题。未在本表列出的 Low 项在 §5.4 汇总。

### 5.1 前端（FE）

| Finding | 结论 | 复审依据与残留 |
|---|---|---|
| FE-01 暗底深字对比度 | **fixed** | `glass.css` 删除整段 `prefers-color-scheme: dark`；组件内 dark 规则清理；`index.html` color-scheme 改 light；App 导航 dark 段删除。未独立做深色系统浏览器对比度实测（依赖整改代理证据） |
| FE-02 弹层栈割裂/Esc 失效 | **fixed** | `modalStack.ts` 单窗口捕获监听 + 栈顶分发；`sheetDirective`/`JobsModal` 统一 push/pop；`FeedbackHost` Teleport 到 body + `isFeedbackLayer` 防 inert；`modalStack.test.ts` 7 用例覆盖嵌套/确认框 Esc/Tab/还焦，本审查已跑通过 |
| FE-03 Metrics 行 role=button | **fixed** | `<tr>` 移除 role/tabindex/keydown；名称为原生 `<button>`，编辑/删除按钮 `@click.stop`，测试覆盖键盘激活 |
| FE-04 表单脏确认/保存中关闭 | **partial** | Mv/Catalog 于 13:35 补上守卫并通过新测试；Connections/Notify/Quality/Metrics/DataApi 密钥/Settings 规则/DataApi 主表单均已覆盖；**DataHealthContractEditor 仍无脏确认**（CR-006） |
| FE-05 角色能力控制/403 降噪 | **partial** | `authz.ts` 与 `policy.rs` 的读/写矩阵基本一致，Jobs/Runs/Metrics 按钮按 `can()` 禁用，403 专属卡片与文案已实现；**Dashboard 对 editor 仍必然触发 admin-only stats 403 且快捷链接未过滤**（CR-005） |
| FE-06 冷启动网络错误缓存污染 | **fixed** | `auth.ts` 分离网络错误/HTTP 错误/401，网络失败不写 `checked:true`，指数退避 + `AuthNetworkError`；Login 挂载 force 探测 + 有限 3 次重试；`auth.test.ts` 14 用例通过 |
| FE-07 Notify 预览防抖/乱序 | **fixed** | 280ms debounce + previewSeq + 快照核对；`previewErr` 独立 `role=alert`；测试通过 |
| FE-08 Notify 串行瀑布/重复模板 GET | **fixed** | `Promise.allSettled` 三块并行 + 区块 loading/err/retry；模板 GET 由 4 次降为 1 次（代码核对）；刷新前 dirty 确认；测试通过 |
| FE-09 DataApi colMeta/beforeunload/busy | **fixed** | `draftFingerprint` 含 colMeta；`useFormDialogGuard` 注册 beforeunload；`claimBusy/releaseBusy` 令牌互斥；`DataApi.test.ts` 覆盖，测试通过 |
| FE-10 Settings 权限离开保护 | **fixed** | `onBeforeRouteLeave` + `beforeunload` + 脏横幅 + 重载用户消失前确认；`Settings.test.ts` 覆盖，测试通过 |
| FE-11 Catalog 乱序 | **fixed** | `listSeq/detailSeq` + 请求快照 key 核对；`total/items` 口径对齐后端；`Catalog.test.ts` 覆盖，测试通过 |
| FE-12 applyExisting 跨 await 竞态 | **fixed** | 入口快照 targetConnId/targetDb/tt/sourceKey + `applySeq` + `mapSeq`；`useJobDependencies.applyExisting.test.ts` 新增（未逐行运行该文件，但全量 vitest 通过） |
| FE-13 Mv 历史乱序/行级 busy | **fixed** | `histGeneration` + 快照核对；`busy` 改 `Set` + `mvBusy` 互斥；`Mv.test.ts` 覆盖，通过 |
| FE-14 固定 22px pill 承载长错误 | **fixed** | Connections/Dashboard/CompareSheet 改为短状态胶囊 + `.error-detail` 换行段落；`overflow-wrap:anywhere`；未做真实浏览器 390px 复测（代码符合） |
| FE-15 四态不完整 | **fixed** | Connections/Quality/Mv 增加 `loading/initialLoaded/err` 四态与重试、旧数据说明；KPI 无数据显示 `—`；Connections/Quality/Mv 新测试通过 |
| FE-16 触屏 44px | **fixed（代码，未实机）** | 全局/局部 coarse 规则补充（CSS 审阅）；未在 `hasTouch` 浏览器独立量测 |
| FE-17 血缘对比度/焦点/类型 | **fixed（代码，未独立量测）** | 节点填充改深色 + 文案类型副行 + 独立 focus-ring；未独立跑对比度脚本 |
| FE-18 JobForm aria-invalid | **fixed** | 字段级 `fieldErrors`、`aria-invalid`/`aria-describedby`、`jf-field-err role=alert`；`JobFormA11y.test.ts` 新增（全量 vitest 通过） |
| FE-19 listbox 可 Tab/ARIA | **fixed** | TargetTableOptions option `tabindex=-1`；TargetTablePicker combobox/activedescendant/键盘；Runs/DataApi tablist roving；新增 a11y/tabs 测试（全量通过） |
| FE-20 Mv 非预设调度 | **fixed** | `isCustomEvery` 动态 option；`Mv.test.ts` 覆盖，通过 |
| FE-21 中间断点 3+1 | **fixed（代码）** | Runs/DataApi/DataHealth 媒体断点补 2×2 规则；未逐宽度浏览器实测 |
| FE-22 双主题!important 压制 | **fixed** | 删除 glass.css 无效暗色段与导航暗色覆盖，单一浅色主题；未做 flat/lite/reduced-transparency 全组合截图回归 |
| FE-23 1.4MB 底图/preload/fixed | **fixed（含 Low 注记）** | PNG 由 ~1.4MB 降到 190,923B、新增 13,328B WebP；CSS image-set + flat/lite/reduced 改纯渐变；preload 条件化；去掉 `background-attachment: fixed`；遗留 `document.write` CSP 写法见 CR-010；未独立跑 LCP/INP benchmark |
| FE-24 巨型组件 | **not fixed** | 架构性 Low；本次未拆 DataApi/Jobs 等，按“Low 可后续”接受 |
| FE-25 死代码 lensDirective.ts | **fixed** | 文件已删除（`git status` 显示 D），全仓无引用 |
| FE-26 草稿诊断全局单键 | **fixed** | `useJobFormDraft.ts` 按 key 注册到 registry，卸载只删自己条目；新增 `.diag.test.ts` |

### 5.2 流程/工程（PT）

| Finding | 结论 | 复审依据与残留 |
|---|---|---|
| PT-01 0.13.0 未提交/不可追溯 | **partial** | 已创建本地基线提交 `b9d6a89` + tag；Dockerfile 加 `GIT_REVISION` → OCI revision label；但**整改本身仍未提交/推送**（本任务要求不改 Git），且镜像 label 未在真实构建验证 |
| PT-02 CI 缺失/文档失真 | **partial** | `.github/workflows/ci.yml` 已写入本地工作树（单一权威），`docs/ci.md` 如实声明未 push/未在 GitHub 运行/无分支保护；`ci_selfcheck.py` 修正为无 PyYAML 明确 exit 2、检查项与当前实际对齐。**尚无真实 check run、`main` 无分支保护仍成立**；首次 push 前未验证 |
| PT-03 证据链失效 | **partial（按任务不逐行审）** | 大量 `docs/audit/*.json` 已恢复为未跟踪文件、新增 `COMMIT_REWRITE_MAP.md`；本审查未逐项核对哈希/祖先链/计数；修复后仍依赖 push 才能对外可复核 |
| PT-04 缺独立审查闭环 | **partial** | 本报告即本次独立只读审查；但对 Blocker/High 的修复后复审仍需在新 diff 上执行（本报告给出复审结论与复验项） |
| PT-05 门禁可绕过 | **partial** | `build` 已含 `vue-tsc --noEmit`；lint `--max-warnings=206`；`cargo fmt --check` 本审查实测 exit 0；Docker `RUST_VERSION=1.101`；actions 固定 40 位 SHA；gitleaks 固定 v8.28.0 tag（未 pin digest）；`cargo audit`/`npm audit` 未设门禁（文档诚实声明）。**workspace clippy 与 `cargo test --workspace` 未独立通过；Docker build 未验证** |
| PT-06 测试结构与 flake | **partial** | 新增 Rust 并发/队列/停止/对账相关测试与大量前端组件测试（全量 723 通过）；`dataapi.rs` 墙钟 sleep 用例仍在（原 flake 未根治）；Playwright 旧脚本未统一接入；`cargo test --workspace` 与 `sec01_startup` 集成测试未独立运行 |
| PT-07 缺追踪矩阵/文档漂移 | **partial** | `CHANGES_V0130.md` 增加整改章节（行为变化/升级回滚/限制声明）；`docs/ci.md` 重写且诚实；README 路径由 selfcheck 断言。但未提供逐 Finding→AC→测试→证据的完整矩阵（本报告 §5 可作为补充映射） |
| PT-08 外层副本/关系网噪音 | **not fixed** | 外层 `backups/`、`data2x_*_dist`、`data/_testtmp` 未清理；`naming-todo` 暂为 0（此前用户已确认命名），但扫描范围未排除；属外层流程/环境项，非本次代码整改范围 |
| PT-09 示例内网 IP/secret scan | **partial** | `examples/sql.rs` 不再内置内网 IP/root DSN，改从 `DATA2X_SQL_DSN`/`--env-dsn` 读取（已读 diff）；gitleaks 仅加入 CI job，**本机/CI 全历史扫描未实际执行**，历史凭据缺口未关闭 |
| PT-10 测试 env 锁污染 | **fixed（代码，未跑）** | `paths::TEST_ENV_LOCK` 提升为 crate 级；`api/auth.rs`、`api/system.rs`、`paths.rs` 测试改用共享锁；未在默认并行下连跑 3 次验证（Rust 环境受限） |

### 5.3 后端并发、数据库补数、安全（BE / DB / SEC）

| Finding | 结论 | 复审依据与残留 |
|---|---|---|
| BE-01 停止未等 native 退出即释放锁 | **partial** | `abort_orphan_work` 有界等待；`StopUnconfirmed` 继续持有 gate/lease/permit；`reconcile_tx` 保留 STOPPED 未过期租约；`runs.rs` 统一先发 cancel 再更新状态；新测试覆盖未过期租约与派发阻断。**残留**：等待前 `hb.abort()` 使租约不再续期，到期后多执行器可抢锁（CR-004） |
| BE-02 control 本地偷跑/对账保护失效 | **partial** | `local_execution_allowed` 角色+executor_url 门禁；`backend`（backfill/reconcile）统一走 `remote::start_sync`；`dispatch_pending` 非本地角色直接返回；`boot` 只对本地执行角色起派发器；`sweep` 与 `run()` 查共享 DB 活动 run；`/internal/sync/wake` 唤醒 executor。**残留**：对账只在入口查活动 run，比对期间新 run 可入队 → TOCTOU（CR-003）；control 未配 executor_url 时队列无唤醒（配置边界，未加启动校验/告警） |
| BE-03 撞 PENDING 抬高旧行优先级 | **fixed** | `enqueue_pending_run` 在 `BEGIN IMMEDIATE` 内只查活动返回 `Active`，不再 UPDATE 旧行；`StartError::job_active` 结构化；`internal.rs` 返回 409+`code`+`existing_run_id`；`be03` 与 `sync_start_job_active_returns_409_structured_contract` 断言原 run priority/tables/status 不变、无新 run |
| BE-04 结构化错误控制流 | **fixed（主体）** | `StartError`/`start_error_to_api`/`is_job_active` 替换 backfill/chain/run_now/scheduler 的中文文案匹配；`wait_idle` 改查共享 DB；`backfill.rs` 有 job_active 重试测试、`chain.rs` 有触发状态测试。**新问题**：`run_now` 对 PENDING 也 60s 等待（CR-002）；旧 executor 纯文本 400 的混跑兼容性依赖“同时升级 5 服务”文档约束（未被结构化错误识别） |
| BE-05 队头饥饿/HTTP 内联派发 | **fixed** | `dispatch_pending` keyset 分页（页 200）扫全队列；`start_with_priority` 只入队 + `Notify` 唤醒，HTTP 不再内联 dispatch；`be05` 测 50 条被拦后第 51 条维护任务被派发 |
| BE-06 跨进程非原子去重 | **fixed** | 查活动+计数+INSERT 均在 `BEGIN IMMEDIATE` 事务；`be06` 两连接池并发测试断言只要 1 条活动 run |
| BE-07 stop 顺序导致 SeaTunnel 停不掉 | **fixed** | 先收集非终态 `(id, st_job_id)` → 下发 `st.stop`/`native.cancel` → 再统一 UPDATE；`be07` mock SeaTunnel 断言每个 sid 收到 stop、终态行不改写、`stopped_jobs` 计数 |
| BE-08 JSON 损坏静默放大 | **fixed** | `parse_json_field`/`parse_run_tables` 非空非法 JSON fail-closed；`run.tables` 损坏 → run FAILED 且不抢租约；`columns`/`extra_cols` 损坏 → 该表 FAILED；`be08` 两类测试 |
| BE-09 PBKDF2/弱口令启动阻塞 | **fixed（代码，未压测）** | `hash_password_async`/`verify_password_async` 走 `spawn_blocking`；登录/建用户/改密使用；`boot.rs` 仅 `all|control` 执行 `ensure_admin` 并 `spawn_blocking`；`weak_admin_usernames` 计算入 blocking；`incremental.analyze` 改动未细审。未测延迟/并发 p99。注：`boot.rs` 用 `rt.block_on` 在 blocking 线程内再调用内部 spawn_blocking，属可工作的嵌套写法但非最简 |
| BE-10 状态/时间口径 | **partial** | `queued_at` 迁移（不升版本）+ 入队/promote 时间分别写入；`/api/runs/{id}` 返回 `queued_at/priority/tables`；`jobs.running` 筛选含 PENDING；对账成功入队输出 `QUEUED/RESYNC_QUEUED` + 6h 跟踪回填。**残留**：`fix_missing` 启动失败时删多后仍可能报 `FIXED`、errors 不计数（CR-008）；tracker 在进程重启后丢失（停在 QUEUED，低风险）；无测试覆盖 `RESYNC_*` 回填与重启恢复 |
| BE-11 write_private_atomic 吞清理错误 | **fixed** | `modeling.rs` 增加 `fail_with_tmp_cleanup`/重试/`tracing::warn!`/把清理失败并入错误上下文；目标单测此前记录通过（本审查未独立跑 Rust） |
| DB-01 refresh_table MySQL 源计数失败仍换表/先改线上再报错 | **fixed** | `load_conn_kinds()` 显式解析裸数组/`items`，缺 kind 报错；`hana_count` 按 `SRC_KIND` 生成 HANA/MySQL SQL；窗口/普通/`--swap-only` 路径在破坏性 SQL 前均要求 `n_src_before`，换表/删写前再要求 `n_src` 非 None，否则 exit 3 零改动；单测含 MySQL 裸数组/items、源计数 None 阻断换表与窗口删写（29 passed）。**相关契约缺陷**：`trigger_run` 真实 409 解析（CR-001） |
| DB-02 truncate_before 过滤任务误判原位安全 | **fixed（安全）** | `safe_inplace` 不再含 `job.truncate_before`（仅行级 `delete_before` + full + 非裸子查询）；`repair_filtered` 二次拒绝 job.truncate_before；窗口模式走 pinned WHERE + DELETE/INSERT；单测 `filtered_truncate_before_*` 覆盖。**Low 分流问题**：同时有 delete_before 与 truncate_before 时被拒绝而非窗口模式（CR-009），无数据丢失 |
| DB-03 schema v5 拒启阻断回滚 | **partial** | 新 `queued_at` 采用不升版本的可空列 + 幂等补列 + 回填，测试验证 v5 旧库可被新程序打开且版本保持 5；`CHANGES_V0130.md` 补齐 5 服务升级顺序、前置条件、回滚到 0.13.0/0.12.9 的受控步骤并声明未在生产演练。**残留**：`SCHEMA_VERSION` 仍为 5，0.12.9（v4）二进制打开 v5 库仍被 `current > SCHEMA_VERSION` 拒绝；旧版 5 服务混跑/回滚仍需人工受控步骤，兼容窗口未在代码层实现 |
| DB-04 compose 覆盖 crontab 默认 all | **fixed** | `docker-compose.split.yml:83` 改 `${DATA2X_VERIFY_JOBS:-all}`，注释说明与 crontab 一致 |
| DB-05 HANA ||/TO_TIMESTAMP 翻译与窗口非原子 | **partial** | Rust/Python 新增 tokenizer 级 `to_doris`（`||` 链→`CONCAT`、TO_TIMESTAMP→STR_TO_DATE、识别单引号内 `||`、`SAPHANADB.` 前缀、fail-closed 标记/异常），共享 `test_doris_vectors.json` 30+ 向量 + 幂等/拒绝向量，本审查跑通 Python 9 测试；窗口模式将 WHERE 在 t1 固化并写入诊断任务（`load_mode=full`、清除 slice），不再 t2 重算，DELETE 用同一快照；`delete_before` DELETE 调用 `to_doris` 且翻译失败会让 Doris 报错不写入。**残留**：MySQL 源方言未分流（CR-007）；`run_src_where` 读取的 `src_where` 后端并未在 `/api/runs/{id}` 返回（当前靠 pinned WHERE，不影响一致性但属死代码/注释误导）；`STR_TO_DATE`/CONCAT 在真实 Doris 执行语义未验证；删写仍非事务，INSERT 失败仅做一次补偿 + 告警 |
| DB-06 补数脚本/子进程/cron 无超时 | **fixed（代码，未实跑 cron）** | `refresh_table.wait_run` 增加 `DATA2X_WAIT_RUN_TIMEOUT_SECONDS`（默认 7200）超时 stop+非零；`trigger_run` 有 1800s 总等待；`verify_sync.sync_one` 用 Popen + `DATA2X_SYNC_TIMEOUT_SECONDS` 超时杀进程组；`cron-run.sh` 锁忙超 `DATA2X_LOCK_STALE_SECONDS`（默认 7200）输出 `[cron][ALERT]` 并 exit 1；`scheduler.py` 单任务 6h 超时 SIGTERM→5s→SIGKILL 进程组；单测覆盖 `wait_run` 超时、超时子进程（script 侧）等。注：锁 stale 阈值（7200s）与 refresh 等待上限（7200s）相同，合法的 2h 任务并发时可能触发“stale”告警而非 skip（低风险） |
| SEC-01 /metrics 与 health 匿名 | **partial** | `DATA2X_METRICS_TOKEN` 可选令牌保护（Bearer/x-d2x-token，常量时间比较，默认未设仍公开）+ 单测；`/api/health` 版本/角色暴露未改；未在部署层增加网络限制。属 Low，按“默认保持 Prometheus 兼容”取舍 |
| SEC-02 容器信任域 | **not fixed** | `docker-compose.split.yml` 仅改 DB-04；未见 cap_drop/no-new-privileges/密钥隔离调整（Low，已知取舍） |

### 5.4 原 Low 项摘要

- FE-24（巨型组件）未拆分；FE-21/FE-16/FE-17/FE-22/FE-23 为代码级修复，未做浏览器/性能实测；BE-09 未压测；SEC-01/02 部分/未修；PT-08 未修；PT-09 历史 secret scan 未执行；PT-06 墙钟 sleep 未根治。均属原 Low 或流程项，可经负责人接受并建后续任务。

---

## 6. 关键证据与复现记录

### 6.1 CR-001 复现（真实 HTTPError 契约）

```text
status= 409 type= str body= {"error":"task active","code":"job_active","existing_run_id":123}
payload code/existing: None None
```

方法：在 `tools-runtime` 下用 `unittest.mock` 思路替换 `refresh_table._d2x_auth.urlopen`（不联网、不改源码），使其抛
`urllib.error.HTTPError(url, 409, "Conflict", {}, io.BytesIO(b'{"error":"task active","code":"job_active","existing_run_id":123}'))`，再调用真实 `refresh_table.api("/api/jobs/1/run","POST",{})`。结果证明生产路径返回 str 而非 dict。

### 6.2 本审查运行的测试输出摘要（原始日志在系统临时目录）

- `test_d2x_params`：`Ran 9 tests … OK`（含 `test_shared_vectors_match_rust`、`test_translation_is_idempotent`、`test_unparseable_concat_rejected_fail_closed`）。
- `test_refresh_table`：`Ran 29 tests … OK`（含 DB-01/02/05/06 场景与 409 用例）。
- Vitest：`Test Files 65 passed (65) / Tests 723 passed (723)`（53.12s）。
- `cargo fmt --all -- --check`：exit 0。
- `cargo check`：两次均 exit 101，错误发生在 `libsqlite3-sys`/`libz-sys` 的 C 编译 `cl.exe D8050`，未到 Rust 源码检查；不能据此判断项目代码编译失败。

### 6.3 其他静态核对点

- `chmod`/`chown` 等安全控制未变；`examples/sql.rs` 无内网 IP/默认 root DSN；`docker-compose.split.yml` 的 `DATA2X_VERIFY_JOBS` 默认 `all`。
- `auth.ts` 网络错误/401 状态机、`modalStack` 单捕获监听、`FeedbackHost` Teleport + inert 豁免、`Jobs.vue`/`Runs.vue`/`Metrics.vue` 的 `can()` 禁用与 403 文案已逐段阅读。
- `index.html` 引用的 PNG 190,923 B、WebP 13,328 B 已用文件属性核对。

---

## 7. 未验证项、残余风险

1. **Rust 编译/测试/workspace clippy**：`cargo check` 因本机 MSVC/cc-rs 环境失败于依赖 C 编译，`cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` 与 `cargo test --workspace --locked` 未独立执行。CI 的 Rust job 在 GitHub runner 上是否真正通过未知（`docs/ci.md` §7 也明确未跑 workspace 口径）。
2. **前端 typecheck/lint/build**：本审查只跑了 `npm test`；`npm run typecheck`、`lint --max-warnings=206`、`vite build` 未复跑（docs 记录 13:15 通过，工作树在 13:35 仍有 Mv/Catalog 修改）。
3. **真实浏览器**：Esc/焦点/遮罩/inert、深色系统对比度、触控 44px、390px 长错误换行、对比度脚本、首帧 LCP/INP 均未由本审查实测；前端修复以代码 + Vitest/jsdom 测试为主。
4. **真实数据面**：HANA/Doris 的 `to_doris` 语义（`CONCAT`、`STR_TO_DATE`、双引号/反引号、MySQL 源方言）、DELETE/REPLACE/INSERT 补偿、窗口跨天边界、stream load/租约并发均未在真实环境验证。
5. **五服务拆分**：角色门禁、`/internal/sync/wake`、control 无 executor_url 的配置边界、新 control + 旧 executor 混跑的冲突识别（旧 executor 返回纯文本 400，新 control 的 backfill/chain 会把冲突当失败；文档要求同时升级 5 服务，但滚动升级顺序下存在瞬时风险）、多执行器下的 CR-004 未做集成验证。
6. **CI/发布链路**：`.github/workflows/ci.yml` 尚未 commit/push，GitHub 无真实 check run、无分支保护；Docker `rust:1.101-bookworm` 可拉取性、gitleaks 镜像/report、`GIT_REVISION` label 未实测。
7. **证据与历史**：PT-03 恢复的 JSON 仅确认存在，未逐项校验哈希/commit 祖先；PT-09 全历史 secret scan 未运行。
8. **并发编辑风险**：审查期间工作树持续变化（13:35 仍修改前端），本报告为 13:43 快照；合并前需以最终 diff 复验并重跑受影响的 Rust/前端测试。

---

## 8. 修复后需要重新审查/复验的项目

| 编号 | 关联 | 复验动作 |
|---|---|---|
| R-1 | CR-001 | 用真实 `HTTPError` 测试 `refresh_table.trigger_run`/`api()`；确认真实 409 下按 `existing_run_id` 等待，不再 sleep 重试 |
| R-2 | CR-002 | 集成测试/手工请求：PENDING 任务手动触发应在 <1s 内返回 409（含 existing_run_id）；RUNNING 尾部场景仍可重试成功；观测请求耗时 |
| R-3 | CR-003/CR-008 | 新增“比对挂起期间新 run 入队”测试，断言 0 DELETE + SKIPPED；`fix_missing` 启动失败断言 `status != FIXED`、errors 计数正确 |
| R-4 | CR-004 | 双执行器/共享 SQLite 测试：旧 native 线程超过租约期限未退出时同资源 PENDING 不得被 B 启动；检查 `heartbeat` 是否在等待期间继续续租或显式保留租约 |
| R-5 | CR-005 | editor 登录落地页断言无 403 错误卡/无 stats 请求/无 admin-only 快捷链接；viewer 仅 `/metric-definitions`；admin 不被误禁（authz 测试 + 页面测试） |
| R-6 | CR-006 | 为 `DataHealthContractEditor` 补 FE-04 守卫与组件测试（Esc/遮罩/关闭/取消/保存中/失败聚焦） |
| R-7 | CR-007 | 增加 MySQL 源 `to_doris` 向量与分流实现；真实 Doris/HANA 对照计数与 DELETE 条件 |
| R-8 | CR-009 | 构造 `truncate_before+delete_before+WHERE` 任务，验证进入窗口模式或明确拒绝且提示正确 |
| R-9 | CR-010 | 配置 `script-src 'self'` CSP 后验证无拦截、preload/降级仍工作；或改为非内联实现 |
| R-10 | PT/BE/DB 未验证项 | 在隔离干净 checkout 上执行 `cargo fmt --check`、`cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`、`cargo test --workspace --locked`、`npm run check`、`npm test`、`npm run build`，并保留退出码证据；push 后核对 GitHub required checks 与分支保护 |

---

*本报告仅基于只读审查与上述已执行检查；未执行或未通过的检查均已在 §3.2/§7 如实标明，不构成“已通过”的证据。*

---

## 9. 复审（2026-12-31 14:10–14:16，只读，针对 CR-001~CR-009 修复）

### 9.1 复审方式与快照

- **只读复审**：未修改任何代码/配置/测试，仅读取 13:43 后变更的文件、运行测试与最小复现脚本。
- **复审快照**：2026-12-31 14:10–14:16（Asia/Shanghai）。相对 §1.4/§3 快照，本轮变更文件：`tools-runtime/{refresh_table,_d2x_params,verify_sync}.py`（13:48）、`web/src/lib/authz.ts` 与 `authz.test.ts`（13:47–13:48）、`web/src/components/DataHealthContractEditor.vue`（13:48）、`crates/data2x-server/src/engine/{reconcile,lease}.rs` 与 `api/jobs.rs`（13:53）、`engine/runner.rs`（14:07）、`error.rs`（13:50）。`params.rs`（13:33）未变，方言分流改在 `runner.rs` 调用层完成。
- **本回复审实际运行的命令/结果**：
  1. `cd tools-runtime && python -m unittest discover -s . -p "test_*.py"` → **Ran 71 tests, OK (skipped=1)**（12.0s）。
  2. 重新执行真实 `urllib.error.HTTPError(409, JSON)` 复现 → `status=409 type=dict code=job_active existing=123`；`to_doris('status = "active" || 1','mysql')` 原样返回；未知源类型抛 `DorisTranslateError`。
  3. `npx vitest run src/components/__tests__/DataHealthContractEditor.guard.test.ts src/lib/__tests__/authz.test.ts` → **2 files / 20 tests passed**。
  4. `cargo check -p data2x-server --all-targets --locked`（MSVC `INCLUDE/LIB/PATH` + `TEMP/TMP` 指向工作区 `data/_testtmp/review-tmp`）→ **exit 0**（8.17s，Finished dev profile；此前 §3 失败确系 TEMP/环境问题而非代码）。
  5. `cargo test -p data2x-server --lib --locked cr0` → **7 passed; 0 failed**（451 filtered out，1.73s）：`cr002_run_now_pending_conflict_returns_409_without_blocking`、`cr002_run_now_running_tail_still_retries_and_succeeds`、`cr003_active_run_appearing_during_compare_is_detected_before_delete`、`cr004_refresh_stopped_lease_extends_beyond_original_expiry`、`cr004_refreshed_stopped_lease_blocks_other_executor_dispatch`、`cr007_delete_where_only_translates_hana_sources`、`cr008_resync_failures_are_error_states_never_fixed`。
  6. **仍未独立执行**：`cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`、`cargo test --workspace --locked`（其余 crate / 集成测试 / 全量 lib）、`npm run typecheck/lint/build`、真实浏览器/环境。be-queue 报告的 20 定向测试通过作为辅助证据，未经本审查复跑。

### 9.2 逐项复审结论

| CR | 复审结论 | 核对依据（当前文件:行）与验证 | 残余 |
|---|---|---|---|
| CR-001 | **fixed** | `refresh_table.py:97-106`：`HTTPError` 响应体为 JSON 时 `json.loads` 成 dict，失败退回字符串；`trigger_run`（`:296-310`）同时兼容 dict 与 JSON 字符串。真实 `HTTPError` 复现由 `type=str` 变为 `type=dict, code=job_active, existing=123`。新增 `test_api_http_error_json_body_returns_dict`、`test_api_http_error_non_json_body_stays_string`、`test_trigger_run_real_http_error_409_json_waits_existing_run`、`test_trigger_run_json_string_409_waits_existing_run`（71 tests OK） | 无 |
| CR-002 | **fixed** | `api/jobs.rs:1650-1678`：仅 `existing_status == "RUNNING"` 才 `wait_idle_for(..., 5s)` 重试一次；`PENDING` 直接 `start_error_to_api` 返回 409+`existing_run_id`（`:1654-1656`）。`wait_idle_for` 独立超时（`runner.rs:3104-3115`）。测试 `cr002_run_now_pending_conflict_returns_409_without_blocking` 断言 `elapsed < 2s`、`status=409/code=job_active/existing_run_id`；`cr002_run_now_running_tail_still_retries_and_succeeds` 断言 RUNNING 尾部 <5s 重试成功；两者本回复跑通过 | 无 |
| CR-003 | **fixed** | `engine/reconcile.rs:390-417`：`fix_extra` 在 DELETE 前调用 `active_run_for_job` 复查，命中活动运行 → `SKIPPED` + 0 DELETE；查询失败 → `ERROR` fail-closed；`:431-472` 补数入队前再次复查。`active_run_for_job`（`:124-134`）查共享 DB `RUNNING/PENDING`。测试 `cr003_active_run_appearing_during_compare_is_detected_before_delete` 验证 helper 能发现“比对期间”新入队 PENDING，且随后写模式对账 0 DELETE/0 errors/SKIPPED、reconcile_log=SKIPPED（本回复跑通过） | 测试为 helper 级 + 入口命中代理，未在 `diff_keys` 内部真实挂起；但 DELETE/入队前的运行时复查路径已闭合 |
| CR-004 | **fixed** | `engine/runner.rs:836-866`：停止未确认等待循环按 `hb_ms.clamp(500,30_000)` 周期调用 `lease::refresh_stopped_lease`；`engine/lease.rs:572+` 在 `BEGIN IMMEDIATE` 内续 `run.heartbeat_at/lease_until` 与 `resource_lease.lease_until`（owner/status/resource 数量匹配校验）。测试 `cr004_refresh_stopped_lease_extends_beyond_original_expiry`、`cr004_refreshed_stopped_lease_blocks_other_executor_dispatch` 验证续租后超过原 120s 仍占锁且其他 executor 无法派发（本回复跑通过） | 若 DB 持续 busy 超过租约仍需人工兜底；属极端故障域，非原缺陷路径 |
| CR-005 | **fixed（主体）** | `web/src/lib/authz.ts:103`：`'page.dashboard': ADMIN`；`landingPath`（`:280-284`）admin/off→`/`、editor→`/jobs`、viewer→`/metric-definitions`、未知→`/forbidden`；`ROUTE_ROLES.dashboard=['admin']`，`authz.test.ts` 断言 editor 不能访问 dashboard、landingPath editor=`/jobs`（本回复跑 18 tests 通过）。Dashboard 不再对 editor 开放，editor 落地 `/jobs` 不再出现 4 个 stats 403 与错误卡 | **Low 残留**：`web/src/views/Jobs.vue:189` 对 editor 仍无条件调用 Admin-only 的 `api.conns.list()`（被 `Promise.allSettled` 静默吞掉），每次加载任务页产生 1 个 403；建议按 `can('connections.write')`/admin 条件跳过。无错误卡、无定时轮询，不构成页面级不可用 |
| CR-006 | **fixed** | `DataHealthContractEditor.vue:50-65`：`useFormSnapshot` 在 setup 立即 `capture()`（表单由 props 同步初始化；异步仅加载候选列表不写 form）；`useFormDialogGuard` 以 `saving` 为 busy、`snap.isDirty` 判脏，`onClose` 清错误+`capture()`+`emit('close')`；`:802` `v-sheet="requestClose"`、`:806` `@click.self="requestClose"`、关闭/取消按钮 `:disabled="closingBlocked()"`；`:836` `<fieldset :disabled="saving">`；保存成功/失败路径 `:763/:775` 更新基线。`DataHealthContractEditor.guard.test.ts` 2 用例通过（脏确认/取消保留/保存中禁用/失败 role=alert 等） | 无（未实机浏览器，组件测试覆盖） |
| CR-007 | **fixed** | Python：`_d2x_params.py:583-604` `to_doris(sql, source_kind="hana")`；mysql/mariadb/doris/starrocks 原样返回（保留 `||` 逻辑 OR 与双引号字符串），未知类型抛 `DorisTranslateError`；`refresh_table.py:749` 传 `src_kind`、`verify_sync.py:92` 传 `source_kind`；测试 `test_unknown_source_kind_rejected`、`test_window_mode_mysql_source_or_keeps_logical_or` 等通过。Rust：`runner.rs:994-999` `where_for_doris_delete` 仅 `source::is_hana` 时 `to_doris`，否则原样；调用点 `:1597`；`params.rs::to_doris` 仅测试/该 helper 使用。测试 `cr007_delete_where_only_translates_hana_sources` 覆盖 HANA/MySQL/双引号字符串（本回复跑通过） | 无（真实 Doris 方言执行仍未在数据面验证，属全局未验证项） |
| CR-008 | **fixed（附 Low 注记）** | `reconcile.rs:136-157`：删后补数启动失败 → `DELETE_DONE_RESYNC_FAILED`，未删则 `ERROR`；`is_error_status` 计入 `Out.errors`（`:245-246`）；补数入队前复查命中 → `DELETE_DONE_RESYNC_SKIPPED`/`SKIPPED`（`:461-467`）；`run()` 不再保留 `FIXED`。测试 `cr008_resync_failures_are_error_states_never_fixed` 通过 | **Low 附注**：`is_error_status`（`:155-158`）显式不计 `DELETE_DONE_RESYNC_SKIPPED`（测试 `:754` 也如此断言）。当“已删多行 + 因出现活动运行跳过补数”时 `Out.errors=0`，仅 status/note 可见；与注释“删后未补必须计数”不完全一致。建议把该状态计入 errors/unresolved，或明确文档化为可接受设计并让上层按 status 判断 |
| CR-009 | **fixed** | `refresh_table.py:561-568`：`safe_inplace` 增加 `and not bool(job.get("truncate_before"))`，此类过滤任务不再进入 `repair_filtered` 而走 `window_mode`；测试 `test_filtered_delete_before_with_truncate_before_routes_window_mode`、`test_filtered_delete_before_without_truncate_before_still_repairs`（71 tests OK） | 无 |
| CR-010 | **未变（Low）** | `web/index.html` 未在本轮修改（mtime 仍早于 13:43）；`document.write` 条件 preload 仍在（`:16-35`）。属 CSP 兼容性/可维护性 Low，当前仓库无 CSP，不影响功能 | 保留为 follow-up |

### 9.3 更新后的总结论

**结论更新为：Approve with follow-ups（批准，带后续事项）**。

- 原报告 **CR-001~CR-009 均可改判 fixed**（CR-008 主体闭合，仅余一项 Low 语义附注）；无 Blocker/High/Medium 级问题遗留。
- 仍存在的 **Low / follow-up**：
  1. **CR-008 附注**（`engine/reconcile.rs:155-158, 461-467`）：`DELETE_DONE_RESYNC_SKIPPED` 不计入 `Out.errors`；已删未补时应至少让自动统计/告警可见。
  2. **CR-005 附注**（`web/src/views/Jobs.vue:189`）：editor 每次加载任务页仍发一次 Admin-only `/api/connections` 并收到静默 403；可按能力跳过。
  3. **CR-010**（`web/index.html:16-35`）：`document.write` 注入 preload 的 CSP 兼容性 Low，可后续迁移到外部入口或配置 hash/nonce。
  4. **验证边界**：本回复审已实测 `cargo check -p data2x-server --all-targets --locked` exit 0 与 7 个 CR 定向 Rust 测试通过、Python 71 测试通过（1 skipped）、前端 authz/guard 20 测试通过；但 **未独立执行** `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`、`cargo test --workspace --locked`（含其余 crate/集成测试/全量 lib）、`npm run check/build`、真实浏览器与 HANA/Doris/五服务环境验证；CI 仍未 push/未在 GitHub 实跑。上述作为合入/发布前条件保留。
- 按 `code-review` 四值口径：当前仅余 Low 级事项与未在本环境覆盖的验证边界，无阻断性发现，故 **Approve with follow-ups**；若负责人不接受 CR-008 附注或要求 Rust workspace 全门禁先在 CI 实跑通过，则应保持 `Request changes` 直至补齐。
