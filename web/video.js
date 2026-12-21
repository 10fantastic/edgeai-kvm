'use strict';
let audioWanted = false, audioPlayError = '', audioPlaySerial = 0;

function refreshAudioButtons() {
  const label = audioWanted ? '声音：开' : '声音：关';
  const topBtn = $('audioToggle');
  if (topBtn) {
    if ($('audioToggleText')) $('audioToggleText').textContent = label;
    else topBtn.textContent = label;
    topBtn.setAttribute('aria-pressed', String(audioWanted));
    topBtn.title = `${label}（点击切换 HDMI 音频）`;
    if (topBtn.dataset) topBtn.dataset.tip = label;
  }
  const screenBtn = $('screenAudio');
  if (screenBtn) {
    screenBtn.textContent = label;
    screenBtn.setAttribute('aria-pressed', String(audioWanted));
  }
  const drawerBtn = $('drawerAudioBtn');
  if (drawerBtn) {
    drawerBtn.textContent = audioWanted ? '已开启' : '已关闭';
    drawerBtn.setAttribute('aria-pressed', String(audioWanted));
  }
}

function resumeMedia() {
  const serial = ++audioPlaySerial;
  video.muted = !audioWanted;
  video.volume = 1;
  return video.play().then(() => {
    if (serial !== audioPlaySerial) return;
    audioPlayError = '';
    refreshAudioButtons();
  }).catch(e => {
    if (serial !== audioPlaySerial || e.name === 'AbortError') return;
    audioPlayError = e.name;
    if (audioWanted) {
      if ($('audioToggleText')) $('audioToggleText').textContent = '点击恢复声音';
      if ($('screenAudio')) $('screenAudio').textContent = '点击恢复声音';
      $('audioStatus').textContent = '浏览器未开始播放声音，请点击“点击恢复声音”';
    }
  });
}

function setAudio(enabled) {
  audioWanted = enabled;
  refreshAudioButtons();
  resumeMedia();
}

function updateVideoResolution() {
  const resEl = $('teleRes');
  if (resEl && video && video.videoWidth && video.videoHeight) {
    resEl.textContent = `${video.videoWidth}×${video.videoHeight}`;
  }
  if (typeof renderCoordGrid === 'function') renderCoordGrid();
}

function setStageOverlay(visible, title, desc) {
  const overlay = $('stageOverlay');
  if (!overlay) return;
  overlay.hidden = !visible;
  if (title && $('overlayTitle')) $('overlayTitle').textContent = title;
  if (desc && $('overlayDesc')) $('overlayDesc').textContent = desc;
}

video.addEventListener('loadedmetadata', () => {
  updateVideoResolution();
  setStageOverlay(false);
  resumeMedia();
});
video.addEventListener('playing', () => {
  updateVideoResolution();
  setStageOverlay(false);
});
video.addEventListener('resize', updateVideoResolution);
video.addEventListener('canplay', () => {
  if (video.paused) resumeMedia();
});

for (const id of ['audioToggle', 'screenAudio', 'drawerAudioBtn']) {
  const b = $(id);
  if (b) b.onclick = () => {
    const next = !audioWanted || video.paused || !!audioPlayError;
    setAudio(next);
    if (typeof notify === 'function') notify(next ? '已开启 HDMI 音频。' : '已静音。', true);
  };
}
refreshAudioButtons();

let pc = null, resource = null, retry = null, generation = 0;
let bgPauseEnabled = false, pausedInBackground = false;
if (typeof localStorage !== 'undefined') {
  try { bgPauseEnabled = localStorage.getItem('edgeai_kvm_bg_pause') === '1'; } catch (e) {}
}

function refreshBgPauseUI() {
  const btn = $('bgPauseToggle');
  if (!btn) return;
  btn.textContent = bgPauseEnabled ? '已开启' : '已关闭';
  btn.setAttribute('aria-pressed', String(bgPauseEnabled));
}

function pauseVideoForBackground() {
  if (pausedInBackground) return;
  pausedInBackground = true;
  ++generation;
  clearTimeout(retry);
  if (pc) {
    const previous = pc;
    pc = null;
    sampleNetwork(previous).finally(() => previous.close());
  }
  if (resource) {
    fetch(resource, { method: 'DELETE' }).catch(() => {});
    resource = null;
  }
  video.srcObject = null;
  $('videoState').textContent = '后台已暂停';
  if (typeof setPillTone === 'function') setPillTone('videoPill', 'muted');
  setStageOverlay(true, '切后台已自动暂停视频', '返回当前标签页后将自动恢复低延迟画面。');
}

