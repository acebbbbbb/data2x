# DATA2X 前端视觉/可读性复核（2026-12-16 复审收尾轮）

> 配套证据：`frontend-audit-remediation-final.json`、`frontend-behavior-remediation-final.json`、
> `frontend-visual-metrics-remediation-final.json`、`frontend-review-remediation-final.json`、
> `frontend-performance-remediation-final.json`、`frontend-screenshots-remediation-final/`（93 张）、
> `frontend-review-screenshots-remediation-final/`（6 张）。
> 以上所有 JSON 均在 **clean 工作区、代码提交 `514ad58`** 上运行：`worktree_clean=true`、`source_stable=true`、
> `git_diff_binary_sha256=e3b0c442…`（空 diff）、`source_fingerprint_sha256=b01b7285…`（各 JSON 一致）。

## 0. 复核方式与限制

- Microsoft Edge **159.0.4402.55**（Playwright headless，`--disable-gpu --force-device-scale-factor=1`，
  `zh-CN`，浅色，DPR 1）；视口 `1440×900 / 1280×720 / 1024×768 / 768×1024 / 390×844`；14 路由 ×5 = **70 次页面检查**。
- **当前执行模型不具备图像输入能力**（无法把 PNG 当作图像查看）。因此本轮仍然**没有伪称人工逐张看图**：
  逐页结论全部来自 DOM/计算样式/几何、Range 级裁切、对比度、触控尺寸、对齐、溢出和截图存盘。
  真实视觉主观判断、真实设备观感仍需人工复核。
- 运行时性能（INP/长任务/LoAF/资源/内存）是**独立指标**，见 `frontend-performance-remediation-final.json`；
  本文件的视觉/溢出不充当 FPS、INP 或主线程性能证据。

## 1. 复审报告遗留项关闭

### P2-01 视觉量测门禁（`scripts/frontend_visual_metrics.mjs`）

- 新增 `buildVisualFailures()`：将 `contrastBadTotal`、`touchBadTotal`、`h1Missing`、`h1Duplicate`、`alignMismatch`、`overflow` 以及路由数缺失（`routeChecks != 视口×路由`）转为 `failures[]`；`exit_code = failures.length ? 1 : 0`，并 `process.exitCode = report.exit_code`；JSON 写入 `failures`、`route_checks`、`route_checks_expected`。
- `overflow` 同时检测 `document.scrollWidth` **和 `main.view.scrollWidth > clientWidth`**（后者是上一轮 4 页横滚问题，文档级检测看不到）。
- 新的 `scripts/frontend_visual_metrics_selftest.mjs` 用真实本地 HTTP fixture + 子进程 CLI 验证：全通过 exit 0；注入对比度 / 触控 / 溢出异常分别 exit 1 且 failures 含 `CONTRAST` / `TOUCH` / `OVERFLOW`；纯函数测 `ROUTE-COUNT` 缺页及 `H1-MISSING/H1-DUPLICATE/ALIGN`。
- 实测：`frontend-visual-metrics-selftest-remediation-final.json` → **5/5 场景、21/21 检查、exit 0**；`frontend-visual-metrics-remediation-final.json` → 70/70 路由、**0 failures、exit 0**（`contrastBadTotal=0`、`touchBadTotal=0`、`h1Missing=[]`、`h1Duplicate=[]`、`alignMismatch=[]`、`overflow=[]`）。
- 旧门禁缺陷用 fixture 证明：同样 `--wait-ms` 下，若脚本仍无条件成功，自检的 3 个异常场景会失败——现在不会。

### P2-02 Jobs 筛选控件统一（`Jobs.vue`）

- 4 个筛选 select：`class="inp ff-inp"` → **`class="select ff-inp"`**；`.ff-inp` 只留 `width/min-width/text-overflow`，去掉覆盖全局的高度/字号/原生外观。
- 同一轮按同一原则额外清理：`select.inp.size-sel` → `select.size-sel`（继承全局 `.select` 34px/≤1024 40px、11px 圆角、胶囊圆角保留）；`input.inp`（新建分组名称）→ `input.input`，`.fld .inp` → `.fld .input`；Jobs 内已无 `class="inp"` 控件或 `.inp` 局部规则。
- `frontend-review-remediation-final.json`（`scripts/frontend_review_checks.mjs`）：以 `/jobs/new` 的全局 `.select` 为参照，逐控件比较 **default / focus / disabled 三态 12 个计算属性**（背景、边框、圆角、高度、字号、字体、padding、box-shadow、颜色、opacity、cursor）。**1440 与 390 共 80/80 检查通过**：四态样式逐项相等，390 控件高度 40px；`Jobs` 无 pageerror。
- 截图：`frontend-review-screenshots-remediation-final/review-jobs-filter-{1440x900,390x844}-{default,focus,disabled}.png`（6 张）。

