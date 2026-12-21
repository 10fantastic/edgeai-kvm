#!/usr/bin/env python3
"""MCP server & reusable tool handlers for EdgeAI-KVM.

Can be used in two ways:
1. Standalone stdio MCP server (for Claude Desktop / Cursor / Codex / local MCP clients):
   python3 ai/mcp_server.py
2. Imported into a host FastMCP server via `register_ipkvm_tools(mcp)` to expose
   ipkvm_status / ipkvm_snapshot / ipkvm_ocr / ipkvm_input over Streamable HTTP.
"""
from __future__ import annotations

import base64
import json
import pathlib
import sys
import time
from typing import Any

_THIS_DIR = str(pathlib.Path(__file__).resolve().parent)
if _THIS_DIR not in sys.path:
    sys.path.insert(0, _THIS_DIR)

from ipkvm_ai import (
    ASCII_MAP,
    BUTTONS,
    DEFAULT_ROOT,
    KEYS,
    IpkvmClient,
    build_rel_move_events,
    parse_combo,
    wrap_with_modifiers,
)
from mcp.types import ImageContent, TextContent, ToolAnnotations
from vision import render_ocr_annotated, render_snapshot, run_ocr


def _save_bytes(path_str: str, data: bytes) -> str:
    if not path_str:
        return ""
    target = pathlib.Path(path_str).expanduser()
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_bytes(data)
    tmp.replace(target)
    return str(target)


def _capture_image_content(
    client: IpkvmClient,
    *,
    wait_after_ms: int = 0,
    timeout: float = 5.0,
    grid: bool = False,
    grid_step: int = 200,
    crop: str = "",
    markers: list[dict[str, Any]] | None = None,
    max_width: int = 1280,
    save_path: str = "",
) -> tuple[dict[str, Any], ImageContent]:
    raw, frame_ms = client.raw_snapshot(wait_after_ms=wait_after_ms, timeout=timeout)
    out_bytes, rinfo = render_snapshot(
        raw,
        grid=bool(grid),
        grid_step=int(grid_step),
        crop=crop or None,
        markers=markers,
        max_width=int(max_width),
    )

    saved = ""
    if save_path:
        keep_rendered = bool(grid or crop or markers)
        saved = _save_bytes(save_path, out_bytes if keep_rendered else raw)

    w = int(rinfo.get("native_width") or 0)
    h = int(rinfo.get("native_height") or 0)
    if not w or not h:
        try:
            vid = client.status().get("video") or {}
            w, h = int(vid.get("width") or 0), int(vid.get("height") or 0)
        except Exception:
            pass

    meta: dict[str, Any] = {
        "ok": True,
        "native_width": w,
        "native_height": h,
        "output_width": int(rinfo.get("output_width") or w),
        "output_height": int(rinfo.get("output_height") or h),
        "frame_time_ms": frame_ms,
        "image_bytes": len(out_bytes),
        "grid": bool(grid),
        "grid_step": int(rinfo.get("grid_step") or (grid_step if grid else 0)),
        "coord_note": (
            f"Always pass native pixel coordinates (0..{w - 1}, 0..{h - 1}) to ipkvm_input"
            " even when cropped or downscaled"
            if w and h
            else "Use normalized 0..1 coordinates with norm=true"
        ),
    }
    if rinfo.get("crop"):
        meta["crop"] = rinfo["crop"]
    if markers:
        meta["markers"] = markers
    if saved:
        meta["saved_path"] = saved

    img = ImageContent(
        type="image",
        data=base64.b64encode(out_bytes).decode("ascii"),
        mimeType="image/jpeg",
    )
    return meta, img


def ipkvm_status_sync(root: str = str(DEFAULT_ROOT)) -> dict[str, Any]:
    client = IpkvmClient(pathlib.Path(root))
    return client.status()


