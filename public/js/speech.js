// ClinVox: thin wrappers over the browser's Web Speech API.
// Speech recognition: Chrome and Edge. Where the browser supports on-device recognition
// (SpeechRecognition.available / install / processLocally), audio never leaves the device;
// otherwise the browser's speech service may process audio in the cloud.
// Speech synthesis (read-back): runs locally in every modern browser.

// Server speech (server-listen.js): when set, Listeners use it instead of the browser, except those made with
// engine: 'browser' (hands-free keeps the wake word "ClinVox" on the browser's speech).
let ServerRecognition = null;
export function setServerRecognition(Ctor) { ServerRecognition = Ctor || null; }
export const serverListening = () => Boolean(ServerRecognition);
let serverProblem = '';

/** Can anything listen here? browserOnly: the browser's own recogniser, leaving server speech out. */
export function recognitionSupported({ browserOnly = false } = {}) {
  return (!browserOnly && Boolean(ServerRecognition)) || (typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition));
}

export function synthesisSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

const BrowserRecognition = () => (typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null);
const Recognition = () => ServerRecognition || BrowserRecognition();

/**
 * Can this browser recognise `lang` on the device itself?
 * Returns 'available' | 'downloadable' | 'downloading' | 'unavailable' | 'unsupported'.
 */
export async function onDeviceStatus(lang) {
  const C = BrowserRecognition();
  if (!C || typeof C.available !== 'function') return 'unsupported';
  try {
    return await C.available({ langs: [lang], processLocally: true });
  } catch {
    return 'unsupported';
  }
}

/** Ask the browser to download the on-device language pack. Resolves true when installed. */
export async function installOnDevice(lang) {
  const C = BrowserRecognition();
  if (!C || typeof C.install !== 'function') return false;
  try {
    return Boolean(await C.install({ langs: [lang], processLocally: true }));
  } catch {
    return false;
  }
}

// Recognitions started and not yet ended (stop/abort end them asynchronously). Hands-free mode waits for
// this to reach 0 before it opens another microphone, so two recognitions never run at once.
let liveRecognitions = 0;
export const recognitionsLive = () => liveRecognitions;

export class Listener {
  // maxAlternatives > 1: onFinal also gets the browser's other guesses for the phrase, best first (hands-free
  // uses them to find the wake word when the best guess misheard it).
  constructor({ lang = 'en-IN', continuous = true, processLocally = false, maxAlternatives = 1, engine = null, onStart, onInterim, onFinal, onEnd, onError } = {}) {
    this.browser = engine === 'browser' || !ServerRecognition;
    const Ctor = this.browser ? BrowserRecognition() : ServerRecognition;
    this.rec = Ctor ? new Ctor() : null;
    this.active = false;
    if (!this.rec) return;
    if (processLocally && 'processLocally' in this.rec) this.rec.processLocally = true;
    this.rec.lang = lang;
    this.rec.continuous = continuous;
    this.rec.interimResults = true;
    this.rec.maxAlternatives = maxAlternatives;
    this.rec.onstart = () => { this.active = true; onStart?.(); };
    this.rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) onFinal?.(r[0].transcript, Array.from({ length: r.length }, (_, k) => r[k]?.transcript).filter(Boolean));
        else interim += r[0].transcript;
      }
      onInterim?.(interim);
    };
    this.rec.onerror = (e) => { if (e.error === 'server-speech') serverProblem = e.message || ''; onError?.(e.error || 'unknown'); };
    this.rec.onend = () => {
      this.active = false;
      if (this.live) { this.live = false; liveRecognitions = Math.max(0, liveRecognitions - 1); }
      onEnd?.();
    };
  }

  start() {
    if (!this.rec) return false;
    // The browser's recogniser opens the microphone itself: let go of server speech's first.
    if (this.browser) ServerRecognition?.release?.();
    try {
      this.rec.start();
      if (!this.live) { this.live = true; liveRecognitions++; }
      return true;
    } catch { return false; }
  }

  stop() {
    try { this.rec?.stop(); } catch { /* already stopped */ }
  }

  abort() {
    try { this.rec?.abort(); } catch { /* already stopped */ }
  }
}

