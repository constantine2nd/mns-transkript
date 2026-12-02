// The article screen (article-tts-core, 30 Nov 2026): the start-screen card "Čitanje članka naglas" with its paste
// dialog, import and list, and the article view with the reading preview, the chunks and the run. A second module
// that touches the DOM, so app.js changes by a few lines only; everything that can be tested lives in article.js,
// reading.js, tts.js, tts-run.js and presets.js.
//
// article-tts-presets (30 Nov 2026): a voice and a use case (preset) pick the reading; the use-case select also
// offers the user's own presets and the dialog that makes, edits and deletes them. A reading stores its settings at
// its first run and keeps them until "Primeni izmene"; a done chunk can be read again ("Pročitaj ponovo").
//
// article-tts-voice-list (30 Nov 2026): the "Glasovi" dialog (voices.js: catalog, filters, stars, notes), opened from
// the start-screen card and the article screen; starred voices come first in the voice selects.
//
// article-tts-try-trim (30 Nov 2026): 'Probaj na mom tekstu' (2–4 voices read the preview's first 300 characters, one
// request each, through tts-run.js runTry) and a player with 'Skrati početak' on every done chunk (a cut point per
// reading and chunk, used by the WAV).
//
// article-tts-samples (1 Dec 2026): a ▶ per voice in the 'Glasovi' dialog plays the voice's shipped sample
// (samples/index.json, fetched on the first opening; the file played from a blob: URL in an <audio> of its own), one at
// a time; no key and no Gemini request.
//
// article-tts-mp3 (1 Dec 2026): 'Preuzmi MP3' next to 'Preuzmi WAV' encodes the reading's WAV into a 64 kbit/s mono MP3
// in a worker (mp3-worker.js with vendor/lamejs.js), only when pressed; mp3.js and the worker are loaded on the first
// press (not in the sw.js SHELL), and the MP3 is never stored.

import { t } from './i18n.js';
import * as store from './store.js';
import { loadSettings } from './gemini.js';
import { newArticle, readingOf, wavName, mp3Name, chunksToDrop, withChunkSaved, withChunkFailed, withPreview,
  withPlanProgress, withSettings, replaceSettings, latestReading, carriedPreview, withPreviewIfMissing,
  showsResume, trimFor, withTrim, withoutTrim, withSamples } from './article.js';
import { prepareReading, readingWarnings, planChunks, sampleText, planSamples } from './reading.js';
import { TTS_MODEL, DAILY_LIMIT, TtsError, synthesize, keyId, loadUsage, markSent, addUsage, remaining,
  nextReset, isAcknowledged, acknowledge, estimateSeconds, joinWav, RATE, partSamples, trimStart, validTrim,
  trimMaxS } from './tts.js';
import { runReading, runTry } from './tts-run.js';
import * as usage from './usage.js';
import { VOICES, DEFAULT_VOICE, DEFAULT_PRESET, MAX_STYLE, PresetError, allPresets, findPreset, saveUserPreset,
  deleteUserPreset, loadRetiredIds, checkPresetInput, settingsOf, recipeOf, speechOptions, resolveSettings,
  initialChoice, choiceForPreset, SHIPPED } from './presets.js';
import { MAX_NOTE, SUGGESTED_USES, loadVoiceMarks, saveVoiceMark, voiceOrder, optionLabel, voiceRows, startUseFilter,
  canChooseVoice, TRY_MIN, TRY_MAX, tryVoiceRows, canSendTry, readSampleIndex, sampleUrl } from './voices.js';

const STORAGE = globalThis.BRAND?.storage ?? 'transkript';
const LEXICON = globalThis.BRAND?.lexicon ?? {};
/** As the transcript editor's autosave (app.js SAVE_DELAY_MS). */
const SAVE_DELAY_MS = 600;
const CREATE_ERRORS = { empty: 'artErrEmpty', noTitle: 'artErrNoTitle', unclosedHeader: 'artErrHeader' };

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const button = (cls, text) => { const b = el('button', cls, text); b.type = 'button'; return b; };

function showMsg(node, text, warn = false) {
  node.textContent = text;
  node.hidden = !text;
  node.classList.toggle('warn', warn);
}

const mss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** The open article and its run. */
const A = {
  deps: null,       // {choose, confirmBox, downloadBlob, openSettings, showStart} from app.js
  article: null,    // the open article (store record)
  plan: [],         // [{hash, text}] of the current preview
  states: [],       // per chunk: {state: 'done' | 'todo' | 'wait' | 'sending' | 'failed', finish, reason}
  planToken: 0,
  saveTimer: 0,
  running: null,    // {controller, articleId, ended: a promise resolved when runReading has returned, kind: 'try'?}
  starting: false,  // a read or retry click is being handled (rev 4: one start at a time)
  countdown: 0,
  wav: null,
  url: null,
  mp3: null,        // article-tts-mp3: the encoding in progress {cancelled, handle}, or null
  which: { voice: DEFAULT_VOICE, preset: DEFAULT_PRESET }, // the open reading: a voice and a use case (presets.js)
  presets: [],      // allPresets(): shipped, then the user's own
  resolved: null,   // resolveSettings() of the open reading
  speech: null,     // speechOptions() of the current plan
  dialog: null,     // the open preset dialog: {editing, basedOn}
  switchToken: 0,   // rev 4: the switch of voice or use case that may still change the view
  switching: false, // rev 4: a switch is being carried out (the selects and preset buttons wait)
  carry: null,      // rev 4: {which, preview} an edited preview shown for another voice, not yet written
  rowPlayers: new Map(), // try-trim: `${index}:${hash}` → {hash, start, createdAt, audio, url, samples} the players
  trimOpen: null,        // try-trim: {index, hash, samples, createdAt} of the row whose "Skrati početak" panel is open
                         // (rev 3: samples, the audio's length that sets the slider's max, and createdAt of that audio)
  trimAt: 0,             // try-trim: the panel's slider position, in tenths of a second
  trimAudio: null,       // try-trim: the panel's own <audio> (made once), and its URL:
  trimUrl: null,
  partsFailed: 0,         // 1 Dec 2026: failed parts when the list was last drawn (a new failure opens it)
  tryBox: null,          // try-trim: {rows: [{voice, hash, state, reason}], players: Map} the last try's results
};

/** The voices dialog (article-tts-voice-list): opened from the article screen (choose buttons) or the start screen. */
const V = { fromArticle: false, gender: 'all', use: 'all' };
const MP3_OWN = ['badWav', 'empty', 'encode']; // the encoder's own failures: not about the network (R10)

const SAMPLE_INDEX = 'samples/index.json';
/** Voice samples (article-tts-samples): the shipped index and the dialog's one player. */
const S = {
  index: null,     // the index loaded in this page (readSampleIndex(...).samples), null until a load succeeded (R3)
  shown: null,     // the index the open dialog uses; null while it is being loaded
  loading: null,   // the load in progress (a promise), or null
  audio: null,     // the samples' own <audio>, made on the first play and never put in the page (R6)
  name: null,      // the voice whose sample is being fetched or played, or null
  token: 0,        // a play's turn: a stop or a newer play makes an older one give up (R4)
  urls: new Map(), // voice name → blob: URL of its sample, fetched in this page (R7)
};

const reading = (article = A.article) => readingOf(article, A.which);

/** Every checkPresetInput error and PresetError kind has its own string (rev 3); styleTooLong takes MAX_STYLE. */
const PRESET_ERRORS = { noName: 'artPresetErrName', nameTooLong: 'artPresetErrNameLong', styleTooLong: 'artPresetErrLong',
  badPause: 'artPresetErrPause', unknownVoice: 'artPresetErrVoice', notEditable: 'artPresetErrGone',
  gone: 'artPresetErrGone', idTaken: 'artPresetErrTaken' };

/**
 * Writes to an article (rev 3): [update] (a field-level helper from article.js) is applied to the record as
 * stored, in one transaction, never to this view's copy, so a preview edited in another tab and a run's progress
 * never overwrite each other. The view then takes the record written.
 */
async function writeArticle(id, update) {
  const next = await store.updateArticle(id, update);
  if (next && A.article?.id === id) A.article = next;
  return next;
}

const sameTitle = (a, b) => String(a ?? '').trim().toLocaleLowerCase('sr') === String(b ?? '').trim().toLocaleLowerCase('sr');

/**
 * Before a new article is stored (1 Dec 2026, after two identical rows in the list): when one with the same title
 * exists, asks whether to open that one instead. True to go on and store [article]; false when the existing one was
 * opened (the dialog [dlg] closed) or the question was cancelled.
 */
async function keepNew(article, dlg) {
  let all = [];
  try { all = await store.listArticles(); } catch (e) { console.error(e); return true; } // the store call after says it
  const found = all.filter((a) => sameTitle(a.title, article.title)).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))[0];
  if (!found) return true;
  const when = found.createdAt ? new Date(found.createdAt).toLocaleDateString('sr-Latn') : '';
  const answer = await A.deps.choose(t('artSameTitle'), t('artSameTitleText', found.title, when), [
    { label: t('cancel'), value: null, cls: 'ghost' },
    { label: t('artMakeNew'), value: 'new' },
    { label: t('artOpenExisting'), value: 'open', cls: 'primary' },
  ]);
  if (answer === 'new') return true;
  if (answer === 'open') { dlg.close(); openArticle(found.id); }
  return false;
}

/** A text file dropped on the start screen (1 Dec 2026): made into an article as from the "Novi članak" dialog. */
export function newArticleFromFile(f) {
  A.fromFile?.(f);
}

