# v0.10.0 变更说明：数据健康（巡检 / 契约告警 / 变更影响）

发布日期：2026-12-05

## 为什么做这个

12-05 的 BILLING 物化视图事故暴露了一个结构性缺口：

- 我为了给 SALES 做分区增量，把 `VBAK` 换成了 `GJAHR` 分区表（基表 schema change）；
- 引用 `VBAK` 的分区 MV `ZTBI_FICO_BILLING_ALL_OPT` 当场变成 `SCHEMA_CHANGE`，Doris 不会自愈；
- **它每 30 分钟失败一次，持续 8 小时，平台一条告警都没发**——因为控制面只监控「自己发起的 run」，
  Doris 内部的 17 个 MV 作业完全在监控面之外。

同类问题还有：BSEG 少了 4,670 万行，是手写脚本对账才发现的。

所以 v0.10.0 补三件事：**巡检**（看得见）、**契约告警**（叫得醒）、**变更影响**（改之前先知道会打断谁）。

## 一、数据健康巡检

每 15 分钟一轮（`DATA2X_HEALTH_SECS` 可调，下限 60 秒），采样两类对象：

| 对象 | 怎么采 | 判红/黄的条件 |
| --- | --- | --- |
| Doris 物化视图（自动发现，无需配置） | `mv_infos()` 的 `State`/`RefreshState`、`tasks("type"="mv")` 聚合最近成功时间与近 1 小时失败数、`COUNT(*)` 取行数 | `State != NORMAL`（基表 schema change）必红；1 小时失败 ≥2 红、单次失败黄；最近成功超 3 小时红 |
| 同步目标表（契约驱动） | `COUNT(*)`、可选主键去重行数、`MAX(date_col)` 算新鲜度，或用「最近一次成功运行」代理 | 空表红（有任务在跑时为黄）、滞后超限红、源端差 >5% 红、>1% 黄、行数环比暴跌黄 |

样本写 `data_health` 流水表，保留 90 天。列表接口取「每个对象最新一行」。
对象状态变化（红/黄）会写 `health_alert` 并推送（同对象 30 分钟内只推一次，避免刷屏）。

接口：

- `GET /api/datahealth/overview` — 红/黄/绿计数、最近采样时间、最多 10 条问题
- `GET /api/datahealth/objects?kind=&status=&q=&limit=` — 最新样本
- `GET /api/datahealth/history?kind=&conn_id=&schema=&tbl=&hours=` — 单对象走势
- `POST /api/datahealth/sample` — 立即巡检一次
- `POST /api/datahealth/seed` — 按启用中的任务自动生成契约（默认滞后 36 小时、环比 30%）

## 二、数据契约

`data_contract` 表定义「这张表应该长什么样」：

- `max_lag_secs` 数据滞后上限（按 `date_col` 的最大值算）
- `row_delta_pct` 行数环比允许跌幅（全量重载期间自动跳过，避免误报）
- `src_conn_id`/`src_schema`/`src_tbl` 可选源端对账，差值超 1%/5% 判黄/红
- `key_cols` 可选，配了就额外算主键去重行数（用于发现重复写入）

初始一批契约由 `POST /api/datahealth/seed` 从任务推导：所有启用任务的写目标表，
日期列按 `ERDAT/AEDAT/FKDAT/BUDAT/...` 优先级挑，挑不到则用「最近一次成功运行」当新鲜度代理。

## 三、变更影响分析

`GET /api/impact?schema=&table=` 返回：

```json
{
  "schema": "warehouses", "table": "VBAK",
  "mvs": ["ZTBI_SD_CUSTOMERBALANCE", "..."],
  "partitioned_mvs": [],
  "jobs": [[97, "ZTBI 五视图（小固）"], [113, "SO 单号增量"], [179, "兜底·VBAK（近 3 个月）"]],
  "risk": "high",
  "advice": "…"
}
```

风险等级：命中**分区 MV** → `critical`（基表 schema change 会让 MV 变 `SCHEMA_CHANGE` 且不自愈），
命中普通 MV → `high`，只有任务在写 → `medium`，没有依赖 → `low`。

改表之前先查这个接口，是这次事故唯一能提前拦住的地方。

## 界面

新增「数据健康」页（侧栏第 7 项）：

- 顶部 5 张 KPI（异常 / 注意 / 正常 / 巡检对象 / 最近巡检）
- 对象列表：状态、行数、新鲜度、说明；点行展开 24 小时行数走势
- 「变更影响」卡片：填 schema + 表名，出风险等级、MV 列表、写入任务与建议
- 「数据契约」卡片：阈值列表、编辑抽屉、按任务一键生成

## 明确没做

- 不做列级数据质量断言调度（v0.9.0 的 `/api/quality` 仍可手动/任务后跑，但没有按表定时跑）
- 不做异常检测算法（季节性、突变点检测）——先用「阈值 + 环比」这种看得懂、好排障的规则
- 不做历史基线的自动学习（阈值要人定，`seed` 只是给一个保守默认值）
- 巡检不采样 HANA 源端全表行数（只在对账契约里配了才查，避免每 15 分钟扫生产库）

## 升级注意

1. 新增 3 张表（`data_health`/`data_contract`/`health_alert`），启动时自动建，无需迁移。
2. 巡检在调度器的 tick 里跑，15 分钟一次；首次启动若契约表为空，会**自动**为启用任务的写目标表建契约（note 标「自动生成」）。
3. 告警走 `notify` 的启用渠道；没有启用渠道时只落库不推送。
4. 巡检会连 Doris（`mv_infos`/`tasks`/`COUNT(*)`）与目标表，**大表的 `COUNT(*)` 有成本**：
   单表计数建议只在契约里开，默认只对启用任务的写目标表开。