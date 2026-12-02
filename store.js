// IndexedDB persistence: one "docs" record per transcript id (the JSON and fingerprints), the audio Blob
// apart in "audio" so autosaving text never rewrites the recording. Version 2 (article-tts-core, 30 Nov 2026) adds
// "articles" (articles to read aloud, apart so they never show up as transcripts) and "tts" (each read chunk's
// audio, keyed by the chunk's hash and shared by every article that has the same chunk). Version 3 (1 Dec 2026) adds
// "rec": a microphone recording saved part by part while it is made (rec.js), so a closed tab or a crash keeps it.

import { isArticle } from './article.js';

// Per brand (brand.js): two brands on one origin must not see each other's transcripts.
const DB_NAME = globalThis.BRAND?.storage ?? 'transkript';
export const DB_VERSION = 3;
let dbPromise = null;
let blockedHandler = null;

/** Creates whichever store is missing; never deletes, clears or rewrites one (a version-1 database keeps its data). */
export function upgradeDb(d) {
  if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'id' });
  if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio');
  if (!d.objectStoreNames.contains('articles')) d.createObjectStore('articles', { keyPath: 'id' });
  if (!d.objectStoreNames.contains('tts')) d.createObjectStore('tts');
  if (!d.objectStoreNames.contains('rec')) d.createObjectStore('rec');
}

/**
 * fn(true) when another tab keeps an older version of the database open, so the upgrade waits; fn(false) once that
 * open goes through. Register it before anything opens the database.
 */
export function onBlocked(fn) {
  blockedHandler = fn;
}

const tellBlocked = (blocked) => { try { blockedHandler?.(blocked); } catch (e) { console.error(e); } };

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      let wasBlocked = false;
      req.onupgradeneeded = () => upgradeDb(req.result);
      req.onblocked = () => { wasBlocked = true; tellBlocked(true); };
      req.onsuccess = () => {
        const d = req.result;
        if (wasBlocked) tellBlocked(false);
        // a newer tab wants to upgrade: let it, and open again on the next call
        d.onversionchange = () => { d.close(); dbPromise = null; };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('aborted'));
  });
}

const req2p = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

/**
 * Doc record: {id, title, createdAt, durationMs, transcript, loadedFp, baseFp, baseSegs, currentFp, hasAudio, savedAt}.
 */
export function getDoc(id) {
  return tx(['docs'], 'readonly', (t) => req2p(t.objectStore('docs').get(id)));
}

export function putDoc(doc) {
  return tx(['docs'], 'readwrite', (t) => { t.objectStore('docs').put(doc); });
}

export function listDocs() {
  return tx(['docs'], 'readonly', (t) => req2p(t.objectStore('docs').getAll()));
}

export function getAudio(id) {
  return tx(['audio'], 'readonly', (t) => req2p(t.objectStore('audio').get(id)));
}

/** Saves the doc and, when given, its audio, in one transaction. */
export function putDocWithAudio(doc, audioBlob) {
  return tx(['docs', 'audio'], 'readwrite', (t) => {
    t.objectStore('docs').put(doc);
    if (audioBlob) t.objectStore('audio').put(audioBlob, doc.id);
  });
}

export function deleteDoc(id) {
  return tx(['docs', 'audio'], 'readwrite', (t) => {
    t.objectStore('docs').delete(id);
    t.objectStore('audio').delete(id);
  });
}

// ------------------------------------------------------------------ articles and read chunks

/** Every stored article (see article.js). */
export async function listArticles() {
  const all = await tx(['articles'], 'readonly', (t) => req2p(t.objectStore('articles').getAll()));
  return (all ?? []).filter(isArticle);
}

export function getArticle(id) {
  return tx(['articles'], 'readonly', (t) => req2p(t.objectStore('articles').get(id)));
}

export async function putArticle(article) {
  if (!isArticle(article)) throw new TypeError('not an article');
  return tx(['articles'], 'readwrite', (t) => { t.objectStore('articles').put(article); });
}

/** Deletes the article and the chunk audio [hashes] (only those no other article uses: chunksToDrop). */
export function deleteArticle(id, hashes = []) {
  return tx(['articles', 'tts'], 'readwrite', (t) => {
    t.objectStore('articles').delete(id);
    for (const h of hashes) t.objectStore('tts').delete(h);
  });
}

