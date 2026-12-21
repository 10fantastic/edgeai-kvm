#!/usr/bin/env python3
"""Settings validation and template rendering, without opening network sockets."""
import copy
import json
import pathlib
import sys
import tempfile
import unittest

ROOT=pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'scripts'))
from ipkvm_runtime.settings import load, urls, render_media


class SettingsTests(unittest.TestCase):
    def setUp(self):
        if (ROOT/'config/settings.json').is_file():
            self.original=load()
        else:
            with tempfile.TemporaryDirectory() as folder:
                cfg_dir=pathlib.Path(folder)/'config'
                cfg_dir.mkdir()
                (cfg_dir/'settings.json').write_text((ROOT/'config/settings.example.json').read_text())
                self.original=load(folder)

    def test_nondefault_host_and_ports(self):
        data=copy.deepcopy(self.original)
        data.update(host='10.20.30.40',control_port=18080,webrtc_port=18889,
                    webrtc_udp_port=18189,rtsp_port=18554,media_api_port=19997)
        addresses=urls(data)
        self.assertEqual(addresses['control'],'http://10.20.30.40:18080')
        self.assertEqual(addresses['rtsp'],'rtsp://127.0.0.1:18554/desktop')
        text=render_media(data)
        self.assertIn('webrtcAddress: 10.20.30.40:18889',text)
        self.assertIn('webrtcLocalUDPAddress: 10.20.30.40:18189',text)
        self.assertIn('apiAddress: 127.0.0.1:19997',text)
        self.assertNotIn('${',text)

    def test_invalid_config_fails_before_starting_services(self):
        for key,value in [('host','example.com'),('host','::1'),('control_port',True),
                          ('control_port',65536),('snapshot_fps',0),
                          ('snapshot_max_age_ms',100),('runtime_dir','relative'),('video_device','video0'),
                          ('display_hook','relative/hook.sh'),('clipboard_hook','relative/clip.sh'),
                          ('allowed_origins','https://kvm.example.com'),('allowed_origins',['https://kvm.example.com/']),('allowed_origins',['ftp://kvm.example.com'])]:
            with self.subTest(key=key,value=value),tempfile.TemporaryDirectory() as folder:
                config=pathlib.Path(folder)/'config'
                config.mkdir()
                data=dict(self.original)
                data[key]=value
                (config/'settings.json').write_text(json.dumps(data))
                with self.assertRaises((ValueError,TypeError)):
                    load(folder)

    def test_missing_template_is_not_silently_accepted(self):
        with tempfile.TemporaryDirectory() as folder:
            config=pathlib.Path(folder)/'config'
            config.mkdir()
            (config/'mediamtx.yml').write_text('api: true\n')
            with self.assertRaises(ValueError):render_media(self.original,folder)

    def test_shell_entrypoints_use_linux_line_endings(self):
        for path in (ROOT/'scripts').rglob('*.sh'):
            with self.subTest(path=path.name):
                self.assertNotIn(b'\r',path.read_bytes())


if __name__=='__main__':unittest.main()
