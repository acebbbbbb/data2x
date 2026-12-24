# DATA2X 与市面数据同步 / 建模工具的差距评估

> 评估时间：2026-12-05　评估对象：`data2x`（Rust + axum + SQLite 单二进制，SAP HANA/MySQL → Doris）
> 数据基线：Doris `warehouses` 376 张表 / 13.12 亿行（含分区副本统计）/ 42.3 GB；17 个物化视图；135 个同步任务（12 个启用）；单 BE（4C/16G）。

---

## 0. 一句话结论

DATA2X 在「SAP → Doris」这条**窄而深**的路上，功能覆盖已接近通用商业工具的核心 70%，但缺三类东西：**生产必需（认证/审计/SLA）、增量语义的完备性、建模的语义层**。缺的 80% 可做且在 1 个月量级，20%（CDC、真 HA、BW 式转换引擎）不该做。

它真正的护城河不是"同步"本身，而是**已经踩平的 SAP + Doris 方言坑**：Doris 双引号是字符串字面量、`IN` 上限 1024、HANA 参数变量上限、`DUPLICATE` 模型不能 UPSERT、单据级删除先删后插、CDHDR 覆盖率只有 6–9%、`ERDAT`+`ERZET` 组合窗口。这些在 Fivetran/Airbyte/SeaTunnel/DataX 里全都要重新踩一遍。

---

## 1. 先把坐标系摆正：它们不是同一物种

| 类别 | 代表 | 它解决的问题 |
|---|---|---|
| 商业 ELT | Fivetran、Airbyte(云版)、Informatica | 几百个 SaaS/DB 连接器，托管、自动 schema 演进 |
| 开源同步 | SeaTunnel、DataX、Airbyte(自托管)、Kettle、NiFi、Flink CDC | 通用数据搬运，需要自己运维 |
| 调度 | DolphinScheduler、Airflow、Azkaban | DAG 编排、依赖、回填、SLA |
| 建模/语义层 | SAP BW/4HANA、SAP Datasphere、dbt、帆软、Cognos | 分层建模、指标口径、行列权限、查询语义 |

DATA2X 目前横跨「同步 + 轻调度 + 轻建模」三格的一小片。所以"缺什么"必须横着说，竖着比没有意义（比如拿它比 Fivetran 的连接器数量，或比 BW 的星型模型）。

---

## 2. 功能维度对比

| # | 能力 | 市场基准 | DATA2X 现状 | 差距 | 能否做 | 工作量 |
|---|---|---|---|---|---|---|
| 1 | 连接器广度 | Fivetran 宣称 500+；Airbyte 600+；SeaTunnel 200+；DataX 50+ | **2**（HANA、MySQL） | 大 | 能 | 每源 3–5 天 |
| 2 | 增量策略 | 自动选 CDC / 时间戳 / 整表 | 手工选：时间戳窗口、单据队列、年扫、`:since` 参数 | 中 | 能（补「无时间戳表游标分页」） | 3–5 天 |
| 3 | CDC（日志级） | Flink CDC、Fivetran HVR、SLT | **无**（且 HANA 生产只读，无 trigger/SLT） | 大 | **不建议** | — |
| 4 | 全量/增量合并语义 | 自动判断 | `truncate_before` / UPSERT / `delete_before` 手选 | 中 | 能（按模型类型给默认值 + 校验） | 2 天 |
| 5 | Schema 演进 | 自动加列/改类型 | 自动加列已实现（2026-12-18：自动建表模式下源表新增字段自动 `ADD COLUMN`；写入已有表不自动改；新增主键列/分区 MV 基表会拒绝），类型变更不检测 | 小 | 能（改类型） | 2 天 |
| 6 | 数据质量 | dbt tests、BW 校验例程、Great Expectations | 有对账（`compare.rs`，68 表逐年比对） | 中 | 能（行数/唯一/非空/枚举断言 + 阻断） | 1 周 |
| 7 | 血缘 | dbt docs、Fivetran lineage、BW 影响分析 | **无** | 中 | 能（**读 dbt `manifest.json`，数据已现成**） | 3–5 天 |
| 8 | 语义层（指标/维度/口径） | BW InfoObject/InfoCube；dbt metrics；AtScale | **无**（只有 ODS 表和 SQL 视图） | 大 | 能（轻量 YAML → SQL → API） | 2–3 周 |
| 9 | 调度 DAG / 依赖 | Airflow、DS | **明确不做任务间依赖**（用户拍板：任务互相独立） | — | 不做（是设计选择） | — |
| 10 | 回填 / 补数 | Airflow backfill、BW process chain 重跑 | 有 `params` 传参 + 按年/按单据重跑脚本 | 小 | 能（做成 UI 一键回填） | 3 天 |
| 11 | 高可用 | 云服务 SLA；Airflow 多 scheduler | 单进程 + SQLite；有 watchdog 自动拉起 | 大 | **不建议**（单机场景收益低） | — |
| 12 | 认证 / RBAC / 审计 | 全部商业工具必备 | **0**：无登录、无角色、无操作日志 | **致命（生产合规）** | 能 | 3–5 天 |
| 13 | 监控告警 | 全都有 | run 记录、重试、企业微信 webhook、`/api/health` + deps、`HealthOnFailure=restart` | 小 | 补飞书/钉钉/邮件即可 | 1–2 天 |
| 14 | 断点续灌 | Fivetran state、Airbyte state | **刚做**：spool 落盘 + 分片 ack + 重放（硬杀进程实测补齐） | 打平 | — | 已完成 |
| 15 | 零停机重建 | 影子表（少数工具支持） | `refresh_table.py` 探针表 + 原子 `REPLACE WITH TABLE` | **领先** | — | 已完成 |
| 16 | 数据脱敏/列加密 | 商业工具有 | 无（连接密码 AES-GCM 加密存储） | 小 | 能（Doris 列级 mask） | 按需 |
| 17 | 多租户 / 多环境 | 有 | 无（单实例单库） | 中 | 不做 | — |

