// Listening through the clinic's server speech engine (Sarvam, the Wispr Flow API or the clinic's own model)
// for the whole app: the hands-free wake word, dictation, review commands and every 🎙 button.
// ServerRecognition behaves like the browser's SpeechRecognition (start/stop/abort, onstart/onresult/onerror/
// onend, continuous), so speech.js's Listener and everything built on it work unchanged. The microphone is
// read here; each phrase is cut at the pause that ends it (Vad) and sent to /api/transcribe as 16 kHz WAV.
// The engines take one recording at a time, so there are no live words while someone speaks: "…" instead.
import { resample, encodeWav, toBase64 } from './recorder.js';

const RATE = 16000;

/**
 * Finds phrases in 16 kHz audio by loudness: a phrase starts after ~120 ms above the noise floor and ends after
 * endSilenceMs of quiet. push(frame) returns events: {type:'speech'} when a phrase starts, {type:'phrase', samples}
 * when it ends (with preRollMs of audio before it). Phrases with under minSpeechMs of voice are dropped (a cough,
 * a door); a phrase reaching maxMs is cut there (the engines take up to 30 s) and the next one starts at once.
 */
export class Vad {
  constructor({ rate = RATE, endSilenceMs = 800, minSpeechMs = 250, maxMs = 25000, preRollMs = 300 } = {}) {
    Object.assign(this, { rate, endSilenceMs, minSpeechMs, maxMs, preRollMs });
    this.noise = 0.004;
    this.inSpeech = false;
    this.chunks = [];
    this.pre = [];
    this.preLen = 0;
    this.len = 0;
    this.voiced = 0;
    this.quiet = 0;
    this.loud = 0;
  }

  push(frame) {
    const events = [];
    if (!frame?.length) return events;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    const ms = (frame.length / this.rate) * 1000;
    if (!this.inSpeech) {
      if (rms > Math.max(0.012, this.noise * 3.5)) this.loud += ms;
      else { this.loud = 0; this.noise = Math.max(0.001, this.noise * 0.95 + Math.min(rms, this.noise * 3) * 0.05); }
      this.pre.push(frame);
      this.preLen += frame.length;
      // Keep the pre-roll plus the loud start that is still being confirmed.
      while (this.pre.length > 1 && this.preLen - this.pre[0].length >= ((this.preRollMs + 200) / 1000) * this.rate) this.preLen -= this.pre.shift().length;
      if (this.loud >= 120) {
        this.inSpeech = true;
        this.chunks = this.pre;
        this.len = this.preLen;
        this.pre = [];
        this.preLen = 0;
        this.voiced = this.loud;
        this.quiet = 0;
        this.loud = 0;
        events.push({ type: 'speech' });
      }
      return events;
    }
    this.chunks.push(frame);
    this.len += frame.length;
    if (rms > Math.max(0.008, this.noise * 2.2)) { this.voiced += ms; this.quiet = 0; } else this.quiet += ms;
    if (this.quiet >= this.endSilenceMs) events.push(...this.end());
    else if ((this.len / this.rate) * 1000 >= this.maxMs) {
      events.push(...this.end());
      this.inSpeech = true; // still talking: the next piece starts here
      events.push({ type: 'speech' });
    }
    return events;
  }

  /** The phrase in progress, if any (the listener was stopped mid-phrase). */
  flush() {
    return this.inSpeech ? this.end() : [];
  }

  end() {
    const samples = new Float32Array(this.len);
    let at = 0;
    for (const c of this.chunks) { samples.set(c, at); at += c.length; }
    const enough = this.voiced >= this.minSpeechMs;
    this.inSpeech = false;
    this.chunks = [];
    this.len = 0;
    this.voiced = 0;
    this.quiet = 0;
    return enough ? [{ type: 'phrase', samples }] : [];
  }
}

// One microphone for every listener (opening it takes a moment and would cut the first word); closed when no
// listener has used it for a while. Frames go only to the listeners open at the time, so a phrase heard by one
// listener is never heard again by the next.
const mic = { stream: null, ctx: null, node: null, source: null, opening: null, subs: new Set(), closeTimer: 0 };
const MIC_IDLE_MS = 15000;

async function openMic() {
  if (mic.stream) return;
  if (!mic.opening) {
    mic.opening = (async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const Ctx = window.AudioContext || window.webkitAudioContext;
      let ctx;
      try { ctx = new Ctx({ sampleRate: RATE }); } catch { ctx = new Ctx(); }
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
      const source = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(1024, 1, 1);
      node.onaudioprocess = (e) => {
        if (!mic.subs.size) return;
        const frame = resample(new Float32Array(e.inputBuffer.getChannelData(0)), ctx.sampleRate, RATE);
        for (const fn of mic.subs) fn(frame);
      };
      source.connect(node);
      node.connect(ctx.destination);
      Object.assign(mic, { stream, ctx, node, source });
    })().finally(() => { mic.opening = null; });
  }
  await mic.opening;
}

function closeMic() {
  if (mic.subs.size || !mic.stream) return;
  try { mic.source.disconnect(); mic.node.disconnect(); } catch { /* already closed */ }
  mic.stream.getTracks().forEach((t) => t.stop());
  mic.ctx.close().catch(() => {});
  Object.assign(mic, { stream: null, ctx: null, node: null, source: null });
}

