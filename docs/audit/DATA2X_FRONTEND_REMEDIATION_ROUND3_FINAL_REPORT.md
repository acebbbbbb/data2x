# DATA2X 第二轮前端与工程可靠性整改报告（Round 3）

**任务依据：** `DATA2X_ROUND2_AI_REMEDIATION_GUIDE.md`（用户明确：本轮 **GitHub Actions / CI 相关不改**）
**仓库：** `acebbbbbb/data2x` · `main`
**起始/审查基线：** `b80b10469ce28348ff4cf16d4645b594bb097823`
**最终功能代码 `code_head`：** `550c030c27d94c88d7a5d31d2dc1b171e4594509`
**本报告/证据提交 `evidence_head`：** 本报告所在证据提交（manifest 生成时为 `pending`，最终 SHA 见交付消息；不伪造未来 SHA）
**证据运行状态：** clean 工作区 @ `550c030`（所有 13 份 `*-round3-final.json` 均 `worktree_clean=true`、`source_stable=true`、`git_head=550c030…`）；唯一例外为性能 baseline，见 §4/§7。
**时间：** 2026-12-16 21:11 — 2026-12-17 00:45（Asia/Shanghai）。
**环境：** Windows Server 2025；Node v26.12.1；npm 11.21.0；Edge 159.0.4402.55（Playwright headless）；Rust stable；QA `127.0.0.1:18877`（AUTH=off，最终 exe 23:18:06，v3 迁移）；临时 auth `18888`（AUTH=on，新 SQLite，仅 audit 用，已停止并删除目录）。**未改变生产环境/数据库/部署。**

> 行文区分：**已完成（有代码+测试+证据）**、**部分完成**、**未完成/外部阻塞**。上一轮（`e4cf113` / `b80b104`）报告、证据与截图原样保留，不混用数字。

---

## 0. 问题关闭矩阵（对应任务书 §0.2）

| 编号 | 状态 | 结论与证据 |
|---|---|---|
| DRAFT-01 跨标签页草稿并发协调 | **已完成** | Web Locks 主锁 + IndexedDB 原子租约（fence/TTL/续约/CAS）+ BroadcastChannel 元数据广播 + 接管前服务端基线校验 + 降级；`frontend-draft-concurrency-round3-final.json` **14/14**；单测 71 |
| DRAFT-02 最后输入持久化边界 | **已完成（有明示边界）** | `data-draft-persist-state` 明确状态；300ms 防抖 + blur/focusout/关闭/路由/visibilitychange/pagehide 立即 flush；事务完成前绝不 persisted；`PERSIST-01..04` 通过；不强称强杀/断电零丢失 |
| PAGE-01 Rust `/api/jobs` cursor 分页 | **已完成** | 真实 SQL keyset、稳定排序、筛选/计数/批量表装载；`pagination.rs` + `jobs.rs` + 测试；legacy 裸数组保持 |
| PAGE-02 Rust `/api/runs/all` cursor 分页 | **已完成（真实 Doris 未验证）** | table/view/chain 跨源 keyset 合并；>1000 同日无截断；view 不可用 fail-closed 503；真实 Doris `tasks()` 未真机验证 |
| PAGE-03 Rust `/api/runs` cursor + 负 limit | **已完成** | cursor keyset；legacy `limit=-1/0` clamp 1（不再全量）；测试覆盖 |
| 前端列表接入 | **部分完成** | **Runs 历史已真实切 cursor**（20/20，真实 QA）；**Jobs UI 未切**（分组/总任务前置条件，只交付 `jobsCursor.ts` 数据层+8 单测）；原因见 §3.7 |
| PERF-01 定位并修复长任务/INP | **已完成（主要瓶颈，残留如实）** | O(n²) 根因定位并修；Jobs/Runs/表单整体显著下降；可重复基线/trace/对比；Runs 搜索 INP 仍 >200ms 已列残留 |
| CI-01 workflow 进 main 并运行 | **未做（用户明确本轮不改 CI）** | 未改 `.github`/workflow；仍 `workflow_in_main:false / actions_run:null`；旧 pending 文件保留，不算完成 |
| COMP-01 JobForm 剩余逻辑模块化 | **未完成（如实）** | 本轮未拆 `useJobDependencies / useJobValidation / useJobSave / useJobLeaveGuard`；仅上一轮草稿模块 + 本轮并发协调独立模块；JobForm 现 3149 行；计划见 §5 |
| EVID-01 审计数字/行数/JSON 一致性 | **已完成** | `build_frontend_evidence_manifest.mjs` + `frontend_evidence_consistency.mjs`；行数/摘要/哈希/commit/CI/真实环境声明机器核对；旧报告矛盾已修正并记录 |

---

## 1. DRAFT-01：跨标签页草稿并发协调

### 1.1 实现

- 新模块：`web/src/lib/draftCoordination.ts`（808 行）、`draftBroadcast.ts`（135 行）；数据库 `d2x_job_drafts` 升 v2，新增 `leases` store；草稿记录 schema v2 新增 `revision`、`writerTabId`（v0/v1→v2 自动迁移）。
- **两层锁**：
  1. `navigator.locks`：锁名 `d2x.jobdraft.lock::<draftKey>`（含 userScope）；页面崩溃/强杀/关闭时浏览器自动释放。
  2. IndexedDB 租约：`leases` 单 readwrite 事务内原子 claim / renew / release（`ownerTabId` + 随机 `fence` + 过期时间，TTL 6000ms，心跳约 TTL/3）；写入事务同时 CAS `revision` 与租约 owner/fence，**持锁失效后的旧写必被拒绝**（`JobDraftOwnershipLostError`）。不使用「先读再无条件 put」。
  3. 降级：Web Locks 不可用 → `lease-only`（明确提示）；IDB 不可用但 Web Lock 可用 → `weblocks-only`；两者都不可用 → `uncoordinated`：只读、明确“无法协调多标签页编辑”提示，不写草稿，不静默覆盖。
