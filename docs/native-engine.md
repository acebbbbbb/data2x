# 原生直连引擎（已取代 SeaTunnel）

`DATA2X_ENGINE=native`（默认）走 Rust 原生直连：读 HANA / MySQL → 拼 CSV → N 路并发 `_stream_load` 写 Doris。
`DATA2X_ENGINE=seatunnel` 可切回旧通路（代码保留，能力清单里那 17 项都还在）。

## 为什么换

SeaTunnel 在这个场景里三处结构性短板，都改不了：

1. **JSON 每行重复字段名**：MARA 328 列一行 JSON ≈ 5KB，其中约 3KB 是字段名；CSV 同样一行 ≈ 2KB。
2. **一张表只有一个 sink writer**：并行度受源端 split 数限制，SAP 的 CHAR 主键切不了，永远只有 1 路 stream load。
3. **JSON 序列化在 JVM 里做**：328 列 × 2k 行/秒 = 每秒 65 万个字段的字符串拼接，CPU 全耗在这。

## 实测（同一台 HANA、同一台单 BE Doris）

| 场景 | SeaTunnel | 原生直连 | 提升 |
| --- | --- | --- | --- |
| MARA 30 列（800,513 行） | 10,800 行/秒 | **75,673 行/秒**（10.6s，149.8MB） | 7.0× |
| MARA 328 列（800,513 行，1.16GB） | 2,139 行/秒 | **9,236 行/秒**（86.7s） | 4.3× |
| 平台级：T001W + MARA 30 列一次运行 | — | 21.1s 跑完（含建表、行数校验） | — |
| 平台级：EKPO 380 列 + PRCD_ELEMENTS 69 列并发 | — | 见下（受单 BE 写入上限约束） | — |

两条通路的行数都校验为 **源 = 目标**（800,513 = 800,513）。

读端 HANA 探针：MARA 30 列 72,002 行/秒、328 列 9,441 行/秒。

更正（2026-11 实测）：**瓶颈不是“单 BE ≈ 50MB/s 上限”，而是每条源端读取流**。写入并发 1/2/4/8 路吞吐完全一样
（51.6–52.0k 行/秒），期间 BE CPU 只有 12–26%；而 reader 数 1/2/3 → 52k/104k/155k 行/秒线性扩展，
一个任务里 10 张表能跑 370k 行/秒（≈69MB/s）。详见 README「吞吐与并发实测」。

## 能力清单：SeaTunnel 提供的 → 原生怎么实现

| # | 能力 | 原 SeaTunnel | 原生实现 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | HANA 源读取 | jdbc source | `engine/source.rs` 的 `hdbconnect` 游标流式读 | 完成 |
| 2 | MySQL 源读取 | jdbc source | `mysql_async` 桥成同步流（代码就绪） | 完成（Doris 走 MySQL 协议实测通过） |
| 3 | 目标表自动建表 | `CREATE_SCHEMA_WHEN_NOT_EXIST` | `ddl.rs` 生成 + Doris 执行 `CREATE TABLE IF NOT EXISTS` | 完成 |
| 3b | 源表新增字段自动补列 | 无（手工 ALTER） | 自动建表且目标表已存在时，按源列类型映射执行 `ALTER TABLE … ADD COLUMN … NULL`（只增可空列，不改类型/不删列；新增列为源主键或目标表是分区 MV 基表时拒绝并报错） | 完成（2026-12-18） |
| 4 | 字段裁剪/映射 | source query + sink fields | SELECT 指定列，CSV 列序 = 目标列序 | 完成 |
| 5 | WHERE / 切片增量 | source query 拼条件 | 复用 `conf::where_clause`，同一套条件拼进 SELECT | 完成 |
| 6 | 类型转换 | 连接器内部 | 数值裸写、字符串加引号、NULL 写 `\N`、时间戳 ISO | 完成 |
| 7 | 写 Doris | doris sink（JSON） | 自写 stream load（CSV/0x01 分隔、PUT、`Expect: 100-continue`、307 跟随、错误解析）；默认 HTTPS + 校验证书链/主机名，跳转只允许 FE 主机或显式允许的 BE（见「目标端传输安全」） | 完成 |
| 8 | 批量缓冲 | buffer-size × count | 8MB 一块，reader → 有界通道（2×N）→ uploader | 完成 |
| 9 | 并行写 | 实际单 writer | 每表默认 4 路并发 stream load | 完成 |
| 10 | 已写行数 | job-info metrics | 自己计数（rows_read / rows_loaded / bytes / 批次），2 秒落一次库 | 完成 |
| 11 | 停止运行 | `POST /stop-job` | `AtomicBool` 取消位 + 丢弃未发 chunk，5 秒内停 | 完成 |
| 12 | 失败重试 | 平台重试轮 | 平台重试轮不变；每次 load 内部 3 次重试（同 label） | 完成 |
| 13 | 运行日志 | 容器日志 | `run_event`（提交、完成行数、校验、错误原因） | 完成 |
| 14 | 行数校验 | 平台 `count_rows` | 不变 | 完成 |
| 15 | 幂等/去重 | Doris label | 每次运行 label 带毫秒时间戳，重发安全 | 完成 |
| 16 | 单表重跑 / 失败重跑 | 平台 | 不变 | 完成 |
| 17 | 调度 / 并发上限 / 告警 | 平台 | 不变 | 完成 |

