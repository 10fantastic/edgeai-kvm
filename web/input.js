'use strict';
let socket = null, heartbeat = null, loggedIn = false, controlActive = false, pointerLocked = false, automationBusy = false, remoteControllerBusy = false;
let keys = new Set(), mods = 0, buttons = 0, dx = 0, dy = 0, wheel = 0;
let mouseMode = 'absolute', cursorStyle = 'default', invertWheel = false;
let autoControl = true, clipboardAutoSync = true;
let wantControl = false, userReleased = false, autoControlAttempted = false;
let lastSyncedClipboard = '', lastSyncedAt = 0, remotePullTimer = null, pendingPasteTimer = null, pendingLocalPaste = false;
let lastShiftBit = 2, lastCtrlBit = 1, lastAltBit = 4, lastMetaBit = 8;
let pasteModalOpen = false, pasteDelayMs = 35;
let aiHudEnabled = true;

if (typeof localStorage !== 'undefined') {
  try {
    const sm = localStorage.getItem('edgeai_kvm_mouse_mode');
    if (sm === 'absolute' || sm === 'relative') mouseMode = sm;
    const sc = localStorage.getItem('edgeai_kvm_cursor_style');
    if (sc === 'default' || sc === 'crosshair' || sc === 'none') cursorStyle = sc;
    invertWheel = localStorage.getItem('edgeai_kvm_invert_wheel') === '1';
    const ac = localStorage.getItem('edgeai_kvm_auto_control');
    if (ac === '0') autoControl = false;
    const cs = localStorage.getItem('edgeai_kvm_clipboard_sync');
    if (cs === '0') clipboardAutoSync = false;
    const sd = Number(localStorage.getItem('edgeai_kvm_paste_delay'));
    if (sd === 15 || sd === 35 || sd === 60) pasteDelayMs = sd;
    const ah = localStorage.getItem('edgeai_kvm_ai_hud');
    if (ah === '0') aiHudEnabled = false;
  } catch (e) {}
}

function send(data) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}

function neutral() {
  if (typeof resetScreenMouse === 'function') resetScreenMouse();
  if (typeof clearVkbModifiers === 'function') clearVkbModifiers(false);
  keys.clear();
  mods = buttons = dx = dy = wheel = 0;
  resetTyping();
  send({ type: 'release' });
}

function refreshInputPill() {
  if (controlActive && pointerLocked) {
    $('inputState').textContent = '鼠标已锁定';
    if (typeof setPillTone === 'function') setPillTone('inputPill', 'ok');
  } else if (controlActive) {
    $('inputState').textContent = mouseMode === 'absolute' ? '无缝操控中' : '已接管控制';
    if (typeof setPillTone === 'function') setPillTone('inputPill', 'ok');
  } else if (automationBusy) {
    $('inputState').textContent = 'AI 操控中';
    if (typeof setPillTone === 'function') setPillTone('inputPill', 'ai');
  } else if (remoteControllerBusy) {
    $('inputState').textContent = '其他窗口占用';
    if (typeof setPillTone === 'function') setPillTone('inputPill', 'warn');
  } else {
    $('inputState').textContent = '只读观看';
    if (typeof setPillTone === 'function') setPillTone('inputPill', 'muted');
  }
  if ($('aiBadge')) $('aiBadge').hidden = !automationBusy;
}

function applyMousePreferences() {
  const isAbs = mouseMode === 'absolute';
  stage.classList.toggle('mouse-absolute', isAbs);
  stage.classList.toggle('cursor-crosshair', isAbs && cursorStyle === 'crosshair');
  stage.classList.toggle('cursor-none', isAbs && cursorStyle === 'none');
  const label = isAbs ? '鼠标：无缝' : '鼠标：锁定';
  const tip = isAbs ? '鼠标：绝对无缝（点击切相对锁定）' : '鼠标：相对锁定（点击切绝对无缝）';
  if ($('mouseModeToggle')) {
    $('mouseModeToggle').setAttribute('aria-pressed', String(!isAbs));
    if ($('mouseModeToggle').dataset) $('mouseModeToggle').dataset.tip = isAbs ? '鼠标：绝对无缝' : '鼠标：相对锁定';
    if (!$('sidebar')?.classList?.contains?.('collapsed')) $('mouseModeToggle').title = tip;
  }
  if ($('mouseModeText')) $('mouseModeText').textContent = label;
  if ($('screenMouseMode')) {
    $('screenMouseMode').textContent = label;
    $('screenMouseMode').setAttribute('aria-pressed', String(!isAbs));
  }
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('#mouseModeSegment .seg-btn').forEach(b => {
      b.classList?.toggle?.('active', b.dataset?.mouseMode === mouseMode);
    });
    document.querySelectorAll('#cursorStyleSegment .seg-btn').forEach(b => {
      b.classList?.toggle?.('active', b.dataset?.cursor === cursorStyle);
    });
  }
  if ($('invertWheelToggle')) {
    $('invertWheelToggle').textContent = invertWheel ? '已开启' : '已关闭';
    $('invertWheelToggle').setAttribute('aria-pressed', String(invertWheel));
  }
  if ($('autoControlToggle')) {
    $('autoControlToggle').textContent = autoControl ? '已开启' : '已关闭';
    $('autoControlToggle').setAttribute('aria-pressed', String(autoControl));
  }
  if ($('clipboardSyncToggle')) {
    $('clipboardSyncToggle').textContent = clipboardAutoSync ? '已开启' : '已关闭';
    $('clipboardSyncToggle').setAttribute('aria-pressed', String(clipboardAutoSync));
  }
  refreshInputPill();
}

function setMouseMode(next, announce = true) {
  mouseMode = next === 'relative' ? 'relative' : 'absolute';
  if (mouseMode === 'absolute' && document.pointerLockElement) {
    document.exitPointerLock();
  }
  if (typeof localStorage !== 'undefined') {
    try { localStorage.setItem('edgeai_kvm_mouse_mode', mouseMode); } catch (e) {}
  }
  applyMousePreferences();
  if (announce) {
    notify(mouseMode === 'absolute'
      ? '已切换为绝对无缝鼠标：移入画面即可直接操控。'
      : '已切换为相对锁定鼠标：点击画面锁定指针，按 Esc 退出。');
  }
}

function uiControl(enabled) {
  controlActive = enabled;
  if (!enabled) {
    pointerLocked = false;
    stage.classList.toggle('locked', false);
  }
  stage.classList.toggle('control', enabled);
  $('release').disabled = !enabled;
  $('release').hidden = !enabled;
  $('cad').disabled = !enabled;
  if ($('macroReleaseKeys')) $('macroReleaseKeys').disabled = !enabled;
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('.combo-item').forEach(b => { b.disabled = !enabled; });
  }
  $('control').disabled = !loggedIn || !usbReady || enabled;
  $('control').hidden = enabled;
  if ($('pasteControlWarn')) $('pasteControlWarn').hidden = enabled;
  if ($('pasteTakeControl')) $('pasteTakeControl').disabled = !loggedIn || !usbReady || enabled;
  if ($('vkbNoControl')) $('vkbNoControl').hidden = enabled;
  if ($('vkbTakeControl')) $('vkbTakeControl').disabled = !loggedIn || !usbReady || enabled;
  if (typeof updatePasteSendState === 'function') updatePasteSendState();
  refreshInputPill();
  updateScreenControl();
}

function stop(manual = false) {
  if (manual) {
    userReleased = true;
    wantControl = false;
  }
  neutral();
  if (document.pointerLockElement) document.exitPointerLock();
  if (socket) {
    const closing = socket;
    socket = null;
    try { closing.close(); } catch (e) {}
  }
  clearInterval(heartbeat);
  uiControl(false);
}

let usbReady = true, statusPollTimer = null, aiRecentUntil = 0;
let aiTraceItems = [], aiLastSeq = 0, aiHudFrame = 0, aiKeyTimer = null;
const AI_HUD_TTL_MS = 4500;

function formatAiKey(modsMask, usage) {
  const parts = [];
  if (modsMask & 17) parts.push('Ctrl');
  if (modsMask & 34) parts.push('Shift');
  if (modsMask & 68) parts.push('Alt');
  if (modsMask & 136) parts.push('Win');
  let name = '';
  if (usage >= 4 && usage <= 29) name = String.fromCharCode(65 + usage - 4);
  else if (usage >= 30 && usage <= 38) name = String(usage - 29);
  else if (usage === 39) name = '0';
  else if (usage >= 58 && usage <= 69) name = `F${usage - 57}`;
  else {
    const special = {
      40: 'Enter', 41: 'Esc', 42: 'Backspace', 43: 'Tab', 44: 'Space',
      45: '-', 46: '=', 47: '[', 48: ']', 49: '\\', 51: ';', 52: "'", 53: '`',
      54: ',', 55: '.', 56: '/', 57: 'CapsLock', 70: 'PrtSc', 73: 'Ins',
      74: 'Home', 75: 'PgUp', 76: 'Del', 77: 'End', 78: 'PgDn',
      79: '→', 80: '←', 81: '↓', 82: '↑'
    };
    name = special[usage] || (usage ? `Key#${usage}` : '');
  }
  if (name) parts.push(name);
  return parts.join(' + ') || 'Key';
}

function clearAiHudCanvas() {
  if (aiHudFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(aiHudFrame);
  aiHudFrame = 0;
  const canvas = $('aiHudCanvas');
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width || 0, canvas.height || 0);
}

