// Recording from the microphone (1 Dec 2026, the user's wish: "a button to record via mic and transcribe that").
// "Snimi" next to "Izaberi snimak" opens a window with a level meter, the time, Pauza/Nastavi, "Završi i transkribuj"
// and "Odbaci". The recording then goes the way of a picked file (app.js transcribeFiles: language and engine asked
// each time, as the user chose).
//
// Nothing is lost on the way: MediaRecorder hands over a part every few seconds and each is stored at once (store.js
// "rec"), so a closed tab, a crash or a sleeping computer keeps what was recorded; the start screen then offers it. A
// recording leaves "rec" only when it is a transcript (or the user throws it away), so cancelling the language
// question keeps it too. The screen is kept awake while recording, and leaving the page asks first (app.js).
//
// A second module that touches the DOM, like article-view.js; the parts that can be tested are exported on their own.

import { t } from './i18n.js';
import * as store from './store.js';
import { SAMPLE_RATE, TARGET_S, windows, isSilent, placePieces } from './speech.js';

/** A part every 5 s: at most that much is lost when the tab dies. */
export const PART_MS = 5000;

/** Speech is enough at 64 kbit/s (Opus); a 1-hour recording is about 29 MB. */
const BITS_PER_S = 64000;

/** The recording format: Opus in WebM (Chrome, Edge, Firefox), in Ogg, or AAC in MP4 (Safari); '' lets the browser pick. */
export function pickMime(isSupported) {
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']) {
    try { if (isSupported(m)) return m; } catch { /* not this one */ }
  }
  return '';
}

/** The file extension for a recording's type (the phone's bundle and the export keep it). */
export function extOf(mime) {
  const m = String(mime).toLowerCase();
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mp4') || m.includes('aac')) return 'm4a';
  return 'webm';
}

/** "Snimak 1. 12. 2026. 14:05": the transcript's title, renamed like any other. */
export function recTitle(date) {
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return `${t('recName')} ${date.toLocaleDateString('sr-Latn')} ${hm}`;
}

// Whisper while recording (1 Dec 2026). Step 0 measured in-browser Whisper at 1.15–2.7× real time on the Iris Xe
// laptop, so it cannot keep up: it gets a head start. Each full window (about 27 s, cut in a pause as for a file) is
// heard while recording goes on; at "Završi" the transcript starts with those lines and the usual transcription
// (app.js runAsr) resumes for the rest. One window hung for over 4 minutes in step 0: after LIVE_TIMEOUT_MS Whisper
// is given up for this recording, which goes on and is transcribed after "Završi".
export const LIVE_TIMEOUT_MS = 150_000;

/** The first full window of [buffer] (samples not yet heard), as [from, to), or null while less than one is there. */
export function readyWindow(buffer) {
  if (buffer.length < TARGET_S * SAMPLE_RATE) return null;
  return windows(buffer)[0] ?? null;
}

/** Pieces placed in a buffer that starts [offset] samples into the recording, moved to the recording's times. */
export function shiftPieces(pieces, offset) {
  const ms = Math.round((offset / SAMPLE_RATE) * 1000);
  return pieces.map((p) => ({ ...p, start: p.start + ms, end: p.end + ms }));
}