export function speechErrorMessage(code) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission was blocked. Allow the mic in the address bar, or dictate into the box with Wispr Flow.';
    case 'no-speech':
      return 'No speech heard. Try again a little closer to the mic.';
    case 'audio-capture':
      return 'No microphone found.';
    case 'network':
      return 'The browser speech service is unreachable. Type, or dictate into the box with Wispr Flow.';
    case 'language-not-supported':
      return 'This language is not available for on-device speech yet. Type, use Wispr Flow, or allow cloud speech in Settings.';
    case 'aborted':
      return '';
    case 'server-speech':
      return serverProblem || 'Server speech failed: type, or turn off server listening in Settings.';
    default:
      return `Speech recognition stopped (${code}).`;
  }
}

function pickVoice(lang) {
  const voices = window.speechSynthesis.getVoices();
  return voices.find((v) => v.lang === lang) || voices.find((v) => v.lang?.startsWith(lang.split('-')[0])) || null;
}

/** Does this browser have a voice for `lang`? 'yes' | 'no' | 'unknown' (voices not loaded yet, or no speech). */
export function voiceStatus(lang) {
  if (!synthesisSupported()) return 'no';
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return 'unknown';
  return pickVoice(lang) ? 'yes' : 'no';
}

// What the app is saying right now, so hands-free mode never opens a command microphone over its own voice.
let speechSeq = 0;
let speakingSince = 0;
export function isSpeaking() {
  if (!speakingSince || !synthesisSupported()) return false;
  const s = window.speechSynthesis;
  // Just queued: the engine may not report "speaking" yet. Later, trust the engine (onend can be lost).
  return s.speaking || s.pending || Date.now() - speakingSince < 1500;
}

export function speak(text, { lang = 'en-IN', rate = 1, onEnd } = {}) {
  if (!synthesisSupported() || !text) { onEnd?.(); return; }
  window.speechSynthesis.cancel();
  const seq = ++speechSeq;
  speakingSince = Date.now();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = lang;
  u.rate = rate;
  const voice = pickVoice(lang);
  if (voice) u.voice = voice;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    if (seq === speechSeq) speakingSince = 0;
    onEnd?.();
  };
  u.onend = finish;
  u.onerror = finish;
  window.speechSynthesis.speak(u);
}

export function stopSpeaking() {
  sequenceGen++;
  speakingSince = 0;
  speechSeq++;
  if (synthesisSupported()) window.speechSynthesis.cancel();
}

/** Say several things one after another, e.g. the same announcement in Hindi, then English. */
// stopSpeaking() (or another sequence) ends a sequence; onEnd still runs once, so callers can tidy up.
let sequenceGen = 0;
export function speakSequence(items, { rate = 0.95, onEnd, onItem } = {}) {
  const list = (items || []).filter((x) => x && x.text);
  const gen = ++sequenceGen;
  const next = (i) => {
    if (i >= list.length || gen !== sequenceGen) { onEnd?.(); return; }
    onItem?.(i);
    speak(list[i].text, { lang: list[i].lang, rate, onEnd: () => next(i + 1) });
  };
  next(0);
}

/** A short two-tone chime before an announcement, made with Web Audio (no sound files). */
let audioCtx = null;
export function chime() {
  return new Promise((resolve) => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) { resolve(); return; }
      audioCtx = audioCtx || new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const t0 = audioCtx.currentTime + 0.02;
      [[880, 0], [660, 0.32]].forEach(([f, at]) => {
        const o = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        o.type = 'sine';
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t0 + at);
        g.gain.exponentialRampToValueAtTime(0.25, t0 + at + 0.03);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.6);
        o.connect(g).connect(audioCtx.destination);
        o.start(t0 + at);
        o.stop(t0 + at + 0.65);
      });
      setTimeout(resolve, 950);
    } catch { resolve(); }
  });
}
