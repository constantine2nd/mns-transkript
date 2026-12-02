// Transkript: the editor UI (branded per brands/<id>, see tools/build.mjs). Logic without the DOM lives in the other modules (and their tests).

import { t } from './i18n.js';
import { toDocx, docxLang, DOCX_TYPE } from './docx.js';
import * as spk from './speakers.js';
import { mergeTranscripts } from './merge.js';
import { lineCopy } from './speakers.js';
import { parseBundle, buildBundle, fingerprint, effective, loadFingerprints, importDecision, BadBundle, audioEntry } from './bundle.js';
import { toLatin, toCyrillic, clock, toTxt, toSrt, toVtt, baseName, splitSegment, joinSegments, displayPosToStored, tagCovers, changedFrom } from './text.js';
import * as ai from './ai.js';
import * as store from './store.js';
import * as hist from './history.js';
import * as asr from './asr.js';
import * as gemini from './gemini.js';
import * as usage from './usage.js';
import { setupRecorder, recBusy, liveYield } from './rec.js';
import { shareFile, isMp3File } from './share.js';
import { nextReset } from './tts.js';
import { LiveSession, tidyHeard, isQuota } from './gemini-live.js';
import { planPieces, wavBytes, toBase64, transcribePiece, parseWords, cutAt, joinPieces, wordsToLines, tidySpeakers, BATCH_MODEL, OVERLAP_S } from './gembatch.js';
import { lineOf, sameLine, findLine, suggestionsOf, pruned, withSuggestion, withoutSuggestion, clipBounds } from './gemqueue.js';
import { SAMPLE_RATE, windows, isSilent, hasSpeech, placePieces, mergeSentences, newTranscriptId } from './speech.js';
import { DOWNLOAD_MB, ENGINE } from './asr-model.js';
import { setupArticles, renderArticles, readingBusy, leaveArticle, flushArticlePreview, stopListPlay,
  newArticleFromFile } from './article-view.js';

// The page and its scripts must be one version. The offline worker takes each file from the network and falls back
// to its cache per file, so a load during a network hiccup can pair an old cached index.html with new scripts
// (27 Nov 2026, a user's screen after a transcription: the 2.0 page under 2.4.1 scripts, raw "dropTitle" labels,
// an empty list). The build stamps index.html with its version; a page stamped otherwise, or not at all, is loaded
// again, once per tab. The unbuilt template still has the placeholder and is left alone.
{
  const stamp = document.documentElement.dataset.v;
  const stale = !(stamp ?? '').startsWith('{{') && stamp !== self.APP_VERSION;
  const key = `reloaded-for-${self.APP_VERSION}`;
  let again = false;
  try { again = stale && !sessionStorage.getItem(key); if (again) sessionStorage.setItem(key, '1'); } catch { /* no storage: no reload */ }
  if (again) {
    setTimeout(() => location.reload(), 1500); // a moment for the network to be back
    throw new Error(`page ${stamp ?? 'without a version'} under scripts ${self.APP_VERSION}: reloading`);
  }
}

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const MAX_AI_ANSWER_BYTES = 4 * 1024 * 1024;
const SAVE_DELAY_MS = 600;
/** A version is saved by itself after this long without typing (and on Nazad, leaving or refreshing the page). */
const VERSION_IDLE_MS = 60_000;
const PREFS_KEY = `${self.BRAND?.storage ?? 'transkript'}-prefs`; // also read by theme.js

// ------------------------------------------------------------------ state

/** The open transcript. */
const S = {
  doc: null,          // store record (see store.js)
  segs: [],           // working copy of the effective segments
  hasEdited: false,   // editedSegments is non-null
  audioUrl: null,
  current: -1,        // index of the line playing
  focused: -1,        // index of the last focused line
  saveTimer: 0,
  pendingEdit: false, // typed/split/joined since the last 'edit' version was recorded
  review: null,       // {sent, changes, missing, continueFrom, checked:Set}
};

const prefs = loadPrefs();
function loadPrefs() {
  const d = { latin: true, autoscroll: true, speed: 1, theme: 'system', asrLang: 'sr' };
  try { return { ...d, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') }; } catch { return d; }
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* private mode */ }
}

// Both directions: a transcript mixes scripts (Whisper writes Cyrillic, Parakeet drafts and edits are Latin).
// Only Serbian text: an English transcript (web editor, 1.9) is shown as stored, Cyrillic would garble it.
const docLang = () => S.doc?.transcript?.language || 'sr';
const scriptApplies = (lang = docLang()) => lang !== 'en';
const display = (text, lang = docLang()) => (!scriptApplies(lang) ? text : prefs.latin ? toLatin(text) : toCyrillic(text));
const displayedSegs = () => S.segs.map((s) => ({ ...s, text: display(s.text) }));

// ------------------------------------------------------------------ i18n in markup

function applyI18n() {
  document.title = t('appName');
  $('#app-version').textContent = t('version', self.APP_VERSION ?? '?');
  for (const e of document.querySelectorAll('[data-i18n]')) e.textContent = t(e.dataset.i18n);
  for (const e of document.querySelectorAll('[data-i18n-title]')) e.title = t(e.dataset.i18nTitle);
  for (const e of document.querySelectorAll('[data-i18n-aria]')) e.setAttribute('aria-label', t(e.dataset.i18nAria));
  for (const e of document.querySelectorAll('[data-i18n-placeholder]')) e.placeholder = t(e.dataset.i18nPlaceholder);
}

function showMsg(node, text, warn = false) {
  node.textContent = text;
  node.hidden = !text;
  node.classList.toggle('warn', warn);
}

let edMsgTimer = 0;
function flash(text, warn = false) {
  const n = $('#ed-msg');
  showMsg(n, text, warn);
  clearTimeout(edMsgTimer);
  if (!warn) edMsgTimer = setTimeout(() => showMsg(n, ''), 6000);
}

// ------------------------------------------------------------------ dialogs

function closeOnBackdrop(d) {
  // The dialog is also the target of a click on its own padding or between its blocks: only one that lands outside
  // its box is a click on the backdrop. (A stray click beside the buttons closed it and aborted a Gemini request.)
  d.addEventListener('click', (e) => {
    if (e.target !== d) return;
    const r = d.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
  });
  for (const b of d.querySelectorAll('[data-close]')) b.addEventListener('click', () => d.close());
}

/**
 * Shows a choice dialog; resolves with the chosen value, or null when dismissed. A question already open is answered
 * first (review of ad7cb53, 1 Dec 2026: a queued Gemini run's limit question took over an open delete question, which
 * then resolved as cancelled and the user's click answered the wrong one).
 */
async function choose(title, text, buttons, extra = null) {
  const d = $('#dlg-confirm');
  while (d.open) await new Promise((r) => d.addEventListener('close', r, { once: true }));
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  $('#confirm-extra').replaceChildren(...(extra ? [extra] : []));
  const actions = $('#confirm-actions');
  actions.replaceChildren();
  return new Promise((resolve) => {
    let value = null;
    for (const b of buttons) {
      const btn = el('button', `btn ${b.cls || ''}`, b.label);
      btn.type = 'button';
      btn.addEventListener('click', () => { value = b.value; d.close(); });
      actions.append(btn);
    }
    d.addEventListener('close', () => resolve(value), { once: true });
    d.showModal();
  });
}

/**
 * Before a Gemini job: when [add] ({requests, audioSec}) takes today's use past a daily limit the user set in
 * Podešavanja, asks whether to go on (1 Dec 2026, the user's choice: a limit only warns). Going on silences the
 * warning until Google's next day. True to go on.
 */
async function gemLimitOk(add) {
  const over = usage.overLimit(add);
  if (!over) return true;
  const l = over.limits;
  const limit = [l.requests != null ? t('useLimitReq', l.requests) : '', l.minutes != null ? t('useLimitMin', l.minutes) : '']
    .filter(Boolean).join(t('useAnd'));
  const go = await choose(t('useOverTitle'), t('useOverText', over.used.requests, usage.audioText(over.used.audioSec), limit,
    over.add.requests, usage.audioText(over.add.audioSec)), [
    { label: t('cancel'), value: false, cls: 'ghost' },
    { label: t('useGoOn'), value: true, cls: 'primary' },
  ]);
  if (go === true) usage.warned();
  return go === true;
}

const confirmBox = (title, text, okLabel) => choose(title, text, [
  { label: t('cancel'), value: false, cls: 'ghost' },
  { label: okLabel || t('ok'), value: true, cls: 'primary' },
]).then((v) => v === true);

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const downloadText = (text, name, type = 'text/plain') => downloadBlob(new Blob([text], { type: `${type};charset=utf-8` }), name);

// ------------------------------------------------------------------ start screen

/**
 * The start screen's tab (1 Dec 2026, the user's wish: "Transkribuj snimak" and "Čitanje članka naglas" as tabs, not
 * mixed on one page): 'asr' or 'art', remembered in the preferences.
 */
function showTab(name, focus = false) {
  const tab = name === 'art' ? 'art' : 'asr';
  for (const b of document.querySelectorAll('.start-tab')) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
    $(`#panel-${b.dataset.tab}`).hidden = !on;
    if (on && focus) b.focus();
  }
  if (prefs.startTab !== tab) { prefs.startTab = tab; savePrefs(); }
  const hash = tab === 'art' ? '#clanci' : '#transkripti';
  if (location.hash !== hash) history.replaceState(history.state, '', hash);
}

function wireTabs() {
  const tabs = [...document.querySelectorAll('.start-tab')];
  for (const b of tabs) {
    b.addEventListener('click', () => showTab(b.dataset.tab));
    b.addEventListener('keydown', (e) => {
      const k = tabs.indexOf(b);
      const to = e.key === 'ArrowRight' ? tabs[(k + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(k - 1 + tabs.length) % tabs.length]
        : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : null;
      if (!to) return;
      e.preventDefault();
      showTab(to.dataset.tab, true);
    });
  }
  // the tab is in the address too (#clanci, #transkripti), so a link or a bookmark opens it; the preference otherwise
  const fromHash = () => ({ '#clanci': 'art', '#transkripti': 'asr' })[location.hash];
  window.addEventListener('hashchange', () => { if (fromHash()) showTab(fromHash()); });
  showTab(fromHash() ?? prefs.startTab);
  $('#privacy-more').addEventListener('click', () => $('#dlg-privacy').showModal());
}

async function showStart() {
  if (!(await leaveArticle())) return;
  await flushSave();
  await autoVersion();
  stopAudio();
  S.doc = null;
  $('#editor').hidden = true;
  $('#article').hidden = true;
  $('#start').hidden = false;
  await renderSaved();
  renderArticles();
}

async function renderSaved() {
  let docs = [];
  try { docs = await store.listDocs(); } catch (e) { showMsg($('#start-msg'), t('errStorage', e.message), true); }
  docs.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  const list = $('#saved-list');
  list.replaceChildren();
  $('#saved-empty').hidden = docs.length > 0;
  $('#merge-open').hidden = docs.filter((d) => !d.asr && d.transcript).length < 2;
  for (const d of docs) {
    const li = el('li', 'saved-item');
    const info = el('div', 'saved-info');
    const running = ASR.current === d.id;
    const queued = ASR.queue.includes(d.id);
    // 1 Dec 2026: as in the articles' list, a finished transcript opens from its title (no yellow "Otvori" per row);
    // an unfinished one keeps its button, which says what it does (Nastavi, Prikaži, Izbaci iz reda)
    const finished = !d.asr && !running && !queued;
    if (finished) {
      const title = el('button', 'row-open', d.title || d.id);
      title.type = 'button';
      title.title = t('artOpenTitle', d.title || d.id);
      title.addEventListener('click', () => openDoc(d.id));
      info.append(title);
    } else info.append(el('strong', '', d.title || d.id));
    const meta = el('span', 'muted');
    const parts = [];
    if (d.createdAt) parts.push(new Date(d.createdAt).toLocaleString('sr-Latn'));
    if (d.durationMs) parts.push(clock(d.durationMs));
    if (!d.hasAudio) parts.push(t('noAudio'));
    meta.textContent = parts.join(' · ');
    info.append(meta);
    info.append(d.asr ? langPick(d) : langBadge(d.transcript?.language || d.asr?.lang));
    if (d.currentFp && d.currentFp !== d.loadedFp && !d.asr) info.append(el('span', 'badge plain', t('edited')));
    li.dataset.id = d.id;
    if (running) info.append(el('span', 'badge asr-live', t('asrRunningPct', asrPercent(d))));
    else if (queued) info.append(el('span', 'badge', t('asrQueuedBadge', ASR.queue.indexOf(d.id) + 1)));
    else if (d.asr) info.append(el('span', 'badge unsure', t('asrUnfinished', asrPercent(d))));
    const open = el('button', 'btn primary small', running ? t('asrShow') : queued ? t('asrUnqueue') : d.asr ? t('asrResume') : t('open'));
    open.type = 'button';
    if (queued) open.className = 'btn small';
    open.addEventListener('click', () => {
      if (running) $('#dlg-asr').showModal();
      else if (queued) dequeue(d.id);
      else if (d.asr) enqueue([d.id]);
      else openDoc(d.id);
    });
    const del = el('button', 'btn ghost small', t('delete'));
    del.type = 'button';
    del.hidden = running; // stop it first: its run still writes to it
    del.addEventListener('click', async () => {
      if (await confirmBox(t('delete'), t('deleteConfirm', d.title || d.id), t('delete'))) {
        // its run may have started while the question was open: the list now shows it running, without "Obriši"
        if (ASR.current === d.id) { renderSaved(); return; }
        dequeue(d.id);
        await store.deleteDoc(d.id);
        renderSaved();
      }
    });
    const ren = el('button', 'btn ghost small', t('rename'));
    ren.type = 'button';
    ren.setAttribute('aria-label', t('renameOf', d.title || d.id));
    ren.addEventListener('click', () => renameDoc(d.id));
    const actions = finished ? [] : [open];
    if (!d.asr) {
      // The same export as in the editor, without opening it; an unfinished transcription has nothing to send yet.
      const exp = el('button', 'btn small', t('saveForPhone'));
      exp.type = 'button';
      exp.title = t('saveForPhoneHint');
      exp.setAttribute('aria-label', t('exportOf', d.title || d.id));
      exp.addEventListener('click', async () => {
        const msg = await exportDoc(d, d.transcript.editedSegments ?? null);
        if (msg) showMsg($('#start-msg'), msg);
      });
      actions.push(exp);
      const share = el('button', 'btn ghost small', t('share'));
      share.type = 'button';
      share.setAttribute('aria-label', t('shareOf', d.title || d.id));
      share.addEventListener('click', () => shareDoc(d, share));
      actions.push(share);
    }
    li.append(info, ...actions, ren, del);
    list.append(li);
  }
}

/**
 * "Spoji transkripte": several finished transcripts as one conversation (merge.js). The parts go in the order of
 * the dialog's list: by recording time to begin with, changed with the arrows of each row. The new transcript
 * opens when made.
 */
async function openMerge() {
  const docs = (await store.listDocs()).filter((d) => !d.asr && d.transcript);
  docs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.title).localeCompare(String(b.title), undefined, { numeric: true }));
  const d = $('#dlg-merge');
  const list = $('#merge-list');
  const name = $('#merge-name');
  const go = $('#merge-go');
  let typed = false;
  const rowDoc = new Map();
  const picked = () => [...list.children].filter((li) => li.querySelector('input').checked).map((li) => rowDoc.get(li));
  const arrows = () => {
    [...list.children].forEach((li, k) => {
      li.querySelector('.up').disabled = k === 0;
      li.querySelector('.down').disabled = k === list.children.length - 1;
    });
  };
  const move = (li, down, btn) => {
    if (down) li.nextElementSibling?.after(li); else li.previousElementSibling?.before(li);
    arrows();
    refresh();
    (btn.disabled ? li.querySelector(down ? '.up' : '.down') : btn).focus();
  };
  const refresh = () => {
    const sel = picked();
    go.disabled = sel.length < 2;
    if (!typed) name.value = sel.length ? (sel.length > 1 ? t('mergeJoinedName', sel[0].title || sel[0].id, sel.length - 1) : sel[0].title || sel[0].id) : '';
  };
  list.replaceChildren(...docs.map((doc) => {
    const li = el('li');
    const label = el('label');
    const box = el('input');
    box.type = 'checkbox';
    box.addEventListener('change', refresh);
    const parts = [];
    if (doc.createdAt) parts.push(new Date(doc.createdAt).toLocaleString('sr-Latn'));
    if (doc.durationMs) parts.push(clock(doc.durationMs));
    parts.push(langName(doc.transcript.language));
    label.append(box, el('span', '', doc.title || doc.id), el('span', 'muted', parts.join(' · ')));
    const arrow = (cls, text, key, down) => {
      const b = el('button', `btn ghost small ${cls}`, text);
      b.type = 'button';
      b.title = t(key, doc.title || doc.id);
      b.setAttribute('aria-label', b.title);
      b.addEventListener('click', () => move(li, down, b));
      return b;
    };
    li.append(label, arrow('up', '↑', 'mergeUp', false), arrow('down', '↓', 'mergeDown', true));
    rowDoc.set(li, doc);
    return li;
  }));
  arrows();
  name.oninput = () => { typed = name.value.trim() !== ''; };
  refresh();
  go.onclick = async () => {
    const sel = picked();
    if (sel.length < 2) return;
    const now = new Date();
    let id = newTranscriptId(now);
    while (await store.getDoc(id)) id = newTranscriptId(now);
    const title = name.value.trim() || t('mergeJoinedName', sel[0].title || sel[0].id, sel.length - 1);
    const transcript = mergeTranscripts(sel.map((x) => ({ transcript: x.transcript, durationMs: x.durationMs })), { id, title, now: now.getTime() });
    const fp = await fingerprint(transcript.segments);
    try {
      await store.putDoc({
        id, title, createdAt: transcript.createdAt, durationMs: transcript.durationMs, transcript,
        loadedFp: fp, baseFp: fp, baseSegs: null, currentFp: fp, hasAudio: false, savedAt: Date.now(),
      });
    } catch (e) {
      d.close();
      showMsg($('#start-msg'), t('errStorage', e.message || String(e)), true);
      return;
    }
    d.close();
    await openDoc(id);
    flash(t('mergeDone', sel.length));
  };
  d.showModal();
}

/**
 * Gives a saved transcript a new name: shown here and in the editor, and used for the exported files' names. The id
 * stays, so exports and imports still match it up with the other side's copy.
 */
