# Round 7 R7-08 — staging / 生产等价后端回归评估

日期：2026-12-17（Round7 执行期间）。基线：`origin/main=e0afd83`。相关任务：R7-08、R7-06（pagination-rust task-27）。

## 1. 结论（先说事实）

- **可用的本地真实后端 staging 候选**：QA 18877 当前由真实本地 `data2x-server`（`target/debug/data2x.exe` v0.12.9，pid 11444）+ QA SQLite 驱动，`GET /api/health` 返回 `{"db":"ok","name":"data2x","ok":true,"role":"all","version":"0.12.9"}`。它不是 mock：`/api/jobs/groups` 与 `/api/runs/all` 的分页内容来自真实后端 + QA SQLite。
- **已可用/已覆盖的真实后端面**（最终：`docs/audit/frontend-real-cursor-round7.json`，pagination-rust task-27；**21 passed / 0 failed / 1 blocked，exit 0**；绑定最终 head `d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd`、QA 新 dist `index-rDJHpseP.js` sha256 `61aa440df863cd7d8441386c0b94326d6358a02d6184dac365f22aed9a3d87f4`；11 HTTP + 6 浏览器真实 QA + 4 浏览器传输层故障注入）：
  - Jobs：真实 `/api/jobs/groups` 分页 100 entries（4 groups + 96 loose，matched 119，4 pages@25 的 HTTP 遍历）；排序 name/tables、关键词（ACDOCA=82、BSEG=3）、状态 failed=3、name+ACDOCA=82、mode=slice 空结果、过期 cursor 400 `cursor_filter_mismatch`、非法 cursor、Abort 都走真实 HTTP。
  - Runs：真实 cursor `kind=chain` 324 entries（7 pages@50）、`kind=table` 1713 entries（35 pages@50，最后一页 13）；status/keyword 过滤、kind/status/keyword/date 变更导致 `cursor_filter_mismatch`、非法 cursor、Abort/recovery 已走真实 HTTP。
- **仍 blocked / not_verified 的面**：
  - QA 18877 对 `/api/runs/all?...kind=view` 与 cursor `kind=all` 返回 **503 `source_unavailable`**（QA 无可用内网 Doris）。这两类真实 cursor/流程本轮 **not_verified / blocked**，没有用 mock 冒充真实。
  - 最终真实后端 browser QA 已在 Round7 新 dist `index-rDJHpseP.js`（head d93c3e9）上跑（6 个 REAL_BACKEND_BROWSER_QA + 4 个 REAL_BACKEND_BROWSER_FAULT_INJECTION）；这属于功能/正确性集成，不是性能/RUM 结论。早先 interim（`data/_testtmp/r7-http-only.json`）时 QA 仍是 baseline old dist；最终文件已绑定新 dist。
  - 生产 HANA / Doris 数据源、生产凭据、真实用户数据不可用于本轮测试；本轮未对生产 DB 做任何写操作。
  - 浏览器真实后端段（`REAL_BACKEND_BROWSER_QA` + 明确标注的传输层故障注入）最终已执行并落盘：`docs/audit/frontend-real-cursor-round7.json`（21/0/1 blocked，exit 0，绑 head d93c3e9 + index-rDJHpseP.js + trace zip）；本文件只引用最终版，interim `data/_testtmp/r7-http-only.json` 仅历史。

因此：**本地真实后端 staging（真实 data2x-server + QA SQLite + Round7 新 dist）已验证 Jobs 与 Runs chain/table 的真实 cursor/API + 浏览器流程 + 明确标注的传输层故障注入；但生产等价（含 Doris view/all、生产 HANA/Doris、生产网络/规模、真实 GPU）尚未闭环，必须如实标 blocked/not_verified。**

## 2. 环境与证据分层

