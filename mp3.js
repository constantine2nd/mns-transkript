// The MP3 download of a reading (article-tts-mp3, 1 Dec 2026; request D18): the finished reading's WAV, encoded on
// request in a worker (mp3-worker.js) with the vendored LAME port (vendor/lamejs.js, @breezystack/lamejs 1.2.7,
// LGPL-3.0), mono at the WAV's rate, 64 kbit/s as the voice samples. Nothing is stored. No imports and no page code:
// the page loads this module dynamically on the first press, the worker loads it too, and the tests run it in Node
// with a fake or the real encoder, a fake worker and fake timers.
//
// Worker messages:
//   in:  {type: 'encode', wav: ArrayBuffer (transferred), kbps: number}
//   out: {type: 'progress', done, total} …   (samples encoded so far, at most one per whole percent)
//        then {type: 'done', mp3: ArrayBuffer (transferred)} or {type: 'error', kind, detail}

export const MP3_KBPS = 64;          // gate 1 of 3b, 1 Dec 2026: as the voice samples (ffmpeg -b:a 64k); ~3.4 MB for 7 min
export const MP3_BLOCK = 1152;       // samples per encodeBuffer call (lamejs's example; two MPEG-2 frames of 576)
export const MP3_STALL_MS = 60_000;  // no message from the worker for this long → it is taken as dead (E13)

export class Mp3Error extends Error {
  // kind: 'load' | 'worker' | 'stalled' | 'badWav' | 'empty' | 'encode'
  constructor(kind, detail = '') {
    super(detail ? `${kind}: ${detail}` : kind);
    this.name = 'Mp3Error';
    this.kind = kind;
    this.detail = detail;
  }
}

/** The 16-bit mono samples of a WAV as tts.js wavHeader/joinWav write it (44-byte header), as a view, and its rate. */
export function pcmOfWav(buffer) {
  if (!(buffer instanceof ArrayBuffer)) throw new Mp3Error('badWav', 'not an ArrayBuffer');
  if (buffer.byteLength < 44) throw new Mp3Error('badWav', 'shorter than a WAV header');
  const v = new DataView(buffer);
  const tag = (at) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));
  if (!(tag(0) === 'RIFF' && tag(8) === 'WAVE' && tag(12) === 'fmt ' && v.getUint16(20, true) === 1
    && v.getUint16(22, true) === 1 && v.getUint16(34, true) === 16 && tag(36) === 'data'
    && v.getUint32(24, true) > 0)) {
    throw new Mp3Error('badWav', 'not a 16-bit mono PCM WAV');
  }
  const rate = v.getUint32(24, true);
  const bytes = Math.min(v.getUint32(40, true), buffer.byteLength - 44);
  return { samples: new Int16Array(buffer, 44, Math.floor(bytes / 2)), rate }; // a view; an odd last byte left out (E3)
}

/** Encodes mono samples into one MP3 byte array that owns its whole buffer (so the worker can transfer it). */
export function encodeMp3(samples, { Mp3Encoder, rate, kbps = MP3_KBPS, block = MP3_BLOCK, onProgress } = {}) {
  if (typeof Mp3Encoder !== 'function') throw new TypeError('encodeMp3 needs Mp3Encoder');
  if (!(samples instanceof Int16Array)) throw new Mp3Error('encode', 'samples must be an Int16Array');
  if (samples.length === 0) throw new Mp3Error('empty', 'no audio');
  const enc = new Mp3Encoder(1, rate, kbps);
  const n = samples.length;
  const parts = [];
  let last = -1;
  for (let i = 0; i < n; i += block) {
    const done = Math.min(n, i + block);
    const out = enc.encodeBuffer(samples.subarray(i, done));
    if (out.length > 0) parts[parts.length] = new Uint8Array(out); // a copy: an encoder may reuse its buffer
    const pct = Math.floor(done * 100 / n);
    if (pct > last || done === n) {
      last = pct;
      onProgress?.(done, n);
    }
  }
  const tail = enc.flush();
  if (tail.length > 0) parts[parts.length] = new Uint8Array(tail);
  let total = 0;
  for (const p of parts) total += p.length;
  const result = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    result.set(p, at);
    at += p.length;
  }
  return result;
}

/** The worker's message handler: one 'encode' message → progress messages, then one 'done' or 'error'. Never throws. */
export function workerHandler(post, Mp3Encoder) {
  return (data) => {
    if (data?.type !== 'encode') return;
    try {
      const { samples, rate } = pcmOfWav(data.wav);
      const mp3 = encodeMp3(samples, {
        Mp3Encoder,
        rate,
        kbps: data.kbps ?? MP3_KBPS,
        onProgress: (done, total) => post({ type: 'progress', done, total }),
      });
      post({ type: 'done', mp3: mp3.buffer }, [mp3.buffer]);
    } catch (e) {
      post({ type: 'error', kind: e?.name === 'Mp3Error' ? e.kind : 'encode', detail: String(e?.message ?? e) });
    }
  };
}

/**
 * The page side: reads the WAV's bytes, hands them to a new worker (transferred), and resolves the MP3 as a Blob,
 * null when cancelled, or rejects with an Mp3Error. The worker is terminated exactly once when it ends.
 */
export function encodeInWorker(wav, deps) {
  if (typeof deps?.makeWorker !== 'function') throw new TypeError('encodeInWorker needs makeWorker');
  const {
    makeWorker, kbps = MP3_KBPS, onProgress = () => {},
    stallMs = MP3_STALL_MS, setTimer = setTimeout, clearTimer = clearTimeout,
  } = deps;
  let worker = null;
  let timer = null;
  let settled = false;
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });

  function finish(value, error) {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimer(timer);
    timer = null;
    worker?.terminate();
    if (error) reject(error);
    else resolve(value);
  }

  function arm() {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => finish(null, new Mp3Error('stalled', `no message for ${stallMs} ms`)), stallMs);
  }

  function onMessage(m) {
    if (settled) return;
    if (m?.type === 'progress') {
      arm();
      onProgress(m.total > 0 ? Math.min(1, m.done / m.total) : 0);
    } else if (m?.type === 'done') {
      finish(new Blob([m.mp3], { type: 'audio/mpeg' }));
    } else if (m?.type === 'error') {
      finish(null, new Mp3Error(m.kind || 'encode', m.detail || ''));
    }
  }

  const cancel = () => finish(null);

  (async () => {
    let buf;
    try {
      buf = await wav.arrayBuffer();
    } catch (e) {
      finish(null, new Mp3Error('badWav', String(e?.message ?? e)));
      return;
    }
    if (settled) return; // cancelled while reading: no worker is made
    try {
      worker = makeWorker();
    } catch (e) {
      finish(null, new Mp3Error('load', String(e?.message ?? e)));
      return;
    }
    worker.addEventListener('message', (e) => onMessage(e.data));
    worker.addEventListener('error', (e) => {
      e?.preventDefault?.();
      finish(null, new Mp3Error('worker', e?.message || 'worker error'));
    });
    worker.addEventListener('messageerror', () => finish(null, new Mp3Error('worker', 'a message could not be read')));
    try {
      worker.postMessage({ type: 'encode', wav: buf, kbps }, [buf]);
    } catch (e) {
      finish(null, new Mp3Error('worker', String(e?.message ?? e)));
      return;
    }
    arm();
  })().catch((e) => finish(null, new Mp3Error('worker', String(e?.message ?? e))));

  return { promise, cancel };
}
