// Articles to be read aloud (article-tts-core, 30 Nov 2026): a newsroom's clanak.md, or pasted text, kept as a
// record of its own ("kind: article") beside the transcripts. The text is stored exactly as it came; the header in
// the leading HTML comment (status, nastao, autor, slika-potpis…) is parsed into fields and is never read aloud.
// Readings (voice + preset) hang off the article, so later features (review rounds, brief, status) can be added as
// new optional fields without a store migration. No page code here, so all of it can be tested.

import { newTranscriptId } from './speech.js';
import { toLatin } from './text.js';

/** The header keys a novinarstvo clanak.md has; any other key is kept too. */
export const HEADER_KEYS = ['status', 'nastao', 'izvor', 'doc', 'autor', 'slika', 'slika-potpis', 'objavljen', 'link-objave'];

const FIELD = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*:\s?(.*)$/;
const TITLE = /^#\s+(.+?)\s*#*\s*$/;

// Backslash escapes are set aside first so an escaped mark ("\*") is never read as emphasis, then put back as the
// plain character. Private-use characters stand in for them meanwhile.
const ESCAPABLE = '\\`*_{}[]()#+-.!>';
const ESC_BASE = 0xe000;

/**
 * Markdown's inline marks removed from one line: images and autolinks dropped, links reduced to their text, code,
 * strong, struck and emphasised text kept without the marks (single * and _ only outside words, so snake_case
 * stays), backslash escapes resolved.
 */