/** "4:07" or "1:02:33". */
export function clockOf(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ------------------------------------------------------------------ the page

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const button = (cls, text) => { const b = el('button', cls, text); b.type = 'button'; return b; };

const DEVICE_PREF = `${globalThis.BRAND?.storage ?? 'transkript'}-mic`;
const LIVE_PREF = `${globalThis.BRAND?.storage ?? 'transkript'}-rec-live`; // {on, lang}: the last choice

/** Whisper while recording: the audio not heard yet, how far it got, what it heard. */
const LV = {
  on: false,        // switched on for this recording, and still going (off after a hang or an error)
  lang: 'sr',
  ctx: null,        // the 16 kHz AudioContext with the tap (rec-tap.js)
  node: null,
  blocks: [],       // audio not heard yet, in the tap's blocks
  len: 0,
  done: 0,          // samples of the recording heard (or found silent) so far
  pieces: [],       // what Whisper heard, in the recording's times (ms)
  busy: false,      // a window is with Whisper
  inflight: null,   // that window's run (a promise), until it ends
  yielded: false,   // a transcription from the queue needs the graphics card: no more windows
  state: '',        // the line under the timer
  started: false,   // switched on when this recording started
  at: false,        // the line says "Whisper je na … od …" (kept current by the meter)
  token: 0,         // a newer recording makes an older window's answer count for nothing
};

const loadLivePref = () => {
  try { const v = JSON.parse(localStorage.getItem(LIVE_PREF) || '{}'); return { on: v.on !== false, lang: v.lang === 'en' ? 'en' : 'sr' }; } catch { return { on: true, lang: 'sr' }; }
};
const saveLivePref = (v) => { try { localStorage.setItem(LIVE_PREF, JSON.stringify(v)); } catch { /* private mode */ } };

const R = {
  deps: null,       // {transcribeFiles, transcribeRecording, confirmBox, downloadBlob, transcriber, resetTranscriber,
                    //  liveWhy, display, gentle} from app.js
  stream: null,     // the microphone
  ctx: null,        // AudioContext for the level meter
  analyser: null,
  raf: 0,
  mr: null,         // the MediaRecorder while recording (also while paused)
  meta: null,       // {id, startedAt, mime, ms} of the recording being made
  seq: 0,           // its last part's number
  saving: Promise.resolve(), // the parts are written in order, one after the other
  saveError: null,
  ranMs: 0,         // recorded time before the current stretch (pauses left out)
  runFrom: 0,       // when the current stretch began (0 while paused)
  timer: 0,
  wake: null,       // the screen wake lock
};

/** Whether the browser can record at all (getUserMedia, MediaRecorder, a secure page). */
export const canRecord = () => !!(globalThis.isSecureContext && navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder);

/** A recording is going (also paused): leaving the page asks first (app.js beforeunload). */
export const recBusy = () => R.mr != null;

const elapsed = () => R.ranMs + (R.runFrom ? Date.now() - R.runFrom : 0);

function showMsg(text, warn = false) {
  const n = $('#rec-msg');
  n.textContent = text;
  n.hidden = !text;
  n.classList.toggle('warn', warn);
}

/** Wired once, from app.js's wire(). */
export function setupRecorder(deps) {
  R.deps = deps;
  // the whole "ili [Snimi mikrofonom]" line, shown only where the browser can record and the file area shows
  const row = $('#rec-row');
  const sync = () => { row.hidden = !canRecord() || $('#drop').hidden; };
  new MutationObserver(sync).observe($('#drop'), { attributes: true, attributeFilter: ['hidden'] });
  sync();
  $('#rec-open').addEventListener('click', openRecorder);
  $('#rec-start').addEventListener('click', startRec);
  const pref = loadLivePref();
  $('#rec-lang').value = pref.lang;
  $('#rec-live-on').checked = pref.on;
  const keep = () => saveLivePref({ on: $('#rec-live-on').checked, lang: $('#rec-lang').value });
  $('#rec-lang').addEventListener('change', keep);
  $('#rec-live-on').addEventListener('change', () => { keep(); paintLiveChoice(); });
  $('#rec-pause').addEventListener('click', togglePause);
  $('#rec-done').addEventListener('click', finishRec);
  $('#rec-discard').addEventListener('click', discardRec);
  $('#rec-close').addEventListener('click', () => $('#dlg-rec').close()); // not closeOnBackdrop's dialog (app.js)
  $('#rec-device').addEventListener('change', () => {
    try { localStorage.setItem(DEVICE_PREF, $('#rec-device').value); } catch { /* private mode */ }
    if (!R.mr) openStream($('#rec-device').value); // the meter shows the chosen microphone before recording
  });
  const dlg = $('#dlg-rec');
  // Esc never ends a recording by accident; before it starts, closing lets the microphone go
  dlg.addEventListener('cancel', (e) => { if (R.mr) e.preventDefault(); });
  dlg.addEventListener('close', () => { if (!R.mr) releaseStream(); });
  document.addEventListener('visibilitychange', () => { if (R.mr && document.visibilityState === 'visible') keepAwake(); });
  renderLeft();
}

async function openRecorder() {
  const dlg = $('#dlg-rec');
  if (R.mr) { dlg.showModal(); return; } // still recording: the window comes back
  showMsg('');
  LV.state = '';
  $('#rec-live-lines').replaceChildren();
  R.liveWhy = 'recLiveChecking'; // until checkLive answers, "Počni" records without Whisper
  paint();
  dlg.showModal();
  await checkLive();
  let pref = '';
  try { pref = localStorage.getItem(DEVICE_PREF) || ''; } catch { /* none */ }
  await openStream(pref);
}

/** The microphone ([deviceId] or the default), its level on the meter, and the list of microphones. */
async function openStream(deviceId) {
  releaseStream();
  try {
    R.stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  } catch (e) {
    if (deviceId && e?.name === 'OverconstrainedError') return openStream(''); // that microphone is gone
    console.error(e);
    showMsg(t(e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'recDenied' : e?.name === 'NotFoundError' ? 'recNoMic' : 'recFailed',
      e?.message || String(e)), true);
    paint();
    return;
  }
  // the names of the microphones are known only once one may be used
  const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const sel = $('#rec-device');
  const used = R.stream.getAudioTracks()[0]?.getSettings().deviceId ?? '';
  sel.replaceChildren(...mics.map((d, i) => {
    const o = el('option', '', d.label || t('recMicN', i + 1));
    o.value = d.deviceId;
    return o;
  }));
  // the microphone in use, else the one asked for, else the system's default: never a blank choice (a picker that
  // showed blank looked as if the choice had not taken, 1 Dec 2026)
  const has = (v) => !!v && mics.some((d) => d.deviceId === v);
  sel.value = has(used) ? used : has(deviceId) ? deviceId : has('default') ? 'default' : (mics[0]?.deviceId ?? '');
  $('#rec-device-field').hidden = mics.length < 2;
  startMeter();
  paint();
}

function startMeter() {
  try {
    R.ctx = new AudioContext();
    const src = R.ctx.createMediaStreamSource(R.stream);
    R.analyser = R.ctx.createAnalyser();
    R.analyser.fftSize = 1024;
    src.connect(R.analyser);
  } catch (e) { console.warn('meter', e); return; }
  const buf = new Float32Array(R.analyser.fftSize);
  const bar = $('#rec-level-bar');
  const tick = () => {
    R.analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v));
    // in dB from -60 (silence) to 0, as a share of the bar; speech mostly sits in the upper half
    const db = peak > 0 ? 20 * Math.log10(peak) : -60;
    bar.style.width = `${Math.round(Math.min(1, Math.max(0, (db + 60) / 60)) * 100)}%`;
    $('#rec-time').textContent = clockOf(elapsed());
    if (LV.at) $('#rec-live-state').textContent = t('recLiveAt', clockOf((LV.done / SAMPLE_RATE) * 1000), clockOf(elapsed()));
    R.raf = requestAnimationFrame(tick);
  };
  R.raf = requestAnimationFrame(tick);
}

