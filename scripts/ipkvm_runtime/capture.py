"""Parse and validate HDMI input modes before opening the native encoder."""
import re
import subprocess

def capture_mode(device="/dev/video0"):
    def query(flag):
        return subprocess.check_output(['v4l2-ctl', '-d', device, flag],
                                       stderr=subprocess.STDOUT, timeout=3).decode()
    timings = query('--query-dv-timings')
    fmt = query('--get-fmt-video')
    def field(pattern, text=fmt):
        m = re.search(pattern, text)
        if not m:
            raise RuntimeError('Cannot parse capture mode')
        return m
    w, h = map(int, field(r'Width/Height\s*:\s*(\d+)/(\d+)').groups())
    pixel = field(r"Pixel Format\s*:\s*'([^']+)'").group(1)
    stride = int(field(r'Bytes per Line\s*:\s*(\d+)').group(1))
    size = int(field(r'Size Image\s*:\s*(\d+)').group(1))
    planes = int(field(r'Number of planes\s*:\s*(\d+)').group(1))
    fps = float(field(r'\(([\d.]+) frames per second\)', timings).group(1))
    active_w = int(field(r'Active width:\s*(\d+)', timings).group(1))
    active_h = int(field(r'Active height:\s*(\d+)', timings).group(1))
    formats = {'BGR3': 1, 'NV12': 1.5, 'NV24': 3}
    if pixel not in formats or planes != 1 or (w, h) != (active_w, active_h):
        raise RuntimeError('Unsupported or unsettled capture layout')
    factor = formats[pixel]
    if size != int(stride*h*factor) or w % 2 or h % 2 or w > 2560 or h > 1440 or not 1 <= fps <= 60.5:
        raise RuntimeError('Unsupported frame padding or rate')
    # v4l2-ctl reports small measurement jitter; use a nominal integer rate.
    return (w, h, pixel, stride, round(fps))

