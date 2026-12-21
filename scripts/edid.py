#!/usr/bin/env python3
"""Load the supplied EDID through V4L2, with readback and a saved original."""
import argparse
import hashlib
import pathlib
import subprocess
from ipkvm_runtime.settings import load

ROOT = pathlib.Path(__file__).resolve().parents[1]
DEVICE = load()['video_device']
ORIGINAL = ROOT / 'config/edid-original.bin'
TARGET = ROOT / load().get('edid_file', 'config/edid-2k60.bin')

def validate(data):
    if len(data) not in (128, 256) or data[:8] != bytes.fromhex('00ffffffffffff00'):
        raise RuntimeError('Expected a 128/256-byte EDID')
    if len(data) != (data[126] + 1) * 128:
        raise RuntimeError('Extension count does not match EDID length')
    if any(sum(data[i:i+128]) % 256 for i in range(0, len(data), 128)):
        raise RuntimeError('EDID checksum mismatch')
    return data

def current():
    return validate(subprocess.check_output([
        'v4l2-ctl', '-d', DEVICE, '--get-edid=pad=0,format=raw']))

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['apply', 'restore', 'status'])
    action = parser.parse_args().action
    active = current()
    if action == 'status':
        print('Current EDID SHA256:', hashlib.sha256(active).hexdigest())
        print('Matches target EDID:', TARGET.exists() and active == TARGET.read_bytes())
        return
    target = TARGET if action == 'apply' else ORIGINAL
    desired = validate(target.read_bytes())
    if active == desired:
        print('EDID already matches', target)
        return
    busy = subprocess.run(['systemctl', 'is-active', '--quiet', 'ipkvm-video']).returncode == 0
    if busy:
        raise RuntimeError('Stop ipkvm-video before changing EDID')
    if action == 'apply' and not ORIGINAL.exists():
        ORIGINAL.write_bytes(active)
    subprocess.run(['v4l2-ctl', '-d', DEVICE,
                    f'--set-edid=pad=0,file={target},format=raw'], check=True)
    if current() != desired:
        raise RuntimeError('EDID readback does not match')
    print('EDID loaded and verified:', target)
    print('HDMI will renegotiate. Select 2560x1440 at 60 Hz, SDR/8-bit on the source.')

if __name__ == '__main__':
    main()
