// Reading text aloud with Gemini TTS (article-tts-core, 30 Nov 2026): one request per chunk, the answer's raw PCM
// kept as it came, failures sorted into what waits and retries, what stops the run and what needs the user. Also the
// local count of today's requests per key, the time the free tier's daily limit resets, the once-per-key privacy
// acknowledgement and the joined WAV. No page code here (fetch and storage are injected), so all of it can be tested.
//
// Measured in the Bajke run (Nov 2026): the answer is base64 16-bit mono PCM at 24 kHz; Serbian comes out right with
// Cyrillic text, languageCode sr-RS and no instruction ("recipe 2"); ~13 characters a second; the free tier allows
// 3 requests a minute and 10 a day, and a 429 whose body says "PerDay" is the daily limit. gemini.js is not used for
// the request: it reads the body as JSON and calls a 429 a daily limit only by the wait it asks for.
//
// article-tts-try-trim (30 Nov 2026): a chunk can start later than its audio does (a cut point in whole samples, kept
// with the reading), the safety net of request D16 for a style read aloud; the stored audio is never changed.

import { retryDelayMs, MAX_RETRY_WAIT_MS } from './gemini.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';
const STORE_KEY = `${globalThis.BRAND?.storage ?? 'transkript'}-tts`; // per brand (brand.js)

export const TTS_MODEL = 'gemini-3.8-flash-tts';
export const VOICE = 'Kore';
export const PRESET = Object.freeze({ id: 'clanak', name: 'Članak – vest', recipe: 2, languageCode: 'sr-RS',
  instruction: '', speed: 0, pauseS: 0.8, maxChars: 6000 });
export const RATE = 24000;            // Bajke, Nov 2026: 16-bit mono PCM at 24 kHz
export const GAP_MS = 25_000;         // free tier 3 requests a minute (Bajke, Nov 2026)
export const DAILY_LIMIT = 10;        // free tier, Nov 2026 (verify)
export const CHARS_PER_S = 13;        // 6,072 characters gave 469 s (Bajke, Nov 2026)
export const RETRY_WAIT_MS = [30_000, 60_000, 90_000, 120_000]; // Bajke waited 30 s × try
/**
 * Recipe 3 (article-tts-presets, 30 Nov 2026): the style goes in the one text part as a structured prompt, because
 * this model refuses systemInstruction (HTTP 400 "Developer instruction is not enabled for this model").
 */
export const DIRECTOR_NOTES = 'Read only the transcript below, in Serbian. Do not read these notes or the headings.';
  // 30 Nov 2026: with this structured prompt nothing but the text was spoken (~250, 4,314 and 5,218 characters)

/**
 * A request that did not give an answer. kind: 'perDay' | 'notInTier' | 'perMinute' | 'busy' | 'noModel' | 'badKey' |
 * 'badVoice' | 'failed' | 'network'; the page maps it to its own text.
 */
export class TtsError extends Error {
  constructor(kind, detail = '', { status = 0, retryMs = null } = {}) {
    super(detail || kind);
    this.name = 'TtsError';
    this.kind = kind;
    this.detail = detail;
    this.status = status;
    this.retryMs = retryMs;
  }
}

/**
 * The abortable wait (as gemini.js's). A signal already aborted rejects at once and sets no timer, so a Stop pressed
 * just before a wait never waits it out; the listener goes when the timer fires.
 */
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const reason = () => signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (signal?.aborted) { reject(reason()); return; }
  const onAbort = () => { clearTimeout(timer); reject(reason()); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** Recipe 3's one text part: the style as the audio profile, the director's notes, then the text to read. */
export function structuredPrompt(style, text) {
  return `# AUDIO PROFILE\n${style}\n\n### DIRECTOR'S NOTES\n${DIRECTOR_NOTES}\n\n#### TRANSCRIPT\n${text}`;
}

/**
 * One chunk's request: the Cyrillic text as the only content (recipe 2), or with a style the structured prompt
 * (recipe 3); voice and language; never a systemInstruction.
 */
export function requestBody(text, { voice = VOICE, languageCode = PRESET.languageCode, style = '' } = {}) {
  return {
    contents: [{ role: 'user', parts: [{ text: style ? structuredPrompt(style, text) : text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } }, languageCode },
    },
  };
}

/** Base64 to bytes, with a plain loop (a callback per character is slow on ~1 MB answers). Throws on bad base64. */
export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * The audio of an answer: every inlineData part of the first candidate, joined in order, each part of odd length
 * cut to whole 16-bit samples first (dropping one byte from the joined total misaligned every sample of a later
 * part). {pcm: null} when there is none, with the reason: the finishReason, else the block reason, else 'EMPTY'.
 */
export function parseAudio(body) {
  const cand = body?.candidates?.[0];
  const finish = String(cand?.finishReason ?? '');
  const pieces = [];
  let total = 0;
  for (const part of cand?.content?.parts ?? []) {
    const data = part?.inlineData?.data;
    if (typeof data !== 'string' || !data) continue;
    let bytes;
    try { bytes = base64ToBytes(data); } catch { return { pcm: null, finish, reason: 'BAD_ANSWER' }; } // never throws
    const even = bytes.length - (bytes.length % 2);
    if (even === 0) continue;
    pieces.push(bytes.subarray(0, even));
    total += even;
  }
  if (total === 0) return { pcm: null, finish, reason: finish || String(body?.promptFeedback?.blockReason ?? '') || 'EMPTY' };
  const pcm = new Uint8Array(total);
  let at = 0;
  for (const p of pieces) {
    pcm.set(p, at);
    at += p.length;
  }
  return { pcm, finish, reason: finish };
}

/** An HTTP failure's kind (see TtsError), from its status and raw body. */
export function classify(status, bodyText) {
  const body = String(bodyText ?? '');
  if (status === 429) {
    if (/limit:\s*0\b/.test(body)) return 'notInTier';
    if (/PerDay/.test(body)) return 'perDay';
    return 'perMinute';
  }
  if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(body)) return 'badKey';
  // a voice Google does not have (article-tts-presets R22); a missing model's 404 does not mention "voice"
  if ((status === 400 || status === 404) && /voice/i.test(body)) return 'badVoice';
  if (status === 401 || status === 403) return 'badKey';
  if (status === 404) return 'noModel';
  if (status === 500 || status === 502 || status === 503 || status === 504) return 'busy';
  return 'failed';
}

