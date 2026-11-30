// A whole recording transcribed by Gemini instead of the local Whisper (the user's choice per recording, 29 Nov
// 2026): the recording goes to Google in pieces, each answer gives every word with its time and speaker, and the
// words become lines with speakers. No page code here, so all of it can be tested.
//
// Measured on 29 Nov 2026 (Milica 2, 22:17, free key): the whole recording in one request came back cut at 11:24
// while still saying "completed" (33K tokens against a free limit of 10K tokens a minute); two 5.5-minute pieces
// came back whole in 17 s each. Speaker labels are per request: "spk:0" was the interviewer in one piece and the
// guest in the next.

import { mergeSentences, SAMPLE_RATE } from './speech.js';

export const BATCH_MODEL = 'gemini-3.5-transcribe';
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const LANG_CODES = { sr: 'sr-RS', en: 'en-US' };

/** At most this much audio per request: 6 min × 25 audio tokens a second = 9K, under the free 10K a minute. */
export const PIECE_S = 360;
/** Each piece repeats the end of the one before: its words are matched to join the speakers across pieces. */
export const OVERLAP_S = 10;
/** The cut between pieces is the quietest 100 ms in this last stretch of a piece. */
export const CUT_SEARCH_S = 30;

/**
 * Where the pieces of [pcm] begin and end, in samples: [{from, to}], each at most [pieceS] long, cut in the
 * quietest 100 ms near its end, and each but the first starting [overlapS] before the previous one's end.
 */
export function planPieces(pcm, { pieceS = PIECE_S, overlapS = OVERLAP_S, searchS = CUT_SEARCH_S, rate = SAMPLE_RATE } = {}) {
  const frame = Math.round(rate / 10);
  const n = pcm.length;
  const out = [];
  let from = 0;
  for (;;) {
    const limit = from + pieceS * rate;
    if (limit >= n) { out.push({ from, to: n }); break; }
    // the quietest frame (by energy) in the last [searchS] of the piece
    let best = limit;
    let bestE = Infinity;
    for (let f = Math.max(from + overlapS * rate + frame, limit - searchS * rate); f + frame <= limit; f += frame) {
      let e = 0;
      for (let i = f; i < f + frame; i++) e += pcm[i] * pcm[i];
      if (e < bestE) { bestE = e; best = f + Math.floor(frame / 2); }
    }
    out.push({ from, to: best });
    from = Math.max(0, best - overlapS * rate);
  }
  return out;
}

/** [pcm] (16 kHz mono, -1…1) as the bytes of a 16-bit WAV file. */
export function wavBytes(pcm, rate = SAMPLE_RATE) {
  const n = pcm.length;
  const bytes = new Uint8Array(44 + n * 2);
  const v = new DataView(bytes.buffer);
  const tag = (at, s) => { for (let k = 0; k < 4; k++) v.setUint8(at + k, s.charCodeAt(k)); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); tag(8, 'WAVE');
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const x = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(44 + i * 2, Math.round(x < 0 ? x * 32768 : x * 32767), true);
  }
  return bytes;
}

/** Bytes as base64, in slices (a whole 20 MB piece in one String.fromCharCode call overflows the stack). */
export function toBase64(bytes) {
  let bin = '';
  for (let at = 0; at < bytes.length; at += 0x8000) bin += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(bin);
}

/** The request for one piece: verbatim text, every word's time and its speaker (Google's transcribe page). */
export function requestBody(wavBase64, lang = 'sr') {
  return {
    model: `models/${BATCH_MODEL}`,
    input: [{ type: 'audio', data: wavBase64, mime_type: 'audio/wav' }],
    generation_config: {
      transcription_config: {
        language_codes: [LANG_CODES[lang] ?? LANG_CODES.sr],
        mode: { type: 'verbatim', diarization_mode: 'speaker', timestamp_granularities: ['word'] },
      },
    },
  };
}