**不需要移植的**：checkpoint、保存点、多引擎（Flink/Spark）、转换插件生态、CDC。

## 架构

```
job_table ──► native::Spec ──► Hub.start（tokio spawn_blocking）
                                 │
                                 ├─ ensure_table()      ddl.rs 生成 + CREATE TABLE IF NOT EXISTS
                                 ├─ reader 线程          hdbconnect / mysql_async 游标 → CSV 行 → 8MB chunk
                                 │        │ sync_channel(2×N) 背压
                                 ├─ uploader × N        PUT _stream_load（label 唯一）→ 计数
                                 └─ Progress            rows_read / rows_loaded / bytes / 批次
```

- 一个 chunk 一个 label；重试用同一 label 安全（Doris 按 label 去重）。
- **label 必须每次运行唯一**：早期版本用 `d2x_{run}_{table}_{批次}`，第二次运行 label 重复，
  Doris 把整批当已提交直接丢弃，表面 800,513 行写成功、实际表里 752,509 行。
  现在 label 带毫秒时间戳，靠行数校验兜底。
- 读端单线程（HANA 游标本来就是顺序的），读得比写得快（72k vs 48k），所以写端吃满。
- 断点续灌：失败运行留在盘上的分片，在「同步定义签名」一致时下次重放（详见 [spool-recovery.md](spool-recovery.md)）。

## 目标端传输安全（SEC-04）

Doris 连接（`conn` 表，`api/connections.rs` 校验并持久化）在原有 host / port / database / username / password 之外，
新增 4 个 Doris 专用字段；旧库由 `db::ensure_columns` 幂等 `ALTER TABLE` 补列，**旧连接默认升级为 HTTPS 且校验证书**：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `doris_scheme` | `https` | 仅 `https` / `http` 两值。`http` 是**显式**选择，才会发明文请求；UI 卡片标红「HTTP 明文」。 |
| `doris_tls_verify` | `1`（开启） | 校验证书链（系统/内网 CA + webpki 根）与主机名。只有显式关闭才跳过校验，且**每次上传都打 WARN**（仅限开发自签调试）。 |
| `doris_be_hosts` | 空 | 307/308 `Location` 允许跳转的 BE 主机 / IP 列表（逗号、空格或换行分隔）。FE 主机始终允许；未列出的 BE 一律拒绝（fail-closed）。 |
| `doris_ca_pem` | 空 | 额外信任的 CA 证书（PEM，可多张）。保存时做 PEM 解析校验；只影响 HTTPS。 |

传输实现仍保留自写的 HTTP/1.1 协议层（为了 `Expect: 100-continue` 语义完全可控），底层在裸 `TcpStream` 与 rustls `StreamOwned` 间切换；
证书链与主机名校验由 `rustls` + `webpki-roots` 完成（未新增/升级第三方依赖版本）。行为约束：