function renderAiHud() {
  aiHudFrame = 0;
  const canvas = $('aiHudCanvas');
  if (!aiHudEnabled || !canvas || typeof canvas.getContext !== 'function') {
    clearAiHudCanvas();
    return;
  }
  const now = performance.now();
  aiTraceItems = aiTraceItems.filter(item => now - item.receivedAt < AI_HUD_TTL_MS);
  if (aiTraceItems.length === 0) {
    clearAiHudCanvas();
    return;
  }
  const box = typeof videoRenderBox === 'function'
    ? videoRenderBox()
    : { sw: stage.clientWidth || 0, sh: stage.clientHeight || 0, vw: video.videoWidth || 1920, vh: video.videoHeight || 1080, ox: 0, oy: 0, cw: stage.clientWidth || 0, ch: stage.clientHeight || 0 };
  if (!box.sw || !box.sh) return;
  const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
  const tw = Math.round(box.sw * dpr), th = Math.round(box.sh * dpr);
  if (canvas.width !== tw || canvas.height !== th) {
    canvas.width = tw;
    canvas.height = th;
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, box.sw, box.sh);

  const pts = aiTraceItems.map(item => ({
    ...item,
    sx: box.ox + item.nx * box.cw,
    sy: box.oy + item.ny * box.ch,
    age: (now - item.receivedAt) / AI_HUD_TTL_MS
  }));

  // Draw glowing trajectory polyline connecting consecutive AI cursor points
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const alpha = Math.max(0, 1 - b.age) * 0.65;
    if (alpha <= 0.02) continue;
    ctx.save();
    ctx.strokeStyle = `rgba(240, 180, 41, ${alpha.toFixed(3)})`;
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(a.sx, a.sy);
    ctx.lineTo(b.sx, b.sy);
    ctx.stroke();
    ctx.restore();
  }

  // Draw ripples & labels for each action
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const fade = Math.max(0, 1 - p.age);
    if (fade <= 0.02) continue;
    const isLatest = i === pts.length - 1;
    const palette = p.kind === 'rclick'
      ? { rgb: '240, 101, 101', text: '#ffd0d0' }
      : p.kind === 'mclick'
        ? { rgb: '62, 207, 156', text: '#c2f7e4' }
        : { rgb: '240, 180, 41', text: '#ffe6a3' };

    if (p.kind === 'move') {
      ctx.fillStyle = `rgba(${palette.rgb}, ${(fade * (isLatest ? 0.9 : 0.45)).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, isLatest ? 4 : 2.5, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }

    // Expanding double-ring ripple for clicks & wheel
    const expand = Math.min(1, (now - p.receivedAt) / 650);
    const r1 = 8 + expand * 24;
    const r2 = 5 + expand * 13;
    ctx.strokeStyle = `rgba(${palette.rgb}, ${(fade * (1 - expand * 0.55) * 0.9).toFixed(3)})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(p.sx, p.sy, r1, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = `rgba(${palette.rgb}, ${(fade * 0.85).toFixed(3)})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(p.sx, p.sy, r2, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = `rgba(${palette.rgb}, ${fade.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(p.sx, p.sy, 4, 0, Math.PI * 2);
    ctx.fill();

    // Floating coordinate tag on latest 3 click/wheel actions
    if (i >= pts.length - 3 && p.label) {
      const twLabel = ctx.measureText(p.label).width + 14;
      const thLabel = 20;
      const lx = Math.min(Math.max(8, p.sx + 12), Math.max(8, box.sw - twLabel - 8));
      const ly = Math.max(8, p.sy - 26);
      ctx.save();
      ctx.globalAlpha = fade;
      ctx.fillStyle = 'rgba(11, 15, 23, 0.88)';
      ctx.strokeStyle = `rgba(${palette.rgb}, 0.65)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') ctx.roundRect(lx, ly, twLabel, thLabel, 6);
      else ctx.rect(lx, ly, twLabel, thLabel);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = palette.text;
      ctx.textBaseline = 'middle';
      ctx.fillText(p.label, lx + 7, ly + thLabel / 2 + 0.5);
      ctx.restore();
    }
  }
  ctx.restore();

  if (typeof requestAnimationFrame === 'function') {
    aiHudFrame = requestAnimationFrame(renderAiHud);
  }
}

function scheduleAiHudRender() {
  if (!aiHudEnabled || aiHudFrame || typeof requestAnimationFrame !== 'function') return;
  aiHudFrame = requestAnimationFrame(renderAiHud);
}

function showAiKeyHud(label) {
  const el = $('aiKeyHud');
  if (!el || !aiHudEnabled) return;
  el.textContent = `⌨ AI 按键 · ${label}`;
  el.hidden = false;
  clearTimeout(aiKeyTimer);
  aiKeyTimer = setTimeout(() => { el.hidden = true; }, 1800);
}

function ingestAiTrace(list) {
  if (!Array.isArray(list) || list.length === 0) return;
  const vw = video.videoWidth || 1920, vh = video.videoHeight || 1080;
  const nowPerf = performance.now();
  let added = false, latestSummary = '';
  for (const ev of list) {
    const seq = Number(ev.seq) || 0;
    if (seq <= aiLastSeq) continue;
    aiLastSeq = seq;
    aiRecentUntil = Date.now() + 3000;
    if (ev.kind === 'key') {
      const kLabel = formatAiKey(Number(ev.mods) || 0, Number(ev.key) || 0);
      latestSummary = `按键 ${kLabel}`;
      showAiKeyHud(kLabel);
      continue;
    }
    if (typeof ev.x === 'number' && typeof ev.y === 'number') {
      const nx = Math.max(0, Math.min(1, ev.x / 32767));
      const ny = Math.max(0, Math.min(1, ev.y / 32767));
      const px = Math.round(nx * vw), py = Math.round(ny * vh);
      const kindText = ev.kind === 'click' ? '左键'
        : ev.kind === 'rclick' ? '右键'
        : ev.kind === 'mclick' ? '中键'
        : ev.kind === 'wheel' ? (ev.wheel > 0 ? '滚轮 ↑' : '滚轮 ↓')
        : '移动';
      const label = `${kindText} (${px}, ${py})`;
      latestSummary = label;
      aiTraceItems.push({ seq, kind: ev.kind, nx, ny, px, py, wheel: ev.wheel || 0, label, receivedAt: nowPerf });
      if (aiTraceItems.length > 24) aiTraceItems.shift();
      added = true;
    }
  }
  if (latestSummary && $('aiBadgeAction')) {
    $('aiBadgeAction').textContent = latestSummary;
    $('aiBadgeAction').hidden = false;
  }
  if (added) scheduleAiHudRender();
}

function refreshAiHudToggleUI() {
  const btn = $('aiHudToggle');
  if (btn) {
    btn.textContent = aiHudEnabled ? '已开启' : '已关闭';
    btn.setAttribute('aria-pressed', String(aiHudEnabled));
  }
  if ($('aiHudCanvas')) $('aiHudCanvas').hidden = !aiHudEnabled;
  if (!aiHudEnabled) {
    clearAiHudCanvas();
    if ($('aiKeyHud')) $('aiKeyHud').hidden = true;
  }
}

if ($('aiHudToggle')) {
  refreshAiHudToggleUI();
  $('aiHudToggle').onclick = () => {
    aiHudEnabled = !aiHudEnabled;
    if (typeof localStorage !== 'undefined') {
      try { localStorage.setItem('edgeai_kvm_ai_hud', aiHudEnabled ? '1' : '0'); } catch (e) {}
    }
    refreshAiHudToggleUI();
    notify(aiHudEnabled ? '已开启 AI 操控点击轨迹 HUD。' : '已关闭 AI 操控点击轨迹 HUD。');
  };
}

if ($('aiAbortBtn')) {
  $('aiAbortBtn').onclick = async e => {
    e?.stopPropagation?.();
    const btn = $('aiAbortBtn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/automation/cancel', { method: 'POST' });
      if (!res.ok) throw Error(`中断失败 (${res.status})`);
      automationBusy = false;
      refreshInputPill();
      notify('已中断 AI 操控，正在为您接管键鼠…');
      await updateStatus();
      if (!socket && !$('control').disabled) $('control').click();
    } catch (err) {
      notify(`中断 AI 操控失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  };
}

function scheduleStatusPoll() {
  clearTimeout(statusPollTimer);
  const delay = (automationBusy || Date.now() < aiRecentUntil) ? 250 : 1500;
  statusPollTimer = setTimeout(updateStatus, delay);
}

async function updateStatus() {
  clearTimeout(statusPollTimer);
  try {
    const r = await fetch('/api/status');
    if (r.status === 401) {
      loggedIn = false;
      $('control').disabled = true;
      updateScreenControl();
      $('usbState').textContent = '需要验证';
      if (typeof setPillTone === 'function') setPillTone('usbPill', 'warn');
      return;
    }
    if (!r.ok) return;
    const s = await r.json();
    loggedIn = true;
    usbReady = s.usbReady !== false;
    automationBusy = Boolean(s.automationBusy);
    remoteControllerBusy = Boolean(s.controller) && !controlActive && !automationBusy;
    if (Array.isArray(s.aiTrace)) ingestAiTrace(s.aiTrace);
    if (!automationBusy && $('aiBadgeAction') && Date.now() >= aiRecentUntil) {
      $('aiBadgeAction').hidden = true;
    }
    $('usbState').textContent = usbReady ? 'USB 已连接' : 'USB 已断开';
    if (typeof setPillTone === 'function') setPillTone('usbPill', usbReady ? 'ok' : 'danger');
    $('control').disabled = !usbReady || socket !== null;
    if (s.video && $('teleRes') && (!video.videoWidth || !video.videoHeight)) {
      if (typeof s.video === 'string') $('teleRes').textContent = s.video;
      else if (s.video.width && s.video.height) {
        $('teleRes').textContent = `${s.video.width}×${s.video.height}`;
      }
    }
    if (s.video && typeof s.video === 'object' && s.video.fps && $('teleFps') && $('teleFps').textContent === '— fps') {
      $('teleFps').textContent = `${s.video.fps} fps`;
    }
    refreshInputPill();
    updateScreenControl();
    if (loggedIn && usbReady && !automationBusy && !s.controller && !socket && !userReleased) {
      if (wantControl) {
        connectControl(true);
      } else if (autoControl && !autoControlAttempted) {
        autoControlAttempted = true;
        connectControl(true);
      }
    }
  } catch (e) {
    $('usbState').textContent = '控制重连中';
    if (typeof setPillTone === 'function') setPillTone('usbPill', 'warn');
  } finally {
    scheduleStatusPoll();
  }
}
updateStatus();

function connectControl(isAuto = false) {
  if (socket) return;
  if (!isAuto) {
    userReleased = false;
    wantControl = true;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsPath = isAuto ? '/ws' : '/ws?takeover=1';
  const connection = new WebSocket(`${proto}//${location.host}${wsPath}`);
  socket = connection;
  let opened = false;
  let connectTimer = setTimeout(() => {
    connectTimer = null;
    if (socket === connection && connection.readyState === 0) {
      try { connection.close(); } catch (e) {}
    }
  }, 6000);
  $('control').disabled = true;
  updateScreenControl();
  connection.onopen = () => {
    clearTimeout(connectTimer);
    connectTimer = null;
    if (socket !== connection) return;
    opened = true;
    remoteControllerBusy = false;
    userReleased = false;
    wantControl = true;
    uiControl(true);
    if (typeof document.activeElement?.blur === 'function' && document.activeElement !== stage) {
      const tag = document.activeElement.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') document.activeElement.blur();
    }
    stage.focus();
    notify(isAuto
      ? '已自动接管键鼠，切窗口保持接管，点“释放控制”可取消。'
      : (mouseMode === 'absolute'
        ? '已持续接管键鼠。移入画面即可操控，仅点“释放控制”后取消。'
        : '已接管键鼠。点击画面锁定鼠标，按 Esc 退出锁定。'), !isAuto);
    clearInterval(heartbeat);
    heartbeat = setInterval(() => send({ type: 'ping' }), 500);
  };
  connection.onclose = ev => {
    clearTimeout(connectTimer);
    connectTimer = null;
    if (socket !== connection) return;
    socket = null;
    clearInterval(heartbeat);
    neutral();
    uiControl(false);
    updateStatus();
    if (ev?.code === 4001) {
      userReleased = true;
      wantControl = false;
      notify('键鼠控制权已被其他窗口接管，如需恢复请点击“接管键鼠”。', false);
    } else if (!opened && automationBusy) {
      notify('AI 正在操控键鼠，请先点击“中断 AI 操控”后再接管。', false);
    } else if (!opened && remoteControllerBusy) {
      notify('其他窗口/浏览器正在占用控制权，请点击“接管键鼠”直接抢占。', false);
    } else if (!userReleased && wantControl) {
      notify('控制连接暂时中断，恢复后将自动重连…', false);
    } else {
      notify('控制已释放，需要时可再次点击“接管键鼠”。', false);
    }
    if (document.pointerLockElement) document.exitPointerLock();
  };
}
$('control').onclick = () => connectControl(false);
$('release').onclick = () => {
  stop(true);
  notify('已手动释放键鼠控制权。');
};

stage.onclick = e => {
  if (e.target.closest?.('#screenTools, #stageOverlay, #mouseBody, #aiBadge')) return;
  if (screenMode && !desktopScreenActive()) return;
  video.play().catch(() => {});
  if (socket?.readyState === 1) stage.focus();
  if (mouseMode === 'relative' && socket?.readyState === 1 && e.pointerType !== 'touch' && matchMedia('(pointer:fine)').matches && stage.requestPointerLock) {
    stage.requestPointerLock();
  }
};
document.addEventListener('pointerlockchange', () => {
  pointerLocked = document.pointerLockElement === stage;
  stage.classList.toggle('locked', pointerLocked);
  refreshInputPill();
  if (pointerLocked && $('coordHud')) $('coordHud').hidden = true;
  if (!pointerLocked) {
    neutral();
    notify('已退出鼠标锁定，点击画面可继续锁定，或点击“释放控制”。', false);
  } else {
    notify('鼠标已锁定，按 Esc 退出锁定。', false);
  }
});
document.addEventListener('pointerlockerror', () => {
  notify('鼠标锁定失败，请再次点击画面；键盘仍可使用。');
});

// Sidebar Collapse/Expand, Instant Collapsed Tooltip, Floating Macro Menu, Settings Drawer & Touch Panel Toggle
let drawerOpen = false;
function hideSidebarTooltip() {
  const tip = $('sidebarTooltip');
  if (tip) tip.hidden = true;
}

function syncSidebarNativeTitles(collapsed) {
  const sidebar = $('sidebar');
  if (!sidebar || typeof sidebar.querySelectorAll !== 'function') return;
  sidebar.querySelectorAll('[data-tip]').forEach(el => {
    if (collapsed) {
      if (el.title) {
        if (el.dataset) el.dataset.origTitle = el.title;
        el.removeAttribute?.('title');
      }
    } else if (el.dataset?.origTitle) {
      el.title = el.dataset.origTitle;
    }
  });
}

function setSidebarCollapsed(collapsed, persist = true) {
  const sidebar = $('sidebar');
  const toggle = $('sidebarToggle');
  if (!sidebar) return;
  sidebar.classList?.toggle?.('collapsed', collapsed);
  if (toggle) {
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', collapsed ? '展开左侧栏' : '收起左侧栏');
    if (toggle.dataset) toggle.dataset.tip = collapsed ? '展开左侧栏' : '收起左侧栏';
    if (!collapsed) toggle.title = '收起左侧栏';
  }
  syncSidebarNativeTitles(collapsed);
  hideSidebarTooltip();
  closeMacroMenu();
  if (persist && typeof localStorage !== 'undefined') {
    try { localStorage.setItem('edgeai_kvm_sidebar_collapsed', collapsed ? '1' : '0'); } catch (e) {}
  }
  if (typeof renderCoordGrid === 'function') {
    renderCoordGrid();
    setTimeout(renderCoordGrid, 220);
  }
}

if ($('sidebarToggle') && $('sidebar')) {
  let initialCollapsed = false;
  if (typeof localStorage !== 'undefined') {
    try { initialCollapsed = localStorage.getItem('edgeai_kvm_sidebar_collapsed') === '1'; } catch (e) {}
  }
  if (initialCollapsed) setSidebarCollapsed(true, false);
  $('sidebarToggle').onclick = () => {
    const next = !$('sidebar').classList?.contains?.('collapsed');
    setSidebarCollapsed(next, true);
  };
  const showTipFor = target => {
    const sidebar = $('sidebar'), tip = $('sidebarTooltip');
    if (!sidebar?.classList?.contains?.('collapsed') || !tip || (typeof window.innerWidth === 'number' && window.innerWidth <= 760)) {
      hideSidebarTooltip();
      return;
    }
    const el = target?.closest?.('[data-tip]');
    if (!el || el.hidden || typeof el.getBoundingClientRect !== 'function') {
      hideSidebarTooltip();
      return;
    }
    const text = el.dataset?.tip || el.getAttribute?.('aria-label') || '';
    if (!text) { hideSidebarTooltip(); return; }
    const r = el.getBoundingClientRect();
    tip.textContent = text;
    tip.hidden = false;
    if (tip.style) {
      tip.style.left = `${Math.round(r.right + 10)}px`;
      tip.style.top = `${Math.round(r.top + r.height / 2)}px`;
    }
  };
  if (typeof $('sidebar').addEventListener === 'function') {
    $('sidebar').addEventListener('pointerover', e => showTipFor(e.target));
    $('sidebar').addEventListener('pointerout', e => {
      if (!e.relatedTarget || !e.relatedTarget.closest?.('[data-tip]')) hideSidebarTooltip();
    });
    $('sidebar').addEventListener('pointerleave', hideSidebarTooltip);
    $('sidebar').addEventListener('focusin', e => showTipFor(e.target));
    $('sidebar').addEventListener('focusout', hideSidebarTooltip);
    $('sidebar').addEventListener('click', hideSidebarTooltip);
  }
}

if ($('mouseModeToggle')) {
  $('mouseModeToggle').onclick = () => setMouseMode(mouseMode === 'absolute' ? 'relative' : 'absolute', true);
}
if ($('screenMouseMode')) {
  $('screenMouseMode').onclick = () => setMouseMode(mouseMode === 'absolute' ? 'relative' : 'absolute', true);
}
if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('#mouseModeSegment .seg-btn').forEach(btn => {
    btn.onclick = () => setMouseMode(btn.dataset.mouseMode, true);
  });
  document.querySelectorAll('#cursorStyleSegment .seg-btn').forEach(btn => {
    btn.onclick = () => {
      const next = btn.dataset.cursor;
      cursorStyle = (next === 'crosshair' || next === 'none') ? next : 'default';
      if (typeof localStorage !== 'undefined') {
        try { localStorage.setItem('edgeai_kvm_cursor_style', cursorStyle); } catch (e) {}
      }
      applyMousePreferences();
      const label = cursorStyle === 'crosshair' ? '十字准星' : cursorStyle === 'none' ? '隐藏本地光标' : '系统默认指针';
      notify(`无缝模式本地光标已切换为：${label}`);
    };
  });
}
if ($('autoControlToggle')) {
  $('autoControlToggle').onclick = () => {
    autoControl = !autoControl;
    if (typeof localStorage !== 'undefined') {
      try { localStorage.setItem('edgeai_kvm_auto_control', autoControl ? '1' : '0'); } catch (e) {}
    }
    applyMousePreferences();
    notify(autoControl ? '已开启打开页面默认自动接管键鼠。' : '已关闭默认自动接管键鼠。');
    if (autoControl && !socket && loggedIn && usbReady && !automationBusy) {
      userReleased = false;
      connectControl(true);
    }
  };
}
if ($('clipboardSyncToggle')) {
  $('clipboardSyncToggle').onclick = () => {
    clipboardAutoSync = !clipboardAutoSync;
    if (typeof localStorage !== 'undefined') {
      try { localStorage.setItem('edgeai_kvm_clipboard_sync', clipboardAutoSync ? '1' : '0'); } catch (e) {}
    }
    applyMousePreferences();
    notify(clipboardAutoSync ? '已开启本机与 目标机 复制粘贴自动互通。' : '已关闭复制粘贴自动互通。');
  };
}
if ($('invertWheelToggle')) {
  $('invertWheelToggle').onclick = () => {
    invertWheel = !invertWheel;
    if (typeof localStorage !== 'undefined') {
      try { localStorage.setItem('edgeai_kvm_invert_wheel', invertWheel ? '1' : '0'); } catch (e) {}
    }
    applyMousePreferences();
    notify(invertWheel ? '已开启滚轮方向反转。' : '已关闭滚轮方向反转。');
  };
}
applyMousePreferences();

function positionMacroMenu() {
  const btn = $('macroMenuBtn'), menu = $('macroMenu');
  if (!btn || !menu || menu.hidden || typeof btn.getBoundingClientRect !== 'function') return;
  const r = btn.getBoundingClientRect();
  const vw = window.innerWidth || 1280, vh = window.innerHeight || 720;
  const mw = menu.offsetWidth || 238, mh = menu.offsetHeight || 360;
  let left, top;
  if (vw <= 760) {
    left = Math.min(Math.max(8, r.left), Math.max(8, vw - mw - 8));
    top = Math.min(r.bottom + 8, Math.max(8, vh - mh - 8));
  } else {
    left = Math.min(r.right + 10, Math.max(8, vw - mw - 12));
    top = Math.min(r.top, Math.max(8, vh - mh - 12));
  }
  if (menu.style) {
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }
}

function closeMacroMenu() {
  if ($('macroMenu')) $('macroMenu').hidden = true;
  if ($('macroMenuBtn')) $('macroMenuBtn').setAttribute('aria-expanded', 'false');
}

if ($('macroMenuBtn') && $('macroMenu')) {
  $('macroMenuBtn').onclick = e => {
    e?.stopPropagation?.();
    const open = $('macroMenu').hidden;
    $('macroMenu').hidden = !open;
    $('macroMenuBtn').setAttribute('aria-expanded', String(open));
    if (open) positionMacroMenu();
  };
  document.addEventListener('click', e => {
    if (!$('macroMenu').hidden && !e.target?.closest?.('#macroMenu, #macroMenuBtn')) closeMacroMenu();
  });
  window.addEventListener('resize', () => {
    if ($('macroMenu') && !$('macroMenu').hidden) positionMacroMenu();
  });
  const nav = document.querySelector?.('.sidebar-nav');
  if (nav && typeof nav.addEventListener === 'function') {
    nav.addEventListener('scroll', () => {
      if ($('macroMenu') && !$('macroMenu').hidden) positionMacroMenu();
    });
  }
}

function setDrawerOpen(open) {
  drawerOpen = open;
  const drawer = $('settingsDrawer');
  if (!drawer) return;
  drawer.classList?.toggle?.('open', open);
  drawer.setAttribute('aria-hidden', String(!open));
  if ($('drawerBackdrop')) $('drawerBackdrop').hidden = !open;
  if ($('settingsToggle')) $('settingsToggle').setAttribute('aria-expanded', String(open));
}

if ($('settingsToggle')) {
  $('settingsToggle').onclick = () => setDrawerOpen(!drawerOpen);
}
if ($('drawerClose')) $('drawerClose').onclick = () => setDrawerOpen(false);
if ($('drawerBackdrop')) $('drawerBackdrop').onclick = () => setDrawerOpen(false);

function setPasteModalOpen(open) {
  pasteModalOpen = open;
  const modal = $('pasteModal');
  if (!modal) return;
  modal.hidden = !open;
  if ($('pasteModalBtn')) $('pasteModalBtn').setAttribute('aria-expanded', String(open));
  if (open) {
    closeMacroMenu();
    if ($('pasteControlWarn')) $('pasteControlWarn').hidden = controlActive;
    if ($('pasteTakeControl')) $('pasteTakeControl').disabled = !loggedIn || !usbReady || controlActive;
    updatePasteSendState();
    setTimeout(() => $('pasteTextarea')?.focus?.(), 30);
  }
}

if ($('pasteModalBtn')) {
  $('pasteModalBtn').onclick = () => setPasteModalOpen(!pasteModalOpen);
}
if ($('pasteClose')) {
  $('pasteClose').onclick = () => setPasteModalOpen(false);
}
if ($('pasteModal') && typeof $('pasteModal').addEventListener === 'function') {
  $('pasteModal').addEventListener('click', e => {
    if (e.target === $('pasteModal')) setPasteModalOpen(false);
  });
}
if ($('pasteTakeControl')) {
  $('pasteTakeControl').onclick = () => {
    if (!socket && !$('control').disabled) $('control').click();
  };
}
if ($('openPasteBtn')) {
  $('openPasteBtn').onclick = () => {
    closeMacroMenu();
    setPasteModalOpen(true);
  };
}

const codes = {
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Space: 44, Minus: 45, Equal: 46,
  BracketLeft: 47, BracketRight: 48, Backslash: 49, Semicolon: 51, Quote: 52, Backquote: 53,
  Comma: 54, Period: 55, Slash: 56, CapsLock: 57, PrintScreen: 70, ScrollLock: 71, Pause: 72,
  Insert: 73, Home: 74, PageUp: 75, Delete: 76, End: 77, PageDown: 78,
  ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82, NumLock: 83,
  NumpadDivide: 84, NumpadMultiply: 85, NumpadSubtract: 86, NumpadAdd: 87, NumpadEnter: 88, NumpadDecimal: 99,
  IntlBackslash: 100, ContextMenu: 101
};
for (let i = 0; i < 26; i++) codes['Key' + String.fromCharCode(65 + i)] = 4 + i;
for (let i = 1; i <= 9; i++) { codes['Digit' + i] = 29 + i; codes['Numpad' + i] = 88 + i; }
codes.Digit0 = 39; codes.Numpad0 = 98;
for (let i = 1; i <= 12; i++) codes['F' + i] = 57 + i;
const modifiers = { ControlLeft: 1, ShiftLeft: 2, AltLeft: 4, MetaLeft: 8, ControlRight: 16, ShiftRight: 32, AltRight: 64, MetaRight: 128 };

function isEditableTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
}

function resolveModifierBit(e) {
  if (e.code && modifiers[e.code]) return modifiers[e.code];
  const right = e.location === 2;
  if (e.key === 'Shift' || e.keyCode === 16) return right ? 32 : 2;
  if (e.key === 'Control' || e.keyCode === 17) return right ? 16 : 1;
  if (e.key === 'Alt' || e.keyCode === 18) return right ? 64 : 4;
  if (e.key === 'Meta' || e.keyCode === 91 || e.keyCode === 92) return right ? 128 : 8;
  return 0;
}

function sendRemoteCtrlV() {
  if (socket?.readyState !== 1) return;
  keys.delete(25);
  send({ type: 'key', mods: 1, keys: [25] });
  setTimeout(() => {
    if (socket?.readyState === 1) send({ type: 'key', mods: mods & ~1, keys: [...keys] });
  }, 65);
}

async function copyTextToLocalClipboard(text) {
  if (typeof text !== 'string') return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {}
  }
  if (typeof document.createElement === 'function' && document.body?.appendChild) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      document.body.removeChild(ta);
      if (controlActive && !pasteModalOpen && !vkbOpen && !drawerOpen) stage.focus();
      return Boolean(ok);
    } catch (e) {}
  }
  return false;
}

