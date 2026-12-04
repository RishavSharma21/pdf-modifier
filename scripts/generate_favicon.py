"""
Script to generate multi-resolution favicon.ico and apple-touch-icon.png
for PDF Modifier using Pillow, matching the vector BrandLogo and favicon.svg.
"""

from pathlib import Path
from PIL import Image, ImageDraw


def _lerp_color(c1: tuple[int, int, int], c2: tuple[int, int, int], t: float) -> tuple[int, int, int, int]:
    return (
        int(c1[0] + (c2[0] - c1[0]) * t),
        int(c1[1] + (c2[1] - c1[1]) * t),
        int(c1[2] + (c2[2] - c1[2]) * t),
        255,
    )


def create_brand_icon(size: int) -> Image.Image:
    """Render high-resolution supersampled PDF Modifier brand icon."""
    scale = 6
    cs = size * scale
    u = cs / 32.0

    # 1. Diagonal gradient backdrop (#0f172a -> #1d4ed8 -> #0ea5e9) masked cleanly to squircle
    bg = Image.new("RGBA", (cs, cs), (0, 0, 0, 0))
    px = bg.load()
    c_start = (15, 23, 42)
    c_mid = (29, 78, 216)
    c_end = (14, 165, 233)
    denom = max((cs - 1) * 2, 1)
    for y in range(cs):
        for x in range(cs):
            t = (x + y) / denom
            if t < 0.52:
                px[x, y] = _lerp_color(c_start, c_mid, t / 0.52)
            else:
                px[x, y] = _lerp_color(c_mid, c_end, (t - 0.52) / 0.48)

    mask = Image.new("L", (cs, cs), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, cs - 1, cs - 1], radius=int(8 * u), fill=255)
    img = Image.new("RGBA", (cs, cs), (0, 0, 0, 0))
    img.paste(bg, (0, 0), mask)

    # Alpha-composite glass rim overlay cleanly
    rim_layer = Image.new("RGBA", (cs, cs), (0, 0, 0, 0))
    ImageDraw.Draw(rim_layer).rounded_rectangle(
        [0.5 * u, 0.5 * u, cs - 1 - 0.5 * u, cs - 1 - 0.5 * u],
        radius=max(int(7.5 * u), 1),
        outline=(255, 255, 255, 65),
        width=max(int(0.9 * u), 1),
    )
    img = Image.alpha_composite(img, rim_layer)

    # 2. Folded Document Sheet on separate alpha-composited layer
    doc_layer = Image.new("RGBA", (cs, cs), (0, 0, 0, 0))
    ddraw = ImageDraw.Draw(doc_layer)
    doc_left, doc_top, doc_right, doc_bottom = 6.5 * u, 5.5 * u, 20.0 * u, 26.5 * u
    fold = 4.8 * u
    ddraw.rounded_rectangle(
        [doc_left, doc_top, doc_right, doc_bottom],
        radius=2 * u,
        fill=(255, 255, 255, 255),
    )
    # Punch transparent triangle out of top-right corner so underlying gradient shows seamlessly
    ddraw.polygon(
        [
            (doc_right - fold, doc_top - 1),
            (doc_right + 1, doc_top - 1),
            (doc_right + 1, doc_top + fold),
        ],
        fill=(0, 0, 0, 0),
    )
    # Draw crisp icy fold flap
    ddraw.polygon(
        [
            (doc_right - fold, doc_top),
            (doc_right - fold, doc_top + fold),
            (doc_right, doc_top + fold),
        ],
        fill=(147, 197, 253, 255),
    )
    img = Image.alpha_composite(img, doc_layer)

    draw = ImageDraw.Draw(img)

    # 3. Vector Text Edit Hairlines inside document
    bars = [
        (9.1, 10.2, 4.8, 1.9, (30, 58, 138, 255)),
        (9.1, 13.8, 7.8, 1.9, (37, 99, 235, 255)),
        (9.1, 17.4, 4.6, 1.9, (147, 197, 253, 255)),
    ]
    for bx, by, bw, bh, bcol in bars:
        draw.rounded_rectangle(
            [bx * u, by * u, (bx + bw) * u, (by + bh) * u],
            radius=max(int(0.95 * u), 1),
            fill=bcol,
        )

    # 4. Precision Edit Stylus (crisp white halo + vivid cyan-royal blade + rounded butt)
    nib_halo = [
        (13.8 * u, 15.6 * u),
        (19.5 * u, 17.3 * u),
        (26.5 * u, 24.3 * u),
        (23.5 * u, 27.6 * u),
        (15.8 * u, 20.8 * u),
    ]
    draw.polygon(nib_halo, fill=(255, 255, 255, 255))
    draw.ellipse([22.5 * u, 23.4 * u, 26.8 * u, 27.7 * u], fill=(255, 255, 255, 255))

    nib_body = [
        (14.7 * u, 16.5 * u),
        (18.9 * u, 17.9 * u),
        (25.6 * u, 24.6 * u),
        (23.25 * u, 26.95 * u),
        (16.55 * u, 20.25 * u),
    ]
    draw.polygon(nib_body, fill=(37, 99, 235, 255))
    draw.polygon(
        [(14.7 * u, 16.5 * u), (18.9 * u, 17.9 * u), (19.9 * u, 18.9 * u), (16.55 * u, 20.25 * u)],
        fill=(56, 189, 248, 255),
    )
    draw.ellipse([23.0 * u, 24.35 * u, 25.9 * u, 27.25 * u], fill=(30, 64, 175, 255))
    draw.line(
        [(17.8 * u, 19.8 * u), (19.6 * u, 18.0 * u)],
        fill=(224, 242, 254, 255),
        width=max(int(1.2 * u), 1),
    )

    # 5. 4-Point AI Sparkle Star at top-right (25.2, 7.0)
    cx, cy = 25.2 * u, 7.0 * u
    arm = 3.2 * u
    inner = 0.78 * u
    sparkle_pts = [
        (cx, cy - arm),
        (cx + inner, cy - inner),
        (cx + arm, cy),
        (cx + inner, cy + inner),
        (cx, cy + arm),
        (cx - inner, cy + inner),
        (cx - arm, cy),
        (cx - inner, cy - inner),
    ]
    draw.polygon(sparkle_pts, fill=(255, 255, 255, 255))
    draw.ellipse([21.25 * u, 3.45 * u, 22.95 * u, 5.15 * u], fill=(186, 230, 253, 255))

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    public_dir = root / "frontend" / "public"

    sizes = [16, 32, 48, 64]
    icon_images = [create_brand_icon(s) for s in sizes]
    icon_images[0].save(
        public_dir / "favicon.ico",
        format="ICO",
        sizes=[(s, s) for s in sizes],
        append_images=icon_images[1:],
    )
    print("Created frontend/public/favicon.ico successfully")

    touch_icon = create_brand_icon(180)
    touch_icon.save(public_dir / "apple-touch-icon.png", format="PNG")
    print("Created frontend/public/apple-touch-icon.png successfully")


if __name__ == "__main__":
    main()
