# DATA2X 前端复审收尾轮 — 最终整改报告

**任务依据：** Desktop `DATA2X_AI_FRONTEND_REMEDIATION_GUIDE.md` + `DATA2X_前端最终整改后复审报告.md`
**仓库：** `acebbbbbb/data2x` · 分支 `main`
**复审基线：** `e4cf1138deaefd2234ccff2753d9c7f8b94c11dd`
**本轮代码提交：** `514ad58ebfd3188b6503a8cf59727faab0da1478`（feat(web): P0 draft recovery, runtime perf observability and component splits）
**证据运行源码状态：** **clean 工作区 @ `514ad58`**：`worktree_clean=true`、`git_diff_binary_sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`（空 diff）、`source_fingerprint_sha256=b01b7285…`、`source_stable=true`、`served_stable=true`（audit/behavior）。
**执行时间：** 2026-12-16 18:34–20:40（Asia/Shanghai）；证据套件 19:57–20:30。
**最终证据提交：** 本报告与 `docs/audit/*-remediation-final.*` 在 `514ad58` 之后的证据提交（最终 HEAD 见交付消息 / `git log`）；代码 SHA 与证据 JSON 的 `git_head` 均为 `514ad58`。
**环境：** Windows Server 2025；Node v26.12.1；npm 11.21.0；Playwright 1.60.0-alpha（本地审计）/1.66.0（web devDependency，供 CI）；Microsoft Edge 159.0.4402.55；Rust 后端未改；QA `127.0.0.1:18877`（AUTH=off，种子 123 任务）+ 临时 auth `18888`（AUTH=on，新 SQLite，已停止并清理）。

---

## 0. 一页结论

| 复审/指南项 | 状态 | 关键证据 |
|---|---|---|
| 复审 P2-01 视觉量测无条件 exit 0 | **已修复并自检** | `visual-metrics-selftest` 5/5 场景、21/21 检查（pass exit0；contrast/touch/overflow 各自 exit1；缺路由 `ROUTE-COUNT`）；正式量测 70/70 exit0 |
| 复审 P2-02 Jobs 筛选 select 原生外观 | **已修复** | 4 筛选 + 每页条数 + 归组 input 共 6 控件统一 `.select/.input`；1440/390 default/focus/disabled 计算样式逐项等 /jobs/new `.select`；review **80/80** |
| 复审 P2-03 GitHub Actions 未进 main | **阻塞/未完成（如实）** | 完整 workflow 已写 `docs/audit/frontend-quality-ci-pending.yml` 并落本地 `ci-workflow-pending`（`9af45a2`）；push 被拒：`refusing to allow an OAuth App to create or update workflow ... without 'workflow' scope`（token scopes `gist/read:org/repo`） |
| 复审 P3-01 标题重复 | **已修复** | Jobs/DataHealth/Catalog/Mv/DataApi 页内标题改为功能性标题；14 路由×2 视口 review 无同名；每页仍恰好 1 个 h1 |
| 复审 P3-02 148 条历史 any | **未清（技术债，非阻断）** | lint 0 errors / **147** warnings（本轮新代码 0 条 any warning；未批量 disable） |
| 指南 §2 P0 弹窗 beforeunload 缺失 | **已修复** | page + dialog 统一条件 `!leaveAllowance && (isDirty || busy)`；真实 `page.reload()`+dialog 事件；**draft E2E 16/16** |
| 指南 §2 P1 无本地草稿恢复 | **已实现** | IndexedDB 草稿仓库 + 白名单 + TTL 7d + 冲突/部分保存/IDB 失败/用户隔离；单测 35 + E2E 16（含 PAGE-UNLOAD-01、DIALOG-UNLOAD-01/02、DRAFT-01..10、NEW/COPY） |
| 指南 §3 运行时性能监控 | **已实现 + 实验室实测** | Long Tasks ≥50ms、LoAF、web-vitals INP（attribution）、资源/内存、关键操作 mark/measure、`window.__d2xPerf`、批量 `/api/diag/jank`；perf **20/20**（sw+gpu × desktop+mobile ×5 场景），单测 69 |
| 指南 §4 组件拆分 | **部分完成（有边界、有单测）** | TargetTablePicker 1105→583 行；Jobs/DataApi/DataHealth 抽出 3 个模块；JobForm 抽出草稿模块（~1500 行新逻辑）但主体仍 2724 行；剩余拆分计划见 §4.3 |
| 指南 §5 列表分页 | **未实现后端（契约+前端兼容+待办已交付，开放项）** | `DATA2X_API_PAGINATION_CONTRACT.md`（70KB，逐行现状/目标 SQL/兼容/测试矩阵）、`BACKEND_TODO.md`、`listPagination.ts` + 29 单测；**不改后端、不伪称已解决** |
| 指南 §6 CI | **文件完整、权限阻塞** | 同 P2-03；workflow 内容覆盖 npm ci/check/test/build + fixture 自检 + 手动 QA E2E；未生效 |
| 指南 §9/§12 门禁 | **通过（CI 生效除外）** | `npm ci`/`check`/`test`（274）/`build` 全 exit 0；audit 735/735；behavior 72/72；job safety 19/19；draft 16/16；selftests 17/17 & 5/5；review 80/80；perf 20/20 |

**未完成/未验证（不得视为通过）：** GitHub Actions 未进 `main`（token 无 workflow scope）；列表服务端分页仍为开放问题；真实 HANA/Doris、真实硬件 GPU、真实屏幕阅读器/中文 IME/触屏、人工主观看图、真实用户 P75 性能均未验证；历史 any warnings 147 条保留。

---

## 1. 复审报告遗留项（逐项）

### P2-01 视觉量测脚本的失败门禁

- [frontend_visual_metrics.mjs](<E:/SW Upload/DATA2X Project/data2x/scripts/frontend_visual_metrics.mjs>)：
  - 新增 `buildVisualFailures(summary, routeChecksActual, routeChecksExpected)`（导出纯函数）：`CONTRAST`、`TOUCH`、`H1-MISSING`、`H1-DUPLICATE`、`ALIGN`、`OVERFLOW`、`ROUTE-COUNT`。
  - 输出前 `failures` 写入 JSON，`exit_code = failures.length ? 1 : 0`；`process.exitCode = report.exit_code`；`route_checks` / `route_checks_expected` 写入。
  - `overflow` 增补 `.view` 自身横向检测：`view.scrollWidth > view.clientWidth`（旧版只测 `document.scrollWidth`，上一轮 4 页 `.view` 横滚会被漏掉）；同时仍测 `document.scrollWidth`。
  - 可选 `--wait-ms`（默认 650ms，只用于 selftest 加速）；`--viewports` 等未加，route 数仍固定 `VIEWPORTS.length × ROUTES.length = 70`。