async function renameDoc(id) {
  let doc = await store.getDoc(id);
  if (!doc) return;
  const d = $('#dlg-rename');
  const input = $('#rename-input');
  input.value = doc.title || '';
  const name = await new Promise((resolve) => {
    let value = null;
    const save = () => { value = input.value.trim(); d.close(); };
    $('#rename-save').onclick = save;
    input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } };
    d.addEventListener('close', () => resolve(value), { once: true });
    d.showModal();
    input.select();
  });
  if (!name) return;
  // The record read before the dialog is old by now: a transcription rewrites it after every window, and writing the
  // old one back undid the rename or a finished run. A running one is renamed in the run's own copy (it saves that
  // one); any other is read again.
  const setTitle = (x) => { x.title = name; if (x.transcript) x.transcript.title = name; };
  const live = () => (ASR.doc?.id === id ? ASR.doc : null);
  doc = live() ?? await store.getDoc(id);
  if (!doc) return;
  if (name !== doc.title) {
    setTitle(doc);
    await store.putDoc(doc);
  }
  // a run that read the record just before that save has the old name
  const run = live();
  if (run) {
    if (run !== doc) setTitle(run);
    $('#asr-file-name').textContent = `${run.title} · ${langName(run.asr?.lang)}${run.asr?.engine === 'gemini' ? ` · ${t('asrEngineGemini')}` : ''}`;
  }
  renderSaved();
}

/** "Srpski" for sr; a transcript without a language is from the phone or from before 1.9, so Serbian. */
function langName(code) {
  const c = code || 'sr';
  return c === 'sr' ? t('langSr') : c === 'en' ? t('langEn') : c;
}

/**
 * The language of a recording that is not transcribed to the end yet (waiting, running or stopped) can still be
 * changed (the user's wish, 27 Nov 2026: "sometimes we change the mind on the go"). What was already recognised
 * is in the old language, so it is thrown away, after a question, and the transcription starts again. A finished
 * transcript keeps its language. Returns whether the language is now [lang].
 */
async function changeAsrLang(id, lang) {
  const live = () => (ASR.doc?.id === id ? ASR.doc : null);
  const doc = live() ?? await store.getDoc(id);
  if (!doc?.asr) return false;
  if (ASR.current === id && ASR.relang) {
    // A change is already waiting for the window to end. The same again: nothing to do. Back to the language it
    // runs in: the change is called off, and nothing is dropped (the record still says the old language, so
    // without this the first choice was applied although the selector showed the second).
    if (ASR.relang !== lang && (doc.asr.lang || 'sr') === lang) ASR.relang = null;
    else ASR.relang = lang;
    return true;
  }
  if ((doc.asr.lang || 'sr') === lang) return true;
  if ((doc.asr.done || 0) > 0
    && !(await confirmBox(t('asrRelangTitle'), t('asrRelangText', asrPercent(doc), langName(lang)), t('asrRelangBtn')))) return false;
  // a running one applies it itself, between two windows: the run owns the record while it runs
  const toRun = () => {
    if (ASR.current !== id) return false;
    ASR.relang = lang;
    if (ASR.doc) { setAsrPhase(t('asrRelanging'), null); $('#asr-detail').textContent = ''; }
    return true;
  };
  if (toRun()) return true;
  const fresh = await store.getDoc(id);
  if (!fresh?.asr) return false;
  fresh.asr.lang = lang;
  fresh.asr.pieces = [];
  fresh.asr.done = 0;
  if (fresh.asr.engine === 'gemini') fresh.asr.gem = []; // heard in the old language
  fresh.transcript.language = lang;
  await store.putDoc(fresh);
  toRun(); // its run started during that save, with the old language
  return true;
}

/** The language of an unfinished recording on its card: a small list, since it can still be changed. */
function langPick(d) {
  const sel = el('select', 'lang-pick');
  const now = d.asr.lang || 'sr';
  for (const c of ['sr', 'en']) {
    const o = el('option', '', c.toUpperCase());
    o.value = c;
    sel.append(o);
  }
  sel.value = now;
  sel.title = t('asrLang');
  sel.setAttribute('aria-label', t('asrLangOf', d.title || d.id));
  sel.addEventListener('change', async () => {
    if (!(await changeAsrLang(d.id, sel.value))) sel.value = now;
    else if (ASR.current !== d.id) renderSaved();
  });
  return sel;
}

/** "SR" / "EN" on a saved transcript: its language, fixed once it is transcribed to the end (a new one needs a new transcription). */
function langBadge(code) {
  const c = code || 'sr';
  const b = el('span', 'badge lang');
  b.title = t('langTag', langName(c));
  b.append(el('span', '', c.toUpperCase()));
  b.firstChild.setAttribute('aria-hidden', 'true');
  b.append(el('span', 'sr-only', b.title));
  return b;
}

async function importFile(file) {
  if (isAudio(file)) { await transcribeFiles([file]); return; }
  const msg = $('#start-msg');
  showMsg(msg, t('loading'));
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { envelope, transcript, audio, audioType } = await parseBundle(bytes);
    if (!transcript.id) transcript.id = envelope.transcriptId;
    const id = String(transcript.id);
    const { loadedFp, baseFp, baseSegs } = await loadFingerprints(envelope, transcript);
    const local = await store.getDoc(id);
    const decision = importDecision(local, local?.currentFp ?? local?.loadedFp, loadedFp);
    if (decision === 'ask') {
      const pick = await choose(t('conflictTitle'), t('conflictText', local.title || id), [
        { label: t('cancel'), value: null, cls: 'ghost' },
        { label: t('takePhone'), value: 'phone' },
        { label: t('keepMine'), value: 'mine', cls: 'primary' },
      ]);
      if (pick === null) { showMsg(msg, ''); return; }
      if (pick === 'mine') { showMsg(msg, ''); await openDoc(id); return; }
    }
    // Taking the incoming text over a local copy: keep the versions made here too (history rule 3).
    // First the local text itself, when it is not a version yet (typed and saved, then the tab closed before a
    // version was made): rule 2, or taking the phone's text would leave it in no version at all.
    if (local?.transcript && !local.asr) {
      local.transcript.history = hist.record(local.transcript, { source: 'edit', device: 'web', segments: local.transcript.editedSegments ?? null, now: Date.now() - 1 });
    }
    if (local) transcript.history = hist.merge(local.transcript?.history, transcript.history);
    // The fingerprint covers only times and text: without this, taking a copy with the same text dropped our speakers.
    if (local) spk.mergeIncoming(local.transcript, transcript);
    // The text taken is the phone's: when the history does not end with it (a merged laptop version, or phone edits
    // made before versions existed), record it as a "Sa telefona" version, so it is not later saved as a laptop edit.
    transcript.history = hist.record(transcript, { source: 'phone', device: 'web', segments: transcript.editedSegments ?? null, now: Date.now() });
    const doc = {
      id,
      title: String(transcript.title || envelope.title || id),
      createdAt: Number(transcript.createdAt) || envelope.exportedAt || Date.now(),
      durationMs: Number(transcript.durationMs) || 0,
      transcript,
      loadedFp,
      baseFp,
      baseSegs,
      currentFp: loadedFp,
      hasAudio: !!audio || !!local?.hasAudio,
      savedAt: Date.now(),
    };
    const blob = audio ? new Blob([audio], { type: audioType }) : null;
    await store.putDocWithAudio(doc, blob);
    store.persist();
    showMsg(msg, '');
    await openDoc(id);
  } catch (e) {
    console.error(e);
    const text = e instanceof BadBundle ? t(e.code, e.detail) : t('errRead', e.message || String(e));
    showMsg(msg, text, true);
  }
}

// ------------------------------------------------------------------ transcribing in the browser

/** In-browser transcription: ok once support() passed; one run at a time. */
// In-browser transcription runs one recording at a time, in the background: more can wait in [queue], and the
// editor stays usable meanwhile. [current] is the id being transcribed; [show] opens the progress dialog for the
// next run (a run the user just started from the start screen); [status] is its latest progress line.
const ASR = { ok: false, why: '', running: false, stop: false, loading: false, transcriber: null, relang: null,
  queue: [], current: null, show: false, status: { text: '', fraction: null } };

const AUDIO_EXT = /\.(m4a|mp3|wav|ogg|oga|opus|aac|flac|amr|3gp|webm|mp4)$/i;
const isAudio = (f) => (f.type || '').startsWith('audio/') || AUDIO_EXT.test(f.name || '');
const mb = (bytes) => `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
const asrPercent = (d) => {
  const total = (d.durationMs || 0) * (SAMPLE_RATE / 1000);
  return total ? Math.min(99, Math.floor((100 * (d.asr.done || 0)) / total)) : 0;
};

/** Shows the card: the button when this browser can transcribe, else why not. */
async function setupAsr() {
  // ?nowebgpu: the page as a browser without WebGPU sees it (Firefox on Linux, older Safari), to check that case here
  const s = new URLSearchParams(location.search).has('nowebgpu') ? { ok: false, reason: 'asrNoWebgpu' } : await asr.support();
  ASR.ok = s.ok;
  ASR.why = s.ok ? '' : t(s.reason);
  $('#asr-card').hidden = false;
  $('#set-model').hidden = !s.ok;
  syncGentle();
  $('#asr-lang').value = ['sr', 'en'].includes(prefs.asrLang) ? prefs.asrLang : 'sr';
  syncEngine();
  await updateModelLine();
}

/** Which recognisers can run here: Whisper with WebGPU, Gemini with a saved key. */
const engines = () => ({ whisper: ASR.ok, gemini: !!gemini.loadSettings() });

/** The engine a new recording gets: the remembered choice while it can run, else the one that can. */
function engineNow() {
  const can = engines();
  const want = prefs.asrEngine === 'gemini' ? 'gemini' : 'whisper';
  if (can[want]) return want;
  return can.whisper ? 'whisper' : can.gemini ? 'gemini' : null;
}

/**
 * The card as the engines allow: the choice between them (each greyed out where it cannot run), the hint that says
 * where the recording goes, and the drop area while either can run. Called again when the key is saved or removed.
 */
function syncEngine() {
  const can = engines();
  const now = engineNow();
  const any = can.whisper || can.gemini;
  $('#drop').hidden = !any;
  $('#asr-lang-field').hidden = !any;
  $('#asr-engine-field').hidden = !any;
  for (const r of document.querySelectorAll('input[name="asr-engine"]')) {
    r.disabled = !can[r.value];
    r.checked = r.value === now;
  }
  $('#asr-hint').textContent = t(now === 'gemini' ? 'asrHintGemini' : 'asrHint');
  const note = !can.gemini ? t('asrEngineNoKey') : !can.whisper ? t('asrEngineNoWebgpu') : '';
  $('#asr-engine-note').textContent = note;
  $('#asr-engine-note').hidden = !note || !any;
  $('#asr-gentle-field').hidden = now !== 'whisper';
  // Neither can run: why Whisper cannot, and that a Gemini key makes it work in this browser too (29 Nov 2026:
  // Firefox showed only "use Chrome or Edge").
  $('#asr-why').hidden = any;
  $('#asr-why').textContent = `${ASR.why} ${t('asrOrGemini')}`;
}

/** The pause mode's two switches (start screen, progress dialog) show the one setting; on unless turned off. */
function syncGentle() {
  for (const box of [$('#asr-gentle'), $('#asr-gentle-dlg')]) box.checked = prefs.asrGentle !== false;
}

async function updateModelLine() {
  const m = await asr.modelState();
  const text = !ASR.ok ? '' : m.downloaded ? t('asrModelReady', mb(m.bytes)) : t('asrModelMissing', DOWNLOAD_MB);
  $('#asr-model').textContent = text;
  $('#set-model-text').textContent = text;
  $('#asr-delete-model').hidden = !(m.bytes > 0) || ASR.running;
  return m;
}

async function deleteModel() {
  const m = await asr.modelState();
  if (!(await confirmBox(t('asrDeleteModelTitle'), t('asrDeleteModelText', mb(m.bytes)), t('delete')))) return;
  ASR.transcriber?.terminate();
  ASR.transcriber = null;
  await asr.deleteModel();
  await updateModelLine();
  $('#set-model-text').textContent = `${t('asrModelDeleted')}. ${$('#set-model-text').textContent}`;
}

/** New transcripts from audio files: each stored with its recording, then queued for transcription. */
async function transcribeFiles(files) {
  const msg = $('#start-msg');
  const audio = files.filter(isAudio);
  if (!audio.length) { showMsg(msg, t('asrNotAudio'), true); return; }
  if (!engineNow()) { showMsg(msg, `${ASR.why || t('asrNoWebgpu')} ${t('asrOrGemini')}`, true); return; }
  // The language is asked for every time, with the last choice as the main button: the selector on the start
  // screen is easy to overlook, and a wrong one is noticed only after the whole transcription (the user's wish,
  // 27 Nov 2026). The same question shows where the recording goes (this computer or Google), file by file.
  const ans = await askAsrLang(audio);
  if (!ans) return;
  const { lang, engine } = ans;
  const busy = ASR.current != null || ASR.queue.length > 0;
  if (engine === 'whisper' && !busy && !(await asr.modelState()).downloaded
    && !(await confirmBox(t('asrDownloadTitle'), t('asrDownloadText', DOWNLOAD_MB), t('asrDownload')))) return;
  const ids = [];
  let failed = null;
  for (const file of audio) {
    // A full disk fails the save: say so, stop there (the rest would fail too) and still queue what was stored.
    try { ids.push(await addRecording(file, lang, engine)); } catch (e) { failed = e; break; }
  }
  if (failed) {
    console.error(failed);
    const text = t('errStorage', failed.message || String(failed));
    showMsg(msg, ids.length ? `${text} ${t('asrQueued', ids.length)}` : text, true);
    if (!ids.length) return;
  } else {
    store.persist();
    showMsg(msg, busy || ids.length > 1 ? t('asrQueued', ids.length) : '');
  }
  // The first run started from the start screen shows its progress; anything added later just waits its turn.
  enqueue(ids, { show: !busy && !$('#start').hidden });
  return ids; // rec.js keeps a microphone recording until it is stored as a transcript
}

/**
 * Asks in which language [files] are, and which recogniser hears them, before anything is stored or transcribed.
 * Returns {lang: "sr"|"en", engine: "whisper"|"gemini"}, or null when cancelled. The answers also become the
 * card's choices, so the next question offers them first.
 */
async function askAsrLang(files) {
  const sel = $('#asr-lang');
  const now = sel.value || 'sr';
  const can = engines();
  let engine = engineNow();
  // where the recording goes, said for every file: Gemini sends it to Google (29 Nov 2026)
  const box = el('div', 'field inline-field engine-field');
  box.setAttribute('role', 'radiogroup');
  box.setAttribute('aria-label', t('asrEngine'));
  box.append(el('span', '', t('asrEngine')));
  const note = el('p', 'muted small');
  const showNote = () => { note.textContent = t(engine === 'gemini' ? 'asrHintGemini' : 'asrHint'); };
  for (const e of ['whisper', 'gemini']) {
    const lab = el('label', 'inline-check');
    const r = el('input');
    r.type = 'radio';
    r.name = 'ask-engine';
    r.value = e;
    r.checked = e === engine;
    r.disabled = !can[e];
    r.addEventListener('change', () => { engine = e; showNote(); });
    lab.append(r, document.createTextNode(' '), el('span', '', t(e === 'gemini' ? 'asrEngineGemini' : 'asrEngineWhisper')));
    box.append(lab);
  }
  showNote();
  const extra = el('div');
  extra.append(box, note);
  const text = files.length === 1 ? t('asrLangAsk1', files[0].name) : t('asrLangAskN', files.length);
  const lang = await choose(t('asrLangAskTitle'), text, [
    { label: t('cancel'), value: null, cls: 'ghost' },
    ...['sr', 'en'].map((c) => ({ label: t(c === 'sr' ? 'asrLangSr' : 'asrLangEn'), value: c, cls: c === now ? 'primary' : '' })),
  ], extra);
  if (!lang) return null;
  if (lang !== now) {
    sel.value = lang;
    prefs.asrLang = lang;
  }
  prefs.asrEngine = engine;
  savePrefs();
  syncEngine();
  return { lang, engine };
}

/** Stores [file] as a new, not yet transcribed transcript in language [lang]; returns its id. */
/**
 * [start] ({done, pieces}): what Whisper heard while the recording was made (rec.js); the transcription goes on
 * from there like a resume.
 */
async function addRecording(file, lang, engine = 'whisper', start = null) {
  const now = new Date();
  // The id is the second plus 4 random digits: two recordings of one batch could draw the same and the second
  // replaced the first without a word.
  let id = newTranscriptId(now);
  while (await store.getDoc(id)) id = newTranscriptId(now);
  const title = file.name.replace(/\.[^.]+$/, '') || id;
  const createdAt = file.lastModified || now.getTime(); // a recording's file date is when it was recorded
  const transcript = {
    id, title, createdAt, durationMs: 0, language: lang, segments: [], editedSegments: null, history: [],
    origin: 'web', engine: engine === 'gemini' ? `gemini:${BATCH_MODEL}` : ENGINE, sourceFile: file.name,
  };
  const fp = await fingerprint([]);
  const doc = {
    id, title, createdAt, durationMs: 0, transcript, loadedFp: fp, baseFp: fp, baseSegs: null, currentFp: fp,
    hasAudio: true, savedAt: Date.now(),
    // samples transcribed so far, the model's pieces and the language: what a resume continues from
    // ([gem]: the answers of Gemini's pieces so far, when Gemini hears it)
    asr: engine === 'gemini' ? { done: 0, pieces: [], lang, engine, gem: [] } : { done: start?.done ?? 0, pieces: start?.pieces ?? [], lang },
  };
  const blob = file.type ? file : new Blob([file], { type: 'audio/mp4' });
  await store.putDocWithAudio(doc, blob);
  return id;
}

/**
 * A microphone recording Whisper heard (partly) while it was made (rec.js): stored with what was heard, in the
 * language chosen before recording (no question), and queued to finish the rest. The ids, as transcribeFiles.
 */
async function transcribeRecording(file, live) {
  let id;
  try { id = await addRecording(file, live.lang === 'en' ? 'en' : 'sr', 'whisper', live); } catch (e) {
    console.error(e);
    showMsg($('#start-msg'), t('errStorage', e.message || String(e)), true);
    return [];
  }
  store.persist();
  const busy = ASR.current != null || ASR.queue.length > 0;
  showMsg($('#start-msg'), busy ? t('asrQueued', 1) : '');
  enqueue([id], { show: !busy && !$('#start').hidden });
  return [id];
}

/** Why Whisper cannot hear a recording while it is made (an i18n key), or null when it can. */
async function liveWhy() {
  if (!ASR.ok) return 'recLiveNo';
  if (ASR.current != null || ASR.queue.length) return 'recLiveBusy';
  if (!(await asr.modelState()).downloaded) return 'recLiveNoModel';
  return null;
}

/** The queue's Whisper, loaded (shared with rec.js: one model on the graphics card). */
async function liveTranscriber() {
  if (!ASR.transcriber) ASR.transcriber = new asr.Transcriber();
  await ASR.transcriber.load(() => {});
  return ASR.transcriber;
}

/** Adds transcripts to the queue (an unfinished one resumes where it stopped) and starts the next if idle. */
function enqueue(ids, { show = false } = {}) {
  for (const id of ids) if (id !== ASR.current && !ASR.queue.includes(id)) ASR.queue.push(id);
  if (show && ASR.current == null) ASR.show = true;
  updateAsrStatus();
  renderSaved();
  pump();
}

function dequeue(id) {
  ASR.queue = ASR.queue.filter((q) => q !== id);
  updateAsrStatus();
  renderSaved();
}

async function pump() {
  if (ASR.current != null || !ASR.queue.length) return;
  const id = ASR.queue.shift();
  // Taken before the first await: runAsr reads the record first, and a second enqueue in that gap saw nothing
  // running and started a second run on the same worker.
  ASR.current = id;
  ASR.stop = false; // here, not after runAsr's first await: a "Zaustavi" pressed during that read was dropped
  try {
    await runAsr(id);
  } finally {
    if (ASR.current === id) { // runAsr left before it started (no WebGPU, or nothing left to transcribe)
      ASR.current = null;
      ASR.status = { text: '', fraction: null };
      updateAsrStatus();
      if ($('#editor').hidden) renderSaved();
    }
  }
  pump();
}

// ---------------- transcription diagnostics (open the page with ?diag)
// Measures what makes the page sluggish during a run: page stalls (frames over 50 ms apart; long main-thread tasks
// when the browser reports them), the recogniser's time per window, and the save after each window. The summary is
// printed to the console (and kept in window.asrDiag) when a run ends.
const DIAG = new URLSearchParams(location.search).has('diag');

function diagStart() {
  if (!DIAG) return null;
  const d = { gaps: [], longTasks: [], windows: [], phases: {}, done: false, cores: navigator.hardwareConcurrency };
  try {
    d.obs = new PerformanceObserver((list) => { for (const e of list.getEntries()) d.longTasks.push(Math.round(e.duration)); });
    d.obs.observe({ type: 'longtask' });
  } catch { /* not every browser reports long tasks */ }
  let last = performance.now();
  const tick = (now) => {
    if (d.done) return;
    // a hidden tab draws no frames: that is not a stall
    if (document.visibilityState === 'visible' && now - last > 50) d.gaps.push(Math.round(now - last));
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return d;
}

function diagEnd(d) {
  if (!d) return;
  d.done = true;
  d.obs?.disconnect();
  const stats = (xs) => {
    if (!xs.length) return { n: 0 };
    const s = [...xs].sort((a, b) => a - b);
    const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
    return { n: s.length, total: s.reduce((a, b) => a + b, 0), p50: at(0.5), p95: at(0.95), max: s.at(-1) };
  };
  const summary = {
    cores: d.cores, phases: d.phases,
    stalls_over_50ms: stats(d.gaps),
    long_main_thread_tasks: stats(d.longTasks),
    recogniser_ms_per_window: stats(d.windows.map((w) => w.run)),
    save_ms_per_window: stats(d.windows.map((w) => w.save)),
    audio_s_per_window: stats(d.windows.map((w) => w.audio)),
  };
  globalThis.asrDiag = { summary, windows: d.windows, gaps: d.gaps, longTasks: d.longTasks };
  console.log('[asr-diag]', JSON.stringify(summary, null, 2));
  console.table(d.windows);
}

/** A message wherever the user is: in the editor's message line, or above the saved list. */
function notify(text, warn = false) {
  if (!$('#editor').hidden) flash(text, warn);
  else showMsg($('#start-msg'), text, warn);
}

/** The header button, the running card's badge and the tab title follow the current run. */
function updateAsrStatus() {
  const pill = $('#asr-pill');
  const running = ASR.current != null;
  pill.hidden = !running && !ASR.queue.length;
  const pct = ASR.status.fraction == null ? null : Math.floor(ASR.status.fraction * 100);
  const head = pct == null ? t('asrPillBusy') : t('asrPill', pct);
  pill.textContent = ASR.queue.length ? `${head} · ${t('asrPillQueue', ASR.queue.length)}` : head;
  const live = document.querySelector(`#saved-list li[data-id="${CSS.escape(ASR.current ?? '')}"] .asr-live`);
  if (live) live.textContent = pct == null ? ASR.status.text : t('asrRunningPct', pct);
  $('#asr-queue').textContent = ASR.queue.length ? t('asrQueueLine', ASR.queue.length) : '';
  document.title = running && pct != null ? `${pct}% · ${t('appName')}` : t('appName');
}