/** Wired once, from app.js's wire(). */
export function setupArticles(deps) {
  A.deps = deps;
  // registered before anything opens the database (wire() calls this before the first store call)
  store.onBlocked((blocked) => {
    const msg = $('#start-msg');
    if (blocked) showMsg(msg, t('artBlocked'), true);
    else if (msg.textContent === t('artBlocked')) showMsg(msg, ''); // the upgrade went through
  });

  const dlg = $('#dlg-art-paste');
  $('#art-paste').addEventListener('click', () => {
    $('#art-paste-text').value = '';
    $('#art-paste-name').value = '';
    showMsg($('#art-paste-msg'), '');
    dlg.showModal();
  });
  $('#art-paste-go').addEventListener('click', async () => {
    const made = newArticle({ text: $('#art-paste-text').value, title: $('#art-paste-name').value, source: 'paste' });
    if (!made.ok) { showMsg($('#art-paste-msg'), t(CREATE_ERRORS[made.error]), true); return; }
    if (!(await keepNew(made.article, dlg))) return;
    try {
      await store.putArticle(made.article);
    } catch (e) {
      console.error(e);
      showMsg($('#art-paste-msg'), t('errStorage', e.message), true);
      return;
    }
    dlg.close();
    openArticle(made.article);
  });

  // A file is chosen or dropped in the same dialog as pasted text (1 Dec 2026: one "Novi članak" button instead of
  // three on the start card, the user found it messy); a file is taken as it is, its errors shown in the dialog.
  const file = $('#art-file');
  const fromFile = async (f) => {
    if (!f) return;
    const msg = $('#art-paste-msg');
    showMsg(msg, '');
    let text;
    try { text = await f.text(); } catch (e) { showMsg(msg, t('errRead', e.message), true); return; }
    const made = newArticle({ text, source: 'file', fileName: f.name });
    if (!made.ok) { showMsg(msg, t(CREATE_ERRORS[made.error]), true); return; }
    if (!(await keepNew(made.article, dlg))) return;
    try {
      await store.putArticle(made.article);
    } catch (e) {
      console.error(e);
      showMsg(msg, t('errStorage', e.message), true);
      return;
    }
    dlg.close();
    openArticle(made.article);
  };
  A.fromFile = (f) => {
    $('#art-paste-text').value = '';
    $('#art-paste-name').value = '';
    showMsg($('#art-paste-msg'), '');
    if (!dlg.open) dlg.showModal(); // its errors and the same-title question are shown there
    fromFile(f);
  };
  $('#art-import').addEventListener('click', () => file.click());
  file.addEventListener('change', () => {
    const f = file.files[0];
    file.value = '';
    fromFile(f);
  });
  dlg.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    dlg.classList.add('over');
  });
  dlg.addEventListener('dragleave', (e) => { if (e.target === dlg) dlg.classList.remove('over'); });
  dlg.addEventListener('drop', (e) => {
    dlg.classList.remove('over');
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    e.stopPropagation(); // the start screen's own drop (audio, .zip) must not take it too
    fromFile(e.dataTransfer.files[0]);
  });

  $('#art-back').addEventListener('click', () => A.deps.showStart()); // showStart asks through leaveArticle()
  $('#art-settings').addEventListener('click', () => A.deps.openSettings());
  // a key saved or removed in Podešavanja shows here at once
  $('#dlg-settings').addEventListener('close', () => { if (A.article) updateKey(); });

  const preview = $('#art-preview');
  preview.addEventListener('input', () => {
    renderWarnings();
    clearTimeout(A.saveTimer);
    A.saveTimer = setTimeout(() => { A.saveTimer = 0; savePreview(); }, SAVE_DELAY_MS);
  });
  $('#art-reprepare').addEventListener('click', reprepare);
  $('#art-read').addEventListener('click', () => startRun(null));
  $('#art-stop').addEventListener('click', () => A.running?.controller.abort());
  $('#art-try').addEventListener('click', openTry);
  $('#art-try-voices').addEventListener('change', updateTryCount);
  $('#art-try-go').addEventListener('click', () => {
    const names = checkedTryVoices();
    if (!canSendTry(names)) return;
    $('#dlg-art-try').close();
    startTry(names);
  });
  $('#art-download').addEventListener('click', () => {
    if (A.wav && A.article) A.deps.downloadBlob(A.wav, wavName(A.article.title, A.which.voice, A.which.preset));
  });
  $('#art-download-mp3').addEventListener('click', downloadMp3);
  setupPresets();
  setupVoices();
  renderArticles();
}

function setupPresets() {
  fillVoiceSelects();
  $('#art-voice').addEventListener('change', (e) => {
    if (!A.article) return;
    // R20 (rev 3): disabled on a deleted preset's reading, but never handled; (rev 4) a pick during a switch is ignored
    if (!chooseVoice(e.target.value)) e.target.value = A.which.voice;
  });
  $('#art-use').addEventListener('change', (e) => {
    if (!A.article) return;
    if (A.switching) { e.target.value = A.which.preset; return; } // rev 4: the first of two quick picks wins
    const id = e.target.value;
    if (findPreset(id, A.presets)?.template) {
      // "Sopstveni…": the start of the user's own instruction, never a reading of its own (R6)
      openPresetDialog({ from: findPreset(id, A.presets), name: '', basedOn: id, editing: null });
      return;
    }
    switchReading(choiceForPreset(A.article, id, A.presets));
  });
  $('#art-use-copy').addEventListener('click', () => {
    const p = findPreset(A.which.preset, A.presets);
    if (!p?.shipped || busy() || A.switching) return;
    openPresetDialog({ from: p, name: t('artPresetCopyName', p.name), basedOn: p.id, editing: null });
  });
  $('#art-use-edit').addEventListener('click', () => {
    const p = findPreset(A.which.preset, A.presets);
    if (!p || p.shipped || busy() || A.switching) return;
    openPresetDialog({ from: p, name: p.name, basedOn: p.basedOn ?? '', editing: p.id });
  });
  $('#art-use-delete').addEventListener('click', deletePreset);
  const more = $('#art-use-more');
  more.addEventListener('click', (e) => { if (e.target.closest('.more-list button')) more.open = false; });
  // a click elsewhere closes an open ⋯ menu (this one and the parts' own)
  document.addEventListener('click', (e) => {
    for (const m of document.querySelectorAll('details.more-menu[open]')) if (!m.contains(e.target)) m.open = false;
  });
  $('#art-apply').addEventListener('click', applyChanges);
  const style = $('#art-preset-style');
  style.addEventListener('input', updatePresetCount);
  $('#art-preset-save').addEventListener('click', savePreset);
  $('#dlg-art-preset').addEventListener('close', () => {
    // cancelled (also "Sopstveni…"): the select shows the reading that is open again; nothing was stored
    $('#art-use').value = A.which.preset;
    A.dialog = null;
  });
}

// ------------------------------------------------------------------ the voices dialog (article-tts-voice-list)

const voiceUseName = (id) => SHIPPED.find((p) => p.id === id).name;

function setupVoices() {
  $('#art-voices-article').addEventListener('click', () => openVoices(true)); // never disabled, also while reading (E8)
  const use = $('#art-voices-use');
  const option = (value, label) => { const o = el('option', '', label); o.value = value; return o; };
  use.replaceChildren(option('all', t('artVoicesUseAll')), ...SUGGESTED_USES.map((id) => option(id, voiceUseName(id))));
  $('#art-voices-gender').addEventListener('change', (e) => { V.gender = e.target.value; drawVoices(); });
  use.addEventListener('change', (e) => { V.use = e.target.value; drawVoices(); });
  $('#art-voices-clear').addEventListener('click', () => {
    V.gender = 'all';
    V.use = 'all';
    $('#art-voices-gender').value = 'all';
    $('#art-voices-use').value = 'all';
    drawVoices();
  });
  const list = $('#art-voices-list');
  list.addEventListener('click', (e) => {
    const play = e.target.closest('.art-voice-play');
    if (play) { toggleSample(play.dataset.name); return; }
    const star = e.target.closest('.art-voice-star');
    if (star) { toggleStar(star); return; }
    const choose = e.target.closest('.art-voice-choose');
    if (choose) chooseFromDialog(choose.dataset.name);
  });
  list.addEventListener('change', (e) => { if (e.target.matches('.art-voice-note')) saveNote(e.target); });
  $('#dlg-art-voices').addEventListener('close', () => {
    stopSample(); // article-tts-samples R4: nothing plays after the dialog has closed
    // R11: a note typed but not yet saved (its field never fired change) is saved now; a failure is only logged
    for (const input of document.querySelectorAll('#art-voices-list .art-voice-note')) {
      if (input.value === input.dataset.saved) continue;
      try { saveVoiceMark(input.closest('.art-voice-row').dataset.name, { note: input.value }); } catch (e) { console.error(e); }
    }
    fillVoiceSelects();
    V.fromArticle = false;
  });
}

/** Opens the voices dialog; it only reads A (R7, E7). */
function openVoices(fromArticle) {
  V.fromArticle = fromArticle && A.article != null;
  V.gender = 'all';
  V.use = startUseFilter(V.fromArticle ? A.which.preset : null); // rev 2, R9
  $('#art-voices-gender').value = V.gender;
  $('#art-voices-use').value = V.use;
  showMsg($('#art-voices-msg'), '');
  S.shown = S.index;
  drawVoices();
  showSentence();
  $('#dlg-art-voices').showModal();
  if (S.shown === null) {
    // R3: the rows are drawn at once; only their sample places are filled when the index arrives
    loadSampleIndex().then((samples) => {
      if (!samples || !$('#dlg-art-voices').open) return; // rev 3: after a failed load the places stay empty
      S.shown = samples;
      fillSampleSlots();
    });
  }
}

/** The list (R8–R10): starred first, filtered; text only through textContent and value (E4). */
function drawVoices() {
  const marks = loadVoiceMarks();
  const rows = voiceRows(marks, { gender: V.gender, use: V.use });
  const items = rows.map((row) => {
    const li = el('li', 'art-voice-row');
    li.dataset.name = row.name;
    const star = button('btn ghost small art-voice-star');
    showStar(star, row.star);
    star.setAttribute('aria-label', t('artVoiceStar', row.name));
    const info = el('span', 'muted art-voice-info');
    const character = el('span', 'art-voice-character', t('artVoiceCharacter', row.character));
    character.title = t('artVoiceCharacterTitle', row.characterEn);
    info.append(t(row.gender === 'f' ? 'artVoiceFemale' : 'artVoiceMale') + (row.genderSure ? '' : '?'), ' · ', character);
    if (row.uses.length) info.append(' · ', t('artVoiceUses', row.uses.map(voiceUseName).join(', ')));
    const note = el('input', 'art-voice-note');
    note.type = 'text';
    note.maxLength = MAX_NOTE;
    note.autocomplete = 'off';
    note.value = row.note;
    note.dataset.saved = row.note;
    note.setAttribute('aria-label', t('artVoiceNote', row.name));
    note.placeholder = t('artVoiceNoteHint');
    li.append(star, el('strong', 'art-voice-name', row.name), sampleSlot(row.name), info, note);
    if (V.fromArticle) {
      const choose = button('btn small art-voice-choose', t('artVoiceChoose'));
      choose.setAttribute('aria-label', t('artVoiceChooseFor', row.name));
      choose.dataset.name = row.name;
      choose.disabled = !canChooseNow(row.name);
      li.append(choose);
    }
    return li;
  });
  $('#art-voices-list').replaceChildren(...items);
  $('#art-voices-empty').hidden = rows.length > 0;
}

// ------------------------------------------------------------------ voice samples (article-tts-samples)

/** R3, E2: the shipped index, loaded once per page; a failed load gives null and is tried at the next opening. */
function loadSampleIndex() {
  if (S.index) return Promise.resolve(S.index);
  S.loading ??= (async () => {
    try {
      const res = await fetch(SAMPLE_INDEX);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { samples, problems, fatal } = readSampleIndex(await res.text());
      // rev 4: a 2xx body that is not an index (a captive portal's page, a truncated file) is a failed load
      if (fatal) throw new Error(`samples/index.json: ${problems[0]}`);
      if (problems.length) console.warn('samples/index.json', problems);
      S.index = samples;
      return samples;
    } catch (e) {
      console.warn(e);
      return null; // rev 3: a failed load is never shown as "uzorak uskoro" (R2, R3)
    } finally {
      S.loading = null;
    }
  })();
  return S.loading;
}

/** R1, R2: a row's sample place: empty while loading, ▶ for a voice with a sample, else "uzorak uskoro". */
function sampleSlot(name) {
  const slot = el('span', 'art-voice-sample');
  fillSampleSlot(slot, name);
  return slot;
}

function fillSampleSlot(slot, name) {
  if (!S.shown) { slot.replaceChildren(); return; }                       // loading, or the load failed (R2, rev 3)
  if (!sampleUrl(name, S.shown)) { slot.replaceChildren(el('span', 'muted small', t('artSampleSoon'))); return; }
  const b = button('btn ghost small art-voice-play');
  b.dataset.name = name;
  showPlay(b, S.name === name);                                           // a redraw keeps ■ on the playing row (R4)
  slot.replaceChildren(b);
}

/** R3: the index arrived with the dialog open: only the sample places are filled, the rows stay. */
function fillSampleSlots() {
  for (const li of document.querySelectorAll('#art-voices-list .art-voice-row')) {
    fillSampleSlot(li.querySelector('.art-voice-sample'), li.dataset.name);
  }
  showSentence();
}

/** The sentence every sample reads, as text (WCAG 1.2.1, wcag-check 1 Dec 2026): shown once there is a sample to play. */
function showSentence() {
  $('#art-voices-sentence').hidden = !(S.shown && Object.keys(S.shown).length > 0);
}

