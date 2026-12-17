# Round 7 warnings disposition（R7-08）

- generated_at: 2026-12-17T17:02:59.432Z
- phase: round7-final；repo_head: `d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd`
- 数据源：`docs/audit/web-check-round7-final.log`（npm run check）、`data/_testtmp/round7-eslint-final.json`、历史 `web-check-round4/5/6-final.log`、audit `docs/audit/frontend-audit-round7-final.json`
- 不抑制声明：**未删除 warning、未新增 eslint-disable、未关闭/降级规则、未改阈值/allowlist**；所有 warning 仍在 `npm run check` / audit warnings 中可见。本文件仅分类、指派 owner/期限/动作。

## 1. Web `npm run check`（exit 0；typecheck 0 errors；ESLint 0 errors / **203 warnings**）

| 规则 | 数量 | 类别/来源 | 处置 | owner | 期限 | 动作 |
|---|---:|---|---|---|---|---|
| `@typescript-eslint/no-explicit-any` | 200 | 历史 186 + R6 新增 14；R7 新增 0 | fixable_scheduled | multi: large-split 105 / perf-jank 62 / lead 27 / pagination-web 6 | R8-01 → R8-04 phased (per-file deadlines in web_warning_files; earliest R8-01 2026-12-31, latest R8-04 2027-02-28) | 分模块类型化：tests（R8-01/02）→ api/core（R8-03）→ 大视图（R8-04）；每批以 vue-tsc + Vitest 验证；禁止 any→unknown 机械替换。 |
| `vue/require-default-prop` | 2 | round5 | fixable_scheduled | pagination-web | R8-01 (2026-12-31) | 为 `diagnostics` / `matchedTasks`（JobsVirtualList.vue:29,34）补显式默认值或声明 optional；验证 Jobs 行为后跑 Vitest；不加 disable。 |
| `unused-eslint-disable-directive` | 0 | round5 | resolved_in_round7 | pagination-web (fix by audit-infra, approved by lead) | resolved 2026-12-17 (before Round7 build) | 已由 audit-infra 经 lead 批准删除 `web/src/lib/__tests__/jobsVirtualList.test.ts:456` 失效的 eslint-disable-next-line no-console 注释（零行为改动；203→202 warnings，0 errors）。 |

**历史对比**：Round4 170 → Round5 189（+19）→ Round6 203（+14）→ Round7 baseline 203（+0）。R6 新增 14 = 新文件 `RunsHistoryVirtualListR6.test.ts` +11、`useRunsHistory.test.ts` 2→5（+3）。

**按 owner**：`perf-jank` 62（8 files）；`lead` 27（2 files）；`large-split` 105（12 files）；`pagination-web` 8（4 files）。

**可修复/例外**：`fixable_now` = 0；`fixable_scheduled` = 202；`accepted_exception` = 0（Web 无永久例外）；`resolved_in_round7` = 1（stale unused directive，lead 批准后由 audit-infra 删除）。

| 文件 | 数量 | 规则 | 类别 | 处置 | owner | 期限 |
|---|---:|---|---|---|---|---|
| `src/components/runs/__tests__/RunsHistoryVirtualList.test.ts` | 30 | no-explicit-any×30 | historical_round4 | fixable_scheduled | perf-jank | R8-02 (2027-01-15) |
| `src/api.ts` | 24 | no-explicit-any×24 | historical_round4 | fixable_scheduled | lead | R8-03 (2027-01-31) |
| `src/views/Settings.vue` | 20 | no-explicit-any×20 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/views/Catalog.vue` | 19 | no-explicit-any×19 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/views/DataApi.vue` | 16 | no-explicit-any×16 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/views/Quality.vue` | 12 | no-explicit-any×12 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/components/runs/__tests__/RunsHistoryVirtualListR6.test.ts` | 11 | no-explicit-any×11 | introduced_round6 | fixable_scheduled | perf-jank | R8-01 (2026-12-31) |
| `src/views/Modeling.vue` | 11 | no-explicit-any×11 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/views/Notify.vue` | 9 | no-explicit-any×9 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/components/runs/__tests__/RunsSearchInput.test.ts` | 6 | no-explicit-any×6 | historical_round5 | fixable_scheduled | perf-jank | R8-02 (2027-01-15) |
| `src/components/HistoryDetail.vue` | 5 | no-explicit-any×5 | historical_round4 | fixable_scheduled | perf-jank | R8-03 (2027-01-31) |
| `src/views/__tests__/useRunsHistory.test.ts` | 5 | no-explicit-any×5 | historical_plus_introduced_round6 | fixable_scheduled | perf-jank | R8-01 (2026-12-31) |
| `src/views/Connections.vue` | 5 | no-explicit-any×5 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/views/Metrics.vue` | 5 | no-explicit-any×5 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/views/Mv.vue` | 4 | no-explicit-any×4 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/lib/auth.ts` | 3 | no-explicit-any×3 | historical_round4 | fixable_scheduled | lead | R8-03 (2027-01-31) |
| `src/lib/jobs.ts` | 3 | no-explicit-any×3 | historical_round4 | fixable_scheduled | pagination-web | R8-03 (2027-01-31) |
| `src/views/Runs.vue` | 3 | no-explicit-any×3 | historical_round4 | fixable_scheduled | perf-jank | R8-04 (2027-02-28) |
| `src/components/jobs/JobsVirtualList.vue` | 2 | vue/require-default-prop×2 | historical_round5 | fixable_scheduled | pagination-web | R8-01 (2026-12-31) |
| `src/components/jobs/SourceBrowser.vue` | 2 | no-explicit-any×2 | historical_round4 | fixable_scheduled | pagination-web | R8-03 (2027-01-31) |
| `src/views/Dashboard.vue` | 2 | no-explicit-any×2 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/components/CompareSheet.vue` | 1 | no-explicit-any×1 | historical_round4 | fixable_scheduled | perf-jank | R8-03 (2027-01-31) |
| `src/lib/__tests__/runsHistoryView.test.ts` | 1 | no-explicit-any×1 | historical_round4 | fixable_scheduled | perf-jank | R8-02 (2027-01-15) |
| `src/lib/jobsApi.ts` | 1 | no-explicit-any×1 | historical_round4 | fixable_scheduled | pagination-web | R8-03 (2027-01-31) |
| `src/views/Lineage.vue` | 1 | no-explicit-any×1 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |
| `src/views/Login.vue` | 1 | no-explicit-any×1 | historical_round4 | fixable_scheduled | large-split | R8-04 (2027-02-28) |

