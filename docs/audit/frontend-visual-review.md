# DATA2X 前端视觉复核（2026-12-16 最终轮）

> 配套证据：`docs/audit/frontend-audit-final.json`、`docs/audit/frontend-behavior-final.json`、
> `docs/audit/frontend-visual-metrics-final.json`、`docs/audit/frontend-screenshots-final/`。
> 本文件记录**实际执行的量测与页面级复核结论**，不是主观观感描述。

## 0. 复核方式与限制（必须先读）

- 执行浏览器：Microsoft Edge **159.0.4402.55**（Playwright 1.60.0-alpha headless，`--disable-gpu --force-device-scale-factor=1`，`zh-CN`，浅色模式）。
- 视口：`1440×900`、`1280×720`、`1024×768`、`768×1024`、`390×844`；全 14 路由逐页加载，共 **70 次页面检查**。
- **当前执行模型不支持图像输入**：`read_image` 返回 “model does not declare image input”。因此没有伪报“人工逐张看图”；替代做法是：
  1. 逐页执行 DOM/计算样式/几何量测（本文件 §2–§4）；
  2. `frontend_audit.mjs` 对每个路由做裁切分类、布局、材质、溢出、顶栏对齐、HTTP、可访问性断言；
  3. `frontend_visual_metrics.mjs` 逐字计算对比度、触控尺寸、标题层级、内容左边缘对齐、横向溢出；
  4. 全部路由 × 视口截图（75 张）+ 18 张关键弹层截图存盘（`frontend-screenshots-final/`），供人工复核。
- **仍需人工完成的部分**：视觉主观判断（留白节奏、图表观感、色彩偏好、真实设备观感）与真实屏幕阅读器/中文 IME 体验。这些没有用自动化冒充通过。

## 1. 本轮视觉/设计令牌改动

| 类别 | 改动 |
|---|---|
| 重复/失效令牌 | 删除 `--ink-2: var(--ink)` 覆盖（此前把次级正文 #33405a 覆盖成 #0f172a）；`--ink-2` 恢复为真正的次级文字色。补齐/替换 7 个未定义引用：`--dur-fast`、`--ease-out`→`--ease`、`--danger`→`--err-ink`、`--fill-1`→`--sunken`、`--danger-bg`→`--err-bg`、`--bg-soft`→`--sunken`、`--warn-bg`。静态扫描 `var(--*)` 未定义引用 = **0**。 |
| 层级 z-index | 新增 `--z-sticky:2 / --z-topbar:20 / --z-overlay:50 / --z-scrim:55 / --z-rail:60 / --z-menu:70 / --z-confirm:70 / --z-toast:90 / --z-skip:100`，替换 `glass.css`、`App.vue`、`FeedbackHost.vue`、`Modeling.vue`、`Runs.vue` 中原来的魔法数；无 999999 类值。 |
| 颜色与对比度 | `--accent` #2f6bff → **#2458e6**（白底文字/焦点 4.5→5.8）；`.btn-primary` 渐变 `#689cff→#2f6bff`（白字 2.6:1）→ **#2a62f2→#1f4fd8**（白字 5.09–6.63:1；hover #336af6→#2458e6 4.63–5.81:1）；logo 渐变 #12b48a→#2f6bff → #0c7f60→#2458e6；背景径向光斑 alpha 0.42–0.78 → 0.42–0.62，降低装饰层对正文的竞争；新增 `--selected`、`--focus`、`--disabled-ink` 并实际使用。 |
| 禁用状态 | `.btn:disabled` 不再只靠 `opacity:.42`：改实色底 `#eef1f7` + `--disabled-ink #5f6b82` + 禁用光标，保持可读与明确不可用；hover/active 不改变外观。 |
| 字号阶梯 | 7 档：11 / 12 / 14 / 15 / 17 / 21 / 32px。**表头 `th` 从 11px 大写+0.08em → 12px/600/0.01em**；`.stat .k` 去掉 uppercase 放大字距；Jobs `.ff-label` 11→12、`.ddl-code` 11→12；Lineage 节点标签 11.5→12；DataHealth 微计数用 `--fs-xs`；Modeling SQL `kbd` 10px→`--fs-xs`。11px 只保留给胶囊徽标/时间戳/行内 code 等微元信息。 |
| 标题层级 | 统一 `.view h1` / `.page-title` = 22px/680；把 Catalog/DataHealth/Jobs/Mv 页内重复的 `<h1>` 改为 `<h2 class="page-title|hero-title|dh-title">`（视觉仍 22px），全站每页 **仅 1 个 h1**（顶栏页面标题 17px）；标题/正文/分区形成 17→22→15→14→12→11 阶梯。 |
| 间距与圆角 | `--gap-page` 改为 14px 并实际用于 `.shell`/`.col`/`.grid`；页面内左基线 = 卡片左基线（实测 70/70 路由 `align mismatch=0`）；同心圆角 28/20/14/11/胶囊沿用并修正其真实值。 |
| 触控 | `@media (max-width:1024px)`（平板/手机）：`.btn` 40px、`.btn-sm` 34px、`.btn-icon` 40px、`.input/.select` 40px、`.seg` 34px；Runs `.hseg .seg` 36px、`.chip` ≥34px；Jobs `.page-num` 36px；Mv `.input-sm` 40px；Notify `.tok` ≥34px。**1024/768/390 三档触控不达标=0**；1440/1280 桌面紧凑行内按钮 28–30px 单独记为 `desktopCompactControls`（鼠标密度设计，不混入触控失败）。 |
| 可访问性 | 全局 `:focus-visible` 改用 `--focus`（2px + offset）；抽屉内焦点陷阱/焦点进入/导航落点 h1-main；弹层 v-sheet 焦点归还不抢用户新焦点（见 §3 竞态修复）；`prefers-reduced-transparency/contrast/motion` 降级沿用；`aria-label`、`aria-modal`、`aria-expanded` 等语义补齐见 behavior 回归。 |