- **实例标识**：随机 `tabId`（`tab-<uuid>`），绝不用认证 Token；状态 `held | blocked | takeover | stale | uncoordinated`。
- **占用语义**：第一个实例 `held` 可写；第二个打开同 `userScope+draftKey` → `blocked` 只读、不恢复/写入本地草稿、显示“此任务已在其他标签页编辑”；可「接管编辑」或「刷新服务端版本」。
- **接管**：点击接管先重新 `GET /api/jobs/:id` 比较当前服务端版本与本地/草稿基线；服务端已更新则先刷新服务端/保持未接管、不覆盖；再次确认 `force` 才接管；旧基线草稿进入既有 `conflict` 流程。接管经用户确认。
- **广播**：`BroadcastChannel` 频道 `d2x.jobdraft.coord::<userScope>`；事件仅白名单 `{type, draftKey, tabId, revision, at, reason?}`（`claimed/released/saved/discarded/takeover/closed`），**无正文、任务名、依赖、连接或凭证**；channel 不可用/抛错安全降级为轮询。
- **事件**：完整成功保存 → 广播 `saved` + 释放；放弃 → `discarded`；关闭/卸载 → `released`；其它页收到 `saved` → `stale(external-saved)` 必须先刷新/重新确认，不写旧草稿；收到 `released/takeover` → 进入可接管；租约过期/Web Lock 释放后 `blocked→takeover`。
- **用户隔离**：draftKey 及锁名都含 userScope；A/B 用户同任务互不阻塞；退出再登录/切换用户不会串草稿。
- **清理**：`unmount` 释放锁、关闭 channel、清心跳/轮询 timer；重复打开/关闭弹框 4 轮 + 页面 2 轮后 `lease=null / liveCoordinators=0 / diag=null`，之后仍可编辑。

### 1.2 实测（`frontend-draft-concurrency-round3-final.json`）

**14/14 PASS，0 FAIL，exit 0**；`beforeunloadCount=6/6`、`leftoverIds=[]`、`pageErrors=[]`、`nativeDialogs=[]`；`source_stable=true`、`worktree_clean=true`、`git_head=550c030…`；真实 Playwright 多 Page 同一 BrowserContext 共享 IDB/Web Locks/BroadcastChannel。单测 71（草稿 35 + draftBroadcast 7 + draftLease 13 + draftCoordination 16）。

| 用例 | 实测摘要 |
|---|---|
| LOCK-01 | A `held`；B 打开同任务 `blocked` 只读，程序化输入 700ms 后 IDB 仍 writer=A/rev=1/name=A 值 |
| LOCK-02 | A 连续修改 revision 递增；A 保存成功广播 → B `stale(external-saved)` 不写 IDB/不覆盖服务端；B refresh 后接管成功，writer=B |
| LOCK-04 | A 强关（`page.close`）→ Web Lock 自动释放 → B `blocked→takeover`；接管恢复 A 草稿并继续写入 writer=B |
| LOCK-05 | A 主线程冻结 > TTL（Web Lock 仍被占）→ B 租约过期进入 takeover 并写入；A 恢复后自动让出为 blocked，不再写，IDB 保持 B 值 |
| LOCK-06 | 用户 A(9201) / B(9202) 同任务各自 held；两份草稿/租约隔离；A 关闭 B 仍 held |
| LOCK-07 | 弹框模式同规则：A held→B blocked→A 保存关闭→B stale→refresh→takeover→writer=B |
| LOCK-08 | 反复开/关弹框 4 轮 + 页面 2 轮：每轮后 lease=null、live=0、diag=null；最终仍可编辑写入 |
| LOCK-09 | 禁用 navigator.locks → lease-only 明确提示；B blocked 不写；A 关闭→租约过期→B 接管 held；回归了「接管后按钮消失 @focusout 抢写导致 revision 冲突误让出」并修复（`aligningRevision` 窗口） |
| LOCK-10 | 禁 Web Locks + IDB 抛错 → `uncoordinated` 明确提示、只读、不写草稿、不崩溃 |
| LOCK-11 | 编辑中外部 API 更新 job → B 点接管先 GET 比较基线，发现变化 → 刷新服务端并保持 blocked、未写草稿/服务器；二次确认 force 接管后旧草稿 conflict，不静默覆盖新值 |

**限制：** 不保证强杀/断电/配额满零丢失；冻结页仍持 Web Lock 时靠租约 TTL 过期接管；接管前 GET 之后 PUT 之前的极端 TOCTOU 仍依赖既有服务端版本/冲突逻辑；E2E 为本机 Edge + QA，非真实生产浏览器矩阵。

---

## 2. DRAFT-02：最后输入持久化边界

- **持久化状态** `data-draft-persist-state = clean | dirty | saving-local | persisted | storage-error`（根元素 + 状态条 `[data-draft-persist-status]`）；**事务 complete 前绝不显示 persisted**；IDB 不可用/写入失败持续 `storage-error` + 非阻断告警，`beforeunload` 仍保护，后续修改自动重试恢复。
- **防抖 300ms**（原 500ms）；在 **blur/focusout、关闭/取消/路由离开、`visibilitychange hidden`、`pagehide`（best-effort）、接管后按需** 立即 flush，不等防抖。
- **单写者串行队列 + 单调 revision CAS**：连续快速输入合并但不乱序；旧写不会覆盖新写；恢复后再改正常。
- **beforeunload 仍不做异步写入/网络/localStorage**；只读状态/内存 `busy` 判断。
- 新增 `data-*`：根 `data-draft-persist-state`、`data-draft-revision`、`data-draft-lock-state|mode|reason`、`data-draft-tab-id`；旧 `data-draft-state/data-dirty/data-deps-*/data-saving/data-action` 全部保留；诊断 `window.__D2X_DRAFT_DIAG__ / __D2X_DRAFT_LIVE__ / __D2X_DRAFT_EVENTS__`（无正文/凭证，卸载清理）。
- **实测**（DRAFT-02 行于 `frontend-draft-concurrency-round3-final.json`）：
  - PERSIST-01：最后输入后 0/50/100/200/500ms 真实 reload：分别记录 pre 状态（dirty/saving-local/persisted）、IDB 是否已有记录、是否出现 beforeunload；**不把“未确认持久化”说成恢复成功**；未确认路径由真实 beforeunload 保护/记录限制。
  - PERSIST-02：注入 open 延迟 2s（`saving-local`）时 IDB 仍旧值；此时 reload 不显示 persisted，结果只能无草稿或 pagehide flush 落盘的新值（本次 reload 后 state=none/persist=clean/draft=null）。
  - PERSIST-03：首次 `QuotaExceededError`、第二次事务 abort → storage-error + 非阻断告警、不谎报 persisted；随后正常写成功 → persisted、告警清除。
  - PERSIST-04：防抖调到 5s 时 blur/hidden/pagehide 均 <1.5s 落盘（本次 303/399/342ms）；4 连输入+blur 最终为最新值，revision 单调 3→4，无旧写覆盖。
