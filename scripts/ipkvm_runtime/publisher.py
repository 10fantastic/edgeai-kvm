#!/usr/bin/env python3
"""Rebuild the prototype pipeline after signal or process changes."""
import json
import os
import pathlib
import signal
import subprocess
import tempfile
import threading
import time
import urllib.request

from .capture import capture_mode
from .settings import ROOT, load, urls

SETTINGS = load()
URLS = urls(SETTINGS)
STOP = threading.Event()
API = URLS['media_api']
ENCODER = ROOT/'build/ipkvm-video'
RUNTIME = pathlib.Path(SETTINGS['runtime_dir'])
SNAPSHOT_DEMAND = RUNTIME/'snapshot.demand'
SNAPSHOT_IDLE_TTL = 20.0

def snapshot_demanded():
    try:
        age = time.time() - SNAPSHOT_DEMAND.stat().st_mtime
        return -5.0 <= age <= SNAPSHOT_IDLE_TTL
    except OSError:
        return False

def start_snapshot_decoder(codec):
    # Decode keyframes only in software (1 IDR/s) to avoid rkmpp resets and high idle CPU.
    sw_decoder = 'hevc' if codec == 'h265' else 'h264'
    return subprocess.Popen([
        'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'warning',
        '-thread_queue_size', '512', '-threads', '2',
        '-fflags', '+nobuffer+discardcorrupt',
        '-probesize', '65536', '-analyzeduration', '100000',
        '-skip_frame', 'nokey', '-c:v', sw_decoder,
        '-rtsp_transport', 'tcp', '-i', URLS['rtsp'],
        '-an', '-vsync', '0', '-q:v', '2', '-threads', '2',
        '-f', 'image2', '-update', '1', '-atomic_writing', '1',
        '-y', str(RUNTIME/'snapshot.jpg')])

def stream_bytes():
    with urllib.request.urlopen(API, timeout=2) as response:
        paths = json.load(response)['items']
    for p in paths:
        if p['name'] == 'desktop' and p.get('ready'):
            return p.get('inboundBytes', p.get('bytesReceived', 0))
    return None

def terminate(processes):
    for p in processes:
        if p.poll() is None:
            p.terminate()
    for p in processes:
        try:
            p.wait(timeout=2)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait(timeout=2)