- **HTTPS 不下跳**：`https` 模式只接受 `https` 的 Location；Location 必须是无控制字符、端口合法的绝对 URL。
- **Location userinfo**：Doris FE 会把本次请求的 `username:password`（percent-encoded）写进 307/308 Location。只有 username、password 都做 URL 解码后与当前连接配置完全一致才接受；不一致或编码非法直接拒绝。即使一致，Location 的 userinfo 也只用于校验，绝不用于重发请求——实际 `Authorization` 始终由本地连接配置生成，路径和查询参数一律丢弃。
- **重定向白名单**：目标 host 必须等于 FE host，或在 `doris_be_hosts` 里；**未通过校验前不建立连接、不发送 `Authorization`**。
  校验通过后只用 Location 的 scheme/host/port 重新构造自己的 PUT 请求（含 `Expect`、label、列清单、CSV body）。
- `http` 模式仅用于显式配置的连接；日志/错误信息不回显 `Authorization`、密码或带 userinfo 的 Location 原文。
- 错误行 URL、Doris JSON 的 `Status`/`Message`/`NumberLoadedRows`/`ExistingJobStatus` 解析、同 label 重试、`too many filtered / DATA_QUALITY_ERROR` 立即失败语义不变。

连接表单（web `Connections.vue`）在类型为 Doris 时显示「Doris Stream Load 传输安全」区块：协议、证书校验、允许的 BE 主机、额外 CA；
选择 HTTP 或关闭校验时在表单内显示醒目风险提示。**升级提示**：老版本默认走明文 HTTP，升级后旧连接默认 HTTPS；
若目标 Doris 尚未开 HTTPS，需要在连接编辑页显式改回 HTTP（并承担明文风险）。

## 断点续灌与签名（DATA-01）

落盘目录 key 与 `.sig` 见 [spool-recovery.md](spool-recovery.md)。要点：签名是 `v2:sha256:<64hex>`，
覆盖连接 ID / 端点 / 库表 / 列映射 / 派生列 / WHERE / 编码版本，**不含密码**；目录名追加原始逻辑身份的 SHA-256 摘要前 16 位防清洗碰撞。
旧 FNV `.sig`、`fmt=2|...`、缺签名但留有分片的旧目录一律视为不可信：丢弃分片与 `slices.done` 并打 WARN（`reason=LegacySignature|MissingSignature|SignatureChanged`, `dropped=N`）。

## 验收结果

| 项 | 结果 |
| --- | --- |
| T001W（91 行，68 列） | 通过，源 91 / 目标 91 |
| MARA 30 列（800,513 行） | 通过，**75,673 行/秒** |
| MARA 328 列（800,513 行） | 通过，**9,236 行/秒** |
| EKPO（1,676,107 行，380 列） | 通过（见 README 实测表） |
| 停止 | 运行中停止：run 立即 `STOPPED`，表状态 4.6 秒内落定 |
| CSV 转义 | 逗号/引号/换行/反斜杠/制表符/NULL/负数小数/时间戳 全部 round-trip 一致 |
| MySQL 源（走 MySQL 协议连 Doris 9030 当源） | 3 行 → 3 行，`decimal(12,2)` 精度正确，逗号/引号/换行/NULL/负数/时间戳 全部一致 |
| WHERE 过滤 | `MATNR <= '000000000000000200'` → 只写 2 行（不是 800,513） |
| 重试 | 故意写错源表 → `FAILED`，事件里能看到「第 1 次重试提交」和重试后的失败原因 |
| 切片增量 | 复用 `conf::where_clause`，与 SeaTunnel 通路同一套条件 |
| 平台级 | UI 建任务 → 运行 → 进度实时刷新（367,779 → 763,324 → 800,513）→ 行数校验通过 |
| 大表 | EKPO 380 列 1,769,967 行（3.1GB）、PRCD_ELEMENTS 69 列 72,754,252 行（22.3GB）全部 `SUCCEEDED`，行数一致 |
| 去掉 SeaTunnel 容器 | `docker stop seatunnel` 后照常同步，页面显示「原生直连引擎 · 就绪」 |