if ($('bgPauseToggle')) {
  refreshBgPauseUI();
  $('bgPauseToggle').onclick = () => {
    bgPauseEnabled = !bgPauseEnabled;
    if (typeof localStorage !== 'undefined') {
      try { localStorage.setItem('edgeai_kvm_bg_pause', bgPauseEnabled ? '1' : '0'); } catch (e) {}
    }
    refreshBgPauseUI();
    if (typeof notify === 'function') {
      notify(bgPauseEnabled ? '已开启切后台自动暂停视频省流。' : '已关闭切后台暂停视频。');
    }
  };
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (bgPauseEnabled) pauseVideoForBackground();
  } else if (pausedInBackground) {
    pausedInBackground = false;
    connectVideo();
  }
});

async function connectVideo() {
  pausedInBackground = false;
  const mine = ++generation;
  clearTimeout(retry);
  if (pc) {
    const previous = pc;
    await sampleNetwork(previous);
    previous.close();
    if (mine !== generation) return;
  }
  if (resource) {
    fetch(resource, { method: 'DELETE' }).catch(() => {});
    resource = null;
  }
  $('videoState').textContent = '视频连接中';
  if (typeof setPillTone === 'function') setPillTone('videoPill', 'warn');
  setStageOverlay(true, '正在连接目标主机视频流', '正在通过 WebRTC 协商低延迟画面，请稍候…');

  const peer = new RTCPeerConnection();
  pc = peer;
  peer.addTransceiver('video', { direction: 'recvonly' });
  peer.addTransceiver('audio', { direction: 'recvonly' });
  const incoming = typeof MediaStream === 'function' ? new MediaStream() : null;
  peer.ontrack = e => {
    if (mine !== generation) return;
    try {
      if (e.receiver) {
        if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
        if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0;
      }
    } catch (_) {}
    incoming?.addTrack(e.track);
    e.track.onunmute = () => { if (mine === generation) resumeMedia(); };
  };
  peer.onconnectionstatechange = () => {
    if (mine !== generation) return;
    const state = peer.connectionState;
    if (state === 'connected') {
      $('videoState').textContent = '视频已连接';
      if (typeof setPillTone === 'function') setPillTone('videoPill', 'ok');
      setStageOverlay(false);
    } else if (state === 'failed' || state === 'disconnected') {
      $('videoState').textContent = '视频重连中';
      if (typeof setPillTone === 'function') setPillTone('videoPill', 'danger');
      setStageOverlay(true, '视频连接已中断', '正在自动尝试重新建立 WebRTC 连接…');
      clearTimeout(retry);
      retry = setTimeout(connectVideo, 2000);
    } else {
      $('videoState').textContent = `视频：${state}`;
      if (typeof setPillTone === 'function') setPillTone('videoPill', 'warn');
    }
  };
  try {
    await peer.setLocalDescription(await peer.createOffer());
    if (peer.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        let t = setTimeout(resolve, 2500);
        peer.addEventListener('icegatheringstatechange', () => {
          if (peer.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
        });
      });
    }
    if (mine !== generation) return;
    const settingsResponse = await fetch('/api/client-config');
    if (!settingsResponse.ok) throw Error('Cannot load video settings');
    const { whepUrl: url } = await settingsResponse.json();
    if (mine !== generation) return;
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: peer.localDescription.sdp });
    if (!res.ok) throw Error(`视频服务 ${res.status}`);
    resource = new URL(res.headers.get('Location'), url).href;
    await peer.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    if (mine !== generation) return;
    // Attach once after all negotiated tracks arrive, then restore the chosen audio state.
    video.srcObject = incoming;
    resumeMedia();
  } catch (e) {
    if (mine === generation) {
      if (physicalDisplayOn === true && kvmDisplayOn === false) {
        $('videoState').textContent = '已切至物理屏';
        if (typeof setPillTone === 'function') setPillTone('videoPill', 'warn');
        setStageOverlay(true, '当前画面已切换至物理显示器', '目标主机已暂停向 IP-KVM 输出视频；点击下方按钮或左侧栏“物理屏”可随时切回。');
        if ($('overlayReconnect')) $('overlayReconnect').textContent = '切回 KVM 画面';
      } else {
        $('videoState').textContent = '视频暂不可用';
        if (typeof setPillTone === 'function') setPillTone('videoPill', 'danger');
        setStageOverlay(true, '视频流暂不可用', '请检查目标主机 HDMI 输出或稍后重试，系统将自动重连。');
        if ($('overlayReconnect')) $('overlayReconnect').textContent = '立即重连';
      }
      retry = setTimeout(connectVideo, 3000);
    }
  }
}

$('reconnect').onclick = () => { connectVideo(); if (typeof notify === 'function') notify('正在重新连接视频流…'); };
if ($('overlayReconnect')) $('overlayReconnect').onclick = () => {
  if (physicalDisplayOn === true && kvmDisplayOn === false) togglePhysicalDisplay();
  else connectVideo();
};

// Capabilities refer to WebRTC decoding, not file playback.
let supportsH265 = false, codecProbeComplete = false;
const codecSelect = $('videoCodec'), rateSelect = $('videoBitrate'), applyVideo = $('applyVideo');