**小结**：真正影响"能不能上生产"的只有 #12（认证/审计），其次是 #6/#7（质量/血缘）和 #8（语义层）。#1/#3/#11 属于"另一类产品"的能力，硬追 ROI 极低。

---

## 3. 稳定性：拿实测说话

| 故障形态 | 是否发生过 | 现状与数据 |
|---|---|---|
| Doris BE 内存超限 | **是**（2026-12-04 01:56 BE `SIGABRT`，coredump 250 MB） | 根因：FE `-Xmx4096m` + BE `mem_limit=70%`（10.75 GB）> 物理 15.36 GB。已调 FE 3 GB / BE 60%，MV 任务失败率 **17.8% → 5.1%**（39 次任务仅 2 败） |
| MV 刷新相互挤占内存 | 是（24h 内 226/1268 次失败） | FE 物化任务消费线程 10 → 2；17 个 MV 全恢复 RUNNING；仍失败仅 MATDOC / CUSTOMERBALANCE |
| 进程崩溃后不自愈 | 是（quadlet `oneshot` unit 不重启） | 已加 `doris-watchdog.timer`（60 s 幂等拉起）+ 容器 `HealthOnFailure=restart` + `RestartSec=5` |
| 服务假死（unhealthy） | 设计缺陷 | `/api/health` 原来恒返回 `{"ok":true}`，不查库；已改成 2 s 超时 `SELECT 1`，不健康返回 **503**；`/api/health/deps` 并发探下游 |
| 运行中途被杀 | 是（人为 `Stop-Process`） | 启动时 `reconcile_orphan_runs` 把遗留 `RUNNING` 标 FAILED；spool 分片重放实测 967,841 → 1,450,635 行补齐 |
| 数据重复 | 不可能（设计保证） | stream load `label = d2x_{run_table_id}_{run_id}_p{seq}` + UNIQUE 模型 → 天然幂等 |
| 单点故障（整机） | 无 HA | 单进程 + SQLite；容器卷备份（`data2x-0.5.1.tar` 等）；**结论：接受单点，靠备份 + 快速重建**，不做 HA |
| 并发写串行 | 是（5 进程共享 SQLite WAL） | `busy_timeout=10s`；实测 17 个 MV + 12 个同步任务同时跑未出现锁死 |
| 无操作审计 | **是（空白）** | 谁改了任务/连接/删了表，查不到。这是生产环境第一优先要补的 |

对照基准：Fivetran 承诺 99.9% SLA（云）、Airbyte 自托管无 SLA、BW process chain 可整链重跑。我们的可用性从"靠人盯"提升到了"watchdog + 健康检查 + 幂等重跑"，但**没有审计和权限，多人环境下责任不可追溯**。

---

## 4. 性能：实测 vs 参考基准

| 环节 | DATA2X 实测 | 参考水平 | 结论 |
|---|---|---|---|
| HANA 抽取 | 单游标 2,000 行 / 0.41 s ≈ **4,900 行/s** | DataX 单机 1–2 万行/s（无 SAP 适配） | 受 SAP 侧 + 单连接限制，合理 |
| HANA 并发 | 4 路并发**服务端不退化**（0.42–0.48 s），但 wall 1.8 s ≈ 四路之和 | — | 根因是每请求新建连接被串行化 → 已加**连接池 + 按 GJAHR 切片并发读** |
| Doris 写入 | stream load **≈3,800 行/s**（BSEG 1.37 M 行 / 6 分钟） | Doris 单 BE 通常 1–5 万行/s | 瓶颈在单 BE + 单 HTTP 连接；提高 uploader 并发可到万级 |
| 全量搬运 | 306,831,385 行（67 表）/ 一轮 | — | 一次性全量按小时级，日常增量分钟级 |
| 补数 | BSEG 46.7 M 行 / 分 6 年 / ≈3.5 小时 | — | 分年跑避免单次 4,670 万行把 BE 打崩（历史事故根因） |
| 查询（视图现算） | BILLING 8.9–9.6 s；加年份过滤 **3.97 s**；SALES 7.5–9.7 s | — | 等于 HANA 视图的语义，但不是 HANA 的响应（HANA 靠内存列存） |
| 查询（物化） | MV 直查 **0.02–0.09 s** | — | 比 HANA 快约 50–100 倍 |
| 刷新成本 | MV COMPLETE 30 s / **分区增量 PARTIAL 18–21 s** | — | 分区化后每次只算变化的那一年 |

