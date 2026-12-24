# -*- coding: utf-8 -*-
"""单表刷新：把源表全量灌进 `<T>__probe`，校验通过后用 REPLACE WITH TABLE 原子换上去。

这是从开发机 `tools/refresh_table.py` 脱敏后进镜像的版本（P1-10）：
  - Doris 直连不再写死内网 IP / root / 空口令，统一从 `_d2x_doris.py` 读环境变量
    （DATA2X_DORIS_HOST/PORT/USER/PASSWORD/DB；缺 HOST/USER 时明确报错退出）。
  - 无 mysql.connector 时的 `sql` 二进制回退路径只接受外部注入的 DATA2X_DORIS_DSN
    或由上述环境变量现拼的 DSN；没有任何内置默认值。

为什么这么做（别改成直接 truncate 线上表）：
  job 98/99 的 truncate_before=1 + 任意一行灌失败 = 线上表被清空，MV/看板立刻没数据。
  探针表 + REPLACE 是「先装满、再原子切换」，失败时线上表一根手指都不动。

行数校验是「区间判定」而不是等值：源表是活的生产库，灌数的几十分钟里它还在新增几十行，
所以 `灌完那一刻的源端计数` 永远比快照多几十行。判定条件：
  开跑前行数 − 容差  <=  探针表行数  <=  现在行数 + 容差
少了的那几十行是灌数窗口内新增的，下一次同步会补上；严格等值会永远判不过。

用法（镜像内 / 定时任务）：
  python /app/tools-runtime/refresh_table.py MCHA --job 98            # 只灌不切
  python /app/tools-runtime/refresh_table.py MCHA --job 98 --replace  # 灌完直接切
  python /app/tools-runtime/refresh_table.py MCHA --job 98 --swap-only  # 探针已灌好，只校验+切换
  可选 --parallel 2（默认 2）、--keep（切换后保留老数据表，默认删掉）
"""
import argparse
import os
import json
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import _d2x_auth
import _d2x_params
import _d2x_doris

BASE = os.environ.get("DATA2X_BASE", "http://127.0.0.1:8787")


def _sql_exe():
    """找 sql 这个小工具（Rust 例子，直接对 Doris 发 DDL/查询）。

    容器里它是 /app/bin/sql，Windows 上是 target/release/examples/sql.exe，
    所以按「环境变量 → 可执行文件在 PATH 里 → 仓库里的构建产物」依次找。
    """
    import shutil

    env = os.environ.get("D2X_SQL_BIN")
    if env and os.path.exists(env):
        return env
    for cand in ("sql", "sql.exe"):
        hit = shutil.which(cand)
        if hit:
            return hit
    for cand in (
        "./target/release/examples/sql",
        "./target/release/examples/sql.exe",
        "../target/release/examples/sql",
        "../target/release/examples/sql.exe",
    ):
        if os.path.exists(cand):
            return cand
    return "sql"


SQL_EXE = _sql_exe()