function setAsrPhase(text, fraction) {
  ASR.status = { text, fraction };
  updateAsrStatus();
  $('#asr-phase').textContent = text;
  const bar = $('#asr-bar');
  if (fraction == null) bar.removeAttribute('value');
  else bar.value = fraction;
}

/** Transcribes (or goes on transcribing) the stored transcript `id`, saving after every window. */
async function runAsr(id) {
  const doc = await store.getDoc(id);
  if (!doc?.asr) return;
  const byGemini = doc.asr.engine === 'gemini';
  if (!byGemini && !ASR.ok) { notify(ASR.why || t('asrNoWebgpu'), true); return; }
  if (ASR.stop) { $('#dlg-asr').close(); return; } // stopped while the record was read: it stays resumable
  ASR.running = true;
  ASR.doc = doc; // the copy this run saves after every window; a rename goes into it
  ASR.status = { text: '', fraction: null };
  const dlg = $('#dlg-asr');
  // The language it was added with: a resume keeps it, whatever the start screen's selector says now.
  const nameLine = () => `${doc.title} · ${langName(doc.asr?.lang)}${byGemini ? ` · ${t('asrEngineGemini')}` : ''}`;
  $('#asr-file-name').textContent = nameLine();
  $('#asr-lang-dlg').value = doc.asr.lang || 'sr';
  $('#asr-gentle-dlg-field').hidden = byGemini; // the pauses are for the graphics card Whisper keeps busy
  $('#asr-detail').textContent = '';
  $('#asr-last').hidden = true;
  $('#asr-stop').disabled = false;
  $('#asr-delete-model').hidden = true;
  renderSaved();
  if (ASR.show) { ASR.show = false; if (!dlg.open) dlg.showModal(); }
  const diag = diagStart();
  let outcome = 'stopped';
  // A language change asked for during this run (changeAsrLang): what was recognised so far is dropped.
  const applyRelang = async () => {
    const lang = ASR.relang;
    ASR.relang = null;
    if (!lang || !doc.asr || lang === (doc.asr.lang || 'sr')) return;
    Object.assign(doc.asr, { lang, pieces: [], done: 0 }, byGemini ? { gem: [] } : {});
    doc.transcript.language = lang;
    doc.savedAt = Date.now();
    await store.putDoc(doc);
    $('#asr-file-name').textContent = nameLine();
    $('#asr-lang-dlg').value = lang;
    $('#asr-last').hidden = true;
    if ($('#editor').hidden) renderSaved();
  };
  try {
    if (byGemini) { outcome = await runGemini(doc, applyRelang); return; }
    // a recording being heard by Whisper as it is made gives the graphics card up first (rec.js)
    await liveYield();
    const downloading = !(await asr.modelState()).downloaded;
    setAsrPhase(t('asrLoadingModel'), null);
    if (!ASR.transcriber) ASR.transcriber = new asr.Transcriber();
    const files = new Map();
    ASR.loading = true;
    let tLoad = performance.now();
    await ASR.transcriber.load((p) => {
      if (p.type === 'retry') { $('#asr-detail').textContent = t('asrRetry', p.attempt + 1); return; }
      if (!downloading || !p.total) return;
      files.set(p.file, p);
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) { loaded += f.loaded || 0; total += f.total || 0; }
      total = Math.max(total, DOWNLOAD_MB * 1e6);
      setAsrPhase(t('asrDownloading', Math.round(loaded / 1e6), Math.round(total / 1e6)), loaded / total);
    });
    ASR.loading = false;
    if (diag) diag.phases.load_ms = Math.round(performance.now() - tLoad);
    if (ASR.stop) throw new Error('stopped');

    setAsrPhase(t('asrDecoding'), null);
    let pcm;
    tLoad = performance.now();
    try {
      pcm = await asr.decodeAudio(await store.getAudio(id));
      if (diag) diag.phases.decode_ms = Math.round(performance.now() - tLoad);
    } catch (e) {
      throw new Error(t('asrBadAudio', e.message || String(e)));
    }
    const durMs = Math.round((pcm.length / SAMPLE_RATE) * 1000);
    doc.durationMs = durMs;
    doc.transcript.durationMs = durMs;
    const st = doc.asr;
    let from = 0;
    let ws = [];
    let t0 = 0;
    const showProgress = (doneSamples) => {
      const done = doneSamples / pcm.length;
      setAsrPhase(t('asrProgress', clock((doneSamples / SAMPLE_RATE) * 1000), clock(durMs)), done);
      const audioS = (doneSamples - from) / SAMPLE_RATE;
      const spentS = (performance.now() - t0) / 1000;
      if (audioS > 0 && doneSamples < pcm.length) {
        const speed = spentS / audioS;
        $('#asr-detail').textContent = t('asrEta', clock(((pcm.length - doneSamples) / SAMPLE_RATE) * speed * 1000), speed.toFixed(2));
      } else if (doneSamples === from) {
        $('#asr-detail').textContent = t('asrWarmup');
      }
    };
    // Once more from the start whenever the language is changed on the way (changeAsrLang sets ASR.relang).
    for (let again = true; again;) {
      again = false;
      await applyRelang();
      from = Math.min(st.done || 0, pcm.length);
      ws = windows(pcm.subarray(from)).map(([a, b]) => [a + from, b + from]);
      t0 = performance.now();
      showProgress(from);
      for (const w of ws) {
        if (ASR.stop) break;
        if (ASR.relang) { again = true; break; }
        const tRun = performance.now();
        if (!isSilent(pcm, w[0], w[1])) {
          const chunks = await ASR.transcriber.run(pcm.subarray(w[0], w[1]), st.lang || 'sr');
          if (ASR.relang) { again = true; break; } // this window was heard in the old language
          const placed = placePieces(chunks, pcm, w);
          st.pieces.push(...placed);
          if (placed.length) {
            $('#asr-last').textContent = display(placed.at(-1).text, st.lang || 'sr');
            $('#asr-last').hidden = false;
          }
        }
        st.done = w[1];
        doc.savedAt = Date.now();
        const tSave = performance.now();
        await store.putDoc(doc);
        if (diag) {
          diag.windows.push({ audio: Math.round((w[1] - w[0]) / SAMPLE_RATE), run: Math.round(tSave - tRun), save: Math.round(performance.now() - tSave),
            pieces: st.pieces.length, kb: Math.round(JSON.stringify(st.pieces).length / 1024) });
        }
        showProgress(w[1]);
        // Edge and Chrome draw every tab through the GPU process the recogniser keeps busy, so they freeze while it runs
        // (26 Nov 2026; Firefox on Linux has no WebGPU). A pause after each window lets the browser catch up.
        if (prefs.asrGentle !== false && w !== ws.at(-1)) {
          const pause = Math.min(8000, Math.max(500, 0.3 * (performance.now() - tRun)));
          for (const until = performance.now() + pause; performance.now() < until && !ASR.stop && !ASR.relang;) await new Promise((r) => setTimeout(r, 100));
          if (diag) diag.windows.at(-1).pause = Math.round(pause);
        }
      }
      if (ASR.relang && !ASR.stop) again = true; // changed during the last window
    }
    if (!ASR.stop) {
      const segs = mergeSentences(st.pieces);
      doc.transcript.segments = segs;
      delete doc.asr;
      const fp = await fingerprint(segs);
      Object.assign(doc, { loadedFp: fp, baseFp: fp, currentFp: fp, savedAt: Date.now() });
      await store.putDoc(doc);
      outcome = segs.length ? 'done' : 'empty';
    }
  } catch (e) {
    console.error(e);
    // a stop while the model loads ends the worker, which fails the load
    if (!ASR.stop) {
      outcome = 'failed';
      const text = /^network/.test(e.message || '') ? t('asrNetwork') : t('asrFailed', e.message || String(e));
      notify(`${doc.title}: ${text}`, true);
      if (!byGemini) { // Gemini's failures say nothing about the Whisper worker: it stays loaded for the next one
        ASR.transcriber?.terminate();
        ASR.transcriber = null;
      }
    }
  } finally {
    // stopped before the change was applied: the recording still gets its new language, for when it is resumed
    try { await applyRelang(); } catch (e) { console.error(e); }
    ASR.running = false;
    ASR.loading = false;
    ASR.current = null;
    ASR.doc = null;
    ASR.relang = null;
    ASR.status = { text: '', fraction: null };
    diagEnd(diag);
    // Still watching: with more waiting the dialog stays open for the next one; with none left, the result opens
    // (unless the user is in the middle of another transcript).
    const keepOpen = dlg.open && ASR.queue.length > 0 && !ASR.stop;
    const watching = dlg.open && !ASR.queue.length && $('#editor').hidden;
    if (keepOpen) ASR.show = true; else dlg.close();
    updateAsrStatus();
    await updateModelLine();
    if (outcome === 'done' || outcome === 'empty') {
      if (watching && (await openDoc(id))) {
        const done = outcome === 'done' ? t('asrDone', S.segs.length) : t('asrEmpty');
        const hint = speakersHint(doc);
        // the hint stays with the "done" line rather than being replaced by it (it is the one to act on)
        if (hint) showMsg($('#ed-msg'), `${done} ${hint}`);
        else flash(done, outcome === 'empty');
      } else {
        const n = doc.transcript.segments.length;
        notify(outcome === 'done' ? t('asrDoneOf', doc.title, n) : `${doc.title}: ${t('asrEmpty')}`, outcome === 'empty');
      }
    }
    if ($('#editor').hidden) await renderSaved();
  }
}

// ---------------- Gemini instead of Whisper (gembatch.js)

// When the next piece may go. 29 Nov 2026, a free key: this model allows 10K tokens a minute and a 6-minute piece
// is about 9K, so one piece a minute; three requests in two minutes showed "You have reached a rate limit".
const GB = { nextAt: 0 };
const GEM_PIECE_GAP_MS = 61000;
// a limit error is waited out this many times in a row before the run stops (most likely the 25 a day are used up)
const GEM_QUOTA_TRIES = 3;

/** Waits until [until] (ms), telling the seconds left to [say]; false when stopped or the language changed. */
async function waitTill(until, say) {
  while (Date.now() < until) {
    if (ASR.stop || ASR.relang) return false;
    say(Math.ceil((until - Date.now()) / 1000));
    await new Promise((r) => setTimeout(r, 500));
  }
  return !ASR.stop && !ASR.relang;
}

/** One stretch of the recording to Gemini, paced and tried again after a limit error: its words, or null if stopped. */
async function gemPiece(key, pcm, fromMs, toMs, lang) {
  const perMs = SAMPLE_RATE / 1000;
  let why = 'asrGemWait';
  for (let tries = 1; ; tries++) {
    if (!(await waitTill(GB.nextAt, (sec) => { $('#asr-detail').textContent = t(why, sec); }))) return null;
    $('#asr-detail').textContent = '';
    GB.nextAt = Date.now() + GEM_PIECE_GAP_MS;
    const slice = pcm.subarray(Math.floor(fromMs * perMs), Math.ceil(toMs * perMs));
    try {
      usage.record('file', { audioSec: slice.length / SAMPLE_RATE });
      return parseWords(await transcribePiece(key, toBase64(wavBytes(slice)), { lang }), fromMs);
    } catch (e) {
      // what the browser and gembatch.js say in English, in the page's words
      if (e?.name === 'TypeError') throw new Error(t('asrGemNetwork'));
      if (e?.bad) throw new Error(t('asrGemBad'));
      if (!e.quota) throw e;
      if (tries >= GEM_QUOTA_TRIES) throw new Error(t('asrGemLimit'));
      why = 'asrGemRetry';
    }
  }
}

/**
 * The run of a recording Gemini hears (runAsr hands it over): pieces of at most 6 minutes, each answer saved as it
 * comes so a stop or a reload goes on from the next piece, then the words become lines with speakers. Returns the
 * outcome as runAsr reports it.
 */
async function runGemini(doc, applyRelang) {
  const g = gemini.loadSettings();
  if (!g) throw new Error(t('gemNoKey'));
  setAsrPhase(t('asrDecoding'), null);
  let pcm;
  try {
    pcm = await asr.decodeAudio(await store.getAudio(doc.id));
  } catch (e) {
    throw new Error(t('asrBadAudio', e.message || String(e)));
  }
  const durMs = Math.round((pcm.length / SAMPLE_RATE) * 1000);
  doc.durationMs = durMs;
  doc.transcript.durationMs = durMs;
  const st = doc.asr;
  const toMs = (samples) => Math.round((samples / SAMPLE_RATE) * 1000);
  for (let again = true; again;) {
    again = false;
    await applyRelang();
    st.gem ??= [];
    const lang = st.lang || 'sr';
    const plan = planPieces(pcm).map((p) => ({ from: toMs(p.from), to: toMs(p.to) }));
    // Against the daily limit (usage.js; only a warning), on every pass: after a language change every piece goes
    // again. A piece not heard is one request (sometimes a second for its rest, not known before); a piece cut short
    // before a stop still needs the request for its rest.
    let reqs = 0;
    let sec = 0;
    for (const p of plan) {
      const heard = st.gem.find((x) => x.planned === p.from);
      if (!heard) { reqs++; sec += (p.to - p.from) / 1000; }
      else if (heard.restFrom != null) { reqs++; sec += (p.to - Math.max(p.from, heard.restFrom - OVERLAP_S * 1000)) / 1000; }
    }
    if (reqs && !(await gemLimitOk({ requests: reqs, audioSec: sec }))) {
      // a stop, not a failure: this and the queued recordings stay resumable ("Nastavi transkripciju")
      ASR.queue = [];
      ASR.stop = true;
      return 'stopped';
    }
    for (let k = 0; k < plan.length; k++) {
      if (ASR.stop) break;
      if (ASR.relang) { again = true; break; }
      const p = plan[k];
      let first = st.gem.find((x) => x.planned === p.from);
      if (first && first.restFrom == null) continue; // heard before a stop or a reload
      setAsrPhase(t('asrGemPiece', k + 1, plan.length), k / plan.length);
      if (!first) {
        const words = await gemPiece(g.key, pcm, p.from, p.to, lang);
        if (!words || ASR.relang) { if (ASR.relang) again = true; break; }
        first = { planned: p.from, from: p.from, to: p.to, words };
        // An answer can stop halfway and still say "completed" (gembatch.js): it is kept at once, marked with where
        // the rest starts, so a stop while the rest waits its turn loses nothing that was heard.
        const cut = cutAt(words, p.from, p.to, (x, y) => hasSpeech(pcm, x, y));
        if (cut != null) { first.to = Math.max(p.from + 1, cut); first.restFrom = cut; }
        st.gem.push(first);
        doc.savedAt = Date.now();
        await store.putDoc(doc);
      }
      const got = [first];
      if (first.restFrom != null) {
        $('#asr-last').textContent = t('asrGemCut');
        $('#asr-last').hidden = false;
        // the rest overlaps what was heard, as the next piece does
        const from = Math.max(p.from, first.restFrom - OVERLAP_S * 1000);
        const rest = await gemPiece(g.key, pcm, from, p.to, lang);
        if (!rest || ASR.relang) { if (ASR.relang) again = true; break; }
        delete first.restFrom;
        got.push({ planned: null, from, to: p.to, words: rest });
        st.gem.push(got[1]);
      }
      st.done = Math.round((p.to / 1000) * SAMPLE_RATE);
      doc.savedAt = Date.now();
      await store.putDoc(doc);
      const tail = got.at(-1).words.slice(-14).map((w) => w.text).join(' ');
      if (tail) { $('#asr-last').textContent = display(tail, lang); $('#asr-last').hidden = false; }
      setAsrPhase(t('asrGemPiece', Math.min(k + 2, plan.length), plan.length), (k + 1) / plan.length);
    }
    if (ASR.relang && !ASR.stop) again = true;
  }
  if (ASR.stop) return 'stopped';
  // the words as lines; the speakers as the transcript's own, marked as found by the machine ("auto")
  const words = tidySpeakers(joinPieces([...st.gem].sort((a, b) => a.from - b.from)));
  const tr = doc.transcript;
  const ids = [];
  const segs = wordsToLines(words).map((l) => {
    while (ids.length <= l.speaker) ids.push(spk.addSpeaker(tr));
    return { start: l.start, end: l.end, text: l.text, speaker: ids[l.speaker], speakerBy: 'auto' };
  });
  tr.segments = segs;
  delete doc.asr;
  const fp = await fingerprint(segs);
  Object.assign(doc, { loadedFp: fp, baseFp: fp, currentFp: fp, savedAt: Date.now() });
  await store.putDoc(doc);
  return segs.length ? 'done' : 'empty';
}