function releaseStream() {
  cancelAnimationFrame(R.raf);
  R.raf = 0;
  R.ctx?.close().catch(() => {});
  R.ctx = null;
  R.analyser = null;
  for (const tr of R.stream?.getTracks() ?? []) tr.stop();
  R.stream = null;
  const bar = $('#rec-level-bar');
  if (bar) bar.style.width = '0%';
}

async function keepAwake() {
  try { R.wake = await navigator.wakeLock?.request('screen'); } catch { /* not allowed or not there: recording goes on */ }
}

/** The buttons for the state: before, while recording, paused. */
function paint() {
  const recording = R.mr != null;
  const paused = recording && R.mr.state === 'paused';
  $('#rec-start').hidden = recording;
  $('#rec-start').disabled = !R.stream;
  $('#rec-pause').hidden = !recording;
  $('#rec-pause').textContent = t(paused ? 'recResume' : 'recPause');
  $('#rec-done').hidden = !recording;
  $('#rec-discard').hidden = !recording;
  $('#rec-close').hidden = recording;
  $('#rec-device').disabled = recording;
  $('#rec-lang').disabled = recording;
  $('#rec-live-on').disabled = recording || R.liveWhy != null;
  $('#rec-live').hidden = !recording || !LV.state;
  $('#rec-live-state').textContent = LV.state;
  const dot = $('#rec-dot');
  dot.classList.toggle('on', recording && !paused);
  dot.classList.toggle('paused', paused);
  $('#rec-state').textContent = !recording ? t('recReady') : paused ? t('recPaused') : t('recOn');
  $('#rec-time').textContent = clockOf(elapsed());
}

