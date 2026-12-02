// "Podeli" (1 Dec 2026, the user's choice: the system's share window where the browser has one, else copy or save).
// Windows, Mac, Android and ChromeOS browsers open their share window (mail, WhatsApp, Viber, Drive…) with the file;
// Chrome on Linux has no navigator.share (checked 1 Dec 2026), so there the page offers "Kopiraj tekst" and
// "Sačuvaj fajl" instead (app.js offerFile).

/** Whether this browser can share [file] through the system's window. */
export function canShareFile(file, nav = globalThis.navigator) {
  try { return typeof nav?.share === 'function' && !!nav.canShare?.({ files: [file] }); } catch { return false; }
}

/**
 * Shares [file] through the system's window: 'shared', 'cancelled' (the user closed it), 'unsupported' (no window
 * for files here) or 'expired' (the browser wants a fresh click: preparing the file took too long after the first).
 */
export async function shareFile(file, { title = '', text = '' } = {}, nav = globalThis.navigator) {
  if (!canShareFile(file, nav)) return 'unsupported';
  try {
    await nav.share({ files: [file], title, ...(text ? { text } : {}) });
    return 'shared';
  } catch (e) {
    if (e?.name === 'AbortError') return 'cancelled';
    if (e?.name === 'NotAllowedError') return 'expired';
    throw e;
  }
}