/** "Zaustavi": ends the current run after its window and empties the queue; all stay resumable from the list. */
function stopAsr() {
  ASR.queue = [];
  // Between two queued runs nothing is running, and the dialog was kept open for the next one: with the queue now
  // empty no run would ever close it, and it stayed on "Zaustavljam…".
  if (ASR.current == null) {
    ASR.show = false;
    $('#dlg-asr').close();
    updateAsrStatus();
    if ($('#editor').hidden) renderSaved();
    return;
  }
  ASR.stop = true;
  $('#asr-stop').disabled = true;
  setAsrPhase(t('asrStopping'), null);
  // while loading there is no window to finish: end the worker (the next run loads it again)
  if (ASR.loading) {
    ASR.transcriber?.terminate();
    ASR.transcriber = null;
  }
}

// ------------------------------------------------------------------ editor

async function openDoc(id) {
  const doc = await store.getDoc(id);
  if (!doc) return false;
  stopListPlay(); // an article played from its list would talk over the recording
  if (doc.asr) { // not transcribed to the end yet
    if (ASR.current === id) $('#dlg-asr').showModal();
    else if (ASR.queue.includes(id)) notify(t('asrInQueue', doc.title));
    else enqueue([id], { show: true });
    return false;
  }
  if (!(await leaveArticle())) return false;
  S.doc = doc;
  markLang();
  S.hasEdited = doc.transcript.editedSegments != null;
  S.pendingEdit = false;
  S.segs = effective(doc.transcript).map(lineCopy);
  spk.ensureSpeakers(doc.transcript, S.segs); // mends a transcript restored or imported before this check existed
  S.current = -1;
  S.focused = -1;
  $('#start').hidden = true;
  $('#article').hidden = true;
  $('#editor').hidden = false;
  $('#title').textContent = doc.title;
  // Typing left unsaved when the page was closed or reloaded becomes a version now, if leaving could not record it.
  if (unsavedChanges()) { commitEdit(); await saveNow(); }
  updateVersionChip();
  $('#meta').textContent = metaLine(doc.transcript);
  setSaveState('');
  showMsg($('#ed-msg'), '');
  clearTimeout(edMsgTimer); // a message left from before must not clear this transcript's one
  const hint = speakersHint(doc);
  if (hint) showMsg($('#ed-msg'), hint);
  stopAudio();
  const blob = doc.hasAudio ? await store.getAudio(id) : null;
  const audio = $('#audio');
  if (blob) {
    S.audioUrl = URL.createObjectURL(blob);
    audio.src = S.audioUrl;
    audio.playbackRate = prefs.speed;
    // A broken file (e.g. an m4a whose encoding was cut short, 25 Nov 2026) fails here, before anyone presses play.
    audio.onerror = () => { if (audio.src === S.audioUrl) flash(t('audioBroken'), true); };
  } else {
    audio.removeAttribute('src');
  }
  $('#player').classList.toggle('disabled', !blob);
  $('#no-audio').hidden = !!blob;
  updateScriptButtons();
  renderLines();
  updateTime();
  window.scrollTo(0, 0);
  return true;
}

/**
 * For a transcript Gemini made with three or more speakers, none named yet: the hint to merge those that are one
 * person, else ''. Gemini can split one voice in two (29 Nov 2026, Milica 3: the interviewer's reactions and
 * questions came as two speakers within one piece), and its API cannot be told how many there are.
 */
function speakersHint(doc) {
  const people = spk.speakerList(doc?.transcript);
  const byGemini = String(doc?.transcript?.engine || '').startsWith('gemini:');
  return byGemini && people.length >= 3 && people.every((p) => !p.name) ? t('gemSpeakersHint', people.length) : '';
}

/** "Petar (+381…) · date · dolazni · 04:24" for a call, or null. */
function callLine(tr) {
  const c = tr.call;
  if (!c || typeof c !== 'object') return null;
  const parts = [];
  const who = [c.name, c.number].filter(Boolean);
  if (who.length) parts.push(who.length === 2 ? `${who[0]} (${who[1]})` : who[0]);
  if (c.date) parts.push(new Date(c.date).toLocaleString('sr-Latn'));
  const dir = { 1: 'callIncoming', 2: 'callOutgoing', 3: 'callMissed', 4: 'callVoicemail', 5: 'callRejected' }[c.type] || 'callUnknown';
  parts.push(t(dir));
  if (c.durationSec) parts.push(clock(c.durationSec * 1000));
  return parts.join(' · ');
}

function metaLine(tr) {
  const call = callLine(tr);
  const parts = [];
  if (call) parts.push(call);
  else {
    if (tr.createdAt) parts.push(new Date(tr.createdAt).toLocaleString('sr-Latn'));
    if (tr.durationMs) parts.push(t('duration', clock(tr.durationMs)));
  }
  parts.push(t('lines', S.segs.length || effective(tr).length));
  parts.push(langName(tr.language));
  return parts.join(' · ');
}

function stopAudio() {
  const audio = $('#audio');
  audio.pause();
  if (S.audioUrl) { URL.revokeObjectURL(S.audioUrl); S.audioUrl = null; }
  audio.removeAttribute('src');
  audio.load();
  updatePlayButton();
}

// ---------------- lines

function tagsOf() {
  return tagsIn(S.doc?.transcript);
}

function tagsIn(tr) {
  const tags = tr?.tags;
  return Array.isArray(tags) ? tags.filter((g) => g && typeof g.start === 'number' && typeof g.end === 'number') : [];
}

/**
 * Rebuilds the line list. [anchor]: the line that keeps its place on screen (by default the one to focus); without
 * it a join or split showed the list from a different place (26 Nov 2026: the joined line jumped from mid-screen to
 * behind the player bar, because the rows were measured one text row high and grew only on the next frame).
 */
function renderLines(focusIndex = -1, caret = -1, anchor = focusIndex) {
  const ol = $('#lines');
  const anchorTop = anchor >= 0 ? rowOf(anchor)?.getBoundingClientRect().top : undefined;
  ol.replaceChildren();
  const tags = tagsOf();
  pruneSuggestions(); // before the rows: a line edited, split or joined loses its suggestion and its mark
  for (let i = 0; i < S.segs.length; i++) ol.append(lineRow(i, tags));
  updateChips(); // before measuring: the speaker column's width changes the text boxes' width
  growAll();
  markChanged();
  highlight(S.current, false);
  if (S.doc) $('#meta').textContent = metaLine(S.doc.transcript);
  const row = anchor >= 0 ? rowOf(anchor) : null;
  if (row && anchorTop !== undefined) window.scrollBy(0, row.getBoundingClientRect().top - anchorTop);
  if (focusIndex >= 0) focusLine(focusIndex, caret);
}

/** Every line's text box to its text's height: all heights read first, then all set, so the page lays out once. */
function growAll() {
  const tas = [...document.querySelectorAll('#lines .ltext')];
  for (const ta of tas) ta.style.height = 'auto';
  const heights = tas.map((ta) => ta.scrollHeight);
  tas.forEach((ta, k) => { if (heights[k]) ta.style.height = `${heights[k]}px`; }); // 0: not on screen, left as is
}

function lineRow(i, tags) {
  const s = S.segs[i];
  const li = el('li', 'line');
  li.dataset.i = i;
  const time = el('button', 'ltime', clock(s.start));
  time.type = 'button';
  // The time plays this line only and stops at its end (the user's wish, 28 Nov 2026); playing on from a line is
  // Ctrl+R or the player. Pressed again while it plays, it stops.
  time.dataset.label = clock(s.start);
  time.title = t('clipPlay', clock(s.start));
  time.setAttribute('aria-label', time.title);
  time.setAttribute('aria-pressed', 'false');
  time.addEventListener('click', () => {
    const k = Number(li.dataset.i);
    const seg = S.segs[k];
    if (!seg) return;
    S.focused = k;
    if (!hasAudio()) { focusLine(k, 0); return; }
    toggleClip(seg.start, seg.end, time);
  });
  const who = el('button', 'lspk');
  who.type = 'button';
  who.addEventListener('click', () => openSpeakerMenu(Number(li.dataset.i), who));
  const marks = el('span', 'tags');
  for (const g of tags.filter((g) => tagCovers(g, s))) {
    const m = el('span', g.kind === 'IMPORTANT' ? 'tag important' : 'tag', g.kind === 'IMPORTANT' ? '★' : '•');
    m.title = (g.label && String(g.label).trim()) || (g.kind === 'IMPORTANT' ? t('tagImportant') : t('tagOther'));
    if (g.note) m.title += ` — ${g.note}`;
    m.setAttribute('role', 'img');
    m.setAttribute('aria-label', m.title);
    marks.append(m);
  }
  const ta = el('textarea', 'ltext');
  ta.setAttribute('aria-label', t('lineLabel', i + 1, clock(s.start)));
  ta.rows = 1;
  ta.spellcheck = true;
  ta.lang = docLang(); // the spelling check follows the transcript's language, not always Serbian
  ta.value = display(s.text);
  ta.addEventListener('input', () => onInput(i, ta));
  ta.addEventListener('focus', () => { S.focused = i; });
  ta.addEventListener('blur', () => nameLine(Number(li.dataset.i)));
  ta.addEventListener('keydown', (e) => onLineKey(e, i, ta));
  const join = el('button', 'ljoin', '⤓');
  join.type = 'button';
  join.title = t('joinNext');
  join.setAttribute('aria-label', t('joinNext'));
  join.hidden = i === S.segs.length - 1;
  join.addEventListener('click', () => joinAt(i));
  // "Gemini: ovaj red", on the line it is about (the user's choice, 28 Nov 2026), only when there is a recording
  const gem = el('button', 'ljoin lgem', 'G');
  gem.type = 'button';
  gem.hidden = !hasAudio();
  gem.addEventListener('click', () => gemLine(Number(li.dataset.i)));
  const acts = el('span', 'lacts');
  acts.append(gem, join);
  li.append(time, who, marks, ta, acts);
  paintGem(i, gem); // its state: waiting, being heard, a suggestion ready, failed
  return li;
}