- **旧 16 项草稿回归**（`frontend-draft-recovery-round3-final.json`）**16/16**；schema 断言升级 v2、白名单增加 `revision/writerTabId`（未删除断言）。

---

## 3. PAGE-01/02/03：Rust 服务端 cursor 分页

### 3.1 实现（详见 `DATA2X_PAGINATION_IMPLEMENTATION.md`）

- 新 `crates/data2x-server/src/api/pagination.rs`（946 行）+ `pagination_tests.rs`（2562 行）；改 `jobs.rs`、`runs.rs`、`api/mod.rs`、`db.rs`。**未加 crate 依赖**，未改前端旧调用/权限策略（`ROUTERS`/policy 未改，只保证路由扫描器兼容）。
- **双模式**：显式 `pagination=cursor` 才走新路径；无 `pagination` → 旧响应/旧行为逐字保持（`/api/jobs` 裸数组、`/api/runs/all` `{from,to,kind,items}`、`/api/runs` 裸数组）。`pagination` 其它值 → 400 `invalid_pagination_mode`。
- **通用 cursor**（与 `web/src/lib/listPagination.ts` 金向量完全一致）：base64url(JSON `{v:1, endpoint, sort, order, fp, key}`) 无 padding；`fp` = FNV-1a 64 16hex，字段/顺序/长度前缀严格对齐 TS。金向量：jobs 默认 `0785f5872718beda`、jobFilters `36eec364d099dc66`、runs-all 样例 `43da23ca587ed42f`、runs `{keyword:"x"}` `00f6ce16c84b1a43`。
- **严格校验/错误**：limit 1..200（默认 50；0/负/>200/非整数 → 400 `invalid_limit`）；未知参数 `unknown_parameter`；cursor 坏 base64/JSON/版本/形状 → `invalid_cursor`；端点/排序/筛选指纹不匹配 → `cursor_filter_mismatch`；status/sort/order/source_id/mode/kind/keyword/date 白名单错误各自 code；`{error}` 保留，加法 `code`/`field`（503 有 `Retry-After: 5`）。
- **PAGE-01 `/api/jobs`**：`limit,cursor,keyword,status,source_id,mode,sort,order`。稳定排序 `updated_at|created_at|name COLLATE NOCASE|tables|id` + **id 同向 tie-break**；真 keyset（无 OFFSET）；`limit+1` 判 `has_more`；精确 `COUNT(*)` 同 WHERE（`total`）；`JobOut` 加法暴露 `updated_at`；`job_table` 一次 `IN (...)` 批量装载（test-only 计数：`load_job=0`、batch=1）；keyword `instr(lower(),lower())` 字面匹配（含 `#<id>` 的既有子串语义，与旧 UI `jobSearchText.includes` 一致）；failed/running 依据该 job 最近 run（MAX id）；mode slice/full；空结果 envelope。
- **PAGE-03 `/api/runs`**：`started_at|id` + asc/desc keyset，status 映射、keyword、精确 COUNT、envelope；**legacy `limit=-1/0` clamp 到 1**（修复负 limit 绕过 500 上限；正数/默认/上限 500 保持）。
- **PAGE-02 `/api/runs/all`**：新 `kind=all` = table+view+chain（legacy all 仍 table+view）；`from/to` 必填真实日历日、`from<=to`、半开 `[from, to+1day)`；status/keyword 三源下推；全局 `started_at_key DESC, rank ASC(table0/view1/chain2), id DESC, name ASC, raw_task_id ASC`；三源 keyset 分片 + 合并去重后判定 `has_more`；view 用原始 TaskId 稳定键（非数字/重复用 raw 兜底）；`total=null`；回显 from/to/kind；`kind=all|view` 无 Doris/不可达/失败 → **503 `source_unavailable`，无 items/cursor，不返回部分结果**；`kind=table|chain` 不访问 Doris。legacy 默认/限制/view 失败留空/`since/latest` 均保持。
- **迁移/索引**：`SCHEMA_VERSION=3`，v3 建 **13 个索引** + 版本行；幂等；旧库升级/重复 open/建索引失败阻塞启动有测试；`EXPLAIN` 证据见实现文档 §8。**缺口如实**：`runs/all` 的 `substr`/`replace` 表达式过滤排序未命中理想索引（扫描+临时 B-tree，功能正确；表达式索引/v4 为开放项）。
- **性能修复**：`status=failed/running` 初版 LEFT JOIN 被 SQLite 规划为 `SEARCH lr(status)→SCAN j→相关子查询`（5000 jobs/1000 failed：COUNT ~9.9s，debug HTTP 28.6s）；改为等价相关标量子查询后 COUNT **0.025s**、page 0.002s，新 exe 实测 failed 页 **0.233s**；5000-job 分页用例整体 **582.42s → 42.44s**。

