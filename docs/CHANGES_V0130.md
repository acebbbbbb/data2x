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
