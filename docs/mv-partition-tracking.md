# Doris MV 分区跟踪（FOLLOW_BASE_TABLE）在本环境的实测结论

最后更新：2026-12-15（对应需求：把 ZTBI_FICO_INVENTORY / ZTBI_MM_MATDOC 改成 FOLLOW_BASE_TABLE 分区刷新）

## 1. 一句话结论

**在这套 ETL 上不成立，已回滚，两台 MV 维持现状（SELF_MANAGE 全量刷新）。**

Doris 的 `FOLLOW_BASE_TABLE` 自动增量要求「所有基表都按同一分区列分区，且每次变更只落在少数分区」。
本环境中两张 MV 的基表里都有**单分区表被每小时整表重灌**（MCHA/MBEW/MAKT/LFA1/T001L/T001W，以及 10 分钟一次全量重建的 ZTBI_MAT_PROP_SNAP）。
这类表的任何一次写入都会让 **MV 的全部 697 个分区**失效，自动增量直接退化成全量重算（16–21 分钟），比现在的单分区全量（3.5 分钟）更慢，还会堵住 FE 唯一的 MTMV 执行线程。

## 2. 机制（Doris 4.1.5）

- MV 上写 `PARTITION BY (<列>)`，且该列能在查询的 base table 输出里追踪到，Doris 就把 MV 记成 `MvPartitionInfo.partitionType=FOLLOW_BASE_TABLE`，`pctInfos` 记录「MV 分区列 ← 基表 库.表.列」。
- 每次刷新前 FE 用 `PartitionIncrementMaintainer` 比对基表分区与 MV 分区的可见版本，算出 `NeedRefreshPartitions`：变了的基表分区 → 对应 MV 分区要重算；没变 → 跳过。
- MV 侧分区列必须出现在 SELECT 输出里（可以是表达式结果，但分区表达式本身只支持直接列，`substr/year/date_trunc` 都不行）。
- 分区分区映射成立的前提是基表本身按同语义分区。**无分区（单分区）的基表没有「分区粒度」，它的任何变更等于全表变更 → 所有依赖它的 MV 分区都判定过期。**

## 3. 三个实测硬发现

### 3.1 创建直接失败：倾斜检测 → SaltJoin → LogicalGenerate

直接 `CREATE MATERIALIZED VIEW ... PARTITION BY (ZDATES)` 报：

```
Unable to find a suitable base table for partitioning, the fail reason is partition column is not in group by or window partition by,
[Unsupported plan operate in track partition, the invalid plan node is LogicalGenerate]
```

原因：ZTMM31 与 MBEW 的 join key `MATNR` 存在倾斜值 `'000000000703010064'`，Nereids 自动注入倾斜提示，`SaltJoin` 规则生成 `explode_numbers(16)` 加盐计划（EXPLAIN 里可见 `VTABLE FUNCTION NODE: table function: explode_numbers(16)`、`skewValue$c$4`），计划中出现 `LogicalGenerate` 节点；而 `PartitionIncrementChecker` 的白名单只有 Project/Filter/Join/Aggregate/CatalogRelation/Window/Union/CTE/Sort/TopN，不含 Generate → 直接抛错。

**绕法（唯一有效）**：在**同一个 mysql 会话**里先 `set skew_value_threshold=1000000;` 再执行 DDL。

```bash
# 正确：set 与 DDL 在同一个 SQL 流里
cat stream.sql | mysql -h127.0.0.1 -P9030 -uroot -D SAPDATA
# stream.sql 第一行是 set skew_value_threshold=1000000; 后面是 CREATE ...
```

无效的关法（都试过）：`disable_nereids_rules='SALT_JOIN'`（EXPLAIN 里加盐没了，但 CREATE MV 仍报 LogicalGenerate）、再叠 `BINDING_SKEW_EXPR,BINDING_SALT_EXPR`、`skew_rewrite_join_salt_explode_factor=1`、`enable_hbo_optimization=false`。
注意：`mysql -e "set ..." && mysql < ddl` 是**两个会话**，无效——这是最容易踩的坑。

### 3.2 自动增量退化成全量（决定性实验）

用临时库做了受控实验（LIST 分区基表 + 单分区基表 join）：

