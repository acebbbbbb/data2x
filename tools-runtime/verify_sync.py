#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""HANA ↔ Doris 行数对账，并把缺口补上（镜像内脱敏版，P1-10）。

这是从开发机 `tools/verify_sync.py` 脱敏后进镜像的版本：
  - Doris 直连参数不再写死内网 IP / root / 空口令，统一走 `_d2x_doris.py`
    （环境变量 DATA2X_DORIS_HOST/PORT/USER/PASSWORD/DB；缺 HOST/USER 直接报错退出）。
  - `--sync` 调用的 `refresh_table.py` 是本目录里同样脱敏后的版本
    （可用 DATA2X_REFRESH_TABLE 覆盖路径；不存在时该表标记失败并给出明确原因）。
  - 对 HANA 的计数走 `/api/probe/rows`（需要 `/data/.verify_creds.json` 里 cron_verify 账号，
    或 DATA2X_USER/DATA2X_PASSWORD；该账号必须是 **admin**：12-18 后 probe/rows 与探针任务
    均为 Admin-only）；对平台的读写走 `_d2x_auth`。
  - 退出码：0=对账后无未解决项（含 --sync 全部补数成功）；2=仍有 ERROR/未补齐项。

用法：
    python /app/tools-runtime/verify_sync.py                     # 只对比，出报告
    python /app/tools-runtime/verify_sync.py --sync              # 对比 + 对不上的逐张重灌（探针表原子换表）
    python /app/tools-runtime/verify_sync.py --jobs 97,98,99 --only BSEG,MATDOC
    python /app/tools-runtime/verify_sync.py --sync --parallel 2 --max-table-rows 5000000

