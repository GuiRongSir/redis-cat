#!/usr/bin/env python3
"""Copy the Redis mark as the Cinnabar app icon source used by `tauri icon`.

The committed source is kept in the repository so builds do not depend on an
external asset path. The mark is inset so macOS renders it at the same visual
size as other Dock icons.
"""

from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "app" / "src-tauri" / "icons" / "icon-source.png"
SOURCE = ROOT / "assets" / "redis-mark.png"
CANVAS = 1024
# macOS reserves a safe area around app artwork. Matching that inset keeps the
# mark from reading as oversized next to other Dock icons.
CONTENT_RATIO = 0.80


def main() -> None:
    with Image.open(SOURCE) as image:
        image = image.convert("RGBA")
        if image.width != image.height:
            raise ValueError(f"icon source must be square, got {image.size}")

        content = round(CANVAS * CONTENT_RATIO)
        image = image.resize((content, content), Image.Resampling.LANCZOS)

        canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
        offset = (CANVAS - content) // 2
        canvas.alpha_composite(image, (offset, offset))

        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        canvas.save(OUTPUT)
    print(f"wrote {OUTPUT}")


if __name__ == "__main__":
    main()