- [frontend_visual_metrics_selftest.mjs](<E:/SW Upload/DATA2X Project/data2x/scripts/frontend_visual_metrics_selftest.mjs>)：
  - 真实本地 HTTP fixture + 异步 `spawn` 子进程运行真实 CLI（避免同进程 fixture server 被 `spawnSync` 阻塞的错误做法）。
  - 场景：全通过 → exit 0、failures=[]、route=70、指标 0；注入 1 个低对比度 → exit 1 + `CONTRAST`；20px 触控按钮 → exit 1 + `TOUCH`；3000px 宽内容 → exit 1 + `OVERFLOW`；纯函数缺路由 69/70 → `ROUTE-COUNT`；全 0 + 数量正确 → []；h1/align 异常也生成对应 failure。
  - 实测 `frontend-visual-metrics-selftest-remediation-final.json`：**5/5 场景、21/21 检查、exit 0**。
- 正式量测 `frontend-visual-metrics-remediation-final.json`：**70/70 route checks，0 failures，exit 0**：`contrastBadTotal=0`、`touchBadTotal=0`、`h1Missing=[]`、`h1Duplicate=[]`、`alignMismatch=[]`、`overflow=[]`；`desktopCompactControls=174`（informational）。

### P2-02 Jobs 筛选下拉统一

- [Jobs.vue](<E:/SW Upload/DATA2X Project/data2x/web/src/views/Jobs.vue>)：四个筛选 select `class="inp ff-inp"` → **`class="select ff-inp"`**；`.ff-inp` 仅留 `width/min-width/text-overflow`；同时清除同页其它 `.inp` 原生控件：`select.inp.size-sel` → `select.size-sel`（全局 `.select` 34px / ≤1024 40px + 胶囊圆角保留）；归组名称 `input.inp` → `input.input`，`.fld .inp` → `.fld .input`。Jobs 内已无 `class="inp"` 与 `.inp` 局部规则。
- 验证 `scripts/frontend_review_checks.mjs`（`frontend-review-remediation-final.json`）：
  - 参照 `/jobs/new` 的全局 `.select`；对 4 个筛选逐一比 **default/focus/disabled** 的 `backgroundColor/borderTopColor/borderTopWidth/borderRadius/height/fontFamily/fontSize/paddingLeft/boxShadow/color/opacity/cursor`；**全部 equal**。
  - 1440：height 34px、radius 11px、default 边框 `rgba(255,255,255,0.9)`、focus 蓝色 1px+4px ring、disabled 与参照一致；390：height **40px**、2×2 布局保持；无 pageerror。**80/80 checks passed，exit 0**。
  - 截图：`frontend-review-screenshots-remediation-final/review-jobs-filter-{1440x900,390x844}-{default,focus,disabled}.png`。
- 原行为保留：P2-05a–h 搜索/过滤/分页/URL query 在 `frontend-behavior-remediation-final.json` 全部通过；`useJobsListModel` 17 单测。

### P2-03 CI workflow（阻塞）

- 完整可安装 workflow 文件：[frontend-quality-ci-pending.yml](<E:/SW Upload/DATA2X Project/data2x/docs/audit/frontend-quality-ci-pending.yml>)（180 行；`static` / `audit-fixtures` / 手动 `qa-e2e` 三个 job）。
  - `static`：checkout → Node 22 + npm cache(web/package-lock.json) → `npm ci --no-audit --no-fund` → `npm run check` → `npm test` → `npm run build` → 校验 dist → upload artifact。
  - `audit-fixtures`：安装 pinned Playwright Chromium → `frontend_audit_selftest` + `frontend_visual_metrics_selftest`（不依赖 HANA/Doris）→ upload `*-ci.json`。
  - `qa-e2e`：仅 `workflow_dispatch` 且 `vars.DATA2X_QA_BASE_URL != ''`（Environment `qa`）运行 behavior / job-safety / draft-recovery / performance / visual-metrics；普通 PR 不依赖任何 QA/HANA/Doris；无 `continue-on-error`。
- 已落本地分支 `ci-workflow-pending`（`9af45a2`，含合并 main + 新 `.github/workflows/frontend-quality.yml`，并保留旧 `ci.yml`）。**未进入 main / 未生效**——`git push origin ci-workflow-pending` 被 GitHub 拒绝（exit 1）：

  ```text
  ! [remote rejected] ci-workflow-pending -> ci-workflow-pending
    (refusing to allow an OAuth App to create or update workflow
     `.github/workflows/ci.yml` without `workflow` scope)
  ```

  `gh auth status`：token scopes 仅 `gist`, `read:org`, `repo`。没有把 PAT 写进仓库/日志；没有声称 Actions 已启用。
- **解除阻塞步骤：** 使用带 `workflow` scope 的凭据 `git push origin main ci-workflow-pending`（或 `cp docs/audit/frontend-quality-ci-pending.yml .github/workflows/frontend-quality.yml` 后提交 main）。`main` 上 `docs/audit/frontend-quality-ci-pending.yml` 已有完整文件供合入。

### P3-01 页内标题与顶栏重复

- 保留顶栏 `h1`（17px 页面标题）与所有说明/快捷操作；修改页内同名标题为功能性标题：
  - Jobs：`同步任务` → **任务编排与调度**（`h2.hero-title`，保留 `id="jobs-title"`/`aria-labelledby`/`.hero-stats`）
  - DataHealth：`数据健康` → **巡检总览与数据契约**（`h2.dh-title`）
  - Catalog：`资产目录` → **表资产与治理**（`h2.page-title`）
  - Mv：`物化视图` → **Doris 物化视图作业**（`h2.page-title`）
  - DataApi：`card-title`「数据接口」→「已发布接口」（review 自动检查发现）
- `frontend-review-remediation-final.json`：14 路由×2 视口：顶栏 h1 文本与页内可见 h1/h2/h3 无同名；Jobs/Catalog/Health/Mv 保留功能性页内标题。`frontend-audit`/`visual-metrics`：每页恰好 1 个 h1（70/70）。

### P3-02 历史 `any` warnings

- `npm run lint`：**0 errors / 147 warnings**（上轮 148；本轮新代码/测试无新增 `no-explicit-any`；未用 `eslint-disable`/`@ts-ignore`）。历史 `any` 集中在 `api.ts`、`Settings.vue`、`Catalog.vue` 等；仍技术债，不阻断，未宣称清零。计划：按 API response、运行详情、表单状态、动态配置分批补类型（不在无测试保护下批量改）。

---

## 2. P0：弹窗刷新/关闭保护 + 本地草稿恢复

### 2.1 beforeunload 覆盖 page + dialog

- `JobForm.vue` 唯一 `onBeforeUnload`：条件 `shouldGuardBeforeUnload({dirty: isDirty, busy: busy, hasLeaveAllowance: !!leaveAllowance})` = **`!leaveAllowance && (isDirty || busy)`**；**不再限定 `mode==='page'`**。
- `busy = saving || running || depsSaving`（关键保存请求期间也保护）；保存完成/未修改/明确放弃/成功跳转前一次性放行时不弹；`onMounted` 注册、`onBeforeUnmount` 清理（含 `clearOneShotLeave`）；handler 内**不写 IndexedDB**（草稿编辑中持续保存）。
- 原有 `confirmLeave()`、leaveAllowance（目标路径+2s、一次性消费）、路由 `onBeforeRouteLeave/Update`、弹框 Esc/遮罩共用 policy 保留。

