# Round 7 — capture / visual / review / audit-selftest 功能回归记录

日期：2026-12-18（Round7 最终功能回归）。最终 head：`d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd`；QA 18877 服务新 dist `index-rDJHpseP.js`（sha256 `61aa440df863cd7d8441386c0b94326d6358a02d6184dac365f22aed9a3d87f4`，lead 给出的 JS sha `61AA440D…`）；所有最终产物均 `git_head=d93c3e9…`、`worktree_clean=true`、`source_stable=true`。

## 1. 结果总览（全部 exit 0）

| 命令（输出均为 round7 新文件名，未覆盖 Round6） | 结果 | 证据 |
|---|---|---|
| `node scripts/frontend_capture.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-capture-round7-final.json --out=docs/audit/frontend-screenshots-round7-final/overlays` | **18/18 PASS，exit 0** | `frontend-capture-round7-final.json`；18 图在 `frontend-screenshots-round7-final/overlays/`；log `data/_testtmp/r7-capture-final.log` |
| `node scripts/frontend_visual_metrics.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-visual-metrics-round7-final.json` | **70 route checks，0 failures，exit 0** | `frontend-visual-metrics-round7-final.json`；contrast/touch/h1/align/overflow 全 0 |
| `node scripts/frontend_visual_metrics_selftest.mjs --json=docs/audit/frontend-visual-metrics-selftest-round7-final.json` | **5/5 scenarios，21/21 checks，exit 0** | `frontend-visual-metrics-selftest-round7-final.json` |
| `node scripts/frontend_review_checks.mjs --base=http://127.0.0.1:18877 --json=docs/audit/frontend-review-round7-final.json --shots=docs/audit/frontend-review-screenshots-round7-final` | **80/80 checks，exit 0** | `frontend-review-round7-final.json` + screenshots 目录 |
| `node scripts/frontend_audit_selftest.mjs --json=docs/audit/frontend-audit-selftest-round7-standalone-final.json` | **26/26 scenarios、127/127 checks，exit 0** | `frontend-audit-selftest-round7-standalone-final.json`（常规/无 `--audit-json`） |

补充：audit-infra 的带 `--audit-json` 版（27/27 scenarios、134/134 checks）单独在 `docs/audit/frontend-audit-selftest-round7-final.json`（00:54:18），与本轮 standalone 不同名、未互相覆盖；本轮未改 audit 脚本。

## 2. capture 18/18 细节

- `summary`: total_results=18, passed=18, failed=0, screenshots=18, requested_overlays=9, viewports=2, cleanup_errors=0, page_errors=0, console_errors=54, ok=true；warnings=[]。
- 截图：18 张，路径 `docs/audit/frontend-screenshots-round7-final/overlays/{1440x900,390x844}-<overlay>.png`；每条含 `viewport/overlay/overlay_identity/label/page/file/width/height/bytes`；bytes min=84253、max=420397；全部通过 <3000B 空白拒绝。
- `job-modal-edit` / `target-table-picker`（2 overlay × 2 viewport = 4 张）仍由真实虚拟可编辑行打开：
  `opened_via = {row_key:"k:178:201", row_kind:"group-child", job_id:201, via:"row-edit-button"}`、`page="/jobs"`（1440×900 与 390×844 相同）。
- 9 overlay：job-modal-new、job-modal-edit、target-table-picker、run-detail、history-detail、sql-editor、modeling-delete-menu、confirm-model-delete、datahealth-contract-editor。

## 3. 重要说明：软件渲染下 flat/lite 降级态截图（不是真实 GPU 玻璃态）

- 当前 QA/capture 运行在 **headless Edge/Chromium + `--disable-gpu` + SwiftShader 软件渲染**环境。Round7 的 `web/src/lib/rendererTier.ts`（R7-04）会在明确软件渲染器（SwiftShader 等）下**自动应用 `flat` + `lite`**（`html.className='flat lite'`，`window.__D2X_RENDER_TIER__` 报 `software:true, fallbackApplied:true, source:'webgl-debug-renderer-info'`；见 `frontend-jobs-round7-notes.md` §2.3/§after 样本）。
- 因此 **Round7 capture 的 18 张截图属于 flat/lite 降级态**：无玻璃模糊/阴影/动画等重效果，内容面仍保持不透明；截图字节数比 Round6 clean 截图小（本轮 min 84253 vs Round6 108375），与降级效果一致，**不是空白/失败图**（均 >3000B 且 overlay 断言/选择器均通过）。
- **不能用这批截图宣称真实 GPU 下的 Apple glass 视觉效果已验证**；真实 GPU 玻璃态仍按 `docs/audit/round7-env-verification-plan.md` 为 `not_verified`（需物理 GPU、headed 浏览器、无 `--disable-gpu`）。
- flat/lite 是产品有意的软件渲染降级路径（R7-04 系统修复），本轮 functional overlay 截图继续有效覆盖结构/操作/文案；性能/呈现结论以 Round7 INP/perf 记录为准（其已标注 software rendering / NOT_MET）。

## 4. 文件/约束

- 未修改 scripts/产品、未 build/重启 QA；所有 Round7 输出用新文件名，未覆盖 Round6/其他 agent 证据。
- 本任务所用 selftest/audit 输出与 audit-infra 的 audit-json 版分开命名；未运行 `frontend_audit_selftest` 的 `--audit-json` 路径（由 audit-infra 负责）。
- 真实环境（GPU/IME/读屏/Safari/Firefox/真机）未执行，仍 `not_verified`；本轮 capture/visual/review 的 headless 软件渲染不应被写成真实设备/RUM 结论。
