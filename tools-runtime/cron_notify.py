#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 crontab 里的例行任务包一层：非 0 退出就往企业微信推告警。

为什么需要它
------------
04:00 对账（verify_sync.py）和每 10 分钟刷快照（refresh_snaps.py）是容器里
独立的 cron 任务，它们不经过平台的 run 表，所以平台的「任务失败推送」收不到
它们的失败——半夜挂了，群里是安静的。这个包装脚本补的正是这一段。

用法（写在 docker/crontab 里，由 data2x-scheduler 调度、cron-run.sh 加锁；
-- 之后是真正要跑的命令；镜像内路径是 /app/tools-runtime，不是 /app/tools）
--------------------------------------------------------------------------------
  /app/venv/bin/python /app/tools-runtime/cron_notify.py \
      --job verify --name 对账 --log /data/verify-$(date +%Y%m%d).log \
      -- /app/venv/bin/python /app/tools-runtime/verify_sync.py --jobs 97,98 --sync

行为
----
成功：不推（除了「从失败中恢复」推一条恢复通知）
失败：首次失败立刻推；持续失败每 6 小时最多再推一条，带连续失败次数
渠道：从 /data/data2x.db 的 notify_channel 表读（enabled=1 且 kind=wecom），
      推送结果写一行 notify_log（event=cron），平台「推送设置 → 日志」能看到
