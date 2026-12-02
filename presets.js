// Reading presets (article-tts-presets, 30 Nov 2026): the voice names, the four shipped use cases, the user's own
// presets in localStorage (per brand, never in bundles), the settings a reading stores at its first run, and the
// speech options of a reading (recipe, style, speed). Recipe 3 follows from the style: a structured prompt whose style
// is not read aloud (measured 30 Nov 2026 at ~250, 4,314 and 5,218 characters, Kore, sr-RS). Gemini TTS has no speed
// field, so speed is a sentence appended to the style (the serbian-voice skill's rule). No page code and no storage
// access at import time, so all of it can be tested.

import { toCyrillic } from './text.js';
import { ijekavianCount, IJE_MIN } from './reading.js';
import { articleSlug, isUsedReading } from './article.js';
import { VOICE_NAMES } from './voices.js';

const STORE_KEY = `${globalThis.BRAND?.storage ?? 'transkript'}-tts-presets`; // per brand (brand.js)
const STORE_VERSION = 1; // later use cases (D12) add fields with a new version

export const VOICES = VOICE_NAMES; // the voice catalog's names (voices.js, article-tts-voice-list R6)
export const DEFAULT_VOICE = 'Kore';      // D10
export const DEFAULT_PRESET = 'clanak';   // D10: the default use case of both brands
export const MAX_STYLE = 500;             // gate 1, 30 Nov 2026: "about 500 characters"
export const MAX_NAME = 60;
export const SPEEDS = Object.freeze({ slower: -10, normal: 0, faster: 10 });
export const SPEED_SENTENCE = Object.freeze({ '-10': ' Čitaj malo sporije nego obično.', '0': '',
  '10': ' Čitaj malo brže nego obično.' });   // serbian_voice.py instruction()
export const INTROS = Object.freeze(['naslovAutor', 'naslov', 'bez']);

const shipped = (p) => Object.freeze({ voice: DEFAULT_VOICE, pauseS: 0.8, maxChars: 6000, ...p, shipped: true });

/** R1: the styles of kolumna and bajka are the ones measured with recipe 3 on 30 Nov 2026. */
export const SHIPPED = Object.freeze([
  shipped({ id: 'clanak', name: 'Članak – vest', style: '', speed: 0, intro: 'naslovAutor', removeSource: false,
    template: false }),
  shipped({ id: 'kolumna', name: 'Kolumna',
    style: 'Čitaj na srpskom jeziku (ekavski), razgovorno i toplo, kao da pričaš čitaocu.',
    speed: 0, intro: 'naslovAutor', removeSource: false, template: false }),
  shipped({ id: 'bajka', name: 'Bajka za laku noć',
    style: 'Ti si topao, smiren pripovedač koji deci čita bajku pred spavanje. Čitaj na srpskom jeziku (ekavski), polako i izražajno, sa pauzama između rečenica.',
    speed: -10, intro: 'naslov', removeSource: true, template: false }),
  shipped({ id: 'sopstveni', name: 'Sopstveni', style: '', speed: 0, intro: 'naslovAutor', removeSource: false,
    template: true }),
]);

const SHIPPED_IDS = SHIPPED.map((p) => p.id);
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID = 60;
const SPEED_VALUES = Object.values(SPEEDS);

const isPlain = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const cleanStyle = (s) => s.normalize('NFC').trim();
const okName = (s) => typeof s === 'string' && /[\p{L}\p{N}]/u.test(s.trim()) && s.trim().length <= MAX_NAME;
const okStyle = (s) => typeof s === 'string' && cleanStyle(s).length <= MAX_STYLE;
const okPause = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 3;
const okMax = (n) => Number.isInteger(n) && n >= 1000 && n <= 6000;

/** The settings fields of a preset or a stored reading, checked; null when one is wrong. */
function settingsFields(raw) {
  if (!okStyle(raw.style) || !SPEED_VALUES.includes(raw.speed) || !okPause(raw.pauseS) || !okMax(raw.maxChars)
    || !INTROS.includes(raw.intro) || typeof raw.removeSource !== 'boolean') return null;
  return { style: cleanStyle(raw.style), speed: raw.speed, pauseS: raw.pauseS, maxChars: raw.maxChars, intro: raw.intro,
    removeSource: raw.removeSource };
}

