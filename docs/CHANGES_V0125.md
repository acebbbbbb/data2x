# v0.12.5：删除对账（P0）+ 启动前预检测（P1）+ 订正闭环（P2）

日期：2026-12-10

## 1. 背景：为什么现在做这个

和 DBSYNC（原 dbsyncer）做完整方位对比之后，data2x 唯一一条**正确性硬伤**是：

> 只 upsert，源端删掉的行不会从 Doris 消失。- CHANGES_V0124 原话

`delete_before` 只解决「单据级同步时先按同一 WHERE 删本次单号」——它是**条件删除**，
不是**删除传播**。源端 `DELETE FROM MARA WHERE MATNR=X`，目标端那一行会一直留着；
外键在源端连动删掉的明细行、冲销后重新编号的行，也全都留着。行数对不上时才发现，
那时的第一反应是「任务是不是挂了」，其实是设计里缺了一环。

DBSYNC 那一侧的做法（`FullPuller`/`IncrementPuller` 走真 CDC）我们抄不起——
data2x 的 HANA 侧是普通 JDBC/SQL 拉取，没有日志订阅。所以这里走的是一条
**对账式删除传播**：不比 CDC 实时，但只依赖「两边都能查主键」，
而且天然带纠错能力（增量丢了、断点回退了，对账一样能修回来）。

## 2. 三个能力

### P0 删除对账（`engine/reconcile.rs`）

按主键做**完整差集**，不是抽样：

- 目标端多出来的键 → 精确 `DELETE`（单键 `IN`、多键 `OR` 拼接，语句超 1MB 拒绝）；
- 目标端缺的键 → 触发一次单表重灌（复用 `runner::start_with`，走正常同步链路，
  不是另写一套写入逻辑）；
- 整批删除失败 → 降级逐行删，单行失败只记 note，不中断整表。

### P1 启动前预检测（`engine/precheck.rs`，PC100–PC108）

在 `start_with` **抢锁和占并发位之前**跑，有 ERROR 就不启动：

| 码 | 级别 | 什么时候报 |
|---|---|---|
| PC100 | ERROR | 读不到源表列（连不上/没权限/表名大小写不对） |
| PC101 | ERROR | 源端类型不在 Doris 类型表的白名单里 |
| PC102 | WARN | TIMESTAMP / TIME / LOB / DECIMAL>38 / scale>9 这类会丢精度或要转换的 |
| PC103 | ERROR/WARN | 字符列字节数 > 65533（ERROR）或 > 65000（WARN） |
| PC104 | ERROR | 增量/切片模式却没有主键 |
| PC105 | WARN | 非法标识符（>64 字符、非字母数字下划线开头） |
| PC106 | WARN | `all_columns=false` 且列映射为空 |
| PC107 | WARN | `DATA2X_VARCHAR_FACTOR<4` 且存在字符列（会截断） |
| PC108 | ERROR/WARN | 目标表不存在（WARN）/ DUPLICATE 模型但有主键（ERROR）/ UNIQUE 但源无主键（WARN） |

PC103 用的字节数算法和建表用的是**同一个函数**（`ddl::varchar_factor`、`ddl::doris_type`
改为 `pub(crate)` 后复用），避免「预检测说没问题、建表却把列宽截了」这种两头不一致。

### P2 订正闭环

- `reconcile_log` 落每一轮结果（源行数/目标行数/缺/多/删了几个/触发了几次重灌/状态）；
- `job.reconcile_after=1` + `DATA2X_RECONCILE_HOURS>0` → 调度器周期性扫一遍、自动删多补缺；
- **打开自动订正之前必须先跑过一轮演练**（`reconcile_log` 里有记录），否则接口 400；
- 正在运行的任务跳过，不抢它的并发位。

## 3. 安全边界（每一条都是「宁可不动」）

| 情形 | 行为 | 理由 |
|---|---|---|
| 请求没带 `dry_run` | 按**演练**处理 | serde 的 bool 默认值是 false，照抄 `#[serde(default)]` 会让 `{}` 变成真删——踩过这个坑，见第 7 节 |
| WHERE 含 `:name` / `$ts$` | 整表 SKIPPED | 后台对账没有那次运行的参数，硬套默认值算出的差集会被拿去删数据 |
| 键数超过 `max_keys`（默认 20 万） | truncated，**什么都不做** | 拿半份差集删数据比不删更危险 |
| 源表没有主键 | SKIPPED | 没有键就没有「同一行」的定义 |
| 目标表是 DUPLICATE KEY 模型 | SKIPPED | 同键多行，按主键删会误伤 |
| 预检测自身报错（连不上目标等） | 放行 | 预检测不能成为新的单点故障 |

