#!/usr/bin/env python3
"""Draws ClueDocs' original app mark and writes Tauri Windows icon sizes."""

from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / "src-tauri" / "icons"


def rounded_polygon(draw, points, radius, fill):
    draw.polygon(points, fill=fill)
    # Rounding is achieved by drawing circles at the vertices; the mark is
    # intentionally geometric so small 16–32 px variants remain legible.
    for x, y in points:
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=fill)


def draw_master(size=1024):
    s = size
    image = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    # Deep ink-green tile with a warm paper sheet.
    draw.rounded_rectangle((34, 34, s - 34, s - 34), radius=int(s * 0.21), fill="#1F312B")
    draw.rounded_rectangle(
        (34, 34, s - 34, s - 34),
        radius=int(s * 0.21),
        outline="#314840",
        width=max(2, int(s * 0.012)),
    )

    # Paper sheet with folded top-right corner.
    left, top, right, bottom = 232, 166, 690, 782
    fold = 126
    draw.rounded_rectangle((left, top, right, bottom), radius=34, fill="#F8F2E6")
    draw.rounded_rectangle((left, top, left + 26, bottom), radius=14, fill="#E7DCC8")
    draw.polygon([(right - fold, top), (right, top + fold), (right - fold, top + fold)], fill="#D8C9B0")
    draw.polygon([(right - fold, top), (right, top + fold), (right - fold, top + fold)], fill="#D5C3A7")

    # Evidence lines on the page.
    line_x0, line_x1 = 320, 610
    for index, (y, width) in enumerate([(318, 250), (406, 290), (494, 195)]):
        draw.rounded_rectangle(
            (line_x0, y, line_x0 + width, y + 26),
            radius=13,
            fill="#6B776F" if index else "#3D5148",
        )
    # A highlighted phrase.
    draw.rounded_rectangle((line_x0 - 8, 590, line_x0 + 204, 642), radius=10, fill="#F1D28F")
    draw.rounded_rectangle((line_x0, 606, line_x0 + 180, 626), radius=10, fill="#A5422B")

    # Magnifier over the sheet's lower-right corner.
    cx, cy, radius = 690, 626, 172
    ring_width = 50
    draw.ellipse(
        (cx - radius, cy - radius, cx + radius, cy + radius),
        outline="#E06745",
        width=ring_width,
    )
    # A subtle inner glass sheen.
    draw.arc(
        (cx - radius + 38, cy - radius + 38, cx + radius - 38, cy + radius - 38),
        start=198,
        end=270,
        fill="#F5B08F",
        width=18,
    )
    # Handle, angled down-right.
    import math

    angle = math.radians(45)
    x0 = cx + math.cos(angle) * (radius - 4)
    y0 = cy + math.sin(angle) * (radius - 4)
    x1 = cx + math.cos(angle) * (radius + 132)
    y1 = cy + math.sin(angle) * (radius + 132)
    draw.line((x0, y0, x1, y1), fill="#E06745", width=64)
    for x, y in ((x0, y0), (x1, y1)):
        draw.ellipse((x - 32, y - 32, x + 32, y + 32), fill="#E06745")

    return image


def main():
    ICONS.mkdir(parents=True, exist_ok=True)
    master = draw_master(1024)
    master.save(ICONS / "icon.png")
    for name, size in [
        ("32x32.png", 32),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
        ("icon-512.png", 512),
    ]:
        master.resize((size, size), Image.Resampling.LANCZOS).save(ICONS / name)
    master.save(
        ICONS / "icon.ico",
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print("Wrote icons to", ICONS)


if __name__ == "__main__":
    main()

