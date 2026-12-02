// The Gemini TTS voice catalog (article-tts-voice-list, increment 2b, 30 Nov 2026), and the user's stars and notes per
// voice, kept per brand in this browser's localStorage and never put in bundles or exports. The API has no voice
// listing, so the list is shipped here. The genders and Google's one-word English characters come from memory of
// Google's TTS voice documentation and are not verified against the current docs; gender is by ear (Pulcherrima and
// Achird unconfirmed). The Serbian characters are our own translations of Google's words (masculine, agreeing with
// "glas"), shown with the English word as a tooltip. No imports, no DOM, no storage access at import time and no
// network request, so all of it can be tested.
//
// article-tts-samples (1 Dec 2026): reading the index of the shipped voice samples (samples/index.json, request D7);
// the page fetches and plays them (article-view.js), the build checks them (tools/build.mjs) and
// tools/record-samples.mjs records them.

const STORE_KEY = `${globalThis.BRAND?.storage ?? 'transkript'}-tts-voices`; // per brand (brand.js)
const STORE_VERSION = 1;

const voice = (name, gender, genderSure, character, characterEn, uses = []) =>
  Object.freeze({ name, gender, genderSure, character, characterEn, uses: Object.freeze(uses) });

/** R2: request §4 D5 order; genders and characters not verified (R4). */
export const VOICE_CATALOG = Object.freeze([
  voice('Kore', 'f', true, 'čvrst', 'firm', ['clanak', 'kolumna', 'bajka']),
  voice('Aoede', 'f', true, 'prozračan', 'breezy'),
  voice('Leda', 'f', true, 'mladalački', 'youthful'),
  voice('Zephyr', 'f', true, 'vedar', 'bright'),
  voice('Callirrhoe', 'f', true, 'opušten', 'easy-going'),
  voice('Autonoe', 'f', true, 'vedar', 'bright'),
  voice('Despina', 'f', true, 'uglađen', 'smooth'),
  voice('Erinome', 'f', true, 'jasan', 'clear'),
  voice('Laomedeia', 'f', true, 'poletan', 'upbeat'),
  voice('Achernar', 'f', true, 'mek', 'soft', ['bajka']),
  voice('Gacrux', 'f', true, 'zreo', 'mature'),
  voice('Pulcherrima', 'f', false, 'direktan', 'forward'),
  voice('Vindemiatrix', 'f', true, 'nežan', 'gentle'),
  voice('Sulafat', 'f', true, 'topao', 'warm', ['bajka']),
  voice('Charon', 'm', true, 'informativan', 'informative', ['clanak']),
  voice('Orus', 'm', true, 'čvrst', 'firm', ['kolumna']),
  voice('Fenrir', 'm', true, 'ushićen', 'excitable'),
  voice('Puck', 'm', true, 'poletan', 'upbeat'),
  voice('Enceladus', 'm', true, 'pridahnut', 'breathy'),
  voice('Iapetus', 'm', true, 'jasan', 'clear'),
  voice('Umbriel', 'm', true, 'opušten', 'easy-going'),
  voice('Algieba', 'm', true, 'uglađen', 'smooth'),
  voice('Algenib', 'm', true, 'hrapav', 'gravelly'),
  voice('Rasalgethi', 'm', true, 'informativan', 'informative'),
  voice('Alnilam', 'm', true, 'čvrst', 'firm'),
  voice('Schedar', 'm', true, 'ujednačen', 'even'),
  voice('Achird', 'm', false, 'prijateljski', 'friendly'),
  voice('Zubenelgenubi', 'm', true, 'neusiljen', 'casual'),
  voice('Sadachbia', 'm', true, 'živahan', 'lively'),
  voice('Sadaltager', 'm', true, 'upućen', 'knowledgeable'),
]);

export const VOICE_NAMES = Object.freeze(VOICE_CATALOG.map((v) => v.name));
export const SUGGESTED_USES = Object.freeze(['clanak', 'kolumna', 'bajka']); // the use-case filter's ids, shipped order
export const MAX_NOTE = 200;                       // gate 1 of 2b, 30 Nov 2026

const isPlain = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const KEPT_KEY = /^[A-Za-z]{2,40}$/; // a name removed from the catalog later is kept (E11); never __proto__