def audio_available():
    if not SETTINGS.get('enable_audio', False):
        return False
    cards = pathlib.Path('/sys/class/sound').glob('card*/id')
    card_ready = any(p.read_text().strip() == 'rockchiphdmiin' for p in cards)
    present = pathlib.Path('/sys/devices/platform/fdee0000.hdmirx-controller/hdmirx/hdmirx/audio_present')
    if not (card_ready and present.exists() and present.read_text().strip() == '1'):
        return False
    try:
        r = subprocess.run(
            ['arecord', '-D', 'hw:CARD=rockchiphdmiin,DEV=0', '-f', 'S16_LE', '-r', '48000', '-c', '2', '-s', '480', '-q', '/dev/null'],
            timeout=0.8, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        return r.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False

VIDEO_CONFIG = ROOT/'config/video.json'

def video_settings():
    config = json.loads(VIDEO_CONFIG.read_text()) if VIDEO_CONFIG.exists() else {'codec':'h264', 'bitrate':8000000}
    if config['codec'] not in ('h264','h265') or config['bitrate'] not in (2000000,4000000,6000000,8000000,12000000):
        raise ValueError('Invalid video settings')
    return config

def run_mode(mode):
    config = video_settings()
    codec, bitrate = config['codec'], config['bitrate']
    w, h, pixel, stride, fps = mode
    if not ENCODER.is_file():
        raise RuntimeError(f'Native encoder not built: {ENCODER}')
    RUNTIME.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name in ('snapshot.jpg', 'video-mode.json'):
        (RUNTIME/name).unlink(missing_ok=True)
    with tempfile.TemporaryDirectory(prefix='ipkvm-publish-') as folder:
        fifo = pathlib.Path(folder)/('video.'+codec)
        os.mkfifo(fifo)
        audio_ready = audio_available()
        audio_input = ['-thread_queue_size','512','-f','alsa','-ac','2','-ar','48000',
                       '-i','hw:CARD=rockchiphdmiin,DEV=0'] if audio_ready else []
        audio_output = ['-map','1:a:0','-c:a','libopus','-b:a','96000',
                        '-application','lowdelay','-af','aresample=async=1:first_pts=0'] if audio_ready else ['-an']
        processes = []
        snap_proc = None
        try:
            processes.append(subprocess.Popen([
                'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'warning',
                '-fflags', '+genpts', '-probesize', '65536', '-analyzeduration', '100000',
                '-r', str(fps), '-f', 'hevc' if codec == 'h265' else 'h264', '-i', str(fifo), *audio_input, '-map', '0:v:0',
                '-c:v', 'copy', *audio_output, '-flush_packets', '1', '-f', 'rtsp',
                '-rtsp_transport', 'tcp', '-pkt_size', '1400', URLS['rtsp']]))
            processes.append(subprocess.Popen([
                str(ENCODER), '--device', SETTINGS['video_device'], '--output', str(fifo),
                '--codec', codec, '--bitrate', str(bitrate)]))
            metadata = RUNTIME/'video-mode.json.tmp'
            metadata.write_text(json.dumps({'width':w, 'height':h, 'fps':fps, 'pixelFormat':pixel, 'codec':codec, 'bitrate':bitrate}))
            metadata.replace(RUNTIME/'video-mode.json')
            print(f'Native pipeline started: {w}x{h} {pixel} stride={stride} {fps}Hz', flush=True)
            last_bytes = None
            last_progress = time.monotonic()
            stream_ready = False
            next_health_check = 0.0
            while not STOP.wait(0.15):
                if snap_proc is not None and snap_proc.poll() is not None:
                    snap_proc = None
                now = time.monotonic()
                if now >= next_health_check:
                    next_health_check = now + 1.0
                    if video_settings() != config:
                        return
                    if any(p.poll() is not None for p in processes):
                        raise RuntimeError('Encoder or muxer exited')
                    if capture_mode(SETTINGS['video_device']) != mode:
                        raise RuntimeError('HDMI mode changed')
                    if audio_available() != audio_ready:
                        raise RuntimeError('HDMI audio presence changed')
                    count = stream_bytes()
                    stream_ready = count is not None
                    if count is not None and count != last_bytes:
                        last_bytes, last_progress = count, now
                    if now - last_progress > 8:
                        raise RuntimeError('No stream progress for 8 seconds')
                demanded = snapshot_demanded()
                if demanded and stream_ready and snap_proc is None:
                    snap_proc = start_snapshot_decoder(codec)
                    print('Snapshot decoder started (on-demand)', flush=True)
                elif not demanded and snap_proc is not None:
                    terminate([snap_proc])
                    snap_proc = None
                    (RUNTIME/'snapshot.jpg').unlink(missing_ok=True)
                    print('Snapshot decoder stopped (idle)', flush=True)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            if codec == 'h265' and video_settings() == config:
                temp = VIDEO_CONFIG.with_suffix('.fallback.tmp')
                temp.write_text(json.dumps({'codec':'h264','bitrate':8000000}))
                temp.replace(VIDEO_CONFIG)
                print(f'H265 failed; restored H264: {exc}', flush=True)
            raise
        finally:
            if snap_proc is not None:
                terminate([snap_proc])
            terminate(processes)
            for name in ('snapshot.jpg', 'video-mode.json'):
                (RUNTIME/name).unlink(missing_ok=True)

def main():
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: STOP.set())
    last_error = None
    while not STOP.is_set():
        try:
            run_mode(capture_mode(SETTINGS['video_device']))
            last_error = None
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError) as exc:
            message = str(exc)
            if message != last_error:
                print(f'Waiting/rebuilding video: {message}', flush=True)
                last_error = message
        STOP.wait(2)

if __name__ == '__main__':
    main()