"""
import argparse
import datetime
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request

DB_DEFAULT = "/data/data2x.db"
STATE_DEFAULT = "/data/.cron_notify.json"
RESEND_SECONDS = 6 * 3600      # 持续失败时的重发间隔
TAIL_LINES = 12                # 带进消息的日志末尾行数
MAX_TEXT_BYTES = 1800          # 企业微信 text 消息上限 2048 字节，留余量


# ----------------------------------------------------------------- 工具函数

def now_iso():
    return datetime.datetime.now().astimezone().strftime("%Y-%m-%dT%H:%M:%S")


def human(sec):
    sec = int(sec)
    if sec < 60:
        return "%ds" % sec
    if sec < 3600:
        return "%dm%ds" % (sec // 60, sec % 60)
    return "%dh%dm" % (sec // 3600, (sec % 3600) // 60)


def clip(s, limit=MAX_TEXT_BYTES):
    """按字节截断，别把 UTF-8 字符切一半。"""
    b = s.encode("utf-8")
    if len(b) <= limit:
        return s
    return b[:limit].decode("utf-8", "ignore") + "\n…（已截断）"


def load_state(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(path, state):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    except Exception as e:  # 状态写不进去不该拖垮任务本身
        print("[cron_notify] 警告：状态写入失败 %s" % e)


# ----------------------------------------------------------------- 渠道

def load_channels(db_path):
    """读启用的企业微信机器人渠道。读不到就返回空（任务照常跑）。"""
    try:
        con = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True, timeout=5)
        try:
            rows = con.execute(
                "SELECT name, kind, webhook, mention FROM notify_channel "
                "WHERE enabled = 1 AND kind = 'wecom' AND webhook != ''"
            ).fetchall()
        finally:
            con.close()
        return [{"name": r[0], "kind": r[1], "webhook": r[2], "mention": r[3]} for r in rows]
    except Exception as e:
        print("[cron_notify] 警告：读取通知渠道失败 %s" % e)
        return []


def send_wecom(ch, text):
    """返回 (ok, status, ms, body)。mention 的处理与平台 notify.rs 保持一致。"""
    mentioned, content = [], text
    for m in str(ch.get("mention") or "").replace("，", ",").replace(" ", ",").split(","):
        m = m.strip()
        if not m:
            continue
        if m == "@all":
            mentioned.append("@all")
            content += "\n<@all>"
        else:
            mentioned.append(m)
            content += "\n<@%s>" % m
    payload = {"msgtype": "text", "text": {"content": clip(content)}}
    if mentioned:
        payload["text"]["mentioned_list"] = mentioned

    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(ch["webhook"], data=data, method="POST",
                                 headers={"Content-Type": "application/json"})
    started = time.time()
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            body = r.read().decode("utf-8", "replace")
            ms = int((time.time() - started) * 1000)
            ok = '"errcode":0' in body.replace(" ", "")
            return ok, r.status, ms, body
    except urllib.error.HTTPError as e:
        ms = int((time.time() - started) * 1000)
        return False, e.code, ms, e.read().decode("utf-8", "replace")[:500]
    except Exception as e:
        ms = int((time.time() - started) * 1000)
        return False, 0, ms, "发送异常：%s" % e


def log_row(db_path, channel, event, ok, status, ms, body):
    """写一行 notify_log，让告警在平台页面上也留痕。失败不影响主流程。"""
    try:
        con = sqlite3.connect(db_path, timeout=5)
        try:
            con.execute("PRAGMA busy_timeout = 5000")
            con.execute(
                "INSERT INTO notify_log (at, channel, event, run_id, ok, status, ms, body) "
                "VALUES (?,?,?,0,?,?,?,?)",
                (now_iso(), channel, event, 1 if ok else 0, status, ms, body[:2000]),
            )
            con.commit()
        finally:
            con.close()
    except Exception as e:
        print("[cron_notify] 警告：写推送日志失败 %s" % e)


def notify(channels, db_path, text, dry_run=False):
    if dry_run:
        print("[cron_notify][dry-run] 将推送：\n" + text)
        return
    if not channels:
        print("[cron_notify] 没有启用的企业微信渠道，消息未推送")
        return
    for ch in channels:
        ok, status, ms, body = send_wecom(ch, text)
        print("[cron_notify] 推送 → %s：ok=%s status=%s %sms %s"
              % (ch["name"], ok, status, ms, body[:160]))
        log_row(db_path, ch["name"], "cron", ok, status, ms, body)


# ----------------------------------------------------------------- 主流程

def main():
    ap = argparse.ArgumentParser(description="cron 任务包装器：失败推企业微信")
    ap.add_argument("--job", required=True, help="任务标识，用于状态文件去重")
    ap.add_argument("--name", required=True, help="中文名，写进消息（如「对账」）")
    ap.add_argument("--log", default="", help="日志文件路径（追加写）")
    ap.add_argument("--db", default=DB_DEFAULT)
    ap.add_argument("--state", default=STATE_DEFAULT)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--always", action="store_true", help="成功也推（自检用）")
    ap.add_argument("cmd", nargs=argparse.REMAINDER, help="-- 后面是要执行的命令")
    args = ap.parse_args()

    cmd = args.cmd
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        ap.error("缺少要执行的命令（用 -- 隔开）")

    started = time.time()
    logf = open(args.log, "a", encoding="utf-8", buffering=1) if args.log else None
    tail = []
    try:
        header = "===== %s  %s =====\n" % (now_iso(), " ".join(cmd))
        if logf:
            logf.write(header)
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, encoding="utf-8", errors="replace")
        for line in proc.stdout:
            if logf:
                logf.write(line)
            tail.append(line.rstrip("\n"))
            if len(tail) > 200:
                del tail[:-200]
        code = proc.wait()
        elapsed = time.time() - started
    finally:
        if logf:
            logf.write("===== 退出码 %s  耗时 %s =====\n" % (locals().get("code", "?"), human(time.time() - started)))
            logf.close()

    state = load_state(args.state)
    st = state.get(args.job, {})
    prev_consec = int(st.get("consec_fail", 0))
    last_notify = float(st.get("last_notify", 0))
    channels = load_channels(args.db)
    tail_txt = "\n".join(tail[-TAIL_LINES:])

    if code == 0:
        if prev_consec > 0:
            text = ("[Data2X] 例程恢复：%s\n"
                    "已连续失败 %d 次后本次成功（耗时 %s）\n"
                    "日志：%s") % (args.name, prev_consec, human(elapsed), args.log or "—")
            notify(channels, args.db, text, args.dry_run)
        elif args.always:
            notify(channels, args.db, "[Data2X] 例程正常：%s（耗时 %s，退出码 0）"
                   % (args.name, human(elapsed)), args.dry_run)
        else:
            print("[cron_notify] %s 成功，耗时 %s，不推送" % (args.name, human(elapsed)))
        st.update(consec_fail=0, last_exit=0)
    else:
        consec = prev_consec + 1
        due = last_notify == 0 or (time.time() - last_notify) >= RESEND_SECONDS
        if due or args.always:
            head = "[Data2X] 例程失败：%s\n" % args.name
            if consec > 1:
                head += "已连续失败 %d 次（每 6 小时提醒一次）\n" % consec
            text = (head +
                    "退出码：%s   耗时：%s\n"
                    "命令：%s\n"
                    "日志：%s\n"
                    "—— 日志末尾 ——\n%s") % (code, human(elapsed), " ".join(cmd),
                                              args.log or "—", tail_txt or "（无输出）")
            notify(channels, args.db, text, args.dry_run)
            last_notify = time.time()
        else:
            print("[cron_notify] %s 失败（连续 %d 次），距上次推送不足 6 小时，跳过"
                  % (args.name, consec))
        st.update(consec_fail=consec, last_exit=code, last_notify=last_notify)

    st["last_run"] = now_iso()
    st["last_dur_s"] = round(elapsed, 1)
    state[args.job] = st
    save_state(args.state, state)
    return code


if __name__ == "__main__":
    sys.exit(main())
