#!/usr/bin/env python3
"""Live API checks; only neutral HID reports are sent to the attached computer."""
import base64
import concurrent.futures
import http.client
import json
import os
import pathlib
import socket
import time

from support import ROOT, SETTINGS, HOST, PORT, ORIGIN, URLS

def request(method, path, body=None, cookie=None, origin=ORIGIN):
    headers = {'Origin':origin}
    if cookie:
        headers['Cookie'] = cookie
    if isinstance(body, dict):
        body = json.dumps(body)
        headers['Content-Type'] = 'application/json'
    connection = http.client.HTTPConnection(HOST,PORT,timeout=15)
    connection.request(method,path,body,headers)
    response = connection.getresponse()
    result = response.status, dict(response.getheaders()), response.read()
    connection.close()
    return result

def websocket(cookie):
    connection = socket.create_connection((HOST,PORT),timeout=3)
    key = base64.b64encode(os.urandom(16)).decode()
    connection.sendall((f'GET /ws HTTP/1.1\r\nHost: {HOST}:{PORT}\r\n'
        f'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
        f'Sec-WebSocket-Key: {key}\r\nOrigin: {ORIGIN}\r\nCookie: {cookie}\r\n\r\n').encode())
    data = b''
    while b'\r\n\r\n' not in data:
        chunk = connection.recv(4096)
        assert chunk
        data += chunk
    return connection, int(data.split(b' ')[1])

def main():
    password = (ROOT/'config/password.txt').read_text().strip()
    code, headers, _ = request('POST','/api/login',{'password':password})
    assert code == 200
    cookie = headers['Set-Cookie'].split(';')[0]
    assert request('GET','/api/snapshot')[0] == 401
    assert request('POST','/api/hid',{'events':[{'type':'release'}]})[0] == 401
    status = json.loads(request('GET','/api/status',cookie=cookie)[2])
    assert status['usbReady'] and status['absoluteMouse']
    def post(events):
        return request('POST','/api/hid',{'events':events},cookie)
    assert request('POST','/api/hid',{'events':[{'type':'release'}]},cookie,'http://invalid')[0] == 403
    invalid = [[], [{'type':'absolute','x':-1,'y':0,'buttons':0,'wheel':0}],
               [{'type':'absolute','x':1.5,'y':0,'buttons':0,'wheel':0}],
               [{'type':'absolute','x':2**64-1,'y':0,'buttons':0,'wheel':0}],
               [{'type':'key','mods':0,'keys':[4.5]}],
               [{'type':'release','delay_ms':0}], [{'type':'release','delay_ms':1.5}],
               [{'type':'release','delay_ms':1000}]*11,
               [{'type':'release'},{'type':'key','mods':999,'keys':[]}]]
    for events in invalid:
        assert post(events)[0] == 400, events
    assert post([{'type':'release'}])[0] == 200
    with concurrent.futures.ThreadPoolExecutor() as pool:
        pending = pool.submit(post,[{'type':'release','delay_ms':1000}])
        for _ in range(30):
            state = json.loads(request('GET','/api/status',cookie=cookie)[2])
            if state['automationBusy']:
                break
            time.sleep(.02)
        else:
            raise AssertionError('Automation did not acquire control')
        assert post([{'type':'release'}])[0] == 409
        ws, code = websocket(cookie)
        ws.close()
        assert code == 409
        assert pending.result()[0] == 200
    ws, code = websocket(cookie)
    try:
        assert code == 101
        assert post([{'type':'release'}])[0] == 409
    finally:
        ws.close()
    time.sleep(.2)
    assert post([{'type':'release'}])[0] == 200
    code, headers, jpeg = request('GET','/api/snapshot',cookie=cookie)
    if code == 200:
        assert headers['Content-Type'] == 'image/jpeg'
        assert jpeg[:2] == b'\xff\xd8' and jpeg[-2:] == b'\xff\xd9'
        stamp = int(headers['X-Frame-Time-Ms'])
        assert 0 <= time.time()*1000-stamp < 3000
    else:
        assert code == 503
    print('PASS: auth/origin, integer bounds, entire-batch validation, neutral input, API/API and API/browser exclusion, release, snapshot freshness or explicit unavailability')

if __name__ == '__main__':
    main()
