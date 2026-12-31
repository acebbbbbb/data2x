# -*- coding: utf-8 -*-
"""_d2x_params 单测：共享 Doris 向量 + 时间占位符渲染。

运行：python -m unittest discover -s tools-runtime -p "test_*.py" -v
"""
import json
import os
import sys
import unittest
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import _d2x_params as p  # noqa: E402

VECTORS_PATH = os.path.join(HERE, "test_doris_vectors.json")


class DorisVectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(VECTORS_PATH, "r", encoding="utf-8") as f:
            cls.vectors = json.load(f)

    def test_shared_vectors_match_rust(self):
        for case in self.vectors["vectors"]:
            with self.subTest(case["name"]):
                out = p.to_doris(case["input"])
                self.assertEqual(out, case["expected"])

    def test_translation_is_idempotent(self):
        for case in self.vectors["vectors"]:
            with self.subTest(case["name"]):
                self.assertEqual(p.to_doris(case["expected"]), case["expected"])

    def test_empty_input(self):
        case = self.vectors["empty_input"]
        self.assertEqual(p.to_doris(case["input"]), case["expected"])
        self.assertEqual(p.to_doris(None), None)

    def test_unparseable_concat_rejected_fail_closed(self):
        for case in self.vectors["reject_vectors"]:
            with self.subTest(case["name"]):
                with self.assertRaises(p.DorisTranslateError):
                    p.to_doris(case["input"])

    def test_mysql_source_where_keeps_mysql_semantics(self):
        """CR-007：MySQL/MariaDB/Doris/StarRocks 源的 WHERE 原样返回。

        `A || B` 是逻辑 OR，不能改写 CONCAT；双引号是字符串字面量，不能改反引号；
        TO_TIMESTAMP 等函数保持源端写法。
        """
        cases = self.vectors["mysql_vectors"]
        self.assertGreaterEqual(len(cases), 6)
        for case in cases:
            with self.subTest(case["name"]):
                out = p.to_doris(case["input"], case["source_kind"])
                self.assertEqual(out, case["expected"])
                self.assertEqual(out, case["input"], "非 HANA 源必须逐字节原样返回")

    def test_unknown_source_kind_rejected(self):
        with self.assertRaises(p.DorisTranslateError):
            p.to_doris("A || B", "postgres")

    def test_default_source_kind_is_hana_for_backward_compat(self):
        self.assertEqual(p.to_doris("A || B"), "CONCAT(A,B)")
        self.assertEqual(p.to_doris("A || B", "HANA"), "CONCAT(A,B)")

    def test_string_literal_pipes_never_replaced(self):
        sql = "X = 'a||b' AND Y = 'c || d' AND Z = 'it''s || ok'"
        self.assertEqual(p.to_doris(sql), sql)

    def test_chained_concat_mixed_quotes(self):
        self.assertEqual(p.to_doris("A || B || C"), "CONCAT(A,B,C)")
        self.assertEqual(p.to_doris('"A" || B || "C"'), "CONCAT(`A`,B,`C`)")
        self.assertEqual(p.to_doris("'a||b'"), "'a||b'")

    def test_to_timestamp_conversion(self):
        self.assertEqual(
            p.to_doris("TO_TIMESTAMP('20260101120000','YYYYMMDDHH24MISS')"),
            "STR_TO_DATE('20260101120000','%Y%m%d%H%i%s')",
        )
        self.assertEqual(
            p.to_doris("TO_TIMESTAMP('2026-01-01 12:00:00','YYYY-MM-DD HH24:MI:SS')"),
            "STR_TO_DATE('2026-01-01 12:00:00','%Y-%m-%d %H:%i:%s')",
        )
        # 不认识的掩码保守保留原函数（Doris 执行时报错，不静默算错）
        self.assertEqual(
            p.to_doris("TO_TIMESTAMP('x','YYYY-WW')"), "TO_TIMESTAMP('x','YYYY-WW')"
        )


class RenderTests(unittest.TestCase):
    def test_time_placeholders(self):
        now = datetime(2026, 11, 14, 9, 0, 0)
        self.assertEqual(
            p.render('"H_BUDAT" >= :prev_month_begin AND "H_BUDAT" < :next_month_begin', now=now),
            '"H_BUDAT" >= \'20261001\' AND "H_BUDAT" < \'20261201\'',
        )
        self.assertEqual(p.render("D >= :months3_begin", now=now), "D >= '20260901'")
        self.assertEqual(p.render("X IN (:periods)", now=now), "X IN ('2026011','2026010')")

    def test_string_literal_protected(self):
        now = datetime(2026, 11, 14, 9, 0, 0)
        self.assertEqual(
            p.render("T = '12:30:00' AND D = :today", now=now),
            "T = '12:30:00' AND D = '20261114'",
        )


if __name__ == "__main__":
    unittest.main()