function showPlay(b, playing) {
  b.textContent = playing ? '■' : '▶';
  b.setAttribute('aria-label', t(playing ? 'artSampleStop' : 'artSamplePlay', b.dataset.name));
}

function markPlaying(name, playing) {
  for (const b of document.querySelectorAll('#art-voices-list .art-voice-play')) {
    if (b.dataset.name === name) showPlay(b, playing);
  }
}

/** R4, R5, R7: ▶ plays a row's sample (one at a time), ■ stops it. */
async function toggleSample(name) {
  if (S.name === name) { stopSample(); return; }                          // ■ on the playing row
  stopSample();
  const url = sampleUrl(name, S.shown ?? {});
  if (!url) return;
  const token = ++S.token;
  S.name = name;
  markPlaying(name, true);
  try {
    let src = S.urls.get(name);
    if (!src) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const made = URL.createObjectURL(await res.blob());
      if (S.urls.has(name)) { URL.revokeObjectURL(made); } else { S.urls.set(name, made); } // an earlier fetch won
      src = S.urls.get(name);
    }
    if (token !== S.token) return;                                        // stopped or replaced meanwhile (E5, E6)
    S.audio ??= sampleAudio();
    S.audio.src = src;
    if (!$('#art-audio').paused) $('#art-audio').pause();                // rev 2, R6, E8: only the main player
    await S.audio.play();
    if (token === S.token) showMsg($('#art-voices-msg'), '');
  } catch (e) {
    if (token === S.token) sampleFailed(name, e);                         // a stop's AbortError is not an error
  }
}

function stopSample() {
  S.token += 1;
  S.audio?.pause();
  const name = S.name;
  S.name = null;
  if (name) markPlaying(name, false);
}

/** R6: the samples' own player, never put in the page. */
function sampleAudio() {
  const a = new Audio();
  a.preload = 'auto';
  // rev 3: only the current playback's end (a late `ended` of an earlier sample never stops the one just started)
  a.addEventListener('ended', () => { if (S.name && a.ended && a.src === S.urls.get(S.name)) stopSample(); });
  a.addEventListener('error', () => { if (S.name && a.src === S.urls.get(S.name)) sampleFailed(S.name, a.error); });
  return a;
}

/** R5, E3, E9: one short message; the file is fetched again next time unless only playback was refused. */
function sampleFailed(name, e) {
  console.warn(e);
  if (e?.name !== 'NotAllowedError') {
    const url = S.urls.get(name);
    if (url) URL.revokeObjectURL(url);
    S.urls.delete(name);
  }
  stopSample();
  showMsg($('#art-voices-msg'), t(e?.name === 'NotAllowedError' ? 'artSampleBlocked'
    : navigator.onLine === false ? 'artSampleOffline' : 'artSampleFailed', name), true);
}

function showStar(b, starred) {
  b.textContent = starred ? '★' : '☆';
  b.setAttribute('aria-pressed', starred ? 'true' : 'false');
}

/** R11, R19: the opposite of what the row shows (E2); the list is not redrawn (E6); a failed save changes nothing (E3). */
function toggleStar(b) {
  const name = b.closest('.art-voice-row').dataset.name;
  const want = b.getAttribute('aria-pressed') !== 'true';
  let marks;
  try {
    marks = saveVoiceMark(name, { star: want });
  } catch (e) {
    console.error(e);
    showMsg($('#art-voices-msg'), t('errStorage', e.message), true);
    return;
  }
  showStar(b, marks[name]?.star === true);
  showMsg($('#art-voices-msg'), '');
  fillVoiceSelects();
}

/** R11, R19: a note saved on change; on failure the typed text stays and is not marked saved (E3). */
function saveNote(input) {
  const name = input.closest('.art-voice-row').dataset.name;
  let marks;
  try {
    marks = saveVoiceMark(name, { note: input.value });
  } catch (e) {
    console.error(e);
    showMsg($('#art-voices-msg'), t('errStorage', e.message), true);
    return;
  }
  input.value = input.dataset.saved = marks[name]?.note ?? '';
  showMsg($('#art-voices-msg'), '');
}

/** "Izaberi za ovaj članak" (R14): the dialog closes, then the same path as a pick in #art-voice. */
function chooseFromDialog(name) {
  if (!canChooseNow(name)) return;
  $('#dlg-art-voices').close();
  chooseVoice(name);
}

/** A run is going (for the page's leave warning). */
export function readingBusy() {
  return A.running != null;
}

// ------------------------------------------------------------------ start-screen list

// ------------------------------------------------------------------ playing a read article from the list

/** 1 Dec 2026: ▶ on a read article's row plays its latest reading without opening it; one at a time. */
const L = { audio: null, url: null, id: null, token: 0 };

/**
 * The WAV of [r], a reading of [article] with every part done, as the article screen builds it (same plan, pause and
 * cut points), or null when a part's audio is missing.
 */
async function readingWav(article, r) {
  const resolved = resolveSettings(r, allPresets());
  const preview = r.preview ?? prepareReading(article, resolved.settings);
  const speech = speechOptions(resolved.settings, preview);
  const plan = await planChunks(preview, LEXICON, { model: TTS_MODEL, voice: r.voice, recipe: speech.recipe,
    instruction: speech.style, speed: speech.speed, max: speech.max });
  if (!plan.length) return null;
  const parts = [];
  const starts = [];
  for (const c of plan) {
    const rec = await store.getChunk(c.hash);
    if (!rec) return null;
    parts.push(rec.pcm);
    starts.push(trimFor(r, c.hash, rec.createdAt));
  }
  const pauseS = resolved.settings.pauseS;
  return joinWav(parts, { ...(pauseS == null ? {} : { pauseS }), starts });
}

function showListPlay(b, playing, title) {
  b.textContent = playing ? '⏸' : '▶';
  b.title = t(playing ? 'artListPause' : 'artListPlay', title);
  b.setAttribute('aria-label', b.title);
  b.setAttribute('aria-pressed', playing ? 'true' : 'false');
}

/** Stops the list's player and frees its audio (also when an article is opened). */
export function stopListPlay() {
  L.token++;
  if (L.audio) L.audio.pause();
  if (L.url) { URL.revokeObjectURL(L.url); L.url = null; }
  L.id = null;
  for (const b of document.querySelectorAll('#art-list .art-list-play')) showListPlay(b, false, b.dataset.title);
}

async function toggleListPlay(a, b) {
  if (L.id === a.id) { stopListPlay(); return; }
  stopListPlay();
  const token = L.token;
  L.id = a.id;
  showListPlay(b, true, a.title);
  try {
    const article = await store.getArticle(a.id);
    const r = article && latestReading(article);
    const wav = r && (await readingWav(article, r));
    if (token !== L.token) return;
    if (!wav) throw new Error('missing');
    L.audio ??= new Audio();
    L.audio.onended = () => stopListPlay();
    L.url = URL.createObjectURL(wav);
    L.audio.src = L.url;
    await L.audio.play();
  } catch (e) {
    if (token !== L.token) return;
    console.error(e);
    stopListPlay();
    showMsg($('#start-msg'), t('artListPlayFailed', a.title || a.id), true);
  }
}

/** "Podeli" on a read article: its latest reading encoded to MP3, then handed on (app.js offerFile). */
async function shareArticle(a, b) {
  if (b.disabled) return;
  const msg = $('#start-msg');
  b.disabled = true;
  try {
    const article = await store.getArticle(a.id);
    const r = article && latestReading(article);
    const wav = r && (await readingWav(article, r));
    if (!wav) { showMsg(msg, t('artListPlayFailed', a.title || a.id), true); return; }
    showMsg(msg, t('artMp3Busy', 0));
    const { encodeInWorker } = await import('./mp3.js');
    const job = encodeInWorker(wav, {
      makeWorker: () => new Worker(new URL('./mp3-worker.js', import.meta.url), { type: 'module' }),
      onProgress: (f) => showMsg(msg, t('artMp3Busy', Math.floor(f * 100))),
    });
    const mp3 = await job.promise;
    showMsg(msg, '');
    const name = mp3Name(article.title, r.voice, r.preset);
    await A.deps.offerFile(new File([mp3], name, { type: 'audio/mpeg' }), { title: article.title, text: article.text });
  } catch (e) {
    console.warn(e);
    showMsg(msg, t(navigator.onLine === false && !MP3_OWN.includes(e?.kind) ? 'artMp3Offline' : 'artMp3Failed'), true);
  } finally {
    b.disabled = false;
  }
}

export async function renderArticles() {
  let arts = [];
  try { arts = await store.listArticles(); } catch (e) { console.error(e); showMsg($('#start-msg'), t('errStorage', e.message), true); }
  arts.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  const list = $('#art-list');
  list.replaceChildren();
  $('#art-empty').hidden = arts.length > 0;
  for (const a of arts) {
    const li = el('li', 'saved-item');
    li.dataset.id = a.id;
    const info = el('div', 'saved-info');
    // 1 Dec 2026: the title opens the article (no yellow "Otvori" per row), and the line under it says what tells two
    // readings of the same text apart: the time it was added, the voice and the way of reading of its latest reading
    const open = button('art-open', a.title || a.id);
    open.title = t('artOpenTitle', a.title || a.id);
    open.addEventListener('click', () => openArticle(a.id));
    info.append(open);
    const r = latestReading(a) ?? { done: 0, total: 0 }; // the most recently updated used reading (R17, rev 3)
    const parts = [];
    if (a.createdAt) {
      const d = new Date(a.createdAt);
      parts.push(`${d.toLocaleDateString('sr-Latn')} ${d.toLocaleTimeString('sr-Latn', { hour: '2-digit', minute: '2-digit' })}`);
    }
    if (a.header?.autor) parts.push(a.header.autor);
    if (r.voice) parts.push(r.voice);
    if (r.preset) parts.push(findPreset(r.preset, allPresets())?.name ?? r.preset);
    info.append(el('span', 'muted', parts.join(' · ')));
    let share = null;
    if (r.total > 0 && r.done === r.total) {
      info.append(el('span', 'badge plain', t('artBadgeDone')));
      // "Podeli" (1 Dec 2026): the latest reading as an MP3, made as "Preuzmi MP3" makes it
      share = button('btn ghost small', t('share'));
      share.setAttribute('aria-label', t('shareOf', a.title || a.id));
      share.addEventListener('click', () => shareArticle(a, share));
      const play = button('btn small art-list-play');
      play.dataset.title = a.title || a.id;
      showListPlay(play, L.id === a.id, play.dataset.title);
      play.addEventListener('click', () => toggleListPlay(a, play));
      li.append(play);
    }
    else if (r.done > 0) info.append(el('span', 'badge plain', t('artBadgePart', r.done, r.total)));
    const del = button('btn ghost small', t('delete'));
    del.hidden = A.running?.articleId === a.id; // stop it first: its run still writes to it
    del.addEventListener('click', async () => {
      if (!(await A.deps.confirmBox(t('delete'), t('artDeleteConfirm', a.title || a.id), t('delete')))) return;
      if (A.running?.articleId === a.id) { renderArticles(); return; }
      if (L.id === a.id) stopListPlay();
      try {
        const all = await store.listArticles();
        const me = all.find((x) => x.id === a.id) ?? a;
        await store.deleteArticle(a.id, chunksToDrop(me, all.filter((x) => x.id !== a.id)));
      } catch (e) {
        console.error(e);
        showMsg($('#start-msg'), t('errStorage', e.message), true);
      }
      renderArticles();
    });
    li.append(info, ...(share ? [share] : []), del);
    list.append(li);
  }
}