| 层 | 定义 | 本轮状态 |
|---|---|---|
| REAL_BACKEND_HTTP | 直接 HTTP 请求 QA 18877 真实 `data2x-server` + QA SQLite（只读 GET/HEAD） | pagination-rust interim：11 passed / 0 failed / 1 blocked / exit 0（`data/_testtmp/r7-http-only.json`，脚本已更新）；最终 `docs/audit/frontend-real-cursor-round7.json` 待浏览器段后覆盖 |
| REAL_BACKEND_BROWSER_QA | Playwright 打开 QA 18877（真实后端、不 mock 业务响应）走 Jobs/Runs cursor UI | **6 checks passed**；QA 新 dist `index-rDJHpseP.js`、head d93c3e9（最终真实后端证据） |
| REAL_BACKEND_BROWSER_FAULT_INJECTION | 数据仍来自真实后端；只在浏览器传输层注入延迟旧响应 / 跨页重复真实 entry / 首次加载更多失败 | **4 checks passed**；最终记录中每项带 `evidence_class`；不是纯 mock 数据集 |
| BLOCKED_NOT_VERIFIED | QA Doris 不可用导致 view/all 503；生产 HANA/Doris、真实设备等 | 如实 blocked/not_verified，不替代为 mock |
| MOCK / QA-fixture | 本地确定性 fixture selftest（CI 用）、mock cursor 性能数据 | 与真实后端结论分开；不写成生产等价 |

来源：`scripts/frontend_real_cursor_round7.mjs`（pagination-rust task-27）、最终 `docs/audit/frontend-real-cursor-round7.json`（21/0/1，exit 0，head d93c3e9，新 dist rDJHpseP）、interim `data/_testtmp/r7-http-only.json`（历史，2026-12-17）、QA 18877 `/api/health` 只读探测（`db:ok`）。

## 3. 已验证的真实后端数据（QA 18877，只读）

- Jobs `/api/jobs/groups?pagination=cursor&limit=50&sort=default`（实际遍历用 limit=25 等）：总 entries 100、groups 4、loose 96、matched_tasks 119；4 pages（limit=25 的 HTTP 遍历）/ 2 pages（limit=50 的 UI 首屏+加载更多由 Round6/真实 cursor 脚本记录）；所有 entries 唯一，组不拆。
- Jobs 排序/过滤：name 与 tables 各 4 pages（limit=25）顺序分段合法（groups 先 loose 后）；ACDOCA=82（4 pages@25）、BSEG=3（2 pages@2）、status=failed=3（3 pages@1，groups 2 + loose 1）、name+ACDOCA=82、mode=slice 空结果 0；5 个 stale-cursor mismatch probes 全 400 `cursor_filter_mismatch`；非法 cursor（bad base64 / key shape / rank）被拒绝；Abort 后重新请求 200。
- Runs：chain 324 entries（7 pages@50）唯一；table 1713 entries（35 pages@50，last page 13）唯一；table status fail=34 / stopped=6 / fail+keyword SO=5；chain ok+keyword SO=324 / fail=0；kind/status/keyword/date 变化 → `cursor_filter_mismatch`；Abort/recovery 200；chain status=fail 空结果合法。
- Runs view/all：`kind=view` 与 cursor `kind=all` 真实返回 503 `source_unavailable`（无部分结果）→ blocked。

## 4. 可执行的 staging / 生产等价方案（待资源到位）

目标：在不触碰生产库/生产数据的前提下，建设隔离的、可重复的 staging，覆盖真实后端 cursor 与关键 Jobs/Runs 流程，并把 mock、QA、真实后端、未验证分开。

### S1. 隔离 staging 服务（当前可立即执行，权限：本机）

1. 复制当前 QA SQLite 到一个**新的临时 DB 文件**（或从 SQLite dump 重建），例如 `data/_testtmp/staging-r7/data2x-staging.db`（绝不指向 QA 文件或生产 DB）。
2. 用 Round7 源码构建 release/debug `data2x.exe`（由 lead 在统一 build 窗口做，本人不自行 build/重启 QA），以独立端口（如 18879）启动：
   - `DATA2X_DB=<staging db>`、`DATA2X_WEB=<Round7 最终 dist 副本>`、`DATA2X_ADDR=127.0.0.1:18879`、`DATA2X_AUTH=off`、`DATA2X_DEV_MODE=1`（仅 loopback 本机 staging）；
   - 不配置生产连接串；HANA/Doris 连接如需使用，仅使用专用只读测试租户/模拟库，并通过环境变量注入，不提交凭据。
