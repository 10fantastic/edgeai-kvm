'use strict';
const $ = id => document.getElementById(id), video = $('video'), stage = $('stage');

function setPillTone(id, tone) {
  const el = $(id);
  if (el && el.dataset) el.dataset.tone = tone;
  if (el && typeof el.textContent === 'string') {
    const t = el.textContent.trim();
    el.title = t;
    if (el.dataset) el.dataset.tip = t;
  }
}

let toastTimer = null;
function showToast(text, duration = 2000) {
  const el = $('toast');
  if (!el || !text) return;
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, duration);
}

function notify(text, withToast = true) {
  if ($('message')) $('message').textContent = text;
  if (withToast) showToast(text);
}