function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${ta.scrollHeight}px`;
}

const rowOf = (i) => $('#lines').children[i];
const areaOf = (i) => rowOf(i)?.querySelector('textarea');

function markChanged() {
  const isChanged = changedFrom(S.doc?.transcript?.segments);
  for (let i = 0; i < S.segs.length; i++) {
    const row = rowOf(i);
    if (!row) continue;
    row.classList.toggle('changed', isChanged(S.segs[i]));
    nameLine(i, row);
  }
}

/**
 * A line's name for screen readers ("Red 3, 00:12, izmenjen red") and its tooltip. Not renamed while it has focus:
 * a name change makes some screen readers read the line again on every keystroke; it is renamed on leaving it.
 */
function nameLine(i, row = rowOf(i)) {
  if (!row) return;
  const changed = row.classList.contains('changed');
  row.title = changed ? t('lineChanged') : '';
  const ta = row.querySelector('textarea');
  if (!ta || document.activeElement === ta) return;
  const name = t('lineLabel', i + 1, clock(S.segs[i].start));
  ta.setAttribute('aria-label', changed ? `${name}, ${t('lineChanged')}` : name);
}

function focusLine(i, caret = -1) {
  const ta = areaOf(i);
  if (!ta) return;
  ta.focus({ preventScroll: true });
  const p = caret < 0 ? ta.value.length : Math.min(caret, ta.value.length);
  ta.setSelectionRange(p, p);
  reveal(rowOf(i));
}

/** Scrolls just enough to show [row] below the sticky player bar, which scrollIntoView does not know about. */
function reveal(row) {
  const margin = 8;
  const top = ($('.player')?.getBoundingClientRect().bottom ?? 0) + margin;
  const r = row.getBoundingClientRect();
  if (r.top < top) window.scrollBy(0, r.top - top);
  else if (r.bottom > innerHeight - margin) window.scrollBy(0, Math.min(r.bottom - innerHeight + margin, r.top - top));
}

function edited() {
  S.hasEdited = true;
  S.pendingEdit = true;
  updateVersionChip();
  scheduleSave();
}

function onInput(i, ta) {
  S.segs[i].text = ta.value;   // stored as typed, also in Latin mode (as on the phone)
  autoGrow(ta);
  const changed = changedFrom(S.doc.transcript.segments)(S.segs[i]);
  const row = rowOf(i);
  row.classList.toggle('changed', changed);
  row.title = changed ? t('lineChanged') : '';
  gemEdited(i);
  edited();
}

function splitAt(i, ta) {
  const s = S.segs[i];
  // The cursor is in the displayed text; split the stored text at the same letter so Cyrillic stays Cyrillic.
  let pos;
  if (ta.value === s.text) pos = ta.selectionStart;
  else if (prefs.latin && scriptApplies()) pos = displayPosToStored(s.text, ta.selectionStart);
  else { s.text = ta.value; pos = ta.selectionStart; } // Cyrillic view of Latin text: keep the line as shown, like a typed edit
  const [a, b] = splitSegment(s, pos);
  S.segs.splice(i, 1, a, b);
  if (S.current > i) S.current++; // the playing line moved down one, as joinAt moves it up
  edited();
  renderLines(i + 1, 0, i);
}

function joinAt(i) {
  if (i < 0 || i + 1 >= S.segs.length) return;
  const caret = display(S.segs[i].text.replace(/\s+$/u, '')).length + (S.segs[i].text.trim() && S.segs[i + 1].text.trim() ? 1 : 0);
  S.segs.splice(i, 2, joinSegments(S.segs[i], S.segs[i + 1]));
  edited();
  if (S.current > i) S.current--;
  renderLines(i, caret);
}

function onLineKey(e, i, ta) {
  const mod = e.ctrlKey || e.metaKey;
  // Ctrl+Alt+1…9: this line's speaker (a new one is added when there are fewer); Ctrl+Alt+0 clears it. Not Alt+1…9:
  // Chrome and Edge on Linux switch tabs with it before the page sees it (26 Nov 2026). AltGr (Ctrl+Alt on Windows)
  // types characters on the Serbian keyboard, so it is left alone.
  if (e.altKey && e.ctrlKey && !e.getModifierState('AltGraph') && /^Digit[0-9]$/.test(e.code)) {
    e.preventDefault();
    const n = Number(e.code.slice(5));
    setSpeaker(i, n === 0 ? null : spk.nthSpeaker(S.doc.transcript, n, { names: callNames() }));
    return;
  }
  if (mod && e.key === 'Enter') { e.preventDefault(); splitAt(i, ta); return; }
  if (mod && e.key === 'Backspace' && ta.selectionStart === 0 && ta.selectionEnd === 0 && i > 0) {
    e.preventDefault();
    joinAt(i - 1);
  }
}

// ---------------- speakers (who is talking; speakers.js holds the rules)

/** For a call, the first two speakers are offered as its two sides: "Ja" and the contact. */
function callNames() {
  const c = S.doc?.transcript?.call;
  if (!c || typeof c !== 'object') return [];
  return [t('speakerMe'), String(c.name || c.number || '').trim() || null];
}

const speakerLabel = (id) => spk.labelOf(S.doc.transcript, id, (n) => t('speakerN', n));

function setSpeaker(i, id) {
  if (i < 0 || !spk.setLineSpeaker(S.segs, i, id)) return;
  edited();
  updateChips();
}

/**
 * Every line's chip: the name at the start of a run of lines by one speaker, a coloured bar on the lines that follow
 * (the user's choice: the name once per run), a faint "+" on unmarked lines, shown on hover when nobody is marked yet.
 */
function updateChips() {
  if (!S.doc) return;
  const tr = S.doc.transcript;
  const any = spk.speakerList(tr).length > 0;
  const ol = $('#lines');
  const widen = any !== ol.classList.contains('has-speakers');
  ol.classList.toggle('has-speakers', any);
  // The first speaker widens the column and narrows the text: the boxes need their heights again (26 Nov 2026:
  // on a phone-width screen a two-line text showed one line).
  if (widen) requestAnimationFrame(growAll);
  for (let i = 0; i < S.segs.length; i++) {
    const chip = rowOf(i)?.querySelector('.lspk');
    if (!chip) continue;
    const id = S.segs[i].speaker;
    const label = id ? speakerLabel(id) : '';
    const cont = !!id && i > 0 && S.segs[i - 1].speaker === id;
    chip.className = `lspk${id ? ` c${spk.colourOf(tr, id)}` : ' none'}${cont ? ' cont' : ''}`;
    chip.textContent = id ? (cont ? '' : label) : '+';
    chip.setAttribute('aria-label', id ? t('speakerOf', label) : t('speakerSet'));
    chip.title = id ? t('speakerOf', label) : t('speakerSet');
    chip.setAttribute('aria-haspopup', 'menu');
  }
}

/** The small menu under a line's chip: the speakers, a new one, none, and the panel. Keyboard like "Sačuvaj kao…". */
function openSpeakerMenu(i, chip) {
  const menu = $('#spk-menu');
  const tr = S.doc.transcript;
  const items = [];
  const item = (text, action, cls = '') => {
    const b = el('button', `menu-item ${cls}`, text);
    b.type = 'button';
    b.addEventListener('click', () => { closeSpeakerMenu(true); action(); });
    items.push(b);
  };
  spk.speakerList(tr).forEach((p, k) => {
    item(`${k < 9 ? `${k + 1}  ` : ''}${speakerLabel(p.id)}`, () => setSpeaker(i, p.id), `sw c${k % 6}${S.segs[i].speaker === p.id ? ' on' : ''}`);
  });
  item(t('speakerNew'), () => setSpeaker(i, spk.addSpeaker(tr, { names: callNames() })));
  if (S.segs[i].speaker) item(t('speakerNone'), () => setSpeaker(i, null));
  item(t('speakersPanel'), openSpeakers);
  menu.replaceChildren(...items);
  const r = chip.getBoundingClientRect();
  menu.style.left = `${r.left + scrollX}px`;
  menu.style.top = `${r.bottom + scrollY + 4}px`;
  menu.hidden = false;
  S.menuChip = chip;
  chip.setAttribute('aria-expanded', 'true');
  items[0].focus();
}

function closeSpeakerMenu(focusChip = false) {
  const menu = $('#spk-menu');
  if (menu.hidden) return;
  menu.hidden = true;
  S.menuChip?.setAttribute('aria-expanded', 'false');
  if (focusChip) S.menuChip?.focus();
}

/** "Govornici": rename once for all lines, merge two into one, remove, add. */
function openSpeakers() {
  renderSpeakers();
  $('#dlg-speakers').showModal();
}

function renderSpeakers() {
  const tr = S.doc.transcript;
  const list = spk.speakerList(tr);
  const n = spk.counts(S.segs);
  const ul = $('#spk-list');
  ul.replaceChildren();
  $('#spk-empty').hidden = list.length > 0;
  list.forEach((p, k) => {
    const li = el('li', 'spk-row');
    const sw = el('span', `swatch c${k % 6}`);
    sw.setAttribute('aria-hidden', 'true');
    const name = el('input', 'spk-name');
    name.type = 'text';
    name.value = p.name ?? '';
    name.placeholder = t('speakerN', k + 1);
    name.setAttribute('aria-label', t('speakerNameOf', k + 1));
    name.addEventListener('change', async () => {
      if (spk.renameSpeaker(tr, p.id, name.value)) { updateChips(); await saveNow(); }
    });
    const count = el('span', 'muted small', t('speakerLines', n[p.id] || 0));
    const merge = el('select', 'spk-merge');
    merge.setAttribute('aria-label', t('speakerMergeOf', speakerLabel(p.id)));
    merge.append(el('option', '', t('speakerMerge')));
    merge.options[0].value = '';
    for (const q of list) if (q.id !== p.id) { const o = el('option', '', speakerLabel(q.id)); o.value = q.id; merge.append(o); }
    merge.disabled = list.length < 2;
    merge.addEventListener('change', async () => {
      const into = merge.value;
      if (!into) return;
      if (await confirmBox(t('speakerMerge'), t('speakerMergeText', speakerLabel(p.id), speakerLabel(into)), t('speakerMergeOk'))) {
        spk.mergeSpeaker(tr, S.segs, p.id, into);
        edited();
        updateChips();
      }
      renderSpeakers();
    });
    const del = el('button', 'btn ghost small', t('speakerRemove'));
    del.type = 'button';
    del.setAttribute('aria-label', t('speakerRemoveOf', speakerLabel(p.id)));
    del.addEventListener('click', async () => {
      if (await confirmBox(t('speakerRemove'), t('speakerRemoveText', speakerLabel(p.id), n[p.id] || 0), t('speakerRemove'))) {
        spk.removeSpeaker(tr, S.segs, p.id);
        edited();
        updateChips();
        renderSpeakers();
      }
    });
    li.append(sw, name, count, merge, del);
    ul.append(li);
  });
}

// ---------------- playback

const audioEl = () => $('#audio');
const hasAudio = () => !!S.audioUrl;

/** play() rejects for an unplayable file or a blocked autoplay; say so instead of doing nothing. */
function play(a) {
  a.play().catch((e) => { if (e?.name !== 'AbortError') flash(a.error ? t('audioBroken') : t('playFailed', e?.message || e), true); });
}

function playFrom(i) {
  const s = S.segs[i];
  if (!s) return;
  endClip();
  S.focused = i;
  if (!hasAudio()) { focusLine(i, 0); return; }
  const a = audioEl();
  a.currentTime = s.start / 1000;
  play(a);
}

// One line played on its own (AI review, version history): it stops at the line's end. A little past it, because the
// recognised end is often a few hundred ms early and the last word gets clipped.
const CLIP_TAIL_MS = 300;
let clip = null; // {end, btn} while a line plays

function clipButton(startMs, endMs, label) {
  const b = el('button', 'clip', `▶ ${label}`);
  b.type = 'button';
  b.dataset.label = label;
  b.setAttribute('aria-label', t('clipPlay', label));
  b.setAttribute('aria-pressed', 'false');
  b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggleClip(startMs, endMs, b); });
  return b;
}

function toggleClip(startMs, endMs, btn) {
  const a = audioEl();
  if (clip?.btn === btn && !a.paused) { a.pause(); return; } // the pause event ends the clip
  endClip();
  clip = { end: endMs + CLIP_TAIL_MS, btn };
  if (!btn.classList.contains('ltime')) btn.textContent = `■ ${btn.dataset.label}`; // a line's time keeps its text
  btn.setAttribute('aria-label', t('clipStop', btn.dataset.label));
  btn.setAttribute('aria-pressed', 'true');
  a.currentTime = startMs / 1000;
  play(a);
}

/** Resets the playing line's button; the audio itself is paused by the caller when needed. */
function endClip() {
  if (!clip) return;
  const b = clip.btn;
  clip = null;
  if (!b.classList.contains('ltime')) b.textContent = `▶ ${b.dataset.label}`;
  b.setAttribute('aria-label', t('clipPlay', b.dataset.label));
  b.setAttribute('aria-pressed', 'false');
}

function stopClip() {
  if (!clip) return;
  endClip();
  audioEl().pause();
}

function togglePlay() {
  if (!hasAudio()) return;
  const a = audioEl();
  if (a.paused) play(a); else a.pause();
}

/** Index of the line at [ms]: the last one starting at or before it (binary search; lines are in time order). */
function lineAt(ms) {
  let lo = 0;
  let hi = S.segs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (S.segs[mid].start <= ms) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (found >= 0 && ms >= S.segs[found].end && (found + 1 >= S.segs.length || S.segs[found + 1].start > ms)) {
    // in a gap after the line: keep it highlighted only while inside it
    return ms < S.segs[found].end + 1500 ? found : -1;
  }
  return found;
}

function highlight(i, scroll = true) {
  const ol = $('#lines');
  ol.querySelector('.line.playing')?.classList.remove('playing');
  S.current = i;
  const row = i >= 0 ? rowOf(i) : null;
  if (!row) return;
  row.classList.add('playing');
  const typing = document.activeElement?.classList?.contains('ltext');
  if (scroll && prefs.autoscroll && !typing) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function updateTime() {
  const a = audioEl();
  const cur = hasAudio() ? a.currentTime : 0;
  const dur = hasAudio() && Number.isFinite(a.duration) ? a.duration : (S.doc?.durationMs || 0) / 1000;
  $('#time').textContent = `${clock(cur * 1000)} / ${clock(dur * 1000)}`;
  if (!seeking) $('#seek').value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : '0';
  const i = hasAudio() ? lineAt(cur * 1000) : -1;
  if (i !== S.current) highlight(i);
}

function updatePlayButton() {
  const playing = hasAudio() && !audioEl().paused;
  const b = $('#play');
  b.textContent = playing ? '❚❚' : '▶';
  b.title = playing ? t('pause') : t('play');
  b.setAttribute('aria-label', b.title);
}

let seeking = false;
let raf = 0;
function tick() {
  if (clip && audioEl().currentTime * 1000 >= clip.end) audioEl().pause();
  updateTime();
  raf = audioEl().paused ? 0 : requestAnimationFrame(tick);
}

// ---------------- saving

function setSaveState(text) { $('#save-state').textContent = text; }

function scheduleSave() {
  setSaveState(t('saving'));
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
  clearTimeout(S.versionTimer);
  S.versionTimer = setTimeout(autoVersion, VERSION_IDLE_MS);
}

/** Saves unsaved typing as a version, quietly: idle minute, Nazad, leaving or reloading the page. */
async function autoVersion() {
  clearTimeout(S.versionTimer);
  S.versionTimer = 0;
  if (!S.doc || !unsavedChanges()) return;
  commitEdit();
  await saveNow();
}

async function saveNow() {
  clearTimeout(S.saveTimer);
  S.saveTimer = 0;
  if (!S.doc) return;
  const doc = S.doc;
  doc.transcript.editedSegments = S.hasEdited ? S.segs.map(lineCopy) : null;
  doc.currentFp = await fingerprint(effective(doc.transcript));
  doc.savedAt = Date.now();
  try {
    await store.putDoc(doc);
    if (S.doc === doc && !S.saveTimer) setSaveState(t('saved'));
  } catch (e) {
    setSaveState('');
    flash(t('errStorage', e.message), true);
  }
}

async function flushSave() {
  if (S.saveTimer) await saveNow();
}

// ---------------- version history

const segsCopy = () => S.segs.map(lineCopy);

/** Records a version of the text as it is now (null = the machine text). */
function recordVersion(source, segments, from) {
  const tr = S.doc.transcript;
  tr.history = hist.record(tr, { source, device: 'web', segments, now: Date.now(), from });
  updateVersionChip();
}

/**
 * Typing is autosaved but makes no version: a version is saved by hand ("Sačuvaj verziju", Ctrl+S). Before an AI
 * apply, a revert, a restore or sending to the phone, unsaved typing is saved as an 'edit' version first, so it
 * never drops out of the history.
 */
function commitEdit() {
  if (!S.doc) return;
  S.pendingEdit = false;
  recordVersion('edit', S.hasEdited ? segsCopy() : null);
}

/** "Sačuvaj verziju": the text as it is now becomes the next version (nothing when it equals the last one). */
async function saveVersion() {
  if (!S.doc) return;
  const before = hist.currentVersion(S.doc.transcript.history);
  commitEdit();
  await saveNow();
  const n = hist.currentVersion(S.doc.transcript.history);
  flash(n > before ? t('versionSaved', n) : t('versionNoChange', n));
}

/** True when the text differs from the last saved version: the chip then reads "v4*". */
function unsavedChanges() {
  const tr = S.doc?.transcript;
  if (!tr) return false;
  const all = hist.versions(tr);
  return !hist.sameText(S.hasEdited ? S.segs : tr.segments, hist.textOf(tr, all[all.length - 1]));
}

function updateVersionChip() {
  const n = hist.currentVersion(S.doc?.transcript?.history);
  const dirty = unsavedChanges();
  const chip = $('#version-chip');
  chip.textContent = `v${n}${dirty ? '*' : ''}`;
  chip.title = dirty ? t('unsavedVersion') : t('historyTitle');
  $('#save-version').classList.toggle('primary', dirty);
}

const pad2 = (x) => String(x).padStart(2, '0');
const shortDate = (ms) => { const d = new Date(ms); return `${d.getDate()}.${d.getMonth() + 1}. ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

function sourceLabel(v) {
  if (v.source === 'restore') return t('histRestore', v.from ?? '?');
  const key = { original: 'histOriginal', edit: 'histEdit', ai: 'histAi', laptop: 'histLaptop', reset: 'histReset', phone: 'histPhone' }[v.source];
  return key ? t(key) : String(v.source ?? '');
}

/** "12 redova izmenjeno", with Serbian plural forms. */
function changedLabel(n) {
  const one = n % 10 === 1 && n % 100 !== 11;
  const few = n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14);
  return t(one ? 'histChanged1' : few ? 'histChanged2' : 'histChanged5', n);
}

function openHistory() {
  const tr = S.doc.transcript;
  const all = hist.versions(tr);
  const list = $('#history-list');
  list.replaceChildren();
  for (let i = all.length - 1; i >= 0; i--) {
    const v = all[i];
    const text = hist.textOf(tr, v);
    const parts = [`v${v.n}`];
    if (v.at) parts.push(shortDate(v.at));
    parts.push(sourceLabel(v));
    if (v.device === 'phone' || v.device === 'web') parts.push(t(v.device === 'phone' ? 'devPhone' : 'devWeb'));
    if (i > 0) {
      const n = hist.linesChanged(hist.textOf(tr, all[i - 1]), text);
      // a version that only marks who is talking is not "0 redova izmenjeno"
      const onlySpeakers = n === 0 && hist.speakersChanged(hist.textOf(tr, all[i - 1]), text) > 0;
      parts.push(n == null ? t('histResplit') : onlySpeakers ? t('histSpeakersOnly') : changedLabel(n));
    }
    const li = el('li', i === all.length - 1 ? 'hist-item current' : 'hist-item');
    const head = el('div', 'hist-head');
    head.append(el('span', 'hist-label', parts.join(' · ')));
    if (i === all.length - 1) head.append(el('span', 'badge', t('histCurrent')));
    else {
      const btn = el('button', 'btn small', t('histRestoreBtn'));
      btn.type = 'button';
      btn.addEventListener('click', () => restoreVersion(v.n));
      head.append(btn);
    }
    const det = el('details', 'hist-preview');
    det.append(el('summary', '', t('histShow')));
    det.addEventListener('toggle', () => {
      if (!det.open || det.querySelector('ol')) return;
      // What this version changed against the one before: removed words struck through, new ones bold.
      const pairs = hist.previewPairs(i > 0 ? hist.textOf(tr, all[i - 1]) : null, text);
      const ol = el('ol', 'hist-lines');
      let changed = 0;
      for (const { seg, old, shown, regrouped } of pairs) {
        const now = display(shown);
        const was = old == null ? null : display(old);
        // a split or joined line is a change too: its "¶" shows where a line now ends or no longer does
        const isChanged = was != null && (regrouped || was.trim().replace(/\s+/g, ' ') !== now.trim().replace(/\s+/g, ' '));
        if (isChanged) changed++;
        const row = el('li', isChanged ? 'changed' : 'same');
        row.append(hasAudio() ? clipButton(seg.start, seg.end, clock(seg.start)) : el('span', 'hist-time', clock(seg.start)));
        if (isChanged) {
          const body = el('span', 'diff');
          for (const w of ai.diff(was, now)) {
            body.append(el(w.kind === 'removed' ? 'del' : w.kind === 'added' ? 'ins' : 'span', '', w.text), document.createTextNode(' '));
          }
          row.append(body);
        } else row.append(document.createTextNode(now));
        ol.append(row);
      }
      // Only what changed against the previous version; v1 (nothing before it) shows its whole text.
      if (i > 0) {
        ol.classList.add('only-changed');
        if (changed === 0) {
          const onlySpeakers = hist.speakersChanged(hist.textOf(tr, all[i - 1]), text) > 0;
          det.append(el('p', 'muted hist-none', t(onlySpeakers ? 'histOnlySpeakers' : 'histNoTextChange')));
          return;
        }
      }
      det.append(ol);
    });
    li.append(head, det);
    list.append(li);
  }
  $('#dlg-history').showModal();
}

async function restoreVersion(n) {
  if (!(await confirmBox(t('histRestoreTitle', n), t('histRestoreText', n), t('histRestoreBtn')))) return;
  $('#dlg-history').close();
  commitEdit();
  const target = hist.restoreTarget(S.doc.transcript, n);
  if (target === undefined) return;
  S.hasEdited = target !== null;
  S.segs = (target ?? S.doc.transcript.segments).map(lineCopy);
  spk.ensureSpeakers(S.doc.transcript, S.segs); // speakers merged or removed since that version come back, unnamed
  recordVersion('restore', target, n);
  renderLines();
  await saveNow();
  flash(t('histRestored', n));
}

// ---------------- toolbar actions

/**
 * The page is Serbian (lang="sr"); an English transcript's lines and its AI request are marked English, so a screen
 * reader reads them with an English voice (WCAG 3.1.2, wcag-check 1 Dec 2026). A Serbian transcript's request stays
 * Serbian: its English instructions are a few lines above many Serbian ones, and a text box takes one language.
 */
function markLang() {
  const en = docLang() === 'en';
  for (const n of [$('#lines'), $('#ai-request-text')]) {
    if (en) n.lang = 'en';
    else n.removeAttribute('lang');
  }
}

/** The transcript as a bundle (docs/bundle-format.md), with its recording, for the phone or another browser. */
async function savePhoneBundle() {
  commitEdit();  // the bundle's transcript.json carries the history, with this session's typing in it
  const editedSegments = S.hasEdited ? S.segs.map(lineCopy) : null;
  const done = await exportDoc(S.doc, editedSegments);
  if (!done) return;
  flash(done);
  saveNow();
}

/**
 * Downloads [doc] as a bundle (docs/bundle-format.md), asking first whether to include the recording when there is
 * one. Returns the message to show, or null when cancelled. Used by the editor and by the saved list.
 */
async function exportDoc(doc, editedSegments, deliver = downloadBlob) {
  const tr = doc.transcript;
  let blob = doc.hasAudio ? await store.getAudio(doc.id) : null;
  if (blob) {
    // The second sync of a transcript the other side already has needs only the text: much smaller. A transcript
    // that came from the phone has its recording there, so that is the suggested choice for it.
    const fromPhone = tr.origin !== 'web';
    const pick = await choose(t('exportTitle'), t('exportText', mb(blob.size)), [
      { label: t('cancel'), value: null, cls: 'ghost' },
      { label: t('exportNoAudio'), value: 'text', cls: fromPhone ? 'primary' : '' },
      { label: t('exportWithAudio', mb(blob.size)), value: 'audio', cls: fromPhone ? '' : 'primary' },
    ]);
    if (pick === null) return null;
    if (pick === 'text') blob = null;
  }
  const audio = blob ? { name: audioEntry(blob.type, tr.sourceFile), data: new Uint8Array(await blob.arrayBuffer()) } : null;
  const { bytes, fileName, droppedVersions } = buildBundle({ transcript: tr, editedSegments, baseFingerprint: doc.baseFp, baseSegments: doc.baseSegs ?? null, audio });
  // "Izvezi" downloads; "Podeli" hands the package on (shareDoc)
  if (deliver !== downloadBlob) { await deliver(new Blob([bytes], { type: 'application/zip' }), fileName); return null; }
  downloadBlob(new Blob([bytes], { type: 'application/zip' }), fileName);
  const done = t(audio ? 'savedBundle' : 'savedBundleNoAudio', fileName);
  return droppedVersions ? `${done} ${t('bundleDroppedVersions', droppedVersions)}` : done;
}