async function pushClipboardToRemote(text) {
  const r = await fetch('/api/clipboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.ok) throw new Error(data.message || data.error || `HTTP ${r.status}`);
  lastSyncedClipboard = text;
  lastSyncedAt = Date.now();
  return data;
}

async function pullClipboardFromRemote(announce = false) {
  if (!loggedIn || window.clipboardSyncEnabled === false) return null;
  const r = await fetch('/api/clipboard');
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.ok) {
    if (announce) notify('读取 目标机 剪贴板失败：' + (data.message || data.error || `HTTP ${r.status}`));
    return null;
  }
  const text = typeof data.text === 'string' ? data.text : '';
  if (!text) {
    if (announce) notify('目标机 剪贴板当前为空（或非纯文本）。');
    return '';
  }
  if (!announce && text === lastSyncedClipboard && Date.now() - lastSyncedAt < 1500) {
    return text;
  }
  lastSyncedClipboard = text;
  lastSyncedAt = Date.now();
  const copied = await copyTextToLocalClipboard(text);
  if (announce) {
    notify(copied ? `已拉取 目标机 剪贴板并复制到本机（${[...text].length} 字符）。` : `已拉取 目标机 剪贴板（${[...text].length} 字符），请手动复制。`);
  } else if (copied) {
    showToast(`已同步 目标机 剪贴板到本机（${[...text].length} 字符）`, 1800);
  }
  return text;
}