async function subscribe(fn) {
  clearTimeout(mic.closeTimer);
  await openMic();
  mic.subs.add(fn);
  return () => {
    mic.subs.delete(fn);
    if (!mic.subs.size) { clearTimeout(mic.closeTimer); mic.closeTimer = setTimeout(closeMic, MIC_IDLE_MS); mic.closeTimer?.unref?.(); }
  };
}

const result = (transcript, isFinal) => Object.assign([{ transcript, confidence: 0.9 }], { isFinal });
const NO_SPEECH_MS = 8000; // like the browser: a one-phrase listener that hears nothing ends with "no-speech"
const PROBLEM_EVERY_MS = 15000; // a failing engine is reported at most this often

/**
 * A SpeechRecognition-like class that listens through transcribe(base64Wav, lang) → Promise<{text}>.
 * Phrases are transcribed one after another, so their text arrives in the order they were said.
 */
export function serverRecognition(transcribe) {
  let lastProblemAt = 0;
  return class ServerRecognition {
    /** Close the microphone now if no listener uses it (the browser's recogniser is about to open its own). */
    static release() { clearTimeout(mic.closeTimer); closeMic(); }

    constructor() {
      this.lang = 'en-IN';
      this.continuous = false;
      this.interimResults = true;
      this.maxAlternatives = 1;
      this.onstart = this.onresult = this.onerror = this.onend = null;
      this.finals = [];
      this.phase = 'idle'; // idle → starting → listening → stopping → ended
    }

    start() {
      if (this.phase !== 'idle') throw new Error('InvalidStateError: already started');
      this.phase = 'starting';
      this.vad = new Vad();
      this.queue = Promise.resolve();
      this.pending = 0;
      subscribe((frame) => this.frame(frame)).then((unsub) => {
        if (this.phase !== 'starting') { unsub(); return; } // stopped while the mic was opening
        this.unsub = unsub;
        this.phase = 'listening';
        this.onstart?.({});
        if (!this.continuous) { this.noSpeech = setTimeout(() => this.fail('no-speech'), NO_SPEECH_MS); this.noSpeech?.unref?.(); }
      }).catch((err) => {
        this.fail(err?.name === 'NotAllowedError' || err?.name === 'SecurityError' ? 'not-allowed' : 'audio-capture');
      });
    }

    frame(frame) {
      if (this.phase !== 'listening') return;
      for (const ev of this.vad.push(frame)) {
        if (ev.type === 'speech') {
          clearTimeout(this.noSpeech);
          this.interim();
          if (!this.ticker) { this.ticker = setInterval(() => this.interim(), 1000); this.ticker?.unref?.(); }
        }
        if (ev.type === 'phrase') this.send(ev.samples);
      }
    }

    // No words yet while someone speaks: "…" tells the app (and its silence timers) that speech is coming.
    interim() {
      if (this.phase !== 'listening' && this.phase !== 'stopping') return;
      this.onresult?.({ resultIndex: this.finals.length, results: [...this.finals, result('…', false)] });
    }

    send(samples) {
      clearInterval(this.ticker);
      this.ticker = 0;
      this.pending++;
      if (!this.continuous) this.stopCapture(); // one phrase, like the browser without "continuous"
      this.interim();
      const audio = toBase64(encodeWav(samples, RATE));
      this.queue = this.queue.then(async () => {
        try {
          const out = await transcribe(audio, this.lang);
          const text = String(out?.text || '').trim();
          if (text && this.phase !== 'ended') {
            this.finals.push(result(text, true));
            this.onresult?.({ resultIndex: this.finals.length - 1, results: [...this.finals] });
          }
        } catch (err) {
          if (this.phase !== 'ended' && Date.now() - lastProblemAt > PROBLEM_EVERY_MS) {
            lastProblemAt = Date.now();
            this.onerror?.({ error: 'server-speech', message: err?.message || 'Server speech failed.' });
          }
        } finally {
          this.pending--;
          if (this.phase === 'stopping' && !this.pending) this.finish();
        }
      });
    }

    stopCapture() {
      clearTimeout(this.noSpeech);
      clearInterval(this.ticker);
      this.ticker = 0;
      this.unsub?.();
      this.unsub = null;
      if (this.phase === 'listening' || this.phase === 'starting') this.phase = 'stopping';
    }

    /** Stop listening; the phrase being spoken is still sent, and onend follows its text. */
    stop() {
      if (this.phase === 'idle' || this.phase === 'ended' || this.phase === 'stopping') return;
      const wasListening = this.phase === 'listening';
      this.stopCapture();
      if (wasListening) for (const ev of this.vad.flush()) if (ev.type === 'phrase') this.send(ev.samples);
      if (!this.pending) this.finish();
    }

    /** Stop at once and drop anything not yet transcribed. */
    abort() {
      if (this.phase === 'idle' || this.phase === 'ended') return;
      this.stopCapture();
      this.onerror?.({ error: 'aborted' });
      this.finish();
    }

    fail(code) {
      if (this.phase === 'ended') return;
      this.stopCapture();
      this.onerror?.({ error: code });
      this.finish();
    }

    finish() {
      if (this.phase === 'ended') return;
      this.phase = 'ended';
      clearTimeout(this.noSpeech);
      clearInterval(this.ticker);
      setTimeout(() => this.onend?.({}), 0);
    }
  };
}
