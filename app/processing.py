"""MNIST-style preprocessing for handwritten digit images.

Pipeline (mirrors how the original MNIST digits were produced):
  1. Convert to grayscale, flatten alpha onto white.
  2. Invert if the background is light, so the digit is white on black.
  3. Suppress paper/background noise by stretching contrast between the
     background level (median) and the stroke level (99th percentile).
  4. Crop to the bounding box of the ink; thicken thin strokes (pen on paper)
     so the final stroke is ~2 px wide like MNIST.
  5. Resize so the longest side is 20 px (aspect ratio preserved).
  6. Paste into a 28x28 black canvas, centred on the centre of mass.
"""
from __future__ import annotations

import io

import numpy as np
from PIL import Image, ImageFilter, ImageOps

MNIST_SIZE = 28
MNIST_BOX = 20
MIN_STROKE_28 = 2.0  # minimum stroke width (px) after scaling to the 20x20 box


class EmptyImageError(ValueError):
    """Raised when no ink/stroke can be found in the image."""


def load_image(data: bytes) -> Image.Image:
    img = Image.open(io.BytesIO(data))
    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        img = img.convert("RGBA")
        bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
        img = Image.alpha_composite(bg, img)
    return img.convert("RGB")


def _normalise_ink(gray: np.ndarray) -> np.ndarray:
    """Return float array in [0, 1] where 1 = ink, 0 = background."""
    g = gray.astype(np.float32)
    if np.median(g) > 127:  # light background -> invert
        g = 255.0 - g
    bg = np.median(g)
    hi = np.percentile(g, 99.5)
    if hi - bg < 20:  # practically no contrast -> nothing drawn
        raise EmptyImageError("No digit detected in the image.")
    g = (g - bg) / (hi - bg)
    g = np.clip(g, 0.0, 1.0)
    # Remove faint paper texture / shadows.
    g[g < 0.2] = 0.0
    return g


def estimate_stroke_width(mask: np.ndarray) -> float:
    """Approximate stroke width as 2 * area / perimeter of the ink mask."""
    area = mask.sum()
    if area == 0:
        return 0.0
    padded = np.pad(mask, 1)
    interior = (
        padded[:-2, 1:-1] & padded[2:, 1:-1] & padded[1:-1, :-2] & padded[1:-1, 2:]
    )
    perimeter = (mask & ~interior).sum()
    return float(2 * area / max(perimeter, 1))


def _bbox(mask: np.ndarray) -> tuple[int, int, int, int]:
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        raise EmptyImageError("No digit detected in the image.")
    return ys.min(), ys.max() + 1, xs.min(), xs.max() + 1


def to_mnist(gray_img: Image.Image) -> Image.Image:
    g = _normalise_ink(np.asarray(gray_img))

    y0, y1, x0, x1 = _bbox(g > 0.25)
    scale = MNIST_BOX / max(y1 - y0, x1 - x0)

    # Thin pen strokes would shrink to <1 px; thicken them so the 28x28 stroke
    # width is close to MNIST's (~2-3 px). Thick strokes are left untouched.
    stroke = estimate_stroke_width(g[y0:y1, x0:x1] > 0.25)
    if stroke * scale < MIN_STROKE_28:
        size = int(round(MIN_STROKE_28 / scale - stroke)) | 1  # odd kernel
        if size >= 3:
            img = Image.fromarray((g * 255).astype(np.uint8))
            g = np.asarray(img.filter(ImageFilter.MaxFilter(min(size, 51)))).astype(np.float32) / 255
            y0, y1, x0, x1 = _bbox(g > 0.25)
            scale = MNIST_BOX / max(y1 - y0, x1 - x0)

    crop = g[y0:y1, x0:x1]
    h, w = crop.shape
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    small = Image.fromarray((crop * 255).astype(np.uint8)).resize(
        (nw, nh), Image.Resampling.LANCZOS
    )
    arr = np.asarray(small).astype(np.float32)

    # Centre of mass of the resized digit.
    total = arr.sum()
    if total <= 0:
        raise EmptyImageError("No digit detected in the image.")
    yy, xx = np.indices(arr.shape)
    cy, cx = (yy * arr).sum() / total, (xx * arr).sum() / total

    canvas = np.zeros((MNIST_SIZE, MNIST_SIZE), dtype=np.float32)
    top = int(round(MNIST_SIZE / 2 - cy))
    left = int(round(MNIST_SIZE / 2 - cx))
    # Keep the digit fully inside the canvas.
    top = min(max(top, 0), MNIST_SIZE - nh)
    left = min(max(left, 0), MNIST_SIZE - nw)
    canvas[top : top + nh, left : left + nw] = arr

    return Image.fromarray(np.clip(canvas, 0, 255).astype(np.uint8))


def process(data: bytes, max_raw_side: int = 1024) -> tuple[bytes, bytes, tuple[int, int]]:
    """Return (raw_png, mnist_png, raw_size). Raises EmptyImageError / OSError.

    The raw image keeps its colours (ink colour is part of the dataset's
    diversity); the MNIST version is computed from its grayscale luminance.
    """
    raw = load_image(data)
    if max(raw.size) > max_raw_side:
        raw.thumbnail((max_raw_side, max_raw_side), Image.Resampling.LANCZOS)
    mnist = to_mnist(raw.convert("L"))

    raw_buf, mnist_buf = io.BytesIO(), io.BytesIO()
    raw.save(raw_buf, format="PNG", optimize=True)
    mnist.save(mnist_buf, format="PNG", optimize=True)
    return raw_buf.getvalue(), mnist_buf.getvalue(), raw.size