function syncVideoSettingUI() {
  if (typeof document.querySelectorAll !== 'function') return;
  document.querySelectorAll('#codecSegment .seg-btn').forEach(btn => {
    btn.classList?.toggle?.('active', btn.dataset?.codec === codecSelect.value);
  });
  document.querySelectorAll('#bitrateChips .chip').forEach(btn => {
    btn.classList?.toggle?.('active', btn.dataset?.rate === String(rateSelect.value));
  });
  if ($('teleCodec')) $('teleCodec').textContent = codecSelect.value === 'h265' ? 'H.265' : 'H.264';
}

let fitMode = 'contain';
let coordGridEnabled = false;
let gridHover = null; // { sx, sy, px, py, hx, hy }
if (typeof localStorage !== 'undefined') {
  try {
    const savedFit = localStorage.getItem('edgeai_kvm_fit_mode');
    if (savedFit === 'contain' || savedFit === 'cover' || savedFit === 'actual') fitMode = savedFit;
  } catch (e) {}
}

function applyFitMode(mode, announce = false) {
  fitMode = (mode === 'cover' || mode === 'actual') ? mode : 'contain';
  stage.classList.toggle('fit-cover', fitMode === 'cover');
  stage.classList.toggle('fit-actual', fitMode === 'actual');
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('#fitSegment .seg-btn').forEach(b => {
      b.classList?.toggle?.('active', b.dataset?.fit === fitMode);
    });
  }
  if (typeof localStorage !== 'undefined') {
    try { localStorage.setItem('edgeai_kvm_fit_mode', fitMode); } catch (e) {}
  }
  if (typeof renderCoordGrid === 'function') renderCoordGrid();
  if (announce && typeof notify === 'function') {
    const msg = fitMode === 'cover' ? '已切换为铺满画布模式。'
      : fitMode === 'actual' ? '已切换为 1:1 原始像素模式（超出窗口时可滚动查看）。'
      : '已切换为完整适配模式。';
    notify(msg);
  }
}

if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('#codecSegment .seg-btn').forEach(btn => {
    btn.onclick = () => {
      codecSelect.value = btn.dataset.codec;
      if (typeof codecSelect.onchange === 'function') codecSelect.onchange();
      syncVideoSettingUI();
    };
  });
  document.querySelectorAll('#bitrateChips .chip').forEach(btn => {
    btn.onclick = () => {
      rateSelect.value = btn.dataset.rate;
      syncVideoSettingUI();
    };
  });
  document.querySelectorAll('#fitSegment .seg-btn').forEach(btn => {
    btn.onclick = () => applyFitMode(btn.dataset.fit, true);
  });
}
applyFitMode(fitMode, false);

// Keep the option selectable so unsupported devices receive an explicit explanation.
async function probeVideoCodecs() {
  const probe = new RTCPeerConnection();
  try {
    probe.addTransceiver('video', { direction: 'recvonly' });
    const offer = await probe.createOffer();
    supportsH265 = /^a=rtpmap:\d+ (H265|HEVC)\/90000/im.test(offer.sdp || '');
  } catch (e) { supportsH265 = false; }
  finally { probe.close(); codecProbeComplete = true; }
  $('codecSupport').textContent = supportsH265
    ? '当前浏览器支持 H.265 WebRTC 协商；若实际播放失败会自动恢复 H.264。'
    : '当前浏览器未提供 H.265 WebRTC 解码能力，仅支持播放 H.264（服务端本身支持 H.265）。';
}
const codecProbe = probeVideoCodecs();
let observedSettings = null, pendingSwitch = null, settingsPollBusy = false;

codecSelect.onchange = () => {
  rateSelect.value = codecSelect.value === 'h265' ? '4000000' : '8000000';
  syncVideoSettingUI();
};
rateSelect.onchange = syncVideoSettingUI;

async function postVideoSettings(config, expected) {
  const res = await fetch('/api/video-settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...config, ...(expected ? { expected } : {}) })
  });
  if (!res.ok) throw Error(`设置失败 (${res.status})`);
  return res.json();
}

applyVideo.onclick = async () => {
  applyVideo.disabled = true;
  try {
    const config = { codec: codecSelect.value, bitrate: Number(rateSelect.value) };
    if (!codecProbeComplete) await codecProbe;
    if (config.codec === 'h265' && !supportsH265) {
      const msg = '无法切换 H.265：当前浏览器没有提供 H.265 WebRTC 解码能力。服务端仍保持原编码。';
      notify(msg);
      $('codecSupport').textContent = msg;
      return;
    }
    const old = await (await fetch('/api/video-settings')).json();
    await postVideoSettings(config, old);
    pendingSwitch = config.codec === 'h265' ? { config, deadline: Date.now() + 25000 } : null;
    observedSettings = 'pending';
    $('codecStatus').textContent = '设置已提交，正在重连';
    notify(`已切换为 ${config.codec.toUpperCase()} · ${config.bitrate / 1000000} Mbps，画面即将重连…`);
  } catch (e) {
    $('codecStatus').textContent = e.message;
    notify(e.message);
  } finally {
    applyVideo.disabled = false;
  }
};

