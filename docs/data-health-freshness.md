# 数据健康巡检：表级「数据滞后」是怎么算的，date_col 该怎么选

> 2026-12-12 补。起因：MATDOC 被判「滞后 1 天 12 小时」红告警，实际数据是当天的。
> 结论：**算法没问题，是契约选错了列**（选了 SAP 里几乎全是初始值 `00000000` 的 AEDAT）。
> 本文写给以后接手的人：改契约前先看第 2、3、6 节。

## 1. 新鲜度的算法（`crates/data2x-server/src/engine/health.rs`）

每 15 分钟一轮巡检，对每张有契约的表执行：

```sql
SELECT MAX(<date_col>) FROM <schema>.<table>   -- date_col 为空时退化为「最近一次 SUCCEEDED run 的 finished_at」
```

取到的值交给 `parse_ts()`（支持 `%Y%m%d`、`%Y%m%d%H%M%S`、ISO、RFC3339），再算
`freshness = (now - t - date_only_grace).max(0)`；结论由 `table_status()` 判：

- `max_lag_secs > 0 && freshness > max_lag_secs` → red「数据滞后 …（契约上限 …）」
- 行数 0 → red「目标表为空」；与源端差 1%→yellow、5%→red；行数环比掉超过契约比例→yellow
- `date_col` 解析失败（比如整列 `00000000`）→ `freshness = -1`，**滞后检查被静默跳过**（不红，但也没有保护）

当前 68 张表契约的 `max_lag_secs` 统一是 `129600`（36 小时）。

## 2. date_col 可以是「日期列,时间列」复合列（SAP 专用写法）

SAP 把日期和时间拆成两列（`CPUDT`+`CPUTM`、`ERDAT`+`ERZET`）。只取日期列时，
MAX 值形如 `20261212`，一天里同一秒之前都算「滞后 12/24/36 小时」，
36h 阈值会在**每天中午 12:00 附近必然穿一次**。所以契约里可以直接写复合列：

```text
date_col = CPUDT,CPUTM
```

引擎会拼成 `SELECT MAX(CONCAT(`CPUDT`, `CPUTM`)) FROM SAPDATA.MATDOC`，得到
`20261212115027` 这种 14 位值，`parse_ts` 按秒解析，判断精确到秒。

## 3. 自动挑选顺序（新建表时 `pick_date_col()` 用的）

```text
CPUDT, ERDAT, AEDAT, FKDAT, BUDAT, BLDAT, WADAT, LFDAT,
ERSDA, LAEDA, UDATE, ZUPDTIMESTAMP, CHANGED_AT, UPDATED_AT
```

命中 `CPUDT` 且同表有 `CPUTM` → 自动写成 `CPUDT,CPUTM`；命中 `ERDAT` 且有 `ERZET` → `ERDAT,ERZET`。

为什么 CPUDT/ERDAT 排在 AEDAT 前面：AEDAT（创建日期）在 H4P 的抽取表里大量是初始值
`00000000`（MATDOC 99.72%、BKPF 99.8%），按名字优先选它会得到一条**假**的新鲜度；
CPUDT（录入日期）+ CPUTM 才是「数据还在进来」的直接证据。

## 4. 日期粒度的 24 小时宽限（`date_only_grace()`）

值为 8 位纯日期（`20261212` / `2026-12-12`，全 0 的 `00000000` 除外）时，滞后从
**当天 24:00** 起算，即多给 86400 秒。理由：日期粒度本身就意味着「这一天都算新」，
不给宽限的话，昨天有数据、今天还没跑批的表每天中午 12:00 就会红一次（36h 契约）。
带时间的值（14 位、ISO 时间戳）不享受宽限。

## 5. 阈值怎么定

`max_lag_secs` 的含义是「这张表的最新增量数据允许比现在旧多久」。当前统一 36h 是
按「每小时全量重灌」的节奏给的宽松值：只要同步在跑，任何表都不该超过 36h。
如果以后改增量/降频，先把对应表的 `max_lag_secs` 一起调，否则会误报。