async function startRec() {
  if (!R.stream || R.mr) return;
  const mime = pickMime((m) => MediaRecorder.isTypeSupported(m));
  let mr;
  try {
    mr = new MediaRecorder(R.stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: BITS_PER_S });
  } catch (e) {
    showMsg(t('recFailed', e?.message || String(e)), true);
    return;
  }
  const now = Date.now();
  R.meta = { id: `rec-${now}`, startedAt: now, mime: mr.mimeType || mime || 'audio/webm', ms: 0 };
  R.seq = 0;
  R.saveError = null;
  R.ranMs = 0;
  R.runFrom = now;
  try { await store.putRec(R.meta); } catch (e) { showMsg(t('errStorage', e.message), true); return; }
  store.persist();
  mr.ondataavailable = (e) => {
    if (!e.data?.size) return;
    const meta = { ...R.meta, ms: elapsed() };
    R.meta = meta;
    const seq = ++R.seq;
    R.saving = R.saving.then(() => store.putRecPart(meta, seq, e.data)).catch((err) => {
      // a full disk: what is recorded stays in memory only; say so at once
      console.error(err);
      R.saveError = err;
      showMsg(t('recSaveFailed', err.message || String(err)), true);
    });
  };
  R.mr = mr;
  mr.start(PART_MS);
  keepAwake();
  if ($('#rec-live-on').checked && R.liveWhy == null) startLive($('#rec-lang').value);
  paint();
  renderLeft();
}

function togglePause() {
  if (!R.mr) return;
  if (R.mr.state === 'recording') {
    LV.node?.port.postMessage({ on: false });
    R.mr.pause();
    R.ranMs = elapsed();
    R.runFrom = 0;
  } else if (R.mr.state === 'paused') {
    LV.node?.port.postMessage({ on: true });
    R.mr.resume();
    R.runFrom = Date.now();
  }
  paint();
}

/** Stops the MediaRecorder and waits until its last part is stored; the recording's description, or null. */
async function stopRec() {
  const mr = R.mr;
  if (!mr) return null;
  const stopped = new Promise((resolve) => { mr.onstop = resolve; });
  if (mr.state !== 'inactive') mr.stop();
  await stopped;
  await R.saving;
  R.ranMs = elapsed();
  R.runFrom = 0;
  const live = stopLive();
  const meta = { ...R.meta, ms: R.ranMs, ...(live ? { live } : {}) };
  try { await store.putRec(meta); } catch { /* the parts carry the length too */ }
  R.mr = null;
  R.meta = null;
  try { await R.wake?.release(); } catch { /* gone already */ }
  R.wake = null;
  releaseStream();
  return meta;
}

async function finishRec() {
  $('#rec-done').disabled = true;
  try {
    const meta = await stopRec();
    $('#dlg-rec').close();
    if (meta) await transcribeKept(meta);
  } finally {
    $('#rec-done').disabled = false;
    R.ranMs = 0;
    paint();
  }
}

async function discardRec() {
  if (!(await R.deps.confirmBox(t('recDiscard'), t('recDiscardConfirm', clockOf(elapsed())), t('recDiscard')))) return;
  const meta = await stopRec();
  if (meta) { try { await store.deleteRec(meta.id); } catch (e) { console.error(e); } }
  R.ranMs = 0;
  $('#dlg-rec').close();
  renderLeft();
}

/** A stored recording as a file, sent the way of a picked one; deleted from "rec" once it is a transcript. */
async function transcribeKept(meta) {
  let blob;
  try { blob = await store.recBlob(meta); } catch (e) { showStart(t('errStorage', e.message)); return; }
  if (!blob.size) { await store.deleteRec(meta.id).catch(() => {}); renderLeft(); return; }
  const file = new File([blob], `${recTitle(new Date(meta.startedAt))}.${extOf(meta.mime)}`, { type: blob.type || meta.mime });
  // heard (partly) while recording: its language is known, Whisper goes on from there without asking again
  const ids = meta.live ? await R.deps.transcribeRecording(file, meta.live) : await R.deps.transcribeFiles([file]);
  if (ids?.length) { try { await store.deleteRec(meta.id); } catch (e) { console.error(e); } }
  renderLeft();
}

function showStart(text) {
  const n = $('#start-msg');
  n.textContent = text;
  n.hidden = !text;
  n.classList.add('warn');
}

