# Round 6 CAPTURE-SCRIPT-04 工作记录

任务：task-16。基线：`origin/main=c982561`（Round5 code_head `06d2cee`，dist `index-DCm04X3e.js`）；本轮只改/新增 capture 脚本与文档，不改产品、audit/evidence 工具。

## 1. 背景与 provenance（evidence-local 副本不再用于 final）

- Round5 正式 `scripts/frontend_capture.mjs` 仍用 `.jobs-list .jobcard` 查编辑入口；Jobs 改为扁平虚拟列表后，1440/390 的 `job-modal-edit`、`target-table-picker` 共 4 项超时（14/18）。
- Round5 final 临时使用 evidence-local 副本 `docs/audit/round5/local-scripts/frontend_capture_virtual.mjs`（sha256 `89D15CA45B59F6C00A7915603A7326ED012CD7CECAB7129DEDBACF592B71BA8E`）；它相对正式脚本只做了 3 行 selector 放宽（`.gcard-child, .jobcard`）＋1 行文案，**没有滚动/负向/稳定 data-* 逻辑，不能作为 Round6 权威实现**。
- Round6 起：**唯一权威实现 = 仓库 `scripts/frontend_capture.mjs`**。local copy 仅保留为 Round5 历史 provenance，不再用于 final/capture producer；后续不得再以 evidence-local 副本生成 final。两者不再同步维护（local copy 已废弃为 final 来源）。

## 2. 正式 `scripts/frontend_capture.mjs` 修改点（CAPTURE-SCRIPT-04）

1. **虚拟行编辑入口（导出 `findEditableJobAction(page)`；selftest 直接 import 同一函数）**
   - 只读诊断：`window.__D2X_JOBS_VIRTUAL__.snapshot()` 的 `loadedEntries/rowKeys/renderedKeys/totalHeight/renderedRows` 枚举已加载行。
   - 可编辑行只认 `k:<parent>:<child>`（group-child）与 `j:<id>`（loose-job）；`g:` group-header 无「编辑」入口，不选。
   - 优先选当前 `renderedKeys` 中已可编辑的行（离当前窗口最近优先）；若当前窗口只有 group-header 或没有可编辑行，驱动 `.jobs-vlist[data-jobs-virtual-scroll]` 滚动（按 totalHeight/rendered 范围有界校正，≤16 次/最多 8s），直到 group-child/loose-job 进入 `renderedKeys` 后才定位 DOM。
   - 定位优先稳定属性/role：`.jobs-list .vrow[data-vrow-key="<key>"]`（校验 `data-vrow-kind` 为可编辑、`data-job-id` 为正）、`getByRole('button', { name: '编辑', exact: true })`；兼容明确的「更多操作」按钮 → `menuitem` /^编辑$/（via=`row-more-menu-edit`）；不依赖 CSS 层级/展示文案长猜测，不点其它按钮。
   - `findEditButton(page)` 保留为旧名 wrapper（返回 locator）。
2. **负向明确失败（带 `error.code`）**
   - `editable-job-row-not-found`：空列表（message 含“任务列表为空”）、已加载行全是 group-header、滚动后仍无 group-child/loose-job 进入窗口、列表长时间未就绪；
   - `editable-job-action-not-found`：可编辑行存在但无可用「编辑」按钮（直接按钮缺席/禁用/不可见且无明确更多菜单），**不点击 运行/暂停/删除/管理子任务/新建任务 等其他按钮**；
   - `job-list-load-error`：`data-jobs-error=load`。
3. **Overlay 覆盖保留 + 真实入口**
   - 9 个 overlay 全保留（new/edit/target picker/run/history/SQL/modeling delete menu/confirm/DataHealth editor）；`job-modal-edit` 与 `target-table-picker` 必须通过上述真实虚拟行编辑入口打开，并把 `opened_via: {row_key,row_kind,job_id,via}` 写入截图记录；`job-modal-new` 等待选择器加入 `.vrow[data-vrow-key]`（旧 `.jobcard/.gcard` 保留兼容）。
   - 未改任何 overlay 的等待上限（15–30s 原值）、未跳失败、未删断言；新增截图 `<3000 bytes` 拒绝（`screenshot-blank-suspect`）；真实 Round5 18 张 min bytes=108375，阈值仅防空图。
   - 每张截图记录新增 `overlay_identity`（沿用原 `overlay` 字段）与 `opened_via`（编辑驱动项）；原 `viewport/overlay/label/page/file/width/height/bytes` 全保留。
   - `main()` 加 is-main guard，使 selftest 可 import 同一查找逻辑；直接运行 `node scripts/frontend_capture.mjs` 不变。

## 3. 负向/边界 selftest（本地 fixture，无 QA/build 依赖）

脚本：`scripts/frontend_capture_selftest.mjs`；输出：`docs/audit/frontend-capture-round6-selftest.json`；命令 `node scripts/frontend_capture_selftest.mjs --json=docs/audit/frontend-capture-round6-selftest.json`。

**结果：9/9 PASS，exit 0**。`data_source:"mock"`（本地 ephemeral HTTP fixture；`mock_composition` 已列 endpoints / fixture paths / real_components=[]；不访问 QA/生产）。

