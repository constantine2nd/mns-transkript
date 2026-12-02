// The microphone's audio for Whisper while recording (rec.js, 1 Dec 2026). Runs on the audio thread, in an
// AudioContext at 16 kHz, so the page's thread only receives blocks of about half a second. Decoding the growing
// recording again for every window would cost ~10 s and hundreds of MB at an hour (step 0, 1 Dec 2026), so the audio
// is taken here, as it comes.

class RecTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blocks = [];
    this.n = 0;
    this.on = true; // off while the recording is paused: the recording leaves pauses out, so does this
    this.port.onmessage = (e) => { if (typeof e.data?.on === 'boolean') this.on = e.data.on; };
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch && this.on) {
      this.blocks.push(ch.slice());
      this.n += ch.length;
      if (this.n >= sampleRate / 2) {
        const out = new Float32Array(this.n);
        let at = 0;
        for (const b of this.blocks) { out.set(b, at); at += b.length; }
        this.port.postMessage(out, [out.buffer]);
        this.blocks = [];
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor('rec-tap', RecTap);