### 3.2 测试/构建（最终 @550c030）

| 项目 | 结果 |
|---|---|
| 分页专项 `cargo test --lib pagination`（run4） | **19 passed / 0 failed**，42.44s（修复前 582.42s） |
| 全量 lib（含 pagination） | 首次 399/1（policy 路由扫描器被 jobs/runs 前段 `#[cfg(test)]` 截断的测试夹具问题）→ 改 `#[cfg(all(test))]` + `#[allow(clippy::non_minimal_cfg)]` → **400 passed / 0 failed / 1 ignored**（280.93s） |
| `cargo test --workspace --locked --no-fail-fast` | **exit 0；404 passed / 0 failed / 1 ignored**（lib 400 @280.93s + sec01_startup 4 @0.56s；各 bin harness 0；doc 0） |
| `cargo check --workspace --locked` | exit 0（17.65s） |
| `cargo clippy --workspace --locked -- -D warnings` | exit 0（1m04s；仅 4 个 non_minimal_cfg，已 allow 并保留 `all(test)` 让 policy 扫描不截断） |
| `cargo fmt --all -- --check` | exit 0 |
| debug exe | `target/debug/data2x.exe` mtime 23:18:06，33,478,656 bytes；QA 18877 实测 QA 冒烟通过 |

**环境注意：** 当前桌面 TEMP 存在权限异常，cargo 前设 `TEMP=TMP=data/_testtmp/rust-tmp`（环境问题，非产品问题）；另外旧 18878 服务（PID 24980）硬链接占用 cargo 构建产物导致 LNK1104，停止后全量通过。

### 3.3 真实 QA 冒烟（新后端 18877）

- `GET /api/jobs?pagination=cursor&limit=3` → 200 envelope、`has_more=true`、items 3、真实 next_cursor；
- `GET /api/jobs?pagination=cursor&limit=2&status=failed` → 200、total=3、21ms（慢查询修复后）；
- `GET /api/runs?pagination=cursor&limit=3` → 200；`/api/runs?limit=-1` legacy → 200 仅 1 条；
- `/api/runs/all?pagination=cursor&from=2026-11-20&to=2026-11-27&kind=table&limit=5` → 200；`kind=chain` → 200；`kind=all`/`view` → **503 `source_unavailable`**（QA 无 Doris，契约预期）；
- `/api/jobs?pagination=bogus` → 400 `invalid_pagination_mode`；limit=0/201 → `invalid_limit`；unknown=1 → `unknown_parameter`。

### 3.4 前端接入

- `api.ts` 增 `jobs.listCursor / runs.allCursor / runs.listCursor` 与 `ApiHttpError(status, code)`；旧方法/旧 URL 保留。
- **Runs 历史已切 cursor**：`useRunsHistory.ts`（672 行）+ `Runs.vue`：首屏/加载更多/筛选重置/Abort+generation 防旧响应/去重/失败保留旧列表并重试/`total=null` 显示“总数未知”/“已到末页”与“旧接口不支持游标翻页”区分；`kind=all/view` 503 显示显式来源不可用错误 + 重试/切表同步/切变更队列/显式旧接口入口，**不自动降级、不显示部分数据**；`kind=table/chain` 真实 cursor 工作；legacy 响应形状按天回退并明示。
- 真实 QA 前端 E2E `frontend-pagination-round3-final.json`：**20/20**（13 mock cursor + Jobs 并行 + 5 真实后端）：table 首屏 100/第二页 100 无重、status=fail 4 行、all 503 `source_unavailable`、chain 82 行、360 布局无横向溢出；`source_stable=true`、`served_stable=true`。
- **Jobs UI 未切换 cursor**（部分完成）：`Jobs.vue` 的分组/总任务视图依赖全量 `jobs` 与父子保留规则；按契约 §2.3/§6 直接切会破坏分组/搜索语义，需产品先定分组策略。本轮交付 `lib/jobsCursor.ts`（103 行）+ 8 单测及 API 方法；**不声称 Jobs UI 已分页**。下一步：确定「按组优先/平铺/每组游标」后，用 `pageList` + cursor 重写列表模型。
- 既有回归：`frontend-behavior-round3-final.json` **72/72**（legacy 69/69 + AUDIT 3/3；真实 QA new backend + 旧后端 legacy 降级路径均验证过）；`frontend-pagination` 20/20。

---

## 4. PERF-01：性能归因/修复/前后对比

### 4.1 方法与证据

- `scripts/frontend_perf_trace_round3.mjs`：Playwright 真实交互（搜索键入、状态筛选、点编辑、打开表单、目标表 T_18 搜索/选建议/列加载、切连接、编辑保存、Runs 翻页/搜索/筛选），**warmup 1 + measured 3**；n=3 报告 median/P75/P95(max)，明确区分真实/ Mock；CDP trace（9 baseline + 9 after，gzip 约 15.5MB）+ V8 CPU profile + LoAF/EventTiming/`__d2xPerf` 指标；`frontend_perf_compare_round3.mjs` 生成前后对比 JSON/MD。
- 环境：Edge 159 headless，DPR1，1440×900 + 390×844，**软件渲染 `gpu_verified=false`**（sw=SwiftShader / gpu 请求仍 WARP；不宣称真实 GPU）。
- **baseline**：`frontend-perf-baseline-round3-final.json`（9 场景 27/27；旧前端 b80b104 在仓外 `git archive` 重建 `index-BcLho6YF.js`，18879 静态+反代旧后端；采集期间主工作区被其它 agent 改动 → `worktree_clean=false/source_stable=false` 已解释，**这是 baseline 例外**；`served_assets_stable=true`）。`runs-history-table` baseline = 旧前端 + 新后端 legacy 路径。
- **after**：`frontend-perf-after-round3-final.json` @ clean **550c030**，27/27 ok，0 failures；`served index-CwvKSD9e.js`（00:15:21，sha256 `9b587a94…`）start/end 一致、与本地一致；`worktree_clean=true/source_stable=true`；临时任务清理 verified_gone。
- 对比：`frontend-perf-round3-comparison.json/.md`，`comparable=true`；旧 `frontend_performance.mjs` **未作为本轮唯一性能证据**（已修 summary warnings_count 生成器 bug，见 §6；未再以旧脚本结果代表本轮）。**旧轮 `frontend-performance-remediation-final.json` 保留但 `warnings_count=0` 为历史缺陷，本报告不再引用其 warnings 统计。**