## 2. Audit warnings（Round6 final 基线 **76**；Round7 final 后按实际刷新）

| 类别 / rule id | warnings | occurrences | 类别 | 处置 | owner | 期限 | 动作 |
|---|---:|---:|---|---|---|---|---|
| `audit:tiny-fonts` | 70 | 257 | historical | accepted_exception | large-split (views) + lead (design token / layout) | R8-02 (2027-01-15) design review；R8-04 若改 token 则随大视图批次 | 保留 warning（advisory，非失败）；不删 warning、不改 11px→12px 的批量样式。R8 由 owner 评估 `--fs-xs` 元信息 pill/version/rail-status 是否统一升 12px；先做 visual metrics 对比度/布局回归。 |
| `audit:ellipsis-with-full-value` | 5 | 10 | historical | accepted_exception | perf-jank (Runs 页面文案/列表) | R8-02 (2027-01-15) | 保留 warning/不删：`.small.muted.ell` 被省略但带 `title` 完整值（可访问），属 pass 记录；R8 可评估缩短 Doris 失败提示文案/改用可读摘要，不改 ellipsis+title 可访问性。 |
| `audit:diag-abort-navigation-abort` | 2 | 2 | historical | accepted_exception | audit-infra | R8-01 (2026-12-31) | 保留 warning；已在 http.requestfailed.canceled 记为取消（不计失败）；R8 可在 audit 的 HTTP 分类器中把 page=/settings、route=nav-interactions 的 `/api/diag/jank` pagehide abort 确定性归为 navigation_unload（不改变失败语义）。 |

### tiny-fonts
- rationale: 11px 为设计 token `--fs-xs` 的 pill/元信息（status/version/rail-status/tag/code/field-label）；视觉对比度检查独立通过；仅报告级提醒，不影响可读性门禁。
- 11px 类名分布（合计 257 个元素）：`{"pill idle":70,"pill idle version-pill":70,"pill ok rail-status":28,"pill ok":16,"(none)":15,"pill idle mono":5,"tag":5,"stat":5,"stat err":5,"mono jr-id":5,"pill":5,"pill mono":5,"field-label":5,"mono":4,"muted":4,"verb get":4,"btn btn-sm btn-primary jr-run":2,"btn btn-sm btn-ghost":2,"msize":1,"more-txt":1}`
- suppression: none

### ellipsis-accessible
- rationale: 省略号截断但可访问完整值（title），audit 明确归为 ellipsisWithFullValue（pass，仅 warning 记录），不是无完整值裁切。
- suppression: none

### diag-abort-unattributed
- rationale: 导航离开 /settings 时页面 pagehide/visibilitychange 的 POST /api/diag/jank 被浏览器 abort → net::ERR_ABORTED；是预期导航卸载取消，不是产品错误，不计失败。
- suppression: none

## 3. 依据与原始证据
- Web check log: `docs/audit/web-check-round7-final.log`（sha256 `a897ec95e56e10d86267c34f6f7e0ae38168cc23341b33b5e3e93ce03889ef43`）
- ESLint JSON: `data/_testtmp/round7-eslint-final.json`（sha256 `3647fbd0caabe570cfd8d48247b34c7a7ecfb8ee646697bdd02a0fb779d0f5d0`）
- Audit: `docs/audit/frontend-audit-round7-final.json`（sha256 `90369293de9ea94bf8f37f25f06c894a2e04dd0def94aeaacfa8166f175286b9`）
- 历史：`docs/audit/web-check-round4-final.log`（170）、`docs/audit/web-check-round5-final.log`（189）、`docs/audit/web-check-round6-final.log`（203）
- JSON 同名：`docs/audit/round7-warnings-disposition.json`（含逐文件计数、规则、owner、期限、动作、历史 counts 与 no_silent_suppression）

