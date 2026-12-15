# -*- coding: utf-8 -*-
"""把几套配色方案拼成一张对比图：python sheet.py"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent
ITEMS = [
    ("a-deep-blue", "A · 深海墨蓝（当前线上）"),
    ("b-neon-violet", "B · 暗夜霓虹（紫粉）"),
    ("c-jade-green", "C · 青瓷墨绿"),
    ("d-morning-light", "D · 晨雾浅色"),
    ("e-graphite-amber", "E · 石墨琥珀"),
]

W, H, GAP, LABEL = 760, 477, 22, 44
COLS = 3
ROWS = 2
canvas_w = COLS * W + (COLS + 1) * GAP
canvas_h = ROWS * (H + LABEL) + (ROWS + 1) * GAP
canvas = Image.new("RGB", (canvas_w, canvas_h), (14, 14, 18))
draw = ImageDraw.Draw(canvas)

font = ImageFont.truetype(r"C:\Windows\Fonts\msyhbd.ttc", 22)

for i, (slug, label) in enumerate(ITEMS):
    row, col = divmod(i, COLS)
    x = GAP + col * (W + GAP)
    y = GAP + row * (H + LABEL + GAP)
    im = Image.open(HERE / f"{slug}.png").convert("RGB").resize((W, H), Image.LANCZOS)
    canvas.paste(im, (x, y + LABEL))
    draw.text((x + 4, y + 8), label, font=font, fill=(236, 240, 250))

out = HERE / "all-themes.png"
canvas.save(out)
print(out, canvas.size, out.stat().st_size, "bytes")