def ipkvm_snapshot_sync(
    grid: bool = False,
    grid_step: int = 200,
    crop: str = "",
    max_width: int = 1280,
    save_path: str = "",
    root: str = str(DEFAULT_ROOT),
) -> list[TextContent | ImageContent]:
    client = IpkvmClient(pathlib.Path(root))
    meta, img = _capture_image_content(
        client,
        grid=grid,
        grid_step=grid_step,
        crop=crop,
        max_width=max_width,
        save_path=save_path,
    )
    return [TextContent(type="text", text=json.dumps(meta, ensure_ascii=False)), img]


def ipkvm_ocr_sync(
    query: str = "",
    crop: str = "",
    min_conf: float = 0.5,
    limit: int = 120,
    annotate: bool = False,
    max_width: int = 1280,
    save_path: str = "",
    engine: str = "auto",
    root: str = str(DEFAULT_ROOT),
) -> list[TextContent | ImageContent]:
    client = IpkvmClient(pathlib.Path(root))
    res, raw = client.ocr(
        query=query,
        crop=crop or None,
        min_conf=min_conf,
        limit=limit,
        engine=engine,
    )
    items: list[TextContent | ImageContent] = []
    if annotate:
        ann_bytes, ann_meta = render_ocr_annotated(
            raw,
            res.get("items") or [],
            crop=crop or None,
            max_width=max_width,
        )
        res["annotated_meta"] = ann_meta
        if save_path:
            res["saved_path"] = _save_bytes(save_path, ann_bytes)
        items.append(TextContent(type="text", text=json.dumps(res, ensure_ascii=False)))
        items.append(
            ImageContent(
                type="image",
                data=base64.b64encode(ann_bytes).decode("ascii"),
                mimeType="image/jpeg",
            )
        )
    else:
        items.append(TextContent(type="text", text=json.dumps(res, ensure_ascii=False)))
    return items