function scheduleRemoteClipboardPull() {
  if (!clipboardAutoSync || window.clipboardSyncEnabled === false || !loggedIn) return;
  clearTimeout(remotePullTimer);
  remotePullTimer = setTimeout(() => {
    remotePullTimer = null;
    pullClipboardFromRemote(false).catch(() => {});
  }, 120);
}

function key(e, down) {
  if (down && e.code === 'Escape') {
    if (pasteModalOpen) { setPasteModalOpen(false); return; }
    if (vkbOpen) { setVkbOpen(false); return; }
    if (drawerOpen) { setDrawerOpen(false); return; }
    if ($('macroMenu') && !$('macroMenu').hidden) { closeMacroMenu(); return; }
    if (desktopScreenActive()) { e.preventDefault(); exitScreen(); return; }
  }
  if (socket?.readyState !== 1 || isEditableTarget(e.target)) return;
  if (e.code === 'Escape' && document.pointerLockElement) {
    e.preventDefault();
    neutral();
    document.exitPointerLock();
    return;
  }
  // Seamless local -> remote clipboard paste on Ctrl+V
  if (down && !e.repeat && clipboardAutoSync && window.clipboardSyncEnabled !== false && !pasteModalOpen &&
      (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyV') {
    pendingLocalPaste = true;
    clearTimeout(pendingPasteTimer);
    pendingPasteTimer = setTimeout(() => {
      if (!pendingLocalPaste) return;
      pendingLocalPaste = false;
      pendingPasteTimer = null;
      sendRemoteCtrlV();
    }, 90);
    return;
  }
  e.preventDefault();
  if (e.repeat) return;

  const modBit = resolveModifierBit(e);
  if (modBit) {
    if (down) {
      if (modBit === 2 || modBit === 32) lastShiftBit = modBit;
      else if (modBit === 1 || modBit === 16) lastCtrlBit = modBit;
      else if (modBit === 4 || modBit === 64) lastAltBit = modBit;
      else if (modBit === 8 || modBit === 128) lastMetaBit = modBit;
      mods |= modBit;
    } else {
      mods &= ~modBit;
      // Guard against Windows ShiftRight/ShiftLeft keyup mismatch leaving modifier stuck
      if ((modBit === 2 || modBit === 32) && e.shiftKey === false) mods &= ~34;
      if ((modBit === 1 || modBit === 16) && e.ctrlKey === false) mods &= ~17;
      if ((modBit === 4 || modBit === 64) && e.altKey === false) mods &= ~68;
      if ((modBit === 8 || modBit === 128) && e.metaKey === false) mods &= ~136;
    }
  } else if (codes[e.code]) {
    if (down) {
      if (e.shiftKey === true && !(mods & 34)) mods |= lastShiftBit;
      else if (e.shiftKey === false && (mods & 34)) mods &= ~34;
      if (e.ctrlKey === true && !(mods & 17)) mods |= lastCtrlBit;
      else if (e.ctrlKey === false && (mods & 17)) mods &= ~17;
      if (e.altKey === true && !(mods & 68)) mods |= lastAltBit;
      else if (e.altKey === false && (mods & 68)) mods &= ~68;
      if (keys.size >= 6) return;
      keys.add(codes[e.code]);
    } else {
      keys.delete(codes[e.code]);
    }
  } else return;

  send({ type: 'key', mods, keys: [...keys] });

  // Seamless remote -> local clipboard sync on Ctrl+C / Ctrl+X
  if (down && clipboardAutoSync && window.clipboardSyncEnabled !== false && !pasteModalOpen &&
      (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyC' || e.code === 'KeyX')) {
    scheduleRemoteClipboardPull();
  }
}
document.addEventListener('keydown', e => key(e, true), true);
document.addEventListener('keyup', e => key(e, false), true);
document.addEventListener('paste', async e => {
  if (!controlActive || socket?.readyState !== 1 || isEditableTarget(e.target)) return;
  if (!clipboardAutoSync || window.clipboardSyncEnabled === false) return;
  pendingLocalPaste = false;
  clearTimeout(pendingPasteTimer);
  pendingPasteTimer = null;
  const raw = e.clipboardData?.getData?.('text/plain') || '';
  const text = normalizePasteText(raw);
  e.preventDefault();
  if (!text) {
    sendRemoteCtrlV();
    return;
  }
  const clipBytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length * 3;
  if (clipBytes > 65536) {
    notify('剪贴板文本超过 64KB，请使用“双向剪贴板”弹窗分段发送。');
    return;
  }
  if (text === lastSyncedClipboard && (Date.now() - lastSyncedAt) < 2500) {
    sendRemoteCtrlV();
    return;
  }
  try {
    showToast('正在同步剪贴板到 目标机…', 1200);
    await pushClipboardToRemote(text);
    sendRemoteCtrlV();
    showToast('已同步本机剪贴板并粘贴', 1600);
  } catch (err) {
    notify('同步剪贴板失败，已直接发送 Ctrl+V：' + (err?.message || err));
    sendRemoteCtrlV();
  }
});

function mouseReport() { send({ type: 'mouse', buttons, dx: 0, dy: 0, wheel: 0 }); }
stage.addEventListener('contextmenu', e => e.preventDefault());
document.addEventListener('mousedown', e => {
  if (document.pointerLockElement !== stage) return;
  e.preventDefault();
  const bit = [1, 4, 2][e.button] || 0;
  buttons |= bit;
  mouseReport();
});
document.addEventListener('mouseup', e => {
  if (document.pointerLockElement !== stage) return;
  e.preventDefault();
  buttons &= ~([1, 4, 2][e.button] || 0);
  mouseReport();
});
document.addEventListener('mousemove', e => {
  if (document.pointerLockElement === stage) { dx += e.movementX; dy += e.movementY; }
});
stage.addEventListener('wheel', e => {
  if (document.pointerLockElement !== stage) return;
  e.preventDefault();
  wheel += (invertWheel ? 1 : -1) * Math.sign(e.deltaY);
}, { passive: false });

setInterval(() => {
  if (!dx && !dy && !wheel) return;
  const clamp = n => Math.max(-127, Math.min(127, Math.trunc(n)));
  const x = clamp(dx), y = clamp(dy), w = clamp(wheel);
  if (!x && !y && !w) return;
  send({ type: 'mouse', buttons, dx: x, dy: y, wheel: w });
  dx -= x; dy -= y; wheel -= w;
}, 16);

function softReleaseKeys() {
  if (controlActive) neutral();
  if (document.pointerLockElement === stage && document.exitPointerLock) {
    document.exitPointerLock();
  }
}
window.addEventListener('blur', softReleaseKeys);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    softReleaseKeys();
  } else {
    if (controlActive && !pasteModalOpen && !vkbOpen && !drawerOpen) {
      stage.focus();
    } else if (!socket && !userReleased && (wantControl || autoControl) && loggedIn && usbReady && !automationBusy) {
      connectControl(true);
    }
  }
});
window.addEventListener('focus', () => {
  if (controlActive && !pasteModalOpen && !vkbOpen && !drawerOpen && !isEditableTarget(document.activeElement)) {
    stage.focus();
  }
});
window.addEventListener('pagehide', () => stop(false));

$('cad').onclick = () => {
  closeMacroMenu();
  send({ type: 'key', mods: 5, keys: [76] });
  setTimeout(neutral, 100);
  notify('已发送 Ctrl + Alt + Delete。');
};

if ($('macroReleaseKeys')) {
  $('macroReleaseKeys').onclick = () => {
    closeMacroMenu();
    neutral();
    notify('已重置所有按键与鼠标状态。');
  };
}

document.querySelectorAll('.combo-item').forEach(btn => {
  btn.onclick = () => {
    closeMacroMenu();
    const m = Number(btn.dataset.mods) || 0;
    const u = Number(btn.dataset.usage) || 0;
    send({ type: 'key', mods: m, keys: u ? [u] : [] });
    setTimeout(neutral, 100);
    const label = btn.querySelector?.('span')?.textContent || '组合键';
    notify(`已发送：${label}`);
  };
});

let typeGeneration = 0, typing = false;