async function pollVideoSettings() {
  if (settingsPollBusy) return;
  settingsPollBusy = true;
  try {
    const res = await fetch('/api/video-settings');
    if (!res.ok) throw Error('读取设置失败');
    const config = await res.json(), key = `${config.codec}:${config.bitrate}`;
    if (key !== observedSettings) {
      const initial = observedSettings === null;
      observedSettings = key;
      codecSelect.value = config.codec;
      rateSelect.value = String(config.bitrate);
      syncVideoSettingUI();
      if ((!initial || !pc) && !pausedInBackground) connectVideo();
    }
    let decoded = false;
    if (pc && pc.connectionState === 'connected') {
      const stats = await pc.getStats();
      stats.forEach(s => {
        if (s.type === 'inbound-rtp' && s.kind === 'video' && s.framesDecoded > 0) {
          const c = stats.get(s.codecId);
          decoded = config.codec === 'h265' ? /H265|HEVC/i.test(c?.mimeType || '') : /H264/i.test(c?.mimeType || '');
        }
      });
    }
    $('codecStatus').textContent = `${config.codec === 'h265' ? 'H.265' : 'H.264'} · ${config.bitrate / 1000000} Mbps${decoded ? ' · 正常播放' : ' · 等待画面'}`;
    if ($('teleCodec')) $('teleCodec').textContent = config.codec === 'h265' ? 'H.265' : 'H.264';
    if (pendingSwitch) {
      if (key !== `${pendingSwitch.config.codec}:${pendingSwitch.config.bitrate}` || decoded) pendingSwitch = null;
      else if (Date.now() > pendingSwitch.deadline) {
        const expected = pendingSwitch.config;
        pendingSwitch = null;
        await postVideoSettings({ codec: 'h264', bitrate: 8000000 }, expected);
        notify('H.265 未能解码出画面，已自动恢复 H.264。');
      }
    }
  } catch (e) {
    $('codecStatus').textContent = e.message;
  } finally {
    settingsPollBusy = false;
  }
}
pollVideoSettings();
setInterval(pollVideoSettings, 2000);

