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

安全约束（审计 DB-01/02/05/06）：
  - 源连接类型无法识别（/api/connections 解包失败/缺 id/缺 kind）时 fail-closed，绝不默认 hana。
  - 换表（ALTER ... REPLACE）与窗口删写（DELETE/INSERT）之前必须先拿到有效的源端开跑前
    计数 + 当前计数并落在预期区间内；拿不到一律非零退出且线上零改动。
  - 带 WHERE/关联/非 full 的任务，仅“行级 delete_before + full 模式”才走原任务单表重灌；
    任务级 truncate_before 不算原位安全（服务端会对单表请求 TRUNCATE 整表），改走窗口模式。
  - window_mode 的窗口条件在 t1 一次性固化（含 :占位符与 slice 日期）后写入诊断探针任务，
    探针灌入条件 == 源端计数条件 == 线上 DELETE 条件，不再在 t2 用 datetime.now() 重算。
  - DATA2X_WAIT_RUN_TIMEOUT_SECONDS（默认 7200 秒）超时后调用 /api/runs/{id}/stop 并非零退出。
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
from datetime import datetime, timedelta

import _d2x_auth
import _d2x_params
import _d2x_doris

BASE = os.environ.get("DATA2X_BASE", "http://127.0.0.1:8787")
DB = os.environ.get("DATA2X_DORIS_DB", "SAPDATA")
SRC_KIND = "hana"
SUPPORTED_SOURCE_KINDS = ("hana", "mysql", "doris", "starrocks", "mariadb")


def qt(table):
    """Doris 目标表全限定名（不同任务可能写 SAPDATA / SRMDATA）。"""
    return "`%s`.`%s`" % (DB, table)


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
        txt = e.read().decode("utf-8", "replace")
        # 错误体也可能是 JSON（如 409 {"code":"job_active","existing_run_id":123}）：
        # 与成功路径一致地解析成 dict，调用方才拿得到结构化字段。
        if txt.strip().startswith(("{", "[")):
            try:
                return e.code, json.loads(txt)
            except ValueError:
                pass
        return e.code, txt


def load_conn_kinds():
    """读取 /api/connections，返回 {conn_id: kind}。

    后端真实返回是裸数组（api/connections.rs list -> Json<Vec<ConnOut>>），同时兼容
    {"items": [...]} 包装。解包失败 / 缺 id / 缺 kind 一律显式报错，绝不默认 hana。
    """
    st, body = api("/api/connections")
    if st != 200:
        raise RuntimeError("读连接列表失败：HTTP %s %s" % (st, str(body)[:200]))
    items = body
    if isinstance(items, dict):
        items = items.get("items")
    if not isinstance(items, list):
        raise RuntimeError("连接列表响应结构无法识别（既不是数组也没有 items 数组）：%s" % str(body)[:200])
    if not items:
        raise RuntimeError("连接列表为空，无法确定源连接类型")
    kinds = {}
    for c in items:
        if not isinstance(c, dict) or c.get("id") is None:
            raise RuntimeError("连接列表条目缺少 id：%s" % str(c)[:160])
        kind = str(c.get("kind") or "").strip().lower()
        if not kind:
            raise RuntimeError("连接 #%s 缺少 kind，无法确定源方言" % c.get("id"))
        kinds[int(c["id"])] = kind
    return kinds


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


def hana_count(conn_id, row, where_sql=None):
    """源端同口径行数（活库，每次调用都在变）。

    where_sql 非 None 时直接使用调用方给定的条件快照（window_mode 的 pinned WHERE），
    否则退回按 row.where_condition 现场渲染（普通全表任务通常没有 WHERE）。
    """
    if where_sql is None:
        where = _d2x_params.render(row.get("where_condition"))
    else:
        where = where_sql
    schema = row.get("source_schema") or ""
    kind = SRC_KIND
    if kind == "hana":
        q = 'select count(*) from "%s"."%s"' % (schema or "SAPHANADB", row["source_table"])
    elif kind in ("mysql", "doris", "starrocks", "mariadb"):
        tbl = ("`%s`.`%s`" % (schema, row["source_table"])) if schema else ("`%s`" % row["source_table"])
        q = "select count(*) from " + tbl
    else:
        print("  源端计数失败：不支持的源连接类型 %s" % kind)
        return None
    if where:
        q += " where " + where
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