/** "Sačuvaj kao…": a disclosure menu of the text formats. Escape or a click elsewhere closes it; arrows move. */
function wireSaveAs() {
  const btn = $('#save-as');
  const menu = $('#save-as-menu');
  const items = [...menu.querySelectorAll('[data-export]')];
  const close = (focus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    if (focus) btn.focus();
  };
  btn.addEventListener('click', () => {
    const open = menu.hidden;
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) items[0].focus();
  });
  for (const b of items) b.addEventListener('click', () => { close(true); exportAs(b.dataset.export); });
  menu.addEventListener('keydown', (e) => {
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.menu-wrap')) close(); });
  menu.addEventListener('focusout', (e) => { if (!e.relatedTarget?.closest?.('.menu-wrap')) close(); });
  // Safari does not focus a clicked button: the focused item would lose focus to nothing on mousedown, the menu
  // would close on that focusout and the click never arrive. Keeping the focus where it is avoids it (not tried in
  // Safari, 27 Nov 2026; harmless elsewhere).
  menu.addEventListener('mousedown', (e) => e.preventDefault());
}

/**
 * "Sačuvaj kao…" → this format: first the columns to include (time, speaker; the text always), remembered per format.
 * Subtitles always carry times, so there only the speaker is a choice; without speakers nothing is asked for them.
 */
const EXPORT_DEFAULTS = { docx: { time: false, speaker: true }, txt: { time: true, speaker: true }, srt: { time: true, speaker: true }, vtt: { time: true, speaker: true } };

function exportAs(kind) {
  const cols = { ...EXPORT_DEFAULTS[kind], ...(prefs.exportCols?.[kind] ?? {}) };
  const hasSpeakers = spk.speakerList(S.doc.transcript).length > 0;
  const subtitles = kind === 'srt' || kind === 'vtt';
  const d = $('#dlg-export');
  $('#export-title').textContent = t('exportTitleOf', { docx: 'Word (.docx)', txt: t('exportTxt'), srt: t('exportSrt'), vtt: t('exportVtt') }[kind]);
  const time = $('#ex-time');
  const who = $('#ex-speaker');
  time.checked = subtitles || cols.time;
  time.disabled = subtitles;
  $('#ex-time-note').hidden = !subtitles;
  who.checked = hasSpeakers && cols.speaker;
  $('#ex-speaker-field').hidden = !hasSpeakers;
  $('#ex-go').onclick = () => {
    // With no speakers the box is hidden and unticked: saving that switched the column off for the next transcript
    // that has them. Keep what was remembered.
    prefs.exportCols = { ...(prefs.exportCols ?? {}), [kind]: { time: time.checked, speaker: hasSpeakers ? who.checked : cols.speaker } };
    savePrefs();
    d.close();
    writeExport(kind, { time: time.checked, speaker: hasSpeakers && who.checked });
  };
  d.showModal();
  $('#ex-go').focus();
}

/**
 * A transcript as a file in one of the "Sačuvaj kao…" formats: {blob, name}. [segs] are the lines as shown (the editor
 * passes its own); without them, the stored lines in the transcript's script setting (the saved list's "Podeli").
 */
function exportFile(doc, kind, cols, segs = null) {
  const tr = doc.transcript;
  const lang = tr.language || 'sr';
  segs ??= (tr.editedSegments ?? tr.segments ?? []).map((s) => ({ ...s, text: display(s.text, lang) }));
  const base = baseName(doc.title);
  const nameOf = (s) => (cols.speaker && s.speaker ? spk.labelOf(tr, s.speaker, (n) => t('speakerN', n)) : '');
  const text = (body, ext, type = 'text/plain') => ({ blob: new Blob([body], { type: `${type};charset=utf-8` }), name: `${base}.${ext}` });
  if (kind === 'docx') {
    // No times, no tag marks, the script as shown. With a column besides the text, the text is a table of the chosen
    // columns: one row per line with the time, else one row per run of a speaker's lines.
    const subtitle = callLine(tr) || [tr.createdAt ? new Date(tr.createdAt).toLocaleString('sr-Latn') : '', doc.durationMs ? clock(doc.durationMs) : ''].filter(Boolean).join(' · ');
    let table = null;
    if (cols.time || cols.speaker) {
      const head = [...(cols.time ? [t('colTime')] : []), ...(cols.speaker ? [t('colSpeaker')] : []), t('colText')];
      const widths = [...(cols.time ? [1250] : []), ...(cols.speaker ? [1900] : []), null]; // 1250: "Vreme" and 1:05:12 on one line
      const rows = cols.time
        ? segs.map((s) => [clock(s.start), ...(cols.speaker ? [nameOf(s)] : []), s.text])
        : spk.runs(segs).flatMap((r) => (r.speaker ? [[nameOf(r.lines[0]), r.lines.map((s) => s.text).join(' ')]] : r.lines.map((s) => ['', s.text])));
      table = { head, widths, rows };
    }
    const bytes = toDocx({ title: doc.title, subtitle, paragraphs: segs.map((s) => s.text), table, lang: docxLang(lang, prefs.latin) });
    return { blob: new Blob([bytes], { type: DOCX_TYPE }), name: `${base}.docx` };
  }
  if (kind === 'txt') return text(toTxt(segs, { header: [doc.title, callLine(tr)].filter(Boolean).join(' · '), tags: tagsIn(tr), nameOf, times: cols.time }), 'txt');
  if (kind === 'srt') return text(toSrt(segs, { nameOf }), 'srt', 'application/x-subrip');
  return text(toVtt(segs, { nameOf }), 'vtt', 'text/vtt');
}

function writeExport(kind, cols) {
  const { blob, name } = exportFile(S.doc, kind, cols, displayedSegs());
  downloadBlob(blob, name);
}

// ------------------------------------------------------------------ "Podeli" (share.js)

/**
 * Hands [file] on: the system's share window where the browser has one; else (Chrome on Linux), or when the browser
 * wants a fresh click, a choice of "Podeli…", "Kopiraj tekst" ([text], when there is one) and "Sačuvaj fajl".
 * When the browser refuses the file itself (Chrome on Android with a .docx or a .zip, 2 Dec 2026), or the second try
 * fails too, the choice is "Kopiraj tekst" and "Sačuvaj fajl" only, saying the browser does not share this file.
 */
async function offerFile(file, { title = file.name, text = '' } = {}) {
  const msg = $('#start-msg');
  try {
    let result = await shareFile(file, { title });
    for (let tries = 1; ; tries++) {
      if (result === 'shared' || result === 'cancelled') return;
      const can = result === 'expired' && tries === 1;           // one fresh-click retry, never a loop of them
      const why = can ? 'shareReady' : result === 'unsupported' ? 'shareNoSystem' : 'shareRefused';
      const pick = await choose(t('shareTitle', title), t(why, file.name), [
        { label: t('cancel'), value: null, cls: 'ghost' },
        ...(text ? [{ label: t('shareCopy'), value: 'copy' }] : []),
        { label: t('shareSave'), value: 'save', cls: can ? '' : 'primary' },
        ...(can ? [{ label: t('shareSystem'), value: 'share', cls: 'primary' }] : []),
      ]);
      if (pick !== 'share') { await deliverPick(pick); return; }
      result = await shareFile(file, { title });
    }
  } catch (e) {
    console.error(e);
    showMsg(msg, t('shareFailed', e?.message || String(e)), true);
  }

  async function deliverPick(pick) {
    if (pick === 'save') { downloadBlob(file, file.name); showMsg(msg, t('shareSaved', file.name)); }
    else if (pick === 'copy') {
      await navigator.clipboard.writeText(text);
      showMsg(msg, t('shareCopied'));
    }
  }
}

/**
 * A transcript's recording as an MP3 Blob: [audio] itself when its bytes are an MP3 (share.js isMp3File), else
 * decoded and encoded in the MP3 worker, with "Pravim MP3… n%" in the start message; null (and a message) when that
 * fails, saying so when it failed for want of the network (the MP3 modules are loaded on demand, not in the SHELL).
 */
async function recordingMp3(audio) {
  const msg = $('#start-msg');
  try {
    if (await isMp3File(audio)) return audio;
    showMsg(msg, t('artMp3Busy', 0));
    // 2 Dec 2026 (review): one full copy of the audio at a time where we can. A 60 min recording is 230 MB as
    // Float32 pcm and 115 MB as WAV; the pcm is let go once the WAV is made, and the WAV's buffer goes to the worker
    // as it is (transferred), not through a Blob and its arrayBuffer copy.
    let pcm = await asr.decodeAudio(audio);
    const wav = wavBytes(pcm, SAMPLE_RATE);
    pcm = null;
    const { encodeInWorker } = await import('./mp3.js');
    const job = encodeInWorker({ arrayBuffer: async () => wav.buffer }, {
      makeWorker: () => new Worker(new URL('./mp3-worker.js', import.meta.url), { type: 'module' }),
      onProgress: (f) => showMsg(msg, t('artMp3Busy', Math.floor(f * 100))),
    });
    const mp3 = await job.promise;
    showMsg(msg, '');
    return mp3;
  } catch (e) {
    console.warn(e);
    const own = ['badWav', 'empty', 'encode'].includes(e?.kind); // the encoder's own failures (as article-view.js MP3_OWN)
    showMsg(msg, t(navigator.onLine === false && !own ? 'shareMp3Offline' : 'shareMp3Failed'), true);
    return null;
  }
}

let shareBusy = false; // one "Podeli" at a time: a second tap while an MP3 is being made would start another encode

/** "Podeli" on a saved transcript ([b], its button): which file, then offerFile. */
async function shareDoc(d, b) {
  if (shareBusy) return;
  shareBusy = true;
  if (b) b.disabled = true;
  try {
    await shareDocNow(d);
  } catch (e) {
    console.error(e);
    showMsg($('#start-msg'), t('shareFailed', e?.message || String(e)), true);
  } finally {
    shareBusy = false;
    if (b) b.disabled = false;
  }
}

async function shareDocNow(d) {
  // 2 Dec 2026: the recording on its own as well (Chrome on Android shares neither the .zip it was otherwise only in
  // nor, usefully, an .m4a or .webm: Viber showed those as a video with "Download error"), always as an MP3: one
  // that is an MP3 already as it is, any other decoded (16 kHz mono, as for Whisper) and encoded as the articles' MP3
  const audio = d.hasAudio ? await store.getAudio(d.id).catch(() => null) : null;
  const kind = await choose(t('shareTitle', d.title || d.id), t('shareWhat'), [
    { label: t('cancel'), value: null, cls: 'ghost' },
    { label: t('shareTxt'), value: 'txt', cls: 'primary' },
    { label: t('shareDocx'), value: 'docx' },
    ...(audio ? [{ label: t('shareAudio'), value: 'audio' }] : []),
    { label: t('sharePack'), value: 'zip' },
  ]);
  if (!kind) return;
  // the plain text goes along for "Kopiraj tekst", whatever the file is
  const plain = await new Response(exportFile(d, 'txt', { time: false, speaker: true }).blob).text();
  if (kind === 'audio') {
    const mp3 = await recordingMp3(audio);
    if (mp3) await offerFile(new File([mp3], `${baseName(d.title)}.mp3`, { type: 'audio/mpeg' }), { title: d.title, text: plain });
    return;
  }
  if (kind === 'zip') {
    await exportDoc(d, d.transcript.editedSegments ?? null, (blob, name) => offerFile(new File([blob], name, { type: blob.type }), { title: d.title, text: plain }));
    return;
  }
  const cols = prefs.exportCols?.[kind] ?? { time: false, speaker: true };
  const { blob, name } = exportFile(d, kind, { time: !!cols.time, speaker: cols.speaker !== false });
  await offerFile(new File([blob], name, { type: blob.type }), { title: d.title, text: plain });
}

async function revert() {
  if (!(await confirmBox(t('revertTitle'), t('revertText'), t('revert')))) return;
  commitEdit();
  S.hasEdited = false;
  S.segs = S.doc.transcript.segments.map(lineCopy);
  recordVersion('reset', null);
  renderLines();
  await saveNow();
  flash(t('revertDone'));
}

// ---------------- AI round trip

function aiRequest() {
  const shown = displayedSegs();
  if (shown.length === 0) { flash(t('aiNothing'), true); return; }
  const base = baseName(S.doc.title);
  const text = ai.request(shown, ai.mostlyLatin(shown.map((s) => s.text)), base, { lang: docLang() });
  $('#ai-request-text').value = text;
  markLang();
  $('#ai-request-note').textContent = t('aiRequestText', ai.answerFileName(base));
  showMsg($('#ai-request-msg'), '');
  updateGeminiButton();
  $('#dlg-ai-request').showModal();
}

// ---------------- Gemini with the user's own key

/** The running send's AbortController, or null. */
let gemAbort = null;

function updateGeminiButton() {
  const g = gemini.loadSettings();
  const b = $('#ai-gemini');
  b.hidden = !g;
  if (g && !gemAbort) b.textContent = `${t('gemSend')} (${g.model})`;
}

function gemMessage(e, model) {
  if (e instanceof gemini.GeminiError) {
    if (e.code === 'gemNoModel') return `${t('gemNoModel', model)} (${e.detail})`;
    // Google's text for these is long (a list of every quota); ours says it all.
    if (e.code === 'gemNotInTier') return t('gemNotInTier', model);
    if (e.code === 'gemQuotaDay') return t('gemQuotaDay', model);
    if (e.code === 'gemBusy') return t('gemBusy');
    if (e.code === 'gemNetwork' || e.code === 'gemFailed' || e.code === 'gemBlocked') return t(e.code, e.detail);
    // Google's own words after ours: which limit, which error.
    return e.detail ? `${t(e.code)} (${e.detail})` : t(e.code);
  }
  return t('gemFailed', e?.message || String(e));
}

async function aiGemini() {
  if (gemAbort) { gemAbort.abort(); return; }
  const g = gemini.loadSettings();
  if (!g) { openSettings(); return; }
  const shown = displayedSegs();
  if (shown.length === 0) { flash(t('aiNothing'), true); return; }
  // one request, or more when a long answer needs rounds (gemini.correct): the question says "oko" (about)
  if (!(await gemLimitOk({ requests: 1 }))) return;
  const sent = ai.lines(shown);
  const n = sent.length;
  const prompt = ai.request(shown, ai.mostlyLatin(shown.map((s) => s.text)), baseName(S.doc.title), { direct: true, lang: docLang() });
  const msg = $('#ai-request-msg');
  const btn = $('#ai-gemini');
  gemAbort = new AbortController();
  btn.textContent = t('gemCancel');
  $('#ai-copy').disabled = true;
  $('#ai-download').disabled = true;
  const t0 = Date.now();
  let round = 1;
  let waitUntil = 0;
  let waitWhy = 'gemQuota';
  const tick = () => {
    const left = Math.ceil((waitUntil - Date.now()) / 1000);
    showMsg(msg, left > 0 ? t(waitWhy === 'gemBusy' ? 'gemBusyWaiting' : 'gemWaiting', left)
      : t(round === 1 ? 'gemSending' : 'gemSendingRound', round === 1 ? g.model : round, Math.round((Date.now() - t0) / 1000)));
  };
  tick();
  const timer = setInterval(tick, 1000);
  const docId = S.doc.id;
  let answer = null;
  try {
    answer = await gemini.correct(g.key, g.model, prompt, (all) => {
      const a = ai.parseAnswer(all, sent);
      return a.type === 'ok' ? a.continueFrom : null;
    }, {
      signal: gemAbort.signal,
      onRound: (r) => { round = r; tick(); },
      onSend: () => usage.record('text'),
      onWait: (ms, why) => { waitUntil = Date.now() + ms; waitWhy = why; tick(); },
      idOf: (from) => ai.id(from - 1, n),
    });
  } catch (e) {
    console.error(e);
    showMsg(msg, e?.name === 'AbortError' ? t('gemCancelled') : gemMessage(e, g.model), e?.name !== 'AbortError');
  } finally {
    clearInterval(timer);
    gemAbort = null;
    $('#ai-copy').disabled = false;
    $('#ai-download').disabled = false;
    updateGeminiButton();
  }
  if (answer == null || S.doc?.id !== docId) return;
  // The answer goes through the same check and review as a pasted one.
  $('#dlg-ai-request').close();
  aiOpenImport();
  $('#ai-answer').value = answer;
  aiCheck(answer);
}

function fillModels(models, selected) {
  const sel = $('#gem-model');
  sel.replaceChildren();
  const list = models.length ? models : [{ id: selected, label: selected }];
  for (const m of list) {
    const o = el('option', '', m.label);
    o.value = m.id;
    sel.append(o);
  }
  sel.value = list.some((m) => m.id === selected) ? selected : list[0].id;
}

/** The Gemini usage table and limits in Podešavanja (usage.js). */
function renderUsage() {
  renderUsageTable();
  renderLimits();
}

function renderLimits() {
  const l = usage.loadLimits();
  $('#use-limit-req').value = l.requests ?? '';
  $('#use-limit-min').value = l.minutes ?? '';
}

function renderUsageTable() {
  const day = usage.today();
  const month = usage.thisMonth();
  const cell = (u) => t('useCell', u.requests, usage.audioText(u.audioSec));
  const row = (label, a, b, cls = '') => {
    const tr = el('tr', cls);
    tr.append(el('td', '', label), el('td', '', cell(a)), el('td', '', cell(b)));
    return tr;
  };
  $('#use-rows').replaceChildren(...usage.KINDS.map((k) => row(t(`useKind_${k}`), day.byKind[k], month.byKind[k])),
    row(t('useAll'), day, month, 'use-all'));
  const reset = nextReset(new Date()).toLocaleTimeString('sr-Latn', { hour: '2-digit', minute: '2-digit' });
  $('#use-note').textContent = t('useNote', reset);
}

/**
 * Podešavanja's tab (1 Dec 2026, in tabs instead of one long dialog): 'general', 'gemini' or 'usage'. The last one
 * chosen opens again, except without a key: every caller that opens Podešavanja then wants the key typed.
 */
const SET = { tab: 'general' };
function showSetTab(name, focus = false) {
  SET.tab = ['general', 'gemini', 'usage'].includes(name) ? name : 'general';
  $('#dlg-settings').dataset.tab = SET.tab;
  for (const b of document.querySelectorAll('.set-tab')) {
    const on = b.dataset.tab === SET.tab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
    $(`#set-panel-${b.dataset.tab}`).hidden = !on;
    if (on && focus) b.focus();
  }
}

function wireSetTabs() {
  const tabs = [...document.querySelectorAll('.set-tab')];
  for (const b of tabs) {
    b.addEventListener('click', () => showSetTab(b.dataset.tab));
    b.addEventListener('keydown', (e) => {
      const k = tabs.indexOf(b);
      const to = e.key === 'ArrowRight' ? tabs[(k + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(k - 1 + tabs.length) % tabs.length]
        : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : null;
      if (!to) return;
      e.preventDefault();
      showSetTab(to.dataset.tab, true);
    });
  }
}

function openSettings() {
  renderUsage();
  const g = gemini.loadSettings();
  showSetTab(g ? SET.tab : 'gemini');
  const key = $('#gem-key');
  key.value = '';
  key.placeholder = g ? t('gemKeySaved', gemini.maskKey(g.key)) : t('gemKeyPlaceholder');
  fillModels(g?.models ?? [], g?.model ?? gemini.DEFAULT_MODEL);
  $('#gem-model').disabled = !g;
  $('#gem-clear').hidden = !g;
  showMsg($('#gem-msg'), '');
  if (ASR.ok) updateModelLine();
  $('#dlg-settings').showModal();
  // The key's models can change (new ones, a different tier): refresh the list quietly, keeping the choice.
  if (g) {
    gemini.listModels(g.key).then((models) => {
      const now = gemini.loadSettings();
      if (!models.length || !now || now.key !== g.key || !$('#dlg-settings').open) return;
      const model = models.some((m) => m.id === now.model) ? now.model : models[0].id;
      gemini.saveSettings({ key: now.key, model, models });
      fillModels(models, model);
    }).catch(() => { /* the saved list stays */ });
  }
}

async function saveGemini() {
  const msg = $('#gem-msg');
  const saved = gemini.loadSettings();
  const key = $('#gem-key').value.trim() || saved?.key || '';
  if (!key) { showMsg(msg, t('gemNoKeyTyped'), true); return; }
  showMsg(msg, t('gemChecking'));
  $('#gem-save').disabled = true;
  try {
    const models = await gemini.listModels(key);
    if (!models.length) { showMsg(msg, t('gemNoModels'), true); return; }
    const wanted = $('#gem-model').disabled ? (saved?.model ?? gemini.DEFAULT_MODEL) : $('#gem-model').value;
    fillModels(models, models.some((m) => m.id === wanted) ? wanted : models[0].id);
    const model = $('#gem-model').value;
    gemini.saveSettings({ key, model, models });
    $('#gem-key').value = '';
    $('#gem-key').placeholder = t('gemKeySaved', gemini.maskKey(key));
    $('#gem-model').disabled = false;
    $('#gem-clear').hidden = false;
    syncEngine();
    showMsg(msg, t('gemSaved', model));
  } catch (e) {
    console.error(e);
    showMsg(msg, gemMessage(e, ''), true);
  } finally {
    $('#gem-save').disabled = false;
  }
}

function clearGemini() {
  gemini.clearSettings();
  syncEngine();
  openSettings();
  showMsg($('#gem-msg'), t('gemCleared'));
}

async function aiCopy() {
  const ta = $('#ai-request-text');
  try {
    await navigator.clipboard.writeText(ta.value);
    showMsg($('#ai-request-msg'), t('copied'));
  } catch {
    ta.focus();
    ta.select();
    showMsg($('#ai-request-msg'), t('copyFailed'), true);
  }
}

function aiOpenImport() {
  $('#ai-answer').value = '';
  showMsg($('#ai-import-msg'), '');
  $('#dlg-ai-import').showModal();
}

function aiCheck(answer) {
  const msg = $('#ai-import-msg');
  if (!answer.trim()) { showMsg(msg, t('aiEmpty'), true); return; }
  const sent = ai.lines(displayedSegs());
  const n = sent.length;
  const a = ai.parseAnswer(answer, sent);
  if (a.type === 'mismatch') {
    if (a.unrelated) { showMsg(msg, t('aiUnrelated'), true); return; }
    const all = [...a.missing, ...a.duplicate, ...a.unknown];
    const ids = all.slice(0, 5).map((x) => ai.id(x - 1, n)).join(', ') + (all.length > 5 ? '…' : '');
    showMsg(msg, t('aiMismatch', a.found, n, ids), true);
    return;
  }
  if (a.changes.length === 0) {
    const note = a.continueFrom != null ? `. ${t('aiPartial', n - a.missing.length, n, ai.id(a.continueFrom - 1, n))}` : '';
    showMsg(msg, t('aiNoChanges') + note, a.continueFrom != null);
    return;
  }
  $('#dlg-ai-import').close();
  openReview({ sent, changes: a.changes, missing: a.missing, continueFrom: a.continueFrom });
}

async function aiFile(file) {
  const msg = $('#ai-import-msg');
  if (file.size > MAX_AI_ANSWER_BYTES) { showMsg(msg, t('errRead', t('aiFileTooLarge')), true); return; }
  const text = await file.text();
  $('#ai-answer').value = text;
  aiCheck(text);
}

function openReview(r) {
  S.review = { ...r, checked: new Set(r.changes.map((c) => c.index)) };
  const n = r.sent.length;
  const unsure = r.changes.filter((c) => c.doubtful).length;
  const big = r.changes.filter((c) => c.rewritten).length;
  $('#review-summary').textContent = t('aiSummary', r.changes.length, unsure, big);
  const covered = n - r.missing.length;
  $('#review-coverage').textContent = t('aiCoverage', covered, n);
  const prog = $('#review-progress');
  prog.max = Math.max(1, n);
  prog.value = covered;
  const partial = $('#review-partial');
  if (r.continueFrom != null) showMsg(partial, t('aiPartial', covered, n, ai.id(r.continueFrom - 1, n)));
  else showMsg(partial, '');
  const list = $('#review-list');
  list.replaceChildren();
  for (const c of r.changes) {
    const li = el('li', 'change');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = true;
    box.setAttribute('aria-label', t('aiAcceptLine', ai.id(c.index, n)));
    box.addEventListener('change', () => {
      if (box.checked) S.review.checked.add(c.index); else S.review.checked.delete(c.index);
      updateApply();
    });
    const head = el('div', 'change-head');
    const seg = S.segs[c.index];
    const label = `${ai.id(c.index, n)} · ${clock(seg ? seg.start : 0)}`;
    if (seg && hasAudio()) head.append(box, clipButton(seg.start, seg.end, label));
    else head.append(box, el('span', 'ltime', label));
    if (c.doubtful) head.append(el('span', 'badge unsure', t('aiUnsure')));
    if (c.rewritten) head.append(el('span', 'badge big', t('aiBig')));
    const body = el('p', 'diff');
    for (const w of ai.diff(c.old, c.new)) {
      const cls = w.kind === 'removed' ? 'del' : w.kind === 'added' ? 'ins' : 'same';
      const span = el(w.kind === 'removed' ? 'del' : w.kind === 'added' ? 'ins' : 'span', cls, w.text);
      if (/\[\?/.test(w.text)) span.classList.add('doubt');
      body.append(span, document.createTextNode(' '));
    }
    const bodyLabel = el('label', 'change-body');
    bodyLabel.append(body);
    li.append(head, bodyLabel);
    bodyLabel.addEventListener('click', () => { box.checked = !box.checked; box.dispatchEvent(new Event('change')); });
    list.append(li);
  }
  updateApply();
  $('#dlg-ai-review').showModal();
}

function updateApply() {
  const n = S.review ? S.review.checked.size : 0;
  const b = $('#review-apply');
  b.textContent = t('aiApply', n);
  b.disabled = n === 0;
}

function reviewSelect(all) {
  if (!S.review) return;
  S.review.checked = new Set(all ? S.review.changes.map((c) => c.index) : []);
  for (const box of document.querySelectorAll('#review-list input[type=checkbox]')) box.checked = all;
  updateApply();
}

async function reviewApply() {
  const r = S.review;
  if (!r) return;
  $('#dlg-ai-review').close();
  S.review = null;
  if (r.checked.size === 0) return;
  const now = ai.lines(displayedSegs());
  if (now.length !== r.sent.length || now.some((x, i) => x !== r.sent[i])) { flash(t('aiChanged'), true); return; }
  commitEdit();  // typing before the AI answer stays its own version
  let count = 0;
  for (const c of r.changes) {
    if (!r.checked.has(c.index)) continue;
    S.segs[c.index] = { ...S.segs[c.index], text: c.applied };
    count++;
  }
  S.hasEdited = true;
  recordVersion('ai', segsCopy());
  renderLines();
  await saveNow();
  flash(t('aiApplied', count));
}

// ---------------- script toggle

function updateScriptButtons() {
  const on = scriptApplies();
  for (const [sel, pressed] of [['#script-lat', prefs.latin], ['#script-cyr', !prefs.latin]]) {
    const b = $(sel);
    b.classList.toggle('on', on && pressed);
    b.setAttribute('aria-pressed', String(on && pressed));
    b.disabled = !on;
    b.title = on ? '' : t('scriptSerbianOnly');
  }
}

function setLatin(on) {
  if (prefs.latin === on) return;
  prefs.latin = on;
  savePrefs();
  updateScriptButtons();
  if (!S.doc) return;
  // The view stays where it is: the first line on screen keeps its place. It used to jump to the line last worked
  // in (S.focused is remembered after the cursor leaves it), wherever the user had scrolled to since.
  const top = ($('.player')?.getBoundingClientRect().bottom ?? 0);
  const rows = [...$('#lines').children];
  const first = rows.findIndex((r) => r.getBoundingClientRect().bottom > top);
  renderLines(-1, -1, first);
}

// ------------------------------------------------------------------ global keys

function moveLine(delta) {
  if (!S.segs.length) return; // a silent recording opens with no lines
  const from = S.focused >= 0 ? S.focused : Math.max(0, S.current);
  const i = Math.max(0, Math.min(S.segs.length - 1, from + delta));
  focusLine(i);
  S.focused = i;
  if (hasAudio()) audioEl().currentTime = S.segs[i].start / 1000;
  updateTime();
}

function onGlobalKey(e) {
  if (!S.doc || $('#editor').hidden) return;
  if (document.querySelector('dialog[open]')) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && (e.key === 's' || e.key === 'S')) { e.preventDefault(); saveVersion(); return; }
  if ((mod && (e.code === 'Space' || e.key === ' ')) || (e.key === 'Escape' && !mod)) { e.preventDefault(); togglePlay(); return; }
  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); moveLine(e.key === 'ArrowUp' ? -1 : 1); return; }
  if (e.altKey && !mod && (e.key === 'g' || e.key === 'G')) { e.preventDefault(); gemLine(); return; }
  if (mod && (e.key === 'r' || e.key === 'R') && !e.shiftKey) {
    e.preventDefault();
    const i = S.focused >= 0 ? S.focused : S.current;
    if (i >= 0) playFrom(i);
  }
}

