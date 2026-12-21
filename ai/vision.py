#!/usr/bin/env python3
"""Vision, coordinate overlay, crop/zoom, target marking, and local OCR for EdgeAI-KVM.

Uses Pillow for crisp labeled pixel grids, native-resolution crops, click target markers,
and OCR box overlays (with ffmpeg fallback if Pillow is unavailable).
Uses RapidOCR (ONNX PP-OCRv4, Chinese+English) as primary OCR engine with tesseract fallback.
"""
from __future__ import annotations

import io
import math
import os
import pathlib
import re
import subprocess
import tempfile
import threading
import time
from typing import Any

try:
    from PIL import Image, ImageDraw, ImageFont

    HAS_PIL = True
except Exception:
    HAS_PIL = False

_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
)
_FONT_CACHE: dict[int, Any] = {}

_OCR_LOCK = threading.Lock()
_RAPID_ENGINE: Any = None
_RAPID_FAILED = False


def _probe_jpeg_size(raw_jpg: bytes, default: tuple[int, int] = (1920, 1080)) -> tuple[int, int]:
    """Read (width, height) from JPEG SOF0/SOF2 marker without requiring Pillow."""
    data = raw_jpg
    if len(data) < 4 or data[0:2] != b"\xff\xd8":
        return default
    i = 2
    n = len(data)
    while i + 3 < n:
        if data[i] != 0xFF:
            i += 1
            continue
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
            continue
        if i + 2 > n:
            break
        seg_len = int.from_bytes(data[i : i + 2], "big")
        if seg_len < 2 or i + seg_len > n:
            break
        if marker in (0xC0, 0xC1, 0xC2, 0xC3) and seg_len >= 7:
            h = int.from_bytes(data[i + 3 : i + 5], "big")
            w = int.from_bytes(data[i + 5 : i + 7], "big")
            if w > 0 and h > 0:
                return w, h
        i += seg_len
    return default


def _get_font(size: int = 12):
    if not HAS_PIL:
        return None
    size = max(10, min(32, int(size)))
    if size in _FONT_CACHE:
        return _FONT_CACHE[size]
    for path in _FONT_CANDIDATES:
        if os.path.isfile(path):
            try:
                font = ImageFont.truetype(path, size=size)
                _FONT_CACHE[size] = font
                return font
            except Exception:
                continue
    font = ImageFont.load_default()
    _FONT_CACHE[size] = font
    return font


def parse_crop(
    crop: str | list[float] | tuple[float, ...] | None,
    img_w: int,
    img_h: int,
) -> tuple[int, int, int, int] | None:
    """Parse crop specification into native pixel box (x1, y1, x2, y2).

    Accepts "x1,y1,x2,y2", "x1 y1 x2 y2", or 4-element sequence.
    If all 4 numbers are within 0..1 (and at least one is <= 1 with x2<=1, y2<=1),
    treats them as normalized coordinates.
    """
    if crop is None:
        return None
    if isinstance(crop, str):
        s = crop.strip()
        if not s:
            return None
        parts = [p for p in re.split(r"[\s,;:\[\]()]+", s) if p]
    elif isinstance(crop, (list, tuple)):
        parts = list(crop)
    else:
        raise ValueError("crop must be 'x1,y1,x2,y2' or a 4-number list")

    if len(parts) != 4:
        raise ValueError(f"crop requires 4 values (x1,y1,x2,y2), got {len(parts)}")
    vals = [float(v) for v in parts]
    if all(0.0 <= v <= 1.0 for v in vals) and (vals[2] <= 1.0 and vals[3] <= 1.0):
        x1 = int(round(vals[0] * img_w))
        y1 = int(round(vals[1] * img_h))
        x2 = int(round(vals[2] * img_w))
        y2 = int(round(vals[3] * img_h))
    else:
        x1, y1, x2, y2 = (int(round(v)) for v in vals)

    x1 = max(0, min(img_w - 1, x1))
    y1 = max(0, min(img_h - 1, y1))
    x2 = max(0, min(img_w, x2))
    y2 = max(0, min(img_h, y2))
    if x2 - x1 < 16 or y2 - y1 < 16:
        raise ValueError(
            f"crop box ({x1},{y1},{x2},{y2}) is too small or inverted for {img_w}x{img_h}"
        )
    return (x1, y1, x2, y2)