/** A note as stored and shown: one line, NFC, at most MAX_NOTE UTF-16 code units, no lone high surrogate at the end. */
export function cleanNote(raw) {
  let s = String(raw ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (s.length > MAX_NOTE) s = s.slice(0, MAX_NOTE).replace(/[\uD800-\uDBFF]$/, '').trim();
  return s;
}

/** The stored value when it is {version: 1, voices: <plain object>}, else null. Never throws. */
function readStore(st) {
  try {
    const data = JSON.parse(st.getItem(STORE_KEY) ?? 'null');
    return isPlain(data) && data.version === STORE_VERSION && isPlain(data.voices) ? data : null;
  } catch {
    return null;
  }
}

/** One stored entry checked: null when damaged, else {star, note} cleaned. */
function cleanEntry(raw) {
  if (!isPlain(raw)) return null;
  if (raw.star !== undefined && typeof raw.star !== 'boolean') return null;
  if (raw.note !== undefined && typeof raw.note !== 'string') return null;
  return { star: raw.star === true, note: cleanNote(raw.note) };
}

const carries = (e) => e.star || e.note !== '';

/** Marks of catalog names only, in catalog order, from an object of cleaned entries. */
function marksOf(entries) {
  const out = {};
  for (const v of VOICE_CATALOG) {
    if (Object.hasOwn(entries, v.name)) {
      const e = cleanEntry(entries[v.name]);
      if (e && carries(e)) out[v.name] = e;
    }
  }
  return out;
}

/** The user's stars and notes (R18). Never throws, never writes. */
export function loadVoiceMarks(storage) {
  try {
    const st = storage ?? globalThis.localStorage;
    const data = readStore(st);
    return data ? marksOf(data.voices) : {};
  } catch {
    return {};
  }
}

/**
 * Saves the given field(s) of one voice into the data as stored now (R19), so another tab's change to another voice
 * or field stays. A change that changes nothing writes nothing. A failed write throws.
 */
export function saveVoiceMark(name, change, storage) {
  if (!VOICE_NAMES.includes(name)) throw new TypeError('Unknown voice');
  const st = storage ?? globalThis.localStorage;
  const data = readStore(st);
  const kept = {};
  if (data) {
    for (const k of Object.keys(data.voices)) {
      if (!KEPT_KEY.test(k)) continue;
      const e = cleanEntry(data.voices[k]);
      if (e && carries(e)) kept[k] = e;
    }
  }
  const cur = kept[name] ?? { star: false, note: '' };
  const next = { star: 'star' in change ? change.star === true : cur.star,
    note: 'note' in change ? cleanNote(change.note) : cur.note };
  if (next.star === cur.star && next.note === cur.note) return marksOf(kept);
  if (carries(next)) kept[name] = next;
  else delete kept[name];
  st.setItem(STORE_KEY, JSON.stringify({ version: STORE_VERSION, voices: kept }));
  return marksOf(kept);
}

/** R10, R13: starred voices first, then the others, each group in catalog order. */
export function voiceOrder(marks) {
  const starred = (n) => marks[n]?.star === true;
  return [...VOICE_NAMES.filter(starred), ...VOICE_NAMES.filter((n) => !starred(n))];
}

/** R13: the label of a voice option. */
export function optionLabel(name, marks) {
  return marks[name]?.star === true ? `★ ${name}` : name;
}

/** R8–R10: the dialog's rows, filtered by gender and use case (AND), starred first. */
export function voiceRows(marks, { gender = 'all', use = 'all' } = {}) {
  const g = gender === 'f' || gender === 'm' ? gender : 'all';
  const u = SUGGESTED_USES.includes(use) ? use : 'all';
  const rows = [];
  for (const name of voiceOrder(marks)) {
    const v = VOICE_CATALOG.find((x) => x.name === name);
    if ((g === 'all' || v.gender === g) && (u === 'all' || v.uses.includes(u))) {
      rows.push({ name, gender: v.gender, genderSure: v.genderSure, character: v.character,
        characterEn: v.characterEn, uses: [...v.uses], star: marks[name]?.star === true, note: marks[name]?.note ?? '' });
    }
  }
  return rows;
}

/** R9 (rev 2): the use-case filter at opening: the article's use case when the filter offers it, else 'all'. */
export function startUseFilter(presetId) {
  return typeof presetId === 'string' && SUGGESTED_USES.includes(presetId) ? presetId : 'all';
}

/** R14, R15: whether "Izaberi za ovaj članak" may switch to [name]; use cases are not looked at (R5). */
export function canChooseVoice(name, { current, busy, switching, deleted }) {
  return VOICE_NAMES.includes(name) && name !== current && !busy && !switching && !deleted;
}

export const TRY_MIN = 2; // gate 1 of 2c, 30 Nov 2026: 2–4 voices per try
export const TRY_MAX = 4;

/**
 * "Probaj na mom tekstu" (article-tts-try-trim R2): every catalog voice, starred first; ticked at opening are the open
 * reading's voice, then the voices suggested for the open use case in catalog order, at most TRY_MAX.
 */
export function tryVoiceRows(marks, { current = null, presetId = null } = {}) {
  const picked = [];
  if (VOICE_NAMES.includes(current)) picked.push(current);
  for (const v of VOICE_CATALOG) if (v.uses.includes(presetId) && v.name !== current) picked.push(v.name);
  const checked = new Set(picked.slice(0, TRY_MAX));
  return voiceOrder(marks).map((name) => ({
    name,
    star: marks[name]?.star === true,
    current: name === current,
    suggested: VOICE_CATALOG.find((v) => v.name === name).uses.includes(presetId),
    checked: checked.has(name),
  }));
}

/** R2, E1: a try may be sent with 2 to 4 distinct catalog voices. */
export function canSendTry(names) {
  return Array.isArray(names) && names.every((n) => VOICE_NAMES.includes(n)) && new Set(names).size === names.length
    && names.length >= TRY_MIN && names.length <= TRY_MAX;
}

// ------------------------------------------------------------------ voice samples (article-tts-samples)

export const SAMPLE_MIN_S = 1;   // gate 1 of 3a, 1 Dec 2026: the sentence takes ~6 s (13 characters a second);
export const SAMPLE_MAX_S = 20;  // shorter or longer means something else was read

/** A voice's sample file: its name in lowercase, .mp3 (no paths, no two voices sharing a file). */
export function sampleFile(name) {
  return `${String(name).toLowerCase()}.mp3`;
}

const SAMPLE_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The shipped samples' index (samples/index.json): the valid entries of catalog voices, in catalog order, each frozen
 * with exactly {file, text, model, recorded, seconds}, and every problem as a sentence. fatal (rev 4): the whole text
 * is not an index (not JSON, or not {version: 1, voices}); entry problems alone leave it an index. Never throws.
 */
export function readSampleIndex(text) {
  let data;
  try {
    data = JSON.parse(String(text ?? ''));
  } catch (e) {
    return { samples: {}, problems: [`not JSON (${e.message})`], fatal: true };
  }
  if (!isPlain(data) || data.version !== 1 || !isPlain(data.voices)) {
    return { samples: {}, problems: ['not {"version": 1, "voices": {…}}'], fatal: true };
  }
  const problems = [];
  const valid = new Set();
  for (const k of Object.keys(data.voices)) {
    if (!VOICE_NAMES.includes(k)) { problems.push(`${k}: not a voice of the catalog`); continue; }
    const e = data.voices[k];
    if (!isPlain(e)) { problems.push(`${k}: not an object`); continue; }
    const before = problems.length;
    if (e.file !== sampleFile(k)) problems.push(`${k}: file must be "${sampleFile(k)}"`);
    if (typeof e.text !== 'string' || !e.text.trim()) problems.push(`${k}: text must be non-empty text`);
    if (typeof e.model !== 'string' || !e.model.trim()) problems.push(`${k}: model must be non-empty text`);
    if (typeof e.recorded !== 'string' || !SAMPLE_DAY.test(e.recorded)) problems.push(`${k}: recorded must be a date YYYY-MM-DD`);
    if (typeof e.seconds !== 'number' || !Number.isFinite(e.seconds) || e.seconds < SAMPLE_MIN_S || e.seconds > SAMPLE_MAX_S) {
      problems.push(`${k}: seconds must be a number from 1 to 20`);
    }
    if (problems.length === before) valid.add(k);
  }
  const samples = {};
  for (const v of VOICE_CATALOG) {
    if (!valid.has(v.name)) continue;
    const { file, text: said, model, recorded, seconds } = data.voices[v.name];
    samples[v.name] = Object.freeze({ file, text: said, model, recorded, seconds });
  }
  return { samples, problems, fatal: false };
}

/** 'samples/<file>' for a voice that has a sample in [samples] (readSampleIndex's), else null. */
export function sampleUrl(name, samples) {
  return isPlain(samples) && VOICE_NAMES.includes(name) && Object.hasOwn(samples, name) ? `samples/${samples[name].file}` : null;
}
