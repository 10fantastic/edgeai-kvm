#!/usr/bin/env python3
"""AI-friendly CLI & library for EdgeAI-KVM (hardware IP-KVM).

Features:
- Pixel-coordinate & normalized mouse ops auto-mapped to 0..32767 USB absolute HID
- Relative mouse ops (/dev/hidg1) for BIOS / fullscreen / non-absolute environments
- Modifier-key mouse combos (Ctrl/Shift/Alt/Win + click/drag/scroll)
- Labeled pixel coordinate grids, native-resolution crop/zoom, and post-click target markers
- Local OCR (RapidOCR PP-OCRv4 with tesseract fallback) for screen text discovery & click-by-text
- Human-readable key combos & ASCII text typing (auto-chunked to <=256 events / <=9s)
- Post-action fresh frame synchronization using completed_at_ms vs X-Frame-Time-Ms
"""
from __future__ import annotations

import argparse
import http.client
import json
import math
import os
import pathlib
import sys
import tempfile
import time
import urllib.parse
from typing import Any

_THIS_DIR = str(pathlib.Path(__file__).resolve().parent)
if _THIS_DIR not in sys.path:
    sys.path.insert(0, _THIS_DIR)

from vision import render_ocr_annotated, render_snapshot, run_ocr

DEFAULT_ROOT = pathlib.Path(
    os.environ.get('EDGEAI_KVM_ROOT') or pathlib.Path(__file__).resolve().parents[1]
)
DEFAULT_SNAP = pathlib.Path(tempfile.gettempdir()) / 'edgeai_kvm_snap.jpg'

# USB HID keyboard modifier bitmask
MODS = {
    'ctrl': 0x01, 'lctrl': 0x01, 'control': 0x01,
    'shift': 0x02, 'lshift': 0x02,
    'alt': 0x04, 'lalt': 0x04, 'option': 0x04,
    'win': 0x08, 'meta': 0x08, 'super': 0x08, 'gui': 0x08, 'cmd': 0x08, 'lwin': 0x08,
    'rctrl': 0x10,
    'rshift': 0x20,
    'ralt': 0x40,
    'rwin': 0x80,
}

# USB HID usage IDs (4..101 accepted by reports.cpp)
KEYS = {
    **{chr(ord('a') + i): 4 + i for i in range(26)},
    '1': 30, '2': 31, '3': 32, '4': 33, '5': 34,
    '6': 35, '7': 36, '8': 37, '9': 38, '0': 39,
    'enter': 40, 'return': 40, 'ret': 40,
    'esc': 41, 'escape': 41,
    'backspace': 42, 'bs': 42, 'bksp': 42,
    'tab': 43,
    'space': 44, 'spc': 44,
    'minus': 45, '-': 45,
    'equal': 46, '=': 46,
    'lbracket': 47, '[': 47,
    'rbracket': 48, ']': 48,
    'backslash': 49, '\\': 49,
    'semicolon': 51, ';': 51,
    'apostrophe': 52, 'quote': 52, "'": 52,
    'grave': 53, 'backtick': 53, '`': 53,
    'comma': 54, ',': 54,
    'period': 55, 'dot': 55, '.': 55,
    'slash': 56, '/': 56,
    'capslock': 57, 'caps': 57,
    **{f'f{i}': 57 + i for i in range(1, 13)},
    'printscreen': 70, 'prtsc': 70,
    'scrolllock': 71,
    'pause': 72,
    'insert': 73, 'ins': 73,
    'home': 74,
    'pageup': 75, 'pgup': 75,
    'delete': 76, 'del': 76,
    'end': 77,
    'pagedown': 78, 'pgdn': 78,
    'right': 79,
    'left': 80,
    'down': 81,
    'up': 82,
    'numlock': 83,
    'menu': 101, 'apps': 101,
}

# ASCII character -> (modifier_mask, hid_usage)
SHIFT = MODS['shift']
ASCII_MAP = {
    **{chr(ord('a') + i): (0, 4 + i) for i in range(26)},
    **{chr(ord('A') + i): (SHIFT, 4 + i) for i in range(26)},
    '1': (0, 30), '!': (SHIFT, 30),
    '2': (0, 31), '@': (SHIFT, 31),
    '3': (0, 32), '#': (SHIFT, 32),
    '4': (0, 33), '$': (SHIFT, 33),
    '5': (0, 34), '%': (SHIFT, 34),
    '6': (0, 35), '^': (SHIFT, 35),
    '7': (0, 36), '&': (SHIFT, 36),
    '8': (0, 37), '*': (SHIFT, 37),
    '9': (0, 38), '(': (SHIFT, 38),
    '0': (0, 39), ')': (SHIFT, 39),
    '\n': (0, 40), '\r': (0, 40),
    '\t': (0, 43),
    ' ': (0, 44),
    '-': (0, 45), '_': (SHIFT, 45),
    '=': (0, 46), '+': (SHIFT, 46),
    '[': (0, 47), '{': (SHIFT, 47),
    ']': (0, 48), '}': (SHIFT, 48),
    '\\': (0, 49), '|': (SHIFT, 49),
    ';': (0, 51), ':': (SHIFT, 51),
    "'": (0, 52), '"': (SHIFT, 52),
    '`': (0, 53), '~': (SHIFT, 53),
    ',': (0, 54), '<': (SHIFT, 54),
    '.': (0, 55), '>': (SHIFT, 55),
    '/': (0, 56), '?': (SHIFT, 56),
}