### 4.2 根因与修复

1. **Jobs 2000 mock 首屏 O(n²)**（最重要）：`Jobs.vue` 的 `realTasks = jobs.value.filter(j => !hasKids(j.id))`，`hasKids` 每次 `jobs.value.some(...)` → 2000² 次 Vue reactive proxy 读；trace 显示 `/api/jobs` 到达后 **13.3s `RunMicrotasks`**（script 13.33s / style 0），不是 API 等待。修复：`kidsByParent` Map + `parentIds` Set 一次遍历、`stats` 单遍、`pickerCandidates` Set；`load()` 5 个 API 改为 `Promise.allSettled` 并行 + `loadSeq` 防晚到覆盖。
2. **Runs 历史旧路径多次串行 `/api/runs/all`** + 全量 DOM：切 cursor（每批 1 请求、服务端筛选、Abort/generation、去重）+ 移除重复请求；API 数量 17→13，load API wait 1689→225ms（-86.7%），JS heap 29.33→8.27MB（-71.8%）。**残留：keyword 搜索仍 1677ms / INP 816ms**（服务端筛选后 100 行重渲染 + 240ms 防抖 + 呈现延迟，主线程 LT max 514ms；非 API），未达 good 200ms；后续窗口化/虚拟列表/输入防抖（本轮未擅改）。
3. **JobForm 打开/保存**：clean 下全部回落/优于 baseline；preliminary 中偏慢是并发负载假象（见 notes）。
4. **后端**：jobs failed/running COUNT 慢查询修复（§3.1）；5000 数据集测试 582s→42s。

### 4.3 bc7da70→550c030 最终轮前后（median，n=3）

| 场景/指标 | baseline | after（550c030） | 变化 |
|---|---:|---:|---:|
| Jobs 2000 mock load | 16579ms | **2099ms** | **-87.3%** |
| Jobs 2000 mock LongTask max | 12946ms | **249ms** | **-98.1%** |
| Jobs 2000 mock LoAF blocking max | 13216.6ms | 377.8ms | -97.1% |
| Jobs 2000 mock search / status | 2172 / 1075ms | 956 / 176ms | -56.0% / -83.6% |
| Jobs 2000 mock INP | 704ms | **184ms** | -73.9% |
| Jobs 2000 mobile load / LT max | 16346 / 11721ms | **1303 / 252ms** | -92.0% / -97.9% |
| Jobs real(123) load / search / status | 3822 / 3328 / 904ms | 2206 / 1081 / 97ms | -42.3% / -67.5% / -89.3% |
| Jobs real INP / LT max | 2080 / 1327ms | 416 / 580ms | -80.0% / -56.3% |
| job-open 点编辑→表单 ready / 关闭 | 4529 / 1451ms | **2453 / 416ms** | -45.8% / -71.3% |
| tables-search open / picker→建议 / 选建议 / 列加载 | 3898 / 2256 / 1245 / 1126ms | **2429 / 974 / 245 / 661ms** | -37.7% / -56.8% / -80.3% / -41.3% |
| tables-search INP / LT max | 1048 / 843ms | 416 / 520ms | -60.3% / -38.3% |
| target-switch open / 切 999 | 4477 / 250ms | **2229 / 83ms** | -50.2% / -66.8% |
| edit-save open / 保存→回列表 | 7043 / 4635ms | **2485 / 1674ms** | -64.7% / -63.9% |
| edit-save INP / LT max | 760 / 1265ms | 360 / 499ms | -52.6% / -60.6% |
| Runs table load / load-more 1..5 | 5966ms / 2826,1582,2840,2629,2400 | **2445ms** / 998,814,455,501,665 | -59.0% / 各批 -48~-84% |
| Runs table keyword / status | 3520 / 1439ms | 1677 / 829ms | -52.4% / -42.4% |
| Runs table INP / LT max / total | 1272 / 1476 / 8100ms | **816 / 514 / 3613ms** | -35.8% / -65.2% / -55.4% |
| Runs table API 数 / load API wait / JS heap | 17 / 1689ms / 29.33MB | **13 / 225ms / 8.27MB** | -23.5% / -86.7% / -71.8% |

**Runs kind=all 语义告警：** QA 无 Doris → 新后端 `kind=all` 503 `source_unavailable`，after 只到错误态（load 约 1.5s、无列表、无部分数据），**不可与 baseline kind=all 成功态对比，不是性能回归**；性能对比看 `runs-history-table`。

**限制：** 真实 GPU / 真实手机硬件 / 真实 Doris / 真实用户 P75 未验证；n=3 实验室数据，跨轮绝对数值有噪声（三轮 clean 结果 notes 有记录）；软件渲染；Runs 搜索 INP 仍差；不把视觉指标当性能证据；不将“长任务/LoAF warning 多”作为已全面达标。

---

## 5. COMP-01：JobForm 剩余逻辑模块化（未完成，如实）

**本轮没有完成指南要求的 `useJobDependencies / useJobValidation / useJobSave / useJobLeaveGuard` 拆分。** 时间/稳定性优先级选择了先关闭 DRAFT/PAGE/PERF/EVID；未把已有拆分冒充本轮 COMP-01。