### P3-01 顶栏标题与页内标题重复

- 保留顶栏 `h1`（页面标题，17px）与全部介绍/快捷操作，把页内同名标题改为功能性标题：
  - Jobs：`任务编排与调度`（`h2.hero-title`；保留 `jobs-title` id / `aria-labelledby` / `.hero-stats`）
  - DataHealth：`巡检总览与数据契约`（`h2.dh-title`）
  - Catalog：`表资产与治理`（`h2.page-title`）
  - Mv：`Doris 物化视图作业`（`h2.page-title`）
  - DataApi：`card-title`「数据接口」→「已发布接口」（复审检查发现它在 14 路由内也重复）
- `frontend-review-remediation-final.json`：14 路由 ×2 视口逐页比较顶栏 h1 文本与页面内可见 `h1/h2/h3`，**无同名重复**；上述 5 页保留功能性页内标题。`frontend-audit`/`visual-metrics` 仍每页恰好 **1 个 h1**（70/70）。

### P3-02 历史 `any` warnings

- `npm run lint`：**0 errors / 147 warnings**（上轮 148）；新代码 **0 新增 `any`**（ESLint 新文件/新模块无 `no-explicit-any` warning；`grep`/eslint 复核），本轮唯一变化不是批量清旧债。历史 `any` 仍列为技术债（见报告 §9/§11），未用 `eslint-disable`/`@ts-ignore`。

### P2-03 CI 工作流（权限阻塞）

- 完整可安装 workflow：`docs/audit/frontend-quality-ci-pending.yml`（并在本地分支 `ci-workflow-pending` 中落为 `.github/workflows/frontend-quality.yml`）。详见最终报告 §7。
- 当前 token scopes 仍为 `gist, read:org, repo`（无 `workflow`）；推送含 workflow 的提交被 GitHub 拒绝。**未声称 CI 已生效**；请用有 workflow 权限的凭据合入。

## 2. 70 路由视觉指标（`frontend-visual-metrics-remediation-final.json`）

| 指标 | 结果 |
|---|---|
| 路由 × 视口 | **70/70**，exit 0，failures=[] |
| WCAG 对比度失败（正常 4.5 / 大号 3） | **0**（按计算色 + 祖先背景合成；渐变首色近似） |
| 触控尺寸（≤1024：1024/768/390） | **0** 不达标；桌面 1440/1280 紧凑控件 174 个（28–30px，informational，不计失败） |
| h1 数量 | 每页恰好 1 个；missing=0、duplicate=0 |
| 内容左边缘对齐 | 70/70 `alignMismatch=[]` |
| 页面级 / main.view 横向溢出 | **0**（含新增 `.view` 横向检测） |

## 3. 裁切与布局审计（`frontend-audit-remediation-final.json`）

- 5 视口 ×14 路由 + 8 auth 步骤：**735/735 断言，0 failures，76 warnings**；75 张截图（70 路由 + 3 drawer-open + 2 login）；overlays 18 张由 capture 输出到 `frontend-screenshots-remediation-final/overlays/`。
- 裁切（5 视口合计）：`hardClip=0`、`ellipsisNoFullValue=0`、`boxOverflow=0`、`hScrollOther=0`、`decorativeOverflow=0`、`tableHScroll=7`（合法表格局部横滚）、`ellipsisWithFullValue=10`（5 条记录 warning；Runs `.small.muted.ell` 有 title）。
- warnings 76 = **70** 条 `<12px` 微标签 + **5** 条 `ellipsisWithFullValue` 记录 + **1** 条 auth 阶段 `POST /api/diag/jank` 的 `net::ERR_ABORTED`（记为取消、不计失败；见报告 §6）。
- 页内 4 处旧横滚（390 `/`,`/modeling`,`/notify`,`/settings` 与 768 `/settings`）保持修复：`hScrollOther=0`。

## 4. 截图与人工复核边界

- `frontend-screenshots-remediation-final/`：14 路由×5 视口 70 张 + drawer-open 3 张 + login 2 张 = **75 张**；`overlays/` 18 张（9 类弹层 × 1440/390）。
- `frontend-review-screenshots-remediation-final/`：Jobs 筛选 default/focus/disabled ×1440/390 = **6 张**。
- 旧的 `frontend-screenshots/`、`frontend-screenshots-final/`（上一轮）保留未改。
- **未完成**：主观图像复核、真实 HANA/Doris 视觉、真实触屏/中文 IME/屏幕阅读器、真实 GPU 动画。运行时性能见独立报告；本文件没有把视觉指标当作性能结论。
