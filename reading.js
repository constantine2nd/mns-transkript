// The text that is read aloud, prepared in code and never by the model (article-tts-core, 30 Nov 2026): the article's
// Markdown turned into a plain reading preview the user may edit, then the text that is sent derived from it (NFC,
// the brand's pronunciation lexicon, Cyrillic), cut into chunks of one request each, and each chunk's cache key.
// The cache follows the derived text, so a preview edit or a lexicon change re-voices only the chunks it touches.
// No page code here, so all of it can be tested.
//
// article-tts-try-trim (30 Nov 2026): the sample text of 'Probaj na mom tekstu' (the first piece of at most 300
// characters, request D8) and the samples' keys.

import { parseArticle, stripInline } from './article.js';
import { toCyrillic, toLatin } from './text.js';

/** Bajke, Nov 2026: ≤ ~6,100 characters fit the 16,384-token output; recipe 2 has no instruction. */
export const MAX_CHARS = 6000;

// Bajke (bajke_tts.py IJE_MARKERS, Nov 2026), with Unicode word edges (JavaScript's \b and \w are ASCII only)
const W = '[\\p{L}\\p{N}_]';
export const IJE_MARKERS = new RegExp(`(?<!${W})(?:svijet${W}*|đevojk${W}*|djevojk${W}*|đe|ovđe|bijaše|mjest${W}*|mjesec${W}*|vrijem${W}*|lijep${W}*|sjed${W}*|vjer${W}*|cvijet${W}*|rijek${W}*|dijete|bijel${W}*|vidje${W}*|htje${W}*)(?!${W})`, 'gu');
export const IJE_MIN = 3;               // Bajke prompt_for: 3 or more markers

/** How many ijekavian markers the text has (article-tts-presets R15), counted in Latin, lowercase. */
export function ijekavianCount(text) {
  return [...toLatin(String(text ?? '').normalize('NFC')).toLowerCase().matchAll(IJE_MARKERS)].length;
}

/**
 * A tale's source and copyright lines removed from its end (article-tts-presets R14, the Bajke rule): everything from
 * a line `---` directly followed by a line starting `Izvor`, then everything from a paragraph starting `Copyright:`.
 * Both words are case-sensitive, as in Bajke.
 */
export function stripSource(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n');
  const m = /\n[ \t]*---[ \t]*\n[ \t]*Izvor/.exec(s);
  if (m) s = s.slice(0, m.index);
  s = s.replace(/\n[ \t]*\n[ \t]*Copyright:[\s\S]*$/, '');
  return s.replace(/\s+$/, '');
}

const HEADING = /^#{1,6}\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const REF_DEF = /^\s*\[[^\]]+\]:\s/;
const ENDS_SENTENCE = /[.!?…:]$/;

/** A line compared with the typed title: inline marks, letter case and a trailing full stop ignored. */
const sameAsTitle = (s) => stripInline(s).normalize('NFC').replace(/[\s.!?…:]+$/u, '').trim().toLowerCase();

/**
 * The reading preview (R7), in the article's own script: header and comments gone, the title replaced by the
 * preset's intro ("<naslov>. Piše: <autor>.", "<naslov>." or none; article-tts-presets R13), every other heading a
 * paragraph of its own ending in a full stop, list bullets, quote marks, emphasis, code marks, images and link
 * targets removed, list numbers kept. With removeSource a tale's source and copyright lines go first (R14).
 */