有静态 WHERE 的任务是**安全的**：`diff_keys` 会把同一个 filter 翻译后同时套到源端和目标端
（`compare::translate`），窗口外的行根本不参与比较，不会被当成「多出来的」。

## 4. 接口

```
# 预检测：GET 读最近一次（带 TTL 缓存），POST 强制重算
GET  /api/jobs/{id}/precheck
POST /api/jobs/{id}/precheck

# 删除对账
GET  /api/jobs/{id}/reconcile      # 最近 100 轮 + 是否开了自动订正
POST /api/jobs/{id}/reconcile      # body: tables / fix_extra / fix_missing / dry_run / max_keys / batch
PUT  /api/jobs/{id}/reconcile      # body: reconcile_after
```

典型顺序：先 `POST {}`（演练，只看差多少）→ 看清了再 `POST {dry_run:false, fix_extra:true}`
→ 稳了再 `PUT {reconcile_after:true}` 交给调度器。

## 5. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DATA2X_PRECHECK` | `strict` | `strict` 拦 ERROR / `warn` 只告警 / `off` 完全关闭 |
| `DATA2X_PRECHECK_TTL_SECS` | `3600` | 预检测结果缓存秒数（0 = 每次都重算，上限 7 天） |
| `DATA2X_RECONCILE_HOURS` | `0`（关） | 自动订正扫描间隔，单位小时，上限 720 |

`DATA2X_RECONCILE_HOURS` 默认关是刻意的：这个循环会 `DELETE` 目标行，
不能靠「默认开」去赌人看懂了文档。启动时如果开了，日志里会有一行
`删除对账已武装：每 N 小时扫一遍 reconcile_after=1 的任务`。

## 6. 验证记录

- `cargo clippy -p data2x-server --all-targets`：**0 warning**；
- `cargo test -p data2x-server --lib`：**144 passed / 0 failed**
  （新增 8 个：预检测 5、对账 3，其中一个专守「JSON 里不写 dry_run 必须是演练」）；
- 真进程冒烟（`DATA2X_AUTH=off`，8899 端口，临时 SQLite）：

| 动作 | 结果 |
|---|---|
| `GET /api/jobs/999/precheck` | `404 {"error":"任务不存在"}` |
| `GET /api/jobs/{id}/precheck`（源端连不上） | `PC100 ERROR`，`ok:false`，中文原文带 `os error 10061` |
| `POST /api/jobs/{id}/run`（strict） | `400 预检测未通过：1 个 ERROR…`，且**没有**建出运行记录 |
| 同上，`DATA2X_PRECHECK=off` | `{"ok":true,"run_id":1}` |
| 同上，`DATA2X_PRECHECK=warn` | `{"ok":true,"run_id":2}`，日志 `WARN … 预检测未通过：1 个 ERROR` |
| `POST /api/jobs/{id}/reconcile {}` | `dry_run:true`，`errors:1`（一张表只算一次） |
| `POST … {fix_extra:true}`（不带 dry_run） | 仍是 `dry_run:true` |
| `PUT {reconcile_after:true}`（从没演练过） | `400 先 POST 一次演练（dry_run=true）看清差多少，再打开自动订正` |
| `PUT {reconcile_after:true}`（演练过） | `200 {"reconcile_after":true}` |
| `DATA2X_RECONCILE_HOURS=2` 启动 | 日志 `删除对账已武装：每 2 小时扫一遍 reconcile_after=1 的任务` |

## 7. 做的时候被抓到的两个自己的 bug

1. **`dry_run` 默认值反了。** `In` 的 `Default` 写的是 `dry_run: true`，但接口收的是 JSON，
   走 serde 的字段级默认值（bool → false）。冒烟时 `{}` 返回 `dry_run:false` 才暴露：
   照这个实现，`{fix_extra:true}` 就是**直接删生产数据**。改成 `#[serde(default = "d_true")]`，
   并补了一个只测这一条的单元测试。
2. **errors 重复计数。** `Err` 分支自增一次，后面 `status == "ERROR"` 又自增一次，
   一张失败表报成 2 个错误。冒烟时 `errors:2` 而只有一张表，才发现。

## 8. 已知边界（下一轮再动）

- 只做**键级**对账，不做列值比对：同一主键下字段被改错（而不是行丢失）检测不到；
  那是 `compare.rs` 的 L3 分桶对账该管的，还没接到订正闭环上；
- 不做级联删除：源端外键连动删掉的子表行，要子表自己也是一个同步任务才会被对账到；
- DUPLICATE KEY 目标表只能跳过，想订正就得改表模型（PC108 会给这个提示）；
- 对账是**全量拉主键**，百万级表一天一次没问题，千万级建议配 `max_keys` 或加时间窗口 filter；
- 重灌是整表重灌，不做行级补数（行级补数要能按主键构造增量 SQL，另开一轮）。