def is_filtered_job(row):
    """带 WHERE / 关联主表 / 非 full 模式的任务：只覆盖一个子集，不能整表换探针。"""
    return (
        bool((row.get("where_condition") or "").strip())
        or bool(row.get("link_table"))
        or (row.get("load_mode") or "full") != "full"
    )


def _wait_existing_run(run_id, deadline, poll_secs):
    """等待已存在的 run 到终态（非 RUNNING/PENDING）；超时或读取失败返回 False。

    只读 GET /api/runs/{id}，不会去改旧 run 的优先级或 tables。
    """
    while True:
        if time.time() >= deadline:
            return False
        st, d = api("/api/runs/%d" % run_id)
        if st != 200:
            print("  读取已有运行 #%d 失败：%s %s" % (run_id, st, str(d)[:200]))
            return False
        run = d.get("run") if isinstance(d, dict) else None
        status = run.get("status") if isinstance(run, dict) else None
        if not isinstance(status, str) or not status:
            print("  读取已有运行 #%d 的响应缺少状态：%s" % (run_id, str(d)[:200]))
            return False
        if status not in ("RUNNING", "PENDING"):
            return True
        remaining = deadline - time.time()
        if remaining <= 0:
            return False
        time.sleep(min(poll_secs, remaining))


def trigger_run(job_id, body):
    """触发运行；任务已有未结束的运行/排队时等待后重试。

    后端结构化冲突：HTTP 409 + {"code": "job_active", "existing_run_id": <id>}
    （也兼容 st==400 但 code=="job_active"）。给出 existing_run_id 时轮询
    GET /api/runs/{id} 等旧 run 到终态后再重新提交本次触发（不抬旧 run 优先级、
    不改写旧 run 的 tables）；没有 existing_run_id 时退回 sleep 后重试。
    旧版 400 + 中文文案（排队中/运行中/未结束）仅作兜底。
    DATA2X_QUEUE_WAIT_SECS（默认 1800）为总等待截止时间，
    DATA2X_QUEUE_POLL_SECS（默认 10）为轮询/重试间隔。
    """
    wait_secs = _env_seconds("DATA2X_QUEUE_WAIT_SECS", 1800)
    poll_secs = _env_seconds("DATA2X_QUEUE_POLL_SECS", 10)
    deadline = time.time() + wait_secs
    while True:
        st, out = api("/api/jobs/%d/run" % job_id, "POST", body)
        if st < 300:
            return out["run_id"], ""
        payload = out if isinstance(out, dict) else {}
        if isinstance(out, str):
            stripped = out.strip()
            # 兼容 api() 旧行为/外部注入把 JSON 错误体当字符串返回：仍要能拿到
            # code / existing_run_id，否则真实 409 会退化成 sleep 重试。
            if stripped.startswith("{"):
                try:
                    parsed = json.loads(stripped)
                    if isinstance(parsed, dict):
                        payload = parsed
                except ValueError:
                    pass
        text = out if isinstance(out, str) else json.dumps(out, ensure_ascii=False)
        conflict = (
            st == 409
            or payload.get("code") == "job_active"
            or (st == 400 and ("排队中" in text or "运行中" in text or "未结束" in text))
        )
        if not conflict:
            return None, "触发失败 %s %s" % (st, text[:300])
        if time.time() >= deadline:
            return None, "触发失败 %s %s" % (st, text[:300])
        existing = payload.get("existing_run_id")
        try:
            existing = int(existing) if existing is not None else None
        except (TypeError, ValueError):
            existing = None
        if existing:
            print("  任务 #%d 已有未结束运行 #%d，等待其结束再重试本次触发…" % (job_id, existing))
            if not _wait_existing_run(existing, deadline, poll_secs):
                return None, "触发失败 %s %s" % (st, text[:300])
            if time.time() >= deadline:
                return None, "触发失败 %s %s" % (st, text[:300])
            continue
        print("  任务 #%d 正在运行/排队中，等待后重试：%s" % (job_id, text[:160]))
        remaining = deadline - time.time()
        if remaining <= 0:
            return None, "触发失败 %s %s" % (st, text[:300])
        time.sleep(min(poll_secs, remaining))
        if time.time() >= deadline:
            return None, "触发失败 %s %s" % (st, text[:300])