BUTTONS = {'none': 0, 'left': 1, 'right': 2, 'middle': 4}


def parse_modifiers(modifiers: str) -> int:
    """Parse modifier spec like 'ctrl', 'ctrl+shift', 'alt' into HID modifier bitmask."""
    raw = str(modifiers or '').strip()
    if not raw:
        return 0
    mask = 0
    for part in raw.replace(',', '+').split('+'):
        tok = part.strip().lower()
        if not tok:
            continue
        if tok not in MODS:
            raise ValueError(f'Unknown modifier key: {part!r} (expected ctrl/shift/alt/win)')
        mask |= MODS[tok]
    return mask


def wrap_with_modifiers(events: list[dict[str, Any]], modifiers: str) -> list[dict[str, Any]]:
    """Hold modifier keys across a sequence of mouse events, then release cleanly."""
    mask = parse_modifiers(modifiers)
    if not mask:
        return events
    return [
        {'type': 'key', 'mods': mask, 'keys': [], 'delay_ms': 25},
        *events,
        {'type': 'key', 'mods': 0, 'keys': [], 'delay_ms': 25},
    ]


def build_rel_move_events(
    dx: int,
    dy: int,
    *,
    buttons: int = 0,
    wheel: int = 0,
    step_delay_ms: int = 15,
) -> list[dict[str, Any]]:
    """Chunk an arbitrary relative mouse movement (dx, dy) into valid -127..127 HID packets."""
    dx = int(dx)
    dy = int(dy)
    d = max(10, min(200, int(step_delay_ms)))
    if dx == 0 and dy == 0 and wheel == 0:
        return []
    steps = max(1, int(math.ceil(max(abs(dx), abs(dy)) / 120.0)))
    events: list[dict[str, Any]] = []
    sent_x = 0
    sent_y = 0
    for i in range(1, steps + 1):
        tx = int(round(dx * i / steps))
        ty = int(round(dy * i / steps))
        sx = max(-127, min(127, tx - sent_x))
        sy = max(-127, min(127, ty - sent_y))
        sent_x += sx
        sent_y += sy
        events.append(
            {
                'type': 'mouse',
                'buttons': buttons,
                'dx': sx,
                'dy': sy,
                'wheel': wheel if i == steps else 0,
                'delay_ms': d,
            }
        )
    # Flush any residual rounding error
    while sent_x != dx or sent_y != dy:
        sx = max(-127, min(127, dx - sent_x))
        sy = max(-127, min(127, dy - sent_y))
        sent_x += sx
        sent_y += sy
        events.append(
            {'type': 'mouse', 'buttons': buttons, 'dx': sx, 'dy': sy, 'wheel': 0, 'delay_ms': d}
        )
    return events


