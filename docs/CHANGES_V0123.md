# v0.12.3（2026-12-08）：异常检测误报修复

## 问题

企业微信每小时收到这样的告警：

```
【数据异常】KNVP
对象：KNVP
指标：freshness_secs
检测：cusum
过去 100 个点向下持续漂移（累积和 97.6，基线中位数 162361，当前 175）
```

KNVP 明明每小时都在成功同步（13:57→20:57 连续 8 次 SUCCEEDED），新鲜度 175 秒 = 3 分钟前刚写入，
这是**变好**，却按「异常」每小时推一次。

## 根因（三层）

1. **方向判反**：`freshness_secs` 是「越小越好」的指标。CUSUM 分支写的是
   `if is_freshness && up { return None; }` —— 把「数值变大 = 数据变旧」这个真正该报的方向屏蔽了，
   反而把「数值变小 = 同步变勤」当成异常报出来。
2. **基线被阶跃污染**：检测窗口默认 24 小时。KNVP 在 12-05 之前因为任务 cron 为空、10 天没同步，
   新鲜度中位数是 162,361 秒（≈1.88 天）；12-05 给它加了每小时 cron 之后每次都是 175 秒。
   窗口跨过这个阶跃，中位数和 MAD 仍是旧的，「当前值 vs 旧基线」必然算出巨大的负向累积和，
   于是一天多的时间里每小时重复报。
3. **flatline 误判**：全量覆盖型任务（每小时 TRUNCATE + 重灌同一批行）在没有任何新增时行数本来就不变。
   KNVP/ZTMM31 行数连续 20+ 次巡检完全一致，被判「同步可能已停」，其实数据是新鲜的。

## 修复

文件：`crates/data2x-server/src/engine/anomaly.rs`

1. **新鲜度不再做统计检测**。新鲜度是锯齿波（每小时同步前后在 0 和 3600+ 之间跳），
   基线中位数对它没有意义，MAD/CUSUM 必然频繁误报。
   新鲜度过期由**数据健康模块的契约滞后 `max_lag_secs`** 负责 —— 那是确定性判据，不需要统计。
   统计检测只保留「行数」这一个维度。
2. **行数 flatline 只在数据确实不新时才判**：`allow_flatline = kind == "table" && fresh_stale`
   （新鲜度 ≥ 36 小时或未知）。行数不变 + 数据新鲜 = 正常。
3. **基线重锚**：同一对象/指标报过一次之后，`scan` 只用「报警之后」的采样点做基线
   （`last_anomaly_at`），避免一次真实阶跃在窗口里残留好几天、每小时重复报。
4. **CUSUM 方向以当前值 vs 基线中位数判定**（`up = cur > med`），不再用两侧累积和谁大来判断，
   防止窗口里残留的旧值把方向带偏。

## 测试

- 新增 `freshness_improvement_is_not_an_anomaly`（162k → 175 的改善不报）
- 新增 `freshness_staleness_is_an_anomaly`（200s → 200000 的变旧要报）
- 全量单测 **135 passed**；`cargo fmt --check` 干净；`cargo clippy -D warnings` 0 警告。

## 历史误报清理（附带经验）

库里残留 110 条旧版本误报（`metric='freshness_secs'` 22 条 + `method='flatline'` 84 条），
用 `tools/clean_anomalies.py` 删除。**第一次清理把数据库搞坏了**，教训：

- 直接 `cp` 数据库回容器、而宿主机上还留着旧的 `data2x.db-wal` / `data2x.db-shm`，
  重启时 SQLite 会拿旧 WAL 往新文件上重放 → `database disk image is malformed`。
- 正确做法：**停机后先删 `-wal`/`-shm`**，再用 `VACUUM INTO` 重建一份新库（顺带修掉 freelist 异常），
  上传后 `chown 100000:100000`，最后启动。索引若报 `wrong # of entries`，DROP + 重建索引再 VACUUM。
- 修复后 `PRAGMA integrity_check = ok`，154 个任务 / 124 启用 / 23 个 cron / 4 条契约 / 数据健康 21 绿全部完好。

## 更新后的验证

- `/api/anomalies/scan` → `{"found":0}`
- `/api/anomalies?hours=24` → `{"items":[],"total":0}`
- `/api/datahealth/overview` → `{green:21, red:0, yellow:0, mvs:17, tables:4}`
- 线上版本 `/api/health` = `0.12.3`