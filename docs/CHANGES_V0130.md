# 0.13.0：资源队列与 04:00 维护窗口（2026-12-31）

## 问题

2026-12-30 04:00 对账只有 VBAP 差 +1034 行（容差 1000，只超 34 行），`--sync` 建好
`刷新·VBAP / VBAP__probe` 后触发运行被服务端资源闸门拒绝：

```
触发失败 400 {"error":"排队中：hana://…/saphanadb → doris://…/sapdata
正被 run #41231（03:50:02 起）占用，本次跳过"}
```

根因不是数据，也不是探针失败：

- 资源闸门按「真实源端实例 + 目标 Doris 库」互斥（`engine/resource.rs`），同一对连接
  上一个任务跑着，其它任务只能被拒；
- 以前 `runner::start_with` 抢不到锁就直接 `bail!("排队中…本次跳过")`，手动/补数触发
  立刻 400；定时任务靠 `scheduler` 内存里的 `pending` 重试，重启即丢；
- 04:00 的每小时任务（179 VBAK :00、180 VBAP :02…）按 cron 正常触发，和 04:00 的
  对账补数抢同一把锁，补数没有任何优先权。

## 修复：持久化资源队列 + 维护窗口

1. **run 表新增 `priority`、`tables`**（schema v5）。所有触发（手动/定时/变更队列/补数/
   失败单表重跑）都先落 `run(status='PENDING')` 并返回 run_id；同一任务已有 RUNNING/
   PENDING 时本次触发跳过，不重复入队。
2. **派发器 `runner::dispatch_pending`**（`all`/`executor` 角色启动，每秒一次，运行结束
   也立刻触发下一次派发）：按 `priority DESC, id ASC` 取 PENDING，按当时任务配置重算
   资源键，原子抢 `resource_lease` + 进程内 gate + 并发位，成功后把 run 置 RUNNING 并
   启动执行。进程重启后 PENDING 仍在库里，会继续被派发。
3. **优先级**：`0` 普通（定时/手动/队列/回填），`100` 维护/补数（`refresh_table.py`
   传 `priority=100`）。旧脚本建的 `刷新·*` 任务名也视为维护任务。
4. **维护窗口 `DATA2X_CRON_QUIET`**（默认 `04:00-05:00`，`off` 关闭）：窗口内派发器
   只放行维护任务，普通 PENDING 留在队列；`tick_chains` 在窗口内不发起新的变更队列。
   调度器照常把到点的每小时任务入队（PENDING），窗口结束后 FIFO 执行；03:50 已开跑的
   任务会先跑完，补数的高优先级运行随后插到队首。
5. **API**：`POST /api/jobs/{id}/run` 支持 `tables`（只跑指定 job_table）与 `priority`；
   资源忙时返回 run_id（PENDING）而不是 400。`POST /api/runs/{id}/stop` 也能取消
   PENDING 的运行。
6. **调度器**：去掉「同组/资源忙就进 scheduler pending」的旧逻辑；同一任务 RUNNING/
   PENDING 时本周期直接跳过。资源竞争统一由队列解决。

## 补数脚本顺带修掉的数据风险

`refresh_table.py` 原来不分口径都走「探针表灌数 → 校验 → `ALTER TABLE T REPLACE WITH
TABLE T__probe`」。对带 WHERE 的窗口任务（如 VBAP 近 3 个月）探针表只有约 32.9 万行，
而 Doris 线上 VBAP 是 512.9 万行（含历史）；一旦换表会把约 480 万行历史数据删掉，而行数
校验拿 HANA 同 WHERE 的 32.9 万行对比会通过，`--max-table-rows` 也按 HANA 过滤后行数
判断、拦不住。

修复：

- `refresh_table.py` 识别带 `where_condition` / `link_table` / 非 `full` 模式的任务，
  不做整表 REPLACE：
  - 原任务开了安全的 `delete_before` / 关联主表 / `truncate_before` 时，改走「原任务
    单表原位重灌」：`POST /api/jobs/{源任务}/run {"tables":[该表id],"priority":100}`；
  - 没有删除语义（或子查询 WHERE 会被 runner 的 DELETE 保护拒绝，例如线上 job 180
    VBAP）时，走「探针表只灌窗口 → 校验 → 按同一 WHERE `DELETE` 线上窗口旧行 →
    `INSERT INTO T SELECT * FROM 探针` → 复核行数」；探针表用 `CREATE TABLE LIKE T`
    建，保证同结构；窗口外历史行一行不动；