// ------------------------------------------------------------------ the view

async function openArticle(idOrArticle) {
  let article = idOrArticle;
  if (typeof idOrArticle === 'string') {
    try { article = await store.getArticle(idOrArticle); } catch (e) { console.error(e); showMsg($('#start-msg'), t('errStorage', e.message), true); return; }
    if (!article) { renderArticles(); return; }
  }
  stopListPlay();
  releaseWav();
  clearTry();
  closeTrim();
  releasePlayers(A.rowPlayers);
  A.article = article;
  A.plan = [];
  A.states = [];
  $('#start').hidden = true;
  $('#editor').hidden = true;
  $('#article').hidden = false;
  $('#art-title').textContent = article.title;
  const h = article.header ?? {};
  $('#art-meta').textContent = [h.autor ? t('artBy', h.autor) : '', h.nastao, h.status].filter(Boolean).join(' · ');
  A.switchToken++; // rev 4: a switch still going in the article left changes nothing now
  A.switching = false;
  A.carry = null;
  A.presets = allPresets();
  A.which = initialChoice(article, A.presets);
  A.resolved = resolveSettings(reading(), A.presets);
  A.speech = null;
  renderSpeech();
  fillVoiceSelects(); // stars set in another tab or the voices dialog
  renderSetup();
  const preview = $('#art-preview');
  preview.value = reading().preview ?? prepareReading(article, A.resolved.settings);
  preview.readOnly = A.running != null;
  showMsg($('#art-msg'), '');
  $('#art-chunks').replaceChildren();
  $('#art-parts').hidden = true;
  renderWarnings();
  updateKey();
  updateRunning();
  window.scrollTo(0, 0);
  $('#art-text-box').open = true;
  $('#art-parts').open = false;
  A.partsFailed = 0;
  await refreshPlan();
  // 1 Dec 2026: an article already read opens on its player; its text is one click away
  if (A.article?.id === article.id && A.wav) $('#art-text-box').open = false;
}

/**
 * Called first by app.js's showStart(), so every way out of the article view (its Nazad, the header pill) asks
 * once while a reading runs: false keeps the view and the run; true after the run has stopped and the view is
 * cleaned up. True at once when the view is not shown.
 */
export async function leaveArticle() {
  if ($('#article').hidden) return true;
  if (A.running) {
    const question = t(A.running.kind === 'try' ? 'artLeaveTrying' : 'artLeaveRunning');
    if (!(await A.deps.confirmBox(t('artStop'), question, t('artStop')))) return false;
    const run = A.running; // the run may have ended while the question was open
    if (run) {
      run.controller.abort();
      await run.ended;
    }
  }
  await flushPreview();
  releaseWav();
  clearTry();
  closeTrim();
  releasePlayers(A.rowPlayers);
  stopCountdown();
  A.switchToken++; // rev 4: a switch still going changes nothing now; a carried preview never written is dropped
  A.switching = false;
  A.carry = null;
  A.article = null;
  A.plan = [];
  A.states = [];
  return true;
}

function updateKey() {
  const has = loadSettings() != null;
  $('#art-key').hidden = has;
  $('#art-read').disabled = !has || busy();
}

/** A run is going or being started: the read and retry buttons wait. */
const busy = () => A.running != null || A.starting;

function updateRunning() {
  const running = A.running != null && A.running.articleId === A.article?.id;
  $('#art-preview').readOnly = running;
  $('#art-reprepare').disabled = running;
  $('#art-stop').hidden = !running;
  $('#art-read').disabled = busy() || loadSettings() == null; // one run at a time
  for (const b of document.querySelectorAll('#art-chunks .art-retry, #art-chunks .art-redo')) b.disabled = busy();
  // R26: the reading is not switched or its preset changed while a run goes or is being started, or (rev 4) while a
  // switch is being carried out
  for (const id of ['#art-voice', '#art-use', '#art-use-copy', '#art-use-edit', '#art-use-delete', '#art-apply']) {
    $(id).disabled = busy() || A.switching;
  }
  // R20 (rev 3): on a deleted preset's reading only the use case can change; another voice would be a new reading of
  // a preset that no longer exists
  if (A.resolved?.deleted) $('#art-voice').disabled = true;
  // article-tts-voice-list R15: the voices dialog's choose buttons follow the same rules, also while it is open
  for (const b of document.querySelectorAll('#art-voices-list .art-voice-choose')) b.disabled = !canChooseNow(b.dataset.name);
  // article-tts-try-trim R10, R16: a try is a run; cut points are not written during a run or a switch (listening is)
  $('#art-try').disabled = !A.article || busy() || A.switching;
  for (const b of document.querySelectorAll('#art-chunks .art-untrim')) b.disabled = busy() || A.switching;
  for (const b of document.querySelectorAll('#art-chunks .art-trim-apply')) b.disabled = A.trimAt === 0 || busy() || A.switching;
}

/** Whether "Izaberi za ovaj članak" may switch the open article to [name] now (R14, R15). */
function canChooseNow(name) {
  return A.article != null && canChooseVoice(name, { current: A.which.voice, busy: busy(), switching: A.switching,
    deleted: !!A.resolved?.deleted });
}

/** A voice picked in #art-voice or with "Izaberi za ovaj članak": a switch of the open reading's voice (R14). */
function chooseVoice(name) {
  if (!A.article) return false;
  if (!canChooseVoice(name, { current: A.which.voice, busy: busy(), switching: A.switching,
    deleted: !!A.resolved?.deleted })) return false;
  switchReading({ voice: name, preset: A.which.preset });
  return true;
}

/** #art-voice and #art-preset-voice: every voice, the starred ones first with "★ " (R13); each keeps its value. */
function fillVoiceSelects() {
  const marks = loadVoiceMarks();
  const names = voiceOrder(marks);
  for (const sel of [$('#art-voice'), $('#art-preset-voice')]) {
    const keep = sel.value;
    sel.replaceChildren(...names.map((n) => { const o = el('option', '', optionLabel(n, marks)); o.value = n; return o; }));
    if (keep !== '') sel.value = keep;
  }
}

/** The voice and use-case selects, the preset buttons, the model and recipe line and "Primeni izmene". */
function renderSetup() {
  $('#art-voice').value = A.which.voice;
  const use = $('#art-use');
  const option = (value, label) => { const o = el('option', '', label); o.value = value; return o; };
  const opts = A.presets.filter((p) => !p.template).map((p) => option(p.id, p.name));
  if (A.resolved?.deleted) opts.push(option(A.which.preset, t('artUseDeleted', A.resolved.name)));
  for (const p of A.presets.filter((x) => x.template)) opts.push(option(p.id, t('artUseOwnNew')));
  use.replaceChildren(...opts);
  use.value = A.which.preset;
  const preset = A.resolved?.deleted ? undefined : findPreset(A.which.preset, A.presets);
  $('#art-use-copy').hidden = !preset?.shipped;
  $('#art-use-edit').hidden = !preset || preset.shipped;
  $('#art-use-delete').hidden = !preset || preset.shipped;
  $('#art-use-more').hidden = !preset;
  $('#art-use-more').open = false;
  const recipe = A.resolved ? recipeOf(A.resolved.settings) : 2;
  $('#art-fixed').textContent = t('artFixed', reading().model ?? TTS_MODEL, recipe);
  const changed = $('#art-changed');
  changed.hidden = !A.resolved?.changed;
  changed.querySelector('span').textContent = A.resolved?.changed ? t('artChanged', A.resolved.name) : '';
  updateRunning();
}

/** The style line (recipe 3) and the ijekavian check of the current plan (R15, R16). */
function renderSpeech() {
  const s = A.speech;
  const style = $('#art-style');
  style.hidden = !s || s.recipe !== 3;
  style.textContent = s && s.recipe === 3 ? t('artStyleLine', s.styleText) : '';
  const ije = $('#art-ije');
  ije.hidden = !s?.ije.checked;
  ije.textContent = !s?.ije.checked ? '' : s.ije.applied ? t('artIjeApplied', s.ije.count) : t('artIjeNone', s.ije.count);
}

/**
 * Another voice or use case (R17): a pending preview edit is saved to the reading it was typed in first; a voice
 * change within the use case shows an edited preview for a reading that has none (rev 4: kept in A.carry and written
 * only on that reading's first edit or first run, so a voice that was only looked at stays unused). Rev 4: the
 * selects and preset buttons wait until the switch ends, and a switch superseded (leaving or opening an article)
 * changes nothing.
 */
async function switchReading(which) {
  if (!A.article) return;
  if (busy() || A.switching) { renderSetup(); return; }
  const token = ++A.switchToken; // before any await
  const id = A.article.id;
  const live = () => token === A.switchToken && A.article?.id === id;
  A.switching = true;
  updateRunning();
  try {
    await flushPreview(); // A.which is still the reading the edit was typed in
    if (!live()) return;
    const from = A.which;
    A.which = { voice: which.voice, preset: which.preset };
    A.carry = null;
    A.planToken++; // a plan still being made belongs to the reading left
    A.plan = [];
    A.states = [];
    A.speech = null;
    renderSpeech();
    releaseWav();
    $('#art-chunks').replaceChildren();
    $('#art-parts').hidden = true;
    closeTrim(); // try-trim E23: the old reading's players and panel go; the try's results stay
    releasePlayers(A.rowPlayers);
    showMsg($('#art-msg'), '');
    if (from.voice !== A.which.voice && from.preset === A.which.preset) {
      const p = carriedPreview(A.article, from, A.which); // shown only; nothing is written here
      if (p != null) A.carry = { which: { ...A.which }, preview: p };
    }
    A.resolved = resolveSettings(reading(), A.presets);
    if (!A.resolved) {
      A.which = initialChoice(A.article, A.presets);
      A.carry = null;
      A.resolved = resolveSettings(reading(), A.presets);
    }
    $('#art-preview').value = A.carry?.preview ?? reading().preview ?? prepareReading(A.article, A.resolved.settings);
    renderSetup();
    renderWarnings();
    await refreshPlan();
  } finally {
    if (token === A.switchToken) {
      A.switching = false;
      if (A.article) renderSetup();
    }
  }
}

/** After the presets changed (an edit or a delete): the open reading's settings again, and its plan (R18–R20). */
async function reresolve() {
  if (!A.article) return;
  await flushPreview();
  if (!A.article) return;
  A.resolved = resolveSettings(reading(), A.presets);
  if (!A.resolved) { await switchReading(initialChoice(A.article, A.presets)); return; }
  // a reading that never ran follows its preset; its preview too, unless the user edited it (or one is carried to it)
  if (!A.resolved.stored && reading().preview == null && A.carry == null) {
    $('#art-preview').value = prepareReading(A.article, A.resolved.settings);
    renderWarnings();
  }
  renderSetup();
  await refreshPlan();
}

// ------------------------------------------------------------------ presets (the dialog, delete, Primeni izmene)

function updatePresetCount() {
  $('#art-preset-count').textContent = t('artPresetCount', $('#art-preset-style').value.length, MAX_STYLE);
}

/** The preset dialog, prefilled from [from]: a new preset (editing null) or an edit of a user preset. */
function openPresetDialog({ from, name, basedOn, editing }) {
  if (!A.article || busy()) { $('#art-use').value = A.which.preset; return; }
  A.dialog = { editing, basedOn };
  $('#art-preset-title').textContent = t(editing == null ? 'artPresetNew' : 'artPresetEditTitle');
  $('#art-preset-name').value = name;
  fillVoiceSelects();
  $('#art-preset-voice').value = VOICES.includes(from.voice) ? from.voice : DEFAULT_VOICE;
  $('#art-preset-style').value = from.style;
  $('#art-preset-speed').value = String(from.speed);
  $('#art-preset-pause').value = String(from.pauseS);
  $('#art-preset-intro').value = from.intro;
  $('#art-preset-source').checked = from.removeSource === true;
  updatePresetCount();
  showMsg($('#art-preset-msg'), '');
  $('#dlg-art-preset').showModal();
}