export function prepareReading(article, { intro = 'naslovAutor', removeSource = false } = {}) {
  const parsed = parseArticle(article?.text ?? '');
  let lines = parsed.body.split('\n');
  if (parsed.title) {
    const first = lines.findIndex((l) => l.trim() !== '');
    if (first >= 0) lines.splice(first, 1);
  }
  let source = lines.join('\n');
  if (removeSource) source = stripSource(source);
  lines = source.replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const out = [];
  for (const raw of lines) {
    const h = HEADING.exec(raw);
    if (h) {
      let text = stripInline(h[1]).trim();
      if (text && !ENDS_SENTENCE.test(text)) text += '.';
      out.push('', text, '');
      continue;
    }
    if (RULE.test(raw)) { out.push(''); continue; }
    if (REF_DEF.test(raw)) continue;
    const line = raw
      .replace(/^\s*>\s?/, '')
      .replace(/^\s*[-*+]\s+/, '')
      .replace(/^\s*(\d+)[.)]\s+/, '$1. ');
    out.push(stripInline(line));
  }
  let body = out.map((l) => l.replace(/[ \t]+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const rule = intro === 'naslov' || intro === 'bez' ? intro : 'naslovAutor'; // an unknown rule acts as naslovAutor
  if (rule === 'bez') return body;
  const title = stripInline(article?.title ?? '').trim();
  if (rule === 'naslov' && !parsed.title && sameAsTitle(title)) {
    // a pasted tale starts with its own title line and the title was typed too: it is read once
    const rest = body.split('\n');
    if (sameAsTitle(rest[0]) === sameAsTitle(title)) body = rest.slice(1).join('\n').trim();
  }
  let head = title;
  if (head && !/[.!?…]$/.test(head)) head += '.';
  if (rule === 'naslovAutor') {
    const autor = String(parsed.header.autor ?? '').trim();
    if (autor) head += `${head ? ' ' : ''}Piše: ${autor}.`;
  }
  if (!head) return body;
  return body ? `${head}\n\n${body}` : head;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

function lexiconEntries(lexicon) {
  const map = new Map();
  for (const [k, v] of Object.entries(lexicon ?? {})) {
    if (typeof k !== 'string' || !k || typeof v !== 'string') continue;
    map.set(k.normalize('NFC'), v.normalize('NFC'));
  }
  return map;
}

/**
 * Whole-word replacements from the brand's lexicon ("AI" → "ej-aj"), longest key first, in one pass (a replacement
 * is never replaced again), case-sensitive. Only letters next to a key stop a match: "AI-ja", "„AI" and "5km" match.
 */
export function applyLexicon(text, lexicon = {}) {
  const map = lexiconEntries(lexicon);
  if (map.size === 0) return text;
  const keys = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
  const re = new RegExp(`(?<![\\p{L}\\p{M}])(?:${keys.join('|')})(?![\\p{L}\\p{M}])`, 'gu');
  return text.replace(re, (m) => map.get(m));
}

const UNIT = /(\d+(?:[.,]\d+)?)\s?(%|‰|°C|°|km\/h|km|kg|mg|g|t|cm|mm|m²|m³|m|ml|l|h|min|s|kWh|kW|MW|W|MB|GB|TB|€|\$|£|din\.?|RSD|EUR|USD)(?![\p{L}\p{N}])/gu;

const isCaps = (w) => w === w.toUpperCase() && w !== w.toLowerCase();
const isCased = (w) => w.toUpperCase() !== w.toLowerCase();

/**
 * The all-caps words of one line that may be abbreviations (article-tts-presets R24, K5): nothing on a line whose
 * cased words are all capitals; elsewhere caps words separated only by spaces or tabs form runs, and the words of a
 * run of 1 or 2 are flagged (2 or more letters, not in the lexicon) while a run of 3 or more is a capitals phrase.
 * Neighbours no longer hide each other: "SAD, EU i NATO" flags all three.
 */
function capsWords(line, map) {
  const words = [...line.matchAll(/[\p{L}\p{M}]+/gu)];
  const cased = words.filter((m) => isCased(m[0]));
  if (cased.length && cased.every((m) => isCaps(m[0]))) return [];
  const runs = [];
  let run = null;
  let end = 0;
  for (const m of words) {
    if (!isCaps(m[0])) { run = null; continue; }
    if (run && /^[ \t]+$/.test(line.slice(end, m.index))) run.push(m);
    else { run = [m]; runs.push(run); }
    end = m.index + m[0].length;
  }
  return runs.filter((r) => r.length < 3).flat().filter((m) => [...m[0]].length >= 2 && !map.has(m[0]));
}

/**
 * What the lexicon may need: every all-caps abbreviation (not in a capitals line or a run of 3 or more caps words,
 * so a capitals headline is not flagged word by word) and every number with a unit, each once with its count, in
 * order of first appearance. Never blocks a reading.
 */
export function readingWarnings(text, lexicon = {}) {
  const map = lexiconEntries(lexicon);
  const found = new Map();
  const note = (kind, t, at) => {
    const k = `${kind}\u0000${t}`;
    const e = found.get(k);
    if (e) e.count++;
    else found.set(k, { kind, text: t, count: 1, at });
  };
  let offset = 0;
  for (const line of String(text ?? '').split('\n')) {
    for (const m of capsWords(line, map)) note('abbr', m[0], offset + m.index);
    offset += line.length + 1;
  }
  for (const m of String(text ?? '').matchAll(UNIT)) {
    if (map.has(m[2])) continue;
    note('unit', m[0], m.index);
  }
  return [...found.values()].sort((a, b) => a.at - b.at).map(({ kind, text: t, count }) => ({ kind, text: t, count }));
}

/** The text that is sent: the preview NFC-normalised, then the lexicon, then Cyrillic (R12). */
export function readingText(preview, lexicon = {}) {
  return toCyrillic(applyLexicon(String(preview ?? '').normalize('NFC'), lexicon));
}

/** Packs [parts] greedily into pieces of at most [max] characters joined by [sep]; [cur] is the open piece. */
function pack(parts, sep, max, out, cur) {
  for (const p of parts) {
    if (!cur) { cur = p; continue; }
    if (cur.length + sep.length + p.length <= max) cur += sep + p;
    else { out.push(cur); cur = p; }
  }
  return cur;
}

/** A sentence longer than [max] cut at the last whitespace at or before [max] characters, else at [max]. */
function cutSentence(s, max) {
  const out = [];
  let rest = s;
  while (rest.length > max) {
    const head = rest.slice(0, max + 1);
    let at = -1;
    for (let i = head.length - 1; i > 0; i--) if (/\s/.test(head[i])) { at = i; break; }
    if (at <= 0) { out.push(rest.slice(0, max)); rest = rest.slice(max); }
    else { out.push(rest.slice(0, at).trimEnd()); rest = rest.slice(at).trimStart(); }
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * The text in chunks of at most [max] characters (one request each): whole paragraphs where they fit, a longer
 * paragraph at sentence ends, a longer sentence at its last space before the limit. Deterministic; no text lost.
 */
export function splitChunks(text, max = MAX_CHARS) {
  const paragraphs = String(text ?? '').split(/\n[ \t]*\n/).map((p) => p.trim()).filter(Boolean);
  const out = [];
  let cur = '';
  for (const p of paragraphs) {
    if (p.length <= max) { cur = pack([p], '\n\n', max, out, cur); continue; }
    if (cur) { out.push(cur); cur = ''; }
    const sentences = p.split(/(?<=[.!?…]+["“”»)]*)\s+/).filter(Boolean).flatMap((s) => (s.length > max ? cutSentence(s, max) : [s]));
    cur = pack(sentences, ' ', max, out, '');
  }
  if (cur) out.push(cur);
  return out;
}

/** SHA-256 (lowercase hex) of [model, voice, recipe, instruction, speed, text]: the chunk's audio cache key. */
export async function chunkKey({ model, voice, recipe, instruction = '', speed = 0, text }) {
  const data = new TextEncoder().encode(JSON.stringify([model, voice, recipe, instruction, speed, text]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The chunks to read, with their keys: readingText → splitChunks → chunkKey. */
export async function planChunks(preview, lexicon, { model, voice, recipe, instruction = '', speed = 0, max = MAX_CHARS }) {
  const chunks = splitChunks(readingText(preview, lexicon), max);
  const out = [];
  for (const text of chunks) out.push({ hash: await chunkKey({ model, voice, recipe, instruction, speed, text }), text });
  return out;
}

export const SAMPLE_CHARS = 300; // request D8: "the first ~300 characters"

/**
 * The text of a "Probaj na mom tekstu" sample (article-tts-try-trim R1): the first chunk of at most [max] characters
 * of the reading text, so whole paragraphs or sentences; '' for an empty or blank preview.
 */
export function sampleText(preview, lexicon = {}, max = SAMPLE_CHARS) {
  return splitChunks(readingText(preview, lexicon), max)[0] ?? '';
}

/**
 * One sample per distinct voice, in the order given (a repeated name is skipped), each with the cache key a reading
 * chunk of the same text, voice and settings would have (R3); [] when [text] is ''.
 */
export async function planSamples(text, voices, { model, recipe, instruction = '', speed = 0 }) {
  if (text === '') return [];
  const out = [];
  const seen = new Set();
  for (const voice of voices) {
    if (seen.has(voice)) continue;
    seen.add(voice);
    out.push({ voice, hash: await chunkKey({ model, voice, recipe, instruction, speed, text }), text });
  }
  return out;
}