- 只有 WHERE/关联为空且 `load_mode=full` 的任务才允许探针表 + REPLACE，并在换表前
  再做一次断言；
- 触发运行遇到「正在运行/排队中」的 400 会等待重试（`DATA2X_QUEUE_WAIT_SECS` 默认
  1800 秒），不再立即判失败；触发失败时清理空探针表和诊断任务；
- `verify_sync.py` 的日志文案修正：`Doris 比 HANA 多/少 N 行`（原来一律写「缺 +N」）。

## 部署注意

- 需要重建服务端镜像/二进制（schema v5 自动迁移，旧数据保留）。
- 容器 crontab 仍是 04:00 对账；维护窗口默认值已写进 `docker-compose.yml` /
  `docker-compose.split.yml` 和代码默认，三方一致。
- 拆分部署时请同时升级 control 与 executor：旧执行器仍会直接拒绝而不是排队，
  旧刷新脚本也没有 `priority=100`（但 `刷新·*` 任务名仍会被识别为维护任务）。

## 部署记录（2026-12-31 02:23–02:24 CST）

- 本机构建：`data2x:0.13.0`（`release_14059.py --skip-frontend --tag 0.13.0 --no-deploy`），
  导出包 `data/data2x-0.13.0.tar`（222.4 MB）。
- 切前备份（140.59）：
  - 数据库在线备份 `/data/data2x/data2x.db.bak-pre-0.13.0-20261231-015126`（101 MB，0600）；
  - 旧 quadlet / `internal.env` 备份 `/data/data2x/backup-pre-0.13.0-20261231-015126/`（0700）；
  - 旧镜像：control `20261227-login-lgd`，executor/dataapi/modeling `20261224-notify-boundary`，
    notify `20261224-notify-crate`。
- 切前 smoke（不碰线上库）：用上述 DB 副本 + `.d2xkey` 起一次性 all 容器（端口 18787、
  `DATA2X_ENABLE_CRON=off`）→ `/api/health` 返回 `ok:true, version:0.13.0`；
  副本 `schema_migration` 版本 5，`run.priority` / `run.tables` / `idx_run_queue` 就位；
  镜像内 `tools-runtime/refresh_table.py`、`verify_sync.py`、`/etc/data2x/crontab`
  的 sha256 与本机一致。
- 生产切换：`deploy_14059.py --tag docker.io/library/data2x:0.13.0 --skip-upload --topology split`；
  五个 unit 的 `Image=` 全部为 `data2x:0.13.0`，`/etc/data2x/internal.env` 含
  `DATA2X_CRON_QUIET=04:00-05:00`；五个容器 healthy，`/api/health` 返回 `version:0.13.0`，
  `/api/health/deps` 四个依赖全绿；生产库已迁到 schema 5。
- 切前确认 02:00 小时波次已跑完（00–23 分任务全部有运行，active=0）才重启；
  切后 02:29–02:31 的 `LFA1/T005U/底表-ZTBI_PD_267/266/CABN` 等 cron 运行全部
  `SUCCEEDED`（priority=0），证明新队列/派发链路与旧调度正常衔接。
- 04:00 维护窗口在切后首个 04:00 自动生效（每天 04:00–05:00，可在
  `internal.env` 用 `DATA2X_CRON_QUIET` 调整或设 `off`）。

## 首次 04:00 维护窗口实测（2026-12-31 04:00）

- 04:00 对账时 03:50 的日兜底 `#170 ACDOCA` 已占用资源闸门（03:50:10–04:02:55），
  但 04:00–04:59 到点的一批每小时任务（`#179–#190`、`#201`、`#382–#392` 等）都没有
  在窗口内执行：它们以 `PENDING` 入队（`started_at` 是入队时间），全部等到 05:00 后
  才由派发器启动，05:00–05:23 陆续 `SUCCEEDED`；说明维护窗口与持久化队列按设计生效。
- 但对账补数这次失败在下一步：VBAP 是 `UNIQUE KEY(MANDT,VBELN,POSNR)`，job 180 每小时
  正常 upsert 成功；线上 Doris 总行数 5,137,728、近 3 个月窗口 337,440，而 HANA 窗口
  336,377，多出的 1,063 行是 HANA 已删/移出窗口而 Doris 还留着的陈旧行（不是重复追加）。
  job 180 既没开 `delete_before` 也没开 `truncate_before`，上一版的新保护按预期拒绝了
  追加式重跑，导致 `verify_sync --sync` 退出 2（对账连续失败 2 次）。