async function savePreset() {
  const d = A.dialog;
  if (!d || !A.article) return;
  const msg = $('#art-preset-msg');
  const input = {
    name: $('#art-preset-name').value,
    voice: $('#art-preset-voice').value,
    style: $('#art-preset-style').value,
    speed: $('#art-preset-speed').value,
    pauseS: $('#art-preset-pause').value,
    intro: $('#art-preset-intro').value,
    removeSource: $('#art-preset-source').checked,
  };
  // rev 3: the presets and retired ids as stored now, not as loaded when the article opened (another tab may have
  // saved or deleted one since)
  const r = checkPresetInput(input, { presets: allPresets(), retired: loadRetiredIds(), editing: d.editing,
    basedOn: d.basedOn });
  if (!r.ok) { showMsg(msg, t(PRESET_ERRORS[r.error], MAX_STYLE), true); return; }
  try {
    saveUserPreset(r.preset, globalThis.localStorage, { editing: d.editing });
  } catch (e) {
    console.error(e);
    showMsg(msg, e instanceof PresetError ? t(PRESET_ERRORS[e.kind]) : t('errStorage', e.message), true);
    return;
  }
  A.presets = allPresets();
  $('#dlg-art-preset').close();
  if (d.editing == null) await switchReading(choiceForPreset(A.article, r.preset.id, A.presets));
  else await reresolve();
}

async function deletePreset() {
  const p = findPreset(A.which.preset, A.presets);
  if (!A.article || !p || p.shipped || busy() || A.switching) return;
  if (!(await A.deps.confirmBox(t('artUseDelete'), t('artUseDeleteConfirm', p.name), t('artUseDelete')))) return;
  if (busy() || A.switching || !A.article) return;
  try {
    deleteUserPreset(p.id);
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true);
    return;
  }
  A.presets = allPresets();
  await reresolve();
}

/** "Primeni izmene" (R19): the reading takes its preset's current settings; unchanged chunks keep their audio. */
async function applyChanges() {
  if (!A.article || busy() || A.switching) return;
  if (!(await A.deps.confirmBox(t('artApply'), t('artApplyConfirm'), t('artApply')))) return;
  if (!A.article || busy() || A.switching) return;
  const preset = findPreset(A.which.preset, A.presets);
  if (!preset || preset.template) return;
  await flushPreview();
  if (!A.article) return;
  const which = A.which;
  const next = settingsOf(preset);
  try {
    await writeArticle(A.article.id, (s) => replaceSettings(s, which, { model: TTS_MODEL, recipe: recipeOf(next), settings: next }));
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true);
    return;
  }
  if (!A.article) return;
  A.resolved = resolveSettings(reading(), A.presets);
  if (reading().preview == null && A.carry == null) {
    $('#art-preview').value = prepareReading(A.article, next);
    renderWarnings();
  }
  renderSetup();
  await refreshPlan();
}

function renderWarnings() {
  const box = $('#art-warn');
  const warns = readingWarnings($('#art-preview').value, LEXICON);
  if (!warns.length) { box.replaceChildren(); box.hidden = true; return; }
  const ul = el('ul');
  for (const w of warns) ul.append(el('li', '', w.count > 1 ? `${w.text} (${w.count}×)` : w.text));
  box.replaceChildren(el('span', '', t('artWarnTitle')), ul);
  box.hidden = false;
}

async function savePreview() {
  if (!A.article) return;
  const value = $('#art-preview').value;
  if (reading().preview === value) return;
  const which = A.which;
  A.carry = null; // rev 4: the first edit writes the carried preview (as edited) to this reading
  try {
    await writeArticle(A.article.id, (s) => withPreview(s, which, value));
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true);
  }
  await refreshPlan();
}

async function flushPreview() {
  if (!A.saveTimer) return;
  clearTimeout(A.saveTimer);
  A.saveTimer = 0;
  await savePreview();
}

/** Saves a preview edit still waiting for its 600 ms debounce (app.js calls it when the tab is hidden or closed). */
export function flushArticlePreview() {
  return flushPreview();
}

async function reprepare() {
  if (A.running || !A.article) return;
  if (!(await A.deps.confirmBox(t('artReprepare'), t('artReprepareConfirm'), t('artReprepare')))) return;
  clearTimeout(A.saveTimer);
  A.saveTimer = 0;
  A.carry = null; // rev 4: a carried preview is dropped with the edits
  $('#art-preview').value = prepareReading(A.article, A.resolved.settings);
  renderWarnings();
  const which = A.which;
  try {
    await writeArticle(A.article.id, (s) => withPreview(s, which, null));
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true);
  }
  await refreshPlan();
}

/** The chunks of the current preview and what each has: audio, a failure, or nothing yet. */
async function refreshPlan() {
  if (!A.article) return;
  const token = ++A.planToken;
  const article = A.article;
  const which = A.which;
  try {
    const preview = $('#art-preview').value;
    // the style, recipe and speed of the reading's settings for this preview (R11: clanak keeps its 2.9.0 keys)
    const speech = speechOptions(A.resolved.settings, preview);
    const plan = await planChunks(preview, LEXICON, { model: TTS_MODEL, voice: which.voice, recipe: speech.recipe,
      instruction: speech.style, speed: speech.speed, max: speech.max });
    const failed = reading(article).failed;
    const states = [];
    for (const c of plan) {
      if (await store.hasChunk(c.hash)) {
        const rec = await store.getChunk(c.hash);
        // try-trim R12 (rev 3): the record's createdAt says which audio a cut point applies to
        states.push({ state: 'done', finish: rec?.finish ?? '', createdAt: rec?.createdAt });
      } else if (c.hash in failed) states.push({ state: 'failed', reason: failed[c.hash] });
      else states.push({ state: 'todo' });
    }
    if (token !== A.planToken || A.article?.id !== article.id || A.which !== which) return;
    A.plan = plan;
    A.states = states;
    A.speech = speech;
    renderSpeech();
    renderChunks();
    await keepProgress();
    if (plan.length && states.every((s) => s.state === 'done')) await buildWav(token);
    else releaseWav();
  } catch (e) {
    console.error(e);
    if (token === A.planToken) showMsg($('#art-msg'), t('errStorage', e.message), true);
  }
}

/**
 * After each plan: the chunks found with audio are recorded in `made` (rev 3: also those another article made, so
 * deleting that article keeps them for this one), and done/total for the list badge. Written only when it changes.
 */
async function keepProgress() {
  const found = A.plan.filter((c, i) => A.states[i]?.state === 'done').map((c) => c.hash);
  const progress = { done: found.length, total: A.plan.length };
  const which = A.which;
  // rev 3: looking at a reading writes no record unless cached chunks are found (R17, E1)
  const update = (s) => withPlanProgress(s, which, progress, found);
  if (update(A.article) === A.article) return;
  try { await writeArticle(A.article.id, update); } catch (e) { console.error(e); }
}

function stateText(s) {
  if (s.state === 'done') return s.finish && s.finish !== 'STOP' ? t('artChunkCut') : t('artChunkDone');
  if (s.state === 'sending') return t('artChunkSending');
  if (s.state === 'failed') return t('artChunkFailed', s.reason);
  return t('artChunkWait');
}

/** Seconds with one decimal and a comma: of [samples] at RATE ("3,2"), and of [tenths] of a second. */
const tenthsText = (samples) => (Math.round(samples * 10 / RATE) / 10).toFixed(1).replace('.', ',');
const fmt = (tenths) => (tenths / 10).toFixed(1).replace('.', ',');

function renderChunks() {
  const list = $('#art-chunks');
  list.replaceChildren();
  const n = A.plan.length;
  const r = reading();
  const used = new Set();
  A.states.forEach((s, i) => {
    const li = el('li', s.state === 'failed' ? 'failed' : '');
    const hash = A.plan[i].hash; // the hash this row was drawn with (checked again after the plan refresh)
    // rev 3, R12: a cut point applies only to the audio it was made on (0 for a cut made on other audio)
    const start = s.state === 'done' ? trimFor(r, hash, s.createdAt) : 0;
    li.append(el('span', '', t('artChunk', i + 1, n)),
      el('span', 'muted', stateText(s) + (start > 0 ? ` · ${t('artTrimmed', tenthsText(start))}` : '')));
    if (s.state === 'failed') {
      const retry = button('btn small art-retry', t('artRetry'));
      retry.disabled = busy();
      retry.addEventListener('click', () => startRun(hash));
      li.append(retry);
    } else if (s.state === 'done') {
      // try-trim R11: the chunk's own player, from its cut point, kept across redraws (R16)
      const key = `${i}:${hash}`;
      used.add(key);
      li.append(playerFor(A.rowPlayers, key, hash, start, s.createdAt, 'art-chunk-audio', t('artChunkAudio', i + 1)));
      // 1 Dec 2026: the rarer actions of a part sit in its ⋯ menu, so the list is players and states
      const more = el('details', 'more-menu');
      const summary = el('summary', 'btn ghost small', '⋯');
      summary.title = t('artPartMore', i + 1);
      summary.setAttribute('aria-label', summary.title);
      const items = el('div', 'more-list');
      more.append(summary, items);
      items.addEventListener('click', (e) => { if (e.target.closest('button')) more.open = false; });
      // R23: a chunk with audio read again on request (e.g. its style was spoken); never automatically
      const redo = button('btn ghost small art-redo', t('artRedo'));
      redo.disabled = busy();
      redo.addEventListener('click', () => startRun(hash, true));
      items.append(redo);
      const open = A.trimOpen?.index === i && A.trimOpen.hash === hash;
      const trim = button('btn ghost small art-trim', t('artTrim'));
      trim.setAttribute('aria-expanded', open ? 'true' : 'false');
      trim.addEventListener('click', () => toggleTrim(i, hash));
      items.append(trim);
      if (start > 0) {
        const untrim = button('btn ghost small art-untrim', t('artUntrim'));
        untrim.disabled = busy() || A.switching;
        untrim.addEventListener('click', () => undoTrim(hash));
        items.append(untrim);
      }
      li.append(more);
      if (open) li.append(trimPanel());
    }
    list.append(li);
  });
  releasePlayers(A.rowPlayers, used);
  // 1 Dec 2026: the parts are closed by default; a part that failed opens them, as its "Pokušaj ponovo" is there
  const parts = $('#art-parts');
  const failed = A.states.filter((s) => s.state === 'failed').length;
  parts.hidden = n === 0;
  $('#art-parts-head').textContent = t('artParts', A.states.filter((s) => s.state === 'done').length, n);
  if (failed > A.partsFailed) parts.open = true;
  A.partsFailed = failed;
  if (A.trimOpen && !isDoneRow(A.trimOpen.index, A.trimOpen.hash)) closeTrim();
  // R25 (K8): "Nastavi" whenever chunks lack audio and the reading was started before
  $('#art-read').textContent = showsResume(reading(), A.states) ? t('artResume') : t('artRead');
}

const isDoneRow = (i, hash) => A.states[i]?.state === 'done' && A.plan[i]?.hash === hash;

// ------------------------------------------------------------------ players and cut points (article-tts-try-trim)