**性能结论**：吞吐不是短板（够用），**卡点是"预计算维护成本"而不是"跑得慢"**。真正的性能缺口在查询侧——要么接受视图 4–10 s，要么维护物化。

---

## 5. 对标 SAP BW / BW4HANA：缺的是一整层

BW 的价值链：

```
InfoObject(主数据/单位/层次) → ADSO(明细/写优化) → CompositeProvider/InfoCube(汇总)
   → BEx Query(语义查询) → 分析授权(行列级)     ＋ Process Chain(调度) ＋ 转换规则(清洗)
```

DATA2X 的对应物：

| BW 环节 | DATA2X 对应 | 差距 |
|---|---|---|
| InfoObject（主数据语义） | ODS 原样表 | 无主数据管理、无单位/货币换算、无层次 |
| ADSO / DSO | Doris 明细表（`warehouses` 376 张） | 有，但没有变更历史（SCD2） |
| InfoCube / CompositeProvider | 物化视图 / 普通表 | 有汇总能力，但没有星型模型与聚合导航 |
| BEx Query（语义查询） | `dataapi.rs`（1,548 行）+ 视图 | 有 API，但**没有指标/维度的统一定义（口径）** |
| 分析授权 | **无** | 没有行列级权限 |
| Process Chain | cron + 任务调度 | 有，但无 DAG 依赖（符合"任务独立"的设计） |
| 转换规则 | 手写 SQL | 无规则引擎（也不建议做） |

**可做的三件（按 ROI）**
1. 轻量语义层：`metrics.yml` 定义指标/维度/过滤 → 生成 SQL → 挂到 Data API（2–3 周）。
2. 血缘/影响分析：直接读 dbt `manifest.json` 的 `depends_on` 边（3–5 天，数据已现成）。
3. SCD2 变更历史：dbt `snapshot` 现成能力（1 周）。

**不建议做**：完整 InfoCube 星型建模 + 聚合导航 + 转换规则引擎。那是 10 人年量级，且和"用 dbt + Doris 做现代数仓"的路线冲突。

---

## 6. 差距清单：能不能做、值不值得做

### S（1–3 天，立即补）
- 登录 + 会话（最小：账号密码、bcrypt、Cookie/JWT）
- 操作审计日志（谁在什么时候改了任务/连接/跑了什么）
- 运行 SLA 告警（超过 N 分钟未完成 / 连续失败 M 次）
- 通知渠道补飞书、钉钉、SMTP

### M（1–2 周）
- RBAC（管理员 / 编辑 / 只读）+ API Token
- 数据质量断言（行数偏差、唯一、非空、枚举）+ 失败阻断下游
- 增量策略智能默认（按表类型/是否有时间戳自动推荐，UI 只让人确认）
- 语义层 v1（指标 YAML → SQL → API）
- 回填 API（按日期区间/主键区间一键补数）

### L（1–2 月，按需）
- 更多源：MSSQL / Oracle / SAP OData（每源 3–5 天，凑成矩阵才像"平台"）
- 血缘可视化（dbt manifest + 表级依赖图）

### 明确不做（写进文档，避免反复讨论）
- CDC（HANA 生产只读，无 SLT/trigger；且增量已用"时间戳 + 单据队列 + 年扫"覆盖 99%+）
- 真 HA / 多副本调度（单机 8C/16G 场景 ROI 为负；用备份 + 5 分钟重建代替）
- 12 微服务拆分（当前 5 服务已足够，再拆只增加运维面）
- BW 式转换规则引擎 / InfoCube 星型模型
- 多租户

---

## 7. 总结

| 维度 | 相对商业工具 | 说明 |
|---|---|---|
| 功能覆盖 | **~70%**（在 SAP→Doris 这条路上） | 连接器少是定位问题，不是缺陷 |
| 稳定性 | **~60%** | 幂等/重放/健康检查/看门狗都有了；缺认证、审计、SLA 告警 |
| 性能 | **~55–60%** | 吞吐够用；查询侧依赖预计算，预计算维护成本高 |
| 建模能力 | **~30%**（对标 BW） | 有 dbt 壳子；缺语义层、血缘、质量门禁、SCD2 |
| SAP 适配深度 | **超过所有通用工具** | 方言/模型/单据级增量这些坑，别人都要重踩 |

**三句话行动建议**
1. 先花 3–5 天补「登录 + 审计 + SLA 告警」——这是能不能算"生产系统"的分水岭。
2. 再花 1–2 周把「增量语义」闭合（无时间戳表的游标分页、策略自动推荐、回填 API）。
3. 然后花 3 周把建模从「dbt 壳子」升级成「带口径的语义层」（指标 YAML + 血缘 + 质量门禁）。