def ipkvm_input_sync(
    action: str,
    x: float | None = None,
    y: float | None = None,
    x2: float | None = None,
    y2: float | None = None,
    dx: int = 0,
    dy: int = 0,
    button: str = "left",
    double: bool = False,
    modifiers: str = "",
    delta: int = 0,
    combo: str = "",
    text: str = "",
    enter: bool = False,
    query: str = "",
    match_index: int = 0,
    offset_x: int = 0,
    offset_y: int = 0,
    ocr_crop: str = "",
    min_conf: float = 0.5,
    delay_ms: int = 25,
    hold_ms: int = 40,
    repeat: int = 1,
    steps: int = 10,
    norm: bool = False,
    wait_frame: bool = False,
    settle_ms: int = 700,
    grid: bool = False,
    grid_step: int = 200,
    crop: str = "",
    mark_target: bool = True,
    max_width: int = 1280,
    save_path: str = "",
    root: str = str(DEFAULT_ROOT),
) -> list[TextContent | ImageContent]:
    act = str(action).strip().lower().replace("-", "_")
    client = IpkvmClient(pathlib.Path(root))
    markers: list[dict[str, Any]] | None = None

    def require_xy():
        if x is None or y is None:
            raise ValueError(f"action='{act}' requires x and y coordinates")
        w, h = client.resolution()
        ax, ay = client.to_abs(x, y, w, h, norm)
        nx, ny = client.to_native_xy(x, y, w, h, norm)
        return ax, ay, nx, ny

    if act == "move":
        ax, ay, nx, ny = require_xy()
        out = client.send_hid(
            [{"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25}]
        )
        out.update({"action": act, "x": nx, "y": ny, "abs": [ax, ay]})
        markers = [{"x": nx, "y": ny, "label": "move"}]
    elif act in ("click", "rclick"):
        ax, ay, nx, ny = require_xy()
        btn_name = "right" if act == "rclick" else button
        if btn_name not in BUTTONS:
            raise ValueError(f"Invalid button: {btn_name!r}")
        btn = BUTTONS[btn_name]
        hold = max(10, min(500, int(hold_ms)))
        if double:
            events = [
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 20},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": 30},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 60},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": 30},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25},
            ]
        else:
            events = [
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": hold},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25},
            ]
        events = wrap_with_modifiers(events, modifiers)
        out = client.send_hid(events)
        out.update({"action": act, "x": nx, "y": ny, "abs": [ax, ay], "modifiers": modifiers})
        markers = [{"x": nx, "y": ny, "label": f"{modifiers}+{act}" if modifiers else act}]
    elif act == "dblclick":
        ax, ay, nx, ny = require_xy()
        if button not in BUTTONS:
            raise ValueError(f"Invalid button: {button!r}")
        btn = BUTTONS[button]
        events = wrap_with_modifiers(
            [
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 20},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": 30},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 60},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": 30},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25},
            ],
            modifiers,
        )
        out = client.send_hid(events)
        out.update({"action": act, "x": nx, "y": ny, "abs": [ax, ay], "modifiers": modifiers})
        markers = [{"x": nx, "y": ny, "label": f"{modifiers}+dblclick" if modifiers else "dblclick"}]
    elif act == "drag":
        if x is None or y is None or x2 is None or y2 is None:
            raise ValueError("action='drag' requires x, y, x2, y2")
        if button not in BUTTONS:
            raise ValueError(f"Invalid button: {button!r}")
        w, h = client.resolution()
        ax1, ay1 = client.to_abs(x, y, w, h, norm)
        ax2, ay2 = client.to_abs(x2, y2, w, h, norm)
        nx1, ny1 = client.to_native_xy(x, y, w, h, norm)
        nx2, ny2 = client.to_native_xy(x2, y2, w, h, norm)
        btn = BUTTONS[button]
        nsteps = max(2, min(60, int(steps)))
        events = [
            {"type": "absolute", "buttons": 0, "x": ax1, "y": ay1, "wheel": 0, "delay_ms": 25},
            {"type": "absolute", "buttons": btn, "x": ax1, "y": ay1, "wheel": 0, "delay_ms": 40},
        ]
        for i in range(1, nsteps + 1):
            tx = int(round(ax1 + (ax2 - ax1) * i / nsteps))
            ty = int(round(ay1 + (ay2 - ay1) * i / nsteps))
            events.append(
                {"type": "absolute", "buttons": btn, "x": tx, "y": ty, "wheel": 0, "delay_ms": 20}
            )
        events.append(
            {"type": "absolute", "buttons": 0, "x": ax2, "y": ay2, "wheel": 0, "delay_ms": 25}
        )
        events = wrap_with_modifiers(events, modifiers)
        out = client.send_hid(events)
        out.update({"action": act, "from": [nx1, ny1], "to": [nx2, ny2], "modifiers": modifiers})
        markers = [{"x": nx1, "y": ny1, "x2": nx2, "y2": ny2, "label": "drag"}]
    elif act == "scroll":
        ax, ay, nx, ny = require_xy()
        rem = int(delta)
        if rem == 0:
            raise ValueError("action='scroll' requires non-zero delta (>0 up, <0 down)")
        events = [{"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 20}]
        while rem != 0:
            step = max(-120, min(120, rem))
            events.append(
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": step, "delay_ms": 30}
            )
            rem -= step
        events = wrap_with_modifiers(events, modifiers)
        out = client.send_hid(events)
        out.update({"action": act, "x": nx, "y": ny, "delta": delta, "modifiers": modifiers})
        markers = [{"x": nx, "y": ny, "label": f"scroll {delta:+d}"}]
    elif act == "click_text":
        q = str(query or text or "").strip()
        if not q:
            raise ValueError("action='click_text' requires query (text to locate via OCR)")
        if button not in BUTTONS:
            raise ValueError(f"Invalid button: {button!r}")
        ocr_res, _ = client.ocr(
            query=q,
            crop=ocr_crop or None,
            min_conf=min_conf,
        )
        matches = ocr_res.get("items") or []
        if not matches:
            raise RuntimeError(
                f"OCR found no match for {q!r} (detected {ocr_res.get('total_detected', 0)} items)"
            )
        idx = max(0, int(match_index))
        if idx >= len(matches):
            raise RuntimeError(
                f"match_index={idx} out of range (only {len(matches)} matches for {q!r})"
            )
        hit = matches[idx]
        w, h = client.resolution()
        tx = max(0, min(w - 1, int(hit["x"]) + int(offset_x)))
        ty = max(0, min(h - 1, int(hit["y"]) + int(offset_y)))
        ax, ay = client.to_abs(tx, ty, w, h, False)
        btn = BUTTONS[button]
        hold = max(10, min(500, int(hold_ms)))
        if double:
            events = [
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 20},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": 30},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 60},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": 30},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25},
            ]
        else:
            events = [
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25},
                {"type": "absolute", "buttons": btn, "x": ax, "y": ay, "wheel": 0, "delay_ms": hold},
                {"type": "absolute", "buttons": 0, "x": ax, "y": ay, "wheel": 0, "delay_ms": 25},
            ]
        events = wrap_with_modifiers(events, modifiers)
        out = client.send_hid(events)
        out.update(
            {
                "action": act,
                "matched": hit,
                "match_count": len(matches),
                "ocr_engine": ocr_res.get("engine"),
                "ocr_elapsed_ms": ocr_res.get("elapsed_ms"),
                "x": tx,
                "y": ty,
                "abs": [ax, ay],
                "double": bool(double),
                "modifiers": modifiers,
            }
        )
        label = f'dblclick "{hit["text"]}"' if double else f'click "{hit["text"]}"'
        markers = [{"x": tx, "y": ty, "label": label}]
    elif act == "rel_move":
        events = build_rel_move_events(int(dx), int(dy), step_delay_ms=max(10, min(200, int(delay_ms))))
        if not events:
            raise ValueError("action='rel_move' requires non-zero dx or dy")
        out = client.send_hid(events)
        out.update({"action": act, "dx": int(dx), "dy": int(dy), "packets": len(events)})
    elif act == "rel_click":
        if button not in BUTTONS:
            raise ValueError(f"Invalid button: {button!r}")
        btn = BUTTONS[button]
        hold = max(10, min(500, int(hold_ms)))
        events = build_rel_move_events(int(dx), int(dy))
        if double:
            events.extend(
                [
                    {"type": "mouse", "buttons": btn, "dx": 0, "dy": 0, "wheel": 0, "delay_ms": 30},
                    {"type": "mouse", "buttons": 0, "dx": 0, "dy": 0, "wheel": 0, "delay_ms": 60},
                    {"type": "mouse", "buttons": btn, "dx": 0, "dy": 0, "wheel": 0, "delay_ms": 30},
                    {"type": "mouse", "buttons": 0, "dx": 0, "dy": 0, "wheel": 0, "delay_ms": 25},
                ]
            )
        else:
            events.extend(
                [
                    {"type": "mouse", "buttons": btn, "dx": 0, "dy": 0, "wheel": 0, "delay_ms": hold},
                    {"type": "mouse", "buttons": 0, "dx": 0, "dy": 0, "wheel": 0, "delay_ms": 25},
                ]
            )
        events = wrap_with_modifiers(events, modifiers)
        out = client.send_hid(events)
        out.update(
            {
                "action": act,
                "dx": int(dx),
                "dy": int(dy),
                "button": button,
                "double": bool(double),
                "modifiers": modifiers,
            }
        )
    elif act == "key":
        if not combo:
            raise ValueError("action='key' requires combo (e.g. 'enter', 'ctrl+alt+t', 'win+r')")
        mods, keys = parse_combo(combo)
        hold = max(10, min(500, int(hold_ms)))
        events = []
        for _ in range(max(1, min(20, int(repeat)))):
            events.append({"type": "key", "mods": mods, "keys": keys, "delay_ms": hold})
            events.append({"type": "key", "mods": 0, "keys": [], "delay_ms": 30})
        out = client.send_hid(events)
        out.update({"action": act, "combo": combo})
    elif act == "type":
        if not text:
            raise ValueError("action='type' requires non-empty ASCII text")
        d = max(10, min(200, int(delay_ms)))
        events = []
        for ch in text:
            if ch not in ASCII_MAP:
                raise ValueError(f"Unsupported non-ASCII char {ch!r}; use action='paste' or action='clipboard' for UTF-8/CJK text")
            mods, usage = ASCII_MAP[ch]
            events.append({"type": "key", "mods": mods, "keys": [usage], "delay_ms": d})
            events.append({"type": "key", "mods": 0, "keys": [], "delay_ms": d})
        if enter:
            events.append({"type": "key", "mods": 0, "keys": [KEYS["enter"]], "delay_ms": 40})
            events.append({"type": "key", "mods": 0, "keys": [], "delay_ms": 30})
        out = client.send_hid(events)
        out.update({"action": act, "chars": len(text), "enter": bool(enter)})
    elif act == "clipboard":
        if not text:
            raise ValueError("action='clipboard' requires non-empty UTF-8 text")
        out = client.clipboard(text, paste=False, enter=False)
        out.update({"action": act})
    elif act in ("read_clipboard", "clipboard_get"):
        out = client.read_clipboard()
        out.update({"action": "read_clipboard"})
    elif act == "paste":
        paste_combo = (combo or "ctrl+v").strip()
        if text:
            out = client.clipboard(text, paste=True, enter=bool(enter), paste_combo=paste_combo)
        else:
            mods, keys = parse_combo(paste_combo)
            events = [
                {"type": "key", "mods": mods, "keys": keys, "delay_ms": 40},
                {"type": "key", "mods": 0, "keys": [], "delay_ms": 30},
            ]
            if enter:
                events.append({"type": "key", "mods": 0, "keys": [KEYS["enter"]], "delay_ms": 40})
                events.append({"type": "key", "mods": 0, "keys": [], "delay_ms": 30})
            out = client.send_hid(events)
            out.update({"pasted": True, "paste_combo": paste_combo, "enter": bool(enter)})
        out.update({"action": act})
    elif act == "release":
        out = client.send_hid([{"type": "release", "delay_ms": 20}])
        out.update({"action": act})
    else:
        raise ValueError(
            "Unsupported action. Use one of: move, click, rclick, dblclick, drag, scroll, "
            "click_text, rel_move, rel_click, key, type, clipboard, read_clipboard, paste, release"
        )

    items: list[TextContent | ImageContent] = []
    if wait_frame:
        completed = int(out.get("completed_at_ms") or int(time.time() * 1000))
        settle = max(0, min(5000, int(settle_ms)))
        if settle > 0:
            time.sleep(settle / 1000.0)
        snap_meta, img = _capture_image_content(
            client,
            wait_after_ms=completed + settle,
            timeout=5.0,
            grid=grid,
            grid_step=grid_step,
            crop=crop,
            markers=markers if mark_target else None,
            max_width=max_width,
            save_path=save_path,
        )
        out["snapshot"] = snap_meta
        items.append(TextContent(type="text", text=json.dumps(out, ensure_ascii=False)))
        items.append(img)
    else:
        items.append(TextContent(type="text", text=json.dumps(out, ensure_ascii=False)))
    return items