## 6. 已知坑（血泪）

1. **别拿 SAP 的 AEDAT 做新鲜度**：MATDOC 源端 28,476,492 行里 28,396,392 行（99.72%）
   AEDAT 是 `00000000`，MAX 只到 20261211；而 CPUDT 已经到 20261212、CPUTM 11:50。
   用 AEDAT 会在每天中午稳定误报（2026-12-12 12:02 那次就是）。
2. **AEDAT 整列为 0 时检查会被静默跳过**（`parse_ts` 失败 → `freshness=-1`）。
   看起来「一直绿」，其实没有新鲜度保护。数据健康页不会提示这一点，改契约时要自己确认。
3. **契约自动生成后不会自动更新**：`seed_contracts()` 用的是
   `INSERT … ON CONFLICT(kind,conn_id,schema,tbl) DO NOTHING`，手工改过的行会一直保留。
   所以要改列名/阈值，必须显式 UPDATE。
4. 复合列写法没有 UI 提示，设置页把它当普通字符串编辑即可（逗号不要带空格也行）。

## 7. 事故复盘：2026-12-12 MATDOC 假红

告警原文：`【数据健康·红】table:SAPDATA.MATDOC 数据滞后 1 天 12 小时（契约上限 1 天 12 小时）`。

证据链：

| 侧 | 事实 |
| --- | --- |
| DATA2X | job 201（BUDAT 近两天，每小时 :51）最近 6 次全 SUCCEEDED，11:51 写 22,308 行 |
| Doris | MATDOC 28,471,062 行；AEDAT 为 0 的 28,390,977 行（99.72%）；MAX(AEDAT)=20261211 |
| Doris | MAX(CPUDT)=20261212、MAX(CONCAT(CPUDT,CPUTM))=20261212115027、当天 5,884 行 |
| HANA 源端 | 43,592,054 行，AEDAT 无 NULL，同样 99.72% 是 `00000000`，MAX(AEDAT)=20261211 |
| HANA 源端 | MANDT=800 共 28,476,492 行；CPUDT=20261212 的 6,154 行 AEDAT 全是 `00000000` |

→ **AEDAT 空是 SAP 源端本身的状态，不是 ETL 丢列**；表数据是新鲜的。

修复（代码 + 数据）：

1. `health.rs`：新鲜度 SQL 支持逗号复合列（`MAX(CONCAT(a,b))`）；新增 `date_only_grace()`；
   `pick_date_col()` 的优先级改为 CPUDT/ERDAT 在 AEDAT 前，并自动带时间列。
2. 生产契约 `data_contract` id=21（MATDOC）的 `date_col` 由 `AEDAT` 改为 `CPUDT,CPUTM`。
3. 部署镜像 `data2x:20261212-1220`（含上面改动），16 个单元测试覆盖：173 passed。

修复后预期：`MAX(CONCAT(CPUDT,CPUTM))` 与当前时间差约 40 分钟 → 绿。

## 8. 自查命令

```bash
# Doris 侧：这张表用什么列算新鲜度、算出来是多少（以 MATDOC 为例）
mysql -h127.0.0.1 -P9030 -uroot -e \
  "SELECT MAX(CONCAT(CPUDT,CPUTM)) FROM SAPDATA.MATDOC"

# DATA2X 生产库：契约怎么配的
python3 -c "import sqlite3; c=sqlite3.connect('/data/data2x/data2x.db'); \
print(list(c.execute(\"select id,tbl,date_col,max_lag_secs from data_contract where tbl='MATDOC'\")))"

# 最近的健康样本（MATDOC）
python3 -c "import sqlite3; c=sqlite3.connect('/data/data2x/data2x.db'); \
print(list(c.execute(\"select tbl,state,status,ts,detail from data_health where tbl='MATDOC' order by ts desc limit 5\")))"
```