判据（和 refresh_table.py 一致，来自实测的「活库漂移」）：
    容差 tol = max(1000, HANA 行数 // 500)  # 下限 1000、上限 0.2%
    差得比容差多：Doris 少 → SHORT（缺数）；Doris 多 → OVER（重复，DUPLICATE 模型会这样）。

退出码：0 全部对齐或已补齐；2 有表没对齐（--sync 时补失败的也会体现在这里）；
        配置缺失（Doris 环境变量 / 登录凭据）同样返回 2。
"""
import os
import argparse
import json
import subprocess
import sys
import time
import urllib.parse
import urllib.request

import _d2x_auth
import _d2x_params
import _d2x_doris
from datetime import datetime

BASE = os.environ.get("DATA2X_BASE", "http://127.0.0.1:8787")

# 计划任务以非交互方式运行，编码异常要能容错
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # 镜像里 /app；仓库里 data2x/
DATA = os.path.join(HERE, "data")
if not os.path.isdir(DATA):  # 容器里 /app/data 不存在，报告写 /data
    DATA = os.environ.get("DATA2X_DATA_DIR", "/data")


def api(path, timeout=60):
    with _d2x_auth.urlopen(BASE + path, timeout=timeout) as r:
        return json.loads(r.read().decode())


def hana_rows(conn, sql, limit=100):
    qs = urllib.parse.urlencode({"conn": conn, "sql": sql, "limit": limit})
    with _d2x_auth.urlopen(BASE + "/api/probe/rows?" + qs, timeout=900) as r:
        return json.loads(r.read().decode())["rows"]


def hana_count(conn, table, where):
    cond = (where or "").strip()
    sql = 'select count(*) from "SAPHANADB"."%s"' % table
    if cond:
        sql += " where " + _d2x_params.render(cond)
    rows = hana_rows(conn, sql)
    # 探针把 HANA 的数值统一渲染成字符串，不转 int 后面做除法会炸
    return int(rows[0][0]) if rows and rows[0] else 0


def doris_count(table, where="", db="SAPDATA"):
    """Doris 行数：连接参数只来自环境变量（见 _d2x_doris.py）。"""
    cn = _d2x_doris.connect(timeout=30)
    try:
        cur = cn.cursor()
        q = "select count(*) from `%s`.`%s`" % (db or "SAPDATA", table)
        if where:
            q += " where " + _d2x_params.to_doris(_d2x_params.render(where))
        cur.execute(q)
        return int(cur.fetchone()[0])
    finally:
        cn.close()


def all_enabled_jobs():
    """所有启用且带表配置的任务。对账范围 = 平台当前真正会同步的全部表口径。"""
    js = api("/api/jobs")
    if not isinstance(js, list):
        raise RuntimeError("读取任务列表返回的不是数组：%s" % str(js)[:200])
    return sorted(int(j["id"]) for j in js
                  if j.get("enabled") and (j.get("tables") or []))


def source_count(row):
    """按源连接类型生成 count(*) SQL；HANA 用 SAPHANADB 双引号，MySQL 用反引号库表。"""
    kind = (row.get("kind") or "hana").lower()
    cond = (row.get("where") or "").strip()
    schema = row.get("schema") or ""
    if kind == "hana":
        sql = 'select count(*) from "%s"."%s"' % (schema or "SAPHANADB", row["src"])
        if cond:
            sql += " where " + _d2x_params.render(cond)
    elif kind in ("mysql", "doris", "starrocks", "mariadb"):
        tbl = ("`%s`.`%s`" % (schema, row["src"])) if schema else ("`%s`" % row["src"])
        sql = "select count(*) from " + tbl
        if cond:
            sql += " where " + _d2x_params.render(cond)
    else:
        raise RuntimeError("不支持的源连接类型：%s（conn #%s）" % (kind, row.get("conn")))
    qs = urllib.parse.urlencode({"conn": row["conn"], "sql": sql, "limit": 1})
    with _d2x_auth.urlopen(BASE + "/api/probe/rows?" + qs, timeout=900) as r:
        rows = json.loads(r.read().decode()).get("rows") or []
    return int(rows[0][0]) if rows and rows[0] else 0


def collect(job_ids, only, kinds=None):
    out = []
    seen = set()
    kinds = kinds or {}
    for jid in job_ids:
        job = api("/api/jobs/%d" % jid)
        conn = job.get("source_conn_id")
        for t in job.get("tables") or []:
            src = t.get("source_table")
            dst = t.get("target_table") or src
            if only and src.upper() not in only:
                continue
            # 同一张表可能被多个任务按不同口径维护（如 BSEG 的昨日/月度/年度、
            # ACDOCA 的本月/上月/年度）：每个任务的口径都要分别对账，不能只留第一个。
            key = (jid, dst)
            if key in seen:
                continue
            seen.add(key)
            out.append({
                "job": jid,
                "conn": conn,
                "kind": (kinds.get(conn) or "hana").lower(),
                "schema": t.get("source_schema") or "",
                "src": src,
                "dst": dst,
                "target_db": job.get("target_db") or "",
                "cron": job.get("cron") or "",
                "where": t.get("where_condition") or "",
            })
    return out


def refresh_table_path():
    """--sync 用的单表刷新脚本：默认同目录的 refresh_table.py，可用 DATA2X_REFRESH_TABLE 覆盖。"""
    return os.environ.get("DATA2X_REFRESH_TABLE", "").strip() or os.path.join(HERE, "tools-runtime", "refresh_table.py")


def sync_one(row):
    script = refresh_table_path()
    if not os.path.isfile(script):
        return False, "refresh_table.py 不存在：%s（可用 DATA2X_REFRESH_TABLE 指定）" % script
    cmd = [sys.executable, script, row["dst"], "--job", str(row["job"]), "--replace"]
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    ok = p.returncode == 0
    tail = (p.stdout or p.stderr or "").strip().splitlines()[-3:]
    return ok, " | ".join(tail)


def unresolved_after_sync(bad, fixed):
    """补数后仍未解决的项：对账 ERROR、或没有成功补数的表。

    之前的退出码只看补数前的 bad：--sync 成功补完 JCDS 后仍 return 2，
    导致 cron_notify 在「已经自动修好」的情况下继续累计失败并告警。
    """
    fixed_ok = {(f.get("job"), f.get("table")) for f in fixed if f.get("ok")}
    return [r for r in bad
            if r.get("verdict") == "ERROR" or (r.get("job"), r.get("dst")) not in fixed_ok]


def tolerance(h, cron):
    """按任务触发频率给容差：源端是活库，低频任务到下次触发前漂移会累积。

    每小时/日内多次 0.2%、每天固定时刻 0.5%、周/月任务 1%；下限 1000 行。
    这只影响「是否算 SHORT/OVER」，不改变按任务 WHERE 口径对账的事实。
    """
    parts = (cron or "").split()
    if len(parts) != 5:
        return max(1000, h // 500)
    _minute, hour, dom, _month, dow = parts
    if dow != "*" or dom != "*":
        denom = 100  # 周/月任务
    elif hour == "*" or any(ch in hour for ch in "*/,-"):
        denom = 500  # 每小时/日内多次
    else:
        denom = 200  # 每天固定时刻
    return max(1000, h // denom)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jobs", default="all",
                    help="对账这些任务；all（默认）=所有启用且带表的任务，也可逗号分隔任务号")
    ap.add_argument("--only", default="")
    ap.add_argument("--sync", action="store_true", help="对不齐的表逐张重灌")
    ap.add_argument("--parallel", type=int, default=1)
    ap.add_argument("--max-table-rows", type=int, default=0,
                    help="只自动补行数小于这个值的表（0=不限制）")
    a = ap.parse_args()

    # 配置缺失时尽早给出单条清晰错误（不要把整轮表都刷成 ERROR）
    try:
        _d2x_doris.settings()
    except _d2x_doris.DorisConfigError as e:
        print("[verify_sync] 配置错误：%s" % e, file=sys.stderr, flush=True)
        return 2

    busy = set()
    try:
        for r in api("/api/runs?limit=20"):
            if r.get("status") == "RUNNING":
                busy.add(r.get("job_name") or "")
    except Exception as e:
        print("读运行列表失败（不影响对账）：%s" % e, flush=True)

    only = {s.strip().upper() for s in a.only.split(",") if s.strip()}
    try:
        kinds = {int(c["id"]): (c.get("kind") or "hana").lower()
                 for c in api("/api/connections") if isinstance(c, dict) and c.get("id") is not None}
    except Exception as e:
        print("读连接列表失败（按 HANA 处理）：%s" % e, flush=True)
        kinds = {}
    if a.jobs.strip().lower() in ("all", "*"):
        try:
            jobs = all_enabled_jobs()
        except Exception as e:
            print("[verify_sync] 读取任务列表失败：%s" % e, file=sys.stderr, flush=True)
            return 2
        job_label = "all(%d)" % len(jobs)
    else:
        jobs = sorted({int(s) for s in a.jobs.split(",") if s.strip()})
        job_label = a.jobs
    rows = collect(jobs, only, kinds)
    # 同一张目标表可能被多个任务按不同口径维护；日志/报告里加 #job 区分
    counts = {}
    for r in rows:
        counts[r["dst"]] = counts.get(r["dst"], 0) + 1
    for r in rows:
        r["label"] = r["dst"] if counts.get(r["dst"], 0) <= 1 else "%s#%s" % (r["dst"], r["job"])
    print("待对账 %d 个任务口径（job %s）" % (len(rows), job_label), flush=True)

    t0 = time.time()
    res = []
    for i, r in enumerate(rows, 1):
        try:
            h = source_count(r)
            d = doris_count(r["dst"], r["where"], r.get("target_db"))
        except Exception as e:  # 单张表失败不该中断整轮
            res.append(dict(r, hana=None, doris=None, diff=None, verdict="ERROR", note=str(e)[:200]))
            print("[%d/%d] %-14s ERROR %s" % (i, len(rows), r["label"], str(e)[:80]), flush=True)
            continue
        # 容差按任务频率算（下限 1000 行）：小时/日内多次 0.2%、每天 0.5%、周/月 1%。
        tol = tolerance(h, r.get("cron"))
        diff = d - h
        if abs(diff) <= tol:
            v = "OK"
        elif diff < 0:
            v = "SHORT"
        else:
            v = "OVER"
        res.append(dict(r, hana=h, doris=d, diff=diff, tol=tol, verdict=v))
        print("[%d/%d] %-14s HANA %12s  Doris %12s  差 %+9d  %s"
              % (i, len(rows), r["label"], format(h, ","), format(d, ","), diff, v), flush=True)

    bad = [r for r in res if r["verdict"] in ("SHORT", "OVER", "ERROR")]
    print("\n对账完成：%d 个口径，%d 个不一致，耗时 %.0f 秒" % (len(res), len(bad), time.time() - t0), flush=True)

    fixed = []
    if a.sync and bad:
        print("\n开始补数（探针表 + 原子换表）：", flush=True)
        for i, r in enumerate(bad, 1):
            if r["verdict"] == "ERROR":
                print("[%d/%d] %s 跳过（对账本身失败）" % (i, len(bad), r["label"]), flush=True)
                continue
            if ("刷新·%s" % r["dst"]) in busy:
                print("[%d/%d] %s 跳过（正在刷新的任务里）" % (i, len(bad), r["label"]), flush=True)
                continue
            if a.max_table_rows and (r.get("hana") or 0) > a.max_table_rows:
                print("[%d/%d] %s 跳过（%s 行 > 上限）" % (i, len(bad), r["label"], format(r["hana"], ",")), flush=True)
                continue
            direction = "多" if r["diff"] > 0 else "少"
            print("[%d/%d] 重灌 %s（Doris 比 HANA %s %d 行）…"
                  % (i, len(bad), r["label"], direction, abs(r["diff"])), flush=True)
            ok, note = sync_one(r)
            fixed.append(dict(table=r["dst"], job=r["job"], label=r["label"], ok=ok, note=note))
            print("      → %s %s" % ("成功" if ok else "失败", note), flush=True)

    unresolved = unresolved_after_sync(bad, fixed) if bad else []
    if bad:
        print("补数后未解决：%d 个" % len(unresolved), flush=True)

    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    payload = {"at": datetime.now().isoformat(timespec="seconds"), "elapsed_s": round(time.time() - t0),
               "jobs": jobs, "rows": res, "sync": fixed}
    try:
        os.makedirs(DATA, exist_ok=True)
        with open(os.path.join(DATA, "_verify_sync.json"), "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=1)
    except Exception as e:
        print("写报告失败（不影响对账结论）：%s" % e, file=sys.stderr, flush=True)

    lines = ["# HANA ↔ Doris 对账 %s" % payload["at"], "",
             "| 表 | HANA | Doris | 差 | 判定 |", "|---|---|---|---|---|"]
    for r in res:
        if r["verdict"] == "ERROR":
            lines.append("| `%s` | — | — | — | ERROR |" % r["label"])
            continue
        lines.append("| `%s` | %s | %s | %+d | %s |"
                     % (r["label"], format(r["hana"], ","), format(r["doris"], ","), r["diff"], r["verdict"]))
    if fixed:
        lines += ["", "## 补数结果", "", "| 表 | 结果 | 备注 |", "|---|---|---|"]
        for f in fixed:
            lines.append("| `%s` | %s | %s |" % (f.get("label", f["table"]), "成功" if f["ok"] else "失败", f["note"]))
    if bad:
        lines += ["", "补数后未解决：**%d 个**" % len(unresolved)]
    try:
        with open(os.path.join(DATA, "_verify_sync.md"), "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
    except Exception as e:
        print("写报告失败（不影响对账结论）：%s" % e, file=sys.stderr, flush=True)
    print("报告：data/_verify_sync.md", flush=True)
    # 退出码反映「本轮结束后是否仍有未解决的对账问题」，而不是补数前的瞬时差异。
    return 0 if not unresolved else 2


if __name__ == "__main__":
    sys.exit(main())
