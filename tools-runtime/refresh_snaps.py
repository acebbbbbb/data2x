#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""定时刷新 ZTBI_FICO_INVENTORY 依赖的两张快照。

这是从开发机 `tools/refresh_snaps.py` 脱敏后进镜像的版本（P1-10）：
  - 不再写死 Doris 主机 / root 账号 / 空口令；连接参数只从环境变量读，
    见 `_d2x_doris.py`（DATA2X_DORIS_HOST/PORT/USER/PASSWORD/DB），缺失即报错退出。
  - 其余刷新逻辑与原脚本一致。

为什么不用 Doris JOB：JOB 不支持 INSERT OVERWRITE（`Not support this sql : InsertOverwriteTableCommand`），
而 INSERT INTO 会在 UNIQUE 表上留旧行。这里用「建新表 + 原子换表」，与 build_inventory_mv.py 一致。

注意：INSERT OVERWRITE 过的快照会挡住 MV 的分区跟踪（报 LogicalGenerate），
所以这里改用 TRUNCATE + INSERT（不换表对象、不改表 id）。
"""
import argparse
import os
import sys
import time

import mysql.connector

import _d2x_doris

# (快照表, 来源视图/表, 是否可用 TRUNCATE+INSERT)
# ZTBI_BATCH_PROP 就是 HANA 视图 ZTBI_BATCH_PROP 落地的实体表（替换原来的 ZCDS_BATCH_SNAP），
# 它就是数据本身，不存在「从哪张刷新」的问题；真正该被刷新的是 ZCDS_BATCH（MV），
# 留着不动 —— 其余几张 FICO MV 还在用它。
SNAPS = [("ZTBI_MAT_PROP_SNAP", "ZTBI_MAT_PROP", True),
         ("ZTBI_BATCH_PROP", "ZTBI_BATCH_PROP", False)]
DB = os.environ.get("DATA2X_DORIS_DB", "").strip() or "SAPDATA"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    try:
        c = _d2x_doris.connect(timeout=30)
    except _d2x_doris.DorisConfigError as e:
        print("[refresh_snaps] 配置错误：%s" % e, file=sys.stderr, flush=True)
        return 2
    cur = c.cursor()

    def q(s):
        try:
            cur.execute(s)
            cur.fetchall()
            while cur.nextset():
                cur.fetchall()
            return True, ""
        except mysql.connector.Error as e:
            return False, str(e).split("detailMessage = ")[-1][:160]

    def one(s):
        cur.execute(s)
        r = cur.fetchone()
        while cur.nextset():
            cur.fetchall()
        return r[0] if r else None

    t0 = time.time()
    for snap, src, refreshable in SNAPS:
        if not refreshable:
            print("%-22s 实体表，无需刷新" % snap, flush=True)
            continue
        if a.dry_run:
            print("would refresh %s <- %s (%s rows)" % (snap, src, one("select count(*) from `%s`" % src)), flush=True)
            continue
        # 只做「清空 + 灌数」，不换表对象：换表（ALTER TABLE … REPLACE）会让依赖它的
        # 物化视图进入 SCHEMA_CHANGE，触发整表重建。
        q("TRUNCATE TABLE `%s`.`%s`" % (DB, snap))
        ok, err = q("INSERT INTO `%s`.`%s` SELECT * FROM `%s`.`%s`" % (DB, snap, DB, src))
        if not ok:
            print("FAIL load %s: %s" % (snap, err), flush=True)
            c.close()
            return 1
        print("%-22s %s 行" % (snap, one("select count(*) from `%s`.`%s`" % (DB, snap))), flush=True)

    print("done in %.1fs" % (time.time() - t0), flush=True)
    c.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