class IpkvmClient:
    def __init__(
        self,
        root: pathlib.Path = DEFAULT_ROOT,
        password: str | None = None,
        base_url: str | None = None,
    ):
        remote_url = (base_url if base_url is not None else os.environ.get('EDGEAI_KVM_URL', '')).strip()
        self.scheme = 'http'
        self.base_path = ''
        self.webrtc_port: int | None = None
        self.media_api_port: int | None = None

        if remote_url:
            parsed = urllib.parse.urlsplit(remote_url)
            if parsed.scheme not in ('http', 'https') or not parsed.hostname:
                raise ValueError(f'Invalid EDGEAI_KVM_URL: {remote_url!r}')
            self.scheme = parsed.scheme
            self.host = parsed.hostname
            self.port = parsed.port or (443 if self.scheme == 'https' else 80)
            self.base_path = parsed.path.rstrip('/')
            default_port = 443 if self.scheme == 'https' else 80
            netloc = self.host if self.port == default_port else f'{self.host}:{self.port}'
            self.origin = f'{self.scheme}://{netloc}'
        else:
            cfg = json.loads((root / 'config/settings.json').read_text())
            self.host = cfg['host']
            self.port = int(cfg['control_port'])
            self.webrtc_port = int(cfg['webrtc_port'])
            self.media_api_port = int(cfg['media_api_port'])
            self.origin = f"http://{self.host}:{self.port}"

        if password is not None:
            self.password = password.strip()
        elif os.environ.get('EDGEAI_KVM_PASSWORD'):
            self.password = os.environ['EDGEAI_KVM_PASSWORD'].strip()
        elif not remote_url and (root / 'config/password.txt').exists():
            self.password = (root / 'config/password.txt').read_text().strip()
        else:
            self.password = ''

    def _req(self, method: str, path: str, body=None, timeout: float = 12.0):
        headers = {}
        if self.password:
            headers['Authorization'] = f'Bearer {self.password}'
        payload = None
        if body is not None:
            payload = json.dumps(body).encode('utf-8')
            headers['Content-Type'] = 'application/json'
            headers['Origin'] = self.origin
        full_path = f'{self.base_path}{path}'
        conn_cls = http.client.HTTPSConnection if self.scheme == 'https' else http.client.HTTPConnection
        conn = conn_cls(self.host, self.port, timeout=timeout)
        try:
            conn.request(method, full_path, body=payload, headers=headers)
            resp = conn.getresponse()
            data = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, hdrs, data
        finally:
            conn.close()

    def status(self):
        st, _, data = self._req('GET', '/api/status')
        if st != 200:
            raise RuntimeError(f'GET /api/status failed ({st}): {data.decode("utf-8", "replace")}')
        info = json.loads(data.decode('utf-8'))
        info['controlUrl'] = f"{self.origin}{self.base_path}/"
        if self.webrtc_port is not None:
            info['playerUrl'] = f"http://{self.host}:{self.webrtc_port}/desktop/"
        return info

    def resolution(self):
        st = self.status()
        vid = st.get('video') or {}
        w, h = int(vid.get('width') or 0), int(vid.get('height') or 0)
        if w <= 0 or h <= 0:
            raise RuntimeError('HDMI video mode not ready (cannot map pixel coordinates)')
        return w, h

    @staticmethod
    def to_abs(x: float, y: float, w: int, h: int, normalized: bool = False):
        if normalized:
            nx = max(0.0, min(1.0, float(x)))
            ny = max(0.0, min(1.0, float(y)))
            ax = int(round(nx * 32767))
            ay = int(round(ny * 32767))
        else:
            px = max(0.0, min(float(w - 1), float(x)))
            py = max(0.0, min(float(h - 1), float(y)))
            ax = int(round(px * 32767 / max(1, w - 1)))
            ay = int(round(py * 32767 / max(1, h - 1)))
        return max(0, min(32767, ax)), max(0, min(32767, ay))

    @staticmethod
    def to_native_xy(x: float, y: float, w: int, h: int, normalized: bool = False):
        if normalized:
            nx = max(0.0, min(1.0, float(x)))
            ny = max(0.0, min(1.0, float(y)))
            return int(round(nx * max(1, w - 1))), int(round(ny * max(1, h - 1)))
        return int(round(max(0.0, min(float(w - 1), float(x))))), int(round(max(0.0, min(float(h - 1), float(y)))))

    def send_hid(self, events):
        if not events:
            return {'ok': True, 'completed_at_ms': int(time.time() * 1000), 'batches': 0}
        # Chunk into batches adhering to server constraints: 1..256 events, <=9500ms total delay
        batches = []
        cur = []
        cur_ms = 0
        for ev in events:
            ev = dict(ev)
            d = int(ev.get('delay_ms', 30))
            d = max(10, min(1000, d))
            ev['delay_ms'] = d
            if cur and (len(cur) >= 240 or cur_ms + d > 9000):
                batches.append(cur)
                cur = []
                cur_ms = 0
            cur.append(ev)
            cur_ms += d
        if cur:
            batches.append(cur)

        last_resp = None
        for idx, batch in enumerate(batches):
            st, _, data = self._req('POST', '/api/hid', {'events': batch}, timeout=15.0)
            if st == 409:
                raise RuntimeError('IPKVM busy or human web controller holds lock (409)')
            if st != 200:
                raise RuntimeError(f'POST /api/hid failed ({st}) on batch {idx + 1}: {data.decode("utf-8", "replace")}')
            last_resp = json.loads(data.decode('utf-8'))
        last_resp['batches'] = len(batches)
        return last_resp

    def clipboard(
        self,
        text: str,
        paste: bool = False,
        enter: bool = False,
        paste_combo: str = 'ctrl+v',
        settle_before_paste_ms: int = 80,
    ) -> dict[str, Any]:
        if not text:
            raise ValueError('Clipboard text must be non-empty')
        encoded = text.encode('utf-8')
        if len(encoded) > 65536:
            raise ValueError(f'Clipboard text too large ({len(encoded)} bytes, max 65536)')
        st, _, data = self._req('POST', '/api/clipboard', {'text': text}, timeout=20.0)
        if st == 404:
            raise RuntimeError(
                'Clipboard sync hook not configured on server (set clipboard_hook in config/settings.json)'
            )
        if st != 200:
            raise RuntimeError(f'POST /api/clipboard failed ({st}): {data.decode("utf-8", "replace")}')
        out = json.loads(data.decode('utf-8'))
        out.update({
            'ok': bool(out.get('ok', True)),
            'chars': len(text),
            'bytes': int(out.get('bytes', len(encoded))),
            'pasted': False,
            'enter': False,
        })
        if paste:
            if settle_before_paste_ms > 0:
                time.sleep(min(1000, int(settle_before_paste_ms)) / 1000.0)
            combo = (paste_combo or 'ctrl+v').strip()
            mods, keys = parse_combo(combo)
            events = [
                {'type': 'key', 'mods': mods, 'keys': keys, 'delay_ms': 40},
                {'type': 'key', 'mods': 0, 'keys': [], 'delay_ms': 30},
            ]
            if enter:
                events.append({'type': 'key', 'mods': 0, 'keys': [KEYS['enter']], 'delay_ms': 40})
                events.append({'type': 'key', 'mods': 0, 'keys': [], 'delay_ms': 30})
            hid_out = self.send_hid(events)
            out.update({
                'pasted': True,
                'paste_combo': combo,
                'enter': bool(enter),
                'completed_at_ms': hid_out.get('completed_at_ms'),
                'batches': hid_out.get('batches', 1),
            })
        else:
            out['completed_at_ms'] = int(time.time() * 1000)
        return out

    def read_clipboard(self) -> dict[str, Any]:
        st, _, data = self._req('GET', '/api/clipboard', timeout=20.0)
        if st == 404:
            raise RuntimeError(
                'Clipboard sync hook not configured on server (set clipboard_hook in config/settings.json)'
            )
        if st != 200:
            raise RuntimeError(f'GET /api/clipboard failed ({st}): {data.decode("utf-8", "replace")}')
        out = json.loads(data.decode('utf-8'))
        text = str(out.get('text') or '')
        out.update({
            'ok': bool(out.get('ok', True)),
            'text': text,
            'chars': len(text),
            'bytes': int(out.get('bytes', len(text.encode('utf-8')))),
        })
        return out

    def raw_snapshot(self, wait_after_ms: int = 0, timeout: float = 5.0) -> tuple[bytes, int]:
        deadline = time.monotonic() + max(0.5, float(timeout))
        last_err = None
        frame_ms = 0
        raw = None
        while True:
            st, hdrs, data = self._req('GET', '/api/snapshot', timeout=5.0)
            if st == 200 and data[:2] == b'\xff\xd8':
                frame_ms = int(hdrs.get('x-frame-time-ms', '0') or 0)
                if not wait_after_ms or frame_ms >= wait_after_ms:
                    raw = data
                    break
            else:
                last_err = f'status={st} body={data[:80]!r}'
            if time.monotonic() >= deadline:
                if raw is None and st == 200 and data[:2] == b'\xff\xd8':
                    raw = data
                    break
                raise RuntimeError(f'Timed out waiting for snapshot ({last_err or f"frame_ms={frame_ms} < {wait_after_ms}"})')
            time.sleep(0.15)
        return raw, frame_ms

    def snapshot(
        self,
        out_path: pathlib.Path,
        wait_after_ms: int = 0,
        timeout: float = 5.0,
        grid: bool = False,
        grid_step: int = 200,
        crop: str | list[float] | None = None,
        markers: list[dict[str, Any]] | None = None,
        max_width: int = 0,
    ):
        raw, frame_ms = self.raw_snapshot(wait_after_ms=wait_after_ms, timeout=timeout)
        need_render = bool(grid or crop or markers or (max_width and int(max_width) > 0))
        render_info: dict[str, Any] = {}
        if need_render:
            out_bytes, render_info = render_snapshot(
                raw,
                grid=grid,
                grid_step=grid_step,
                crop=crop,
                markers=markers,
                max_width=max_width,
            )
        else:
            out_bytes = raw

        out_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = out_path.with_suffix(out_path.suffix + '.tmp')
        tmp.write_bytes(out_bytes)
        tmp.replace(out_path)

        w = int(render_info.get('native_width') or 0)
        h = int(render_info.get('native_height') or 0)
        if not w or not h:
            try:
                st_info = self.status()
                vid = st_info.get('video') or {}
                w, h = int(vid.get('width') or 0), int(vid.get('height') or 0)
            except Exception:
                pass
        meta: dict[str, Any] = {
            'ok': True,
            'path': str(out_path),
            'width': w,
            'height': h,
            'output_width': int(render_info.get('output_width') or w),
            'output_height': int(render_info.get('output_height') or h),
            'frame_time_ms': frame_ms,
            'bytes': out_path.stat().st_size,
            'grid': bool(grid),
            'grid_step': int(render_info.get('grid_step') or (grid_step if grid else 0)),
        }
        if render_info.get('crop'):
            meta['crop'] = render_info['crop']
        if markers:
            meta['markers'] = markers
        return meta

    def ocr(
        self,
        *,
        query: str = '',
        crop: str | list[float] | None = None,
        min_conf: float = 0.5,
        limit: int = 120,
        engine: str = 'auto',
    ) -> tuple[dict[str, Any], bytes]:
        raw, frame_ms = self.raw_snapshot()
        res = run_ocr(raw, query=query, crop=crop, min_conf=min_conf, limit=limit, engine=engine)
        res['frame_time_ms'] = frame_ms
        return res, raw


