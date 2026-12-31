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


class DorisTranslateError(ValueError):
    """HANA WHERE 无法安全翻译成 Doris 方言。

    调用方（window_mode DELETE、verify_sync 的 Doris 计数）必须 fail-closed：
    绝不能在翻译失败时继续发 DELETE，也不能把 || 原样留给 Doris 当逻辑 OR。
    """


# ---------------------------------------------------------------------------
# HANA WHERE -> Doris WHERE
#
# 与服务端 crates/data2x-server/src/engine/params.rs::to_doris 是同一套词法/语法
# 规则，共用 tools-runtime/test_doris_vectors.json 里的测试向量，输出逐字节一致：
#   - 双引号标识符 "X" -> 反引号 `X`；`SAPHANADB`. 前缀去掉（目标 Doris 没有这个库）
#   - HANA 字符串拼接 a || b || c -> CONCAT(a,b,c)（Doris/MySQL 的 || 是逻辑 OR，
#     原样下发会把条件外数据一起删掉）；仅改写单引号字符串之外的 ||
#   - TO_TIMESTAMP(expr, 'YYYYMMDDHH24MISS') -> STR_TO_DATE(expr, '%Y%m%d%H%i%s')
#     （格式掩码不认识的保守保留原函数：Doris 执行时报错，而不是静默算错）
#   - 单引号字符串字面量内的一切原样保留
# 无法确定操作数边界的 || 抛 DorisTranslateError（fail-closed）。
# ---------------------------------------------------------------------------

_WS = " \t\r\n\f\v"
_IDENT_START = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_")
_IDENT_CONT = _IDENT_START | set("0123456789$#")
_DIGITS = set("0123456789")

# 掩码必须按最长前缀优先匹配（HH24 先于 HH，YYYY 先于 YY）
_MASK_TOKENS = (
    ("YYYY", "%Y"),
    ("HH24", "%H"),
    ("HH12", "%h"),
    ("YY", "%y"),
    ("MM", "%m"),
    ("DD", "%d"),
    ("HH", "%H"),
    ("MI", "%i"),
    ("SS", "%s"),
    ("FF", "%f"),
)


def _tokenize(sql):
    """返回 [(kind, raw)]，kind ∈ ws/str/qident/bident/num/ident/op/other。

    只做词法切分：不改变空白，单引号字符串（'' 转义）整段成一个 token。
    """
    toks = []
    i, n = 0, len(sql)
    while i < n:
        c = sql[i]
        if c in _WS:
            j = i + 1
            while j < n and sql[j] in _WS:
                j += 1
            toks.append(("ws", sql[i:j]))
            i = j
            continue
        if c == "'":
            j = i + 1
            while j < n:
                if sql[j] == "'":
                    if j + 1 < n and sql[j + 1] == "'":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            toks.append(("str", sql[i:j]))
            i = j
            continue
        if c in ('"', "`"):
            quote = c
            j = i + 1
            while j < n:
                if sql[j] == quote:
                    if j + 1 < n and sql[j + 1] == quote:
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            toks.append(("qident" if quote == '"' else "bident", sql[i:j]))
            i = j
            continue
        if c in _DIGITS:
            j = i + 1
            while j < n and (sql[j] in _DIGITS or sql[j] == "."):
                j += 1
            toks.append(("num", sql[i:j]))
            i = j
            continue
        if c in _IDENT_START:
            j = i + 1
            while j < n and sql[j] in _IDENT_CONT:
                j += 1
            toks.append(("ident", sql[i:j]))
            i = j
            continue
        two = sql[i:i + 2]
        if two in ("||", "<=", ">=", "<>", "!=", "::"):
            toks.append(("op", two))
            i += 2
            continue
        if c in "(),.+-*/%=<>;|:":
            toks.append(("op", c))
        else:
            toks.append(("other", c))
        i += 1
    return toks


def _unquote_ident(raw):
    """把双引号/反引号标识符的原始 token 还原成名称（去掉外层引号并反转义）。"""
    if len(raw) >= 2 and raw[0] in ('"', "`") and raw[-1] == raw[0]:
        q = raw[0]
        return raw[1:-1].replace(q + q, q)
    return raw


def _quote_backtick(name):
    """标识符 -> Doris 反引号；内部反引号加倍转义。"""
    return "`" + name.replace("`", "``") + "`"


