# 落盘（spool）与断点续灌

> 适用：native 引擎、大表全量同步、Doris stream load 失败重试。
> 相关代码：`crates/data2x-server/src/engine/spool.rs`、`engine/native.rs`。

## 1. 为什么落盘

native 引擎的 reader 线程把导出的 CSV 分片先写到本地目录（`fsync` + 原子 rename），
uploader 线程再逐片 `stream load` 进 Doris。这样：

- Doris 短暂不可用、tablet 在迁移、网络抖动时，数据在盘上，重试不重读源库；
- 进程被杀 / 机器重启后，下次运行能接着写，不用把几百 GB 的表从头再读一遍；
- 切片（HANA 按年/月切）完成一片记一片，断点续灌以切片为单位。

## 2. 目录协议

目录：`<DATA2X_DB 所在目录>/spool/<src_schema>_<src_table>__<dst_db>_<dst_table>_<16位身份摘要>/`

- 目录名里的库表部分只保留可移植字符（非字母数字/`_`/`-` 一律换成 `_`）；末尾 16 位是
  `sha256(JSON{v:2, src_conn_id, dst_conn_id, src_schema, src_table, dst_db, dst_table})` 的前 16 位。
  因此 `A.B` / `A_B` / 中文表名这类清洗后同形的原始逻辑身份**不会共用目录**，换源/目标连接也会换目录（DATA-01）。

| 文件 | 含义 |
| --- | --- |
| `p{seq:012}.csv` | 分片正文（`\x01` 分隔、`\n` 换行、`"` 包裹，与 stream load 头一致） |
| `p{seq:012}.csv.json` | 分片元数据 `{"rows":N,"bytes":M}` |
| `p{seq:012}.tmp` | 写一半的临时文件，不参与重放 |
| `slices.done` | 已完成的切片键（断点续灌的断点） |
| `.sig` | **同步定义签名**（见下） |

成功结束会删除整个目录；失败时**故意保留**，留给下次重放。

## 3. 签名守卫（`.sig`，DATA-01）

重放的前提是：磁盘上的分片和本次运行是**同一个连接身份、同一种编码、同一份目标定义与数据范围**。
所以每次开跑前计算签名（`engine/native.rs::spool_sig`）：

```
v2:sha256:<64 位小写 hex>
```

摘要输入是一个固定字段的 JSON（`format:3`），覆盖：

- **编码版本** `SPOOL_ENCODING_VERSION`（当前 `1`；分片正文编码规则变了就 bump，签名随之改变）；
- **源连接身份**：连接 ID、kind、规范化 host、port、database、username；
- **目标连接身份**：连接 ID、kind=`doris`、规范化 host、HTTP 端口、目标库、username；
- 源 schema / 源表 / 目标表；
- 源列序（CSV 列序）、目标列、派生列（`extra_exprs`：目标列名 + 表达式）；
- WHERE 条件与 `select_sql()`（含切片列/过滤表达式）；切片谓词本身不进签名（`slices.done` 单独按 label 记录）。

**密码绝不进入签名、目录名、`.sig` 或日志**；密码轮换不应让已落盘分片失效。用户名变化会换签名（可见数据归属不同）。
`host` 规范化：去空白、去 IPv6 方括号、去尾点、IP 取规范形式、域名小写。

`.sig` 只保存签名摘要本身。`Spool::open_for` 只在 `.sig` 是**当前格式**且与本次签名完全一致时保留分片；
否则 `wipe_parts()` 同时清掉分片与 `slices.done`，从头重读，并打 WARN（`reason=` 说明原因）：

| 盘上状态 | `dropped` | `reason` |
| --- | --- | --- |
| 空目录首次建立（无旧分片） | 0 | 无（不告警） |
| `.sig` 是旧 FNV-1a 64 位（16 hex）、旧 `fmt=2\|...`、未知版本或截断内容 | 旧分片数 | `LegacySignature` |
| 没有 `.sig` 但留有分片（老版本目录） | 旧分片数 | `MissingSignature` |
| `.sig` 是当前格式但与本次签名不同（换连接/端点/库表/字段/WHERE/派生列/编码版本） | 旧分片数 | `SignatureChanged` |

```
WARN 落盘目录里的 .sig 是旧格式（旧版本/FNV 指纹），不可信，已丢弃旧分片与切片断点并从头读取 dst=... dropped=N reason=LegacySignature
```

**旧 `.sig` 不得默认可信**：即使旧签名文本恰好非空、看起来像摘要，也不按它续灌。

## 4. 失败语义

- 重放阶段的错误**不会**被 `?` 提前返回吞掉：先记下来，收尾按
  `上传错误 > 重放错误 > 读取错误` 的优先级报告；重放失败时不再读源库（读了也发不出去）。