- 现状：`JobForm.vue` **3149 行（总行数，含空行）**（本轮 DRAFT-01/02 集成 +约 296 行；上一轮报告写 2724 是「非空行」口径错误，已纠正）。已在上轮抽出的 `jobDraft.ts`（本轮总行 790；上轮报告 655 是 non-empty）、`useJobDraftRecovery.ts`（1084；上轮报告 582 是 non-empty）、`jobDraftRepository.ts`（600）仍在；本轮新增 `draftCoordination.ts`（808）等并发模块。
- 本轮期间出现的真实回归（JOB-SAFE-08/09/16）**已修**：依赖读取失败被跳过/试跑失败等“主体保存成功但留在页面”的部分成功保存，不再释放写入权/进入 blocked saved-self；新建/复制试跑失败时把锁迁移到新 `job:<id>`。见 `useJobDraftRecovery.ts` clear 分支 `completeSave` 判定；job-safety 19/19。
- 本轮没有新增 JobForm 组件级测试 harness（Job Safety 19 项覆盖大部分关键路径；但 COMP-01 要求新增/补组件级测试后按职责拆）。**未拆原因：** 在 DRAFT 并发状态机刚变更后立即做 3000 行组件的四向拆分风险大、时间不足；不为行数而拆。
- **下一步（未做）：** 先固定 JobForm 组件测试（mock API；覆盖新增/编辑/复制、page/dialog、主体成功+依赖失败/跳过、试跑失败、快速路由切换）；再按 `useJobDependencyLoad`、`useJobSave`、`useJobValidation`、`useJobLeaveGuard` 抽出纯/组合函数，禁止 4 个巨大文件复制。

---

## 6. EVID-01：证据一致性与行数/摘要修复

### 6.1 工具

- `scripts/build_frontend_evidence_manifest.mjs`（由 spec 生成 manifest：code/evidence head、源码指纹、evidence SHA/摘要、截图计数、源码总行数、CI/真实环境/开放项）；
- `scripts/frontend_evidence_consistency.mjs`（机器核对摘要 vs 明细、文件 SHA、commit/fingerprint、clean=空 diff/untracked、行数/报告 claim、CI 与真实环境声明；支持 `--report= --json= --strict`）；
- `scripts/lib/evidence-common.mjs`；负向 fixtures：14 个（hash/summary/line/worktree/CI 假跑/claim 文本/值/把 mock 当 real/evidence_head/截图数等）全部按预期 fail；round2 重建复核 7 failures（perf warnings_count + 6 条行数声明），已在本轮修正口径；
- **`frontend_performance.mjs` 生成器修复**：`failures/warnings` flatten 原在 `report.summary` 之后，导致 `summary.warnings_count=0`；已提前 flatten（仅汇总顺序，+3 行），不改场景/阈值/告警。旧 round2 JSON 未手改，本轮不再引用其 warnings 字段。

### 6.2 旧报告不一致（已查清，不掩盖）

1. `JobForm.vue` 上轮报告 **2724** 行实为**非空行**；实际总行数 2853（@514ad58）；本轮 3149。`jobDraft.ts` 旧报 655 实为 non-empty（total 722@514ad58；本轮 790）；`useJobDraftRecovery.ts` 旧报 582 实为 non-empty（total 610@514ad58；本轮 1084）。→ 本轮所有统计统一 **总行数（含空行，机器读取）**；旧报告保留历史不改。
2. `frontend-performance-remediation-final.json` 的 `summary.warnings_count=0` vs 57 warnings：生成器 bug 已修；本轮新证据由修好的脚本/新 perf 流程生成（本轮不将旧 perf JSON 作为有效汇总）。
3. 旧 `frontend-remediation-final.json` 的 `evidence_git_head` 写的是 514ad58（运行时代码状态），但 evidence/report 实际提交在 b80b104；本轮 manifest 拆分 `code_head` / `evidence_head`（后者 pending，待证据提交后由交付消息给出）。
4. 旧轮 `frontend-audit-final.json` 等保留；本报告所有数字引用 `*-round3-final.json`。

### 6.3 本轮机器核对

- 13 份 `*-round3-final.json`：`git_head=550c030…`、`worktree_clean=true`、`source_stable=true`；除 baseline 外同一 `source_fingerprint`（manifest/checker 输出为准）。
- 报告行数 claim 与 manifest `source_line_counts[].total_lines` 逐条一致；截图计数（75 路由/弹层 + 18 overlays + 6 review = 99）与目录实际一致；evidence SHA-256 全对；summary 派生一致（audit 的 total 为运行时断言计数不可从明细重算 → checker 记 warning，见 §6.4）。
- **checker 结果：** `frontend-evidence-consistency-round3-final.json`：**OK，exit 0；checks=221 passed=211 failed=0 warnings=6 pending=1**。可接受 warning：`audit:total-not-derivable`（runtime 断言无逐条明细）、pagination/review 的 generic-kind 提示、`perf_after` 无 exit_code（脚本无退出码字段；失败数另有派生）、`evidence-head:pending`（证据提交前 SHA 不预填）及对应 pending-warn。
- **兼容归一（不改测量值）：** `frontend-perf-trace-round3` 的 source 指纹/空 diff/空 untracked 字段嵌套在 `source{}`/`source_end{}`；为让通用 checker 按同一口径核对，本轮仅把这 5 个**同值**字段镜像到 perf-after JSON 顶层（`_schema_note` 说明，未改任何场景/数字/判定）；baseline 文件作为 `extra_artifacts` 保留（显式 baseline 例外，不作为基线证据参与 binding 比对），其 SHA/存在性仍被校验。

---

## 7. CI-01：按用户指令未改

- 用户明确「GitHub action 不用改」。本轮**未改**任何 `.github/**`、`frontend-quality-ci-pending.yml`、本地 `ci-workflow-pending` 分支；没有新 GitHub Actions 运行。
- 现状保持：`code_head` 无 `.github/workflows`；workflow 草稿仍在 `docs/audit/frontend-quality-ci-pending.yml`，本地 `ci-workflow-pending` 仍 `9af45a2`；token 仍无 workflow scope。**CI-01 未关闭，不声称已运行。**
- 本轮新增的 E2E/回归脚本与 manifest/checker 已在本地实际运行；它们不替代 Actions。

