'use strict';

// Google-only build: Chrome on Android for recording, live preview and install;
// Gemini API (one Google key) for transcripts and summaries; Android share sheet
// for sending to Google Docs, Drive, Gmail and Keep.

// ---------- Settings (kept in this browser only) ----------
const SETTINGS_KEY = 'recorder.settings';
const DEFAULTS = { geminiKey: '', geminiModel: 'gemini-2.5-flash' };
function getSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function putSettings(s) { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); }

// ---------- Small helpers ----------
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;   // omit absent attributes
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
    else if (k === 'text') n.textContent = v;
    else if (k === 'class') n.className = v;
    else if (v === true) n.setAttribute(k, '');
    else n.setAttribute(k, v);
  }
  for (const c of kids) if (c != null) n.append(c);
  return n;
}
function fmt(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(x)}` : `${p(m)}:${p(x)}`;
}
function toSec(t) { return String(t).split(':').reduce((a, v) => a * 60 + Number(v), 0); }
function safeName(s) { return (s || 'recording').replace(/[^\w\- ]+/g, '').trim() || 'recording'; }
function setStatus(msg, isErr = false) {
  const s = $('status');
  s.textContent = msg;
  s.className = isErr ? 'msg err' : 'msg';
}

// ---------- IndexedDB storage ----------
const dbp = new Promise((resolve, reject) => {
  const r = indexedDB.open('recorder', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('recordings', { keyPath: 'id' });
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
async function tx(mode, fn) {
  const db = await dbp;
  return new Promise((resolve, reject) => {
    const t = db.transaction('recordings', mode);
    const req = fn(t.objectStore('recordings'));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const dbPut = rec => tx('readwrite', s => s.put(rec));
const dbDel = id => tx('readwrite', s => s.delete(id));
const dbGet = id => tx('readonly', s => s.get(id));
const dbAll = () => tx('readonly', s => s.getAll());

// ---------- Views ----------
let currentId = null;
let currentUrl = null;
function showView(name) {
  $('viewRec').classList.toggle('hidden', name !== 'rec');
  $('viewLib').classList.toggle('hidden', name !== 'lib');
  $('viewDetail').classList.toggle('hidden', name !== 'detail');
  $('tabRec').classList.toggle('on', name === 'rec');
  $('tabLib').classList.toggle('on', name === 'lib' || name === 'detail');
  if (name === 'lib') renderList();
}
$('tabRec').onclick = () => { currentId = null; showView('rec'); };
$('tabLib').onclick = () => { currentId = null; showView('lib'); };

// ---------- Recording (Chrome: MediaRecorder + webm/opus) ----------
let stream = null, recorder = null, chunks = [], startedAt = 0, lastDuration = 0;
let tick = null, recog = null, wakeLock = null, mimeUsed = '', recording = false;
const big = $('big');
big.onclick = () => (recording ? stopRecording() : startRecording());

async function startRecording() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    setStatus(e.name === 'NotAllowedError'
      ? 'Microphone blocked. Tap the lock icon in the address bar and allow Microphone.'
      : 'Could not open the microphone: ' + e.message, true);
    return;
  }
  mimeUsed = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
    .find(m => MediaRecorder.isTypeSupported(m)) || '';
  recorder = new MediaRecorder(stream, { ...(mimeUsed ? { mimeType: mimeUsed } : {}), audioBitsPerSecond: 32000 });
  chunks = [];
  recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = onRecorded;
  recorder.start(1000);

  recording = true;
  startedAt = Date.now();
  tick = setInterval(() => { $('timer').textContent = fmt(Date.now() - startedAt); }, 250);
  big.textContent = 'Stop';
  big.classList.add('on');
  $('live').textContent = '';
  setStatus('Recording…');
  startLivePreview();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
}

function stopRecording() {
  recording = false;
  lastDuration = Date.now() - startedAt;
  clearInterval(tick);
  big.textContent = 'Record';
  big.classList.remove('on');
  if (recog) { recog.onend = null; try { recog.stop(); } catch {} recog = null; }
  if (recorder && recorder.state !== 'inactive') recorder.stop();   // onRecorded runs next
  setStatus('Saving…');
}

// Chrome's speech recognition (Google's service). Preview only; the saved transcript comes from Gemini.
function startLivePreview() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    $('live').textContent = 'Live preview needs Chrome. The transcript is still created after you stop.';
    return;
  }
  recog = new SR();
  recog.continuous = true;
  recog.interimResults = true;
  recog.lang = navigator.language || 'en-US';
  let finals = '';
  recog.onresult = e => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finals += r[0].transcript + ' ';
      else interim += r[0].transcript;
    }
    $('live').textContent = finals + interim;
  };
  // Chrome stops recognition after a pause; restart it while recording.
  recog.onend = () => { if (recording && recog) { try { recog.start(); } catch {} } };
  recog.onerror = e => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      $('live').textContent = 'Live preview blocked by Chrome. Recording continues.';
      recog = null;
    }
  };
  try { recog.start(); } catch {}
}

async function onRecorded() {
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  wakeLock?.release?.().catch?.(() => {});
  wakeLock = null;

  const type = recorder.mimeType || mimeUsed || 'audio/webm';
  const blob = new Blob(chunks, { type });
  chunks = [];
  const now = new Date();
  const rec = {
    id: (crypto.randomUUID?.() ?? String(Date.now()) + Math.random().toString(16).slice(2)),
    title: 'Recording ' + now.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }),
    createdAt: now.toISOString(),
    durationMs: lastDuration,
    mime: type.split(';')[0],
    blob,
    transcript: null,         // [{start, speaker, text}]
    transcriptStatus: 'none', // none | working | done | error
    summary: null,
    summaryStatus: 'none',
    error: '',
  };
  await dbPut(rec);
  const hasKey = !!getSettings().geminiKey;
  setStatus(hasKey ? 'Saved. Transcribing…' : 'Saved. Add a Gemini API key in Settings to transcribe.');
  if (hasKey) transcribe(rec.id);
  showView('lib');
}

// ---------- Gemini API (transcripts and summaries) ----------
const GEM = 'https://generativelanguage.googleapis.com';
const TRANSCRIPT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    segments: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          start: { type: 'STRING' },
          speaker: { type: 'STRING' },
          text: { type: 'STRING' },
        },
        required: ['start', 'speaker', 'text'],
      },
    },
  },
  required: ['segments'],
};
const TRANSCRIPT_PROMPT =
  'Transcribe this audio verbatim in the language it is spoken in. Split it into segments at natural pauses ' +
  'or speaker changes. For each segment give "start" as the time from the beginning in m:ss (use h:mm:ss after an hour), ' +
  'a "speaker" label such as "Speaker 1" (keep labels consistent across the recording; use "Speaker 1" if only one voice), ' +
  'and the "text". Return only the JSON object.';
const SUMMARY_PROMPT =
  'Summarize this recording transcript. Use these headings: Summary, Key points, Action items (with owners if named), ' +
  'Open questions. Be concise and use only what the transcript says.';

async function gemini(path, key, body) {
  const r = await fetch(GEM + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || ('Gemini error ' + r.status));
  return j;
}
function geminiText(j) {
  return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
}
function generatePath(model) {
  return `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// Large recordings go through the Gemini Files API (resumable upload).
