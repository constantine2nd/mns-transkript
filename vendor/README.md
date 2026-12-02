# Third-party files

Served as they are, not changed. transformers.js and ONNX Runtime Web are used only by the in-browser transcription (`asr-worker.js`); lamejs only by the MP3 download of a reading (`mp3-worker.js`).

| File | Package | Version | License |
|---|---|---|---|
| `transformers.min.js` | [@huggingface/transformers](https://github.com/huggingface/transformers.js) | 3.8.1 | Apache-2.0 (`LICENSE-transformers.js.txt`) |
| `ort/ort-wasm-simd-threaded.jsep.mjs`, `ort/ort-wasm-simd-threaded.jsep.wasm` | [onnxruntime-web](https://github.com/microsoft/onnxruntime) (bundled with the above) | 1.22.0-dev.20250409-89f8206ba4 | MIT, Copyright (c) Microsoft Corporation |
| `lamejs.js` | [@breezystack/lamejs](https://github.com/shijinyu/lamejs) (`dist/lamejs.js`) | 1.2.7 | LGPL-3.0 (`LICENSE-lamejs.txt`, `LGPL-3.0.txt`, `GPL-3.0.txt`) |

The speech model itself is not in this repository. The browser downloads it once from Hugging Face
([onnx-community/whisper-large-v3-turbo](https://huggingface.co/onnx-community/whisper-large-v3-turbo), revision
`360ebcde2559d60bb474678be3c1de9ef347d01a`, OpenAI Whisper, MIT) and keeps it in the browser's private file storage.

MP3 encoding uses LAME. The MP3 download of a reading uses LAME (https://lame.sourceforge.net) through lamejs, its
JavaScript port (https://github.com/zhuker/lamejs), as packaged by `@breezystack/lamejs` 1.2.7 (source:
https://github.com/shijinyu/lamejs; a copy of the source at the published revision is kept in this repository as
`third_party/lamejs-1.2.7-src.tar.gz`, see `third_party/README.md`; it is not part of the deployed site). `lamejs.js` is
the package's `dist/lamejs.js`, unchanged (SHA-256 `1c5f944911ccf2f6e29ab36c2e568363210ab16f50c0d76077060f40ecf91d28`);
it is a separate file, loaded only by `mp3-worker.js`, and can be replaced by another build of the same library that
exports `Mp3Encoder`. `LICENSE-lamejs.txt` is the package's `LICENSE`, LAME's statement on use under the LGPL, unchanged
(SHA-256 `cd144ca132e3842b01f5ed2d6f3a32141e24a1cc15e115aa5f19a2294ce0a379`); it names no LGPL version, the package
declares `LGPL-3.0`, so `LGPL-3.0.txt` and the `GPL-3.0.txt` it builds on are included, downloaded from
https://www.gnu.org/licenses/ on 1 Dec 2026 (`LGPL-3.0.txt` SHA-256
`e3a994d82e644b03a792a930f574002658412f62407f5fee083f2555c5f23118`, `GPL-3.0.txt` SHA-256
`3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`). Not legal advice.

To update: `npm i @huggingface/transformers@<version> --ignore-scripts` in a scratch folder and copy
`dist/transformers.min.js` and onnxruntime-web's `dist/ort-wasm-simd-threaded.jsep.{mjs,wasm}` here.

To update lamejs: `npm pack @breezystack/lamejs@<version>` in a scratch folder outside the repository, unpack it, copy
`package/dist/lamejs.js` to `lamejs.js` and `package/LICENSE` to `LICENSE-lamejs.txt`, replace the source archive in the
repository's `third_party/` as `third_party/README.md` describes, and change the version and the SHA-256 values here, in
`third_party/README.md` and in `../test/vendor.test.mjs`.