### 2.2 独立草稿恢复模块

新增：`web/src/lib/jobDraft.ts`（655+ 行，纯逻辑）、`jobDraftRepository.ts`（IndexedDB DB `d2x_job_drafts` v1 / store `drafts` keyPath `draftKey`）、`useJobDraftRecovery.ts`（582+ 行控制器）、`web/src/components/jobs/JobDraftBanner.vue`；`JobForm.vue` 薄集成。

- **记录 12 字段**：`schemaVersion=1`、`draftKey`、`jobId`（null 或数字）、`tempId`、`userScope`、`baseServerVersion`（`jobv1-` + FNV-1a 64 规范化服务端 Job 配置哈希；无需改后端）、`baseCreatedAt`、`bodySnapshot`、`depsSnapshot`、`savedAt`、`expiresAt`、`saveState`（`unsaved|save-failed|deps-pending`）。
- **key**：`d2x.jobdraft::<encodeURIComponent(userScope)>::<scopeId>`；`userScope` = `user:<id>` > `username:<lower>` > `local`（AUTH=off）> `anon`，**绝不用 token**；`scopeId` = `job:<id>`（整页/弹框共用）、`new:page`、`new:dialog`、`copy:<srcId>:dialog`。用户/任务/新建/复制互相隔离；测试 A/B 用户切换不互相恢复。
- **白名单序列化**：显式只取 JobDraft 13 字段、表 16 字段、Column/ExtraCol 白名单；记录顶层固定 12 键。未知/`password`/`token`/`secret`/`authorization`/`inject_unknown` 等不写入、恢复时忽略并提示；不保存 Job 整体、连接主机/端口/用户/密码/Header/请求体。单测 + 篡改 IDB 记录 E2E 证明：注入字段与值在重写后消失。
- **生命周期**：编辑时 500ms 防抖写；首屏服务端加载完成（`hydrating=false`）后才读取/比较；有草稿 → `available` 恢复条（恢复/放弃），不自动覆盖；服务端版本 ≠ 草稿基线 → `conflict` 冲突条（恢复本地草稿仅填入表单 / 载入服务端版本 / 放弃草稿），恢复不自动 PUT 服务端；恢复后 baseline = 当前服务端，`bodyDirty/depsDirty` 准确；完整保存成功 → 删除草稿；主体保存成功+依赖 PUT 失败 → 草稿 rebase 到返回 Job 基线（修掉 PUT 重建 job_table id 导致 bodyDirty 假阳性），`saveState=deps-pending`、只保留未保存依赖，刷新恢复后 bodyDirty=0/depsDirty=1 并独立重试依赖；保存失败保留草稿；用户明确放弃/载入服务端才清理；TTL 默认 7 天，`window.__D2X_DRAFT_TTL_MS__` > `localStorage['d2x.draftTtlMs']` 可配；过期/坏 JSON/未来 schema 安全丢弃，v0→v1 白名单迁移；IndexedDB 不可用 → `unavailable` 非阻断告警，编辑/保存正常、beforeunload 仍在。
- **稳定 data-***：根 `data-draft-state=loading|none|available|conflict|restored|unavailable|saved`、`data-draft-key`、`data-draft-version`、`data-draft-schema-version`、`data-draft-persisted`、`data-draft-saved-at`、`data-draft-save-state`；恢复条 `[data-draft-recovery]`（冲突加 `data-draft-conflict`）；按钮 `[data-draft-action="restore|discard|load-server|dismiss"]`；告警 `[data-draft-warning]`；旧 `data-dirty/body-dirty/deps-dirty/deps-state/data-saving/...` 全部保留。

### 2.3 P0 实测矩阵（`frontend-draft-recovery-remediation-final.json`）

**16/16 PASS，0 FAIL，exit 0**；`beforeunloadCount=15/15` 预期；`nativeDialogs=[]`、`pageErrors=[]`、`leftoverIds=[]`；`source_stable=true`、`worktree_clean=true`、`git_head=514ad58…`。

| 用例 | 实测摘要 |
|---|---|
| PAGE-UNLOAD-01 | 真实 `page.reload()` 触发 beforeunload 1 次；取消后 URL/输入/dirty 保留 |
| DIALOG-UNLOAD-01 | 弹框改任务名后真实 reload 触发 beforeunload；确认离开→重开弹框→available→restore 原值，dirty=1 |
| DIALOG-UNLOAD-02 | 弹框未修改 reload 不触发（无 beforeunload、无恢复条） |
| DRAFT-01 | 主体字段自动保存→刷新→available（不自动覆盖）→restore 恢复原值，dirty=1、bodyDirty=1、depsDirty=0 |
| DRAFT-02 | 仅依赖改动→`deps-pending`→刷新恢复后 depsDirty=1/bodyDirty=0；服务端依赖未自动改写；放弃还原并删除 |
| DRAFT-03 | 放弃草稿→还原服务端值、dirty=0、IDB 删除；重开 state=none 无恢复条 |
| DRAFT-04 | 完整保存成功→IDB 删除、0 次 beforeunload、PUT 主体 1 次；重开 state=none |
| DRAFT-05 | 主体 PUT 成功+依赖 PUT 500→草稿 rebase 新 job、`deps-pending`、仅依赖 A；刷新恢复后 bodyDirty=0/depsDirty=1；只重试依赖 1 次成功、主体 PUT 0 次→dirty=0/state=saved/草稿清理 |
| DRAFT-06 | 服务端新版本→冲突提示；load-server 保留服务端新值并删草稿；restore 仅填表单（dirty=1）服务端仍新值（未静默覆盖）；放弃还原 clean |
| DRAFT-07 | `indexedDB.open` 抛错→state=unavailable + 非阻断告警；仍可编辑保存（服务端 PUT 生效）；beforeunload 仍触发；刷新无草稿 |
| DRAFT-08 | 用户 A key `...::user%3A9101::job:425`；切 B 后 state=none、无恢复条、显示服务端原值（A 草稿仍在 A key）；切回 A 仍 available；放弃后删除 |
| DRAFT-09 | 正常记录仅含 12 白名单键、无敏感字段名；篡改 record+body 后恢复忽略未知/敏感字段并提示，合法名称恢复；重写后注入值消失 |
| DRAFT-10 | v0 自动迁移并写回 v1→available→放弃删除；非法 JSON/过期/未来 schema 均 state=none、无恢复条、记录丢弃、无崩溃 |
| DRAFT-NEW-01 / NEW-02 / COPY-01 | 整页新建 `new:page`、弹框新建 `new:dialog`、复制 `copy:<srcId>:dialog` 均可刷新恢复；放弃还原空白/副本默认名并删除草稿，弹框 clean 关闭 |

