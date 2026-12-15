# v0.11.0：列级质量断言的定时调度 + 异常检测算法

日期：2026-12-05
上一版：v0.10.0（数据健康 / 备份 / DAG / 权限 / 目录 / 网关）

这一版只补两件事，都是「数据健康」那条线的延伸：

1. **质量断言不再只挂在任务后面**：每条断言可以配置 `interval_mins`，到点由调度器
   自己跑，和同步任务解耦。
2. **异常检测**：对巡检采到的指标序列做稳健统计，把「这次数值和过去不像同一个东西」
   的点挑出来（停更 / 突刺 / 慢性漂移），而不是只看固定阈值。

---

## 一、列级断言的定时调度

### 为什么

v0.8.0 的断言只有一个触发点：任务同步成功之后。这留下两个盲区：

- 表**不再更新**时，任务不跑，断言也就不跑——恰恰是最该报警的时候没人看。
- 断言想按「每 10 分钟检查一次主键重复」这种节奏跑，没有地方配。

### 怎么用

`quality_check` 增加两列（`db.rs` 的 `ensure_columns` 自动补，老库不用手工迁移）：

| 列 | 含义 |
| --- | --- |
| `interval_mins` | `0`（默认）= 只在任务跑完后执行；`>= 5` = 每隔多少分钟自动执行 |
| `last_run_ts` | 上次定时执行的 unix 秒，调度器用来判断是否到期 |

接口不变，`POST/PUT /api/quality/checks` 的 body 多一个可选字段：

```json
{
  "name": "VBAK 行数（每 30 分钟）",
  "kind": "row_count",
  "table_name": "VBAK",
  "params": {"min": 1},
  "severity": "warn",
  "enabled": true,
  "interval_mins": 30
}
```

校验规则：`0..=10080`，且 `>0` 时最小 **5 分钟**（断言要查 Doris，太密会把库打满）。

### 实现要点（`engine/quality.rs`）

- `pub async fn tick(&AppState)` 由调度器每 15 秒调用一次，内部 60 秒节流；
  查 `enabled = 1 AND interval_mins > 0`，按 `last_run_ts + interval_mins*60 <= now` 判到期。
- **先推进 `last_run_ts` 再执行**：Doris 挂了不会每 60 秒重打一次。
- 进程内 `in_flight` 集合防止同一断言被两轮 tick 同时跑（长查询 > 15 秒时会撞上）。
- 告警只在「**由好变坏**」时推送一次（比对 `quality_result` 上一条的 `ok`），
  持续失败不会每轮刷屏；级别仍是 `severity = error` 才推。
- 没有 job 上下文的断言用 `doris_cfg(state, None)` + `resolve_target(..., job_id=0, ...)`：
  库名取 `table_name` 里的 `db.table`，没有就用连接默认库。

---

## 二、异常检测算法（`engine/anomaly.rs`）

### 为什么不用 Prometheus

v0.10.0 已经用 SQLite 分钟表替代了 Prometheus（省 3 个进程、约 400 MB 内存）。
异常检测同理：输入是 `data_health` 里已经采到的序列，算法在内存里跑几十个点，
不需要额外组件、不需要时序库。

### 三种检测器（都是可解释的）

| 方法 | 抓什么 | 判据 | 级别 |
| --- | --- | --- | --- |
| `flatline` | 同步停了 / 表被清空后没写回 | 连续 `>= 4` 次巡检行数**完全相同**且不为 0 | warn |
| `mad` | 单点突刺（翻倍、腰斩） | `\|x - median\| / (1.4826 * MAD) > 3.5`（> 6 升 error） | warn / error |
| `cusum` | 每天涨一点、单看都不超标的慢性漂移 | 双侧累积和 `S+ / S- > 5`（k=0.5） | warn / error |

### 首轮上线踩的两个坑（已修）

第一版在线上首轮就报了 20 条异常，其中大量是噪音，暴露出两个判据缺陷：

1. **只讲统计显著性，不讲业务显著性**：BSEG 从 64,981,036 涨到 64,981,154
   （0.0002%）也被判 `cusum` 漂移——大表每天在长，MAD 却很小，Z 分数必然大。
   修法：加**相对变化下限**（行数 2%、新鲜度 10%），不达标直接不报。
2. **flatline 不分对象**：17 个 Doris MV 的行数在「基表没变」时当然不变，
   全被判成停更。修法：flatline 只对**同步表**生效，且要求
   「历史上出现过变化」或「最近 36 小时内有成功同步」（后者才是真信号：
   任务在跑却没写进新行 = 静默空转）。MV 只保留突刺/漂移检测。