async function geminiUpload(blob, mime, key) {
  const start = await fetch(GEM + '/upload/v1beta/files', {
    method: 'POST',
    headers: {
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(blob.size),
      'X-Goog-Upload-Header-Content-Type': mime,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'recording' } }),
  });
  if (!start.ok) throw new Error('Audio upload could not start (' + start.status + ').');
  const uploadUrl = start.headers.get('x-goog-upload-url');
  const up = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: blob,
  });
  if (!up.ok) throw new Error('Audio upload failed (' + up.status + ').');
  let file = (await up.json()).file;
  for (let i = 0; i < 90 && file.state === 'PROCESSING'; i++) {
    await sleep(2000);
    const r = await fetch(`${GEM}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key } });
    file = await r.json();
  }
  if (file.state !== 'ACTIVE') throw new Error('Uploaded audio was not ready (' + file.state + ').');
  return file;
}

async function geminiTranscribe(blob, mime, s) {
  let media;
  if (blob.size <= 10 * 1024 * 1024) {
    media = { inline_data: { mime_type: mime, data: await blobToBase64(blob) } };
  } else {
    const f = await geminiUpload(blob, mime, s.geminiKey);
    media = { file_data: { mime_type: mime, file_uri: f.uri } };
  }
  const j = await gemini(generatePath(s.geminiModel), s.geminiKey, {
    contents: [{ parts: [media, { text: TRANSCRIPT_PROMPT }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: TRANSCRIPT_SCHEMA, temperature: 0 },
  });
  const text = geminiText(j);
  if (!text) throw new Error('No transcript returned (' + (j.candidates?.[0]?.finishReason || 'unknown reason') + ').');
  return JSON.parse(text).segments || [];
}

async function transcribe(id) {
  const s = getSettings();
  const rec = await dbGet(id);
  if (!rec) return;
  if (!s.geminiKey) { setStatus('Add a Gemini API key in Settings first.', true); return; }
  rec.transcriptStatus = 'working';
  rec.error = '';
  await dbPut(rec);
  refresh(id);
  try {
    rec.transcript = await geminiTranscribe(rec.blob, rec.mime, s);
    rec.transcriptStatus = 'done';
  } catch (e) {
    rec.transcriptStatus = 'error';
    rec.error = e.message;
  }
  await dbPut(rec);
  refresh(id);
}

async function summarize(id) {
  const s = getSettings();
  const rec = await dbGet(id);
  if (!rec?.transcript) return;
  if (!s.geminiKey) { alert('Add your Gemini API key in Settings first.'); return; }
  rec.summaryStatus = 'working';
  rec.error = '';
  await dbPut(rec);
  refresh(id);
  try {
    const text = rec.transcript.map(x => `[${x.start}] ${x.speaker}: ${x.text}`).join('\n');
    const j = await gemini(generatePath(s.geminiModel), s.geminiKey, {
      contents: [{ parts: [{ text: SUMMARY_PROMPT + '\n\n<transcript>\n' + text + '\n</transcript>' }] }],
      generationConfig: { temperature: 0.2 },
    });
    rec.summary = geminiText(j).trim();
    if (!rec.summary) throw new Error('No summary returned.');
    rec.summaryStatus = 'done';
  } catch (e) {
    rec.summaryStatus = 'error';
    rec.error = e.message;
  }
  await dbPut(rec);
  refresh(id);
}

// ---------- Library ----------
async function renderList() {
  const list = $('list');
  const recs = ((await dbAll()) || []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  list.replaceChildren();
  $('empty').classList.toggle('hidden', recs.length > 0);
  for (const r of recs) {
    const badges = [];
    if (r.transcriptStatus === 'done') badges.push(el('span', { class: 'badge ok', text: 'Transcript' }));
    if (r.transcriptStatus === 'working') badges.push(el('span', { class: 'badge', text: 'Transcribing…' }));
    if (r.transcriptStatus === 'error') badges.push(el('span', { class: 'badge err', text: 'Transcript failed' }));
    if (r.summaryStatus === 'done') badges.push(el('span', { class: 'badge ok', text: 'Summary' }));
    list.append(el('button', { class: 'item', on: { click: () => openDetail(r.id) } },
      el('h2', { text: r.title }),
      el('small', { text: `${new Date(r.createdAt).toLocaleString()} · ${fmt(r.durationMs)}` }),
      el('div', { style: 'margin-top:8px' }, ...badges),
    ));
  }
}

// ---------- Detail ----------
async function openDetail(id) {
  currentId = id;
  showView('detail');
  await renderDetail(id);
}

async function refresh(id) {
  if (currentId === id) await renderDetail(id);
  if (!$('viewLib').classList.contains('hidden')) renderList();
}

async function renderDetail(id) {
  const rec = await dbGet(id);
  const v = $('viewDetail');
  v.replaceChildren();
  if (!rec) { v.append(el('div', { class: 'msg', text: 'Recording not found.' })); return; }

  if (currentUrl) URL.revokeObjectURL(currentUrl);
  currentUrl = URL.createObjectURL(rec.blob);
  const audio = el('audio', { controls: true, preload: 'metadata', src: currentUrl });

  const s = getSettings();
  const btn = (label, fn, cls = '', disabled = false) =>
    el('button', { class: cls, on: { click: fn }, disabled, text: label });

  const actions = el('div', { class: 'row' },
    btn('Back', () => showView('lib')),
    btn(rec.transcriptStatus === 'done' ? 'Re-transcribe' : 'Transcribe',
      () => transcribe(id), 'primary', rec.transcriptStatus === 'working' || !s.geminiKey),
    btn('Summarize', () => summarize(id), '',
      !rec.transcript || rec.summaryStatus === 'working' || !s.geminiKey),
    btn('Share', () => shareRec(rec), '', !rec.transcript && !rec.summary),
    btn('Copy', () => copyText(buildText(rec)), '', !rec.transcript && !rec.summary),
    btn('Export .txt', () => exportText(rec), '', !rec.transcript && !rec.summary),
    btn('Rename', async () => {
      const name = prompt('New title', rec.title);
      if (name && name.trim()) { rec.title = name.trim(); await dbPut(rec); refresh(id); }
    }),
    btn('Delete', async () => {
      if (confirm('Delete this recording and its transcript?')) {
        await dbDel(id);
        currentId = null;
        showView('lib');
      }
    }, 'danger'),
  );

  const notes = [];
  if (!s.geminiKey) notes.push('Add a Gemini API key in Settings to create a transcript and summary.');
  if (rec.transcriptStatus === 'error' || rec.summaryStatus === 'error') {
    notes.push('Error: ' + (rec.error || 'unknown error'));
  }
  if (rec.transcriptStatus === 'working') notes.push('Transcribing… this can take a minute for long recordings.');
  if (rec.summaryStatus === 'working') notes.push('Writing summary…');

  v.append(
    el('h2', { text: rec.title }),
    el('div', { class: 'msg', text: `${new Date(rec.createdAt).toLocaleString()} · ${fmt(rec.durationMs)}` }),
    el('div', { style: 'margin:12px 0' }, audio),
    actions,
    ...notes.map(n => el('div', { class: 'msg', text: n })),
  );

  if (rec.summary) {
    v.append(el('div', { class: 'card' },
      el('div', { class: 'msg', style: 'margin:0 0 8px', text: 'Summary' }),
      el('div', { class: 'summary', text: rec.summary })));
  }

  if (rec.transcript) {
    const list = el('div', { class: 'card' }, el('div', { class: 'msg', style: 'margin:0 0 8px', text: 'Transcript (tap a line to jump)' }));
    for (const seg of rec.transcript) {
      list.append(el('div', {
        class: 'seg',
        on: { click: () => { audio.currentTime = toSec(seg.start); audio.play().catch(() => {}); } },
      },
        el('b', { text: seg.start }),
        el('div', {}, el('span', { class: 'sp', text: seg.speaker }), el('span', { text: seg.text })),
      ));
    }
    v.append(list);
  }
}

function buildText(rec) {
  const parts = [];
  if (rec.summary) parts.push('SUMMARY\n' + rec.summary, '');
  if (rec.transcript) {
    parts.push('TRANSCRIPT');
    for (const x of rec.transcript) parts.push(`[${x.start}] ${x.speaker}: ${x.text}`);
  }
  return parts.join('\n');
}

// Chrome on Android: the share sheet lists Google Docs, Drive, Gmail, Keep and more.
async function shareRec(rec) {
  const text = rec.title + '\n\n' + buildText(rec);
  const file = new File([text], safeName(rec.title) + '.txt', { type: 'text/plain' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ title: rec.title, files: [file] });
    } else if (navigator.share) {
      await navigator.share({ title: rec.title, text });
    } else {
      exportText(rec);
    }
  } catch (e) {
    if (e.name !== 'AbortError') exportText(rec);   // share failed: fall back to a download
  }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); alert('Copied.'); }
  catch { alert('Could not copy. Select the text and copy it manually.'); }
}

function exportText(rec) {
  const blob = new Blob([rec.title + '\n\n' + buildText(rec)], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: safeName(rec.title) + '.txt' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------- Install (Chrome shows its own install prompt) ----------
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstall = e;
  $('install').hidden = false;
});
$('install').onclick = async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  $('install').hidden = true;
};
window.addEventListener('appinstalled', () => { $('install').hidden = true; });

// ---------- Settings dialog ----------
const dialog = $('settings');
$('gear').onclick = () => {
  const s = getSettings();
  $('gKey').value = s.geminiKey;
  $('gModel').value = s.geminiModel;
  dialog.showModal();
};
$('settingsCancel').onclick = () => dialog.close();
$('settingsForm').onsubmit = e => {
  e.preventDefault();
  putSettings({
    geminiKey: $('gKey').value.trim(),
    geminiModel: $('gModel').value.trim() || DEFAULTS.geminiModel,
  });
  dialog.close();
  setStatus('Settings saved.');
};

// ---------- Startup ----------
(async function init() {
  // A job that was running when the page closed can never finish; mark it so it can be retried.
  try {
    for (const r of (await dbAll()) || []) {
      let changed = false;
      if (r.transcriptStatus === 'working') { r.transcriptStatus = 'error'; r.error = 'Interrupted. Tap Transcribe to retry.'; changed = true; }
      if (r.summaryStatus === 'working') { r.summaryStatus = 'error'; r.error = 'Interrupted. Tap Summarize to retry.'; changed = true; }
      if (changed) await dbPut(r);
    }
  } catch (e) { console.warn(e); }
  if (!getSettings().geminiKey) setStatus('Tap Settings to add your Gemini API key for transcripts.');
  showView('rec');
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