单测：`jobDraft.test.ts`、`jobDraftRepository.test.ts`、`jobDraftBanner.test.ts` 共 **35/35 PASS**（白名单、TTL、v0 迁移、坏 JSON、哈希冲突、saveState、key 隔离、组件事件、IDB 失败语义）。

**未验证/边界：** 真实有头浏览器 beforeunload 文案未人工核对（headless message 为空）；真实 QuotaExceededError 只做单测模拟；弹框冲突基线来自列表 `props.job`（若列表长时间未刷新，需列表刷新后识别冲突，DRAFT-06 整页路径已测）；新建任务「主体已创建但依赖 PUT 失败」的 `new:*→job:<id>` 迁移已单测但未单独 E2E（DRAFT-05 用编辑任务覆盖）。

---

## 3. P1：运行时性能监控与性能验证

### 3.1 实现（`perf-core.ts` / `perf-marks.ts` / `perf-runtime.ts` / `jankwatch.ts` / `main.ts`）

- **全局单例**：`installJankWatch()` 保持公共入口；`installPerfRouter(router)`；多次安装不重复 observer/fetch wrapper/timer；`uninstallPerf()` 可清理。
- **配置/开关**：默认 `enabled:true, sampleRate:0.25, detail:true, reportIntervalMs:10000, longTaskThresholdMs:50, frameGapThresholdMs:50, severeGapMs:600`；`?perf=1` 强制 100%+detail，`?perf=0` 关闭，`?nojank=1`/裸 `?nojank` 永远关闭（零 observer/零 fetch 包装/零 timer/零请求）；localStorage `d2x.perf/d2x.perf.sample/d2x.perf.detail`；`?perf-sample/perf-detail/perf-interval`。
- **Long Tasks**：`PerformanceObserver('longtask', buffered)`，阈值 **50ms**（旧 600 不再作为唯一下限）；`count/max/total/over50/byRoute` + 采样明细；不支持 → `available=false,count:null`（不伪造 0）。
- **LoAF**：`supportedEntryTypes` 检测 `long-animation-frame`；记录 duration/renderStart/styleAndLayoutStart/blockingDuration/scripts 摘要（sourceURL 仅 pathname）；不支持降级。
- **INP**：`web-vitals@6.2.3` 的 `onINP`（`web-vitals/attribution`，reportAllChanges=true）→ value/rating/inputDelay/processingDuration/presentationDelay；不存交互选择器/entry；无交互 → no-interaction/value null。
- **关键操作 Marks/Measures**：全局 fetch wrapper（安全标签：method+归一化 endpoint；**不读 body/headers，query 仅键名**）+ router `afterEach` + 手动 `markAction/measureAction/startAction/endAction`；实测 measure 名称：`d2x:jobs:list-load`、`d2x:job:open`、`d2x:jobs:save`、`d2x:tables:search`、`d2x:columns:load`、`d2x:runs:query`、`d2x:schemas:load`、`d2x:route:change`、`d2x:api:request`；真实写入 `performance.mark/measure`。
- **资源/内存**：resource timings 聚合 + initiator/kind/最慢 5；`performance.memory`（Chromium）→ used/total/limit；不支持为 null/available=false；20/20 场景 available，used 5.55–12.49MB。
- **上报**：复用 `/api/diag/jank`，`perf-summary` 批量（默认 10s/场景，或 pagehide/visibilitychange/手动 flush）+ legacy `frame-gap`/`timer-late`(>600ms)/`fullscreen` 保留兼容；不逐长任务 POST；实测 diag summary_posts 27 + legacy 18，**non_200=0**；payload 带 session_id/seq/window/reason/route/sample/增量指标/measures；不含表单输入/SQL/凭证/请求体。隐私白名单重建、敏感 key 丢弃；单测覆盖。
- **公共 API** `window.__d2xPerf`（freeze）：`{version, enabled, config(), snapshot(), flush(reason?), markAction, measureAction, startAction, endAction, mark, measure, start, end}`；`snapshot()` 含 schema/enabled/supported/config/sampling/route/longTasks/loaf/frameGaps/inp/resources/memory/marks/measures/reporting/counters。
- **兼容**：旧 `jankwatch` 的 rAF/timer 探针与 `frameGaps` 保留（新阈值 50ms + severe 600ms），旧字段 `kind/gap_ms/hidden_ms/focus/route/vis/fullscreen/viewport/dpr/nodes/at` 保留（legacy schema/probe）。

### 3.2 性能脚本与结果（`frontend-performance-remediation-final.json`）

- `scripts/frontend_performance.mjs`：20 场景 = 5 场景（jobs-list 2000 条 mock / tables-search 2500 表 mock / target-switch 999 连接 / edit-save 真实 QA 临时任务 / runs 真实 QA 数据）×2 视口（1440×900、390×844）×2 模式（`sw`、`gpu` 请求参数）。
- **exit 0；20/20 PASS，0 failures，57 warnings**（INP>200/500、长任务/LoAF 诊断均 warning，不因单次噪声 hard fail）；**无调高阈值**（标准 200/500 仅 warning；实验室回归上限 2500ms 保持）。clean 重跑 `goto_retries=0`。
- **INP**（web-vitals onINP，20/20 有值）：median **36ms**、max **1000ms**、avg 220ms；>200ms 8 个、>500ms 3 个；ratings good 12 / needs-improvement 5 / poor 3；组件中位 inputDelay ~1.05ms、processing 4.45ms、presentation 71.1ms。标准只作 warning；`gpu/1440/runs` 等 poor 见 JSON；不把单次值当真实 P75。
- **长任务**：20/20 有 ≥50ms；total 92，max **12747ms**。**LoAF**：20/20 有数据；total 261，max **13435.3ms**，blockingMax **13093ms**。仅诊断/基线（headless 软件渲染 + 2000 条 mock 列表 + 并发/无 GPU，**不是生产性能结论**）。
- **资源**：17–32 条/场景，max transfer 1,976,558B；**内存** 20/20 available，used 5.55–12.49MB。
- **操作耗时（median/max）**：jobs:list-load 626.2/2780.6ms（19）; job:open 174.6/871.7ms（12）; job:save 92.65/241.2ms（4/4 ok）; tables:search 13.95/878.8ms（76）; columns:load 21.1/30.6ms（4）; runs:query 474.3/13145.3ms（26）; schemas:load 5.1/216.1ms（12）; route:change 37.75/538.7ms（28）; api:request 55.9/13145.4ms（74/74 ok）。
- **GPU 诚实结论**：`sw` WebGL renderer = SwiftShader；`gpu`（尝试 `--enable-gpu --use-angle=d3d11 --ignore-gpu-blocklist`）= ANGLE Microsoft Basic Render Driver (WARP) — 两者均 `rendering=software`、`gpu_verified=false`；`navigator.gpu` 不存在、headless chrome://gpu 不可读。**未取得真实硬件 GPU 验证**；`--disable-gpu` 结果不代表真实 GPU 动画。
- 初始预跑曾因并行负载/瞬时导航出现 19/20（gpu/1440/runs INP 2616ms > 2500），空闲后重跑该场景并合并（未调阈值）；最终 clean 全量重跑已 20/20（上述数字）。**该实验室数据不是真实用户 P75、不是 FPS、也不代表真实 Doris 延迟**（2500 表/999 连接/2000 jobs 为 mock；edit-save 为真实 QA 临时任务；runs 为真实 QA 数据）。

