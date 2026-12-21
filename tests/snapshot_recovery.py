#!/usr/bin/env python3
"""Pause only the JPEG decoder; verify stale snapshots fail and recover."""
import http.client
import json
import pathlib
import signal
import os
import time

from support import ROOT, SETTINGS, HOST, PORT, ORIGIN, URLS

def request(method,path,body=None,cookie=''):
    connection=http.client.HTTPConnection(HOST,PORT,timeout=8)
    connection.request(method,path,body,{'Origin':f'http://{HOST}:{PORT}','Cookie':cookie})
    response=connection.getresponse()
    result=response.status,dict(response.getheaders()),response.read()
    connection.close()
    return result

def main():
    code,headers,_=request('POST','/api/login',json.dumps({'password':(ROOT/'config/password.txt').read_text().strip()}))
    assert code==200
    cookie=headers['Set-Cookie'].split(';')[0]
    assert request('GET','/api/snapshot',cookie=cookie)[0]==200
    candidates=[]
    for proc in pathlib.Path('/proc').iterdir():
        if not proc.name.isdigit():continue
        try:args=(proc/'cmdline').read_bytes().split(b'\0')
        except OSError:continue
        if args and args[0].endswith(b'ffmpeg') and str(pathlib.Path(SETTINGS['runtime_dir'])/'snapshot.jpg').encode() in args:
            candidates.append(int(proc.name))
    assert len(candidates)==1,candidates
    pid=candidates[0]
    os.kill(pid,signal.SIGSTOP)
    try:
        time.sleep(3.6)
        assert request('GET','/api/snapshot',cookie=cookie)[0]==503
    finally:
        os.kill(pid,signal.SIGCONT)
    deadline=time.monotonic()+6
    while time.monotonic()<deadline:
        if request('GET','/api/snapshot',cookie=cookie)[0]==200:break
        time.sleep(.2)
    else:raise AssertionError('Snapshot did not recover')
    print('PASS: JPEG decoder pause causes 503 for stale frames; fresh snapshots resume after continue')

if __name__=='__main__':main()