---

## 8. 测试与门禁（最终 @550c030）

| 命令/套件 | 结果 |
|---|---|
| `cd web && npm test`（vitest） | **24 files / 350 tests passed**，exit 0 |
| `cd web && npm run check`（vue-tsc --noEmit + eslint .） | exit 0；typecheck 0 errors；lint **0 errors / 147 warnings**（历史 `any`，未清） |
| `cd web && npm run build` | exit 0；最终 dist `index-CwvKSD9e.js`（195.04KB / gzip 70.68KB）、JobForm `JobForm-DCmbPKDs.js` 170.25KB；served 与 local 一致 |
| Rust `cargo fmt --all -- --check` | exit 0 |
| Rust `cargo check --workspace --locked` | exit 0（17.65s） |
| Rust `cargo test --workspace --locked --no-fail-fast` | **exit 0；404 passed / 0 failed / 1 ignored** |
| Rust `cargo clippy --workspace --locked -- -D warnings` | exit 0 |
| `frontend_audit.mjs --auth-base … --qa-allow-unreachable-doris` | **735/735 assertions，0 failures，76 warnings**；70 route checks + 8 auth steps；75 截图；HTTP 1036 req/1018 resp；4xx 80 / 5xx 20 全部精确 allowlist 100；failed 0；canceled 19；page_errors 0 |
| `frontend_behavior.mjs --qa-allow-unreachable-doris=1` | **72/72**（legacy 69/69 + audit 3/3）；HTTP 399 req/395 resp；4xx 18 / 5xx 6 全部 allowlist 24；failed 0；mocked 43；console unexpected 0；pageerrors 0；warnings 1（`qa-doris-mv-list` 未命中） |
| `frontend_job_safety.mjs` | **19/19**，exit 0 |
| `frontend_draft_recovery.mjs` | **16/16**，exit 0（leftover 0） |
| `frontend_draft_concurrency.mjs` | **14/14**，exit 0（beforeunload 6/6，leftover 0） |
| `frontend_pagination_round3.mjs --real-cursor=1` | **20/20**（13 mock + Jobs 并行 + 5 真实后端），exit 0 |
| `frontend_visual_metrics.mjs` | **70/70**；contrast 0 / touch 0 / h1 missing·dup 0 / align 0 / overflow 0；desktopCompactControls=199（informational） |
| `frontend_visual_metrics_selftest.mjs` | **5/5 场景，21/21**，exit 0 |
| `frontend_audit_selftest.mjs` | **17/17 场景，66/66**，exit 0 |
| `frontend_review_checks.mjs` | **80/80**，exit 0（6 张筛选三态截图） |
| `frontend_capture.mjs` | **18/18**，exit 0（18 overlay 截图） |
| `frontend_perf_trace_round3.mjs --phase=after` + compare | **27/27**，0 failures；`comparable=true`；见 §4 |

**审计 warning 解释：** 76 = 70 个 `<12px` 微标签 + 5 个 ellipsis 记录（均有完整值/title）+ 1 个 `POST /api/diag/jank` 在导航切换时的 `net::ERR_ABORTED`（按取消记录，不计失败；`requestfailed_failed=0`）。

**Allowlist 变更（仅新增 1 条精确 QA Doris 规则）：** `qa-doris-runs-all-cursor`（kind=qa_unreachable_doris；仅 `--qa-allow-unreachable-doris` 启用；GET `/api/runs/all` + 503 + body `"code":"source_unavailable"`；audit 命中 10、behavior 命中 2；其它 5xx/旧缺口仍 fail）。另 `frontend_audit.mjs` 将“点击退出→登录页”过渡标为 `unauth`（此前退出时 diag beacon 401 在 `authed` 相位被误报；登录后到点击退出前的 401 仍失败）。**没有扩大为任意 4xx/5xx 放行，也没有降断言/改 warning。**

---

## 9. 行数统计（统一：总行数含空行；与 manifest/checker 一致）

| 文件 | 总行数 |
|---|---:|
| web/src/components/jobs/JobForm.vue | 3149 |
| web/src/lib/jobDraft.ts | 790 |
| web/src/lib/useJobDraftRecovery.ts | 1084 |
| web/src/lib/jobDraftRepository.ts | 600 |
| web/src/lib/draftCoordination.ts | 808 |
| web/src/views/useRunsHistory.ts | 672 |
| web/src/views/Jobs.vue | 1772 |
| crates/data2x-server/src/api/pagination.rs | 946 |
| crates/data2x-server/src/api/pagination_tests.rs | 2562 |
| scripts/frontend_draft_concurrency.mjs | 1384 |
| scripts/frontend_pagination_round3.mjs | 1208 |
| scripts/frontend_perf_trace_round3.mjs | 1665 |

（上轮报告中 JobForm 2724 / jobDraft 655 / useJobDraftRecovery 582 为非空行口径，已废弃；见 §6.2。）

---

## 10. 未完成、未验证与风险

**未完成/外部阻塞**
1. **CI-01 未做**：用户要求本轮不改 GitHub Actions；无 workflow 进 main、无 Actions run。
2. **COMP-01 未完成**：JobForm 剩余四类逻辑未拆；见 §5。
3. **Jobs UI 未切 cursor**（部分完成）：总量/分组视图前置决策；Runs 已切。
4. **真实 HANA/Doris 未验证**：QA 无可用 Doris；`kind=all/view` 503 是契约 fail-closed；view 的 Rust keyset/合并仅 fake 单测覆盖，真实 Doris `tasks()` SQL/CAST/下推未真机测；`runs/all` 表达式过滤排序未命中理想索引（开放项）。
5. **真实 GPU 未验证**（软件渲染 gpu_verified=false）；真实移动硬件/物理触屏/中文 IME/屏幕阅读器/Safari/Firefox 未验证；人工主观看图未做（无图像输入）；真实用户 P75/RUM 未验证。
6. **残留性能**：Runs 搜索 INP 816ms、主线程重渲染仍超 good 200ms；长任务/LoAF 高值场景仅诊断，不宣称生产达标。
7. 历史 `any` 147 warnings 保留（新代码无新增）；JobForm 仍 3149 行。