function resetTyping() {
  typing = false; ++typeGeneration;
  if ($('pasteStopBtn')) $('pasteStopBtn').hidden = true;
  if (typeof updatePasteSendState === 'function') updatePasteSendState();
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function tapKey(usage, modifier = 0, mine = typeGeneration, delay = 35) {
  if (mine !== typeGeneration || socket?.readyState !== 1) return;
  send({ type: 'key', mods: modifier, keys: [usage] }); await pause(delay);
  if (mine === typeGeneration) send({ type: 'key', mods: 0, keys: [] }); await pause(delay);
}

function asciiKey(c) {
  if (c === '\n') return [40, 0];
  if (c === '\t') return [43, 0];
  if (c >= 'a' && c <= 'z') return [4 + c.charCodeAt(0) - 97, 0];
  if (c >= 'A' && c <= 'Z') return [4 + c.charCodeAt(0) - 65, 2];
  if (c >= '1' && c <= '9') return [30 + c.charCodeAt(0) - 49, 0];
  if (c === '0') return [39, 0];
  if (c === ' ') return [44, 0];
  const plain = "-=[]\\;'`,./", shifted = '_+{}|:"' + '~<>?';
  let i = plain.indexOf(c), usages = [45, 46, 47, 48, 49, 51, 52, 53, 54, 55, 56];
  if (i >= 0) return [usages[i], 0];
  i = shifted.indexOf(c);
  if (i >= 0) return [usages[i], 2];
  i = '!@#$%^&*()'.indexOf(c);
  if (i >= 0) return [i === 9 ? 39 : 30 + i, 2];
  return null;
}

function normalizePasteText(raw) {
  return String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function updatePasteSendState() {
  const ta = $('pasteTextarea');
  if (!ta) return;
  const text = normalizePasteText(ta.value);
  const chars = [...text];
  const bad = [];
  for (const ch of chars) {
    if (!asciiKey(ch) && !bad.includes(ch)) {
      bad.push(ch);
      if (bad.length >= 6) break;
    }
  }
  const clipReady = window.clipboardSyncEnabled !== false;
  const clipBytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length * 3;
  if ($('pasteCharCount')) {
    $('pasteCharCount').textContent = `${chars.length} / 2000`;
    $('pasteCharCount').classList?.toggle?.('over', chars.length > 2000 && !clipReady);
  }
  if ($('pasteInvalidHint')) {
    if (bad.length > 0 && clipReady) {
      $('pasteInvalidHint').textContent = `检测到中文/非 ASCII 字符（如 ${bad.map(c => `"${c}"`).join(' ')}），请点击「粘贴到 目标机」一键发送。`;
      $('pasteInvalidHint').hidden = false;
    } else if (bad.length > 0) {
      $('pasteInvalidHint').textContent = `包含不支持的非 ASCII 字符（如 ${bad.map(c => `"${c}"`).join(' ')}），请移除后再发送。`;
      $('pasteInvalidHint').hidden = false;
    } else if (chars.length > 2000 && clipBytes <= 65536 && clipReady) {
      $('pasteInvalidHint').textContent = '超出逐键输入 2000 字符上限，可直接点击「粘贴到 目标机」发送。';
      $('pasteInvalidHint').hidden = false;
    } else if (clipBytes > 65536) {
      $('pasteInvalidHint').textContent = '超出 64KB 剪贴板单次上限，请分段发送。';
      $('pasteInvalidHint').hidden = false;
    } else {
      $('pasteInvalidHint').hidden = true;
    }
  }
  if ($('pasteSendBtn')) {
    $('pasteSendBtn').disabled = typing || !controlActive || chars.length === 0 || chars.length > 2000 || bad.length > 0;
  }
  if ($('pasteClipboardBtn')) {
    $('pasteClipboardBtn').hidden = !clipReady;
    $('pasteClipboardBtn').disabled = typing || !loggedIn || chars.length === 0 || clipBytes > 65536;
  }
  if ($('pastePullRemote')) {
    $('pastePullRemote').hidden = !clipReady;
    $('pastePullRemote').disabled = typing || !loggedIn;
  }
}

if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('#pasteSpeedSegment .seg-btn').forEach(btn => {
    btn.classList?.toggle?.('active', Number(btn.dataset?.delay) === pasteDelayMs);
    btn.onclick = () => {
      const d = Number(btn.dataset.delay);
      if (d === 15 || d === 35 || d === 60) {
        pasteDelayMs = d;
        if (typeof localStorage !== 'undefined') {
          try { localStorage.setItem('edgeai_kvm_paste_delay', String(pasteDelayMs)); } catch (e) {}
        }
        document.querySelectorAll('#pasteSpeedSegment .seg-btn').forEach(b => {
          b.classList?.toggle?.('active', Number(b.dataset?.delay) === pasteDelayMs);
        });
      }
    };
  });
}

if ($('pasteTextarea') && typeof $('pasteTextarea').addEventListener === 'function') {
  $('pasteTextarea').addEventListener('input', updatePasteSendState);
  $('pasteTextarea').addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if ($('pasteSendBtn') && !$('pasteSendBtn').disabled) $('pasteSendBtn').onclick();
      else if ($('pasteClipboardBtn') && !$('pasteClipboardBtn').hidden && !$('pasteClipboardBtn').disabled) $('pasteClipboardBtn').onclick();
    }
  });
}

if ($('pasteReadClipboard')) {
  $('pasteReadClipboard').onclick = async () => {
    if (!navigator.clipboard?.readText) {
      notify('当前浏览器环境不允许直接读取剪贴板（HTTP 非本机地址受限），请直接 Ctrl+V 粘贴到输入框。');
      $('pasteTextarea')?.focus?.();
      return;
    }
    try {
      const txt = await navigator.clipboard.readText();
      if ($('pasteTextarea')) {
        $('pasteTextarea').value = txt;
        updatePasteSendState();
        $('pasteTextarea').focus?.();
      }
      notify(txt ? `已读取剪贴板（${[...normalizePasteText(txt)].length} 字符）。` : '剪贴板为空。');
    } catch (e) {
      notify('读取剪贴板被浏览器拒绝，请直接在输入框按 Ctrl+V 粘贴。');
      $('pasteTextarea')?.focus?.();
    }
  };
}

if ($('pasteClear')) {
  $('pasteClear').onclick = () => {
    if ($('pasteTextarea')) {
      $('pasteTextarea').value = '';
      updatePasteSendState();
      $('pasteTextarea').focus?.();
    }
  };
}

if ($('pasteStopBtn')) {
  $('pasteStopBtn').onclick = () => {
    neutral();
    if ($('pasteProgress')) $('pasteProgress').textContent = '已手动停止发送。';
    notify('已停止发送文本。');
  };
}

if ($('pasteModal') && typeof $('pasteModal').addEventListener === 'function') {
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
    $('pasteModal').addEventListener(type, e => e.stopPropagation());
  }
}

if ($('pastePullRemote')) {
  $('pastePullRemote').onclick = async () => {
    if (typing || !loggedIn) return;
    const btn = $('pastePullRemote');
    btn.disabled = true;
    if ($('pasteProgress')) $('pasteProgress').textContent = '正在读取 目标机 剪贴板…';
    try {
      const text = await pullClipboardFromRemote(true);
      if (typeof text === 'string' && $('pasteTextarea')) {
        $('pasteTextarea').value = text;
        updatePasteSendState();
        $('pasteTextarea').focus?.();
        if ($('pasteProgress')) {
          $('pasteProgress').textContent = text ? `已拉取 ${[...text].length} 字符并复制到本机剪贴板。` : '目标机 剪贴板为空。';
        }
      }
    } catch (err) {
      if ($('pasteProgress')) $('pasteProgress').textContent = '拉取失败：' + (err?.message || err);
      notify('拉取 目标机 剪贴板失败：' + (err?.message || err));
    } finally {
      updatePasteSendState();
    }
  };
}

if ($('pasteClipboardBtn')) {
  $('pasteClipboardBtn').onclick = async () => {
    if (typing || !loggedIn) return;
    const text = normalizePasteText($('pasteTextarea')?.value || '');
    if (!text) return;
    const clipBytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length * 3;
    if (clipBytes > 65536) {
      updatePasteSendState();
      return;
    }
    const btn = $('pasteClipboardBtn');
    btn.disabled = true;
    if ($('pasteProgress')) $('pasteProgress').textContent = '正在写入 目标机 剪贴板…';
    try {
      await pushClipboardToRemote(text);
      if (socket?.readyState === 1) {
        sendRemoteCtrlV();
        haptic(10);
        if ($('pasteProgress')) $('pasteProgress').textContent = '已同步剪贴板并发送 Ctrl+V。';
        notify('已写入 目标机 剪贴板并自动粘贴（Ctrl+V）。');
      } else {
        if ($('pasteProgress')) $('pasteProgress').textContent = '已写入 目标机 剪贴板（未接管键鼠）。';
        notify('已写入 目标机 剪贴板，接管后可按 Ctrl+V 粘贴。');
      }
      setPasteModalOpen(false);
    } catch (err) {
      if ($('pasteProgress')) $('pasteProgress').textContent = '写入剪贴板失败：' + (err?.message || err);
      notify('写入 目标机 剪贴板失败：' + (err?.message || err));
    } finally {
      updatePasteSendState();
    }
  };
}

if ($('pasteSendBtn')) {
  $('pasteSendBtn').onclick = async () => {
    if (typing || socket?.readyState !== 1) return;
    const text = normalizePasteText($('pasteTextarea')?.value || '');
    if (!text) return;
    const reports = [...text].map(asciiKey);
    if (reports.some(r => !r) || reports.length > 2000) {
      updatePasteSendState();
      return;
    }
    neutral();
    typing = true;
    $('pasteSendBtn').disabled = true;
    if ($('pasteStopBtn')) $('pasteStopBtn').hidden = false;
    const mine = typeGeneration;
    try {
      for (let idx = 0; idx < reports.length; idx++) {
        if (mine !== typeGeneration) break;
        const [usage, modifier] = reports[idx];
        if ($('pasteProgress') && (idx === 0 || (idx + 1) % 5 === 0 || idx === reports.length - 1)) {
          $('pasteProgress').textContent = `正在发送 ${idx + 1} / ${reports.length}…`;
        }
        await tapKey(usage, modifier, mine, pasteDelayMs);
      }
      if (mine === typeGeneration) {
        if ($('pasteProgress')) $('pasteProgress').textContent = `已发送 ${reports.length} 个字符。`;
        notify(`已发送 ${reports.length} 个字符到目标主机。`);
        setPasteModalOpen(false);
      }
    } finally {
      if (mine === typeGeneration) {
        typing = false;
        if ($('pasteStopBtn')) $('pasteStopBtn').hidden = true;
        updatePasteSendState();
      }
    }
  };
}
connectVideo();

// Fullscreen & windowed virtual mouse + UU-style full virtual keyboard.
let bodyGesture = null, bodyButton = 0, bodyDragLocked = false, bodyDblTimer = null, wheelGesture = null;
let screenMode = false, virtualMode = false, screenHeld = false, screenGesture = null;
let vkbOpen = false, vkbFn = false;
const vkbModState = { 1: 0, 2: 0, 4: 0, 8: 0 };
let cursorX = 0.5, cursorY = 0.5, screenClickTimer = null;
const touchPrimary = matchMedia('(pointer: coarse)');
let desktopButtons = 0, desktopPointerFrame = 0;

function desktopScreenActive() { return screenMode && !touchPrimary.matches; }

function updateScreenControl() {
  const enabled = controlActive, button = $('screenControl');
  button.textContent = enabled ? '释放控制' : '接管键鼠';
  button.disabled = !enabled && $('control').disabled;
  $('screenCad').disabled = !enabled;
}

const tools = $('screenTools'), cursor = $('virtualCursor');
function screenLayout() {
  const desktop = desktopScreenActive();
  stage.classList.toggle('rotated', screenMode && !desktop && innerHeight > innerWidth);
  stage.classList.toggle('screen-mode', screenMode);
  stage.classList.toggle('desktop-screen', desktop);
  $('mouseMenu').textContent = desktop ? '全屏工具' : '⌖';
  $('mouseMenu').setAttribute('aria-label', desktop ? '全屏工具' : '鼠标工具');
  paintCursor();
  if (typeof renderCoordGrid === 'function') renderCoordGrid();
}