def _draw_pill(
    draw: Any,
    x: float,
    y: float,
    text: str,
    font: Any,
    *,
    fg=(255, 255, 255, 255),
    bg=(12, 16, 22, 195),
    border=None,
    pad_x: int = 4,
    pad_y: int = 2,
    bounds: tuple[int, int] | None = None,
) -> tuple[int, int, int, int]:
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    w = tw + pad_x * 2
    h = th + pad_y * 2
    px = int(round(x))
    py = int(round(y))
    if bounds is not None:
        bw, bh = bounds
        px = max(2, min(bw - w - 2, px))
        py = max(2, min(bh - h - 2, py))
    rect = (px, py, px + w, py + h)
    draw.rectangle(rect, fill=bg, outline=border, width=1 if border else 0)
    draw.text((px + pad_x - bbox[0], py + pad_y - bbox[1]), text, font=font, fill=fg)
    return rect


def _draw_labeled_grid(
    overlay: Any,
    *,
    origin_x: int,
    origin_y: int,
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
    grid_step: int,
    cropped: bool,
    native_w: int,
    native_h: int,
) -> None:
    draw = ImageDraw.Draw(overlay, "RGBA")
    sx = out_w / float(src_w)
    sy = out_h / float(src_h)
    font = _get_font(12)
    small_font = _get_font(10)

    line_color = (0, 235, 255, 135)
    major_color = (255, 220, 60, 165)

    first_x = ((origin_x + grid_step - 1) // grid_step) * grid_step
    if first_x == origin_x:
        first_x += grid_step
    xs = list(range(first_x, origin_x + src_w, grid_step))

    first_y = ((origin_y + grid_step - 1) // grid_step) * grid_step
    if first_y == origin_y:
        first_y += grid_step
    ys = list(range(first_y, origin_y + src_h, grid_step))

    for idx, nx in enumerate(xs):
        ox = int(round((nx - origin_x) * sx))
        if 0 < ox < out_w:
            col = major_color if (nx % (grid_step * 2) == 0) else line_color
            draw.line([(ox, 0), (ox, out_h)], fill=col, width=1)

    for idx, ny in enumerate(ys):
        oy = int(round((ny - origin_y) * sy))
        if 0 < oy < out_h:
            col = major_color if (ny % (grid_step * 2) == 0) else line_color
            draw.line([(0, oy), (out_w, oy)], fill=col, width=1)

    # Top edge X labels
    last_label_right = -100
    for nx in xs:
        ox = int(round((nx - origin_x) * sx))
        if ox < 38 or ox > out_w - 28:
            continue
        if ox - 18 < last_label_right + 4:
            continue
        rect = _draw_pill(
            draw,
            ox - 16,
            3,
            str(nx),
            font,
            fg=(255, 240, 120, 255) if (nx % (grid_step * 2) == 0) else (130, 245, 255, 255),
            bg=(10, 14, 20, 200),
            bounds=(out_w, out_h),
        )
        last_label_right = rect[2]

    # Left edge Y labels
    last_label_bottom = 22
    for ny in ys:
        oy = int(round((ny - origin_y) * sy))
        if oy < last_label_bottom + 4 or oy > out_h - 18:
            continue
        rect = _draw_pill(
            draw,
            3,
            oy - 8,
            str(ny),
            font,
            fg=(255, 240, 120, 255) if (ny % (grid_step * 2) == 0) else (130, 245, 255, 255),
            bg=(10, 14, 20, 200),
            bounds=(out_w, out_h),
        )
        last_label_bottom = rect[3]

    # Interior coordinate anchors at major intersections so AI never loses count mid-screen
    step_px_x = grid_step * sx
    step_px_y = grid_step * sy
    stride_x = 1 if step_px_x >= 180 else (2 if step_px_x >= 85 else 3)
    stride_y = 1 if step_px_y >= 160 else (2 if step_px_y >= 80 else 3)
    for ix, nx in enumerate(xs):
        if ix % stride_x != 0:
            continue
        ox = int(round((nx - origin_x) * sx))
        if ox < 70 or ox > out_w - 75:
            continue
        for iy, ny in enumerate(ys):
            if iy % stride_y != 0:
                continue
            oy = int(round((ny - origin_y) * sy))
            if oy < 40 or oy > out_h - 32:
                continue
            _draw_pill(
                draw,
                ox + 4,
                oy + 3,
                f"{nx},{ny}",
                small_font,
                fg=(220, 250, 255, 235),
                bg=(10, 14, 20, 150),
                pad_x=3,
                pad_y=1,
                bounds=(out_w, out_h),
            )

    if cropped:
        badge = f"crop [{origin_x},{origin_y}..{origin_x + src_w},{origin_y + src_h}] / {native_w}x{native_h}"
        bbox = draw.textbbox((0, 0), badge, font=small_font)
        tw = bbox[2] - bbox[0]
        _draw_pill(
            draw,
            out_w - tw - 14,
            out_h - 22,
            badge,
            small_font,
            fg=(255, 240, 140, 255),
            bg=(10, 14, 20, 210),
            border=(255, 220, 60, 200),
            bounds=(out_w, out_h),
        )


def _draw_markers(
    overlay: Any,
    markers: list[dict[str, Any]],
    *,
    origin_x: int,
    origin_y: int,
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
) -> None:
    draw = ImageDraw.Draw(overlay, "RGBA")
    sx = out_w / float(src_w)
    sy = out_h / float(src_h)
    font = _get_font(12)

    for m in markers:
        x = m.get("x")
        y = m.get("y")
        if x is None or y is None:
            continue
        x = float(x)
        y = float(y)
        ox = (x - origin_x) * sx
        oy = (y - origin_y) * sy
        label = str(m.get("label") or "target")

        x2 = m.get("x2")
        y2 = m.get("y2")
        if x2 is not None and y2 is not None:
            x2 = float(x2)
            y2 = float(y2)
            ox2 = (x2 - origin_x) * sx
            oy2 = (y2 - origin_y) * sy
            # Drag vector line
            draw.line([(ox, oy), (ox2, oy2)], fill=(255, 255, 255, 220), width=5)
            draw.line([(ox, oy), (ox2, oy2)], fill=(255, 45, 45, 240), width=3)
            # Start dot
            r0 = 6
            draw.ellipse([ox - r0 - 2, oy - r0 - 2, ox + r0 + 2, oy + r0 + 2], fill=(255, 255, 255, 230))
            draw.ellipse([ox - r0, oy - r0, ox + r0, oy + r0], fill=(255, 60, 60, 245))
            # End crosshair ring
            ox, oy = ox2, oy2
            coord_txt = f"{label} ({int(round(x))},{int(round(y))})->({int(round(x2))},{int(round(y2))})"
        else:
            coord_txt = f"{label} ({int(round(x))},{int(round(y))})"

        if not (-20 <= ox <= out_w + 20 and -20 <= oy <= out_h + 20):
            continue

        # Target ring + crosshair with white halo for contrast on any background
        r = 15
        arm = 24
        gap = 6
        draw.ellipse([ox - r, oy - r, ox + r, oy + r], outline=(255, 255, 255, 235), width=4)
        draw.ellipse([ox - r, oy - r, ox + r, oy + r], outline=(255, 35, 35, 255), width=2)
        for seg in (
            [(ox - arm, oy), (ox - gap, oy)],
            [(ox + gap, oy), (ox + arm, oy)],
            [(ox, oy - arm), (ox, oy - gap)],
            [(ox, oy + gap), (ox, oy + arm)],
        ):
            draw.line(seg, fill=(255, 255, 255, 230), width=3)
            draw.line(seg, fill=(255, 35, 35, 255), width=2)
        draw.ellipse([ox - 3, oy - 3, ox + 3, oy + 3], fill=(255, 35, 35, 255))

        # Place pill nearby without going off-screen
        lx = ox + 18 if ox < out_w - 190 else ox - 180
        ly = oy - 24 if oy > 32 else oy + 18
        _draw_pill(
            draw,
            lx,
            ly,
            coord_txt,
            font,
            fg=(255, 255, 255, 255),
            bg=(175, 20, 20, 225),
            border=(255, 255, 255, 220),
            bounds=(out_w, out_h),
        )


def _render_ffmpeg_fallback(
    raw_jpg: bytes,
    *,
    grid: bool = False,
    grid_step: int = 200,
    crop: tuple[int, int, int, int] | None = None,
    max_width: int = 1280,
) -> bytes:
    vf_parts = []
    if crop is not None:
        x1, y1, x2, y2 = crop
        vf_parts.append(f"crop={x2 - x1}:{y2 - y1}:{x1}:{y1}")
    if grid:
        step = max(50, int(grid_step))
        vf_parts.append(f"drawgrid=w={step}:h={step}:t=1:c=cyan@0.55")
    if max_width and int(max_width) > 0:
        mw = max(320, min(2560, int(max_width)))
        vf_parts.append(f"scale='min({mw},iw)':-2")
    if not vf_parts:
        return raw_jpg

    with tempfile.TemporaryDirectory(prefix="ipkvm-vis-") as td:
        src = pathlib.Path(td) / "in.jpg"
        dst = pathlib.Path(td) / "out.jpg"
        src.write_bytes(raw_jpg)
        res = subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(src),
                "-vf",
                ",".join(vf_parts),
                "-q:v",
                "4",
                str(dst),
            ],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if res.returncode != 0 or not dst.is_file():
            raise RuntimeError(f"ffmpeg image transform failed: {res.stderr.strip()}")
        return dst.read_bytes()


def render_snapshot(
    raw_jpg: bytes,
    *,
    grid: bool = False,
    grid_step: int = 200,
    crop: str | list[float] | tuple[float, ...] | None = None,
    markers: list[dict[str, Any]] | None = None,
    max_width: int = 1280,
    jpeg_quality: int = 84,
) -> tuple[bytes, dict[str, Any]]:
    """Transform a raw native JPEG with optional crop, labeled grid, target markers, and resize."""
    if not HAS_PIL:
        # Basic fallback without Pillow: probe JPEG SOF dimensions instead of assuming fixed resolution
        native_w, native_h = _probe_jpeg_size(raw_jpg)
        parsed_crop = None
        if crop:
            parsed_crop = parse_crop(crop, native_w, native_h)
        out = _render_ffmpeg_fallback(
            raw_jpg, grid=grid, grid_step=grid_step, crop=parsed_crop, max_width=max_width
        )
        return out, {
            "crop": list(parsed_crop) if parsed_crop else None,
            "grid": bool(grid),
            "grid_step": int(grid_step) if grid else 0,
            "markers": markers or [],
            "renderer": "ffmpeg-fallback",
        }

    with Image.open(io.BytesIO(raw_jpg)) as im:
        im = im.convert("RGB")
        native_w, native_h = im.size
        crop_box = parse_crop(crop, native_w, native_h)
        if crop_box is not None:
            origin_x, origin_y, x2, y2 = crop_box
            work = im.crop(crop_box)
        else:
            origin_x, origin_y = 0, 0
            work = im.copy()

    src_w, src_h = work.size
    out_w, out_h = src_w, src_h
    if max_width and int(max_width) > 0:
        mw = max(320, min(2560, int(max_width)))
        if src_w > mw:
            out_w = mw
            out_h = max(2, int(round(src_h * mw / float(src_w))))
            work = work.resize((out_w, out_h), Image.Resampling.LANCZOS)

    eff_step = int(grid_step) if grid_step else 0
    if grid:
        if eff_step <= 0:
            eff_step = 50 if src_w <= 480 else (100 if src_w <= 1000 else 200)
        else:
            eff_step = max(25, min(1000, eff_step))

    need_overlay = bool(grid) or bool(markers)
    if need_overlay:
        base = work.convert("RGBA")
        overlay = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
        if grid:
            _draw_labeled_grid(
                overlay,
                origin_x=origin_x,
                origin_y=origin_y,
                src_w=src_w,
                src_h=src_h,
                out_w=out_w,
                out_h=out_h,
                grid_step=eff_step,
                cropped=crop_box is not None,
                native_w=native_w,
                native_h=native_h,
            )
        if markers:
            _draw_markers(
                overlay,
                markers,
                origin_x=origin_x,
                origin_y=origin_y,
                src_w=src_w,
                src_h=src_h,
                out_w=out_w,
                out_h=out_h,
            )
        work = Image.alpha_composite(base, overlay).convert("RGB")

    buf = io.BytesIO()
    q = max(50, min(95, int(jpeg_quality)))
    work.save(buf, format="JPEG", quality=q, optimize=True)
    out_bytes = buf.getvalue()

    info: dict[str, Any] = {
        "native_width": native_w,
        "native_height": native_h,
        "output_width": out_w,
        "output_height": out_h,
        "grid": bool(grid),
        "grid_step": eff_step if grid else 0,
        "renderer": "pillow",
    }
    if crop_box is not None:
        info["crop"] = list(crop_box)
    if markers:
        info["markers"] = markers
    return out_bytes, info


def _get_rapid_ocr():
    global _RAPID_ENGINE, _RAPID_FAILED
    if _RAPID_ENGINE is not None:
        return _RAPID_ENGINE
    if _RAPID_FAILED:
        return None
    with _OCR_LOCK:
        if _RAPID_ENGINE is not None:
            return _RAPID_ENGINE
        if _RAPID_FAILED:
            return None
        # Silence C++ onnxruntime GPU discovery warning on headless ARM boards during init
        saved_stderr_fd = None
        devnull_fd = None
        try:
            saved_stderr_fd = os.dup(2)
            devnull_fd = os.open(os.devnull, os.O_WRONLY)
            os.dup2(devnull_fd, 2)
        except Exception:
            saved_stderr_fd = None
        try:
            import onnxruntime as ort

            ort.set_default_logger_severity(3)
            from rapidocr_onnxruntime import RapidOCR

            _RAPID_ENGINE = RapidOCR(intra_op_num_threads=6, inter_op_num_threads=1)
        except Exception:
            _RAPID_FAILED = True
            _RAPID_ENGINE = None
        finally:
            if saved_stderr_fd is not None:
                try:
                    os.dup2(saved_stderr_fd, 2)
                finally:
                    os.close(saved_stderr_fd)
            if devnull_fd is not None:
                os.close(devnull_fd)
    return _RAPID_ENGINE


def _run_rapid_ocr(img_bytes: bytes, origin_x: int, origin_y: int, min_conf: float) -> list[dict[str, Any]]:
    engine = _get_rapid_ocr()
    if engine is None:
        raise RuntimeError("RapidOCR unavailable")
    import numpy as np

    if HAS_PIL:
        with Image.open(io.BytesIO(img_bytes)) as im:
            arr = np.array(im.convert("RGB"))[:, :, ::-1]  # BGR for cv2/RapidOCR
    else:
        import cv2

        buf = np.frombuffer(img_bytes, dtype=np.uint8)
        arr = cv2.imdecode(buf, cv2.IMREAD_COLOR)

    with _OCR_LOCK:
        res, _ = engine(arr, use_det=True, use_cls=False, use_rec=True)

    items: list[dict[str, Any]] = []
    for box, text, score in res or []:
        txt = str(text or "").strip()
        conf = float(score or 0.0)
        if not txt or conf < min_conf:
            continue
        xs = [float(p[0]) for p in box]
        ys = [float(p[1]) for p in box]
        x1 = int(round(min(xs))) + origin_x
        y1 = int(round(min(ys))) + origin_y
        x2 = int(round(max(xs))) + origin_x
        y2 = int(round(max(ys))) + origin_y
        items.append(
            {
                "text": txt,
                "x": int(round((x1 + x2) / 2.0)),
                "y": int(round((y1 + y2) / 2.0)),
                "box": [x1, y1, x2, y2],
                "conf": round(conf, 3),
            }
        )
    return items


def _run_tesseract_ocr(
    img_bytes: bytes,
    origin_x: int,
    origin_y: int,
    min_conf: float,
    lang: str = "chi_sim+eng",
) -> list[dict[str, Any]]:
    with tempfile.TemporaryDirectory(prefix="ipkvm-tess-") as td:
        src = pathlib.Path(td) / "ocr.jpg"
        src.write_bytes(img_bytes)
        res = subprocess.run(
            ["tesseract", str(src), "stdout", "-l", lang, "--psm", "11", "tsv"],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if res.returncode != 0:
            raise RuntimeError(f"tesseract failed: {res.stderr.strip()}")

    lines: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for idx, row in enumerate(res.stdout.splitlines()):
        if idx == 0:
            continue
        cols = row.split("\t")
        if len(cols) < 12:
            continue
        txt = cols[11].strip()
        if not txt:
            continue
        try:
            conf = float(cols[10]) / 100.0
            left, top, width, height = int(cols[6]), int(cols[7]), int(cols[8]), int(cols[9])
        except ValueError:
            continue
        if conf < min_conf or width <= 0 or height <= 0:
            continue
        key = (cols[2], cols[3], cols[4])
        lines.setdefault(key, []).append(
            {
                "text": txt,
                "x1": left + origin_x,
                "y1": top + origin_y,
                "x2": left + width + origin_x,
                "y2": top + height + origin_y,
                "conf": conf,
            }
        )

    items: list[dict[str, Any]] = []
    for words in lines.values():
        words.sort(key=lambda w: w["x1"])
        joined = ""
        for w in words:
            t = w["text"]
            if joined and joined[-1].isascii() and t[0].isascii():
                joined += " " + t
            else:
                joined += t
        x1 = min(w["x1"] for w in words)
        y1 = min(w["y1"] for w in words)
        x2 = max(w["x2"] for w in words)
        y2 = max(w["y2"] for w in words)
        avg_conf = sum(w["conf"] for w in words) / len(words)
        items.append(
            {
                "text": joined,
                "x": int(round((x1 + x2) / 2.0)),
                "y": int(round((y1 + y2) / 2.0)),
                "box": [x1, y1, x2, y2],
                "conf": round(avg_conf, 3),
            }
        )
    return items


def _norm_text(s: str) -> str:
    return re.sub(r"\s+", "", s).lower()


def _match_rank(query: str, text: str) -> int | None:
    q = query.strip().lower()
    t = text.strip().lower()
    if not q:
        return 0
    if t == q:
        return 0
    qn = _norm_text(q)
    tn = _norm_text(t)
    if tn == qn:
        return 1
    if t.startswith(q) or tn.startswith(qn):
        return 2
    if q in t:
        return 3
    if qn and qn in tn:
        return 4
    return None


def run_ocr(
    raw_jpg: bytes,
    *,
    query: str = "",
    crop: str | list[float] | tuple[float, ...] | None = None,
    min_conf: float = 0.5,
    limit: int = 120,
    engine: str = "auto",
) -> dict[str, Any]:
    """Run local OCR on a snapshot (or cropped region) and return native-pixel text locations."""
    t0 = time.monotonic()
    native_w, native_h = 0, 0
    crop_box = None
    ocr_bytes = raw_jpg
    origin_x, origin_y = 0, 0

    if HAS_PIL:
        with Image.open(io.BytesIO(raw_jpg)) as im:
            native_w, native_h = im.size
            crop_box = parse_crop(crop, native_w, native_h)
            if crop_box is not None:
                origin_x, origin_y = crop_box[0], crop_box[1]
                buf = io.BytesIO()
                im.convert("RGB").crop(crop_box).save(buf, format="JPEG", quality=95)
                ocr_bytes = buf.getvalue()
    elif crop:
        native_w, native_h = _probe_jpeg_size(raw_jpg)
        crop_box = parse_crop(crop, native_w, native_h)
        if crop_box is not None:
            origin_x, origin_y = crop_box[0], crop_box[1]
            ocr_bytes = _render_ffmpeg_fallback(raw_jpg, crop=crop_box, max_width=0)

    min_conf = max(0.0, min(1.0, float(min_conf)))
    eng = str(engine or "auto").strip().lower()
    used_engine = ""

    if eng in ("auto", "rapidocr"):
        try:
            items = _run_rapid_ocr(ocr_bytes, origin_x, origin_y, min_conf)
            used_engine = "rapidocr"
        except Exception:
            if eng == "rapidocr":
                raise
            items = _run_tesseract_ocr(ocr_bytes, origin_x, origin_y, min_conf)
            used_engine = "tesseract"
    elif eng == "tesseract":
        items = _run_tesseract_ocr(ocr_bytes, origin_x, origin_y, min_conf)
        used_engine = "tesseract"
    else:
        raise ValueError(f"Unsupported OCR engine: {engine!r} (use auto|rapidocr|tesseract)")

    # Sort reading order: top-to-bottom (row quantized to 16px), left-to-right
    items.sort(key=lambda it: (it["y"] // 16, it["x"]))
    total_detected = len(items)

    q = str(query or "").strip()
    if q:
        ranked: list[tuple[int, float, int, dict[str, Any]]] = []
        for idx, it in enumerate(items):
            r = _match_rank(q, it["text"])
            if r is not None:
                ranked.append((r, -it["conf"], idx, it))
        ranked.sort(key=lambda x: (x[0], x[1], x[2]))
        items = [x[3] for x in ranked]

    if limit and limit > 0:
        items = items[: int(limit)]

    for i, it in enumerate(items):
        it["index"] = i

    elapsed_ms = int(round((time.monotonic() - t0) * 1000))
    out: dict[str, Any] = {
        "ok": True,
        "engine": used_engine,
        "elapsed_ms": elapsed_ms,
        "native_width": native_w,
        "native_height": native_h,
        "query": q,
        "total_detected": total_detected,
        "count": len(items),
        "items": items,
    }
    if crop_box is not None:
        out["crop"] = list(crop_box)
    return out


def render_ocr_annotated(
    raw_jpg: bytes,
    items: list[dict[str, Any]],
    *,
    crop: str | list[float] | tuple[float, ...] | None = None,
    max_width: int = 1280,
    jpeg_quality: int = 84,
) -> tuple[bytes, dict[str, Any]]:
    """Overlay numbered green bounding boxes + center dots for OCR items."""
    if not HAS_PIL:
        return render_snapshot(raw_jpg, crop=crop, max_width=max_width, jpeg_quality=jpeg_quality)

    with Image.open(io.BytesIO(raw_jpg)) as im:
        im = im.convert("RGB")
        native_w, native_h = im.size
        crop_box = parse_crop(crop, native_w, native_h)
        if crop_box is not None:
            origin_x, origin_y = crop_box[0], crop_box[1]
            work = im.crop(crop_box)
        else:
            origin_x, origin_y = 0, 0
            work = im.copy()

    src_w, src_h = work.size
    out_w, out_h = src_w, src_h
    if max_width and int(max_width) > 0:
        mw = max(320, min(2560, int(max_width)))
        if src_w > mw:
            out_w = mw
            out_h = max(2, int(round(src_h * mw / float(src_w))))
            work = work.resize((out_w, out_h), Image.Resampling.LANCZOS)

    sx = out_w / float(src_w)
    sy = out_h / float(src_h)
    base = work.convert("RGBA")
    overlay = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay, "RGBA")
    font = _get_font(11)

    for it in items:
        bx1, by1, bx2, by2 = it["box"]
        ox1 = (bx1 - origin_x) * sx
        oy1 = (by1 - origin_y) * sy
        ox2 = (bx2 - origin_x) * sx
        oy2 = (by2 - origin_y) * sy
        if ox2 < 0 or oy2 < 0 or ox1 > out_w or oy1 > out_h:
            continue
        draw.rectangle([ox1, oy1, ox2, oy2], outline=(40, 235, 110, 240), fill=(40, 235, 110, 35), width=2)
        cx = (it["x"] - origin_x) * sx
        cy = (it["y"] - origin_y) * sy
        draw.ellipse([cx - 3, cy - 3, cx + 3, cy + 3], fill=(255, 60, 60, 255))
        tag = f"#{it.get('index', 0)} ({it['x']},{it['y']})"
        _draw_pill(
            draw,
            ox1,
            max(2, oy1 - 16),
            tag,
            font,
            fg=(225, 255, 230, 255),
            bg=(10, 45, 22, 210),
            pad_x=3,
            pad_y=1,
            bounds=(out_w, out_h),
        )

    out_im = Image.alpha_composite(base, overlay).convert("RGB")
    buf = io.BytesIO()
    out_im.save(buf, format="JPEG", quality=max(50, min(95, int(jpeg_quality))), optimize=True)
    return buf.getvalue(), {
        "native_width": native_w,
        "native_height": native_h,
        "output_width": out_w,
        "output_height": out_h,
        "crop": list(crop_box) if crop_box else None,
        "annotated_items": len(items),
    }