def _env_seconds(name, default):
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return float(default)
    try:
        val = float(raw)
    except ValueError:
        print("  环境变量 %s=%r 非法，使用默认 %s 秒" % (name, raw, default))
        return float(default)
    if val <= 0:
        print("  环境变量 %s=%r 必须为正数，使用默认 %s 秒" % (name, raw, default))
        return float(default)
    return val


def stop_run(run_id):
    """请求停止运行（POST /api/runs/{id}/stop）；失败只打印告警，不抛出。"""
    try:
        st, out = api("/api/runs/%d/stop" % run_id, "POST", {})
        if st < 300:
            print("  已请求停止运行 #%d：%s" % (run_id, str(out)[:160]))
            return True
        print("  请求停止运行 #%d 失败：HTTP %s %s" % (run_id, st, str(out)[:200]))
    except Exception as e:
        print("  请求停止运行 #%d 异常：%s" % (run_id, e))
    return False


def wait_run(run_id):
    """等运行结束（PENDING/RUNNING 都继续等）；返回 GET /api/runs/{id} 的响应。

    DATA2X_WAIT_RUN_TIMEOUT_SECONDS（默认 7200 秒）到点后主动 stop 并返回 None，
    调用方据此非零退出，避免一次卡死的 run 永久占住 cron 锁。
    DATA2X_WAIT_RUN_POLL_SECONDS（默认 20 秒）控制轮询间隔。
    """
    timeout = _env_seconds("DATA2X_WAIT_RUN_TIMEOUT_SECONDS", 7200)
    poll = _env_seconds("DATA2X_WAIT_RUN_POLL_SECONDS", 20)
    t0 = time.time()
    deadline = t0 + timeout
    while True:
        st, d = api("/api/runs/%d" % run_id)
        if st != 200:
            print("  读取运行 #%d 失败：%s %s" % (run_id, st, str(d)[:200]))
            return None
        run = d["run"]
        for t in d.get("tables", []):
            print("  [%4ds] %-10s 已写 %s" % (int(time.time() - t0), t["status"], t.get("rows_written")))
        if run["status"] not in ("RUNNING", "PENDING"):
            return d
        if time.time() >= deadline:
            print("  等待运行 #%d 超时（%.0f 秒，状态 %s）；请求停止后退出" % (run_id, timeout, run["status"]))
            stop_run(run_id)
            return None
        time.sleep(min(poll, max(0.0, deadline - time.time())))


