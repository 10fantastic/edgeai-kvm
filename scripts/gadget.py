#!/usr/bin/env python3
"""Manage three USB HID interfaces on the first rockchip gadget (RK3588 5.10).

CRITICAL RK 5.10 KERNEL QUIRK:
CONFIG_USB_CONFIGFS_UEVENT assigns global `android_device` once on the first
created gadget (android0) and android_device_destroy() does NOT clear it.
Therefore this script MUST NEVER rmdir /sys/kernel/config/usb_gadget/rockchip!
On restore, it only unbinds UDC and removes config symlinks, keeping the
rockchip gadget instance intact for safe unlimited start/stop cycles.
"""
import json
import os
import pathlib
import subprocess
import sys

BASE = pathlib.Path('/sys/kernel/config/usb_gadget')
G = BASE / 'rockchip'
RUNTIME = pathlib.Path('/run/ipkvm')
STATE = RUNTIME / 'gadget-state.json'
UDC_NAME = os.environ.get('EDGEAI_KVM_UDC', 'fc000000.usb')

KEYBOARD = bytes.fromhex(
    '05010906a101050719e029e715002501750195088102950175088103'
    '95057501050819012905910295017503910395067508150025650507190029658100c0'
)
MOUSE = bytes.fromhex(
    '05010902a1010901a100050919012903150025019503750181029501'
    '7505810305010930093109381581257f750895038106c0c0'
)
ABSOLUTE = bytes.fromhex(
    '05010902a1010901a100050919012903150025019503750181029501'
    '75058103050109300931150026ff7f75109502810209381581257f750895018106c0c0'
)

ATTRS = [
    'idVendor', 'idProduct', 'bcdDevice', 'bcdUSB', 'bMaxPacketSize0', 'max_speed',
    'strings/0x409/serialnumber', 'strings/0x409/manufacturer', 'strings/0x409/product',
    'configs/b.1/MaxPower', 'configs/b.1/strings/0x409/configuration',
]

# (name, protocol, subclass, report_length, no_out_endpoint, report_desc)
HID_SPECS = [
    ('hid.keyboard', 1, 1, 8, 0, KEYBOARD),
    ('hid.mouse', 2, 0, 4, 1, MOUSE),
    ('hid.absolute', 0, 0, 6, 1, ABSOLUTE),
]


def write(p: pathlib.Path, value):
    data = value if isinstance(value, bytes) else (str(value).strip() + '\n').encode()
    p.write_bytes(data)


def links():
    if not (G / 'configs').exists():
        return []
    return [p for p in (G / 'configs').glob('*/*') if p.is_symlink()]


def is_hid_bound():
    if not (G / 'UDC').exists():
        return False
    if (G / 'UDC').read_text().strip() != UDC_NAME:
        return False
    return all((G / 'configs/b.1' / name).is_symlink() for name, *_ in HID_SPECS)


def unbind_hid_only():
    """Unbind UDC and unlink HID configs without removing the rockchip gadget dir."""
    if not G.exists():
        return
    if (G / 'UDC').exists() and (G / 'UDC').read_text().strip():
        write(G / 'UDC', '')
    for p in links():
        p.unlink(missing_ok=True)


def restore():
    if not STATE.exists():
        if is_hid_bound():
            unbind_hid_only()
            print('Unbound HID gadget (kept rockchip root intact)')
        return
    state = json.loads(STATE.read_text())
    unbind_hid_only()
    if state.get('created'):
        STATE.unlink(missing_ok=True)
        print('Unbound IPKVM HID gadget (kept rockchip root intact for android0)')
        return
    for name, value in state.get('attrs', {}).items():
        if (G / name).exists():
            write(G / name, value)
    for name, target in state.get('links', {}).items():
        dst = G / name
        if not dst.exists():
            dst.symlink_to((dst.parent / target).resolve())
    if state.get('udc'):
        write(G / 'UDC', state['udc'])
    STATE.unlink(missing_ok=True)
    print('Original rockchip USB attributes, links and binding restored')


def start():
    subprocess.run(['modprobe', 'usb_f_hid'], check=True)
    if is_hid_bound() and all(pathlib.Path(f'/dev/hidg{i}').exists() for i in range(3)):
        print('HID already bound to rockchip')
        return
    if (
        pathlib.Path('/tmp/.usbdevice').exists()
        or subprocess.run(['systemctl', 'is-active', '--quiet', 'usbdevice.service']).returncode == 0
    ):
        raise RuntimeError('Vendor USB manager active; stop it before changing gadget')

    RUNTIME.mkdir(mode=0o755, parents=True, exist_ok=True)
    created = not G.exists()
    if created:
        state = {'created': True}
        (G / 'strings/0x409').mkdir(parents=True, exist_ok=True)
        (G / 'configs/b.1/strings/0x409').mkdir(parents=True, exist_ok=True)
    else:
        if not STATE.exists():
            existing_links = {str(p.relative_to(G)): str(p.readlink()) for p in links()}
            existing_udc = (G / 'UDC').read_text().strip() if (G / 'UDC').exists() else ''
            if not existing_links and not existing_udc:
                state = {'created': True}
            else:
                state = {
                    'created': False,
                    'udc': existing_udc,
                    'attrs': {n: (G / n).read_text() for n in ATTRS if (G / n).exists()},
                    'links': existing_links,
                }
        else:
            state = json.loads(STATE.read_text())
        (G / 'strings/0x409').mkdir(parents=True, exist_ok=True)
        (G / 'configs/b.1/strings/0x409').mkdir(parents=True, exist_ok=True)

    STATE.write_text(json.dumps(state, indent=2))
    try:
        unbind_hid_only()
        for name, value in {
            'idVendor': '0x1d6b',
            'idProduct': '0x0104',
            'bcdDevice': '0x0100',
            'bcdUSB': '0x0200',
            'bMaxPacketSize0': '64',
            'max_speed': 'high-speed',
            'strings/0x409/serialnumber': os.environ.get('EDGEAI_KVM_SERIAL', 'EDGEAI-KVM-001'),
            'strings/0x409/manufacturer': 'EdgeAI-KVM',
            'strings/0x409/product': 'EdgeAI-KVM Keyboard Mouse',
            'configs/b.1/MaxPower': '250',
            'configs/b.1/strings/0x409/configuration': 'Keyboard + Relative + Absolute Mouse',
        }.items():
            write(G / name, value)

        for name, protocol, subclass, length, no_out, desc in HID_SPECS:
            f = G / 'functions' / name
            if not f.exists():
                f.mkdir(exist_ok=True)
            for key, value in {
                'protocol': protocol,
                'subclass': subclass,
                'report_length': length,
                'report_desc': desc,
            }.items():
                write(f / key, value)
            if (f / 'no_out_endpoint').exists():
                try:
                    write(f / 'no_out_endpoint', no_out)
                except OSError:
                    pass
            dst = G / 'configs/b.1' / name
            if not dst.exists():
                dst.symlink_to(f)

        write(G / 'UDC', UDC_NAME)
        print('Bound three HID interfaces on rockchip gadget')
    except Exception:
        restore()
        raise


if __name__ == '__main__':
    if sys.argv[1:] == ['start']:
        start()
    elif sys.argv[1:] == ['restore']:
        restore()
    else:
        sys.exit('Usage: gadget.py start|restore')
