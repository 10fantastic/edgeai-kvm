#!/usr/bin/env python3
"""Board integration tests: explicit process faults and a reversible UDC unbind."""
import base64
import http.client
import json
import os
import pathlib
import signal
import socket
import subprocess
import sys
import time
import urllib.request

from support import ROOT, SETTINGS, HOST, PORT, ORIGIN, URLS

def wait_for(fn, timeout=25):
    end=time.monotonic()+timeout
    while time.monotonic()<end:
        try:
            result=fn()
            if result:return result
        except (OSError, ValueError, KeyError, http.client.HTTPException):
            pass
        time.sleep(.25)
    raise AssertionError('Timed out waiting for recovery')

def path():
    with urllib.request.urlopen(URLS['media_api'],timeout=2) as r:
        return next((p for p in json.load(r)['items'] if p['name']=='desktop' and p['ready']),None)

def main_pid(unit):
    return int(subprocess.check_output(['systemctl','show',unit,'-p','MainPID','--value']))

def child_pid(name):
    parent=main_pid('ipkvm-video')
    children=subprocess.check_output(['ps','--ppid',str(parent),'-o','pid=,comm=']).decode()
    for line in children.splitlines():
        child,comm=line.split(None,1)
        if comm.strip()==name:
            # Two ffmpeg children exist: select the RTSP publisher, not JPEG decoding.
            args=pathlib.Path(f'/proc/{child}/cmdline').read_bytes().split(b'\0')
            snapshot=str(pathlib.Path(SETTINGS['runtime_dir'])/'snapshot.jpg').encode()
            if name=='ffmpeg' and snapshot in args:continue
            return int(child)
    raise AssertionError(f'No child {name}')

def video_fault(name, trigger):
    before=wait_for(path)['source']['id']
    started=time.monotonic()
    trigger()
    def changed():
        p=path()
        return p if p and p['source']['id']!=before else None
    p=wait_for(changed)
    count=p['inboundBytes']
    wait_for(lambda: (q:=path()) and q['inboundBytes']>count)
    print(json.dumps({'test':name,'result':'PASS','recovery_seconds':round(time.monotonic()-started,2)}),flush=True)

def request_http(method, url, body=None, cookie=''):
    c=http.client.HTTPConnection(HOST,PORT,timeout=3)
    c.request(method,url,body,{'Origin':f'http://{HOST}:{PORT}','Cookie':cookie})
    r=c.getresponse();result=(r.status,dict(r.getheaders()),r.read());c.close();return result

def login():
    status,h,_=request_http('POST','/api/login',json.dumps({'password':(ROOT/'config/password.txt').read_text().strip()}))
    assert status==200
    return h['Set-Cookie'].split(';')[0]

def status(cookie):
    code,_,body=request_http('GET','/api/status',cookie=cookie)
    assert code==200
    return json.loads(body)

def connect(cookie):
    s=socket.create_connection((HOST,PORT),timeout=3)
    key=base64.b64encode(os.urandom(16)).decode()
    s.sendall((f'GET /ws HTTP/1.1\r\nHost: {HOST}:{PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
               f'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\nOrigin: http://{HOST}:{PORT}\r\nCookie: {cookie}\r\n\r\n').encode())
    response=b''
    while b'\r\n\r\n' not in response:
        chunk=s.recv(4096)
        if not chunk:raise AssertionError('Early WebSocket close')
        response+=chunk
    assert response.startswith(b'HTTP/1.1 101')
    return s

def main():
    selected=sys.argv[1:] or ['encoder','muxer','media','supervisor','control','usb']
    cases={
        'encoder':('native encoder SIGKILL',lambda:os.kill(child_pid('ipkvm-video'),signal.SIGKILL)),
        'muxer':('muxer SIGSTOP / progress timeout',lambda:os.kill(child_pid('ffmpeg'),signal.SIGSTOP)),
        'media':('MediaMTX SIGKILL',lambda:os.kill(main_pid('ipkvm-media'),signal.SIGKILL)),
        'supervisor':('supervisor SIGKILL',lambda:os.kill(main_pid('ipkvm-video'),signal.SIGKILL)),
    }
    assert set(selected)<=set(cases)|{'control','usb'}, 'Unknown test name'
    for name,(description,trigger) in cases.items():
        if name in selected:video_fault(description,trigger)
    if not {'control','usb'}.intersection(selected):return
    cookie=login()
    if 'control' in selected:
        old=main_pid('ipkvm-control')
        started=time.monotonic();os.kill(old,signal.SIGKILL)
        wait_for(lambda:(pid:=main_pid('ipkvm-control')) and pid!=old)
        cookie=wait_for(login)
        assert status(cookie)['usbReady']
        assert not status(cookie)['controller']
        print(json.dumps({'test':'control SIGKILL','result':'PASS','recovery_seconds':round(time.monotonic()-started,2)}),flush=True)
    if 'usb' not in selected:return
    assert not status(cookie)['controller'], 'Do not run USB test while a user has control'
    s=connect(cookie)
    udc=pathlib.Path('/sys/kernel/config/usb_gadget/ipkvm/UDC')
    original=udc.read_text().strip();assert original
    try:
        udc.write_text('\n')
        wait_for(lambda:not status(cookie)['usbReady'])
        assert not status(cookie)['controller']
        assert s.recv(4096)==b''
        print(json.dumps({'test':'UDC unbind clears controller','result':'PASS'}),flush=True)
    finally:
        s.close()
        if not udc.read_text().strip():udc.write_text(original+'\n')
    samples=[]
    def stable_usb():
        samples.append(status(cookie)['usbReady'])
        return len(samples)>=4 and all(samples[-4:])
    wait_for(stable_usb)
    assert not status(cookie)['controller']
    s=connect(cookie);s.close()
    wait_for(lambda:not status(cookie)['controller'])
    print(json.dumps({'test':'UDC rebind allows explicit reacquire','result':'PASS'}),flush=True)

if __name__=='__main__':main()