---

## 4. 组件拆分与可维护性

### 4.1 已完成

| 文件 | 行数变化 | 抽出的模块/职责 | 单测 |
|---|---:|---|---|
| `TargetTablePicker.vue` | 1105 → **583** | `TargetTableField.vue`(178)、`TargetTableHints.vue`(95)、`TargetTableOptions.vue`(304)、`useTargetTableSearch.ts`(265)、`useTargetTableExact.ts`(137)、`targetTableKeyboard.ts`(62)；`lib/targetTableApi.ts`(130)、`targetTableList.ts`(143)、`targetTableHints.ts`(109) | **86** tests（7 files；含组件挂载） |
| `Jobs.vue` | 1870 → 1735 | `views/useJobsListModel.ts`(228) + `lib/jobsList.ts` 新增 `pageList`/`PageToken`；列表筛选/排序/分页/URL query 状态 | 17 tests |
| `DataApi.vue` | 3148 → 3067 | `lib/dataApiModel.ts`(193)：名称/SQL/数值校验、额外参数合并、payload 构建（10 字段）、curl/query/body 示例、key 限额解析；移除 `create(body as any)` | 16 tests |
| `DataHealthContractEditor.vue` | 1887 → 1794 | `lib/dataHealthContract.ts`(186)：表单映射、连接匹配/级联回退、校验（错误顺序/焦点）、payload 构建（13 字段/trim/秒换算/清空规则） | 22 tests |
| `JobForm.vue` | 2664 → 2724（净增 60，因 P0 新功能） | 抽出 `jobDraft.ts`(655)、`useJobDraftRecovery.ts`(582)、`jobDraftRepository.ts` + `JobDraftBanner.vue`（草稿生命周期/序列化/仓库/UI）；保留薄集成 | 35 tests |

### 4.2 未拆分部分（有依据的后续计划）

- **JobForm**：`useJobDependencies`（加载/超时/序号/重试/依赖保存）、`useJobValidation`、`useJobSave`（冻结 payload/锁/分段保存）、`useJobLeaveGuard` 仍主要内联在 2724 行组件中；本轮仅抽出风险最高且新增的草稿模块，避免在无组件级测试保护下搬动既有 P1 状态机。建议下一步先补 JobForm 组件测试（mock API）再拆这 4 个 composable。
- **TargetTablePicker**：所有状态/精确检查/键盘/列表已拆并有测试；仅剩薄组件 583 行。后续可进一步把 modalStack/focus 逻辑抽为独立 hook（非必要）。
- **DataApi**：`loadIntoForm`（saved params/localStorage colMeta）、tabs 按需加载、`fillUsage`、draft/dirty/确认弹层、DDL 列弹层、异步竞态/焦点仍未拆；需先补组件级测试。
- **DataHealthContractEditor**：三级异步级联（`*Seq` 竞态序号/280ms debounce）、combobox 键盘焦点、清空表状态保留原实现；风险最高，本轮未动。
- **Jobs**：运行/启停/删除/DDL/对账/归组/弹层仍在组件；下一步可拆 `JobsRowActions`/`JobsBulkToolbar` 等子组件。

### 4.3 验收

- 原有行为测试全部通过（behavior 72/72；job-safety 19/19；TARGET 19 项相关在选择器/attrs 原样保留）；`vue-tsc` 0 error；新代码无 `any`/`@ts-ignore`；ESLint 新文件 0 error/0 warning。
- 没有为了通过改变 API 字段、默认值、权限或用户配置语义；没有删除功能/入口。

---

## 5. 列表分页（契约 / 前端兼容 / 后端待办；开放项）

**结论：服务端分页尚未实现，仍是开放问题。** 本轮交付完整可实施契约、前端兼容纯模块和测试；未改 `crates/`、未改现有 UI 数据加载方式，不声称已解决。

- 现状核查（带行号）：`jobs.rs:190-200` 先 `SELECT id ... ORDER BY id DESC` 再 N+1 `load_job`（1+2N 查询），无 query 参数；`JobOut` 无 `updated_at`（DB 有）；`runs.rs` `/api/runs/all` 只有 `from/to/kind/limit/since/latest`，`limit` 默认200 clamp1..1000，`kind=all` 仅 table+view 不含 chain；view 失败仅 warn 后留空；按 `started_at` 文本排序截断；`/api/runs` 仅 `limit`，`limit` 负数可绕过 500 上限（SQLite 负 LIMIT=不限）；AUTH=on 时 Editor 才能访问，**无按用户行隔离**（`run.owner` 是执行器租约不是用户）。
- 契约：[DATA2X_API_PAGINATION_CONTRACT.md](<E:/SW Upload/DATA2X Project/data2x/docs/audit/DATA2X_API_PAGINATION_CONTRACT.md>)（70KB）：双模式（新调用显式 `pagination=cursor`；旧无参数原样返回旧数组/旧对象，至少兼容 2 个周期）；`limit` 默认50/最大200 strict 400；`{items,next_cursor,has_more,total}`（total 可 null；has_more 与 cursor 一致）；opaque cursor `base64url({v:1,endpoint,sort,order,fp,key})`，绑定筛选/排序/日期指纹，条件变化 400 `cursor_filter_mismatch`、坏 cursor 400 `invalid_cursor`；稳定复合排序（Jobs `updated_at`/`id` 等白名单；runs/all 跨源合并）；日期语义使用服务器本地自然日闭区间 / table/chain 半开 `[from,to+1天)`，不做 UTC 错误换算；`status/keyword` 下推语义；Doris 源不可用 fail-closed 503（新路径）；权限 SQL 层同一 WHERE；测试矩阵与验收。
- 后端清单：[DATA2X_API_PAGINATION_BACKEND_TODO.md](<E:/SW Upload/DATA2X Project/data2x/docs/audit/DATA2X_API_PAGINATION_BACKEND_TODO.md>)（30KB）：索引/迁移 v3、Jobs `updated_at` 暴露、批量装载表、Runs 负 limit 修复、跨源 keyset、`total` 策略、旧调用兼容、测试覆盖（第一页/最后页/同时间戳/空结果/边界日期/非法 cursor/条件变化/旧请求晚返回/>1000/服务端错误/权限隔离/用户隔离）。
- 前端兼容：[listPagination.ts](<E:/SW Upload/DATA2X Project/data2x/web/src/lib/listPagination.ts>)（纯 TS、无 Vue/网络）：limit 白名单/夹取、`buildJobsQuery/buildRunsAllQuery/buildRunsQuery`、cursor encode/decode/指纹绑定、`parseEnvelopeOrLegacy`、`mergePage` 去重、`nextPageRequest`、`PageRequestGuard` 序号保护；**29 单测通过**。本轮未切换 Jobs/Runs UI；切换/回滚步骤已写进契约 §4（Runs 可先切；Jobs 需先解决总任务分组）。
- 开放/待产品确认：Jobs 总任务分组兼容、`name` 是否必须拼音排序、默认页大小/排序变化（id desc/8–24 → updated_at desc/50）、新 `kind=all` 是否含 chain、`since/latest` 的 cursor 版本、用户隔离归属模型。

