// How much this browser asked of Gemini (1 Dec 2026, the user's wish: a usage counter and a daily limit that only
// warns). Counted per day and per use, in requests and in minutes of audio; the user chose these over an estimated
// price. The count is this browser's only: use from another browser, or of a stolen key, shows only in Google's
// console, so the caps set there stay the real protection.
//
// A day is Google's: free-tier daily limits reset at midnight Pacific time (tts.js nextReset), so "danas" here ends
// when Google's own count ends.

const STORAGE = globalThis.BRAND?.storage ?? 'transkript';
const USAGE_KEY = `${STORAGE}-gemini-usage`;
const LIMITS_KEY = `${STORAGE}-gemini-limits`;
/** Days kept: enough for "this month". */
export const KEEP_DAYS = 35;

/**
 * The uses: text correction ("Pošalji Gemini-ju"), one line heard (G), a recording transcribed (a request per piece),
 * an article read aloud (a request per part, also the voice tries).
 */
export const KINDS = Object.freeze(['text', 'line', 'file', 'voice']);

const PACIFIC = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Google's day of [now]: 'YYYY-MM-DD' in Pacific time, from the date's parts (a locale's whole format can change). */
export function dayOf(now = new Date()) {
  const p = Object.fromEntries(PACIFIC.formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Sent on window after every record(), so an open usage table can redraw. */
export const USAGE_EVENT = 'gemini-usage';

function read(storage) {
  try {
    const s = JSON.parse(storage?.getItem(USAGE_KEY) || '{}');
    return s && typeof s === 'object' && s.days && typeof s.days === 'object' ? s : { days: {} };
  } catch { return { days: {} }; }
}

function write(state, storage) {
  try { storage?.setItem(USAGE_KEY, JSON.stringify(state)); } catch { /* private mode or full: not counted */ }
}

const empty = () => ({ requests: 0, audioSec: 0 });

/**
 * One request sent to Gemini for [kind], with [audioSec] seconds of audio in it (sent, for text, line and file) or
 * asked for (voice: counted when the audio arrives, with its length). Counted when sent, as Google counts it.
 */
export function record(kind, { requests = 1, audioSec = 0 } = {}, { now = new Date(), storage = globalThis.localStorage } = {}) {
  if (!KINDS.includes(kind)) return;
  const state = read(storage);
  const day = dayOf(now);
  const d = state.days[day] ?? {};
  const k = { ...empty(), ...d[kind] };
  k.requests += Math.max(0, requests);
  k.audioSec = Math.round((k.audioSec + Math.max(0, audioSec)) * 10) / 10;
  state.days[day] = { ...d, [kind]: k };
  const days = Object.keys(state.days).sort();
  for (const old of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete state.days[old];
  write(state, storage);
  globalThis.dispatchEvent?.(new Event(USAGE_EVENT));
}

function sum(dayRecords) {
  const byKind = Object.fromEntries(KINDS.map((k) => [k, empty()]));
  for (const d of dayRecords) {
    for (const k of KINDS) {
      byKind[k].requests += d?.[k]?.requests ?? 0;
      byKind[k].audioSec += d?.[k]?.audioSec ?? 0;
    }
  }
  const all = empty();
  for (const k of KINDS) { all.requests += byKind[k].requests; all.audioSec += byKind[k].audioSec; }
  return { ...all, byKind };
}

/** Today's use: {requests, audioSec, byKind: {text: {requests, audioSec}, …}}. */
export function today({ now = new Date(), storage = globalThis.localStorage } = {}) {
  return sum([read(storage).days[dayOf(now)]]);
}

/** This month's use (Google's days of the same Pacific month as [now]), in the same shape. */
export function thisMonth({ now = new Date(), storage = globalThis.localStorage } = {}) {
  const month = dayOf(now).slice(0, 7);
  const days = read(storage).days;
  return sum(Object.keys(days).filter((d) => d.startsWith(month)).map((d) => days[d]));
}

/** The user's daily limits: {requests, minutes}, each a positive number or null (no limit). */
export function loadLimits(storage = globalThis.localStorage) {
  let s = {};
  try { s = JSON.parse(storage?.getItem(LIMITS_KEY) || '{}') ?? {}; } catch { /* none */ }
  return { requests: positive(s.requests), minutes: positive(s.minutes), warned: typeof s.warned === 'string' ? s.warned : null };
}

const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 && v !== null && v !== '' ? Number(v) : null);

export function saveLimits({ requests, minutes }, storage = globalThis.localStorage) {
  const old = loadLimits(storage);
  const next = { requests: positive(requests), minutes: positive(minutes) };
  // new limits warn again today, even after "Nastavi" for the old ones
  const same = next.requests === old.requests && next.minutes === old.minutes;
  try { storage?.setItem(LIMITS_KEY, JSON.stringify({ ...next, warned: same ? old.warned : null })); } catch { /* private mode */ }
  return next;
}

/**
 * Whether [add] ({requests, audioSec}, what the next action will send) takes today's use past a limit that has not
 * been warned about today: null when not, else {used, limits, add}. Only a warning: the caller asks, and the user may
 * go on (warned(), then no more warnings today).
 */
export function overLimit(add = {}, { now = new Date(), storage = globalThis.localStorage } = {}) {
  const limits = loadLimits(storage);
  if (limits.requests == null && limits.minutes == null) return null;
  if (limits.warned === dayOf(now)) return null;
  const used = today({ now, storage });
  const requests = used.requests + (add.requests ?? 0);
  const minutes = (used.audioSec + (add.audioSec ?? 0)) / 60;
  const over = (limits.requests != null && requests > limits.requests) || (limits.minutes != null && minutes > limits.minutes);
  return over ? { used, limits, add: { requests: add.requests ?? 0, audioSec: add.audioSec ?? 0 } } : null;
}

/** The user went on past a limit: no more warnings until Google's next day. */
export function warned({ now = new Date(), storage = globalThis.localStorage } = {}) {
  const l = loadLimits(storage);
  try { storage?.setItem(LIMITS_KEY, JSON.stringify({ requests: l.requests, minutes: l.minutes, warned: dayOf(now) })); } catch { /* private mode */ }
}

/** Minutes with one decimal and a comma ("12,5"). */
export const minutesText = (sec) => (Math.round(sec / 6) / 10).toFixed(1).replace('.', ',');

/** An amount of audio as people say it: seconds under a minute ("4 s"), else minutes ("12,5 min"). */
export const audioText = (sec) => (sec < 59.5 ? `${Math.round(sec)} s` : `${minutesText(sec)} min`);
