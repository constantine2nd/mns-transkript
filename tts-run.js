// One reading run (article-tts-core, 30 Nov 2026): the chunks sent one at a time, in order, each request at least
// GAP_MS after the previous one with the same key (the free tier allows 3 a minute, Bajke, Nov 2026). Every chunk
// with audio is saved as it comes, so a stop, the daily limit, an error or a closed browser loses nothing, and the
// next run starts at the first chunk without audio. A chunk that came back without audio stops the run and is never
// sent again by itself: each try costs one of the day's 10 requests. Everything is injected, so all of it can be tested.

import { GAP_MS, TtsError } from './tts.js';

/**
 * The abortable wait (as gemini.js's). A signal already aborted rejects at once and sets no timer, so a Stop pressed
 * during `has` never waits out the gap; the listener goes when the timer fires.
 */
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const reason = () => signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (signal?.aborted) { reject(reason()); return; }
  const onAbort = () => { clearTimeout(timer); reject(reason()); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/**
 * Runs a reading. Returns {outcome, index?, reason?, error?} with outcome 'done' (every chunk has audio),
 * 'incomplete' (a failed chunk still lacks audio), 'unsent' (some were never sent), 'stopped', 'dayLimit',
 * 'noAudio', 'error' or 'storage'.
 * Events: {type: 'skip' | 'wait' | 'send' | 'failed' | 'saved', index, …}.
 * With [redo] and [only] (article-tts-presets R23, "Pročitaj ponovo"), that chunk is sent even when it has audio; new
 * audio replaces the stored audio, and an answer without audio keeps it: no fail, no 'failed' event, the result is
 * {outcome: 'noAudio', index, reason, kept: true}. [redo] without [only] is ignored.
 */
export async function runReading({
  chunks,
  has,
  failed = {},
  only = null,
  redo = false,
  synth,
  save,
  fail,
  lastSentAt = () => 0,
  onSend = () => {},
  onAnswer = () => {},
  gapMs = GAP_MS, now = Date.now, wait = sleep, signal, onEvent = () => {},
}) {
  const stopped = (e) => e?.name === 'AbortError' || signal?.aborted;
  let candidate = false; // with [only]: the first chunk of that hash was reached (rev 4: one request at most)
  for (let index = 0; index < chunks.length; index++) {
    const { hash, text } = chunks[index];
    if (only != null && hash !== only) continue;
    if (only != null && candidate) {
      // the same text and settings again: the same key, so it shares the first chunk's audio
      onEvent({ type: 'skip', index });
      continue;
    }
    if (only != null) candidate = true;
    if (signal?.aborted) return { outcome: 'stopped' };
    const again = redo && only != null && hash === only;
    if (!again && ((await has(hash)) || (hash in failed && hash !== only))) {
      onEvent({ type: 'skip', index });
      continue;
    }
    let r;
    try {
      const ms = lastSentAt() + gapMs - now();
      if (ms > 0) {
        onEvent({ type: 'wait', index, ms, why: 'gap' });
        await wait(ms, signal);
      }
      onEvent({ type: 'send', index });
      r = await synth(text, { signal, onSend, onWait: (w, why) => onEvent({ type: 'wait', index, ms: w, why }) });
      onAnswer(r);
    } catch (e) {
      if (stopped(e)) return { outcome: 'stopped' };
      if (e instanceof TtsError && e.kind === 'perDay') return { outcome: 'dayLimit', index, error: e };
      return { outcome: 'error', index, error: e };
    }
    if (!r?.pcm) {
      const reason = r?.reason || 'EMPTY';
      if (again) return { outcome: 'noAudio', index, reason, kept: true }; // the stored audio stays
      await fail(hash, reason);
      onEvent({ type: 'failed', index, reason });
      return { outcome: 'noAudio', index, reason };
    }
    try {
      await save(hash, { pcm: r.pcm, finish: r.finish });
    } catch (e) {
      return { outcome: 'storage', index, error: e };
    }
    onEvent({ type: 'saved', index, finish: r.finish });
  }
  // without audio: 'incomplete' when a failed chunk is among them (retry it alone), else 'unsent': they were simply
  // not sent, as after a successful "Pokušaj ponovo" with chunks left that never went out ("Nastavi" sends them)
  let missing = false;
  for (const c of chunks) {
    if (await has(c.hash)) continue;
    if (c.hash in failed && c.hash !== only) return { outcome: 'incomplete' };
    missing = true;
  }
  return { outcome: missing ? 'unsent' : 'done' };
}

/**
 * "Probaj na mom tekstu" (article-tts-try-trim): one sample per voice, in order, each through runReading with one
 * chunk, so the gap, the daily count, the cache skip and the stop are the reading's own. A sample without audio, or
 * (rev 2) a voice Google refuses, does not end the try (fail is a no-op: nothing is written).
 * Returns {outcome, index?, error?, results}, outcome 'done' | 'incomplete' | 'stopped' | 'dayLimit' | 'error' |
 * 'storage', a result's state 'todo' | 'done' | 'noAudio' | 'refused' | 'notDone'. (rev 3) A one-chunk outcome not
 * listed here (e.g. 'unsent': another tab deleted the audio after its save) marks the sample 'notDone', and the try
 * then ends 'incomplete'.
 */
export async function runTry({ samples, has, synth, save, lastSentAt, onSend, onAnswer, gapMs, now, wait, signal,
  onEvent = () => {} }) {
  const results = samples.map(() => ({ state: 'todo' }));
  for (let i = 0; i < samples.length; i++) {
    const { hash, text } = samples[i];
    const r = await runReading({
      chunks: [{ hash, text }], has, failed: {}, synth: (t, o) => synth(samples[i], o), save, fail: async () => {},
      lastSentAt, onSend, onAnswer, gapMs, now, wait, signal, onEvent: (e) => onEvent({ ...e, index: i }),
    });
    if (r.outcome === 'done') {
      results[i] = { state: 'done' };
    } else if (r.outcome === 'noAudio') {
      results[i] = { state: 'noAudio', reason: r.reason };
    } else if (r.outcome === 'error' && r.error instanceof TtsError && r.error.kind === 'badVoice') {
      results[i] = { state: 'refused', reason: r.error.detail };
      onEvent({ type: 'refused', index: i, reason: r.error.detail });
    } else if (['stopped', 'dayLimit', 'storage', 'error'].includes(r.outcome)) {
      return { outcome: r.outcome, index: i, ...('error' in r ? { error: r.error } : {}), results };
    } else {
      results[i] = { state: 'notDone' };
    }
  }
  return { outcome: results.some((x) => x.state === 'notDone') ? 'incomplete' : 'done', results };
}