/** Releases one player of [map]: stopped, its source and URL dropped. */
function releaseEntry(map, key) {
  const entry = map.get(key);
  if (!entry) return;
  entry.audio.pause();
  entry.audio.removeAttribute('src');
  entry.audio.load();
  if (entry.url) URL.revokeObjectURL(entry.url);
  map.delete(key);
}

/** Releases every player of [map] whose key is not in the Set [keep] (null: all of them). */
function releasePlayers(map, keep = null) {
  for (const key of [...map.keys()]) if (!keep?.has(key)) releaseEntry(map, key);
}

/**
 * A player of a stored chunk's audio from [start] samples (try-trim): kept in [map] under [key] and reused while hash
 * and start are the same, so redrawing a list never stops what plays (an element taken out and put back in the same
 * task is not paused: the HTML "removed from a document" steps wait for a stable state first). (rev 3) [createdAt] is
 * the audio the cut was checked against: when the record read has another one, the audio was replaced meanwhile and
 * the whole chunk plays (R12). Try rows pass start 0 and createdAt null.
 */
function playerFor(map, key, hash, start, createdAt, cls, label) {
  const old = map.get(key);
  if (old && old.hash === hash && old.start === start && old.createdAt === createdAt) return old.audio;
  releaseEntry(map, key);
  const audio = el('audio', cls);
  audio.controls = true;
  audio.preload = 'none';
  audio.setAttribute('aria-label', label);
  const entry = { hash, start, createdAt, audio, url: null, samples: null };
  map.set(key, entry);
  store.getChunk(hash).then((rec) => {
    if (map.get(key) !== entry || !rec) return;
    entry.samples = partSamples(rec.pcm);
    const from = rec.createdAt === createdAt ? start : 0;
    entry.url = URL.createObjectURL(joinWav([rec.pcm], { starts: [from] }));
    audio.src = entry.url;
  }).catch((e) => console.error(e));
  return audio;
}

/** The "Skrati početak" panel of the open row (R11, R13): slider, position, "Čuj od ovde", its player, "Primeni". */
function trimPanel() {
  const panel = el('div', 'art-trim-panel');
  const range = el('input', 'art-trim-range');
  range.type = 'range';
  range.min = '0';
  range.max = String(Math.round(trimMaxS(A.trimOpen.samples) * 10));
  range.step = '1';
  range.value = String(A.trimAt);
  range.setAttribute('aria-valuetext', t('artTrimAt', fmt(A.trimAt)));
  const label = el('label');
  label.append(el('span', '', t('artTrimRange')), range);
  const at = el('span', 'art-trim-at', t('artTrimAt', fmt(A.trimAt)));
  const hear = button('btn small art-trim-hear', t('artTrimHear'));
  hear.addEventListener('click', hearTrim);
  if (!A.trimAudio) {
    A.trimAudio = el('audio', 'art-trim-audio');
    A.trimAudio.controls = true;
    A.trimAudio.setAttribute('aria-label', t('artTrimAudio'));
  }
  const apply = button('btn primary small art-trim-apply', t('artTrimApply'));
  apply.disabled = A.trimAt === 0 || busy() || A.switching;
  apply.addEventListener('click', applyTrim);
  range.addEventListener('input', () => {
    A.trimAt = Number(range.value);
    at.textContent = t('artTrimAt', fmt(A.trimAt));
    range.setAttribute('aria-valuetext', at.textContent);
    apply.disabled = A.trimAt === 0 || busy() || A.switching;
  });
  panel.append(label, at, hear, A.trimAudio, apply);
  return panel;
}

/**
 * The trim rule after an await (rev 4, R16, E29): the same article and reading (captured on entry), no switch going,
 * and with [open] given (not undefined) the same panel. A trim action that fails it stops with nothing changed.
 */
const trimSame = (id, which, open) => !A.switching && A.article?.id === id && A.which.voice === which.voice
  && A.which.preset === which.preset && (open === undefined || A.trimOpen === open);
/** The trim rule in full: also nothing busy, so a write, a closed panel or a re-plan never meets a starting run. */
const trimLive = (id, which, open) => !busy() && trimSame(id, which, open);

/** "Skrati početak": opens the row's panel at its cut point, or closes it. */
async function toggleTrim(i, hash) {
  if (A.trimOpen?.index === i && A.trimOpen.hash === hash) { closeTrim(); renderChunks(); return; }
  if (!A.article) return;
  const id = A.article.id;
  const which = { ...A.which };
  // rev 3: the record is always read (its length and createdAt); a thrown read caches nothing and opens nothing
  let rec;
  try {
    rec = await store.getChunk(hash);
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true);
    return;
  }
  // rev 4: opening a panel stays possible during a run (R16); only the re-plan waits for nothing to be busy
  if (!isDoneRow(i, hash) || !trimSame(id, which)) return;
  if (!rec) { if (trimLive(id, which)) await refreshPlan(); return; } // the audio is gone
  const samples = partSamples(rec.pcm);
  const entry = A.rowPlayers.get(`${i}:${hash}`);
  if (entry && entry.hash === hash && entry.createdAt === rec.createdAt) entry.samples = samples;
  if (trimMaxS(samples) < 0.1) { showMsg($('#art-msg'), t('artTrimShort'), true); return; }
  closeTrim();
  A.trimOpen = { index: i, hash, samples, createdAt: rec.createdAt };
  A.trimAt = Math.min(Math.round(trimFor(reading(), hash, rec.createdAt) * 10 / RATE), Math.round(trimMaxS(samples) * 10));
  renderChunks();
}

function closeTrim() {
  A.trimOpen = null;
  A.trimAt = 0;
  if (A.trimAudio) {
    A.trimAudio.pause();
    A.trimAudio.removeAttribute('src');
    A.trimAudio.load();
  }
  if (A.trimUrl) { URL.revokeObjectURL(A.trimUrl); A.trimUrl = null; }
}

/** "Čuj od ovde": the chunk from the slider's position in the panel's own player (at 0 the whole chunk). */
async function hearTrim() {
  const open = A.trimOpen;
  if (!open || !A.article) return;
  const id = A.article.id;
  const which = { ...A.which };
  let rec;
  try {
    rec = await store.getChunk(open.hash);
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true); // the panel stays, nothing changed (rev 3)
    return;
  }
  if (!trimSame(id, which, open)) return; // rev 4: another panel, a switch, article or reading: nothing changed
  if (!rec || rec.createdAt !== open.createdAt) {
    // the audio is gone or was replaced (rev 3); rev 4: closed and re-planned only while nothing is busy
    if (!trimLive(id, which, open)) return;
    closeTrim();
    await refreshPlan();
    return;
  }
  if (A.trimUrl) URL.revokeObjectURL(A.trimUrl);
  A.trimUrl = URL.createObjectURL(joinWav([rec.pcm], { starts: [trimStart(A.trimAt / 10)] }));
  A.trimAudio.src = A.trimUrl;
  A.trimAudio.play().catch(() => {});
}

/** "Primeni" (R12–R14, E14): the cut point stored on the reading; the stored audio is not changed. */
async function applyTrim() {
  if (!A.trimOpen || busy() || A.switching || !A.article) return;
  const id = A.article.id;
  const which = { ...A.which };
  const open = A.trimOpen;
  const { hash } = open;
  const start = trimStart(A.trimAt / 10);
  let rec;
  try {
    rec = await store.getChunk(hash);
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true); // nothing written, the panel stays (rev 3)
    return;
  }
  if (!trimLive(id, which, open)) return; // rev 4: a run, try or switch started, or another panel: nothing written
  // rev 3: the audio the slider was set on must still be the stored one; rev 4: A.trimOpen is still [open] here
  if (!rec || rec.createdAt !== open.createdAt || !Number.isFinite(rec.createdAt)
    || !validTrim(start, partSamples(rec.pcm))) {
    closeTrim();
    await refreshPlan();
    return;
  }
  try {
    await writeArticle(id, (s) => withTrim(s, which, hash, start, rec.createdAt));
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true);
    return;
  }
  if (!trimLive(id, which, open)) return; // rev 4: the cut is stored; the next plan shows it
  closeTrim();
  await refreshPlan(); // the row's player is remade (its start changed) and the WAV rebuilt when every chunk is done
}

/** "Poništi skraćivanje" (R12): the cut point removed; no confirmation, it can be applied again. */
async function undoTrim(hash) {
  if (busy() || A.switching || !A.article) return;
  const id = A.article.id;
  const which = { ...A.which };
  try {
    await writeArticle(id, (s) => withoutTrim(s, which, hash));
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('errStorage', e.message), true);
    return;
  }
  if (!trimLive(id, which)) return; // rev 4: a run, try or switch started meanwhile: no close, no re-plan
  if (A.trimOpen?.hash === hash) closeTrim();
  await refreshPlan();
}

function setState(index, s) {
  if (!A.states[index]) return;
  A.states[index] = s;
  renderChunks();
}

/**
 * The WAV of the plan of [token]: attached only if, after all the reads, that plan is still the current one and the
 * same article is open (rev 3), so an older build never shows the audio of a plan a newer edit replaced.
 */
async function buildWav(token) {
  const id = A.article?.id;
  const plan = A.plan;
  const pauseS = A.resolved?.settings.pauseS; // the reading's pause, taken when the build starts (R21)
  const r = reading(); // try-trim R14: the reading's cut points, taken when the build starts too
  const parts = [];
  const starts = [];
  for (const c of plan) {
    const rec = await store.getChunk(c.hash);
    if (!rec) { if (token === A.planToken) releaseWav(); return; }
    parts.push(rec.pcm);
    starts.push(trimFor(r, c.hash, rec.createdAt)); // rev 3, R12: a cut made on other audio is not applied
  }
  if (token !== A.planToken || !id || A.article?.id !== id) return; // discarded: nothing attached, no URL made
  releaseWav();
  A.wav = joinWav(parts, { ...(pauseS == null ? {} : { pauseS }), starts });
  A.url = URL.createObjectURL(A.wav);
  const audio = $('#art-audio');
  audio.src = A.url;
  audio.hidden = false;
  $('#art-listen').hidden = false;
  $('#art-download').hidden = false;
  $('#art-download-mp3').hidden = false;
}

function releaseWav() {
  cancelMp3();
  const audio = $('#art-audio');
  audio.pause();
  if (A.url) { URL.revokeObjectURL(A.url); A.url = null; }
  audio.removeAttribute('src');
  audio.load();
  audio.hidden = true;
  $('#art-listen').hidden = true;
  $('#art-download').hidden = true;
  $('#art-download-mp3').hidden = true;
  A.wav = null;
}

/** "Preuzmi MP3" (article-tts-mp3): the WAV as it is now, encoded in a worker and downloaded; never stored. */
async function downloadMp3() {
  if (!A.wav || !A.article || A.mp3) return;                       // R7: one encoding at a time
  const wav = A.wav;
  const name = mp3Name(A.article.title, A.which.voice, A.which.preset); // R9: taken at the press
  const job = { cancelled: false, handle: null };
  A.mp3 = job;
  const msg = $('#art-msg');
  if ([t('artMp3Failed'), t('artMp3Offline')].includes(msg.textContent)) showMsg(msg, ''); // R10: only ours
  const b = $('#art-download-mp3');
  b.disabled = true;
  b.textContent = t('artMp3Busy', 0);
  try {
    const { encodeInWorker } = await import('./mp3.js');           // R12: loaded on the first press
    if (job.cancelled) return;
    job.handle = encodeInWorker(wav, {
      makeWorker: () => new Worker(new URL('./mp3-worker.js', import.meta.url), { type: 'module' }),
      onProgress: (f) => { if (!job.cancelled) b.textContent = t('artMp3Busy', Math.floor(f * 100)); },
    });
    const mp3 = await job.handle.promise;
    if (job.cancelled || !mp3 || A.wav !== wav) return;            // R11, E14: the WAV changed meanwhile
    A.deps.downloadBlob(mp3, name);
  } catch (e) {
    if (job.cancelled) return;
    console.warn(e);
    showMsg(msg, t(navigator.onLine === false && !MP3_OWN.includes(e?.kind) ? 'artMp3Offline' : 'artMp3Failed'), true);
  } finally {
    if (A.mp3 === job) { A.mp3 = null; resetMp3Button(); }
  }
}