| 动作 | 刷新结果 | 含义 |
|---|---|---|
| 建 MV（3 个日分区） | `COMPLETE 3/3` | 首次构建 |
| 往**分区基表**插 1 行（p1） | `PARTIAL 1/1`，`NeedRefreshPartitions=[p_20260101]` | 分区跟踪正常 |
| 往**单分区基表** delete+insert（模拟整表重灌） | `COMPLETE 3/3` | 单分区表一变更 → 所有 MV 分区失效 |

生产上的对应现象：换名后的第一次 `REFRESH ... AUTO` 就是 `RefreshMode=PARTIAL` 但 `Progress=(4/695) … (8/695)`，**695 个分区全要刷**（只有刚手工刷过的 2 个不算），耗时 16 分钟；再刷一次仍然 695 个。

### 3.3 单 MTMV 线程：长任务会堵住所有 MV

`job_mtmv_task_consumer_thread_num=1`（FE 全局 1 个 MTMV 执行线程），`mtmv_task_queue_size=1024`。
16 分钟的 697 分区任务把生产 `:50` 波次的 15 个 MV 从 08:50 堵到 09:10–09:17，`ZTBI_FICO_FIDOC` 的 `:30` 刷新也被推迟。

## 4. 生产实验与回滚记录（2026-12-15）

| 时间 | 事件 | 数据 |
|---|---|---|
| 08:24–08:43 | 建 `ZTBI_FICO_INVENTORY__new`（FOLLOW_BASE_TABLE，697 日分区）并首次全量构建 | `SUCCESS 697/697`，`DurationMs=977675`（16 分 17 秒），行数 52,397,231（与旧 MV 一致），BE 峰值约 6.9 GB（逐分区刷新内存很低） |
| 08:44 | 双改名换成正名，旧 MV 改名 `__old`（调度挪到 2030） | — |
| 08:44–09:05 | 手动 `REFRESH ... AUTO` | 退化为 `COMPLETE 697/697`，`DurationMs=1273856`（21 分），`SyncWithBaseTables=0` |
| 09:10–09:17 | 生产 `:50` 波次 15 个 MV 被堵后陆续完成 | 仅延迟，无失败 |
| 09:30–09:37 | 同会话调高阈值后再 `REFRESH ... AUTO` | `PARTIAL` 但 695 个分区，速率约 0.7 分区/秒 ≈ 16 分钟 |
| 09:37 | `CANCEL MATERIALIZED VIEW TASK <taskId> ON <mvName>` 取消，双改名回滚，手动全量 | `SUCCESS 1/1`，`DurationMs=208828`（208.8 秒），`SyncWithBaseTables=1`，行数 52,397,231 |
| 09:44 | 删除实验体 `ZTBI_FICO_INVENTORY__new`、临时库 | 17 张 MV 全部 `RefreshState=SUCCESS` |

其它实测结论：

- **分区级手工刷新很快**：`REFRESH MATERIALIZED VIEW SAPDATA.ZTBI_FICO_INVENTORY PARTITION(p_20250101, p_20250102)` → `SUCCESS | PARTIAL | 100.00% (2/2) | DurationMs=2534`（2.5 秒）。
- 取消任务语法只有 `CANCEL MATERIALIZED VIEW TASK <id> ON <mvName>` 有效（缺 ON 报 `expecting 'ON'`）。
- `ALTER MATERIALIZED VIEW ... REFRESH MANUAL` 不支持（`mismatched input 'MANUAL'`）；`REFRESH COMPLETE` 只改刷新方式、不取消 `ON SCHEDULE`。要停调度只能把 `STARTS` 挪远（如 2030）或 drop。
- MV 改名 `ALTER MATERIALIZED VIEW db.mv RENAME new_name`（新名不能带库前缀）。改名**不会**破坏分区跟踪（受控实验里改名后仍是 `PARTIAL 1/1`），之前观察到的 `SyncWithBaseTables=0` 是「基表有新变更」的正常瞬时状态。
- 建 MV 时 `PARTITION BY` 必须放在 `REFRESH` 子句之后、`DUPLICATE KEY` 之前；执行 `SHOW CREATE` 出来的 DDL 要加 `-D SAPDATA`（否则 `No database selected`）。

## 5. 本环境为什么用不上：基表重灌节奏

`ZTBI_FICO_INVENTORY` 基表：`ZTMM31, MBEW, MCHA, T001W, T001L, CEPCT, T025T, ZTBI_MAT_PROP_SNAP, ZTBI_BATCH_PROP`
`ZTBI_MM_MATDOC` 基表：`MATDOC, MAKT, ZTBI_BATCH_PROP, T001L, LFA1`