const isAbort = (e) => e?.name === 'AbortError';

/**
 * Reads [text] aloud: {pcm, finish, reason}, pcm null when the answer had no audio. A per-minute limit and an
 * overloaded model are waited out and retried (4 times each); anything else throws a TtsError. An abort rejects
 * with the AbortError. onSend() runs before every attempt, onWait(ms, kind) before every wait.
 */
export async function synthesize(key, text, { model = TTS_MODEL, voice = VOICE, languageCode = PRESET.languageCode,
  style = '', fetchFn = globalThis.fetch, signal, wait = sleep, onSend, onWait } = {}) {
  const url = `${API}/models/${encodeURIComponent(model)}:generateContent`;
  const body = JSON.stringify(requestBody(text, { voice, languageCode, style }));
  const tries = { perMinute: 0, busy: 0 };
  for (;;) {
    onSend?.();
    let res;
    let bodyText;
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body,
        referrerPolicy: 'no-referrer',
        credentials: 'omit',
        signal,
      });
      bodyText = await res.text();
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new TtsError('network', e?.message || String(e));
    }
    let json = null;
    try { json = bodyText ? JSON.parse(bodyText) : null; } catch { /* not JSON */ }
    if (res.ok) {
      if (!json) return { pcm: null, finish: '', reason: 'BAD_ANSWER' };
      return parseAudio(json);
    }
    let kind = classify(res.status, bodyText);
    const retryMs = retryDelayMs(json);
    // a "per-minute" limit that asks for more than a minute is the day's limit in disguise (as gemini.js decides)
    if (kind === 'perMinute' && retryMs != null && retryMs > MAX_RETRY_WAIT_MS) kind = 'perDay';
    if ((kind === 'perMinute' || kind === 'busy') && tries[kind] < RETRY_WAIT_MS.length) {
      const n = tries[kind]++;
      // never sooner than the gap between requests: a retry is a request too (rev 3)
      const ms = kind === 'perMinute' && retryMs != null ? Math.max(retryMs + 500, GAP_MS) : RETRY_WAIT_MS[n];
      onWait?.(ms, kind);
      await wait(ms, signal);
      continue;
    }
    const msg = json?.error?.message;
    throw new TtsError(kind, `HTTP ${res.status}${msg ? `: ${msg}` : ''}`, { status: res.status, retryMs });
  }
}

// ------------------------------------------------------------------ local count, privacy acknowledgement