/** Stops the encoding in progress (R11): the worker ends, nothing is downloaded, no message. */
function cancelMp3() {
  const job = A.mp3;
  if (!job) return;
  job.cancelled = true;
  job.handle?.cancel();
  A.mp3 = null;
  resetMp3Button();
}

function resetMp3Button() {
  const b = $('#art-download-mp3');
  b.disabled = false;
  b.textContent = t('artDownloadMp3');
}

function stopCountdown() {
  clearInterval(A.countdown);
  A.countdown = 0;
}

function countdown(ms, why) {
  stopCountdown();
  const key = why === 'perMinute' ? 'artWaitQuota' : why === 'busy' ? 'artWaitBusy' : 'artWaitGap';
  const end = Date.now() + ms;
  const tick = () => showMsg($('#art-msg'), t(key, Math.max(0, Math.ceil((end - Date.now()) / 1000))));
  tick();
  A.countdown = setInterval(tick, 1000);
}

// ------------------------------------------------------------------ the run

/**
 * "Pročitaj naglas" / "Nastavi" ([only] null), "Pokušaj ponovo" for one failed chunk, or with [redo] "Pročitaj
 * ponovo" for one chunk that has audio (R23).
 */
async function startRun(only, redo = false) {
  // one start at a time (rev 4): set on the click, before any await, so a double click starts nothing twice
  if (A.running || A.starting || !A.article) return;
  A.starting = true;
  updateRunning();
  try {
    await startGuarded(only, redo && only != null);
  } finally {
    A.starting = false;
    updateRunning();
  }
}

async function startGuarded(only, redo) {
  const g = loadSettings();
  if (!g) { A.deps.openSettings(); return; }
  showMsg($('#art-msg'), '');
  await flushPreview();
  if (!A.article) return;
  if (!A.plan.length) { showMsg($('#art-msg'), t('artErrEmpty'), true); return; }
  const article = A.article;
  try {
    if (navigator.locks?.request) {
      let granted = false;
      await navigator.locks.request(`${STORAGE}-tts-${article.id}`, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        granted = true;
        await runLocked(g, only, redo);
      });
      if (!granted) showMsg($('#art-msg'), t('artOtherTab'), true);
    } else {
      await runLocked(g, only, redo);
    }
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('artFailed', e?.message || String(e)), true);
  }
}

async function runLocked(g, only, redo) {
  if (!A.article) return;
  // another tab may have saved chunks since this view was drawn
  await refreshPlan();
  if (!A.plan.length) { showMsg($('#art-msg'), t('artErrEmpty'), true); return; }
  if (only != null) {
    // a retry (or a redo) that is no longer valid (the paragraph changed, or another tab saved the chunk) sends
    // nothing (rev 4)
    const k = A.plan.findIndex((c) => c.hash === only);
    if (k < 0 || A.states[k]?.state !== (redo ? 'done' : 'failed')) { showMsg($('#art-msg'), t('artRetryGone')); return; }
  }
  if (!redo && A.states.every((s) => s.state === 'done')) return; // refreshPlan has built the WAV: no dialog
  const doneCount = A.states.filter((s) => s.state === 'done').length;
  const requests = only != null ? 1 : A.states.filter((s) => s.state === 'todo').length;
  if (requests === 0) { showMsg($('#art-msg'), t('artIncomplete'), true); return; }

  // A start sends only what was confirmed (rev 5, privacy): from here on only these captured values are used, and
  // after every await the same article must still be open with the same plan, voice and use case (R26). Otherwise
  // nothing is sent and no message is shown (the view already shows whatever the user moved to).
  const cur = A.article;
  const plan = A.plan;
  const token = A.planToken;
  const which = { ...A.which };
  const settings = A.resolved.settings;
  const speech = A.speech;
  // rev 4: a preview carried to this voice and never edited is the one the plan was made from
  const carry = A.carry && A.carry.which.voice === which.voice && A.carry.which.preset === which.preset ? A.carry : null;
  const doneHashes = new Set(plan.filter((c, i) => A.states[i]?.state === 'done').map((c) => c.hash));
  const same = () => A.article?.id === cur.id && A.planToken === token
    && A.which.voice === which.voice && A.which.preset === which.preset;

  const id = await keyId(g.key);
  if (!same()) return;
  if (!isAcknowledged(id)) {
    const ok = await A.deps.choose(t('artPrivacyTitle'), t('artPrivacyText'), [
      { label: t('cancel'), value: false, cls: 'ghost' },
      { label: t('artPrivacyOk'), value: true, cls: 'primary' },
    ]);
    if (ok !== true || !same()) return;
    acknowledge(id);
  }
  const { used } = loadUsage(id);
  const left = remaining(used);
  const chars = plan.reduce((n, c) => n + c.text.length, 0);
  let text = t('artConfirmText', requests, doneCount, used, DAILY_LIMIT, left, mss(estimateSeconds(chars)));
  if (redo) text += ` ${t('artRedoNote')}`;
  if (requests > left) text += ` ${t('artConfirmOver')}`;
  if (!(await A.deps.confirmBox(t('artConfirmTitle'), text, t('artSend'))) || !same()) return;
  // the parts that will be sent, as [requests] counts them (review of ad7cb53: failed parts are not sent here)
  const todoChars = plan.filter((c, i) => (only != null ? c.hash === only : A.states[i]?.state === 'todo'))
    .reduce((n, c) => n + c.text.length, 0);
  if (!(await A.deps.gemLimitOk({ requests, audioSec: estimateSeconds(todoChars) })) || !same()) return;
  await store.persist(); // Firefox may wait here on its permission prompt
  if (!same()) return;

  // the reading's model, recipe and settings are set at the first run, on the stored record (R18), with (rev 4) a
  // carried preview stored first unless the reading got one meanwhile; a start cancelled above wrote nothing
  let record = cur;
  try {
    record = (await writeArticle(cur.id, (s) => withSettings(carry ? withPreviewIfMissing(s, which, carry.preview) : s,
      which, { model: TTS_MODEL, recipe: speech.recipe, settings }))) ?? cur;
    if (carry && A.carry === carry) A.carry = null; // written now
  } catch (e) { console.error(e); }
  if (!same()) return;
  // the run keeps the article's id: the view may be left (after a stop) while a save finishes
  const controller = new AbortController();
  let endRun;
  const ended = new Promise((resolve) => { endRun = resolve; });
  A.running = { controller, articleId: cur.id, ended };
  updateRunning();

  let res;
  try {
    res = await runReading({
      chunks: plan,
      has: (hash) => store.hasChunk(hash),
      failed: readingOf(record, which).failed,
      only,
      redo,
      synth: (chunk, { signal, onSend, onWait }) => synthesize(g.key, chunk, { voice: which.voice, style: speech.style,
        signal, onSend, onWait }),
      save: async (hash, { pcm, finish }) => {
        doneHashes.add(hash);
        const progress = { done: plan.filter((c) => doneHashes.has(c.hash)).length, total: plan.length };
        const next = await store.saveChunk(hash, { pcm: new Blob([pcm]), finish, createdAt: Date.now() }, cur.id,
          (s) => withChunkSaved(s, which, hash, progress));
        if (next && A.article?.id === cur.id) A.article = next;
      },
      fail: (hash, reason) => writeArticle(cur.id, (s) => withChunkFailed(s, which, hash, reason)),
      lastSentAt: () => loadUsage(id).lastAt,
      onSend: () => { markSent(id, new Date()); usage.record('voice'); },
      onAnswer: (r) => {
        addUsage(id, new Date());
        // the audio that came, 16-bit samples at RATE (usage.js counts minutes of audio)
        if (r?.pcm) usage.record('voice', { requests: 0, audioSec: r.pcm.length / 2 / RATE });
      },
      signal: controller.signal,
      onEvent: (e) => {
        if (A.article?.id !== cur.id) return;
        if (e.type === 'wait') { setState(e.index, { state: 'wait' }); countdown(e.ms, e.why); }
        else if (e.type === 'send') { stopCountdown(); showMsg($('#art-msg'), ''); setState(e.index, { state: 'sending' }); }
        else if (e.type === 'saved') {
          // try-trim R15, E17: the row's player is remade with the new audio (its cut point went with the save)
          const h = plan[e.index]?.hash;
          if (A.trimOpen?.hash === h) closeTrim(); // rev 3: the slider was set on the old audio
          const others = (map) => new Set([...map].filter(([, p]) => p.hash !== h).map(([k]) => k));
          releasePlayers(A.rowPlayers, others(A.rowPlayers));
          // rev 4 (E10, E29): a try sample with the same key plays the new audio too
          const tryPlayers = A.tryBox?.players;
          if (tryPlayers) {
            const keep = others(tryPlayers);
            if (keep.size < tryPlayers.size) { releasePlayers(tryPlayers, keep); renderTry(); }
          }
          setState(e.index, { state: 'done', finish: e.finish });
        }
        else if (e.type === 'failed') { setState(e.index, { state: 'failed', reason: e.reason }); }
      },
    });
  } catch (e) {
    console.error(e);
    res = { outcome: 'storage', error: e };
  } finally {
    stopCountdown();
    A.running = null;
    endRun();
  }
  if (A.article?.id !== cur.id) { renderArticles(); return; }
  // the first run stored the settings: the reading now keeps them (R18)
  A.resolved = resolveSettings(reading(), A.presets) ?? A.resolved;
  renderSetup();
  await refreshPlan();
  if (A.article?.id !== cur.id) return; // the view was left meanwhile
  showOutcome(res, which);
}

function showOutcome(res, which) {
  const msg = $('#art-msg');
  switch (res.outcome) {
    // R26 (rev 3): the run's captured voice and use case, never the view's current ones
    case 'done': showMsg(msg, t('artDone', wavName(A.article.title, which.voice, which.preset))); break;
    case 'stopped': showMsg(msg, t('artStopped')); break;
    case 'dayLimit':
      showMsg(msg, t('artDayLimit', nextReset().toLocaleTimeString('sr-Latn', { hour: '2-digit', minute: '2-digit' })), true);
      break;
    case 'noAudio':
      // a redo that got no audio kept the chunk's audio (R23); otherwise the failed row says why, with its retry button
      if (res.kept) showMsg(msg, t('artRedoKept', res.reason), true);
      else showMsg(msg, '');
      break;
    case 'storage': showMsg(msg, t('artStorage', res.error?.message ?? ''), true); break;
    case 'incomplete': showMsg(msg, t('artIncomplete'), true); break;
    case 'unsent': showMsg(msg, t('artUnsent')); break; // the button reads "Nastavi"
    case 'error': showMsg(msg, errorText(res.error, which.voice), true); break;
    default: showMsg(msg, '');
  }
}

/** The text of a run's error (a reading's or a try's), with [voice] for a voice Google refuses. */
function errorText(e, voice) {
  const kind = e instanceof TtsError ? e.kind : '';
  if (kind === 'noModel') return t('artNoModel', TTS_MODEL);
  if (kind === 'notInTier') return t('artNotInTier', TTS_MODEL);
  if (kind === 'badKey') return t('artBadKey');
  if (kind === 'network') return t('artNetwork');
  // R22: no fallback to another voice; the user picks one
  if (kind === 'badVoice') return t('artBadVoice', voice, e.detail);
  return t('artFailed', e?.detail || e?.message || String(e));
}