export function stripInline(line) {
  let s = String(line).replace(/\\([\\`*_{}[\]()#+\-.!>])/g, (m, c) => String.fromCharCode(ESC_BASE + ESCAPABLE.indexOf(c)));
  s = s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<https?:\/\/[^>]+>/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(?<![\p{L}\p{N}])\*([^*]+)\*(?![\p{L}\p{N}])/gu, '$1')
    .replace(/(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, '$1');
  return s.replace(/[-]/g, (c) => ESCAPABLE[c.charCodeAt(0) - ESC_BASE]);
}

/**
 * clanak.md or pasted text. Never throws.
 * {header, hasHeader, title, body, error}: header is every `key: value` line of a leading `<!-- … -->` (the last of
 * a repeated key wins); title is the first non-empty body line when it is `# …`; body is the text after the header
 * (BOM removed, line ends as LF), title line included; error is null, 'unclosedHeader' or 'empty'.
 */
export function parseArticle(text) {
  let s = String(text ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/\r\n?/g, '\n');
  const header = {};
  let hasHeader = false;
  let body = s;
  const lead = s.length - s.trimStart().length;
  if (s.startsWith('<!--', lead)) {
    hasHeader = true;
    const end = s.indexOf('-->', lead + 4);
    if (end < 0) return { header: {}, hasHeader, title: '', body: '', error: 'unclosedHeader' };
    for (const line of s.slice(lead + 4, end).split('\n')) {
      const m = FIELD.exec(line);
      if (m) header[m[1]] = m[2].trim();
    }
    body = s.slice(end + 3).replace(/^(?:[ \t]*\n)+/, '');
  }
  const lines = body.split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  const tm = first >= 0 ? TITLE.exec(lines[first]) : null;
  const title = tm ? stripInline(tm[1]).trim() : '';
  const rest = tm ? lines.filter((_, i) => i !== first).join('\n') : body;
  const error = /[\p{L}\p{N}]/u.test(rest) ? null : 'empty';
  return { header, hasHeader, title, body, error };
}

export function newArticleId(now = new Date(), rand = Math.random) {
  return `art-${newTranscriptId(now, rand)}`;
}

/**
 * A new article from pasted or imported text: {ok: true, article} or {ok: false, error} with 'unclosedHeader',
 * 'empty' or 'noTitle'. The title is the text's `# …` line, else the typed one.
 */
export function newArticle({ text, title = '', source = 'paste', fileName = '', now = new Date(), rand = Math.random }) {
  const parsed = parseArticle(text);
  if (parsed.error) return { ok: false, error: parsed.error };
  const name = parsed.title || String(title ?? '').trim();
  if (!name) return { ok: false, error: 'noTitle' };
  const at = now.getTime();
  return {
    ok: true,
    article: {
      id: newArticleId(now, rand),
      kind: 'article',
      title: name,
      text: String(text),
      header: parsed.header,
      source: source === 'file' ? 'file' : 'paste',
      fileName: String(fileName ?? ''),
      createdAt: at,
      savedAt: at,
      readings: [],
    },
  };
}

export function isArticle(rec) {
  return rec?.kind === 'article' && typeof rec.id === 'string';
}

/** 'kore-clanak' for Kore and the "Članak – vest" preset. */
export function readingId(voice, preset) {
  return `${String(voice).toLowerCase()}-${preset}`;
}

/** The article's reading for this voice and preset (a copy), or a new one; the article is never changed. */
export function readingOf(article, { voice, preset }) {
  const id = readingId(voice, preset);
  const r = (article?.readings ?? []).find((x) => x.id === id);
  if (r) return { ...r, made: [...(r.made ?? [])], failed: { ...(r.failed ?? {}) } };
  return { id, voice, preset, model: null, recipe: null, preview: null, made: [], failed: {}, done: 0, total: 0, updatedAt: 0 };
}

/** A copy of the article with [reading] replaced (same id) or added; savedAt = now. Text and header are untouched. */
export function withReading(article, reading, now = Date.now()) {
  const readings = [...(article.readings ?? [])];
  const k = readings.findIndex((x) => x.id === reading.id);
  if (k >= 0) readings[k] = reading;
  else readings.push(reading);
  return { ...article, readings, savedAt: now };
}

// Field-level updates (rev 3), applied to the record as stored, so a preview edited in one tab and a run's progress
// in another never overwrite each other. Each changes only the fields it names (savedAt and the reading's updatedAt
// set to now) and returns [article] itself when nothing changes; none mutates its input.

function changeReading(article, which, change, now) {
  const r = readingOf(article, which);
  const next = change(r);
  if (!next) return article;
  return withReading(article, { ...r, ...next, updatedAt: now }, now);
}

/** Adds the hashes not yet in the reading's `made`, in the given order, after the existing ones. */
export function withMade(article, which, hashes, now = Date.now()) {
  return changeReading(article, which, (r) => {
    const made = [...r.made];
    for (const h of hashes ?? []) if (!made.includes(h)) made.push(h);
    return made.length === r.made.length ? null : { made };
  }, now);
}

const isPlain = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const hasTrim = (r, hash) => isPlain(r?.trims) && Object.hasOwn(r.trims, hash);

/**
 * A chunk's audio was saved: `made` gains it (once), `failed` loses it, done and total set, and (article-tts-try-trim
 * R15) the reading's cut point for it is removed: it was set on the old audio.
 */
export function withChunkSaved(article, which, hash, { done, total }, now = Date.now()) {
  return changeReading(article, which, (r) => {
    const trimmed = hasTrim(r, hash);
    if (r.made.includes(hash) && !(hash in r.failed) && r.done === done && r.total === total && !trimmed) return null;
    const failed = { ...r.failed };
    delete failed[hash];
    const next = { made: r.made.includes(hash) ? r.made : [...r.made, hash], failed, done, total };
    if (trimmed) {
      const trims = trimsOf(r);
      delete trims[hash];
      next.trims = trims;
    }
    return next;
  }, now);
}

// Cut points and samples (article-tts-try-trim, 30 Nov 2026): a reading's `trims` (hash → {start in samples, createdAt
// of the chunk record it was made on}, R12, rev 3) and the article's `samples` (the keys of every try's samples, R9).
// None of these mutates its input.

/**
 * The reading's valid cut points as a new plain object, each {start, createdAt} (start a positive safe integer,
 * createdAt finite; other fields dropped); an entry of any other shape is dropped; {} otherwise.
 */
export function trimsOf(reading) {
  const out = {};
  if (!isPlain(reading?.trims)) return out;
  for (const [h, v] of Object.entries(reading.trims)) {
    if (isPlain(v) && Number.isSafeInteger(v.start) && v.start > 0 && Number.isFinite(v.createdAt)) {
      out[h] = { start: v.start, createdAt: v.createdAt };
    }
  }
  return out;
}

/**
 * The start (samples) of the reading's cut for [hash] when it was made on the audio stored now (its createdAt equals
 * [createdAt], R12, rev 3); else 0: a cut made on audio that was since replaced is ignored.
 */
export function trimFor(reading, hash, createdAt) {
  if (!Number.isFinite(createdAt)) return 0;
  const trims = trimsOf(reading);
  const cut = Object.hasOwn(trims, hash) ? trims[hash] : null;
  return cut && cut.createdAt === createdAt ? cut.start : 0;
}

/**
 * "Primeni" (R12): the reading's cut point for [hash] set to [start] samples on the audio of [createdAt]. Throws
 * TypeError for an invalid start or createdAt.
 */
export function withTrim(article, which, hash, start, createdAt, now = Date.now()) {
  if (!Number.isSafeInteger(start) || start <= 0 || !Number.isFinite(createdAt)) throw new TypeError('Invalid trim');
  return changeReading(article, which, (r) => {
    const trims = trimsOf(r);
    const cur = Object.hasOwn(trims, hash) ? trims[hash] : null;
    if (cur && cur.start === start && cur.createdAt === createdAt) return null;
    trims[hash] = { start, createdAt };
    return { trims };
  }, now);
}

/** "Poništi skraćivanje" (R12): the reading's cut point for [hash] removed. */
export function withoutTrim(article, which, hash, now = Date.now()) {
  return changeReading(article, which, (r) => {
    if (!hasTrim(r, hash)) return null;
    const trims = trimsOf(r);
    delete trims[hash];
    return { trims };
  }, now);
}

/** The keys of the article's samples (R9): the strings of `samples` when it is an array, in order; [] otherwise. */
export function samplesOf(article) {
  return Array.isArray(article?.samples) ? article.samples.filter((h) => typeof h === 'string') : [];
}

/** The article's `samples` gains the hashes not yet in it, in the given order; [article] itself when none is new. */
export function withSamples(article, hashes, now = Date.now()) {
  const samples = samplesOf(article);
  const before = samples.length;
  for (const h of hashes ?? []) if (!samples.includes(h)) samples.push(h);
  if (samples.length === before) return article;
  return { ...article, samples, savedAt: now };
}

/** A chunk came back without audio: failed[hash] = reason. */
export function withChunkFailed(article, which, hash, reason, now = Date.now()) {
  return changeReading(article, which, (r) => (hash in r.failed && r.failed[hash] === reason ? null
    : { failed: { ...r.failed, [hash]: reason } }), now);
}

/** The user's edited preview (null: prepared afresh from the article). */
export function withPreview(article, which, preview, now = Date.now()) {
  return changeReading(article, which, (r) => (r.preview === preview ? null : { preview }), now);
}

/** Progress of the last plan, for the list badge. */
export function withProgress(article, which, { done, total }, now = Date.now()) {
  return changeReading(article, which, (r) => (r.done === done && r.total === total ? null : { done, total }), now);
}

/** The model and recipe of the first run: each set only when it is null or missing. */
export function withModel(article, which, { model, recipe }, now = Date.now()) {
  return changeReading(article, which, (r) => {
    const next = {};
    if (r.model == null) next.model = model;
    if (r.recipe == null) next.recipe = recipe;
    return Object.keys(next).length ? next : null;
  }, now);
}

/**
 * The model, recipe and settings of the first run (article-tts-presets R18): each set only when it is null or
 * missing, so a reading keeps the settings it was started with after its preset is edited or deleted.
 */
export function withSettings(article, which, { model, recipe, settings }, now = Date.now()) {
  return changeReading(article, which, (r) => {
    const next = {};
    if (r.model == null) next.model = model;
    if (r.recipe == null) next.recipe = recipe;
    if (r.settings == null) next.settings = { ...settings };
    return Object.keys(next).length ? next : null;
  }, now);
}

/** "Primeni izmene" (R19): the model, recipe and settings replaced by the preset's current ones. */
export function replaceSettings(article, which, { model, recipe, settings }, now = Date.now()) {
  return changeReading(article, which, (r) => (r.model === model && r.recipe === recipe
    && JSON.stringify(r.settings) === JSON.stringify(settings) ? null : { model, recipe, settings: { ...settings } }), now);
}

/**
 * A reading the user made something of (article-tts-presets R17, rev 3): it has run (model or settings set) or has an
 * edited preview. A reading that was only looked at is not, so it never becomes the "latest" one.
 */
export function isUsedReading(reading) {
  return reading?.model != null || reading?.settings != null || reading?.preview != null;
}

/**
 * What the view writes after each plan (rev 3): done/total and the cached chunks in `made`. Looking at a reading never
 * creates its record; one is created only to record cached chunks (article-tts-core rev 3), and it is not used.
 */
export function withPlanProgress(article, which, { done, total }, found, now = Date.now()) {
  const id = readingId(which.voice, which.preset);
  const stored = (article?.readings ?? []).some((r) => r.id === id);
  if (!stored && !(found ?? []).length) return article;
  return withMade(withProgress(article, which, { done, total }, now), which, found, now);
}

/** The article's most recently updated used reading (a tie: the later one), or null when it has none. */
export function latestReading(article) {
  let best = null;
  for (const r of article?.readings ?? []) {
    if (!isUsedReading(r)) continue;
    if (!best || (Number(r?.updatedAt) || 0) >= (Number(best.updatedAt) || 0)) best = r;
  }
  return best;
}

/**
 * A voice change within the same use case (R17): the new reading starts with the edited preview of the current one
 * when it has none of its own; else [article] itself.
 */
export function carryPreview(article, from, to, now = Date.now()) {
  if (from?.preset !== to?.preset || from?.voice === to?.voice) return article;
  if (readingOf(article, to).preview != null) return article;
  const preview = readingOf(article, from).preview;
  if (preview == null) return article;
  return withPreview(article, to, preview, now);
}

/**
 * The preview carryPreview would write, without writing (rev 4): the view shows it for the new voice and stores it only
 * on that reading's first edit or first run, so a voice that was only looked at stays unused. Null when none applies.
 */
export function carriedPreview(article, from, to) {
  if (from?.preset !== to?.preset || from?.voice === to?.voice) return null;
  if (readingOf(article, to).preview != null) return null;
  return readingOf(article, from).preview ?? null;
}

/** A carried preview stored at the reading's first run (rev 4): only when it has none, so a stored edit is kept. */
export function withPreviewIfMissing(article, which, preview, now = Date.now()) {
  if (readingOf(article, which).preview != null) return article;
  return withPreview(article, which, preview, now);
}

/**
 * The read button says "Nastavi" (R25, K8): some chunk lacks audio and the reading was started before (a chunk is
 * done or failed, or the first run set its model or settings, which happens before any request).
 */
export function showsResume(reading, states) {
  if (!states?.length || states.every((s) => s.state === 'done')) return false;
  return states.some((s) => s.state === 'done' || s.state === 'failed') || reading?.model != null || reading?.settings != null;
}

/** The title as lowercase ASCII, at most 6 words joined by "-"; 'clanak' when nothing is left. */
export function articleSlug(title) {
  const words = toLatin(String(title ?? ''))
    .replace(/[đĐ]/g, 'dj')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 6);
  return words.length ? words.join('-') : 'clanak';
}

/** "fotelja-je-slobodna-ai-ne-mora-kore-clanak.wav" */
export function wavName(title, voice, preset) {
  return `${articleSlug(title)}-${String(voice).toLowerCase()}-${preset}.wav`;
}

/** "fotelja-je-slobodna-ai-ne-mora-kore-clanak.mp3" (article-tts-mp3): the WAV's name with .mp3. */
export function mp3Name(title, voice, preset) {
  return `${articleSlug(title)}-${String(voice).toLowerCase()}-${preset}.mp3`;
}

/**
 * Chunk hashes the article's readings made, and (article-tts-try-trim R9) its samples, that no reading of [others]
 * made and no article of [others] lists in its samples: safe to delete with the article. Readings' hashes first.
 */
export function chunksToDrop(article, others) {
  const kept = new Set();
  for (const o of others ?? []) {
    for (const r of o?.readings ?? []) for (const h of r?.made ?? []) kept.add(h);
    for (const h of samplesOf(o)) kept.add(h);
  }
  const out = new Set();
  for (const r of article?.readings ?? []) for (const h of r?.made ?? []) if (!kept.has(h)) out.add(h);
  for (const h of samplesOf(article)) if (!kept.has(h)) out.add(h);
  return [...out];
}