- 追加修复：过滤任务在没有安全删除语义时改走「探针窗口 → DELETE 窗口旧行 → INSERT 探针
  灌回」，不再依赖任务自身的 `delete_before`；已在 Doris 用临时表验证
  `DELETE ... WHERE IN (SELECT ...)` 与 `INSERT SELECT *` 可执行。镜像标签 `20261231-r2`
  发布此脚本修复（Rust 二进制仍是 0.13.0）。
- r2 部署与线上修复（2026-12-31 07:23–07:30 CST）：
  - 140.59 五个 unit 切到 `docker.io/library/data2x:20261231-r2`，全部 healthy，
    `/api/health` 仍报 `version: 0.13.0`；镜像内 `refresh_table.py` sha256 与本机一致
    （`dde76116…`）；
  - 在 `d2x-control` 内手动执行 `refresh_table.py VBAP --job 180 --replace`：
    探针 `VBAP__probe` 灌入 **336,373** 行（与 HANA 同口径完全一致，40 s）→ 区间校验通过
    → 按同一 WHERE 删除线上窗口旧行 → 从探针灌回 → 复核 Doris 窗口 336,373 / HANA
    336,373 → 删除探针表和诊断任务，exit 0；
  - 线上 VBAP 总行数 **5,137,728 → 5,136,661**（净减 1,067 行陈旧窗口行，约 480 万
    历史行未动）；探针表残留 0、`刷新·VBAP` 诊断任务残留 0；
- 完整 18 张只读对账：**18 张 0 张不一致，exit 0**（VBAP 差 0、JCDS +999、AUSP +4213
  等均在 `max(1000, 行数/500)` 容差内）。`/data/_verify_sync.md` 已恢复为 18 张完整报告。

## 对账范围扩到全部启用任务（2026-12-31 07:40–08:00）

- 根因：`verify_sync.py --jobs` 默认值和容器 crontab 写死了 18 个任务号；平台实际有
  **96 个启用任务 / 96 条表配置 / 88 张不同目标表**。18 张是可见子集，不代表其余 70 张对齐。
- 改为 `--jobs all`（默认）：从 `/api/jobs` 读取所有启用且带表的任务；同一张目标表被多个
  任务按不同 WHERE 维护时，每个任务口径分别对账（日志/报告用 `表名#job号` 区分，
  `unresolved_after_sync` 也按 (job, 表) 判重，不再互相覆盖）。
- 口径按每个任务自己的 WHERE：`MANDT='800'`、2025/2026、近 3 个月窗口等既定条件原样使用；
  不再用无 WHERE 的全表 `count(*)` 去推算“历史缺口”（全表差多少不参与对账判断）。
- 源/目标类型补齐：`/api/connections` 取源连接 kind——HANA 用双引号 `"schema"."table"`，
  MySQL（SRM 表）用反引号 `` `schema`.`table` ``；Doris 目标按任务 `target_db`
  限定（`SAPDATA` 87 个任务、`SRMDATA` 9 个 SRM 任务），不再硬编码 SAPDATA。
- `_d2x_params.to_doris()` 补 HANA `||` 字符串拼接 → Doris `CONCAT(...)`（只在单引号外改写）。
  原先 ACDOCA job168 的 `GJAHR || POPER` 在 Doris 被当逻辑 OR，同口径计数从 1,335,853
  错算成 36；修后 Doris 与 HANA 都是 1,335,853（CONCAT 版本耗时 4.3 s）。
- 容差按任务频率：小时/日内多次 0.2%、每天固定时刻 0.5%、周/月任务 1%，下限 1000 行。
  这是为了让周任务（如 PRCD_ELEMENTS#191，周日 05:20 全量，4986 万行）在周内自然漂移
  不被判成每天失败；不改变计数口径，也不改变 `--max-table-rows 2000000` 只报不补。
- 大表计数实测（只读）：HANA 全表 `count(*)`：BSEG 101,216,803 行 11.9 ms、ACDOCA
  184,625,801 行 9.3 ms、PRCD_ELEMENTS 75,149,348 行 8.3 ms；带各自 WHERE 的 HANA
  计数最慢是 ACDOCA job168 的 1.61 s。Doris 侧最慢是该口径（正确 CONCAT）的 4.33 s。
  96 个任务口径全量只读对账主流程约 10–16 秒。
- 全量只读试跑（临时目录脚本，不动线上）：96 个口径 **93 OK / 3 个差异 / 0 ERROR**：
  `ZTMM31 +10,781`、`LIPS#385 +1,692`、`PRCD#431 +3,762`（都 <200 万行，可自动窗口内修）；
  `PRCD#191 −127,116` 按周任务 1% 容差通过（周内正常滞后）。
