#!/usr/bin/env python3
"""Board-only capture/encode and bounded FIFO failure checks; pauses video only."""
import csv
import datetime
import json
import os
import pathlib
import signal
import subprocess
import tempfile
import time

from support import ROOT, SETTINGS
RESULT = ROOT/'experiments'/datetime.datetime.now().strftime('native-video-%Y%m%d-%H%M%S')
PROGRAM = ROOT/'build/ipkvm-video'


def invoke(name, args, timeout=10, expected=0):
    if '--device' not in args:
        args = ['--device', SETTINGS['video_device'], *args]
    with (RESULT/f'{name}.log').open('w') as log:
        run = subprocess.run([str(PROGRAM), *args], stdout=log, stderr=log, timeout=timeout)
    text = (RESULT/f'{name}.log').read_text()
    assert run.returncode == expected, (name, run.returncode, text)
    return text


def main():
    RESULT.mkdir(parents=True, exist_ok=True)
    was_active = subprocess.run(['systemctl', 'is-active', '--quiet', 'ipkvm-video']).returncode == 0
    if was_active:
        subprocess.run(['systemctl', 'stop', 'ipkvm-video'], check=True)
    results = {}
    try:
        invoke('continuous', ['--output', str(RESULT/'continuous.h264'), '--frames', '1200',
                             '--metadata', str(RESULT/'continuous.csv')], timeout=40)
        with (RESULT/'continuous.csv').open() as source:
            rows = list(csv.DictReader(source))
        assert len(rows) == 1200
        stamps = [int(r['capture_us']) for r in rows]
        assert all(b > a for a, b in zip(stamps, stamps[1:]))
        assert all(int(r['capture_us']) == int(r['packet_pts_us']) for r in rows)
        gaps = sum((int(b['sequence'])-int(a['sequence'])-1) & 0xffffffff for a,b in zip(rows,rows[1:]))
        results['continuous'] = {'frames': len(rows), 'sequence_gaps': gaps,
                                 'capture_fps': round((len(rows)-1)*1e6/(stamps[-1]-stamps[0]), 4),
                                 'timestamp_flags': sorted({int(r['flags']) & 0xe000 for r in rows}),
                                 'packet_pts_match_capture': True}
        print(json.dumps(results['continuous']), flush=True)

        with tempfile.TemporaryDirectory(prefix='fifo-check-', dir=RESULT) as folder:
            fifo = pathlib.Path(folder)/'output.h264'
            os.mkfifo(fifo)
            text = invoke('no-reader', ['--output', str(fifo), '--frames', '1'], timeout=8, expected=1)
            assert 'No FIFO reader for 5 seconds' in text
            results['missing_reader_deadline'] = 'PASS'

            with (RESULT/'stop-opening.log').open('w') as log:
                child = subprocess.Popen([str(PROGRAM), '--output', str(fifo)], stdout=log, stderr=log)
                try:
                    time.sleep(.2)
                    child.send_signal(signal.SIGTERM)
                    assert child.wait(timeout=2) == 0
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait()
            results['stop_while_opening_fifo'] = 'PASS'

            reader = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
            try:
                text = invoke('blocked-reader', ['--output', str(fifo)], timeout=8, expected=1)
                assert 'Output stalled for 2 seconds' in text
            finally:
                os.close(reader)
            results['blocked_reader_deadline'] = 'PASS'

        invoke('bad-device', ['--device', '/dev/null', '--output', str(RESULT/'bad-device.h264')], expected=1)
        invoke('reopen', ['--output', str(RESULT/'reopen.h264'), '--frames', '30'])
        results['reopen_after_errors'] = 'PASS'
        results['result'] = 'PASS'
        (RESULT/'native-tests.json').write_text(json.dumps(results, indent=2)+'\n')
        print(json.dumps(results), flush=True)
    finally:
        if was_active:
            subprocess.run(['bash', str(ROOT/'scripts/video.sh'), 'start'], check=True)


if __name__ == '__main__':
    main()