## 2. 逐页视觉精修点

| 页面/路由 | 实际改动与复核结论 |
|---|---|
| 概览 `/` | 移除 8 个 `.stat .glow` 彩色光晕（审计 `decorativeOverflow`/无 `.glow`）；KPI 未知值不再显示 0：统计/概览为空时显示 `—`/“暂无数据（接口未返回）”，避免 0 与 — 混淆；新增“常用操作”直达：新建同步任务 / 运行监控 / 连接管理 / 任务列表；3 张表包进 `.tbl-scroll`（390 不再把 main 撑横滚）；最近记录增加加载态与错误态空状态。 |
| 连接管理 `/connections` | 未定义 `--bg-soft` 改 `--sunken`；正文/标签/按钮统一 14/12px；主按钮对比度修复；390/768 无横向溢出；标题层级 single h1。 |
| 资产目录 `/catalog` | 页内 h1→`h2.page-title`（单一 h1）；修正 `tags` 与后端契约（字符串，非数组；见最终报告 §质量修复）避免 422；筛选/表头 12px；无溢出。 |
| 数据健康 `/health` | 页内 h1→`h2.dh-title`；“最近巡检”省略号值加 `title`（可访问完整值）；KPI/分区/卡片对齐；390 下 KPI 单列/双列无裁切；契约弹层样式沿用。 |
| 同步任务 `/jobs` | 任务 hero 标题统一 22px；表头 12px；筛选 label 12px；DDL 代码 12px；移动端分页按钮 30→36px；背景光斑收敛；任务卡/表格 390 无横向溢出；目标表 picker 样式在 JobForm/TableConfigCard 内一致（`.tt-*`）。 |
| 运行监控 `/runs` | 快捷时间/状态 chip 平板/手机 ≥34/36px；h1-only；表格横向滚动限定 `.tblwrap`（合法 7 处 tableHScroll）；`source` 状态胶囊/空状态/错误提示对比度核验；`data-history-key` 只读属性用于去重。 |
| 物化视图 `/mv` | 页内 h1→`h2.page-title`；`.input-sm` 在 ≤1024 改 40px；KPI 卡片沿用；无溢出。 |
| 血缘 `/lineage` | 节点标签 11.5→12px；仍保持图谱缩放/不裁切；空状态/说明 12px。 |
| 建模台 `/modeling` | 长路径 `.pill.mono` 允许换行（390 主滚动宽度 547→364）；卡片 pill 不再撑破；`更多` 菜单 z-index token；焦点归还防抢修复；pills 字号/间距沿用；无溢出。 |
| 数据接口 `/dataapi` | 4 分区 v-show + `?tab=`；主按钮对比度；SQL 编辑器等宽字体修复（`--mono`）；表格/表单12–14px；无溢出。 |
| 指标 `/metric-definitions` | 表头/筛选项 12px；主按钮对比度；h1-only；无溢出。 |
| 数据质量 `/quality` | 表头 12px；主按钮对比度；空/错状态；无溢出。 |
| 推送设置 `/notify` | 两张表包 `.tbl-scroll`（390 main 495→364）；返回体列 `clip` 增加 `:title` 完整值；`.tok` 触控 ≥34px（≤1024）；无溢出。 |
| 设置 `/settings` | `.tblwrap{position:relative}` 修复 Chromium 把内部横滚表宽度汇总到 `main.view`（390 817→364、768 819→738）；分区 Tab 触控 34px；AUTH=off 时权限分区显示“本地模式不可用”，不再请求必然 401 的接口；告警/备份/权限分区视觉一致。 |

关键弹层（18 张截图位于 `frontend-screenshots-final/overlays/`）：任务新建/编辑弹框（`.jm`）、目标表 picker（create/existing）、运行详情（`.run-sheet`）、HistoryDetail（`.hd-sheet`）、SQL 编辑器（`.model-sheet`）、Confirm（`.sf-confirm`）、数据契约编辑器（`.dhc-form`）、Modeling 删除菜单（`#modeling-row-menu`）；1440×900 与 390×844 各一组（9 类 × 2 = 18；`frontend-capture-final.json` 18/18 passed、cleanup_errors=0、临时模型已清）。截图脚本对临时模型/任务在 `finally` 清理。

## 3. 关键视觉/可读性竞态修复（P2-07a 偶发）