def parse_combo(combo: str):
    mods = 0
    keys = []
    for raw in combo.strip().split('+'):
        tok = raw.strip().lower()
        if not tok:
            continue
        if tok in MODS:
            mods |= MODS[tok]
        elif tok in KEYS:
            keys.append(KEYS[tok])
        else:
            raise ValueError(f'Unknown key token: {raw!r}')
    if len(keys) > 6:
        raise ValueError('At most 6 simultaneous keys are supported')
    if mods == 0 and not keys:
        raise ValueError('Empty key combo')
    return mods, keys


def add_post_snap_args(p):
    p.add_argument('--wait-frame', action='store_true', help='Wait for a fresh frame after HID completes and save snapshot')
    p.add_argument('--out', default=str(DEFAULT_SNAP), help='Snapshot output path when --wait-frame is set')
    p.add_argument('--grid', action='store_true', help='Overlay labeled coordinate grid on post-action snapshot')
    p.add_argument('--grid-step', type=int, default=200, help='Grid spacing in native pixels (default 200; 0=auto)')
    p.add_argument('--crop', default='', help='Optional crop box x1,y1,x2,y2 for post-action snapshot')
    p.add_argument('--max-width', type=int, default=0, help='Optional max output width in pixels (0=native)')
    p.add_argument('--no-mark', action='store_true', help='Disable red click/drag target marker on post-action snapshot')
    p.add_argument('--settle-ms', type=int, default=700, help='Extra wait after HID completion before expecting fresh frame (default 700)')


