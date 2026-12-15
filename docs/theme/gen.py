# -*- coding: utf-8 -*-
"""由模板生成多套配色方案页面：python gen.py"""
import re
from pathlib import Path

HERE = Path(__file__).parent
TPL = (HERE / "a-deep-blue.html").read_text(encoding="utf-8")

VARIANTS = {
    "b-neon-violet": {
        "title": "配色方案 B · 暗夜霓虹",
        "vars": {
            "--accent": "#b07bff",
            "--accent-2": "#ff6bd6",
            "--accent-grad": "linear-gradient(135deg, #b07bff, #ff6bd6)",
            "--bg-0": "#08060f",
            "--bg-1": "#0d0918",
            "--glass": "rgba(255, 255, 255, 0.06)",
            "--glass-2": "rgba(255, 255, 255, 0.03)",
            "--line": "rgba(255, 255, 255, 0.11)",
            "--line-2": "rgba(255, 255, 255, 0.2)",
            "--text": "#f6f0ff",
            "--dim": "rgba(246, 240, 255, 0.54)",
            "--ok": "#5ef0c0",
            "--warn": "#ffca6d",
            "--err": "#ff7f9e",
            "--blob-1": "radial-gradient(circle, rgba(160, 90, 255, 0.5), transparent 65%)",
            "--blob-2": "radial-gradient(circle, rgba(255, 90, 200, 0.34), transparent 65%)",
            "--blob-3": "radial-gradient(circle, rgba(90, 60, 255, 0.38), transparent 65%)",
        },
    },
    "c-jade-green": {
        "title": "配色方案 C · 青瓷墨绿",
        "vars": {
            "--accent": "#3ad6a2",
            "--accent-2": "#9ae66a",
            "--accent-grad": "linear-gradient(135deg, #3ad6a2, #9ae66a)",
            "--bg-0": "#050f0e",
            "--bg-1": "#081614",
            "--glass": "rgba(255, 255, 255, 0.05)",
            "--glass-2": "rgba(255, 255, 255, 0.026)",
            "--line": "rgba(210, 255, 240, 0.1)",
            "--line-2": "rgba(210, 255, 240, 0.18)",
            "--text": "#e8fff7",
            "--dim": "rgba(232, 255, 247, 0.5)",
            "--ok": "#5ef0b0",
            "--warn": "#ffd166",
            "--err": "#ff8b7a",
            "--blob-1": "radial-gradient(circle, rgba(40, 220, 160, 0.42), transparent 65%)",
            "--blob-2": "radial-gradient(circle, rgba(150, 230, 90, 0.28), transparent 65%)",
            "--blob-3": "radial-gradient(circle, rgba(20, 170, 190, 0.34), transparent 65%)",
        },
    },
    "d-morning-light": {
        "title": "配色方案 D · 晨雾浅色",
        "vars": {
            "--accent": "#2f6bff",
            "--accent-2": "#12b48a",
            "--accent-grad": "linear-gradient(135deg, #4a86ff, #12b48a)",
            "--bg-0": "#e9edf5",
            "--bg-1": "#f2f5fa",
            "--glass": "rgba(255, 255, 255, 0.62)",
            "--glass-2": "rgba(255, 255, 255, 0.45)",
            "--line": "rgba(17, 24, 39, 0.1)",
            "--line-2": "rgba(17, 24, 39, 0.18)",
            "--text": "#111827",
            "--dim": "rgba(17, 24, 39, 0.55)",
            "--ok": "#0f9d68",
            "--warn": "#b87500",
            "--err": "#d03b57",
            "--blob-1": "radial-gradient(circle, rgba(90, 150, 255, 0.45), transparent 65%)",
            "--blob-2": "radial-gradient(circle, rgba(60, 220, 190, 0.4), transparent 65%)",
            "--blob-3": "radial-gradient(circle, rgba(160, 130, 255, 0.36), transparent 65%)",
        },
    },
    "e-graphite-amber": {
        "title": "配色方案 E · 石墨琥珀",
        "vars": {
            "--accent": "#ffb24d",
            "--accent-2": "#7fd4ff",
            "--accent-grad": "linear-gradient(135deg, #ffb24d, #ff7a59)",
            "--bg-0": "#0d0d0f",
            "--bg-1": "#141417",
            "--glass": "rgba(255, 255, 255, 0.055)",
            "--glass-2": "rgba(255, 255, 255, 0.028)",
            "--line": "rgba(255, 255, 255, 0.1)",
            "--line-2": "rgba(255, 255, 255, 0.19)",
            "--text": "#f7f4ef",
            "--dim": "rgba(247, 244, 239, 0.52)",
            "--ok": "#68e0a8",
            "--warn": "#ffc46b",
            "--err": "#ff8a78",
            "--blob-1": "radial-gradient(circle, rgba(255, 170, 70, 0.34), transparent 65%)",
            "--blob-2": "radial-gradient(circle, rgba(120, 200, 255, 0.24), transparent 65%)",
            "--blob-3": "radial-gradient(circle, rgba(255, 120, 90, 0.26), transparent 65%)",
        },
    },
}


def root_block(v: dict) -> str:
    body = "\n".join(f"    {k}: {val};" for k, val in v["vars"].items())
    return ":root {\n" + body + "\n  }"


for slug, cfg in VARIANTS.items():
    html = TPL
    html = re.sub(r":root \{.*?\n  \}", root_block(cfg), html, count=1, flags=re.S)
    html = html.replace("配色方案 A · 深海墨蓝", cfg["title"])
    html = html.replace("<title>Data2X · 配色方案 A · 深海墨蓝</title>", f"<title>Data2X · {cfg['title']}</title>")
    html = html.replace("<title>Data2X · 配色方案 A · 深海墨蓝</title>", f"<title>Data2X · {cfg['title']}</title>")
    # 浅色主题下阴影要轻一点
    if slug == "d-morning-light":
        html = html.replace("box-shadow: 0 26px 70px -40px rgba(0, 0, 0, 0.9)", "box-shadow: 0 26px 60px -34px rgba(30, 50, 90, 0.45)")
        html = html.replace("box-shadow: 0 22px 60px -30px rgba(0, 0, 0, 0.8)", "box-shadow: 0 22px 50px -30px rgba(30, 50, 90, 0.4)")
    (HERE / f"{slug}.html").write_text(html, encoding="utf-8")
    print("wrote", slug)