# -*- coding: utf-8 -*-
"""复制 服务端 engine/params.rs 的时间占位符渲染（DATAB:2026-12-13 对账脚本用）。

任务表里的 where_condition 大量使用 :months3_begin / :yesterday 等占位符（服务端在
执行前渲染）。对账脚本直接把这串 WHERE 发给 /api/probe/rows 时没人渲染，HANA 收到
裸冒号就 400，对账从 2026-12-04 起一直失败。这里按 Rust 端同一张表实现渲染。

支持：today/yesterday/tomorrow、ym/ym_prev、month_begin/prev_month_begin/
next_month_begin、gjahr/gjahr_prev、poper/poper_prev、periods、pkey、months、
months3_begin。多值参数（periods/months）渲染成 'a','b'，单值渲染成 'x'。
"""
import re
from datetime import timedelta

_PLACE = re.compile(r":([A-Za-z_][A-Za-z0-9_]*)")


def _shift_months(d, delta):
    y, m = d.year, d.month + delta
    y += (m - 1) // 12
    m = (m - 1) % 12 + 1
    return d.replace(year=y, month=m, day=1)


def _values(d):
    mb = d.replace(day=1)
    pmb = _shift_months(mb, -1)
    nmb = _shift_months(mb, 1)
    day = lambda x: x.strftime("%Y%m%d")
    ym = lambda x: x.strftime("%Y%m")
    poper = lambda x: "%03d" % x.month
    return {
        "today": [day(d)],
        "yesterday": [day(d - timedelta(days=1))],
        "tomorrow": [day(d + timedelta(days=1))],
        "ym": [ym(d)],
        "ym_prev": [ym(pmb)],
        "month_begin": [day(mb)],
        "prev_month_begin": [day(pmb)],
        "next_month_begin": [day(nmb)],
        "gjahr": [d.strftime("%Y")],
        "gjahr_prev": [pmb.strftime("%Y")],
        "poper": [poper(d)],
        "poper_prev": [poper(pmb)],
        "periods": [d.strftime("%Y") + poper(d), pmb.strftime("%Y") + poper(pmb)],
        "pkey": [d.strftime("%Y") + poper(d)],
        "months": [ym(d), ym(pmb)],
        "months3_begin": [day(_shift_months(mb, -2))],
    }


def render(sql, now=None):
    """把 WHERE 里的 :占位符 换成字面量；不认识的原样保留（发出去会报错，便于发现写错名）。"""
    if not sql:
        return sql
    vals = _values((now or __import__("datetime").datetime.now()).date())

    def rep(m):
        v = vals.get(m.group(1))
        if not v:
            return m.group(0)
        return ",".join("'%s'" % x.replace("'", "''") for x in v)

    # 单引号内的内容不碰
    parts = sql.split("'")
    out = []
    for i, p in enumerate(parts):
        out.append(_PLACE.sub(rep, p) if i % 2 == 0 else p)
    return "'".join(out)


_CONCAT_QUOTED = re.compile(r'"([A-Za-z_][A-Za-z0-9_]*)"\s*\|\|\s*"([A-Za-z_][A-Za-z0-9_]*)"')
_CONCAT_BARE = re.compile(r'\b([A-Za-z_][A-Za-z0-9_]*)\s*\|\|\s*([A-Za-z_][A-Za-z0-9_]*)\b')


def to_doris(sql):
    """把 HANA 侧 WHERE 翻成 Doris 能吃的写法（标识符去双引号、TO_TIMESTAMP→STR_TO_DATE、
    HANA 字符串拼接 || → CONCAT——Doris/MySQL 的 || 是逻辑 OR）。"""
    if not sql:
        return sql
    out = re.sub(r'"?SAPHANADB"?\s*\.', '', sql, flags=re.I)  # 子查询里的 HANA 库名去掉
    # 只在单引号字符串之外改写 ||，避免动到字面量
    parts = out.split("'")
    for i in range(0, len(parts), 2):
        p = _CONCAT_QUOTED.sub(
            lambda m: 'CONCAT("%s","%s")' % (m.group(1), m.group(2)), parts[i])
        p = _CONCAT_BARE.sub(
            lambda m: "CONCAT(%s,%s)" % (m.group(1), m.group(2)), p)
        parts[i] = p
    out = "'".join(parts)
    out = out.replace('"', '')
    out = re.sub(r"TO_TIMESTAMP\(\s*'([^']*)'\s*,\s*'YYYYMMDDHH24MISS'\s*\)",
                 lambda m: "STR_TO_DATE('%s','%%Y%%m%%d%%H%%i%%s')" % m.group(1), out, flags=re.I)
    return out