def repair_filtered(a, job, row, table):
    """带过滤/关联的任务：用原任务的同一口径只重灌这一张表，不碰窗口外的历史行。

    只允许 row 级 delete_before（服务端 runner 按该行 WHERE 执行 DELETE 窗口旧行）。
    严禁 job 级 truncate_before：runner 收到单表子集请求仍会 TRUNCATE 整张线上表，
    再只灌回过滤后的窗口 → 窗口外历史行全部丢失（DB-02）。
    """
    print("目标表 %s 的任务 #%d 带 WHERE/关联/非 full 模式，按原任务口径原位重灌（不做整表换表）" % (table, a.job))
    if a.swap_only:
        print("  --swap-only 不适用于带 WHERE 的任务（该模式不创建探针表）")
        return 2
    where = (row.get("where_condition") or "").strip()
    if where:
        print("  where: %s" % where)
    if bool(job.get("truncate_before")):
        print("  拒绝自动补数：任务级 truncate_before=1 在单表重灌时仍会 TRUNCATE 整张线上表，"
              "窗口外历史行会丢；请去掉 --swap-only 走窗口模式重灌或人工处理")
        return 2
    if not bool(row.get("delete_before")):
        print("  拒绝自动补数：该任务未开行级 delete_before；"
              "重跑会往 Doris 追加重复行，请先修正任务配置或人工处理")
        return 2
    # 只跑原任务的这一张表：runner 会按同一 job 渲染关联主表/参数，保留 delete_before 语义。
    run_id, err = trigger_run(a.job, {"tables": [row["id"]], "priority": 100})
    if run_id is None:
        print("  " + err)
        return 1
    print("  运行 #%d 已受理（窗口任务单表重灌）" % run_id)
    d = wait_run(run_id)
    if d is None:
        return 2
    run = d["run"]
    if run["status"] != "SUCCEEDED":
        print("  失败：%s" % run.get("message"))
        for t in d.get("tables", []):
            print("  " + (t.get("message") or "")[:2000])
        print("  未做整表替换；窗口内删除/写入以该次运行记录为准")
        return 2
    print("  完成：%s 已按任务口径重灌窗口内数据（历史行未动）" % table)
    return 0


def build_window_where(row, now, src_kind):
    """构造本次窗口的源端 WHERE 快照（HANA/MySQL 源方言），时间占位符只渲染一次。

    探针运行的诊断任务直接使用这个“已定稿”的字符串（不含 :占位符，服务端
    render_at 不会改变它），因此探针灌入条件 == 源端计数条件 == 线上 Doris
    DELETE 条件（经 to_doris 翻译），不再在 t2 用 datetime.now() 重算，避免
    跨午夜/分区边界漂移删错窗口。
    slice 条件的日期字面量与列类型规则复制服务端 conf.rs::slice_predicate_of，
    在 t1 一次性固化；缺 slice 列信息时抛出 ValueError（由调用方 fail-closed）。
    """
    parts = []
    base = (row.get("where_condition") or "").strip().rstrip(";").strip()
    if base:
        if base.upper().startswith("WHERE "):
            base = base[6:].strip()
        parts.append("(%s)" % base)
    mode = (row.get("load_mode") or "full").strip().lower()
    if mode == "slice":
        col = (row.get("slice_column") or "").strip()
        raw_days = row.get("slice_days")
        days = 2 if raw_days is None else int(raw_days)
        if not col or days <= 0:
            raise ValueError("slice 任务缺少 slice_column/slice_days，无法固化窗口条件")
        dtype = ""
        for c in row.get("columns") or []:
            if isinstance(c, dict) and str(c.get("src") or "").upper() == col.upper():
                dtype = str(c.get("data_type") or "").upper()
                break
        if not dtype:
            raise ValueError("slice 列 %s 缺少 data_type，无法确定日期字面量格式（拒绝窗口删写）" % col)
        day = now.date() if hasattr(now, "date") else now
        dt = day - timedelta(days=days)
        literal = dt.strftime("%Y-%m-%d") if ("DATE" in dtype or "TIME" in dtype) else dt.strftime("%Y%m%d")
        qcol = ('"%s"' % col) if src_kind == "hana" else ("`%s`" % col.replace("`", "``"))
        parts.append("%s >= '%s'" % (qcol, literal))
    if not parts:
        raise ValueError("任务没有 WHERE/切片条件，拒绝走窗口原位删写")
    raw = " AND ".join(parts)
    return _d2x_params.render(raw, now=now)