- 失败信息里会标明 `重放的是上次运行留在盘上的旧分片`，便于把「旧数据脏」和「本次读取脏」分开。
- `load_error_retryable()` 只对**可能自愈**的错误退避重试（连接/超时/tablet 迁移/内存不足，
  `2s→4s→8s→16s→30s`，最多 5 次）；
  命中 `DATA_QUALITY_ERROR`、`Column count doesn't match`、`Unknown column`、`Access denied`、
  `must be not null`、`Label already exists` 等确定性错误时**立即失败**，不再白等 60 多秒。

## 5. 运维

| 变量 | 作用 |
| --- | --- |
| `DATA2X_SPOOL=0/false/off/no` | 关闭落盘（退回纯内存通道，省磁盘但断点不保） |
| `DATA2X_SPOOL_DIR` | 落盘根目录，默认 `<DATA2X_DB 目录>/spool` |
| `DATA2X_SPOOL_MAX_MB` | 单个分片上限，默认 4096（4GB） |

想强制重读：删掉对应目录，或只删目录里的 `.sig`（下次开跑会判定不一致并清空分片）。
容器部署时 spool 在 `/data/spool`（挂载卷内），`podman exec data2x du -sh /data/spool` 可看占用。

## 6. 2026-12-11 SRM 生产事故复盘

现象：job 436（SRM 生产 → Doris SRMDATA.srm_rcn_transaction_info）每次跑约 71 秒失败，
消息只有「已取消」，源/目标行数都是空。

根因（三条叠加）：

1. **旧分片毒化**：spool 目录里躺着 13 个 15:34 写的老分片（数值/日期 hex 编码时代），
   部署修复后仍被原样重放，Doris 必然拒收（`DATA_QUALITY_ERROR`）。
2. **真错被盖成「已取消」**：重放循环用 `?` 提前返回。默认 `parallelism=4` → 通道容量 8，
   重放到第 9 片时主线程阻塞；uploader 卡在 62 秒退避后置 cancel，主线程看到 cancel 立刻
   `bail!("已取消")`，join 处的 `up_err` 兜底根本没走到。71 秒和错误丢失由此而来。
3. **确定性错误被重试**：`DATA_QUALITY_ERROR` 重试 5 次毫无意义，白等 62 秒。

修复后本地实测（真实 Doris + 真实 HTTP）：

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| 目录里 2 个无 `.sig` 的旧分片 | 会被重放并失败 | 启动即丢弃（WARN `dropped=2`），随后 839,853 行写入成功 |
| 目标表 schema 不匹配（NOT NULL DATE 收到非日期） | 约 62–72 秒后显示「已取消」 | **10.8 秒**失败，消息含真实 `DATA_QUALITY_ERROR` 与错误行 URL |
| 同上失败后再跑一次 | 重放旧分片，同样 70 秒 | **6.2 秒**失败，消息标注「重放的是上次运行留在盘上的旧分片」 |

修复后生产实测（2026-12-11 17:13 部署镜像 `data2x:20261211-1659` 到 192.168.140.59）：

| 项目 | 结果 |
| --- | --- |
| 启动日志 | `WARN … 落盘目录里的旧分片与本次同步定义不一致…已丢弃并从头读取 dst=srm_rcn_transaction_info dropped=13` |
| job 436 手动运行 run 7356 | **SUCCEEDED**，17:13:58 → 17:14:08（**10 秒**，修复前 71 秒失败） |
| run_table.rows_written | 579,292 |
| Doris `COUNT(*)` SRMDATA.srm_rcn_transaction_info | 579,292（与写入数一致） |
| 运行后 spool 目录 | 0 个文件（成功即清理） |
| 部署后 journal | `ERROR`/`panic` 0 条 |
## 7. 自检

```bash
cd data2x
# 落盘协议 / 签名格式 / 旧 .sig 安全丢弃单测
cargo test -q -p data2x-server --lib engine::spool
# 签名覆盖连接身份/端点/映射/WHERE/派生列/编码版本、目录 key 防碰撞、重放语义、重试分类单测
cargo test -q -p data2x-server --lib engine::native::tests
# Doris 传输安全（HTTPS 校验证书链/主机名、自签/过期/错主机名拒绝、显式 HTTP、307 白名单、Expect/label/重试/错误行 URL）
cargo test -q -p data2x-server --lib engine::doris::tests
```

Windows 上如果测试报 `拒绝访问 (os error 5)`，是 `%TEMP%` 的 ACL 问题，把临时目录指到工作区内再跑：

```bash
TMP=target/ttmp TEMP=target/ttmp cargo test -q -p data2x-server --lib
```