**已披露的边界/风险**
- 草稿：不保证强杀/断电/配额满零丢失；pagehide best-effort；接管前 GET 后 PUT 前 TOCTOU 依赖既有服务端冲突；弹框冲突基线来自 `props.job` 列表快照。
- 分页：`name` 排序 NOCASE（非拼音）；`#id` 为既有子串语义（`#42` 命中 42/420../4200.. 共 111，产品/旧 UI 一致）；HMAC 未做；并发写导致 cursor/total 漂移未强一致；用户行隔离现状全局共享（无 owner 模型）；legacy `limit=abc` 现在 JSON 400（旧纯文本 400）；`since/latest` 不支持新 cursor。
- 性能：`runs-history` kind=all QA 503 错误态不参与前后对比；baseline 非同 clean 指纹（已解释）；n=3 实验室噪声；前后端组合在 baseline 中使用旧后端，after 新后端；不把跨轮绝对值当精确因果。
- 审计：76 warnings；`audit.total` 为运行时断言计数无逐条明细（checker 仅能核对和）；行为/视觉的 Mock 分类由 verification 声明+人工核对，checker 不能替代来源审查。

---

## 11. Git / 交付索引

**提交（main，均已 push 至 origin）**
- `a9d39e9` — round3 功能代码（草稿并发/持久化、Rust cursor、Runs 前端、性能修复、pagination/perf/evidence 脚本、单测）
- `7185ed8` — pagination 文档/全量门禁、`#[cfg(all(test))]` policy 扫描兼容、perf 脚本 excludes
- `bc7da70` — audit harness 退出登录阶段相位修正
- `550c030` — 最终功能修复：部分保存（依赖跳过 / 试跑失败）保持草稿写入权（JOB-SAFE-08/09/16 回归修复）
- evidence commit — 本报告 + `*-round3-final.*` 证据/截图/对比/traces/manifest/checker（最终 HEAD 见交付消息）

**本轮新增/更新主要交付**
- 报告：`docs/audit/DATA2X_FRONTEND_REMEDIATION_ROUND3_FINAL_REPORT.md`
- 分页：`docs/audit/DATA2X_PAGINATION_IMPLEMENTATION.md`、`crates/data2x-server/src/api/pagination.rs`、`pagination_tests.rs`、`jobs.rs/runs.rs/db.rs`、`web/src/api.ts`、`lib/runs.ts`、`lib/jobsCursor.ts`、`views/Runs.vue`、`views/useRunsHistory.ts`
- 草稿：`web/src/lib/draftCoordination.ts`、`draftBroadcast.ts`、`jobDraft.ts`、`jobDraftRepository.ts`、`useJobDraftRecovery.ts`、`components/jobs/JobForm.vue`、`JobDraftBanner.vue`、`components/JobDialog.vue`、单测 6 文件、`scripts/frontend_draft_concurrency.mjs`
- 性能：`scripts/frontend_perf_trace_round3.mjs`、`frontend_perf_compare_round3.mjs`、`docs/audit/frontend-perf-baseline-round3-final.json`、`frontend-perf-after-round3-final.json`、`frontend-perf-round3-comparison.json/.md`、`frontend-perf-traces-round3/`（18 gz）
- 分页/对比/证据脚本：`scripts/frontend_pagination_round3.mjs`、`frontend_evidence_consistency.mjs`、`build_frontend_evidence_manifest.mjs`、`lib/evidence-common.mjs`、`scripts/lib/http-audit.mjs`（QA cursor 503 精确规则）、`scripts/frontend_audit.mjs`（退出相位）
- 证据：`docs/audit/frontend-*-round3-final.json`（13 份）、`frontend-screenshots-round3-final/`（75+18=93 张）、`frontend-review-screenshots-round3-final/`（6 张）、`frontend-remediation-round3-final.json`（manifest）、`frontend-evidence-consistency-round3-final.json`（checker）
- 修改的旧文件：`scripts/frontend_performance.mjs`（summary 聚合顺序修复）、`scripts/frontend_audit.mjs`、`scripts/lib/http-audit.mjs`、`scripts/lib/audit-meta.mjs`（round3 证据排除 + 所有 evidence 输出默认不进源码指纹）、`scripts/frontend_behavior.mjs`（P3-03 异步等待）、`scripts/frontend_draft_recovery.mjs`（兼容 v2）

**未改变：** `crates` 业务/权限策略表（只增分页实现；policy.rs 无改）、生产部署/DB、`.github/**` 与 CI 文件、旧 `*-final` 证据/报告/截图（均保留）。

**QA 清理：** 最终 `/api/jobs` 应为 123 种子（无 `qa_*` 临时任务）、models 0、contracts 0；临时 auth 18888 已停并删除目录；QA 18877 停/留按最后状态（不部署）。

---

## 12. 完成定义核对（对应任务书 §10）

- 不允许只交计划：DRAFT/PAGE/PERF/EVID 有代码、单测、真实 E2E/审计证据；未完成项（CI/COMP/Jobs UI 全切）明确列出，不标完成。
- 不允许假绿：未放宽断言/未降低阈值/未扩大 allowlist（新增 1 条精确 QA Doris 503 规则；selftest 正反验证）；未手改 evidence JSON；旧 perf bug 修生成器。
- 真实 Doris/GPU/触屏/读屏保持未验证；无生产部署；无 Actions 伪造链接（未运行）。
- 源码/证据绑定：最终功能 SHA `550c030`；所有 round3 证据 clean @ 550c030；baseline 例外已解释；manifest/checker 机器核对。