---

## 6. 自动化审计与 allowlist（本轮真实结果）

### 6.1 审计最终（`frontend-audit-remediation-final.json`，clean @514ad58）

- **exit 0；735/735 assertions；0 failures；76 warnings**；5 视口；70 route checks；8 auth steps；75 截图。
- HTTP：**requests 1059 / responses 1040**（ok 950、4xx 80、5xx 10）；**allowlisted 90、failed_responses 0**；`requestfailed_total 20`（failed 0 / canceled 20）；`console_errors_total 90`（expected_allowlisted 90、unexpected 0）；page_errors 0；mocked_responses 0。
- 白名单命中：`auth-off-me-401` 75（AUTH=off `GET /api/auth/me` 401 空 query）；`qa-doris-mv-list` 5（`GET /api/mv?db=SAPDATA`→500）；`qa-doris-mv-base` 5（`GET /api/mv/base`→500）；auth 流程 unauth 5（me×2、错口令登录×1、overview×2；diag 本次 0）。**无其它 allowlist 命中**；5xx 仅这 10 个 QA Doris 不可达错误，仅在 `--qa-allow-unreachable-doris` 下按 method/path/query/status/body 精确放行。
- auth 8 步全过（无默认口令提示、错口令、登录回到 next、刷新保持、退出、未登录拦截）；临时 auth 服务已停、目录已删；无口令写入 JSON（argv `--pass=***`）。
- 裁切：`hardClip=0`、`ellipsisNoFullValue=0`、`boxOverflow=0`、`hScrollOther=0`、`decorativeOverflow=0`、`tableHScroll=7`（合法）、`ellipsisWithFullValue=10`（5 条 warning，Runs 行内 title）、`textClip=10`。
- 76 warnings = 70 `<12px` 微标签 + 5 ellipsis 记录 + **1 条 auth 阶段 `POST /api/diag/jank` `net::ERR_ABORTED`**（按取消记录、不计失败；本轮新增的性能批量上报在页面切换/关闭时被取消；`requestfailed_failed=0`）。`canceled=20` 同理（性能/诊断 beacon + 导航取消），不是未解释网络错误。
- `source_stable=true`、`served_stable=true`、`served_matches_local` 全部 true（index+42 assets 逐文件；served index `68a68f44ea1a10ce1769af43a2f31cd35ff89e8f0e4e04d81408e4d082b5cdfc`）；`worktree_clean=true`。

### 6.2 自检与行为/专项

| 套件 | 结果 | 关键 |
|---|---|---|
| `frontend_audit_selftest` | **17/17 场景，66/66 检查，exit 0** | 普通 500 fail、仅 auth/me 401 可过、其它 401 fail、404、真实 requestfailed、显式 abort 不误报、console 独立、QA flag-off 500 全 fail、expected_hits、pageerror、裁切 11 检查、干净页 exit0 |
| `frontend_behavior` | **72/72，exit 0** | legacy 69/69（原 56 + DRAWER 13）+ AUDIT 3/3；HTTP responses 390（4xx18、5xx4、allowlisted22、mocked43、failed0、canceled8、console unexpected0、page_errors0）；1 warning（qa-doris-mv-list 未命中，规则未启用访问） |
| `frontend_job_safety` | **19/19，exit 0** | JOB-SAFE/TARGET + BACK-BTN/DIALOG-01；`leftoverIds=[]`、`worktree_clean=true` |
| `frontend_draft_recovery` | **16/16，exit 0** | `beforeunload 15/15`、`leftoverIds=[]`、`pageErrors=[]`、`nativeDialogs=[]` |
| `frontend_review_checks` | **80/80，exit 0** | P2-02 select 三态/材质/高度 + P3-01 标题查重（14 路由×2） |
| `frontend_visual_metrics` | **70/70，exit 0** | 0 contrast / 0 touch(≤1024) / h1 0 missing·dup / 0 align / 0 overflow |
| `frontend_visual_metrics_selftest` | **5/5 场景，21/21 检查，exit 0** | pass exit0；contrast/touch/overflow 各 exit1；route-count/h1/align |
| `frontend_capture` | **18/18，exit 0** | 9 类弹层×2 视口；cleanup 0、page_errors 0；console 54（仅截图脚本不设 HTTP 门禁，实际门禁由 audit/behavior 覆盖） |
| `frontend_performance` | **20/20，exit 0** | 57 warnings；见 §3.2 |

---

## 7. 测试命令、退出码与统计（本轮 clean @514ad58）

| 命令（工作目录） | 退出码 | 结果 |
|---|---:|---|
| `cd web && npm ci --no-audit --no-fund` | 0 | 锁文件重装（含 pinned playwright 1.66.0、vitest、web-vitals 等） |
| `cd web && npm run check`（`vue-tsc --noEmit && eslint .`） | 0 | typecheck 0 errors；lint **0 errors / 147 warnings** |
| `cd web && npm test`（`vitest run`） | 0 | **18 files / 274 tests passed**（35 draft + 86 picker + 69 perf + 55 large-split + 29 pagination） |
| `cd web && npm run build` | 0 | Vite 生产构建；最终 dist 42 assets；index 195.04KB/gzip 70.67KB、JobForm 135.66KB/gzip 44.08KB、DataApi 67.22KB/gzip 21.43KB；served 与 local 逐文件哈希一致 |
| `node scripts/frontend_audit_selftest.mjs --json=docs/audit/frontend-audit-selftest-remediation-final.json` | 0 | 17/17、66/66 |
| `node scripts/frontend_audit.mjs --base=...18877 --auth-base=...18888 --user=admin --pass=*** --qa-allow-unreachable-doris --out=docs/audit/frontend-screenshots-remediation-final --json=docs/audit/frontend-audit-remediation-final.json` | 0 | 735/735、76 warnings、75 截图 |
| `node scripts/frontend_behavior.mjs --base=...18877 --qa-allow-unreachable-doris=1 --json=...behavior-remediation-final.json` | 0 | 72/72 |
| `node scripts/frontend_job_safety.mjs --base=...18877 --json=...job-safety-remediation-final.json` | 0 | 19/19 |
| `node scripts/frontend_draft_recovery.mjs --base=...18877 --json=...draft-recovery-remediation-final.json` | 0 | 16/16 |
| `node scripts/frontend_capture.mjs --base=...18877 --out=docs/audit/frontend-screenshots-remediation-final/overlays --json=...capture-remediation-final.json` | 0 | 18/18 |
| `node scripts/frontend_review_checks.mjs --base=...18877 --json=...review-remediation-final.json --shots=docs/audit/frontend-review-screenshots-remediation-final` | 0 | 80/80 |
| `node scripts/frontend_visual_metrics_selftest.mjs --json=...visual-metrics-selftest-remediation-final.json` | 0 | 5/5、21/21 |
| `node scripts/frontend_visual_metrics.mjs --base=...18877 --json=...visual-metrics-remediation-final.json` | 0 | 70/70、0 failures |
| `node scripts/frontend_performance.mjs --base=...18877 --json=...performance-remediation-final.json` | 0 | 20/20、57 warnings |

