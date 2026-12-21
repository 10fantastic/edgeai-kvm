"""Deployment configuration shared with the C++ server through settings.json."""
import ipaddress
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _valid_origin(value):
    if not isinstance(value, str) or not value or value.endswith("/"):
        return False
    if not ((value.startswith("http://") and len(value) > 7) or
            (value.startswith("https://") and len(value) > 8)):
        return False
    return all(0x21 <= ord(ch) < 0x7F and not ch.isspace() for ch in value)


def load(root=ROOT):
    data = json.loads((Path(root)/'config/settings.json').read_text())
    if ipaddress.ip_address(data['host']).version != 4:
        raise ValueError('host must be an IPv4 address')
    for key, low, high in [(name,1,65535) for name in (
            'control_port','webrtc_port','webrtc_udp_port','rtsp_port','media_api_port')]+[
            ('snapshot_fps',1,10), ('snapshot_max_age_ms',500,30000)]:
        if type(data[key]) is not int or not low <= data[key] <= high:
            raise ValueError('Invalid setting: '+key)
    for key in ('runtime_dir','video_device'):
        if not isinstance(data[key],str) or not Path(data[key]).is_absolute():
            raise ValueError(key+' must be an absolute path')
    auth_mode = data.get('auth_mode', 'password')
    if auth_mode not in ('password', 'none'):
        raise ValueError('auth_mode must be "password" or "none"')
    display_hook = data.get('display_hook', '')
    if display_hook not in ('', None):
        if not isinstance(display_hook, str) or not Path(display_hook).is_absolute():
            raise ValueError('display_hook must be empty or an absolute path')
    clipboard_hook = data.get('clipboard_hook', '')
    if clipboard_hook not in ('', None):
        if not isinstance(clipboard_hook, str) or not Path(clipboard_hook).is_absolute():
            raise ValueError('clipboard_hook must be empty or an absolute path')
    allowed_origins = data.get('allowed_origins', [])
    if allowed_origins is not None:
        if not isinstance(allowed_origins, list) or not all(_valid_origin(o) for o in allowed_origins):
            raise ValueError('allowed_origins must be a list of http(s) origins without trailing slash')
    return data


def urls(settings):
    host = settings['host']
    return {
        'control':f"http://{host}:{settings['control_port']}",
        'player':f"http://{host}:{settings['webrtc_port']}/desktop/",
        'media_api':f"http://127.0.0.1:{settings['media_api_port']}/v3/paths/list",
        'rtsp':f"rtsp://127.0.0.1:{settings['rtsp_port']}/desktop",
    }


def render_media(settings, root=ROOT):
    """Fill the explicitly marked deployment fields; keep MediaMTX policy in YAML."""
    text = (Path(root)/'config/mediamtx.yml').read_text()
    for key in ('host','webrtc_port','webrtc_udp_port','rtsp_port','media_api_port'):
        marker = '${'+key+'}'
        if marker not in text:
            raise ValueError('MediaMTX template is missing '+marker)
        text = text.replace(marker,str(settings[key]))
    if '${' in text:
        raise ValueError('Unresolved MediaMTX template variable')
    return text