def _unquote_single(raw):
    """单引号字面量 -> 内容；不是单个完整字面量时返回 None。"""
    if len(raw) < 2 or raw[0] != "'" or raw[-1] != "'":
        return None
    out = []
    i, n = 1, len(raw) - 1
    while i < n:
        c = raw[i]
        if c == "'":
            if i + 1 < n and raw[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            return None
        out.append(c)
        i += 1
    return "".join(out)


def _split_top_level(s):
    """按顶层逗号切函数参数（跳过单引号、双引号、反引号与括号里的逗号）。"""
    parts = []
    buf = []
    depth = 0
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c == "'":
            j = i + 1
            while j < n:
                if s[j] == "'":
                    if j + 1 < n and s[j + 1] == "'":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            buf.append(s[i:j])
            i = j
            continue
        if c in ('"', "`"):
            q = c
            j = i + 1
            while j < n:
                if s[j] == q:
                    if j + 1 < n and s[j + 1] == q:
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            buf.append(s[i:j])
            i = j
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        elif c == "," and depth == 0:
            parts.append("".join(buf))
            buf = []
            i += 1
            continue
        buf.append(c)
        i += 1
    parts.append("".join(buf))
    return parts


def _translate_mask(mask):
    """HANA 时间格式掩码 -> MySQL/Doris STR_TO_DATE 格式；有不认识的字母返回 None。"""
    if not mask.isascii():
        return None
    up = mask.upper()
    out = []
    i, n = 0, len(up)
    while i < n:
        c = up[i]
        if c == "%":
            out.append("%%")
            i += 1
            continue
        if "A" <= c <= "Z":
            for key, val in _MASK_TOKENS:
                if up.startswith(key, i):
                    out.append(val)
                    i += len(key)
                    break
            else:
                return None
            continue
        out.append(c)
        i += 1
    return "".join(out)


def _single_timestamp_mask(literal):
    """HANA 单参数 TO_TIMESTAMP('...') 的格式推断；不认识返回 None。"""
    s = _unquote_single(literal)
    if s is None:
        return None
    if len(s) == 14 and all(ch in _DIGITS for ch in s):
        return "%Y%m%d%H%i%s"
    if len(s) == 8 and all(ch in _DIGITS for ch in s):
        return "%Y%m%d"
    if (
        len(s) == 19
        and s[4] == "-" and s[7] == "-" and s[10] in (" ", "T")
        and s[13] == ":" and s[16] == ":"
        and all(s[k] in _DIGITS for k in (0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18))
    ):
        return "%Y-%m-%dT%H:%i:%s" if s[10] == "T" else "%Y-%m-%d %H:%i:%s"
    return None


def _translate_to_timestamp(name, inner):
    """TO_TIMESTAMP(...) -> STR_TO_DATE(...)；不认识的掩码原样保留。"""
    args = [a.strip() for a in _split_top_level(inner)]
    unchanged = "%s(%s)" % (name, inner)
    if len(args) == 2:
        raw_mask = args[1]
        if len(raw_mask) >= 2 and raw_mask[0] == "'" and raw_mask[-1] == "'":
            mask = _unquote_single(raw_mask)
            if mask is not None:
                fmt = _translate_mask(mask)
                if fmt is not None:
                    return "STR_TO_DATE(%s,%s)" % (args[0], "'%s'" % fmt)
        return unchanged
    if len(args) == 1:
        fmt = _single_timestamp_mask(args[0])
        if fmt is not None:
            return "STR_TO_DATE(%s,'%s')" % (args[0], fmt)
        return unchanged
    return unchanged


def _is_saphanadb(tok):
    kind, raw = tok
    if kind == "ident":
        return raw.upper() == "SAPHANADB"
    if kind in ("qident", "bident"):
        return _unquote_ident(raw).upper() == "SAPHANADB"
    return False


def _skip_ws(toks, pos):
    n = len(toks)
    while pos < n and toks[pos][0] == "ws":
        pos += 1
    return pos


def _is_ident_like(tok):
    return tok[0] in ("ident", "qident", "bident")


def _after_saphanadb(toks, pos):
    """`SAPHANADB`. 后紧跟标识符时返回该标识符的位置（用于去掉源库前缀）。"""
    q = _skip_ws(toks, pos + 1)
    if q < len(toks) and toks[q] == ("op", "."):
        r = _skip_ws(toks, q + 1)
        if r < len(toks) and _is_ident_like(toks[r]):
            return r
    return None


def _qualify(toks, pos, base):
    """接上后续 .ident / ."ident" / .`ident` 限定名。"""
    n = len(toks)
    while pos + 1 < n and toks[pos] == ("op", ".") and _is_ident_like(toks[pos + 1]):
        kind, raw = toks[pos + 1]
        if kind == "qident":
            base += "." + _quote_backtick(_unquote_ident(raw))
        else:
            base += "." + raw
        pos += 2
    return pos, base


def _try_atom(toks, pos):
    """尝试解析一个“原子”表达式；失败不消费（返回 None）。"""
    n = len(toks)
    if pos >= n:
        return None
    kind, raw = toks[pos]

    if kind in ("str", "num"):
        return pos + 1, raw

    if kind == "other" and raw == "?":
        return pos + 1, raw

    if kind == "op" and raw == ":":
        if pos + 1 < n and toks[pos + 1][0] == "ident":
            return pos + 2, ":" + toks[pos + 1][1]
        return None

    if kind == "op" and raw == "(":
        p, inner = _parse_seq(toks, pos + 1, n, stop_paren=True)
        if p < n and toks[p] == ("op", ")"):
            return p + 1, "(" + inner + ")"
        return None

    if kind in ("ident", "qident", "bident"):
        # 去掉 HANA 源库前缀 "SAPHANADB". / SAPHANADB.
        if _is_saphanadb(toks[pos]):
            r = _after_saphanadb(toks, pos)
            if r is not None:
                return _try_atom(toks, r)

        if kind == "qident":
            base = _quote_backtick(_unquote_ident(raw))
        else:
            base = raw

        # CASE ... END 整体作为一个操作数（内部的 || 递归改写）
        if kind == "ident" and raw.upper() == "CASE":
            depth = 0
            j = pos
            end = -1
            while j < n:
                k, rr = toks[j]
                if k == "ident":
                    up = rr.upper()
                    if up == "CASE":
                        depth += 1
                    elif up == "END":
                        depth -= 1
                        if depth == 0:
                            end = j
                            break
                j += 1
            if end == -1:
                return None
            _, inner = _parse_seq(toks, pos + 1, end, stop_paren=False)
            return end + 1, raw + inner + toks[end][1]

        # 函数调用：ident( ... )；函数名与左括号之间不允许空白
        if kind == "ident" and pos + 1 < n and toks[pos + 1] == ("op", "("):
            p, inner = _parse_seq(toks, pos + 2, n, stop_paren=True)
            if p < n and toks[p] == ("op", ")"):
                if raw.upper() == "TO_TIMESTAMP":
                    return p + 1, _translate_to_timestamp(raw, inner)
                return p + 1, raw + "(" + inner + ")"

        # 限定名 schema.table(.column)
        if pos + 1 < n and toks[pos + 1] == ("op", ".") and pos + 2 < n and _is_ident_like(toks[pos + 2]):
            end, text = _qualify(toks, pos + 1, base)
            return end, text

        return pos + 1, base

    return None


def _parse_operand(toks, pos):
    """原子 + 可选算术项（+ - * / %），如 A + B || C 中 A + B 是一个操作数。

    HANA 中算术优先级高于 ||，所以 A + B || C 等价于 (A + B) || C。
    """
    got = _try_atom(toks, pos)
    if got is None:
        return None
    p, text = got
    n = len(toks)
    while True:
        q = _skip_ws(toks, p)
        if q >= n or toks[q][0] != "op" or toks[q][1] not in ("+", "-", "*", "/", "%"):
            break
        r = _skip_ws(toks, q + 1)
        rhs = _try_atom(toks, r)
        if rhs is None:
            break
        ws1 = "".join(t[1] for t in toks[p:q] if t[0] == "ws")
        ws2 = "".join(t[1] for t in toks[q + 1:r] if t[0] == "ws")
        text += ws1 + toks[q][1] + ws2 + rhs[1]
        p = rhs[0]
    return p, text


def _flatten_concat(text):
    """CONCAT(a,b) 作为一个操作数时拆成 [a,b]，避免 CONCAT(CONCAT(a,b),c) 套娃。"""
    if not (text.startswith("CONCAT(") and text.endswith(")")):
        return None
    inner = text[len("CONCAT("):-1]
    # 校验括号是否配平到最外层（防止 "CONCAT(a),b" 之类的误拆）
    depth = 0
    i, n = 0, len(inner)
    while i < n:
        c = inner[i]
        if c == "'":
            j = i + 1
            while j < n:
                if inner[j] == "'":
                    if j + 1 < n and inner[j + 1] == "'":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            i = j
            continue
        if c in ('"', "`"):
            q = c
            j = i + 1
            while j < n:
                if inner[j] == q:
                    if j + 1 < n and inner[j + 1] == q:
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            i = j
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth < 0:
                return None
        i += 1
    if depth != 0:
        return None
    return [x.strip() for x in _split_top_level(inner)]


def _concat(parts):
    flat = []
    for part in parts:
        inner = _flatten_concat(part)
        if inner is not None:
            flat.extend(inner)
        else:
            flat.append(part)
    return "CONCAT(" + ",".join(flat) + ")"


def _try_chain(toks, pos):
    """解析 a || b || c 链；右侧操作数无法识别时抛 DorisTranslateError（fail-closed）。"""
    got = _parse_operand(toks, pos)
    if got is None:
        return None
    p, first = got
    parts = [first]
    n = len(toks)
    while True:
        q = _skip_ws(toks, p)
        if q >= n or toks[q] != ("op", "||"):
            break
        r = _skip_ws(toks, q + 1)
        rhs = _parse_operand(toks, r)
        if rhs is None:
            raise DorisTranslateError(
                "无法解析 || 右侧操作数（位置 %d 附近：%s）——拒绝生成可能被 Doris 当作逻辑 OR 的 SQL"
                % (r, " ".join(t[1] for t in toks[r:r + 6]))
            )
        parts.append(rhs[1])
        p = rhs[0]
    if len(parts) == 1:
        return p, first
    return p, _concat(parts)


def _parse_seq(toks, pos, end, stop_paren):
    """顺序改写 [pos, end) 内的 token；返回 (新位置, 输出文本)。"""
    out = []
    n = min(end, len(toks))
    while pos < n:
        tok = toks[pos]
        if stop_paren and tok == ("op", ")"):
            break
        if tok[0] == "ws":
            out.append(tok[1])
            pos += 1
            continue
        got = _try_chain(toks, pos)
        if got is None:
            out.append(tok[1])
            pos += 1
        else:
            pos, text = got
            out.append(text)
    return pos, "".join(out)


def to_doris(sql, source_kind="hana"):
    """把源端 WHERE 按**源连接方言**翻成 Doris 能执行的写法。

    source_kind 取源连接类型（/api/connections 的 kind；refresh_table 里的 SRC_KIND）：
      - hana：双引号标识符 -> 反引号；去掉 "SAPHANADB". 前缀；HANA 字符串拼接
        || -> CONCAT(...)（单引号字面量内不替换）；TO_TIMESTAMP -> STR_TO_DATE。
        无法安全翻译的 || 抛 DorisTranslateError，调用方必须 fail-closed。
      - mysql / mariadb / doris / starrocks：源端本身就是 MySQL 方言，与 Doris 同族，
        WHERE 原样返回——|| 是逻辑 OR（不能改写成 CONCAT），双引号是字符串字面量
        （不能改成反引号标识符），TO_TIMESTAMP 等函数保持源端写法。
      - 其它未知类型抛 DorisTranslateError（不猜方言）。
    默认 "hana" 仅为兼容历史调用；新调用方应显式传入源连接 kind。
    """
    if not sql:
        return sql
    kind = (source_kind or "hana").strip().lower()
    if kind in ("mysql", "mariadb", "doris", "starrocks"):
        return sql
    if kind != "hana":
        raise DorisTranslateError(
            "不支持的源连接类型 %r：无法确定该源 WHERE 到 Doris 的翻译规则" % (source_kind,)
        )
    toks = _tokenize(sql)
    _, out = _parse_seq(toks, 0, len(toks), stop_paren=False)
    # 最后再确认没有漏网的 ||（例如出现在无法解析的位置）；漏网即拒绝
    for kind, raw in _tokenize(out):
        if kind == "op" and raw == "||":
            raise DorisTranslateError("翻译结果仍含未转换的 ||，拒绝下发")
    return out