/** Error with [status] for an answer that is not 200; [quota] tells a limit (wait and try again) from the rest. */
export class BatchError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
    this.quota = status === 429 || /exhaust|quota|rate limit/i.test(message);
  }
}

/** Sends one piece and returns Google's answer (JSON). [fetchFn] is for tests. */
export async function transcribePiece(key, wavBase64, { lang = 'sr', signal, fetchFn = globalThis.fetch } = {}) {
  const r = await fetchFn(ENDPOINT, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify(requestBody(wavBase64, lang)),
    signal,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* reported below */ }
  if (!r.ok) throw new BatchError(json?.error?.message || `HTTP ${r.status}`, r.status);
  if (!json) { const e = new BatchError('bad answer', r.status); e.bad = true; throw e; }
  return json;
}

const seconds = (s) => {
  const x = parseFloat(String(s ?? '').replace(/s$/, ''));
  return Number.isFinite(x) ? x : null;
};

/**
 * The words of an answer, in recording time: [{text, speaker, start, end}] (ms; [offsetMs] is where the piece
 * starts). A word's end is never before its start (some come with both equal).
 */
export function parseWords(json, offsetMs = 0) {
  const out = [];
  for (const step of json?.steps ?? []) {
    for (const c of step?.content ?? []) {
      for (const a of c?.annotations ?? []) {
        if (a?.type !== 'word_info') continue;
        const text = String(a.text ?? '').trim();
        const s = seconds(a.start_offset);
        if (!text || s == null) continue;
        const e = seconds(a.end_offset) ?? s;
        const start = Math.round(offsetMs + s * 1000);
        out.push({ text, speaker: String(a.speaker ?? ''), start, end: Math.max(start, Math.round(offsetMs + e * 1000)) });
      }
    }
  }
  return out;
}

/**
 * Where the answer for the piece [pieceStartMs, pieceEndMs) stopped short, in ms, or null when it reached (about)
 * the end of its piece. An answer that says
 * "completed" can still stop halfway (see the top of this file); [hasSpeech](fromMs, toMs) tells whether the rest
 * of the piece has anything to hear, so a quiet ending is not taken for a cut.
 */
export function cutAt(words, pieceStartMs, pieceEndMs, hasSpeech, { slackMs = 15000 } = {}) {
  const last = words.length ? words.at(-1).end : null;
  if (last != null && last >= pieceEndMs - slackMs) return null;
  // with no words at all, the whole piece is in question, not the recording up to its end
  const from = Math.max(pieceStartMs, last ?? pieceStartMs);
  return hasSpeech(from, pieceEndMs) ? from : null;
}

const norm = (w) => w.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Speaker labels of piece [b] as labels of piece [a], from the words both heard in their shared stretch (same word,
 * within 0.5 s): {bLabel: aLabel} for those that could be matched.
 */
export function matchSpeakers(aWords, bWords, fromMs, toMs) {
  const inA = aWords.filter((w) => w.start >= fromMs && w.end <= toMs);
  const votes = new Map(); // bLabel → Map(aLabel → count)
  for (const w of bWords) {
    if (w.start < fromMs || w.end > toMs) continue;
    const k = norm(w);
    if (!k) continue;
    const twin = inA.find((x) => norm(x) === k && Math.abs(x.start - w.start) <= 500);
    if (!twin) continue;
    if (!votes.has(w.speaker)) votes.set(w.speaker, new Map());
    const m = votes.get(w.speaker);
    m.set(twin.speaker, (m.get(twin.speaker) || 0) + 1);
  }
  const out = {};
  for (const [b, m] of votes) out[b] = [...m.entries()].sort((x, y) => y[1] - x[1])[0][0];
  return out;
}

/**
 * The pieces' words as one list: [{from, to, words}] (ms, words as parseWords gives them, pieces in order and
 * overlapping). In a shared stretch the earlier piece keeps the words before its middle and the later one the
 * rest. Speakers become 0, 1, 2… across all pieces: a later piece's label is matched to an earlier one through
 * the shared stretch, and one that cannot be matched counts as a new speaker.
 */