// ---------------- one line through Gemini's speech-to-text (gemini-live.js)

/** The open recording as 16 kHz mono samples, decoded on first use and kept while this transcript stays open. */
async function docPcm() {
  const id = S.doc.id;
  if (S.pcm?.id === id) return S.pcm.data;
  const data = await asr.decodeAudio(await store.getAudio(id));
  S.pcm = { id, data };
  return data;
}

/**
 * A short message under line [i]'s text, where the eye is; an empty text removes it. Gone after 6 s, unless it is
 * a warning or [keep] is set (work in progress: it stays until the next message replaces it).
 */
function lineMsg(i, text, warn = false, keep = false) {
  const row = rowOf(i);
  if (!row) return;
  let m = row.querySelector('.lmsg');
  if (!text) { m?.remove(); return; }
  if (!m) {
    m = el('span', 'lmsg');
    m.setAttribute('role', 'status');
    row.append(m);
  }
  m.textContent = text;
  m.classList.toggle('warn', warn);
  clearTimeout(m._timer);
  if (!warn && !keep) m._timer = setTimeout(() => m.remove(), 6000);
}

// ---------------- Gemini: one line at a time, many in a queue

/**
 * The lines sent to Gemini ("G"), heard one after another on one connection, while the editor stays usable (the
 * user's wish, 28 Nov 2026). Each answer is kept with its transcript as a suggestion (gemqueue.js) and the line's
 * G turns into G● until it is reviewed. The queue itself lives only in this page: a reload ends it.
 * [items]: {docId, start, end, base, lang}; the first is being heard while [busy] is set. [failed]: key → reason.
 */
const GQ = { items: [], busy: false, running: false, failed: new Map(), session: null, pcm: null, pausedUntil: 0, idleTimer: 0 };
const gqKey = (docId, x) => `${docId}|${x.start}|${x.end}`;
// 28 Nov 2026: past Google's tokens a minute the queue waits this long and tries the line again, once.
const GEM_QUOTA_PAUSE_MS = 60000;
// an idle connection is closed after this long; a new G opens another
const GEM_IDLE_CLOSE_MS = 20000;

/** Line [i]'s Gemini state: 'busy' (heard now), 'wait' (queued), 'ready' (a suggestion), 'fail' or ''. */
function gemState(i) {
  const seg = S.segs[i];
  if (!S.doc || !seg) return '';
  const k = gqKey(S.doc.id, seg);
  const at = GQ.items.findIndex((x) => gqKey(x.docId, x) === k);
  if (at === 0 && GQ.busy) return 'busy';
  if (at >= 0) return 'wait';
  if (suggestionsOf(S.doc).some((x) => sameLine(x, seg))) return 'ready';
  return GQ.failed.has(k) ? 'fail' : '';
}

/** Line [i]'s G button as its state. */
function paintGem(i, btn = rowOf(i)?.querySelector('.lgem')) {
  if (!btn) return;
  const st = gemState(i);
  btn.textContent = { busy: 'G…', wait: 'G·', ready: 'G●', fail: 'G!' }[st] ?? 'G';
  btn.className = `ljoin lgem${st ? ` ${st}` : ''}`;
  const at = clock(S.segs[i].start);
  const why = st === 'fail' ? GQ.failed.get(gqKey(S.doc.id, S.segs[i])) : '';
  btn.title = st ? t(`gemState_${st}`, why) : t('gemLineHint');
  btn.setAttribute('aria-label', st ? `${t(`gemState_${st}`, why)} (${at})` : t('gemLineOf', at));
}

/** The line of the open transcript that [x] is about (by its times: its text may have changed), repainted. */
function paintItem(x) {
  if (S.doc?.id !== x.docId) return;
  const i = S.segs.findIndex((s) => s.start === x.start && s.end === x.end);
  if (i >= 0) paintGem(i);
}

/**
 * Line [i] was typed in: a suggestion or a failure for its old text goes, and so does its place in the queue (a
 * line being heard right now is let finish; its answer is then dropped as the text no longer matches).
 */
function gemEdited(i) {
  const seg = S.segs[i];
  const k = gqKey(S.doc.id, seg);
  const had = GQ.failed.delete(k);
  const before = GQ.items.length;
  GQ.items = GQ.items.filter((x, at) => (at === 0 && GQ.busy) || gqKey(x.docId, x) !== k);
  if (suggestionsOf(S.doc).length) pruneSuggestions();
  else if (had || before !== GQ.items.length) updateGemCount();
  paintGem(i);
}

/** "Gemini: čeka 2 · spremno 3 ›" in the player bar, for the open transcript; hidden when there is nothing. */
function updateGemCount() {
  const b = $('#gem-count');
  if (!b) return;
  const id = S.doc?.id;
  const wait = id == null ? 0 : GQ.items.filter((x) => x.docId === id).length;
  const ready = id == null ? 0 : suggestionsOf(S.doc).length;
  b.hidden = !wait && !ready;
  const paused = GQ.pausedUntil > Date.now() && wait;
  b.textContent = paused ? t('gemCountPaused', wait, ready) : !ready ? t('gemCountWait', wait) : wait ? t('gemCount', wait, ready) : t('gemCountReady', ready);
  b.disabled = !ready;
}

/** Suggestions whose lines were edited, split or joined go (and are saved so); the marks and the counter follow. */
function pruneSuggestions() {
  if (!S.doc) return;
  const kept = pruned(suggestionsOf(S.doc), S.segs);
  if (kept) { S.doc.gemSuggest = kept; saveNow(); }
  updateGemCount();
}

/** The samples of transcript [id]: the open one's are kept (docPcm), another's decoded once for the queue. */
async function pcmOf(id) {
  if (S.doc?.id === id) return docPcm();
  if (GQ.pcm?.id === id) return GQ.pcm.data;
  const data = await asr.decodeAudio(await store.getAudio(id));
  GQ.pcm = { id, data };
  return data;
}

/**
 * The samples of line [i] of [segs] to hear (clipBounds: a margin that stops at its neighbours), then half a second
 * of silence so the last word is not cut off.
 */
function lineClip(all, segs, i) {
  const [a, b] = clipBounds(segs, i);
  const from = Math.max(0, Math.floor((a / 1000) * SAMPLE_RATE));
  const to = Math.min(all.length, Math.ceil((b / 1000) * SAMPLE_RATE));
  const pcm = new Float32Array(Math.max(0, to - from) + SAMPLE_RATE / 2);
  pcm.set(all.subarray(from, to));
  return pcm;
}

/** The transcript of [id] and its lines as they are now: the open one from the editor, another from storage. */
async function docNow(id) {
  if (S.doc?.id === id) return { doc: S.doc, segs: S.segs, open: true };
  const doc = await store.getDoc(id);
  return doc ? { doc, segs: effective(doc.transcript), open: false } : null;
}

/**
 * Hears queued line [x] and keeps what came back. Returns 'ready', 'same' (Gemini heard what is written), 'gone'
 * (the line or its transcript changed or went meanwhile) or throws.
 */
async function hearQueued(x, key) {
  const before = await docNow(x.docId);
  const at = before ? findLine(before.segs, x) : -1;
  if (at < 0) return 'gone';
  const pcm = lineClip(await pcmOf(x.docId), before.segs, at);
  if (!GQ.session || GQ.session.key !== key || GQ.session.lang !== x.lang) {
    GQ.session?.close();
    GQ.session = new LiveSession(key, { lang: x.lang });
  }
  usage.record('line', { audioSec: pcm.length / SAMPLE_RATE });
  let heard = tidyHeard(await GQ.session.hear(pcm));
  const now = await docNow(x.docId);
  if (!now || findLine(now.segs, x) < 0) return 'gone';
  if (!heard) throw new Error(t('gemLineEmpty'));
  // stored in the script the transcript is written in, as the AI correction asks for
  if (x.lang !== 'en') heard = ai.mostlyLatin(now.segs.map((s) => s.text)) ? toLatin(heard) : toCyrillic(heard);
  const same = (v) => v.trim().replace(/\s+/g, ' ');
  if (same(heard) === same(x.base)) return 'same';
  now.doc.gemSuggest = withSuggestion(suggestionsOf(now.doc), { start: x.start, end: x.end, base: x.base, heard });
  if (now.open) await saveNow();
  else { now.doc.savedAt = Date.now(); await store.putDoc(now.doc); }
  return 'ready';
}