def api(path, method="GET", body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with _d2x_auth.urlopen(req, timeout=120) as r:
            txt = r.read().decode("utf-8", "replace")
            return r.status, (json.loads(txt) if txt.strip().startswith(("{", "[")) else txt)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def _dsn_from_env():
    """sql 二进制回退路径用的 DSN：只来自环境变量，不内置任何主机/口令。"""
    dsn = os.environ.get("DATA2X_DORIS_DSN", "").strip()
    if dsn:
        return dsn
    try:
        host, port, user, password, database = _d2x_doris.settings()
    except _d2x_doris.DorisConfigError:
        return ""
    cred = urllib.parse.quote(user, safe="")
    if password:
        cred += ":" + urllib.parse.quote(password, safe="")
    return "mysql://%s@%s:%d/%s" % (cred, host, port, database)


def sql(statement):
    """直连 Doris 执行（不再依赖本机 sql.exe：拆分/容器化后它经常不在了）。"""
    try:
        import mysql.connector  # noqa: F401
    except ImportError:
        dsn = _dsn_from_env()
        if not dsn:
            return False, ["Doris 配置缺失：缺少 mysql.connector 且未提供 DATA2X_DORIS_* / DATA2X_DORIS_DSN"]
        # Pass the DSN through the child environment, never argv: argv is
        # visible to other local users via ps/proc and exposes the password.
        env = os.environ.copy()
        env["D2X_SQL_DSN"] = dsn
        p = subprocess.run([SQL_EXE, "--env-dsn", statement], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", env=env)
        lines = [l for l in (p.stdout or "").splitlines() if l.strip()]
        if not lines:
            return False, [(p.stderr or "")[:300]]
        return lines[0].startswith("[1] ok"), lines
    try:
        cn = _d2x_doris.connect(timeout=30, use_pure=True)
    except _d2x_doris.DorisConfigError as e:
        return False, ["配置错误：%s" % e]
    except Exception as e:
        return False, [str(e)[:300]]
    try:
        cur = cn.cursor()
        cur.execute(statement)
        val = ""
        if cur.with_rows:
            rows = cur.fetchall()
            if rows:
                val = str(rows[0][0])
        cn.commit()
        return True, ["[1] ok", val]
    except Exception as e:
        return False, [str(e)[:300]]
    finally:
        cn.close()


def one(statement):
    ok, lines = sql(statement)
    if not ok:
        return None
    try:
        return int(lines[-1].strip())
    except (TypeError, ValueError, IndexError):
        return None


def hana_count(conn_id, row):
    """源端同口径行数（活库，每次调用都在变）。"""
    where = row.get("where_condition")
    q = 'select count(*) from "SAPHANADB"."%s"' % row["source_table"]
    if where:
        q += " where " + _d2x_params.render(where)
    try:
        d = json.load(_d2x_auth.urlopen(
            BASE + "/api/probe/rows?" + urllib.parse.urlencode({"conn": conn_id, "sql": q, "limit": 1}),
            timeout=300))
        rows = d.get("rows") or []
        if not rows:
            return None
        # HANA 的 count(*) 回来是字符串，Doris 是 int；统一成 int，否则后面做除法会炸
        return int(rows[0][0])
    except Exception as e:
        print("  源端计数失败：%s" % e)
        return None


def find_row(job, table):
    for t in job.get("tables", []):
        if t.get("target_table") == table:
            return t
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("table")
    ap.add_argument("--job", type=int, default=98, help="从哪个任务复制 sync 配置（默认 98）")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--swap-only", action="store_true", help="探针表已经灌好了，只做校验+切换，不重灌")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--parallel", type=int, default=2)
    a = ap.parse_args()

    # 配置缺失尽早单条清晰报错（不回退到任何内置主机）
    if not os.environ.get("DATA2X_DORIS_DSN", "").strip():
        try:
            _d2x_doris.settings()
        except _d2x_doris.DorisConfigError as e:
            print("配置错误：%s" % e, file=sys.stderr, flush=True)
            return 1

    T = a.table
    P = "%s__probe" % T
    if one("select count(*) from `%s`" % P) == 0:
        # 上一次失败留下的空探针表（线上表没动、也没数据）先清掉，不然越攒越多
        sql("drop table if exists `%s`" % P)
        print("清掉上次留下的空探针表 %s" % P)
    st, job = api("/api/jobs/%d" % a.job)
    if st != 200:
        print("读任务失败", st, job)
        return 1
    row = find_row(job, T)
    if row is None:
        print("任务 %d 里没有目标表 %s" % (a.job, T))
        return 1

    conn_id = job["source_conn_id"]
    jid = None
    if not a.swap_only:
        body = {
            "name": "刷新·%s" % T,
            "source_conn_id": conn_id,
            "target_conn_id": job["target_conn_id"],
            "target_db": job["target_db"],
            "cron": None,
            "enabled": False,
            "parallelism": a.parallel,
            "verify_rows": False,
            "truncate_before": True,
            "notify": None,
            "tables": [{
                "source_schema": row["source_schema"],
                "source_table": row["source_table"],
                "target_table": P,
                "columns": row.get("columns") or [],
                "all_columns": row.get("all_columns", True),
                "where_condition": row.get("where_condition"),
                "load_mode": row.get("load_mode", "full"),
                "slice_column": row.get("slice_column"),
                "slice_days": row.get("slice_days", 2),
                "delete_before": None,
            }],
        }
        st, out = api("/api/jobs", "POST", body)
        if st >= 300:
            # 上一次跑到一半留下的同名诊断任务（job.name 有唯一约束）→ 先删再建
            st2, js = api("/api/jobs")
            if st2 == 200:
                for j in js if isinstance(js, list) else []:
                    if j.get("name") == body["name"]:
                        api("/api/jobs/%d" % j["id"], "DELETE")
                        print("  已清掉同名旧任务 #%d %s" % (j["id"], body["name"]))
            st, out = api("/api/jobs", "POST", body)
        if st >= 300:
            print("建任务失败", st, out)
            return 1
        jid = out["id"]
        print("诊断任务 #%d → %s（where: %s）" % (jid, P, row.get("where_condition") or "无"))

        st, ddls = api("/api/jobs/%d/ddl" % jid)
        for it in ddls if isinstance(ddls, list) else []:
            ok, lines = sql(it["ddl"])
            print("  建表 %s: %s" % (it["table"], "ok" if ok else "FAIL %s" % str(lines)[:200]))

        print("  线上表当前行数 %s" % one("select count(*) from `%s`" % T))
        n_src_before = hana_count(conn_id, row)
        print("  HANA 开跑前同口径 %s 行" % n_src_before)

        st, out = api("/api/jobs/%d/run" % jid, "POST", {})
        if st >= 300:
            print("触发失败", st, out)
            return 1
        rid = out["run_id"]
        print("  run #%d 开始" % rid)
        t0 = time.time()
        while True:
            st, d = api("/api/runs/%d" % rid)
            run = d["run"]
            for t in d.get("tables", []):
                print("  [%4ds] %-10s 已写 %s" % (int(time.time() - t0), t["status"], t.get("rows_written")))
            if run["status"] not in ("RUNNING", "PENDING"):
                break
            time.sleep(20)

        if run["status"] != "SUCCEEDED":
            print("\n失败：%s" % run.get("message"))
            for t in d.get("tables", []):
                print((t.get("message") or "")[:2000])
            if one("select count(*) from `%s`" % P) == 0:
                sql("drop table if exists `%s`" % P)
                print("\n线上表未动。探针表为空，已删除；诊断任务 #%d 保留可复查。" % jid)
            else:
                print("\n线上表未动。诊断任务 #%d / 探针表 %s 保留，可复查。" % (jid, P))
            return 2
    else:
        n_src_before = one("select count(*) from `%s`" % T)
        print("--swap-only：探针表 %s 已存在，跳过灌数（线上表 %s 行）" % (P, n_src_before))

    n_probe = one("select count(*) from `%s`" % P)
    print("\n探针表 %s = %s 行" % (P, n_probe))
    if not n_probe:
        print("探针表为空或不存在，退出")
        return 2
    if not a.replace and not a.swap_only:
        print("未加 --replace，线上表未动。")
        if jid:
            api("/api/jobs/%d" % jid, "DELETE")
        return 0

    print("校验基表口径…")
    n_src = hana_count(conn_id, row)
    tol = max(60, (n_src_before or 0) // 100000)
    print("  HANA 现在 %s 行 / 开跑前 %s 行 / Doris 探针 %s 行" % (n_src, n_src_before, n_probe))
    if n_src is not None and n_src_before is not None:
        lo = int(n_src_before) - tol
        hi = int(n_src) + tol
        if not (lo <= int(n_probe) <= hi):
            print("  行数 %s 不在 [%s, %s] 区间内，拒绝切换。" % (n_probe, lo, hi))
            return 3
        miss = int(n_src) - int(n_probe)
        print("  区间判定通过（比源端现在少 %d 行，是灌数窗口内新增的，下次同步补上）" % miss)
    else:
        print("  拿不到源端计数，跳过行数校验")

    ok, lines = sql("ALTER TABLE `%s` REPLACE WITH TABLE `%s`" % (T, P))
    print("换表：%s" % (lines[0] if lines else "?"))
    if not ok:
        return 4
    print("  切换后 %s = %s" % (T, one("select count(*) from `%s`" % T)))
    if not a.keep:
        sql("drop table if exists `%s`" % P)
        print("  已删除老数据表 %s" % P)
    if jid:
        api("/api/jobs/%d" % jid, "DELETE")
        print("诊断任务已删除")
    return 0


if __name__ == "__main__":
    sys.exit(main())
