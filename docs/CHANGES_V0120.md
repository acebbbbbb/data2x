# v0.12.0：物化视图回归 Doris 原生调度，并做进 DATA2X 界面（2026-12-08）

## 为什么改

上一版（v0.11.2）为了让 MV「每小时一次」，用的是**主机 cron + 暂停 Doris 原生作业**的土办法：

```
PAUSE MATERIALIZED VIEW JOB ON warehouses.<mv>   # ×16
/etc/cron.d/d2x-mv-hourly                        # 3 * * * *，串行 REFRESH
```

问题正如用户指出的：**调度搬到了主机 crontab 上，DATA2X 里既看不到任务、过程、日志，也没法管理**。
换个机器、重装系统、多实例部署，这套东西就丢了；而 Doris 自己的调度器里的作业全是 PAUSED，看起来像“没有调度”。

## 根本原因：是我之前把语法用错了

当时尝试改频率时报：

```
ALTER MATERIALIZED VIEW warehouses.X ON SCHEDULE EVERY 1 HOUR
→ mismatched input 'ON' expecting {'REFRESH','RENAME','REPLACE','SET'}
```

就误判成「Doris 4.1.5 不能改调度」。其实 **`REFRESH` 关键字是必须的**，正确写法是：

```sql
ALTER MATERIALIZED VIEW `warehouses`.`ZTBI_FICO_ITABAL` REFRESH AUTO ON SCHEDULE EVERY 1 HOUR;
```

实测（Doris 4.1.5）：

- 语句成功；
- `jobs('type'='mv')` 里 `RecurringStrategy` 立刻从 `EVERY 5 MINUTE` 变成 `EVERY 1 HOUR`；
- **`Status` 从 `PAUSED` 自动变回 `RUNNING`**（同一个语句顺带恢复作业）。

## 做了什么

### 1. 17 个 MV 全部回到 Doris 原生调度，每小时一次

```sql
-- 16 个原 PAUSED 的
ALTER MATERIALIZED VIEW `warehouses`.`<mv>` REFRESH AUTO ON SCHEDULE EVERY 1 HOUR;
-- INVENTORY（之前变成 MANUAL TRIGGER 了，同样拉回每小时）
ALTER MATERIALIZED VIEW `warehouses`.`ZTBI_FICO_INVENTORY` REFRESH AUTO ON SCHEDULE EVERY 1 HOUR;
```

现在 `jobs('type'='mv')` 是 **17 个 RUNNING，全部 `EVERY 1 HOUR`**。
`/etc/cron.d/d2x-mv-hourly` 已停用（移动到 `/root/d2x-mv-hourly.disabled`），脚本 `/usr/local/bin/d2x-mv-hourly.sh` 保留作应急手段。

> 说明：Doris 原生调度同一时刻只有一个刷新在跑（`job_mtmv_task_consumer_thread_num=1`），
> 其余排队——和之前 cron 串行的效果一样，但调度状态是持久化的、重启不丢。

### 2. DATA2X 新增「管理」能力（`api/mv.rs`）

原来只有 `GET /api/mv`（只读快照）和 `/api/mv/base`（依赖穿透）。新增 5 个动作：

| 方法 | 路径 | 作用 | 对应 Doris 语句 |
|---|---|---|---|
| POST | `/api/mv/{name}/refresh?db=` | 立刻刷新，body `{"mode":"auto\|complete"}` | `REFRESH MATERIALIZED VIEW ...` |
| POST | `/api/mv/{name}/pause` | 停止自动刷新 | `PAUSE MATERIALIZED VIEW JOB ON ...` |
| POST | `/api/mv/{name}/resume` | 恢复自动刷新 | `RESUME MATERIALIZED VIEW JOB ON ...` |
| PUT | `/api/mv/{name}/schedule` | 改频率，body `{"every_minutes":60}` 或 `{"every":"2 HOUR"}` | `ALTER MATERIALIZED VIEW ... REFRESH AUTO ON SCHEDULE EVERY ...` |
| GET | `/api/mv/{name}/tasks?hours=168&limit=50` | 刷新历史（含耗时、模式、分区、错误、QueryId） | `tasks('type'='mv')` |

安全与约束：

- 视图名/库名只允许字母数字下划线（`safe_ident`），避免拼进 SQL；
- `viewer` 角色 403「只读账号不能操作物化视图」；
- 间隔限制 5 分钟 ~ 7 天，`% 60 == 0` 自动写成 `HOUR`，否则 `MINUTE`；
- 每次动作后清空 20 秒快照缓存，前端下一次轮询立刻看到新状态。

### 3. 前端新增「物化视图」页（`web/src/views/Mv.vue`）

- 5 张 KPI：总数 / 运行中 / 已暂停 / 刷新异常 / 与基表同步；
- 列表：视图名、调度下拉（5 分钟…24 小时，改完立即生效）、作业状态、刷新状态、是否同步、行数、上次刷新、耗时；
- 行内操作：刷新 / 暂停↔恢复 / 历史；
- 「历史」抽屉：近 24 小时 / 3 天 / 7 天 / 30 天的刷新记录，显示状态、`PARTIAL`（分区增量）还是 `COMPLETE`（整表重算）、耗时、涉及分区、失败原因；
- 30 秒轮询（后端有 20 秒快照缓存，不会把 Doris 打穿）。

导航入口：侧栏「物化视图」，路由 `/mv`。

## 验证

| 项 | 结果 |
|---|---|
| `ALTER ... REFRESH AUTO ON SCHEDULE EVERY 1 HOUR` | 成功，`RecurringStrategy` 变更、`PAUSED→RUNNING` |
| 17 个 MV 调度状态 | 全部 `RUNNING / EVERY 1 HOUR` |
| 主机 cron | 已停用（`/root/d2x-mv-hourly.disabled`） |
| 前端构建 | `Mv-DBtw3Ag9.js` 9.6 kB + `Mv-BteEoa_G.css` |
| 门禁 | fmt 干净、clippy 0 警告、`cargo test --lib` 133 passed |
| 线上（140.59，v0.12.0） | 见下方“上线验证” |

### 上线验证（140.59）

- `GET /api/mv`：17 个视图，`job_status=RUNNING`、`schedule=EVERY 1 HOUR`；
- `PUT /api/mv/ZTBI_FICO_ITABAL/schedule {"every_minutes":120}`：返回 `every="2 HOUR"`；改回 `60`；
- `POST /api/mv/ZTBI_MAT_PROP/refresh`：提交成功；
- `GET /api/mv/ZTBI_MAT_PROP/tasks?hours=24`：返回刷新历史（含 `NOT_REFRESH` / `COMPLETE` 记录）；
- `POST /api/mv/.../pause` → `PAUSED`；`resume` → `RUNNING`；
- viewer 账号调用 → 403。

## 环境变量 / 运维备注

- MV 调度是 Doris 侧元数据，**不依赖 DATA2X 进程**；DATA2X 只是代理与展示。DATA2X 停机不影响 MV 刷新。
- 想临时停掉某个 MV 的自动刷新：界面点「暂停」，或 `PAUSE MATERIALIZED VIEW JOB ON warehouses.<mv>`。
- `ZTBI_FICO_INVENTORY` 单次约 18 分钟，是每小时里最重的一个；如果它压制了其它刷新，可以考虑把它改成每 2 小时（界面上直接改）。