def maybe_post_snap(client: IpkvmClient, result: dict, args, markers: list[dict[str, Any]] | None = None):
    if getattr(args, 'wait_frame', False):
        completed = int(result.get('completed_at_ms') or int(time.time() * 1000))
        target_ms = completed + max(0, int(args.settle_ms))
        if args.settle_ms > 0:
            time.sleep(args.settle_ms / 1000.0)
        use_markers = None if getattr(args, 'no_mark', False) else markers
        result['snapshot'] = client.snapshot(
            pathlib.Path(args.out),
            wait_after_ms=target_ms,
            timeout=5.0,
            grid=args.grid,
            grid_step=args.grid_step,
            crop=getattr(args, 'crop', '') or None,
            markers=use_markers,
            max_width=getattr(args, 'max_width', 0),
        )
    return result


def main():
    parser = argparse.ArgumentParser(prog='edgeai-kvm-ai', description='AI control CLI for EdgeAI-KVM')
    parser.add_argument('--root', default=str(DEFAULT_ROOT), help='EdgeAI-KVM root directory')
    parser.add_argument('--url', default=None, help='Remote EdgeAI-KVM URL (or set EDGEAI_KVM_URL)')
    parser.add_argument('--password', default=None, help='Bearer password (or set EDGEAI_KVM_PASSWORD)')
    sub = parser.add_subparsers(dest='cmd', required=True)

    sub.add_parser('status', help='Show USB/HDMI/control status')

    p_snap = sub.add_parser('snap', help='Capture current target screen JPEG')
    p_snap.add_argument('--out', default=str(DEFAULT_SNAP))
    p_snap.add_argument('--grid', action='store_true', help='Draw labeled pixel grid overlay')
    p_snap.add_argument('--grid-step', type=int, default=200, help='Grid spacing in native pixels (0=auto)')
    p_snap.add_argument('--crop', default='', help='Optional native crop box x1,y1,x2,y2 (or 0..1 normalized)')
    p_snap.add_argument('--max-width', type=int, default=0, help='Optional max output width (0=full native)')
    p_snap.add_argument('--wait-after', type=int, default=0, help='Wait until frame timestamp >= ms')
    p_snap.add_argument('--timeout', type=float, default=5.0)

    p_ocr = sub.add_parser('ocr', help='Run local OCR on target screen and return text + native (x, y) coords')
    p_ocr.add_argument('--query', default='', help='Filter & rank text items matching query')
    p_ocr.add_argument('--crop', default='', help='Restrict OCR to native crop box x1,y1,x2,y2')
    p_ocr.add_argument('--min-conf', type=float, default=0.5, help='Minimum confidence 0..1 (default 0.5)')
    p_ocr.add_argument('--limit', type=int, default=120)
    p_ocr.add_argument('--engine', choices=['auto', 'rapidocr', 'tesseract'], default='auto')
    p_ocr.add_argument('--annotate', action='store_true', help='Save OCR box annotated image to --out')
    p_ocr.add_argument('--out', default=str(DEFAULT_SNAP))
    p_ocr.add_argument('--max-width', type=int, default=1280)

    p_ct = sub.add_parser('click-text', help='Locate text via local OCR and click its center')
    p_ct.add_argument('query', help='Text to find on screen (case-insensitive substring match)')
    p_ct.add_argument('--match-index', type=int, default=0, help='Which ranked match to click (default 0)')
    p_ct.add_argument('--button', choices=['left', 'right', 'middle'], default='left')
    p_ct.add_argument('--double', action='store_true', help='Double-click the matched text')
    p_ct.add_argument('--modifiers', default='', help='Hold modifiers during click, e.g. ctrl, ctrl+shift')
    p_ct.add_argument('--offset-x', type=int, default=0, help='Pixel X offset from text center')
    p_ct.add_argument('--offset-y', type=int, default=0, help='Pixel Y offset from text center')
    p_ct.add_argument('--ocr-crop', default='', help='Restrict OCR search region x1,y1,x2,y2')
    p_ct.add_argument('--min-conf', type=float, default=0.5)
    p_ct.add_argument('--hold-ms', type=int, default=40)
    add_post_snap_args(p_ct)

    p_move = sub.add_parser('move', help='Move pointer to (x, y)')
    p_move.add_argument('x', type=float)
    p_move.add_argument('y', type=float)
    p_move.add_argument('--norm', action='store_true', help='Use normalized 0..1 coordinates')
    add_post_snap_args(p_move)

    p_click = sub.add_parser('click', help='Click at (x, y)')
    p_click.add_argument('x', type=float)
    p_click.add_argument('y', type=float)
    p_click.add_argument('--button', choices=['left', 'right', 'middle'], default='left')
    p_click.add_argument('--modifiers', default='', help='Hold modifiers during click, e.g. ctrl, shift, alt')
    p_click.add_argument('--hold-ms', type=int, default=40)
    p_click.add_argument('--norm', action='store_true')
    add_post_snap_args(p_click)

    p_rclick = sub.add_parser('rclick', help='Right-click at (x, y)')
    p_rclick.add_argument('x', type=float)
    p_rclick.add_argument('y', type=float)
    p_rclick.add_argument('--modifiers', default='')
    p_rclick.add_argument('--norm', action='store_true')
    add_post_snap_args(p_rclick)

    p_dbl = sub.add_parser('dblclick', help='Double-click at (x, y)')
    p_dbl.add_argument('x', type=float)
    p_dbl.add_argument('y', type=float)
    p_dbl.add_argument('--modifiers', default='')
    p_dbl.add_argument('--norm', action='store_true')
    add_post_snap_args(p_dbl)

    p_drag = sub.add_parser('drag', help='Drag from (x1, y1) to (x2, y2)')
    p_drag.add_argument('x1', type=float)
    p_drag.add_argument('y1', type=float)
    p_drag.add_argument('x2', type=float)
    p_drag.add_argument('y2', type=float)
    p_drag.add_argument('--button', choices=['left', 'right', 'middle'], default='left')
    p_drag.add_argument('--modifiers', default='')
    p_drag.add_argument('--steps', type=int, default=10)
    p_drag.add_argument('--norm', action='store_true')
    add_post_snap_args(p_drag)

    p_scroll = sub.add_parser('scroll', help='Scroll wheel at (x, y); delta>0 up, delta<0 down')
    p_scroll.add_argument('x', type=float)
    p_scroll.add_argument('y', type=float)
    p_scroll.add_argument('delta', type=int)
    p_scroll.add_argument('--modifiers', default='', help='Hold modifiers while scrolling, e.g. ctrl for zoom')
    p_scroll.add_argument('--norm', action='store_true')
    add_post_snap_args(p_scroll)

    p_rmove = sub.add_parser('rel-move', help='Move mouse relatively by (dx, dy) via /dev/hidg1')
    p_rmove.add_argument('dx', type=int)
    p_rmove.add_argument('dy', type=int)
    p_rmove.add_argument('--delay-ms', type=int, default=15)
    add_post_snap_args(p_rmove)

    p_rclk = sub.add_parser('rel-click', help='Relative mouse click (optionally moving by dx, dy first) via /dev/hidg1')
    p_rclk.add_argument('--dx', type=int, default=0)
    p_rclk.add_argument('--dy', type=int, default=0)
    p_rclk.add_argument('--button', choices=['left', 'right', 'middle'], default='left')
    p_rclk.add_argument('--double', action='store_true')
    p_rclk.add_argument('--modifiers', default='')
    p_rclk.add_argument('--hold-ms', type=int, default=40)
    add_post_snap_args(p_rclk)

    p_key = sub.add_parser('key', help='Send key or combo, e.g. enter, ctrl+alt+t, win+r')
    p_key.add_argument('combo')
    p_key.add_argument('--hold-ms', type=int, default=40)
    p_key.add_argument('--repeat', type=int, default=1)
    add_post_snap_args(p_key)

    p_type = sub.add_parser('type', help='Type ASCII string')
    p_type.add_argument('text')
    p_type.add_argument('--enter', action='store_true', help='Press Enter after typing')
    p_type.add_argument('--delay-ms', type=int, default=25)
    add_post_snap_args(p_type)

    p_clip = sub.add_parser(
        'clipboard',
        aliases=['clip'],
        help='Read (--get) or sync UTF-8/CJK text to target clipboard (requires clipboard_hook), with optional --paste',
    )
    p_clip.add_argument('text', nargs='?', default=None, help='UTF-8 text to sync (omit or pass "-" with --stdin)')
    p_clip.add_argument('--get', action='store_true', dest='get_clip', help='Read current target clipboard text')
    p_clip.add_argument('--stdin', action='store_true', help='Read UTF-8 text from stdin')
    p_clip.add_argument('--paste', action='store_true', help='Send paste hotkey (default ctrl+v) after syncing')
    p_clip.add_argument('--paste-combo', default='ctrl+v', help='Hotkey for --paste (default: ctrl+v)')
    p_clip.add_argument('--enter', action='store_true', help='Press Enter after --paste')
    add_post_snap_args(p_clip)

    sub.add_parser('release', help='Release all keys and mouse buttons')

    p_batch = sub.add_parser('batch', help='Send raw HID events JSON array')
    p_batch.add_argument('--json', required=True, dest='raw_json')
    add_post_snap_args(p_batch)

    args = parser.parse_args()
    client = IpkvmClient(pathlib.Path(args.root), password=args.password, base_url=args.url)

    try:
        if args.cmd == 'status':
            out = client.status()
        elif args.cmd == 'snap':
            out = client.snapshot(
                pathlib.Path(args.out),
                args.wait_after,
                args.timeout,
                args.grid,
                args.grid_step,
                crop=args.crop or None,
                max_width=args.max_width,
            )
        elif args.cmd == 'ocr':
            out, raw = client.ocr(
                query=args.query,
                crop=args.crop or None,
                min_conf=args.min_conf,
                limit=args.limit,
                engine=args.engine,
            )
            if args.annotate:
                ann_bytes, ann_meta = render_ocr_annotated(
                    raw, out['items'], crop=args.crop or None, max_width=args.max_width
                )
                out_path = pathlib.Path(args.out)
                out_path.parent.mkdir(parents=True, exist_ok=True)
                tmp = out_path.with_suffix(out_path.suffix + '.tmp')
                tmp.write_bytes(ann_bytes)
                tmp.replace(out_path)
                out['annotated_path'] = str(out_path)
                out['annotated_meta'] = ann_meta
        elif args.cmd == 'click-text':
            ocr_res, _ = client.ocr(
                query=args.query,
                crop=args.ocr_crop or None,
                min_conf=args.min_conf,
            )
            matches = ocr_res.get('items') or []
            if not matches:
                raise RuntimeError(
                    f'OCR found no match for {args.query!r} (detected {ocr_res.get("total_detected", 0)} items)'
                )
            idx = max(0, int(args.match_index))
            if idx >= len(matches):
                raise RuntimeError(
                    f'match_index={idx} out of range (only {len(matches)} matches for {args.query!r})'
                )
            hit = matches[idx]
            w, h = client.resolution()
            tx = max(0, min(w - 1, int(hit['x']) + int(args.offset_x)))
            ty = max(0, min(h - 1, int(hit['y']) + int(args.offset_y)))
            ax, ay = client.to_abs(tx, ty, w, h, False)
            btn = BUTTONS[args.button]
            hold = max(10, min(500, int(args.hold_ms)))
            if args.double:
                events = [
                    {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 20},
                    {'type': 'absolute', 'buttons': btn, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 30},
                    {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 60},
                    {'type': 'absolute', 'buttons': btn, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 30},
                    {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 25},
                ]
            else:
                events = [
                    {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 25},
                    {'type': 'absolute', 'buttons': btn, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': hold},
                    {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 25},
                ]
            events = wrap_with_modifiers(events, args.modifiers)
            out = client.send_hid(events)
            out.update({
                'matched': hit,
                'match_count': len(matches),
                'x': tx,
                'y': ty,
                'abs': [ax, ay],
                'double': bool(args.double),
                'modifiers': args.modifiers,
            })
            label = f'dblclick "{hit["text"]}"' if args.double else f'click "{hit["text"]}"'
            maybe_post_snap(client, out, args, markers=[{'x': tx, 'y': ty, 'label': label}])
        elif args.cmd == 'move':
            w, h = client.resolution()
            ax, ay = client.to_abs(args.x, args.y, w, h, args.norm)
            nx, ny = client.to_native_xy(args.x, args.y, w, h, args.norm)
            out = client.send_hid([{'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 25}])
            out.update({'x': nx, 'y': ny, 'abs': [ax, ay]})
            maybe_post_snap(client, out, args, markers=[{'x': nx, 'y': ny, 'label': 'move'}])
        elif args.cmd in ('click', 'rclick'):
            w, h = client.resolution()
            ax, ay = client.to_abs(args.x, args.y, w, h, args.norm)
            nx, ny = client.to_native_xy(args.x, args.y, w, h, args.norm)
            btn = BUTTONS['right' if args.cmd == 'rclick' else args.button]
            hold = 40 if args.cmd == 'rclick' else args.hold_ms
            events = wrap_with_modifiers([
                {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 25},
                {'type': 'absolute', 'buttons': btn, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': hold},
                {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 25},
            ], args.modifiers)
            out = client.send_hid(events)
            out.update({'x': nx, 'y': ny, 'abs': [ax, ay], 'modifiers': args.modifiers})
            maybe_post_snap(client, out, args, markers=[{'x': nx, 'y': ny, 'label': args.cmd}])
        elif args.cmd == 'dblclick':
            w, h = client.resolution()
            ax, ay = client.to_abs(args.x, args.y, w, h, args.norm)
            nx, ny = client.to_native_xy(args.x, args.y, w, h, args.norm)
            events = wrap_with_modifiers([
                {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 20},
                {'type': 'absolute', 'buttons': 1, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 30},
                {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 60},
                {'type': 'absolute', 'buttons': 1, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 30},
                {'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 25},
            ], args.modifiers)
            out = client.send_hid(events)
            out.update({'x': nx, 'y': ny, 'abs': [ax, ay], 'modifiers': args.modifiers})
            maybe_post_snap(client, out, args, markers=[{'x': nx, 'y': ny, 'label': 'dblclick'}])
        elif args.cmd == 'drag':
            w, h = client.resolution()
            ax1, ay1 = client.to_abs(args.x1, args.y1, w, h, args.norm)
            ax2, ay2 = client.to_abs(args.x2, args.y2, w, h, args.norm)
            nx1, ny1 = client.to_native_xy(args.x1, args.y1, w, h, args.norm)
            nx2, ny2 = client.to_native_xy(args.x2, args.y2, w, h, args.norm)
            btn = BUTTONS[args.button]
            steps = max(2, min(60, args.steps))
            events = [
                {'type': 'absolute', 'buttons': 0, 'x': ax1, 'y': ay1, 'wheel': 0, 'delay_ms': 25},
                {'type': 'absolute', 'buttons': btn, 'x': ax1, 'y': ay1, 'wheel': 0, 'delay_ms': 40},
            ]
            for i in range(1, steps + 1):
                tx = int(round(ax1 + (ax2 - ax1) * i / steps))
                ty = int(round(ay1 + (ay2 - ay1) * i / steps))
                events.append({'type': 'absolute', 'buttons': btn, 'x': tx, 'y': ty, 'wheel': 0, 'delay_ms': 20})
            events.append({'type': 'absolute', 'buttons': 0, 'x': ax2, 'y': ay2, 'wheel': 0, 'delay_ms': 25})
            events = wrap_with_modifiers(events, args.modifiers)
            out = client.send_hid(events)
            out.update({'from': [nx1, ny1], 'to': [nx2, ny2], 'modifiers': args.modifiers})
            maybe_post_snap(client, out, args, markers=[{'x': nx1, 'y': ny1, 'x2': nx2, 'y2': ny2, 'label': 'drag'}])
        elif args.cmd == 'scroll':
            w, h = client.resolution()
            ax, ay = client.to_abs(args.x, args.y, w, h, args.norm)
            nx, ny = client.to_native_xy(args.x, args.y, w, h, args.norm)
            rem = int(args.delta)
            events = [{'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': 0, 'delay_ms': 20}]
            while rem != 0:
                step = max(-120, min(120, rem))
                events.append({'type': 'absolute', 'buttons': 0, 'x': ax, 'y': ay, 'wheel': step, 'delay_ms': 30})
                rem -= step
            events = wrap_with_modifiers(events, args.modifiers)
            out = client.send_hid(events)
            out.update({'x': nx, 'y': ny, 'delta': args.delta, 'modifiers': args.modifiers})
            maybe_post_snap(client, out, args, markers=[{'x': nx, 'y': ny, 'label': f'scroll {args.delta:+d}'}])
        elif args.cmd == 'rel-move':
            events = build_rel_move_events(args.dx, args.dy, step_delay_ms=args.delay_ms)
            out = client.send_hid(events)
            out.update({'dx': args.dx, 'dy': args.dy, 'packets': len(events)})
            maybe_post_snap(client, out, args)
        elif args.cmd == 'rel-click':
            btn = BUTTONS[args.button]
            hold = max(10, min(500, int(args.hold_ms)))
            events = build_rel_move_events(args.dx, args.dy)
            if args.double:
                events.extend([
                    {'type': 'mouse', 'buttons': btn, 'dx': 0, 'dy': 0, 'wheel': 0, 'delay_ms': 30},
                    {'type': 'mouse', 'buttons': 0, 'dx': 0, 'dy': 0, 'wheel': 0, 'delay_ms': 60},
                    {'type': 'mouse', 'buttons': btn, 'dx': 0, 'dy': 0, 'wheel': 0, 'delay_ms': 30},
                    {'type': 'mouse', 'buttons': 0, 'dx': 0, 'dy': 0, 'wheel': 0, 'delay_ms': 25},
                ])
            else:
                events.extend([
                    {'type': 'mouse', 'buttons': btn, 'dx': 0, 'dy': 0, 'wheel': 0, 'delay_ms': hold},
                    {'type': 'mouse', 'buttons': 0, 'dx': 0, 'dy': 0, 'wheel': 0, 'delay_ms': 25},
                ])
            events = wrap_with_modifiers(events, args.modifiers)
            out = client.send_hid(events)
            out.update({
                'dx': args.dx,
                'dy': args.dy,
                'button': args.button,
                'double': bool(args.double),
                'modifiers': args.modifiers,
            })
            maybe_post_snap(client, out, args)
        elif args.cmd == 'key':
            mods, keys = parse_combo(args.combo)
            events = []
            for _ in range(max(1, args.repeat)):
                events.append({'type': 'key', 'mods': mods, 'keys': keys, 'delay_ms': args.hold_ms})
                events.append({'type': 'key', 'mods': 0, 'keys': [], 'delay_ms': 30})
            out = client.send_hid(events)
            maybe_post_snap(client, out, args)
        elif args.cmd == 'type':
            events = []
            d = max(10, min(200, int(args.delay_ms)))
            for ch in args.text:
                if ch not in ASCII_MAP:
                    raise ValueError(f'Unsupported non-ASCII character: {ch!r} (use "clipboard --paste" for UTF-8/CJK)')
                mods, usage = ASCII_MAP[ch]
                events.append({'type': 'key', 'mods': mods, 'keys': [usage], 'delay_ms': d})
                events.append({'type': 'key', 'mods': 0, 'keys': [], 'delay_ms': d})
            if args.enter:
                events.append({'type': 'key', 'mods': 0, 'keys': [KEYS['enter']], 'delay_ms': 40})
                events.append({'type': 'key', 'mods': 0, 'keys': [], 'delay_ms': 30})
            out = client.send_hid(events)
            maybe_post_snap(client, out, args)
        elif args.cmd in ('clipboard', 'clip'):
            if args.get_clip:
                out = client.read_clipboard()
            else:
                if args.stdin or args.text == '-':
                    clip_text = sys.stdin.read()
                elif args.text is not None:
                    clip_text = args.text
                else:
                    raise ValueError('clipboard requires text argument, --stdin, or --get')
                out = client.clipboard(
                    clip_text,
                    paste=bool(args.paste),
                    enter=bool(args.enter),
                    paste_combo=args.paste_combo,
                )
                maybe_post_snap(client, out, args)
        elif args.cmd == 'release':
            out = client.send_hid([{'type': 'release', 'delay_ms': 20}])
        elif args.cmd == 'batch':
            raw = json.loads(args.raw_json)
            events = raw['events'] if isinstance(raw, dict) and 'events' in raw else raw
            out = client.send_hid(events)
            maybe_post_snap(client, out, args)
        else:
            raise ValueError(f'Unknown command: {args.cmd}')
        print(json.dumps(out, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