def run_src_where(d):
    """从运行详情里取本次实际使用的源端条件（run_table.src_where）。

    当前后端 GET /api/runs/{id} 尚未返回 src_where 字段；这里预留读取：若将来返回，
    以运行记录为准（切片/参数由服务端算的那份）；否则回退到本次 pinned window_where。
    """
    for t in (d or {}).get("tables") or []:
        w = t.get("src_where")
        if isinstance(w, str) and w.strip():
            w = w.strip()
            if w.upper().startswith("WHERE "):
                w = w[6:].strip()
            return w
    return None


def main():
    global DB, SRC_KIND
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
    st, job = api("/api/jobs/%d" % a.job)
    if st != 200:
        print("读任务失败", st, job)
        return 1
    row = find_row(job, T)
    if row is None:
        print("任务 %d 里没有目标表 %s" % (a.job, T))
        return 1
    DB = job.get("target_db") or os.environ.get("DATA2X_DORIS_DB", "SAPDATA")

    # DB-01：必须显式识别源连接 kind（兼容裸数组与 {"items": [...]} 两种契约）。
    # 识别失败时在发出任何 Doris DDL/换表/删写之前 fail-closed，绝不默认 hana。
    conn_id = job.get("source_conn_id")
    if conn_id is None:
        print("配置错误：任务 #%d 缺少 source_conn_id，无法确定源端类型" % a.job,
              file=sys.stderr, flush=True)
        return 1
    try:
        kinds = load_conn_kinds()
    except Exception as e:
        print("无法确定源连接类型（拒绝回退到 hana）：%s" % e, file=sys.stderr, flush=True)
        return 1
    src_kind = kinds.get(int(conn_id))
    if not src_kind:
        print("无法确定源连接类型：连接 #%s 不在 /api/connections 返回中（拒绝回退到 hana）" % conn_id,
              file=sys.stderr, flush=True)
        return 1
    if src_kind not in SUPPORTED_SOURCE_KINDS:
        print("不支持的源连接类型：%s（conn #%s）" % (src_kind, conn_id), file=sys.stderr, flush=True)
        return 1
    SRC_KIND = src_kind

    # 带 WHERE / 关联主表 / 非 full 模式的任务只维护一个子集：
    # 探针表 + 整表 REPLACE 会把整张线上表换成这个子集，窗口/历史数据会丢。
    # 只有行级 delete_before（且 full 模式、非裸子查询 WHERE）才允许原任务单表原位重灌；
    # 任务级 truncate_before 绝不算“原位安全”（runner 会对单表请求 TRUNCATE 整表）。
    # 其余过滤任务走窗口模式：探针只灌窗口 → 校验 → 同窗口 DELETE → 从探针灌回。
    filtered = is_filtered_job(row)
    window_mode = False
    window_where = None
    if filtered:
        where = row.get("where_condition") or ""
        linked = bool(row.get("link_table") and row.get("link_col") and row.get("link_self"))
        link_configured = bool(row.get("link_table") or row.get("link_col") or row.get("link_self"))
        subq = "select" in where.lower()
        mode = (row.get("load_mode") or "full").strip().lower()
        # job 级 truncate_before=1 时，服务端对单表子集请求仍会 TRUNCATE 整张线上表；
        # 即使本行开了行级 delete_before，也必须走 window_mode（DB-02 / CR-009）。
        safe_inplace = (
            bool(row.get("delete_before"))
            and mode == "full"
            and (not subq or linked)
            and not bool(job.get("truncate_before"))
        )
        if safe_inplace:
            return repair_filtered(a, job, row, T)
        if link_configured and not linked:
            print("拒绝执行：关联字段不完整（link_table/link_col/link_self），窗口模式无法复现关联条件；"
                  "线上表未动", file=sys.stderr, flush=True)
            return 3
        if linked:
            print("拒绝自动补数：关联同步任务未开行级 delete_before，窗口模式无法复现关联子查询条件；"
                  "请人工处理（线上表未动）", file=sys.stderr, flush=True)
            return 3
        window_mode = True
        try:
            window_where = build_window_where(row, datetime.now(), src_kind)
        except ValueError as e:
            print("拒绝执行：%s（未对线上表做任何改动）" % e, file=sys.stderr, flush=True)
            return 3
        print("窗口条件快照（本次源端计数与线上 DELETE 共用）：%s" % window_where)

    # 校验所需的源端开跑前计数：拿不到就 fail-closed，任何破坏性 SQL 都不发。
    if window_mode:
        n_src_before = hana_count(conn_id, row, window_where)
        if n_src_before is None:
            print("拿不到源端开跑前同口径计数（%s），拒绝继续：未建探针表、未触发运行、线上表未动"
                  % src_kind.upper(), file=sys.stderr, flush=True)
            return 3
        print("%s 开跑前同口径 %s 行" % (src_kind.upper(), n_src_before))
        if a.swap_only:
            print("--swap-only：探针表 %s 已存在，跳过灌数（窗口口径 %s 行；"
                  "该模式读不到历史 run 的 src_where，使用本次按同任务口径固化的快照）"
                  % (P, n_src_before))
    elif a.swap_only:
        n_src_before = one("select count(*) from %s" % qt(T))
        if n_src_before is None:
            print("拿不到线上表现有行数，拒绝 --swap-only（线上表未动）", file=sys.stderr, flush=True)
            return 3
        print("--swap-only：探针表 %s 已存在，跳过灌数（线上表 %s 行）" % (P, n_src_before))
    else:
        n_src_before = hana_count(conn_id, row)
        if n_src_before is None:
            print("拿不到源端开跑前同口径计数（%s），拒绝继续：未建探针表、未触发运行、线上表未动"
                  % src_kind.upper(), file=sys.stderr, flush=True)
            return 3

    if one("select count(*) from %s" % qt(P)) == 0:
        # 上一次失败留下的空探针表（线上表没动、也没数据）先清掉，不然越攒越多
        sql("drop table if exists %s" % qt(P))
        print("清掉上次留下的空探针表 %s" % P)

    jid = None
    run_id = None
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
                # window_mode：把已固化的窗口条件（不含 :占位符）写死进探针任务，并强制
                # full 模式，避免服务端在运行开始时再次按“今天”重算切片/时间占位符。
                "where_condition": window_where if window_mode else row.get("where_condition"),
                "load_mode": "full" if window_mode else row.get("load_mode", "full"),
                "slice_column": None if window_mode else row.get("slice_column"),
                "slice_days": row.get("slice_days", 2),
                "delete_before": None,
            }],
        }
        st, out = api("/api/jobs", "POST", body)
        if st >= 300:
            # 上一次跑到一半留下的同名诊断任务（job.name 有唯一约束）→ 先删再建
            st2, js = api("/api/jobs")
            if st2 == 200:
                items = js if isinstance(js, list) else (js.get("items") if isinstance(js, dict) else []) or []
                for j in items:
                    if isinstance(j, dict) and j.get("name") == body["name"]:
                        api("/api/jobs/%d" % j["id"], "DELETE")
                        print("  已清掉同名旧任务 #%d %s" % (j["id"], body["name"]))
            st, out = api("/api/jobs", "POST", body)
        if st >= 300:
            print("建任务失败", st, out)
            return 1
        jid = out["id"]
        print("诊断任务 #%d → %s（where: %s）"
              % (jid, P, (window_where if window_mode else row.get("where_condition")) or "无"))

        if window_mode:
            # 探针表必须和线上表同结构，后面才能 INSERT ... SELECT * 原位灌回。
            sql("drop table if exists %s" % qt(P))
            ok, lines = sql("CREATE TABLE %s LIKE %s" % (qt(P), qt(T)))
            print("  建探针表(同线上结构) %s: %s" % (P, "ok" if ok else "FAIL %s" % str(lines)[:200]))
        else:
            st, ddls = api("/api/jobs/%d/ddl" % jid)
            items = ddls if isinstance(ddls, list) else (ddls.get("items") if isinstance(ddls, dict) else []) or []
            for it in items:
                ok, lines = sql(it["ddl"])
                print("  建表 %s: %s" % (it["table"], "ok" if ok else "FAIL %s" % str(lines)[:200]))

        print("  线上表当前行数 %s" % one("select count(*) from %s" % qt(T)))

        run_id, err = trigger_run(jid, {"priority": 100})
        if run_id is None:
            print("  " + err)
            # 触发失败时清理空探针表和诊断任务，避免留下垃圾
            if one("select count(*) from %s" % qt(P)) == 0:
                sql("drop table if exists %s" % qt(P))
            api("/api/jobs/%d" % jid, "DELETE")
            return 1
        print("  run #%d 开始" % run_id)
        d = wait_run(run_id)
        if d is None:
            print("  运行未正常结束（等待超时/读取失败），不换表、不改线上；诊断任务 #%s / 探针表 %s 保留"
                  % (jid, P), file=sys.stderr, flush=True)
            return 2
        run = d["run"]

        if run["status"] != "SUCCEEDED":
            print("\n失败：%s" % run.get("message"))
            for t in d.get("tables", []):
                print((t.get("message") or "")[:2000])
            if one("select count(*) from %s" % qt(P)) == 0:
                sql("drop table if exists %s" % qt(P))
                print("\n线上表未动。探针表为空，已删除；诊断任务 #%d 保留可复查。" % jid)
            else:
                print("\n线上表未动。诊断任务 #%d / 探针表 %s 保留，可复查。" % (jid, P))
            return 2
        if window_mode:
            # 后端若在 run 详情里返回 run_table.src_where，以它为准（服务端实际用的条件）；
            # 当前 API 尚未返回时回退到本脚本写入诊断任务、保证一致的 window_where 快照。
            run_where = run_src_where(d)
            if run_where:
                window_where = run_where
                print("  使用运行记录实际源端条件（src_where）：%s" % window_where)

    n_probe = one("select count(*) from %s" % qt(P))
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
    n_src = hana_count(conn_id, row, window_where if window_mode else None)
    if n_src is None or n_src_before is None:
        print("  拿不到源端计数（开跑前 %s / 现在 %s），拒绝继续：未执行任何换表/删写，线上表未动"
              % (n_src_before, n_src), file=sys.stderr, flush=True)
        if jid:
            print("  探针表 %s / 诊断任务 #%d 保留可复查" % (P, jid))
        return 3
    tol = max(60, int(n_src_before) // 100000)
    print("  %s 现在 %s 行 / 开跑前 %s 行 / Doris 探针 %s 行"
          % (src_kind.upper(), n_src, n_src_before, n_probe))
    lo = int(n_src_before) - tol
    hi = int(n_src) + tol
    if not (lo <= int(n_probe) <= hi):
        print("  行数 %s 不在 [%s, %s] 区间内，拒绝继续（线上表未动）。" % (n_probe, lo, hi))
        return 3
    miss = int(n_src) - int(n_probe)
    print("  区间判定通过（比源端现在少 %d 行，是灌数窗口内新增的，下次同步补上）" % miss)

    if window_mode:
        if not (window_where or "").strip():
            print("  窗口任务缺少 WHERE 快照，拒绝原位删写（线上表未动）")
            return 3
        try:
            # 只对 HANA 源做 HANA->Doris 翻译；MySQL/Doris/StarRocks 源的 WHERE
            # 保持 MySQL 语义（|| 是逻辑 OR、双引号是字符串字面量）。
            where_sql = _d2x_params.to_doris(window_where, src_kind)
        except _d2x_params.DorisTranslateError as e:
            print("  WHERE 无法安全翻译成 Doris 方言，拒绝删写（线上表未动）：%s" % e,
                  file=sys.stderr, flush=True)
            return 3
        if not where_sql.strip():
            print("  窗口任务 WHERE 翻译为空，拒绝原位删写（线上表未动）")
            return 3
        print("  原位替换窗口内数据（快照条件 %s）：先删线上同口径旧行…" % window_where)
        ok, lines = sql("DELETE FROM %s WHERE %s" % (qt(T), where_sql))
        if not ok:
            print("  删除窗口内旧行失败，线上表未被本次脚本改动（Doris DELETE 失败），探针表 %s 保留：%s"
                  % (P, lines[-1] if lines else "?"), file=sys.stderr, flush=True)
            return 4
        print("  再从探针表灌回窗口内数据…")
        ok, lines = sql("INSERT INTO %s SELECT * FROM %s" % (qt(T), qt(P)))
        if not ok:
            # 删写之间失败：DELETE 已成功、INSERT 失败。做一次非破坏性的同窗口补偿重灌
            # （窗口内已无旧行，重跑同一条 INSERT 不会造成重复；不重试 DELETE）。
            print("  灌回失败（第 1 次）：%s；立即用同一探针表做一次非破坏性补偿重灌…"
                  % (lines[-1] if lines else "?"), file=sys.stderr, flush=True)
            ok, lines = sql("INSERT INTO %s SELECT * FROM %s" % (qt(T), qt(P)))
        if not ok:
            msg = (
                "  [告警] 线上窗口内旧行已删、新行灌回失败：探针表 %s 保留；窗口外历史行未动。"
                "请立即同窗口重灌：python refresh_table.py %s --job %d --swap-only --replace"
                "（或手工 INSERT INTO %s SELECT * FROM %s）；失败原因：%s"
                % (P, T, a.job, qt(T), qt(P), lines[-1] if lines else "?")
            )
            print(msg, file=sys.stderr, flush=True)
            print(msg, flush=True)
            return 4
        n_after = one("select count(*) from %s where %s" % (qt(T), where_sql))
        n_src_now = hana_count(conn_id, row, window_where)
        if n_src_now is None:
            print("  原位换窗后拿不到源端计数做复核（Doris 窗口内 %s 行）；探针表 %s 保留，请人工核对"
                  % (n_after, P), file=sys.stderr, flush=True)
            return 3
        tol2 = max(60, int(n_src_now) // 100000)
        if n_after is None or abs(int(n_after) - int(n_src_now)) > tol2:
            print("  原位换窗后行数不一致：Doris 窗口内 %s / %s %s，探针表 %s 保留"
                  % (n_after, src_kind.upper(), n_src_now, P))
            return 3
        print("  原位换窗完成：Doris 窗口内 %s 行 / %s %s 行（窗口外历史行未动）"
              % (n_after, src_kind.upper(), n_src_now))
        if not a.keep:
            sql("drop table if exists %s" % qt(P))
            print("  已删除探针表 %s" % P)
        if jid:
            api("/api/jobs/%d" % jid, "DELETE")
            print("诊断任务已删除")
        return 0

    if filtered:
        # 理论上前面已经走 repair_filtered 或 window_mode；这里再兜一层，
        # 绝不能对子集探针做整表 REPLACE。
        print("  带过滤条件的任务禁止整表 REPLACE，已拒绝")
        return 3

    ok, lines = sql("ALTER TABLE %s REPLACE WITH TABLE %s" % (qt(T), qt(P)))
    print("换表：%s" % (lines[0] if lines else "?"))
    if not ok:
        return 4
    print("  切换后 %s = %s" % (T, one("select count(*) from %s" % qt(T))))
    if not a.keep:
        sql("drop table if exists %s" % qt(P))
        print("  已删除老数据表 %s" % P)
    if jid:
        api("/api/jobs/%d" % jid, "DELETE")
        print("诊断任务已删除")
    return 0


if __name__ == "__main__":
    sys.exit(main())