3. 只读健康检查：`GET /api/health`（db ok）；`GET /api/jobs/groups?pagination=cursor&limit=50&sort=default`；`GET /api/runs/all?pagination=cursor&limit=100&from=2026-12-11&to=2026-12-17&kind=chain|table`。
4. 运行真实 cursor 脚本（只读）：
   - HTTP：`node scripts/frontend_real_cursor_round7.mjs --http-only=1 --base=http://127.0.0.1:18879 --json=<round7 staging json> --log=<log>`
   - 浏览器：同脚本不带 `--http-only`（Playwright 指向 staging；记录 `served_frontend`；若需传输层故障注入，结果保留 `REAL_BACKEND_BROWSER_FAULT_INJECTION` 分类）。
5. 结果要求：写清 `git_head`/dist `index sha`/`served_frontend.index_sha256`、`data_source`/evidence_class、checks、blocked；不覆盖旧 Round6/Round7 证据，使用 round7 新文件名。

### S2. 补齐 Doris view/all 的生产等价（当前 blocked）

- 需要：一个**隔离的 Doris 测试库/租户**（含视图定义、可查询数据）及其只读测试凭据，或 QA 网络可达的 Doris 测试实例。配置在 staging 环境变量/secret 中，不进仓库、不进日志。
- 前置确认：`/api/runs/all?...kind=view` 与 `kind=all` 返回 200 + 真实视图行（非 503）；再复用真实 cursor 脚本验证 view/all 的 cursor 顺序、重复 key、过期 cursor、Abort、筛选切换、旧响应隔离。
- 无 Doris 测试环境时：保持 `RUNS-VIEW-ALL-DORIS = blocked/not_verified`；不得用 mock 数据填成 real。

### S3. 生产等价数据/规模（当前 blocked）

- 需要从生产 HANA/Doris 导出的**脱敏测试数据集**或专用测试租户（不能直接连生产、不能写生产表）；至少覆盖：多个总任务组（含 100/500 kids 大组）、loose 任务、多状态/多数据源、Runs chain/table/view 各规模、近 30 天日期分布。
- 在 staging 做规模/性能采样时，记录硬件/驱动/浏览器/构建/dist sha；headless SwiftShader 或 390 viewport 模拟不得写成真实 GPU/真机性能（见 `round7-env-verification-plan.md`）。

### S4. 当前为何不能宣称 production-equivalent 已完成

- 无 Doris 测试租户可用（QA view/all 503）；无生产/脱敏数据集与生产网络；QA 18877 前端是 Round7 baseline old dist，不是 Round7 new build；QA 服务由 lead 管理，不能自行 build/重启；本轮真实后端只读、未做写流程（运行/编辑/删除等）生产等价验证。

## 5. 本轮可引用的最终证据与未决项

- 最终真实后端 cursor：`docs/audit/frontend-real-cursor-round7.json`（**21 passed / 0 failed / 1 blocked，exit 0**；11 HTTP + 6 浏览器真实 QA + 4 传输层故障注入；head d93c3e9 / dist rDJHpseP / trace zip）、`.log`、`frontend-real-cursor-round7-traces/`。interim 仅 `data/_testtmp/r7-http-only.json`。
- 真实后端 HTTP 覆盖：11 passed / 0 failed / 1 blocked（最终同 interim）；浏览器段 6+4 已执行；Runs view/all 因 Doris 503 保持 blocked/not_verified。
- CI：`docs/audit/round7-ci-run.{json,md}`（真实 Actions 运行/blocked 记录）。
- 未验证：Runs `view`/`all` real cursor（Doris 503）；生产 HANA/Doris 数据/凭据/规模；Round7 新 dist 上的真实后端浏览器；真实 GPU/IME/读屏/Safari/Firefox/真机触屏（见独立计划）。
