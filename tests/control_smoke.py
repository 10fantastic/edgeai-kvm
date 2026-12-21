#!/usr/bin/env python3
"""Integration checks against a running server; sends neutral HID reports only."""
import base64
import http.client
import json
import os
import pathlib
import socket
import struct
import time

from support import ROOT, SETTINGS, HOST, PORT, ORIGIN, URLS

def request(method, path, body=None, headers=None):
    c = http.client.HTTPConnection(HOST, PORT, timeout=4)
    c.request(method, path, body, headers or {})
    r = c.getresponse()
    result = r.status, dict(r.getheaders()), r.read()
    c.close()
    return result

def connect(cookie='', origin=ORIGIN):
    s = socket.create_connection((HOST, PORT), timeout=4)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f'GET /ws HTTP/1.1\r\nHost: {HOST}:{PORT}\r\nUpgrade: websocket\r\n'
               f'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\n'
               f'Origin: {origin}\r\nCookie: {cookie}\r\n\r\n').encode())
    data = b''
    while b'\r\n\r\n' not in data:
        chunk = s.recv(4096)
        if not chunk:
            raise AssertionError('Connection closed before handshake')
        data += chunk
    return s, int(data.split(b' ')[1])

def event(s, value):
    data = json.dumps(value).encode()
    mask = os.urandom(4)
    assert len(data) < 126
    s.sendall(bytes((0x81, 0x80 | len(data))) + mask + bytes(c ^ mask[i%4] for i,c in enumerate(data)))
    return s.recv(4096)

root = ROOT
status, headers, body = request('GET','/')
assert status == 200 and body == (root/'web/index.html').read_bytes()
for name, mime in (('style.css','text/css'),('common.js','text/javascript'),
                   ('video.js','text/javascript'),('input.js','text/javascript')):
    status, headers, body = request('GET','/'+name)
    assert status == 200 and headers['Content-Type'].startswith(mime), name
    assert headers['Cache-Control'] == 'no-store'
    assert body == (root/'web'/name).read_bytes(), name
code, _, body = request('GET','/api/client-config')
assert code == 200 and json.loads(body)['whepUrl'] == URLS['player']+'whep'
assert request('GET','/api/status')[0] == 401
assert request('GET','/config/password.txt')[0] == 401
assert request('POST','/api/login',json.dumps({'password':'bad'}),{'Origin':ORIGIN,'Content-Type':'application/json'})[0] == 401
password = (ROOT/'config/password.txt').read_text().strip()
status, headers, _ = request('POST','/api/login',json.dumps({'password':password}),{'Origin':ORIGIN,'Content-Type':'application/json'})
assert status == 200
cookie = headers['Set-Cookie'].split(';')[0]
assert request('GET','/api/status',headers={'Cookie':cookie})[0] == 200
for path in ('/config/password.txt','/../config/password.txt','/src/server/main.cpp','/unknown.js'):
    assert request('GET',path,headers={'Cookie':cookie})[0] == 404, path
s, status = connect()
assert status == 401
s.close()
s, status = connect(cookie,'http://untrusted.invalid')
assert status == 403
s.close()
s, status = connect(cookie)
assert status == 101
s2, status = connect(cookie)
assert status == 409
s2.close()
for report in ({'type':'ping'}, {'type':'release'}, {'type':'key','mods':0,'keys':[]},
               {'type':'mouse','buttons':0,'dx':0,'dy':0,'wheel':0}):
    assert b'ack' in event(s, report)
s.close()
time.sleep(.15)
assert json.loads(request('GET','/api/status',headers={'Cookie':cookie})[2])['controller'] is False
s, status = connect(cookie)
assert status == 101
reply = event(s, {'type':'key','mods':999,'keys':[]})
assert reply[0] & 15 == 8  # Policy close before writing invalid report.
s.close()
time.sleep(.15)
assert json.loads(request('GET','/api/status',headers={'Cookie':cookie})[2])['controller'] is False
print('PASS: page and asset contents/MIME, file access boundaries, login, unauthorized access, origin check, single controller, neutral reports, disconnect, invalid report rejection')