function resetScreenMouse() {
  if (desktopPointerFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(desktopPointerFrame);
  desktopPointerFrame = desktopButtons = 0;
  wheelGesture = null;
  $('bodyWheel')?.classList?.remove?.('scrolling');
  screenHeld = false; screenGesture = null;
  bodyDragLocked = false;
  clearTimeout(bodyDblTimer); bodyDblTimer = null;
  if ($('bodyDragLock')) $('bodyDragLock').setAttribute('aria-pressed', 'false');
  if (typeof bodyGesture !== 'undefined') bodyGesture = null;
  if (typeof bodyButton !== 'undefined') bodyButton = 0;
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('.mouse-buttons button').forEach(b => b.classList?.remove?.('pressed'));
  }
  clearTimeout(screenClickTimer); screenClickTimer = null;
  if ($('screenDrag')) {
    $('screenDrag').textContent = '拖动：关';
    $('screenDrag').setAttribute('aria-pressed', 'false');
  }
}

function contentBox() {
  const w = stage.clientWidth, h = stage.clientHeight, ratio = (video.videoWidth || 1920) / (video.videoHeight || 1080);
  if (stage.classList?.contains?.('fit-cover')) {
    const cw = Math.max(w, h * ratio), ch = cw / ratio;
    return { x: (w - cw) / 2, y: (h - ch) / 2, w: cw, h: ch };
  }
  const cw = Math.min(w, h * ratio), ch = cw / ratio;
  return { x: (w - cw) / 2, y: (h - ch) / 2, w: cw, h: ch };
}

function localPoint(e) {
  const r = stage.getBoundingClientRect();
  return stage.classList?.contains?.('rotated')
    ? { x: e.clientY - r.top, y: r.right - e.clientX }
    : { x: e.clientX - r.left, y: e.clientY - r.top };
}

function positionAt(e, clamp = false) {
  if (stage.classList?.contains?.('fit-actual') && !stage.classList?.contains?.('rotated') && typeof video.getBoundingClientRect === 'function') {
    const vr = video.getBoundingClientRect();
    if (vr.width > 0 && vr.height > 0) {
      const x = (e.clientX - vr.left) / vr.width, y = (e.clientY - vr.top) / vr.height;
      if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return false;
      cursorX = Math.max(0, Math.min(1, x));
      cursorY = Math.max(0, Math.min(1, y));
      return true;
    }
  }
  const p = localPoint(e), b = contentBox();
  const ux = (p.x - stagePanX) / stageZoom, uy = (p.y - stagePanY) / stageZoom;
  const x = (ux - b.x) / b.w, y = (uy - b.y) / b.h;
  if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return false;
  cursorX = Math.max(0, Math.min(1, x));
  cursorY = Math.max(0, Math.min(1, y));
  return true;
}

let stagePanX = 0, stagePanY = 0, stageZoom = 1, zoomPanX = 0, zoomPanY = 0;
let virtualMoveFrame = 0, cursorPulseTimer = null, toolsIdleTimer = null;
let cursorScreenX = 0, cursorScreenY = 0, mouseBodyLeft = 0, mouseBodyTop = 0;
const stageTouches = new Map();
let twoFingerGesture = null;

function wakeScreenTools() {
  if (!tools) return;
  tools.classList?.remove?.('idle');
  clearTimeout(toolsIdleTimer);
  toolsIdleTimer = null;
  if (screenMode && $('mouseTools')?.hidden) {
    toolsIdleTimer = setTimeout(() => {
      toolsIdleTimer = null;
      if (screenMode && $('mouseTools')?.hidden) tools.classList?.add?.('idle');
    }, 3000);
  }
}

function clampZoomPan() {
  if (stageZoom <= 1.01) {
    stageZoom = 1;
    zoomPanX = 0;
    zoomPanY = 0;
    return;
  }
  stageZoom = Math.max(1, Math.min(3, stageZoom));
  const sw = stage.clientWidth || 800, sh = stage.clientHeight || 450;
  zoomPanX = Math.max(sw * (1 - stageZoom), Math.min(0, zoomPanX));
  zoomPanY = Math.max(sh * (1 - stageZoom), Math.min(0, zoomPanY));
}

function updateZoomUi() {
  const zoomed = stageZoom > 1.01;
  if ($('zoomBadge')) {
    $('zoomBadge').hidden = !zoomed;
    $('zoomBadge').textContent = stageZoom.toFixed(1) + '×';
  }
  if ($('screenZoomReset')) {
    $('screenZoomReset').hidden = !zoomed;
  }
}

function resetZoom(smooth = true) {
  stageZoom = 1;
  zoomPanX = 0;
  zoomPanY = 0;
  updateZoomUi();
  paintCursor(smooth);
}

function haptic(pattern = 8) {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try { navigator.vibrate(pattern); } catch (e) {}
  }
}

function pulseCursor(isRight = false) {
  if (!cursor?.classList) return;
  cursor.classList.remove?.('clicking');
  cursor.classList.remove?.('clicking-right');
  clearTimeout(cursorPulseTimer);
  const cls = isRight ? 'clicking-right' : 'clicking';
  cursor.classList.add?.(cls);
  cursorPulseTimer = setTimeout(() => {
    cursor.classList.remove?.('clicking');
    cursor.classList.remove?.('clicking-right');
    cursorPulseTimer = null;
  }, 250);
}

function applyVirtualDelta(dxPx, dyPx, dtMs) {
  const b = contentBox();
  if (!b.w || !b.h) return;
  const dist = Math.hypot(dxPx, dyPx);
  const dt = Math.max(4, Math.min(80, dtMs || 16));
  const speed = dist / dt; // px per ms
  let gain = 0.72;
  if (speed > 0.22) {
    const t = Math.min(1, (speed - 0.22) / 0.88);
    gain = 0.72 + t * 1.03; // smooth ramp 0.72x -> 1.75x
  }
  cursorX = Math.max(0, Math.min(1, cursorX + (dxPx * gain) / (b.w * stageZoom)));
  cursorY = Math.max(0, Math.min(1, cursorY + (dyPx * gain) / (b.h * stageZoom)));
}

function scheduleVirtualMove() {
  if (typeof requestAnimationFrame !== 'function') {
    absolute();
    return;
  }
  if (virtualMoveFrame) return;
  virtualMoveFrame = requestAnimationFrame(() => {
    virtualMoveFrame = 0;
    absolute();
  });
}

function applyStagePan(px, py, smooth = false) {
  stagePanX = Math.round(px);
  stagePanY = Math.round(py);
  stage.classList?.toggle?.('pan-smooth', Boolean(smooth));
  const hasZoom = stageZoom > 1.01;
  const tf = (stagePanX || stagePanY || hasZoom)
    ? `translate3d(${stagePanX}px, ${stagePanY}px, 0)${hasZoom ? ` scale(${stageZoom.toFixed(3)})` : ''}`
    : '';
  if (video?.style) video.style.transform = tf;
  if ($('coordGrid')?.style) $('coordGrid').style.transform = tf;
  if ($('aiHudCanvas')?.style) $('aiHudCanvas').style.transform = tf;
}

function paintCursor(smoothPan = false) {
  const b = contentBox();
  const contentX = (b.x + cursorX * b.w) * stageZoom;
  const contentY = (b.y + cursorY * b.h) * stageZoom;
  const rawX = contentX + zoomPanX;
  const rawY = contentY + zoomPanY;
  const showVirtual = virtualMode && !desktopScreenActive();
  cursor.hidden = !showVirtual;
  const body = $('mouseBody');
  body.hidden = !showVirtual;

  const sw = stage.clientWidth || 800;
  const sh = stage.clientHeight || 450;
  const bodyW = body.offsetWidth || 136;
  const bodyH = body.offsetHeight || 130;
  const pad = 6, gapY = 22;

  let edgePanX = 0, edgePanY = 0;
  if (showVirtual && screenMode) {
    const vkbH = (vkbOpen && $('vkbDrawer') && !$('vkbDrawer').hidden) ? ($('vkbDrawer').offsetHeight || 0) : 0;
    const effSh = (sh - vkbH > bodyH + gapY + 24) ? (sh - vkbH) : sh;
    // Anchor mouse body strictly below pointer; pan the remote viewport smoothly when approaching edges (UU / ToDesk style)
    const bottomOverflow = (rawY + gapY + bodyH) - (effSh - pad);
    if (bottomOverflow > 0) {
      edgePanY = Math.max(pad - rawY, -bottomOverflow);
    }
    const leftOverflow = pad - (rawX - bodyW / 2);
    const rightOverflow = (rawX + bodyW / 2) - (sw - pad);
    if (leftOverflow > 0) {
      edgePanX = leftOverflow;
    } else if (rightOverflow > 0) {
      edgePanX = -rightOverflow;
    }
  }
  applyStagePan(zoomPanX + edgePanX, zoomPanY + edgePanY, smoothPan && !bodyGesture && !screenGesture && !twoFingerGesture);

  cursorScreenX = Math.round(contentX + stagePanX);
  cursorScreenY = Math.round(contentY + stagePanY);
  if (cursor.style) {
    cursor.style.transform = `translate3d(${cursorScreenX - 2}px, ${cursorScreenY - 2}px, 0)`;
  }
  if (body.style) {
    if (screenMode) {
      mouseBodyLeft = Math.round(cursorScreenX - bodyW / 2);
      mouseBodyTop = Math.round(cursorScreenY + gapY);
      body.style.left = mouseBodyLeft + 'px';
      body.style.top = mouseBodyTop + 'px';
    } else {
      body.style.left = '';
      body.style.top = '';
    }
  }
}

function setVirtualMode(enabled, announce = false) {
  virtualMode = Boolean(enabled);
  if ($('virtualMouseToggle')) $('virtualMouseToggle').setAttribute('aria-pressed', String(virtualMode));
  if ($('pointerMode')) $('pointerMode').textContent = '虚拟鼠标：' + (virtualMode ? '开' : '关');
  if (virtualMode && !controlActive && loggedIn && usbReady && !socket && !$('control').disabled) {
    $('control').click();
  }
  paintCursor(true);
  if (announce) {
    notify(virtualMode
      ? '已开启悬浮虚拟鼠标：下方区域滑动控指针，轻点左键，支持双击、滚轮中键与拖曳锁。'
      : '已关闭悬浮虚拟鼠标。');
  }
}

function sendAbsolute(button, scroll = 0) {
  send({ type: 'absolute', x: Math.round(cursorX * 32767), y: Math.round(cursorY * 32767), buttons: button, wheel: scroll });
}

function absolute(button = bodyButton | (bodyDragLocked || screenHeld ? 1 : 0)) {
  if (virtualMoveFrame && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(virtualMoveFrame);
    virtualMoveFrame = 0;
  }
  sendAbsolute(button);
  paintCursor(false);
}

function screenClick(bit = 1) {
  if (screenClickTimer || socket?.readyState !== 1) return;
  haptic(8);
  pulseCursor(bit === 2);
  absolute(bit);
  screenClickTimer = setTimeout(() => { screenClickTimer = null; absolute(bodyDragLocked || screenHeld ? 1 : 0); }, 55);
}

async function enterScreen() {
  setPasteModalOpen(false);
  setDrawerOpen(false);
  closeMacroMenu();
  setAudio(true);
  screenMode = true; resetZoom(false); screenLayout(); wakeScreenTools();
  try { if (stage.requestFullscreen) await stage.requestFullscreen(); } catch (e) {}
  if (screenMode && !touchPrimary.matches) {
    try { await navigator.keyboard?.lock?.(['MetaLeft', 'MetaRight', 'AltLeft', 'Tab']); } catch (e) {}
  }
  if (screenMode && touchPrimary.matches) { try { await screen.orientation?.lock('landscape'); } catch (e) {} }
  if (!screenMode) return;
  screenLayout(); paintCursor(); wakeScreenTools();
  if (!socket && !$('control').disabled) $('control').click();
  video.play().catch(() => {});
}

