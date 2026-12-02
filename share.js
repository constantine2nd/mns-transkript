// "Podeli" (1 Dec 2026, the user's choice: the system's share window where the browser has one, else copy or save).
// Windows, Mac, Android and ChromeOS browsers open their share window (mail, WhatsApp, Viber, Drive…) with the file;
// Chrome on Linux has no navigator.share (checked 1 Dec 2026), so there the page offers "Kopiraj tekst" and
// "Sačuvaj fajl" instead (app.js offerFile).
//
// 2 Dec 2026, checked on a phone (Chrome 158, Android): canShare says yes to every file, but share() refuses some at
// once with NotAllowedError "Permission denied": a .txt typed "text/plain;charset=utf-8" (the same file as plain
// "text/plain" is shared), a .docx and a .zip; an .mp3 ("audio/mpeg") is shared. So the type is sent without its
// parameters, and a NotAllowedError while the click still counts is a refusal of the file, not an expired click.

/** Whether this browser can share [file] through the system's window. */
export function canShareFile(file, nav = globalThis.navigator) {
  try { return typeof nav?.share === 'function' && !!nav.canShare?.({ files: [file] }); } catch { return false; }
}

/**
 * [file] with the type Chrome on Android shares it under: without parameters ("text/plain;charset=utf-8" →
 * "text/plain"), and an .m4a as "audio/x-m4a" (2 Dec 2026, on the phone: refused as "audio/mp4", shared as
 * "audio/x-m4a"); the same file when nothing changes.
 */
export function plainTypeFile(file) {
  const type = String(file?.type ?? '');
  let base = type.split(';')[0].trim();
  if (/\.m4a$/i.test(String(file?.name ?? '')) && /^(audio|video)\/mp4$/i.test(base)) base = 'audio/x-m4a';
  if (base === type || typeof File !== 'function') return file;
  return new File([file], file.name, { type: base, lastModified: file.lastModified });
}

/**
 * Shares [file] through the system's window: 'shared', 'cancelled' (the user closed it), 'unsupported' (no window
 * for files here), 'refused' (the browser will not share this kind of file, though the click still counts) or
 * 'expired' (the browser wants a fresh click: preparing the file took too long after the first).
 */
export async function shareFile(file, { title = '', text = '' } = {}, nav = globalThis.navigator) {
  const f = plainTypeFile(file);
  if (!canShareFile(f, nav)) return 'unsupported';
  // read before the call: share() uses up the click (2 Dec 2026, on the phone isActive was false after the refusal)
  const active = !!nav.userActivation?.isActive;
  try {
    await nav.share({ files: [f], title, ...(text ? { text } : {}) });
    return 'shared';
  } catch (e) {
    if (e?.name === 'AbortError') return 'cancelled';
    if (e?.name === 'NotAllowedError') return active ? 'refused' : 'expired';
    throw e;
  }
}

/**
 * How many bytes the ID3v2 tag at the start of [head] (at least a file's first 10 bytes) takes: its header, body and
 * footer; 0 when there is none. An ID3 tag alone does not make an MP3: AAC and FLAC files can start with one too.
 */
export function id3Length(head) {
  if (!(head?.length >= 10) || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0; // "ID3"
  const body = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
  return 10 + body + (head[5] & 0x10 ? 10 : 0);
}

/** Whether [head] starts with an MPEG audio Layer III frame sync (look past an ID3 tag with id3Length first). */
export function isMp3Bytes(head) {
  return head?.length >= 2 && head[0] === 0xff && (head[1] & 0xe6) === 0xe2;
}

/**
 * Whether [blob]'s bytes are an MP3 (not its name: a "….mp3" on the phone was an MP4): a Layer III frame right at
 * the start or right after an ID3 tag. A no only costs a re-encode, so anything unusual counts as no.
 */
export async function isMp3File(blob) {
  const head = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
  const at = id3Length(head);
  return isMp3Bytes(at ? new Uint8Array(await blob.slice(at, at + 4).arrayBuffer()) : head);
}