- 现象：关闭模型编辑器后快速打开另一模型「更多」菜单，Esc 后焦点偶发落到旧模型行而不是「更多」按钮。
- 根因（audit-infra probe 实测）：`v-sheet` 的关闭焦点归还在 `requestAnimationFrame` 中执行；headless 下该帧延迟可达数秒，期间用户已把焦点移到新打开的菜单，延迟 rAF 随后 `back.focus()` 抢走焦点（实测旧行焦点 5782ms vs 菜单 Esc 归还 more-btn 5597ms）。
- 修复：`sheetDirective.close()` 的 rAF 先检查 `document.activeElement`——若焦点已在弹层外有效元素（不在 body/el 内）则跳过归还；`Modeling.focusModelRow` 同样只在焦点仍为 body 时归还。修复后 `P2-07a` 通过，且不影响正常关闭后焦点回触发按钮（行为回归 P2-04b、DRAWER、P1-02 等继续通过）。

## 4. 自动量测结果（完整 JSON：`frontend-visual-metrics-final.json`）

对当前最终构建执行 `node scripts/frontend_visual_metrics.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-visual-metrics-final.json`：

| 指标 | 结果 |
|---|---|
| 路由×视口检查 | **70/70**（14 路由 × 5 视口） |
| WCAG 对比度失败（正常 4.5:1 / 大号 3:1） | **0**（按计算色+祖先背景合成，渐变取首色近似；74 个旧失败全部是白字 `.btn-primary` 2.61:1，修复后为 0） |
| 触控尺寸（≤1024 宽：1024/768/390） | **0** 不达标；1440/1280 桌面紧凑按钮 192 个（28–30px，informational，不计失败） |
| h1 数量 | 每路由恰好 **1** 个（顶栏）；页内标题 `h2.page-title/hero-title/dh-title` 为 22px；h1 missing=0、duplicate=0 |
| 内容左边缘对齐 | 70/70 `align mismatch=0`（`.view` padding-left == 首个内容卡 left） |
| 页面级横向溢出 | **0**（`docScrollWidth ≤ innerWidth`，390 下所有路由） |
| 裁切审计（`frontend_audit`） | `hardClip=0`、`ellipsisNoFullValue=0`、`boxOverflow=0`、`hScrollOther=0`、`decorativeOverflow=0`；`tableHScroll=7`（允许：表格局部横滚）；`ellipsisWithFullValue=10`（Runs 的 `.small.muted.ell`，均有 `title`） |
| 小字号 warning | 70 条 `<12px`（均为 11px 的 `pill*` 徽标、时间戳、行内 code、统计小字等微元；无正文/表头 11px）＋ 5 条 `ellipsisWithFullValue` 记录（Runs 的行内 title）＝ audit **75 warnings**；保留为报告级提醒 |
| 布局/材质审计（`frontend_audit`） | 70 路由：嵌套 `.view`=0、内容卡 `backdrop-filter`=0、透明内容卡=0、非主滚动=0、视口外溢=0；截图 **75 张**（70 路由 + 3 drawer-open + 2 login）+ overlays 18 张；735/735 断言过 |

> 证据绑定：`frontend-audit-final.json` / `frontend-behavior-final.json` / `frontend-job-safety-final.json` / `frontend-capture-final.json` / `frontend-audit-selftest.json` 均记录 `git_head`、`git_branch`、`worktree_clean`、`git_diff_binary_sha256`、`untracked_manifest_sha256`、`source_fingerprint_sha256`、`source_stable`、Node/npm/Playwright/Edge、命令 argv（口令脱敏）、`exit_code`；前三份浏览器证据另记录 served frontend index/assets SHA-256 与本地 `web/dist` 对比。`frontend-visual-metrics-final.json` 记录同一套 source 绑定字段（`git_head=68e8fd3`、`worktree_clean=false` 仅因二次补 source 元数据时评审文档/脚本尚未提交；`source_stable=true`）、命令、环境与 `exit_code`，不重复采 served frontend（由 audit-final 负责）。最终数值以 `*-final.json` 为准。

## 5. 未解决 / 仍须人工复核

1. **没有真正的图像主观审查**（模型无图像输入）；所有“逐页”结论来自 DOM/几何/像素级自动量测 + 裁切/对比度/触控/溢出断言，33+ 张最终截图已存盘；主观视觉、品牌观感、真实设备观感需人复核。
2. 桌面 1440/1280 仍有 28–30px 的紧凑行内按钮（鼠标工作台密度设计）；如需全桌面也 ≥32px 可后续把 `--ctl-h-sm` 提升到 32px，但会增加表格行高。
3. 11px 微标签（胶囊徽标/时间戳/行内 code）为品牌密度保留；没有把 11px 用于正文、表格单元格、表单主标签或表头。
4. 仅浅色主题；仓库本身未实现深色主题（本轮未改）。
5. 真实 HANA/Doris 不可达：对象、契约、运行视图等数据用与后端同形状的 Playwright mock；真实数据库外观/长文本/大数据量下的视觉未验证。无 `prefers-reduced-motion` 真实用户设置下的目视复核（CSS 降级逻辑由自动断言与 fixture 覆盖）。