/** The key as 16 hex digits of its SHA-256: names it in storage without storing it. */
export async function keyId(key) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(key))));
  return Array.from(hash.subarray(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 'YYYY-MM-DD' in local time. */
export function localDay(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

function readState(storage) {
  try {
    const s = JSON.parse(storage.getItem(STORE_KEY) || 'null');
    const usage = s && typeof s.usage === 'object' && s.usage !== null && !Array.isArray(s.usage) ? s.usage : {};
    const ack = Array.isArray(s?.ack) ? s.ack.filter((x) => typeof x === 'string') : [];
    return { usage, ack };
  } catch {
    return { usage: {}, ack: [] };
  }
}

function writeState(state, storage) {
  try { storage.setItem(STORE_KEY, JSON.stringify(state)); } catch { /* private mode or full: the count is approximate */ }
}

function entry(state, id, now) {
  const e = state.usage[id];
  const ok = e && typeof e === 'object';
  const lastAt = ok && Number.isFinite(Number(e.lastAt)) ? Number(e.lastAt) : 0;
  const today = localDay(now);
  const used = ok && e.day === today && Number.isFinite(Number(e.used)) ? Math.max(0, Number(e.used)) : 0;
  return { day: today, used, lastAt };
}

/** Today's requests with this key (counted here, approximate) and when the last one started (ms, 0 for never). */
export function loadUsage(id, now = new Date(), storage = globalThis.localStorage) {
  const { used, lastAt } = entry(readState(storage), id, now);
  return { used, lastAt };
}

/** A request with this key starts now (for the gap between requests, also across a reload). */
export function markSent(id, now = new Date(), storage = globalThis.localStorage) {
  const state = readState(storage);
  state.usage[id] = { ...entry(state, id, now), lastAt: now.getTime() };
  writeState(state, storage);
}

/** An answer came (HTTP 200, with or without audio): one more request used today. */
export function addUsage(id, now = new Date(), storage = globalThis.localStorage) {
  const state = readState(storage);
  const e = entry(state, id, now);
  state.usage[id] = { ...e, used: e.used + 1 };
  writeState(state, storage);
}

export function remaining(used, limit = DAILY_LIMIT) {
  return Math.max(0, limit - used);
}

const LA = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function laWall(date) {
  const p = {};
  for (const { type, value } of LA.formatToParts(date)) p[type] = Number(value);
  return p;
}

/** Pacific time minus UTC at [ms], in ms (-8 h in winter, -7 h in summer). */
function laOffset(ms) {
  const p = laWall(new Date(ms));
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/** The free tier's daily reset: the next 00:00 in America/Los_Angeles, strictly after [now]. */
export function nextReset(now = new Date()) {
  const p = laWall(now);
  const wall = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0);
  let at = wall - laOffset(now.getTime());
  at = wall - laOffset(at); // the offset can differ on a day the clocks change
  return new Date(at);
}

export function isAcknowledged(id, storage = globalThis.localStorage) {
  return readState(storage).ack.includes(id);
}

/** The privacy notice was accepted for this key: not shown again for it. */
export function acknowledge(id, storage = globalThis.localStorage) {
  const state = readState(storage);
  if (!state.ack.includes(id)) state.ack.push(id);
  writeState(state, storage);
}

export function estimateSeconds(chars) {
  return Math.round(chars / CHARS_PER_S);
}

// ------------------------------------------------------------------ WAV

/** A 44-byte WAV header for [dataBytes] of 16-bit mono PCM. */
export function wavHeader(dataBytes, rate = RATE) {
  const bytes = new Uint8Array(44);
  const v = new DataView(bytes.buffer);
  const tag = (at, s) => { for (let k = 0; k < 4; k++) v.setUint8(at + k, s.charCodeAt(k)); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); tag(8, 'WAVE');
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, dataBytes, true);
  return bytes;
}

// ------------------------------------------------------------------ cut points (article-tts-try-trim)

export const MIN_TAIL_S = 0.5;     // gate 1 of 2c, 30 Nov 2026: at least 0.5 s stays after a cut
export const TRIM_WINDOW_S = 30;   // gate 1 of 2c: the slider covers the first 30 s (Bajke cut instructions at 14–18 s)

/** Whole 16-bit samples in a part (a byte array or a Blob). */
export function partSamples(part) {
  return Math.floor((part?.byteLength ?? part?.size ?? 0) / 2);
}

/** A cut point in samples from seconds (Bajke trim_instruction: `int(cut * RATE)`, here rounded). */
export function trimStart(seconds, rate = RATE) {
  return Math.round(seconds * rate);
}

/** Whether [start] is a cut point that fits audio of [samples] samples: positive, whole, MIN_TAIL_S left after it. */
export function validTrim(start, samples, rate = RATE) {
  return Number.isSafeInteger(start) && start > 0 && samples - start >= Math.round(MIN_TAIL_S * rate);
}

/** The slider's maximum in seconds, a multiple of 0.1: the first TRIM_WINDOW_S, MIN_TAIL_S left; 0 when too short. */
export function trimMaxS(samples, rate = RATE) {
  return Math.max(0, Math.floor(Math.min(TRIM_WINDOW_S * rate, samples - Math.round(MIN_TAIL_S * rate)) * 10 / rate)) / 10;
}

/** The part from [start] samples on (no copy: a typed-array view or a Blob slice); the part itself when not valid. */
export function trimPart(part, start, rate = RATE) {
  if (!validTrim(start, partSamples(part), rate)) return part;
  return typeof part.subarray === 'function' ? part.subarray(start * 2) : part.slice(start * 2);
}

/**
 * The chunks as one WAV, with [pauseS] of silence between them (none at the ends). The parts go into the Blob as
 * they are: nothing is decoded or copied (a 7-minute reading is ~20 MB). [starts] (article-tts-try-trim R14): each
 * part's cut point in samples; an invalid one is ignored.
 */
export function joinWav(parts, { rate = RATE, pauseS = PRESET.pauseS, starts = [] } = {}) {
  const silence = new Uint8Array(2 * Math.round(rate * pauseS));
  const list = [];
  let total = 0;
  parts.forEach((part, i) => {
    const p = trimPart(part, starts[i] ?? 0, rate);
    if (i > 0) { list.push(silence); total += silence.byteLength; }
    list.push(p);
    total += p.byteLength ?? p.size;
  });
  return new Blob([wavHeader(total, rate), ...list], { type: 'audio/wav' });
}