- 脚本同时把 `refresh_table.py` 的 Doris 表引用改成按任务 `target_db` 全限定，并让源端计数
  支持 MySQL 源，避免以后 SRM 表（`SRMDATA`）补数时查错库/错表。
- 镜像标签 `20261231-r3` 发布上述脚本与 crontab 默认 `--jobs all`。
- r3 已部署到 140.59 五服务（全部 healthy，`/api/health` `version: 0.13.0`），镜像内
  `verify_sync.py` / `refresh_table.py` / `_d2x_params.py` / crontab 的 sha256 与本机一致；
  `internal.env` 未设置 `DATA2X_VERIFY_JOBS`，cron 走默认 `all`。
- 2026-12-31 07:55 在生产 control 容器实跑 `verify_sync.py --jobs all --sync
  --max-table-rows 2000000`：96 个口径 15 秒，3 个差异（ZTMM31 +10,781、LIPS#385 +1,692、
  PRCD_ELEMENTS#431 +3,762）全部自动窗口内原位修复成功，修后分别 86,651 / 350,813 /
  1,604,098 与 HANA 完全一致；`补数后未解决：0 个`，exit 0。全量报告已写到
  `/data/_verify_sync.md`（96 行 + 补数结果）。

## 审计整改：队列并发与拆分部署（2026-12-31 后续）

本节对应审计报告 `reports/DATA2X_DSH_Skills_Compliance_Audit_20261231.md`
第 6.1 节 BE-01~BE-08、BE-10 与 DB-03 的后端修复。**未在生产演练回滚**；
下面的升级/回滚步骤是经过代码与隔离库验证的受控操作说明。

### 行为变化

1. **手动停止（BE-01）**：`POST /api/runs/{id}/stop` 先把所有非终态 `run_table`
   的 `(id, st_job_id)` 收集起来，再下发 native cancel / SeaTunnel stop，最后统一
   改状态（BE-07）。runner 收到 `STOPPED` 后会**有界等待底层原生线程 done**
   （默认 30 秒，`DATA2X_STOP_WAIT_SECS` 可调）；未确认退出前继续持有进程内 gate、
   `resource_lease`、并发位与 running 标记，不派发同资源的下一任务。租约清理逻辑
   对 `STOPPED` 的运行保留未过期租约（等自然过期或确认退出后 `release_run` 删除），
   不再提前删锁。
2. **拆分部署（BE-02）**：`backfill` / `reconcile` 发起同步统一走
   `remote::start_sync`（尊重 `DATA2X_EXECUTOR_URL`）。`dispatch_pending` 与
   `start_with_priority` 增加角色门禁：只有 `all` / `executor` 且未配置
   `executor_url` 的进程才在本地抢租约/执行；control 等角色只入队并通过
   `POST /internal/sync/wake` 唤醒 executor（executor 后台仍每秒轮询兜底）。
   对账写模式（`fix_extra`/`fix_missing` 且非演练）的活动运行检查改为查共享 DB
   `run WHERE job_id=? AND status IN ('RUNNING','PENDING')`，有活动运行时整轮
   `SKIPPED`（0 条 DELETE / 0 补数）。
3. **冲突契约（BE-03/BE-04/BE-06）**：入队去重改为在 `BEGIN IMMEDIATE` 写事务里
   原子完成「查活动 run + 统计表数 + INSERT PENDING」，不再依赖进程内锁。
   撞到已有 RUNNING/PENDING 时**绝不修改原 run 的 priority/tables/params**
   （已删除旧的“把旧 PENDING 抬到 100”逻辑），返回结构化冲突：

   ```http
   HTTP/1.1 409 Conflict
   Content-Type: application/json

   {"error":"任务已有未结束的运行（run #123 PENDING），本次跳过",
    "code":"job_active","existing_run_id":123}
   ```

   - `code` 为稳定机器码；`existing_run_id` 指向已存在的活动 run（补数脚本应按它
     等待终态或重新排队，不要修改别人的优先级/参数）。
   - 该契约同时适用于 `/api/jobs/{id}/run`、`/api/runs/{id}/retry`、
     `/api/runs/{id}/retry-table` 与 executor 的 `/internal/sync/start`；
     control 会把 executor 的 409 还原成同一结构化错误。
   - 旧调用方只看 `error` 文本仍可工作；新调用方按 `code`/HTTP 409 分支。
     `backfill` 遇 `job_active` 等待重试；`chain` 记 `SKIPPED`（不算失败、水位不动）；
     `run_now` 仅在已有运行为 `RUNNING`（刚结束的尾部竞态）时最多等 5 秒并重试一次；
     `existing_status=PENDING` 时直接返回 409 + `existing_run_id`（不阻塞 HTTP，避免
     排队数小时的任务把手动触发挂起 60 秒）；`wait_idle` 查共享 DB + 本进程标记。
   - `refresh_table.py` 等脚本应识别 `409 + code == "job_active"` 并按
     `existing_run_id` 等待终态后再重试（不要再用 `msg.contains("正在运行中")` 判断）。
