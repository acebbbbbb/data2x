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

目录：`<DATA2X_DB 所在目录>/spool/<src_schema>_<src_table>__<dst_db>_<dst_table>/`

| 文件 | 含义 |
| --- | --- |
| `p{seq:012}.csv` | 分片正文（`\x01` 分隔、`\n` 换行、`"` 包裹，与 stream load 头一致） |
| `p{seq:012}.csv.json` | 分片元数据 `{"rows":N,"bytes":M}` |
| `p{seq:012}.tmp` | 写一半的临时文件，不参与重放 |
| `slices.done` | 已完成的切片键（断点续灌的断点） |
| `.sig` | **同步定义签名**（见下） |

成功结束会删除整个目录；失败时**故意保留**，留给下次重放。

## 3. 签名守卫（`.sig`）

重放的前提是：磁盘上的分片和本次运行是**同一种编码、同一份列清单、同一份数据**。
这个前提会因为下列任何一种改动而失效：

- 升级版本改了 CSV 编码（例如 v0.12.9 之前把数值/日期也 hex 编码，之后改为明文）；
- 改了同步字段、WHERE 条件、切片列；
- 换了目标表 / 目标库；
- 换了源连接指向的表结构。

所以每次开跑前计算：

```
fmt=2|<src.kind>|<src_schema>.<src_table>|<dst_table>|<dst_columns 用逗号连接>|<select_sql()>
```

再取 FNV-1a 64 位得到 `.sig` 内容。目录里 `.sig` 与本次一致 → 原样续灌；
**不一致，或根本没有 `.sig`（老版本目录）→ 丢掉所有分片与切片断点，从头读**，
并打一条 WARN：

```
落盘目录里的旧分片与本次同步定义不一致（改过字段/WHERE/编码或来自旧版本），已丢弃并从头读取 dst=... dropped=N
```

注意：编码规则本身变了要 **bump `fmt=`**，否则老分片会被当成同构数据重放。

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
# 签名/重放单测
cargo test -q -p data2x-server --lib engine::spool
# 重试分类与签名稳定性单测
cargo test -q -p data2x-server --lib engine::native::tests
```

Windows 上如果测试报 `拒绝访问 (os error 5)`，是 `%TEMP%` 的 ACL 问题，把临时目录指到工作区内再跑：

```bash
TMP=target/ttmp TEMP=target/ttmp cargo test -q -p data2x-server --lib
```