| case | 结果 |
|---|---|
| group-child-virtual-row | 选 `k:1:2`（kind=group-child/job=2/via=row-edit-button），点击后命中该行编辑 |
| loose-job-virtual-row | 选 `j:4`（kind=loose-job/job=4），点击命中 |
| scroll-reveal-before-find | 初始只渲染高 group-header `g:1` → 滚动 scrollTop=180/events=3 → `k:1:101` 进入 renderedKeys+DOM → 点编辑命中 job=101 |
| more-menu-fallback-edit | 无直接编辑按钮 → 明确「更多操作」→ menuitem 编辑（via=row-more-menu-edit）→ job=2 |
| negative-empty-list | code=`editable-job-row-not-found`；message 含“任务列表为空”；clicked=null |
| negative-headers-only | code=`editable-job-row-not-found`；全部 group-header；clicked=null（不点管理子任务/解散） |
| negative-row-without-edit-action | code=`editable-job-action-not-found`；未点击其它按钮；clicked=null（不误点 运行/暂停/删除） |
| negative-load-error | code=`job-list-load-error`；clicked=null |
| formal-producer-empty-list-negative | 子进程直接跑**仓库正式** `scripts/frontend_capture.mjs --only=job-modal-edit,target-table-picker` 对空列表 fixture：**exit=1；18 total=14 skipped + 4 failed 全含 editable-job-row-not-found；screenshots=0；cleanup_errors=0；page_errors=0；click_track=0** |

负向 producer 输出完全隔离：`data/_testtmp/r6-capture-selftest/formal-negative.json` 与 `.../formal-negative-shots/`，**不写/不覆盖** `docs/audit/frontend-capture-round6-final.json` 或正式截图目录。

语法：`node --check scripts/frontend_capture.mjs`、`node --check scripts/frontend_capture_selftest.mjs` 均 exit 0。

## 4. 正式 Round6 18/18（clean head 04e9ced / dist index-BDKH8P8M.js）

- 命令（正式 `scripts/frontend_capture.mjs`，**不是 local copy**）：
  `node scripts/frontend_capture.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-capture-round6-final.json --out=docs/audit/frontend-screenshots-round6-final/overlays`
- 结果：**18/18 PASS，exit 0**；18 screenshots；`cleanup_errors=0`、`page_errors=0`、`console_errors=54`（页面预期 QA console 错误，非 pageerror）；`warnings=[]`；`git_head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769`；`worktree_clean=true`；`source_stable=true`；`min screenshot bytes=108375`。
- `job-modal-edit` 与 `target-table-picker` 4 张（2 overlay × 2 viewport）均由真实虚拟可编辑行打开：
  `opened_via = { row_key: "k:178:201", row_kind: "group-child", job_id: 201, via: "row-edit-button" }`（1440×900 与 390×844 一致；`page="/jobs"`）。
- 每张记录：`viewport/overlay/overlay_identity/label/page/file/width/height/bytes`（编辑驱动项另有 `opened_via`）；18 张文件位于 `docs/audit/frontend-screenshots-round6-final/overlays/`。
- 证据：`docs/audit/frontend-capture-round6-final.json`；运行 log：`data/_testtmp/r6-capture-final.log`。

### 4.1 其余 Round6 回归（同一 clean head 04e9ced，不覆盖 round5）

- `frontend_visual_metrics.mjs` → `docs/audit/frontend-visual-metrics-round6-final.json`：**70 route checks，0 failures，exit 0**；contrastBad=0、touchBad=0、h1Missing=0、h1Duplicate=0、alignMismatch=0、overflow=0；`worktree_clean=true/source_stable=true`。
- `frontend_visual_metrics_selftest.mjs` → `docs/audit/frontend-visual-metrics-selftest-round6-final.json`：**5/5 scenarios、21/21 checks，exit 0**；`worktree_clean=true/source_stable=true`。
- `frontend_review_checks.mjs --shots=docs/audit/frontend-review-screenshots-round6-final` → `docs/audit/frontend-review-round6-final.json`：**80/80 checks，exit 0**；titleChecks/selectChecks 全过；`worktree_clean=true/source_stable=true`。
- `frontend_audit_selftest.mjs`：由 audit-infra 产出/持有 `docs/audit/frontend-audit-selftest-round6-final.json`（带 `--audit-json` 版：**27/27 scenarios、134/134 checks、exit 0**，head 04e9ced、fp `a9a303b6…`）与 standalone `frontend-audit-selftest-round6-standalone-final.json`（26/27、127/127）。**注意**：我在协调前误跑过常规 26/127 并短暂覆盖 final；已从 audit-infra 原始 temp（`data/_testtmp/r6-selftest-with-audit-v1.json`，20:27:57，112142 bytes）原样恢复（SHA256 一致 `501226A0B3F9A0…`、mtime 20:27:57、134/134），log 与 standalone 未动。未再重跑 audit selftest；误跑 log 仅在 ignored `data/_testtmp/r6-audit-selftest-final.log`。
- 本任务未跑/未覆盖 `frontend_jobs_cursor_round6-final.json`、`frontend-pagination-round6-final.json` 等由其他 agent 产出的 Round6 证据。

## 5. 未决/风险

- 正式 18/18 已在 lead 最终 build+QA（head 04e9ced / dist BDKH8P8M）上通过；本轮未自行 build/重启 QA。
- `findEditableJobAction` 的滚动路径主要覆盖当前窗口只有 group-header 的情形；正常 QA 首屏通常已渲染 group-child/loose-job，因此 capture 主要走“已渲染可编辑行”；selftest 的 scroll fixture 已覆盖滚动逻辑。
- local copy（Round5 evidence-local）保留历史，但已不再用于 final；如后续需要严格证据，可把它标记为 historical/obsolete 或移出 scripts 搜索范围（本轮未删）。
- selftest 是 mock fixture 证据，`data_source:"mock"`；不能当真实 QA 18/18。正式 18/18 的 data_source=real 由正式 producer 输出。
- audit selftest 文件所有权已确认为 audit-infra（27/134）；如后续重跑请用其带 `--audit-json` 的命令与不同输出路径，避免再次覆盖；本任务无待补文件（capture 18/18、selftest 9/9、visual metrics 70、visual selftest 21/21、review 80/80 均已落盘，audit selftest 由 audit-infra 完成）。
