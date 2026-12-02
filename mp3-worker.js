// The MP3 encoder of a reading's download (article-tts-mp3, 1 Dec 2026), off the page's thread. Messages: see mp3.js.
// Made per encoding by article-view.js and terminated when it ends; it loads the vendored LAME port
// (vendor/lamejs.js, unchanged, LGPL-3.0, see vendor/README.md) and fetches nothing else.

import { Mp3Encoder } from './vendor/lamejs.js';
import { workerHandler } from './mp3.js';

const handle = workerHandler((msg, transfer = []) => self.postMessage(msg, transfer), Mp3Encoder);
self.addEventListener('message', (e) => handle(e.data));