完整日志在 `data/_testtmp/round2-*.log`、`data/_testtmp/final-*.log`（未入库）。所有上述 `*-remediation-final.json` 均有 `git_head=514ad58…`、`worktree_clean=true`、`source_stable=true`、`git_diff_binary_sha256=e3b0c442…`、`source_fingerprint_sha256=b01b7285…`；证据之间使用同一源码指纹。

---

## 8. API / 环境 / 未完成事项（风险分类）

### 8.1 已修复并验证

- P0 beforeunload（page+dialog，dirty/busy）；IndexedDB 草稿恢复/冲突/TTL/白名单/IDB 失败/部分保存；P2-01 visual metrics 门禁；P2-02 Jobs select；P3-01 标题去重；TargetTablePicker/Jobs/DataApi/DataHealth 抽取；性能监控实现与实验室场景；`npm ci/check/test/build` 全过；所有浏览器回归/审计/自检在 clean 514ad58 通过。

### 8.2 已实现但仅部分环境验证

- 运行时性能：Long Tasks/LoAF/INP/资源/内存/标记均有真实数据，但为 headless Edge + 软件渲染（sw=SwiftShader、gpu 请求仍 WARP），**无真实硬件 GPU**；实验室数据不是真实用户 P75/FPS；长任务/LoAF 高值受 2000 条 mock 与并发负载影响，仅诊断；
- beforeunload：headless dialog 的 `message` 为空；真实有头浏览器提示文案未人工核对；
- IDB 配额满：E2E 验证 open 失败（不可用），QuotaExceeded 仅单测模拟；
- 目标表/运行记录：真实 QA + mock（2500 表/999 连接/2000 tasks mock；真实 seed 数据 123 任务）。

### 8.3 已实现但尚未真实环境验证

- 真实 HANA/Doris 对象/目标表/Doris 视图（当前 QA HANA 空密码、Doris SSL 拒绝 → mock；`/api/mv` 与 `/api/mv/base` 500 为真实 QA 响应）；
- 真实屏幕阅读器（NVDA/VoiceOver）、真实中文 IME、实体触屏/软键盘、Safari/Firefox、深色主题（产品无深色主题，未造半成品）；
- 人工主观视觉审查：模型不支持图像输入，无法逐张看图；已提供 93 张截图 + DOM/几何/对比度/裁切/触控量测，未伪称人工看图；
- 真实 GPU 动画。

### 8.4 需要后端/运维配合

- 列表服务端分页（契约+TODO+兼容模块已交付；后端三端点 cursor 模式未实现；`run` 无用户归属模型、`run.owner` 不能当用户；`/api/runs?limit=-1` 修复；`updated_at` 暴露；索引迁移）；
- CI workflow 需有 `workflow` scope 凭据才能进 `main`；QA E2E job 需配置 Environment `qa` 与 `vars.DATA2X_QA_BASE_URL`（普通 PR 不依赖 QA/HANA/Doris）；
- 若需真实 HANA/Doris/GPU/读屏/IME 集成，需相应环境/设备与凭据（GitHub Secrets/Environment，绝不入库）。

### 8.5 因权限/环境阻塞未完成

- **GitHub Actions 未生效**（token 无 workflow scope；本地 branch `ci-workflow-pending` 9af45a2 已含 workflow；模块副本在 docs/audit）。
- 真实 HANA/Doris 未测（QA 连接不可用）。
- 真实 GPU / 屏幕阅读器 / IME / 实体触屏未测（本机/无头环境限制）。
- 人工看图（模型无图像输入）。

---

## 9. 风险与剩余技术债

1. **历史 `any` 147 条 warnings**：未清零，不阻断；新代码无新增 any，未用 disable/ignore。
2. **JobForm 仍 2724 行**：草稿模块抽出后主体仍大；下一步按 §4.2 计划拆分。
3. **列表服务端分页**：开放项；当前 Jobs/Runs 仍全量/按天有限加载（`/api/runs/all` 单日单类 >1000 不可达），契约/TODO/兼容模块已交付但未实现；不得在验收中写已实现。
4. **CI**：未进 main；workflow 未在 GitHub 实际运行；其命令基于当前真实 scripts（`npm ci/check/test/build`、两个 fixture selftest、手动 QA job），本地已分别执行对应脚本；YAML 未经 Actions runner 验证（本地只有 YAML 文本/命令对应关系）。
5. **性能**：实验室单次、软件渲染；INP >200ms 8 个/>500ms 3 个 warning；长任务/LoAF 高值；不能据此宣称生产性能达标；建议真实环境基线采样后再定回归阈值。
6. **浏览器/设备**：仅 Edge/Chromium headless；未做 Safari/Firefox、真实触屏/IME/读屏。
7. **目标表 picker**：每卡片独立请求（无跨卡片缓存）；真实 Doris 删除/权限场景未验证；Home/End 为新增键盘行为（已单测）。
8. **弹框列表冲突**：弹框基线来自传入 `props.job`，列表长时间未刷新时可能延迟识别外部更新；整页冲突已 E2E。
9. **警告噪声**：audit 76 warnings 来自 70 个 11px 微标签、5 个 ellipsis（均有完整值）、1 个 auth 阶段 diag beacon 取消；无正文/表头 <12px；新增性能 summary 请求在导航时会被取消（`canceled` 20，非失败）。
10. 没有做：部署、生产数据库改动、后端业务语义/权限模型改动、React/Pinia/UI 框架迁移、删除入口/降级校验。

---

## 10. 源码基线与 Git 状态