4. **派发饥饿（BE-05）**：`dispatch_pending` 改为按 `priority DESC, id ASC` 的
   keyset 分页扫描（每页 200），扫完整个 PENDING 队列或派发满并发为止，删除
   `LIMIT 50` + “未启动即 break”。`start_with_priority` 只入队并用
   `tokio::sync::Notify` 非阻塞唤醒后台派发循环，HTTP 请求内不再同步跑完整 dispatch。
5. **JSON 损坏 fail-closed（BE-08）**：`run.tables` 只有 SQL NULL 表示全表；
   非空但非法 JSON、空串、空数组都会在派发时把该 run 标 `FAILED`（写明原因），
   不抢租约、不执行任何源/目标查询。`job_table.columns` / `extra_cols` 非空但非法
   JSON 时该表 `FAILED` 并写明字段，不再降级为“全列/无派生列”。
6. **时间与状态口径（BE-10）**：
   - `run` 新增可空列 `queued_at`（入队时间）；入队时 `started_at` 先填同一时刻以
     兼容旧版 NOT NULL，PENDING→RUNNING（`lease::acquire_and_start`）时才把
     `started_at` 覆盖为真实开始时间。`GET /api/runs/{id}` 额外返回 `queued_at`、
     `priority`、`tables`。
   - 对账 `fix_missing` 入队成功输出 `QUEUED`（同时有删行时为 `RESYNC_QUEUED`），
     后台跟踪 run 终态后把 `reconcile_log.status` 回填为 `RESYNC_SUCCEEDED` /
     `RESYNC_FAILED` / `RESYNC_STOPPED` 并在 note 追加终态说明。
   - 任务列表 `status=running` 筛选改为“最近一条 run 状态 IN ('RUNNING','PENDING')”，
     与统计里的 `queued` 口径对齐（排队中的任务不再从“运行中”筛选消失）。
7. **启动（BE-09 boot 部分）**：`ensure_admin` 弱口令字典体检只在 `all` / `control`
   角色执行并放到 `spawn_blocking`；executor/notify/dataapi/modeling 启动时跳过。

### 独立审查补修（CR-002/003/004/007/008）

- **CR-002**：409 响应新增可选 `existing_status`（`RUNNING`/`PENDING`）；`run_now` 只对
  `RUNNING` 做 ≤5 秒短等待后重试一次，`PENDING` 立即 409。
- **CR-003**：对账写模式在**紧邻 `DELETE` 之前**与**补数入队之前**再次查共享 DB
  `run WHERE job_id=? AND status IN ('RUNNING','PENDING')`；发现活动运行则本轮
  `SKIPPED`（0 条 DELETE / 不补数），关闭“入口检查后、比对期间新 run 入队”的 TOCTOU。
- **CR-004**：STOPPED 等待底层 native 线程退出期间，runner 的等待循环按心跳间隔
  调用 `lease::refresh_stopped_lease` 续租 `resource_lease` / `run.lease_until`，
  不再依赖“租约自然过期”；reaper 对未过期的 STOPPED 租约仍保留。若续租发现租约
  已不归本 owner（被外部清理/接管）会记录 error 并继续持有本进程 gate 等待。
- **CR-007（Rust 侧）**：`delete_before` 的 Doris DELETE 条件按源连接 `kind` 分流：
  仅 HANA 源调用 `params::to_doris`（`||`→`CONCAT`、`TO_TIMESTAMP`→`STR_TO_DATE`、
  双引号标识符→反引号）；MySQL/Doris/StarRocks 源保持原始 WHERE（`||` 仍是逻辑 OR、
  双引号仍是字符串）。Python（refresh_table/verify_sync）侧由 db-scripts 同步。
