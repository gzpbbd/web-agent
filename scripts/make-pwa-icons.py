"""Generates the PWA icons in apps/web/public/icons from the favicon geometry.

Run: python scripts/make-pwa-icons.py   (needs Pillow; icons are committed)
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

BG = (27, 29, 28, 255)  # #1b1d1c
FG = (252, 252, 250, 255)  # #fcfcfa
DOT = (127, 154, 255, 255)  # #7f9aff
W_POINTS = [(7.5, 11.2), (12.0, 21.0), (16.0, 12.7), (20.0, 21.0), (24.5, 11.2)]
DOT_CENTER = (24.5, 21.0)
DOT_RADIUS = 1.9
STROKE = 1.9
VIEWBOX = 32.0

OUT = Path(__file__).resolve().parents[1] / "apps" / "web" / "public" / "icons"


def render(size: int, *, bleed: bool, supersample: int = 4) -> Image.Image:
    """bleed=True → full-bleed square (maskable / apple-touch), else rounded corners."""
    canvas = size * supersample
    img = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    if bleed:
        draw.rectangle([0, 0, canvas - 1, canvas - 1], fill=BG)
    else:
        draw.rounded_rectangle([0, 0, canvas - 1, canvas - 1], radius=canvas * 9 / 32, fill=BG)

    scale = canvas / VIEWBOX

    def at(x: float, y: float) -> tuple[float, float]:
        return (x * scale, y * scale)

    width = max(2, round(STROKE * scale))
    draw.line([at(*point) for point in W_POINTS], fill=FG, width=width, joint="curve")
    cap = width / 2
    for x, y in (W_POINTS[0], W_POINTS[-1]):
        cx, cy = at(x, y)
        draw.ellipse([cx - cap, cy - cap, cx + cap, cy + cap], fill=FG)
    cx, cy = at(*DOT_CENTER)
    radius = DOT_RADIUS * scale
    draw.ellipse([cx - radius, cy - radius, cx + radius, cy + radius], fill=DOT)
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    targets = [
        ("icon-192.png", 192, False),
        ("icon-512.png", 512, False),
        ("icon-maskable-512.png", 512, True),
        ("apple-touch-icon.png", 180, True),
    ]
    for name, size, bleed in targets:
        render(size, bleed=bleed).save(OUT / name)
        print("wrote", OUT / name)


if __name__ == "__main__":
    main()