- 起始：`main` clean @ `e4cf1138…`；`git fetch` 后工作区无用户未提交更改（本轮开始时 clean）。
- 本轮代码提交：**`514ad58ebfd3188b6503a8cf59727faab0da1478`**（62 files changed, +20046/-3164；包括 `web/package-lock.json` 新依赖、删除 `web/pnpm-lock.yaml`、全部新模块/脚本/测试、3 份契约/策略文档、`docs/audit/frontend-quality-ci-pending.yml`），已推 `origin/main`。
- 证据运行：clean @ `514ad58`（`worktree_clean=true`、空 diff hash、source fingerprint 一致）；本报告/证据/截图在随后 evidence commit 一并提交（最终 HEAD 见交付消息）；旧证据 `frontend-audit-final.json`/`frontend-behavior-final.json`/`frontend-visual-metrics-final.json`/`frontend-screenshots-final/` 等上一轮文件**保留未覆盖**；本轮统一使用 `*-remediation-final` 命名。
- `ci-workflow-pending`（`9af45a2`）：合并 main + `.github/workflows/frontend-quality.yml`（+ 原 `ci.yml`）；push 被拒（workflow scope），仅本地；未动远程 main 的 workflows。
- QA 清理：`/api/jobs`=123（种子，无 `qa_*`）；`/api/modeling/models`=[]；`/api/datahealth/contracts`=[]；临时 auth 18888 已停止、临时目录删除；18877 QA 审计后保持（未部署）。
- **未改变**：后端 `crates/**`、生产配置/数据库、Dockerfile/docker-compose、远端其他分支。

---

## 11. 完成定义（DoD）核对

| DoD 条目 | 结果 |
|---|---|
| 页面 + 弹窗浏览器离开保护 | ✅ PAGE-UNLOAD-01、DIALOG-UNLOAD-01/02（真实 reload/dialog）；`beforeunload 15/15` |
| 草稿自动保存/恢复、敏感凭证不持久化 | ✅ 16/16 E2E + 35 单测；12 字段白名单；注入敏感字段测试 |
| 版本冲突/部分保存失败/IDB 不可用明确处理 | ✅ DRAFT-05/06/07；冲突三操作；partial deps rebase；非阻断告警 |
| 新增 P0 草稿/刷新测试全部通过 | ✅ 16/16（P0 矩阵全覆盖） |
| 性能监控 Long Tasks/交互性能/安全降级 | ✅ 实现 + 69 单测 + 20 场景；INP 用 web-vitals；不支持项 null；但仅实验室/无真实 GPU |
| visual 与 runtime perf 分开报告 | ✅ 独立 JSON/报告；明确不是 FPS/INP 证据 |
| 大型组件合理拆分 + 行为通过；未拆部分有计划/原因 | ✅ TargetPicker 583 行、Jobs/DataApi/Health/JobForm 抽出模块 + 单测；未拆部分见 §4.2；behavior/job/draft 全过 |
| 任务/运行分页实现或交付契约+后端待办不虚报 | ✅ 契约/待办/兼容模块/29 单测；**明确仍开放，未实现** |
| HTTP/clip/visual 未靠宽泛 allowlist/降断言修绿 | ✅ 原口径保持；selftest 正反向；visual 失败门禁自检；allowlist 明细与 canceled 解释 |
| CI 工作流生效，或文件+权限问题明确交付 | ⚠️ 文件完整、本地 branch + docs 副本；**权限阻塞、未生效**（§6/P2-03） |
| typecheck/lint/build/单元/行为/审计自检通过 | ✅ 见 §7 |
| 真实 HANA/Doris/IME/触屏/读屏/GPU 未验证范围披露 | ✅ §8 |
| 报告和 JSON 与实际源码 SHA/工作区一致 | ✅ clean 514ad58；10 份 JSON `worktree_clean=true`、同一 source_fingerprint；旧证据保留 |

**未完成项（不计为完成）：** GitHub Actions 未进入 main/未运行；列表服务端分页未实现；真实环境/设备验证未完成；人工主观看图未完成；历史 any 147 warnings 未清。

---

## 12. 交付物索引

| 交付物 | 说明 |
|---|---|
| `docs/audit/DATA2X_FRONTEND_REMEDIATION_FINAL_REPORT.md` | 本报告 |
| `docs/audit/frontend-remediation-final.json` | 本轮汇总索引（各证据文件 SHA-256、结果、基线、开放项） |
| `docs/audit/frontend-audit-remediation-final.json` | 主审计 735/735、HTTP/裁切/元数据、75 截图 |
| `docs/audit/frontend-audit-selftest-remediation-final.json` | HTTP/clip fixture 自检 17/17、66/66 |
| `docs/audit/frontend-behavior-remediation-final.json` | 行为 72/72（含原 56 + DRAWER 13 + AUDIT 3） |
| `docs/audit/frontend-job-safety-remediation-final.json` | JOB-SAFE/TARGET 19/19 |
| `docs/audit/frontend-draft-recovery-remediation-final.json` | P0 草稿/刷新 16/16 |
| `docs/audit/frontend-performance-remediation-final.json` | 运行时性能实验室 20/20、57 warnings、阈值与限制 |
| `docs/audit/frontend-visual-metrics-remediation-final.json` | 70 路由视觉/触控/标题/对齐/溢出 0 failures |
| `docs/audit/frontend-visual-metrics-selftest-remediation-final.json` | 视觉门禁自检 5/5、21/21 |
| `docs/audit/frontend-review-remediation-final.json` | 复审 P2-02/P3-01 80/80 |
| `docs/audit/frontend-capture-remediation-final.json` | 18/18 弹层截图捕获 |
| `docs/audit/frontend-visual-review-remediation-final.md` | 逐页视觉/可读性复核（含无图像输入声明） |
| `docs/audit/frontend-screenshots-remediation-final/` | 75 张 = 70 路由×5 + 3 drawer + 2 login；`overlays/` 18 张 |
| `docs/audit/frontend-review-screenshots-remediation-final/` | Jobs 筛选 default/focus/disabled ×2 视口 6 张 |
| `docs/audit/DATA2X_API_PAGINATION_CONTRACT.md` / `DATA2X_API_PAGINATION_BACKEND_TODO.md` | 分页 API 契约与后端待办（开放项） |
| `docs/audit/DATA2X_DEPENDENCY_POLICY.md` | npm 权威锁/新依赖/PW 固定策略 |
| `docs/audit/frontend-quality-ci-pending.yml` | 完整 CI workflow（待 workflow scope 合入） |
| `web/src/lib/listPagination.ts` + tests；`perf-*.ts` + tests；`jobDraft*.ts` + tests；`TargetTable*` 拆分 + tests；`dataApiModel/dataHealthContract` + tests | 代码与单测 |
| `scripts/frontend_draft_recovery.mjs` / `frontend_performance.mjs` / `frontend_review_checks.mjs` / `frontend_visual_metrics_selftest.mjs` | 新回归脚本 |
| `docs/audit/frontend-quality-ci-pending.yml` + 本地 `ci-workflow-pending`（9af45a2） | CI 待合入 |

> 旧轮次证据：`docs/audit/frontend-audit-final.json`、`frontend-behavior-final.json`、`frontend-job-safety-final.json`、`frontend-visual-metrics-final.json`、`frontend-audit-selftest.json`、`frontend-capture-final.json`、`frontend-screenshots-final/`、`frontend-visual-review.md`、`DATA2X_FRONTEND_FINAL_REMEDIATION_REPORT.md` 均保留未改；它们绑定 `e4cf113` 历史状态，不与本轮数字混用。