- **CR-008**：`fix_missing` 的 `start_sync` 失败不再保持 `FIXED`：已删行时状态为
  `DELETE_DONE_RESYNC_FAILED`（否则 `ERROR`）并计入 `errors`；已删行后因活动运行
  跳过补数时为 `DELETE_DONE_RESYNC_SKIPPED`（不计 errors 但绝不报 `FIXED`）。
  后台 tracker 仍按 BE-10 回填 `RESYNC_SUCCEEDED/FAILED/STOPPED`。

### schema 版本与 5 服务滚动升级（DB-03）

- **5 个服务都经过 `db::open → run_migrations` 版本闸**：control、executor、
  notify、dataapi、modeling（以及单体 all）。不是只有 control/executor。
- 本次整改**没有提升 `SCHEMA_VERSION`**（仍为 5）。`run.queued_at` 是纯加法可空列，
  在迁移末尾无条件幂等补齐并把旧记录回填为 `started_at`；已部署的 0.13.0
  （`SCHEMA_VERSION=5`）实例在滚动升级/回滚后仍能打开同一个库（不会触发
  “数据库 schema 版本高于程序支持”的拒启门禁）。
- **升级前置**：
  1. 先做数据库在线备份（`/data/data2x/data2x.db` 及 `-wal`/`-shm` 一致性快照），
     并记录当前 5 个 unit 的镜像 tag；
  2. 发布窗口内建议先 `DATA2X_ENABLE_CRON=off`（或停写）并等待 `run` 无
     `RUNNING/PENDING`（尤其 `PENDING` 队列已排空），避免升级期间旧/新 executor
     语义混跑；
  3. **同时升级 5 个服务**（control + executor + notify + dataapi + modeling）：
     新版 control 依赖 executor 返回结构化 409；旧 executor 仍返回纯文本 400，
     会让新 control 的 backfill/chain 无法识别冲突；另外旧 executor 仍会内联派发。
     建议按 executor → control → notify/dataapi/modeling 的顺序重启，或直接整组
     滚动重启并观察 `/api/health` 与 `/api/health/deps`；
  4. 验证：`SELECT MAX(version) FROM schema_migration` 应为 5；
     `pragma_table_info('run')` 含 `queued_at`；DB 预置一个 PENDING 时
     `POST /internal/sync/start` 应返回 409 + `code=job_active`。
- **回滚步骤（受控，需人工执行并验证）**：
  1. 先备份当前库（回滚后新写入的元数据不会自动回到旧库，只有恢复备份才会）；
  2. 停止写入：`DATA2X_ENABLE_CRON=off`，等待活动 run 结束；若队列里还有
     `PENDING`，先通过 `POST /api/runs/{id}/stop` 逐个取消（旧版 0.13.0 也认识
     PENDING/STOPPED，但 0.12.9 不认识 PENDING 语义，必须先清空）；
  3. **回滚到 0.13.0（`SCHEMA_VERSION=5`）**：直接切回旧镜像即可；
     `schema_migration` 仍为 5，多出的 `queued_at` 列对旧版 SQL 无影响，
     无需改库；
  4. **回滚到 0.12.9（`SCHEMA_VERSION=4`）**：旧版会因 `current=5 > 4` 拒启。
     受控处理（仅在确认无新版独占数据语义后）：停齐 5 个服务并再次备份 →
     在 SQLite 事务里检查并清理 v5 记录与残留资源租约，例如
     `BEGIN IMMEDIATE; DELETE FROM schema_migration WHERE version > 4; DELETE FROM resource_lease; COMMIT;`
     （保留 `run.priority/tables/queued_at` 等额外列无需 DROP，旧版按列名访问；
     若坚持严格对齐 v4 结构，应先恢复切前备份而不是手工 DROP 列）。
     若 `PENDING`/资源租约仍存在，必须先通过新版 control 清空队列/等待结束，
     不能直接删版本号后让旧版在残留 PENDING 上启动；
  5. 启动 5 个旧服务后验证：`/api/health` 版本正确、`/api/health/deps` 全绿、
     `SELECT MAX(version) FROM schema_migration` 为 4（回滚 0.12.9）或 5
     （回滚 0.13.0）、`SELECT COUNT(*) FROM run WHERE status='RUNNING'` 与预期一致。
- **如实声明**：以上步骤在隔离临时库上验证了 v5 兼容打开（含 `queued_at` 补列）与
  版本保持 5；**未在生产或真实五容器拓扑上演练回滚**。回滚到 0.12.9 会丢失
  回滚窗口内新产生的元数据（除非先备份恢复）；生产执行前必须按上面步骤备份。