3. 另外加**单轮推送上限 5 条**：首轮基线不足时可能一次挑出十几条，剩下的只落库，
   页面上看得到，不刷企业微信。

设计细节：

- **窗口**：`DATA2X_ANOM_HOURS` 默认 24 小时（15 分钟一个点 ≈ 96 个）；至少 8 个点才下结论。
- **基线不含当前点**：避免当前值污染自己的基线。
- **MAD=0 时退化**：序列稳定得像假的（MAD=0）时改用相对变化判据，偏离 100% 才报。
- **新鲜度只做上冲检测**：新鲜度归零说明任务刚跑过，是好事，不报；只报「越来越旧」。
- **去重**：同一对象同一指标 2 小时内只记一条（`data_anomaly` 查重），持续异常不刷屏。
- **每个对象每轮最多一条**：优先 `error`。
- **只有 error 推企业微信**，warn 只在页面看得到。

### 存储与接口

新表 `data_anomaly`（`db.rs`）：

```
id, at, kind(mv|table), conn_id, schema, tbl,
metric(rows|freshness_secs), value, baseline, score,
method(flatline|mad|cusum), level(warn|error), detail, notified
```

| 接口 | 说明 |
| --- | --- |
| `GET /api/anomalies?hours=24&level=&kind=&limit=200` | 列表（时间倒序） |
| `GET /api/anomalies/summary?hours=24` | 按级别 / 按算法 / Top 对象聚合 |
| `POST /api/anomalies/scan` | 立即跑一轮（手动触发），返回 `{found}` |

定时：`engine/anomaly::tick` 由调度器调用，默认 **每小时** 扫一次
（`DATA2X_ANOM_SECS` 可覆盖，60..86400）。15 分钟的采样点，小时级扫描足够，
也不会和同步任务抢 Doris/SQLite。

### 页面

「数据健康」页新增「异常检测」区：级别/算法统计 chips + 最近 72 小时异常列表
（时间 / 对象 / 指标 / 检测方法 / 级别 / 一句中文说明）+「立即扫描」按钮。
质量断言表单新增「定时执行（分钟）」字段，列表新增「定时」列。

---

## 三、验证与门禁（2026-12-05）

- `cargo fmt --all -- --check` 干净
- `cargo clippy -p data2x-server --all-targets --offline -- -D warnings` 0 警告
- `cargo test -p data2x-server --lib` **128 passed / 0 failed**
  （新增 `engine::anomaly` 7 个单测：窗口不足不下结论、flatline、新鲜度忽略 flatline、
  突刺判 error、慢性漂移判 cusum、稳定序列安静、median/MAD 稳健性）
- 本机端到端冒烟（debug 二进制 + 生产库副本，8791 端口）：
  - 建一条 `interval_mins=30` 的 `row_count` 断言 → `GET` 回读 `interval_mins=30`、`last_run_ts=0`；
  - `interval_mins=2` → **400**「interval_mins 最小 5 分钟」；
  - 把 `last_run_ts` 拨回 1 小时 → 调度器 10 秒内自动执行，`quality_result` 写入
    `699826 / ok=true`，日志「定时质量断言：VBAK 行数（每 30 分钟） -> 通过」；
  - 注入两条合成序列（`ZZ_ANO_SPIKE` 尾部 1000→5000、`ZZ_ANO_FLAT` 连续 12 次 777）
    → `POST /api/anomalies/scan` 返回 `found=2`，分别判 `mad/error` 与 `flatline/warn`；
  - `GET /api/anomalies/summary` 返回 `by_level{error:1,warn:1}`、`by_method{mad:1,flatline:1}`。
- 前端 `npm run build` 通过（`DataHealth-VcTwFEmy.js` 19.76 kB）。

---

## 四、还没做的

- 断言目前只支持「单列 / 单表」范围，跨表一致性（父子表行数相等）还没做。
- 异常检测的基线是「最近 24h 的常态」，不识别周期性（周一 vs 周末）；如需按星期
  分桶，要在 `data_health` 里加周内位置维度。
- 检测结果还没有「标记已处理 / 忽略」功能，长期噪音需要人工调阈值（契约里的
  `row_delta_pct` / `max_lag_secs`）。
- 断言的定时任务不进 `run` 表，因此不会出现在「运行记录」页；要看执行历史看
  `quality_result` 或 `/api/quality/results`。