export function joinPieces(pieces) {
  const out = [];
  let ids = new Map(); // this piece's label → speaker number
  let next = 0;
  pieces.forEach((p, k) => {
    const prev = pieces[k - 1];
    const own = new Map();
    if (prev) {
      const match = matchSpeakers(prev.words, p.words, p.from, prev.to);
      for (const [b, a] of Object.entries(match)) if (ids.has(a) && ![...own.values()].includes(ids.get(a))) own.set(b, ids.get(a));
      // Labels heard too little in the shared stretch to be matched there are paired by how much each speaker
      // talks: 29 Nov 2026, Milica 2 in four pieces, only the guest was matched at each seam and the interviewer
      // became a new speaker every time (5 speakers for 2).
      const byCount = (ws) => [...ws.reduce((m, w) => m.set(w.speaker, (m.get(w.speaker) || 0) + 1), new Map())]
        .sort((x, y) => y[1] - x[1]).map(([label]) => label);
      const freeA = byCount(prev.words).filter((a) => ids.has(a) && ![...own.values()].includes(ids.get(a)));
      const freeB = byCount(p.words).filter((b) => !own.has(b));
      for (let k = 0; k < Math.min(freeA.length, freeB.length); k++) own.set(freeB[k], ids.get(freeA[k]));
    }
    for (const w of p.words) if (!own.has(w.speaker)) own.set(w.speaker, next++);
    // the shared stretch: up to its middle from the earlier piece (already in [out]), then from this one
    const mid = prev ? (p.from + prev.to) / 2 : -Infinity;
    if (prev) for (let i = out.length - 1; i >= 0 && (out[i].start + out[i].end) / 2 >= mid; i--) out.pop();
    for (const w of p.words) if ((w.start + w.end) / 2 >= mid) out.push({ ...w, speaker: own.get(w.speaker) });
    ids = own;
  });
  return out;
}

/**
 * Words (in time order, speakers as numbers) as transcript lines: [{start, end, text, speaker}]. A new line starts
 * where the speaker changes; within one speaker the lines are cut as Whisper's are (speech.js mergeSentences: at the
 * end of a sentence, at a pause over 2 s, at 30 s or 400 characters).
 */
export function wordsToLines(words) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const who = run[0].speaker;
    for (const l of mergeSentences(run.map((w) => ({ start: w.start, end: w.end, text: w.text })))) out.push({ ...l, speaker: who });
    run = [];
  };
  for (const w of words) {
    if (run.length && w.speaker !== run[0].speaker) flush();
    run.push(w);
  }
  flush();
  // where two people talk at once their lines can start out of order
  return out.sort((x, y) => x.start - y.start);
}

/** A "speaker" with fewer words than this is taken for a misheard bit of a real one (29 Nov 2026: one word). */
export const MIN_SPEAKER_WORDS = 5;

/**
 * Speakers renumbered 0, 1, 2… by who talks first, with any that says fewer than [min] words folded into the
 * speaker of the nearest word before it (after it at the very start).
 */
export function tidySpeakers(words, min = MIN_SPEAKER_WORDS) {
  const count = new Map();
  for (const w of words) count.set(w.speaker, (count.get(w.speaker) || 0) + 1);
  const stray = new Set([...count].filter(([, n]) => n < min).map(([s]) => s));
  if (stray.size === count.size) stray.clear(); // nobody says much: keep them all
  const out = words.map((w) => ({ ...w }));
  for (let i = 0; i < out.length; i++) {
    if (!stray.has(words[i].speaker)) continue;
    let j = i - 1;
    while (j >= 0 && stray.has(words[j].speaker)) j--;
    if (j < 0) { j = i + 1; while (j < words.length && stray.has(words[j].speaker)) j++; }
    out[i].speaker = words[j].speaker;
  }
  const order = new Map();
  for (const w of out) {
    if (!order.has(w.speaker)) order.set(w.speaker, order.size);
    w.speaker = order.get(w.speaker);
  }
  return out;
}