/** Recordings kept but not transcribed yet (a closed tab, a cancelled question): offered on the start screen. */
export async function renderLeft() {
  const box = $('#rec-left');
  if (!box) return;
  let recs = [];
  try { recs = await store.listRecs(); } catch (e) { console.error(e); }
  recs = recs.filter((m) => m.id !== R.meta?.id); // the one being recorded is not "left"
  box.replaceChildren();
  box.hidden = recs.length === 0;
  for (const m of recs) {
    const row = el('p', 'msg rec-left-row');
    row.append(el('span', '', t('recLeft', new Date(m.startedAt).toLocaleString('sr-Latn'), clockOf(m.ms || 0))));
    const go = button('btn small primary', t('recLeftGo'));
    go.addEventListener('click', () => transcribeKept(m));
    const save = button('btn small', t('recLeftSave'));
    save.addEventListener('click', async () => {
      try {
        const blob = await store.recBlob(m);
        R.deps.downloadBlob(blob, `${recTitle(new Date(m.startedAt)).replace(/[\\/:*?"<>|]/g, '.')}.${extOf(m.mime)}`);
      } catch (e) { showStart(t('errStorage', e.message)); }
    });
    const drop = button('btn small ghost', t('recDiscard'));
    drop.addEventListener('click', async () => {
      if (!(await R.deps.confirmBox(t('recDiscard'), t('recDiscardConfirm', clockOf(m.ms || 0)), t('recDiscard')))) return;
      try { await store.deleteRec(m.id); } catch (e) { console.error(e); }
      renderLeft();
    });
    row.append(' ', go, ' ', save, ' ', drop);
    box.append(row);
  }
}

// ------------------------------------------------------------------ Whisper while recording

/** Whether Whisper can hear this recording as it is made, and the line under the switch when not. */
async function checkLive() {
  let why = null;
  try { why = await R.deps.liveWhy(); } catch (e) { why = 'recLiveNo'; console.warn(e); }
  R.liveWhy = why;
  paintLiveChoice();
  paint();
}

function paintLiveChoice() {
  const note = $('#rec-live-note');
  const why = R.liveWhy;
  note.textContent = why ? t(why) : $('#rec-live-on').checked ? t('recLiveOnNote') : t('recLiveOffNote');
  $('#rec-lang-field').hidden = !!why || !$('#rec-live-on').checked; // without live, "Završi" asks as for a file
}

async function startLive(lang) {
  const token = ++LV.token;
  Object.assign(LV, { on: true, started: true, lang, blocks: [], len: 0, done: 0, pieces: [], busy: false, yielded: false, state: t('recLiveLoading') });
  try {
    LV.ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    await LV.ctx.audioWorklet.addModule(new URL('./rec-tap.js', import.meta.url));
    LV.node = new AudioWorkletNode(LV.ctx, 'rec-tap');
    LV.ctx.createMediaStreamSource(R.stream).connect(LV.node);
    LV.node.port.onmessage = (e) => { if (token !== LV.token) return; LV.blocks.push(e.data); LV.len += e.data.length; next(); };
    LV.busy = true; // the model loads before the first window
    await R.deps.transcriber();
    if (token !== LV.token) return;
    LV.busy = false;
    LV.state = t('recLiveWaiting');
    paint();
    next();
  } catch (e) {
    if (token !== LV.token) return;
    console.error(e);
    liveOff(t('recLiveFailed', e?.message || String(e)));
  }
}

/** The audio not heard yet as one buffer (a little over one window: at most a minute or two when Whisper lags). */
function pending() {
  if (LV.blocks.length === 1) return LV.blocks[0];
  const out = new Float32Array(LV.len);
  let at = 0;
  for (const b of LV.blocks) { out.set(b, at); at += b.length; }
  LV.blocks = [out];
  return out;
}