| 基表 | 分区 | DATA2X 加载方式 |
|---|---|---|
| ZTMM31 | LIST(ZDATES) 697 日分区 | job 167，每小时 :53，`ZDATES >= :yesterday`（窗口） |
| MATDOC | 单分区（未分区） | job 201，每小时 :51，`BUDAT >= :yesterday`（窗口，但表本身单分区） |
| MCHA | 单分区 | job 386，每小时 :04，**全表重灌** |
| MBEW | 单分区 | job 388，每小时 :08，**全表重灌** |
| MAKT | 单分区 | job 391，每小时 :14，**全表重灌** |
| LFA1 | 单分区 | job 399，每小时 :29，**全表重灌** |
| T001L | 单分区 | job 403，每小时 :33，**全表重灌** |
| T001W | 单分区 | job 425，每小时 :39，**全表重灌** |
| ZTBI_MAT_PROP_SNAP | 单分区 | `refresh_snaps.py`，每 10 分钟 `TRUNCATE + INSERT` |

结论：每小时至少有一个单分区基表被整体重写 → MV 全部 697 个分区判过期 → `PARTIAL` 事实上等于 `COMPLETE`，而且比原来分 1 个分区（52M 行）刷更慢（697 个小分区串行 + 单线程）。

## 6. 将来要启用的前置条件

1. **把「每小时整表重灌」改成真增量或变化才写**：MCHA/MBEW/MAKT/LFA1/T001L/T001W 至少要有稳定的变更列（如 LAEDA/时间戳）或内容哈希比对，只有变化时才写；否则分区跟踪没有意义。
2. （可选）把 MATDOC 基表改成 `PARTITION BY LIST(MJAHR)`（并把 MJAHR 追加进 UNIQUE KEY，MOW 要求分区列在 key 里），这样窗口加载只影响当年分区。
3. 确认 `job_mtmv_task_consumer_thread_num` 是否值得从 1 调大（会放大并发内存压力，需要配合 BE 内存评估）。

满足 1 之后，`ZTBI_FICO_INVENTORY` 才有机会变成「每小时只刷当天分区」（几秒级），`ZTBI_MM_MATDOC` 才有机会变成「只刷当年分区」。

## 7. 启用手册（将来用）

```sql
-- 1) 同一个会话里调高倾斜阈值，再建带分区跟踪的 MV
set skew_value_threshold=1000000;
create materialized view SAPDATA.ZTBI_XXX (...) build deferred refresh auto on schedule every 1 hour starts '<远未来>'
duplicate key(...) partition by (<分区列>) distributed by random buckets N
properties(...)
as select ...;

-- 2) 构建（先手动，别让它按调度全量跑）
refresh materialized view SAPDATA.ZTBI_XXX complete;   -- 逐分区执行，内存低但耗时长

-- 3) 核分区与行数
select partitionType, partitionCol from ... mv_infos(...);  -- 期望 FOLLOW_BASE_TABLE
select count(*) from SAPDATA.ZTBI_XXX;

-- 4) 验证增量：改一个分区基表的新分区数据 → refresh ... auto → 看 tasks 的 RefreshMode=PARTIAL 且分区数=1
-- 5) 手工分区刷新（很快）
refresh materialized view SAPDATA.ZTBI_XXX partition(p_20261215);
-- 6) 取消正在跑的长任务
cancel materialized view task <taskId> on ZTBI_XXX;
```

回滚：`show create materialized view` 先存 DDL → 双改名换回旧 MV → 旧 MV 调度 `STARTS` 改回近期。Doris 不能把 MV 改 MANUAL，旧 MV 只能靠改名+挪 STARTS 或 drop 来停。

## 8. 现状

- `ZTBI_FICO_INVENTORY`：恢复原 SELF_MANAGE 单分区 MV，`REFRESH ... AUTO ON SCHEDULE EVERY 1 HOUR STARTS '2026-12-15 10:30:00'`，全量刷新约 209 秒 / 52.4M 行。
- `ZTBI_MM_MATDOC`：未改动（24.7M 行，:50 波次，约 100 秒）。
- 17 张 MV 全部 `RefreshState=SUCCESS`；实验体 `ZTBI_FICO_INVENTORY__new` 已删除，临时库已删。