#!/usr/bin/env python3
"""Synthetic mode changes; this does not replace HDMI cable/mode testing."""
import pathlib
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'scripts'))
from ipkvm_runtime import capture as module

def capture(w=1920,h=1080,pixel='BGR3',fps=60,active_w=None):
    stride=w*(3 if pixel=='BGR3' else 1)
    factor={'BGR3':1,'NV12':1.5,'NV16':2,'NV24':3}[pixel]
    timing=f'Active width: {active_w or w}\nActive height: {h}\nPixelclock: 1 Hz ({fps:.2f} frames per second)'
    fmt=f"Width/Height : {w}/{h}\nPixel Format : '{pixel}'\nNumber of planes : 1\nBytes per Line : {stride}\nSize Image : {int(stride*h*factor)}"
    with patch.object(module.subprocess,'check_output',side_effect=[timing.encode(),fmt.encode()]):
        return module.capture_mode()

class Modes(unittest.TestCase):
    def test_resolution_change(self):
        self.assertNotEqual(capture(),capture(1280,720))
    def test_format_change(self):
        self.assertNotEqual(capture(),capture(pixel='NV12'))
    def test_measurement_jitter(self):
        self.assertEqual(capture(fps=59.99),capture(fps=60))
    def test_unsettled_mode(self):
        with self.assertRaises(RuntimeError):capture(active_w=1280)
    def test_1440p60(self):
        for pixel in ("BGR3", "NV12", "NV24"):
            with self.subTest(pixel=pixel):
                self.assertEqual(capture(2560, 1440, pixel=pixel),
                                 (2560, 1440, pixel, 7680 if pixel == "BGR3" else 2560, 60))
    def test_native_scope(self):
        for kwargs in ({'w':3840,'h':2160}, {'pixel':'NV16'}, {'fps':120}, {'w':2560,'h':1440,'fps':144}, {'w':2560,'h':1600}):
            with self.subTest(**kwargs):
                with self.assertRaises(RuntimeError):capture(**kwargs)
    def test_no_signal(self):
        with patch.object(module.subprocess,'check_output',side_effect=module.subprocess.CalledProcessError(1,'v4l2-ctl')):
            with self.assertRaises(module.subprocess.CalledProcessError):module.capture_mode()

if __name__=='__main__':unittest.main()