/** Hears the next full window when Whisper is free. */
async function next() {
  if (!LV.on || LV.busy || LV.yielded) return;
  const buffer = pending();
  const w = readyWindow(buffer);
  if (!w) return;
  const token = LV.token;
  LV.busy = true;
  const t0 = performance.now();
  try {
    let placed = [];
    if (!isSilent(buffer, w[0], w[1])) {
      const tr = await R.deps.transcriber();
      let timer;
      const job = tr.run(buffer.subarray(w[0], w[1]), LV.lang);
      LV.inflight = job; // the queue waits for it before using Whisper (liveYield), also after "Završi"
      const chunks = await Promise.race([
        job,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), LIVE_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(timer));
      placed = shiftPieces(placePieces(chunks, buffer, w), LV.done);
      console.info('[rec-live] window', { from_s: +(LV.done / SAMPLE_RATE).toFixed(1), len_s: +((w[1] - w[0]) / SAMPLE_RATE).toFixed(1),
        run_s: +((performance.now() - t0) / 1000).toFixed(1), heard: chunks.length, kept: placed.length });
    } else {
      console.info('[rec-live] silent window', { from_s: +(LV.done / SAMPLE_RATE).toFixed(1) });
    }
    if (token !== LV.token) return; // the recording ended meanwhile: what it handed over stands
    LV.pieces.push(...placed);
    LV.done += w[1];
    // what is left of this buffer, then every block that came while Whisper worked (pending() made the buffer the
    // first block; the first version kept only the leftover and lost ~16 s per window, 1 Dec 2026)
    const rest = buffer.subarray(w[1]).slice();
    LV.blocks = [rest, ...LV.blocks.slice(1)];
    LV.len = LV.blocks.reduce((n, b) => n + b.length, 0);
    showLines(placed);
    LV.state = t('recLiveAt', clockOf((LV.done / SAMPLE_RATE) * 1000), clockOf(elapsed()));
    LV.at = true; // the meter's tick keeps "od …" current
    paint();
    saveLive();
    // Chrome draws every tab through the graphics process Whisper keeps busy: a pause after each window lets the page
    // (the timer, the meter, the buttons) catch up (as app.js runAsr does, 26 Nov 2026)
    if (R.deps.gentle()) await new Promise((r) => setTimeout(r, Math.min(8000, Math.max(500, 0.3 * (performance.now() - t0)))));
  } catch (e) {
    if (token !== LV.token) return;
    console.error(e);
    if (e?.message === 'timeout') R.deps.resetTranscriber(); // a hung worker is let go; the queue makes a new one
    liveOff(t(e?.message === 'timeout' ? 'recLiveHung' : 'recLiveFailed', e?.message || String(e)));
    return;
  } finally {
    if (token === LV.token) LV.busy = false;
  }
  next();
}

/** The last few lines heard, shown under the timer. */
function showLines(placed) {
  if (!placed.length) return;
  const box = $('#rec-live-lines');
  for (const p of placed) box.append(el('p', '', R.deps.display(p.text, LV.lang)));
  while (box.children.length > 4) box.firstChild.remove();
}

/** What was heard goes with the stored recording, so a closed tab keeps it too. */
function saveLive() {
  if (!R.meta) return;
  R.meta = { ...R.meta, live: { lang: LV.lang, done: LV.done, pieces: LV.pieces } };
  const meta = R.meta;
  R.saving = R.saving.then(() => store.putRec(meta)).catch((e) => console.error(e));
}

/** Whisper is given up for this recording (it goes on; the rest is transcribed after "Završi"). */
function liveOff(why) {
  LV.on = false;
  LV.at = false;
  LV.state = why;
  stopTap();
  paint();
}

function stopTap() {
  try { LV.node?.disconnect(); } catch { /* gone */ }
  LV.ctx?.close().catch(() => {});
  LV.ctx = null;
  LV.node = null;
  LV.blocks = [];
  LV.len = 0;
}

/** Ends Whisper for the recording that stops: {lang, done, pieces} to hand over, or null when it was not on. */
function stopLive() {
  // started for this recording: what it heard (maybe nothing yet) and its language go to the transcript, also after
  // a hang (Whisper goes on from where it was)
  const out = LV.started ? { lang: LV.lang, done: LV.done, pieces: LV.pieces } : null;
  LV.started = false;
  LV.at = false;
  LV.token++; // a window still with Whisper counts for nothing now; the queue hears that stretch again
  LV.on = false;
  LV.busy = false;
  LV.state = '';
  stopTap();
  return out;
}

/**
 * A transcription from the queue is about to use the graphics card: Whisper while recording takes no more windows
 * and the one it is on is waited for (app.js runAsr calls this first). The recording goes on.
 */
export async function liveYield() {
  if (LV.on) {
    LV.yielded = true;
    LV.at = false;
    LV.state = t('recLiveYielded');
    paint();
  }
  // a window still with Whisper (also one left after "Završi") is waited for: two runs at once on one worker are not
  // safe; one that hangs is given up after the same limit, and its worker with it
  const job = LV.inflight;
  if (!job) return;
  let timer;
  const hung = await Promise.race([
    job.then(() => false, () => false),
    new Promise((r) => { timer = setTimeout(() => r(true), LIVE_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
  if (LV.inflight === job) LV.inflight = null;
  if (hung) R.deps.resetTranscriber();
}