/** A stored user preset checked (R9): null unless every field is valid; only the known fields are kept. */
export function normalizePreset(raw) {
  if (!isPlain(raw)) return null;
  if (typeof raw.id !== 'string' || !ID.test(raw.id) || raw.id.length > MAX_ID || SHIPPED_IDS.includes(raw.id)) return null;
  if (!okName(raw.name) || !VOICES.includes(raw.voice)) return null;
  const s = settingsFields(raw);
  if (!s) return null;
  const num = (n) => (n === undefined ? 0 : n);
  const createdAt = num(raw.createdAt);
  const updatedAt = num(raw.updatedAt);
  if (!Number.isFinite(createdAt) || typeof createdAt !== 'number') return null;
  if (!Number.isFinite(updatedAt) || typeof updatedAt !== 'number') return null;
  const basedOn = raw.basedOn === undefined ? '' : raw.basedOn;
  if (typeof basedOn !== 'string') return null;
  return { id: raw.id, name: raw.name.trim(), voice: raw.voice, ...s, shipped: false, template: false, basedOn, createdAt,
    updatedAt };
}

/** The stored value when it is a version-1 object, else null. Never throws. */
function readStore(storage) {
  try {
    const data = JSON.parse(storage?.getItem(STORE_KEY) ?? 'null');
    return isPlain(data) && data.version === STORE_VERSION ? data : null;
  } catch {
    return null;
  }
}

/** The user's presets as stored (valid ones, stored order, the first of a repeated id). Never throws. */
export function loadUserPresets(storage = globalThis.localStorage) {
  const data = readStore(storage);
  if (!data || !Array.isArray(data.presets)) return [];
  const out = [];
  for (const raw of data.presets) {
    const p = normalizePreset(raw);
    if (p && !out.some((x) => x.id === p.id)) out.push(p);
  }
  return out;
}

/**
 * The ids of deleted user presets (rev 3, R8: never reused, so old readings never attach to a new preset). Valid ids
 * only, each once; anything damaged reads as []. Never throws.
 */
export function loadRetiredIds(storage = globalThis.localStorage) {
  const data = readStore(storage);
  if (!data || !Array.isArray(data.retired)) return [];
  const out = [];
  for (const id of data.retired) if (typeof id === 'string' && ID.test(id) && !out.includes(id)) out.push(id);
  return out;
}

function writeUserPresets(list, retired, storage) {
  const presets = list.map(({ shipped: _s, template: _t, ...rest }) => rest);
  storage.setItem(STORE_KEY, JSON.stringify({ version: STORE_VERSION, presets, retired }));
}

/** Why saveUserPreset refused (rev 3): 'idTaken' (a new preset's id is stored or retired) or 'gone' (the edited one). */
export class PresetError extends Error {
  constructor(kind) {
    super(kind);
    this.name = 'PresetError';
    this.kind = kind;
  }
}

/** Shipped presets, then the user's own (valid ones, stored order). */
export function allPresets(storage = globalThis.localStorage) {
  return [...SHIPPED, ...loadUserPresets(storage)];
}

export function findPreset(id, presets) {
  return (presets ?? []).find((p) => p.id === id);
}

/**
 * Saves a user preset against the list as stored now (rev 3: another tab may have written since the view loaded it):
 * without [editing] it is added, and a stored or retired id throws PresetError('idTaken'); with [editing] it replaces
 * that entry only, and PresetError('gone') when the ids differ or the entry is no longer stored. Never replaces any
 * other preset. Returns the new user list. Throws TypeError for an invalid preset (before writing) and on a storage
 * error.
 */
export function saveUserPreset(preset, storage = globalThis.localStorage, { editing = null } = {}) {
  const p = normalizePreset(preset);
  if (!p) throw new TypeError('Invalid preset');
  const list = loadUserPresets(storage);
  const retired = loadRetiredIds(storage);
  if (editing == null) {
    if (list.some((x) => x.id === p.id) || retired.includes(p.id)) throw new PresetError('idTaken');
    list.push(p);
  } else {
    const k = list.findIndex((x) => x.id === editing);
    if (p.id !== editing || k < 0) throw new PresetError('gone');
    list[k] = p;
  }
  writeUserPresets(list, retired, storage);
  return list;
}