// ------------------------------------------------------------------ "Probaj na mom tekstu" (article-tts-try-trim)

/** The try dialog (R2, E1–E3): every voice, starred first, the open voice and the use case's suggestions ticked. */
function openTry() {
  if (!A.article || busy() || A.switching) return;
  if (!loadSettings()) { A.deps.openSettings(); return; }
  const text = sampleText($('#art-preview').value, LEXICON);
  if (text === '') { showMsg($('#art-msg'), t('artErrEmpty'), true); return; }
  const marks = loadVoiceMarks();
  const rows = tryVoiceRows(marks, { current: A.which.voice, presetId: A.which.preset });
  $('#art-try-voices').replaceChildren(...rows.map((row) => {
    const li = el('li');
    const label = el('label', 'inline-check');
    const box = el('input', 'art-try-voice');
    box.type = 'checkbox';
    box.value = row.name;
    box.checked = row.checked;
    label.append(box, el('span', '', optionLabel(row.name, marks) + (row.current ? ` · ${t('artTryCurrent')}` : '')
      + (row.suggested ? ` · ${t('artTrySuggested')}` : '')));
    li.append(label);
    return li;
  }));
  $('#art-try-sample').textContent = t('artTrySample', text.length);
  updateTryCount();
  $('#dlg-art-try').showModal();
}

/** The voices ticked in the dialog, in list order. */
function checkedTryVoices() {
  return [...document.querySelectorAll('#art-try-voices .art-try-voice')].filter((b) => b.checked).map((b) => b.value);
}

function updateTryCount() {
  const names = checkedTryVoices();
  $('#art-try-count').textContent = t('artTryCount', names.length, TRY_MIN, TRY_MAX);
  $('#art-try-go').disabled = !canSendTry(names);
}

/** A try is a run (R10): one start at a time, set before any await. */
async function startTry(names) {
  if (A.running || A.starting || !A.article) return;
  A.starting = true;
  updateRunning();
  try {
    await tryGuarded(names);
  } finally {
    A.starting = false;
    updateRunning();
  }
}

async function tryGuarded(names) {
  const g = loadSettings();
  if (!g) { A.deps.openSettings(); return; }
  showMsg($('#art-msg'), '');
  await flushPreview();
  if (!A.article) return;
  const article = A.article;
  try {
    if (navigator.locks?.request) {
      let granted = false;
      await navigator.locks.request(`${STORAGE}-tts-${article.id}`, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        granted = true;
        await tryLocked(g, names);
      });
      if (!granted) showMsg($('#art-msg'), t('artOtherTab'), true);
    } else {
      await tryLocked(g, names);
    }
  } catch (e) {
    console.error(e);
    showMsg($('#art-msg'), t('artFailed', e?.message || String(e)), true);
  }
}

async function tryLocked(g, names) {
  if (!A.article || !A.resolved) return;
  // R5: a try sends only what was confirmed: these captured values, checked with same() after every await
  const cur = A.article;
  const which = { ...A.which };
  const settings = A.resolved.settings;
  const presetName = A.resolved.name;
  const preview = $('#art-preview').value;
  const token = A.planToken;
  const same = () => A.article?.id === cur.id && A.planToken === token && A.which.voice === which.voice
    && A.which.preset === which.preset && $('#art-preview').value === preview;

  // R3: the reading's settings and the speech options of the whole preview, as the reading's plan has them
  const speech = speechOptions(settings, preview);
  const text = sampleText(preview, LEXICON);
  if (text === '') { showMsg($('#art-msg'), t('artErrEmpty'), true); return; }
  const samples = await planSamples(text, names, { model: TTS_MODEL, recipe: speech.recipe, instruction: speech.style,
    speed: speech.speed });
  const cached = [];
  for (const s of samples) cached.push(await store.hasChunk(s.hash));
  if (!same()) return;
  const found = samples.filter((s, i) => cached[i]).map((s) => s.hash);
  const requests = samples.length - found.length;

  if (requests === 0) {
    // R4, E5: every sample cached: no notice, no confirmation, no request
    try { await writeArticle(cur.id, (s) => withSamples(s, found)); } catch (e) { console.error(e); }
    if (!same()) return;
    showTry(samples, cached, presetName, text.length);
    showMsg($('#art-msg'), t('artTryDone'));
    return;
  }

  const id = await keyId(g.key);
  if (!same()) return;
  if (!isAcknowledged(id)) {
    const ok = await A.deps.choose(t('artPrivacyTitle'), t('artPrivacyText'), [
      { label: t('cancel'), value: false, cls: 'ghost' },
      { label: t('artPrivacyOk'), value: true, cls: 'primary' },
    ]);
    if (ok !== true || !same()) return;
    acknowledge(id);
  }
  const { used } = loadUsage(id);
  const left = remaining(used);
  // rev 4 (R4, E29): only the voices whose samples will be sent; cached ones cost nothing
  const sent = samples.filter((s, i) => !cached[i]).map((s) => s.voice).join(', ');
  let msg = t('artTryConfirmText', requests, sent, presetName, used, DAILY_LIMIT, left);
  if (requests > left) msg += ` ${t('artTryOver')}`;
  if (!(await A.deps.confirmBox(t('artConfirmTitle'), msg, t('artSend'))) || !same()) return;
  const tryChars = samples.filter((x) => !found.includes(x.hash)).reduce((n, x) => n + (x.text?.length ?? 0), 0);
  if (!(await A.deps.gemLimitOk({ requests, audioSec: estimateSeconds(tryChars) })) || !same()) return;
  await store.persist(); // Firefox may wait here on its permission prompt
  if (!same()) return;
  if (found.length) {
    try { await writeArticle(cur.id, (s) => withSamples(s, found)); } catch (e) { console.error(e); }
    if (!same()) return;
  }

  showTry(samples, cached, presetName, text.length);
  const box = A.tryBox;
  const controller = new AbortController();
  let endRun;
  const ended = new Promise((resolve) => { endRun = resolve; });
  A.running = { controller, articleId: cur.id, ended, kind: 'try' };
  updateRunning();

  const setRow = (index, state, reason = '') => {
    const row = box.rows[index];
    if (!row) return;
    row.state = state;
    row.reason = reason;
    renderTry();
  };
  let res;
  try {
    res = await runTry({
      samples,
      has: (h) => store.hasChunk(h),
      synth: (s, { signal, onSend, onWait }) => synthesize(g.key, s.text, { voice: s.voice, style: speech.style, signal,
        onSend, onWait }),
      save: async (hash, { pcm, finish }) => {
        // R9: the sample's key recorded on the article in the same transaction as its audio
        const next = await store.saveChunk(hash, { pcm: new Blob([pcm]), finish, createdAt: Date.now() }, cur.id,
          (s) => withSamples(s, [hash]));
        if (next && A.article?.id === cur.id) A.article = next;
      },
      lastSentAt: () => loadUsage(id).lastAt,
      onSend: () => { markSent(id, new Date()); usage.record('voice'); },
      onAnswer: (r) => {
        addUsage(id, new Date());
        // the audio that came, 16-bit samples at RATE (usage.js counts minutes of audio)
        if (r?.pcm) usage.record('voice', { requests: 0, audioSec: r.pcm.length / 2 / RATE });
      },
      signal: controller.signal,
      onEvent: (e) => {
        if (A.article?.id !== cur.id || A.tryBox !== box) return;
        if (e.type === 'wait') { setRow(e.index, 'wait'); countdown(e.ms, e.why); }
        else if (e.type === 'send') { stopCountdown(); showMsg($('#art-msg'), ''); setRow(e.index, 'sending'); }
        else if (e.type === 'saved') setRow(e.index, 'done');
        else if (e.type === 'skip') {
          // rev 3, R9, E28: a sample cached meanwhile (another tab, or found at the start) is recorded too; not awaited,
          // and for a key already listed withSamples writes nothing
          writeArticle(cur.id, (s) => withSamples(s, [samples[e.index].hash])).catch((err) => console.error(err));
          setRow(e.index, 'done');
        }
        else if (e.type === 'failed') setRow(e.index, 'noAudio', e.reason);
        else if (e.type === 'refused') { stopCountdown(); setRow(e.index, 'refused', e.reason); }
      },
    });
  } catch (e) {
    console.error(e);
    res = { outcome: 'storage', error: e };
  } finally {
    stopCountdown();
    A.running = null;
    endRun();
  }
  if (A.article?.id !== cur.id) { renderArticles(); return; }
  if (A.tryBox === box) {
    box.rows.forEach((row, i) => {
      // rev 3: also a row whose sample ended in an outcome runTry does not list (its audio not kept)
      if (['todo', 'wait', 'sending'].includes(row.state) || res.results?.[i]?.state === 'notDone') row.state = 'notDone';
    });
    renderTry();
  }
  await refreshPlan(); // a sample may be one of this reading's chunks (E10)
  if (A.article?.id !== cur.id) return;
  showTryOutcome(res, samples);
}

/** The try's results box (R8), replacing the previous one. */
function showTry(samples, cached, presetName, length) {
  clearTry();
  A.tryBox = { rows: samples.map((s, i) => ({ voice: s.voice, hash: s.hash, state: cached[i] ? 'done' : 'todo',
    reason: '' })), players: new Map() };
  $('#art-try-head').textContent = t('artTryHead', presetName, length);
  renderTry();
  $('#art-try-box').hidden = false;
}

function tryStateText(row) {
  switch (row.state) {
    case 'todo': case 'wait': return t('artChunkWait');
    case 'sending': return t('artChunkSending');
    case 'noAudio': return t('artChunkFailed', row.reason);
    case 'refused': return t('artTryRefused', row.reason);
    case 'notDone': return t('artTryNotDone');
    default: return '';
  }
}

function renderTry() {
  const box = A.tryBox;
  if (!box) return;
  $('#art-try-results').replaceChildren(...box.rows.map((row) => {
    const li = el('li', row.state === 'noAudio' || row.state === 'refused' ? 'art-try-row failed' : 'art-try-row');
    li.append(el('strong', '', row.voice), el('span', 'muted', tryStateText(row)));
    if (row.state === 'done') {
      li.append(playerFor(box.players, row.hash, row.hash, 0, null, 'art-try-audio', t('artTryAudio', row.voice)));
    }
    return li;
  }));
}

/** The results box and its players removed (leaving or opening an article, R8). */
function clearTry() {
  releasePlayers(A.tryBox?.players ?? new Map());
  A.tryBox = null;
  $('#art-try-box').hidden = true;
  $('#art-try-results').replaceChildren();
}

/** R7: how a try ended; the samples finished so far keep their players. */
function showTryOutcome(res, samples) {
  const msg = $('#art-msg');
  switch (res.outcome) {
    case 'done': showMsg(msg, t('artTryDone')); break;
    case 'incomplete': showMsg(msg, t('artTryIncomplete'), true); break; // rev 3: a row says "nije gotovo"
    case 'stopped': showMsg(msg, t('artStopped')); break;
    case 'dayLimit':
      showMsg(msg, t('artTryDayLimit', nextReset().toLocaleTimeString('sr-Latn', { hour: '2-digit', minute: '2-digit' })), true);
      break;
    case 'storage': showMsg(msg, t('artStorage', res.error?.message ?? ''), true); break;
    case 'error': showMsg(msg, errorText(res.error, samples[res.index]?.voice), true); break;
    default: showMsg(msg, '');
  }
}