/** Works through the queue, one line at a time; started by every G, a no-op while it runs. */
async function pumpGem() {
  if (GQ.running) return;
  GQ.running = true;
  clearTimeout(GQ.idleTimer);
  try {
    while (GQ.items.length) {
      const x = GQ.items[0];
      const g = gemini.loadSettings();
      if (!g) { // the key was removed meanwhile: what waits cannot be heard
        for (const y of GQ.items.splice(0)) { GQ.failed.set(gqKey(y.docId, y), t('gemNoKey')); paintItem(y); }
        break;
      }
      GQ.busy = true;
      paintItem(x);
      updateGemCount();
      let outcome;
      try {
        outcome = await hearQueued(x, g.key);
        GQ.session?.close(); // the next line gets a connection of its own (gemini-live.js)
      } catch (e) {
        console.error(e);
        GQ.session?.close();
        GQ.session = null;
        if (isQuota(e) && !x.retried) {
          // too much at once for the free tier: wait, then the same line once more
          x.retried = true;
          GQ.busy = false;
          GQ.pausedUntil = Date.now() + GEM_QUOTA_PAUSE_MS;
          paintItem(x);
          updateGemCount();
          while (Date.now() < GQ.pausedUntil && GQ.items.includes(x)) await new Promise((r) => setTimeout(r, 500));
          GQ.pausedUntil = 0;
          continue;
        }
        outcome = { fail: e?.message || String(e) };
      }
      const at = GQ.items.indexOf(x);
      if (at >= 0) GQ.items.splice(at, 1);
      GQ.busy = false;
      const k = gqKey(x.docId, x);
      if (outcome?.fail) GQ.failed.set(k, outcome.fail);
      else GQ.failed.delete(k);
      paintItem(x);
      updateGemCount();
      if (S.doc?.id === x.docId) {
        const i = findLine(S.segs, x);
        if (i >= 0 && outcome === 'same') lineMsg(i, t('gemLineSame'));
        if (i >= 0 && outcome?.fail) lineMsg(i, t('gemLineFailed', outcome.fail), true);
      }
    }
  } finally {
    GQ.running = false;
    GQ.busy = false;
    updateGemCount();
    GQ.idleTimer = setTimeout(() => { if (!GQ.running) { GQ.session?.close(); GQ.session = null; GQ.pcm = null; } }, GEM_IDLE_CLOSE_MS);
  }
}

/**
 * The "G" of a line (or Alt+G in it). By state: a plain G sends the line's sound to Google (with the user's own
 * key) and goes on; a waiting one (G·) is taken out of the queue; G● opens the suggestion; G! tries again.
 * A trial (28 Nov 2026): how well it hears Serbian is not measured yet.
 */
async function gemLine(line) {
  if (!S.doc) return;
  const byButton = Number.isInteger(line);
  const i = byButton ? line : S.focused >= 0 ? S.focused : S.current;
  if (i < 0 || !S.segs[i]) { flash(t('gemLineNoLine'), true); return; }
  if (!hasAudio()) { flash(t('gemLineNoAudio'), true); return; }
  const seg = S.segs[i];
  const st = gemState(i);
  if (st === 'ready') { reviewSuggestion(i); return; }
  if (st === 'busy') { lineMsg(i, t('gemState_busy')); return; }
  if (st === 'wait') {
    if (!byButton) { lineMsg(i, t('gemState_wait')); return; }
    const k = gqKey(S.doc.id, seg);
    GQ.items = GQ.items.filter((x) => gqKey(x.docId, x) !== k);
    paintGem(i);
    updateGemCount();
    lineMsg(i, t('gemLineUnqueued'));
    return;
  }
  const g = gemini.loadSettings();
  if (!g) {
    // no key yet: the settings open with the cursor already in the key field, and a line saying why
    openSettings();
    showMsg($('#gem-msg'), t('gemNoKeyTyped'));
    $('#gem-key').focus();
    return;
  }
  if (!prefs.gemAudioOk) {
    if (!(await confirmBox(t('gemAudioTitle'), t('gemAudioText'), t('gemAudioOk')))) return;
    prefs.gemAudioOk = true;
    savePrefs();
  }
  // the lines still waiting in the queue are not counted yet (usage.js counts a line when it is sent): add them
  const waiting = GQ.items.slice(GQ.busy ? 1 : 0);
  if (!(await gemLimitOk({ requests: 1 + waiting.length,
    audioSec: (seg.end - seg.start + waiting.reduce((n, x) => n + (x.end - x.start), 0)) / 1000 }))) return;
  if (S.segs[i] !== seg || gemState(i) !== st) return; // changed while the question was open
  GQ.failed.delete(gqKey(S.doc.id, seg));
  GQ.items.push({ docId: S.doc.id, ...lineOf(seg), lang: docLang() });
  paintGem(i);
  updateGemCount();
  pumpGem();
}

/** The open transcript's next line with a suggestion, after the one with the cursor (from the top after the last). */
function nextSuggestion() {
  const n = S.segs.length;
  const from = S.focused >= 0 ? S.focused : -1;
  for (let k = 1; k <= n; k++) {
    const i = (from + k + n) % n;
    if (gemState(i) === 'ready') return i;
  }
  return -1;
}

/**
 * Gemini's suggestion for line [i] beside the present text: every change a switch, all on to begin with, so a
 * person who checks it may take only part (the user's wish, 28 Nov 2026). Prihvati applies it, Odbaci throws it
 * away, closing keeps it for later. The line's times never change.
 */
function reviewSuggestion(i) {
  const seg = S.segs[i];
  const sug = suggestionsOf(S.doc).find((x) => sameLine(x, seg));
  if (!sug) return;
  const docId = S.doc.id;
  const heard = sug.heard;
  const d = $('#dlg-gem-line');
  if (d.open) return;
  $('#gem-line-title').textContent = t('gemLineTitle', clock(seg.start));
  // the line can be heard here, as often as needed, while deciding what to take (the user's wish, 28 Nov 2026)
  $('#gem-line-play').replaceChildren(clipButton(seg.start, seg.end, clock(seg.start)));
  d.addEventListener('close', stopClip, { once: true });
  $('#gem-line-now').textContent = display(seg.text);
  // the parts are of the stored text; they are shown in the script on screen
  const parts = ai.changeParts(seg.text, heard);
  const accepted = parts.filter((p) => !('same' in p)).map(() => true);
  const result = () => ai.applyParts(parts, accepted);
  const accept = $('#gem-line-accept');
  const refresh = () => {
    $('#gem-line-result').textContent = display(result());
    accept.disabled = !accepted.some(Boolean);
  };
  const body = $('#gem-line-new');
  body.replaceChildren();
  let n = 0;
  for (const p of parts) {
    if ('same' in p) { body.append(el('span', '', display(p.same)), document.createTextNode(' ')); continue; }
    const at = n++;
    const b = el('button', 'chg');
    b.type = 'button';
    if (p.removed) b.append(el('del', '', display(p.removed)));
    if (p.removed && p.added) b.append(document.createTextNode(' '));
    if (p.added) b.append(el('ins', '', display(p.added)));
    const aria = () => {
      b.setAttribute('aria-pressed', String(accepted[at]));
      b.setAttribute('aria-label', accepted[at] ? t('gemLineChangeOn', display(p.removed), display(p.added)) : t('gemLineChangeOff', display(p.removed)));
    };
    b.addEventListener('click', () => { accepted[at] = !accepted[at]; aria(); refresh(); });
    aria();
    body.append(b, document.createTextNode(' '));
  }
  refresh();
  const still = () => S.doc?.id === docId && S.segs[i] === seg && sameLine(sug, seg);
  const forget = () => { S.doc.gemSuggest = withoutSuggestion(suggestionsOf(S.doc), seg); };
  accept.onclick = () => {
    d.close();
    if (!still()) return;
    forget();
    seg.text = accepted.every(Boolean) ? heard : result();
    edited();
    renderLines(i);
    lineMsg(i, t('gemLineDone'));
  };
  $('#gem-line-drop').onclick = () => {
    d.close();
    if (!still()) return;
    forget();
    saveNow();
    paintGem(i);
    updateGemCount();
    lineMsg(i, t('gemLineDropped'));
  };
  d.showModal();
}

// ------------------------------------------------------------------ wiring

function wire() {
  applyI18n();
  for (const d of document.querySelectorAll('dialog:not(#dlg-asr):not(#dlg-rec)')) closeOnBackdrop(d); // a stray click never ends a recording
  $('#dlg-asr').addEventListener('cancel', (e) => e.preventDefault());
  $('#asr-stop').addEventListener('click', stopAsr);
  $('#merge-open').addEventListener('click', openMerge);
  $('#gem-count').addEventListener('click', () => {
    const i = nextSuggestion();
    if (i < 0) return;
    focusLine(i);
    reviewSuggestion(i);
  });
  $('#asr-lang-dlg').addEventListener('change', async (e) => {
    const id = ASR.current;
    const was = ASR.doc?.asr?.lang || 'sr';
    if (id == null || !(await changeAsrLang(id, e.target.value))) e.target.value = was;
  });
  $('#asr-file').addEventListener('change', (e) => { const fs = [...e.target.files]; if (fs.length) transcribeFiles(fs); e.target.value = ''; });
  $('#asr-bg').addEventListener('click', () => $('#dlg-asr').close());
  $('#asr-pill').addEventListener('click', () => { if (ASR.current != null) $('#dlg-asr').showModal(); else showStart(); });
  // Closing the tab ends a run; what is done is kept, but warn first.
  window.addEventListener('beforeunload', (e) => { if (ASR.current != null || ASR.queue.length || GQ.items.length || readingBusy() || recBusy()) { e.preventDefault(); e.returnValue = ''; } });
  $('#asr-delete-model').addEventListener('click', deleteModel);
  $('#asr-lang').addEventListener('change', (e) => { prefs.asrLang = e.target.value; savePrefs(); });
  for (const r of document.querySelectorAll('input[name="asr-engine"]')) {
    r.addEventListener('change', () => { if (r.checked) { prefs.asrEngine = r.value; savePrefs(); syncEngine(); } });
  }
  for (const box of [$('#asr-gentle'), $('#asr-gentle-dlg')]) {
    box.addEventListener('change', () => { prefs.asrGentle = box.checked; savePrefs(); syncGentle(); });
  }

  $('#asr-pick').addEventListener('click', () => $('#asr-file').click());
  const file = $('#file');
  $('#pick-bundle').addEventListener('click', () => file.click());
  file.addEventListener('change', () => { if (file.files[0]) importFile(file.files[0]); file.value = ''; });
  // A file dropped anywhere on the start screen is taken: audio is transcribed, a .zip opens as a phone package
  // (importFile tells them apart). In the editor a drop must not navigate away, so it is only swallowed.
  const drop = $('#drop');
  let dragEnd = 0;
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if ($('#start').hidden) return;
    drop.classList.add('over');
    clearTimeout(dragEnd); // dragover repeats while a file is over the page; its absence means the drag left
    dragEnd = setTimeout(() => drop.classList.remove('over'), 200);
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    if ($('#start').hidden) return;
    // Several recordings go into the queue together; otherwise the one file is opened as before.
    const files = [...(e.dataTransfer?.files ?? [])];
    // a text file is an article (its tab), anything else belongs to the transcripts (1 Dec 2026, start tabs)
    if (files.length === 1 && /\.(md|markdown|txt)$/i.test(files[0].name)) { showTab('art'); newArticleFromFile(files[0]); return; }
    if (files.length) showTab('asr');
    const audio = files.filter(isAudio);
    if (audio.length > 1) transcribeFiles(audio);
    else if (files[0]) importFile(audio[0] ?? files[0]);
  });

  $('#back').addEventListener('click', showStart);
  $('#save-phone').addEventListener('click', savePhoneBundle);
  wireSaveAs();
  $('#speakers').addEventListener('click', openSpeakers);
  $('#spk-add').addEventListener('click', () => { spk.addSpeaker(S.doc.transcript, { names: callNames() }); updateChips(); saveNow(); renderSpeakers(); });
  const spkMenu = $('#spk-menu');
  spkMenu.addEventListener('keydown', (e) => {
    const items = [...spkMenu.querySelectorAll('.menu-item')];
    const k = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(k + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(k - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSpeakerMenu(true); }
    else if (/^[1-9]$/.test(e.key) && items[Number(e.key) - 1]?.classList.contains('sw')) { e.preventDefault(); items[Number(e.key) - 1].click(); }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#spk-menu, .lspk')) closeSpeakerMenu(); });
  spkMenu.addEventListener('focusout', (e) => { if (!e.relatedTarget?.closest?.('#spk-menu')) closeSpeakerMenu(); });
  spkMenu.addEventListener('mousedown', (e) => e.preventDefault()); // as the "Sačuvaj kao…" menu: Safari
  $('#revert').addEventListener('click', revert);
  $('#history').addEventListener('click', openHistory);
  $('#save-version').addEventListener('click', saveVersion);
  $('#version-chip').addEventListener('click', openHistory);
  $('#ai-request').addEventListener('click', aiRequest);
  $('#ai-copy').addEventListener('click', aiCopy);
  $('#ai-gemini').addEventListener('click', aiGemini);
  $('#dlg-ai-request').addEventListener('close', () => gemAbort?.abort());
  $('#dlg-ai-review').addEventListener('close', stopClip);
  $('#dlg-history').addEventListener('close', stopClip);
  $('#settings').addEventListener('click', openSettings);
  setupTheme();
  wireSetTabs();
  $('#gem-save').addEventListener('click', saveGemini);
  $('#gem-clear').addEventListener('click', clearGemini);
  $('#gem-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveGemini(); } });
  $('#gem-model').addEventListener('change', () => {
    const g = gemini.loadSettings();
    if (g) {
      gemini.saveSettings({ ...g, model: $('#gem-model').value });
      updateGeminiButton();
      showMsg($('#gem-msg'), t('gemModelSaved', $('#gem-model').value));
    }
  });
  $('#ai-download').addEventListener('click', () => downloadText($('#ai-request-text').value, `${baseName(S.doc.title)} - AI request.txt`));
  $('#ai-import').addEventListener('click', aiOpenImport);
  $('#ai-check').addEventListener('click', () => aiCheck($('#ai-answer').value));
  $('#ai-file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) aiFile(f); e.target.value = ''; });
  $('#review-all').addEventListener('click', () => reviewSelect(true));
  $('#review-none').addEventListener('click', () => reviewSelect(false));
  $('#review-cancel').addEventListener('click', () => { S.review = null; $('#dlg-ai-review').close(); });
  $('#review-apply').addEventListener('click', reviewApply);
  $('#help').addEventListener('click', () => $('#dlg-help').showModal());
  $('#script-lat').addEventListener('click', () => setLatin(true));
  $('#script-cyr').addEventListener('click', () => setLatin(false));

  const a = audioEl();
  $('#play').addEventListener('click', togglePlay);
  a.addEventListener('play', () => { updatePlayButton(); if (!raf) raf = requestAnimationFrame(tick); });
  a.addEventListener('pause', () => { endClip(); updatePlayButton(); updateTime(); });
  a.addEventListener('ended', updatePlayButton);
  // A recording made in the browser (rec.js: Chrome's MediaRecorder WebM) has no length in its file: the player's
  // duration is Infinity. The transcript's own length (decoded when it was transcribed) stands in for it in the time
  // and the seek bar (updateTime, the seek handler). Making the player read to the end to learn it left the player at
  // the end, "00:07 / 00:07" (1 Dec 2026), so it is not done.
  a.addEventListener('loadedmetadata', updateTime);
  a.addEventListener('seeked', updateTime);
  const seek = $('#seek');
  seek.addEventListener('input', () => {
    seeking = true;
    const dur = Number.isFinite(a.duration) ? a.duration : (S.doc?.durationMs || 0) / 1000;
    if (hasAudio() && dur > 0) a.currentTime = (Number(seek.value) / 1000) * dur;
  });
  seek.addEventListener('change', () => { seeking = false; updateTime(); });
  const speed = $('#speed');
  speed.value = String(prefs.speed);
  speed.addEventListener('change', () => { prefs.speed = Number(speed.value); a.playbackRate = prefs.speed; savePrefs(); });
  const auto = $('#autoscroll');
  auto.checked = prefs.autoscroll;
  auto.addEventListener('change', () => { prefs.autoscroll = auto.checked; savePrefs(); });

  document.addEventListener('keydown', onGlobalKey);
  window.addEventListener('resize', () => { for (const ta of document.querySelectorAll('.ltext')) autoGrow(ta); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { flushArticlePreview(); flushSave().then(autoVersion); } });
  window.addEventListener('pagehide', () => { flushArticlePreview(); flushSave().then(autoVersion); });

  setupInstall();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
  }
  setupArticles({ choose, confirmBox, downloadBlob, openSettings, showStart, gemLimitOk, offerFile });
  for (const id of ['#use-limit-req', '#use-limit-min']) {
    // saved as typed: Esc closes Podešavanja without a "change" (review of ad7cb53)
    $(id).addEventListener('input', () => {
      usage.saveLimits({ requests: $('#use-limit-req').value, minutes: $('#use-limit-min').value });
    });
    $(id).addEventListener('change', renderLimits); // an empty, zero or bad value shows as no limit
  }
  // a request sent while Podešavanja is open shows in its table
  window.addEventListener(usage.USAGE_EVENT, () => { if ($('#dlg-settings').open) renderUsageTable(); });
  wireTabs();
  setupRecorder({
    transcribeFiles, transcribeRecording, confirmBox, downloadBlob, liveWhy, transcriber: liveTranscriber,
    resetTranscriber: () => { ASR.transcriber?.terminate(); ASR.transcriber = null; },
    display: (text, lang) => display(text, lang), gentle: () => prefs.asrGentle !== false,
  });
  renderSaved();
  setupAsr().catch((e) => console.warn('transcription', e));
}

/** The header's light/dark button (switches to the other one) and the theme choice in Podešavanja. */
function setupTheme() {
  const btn = $('#theme');
  const sel = $('#theme-select');
  const update = () => {
    const dark = self.isDark();
    btn.querySelector('.theme-icon').textContent = dark ? '☀' : '☾';
    btn.querySelector('.theme-label').textContent = t(dark ? 'themeToLight' : 'themeToDark');
    // 2.5.3: the visible text is the name (voice control says what it sees); the longer phrase is only a tooltip.
    btn.title = t(dark ? 'themeToLightAria' : 'themeToDarkAria');
    sel.value = self.themePref();
  };
  const choose = (pref) => {
    prefs.theme = pref;
    savePrefs();
    self.setTheme(pref);
  };
  btn.addEventListener('click', () => choose(self.isDark() ? 'light' : 'dark'));
  sel.addEventListener('change', () => choose(sel.value));
  self.addEventListener('themechange', update);
  update();
}

/**
 * "Instaliraj": shown when the browser offers installing (Chrome, Edge: the event kept by install.js), or on an
 * iPhone/iPad Safari as a how-to; hidden once the editor runs as an installed app.
 */
function setupInstall() {
  const btn = $('#install');
  const pwa = self.pwaInstall || { event: null, standalone: false };
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const update = () => { btn.hidden = pwa.standalone || !(pwa.event || ios); };
  btn.title = t('installTitle');
  btn.addEventListener('click', async () => {
    if (pwa.event) {
      const e = pwa.event;
      pwa.event = null; // a prompt can be shown only once
      e.prompt();
      await e.userChoice.catch(() => null);
      update();
    } else if (ios) {
      await choose(t('installTitle'), t('installIos'), [{ label: t('ok'), value: true, cls: 'primary' }]);
    }
  });
  window.addEventListener('pwa-installable', update);
  window.addEventListener('pwa-installed', () => { update(); flash(t('installDone')); });
  update();
}

wire();