def register_ipkvm_tools(mcp_instance: Any, annotations: ToolAnnotations | None = None) -> None:
    """Register the 4 compact IP-KVM tools onto a FastMCP instance."""
    import anyio

    kw = {"annotations": annotations} if annotations is not None else {}

    @mcp_instance.tool(**kw)
    async def ipkvm_status() -> dict:
        """Get EdgeAI-KVM status: USB HID readiness, HDMI video mode (resolution/fps), and web human lock state."""
        return await anyio.to_thread.run_sync(ipkvm_status_sync)

    @mcp_instance.tool(structured_output=False, **kw)
    async def ipkvm_snapshot(
        grid: bool = False,
        grid_step: int = 200,
        crop: str = "",
        max_width: int = 1280,
        save_path: str = "",
    ):
        """Capture target host screen via HDMI-IN and return metadata + JPEG directly. Supports labeled pixel ruler grid (grid=True, grid_step=0 for auto) and native-resolution crop zoom (crop='x1,y1,x2,y2' or normalized 0..1). Coordinates always map to native resolution."""
        return await anyio.to_thread.run_sync(
            lambda: ipkvm_snapshot_sync(
                grid=grid,
                grid_step=grid_step,
                crop=crop,
                max_width=max_width,
                save_path=save_path,
            )
        )

    @mcp_instance.tool(structured_output=False, **kw)
    async def ipkvm_ocr(
        query: str = "",
        crop: str = "",
        min_conf: float = 0.5,
        limit: int = 120,
        annotate: bool = False,
        max_width: int = 1280,
        save_path: str = "",
        engine: str = "auto",
    ):
        """Run local OCR (RapidOCR Chinese+English, tesseract fallback) on the target screen or a crop box, returning exact native (x, y) center coords and bounding boxes. Set annotate=True to also return a box-labeled screenshot."""
        return await anyio.to_thread.run_sync(
            lambda: ipkvm_ocr_sync(
                query=query,
                crop=crop,
                min_conf=min_conf,
                limit=limit,
                annotate=annotate,
                max_width=max_width,
                save_path=save_path,
                engine=engine,
            )
        )

    @mcp_instance.tool(structured_output=False, **kw)
    async def ipkvm_input(
        action: str,
        x: float | None = None,
        y: float | None = None,
        x2: float | None = None,
        y2: float | None = None,
        dx: int = 0,
        dy: int = 0,
        button: str = "left",
        double: bool = False,
        modifiers: str = "",
        delta: int = 0,
        combo: str = "",
        text: str = "",
        enter: bool = False,
        query: str = "",
        match_index: int = 0,
        offset_x: int = 0,
        offset_y: int = 0,
        ocr_crop: str = "",
        min_conf: float = 0.5,
        delay_ms: int = 25,
        hold_ms: int = 40,
        repeat: int = 1,
        steps: int = 10,
        norm: bool = False,
        wait_frame: bool = False,
        settle_ms: int = 700,
        grid: bool = False,
        grid_step: int = 200,
        crop: str = "",
        mark_target: bool = True,
        max_width: int = 1280,
        save_path: str = "",
    ):
        """Control target host mouse/keyboard via USB OTG HID. action: move|click|rclick|dblclick|drag|scroll|click_text|rel_move|rel_click|key|type|clipboard|read_clipboard|paste|release. Supports bidirectional UTF-8/CJK clipboard (action='clipboard'/'read_clipboard'/'paste', optional combo='ctrl+v', enter=True), modifier-key mouse ops (modifiers='ctrl+shift'), OCR click-by-text (action='click_text', query='...'), relative mouse (/dev/hidg1), and post-action wait_frame=True screenshots with red click target marker (mark_target=True) + optional crop/grid."""
        return await anyio.to_thread.run_sync(
            lambda: ipkvm_input_sync(
                action=action,
                x=x,
                y=y,
                x2=x2,
                y2=y2,
                dx=dx,
                dy=dy,
                button=button,
                double=double,
                modifiers=modifiers,
                delta=delta,
                combo=combo,
                text=text,
                enter=enter,
                query=query,
                match_index=match_index,
                offset_x=offset_x,
                offset_y=offset_y,
                ocr_crop=ocr_crop,
                min_conf=min_conf,
                delay_ms=delay_ms,
                hold_ms=hold_ms,
                repeat=repeat,
                steps=steps,
                norm=norm,
                wait_frame=wait_frame,
                settle_ms=settle_ms,
                grid=grid,
                grid_step=grid_step,
                crop=crop,
                mark_target=mark_target,
                max_width=max_width,
                save_path=save_path,
            )
        )


def main():
    from mcp.server.fastmcp import FastMCP

    server = FastMCP(
        "EdgeAI-KVM",
        instructions=(
            "Hardware IP-KVM controlling a target computer over HDMI-IN + USB OTG HID. "
            "Use ipkvm_snapshot (with optional grid/crop) or ipkvm_ocr to locate targets, "
            "and ipkvm_input (including click_text, modifiers, and rel_move/rel_click) for mouse/keyboard actions."
        ),
    )
    register_ipkvm_tools(server)
    server.run(transport="stdio")


if __name__ == "__main__":
    main()