let audioReportBusy = false;
async function reportAudioPlayback() {
  if (audioReportBusy) return;
  audioReportBusy = true;
  try {
    const report = {
      time: new Date().toISOString(),
      userAgent: navigator.userAgent,
      wanted: audioWanted,
      muted: video.muted,
      volume: video.volume,
      paused: video.paused,
      readyState: video.readyState,
      playError: audioPlayError,
      connection: pc?.connectionState,
      tracks: video.srcObject?.getTracks().map(t => ({ kind: t.kind, enabled: t.enabled, muted: t.muted, state: t.readyState })),
      audio: []
    };
    if (pc) {
      const stats = await pc.getStats();
      stats.forEach(s => {
        if (s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'audio') {
          report.audio.push({
            bytes: s.bytesReceived, packets: s.packetsReceived, lost: s.packetsLost, jitter: s.jitter,
            energy: s.totalAudioEnergy, samples: s.totalSamplesReceived, duration: s.totalSamplesDuration,
            audioLevel: s.audioLevel, concealed: s.concealedSamples, silentConcealed: s.silentConcealedSamples,
            concealmentEvents: s.concealmentEvents, jitterBufferDelay: s.jitterBufferDelay,
            jitterBufferEmitted: s.jitterBufferEmittedCount, discarded: s.packetsDiscarded,
            lastPacket: s.lastPacketReceivedTimestamp, codec: stats.get(s.codecId)?.mimeType
          });
        }
      });
    }
    const a = report.audio[0];
    $('audioStatus').textContent = !audioWanted ? '声音已关闭'
      : audioPlayError ? '声音播放受阻：' + audioPlayError
      : !a ? '等待接收音频'
      : video.paused ? '音频已收到，播放暂停'
      : a.samples > 0 ? '已解码播放中'
      : '正在接收音频';
    await fetch('/api/playback-report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report) });
  } catch (e) {} finally {
    audioReportBusy = false;
  }
}
setInterval(reportAudioPlayback, 3000);

// Count this page's received audio/video RTP payload plus RTP headers, plus live FPS & RTT.
const networkCounters = new WeakMap();
let networkBytes = 0, networkLastBytes = 0, networkLastTime = performance.now(), networkBusy = false;
let liveFps = null, liveRttMs = null;

async function sampleNetwork(peer) {
  if (!peer) return false;
  try {
    const stats = await peer.getStats();
    let counters = networkCounters.get(peer);
    if (!counters) { counters = new Map(); networkCounters.set(peer, counters); }
    let fps = null, rtt = null, videoJitter = null;
    stats.forEach(s => {
      if (s.type === 'candidate-pair' && (s.nominated || s.state === 'succeeded') && typeof s.currentRoundTripTime === 'number') {
        rtt = Math.round(s.currentRoundTripTime * 1000);
      }
      if (s.type !== 'inbound-rtp' || s.isRemote || !['audio', 'video'].includes(s.kind || s.mediaType)) return;
      if ((s.kind || s.mediaType) === 'video') {
        if (typeof s.framesPerSecond === 'number') fps = Math.round(s.framesPerSecond);
        if (typeof s.jitter === 'number') videoJitter = Math.round(s.jitter * 1000);
      }
      const bytes = (Number(s.bytesReceived) || 0) + (Number(s.headerBytesReceived) || 0);
      const previous = counters.get(s.id) || 0;
      if (bytes > previous) { networkBytes += bytes - previous; counters.set(s.id, bytes); }
    });
    liveFps = fps;
    liveRttMs = rtt !== null ? rtt : videoJitter;
    return true;
  } catch (e) { return false; }
}

function formatNetworkBytes(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + ' GB';
  return (bytes / 1e6).toFixed(2) + ' MB';
}

async function updateNetworkOverlay() {
  if (networkBusy) return;
  networkBusy = true;
  try {
    const available = await sampleNetwork(pc), now = performance.now();
    const seconds = Math.max((now - networkLastTime) / 1000, 0.001);
    const mbps = (networkBytes - networkLastBytes) * 8 / seconds / 1e6;
    const rateText = available ? mbps.toFixed(2) + ' Mbps' : '— Mbps';
    const totalText = formatNetworkBytes(networkBytes);
    const state = mbps > 0 ? 'receiving' : 'waiting';
    $('networkRate').textContent = rateText;
    $('networkTotal').textContent = totalText;
    if ($('networkOverlay')?.dataset) $('networkOverlay').dataset.state = state;
    if ($('statusRate')) $('statusRate').textContent = rateText;
    if ($('statusTotal')) $('statusTotal').textContent = totalText;
    if ($('teleDot')?.dataset) $('teleDot').dataset.state = state;
    if ($('teleFps') && available && liveFps !== null) $('teleFps').textContent = `${liveFps} fps`;
    if ($('teleRtt')) $('teleRtt').textContent = available && liveRttMs !== null ? `${liveRttMs} ms` : '— ms';
    networkLastBytes = networkBytes;
    networkLastTime = now;
  } finally {
    networkBusy = false;
  }
}
setInterval(updateNetworkOverlay, 1000);

// Snapshot download (/api/snapshot)
async function triggerSnapshot(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/snapshot');
    if (!res.ok) throw Error(`截图不可用 (${res.status})`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    a.href = url;
    a.download = `edgeai-kvm-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify('已保存当前无损 JPEG 截图。');
  } catch (e) {
    notify(`截图失败：${e.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}
for (const id of ['snapshotBtn', 'screenSnapshot']) {
  const b = $(id);
  if (b) b.onclick = () => triggerSnapshot(b);
}

// AI Coordinate Grid Overlay + Live Crosshair & Pixel/HID Readout
function videoRenderBox() {
  const sw = stage.clientWidth || 0, sh = stage.clientHeight || 0;
  const vw = video.videoWidth || 1920, vh = video.videoHeight || 1080;
  if (stage.classList?.contains?.('fit-actual') && typeof video.getBoundingClientRect === 'function' && typeof stage.getBoundingClientRect === 'function') {
    const sr = stage.getBoundingClientRect(), vr = video.getBoundingClientRect();
    if (vr.width > 0 && vr.height > 0) {
      return { sw, sh, vw, vh, ox: vr.left - sr.left, oy: vr.top - sr.top, cw: vr.width, ch: vr.height };
    }
  }
  const ratio = vw / vh;
  const cover = stage.classList?.contains?.('fit-cover');
  let cw, ch;
  if (cover) {
    cw = Math.max(sw, sh * ratio);
    ch = cw / ratio;
  } else {
    cw = Math.min(sw, sh * ratio);
    ch = cw / ratio;
  }
  return { sw, sh, vw, vh, ox: (sw - cw) / 2, oy: (sh - ch) / 2, cw, ch };
}

function renderCoordGrid() {
  const canvas = $('coordGrid');
  if (!canvas || !coordGridEnabled || typeof canvas.getContext !== 'function') return;
  const { sw, sh, vw, vh, ox, oy, cw, ch } = videoRenderBox();
  if (!sw || !sh) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(sw * dpr);
  canvas.height = Math.round(sh * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, sw, sh);

  const step = vw >= 2000 ? 320 : 240;
  ctx.strokeStyle = 'rgba(62, 207, 156, 0.24)';
  ctx.lineWidth = 1;
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  ctx.beginPath();
  for (let px = 0; px <= vw; px += step) {
    const x = Math.round(ox + (px / vw) * cw) + 0.5;
    ctx.moveTo(x, oy);
    ctx.lineTo(x, oy + ch);
  }
  for (let py = 0; py <= vh; py += step) {
    const y = Math.round(oy + (py / vh) * ch) + 0.5;
    ctx.moveTo(ox, y);
    ctx.lineTo(ox + cw, y);
  }
  ctx.stroke();

  ctx.strokeStyle = 'rgba(62, 207, 156, 0.5)';
  ctx.strokeRect(ox + 0.5, oy + 0.5, cw - 1, ch - 1);

  for (let px = step; px < vw; px += step) {
    const x = ox + (px / vw) * cw;
    ctx.fillStyle = 'rgba(10, 14, 20, 0.72)';
    ctx.fillRect(x - 16, Math.max(4, oy + 4), 32, 15);
    ctx.fillStyle = '#9bf0d1';
    ctx.textAlign = 'center';
    ctx.fillText(String(px), x, Math.max(15, oy + 15));
  }
  for (let py = step; py < vh; py += step) {
    const y = oy + (py / vh) * ch;
    ctx.fillStyle = 'rgba(10, 14, 20, 0.72)';
    ctx.fillRect(Math.max(4, ox + 4), y - 7, 34, 15);
    ctx.fillStyle = '#9bf0d1';
    ctx.textAlign = 'left';
    ctx.fillText(String(py), Math.max(7, ox + 7), y + 4);
  }

  if (gridHover) {
    const { sx, sy } = gridHover;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(240, 180, 41, 0.75)';
    ctx.beginPath();
    ctx.moveTo(sx + 0.5, oy);
    ctx.lineTo(sx + 0.5, oy + ch);
    ctx.moveTo(ox, sy + 0.5);
    ctx.lineTo(ox + cw, sy + 0.5);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = '#f0b429';
    ctx.beginPath();
    ctx.arc(sx, sy, 3, 0, Math.PI * 2);
    ctx.fill();
  }
}

if (stage && typeof stage.addEventListener === 'function') {
  stage.addEventListener('pointermove', e => {
    if (!coordGridEnabled || document.pointerLockElement === stage) return;
    const r = stage.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const { vw, vh, ox, oy, cw, ch } = videoRenderBox();
    const nx = (sx - ox) / cw, ny = (sy - oy) / ch;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) {
      gridHover = null;
      if ($('coordHud')) $('coordHud').hidden = true;
      renderCoordGrid();
      return;
    }
    const px = Math.round(nx * vw), py = Math.round(ny * vh);
    const hx = Math.round(nx * 32767), hy = Math.round(ny * 32767);
    gridHover = { sx, sy, px, py, hx, hy };
    if ($('coordHud')) {
      $('coordHud').hidden = false;
      $('coordPx').textContent = `${px}, ${py}`;
      $('coordHid').textContent = `${hx}, ${hy}`;
    }
    renderCoordGrid();
  });

  stage.addEventListener('pointerleave', () => {
    if (!coordGridEnabled) return;
    gridHover = null;
    if ($('coordHud')) $('coordHud').hidden = true;
    renderCoordGrid();
  });

  stage.addEventListener('contextmenu', e => {
    if (!coordGridEnabled || !gridHover || document.pointerLockElement === stage) return;
    e.preventDefault();
    const txt = `${gridHover.px}, ${gridHover.py}`;
    navigator.clipboard?.writeText?.(txt).then(() => {
      notify(`已复制原生坐标 (${txt}) · HID (${gridHover.hx}, ${gridHover.hy})`);
    }).catch(() => {
      notify(`当前坐标 (${txt}) · HID (${gridHover.hx}, ${gridHover.hy})`);
    });
  });
}

if ($('gridToggle')) {
  $('gridToggle').onclick = () => {
    coordGridEnabled = !coordGridEnabled;
    $('gridToggle').setAttribute('aria-pressed', String(coordGridEnabled));
    if ($('coordGrid')) $('coordGrid').hidden = !coordGridEnabled;
    if (!coordGridEnabled) {
      gridHover = null;
      if ($('coordHud')) $('coordHud').hidden = true;
      notify('已关闭 AI 坐标网格。');
    } else {
      renderCoordGrid();
      notify('已开启 AI 坐标网格（悬停读数，右键复制坐标）。');
    }
  };
}
window.addEventListener('resize', renderCoordGrid);
if (stage && typeof stage.addEventListener === 'function') {
  stage.addEventListener('scroll', renderCoordGrid);
}

// Optional external physical display toggle (enabled only when settings.display_hook is configured).
let physicalDisplayOn = null, kvmDisplayOn = null, displayMode = 'unknown', physicalDisplayBusy = false, displayHookEnabled = false;
let preferredPhysicalMode = 'clone';
try {
  const saved = localStorage.getItem('edgeai_kvm_physical_mode');
  if (saved === 'clone' || saved === 'monitor') preferredPhysicalMode = saved;
} catch (e) {}
const physicalDisplayButtons = ['physicalDisplay', 'screenPhysicalDisplay'];

function setDisplayButtonsVisible(visible) {
  for (const id of physicalDisplayButtons) {
    const b = $(id);
    if (b) b.hidden = !visible;
  }
  if ($('displayModeCard')) $('displayModeCard').hidden = !visible;
}

function renderPhysicalDisplay() {
  let label = '物理屏：待检查', pressed = 'false', tip = '点击查询或切换目标主机物理显示器状态';
  let statusText = '正在检查…', activeModeKey = '';
  if (physicalDisplayBusy) {
    label = '物理屏：切换中…';
    statusText = '正在切换显示输出…';
  } else if (physicalDisplayOn === true && kvmDisplayOn === true) {
    label = '物理屏：双屏镜像';
    pressed = 'true';
    activeModeKey = 'clone';
    statusText = '双屏镜像（物理屏 + KVM 同步）';
    tip = '当前为双屏镜像同步输出，点击熄灭物理屏并切回仅 KVM';
  } else if (physicalDisplayOn === true) {
    label = '物理屏：仅物理屏';
    pressed = 'true';
    activeModeKey = 'monitor';
    statusText = '仅物理屏（IP-KVM 视频已暂停）';
    tip = '当前仅物理显示器亮屏，点击熄灭物理屏并切回仅 KVM 输出';
  } else if (physicalDisplayOn === false) {
    label = '物理屏：已熄屏';
    pressed = 'false';
    activeModeKey = 'kvm';
    statusText = '仅 KVM 输出（物理屏已熄屏）';
    tip = preferredPhysicalMode === 'clone'
      ? '当前仅 KVM 输出，点击开启双屏镜像（可在右侧设置中选择仅物理屏）'
      : '当前仅 KVM 输出，点击点亮物理显示器（可在右侧设置中切换双屏镜像）';
  } else {
    statusText = '未获取状态（点击刷新）';
  }

  const topBtn = $('physicalDisplay');
  if (topBtn) {
    topBtn.disabled = physicalDisplayBusy;
    topBtn.setAttribute('aria-pressed', pressed);
    topBtn.title = tip;
    if (topBtn.dataset) topBtn.dataset.tip = label;
    if ($('physicalDisplayText')) $('physicalDisplayText').textContent = label;
    else topBtn.textContent = label;
  }
  const screenBtn = $('screenPhysicalDisplay');
  if (screenBtn) {
    screenBtn.disabled = physicalDisplayBusy;
    screenBtn.setAttribute('aria-pressed', pressed);
    screenBtn.title = tip;
    screenBtn.textContent = label;
  }
  if ($('displayModeStatus')) $('displayModeStatus').textContent = statusText;
  if ($('refreshDisplayBtn')) $('refreshDisplayBtn').disabled = physicalDisplayBusy;
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('#displayModeSegment .seg-btn').forEach(btn => {
      btn.disabled = physicalDisplayBusy;
      btn.classList?.toggle?.('active', btn.dataset?.mode === activeModeKey);
    });
  }
}

async function refreshPhysicalDisplay() {
  if (!displayHookEnabled || physicalDisplayBusy) return;
  physicalDisplayBusy = true;
  renderPhysicalDisplay();
  try {
    const res = await fetch('/api/display');
    const data = await res.json();
    if (res.ok && data.ok) {
      physicalDisplayOn = Boolean(data.physicalOn);
      kvmDisplayOn = data.kvmOn !== undefined ? Boolean(data.kvmOn) : !physicalDisplayOn;
      displayMode = data.mode || (physicalDisplayOn && kvmDisplayOn ? 'dual' : physicalDisplayOn ? 'monitor' : 'kvm');
    } else {
      physicalDisplayOn = null; kvmDisplayOn = null; displayMode = 'unknown';
    }
  } catch (e) { physicalDisplayOn = null; kvmDisplayOn = null; displayMode = 'unknown'; }
  finally { physicalDisplayBusy = false; renderPhysicalDisplay(); }
}

async function setDisplayMode(nextMode) {
  if (!displayHookEnabled || physicalDisplayBusy) return;
  if (nextMode === 'clone' || nextMode === 'monitor') {
    preferredPhysicalMode = nextMode;
    try { localStorage.setItem('edgeai_kvm_physical_mode', nextMode); } catch (e) {}
  }
  physicalDisplayBusy = true;
  renderPhysicalDisplay();
  const pendingMsg = nextMode === 'kvm'
    ? '正在熄灭物理显示器并切回仅 KVM…'
    : nextMode === 'clone'
      ? '正在切换为双屏镜像（物理屏 + KVM 同步）…'
      : '正在切换为仅物理显示器输出…';
  notify(pendingMsg);
  try {
    const res = await fetch('/api/display', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: nextMode }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw Error(data.message || `切换失败 (${res.status})`);
    physicalDisplayOn = Boolean(data.physicalOn);
    kvmDisplayOn = data.kvmOn !== undefined ? Boolean(data.kvmOn) : !physicalDisplayOn;
    displayMode = data.mode || nextMode;
    if (physicalDisplayOn && kvmDisplayOn) {
      notify('已切换为双屏镜像：物理屏与 IP-KVM 同步显示。');
      if ($('overlayReconnect')) $('overlayReconnect').textContent = '立即重连';
      setTimeout(connectVideo, 800);
    } else if (physicalDisplayOn) {
      notify('已切换为仅物理屏输出（IP-KVM 视频暂停，随时可切回）。');
      $('videoState').textContent = '已切至物理屏';
      if (typeof setPillTone === 'function') setPillTone('videoPill', 'warn');
      setStageOverlay(true, '当前画面已切换至物理显示器', '目标主机已暂停向 IP-KVM 输出视频；点击下方按钮或左侧栏“物理屏”可随时切回。');
      if ($('overlayReconnect')) $('overlayReconnect').textContent = '切回 KVM 画面';
    } else {
      notify('物理显示器已熄屏，画面已切回仅 KVM 输出。');
      if ($('overlayReconnect')) $('overlayReconnect').textContent = '立即重连';
      setTimeout(connectVideo, 800);
    }
  } catch (e) {
    notify(`物理屏切换失败：${e.message}`);
  } finally {
    physicalDisplayBusy = false;
    renderPhysicalDisplay();
  }
}

async function togglePhysicalDisplay() {
  if (!displayHookEnabled || physicalDisplayBusy) return;
  if (physicalDisplayOn === null) { await refreshPhysicalDisplay(); return; }
  await setDisplayMode(physicalDisplayOn ? 'kvm' : preferredPhysicalMode);
}

for (const id of physicalDisplayButtons) {
  const b = $(id);
  if (b) b.onclick = togglePhysicalDisplay;
}
if ($('refreshDisplayBtn')) $('refreshDisplayBtn').onclick = refreshPhysicalDisplay;
if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('#displayModeSegment .seg-btn').forEach(btn => {
    btn.onclick = () => setDisplayMode(btn.dataset.mode);
  });
}