async function exitScreen() {
  clearTimeout(toolsIdleTimer); toolsIdleTimer = null; tools?.classList?.remove?.('idle');
  stageZoom = 1; zoomPanX = 0; zoomPanY = 0; updateZoomUi();
  setAudio(false); neutral(); screenMode = false; screenLayout();
  try { navigator.keyboard?.unlock?.(); } catch (e) {}
  try { screen.orientation?.unlock(); } catch (e) {}
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
}

$('full').onclick = () => screenMode ? exitScreen() : enterScreen();
$('exitScreen').onclick = exitScreen;
$('screenControl').onclick = () => controlActive ? stop(true) : $('control').click();
$('screenCad').onclick = () => $('cad').click();
updateScreenControl();

document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && screenMode) {
    clearTimeout(toolsIdleTimer); toolsIdleTimer = null; tools?.classList?.remove?.('idle');
    stageZoom = 1; zoomPanX = 0; zoomPanY = 0; updateZoomUi();
    setAudio(false); screenMode = false; neutral(); screenLayout();
    try { navigator.keyboard?.unlock?.(); } catch (e) {}
    try { screen.orientation?.unlock(); } catch (e) {}
  }
});
window.addEventListener('resize', () => { clampZoomPan(); screenLayout(); paintCursor(); });

$('mouseMenu').onclick = () => {
  const expanded = $('mouseTools').hidden;
  $('mouseTools').hidden = !expanded;
  $('mouseMenu').setAttribute('aria-expanded', String(expanded));
  wakeScreenTools();
};
if ($('screenZoomReset')) {
  $('screenZoomReset').onclick = () => {
    resetZoom(true);
    $('mouseTools').hidden = true;
    $('mouseMenu').setAttribute('aria-expanded', 'false');
    wakeScreenTools();
  };
}
if ($('screenPaste')) {
  $('screenPaste').onclick = () => {
    $('mouseTools').hidden = true;
    $('mouseMenu').setAttribute('aria-expanded', 'false');
    setPasteModalOpen(true);
    wakeScreenTools();
  };
}
if ($('virtualMouseToggle')) {
  $('virtualMouseToggle').onclick = () => {
    neutral();
    setVirtualMode(!virtualMode, true);
  };
}
$('pointerMode').onclick = () => {
  neutral();
  setVirtualMode(!virtualMode);
  $('mouseTools').hidden = true;
  $('mouseMenu').setAttribute('aria-expanded', 'false');
};
$('screenDrag').onclick = () => {
  if (socket?.readyState !== 1) return;
  screenHeld = !screenHeld;
  $('screenDrag').textContent = '拖动：' + (screenHeld ? '开' : '关');
  $('screenDrag').setAttribute('aria-pressed', String(screenHeld));
  absolute();
};
$('screenRight').onclick = () => {
  if (screenHeld) { screenHeld = false; absolute(0); resetScreenMouse(); }
  screenClick(2);
};

for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
  tools.addEventListener(type, e => e.stopPropagation());
}

stage.addEventListener('pointerdown', e => {
  if ((!screenMode && !virtualMode) || desktopScreenActive() || e.target.closest?.('#screenTools, #mouseBody, #vkbDrawer, #stageOverlay, #aiBadge, #pasteModal')) return;
  const p = localPoint(e);
  if (screenMode && e.pointerType !== 'mouse') {
    stageTouches.set(e.pointerId, p);
    if (stageTouches.size === 2) {
      screenGesture = null;
      const [p1, p2] = [...stageTouches.values()];
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midX = (p1.x + p2.x) / 2, midY = (p1.y + p2.y) / 2;
      twoFingerGesture = {
        startDist: dist,
        startZoom: stageZoom,
        startPanX: zoomPanX,
        startPanY: zoomPanY,
        startMidX: midX,
        startMidY: midY,
        lastMidX: midX,
        lastMidY: midY,
        scrollRem: 0,
        mode: stageZoom > 1.05 ? 'pinch' : null,
      };
      e.preventDefault();
      return;
    }
  }
  if (socket?.readyState !== 1 || screenGesture || twoFingerGesture) return;
  if (!virtualMode && !positionAt(e)) return;
  e.preventDefault(); stage.setPointerCapture(e.pointerId);
  const now = performance.now();
  screenGesture = { id: e.pointerId, x: p.x, y: p.y, startX: p.x, startY: p.y, moved: false, started: now, lastTime: now };
  if (screenHeld || bodyDragLocked) absolute(); else if (!virtualMode) absolute(0);
});

stage.addEventListener('pointermove', e => {
  if (stageTouches.has(e.pointerId)) {
    stageTouches.set(e.pointerId, localPoint(e));
  }
  if (twoFingerGesture && stageTouches.size >= 2) {
    e.preventDefault();
    const [p1, p2] = [...stageTouches.values()];
    const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    const midX = (p1.x + p2.x) / 2, midY = (p1.y + p2.y) / 2;
    if (!twoFingerGesture.mode) {
      const dDist = Math.abs(dist - twoFingerGesture.startDist);
      const dMidY = Math.abs(midY - twoFingerGesture.startMidY);
      if (dMidY > 12 && dDist < dMidY * 0.9) twoFingerGesture.mode = 'scroll';
      else if (dDist > 16) twoFingerGesture.mode = 'pinch';
    }
    if (twoFingerGesture.mode === 'pinch') {
      const nextZoom = Math.max(1, Math.min(3, twoFingerGesture.startZoom * (dist / twoFingerGesture.startDist)));
      const contentMidX = (twoFingerGesture.startMidX - twoFingerGesture.startPanX) / twoFingerGesture.startZoom;
      const contentMidY = (twoFingerGesture.startMidY - twoFingerGesture.startPanY) / twoFingerGesture.startZoom;
      stageZoom = nextZoom;
      zoomPanX = midX - contentMidX * stageZoom;
      zoomPanY = midY - contentMidY * stageZoom;
      clampZoomPan();
      updateZoomUi();
      paintCursor(false);
    } else if (twoFingerGesture.mode === 'scroll' && socket?.readyState === 1) {
      twoFingerGesture.scrollRem += (midY - twoFingerGesture.lastMidY);
      const ticks = Math.trunc(twoFingerGesture.scrollRem / 14);
      if (ticks) {
        twoFingerGesture.scrollRem -= ticks * 14;
        const sign = invertWheel ? -1 : 1;
        const delta = Math.max(-127, Math.min(127, sign * ticks));
        sendAbsolute(bodyButton | (bodyDragLocked || screenHeld ? 1 : 0), delta);
      }
    }
    twoFingerGesture.lastMidX = midX;
    twoFingerGesture.lastMidY = midY;
    return;
  }
  if (!screenGesture || screenGesture.id !== e.pointerId) return;
  e.preventDefault();
  const p = localPoint(e), g = screenGesture, now = performance.now();
  if (Math.hypot(p.x - g.startX, p.y - g.startY) > 6) g.moved = true;
  if (virtualMode) {
    applyVirtualDelta(p.x - g.x, p.y - g.y, now - g.lastTime);
  } else positionAt(e);
  g.x = p.x; g.y = p.y; g.lastTime = now;
  scheduleVirtualMove();
});

stage.addEventListener('pointerup', e => {
  stageTouches.delete(e.pointerId);
  if (twoFingerGesture && stageTouches.size < 2) {
    twoFingerGesture = null;
    if (stageZoom <= 1.04) resetZoom(true);
    return;
  }
  if (screenGesture?.id !== e.pointerId) return;
  e.preventDefault();
  const tap = !screenGesture.moved && (performance.now() - screenGesture.started < 260);
  screenGesture = null;
  if (tap && !screenHeld && !bodyDragLocked) screenClick(1);
});
stage.addEventListener('pointercancel', e => {
  stageTouches.delete(e.pointerId);
  if (twoFingerGesture && stageTouches.size < 2) twoFingerGesture = null;
  if (screenGesture) neutral();
});

// A desktop mouse sends hover positions and holds buttons until pointerup (both windowed seamless and fullscreen desktop).
function desktopAbsoluteActive() {
  if (mouseMode !== 'absolute' || document.pointerLockElement) return false;
  if (screenMode) return desktopScreenActive();
  return !touchPrimary.matches;
}
function desktopPointerReady(e) {
  return desktopAbsoluteActive() && e.pointerType === 'mouse' && socket?.readyState === 1;
}
function reportDesktopPointer(nextButtons, scroll = 0) {
  if (desktopPointerFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(desktopPointerFrame);
  desktopPointerFrame = 0;
  desktopButtons = nextButtons;
  sendAbsolute(desktopButtons, scroll);
}
stage.addEventListener('pointerdown', e => {
  if (e.target.closest?.('#screenTools, #stageOverlay, #mouseBody, #vkbDrawer, #aiBadge')) return;
  const nextButtons = e.buttons & 7;
  if (!desktopPointerReady(e) || !nextButtons || !positionAt(e)) return;
  e.preventDefault();
  stage.focus();
  stage.setPointerCapture(e.pointerId);
  reportDesktopPointer(nextButtons);
});
stage.addEventListener('pointermove', e => {
  if (e.target.closest?.('#screenTools, #stageOverlay, #mouseBody, #vkbDrawer, #aiBadge')) return;
  if (!desktopPointerReady(e) || !positionAt(e, desktopButtons !== 0)) return;
  const nextButtons = e.buttons & 7;
  if (desktopButtons && nextButtons !== desktopButtons) {
    reportDesktopPointer(nextButtons);
  } else if (!desktopPointerFrame) {
    desktopPointerFrame = requestAnimationFrame(() => reportDesktopPointer(desktopButtons));
  }
});
stage.addEventListener('pointerup', e => {
  if (!desktopPointerReady(e) || !desktopButtons) return;
  positionAt(e, true);
  reportDesktopPointer(0);
});
for (const type of ['pointercancel', 'lostpointercapture']) {
  stage.addEventListener(type, e => { if (e.pointerType === 'mouse' && desktopButtons) reportDesktopPointer(0); });
}
stage.addEventListener('wheel', e => {
  if (!desktopAbsoluteActive() || e.target.closest?.('#screenTools, #stageOverlay, #mouseBody, #vkbDrawer') || socket?.readyState !== 1 || !positionAt(e, desktopButtons !== 0)) return;
  e.preventDefault();
  if (e.deltaY) reportDesktopPointer(desktopButtons, (invertWheel ? 1 : -1) * Math.sign(e.deltaY));
}, { passive: false });
paintCursor();

// The floating mouse handle can be moved away from desktop controls.
let toolGesture = null, toolMoved = false;
$('mouseMenu').addEventListener('pointerdown', e => {
  e.preventDefault();
  wakeScreenTools();
  const p = localPoint(e);
  toolMoved = false;
  toolGesture = { id: e.pointerId, x: p.x, y: p.y, left: tools.offsetLeft, top: tools.offsetTop };
  $('mouseMenu').setPointerCapture(e.pointerId);
});
$('mouseMenu').addEventListener('pointermove', e => {
  if (toolGesture?.id !== e.pointerId) return;
  const p = localPoint(e), g = toolGesture;
  if (Math.hypot(p.x - g.x, p.y - g.y) > 6) toolMoved = true;
  if (!toolMoved) return;
  tools.style.right = 'auto';
  tools.style.left = Math.max(0, Math.min(stage.clientWidth - tools.offsetWidth, g.left + p.x - g.x)) + 'px';
  tools.style.top = Math.max(0, Math.min(stage.clientHeight - tools.offsetHeight, g.top + p.y - g.y)) + 'px';
});
$('mouseMenu').addEventListener('pointerup', () => { toolGesture = null; });
$('mouseMenu').addEventListener('pointercancel', () => { toolGesture = null; });
$('mouseMenu').addEventListener('click', e => {
  if (toolMoved) { e.stopImmediatePropagation(); e.preventDefault(); toolMoved = false; }
}, true);

// A mouse-shaped control keeps the thumb below the target and gives each button its own hit area.
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
  $('mouseBody').addEventListener(type, e => e.stopPropagation());
}
$('bodyMove').addEventListener('pointerdown', e => {
  e.preventDefault();
  if (socket?.readyState !== 1 || bodyGesture) return;
  const p = localPoint(e), now = performance.now();
  bodyGesture = { id: e.pointerId, x: p.x, y: p.y, startX: p.x, startY: p.y, moved: false, started: now, lastTime: now };
  e.currentTarget.setPointerCapture(e.pointerId);
});
$('bodyMove').addEventListener('pointermove', e => {
  if (bodyGesture?.id !== e.pointerId) return;
  e.preventDefault();
  const p = localPoint(e), now = performance.now();
  if (Math.hypot(p.x - bodyGesture.startX, p.y - bodyGesture.startY) > 6) bodyGesture.moved = true;
  applyVirtualDelta(p.x - bodyGesture.x, p.y - bodyGesture.y, now - bodyGesture.lastTime);
  bodyGesture.x = p.x; bodyGesture.y = p.y; bodyGesture.lastTime = now;
  scheduleVirtualMove();
});
$('bodyMove').addEventListener('pointerup', e => {
  if (bodyGesture?.id !== e.pointerId) return;
  const tap = !bodyGesture.moved && (performance.now() - bodyGesture.started < 240);
  bodyGesture = null;
  if (tap && !bodyDragLocked && !screenHeld) screenClick(1);
});
$('bodyMove').addEventListener('pointercancel', () => { neutral(); });

