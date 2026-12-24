# -*- coding: utf-8 -*-
"""内部脚本的登录态（DATA2X 开启登录后，/api/* 一律要会话）。

cron 里的 verify_sync.py / refresh_table.py 以前直接裸调 /api/*，2026-12-05 上线登录后
全部 401（对账任务从 12-04 起连续失败 10 次没人发现）。这里统一登录一次，之后复用 cookie。

账号来源（先环境变量，后凭据文件）：
  DATA2X_USER / DATA2X_PASSWORD
  DATA2X_CREDS=/data/.verify_creds.json   # {"username": ..., "password": ...}
容器里由 cron 跑，凭据文件 600、由部署时创建（账号 cron_verify / role=admin）。
2026-12-24 修正：/api/probe/rows 在 12-18 安全加固后收紧为 Admin-only，对账 --sync 的
refresh_table 还要创建/运行/删除探针任务（同为 Admin）；cron_verify 若仍是 editor 会 403。
"""
import http.cookiejar
import json
import os
import urllib.request

BASE = os.environ.get("DATA2X_BASE", "http://127.0.0.1:8787")
CREDS = os.environ.get("DATA2X_CREDS", "/data/.verify_creds.json")
_opener = None


def _creds():
    user = os.environ.get("DATA2X_USER")
    pw = os.environ.get("DATA2X_PASSWORD")
    if user and pw:
        return user, pw
    with open(CREDS, encoding="utf-8") as f:
        c = json.load(f)
    return c["username"], c["password"]


def opener():
    """登录一次并返回带 cookie 的 opener。"""
    global _opener
    if _opener is not None:
        return _opener
    user, pw = _creds()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    body = json.dumps({"username": user, "password": pw}).encode()
    req = urllib.request.Request(BASE + "/api/auth/login", data=body,
                                 headers={"Content-Type": "application/json"})
    try:
        with op.open(req, timeout=30) as r:
            r.read()
    except Exception as e:
        raise RuntimeError("DATA2X 登录失败（账号 %s）：%s" % (user, e))
    _opener = op
    return op


def urlopen(url_or_req, timeout=60):
    """用法与 urllib.request.urlopen 一致，只是自动带登录态。"""
    return opener().open(url_or_req, timeout=timeout)