// Styled Password Login Modal (with visibility toggle & error shake)
if ($('togglePassword') && $('loginPassword')) {
  $('togglePassword').onclick = () => {
    const input = $('loginPassword');
    input.type = input.type === 'password' ? 'text' : 'password';
    input.focus?.();
  };
}

function showLoginModal(onSuccess) {
  const modal = $('loginModal'), card = $('loginCard'), form = $('loginForm'), input = $('loginPassword'), err = $('loginError'), submit = $('loginSubmit');
  if (!modal || !form) return;
  modal.hidden = false;
  if (err) { err.hidden = true; err.textContent = ''; }
  if (input) { input.value = ''; input.type = 'password'; setTimeout(() => input.focus?.(), 30); }
  const triggerShake = () => {
    if (!card?.classList?.remove) return;
    card.classList.remove('shake');
    void card.offsetWidth;
    card.classList.add('shake');
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (!input.value) return;
    submit.disabled = true;
    if (err) err.hidden = true;
    try {
      const login = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: input.value })
      });
      if (!login.ok) {
        const msg = login.status === 429 ? '尝试次数过多，请 1 分钟后再试。' : '密码错误，请重新输入。';
        if (err) { err.textContent = msg; err.hidden = false; }
        triggerShake();
        input.select?.();
        return;
      }
      modal.hidden = true;
      onSuccess();
    } catch (ex) {
      if (err) { err.textContent = '网络请求失败，请检查连接后重试。'; err.hidden = false; }
      triggerShake();
    } finally {
      submit.disabled = false;
    }
  };
}

