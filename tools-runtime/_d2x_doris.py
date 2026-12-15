# -*- coding: utf-8 -*-
"""Doris 直连参数：只从环境变量读，不在仓库里写真实主机/账号/口令。

为什么单独抽出来
----------------
`tools/`（开发机本地脚本目录）里原来的 `verify_sync.py` / `refresh_snaps.py` /
`refresh_table.py` 把内网 Doris 主机、默认账号（root）与空口令写死在源码里，整目录 COPY 进
镜像会把内网拓扑和口令默认值一起带进发布物（P1-10）。镜像里只保留本目录
（`tools-runtime/`）这组脱敏后的脚本，连接参数一律由部署方通过环境变量注入：

    DATA2X_DORIS_HOST      必填，Doris FE/MySQL 协议主机（例如内网主机名或 IP）
    DATA2X_DORIS_PORT      可选，默认 9030
    DATA2X_DORIS_USER      必填
    DATA2X_DORIS_PASSWORD  可选，默认空串（建议写到 root-only 的 env 文件/编排 secret）
    DATA2X_DORIS_DB        可选，默认 SAPDATA

缺 HOST/USER 时抛 `DorisConfigError`，由调用方打印清晰错误并非 0 退出（fail-closed），
绝不回退到任何内置默认主机。
"""
import os

REQUIRED = ("DATA2X_DORIS_HOST", "DATA2X_DORIS_USER")


class DorisConfigError(RuntimeError):
    pass


def settings():
    """返回 (host, port, user, password, database)；配置缺失时抛 DorisConfigError。"""
    missing = [k for k in REQUIRED if not os.environ.get(k, "").strip()]
    if missing:
        raise DorisConfigError(
            "缺少 Doris 连接配置：%s。镜像不再内置任何内网主机/账号：请通过容器环境变量"
            "（compose 的 environment / quadlet 的 EnvironmentFile）注入 "
            "DATA2X_DORIS_HOST、DATA2X_DORIS_USER（可选 DATA2X_DORIS_PORT 默认 9030、"
            "DATA2X_DORIS_PASSWORD、DATA2X_DORIS_DB 默认 SAPDATA）。"
            % "、".join(missing)
        )
    host = os.environ["DATA2X_DORIS_HOST"].strip()
    user = os.environ["DATA2X_DORIS_USER"].strip()
    try:
        port = int(os.environ.get("DATA2X_DORIS_PORT", "9030").strip() or "9030")
    except ValueError:
        raise DorisConfigError("DATA2X_DORIS_PORT 不是整数")
    password = os.environ.get("DATA2X_DORIS_PASSWORD", "")
    database = os.environ.get("DATA2X_DORIS_DB", "").strip() or "SAPDATA"
    return host, port, user, password, database


def connect(timeout=30, **extra):
    """按环境变量连 Doris，返回 mysql.connector 连接；调用方负责 close()。"""
    import mysql.connector

    host, port, user, password, database = settings()
    cfg = dict(host=host, port=port, user=user, password=password,
               database=database, charset="utf8mb4", connection_timeout=timeout)
    cfg.update(extra)
    return mysql.connector.connect(**cfg)