/**
 * Removes a user preset and retires its id (rev 3); a shipped or unknown id leaves the list as it is and writes
 * nothing. Throws on a storage error.
 */
export function deleteUserPreset(id, storage = globalThis.localStorage) {
  const list = loadUserPresets(storage);
  if (SHIPPED_IDS.includes(id) || !list.some((p) => p.id === id)) return list;
  const next = list.filter((p) => p.id !== id);
  const retired = loadRetiredIds(storage);
  if (!retired.includes(id)) retired.push(id);
  writeUserPresets(next, retired, storage);
  return next;
}

/**
 * R8: the slug of the name, cut so that it fits 60 characters with its suffix; a shipped or taken id (stored or
 * retired) gets -2, -3, … (the first that is free).
 */
export function presetId(name, takenIds) {
  const taken = new Set([...SHIPPED_IDS, ...(takenIds ?? [])]);
  // kept within the stored id's 60 characters ("đ" becomes "dj", so a long name can give a longer slug)
  const fit = (suffix) => articleSlug(name).slice(0, MAX_ID - suffix.length).replace(/-+$/, '') + suffix;
  if (!taken.has(fit(''))) return fit('');
  for (let n = 2; ; n++) if (!taken.has(fit(`-${n}`))) return fit(`-${n}`);
}

/**
 * The preset dialog's input checked (R6–R8): {ok: true, preset} or {ok: false, error}. A new preset gets its id from
 * the name, avoiding the user ids of [presets] and the [retired] ids (both read at save time, rev 3); an edit keeps
 * its id, basedOn, createdAt and maxChars.
 */
export function checkPresetInput(input, { presets, retired = [], editing = null, basedOn = '', now = Date.now() }) {
  if (editing != null && SHIPPED_IDS.includes(editing)) return { ok: false, error: 'notEditable' };
  const name = String(input?.name ?? '').trim();
  if (!/[\p{L}\p{N}]/u.test(name)) return { ok: false, error: 'noName' };
  if (name.length > MAX_NAME) return { ok: false, error: 'nameTooLong' };
  const style = cleanStyle(String(input?.style ?? ''));
  if (style.length > MAX_STYLE) return { ok: false, error: 'styleTooLong' };
  // rev 3: a blank pause is not 0 s (a number input gives '' for anything it cannot parse)
  const rawPause = input?.pauseS;
  const blank = rawPause == null || (typeof rawPause === 'string' && rawPause.trim() === '');
  const pause = Number(rawPause);
  if (blank || !okPause(pause)) return { ok: false, error: 'badPause' };
  const voice = input?.voice;
  if (!VOICES.includes(voice)) return { ok: false, error: 'unknownVoice' };
  const speedIn = Number(input?.speed);
  const speed = SPEED_VALUES.includes(speedIn) ? speedIn : SPEEDS.normal;
  const intro = INTROS.includes(input?.intro) ? input.intro : 'naslovAutor';
  const fields = { name, voice, style, speed, pauseS: Math.round(pause * 10) / 10, intro,
    removeSource: input?.removeSource === true };
  const users = (presets ?? []).filter((p) => !p.shipped);
  if (editing != null) {
    const old = findPreset(editing, users);
    if (!old) return { ok: false, error: 'notEditable' };
    return { ok: true, preset: { id: old.id, ...fields, maxChars: old.maxChars, shipped: false, template: false,
      basedOn: old.basedOn ?? '', createdAt: old.createdAt ?? 0, updatedAt: now } };
  }
  const taken = [...users.map((p) => p.id), ...(retired ?? [])];
  return { ok: true, preset: { id: presetId(name, taken), ...fields, maxChars: 6000, shipped: false,
    template: false, basedOn: String(basedOn ?? ''), createdAt: now, updatedAt: now } };
}