for (const [id, bit] of [['bodyLeft', 1], ['bodyRight', 2]]) {
  const button = $(id);
  let active = null;
  button.addEventListener('pointerdown', e => {
    e.preventDefault();
    if (socket?.readyState !== 1 || active !== null) return;
    active = e.pointerId;
    button.setPointerCapture(e.pointerId);
    bodyButton |= bit;
    button.classList?.add?.('pressed');
    haptic(8);
    pulseCursor(bit === 2);
    absolute();
  });
  const up = e => {
    if (active !== e.pointerId) return;
    e.preventDefault();
    active = null;
    bodyButton &= ~bit;
    button.classList?.remove?.('pressed');
    absolute();
  };
  button.addEventListener('pointerup', up);
  button.addEventListener('pointercancel', up);
  button.addEventListener('lostpointercapture', up);
}

// Wheel gestures use stage coordinates so scrolling follows the rotated mouse; tapping sends middle-click.
const bodyWheel = $('bodyWheel');
bodyWheel.addEventListener('pointerdown', e => {
  e.preventDefault();
  if (socket?.readyState !== 1 || wheelGesture) return;
  const y = localPoint(e).y;
  wheelGesture = { id: e.pointerId, startY: y, y, remainder: 0, moved: false };
  bodyWheel.setPointerCapture(e.pointerId);
  bodyWheel.classList?.add?.('scrolling');
});
bodyWheel.addEventListener('pointermove', e => {
  if (wheelGesture?.id !== e.pointerId) return;
  e.preventDefault();
  const y = localPoint(e).y;
  if (Math.abs(y - wheelGesture.startY) > 6) wheelGesture.moved = true;
  wheelGesture.remainder += y - wheelGesture.y;
  wheelGesture.y = y;
  const ticks = Math.trunc(wheelGesture.remainder / 12);
  if (!ticks) return;
  const sign = invertWheel ? 1 : -1;
  const delta = Math.max(-127, Math.min(127, sign * ticks));
  wheelGesture.remainder -= ticks * 12;
  haptic(4);
  sendAbsolute(bodyButton | (bodyDragLocked || screenHeld ? 1 : 0), delta);
});
function endWheel(e) {
  if (wheelGesture?.id !== e.pointerId) return;
  const tap = !wheelGesture.moved && e.type === 'pointerup';
  wheelGesture = null;
  bodyWheel.classList?.remove?.('scrolling');
  if (tap) screenClick(4);
}
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  bodyWheel.addEventListener(type, endWheel);
}

if ($('bodyDblClick')) {
  $('bodyDblClick').onclick = () => {
    if (socket?.readyState !== 1) {
      notify('请先接管键鼠后再点击。');
      return;
    }
    if (bodyDragLocked) {
      bodyDragLocked = false;
      $('bodyDragLock')?.setAttribute?.('aria-pressed', 'false');
    }
    haptic([8, 45, 8]);
    pulseCursor(false);
    clearTimeout(bodyDblTimer);
    sendAbsolute(1);
    bodyDblTimer = setTimeout(() => {
      sendAbsolute(0);
      bodyDblTimer = setTimeout(() => {
        pulseCursor(false);
        sendAbsolute(1);
        bodyDblTimer = setTimeout(() => {
          bodyDblTimer = null;
          sendAbsolute(0);
        }, 45);
      }, 65);
    }, 45);
  };
}

if ($('bodyDragLock')) {
  $('bodyDragLock').onclick = () => {
    if (socket?.readyState !== 1) {
      notify('请先接管键鼠后再使用拖曳锁。');
      return;
    }
    bodyDragLocked = !bodyDragLocked;
    haptic(12);
    $('bodyDragLock').setAttribute('aria-pressed', String(bodyDragLocked));
    absolute();
  };
}

if ($('bodyClose')) {
  $('bodyClose').onclick = () => {
    neutral();
    setVirtualMode(false);
  };
}

// ==================== UU-Style Full Virtual Keyboard ====================
function activeVkbMods() {
  let mask = 0;
  for (const bit of [1, 2, 4, 8]) {
    if (vkbModState[bit] > 0) mask |= bit;
  }
  return mask;
}

function renderVkbModifiers() {
  if (typeof document.querySelectorAll !== 'function') return;
  const shiftOn = vkbModState[2] > 0;
  document.querySelectorAll('.vkb-mod[data-vkb-mod]').forEach(btn => {
    const bit = Number(btn.dataset?.vkbMod) || 0;
    const st = vkbModState[bit] || 0;
    const stateName = st === 2 ? 'lock' : st === 1 ? 'once' : 'off';
    if (btn.dataset) btn.dataset.state = stateName;
    btn.setAttribute?.('aria-pressed', String(st > 0));
  });
  if ($('vkbDrawer')?.classList) $('vkbDrawer').classList.toggle('vkb-shifted', shiftOn);
  document.querySelectorAll('.vkb-key[data-vkb-usage]').forEach(btn => {
    if (btn.dataset?.vkbExtraMods) return;
    if (btn.dataset && !btn.dataset.base) btn.dataset.base = btn.textContent;
    const base = btn.dataset?.base || btn.textContent;
    if (btn.dataset?.shift) {
      btn.textContent = shiftOn ? btn.dataset.shift : base;
    } else if (/^[a-z]$/.test(base)) {
      btn.textContent = shiftOn ? base.toUpperCase() : base;
    }
  });
}

function clearVkbModifiers(onlyOnce = false) {
  let changed = false;
  for (const bit of [1, 2, 4, 8]) {
    if (vkbModState[bit] === 1 || (!onlyOnce && vkbModState[bit] > 0)) {
      vkbModState[bit] = 0;
      changed = true;
    }
  }
  if (changed) renderVkbModifiers();
}

function setVkbFn(fn) {
  vkbFn = Boolean(fn);
  if ($('vkbMainLayer')) $('vkbMainLayer').hidden = vkbFn;
  if ($('vkbFnLayer')) $('vkbFnLayer').hidden = !vkbFn;
  if ($('vkbFnToggle')) $('vkbFnToggle').setAttribute('aria-pressed', String(vkbFn));
}

function setVkbOpen(open) {
  vkbOpen = Boolean(open);
  if ($('vkbDrawer')) $('vkbDrawer').hidden = !vkbOpen;
  if ($('vkbToggle')) $('vkbToggle').setAttribute('aria-pressed', String(vkbOpen));
  if ($('screenVkb')) $('screenVkb').setAttribute('aria-pressed', String(vkbOpen));
  if (vkbOpen) {
    closeMacroMenu();
    setPasteModalOpen(false);
    if ($('vkbNoControl')) $('vkbNoControl').hidden = controlActive;
    if ($('vkbTakeControl')) $('vkbTakeControl').disabled = !loggedIn || !usbReady || controlActive;
    renderVkbModifiers();
  } else {
    clearVkbModifiers(false);
  }
  if (screenMode && virtualMode) paintCursor(true);
}

function sendVkbKey(usage, extraMods = 0) {
  if (socket?.readyState !== 1) {
    notify('请先点击“立即接管”或“接管键鼠”后再使用虚拟键盘。');
    return;
  }
  haptic(6);
  const combinedMods = activeVkbMods() | extraMods;
  send({ type: 'key', mods: combinedMods, keys: usage ? [usage] : [] });
  setTimeout(() => {
    if (socket?.readyState === 1) send({ type: 'key', mods: 0, keys: [] });
  }, 45);
  clearVkbModifiers(true);
}

if ($('vkbToggle')) {
  $('vkbToggle').onclick = () => setVkbOpen(!vkbOpen);
}
if ($('screenVkb')) {
  $('screenVkb').onclick = () => {
    $('mouseTools').hidden = true;
    $('mouseMenu').setAttribute('aria-expanded', 'false');
    setVkbOpen(!vkbOpen);
  };
}
if ($('vkbClose')) {
  $('vkbClose').onclick = () => setVkbOpen(false);
}
if ($('vkbFnToggle')) {
  $('vkbFnToggle').onclick = () => setVkbFn(!vkbFn);
}
if ($('vkbTakeControl')) {
  $('vkbTakeControl').onclick = () => {
    if (!socket && !$('control').disabled) $('control').click();
  };
}
if ($('vkbChineseBtn')) {
  $('vkbChineseBtn').onclick = () => {
    setVkbOpen(false);
    setPasteModalOpen(true);
  };
}
if ($('vkbDrawer') && typeof $('vkbDrawer').addEventListener === 'function') {
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
    $('vkbDrawer').addEventListener(type, e => e.stopPropagation());
  }
}
if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('.vkb-chip[data-vkb-combo]').forEach(btn => {
    btn.onclick = () => {
      if (socket?.readyState !== 1) {
        notify('请先接管键鼠后再发送组合键。');
        return;
      }
      const [mStr, uStr] = String(btn.dataset?.vkbCombo || '0:0').split(':');
      const m = Number(mStr) || 0, u = Number(uStr) || 0;
      send({ type: 'key', mods: m, keys: u ? [u] : [] });
      setTimeout(() => {
        if (socket?.readyState === 1) send({ type: 'key', mods: 0, keys: [] });
      }, 65);
    };
  });
  document.querySelectorAll('.vkb-mod[data-vkb-mod]').forEach(btn => {
    btn.onclick = () => {
      const bit = Number(btn.dataset?.vkbMod) || 0;
      if (!bit) return;
      vkbModState[bit] = (vkbModState[bit] + 1) % 3;
      renderVkbModifiers();
    };
  });
  document.querySelectorAll('.vkb-key[data-vkb-usage]').forEach(btn => {
    let holdTimer = 0;
    let holdFired = false;
    const clearHold = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; } };
    if (btn.dataset?.shift && typeof btn.addEventListener === 'function') {
      btn.addEventListener('pointerdown', () => {
        clearHold();
        holdFired = false;
        const usage = Number(btn.dataset?.vkbUsage) || 0;
        if (!usage) return;
        holdTimer = setTimeout(() => {
          holdTimer = 0;
          holdFired = true;
          sendVkbKey(usage, 2);
        }, 360);
      });
      for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
        btn.addEventListener(ev, clearHold);
      }
    }
    btn.onclick = () => {
      if (holdFired) { holdFired = false; return; }
      const usage = Number(btn.dataset?.vkbUsage) || 0;
      const extraMods = Number(btn.dataset?.vkbExtraMods) || 0;
      if (usage) sendVkbKey(usage, extraMods);
    };
  });
}