(async function initClientFeatures() {
  try {
    const res = await fetch('/api/client-config');
    if (!res.ok) return;
    const cfg = await res.json();
    const tag = $('authTag');
    if (tag) tag.textContent = cfg.authRequired ? '密码保护' : '局域网免密';
    const activateFeatures = () => {
      displayHookEnabled = Boolean(cfg.displayHookEnabled);
      window.clipboardSyncEnabled = cfg.clipboardEnabled !== false;
      if (typeof updatePasteSendState === 'function') updatePasteSendState();
      setDisplayButtonsVisible(displayHookEnabled);
      if (displayHookEnabled) { renderPhysicalDisplay(); refreshPhysicalDisplay(); }
      pollVideoSettings();
      if (typeof updateStatus === 'function') updateStatus();
      connectVideo();
    };
    if (cfg.authRequired && !cfg.authenticated) {
      showLoginModal(activateFeatures);
      return;
    }
    displayHookEnabled = Boolean(cfg.displayHookEnabled);
    window.clipboardSyncEnabled = cfg.clipboardEnabled !== false;
    if (typeof updatePasteSendState === 'function') updatePasteSendState();
    setDisplayButtonsVisible(displayHookEnabled);
    if (displayHookEnabled) { renderPhysicalDisplay(); refreshPhysicalDisplay(); }
  } catch (e) {}
})();