/** A read chunk: {pcm: Blob, finish, createdAt}, or undefined. */
export function getChunk(hash) {
  return tx(['tts'], 'readonly', (t) => req2p(t.objectStore('tts').get(hash)));
}

export async function hasChunk(hash) {
  const k = await tx(['tts'], 'readonly', (t) => req2p(t.objectStore('tts').getKey(hash)));
  return k !== undefined;
}

/**
 * In transaction [t]: reads the stored article [id], puts update(stored) and resolves with what was written, or
 * undefined when the article is gone. Plain callbacks, not promises, so the transaction is still active at the put.
 */
function updateIn(t, id, update) {
  return new Promise((resolve, reject) => {
    const s = t.objectStore('articles');
    const r = s.get(id);
    r.onsuccess = () => {
      if (!isArticle(r.result)) { resolve(undefined); return; }
      try {
        const next = update(r.result);
        if (!isArticle(next)) throw new TypeError('not an article');
        if (next !== r.result) s.put(next);
        resolve(next);
      } catch (e) {
        t.abort();
        reject(e);
      }
    };
    r.onerror = () => reject(r.error);
  });
}

/**
 * Changes an article as stored (rev 3: a field-level helper from article.js), in one transaction, so writes from
 * two tabs or from a run and a preview edit never overwrite each other. Resolves with the record written, or
 * undefined (nothing written) when the article is gone.
 */
export function updateArticle(id, update) {
  return tx(['articles'], 'readwrite', (t) => updateIn(t, id, update));
}

/**
 * Saves a chunk's audio and, in the same transaction, updates the stored article (the reading's progress). The
 * chunk is saved even when the article is gone; resolves with the article written, or undefined.
 */
export function saveChunk(hash, value, id, update) {
  return tx(['tts', 'articles'], 'readwrite', (t) => {
    t.objectStore('tts').put(value, hash);
    return updateIn(t, id, update);
  });
}

/** Asks the browser not to evict the stored transcripts under storage pressure. */
export async function persist() {
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch { /* optional */ }
}

// ------------------------------------------------------------------ microphone recordings (rec.js)
// One store, string keys: '<id>' holds the recording's {id, startedAt, mime, ms}, '<id>:000001'… its parts in order.

const partKey = (id, seq) => `${id}:${String(seq).padStart(6, '0')}`;
const partsOf = (id) => IDBKeyRange.bound(`${id}:`, `${id}:\uffff`);

/** Writes a recording's description ({id, startedAt, mime, ms}). */
export function putRec(meta) {
  return tx(['rec'], 'readwrite', (t) => { t.objectStore('rec').put(meta, meta.id); });
}

/** Adds a part (a Blob) of recording [id] and, in the same transaction, its description with the new length. */
export function putRecPart(meta, seq, blob) {
  return tx(['rec'], 'readwrite', (t) => {
    const os = t.objectStore('rec');
    os.put(blob, partKey(meta.id, seq));
    os.put(meta, meta.id);
  });
}

/** The recordings kept (descriptions only), oldest first. */
export async function listRecs() {
  const all = await tx(['rec'], 'readonly', (t) => {
    const os = t.objectStore('rec');
    return Promise.all([req2p(os.getAllKeys()), req2p(os.getAll())]);
  });
  const [keys, values] = all;
  return keys.map((k, i) => [k, values[i]]).filter(([k]) => !String(k).includes(':')).map(([, v]) => v)
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

/** Recording [meta]'s parts joined into one Blob of its type (the parts of a MediaRecorder run follow each other). */
export async function recBlob(meta) {
  const parts = await tx(['rec'], 'readonly', (t) => req2p(t.objectStore('rec').getAll(partsOf(meta.id))));
  return new Blob(parts, { type: meta.mime || 'audio/webm' });
}

/** Deletes recording [id]: its description and every part. */
export function deleteRec(id) {
  return tx(['rec'], 'readwrite', (t) => {
    const os = t.objectStore('rec');
    os.delete(partsOf(id));
    os.delete(id);
  });
}