/** What a reading stores of its preset at its first run (R18). */
export function settingsOf(preset) {
  return { presetName: preset.name, style: preset.style, speed: preset.speed, pauseS: preset.pauseS,
    maxChars: preset.maxChars, intro: preset.intro, removeSource: preset.removeSource };
}

/** A reading's stored settings checked by the preset rules; null when missing or damaged. */
export function normalizeSettings(raw) {
  if (!isPlain(raw) || typeof raw.presetName !== 'string') return null;
  const s = settingsFields(raw);
  return s ? { presetName: raw.presetName, ...s } : null;
}

/** Equal in every field but the preset's name (R19: a rename alone is no change). */
export function sameSettings(a, b) {
  return a.style === b.style && a.speed === b.speed && a.pauseS === b.pauseS && a.maxChars === b.maxChars
    && a.intro === b.intro && a.removeSource === b.removeSource;
}

/** R4: recipe 3 with a style or a speed sentence, else recipe 2 (the ijekavian change never empties a style). */
export function recipeOf(settings) {
  return settings.style.trim() !== '' || settings.speed !== 0 ? 3 : 2;
}

/**
 * The speech options of a reading (R5, R11, R15): the style with " (ekavski)" turned into " (ijekavski)" when the
 * preview is ijekavian ("text is the source of truth", rev 2), the speed sentence appended, then Cyrillic (no
 * lexicon). The Cyrillic style is both the audio profile and the chunk key's instruction; '' for recipe 2.
 */
export function speechOptions(settings, preview) {
  let base = settings.style.normalize('NFC').trim();
  const count = ijekavianCount(preview);
  const checked = base.includes(' (ekavski)');
  const applied = checked && count >= IJE_MIN;
  if (applied) base = base.replaceAll(' (ekavski)', ' (ijekavski)');
  const styleText = (base + (SPEED_SENTENCE[settings.speed] ?? '')).trim();
  return {
    recipe: styleText ? 3 : 2,
    style: styleText ? toCyrillic(styleText) : '',
    styleText,
    speed: settings.speed,
    max: settings.maxChars,
    pauseS: settings.pauseS,
    ije: { count, checked, applied },
  };
}

/**
 * The settings a reading uses (R18–R20): its stored ones (changed: the preset differs since; deleted: the preset is
 * gone), else its preset's current ones, else null (a reading of a deleted preset that never ran is not offered).
 */
export function resolveSettings(reading, presets) {
  const found = findPreset(reading?.preset, presets);
  const preset = found && !found.template ? found : undefined;
  const stored = normalizeSettings(reading?.settings);
  if (stored) {
    return { settings: stored, stored: true, deleted: !preset, changed: !!preset && !sameSettings(stored, settingsOf(preset)),
      name: preset?.name ?? stored.presetName };
  }
  if (preset) return { settings: settingsOf(preset), stored: false, deleted: false, changed: false, name: preset.name };
  return null;
}

/**
 * The most recently updated usable reading of [readings] (a tie: the later one), or null. Only used readings count
 * (rev 3): one that was only looked at never decides which reading opens.
 */
function latestUsable(readings, presets) {
  let best = null;
  for (const r of readings) {
    if (!VOICES.includes(r?.voice) || !isUsedReading(r) || resolveSettings(r, presets) == null) continue;
    if (!best || (Number(r.updatedAt) || 0) >= (Number(best.updatedAt) || 0)) best = r;
  }
  return best;
}

/** R17: the reading an article opens with; Kore and clanak when it has none. */
export function initialChoice(article, presets) {
  const r = latestUsable(article?.readings ?? [], presets);
  return r ? { voice: r.voice, preset: r.preset } : { voice: DEFAULT_VOICE, preset: DEFAULT_PRESET };
}

/** R17: the use case's most recently updated reading of this article, else the preset's own voice. */
export function choiceForPreset(article, presetId, presets) {
  const r = latestUsable((article?.readings ?? []).filter((x) => x?.preset === presetId), presets);
  return r ? { voice: r.voice, preset: r.preset }
    : { voice: findPreset(presetId, presets)?.voice ?? DEFAULT_VOICE, preset: presetId };
}
